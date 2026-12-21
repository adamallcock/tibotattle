// Exercise the operator CLI against the real local store and synthetic trust.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { after, before, test } from "node:test";
import pg from "pg";
import { createServer } from "vite";
import { catalogE2eSequence } from "../scripts/catalog-e2e-fixtures.mjs";
import { applyCurrentPostgresMigrations } from "../cloud-run/postgres-migrations.mjs";
import { postgresTestEndpoint } from "./staged-migrations-harness.mjs";
import { catalogManifestOpsFailureReceipt, parseCatalogManifestOpsArguments,
  runCatalogManifestOps } from "../cloud-run/catalog-manifest-ops.mjs";

const endpoint = await postgresTestEndpoint();
const skip = endpoint === null ? "set PG_TEST_SOCKET or PG_TEST_HOST to a local PostgreSQL 17" : false;
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const now = "2026-12-21T16:00:00Z";
let vite, pool, ops, kernelEntry, sequence, files;
const schemas = [];
const env = () => ({ ...Object.fromEntries(Object.entries(process.env).filter(([k]) => /^PG_TEST_(SOCKET|HOST|PORT|USER|DATABASE)$/u.test(k))),
  ANALYTICS_V2_TEST_CLOCK: "1" });

before(async () => {
  sequence = await catalogE2eSequence();
  vite = await createServer({ root, configFile: false, server: { middlewareMode: true }, appType: "custom", logLevel: "silent" });
  ops = await vite.ssrLoadModule("/src/catalog-operations.ts");
  kernelEntry = (await vite.ssrLoadModule("/src/analytics-v2/kernel.ts")).analyticsV2KernelRegistry().at(-1);
  files = await mkdtemp(join(tmpdir(), "catalog-ops-cli-"));
  for (const entry of sequence.envelopes) await writeFile(join(files, `manifest-${entry.version}.json`), entry.envelopeText, { mode: 0o600 });
  if (!skip) pool = new pg.Pool({ ...endpoint, ssl: false, max: 4, connectionTimeoutMillis: 5000 });
});
after(async () => {
  if (pool) {
    for (const schema of schemas) await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await pool.end();
  }
  if (files) await rm(files, { recursive: true, force: true });
  await vite?.close();
});
async function schema() {
  const name = `km_cli_${randomBytes(6).toString("hex")}`; schemas.push(name);
  await pool.query(`CREATE SCHEMA "${name}"`);
  await applyCurrentPostgresMigrations({ role: "primary", schema: name, pool });
  return name;
}
const facade = () => ({ ...ops,
  ...Object.fromEntries(["planCatalogManifestLoad", "applyCatalogManifestLoad", "planCatalogPin", "applyCatalogPin", "catalogOpsStatus"]
    .map((name) => [name, (p, o) => ops[name](p, { ...o, trustedKeys: sequence.trustedKeys })])) });
async function run(argv) {
  try {
    return await runCatalogManifestOps({ argv: [...argv, `--now=${now}`], env: env(), dependencies: {
      modules: facade(), kernelIdentity: { vendorManifestSha256: kernelEntry.vendorManifestSha256,
        computeClosureSha256: kernelEntry.computeClosureSha256, methodVersion: kernelEntry.methodVersion },
      createPool: async () => pool, closeResources: async () => {},
    } });
  } catch (error) { return { failed: catalogManifestOpsFailureReceipt(error), usage: error?.usage === true }; }
}
async function execute(argv) {
  const plan = await run(argv);
  assert.equal(plan.failed, undefined, JSON.stringify(plan.failed));
  const result = await run([...argv, "--mode=apply", `--expected-plan-sha256=${plan.planSha256}`, "--confirm-target=test"]);
  assert.equal(result.failed, undefined, JSON.stringify(result.failed));
  return { plan, result };
}
const load = (s, v) => ["load", `--schema=${s}`, `--version=${v}`, "--source=file", `--envelope-file=${join(files, `manifest-${v}.json`)}`];
const pin = (s, v) => ["pin", `--schema=${s}`, "--pin-mode=pinned", `--version=${v}`, "--reason=advance"];

test("CLI plans and applies staged signed loads and explicit pins without exposing payloads", { skip }, async () => {
  const s = await schema();
  const initial = await run(["status", `--schema=${s}`]);
  assert.equal(initial.effective.manifestVersion, 1);
  assert.equal(initial.recompute, null);
  const first = await execute(load(s, 3));
  assert.equal(first.result.after.effective.manifestVersion, 1);
  await execute(pin(s, 3));
  const pinnedStatus = await run(["status", `--schema=${s}`]);
  assert.deepEqual(pinnedStatus.recompute, { days: 0, completed: 0, pending: 0, attemptedPending: 0 });
  await execute(load(s, 4));
  const last = await execute(pin(s, 4));
  assert.equal(last.result.after.effective.manifestVersion, 4);
  for (const item of [initial, first, last]) {
    const text = JSON.stringify(item);
    assert.ok(!text.includes("gpt-test-catalog-nova") && !text.includes(files) && !text.includes('"payload"'));
  }
  const stale = await run(["pin", `--schema=${s}`, "--pin-mode=pinned", "--version=4", "--reason=release",
    "--mode=apply", `--expected-plan-sha256=${"0".repeat(64)}`, "--confirm-target=test"]);
  assert.equal(stale.failed.code, "CATALOG_OPS_PLAN_CHANGED");
});

test("CLI rejects unsafe files, invalid argument combinations and missing confirmations", { skip }, async () => {
  const s = await schema();
  const insecure = join(files, "insecure.json");
  const target = join(files, "file-target.json");
  await writeFile(target, "private sentinel", { mode: 0o600 }); await symlink(target, insecure);
  const result = await run(["load", `--schema=${s}`, "--version=3", "--source=file", `--envelope-file=${insecure}`]);
  assert.equal(result.failed.code, "CATALOG_OPS_ENVELOPE_UNSAFE");
  assert.ok(!JSON.stringify(result).includes("private sentinel"));
  assert.equal((await run([...load(s, 3), "--mode=apply"])).failed.code, "CATALOG_OPS_CONFIRMATION_REQUIRED");
  assert.throws(() => parseCatalogManifestOpsArguments(["pin", "--pin-mode=pinned", "--reason=advance"], {}));
  assert.throws(() => parseCatalogManifestOpsArguments(["--help", "status"], {}));
});

test("production cannot select file sources or override the target clock", () => {
  for (const argv of [["load", "--version=3", "--source=file", "--envelope-file=x"],
    ["status", "--now=2026-12-21T16:00:00Z"]]) {
    assert.throws(() => parseCatalogManifestOpsArguments(argv, { ANALYTICS_REFRESH_TARGET: "production" }));
  }
});
