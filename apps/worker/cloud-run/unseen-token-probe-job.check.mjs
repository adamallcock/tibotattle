/**
 * Offline checks of the K-DETECT job (S-OPS C, unseen-token-probe-job.mjs):
 * the closed environment (the OPS probe contract's), the closed arguments,
 * the composition of the pinned compare (channel, code-pinned keys, clock,
 * bounds), the closed catalog fault codes and the verdict-free failure line,
 * the deadline, the bundled entry's exact usage text and refusals, its
 * basename guard, and the modules the bundle reaches. No database, network,
 * provider or credential: the pool, connector and selection read are
 * recording fakes over the job bundled by esbuild with the image's build
 * plugins. The job over a real catalog store and real typed rows is
 * postgres-test/unseen-token-probe-job.spec.mjs. Every value is synthetic.
 *
 * The job statically imports src/ TypeScript modules, which only a bundle
 * loads under Node: the bundles are written under the ignored dist/ directory
 * (so their external packages resolve from this directory's node_modules) and
 * removed afterwards.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join, relative, resolve } from "node:path";
import test, { after, before } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import frozenManifest2 from "../catalog/manifest-0002.json" with { type: "json" };
import { cloudRunBuildPlugins } from "./node-host-build.mjs";
import { OPS_PROBE_JOBS } from "./ops-probe-contract.mjs";
import { UNSEEN_TOKEN_PROBE_SCHEMA, UNSEEN_TOKEN_PROBE_VERDICTS } from "./unseen-token-probe.mjs";

const CLOUD_RUN = dirname(fileURLToPath(import.meta.url));
const WORKER_ROOT = resolve(CLOUD_RUN, "..");
const JOB_FILE = join(CLOUD_RUN, "unseen-token-probe-job.mjs");
const EXTERNAL = ["@google-cloud/cloud-sql-connector", "google-auth-library", "jsonc-parser", "pg"];
const DEFINITION = OPS_PROBE_JOBS["unseen-token-probe"];
const COMMIT = "0123456789abcdef0123456789abcdef01234567";
const CONNECTION = "synthetic-ops-project:us-east1:synthetic-primary";
const IAM_USER = "synthetic-runtime@synthetic-ops-project.iam";
const NOW = Date.parse("2026-10-02T05:15:00.000Z");
const DAY = "2026-10-01";
/** Text that must never appear in any output: it stands for a message, a row value or a credential. */
const SENTINEL = "SENTINEL-must-not-leak-4b1c";
const ENV = Object.freeze({
  CLOUD_RUN_JOB: "synthetic-unseen-token-probe",
  DEPLOYMENT_SOURCE_COMMIT: COMMIT,
  OPS_PROBE_TARGET: "production",
  PRIMARY_INSTANCE_CONNECTION_NAME: CONNECTION,
  PRIMARY_DATABASE: "synthetic_primary",
  PRIMARY_SCHEMA: "synthetic_schema",
  POSTGRES_IAM_USER: IAM_USER,
});
const ROWS = Object.freeze([
  { dimension: "model", token: "gpt-5.5", records: "12" },
  { dimension: "model", token: "synthetic-km-ops-model", records: "3" },
  { dimension: "speed", token: "standard", records: "15" },
  { dimension: "plan", token: "pro", records: "15" },
]);

const scratch = [];
let job;
let entry;
let metafile;

async function scratchDirectory(prefix) {
  await mkdir(join(CLOUD_RUN, "dist"), { recursive: true });
  const path = await mkdtemp(join(CLOUD_RUN, "dist", prefix));
  scratch.push(path);
  return path;
}

const { build } = createRequire(join(CLOUD_RUN, "package.json"))("esbuild");
const BUILD = Object.freeze({ bundle: true, platform: "node", format: "esm", target: "node22", external: EXTERNAL,
  logLevel: "silent", plugins: cloudRunBuildPlugins(WORKER_ROOT) });

