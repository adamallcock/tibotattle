/** Local, synthetic failure diagnostics: no database or provider calls. */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { createAnalyticsRefreshStatementLedger, createSnapshotReadPool } from "./analytics-refresh-read.mjs";
import { analyticsRefreshFailureReceipt, runAnalyticsRefresh } from "./analytics-refresh.mjs";
import { ANALYTICS_COMPILED_CATALOG_TRANSFER, ANALYTICS_UNBUNDLED_COMPILED_BINDER } from "./analytics-refresh-catalog.mjs";

const SNAPSHOT = "00000003-0000001B-1";
const failure = (code = "57014") => Object.assign(new Error("synthetic-private-error-sentinel"), {
  code, detail: "synthetic-private-detail-sentinel", readFailures: { injected: "synthetic-private-sentinel" },
});
const queryText = (family) => `/* analytics_v2:${family} */ SELECT $1`;
function poolFor(query) {
  return { async connect() { return { query, async release() {} }; } };
}

/**
 * S-BIND: a synthetic catalog module set (analytics-refresh-catalog.mjs
 * resolveAnalyticsCatalogModules), as an unbundled run injects one: the D2
 * selection the store would return, the read-start identity, and the pin rule
 * (a version other than the bound one moved; the real rule is
 * catalog-store-read's catalogPinGuardRefusal, proven on PostgreSQL).
 */
class SyntheticStoreError extends Error {
  constructor(code) { super(code); this.code = code; }
}
class SyntheticPinGuardError extends Error {
  constructor(code, phase) { super(code); this.code = code; this.phase = phase; }
}
const IMPLICIT_PIN = Object.freeze({ mode: "latest_verified", version: null });
const COMPILED_SELECTION = Object.freeze({ tablesPresent: true, pinEventNo: null, pin: IMPLICIT_PIN, resolvedVersion: null,
  manifestVersion: 1, manifestDigest: null, compiledReason: "no_active_manifest", source: "compiled", verified: null,
  registrySha256: null });
function catalogModulesStub({ selection = COMPILED_SELECTION, readError = null, identity = selection, recheckError = null,
  calls = [] } = {}) {
  return {
    async readCatalogSelectionFromPool({ trustedKeys }) {
      calls.push(["select", trustedKeys]);
      if (readError !== null) throw readError;
      return selection;
    },
    async readCatalogSelectionIdentity() {
      calls.push(["recheck"]);
      if (recheckError !== null) throw recheckError;
      return identity;
    },
    catalogKeyChannelForTarget: (target) => target ?? "staging",
    catalogPinGuardRefusal: (resolved, guard) => (resolved.manifestVersion !== guard.manifestVersion
      ? "ANALYTICS_V2_CATALOG_PIN_MOVED" : null),
    CatalogPinGuardError: SyntheticPinGuardError,
    CatalogStoreError: SyntheticStoreError,
    catalogTrustedKeys: (channel) => [{ keyId: `synthetic-${channel}`, publicKey: "AA" }],
    resolveBundledCatalogKernel: () => ({ kernelId: 1 }),
  };
}

test("failed calls preserve exact error identity and successful ledger shape, with closed family and SQLSTATE", async () => {
  let clock = 0;
  const ledger = createAnalyticsRefreshStatementLedger({ clock: () => clock });
  const raw = failure();
  const reads = createSnapshotReadPool(poolFor(async (text) => {
    clock += 7;
    if (text.includes("SELECT")) throw raw;
    return { rows: [] };
  }), SNAPSHOT, { ledger });
  const client = await reads.connect();
  await assert.rejects(client.query(queryText("occurrences.v12_sources"), ["synthetic-bind-sentinel"]), error => error === raw);
  assert.deepEqual(ledger.summary(), { calls: 3, wallMs: 21,
    families: { "snapshot.control": { calls: 3, wallMs: 21, rows: 0, bytes: null } } });
  assert.deepEqual(ledger.failureSummary(), { model: "analytics-refresh-read-failures-v1", calls: 1, wallMs: 7, maxWallMs: 7,
    families: { "occurrences.v12_sources": { calls: 1, wallMs: 7, maxWallMs: 7, sqlStates: { "57014": 1 } } } });
  assert.deepEqual(Object.keys(raw).sort(), ["code", "detail", "readFailures"], "driver error gains no properties");
  await client.release();
});

