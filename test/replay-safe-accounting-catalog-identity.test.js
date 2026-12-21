// KC-4b replay-safe accounting cache identity under local catalog contexts
// (src/replay-safe-accounting-cache.js, src/replay-safe-accounting-rebuild-child.js).
//
// A cache carries the identity of the catalog it was built under: compiled
// and compiled-equivalent catalogs keep today's registry pair (and today's
// bytes); every other catalog adds `priceCatalogManifest: {version, digest}`.
// Synthetic and content-free: the index is test/helpers/catalog-local-index-
// fixture.js, manifests derive from this binary's projection of manifest 2
// with invented models and cards, and catalog extensions are injected on.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import { REVIEWED_MODEL_CATALOG } from "@app-usagemonitor/telemetry-contract";

import {
  COMPILED_LOCAL_CATALOG_CONTEXT,
  LocalCatalogContextError,
  withEquivalentManifestStamps,
} from "../src/local-catalog-context.js";
import {
  readLocalCollectorAccountingCacheIdentity,
  serializeLocalCollectorAccountingCache,
  writeLocalCollectorAccountingCache,
} from "../src/local-collector-state.js";
import {
  REPLAY_SAFE_ACCOUNTING_REBUILD_REQUEST_VERSION,
  assertReplaySafeAccountingCache,
  buildReplaySafeAccountingCache,
  buildReplaySafeAccountingPeriod,
  cacheStampIdentity,
  createAccountingPricer,
  decodePlanScopedTimelineRow,
  readReplaySafeAccountingCache,
  refreshReplaySafeAccountingCache,
} from "../src/replay-safe-accounting-cache.js";
import { runReplaySafeAccountingRebuildChild } from "../src/replay-safe-accounting-rebuild-child.js";
import { stableJson } from "../src/storage.js";
import {
  FIXTURE_NOW,
  catalogContextFor,
  catalogTransportFor,
  writeCatalogTokenIndex,
} from "./helpers/catalog-local-index-fixture.js";
import * as fx from "./helpers/catalog-manifest-fixtures.js";

const M2 = fx.manifestTwo();
const M3_RELABELLED = fx.relabelledSuccessor(M2);
const X3 = await fx.extensionSuccessor(M2);
const X3_OTHER = await fx.extensionSuccessor(M2, { model: "gpt-test-catalog-vega" });
const R3 = recognitionExtension(M2);

const M2_CONTEXT = await catalogContextFor(M2, { extensionsEnabled: false });
const M3_CONTEXT = await catalogContextFor(M3_RELABELLED, { extensionsEnabled: false });
const X3_CONTEXT = await catalogContextFor(X3);
const X3_OTHER_CONTEXT = await catalogContextFor(X3_OTHER);
const R3_CONTEXT = await catalogContextFor(R3);

/** A successor that adds one unpriced primary model under the compiled registry. */
function recognitionExtension(previous) {
  const next = fx.relabelledSuccessor(previous);
  next.models.push({
    id: "gpt-test-catalog-lyra",
    label: "GPT Test Catalog Lyra",
    provider: "openai_codex",
    allowanceTrack: "primary",
    pricingStatus: "unpriced",
    priceModelId: null,
    hidden: false,
  });
  // Unpriced models are never public; display still partitions every
  // visible primary model.
  next.display.publicHidden.push("gpt-test-catalog-lyra");
  return next;
}

