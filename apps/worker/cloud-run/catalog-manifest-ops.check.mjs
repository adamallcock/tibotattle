/**
 * Content-free synthetic checks of the catalog store operator command
 * (S-OPS B, catalog-manifest-ops.mjs; C1-C9). No database, network, provider
 * or credential: the facade is a recording fake, or the real facade bundled
 * by esbuild for the refusals that never reach a database (the feed URL and
 * the kernel), and the bundled-import check builds a throwaway entry under
 * the ignored dist/ directory.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test, { after } from "node:test";
import { cloudRunBuildPlugins } from "./node-host-build.mjs";
import { opsActivityClass } from "./ops-probe-contract.mjs";
import {
  CATALOG_MANIFEST_OPS_APPLICATION_NAME, CATALOG_MANIFEST_OPS_BINDABLE_DETAILS, CATALOG_MANIFEST_OPS_CONTRACT_CODES,
  CATALOG_MANIFEST_OPS_ENTRY, CATALOG_MANIFEST_OPS_ENVELOPE_MAX_BYTES, CATALOG_MANIFEST_OPS_FACADE_CODES,
  CATALOG_MANIFEST_OPS_FAILURE_CODES, CATALOG_MANIFEST_OPS_HISTORY_MAX, CATALOG_MANIFEST_OPS_PHASES,
  CATALOG_MANIFEST_OPS_PIN_MODES, CATALOG_MANIFEST_OPS_PIN_REASONS, CATALOG_MANIFEST_OPS_POOL_MAX,
  CATALOG_MANIFEST_OPS_RECEIPT_VERSION, CATALOG_MANIFEST_OPS_SHADOW_VERDICTS, CATALOG_MANIFEST_OPS_STORE_CODES,
  CATALOG_MANIFEST_OPS_USAGE, catalogManifestOpsFailureReceipt, parseCatalogManifestOpsArguments,
  readCatalogEnvelopeFile, runCatalogManifestOps, validateCatalogManifestOpsReceipt,
} from "./catalog-manifest-ops.mjs";

const CLOUD_RUN = dirname(fileURLToPath(import.meta.url));
const WORKER_ROOT = join(CLOUD_RUN, "..");
const ENTRY_FILE = join(CLOUD_RUN, "catalog-manifest-ops.mjs");
const SHA = (character) => character.repeat(64);
const PLAN = SHA("a");
const KEY = "catalog-staging-2026a";
const ENVELOPE = "{\"format\":\"synthetic-envelope-sentinel\"}";
const LOCAL = Object.freeze({ PG_TEST_HOST: "127.0.0.1", PG_TEST_PORT: "55433" });
const TEST_CLOCK = Object.freeze({ ...LOCAL, ANALYTICS_V2_TEST_CLOCK: "1" });
const PRODUCTION = Object.freeze({ ANALYTICS_REFRESH_TARGET: "production", CLOUD_RUN_JOB: "analytics-production",
  CLOUD_RUN_TASK_INDEX: "0", CLOUD_RUN_TASK_COUNT: "1", PRIMARY_SCHEMA: "primary",
  PRIMARY_INSTANCE_CONNECTION_NAME: "example-project:europe-west2:primary",
  PRIMARY_DATABASE: "primary", POSTGRES_IAM_USER: "operator@example-project.iam.gserviceaccount.com",
  ANALYTICS_V2_MEMORY_BUDGET_MIB: "10752" });
const STAGING = Object.freeze({ ...PRODUCTION, ANALYTICS_REFRESH_TARGET: "staging", CLOUD_RUN_JOB: "analytics-staging",
  PRIMARY_INSTANCE_CONNECTION_NAME: "example-project:europe-west2:primary-staging" });
const KERNEL = Object.freeze({ kernelId: 16, priceRegistrySha256: SHA("b") });
const COMPILED = Object.freeze({ source: "compiled", manifestVersion: 1, manifestDigest: null });
const MANIFEST_2 = Object.freeze({ source: "manifest", manifestVersion: 2, manifestDigest: SHA("2") });
const STATE = Object.freeze({ tablesPresent: true, head: { version: 1, digest: SHA("1"), keyId: KEY },
  pinEventNo: 1, pin: { mode: "pinned", version: 1 }, effective: COMPILED, pendingActivations: [] });
const AFTER = Object.freeze({ ...STATE, head: { version: 2, digest: SHA("2"), keyId: KEY } });
const NOW = "2026-10-11T12:00:00.000Z";
const SENTINELS = /synthetic-envelope-sentinel|example-project|operator|sentinel-path|feed\.invalid|SELECT|password|\/private\/|BEGIN|-----/u;

const load = (...flags) => ["load", "--version=2", "--source=bundled", "--schema=km_ops_cli", ...flags];
const pin = (...flags) => ["pin", "--pin-mode=pinned", "--version=2", "--reason=advance", "--schema=km_ops_cli", ...flags];
const apply = [`--mode=apply`, `--expected-plan-sha256=${PLAN}`, "--confirm-target=test"];
const SHADOW = [`--shadow-binding-sha256=${SHA("c")}`, "--shadow-verdict=no_change", `--shadow-report-sha256=${SHA("d")}`];

function statusResult(overrides = {}) {
  return { tablesPresent: true,
    versions: [{ version: 1, digest: SHA("1"), keyId: KEY, publishedAt: "2026-09-29T18:16:22Z",
      activateAt: "2026-09-29T18:16:22Z", loadedAt: "2026-10-11T11:00:00.123Z", active: true,
      verification: "baseline_digest", registrySha256: null }],
    head: { version: 1, digest: SHA("1"), keyId: KEY }, cards: 178, retractions: 0,
    pin: { mode: "pinned", version: 1 }, pinEventNo: 1,
    pinHistory: [{ eventNo: 1, mode: "pinned", version: 1, reason: "release", setAt: "2026-10-11T11:01:00.456Z" }],
    effective: { tablesPresent: true, pinEventNo: 1, pin: { mode: "pinned", version: 1 }, resolvedVersion: 1,
      manifestVersion: 1, manifestDigest: null, compiledReason: "manifest_1" },
    pendingActivations: [], effectiveRegistrySha256: SHA("b"),
    recompute: { days: 3, completed: 1, pending: 2, attemptedPending: 1 }, ...overrides };
}
function loadPlan(options, overrides = {}) {
  return { command: "load", planSha256: PLAN, before: structuredClone(STATE),
    candidate: { version: options.expectedVersion, digest: SHA("2"), keyId: KEY, publishedAt: "2026-09-29T18:16:22Z",
      activateAt: "2026-09-29T18:16:22Z", activeNow: true, cards: 188, retractions: 0,
      schemaVersion: "tibotattle-catalog-manifest-v2" },
    predicted: { result: "load", effectiveNow: COMPILED, effectiveAtActivation: COMPILED, effectiveChange: "none" },
    allowEffectiveChange: options.allowEffectiveChange, ...overrides };
}
function pinPlan(options, overrides = {}) {
  return { command: "pin", planSha256: PLAN, before: structuredClone(STATE), request: structuredClone(options.request),
    predicted: { result: "pin", effective: MANIFEST_2, effectiveChange: "advance", futureActivations: [] },
    requires: { shadowBinding: false, unfreeze: false }, shadowStateSha256: null, historicalChanges: false,
    recompute: { days: 0, sha256: SHA("0") }, ...overrides };
}
const loadOutcome = () => ({ planSha256: PLAN, before: structuredClone(STATE), after: structuredClone(AFTER),
  result: { status: "loaded", cardsAdded: 10, retractionsAdded: 0 } });
const pinOutcome = () => ({ planSha256: PLAN, before: structuredClone(STATE),
  after: { ...structuredClone(STATE), pinEventNo: 2, pin: { mode: "pinned", version: 2 }, effective: MANIFEST_2 },
  result: { status: "pinned", eventNo: 2 } });

/** A recording fake facade and dependency set. */
function fixture({ ops: overrides = {}, close = async () => {}, createPool } = {}) {
  const calls = [];
  const pool = { synthetic: true };
  const connector = { synthetic: true };
  const ops = {
    CATALOG_OPS_ERROR_CODES: [...CATALOG_MANIFEST_OPS_FACADE_CODES],
    resolveBundledCatalogKernel(...args) { calls.push(["kernel", ...args]); return KERNEL; },
    bundledSignedEnvelope(channel, version) { calls.push(["bundled", channel, version]); return ENVELOPE; },
    async fetchImmutableCatalogEnvelope(url, version, options) { calls.push(["url", version, options]); return ENVELOPE; },
    async catalogOpsStatus(actual, options) { assert.equal(actual, pool); calls.push(["status", options]); return statusResult(); },
    async planCatalogManifestLoad(actual, options) { assert.equal(actual, pool); calls.push(["planLoad", options]); return loadPlan(options); },
    async applyCatalogManifestLoad(actual, options) { assert.equal(actual, pool); calls.push(["applyLoad", options]); return loadOutcome(); },
    async planCatalogPin(actual, options) { assert.equal(actual, pool); calls.push(["planPin", options]); return pinPlan(options); },
    async applyCatalogPin(actual, options) { assert.equal(actual, pool); calls.push(["applyPin", options]); return pinOutcome(); },
    ...overrides,
  };
  const dependencies = { modules: ops, wallClock: () => Date.parse(NOW),
    createConnector() { calls.push(["connector"]); return connector; },
    async createPool(database, options) {
      calls.push(["pool", database, options]);
      return createPool === undefined ? pool : createPool(database, options);
    },
    async closeResources(resources) { calls.push(["close", resources]); await close(resources); } };
  return { calls, ops, pool, connector, dependencies,
    run: (argv, env = LOCAL, extra = {}) => runCatalogManifestOps({ argv, env, dependencies: { ...dependencies, ...extra } }),
    names: () => calls.map((call) => call[0]) };
}

