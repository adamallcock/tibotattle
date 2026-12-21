import {
  ADMIN_MODEL_CONFIG,
  ADMIN_MODEL_HISTORY_CATALOG_VERSION,
  NOVEMBER17_ADMIN_MODEL_CONFIG,
  NOVEMBER17_ADMIN_MODEL_HISTORY_CATALOG_VERSION,
  OCTOBER26_ADMIN_MODEL_CONFIG,
  OCTOBER26_ADMIN_MODEL_HISTORY_CATALOG_VERSION,
  SEPTEMBER29_ADMIN_MODEL_CONFIG,
  SEPTEMBER29_ADMIN_MODEL_HISTORY_CATALOG_VERSION,
  projectAdminModelHistoryDay,
} from "@app-usagemonitor/telemetry-contract";
import {
  COMMUNITY_ALLOWANCE_PERSONAL_PLAN_CONFIG,
  COMMUNITY_ALLOWANCE_PRO10_PLAN_CONFIG,
  COMMUNITY_ATTRIBUTION_METHOD_VERSION,
  COMMUNITY_ALLOWANCE_PROJECTION_METHOD_VERSION,
  COMMUNITY_ALLOWANCE_QUALIFICATION,
  COMMUNITY_ALLOWANCE_RECONSTRUCTABLE_DAYS,
  COMMUNITY_ALLOWANCE_SPAN_FLOOR_PP,
  COMMUNITY_ALLOWANCE_TRAILING_DAYS,
  collectCommunityModelCompositions,
  readCachedCommunityAllowanceCorpus,
  summarizeCommunityAllowanceFits,
} from "./community-allowance";
import type {
  CommunityAllowanceFit,
  CommunityModelComposition,
  CommunityModelCacheReadBudget,
} from "./community-allowance";
import { ApiError } from "./errors";
import { advanceCommunityPublication, readCapturedCommunityPublication, communityPublicationAuthoritySql,
  markCommunityPublicationPublished, type CapturedCommunityPublication } from "./community-publication";

const MILLISECONDS_PER_DAY = 24 * 60 * 60 * 1000;
const MINIMUM_FITS_FOR_BAND = 3;
// 70 compact days across the reviewed catalog, including fully populated rows.
// Enforced before writes and reads; tests cover the complete reviewed roster.
export const PREVIEW_CACHE_JSON_LIMIT_BYTES = 256 * 1_024;
// Changed source epochs, UTC days or completed historical model days refresh
// publication. Elapsed time alone neither expires nor rebuilds a snapshot.
const PREVIEW_CACHE_MAX_FUTURE_SKEW_MILLISECONDS = 5 * 60 * 1_000;

/** The current (B', Pro 20x-equivalent four-plan) preview identity. The
 * builder emits only this contract. */
export const ADMIN_COMMUNITY_ALLOWANCE_PREVIEW_SCHEMA_VERSION =
  "admin-community-allowance-preview-v0.5";
export const ADMIN_COMMUNITY_ALLOWANCE_PREVIEW_BASIS =
  "seven_day_codex_pro20x_equivalent_personal_plans_trailing_30d_promax25_preview";

/** Frozen retained Pro 10x identity (2026-10-09). Nothing builds it any more;
 * a stored v0.4 preview is validated against exactly these literals and keeps
 * its v1.4 public meaning, never relabelled as the current basis. */
export const ADMIN_COMMUNITY_ALLOWANCE_PRO10_PREVIEW_SCHEMA_VERSION =
  "admin-community-allowance-preview-v0.4";
export const ADMIN_COMMUNITY_ALLOWANCE_PRO10_PREVIEW_BASIS =
  "seven_day_codex_pro10x_equivalent_personal_plans_trailing_30d_promax25_preview";
export const ADMIN_COMMUNITY_ALLOWANCE_PRO10_MODELS_BASIS =
  "seven_day_codex_pro10x_equivalent_per_model_composition";

/**
 * The v1 analyzer exposes a trailing 100-day fit corpus. Each historical point
 * itself needs the preceding 30 days, so only the newest 70 days can be
 * recomputed from today's corpus without silently shortening an older point's
 * evidence window.
 */
export const ADMIN_COMMUNITY_ALLOWANCE_PREVIEW_DAYS =
  COMMUNITY_ALLOWANCE_RECONSTRUCTABLE_DAYS;

export const ADMIN_COMMUNITY_ALLOWANCE_PLAN_CONFIG =
  COMMUNITY_ALLOWANCE_PERSONAL_PLAN_CONFIG;
const ADMIN_COMMUNITY_ALLOWANCE_PLAN_MULTIPLIER_BY_TYPE: ReadonlyMap<string, number> = new Map(
  ADMIN_COMMUNITY_ALLOWANCE_PLAN_CONFIG.map((plan) => [plan.planType, plan.multiplier] as const),
);

// Visibility is not fit eligibility or availability. Raw/custom model strings
// cannot enter the dashboard through this shared reviewed identity catalog.
export const ADMIN_COMMUNITY_ALLOWANCE_MODEL_CONFIG = ADMIN_MODEL_CONFIG;
// The reviewed September 23 roster predates only Sol in the frozen September
// 29 roster. Neither retained header may acquire a later model by slicing the
// current catalog, whose append-only wire roster continues to grow.
const SEPTEMBER23_ADMIN_MODEL_CONFIG = Object.freeze(SEPTEMBER29_ADMIN_MODEL_CONFIG.slice(0, 42));
const MODEL_CONFIG_BY_CATALOG = new Map<string, typeof ADMIN_COMMUNITY_ALLOWANCE_MODEL_CONFIG>([
  ["reviewed-model-catalog-2026-09-23.1", SEPTEMBER23_ADMIN_MODEL_CONFIG],
  [SEPTEMBER29_ADMIN_MODEL_HISTORY_CATALOG_VERSION, SEPTEMBER29_ADMIN_MODEL_CONFIG],
  [OCTOBER26_ADMIN_MODEL_HISTORY_CATALOG_VERSION, OCTOBER26_ADMIN_MODEL_CONFIG],
  [NOVEMBER17_ADMIN_MODEL_HISTORY_CATALOG_VERSION, NOVEMBER17_ADMIN_MODEL_CONFIG],
  [ADMIN_MODEL_HISTORY_CATALOG_VERSION, ADMIN_COMMUNITY_ALLOWANCE_MODEL_CONFIG],
]);
const REVIEWED_MODEL_CONFIGS = [...MODEL_CONFIG_BY_CATALOG.values()];

function reviewedModelConfig(length: number) {
  return REVIEWED_MODEL_CONFIGS.find((models) => models.length === length) ?? null;
}

// The per-model view uses the current plan roster: values are in Pro 20x-week
// units and Pro Max 25x participants enter at x0.8. This is not the v0.3
// per-model basis (which counted Pro Max unstable), so it carries its own name.
export const ADMIN_COMMUNITY_ALLOWANCE_MODELS_BASIS =
  "seven_day_codex_pro20x_equivalent_per_model_composition_promax25";
export const ADMIN_COMMUNITY_ALLOWANCE_MODELS_GATE =
  "shared_composition_kernel_identification";

export type AdminCommunityModelCompositionDay =
  NonNullable<ReturnType<typeof projectAdminModelHistoryDay>>;

