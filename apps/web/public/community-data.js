// Public, read-only community data boundary.
//
// This module intentionally knows only the released aggregate contracts. The
// public website reads the day-partitioned series alone; the sealed weekly
// snapshot normalizer below is retained because the app's data-client.js still
// interprets that contract. The app's local companion, identity, contribution,
// and deletion clients remain in data-client.js and are not part of the public
// website's module graph.

import { REVIEWED_MODEL_CATALOG } from "./model-catalog.generated.js";

const COMMUNITY_ROOT = "/api/v1";
const SAFE_ERROR_CODE_PATTERN =
  /^(?:[A-Z][A-Z0-9_]{1,63}|[a-z][a-z0-9_]{1,63})$/u;
const SERVICE_REQUEST_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;

export const COMMUNITY_SNAPSHOT_SCHEMA_VERSION =
  "community-weekly-snapshot-v0.3";
// Sealed snapshots are immutable, so a reader must retain every released
// schema version it can still interpret. The v0.1 cells omit plan cohorts;
// v0.3 changes the cohort claim from independent participants to eligible
// social-provider accounts. Every other publication and privacy check remains
// equally strict.
export const SUPPORTED_COMMUNITY_SNAPSHOT_SCHEMA_VERSIONS = Object.freeze([
  "community-weekly-snapshot-v0.1",
  "community-weekly-snapshot-v0.2",
  COMMUNITY_SNAPSHOT_SCHEMA_VERSION,
]);

const COMMUNITY_SNAPSHOT_PLAN_COHORT_VERSIONS = new Set([
  "community-weekly-snapshot-v0.2",
  COMMUNITY_SNAPSHOT_SCHEMA_VERSION,
]);
const COMMUNITY_SNAPSHOT_PROVIDER_ACCOUNT_COHORT_VERSIONS = new Set([
  COMMUNITY_SNAPSHOT_SCHEMA_VERSION,
]);
const PROVIDER_ACCOUNT_COHORT_ELIGIBILITY =
  "provider_account_gated_open_cohort";
// v0.3 is a closed public claim, not merely a shape to deserialize. The
// browser may accept stricter server policy values, but it must not render a
// payload that quietly weakens the published account/maturity guarantees.
// Any deliberate weaker or semantically different policy requires a new
// contract version and an explicit client review.
const COMMUNITY_WEEKLY_POLICY_VERSION = "community-weekly-v0.1";
const COMMUNITY_WEEKLY_MINIMUM_PROVIDER_ACCOUNTS = 20;
const COMMUNITY_WEEKLY_MINIMUM_MATURITY_DAYS = 7;
const COMMUNITY_WEEKLY_MINIMUM_ACCEPTED_COLLECTION_DAYS = 2;
const OPEN_PROVIDER_ACCOUNT_MATURITY_APPLIES_TO =
  "open_provider_account_cohort";
const ACCEPTED_COLLECTION_DAY_BASIS =
  "telemetry_contribution_created_at_before_cutoff";
const COMMUNITY_METRIC_UNITS = Object.freeze({
  usageEvents: "events_rounded_down",
  inputUncachedTokens: "tokens_rounded_down",
  inputCacheReadTokens: "tokens_rounded_down",
  inputCacheWriteTokens: "tokens_rounded_down",
  outputTextTokens: "tokens_rounded_down",
  outputReasoningTokens: "tokens_rounded_down",
  outputCombinedTokens: "tokens_rounded_down",
  toolUnits: "tool_units_rounded_down",
});

function finite(value, fallback = null) {
  if (value === null
      || value === undefined
      || value === ""
      || typeof value === "boolean") {
    return fallback;
  }
  const number = Number(value);
  return Number.isFinite(number) ? number : fallback;
}

function text(value, fallback = "") {
  return typeof value === "string" && value.length <= 500 ? value : fallback;
}

function snapshotMetric(value, expectedUnit) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  if (value.status === "suppressed") {
    return { status: "suppressed", value: null, unit: expectedUnit };
  }
  const numeric = finite(value.value, null);
  if (value.status !== "released"
      || value.unit !== expectedUnit
      || numeric === null
      || !Number.isSafeInteger(numeric)
      || numeric < 0) {
    return null;
  }
  return { status: "released", value: numeric, unit: expectedUnit };
}

function publishedCohort(payload) {
  const providerAccountCohort =
    COMMUNITY_SNAPSHOT_PROVIDER_ACCOUNT_COHORT_VERSIONS.has(
      payload.schemaVersion,
    );
  if (!providerAccountCohort) {
    const minimumParticipants = finite(
      payload.privacyPolicy?.minimumIndependentParticipants,
      null,
    );
    return Number.isSafeInteger(minimumParticipants)
      && minimumParticipants >= 3
      ? {
        minimumParticipants,
        participantCohort: "legacy_contributor",
      }
      : null;
  }

  const minimumParticipants = finite(
    payload.privacyPolicy?.minimumProviderAccountParticipants,
    null,
  );
  const maturityDays = finite(payload.privacyPolicy?.maturity?.maturityDays, null);
  const minimumAcceptedCollectionDays = finite(
    payload.privacyPolicy?.maturity?.minimumAcceptedCollectionDays,
    null,
  );
  if (payload.privacyPolicy?.version !== COMMUNITY_WEEKLY_POLICY_VERSION
      || payload.cohortEligibility !== PROVIDER_ACCOUNT_COHORT_ELIGIBILITY
      || payload.privacyPolicy?.maturity?.appliesTo
        !== OPEN_PROVIDER_ACCOUNT_MATURITY_APPLIES_TO
      || payload.privacyPolicy?.maturity?.acceptedCollectionDayBasis
        !== ACCEPTED_COLLECTION_DAY_BASIS
      || !Number.isSafeInteger(minimumParticipants)
      || minimumParticipants < COMMUNITY_WEEKLY_MINIMUM_PROVIDER_ACCOUNTS
      || !Number.isSafeInteger(maturityDays)
      || maturityDays < COMMUNITY_WEEKLY_MINIMUM_MATURITY_DAYS
      || maturityDays > 3_650
      || !Number.isSafeInteger(minimumAcceptedCollectionDays)
      || minimumAcceptedCollectionDays
        < COMMUNITY_WEEKLY_MINIMUM_ACCEPTED_COLLECTION_DAYS
      || minimumAcceptedCollectionDays > 366) {
    return null;
  }
  return {
    minimumParticipants,
    participantCohort: "provider_account",
  };
}

export function normalizeCommunitySnapshot(payload) {
  if (!payload) return { state: "service_unavailable", cells: [] };
  if (payload.publicationStatus
      === "development_diagnostic_not_publication_safe") {
    return { state: "development_unsafe", cells: [] };
  }
  if (!SUPPORTED_COMMUNITY_SNAPSHOT_SCHEMA_VERSIONS.includes(
    payload.schemaVersion,
  )
      || payload.immutable !== true
      || payload.nonOverlapping !== true) {
    return { state: "unsupported_schema", cells: [] };
  }
  const carriesPlanCohort = COMMUNITY_SNAPSHOT_PLAN_COHORT_VERSIONS.has(
    payload.schemaVersion,
  );
  const cohort = publishedCohort(payload);

  const base = {
    schemaVersion: payload.schemaVersion,
    snapshotId: text(payload.snapshotId, ""),
    period: {
      startAt: text(payload.period?.startAt, ""),
      endAt: text(payload.period?.endAt, ""),
    },
    ingestionCutoffAt: text(payload.ingestionCutoffAt, ""),
    releasedAt: text(payload.releasedAt, ""),
    policyVersion: text(payload.privacyPolicy?.version, ""),
    minimumParticipants: cohort?.minimumParticipants ?? null,
    participantCohort: cohort?.participantCohort ?? "unknown",
    cells: [],
  };

  if (payload.releaseStatus === "not_yet_published") {
    return { ...base, state: "not_yet_published" };
  }
  if (payload.releaseStatus === "withdrawn") {
    return { ...base, state: "withdrawn" };
  }
  if (payload.releaseStatus === "suppressed") {
    return { ...base, state: "suppressed" };
  }
  if (payload.releaseStatus !== "published"
      || !base.snapshotId
      || !base.period.startAt
      || !base.period.endAt
      || !base.ingestionCutoffAt
      || !base.releasedAt
      || !base.policyVersion
      || cohort === null
      || !Array.isArray(payload.cells)
      || payload.cells.length > 100) {
    return { ...base, state: "unsupported_schema" };
  }

  const cells = [];
  let partial = false;
  for (const candidate of payload.cells) {
    const provider = text(candidate?.provider, "");
    const modelId = text(candidate?.modelId, "");
    if (!provider
        || !modelId
        || !candidate.metrics
        || typeof candidate.metrics !== "object"
        || Array.isArray(candidate.metrics)) {
      return { ...base, state: "unsupported_schema" };
    }
    const planType = carriesPlanCohort
      ? text(candidate?.planType, "unknown")
      : "unknown";
    const planVariant = carriesPlanCohort
      ? text(candidate?.planVariant, "unknown")
      : "unknown";
    const metrics = {};
    for (
      const [metricName, expectedUnit]
      of Object.entries(COMMUNITY_METRIC_UNITS)
    ) {
      const metric = snapshotMetric(candidate.metrics[metricName], expectedUnit);
      if (!metric) return { ...base, state: "unsupported_schema" };
      metrics[metricName] = metric;
      partial ||= metric.status === "suppressed";
    }
    cells.push({ provider, planType, planVariant, modelId, metrics });
  }
  return {
    ...base,
    state: partial ? "published_partial" : "published",
    cells,
  };
}

export const COMMUNITY_DAILY_READ_SCHEMA_VERSION = "community-daily-read-v1.0";
const COMMUNITY_DAILY_AGGREGATE_SCHEMA_VERSION =
  "community-daily-aggregate-v1.0";
const COMMUNITY_DAILY_POLICY_VERSION = "community-daily-v1.0";
// Standing rule: read windows are absent or a full year, never
// convenience-sized. The endpoint's inclusive bound is 366 days.
export const COMMUNITY_DAILY_WINDOW_DAYS = 366;
const MILLISECONDS_PER_DAY = 24 * 60 * 60 * 1000;
const DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/u;
const COMMUNITY_DAILY_TOTAL_FIELDS = Object.freeze([
  "contributingParticipants",
  "contributingDevices",
  "usageEvents",
  "quotaObservations",
  "sessionDimensions",
  "inputUncachedTokens",
  "inputCacheReadTokens",
  "inputCacheWriteTokens",
  "outputTextTokens",
  "outputReasoningTokens",
  "outputCombinedTokens",
]);

function dayString(value) {
  return typeof value === "string" && DAY_PATTERN.test(value) ? value : null;
}

/**
 * The inclusive year window ending today (UTC): 366 days, the endpoint's
 * exact bound, so late-arriving history recomputations stay visible instead
 * of a shorter convenience window hiding them.
 */
export function communityDailyWindow(nowMs = Date.now()) {
  const to = new Date(nowMs).toISOString().slice(0, 10);
  const from = new Date(
    nowMs - (COMMUNITY_DAILY_WINDOW_DAYS - 1) * MILLISECONDS_PER_DAY,
  ).toISOString().slice(0, 10);
  return { from, to };
}