test("concurrent failures retain every observation, unknown tags and states collapse, and figures stay bounded", async () => {
  const ledger = createAnalyticsRefreshStatementLedger({ clock: () => 1 });
  const reads = createSnapshotReadPool(poolFor(async (text) => {
    if (!text.includes("SELECT")) return { rows: [] };
    await new Promise(resolve => setImmediate(resolve));
    throw failure(text.includes("occurrences.scope") ? "55P03" : "OWNER");
  }), SNAPSHOT, { ledger });
  const clients = await Promise.all(Array.from({ length: 40 }, () => reads.connect()));
  const results = await Promise.allSettled(clients.map((client, i) => client.query(queryText(i < 2 ? "occurrences.scope" : `private_owner_${i}`), ["synthetic-bind-sentinel"])));
  assert.equal(results.filter(result => result.status === "rejected").length, 40);
  const summary = ledger.failureSummary();
  assert.equal(summary.calls, 40);
  assert.deepEqual(Object.keys(summary.families), ["occurrences.scope", "untagged"]);
  assert.equal(summary.families["occurrences.scope"].sqlStates["55P03"], 2);
  assert.equal(summary.families.untagged.sqlStates.other, 38);
  assert.doesNotMatch(JSON.stringify(summary), /private|OWNER|SELECT|sentinel|detail|stack|message/u);
  for (const wallMs of [NaN, Infinity, -1, Number.MAX_VALUE, Number.MAX_VALUE]) ledger.recordFailure("__proto__", wallMs, "__proto__");
  const bounded = ledger.failureSummary();
  assert.equal(bounded.wallMs, Number.MAX_SAFE_INTEGER);
  assert.equal(bounded.maxWallMs, Number.MAX_SAFE_INTEGER);
  assert.equal(Object.keys(bounded.families).length, 2);
  for (const value of [bounded.calls, bounded.wallMs, bounded.maxWallMs]) assert.ok(Number.isSafeInteger(value) && value >= 0);
  await reads.close();
});

test("the diagnostic family mirror covers exactly the reader's closed registry", async () => {
  const owners = await readFile(new URL("../src/analytics-v2/owners.ts", import.meta.url), "utf8");
  const registry = owners.match(/ANALYTICS_V2_STATEMENT_FAMILIES = Object\.freeze\(\[([\s\S]*?)\] as const\)/u)[1];
  const families = [...registry.matchAll(/"([a-z_]+\.[a-z_]+)"/gu)].map(match => match[1]).sort();
  const ledger = createAnalyticsRefreshStatementLedger();
  for (const family of families) ledger.recordFailure(family, 1, "57014");
  assert.deepEqual(Object.keys(ledger.failureSummary().families), families);
  const source = await readFile(new URL("./analytics-refresh-read.mjs", import.meta.url), "utf8");
  const mirror = source.match(/const FAILURE_FAMILIES = new Set\(\[([\s\S]*?)\]\)/u)[1];
  assert.deepEqual([...mirror.matchAll(/"([a-z_]+\.[a-z_]+)"/gu)].map(match => match[1]).sort(), families);
});

test("clock, record, and driver SQLSTATE getter failures never replace a query outcome", async () => {
  const raw = failure();
  for (const mode of ["clock", "recordFailure", "sqlState", "record"]) {
    const boom = () => { throw new Error("synthetic-diagnostic-failure"); };
    const ledger = { clock: mode === "clock" ? boom : () => 0, record: mode === "record" ? boom : () => {},
      recordFailure: mode === "recordFailure" ? boom : () => {} };
    const error = mode === "sqlState" ? Object.defineProperty(failure(), "sqlState", { get: boom }) : raw;
    const reads = createSnapshotReadPool(poolFor(async text => {
      if (text.includes("SELECT") && mode !== "record") throw error;
      return { rows: [{ one: 1 }] };
    }), SNAPSHOT, { ledger });
    const client = await reads.connect();
    if (mode === "record") assert.deepEqual(await client.query("SELECT 1"), { rows: [{ one: 1 }] });
    else await assert.rejects(client.query("SELECT 1"), caught => caught === error);
    await reads.close();
  }
});