/** Assert a refusal by code (and phase), with a content-free failure line. */
function refused(code, { phase, usage } = {}) {
  return (error) => {
    assert.equal(error.code, code);
    if (phase !== undefined) assert.equal(error.phase, phase);
    if (usage !== undefined) assert.equal(error.usage === true, usage);
    const line = JSON.stringify(catalogManifestOpsFailureReceipt(error));
    assert.doesNotMatch(line, SENTINELS);
    assert.ok(CATALOG_MANIFEST_OPS_FAILURE_CODES.includes(JSON.parse(line).code));
    return true;
  };
}
const parseRefused = (argv, code, env = LOCAL) => assert.throws(() => parseCatalogManifestOpsArguments(argv, env),
  refused(code, { usage: true }), JSON.stringify(argv));

// ---------------------------------------------------------------------------
// The real facade, bundled by esbuild for the checks that never reach a
// database. It is written under the ignored dist/ directory so its external
// packages resolve from this directory's node_modules, and removed after.
// ---------------------------------------------------------------------------

const scratch = [];
after(async () => { for (const path of scratch) await rm(path, { recursive: true, force: true }); });

async function scratchDirectory(prefix) {
  await mkdir(join(CLOUD_RUN, "dist"), { recursive: true });
  const path = await mkdtemp(join(CLOUD_RUN, "dist", prefix));
  scratch.push(path);
  return path;
}

const EXTERNAL = ["@google-cloud/cloud-sql-connector", "google-auth-library", "jsonc-parser", "pg"];
let realFacadePromise;
function realFacade() {
  realFacadePromise ??= (async () => {
    const { build } = createRequire(join(CLOUD_RUN, "package.json"))("esbuild");
    const directory = await scratchDirectory(".catalog-manifest-ops-facade-");
    const outfile = join(directory, "facade.mjs");
    await build({ stdin: { resolveDir: CLOUD_RUN, sourcefile: "facade-entry.mjs", loader: "js", contents: [
      "export * as ops from \"../src/catalog-operations.ts\";",
      "export { CATALOG_ERROR_CODES, CATALOG_MAX_ENVELOPE_BYTES } from \"../src/catalog-manifest.ts\";",
      "export { CATALOG_STORE_ERROR_CODES, CATALOG_PIN_MODES, CATALOG_PIN_REASONS, CATALOG_STORE_HISTORY_LIMIT_MAX }",
      "  from \"../src/catalog-store-read.ts\";",
      "export { CATALOG_BINDABLE_DETAILS } from \"../src/catalog-binding-capabilities.ts\";",
      "export { CATALOG_SHADOW_BINDABLE_VERDICTS } from \"../src/catalog-shadow-binding.ts\";",
    ].join("\n") }, bundle: true, platform: "node", format: "esm", target: "node22", outfile, external: EXTERNAL,
    plugins: cloudRunBuildPlugins(WORKER_ROOT), logLevel: "silent" });
    return import(pathToFileURL(outfile).href);
  })();
  return realFacadePromise;
}

// ---------------------------------------------------------------------------
// C1: closed grammar
// ---------------------------------------------------------------------------

