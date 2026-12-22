// Exercise the built shadow with a real PostgreSQL snapshot and an ephemeral
// signing key. The full retained-source replay is covered by catalog-e2e.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import pg from "pg";
import { createServer } from "vite";
import { analyticsKernelDefines, computeAnalyticsKernelIdentity } from "../cloud-run/analytics-kernel-closure.mjs";
import { partitionCloudRunBuildOptions } from "../cloud-run/node-host-build.mjs";
import { applyCurrentPostgresMigrations } from "../cloud-run/postgres-migrations.mjs";
import { catalogE2eSequence } from "../scripts/catalog-e2e-fixtures.mjs";
import { readBuildEntries } from "../scripts/v0x-admission-price-readers.mjs";
import { postgresTestEndpoint } from "./staged-migrations-harness.mjs";

const runFile = promisify(execFile);
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const cloud = join(root, "cloud-run");
const entry = join(cloud, "analytics-catalog-shadow.mjs");
const now = "2026-12-21T16:00:00.000Z";
const endpoint = await postgresTestEndpoint();
const skip = endpoint === null ? "set PG_TEST_SOCKET or PG_TEST_HOST to a local PostgreSQL 17" : false;
let vite, pool, scratch, sequence, kernel, ops, binding, keyFile;
const bundles = {}, schemas = [];

before(async () => {
  if (skip) return;
  sequence = await catalogE2eSequence();
  vite = await createServer({ root, configFile: false, server: { middlewareMode: true, hmr: false, watch: null },
    appType: "custom", logLevel: "silent" });
  [ops, binding] = await Promise.all(["/src/catalog-operations.ts", "/src/catalog-shadow-binding.ts"].map((p) => vite.ssrLoadModule(p)));
  const { entries, external } = await readBuildEntries(cloud);
  const options = { entryPoints: Object.fromEntries(entries.map(({ name, file }) => [name, join(cloud, file)])),
    bundle: true, platform: "node", format: "esm", target: "node22", outdir: join(cloud, "dist"),
    entryNames: "[name]", outExtension: { ".js": ".mjs" }, external, logLevel: "silent", metafile: true };
  const analytics = partitionCloudRunBuildOptions(options, root).analytics;
  const { build } = createRequire(join(cloud, "package.json"))("esbuild");
  const identity = await computeAnalyticsKernelIdentity({ build, options: analytics,
    vendorRoot: join(root, "vendor", "analytics-d43c8f92"), cwd: cloud });
  kernel = (await vite.ssrLoadModule("/src/analytics-v2/kernel.ts")).analyticsV2KernelRegistry()
    .find((candidate) => candidate.computeClosureSha256 === identity.computeClosureSha256);
  assert.ok(kernel, "the built kernel is registered");
  await mkdir(join(cloud, "dist"), { recursive: true });
  scratch = await mkdtemp(join(cloud, "dist", ".catalog-shadow-test-"));
  for (const variant of ["production", "pre-integration"]) {
    const outdir = join(scratch, variant);
    const disabled = { name: "disable-refresh", setup(build) {
      build.onLoad({ filter: /[\\/]src[\\/]catalog-binding-capabilities\.ts$/ }, async (args) => {
        const source = await readFile(args.path, "utf8");
        const contents = source.replace(/^(\s*)refresh: true,$/mu, "$1refresh: false,");
        assert.notEqual(contents, source);
        return { contents, loader: "ts" };
      });
    } };
    await build({ ...analytics, entryPoints: { "analytics-catalog-shadow": entry }, outdir, absWorkingDir: cloud,
      define: { ...analytics.define, ...analyticsKernelDefines(identity) },
      plugins: variant === "pre-integration" ? [disabled, ...analytics.plugins] : analytics.plugins });
    bundles[variant] = join(outdir, "analytics-catalog-shadow.mjs");
  }
  keyFile = join(scratch, "trusted.json");
  await writeFile(keyFile, JSON.stringify(sequence.trustedKeys), { mode: 0o600, flag: "wx" });
  pool = new pg.Pool({ ...endpoint, ssl: false, max: 5, connectionTimeoutMillis: 5000 });
  assert.match((await pool.query("SELECT version() AS v")).rows[0].v, /^PostgreSQL 17\./u);
});
after(async () => {
  if (pool) {
    for (const schema of schemas) await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await pool.end();
  }
  if (scratch) await rm(scratch, { recursive: true, force: true });
  await vite?.close();
});
async function schema() {
  const s = `km_shadow_${randomBytes(6).toString("hex")}`;
  schemas.push(s);
  await pool.query(`CREATE SCHEMA "${s}"`);
  await applyCurrentPostgresMigrations({ role: "primary", schema: s, pool });
  return s;
}
const context = (schema) => ({ schema, target: null, channel: "staging", nowMs: Date.parse(now), kernel,
  trustedKeys: sequence.trustedKeys });
