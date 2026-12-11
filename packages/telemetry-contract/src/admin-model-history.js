import {
  REVIEWED_MODEL_CATALOG,
  REVIEWED_MODEL_CATALOG_VERSION,
} from "./model-catalog.js";

// Owner-only aggregate history, not a device upload or entitlement contract.
// Strings are reviewed identities; the remaining fields are aggregate counts
// and API-price-equivalent dollars. No participant or source identifiers enter.
export const ADMIN_MODEL_HISTORY_CATALOG_VERSION = REVIEWED_MODEL_CATALOG_VERSION;
export const LEGACY_ADMIN_MODEL_HISTORY_CATALOG_VERSION = "admin-model-roster-v0.2";
export const PREVIOUS_ADMIN_MODEL_HISTORY_CATALOG_VERSION = "reviewed-model-catalog-2026-09-22.1";
export const OLDER_ADMIN_MODEL_HISTORY_CATALOG_VERSION = "reviewed-model-catalog-2026-09-03.1";
export const ADMIN_MODEL_CONFIG = Object.freeze(REVIEWED_MODEL_CATALOG
  .filter((model) => model.provider === "openai_codex")
  .map((model) => Object.freeze({
    modelId: model.id,
    label: model.label,
    allowanceTrack: model.allowanceTrack,
    pricingStatus: model.pricingStatus,
  })));

// Freeze the exact September 29 publication before extending the current
// catalog. Historical coverage and labels cannot inherit later identities.
export const SEPTEMBER29_ADMIN_MODEL_HISTORY_CATALOG_VERSION = "reviewed-model-catalog-2026-09-29.1";
export const SEPTEMBER29_ADMIN_MODEL_CONFIG = Object.freeze([
  ["codex-auto-review", "Codex Auto-review", "primary", "assumed_alias"],
  ["gpt-4-turbo-2024-04-09", "GPT-4 Turbo (2024-04-09)", "primary", "published"],
  ["gpt-4.1", "GPT-4.1", "primary", "published"],
  ["gpt-4.1-mini", "GPT-4.1 Mini", "primary", "published"],
  ["gpt-4.1-nano", "GPT-4.1 Nano", "primary", "published"],
  ["gpt-4o", "GPT-4o", "primary", "published"],
  ["gpt-4o-2024-05-13", "GPT-4o (2024-05-13)", "primary", "published"],
  ["gpt-4o-mini", "GPT-4o Mini", "primary", "published"],
  ["gpt-5", "GPT-5", "primary", "published"],
  ["gpt-5-codex", "GPT-5 Codex", "primary", "published"],
  ["gpt-5-mini", "GPT-5 Mini", "primary", "published"],
  ["gpt-5-nano", "GPT-5 Nano", "primary", "published"],
  ["gpt-5-pro", "GPT-5 Pro", "primary", "published"],
  ["gpt-5.1", "GPT-5.1", "primary", "published"],
  ["gpt-5.1-codex", "GPT-5.1 Codex", "primary", "published"],
  ["gpt-5.1-codex-mini", "GPT-5.1 Codex Mini", "primary", "published"],
  ["gpt-5.2", "GPT-5.2", "primary", "published"],
  ["gpt-5.2-codex", "GPT-5.2 Codex", "primary", "published"],
  ["gpt-5.2-pro", "GPT-5.2 Pro", "primary", "published"],
  ["gpt-5.3-codex", "GPT-5.3 Codex", "primary", "published"],
  ["gpt-5.3-codex-spark", "GPT-5.3 Codex Spark", "spark", "unpriced"],
  ["gpt-5.4", "GPT-5.4", "primary", "published"],
  ["gpt-5.4-mini", "GPT-5.4 Mini", "primary", "published"],
  ["gpt-5.4-nano", "GPT-5.4 Nano", "primary", "published"],
  ["gpt-5.4-pro", "GPT-5.4 Pro", "primary", "published"],
  ["gpt-5.5", "GPT-5.5", "primary", "published"],
  ["gpt-5.5-codex", "GPT-5.5 Codex", "primary", "assumed_alias"],
  ["gpt-5.5-pro", "GPT-5.5 Pro", "primary", "published"],
  ["gpt-5.6-luna", "GPT-5.6 Luna", "primary", "published"],
  ["gpt-5.6-sol", "GPT-5.6 Sol", "primary", "published"],
  ["gpt-5.6-sol-wm", "GPT-5.6 Sol Work Mode", "primary", "assumed_alias"],
  ["gpt-5.6-terra", "GPT-5.6 Terra", "primary", "published"],
  ["gpt-6-astra", "GPT-6 Astra", "primary", "published"],
  ["o1", "o1", "primary", "published"],
  ["o1-pro", "o1 Pro", "primary", "published"],
  ["o3", "o3", "primary", "published"],
  ["o3-mini", "o3 Mini", "primary", "published"],
  ["o3-pro", "o3 Pro", "primary", "published"],
  ["o4-mini", "o4 Mini", "primary", "published"],
  ["gpt-6-sol", "GPT-6 Sol", "primary", "published"],
  ["gpt-6-luna", "GPT-6 Luna", "primary", "published"],
  ["gpt-6.1-astra", "GPT-6.1 Astra (forecast)", "primary", "unpriced"],
  ["gpt-6.1-sol", "GPT-6.1 Sol", "primary", "published"],
].map(([modelId, label, allowanceTrack, pricingStatus]) => Object.freeze({
  modelId, label, allowanceTrack, pricingStatus,
})));
const adminHistorySeptember29Ids = Object.freeze(SEPTEMBER29_ADMIN_MODEL_CONFIG
  .filter((model) => model.allowanceTrack === "primary")
  .map((model) => model.modelId));