test("C1: the grammar is closed; --help is alone; value forms are exact; the shadow triple is all or none; refusals are usage", () => {
  assert.deepEqual(parseCatalogManifestOpsArguments(["--help"]), { help: true });
  for (const argv of [[], ["--help", "status"], ["status", "--help"], ["-h"], ["help"], ["bogus"], ["STATUS"],
    ["status", "extra"], ["status", "-history=2"], ["status", "--History=2"]]) {
    parseRefused(argv, "CATALOG_OPS_ARGUMENT_INVALID");
  }
  assert.throws(() => parseCatalogManifestOpsArguments(null), refused("CATALOG_OPS_ARGUMENT_INVALID"));
  assert.throws(() => parseCatalogManifestOpsArguments(["status", 1]), refused("CATALOG_OPS_ARGUMENT_INVALID"));
  // Flags belong to their command and appear once.
  for (const argv of [["status", "--schema=a", "--version=1"], ["status", "--schema=a", "--mode=plan"],
    [...load(), "--pin-mode=pinned"], [...load(), "--unfreeze"], [...pin(), "--source=bundled"],
    [...pin(), "--allow-effective-change"], [...load(), "--version=3"], [...load(), "--schema=km_other"],
    [...load(), "--retry=1"], [...load(), "--password=sentinel"]]) {
    parseRefused(argv, "CATALOG_OPS_ARGUMENT_INVALID");
  }
  // Value forms.
  for (const [flag, values] of [
    ["version", ["", "0", "01", "-1", "1.5", "1e3", "2147483648", "99999999999", " 2"]],
    ["source", ["", "s3", "Bundled"]], ["mode", ["", "execute", "Plan"]],
    ["schema", ["", "Bad", "pg_catalog", "information_schema", "a;SELECT", "a".repeat(64)]],
    ["channel", ["", "test", "Production"]],
  ]) {
    for (const value of values) {
      parseRefused(load().map((arg) => arg.startsWith(`--${flag}=`) ? `--${flag}=${value}` : arg)
        .concat(load().some((arg) => arg.startsWith(`--${flag}=`)) ? [] : [`--${flag}=${value}`]),
      "CATALOG_OPS_ARGUMENT_INVALID");
    }
  }
  for (const value of ["0", "201", "1.0", ""]) parseRefused(["status", "--schema=a", `--history=${value}`], "CATALOG_OPS_ARGUMENT_INVALID");
  assert.equal(parseCatalogManifestOpsArguments(["status", "--schema=a", "--history=200"]).history, CATALOG_MANIFEST_OPS_HISTORY_MAX);
  assert.equal(parseCatalogManifestOpsArguments(["status", "--schema=a"]).history, 20);
  for (const argv of [[...load(), "--allow-effective-change=1"], [...pin(), "--unfreeze=true"], ["load", "--version", "--source=bundled", "--schema=a"]]) {
    parseRefused(argv, "CATALOG_OPS_ARGUMENT_INVALID");
  }
  // Sources name exactly their own location flag.
  for (const argv of [["load", "--version=2", "--schema=a"], ["load", "--source=bundled", "--schema=a"],
    ["load", "--version=2", "--source=file", "--schema=a"], ["load", "--version=2", "--source=url", "--schema=a"],
    [...load(), "--envelope-file=sentinel-path"], [...load(), "--envelope-url=https://feed.invalid/x"],
    ["load", "--version=2", "--source=file", "--envelope-url=https://feed.invalid/x", "--schema=a"]]) {
    parseRefused(argv, "CATALOG_OPS_ARGUMENT_INVALID");
  }
  // Pin shape: --version exactly for pinned and frozen; closed modes, reasons and verdicts.
  for (const argv of [["pin", "--pin-mode=pinned", "--reason=advance", "--schema=a"],
    ["pin", "--pin-mode=latest_verified", "--version=1", "--reason=staging", "--schema=a"],
    ["pin", "--pin-mode=frozen", "--reason=freeze", "--schema=a"], ["pin", "--version=1", "--reason=release", "--schema=a"],
    ["pin", "--pin-mode=pinned", "--version=1", "--schema=a"], [...pin().slice(0, 3), "--reason=forward", "--schema=a"],
    ["pin", "--pin-mode=latest", "--reason=staging", "--schema=a"]]) {
    parseRefused(argv, "CATALOG_OPS_ARGUMENT_INVALID");
  }
  // The shadow triple: all or none, closed verdicts, lowercase hashes; acceptance needs the triple.
  for (let mask = 1; mask < 7; mask += 1) {
    parseRefused([...pin(), ...SHADOW.filter((_, index) => (mask >> index) & 1)], "CATALOG_OPS_ARGUMENT_INVALID");
  }
  for (const replace of [["--shadow-verdict=", "violation"], ["--shadow-verdict=", "unproven"],
    ["--shadow-binding-sha256=", SHA("C")], ["--shadow-report-sha256=", "d".repeat(63)]]) {
    parseRefused([...pin(), ...SHADOW.map((arg) => arg.startsWith(replace[0]) ? `${replace[0]}${replace[1]}` : arg)],
      "CATALOG_OPS_ARGUMENT_INVALID");
  }
  parseRefused([...pin(), "--accept-verdict=changes"], "CATALOG_OPS_ARGUMENT_INVALID");
  parseRefused([...pin(), ...SHADOW, "--accept-verdict=no_change"], "CATALOG_OPS_ARGUMENT_INVALID");
  const accepted = parseCatalogManifestOpsArguments([...pin(), ...SHADOW, "--accept-verdict=changes", "--unfreeze"]);
  assert.deepEqual(accepted.request, { mode: "pinned", version: 2, reason: "advance", unfreeze: true,
    shadow: { bindingSha256: SHA("c"), verdict: "no_change", reportSha256: SHA("d") }, acceptVerdict: "changes" });
  parseRefused(["pin", "--pin-mode=latest_verified", "--reason=staging", "--schema=a"], "CATALOG_OPS_LATEST_VERIFIED_FORBIDDEN");
  assert.equal(parseCatalogManifestOpsArguments(load()).mode, "plan", "plan is the default");
  assert.equal(parseCatalogManifestOpsArguments(load("--allow-effective-change")).allowEffectiveChange, true);
  // Natively: help is exact, a refusal exits 2 with one closed line and nothing on stdout.
  const help = spawnSync(process.execPath, [ENTRY_FILE, "--help"], { encoding: "utf8", env: {} });
  assert.equal(help.status, 0, help.stderr);
  assert.equal(help.stdout, CATALOG_MANIFEST_OPS_USAGE);
  assert.equal(help.stderr, "");
  for (const argv of [["--help", "status"], ["pin", "--pin-mode=pinned", "--reason=advance", "--schema=a"],
    [...pin(), SHADOW[0]], ["load", "--version=2", "--source=file", "--envelope-file=/private/sentinel-path", "--schema=a", "--channel=x"]]) {
    const refusal = spawnSync(process.execPath, [ENTRY_FILE, ...argv], { encoding: "utf8", env: {} });
    assert.equal(refusal.status, 2, JSON.stringify(argv));
    assert.equal(refusal.stdout, "");
    assert.deepEqual(JSON.parse(refusal.stderr), { schemaVersion: CATALOG_MANIFEST_OPS_RECEIPT_VERSION,
      status: "failed", code: "CATALOG_OPS_ARGUMENT_INVALID", phase: "configuration" });
  }
});

// ---------------------------------------------------------------------------
// C2: targets
// ---------------------------------------------------------------------------

test("C2: under a target the schema, clock, channel and file source are refused and the channel is the target's", async () => {
  for (const env of [PRODUCTION, STAGING, { ...PRODUCTION, ANALYTICS_REFRESH_TARGET: "sentinel" }]) {
    for (const flag of ["--schema=primary", "--now=2026-10-11T12:00:00Z", "--channel=production", "--channel=staging"]) {
      parseRefused(["status", flag], "CATALOG_OPS_ARGUMENT_INVALID", env);
      parseRefused(["load", "--version=2", "--source=bundled", flag], "CATALOG_OPS_ARGUMENT_INVALID", env);
    }
    parseRefused(["load", "--version=2", "--source=file", "--envelope-file=sentinel-path"],
      "CATALOG_OPS_ENVELOPE_FILE_FORBIDDEN", env);
  }
  // The job's schema and channel; the IAM pool; the facade gets the target.
  for (const [env, target] of [[PRODUCTION, "production"], [STAGING, "staging"]]) {
    const f = fixture();
    const receipt = await f.run(["load", "--version=2", "--source=bundled"], env);
    assert.deepEqual(f.names(), ["kernel", "bundled", "connector", "pool", "planLoad", "close"]);
    assert.deepEqual(f.calls[1], ["bundled", target, 2]);
    assert.equal(f.calls[3][1].kind, "cloud-sql");
    assert.equal(f.calls[3][2].connector, f.connector);
    const options = f.calls[4][1];
    assert.equal(options.schema, "primary");
    assert.equal(options.target, target);
    assert.equal(options.channel, target);
    assert.equal(Object.hasOwn(options, "trustedKeys"), false, "trust is never passed: the channel's pins decide");
    assert.equal(Object.hasOwn(options, "capabilities"), false, "capabilities are never passed: the image decides");
    assert.equal(receipt.target, target);
    assert.equal(receipt.channel, target);
    assert.equal(receipt.clock, "wall");
    assert.doesNotMatch(JSON.stringify(receipt), SENTINELS);
    const status = await fixture().run(["status"], env);
    assert.equal(status.channel, target);
  }
  // Locally: staging unless requested; no target.
  const local = fixture();
  assert.equal((await local.run(["status", "--schema=km_ops_cli"])).channel, "staging");
  assert.equal(local.calls.find((call) => call[0] === "status")[1].channel, "staging");
  const requested = fixture();
  const receipt = await requested.run(["load", "--version=2", "--source=bundled", "--schema=km_ops_cli", "--channel=production"]);
  assert.equal(receipt.target, null);
  assert.equal(receipt.channel, "production");
  assert.deepEqual(requested.calls[1], ["bundled", "production", 2]);
  assert.equal(requested.calls.find((call) => call[0] === "planLoad")[1].target, null);
  // The clock: only under the existing guard.
  parseRefused(["status", "--schema=a", "--now=2026-10-11T12:00:00Z"], "ANALYTICS_V2_TEST_CLOCK_FORBIDDEN");
  for (const now of ["2026-02-30T00:00:00Z", "2026-10-11", "2026-10-11T12:00:00+00:00", "2026-10-11T24:00:00Z"]) {
    parseRefused(["status", "--schema=a", `--now=${now}`], "CATALOG_OPS_ARGUMENT_INVALID", TEST_CLOCK);
  }
  const clocked = fixture();
  const status = await clocked.run(["status", "--schema=km_ops_cli", "--now=2026-01-02T03:04:05Z"], TEST_CLOCK);
  assert.equal(status.clock, "test");
  assert.equal(status.now, "2026-01-02T03:04:05.000Z");
  assert.equal(clocked.calls.find((call) => call[0] === "status")[1].nowMs, Date.parse("2026-01-02T03:04:05Z"));
  // Unsafe environments fail before any module, kernel or connection.
  for (const env of [{ ...LOCAL, PG_TEST_HOST: "remote.invalid" }, { ...PRODUCTION, GOOGLE_APPLICATION_CREDENTIALS: "/private/sentinel" },
    { ...PRODUCTION, NODE_OPTIONS: "--require=sentinel" }, { ...PRODUCTION, CLOUD_RUN_TASK_COUNT: "2" }, {}]) {
    const f = fixture();
    await assert.rejects(f.run(["status", ...(Object.hasOwn(env, "ANALYTICS_REFRESH_TARGET") ? [] : ["--schema=km_ops_cli"])], env),
      (error) => refused(error.code, { phase: "configuration" })(error));
    assert.deepEqual(f.names(), ["close"]);
  }
});

