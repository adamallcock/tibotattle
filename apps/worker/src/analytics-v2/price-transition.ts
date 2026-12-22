/**
 * analytics-v2 price-identity transitions and per-card price staleness
 * (K-PERCARD, engine v2 design section 5.3; S-PRICE, K-MANIFEST audit F2).
 *
 * A price identity is (kernel_id, manifest_version): manifest version 1 is the
 * catalog compiled with the kernel, a version m >= 2 is catalog_manifests
 * version m bound by the process. A run whose identity differs from the one
 * that stamped stored owner-days records one transition per stored identity
 * (analytics_v2_price_transitions), the refresh runs whose owner-days it
 * proved (analytics_v2_price_transition_runs) and the owner-days whose prices
 * it makes stale (analytics_v2_price_transition_stale). A transition goes to
 * a newer kernel, or stays on one kernel and changes the manifest in either
 * direction (a manifest pin-back is legal); kernel regression is refused by
 * the store. This module is the pure part: the card diff, the proof over one
 * stored owner-day's price inputs, the transition verdict, and the
 * derived-regime dirtiness a later incremental planner reads. store-price.ts
 * reads and writes the rows.
 *
 * The K-PERCARD v1 family (analytics_v2_kernel_transitions, keyed by kernel
 * only) is frozen history, written only by kernels up to 15: the store
 * records every transition in the identity family. analyticsV2KernelTransitionProof
 * and analyticsV2KernelDirtyOwnerDays below keep that family's exact rules as
 * the oracle the identity family's manifest-1 cases are proven byte-identical
 * against; no store calls them.
 *
 * The verdict. A transition is compatible only if BOTH hold:
 *   1. the compatibility claim: both kernels' compute class (compute_sha256,
 *      the compute closure without the vendored price registry, stamped at
 *      build time) is known and equal; and
 *   2. the proof: every stored event that the old identity FULLY priced with
 *      cards that are all unchanged prices exactly as before (cost, status
 *      and card set) when this bundle's kernel reprices its stored inputs.
 * Otherwise it is incompatible and the derived regime goes cold.
 * Compatibility is proven, never assumed: an unknown compute class (a kernel
 * registered before K-PERCARD) is no claim. The manifests never enter the
 * verdict: what a manifest changes is the cards, which the proof covers.
 *
 * Stale owner-days, recorded with one cause each (the first that applies,
 * in the order 1, 4, 2; 3 is its own path):
 *   1 card_changed:     an event selected a card the new identity removed or
 *                       changed (same id, other content);
 *   4 catalog_changed:  an event is composed under another provider by the
 *                       new identity: its exact-match provider derivation
 *                       flag differs between the stored inputs and the new
 *                       identity (S-DELTA D-Δ6, primary 0081; owner decision
 *                       B-6). Identity family only: the frozen K-PERCARD v1
 *                       family never records it;
 *   2 repriced:         an event prices differently under the new identity
 *                       (a new card now prices an unpriced or partially
 *                       priced event, or the proof failed for it);
 *   3 price_unknown:    the owner-day has daily values but no stored price
 *                       inputs this kernel can reprice (written before
 *                       K-PERCARD, or under another projection version).
 * An owner-day the old identity refused (no daily values) has no price and
 * is not a price staleness; its recomputation is the compute class's concern.
 * The stale set is computed whatever the verdict, because the publication
 * regime (K-REPRICE) reprices stale heads either way.
 *
 * Coverage is by run, not by identity pair (S-PRICE D-S3). Rows carrying run
 * R are inserted only by R's own transaction, so once a transition covers R,
 * R's surviving rows are a subset of the rows it proved and its stale entries
 * stay exact for them. A run written after a pin-back is covered by no
 * earlier transition: its rows are unproven until a new transition covers it.
 *
 * Registry identity is not a price staleness. Stored daily values carry the
 * price registry identity of the identity that wrote them (registrySha256;
 * the vendored validateV11DailyProjectionValues refuses any other than its
 * own, and the merge and fold validate both inputs). A transition between
 * identities whose registries differ therefore leaves every daily-valued
 * owner-day of the older identity needing at least a restamp, even when the
 * transition is compatible and the owner-day is not stale. The dirtiness
 * below derives that from the immutable identity rows ("registry"), so the
 * recorded stale set stays the price staleness only.
 *
 * Pure apart from what priceAnalyticsV2Input calls; no I/O.
 */
