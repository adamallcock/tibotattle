/**
 * Offline checks of the catalog shadow entry (S-OPS E1,
 * analytics-catalog-shadow.mjs): the closed arguments and target rules, the
 * usage text, the phase order (an unregistered kernel and every catalog fault
 * before the bind refuse before the next phase; nothing evaluates a kernel
 * module before the bind), the store-fault and bind-refusal mapping, the
 * read-only snapshot (its exact statements, no lock, rollback on failure),
 * the closed receipt and the binding rule, the content-free failure line,
 * cleanup on every path, and the basename guard.
 *
 * No database, network, provider or credential: the pool, the catalog
 * modules, the reads and the binding request are recording fakes. The report
 * module (src/analytics-v2/catalog-shadow.ts) is the real one, bundled by
 * esbuild with the image's build plugins under the ignored dist/ directory
 * (its TypeScript imports load only through a bundle) and removed afterwards.
 * The built entry over a real catalog store is
 * postgres-test/analytics-catalog-shadow.spec.mjs. Every value is synthetic.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import test, { after, before } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { cloudRunBuildPlugins } from "./node-host-build.mjs";
import { ANALYTICS_CATALOG_REFUSAL_CODES, analyticsCatalogModulesFrom } from "./analytics-refresh-catalog.mjs";
import {
  ANALYTICS_CATALOG_SHADOW_FAILURE_CODES,
  ANALYTICS_CATALOG_SHADOW_MAX_PUBLISHED_DAYS,
  ANALYTICS_CATALOG_SHADOW_PHASES,
  ANALYTICS_CATALOG_SHADOW_RECEIPT_KEYS,
  ANALYTICS_CATALOG_SHADOW_RECEIPT_VERSION,
  ANALYTICS_CATALOG_SHADOW_USAGE,
  analyticsCatalogShadowFailureReceipt,
  parseAnalyticsCatalogShadowArguments,
  runAnalyticsCatalogShadow,
  validateAnalyticsCatalogShadowReceipt,
} from "./analytics-catalog-shadow.mjs";

const CLOUD_RUN = dirname(fileURLToPath(import.meta.url));
const WORKER_ROOT = resolve(CLOUD_RUN, "..");
const ENTRY = join(CLOUD_RUN, "analytics-catalog-shadow.mjs");
const SCHEMA = "synthetic_shadow";
const NOW = "2026-10-11T12:00:00.000Z";
const LOCAL = { PG_TEST_HOST: "127.0.0.1", PG_TEST_PORT: "55433", ANALYTICS_V2_TEST_CLOCK: "1" };
const PRODUCTION = { ANALYTICS_REFRESH_TARGET: "production", CLOUD_RUN_JOB: "analytics-production",
  CLOUD_RUN_TASK_INDEX: "0", CLOUD_RUN_TASK_COUNT: "1", PRIMARY_SCHEMA: "primary",
  PRIMARY_INSTANCE_CONNECTION_NAME: "example-project:europe-west2:primary",
  PRIMARY_DATABASE: "primary", POSTGRES_IAM_USER: "operator@example-project.iam.gserviceaccount.com",
  ANALYTICS_V2_MEMORY_BUDGET_MIB: "10752" };
const ARGS = ["--manifest=2", `--schema=${SCHEMA}`, `--now=${NOW}`];
const KERNEL = Object.freeze({ kernelId: 19, productionCommit: "0".repeat(40), vendorManifestSha256: "1".repeat(64),
  computeClosureSha256: "2".repeat(64), priceRegistrySha256: "3".repeat(64), priceRegistryVersion: "synthetic-v1",
  methodVersion: "analytics-v2-method-v2" });
const DIGEST_2 = "4".repeat(64);
const DIGEST_3 = "5".repeat(64);
/** Text that must never appear in any output: it stands for a message, a row value or a credential. */
const SENTINEL = "SENTINEL-must-not-leak-7d3e";
const PIN_1 = Object.freeze({ mode: "pinned", version: 1 });

class SyntheticStoreError extends Error { constructor(code) { super(`${code} ${SENTINEL}`); this.code = code; } }
class SyntheticPinGuardError extends Error { constructor(code, phase) { super(code); this.code = code; this.phase = phase; } }

