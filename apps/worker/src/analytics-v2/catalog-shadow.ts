/**
 * The catalog shadow's report (S-OPS E1, §4.7): what a production pin
 * advance from the current selection (`from`) to a stored candidate would do
 * to the published estimates, as a content-free core, its verdict, and
 * whether the shadow may issue the binding a pin plan must present.
 *
 * BASIS. `export_equivalent` iff the candidate binds with no delta in this
 * image AND the current selection has none either (both deltas empty, as the
 * analytics binder computes them: catalog-binding-request.ts). Identical
 * bound exports with identical inputs give identical kernel outputs, so
 * every pass is `not_required`, the report is complete and the verdict is
 * `no_change`: this is manifest 2's path, and its authority is CONTRACT's
 * projection proof plus the binder's delta in this image. Any other pair is
 * `examined`.
 *
 * An examined pair requires a complete retained-source examination. Missing
 * evidence leaves the verdict unproven and prevents binding.
 *
 * VERDICT (first that applies): `violation`; `unproven` (incomplete);
 * `changes` (a changed published day or invalidated preview);
 * `equivalent_only`; `no_change`. `disclosureRequired` when a published day
 * changes or the preview is invalidated.
 *
 * CONTENT-FREE. The core holds versions, digests, closed delta tokens,
 * counts, closed refusal tokens, a decimal dollar delta and calendar days. No
 * clock, timing, owner digest, envelope, payload or SQL; every core is
 * validated against its closed shape before it is hashed or printed.
 *
 * Imports: the binding module's verdict vocabulary and hashes (pure), and
 * types only from the compute closure. No compute-closure root reaches this
 * module (T-CLOSURE in scripts/catalog-manifest.check.mjs).
 */

import {
  CATALOG_SHADOW_BINDABLE_VERDICTS,
  CATALOG_SHADOW_VERDICTS,
  catalogShadowBindingSha256,
  catalogShadowReportSha256,
  type CatalogShadowBindableVerdict,
  type CatalogShadowVerdict,
} from "../catalog-shadow-binding";
import type { AnalyticsV2RepriceRefusal } from "./reprice";
import type { CatalogShadowExamination } from "./catalog-shadow-examine";

export const ANALYTICS_CATALOG_SHADOW_RECEIPT_VERSION = "analytics-catalog-shadow-receipt-v1" as const;
/** publishedDays: the default and maximum days a published-day pass covers; windowDays: the reprice window cap; listedDays: changed days listed. */
export const ANALYTICS_CATALOG_SHADOW_LIMITS = Object.freeze({ publishedDays: 4000, windowDays: 32, listedDays: 400 });
export const ANALYTICS_CATALOG_SHADOW_BASES = Object.freeze(["export_equivalent", "examined"] as const);
export type AnalyticsCatalogShadowBasis = (typeof ANALYTICS_CATALOG_SHADOW_BASES)[number];
/** The binder's delta kinds, in its order. */
export const ANALYTICS_CATALOG_SHADOW_DELTA_KINDS = Object.freeze(["registry", "catalog"] as const);
export type AnalyticsCatalogShadowDeltaKind = (typeof ANALYTICS_CATALOG_SHADOW_DELTA_KINDS)[number];
export const ANALYTICS_CATALOG_SHADOW_CLASSES = Object.freeze(["attributable", "backlog"] as const);
export type AnalyticsCatalogShadowClass = (typeof ANALYTICS_CATALOG_SHADOW_CLASSES)[number];

/** The reprice refusals a published-day pass counts (closed: exactly the reprice lane's union). */
const REFUSALS = {
  owner_set_unavailable: true,
  member_link_unavailable: true,
  price_inputs_unavailable: true,
  price_input_association_unproven: true,
  price_inputs_corrupt: true,
  contribution_invalid: true,
  reprice_membership_or_evidence_drift: true,
} as const satisfies Record<AnalyticsV2RepriceRefusal, true>;
export const ANALYTICS_CATALOG_SHADOW_REFUSALS = Object.freeze(Object.keys(REFUSALS) as AnalyticsV2RepriceRefusal[]);

export const ANALYTICS_CATALOG_SHADOW_OWNER_DAY_STATUSES = Object.freeze(["not_required", "complete", "unavailable"] as const);
export const ANALYTICS_CATALOG_SHADOW_PUBLISHED_DAY_STATUSES =
  Object.freeze(["not_required", "complete", "capped", "unavailable"] as const);
export const ANALYTICS_CATALOG_SHADOW_PREVIEW_STATUSES =
  Object.freeze(["not_required", "absent", "examined", "invalidated", "unavailable"] as const);

