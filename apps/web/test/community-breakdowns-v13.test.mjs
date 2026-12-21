import assert from "node:assert/strict";
import test from "node:test";
import { buildCommunityAllowanceChartModel, renderCommunityAllowanceSection } from "../public/community-view.js";
import {
  COMMUNITY_ALLOWANCE_BREAKDOWN_SCHEMA_VERSIONS, COMMUNITY_DAILY_CACHE_SCHEMA_IDENTITY,
  normalizeCommunityDailySeries, projectCommunityDailyPayloadForCache,
} from "../public/community-data.js";
import { createLastKnownGoodStore } from "../public/last-known-good.js";
import { translate } from "../public/localization.js";
import { publicAllowanceFixture } from "./fixtures/public-allowance.js";

// Community allowance breakdowns v1.3 is v1.1's meaning (the Pro 20x basis, with
// `combined`) plus one closed model-metadata block. The block below is the six
// models the public page is meant to chart, in the page's card order, as the
// producer publishes it. On this branch the page's own catalog charts every
// primary model, so the block changes names and order, never the charted set. Synthetic public wire data only: the "canary" id stands
// for a model neither this build's catalog nor the block has ever named.
const NOW = Date.parse("2026-09-07T12:00:00.000Z");
const V13 = "community-allowance-breakdowns-v1.3";
const CANARY = "private-model-canary-7f3a";
const SIX_MODELS = Object.freeze([
  { id: "gpt-6-astra", label: "GPT-6 Astra", family: "astra", order: 0 },
  { id: "gpt-6-sol", label: "GPT-6 Sol", family: "sol", order: 1 },
  { id: "gpt-6-luna", label: "GPT-6 Luna", family: "luna", order: 2 },
  { id: "gpt-5.6-terra", label: "GPT-5.6 Terra", family: "terra", order: 3 },
  { id: "gpt-5.6-sol", label: "GPT-5.6 Sol", family: "sol", order: 4 },
  { id: "gpt-5.6-luna", label: "GPT-5.6 Luna", family: "luna", order: 5 },
]);

// The shared fixture is a v1.0 publication on the Pro 20x basis with no
// `combined`. v1.1 and v1.3 carry `combined` on every day, so add it from the
// daily allowance, as the v1.1 test in public-allowance-views does, then relabel
// and, for the block, append it last.
function legacyFixture(version, block = SIX_MODELS.map(model => ({ ...model }))) {
  const payload = publicAllowanceFixture(NOW);
  const breakdowns = payload.allowanceBreakdowns;
  breakdowns.schemaVersion = version;
  for (const [index, day] of breakdowns.days.entries()) {
    const { centralUsd, participantCount, fitCount, band80Usd } = payload.days[index].payload.allowance;
    day.combined = { centralUsd, participantCount, fitCount, band80Usd };
  }
  if (block !== null) breakdowns.modelConfig = block;
  return payload;
}
const v13 = block => legacyFixture(V13, block);
// The v1.0 row shape: the same publication with `combined` removed from every
// breakdown day. A newer version that happens to carry this shape is the one
// payload the row check cannot refuse, so only the accepted-version list can.
function withoutCombined(payload) {
  for (const day of payload.allowanceBreakdowns.days) delete day.combined;
  return payload;
}
// The same publication, as v1.1 served it before the block was added.
const v11 = () => legacyFixture("community-allowance-breakdowns-v1.1", null);

// The fixture carries estimates on its last ten days. Add tuples to the last
// five so counts are exact and the earlier days stay untouched.
function withTuples(payload, tuples) {
  for (const day of payload.allowanceBreakdowns.days.slice(-5)) day.models = [...day.models, ...tuples];
  return payload;
}
const series = payload => normalizeCommunityDailySeries(payload, { nowMs: NOW });
const modelsChart = payload => buildCommunityAllowanceChartModel(series(payload), { view: "models" });

class Element {
  constructor(tag) { this.tag = tag; this.children = []; this.attributes = new Map(); this.textContent = ""; this.className = ""; }
  append(...children) { this.children.push(...children); }
  replaceChildren() { this.children = []; }
  setAttribute(key, value) { this.attributes.set(key, value); }
  descendants() { return this.children.flatMap(child => [child, ...child.descendants()]); }
  get text() { return [this.textContent, ...this.children.map(child => child.text)].join(" "); }
}
const documentRef = () => ({ documentElement: { lang: "en-US" }, createElement: tag => new Element(tag),
  createElementNS: (_, tag) => new Element(tag) });