import { canonicalJson } from "../canonical-json";
import { sha256Hex } from "../crypto";
import {
  ANALYTICS_V2_PRICE_PROJECTION_VERSION,
  ANALYTICS_V2_PRICE_STATUS,
  priceAnalyticsV2Input,
  sameAnalyticsV2Price,
  type AnalyticsV2PriceCard,
  type AnalyticsV2PriceInput,
  type AnalyticsV2PriceInputEvent,
  type AnalyticsV2PricedEvent,
} from "./price-attribution";

export const ANALYTICS_V2_TRANSITION_METHOD = "analytics-v2-kernel-transition-v1" as const;

/**
 * analytics_v2_price_transition_stale.cause (0081's closed 1..4); the frozen
 * analytics_v2_transition_stale.cause is 1..3 (ANALYTICS_V2_FROZEN_STALE_CAUSES).
 */
export const ANALYTICS_V2_STALE_CAUSE = Object.freeze({
  cardChanged: 1,
  repriced: 2,
  priceUnknown: 3,
  catalogChanged: 4,
} as const);
export type AnalyticsV2StaleCause = (typeof ANALYTICS_V2_STALE_CAUSE)[keyof typeof ANALYTICS_V2_STALE_CAUSE];
/** The causes the identity family records (0081's CHECK cause BETWEEN 1 AND 4). */
export const ANALYTICS_V2_IDENTITY_STALE_CAUSES: readonly AnalyticsV2StaleCause[] = Object.freeze([1, 2, 3, 4]);
/** The causes the frozen K-PERCARD v1 family ever recorded (its CHECK is 1..3). */
export const ANALYTICS_V2_FROZEN_STALE_CAUSES: readonly AnalyticsV2StaleCause[] = Object.freeze([1, 2, 3]);

/**
 * One repriced owner-day's stale cause by precedence (S-DELTA §6.2): 1
 * card_changed, then 4 catalog_changed, then 2 repriced; null when none
 * applies. 3 (price unknown) is decided before any reprice and never here.
 */
export function analyticsV2StaleCauseOf(found: {
  readonly cardChanged: boolean; readonly catalogChanged: boolean; readonly repriced: boolean;
}): AnalyticsV2StaleCause | null {
  return found.cardChanged ? ANALYTICS_V2_STALE_CAUSE.cardChanged
    : found.catalogChanged ? ANALYTICS_V2_STALE_CAUSE.catalogChanged
      : found.repriced ? ANALYTICS_V2_STALE_CAUSE.repriced : null;
}

export type AnalyticsV2TransitionErrorCode = "ANALYTICS_V2_PRICE_TRANSITION_INVALID";

export class AnalyticsV2TransitionError extends Error {
  constructor(readonly code: AnalyticsV2TransitionErrorCode) {
    super(code);
    this.name = "AnalyticsV2TransitionError";
  }
}

const invalid = (): never => { throw new AnalyticsV2TransitionError("ANALYTICS_V2_PRICE_TRANSITION_INVALID"); };
const SHA256 = /^[0-9a-f]{64}$/u;
const OWNER_DIGEST = /^[0-9a-f]{64}$/u;
const DAY = /^\d{4}-\d{2}-\d{2}$/u;
/** analytics_v2_runs.run_id as the store reads it (run_id::text). */
const RUN_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
/** PostgreSQL integer: the manifest_version column's range. */
const MAX_MANIFEST_VERSION = 2_147_483_647;

const kernelIdOf = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 1;
const manifestVersionOf = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 1
  && (value as number) <= MAX_MANIFEST_VERSION;

/**
 * A transition between two price identities: to a newer kernel (any
 * manifests), or on one kernel to another manifest in either direction.
 */
function identityTransition(fromKernel: unknown, fromManifest: unknown, toKernel: unknown, toManifest: unknown): boolean {
  return kernelIdOf(fromKernel) && kernelIdOf(toKernel) && manifestVersionOf(fromManifest) && manifestVersionOf(toManifest)
    && (fromKernel < toKernel || (fromKernel === toKernel && fromManifest !== toManifest));
}

/** The card diff from one identity's cards to another's, by card id and content. */
export interface AnalyticsV2KernelCardDiff {
  readonly added: readonly string[];
  readonly removed: readonly string[];
  readonly changed: readonly string[];
  /** Ids present in both with the same content. */
  readonly unchanged: ReadonlySet<string>;
}