/** One side of the shadow's pair: a D2 selection (version 1 is the compiled catalog, digest null) and its delta. */
export interface AnalyticsCatalogShadowSide {
  readonly manifestVersion: number;
  readonly manifestDigest: string | null;
  readonly delta: readonly AnalyticsCatalogShadowDeltaKind[];
}

/** Stale owner-days of one stored price identity. */
export interface AnalyticsCatalogShadowOwnerDayGroup {
  readonly fromKernel: number;
  readonly fromManifest: number;
  readonly class: AnalyticsCatalogShadowClass;
  readonly ownerDays: number;
  readonly stale: number;
  readonly events: number;
  readonly violation: boolean;
}

export interface AnalyticsCatalogShadowOutcomeCounts {
  readonly changed: number;
  readonly equivalent: number;
  readonly unchanged: number;
}

export interface AnalyticsCatalogShadowOwnerDays {
  readonly status: (typeof ANALYTICS_CATALOG_SHADOW_OWNER_DAY_STATUSES)[number];
  readonly groups: readonly AnalyticsCatalogShadowOwnerDayGroup[];
}

export interface AnalyticsCatalogShadowPublishedDays {
  readonly status: (typeof ANALYTICS_CATALOG_SHADOW_PUBLISHED_DAY_STATUSES)[number];
  readonly examined: number;
  readonly skippedIdentical: number;
  readonly oversizedDays: number;
  readonly unexamined: {
    readonly allowanceBlock: number;
    readonly refused: Readonly<Partial<Record<AnalyticsV2RepriceRefusal, number>>>;
  };
  readonly attributable: AnalyticsCatalogShadowOutcomeCounts;
  readonly backlog: AnalyticsCatalogShadowOutcomeCounts;
  readonly largestAttributableDeltaUsd: string | null;
  readonly coverageUpgrades: number;
  readonly changedDays: readonly string[];
  readonly changedDaysTruncated: boolean;
}

export interface AnalyticsCatalogShadowPreview {
  readonly status: (typeof ANALYTICS_CATALOG_SHADOW_PREVIEW_STATUSES)[number];
  readonly staleOwners: number;
  readonly bandDays: number;
}

/** The report's passes: everything the verdict is a function of. */
export interface AnalyticsCatalogShadowPasses {
  readonly basis: AnalyticsCatalogShadowBasis;
  readonly kernelId: number;
  readonly from: AnalyticsCatalogShadowSide;
  readonly candidate: AnalyticsCatalogShadowSide;
  readonly ownerDays: AnalyticsCatalogShadowOwnerDays;
  readonly publishedDays: AnalyticsCatalogShadowPublishedDays;
  readonly preview: AnalyticsCatalogShadowPreview;
  readonly examination?: CatalogShadowExamination;
}

export interface AnalyticsCatalogShadowJudgement {
  readonly complete: boolean;
  readonly verdict: CatalogShadowVerdict;
  readonly disclosureRequired: boolean;
}

/** The hashed report core: no clock, timing or owner digest. */
export interface AnalyticsCatalogShadowReportCore extends AnalyticsCatalogShadowPasses, AnalyticsCatalogShadowJudgement {}

export class AnalyticsCatalogShadowError extends Error {
  readonly code: "ANALYTICS_V2_CATALOG_SHADOW_REPORT_INVALID";

  constructor() {
    super("ANALYTICS_V2_CATALOG_SHADOW_REPORT_INVALID");
    this.name = "AnalyticsCatalogShadowError";
    this.code = "ANALYTICS_V2_CATALOG_SHADOW_REPORT_INVALID";
  }
}

function invalid(): never {
  throw new AnalyticsCatalogShadowError();
}

// ---------------------------------------------------------------------------
// Closed shapes
// ---------------------------------------------------------------------------

const SHA256 = /^[0-9a-f]{64}$/u;
const DAY = /^\d{4}-\d{2}-\d{2}$/u;
const USD = /^(?:0|[1-9]\d{0,14})\.\d{6}$/u;
const MAX_VERSION = 2_147_483_647;
const MAX_KERNEL_ID = 32_767;

function isRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function closed(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  return isRecord(value) && Object.keys(value).sort().join(",") === [...keys].sort().join(",");
}

const count = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const version = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value)
  && value >= 1 && value <= MAX_VERSION;
const kernelId = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value)
  && value >= 1 && value <= MAX_KERNEL_ID;
const oneOf = <T extends string>(values: readonly T[], value: unknown): value is T => values.includes(value as T);

