/**
 * analytics_v2 store, run side (K-SPLIT): the closed output validation every
 * write starts with, the shared chunked-insert helpers, the run's lock and
 * journal cursor, the run row, and the prior-state read. store.ts composes
 * these with store-derived.ts and store-publication.ts into the one write
 * transaction (writeRunOutputs); it re-exports this module's public names.
 *
 * Moved out of store.ts unchanged in behaviour. Errors carry closed codes, a
 * field path at most and a SQLSTATE; never a driver message, SQL text, bind
 * value or kernel value.
 */

import { canonicalJson } from "../canonical-json";
import { sha256Hex } from "../crypto";
import type { PostgresClient } from "../postgres-client";
import {
  ANALYTICS_V2_CACHE_BAND_COUNTERS,
  ANALYTICS_V2_CONTRACT_VERSION,
  ANALYTICS_V2_DAILY_MEMBER_ORIGINS,
  ANALYTICS_V2_MODES,
  ANALYTICS_V2_OWNER_DAY_REFUSAL_REASONS,
  ANALYTICS_V2_OWNER_DIGEST_PATTERN,
  ANALYTICS_V2_OWNER_SOURCES,
  ANALYTICS_V2_PHASES,
  ANALYTICS_V2_REFRESH_LOCK_KEY,
  ANALYTICS_V2_REFUSAL_FAMILIES,
  ANALYTICS_V2_REFUSAL_REASONS,
  ANALYTICS_V2_SHA256_PATTERN,
  ANALYTICS_V2_SINGLETON_ID,
  ANALYTICS_V2_TABLES,
  type AnalyticsV2DailyMember,
  type AnalyticsV2Day,
  type AnalyticsV2Mode,
  type AnalyticsV2OwnerSetBootstrap,
  type AnalyticsV2OwnerSetSummary,
  type AnalyticsV2OwnerResources,
  type AnalyticsV2Phase,
  type AnalyticsV2PublicationSummary,
  type AnalyticsV2Refusal,
  type AnalyticsV2RunOutputs,
  type AnalyticsV2RunResources,
} from "./contract";
import { ANALYTICS_V2_NO_EXCLUSIONS_SHA256 } from "./exclusions";
import { analyticsV2PerformanceCatalog } from "./performance-catalog-reader";
import {
  ANALYTICS_V2_PERFORMANCE_PERIODS,
  ANALYTICS_V2_PERFORMANCE_PLACEHOLDER_REVISION,
  ANALYTICS_V2_PERFORMANCE_SLOTS,
  ANALYTICS_V2_PERFORMANCE_SPEED_MODES,
  ANALYTICS_V2_PERFORMANCE_WITHHELD_CODES,
  analyticsV2PerformanceContentSha256,
  analyticsV2PerformanceSlotKey,
  type AnalyticsV2PerformanceCandidate,
  type AnalyticsV2PerformanceStoreErrorCode,
  type AnalyticsV2PerformanceSummary,
  type AnalyticsV2PerformanceWithheld,
} from "./performance-publication-contract";
import { INTERIM_PUBLIC_READ_ROW_ID, INTERIM_PUBLIC_READ_TABLE } from "./interim-public-read";
import { validAnalyticsV2KernelEntry, type AnalyticsV2RunStamp } from "./kernel";
import {
  ANALYTICS_V2_MAX_PRICE_INPUT_EVENTS,
  ANALYTICS_V2_PRICE_CARD_ID,
  ANALYTICS_V2_PRICE_INPUTS_CODEC,
  ANALYTICS_V2_PRICE_PROJECTION_VERSION,
} from "./price-attribution";
import type { AnalyticsV2PriceTransitionProof } from "./price-transition";
import { analyticsV2OutputRowBytes } from "./resources";

/**
 * REV-SEED's revision-floor tables (primary migration
 * 0071_analytics_v2_revision_floor.sql): Cloudflare's last published revision per day
 * and the floor's singleton provenance. The cutover import writes them once;
 * the store and the Job only read them. They are named here, in the store's
 * plumbing, not in contract.ts: contract.ts is in the kernel compute closure
 * (cloud-run/analytics-kernel-closure.mjs), and a revision floor decides no
 * kernel value, so naming it there would mint a new compute class.
 */
export const ANALYTICS_V2_REVISION_FLOOR_TABLES = Object.freeze({
  revisionFloor: "analytics_v2_revision_floor",
  revisionFloorSource: "analytics_v2_revision_floor_source",
} as const);
/** Their columns, in DDL order, and primary keys (the PG17 spec holds the migration to them). */
export const ANALYTICS_V2_REVISION_FLOOR_COLUMNS = Object.freeze({
  revisionFloor: Object.freeze(["day", "revision"] as const),
  revisionFloorSource: Object.freeze([
    "id", "provenance", "seal_id", "floor_sha256", "fence_receipt_sha256", "analytics_bookmark_sha256",
    "source_commit", "captured_at", "day_count", "max_revision", "loaded_at",
  ] as const),
} as const);
export const ANALYTICS_V2_REVISION_FLOOR_PRIMARY_KEYS = Object.freeze({
  revisionFloor: Object.freeze(["day"] as const),
  revisionFloorSource: Object.freeze(["id"] as const),
} as const);

/** The ten closed cache-continuity bands (d43c8f92 CACHE_RETENTION_BAND_IDS). */
export const ANALYTICS_V2_CACHE_BANDS = Object.freeze([
  "under_one_minute",
  "one_to_two_minutes",
  "two_to_five_minutes",
  "five_to_ten_minutes",
  "ten_to_thirty_minutes",
  "thirty_minutes_to_one_hour",
  "one_to_two_hours",
  "two_to_six_hours",
  "six_to_twenty_four_hours",
  "over_twenty_four_hours",
] as const);

/** Payload fields this store assigns at publication; excluded from the digest. */
export const ANALYTICS_V2_DAILY_REVISION_FIELDS = Object.freeze([
  "aggregateId",
  "revision",
  "releasedAt",
] as const);

/**
 * Cap on one published daily payload, in bytes of its jsonb text form: the
 * same measure as 0059's CHECK (octet_length(payload::text)), so the store
 * refuses an oversized payload with its own code before the CHECK can.
 */
export const ANALYTICS_V2_MAX_DAILY_PAYLOAD_BYTES = 262_144;
/** Highest revisionSeed accepted; revision is a PostgreSQL integer. */
export const ANALYTICS_V2_MAX_REVISION_SEED = 2_000_000_000;

/**
 * Bounded outputs: a run beyond these is refused before any write. `owners`
 * equals A-1's roster bound (owners.ts MAX_ANALYTICS_V2_OWNERS), so every
 * roster A-1 can list can be written.
 */
export const ANALYTICS_V2_OUTPUT_LIMITS = Object.freeze({
  owners: 100_000,
  ownerDays: 4_000_000,
  cacheBands: 8_000_000,
  ownerModelDates: 2_000_000,
  days: 4_096,
  refusals: 4_000_000,
});

export const WRITE_STATEMENT_TIMEOUT_MILLISECONDS = 300_000;
export const WRITE_LOCK_TIMEOUT_MILLISECONDS = 5_000;
const CHUNK_MAX_ROWS = 5_000;
const OWNER_DAY_PRICE_KEYS = "cardIds,day,inputs,ownerDigest,partiallyPricedEvents,unpricedEvents,usageEvents";
const OWNER_DAY_PRICE_INPUT_KEYS = "codec,data,events,projectionVersion,sha256";
const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u;
const CHUNK_MAX_BYTES = 4 * 1024 * 1024;
const MAX_JSON_DEPTH = 64;
const SCHEMA_IDENTIFIER = /^[a-z_][a-z0-9_]{0,62}$/u;
export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
const DAY = /^\d{4}-\d{2}-\d{2}$/u;
const CACHE_LABEL = /^[A-Za-z0-9._:-]{1,64}$/u;
export const DECIMAL = /^(?:0|[1-9]\d{0,18})$/u;
const MILLISECONDS_PER_DAY = 86_400_000;

export type AnalyticsV2StoreErrorCode =
  | "ANALYTICS_V2_SCHEMA_INVALID"
  | "ANALYTICS_V2_OUTPUTS_INVALID"
  | "ANALYTICS_V2_OUTPUTS_CAPACITY_EXCEEDED"
  | "ANALYTICS_V2_DAILY_DIGEST_MISMATCH"
  | "ANALYTICS_V2_DAILY_PAYLOAD_TOO_LARGE"
  | "ANALYTICS_V2_RUN_INVALID"
  | "ANALYTICS_V2_REFRESH_LOCK_NOT_HELD"
  | "ANALYTICS_V2_CURSOR_MOVED"
  | "ANALYTICS_V2_CURSOR_REGRESSION"
  | "ANALYTICS_V2_PUBLICATION_CONFLICT"
  | "ANALYTICS_V2_STATE_INVALID"
  | "ANALYTICS_V2_READ_FAILED"
  | "ANALYTICS_V2_WRITE_FAILED"
  | "ANALYTICS_V2_KERNEL_CONFLICT"
  | "ANALYTICS_V2_KERNEL_REGRESSION"
  // K-PERCARD (store-price.ts).
  | "ANALYTICS_V2_KERNEL_PRICES_CONFLICT"
  | "ANALYTICS_V2_PRICE_CARD_UNREGISTERED"
  | "ANALYTICS_V2_PRICE_BASIS_CONFLICT"
  | "ANALYTICS_V2_PRICE_TRANSITION_STALE"
  | "ANALYTICS_V2_PRICE_STATE_INVALID"
  // E-OWNERSET (store-owner-sets.ts).
| "ANALYTICS_V2_OWNER_SET_CHANGED"
  | AnalyticsV2PerformanceStoreErrorCode
  // S-PRICE write identity (store-price.ts assertAnalyticsV2WriteIdentity,
  // registerAnalyticsV2PriceIdentity); ANALYTICS_V2_WRITE_IDENTITY_CODES.
  | "ANALYTICS_V2_PRICE_IDENTITY_MISMATCH"
  | "ANALYTICS_V2_MANIFEST_PRICES_CONFLICT"
  | "ANALYTICS_V2_PRICE_IDENTITY_SCHEMA_UNAVAILABLE"
  | "ANALYTICS_V2_CATALOG_PIN_MOVED"
  | "ANALYTICS_V2_CATALOG_STORE_TAMPERED"
  | "ANALYTICS_V2_CATALOG_STORE_UNAVAILABLE"
  | "ANALYTICS_V2_CATALOG_REPLAY_SOURCE_UNAVAILABLE"
  | "ANALYTICS_V2_CATALOG_REPLAY_SOURCE_CHANGED";