test("unavailable initial timing omits successful observations rather than fabricating zero elapsed", async () => {
  const ledger = createAnalyticsRefreshStatementLedger({ clock() { throw new Error("synthetic-clock-unavailable"); } });
  const reads = createSnapshotReadPool(poolFor(async () => ({ rows: [{ one: 1 }] })), SNAPSHOT, { ledger });
  const client = await reads.connect();
  assert.deepEqual(await client.query(queryText("occurrences.scope")), { rows: [{ one: 1 }] });
  assert.deepEqual(ledger.summary(), { calls: 0, wallMs: 0, families: {} });
  assert.equal(ledger.failureSummary(), null);
  await reads.close();
});

function runFixture(stage, { noReadFailure = false, success = false, catalogModules = catalogModulesStub(),
  catalogDays, selectedDays = catalogDays, blockedDay, replayProof, events = [] } = {}) {
  const raw = failure();
  let closed = false;
  const pool = poolFor(async text => {
    if (text.includes("pg_try_advisory_lock")) return { rows: [{ acquired: true }] };
    if (text.includes("pg_advisory_unlock")) return { rows: [{ released: true }] };
    if (text.includes("pg_export_snapshot")) return { rows: [{ snapshot: SNAPSHOT }] };
    if (text.includes("to_regclass")) return { rows: [{ present: false }] };
    if (text.startsWith("/* analytics_v2:") && !success) throw raw;
    return { rows: [] };
  });
  const readCall = async readPool => {
    if (noReadFailure) throw raw;
    const client = await readPool.connect();
    try { await client.query(queryText("occurrences.scope"), ["synthetic-bind-sentinel"]); }
    catch {
      // A-1 recreates driver failures. Attribution must survive in the ledger.
      throw Object.assign(new Error("synthetic-wrapped-message"), { code: "ANALYTICS_V2_READ_STATEMENT_TIMEOUT", sqlState: "57014" });
    } finally { await client.release(); }
  };
  const store = {
    resolveAnalyticsV2Kernel: () => ({}), analyticsV2BundledKernelIdentity: () => ({}),
    analyticsV2RunStamp: (kernel, catalog) => ({ kernel: { kernelId: "synthetic-kernel" }, manifestVersion: catalog.manifestVersion }),
    readAnalyticsV2RefreshState: async () => { events.push("state"); return { cursor: null }; },
    readAnalyticsV2CatalogReplaySource: async (_client, options) => {
      assert.equal(options.schema, "synthetic");
      assert.ok(Number.isSafeInteger(options.nowMs));
      if (replayProof) return replayProof(_client, options);
      assert.deepEqual(options.days, [...catalogDays].sort());
      return "a".repeat(64);
    },
    ...(catalogDays === undefined ? {} : { readAnalyticsV2CatalogRecomputeDays: async (_client, options) => {
      assert.deepEqual(options, { schema: "synthetic", eventNo: "5", limit: 64 });
      return catalogDays;
    } }),
    proveAnalyticsV2PriceTransitions: async () => ({}),
    writeRunOutputs: async (client, outputs, options) => {
      assert.equal(success, true, "failed reads must never write");
      assert.deepEqual(options.catalogGuard, { manifestVersion: 1, manifestDigest: null }, "the write names the bound catalog");
      if (catalogDays !== undefined) {
        assert.deepEqual(options.catalogRecomputeDays, { eventNo: "5", days: [...selectedDays].sort() });
        assert.equal(options.catalogReplaySourceSha256, selectedDays.length ? "a".repeat(64) : undefined);
        assert.equal(options.catalogReplayBudgetBlockedDay, blockedDay);
        if (blockedDay !== undefined) assert.equal(Object.hasOwn(options, "catalogReplaySourceSha256"), false);
      }
      return { state: "complete", runId: "synthetic-run", owners: 0, ownerDays: 0, retainedOwners: 0, refusals: 0,
        publication: { published: 0, unchanged: [], stampOnlyKept: 0, blocked: 0, ownerSets: null }, cursor: null,
        timings: {} };
    },
  };
  const pipeline = {
    read: async ({ pool, catalogDays: days }) => {
      if (catalogDays !== undefined) assert.deepEqual(days, [...selectedDays].sort());
      return stage === "read" ? readCall(pool) : { pool };
    },
    compute: async (inputs, options) => {
      if (!success) return readCall(inputs.pool);
      const client = await inputs.pool.connect();
      try { await client.query(queryText("occurrences.scope")); }
      finally { await client.release(); }
      return { mode: options.mode, nowMs: options.nowMs, revisionSeed: options.revisionSeed };
    },
  };
  const modules = { store, pipeline };
  return { closed: () => closed, run: () => runAnalyticsRefresh({ argv: ["--mode=full", "--schema=synthetic"],
    env: { PG_TEST_HOST: "127.0.0.1", ANALYTICS_V2_MEMORY_BUDGET_MIB: "1024" },
    dependencies: { catalogModules,
      get modules() { events.push("modules"); return modules; },
      heapLimitBytes: 16 * 1024 ** 3, createPool: () => { events.push("pool"); return pool; },
      closeResources: async () => { closed = true; } } }) };
}

