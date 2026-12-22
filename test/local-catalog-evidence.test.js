// KC-4b model evidence on the local read paths (catalog design D-T, D-B).
//
// `unifiedModelEvidenceColumns` adds a separate `model_evidence` column
// beside the stored `m.model_id`: the guarded token of an unrecognised
// in-grammar declaration, otherwise the stored id. Read paths recognise and
// price the evidence; every key or output goes through the catalog's stored-
// model-key rule, so a raw token never becomes a key. Under the compiled
// catalog every figure is byte-identical to a read without the join, and no
// upload byte changes under any catalog.
//
// Synthetic and content-free: test/helpers/catalog-local-index-fixture.js
// writes invented tokens beside reviewed ids; manifests derive from this
// binary's projection of manifest 2.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { COMPILED_LOCAL_CATALOG_CONTEXT } from "../src/local-catalog-context.js";
import { readLocalUnifiedCompanionProjection } from "../src/local-unified-companion-source.js";
import {
  UNIFIED_MODEL_EVIDENCE_JOIN,
  UNIFIED_MODEL_EVIDENCE_SQL,
  iterateUnifiedWorkUsageFacts,
  openLocalUnifiedIndex,
  unifiedModelEvidenceColumns,
} from "../src/local-unified-index.js";
import { readLocalUnifiedWindowBreakdown } from "../src/local-unified-window-breakdown.js";
import { readLocalWorkUsageSnapshot } from "../src/local-work-usage-source.js";
import {
  buildReplaySafeAccountingCache,
  createAccountingPricer,
  refreshReplaySafeAccountingCache,
} from "../src/replay-safe-accounting-cache.js";
import { stableJson } from "../src/storage.js";
import {
  FIXTURE_CLAUDE,
  FIXTURE_NOVA,
  FIXTURE_NOW,
  FIXTURE_UNNAMED,
  catalogContextFor,
  catalogTransportFor,
  uploadBytes,
  writeCatalogTokenIndex,
} from "./helpers/catalog-local-index-fixture.js";
import * as fx from "./helpers/catalog-manifest-fixtures.js";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const X3 = await fx.extensionSuccessor(fx.manifestTwo());
const X3_CONTEXT = await catalogContextFor(X3);
const DAY_MS = 86_400_000;
const RAW_TOKENS = Object.freeze(["GPT-Test-Catalog-Nova", FIXTURE_UNNAMED, "GPT-5.6-SOL"]);