// The allowance block is additive on community-daily-aggregate-v1.0. Only the
// exact merged methodology is interpreted: supported personal-plan fits are
// normalized into their declared reference summary before the median and range
// are calculated. Only the exact Pro 20x, Pro 10x and Pro 20x-with-Pro-Max
// claims below are accepted; their values retain their original basis,
// including in stored copies.
export const COMMUNITY_ALLOWANCE_BASIS =
  "seven_day_codex_pro20x_equivalent_personal_plans_trailing_30d";
export const COMMUNITY_ALLOWANCE_REFERENCE_PLAN_TYPE = "pro";
export const COMMUNITY_ALLOWANCE_NORMALIZATION =
  "pro_x1_prolite_x4_plus_x20";

// Inverse of the validated reference-plan display basis, not a pricing model
// or a new allowance fit. Convert the unrounded estimate before formatting.
export const COMMUNITY_ALLOWANCE_PRO10_BASIS =
  "seven_day_codex_pro10x_equivalent_personal_plans_trailing_30d_promax25";
export const COMMUNITY_ALLOWANCE_PRO10_NORMALIZATION =
  "pro_x1_prolite_x2_promax_x0_4_plus_x10";
// Owner option B (2026-10-10): every plan in units of the Pro 20x week,
// including Pro Max 25x at x0.8. A new identity: never the three-plan
// v1.0-v1.3 claim and never the v1.4 Pro 10x one.
export const COMMUNITY_ALLOWANCE_PRO20_PROMAX_BASIS =
  "seven_day_codex_pro20x_equivalent_personal_plans_trailing_30d_promax25";
export const COMMUNITY_ALLOWANCE_PRO20_PROMAX_NORMALIZATION =
  "pro_x1_prolite_x4_promax_x0_8_plus_x20";
const PLAN_REFERENCE_MULTIPLIERS = Object.freeze({ pro: 1, prolite: 4, plus: 20 });
const PRO10_PLAN_REFERENCE_MULTIPLIERS = Object.freeze({ pro: 1, prolite: 2, promax: 0.4, plus: 10 });
const PRO20_PROMAX_PLAN_REFERENCE_MULTIPLIERS = Object.freeze({ pro: 1, prolite: 4, promax: 0.8, plus: 20 });
const PLAN_REFERENCE_MULTIPLIERS_BY_NORMALIZATION = new Map([
  [COMMUNITY_ALLOWANCE_NORMALIZATION, PLAN_REFERENCE_MULTIPLIERS],
  [COMMUNITY_ALLOWANCE_PRO10_NORMALIZATION, PRO10_PLAN_REFERENCE_MULTIPLIERS],
  [COMMUNITY_ALLOWANCE_PRO20_PROMAX_NORMALIZATION, PRO20_PROMAX_PLAN_REFERENCE_MULTIPLIERS],
]);
export function planWeeklyApiEquivalentUsd(referenceUsd, planType, normalization = COMMUNITY_ALLOWANCE_NORMALIZATION) {
  const multipliers = PLAN_REFERENCE_MULTIPLIERS_BY_NORMALIZATION.get(normalization) ?? null;
  if (typeof referenceUsd !== "number" || !Number.isFinite(referenceUsd) || referenceUsd < 0
      || typeof planType !== "string"
      || (multipliers === null || !Object.prototype.hasOwnProperty.call(multipliers, planType))) return null;
  return referenceUsd / multipliers[planType];
}

// The page's own selected roster, in display order: the models it leads with.
// Roster models keep a card while they have no estimate, except the ones in
// PUBLIC_ALLOWANCE_ROSTER_UNTIL_PUBLISHED below.
const PUBLIC_ALLOWANCE_ROSTER = Object.freeze([
  ["gpt-6.3-astra", "GPT-6.3 Astra"],
  ["gpt-6.2-astra", "GPT-6.2 Astra"],
  ["gpt-6.2-sol", "GPT-6.2 Sol"],
  ["gpt-6-astra", "GPT-6 Astra"],
  ["gpt-6.1-sol", "GPT-6.1 Sol"],
  ["gpt-6-sol", "GPT-6 Sol"],
  ["gpt-6-luna", "GPT-6 Luna"],
  ["gpt-6.1-terra", "GPT-6.1 Terra"],
  ["gpt-5.6-terra", "GPT-5.6 Terra"],
  ["gpt-5.6-sol", "GPT-5.6 Sol"],
  ["gpt-5.6-luna", "GPT-5.6 Luna"],
]);
const PUBLIC_ALLOWANCE_ROSTER_IDS = new Set(PUBLIC_ALLOWANCE_ROSTER.map(([modelId]) => modelId));
// Roster models with no card until a served publication carries an estimate
// for them (owner rounds 5 and 11). New release-line models must not be named
// before the served catalog adds them. On v1.3 the `modelConfig` block is the
// served catalog's public roster and the only authority that can name them
// (owner round 12, W-WEB-HIDE2). Tuples for a model absent from a valid block
// are skipped and counted like a newer model's; a rejected block names nothing.
// A named model follows the block's order. v1.0 and v1.1 cannot carry a block,
// so held-back models keep their roster slots and stay known: a producer
// publishes tuples only for models in its own reviewed catalog.
const PUBLIC_ALLOWANCE_ROSTER_UNTIL_PUBLISHED = new Set([
  "gpt-6.3-astra", "gpt-6.2-astra", "gpt-6.2-sol", "gpt-6.1-sol", "gpt-6.1-terra",
]);
// The owner chose a selected comparison, not the whole historical vocabulary
// (2d6cfbc8, "six requested public allowance models"): older generations stay
// off the page. That choice is this explicit list, taken from the OpenAI
// release-line catalog reviewed-model-catalog-2026-09-29.1. The selected
// primary IDs are represented by the roster. Unlike d43c8f92,
// which charts only its hand-picked roster, a primary model that a later catalog
// adds and that is not on this list is charted as soon as the server publishes
// an estimate for it, with no page edit (owner round 5: shown once the catalog
// adds it). Add it here to keep it off. A published metadata block charts a
// model named here too.
const PUBLIC_ALLOWANCE_HIDDEN_IDS = Object.freeze([
  "codex-auto-review", "gpt-4-turbo-2024-04-09", "gpt-4.1", "gpt-4.1-mini", "gpt-4.1-nano",
  "gpt-4o", "gpt-4o-2024-05-13", "gpt-4o-mini", "gpt-5", "gpt-5-codex", "gpt-5-mini",
  "gpt-5-nano", "gpt-5-pro", "gpt-5.1", "gpt-5.1-codex", "gpt-5.1-codex-mini", "gpt-5.2",
  "gpt-5.2-codex", "gpt-5.2-pro", "gpt-5.3-codex", "gpt-5.4", "gpt-5.4-mini", "gpt-5.4-nano",
  "gpt-5.4-pro", "gpt-5.5", "gpt-5.5-codex", "gpt-5.5-pro", "gpt-5.6-sol-wm", "o1", "o1-pro",
  "o3", "o3-mini", "o3-pro", "o4-mini", "gpt-6.1-astra",
  // Restricted configurations appear only with both published metadata and an estimate.
  "gpt-6.2-astra-law",
]);
// Healthcare has no reviewed API rates for an API-equivalent fit.
const PUBLIC_ALLOWANCE_WITHOUT_PRICE = new Set(["gpt-6.3-astra-healthcare"]);

/**
 * The models a build can name for the public comparison, from a reviewed catalog.
 * `charted` is the roster (pinned, except a model awaiting publication), then
 * every other primary Codex model that is not on the hide list, in catalog
 * order, with its catalog label. `known` also
 * holds the hidden ones: their tuples are valid on the wire and kept, only not
 * charted, so a page update cannot make previously published days disappear.
 */
export function publicAllowanceModels(catalog = REVIEWED_MODEL_CATALOG) {
  const primary = catalog.filter(model => model.provider === "openai_codex"
    && model.allowanceTrack === "primary" && !PUBLIC_ALLOWANCE_WITHOUT_PRICE.has(model.id));
  const hidden = new Set(PUBLIC_ALLOWANCE_HIDDEN_IDS);
  const charted = Object.freeze([
    ...PUBLIC_ALLOWANCE_ROSTER.map(([modelId, label]) => Object.freeze({
      modelId, label, pinned: !PUBLIC_ALLOWANCE_ROSTER_UNTIL_PUBLISHED.has(modelId) })),
    ...primary.filter(model => !PUBLIC_ALLOWANCE_ROSTER_IDS.has(model.id) && !hidden.has(model.id))
      .map(model => Object.freeze({ modelId: model.id, label: model.label })),
  ]);
  return { charted, known: new Set([...charted.map(model => model.modelId), ...primary.map(model => model.id)]) };
}
const PUBLIC_ALLOWANCE_MODELS = publicAllowanceModels();
export const PUBLIC_ALLOWANCE_MODEL_CONFIG = PUBLIC_ALLOWANCE_MODELS.charted;
const PUBLIC_ALLOWANCE_PLAN_IDS = Object.freeze(["pro", "prolite", "plus"]);
const PUBLIC_ALLOWANCE_FOUR_PLAN_IDS = Object.freeze(["pro", "prolite", "promax", "plus"]);

// An allowance-breakdown day carries one tuple per identified model. A server
// that knows a newer model than this page does is expected, so the tuple count
// is bounded by a fixed sanity cap rather than by this build's catalog size.
const PUBLIC_BREAKDOWN_MODELS_PER_DAY_MAX = 256;
const PUBLIC_BREAKDOWN_DAYS_MAX = 70;
// A retained copy states how many tuples it left out as two content-free
// integers. They can never exceed what a live payload could have carried.
const RETAINED_UNRECOGNIZED_KEYS = Object.freeze(["tuples", "models"]);
const RETAINED_UNRECOGNIZED_TUPLES_MAX = PUBLIC_BREAKDOWN_DAYS_MAX * PUBLIC_BREAKDOWN_MODELS_PER_DAY_MAX;

// Optional, additive model metadata on the breakdown block. It lets the server
// name and order models this build's catalog has never seen. Closed on every
// axis: exact keys, bounded count, token grammars and an integer order. The id
// is only ever a join key; what the page may print is the validated label.
export const PUBLIC_MODEL_METADATA_MAX_ENTRIES = 128;
const PUBLIC_MODEL_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/+-]{0,127}$/u;
const PUBLIC_MODEL_LABEL_PATTERN = /^[\p{L}\p{N}][\p{L}\p{N} .+_()×·/:-]{0,79}$/u;
const PUBLIC_MODEL_FAMILY_PATTERN = /^[a-z][a-z0-9-]{0,23}$/u;
const PUBLIC_MODEL_ORDER_MAX = 9999;
// Reviewed identities that are deliberately not on the primary comparison
// (a separate allowance track, or another provider). A metadata block cannot
// promote them; the catalog's own classification wins.
const PUBLIC_MODEL_CATALOG_EXCLUDED_IDS = new Set(REVIEWED_MODEL_CATALOG
  .filter(model => model.provider !== "openai_codex" || model.allowanceTrack !== "primary"
    || PUBLIC_ALLOWANCE_WITHOUT_PRICE.has(model.id))
  .map(model => model.id));
const exactObject = (value, keys) => value !== null && typeof value === "object"
  && !Array.isArray(value) && Object.keys(value).length === keys.length
  && keys.every(key => Object.prototype.hasOwnProperty.call(value, key));