// ---------------------------------------------------------------------------
// C3: plan, then apply
// ---------------------------------------------------------------------------

test("C3: apply needs the exact plan hash and a --confirm-target equal to the job's target", async () => {
  for (const argv of [[...load(), "--mode=apply"], [...load(), "--mode=apply", `--expected-plan-sha256=${PLAN}`],
    [...load(), "--mode=apply", "--confirm-target=test"], [...pin(), "--mode=apply", "--confirm-target=test"]]) {
    parseRefused(argv, "CATALOG_OPS_CONFIRMATION_REQUIRED");
  }
  for (const argv of [[...load(), `--expected-plan-sha256=${PLAN}`], [...load(), "--confirm-target=test"],
    [...pin(), "--mode=plan", "--confirm-target=test"], [...load(), "--mode=apply", `--expected-plan-sha256=${SHA("A")}`, "--confirm-target=test"],
    [...load(), "--mode=apply", `--expected-plan-sha256=${PLAN}`, "--confirm-target=local"]]) {
    parseRefused(argv, "CATALOG_OPS_ARGUMENT_INVALID");
  }
  // A confirmation for another plane refuses before any module or connection.
  for (const [argv, env] of [[[...load(), "--mode=apply", `--expected-plan-sha256=${PLAN}`, "--confirm-target=production"], LOCAL],
    [["pin", "--pin-mode=pinned", "--version=2", "--reason=advance", "--mode=apply", `--expected-plan-sha256=${PLAN}`, "--confirm-target=test"], PRODUCTION],
    [["pin", "--pin-mode=pinned", "--version=2", "--reason=advance", "--mode=apply", `--expected-plan-sha256=${PLAN}`, "--confirm-target=staging"], PRODUCTION]]) {
    const f = fixture();
    await assert.rejects(f.run(argv, env), refused("CATALOG_OPS_CONFIRMATION_REQUIRED", { phase: "configuration", usage: true }));
    assert.deepEqual(f.names(), ["close"]);
  }
  // Plan reads only.
  const planned = fixture();
  const plan = await planned.run(load());
  assert.deepEqual(planned.names(), ["kernel", "bundled", "pool", "planLoad", "close"]);
  assert.equal(plan.mode, "plan");
  assert.equal(plan.planSha256, PLAN);
  // A plan whose hash moved is refused before the apply is called.
  const moved = fixture({ ops: { async planCatalogManifestLoad(_, options) { return loadPlan(options, { planSha256: SHA("e") }); } } });
  await assert.rejects(moved.run([...load(), ...apply]), refused("CATALOG_OPS_PLAN_CHANGED", { phase: "plan" }));
  assert.equal(moved.names().includes("applyLoad"), false);
  // The apply carries exactly the confirmed hash, once.
  const applied = fixture();
  const loadReceipt = await applied.run([...load("--allow-effective-change"), ...apply]);
  assert.deepEqual(applied.names(), ["kernel", "bundled", "pool", "planLoad", "applyLoad", "close"]);
  const applyOptions = applied.calls[4][1];
  assert.equal(applyOptions.expectedPlanSha256, PLAN);
  assert.equal(applyOptions.envelopeText, ENVELOPE);
  assert.equal(applyOptions.allowEffectiveChange, true);
  assert.equal(loadReceipt.mode, "apply");
  assert.deepEqual(loadReceipt.result, { status: "loaded", cardsAdded: 10, retractionsAdded: 0 });
  assert.deepEqual(loadReceipt.after, AFTER);
  const pinApplied = fixture();
  const pinReceipt = await pinApplied.run([...pin(...SHADOW), ...apply]);
  assert.deepEqual(pinApplied.names(), ["kernel", "pool", "planPin", "applyPin", "close"]);
  assert.deepEqual(pinApplied.calls[3][1].request.shadow, { bindingSha256: SHA("c"), verdict: "no_change", reportSha256: SHA("d") });
  assert.deepEqual(pinReceipt.result, { status: "pinned", eventNo: 2 });
  // An outcome of another plan is refused.
  const other = fixture({ ops: { async applyCatalogPin() { return { ...pinOutcome(), planSha256: SHA("f") }; } } });
  await assert.rejects(other.run([...pin(), ...apply]), refused("CATALOG_OPS_FAILED", { phase: "receipt" }));
  // Production confirms production.
  const production = fixture();
  await production.run(["pin", "--pin-mode=pinned", "--version=1", "--reason=rollback", "--mode=apply",
    `--expected-plan-sha256=${PLAN}`, "--confirm-target=production"], PRODUCTION);
  assert.equal(production.calls.find((call) => call[0] === "applyPin")[1].target, "production");
  // Facade refusals keep their code and phase.
  for (const [code, detail, expected] of [["CATALOG_OPS_PLAN_CHANGED", null, null], ["CATALOG_OPS_REFRESH_RUNNING", null, null],
    ["CATALOG_OPS_BINDING_UNSUPPORTED", "refresh", "refresh"], ["CATALOG_OPS_BINDING_UNSUPPORTED", "sentinel value", null],
    ["CATALOG_OPS_COMMIT_UNCERTAIN", null, null]]) {
    const f = fixture({ ops: { async applyCatalogPin() { throw Object.assign(new Error(code), { code, detail }); } } });
    await assert.rejects(f.run([...pin(), ...apply]), (error) => {
      refused(code, { phase: "apply", usage: false })(error);
      assert.equal(catalogManifestOpsFailureReceipt(error).detail, expected ?? undefined);
      return true;
    });
    assert.equal(f.names().at(-1), "close");
  }
});

// ---------------------------------------------------------------------------
// C4: the feed URL source (the real facade; the fetch is never called)
// ---------------------------------------------------------------------------