export const OCTOBER26_ADMIN_MODEL_HISTORY_CATALOG_VERSION = "reviewed-model-catalog-2026-10-26.1";
export const OCTOBER26_ADMIN_MODEL_CONFIG = Object.freeze([
  ...SEPTEMBER29_ADMIN_MODEL_CONFIG,
  Object.freeze({
    modelId: "gpt-6.1-terra", label: "GPT-6.1 Terra", allowanceTrack: "primary", pricingStatus: "published",
  }),
]);
const adminHistoryOctober26Ids = Object.freeze([...adminHistorySeptember29Ids, "gpt-6.1-terra"]);

export const NOVEMBER17_ADMIN_MODEL_HISTORY_CATALOG_VERSION = "reviewed-model-catalog-2026-11-17.1";
export const NOVEMBER17_ADMIN_MODEL_CONFIG = Object.freeze([
  ...OCTOBER26_ADMIN_MODEL_CONFIG,
  ...[
    ["gpt-6.2-astra", "GPT-6.2 Astra"],
    ["gpt-6.2-sol", "GPT-6.2 Sol"],
    ["gpt-6.2-astra-law", "GPT-6.2 Astra for Law"],
  ].map(([modelId, label]) => Object.freeze({
    modelId, label, allowanceTrack: "primary", pricingStatus: "published",
  })),
]);
const adminHistoryNovember17Ids = Object.freeze(NOVEMBER17_ADMIN_MODEL_CONFIG
  .filter((model) => model.allowanceTrack === "primary")
  .map((model) => model.modelId));

const adminHistoryLegacyIds = Object.freeze([
  "gpt-5.6-sol", "gpt-5.6-terra", "gpt-5.6-luna", "gpt-5.5",
]);
const adminHistoryCurrentIds = Object.freeze(ADMIN_MODEL_CONFIG
  .filter((model) => model.allowanceTrack === "primary")
  .map((model) => model.modelId));