const publicCount = value => Number.isSafeInteger(value) && value >= 0;
const publicDollars = value => typeof value === "number" && Number.isFinite(value) && value > 0;
const publicDay = value => typeof value === "string" && DAY_PATTERN.test(value)
  && Number.isFinite(Date.parse(`${value}T00:00:00.000Z`))
  && new Date(`${value}T00:00:00.000Z`).toISOString().slice(0, 10) === value;

function publicAllowanceSummary(value) {
  if (!exactObject(value, ["centralUsd", "participantCount", "fitCount", "band80Usd"])
      || !publicCount(value.fitCount) || !publicCount(value.participantCount)
      || value.participantCount > value.fitCount) return null;
  if (value.fitCount === 0) {
    if (value.participantCount !== 0 || value.centralUsd !== null || value.band80Usd !== null) return null;
  } else if (value.participantCount < 1 || !publicDollars(value.centralUsd)) return null;
  let band80Usd = null;
  if (value.band80Usd !== null) {
    const band = value.band80Usd;
    if (value.fitCount < 3 || !exactObject(band, ["lowerUsd", "upperUsd"])
        || !publicDollars(band.lowerUsd) || !publicDollars(band.upperUsd)
        || band.lowerUsd > value.centralUsd || band.upperUsd < value.centralUsd) return null;
    band80Usd = { lowerUsd: band.lowerUsd, upperUsd: band.upperUsd };
  }
  return { centralUsd: value.centralUsd, participantCount: value.participantCount,
    fitCount: value.fitCount, band80Usd };
}

/**
 * The optional published model-metadata block, or null when any part of it is
 * outside the closed contract. All-or-nothing: a partly valid block is never
 * partly trusted. Returns a map of model id to its validated presentation.
 */
function publicModelMetadata(value, allowPreviouslyUnpriced = false) {
  if (!Array.isArray(value) || value.length > PUBLIC_MODEL_METADATA_MAX_ENTRIES) return null;
  const entries = new Map();
  for (const entry of value) {
    if (!exactObject(entry, ["id", "label", "family", "order"])
        || typeof entry.id !== "string" || !PUBLIC_MODEL_ID_PATTERN.test(entry.id)
        || (PUBLIC_MODEL_CATALOG_EXCLUDED_IDS.has(entry.id)
          && !(allowPreviouslyUnpriced && REVIEWED_MODEL_CATALOG.some(model => model.id === entry.id && model.provider === "openai_codex"
            && model.allowanceTrack === "primary" && PUBLIC_ALLOWANCE_WITHOUT_PRICE.has(model.id))))
        || entries.has(entry.id)
        || typeof entry.label !== "string" || !PUBLIC_MODEL_LABEL_PATTERN.test(entry.label)
        || typeof entry.family !== "string" || !PUBLIC_MODEL_FAMILY_PATTERN.test(entry.family)
        || !Number.isSafeInteger(entry.order) || entry.order < 0
        || entry.order > PUBLIC_MODEL_ORDER_MAX) return null;
    entries.set(entry.id, { label: entry.label, family: entry.family, order: entry.order });
  }
  return entries;
}

/**
 * The charted models for one publication: this build's own list (its roster,
 * then the rest of the catalog that is not hidden), then any metadata-only
 * models in published order. Metadata replaces a model's label and adds a family
 * and order, and charts a hidden model it names; it never removes a model.
 * Without metadata this is exactly this build's own list. `published` is a list
 * of validated `{ modelId, label, family, order }` entries.
 */
export function chartedModelsWith(published = []) {
  const config = new Map(PUBLIC_ALLOWANCE_MODEL_CONFIG.map(model => [model.modelId, model]));
  for (const { modelId, label, family, order } of published) {
    config.set(modelId, Object.freeze({ ...config.get(modelId), modelId, label, family, order }));
  }
  return [...config.values()];
}

// The published breakdown contract versions this reader honours, and the two
// fixed method claims inside them. Named because the cache projection has to
// rebuild the exact wire shape it accepted, and a second spelling of a claim
// is a second thing that can drift.
//
// v1.3 retains v1.1's Pro 20x meaning and adds a required model-metadata
// wrapper. v1.4 uses the genuine four-plan Pro 10x basis with that same wrapper.
// v1.5 uses the four-plan Pro 20x basis (Pro Max 25x at x0.8), same wrapper.
// Version, basis, normalization and plan set are dispatched together; crossed
// claims are refused rather than rescaling published estimates.
export const COMMUNITY_ALLOWANCE_BREAKDOWN_SCHEMA_VERSIONS = Object.freeze([
  "community-allowance-breakdowns-v1.0",
  "community-allowance-breakdowns-v1.1",
  "community-allowance-breakdowns-v1.3",
  "community-allowance-breakdowns-v1.4",
  "community-allowance-breakdowns-v1.5",
]);
const COMMUNITY_ALLOWANCE_BREAKDOWN_COMBINED_VERSION =
  "community-allowance-breakdowns-v1.1";
const COMMUNITY_ALLOWANCE_BREAKDOWN_MODEL_METADATA_VERSION =
  "community-allowance-breakdowns-v1.3";
const COMMUNITY_ALLOWANCE_MODEL_BASIS =
  "seven_day_codex_pro20x_equivalent_per_model_composition";
const COMMUNITY_ALLOWANCE_PRO10_MODEL_BASIS =
  "seven_day_codex_pro10x_equivalent_per_model_composition";
const COMMUNITY_ALLOWANCE_PRO10_METADATA_VERSION = "community-allowance-breakdowns-v1.4";
const COMMUNITY_ALLOWANCE_PRO20_PROMAX_MODEL_BASIS =
  "seven_day_codex_pro20x_equivalent_per_model_composition_promax25";
const COMMUNITY_ALLOWANCE_PRO20_PROMAX_METADATA_VERSION = "community-allowance-breakdowns-v1.5";
const COMMUNITY_ALLOWANCE_MODEL_GATE =
  "shared_composition_kernel_identification";
// Declared four-plan contracts. Version, basis, normalization, model basis and
// plan set are one closed claim; the reader carries them on its result and the
// cache rebuilds the same version from them. v1.0-v1.3 keep the bare historical
// Pro 20x shape and are not in this table.
const DECLARED_BREAKDOWN_CONTRACTS = new Map([
  [COMMUNITY_ALLOWANCE_PRO10_METADATA_VERSION, Object.freeze({
    basis: COMMUNITY_ALLOWANCE_PRO10_BASIS, normalization: COMMUNITY_ALLOWANCE_PRO10_NORMALIZATION,
    modelBasis: COMMUNITY_ALLOWANCE_PRO10_MODEL_BASIS, planIds: PUBLIC_ALLOWANCE_FOUR_PLAN_IDS })],
  [COMMUNITY_ALLOWANCE_PRO20_PROMAX_METADATA_VERSION, Object.freeze({
    basis: COMMUNITY_ALLOWANCE_PRO20_PROMAX_BASIS, normalization: COMMUNITY_ALLOWANCE_PRO20_PROMAX_NORMALIZATION,
    modelBasis: COMMUNITY_ALLOWANCE_PRO20_PROMAX_MODEL_BASIS, planIds: PUBLIC_ALLOWANCE_FOUR_PLAN_IDS })],
]);

const PUBLIC_BREAKDOWN_ENVELOPE_KEYS = Object.freeze(["schemaVersion", "basis",
  "referencePlanType", "normalization", "modelBasis", "modelGate", "generatedAt", "days"]);

/**
 * The count a retained copy carries for the tuples its projection left out, or
 * null when it is malformed. Two bounded integers and nothing else: a retained
 * copy has to keep saying that a gap exists, and no id ever reaches storage.
 */
function retainedUnrecognizedCounts(value) {
  if (!exactObject(value, RETAINED_UNRECOGNIZED_KEYS)
      || !Number.isSafeInteger(value.tuples) || value.tuples < 1
      || value.tuples > RETAINED_UNRECOGNIZED_TUPLES_MAX
      || !Number.isSafeInteger(value.models) || value.models < 1
      || value.models > value.tuples) return null;
  return { tuples: value.tuples, models: value.models };
}

/** New public contract, never the private preview. Invalid optional breakdowns
 * cannot hide the separately validated daily activity or aggregate estimates.
 *
 * Model identity is tolerant in one way only. A tuple whose model id is not
 * known (to this build's catalog, or to a valid `modelConfig` block) is skipped
 * and counted, so a model newer than this page costs its own series instead of
 * every breakdown. The skip is for identities this page has never heard of: an
 * id outside the id grammar, a repeated id, and an id the catalog reviewed and
 * kept off the primary comparison (a separate allowance track, or another
 * provider) are producer faults that refuse the block, exactly as for a known
 * id. The tuple's numbers must still be valid, the id is never retained or
 * rendered, and every other part of the contract stays closed. On v1.3/v1.4, a
 * roster model held back until publication is known only if a valid block
 * names it; otherwise, a rejected block included, its tuple is skipped and
 * counted the same way.
 *
 * `retained` is true only for a payload this browser stored itself. Its
 * projection leaves the skipped tuples out and records how many as
 * `retainedUnrecognizedModels`, so a cached render still states the gap. A live
 * payload carrying that key is not on the wire contract and is refused. */