/** A D2 selection a synthetic store returns. */
function selection(version, digest = null, extra = {}) {
  return Object.freeze({ tablesPresent: true, pinEventNo: 3, pin: PIN_1, resolvedVersion: version, manifestVersion: version,
    manifestDigest: version === 1 ? null : digest, compiledReason: version === 1 ? "manifest_1" : null,
    source: version === 1 ? "compiled" : "manifest", verified: version === 1 ? null : { manifest: { synthetic: true } },
    registrySha256: version === 1 ? null : KERNEL.priceRegistrySha256, ...extra });
}

const scratch = [];
let shadowModule;

before(async () => {
  await mkdir(join(CLOUD_RUN, "dist"), { recursive: true });
  const directory = await mkdtemp(join(CLOUD_RUN, "dist", ".analytics-catalog-shadow-check-"));
  scratch.push(directory);
  const outfile = join(directory, "catalog-shadow.mjs");
  const { build } = createRequire(join(CLOUD_RUN, "package.json"))("esbuild");
  await build({ entryPoints: [join(WORKER_ROOT, "src", "analytics-v2", "catalog-shadow.ts")], outfile, bundle: true,
    platform: "node", format: "esm", target: "node22", logLevel: "silent", external: ["jsonc-parser"],
    plugins: cloudRunBuildPlugins(WORKER_ROOT) });
  shadowModule = await import(pathToFileURL(outfile).href);
});

after(async () => {
  for (const directory of scratch) await rm(directory, { recursive: true, force: true });
});

/** A recording fixture over every dependency of the run. */
function fixture({ candidate = selection(2, DIGEST_2), again = candidate, from = selection(1), candidateError = null,
  fromError = null, bind = null, deltaFor = null, request = "fake", kernelIdentity = { synthetic: true }, store = {},
  queryFailure = null, closeFailure = null } = {}) {
  const calls = [];
  const statements = [];
  let released = null;
  let modulesLoaded = 0;
  const pool = { synthetic: true, async connect() {
    calls.push(["connect"]);
    return { async query(text) {
      statements.push(text);
      if (queryFailure !== null && text.startsWith(queryFailure)) throw new Error(SENTINEL);
      return { rows: [] };
    }, release(discard) { released = discard === true ? "discarded" : "released"; } };
  } };
  const catalogModules = analyticsCatalogModulesFrom({
    read: {
      async readCatalogSelectionFromPool() { throw new Error("the shadow never reads the pinned selection from a pool"); },
      async readCatalogSelectionIdentity() { throw new Error("the shadow never reads the identity"); },
      catalogKeyChannelForTarget: (target) => { calls.push(["channel", target]); return target ?? "staging"; },
      catalogPinGuardRefusal: () => null,
      CatalogPinGuardError: SyntheticPinGuardError,
      CatalogStoreError: SyntheticStoreError,
    },
    keys: { catalogTrustedKeys: (channel) => [{ keyId: `synthetic-${channel}`, publicKey: "AA" }] },
    kernel: { analyticsV2BundledKernelIdentity: () => null,
      resolveAnalyticsV2Kernel: (identity) => {
        if (identity?.synthetic !== true) throw Object.assign(new Error(SENTINEL), { code: "ANALYTICS_V2_KERNEL_UNREGISTERED" });
        return KERNEL;
      } },
  });
  const reads = {
    async readCatalogVersionSelectionFromPool(options) {
      assert.equal(options.pool, pool);
      calls.push(["candidate", options.version, options.trustedKeys.map(({ keyId }) => keyId)]);
      if (candidateError !== null) throw candidateError;
      return { ...candidate, loaded: true, active: true };
    },
    async readCatalogVersionSelection(options) {
      calls.push(["again", options.version]);
      assert.equal(statements[0], "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY", "the re-read is in the snapshot");
      return { ...again, loaded: true, active: true };
    },
    async readCatalogSelection(options) {
      calls.push(["from", options.nowMs]);
      assert.equal(statements[0], "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY", "the current selection is read in the snapshot");
      if (fromError !== null) throw fromError;
      return from;
    },
    CatalogStoreError: SyntheticStoreError,
  };
  const facts = (picked) => ({ manifestVersion: picked.manifestVersion, manifestDigest: picked.manifestDigest });
  const binder = {
    async bindCatalog(picked) {
      calls.push(["bind", picked.manifestVersion]);
      if (bind !== null) return bind(picked);
      return { mode: picked.source, ...facts(picked), delta: [], explicit: true };
    },
    transfer: () => ({ mode: candidate.source, ...facts(candidate) }),
    stampFacts: () => facts(candidate),
    compiledPriceCardSource: () => [],
  };
  const catalogRequest = request === "fake" ? {
    createAnalyticsV2CatalogBinder(process) { calls.push(["binder", process]); return binder; },
    analyticsV2CatalogGuardForSelection: (picked) => facts(picked),
    async analyticsV2CatalogDeltaForSelection(picked) {
      calls.push(["delta", picked.manifestVersion]);
      return deltaFor === null ? [] : deltaFor(picked);
    },
    async readAnalyticsV2CatalogTestTrustedKeys(input) {
      calls.push(["testKeys", input.databaseKind, input.target]);
      return null;
    },
  } : request === "absent" ? undefined : request;
  const modules = {
    store: { resolveAnalyticsV2Kernel: () => KERNEL, analyticsV2BundledKernelIdentity: () => null,
      analyticsV2RunStamp: (kernel, catalog, computeSha256) => ({ kernel, manifestVersion: catalog.manifestVersion,
        ...(computeSha256 === null ? {} : { computeSha256 }) }), ...store },
    get shadow() { modulesLoaded += 1; return shadowModule; },
  };
  const dependencies = { catalogModules, reads, modules, kernelIdentity,
    ...(catalogRequest === undefined ? {} : { catalogRequest }),
    wallClock: () => Date.parse("2026-10-11T13:00:00Z"),
    createConnector() { calls.push(["connector"]); return { synthetic: true }; },
    async createPool(database) { calls.push(["pool", database.kind]); return pool; },
    async closeResources(resources) {
      calls.push(["close", resources.pools.length]);
      if (closeFailure !== null) throw closeFailure;
    } };
  return { calls, statements, get released() { return released; }, get modulesLoaded() { return modulesLoaded; },
    run: (argv = ARGS, env = LOCAL) => runAnalyticsCatalogShadow({ argv, env, dependencies }) };
}