function render(payload, view, cache = null) {
  const container = new Element("div");
  const state = renderCommunityAllowanceSection({ documentRef: documentRef(), container, payload, view, cache });
  return { container, state, text: container.text };
}
const everyAttribute = element => element.descendants().flatMap(node => [...node.attributes.values()].map(String));
const RETAINED = Object.freeze({ fetchedAt: "2026-09-07T10:00:00.000Z", ageMs: 7_200_000 });
const NOTICE = translate("community.allowance.unrecognizedModels", {}, "en-US");
const UNAVAILABLE = translate("community.allowance.breakdownsUnavailable", {}, "en-US");

test("a v1.3 breakdown block is accepted, read on v1.1's basis and carrying combined", () => {
  assert.ok(COMMUNITY_ALLOWANCE_BREAKDOWN_SCHEMA_VERSIONS.includes(V13));
  const normalized = series(v13());
  assert.equal(normalized.state, "published");
  const { breakdowns } = normalized;
  assert.notEqual(breakdowns, null, "v1.3 must not be refused whole");
  assert.equal(breakdowns.hasCombined, true);
  assert.equal(breakdowns.modelMetadata, "applied");
  assert.equal(breakdowns.unrecognizedModelTuples, 0);
  assert.ok(breakdowns.days.every(day => day.combined !== undefined && day.combined !== null));
  // v1.1 is unchanged beside it, and v1.0 still carries no combined.
  assert.equal(series(v11()).breakdowns.hasCombined, true);
  assert.equal(series(publicAllowanceFixture(NOW)).breakdowns.hasCombined, false);
});

test("a v1.3 block carries exactly v1.1's values, and the block only adds names and order", () => {
  const live = series(v13()).breakdowns;
  const base = series(v11()).breakdowns;
  assert.deepEqual(live.days, base.days, "the two edits, relabel and block, change no value");
  assert.equal(base.modelMetadata, "absent");
  assert.equal(live.generatedAt, base.generatedAt);
  assert.deepEqual(live.modelConfig.filter(model => model.order !== undefined)
    .sort((a, b) => a.order - b.order).map(model => model.modelId), SIX_MODELS.map(model => model.id));
});

test("a v1.3 payload draws every view, and the model view charts the block's models in published order", () => {
  const normalized = series(v13());
  for (const view of ["aggregate", "plans", "models"]) {
    assert.ok(buildCommunityAllowanceChartModel(normalized, { view }).dots.length > 0, view);
  }
  const chart = modelsChart(v13());
  assert.deepEqual(chart.legendSeries.map(item => item.key),
    ["gpt-6-astra", "gpt-6-sol", "gpt-6-luna", "gpt-5.6-sol"], "published order leads, hidden historical models stay off the comparison");
  assert.deepEqual(chart.legendSeries.map(item => item.label), ["GPT-6 Astra", "GPT-6 Sol", "GPT-6 Luna", "GPT-5.6 Sol"]);
  assert.ok(normalized.breakdowns.days.some(day => day.models.some(tuple => tuple[0] === "gpt-5.5")),
    "a hidden model's evidence is retained without adding it to the selected comparison");
  const models = render(v13(), "models");
  assert.equal(models.state, "published");
  for (const label of ["GPT-6 Astra", "GPT-5.6 Sol"]) assert.ok(models.text.includes(label), label);
  assert.ok(!models.text.includes(NOTICE), "nothing was left out");
  // The basis is stated as v1.1's, never as the Pro 10x basis.
  assert.ok(render(v13(), "plans").text.includes("Pro 20×"));
  assert.ok(!render(v13(), "plans").text.includes("Pro 10×"));
});

test("the v1.3 block changes names and order only: the charted set equals v1.1's, and no tuple is lost", () => {
  const live = series(v13());
  const base = series(v11());
  assert.equal(live.breakdowns.unrecognizedModelTuples, 0);
  assert.deepEqual(live.breakdowns.days, base.breakdowns.days, "every tuple the page's catalog knows is kept");
  const keys = chart => chart.legendSeries.map(item => item.key).sort();
  assert.deepEqual(keys(modelsChart(v13())), keys(modelsChart(v11())));
});