test("C4: the URL source refuses unassigned origins and malformed or unsafe URLs before fetching", async () => {
  const { ops } = await realFacade();
  assert.deepEqual([...ops.CATALOG_FEED_IMMUTABLE_ORIGINS], ["https://tibotattle.com"]);
  const fetches = [];
  const fetch = async () => { fetches.push(1); throw new Error("sentinel fetch"); };
  for (const [url, code] of [
    ["https://feed.invalid/catalog/v1/manifest-2.json", "CATALOG_OPS_FEED_URL_INVALID"],
    ["http://feed.invalid/catalog/v1/manifest-2.json", "CATALOG_OPS_FEED_URL_INVALID"],
    ["https://feed.invalid/catalog/v1/manifest-3.json", "CATALOG_OPS_FEED_URL_INVALID"],
    ["https://feed.invalid/catalog/v2/manifest-2.json", "CATALOG_OPS_FEED_URL_INVALID"],
    ["https://feed.invalid/catalog/v1/manifest-02.json", "CATALOG_OPS_FEED_URL_INVALID"],
    ["https://feed.invalid/catalog/v1/manifest-2.json?x=1", "CATALOG_OPS_FEED_URL_INVALID"],
    ["https://feed.invalid/catalog/v1/manifest-2.json#x", "CATALOG_OPS_FEED_URL_INVALID"],
    ["https://user:password@feed.invalid/catalog/v1/manifest-2.json", "CATALOG_OPS_FEED_URL_INVALID"],
    ["file:///private/sentinel-path/catalog/v1/manifest-2.json", "CATALOG_OPS_FEED_URL_INVALID"],
    ["not a url", "CATALOG_OPS_FEED_URL_INVALID"],
  ]) {
    const f = fixture({ ops: { fetchImmutableCatalogEnvelope: ops.fetchImmutableCatalogEnvelope } });
    await assert.rejects(f.run(["load", "--version=2", "--source=url", `--envelope-url=${url}`, "--schema=km_ops_cli"],
      LOCAL, { fetch }), refused(code, { phase: "source" }), url);
    assert.deepEqual(f.names(), ["kernel", "close"], "no connection before the source is read");
  }
  assert.equal(fetches.length, 0, "the fetch is never called");
  // Under a target the url source is still the facade's, with the same refusal.
  const f = fixture({ ops: { fetchImmutableCatalogEnvelope: ops.fetchImmutableCatalogEnvelope } });
  await assert.rejects(f.run(["load", "--version=2", "--source=url", "--envelope-url=https://feed.invalid/catalog/v1/manifest-2.json"],
    PRODUCTION, { fetch }), refused("CATALOG_OPS_FEED_URL_INVALID", { phase: "source" }));
  assert.equal(fetches.length, 0);
  // The bundled source refuses a version the image does not carry (nothing is signed yet).
  const bundled = fixture({ ops: { bundledSignedEnvelope: ops.bundledSignedEnvelope } });
  await assert.rejects(bundled.run(load()), refused("CATALOG_OPS_BUNDLED_ENVELOPE_ABSENT", { phase: "source" }));
  assert.deepEqual(bundled.names(), ["kernel", "close"]);
});

// ---------------------------------------------------------------------------
// C5: the file source
// ---------------------------------------------------------------------------

test("C5: the file source reads a regular file only: no symlink, directory, pipe, oversize, missing or non-UTF-8 file", async () => {
  const directory = await mkdtemp(join(tmpdir(), "tibotattle-catalog-ops-file-"));
  scratch.push(directory);
  const path = (name) => join(directory, name);
  await writeFile(path("envelope.json"), ENVELOPE);
  await writeFile(path("bom.json"), `﻿${ENVELOPE}`);
  await writeFile(path("limit.json"), Buffer.alloc(CATALOG_MANIFEST_OPS_ENVELOPE_MAX_BYTES, 0x20));
  await writeFile(path("oversize.json"), Buffer.alloc(CATALOG_MANIFEST_OPS_ENVELOPE_MAX_BYTES + 1, 0x20));
  await writeFile(path("latin1.json"), Buffer.from([0x7b, 0xe9, 0x7d]));
  await symlink(path("envelope.json"), path("link.json"));
  await mkdir(path("directory.json"));
  const fifo = existsSync("/usr/bin/mkfifo") && spawnSync("/usr/bin/mkfifo", [path("pipe.json")]).status === 0;
  assert.equal(await readCatalogEnvelopeFile(path("envelope.json")), ENVELOPE);
  assert.equal(await readCatalogEnvelopeFile(path("bom.json")), `﻿${ENVELOPE}`, "a BOM is kept for the contract to refuse");
  assert.equal((await readCatalogEnvelopeFile(path("limit.json"))).length, CATALOG_MANIFEST_OPS_ENVELOPE_MAX_BYTES);
  for (const [name, code] of [["link.json", "CATALOG_OPS_ENVELOPE_UNSAFE"], ["directory.json", "CATALOG_OPS_ENVELOPE_UNSAFE"],
    ...(fifo ? [["pipe.json", "CATALOG_OPS_ENVELOPE_UNSAFE"]] : []),
    ["oversize.json", "CATALOG_ENVELOPE_TOO_LARGE"], ["missing.json", "CATALOG_OPS_ENVELOPE_UNREADABLE"],
    ["latin1.json", "CATALOG_OPS_ENVELOPE_UNREADABLE"]]) {
    await assert.rejects(readCatalogEnvelopeFile(path(name)), refused(code), name);
    const f = fixture();
    await assert.rejects(f.run(["load", "--version=2", "--source=file", `--envelope-file=${path(name)}`, "--schema=km_ops_cli"]),
      (error) => {
        refused(code, { phase: "source" })(error);
        assert.equal(JSON.stringify(catalogManifestOpsFailureReceipt(error)).includes(directory), false, "the path is never echoed");
        return true;
      }, name);
    assert.deepEqual(f.names(), ["kernel", "close"]);
  }
  const f = fixture();
  const receipt = await f.run(["load", "--version=2", "--source=file", `--envelope-file=${path("envelope.json")}`, "--schema=km_ops_cli"]);
  assert.equal(f.calls.find((call) => call[0] === "planLoad")[1].envelopeText, ENVELOPE);
  assert.equal(receipt.source, "file");
  assert.equal(JSON.stringify(receipt).includes(directory), false);
  assert.doesNotMatch(JSON.stringify(receipt), SENTINELS);
});

// ---------------------------------------------------------------------------
// C6: closed receipts and codes
// ---------------------------------------------------------------------------

const HEAD_KEYS = ["schemaVersion", "status", "command", "mode", "target", "channel", "now", "clock", "kernelId"];
const sortedKeys = (value) => Object.keys(value).sort();