const rejects = (code, phase) => (error) => {
  assert.equal(error.code, code);
  assert.equal(error.phase, phase);
  const line = analyticsCatalogShadowFailureReceipt(error);
  assert.deepEqual(line, { schemaVersion: ANALYTICS_CATALOG_SHADOW_RECEIPT_VERSION, status: "failed", code, phase });
  assert.doesNotMatch(JSON.stringify(line), new RegExp(SENTINEL, "u"));
  return true;
};

test("arguments: a closed grammar; --manifest is required; --help is alone; target rules", () => {
  assert.deepEqual(parseAnalyticsCatalogShadowArguments(["--help"]), { help: true });
  assert.deepEqual(parseAnalyticsCatalogShadowArguments(ARGS, LOCAL), { help: false, manifestVersion: 2, acceptVerdict: null,
    maxPublishedDays: 4000, schema: SCHEMA, nowMs: Date.parse(NOW) });
  assert.deepEqual(parseAnalyticsCatalogShadowArguments(["--manifest=1", "--accept-verdict=changes", "--max-published-days=7",
    `--schema=${SCHEMA}`], LOCAL), { help: false, manifestVersion: 1, acceptVerdict: "changes", maxPublishedDays: 7,
    schema: SCHEMA, nowMs: null });
  const invalid = (argv, env = LOCAL, code = "ANALYTICS_V2_CATALOG_SHADOW_ARGUMENT_INVALID") => assert.throws(
    () => parseAnalyticsCatalogShadowArguments(argv, env), (error) => error.code === code && error.usage === true,
    JSON.stringify(argv));
  for (const argv of [[], ["--help", "--manifest=2"], ["-h"], null, [2], [`--schema=${SCHEMA}`], ["--manifest"],
    ["--manifest="], ["--manifest=0"], ["--manifest=02"], ["--manifest=1.5"], ["--manifest=2147483648"],
    ["--manifest=2", "--manifest=3"], ["--manifest=2", "--accept-verdict=no_change"], ["--manifest=2", "--accept-verdict"],
    ["--manifest=2", "--max-published-days=0"], ["--manifest=2", "--max-published-days=4001"],
    ["--manifest=2", "--schema=pg_catalog"], ["--manifest=2", "--schema=information_schema"],
    ["--manifest=2", "--schema=Synthetic"], ["--manifest=2", "--now=2026-10-11"], ["--manifest=2", "--now=2026-02-30T00:00:00Z"],
    ["--manifest=2", "--mode=full"], ["--manifest=2", `--password=${SENTINEL}`], ["--manifest=2", `--schema=${"a".repeat(300)}`]]) {
    invalid(argv);
  }
  // The test clock needs its guard; a production or staging target refuses --schema and --now.
  invalid(["--manifest=2", `--schema=${SCHEMA}`, `--now=${NOW}`], { PG_TEST_HOST: "127.0.0.1" },
    "ANALYTICS_V2_TEST_CLOCK_FORBIDDEN");
  invalid(["--manifest=2", `--schema=${SCHEMA}`], PRODUCTION, "ANALYTICS_V2_CATALOG_SHADOW_ARGUMENT_FORBIDDEN");
  invalid(["--manifest=2", `--now=${NOW}`], { ...PRODUCTION, ANALYTICS_V2_TEST_CLOCK: "1" },
    "ANALYTICS_V2_CATALOG_SHADOW_ARGUMENT_FORBIDDEN");
  assert.equal(parseAnalyticsCatalogShadowArguments(["--manifest=2"], PRODUCTION).schema, "primary");
});