async function fixtures(t, options = {}) {
  const directory = await mkdtemp(join(tmpdir(), "catalog-evidence-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const fixture = await writeCatalogTokenIndex(join(directory, "local-unified-index-v1.sqlite"), options);
  return { directory, fixture };
}

/** Every read-path output this package changes, under one catalog. */
async function readPathOutputs({ directory, fixture }, context) {
  const projection = await readLocalUnifiedCompanionProjection({
    indexFile: fixture.indexFile,
    nowMs: FIXTURE_NOW,
    includeWorkUsage: true,
    codexHome: directory,
    catalog: context.transport,
  });
  const cache = await buildReplaySafeAccountingCache({
    sourceMode: "unified",
    expectedGeneration: fixture.expectedGeneration,
    unifiedIndexFile: fixture.indexFile,
    now: () => FIXTURE_NOW,
    catalogContext: context,
  });
  const breakdown = await readLocalUnifiedWindowBreakdown({
    indexFile: fixture.indexFile,
    fromMs: FIXTURE_NOW - 30 * DAY_MS,
    toMs: FIXTURE_NOW,
    pricer: createAccountingPricer({ catalog: context }),
  });
  const workSnapshot = await readLocalWorkUsageSnapshot({
    indexFile: fixture.indexFile,
    codexHome: directory,
    fromMs: FIXTURE_NOW - 30 * DAY_MS,
    toMs: FIXTURE_NOW,
    catalog: context.transport,
  });
  const companion = projection.companion;
  const work = Object.fromEntries(Object.entries(projection.workUsage.periods).map(([id, period]) => [
    id,
    Object.values(period.snapshots).map((snapshot) => ({
      cells: snapshot.cells, models: snapshot.models, pricing: snapshot.pricing,
    })),
  ]));
  return {
    companion: {
      usage: companion.usage,
      timeline: { usage: companion.timeline.usage, sparkUsage: companion.timeline.sparkUsage },
      cacheSwitchImpact: companion.cacheSwitchImpact,
      cacheContinuityImpact: companion.cacheContinuityImpact,
      usageEvents: companion.usageEvents,
    },
    work,
    cache: {
      periods: cache.periods,
      timeline: cache.timeline,
      history: cache.history.period,
      stamp: [cache.priceRegistryVersion, cache.priceRegistryObservedAt, cache.priceCatalogManifest ?? null],
    },
    breakdown,
    workSnapshot: {
      cells: workSnapshot.cells, models: workSnapshot.models, pricing: workSnapshot.pricing,
    },
  };
}

test("under the compiled context every DTO, cache and work-usage cell is byte-identical with and without the evidence join", async (t) => {
  const withTokens = await fixtures(t);
  const withoutTokens = await fixtures(t, { withTokens: false });
  const evidence = await readPathOutputs(withTokens, COMPILED_LOCAL_CATALOG_CONTEXT);
  const stored = await readPathOutputs(withoutTokens, COMPILED_LOCAL_CATALOG_CONTEXT);
  assert.equal(stableJson(evidence), stableJson(stored));
  // The fixture is not vacuous: tokens exist and some events are unpriced.
  const all = evidence.companion.usage.find((period) => period.id === "all");
  assert.equal(all.events, withTokens.fixture.usageRows);
  assert.ok(all.pricingCoverage.unpricedEvents > 0);
  assert.ok(evidence.cache.periods.find((period) => period.id === "all").apiPriceEquivalentUsd > 0);
});

test("two distinct unrecognised tokens aggregate into one unknown row; neither appears in any DTO, cache or work-usage key", async (t) => {
  const { directory, fixture } = await fixtures(t);
  for (const context of [COMPILED_LOCAL_CATALOG_CONTEXT, X3_CONTEXT]) {
    const outputs = await readPathOutputs({ directory, fixture }, context);
    const serialized = JSON.stringify(outputs);
    for (const token of RAW_TOKENS) {
      assert.equal(serialized.includes(token), false, `${token} under ${context.equivalence}`);
    }
    const named = context === X3_CONTEXT;
    assert.equal(serialized.includes(FIXTURE_NOVA), named,
      "the manifest's lowercase id appears only where a catalog names it");
    const all = outputs.companion.usage.find((period) => period.id === "all");
    const unknownRow = all.byModel.find((row) => row.model === "unknown");
    // Unnamed, out-of-grammar, missing, the unreviewed case variant and the
    // stored Claude id remain unknown. Only the exact nova spelling can be
    // named by the manifest.
    const expectedUnknown = fixture.rowsByShape.unnamed + fixture.rowsByShape["out-of-grammar"]
      + fixture.rowsByShape.missing + fixture.rowsByShape.claude + fixture.rowsByShape["nova-case"]
      + (named ? 0 : fixture.rowsByShape.nova);
    assert.equal(unknownRow.events, expectedUnknown);
    assert.equal(all.byModel.filter((row) => row.model === "unknown").length, 1);
    const expectedModels = [FIXTURE_CLAUDE, "gpt-5.6-sol", "gpt-5.6-terra", ...(named ? [FIXTURE_NOVA] : []), "unknown"];
    assert.deepEqual(outputs.work.all[0].models, expectedModels);
    assert.deepEqual(outputs.workSnapshot.models, expectedModels);
    // Every read path names the manifest's model exactly when it is named.
    const cacheAll = outputs.cache.periods.find((period) => period.id === "all");
    assert.equal(cacheAll.byModel.some((row) => row.model === FIXTURE_NOVA), named);
    assert.equal(outputs.breakdown.byModel.some((row) => row.model === FIXTURE_NOVA), named);
    assert.equal(all.byModel.some((row) => row.model === FIXTURE_NOVA), named);
  }
});

test("a stored Claude id keeps its work-usage key; a case variant of a compiled id stays m.model_id", async (t) => {
  const { fixture } = await fixtures(t);
  const database = openLocalUnifiedIndex(fixture.indexFile, { readOnly: true });
  try {
    const rows = [...iterateUnifiedWorkUsageFacts(database, {
      fromMs: 0, toMs: FIXTURE_NOW, accountScopeId: 1,
    })].map((row) => [row.model_id, row.model_evidence]);
    const pairs = new Set(rows.map((pair) => JSON.stringify(pair)));
    assert.deepEqual([...pairs].sort(), [
      ["claude-opus-4-8", "claude-opus-4-8"],
      ["gpt-5.6-sol", "gpt-5.6-sol"],
      ["gpt-5.6-terra", "gpt-5.6-terra"],
      ["unknown", "GPT-Test-Catalog-Nova"],
      ["unknown", FIXTURE_NOVA],
      ["unknown", FIXTURE_UNNAMED],
      ["unknown", "unknown"],
    ].map((pair) => JSON.stringify(pair)).sort());
  } finally {
    database.close();
  }
  const { directory } = await fixtures(t);
  for (const catalog of [null, catalogTransportFor(X3)]) {
    const snapshot = await readLocalWorkUsageSnapshot({
      indexFile: fixture.indexFile, codexHome: directory,
      fromMs: FIXTURE_NOW - 30 * DAY_MS, toMs: FIXTURE_NOW, catalog,
    });
    const cellModels = snapshot.cells.map((cell) => JSON.parse(cell.id).at(-1));
    assert.ok(cellModels.includes(FIXTURE_CLAUDE), "the stored Claude id keeps its key");
    const sol = snapshot.cells.filter((cell) => JSON.parse(cell.id).at(-1) === "gpt-5.6-sol");
    assert.equal(sol.length, 1);
    assert.equal(sol[0].events, fixture.rowsByShape.sol + fixture.rowsByShape["sol-case"],
      "the case variant aggregates under the stored compiled id");
  }
});

test("the helper degrades to m.model_id on an index without model_token", () => {
  for (const [name, schema] of [
    ["no token table", `
      CREATE TABLE model(id INTEGER PRIMARY KEY, model_id TEXT NOT NULL UNIQUE, recognition TEXT NOT NULL);
      CREATE TABLE usage_event(event_key INTEGER PRIMARY KEY, model_id INTEGER NOT NULL);`],
    ["no token column", `
      CREATE TABLE model(id INTEGER PRIMARY KEY, model_id TEXT NOT NULL UNIQUE, recognition TEXT NOT NULL);
      CREATE TABLE model_token(id INTEGER PRIMARY KEY, disposition TEXT NOT NULL, token TEXT NOT NULL);
      CREATE TABLE usage_event(event_key INTEGER PRIMARY KEY, model_id INTEGER NOT NULL);`],
  ]) {
    const database = new DatabaseSync(":memory:");
    try {
      database.exec(schema);
      database.exec(`INSERT INTO model VALUES (1, 'unknown', 'unrecognized'), (2, 'gpt-5.6-sol', 'recognized');
        INSERT INTO usage_event VALUES (1, 1), (2, 2);`);
      const columns = unifiedModelEvidenceColumns(database);
      assert.deepEqual(columns, { select: "m.model_id AS model_evidence", join: "" }, name);
      assert.equal(unifiedModelEvidenceColumns(database), columns, "memoised per handle");
      const rows = database.prepare(`SELECT m.model_id, ${columns.select}
        FROM usage_event u JOIN model m ON m.id = u.model_id ${columns.join} ORDER BY u.event_key`).all();
      assert.deepEqual(rows.map((row) => [row.model_id, row.model_evidence]),
        [["unknown", "unknown"], ["gpt-5.6-sol", "gpt-5.6-sol"]]);
    } finally {
      database.close();
    }
  }
  assert.throws(() => unifiedModelEvidenceColumns(null), TypeError);
});

test("local out-of-grammar evidence overrides a stored identity without changing upload projection", () => {
  const database = new DatabaseSync(":memory:");
  try {
    database.exec(`
      CREATE TABLE model(id INTEGER PRIMARY KEY, model_id TEXT NOT NULL, recognition TEXT NOT NULL);
      CREATE TABLE model_token(id INTEGER PRIMARY KEY, disposition TEXT NOT NULL, token TEXT NOT NULL);
      CREATE TABLE usage_event(event_key INTEGER PRIMARY KEY, model_id INTEGER, model_token_id INTEGER);
      INSERT INTO model VALUES (1, 'gpt-5.3-codex-spark', 'recognized'), (2, 'unknown', 'unrecognized');
      INSERT INTO model_token VALUES (1, 'out_of_grammar', ''),
        (2, 'wire_token', 'GPT-5.3-CODEX-SPARK'), (3, 'wire_token', 'gpt-test-catalog-nova'),
        (4, 'wire_token', 'GPT-TEST-CATALOG-NOVA');
      INSERT INTO usage_event VALUES (1, 1, 1), (2, 1, 2), (3, 1, NULL), (4, 2, 3), (5, 2, 4);
    `);
    const columns = unifiedModelEvidenceColumns(database);
    const rows = database.prepare(`SELECT m.model_id, ${columns.select} FROM usage_event u
      JOIN model m ON m.id = u.model_id ${columns.join} ORDER BY u.event_key`).all();
    assert.deepEqual(rows.map((row) => X3_CONTEXT.recognition.safeCodexModel(row.model_evidence)),
      ["unknown", "gpt-5.3-codex-spark", "gpt-5.3-codex-spark", FIXTURE_NOVA, "unknown"]);
    const uploaded = database.prepare(`SELECT ${UNIFIED_MODEL_EVIDENCE_SQL} AS model_evidence
      FROM usage_event u JOIN model m ON m.id = u.model_id ${UNIFIED_MODEL_EVIDENCE_JOIN}
      ORDER BY u.event_key`).all();
    assert.equal(uploaded[0].model_evidence, "gpt-5.3-codex-spark",
      "the frozen upload projection retains its existing stored identity");
  } finally {
    database.close();
  }
});

test("v1.0, v1.1 and v1.2 chunk bytes and digests are identical before and after a manifest switch", async (t) => {
  const { directory, fixture } = await fixtures(t);
  const stateFile = join(directory, "local-collector-state-v1.sqlite");
  const passThroughFromDay = "2026-10-04";
  const before = [null, passThroughFromDay].map((day) => uploadBytes(fixture.indexFile, day));
  // Pass-through days upload the guarded token with provider `unknown`, as
  // before any catalog: the manifest never reaches a chunk builder.
  const v12Days = before[1].map((text) => JSON.parse(text).v12);
  const novaRecords = v12Days.flatMap((day) => day.chunks)
    .flatMap((chunk) => chunk.records ?? []).filter((record) => record.modelId === FIXTURE_NOVA);
  assert.ok(novaRecords.length > 0);
  assert.ok(novaRecords.every((record) => record.provider === "unknown"));

  // The manifest switch: a refresh builds and stamps the accounting cache
  // under the manifest, and every read path reads under it.
  await refreshReplaySafeAccountingCache({
    stateFile,
    sourceMode: "unified",
    expectedGeneration: fixture.expectedGeneration,
    unifiedIndexFile: fixture.indexFile,
    now: () => FIXTURE_NOW,
    catalogContext: X3_CONTEXT,
  });
  await readPathOutputs({ directory, fixture }, X3_CONTEXT);
  const after = [null, passThroughFromDay].map((day) => uploadBytes(fixture.indexFile, day));
  assert.deepEqual(after, before);

  // Structurally: upload projection never reads a catalog or the evidence.
  for (const file of [
    "src/contribution/telemetry-v1-chunks.js",
    "src/local-unified-contribution-attribution.js",
    "src/contribution-incremental-sync.js",
  ]) {
    const source = readFileSync(join(ROOT, file), "utf8");
    for (const forbidden of ["local-catalog-context", "unifiedModelEvidenceColumns", "model_evidence", "mtk."]) {
      assert.equal(source.includes(forbidden), false, `${file} must not use ${forbidden}`);
    }
  }
});