test("C6: receipts have closed key sets, are detached copies, and refuse any unexpected facade field", async () => {
  const status = await fixture().run(["status", "--schema=km_ops_cli"]);
  assert.deepEqual(sortedKeys(status), [...HEAD_KEYS, "store", "pin", "effective", "pinHistory", "recompute"].sort());
  assert.deepEqual(status.recompute, { days: 3, completed: 1, pending: 2, attemptedPending: 1 });
  assert.deepEqual(status.store, { tablesPresent: true, versions: statusResult().versions, cards: 178, retractions: 0,
    pendingActivations: [] });
  assert.deepEqual(status.pin, { eventNo: 1, mode: "pinned", version: 1 });
  assert.deepEqual(status.effective, { source: "compiled", manifestVersion: 1, manifestDigest: null, registrySha256: SHA("b") });
  assert.equal(status.mode, "read");
  assert.equal(status.kernelId, 16);
  assert.equal(status.schemaVersion, CATALOG_MANIFEST_OPS_RECEIPT_VERSION);
  const loadPlanReceipt = await fixture().run(load());
  assert.deepEqual(sortedKeys(loadPlanReceipt),
    [...HEAD_KEYS, "source", "planSha256", "before", "candidate", "predicted", "allowEffectiveChange"].sort());
  const loadApplyReceipt = await fixture().run([...load(), ...apply]);
  assert.deepEqual(sortedKeys(loadApplyReceipt), [...sortedKeys(loadPlanReceipt), "result", "after"].sort());
  const pinPlanReceipt = await fixture().run(pin());
  assert.deepEqual(sortedKeys(pinPlanReceipt), [...HEAD_KEYS, "planSha256", "before", "request", "predicted", "requires",
    "shadowStateSha256", "historicalChanges", "recompute"].sort());
  const pinApplyReceipt = await fixture().run([...pin(), ...apply]);
  assert.deepEqual(sortedKeys(pinApplyReceipt), [...sortedKeys(pinPlanReceipt), "result", "after"].sort());
  for (const receipt of [status, loadPlanReceipt, loadApplyReceipt, pinPlanReceipt, pinApplyReceipt]) {
    assert.doesNotMatch(JSON.stringify(receipt), SENTINELS);
  }
  // Detached: a facade that mutates its result afterwards does not change the receipt.
  let kept;
  const detached = fixture({ ops: { async planCatalogManifestLoad(_, options) { kept = loadPlan(options); return kept; } } });
  const receipt = await detached.run(load());
  kept.candidate.cards = 0;
  kept.before.head.version = 99;
  assert.equal(receipt.candidate.cards, 188);
  assert.equal(receipt.before.head.version, 1);
  // Unexpected facade output is refused, never printed.
  const loadRefusals = [
    (plan) => { plan.envelopeText = ENVELOPE; }, (plan) => { plan.candidate.payload = "sentinel"; },
    (plan) => { plan.candidate.version = 3; }, (plan) => { plan.candidate.digest = "sentinel"; },
    (plan) => { plan.candidate.keyId = "Sentinel Key"; }, (plan) => { plan.candidate.publishedAt = "yesterday"; },
    (plan) => { plan.candidate.schemaVersion = "sentinel"; }, (plan) => { plan.before.head.path = "/private/sentinel"; },
    (plan) => { plan.before.effective = { source: "manifest", manifestVersion: 1, manifestDigest: null }; },
    (plan) => { plan.before.pin = { mode: "latest_verified", version: 1 }; },
    (plan) => { plan.predicted.effectiveChange = "later"; }, (plan) => { plan.allowEffectiveChange = true; },
    (plan) => { plan.before.pendingActivations = [{ version: 2, activateAt: "soon" }]; },
    (plan) => { plan.planSha256 = SHA("A"); }, (plan) => { plan.command = "pin"; },
  ];
  for (const mutate of loadRefusals) {
    const f = fixture({ ops: { async planCatalogManifestLoad(_, options) { const plan = loadPlan(options); mutate(plan); return plan; } } });
    await assert.rejects(f.run(load()), refused("CATALOG_OPS_FAILED", { phase: "receipt" }), String(mutate));
    assert.equal(f.names().at(-1), "close");
  }
  const pinRefusals = [
    (plan) => { plan.request.reason = "release"; }, (plan) => { plan.request.shadow = { bindingSha256: SHA("c"),
      verdict: "no_change", reportSha256: SHA("d") }; },
    (plan) => { plan.predicted.result = "write"; }, (plan) => { plan.requires.extra = true; },
    (plan) => { plan.predicted.futureActivations = [{ version: 3, activateAt: "2026-10-11T00:00:00Z", digest: SHA("3") }]; },
  ];
  for (const mutate of pinRefusals) {
    const f = fixture({ ops: { async planCatalogPin(_, options) { const plan = pinPlan(options); mutate(plan); return plan; } } });
    await assert.rejects(f.run(pin()), refused("CATALOG_OPS_FAILED", { phase: "receipt" }), String(mutate));
  }
  const statusRefusals = [
    (result) => { result.versions[0].envelopeText = ENVELOPE; }, (result) => { result.versions[0].verification = "ok"; },
    (result) => { result.pinHistory = Array.from({ length: 21 }, (_, index) => ({ eventNo: index + 1, mode: "pinned",
      version: 1, reason: "release", setAt: "2026-10-11T11:01:00Z" })); },
    (result) => { result.effective.compiledReason = "sentinel"; }, (result) => { result.extra = 1; },
    (result) => { result.effectiveRegistrySha256 = "sentinel"; },
    (result) => { result.recompute.days = 4097; }, (result) => { result.recompute.pending = 0; },
    (result) => { result.recompute.attemptedPending = 3; }, (result) => { result.recompute.extra = "sentinel"; },
    (result) => { result.pinEventNo = null; }, (result) => { delete result.recompute; },
  ];
  for (const mutate of statusRefusals) {
    const f = fixture({ ops: { async catalogOpsStatus() { const result = statusResult(); mutate(result); return result; } } });
    await assert.rejects(f.run(["status", "--schema=km_ops_cli"]), refused("CATALOG_OPS_FAILED", { phase: "receipt" }));
  }
  const outcomes = [(outcome) => { outcome.result.status = "done"; }, (outcome) => { outcome.after.extra = 1; },
    (outcome) => { outcome.result.cardsAdded = -1; }];
  for (const mutate of outcomes) {
    const f = fixture({ ops: { async applyCatalogManifestLoad() { const outcome = loadOutcome(); mutate(outcome); return outcome; } } });
    await assert.rejects(f.run([...load(), ...apply]), refused("CATALOG_OPS_FAILED", { phase: "receipt" }));
  }
});

test("C6: failure codes and details are closed, and the code lists equal the facade, contract and store lists", async () => {
  const real = await realFacade();
  assert.deepEqual(CATALOG_MANIFEST_OPS_FACADE_CODES, [...real.ops.CATALOG_OPS_ERROR_CODES]);
  assert.deepEqual(CATALOG_MANIFEST_OPS_CONTRACT_CODES, [...real.CATALOG_ERROR_CODES]);
  assert.deepEqual(CATALOG_MANIFEST_OPS_STORE_CODES, [...real.CATALOG_STORE_ERROR_CODES]);
  assert.deepEqual(CATALOG_MANIFEST_OPS_BINDABLE_DETAILS, [...real.CATALOG_BINDABLE_DETAILS]);
  assert.deepEqual(CATALOG_MANIFEST_OPS_PIN_MODES, [...real.CATALOG_PIN_MODES]);
  assert.deepEqual(CATALOG_MANIFEST_OPS_PIN_REASONS, [...real.CATALOG_PIN_REASONS]);
  assert.deepEqual(CATALOG_MANIFEST_OPS_SHADOW_VERDICTS, [...real.CATALOG_SHADOW_BINDABLE_VERDICTS]);
  assert.equal(CATALOG_MANIFEST_OPS_ENVELOPE_MAX_BYTES, real.CATALOG_MAX_ENVELOPE_BYTES);
  assert.equal(CATALOG_MANIFEST_OPS_HISTORY_MAX, real.CATALOG_STORE_HISTORY_LIMIT_MAX);
  assert.equal(new Set(CATALOG_MANIFEST_OPS_FAILURE_CODES).size, CATALOG_MANIFEST_OPS_FAILURE_CODES.length, "no code is listed twice");
  for (const code of CATALOG_MANIFEST_OPS_FAILURE_CODES) assert.match(code, /^[A-Z][A-Z0-9_]{2,63}$/u);
  // The failure line.
  const line = (error) => catalogManifestOpsFailureReceipt(error);
  assert.deepEqual(line(Object.assign(new Error("x"), { code: "CATALOG_VERSION_GAP", detail: "priceCards[3].components[1]", phase: "plan" })),
    { schemaVersion: CATALOG_MANIFEST_OPS_RECEIPT_VERSION, status: "failed", code: "CATALOG_VERSION_GAP", phase: "plan",
      detail: "priceCards[3].components[1]" });
  for (const [error, expected] of [
    [Object.assign(new Error("SELECT sentinel password"), { code: "57014", detail: "sentinel" }), { code: "CATALOG_OPS_FAILED" }],
    [Object.assign(new Error("POSTGRES_CONNECTION_FAILED")), { code: "POSTGRES_CONNECTION_FAILED" }],
    [Object.assign(new Error("x"), { code: "CATALOG_SCHEMA_INVALID", detail: "models[0].id=gpt-sentinel" }), { code: "CATALOG_SCHEMA_INVALID" }],
    [Object.assign(new Error("x"), { code: "CATALOG_SCHEMA_INVALID", detail: "/private/sentinel" }), { code: "CATALOG_SCHEMA_INVALID" }],
    [Object.assign(new Error("x"), { code: "CATALOG_STORE_TAMPERED", detail: "priceCards" }), { code: "CATALOG_STORE_TAMPERED" }],
    [Object.assign(new Error("x"), { code: "CATALOG_OPS_BINDING_UNSUPPORTED", detail: "coverage" }),
      { code: "CATALOG_OPS_BINDING_UNSUPPORTED", detail: "coverage" }],
    [Object.assign(new Error("x"), { code: "CATALOG_OPS_PLAN_CHANGED", detail: "coverage" }), { code: "CATALOG_OPS_PLAN_CHANGED" }],
    [Object.assign(new Error("x"), { code: "ANALYTICS_V2_REFRESH_ENV_FORBIDDEN", field: "GOOGLE_APPLICATION_CREDENTIALS" }),
      { code: "ANALYTICS_V2_REFRESH_ENV_FORBIDDEN" }],
    [Object.assign(new Error("x"), { code: "ANALYTICS_V2_REFRESH_PROFILE_FORBIDDEN" }), { code: "CATALOG_OPS_FAILED" }],
    [Object.assign(new Error("x"), { code: "CATALOG_OPS_PLAN_CHANGED", phase: "sentinel" }), { code: "CATALOG_OPS_PLAN_CHANGED" }],
    [null, { code: "CATALOG_OPS_FAILED" }],
    [{ get code() { throw new Error("sentinel"); } }, { code: "CATALOG_OPS_FAILED" }],
  ]) {
    const actual = line(error);
    assert.deepEqual(sortedKeys(actual).filter((key) => key !== "detail"), ["code", "phase", "schemaVersion", "status"]);
    assert.equal(actual.code, expected.code);
    assert.equal(actual.detail, expected.detail);
    assert.ok(CATALOG_MANIFEST_OPS_PHASES.includes(actual.phase));
    assert.doesNotMatch(JSON.stringify(actual), SENTINELS);
  }
  // A facade module whose codes drifted is refused before the kernel or any connection.
  const drifted = fixture({ ops: { CATALOG_OPS_ERROR_CODES: [...CATALOG_MANIFEST_OPS_FACADE_CODES, "CATALOG_OPS_NEW"] } });
  await assert.rejects(drifted.run(["status", "--schema=km_ops_cli"]), refused("CATALOG_OPS_FAILED", { phase: "modules" }));
  assert.deepEqual(drifted.names(), ["close"]);
  const partial = fixture({ ops: { applyCatalogPin: undefined } });
  await assert.rejects(partial.run(["status", "--schema=km_ops_cli"]), refused("CATALOG_OPS_FAILED", { phase: "modules" }));
  // The pool is one connection under its own application name, classed `other` by the OPS probe.
  assert.equal(CATALOG_MANIFEST_OPS_POOL_MAX, 1);
  assert.equal(opsActivityClass(CATALOG_MANIFEST_OPS_APPLICATION_NAME), "other");
});

