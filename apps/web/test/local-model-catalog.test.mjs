import assert from "node:assert/strict";
import test, { afterEach } from "node:test";
import { COMPILED_LOCAL_CATALOG_CONTEXT } from "../../../src/local-catalog-context.js";
import { projectLocalModelCatalog } from "../../local/catalog-feed-composition.js";
import { CATALOG_FEED_COUNTER_KEYS } from "../../local/catalog-feed.js";
import { LocalCompanionClient, normalizeDashboardPayload } from "../public/data-client.js";
import { installLocalModelCatalog, isLocalModel, localCatalogFeedMessage, localCatalogIdentity, normalizeLocalModelCatalog } from "../public/local-model-catalog.js";
import { normalizeModelPerformance } from "../public/model-performance.js";
import { formatLocal, formatModelName, localModelDisplayLabel, setLocalModelLabels } from "../public/ui-format.js";
import { SUPPORTED_LOCALES, translate } from "../public/localization.js";

const syntheticId = "gpt-99-terra";
const syntheticLabel = "GPT-99 Terra";
function catalog(version = 1) {
  const context = {
    ...COMPILED_LOCAL_CATALOG_CONTEXT,
    source: "fetched", equivalence: "manifest", manifestVersion: version,
    manifestDigest: String(version).padStart(64, "0"),
    models: [...COMPILED_LOCAL_CATALOG_CONTEXT.models, {
      id: syntheticId, label: syntheticLabel, provider: "openai_codex",
      pricingStatus: "priced", allowanceTrack: "primary", hidden: false,
    }],
  };
  return projectLocalModelCatalog({ readContext: context, diagnostics: {
    state: "waiting", reason: null, lastAttemptAt: null, lastSuccessAt: null,
    nextAttemptAt: null, consecutiveFailures: 0,
    counters: Object.fromEntries(CATALOG_FEED_COUNTER_KEYS.map(key => [key, 0])),
  } });
}
const json = value => new Response(JSON.stringify(value), { status: 200 });
function overview(version = 1) {
  const active = catalog(version).active;
  return { schemaVersion: "synthetic", mode: "real_local_evidence", pricing: {
    registryVersion: active.registryVersion, registryObservedAt: active.registryObservedAt,
    catalogManifest: { version: active.manifestVersion, digest: active.manifestDigest },
  }, accounting: {
    modelUsage: [{ model: "gpt-6.1-terra", events: 1, totalTokens: 10, pricingStatus: "priced", apiPriceEquivalentUsd: 1 },
      { model: syntheticId, events: 2, totalTokens: 20, pricingStatus: "priced", apiPriceEquivalentUsd: 2 }],
    speedWeighting: { fast: { [syntheticId + ":3x"]: { events: 2, apiPriceEquivalentUsd: 2 } } },
    fastMode: { appliedMultipliers: { [syntheticId]: 2.5, ["ultrafast:" + syntheticId + ":3x"]: 3 } },
  } };
}
function performance(id, label) {
  return { schemaVersion: 6, method: 5, timeZone: "UTC", speedMode: "standard", excludedUnknownTurns: 0,
    status: "ready", collecting: false, stale: false, updatedAt: "2026-09-09T12:00:00.000Z",
    period: "all", interval: "day", start: null, end: 1, historyProgress: null,
    models: [{ id, label, turns: 0, speedTurns: 0, ttftTurns: 0, timedResponses: 0,
      speed: [], ttft: [], toolFreeTurns: 0, toolFree: [] }] };
}
afterEach(() => { installLocalModelCatalog(null); setLocalModelLabels([]); });

test("real companion projection is accepted and closed validation refuses malformed catalogs", () => {
  const valid = catalog();
  assert.equal(normalizeLocalModelCatalog(valid), valid);
  for (const mutate of [
    c => { c.schemaVersion = "future"; }, c => { c.active.extra = "private"; },
    c => { c.active.manifestDigest = "bad"; }, c => { c.models.push(c.models[0]); },
    c => { c.models[0].id = "bad id"; }, c => { c.models[0].label = "bad\nlabel"; },
    c => { c.models[0].provider = "other"; }, c => { c.models[0].pricingStatus = "guessed"; },
    c => { c.feed.counters.extra = 1; }, c => { c.feed.state = "future"; },
    c => { c.pending = { manifestVersion: 1, activateAt: "tomorrow" }; },
  ]) {
    const invalid = structuredClone(valid); mutate(invalid);
    assert.equal(normalizeLocalModelCatalog(invalid), null);
  }
});