function cardMap(cards: readonly AnalyticsV2PriceCard[]): Map<string, string> {
  const map = new Map<string, string>();
  for (const card of cards) {
    if (card === null || typeof card !== "object" || typeof card.cardId !== "string" || map.has(card.cardId)
        || typeof card.contentSha256 !== "string" || !SHA256.test(card.contentSha256)) invalid();
    map.set(card.cardId, card.contentSha256);
  }
  return map;
}

export function diffAnalyticsV2KernelCards(from: readonly AnalyticsV2PriceCard[],
  to: readonly AnalyticsV2PriceCard[]): AnalyticsV2KernelCardDiff {
  if (!Array.isArray(from) || !Array.isArray(to)) invalid();
  const before = cardMap(from), after = cardMap(to);
  const added: string[] = [], removed: string[] = [], changed: string[] = [];
  const unchanged = new Set<string>();
  for (const [cardId, content] of before) {
    const next = after.get(cardId);
    if (next === undefined) removed.push(cardId);
    else if (next !== content) changed.push(cardId);
    else unchanged.add(cardId);
  }
  for (const cardId of after.keys()) if (!before.has(cardId)) added.push(cardId);
  return Object.freeze({ added: Object.freeze(added.sort()), removed: Object.freeze(removed.sort()),
    changed: Object.freeze(changed.sort()), unchanged });
}

/** What the proof found for one stored owner-day. */
export interface AnalyticsV2DayPriceProof {
  /** The stale cause, or null when every event prices exactly as stored. */
  readonly cause: AnalyticsV2StaleCause | null;
  /** True when an event fully priced by unchanged cards priced differently: the transition is incompatible. */
  readonly violation: boolean;
  readonly events: number;
}

/**
 * Reprice one stored owner-day's inputs under this bundle's kernel (`price`,
 * injectable for specs) and compare each result with the stored one.
 */
export function proveAnalyticsV2DayPrices(events: readonly AnalyticsV2PriceInputEvent[], diff: AnalyticsV2KernelCardDiff,
  price: (input: AnalyticsV2PriceInput) => AnalyticsV2PricedEvent = priceAnalyticsV2Input): AnalyticsV2DayPriceProof {
  if (!Array.isArray(events)) invalid();
  const gone = new Set([...diff.removed, ...diff.changed]);
  let cardChanged = false, repriced = false, violation = false;
  for (const { input, priced } of events) {
    if (priced.cardIds.some((cardId) => gone.has(cardId))) cardChanged = true;
    const now = price(input);
    if (sameAnalyticsV2Price(priced, now)) continue;
    repriced = true;
    if (priced.status === ANALYTICS_V2_PRICE_STATUS.fullyPriced && priced.cardIds.every((cardId) => diff.unchanged.has(cardId))) {
      violation = true;
    }
  }
  // No derivation flag yet: every stored input is read with the provider it was stored under (S22b adds it).
  return Object.freeze({
    cause: analyticsV2StaleCauseOf({ cardChanged, catalogChanged: false, repriced }),
    violation,
    events: events.length,
  });
}

/** One stale owner-day of one transition. */
export interface AnalyticsV2StaleOwnerDay {
  readonly ownerDigest: string;
  readonly day: string;
  readonly cause: AnalyticsV2StaleCause;
}

/** The K-PERCARD verdict over one transition's stored owner-days (both families). */
export interface AnalyticsV2TransitionVerdict {
  readonly fromKernel: number;
  readonly toKernel: number;
  /** Both compute classes known and equal (the claim). */
  readonly computeEqual: boolean;
  /** No proof violation. */
  readonly proofHolds: boolean;
  readonly compatible: boolean;
  /** Card diff counts, or null when the older identity's cards were never registered. */
  readonly cardsAdded: number | null;
  readonly cardsRemoved: number | null;
  readonly cardsChanged: number | null;
  /** Stored owner-days of the older identity the proof covered (the store re-checks this count before recording). */
  readonly ownerDays: number;
  /** Stored events repriced. */
  readonly events: number;
  /** Sorted by owner, then day. */
  readonly stale: readonly AnalyticsV2StaleOwnerDay[];
}

/** One refresh run whose owner-days a transition proved, with how many it proved. */
export interface AnalyticsV2TransitionRun {
  /** Lowercase UUID (analytics_v2_runs.run_id). */
  readonly runId: string;
  readonly ownerDays: number;
}