/**
 * The closed codes of the write-identity check every analytics write runs
 * (S-PRICE section 5.4): the identity the run writes under is not the
 * process's, a stored manifest identity disagrees, the schema predates the
 * identity tables (G1), or the catalog write guard refused (the pin moved,
 * the stored manifest was tampered with, or the guard could not run). The
 * reprice lane passes exactly these through (reprice-store.ts).
 */
export const ANALYTICS_V2_WRITE_IDENTITY_CODES = Object.freeze([
  "ANALYTICS_V2_PRICE_IDENTITY_MISMATCH",
  "ANALYTICS_V2_MANIFEST_PRICES_CONFLICT",
  "ANALYTICS_V2_PRICE_IDENTITY_SCHEMA_UNAVAILABLE",
  "ANALYTICS_V2_CATALOG_PIN_MOVED",
  "ANALYTICS_V2_CATALOG_STORE_TAMPERED",
  "ANALYTICS_V2_CATALOG_STORE_UNAVAILABLE",
] as const satisfies readonly AnalyticsV2StoreErrorCode[]);

/** Safe store failure: a closed code, an optional field path and SQLSTATE. */
export class AnalyticsV2StoreError extends Error {
  readonly code: AnalyticsV2StoreErrorCode;
  readonly field: string | undefined;
  readonly sqlState: string | undefined;

  constructor(code: AnalyticsV2StoreErrorCode, details: { field?: string; sqlState?: string } = {}) {
    super(code);
    this.name = "AnalyticsV2StoreError";
    this.code = code;
    this.field = details.field;
    this.sqlState = details.sqlState;
  }
}

export function fail(code: AnalyticsV2StoreErrorCode, field?: string): never {
  throw new AnalyticsV2StoreError(code, field === undefined ? {} : { field });
}

export function invalid(field: string): never {
  fail("ANALYTICS_V2_OUTPUTS_INVALID", field);
}

export function sqlStateOf(error: unknown): string | undefined {
  if (error === null || typeof error !== "object") return undefined;
  try {
    const code = Reflect.get(error, "code");
    return typeof code === "string" && /^[0-9A-Z]{5}$/u.test(code) ? code : undefined;
  } catch {
    return undefined;
  }
}

export function quoteSchema(schema: unknown): string {
  if (typeof schema !== "string" || !SCHEMA_IDENTIFIER.test(schema)
      || schema.startsWith("pg_") || schema === "information_schema") {
    fail("ANALYTICS_V2_SCHEMA_INVALID");
  }
  return `"${schema}"`;
}

export function relation(schema: string, table: string): string {
  return `${schema}."${table}"`;
}

/** A UTC calendar day that round-trips through Date. */
export function isAnalyticsV2Day(value: unknown): value is AnalyticsV2Day {
  if (typeof value !== "string" || !DAY.test(value)) return false;
  const parsed = Date.parse(`${value}T00:00:00.000Z`);
  return Number.isFinite(parsed) && new Date(parsed).toISOString().slice(0, 10) === value;
}

/** The UTC day of an epoch-millisecond instant. */
export function analyticsV2UtcDay(nowMs: number): AnalyticsV2Day {
  return new Date(Math.floor(nowMs / MILLISECONDS_PER_DAY) * MILLISECONDS_PER_DAY)
    .toISOString().slice(0, 10);
}

export function plainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/**
 * Refuse anything JSON or jsonb would silently alter: undefined, functions,
 * symbols, bigint, non-finite numbers, NUL characters, class instances (Map,
 * Date) and excessive depth.
 */
export function assertJsonValue(value: unknown, field: string, depth = 0): void {
  if (depth > MAX_JSON_DEPTH) invalid(field);
  if (value === null || typeof value === "boolean") return;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) invalid(field);
    return;
  }
  if (typeof value === "string") {
    if (value.includes("\u0000")) invalid(field);
    return;
  }
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index += 1) {
      if (!Object.hasOwn(value, index)) invalid(field);
      assertJsonValue(value[index], field, depth + 1);
    }
    return;
  }
  if (!plainObject(value)) invalid(field);
  for (const key of Object.keys(value)) {
    if (key.includes("\u0000")) invalid(field);
    assertJsonValue(value[key], field, depth + 1);
  }
}

function contentOf(payload: Record<string, unknown>): Record<string, unknown> {
  const content: Record<string, unknown> = {};
  for (const key of Object.keys(payload)) {
    if (!(ANALYTICS_V2_DAILY_REVISION_FIELDS as readonly string[]).includes(key)) {
      content[key] = payload[key];
    }
  }
  return content;
}

/**
 * The digest a daily candidate must carry as payloadSha256: SHA-256 of the
 * canonical JSON of the payload without aggregateId, revision and releasedAt.
 * computeAnalyticsV2 (A-2) should call this rather than re-implement it.
 */
export async function analyticsV2DailyContentSha256(payload: unknown): Promise<string> {
  if (!plainObject(payload)) invalid("dailyCandidates.payload");
  assertJsonValue(payload, "dailyCandidates.payload");
  return sha256Hex(canonicalJson(contentOf(payload)));
}

/** The published payload: the content plus the store-assigned revision fields. */
export function stampAnalyticsV2DailyPayload(
  payload: Record<string, unknown>,
  stamp: { readonly day: AnalyticsV2Day; readonly revision: number; readonly releasedAt: string },
): Record<string, unknown> {
  return {
    ...contentOf(payload),
    aggregateId: `community-daily:${stamp.day}:r${stamp.revision}`,
    revision: stamp.revision,
    releasedAt: stamp.releasedAt,
  };
}

export function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

export function sortedDays(days: Iterable<AnalyticsV2Day>): AnalyticsV2Day[] {
  return [...new Set(days)].sort(compareText);
}

function assertCapacity(length: number, limit: number, field: string): void {
  if (length > limit) fail("ANALYTICS_V2_OUTPUTS_CAPACITY_EXCEEDED", field);
}

function assertArray(value: unknown, field: string): asserts value is readonly unknown[] {
  if (!Array.isArray(value)) invalid(field);
}

function assertOwnerDigest(value: unknown, owners: ReadonlySet<string>, field: string): string {
  if (typeof value !== "string" || !ANALYTICS_V2_OWNER_DIGEST_PATTERN.test(value)
      || !owners.has(value)) {
    invalid(field);
  }
  return value;
}

function assertDay(value: unknown, field: string): AnalyticsV2Day {
  if (!isAnalyticsV2Day(value)) invalid(field);
  return value;
}

export function assertNonNegativeSafeInteger(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) invalid(field);
  return value;
}

export interface PreparedDailyCandidate {
  readonly day: AnalyticsV2Day;
  readonly payload: Record<string, unknown>;
  readonly payloadSha256: string;
  /** The day's owner set after this publication, in owner-digest order (E-OWNERSET). */
  readonly members: readonly AnalyticsV2DailyMember[];
  readonly bootstrap: AnalyticsV2OwnerSetBootstrap | null;
}

export interface PreparedOutputs {
  readonly mode: AnalyticsV2Mode;
  readonly nowMs: number;
  readonly revisionSeed: number;
  readonly ownerDigests: readonly string[];
  /** Owners this run computed (source 'effective'); only their rows are replaced. */
  readonly computedOwnerDigests: readonly string[];
  readonly dailyCandidates: readonly PreparedDailyCandidate[];
  readonly blockedDays: readonly AnalyticsV2Day[];
  readonly ownerSets: AnalyticsV2OwnerSetSummary;
  readonly refusals: readonly AnalyticsV2Refusal[];
  readonly lastSequence: number | null;
  readonly timings: Readonly<Partial<Record<AnalyticsV2Phase, number>>>;
  readonly resources: AnalyticsV2RunResources | null;
  /** The run's performance publication, validated; null when the run carries none (store.ts writes nothing). */
  readonly performance: PreparedPerformance | null;
}

/**
 * A run's validated performance outputs: the candidates in slot order (all
 * twelve, or none when the fold withheld), the fold's summary and withhold
 * code, and the bytes the candidates charged to the run's output account.
 */
export interface PreparedPerformance {
  readonly candidates: readonly AnalyticsV2PerformanceCandidate[];
  readonly summary: AnalyticsV2PerformanceSummary;
  readonly withheld: AnalyticsV2PerformanceWithheld | null;
  readonly chargedBytes: number;
}

function refusalKey(refusal: AnalyticsV2Refusal): string {
  return `${refusal.ownerDigest}\u0001${refusal.day ?? ""}\u0001${refusal.family}\u0001${refusal.reason}`;
}

export function validTimings(value: unknown, field: string): Partial<Record<AnalyticsV2Phase, number>> {
  if (!plainObject(value)) invalid(field);
  const timings: Partial<Record<AnalyticsV2Phase, number>> = {};
  for (const key of Object.keys(value)) {
    if (!(ANALYTICS_V2_PHASES as readonly string[]).includes(key)) invalid(field);
    const entry = value[key];
    if (typeof entry !== "number" || !Number.isFinite(entry) || entry < 0) invalid(field);
    timings[key as AnalyticsV2Phase] = entry;
  }
  return timings;
}

const RESOURCE_CONFIGURATION_KEYS =
  "maxDayOccurrences,maxDayRecordBytes,memoryBudgetBytes,memoryModel,outputBudgetBytes,outputModel";
const OWNER_RESOURCE_KEYS =
  "admitted,analysisUsage,estimateBytes,heapPeakBytes,maxDayOccurrences,outputBytes,ownerDigest,quota,session,usage";
const MEMORY_MODEL = /^analytics-v2-memory-model-v[0-9]+$/u;
const OUTPUT_MODEL = /^analytics-v2-output-model-v[0-9]+$/u;