before(async () => {
  // The job's exports with the classes its bundle closes over, in one module graph.
  const harness = join(await scratchDirectory(".unseen-token-probe-job-harness-"), "job-harness.mjs");
  await build({ ...BUILD, outfile: harness, stdin: { resolveDir: CLOUD_RUN, sourcefile: "job-harness.mjs", loader: "js",
    contents: [
      "export * from \"./unseen-token-probe-job.mjs\";",
      "export { OpsProbeError } from \"./ops-probe-contract.mjs\";",
      "export { CatalogStoreError, CATALOG_STORE_ERROR_CODES } from \"../src/catalog-store-read.ts\";",
      "export { catalogTrustedKeys } from \"../src/catalog-manifest-keys.ts\";",
      "export { PostgresStorageError } from \"../src/postgres-client.ts\";",
    ].join("\n") } });
  job = await import(pathToFileURL(harness).href);
  // The entry exactly as the image builds it (build.mjs's plugins and externals).
  const directory = await scratchDirectory(".unseen-token-probe-job-entry-");
  const result = await build({ ...BUILD, entryPoints: { "unseen-token-probe-job": JOB_FILE }, outdir: directory,
    entryNames: "[name]", outExtension: { ".js": ".mjs" }, metafile: true });
  entry = join(directory, "unseen-token-probe-job.mjs");
  metafile = result.metafile;
});

after(async () => { for (const path of scratch) await rm(path, { recursive: true, force: true }); });

const isCode = (code, extra = {}) => (error) => {
  assert.equal(error?.code, code);
  for (const [key, value] of Object.entries(extra)) assert.equal(error[key], value, key);
  return true;
};

const compiledSelection = () => ({ tablesPresent: true, pinEventNo: 1, pin: { mode: "pinned", version: 1 },
  resolvedVersion: 1, manifestVersion: 1, manifestDigest: null, compiledReason: "manifest_1", source: "compiled",
  verified: null, registrySha256: null });

function manifestSelection(version = 3) {
  const manifest = structuredClone(frozenManifest2);
  manifest.version = version;
  manifest.models.push({ ...structuredClone(manifest.models[0]), id: "synthetic-km-ops-model" });
  return { tablesPresent: true, pinEventNo: 4, pin: { mode: "pinned", version }, resolvedVersion: version,
    manifestVersion: version, manifestDigest: "a".repeat(64), compiledReason: null, source: "manifest",
    verified: { manifest, payloadText: SENTINEL, digest: "a".repeat(64), keyId: "catalog-prod-2026a", version },
    registrySha256: "b".repeat(64) };
}

/** A recording fake dependency set: connector, IAM pool, client and selection read. */
function fixture({ selection = compiledSelection, read, rows = ROWS, query, createIamPool, connect, close,
  clock = [NOW] } = {}) {
  const calls = [];
  const statements = [];
  const connector = { synthetic: true };
  const client = {
    async query(text) {
      statements.push(text.split("\n")[0]);
      if (query !== undefined) await query(text);
      return text.startsWith("SELECT") ? { rows: rows.map((row) => ({ ...row })) } : { rows: [] };
    },
    release(discard) { calls.push(["release", discard]); },
  };
  const pool = {
    async connect() {
      calls.push(["connect"]);
      if (connect !== undefined) await connect();
      return client;
    },
  };
  const times = [...clock];
  const now = () => (times.length > 1 ? times.shift() : times[0]);
  const dependencies = {
    createConnector() { calls.push(["connector"]); return connector; },
    async createIamPool(options) {
      calls.push(["pool", { ...options, connector: options.connector === connector }]);
      if (createIamPool !== undefined) return createIamPool(options);
      return pool;
    },
    async readCatalogSelectionFromPool(options) {
      calls.push(["selection", { ...options, pool: options.pool === pool }]);
      if (read !== undefined) return read(options);
      return selection();
    },
    async closeResources(resources) {
      calls.push(["close", { pools: resources.pools.map((entry) => entry === pool), connector: resources.connector === connector }]);
      if (close !== undefined) await close(resources);
    },
  };
  return {
    calls, statements, names: () => calls.map((call) => call[0]),
    run: (argv = [], env = ENV) => job.runUnseenTokenProbeJob({ argv, env, dependencies, now }),
  };
}