/** The proven transition from one stored price identity to the run's (S-PRICE). */
export interface AnalyticsV2PriceTransitionProof extends AnalyticsV2TransitionVerdict {
  readonly fromManifest: number;
  readonly toManifest: number;
  /** The runs it covers: sorted by runId, unique, their owner-days summing to `ownerDays`. */
  readonly runs: readonly AnalyticsV2TransitionRun[];
}

/**
 * @deprecated The frozen K-PERCARD v1 family's proof (kernel to newer kernel,
 * manifest version 1 implied, no run coverage), as kernels up to 15 recorded
 * it in analytics_v2_kernel_transitions. Kept as the byte-identity oracle of
 * the identity family's manifest-1 proofs; the store records every transition
 * as an identity transition.
 */
export type AnalyticsV2KernelTransitionProof = AnalyticsV2TransitionVerdict;

/** The inputs of a verdict (both families). */
interface AnalyticsV2TransitionVerdictInput {
  readonly fromKernel: number;
  readonly toKernel: number;
  readonly fromComputeSha256: string | null;
  readonly toComputeSha256: string | null;
  readonly diff: AnalyticsV2KernelCardDiff | null;
  readonly ownerDays: number;
  readonly events: number;
  readonly violation: boolean;
  readonly stale: readonly AnalyticsV2StaleOwnerDay[];
}

/**
 * The verdict and its sorted stale set; the caller has checked the order of
 * the two identities. `causes` is the family's closed cause set.
 */
function transitionVerdict(input: AnalyticsV2TransitionVerdictInput,
  causes: readonly AnalyticsV2StaleCause[]): AnalyticsV2TransitionVerdict {
  const { fromKernel, toKernel } = input;
  if (!Number.isSafeInteger(input.ownerDays) || input.ownerDays < 0 || !Number.isSafeInteger(input.events)
      || input.events < 0 || typeof input.violation !== "boolean" || !Array.isArray(input.stale)
      || input.stale.length > input.ownerDays) invalid();
  for (const sha of [input.fromComputeSha256, input.toComputeSha256]) if (sha !== null && !SHA256.test(sha)) invalid();
  const stale = [...input.stale].sort((left, right) => left.ownerDigest < right.ownerDigest ? -1
    : left.ownerDigest > right.ownerDigest ? 1 : left.day < right.day ? -1 : left.day > right.day ? 1 : 0);
  for (const [index, entry] of stale.entries()) {
    if (!OWNER_DIGEST.test(entry.ownerDigest) || !DAY.test(entry.day)
        || !causes.includes(entry.cause)
        || (index > 0 && stale[index - 1]!.ownerDigest === entry.ownerDigest && stale[index - 1]!.day === entry.day)) invalid();
  }
  const computeEqual = input.fromComputeSha256 !== null && input.fromComputeSha256 === input.toComputeSha256;
  const proofHolds = !input.violation;
  return Object.freeze({
    fromKernel, toKernel, computeEqual, proofHolds, compatible: computeEqual && proofHolds,
    cardsAdded: input.diff === null ? null : input.diff.added.length,
    cardsRemoved: input.diff === null ? null : input.diff.removed.length,
    cardsChanged: input.diff === null ? null : input.diff.changed.length,
    ownerDays: input.ownerDays, events: input.events, stale: Object.freeze(stale.map((entry) => Object.freeze({ ...entry }))),
  });
}

/** The covered runs, sorted by runId; unique, lowercase UUIDs, each with owner-days, summing to `ownerDays`. */
function transitionRuns(runs: readonly AnalyticsV2TransitionRun[], ownerDays: number): readonly AnalyticsV2TransitionRun[] {
  if (!Array.isArray(runs) || runs.length === 0) invalid();
  const sorted: AnalyticsV2TransitionRun[] = [];
  let total = 0;
  for (const run of runs) {
    if (run === null || typeof run !== "object" || typeof run.runId !== "string" || !RUN_ID.test(run.runId)
        || !Number.isSafeInteger(run.ownerDays) || run.ownerDays < 1) invalid();
    total += run.ownerDays;
    sorted.push(Object.freeze({ runId: run.runId, ownerDays: run.ownerDays }));
  }
  sorted.sort((left, right) => (left.runId < right.runId ? -1 : left.runId > right.runId ? 1 : 0));
  for (let index = 1; index < sorted.length; index += 1) if (sorted[index - 1]!.runId === sorted[index]!.runId) invalid();
  if (!Number.isSafeInteger(total) || total !== ownerDays) invalid();
  return Object.freeze(sorted);
}