/** A calendar day `YYYY-MM-DD` that round-trips through UTC. */
export function validAnalyticsCatalogShadowDay(value: unknown): value is string {
  return typeof value === "string" && DAY.test(value) && Number.isFinite(Date.parse(`${value}T00:00:00Z`))
    && new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) === value;
}

/** A delta: unique closed kinds in the binder's order. */
export function validAnalyticsCatalogShadowDelta(value: unknown): readonly AnalyticsCatalogShadowDeltaKind[] {
  if (!Array.isArray(value) || !value.every((kind) => oneOf(ANALYTICS_CATALOG_SHADOW_DELTA_KINDS, kind))) invalid();
  const ordered = ANALYTICS_CATALOG_SHADOW_DELTA_KINDS.filter((kind) => value.includes(kind));
  if (ordered.length !== value.length || ordered.some((kind, index) => value[index] !== kind)) invalid();
  return Object.freeze(ordered);
}

function validSide(value: unknown): AnalyticsCatalogShadowSide {
  if (!closed(value, ["manifestVersion", "manifestDigest", "delta"]) || !version(value.manifestVersion)
      || (value.manifestVersion === 1 ? value.manifestDigest !== null
        : typeof value.manifestDigest !== "string" || !SHA256.test(value.manifestDigest))) {
    invalid();
  }
  validAnalyticsCatalogShadowDelta(value.delta);
  return value as unknown as AnalyticsCatalogShadowSide;
}

function validCounts(value: unknown): AnalyticsCatalogShadowOutcomeCounts {
  if (!closed(value, ["changed", "equivalent", "unchanged"]) || !count(value.changed) || !count(value.equivalent)
      || !count(value.unchanged)) {
    invalid();
  }
  return value as unknown as AnalyticsCatalogShadowOutcomeCounts;
}

function validGroup(value: unknown): AnalyticsCatalogShadowOwnerDayGroup {
  if (!closed(value, ["fromKernel", "fromManifest", "class", "ownerDays", "stale", "events", "violation"])
      || !kernelId(value.fromKernel) || !version(value.fromManifest) || !oneOf(ANALYTICS_CATALOG_SHADOW_CLASSES, value.class)
      || !count(value.ownerDays) || !count(value.stale) || !count(value.events) || value.stale > value.ownerDays
      || typeof value.violation !== "boolean") {
    invalid();
  }
  return value as unknown as AnalyticsCatalogShadowOwnerDayGroup;
}

const PUBLISHED_KEYS = Object.freeze(["status", "examined", "skippedIdentical", "oversizedDays", "unexamined",
  "attributable", "backlog", "largestAttributableDeltaUsd", "coverageUpgrades", "changedDays", "changedDaysTruncated"]);

function validPublishedDays(value: unknown): AnalyticsCatalogShadowPublishedDays {
  if (!closed(value, PUBLISHED_KEYS) || !oneOf(ANALYTICS_CATALOG_SHADOW_PUBLISHED_DAY_STATUSES, value.status)
      || !count(value.examined) || !count(value.skippedIdentical) || !count(value.oversizedDays)
      || !count(value.coverageUpgrades) || typeof value.changedDaysTruncated !== "boolean"
      || (value.largestAttributableDeltaUsd !== null
        && (typeof value.largestAttributableDeltaUsd !== "string" || !USD.test(value.largestAttributableDeltaUsd)))) {
    invalid();
  }
  const unexamined = value.unexamined;
  if (!closed(unexamined, ["allowanceBlock", "refused"]) || !count(unexamined.allowanceBlock)
      || !isRecord(unexamined.refused)
      || !Object.entries(unexamined.refused).every(([reason, refused]) =>
        oneOf(ANALYTICS_CATALOG_SHADOW_REFUSALS, reason) && count(refused) && refused > 0)) {
    invalid();
  }
  validCounts(value.attributable);
  validCounts(value.backlog);
  const days = value.changedDays;
  if (!Array.isArray(days) || days.length > ANALYTICS_CATALOG_SHADOW_LIMITS.listedDays
      || !days.every(validAnalyticsCatalogShadowDay) || days.some((day, index) => index > 0 && day >= days[index - 1]!)) {
    invalid();
  }
  return value as unknown as AnalyticsCatalogShadowPublishedDays;
}

function validPreview(value: unknown): AnalyticsCatalogShadowPreview {
  if (!closed(value, ["status", "staleOwners", "bandDays"]) || !oneOf(ANALYTICS_CATALOG_SHADOW_PREVIEW_STATUSES, value.status)
      || !count(value.staleOwners) || !count(value.bandDays)
      || (value.status !== "examined" && value.status !== "invalidated" && (value.staleOwners !== 0 || value.bandDays !== 0))) {
    invalid();
  }
  return value as unknown as AnalyticsCatalogShadowPreview;
}