// ---------------------------------------------------------------------------
// Configuration

test("the environment is the OPS probe contract's and is refused before any connection", async () => {
  assert.equal(job.UNSEEN_TOKEN_PROBE_JOB, "unseen-token-probe");
  assert.equal(job.UNSEEN_TOKEN_PROBE_JOB_ENTRY, DEFINITION.entry);
  assert.equal(job.UNSEEN_TOKEN_PROBE_JOB_ENTRY, "unseen-token-probe-job");
  const refusals = {
    OPS_PROBE_HOST_MODE_FORBIDDEN: { HOST_MODE: "postgres-production" },
    OPS_PROBE_CONTEXT_INVALID: { K_SERVICE: "synthetic-service" },
    OPS_PROBE_LOCAL_ENDPOINT_FORBIDDEN: { PG_TEST_SOCKET: "/private/tmp/tibotattle-pg-synthetic/socket" },
    OPS_PROBE_TUNABLE_FORBIDDEN: { OPS_PROBE_CATALOG_VERSION: "2" },
    OPS_PROBE_SECRET_FORBIDDEN: { CATALOG_TRUSTED_KEYS_TOKEN: SENTINEL },
    OPS_PROBE_TARGET_INVALID: { OPS_PROBE_TARGET: "test" },
    PRIMARY_SCHEMA_INVALID: { PRIMARY_SCHEMA: "Bad-Schema" },
  };
  for (const [code, extra] of Object.entries(refusals)) {
    const f = fixture();
    await assert.rejects(f.run([], { ...ENV, ...extra }), (error) => error instanceof job.OpsProbeError && isCode(code)(error),
      code);
    assert.deepEqual(f.names(), [], `${code}: nothing is opened`);
  }
  for (const name of ["CLOUD_RUN_JOB", "DEPLOYMENT_SOURCE_COMMIT", "OPS_PROBE_TARGET", "PRIMARY_INSTANCE_CONNECTION_NAME",
    "PRIMARY_DATABASE", "PRIMARY_SCHEMA", "POSTGRES_IAM_USER"]) {
    const f = fixture();
    const env = { ...ENV };
    delete env[name];
    await assert.rejects(f.run([], env), isCode(`${name}_MISSING`));
    assert.deepEqual(f.names(), []);
  }
});

test("arguments are closed: none, --day=YYYY-MM-DD before today, or --help alone", async () => {
  const parse = job.parseUnseenTokenProbeJobArguments;
  assert.deepEqual(parse([]), { help: false, day: null });
  assert.deepEqual(parse([`--day=${DAY}`]), { help: false, day: DAY });
  assert.deepEqual(parse(["--help"]), { help: true, day: null });
  for (const argv of [["--help", `--day=${DAY}`], [`--day=${DAY}`, "--help"], ["--day="], ["--day=2026-02-30"],
    ["--day=yesterday"], ["--day", DAY], [`--day=${DAY}`, `--day=${DAY}`], ["--schema=synthetic_schema"], ["-h"], ["help"],
    [`--DAY=${DAY}`], ["--probe=log-redaction"], [7], "argv"]) {
    assert.throws(() => parse(argv), (error) => error?.usage === true
      && /^UNSEEN_TOKEN_PROBE_(?:ARGUMENT|DAY)_INVALID$/u.test(error.code), JSON.stringify(argv));
  }
  // The help run opens nothing, whatever the environment.
  const help = fixture();
  assert.deepEqual(await help.run(["--help"], {}), { status: "help" });
  assert.deepEqual(help.names(), []);
  // Today, or a later day, is incomplete: refused as usage before any connection.
  for (const day of ["2026-10-02", "2026-10-03"]) {
    const f = fixture();
    await assert.rejects(f.run([`--day=${day}`]), isCode("UNSEEN_TOKEN_PROBE_DAY_INVALID", { usage: true }), day);
    assert.deepEqual(f.names(), []);
  }
  const usage = job.UNSEEN_TOKEN_PROBE_JOB_USAGE;
  assert.match(usage, /^Usage: node unseen-token-probe-job\.mjs \[--day=YYYY-MM-DD\]\n/u);
  assert.match(usage, /05:15 UTC/u);
  assert.equal(DEFINITION.schedule, "15 5 * * *", "the usage text names the definition's schedule");
});