interface AdminCommunityAllowanceModelsFor<Basis extends string> {
  readonly modelConfig: typeof ADMIN_COMMUNITY_ALLOWANCE_MODEL_CONFIG;
  readonly basis: Basis;
  readonly gate: typeof ADMIN_COMMUNITY_ALLOWANCE_MODELS_GATE;
  /** Ascending, at most the preview horizon. Forward snapshots are preserved;
   * missing earlier dates may be independently reconstructed by the scheduler. */
  readonly days: readonly AdminCommunityModelCompositionDay[];
}

export type AdminCommunityAllowanceModels =
  AdminCommunityAllowanceModelsFor<typeof ADMIN_COMMUNITY_ALLOWANCE_MODELS_BASIS>;
export type RetainedPro10AdminCommunityAllowanceModels =
  AdminCommunityAllowanceModelsFor<typeof ADMIN_COMMUNITY_ALLOWANCE_PRO10_MODELS_BASIS>;

type AdminCommunityAllowancePlanType =
  (typeof ADMIN_COMMUNITY_ALLOWANCE_PLAN_CONFIG)[number]["planType"];

export interface AdminCommunityAllowanceSummary {
  readonly fitCount: number;
  readonly participantCount: number;
  readonly centralUsd: number | null;
  readonly band80Usd: {
    readonly lowerUsd: number;
    readonly upperUsd: number;
  } | null;
}

export interface AdminCommunityAllowancePreviewDay {
  readonly day: string;
  readonly combined: AdminCommunityAllowanceSummary;
  readonly byPlanType: Readonly<Record<
    AdminCommunityAllowancePlanType,
    AdminCommunityAllowanceSummary
  >>;
}

export interface AdminCommunityAllowanceCoverage {
  readonly uploadingParticipantCount: number;
  readonly cachedParticipantCount: number;
  readonly recentFittedParticipantCount: number;
  readonly mergeEligibleParticipantCount: number;
  readonly noQualifyingFitParticipantCount: number;
  readonly noRecentFitParticipantCount: number;
  readonly unsupportedPlanParticipantCount: number;
}

interface AdminCommunityAllowancePreviewFor<
  SchemaVersion extends string, Basis extends string, Plans, Models,
> {
  readonly schemaVersion: SchemaVersion;
  readonly generatedAt: string;
  readonly from: string;
  readonly to: string;
  readonly basis: Basis;
  readonly referencePlanType: "pro";
  readonly trailingDays: typeof COMMUNITY_ALLOWANCE_TRAILING_DAYS;
  readonly qualification: typeof COMMUNITY_ALLOWANCE_QUALIFICATION;
  readonly spanFloorPp: typeof COMMUNITY_ALLOWANCE_SPAN_FLOOR_PP;
  readonly plans: Plans;
  readonly coverage: AdminCommunityAllowanceCoverage;
  readonly days: readonly AdminCommunityAllowancePreviewDay[];
  readonly models: Models;
}

/** The current (v0.5) preview, the only shape the builder emits. */
export type AdminCommunityAllowancePreview = AdminCommunityAllowancePreviewFor<
  typeof ADMIN_COMMUNITY_ALLOWANCE_PREVIEW_SCHEMA_VERSION,
  typeof ADMIN_COMMUNITY_ALLOWANCE_PREVIEW_BASIS,
  typeof ADMIN_COMMUNITY_ALLOWANCE_PLAN_CONFIG,
  AdminCommunityAllowanceModels>;

/** A stored, retained Pro 10x (v0.4) preview: read-only, never built. */
export type RetainedPro10AdminCommunityAllowancePreview = AdminCommunityAllowancePreviewFor<
  typeof ADMIN_COMMUNITY_ALLOWANCE_PRO10_PREVIEW_SCHEMA_VERSION,
  typeof ADMIN_COMMUNITY_ALLOWANCE_PRO10_PREVIEW_BASIS,
  typeof COMMUNITY_ALLOWANCE_PRO10_PLAN_CONFIG,
  RetainedPro10AdminCommunityAllowanceModels>;

/** One exact preview contract: every literal a stored preview must carry.
 * Each contract matches only its own schemaVersion, so they never overlap. */
interface AdminCommunityAllowancePreviewContract {
  readonly schemaVersion: string;
  readonly basis: string;
  readonly modelsBasis: string;
  readonly plans: readonly { readonly planType: string; readonly label: string; readonly multiplier: number }[];
}

const CURRENT_PREVIEW_CONTRACT: AdminCommunityAllowancePreviewContract = Object.freeze({
  schemaVersion: ADMIN_COMMUNITY_ALLOWANCE_PREVIEW_SCHEMA_VERSION,
  basis: ADMIN_COMMUNITY_ALLOWANCE_PREVIEW_BASIS,
  modelsBasis: ADMIN_COMMUNITY_ALLOWANCE_MODELS_BASIS,
  plans: ADMIN_COMMUNITY_ALLOWANCE_PLAN_CONFIG,
});

const RETAINED_PRO10_PREVIEW_CONTRACT: AdminCommunityAllowancePreviewContract = Object.freeze({
  schemaVersion: ADMIN_COMMUNITY_ALLOWANCE_PRO10_PREVIEW_SCHEMA_VERSION,
  basis: ADMIN_COMMUNITY_ALLOWANCE_PRO10_PREVIEW_BASIS,
  modelsBasis: ADMIN_COMMUNITY_ALLOWANCE_PRO10_MODELS_BASIS,
  plans: COMMUNITY_ALLOWANCE_PRO10_PLAN_CONFIG,
});

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function exactKeys(
  value: Record<string, unknown>,
  keys: readonly string[],
): boolean {
  const actual = Object.keys(value).sort();
  const expected = [...keys].sort();
  return actual.length === expected.length
    && actual.every((key, index) => key === expected[index]);
}

function validCount(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0;
}

function validFiniteNonNegative(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function validIsoTimestamp(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const epoch = Date.parse(value);
  return Number.isFinite(epoch) && new Date(epoch).toISOString() === value;
}

function validDay(value: unknown): value is string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/u.test(value)) {
    return false;
  }
  const epoch = Date.parse(`${value}T00:00:00.000Z`);
  return Number.isFinite(epoch)
    && new Date(epoch).toISOString().slice(0, 10) === value;
}

function validSummary(value: unknown): value is AdminCommunityAllowanceSummary {
  const summary = record(value);
  if (summary === null || !exactKeys(summary, [
    "fitCount",
    "participantCount",
    "centralUsd",
    "band80Usd",
  ]) || !validCount(summary.fitCount)
      || !validCount(summary.participantCount)
      || summary.participantCount > summary.fitCount) {
    return false;
  }
  if (summary.fitCount === 0) {
    return summary.participantCount === 0
      && summary.centralUsd === null
      && summary.band80Usd === null;
  }
  if (summary.participantCount === 0
      || !validFiniteNonNegative(summary.centralUsd)) return false;
  if (summary.fitCount < MINIMUM_FITS_FOR_BAND) {
    return summary.band80Usd === null;
  }
  const band = record(summary.band80Usd);
  return band !== null
    && exactKeys(band, ["lowerUsd", "upperUsd"])
    && validFiniteNonNegative(band.lowerUsd)
    && validFiniteNonNegative(band.upperUsd)
    && band.lowerUsd <= summary.centralUsd
    && summary.centralUsd <= band.upperUsd;
}

function validModelCompositionDay(
  value: unknown,
): value is AdminCommunityModelCompositionDay {
  // Cached v0.3 payloads are compact only. Retained legacy rows are converted
  // on the scheduled read path, never relabelled or rewritten in place.
  return record(value)?.catalogVersion !== undefined
    && projectAdminModelHistoryDay(value) !== null;
}