const PASS_KEYS = Object.freeze(["basis", "kernelId", "from", "candidate", "ownerDays", "publishedDays", "preview"]);
const JUDGEMENT_KEYS = Object.freeze(["complete", "verdict", "disclosureRequired"]);

/** The passes' closed shape, and the basis rule: an export-equivalent report examines nothing. */
function validPasses(value: unknown, keys: readonly string[]): AnalyticsCatalogShadowPasses {
  const hasExamination = isRecord(value) && Object.hasOwn(value, "examination");
  if (!closed(value, hasExamination ? [...keys, "examination"] : keys)
      || !oneOf(ANALYTICS_CATALOG_SHADOW_BASES, value.basis) || !kernelId(value.kernelId)) invalid();
  const from = validSide(value.from);
  const candidate = validSide(value.candidate);
  const ownerDays = value.ownerDays;
  if (!closed(ownerDays, ["status", "groups"]) || !oneOf(ANALYTICS_CATALOG_SHADOW_OWNER_DAY_STATUSES, ownerDays.status)
      || !Array.isArray(ownerDays.groups)) {
    invalid();
  }
  ownerDays.groups.forEach(validGroup);
  const publishedDays = validPublishedDays(value.publishedDays);
  const preview = validPreview(value.preview);
  const exportEquivalent = from.delta.length === 0 && candidate.delta.length === 0;
  if ((value.basis === "export_equivalent") !== exportEquivalent) invalid();
  const notRequired = [ownerDays.status, publishedDays.status, preview.status].map((status) => status === "not_required");
  if (exportEquivalent ? !notRequired.every(Boolean) : notRequired.some(Boolean)) invalid();
  if (ownerDays.status !== "complete" && ownerDays.groups.length > 0) invalid();
  if (hasExamination) {
    const e = value.examination;
    const decimal = (n: unknown) => typeof n === "string" && /^(0|[1-9][0-9]{0,30})$/u.test(n);
    const coverage = (n: unknown) => Array.isArray(n) && n.length === 3 && n.every(count);
    if (value.basis !== "examined" || !closed(e, ["snapshotSha256", "stateSha256", "examined", "changed", "equivalent",
      "unchanged", "coverageUpgrades", "largestDeltaUsd", "changedDays", "changedDaysTruncated",
      "beforeKnownNanousd", "afterKnownNanousd", "beforeCoverage", "afterCoverage", "preview"])
      || typeof e.snapshotSha256 !== "string" || !SHA256.test(e.snapshotSha256)
      || typeof e.stateSha256 !== "string" || !SHA256.test(e.stateSha256)
      || !decimal(e.beforeKnownNanousd) || !decimal(e.afterKnownNanousd)
      || !coverage(e.beforeCoverage) || !coverage(e.afterCoverage)
      || !count(e.examined) || !count(e.changed) || !count(e.equivalent) || !count(e.unchanged)
      || e.changed + e.equivalent + e.unchanged !== e.examined
      || !count(e.coverageUpgrades) || e.coverageUpgrades > e.changed
      || (e.largestDeltaUsd !== null && (typeof e.largestDeltaUsd !== "string" || !USD.test(e.largestDeltaUsd)))
      || !Array.isArray(e.changedDays) || e.changedDays.length > 400
      || !e.changedDays.every(validAnalyticsCatalogShadowDay) || typeof e.changedDaysTruncated !== "boolean"
      || e.changedDays.length !== Math.min(e.changed, 400) || e.changedDaysTruncated !== (e.changed > 400)
      || e.changedDays.some((day, index) => index > 0 && day >= (e.changedDays as string[])[index - 1]!)
      || !closed(e.preview, ["status", "staleOwners", "bandDays"])
      || !["absent", "examined", "invalidated", "unavailable"].includes(String(e.preview.status))
      || !count(e.preview.bandDays) || e.preview.bandDays > 100 || !count(e.preview.staleOwners)
      || preview.status !== e.preview.status || preview.bandDays !== e.preview.bandDays || preview.staleOwners !== e.preview.staleOwners
      || publishedDays.status !== "complete" || e.examined !== publishedDays.examined
      || e.changed !== publishedDays.attributable.changed + publishedDays.backlog.changed
      || e.equivalent !== publishedDays.attributable.equivalent + publishedDays.backlog.equivalent
      || e.unchanged !== publishedDays.attributable.unchanged + publishedDays.backlog.unchanged
      || e.coverageUpgrades !== publishedDays.coverageUpgrades
      || e.largestDeltaUsd !== publishedDays.largestAttributableDeltaUsd
      || e.changedDays.length !== publishedDays.changedDays.length
      || e.changedDays.some((day, index) => day !== publishedDays.changedDays[index])
      || e.changedDaysTruncated !== publishedDays.changedDaysTruncated) invalid();
  }
  if (value.basis === "examined" && publishedDays.status === "complete" && !hasExamination) invalid();
  return value as unknown as AnalyticsCatalogShadowPasses;
}