test("validated catalog carries new models, pricing and labels through local views and performance", async () => {
  assert.equal(isLocalModel(syntheticId), false);
  assert.equal(normalizeModelPerformance(performance(syntheticId, syntheticLabel)), null);
  const calls = [];
  const client = new LocalCompanionClient({ fetchImpl: async (url, options) => {
    calls.push([url, options]);
    return json(url.endsWith("/catalog") ? catalog() : url.endsWith("/overview") ? overview() : {});
  } });
  const result = await client.load();
  assert.equal(calls.filter(([url]) => url.endsWith("/catalog")).length, 2);
  assert.ok(calls.filter(([url]) => url.endsWith("/catalog")).every(([, options]) => options.cache === "no-store"));
  assert.equal(formatModelName(syntheticId), syntheticLabel);
  assert.equal(formatModelName("gpt-6.1-terra"), "GPT-6.1 Terra");
  assert.deepEqual(result.accounting.modelUsage.map(row => [row.model, row.apiPriceEquivalentUsd]),
    [["gpt-6.1-terra", 1], [syntheticId, 2]]);
  // Speed-family ratios have a separate closed contract. A new model
  // identity alone cannot authorize a new speed multiplier.
  assert.equal(Object.hasOwn(result.accounting.speedWeighting.fast, syntheticId + ":3x"), false);
  assert.equal(Object.hasOwn(result.accounting.fastMode.appliedMultipliers, syntheticId), false);
  const timing = performance(syntheticId, syntheticLabel);
  assert.equal(normalizeModelPerformance(timing), timing);
  assert.equal(normalizeModelPerformance(performance(syntheticId, "Wrong")), null);
  assert.equal(normalizeModelPerformance(performance("gpt-99-other", "Other")), null);
});

test("catalog changes during a read and unavailable companions fail closed", async () => {
  let reads = 0;
  const client = new LocalCompanionClient({ fetchImpl: async url => {
    if (url.endsWith("/catalog")) return json(catalog(++reads));
    return json(url.endsWith("/overview") ? overview() : {});
  } });
  await assert.rejects(client.load(), /could not be verified together/u);
  assert.equal(isLocalModel(syntheticId), false);
  assert.equal(localModelDisplayLabel(syntheticId), null);
  const legacy = overview();
  delete legacy.pricing.catalogManifest;
  const old = new LocalCompanionClient({ fetchImpl: async url => url.endsWith("/catalog")
    ? new Response("{}", { status: 404 }) : json(url.endsWith("/overview") ? legacy : {}) });
  assert.equal((await old.load()).localModelCatalog, null);
  assert.equal(isLocalModel("gpt-6.1-terra"), true);
});

test("a stable new catalog cannot authorize an older or incomplete accounting stamp", async () => {
  installLocalModelCatalog(catalog(1));
  for (const change of [
    p => { p.catalogManifest = { version: 1, digest: "1".padStart(64, "0") }; },
    p => { p.registryVersion = "different"; },
    p => { p.registryObservedAt = "2020-01-01T00:00:00.000Z"; },
    p => { delete p.catalogManifest; },
    p => { p.catalogManifest.extra = true; },
  ]) {
    const old = overview(2);
    change(old.pricing);
    const client = new LocalCompanionClient({ fetchImpl: async url =>
      json(url.endsWith("/catalog") ? catalog(2) : url.endsWith("/overview") ? old : {}) });
    await assert.rejects(client.load(), /could not be verified together/u);
    assert.equal(isLocalModel(syntheticId), true);
    assert.equal(formatModelName(syntheticId), syntheticLabel);
  }
});

test("catalog failures cannot install a compiled fallback for remote prices", async () => {
  for (const response of [
    () => new Response("{}", { status: 404 }),
    () => new Response("{}", { status: 500 }),
    () => json({}),
    () => { throw new Error("offline"); },
  ]) {
    const client = new LocalCompanionClient({ fetchImpl: async url =>
      url.endsWith("/catalog") ? response() : json(url.endsWith("/overview") ? overview(2) : {}) });
    await assert.rejects(client.load(), /could not be verified together/u);
  }
  const failed = new LocalCompanionClient({ fetchImpl: async url =>
    url.endsWith("/catalog") ? new Response("{}", { status: 500 }) : json({}) });
  await assert.rejects(failed.load(), /could not be verified together/u);
});

