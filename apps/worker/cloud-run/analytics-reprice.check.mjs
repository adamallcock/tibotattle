/** Content-free synthetic CLI checks. No database, provider, or credential calls. */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { ANALYTICS_REFRESH_USAGE } from "./analytics-refresh.mjs";
import {
  ANALYTICS_REPRICE_LIMITS, ANALYTICS_REPRICE_REFUSALS, ANALYTICS_REPRICE_USAGE,
  ANALYTICS_CURRENT_CORRECTION_REFUSALS,
  analyticsRepriceFailureReceipt, parseAnalyticsRepriceArguments, runAnalyticsReprice,
} from "./analytics-reprice.mjs";
import { ANALYTICS_CATALOG_REFUSAL_CODES, analyticsCatalogModulesFrom } from "./analytics-refresh-catalog.mjs";

const HASH = "a".repeat(64), REGISTRY = "b".repeat(64);
const RUN = "12345678-1234-4234-8234-123456789abc";
const ARGS = ["--mode=plan", "--schema=synthetic_reprice", "--from-day=2026-01-01",
  "--through-day=2026-01-02", "--max-days=2", "--max-members=4", "--max-input-bytes=1024"];
const EXECUTE = ["--mode=execute", ...ARGS.slice(1), `--run-id=${RUN}`, `--expected-plan-sha256=${HASH}`];
const LOCAL = { PG_TEST_HOST: "127.0.0.1", PG_TEST_PORT: "55433" };
const PRODUCTION = { ANALYTICS_REFRESH_TARGET: "production", CLOUD_RUN_JOB: "analytics-production",
  CLOUD_RUN_TASK_INDEX: "0", CLOUD_RUN_TASK_COUNT: "1", PRIMARY_SCHEMA: "primary",
  PRIMARY_INSTANCE_CONNECTION_NAME: "example-project:europe-west2:primary",
  PRIMARY_DATABASE: "primary", POSTGRES_IAM_USER: "operator@example-project.iam.gserviceaccount.com",
  ANALYTICS_V2_MEMORY_BUDGET_MIB: "10752" };
const stamp = { kernel: { kernelId: 13, priceRegistrySha256: REGISTRY }, manifestVersion: 1 };
const COMPILED_GUARD = { manifestVersion: 1, manifestDigest: null };
const IMPLICIT_PIN = { mode: "latest_verified", version: null };
/** The D2 selection a synthetic store returns: compiled (nothing active), or a stored manifest. */
const COMPILED_SELECTION = Object.freeze({ tablesPresent: true, pinEventNo: null, pin: IMPLICIT_PIN, resolvedVersion: null,
  manifestVersion: 1, manifestDigest: null, compiledReason: "no_active_manifest", source: "compiled", verified: null,
  registrySha256: null });
const MANIFEST_DIGEST = "4".repeat(64);
const MANIFEST_SELECTION = Object.freeze({ ...COMPILED_SELECTION, pinEventNo: 3, pin: { mode: "pinned", version: 2 },
  resolvedVersion: 2, manifestVersion: 2, manifestDigest: MANIFEST_DIGEST, compiledReason: null, source: "manifest",
  verified: { manifest: {} } });