// ---------------------------------------------------------------------------
// The pinned compare

test("the run reads the pin with the code-pinned keys of its target's channel, then counts the previous UTC day under that catalog", async () => {
  for (const target of ["production", "staging"]) {
    const f = fixture();
    const result = await f.run([], { ...ENV, OPS_PROBE_TARGET: target });
    assert.equal(result.exitCode, 0);
    assert.deepEqual(f.names(), ["connector", "pool", "selection", "connect", "release", "close"]);
    assert.deepEqual(f.calls[1][1], { connector: true, instanceConnectionName: CONNECTION, database: "synthetic_primary",
      user: IAM_USER, max: DEFINITION.pools.primary, applicationName: DEFINITION.applicationName });
    assert.deepEqual(f.calls[1][1].max, 1);
    const read = f.calls[2][1];
    assert.deepEqual(read, { pool: true, schema: "synthetic_schema", trustedKeys: job.catalogTrustedKeys(target), nowMs: NOW });
    assert.deepEqual(read.trustedKeys.map(({ keyId }) => keyId), [`catalog-${target === "production" ? "prod" : "staging"}-2026a`,
      `catalog-${target === "production" ? "prod" : "staging"}-2026b`]);
    assert.deepEqual(f.calls.at(-2), ["release", false]);
    assert.deepEqual(f.calls.at(-1), ["close", { pools: [true], connector: true }]);
    // One bounded read-only transaction: the definition's statement and lock timeouts, right after BEGIN.
    assert.deepEqual(f.statements, ["BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY",
      `SET LOCAL statement_timeout = ${DEFINITION.statementTimeoutMilliseconds}`,
      `SET LOCAL lock_timeout = ${DEFINITION.lockTimeoutMilliseconds}`,
      "SELECT source.dimension, dictionary.value AS token, count(*)::bigint AS records", "COMMIT"]);
    const { report } = result;
    assert.deepEqual([report.schema, report.day, report.catalogManifestVersion, report.verdict],
      [UNSEEN_TOKEN_PROBE_SCHEMA, DAY, 1, "unseen"]);
    assert.ok(UNSEEN_TOKEN_PROBE_VERDICTS.includes(report.verdict));
    assert.deepEqual(report.dimensions.model.unseen, [{ token: "synthetic-km-ops-model", records: 3 }]);
  }
  // Under a pinned manifest >= 2 the compare follows that manifest: the model it names is no longer unseen.
  const pinned = fixture({ selection: () => manifestSelection(3) });
  const { report } = await pinned.run([`--day=2026-09-30`]);
  assert.deepEqual([report.day, report.catalogManifestVersion, report.catalogVersion, report.verdict],
    ["2026-09-30", 3, frozenManifest2.compat.catalogVersion, "clear"]);
  // The line carries counts and listed vocabulary only: no envelope, key, schema, user or SQL.
  const text = JSON.stringify(report);
  for (const forbidden of [SENTINEL, "catalog-prod-2026a", "synthetic_schema", "synthetic_primary", IAM_USER, CONNECTION,
    "SELECT", "a".repeat(64)]) {
    assert.equal(text.includes(forbidden), false, forbidden);
  }
});

