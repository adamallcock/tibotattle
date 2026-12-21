// KC-4b local repricing end to end: a synthetic index holding a KC-3 token,
// the companion's catalog feed (real state machine, injected test trust,
// bundled synthetic manifests, extensions injected on), the real refresh
// runner and replay-safe rebuild (child process included), and the real
// snapshot and projection readers.
//
// Synthetic and content-free: invented tokens, models and cards; no network,
// no real key, no real corpus.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { createCachedLocalUnifiedProjectionReader } from "../apps/local/server.js";
import { commitLocalCollectorState } from "../src/local-collector-state.js";
import { readLocalCollectorProjection } from "../src/local-collector-projection.js";
import { COMPILED_LOCAL_CATALOG_CONTEXT } from "../src/local-catalog-context.js";
import { buildLocalCompanionSnapshot } from "../src/local-companion-data.js";
import { createLocalCollectorRefreshRunner } from "../src/local-companion-refresh.js";
import { readLocalUnifiedCompanionProjection } from "../src/local-unified-companion-source.js";
import {
  openLocalUnifiedIndex,
  readUnifiedIndexGenerationDescriptor,
} from "../src/local-unified-index.js";
import {
  readReplaySafeAccountingCache,
  refreshReplaySafeAccountingCache,
} from "../src/replay-safe-accounting-cache.js";
import { stableJson } from "../src/storage.js";
import {
  FIXTURE_NOVA,
  FIXTURE_NOW,
  FIXTURE_ROW_SHAPES,
  catalogContextFor,
  catalogTransportFor,
  createTestCatalogFeed,
  writeCatalogTokenIndex,
} from "./helpers/catalog-local-index-fixture.js";
import * as fx from "./helpers/catalog-manifest-fixtures.js";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const KEY = fx.catalogTestKey("catalog-test-repricing");
const M2 = fx.manifestTwo();
const X3 = await fx.extensionSuccessor(M2);
const PRICES_CHANGED = "Official API prices changed";
const COMPILED_IDS = Object.freeze(["gpt-5.6-sol", "gpt-5.6-terra"]);