/** The core's closed shape, and a judgement that is exactly the verdict function's. */
export function validAnalyticsCatalogShadowReportCore(value: unknown): AnalyticsCatalogShadowReportCore {
  const passes = validPasses(value, [...PASS_KEYS, ...JUDGEMENT_KEYS]);
  const judged = judge(passes);
  const core = value as Record<string, unknown>;
  if (core.complete !== judged.complete || core.verdict !== judged.verdict
      || core.disclosureRequired !== judged.disclosureRequired) {
    invalid();
  }
  return value as AnalyticsCatalogShadowReportCore;
}

// ---------------------------------------------------------------------------
// Verdict
// ---------------------------------------------------------------------------

function judge(passes: AnalyticsCatalogShadowPasses): AnalyticsCatalogShadowJudgement {
  const { ownerDays, publishedDays, preview } = passes;
  const complete = passes.basis === "export_equivalent" || (ownerDays.status === "complete"
    && publishedDays.status === "complete" && publishedDays.oversizedDays === 0
    && publishedDays.unexamined.allowanceBlock === 0 && Object.keys(publishedDays.unexamined.refused).length === 0
    && (preview.status === "absent" || preview.status === "examined" || preview.status === "invalidated"));
  const changed = publishedDays.attributable.changed + publishedDays.backlog.changed;
  const equivalent = publishedDays.attributable.equivalent + publishedDays.backlog.equivalent;
  const stale = ownerDays.groups.some((group) => group.stale > 0);
  let verdict: CatalogShadowVerdict;
  if (ownerDays.groups.some((group) => group.violation)) verdict = "violation";
  else if (!complete) verdict = "unproven";
  else if (changed > 0 || stale || preview.staleOwners > 0 || preview.status === "invalidated") verdict = "changes";
  else if (equivalent > 0) verdict = "equivalent_only";
  else verdict = "no_change";
  return Object.freeze({ complete, verdict, disclosureRequired: preview.staleOwners > 0 || preview.status === "invalidated" || changed > 0 });
}

/**
 * The verdict, completeness and disclosure of a report's passes (closed
 * shape checked first). `complete` iff the basis is export-equivalent, or the
 * owner-day and published-day passes are complete (not capped), no day was
 * oversized, no head carried an allowance block or was refused, and the
 * preview was read (present or absent). Precedence: violation, unproven,
 * changes, equivalent_only, no_change.
 */
export function analyticsCatalogShadowVerdict(passes: AnalyticsCatalogShadowPasses): AnalyticsCatalogShadowJudgement {
  return judge(validPasses(passes, PASS_KEYS));
}

/** The basis of a (from, candidate) pair from the binder's deltas. */
export function analyticsCatalogShadowBasis(fromDelta: unknown, candidateDelta: unknown): AnalyticsCatalogShadowBasis {
  return validAnalyticsCatalogShadowDelta(fromDelta).length === 0
    && validAnalyticsCatalogShadowDelta(candidateDelta).length === 0 ? "export_equivalent" : "examined";
}

// ---------------------------------------------------------------------------
// The report
// ---------------------------------------------------------------------------

const NO_OUTCOMES: AnalyticsCatalogShadowOutcomeCounts = Object.freeze({ changed: 0, equivalent: 0, unchanged: 0 });

function emptyPublishedDays(status: AnalyticsCatalogShadowPublishedDays["status"]): AnalyticsCatalogShadowPublishedDays {
  return Object.freeze({
    status,
    examined: 0,
    skippedIdentical: 0,
    oversizedDays: 0,
    unexamined: Object.freeze({ allowanceBlock: 0, refused: Object.freeze({}) }),
    attributable: NO_OUTCOMES,
    backlog: NO_OUTCOMES,
    largestAttributableDeltaUsd: null,
    coverageUpgrades: 0,
    changedDays: Object.freeze([]),
    changedDaysTruncated: false,
  });
}

/** One side of the pair as the shadow read it: a D2 selection's version and digest. */
export interface AnalyticsCatalogShadowSelection {
  readonly manifestVersion: number;
  readonly manifestDigest: string | null;
}