/**
 * The run's resource record (contract AnalyticsV2RunResources): closed keys,
 * one entry per effective owner in digest order, and `admitted` false exactly
 * for the owners refused as a whole (an owner-family refusal).
 */
function validResources(value: unknown, effective: ReadonlySet<string>,
  refusedOwners: ReadonlySet<string>): AnalyticsV2RunResources | null {
  if (value === undefined) return null;
  if (!plainObject(value) || Object.keys(value).sort().join(",") !== "account,configuration,owners") invalid("resources");
  const configuration = value.configuration;
  if (!plainObject(configuration) || Object.keys(configuration).sort().join(",") !== RESOURCE_CONFIGURATION_KEYS
      || typeof configuration.memoryModel !== "string" || !MEMORY_MODEL.test(configuration.memoryModel)
      || typeof configuration.outputModel !== "string" || !OUTPUT_MODEL.test(configuration.outputModel)) {
    invalid("resources.configuration");
  }
  for (const name of ["memoryBudgetBytes", "maxDayOccurrences", "maxDayRecordBytes", "outputBudgetBytes"]) {
    if (assertNonNegativeSafeInteger(configuration[name], `resources.configuration.${name}`) < 1) {
      invalid(`resources.configuration.${name}`);
    }
  }
  assertArray(value.owners, "resources.owners");
  assertCapacity(value.owners.length, ANALYTICS_V2_OUTPUT_LIMITS.owners, "resources.owners");
  const owners: AnalyticsV2OwnerResources[] = [];
  let previous = "";
  for (const entry of value.owners) {
    if (!plainObject(entry) || Object.keys(entry).sort().join(",") !== OWNER_RESOURCE_KEYS) invalid("resources.owners");
    assertOwnerDigest(entry.ownerDigest, effective, "resources.owners.ownerDigest");
    if ((entry.ownerDigest as string) <= previous) invalid("resources.owners.ownerDigest");
    previous = entry.ownerDigest as string;
    for (const name of ["usage", "quota", "session", "analysisUsage", "maxDayOccurrences", "estimateBytes",
      "outputBytes"]) {
      assertNonNegativeSafeInteger(entry[name], `resources.owners.${name}`);
    }
    if (typeof entry.admitted !== "boolean" || entry.admitted === refusedOwners.has(entry.ownerDigest as string)) {
      invalid("resources.owners.admitted");
    }
    if (entry.heapPeakBytes !== null) assertNonNegativeSafeInteger(entry.heapPeakBytes, "resources.owners.heapPeakBytes");
    if (!entry.admitted && entry.heapPeakBytes !== null) invalid("resources.owners.heapPeakBytes");
    owners.push(entry as unknown as AnalyticsV2OwnerResources);
  }
  if (owners.length !== effective.size) invalid("resources.owners");
  const account = value.account;
  if (!plainObject(account)
      || Object.keys(account).sort().join(",") !== "accountBytes,heldInputBytes,outputBudgetBytes") {
    invalid("resources.account");
  }
  const heldInputBytes = assertNonNegativeSafeInteger(account.heldInputBytes, "resources.account.heldInputBytes");
  const accountBytes = assertNonNegativeSafeInteger(account.accountBytes, "resources.account.accountBytes");
  const outputBudgetBytes = assertNonNegativeSafeInteger(account.outputBudgetBytes,
    "resources.account.outputBudgetBytes");
  if (heldInputBytes > accountBytes
      || owners.reduce((total, entry) => total + entry.outputBytes, heldInputBytes) > accountBytes) {
    invalid("resources.account");
  }
  // The budget the account was held to: the configured one, or that plus the
  // part of the memory budget the largest admitted estimate left
  // (resources.ts analyticsV2OutputBudget). A completed run stayed within it.
  const configuredOutput = configuration.outputBudgetBytes as number;
  const largestAdmitted = owners.filter((entry) => entry.admitted)
    .reduce((largest, entry) => Math.max(largest, entry.estimateBytes), 0);
  const memoryBudget = configuration.memoryBudgetBytes as number;
  if (accountBytes > outputBudgetBytes || largestAdmitted > memoryBudget
      || (outputBudgetBytes !== configuredOutput
        && outputBudgetBytes !== configuredOutput + memoryBudget - largestAdmitted)) {
    invalid("resources.account.outputBudgetBytes");
  }
  return { configuration: configuration as unknown as AnalyticsV2RunResources["configuration"], owners,
    account: { heldInputBytes, accountBytes, outputBudgetBytes } };
}

/**
 * Validate one run's outputs against the contract and the 0059 constraints
 * before any database work, and verify every daily candidate's digest.
 * Exported so the Job and specs can check outputs without writing.
 */
export async function assertAnalyticsV2RunOutputs(
  outputs: AnalyticsV2RunOutputs,
  horizon: AnalyticsV2RunHorizon,
): Promise<void> {
  await prepareOutputs(outputs, validHorizon(horizon));
}

/**
 * The owner-scoped rows one run recomputes. A computed owner's owner_day rows
 * from ownerDayFromDay and cache_bands rows from cacheBandsFromDay are
 * replaced; its older rows are retained untouched.
 */
export interface AnalyticsV2RunHorizon {
  readonly ownerDayFromDay: AnalyticsV2Day;
  readonly cacheBandsFromDay: AnalyticsV2Day;
}

export function validHorizon(value: unknown): AnalyticsV2RunHorizon {
  if (!plainObject(value) || !isAnalyticsV2Day(value.ownerDayFromDay)
      || !isAnalyticsV2Day(value.cacheBandsFromDay)) {
    fail("ANALYTICS_V2_RUN_INVALID", "horizon");
  }
  return { ownerDayFromDay: value.ownerDayFromDay, cacheBandsFromDay: value.cacheBandsFromDay };
}