for (const stage of ["read", "compute"]) test(`final failed receipt retains family evidence across wrapped ${stage} failure`, async () => {
  const fixture = runFixture(stage);
  await assert.rejects(fixture.run(), error => {
    const receipt = analyticsRefreshFailureReceipt(error);
    assert.deepEqual(Object.keys(receipt).sort(), ["code", "phase", "readFailures", "schemaVersion", "sqlState", "status"]);
    assert.equal(receipt.status, "failed");
    assert.equal(receipt.code, "ANALYTICS_V2_READ_STATEMENT_TIMEOUT");
    assert.equal(receipt.sqlState, "57014");
    assert.equal(receipt.phase, stage);
    assert.equal(receipt.readFailures.calls, 1);
    assert.equal(receipt.readFailures.families["occurrences.scope"].sqlStates["57014"], 1);
    assert.doesNotMatch(JSON.stringify(receipt), /sentinel|wrapped|SELECT|stack|message|detail|injected/u);
    return true;
  });
  assert.equal(fixture.closed(), true);
});

test("a failure without a failed snapshot call keeps the existing receipt keys", async () => {
  const fixture = runFixture("read", { noReadFailure: true });
  await assert.rejects(fixture.run(), error => {
    assert.deepEqual(analyticsRefreshFailureReceipt(error), { schemaVersion: "analytics-refresh-receipt-v1",
      status: "failed", code: "ANALYTICS_V2_REFRESH_FAILED", phase: "read", sqlState: "57014" });
    return true;
  });
  assert.equal(fixture.closed(), true);
  assert.equal(createAnalyticsRefreshStatementLedger().failureSummary(), null);
});


test("a successful refresh preserves the existing receipt and statement summary contracts", async () => {
  const fixture = runFixture("compute", { success: true });
  const receipt = await fixture.run();
  assert.equal(receipt.status, "ok");
  assert.equal(receipt.state, "complete");
  assert.equal(Object.hasOwn(receipt, "readFailures"), false);
  assert.deepEqual(Object.keys(receipt.reads).sort(), ["model", "phaseWallMs", "server", "statements", "unattributedMs"]);
  assert.deepEqual(Object.keys(receipt.reads.statements).sort(), ["calls", "families", "wallMs"]);
  assert.equal(receipt.reads.statements.families["occurrences.scope"].calls, 1);
  assert.deepEqual(Object.keys(receipt.reads.statements.families["occurrences.scope"]).sort(), ["bytes", "calls", "rows", "wallMs"]);
  // S-BIND: the receipt states the catalog the run bound (first-roll safety), content-free.
  assert.deepEqual(receipt.catalog, { source: "compiled", manifestVersion: 1, manifestDigest: null, pin: IMPLICIT_PIN,
    pinEventNo: null, compiledReason: "no_active_manifest" });
  assert.deepEqual(receipt.kernel, { kernelId: "synthetic-kernel", manifestVersion: 1 });
  // S-DELTA D-Δ9: the publication block reports the stamp-only kept count beside the unchanged count.
  assert.deepEqual([receipt.unchanged, receipt.stampOnlyKept], [0, 0]);
  assert.equal(fixture.closed(), true);
});