// Frozen roster for reviewed-model-catalog-2026-09-22.1.
const adminHistoryPreviousIds = Object.freeze([
  "codex-auto-review", "gpt-4-turbo-2024-04-09", "gpt-4.1", "gpt-4.1-mini",
  "gpt-4.1-nano", "gpt-4o", "gpt-4o-2024-05-13", "gpt-4o-mini", "gpt-5",
  "gpt-5-codex", "gpt-5-mini", "gpt-5-nano", "gpt-5-pro", "gpt-5.1",
  "gpt-5.1-codex", "gpt-5.1-codex-mini", "gpt-5.2", "gpt-5.2-codex",
  "gpt-5.2-pro", "gpt-5.3-codex", "gpt-5.4", "gpt-5.4-mini", "gpt-5.4-nano",
  "gpt-5.4-pro", "gpt-5.5", "gpt-5.5-codex", "gpt-5.5-pro", "gpt-5.6-luna",
  "gpt-5.6-sol", "gpt-5.6-sol-wm", "gpt-5.6-terra", "gpt-6-astra", "o1",
  "o1-pro", "o3", "o3-mini", "o3-pro", "o4-mini", "gpt-6-sol", "gpt-6-luna",
]);
// Frozen roster before GPT-6.1 Sol was published. Keep its forecast Astra
// identity covered without claiming the new Sol identity was observed then.
const adminHistorySeptember23Version = "reviewed-model-catalog-2026-09-23.1";
const adminHistorySeptember23Ids = Object.freeze([
  ...adminHistoryPreviousIds, "gpt-6.1-astra",
]);
// Frozen roster for reviewed-model-catalog-2026-09-03.1.
const adminHistoryOlderIds = Object.freeze([
  "codex-auto-review", "gpt-4-turbo-2024-04-09", "gpt-4.1", "gpt-4.1-mini",
  "gpt-4.1-nano", "gpt-4o", "gpt-4o-2024-05-13", "gpt-4o-mini", "gpt-5",
  "gpt-5-codex", "gpt-5-mini", "gpt-5-nano", "gpt-5-pro", "gpt-5.1",
  "gpt-5.1-codex", "gpt-5.1-codex-mini", "gpt-5.2", "gpt-5.2-codex",
  "gpt-5.2-pro", "gpt-5.3-codex", "gpt-5.4", "gpt-5.4-mini", "gpt-5.4-nano",
  "gpt-5.4-pro", "gpt-5.5", "gpt-5.5-codex", "gpt-5.5-pro", "gpt-5.6-luna",
  "gpt-5.6-sol", "gpt-5.6-sol-wm", "gpt-5.6-terra", "gpt-6-astra", "o1",
  "o1-pro", "o3", "o3-mini", "o3-pro", "o4-mini",
]);
const adminHistoryModelIds = new Map([
  [ADMIN_MODEL_HISTORY_CATALOG_VERSION, adminHistoryCurrentIds],
  [NOVEMBER17_ADMIN_MODEL_HISTORY_CATALOG_VERSION, adminHistoryNovember17Ids],
  [OCTOBER26_ADMIN_MODEL_HISTORY_CATALOG_VERSION, adminHistoryOctober26Ids],
  [SEPTEMBER29_ADMIN_MODEL_HISTORY_CATALOG_VERSION, adminHistorySeptember29Ids],
  [adminHistorySeptember23Version, adminHistorySeptember23Ids],
  [PREVIOUS_ADMIN_MODEL_HISTORY_CATALOG_VERSION, adminHistoryPreviousIds],
  [OLDER_ADMIN_MODEL_HISTORY_CATALOG_VERSION, adminHistoryOlderIds],
  [LEGACY_ADMIN_MODEL_HISTORY_CATALOG_VERSION, adminHistoryLegacyIds],
]);
const adminHistoryFrozenConfigs = new Map([
  [NOVEMBER17_ADMIN_MODEL_HISTORY_CATALOG_VERSION, NOVEMBER17_ADMIN_MODEL_CONFIG],
  [OCTOBER26_ADMIN_MODEL_HISTORY_CATALOG_VERSION, OCTOBER26_ADMIN_MODEL_CONFIG],
  [SEPTEMBER29_ADMIN_MODEL_HISTORY_CATALOG_VERSION, SEPTEMBER29_ADMIN_MODEL_CONFIG],
]);
const adminHistoryCountKeys = Object.freeze([
  "fittedParticipantCount", "unstableParticipantCount", "staleParticipantCount",
  "refusedParticipantCount", "v1ParticipantCount", "unsupportedSourceParticipantCount",
]);

function adminHistoryRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value : null;
}

function adminHistoryExactKeys(value, keys) {
  const actual = Object.keys(value).sort();
  const expected = [...keys].sort();
  return actual.length === expected.length
    && actual.every((key, index) => key === expected[index]);
}

// Resource bound: at most 14 decimal digits in the bounded 70-day preview.
// This is a wire-size ceiling, not a population estimate or a clamping rule.
const ADMIN_PREVIEW_COUNT_MAX = 99_999_999_999_999;