/**
 * The report core for the pair. `fromDelta` and `candidateDelta` are the
 * binder's (the candidate's from its bind, the current selection's from the
 * binding request's delta helper). An export-equivalent pair needs no pass;
 * an examined pair requires a complete retained-source examination. Without
 * it, the passes remain unavailable. `maxPublishedDays` is checked
 * (1..ANALYTICS_CATALOG_SHADOW_LIMITS.publishedDays) for the published-day pass.
 */
export async function computeAnalyticsCatalogShadow(input: {
  readonly kernelId: number;
  readonly from: AnalyticsCatalogShadowSelection;
  readonly candidate: AnalyticsCatalogShadowSelection;
  readonly fromDelta: readonly string[];
  readonly candidateDelta: readonly string[];
  readonly maxPublishedDays: number;
  readonly examination?: CatalogShadowExamination;
}): Promise<AnalyticsCatalogShadowReportCore> {
  if (!isRecord(input) || !Number.isSafeInteger(input.maxPublishedDays) || input.maxPublishedDays < 1
      || input.maxPublishedDays > ANALYTICS_CATALOG_SHADOW_LIMITS.publishedDays) {
    invalid();
  }
  const side = (selection: AnalyticsCatalogShadowSelection, delta: readonly string[]) => validSide({
    manifestVersion: selection?.manifestVersion,
    manifestDigest: selection?.manifestDigest,
    delta: validAnalyticsCatalogShadowDelta(delta),
  });
  const from = Object.freeze(side(input.from, input.fromDelta));
  const candidate = Object.freeze(side(input.candidate, input.candidateDelta));
  const basis = analyticsCatalogShadowBasis(from.delta, candidate.delta);
  const examination = basis === "examined" ? input.examination : undefined;
  const status = basis === "export_equivalent" ? "not_required" as const
    : examination === undefined ? "unavailable" as const : "complete" as const;
  const publishedDays = examination === undefined ? emptyPublishedDays(status)
    : Object.freeze({ ...emptyPublishedDays("complete"), examined: examination.examined,
      attributable: Object.freeze({ changed: examination.changed, equivalent: examination.equivalent,
        unchanged: examination.unchanged }), coverageUpgrades: examination.coverageUpgrades,
      largestAttributableDeltaUsd: examination.largestDeltaUsd, changedDays: examination.changedDays,
      changedDaysTruncated: examination.changedDaysTruncated });
  const passes: AnalyticsCatalogShadowPasses = Object.freeze({
    basis,
    kernelId: input.kernelId,
    from,
    candidate,
    ownerDays: Object.freeze({ status, groups: Object.freeze([]) }),
    publishedDays,
    preview: Object.freeze(examination !== undefined ? { ...examination.preview }
      : { status: basis === "export_equivalent" ? "not_required" : "unavailable", staleOwners: 0, bandDays: 0 }),
    ...(examination === undefined ? {} : { examination }),
  });
  return validAnalyticsCatalogShadowReportCore(Object.freeze({ ...passes, ...analyticsCatalogShadowVerdict(passes) }));
}

// ---------------------------------------------------------------------------
// The binding the shadow issues
// ---------------------------------------------------------------------------

/**
 * Whether the shadow issues a binding: only for a complete report whose
 * verdict is `no_change` or `equivalent_only`, or `changes` when the operator
 * gave `--accept-verdict=changes`. Never for `unproven` or `violation`.
 */
export function analyticsCatalogShadowBindingIssued(core: AnalyticsCatalogShadowReportCore,
  acceptVerdict: "changes" | null): boolean {
  const valid = validAnalyticsCatalogShadowReportCore(core);
  if (acceptVerdict !== null && acceptVerdict !== "changes") invalid();
  if (!valid.complete || !(CATALOG_SHADOW_BINDABLE_VERDICTS as readonly string[]).includes(valid.verdict)) return false;
  return valid.verdict !== "changes" || acceptVerdict === "changes";
}

/**
 * The report hash and the binding (null when not issued) for `schema`: the
 * binding hashes the schema, the kernel, the (from, candidate) pair, the
 * verdict and the report hash, exactly as the pin plan re-derives it.
 */