async function companionFixture(t) {
  const directory = await mkdtemp(join(tmpdir(), "catalog-repricing-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const fixture = await writeCatalogTokenIndex(join(directory, "local-unified-index-v1.sqlite"));
  const database = openLocalUnifiedIndex(fixture.indexFile, { readOnly: true });
  let descriptor;
  try {
    descriptor = readUnifiedIndexGenerationDescriptor(database);
  } finally {
    database.close();
  }
  return {
    directory,
    fixture,
    descriptor,
    stateFile: join(directory, "local-collector-state-v1.sqlite"),
  };
}

/** The production refresh runner over the fixture, with an injected catalog run hook. */
function runnerFor({ fixture, descriptor, stateFile }, {
  beginAccountingCatalogRun,
  rolloutRecordsWritten = 1,
  refreshAccounting = refreshReplaySafeAccountingCache,
} = {}) {
  return createLocalCollectorRefreshRunner({
    stateFile,
    accountingSourceMode: "unified",
    unifiedIndexFile: fixture.indexFile,
    clock: () => FIXTURE_NOW,
    selectAccountObservationSecret: () => ({ loadAccountObservationSecret: null }),
    runCollector: async () => ({
      rolloutRecordsWritten,
      filesDiscovered: 1,
      refresh: { attempted: false, recordWritten: false, errorCode: null },
    }),
    refreshUnifiedIndex: async () => ({ status: "ingested", generation: descriptor }),
    refreshAccounting,
    beginAccountingCatalogRun,
  });
}

/** One companion snapshot built the way the composition root builds it. */
function snapshotUnder({ fixture, stateFile, directory }, catalogContext) {
  return buildLocalCompanionSnapshot({
    root: directory,
    collectorStateFile: stateFile,
    unifiedIndexFile: fixture.indexFile,
    accountingSourceMode: "unified",
    now: () => FIXTURE_NOW,
    collectorProjectionReader: (options) => readLocalCollectorProjection(options.stateFile, options.nowMs, options),
    catalogContext,
  });
}

function usagePeriod(snapshot, id = "all") {
  return snapshot.overview.usage.find((period) => period.id === id);
}

function modelRow(period, model) {
  return period.byModel.find((row) => row.model === model) ?? null;
}

test("compiled: the token stays unknown and unpriced", async (t) => {
  const harness = await companionFixture(t);
  await refreshReplaySafeAccountingCache({
    stateFile: harness.stateFile,
    sourceMode: "unified",
    expectedGeneration: harness.fixture.expectedGeneration,
    unifiedIndexFile: harness.fixture.indexFile,
    now: () => FIXTURE_NOW,
  });
  const snapshot = await snapshotUnder(harness, COMPILED_LOCAL_CATALOG_CONTEXT);
  const serialized = JSON.stringify(snapshot);
  assert.equal(serialized.includes(FIXTURE_NOVA), false);
  assert.equal(serialized.toLowerCase().includes(FIXTURE_NOVA), false);
  const all = usagePeriod(snapshot);
  const unknown = modelRow(all, "unknown");
  assert.ok(unknown.events >= harness.fixture.rowsByShape.nova + harness.fixture.rowsByShape["nova-case"]);
  assert.equal(unknown.apiPriceEquivalentUsd, 0);
  assert.equal(unknown.pricingStatus, "unrecognized");
  assert.equal(snapshot.overview.pricing.registryVersion, COMPILED_LOCAL_CATALOG_CONTEXT.cacheIdentity.priceRegistryVersion);
});

test("after adoption and one refresh, with extensions enabled, the token is recognised and priced and every compiled figure is unchanged", async (t) => {
  const harness = await companionFixture(t);
  // Today's compiled cache and snapshot.
  await refreshReplaySafeAccountingCache({
    stateFile: harness.stateFile,
    sourceMode: "unified",
    expectedGeneration: harness.fixture.expectedGeneration,
    unifiedIndexFile: harness.fixture.indexFile,
    now: () => FIXTURE_NOW,
  });
  const before = await snapshotUnder(harness, COMPILED_LOCAL_CATALOG_CONTEXT);

  // Adoption: the bundled X3 is staged as the candidate; reads stay compiled.
  const { feed } = createTestCatalogFeed({ key: KEY, bundled: [X3], collectorStateFile: harness.stateFile });
  await feed.ready();
  assert.deepEqual(feed.diagnostics().candidate, { manifestVersion: 3, manifestDigest: fx.payloadDigest(X3) });
  assert.equal(feed.readContext(), COMPILED_LOCAL_CATALOG_CONTEXT);

  // One refresh: the production rebuild (isolated child) under the candidate.
  const result = await runnerFor(harness, { beginAccountingCatalogRun: () => feed.beginRun() })();
  assert.equal(result.accounting.refreshStatus, "rebuilt");
  const readContext = feed.readContext();
  assert.equal(readContext.identityKey, `manifest:3:${fx.payloadDigest(X3)}`);
  assert.equal(feed.diagnostics().candidate, null);
  assert.equal(feed.diagnostics().counters.confirmed, 1);

  const after = await snapshotUnder(harness, readContext);
  const beforeAll = usagePeriod(before);
  const afterAll = usagePeriod(after);
  const nova = modelRow(afterAll, FIXTURE_NOVA);
  assert.ok(nova !== null, "the per-model row appears");
  assert.equal(nova.events, harness.fixture.rowsByShape.nova);
  assert.equal(nova.pricingStatus, "priced");
  assert.ok(nova.apiPriceEquivalentUsd > 0);
  for (const id of COMPILED_IDS) {
    assert.equal(stableJson(modelRow(afterAll, id)), stableJson(modelRow(beforeAll, id)), id);
  }
  assert.equal(modelRow(afterAll, "unknown").events, modelRow(beforeAll, "unknown").events - nova.events);
  assert.equal(afterAll.events, beforeAll.events);
  assert.equal(after.overview.pricing.registryVersion, X3.compat.registryVersion);
  // The unified projection's compiled-model figures are unchanged in every period.
  for (const id of ["24h", "7d", "30d", "all"]) {
    for (const model of COMPILED_IDS) {
      assert.equal(stableJson(modelRow(usagePeriod(after, id), model)),
        stableJson(modelRow(usagePeriod(before, id), model)), `${id} ${model}`);
    }
  }
  await feed.close();
});

test("the refresh run commits before reload; no \"Official API prices changed\" warning at any point", async (t) => {
  const harness = await companionFixture(t);
  await refreshReplaySafeAccountingCache({
    stateFile: harness.stateFile,
    sourceMode: "unified",
    expectedGeneration: harness.fixture.expectedGeneration,
    unifiedIndexFile: harness.fixture.indexFile,
    now: () => FIXTURE_NOW,
  });
  const { feed } = createTestCatalogFeed({ key: KEY, bundled: [X3], collectorStateFile: harness.stateFile });
  await feed.ready();
  const readsChecked = [];
  const checkRead = async (label) => {
    const context = feed.readContext();
    const read = await readReplaySafeAccountingCache({ stateFile: harness.stateFile, catalogContext: context });
    assert.equal(read.status, "available", label);
    const snapshot = await snapshotUnder(harness, context);
    assert.equal(JSON.stringify(snapshot).includes(PRICES_CHANGED), false, label);
    readsChecked.push([label, context.identityKey]);
  };
  await checkRead("adopted, before the run");
  const runner = runnerFor(harness, {
    beginAccountingCatalogRun: () => feed.beginRun(),
    refreshAccounting: async (options) => {
      await checkRead("run open, before the durable write");
      const cache = await refreshReplaySafeAccountingCache(options);
      // The rebuild has returned (its write hook already ran); the refresh
      // controller reloads only after the runner returns.
      assert.equal(feed.readContext().identityKey, `manifest:3:${fx.payloadDigest(X3)}`,
        "the candidate is confirmed before the runner returns");
      await checkRead("committed, before reload");
      return cache;
    },
  });
  await runner();
  await checkRead("after reload");
  assert.deepEqual(readsChecked.map(([, key]) => key.split(":")[0]),
    ["compiled", "compiled", "manifest", "manifest"]);
  await feed.close();
});

test("a compiled_equivalent adoption causes no rebuild", async (t) => {
  const harness = await companionFixture(t);
  await refreshReplaySafeAccountingCache({
    stateFile: harness.stateFile,
    sourceMode: "unified",
    expectedGeneration: harness.fixture.expectedGeneration,
    unifiedIndexFile: harness.fixture.indexFile,
    now: () => FIXTURE_NOW,
  });
  const { feed } = createTestCatalogFeed({ key: KEY, bundled: [M2], collectorStateFile: harness.stateFile });
  await feed.ready();
  assert.equal(feed.diagnostics().counters.confirmedEquivalent, 1);
  assert.equal(feed.readContext().equivalence, "compiled_equivalent");
  assert.equal(feed.readContext().identityKey, COMPILED_LOCAL_CATALOG_CONTEXT.identityKey);
  let rebuilds = 0;
  const result = await runnerFor(harness, {
    rolloutRecordsWritten: 0,
    beginAccountingCatalogRun: () => feed.beginRun(),
    refreshAccounting: async () => {
      rebuilds += 1;
      throw new Error("a compiled-equivalent adoption must not rebuild");
    },
  })();
  assert.equal(rebuilds, 0);
  assert.equal(result.accounting.refreshStatus, "reused");
  await feed.close();
});

test("the projection cache key changes with the catalog identity", async () => {
  const calls = [];
  const reader = createCachedLocalUnifiedProjectionReader({
    reader: async (options) => {
      calls.push(options.catalogIdentityKey ?? "compiled");
      return {
        companion: { status: "available", generation: { fingerprint: `generation-v2-${"a".repeat(64)}` } },
        workUsage: { status: "available" },
      };
    },
    validUntil: async ({ nowMs }) => nowMs + 60_000,
    readGeneration: async () => `generation-v2-${"a".repeat(64)}`,
  });
  const base = { mode: "full", nowMs: FIXTURE_NOW, indexFile: "/synthetic/index.sqlite", includeWorkUsage: true };
  const manifest = { ...base, catalog: catalogTransportFor(X3), catalogIdentityKey: `manifest:3:${fx.payloadDigest(X3)}` };
  await reader(base);
  await reader(base);
  assert.deepEqual(calls, ["compiled"], "the same catalog reuses the cached projection");
  await reader(manifest);
  await reader(manifest);
  assert.deepEqual(calls, ["compiled", manifest.catalogIdentityKey]);
  await reader(base);
  assert.deepEqual(calls, ["compiled", manifest.catalogIdentityKey, "compiled"],
    "a projection is never served under another catalog");
  await reader.close();
});

test("a quarantined candidate never changes any read", async (t) => {
  const harness = await companionFixture(t);
  await refreshReplaySafeAccountingCache({
    stateFile: harness.stateFile,
    sourceMode: "unified",
    expectedGeneration: harness.fixture.expectedGeneration,
    unifiedIndexFile: harness.fixture.indexFile,
    now: () => FIXTURE_NOW,
  });
  const before = stableJson(await snapshotUnder(harness, COMPILED_LOCAL_CATALOG_CONTEXT));
  const { feed, storage } = createTestCatalogFeed({ key: KEY, bundled: [X3], collectorStateFile: harness.stateFile });
  await feed.ready();
  const contexts = [];
  const runner = runnerFor(harness, {
    beginAccountingCatalogRun: async () => {
      const run = await feed.beginRun();
      contexts.push(run.context.identityKey);
      return run;
    },
    refreshAccounting: async () => {
      throw Object.assign(new Error("accounting_unified_read_failed"), { code: "accounting_unified_read_failed" });
    },
  });
  for (let strike = 1; strike <= 3; strike += 1) {
    const result = await runner();
    assert.equal(result.accounting.status, "unavailable");
    assert.equal(feed.readContext(), COMPILED_LOCAL_CATALOG_CONTEXT);
    assert.equal(stableJson(await snapshotUnder(harness, feed.readContext())), before, `after strike ${strike}`);
    if (strike < 3) assert.equal(storage.candidateRun().strikes, strike);
  }
  assert.equal(feed.diagnostics().counters.quarantined, 1);
  assert.equal(feed.diagnostics().candidate, null);
  // The next run is pinned to the confirmed (compiled) catalog.
  await runner();
  assert.deepEqual(contexts.map((key) => key.split(":")[0]), ["manifest", "manifest", "manifest", "compiled"]);
  await feed.close();
});

test("collector projection and unified projection agree under a manifest context", async (t) => {
  const harness = await companionFixture(t);
  // The same synthetic events as the index rows, as collector records naming
  // their declared model (out of grammar and missing names stay unknown).
  const declared = {
    sol: "gpt-5.6-sol",
    "sol-case": "GPT-5.6-SOL",
    "terra-legacy": "gpt-5.6-terra",
    claude: "claude-opus-4-8",
    nova: FIXTURE_NOVA,
    "nova-case": "GPT-Test-Catalog-Nova",
    unnamed: "gpt-test-catalog-orbit",
    "out-of-grammar": "unknown",
    missing: "unknown",
  };
  const records = [];
  for (let day = 0; day < 6; day += 1) {
    const quotaAtMs = Date.parse("2026-10-02T00:00:00.000Z") + day * 86_400_000 + 3_600_000;
    for (const [index, shape] of FIXTURE_ROW_SHAPES.entries()) {
      records.push({
        schemaVersion: "0.3",
        kind: "codex_rollout_usage_snapshot",
        observedAt: new Date(quotaAtMs + (index + 1) * 60_000).toISOString(),
        eventKey: `usage-${day}-${shape.name}`,
        model: declared[shape.name],
        totalInputContextTokens: 1_500 * shape.scale + day,
        components: {
          input_uncached_tokens: 1_000 * shape.scale + day,
          input_cache_read_tokens: 500 * shape.scale,
          input_cache_write_tokens: 0,
          output_text_tokens: 100 * shape.scale,
          output_reasoning_tokens: 50 * shape.scale,
          output_combined_tokens: 0,
        },
        tierSemantics: { codexSpeedMode: "standard", apiServiceTier: "unknown" },
        surfaceClassification: { threadSource: "user" },
      });
    }
  }
  await commitLocalCollectorState({ stateFile: harness.stateFile, checkpoint: {}, records, clock: () => FIXTURE_NOW });
  const context = await catalogContextFor(X3);
  const collector = await readLocalCollectorProjection(harness.stateFile, FIXTURE_NOW, {
    summarizeUsageEvents: true,
    catalog: context.transport,
  });
  const unified = await readLocalUnifiedCompanionProjection({
    indexFile: harness.fixture.indexFile,
    nowMs: FIXTURE_NOW,
    catalog: context.transport,
  });
  const comparable = (period) => ({
    events: period.events,
    apiPriceEquivalentUsdExact: period.apiPriceEquivalentUsdExact,
    byModel: period.byModel.map((row) => [row.model, row.events, row.apiPriceEquivalentUsd, row.pricingStatus]),
  });
  const collectorMonth = collector.usage.find((period) => period.id === "30d");
  const unifiedMonth = unified.usage.find((period) => period.id === "30d");
  assert.deepEqual(comparable(collectorMonth), comparable(unifiedMonth));
  assert.ok(collectorMonth.byModel.some((row) => row.model === FIXTURE_NOVA && row.apiPriceEquivalentUsd > 0));
  // Under the compiled catalog both agree too, and neither names the token.
  const compiledCollector = await readLocalCollectorProjection(harness.stateFile, FIXTURE_NOW, { summarizeUsageEvents: true });
  const compiledUnified = await readLocalUnifiedCompanionProjection({ indexFile: harness.fixture.indexFile, nowMs: FIXTURE_NOW });
  assert.deepEqual(comparable(compiledCollector.usage.find((period) => period.id === "30d")),
    comparable(compiledUnified.usage.find((period) => period.id === "30d")));
});

test("read-path modules reach compiled cards and recognition only through the catalog defaults", () => {
  // KC-4b guard (spec R-2): every read path recognises and prices through a
  // catalog context (compiled by default), never through the compiled cards,
  // the registry stamp or the compiled recognition functions directly.
  const readPaths = [
    "src/replay-safe-accounting-cache.js",
    "src/replay-safe-accounting-rebuild-child.js",
    "src/local-companion-usage-model.js",
    "src/local-unified-companion-source.js",
    "src/local-unified-companion-off-main.js",
    "src/local-unified-companion-off-main-worker.js",
    "src/local-collector-projection.js",
    "src/local-collector-projection-off-main.js",
    "src/local-collector-projection-off-main-worker.js",
    "src/local-unified-window-breakdown.js",
    "src/local-work-usage-source.js",
    "src/local-unified-accounting-source.js",
    "src/local-companion-data.js",
    "src/local-companion-refresh.js",
  ];
  const compiledNames = [
    "APP_OFFICIAL_PRICE_CARDS",
    "APP_PRICE_REGISTRY_MANIFEST",
    "COMPILED_LOCAL_PRICE_REGISTRY",
    "COMPILED_CODEX_MODEL_RECOGNITION",
    "recognizedCodexModelId",
    "recognizedExportModelId",
    "codexModelPricingStatus",
    "codexModelAllowanceTrack",
    "codexUsageAllowanceTrack",
    "codexModelApiPriceEquivalentApplicable",
    "REVIEWED_CODEX_MODEL_IDS",
  ];
  for (const file of readPaths) {
    const source = readFileSync(join(ROOT, file), "utf8");
    for (const name of compiledNames) {
      // A method on a catalog's recognition object (`recognition.<name>`) is
      // the catalog-bound call; a bare identifier is the compiled one.
      assert.equal(new RegExp(`(?<![.\\w])${name}\\b`, "u").test(source), false, `${file} names ${name}`);
    }
  }
});