async function withFixture(t, callback) {
  const directory = await mkdtemp(join(tmpdir(), "catalog-cache-identity-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const fixture = await writeCatalogTokenIndex(join(directory, "local-unified-index-v1.sqlite"));
  return callback({
    directory,
    fixture,
    stateFile: join(directory, "local-collector-state-v1.sqlite"),
    build: (options = {}) => buildReplaySafeAccountingCache({
      sourceMode: "unified",
      expectedGeneration: fixture.expectedGeneration,
      unifiedIndexFile: fixture.indexFile,
      now: () => FIXTURE_NOW,
      ...options,
    }),
    refreshOptions: {
      sourceMode: "unified",
      expectedGeneration: fixture.expectedGeneration,
      unifiedIndexFile: fixture.indexFile,
      now: () => FIXTURE_NOW,
    },
  });
}

function directRequest(fixture, directory, extra = {}) {
  return {
    version: REPLAY_SAFE_ACCOUNTING_REBUILD_REQUEST_VERSION,
    nowMs: FIXTURE_NOW,
    windowDays: 365,
    sourceMode: "unified",
    contextBehavior: "source_native",
    codexHome: directory,
    unifiedIndexFile: fixture.indexFile,
    expectedGeneration: fixture.expectedGeneration,
    declaredSpeedBaselines: [],
    maximumRssBytes: null,
    transitionResourceLimits: null,
    ...extra,
  };
}

async function runDirectChild(directory, name, request) {
  const requestFile = join(directory, `${name}-request.json`);
  const resultFile = join(directory, `${name}-result.json`);
  await writeFile(requestFile, JSON.stringify(request), { mode: 0o600 });
  const envelope = await runReplaySafeAccountingRebuildChild({ requestFile, resultFile });
  return {
    envelope,
    payload: envelope.status === "ok" ? await readFile(resultFile, "utf8") : null,
  };
}

test("the catalog fixtures are the classes these tests rely on", () => {
  assert.equal(M2_CONTEXT.equivalence, "compiled_equivalent");
  assert.equal(M3_CONTEXT.equivalence, "compiled_equivalent");
  assert.equal(X3_CONTEXT.equivalence, "manifest");
  assert.equal(X3_OTHER_CONTEXT.equivalence, "manifest");
  assert.equal(R3_CONTEXT.equivalence, "recognition_extension");
  assert.deepEqual(R3_CONTEXT.cacheIdentity.priceCatalogManifest, { version: 3, digest: fx.payloadDigest(R3) });
  assert.equal(R3_CONTEXT.cacheIdentity.priceRegistryVersion,
    COMPILED_LOCAL_CATALOG_CONTEXT.cacheIdentity.priceRegistryVersion);
});

test("a cache built today stays valid under compiled and compiled_equivalent contexts; bytes equal an in-process build", async (t) => {
  await withFixture(t, async ({ build, stateFile }) => {
    const compiled = await build();
    for (const context of [M2_CONTEXT, M3_CONTEXT]) {
      const equivalent = await build({ catalogContext: context });
      assert.equal(stableJson(equivalent), stableJson(compiled),
        "a compiled-equivalent catalog builds today's exact bytes");
    }
    assert.equal(Object.hasOwn(compiled, "priceCatalogManifest"), false,
      "a compiled-identity cache carries no manifest field at all");
    assert.deepEqual(cacheStampIdentity(compiled), COMPILED_LOCAL_CATALOG_CONTEXT.cacheIdentity);
    await writeLocalCollectorAccountingCache({ stateFile, cache: compiled });
    for (const catalogContext of [COMPILED_LOCAL_CATALOG_CONTEXT, M2_CONTEXT, M3_CONTEXT, undefined]) {
      const read = await readReplaySafeAccountingCache({ stateFile, ...(catalogContext ? { catalogContext } : {}) });
      assert.equal(read.status, "available");
      assert.equal(stableJson(read.cache), stableJson(compiled));
      assert.equal(assertReplaySafeAccountingCache(compiled, catalogContext), compiled);
    }
  });
});

test("a manifest-identity cache is cache_price_registry_outdated under compiled and under another manifest", async (t) => {
  await withFixture(t, async ({ refreshOptions, stateFile }) => {
    const manifestCache = await refreshReplaySafeAccountingCache({
      ...refreshOptions,
      stateFile,
      rebuildIsolation: "in_process",
      catalogContext: X3_CONTEXT,
    });
    assert.deepEqual(manifestCache.priceCatalogManifest, { version: 3, digest: fx.payloadDigest(X3) });
    assert.equal(manifestCache.priceRegistryVersion, X3.compat.registryVersion);
    assert.equal(manifestCache.priceRegistryObservedAt, X3.compat.registryObservedAt);
    for (const catalogContext of [COMPILED_LOCAL_CATALOG_CONTEXT, M2_CONTEXT, X3_OTHER_CONTEXT, R3_CONTEXT]) {
      const read = await readReplaySafeAccountingCache({ stateFile, catalogContext });
      assert.deepEqual(read, { status: "unavailable", errorCode: "cache_price_registry_outdated", cache: null });
      assert.throws(() => assertReplaySafeAccountingCache(manifestCache, catalogContext),
        { code: "cache_invalid" });
    }
    const own = await readReplaySafeAccountingCache({ stateFile, catalogContext: X3_CONTEXT });
    assert.equal(own.status, "available");
    assert.deepEqual(own.cache, manifestCache);

    // A recognition extension keeps the compiled registry pair, so only its
    // manifest stamp tells its cache apart from today's.
    const extensionCache = await refreshReplaySafeAccountingCache({
      ...refreshOptions,
      stateFile,
      rebuildIsolation: "in_process",
      catalogContext: R3_CONTEXT,
    });
    assert.equal(extensionCache.priceRegistryVersion, COMPILED_LOCAL_CATALOG_CONTEXT.cacheIdentity.priceRegistryVersion);
    for (const catalogContext of [COMPILED_LOCAL_CATALOG_CONTEXT, M2_CONTEXT, X3_CONTEXT]) {
      const read = await readReplaySafeAccountingCache({ stateFile, catalogContext });
      assert.equal(read.errorCode, "cache_price_registry_outdated");
    }
    assert.equal((await readReplaySafeAccountingCache({ stateFile, catalogContext: R3_CONTEXT })).status, "available");
  });
});

test("after a release compiles a held manifest, its stamped cache is accepted (equivalentManifestStamps)", async (t) => {
  await withFixture(t, async ({ build, stateFile }) => {
    // A cache stamped with a manifest that is compiled-equivalent on this
    // binary (as a manifest-class cache becomes once a release compiles it).
    const stamp = { version: M3_RELABELLED.version, digest: fx.payloadDigest(M3_RELABELLED) };
    const cache = { ...(await build()), priceCatalogManifest: stamp };
    await writeLocalCollectorAccountingCache({ stateFile, cache });
    const withoutStamp = await readReplaySafeAccountingCache({ stateFile });
    assert.equal(withoutStamp.errorCode, "cache_price_registry_outdated");
    const readContext = withEquivalentManifestStamps(COMPILED_LOCAL_CATALOG_CONTEXT, [stamp]);
    const accepted = await readReplaySafeAccountingCache({ stateFile, catalogContext: readContext });
    assert.equal(accepted.status, "available");
    assert.deepEqual(accepted.cache.priceCatalogManifest, stamp);
    // Stamps mean nothing to a manifest-identity context, and an explicit
    // null stamp is never a valid cache field.
    assert.equal((await readReplaySafeAccountingCache({ stateFile, catalogContext: X3_CONTEXT })).status,
      "unavailable");
    await writeLocalCollectorAccountingCache({ stateFile, cache: { ...cache, priceCatalogManifest: null } });
    assert.equal((await readReplaySafeAccountingCache({ stateFile })).errorCode, "cache_invalid");
  });
});

test("priceCatalogManifest survives serialize, write, read and child transport", async (t) => {
  await withFixture(t, async ({ build, refreshOptions, stateFile }) => {
    const inProcess = await build({ catalogContext: X3_CONTEXT });
    const viaChild = await refreshReplaySafeAccountingCache({
      ...refreshOptions,
      stateFile,
      rebuildIsolation: "subprocess",
      catalogContext: X3_CONTEXT,
    });
    assert.equal(stableJson(viaChild), stableJson(inProcess));
    const database = new DatabaseSync(stateFile, { readOnly: true });
    try {
      const stored = database.prepare("SELECT value_json FROM meta WHERE key = 'accounting_cache'").get().value_json;
      assert.equal(stored, serializeLocalCollectorAccountingCache(inProcess));
      assert.deepEqual(JSON.parse(stored).priceCatalogManifest, { version: 3, digest: fx.payloadDigest(X3) });
    } finally {
      database.close();
    }
    const read = await readReplaySafeAccountingCache({ stateFile, catalogContext: X3_CONTEXT });
    assert.deepEqual(read.cache, viaChild);
    assert.deepEqual(await readLocalCollectorAccountingCacheIdentity({ stateFile }), cacheStampIdentity(viaChild));
  });
});

test("the child restores the catalog and its cache equals the in-process build", async (t) => {
  await withFixture(t, async ({ build, directory, fixture }) => {
    const inProcess = await build({ catalogContext: X3_CONTEXT });
    const { envelope, payload } = await runDirectChild(directory, "manifest",
      directRequest(fixture, directory, { catalog: catalogTransportFor(X3) }));
    assert.equal(envelope.status, "ok");
    assert.equal(payload, serializeLocalCollectorAccountingCache(inProcess));
    assert.equal(envelope.resultSha256, createHash("sha256").update(payload).digest("hex"));
    assert.ok(payload.includes(fx.NOVA_MODEL), "the manifest model is recognised in the child");
  });
});

test("requests without a catalog field build the compiled cache", async (t) => {
  await withFixture(t, async ({ build, directory, fixture }) => {
    const compiled = serializeLocalCollectorAccountingCache(await build());
    for (const [name, extra] of [["absent", {}], ["null", { catalog: null }]]) {
      const { envelope, payload } = await runDirectChild(directory, name, directRequest(fixture, directory, extra));
      assert.equal(envelope.status, "ok");
      assert.equal(payload, compiled);
    }
    // A malformed transport refuses the whole request before any read.
    const transport = catalogTransportFor(X3);
    for (const [name, catalog] of [
      ["extra-key", { ...transport, label: "x" }],
      ["bad-digest", { ...transport, digest: "f".repeat(63) }],
      ["array", []],
    ]) {
      const { envelope } = await runDirectChild(directory, name, directRequest(fixture, directory, { catalog }));
      assert.deepEqual(envelope, { status: "error", code: "accounting_rebuild_subprocess_failed", name: "Error" });
    }
    const mismatched = await runDirectChild(directory, "mismatch", directRequest(fixture, directory, {
      catalog: { payloadText: transport.payloadText, digest: fx.payloadDigest(M2) },
    }));
    assert.deepEqual(mismatched.envelope, { status: "error", code: "transport_digest_mismatch", name: "Error" });
  });
});

test("the parent sends a compiled-identity catalog as no field and any other catalog as its transport", async (t) => {
  await withFixture(t, async ({ refreshOptions, stateFile, directory }) => {
    // A substitute child records the request it was handed.
    const entry = join(directory, "recording-child.mjs");
    const recorded = join(directory, "recorded-request.json");
    await writeFile(entry, `
      import { copyFileSync } from "node:fs";
      copyFileSync(process.argv[2], ${JSON.stringify(recorded)});
      process.stdout.write(JSON.stringify({ status: "error", code: "recorded_only", name: "Error" }) + "\\n", () => process.exit(0));
    `);
    for (const [catalogContext, expected] of [
      [COMPILED_LOCAL_CATALOG_CONTEXT, undefined],
      [M2_CONTEXT, undefined],
      [X3_CONTEXT, catalogTransportFor(X3)],
    ]) {
      await assert.rejects(refreshReplaySafeAccountingCache({
        ...refreshOptions,
        stateFile,
        rebuildIsolation: "subprocess",
        rebuildSubprocessEntry: entry,
        catalogContext,
      }), { code: "recorded_only" });
      const request = JSON.parse(await readFile(recorded, "utf8"));
      assert.deepEqual(request.catalog, expected);
      assert.equal(Object.hasOwn(request, "catalog"), expected !== undefined);
    }
  });
});

test("onCacheWritten fires once, after the durable write, with the written stamp; not on deferral or abort", async (t) => {
  await withFixture(t, async ({ refreshOptions, stateFile }) => {
    const calls = [];
    const cache = await refreshReplaySafeAccountingCache({
      ...refreshOptions,
      stateFile,
      rebuildIsolation: "in_process",
      catalogContext: X3_CONTEXT,
      onCacheWritten: (stamp) => {
        // Synchronously, the durable row already holds this identity.
        const database = new DatabaseSync(stateFile, { readOnly: true });
        try {
          const stored = JSON.parse(database.prepare(
            "SELECT value_json FROM meta WHERE key = 'accounting_cache'",
          ).get().value_json);
          calls.push({ stamp, stored: cacheStampIdentity(stored) });
        } finally {
          database.close();
        }
        throw new Error("a failing hook never changes the outcome");
      },
    });
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0].stamp, cacheStampIdentity(cache));
    assert.deepEqual(calls[0].stored, calls[0].stamp);
    assert.deepEqual(calls[0].stamp.priceCatalogManifest, { version: 3, digest: fx.payloadDigest(X3) });

    // A deferred rebuild retains the prior cache, read under the reads'
    // catalog, and never reports a write.
    const deferredCalls = [];
    const budgetMiss = async () => {
      throw Object.assign(new Error("accounting_transition_rss_limit_exceeded"), {
        code: "accounting_transition_rss_limit_exceeded",
      });
    };
    for (const [retainedCatalogContext, retained] of [[X3_CONTEXT, true], [undefined, false]]) {
      const deferred = await refreshReplaySafeAccountingCache({
        stateFile,
        scan: budgetMiss,
        now: () => FIXTURE_NOW,
        catalogContext: X3_OTHER_CONTEXT,
        ...(retainedCatalogContext ? { retainedCatalogContext } : {}),
        onCacheWritten: (stamp) => deferredCalls.push(stamp),
      });
      assert.equal(deferred.status, "accounting_rebuild_deferred");
      assert.equal(deferred.retained, retained);
    }
    // An abort before publication reports nothing either.
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(refreshReplaySafeAccountingCache({
      ...refreshOptions,
      stateFile,
      rebuildIsolation: "in_process",
      catalogContext: X3_OTHER_CONTEXT,
      signal: controller.signal,
      onCacheWritten: (stamp) => deferredCalls.push(stamp),
    }), (error) => error?.name === "AbortError" || error?.code === "accounting_refresh_aborted");
    assert.deepEqual(deferredCalls, []);
    // The cache on disk is still the one the first refresh wrote.
    assert.deepEqual((await readReplaySafeAccountingCache({ stateFile, catalogContext: X3_CONTEXT })).cache, cache);
  });
});