test("a pin fault is a named catalog code with no verdict, never a fallback to the compiled catalog", async () => {
  assert.deepEqual(Object.keys(job.UNSEEN_TOKEN_PROBE_CATALOG_CODES).filter((code) => !job.CATALOG_STORE_ERROR_CODES.includes(code)),
    [], "every mapped store code is a store code");
  const expected = Object.fromEntries(job.CATALOG_STORE_ERROR_CODES.map((code) => [code,
    job.UNSEEN_TOKEN_PROBE_CATALOG_CODES[code] ?? job.UNSEEN_TOKEN_PROBE_CATALOG_UNAVAILABLE]));
  assert.deepEqual([expected.CATALOG_STORE_TAMPERED, expected.CATALOG_STORE_KEY_UNTRUSTED, expected.CATALOG_PIN_NOT_ACTIVE,
    expected.CATALOG_STORE_SCHEMA_UNSUPPORTED, expected.CATALOG_STORE_UNAVAILABLE], ["UNSEEN_TOKEN_PROBE_CATALOG_TAMPERED",
    "UNSEEN_TOKEN_PROBE_CATALOG_KEY_UNTRUSTED", "UNSEEN_TOKEN_PROBE_CATALOG_PIN_NOT_ACTIVE",
    "UNSEEN_TOKEN_PROBE_CATALOG_SCHEMA_UNSUPPORTED", "UNSEEN_TOKEN_PROBE_CATALOG_UNAVAILABLE"]);
  const faults = [
    ...job.CATALOG_STORE_ERROR_CODES.map((code) => [new job.CatalogStoreError(code), expected[code]]),
    [new job.PostgresStorageError("timeout", "catalog_manifest.read_selection"), "UNSEEN_TOKEN_PROBE_CATALOG_UNAVAILABLE"],
    [new job.PostgresStorageError("unavailable", "catalog_manifest.read_selection.connect"), "UNSEEN_TOKEN_PROBE_CATALOG_UNAVAILABLE"],
    [Object.assign(new Error(SENTINEL), { code: "CATALOG_STORE_TAMPERED" }), "UNSEEN_TOKEN_PROBE_CATALOG_UNAVAILABLE"],
    [new TypeError(SENTINEL), "UNSEEN_TOKEN_PROBE_CATALOG_UNAVAILABLE"],
  ];
  for (const [fault, code] of faults) {
    const f = fixture({ read: async () => { throw fault; } });
    let thrown;
    await assert.rejects(f.run(), (error) => { thrown = error; return isCode(code)(error); }, String(fault.code));
    assert.deepEqual(f.names(), ["connector", "pool", "selection", "close"], "no token read without the pinned catalog");
    const line = job.unseenTokenProbeJobFailureLine(thrown);
    assert.deepEqual(line, { schema: UNSEEN_TOKEN_PROBE_SCHEMA, status: "failed", code });
    assert.equal("verdict" in line, false);
  }
  // A selection the probe cannot read is refused, never treated as compiled.
  const invalid = {
    "not an object": () => null,
    "compiled above version 1": () => ({ ...compiledSelection(), manifestVersion: 2 }),
    "compiled with a manifest": () => ({ ...compiledSelection(), verified: manifestSelection(2).verified }),
    "a manifest without its envelope": () => ({ ...manifestSelection(2), verified: null }),
    "a manifest of another version": () => ({ ...manifestSelection(3), manifestVersion: 4 }),
    "a manifest selection of version 1": () => ({ ...manifestSelection(1) }),
    "an unknown source": () => ({ ...compiledSelection(), source: "file" }),
    "a manifest the probe cannot read": () => {
      const selection = manifestSelection(2);
      selection.verified.manifest.models = "all";
      return selection;
    },
  };
  for (const [name, selection] of Object.entries(invalid)) {
    const f = fixture({ selection });
    await assert.rejects(f.run(), isCode("UNSEEN_TOKEN_PROBE_CATALOG_INVALID"), name);
    assert.deepEqual(f.names(), ["connector", "pool", "selection", "close"], name);
  }
});