/** A refused run's content-free line, checked for every leak this file guards. */
function refusedLine(error) {
  const receipt = analyticsRefreshFailureReceipt(error);
  assert.doesNotMatch(JSON.stringify(receipt), /sentinel|SELECT|stack|message|detail|synthetic-staging|AA/u);
  return receipt;
}

test("S-BIND: a catalog store fault is refused with its closed code in the catalog phase, before any kernel module, lock or write", async () => {
  const mapped = { CATALOG_STORE_TAMPERED: "ANALYTICS_V2_CATALOG_STORE_TAMPERED",
    CATALOG_STORE_KEY_UNTRUSTED: "ANALYTICS_V2_CATALOG_KEY_UNTRUSTED",
    CATALOG_STORE_SCHEMA_UNSUPPORTED: "ANALYTICS_V2_CATALOG_MANIFEST_UNSUPPORTED",
    CATALOG_STORE_VERSION_UNKNOWN: "ANALYTICS_V2_CATALOG_VERSION_UNKNOWN",
    CATALOG_PIN_NOT_ACTIVE: "ANALYTICS_V2_CATALOG_PIN_NOT_ACTIVE",
    CATALOG_STORE_UNAVAILABLE: "ANALYTICS_V2_CATALOG_UNAVAILABLE",
    CATALOG_STORE_ARGUMENT_INVALID: "ANALYTICS_V2_CATALOG_UNAVAILABLE" };
  const faults = [...Object.keys(mapped).map((code) => [new SyntheticStoreError(code), mapped[code]]),
    // Not a store error (a driver fault with private text): unavailable, nothing echoed.
    [Object.assign(new Error("synthetic-private-error-sentinel"), { code: "57014", detail: "sentinel" }),
      "ANALYTICS_V2_CATALOG_UNAVAILABLE"]];
  for (const [fault, code] of faults) {
    const events = [];
    const calls = [];
    const fixture = runFixture("read", { success: true, events, catalogModules: catalogModulesStub({ readError: fault, calls }) });
    await assert.rejects(fixture.run(), (error) => {
      assert.deepEqual(refusedLine(error), { schemaVersion: "analytics-refresh-receipt-v1", status: "failed", code,
        phase: "catalog" }, code);
      return true;
    });
    // The selection read used the code-pinned keys of the target's channel (no target: staging).
    assert.deepEqual(calls, [["select", [{ keyId: "synthetic-staging", publicKey: "AA" }]]]);
    assert.deepEqual(events, ["pool"], "no kernel module is loaded and no state is read");
    assert.equal(fixture.closed(), true);
  }
});