/** A verified catalog's allowance identities. Only reviewed Codex rows enter this view. */
export interface BoundAllowanceCatalog {
  readonly version: string;
  readonly models: readonly { readonly modelId: string; readonly label: string;
    readonly allowanceTrack: string; readonly pricingStatus: string }[];
}

/** Validate a new catalog's compact day without extending the frozen history reader.
 * The shared reader still validates all count fields and the exact day envelope.
 * New tuples must be primary models in the verified catalog, with the same
 * bounds and uniqueness rules as the shared reader. */
function validBoundModelCompositionDay(value: unknown, catalog: BoundAllowanceCatalog): boolean {
  const day = record(value);
  if (day === null || day.catalogVersion !== catalog.version || !Array.isArray(day.values)) return false;
  const allowed = new Set(catalog.models.filter((model) => model.allowanceTrack === "primary").map((model) => model.modelId));
  if (day.values.length > allowed.size || !validCount(day.fittedParticipantCount)) return false;
  const seen = new Set<string>();
  for (const tuple of day.values) {
    if (!Array.isArray(tuple) || tuple.length !== 3 || typeof tuple[0] !== "string" || !allowed.has(tuple[0])
        || seen.has(tuple[0]) || typeof tuple[1] !== "number" || !Number.isFinite(tuple[1]) || tuple[1] <= 0
        || !validCount(tuple[2]) || tuple[2] < 1 || tuple[2] > day.fittedParticipantCount) return false;
    seen.add(tuple[0]);
  }
  return projectAdminModelHistoryDay({ ...day, catalogVersion: ADMIN_MODEL_HISTORY_CATALOG_VERSION, values: [] }) !== null;
}

function validAdminCommunityAllowanceModels(
  value: unknown,
  latestAllowedDay: string,
  expectedBasis: string,
  boundCatalog?: BoundAllowanceCatalog,
): boolean {
  const models = record(value);
  if (models === null || !exactKeys(models, [
    "modelConfig",
    "basis",
    "gate",
    "days",
  ]) || models.basis !== expectedBasis
      || models.gate !== ADMIN_COMMUNITY_ALLOWANCE_MODELS_GATE) {
    return false;
  }
  if (!Array.isArray(models.modelConfig)) return false;
  const expectedModels = boundCatalog?.models ?? reviewedModelConfig(models.modelConfig.length);
  if (expectedModels === null) return false;
  if (models.modelConfig.length !== expectedModels.length) return false;
  const september23Catalog = expectedModels === SEPTEMBER23_ADMIN_MODEL_CONFIG;
  for (const [index, expected] of expectedModels.entries()) {
    const model = record(models.modelConfig[index]);
    if (model === null
        || !exactKeys(model, ["modelId", "label", "allowanceTrack", "pricingStatus"])
        || model.modelId !== expected.modelId
        || typeof model.label !== "string" || model.label.length < 1 || model.label.length > 80
        || ((september23Catalog || boundCatalog !== undefined) && model.label !== expected.label)
        || model.allowanceTrack !== expected.allowanceTrack
        || model.pricingStatus !== expected.pricingStatus) {
      return false;
    }
  }
  if (!Array.isArray(models.days)
      || models.days.length > ADMIN_COMMUNITY_ALLOWANCE_PREVIEW_DAYS) {
    return false;
  }
  let previousDay = "";
  for (const candidate of models.days) {
    const candidateRecord = record(candidate);
    if (boundCatalog !== undefined && candidateRecord?.catalogVersion === boundCatalog.version) {
      if (!validBoundModelCompositionDay(candidate, boundCatalog)) return false;
    } else {
      if (!validModelCompositionDay(candidate)) return false;
      const dayConfig = MODEL_CONFIG_BY_CATALOG.get(candidate.catalogVersion);
      if (dayConfig === undefined || dayConfig.length > expectedModels.length) return false;
    }
    if (candidateRecord === null || !validDay(candidateRecord.day)
      || candidateRecord.day <= previousDay || candidateRecord.day > latestAllowedDay) {
      return false;
    }
    previousDay = candidateRecord.day;
  }
  return true;
}

/** The current (v0.5) contract only: the builder's output and every current
 * storage/readiness check. A retained v0.4 or legacy v0.3 preview is false. */
export function validCachedAdminCommunityAllowancePreview(
  value: unknown,
  storedGeneratedAt: string,
  nowEpoch: number,
): value is AdminCommunityAllowancePreview {
  return validAdminCommunityAllowancePreviewFor(CURRENT_PREVIEW_CONTRACT, value, storedGeneratedAt, nowEpoch);
}

/** Validate a current preview against a verified bound catalog. Retained
 * preview schemas continue to use their frozen readers. */
export function validBoundAdminCommunityAllowancePreview(
  value: unknown, storedGeneratedAt: string, nowEpoch: number, catalog: BoundAllowanceCatalog,
): value is AdminCommunityAllowancePreview {
  return validAdminCommunityAllowancePreviewFor(CURRENT_PREVIEW_CONTRACT, value, storedGeneratedAt, nowEpoch, catalog);
}

/** The frozen retained Pro 10x (v0.4) contract only, for reading stored
 * previews published before the B' cutover. Never a current preview. */
export function validRetainedPro10AdminCommunityAllowancePreview(
  value: unknown,
  storedGeneratedAt: string,
  nowEpoch: number,
): value is RetainedPro10AdminCommunityAllowancePreview {
  return validAdminCommunityAllowancePreviewFor(RETAINED_PRO10_PREVIEW_CONTRACT, value, storedGeneratedAt, nowEpoch);
}

/** One validator for every authored contract, so the builder's checks and the
 * retained reader's checks cannot drift apart. */