test("an unknown model name outside the catalog is not shown publicly under v1.3, only counted and stated", () => {
  const payload = withTuples(v13(), [[CANARY, 4321, 2]]);
  const normalized = series(payload);
  const { breakdowns } = normalized;
  assert.notEqual(breakdowns, null, "one unknown model must not null every breakdown");
  assert.equal(breakdowns.modelMetadata, "applied");
  assert.equal(breakdowns.unrecognizedModelTuples, 5);
  assert.equal(breakdowns.unrecognizedModelCount, 1);
  assert.deepEqual(breakdowns.days, series(v13()).breakdowns.days, "every known value is untouched");
  assert.doesNotMatch(JSON.stringify(normalized), new RegExp(CANARY, "u"), "the name is never retained");
  assert.deepEqual(modelsChart(payload).legendSeries.map(item => item.key), modelsChart(v13()).legendSeries.map(item => item.key));
  for (const view of ["aggregate", "plans", "models"]) {
    const shown = render(payload, view);
    assert.equal(shown.state, "published", view);
    assert.doesNotMatch(shown.text, new RegExp(CANARY, "u"), view);
    assert.ok(everyAttribute(shown.container).every(value => !value.includes(CANARY)), view);
  }
  const models = render(payload, "models");
  assert.ok(models.text.includes(NOTICE), "the gap is stated, not silent");
  assert.ok(models.text.includes("GPT-6 Astra"), "named models still draw");
  assert.ok(!render(payload, "plans").text.includes(NOTICE));
  // The stored copy drops the tuple, keeps a content-free count, and says the same.
  const stored = projectCommunityDailyPayloadForCache(payload, { nowMs: NOW });
  assert.doesNotMatch(JSON.stringify(stored), new RegExp(CANARY, "u"));
  assert.deepEqual(stored.allowanceBreakdowns.retainedUnrecognizedModels, { tuples: 5, models: 1 });
  assert.ok(render(stored, "models", RETAINED).text.includes(NOTICE));
  assert.doesNotMatch(render(stored, "models", RETAINED).text, new RegExp(CANARY, "u"));
});

test("a model is drawn only once the published block adds it, under its published label", () => {
  const added = { id: CANARY, label: "GPT-7 Nova", family: "nova", order: 6 };
  const payload = withTuples(v13([...SIX_MODELS.map(model => ({ ...model })), added]), [[CANARY, 4321, 2]]);
  const { breakdowns } = series(payload);
  assert.equal(breakdowns.unrecognizedModelTuples, 0);
  const chart = modelsChart(payload);
  const nova = chart.legendSeries.find(item => item.key === CANARY);
  assert.equal(nova.label, "GPT-7 Nova", "the printed name is the validated label, never the id");
  assert.ok(render(payload, "models").text.includes("GPT-7 Nova"));
  assert.ok(!render(payload, "models").text.includes(CANARY));
});

test("a malformed v1.3 block is ignored whole and reported, and the rest of the breakdowns still draw", () => {
  const bad = [
    ["extra entry key", [{ ...SIX_MODELS[0], tone: "warm" }]],
    ["a catalog manifest version beside the entries", [{ ...SIX_MODELS[0], catalogManifestVersion: 1 }]],
    ["negative order", [{ ...SIX_MODELS[0], order: -1 }]],
    ["not an array", "gpt-6-astra"],
  ];
  for (const [name, block] of bad) {
    const normalized = series(v13(block));
    assert.notEqual(normalized.breakdowns, null, name);
    assert.equal(normalized.breakdowns.modelMetadata, "rejected", name);
    assert.equal(normalized.breakdowns.hasCombined, true, name);
    assert.deepEqual(normalized.breakdowns.days, series(v13()).breakdowns.days, name);
  }
});