export async function prepareOutputs(outputs: AnalyticsV2RunOutputs, horizon: AnalyticsV2RunHorizon): Promise<PreparedOutputs> {
  if (!plainObject(outputs)) invalid("outputs");
  if (outputs.contractVersion !== ANALYTICS_V2_CONTRACT_VERSION) invalid("contractVersion");
  if (!(ANALYTICS_V2_MODES as readonly string[]).includes(outputs.mode)) invalid("mode");
  const nowMs = assertNonNegativeSafeInteger(outputs.nowMs, "nowMs");
  if (outputs.today !== analyticsV2UtcDay(nowMs)) invalid("today");
  const revisionSeed = assertNonNegativeSafeInteger(outputs.revisionSeed, "revisionSeed");
  if (revisionSeed > ANALYTICS_V2_MAX_REVISION_SEED) invalid("revisionSeed");

  assertArray(outputs.owners, "owners");
  assertCapacity(outputs.owners.length, ANALYTICS_V2_OUTPUT_LIMITS.owners, "owners");
  const owners = new Set<string>();
  const computed = new Set<string>();
  for (const owner of outputs.owners) {
    if (!plainObject(owner) || typeof owner.ownerDigest !== "string"
        || !ANALYTICS_V2_OWNER_DIGEST_PATTERN.test(owner.ownerDigest)
        || owners.has(owner.ownerDigest)
        || typeof owner.participantId !== "string" || owner.participantId.length === 0
        || !(ANALYTICS_V2_OWNER_SOURCES as readonly string[]).includes(owner.source)
        || ![owner.hasV1, owner.hasV11, owner.hasV12, owner.hasLegacy, owner.hasEffective]
          .every((flag) => typeof flag === "boolean")) {
      invalid("owners");
    }
    owners.add(owner.ownerDigest);
    if (owner.source === "effective") computed.add(owner.ownerDigest);
  }
  // An effective owner refused as a whole (an owner-family refusal, such as
  // memory_budget) was not computed: it writes no owner-scoped row and its
  // stored rows are retained like any other uncomputed owner's.
  const effective = new Set(computed);
  assertArray(outputs.refusals, "refusals");
  const refusedOwners = new Set<string>();
  for (const refusal of outputs.refusals) {
    if (plainObject(refusal) && refusal.family === "owner" && typeof refusal.ownerDigest === "string"
        && effective.has(refusal.ownerDigest)) {
      refusedOwners.add(refusal.ownerDigest);
      computed.delete(refusal.ownerDigest);
    }
  }

  assertArray(outputs.ownerDays, "ownerDays");
  assertCapacity(outputs.ownerDays.length, ANALYTICS_V2_OUTPUT_LIMITS.ownerDays, "ownerDays");
  for (const row of outputs.ownerDays) {
    if (!plainObject(row)) invalid("ownerDays");
    assertOwnerDigest(row.ownerDigest, computed, "ownerDays.ownerDigest");
    if (assertDay(row.day, "ownerDays.day") < horizon.ownerDayFromDay) invalid("ownerDays.day");
    const hasDaily = row.daily !== null && row.daily !== undefined;
    const hasRefusal = row.refusal !== null && row.refusal !== undefined;
    if (hasDaily === hasRefusal) invalid("ownerDays.daily");
    if (hasDaily) assertJsonValue(row.daily, "ownerDays.daily");
    if (hasRefusal && !(ANALYTICS_V2_OWNER_DAY_REFUSAL_REASONS as readonly string[]).includes(row.refusal as string)) {
      invalid("ownerDays.refusal");
    }
  }

  // K-PERCARD: one price row per owner-day row with daily values, and no other.
  assertArray(outputs.ownerDayPrices, "ownerDayPrices");
  assertCapacity(outputs.ownerDayPrices.length, ANALYTICS_V2_OUTPUT_LIMITS.ownerDays, "ownerDayPrices");
  const pricedDays = new Set<string>();
  for (const row of outputs.ownerDays) {
    if (row.daily !== null && row.daily !== undefined) pricedDays.add(`${row.ownerDigest}:${row.day}`);
  }
  const priceRows = new Set<string>();
  for (const row of outputs.ownerDayPrices) {
    if (!plainObject(row) || Object.keys(row).sort().join(",") !== OWNER_DAY_PRICE_KEYS) invalid("ownerDayPrices");
    assertOwnerDigest(row.ownerDigest, computed, "ownerDayPrices.ownerDigest");
    const key = `${row.ownerDigest}:${assertDay(row.day, "ownerDayPrices.day")}`;
    if (!pricedDays.has(key) || priceRows.has(key)) invalid("ownerDayPrices.day");
    priceRows.add(key);
    assertArray(row.cardIds, "ownerDayPrices.cardIds");
    for (const [index, cardId] of row.cardIds.entries()) {
      if (typeof cardId !== "string" || !ANALYTICS_V2_PRICE_CARD_ID.test(cardId)
          || (index > 0 && compareText(row.cardIds[index - 1] as string, cardId) >= 0)) invalid("ownerDayPrices.cardIds");
    }
    const usage = assertNonNegativeSafeInteger(row.usageEvents, "ownerDayPrices.usageEvents");
    const unpriced = assertNonNegativeSafeInteger(row.unpricedEvents, "ownerDayPrices.unpricedEvents");
    const partial = assertNonNegativeSafeInteger(row.partiallyPricedEvents, "ownerDayPrices.partiallyPricedEvents");
    if (usage > ANALYTICS_V2_MAX_PRICE_INPUT_EVENTS || unpriced + partial > usage) invalid("ownerDayPrices.usageEvents");
    const inputs = row.inputs as unknown;
    if (!plainObject(inputs) || Object.keys(inputs).sort().join(",") !== OWNER_DAY_PRICE_INPUT_KEYS
        || inputs.projectionVersion !== ANALYTICS_V2_PRICE_PROJECTION_VERSION || inputs.codec !== ANALYTICS_V2_PRICE_INPUTS_CODEC
        || typeof inputs.sha256 !== "string" || !ANALYTICS_V2_SHA256_PATTERN.test(inputs.sha256)
        || inputs.events !== usage || typeof inputs.data !== "string" || inputs.data.length === 0
        || !BASE64.test(inputs.data)) {
      invalid("ownerDayPrices.inputs");
    }
  }
  if (priceRows.size !== pricedDays.size) invalid("ownerDayPrices");

  assertArray(outputs.cacheBands, "cacheBands");
  assertCapacity(outputs.cacheBands.length, ANALYTICS_V2_OUTPUT_LIMITS.cacheBands, "cacheBands");
  for (const row of outputs.cacheBands) {
    if (!plainObject(row)) invalid("cacheBands");
    assertOwnerDigest(row.ownerDigest, computed, "cacheBands.ownerDigest");
    if (assertDay(row.day, "cacheBands.day") < horizon.cacheBandsFromDay) invalid("cacheBands.day");
    if (typeof row.model !== "string" || !CACHE_LABEL.test(row.model)) invalid("cacheBands.model");
    if (typeof row.effort !== "string" || !CACHE_LABEL.test(row.effort)) invalid("cacheBands.effort");
    if (!(ANALYTICS_V2_CACHE_BANDS as readonly string[]).includes(row.band)) invalid("cacheBands.band");
    if (!plainObject(row.counters)
        || Object.keys(row.counters).length !== ANALYTICS_V2_CACHE_BAND_COUNTERS.length) {
      invalid("cacheBands.counters");
    }
    const counters = row.counters as Record<string, unknown>;
    for (const name of ANALYTICS_V2_CACHE_BAND_COUNTERS) {
      assertNonNegativeSafeInteger(counters[name], `cacheBands.counters.${name}`);
    }
    const value = (name: (typeof ANALYTICS_V2_CACHE_BAND_COUNTERS)[number]) => counters[name] as number;
    if (value("reused_more_than_half") > value("adjacencies")
        || value("matched_or_exceeded") > value("reused_more_than_half")
        || value("unordered_ties") > value("adjacencies")
        || value("sessions") > value("adjacencies")) {
      invalid("cacheBands.counters");
    }
  }

  assertArray(outputs.ownerFits, "ownerFits");
  assertCapacity(outputs.ownerFits.length, ANALYTICS_V2_OUTPUT_LIMITS.owners, "ownerFits");
  for (const row of outputs.ownerFits) {
    if (!plainObject(row)) invalid("ownerFits");
    assertOwnerDigest(row.ownerDigest, computed, "ownerFits.ownerDigest");
    assertDay(row.asOfDay, "ownerFits.asOfDay");
    if (row.fits === null || row.fits === undefined) invalid("ownerFits.fits");
    assertJsonValue(row.fits, "ownerFits.fits");
  }

  assertArray(outputs.ownerModelDates, "ownerModelDates");
  assertCapacity(outputs.ownerModelDates.length, ANALYTICS_V2_OUTPUT_LIMITS.ownerModelDates, "ownerModelDates");
  for (const row of outputs.ownerModelDates) {
    if (!plainObject(row)) invalid("ownerModelDates");
    assertOwnerDigest(row.ownerDigest, computed, "ownerModelDates.ownerDigest");
    assertDay(row.day, "ownerModelDates.day");
    if (row.result === null || row.result === undefined) invalid("ownerModelDates.result");
    assertJsonValue(row.result, "ownerModelDates.result");
  }

  assertArray(outputs.blockedDays, "blockedDays");
  assertCapacity(outputs.blockedDays.length, ANALYTICS_V2_OUTPUT_LIMITS.days, "blockedDays");
  const blocked = new Set<string>();
  for (const day of outputs.blockedDays) {
    assertDay(day, "blockedDays");
    if (blocked.has(day)) invalid("blockedDays");
    blocked.add(day);
  }

  assertArray(outputs.dailyCandidates, "dailyCandidates");
  assertCapacity(outputs.dailyCandidates.length, ANALYTICS_V2_OUTPUT_LIMITS.days, "dailyCandidates");
  const candidateDays = new Set<string>();
  const dailyCandidates: PreparedDailyCandidate[] = [];
  for (const candidate of outputs.dailyCandidates) {
    if (!plainObject(candidate)) invalid("dailyCandidates");
    const day = assertDay(candidate.day, "dailyCandidates.day");
    if (candidateDays.has(day) || blocked.has(day)) invalid("dailyCandidates.day");
    candidateDays.add(day);
    if (!plainObject(candidate.payload) || candidate.payload.day !== day) {
      invalid("dailyCandidates.payload");
    }
    if (typeof candidate.payloadSha256 !== "string"
        || !ANALYTICS_V2_SHA256_PATTERN.test(candidate.payloadSha256)) {
      invalid("dailyCandidates.payloadSha256");
    }
    const digest = await analyticsV2DailyContentSha256(candidate.payload);
    if (digest !== candidate.payloadSha256) fail("ANALYTICS_V2_DAILY_DIGEST_MISMATCH", "dailyCandidates.payloadSha256");
    const members = validMembers(candidate.members, computed, candidate.payload);
    dailyCandidates.push({ day, payload: candidate.payload, payloadSha256: digest, members,
      bootstrap: validBootstrap(candidate.bootstrap, members, day) });
  }
  dailyCandidates.sort((left, right) => compareText(left.day, right.day));
  const ownerSets = validOwnerSetSummary(outputs.ownerSets, blocked);

  if (outputs.preview !== null) {
    if (outputs.preview === undefined) invalid("preview");
    assertJsonValue(outputs.preview, "preview");
  }

  assertArray(outputs.refusals, "refusals");
  assertCapacity(outputs.refusals.length, ANALYTICS_V2_OUTPUT_LIMITS.refusals, "refusals");
  const refusals: AnalyticsV2Refusal[] = [];
  for (const refusal of outputs.refusals) {
    if (!plainObject(refusal) || Object.keys(refusal).length !== 4) invalid("refusals");
    assertOwnerDigest(refusal.ownerDigest, owners, "refusals.ownerDigest");
    if (refusal.day !== null) assertDay(refusal.day, "refusals.day");
    if (!(ANALYTICS_V2_REFUSAL_FAMILIES as readonly string[]).includes(refusal.family)) invalid("refusals.family");
    if (!(ANALYTICS_V2_REFUSAL_REASONS as readonly string[]).includes(refusal.reason)) invalid("refusals.reason");
    refusals.push({
      ownerDigest: refusal.ownerDigest,
      day: refusal.day,
      family: refusal.family,
      reason: refusal.reason,
    });
  }
  refusals.sort((left, right) => compareText(refusalKey(left), refusalKey(right)));

  if (!plainObject(outputs.journal)) invalid("journal");
  const lastSequence = outputs.journal.lastSequence === null
    ? null
    : assertNonNegativeSafeInteger(outputs.journal.lastSequence, "journal.lastSequence");
  const timings = validTimings(outputs.timings, "timings");
  const resources = validResources(outputs.resources, effective, refusedOwners);
  const performance = await validPerformance(outputs.performance, nowMs, resources);

  return {
    mode: outputs.mode,
    nowMs,
    revisionSeed,
    ownerDigests: [...owners].sort(compareText),
    computedOwnerDigests: [...computed].sort(compareText),
    dailyCandidates,
    blockedDays: sortedDays(blocked),
    ownerSets,
    refusals,
    lastSequence,
    timings,
    resources: chargedResources(resources, performance),
    performance,
  };
}

/**
 * The resource record the run row stores: compute's, with the performance
 * candidates' bytes added to the output account. validPerformance is their
 * one charge (the Job runs the fold without an account) and checked that the
 * account had room for them; this records the same bytes once, so
 * timings.account.accountBytes is everything the run held until its write.
 * Unchanged without performance outputs (or with a withheld fold, which
 * charges nothing).
 */
function chargedResources(resources: AnalyticsV2RunResources | null,
  performance: PreparedPerformance | null): AnalyticsV2RunResources | null {
  if (resources === null || performance === null || performance.chargedBytes === 0) return resources;
  return Object.freeze({ ...resources, account: Object.freeze({ ...resources.account,
    accountBytes: resources.account.accountBytes + performance.chargedBytes }) });
}

const PERFORMANCE_KEYS = "candidates,summary,withheld";
const PERFORMANCE_CANDIDATE_KEYS = "payload,payloadSha256,period,speedMode";
const PERFORMANCE_SUMMARY_COUNTS = Object.freeze(["reports", "cohorts", "includedRecords", "excludedRecords",
  "excludedUnknownTurns", "deferredFutureDays"] as const);
const PERFORMANCE_SUMMARY_KEYS = [...PERFORMANCE_SUMMARY_COUNTS, "end"].sort().join(",");

function invalidPerformance(field: string): never {
  fail("ANALYTICS_V2_PERFORMANCE_OUTPUTS_INVALID", field);
}

