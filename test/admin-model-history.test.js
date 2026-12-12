import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import test from "node:test";
import {
  ADMIN_MODEL_CONFIG, ADMIN_MODEL_HISTORY_CATALOG_VERSION,
  NOVEMBER17_ADMIN_MODEL_CONFIG, NOVEMBER17_ADMIN_MODEL_HISTORY_CATALOG_VERSION,
  OCTOBER26_ADMIN_MODEL_CONFIG, OCTOBER26_ADMIN_MODEL_HISTORY_CATALOG_VERSION,
  SEPTEMBER29_ADMIN_MODEL_CONFIG, SEPTEMBER29_ADMIN_MODEL_HISTORY_CATALOG_VERSION,
  LEGACY_ADMIN_MODEL_HISTORY_CATALOG_VERSION,
  projectAdminModelHistoryDay, expandAdminModelHistoryDay,
} from "@app-usagemonitor/telemetry-contract";
import * as browser from "../apps/web/public/telemetry-shared.generated.js";

function counts() {
  return { fittedParticipantCount: 2, unstableParticipantCount: 1,
    staleParticipantCount: 1, refusedParticipantCount: 1,
    v1ParticipantCount: 5, unsupportedSourceParticipantCount: 3 };
}
function current() {
  return { day: "2026-09-03", catalogVersion: ADMIN_MODEL_HISTORY_CATALOG_VERSION,
    values: [["gpt-6-astra", 2_000, 2]], ...counts() };
}

test("admin compact history preserves legacy coverage, new models and separate Spark", () => {
  const legacy = { day: "2026-09-02", byModel: Object.fromEntries([
    "gpt-5.6-sol", "gpt-5.6-terra", "gpt-5.6-luna", "gpt-5.5",
  ].map((id) => [id, { capacityUsd: null, participantCount: 0 }])), ...counts() };
  legacy.byModel["gpt-5.6-sol"] = { capacityUsd: 900, participantCount: 2 };
  const wire = projectAdminModelHistoryDay(legacy);
  assert.equal(wire.catalogVersion, LEGACY_ADMIN_MODEL_HISTORY_CATALOG_VERSION);
  assert.deepEqual(wire.values, [["gpt-5.6-sol", 900, 2]]);
  assert.equal("byModel" in wire, false);
  const old = expandAdminModelHistoryDay(wire);
  assert.deepEqual(old.byModel["gpt-6-astra"], { capacityUsd: null, participantCount: null });
  assert.deepEqual(old.byModel["gpt-5.6-luna"], { capacityUsd: null, participantCount: 0 });
  const fresh = expandAdminModelHistoryDay(current());
  assert.deepEqual(fresh.byModel["gpt-6-astra"], { capacityUsd: 2_000, participantCount: 2 });
  assert.deepEqual(fresh.byModel["gpt-5.4"], { capacityUsd: null, participantCount: 0 });
  assert.deepEqual(fresh.byModel["gpt-5.3-codex-spark"], { capacityUsd: null, participantCount: null });
  assert.deepEqual(browser.expandAdminModelHistoryDay(wire), old);
  assert.deepEqual(browser.expandAdminModelHistoryDay(current()), fresh);
  assert.ok(ADMIN_MODEL_CONFIG.some((model) => model.modelId === "o1"));
  assert.ok(ADMIN_MODEL_CONFIG.some((model) => model.modelId === "gpt-5.5-codex"));
});

test("admin model history fails closed on extra fields, raw IDs, invalid tuples and counters", () => {
  const bad = [
    { ...current(), privatePath: "/private/canary" },
    { ...current(), catalogVersion: "unreviewed" },
    { ...current(), day: "2026-02-30" },
    { ...current(), fittedParticipantCount: 0 },
    { ...current(), values: [["private-model-canary", 1, 1]] },
    { ...current(), values: [["gpt-5.3-codex-spark", 1, 1]] },
    { ...current(), values: [["gpt-6-astra", 1, 1], ["gpt-6-astra", 1, 1]] },
    { ...current(), values: [["gpt-6-astra", 1, 1, "private-canary"]] },
    { ...current(), values: [["gpt-6-astra", null, 0]] },
    ...[0, -1, NaN, Infinity, "1"].map((value) => ({ ...current(), values: [["gpt-6-astra", value, 1]] })),
    ...[0, -1, 3, 0.5, WIDEST_ACCEPTED_HISTORY_COUNT + 1, Number.MAX_SAFE_INTEGER + 1]
      .map((value) => ({ ...current(), values: [["gpt-6-astra", 1, value]] })),
  ];
  for (const value of bad) {
    assert.equal(projectAdminModelHistoryDay(value), null);
    assert.equal(browser.projectAdminModelHistoryDay(value), null);
  }
});