test("usage: the exported text is printed exactly by --help, alone, with exit 0; importing runs nothing", () => {
  assert.equal(ANALYTICS_CATALOG_SHADOW_MAX_PUBLISHED_DAYS, 4000);
  for (const fragment of ["--manifest=<N>", "--accept-verdict=changes", "--max-published-days=<1..4000>",
    "--schema=<identifier>", "--now=<ISO instant>", "never binds", "It takes no lock and writes nothing"]) {
    assert.ok(ANALYTICS_CATALOG_SHADOW_USAGE.includes(fragment), fragment);
  }
  const help = spawnSync(process.execPath, [ENTRY, "--help"], { cwd: CLOUD_RUN, encoding: "utf8", timeout: 60_000,
    env: { PATH: process.env.PATH ?? "" } });
  assert.equal(help.status, 0, help.stderr);
  assert.equal(help.stdout, ANALYTICS_CATALOG_SHADOW_USAGE);
  assert.equal(help.stderr, "");
  // A refused argument is one failure line on stderr, exit 2.
  const refused = spawnSync(process.execPath, [ENTRY, "--manifest=0"], { cwd: CLOUD_RUN, encoding: "utf8", timeout: 60_000,
    env: { PATH: process.env.PATH ?? "" } });
  assert.equal(refused.status, 2);
  assert.equal(refused.stdout, "");
  assert.deepEqual(JSON.parse(refused.stderr), { schemaVersion: ANALYTICS_CATALOG_SHADOW_RECEIPT_VERSION, status: "failed",
    code: "ANALYTICS_V2_CATALOG_SHADOW_ARGUMENT_INVALID", phase: "configuration" });
  // Importing the module (as this check does) runs no CLI.
  const imported = spawnSync(process.execPath, ["--input-type=module", "-e",
    `await import(${JSON.stringify(pathToFileURL(ENTRY).href)}); process.stdout.write("imported");`],
  { cwd: CLOUD_RUN, encoding: "utf8", timeout: 60_000, env: { PATH: process.env.PATH ?? "" } });
  assert.equal(imported.status, 0, imported.stderr);
  assert.equal(imported.stdout, "imported");
});