/**
 * The run's performance outputs (performance-publication-contract.ts
 * AnalyticsV2PerformanceOutputs), closed: exactly the twelve unique slots
 * when the fold published, none when it withheld (a closed withhold code);
 * every payload names its slot, ends on the summary's end (the latest
 * completed UTC day before nowMs), carries the placeholder revision and
 * generatedAt the fold writes, parses as community-model-performance-v1 and
 * digests to its payloadSha256 (refused, never re-derived). Each candidate is
 * charged to the run's output account (resources.ts analyticsV2OutputRowBytes),
 * which must stay within its budget; this is the candidates' only charge
 * (chargedResources records it in the run row). A run without a resource
 * record has no account to charge. Absent outputs (a pipeline without the
 * performance stage) are null.
 */
async function validPerformance(value: unknown, nowMs: number,
  resources: AnalyticsV2RunResources | null): Promise<PreparedPerformance | null> {
  if (value === undefined) return null;
  if (!plainObject(value) || Object.keys(value).sort().join(",") !== PERFORMANCE_KEYS) invalidPerformance("performance");
  const withheld = value.withheld;
  if (withheld !== null && !(ANALYTICS_V2_PERFORMANCE_WITHHELD_CODES as readonly unknown[]).includes(withheld)) {
    invalidPerformance("performance.withheld");
  }
  const summary = value.summary;
  if (!plainObject(summary) || Object.keys(summary).sort().join(",") !== PERFORMANCE_SUMMARY_KEYS) {
    invalidPerformance("performance.summary");
  }
  for (const name of PERFORMANCE_SUMMARY_COUNTS) {
    const count = summary[name];
    if (typeof count !== "number" || !Number.isSafeInteger(count) || count < 0) invalidPerformance(`performance.summary.${name}`);
  }
  const end = analyticsV2UtcDay(nowMs - MILLISECONDS_PER_DAY);
  if (summary.end !== end) invalidPerformance("performance.summary.end");
  if (!Array.isArray(value.candidates)) invalidPerformance("performance.candidates");
  const expected = withheld === null ? ANALYTICS_V2_PERFORMANCE_SLOTS.length : 0;
  if (value.candidates.length !== expected) invalidPerformance("performance.candidates");
  const generatedAt = new Date(nowMs).toISOString();
  const bySlot = new Map<string, AnalyticsV2PerformanceCandidate>();
  let chargedBytes = 0;
  for (const candidate of value.candidates as readonly unknown[]) {
    if (!plainObject(candidate) || Object.keys(candidate).sort().join(",") !== PERFORMANCE_CANDIDATE_KEYS
        || !(ANALYTICS_V2_PERFORMANCE_PERIODS as readonly unknown[]).includes(candidate.period)
        || !(ANALYTICS_V2_PERFORMANCE_SPEED_MODES as readonly unknown[]).includes(candidate.speedMode)) {
      invalidPerformance("performance.candidates");
    }
    const slot = analyticsV2PerformanceSlotKey(candidate as unknown as AnalyticsV2PerformanceCandidate);
    if (bySlot.has(slot)) invalidPerformance("performance.candidates");
    const payload = candidate.payload;
    if (!plainObject(payload)) invalidPerformance("performance.candidates.payload");
    assertJsonValue(payload, "performance.candidates.payload");
    if (payload.period !== candidate.period || payload.speedMode !== candidate.speedMode || payload.end !== end
        || payload.revision !== ANALYTICS_V2_PERFORMANCE_PLACEHOLDER_REVISION || payload.generatedAt !== generatedAt) {
      invalidPerformance("performance.candidates.payload");
    }
    try {
      analyticsV2PerformanceCatalog().reader.parsePublication(payload);
    } catch {
      invalidPerformance("performance.candidates.payload");
    }
    if (typeof candidate.payloadSha256 !== "string" || !ANALYTICS_V2_SHA256_PATTERN.test(candidate.payloadSha256)) {
      invalidPerformance("performance.candidates.payloadSha256");
    }
    if (await analyticsV2PerformanceContentSha256(payload) !== candidate.payloadSha256) {
      fail("ANALYTICS_V2_PERFORMANCE_DIGEST_MISMATCH", "performance.candidates.payloadSha256");
    }
    chargedBytes += analyticsV2OutputRowBytes(candidate);
    bySlot.set(slot, Object.freeze({ period: candidate.period as AnalyticsV2PerformanceCandidate["period"],
      speedMode: candidate.speedMode as AnalyticsV2PerformanceCandidate["speedMode"], payload,
      payloadSha256: candidate.payloadSha256 }));
  }
  if (resources !== null && (!Number.isSafeInteger(resources.account.accountBytes + chargedBytes)
      || resources.account.accountBytes + chargedBytes > resources.account.outputBudgetBytes)) {
    fail("ANALYTICS_V2_OUTPUTS_CAPACITY_EXCEEDED", "performance.candidates");
  }
  const candidates = ANALYTICS_V2_PERFORMANCE_SLOTS
    .map((slot) => bySlot.get(analyticsV2PerformanceSlotKey(slot)))
    .filter((candidate): candidate is AnalyticsV2PerformanceCandidate => candidate !== undefined);
  return Object.freeze({
    candidates: Object.freeze(candidates),
    summary: Object.freeze({ ...(summary as unknown as AnalyticsV2PerformanceSummary) }),
    withheld: withheld as AnalyticsV2PerformanceWithheld | null,
    chargedBytes,
  });
}

const MEMBER_KEYS = "devices,origin,ownerDigest,savedVersion,values";
const BOOTSTRAP_KEYS = "frozenExportSha256,frozenFromDay,frozenParticipants,frozenThroughDay,provenance";
const OWNER_SET_SUMMARY_KEYS =
  "contributionRetainedEvidenceAbsent,memberContributionUnavailableDays,memberLinkUnavailableDays,savedMembersFolded";
const VALUES_SCHEMA = /^[A-Za-z0-9._:-]{1,64}$/u;
const POSITIVE_INTEGER_LIMIT = 2_147_483_647;

function positiveInteger(value: unknown, field: string): number {
  if (assertNonNegativeSafeInteger(value, field) < 1 || (value as number) > POSITIVE_INTEGER_LIMIT) invalid(field);
  return value as number;
}

/**
 * A candidate's owner set (contract AnalyticsV2DailyMember): closed members in
 * strictly ascending owner-digest order; a computed member is an owner this
 * run computed, with its values (a JSON object naming its schemaVersion) and
 * device count; a retained member is a computed owner folding the saved
 * version it names; a saved member is an owner this run did not compute,
 * folding the saved version it names; an excluded member folds nothing. The
 * payload's contributingParticipants is the number of members folded (every
 * stored contribution has a record, and so does every computed member's).
 */
function validMembers(value: unknown, computed: ReadonlySet<string>,
  payload: Record<string, unknown>): AnalyticsV2DailyMember[] {
  assertArray(value, "dailyCandidates.members");
  assertCapacity(value.length, ANALYTICS_V2_OUTPUT_LIMITS.owners, "dailyCandidates.members");
  const members: AnalyticsV2DailyMember[] = [];
  let previous = "";
  for (const member of value) {
    if (!plainObject(member) || Object.keys(member).sort().join(",") !== MEMBER_KEYS
        || typeof member.ownerDigest !== "string" || !ANALYTICS_V2_OWNER_DIGEST_PATTERN.test(member.ownerDigest)
        || member.ownerDigest <= previous
        || !(ANALYTICS_V2_DAILY_MEMBER_ORIGINS as readonly unknown[]).includes(member.origin)) {
      invalid("dailyCandidates.members");
    }
    previous = member.ownerDigest as string;
    const origin = member.origin as AnalyticsV2DailyMember["origin"];
    if (origin === "computed") {
      if (!computed.has(member.ownerDigest as string) || member.savedVersion !== null
          || !plainObject(member.values) || typeof member.values.schemaVersion !== "string"
          || !VALUES_SCHEMA.test(member.values.schemaVersion)) {
        invalid("dailyCandidates.members.computed");
      }
      assertJsonValue(member.values, "dailyCandidates.members.values");
      positiveInteger(member.devices, "dailyCandidates.members.devices");
    } else {
      if (member.values !== null || member.devices !== null) invalid("dailyCandidates.members.values");
      if (origin === "excluded") {
        if (member.savedVersion !== null) invalid("dailyCandidates.members.savedVersion");
      } else {
        positiveInteger(member.savedVersion, "dailyCandidates.members.savedVersion");
        if ((origin === "retained") !== computed.has(member.ownerDigest as string)) {
          invalid("dailyCandidates.members.origin");
        }
      }
    }
    members.push(Object.freeze({ ownerDigest: member.ownerDigest as string, origin, values: member.values ?? null,
      devices: (member.devices ?? null) as number | null, savedVersion: (member.savedVersion ?? null) as number | null }));
  }
  const totals = payload.totals;
  if (!plainObject(totals)
      || totals.contributingParticipants !== members.filter((member) => member.origin !== "excluded").length) {
    invalid("dailyCandidates.members.contributingParticipants");
  }
  return members;
}

/**
 * A day's first set recording (its receipt): every member is new (no saved,
 * retained or excluded member). Provenance 2 or 3 names the frozen export
 * and a window that holds the day, and is verified (2) exactly when
 * Cloudflare's count equals the set's size; 1 and 4 name no frozen export.
 */