test("crossed v1.4 claims and unreadable versions are refused whole while activity stays visible", () => {
  // v1.4 is now readable only with its exact Pro10 four-plan contract.
  // Relabelling legacy claims or row shapes never makes them that contract.
  const shared = () => {
    const payload = publicAllowanceFixture(NOW);
    payload.allowanceBreakdowns.modelConfig = SIX_MODELS.map(model => ({ ...model }));
    return payload;
  };
  const refused = [
    ["v1.4 on the v1.3 legacy basis", () => legacyFixture("community-allowance-breakdowns-v1.4")],
    ["v1.4 on the shared fixture", () => { const p = shared(); p.allowanceBreakdowns.schemaVersion = "community-allowance-breakdowns-v1.4"; return p; }],
    ["v1.5", () => legacyFixture("community-allowance-breakdowns-v1.5")],
    // New v1.4 requires combined rows and the exact current basis/wrapper;
    // unrecognized versions are refused independently of their row shape.
    ["v1.4 in the v1.0 row shape, without combined", () => withoutCombined(legacyFixture("community-allowance-breakdowns-v1.4"))],
    ["v1.4 in the v1.0 row shape, without combined or block", () => withoutCombined(legacyFixture("community-allowance-breakdowns-v1.4", null))],
    ["v1.5 in the v1.0 row shape, without combined", () => withoutCombined(legacyFixture("community-allowance-breakdowns-v1.5"))],
    ["v1.13, which is not v1.1 or v1.3", () => legacyFixture("community-allowance-breakdowns-v1.13")],
    ["v2.0", () => legacyFixture("community-allowance-breakdowns-v2.0")],
    ["v1.3.1", () => legacyFixture(`${V13}.1`)],
    ["trailing space", () => legacyFixture(`${V13} `)],
    ["wrong case", () => legacyFixture(V13.replace("community", "Community"))],
    ["an empty version", () => legacyFixture("")],
    ["a non-string version", () => legacyFixture(13)],
  ];
  for (const [name, build] of refused) {
    const normalized = series(build());
    assert.equal(normalized.breakdowns, null, name);
    assert.equal(normalized.state, "published", `${name}: activity is never hidden by an unreadable breakdown`);
    assert.ok(normalized.days.length > 0, name);
    assert.equal(render(build(), "models").state, "breakdowns_unavailable", name);
    assert.ok(render(build(), "models").text.includes(UNAVAILABLE), name);
  }
});

test("the accepted-version list is exactly v1.0, v1.1, v1.3, v1.4 and v1.5, and legacy v1.0 rows remain readable", () => {
  // Pinned at the list itself, so adding a version without reading it cannot
  // pass on the side effect of a row shape.
  assert.deepEqual([...COMMUNITY_ALLOWANCE_BREAKDOWN_SCHEMA_VERSIONS], [
    "community-allowance-breakdowns-v1.0",
    "community-allowance-breakdowns-v1.1",
    "community-allowance-breakdowns-v1.3",
    "community-allowance-breakdowns-v1.4",
    "community-allowance-breakdowns-v1.5",
  ]);
  assert.ok(Object.isFrozen(COMMUNITY_ALLOWANCE_BREAKDOWN_SCHEMA_VERSIONS));
  // Control: the legacy v1.0 row shape remains readable under its own version.
  const v10 = series(withoutCombined(legacyFixture("community-allowance-breakdowns-v1.0", null)));
  assert.notEqual(v10.breakdowns, null);
  assert.equal(v10.breakdowns.hasCombined, false);
  assert.equal(v10.breakdowns.modelMetadata, "absent");
});

test("v1.3 is still checked on v1.1's basis, so a v1.3 that claims the current basis or plans is refused", () => {
  const refused = [
    ["the current Pro 10x basis", payload => {
      Object.assign(payload.allowanceBreakdowns, {
        basis: "seven_day_codex_pro10x_equivalent_personal_plans_trailing_30d_promax25",
        normalization: "pro_x1_prolite_x2_promax_x0_4_plus_x10",
        modelBasis: "seven_day_codex_pro10x_equivalent_per_model_composition",
      });
    }],
    ["the current model basis alone", payload => {
      payload.allowanceBreakdowns.modelBasis = "seven_day_codex_pro10x_equivalent_per_model_composition";
    }],
    ["a promax plan this basis has none of", payload => {
      for (const day of payload.allowanceBreakdowns.days) day.byPlanType.promax = day.byPlanType.pro;
    }],
    ["a day without combined", payload => { delete payload.allowanceBreakdowns.days[0].combined; }],
    ["an unknown envelope key", payload => { payload.allowanceBreakdowns.participant_id = "PRIVATE_CANARY"; }],
    ["a different reference plan", payload => { payload.allowanceBreakdowns.referencePlanType = "plus"; }],
  ];
  for (const [name, mutate] of refused) {
    const payload = v13();
    mutate(payload);
    const normalized = series(payload);
    assert.equal(normalized.breakdowns, null, name);
    assert.equal(normalized.state, "published", name);
    assert.doesNotMatch(JSON.stringify(normalized), /PRIVATE_CANARY/u, name);
  }
});