function adminHistoryCount(value) {
  return Number.isSafeInteger(value) && value >= 0 && value <= ADMIN_PREVIEW_COUNT_MAX;
}

function adminHistoryDay(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/u.test(value)) return false;
  const epoch = Date.parse(`${value}T00:00:00.000Z`);
  return Number.isFinite(epoch) && new Date(epoch).toISOString().slice(0, 10) === value;
}

/** Closed compact wire DTO. A tuple is [reviewed model ID, dollars, accounts].
 * Missing tuples mean no identified fit only within that day's reviewed roster.
 * Old four-model rows are converted without pretending newer models were seen.
 * When the catalog changes, retain its old version/roster here before shipping.
 */
export function projectAdminModelHistoryDay(value) {
  const input = adminHistoryRecord(value);
  if (!input || !adminHistoryDay(input.day)
      || !adminHistoryCountKeys.every((key) => adminHistoryCount(input[key]))) return null;
  const counts = Object.fromEntries(adminHistoryCountKeys.map((key) => [key, input[key]]));
  if (counts.fittedParticipantCount + counts.unstableParticipantCount
      + counts.staleParticipantCount + counts.refusedParticipantCount
      !== counts.v1ParticipantCount) return null;
  let catalogVersion = input.catalogVersion;
  let values = input.values;
  if (catalogVersion === undefined) {
    if (!adminHistoryExactKeys(input, ["day", "byModel", ...adminHistoryCountKeys])) return null;
    const byModel = adminHistoryRecord(input.byModel);
    if (!byModel || !adminHistoryExactKeys(byModel, adminHistoryLegacyIds)) return null;
    values = [];
    for (const id of adminHistoryLegacyIds) {
      const summary = adminHistoryRecord(byModel[id]);
      if (!summary || !adminHistoryExactKeys(summary, ["capacityUsd", "participantCount"])
          || !adminHistoryCount(summary.participantCount)) return null;
      if (summary.capacityUsd === null) {
        if (summary.participantCount !== 0) return null;
      } else {
        values.push([id, summary.capacityUsd, summary.participantCount]);
      }
    }
    catalogVersion = LEGACY_ADMIN_MODEL_HISTORY_CATALOG_VERSION;
  } else if (!adminHistoryExactKeys(input, ["day", "catalogVersion", "values", ...adminHistoryCountKeys])) {
    return null;
  }
  const ids = adminHistoryModelIds.get(catalogVersion);
  if (!ids || !Array.isArray(values) || values.length > ids.length) return null;
  const allowed = new Set(ids);
  const seen = new Set();
  const projected = [];
  for (const tuple of values) {
    if (!Array.isArray(tuple) || tuple.length !== 3) return null;
    const [id, dollars, participants] = tuple;
    if (!allowed.has(id) || seen.has(id)
        || typeof dollars !== "number" || !Number.isFinite(dollars) || dollars <= 0
        || !adminHistoryCount(participants) || participants < 1
        || participants > counts.fittedParticipantCount) return null;
    seen.add(id);
    projected.push(Object.freeze([id, dollars, participants]));
  }
  projected.sort((left, right) => left[0].localeCompare(right[0], "en"));
  return Object.freeze({
    day: input.day, catalogVersion, values: Object.freeze(projected), ...counts,
  });
}

/** Presentation expansion is local, never persisted in the bounded cache. */
export function expandAdminModelHistoryDay(value) {
  const day = projectAdminModelHistoryDay(value);
  if (day === null) return null;
  const covered = new Set(adminHistoryModelIds.get(day.catalogVersion));
  const identified = new Map(day.values.map(([id, capacityUsd, participantCount]) => [
    id, Object.freeze({ capacityUsd, participantCount }),
  ]));
  const modelConfig = adminHistoryFrozenConfigs.get(day.catalogVersion) ?? ADMIN_MODEL_CONFIG;
  const byModel = Object.freeze(Object.fromEntries(modelConfig.map(({ modelId }) => [
    modelId,
    identified.get(modelId) ?? Object.freeze({
      capacityUsd: null,
      participantCount: covered.has(modelId) ? 0 : null,
    }),
  ])));
  return Object.freeze({ ...day, byModel });
}