export function normalizePublicAllowanceBreakdowns(value, publishedDays, nowMs = Date.now(), { retained = false } = {}) {
  const isRecord = value !== null && typeof value === "object" && !Array.isArray(value);
  const declared = isRecord ? DECLARED_BREAKDOWN_CONTRACTS.get(value.schemaVersion) ?? null : null;
  const isMetadataVersion = isRecord && (declared !== null
    || value.schemaVersion === COMMUNITY_ALLOWANCE_BREAKDOWN_MODEL_METADATA_VERSION);
  const basis = declared?.basis ?? COMMUNITY_ALLOWANCE_BASIS;
  const normalization = declared?.normalization ?? COMMUNITY_ALLOWANCE_NORMALIZATION;
  const modelBasis = declared?.modelBasis ?? COMMUNITY_ALLOWANCE_MODEL_BASIS;
  const planIds = declared?.planIds ?? PUBLIC_ALLOWANCE_PLAN_IDS;
  const hasMetadataBlock = isMetadataVersion
    && Object.prototype.hasOwnProperty.call(value, "modelConfig");
  const hasRetainedCounts = retained && isRecord
    && Object.prototype.hasOwnProperty.call(value, "retainedUnrecognizedModels");
  const carried = hasRetainedCounts ? retainedUnrecognizedCounts(value.retainedUnrecognizedModels) : null;
  if (hasRetainedCounts && carried === null) return null;
  if (!exactObject(value, [
    ...PUBLIC_BREAKDOWN_ENVELOPE_KEYS,
    ...(hasMetadataBlock ? ["modelConfig"] : []),
    ...(hasRetainedCounts ? ["retainedUnrecognizedModels"] : []),
  ])
      || !COMMUNITY_ALLOWANCE_BREAKDOWN_SCHEMA_VERSIONS.includes(value.schemaVersion)
      || isMetadataVersion !== hasMetadataBlock
      || value.basis !== basis || value.referencePlanType !== "pro"
      || value.normalization !== normalization
      || value.modelBasis !== modelBasis
      || value.modelGate !== COMMUNITY_ALLOWANCE_MODEL_GATE
      || typeof value.generatedAt !== "string" || !Number.isFinite(nowMs)
      || !Array.isArray(value.days) || value.days.length > PUBLIC_BREAKDOWN_DAYS_MAX) return null;
  const generatedMs = Date.parse(value.generatedAt);
  // Keep the publication's actual dates; only the server can invalidate its
  // source. An ordinary refresh does not expire a previously published graph.
  if (!Number.isFinite(generatedMs) || new Date(generatedMs).toISOString() !== value.generatedAt
      || generatedMs > nowMs + 5 * 60 * 1000) return null;
  const today = new Date(nowMs).toISOString().slice(0, 10);
  const generatedDay = value.generatedAt.slice(0, 10);
  const earliestDay = new Date(Date.parse(`${generatedDay}T00:00:00.000Z`)
    - 69 * MILLISECONDS_PER_DAY).toISOString().slice(0, 10);
  const allowedDays = new Set(publishedDays);
  const days = [];
  const hasCombined = value.schemaVersion === COMMUNITY_ALLOWANCE_BREAKDOWN_COMBINED_VERSION
    || isMetadataVersion;
  // A malformed block is ignored whole and reported, never partly trusted: the
  // page then draws only this build's own list, minus any held-back model.
  const metadata = hasMetadataBlock ? publicModelMetadata(value.modelConfig, declared !== null) : null;
  const modelMetadata = !hasMetadataBlock ? "absent" : metadata === null ? "rejected" : "applied";
  const publishedModels = [...(metadata ?? [])].map(([modelId, entry]) => ({ modelId, ...entry }));
  // Four-plan publications carry the complete reviewed public roster. The
  // frozen v1.3 reader retains its original presentation behavior.
  const modelConfig = declared !== null && metadata !== null
    ? publishedModels.sort((left, right) => left.order - right.order).map(Object.freeze)
    : chartedModelsWith(publishedModels);
  const knownModelIds = new Set([...PUBLIC_ALLOWANCE_MODELS.known, ...modelConfig.map(model => model.modelId)]);
  // On v1.3-v1.5 the block is the served catalog's public roster, and the only
  // authority that can name a held-back roster model. A model a valid block
  // does not name is one the served catalog has not added, and a rejected block
  // names nothing, so in both cases its tuples are not this page's to draw.
  if (hasMetadataBlock) {
    for (const modelId of PUBLIC_ALLOWANCE_ROSTER_UNTIL_PUBLISHED) {
      if (!metadata?.has(modelId)) knownModelIds.delete(modelId);
    }
  }
  let unrecognizedModelTuples = 0;
  const unrecognizedModelIds = new Set();
  for (const row of value.days) {
    if (!exactObject(row, hasCombined ? ["day", "combined", "byPlanType", "models"] : ["day", "byPlanType", "models"]) || !publicDay(row.day)
        || !allowedDays.has(row.day) || row.day < earliestDay || row.day >= today || row.day >= generatedDay
        || (days.length > 0 && row.day <= days.at(-1).day)
        || !exactObject(row.byPlanType, planIds)
        || !Array.isArray(row.models) || row.models.length > PUBLIC_BREAKDOWN_MODELS_PER_DAY_MAX) return null;
    const byPlanType = {};
    for (const id of planIds) {
      const summary = publicAllowanceSummary(row.byPlanType[id]);
      if (summary === null) return null;
      byPlanType[id] = summary;
    }
    const models = [];
    const seen = new Set();
    for (const tuple of row.models) {
      // The shape and numbers are validated for every tuple, known or not. Only
      // the identity is tolerant, and only to the extent of leaving the tuple out.
      if (!Array.isArray(tuple) || tuple.length !== 3 || typeof tuple[0] !== "string"
          || !publicDollars(tuple[1]) || !publicCount(tuple[2]) || tuple[2] < 1) return null;
      const known = knownModelIds.has(tuple[0]);
      // An identity this page does not know may be skipped, but only if it is
      // shaped like a model id at all. A reviewed identity kept off the primary
      // comparison is not "newer than this page": it is a producer fault.
      if (!known && (!PUBLIC_MODEL_ID_PATTERN.test(tuple[0])
          || PUBLIC_MODEL_CATALOG_EXCLUDED_IDS.has(tuple[0]))) return null;
      // One tuple per model per day, known or not.
      if (seen.has(tuple[0])) return null;
      seen.add(tuple[0]);
      if (!known) {
        unrecognizedModelTuples += 1;
        unrecognizedModelIds.add(tuple[0]);
        continue;
      }
      models.push([tuple[0], tuple[1], tuple[2]]);
    }
    const combined = hasCombined ? publicAllowanceSummary(row.combined) : null;
    if (hasCombined && combined === null) return null;
    days.push({ day: row.day, ...(hasCombined ? { combined } : {}), byPlanType, models });
  }
  // A stored copy's projection never keeps a skipped tuple, so a copy that
  // both carries a count and still holds one contradicts itself: refuse it.
  if (carried !== null && unrecognizedModelTuples > 0) return null;
  return {
    generatedAt: value.generatedAt, hasCombined, modelConfig, days,
    ...(declared !== null ? { basis, normalization, planIds, modelBasis } : {}),
    // Counts only. An unrecognized id is dropped before it reaches this value.
    unrecognizedModelTuples: unrecognizedModelTuples + (carried?.tuples ?? 0),
    unrecognizedModelCount: unrecognizedModelIds.size + (carried?.models ?? 0),
    modelMetadata,
  };
}

function normalizedDailyAllowance(candidate) {
  if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) {
    return null;
  }
  const legacy = candidate.basis === COMMUNITY_ALLOWANCE_BASIS
    && candidate.normalization === COMMUNITY_ALLOWANCE_NORMALIZATION;
  // A declared four-plan basis is accepted only with its own normalization,
  // and the pair is carried so the day is never read under another basis.
  const declared = [...DECLARED_BREAKDOWN_CONTRACTS.values()].some(contract =>
    candidate.basis === contract.basis && candidate.normalization === contract.normalization);
  if ((!legacy && !declared)
      || candidate.referencePlanType !== COMMUNITY_ALLOWANCE_REFERENCE_PLAN_TYPE) {
    return null;
  }
  const declaredBasis = declared ? { basis: candidate.basis, normalization: candidate.normalization } : {};
  const fitCount = finite(candidate.fitCount, null);
  const participantCount = finite(candidate.participantCount, null);
  if (!Number.isSafeInteger(fitCount)
      || fitCount < 0
      || !Number.isSafeInteger(participantCount)
      || participantCount < 0
      || (fitCount === 0) !== (participantCount === 0)) {
    return null;
  }
  if (fitCount === 0) {
    if (candidate.centralUsd !== null || candidate.band80Usd !== null) {
      return null;
    }
    return { ...declaredBasis, fitCount: 0, participantCount: 0, centralUsd: null, band80Usd: null };
  }
  const centralUsd = finite(candidate.centralUsd, null);
  if (centralUsd === null || centralUsd <= 0) return null;
  let band80Usd = null;
  if (candidate.band80Usd !== null && candidate.band80Usd !== undefined) {
    const raw = candidate.band80Usd;
    if (typeof raw !== "object" || Array.isArray(raw)) return null;
    const lowerUsd = finite(raw.lowerUsd, null);
    const upperUsd = finite(raw.upperUsd, null);
    if (lowerUsd === null
        || upperUsd === null
        || lowerUsd <= 0
        || upperUsd < lowerUsd) {
      return null;
    }
    band80Usd = { lowerUsd, upperUsd };
  }
  return { ...declaredBasis, fitCount, participantCount, centralUsd, band80Usd };
}

function normalizedDailyTotals(candidate) {
  if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) {
    return null;
  }
  const totals = {};
  for (const field of COMMUNITY_DAILY_TOTAL_FIELDS) {
    const value = finite(candidate[field], null);
    if (value === null || !Number.isSafeInteger(value) || value < 0) {
      return null;
    }
    totals[field] = value;
  }
  return totals;
}

export const COMMUNITY_DAILY_SPEND_BASIS = "reported_usage_event_time_api_price_equivalent_v1";

function normalizedDailySpend(candidate, usageEvents) {
  if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)
      || candidate.basis !== COMMUNITY_DAILY_SPEND_BASIS || candidate.currency !== "USD"
      || typeof candidate.pricingMethodVersion !== "string"
      || !/^server-api-price-equivalent-v\d+\.\d+$/u.test(candidate.pricingMethodVersion)
      || typeof candidate.registrySha256 !== "string" || !/^[a-f0-9]{64}$/u.test(candidate.registrySha256)) return null;
  const unprocessed = candidate.unprocessedUsageEvents ?? 0;
  const counts = [candidate.usageEvents, candidate.fullyPricedUsageEvents,
    candidate.partiallyPricedUsageEvents, candidate.unpricedUsageEvents, unprocessed];
  if (!counts.every(value => Number.isSafeInteger(value) && value >= 0)) return null;
  const [events, full, partial, unpriced] = counts;
  if (events !== usageEvents || full + partial + unpriced + unprocessed !== events) return null;
  const resourceLimited = unprocessed > 0;
  if (resourceLimited && (unprocessed !== events || candidate.unavailableReason !== "processing_capacity_exceeded"
      || typeof candidate.processingPolicyVersion !== "string"
      || !/^daily-spend-capacity-[1-9]\d{0,5}-chunks-[1-9]\d{0,8}-events$/u.test(candidate.processingPolicyVersion))) return null;
  if (!resourceLimited && (candidate.unavailableReason !== undefined || candidate.processingPolicyVersion !== undefined)) return null;
  const known = events === 0 || full + partial > 0;
  const coverage = !known ? "unavailable" : full === events ? "complete" : "partial";
  if (candidate.coverage !== coverage || (known
    ? typeof candidate.knownCostUsd !== "number" || !Number.isFinite(candidate.knownCostUsd)
      || candidate.knownCostUsd < 0 || (events === 0 && candidate.knownCostUsd !== 0)
    : candidate.knownCostUsd !== null)) return null;
  // Fresh allowlist: neither unknown fields nor private diagnostics reach UI.
  return {
    basis: COMMUNITY_DAILY_SPEND_BASIS, currency: "USD", knownCostUsd: candidate.knownCostUsd, coverage,
    usageEvents: events, fullyPricedUsageEvents: full, partiallyPricedUsageEvents: partial, unpricedUsageEvents: unpriced,
    pricingMethodVersion: candidate.pricingMethodVersion, registrySha256: candidate.registrySha256,
    ...(resourceLimited ? { unprocessedUsageEvents: unprocessed, unavailableReason: "processing_capacity_exceeded",
      processingPolicyVersion: candidate.processingPolicyVersion } : {}),
  };
}

// The community cache-retention lane. It is additive and optional: the key is
// absent until the lane publishes, so an older cached response must stay
// renderable rather than degrade the whole series.
export const COMMUNITY_CACHE_RETENTION_SCHEMA_VERSION = "community-cache-retention-v1.0";
const COMMUNITY_CACHE_RETENTION_METRIC = "cache_retention_by_pause";
const COMMUNITY_CACHE_RETENTION_MEASURES = "consecutive_requests";
// The gap basis is a load-bearing claim, not a label. The browser's caveat —
// that a response-end-to-response-end gap overstates the real idle pause by
// the later request's own duration — is only true for this basis, so any
// other basis must reject rather than inherit the sentence.
const COMMUNITY_CACHE_RETENTION_GAP_BASIS = "response_end_to_response_end";
const COMMUNITY_CACHE_RETENTION_METHOD_PATTERN = /^cache-retention-v[1-9]\d{0,2}$/u;