async function load(s, version) {
  const envelopeText = sequence.envelopes.find((e) => e.version === version).envelopeText;
  const options = { ...context(s), envelopeText, expectedVersion: version, allowEffectiveChange: false };
  const plan = await ops.planCatalogManifestLoad(pool, options);
  await ops.applyCatalogManifestLoad(pool, { ...options, expectedPlanSha256: plan.planSha256 });
}
async function pin(s, version) {
  const options = { ...context(s), request: { mode: "pinned", version, reason: "advance", unfreeze: false,
    shadow: null, acceptVerdict: null } };
  const plan = await ops.planCatalogPin(pool, options);
  await ops.applyCatalogPin(pool, { ...options, expectedPlanSha256: plan.planSha256 });
}
function env() {
  const result = { PATH: process.env.PATH ?? "", ANALYTICS_V2_TEST_CLOCK: "1",
    ANALYTICS_V2_CATALOG_TEST_TRUSTED_KEYS_FILE: keyFile };
  for (const name of ["PG_TEST_SOCKET", "PG_TEST_HOST", "PG_TEST_PORT", "PG_TEST_USER", "PG_TEST_DATABASE", "PG_TEST_PASSWORD"]) {
    if (process.env[name]) result[name] = process.env[name];
  }
  return result;
}
async function shadow(s, version, variant = "production") {
  try {
    const { stdout, stderr } = await runFile(process.execPath, [bundles[variant], `--manifest=${version}`,
      `--schema=${s}`, `--now=${now}`], { env: env(), cwd: cloud, timeout: 120000, maxBuffer: 4 * 1024 * 1024 });
    assert.equal(stderr, "");
    return { receipt: JSON.parse(stdout.trim()) };
  } catch (error) {
    if (typeof error?.code !== "number") throw error;
    assert.equal(error.stdout, "");
    return { failure: JSON.parse(error.stderr.trim()) };
  }
}
async function counts(s) {
  return (await pool.query(`SELECT (SELECT count(*)::int FROM "${s}".catalog_pin_events) pins,
    (SELECT count(*)::int FROM "${s}".analytics_v2_published_daily) days,
    (SELECT count(*)::int FROM "${s}".catalog_recompute_days) queued`)).rows[0];
}
test("compiled shadow is read-only and reproducible in a real bundle", { skip, timeout: 600000 }, async () => {
  const s = await schema(), before = await counts(s);
  const { runAnalyticsCatalogShadow } = await import(`${pathToFileURL(bundles.production).href}?recorded`);
  const statements = [];
  const recordingPool = () => ({
    async connect() {
      const client = await pool.connect();
      return { async query(sql, args) { statements.push(sql); return client.query(sql, args); },
        release: (discard) => client.release(discard) };
    },
  });
  const receipt = await runAnalyticsCatalogShadow({ argv: ["--manifest=1", `--schema=${s}`, `--now=${now}`],
    env: env(), dependencies: { createPool: recordingPool, closeResources: async () => {} } });
  assert.equal(receipt.report.basis, "export_equivalent");
  assert.equal(receipt.report.verdict, "no_change");
  assert.ok(statements.filter((s) => /^BEGIN/u.test(s)).every((s) => s.includes("READ ONLY")));
  for (const sql of statements) assert.doesNotMatch(sql, /\b(?:INSERT|UPDATE|DELETE|CREATE|ALTER|DROP|LOCK)\b|advisory/iu);
  assert.deepEqual((await shadow(s, 1)).receipt.report, receipt.report);
  assert.deepEqual(await counts(s), before);
});
test("signed anchor and candidate bind, reject missing or unsupported versions and reproduce production pin proof", { skip, timeout: 600000 }, async () => {
  const s = await schema();
  await load(s, 3);
  const anchor = (await shadow(s, 3)).receipt;
  assert.ok(anchor?.report.complete);
  assert.equal(anchor.report.verdict, "no_change");
  assert.equal((await shadow(s, 3, "pre-integration")).failure.code, "ANALYTICS_V2_CATALOG_BINDING_UNAVAILABLE");
  assert.equal((await shadow(s, 4)).failure.code, "ANALYTICS_V2_CATALOG_VERSION_UNKNOWN");
  await pin(s, 3);
  await load(s, 4);
  const before = await counts(s);
  const candidate = (await shadow(s, 4)).receipt;
  assert.equal(candidate.report.basis, "examined");
  assert.equal(candidate.report.complete, true);
  assert.equal(candidate.report.verdict, "no_change");
  assert.equal(candidate.reportSha256, await binding.catalogShadowReportSha256(candidate.report));
  assert.deepEqual(await counts(s), before);
  const evidence = { bindingSha256: candidate.shadowBindingSha256, verdict: candidate.report.verdict,
    reportSha256: candidate.reportSha256 };
  const options = { ...context(s), target: "production", channel: "production", request: { mode: "pinned", version: 4,
    reason: "advance", unfreeze: false, shadow: evidence, acceptVerdict: null } };
  const plan = await ops.planCatalogPin(pool, options);
  assert.equal(plan.requires.shadowBinding, true);
  await assert.rejects(() => ops.planCatalogPin(pool, { ...options, request: { ...options.request,
    shadow: { ...evidence, reportSha256: "0".repeat(64) } } }), { code: "CATALOG_OPS_SHADOW_BINDING_MISMATCH" });
  const applied = await ops.applyCatalogPin(pool, { ...options, expectedPlanSha256: plan.planSha256 });
  assert.equal(applied.after.effective.manifestVersion, 4);
});