test("the post-build assert uses the run context", async (t) => {
  await withFixture(t, async ({ build, refreshOptions, stateFile }) => {
    const manifestCache = await build({ catalogContext: X3_CONTEXT });
    assert.throws(() => assertReplaySafeAccountingCache(manifestCache), { code: "cache_invalid" });
    assert.equal(assertReplaySafeAccountingCache(manifestCache, X3_CONTEXT), manifestCache);
    // A refresh under the manifest context publishes rather than refusing
    // its own artifact as cache_invalid.
    const refreshed = await refreshReplaySafeAccountingCache({
      ...refreshOptions,
      stateFile,
      rebuildIsolation: "in_process",
      catalogContext: X3_CONTEXT,
    });
    assert.equal(stableJson(refreshed), stableJson(manifestCache));
  });
});

test("catalog options refuse anything that is not a local catalog context", async (t) => {
  await withFixture(t, async ({ build, refreshOptions, stateFile }) => {
    const notContexts = [
      null,
      {},
      { ...COMPILED_LOCAL_CATALOG_CONTEXT, schemaVersion: "local-catalog-context-v0" },
      catalogTransportFor(X3),
    ];
    for (const catalogContext of notContexts) {
      await assert.rejects(build({ catalogContext }), TypeError);
      await assert.rejects(readReplaySafeAccountingCache({ stateFile, catalogContext }), TypeError);
      await assert.rejects(refreshReplaySafeAccountingCache({ ...refreshOptions, stateFile, catalogContext }), TypeError);
      assert.throws(() => assertReplaySafeAccountingCache({}, catalogContext), TypeError);
    }
    await assert.rejects(refreshReplaySafeAccountingCache({ ...refreshOptions, stateFile, onCacheWritten: "x" }),
      TypeError);
    await assert.rejects(buildReplaySafeAccountingPeriod({
      startAt: "2026-10-01T00:00:00.000Z",
      endAt: "2026-10-02T00:00:00.000Z",
      scan: async () => ({}),
      catalogContext: null,
    }), TypeError);
    assert.ok(new LocalCatalogContextError("transport_invalid") instanceof Error);
  });
});