function validAdminCommunityAllowancePreviewFor(
  contract: AdminCommunityAllowancePreviewContract,
  value: unknown,
  storedGeneratedAt: string,
  nowEpoch: number,
  boundCatalog?: BoundAllowanceCatalog,
): boolean {
  if (!Number.isFinite(nowEpoch)) return false;
  const preview = record(value);
  if (preview === null || !exactKeys(preview, [
    "schemaVersion",
    "generatedAt",
    "from",
    "to",
    "basis",
    "referencePlanType",
    "trailingDays",
    "qualification",
    "spanFloorPp",
    "plans",
    "coverage",
    "days",
    "models",
  ]) || preview.schemaVersion !== contract.schemaVersion
      || preview.generatedAt !== storedGeneratedAt
      || !validIsoTimestamp(preview.generatedAt)
      || preview.basis !== contract.basis
      || preview.referencePlanType !== "pro"
      || preview.trailingDays !== COMMUNITY_ALLOWANCE_TRAILING_DAYS
      || preview.qualification !== COMMUNITY_ALLOWANCE_QUALIFICATION
      || preview.spanFloorPp !== COMMUNITY_ALLOWANCE_SPAN_FLOOR_PP) {
    return false;
  }
  const generatedEpoch = Date.parse(preview.generatedAt);
  // Publication is durable, not a TTL cache: preserve its real evidence dates
  // until a replacement is ready. Source/method/withdrawal fences apply at read.
  if (generatedEpoch > nowEpoch + PREVIEW_CACHE_MAX_FUTURE_SKEW_MILLISECONDS) {
    return false;
  }

  if (!Array.isArray(preview.plans)
      || preview.plans.length !== contract.plans.length) {
    return false;
  }
  for (const [index, expected] of contract.plans.entries()) {
    const plan = record(preview.plans[index]);
    if (plan === null
        || !exactKeys(plan, ["planType", "label", "multiplier"])
        || plan.planType !== expected.planType
        || plan.label !== expected.label
        || plan.multiplier !== expected.multiplier) {
      return false;
    }
  }

  const coverage = record(preview.coverage);
  const coverageKeys = [
    "uploadingParticipantCount",
    "cachedParticipantCount",
    "recentFittedParticipantCount",
    "mergeEligibleParticipantCount",
    "noQualifyingFitParticipantCount",
    "noRecentFitParticipantCount",
    "unsupportedPlanParticipantCount",
  ] as const;
  if (coverage === null || !exactKeys(coverage, coverageKeys)
      || coverageKeys.some((key) => !validCount(coverage[key]))) {
    return false;
  }
  const uploading = coverage.uploadingParticipantCount as number;
  const cached = coverage.cachedParticipantCount as number;
  const recent = coverage.recentFittedParticipantCount as number;
  const eligible = coverage.mergeEligibleParticipantCount as number;
  const noQualifying = coverage.noQualifyingFitParticipantCount as number;
  const noRecent = coverage.noRecentFitParticipantCount as number;
  const unsupported = coverage.unsupportedPlanParticipantCount as number;
  if (cached !== uploading
      || recent !== eligible + unsupported
      || uploading !== noQualifying + noRecent + recent) {
    return false;
  }

  if (!validDay(preview.from)
      || !validDay(preview.to)
      || preview.to !== preview.generatedAt.slice(0, 10)
      || !Array.isArray(preview.days)
      || preview.days.length !== ADMIN_COMMUNITY_ALLOWANCE_PREVIEW_DAYS) {
    return false;
  }
  const fromEpoch = Date.parse(`${preview.from}T00:00:00.000Z`);
  const expectedFromEpoch = Date.parse(`${preview.to}T00:00:00.000Z`)
    - (ADMIN_COMMUNITY_ALLOWANCE_PREVIEW_DAYS - 1) * MILLISECONDS_PER_DAY;
  if (fromEpoch !== expectedFromEpoch) return false;

  for (const [index, candidate] of preview.days.entries()) {
    const day = record(candidate);
    const expectedDay = new Date(fromEpoch + index * MILLISECONDS_PER_DAY)
      .toISOString().slice(0, 10);
    if (day === null
        || !exactKeys(day, ["day", "combined", "byPlanType"])
        || day.day !== expectedDay
        || !validSummary(day.combined)) {
      return false;
    }
    const byPlan = record(day.byPlanType);
    if (byPlan === null || !exactKeys(
      byPlan,
      contract.plans.map((plan) => plan.planType),
    )) {
      return false;
    }
    const summaries: AdminCommunityAllowanceSummary[] = [];
    for (const plan of contract.plans) {
      const summary = byPlan[plan.planType];
      if (!validSummary(summary)) return false;
      summaries.push(summary);
    }
    const fitCount = summaries.reduce((sum, summary) => sum + summary.fitCount, 0);
    const participantCount = summaries.reduce(
      (sum, summary) => sum + summary.participantCount,
      0,
    );
    const largestPlanParticipantCount = Math.max(
      ...summaries.map((summary) => summary.participantCount),
    );
    if (!Number.isSafeInteger(fitCount)
        || !Number.isSafeInteger(participantCount)
        || day.combined.fitCount !== fitCount
        || day.combined.participantCount < largestPlanParticipantCount
        || day.combined.participantCount > participantCount) {
      return false;
    }
  }
  const latest = record(preview.days.at(-1));
  const latestCombined = record(latest?.combined);
  return latestCombined !== null
    && latestCombined.participantCount === eligible
    && validAdminCommunityAllowanceModels(preview.models, preview.to as string, contract.modelsBasis, boundCatalog);
}

function summarizeFits(
  fits: readonly CommunityAllowanceFit[],
  multiplier: number | ((fit: CommunityAllowanceFit) => number),
): AdminCommunityAllowanceSummary {
  return summarizeCommunityAllowanceFits(fits, multiplier);
}

function previewDay(
  fits: readonly CommunityAllowanceFit[],
  day: string,
): AdminCommunityAllowancePreviewDay {
  const dayStartMs = Date.parse(`${day}T00:00:00.000Z`);
  if (!Number.isFinite(dayStartMs)) {
    throw new Error("invalid admin community allowance preview day");
  }
  const windowEndMs = dayStartMs + MILLISECONDS_PER_DAY;
  const windowStartMs = windowEndMs
    - COMMUNITY_ALLOWANCE_TRAILING_DAYS * MILLISECONDS_PER_DAY;
  const inWindow = fits.filter((fit) => {
    const observedMs = Date.parse(fit.lastObservedAt);
    return observedMs > windowStartMs && observedMs <= windowEndMs;
  });
  const planConfig = new Map(
    ADMIN_COMMUNITY_ALLOWANCE_PLAN_CONFIG.map((plan) => [plan.planType, plan]),
  );
  const eligible = inWindow.filter((fit) => planConfig.has(
    fit.planType as AdminCommunityAllowancePlanType,
  ));
  const byPlanType = Object.fromEntries(
    ADMIN_COMMUNITY_ALLOWANCE_PLAN_CONFIG.map((plan) => [
      plan.planType,
      summarizeFits(
        eligible.filter((fit) => fit.planType === plan.planType),
        plan.multiplier,
      ),
    ]),
  ) as Record<AdminCommunityAllowancePlanType, AdminCommunityAllowanceSummary>;
  return Object.freeze({
    day,
    combined: summarizeFits(eligible, (fit) => (
      planConfig.get(fit.planType as AdminCommunityAllowancePlanType)?.multiplier
        ?? 0
    )),
    byPlanType: Object.freeze(byPlanType),
  });
}

const EMPTY_ADMIN_ALLOWANCE_MODELS: AdminCommunityAllowanceModels = Object.freeze({
  modelConfig: ADMIN_COMMUNITY_ALLOWANCE_MODEL_CONFIG,
  basis: ADMIN_COMMUNITY_ALLOWANCE_MODELS_BASIS,
  gate: ADMIN_COMMUNITY_ALLOWANCE_MODELS_GATE,
  days: Object.freeze([]),
});

function usd4(value: number): number {
  return Math.round((value + Number.EPSILON) * 10_000) / 10_000;
}

function medianOf(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const ordered = [...values].sort((left, right) => left - right);
  const middle = (ordered.length - 1) / 2;
  const lower = Math.floor(middle);
  const upper = Math.ceil(middle);
  return (ordered[lower]! + ordered[upper]!) / 2;
}

export type CommunityModelCompositionNormalization =
  | { readonly state: "stale" }
  | { readonly state: "unstable" }
  | { readonly state: "fitted"; readonly values: Readonly<Record<string, number>> };

export interface CommunityModelCompositionDaySummary {
  readonly mediansByModel: ReadonlyMap<string, { readonly median: number; readonly participantCount: number }>;
  readonly fittedParticipantCount: number;
  readonly unstableParticipantCount: number;
  readonly staleParticipantCount: number;
  readonly refusedParticipantCount: number;
  readonly v1ParticipantCount: number;
  readonly unsupportedSourceParticipantCount: number;
}