test("connection and read faults are closed codes; cleanup runs on every path and keeps the first failure", async () => {
  const cases = [
    [{ createIamPool: async () => { throw new Error("POSTGRES_CONNECTION_FAILED"); } }, "POSTGRES_CONNECTION_FAILED",
      ["connector", "pool", "close"]],
    [{ createIamPool: async () => { throw new Error("CLOUD_SQL_CONNECTOR_OPTIONS_FAILED"); } }, "CLOUD_SQL_CONNECTOR_OPTIONS_FAILED",
      ["connector", "pool", "close"]],
    [{ createIamPool: async () => { throw new Error(SENTINEL); } }, "UNSEEN_TOKEN_PROBE_CONNECTION_FAILED",
      ["connector", "pool", "close"]],
    [{ connect: async () => { throw new Error(SENTINEL); } }, "UNSEEN_TOKEN_PROBE_CONNECTION_FAILED",
      ["connector", "pool", "selection", "connect", "close"]],
    [{ query: async (text) => { if (text.startsWith("SELECT")) throw Object.assign(new Error(SENTINEL), { code: "57014" }); } },
      "UNSEEN_TOKEN_PROBE_READ_TIMEOUT", ["connector", "pool", "selection", "connect", "release", "close"]],
    [{ query: async (text) => { if (text.startsWith("SELECT")) throw Object.assign(new Error(SENTINEL), { code: "55P03" }); } },
      "UNSEEN_TOKEN_PROBE_READ_TIMEOUT", ["connector", "pool", "selection", "connect", "release", "close"]],
    [{ query: async (text) => { if (text.startsWith("SELECT")) throw Object.assign(new Error(SENTINEL), { code: "42P01" }); } },
      "UNSEEN_TOKEN_PROBE_READ_FAILED", ["connector", "pool", "selection", "connect", "release", "close"]],
    [{ rows: [{ dimension: "provider", token: "x", records: "1" }] }, "UNSEEN_TOKEN_PROBE_ROWS_INVALID",
      ["connector", "pool", "selection", "connect", "release", "close"]],
    [{ close: async () => { throw new Error("POSTGRES_POOL_CLOSE_FAILED"); } }, "POSTGRES_POOL_CLOSE_FAILED",
      ["connector", "pool", "selection", "connect", "release", "close"]],
    [{ read: async () => { throw new job.CatalogStoreError("CATALOG_STORE_TAMPERED"); },
      close: async () => { throw new Error("CLOUD_SQL_CONNECTOR_CLOSE_FAILED"); } }, "UNSEEN_TOKEN_PROBE_CATALOG_TAMPERED",
    ["connector", "pool", "selection", "close"]],
  ];
  for (const [options, code, names] of cases) {
    const f = fixture(options);
    let thrown;
    await assert.rejects(f.run(), (error) => { thrown = error; return true; }, code);
    // cloud-sql.mjs's constant messages carry no `code`; the failure line names them all the same.
    assert.equal(job.unseenTokenProbeJobFailureLine(thrown).code, code);
    assert.equal(thrown.usage === true, false, code);
    assert.deepEqual(f.names(), names, code);
    const release = f.calls.find((call) => call[0] === "release");
    // A driver failure discards its connection; a refused report keeps it.
    if (release !== undefined) assert.equal(release[1], /^UNSEEN_TOKEN_PROBE_READ_/u.test(code), code);
    assert.equal(JSON.stringify(job.unseenTokenProbeJobFailureLine(thrown)).includes(SENTINEL), false);
  }
  // An uncoded failure is generic, never its message.
  assert.deepEqual(job.unseenTokenProbeJobFailureLine(new Error(SENTINEL)),
    { schema: UNSEEN_TOKEN_PROBE_SCHEMA, status: "failed", code: "UNSEEN_TOKEN_PROBE_FAILED" });
  assert.deepEqual(job.unseenTokenProbeJobFailureLine(Object.assign(new Error(SENTINEL), { code: "XX000" })).code,
    "UNSEEN_TOKEN_PROBE_FAILED");
  assert.deepEqual(job.unseenTokenProbeJobFailureLine(null).code, "UNSEEN_TOKEN_PROBE_FAILED");
});