test("a period supports the catalog card limit and rejects larger provenance", async () => {
  // Compiled models already select more than 32 distinct Standard cards at
  // one instant. New cards and immutable time splits can increase that count.
  const at = "2026-10-05T00:00:00.000Z";
  const nowMs = Date.parse(at) + 60 * 60_000;
  const componentKeys = [
    "input_uncached_tokens", "input_cache_read_tokens", "input_cache_write_tokens",
    "output_text_tokens", "output_reasoning_tokens", "output_combined_tokens",
  ];
  const eventFor = (model, context) => ({
    timestamp: at,
    model,
    totalInputContextTokens: context,
    components: Object.fromEntries(componentKeys.map((key) => [key,
      key === "input_uncached_tokens" ? context : key === "output_text_tokens" ? 10 : 0])),
    componentAvailability: Object.fromEntries(componentKeys.map((key) => [key, true])),
    tierSemantics: { codexSpeedMode: "standard", apiServiceTier: "unknown" },
    surfaceClassification: { surface: "cli_exec", agentScope: "root", lineageDisposition: "standalone" },
  });
  const build = (events) => buildReplaySafeAccountingCache({
    scan: async ({ onUsage }) => {
      for (const event of events) onUsage(structuredClone(event));
      return { diagnostics: {} };
    },
    now: () => nowMs,
  });
  const cardsOf = (cache) => cache.periods.find((period) => period.id === "24h").priceCardIds;
  const pricer = createAccountingPricer();
  const selected = [];
  const seen = [];
  for (const model of REVIEWED_MODEL_CATALOG.filter((row) => row.provider === "openai_codex")) {
    for (const context of [1_000, 400_000]) {
      const event = eventFor(model.id, context);
      const ids = pricer(event, event.components).selectedPriceCardIds ?? [];
      if (ids.length !== 1 || seen.includes(ids[0])) continue;
      seen.push(ids[0]);
      selected.push(event);
      if (seen.length === 33) break;
    }
    if (seen.length === 33) break;
  }
  assert.equal(seen.length, 33, "the compiled catalog alone names more than 32 cards at one instant");

  const cache = await build(selected);
  assert.equal(cardsOf(cache).length, 33);
  assert.equal(assertReplaySafeAccountingCache(cache), cache);
  const row = cache.periods.find((period) => period.id === "24h");
  assert.deepEqual(row.priceCardBreakdown.map((item) => item.priceCardId), row.priceCardIds);
  // Zero-event provenance entries isolate the cardinality boundary while
  // preserving exact cost and event reconciliation.
  const extendTo = (target) => {
    while (row.priceCardIds.length < target) {
      const id = `test-card-${String(row.priceCardIds.length).padStart(4, "0")}`;
      row.priceCardIds.push(id);
      row.priceCardBreakdown.push({ priceCardId: id, events: 0, costUsd: "0" });
    }
    row.priceCardIds.sort();
    row.priceCardBreakdown.sort((a, b) => a.priceCardId < b.priceCardId ? -1 : a.priceCardId > b.priceCardId ? 1 : 0);
  };
  extendTo(4096);
  assert.equal(assertReplaySafeAccountingCache(cache), cache);
  const last = row.priceCardIds.at(-1);
  const item = row.priceCardBreakdown.find((entry) => entry.priceCardId === last);
  row.priceCardIds[row.priceCardIds.length - 1] = item.priceCardId = "z".repeat(160);
  assert.equal(assertReplaySafeAccountingCache(cache), cache, "the manifest's longest card ID is retained");
  row.priceCardIds[row.priceCardIds.length - 1] = item.priceCardId = "z".repeat(161);
  assert.throws(() => assertReplaySafeAccountingCache(cache), { code: "cache_invalid" });
  row.priceCardIds[row.priceCardIds.length - 1] = item.priceCardId = last;
  extendTo(4097);
  assert.throws(() => assertReplaySafeAccountingCache(cache), { code: "cache_invalid" });
});

test("the unified calibration corpus recognises and prices under the build's catalog", async (t) => {
  await withFixture(t, async ({ build, fixture }) => {
    const compiled = await build();
    const manifest = await build({ catalogContext: X3_CONTEXT });
    assert.equal(manifest.weeklyCalibrationInput.source, "unified_index");
    const rows = (cache) => cache.planScopedTimeline.usage.map((row) => decodePlanScopedTimelineRow(row));
    const before = rows(compiled);
    const after = rows(manifest);
    assert.equal(after.length, before.length);
    assert.ok(after.length > 0);
    // The manifest names the exact lowercase token. Its mixed-case variant
    // remains unrecognized even after adoption.
    const novaPerBucket = fixture.rowsByShape.nova / after.length;
    for (const [index, bucket] of after.entries()) {
      // Same events and tokens; the named token's events are now priced.
      assert.equal(bucket.usageEvents, before[index].usageEvents);
      assert.equal(bucket.totalTokens, before[index].totalTokens);
      assert.equal(bucket.pricingCoverage.fullyPricedEvents,
        before[index].pricingCoverage.fullyPricedEvents + novaPerBucket);
      assert.ok(bucket.apiPriceEquivalentUsd > before[index].apiPriceEquivalentUsd);
    }
  });
});