/** Apply the public graph's day-window and plan-normalization rules to one
 * cached owner result. The PostgreSQL publisher uses this while streaming rows
 * into database-side exact-median aggregates. */
export function normalizeCommunityModelCompositionForDay(
  composition: CommunityModelComposition["composition"],
  day: string,
): CommunityModelCompositionNormalization {
  const dayEndMs = Date.parse(`${day}T00:00:00.000Z`) + MILLISECONDS_PER_DAY;
  const recencyFloorMs = dayEndMs
    - COMMUNITY_ALLOWANCE_TRAILING_DAYS * MILLISECONDS_PER_DAY;
  const latestMs = Date.parse(composition.latestQuotaObservedAt);
  if (!Number.isFinite(latestMs) || latestMs <= recencyFloorMs || latestMs > dayEndMs) {
    return { state: "stale" };
  }
  const multiplier = ADMIN_COMMUNITY_ALLOWANCE_PLAN_MULTIPLIER_BY_TYPE.get(composition.planType);
  const vector = composition.fit.capacityUsdByModel;
  if (composition.fit.status !== "fitted" || vector === null || multiplier === undefined) {
    return { state: "unstable" };
  }
  const values: Record<string, number> = {};
  for (const [model, capacity] of Object.entries(vector)) {
    if (typeof capacity === "number" && Number.isFinite(capacity) && capacity > 0) {
      values[model] = capacity * multiplier;
    }
  }
  return { state: "fitted", values };
}

/** Build the reviewed public graph projection from bounded aggregate
 * statistics. `mediansByModel` can be produced by PostgreSQL's ordered-set
 * aggregate so the application does not retain one value per participant. */
export function buildCommunityModelCompositionDayFromSummary(
  summary: CommunityModelCompositionDaySummary,
  day: string,
): AdminCommunityModelCompositionDay {
  const values = ADMIN_COMMUNITY_ALLOWANCE_MODEL_CONFIG
    .filter((model) => model.allowanceTrack === "primary")
    .flatMap((model) => {
      const aggregate = summary.mediansByModel.get(model.modelId);
      if (!aggregate) return [];
      if (!Number.isFinite(aggregate.median) || aggregate.median <= 0
          || !Number.isSafeInteger(aggregate.participantCount) || aggregate.participantCount < 1) {
        throw new Error("invalid admin model composition aggregate");
      }
      return [[model.modelId, usd4(aggregate.median), aggregate.participantCount]];
    });
  const result = projectAdminModelHistoryDay({
    day,
    catalogVersion: ADMIN_MODEL_HISTORY_CATALOG_VERSION,
    values,
    fittedParticipantCount: summary.fittedParticipantCount,
    unstableParticipantCount: summary.unstableParticipantCount,
    staleParticipantCount: summary.staleParticipantCount,
    refusedParticipantCount: summary.refusedParticipantCount,
    v1ParticipantCount: summary.v1ParticipantCount,
    unsupportedSourceParticipantCount: summary.unsupportedSourceParticipantCount,
  });
  if (result === null) throw new Error("invalid admin model composition aggregate");
  return result;
}

/**
 * One published day of the per-model series: for each pinned model, the median
 * across identification-passing participants of that participant's fitted
 * capacity normalized to the current Pro 20x basis by their plan multiplier
 * (Pro Max 25x included at x0.8). A participant whose plan is not in the
 * personal-plan roster cannot normalize and is counted unstable rather than
 * silently entering unscaled.
 */
export function buildCommunityModelCompositionDay(
  collection: {
    compositions: readonly CommunityModelComposition[];
    v1ParticipantCount: number;
    unsupportedSourceParticipantCount: number;
    refusedParticipantCount: number;
  },
  day: string,
): AdminCommunityModelCompositionDay {
  const valuesByModel = new Map<string, number[]>();
  let fittedParticipantCount = 0;
  let unstableParticipantCount = 0;
  let staleParticipantCount = 0;
  for (const { composition } of collection.compositions) {
    // The chunk-epoch cache is frozen for a device that stops uploading, so
    // day membership needs its own recency evidence: the same trailing
    // window the blended preview uses, against the composition's newest
    // retained quota reading.
    const normalized = normalizeCommunityModelCompositionForDay(composition, day);
    if (normalized.state === "stale") {
      staleParticipantCount += 1;
      continue;
    }
    if (normalized.state === "unstable") {
      unstableParticipantCount += 1;
      continue;
    }
    fittedParticipantCount += 1;
    for (const [model, capacity] of Object.entries(normalized.values)) {
      const values = valuesByModel.get(model) ?? [];
      values.push(capacity);
      valuesByModel.set(model, values);
    }
  }
  const mediansByModel = new Map<string, { median: number; participantCount: number }>();
  for (const [model, values] of valuesByModel) {
    const median = medianOf(values);
    if (median !== null) mediansByModel.set(model, { median, participantCount: values.length });
  }
  return buildCommunityModelCompositionDayFromSummary({
    mediansByModel,
    fittedParticipantCount,
    unstableParticipantCount,
    staleParticipantCount,
    refusedParticipantCount: collection.refusedParticipantCount,
    v1ParticipantCount: collection.v1ParticipantCount,
    unsupportedSourceParticipantCount: collection.unsupportedSourceParticipantCount,
  }, day);
}

const MODEL_COMPOSITION_DAY_JSON_LIMIT_BYTES = 16 * 1024;

function prepareCommunityModelCompositionDay(
  db: D1Database,
  payload: AdminCommunityModelCompositionDay,
  sourceMutationEpoch: number,
  captured?: CapturedCommunityPublication,
): D1PreparedStatement | null {
  const payloadJson = JSON.stringify(payload);
  if (new TextEncoder().encode(payloadJson).byteLength
      > MODEL_COMPOSITION_DAY_JSON_LIMIT_BYTES) {
    return null;
  }
  const statement = db.prepare(
    `INSERT INTO community_model_composition_days (
       day, payload_json, computed_at, attribution_method_version, source_mutation_epoch
     ) SELECT ?1, ?2, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), ?3, ?4
       WHERE ${captured ? communityPublicationAuthoritySql(5) : `EXISTS (SELECT 1 FROM community_snapshot_mutation_control
         WHERE singleton_id = 1 AND mutation_epoch = ?4)`}
     ON CONFLICT(day) DO UPDATE SET
       payload_json = excluded.payload_json,
       computed_at = excluded.computed_at,
       attribution_method_version = excluded.attribution_method_version,
       source_mutation_epoch = excluded.source_mutation_epoch`,
  );
  const values = [payload.day, payloadJson, COMMUNITY_ALLOWANCE_PROJECTION_METHOD_VERSION, sourceMutationEpoch];
  return captured ? statement.bind(...values,captured.generation,captured.sourceEpoch,captured.hardEpoch,COMMUNITY_ATTRIBUTION_METHOD_VERSION)
    : statement.bind(...values);
}

async function upsertCommunityModelCompositionDay(
  db: D1Database, payload: AdminCommunityModelCompositionDay, sourceMutationEpoch: number,
): Promise<void> {
  await prepareCommunityModelCompositionDay(db, payload, sourceMutationEpoch)?.run();
}