test("S-BIND: an unbundled run binds the compiled catalog only: a manifest selection is BINDING_UNAVAILABLE before any kernel module", async () => {
  const manifest = Object.freeze({ ...COMPILED_SELECTION, source: "manifest", manifestVersion: 2, resolvedVersion: 2,
    manifestDigest: "4".repeat(64), compiledReason: null, verified: Object.freeze({ manifest: {} }),
    pin: Object.freeze({ mode: "pinned", version: 2 }), pinEventNo: 2 });
  const events = [];
  const fixture = runFixture("read", { success: true, events, catalogModules: catalogModulesStub({ selection: manifest }) });
  await assert.rejects(fixture.run(), (error) => {
    assert.deepEqual(refusedLine(error), { schemaVersion: "analytics-refresh-receipt-v1", status: "failed",
      code: "ANALYTICS_V2_CATALOG_BINDING_UNAVAILABLE", phase: "catalog" });
    return true;
  });
  assert.deepEqual(events, ["pool"]);
  // The unbundled binder: compiled only, the compiled transfer, no stamp facts and no card source.
  assert.deepEqual(await ANALYTICS_UNBUNDLED_COMPILED_BINDER.bindCatalog(COMPILED_SELECTION),
    { mode: "compiled", manifestVersion: 1, manifestDigest: null });
  await assert.rejects(ANALYTICS_UNBUNDLED_COMPILED_BINDER.bindCatalog(manifest), { code: "ANALYTICS_V2_CATALOG_BINDING_UNAVAILABLE" });
  assert.equal(ANALYTICS_UNBUNDLED_COMPILED_BINDER.transfer(), ANALYTICS_COMPILED_CATALOG_TRANSFER);
  assert.throws(() => ANALYTICS_UNBUNDLED_COMPILED_BINDER.stampFacts(), { code: "ANALYTICS_V2_CATALOG_BINDING_UNAVAILABLE" });
  assert.equal(ANALYTICS_UNBUNDLED_COMPILED_BINDER.compiledPriceCardSource(), null);
});

test("S-BIND: a malformed selection or catalog module set is refused before any kernel module", async () => {
  for (const [catalogModules, code, phase] of [
    [catalogModulesStub({ selection: { ...COMPILED_SELECTION, manifestDigest: "4".repeat(64) } }), "ANALYTICS_V2_CATALOG_UNAVAILABLE", "catalog"],
    [catalogModulesStub({ selection: { ...COMPILED_SELECTION, pin: { mode: "pinned", version: null } } }), "ANALYTICS_V2_CATALOG_UNAVAILABLE", "catalog"],
    [catalogModulesStub({ selection: null }), "ANALYTICS_V2_CATALOG_UNAVAILABLE", "catalog"],
    [{ ...catalogModulesStub(), catalogPinGuardRefusal: undefined }, "ANALYTICS_V2_CATALOG_MODULES_UNAVAILABLE", "catalog-modules"],
    [{ ...catalogModulesStub(), resolveBundledCatalogKernel() { throw Object.assign(new Error("x"), { code: "ANALYTICS_V2_KERNEL_UNREGISTERED" }); } },
      "ANALYTICS_V2_KERNEL_UNREGISTERED", "catalog-modules"],
  ]) {
    const events = [];
    const fixture = runFixture("read", { success: true, events, catalogModules });
    await assert.rejects(fixture.run(), (error) => {
      assert.deepEqual(refusedLine(error), { schemaVersion: "analytics-refresh-receipt-v1", status: "failed", code, phase });
      return true;
    });
    assert.deepEqual(events, phase === "catalog" ? ["pool"] : [], `${code} ${phase}`);
  }
});

test("S-BIND: a pin that moved since the bind ends the run at the read-start recheck, before any read, compute or write", async () => {
  for (const [options, code] of [
    [{ identity: { ...COMPILED_SELECTION, manifestVersion: 2, manifestDigest: "4".repeat(64), compiledReason: null } },
      "ANALYTICS_V2_CATALOG_PIN_MOVED"],
    // The write guard's mapping: a pin on a version not active yet moved; a tampered table is tampering.
    [{ recheckError: new SyntheticStoreError("CATALOG_PIN_NOT_ACTIVE") }, "ANALYTICS_V2_CATALOG_PIN_MOVED"],
    [{ recheckError: new SyntheticStoreError("CATALOG_STORE_TAMPERED") }, "ANALYTICS_V2_CATALOG_STORE_TAMPERED"],
    [{ recheckError: new SyntheticStoreError("CATALOG_STORE_UNAVAILABLE") }, "ANALYTICS_V2_CATALOG_UNAVAILABLE"],
  ]) {
    const events = [];
    const calls = [];
    const fixture = runFixture("read", { success: true, events, catalogModules: catalogModulesStub({ ...options, calls }) });
    await assert.rejects(fixture.run(), (error) => {
      assert.deepEqual(refusedLine(error), { schemaVersion: "analytics-refresh-receipt-v1", status: "failed", code,
        phase: "read" }, code);
      return true;
    });
    assert.deepEqual(calls.map(([name]) => name), ["select", "recheck"]);
    assert.deepEqual(events, ["pool", "modules"], "the recheck precedes the refresh state read");
    assert.equal(fixture.closed(), true);
  }
});