test("GPT-6.1 Sol preserves prior catalog coverage and stays separate from GPT-6 Sol", () => {
  const prior = { ...current(), catalogVersion: "reviewed-model-catalog-2026-09-23.1",
    values: [["gpt-6-sol", 1_000, 2]] };
  const old = expandAdminModelHistoryDay(prior);
  assert.equal(old.catalogVersion, prior.catalogVersion);
  assert.deepEqual(old.byModel["gpt-6-sol"], { capacityUsd: 1_000, participantCount: 2 });
  assert.deepEqual(old.byModel["gpt-6.1-astra"], { capacityUsd: null, participantCount: 0 });
  assert.deepEqual(old.byModel["gpt-6.1-sol"], { capacityUsd: null, participantCount: null });
  assert.equal(projectAdminModelHistoryDay({ ...prior, values: [["gpt-6.1-sol", 1_000, 1]] }), null);
  const fresh = expandAdminModelHistoryDay({ ...current(),
    values: [["gpt-6-sol", 1_000, 2], ["gpt-6.1-sol", 1_200, 1]] });
  assert.deepEqual(fresh.byModel["gpt-6-sol"], { capacityUsd: 1_000, participantCount: 2 });
  assert.deepEqual(fresh.byModel["gpt-6.1-sol"], { capacityUsd: 1_200, participantCount: 1 });
  assert.deepEqual(browser.expandAdminModelHistoryDay(prior), old);
});

// ---- The admin preview's storage ceiling ---------------------------------
//
// The cached admin preview (blended allowance days plus this model history) is
// written to a column whose storage CHECK is 262,144 bytes, and the Worker
// refuses to write or read anything larger (PREVIEW_CACHE_JSON_LIMIT_BYTES).
// An oversized preview is not an error page: the cache is reported unavailable
// and the public per-model graph stops updating. So the accounting below is
// against the REAL ceiling, taken from source, for the WHOLE preview.
//
// The previous gate compared the model history alone with a hard-coded 192 KiB,
// "leaving a separately tested 64 KiB allowance" for the rest. No test measured
// that rest, and at the four-plan roster the outer part's widest serialization
// is about 70 KiB, so the allowance was both unverified and too small.
//
// Both halves are now built at the widest serialization the writers can
// produce, and the parts of that which source can anchor are anchored:
//   - dollars are the widest finite double (23 characters), because nothing
//     bounds a fitted capacity;
//   - counts are an ASSUMPTION, stated here and measured both ways below. The
//     preview validator (validCount) accepts any safe integer; the model
//     history validator (adminHistoryCount) accepts at most fourteen digits
//     (ADMIN_PREVIEW_COUNT_MAX, a wire-size ceiling). Neither bounds a count to
//     the width assumed here. The gate assumes at most eight digits. The one
//     bound source does give is on the producer side: a publication capture
//     refuses a cohort over MAX_COHORT_BYTES (2 MiB) of canonical owner
//     identities, each at least a 64-character digest, so a cohort has at most
//     32,768 owners. The gate reads that bound and requires a thousandfold
//     margin under the assumed width (also covering several fits per owner).
//     That is a producer-side anchor for one capture path, not a validator;
//   - the same preview at the widest count the validators accept (every
//     preview count a 16-digit safe integer, every model history count 14
//     digits) is reported on every run. At that width the
//     preview does NOT fit the ceiling with any spare model, so the spare-model
//     figure below is conditional on the assumption and on nothing else;
//   - the plan roster is read from source, never fewer than the four the
//     production site publishes (Pro, Pro 5x, Pro Max, Plus);
//   - the preview's own key list is read from the Worker's validator, so a new
//     field fails this test until it is accounted for here.
//
// Enforcing the assumption means bounding the counts in those validators. They
// live in the production kernels vendored byte-identically from d43c8f92
// (apps/worker/vendor/analytics-d43c8f92), so that change belongs on the
// production line first and arrives by re-vendoring, not by editing here.
const WIDEST_DOLLARS = 1.7976931348623157e308;
const ASSUMED_COUNT_MAX = 99_999_999;
const WIDEST_ACCEPTED_COUNT = Number.MAX_SAFE_INTEGER;
// adminHistoryCount's ADMIN_PREVIEW_COUNT_MAX in packages/telemetry-contract.
const WIDEST_ACCEPTED_HISTORY_COUNT = 99_999_999_999_999;
const MIN_OWNER_IDENTITY_BYTES = 64;
const COUNT_MARGIN_OVER_COHORT = 1000;
const PREVIEW_DAYS = 70;
const MINIMUM_PLAN_COUNT = 4;
const repositoryFile = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const workerSource = () => repositoryFile("apps/worker/src/admin-community-allowance.ts");
const jsonBytes = (value) => Buffer.byteLength(JSON.stringify(value));