test("the source takes no lock and writes nothing, its main() is basename-guarded, and it names no test-key variable", async () => {
  const source = await readFile(ENTRY, "utf8");
  for (const forbidden of [/pg_(?:try_)?advisory/u, /\bLOCK\s+TABLE\b/iu, /\bFOR\s+(?:UPDATE|SHARE)\b/u,
    /\bINSERT\s+INTO\b/iu, /\bUPDATE\s+[A-Za-z_"$]/u, /\bDELETE\s+FROM\b/iu, /writeRunOutputs|executeAnalyticsV2Reprice/u,
    /recordAnalyticsV2PriceTransitions|setCatalogPin|loadCatalogManifest/u, /TEST_TRUSTED_KEYS_FILE/u]) {
    assert.doesNotMatch(source, forbidden);
  }
  assert.match(source, /^if \(basename\(fileURLToPath\(import\.meta\.url\)\) === `\$\{ANALYTICS_CATALOG_SHADOW_ENTRY\}\.mjs`\n\s+&& resolve\(process\.argv\[1\] \?\? ""\) === fileURLToPath\(import\.meta\.url\)\) await main\(\);$/mu);
  assert.match(source, /"BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY"/u);
});

test("compiled against compiled: an export-equivalent, complete no_change report with a binding, in one read-only snapshot", async () => {
  const run = fixture({ candidate: selection(1), from: selection(1) });
  const receipt = await run.run(["--manifest=1", `--schema=${SCHEMA}`, `--now=${NOW}`]);
  assert.deepEqual(Object.keys(receipt).sort(), [...ANALYTICS_CATALOG_SHADOW_RECEIPT_KEYS].sort());
  assert.deepEqual(validateAnalyticsCatalogShadowReceipt(structuredClone(receipt)), receipt);
  assert.deepEqual([receipt.schemaVersion, receipt.status, receipt.state, receipt.target, receipt.now, receipt.clock],
    [ANALYTICS_CATALOG_SHADOW_RECEIPT_VERSION, "ok", "SHADOW", null, NOW, "test"]);
  assert.deepEqual(receipt.kernel, { kernelId: 19 });
  assert.deepEqual(receipt.from, { source: "compiled", manifestVersion: 1, manifestDigest: null,
    pin: { eventNo: 3, mode: "pinned", version: 1 } });
  assert.deepEqual(receipt.candidate, { source: "compiled", manifestVersion: 1, manifestDigest: null, active: true });
  assert.deepEqual([receipt.report.basis, receipt.report.complete, receipt.report.verdict, receipt.report.disclosureRequired],
    ["export_equivalent", true, "no_change", false]);
  const outcome = await shadowModule.analyticsCatalogShadowOutcome(receipt.report, { schema: SCHEMA, acceptVerdict: null });
  assert.equal(receipt.reportSha256, outcome.reportSha256);
  assert.equal(receipt.shadowBindingSha256, outcome.shadowBindingSha256);
  assert.match(receipt.shadowBindingSha256, /^[0-9a-f]{64}$/u);
  assert.deepEqual(receipt.timings, { bindMs: 0, snapshotMs: 0, totalMs: 0 });
  assert.equal(receipt.maxPublishedDays, 4000);
  // One snapshot, exactly these statements: no lock, no write.
  assert.deepEqual(run.statements, ["BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY", "SET LOCAL statement_timeout='120000ms'",
    "SET LOCAL lock_timeout='5000ms'", "SET LOCAL idle_in_transaction_session_timeout=0", "COMMIT"]);
  assert.equal(run.released, "released");
  // Order: test keys and channel before the pool; candidate; bind; snapshot reads; close.
  assert.deepEqual(run.calls.map(([name]) => name), ["binder", "channel", "testKeys", "pool", "candidate", "bind", "connect",
    "from", "delta", "again", "close"]);
  assert.deepEqual(run.calls.find(([name]) => name === "binder"), ["binder", "shadow"]);
  assert.deepEqual(run.calls.find(([name]) => name === "testKeys"), ["testKeys", "local", null]);
  assert.deepEqual(run.calls.find(([name]) => name === "candidate"), ["candidate", 1, ["synthetic-staging"]]);
});

test("a delta-none manifest candidate against compiled binds with a binding; a delta on either side is examined and never binds", async () => {
  const bound = await fixture().run();
  assert.deepEqual(bound.candidate, { source: "manifest", manifestVersion: 2, manifestDigest: DIGEST_2, active: true });
  assert.deepEqual([bound.report.basis, bound.report.verdict, bound.report.complete], ["export_equivalent", "no_change", true]);
  assert.match(bound.shadowBindingSha256, /^[0-9a-f]{64}$/u);
  // The current selection is a manifest whose exports differ from this kernel's compiled ones.
  for (const acceptVerdict of [[], ["--accept-verdict=changes"]]) {
    const examined = await fixture({ from: selection(3, DIGEST_3), deltaFor: async () => ["registry", "catalog"] })
      .run([...ARGS, ...acceptVerdict]);
    assert.deepEqual(examined.from, { source: "manifest", manifestVersion: 3, manifestDigest: DIGEST_3,
      pin: { eventNo: 3, mode: "pinned", version: 1 } });
    assert.deepEqual([examined.report.basis, examined.report.complete, examined.report.verdict,
      examined.report.from.delta, examined.report.ownerDays.status], ["examined", false, "unproven", ["registry", "catalog"],
      "unavailable"]);
    assert.equal(examined.shadowBindingSha256, null);
    assert.equal(examined.acceptVerdict, acceptVerdict.length === 0 ? null : "changes");
  }
  // A candidate the binder reports with a delta (a kernel admitting it) is examined too.
  const delta = await fixture({ bind: async (picked) => ({ mode: "manifest", manifestVersion: picked.manifestVersion,
    manifestDigest: picked.manifestDigest, delta: ["catalog"] }) }).run();
  assert.deepEqual([delta.report.basis, delta.report.candidate.delta, delta.shadowBindingSha256], ["examined", ["catalog"], null]);
});

test("an unregistered kernel refuses before any connection; store faults on the candidate map to the closed codes", async () => {
  const unregistered = fixture({ kernelIdentity: { synthetic: false } });
  await assert.rejects(unregistered.run(), rejects("ANALYTICS_V2_KERNEL_UNREGISTERED", "catalog-modules"));
  assert.equal(unregistered.calls.some(([name]) => name === "pool" || name === "connector"), false);
  assert.deepEqual(unregistered.calls.at(-1), ["close", 0]);
  for (const [error, code] of [
    [new SyntheticStoreError("CATALOG_STORE_VERSION_UNKNOWN"), "ANALYTICS_V2_CATALOG_VERSION_UNKNOWN"],
    [new SyntheticStoreError("CATALOG_STORE_TAMPERED"), "ANALYTICS_V2_CATALOG_STORE_TAMPERED"],
    [new SyntheticStoreError("CATALOG_STORE_KEY_UNTRUSTED"), "ANALYTICS_V2_CATALOG_KEY_UNTRUSTED"],
    [new SyntheticStoreError("CATALOG_STORE_SCHEMA_UNSUPPORTED"), "ANALYTICS_V2_CATALOG_MANIFEST_UNSUPPORTED"],
    [new SyntheticStoreError("CATALOG_STORE_UNAVAILABLE"), "ANALYTICS_V2_CATALOG_UNAVAILABLE"],
    [new Error(SENTINEL), "ANALYTICS_V2_CATALOG_UNAVAILABLE"],
  ]) {
    const run = fixture({ candidateError: error });
    await assert.rejects(run.run(), rejects(code, "candidate"));
    assert.equal(run.calls.some(([name]) => name === "bind"), false, "nothing is bound");
    assert.equal(run.modulesLoaded, 0, "no kernel module was loaded");
    assert.deepEqual(run.calls.at(-1), ["close", 1]);
  }
});

test("bind refusals pass through before any kernel module; an unbundled run binds the compiled catalog only", async () => {
  for (const code of ["ANALYTICS_V2_CATALOG_BINDING_UNAVAILABLE", "ANALYTICS_V2_CATALOG_DELTA_UNSUPPORTED",
    "ANALYTICS_V2_CATALOG_BASELINE_NOT_CARRIED", "ANALYTICS_V2_CATALOG_LOGIC_UNSUPPORTED"]) {
    const run = fixture({ bind: async () => { throw Object.assign(new Error(SENTINEL), { code, detail: ["refresh"] }); } });
    await assert.rejects(run.run(), rejects(code, "bind"));
    assert.equal(run.modulesLoaded, 0, code);
    assert.equal(run.statements.length, 0, "no snapshot");
  }
  // A binder that reports another catalog than the candidate.
  const other = fixture({ bind: async () => ({ mode: "manifest", manifestVersion: 3, manifestDigest: DIGEST_3, delta: [] }) });
  await assert.rejects(other.run(), rejects("ANALYTICS_V2_CATALOG_BIND_STATE", "bind"));
  // An unbundled run (catalog modules injected, no binding request): manifest refused, compiled bound.
  await assert.rejects(fixture({ request: "absent" }).run(), rejects("ANALYTICS_V2_CATALOG_BINDING_UNAVAILABLE", "bind"));
  const compiled = await fixture({ request: "absent", candidate: selection(1) }).run(["--manifest=1", `--schema=${SCHEMA}`,
    `--now=${NOW}`]);
  assert.deepEqual([compiled.report.verdict, compiled.candidate.source], ["no_change", "compiled"]);
  // A malformed binding request is MODULES_UNAVAILABLE, before any connection.
  const malformed = fixture({ request: { createAnalyticsV2CatalogBinder: () => ({}) } });
  await assert.rejects(malformed.run(), rejects("ANALYTICS_V2_CATALOG_MODULES_UNAVAILABLE", "catalog-modules"));
  assert.equal(malformed.calls.some(([name]) => name === "pool"), false);
});

test("the snapshot: a candidate that moved is PIN_MOVED; a fault rolls back and releases; from-side faults map", async () => {
  const moved = fixture({ again: selection(2, DIGEST_3) });
  await assert.rejects(moved.run(), rejects("ANALYTICS_V2_CATALOG_PIN_MOVED", "snapshot"));
  assert.equal(moved.statements.at(-1), "ROLLBACK");
  assert.equal(moved.statements.includes("COMMIT"), false);
  assert.equal(moved.released, "released");
  const tampered = fixture({ fromError: new SyntheticStoreError("CATALOG_STORE_TAMPERED") });
  await assert.rejects(tampered.run(), rejects("ANALYTICS_V2_CATALOG_STORE_TAMPERED", "snapshot"));
  const inactive = fixture({ fromError: new SyntheticStoreError("CATALOG_PIN_NOT_ACTIVE") });
  await assert.rejects(inactive.run(), rejects("ANALYTICS_V2_CATALOG_PIN_NOT_ACTIVE", "snapshot"));
  // A from-side manifest this kernel could never bind keeps the delta helper's closed code.
  const unbindable = fixture({ from: selection(3, DIGEST_3), deltaFor: async () => {
    throw Object.assign(new Error(SENTINEL), { code: "ANALYTICS_V2_CATALOG_BASELINE_NOT_CARRIED" }); } });
  await assert.rejects(unbindable.run(), rejects("ANALYTICS_V2_CATALOG_BASELINE_NOT_CARRIED", "snapshot"));
  // A delta helper that answers outside the closed kinds.
  const malformed = fixture({ deltaFor: async () => ["models"] });
  await assert.rejects(malformed.run(), rejects("ANALYTICS_V2_CATALOG_BIND_STATE", "snapshot"));
  // A failed ROLLBACK discards the connection.
  const broken = fixture({ again: selection(2, DIGEST_3), queryFailure: "ROLLBACK" });
  await assert.rejects(broken.run(), rejects("ANALYTICS_V2_CATALOG_PIN_MOVED", "snapshot"));
  assert.equal(broken.released, "discarded");
  // A database error inside the snapshot is a closed generic code, never its message.
  const failed = fixture({ queryFailure: "SET LOCAL lock_timeout" });
  await assert.rejects(failed.run(), rejects("ANALYTICS_V2_CATALOG_SHADOW_FAILED", "snapshot"));
  assert.deepEqual([failed.statements.at(-1), failed.released], ["ROLLBACK", "released"]);
  // A BEGIN that fails leaves the session's state unknown: it is discarded, not reused.
  const unbegun = fixture({ queryFailure: "BEGIN" });
  await assert.rejects(unbegun.run(), rejects("ANALYTICS_V2_CATALOG_SHADOW_FAILED", "snapshot"));
  assert.deepEqual([unbegun.statements, unbegun.released], [["BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY"], "discarded"]);
});

test("the stamp must be the bound kernel and the candidate's version; cleanup runs on every path", async () => {
  const otherKernel = fixture({ store: { resolveAnalyticsV2Kernel: () => ({ ...KERNEL, kernelId: 18 }) } });
  await assert.rejects(otherKernel.run(), rejects("ANALYTICS_V2_CATALOG_BIND_STATE", "stamp"));
  const noStamp = fixture({ store: { analyticsV2RunStamp: undefined } });
  await assert.rejects(noStamp.run(), rejects("ANALYTICS_V2_CATALOG_SHADOW_MODULES_UNAVAILABLE", "modules"));
  // A close failure after success fails the run in the cleanup phase.
  const closing = fixture({ closeFailure: Object.assign(new Error(SENTINEL), { code: "POSTGRES_POOL_CLOSE_FAILED" }) });
  await assert.rejects(closing.run(), rejects("POSTGRES_POOL_CLOSE_FAILED", "cleanup"));
  // A close failure after a failure keeps the first failure.
  const both = fixture({ candidateError: new SyntheticStoreError("CATALOG_STORE_TAMPERED"),
    closeFailure: Object.assign(new Error(SENTINEL), { code: "POSTGRES_POOL_CLOSE_FAILED" }) });
  await assert.rejects(both.run(), rejects("ANALYTICS_V2_CATALOG_STORE_TAMPERED", "candidate"));
});

test("a production target: the job's schema and real clock, the production channel's pins, an IAM pool", async () => {
  const run = fixture();
  const receipt = await run.run(["--manifest=2"], PRODUCTION);
  assert.deepEqual([receipt.target, receipt.clock, receipt.now], ["production", "wall", "2026-10-11T13:00:00.000Z"]);
  assert.deepEqual(run.calls.find(([name]) => name === "channel"), ["channel", "production"]);
  assert.deepEqual(run.calls.find(([name]) => name === "testKeys"), ["testKeys", "cloud-sql", "production"]);
  assert.deepEqual(run.calls.find(([name]) => name === "candidate"), ["candidate", 2, ["synthetic-production"]]);
  assert.deepEqual(run.calls.find(([name]) => name === "pool"), ["pool", "cloud-sql"]);
  assert.ok(run.calls.some(([name]) => name === "connector"));
});

test("receipts and failure lines are closed and content-free", async () => {
  const receipt = await fixture().run();
  for (const edit of [(r) => { r.extra = 1; }, (r) => { r.from.envelope = SENTINEL; }, (r) => { r.timings.startedAt = 1; },
    (r) => { r.shadowBindingSha256 = null; }, (r) => { r.report.kernelId = 18; }, (r) => { r.candidate.manifestDigest = DIGEST_3; },
    (r) => { r.acceptVerdict = "no_change"; }, (r) => { r.now = "yesterday"; }]) {
    const doctored = structuredClone(receipt);
    edit(doctored);
    assert.throws(() => validateAnalyticsCatalogShadowReceipt(doctored), { code: "ANALYTICS_V2_CATALOG_SHADOW_REPORT_INVALID" });
  }
  assert.doesNotMatch(JSON.stringify(receipt), new RegExp(`${SENTINEL}|synthetic-|SELECT|/private/|envelope`, "u"));
  // The failure codes are closed: the catalog refusals, the shadow's own, the environment's.
  for (const code of ANALYTICS_CATALOG_REFUSAL_CODES) assert.ok(ANALYTICS_CATALOG_SHADOW_FAILURE_CODES.includes(code), code);
  assert.ok(ANALYTICS_CATALOG_SHADOW_FAILURE_CODES.every((code) => /^(?:ANALYTICS_V2_[A-Z0-9_]+|CLOUD_SQL_[A-Z_]+|POSTGRES_[A-Z_]+)$/u.test(code)));
  assert.deepEqual(analyticsCatalogShadowFailureReceipt(Object.assign(new Error(SENTINEL), { code: SENTINEL, phase: SENTINEL })),
    { schemaVersion: ANALYTICS_CATALOG_SHADOW_RECEIPT_VERSION, status: "failed", code: "ANALYTICS_V2_CATALOG_SHADOW_FAILED",
      phase: "configuration" });
  assert.deepEqual(analyticsCatalogShadowFailureReceipt(null), { schemaVersion: ANALYTICS_CATALOG_SHADOW_RECEIPT_VERSION,
    status: "failed", code: "ANALYTICS_V2_CATALOG_SHADOW_FAILED", phase: "configuration" });
  assert.deepEqual([...ANALYTICS_CATALOG_SHADOW_PHASES], ["configuration", "catalog-modules", "connection", "candidate", "bind",
    "modules", "stamp", "snapshot", "receipt", "cleanup"]);
  // The receipt version and limits mirror the report module's.
  assert.equal(shadowModule.ANALYTICS_CATALOG_SHADOW_RECEIPT_VERSION, ANALYTICS_CATALOG_SHADOW_RECEIPT_VERSION);
  assert.equal(shadowModule.ANALYTICS_CATALOG_SHADOW_LIMITS.publishedDays, ANALYTICS_CATALOG_SHADOW_MAX_PUBLISHED_DAYS);
  // Not the refresh receipt's schema: the refresh log metrics never count a shadow line.
  assert.notEqual(ANALYTICS_CATALOG_SHADOW_RECEIPT_VERSION, "analytics-refresh-receipt-v1");
});