// ---------------------------------------------------------------------------
// C7: cleanup
// ---------------------------------------------------------------------------

test("C7: cleanup closes the pool and the connector on every path, and a cleanup fault never reads as success", async () => {
  const paths = [
    { name: "status", argv: ["status", "--schema=km_ops_cli"] },
    { name: "plan fault", argv: pin(), ops: { async planCatalogPin() { throw Object.assign(new Error("x"), { code: "CATALOG_OPS_STORE_ABSENT" }); } },
      code: "CATALOG_OPS_STORE_ABSENT" },
    { name: "apply fault", argv: [...pin(), ...apply], ops: { async applyCatalogPin() { throw new Error("driver sentinel"); } },
      code: "CATALOG_OPS_FAILED" },
    { name: "receipt fault", argv: pin(), ops: { async planCatalogPin(_, options) { return { ...pinPlan(options), extra: 1 }; } },
      code: "CATALOG_OPS_FAILED" },
  ];
  for (const env of [LOCAL, PRODUCTION]) {
    for (const path of paths) {
      const argv = env === LOCAL ? path.argv : path.argv.filter((arg) => !arg.startsWith("--schema=")
        && !arg.startsWith("--confirm-target=")).concat(path.argv.includes("--mode=apply") ? ["--confirm-target=production"] : []);
      const f = fixture({ ops: path.ops });
      if (path.code === undefined) await f.run(argv, env);
      else await assert.rejects(f.run(argv, env), refused(path.code), path.name);
      const close = f.calls.filter((call) => call[0] === "close");
      assert.equal(close.length, 1, path.name);
      assert.deepEqual(close[0][1].pools, [f.pool], path.name);
      assert.equal(close[0][1].connector, env === PRODUCTION ? f.connector : undefined, path.name);
    }
  }
  // A connection fault after the connector exists still closes the connector.
  const connection = fixture({ createPool: async () => { throw new Error("POSTGRES_CONNECTION_FAILED"); } });
  await assert.rejects(connection.run(["status"], PRODUCTION), refused("POSTGRES_CONNECTION_FAILED", { phase: "connection" }));
  assert.deepEqual(connection.calls.at(-1)[1], { pools: [], connector: connection.connector });
  // A cleanup fault refuses success, and never hides an earlier refusal.
  const closing = async () => { throw new Error("POSTGRES_POOL_CLOSE_FAILED"); };
  await assert.rejects(fixture({ close: closing }).run(["status", "--schema=km_ops_cli"]),
    refused("POSTGRES_POOL_CLOSE_FAILED", { phase: "cleanup" }));
  await assert.rejects(fixture({ close: closing, ops: { async planCatalogPin() {
    throw Object.assign(new Error("x"), { code: "CATALOG_OPS_PIN_FROZEN" }); } } }).run(pin()),
  refused("CATALOG_OPS_PIN_FROZEN", { phase: "plan" }));
});

// ---------------------------------------------------------------------------
// C8: the kernel
// ---------------------------------------------------------------------------

test("C8: the kernel is resolved, and refused, before any connector or pool", async () => {
  const unregistered = { resolveBundledCatalogKernel() { throw Object.assign(new Error("x"), { code: "CATALOG_OPS_KERNEL_UNREGISTERED" }); } };
  for (const [argv, env] of [[["status", "--schema=km_ops_cli"], LOCAL], [["status"], PRODUCTION], [load(), LOCAL],
    [["load", "--version=2", "--source=url", "--envelope-url=https://feed.invalid/catalog/v1/manifest-2.json"], PRODUCTION]]) {
    const f = fixture({ ops: unregistered });
    await assert.rejects(f.run(argv, env), refused("CATALOG_OPS_KERNEL_UNREGISTERED", { phase: "kernel" }));
    assert.deepEqual(f.names(), ["close"], "no source, connector or pool before the kernel");
    assert.deepEqual(f.calls[0][1], { pools: [], connector: undefined });
  }
  // The identity is forwarded when injected, and the bundle's own otherwise.
  const injected = fixture();
  await injected.run(["status", "--schema=km_ops_cli"], LOCAL, { kernelIdentity: { synthetic: true } });
  assert.deepEqual(injected.calls[0], ["kernel", { synthetic: true }]);
  const bundled = fixture();
  await bundled.run(["status", "--schema=km_ops_cli"]);
  assert.deepEqual(bundled.calls[0], ["kernel"]);
  // The real facade: an unbundled build carries no kernel identity, and a null identity is unregistered.
  const { ops } = await realFacade();
  for (const extra of [{}, { kernelIdentity: null },
    { kernelIdentity: { vendorManifestSha256: SHA("0"), computeClosureSha256: SHA("0"), methodVersion: "v0" } }]) {
    const f = fixture({ ops: { resolveBundledCatalogKernel: ops.resolveBundledCatalogKernel } });
    await assert.rejects(f.run(["status", "--schema=km_ops_cli"], LOCAL, extra),
      refused("CATALOG_OPS_KERNEL_UNREGISTERED", { phase: "kernel" }));
    assert.deepEqual(f.names(), ["close"]);
  }
});

// ---------------------------------------------------------------------------
// C9: the basename guard
// ---------------------------------------------------------------------------