test("a retained v1.3 payload re-reads as the same series, and the cache identity names v1.3", () => {
  const payload = withTuples(v13(), [[CANARY, 4321, 2]]);
  const live = series(payload);
  const stored = projectCommunityDailyPayloadForCache(payload, { nowMs: NOW });
  assert.deepEqual([...stored.allowanceBreakdowns.modelConfig].sort((a, b) => a.order - b.order),
    SIX_MODELS.map(model => ({ ...model })), "exactly the entries the block supplied");
  assert.doesNotMatch(JSON.stringify(stored), new RegExp(CANARY, "u"));
  const reread = normalizeCommunityDailySeries(stored, { nowMs: NOW, retained: true });
  assert.deepEqual(reread, live, "omission counts included");
  assert.deepEqual(buildCommunityAllowanceChartModel(reread, { view: "models" }),
    buildCommunityAllowanceChartModel(live, { view: "models" }));
  // Widening the accepted versions changes the identity, so a payload retained
  // by the previous deploy is refused instead of being read under new meanings.
  assert.ok(COMMUNITY_DAILY_CACHE_SCHEMA_IDENTITY.includes(V13));
  const entries = new Map();
  const storage = { getItem: key => entries.get(key) ?? null, setItem: (key, value) => { entries.set(key, value); },
    removeItem: key => { entries.delete(key); } };
  const open = schemaVersion => createLastKnownGoodStore({
    key: "community-daily", schemaVersion, storage, now: () => NOW,
    project: value => projectCommunityDailyPayloadForCache(value, { nowMs: NOW }),
  });
  const before = COMMUNITY_DAILY_CACHE_SCHEMA_IDENTITY.replace(`|${V13}`, "");
  assert.notEqual(before, COMMUNITY_DAILY_CACHE_SCHEMA_IDENTITY);
  assert.equal(open(before).resolve({ payload: v11(), failure: null }).state, "live");
  const failure = Object.assign(new Error("down"), { status: 503 });
  assert.equal(open(before).resolve({ payload: null, failure }).state, "cached", "the same deploy still serves its copy");
  assert.equal(open(COMMUNITY_DAILY_CACHE_SCHEMA_IDENTITY).resolve({ payload: null, failure }).state, "unavailable",
    "the previous deploy's copy is not served under this deploy's meanings");
});


function v14() {
  const payload = v13();
  Object.assign(payload.allowanceBreakdowns, {
    schemaVersion: "community-allowance-breakdowns-v1.4",
    basis: "seven_day_codex_pro10x_equivalent_personal_plans_trailing_30d_promax25",
    normalization: "pro_x1_prolite_x2_promax_x0_4_plus_x10",
    modelBasis: "seven_day_codex_pro10x_equivalent_per_model_composition",
  });
  for (const day of payload.allowanceBreakdowns.days) {
    day.byPlanType.promax = structuredClone(day.byPlanType.pro);
  }
  // The GCP daily route omits per-day allowance; declared combined values
  // remain the source for the current aggregate.
  for (const day of payload.days) delete day.payload.allowance;
  return payload;
}