function storageCeilingBytes() {
  const limit = /export const PREVIEW_CACHE_JSON_LIMIT_BYTES = (\d+) \* ([\d_]+);/u.exec(workerSource());
  assert.ok(limit, "PREVIEW_CACHE_JSON_LIMIT_BYTES must stay a literal product the gate can read");
  const guard = Number(limit[1]) * Number(limit[2].replaceAll("_", ""));
  // The guard may never exceed the narrowest storage CHECK it sits in front of.
  // Each file is cut to the one CREATE statement of the preview table. The D1
  // table is always read; the PostgreSQL table only where this checkout has the
  // PostgreSQL store (the GCP line), so one gate serves both.
  const checks = [
    ["apps/worker/analytics-migrations/0011_community_graph_publication.sql",
      "analytics_community_graph_previews", /length\(CAST\(payload_json AS BLOB\)\)<=(\d+)/u, true],
    ["apps/worker/postgres/migrations/primary/0053_community_publication_authority.sql",
      "community_graph_previews", /octet_length\(convert_to\(payload_json, 'UTF8'\)\) <= (\d+)/u, false],
  ].flatMap(([path, table, pattern, required]) => {
    if (!required && !existsSync(new URL(`../${path}`, import.meta.url))) return [];
    const source = repositoryFile(path);
    const start = source.indexOf(`CREATE TABLE ${table} (`);
    assert.notEqual(start, -1, `${path} no longer creates ${table}`);
    const next = source.indexOf("CREATE ", start + 1);
    const match = pattern.exec(source.slice(start, next === -1 ? undefined : next));
    assert.ok(match, `${path} no longer carries the ${table} payload CHECK this gate reads`);
    return [Number(match[1])];
  });
  assert.equal(guard, Math.min(...checks),
    "the Worker guard and the storage CHECK must be the same number; raise both with a migration");
  return guard;
}

function planCount() {
  const config = /COMMUNITY_ALLOWANCE_PERSONAL_PLAN_CONFIG = Object\.freeze\(\[([\s\S]*?)\] as const\)/u
    .exec(repositoryFile("apps/worker/src/community-allowance.ts"));
  assert.ok(config, "the personal plan roster must stay readable by the gate");
  return Math.max(MINIMUM_PLAN_COUNT, (config[1].match(/planType:/gu) ?? []).length);
}

function previewKeys() {
  const keys = /exactKeys\(preview, \[([^\]]*)\]/u.exec(workerSource());
  assert.ok(keys, "the preview validator's key list must stay readable by the gate");
  return [...keys[1].matchAll(/"([A-Za-z0-9]+)"/gu)].map((match) => match[1]);
}

function cohortOwnerBound() {
  const cap = /MAX_COHORT_BYTES=(\d+)\*(\d+)\*(\d+)/u
    .exec(repositoryFile("apps/worker/src/storage-community-graph-publication.ts"));
  assert.ok(cap, "MAX_COHORT_BYTES must stay a literal product the gate can read");
  return Math.floor(Number(cap[1]) * Number(cap[2]) * Number(cap[3]) / MIN_OWNER_IDENTITY_BYTES);
}

function modelHistoryDays(primaryIds, previewCount) {
  const count = Math.min(previewCount, WIDEST_ACCEPTED_HISTORY_COUNT);
  const day = { day: "2026-09-03", catalogVersion: ADMIN_MODEL_HISTORY_CATALOG_VERSION,
    values: primaryIds.map((id) => [id, WIDEST_DOLLARS, count]),
    fittedParticipantCount: count, unstableParticipantCount: 0,
    staleParticipantCount: 0, refusedParticipantCount: 0,
    v1ParticipantCount: count, unsupportedSourceParticipantCount: count };
  const projected = projectAdminModelHistoryDay(day);
  assert.notEqual(projected, null, "the widest day must still be a valid compact day");
  return Array.from({ length: PREVIEW_DAYS }, () => projected);
}