export async function analyticsCatalogShadowOutcome(core: AnalyticsCatalogShadowReportCore, { schema, acceptVerdict }: {
  readonly schema: string;
  readonly acceptVerdict: "changes" | null;
}): Promise<{ readonly reportSha256: string; readonly shadowBindingSha256: string | null }> {
  const valid = validAnalyticsCatalogShadowReportCore(core);
  const reportSha256 = await catalogShadowReportSha256(valid);
  if (!analyticsCatalogShadowBindingIssued(valid, acceptVerdict)) {
    return Object.freeze({ reportSha256, shadowBindingSha256: null });
  }
  const shadowBindingSha256 = await catalogShadowBindingSha256({
    schema,
    kernelId: valid.kernelId,
    from: { manifestVersion: valid.from.manifestVersion, manifestDigest: valid.from.manifestDigest },
    candidate: { manifestVersion: valid.candidate.manifestVersion, manifestDigest: valid.candidate.manifestDigest },
    verdict: valid.verdict as CatalogShadowBindableVerdict,
    reportSha256,
  });
  return Object.freeze({ reportSha256, shadowBindingSha256 });
}

// ---------------------------------------------------------------------------
// Pure helpers for shadow comparisons
// ---------------------------------------------------------------------------

/** An owner-day group is attributable iff its stored identity is (this kernel, the current selection's version). */
export function analyticsCatalogShadowGroupClass(stored: { readonly fromKernel: number; readonly fromManifest: number },
  current: { readonly kernelId: number; readonly manifestVersion: number }): AnalyticsCatalogShadowClass {
  if (!kernelId(stored?.fromKernel) || !version(stored?.fromManifest) || !kernelId(current?.kernelId)
      || !version(current?.manifestVersion)) {
    invalid();
  }
  return stored.fromKernel === current.kernelId && stored.fromManifest === current.manifestVersion
    ? "attributable" : "backlog";
}

/** A published head is attributable iff its stored spend registry is the current selection's registry. */
export function analyticsCatalogShadowHeadClass(headRegistrySha256: unknown,
  fromRegistrySha256: string): AnalyticsCatalogShadowClass {
  if (typeof fromRegistrySha256 !== "string" || !SHA256.test(fromRegistrySha256)) invalid();
  return headRegistrySha256 === fromRegistrySha256 ? "attributable" : "backlog";
}

/**
 * Whether a published head is skipped as identical: its stored registry and
 * pricing method are the candidate's, and the candidate adds no catalog delta
 * (a catalog delta can re-attribute events without moving the registry).
 */
export function analyticsCatalogShadowSkipsIdentical(head: { readonly registrySha256: unknown;
  readonly pricingMethodVersion: unknown }, candidate: { readonly registrySha256: string;
  readonly pricingMethodVersion: string; readonly delta: readonly string[] }): boolean {
  const delta = validAnalyticsCatalogShadowDelta(candidate?.delta);
  if (typeof candidate.registrySha256 !== "string" || !SHA256.test(candidate.registrySha256)
      || typeof candidate.pricingMethodVersion !== "string" || candidate.pricingMethodVersion.length === 0) {
    invalid();
  }
  return !delta.includes("catalog") && head?.registrySha256 === candidate.registrySha256
    && head?.pricingMethodVersion === candidate.pricingMethodVersion;
}

function knownCostUsd(spend: unknown): number | null {
  if (!isRecord(spend)) return null;
  const cost = spend.knownCostUsd;
  return typeof cost === "number" && Number.isFinite(cost) && cost >= 0 ? cost : null;
}

/**
 * |Δ knownCostUsd| between two published spend blocks, to six decimals, or
 * null when either side states no known cost (coverage unavailable, or no
 * spend block).
 */
export function spendDeltaUsd(before: unknown, after: unknown): string | null {
  const left = knownCostUsd(before);
  const right = knownCostUsd(after);
  if (left === null || right === null) return null;
  return Math.abs(right - left).toFixed(6);
}

/** The larger of two six-decimal dollar deltas (null is no delta). */
export function largerSpendDeltaUsd(left: string | null, right: string | null): string | null {
  for (const value of [left, right]) if (value !== null && (typeof value !== "string" || !USD.test(value))) invalid();
  if (left === null) return right;
  if (right === null) return left;
  return Number(right) > Number(left) ? right : left;
}

const COVERAGE_RANK: Readonly<Record<string, number>> = Object.freeze({ unavailable: 0, partial: 1, complete: 2 });

/** Whether the candidate moves a day's spend coverage up (unavailable < partial < complete). */
export function analyticsCatalogShadowCoverageUpgrade(before: unknown, after: unknown): boolean {
  const rank = (spend: unknown) => isRecord(spend) && typeof spend.coverage === "string"
    && Object.hasOwn(COVERAGE_RANK, spend.coverage) ? COVERAGE_RANK[spend.coverage]! : null;
  const left = rank(before);
  const right = rank(after);
  return left !== null && right !== null && right > left;
}