/**
 * Exactly ten ordered bands, always all ten, even with no evidence. Each
 * band's `endMs` is the next band's `startMs`. The final band is CLOSED, not
 * open-ended: the lane's lookback is seven days, so a gap longer than that is
 * not measured at all rather than counted here.
 */
export const COMMUNITY_CACHE_RETENTION_BANDS = Object.freeze([
  Object.freeze({ band: "under_one_minute", startMs: 0, endMs: 60_000 }),
  Object.freeze({ band: "one_to_two_minutes", startMs: 60_000, endMs: 120_000 }),
  Object.freeze({ band: "two_to_five_minutes", startMs: 120_000, endMs: 300_000 }),
  Object.freeze({ band: "five_to_ten_minutes", startMs: 300_000, endMs: 600_000 }),
  Object.freeze({ band: "ten_to_thirty_minutes", startMs: 600_000, endMs: 1_800_000 }),
  Object.freeze({ band: "thirty_minutes_to_one_hour", startMs: 1_800_000, endMs: 3_600_000 }),
  Object.freeze({ band: "one_to_two_hours", startMs: 3_600_000, endMs: 7_200_000 }),
  Object.freeze({ band: "two_to_six_hours", startMs: 7_200_000, endMs: 21_600_000 }),
  Object.freeze({ band: "six_to_twenty_four_hours", startMs: 21_600_000, endMs: 86_400_000 }),
  // 24 hours to SEVEN DAYS, not "24 hours and up". The worker's
  // `MAXIMUM_GAP_MS` is `lookbackDays * 86_400_000`, and a longer gap falls
  // outside the lens entirely.
  Object.freeze({ band: "over_twenty_four_hours", startMs: 86_400_000, endMs: 604_800_000 }),
]);

// Counters for evidence the lane deliberately did not measure. They qualify
// every rate above them, so they are carried, never dropped.
const COMMUNITY_CACHE_RETENTION_EXCLUSION_FIELDS = Object.freeze([
  "excludedInsufficientEvidence",
  "excludedContextContracted",
  "unorderedTies",
]);

const COMMUNITY_CACHE_RETENTION_RATE_FIELDS = Object.freeze([
  "reusedMoreThanHalfRate",
  "matchedOrExceededRate",
]);

function normalizedCacheRetentionBand(candidate, expected) {
  if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) {
    return null;
  }
  // Every boundary is exact, the last one included. Accepting a null there
  // would admit a payload claiming an unbounded band, which the lane cannot
  // produce and which would overstate what the curve covers.
  if (candidate.band !== expected.band
      || candidate.startMs !== expected.startMs
      || candidate.endMs !== expected.endMs) {
    return null;
  }
  const counts = [
    candidate.adjacencies,
    candidate.sessions,
    candidate.contributors,
    ...COMMUNITY_CACHE_RETENTION_EXCLUSION_FIELDS.map((field) => candidate[field]),
  ];
  if (!counts.every((value) => Number.isSafeInteger(value) && value >= 0)) {
    return null;
  }
  const [adjacencies, sessions, contributors] = counts;
  // An empty band is published with explicit nulls: "no gap was measured" and
  // "the cache was not reused" are different claims. Where gaps were measured,
  // they came from at least one session, and distinct participants cannot
  // outnumber the sessions they fed.
  if (adjacencies === 0
    ? sessions !== 0 || contributors !== 0
    : sessions < 1 || contributors < 1 || contributors > sessions) {
    return null;
  }
  const rates = {};
  for (const field of COMMUNITY_CACHE_RETENTION_RATE_FIELDS) {
    const value = candidate[field];
    if (adjacencies === 0) {
      if (value !== null) return null;
      rates[field] = null;
      continue;
    }
    if (typeof value !== "number"
        || !Number.isFinite(value)
        || value < 0
        || value > 1) {
      return null;
    }
    rates[field] = value;
  }
  // The largest single share of a band cannot exist without a contributor and
  // cannot be zero, but the lane may decline to publish it at all.
  const topContributorShare = candidate.topContributorShare;
  if (topContributorShare !== null
      && (contributors === 0
        || typeof topContributorShare !== "number"
        || !Number.isFinite(topContributorShare)
        || topContributorShare <= 0
        || topContributorShare > 1)) {
    return null;
  }
  return {
    band: expected.band,
    startMs: expected.startMs,
    endMs: expected.endMs,
    adjacencies,
    sessions,
    contributors,
    ...rates,
    topContributorShare,
    ...Object.fromEntries(COMMUNITY_CACHE_RETENTION_EXCLUSION_FIELDS
      .map((field) => [field, candidate[field]])),
  };
}

/**
 * Normalizes the optional cache-retention block into a closed, render-safe
 * shape. Unknown fields never reach the UI, and a block that disagrees with
 * the published contract in any way is refused whole: a partially trusted
 * retention claim is worse than none.
 */
function normalizedCacheRetention(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  if (value.schemaVersion !== COMMUNITY_CACHE_RETENTION_SCHEMA_VERSION
      || value.metric !== COMMUNITY_CACHE_RETENTION_METRIC
      || value.measures !== COMMUNITY_CACHE_RETENTION_MEASURES
      || value.gapBasis !== COMMUNITY_CACHE_RETENTION_GAP_BASIS
      || typeof value.methodVersion !== "string"
      || !COMMUNITY_CACHE_RETENTION_METHOD_PATTERN.test(value.methodVersion)
      || !Array.isArray(value.bands)
      || value.bands.length !== COMMUNITY_CACHE_RETENTION_BANDS.length) {
    return null;
  }
  const bands = [];
  for (const [index, expected] of COMMUNITY_CACHE_RETENTION_BANDS.entries()) {
    const band = normalizedCacheRetentionBand(value.bands[index], expected);
    if (band === null) return null;
    bands.push(band);
  }
  return {
    schemaVersion: COMMUNITY_CACHE_RETENTION_SCHEMA_VERSION,
    metric: COMMUNITY_CACHE_RETENTION_METRIC,
    methodVersion: value.methodVersion,
    measures: COMMUNITY_CACHE_RETENTION_MEASURES,
    gapBasis: COMMUNITY_CACHE_RETENTION_GAP_BASIS,
    bands,
  };
}

function normalizedDailyDay(candidate) {
  if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) {
    return null;
  }
  const day = dayString(candidate.day);
  const revision = finite(candidate.revision, null);
  const releasedAt = text(candidate.releasedAt, "");
  const payload = candidate.payload;
  if (day === null
      || !Number.isSafeInteger(revision)
      || revision < 1
      || releasedAt === ""
      || !payload
      || typeof payload !== "object"
      || Array.isArray(payload)) {
    return null;
  }
  // The per-day payload is the immutable published revision. The read wrapper
  // repeats day/revision; a disagreement means the response cannot be trusted.
  if (payload.schemaVersion !== COMMUNITY_DAILY_AGGREGATE_SCHEMA_VERSION
      || payload.policyVersion !== COMMUNITY_DAILY_POLICY_VERSION
      || payload.immutableRevision !== true
      || payload.recomputesOnLateData !== true
      || payload.day !== day
      || payload.revision !== revision) {
    return null;
  }
  const totals = normalizedDailyTotals(payload.totals);
  if (totals === null) return null;
  return {
    day,
    revision,
    releasedAt,
    totals,
    allowance: normalizedDailyAllowance(payload.allowance),
    apiEquivalentSpend: normalizedDailySpend(payload.apiEquivalentSpend, totals.usageEvents),
  };
}

/** Reviewed historical corrections are disclosed only for days in this response. */
function normalizedCatalogDisclosures(value, from, to, days) {
  if (!Array.isArray(value) || value.length > days.length) return null;
  const allowed = new Set(days.map(day => day.day));
  const seen = new Set();
  const result = [];
  for (const item of value) {
    if (!exactObject(item, ["day", "manifestVersion", "reportSha256", "kind", "recordedAt"])
        || !publicDay(item.day) || item.day < from || item.day > to || !allowed.has(item.day) || seen.has(item.day)
        || !Number.isSafeInteger(item.manifestVersion) || item.manifestVersion < 1 || item.manifestVersion > 2147483647
        || typeof item.reportSha256 !== "string" || !/^[0-9a-f]{64}$/u.test(item.reportSha256)
        || item.kind !== "historical_catalog_correction" || typeof item.recordedAt !== "string"
        || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/u.test(item.recordedAt)
        || !Number.isFinite(Date.parse(item.recordedAt))
        || new Date(item.recordedAt).toISOString() !== item.recordedAt) return null;
    seen.add(item.day);
    result.push({ day: item.day, manifestVersion: item.manifestVersion, reportSha256: item.reportSha256,
      kind: item.kind, recordedAt: new Date(item.recordedAt).toISOString() });
  }
  return result;
}

// This descriptor is supplied by the same origin that publishes the daily
// estimates. An absent descriptor denotes an older response. A malformed one
// remains explicitly rejected so the view cannot fall back to a stale claim.
function normalizedCatalogPricing(value) {
  if (!exactObject(value, ["manifestVersion", "manifestDigest", "publishedAt", "catalogVersion", "registrySha256", "pricingMethodVersion"])
      || !Number.isSafeInteger(value.manifestVersion) || value.manifestVersion < 2 || value.manifestVersion > 2147483647
      || typeof value.manifestDigest !== "string" || !/^[a-f0-9]{64}$/u.test(value.manifestDigest)
      || typeof value.publishedAt !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/u.test(value.publishedAt)
      || !publicDay(value.publishedAt.slice(0, 10)) || !Number.isFinite(Date.parse(value.publishedAt))
      || new Date(value.publishedAt).toISOString() !== value.publishedAt.replace(/(T\d\d:\d\d:\d\d)Z$/u, "$1.000Z")
      || typeof value.catalogVersion !== "string" || !/^[A-Za-z0-9._:-]{1,128}$/u.test(value.catalogVersion)
      || typeof value.registrySha256 !== "string" || !/^[a-f0-9]{64}$/u.test(value.registrySha256)
      || typeof value.pricingMethodVersion !== "string"
      || !/^server-api-price-equivalent-v\d+\.\d+$/u.test(value.pricingMethodVersion)) return null;
  return { manifestVersion: value.manifestVersion, manifestDigest: value.manifestDigest, publishedAt: value.publishedAt,
    catalogVersion: value.catalogVersion,
    registrySha256: value.registrySha256, pricingMethodVersion: value.pricingMethodVersion };
}

function normalizedCompiledCatalogPricing(value) {
  if (!exactObject(value, ["registrySha256", "pricingMethodVersion"])
      || typeof value.registrySha256 !== "string" || !/^[a-f0-9]{64}$/u.test(value.registrySha256)
      || typeof value.pricingMethodVersion !== "string"
      || !/^server-api-price-equivalent-v\d+\.\d+$/u.test(value.pricingMethodVersion)) return null;
  return { registrySha256: value.registrySha256, pricingMethodVersion: value.pricingMethodVersion };
}