function widestPreview(plans, count = ASSUMED_COUNT_MAX) {
  const summary = () => ({ fitCount: count, participantCount: count, centralUsd: WIDEST_DOLLARS,
    band80Usd: { lowerUsd: WIDEST_DOLLARS, upperUsd: WIDEST_DOLLARS } });
  const planTypes = Array.from({ length: plans }, (_, index) => `plan-${String(index).padStart(7, "0")}`);
  const primary = ADMIN_MODEL_CONFIG.filter((model) => model.allowanceTrack === "primary");
  const fields = {
    schemaVersion: "admin-community-allowance-preview-v0.3", generatedAt: "2026-09-03T00:00:00.000Z",
    from: "2026-06-26", to: "2026-09-03", basis: "x".repeat(72), referencePlanType: "pro",
    trailingDays: 30, qualification: "x".repeat(48), spanFloorPp: 25,
    plans: planTypes.map((planType) => ({ planType, label: "x".repeat(16), multiplier: 0.4 })),
    coverage: Object.fromEntries(["uploadingParticipantCount", "cachedParticipantCount", "recentFittedParticipantCount",
      "mergeEligibleParticipantCount", "noQualifyingFitParticipantCount", "noRecentFitParticipantCount",
      "unsupportedPlanParticipantCount"].map((key) => [key, count])),
    days: Array.from({ length: PREVIEW_DAYS }, () => ({ day: "2026-09-03", combined: summary(),
      byPlanType: Object.fromEntries(planTypes.map((planType) => [planType, summary()])) })),
    models: { modelConfig: ADMIN_MODEL_CONFIG, basis: "x".repeat(48), gate: "x".repeat(40),
      days: modelHistoryDays(primary.map((model) => model.modelId), count) },
  };
  return fields;
}

test("the admin preview's key list is accounted for by the size gate", () => {
  // A field the Worker adds to the preview must be measured here before it ships.
  assert.deepEqual([...previewKeys()].sort(), Object.keys(widestPreview(MINIMUM_PLAN_COUNT)).sort());
});

const longestCatalog = (key) => Math.max(...ADMIN_MODEL_CONFIG.map((model) => model[key].length));
// One more primary model costs a roster entry plus a tuple on every day, at the
// longest identity and label the validators accept for the catalog.
const bytesPerPrimaryModel = (count) => jsonBytes({ modelId: "x".repeat(longestCatalog("modelId")),
  label: "x".repeat(longestCatalog("label")), allowanceTrack: "primary", pricingStatus: "published" }) + 1
  + PREVIEW_DAYS * (jsonBytes(["x".repeat(longestCatalog("modelId")), WIDEST_DOLLARS, count]) + 1);

test("the assumed count width has a thousandfold margin over the cohort the capture path can hold", () => {
  // The producer-side anchor for ASSUMED_COUNT_MAX. If the capture budget is
  // ever raised, this fails until the assumption is revisited with it.
  const owners = cohortOwnerBound();
  assert.ok(owners > 0 && owners * COUNT_MARGIN_OVER_COHORT <= ASSUMED_COUNT_MAX,
    `${owners} owners per capture times ${COUNT_MARGIN_OVER_COHORT} must stay within ${ASSUMED_COUNT_MAX}`);
  // The assumption is about width, so it must really be the widest eight-digit count.
  assert.equal(String(ASSUMED_COUNT_MAX).length, 8);
});