function validBootstrap(value: unknown, members: readonly AnalyticsV2DailyMember[],
  day: AnalyticsV2Day): AnalyticsV2OwnerSetBootstrap | null {
  if (value === null) return null;
  if (!plainObject(value) || Object.keys(value).sort().join(",") !== BOOTSTRAP_KEYS
      || ![1, 2, 3, 4].includes(value.provenance as number)
      || members.some((member) => member.origin !== "computed")) {
    invalid("dailyCandidates.bootstrap");
  }
  const provenance = value.provenance as AnalyticsV2OwnerSetBootstrap["provenance"];
  if (provenance === 2 || provenance === 3) {
    if (typeof value.frozenExportSha256 !== "string" || !ANALYTICS_V2_SHA256_PATTERN.test(value.frozenExportSha256)
        || (value.frozenParticipants !== null
          && assertNonNegativeSafeInteger(value.frozenParticipants, "dailyCandidates.bootstrap") > POSITIVE_INTEGER_LIMIT)
        || assertDay(value.frozenFromDay, "dailyCandidates.bootstrap") > day
        || assertDay(value.frozenThroughDay, "dailyCandidates.bootstrap") < day
        || (provenance === 2) !== (value.frozenParticipants === members.length)) {
      invalid("dailyCandidates.bootstrap");
    }
  } else if (value.frozenExportSha256 !== null || value.frozenParticipants !== null || value.frozenFromDay !== null
      || value.frozenThroughDay !== null) {
    invalid("dailyCandidates.bootstrap");
  }
  return Object.freeze({ provenance, frozenParticipants: value.frozenParticipants as number | null,
    frozenExportSha256: value.frozenExportSha256 as string | null,
    frozenFromDay: value.frozenFromDay as AnalyticsV2Day | null,
    frozenThroughDay: value.frozenThroughDay as AnalyticsV2Day | null });
}

/** Strictly ascending days of the summary, each a blocked day. */
function blockedSummaryDays(value: unknown, field: string, blocked: ReadonlySet<string>): readonly AnalyticsV2Day[] {
  assertArray(value, field);
  const days = value.map((day) => assertDay(day, field));
  if (days.some((day, index) => !blocked.has(day) || (index > 0 && days[index - 1]! >= day))) invalid(field);
  return Object.freeze(days);
}

/** The fold's owner-set summary: closed counts, and unavailable days that are blocked days. */
function validOwnerSetSummary(value: unknown, blocked: ReadonlySet<string>): AnalyticsV2OwnerSetSummary {
  if (!plainObject(value) || Object.keys(value).sort().join(",") !== OWNER_SET_SUMMARY_KEYS) invalid("ownerSets");
  const retained = assertNonNegativeSafeInteger(value.contributionRetainedEvidenceAbsent, "ownerSets.retained");
  const saved = assertNonNegativeSafeInteger(value.savedMembersFolded, "ownerSets.saved");
  const contribution = blockedSummaryDays(value.memberContributionUnavailableDays,
    "ownerSets.memberContributionUnavailableDays", blocked);
  const link = blockedSummaryDays(value.memberLinkUnavailableDays, "ownerSets.memberLinkUnavailableDays", blocked);
  if (link.some((day) => contribution.includes(day))) invalid("ownerSets.memberLinkUnavailableDays");
  return Object.freeze({ contributionRetainedEvidenceAbsent: retained, savedMembersFolded: saved,
    memberContributionUnavailableDays: contribution, memberLinkUnavailableDays: link });
}

/** Options for one run's write. The client must not be inside a transaction. */
export interface WriteAnalyticsV2RunOptions {
  /** Reviewed source-replay queue entries attempted by this run. */
  readonly catalogRecomputeDays?: { readonly eventNo: string; readonly days: readonly string[] };
  /** Snapshot identity of the retained evidence for a nonempty catalog replay. */
  readonly catalogReplaySourceSha256?: string;
  /** A single queue head whose read budget expired before an exact proof existed. */
  readonly catalogReplayBudgetBlockedDay?: string;
  /** The runtime (primary) schema holding the analytics_v2 tables. */
  readonly schema: string;
  /** Lowercase UUID naming this run (analytics_v2_runs.run_id). */
  readonly runId: string;
  /** Wall-clock start of the run (epoch ms); operational metadata only. */
  readonly startedAtMs: number;
  /**
   * The journal cursor read in the Job's snapshot before computing
   * (readAnalyticsV2RefreshState().cursor). A different value at write time
   * means another writer advanced it, and the run is refused.
   */
  readonly expectedCursor: string | null;
  /** The owner-scoped rows this run recomputes (required; see AnalyticsV2RunHorizon). */
  readonly horizon: AnalyticsV2RunHorizon;
  /** Phases the caller measured (for example "read"); merged into the run row. */
  readonly timings?: Readonly<Partial<Record<AnalyticsV2Phase, number>>>;
  /** Wall clock for finished_at and the write timing; defaults to Date.now. */
  readonly wallClock?: () => number;
  /** The kernel and manifest every row of this run is stamped with (K-STAMP, kernel.ts). */
  readonly stamp: AnalyticsV2RunStamp;
  /**
   * The digest of the community aggregate exclusions the run read and
   * applied (N-EXCL, owners.ts readAnalyticsV2Exclusions().sha256), recorded
   * on the run row so the next run can tell when they changed.
   */
  readonly exclusionsSha256: string;
  /**
   * K-PERCARD and S-PRICE: the transitions to the run's price identity,
   * proven over the stored price inputs in the Job's read snapshot
   * (store-price.ts proveAnalyticsV2PriceTransitions, scope "uncovered").
   * When absent the store proves them inside the write transaction. Either way
   * the store re-reads the pending transitions and refuses a proof that no
   * longer matches them, or whose cards are not the registered identity's.
   */
  readonly priceTransitions?: AnalyticsV2PriceTransitions;
  /**
   * S-PRICE: the catalog this process bound (S-BIND's catalogGuard), which the
   * write guard re-proves at commit (store-price.ts
   * assertAnalyticsV2WriteIdentity). Required when stamp.manifestVersion >= 2;
   * absent means { manifestVersion: 1, manifestDigest: null }. Its
   * manifestVersion must equal the stamp's, and manifestDigest is null iff the
   * version is 1 (ANALYTICS_V2_RUN_INVALID, field catalogGuard, otherwise).
   */
  readonly catalogGuard?: AnalyticsV2CatalogGuard;
}

/** The catalog a writer bound: its D2 version and, for >= 2, the stored manifest's digest (closed). */
export interface AnalyticsV2CatalogGuard {
  readonly manifestVersion: number;
  /** null iff manifestVersion === 1. */
  readonly manifestDigest: string | null;
}

/**
 * The write's catalog guard (see WriteAnalyticsV2RunOptions.catalogGuard):
 * exactly the two keys, the stamp's manifest version, and a lowercase digest
 * iff that version is 2 or above. An absent guard is version 1, which a stamp
 * of version 2 or above refuses: a manifest write always names its digest.
 */
export function validCatalogGuard(value: unknown, stamp: AnalyticsV2RunStamp): AnalyticsV2CatalogGuard {
  if (value === undefined) {
    if (stamp.manifestVersion !== 1) fail("ANALYTICS_V2_RUN_INVALID", "catalogGuard");
    return Object.freeze({ manifestVersion: 1, manifestDigest: null });
  }
  if (!plainObject(value) || Object.keys(value).sort().join(",") !== "manifestDigest,manifestVersion"
      || value.manifestVersion !== stamp.manifestVersion
      || (stamp.manifestVersion === 1 ? value.manifestDigest !== null
        : typeof value.manifestDigest !== "string" || !ANALYTICS_V2_SHA256_PATTERN.test(value.manifestDigest))) {
    fail("ANALYTICS_V2_RUN_INVALID", "catalogGuard");
  }
  return Object.freeze({ manifestVersion: stamp.manifestVersion, manifestDigest: value.manifestDigest as string | null });
}

/** S-PRICE: one proven identity transition with how its proof was established (store-price.ts). */
export type AnalyticsV2EstablishedPriceTransitionProof = AnalyticsV2PriceTransitionProof & {
  readonly establishment?: {
    readonly method: 1 | 2;
    readonly pricingClassId: number | null;
    readonly sampleDivisor: number | null;
    readonly repricedOwnerDays: number;
    readonly repricedEvents: number;
  };
};

/**
 * S-PRICE: the proven transitions to the run's price identity (store-price.ts
 * proveAnalyticsV2PriceTransitions), from every other stored identity whose
 * runs no transition to it covers yet (scope "uncovered"), or from every
 * stored identity (scope "all", the shadow's proof, which the writer refuses).
 * `toCardsSha256` names the cards the proof priced with; the writer requires
 * them to be the registered identity's.
 */
export interface AnalyticsV2PriceTransitions {
  readonly toKernel: number;
  readonly toManifest: number;
  readonly toCardsSha256: string;
  readonly scope: "uncovered" | "all";
  readonly transitions: readonly AnalyticsV2EstablishedPriceTransitionProof[];
}

/** K-PERCARD and S-PRICE: what the price writes did, for the receipt (content-free counts). */
export interface AnalyticsV2PriceWriteSummary {
  readonly kernelCards: number;
  readonly cardsRegistered: number;
  readonly basesRegistered: number;
  readonly ownerDays: number;
  /** Cards linked to a manifest identity by this run (0 under manifest version 1). */
  readonly manifestCards: number;
  readonly transitions: readonly {
    readonly fromKernel: number; readonly fromManifest: number; readonly toKernel: number;
    readonly toManifest: number; readonly compatible: boolean;
    readonly ownerDays: number; readonly staleOwnerDays: number;
  }[];
}

export interface AnalyticsV2WriteReceipt {
  readonly runId: string;
  readonly state: "complete";
  readonly mode: AnalyticsV2Mode;
  readonly owners: number;
  readonly ownerDays: number;
  /** Owners with stored owner-scoped rows this run did not compute; their rows are retained. */
  readonly retainedOwners: number;
  readonly refusals: number;
  /** The day heads' summary, plus the performance block when the run carried performance outputs. */
  readonly publication: AnalyticsV2RunPublicationSummary;
  /** The journal cursor after the run, as a decimal string, or null when absent. */
  readonly cursor: string | null;
  readonly timings: Readonly<Partial<Record<AnalyticsV2Phase, number>>>;
  /** K-PERCARD: the run kernel's cards, the new cards and bases, the price rows and the transitions recorded. */
  readonly prices: AnalyticsV2PriceWriteSummary;
}

/**
 * The run row's publication summary: contract.ts AnalyticsV2PublicationSummary,
 * whose optional performance block (content-free) is present only when the
 * run carried performance outputs (0059's CHECK accepts extra keys). Kept as
 * a name for the store's callers.
 */
export type AnalyticsV2RunPublicationSummary = AnalyticsV2PublicationSummary;

export interface StoredHeadRow {
  readonly day: string;
  readonly revision: number;
  readonly payload_sha256: string;
}