test("the deadline: nothing is read once it has passed, and the token read never outlives it", async () => {
  const deadline = DEFINITION.deadlineSeconds * 1_000;
  // Past the deadline once the pool exists: no catalog read, no token read.
  const late = fixture({ clock: [NOW, NOW + deadline] });
  await assert.rejects(late.run(), isCode("UNSEEN_TOKEN_PROBE_DEADLINE_EXCEEDED"));
  assert.deepEqual(late.names(), ["connector", "pool", "close"]);
  // A slow pin read leaves 30 s: the read's statement timeout is cut to fit.
  const slow = fixture({ clock: [NOW, NOW, NOW + deadline - 30_000] });
  await slow.run();
  assert.equal(slow.statements[1], "SET LOCAL statement_timeout = 30000");
  assert.equal(slow.statements[2], `SET LOCAL lock_timeout = ${DEFINITION.lockTimeoutMilliseconds}`);
  // Under the minimum left, the read is not started.
  const spent = fixture({ clock: [NOW, NOW, NOW + deadline - job.UNSEEN_TOKEN_PROBE_JOB_MIN_READ_MILLISECONDS + 1] });
  await assert.rejects(spent.run(), isCode("UNSEEN_TOKEN_PROBE_DEADLINE_EXCEEDED"));
  assert.deepEqual(spent.names(), ["connector", "pool", "selection", "close"]);
  assert.ok(DEFINITION.deadlineSeconds < DEFINITION.timeoutSeconds);
  // A clock that is not a safe instant is refused before anything opens.
  for (const bad of [Number.NaN, -1, 1.5]) {
    const f = fixture({ clock: [bad] });
    await assert.rejects(f.run(), isCode("UNSEEN_TOKEN_PROBE_CLOCK_INVALID"));
    assert.deepEqual(f.names(), []);
  }
});

// ---------------------------------------------------------------------------
// The bundled entry

const runEntry = (file, argv, env = {}) => spawnSync(process.execPath, [file, ...argv],
  { encoding: "utf8", env: { PATH: process.env.PATH ?? "", ...env }, timeout: 60_000 });

test("the bundled entry prints exactly its usage, and every refusal is one verdict-free line on stderr", () => {
  const help = runEntry(entry, ["--help"]);
  assert.equal(help.status, 0, help.stderr);
  assert.equal(help.stdout, job.UNSEEN_TOKEN_PROBE_JOB_USAGE, "exactly the job's text: the bundled probe CLI did not run");
  assert.equal(help.stderr, "");
  const refusals = [
    [["--bogus"], {}, 2, "UNSEEN_TOKEN_PROBE_ARGUMENT_INVALID"],
    [["--help", `--day=${DAY}`], {}, 2, "UNSEEN_TOKEN_PROBE_ARGUMENT_INVALID"],
    [["--schema=synthetic_schema"], {}, 2, "UNSEEN_TOKEN_PROBE_ARGUMENT_INVALID"],
    [["--day=2026-02-30"], {}, 2, "UNSEEN_TOKEN_PROBE_DAY_INVALID"],
    [[], {}, 1, "CLOUD_RUN_JOB_MISSING"],
    [[], { ...ENV, PG_TEST_SOCKET: "/private/tmp/tibotattle-pg-synthetic/socket" }, 1, "OPS_PROBE_LOCAL_ENDPOINT_FORBIDDEN"],
    [[], { ...ENV, HOST_MODE: "postgres-production" }, 1, "OPS_PROBE_HOST_MODE_FORBIDDEN"],
    [[], { ...ENV, SYNTHETIC_PASSWORD: SENTINEL }, 1, "OPS_PROBE_SECRET_FORBIDDEN"],
  ];
  for (const [argv, env, status, code] of refusals) {
    const run = runEntry(entry, argv, env);
    assert.equal(run.status, status, `${code}: ${run.stderr}`);
    assert.equal(run.stdout, "", code);
    const lines = run.stderr.trim().split("\n");
    assert.equal(lines.length, 1, code);
    assert.deepEqual(JSON.parse(lines[0]), { schema: UNSEEN_TOKEN_PROBE_SCHEMA, status: "failed", code });
    assert.equal(run.stderr.includes(SENTINEL), false);
  }
});