async function readCommunityModelCompositionDays(
  db: D1Database,
  latestAllowedDay: string,
): Promise<AdminCommunityModelCompositionDay[]> {
  const rows = await db.prepare(
    `SELECT day, payload_json
       FROM community_model_composition_days
      WHERE day <= ?1 AND length(payload_json) <= ?2
        AND attribution_method_version = ?4
      ORDER BY day DESC
      LIMIT ?3`,
  ).bind(
    latestAllowedDay,
    MODEL_COMPOSITION_DAY_JSON_LIMIT_BYTES,
    ADMIN_COMMUNITY_ALLOWANCE_PREVIEW_DAYS,
    COMMUNITY_ALLOWANCE_PROJECTION_METHOD_VERSION,
  ).all<{ day: string; payload_json: string }>();
  const days: AdminCommunityModelCompositionDay[] = [];
  for (const row of rows.results) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(row.payload_json);
    } catch {
      continue;
    }
    // A malformed retained row is dropped, never served: the validator would
    // otherwise fail the whole preview closed over one historical day.
    const projected = projectAdminModelHistoryDay(parsed);
    if (projected !== null && projected.day === row.day) {
      days.push(projected);
    }
  }
  return days.reverse();
}

/**
 * Pure, production-shaped preview builder. It intentionally does not mutate or
 * publish community_daily_aggregates: the merged basis remains owner-only
 * until its admin trial has been reviewed.
 */
export function buildAdminCommunityAllowancePreview(
  fits: readonly CommunityAllowanceFit[],
  nowMs: number,
  participantIds: readonly string[] = [
    ...new Set(fits.map((fit) => fit.participantId)),
  ],
  models: AdminCommunityAllowanceModels = EMPTY_ADMIN_ALLOWANCE_MODELS,
): AdminCommunityAllowancePreview {
  if (!Number.isFinite(nowMs)) {
    throw new Error("invalid admin community allowance preview time");
  }
  const to = new Date(nowMs).toISOString().slice(0, 10);
  const toStartMs = Date.parse(`${to}T00:00:00.000Z`);
  const fromStartMs = toStartMs
    - (ADMIN_COMMUNITY_ALLOWANCE_PREVIEW_DAYS - 1) * MILLISECONDS_PER_DAY;
  const cohort = [...new Set(participantIds)].sort();
  if (cohort.some((participantId) => (
    typeof participantId !== "string" || participantId.length === 0
  ))) {
    throw new Error("invalid admin community allowance preview cohort");
  }
  const cohortSet = new Set(cohort);
  if (fits.some((fit) => !cohortSet.has(fit.participantId))) {
    throw new Error("admin community allowance fit outside preview cohort");
  }
  const windowEndMs = toStartMs + MILLISECONDS_PER_DAY;
  const windowStartMs = windowEndMs
    - COMMUNITY_ALLOWANCE_TRAILING_DAYS * MILLISECONDS_PER_DAY;
  const eligiblePlans = new Set<string>(
    ADMIN_COMMUNITY_ALLOWANCE_PLAN_CONFIG.map((plan) => plan.planType),
  );
  const fitsByParticipant = new Map<string, CommunityAllowanceFit[]>();
  for (const fit of fits) {
    const bucket = fitsByParticipant.get(fit.participantId);
    if (bucket) bucket.push(fit);
    else fitsByParticipant.set(fit.participantId, [fit]);
  }
  let recentFittedParticipantCount = 0;
  let mergeEligibleParticipantCount = 0;
  let noQualifyingFitParticipantCount = 0;
  let noRecentFitParticipantCount = 0;
  let unsupportedPlanParticipantCount = 0;
  for (const participantId of cohort) {
    const participantFits = fitsByParticipant.get(participantId) ?? [];
    if (participantFits.length === 0) {
      noQualifyingFitParticipantCount += 1;
      continue;
    }
    const recentFits = participantFits.filter((fit) => {
      const observedMs = Date.parse(fit.lastObservedAt);
      return observedMs > windowStartMs && observedMs <= windowEndMs;
    });
    if (recentFits.length === 0) {
      noRecentFitParticipantCount += 1;
      continue;
    }
    recentFittedParticipantCount += 1;
    if (recentFits.some((fit) => eligiblePlans.has(fit.planType))) {
      mergeEligibleParticipantCount += 1;
    } else {
      unsupportedPlanParticipantCount += 1;
    }
  }
  const coverage = Object.freeze({
    uploadingParticipantCount: cohort.length,
    // The endpoint fails closed unless every selected uploader has a current,
    // validated cache row, so a successful preview is fully cache-covered.
    cachedParticipantCount: cohort.length,
    recentFittedParticipantCount,
    mergeEligibleParticipantCount,
    noQualifyingFitParticipantCount,
    noRecentFitParticipantCount,
    unsupportedPlanParticipantCount,
  });
  const days = Array.from(
    { length: ADMIN_COMMUNITY_ALLOWANCE_PREVIEW_DAYS },
    (_, index) => previewDay(
      fits,
      new Date(fromStartMs + index * MILLISECONDS_PER_DAY)
        .toISOString()
        .slice(0, 10),
    ),
  );
  return Object.freeze({
    schemaVersion: ADMIN_COMMUNITY_ALLOWANCE_PREVIEW_SCHEMA_VERSION,
    generatedAt: new Date(nowMs).toISOString(),
    from: days[0]!.day,
    to,
    basis: ADMIN_COMMUNITY_ALLOWANCE_PREVIEW_BASIS,
    referencePlanType: "pro",
    trailingDays: COMMUNITY_ALLOWANCE_TRAILING_DAYS,
    qualification: COMMUNITY_ALLOWANCE_QUALIFICATION,
    spanFloorPp: COMMUNITY_ALLOWANCE_SPAN_FLOOR_PP,
    plans: ADMIN_COMMUNITY_ALLOWANCE_PLAN_CONFIG,
    coverage,
    days: Object.freeze(days),
    models,
  });
}

/**
 * Scheduled-only preview source. Besides the SELECT-only fit-corpus read it
 * refreshes the per-model composition caches and upserts today's
 * community_model_composition_days row, so browser requests must never call
 * this path.
 */
export interface AdminCommunityCacheRecovery {
  mode: "cache-only";
  /** Distinct phase allocation; root separately meters every actual D1 statement. */
  budget: CommunityModelCacheReadBudget;
}

function reserveRecoveryStatements(recovery: AdminCommunityCacheRecovery, count: number): boolean {
  const budget = recovery.budget, reserve = budget.reserveQueries ?? 0;
  const now = (budget.now ?? Date.now)();
  if (recovery.mode !== "cache-only" || !Number.isSafeInteger(budget.remainingQueries)
      || !Number.isSafeInteger(reserve) || reserve < 0 || !Number.isFinite(now)
      || !Number.isFinite(budget.deadlineMs) || now >= budget.deadlineMs
      || budget.remainingQueries - reserve < count) return false;
  budget.remainingQueries -= count;
  return true;
}