test("compiled-equivalent label updates reuse the accounting stamp and detect presentation races", async () => {
  const equivalent = catalog(3);
  equivalent.active.equivalence = "compiled_equivalent";
  equivalent.models = equivalent.models.filter(row => row.id !== syntheticId);
  const pricing = { registryVersion: equivalent.active.registryVersion,
    registryObservedAt: equivalent.active.registryObservedAt };
  const source = { ...overview(3), pricing, accounting: {} };
  const relabelled = structuredClone(equivalent);
  relabelled.models.find(row => row.id === "gpt-6.1-terra").label = "GPT-6.1 Terra Updated";
  assert.notEqual(localCatalogIdentity(equivalent), localCatalogIdentity(relabelled));
  let reads = 0;
  const racing = new LocalCompanionClient({ fetchImpl: async url =>
    json(url.endsWith("/catalog") ? (++reads === 1 ? equivalent : relabelled)
      : url.endsWith("/overview") ? source : {}) });
  await assert.rejects(racing.load(), /could not be verified together/u);
  const stable = new LocalCompanionClient({ fetchImpl: async url =>
    json(url.endsWith("/catalog") ? relabelled : url.endsWith("/overview") ? source : {}) });
  assert.equal((await stable.load()).localModelCatalog.active.equivalence, "compiled_equivalent");
  assert.equal(formatModelName("gpt-6.1-terra"), "GPT-6.1 Terra Updated");
});

test("superseded loads cannot restore an earlier catalog", async () => {
  let release, first = true;
  const gate = new Promise(resolve => { release = resolve; });
  const client = new LocalCompanionClient({ fetchImpl: async url => {
    if (url.endsWith("/overview") && first) { first = false; await gate; return json(overview(2)); }
    return json(url.endsWith("/catalog") ? catalog(2) : url.endsWith("/overview") ? overview(2) : {});
  } });
  const earlier = client.load();
  const later = await client.load();
  assert.equal(later.localModelCatalog.active.manifestVersion, 2);
  release();
  await assert.rejects(earlier, /superseded/u);
  assert.equal(isLocalModel(syntheticId), true);
});

test("direct normalization retains bundled behavior after clearing the catalog", () => {
  const result = normalizeDashboardPayload(overview());
  assert.deepEqual(result.accounting.modelUsage.map(row => row.model), ["gpt-6.1-terra"]);
});

test("poll status distinguishes checking, latest contact, failure and incompatible saved state", () => {
  const feed = catalog().feed;
  assert.equal(localCatalogFeedMessage(feed), "enabled");
  feed.lastSuccessAt = "2026-12-01T12:00:00.000Z";
  feed.counters.signatureInvalid = 1;
  assert.equal(localCatalogFeedMessage(feed), "checked");
  assert.match(formatLocal(feed.lastSuccessAt, { includeYear: true }), /2026/u);
  feed.consecutiveFailures = 1;
  assert.equal(localCatalogFeedMessage(feed), "failed");
  feed.lastAttemptAt = "2026-12-01T18:00:00.000Z";
  assert.equal(localCatalogFeedMessage(feed), "failedAt");
  assert.equal(localCatalogFeedMessage({ ...feed, state: "checking" }), "checking");
  assert.equal(localCatalogFeedMessage({ ...feed, state: "read_only" }), "unavailable");
  assert.equal(localCatalogFeedMessage({ ...feed, state: "read_only", reason: "state_newer" }), "newer");
  assert.equal(localCatalogFeedMessage({ ...feed, state: "disabled" }), "disabled");
});

test("catalog status messages resolve in every shipped locale", () => {
  const keys = ["title", "source.compiled", "source.bundled", "source.fetched", "registry",
    "feed.disabled", "feed.unavailable", "feed.failed", "feed.enabled", "feed.newer", "feed.checking",
    "feed.failedAt", "feed.checked", "candidate", "pending", "unavailable"];
  for (const locale of SUPPORTED_LOCALES) {
    for (const suffix of keys) {
      const key = `catalog.${suffix}`;
      const text = translate(key, { version: "12", date: "DATE" }, locale);
      assert.notEqual(text, key, `${locale}: ${key}`);
      if (["feed.failedAt", "feed.checked", "pending", "registry"].includes(suffix)) assert.match(text, /DATE/u);
      if (["candidate", "pending", "registry"].includes(suffix)) assert.match(text, /12/u);
      assert.doesNotMatch(text, /\{(?:version|date)\}/u);
    }
  }
});