/**
 * Assemble and validate one identity transition's verdict (see the module
 * comment): from (fromKernel, fromManifest) to (toKernel, toManifest), over
 * the owner-days of exactly `runs`.
 */
export function analyticsV2PriceTransitionProof(input: AnalyticsV2TransitionVerdictInput & {
  readonly fromManifest: number;
  readonly toManifest: number;
  readonly runs: readonly AnalyticsV2TransitionRun[];
}): AnalyticsV2PriceTransitionProof {
  if (input === null || typeof input !== "object"
      || !identityTransition(input.fromKernel, input.fromManifest, input.toKernel, input.toManifest)) invalid();
  const verdict = transitionVerdict(input, ANALYTICS_V2_IDENTITY_STALE_CAUSES);
  const runs = transitionRuns(input.runs, verdict.ownerDays);
  return Object.freeze({ ...verdict, fromManifest: input.fromManifest, toManifest: input.toManifest, runs });
}

/**
 * @deprecated The frozen K-PERCARD v1 family's verdict: kernel to newer
 * kernel only, no manifests and no run coverage. Its rules are unchanged; it
 * is the byte-identity oracle of analyticsV2PriceTransitionProof's
 * manifest-1 cases, and no store calls it.
 */
export function analyticsV2KernelTransitionProof(input: AnalyticsV2TransitionVerdictInput): AnalyticsV2KernelTransitionProof {
  const { fromKernel, toKernel } = input;
  if (!Number.isSafeInteger(fromKernel) || !Number.isSafeInteger(toKernel) || fromKernel < 1 || fromKernel >= toKernel) invalid();
  return transitionVerdict(input, ANALYTICS_V2_FROZEN_STALE_CAUSES);
}

/** The projection version this bundle reprices. */
export function repriceableAnalyticsV2Projection(version: unknown): boolean {
  return version === ANALYTICS_V2_PRICE_PROJECTION_VERSION;
}

// ---------------------------------------------------------------------------
// Derived-regime dirtiness
// ---------------------------------------------------------------------------

/** Why a stored owner-day must be recomputed, or at least restamped, under the current identity. */
export type AnalyticsV2PriceDirtyCause =
  /** Written before K-STAMP: no kernel, never inferred. */
  | "unattributed"
  /** No recorded transition to the current identity covers its run: nothing proves it. */
  | "unproven"
  /** The transition that covers its run is incompatible: the derived regime is cold. */
  | "incompatible"
  /** The transition that covers its run is compatible but listed it stale. */
  | "stale"
  /**
   * The transition that covers its run is compatible and does not list it
   * stale (its prices are proven unchanged), but its identity priced under
   * another price registry: its stored daily values carry that registry's
   * identity, which the current kernel's daily-value validator refuses. It
   * must be restamped with the current registry identity (or recomputed)
   * before it is kept or folded. A refused owner-day has no daily values and
   * is never this.
   */
  | "registry";

export interface AnalyticsV2PriceDirtyOwnerDay {
  readonly ownerDigest: string;
  readonly day: string;
  readonly cause: AnalyticsV2PriceDirtyCause;
}

/** A covering transition's cause for one row (both families): null when the row is clean. */
function coveredCause(transition: { readonly compatible: boolean; readonly registryEqual: boolean }, stale: boolean,
  hasDaily: boolean): AnalyticsV2PriceDirtyCause | null {
  return !transition.compatible ? "incompatible" : stale ? "stale"
    : !transition.registryEqual && hasDaily ? "registry" : null;
}

/**
 * The stored owner-days a run on the price identity `current` must
 * recompute, or at least restamp, because of a price-identity transition
 * (engine v2 section 5.3; S-PRICE D-S3). Each row is classified by the one
 * recorded transition to `current` that covers its run:
 * - a row on the current identity is not price-dirty;
 * - a row with no kernel is "unattributed";
 * - a row whose kernel is newer than the current one is refused;
 * - a row whose run no transition to `current` covers is "unproven";
 * - otherwise the covering transition decides: "incompatible", "stale",
 *   "registry" (compatible, not stale, daily-valued, and `registryEqual`
 *   false: the two identities' registries differ) or clean.
 * Refuses ANALYTICS_V2_PRICE_TRANSITION_INVALID for a run covered twice, a
 * coverage row whose transition is not to `current`, and a covered run whose
 * rows are not the covering transition's from-identity. Transitions to other
 * identities say nothing about this one. Evidence changes are the planner's
 * concern, not this one. Rows are returned in input order.
 */