function normalizedPublishedCatalogPricing(value, days, active) {
  // Up to eight earlier signatures plus the built-in pricing table. The
  // latter never supplies a document digest or publication timestamp.
  if (!Array.isArray(value) || value.length > 9) return null;
  const byDay = new Map(days.map(day => [day.day, day.apiEquivalentSpend]));
  const seen = new Set();
  const versions = new Set();
  const result = [];
  let signed = 0;
  for (const group of value) {
    if (!Array.isArray(group?.days) || group.days.length < 1 || group.days.length > days.length
        || versions.has(group.manifestVersion)) return null;
    const { days: groupDays, ...fields } = group;
    let descriptor;
    if (fields.manifestVersion === 1) {
      const { manifestVersion, ...identity } = fields;
      const compiled = normalizedCompiledCatalogPricing(identity);
      if (!compiled || !active || active.manifestVersion < 2) return null;
      descriptor = { manifestVersion, ...compiled };
    } else {
      descriptor = normalizedCatalogPricing(fields);
      if (descriptor === null || ++signed > 8) return null;
    }
    if (active?.manifestVersion === descriptor.manifestVersion) return null;
    versions.add(group.manifestVersion);
    for (const day of groupDays) {
      const spend = byDay.get(day);
      if (seen.has(day) || !spend || spend.registrySha256 !== descriptor.registrySha256
          || spend.pricingMethodVersion !== descriptor.pricingMethodVersion) return null;
      seen.add(day);
    }
    result.push({ ...descriptor, days: [...groupDays] });
  }
  return result;
}

/**
 * Normalizes one /community/daily response into a closed, render-safe shape.
 * Anything the page would have to guess about — schema drift, invalid days,
 * out-of-order series — collapses to `unsupported_schema` rather than a
 * partially trusted render.
 */
export function normalizeCommunityDailySeries(payload, { nowMs = Date.now(), retained = false } = {}) {
  if (!payload) return { state: "service_unavailable", days: [] };
  const from = dayString(payload.from);
  const to = dayString(payload.to);
  if (payload.schemaVersion !== COMMUNITY_DAILY_READ_SCHEMA_VERSION
      || from === null
      || to === null
      || !["ready", "updating"].includes(payload.allowanceState)
      || (payload.allowanceReadState !== undefined
        && !["confirmed", "temporarily_unavailable"].includes(payload.allowanceReadState))
      || !Array.isArray(payload.days)
      || payload.days.length > COMMUNITY_DAILY_WINDOW_DAYS) {
    return { state: "unsupported_schema", days: [] };
  }
  const days = [];
  for (const candidate of payload.days) {
    const normalized = normalizedDailyDay(candidate);
    if (normalized === null
        || normalized.day < from
        || normalized.day > to
        || (days.length > 0 && normalized.day <= days[days.length - 1].day)) {
      return { state: "unsupported_schema", days: [] };
    }
    days.push(normalized);
  }
  // An invalid correction record cannot become an apparently uncorrected
  // series in either the live view or a subsequent cached read.
  const catalogDisclosures = Object.hasOwn(payload, "catalogDisclosures")
    ? normalizedCatalogDisclosures(payload.catalogDisclosures, from, to, days) : [];
  if (catalogDisclosures === null
      || (Object.hasOwn(payload, "catalogPricing") && Object.hasOwn(payload, "compiledCatalogPricing"))) {
    return { state: "unsupported_schema", days: [] };
  }
  const activePricing = normalizedCatalogPricing(payload.catalogPricing);
  return {
    state: days.length === 0 ? "none_published" : "published",
    from,
    to,
    allowanceState: payload.allowanceState,
    breakdowns: payload.allowanceState === "ready"
      ? normalizePublicAllowanceBreakdowns(payload.allowanceBreakdowns, days.map(day => day.day), nowMs, { retained }) : null,
    // Community-wide, not per-day: the lane measures gaps between consecutive
    // requests across the whole published window.
    cacheRetention: normalizedCacheRetention(payload.cacheRetention),
    catalogDisclosures,
    ...(Object.hasOwn(payload, "catalogPricing") ? { catalogPricing: activePricing } : {}),
    ...(Object.hasOwn(payload, "compiledCatalogPricing")
      ? { compiledCatalogPricing: normalizedCompiledCatalogPricing(payload.compiledCatalogPricing) } : {}),
    ...(Object.hasOwn(payload, "publishedCatalogPricing")
      ? { publishedCatalogPricing: normalizedPublishedCatalogPricing(payload.publishedCatalogPricing, days, activePricing) } : {}),
    days,
  };
}

// Everything this reader must still agree with before a payload retained by
// an earlier visit may be rendered under today's meanings. Every published
// contract version and method claim the daily series depends on is folded in,
// so widening any one of them refuses the previous deploy's cache instead of
// reinterpreting it.
export const COMMUNITY_DAILY_CACHE_SCHEMA_IDENTITY = [
  COMMUNITY_DAILY_READ_SCHEMA_VERSION,
  COMMUNITY_DAILY_AGGREGATE_SCHEMA_VERSION,
  COMMUNITY_DAILY_POLICY_VERSION,
  COMMUNITY_ALLOWANCE_BASIS,
  COMMUNITY_ALLOWANCE_NORMALIZATION,
  COMMUNITY_ALLOWANCE_PRO10_BASIS,
  COMMUNITY_ALLOWANCE_PRO10_NORMALIZATION,
  COMMUNITY_ALLOWANCE_PRO20_PROMAX_BASIS,
  COMMUNITY_ALLOWANCE_PRO20_PROMAX_NORMALIZATION,
  COMMUNITY_DAILY_SPEND_BASIS,
  "catalog-pricing-and-corrections-v2",
  ...COMMUNITY_ALLOWANCE_BREAKDOWN_SCHEMA_VERSIONS,
].join("|");

function cachedAllowanceBlock(allowance) {
  if (allowance === null) return null;
  return {
    basis: allowance.basis ?? COMMUNITY_ALLOWANCE_BASIS,
    referencePlanType: COMMUNITY_ALLOWANCE_REFERENCE_PLAN_TYPE,
    normalization: allowance.normalization ?? COMMUNITY_ALLOWANCE_NORMALIZATION,
    fitCount: allowance.fitCount,
    participantCount: allowance.participantCount,
    centralUsd: allowance.centralUsd,
    band80Usd: allowance.band80Usd === null
      ? null
      : { lowerUsd: allowance.band80Usd.lowerUsd, upperUsd: allowance.band80Usd.upperUsd },
  };
}

function cachedBreakdowns(breakdowns) {
  // A declared contract (v1.4 Pro 10x, v1.5 Pro 20x with Pro Max) is rebuilt
  // under its own version, even when its metadata was rejected. Historical
  // Pro 20x copies keep the prior projection: applied metadata uses v1.3;
  // rejected metadata uses v1.1 with omitted tuples counted.
  const [declaredVersion, declared] = [...DECLARED_BREAKDOWN_CONTRACTS]
    .find(([, contract]) => contract.normalization === breakdowns.normalization) ?? [null, null];
  return {
    schemaVersion: declaredVersion ?? (breakdowns.modelMetadata === "applied"
      ? COMMUNITY_ALLOWANCE_BREAKDOWN_MODEL_METADATA_VERSION
      : breakdowns.hasCombined
        ? COMMUNITY_ALLOWANCE_BREAKDOWN_COMBINED_VERSION
        : COMMUNITY_ALLOWANCE_BREAKDOWN_SCHEMA_VERSIONS[0]),
    basis: declared?.basis ?? COMMUNITY_ALLOWANCE_BASIS,
    referencePlanType: COMMUNITY_ALLOWANCE_REFERENCE_PLAN_TYPE,
    normalization: declared?.normalization ?? COMMUNITY_ALLOWANCE_NORMALIZATION,
    modelBasis: declared?.modelBasis ?? COMMUNITY_ALLOWANCE_MODEL_BASIS,
    modelGate: COMMUNITY_ALLOWANCE_MODEL_GATE,
    generatedAt: breakdowns.generatedAt,
    // This build's reviewed catalog is not published data, so it is never
    // stored: the reader supplies it again on the way back out. A published
    // metadata block IS data the stored tuples depend on (a model only it
    // names would otherwise be dropped on the way back in), so exactly the
    // entries it supplied are rebuilt, in the closed wire shape.
    // v1.4/v1.5 cannot be relabelled as the Pro 20x v1.1 cache shape. A rejected
    // metadata block remains explicitly rejected under its original contract.
    ...(declared !== null && breakdowns.modelMetadata !== "applied" ? { modelConfig: null } : {}),
    ...(breakdowns.modelMetadata === "applied" ? {
      modelConfig: breakdowns.modelConfig.filter(model => model.order !== undefined)
        .map(model => ({ id: model.modelId, label: model.label, family: model.family, order: model.order })),
    } : {}),
    // Tuples this page could not name are left out above, and the gap is not:
    // two content-free integers keep a cached render saying what the live one
    // said. Absent when nothing was left out.
    ...(breakdowns.unrecognizedModelTuples > 0 ? {
      retainedUnrecognizedModels: {
        tuples: breakdowns.unrecognizedModelTuples, models: breakdowns.unrecognizedModelCount,
      },
    } : {}),
    days: breakdowns.days.map(row => ({
      day: row.day,
      ...(breakdowns.hasCombined ? { combined: row.combined } : {}),
      byPlanType: row.byPlanType,
      models: row.models,
    })),
  };
}

function cachedDay(day) {
  return {
    day: day.day,
    revision: day.revision,
    releasedAt: day.releasedAt,
    payload: {
      schemaVersion: COMMUNITY_DAILY_AGGREGATE_SCHEMA_VERSION,
      policyVersion: COMMUNITY_DAILY_POLICY_VERSION,
      immutableRevision: true,
      recomputesOnLateData: true,
      day: day.day,
      revision: day.revision,
      totals: day.totals,
      allowance: cachedAllowanceBlock(day.allowance),
      ...(day.apiEquivalentSpend === null
        ? {}
        : { apiEquivalentSpend: day.apiEquivalentSpend }),
    },
  };
}

/**
 * The storable form of one /community/daily response: the wire shape rebuilt
 * from the normalized value and from this module's own contract constants,
 * and nothing else.
 *
 * Rebuilding rather than copying is the point. The normalizer's output is a
 * closed shape, so no unknown upstream field, private diagnostic or
 * unvalidated block can reach storage by construction — only figures this
 * page would have rendered. A block the normalizer declined, such as an
 * allowance breakdown that failed its checks, is absent here exactly as it
 * was absent from the render; it is never repaired or filled in.
 *
 * The result re-normalizes (as retained) to the same series the original did,
 * which is what makes a cached render identical to the live one rather than a
 * second, looser interpretation. That includes the gap: tuples for models this
 * page could not name are never stored, but how many were left out is, as two
 * integers, so a cached render states the same omission a live one does. Re-normalizing later only ever gets stricter: the
 * breakdown checks that depend on the current day move against acceptance,
 * never towards it, so time cannot promote a refused payload.
 *
 * Returns null for anything this reader could not honestly interpret, which
 * the cache treats as a refusal to store.
 */