test("importing the job runs nothing: bundled into another entry, only that entry's own CLI runs", { timeout: 120_000 }, async () => {
  // The harness above imported it in this process and printed nothing. Bundled
  // into another entry, import.meta.url is that entry's file: the basename
  // guards alone stop both the job's CLI and the probe module's CLI.
  const outfile = join(await scratchDirectory(".unseen-token-probe-job-other-"), "other-entry.mjs");
  await build({ ...BUILD, outfile, stdin: { resolveDir: CLOUD_RUN, sourcefile: "other-entry-source.mjs", loader: "js",
    contents: "import { UNSEEN_TOKEN_PROBE_JOB_ENTRY } from \"./unseen-token-probe-job.mjs\";\n"
      + "process.stdout.write(`other-entry ${UNSEEN_TOKEN_PROBE_JOB_ENTRY}\\n`);\n" } });
  for (const argv of [["--help"], [`--day=${DAY}`], ["--schema=synthetic_schema", "--force"], []]) {
    const run = runEntry(outfile, argv, ENV);
    assert.equal(run.status, 0, run.stderr);
    assert.equal(run.stdout, "other-entry unseen-token-probe-job\n", JSON.stringify(argv));
    assert.equal(run.stderr, "");
  }
});

test("the bundle reaches the pin through the D2 read module only: no loader, pin writer, facade, kernel or host", async () => {
  const output = Object.values(metafile.outputs).find((candidate) => candidate.entryPoint !== undefined);
  const inputs = Object.keys(output.inputs).map((path) => relative(WORKER_ROOT, resolve(process.cwd(), path)));
  for (const required of [join("cloud-run", "unseen-token-probe-job.mjs"), join("cloud-run", "unseen-token-probe.mjs"),
    join("cloud-run", "ops-probe-contract.mjs"), join("cloud-run", "cloud-sql.mjs"), join("src", "catalog-store-read.ts"),
    join("src", "catalog-manifest.ts"), join("src", "catalog-manifest-keys.ts"), join("src", "postgres-client.ts")]) {
    assert.ok(inputs.includes(required), required);
  }
  for (const forbidden of [join("src", "postgres-catalog-store.ts"), join("src", "catalog-operations.ts"),
    join("src", "catalog-binding-capabilities.ts"), join("cloud-run", "analytics-refresh.mjs"),
    join("cloud-run", "catalog-manifest-ops.mjs"), join("cloud-run", "server.mjs")]) {
    assert.equal(inputs.includes(forbidden), false, forbidden);
  }
  assert.deepEqual(inputs.filter((path) => path.startsWith(`vendor${"/"}`)), [], "a service entry bundles no vendored kernel");
  const source = await readFile(JOB_FILE, "utf8");
  // Trust is the code pins of the channel: no trust list from the environment or arguments.
  assert.match(source, /trustedKeys: catalogTrustedKeys\(channel\)/u);
  assert.doesNotMatch(source, /process\.env\.[A-Z_]*KEY|TRUSTED_KEYS_FILE/u);
});