test("v1.4's exact four-plan Pro10 wrapper preserves raw amounts and dates and cannot cache as Pro20", () => {
  const payload = v14();
  const normalized = series(payload);
  assert.equal(normalized.state, "published");
  assert.equal(normalized.breakdowns.normalization, payload.allowanceBreakdowns.normalization);
  assert.equal(normalized.breakdowns.basis, payload.allowanceBreakdowns.basis);
  assert.equal(normalized.breakdowns.modelMetadata, "applied");
  assert.equal(normalized.breakdowns.hasCombined, true);
  assert.deepEqual(normalized.breakdowns.days.map(day => [day.day, day.combined, day.byPlanType]),
    payload.allowanceBreakdowns.days.map(day => [day.day, day.combined, day.byPlanType]), "the reader never rescales published reference values");
  const shown = render(payload, "plans");
  assert.equal(shown.state, "published");
  assert.match(shown.text, /Pro 10[×x]/u);
  assert.match(shown.text, /Pro 25×/u);
  assert.doesNotMatch(shown.text, /Pro 20[×x]/u);
  const stored = projectCommunityDailyPayloadForCache(payload, { nowMs: NOW });
  assert.equal(stored.allowanceBreakdowns.schemaVersion, "community-allowance-breakdowns-v1.4");
  assert.equal(stored.allowanceBreakdowns.basis, payload.allowanceBreakdowns.basis);
  assert.equal(stored.allowanceBreakdowns.normalization, payload.allowanceBreakdowns.normalization);
  assert.deepEqual(normalizeCommunityDailySeries(stored, { nowMs: NOW, retained: true }).breakdowns, normalized.breakdowns);
});

test("v1.4 refuses a missing wrapper, crossed claims or missing four-plan evidence without hiding activity", () => {
  for (const mutate of [
    payload => { delete payload.allowanceBreakdowns.modelConfig; },
    payload => { payload.allowanceBreakdowns.schemaVersion = V13; },
    payload => { payload.allowanceBreakdowns.normalization = "pro_x1_prolite_x4_plus_x20"; },
    payload => { payload.allowanceBreakdowns.modelBasis = "seven_day_codex_pro20x_equivalent_per_model_composition"; },
    payload => { delete payload.allowanceBreakdowns.days[0].byPlanType.promax; },
    payload => { delete payload.allowanceBreakdowns.days[0].combined; },
  ]) {
    const payload = v14(); mutate(payload);
    const normalized = series(payload);
    assert.equal(normalized.breakdowns, null, mutate.toString());
    assert.equal(normalized.state, "published");
    assert.equal(normalized.days.length, payload.days.length);
  }
});

test("four-plan publications chart only the reviewed roster and retain genuine new model evidence", () => {
  const payload = v14();
  const newId = "gpt-future-codex";
  const healthcare = "gpt-6.3-astra-healthcare";
  payload.allowanceBreakdowns.modelConfig = [
    { id: newId, label: "GPT Future Codex", family: "generic", order: 0 },
    { id: healthcare, label: "GPT-6.3 Astra Healthcare", family: "astra", order: 1 },
    { id: "gpt-6.2-astra-law", label: "GPT-6.2 Astra for Law", family: "astra", order: 2 },
    { id: "gpt-future-no-fit", label: "Future without a fit", family: "generic", order: 3 },
  ];
  withTuples(payload, [[newId, 4321, 2], [healthcare, 2345, 2]]);
  const normalized = series(payload);
  assert.equal(normalized.breakdowns.modelMetadata, "applied");
  assert.deepEqual(modelsChart(payload).legendSeries.map(item => item.key), [newId, healthcare]);
  assert.deepEqual(modelsChart(payload).cardSeries.map(item => item.key), [newId, healthcare],
    "unlisted defaults and published, unestimated restricted or new models stay off the page");
  assert.deepEqual(modelsChart(payload).legendSeries.map(item => item.label), ["GPT Future Codex", "GPT-6.3 Astra Healthcare"]);
  const cached = projectCommunityDailyPayloadForCache(payload, { nowMs: NOW });
  assert.deepEqual(normalizeCommunityDailySeries(cached, { nowMs: NOW, retained: true }).breakdowns, normalized.breakdowns);
  const rejected = v14();
  rejected.allowanceBreakdowns.modelConfig.push({ id: "gpt-5.3-codex-spark", label: "Spark", family: "generic", order: 2 });
  assert.equal(series(rejected).breakdowns.modelMetadata, "rejected");
  const legacy = v13([{ id: healthcare, label: "Healthcare", family: "astra", order: 0 }]);
  assert.equal(series(legacy).breakdowns.modelMetadata, "rejected", "frozen v1.3 exclusions remain unchanged");
});