test("70 complete catalog days plus the whole preview stay under the storage ceiling at the assumed widest serialization", (t) => {
  const ceiling = storageCeilingBytes();
  const preview = widestPreview(planCount());
  const total = jsonBytes(preview);
  const modelBytes = jsonBytes(preview.models);
  const perModel = bytesPerPrimaryModel(ASSUMED_COUNT_MAX);
  const spareModels = Math.floor((ceiling - total) / perModel);
  // The same preview at the widest count the validators accept. Reported, never
  // asserted: no validator bounds a count, so this is the honest worst case and
  // it is not within the ceiling. The spare-model figure above holds only while
  // the eight-digit assumption does.
  const absolute = jsonBytes(widestPreview(planCount(), WIDEST_ACCEPTED_COUNT));
  const absoluteSpare = Math.floor((ceiling - absolute) / bytesPerPrimaryModel(WIDEST_ACCEPTED_COUNT));
  t.diagnostic(`assumed eight-digit counts: preview ${total} B of ${ceiling} B (models ${modelBytes} B, ${planCount()} plans); `
    + `room for ${spareModels} more primary models at ${perModel} B each`);
  t.diagnostic(`validator-accepted sixteen-digit preview and fourteen-digit model history counts: preview ${absolute} B of ${ceiling} B, `
    + `${absolute <= ceiling ? `room for ${absoluteSpare} more primary models` : `${absolute - ceiling} B over`}`);
  assert.ok(total < ceiling, `the widest preview is ${total} B and would exceed the ${ceiling} B storage ceiling; `
    + "compact the wire (see the receipt) or raise the guard and the CHECK together by migration");
  assert.ok(modelBytes < total, "the model history is a part of the preview, never all of it");
  assert.ok(absolute > total, "wider counts must cost bytes, or the two measurements are not measuring width");
});

test("September 29 admin history freezes its 43-model roster before the Terra catalog", () => {
  assert.equal(SEPTEMBER29_ADMIN_MODEL_CONFIG.length, 43);
  assert.deepEqual(SEPTEMBER29_ADMIN_MODEL_CONFIG, OCTOBER26_ADMIN_MODEL_CONFIG.slice(0, -1));
  assert.equal(SEPTEMBER29_ADMIN_MODEL_CONFIG.some(({ modelId }) => modelId === "gpt-6.1-terra"), false);
  assert.equal(new Set(SEPTEMBER29_ADMIN_MODEL_CONFIG.map(model => model.modelId)).size, 43);
  const wire = { ...current(), catalogVersion: SEPTEMBER29_ADMIN_MODEL_HISTORY_CATALOG_VERSION,
    values: [["gpt-6.1-sol", 1234.5, 1], ["gpt-6-astra", 2000, 2]] };
  const result = expandAdminModelHistoryDay(wire);
  assert.equal(result.catalogVersion, wire.catalogVersion);
  assert.equal(Object.hasOwn(result.byModel, "gpt-6.1-terra"), false);
  const currentTerraWire = { ...wire, catalogVersion: ADMIN_MODEL_HISTORY_CATALOG_VERSION,
    values: [["gpt-6.1-terra", 500, 1]] };
  const currentTerra = expandAdminModelHistoryDay(currentTerraWire);
  assert.deepEqual(currentTerra.byModel["gpt-6.1-terra"], { capacityUsd: 500, participantCount: 1 });
  assert.deepEqual(browser.expandAdminModelHistoryDay(currentTerraWire), currentTerra);
  assert.deepEqual(result.byModel["gpt-6.1-sol"], { capacityUsd: 1234.5, participantCount: 1 });
  assert.deepEqual(browser.expandAdminModelHistoryDay(wire), result);
  const empty = expandAdminModelHistoryDay({ ...wire, values: [] });
  assert.deepEqual(empty.byModel["gpt-6.1-sol"], { capacityUsd: null, participantCount: 0 });
  const previous = { ...wire, catalogVersion: "reviewed-model-catalog-2026-09-23.1", values: [] };
  assert.deepEqual(expandAdminModelHistoryDay(previous).byModel["gpt-6.1-sol"],
    { capacityUsd: null, participantCount: null });
  for (const invalid of [
    { ...wire, catalogVersion: previous.catalogVersion },
    { ...wire, catalogVersion: "reviewed-model-catalog-2026-10-01.1" },
    { ...wire, privatePath: "private-canary" },
    { ...wire, values: [["gpt-6.1-sol", 1, 3]] },
    { ...wire, values: [["gpt-6.1-sol", Infinity, 1]] },
    { ...wire, values: [["gpt-6.1-sol", 1, 1], ["gpt-6.1-sol", 2, 1]] },
    { ...wire, values: [["unreviewed-model", 1, 1]] },
    { ...wire, values: [["gpt-6.1-terra", 500, 1]] },
    { ...wire, v1ParticipantCount: 0 },
  ]) {
    assert.equal(projectAdminModelHistoryDay(invalid), null);
    assert.equal(browser.projectAdminModelHistoryDay(invalid), null);
  }
});