export function projectCommunityDailyPayloadForCache(payload, { nowMs = Date.now() } = {}) {
  const series = normalizeCommunityDailySeries(payload, { nowMs });
  if (series.state !== "published" && series.state !== "none_published") return null;
  // Validated by the normalizer above, but not carried on its result, and the
  // public site reads it to keep an activity-only answer from being mistaken
  // for a withdrawn allowance.
  const readState = payload?.allowanceReadState;
  return {
    schemaVersion: COMMUNITY_DAILY_READ_SCHEMA_VERSION,
    from: series.from,
    to: series.to,
    allowanceState: series.allowanceState,
    ...(readState === "confirmed" || readState === "temporarily_unavailable"
      ? { allowanceReadState: readState }
      : {}),
    ...(series.breakdowns === null
      ? {}
      : { allowanceBreakdowns: cachedBreakdowns(series.breakdowns) }),
    ...(series.catalogDisclosures.length === 0 ? {} : { catalogDisclosures: series.catalogDisclosures }),
    ...(Object.hasOwn(series, "catalogPricing") ? { catalogPricing: series.catalogPricing } : {}),
    ...(Object.hasOwn(series, "compiledCatalogPricing") ? { compiledCatalogPricing: series.compiledCatalogPricing } : {}),
    ...(Object.hasOwn(series, "publishedCatalogPricing") ? { publishedCatalogPricing: series.publishedCatalogPricing } : {}),
    days: series.days.map(cachedDay),
  };
}

// ---------------------------------------------------------------------------
// Community model performance (community-model-performance-v1).
//
// One slot per request: a period (1, 7, 30 or all days) and a speed mode. The
// browser mirrors the telemetry contract's parseCommunityModelPerformance
// rather than importing it, because the public site must not load the
// app-only telemetry mirror. The parity test on the client line holds the two
// to the same accept/reject answer; this site line has no community contract,
// so community-site.test.mjs carries verbatim JSON copies of those fixtures
// and their expected answers. The single deliberate difference is
// catalog naming: a model this page cannot name (another provider, or an id
// the public catalog does not carry yet) is validated like any other, then
// dropped and counted in `omittedModels` instead of refusing the whole slot.
// The reader also requires the body to describe the slot it asked for.
export const COMMUNITY_MODEL_PERFORMANCE_SCHEMA_VERSION = "community-model-performance-v1";
export const COMMUNITY_MODEL_PERFORMANCE_V2_SCHEMA_VERSION = "community-model-performance-v2";
const COMMUNITY_MODEL_PERFORMANCE_METHOD_VERSION = "performance-histogram-pool-type7-bounds-v1";
const COMMUNITY_MODEL_PERFORMANCE_POPULATION = "reported_samples";
export const COMMUNITY_MODEL_PERFORMANCE_PERIODS = Object.freeze(["1", "7", "30", "all"]);
export const COMMUNITY_MODEL_PERFORMANCE_SPEED_MODES = Object.freeze(["standard", "fast", "ultrafast"]);
const COMMUNITY_MODEL_PERFORMANCE_INTERVALS = Object.freeze(["day", "week"]);
const COMMUNITY_MODEL_PERFORMANCE_PERCENTILES = Object.freeze(["p10", "p25", "median", "p75", "p90"]);
const COMMUNITY_MODEL_PERFORMANCE_MAX_MODELS = 64;
const COMMUNITY_MODEL_PERFORMANCE_MAX_POINTS = 600;
const COMMUNITY_MODEL_PERFORMANCE_MAX_BYTES = 16 * 1024 * 1024;
const COMMUNITY_MODEL_PERFORMANCE_MAX_DEPTH = 8;
// The only provider the public page names. Other reviewed providers are valid
// on the wire and are counted as omitted.
const COMMUNITY_MODEL_PERFORMANCE_PROVIDER = "openai_codex";
const COMMUNITY_MODEL_PERFORMANCE_UNPUBLISHED = "COMMUNITY_MODEL_PERFORMANCE_UNPUBLISHED";
// The origin and the edge both answer a route they do not know with this code,
// so a deploy in either order reads as "nothing published", not an outage.
const UNKNOWN_ROUTE_CODE = "NOT_FOUND";
const COMMUNITY_MODEL_PERFORMANCE_KEYS = Object.freeze([
  "schemaVersion", "methodVersion", "population", "approximate", "revision",
  "generatedAt", "period", "interval", "start", "end", "speedMode",
  "excludedUnknownTurns", "contributors", "devices", "reports", "models",
]);
const COMMUNITY_MODEL_PERFORMANCE_MODEL_KEYS = Object.freeze([
  "provider", "modelId", "turns", "speedTurns", "ttftTurns", "timedResponses",
  "toolFreeTurns", "contributors", "devices", "speed", "ttft",
]);
const COMMUNITY_MODEL_PERFORMANCE_SERIES_KEYS = Object.freeze(["unit", "points"]);
const COMMUNITY_MODEL_PERFORMANCE_POINT_KEYS = Object.freeze([
  "day", "n", "unresolved", ...COMMUNITY_MODEL_PERFORMANCE_PERCENTILES,
]);
const COMMUNITY_MODEL_PERFORMANCE_QUANTILE_KEYS = Object.freeze(["estimate", "lower", "upper"]);
const COMMUNITY_MODEL_PERFORMANCE_SERIES = Object.freeze([
  Object.freeze({ metric: "speed", unit: "tokens_per_second" }),
  Object.freeze({ metric: "ttft", unit: "milliseconds" }),
]);
const COMMUNITY_MODEL_PERFORMANCE_TOKEN_PATTERN = /^[A-Za-z0-9._:-]{1,64}$/u;
// The contract's privacy canary, applied to every string before validation.
const COMMUNITY_MODEL_PERFORMANCE_IDENTITY_CANARY =
  /(?:openai-)?account:v1:[a-f0-9]{64}|participant:[0-9a-f-]{36}|um_session_|sessionScopeId|accountScopeId|providerAccountId|centralParticipantId/iu;
const COMMUNITY_MODEL_PERFORMANCE_LOCAL_CANARY =
  /(?:\/Users\/|\/home\/|[A-Z]:\\|file:\/\/|https?:\/\/|@[A-Za-z0-9.-]+\.[A-Za-z]{2,})/u;
const PUBLIC_PERFORMANCE_MODEL_LABELS = new Map(REVIEWED_MODEL_CATALOG
  .filter(model => model.provider === COMMUNITY_MODEL_PERFORMANCE_PROVIDER
    && typeof model.label === "string" && model.label.length > 0)
  .map(model => [model.id, model.label]));

function refusePerformance() {
  throw new Error("community_model_performance_invalid");
}