test("a pinned catalog requeues its reviewed days and records the exact event on write", async () => {
  const selection = { ...COMPILED_SELECTION, pinEventNo: 5, pin: { mode: "pinned", version: 1 } };
  const fixture = runFixture("compute", { success: true, catalogModules: catalogModulesStub({ selection }),
    catalogDays: ["2026-09-29", "2026-09-28"] });
  const receipt = await fixture.run();
  assert.equal(receipt.status, "ok");
  assert.equal(receipt.catalog.pinEventNo, 5);
});

const replaySelection = { ...COMPILED_SELECTION, pinEventNo: 5, pin: { mode: "pinned", version: 1 } };
const fairDays = ["2026-09-29", "2026-09-25", "2026-09-28", "2026-09-24", "2026-09-27"];
const budget = () => Object.assign(new Error("synthetic budget"), { code: "ANALYTICS_V2_CATALOG_REPLAY_READ_BUDGET" });

test("catalog proof retries only fair prefixes and writes the matching selected digest", async () => {
  const calls = [];
  let snapshot;
  const fixture = runFixture("compute", { success: true, catalogModules: catalogModulesStub({ selection: replaySelection }),
    catalogDays: fairDays, selectedDays: fairDays.slice(0, 2), replayProof: async (client, options) => {
      snapshot ??= client;
      assert.equal(client, snapshot);
      calls.push([...options.days]);
      if (options.days.length > 2) throw budget();
      return "a".repeat(64);
    } });
  assert.equal((await fixture.run()).status, "ok");
  assert.deepEqual(calls, [5, 2].map(n => fairDays.slice(0, n).sort()));
});

for (const size of [1, 5, 64]) test(`catalog proof blocks only the fair head after exhausting ${size} dates`, async () => {
  const days = Array.from({ length: size }, (_, i) => new Date(Date.UTC(2026, 0, 1 + size - i)).toISOString().slice(0, 10));
  const calls = [];
  const fixture = runFixture("compute", { success: true, catalogModules: catalogModulesStub({ selection: replaySelection }),
    catalogDays: days, selectedDays: [], blockedDay: days[0],
    replayProof: async (_client, options) => { calls.push([...options.days]); throw budget(); } });
  assert.equal((await fixture.run()).status, "ok");
  const counts = [];
  for (let n = size;; n = Math.max(1, Math.floor(n / 2))) {
    counts.push(n);
    if (n === 1) break;
  }
  assert.deepEqual(calls, counts.map(n => days.slice(0, n).sort()));
  assert.equal(fixture.closed(), true);
});

for (const fault of [
  Object.assign(new Error("synthetic source"), { code: "ANALYTICS_V2_CATALOG_REPLAY_SOURCE_UNAVAILABLE" }),
  Object.assign(new Error("synthetic SQL"), { code: "57014", sqlState: "57014" }),
  Object.assign(new Error("synthetic budget"), { code: "ANALYTICS_V2_CATALOG_REPLAY_READ_BUDGET", sqlState: "57014" }),
]) test(`catalog proof propagates nonbudget or SQL failure ${fault.code}`, async () => {
  let calls = 0;
  const fixture = runFixture("compute", { success: true, catalogModules: catalogModulesStub({ selection: replaySelection }),
    catalogDays: fairDays, replayProof: async () => { calls++; throw fault; } });
  await assert.rejects(fixture.run(), error => {
    assert.equal(error.phase, "read");
    assert.equal(error.code, fault.code === "57014" ? "ANALYTICS_V2_REFRESH_FAILED" : fault.code);
    return true;
  });
  assert.equal(calls, 1);
});