class SyntheticStoreError extends Error { constructor(code) { super(code); this.code = code; } }
class SyntheticPinGuardError extends Error { constructor(code, phase) { super(code); this.code = code; this.phase = phase; } }
const refusals = () => Object.fromEntries(ANALYTICS_REPRICE_REFUSALS.map(key => [key, 0]));
function planResult() {
  return { schema: "analytics-v2-reprice-plan-v1", status: "planned", planSha256: HASH,
    counts: { heads: 2, members: 4, inputBytes: 500 }, caps: { heads: false, members: false, inputBytes: false },
    target: { kernelId: 13, manifestVersion: 1, registrySha256: REGISTRY, pricingMethodVersion: "v0.5" } };
}
function executionResult() {
  return { schema: "analytics-v2-reprice-execution-v1", status: "complete", planSha256: HASH,
    counts: { planned: 2, changed: 1, equivalent: 1, unchanged: 0, refused: 0, contributionVersions: 4 },
    refusals: refusals(), replayed: false };
}
function fixture({ plan = async () => planResult(), execute = async () => executionResult(),
  close = async () => {}, contract = {}, store = {}, selection = COMPILED_SELECTION, selectionError = null,
  catalogRequest } = {}) {
  const calls = [], pool = { synthetic: true }, connector = { synthetic: true };
  const modules = { reprice: {
    async planAnalyticsV2Reprice(actual, options) { assert.equal(actual, pool); calls.push(["plan", options]); return plan(options); },
    async executeAnalyticsV2Reprice(actual, options) { assert.equal(actual, pool); calls.push(["execute", options]); return execute(options); },
  }, contract: { ANALYTICS_V2_REPRICE_LIMITS: { ...ANALYTICS_REPRICE_LIMITS },
    validAnalyticsV2RepriceBounds: bounds => bounds, ...contract },
  store: { resolveAnalyticsV2Kernel: () => stamp.kernel, analyticsV2BundledKernelIdentity: () => ({}),
    analyticsV2RunStamp: (kernel, catalog) => ({ ...stamp, kernel, manifestVersion: catalog.manifestVersion }),
    analyticsV2BundledPricer: () => ({ pricingMethodVersion: "v0.5" }),
    analyticsV2ProcessPriceRegistry: async () => ({ registrySha256: REGISTRY, registryVersion: "synthetic-v1",
      pricingMethodVersion: "v0.5" }), ...store } };
  // S-BIND: the catalog modules an unbundled run injects, composed by the bootstrap's own composer; the
  // kernel is the store's (one registry), and the D2 selection is the synthetic store's.
  const catalogModules = analyticsCatalogModulesFrom({
    read: {
      async readCatalogSelectionFromPool(options) {
        assert.equal(options.pool, pool);
        calls.push(["select", options.trustedKeys.map(({ keyId }) => keyId)]);
        if (selectionError !== null) throw selectionError;
        return selection;
      },
      async readCatalogSelectionIdentity() { return selection; },
      catalogKeyChannelForTarget: (target) => target ?? "staging",
      catalogPinGuardRefusal: () => null,
      CatalogPinGuardError: SyntheticPinGuardError,
      CatalogStoreError: SyntheticStoreError,
    },
    keys: { catalogTrustedKeys: (channel) => [{ keyId: `synthetic-${channel}`, publicKey: "AA" }] },
    kernel: { analyticsV2BundledKernelIdentity: () => modules.store.analyticsV2BundledKernelIdentity(),
      resolveAnalyticsV2Kernel: (identity) => modules.store.resolveAnalyticsV2Kernel(identity) },
  });
  return { calls, modules, run: (argv = ARGS, env = LOCAL) => runAnalyticsReprice({ argv, env,
    dependencies: { modules, catalogModules, ...(catalogRequest === undefined ? {} : { catalogRequest }),
      wallClock: () => Date.parse("2026-10-09T12:00:00Z"),
      createConnector() { calls.push(["connector"]); return connector; },
      async createPool(database, options) { calls.push(["pool", database, options]); return pool; },
      async closeResources(resources) { calls.push(["close", resources]); await close(resources); },
    } }) };
}
const rejectsCode = code => error => {
  assert.equal(error.code, code);
  assert.doesNotMatch(JSON.stringify(analyticsRepriceFailureReceipt(error)), /sentinel|SELECT|owner|stack|detail|password|\/private\//u);
  return true;
};

test("arguments require an explicit mode, range and every bound; help is standalone", () => {
  assert.deepEqual(parseAnalyticsRepriceArguments(["--help"]), { help: true });
  assert.equal(parseAnalyticsRepriceArguments(ARGS).mode, "plan");
  for (const argv of [[], ["--help", "--mode=execute"], ["-h"], null, [1],
    ...ARGS.map((_, index) => ARGS.filter((__, i) => i !== index)),
    [...ARGS, "--mode=execute"], [...ARGS, "--retry=1"], [...ARGS, "--password=sentinel"]]) {
    assert.throws(() => parseAnalyticsRepriceArguments(argv), rejectsCode("ANALYTICS_V2_REPRICE_ARGUMENT_INVALID"));
  }
});
test("bounds and calendar days fail closed without numeric coercion or rollover", () => {
  for (const [prefix, values] of [
    ["max-days", ["0", "33", "02", "1e1", "Infinity"]],
    ["max-members", ["1001", "-1", "1.5"]], ["max-input-bytes", ["16777217", "9007199254740993", ""]],
    ["from-day", ["2026-02-30", "2026-1-01", "2026-01-03"]],
    ["through-day", ["2025-12-31", "2026-13-01"]], ["schema", ["pg_catalog", "information_schema", "primary;SELECT"]],
  ]) for (const value of values) {
    assert.throws(() => parseAnalyticsRepriceArguments(ARGS.map(arg => arg.startsWith(`--${prefix}=`) ? `--${prefix}=${value}` : arg)),
      rejectsCode("ANALYTICS_V2_REPRICE_ARGUMENT_INVALID"));
  }
});
test("execute requires exact run UUID and plan hash; plan cannot carry execution authorization", () => {
  assert.equal(parseAnalyticsRepriceArguments(EXECUTE).runId, RUN);
  for (const argv of [EXECUTE.slice(0, -1), EXECUTE.filter(arg => !arg.startsWith("--run-id=")),
    EXECUTE.map(arg => arg.startsWith("--run-id=") ? "--run-id=sentinel" : arg),
    EXECUTE.map(arg => arg.startsWith("--expected-plan-sha256=") ? `--expected-plan-sha256=${HASH.toUpperCase()}` : arg),
    [...ARGS, `--run-id=${RUN}`], [...ARGS, `--expected-plan-sha256=${HASH}`]]) {
    assert.throws(() => parseAnalyticsRepriceArguments(argv), rejectsCode("ANALYTICS_V2_REPRICE_ARGUMENT_INVALID"));
  }
});
test("production refuses schema and clock overrides; local clock requires the maintained guard", () => {
  for (const arg of ["--schema=primary", "--now=2026-01-01T00:00:00Z"]) {
    assert.throws(() => parseAnalyticsRepriceArguments([...ARGS.filter(a => !a.startsWith("--schema=")), arg], PRODUCTION),
      rejectsCode("ANALYTICS_V2_REPRICE_ARGUMENT_FORBIDDEN"));
  }
  assert.throws(() => parseAnalyticsRepriceArguments([...ARGS, "--now=2026-01-01T00:00:00Z"]), rejectsCode("ANALYTICS_V2_TEST_CLOCK_FORBIDDEN"));
  const env = { ...LOCAL, ANALYTICS_V2_TEST_CLOCK: "1" };
  for (const now of ["2026-02-30T00:00:00Z", "2026-01-01", "2026-01-01T24:00:00Z", "2026-01-01T00:00:00+00:00", "1969-12-31T23:59:59Z"]) {
    assert.throws(() => parseAnalyticsRepriceArguments([...ARGS, `--now=${now}`], env), rejectsCode("ANALYTICS_V2_REPRICE_ARGUMENT_INVALID"));
  }
});
test("plan calls only the read-only API and emits a closed detached receipt", async () => {
  const result = planResult(), f = fixture({ plan: async () => result });
  const receipt = await f.run();
  assert.deepEqual(f.calls.map(call => call[0]), ["pool", "select", "plan", "close"]);
  assert.deepEqual(f.calls[1][1], ["synthetic-staging"], "the code-pinned keys of the channel (no target: staging)");
  assert.deepEqual(f.calls[2][1], { schema: "synthetic_reprice", bounds: parseAnalyticsRepriceArguments(ARGS).bounds, stamp,
    catalogGuard: COMPILED_GUARD });
  assert.deepEqual(Object.keys(receipt).sort(), ["catalog", "clock", "kernel", "mode", "now", "result", "schemaVersion", "status", "target"]);
  assert.deepEqual(receipt.catalog, { source: "compiled", manifestVersion: 1, manifestDigest: null, pin: IMPLICIT_PIN,
    pinEventNo: null, compiledReason: "no_active_manifest", registrySha256: REGISTRY });
  assert.equal(receipt.result.status, "planned");
  result.counts.heads = 0;
  assert.equal(receipt.result.counts.heads, 2);
  assert.doesNotMatch(JSON.stringify(receipt), /synthetic_reprice|example-project|password|SELECT|ownerDigest/u);
});
test("execute forwards exactly reviewed authorization, bounds, stamp and guarded clock once", async () => {
  const f = fixture();
  const receipt = await f.run([...EXECUTE, "--now=2026-01-01T00:00:00Z"], { ...LOCAL, ANALYTICS_V2_TEST_CLOCK: "1" });
  assert.deepEqual(f.calls.map(call => call[0]), ["pool", "select", "execute", "close"]);
  assert.deepEqual(f.calls[2][1], { schema: "synthetic_reprice", bounds: parseAnalyticsRepriceArguments(ARGS).bounds,
    stamp, catalogGuard: COMPILED_GUARD, runId: RUN, expectedPlanSha256: HASH, nowMs: Date.parse("2026-01-01T00:00:00Z") });
  assert.equal(receipt.clock, "test");
  assert.equal(receipt.result.status, "complete");
});
test("production reuses protected IAM configuration with no new credential seam", async () => {
  const f = fixture();
  const receipt = await f.run(ARGS.filter(arg => !arg.startsWith("--schema=")), PRODUCTION);
  assert.equal(receipt.target, "production");
  assert.deepEqual(f.calls.map(call => call[0]), ["connector", "pool", "select", "plan", "close"]);
  assert.equal(f.calls[1][1].kind, "cloud-sql");
  assert.equal(f.calls[1][1].iamUser, "operator@example-project.iam");
  // S-BIND: a production target reads the pin with production's code-pinned keys.
  assert.deepEqual(f.calls[2][1], ["synthetic-production"]);
  assert.equal(f.calls[3][1].schema, "primary");
  assert.doesNotMatch(JSON.stringify(receipt), /example-project|operator|instanceConnectionName/u);
});
test("unsafe environment/context/remote targets fail before a connection", async () => {
  for (const env of [{ ...LOCAL, PG_TEST_HOST: "remote.invalid" },
    { ...PRODUCTION, GOOGLE_APPLICATION_CREDENTIALS: "/private/sentinel" },
    { ...PRODUCTION, NODE_OPTIONS: "--require=sentinel" }, { ...PRODUCTION, CLOUD_RUN_TASK_COUNT: "2" },
    { ...PRODUCTION, PGOPTIONS: "sentinel" }]) {
    const f = fixture();
    await assert.rejects(f.run(ARGS.filter(arg => !arg.startsWith("--schema=")), { PRIMARY_SCHEMA: "synthetic_reprice", ...env }));
    assert.deepEqual(f.calls.map(call => call[0]), ["close"]);
  }
});
test("an unregistered kernel fails before connection; drifting domain caps before any plan or execute", async () => {
  // S-BIND: the kernel is resolved with the catalog modules, before any connection.
  const unregistered = fixture({ store: { resolveAnalyticsV2Kernel() { throw new Error("sentinel"); } } });
  await assert.rejects(unregistered.run(), (error) => {
    assert.deepEqual(analyticsRepriceFailureReceipt(error), { schemaVersion: "analytics-reprice-receipt-v1",
      status: "failed", code: "ANALYTICS_V2_KERNEL_UNREGISTERED", phase: "catalog-modules" });
    return true;
  });
  assert.deepEqual(unregistered.calls.map(call => call[0]), ["close"]);
  // The domain modules load only after the catalog is bound (they evaluate the kernels), so a cap drift is
  // refused after the connection and the pin read, never reaching a plan or an execute.
  const drift = fixture({ contract: { ANALYTICS_V2_REPRICE_LIMITS: { ...ANALYTICS_REPRICE_LIMITS, members: 2000 } } });
  await assert.rejects(drift.run(), rejectsCode("ANALYTICS_V2_REPRICE_MODULES_UNAVAILABLE"));
  assert.deepEqual(drift.calls.map(call => call[0]), ["pool", "select", "close"]);
});
test("plan refuses raw fields, malformed counts, wrong target and exceeding reviewed caps", async () => {
  for (const mutate of [result => { result.ownerDigest = "sentinel"; }, result => { result.counts.heads = "2"; },
    result => { result.counts.members = 5; }, result => { result.target.kernelId = 12; },
    result => { result.target.registrySha256 = HASH; }, result => { result.target.pricingMethodVersion = "sentinel with private spaces"; },
    result => { result.target.pricingMethodVersion = "v0.6"; }, result => { result.caps.inputBytes = 1; }]) {
    const result = planResult(); mutate(result);
    const f = fixture({ plan: async () => result });
    await assert.rejects(f.run(), rejectsCode("ANALYTICS_V2_REPRICE_RECEIPT_INVALID"));
    assert.equal(f.calls.at(-1)[0], "close");
  }
});
test("a capped read-only plan remains explicitly capped without claiming execution", async () => {
  const result = planResult(); result.caps.inputBytes = true; result.counts.inputBytes = 1024;
  const f = fixture({ plan: async () => result });
  const receipt = await f.run();
  assert.equal(receipt.result.caps.inputBytes, true);
  assert.deepEqual(f.calls.map(call => call[0]), ["pool", "select", "plan", "close"]);
});
test("execute validates exact plan binding and outcome/refusal partitions", async () => {
  for (const mutate of [result => { result.planSha256 = REGISTRY; }, result => { result.replayed = "yes"; },
    result => { result.counts.changed = 3; }, result => { result.refusals.owner_set_unavailable = 1; },
    result => { result.refusals.ownerDigest = 0; }, result => { result.counts.refused = -1; },
    result => { result.counts.contributionVersions = 5; }]) {
    const result = executionResult(); mutate(result);
    await assert.rejects(fixture({ execute: async () => result }).run(EXECUTE), rejectsCode("ANALYTICS_V2_REPRICE_RECEIPT_INVALID"));
  }
  const result = executionResult(); result.replayed = true;
  assert.equal((await fixture({ execute: async () => result }).run(EXECUTE)).result.replayed, true);
});
test("domain refusal is preserved, raw driver failures are closed, and neither retries", async () => {
  for (const code of ["ANALYTICS_V2_REPRICE_PLAN_CHANGED", "ANALYTICS_V2_REPRICE_SCHEMA_UNAVAILABLE", "private_owner_sentinel", "57014"]) {
    const f = fixture({ execute: async () => { throw Object.assign(new Error("SELECT sentinel password"), { code, detail: "sentinel" }); } });
    await assert.rejects(f.run(EXECUTE), rejectsCode(code.startsWith("ANALYTICS_V2_REPRICE_") ? code : "ANALYTICS_V2_REPRICE_FAILED"));
    assert.deepEqual(f.calls.map(call => call[0]), ["pool", "select", "execute", "close"]);
  }
});
/**
 * A synthetic binding request (the bundled entry's catalog-binding-request.ts):
 * its binder binds the manifest selection and states its stamp facts; its
 * guard rule is the real one's (the facts must name the selection).
 */
function manifestBindingRequest(calls = []) {
  const facts = { manifestVersion: 2, manifestDigest: MANIFEST_DIGEST, registrySha256: "c".repeat(64), registryVersion: "synthetic-v3" };
  return {
    createAnalyticsV2CatalogBinder(process) {
      calls.push(["binder", process]);
      return { async bindCatalog(selection) { calls.push(["bind", selection.manifestVersion]);
        return { mode: "manifest", manifestVersion: 2, manifestDigest: MANIFEST_DIGEST }; },
      transfer() { throw new Error("no Workers"); }, stampFacts: () => facts, compiledPriceCardSource: () => [] };
    },
    analyticsV2CatalogGuardForSelection(selection, binder) {
      const stated = binder.stampFacts();
      if (stated.manifestVersion !== selection.manifestVersion || stated.manifestDigest !== selection.manifestDigest) {
        throw Object.assign(new Error("x"), { code: "ANALYTICS_V2_CATALOG_BIND_STATE" });
      }
      return { manifestVersion: stated.manifestVersion, manifestDigest: stated.manifestDigest };
    },
    async readAnalyticsV2CatalogTestTrustedKeys() { return null; },
  };
}

test("S-BIND: the reprice binds the pinned selection first; a version-2 plan and execute carry its stamp and guard", async () => {
  const calls = [];
  const request = manifestBindingRequest(calls);
  const manifestPlan = () => ({ ...planResult(), target: { ...planResult().target, manifestVersion: 2 } });
  const f = fixture({ plan: async () => manifestPlan(), selection: MANIFEST_SELECTION, catalogRequest: request });
  const receipt = await f.run();
  assert.deepEqual(calls, [["binder", "reprice"], ["bind", 2]]);
  const guard = { manifestVersion: 2, manifestDigest: MANIFEST_DIGEST };
  assert.deepEqual(f.calls[2][1].catalogGuard, guard);
  assert.equal(f.calls[2][1].stamp.manifestVersion, 2);
  assert.deepEqual(receipt.kernel, { kernelId: 13, manifestVersion: 2 });
  assert.deepEqual(receipt.catalog, { source: "manifest", manifestVersion: 2, manifestDigest: MANIFEST_DIGEST,
    pin: { mode: "pinned", version: 2 }, pinEventNo: 3, compiledReason: null, registrySha256: REGISTRY });
  // The same selection without the binding request (an unbundled run): compiled only, refused before any module.
  const unbundled = fixture({ selection: MANIFEST_SELECTION });
  await assert.rejects(unbundled.run(), (error) => {
    assert.deepEqual(analyticsRepriceFailureReceipt(error), { schemaVersion: "analytics-reprice-receipt-v1",
      status: "failed", code: "ANALYTICS_V2_CATALOG_BINDING_UNAVAILABLE", phase: "catalog" });
    return true;
  });
  assert.deepEqual(unbundled.calls.map(call => call[0]), ["pool", "select", "close"]);
  // Binder stamp facts naming another digest than the selection: BIND_STATE, never a plan.
  const other = fixture({ selection: { ...MANIFEST_SELECTION, manifestDigest: "6".repeat(64) },
    catalogRequest: { ...request, createAnalyticsV2CatalogBinder: (process) => ({ ...request.createAnalyticsV2CatalogBinder(process),
      bindCatalog: async () => ({ mode: "manifest", manifestVersion: 2, manifestDigest: "6".repeat(64) }) }) } });
  await assert.rejects(other.run(), rejectsCode("ANALYTICS_V2_CATALOG_BIND_STATE"));
  assert.deepEqual(other.calls.map(call => call[0]), ["pool", "select", "close"]);
  // A binder that reports another catalog than the selection it was given: BIND_STATE in the catalog phase.
  const misreported = fixture({ selection: MANIFEST_SELECTION,
    catalogRequest: { ...request, createAnalyticsV2CatalogBinder: (process) => ({ ...request.createAnalyticsV2CatalogBinder(process),
      bindCatalog: async () => ({ mode: "manifest", manifestVersion: 2, manifestDigest: "7".repeat(64) }) }) } });
  await assert.rejects(misreported.run(), (error) => {
    assert.deepEqual(analyticsRepriceFailureReceipt(error), { schemaVersion: "analytics-reprice-receipt-v1",
      status: "failed", code: "ANALYTICS_V2_CATALOG_BIND_STATE", phase: "catalog" });
    return true;
  });
  // Store faults are the bootstrap's closed codes, in the catalog phase.
  for (const [fault, code] of [[new SyntheticStoreError("CATALOG_STORE_KEY_UNTRUSTED"), "ANALYTICS_V2_CATALOG_KEY_UNTRUSTED"],
    [new SyntheticStoreError("CATALOG_STORE_SCHEMA_UNSUPPORTED"), "ANALYTICS_V2_CATALOG_MANIFEST_UNSUPPORTED"],
    [new Error("SELECT sentinel"), "ANALYTICS_V2_CATALOG_UNAVAILABLE"]]) {
    const failing = fixture({ selectionError: fault });
    await assert.rejects(failing.run(), (error) => {
      assert.deepEqual(analyticsRepriceFailureReceipt(error), { schemaVersion: "analytics-reprice-receipt-v1",
        status: "failed", code, phase: "catalog" });
      return true;
    });
  }
  // Every catalog refusal is a safe code of this Job.
  for (const code of ANALYTICS_CATALOG_REFUSAL_CODES) {
    const failing = fixture({ execute: async () => { throw Object.assign(new Error("SELECT sentinel"), { code }); } });
    await assert.rejects(failing.run(EXECUTE), rejectsCode(code));
  }
});

test("S-PRICE 15: a manifest stamp's result target must carry the process registry; the identity codes are safe codes", async () => {
  const OTHER = "c".repeat(64);
  const manifestPlan = () => ({ ...planResult(), target: { ...planResult().target, manifestVersion: 2, registrySha256: OTHER } });
  const processRegistry = (registrySha256) => ({ analyticsV2ProcessPriceRegistry: async () => ({ registrySha256,
    registryVersion: "synthetic-v3", pricingMethodVersion: "v0.5" }) });
  // S-BIND: a version-2 stamp comes only from a bound manifest selection (a synthetic binding request here).
  const bound = { selection: MANIFEST_SELECTION, catalogRequest: manifestBindingRequest() };
  // Version >= 2: the target is the process registry, whatever the kernel entry's compiled one is.
  const accepted = await fixture({ plan: async () => manifestPlan(), ...bound, store: processRegistry(OTHER) }).run();
  assert.equal(accepted.result.target.registrySha256, OTHER);
  assert.deepEqual(accepted.kernel, { kernelId: 13, manifestVersion: 2 });
  for (const [target, registry, label] of [[REGISTRY, OTHER, "the kernel's compiled registry is not the process's"],
    [OTHER, REGISTRY, "a registry the process does not price with"]]) {
    const result = manifestPlan(); result.target.registrySha256 = target;
    await assert.rejects(fixture({ plan: async () => result, ...bound, store: processRegistry(registry) }).run(),
    rejectsCode("ANALYTICS_V2_REPRICE_RECEIPT_INVALID"), label);
  }
  // Version 1: the target is both the process registry and the kernel entry's.
  await assert.rejects(fixture({ store: processRegistry(OTHER) }).run(), rejectsCode("ANALYTICS_V2_REPRICE_RECEIPT_INVALID"));
  const otherTarget = planResult(); otherTarget.target.registrySha256 = OTHER;
  await assert.rejects(fixture({ plan: async () => otherTarget, store: processRegistry(OTHER) }).run(),
    rejectsCode("ANALYTICS_V2_REPRICE_RECEIPT_INVALID"));
  // A store without the process registry, or with a malformed one, never reaches a plan or an execute
  // (S-BIND: the modules load after the pin read, so the connection and the selection read precede it).
  for (const store of [{ analyticsV2ProcessPriceRegistry: undefined }, processRegistry("sentinel")]) {
    const f = fixture({ store });
    await assert.rejects(f.run(), rejectsCode("ANALYTICS_V2_REPRICE_MODULES_UNAVAILABLE"));
    assert.deepEqual(f.calls.map(call => call[0]), ["pool", "select", "close"]);
  }
  // Every write-identity refusal is a safe code (the catalog guard's included); nothing retries.
  for (const code of ["ANALYTICS_V2_PRICE_IDENTITY_MISMATCH", "ANALYTICS_V2_MANIFEST_PRICES_CONFLICT",
    "ANALYTICS_V2_PRICE_IDENTITY_SCHEMA_UNAVAILABLE", "ANALYTICS_V2_CATALOG_PIN_MOVED",
    "ANALYTICS_V2_CATALOG_STORE_TAMPERED", "ANALYTICS_V2_CATALOG_STORE_UNAVAILABLE"]) {
    const f = fixture({ execute: async () => { throw Object.assign(new Error("SELECT sentinel"), { code }); } });
    await assert.rejects(f.run(EXECUTE), rejectsCode(code));
    assert.deepEqual(f.calls.map(call => call[0]), ["pool", "select", "execute", "close"]);
  }
});
test("cleanup failure refuses success and preserves an earlier operation refusal", async () => {
  const close = async () => { throw new Error("POSTGRES_POOL_CLOSE_FAILED"); };
  await assert.rejects(fixture({ close }).run(), rejectsCode("POSTGRES_POOL_CLOSE_FAILED"));
  await assert.rejects(fixture({ close, execute: async () => { throw Object.assign(new Error("sentinel"), { code: "ANALYTICS_V2_REPRICE_PLAN_CHANGED" }); } }).run(EXECUTE),
    rejectsCode("ANALYTICS_V2_REPRICE_PLAN_CHANGED"));
});
test("native source help/refusal is content-free and requires no TypeScript or database execution", () => {
  const file = new URL("./analytics-reprice.mjs", import.meta.url);
  const help = spawnSync(process.execPath, [file.pathname, "--help"], { encoding: "utf8" });
  assert.equal(help.status, 0); assert.equal(help.stdout, ANALYTICS_REPRICE_USAGE); assert.equal(help.stderr, "");
  const invalid = spawnSync(process.execPath, [file.pathname, "--mode=execute"], { encoding: "utf8" });
  assert.equal(invalid.status, 2); assert.equal(invalid.stdout, "");
  assert.deepEqual(JSON.parse(invalid.stderr), { schemaVersion: "analytics-reprice-receipt-v1", status: "failed", code: "ANALYTICS_V2_REPRICE_ARGUMENT_INVALID" });
  const refresh = spawnSync(process.execPath, [new URL("./analytics-refresh.mjs", import.meta.url).pathname, "--help"], { encoding: "utf8" });
  assert.equal(refresh.status, 0); assert.equal(refresh.stdout, ANALYTICS_REFRESH_USAGE); assert.equal(refresh.stderr, "");
});

const CURRENT = ["--input-source=current-owner-day", "--source-kernel=12"];
function correctionPlan() {
  return { ...planResult(), schema: "analytics-v2-current-correction-plan-v1",
    inputSource: "current-owner-day", sourceKernelId: 12 };
}
function correctionExecution() {
  return { schema: "analytics-v2-current-correction-execution-v1", status: "complete", planSha256: HASH,
    inputSource: "current-owner-day", sourceKernelId: 12,
    counts: { planned: 2, changed: 1, unchanged: 0, refused: 1, contributionVersions: 2,
      currentSourceVersions: 1, archiveSourceVersions: 1 },
    refusals: { ...Object.fromEntries(ANALYTICS_CURRENT_CORRECTION_REFUSALS.map(key => [key, 0])),
      current_source_non_spend_drift: 1 }, replayed: false };
}
function correctionFixture({ plan = async () => correctionPlan(), execute = async () => correctionExecution(), close } = {}) {
  const f = fixture({ close });
  Object.assign(f.modules.reprice, {
    ANALYTICS_V2_CURRENT_CORRECTION_LIMITS: { ...ANALYTICS_REPRICE_LIMITS },
    ANALYTICS_V2_CURRENT_CORRECTION_REFUSALS: [...ANALYTICS_CURRENT_CORRECTION_REFUSALS],
    async planAnalyticsV2CurrentCorrection(_pool, options) { f.calls.push(["correction-plan", options]); return plan(options); },
    async executeAnalyticsV2CurrentCorrection(_pool, options) { f.calls.push(["correction-execute", options]); return execute(options); },
  });
  return f;
}
test("current-source mode requires an explicit paired source kernel and never changes the legacy default", () => {
  const parsed = parseAnalyticsRepriceArguments([...ARGS, ...CURRENT]);
  assert.equal(parsed.inputSource, "current-owner-day"); assert.equal(parsed.sourceKernelId, 12);
  assert.equal(Object.hasOwn(parseAnalyticsRepriceArguments(ARGS), "inputSource"), false);
  for (const flags of [[CURRENT[0]], [CURRENT[1]], ["--input-source=saved-snapshot", CURRENT[1]],
    ...["0", "01", "1e1", "32768", "-1", "sentinel"].map(value => [CURRENT[0], `--source-kernel=${value}`])]) {
    assert.throws(() => parseAnalyticsRepriceArguments([...ARGS, ...flags]),
      { code: "ANALYTICS_V2_REPRICE_ARGUMENT_INVALID" });
  }
});
test("current-source planning and execution dispatch once with source identity and distinct receipts", async () => {
  for (const mode of ["plan", "execute"]) {
    const f = correctionFixture();
    const receipt = await f.run([...(mode === "plan" ? ARGS : EXECUTE), ...CURRENT]);
    assert.deepEqual(f.calls.map(call => call[0]), ["pool", "select", `correction-${mode}`, "close"]);
    assert.equal(f.calls[2][1].sourceKernelId, 12);
    assert.equal(f.calls[2][1].stamp.kernel.kernelId, 13);
    assert.equal(receipt.schemaVersion, "analytics-reprice-receipt-v2");
    assert.equal(receipt.inputSource, "current-owner-day"); assert.equal(receipt.sourceKernelId, 12);
    assert.deepEqual(Object.keys(receipt).sort(), ["catalog", "clock", "inputSource", "kernel", "mode", "now", "result", "schemaVersion", "sourceKernelId", "status", "target"]);
    if (mode === "execute") {
      assert.equal(f.calls[2][1].runId, RUN); assert.equal(f.calls[2][1].expectedPlanSha256, HASH);
      assert.equal(Object.hasOwn(receipt.result.counts, "equivalent"), false);
    }
  }
});
test("current-source contract drift refuses before dispatch and future source kernels refuse before connecting", async () => {
  for (const mutate of [f => { delete f.modules.reprice.planAnalyticsV2CurrentCorrection; },
    f => { f.modules.reprice.ANALYTICS_V2_CURRENT_CORRECTION_LIMITS.events += 1; },
    f => { f.modules.reprice.ANALYTICS_V2_CURRENT_CORRECTION_REFUSALS.pop(); }]) {
    const f = correctionFixture(); mutate(f);
    await assert.rejects(f.run([...ARGS, ...CURRENT]), { code: "ANALYTICS_V2_REPRICE_MODULES_UNAVAILABLE" });
    assert.deepEqual(f.calls.map(call => call[0]), ["pool", "select", "close"]);
  }
  const f = correctionFixture();
  await assert.rejects(f.run([...ARGS, CURRENT[0], "--source-kernel=14"]), { code: "ANALYTICS_V2_REPRICE_INVALID" });
  assert.deepEqual(f.calls.map(call => call[0]), ["close"]);
});
test("current-source receipts reject cross-mode results, raw data and inconsistent source or outcome counts", async () => {
  for (const [mode, make, mutations] of [
    ["plan", correctionPlan, [r => { r.schema = planResult().schema; }, r => { r.sourceKernelId = 11; },
      r => { r.inputSource = "saved-snapshot"; }, r => { r.target.kernelId = 12; },
      r => { r.ownerDigest = "sentinel"; }, r => { r.counts.inputBytes = 1025; }]],
    ["execute", correctionExecution, [r => { r.schema = executionResult().schema; }, r => { r.planSha256 = REGISTRY; },
      r => { r.counts.equivalent = 0; }, r => { r.counts.currentSourceVersions = 3; },
      r => { r.counts.planned = 3; }, r => { r.counts.changed = 0; }, r => { r.refusals.current_source_non_spend_drift = 0; },
      r => { r.refusals.ownerDigest = 0; }, r => { r.sourceKernelId = 13; }]],
  ]) for (const mutate of mutations) {
    const result = make(); mutate(result);
    const f = correctionFixture({ [mode]: async () => result });
    await assert.rejects(f.run([...(mode === "plan" ? ARGS : EXECUTE), ...CURRENT]),
      { code: "ANALYTICS_V2_REPRICE_RECEIPT_INVALID" });
  }
});
test("current-source operation and cleanup failures preserve the source binding without leaking driver details", async () => {
  for (const options of [{ execute: async () => { throw new Error("SELECT private sentinel"); } },
    { close: async () => { throw new Error("SELECT private sentinel"); } }]) {
    const f = correctionFixture(options);
    await assert.rejects(f.run([...EXECUTE, ...CURRENT]), error => {
      const receipt = analyticsRepriceFailureReceipt(error);
      assert.deepEqual(receipt, { schemaVersion: "analytics-reprice-receipt-v2", inputSource: "current-owner-day",
        sourceKernelId: 12, status: "failed", code: "ANALYTICS_V2_REPRICE_FAILED",
        phase: options.close ? "cleanup" : "execute" });
      assert.doesNotMatch(JSON.stringify(receipt), /SELECT|private|sentinel/u);
      return true;
    });
    assert.equal(f.calls.filter(call => call[0] === "correction-execute").length, 1);
  }
});
test("current-source early schema refusals retain a discoverable v2 receipt before modules or connections", async () => {
  for (const schema of [undefined, "pg_catalog", "bad;SELECT sentinel"]) {
    const f = correctionFixture();
    await assert.rejects(f.run([...ARGS.filter(arg => !arg.startsWith("--schema=")), ...CURRENT],
      { ...PRODUCTION, PRIMARY_SCHEMA: schema }), error => {
      assert.deepEqual(analyticsRepriceFailureReceipt(error), { schemaVersion: "analytics-reprice-receipt-v2",
        ...{ inputSource: "current-owner-day", sourceKernelId: 12 }, status: "failed",
        code: "ANALYTICS_V2_REPRICE_ARGUMENT_INVALID", phase: "configuration" });
      return true;
    });
    assert.deepEqual(f.calls, []);
  }
  assert.throws(() => parseAnalyticsRepriceArguments([...ARGS, CURRENT[0], "--source-kernel=12", "--source-kernel=13"]),
    error => analyticsRepriceFailureReceipt(error).schemaVersion === "analytics-reprice-receipt-v1");
});

test("signed-catalog execution requires the exact reviewed manifest digest before dispatch", async () => {
  const options = { selection: MANIFEST_SELECTION, catalogRequest: manifestBindingRequest() };
  const missing = fixture(options);
  await assert.rejects(missing.run(EXECUTE), rejectsCode("ANALYTICS_V2_CATALOG_PIN_MOVED"));
  assert.deepEqual(missing.calls.map(call => call[0]), ["pool", "select", "close"]);
  const changed = fixture(options);
  await assert.rejects(changed.run([...EXECUTE, `--expected-catalog-sha256=${"f".repeat(64)}`]),
    rejectsCode("ANALYTICS_V2_CATALOG_PIN_MOVED"));
  assert.deepEqual(changed.calls.map(call => call[0]), ["pool", "select", "close"]);
  const matched = fixture(options);
  const receipt = await matched.run([...EXECUTE, `--expected-catalog-sha256=${MANIFEST_DIGEST}`]);
  assert.equal(receipt.catalog.manifestDigest, MANIFEST_DIGEST);
  assert.equal(receipt.catalog.registrySha256, REGISTRY);
  assert.deepEqual(matched.calls.map(call => call[0]), ["pool", "select", "execute", "close"]);
  const compiled = fixture();
  await assert.rejects(compiled.run([...EXECUTE, `--expected-catalog-sha256=${MANIFEST_DIGEST}`]),
    rejectsCode("ANALYTICS_V2_CATALOG_PIN_MOVED"));
  for (const argv of [[...ARGS, `--expected-catalog-sha256=${MANIFEST_DIGEST}`], [...EXECUTE, "--expected-catalog-sha256=bad"]]) {
    assert.throws(() => parseAnalyticsRepriceArguments(argv), rejectsCode("ANALYTICS_V2_REPRICE_ARGUMENT_INVALID"));
  }
});