test("C9: importing the command does not run it, natively or bundled into another entry", { timeout: 120_000 }, async () => {
  // Natively: this process imported it above and printed nothing; a child that imports it prints nothing either.
  const imported = spawnSync(process.execPath, ["--input-type=module", "-e",
    `await import(${JSON.stringify(pathToFileURL(ENTRY_FILE).href)}); process.stdout.write("imported\\n");`, "--", "--help"],
  { encoding: "utf8", env: {} });
  assert.equal(imported.status, 0, imported.stderr);
  assert.equal(imported.stdout, "imported\n");
  assert.equal(imported.stderr, "");
  // Bundled into another entry, import.meta.url is that entry's file: only the basename guard stops a second CLI.
  const { build } = createRequire(join(CLOUD_RUN, "package.json"))("esbuild");
  const directory = await scratchDirectory(".catalog-manifest-ops-c9-");
  const outfile = join(directory, "other-entry.mjs");
  await build({ stdin: { resolveDir: CLOUD_RUN, sourcefile: "other-entry.mjs", loader: "js", contents:
    `import { ${"CATALOG_MANIFEST_OPS_ENTRY"} } from "./${CATALOG_MANIFEST_OPS_ENTRY}.mjs";\n`
    + "process.stdout.write(`other-entry ${CATALOG_MANIFEST_OPS_ENTRY}\\n`);\n" },
  bundle: true, platform: "node", format: "esm", target: "node22", outfile, external: EXTERNAL, logLevel: "silent",
  // The TypeScript modules sit behind dynamic imports a help run never reaches.
  plugins: [{ name: "typescript-external", setup(context) {
    context.onResolve({ filter: /\.ts$/ }, (args) => ({ path: args.path, external: true }));
  } }] });
  for (const argv of [["--help"], ["status", "--schema=km_ops_cli"], []]) {
    const run = spawnSync(process.execPath, [outfile, ...argv], { encoding: "utf8", env: {} });
    assert.equal(run.status, 0, run.stderr);
    assert.equal(run.stdout, `other-entry ${CATALOG_MANIFEST_OPS_ENTRY}\n`, JSON.stringify(argv));
    assert.equal(run.stderr, "");
  }
  // And without a database the command itself fails closed, on stderr only.
  const unconfigured = spawnSync(process.execPath, [ENTRY_FILE, "status", "--schema=km_ops_cli"], { encoding: "utf8", env: {} });
  assert.equal(unconfigured.status, 1);
  assert.equal(unconfigured.stdout, "");
  assert.deepEqual(JSON.parse(unconfigured.stderr), { schemaVersion: CATALOG_MANIFEST_OPS_RECEIPT_VERSION, status: "failed",
    code: "ANALYTICS_V2_REFRESH_DATABASE_UNCONFIGURED", phase: "configuration" });
});

test("hosted receipt: accepts exact status, load and pin plans and applications", async () => {
  const applyFlags = ["--mode=apply", `--expected-plan-sha256=${PLAN}`, "--confirm-target=production"];
  for (const target of ["production", "staging"]) {
    const env = target === "production" ? PRODUCTION : STAGING;
    const flags = applyFlags.map((flag) => flag.startsWith("--confirm-target=") ? `--confirm-target=${target}` : flag);
    const loadArgs = ["load", "--version=2", "--source=bundled"];
    const urlArgs = ["load", "--version=2", "--source=url",
      "--envelope-url=https://tibotattle.com/catalog/v1/manifest-2.json"];
    const pinArgs = ["pin", "--pin-mode=pinned", "--version=2", "--reason=advance"];
    for (const args of [["status", "--history=1"], loadArgs, [...loadArgs, ...flags], urlArgs, [...urlArgs, ...flags],
      pinArgs, [...pinArgs, ...flags]]) {
      const parsed = parseCatalogManifestOpsArguments(args, env);
      const receipt = await fixture().run(args, env);
      assert.equal(validateCatalogManifestOpsReceipt(receipt, parsed, target), receipt, JSON.stringify(args));
    }
  }
});

test("hosted receipt: refuses mismatched, unsafe, unbounded or incomplete output", async () => {
  const cases = [
    ["status", "--history=1"],
    ["load", "--version=2", "--source=bundled", "--mode=apply", `--expected-plan-sha256=${PLAN}`, "--confirm-target=production"],
    ["pin", "--pin-mode=pinned", "--version=2", "--reason=advance", "--mode=apply",
      `--expected-plan-sha256=${PLAN}`, "--confirm-target=production"],
  ];
  for (const args of cases) {
    const parsed = parseCatalogManifestOpsArguments(args, PRODUCTION);
    const receipt = await fixture().run(args, PRODUCTION);
    const common = [
      (value) => { value.extra = "/private/sentinel"; }, (value) => { value.command = "shadow"; },
      (value) => { value.mode = "unknown"; }, (value) => { value.target = "staging"; },
      (value) => { value.channel = "staging"; }, (value) => { value.clock = "test"; },
      (value) => { value.now = "2026-10-11T12:00:00Z"; }, (value) => { value.now = "invalid"; },
      (value) => { value.kernelId = 0; }, (value) => { delete value.schemaVersion; },
    ];
    const specific = args[0] === "status" ? [
      (value) => { value.pinHistory.push(structuredClone(value.pinHistory[0])); },
      (value) => { value.store.versions[0].payload = "sentinel"; },
      (value) => { value.recompute.pending = 99; }, (value) => { value.recompute.days = 4097; },
    ] : [
      (value) => { value.planSha256 = SHA("c"); }, (value) => { value.after.extra = true; },
      (value) => { value.result.status = "noop"; if (args[0] === "pin") value.result.eventNo = null; },
      (value) => { value.after.effective = { source: "manifest", manifestVersion: 3, manifestDigest: SHA("3") }; },
      (value) => { value.before.head.keyId = "private/path"; },
      ...(args[0] === "load" ? [(value) => { value.source = "url"; }, (value) => { value.candidate.version = 3; }]
        : [(value) => { value.request.reason = "rollback"; }, (value) => { value.recompute.extra = true; }]),
    ];
    for (const mutate of [...common, ...specific]) {
      const bad = structuredClone(receipt);
      mutate(bad);
      assert.throws(() => validateCatalogManifestOpsReceipt(bad, parsed, "production"), /CATALOG_OPS_FAILED/u, String(mutate));
    }
    for (const [request, target] of [[{ ...parsed, nowMs: 0 }, "production"], [{ ...parsed, channel: "production" }, "production"],
      [parsed, null], [parsed, "staging"]]) {
      assert.throws(() => validateCatalogManifestOpsReceipt(receipt, request, target), /CATALOG_OPS_FAILED/u);
    }
    if (parsed.mode === "apply") {
      assert.throws(() => validateCatalogManifestOpsReceipt(receipt, { ...parsed, expectedPlanSha256: SHA("c") }, "production"),
        /CATALOG_OPS_FAILED/u);
      assert.throws(() => validateCatalogManifestOpsReceipt(receipt, { ...parsed, confirmTarget: "staging" }, "production"),
        /CATALOG_OPS_FAILED/u);
    }
  }
});

test("shadow subcommand dispatches help and its own closed failure receipt", () => {
  const help = spawnSync(process.execPath, [ENTRY_FILE, "shadow", "--help"], { encoding: "utf8", env: {} });
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /^Usage: node catalog-manifest-ops\.mjs shadow --manifest=/u);
  assert.equal(help.stderr, "");
  const invalid = spawnSync(process.execPath, [ENTRY_FILE, "shadow", "--manifest=bad"], { encoding: "utf8", env: {} });
  assert.equal(invalid.status, 2);
  assert.equal(invalid.stdout, "");
  assert.deepEqual(JSON.parse(invalid.stderr), { schemaVersion: "analytics-catalog-shadow-receipt-v1",
    status: "failed", code: "ANALYTICS_V2_CATALOG_SHADOW_ARGUMENT_INVALID", phase: "configuration" });
});