test("October 26 admin history preserves the 44-model Terra publication before GPT-6.2", () => {
  assert.equal(OCTOBER26_ADMIN_MODEL_CONFIG.length, 44);
  assert.equal(OCTOBER26_ADMIN_MODEL_HISTORY_CATALOG_VERSION, "reviewed-model-catalog-2026-10-26.1");
  assert.deepEqual(OCTOBER26_ADMIN_MODEL_CONFIG, NOVEMBER17_ADMIN_MODEL_CONFIG.slice(0, -3));
  assert.deepEqual(browser.OCTOBER26_ADMIN_MODEL_CONFIG, OCTOBER26_ADMIN_MODEL_CONFIG);
  assert.equal(NOVEMBER17_ADMIN_MODEL_CONFIG.length, 47);
  assert.equal(NOVEMBER17_ADMIN_MODEL_HISTORY_CATALOG_VERSION, "reviewed-model-catalog-2026-11-17.1");
  const october = { ...current(), catalogVersion: OCTOBER26_ADMIN_MODEL_HISTORY_CATALOG_VERSION,
    values: [["gpt-6.1-terra", 500, 1]] };
  const old = expandAdminModelHistoryDay(october);
  assert.deepEqual(Object.keys(old.byModel), OCTOBER26_ADMIN_MODEL_CONFIG.map(({ modelId }) => modelId));
  assert.deepEqual(old.byModel["gpt-6.1-terra"], { capacityUsd: 500, participantCount: 1 });
  assert.deepEqual(old.byModel["gpt-6.1-sol"], { capacityUsd: null, participantCount: 0 });
  assert.deepEqual(browser.expandAdminModelHistoryDay(october), old);
  const fresh = { ...current(), catalogVersion: NOVEMBER17_ADMIN_MODEL_HISTORY_CATALOG_VERSION,
    values: [["gpt-6.2-astra", 600, 2], ["gpt-6.2-sol", 800, 1], ["gpt-6.2-astra-law", 400, 1]] };
  const expanded = expandAdminModelHistoryDay(fresh);
  assert.deepEqual(expanded.byModel["gpt-6.2-astra"], { capacityUsd: 600, participantCount: 2 });
  assert.deepEqual(expanded.byModel["gpt-6.2-sol"], { capacityUsd: 800, participantCount: 1 });
  assert.deepEqual(expanded.byModel["gpt-6.2-astra-law"], { capacityUsd: 400, participantCount: 1 });
  assert.deepEqual(browser.expandAdminModelHistoryDay(fresh), expanded);
  for (const value of fresh.values) {
    assert.equal(projectAdminModelHistoryDay({ ...october, values: [value] }), null);
    assert.equal(browser.projectAdminModelHistoryDay({ ...october, values: [value] }), null);
  }
});

test("November 17 admin history preserves 47 models alongside GPT-6.3 Astra", () => {
  const oldDay = {
    ...current(), catalogVersion: NOVEMBER17_ADMIN_MODEL_HISTORY_CATALOG_VERSION,
    values: [["gpt-6.2-astra", 600, 2]],
  };
  const newDay = { ...current(), day: "2026-12-11", values: [["gpt-6.3-astra", 900, 2]] };
  assert.equal(ADMIN_MODEL_CONFIG.length, 49);
  assert.equal(ADMIN_MODEL_HISTORY_CATALOG_VERSION, "reviewed-model-catalog-2026-12-11.1");
  assert.deepEqual(NOVEMBER17_ADMIN_MODEL_CONFIG, ADMIN_MODEL_CONFIG.slice(0, -2));
  assert.deepEqual(browser.NOVEMBER17_ADMIN_MODEL_CONFIG, NOVEMBER17_ADMIN_MODEL_CONFIG);
  for (const api of [{ expandAdminModelHistoryDay, projectAdminModelHistoryDay }, browser]) {
    const previous = api.expandAdminModelHistoryDay(oldDay);
    assert.deepEqual(Object.keys(previous.byModel), NOVEMBER17_ADMIN_MODEL_CONFIG.map(model => model.modelId));
    assert.deepEqual(previous.byModel["gpt-6.2-astra"], { capacityUsd: 600, participantCount: 2 });
    for (const modelId of ["gpt-6.3-astra", "gpt-6.3-astra-healthcare"]) {
      assert.equal(api.projectAdminModelHistoryDay({ ...oldDay, values: [[modelId, 900, 2]] }), null);
    }
    assert.deepEqual(api.expandAdminModelHistoryDay(newDay).byModel["gpt-6.3-astra"],
      { capacityUsd: 900, participantCount: 2 });
  }
});