export function rowsOf<Row>(result: unknown, operation: AnalyticsV2StoreErrorCode): Row[] {
  if (result === null || typeof result !== "object") fail(operation);
  const rows = Reflect.get(result, "rows");
  if (!Array.isArray(rows)) fail(operation);
  return rows as Row[];
}

export function rowCountOf(result: unknown): number | null {
  if (result === null || typeof result !== "object") return null;
  const count = Reflect.get(result, "rowCount");
  return typeof count === "number" ? count : null;
}

/**
 * Insert JSON rows through jsonb_to_recordset in bounded chunks; every chunk
 * must affect exactly its own row count. Rows are taken from an iterable, so
 * a caller can map them lazily and the write holds one chunk of row copies,
 * not a copy of a whole family (the run's outputs are already in the heap,
 * charged to the output account).
 */
export async function forEachRecordsetChunk(
  rows: Iterable<unknown>,
  visit: (json: string, count: number) => Promise<void>,
): Promise<void> {
  let parts: string[] = [];
  let bytes = 2;
  const flush = async () => {
    if (parts.length === 0) return;
    await visit(`[${parts.join(",")}]`, parts.length);
    parts = [];
    bytes = 2;
  };
  for (const row of rows) {
    const json = JSON.stringify(row);
    if (parts.length >= CHUNK_MAX_ROWS || (parts.length > 0 && bytes + json.length + 1 > CHUNK_MAX_BYTES)) {
      await flush();
    }
    parts.push(json);
    bytes += json.length + 1;
  }
  await flush();
}

/** `rows` mapped one at a time, as forEachRecordsetChunk consumes them. */
export function* mapped<Row, Mapped>(rows: readonly Row[], map: (row: Row) => Mapped): Generator<Mapped> {
  for (const row of rows) yield map(row);
}

export async function insertRecordset(
  client: PostgresClient,
  statement: string,
  rows: Iterable<unknown>,
  field: string,
  shortfall: AnalyticsV2StoreErrorCode = "ANALYTICS_V2_WRITE_FAILED",
): Promise<void> {
  await forEachRecordsetChunk(rows, async (json, count) => {
    const result = await client.query(statement, [json]);
    if (rowCountOf(result) !== count) fail(shortfall, field);
  });
}


/**
 * Re-take the refresh advisory lock at transaction scope (re-entrant for the
 * Job's session that already holds it; any other session is refused) and
 * re-read the journal cursor FOR UPDATE, refusing a cursor that moved since
 * the Job's read snapshot or one this run would move backwards. Returns the
 * stored cursor.
 */
export async function lockAnalyticsV2Run(client: PostgresClient, schema: string,
  expectedCursor: string | null, lastSequence: number | null): Promise<string | null> {
  const lock = rowsOf<{ acquired: unknown }>(await client.query(
    "SELECT pg_try_advisory_xact_lock(hashtext($1)) AS acquired",
    [ANALYTICS_V2_REFRESH_LOCK_KEY],
  ), "ANALYTICS_V2_WRITE_FAILED");
  if (lock[0]?.acquired !== true) fail("ANALYTICS_V2_REFRESH_LOCK_NOT_HELD");

  const cursorRows = rowsOf<{ last_sequence: unknown }>(await client.query(
    `SELECT last_sequence::text AS last_sequence FROM ${relation(schema, ANALYTICS_V2_TABLES.journalCursor)}
      WHERE id=$1 FOR UPDATE`,
    [ANALYTICS_V2_SINGLETON_ID],
  ), "ANALYTICS_V2_WRITE_FAILED");
  const storedCursor = cursorRows.length === 0 ? null : cursorRows[0]?.last_sequence;
  if (storedCursor !== null && (typeof storedCursor !== "string" || !DECIMAL.test(storedCursor))) {
    fail("ANALYTICS_V2_STATE_INVALID", "journalCursor");
  }
  if (storedCursor !== expectedCursor) fail("ANALYTICS_V2_CURSOR_MOVED");
  if (lastSequence !== null && storedCursor !== null && BigInt(lastSequence) < BigInt(storedCursor)) {
    fail("ANALYTICS_V2_CURSOR_REGRESSION");
  }
  return storedCursor as string | null;
}

/** Advance the journal cursor to `lastSequence` (never backwards); returns the cursor after the run. */
export async function advanceAnalyticsV2Cursor(client: PostgresClient, schema: string,
  storedCursor: string | null, lastSequence: number | null, runId: string): Promise<string | null> {
  if (lastSequence === null || String(lastSequence) === storedCursor) return storedCursor;
  await client.query(
    `INSERT INTO ${relation(schema, ANALYTICS_V2_TABLES.journalCursor)} (id, last_sequence, run_id)
     VALUES ($1, $2::bigint, $3::uuid)
     ON CONFLICT (id) DO UPDATE SET last_sequence = EXCLUDED.last_sequence, run_id = EXCLUDED.run_id`,
    [ANALYTICS_V2_SINGLETON_ID, String(lastSequence), runId],
  );
  return String(lastSequence);
}

/** Insert the run row (analytics_v2_runs). */
export async function insertAnalyticsV2RunRow(client: PostgresClient, schema: string, row: {
  readonly runId: string; readonly startedAtMs: number; readonly finishedAtMs: number;
  readonly mode: AnalyticsV2Mode; readonly owners: number; readonly ownerDays: number;
  readonly refusals: readonly AnalyticsV2Refusal[]; readonly publication: AnalyticsV2RunPublicationSummary;
  readonly timings: Readonly<Record<string, unknown>>;
  readonly stamp: AnalyticsV2RunStamp; readonly compatibilitySha256: string | null;
  readonly exclusionsSha256: string;
}): Promise<void> {
  await client.query(
    `INSERT INTO ${relation(schema, ANALYTICS_V2_TABLES.runs)}
       (run_id, started_at, finished_at, mode, state, owners, owner_days, refusals, publication, timings,
        kernel_id, manifest_version, compatibility_sha256, exclusions_sha256)
     VALUES ($1::uuid, $2::timestamptz, $3::timestamptz, $4, 'complete', $5, $6,
             $7::jsonb, $8::jsonb, $9::jsonb, $10::smallint, $11::integer, $12, $13)`,
    [
      row.runId,
      new Date(row.startedAtMs).toISOString(),
      new Date(row.finishedAtMs).toISOString(),
      row.mode,
      row.owners,
      row.ownerDays,
      JSON.stringify(row.refusals),
      JSON.stringify(row.publication),
      JSON.stringify(row.timings),
      row.stamp.kernel.kernelId,
      row.stamp.manifestVersion,
      row.compatibilitySha256,
      row.exclusionsSha256,
    ],
  );
}

/** A run stamp with a well-formed registry entry and manifest version (kernel.ts). */
export function validRunStamp(value: unknown): AnalyticsV2RunStamp {
  const keys = plainObject(value) ? Object.keys(value).sort().join(",") : "";
  if (!plainObject(value) || (keys !== "kernel,manifestVersion" && keys !== "computeSha256,kernel,manifestVersion")
      || !Number.isSafeInteger(value.manifestVersion) || (value.manifestVersion as number) < 1
      || (value.manifestVersion as number) > 2_147_483_647
      || (value.computeSha256 !== undefined && value.computeSha256 !== null
        && (typeof value.computeSha256 !== "string" || !ANALYTICS_V2_SHA256_PATTERN.test(value.computeSha256)))) {
    fail("ANALYTICS_V2_RUN_INVALID", "stamp");
  }
  let kernel: AnalyticsV2RunStamp["kernel"];
  try {
    kernel = validAnalyticsV2KernelEntry(value.kernel);
  } catch {
    return fail("ANALYTICS_V2_RUN_INVALID", "stamp.kernel");
  }
  // K-PERCARD: the compute class (kernel.ts), null when the bundle stated none.
  return Object.freeze({ kernel, manifestVersion: value.manifestVersion as number,
    computeSha256: (value.computeSha256 as string | null | undefined) ?? null });
}

/**
 * Register the run's kernel (K-STAMP) inside the write transaction: insert its
 * registry row unless present, refuse a stored row that disagrees
 * (ANALYTICS_V2_KERNEL_CONFLICT: the same id with another identity, or the
 * same identity under another id), and refuse a run whose kernel is older
 * than one that already wrote (ANALYTICS_V2_KERNEL_REGRESSION). Every stamped
 * write commits with its run row, so the run rows hold the newest writer.
 */
export async function registerAnalyticsV2RunKernel(client: PostgresClient, schema: string,
  stamp: AnalyticsV2RunStamp, registeredAt: string): Promise<void> {
  const kernel = stamp.kernel;
  const kernels = relation(schema, ANALYTICS_V2_TABLES.kernels);
  await client.query(
    `INSERT INTO ${kernels} (kernel_id, production_commit, vendor_manifest_sha256, compute_closure_sha256,
       price_registry_sha256, price_registry_version, method_version, registered_at)
     VALUES ($1::smallint, $2, $3, $4, $5, $6, $7, $8::timestamptz)
     ON CONFLICT DO NOTHING`,
    [kernel.kernelId, kernel.productionCommit, kernel.vendorManifestSha256, kernel.computeClosureSha256,
      kernel.priceRegistrySha256, kernel.priceRegistryVersion, kernel.methodVersion, registeredAt],
  );
  const stored = rowsOf<Record<string, unknown>>(await client.query(
    `SELECT kernel_id, production_commit, vendor_manifest_sha256, compute_closure_sha256, price_registry_sha256,
            price_registry_version, method_version
       FROM ${kernels}
      WHERE kernel_id = $1::smallint
         OR (vendor_manifest_sha256 = $2 AND compute_closure_sha256 = $3 AND method_version = $4)`,
    [kernel.kernelId, kernel.vendorManifestSha256, kernel.computeClosureSha256, kernel.methodVersion],
  ), "ANALYTICS_V2_WRITE_FAILED");
  const row = stored[0];
  if (stored.length !== 1 || row === undefined || row.kernel_id !== kernel.kernelId
      || row.production_commit !== kernel.productionCommit || row.vendor_manifest_sha256 !== kernel.vendorManifestSha256
      || row.compute_closure_sha256 !== kernel.computeClosureSha256
      || row.price_registry_sha256 !== kernel.priceRegistrySha256
      || row.price_registry_version !== kernel.priceRegistryVersion || row.method_version !== kernel.methodVersion) {
    fail("ANALYTICS_V2_KERNEL_CONFLICT");
  }
  const newest = rowsOf<{ newest: unknown }>(await client.query(
    // Repricing is a separate completed-run family. A later ordinary refresh
    // must not move the price/compute identity backwards after it publishes.
    `SELECT max(kernel_id)::integer AS newest FROM (
       SELECT kernel_id FROM ${relation(schema, ANALYTICS_V2_TABLES.runs)}
       UNION ALL SELECT kernel_id FROM ${relation(schema, "analytics_v2_reprice_runs")}
     ) completed_kernel_runs`,
  ), "ANALYTICS_V2_WRITE_FAILED")[0]?.newest;
  if (newest !== null && newest !== undefined && (typeof newest !== "number" || newest > kernel.kernelId)) {
    fail("ANALYTICS_V2_KERNEL_REGRESSION");
  }
}