function plainRecord(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function closedRecord(value, keys) {
  if (!plainRecord(value)) return false;
  const actual = Object.keys(value);
  return actual.length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

/**
 * Bounds and privacy walk over the untrusted value: JSON values only, ordinary
 * enumerable data fields, depth and array limits, the serialized byte limit,
 * and the contract's identity and local-content canaries.
 */
function assertPerformancePayloadBounds(payload) {
  const stack = [{ value: payload, depth: 0 }];
  const visited = new WeakSet();
  while (stack.length > 0) {
    const { value, depth } = stack.pop();
    if (depth > COMMUNITY_MODEL_PERFORMANCE_MAX_DEPTH) refusePerformance();
    if (value === null || typeof value === "boolean") continue;
    if (typeof value === "string") {
      if (COMMUNITY_MODEL_PERFORMANCE_IDENTITY_CANARY.test(value)
          || COMMUNITY_MODEL_PERFORMANCE_LOCAL_CANARY.test(value)) refusePerformance();
      continue;
    }
    if (typeof value === "number") {
      if (!Number.isFinite(value)) refusePerformance();
      continue;
    }
    if (typeof value !== "object" || visited.has(value)) refusePerformance();
    visited.add(value);
    const isArray = Array.isArray(value);
    if (!isArray && !plainRecord(value)) refusePerformance();
    if (isArray && value.length > COMMUNITY_MODEL_PERFORMANCE_MAX_POINTS) refusePerformance();
    const descriptors = Object.getOwnPropertyDescriptors(value);
    let elements = 0;
    for (const key of Reflect.ownKeys(descriptors)) {
      if (isArray && key === "length") continue;
      const descriptor = descriptors[key];
      if (typeof key !== "string"
          || (isArray && (!/^(?:0|[1-9]\d*)$/u.test(key) || Number(key) >= value.length))
          || !Object.hasOwn(descriptor, "value")
          || descriptor.enumerable !== true) refusePerformance();
      elements += 1;
      stack.push({ value: descriptor.value, depth: depth + 1 });
    }
    if (isArray && elements !== value.length) refusePerformance();
  }
  const serialized = JSON.stringify(payload);
  if (typeof serialized !== "string"
      || new TextEncoder().encode(serialized).byteLength > COMMUNITY_MODEL_PERFORMANCE_MAX_BYTES) {
    refusePerformance();
  }
}

const performanceCount = (value, minimum = 0) => Number.isSafeInteger(value) && value >= minimum;
const performanceNumber = value => typeof value === "number" && Number.isFinite(value) && value >= 0;
const performanceToken = value => typeof value === "string"
  && COMMUNITY_MODEL_PERFORMANCE_TOKEN_PATTERN.test(value);
const performanceInstant = value => typeof value === "string" && value.length <= 32
  && Number.isFinite(Date.parse(value)) && new Date(Date.parse(value)).toISOString() === value;
const performanceDay = value => typeof value === "string" && DAY_PATTERN.test(value)
  && performanceInstant(`${value}T00:00:00.000Z`);
const performanceDayEpoch = day => Date.parse(`${day}T00:00:00.000Z`);

function normalizedPerformanceQuantile(value) {
  if (!closedRecord(value, COMMUNITY_MODEL_PERFORMANCE_QUANTILE_KEYS)
      || ![value.estimate, value.lower, value.upper].every(performanceNumber)
      || value.lower > value.estimate || value.estimate > value.upper) refusePerformance();
  return { estimate: value.estimate, lower: value.lower, upper: value.upper };
}

function normalizedPerformancePoint(value, metric) {
  if (!closedRecord(value, COMMUNITY_MODEL_PERFORMANCE_POINT_KEYS)
      || !performanceDay(value.day)
      || !performanceCount(value.n, 1)
      || !performanceCount(value.unresolved)
      || value.unresolved > value.n
      || (metric !== "speed" && value.unresolved !== 0)) refusePerformance();
  // The under-five rule: a sparse point keeps only its median.
  const banded = value.n >= 5;
  const point = { day: value.day, n: value.n, unresolved: value.unresolved };
  let previous = null;
  for (const name of COMMUNITY_MODEL_PERFORMANCE_PERCENTILES) {
    if (value[name] === null) {
      if (banded || name === "median") refusePerformance();
      point[name] = null;
      continue;
    }
    if (!banded && name !== "median") refusePerformance();
    const quantile = normalizedPerformanceQuantile(value[name]);
    // Bounds are monotone in the percentile, allowing only rounding error.
    if (previous !== null
        && (quantile.lower < previous.lower - 1e-9 * Math.max(1, previous.lower)
          || quantile.upper < previous.upper - 1e-9 * Math.max(1, previous.upper))) {
      refusePerformance();
    }
    previous = quantile;
    point[name] = quantile;
  }
  return point;
}

function normalizedPerformanceSeries(value, { metric, unit }, interval, startEpoch, endEpoch) {
  if (!closedRecord(value, COMMUNITY_MODEL_PERFORMANCE_SERIES_KEYS)
      || value.unit !== unit
      || !Array.isArray(value.points)
      || value.points.length > COMMUNITY_MODEL_PERFORMANCE_MAX_POINTS) refusePerformance();
  const points = [];
  let previousEpoch = -Infinity;
  let samples = 0;
  for (const candidate of value.points) {
    const point = normalizedPerformancePoint(candidate, metric);
    const epoch = performanceDayEpoch(point.day);
    // A week bin is named by its Monday and may begin before the window start.
    const binEnd = interval === "week" ? epoch + 6 * MILLISECONDS_PER_DAY : epoch;
    if (epoch <= previousEpoch || epoch > endEpoch || binEnd < startEpoch
        || (interval === "day" && epoch < startEpoch)
        || (interval === "week" && new Date(epoch).getUTCDay() !== 1)) refusePerformance();
    previousEpoch = epoch;
    samples += point.n;
    if (!Number.isSafeInteger(samples)) refusePerformance();
    points.push(point);
  }
  return { series: { unit, points }, samples };
}

function normalizedPerformanceModel(value, interval, startEpoch, endEpoch) {
  if (!closedRecord(value, COMMUNITY_MODEL_PERFORMANCE_MODEL_KEYS)
      || !performanceToken(value.provider) || !performanceToken(value.modelId)
      || ![value.turns, value.speedTurns, value.ttftTurns, value.timedResponses,
        value.toolFreeTurns].every(count => performanceCount(count))
      || !performanceCount(value.contributors, 1)
      || !performanceCount(value.devices, 1)
      || value.devices < value.contributors
      || value.turns < 1
      || value.speedTurns > value.turns || value.ttftTurns > value.turns
      || value.toolFreeTurns > value.speedTurns) refusePerformance();
  const [speed, ttft] = COMMUNITY_MODEL_PERFORMANCE_SERIES.map(shape => normalizedPerformanceSeries(
    value[shape.metric], shape, interval, startEpoch, endEpoch,
  ));
  if (speed.samples !== value.speedTurns || ttft.samples !== value.ttftTurns) refusePerformance();
  return {
    provider: value.provider,
    modelId: value.modelId,
    turns: value.turns,
    speedTurns: value.speedTurns,
    ttftTurns: value.ttftTurns,
    timedResponses: value.timedResponses,
    toolFreeTurns: value.toolFreeTurns,
    contributors: value.contributors,
    devices: value.devices,
    speed: speed.series,
    ttft: ttft.series,
  };
}

function normalizedPerformancePublication(value, period, speedMode, catalogLabels = null) {
  assertPerformancePayloadBounds(value);
  if (!closedRecord(value, COMMUNITY_MODEL_PERFORMANCE_KEYS)
      || value.schemaVersion !== COMMUNITY_MODEL_PERFORMANCE_SCHEMA_VERSION
      || value.methodVersion !== COMMUNITY_MODEL_PERFORMANCE_METHOD_VERSION
      || value.population !== COMMUNITY_MODEL_PERFORMANCE_POPULATION
      || value.approximate !== true
      || !performanceCount(value.revision, 1)
      || !performanceInstant(value.generatedAt)
      || !COMMUNITY_MODEL_PERFORMANCE_PERIODS.includes(value.period)
      || !COMMUNITY_MODEL_PERFORMANCE_INTERVALS.includes(value.interval)
      || (value.period !== "all" && value.interval !== "day")
      || !performanceDay(value.start) || !performanceDay(value.end)
      || value.start > value.end
      || !COMMUNITY_MODEL_PERFORMANCE_SPEED_MODES.includes(value.speedMode)
      || !performanceCount(value.excludedUnknownTurns)
      || ![value.contributors, value.devices, value.reports].every(count => performanceCount(count))
      || value.devices < value.contributors || value.reports < value.devices
      || !Array.isArray(value.models)
      || value.models.length > COMMUNITY_MODEL_PERFORMANCE_MAX_MODELS) refusePerformance();
  // A response for another slot is never rendered under the requested one.
  if (value.period !== period || value.speedMode !== speedMode) refusePerformance();
  const startEpoch = performanceDayEpoch(value.start);
  const endEpoch = performanceDayEpoch(value.end);
  if (value.period !== "all"
      && endEpoch - startEpoch !== (Number(value.period) - 1) * MILLISECONDS_PER_DAY) {
    refusePerformance();
  }
  const seen = new Set();
  const models = [];
  const omittedModels = { models: 0, turns: 0 };
  for (const candidate of value.models) {
    const model = normalizedPerformanceModel(candidate, value.interval, startEpoch, endEpoch);
    const key = `${model.provider}\u0000${model.modelId}`;
    if (seen.has(key) || model.contributors > value.contributors || model.devices > value.devices) {
      refusePerformance();
    }
    seen.add(key);
    const label = model.provider === COMMUNITY_MODEL_PERFORMANCE_PROVIDER
      ? (catalogLabels ?? PUBLIC_PERFORMANCE_MODEL_LABELS).get(model.modelId)
      : undefined;
    if (label === undefined) {
      // Version 2 is already filtered to the verified public roster.
      if (catalogLabels !== null) refusePerformance();
      omittedModels.models += 1;
      omittedModels.turns += model.turns;
      if (!Number.isSafeInteger(omittedModels.turns)) refusePerformance();
      continue;
    }
    models.push({ ...model, label });
  }
  return {
    state: "published",
    schemaVersion: COMMUNITY_MODEL_PERFORMANCE_SCHEMA_VERSION,
    methodVersion: COMMUNITY_MODEL_PERFORMANCE_METHOD_VERSION,
    population: COMMUNITY_MODEL_PERFORMANCE_POPULATION,
    approximate: true,
    revision: value.revision,
    generatedAt: value.generatedAt,
    period: value.period,
    interval: value.interval,
    start: value.start,
    end: value.end,
    speedMode: value.speedMode,
    excludedUnknownTurns: value.excludedUnknownTurns,
    contributors: value.contributors,
    devices: value.devices,
    reports: value.reports,
    models,
    omittedModels,
  };
}

/**
 * Normalizes one /community/model-performance answer into a closed,
 * render-safe shape for the requested slot.
 *
 * Pass the parsed body as `payload`, or the error the client threw as
 * `failure`. A 404 that says the slot is unpublished, or that the route is not
 * deployed yet, is `none_published`; any other failure, or no body, is
 * `service_unavailable`. A body that disagrees with the published contract in
 * any way is `unsupported_schema`, never a partially trusted render.
 */
export function normalizeCommunityModelPerformance(payload, { period, speedMode, failure } = {}) {
  const slot = { period, speedMode };
  const empty = state => ({ state, ...slot, models: [], omittedModels: null });
  if (!COMMUNITY_MODEL_PERFORMANCE_PERIODS.includes(period)
      || !COMMUNITY_MODEL_PERFORMANCE_SPEED_MODES.includes(speedMode)) {
    return { state: "unsupported_schema", period: null, speedMode: null, models: [], omittedModels: null };
  }
  if (failure !== undefined && failure !== null) {
    return failure.status === 404
      && (failure.code === COMMUNITY_MODEL_PERFORMANCE_UNPUBLISHED || failure.code === UNKNOWN_ROUTE_CODE)
      ? empty("none_published")
      : empty("service_unavailable");
  }
  if (payload === null || payload === undefined) return empty("service_unavailable");
  try {
    if (payload.schemaVersion === COMMUNITY_MODEL_PERFORMANCE_V2_SCHEMA_VERSION) {
      assertPerformancePayloadBounds(payload);
      if (!closedRecord(payload, ["schemaVersion", "performance", "catalog"])
          || !closedRecord(payload.catalog, ["manifestVersion", "manifestDigest", "modelConfig"])) refusePerformance();
      const { manifestVersion, manifestDigest, modelConfig } = payload.catalog;
      if (!Number.isSafeInteger(manifestVersion) || manifestVersion < 1 || manifestVersion > 2147483647
          || (manifestVersion === 1 ? manifestDigest !== null
            : typeof manifestDigest !== "string" || !/^[a-f0-9]{64}$/u.test(manifestDigest))) refusePerformance();
      const metadata = publicModelMetadata(modelConfig, true);
      if (metadata === null || metadata.size === 0
          || [...metadata].some(([id]) => !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/u.test(id))) refusePerformance();
      const orders = new Set([...metadata.values()].map(entry => entry.order));
      if (orders.size !== metadata.size || [...orders].some(order => order >= metadata.size)) refusePerformance();
      const labels = new Map([...metadata].map(([id, entry]) => [id, entry.label]));
      return normalizedPerformancePublication(payload.performance, period, speedMode, labels);
    }
    return normalizedPerformancePublication(payload, period, speedMode);
  } catch {
    return empty("unsupported_schema");
  }
}

async function readPublicJson(fetchImpl, path, signal) {
  const response = await fetchImpl(path, {
    headers: { Accept: "application/json" },
    cache: "no-cache",
    ...(signal === undefined ? {} : { signal }),
  });
  if (!response.ok) {
    const payload = await response.json().catch(() => null);
    const error = new Error(`Request failed (${response.status}).`);
    error.status = response.status;
    const code = payload?.error?.code;
    const requestId = payload?.error?.requestId;
    if (typeof code === "string" && SAFE_ERROR_CODE_PATTERN.test(code)) {
      error.code = code;
    }
    if (typeof requestId === "string"
        && SERVICE_REQUEST_ID_PATTERN.test(requestId)) {
      error.requestId = requestId;
    }
    throw error;
  }
  return response.status === 204 ? null : response.json();
}

function fetchCommunityDaily(fetchImpl, nowMs, signal) {
  const { from, to } = communityDailyWindow(nowMs);
  return readPublicJson(
    fetchImpl,
    `${COMMUNITY_ROOT}/community/daily?from=${from}&to=${to}`,
    signal,
  );
}

export class PublicCommunityClient {
  constructor({ fetchImpl = globalThis.fetch } = {}) {
    if (typeof fetchImpl !== "function") {
      throw new TypeError("Public community fetch implementation must be a function.");
    }
    this.fetchImpl = fetchImpl;
  }

  communityDaily({ nowMs = Date.now(), signal } = {}) {
    const fetchImpl = this.fetchImpl;
    return fetchCommunityDaily(fetchImpl, nowMs, signal);
  }

  /**
   * One published model-performance slot. Both parameters are closed enums,
   * so the request path is one of twelve fixed strings and nothing else from
   * the caller reaches the URL.
   */
  async communityModelPerformance({ period, speedMode, signal } = {}) {
    if (!COMMUNITY_MODEL_PERFORMANCE_PERIODS.includes(period)
        || !COMMUNITY_MODEL_PERFORMANCE_SPEED_MODES.includes(speedMode)) {
      throw new RangeError("Unsupported community model performance slot.");
    }
    const path = `${COMMUNITY_ROOT}/community/model-performance?period=${period}&speedMode=${speedMode}`;
    try {
      return await readPublicJson(this.fetchImpl, `${path}&format=2`, signal);
    } catch (error) {
      // Older origins can reject the new query parameter. Preserve the
      // original v1 read for those origins; other failures retain their state.
      if (error.status !== 400 && error.status !== 422) throw error;
      return readPublicJson(this.fetchImpl, path, signal);
    }
  }
}