/** Build the entire recovery publication before preparing any mutation. */
async function prepareCachedAdminPreview(
  db: D1Database, nowMs: number, recovery: AdminCommunityCacheRecovery,
): Promise<{ preview: AdminCommunityAllowancePreview; modelDay: D1PreparedStatement; sourceEpoch: number;
  captured: CapturedCommunityPublication } | null> {
  const captured = await readCapturedCommunityPublication(db,nowMs,{budget:recovery.budget});
  if (!captured) return null;
  const {corpus,compositions:collection} = captured;
  const today = new Date(nowMs).toISOString().slice(0, 10);
  const day = buildCommunityModelCompositionDay(collection, today);
  const retained = await readCommunityModelCompositionDays(db, today);
  const modelDays = [...retained.filter(row => row.day !== today), day].slice(-ADMIN_COMMUNITY_ALLOWANCE_PREVIEW_DAYS);
  const preview = buildAdminCommunityAllowancePreview(corpus.fits, nowMs, corpus.participantIds,
    Object.freeze({ modelConfig: ADMIN_COMMUNITY_ALLOWANCE_MODEL_CONFIG,
      basis: ADMIN_COMMUNITY_ALLOWANCE_MODELS_BASIS, gate: ADMIN_COMMUNITY_ALLOWANCE_MODELS_GATE,
      days: Object.freeze(modelDays) }));
  if (!validCachedAdminCommunityAllowancePreview(preview, preview.generatedAt, nowMs)
      || new TextEncoder().encode(JSON.stringify(preview)).byteLength > PREVIEW_CACHE_JSON_LIMIT_BYTES) return null;
  const modelDay = prepareCommunityModelCompositionDay(db, day, captured.sourceEpoch,captured);
  return modelDay === null ? null : { preview, modelDay, sourceEpoch: captured.sourceEpoch,captured };
}

export async function buildAdminCommunityAllowancePreviewFromSource(
  db: D1Database,
  nowMs: number = Date.now(),
  recovery?: AdminCommunityCacheRecovery,
): Promise<AdminCommunityAllowancePreview | null> {
  if (recovery) {
    try {
      if (!reserveRecoveryStatements(recovery, 4)) return null;
      if ((await advanceCommunityPublication(db,nowMs,{budget:recovery.budget})).status !== "ready") return null;
      const prepared = await prepareCachedAdminPreview(db, nowMs, recovery);
      if (prepared === null || (await prepared.modelDay.run()).meta.changes !== 1) return null;
      return prepared.preview;
    } catch { return null; }
  }
  const sourceEpochRow = await db.prepare(
    "SELECT mutation_epoch FROM community_snapshot_mutation_control WHERE singleton_id = 1",
  ).first<{ mutation_epoch: number }>();
  const sourceEpoch = sourceEpochRow?.mutation_epoch;
  if (!Number.isSafeInteger(sourceEpoch) || sourceEpoch! < 0) return null;
  const corpus = await readCachedCommunityAllowanceCorpus(db, nowMs);
  if (corpus === null) return null;
  // The per-model series is additive evidence: any failure here (missing 0042
  // migration, a refusing analyzer) degrades to whatever day rows already
  // exist — or an empty series — and never withholds the blended preview.
  const today = new Date(nowMs).toISOString().slice(0, 10);
  let modelDays: AdminCommunityModelCompositionDay[] = [];
  try {
    const collection = await collectCommunityModelCompositions(db, nowMs);
    if (collection.storeAvailable) {
      await upsertCommunityModelCompositionDay(
        db,
        buildCommunityModelCompositionDay(collection, today),
        sourceEpoch!,
      );
    }
  } catch {
    // Fall through to the read: stale history beats no history.
  }
  try {
    modelDays = await readCommunityModelCompositionDays(db, today);
  } catch {
    modelDays = [];
  }
  const currentEpoch = await db.prepare(
    "SELECT mutation_epoch FROM community_snapshot_mutation_control WHERE singleton_id = 1",
  ).first<{ mutation_epoch: number }>();
  if (currentEpoch?.mutation_epoch !== sourceEpoch) return null;
  return buildAdminCommunityAllowancePreview(
    corpus.fits,
    nowMs,
    corpus.participantIds,
    Object.freeze({
      modelConfig: ADMIN_COMMUNITY_ALLOWANCE_MODEL_CONFIG,
      basis: ADMIN_COMMUNITY_ALLOWANCE_MODELS_BASIS,
      gate: ADMIN_COMMUNITY_ALLOWANCE_MODELS_GATE,
      days: Object.freeze(modelDays),
    }),
  );
}

function previewCacheUnavailable(): never {
  throw new ApiError(503, "ADMIN_ALLOWANCE_CACHE_UNAVAILABLE");
}

/** Same bounded, hard-invalidation-fenced snapshot for public and owner reads.
 * Captured source epochs stay internal and never claim to be the live revision.
 */
export const COMMUNITY_ALLOWANCE_PREVIEW_CACHE_SQL = `SELECT cache.generated_at, cache.payload_json,
    cache.source_mutation_epoch, source.mutation_epoch, cache.publication_generation,
    CASE WHEN cache.publication_generation IS NULL THEN 1 ELSE EXISTS (
      SELECT 1 FROM community_publication_generation g,community_publication_changes c
      WHERE g.generation=cache.publication_generation AND g.singleton=1 AND g.phase='ready' AND g.published=1
        AND c.singleton=1 AND c.revision=g.cache_revision
    ) END AS captured_current
  FROM admin_community_allowance_preview_cache cache
  JOIN community_snapshot_mutation_control source ON source.singleton_id = 1
    AND cache.source_mutation_epoch >= source.graph_invalidation_epoch
    AND cache.source_mutation_epoch <= source.mutation_epoch
  WHERE cache.singleton = 1 AND length(CAST(cache.payload_json AS BLOB)) <= ?1
    AND cache.attribution_method_version = ?2
  LIMIT 1`;

/**
 * The interactive owner route's entire post-authentication data path: one
 * bounded SELECT from a singleton aggregate cache. Missing, invalidated, oversized,
 * or malformed content fails closed; it never falls through to fit evidence.
 */
export async function readCachedAdminCommunityAllowancePreview(
  db: D1Database,
  nowEpoch: number,
): Promise<AdminCommunityAllowancePreview> {
  let row: { generated_at: string; payload_json: string } | null;
  try {
    row = await db.prepare(COMMUNITY_ALLOWANCE_PREVIEW_CACHE_SQL)
      .bind(PREVIEW_CACHE_JSON_LIMIT_BYTES, COMMUNITY_ALLOWANCE_PROJECTION_METHOD_VERSION)
      .first<{ generated_at: string; payload_json: string }>();
  } catch {
    throw new ApiError(503, "ADMIN_ALLOWANCE_STORAGE_UNAVAILABLE");
  }
  if (row === null
      || typeof row.generated_at !== "string"
      || typeof row.payload_json !== "string"
      || new TextEncoder().encode(row.payload_json).byteLength
        > PREVIEW_CACHE_JSON_LIMIT_BYTES) {
    return previewCacheUnavailable();
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(row.payload_json);
  } catch {
    return previewCacheUnavailable();
  }
  if (!validCachedAdminCommunityAllowancePreview(
    parsed,
    row.generated_at,
    nowEpoch,
  )) {
    return previewCacheUnavailable();
  }
  // Display copy is not analytical identity. Never echo a stored label when a
  // reviewed catalog rename can supply the current content-free presentation.
  return { ...parsed, models: { ...parsed.models,
    modelConfig: reviewedModelConfig(parsed.models.modelConfig.length)! } };
}

export interface AdminCommunityAllowancePreviewCacheResult {
  readonly code:
    | "ALLOWANCE_PREVIEW_CACHE_REFRESHED"
    | "ALLOWANCE_PREVIEW_CACHE_CURRENT"
    | "ALLOWANCE_PREVIEW_CACHE_UNAVAILABLE";
}

/**
 * Scheduled-only cache materialization. A valid fresh singleton self-throttles
 * the source read. Otherwise maintenance builds the real preview from the
 * existing validated SELECT-only fit-cache path and atomically replaces one
 * bounded aggregate row. Every failure is reported as data, never thrown into
 * the retention/publication maintenance pass.
 */