export function analyticsV2PriceDirtyOwnerDays(input: {
  readonly current: { readonly kernelId: number; readonly manifestVersion: number };
  readonly transitions: readonly { readonly transitionId: number; readonly fromKernel: number;
    readonly fromManifest: number; readonly toKernel: number; readonly toManifest: number;
    readonly compatible: boolean; readonly registryEqual: boolean }[];
  readonly coverage: readonly { readonly transitionId: number; readonly runId: string }[];
  readonly stale: readonly { readonly transitionId: number; readonly ownerDigest: string; readonly day: string }[];
  readonly rows: readonly { readonly ownerDigest: string; readonly day: string; readonly kernelId: number | null;
    readonly manifestVersion: number; readonly runId: string; readonly hasDaily: boolean }[];
}): readonly AnalyticsV2PriceDirtyOwnerDay[] {
  const current = input?.current;
  if (current === null || typeof current !== "object" || !kernelIdOf(current.kernelId)
      || !manifestVersionOf(current.manifestVersion) || !Array.isArray(input.transitions) || !Array.isArray(input.coverage)
      || !Array.isArray(input.stale) || !Array.isArray(input.rows)) invalid();
  type Transition = (typeof input.transitions)[number];
  const transitionIds = new Set<number>();
  const toCurrent = new Map<number, Transition>();
  for (const transition of input.transitions) {
    if (transition === null || typeof transition !== "object" || !kernelIdOf(transition.transitionId)
        || transitionIds.has(transition.transitionId)
        || !identityTransition(transition.fromKernel, transition.fromManifest, transition.toKernel, transition.toManifest)
        || typeof transition.compatible !== "boolean" || typeof transition.registryEqual !== "boolean") invalid();
    transitionIds.add(transition.transitionId);
    if (transition.toKernel === current.kernelId && transition.toManifest === current.manifestVersion) {
      toCurrent.set(transition.transitionId, transition);
    }
  }
  // Each run is covered at most once for the current identity, and only by a transition to it.
  const covering = new Map<string, Transition>();
  for (const entry of input.coverage) {
    if (entry === null || typeof entry !== "object" || typeof entry.runId !== "string" || !RUN_ID.test(entry.runId)
        || covering.has(entry.runId)) invalid();
    const transition = toCurrent.get(entry.transitionId);
    if (transition === undefined) return invalid();
    covering.set(entry.runId, transition);
  }
  const stale = new Set<string>();
  for (const entry of input.stale) {
    if (entry === null || typeof entry !== "object" || !kernelIdOf(entry.transitionId)
        || !OWNER_DIGEST.test(entry.ownerDigest) || !DAY.test(entry.day)) invalid();
    stale.add(`${entry.transitionId}:${entry.ownerDigest}:${entry.day}`);
  }
  const dirty: AnalyticsV2PriceDirtyOwnerDay[] = [];
  for (const row of input.rows) {
    if (row === null || typeof row !== "object" || !OWNER_DIGEST.test(row.ownerDigest) || !DAY.test(row.day)
        || typeof row.hasDaily !== "boolean" || (row.kernelId !== null && !kernelIdOf(row.kernelId))
        || !manifestVersionOf(row.manifestVersion) || typeof row.runId !== "string" || !RUN_ID.test(row.runId)) invalid();
    const transition = covering.get(row.runId);
    // A covered run's rows are exactly the identity its transition proved.
    if (transition !== undefined && (row.kernelId !== transition.fromKernel
        || row.manifestVersion !== transition.fromManifest)) invalid();
    if (row.kernelId === current.kernelId && row.manifestVersion === current.manifestVersion) continue;
    let cause: AnalyticsV2PriceDirtyCause | null;
    if (row.kernelId === null) cause = "unattributed";
    else if (row.kernelId > current.kernelId) return invalid();
    else if (transition === undefined) cause = "unproven";
    else cause = coveredCause(transition, stale.has(`${transition.transitionId}:${row.ownerDigest}:${row.day}`), row.hasDaily);
    if (cause !== null) dirty.push(Object.freeze({ ownerDigest: row.ownerDigest, day: row.day, cause }));
  }
  return Object.freeze(dirty);
}