/** The changed days a report lists: unique, newest first, at most `limit`, and whether more were dropped. */
export function analyticsCatalogShadowChangedDays(days: readonly string[],
  limit: number = ANALYTICS_CATALOG_SHADOW_LIMITS.listedDays): { readonly changedDays: readonly string[];
  readonly changedDaysTruncated: boolean } {
  if (!Array.isArray(days) || !days.every(validAnalyticsCatalogShadowDay) || !Number.isSafeInteger(limit) || limit < 0
      || limit > ANALYTICS_CATALOG_SHADOW_LIMITS.listedDays) {
    invalid();
  }
  const unique = [...new Set(days)].sort().reverse();
  return Object.freeze({ changedDays: Object.freeze(unique.slice(0, limit)), changedDaysTruncated: unique.length > limit });
}

const DAY_MS = 86_400_000;
const dayNumber = (day: string) => Date.parse(`${day}T00:00:00Z`) / DAY_MS;
const dayText = (number: number) => new Date(number * DAY_MS).toISOString().slice(0, 10);

/** A day window, both ends inclusive. */
export interface AnalyticsCatalogShadowWindow {
  readonly fromDay: string;
  readonly throughDay: string;
}

/** What one window's examination reported: its published days, or that it hit a reprice cap. */
export type AnalyticsCatalogShadowWindowResult =
  | { readonly status: "examined"; readonly days: number }
  | { readonly status: "over_cap" };

/**
 * The published-day pass's paging. Windows of at most `windowDays` days, the
 * newest first, from `throughDay` down to `fromDay`; the pass covers at most
 * `maxDays` calendar days (every published day is one, so it examines at
 * most that many heads) and is `capped` when days older than that remain. A
 * window over a reprice cap (members, bytes or events) is halved, its newer
 * half first, down to one day; a single day over the cap counts in
 * `oversizedDays` and the pass moves on. `examine` is called once per
 * window, in order, and never with a window it already covered.
 */
export async function analyticsCatalogShadowPage({ fromDay, throughDay, windowDays = ANALYTICS_CATALOG_SHADOW_LIMITS.windowDays,
  maxDays, examine }: {
  readonly fromDay: string;
  readonly throughDay: string;
  readonly windowDays?: number;
  readonly maxDays: number;
  readonly examine: (window: AnalyticsCatalogShadowWindow) => Promise<AnalyticsCatalogShadowWindowResult>;
}): Promise<{ readonly status: "complete" | "capped"; readonly examinedDays: number; readonly coveredDays: number;
  readonly oversizedDays: number; readonly windows: number }> {
  if (!validAnalyticsCatalogShadowDay(fromDay) || !validAnalyticsCatalogShadowDay(throughDay) || fromDay > throughDay
      || !Number.isSafeInteger(windowDays) || windowDays < 1 || windowDays > ANALYTICS_CATALOG_SHADOW_LIMITS.windowDays
      || !Number.isSafeInteger(maxDays) || maxDays < 1 || maxDays > ANALYTICS_CATALOG_SHADOW_LIMITS.publishedDays
      || typeof examine !== "function") {
    invalid();
  }
  const oldest = dayNumber(fromDay);
  let next = dayNumber(throughDay);
  let coveredDays = 0;
  let examinedDays = 0;
  let oversizedDays = 0;
  let windows = 0;
  // Pending windows of the current span, newest first: [newest, oldest] day numbers.
  const pending: [number, number][] = [];
  while (pending.length > 0 || (next >= oldest && coveredDays < maxDays)) {
    if (pending.length === 0) {
      const span = Math.min(windowDays, maxDays - coveredDays, next - oldest + 1);
      pending.push([next, next - span + 1]);
      next -= span;
      coveredDays += span;
    }
    const [newest, oldestInWindow] = pending.shift()!;
    windows += 1;
    const result = await examine(Object.freeze({ fromDay: dayText(oldestInWindow), throughDay: dayText(newest) }));
    if (isRecord(result) && result.status === "examined" && count(result.days)
        && result.days <= newest - oldestInWindow + 1) {
      examinedDays += result.days;
    } else if (isRecord(result) && result.status === "over_cap") {
      if (newest === oldestInWindow) {
        oversizedDays += 1;
      } else {
        const middle = Math.floor((newest + oldestInWindow + 1) / 2);
        pending.unshift([newest, middle], [middle - 1, oldestInWindow]);
      }
    } else {
      invalid();
    }
  }
  return Object.freeze({ status: next >= oldest ? "capped" as const : "complete" as const, examinedDays, coveredDays,
    oversizedDays, windows });
}

export { CATALOG_SHADOW_BINDABLE_VERDICTS, CATALOG_SHADOW_VERDICTS };