export async function warmAdminCommunityAllowancePreviewCache(
  db: D1Database,
  nowEpoch: number,
  recovery?: AdminCommunityCacheRecovery,
): Promise<AdminCommunityAllowancePreviewCacheResult> {
  try {
    if (recovery && !reserveRecoveryStatements(recovery, 6)) return { code: "ALLOWANCE_PREVIEW_CACHE_UNAVAILABLE" };
    const existing = await db.prepare(COMMUNITY_ALLOWANCE_PREVIEW_CACHE_SQL)
      .bind(PREVIEW_CACHE_JSON_LIMIT_BYTES, COMMUNITY_ALLOWANCE_PROJECTION_METHOD_VERSION)
      .first<{ generated_at: string; payload_json: string; source_mutation_epoch: number; mutation_epoch: number;
        publication_generation?: string | null }>();
    let previousPreview: AdminCommunityAllowancePreview | null = null;
    if (existing !== null
        && typeof existing.generated_at === "string"
        && typeof existing.payload_json === "string"
        && new TextEncoder().encode(existing.payload_json).byteLength
          <= PREVIEW_CACHE_JSON_LIMIT_BYTES) {
      let parsed: unknown = null;
      try {
        parsed = JSON.parse(existing.payload_json);
      } catch {
        // A corrupt current row is rebuilt immediately rather than retained
        // until its timestamp ages past the refresh interval.
      }
      const existingEpoch = Date.parse(existing.generated_at);
      if (validCachedAdminCommunityAllowancePreview(parsed, existing.generated_at, nowEpoch)) previousPreview = parsed;
      if (previousPreview !== null && existing.source_mutation_epoch === existing.mutation_epoch
          && (!recovery || !existing.publication_generation || (existing as {captured_current?:number}).captured_current===1)
          && existing.generated_at.slice(0, 10) === new Date(nowEpoch).toISOString().slice(0, 10)
          && Number.isFinite(existingEpoch)
          && validCachedAdminCommunityAllowancePreview(
            parsed,
            existing.generated_at,
            nowEpoch,
          )) {
        // Historical reconstruction publishes date rows without changing the
        // input epoch. Check only the bounded date index here; payloads still
        // pass through the normal validated, atomic reconstruction below.
        if (recovery && !reserveRecoveryStatements(recovery, 1)) return { code: "ALLOWANCE_PREVIEW_CACHE_UNAVAILABLE" };
        const { from, to } = previousPreview;
        const knownDays = new Set(previousPreview.models.days.map(day => day.day));
        const completed = await db.prepare(`SELECT day FROM community_model_composition_days
          WHERE day >= ?1 AND day < ?2 AND attribution_method_version = ?3
          ORDER BY day DESC LIMIT ?4`)
          .bind(from, to, COMMUNITY_ALLOWANCE_PROJECTION_METHOD_VERSION,
            ADMIN_COMMUNITY_ALLOWANCE_PREVIEW_DAYS).all<{ day: string }>();
        if (!Array.isArray(completed.results) || completed.results.length > ADMIN_COMMUNITY_ALLOWANCE_PREVIEW_DAYS
            || completed.results.some(row => !validDay(row.day) || row.day < from || row.day >= to)) {
          return { code: "ALLOWANCE_PREVIEW_CACHE_UNAVAILABLE" };
        }
        if (completed.results.every(row => knownDays.has(row.day))) return { code: "ALLOWANCE_PREVIEW_CACHE_CURRENT" };
      }
    }

    if(recovery && (await advanceCommunityPublication(db,nowEpoch,{budget:recovery.budget})).status!=="ready") {
      return {code:"ALLOWANCE_PREVIEW_CACHE_UNAVAILABLE"};
    }
    const prepared = recovery ? await prepareCachedAdminPreview(db, nowEpoch, recovery) : undefined;
    if (prepared === null) return { code: "ALLOWANCE_PREVIEW_CACHE_UNAVAILABLE" };
    const epochRow = prepared ? { mutation_epoch: prepared.sourceEpoch } : await db.prepare(
      "SELECT mutation_epoch FROM community_snapshot_mutation_control WHERE singleton_id = 1",
    ).first<{ mutation_epoch: number }>();
    const sourceEpoch = epochRow?.mutation_epoch;
    if (!Number.isSafeInteger(sourceEpoch) || sourceEpoch! < 0) {
      return { code: "ALLOWANCE_PREVIEW_CACHE_UNAVAILABLE" };
    }
    const preview = prepared?.preview ?? await buildAdminCommunityAllowancePreviewFromSource(
      db,
      nowEpoch,
    );
    if (preview === null) {
      return { code: "ALLOWANCE_PREVIEW_CACHE_UNAVAILABLE" };
    }
    // An append can invalidate affected reconstructed model days. Do not replace
    // a complete displayed snapshot with holes while those days are rebuilding.
    // A terminal no-fit day is present with empty values and may replace a fit.
    const replacementModelDays = new Set(preview.models.days.map(day => day.day));
    if (previousPreview?.models.days.some(day => day.day >= preview.from && day.day < preview.to
        && !replacementModelDays.has(day.day))) return { code: "ALLOWANCE_PREVIEW_CACHE_UNAVAILABLE" };
    const payloadJson = JSON.stringify(preview);
    if (new TextEncoder().encode(payloadJson).byteLength
          > PREVIEW_CACHE_JSON_LIMIT_BYTES
        || !validCachedAdminCommunityAllowancePreview(
          preview,
          preview.generatedAt,
          nowEpoch,
        )) {
      return { code: "ALLOWANCE_PREVIEW_CACHE_UNAVAILABLE" };
    }
    const unbound = db.prepare(
      `INSERT INTO admin_community_allowance_preview_cache (
         singleton, generated_at, payload_json, attribution_method_version, source_mutation_epoch, publication_generation
       ) SELECT 1, ?1, ?2, ?3, ?4, ?5
         WHERE ${prepared ? communityPublicationAuthoritySql(6) : `EXISTS (SELECT 1 FROM community_snapshot_mutation_control
           WHERE singleton_id = 1 AND mutation_epoch = ?4)`}
       ON CONFLICT(singleton) DO UPDATE SET
         generated_at = excluded.generated_at,
         payload_json = excluded.payload_json,
         attribution_method_version = excluded.attribution_method_version,
         source_mutation_epoch = excluded.source_mutation_epoch,
         publication_generation = excluded.publication_generation`,
    );
    const values = [preview.generatedAt,payloadJson,COMMUNITY_ALLOWANCE_PROJECTION_METHOD_VERSION,sourceEpoch,
      prepared?.captured.generation ?? null];
    const statement = prepared ? unbound.bind(...values,prepared.captured.generation,prepared.captured.sourceEpoch,
      prepared.captured.hardEpoch,COMMUNITY_ATTRIBUTION_METHOD_VERSION) : unbound.bind(...values);
    const write = prepared ? (await db.batch([prepared.modelDay,statement,
      markCommunityPublicationPublished(db,prepared.captured)]))[1]! : await statement.run();
    return write.meta.changes === 1
      ? { code: "ALLOWANCE_PREVIEW_CACHE_REFRESHED" }
      : { code: "ALLOWANCE_PREVIEW_CACHE_UNAVAILABLE" };
  } catch {
    return { code: "ALLOWANCE_PREVIEW_CACHE_UNAVAILABLE" };
  }
}