/**
 * @deprecated The frozen K-PERCARD v1 family's dirtiness: every row whose
 * kernel is not `currentKernelId`, unless the recorded transition from its
 * kernel (analytics_v2_kernel_transitions, one per kernel pair) is
 * compatible, does not list it stale, and either crosses no price-registry
 * change (`registryEqual`) or the row has no daily values. Its rules are
 * unchanged; it is the byte-identity oracle of analyticsV2PriceDirtyOwnerDays'
 * manifest-1 cases, and no store reads it. Rows are returned in input order.
 */
export function analyticsV2KernelDirtyOwnerDays(input: {
  readonly currentKernelId: number;
  readonly transitions: readonly { readonly transitionId: number; readonly fromKernel: number; readonly toKernel: number;
    readonly compatible: boolean; readonly registryEqual: boolean }[];
  readonly stale: readonly { readonly transitionId: number; readonly ownerDigest: string; readonly day: string }[];
  readonly rows: readonly { readonly ownerDigest: string; readonly day: string; readonly kernelId: number | null;
    readonly hasDaily: boolean }[];
}): readonly AnalyticsV2PriceDirtyOwnerDay[] {
  if (!Number.isSafeInteger(input.currentKernelId) || input.currentKernelId < 1 || !Array.isArray(input.transitions)
      || !Array.isArray(input.stale) || !Array.isArray(input.rows)) invalid();
  const toCurrent = new Map<number, { transitionId: number; compatible: boolean; registryEqual: boolean }>();
  for (const transition of input.transitions) {
    if (transition.toKernel !== input.currentKernelId) continue;
    if (toCurrent.has(transition.fromKernel) || typeof transition.compatible !== "boolean"
        || typeof transition.registryEqual !== "boolean") invalid();
    toCurrent.set(transition.fromKernel, { transitionId: transition.transitionId, compatible: transition.compatible,
      registryEqual: transition.registryEqual });
  }
  const stale = new Set(input.stale.map((entry) => `${entry.transitionId}:${entry.ownerDigest}:${entry.day}`));
  const dirty: AnalyticsV2PriceDirtyOwnerDay[] = [];
  for (const row of input.rows) {
    if (!OWNER_DIGEST.test(row.ownerDigest) || !DAY.test(row.day) || typeof row.hasDaily !== "boolean") invalid();
    if (row.kernelId === input.currentKernelId) continue;
    let cause: AnalyticsV2PriceDirtyCause | null;
    if (row.kernelId === null) cause = "unattributed";
    else if (!Number.isSafeInteger(row.kernelId) || row.kernelId > input.currentKernelId) return invalid();
    else {
      const transition = toCurrent.get(row.kernelId);
      cause = transition === undefined ? "unproven"
        : coveredCause(transition, stale.has(`${transition.transitionId}:${row.ownerDigest}:${row.day}`), row.hasDaily);
    }
    if (cause !== null) dirty.push(Object.freeze({ ownerDigest: row.ownerDigest, day: row.day, cause }));
  }
  return Object.freeze(dirty);
}

/**
 * A model window's price-basis digest (engine v2 section 3.2: a scalar or
 * model-date memo key includes it): each day of the window with the digest
 * of its price basis (analytics_v2_price_bases.basis_sha256), or null when
 * the day has no price row (no evidence, or refused). A stale day's new basis
 * changes the digest of exactly the windows that contain it.
 */
export async function analyticsV2WindowPriceBasisSha256(
  days: readonly { readonly day: string; readonly basisSha256: string | null }[]): Promise<string> {
  if (!Array.isArray(days)) invalid();
  const entries = [...days].sort((left, right) => (left.day < right.day ? -1 : left.day > right.day ? 1 : 0));
  for (const [index, entry] of entries.entries()) {
    if (!DAY.test(entry.day) || (entry.basisSha256 !== null && !SHA256.test(entry.basisSha256))
        || (index > 0 && entries[index - 1]!.day === entry.day)) invalid();
  }
  return sha256Hex(canonicalJson([ANALYTICS_V2_TRANSITION_METHOD, entries.map((entry) => [entry.day, entry.basisSha256])]));
}