/** The prior state a run starts from, read inside the Job's read snapshot. */
export interface AnalyticsV2RefreshState {
  /** analytics_v2_journal_cursor.last_sequence as a decimal string, or null when absent. */
  readonly cursor: string | null;
  /**
   * Days the latest completed run reported blocked. They stay pending (queue
   * semantics: a blocked day is not consumed) until a run publishes them.
   */
  readonly carriedBlockedDays: readonly AnalyticsV2Day[];
  /**
   * The earliest day with a stored cache-band row, or null. The next run's
   * cache horizon reaches back at least this far, so stored cache history is
   * recomputed rather than dropped.
   */
  readonly cacheFloorDay: AnalyticsV2Day | null;
  /**
   * The exclusions digest the latest completed run applied (N-EXCL). A run
   * written before the run-stamps migration applied none: its NULL reads as
   * ANALYTICS_V2_NO_EXCLUSIONS_SHA256, the digest of no rows.
   */
  readonly appliedExclusionsSha256: string;
  /** Every day with a published head, ascending (republished when the exclusions change). */
  readonly publishedDays: readonly AnalyticsV2Day[];
  /**
   * The cutover's revision floor (REV-SEED), content-free: whether its
   * singleton provenance row exists, and the day count and largest revision
   * it records (0 and 0 when absent). The Job refuses a production run
   * without one (ANALYTICS_V2_REVISION_FLOOR_ABSENT); the store applies the
   * day rows whatever the target.
   */
  readonly revisionFloor: AnalyticsV2RevisionFloorSummary;
  /**
   * R19 hardening (d): true when this is a first run, that is no completed
   * run row exists or no journal cursor is recorded (the frontier a run
   * advances from).
   */
  readonly firstRun: boolean;
  /**
   * R19 hardening (d): whether the frozen interim public read (C-IPR's single
   * community_daily_frozen_export row) is loaded; false when the table is
   * absent. Presence only: the route and the owner-set reader verify it.
   */
  readonly frozenInterimRead: boolean;
}

/** The content-free summary of the revision floor a run reads (REV-SEED). */
export interface AnalyticsV2RevisionFloorSummary {
  readonly present: boolean;
  readonly dayCount: number;
  readonly maxRevision: number;
}

/**
 * Read the cursor, the carried blocked days, the cache floor, the applied
 * exclusions digest, the published days, the revision floor's summary, and
 * whether this is a first run and the frozen interim read is loaded.
 * Runs in the caller's transaction
 * (the Job's read snapshot).
 */
export async function readAnalyticsV2RefreshState(
  client: PostgresClient,
  options: { readonly schema: string },
): Promise<AnalyticsV2RefreshState> {
  if (client === null || typeof client !== "object" || typeof client.query !== "function"
      || options === null || typeof options !== "object") {
    fail("ANALYTICS_V2_RUN_INVALID");
  }
  const schema = quoteSchema(options.schema);
  let cursorRows: { last_sequence: unknown }[];
  let runRows: { blocked: unknown; exclusions_sha256: unknown }[];
  let floorRows: { day: unknown }[];
  let publishedRows: { day: unknown }[];
  let revisionFloorRows: { day_count: unknown; max_revision: unknown }[];
  let interimRows: { loaded: unknown }[];
  try {
    cursorRows = rowsOf(await client.query(
      `SELECT last_sequence::text AS last_sequence
         FROM ${relation(schema, ANALYTICS_V2_TABLES.journalCursor)} WHERE id=$1`,
      [ANALYTICS_V2_SINGLETON_ID],
    ), "ANALYTICS_V2_READ_FAILED");
    runRows = rowsOf(await client.query(
      `SELECT publication -> 'blocked' AS blocked, exclusions_sha256
         FROM ${relation(schema, ANALYTICS_V2_TABLES.runs)}
        WHERE state = 'complete'
        ORDER BY finished_at DESC, started_at DESC, run_id DESC LIMIT 1`,
    ), "ANALYTICS_V2_READ_FAILED");
    floorRows = rowsOf(await client.query(
      `SELECT to_char(min(day), 'YYYY-MM-DD') AS day FROM ${relation(schema, ANALYTICS_V2_TABLES.cacheBands)}`,
    ), "ANALYTICS_V2_READ_FAILED");
    publishedRows = rowsOf(await client.query(
      `SELECT to_char(day, 'YYYY-MM-DD') AS day FROM ${relation(schema, ANALYTICS_V2_TABLES.publishedDaily)}
        ORDER BY day LIMIT $1`, [ANALYTICS_V2_OUTPUT_LIMITS.days + 1],
    ), "ANALYTICS_V2_READ_FAILED");
    revisionFloorRows = rowsOf(await client.query(
      `SELECT day_count, max_revision FROM ${relation(schema, ANALYTICS_V2_REVISION_FLOOR_TABLES.revisionFloorSource)} WHERE id=$1`,
      [ANALYTICS_V2_SINGLETON_ID],
    ), "ANALYTICS_V2_READ_FAILED");
    // The frozen interim read: an absent table reads as no row (it is never
    // created by this code, and the route treats it the same way).
    const interimRelation = relation(schema, INTERIM_PUBLIC_READ_TABLE);
    const interimTable = rowsOf<{ present: unknown }>(await client.query(
      "SELECT to_regclass($1) IS NOT NULL AS present", [interimRelation],
    ), "ANALYTICS_V2_READ_FAILED");
    interimRows = interimTable[0]?.present === true
      ? rowsOf(await client.query(
        `SELECT EXISTS (SELECT 1 FROM ${interimRelation} WHERE id=$1) AS loaded`, [INTERIM_PUBLIC_READ_ROW_ID],
      ), "ANALYTICS_V2_READ_FAILED")
      : [{ loaded: false }];
  } catch (error) {
    if (error instanceof AnalyticsV2StoreError) throw error;
    const sqlState = sqlStateOf(error);
    throw new AnalyticsV2StoreError("ANALYTICS_V2_READ_FAILED", sqlState === undefined ? {} : { sqlState });
  }
  const cursor = cursorRows.length === 0 ? null : cursorRows[0]?.last_sequence;
  if (cursor !== null && (typeof cursor !== "string" || !DECIMAL.test(cursor))) {
    fail("ANALYTICS_V2_STATE_INVALID", "journalCursor");
  }
  const blocked = runRows.length === 0 ? [] : runRows[0]?.blocked;
  if (!Array.isArray(blocked) || blocked.length > ANALYTICS_V2_OUTPUT_LIMITS.days
      || blocked.some((day) => !isAnalyticsV2Day(day))) {
    fail("ANALYTICS_V2_STATE_INVALID", "runs.publication");
  }
  const cacheFloorDay = floorRows.length === 0 ? null : floorRows[0]?.day ?? null;
  if (floorRows.length > 1 || (cacheFloorDay !== null && !isAnalyticsV2Day(cacheFloorDay))) {
    fail("ANALYTICS_V2_STATE_INVALID", "cacheBands");
  }
  const applied = runRows.length === 0 ? null : runRows[0]?.exclusions_sha256 ?? null;
  if (applied !== null && (typeof applied !== "string" || !ANALYTICS_V2_SHA256_PATTERN.test(applied))) {
    fail("ANALYTICS_V2_STATE_INVALID", "runs.exclusions");
  }
  const publishedDays = publishedRows.map((row) => row.day);
  if (publishedDays.length > ANALYTICS_V2_OUTPUT_LIMITS.days || !publishedDays.every(isAnalyticsV2Day)) {
    fail("ANALYTICS_V2_STATE_INVALID", "publishedDaily");
  }
  const floorRow = revisionFloorRows[0];
  if (revisionFloorRows.length > 1 || (floorRow !== undefined
      && (!Number.isSafeInteger(floorRow.day_count) || (floorRow.day_count as number) < 1
        || !Number.isSafeInteger(floorRow.max_revision) || (floorRow.max_revision as number) < 1
        || (floorRow.max_revision as number) > ANALYTICS_V2_MAX_REVISION_SEED))) {
    fail("ANALYTICS_V2_STATE_INVALID", "revisionFloor");
  }
  const revisionFloor: AnalyticsV2RevisionFloorSummary = floorRow === undefined
    ? Object.freeze({ present: false, dayCount: 0, maxRevision: 0 })
    : Object.freeze({ present: true, dayCount: floorRow.day_count as number,
      maxRevision: floorRow.max_revision as number });
  const frozenInterimRead = interimRows[0]?.loaded;
  if (interimRows.length !== 1 || typeof frozenInterimRead !== "boolean") fail("ANALYTICS_V2_STATE_INVALID", "interimRead");
  return Object.freeze({
    cursor,
    carriedBlockedDays: Object.freeze(sortedDays(blocked as AnalyticsV2Day[])),
    cacheFloorDay: cacheFloorDay as AnalyticsV2Day | null,
    appliedExclusionsSha256: (applied as string | null) ?? ANALYTICS_V2_NO_EXCLUSIONS_SHA256,
    publishedDays: Object.freeze(publishedDays as AnalyticsV2Day[]),
    revisionFloor,
    firstRun: runRows.length === 0 || cursor === null,
    frozenInterimRead,
  });
}
