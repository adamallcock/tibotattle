// Operations use the current signed test sequence. Historical v1/v2 remain
// readable as evidence but cannot be activated by this runtime.
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import pg from "pg";
import { createServer } from "vite";
import { catalogE2eSequence } from "../scripts/catalog-e2e-fixtures.mjs";
import { applyCurrentPostgresMigrations } from "../cloud-run/postgres-migrations.mjs";
import { postgresTestEndpoint } from "./staged-migrations-harness.mjs";
import { validateCatalogPinPlan } from "../cloud-run/catalog-manifest-ops.mjs";

const endpoint = await postgresTestEndpoint();
const skip = endpoint === null ? "set PG_TEST_SOCKET or PG_TEST_HOST to a local PostgreSQL 17" : false;
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const nowMs = Date.parse("2026-12-21T16:00:00Z");
const schemas = [];
let vite, pool, ops, store, capabilities, shadow, kernel, sequence, manifest;
const codes = async (work) => { try { await work(); return "NO_ERROR"; } catch (e) { return e.code; } };

before(async () => {
  sequence = await catalogE2eSequence();
  vite = await createServer({ root, configFile: false, server: { middlewareMode: true }, appType: "custom", logLevel: "silent" });
  [ops, store, capabilities, shadow, manifest] = await Promise.all([
    "/src/catalog-operations.ts", "/src/postgres-catalog-store.ts", "/src/catalog-binding-capabilities.ts",
    "/src/catalog-shadow-binding.ts", "/src/catalog-manifest.ts",
  ].map((p) => vite.ssrLoadModule(p)));
  kernel = (await vite.ssrLoadModule("/src/analytics-v2/kernel.ts")).analyticsV2KernelRegistry().at(-1);
  if (!skip) {
    pool = new pg.Pool({ ...endpoint, ssl: false, max: 6, connectionTimeoutMillis: 5000 });
    assert.match((await pool.query("SELECT version() AS v")).rows[0].v, /^PostgreSQL 17\./u);
  }
});
after(async () => {
  if (pool) {
    for (const schema of schemas) await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await pool.end();
  }
  await vite?.close();
});
async function schema() {
  const name = `km_ops_${randomBytes(6).toString("hex")}`;
  schemas.push(name);
  await pool.query(`CREATE SCHEMA "${name}"`);
  await applyCurrentPostgresMigrations({ role: "primary", schema: name, pool });
  return name;
}
const envelope = (v) => sequence.envelopes.find((e) => e.version === v).envelopeText;
const base = (schema, more = {}) => ({ schema, target: null, nowMs, kernel, trustedKeys: sequence.trustedKeys, ...more });
const load = (s, v, more = {}) => ops.planCatalogManifestLoad(pool, { ...base(s, more),
  envelopeText: envelope(v), expectedVersion: v, allowEffectiveChange: false });
const applyLoad = (s, v, plan, more = {}) => ops.applyCatalogManifestLoad(pool, { ...base(s, more),
  envelopeText: envelope(v), expectedVersion: v, allowEffectiveChange: false, expectedPlanSha256: plan.planSha256 });
const pinRequest = (v, extra = {}) => ({ mode: "pinned", version: v, reason: "advance",
  unfreeze: false, shadow: null, acceptVerdict: null, ...extra });
const pin = (s, request, more = {}) => ops.planCatalogPin(pool, { ...base(s, more), request });
const applyPin = (s, request, plan, more = {}) => ops.applyCatalogPin(pool,
  { ...base(s, more), request, expectedPlanSha256: plan.planSha256 });
async function seed(s, v = 3) {
  await applyLoad(s, 3, await load(s, 3));
  const request = pinRequest(3);
  await applyPin(s, request, await pin(s, request));
  for (let n = 4; n <= v; n++) await applyLoad(s, n, await load(s, n));
}
async function counts(s) {
  return (await pool.query(`SELECT (SELECT count(*)::int FROM "${s}".catalog_manifests) manifests,
    (SELECT count(*)::int FROM "${s}".catalog_pin_events) pins,
    (SELECT count(*)::int FROM "${s}".catalog_recompute_days) queued,
    (SELECT count(*)::int FROM "${s}".catalog_public_disclosures) disclosures`)).rows[0];
}

test("current pin reports progress and carries only its unfinished days forward", { skip }, async () => {
  const s = await schema();
  const status = () => ops.catalogOpsStatus(pool, { ...base(s), channel: "staging", historyLimit: 20 });
  assert.equal((await status()).recompute, null, "no explicit pin has no queue");
  await seed(s, 4);
  const first = (await status()).pinEventNo;
  const run = randomUUID();
  await pool.query(`INSERT INTO "${s}".analytics_v2_kernels
    (kernel_id,production_commit,vendor_manifest_sha256,compute_closure_sha256,price_registry_sha256,
      price_registry_version,method_version,registered_at) VALUES ($1,$2,$3,$4,$5,$6,$7,now())`,
  [kernel.kernelId, kernel.productionCommit, kernel.vendorManifestSha256, kernel.computeClosureSha256,
    kernel.priceRegistrySha256, kernel.priceRegistryVersion, kernel.methodVersion]);
  await pool.query(`INSERT INTO "${s}".analytics_v2_runs
    (run_id,started_at,finished_at,mode,state,owners,owner_days,refusals,publication,timings,
      kernel_id,manifest_version,exclusions_sha256)
    VALUES ($1,now(),now(),'full','complete',0,0,'[]','{"published":[],"unchanged":[],"blocked":[]}','{}',$2,1,$3)`,
  [run, kernel.kernelId, "0".repeat(64)]);
  await pool.query(`INSERT INTO "${s}".catalog_recompute_days(event_no,day)
    SELECT $1::bigint,day::date FROM unnest(ARRAY['2026-09-01','2026-09-02','2026-09-03']) day`, [first]);
  await pool.query(`INSERT INTO "${s}".catalog_recompute_completions(event_no,day,run_id)
    VALUES ($1,'2026-09-01',$2)`, [first, run]);
  await pool.query(`INSERT INTO "${s}".catalog_recompute_attempts(event_no,day,run_id)
    VALUES ($1,'2026-09-02',$2)`, [first, run]);
  assert.deepEqual((await status()).recompute, { days: 3, completed: 1, pending: 2, attemptedPending: 1 });
  const freeze = pinRequest(3, { mode: "frozen", reason: "freeze" });
  const frozen = await applyPin(s, freeze, await pin(s, freeze));
  const second = frozen.result.eventNo;
  assert.deepEqual((await status()).recompute, { days: 2, completed: 0, pending: 2, attemptedPending: 0 });
  await pool.query(`INSERT INTO "${s}".catalog_recompute_completions(event_no,day,run_id)
    VALUES ($1,'2026-09-02',$2)`, [second, run]);
  const release = pinRequest(3, { reason: "release", unfreeze: true });
  const released = await applyPin(s, release, await pin(s, release));
  const third = released.result.eventNo;
  assert.deepEqual((await status()).recompute, { days: 1, completed: 0, pending: 1, attemptedPending: 0 });
  const days = await pool.query(`SELECT day::text FROM "${s}".catalog_recompute_days WHERE event_no=$1 ORDER BY day`, [third]);
  assert.deepEqual(days.rows.map((r) => r.day), ["2026-09-03"], "completed older work never returns");
  const advance = pinRequest(4);
  await applyPin(s, advance, await pin(s, advance));
  assert.deepEqual((await status()).recompute, { days: 1, completed: 0, pending: 1, attemptedPending: 0 },
    "unfinished work survives a selection change");
  const current = (await status()).pinEventNo;
  await pool.query(`INSERT INTO "${s}".catalog_recompute_days(event_no,day)
    SELECT $1::bigint, DATE '2000-01-01' + n FROM generate_series(0,4095) n`, [current]);
  assert.equal(await codes(status), "CATALOG_OPS_RECOMPUTE_INVALID", "oversized queues fail closed");
  await pool.query(`DROP TABLE "${s}".catalog_recompute_attempts`);
  assert.equal((await status()).recompute, null, "incomplete migrations cannot imply completion");
});

test("bootstrap is staged, plan is read-only, and explicit pins advance the reviewed sequence", { skip }, async () => {
  const s = await schema();
  const initial = await ops.catalogOpsStatus(pool, { ...base(s), channel: "staging", historyLimit: 20 });
  assert.equal(initial.effective.manifestVersion, 1);
  const plan = await load(s, 3);
  assert.deepEqual(await counts(s), { manifests: 0, pins: 0, queued: 0, disclosures: 0 });
  const applied = await applyLoad(s, 3, plan);
  assert.equal(applied.after.effective.manifestVersion, 1);
  const request = pinRequest(3);
  const pinPlan = await pin(s, request);
  assert.deepEqual(validateCatalogPinPlan(pinPlan, { request }).recompute, pinPlan.recompute);
  assert.equal((await applyPin(s, request, pinPlan)).after.effective.manifestVersion, 3);
  for (let v = 4; v <= 9; v++) {
    await applyLoad(s, v, await load(s, v));
    const req = pinRequest(v);
    const p = await pin(s, req);
    assert.equal((await applyPin(s, req, p)).after.effective.manifestVersion, v);
    assert.equal(await codes(() => applyPin(s, req, p)), "CATALOG_OPS_PIN_REASON_INCONSISTENT");
    assert.equal(await codes(() => applyPin(s, { ...req, reason: "release" }, p)), "CATALOG_OPS_PLAN_CHANGED");
  }
  assert.equal((await counts(s)).manifests, 7);
});

test("load rejects bad signatures, wrong anchors, gaps and stale plan hashes without writing", { skip }, async () => {
  const s = await schema();
  const plan = await load(s, 3);
  const altered = JSON.parse(envelope(3));
  const signature = Buffer.from(altered.signature, "base64url");
  signature[0] ^= 1;
  altered.signature = signature.toString("base64url");
  assert.equal(await codes(() => ops.planCatalogManifestLoad(pool, { ...base(s), envelopeText: JSON.stringify(altered),
    expectedVersion: 3, allowEffectiveChange: false })), "CATALOG_SIGNATURE_INVALID");
  assert.equal(await codes(() => load(s, 4)), "CATALOG_VERSION_GAP");
  assert.equal(await codes(() => applyLoad(s, 3, { planSha256: "0".repeat(64) })), "CATALOG_OPS_PLAN_CHANGED");
  assert.deepEqual(await counts(s), { manifests: 0, pins: 0, queued: 0, disclosures: 0 });
  await applyLoad(s, 3, plan);
  assert.equal((await load(s, 3)).predicted.result, "already_loaded");
  assert.equal(await codes(() => applyLoad(s, 3, plan)), "CATALOG_OPS_PLAN_CHANGED");
});

test("production requires independently reproduced shadow evidence and explicit acknowledgement", { skip }, async () => {
  const s = await schema(); await seed(s, 4);
  const production = { target: "production" };
  assert.equal(await codes(() => pin(s, pinRequest(4), production)), "CATALOG_OPS_SHADOW_BINDING_REQUIRED");
  assert.equal(await codes(() => pin(s, pinRequest(4, { reason: "staging" }), production)),
    "CATALOG_OPS_STAGING_REASON_FORBIDDEN");
  const from = { manifestVersion: 3, manifestDigest: sequence.envelopes[0].digest };
  const candidate = { manifestVersion: 4, manifestDigest: sequence.envelopes[1].digest };
  const reportSha256 = "0".repeat(64);
  const bindingSha256 = await shadow.catalogShadowBindingSha256({ schema: s, kernelId: kernel.kernelId,
    from, candidate, verdict: "no_change", reportSha256 });
  assert.equal(await codes(() => pin(s, pinRequest(4, { shadow: { bindingSha256, reportSha256, verdict: "no_change" } }),
    production)), "CATALOG_OPS_SHADOW_BINDING_MISMATCH");
  assert.equal((await counts(s)).pins, 1);
});

test("pin rules, freeze, lock contention, no-op and concurrent apply preserve state", { skip }, async () => {
  const s = await schema(); await seed(s, 4);
  assert.equal(await codes(() => pin(s, { mode: "latest_verified", version: null, reason: "release",
    unfreeze: false, shadow: null, acceptVerdict: null })), "CATALOG_OPS_LATEST_VERIFIED_FORBIDDEN");
  assert.equal(await codes(() => pin(s, pinRequest(4, { reason: "rollback" }))), "CATALOG_OPS_PIN_REASON_INCONSISTENT");
  const freeze = pinRequest(3, { mode: "frozen", reason: "freeze" });
  await applyPin(s, freeze, await pin(s, freeze));
  assert.equal(await codes(() => pin(s, pinRequest(4))), "CATALOG_OPS_PIN_FROZEN");
  const advance = pinRequest(4, { unfreeze: true });
  const p = await pin(s, advance);
  const client = await pool.connect();
  try {
    await client.query("SELECT pg_advisory_lock(hashtext('analytics_v2_refresh'))");
    assert.equal(await codes(() => applyPin(s, advance, p)), "CATALOG_OPS_REFRESH_RUNNING");
  } finally { await client.query("SELECT pg_advisory_unlock(hashtext('analytics_v2_refresh'))"); client.release(); }
  const results = await Promise.allSettled([applyPin(s, advance, p), applyPin(s, advance, p)]);
  assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
  const noop = pinRequest(4, { reason: "release" });
  const np = await pin(s, noop);
  assert.equal(np.predicted.result, "noop");
  assert.equal((await applyPin(s, noop, np)).result.status, "noop");
});

test("preflight and binder admission agree on the full signed sequence and reject incompatible inputs", async () => {
  const cap = capabilities.CATALOG_BINDING_CAPABILITIES;
  assert.deepEqual(cap, { refresh: true, reprice: true, origin: true, registryDelta: true, catalogDelta: true });
  for (const e of sequence.envelopes) {
    const verified = await manifest.verifyCatalogEnvelope(e.envelopeText, { trustedKeys: sequence.trustedKeys });
    assert.equal((await capabilities.catalogManifestBindable(verified.manifest,
      { kernel, compiled: store.COMPILED_CATALOG_INPUTS })).ok, true);
    assert.deepEqual(await capabilities.catalogManifestBindable(verified.manifest,
      { kernel, compiled: store.COMPILED_CATALOG_INPUTS, capabilities: { ...cap, refresh: false } }),
    { ok: false, detail: "refresh" });
    const broken = structuredClone(verified.manifest); broken.plans[0].label = "Unreviewed Plan";
    assert.deepEqual(await capabilities.catalogManifestBindable(broken, { kernel, compiled: store.COMPILED_CATALOG_INPUTS }),
      { ok: false, detail: "coverage" });
  }
});

test("immutable fetch rejects unsafe URLs before network and bounds the response", async () => {
  let calls = 0;
  const fetch = async () => { calls++; return new Response("signed"); };
  for (const url of ["http://tibotattle.com/catalog/v1/manifest-4.json", "https://evil.example/catalog/v1/manifest-4.json",
    "https://tibotattle.com/catalog/v1/manifest-5.json", "https://tibotattle.com/catalog/v1/manifest-4.json?x=1",
    "https://user@tibotattle.com/catalog/v1/manifest-4.json"]) {
    assert.equal(await codes(() => ops.fetchImmutableCatalogEnvelope(url, 4, { fetch })), "CATALOG_OPS_FEED_URL_INVALID");
  }
  assert.equal(calls, 0);
  assert.equal(await ops.fetchImmutableCatalogEnvelope("https://tibotattle.com/catalog/v1/manifest-4.json", 4, { fetch }), "signed");
  assert.equal(await codes(() => ops.fetchImmutableCatalogEnvelope("https://tibotattle.com/catalog/v1/manifest-4.json", 4,
    { fetch: async () => new Response("x".repeat(1_048_577)) })), "CATALOG_OPS_FEED_TOO_LARGE");
});

test("binding hashes bind schema, kernel, pair, verdict and report", async () => {
  const options = { schema: "km_ops_test", kernelId: 35, from: { manifestVersion: 1, manifestDigest: null },
    candidate: { manifestVersion: 3, manifestDigest: sequence.envelopes[0].digest }, verdict: "no_change",
    reportSha256: "a".repeat(64) };
  const first = await shadow.catalogShadowBindingSha256(options);
  for (const patch of [{ schema: "other" }, { kernelId: 34 }, { verdict: "changes" }, { reportSha256: "b".repeat(64) }]) {
    assert.notEqual(await shadow.catalogShadowBindingSha256({ ...options, ...patch }), first);
  }
  assert.throws(() => shadow.catalogShadowBindingSha256({ ...options, schema: "../bad" }));
});

test("operator provisioning resolves exact IAM-style owner, service and operator names", { skip }, async () => {
  const tag = randomBytes(6).toString("hex");
  const s = "catalog_names_" + tag;
  const [owner, runtime, operator] = ["owner", "runtime", "operator"]
    .map(name => `catalog-${name}-${tag}@synthetic.invalid`);
  const policy = await readFile(new URL("../postgres/catalog-operator-grants.sql", import.meta.url), "utf8");
  const db = await pool.connect();
  try {
    await db.query("BEGIN");
    for (const role of [owner, runtime, operator]) await db.query(`CREATE ROLE "${role}" NOLOGIN`);
    await db.query(`CREATE SCHEMA ${s} AUTHORIZATION "${owner}"`);
    await db.query(`SET LOCAL ROLE "${owner}"`);
    for (const table of ["catalog_manifests", "catalog_cards", "catalog_card_retractions",
      "catalog_pin_events", "catalog_recompute_days", "catalog_public_disclosures"]) {
      await db.query(`CREATE TABLE ${s}.${table} (n integer)`);
    }
    await db.query(`GRANT USAGE ON SCHEMA ${s} TO "${runtime}"`);
    await db.query(`GRANT SELECT ON ALL TABLES IN SCHEMA ${s} TO "${runtime}"`);
    await db.query(`SELECT set_config('tibotattle.catalog_database',current_database(),true),
      set_config('tibotattle.catalog_schema',$1,true),set_config('tibotattle.catalog_runtime',$2,true),
      set_config('tibotattle.catalog_operator',$3,true)`, [s, runtime, operator]);
    await db.query(policy);
    await db.query(`SET LOCAL ROLE "${operator}"`);
    await db.query(`INSERT INTO ${s}.catalog_manifests VALUES (3)`);
    await db.query(`SET LOCAL ROLE "${runtime}"`);
    assert.deepEqual((await db.query(`SELECT n FROM ${s}.catalog_manifests`)).rows, [{ n: 3 }]);
    await assert.rejects(db.query(`INSERT INTO ${s}.catalog_manifests VALUES (4)`), { code: "42501" });
  } finally {
    await db.query("ROLLBACK");
    db.release();
  }
});

test("a dedicated operator loads, pins and locks evidence while the runtime can only consume the pin", { skip }, async () => {
  const { createCatalogTestRoles } = await import("./fixtures/catalog-roles.mjs");
  const s = await schema();
  const roles = await createCatalogTestRoles(pool, s);
  const { reader, writer } = roles;
  const denied = async (client, sql) => assert.rejects(client.query(sql), { code: "42501" });
  try {
    await roles.grantRuntime();
    await assert.rejects(roles.grantOperator({ database: "some_other_database_" + s }), /CATALOG_GRANT_TARGET_INVALID/u);
    await assert.rejects(roles.grantOperator({ account: roles.runtime }), /CATALOG_GRANT_TARGET_INVALID/u);
    await assert.rejects(roles.grantOperator({ account: "pg_signal_backend" }), /CATALOG_GRANT_ROLE_INVALID/u);
    await pool.query(`GRANT SELECT(secret_hash) ON "${s}".device_credentials TO ${roles.operator}`);
    await assert.rejects(roles.grantOperator(), /CATALOG_GRANT_COLUMNS_INVALID/u);
    assert.equal((await pool.query("SELECT has_schema_privilege($1,$2,'USAGE') allowed",
      [roles.operator, s])).rows[0].allowed, false, "a failed grant is atomic");
    await pool.query(`REVOKE SELECT(secret_hash) ON "${s}".device_credentials FROM ${roles.operator}`);
    await roles.grantOperator();
    await roles.grantOperator();
    // SET ROLE must not reveal privileges hidden by NOINHERIT.
    const elevated = "catalog_elevated_" + randomBytes(8).toString("hex");
    await pool.query("CREATE ROLE " + elevated + " NOLOGIN");
    try {
      await pool.query("GRANT SELECT(secret_hash) ON \"" + s + "\".device_credentials TO " + elevated);
      await pool.query("GRANT " + elevated + " TO " + roles.operator + " WITH INHERIT FALSE");
      try {
        const posture = await pool.query("SELECT pg_has_role($1,$2,'SET') AS can_set, " +
          "has_column_privilege($1,$3,'secret_hash','SELECT') AS inherited", [roles.operator, elevated, s + ".device_credentials"]);
        assert.deepEqual(posture.rows[0], { can_set: true, inherited: false });
        await assert.rejects(roles.grantOperator(), /CATALOG_GRANT_ROLE_INVALID/u);
        await pool.query("GRANT " + elevated + " TO " + roles.operator + " WITH ADMIN TRUE");
        await pool.query("GRANT " + elevated + " TO " + roles.operator + " WITH SET FALSE");
        assert.equal((await pool.query("SELECT pg_has_role($1,$2,'SET') AS can_set",
          [roles.operator, elevated])).rows[0].can_set, false);
        await assert.rejects(roles.grantOperator(), /CATALOG_GRANT_ROLE_INVALID/u);
      } finally {
        await pool.query("REVOKE " + elevated + " FROM " + roles.operator);
      }
    } finally {
      await pool.query("REVOKE SELECT(secret_hash) ON \"" + s + "\".device_credentials FROM " + elevated);
      await pool.query("DROP ROLE " + elevated);
    }
    // Predefined cluster privileges can also be inherited without SET ROLE.
    await pool.query("GRANT pg_signal_backend TO " + roles.operator + " WITH INHERIT TRUE");
    try {
      await pool.query("GRANT pg_signal_backend TO " + roles.operator + " WITH SET FALSE");
      const posture = await pool.query("SELECT pg_has_role($1,'pg_signal_backend','USAGE') AS inherited, " +
        "pg_has_role($1,'pg_signal_backend','SET') AS can_set", [roles.operator]);
      assert.deepEqual(posture.rows[0], { inherited: true, can_set: false });
      await assert.rejects(roles.grantOperator(), /CATALOG_GRANT_ROLE_INVALID/u);
    } finally { await pool.query("REVOKE pg_signal_backend FROM " + roles.operator); }
    // Delegation rights and privileged routines cannot be retained by the operator.
    for (const [grant, revoke, code] of [
      [`GRANT USAGE ON SCHEMA "${s}" TO ${roles.operator} WITH GRANT OPTION`,
        `REVOKE GRANT OPTION FOR USAGE ON SCHEMA "${s}" FROM ${roles.operator}`, "CATALOG_GRANT_ROLE_INVALID"],
      [`GRANT MAINTAIN ON "${s}".catalog_cards TO ${roles.operator} WITH GRANT OPTION`,
        `REVOKE GRANT OPTION FOR MAINTAIN ON "${s}".catalog_cards FROM ${roles.operator}`, "CATALOG_GRANT_WRITE_INVALID"],
      [`GRANT EXECUTE ON FUNCTION "${s}".storage_owner_link_ensure(text,text) TO ${roles.operator}`,
        `REVOKE EXECUTE ON FUNCTION "${s}".storage_owner_link_ensure(text,text) FROM ${roles.operator}`, "CATALOG_GRANT_FUNCTION_INVALID"],
    ]) {
      await pool.query(grant);
      try {
        await assert.rejects(roles.grantOperator(), new RegExp(code, "u"));
      } finally { await pool.query(revoke); }
    }
    await pool.query(`CREATE FUNCTION "${s}".catalog_unsafe_test() RETURNS integer
      LANGUAGE sql SECURITY DEFINER AS 'SELECT 1'`);
    try {
      await assert.rejects(roles.grantOperator(), /CATALOG_GRANT_FUNCTION_INVALID/u);
    } finally { await pool.query(`DROP FUNCTION "${s}".catalog_unsafe_test()`); }
    // Even an explicitly hostile caller search_path must not shadow the
    // provisioning SQL's built-ins.
    await pool.query(`CREATE FUNCTION "${s}".format(text,text,text) RETURNS text
      LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'SHADOWED_BUILTIN'; END $$`);
    try {
      await roles.grantOperator({ searchPath: '"' + s + '", pg_catalog' });
    } finally { await pool.query(`DROP FUNCTION "${s}".format(text,text,text)`); }
    await roles.grantOperator();
    await denied(reader, `INSERT INTO "${s}".catalog_pin_events(mode,version,reason) VALUES('pinned',1,'advance')`);
    await denied(reader, `INSERT INTO "${s}".catalog_manifests DEFAULT VALUES`);
    await denied(writer, `DELETE FROM "${s}".catalog_pin_events`);
    await denied(writer, `INSERT INTO "${s}".analytics_v2_published_daily DEFAULT VALUES`);
    await denied(writer, `SELECT secret_hash FROM "${s}".device_credentials`);
    await denied(writer, `SELECT device_secret_hash FROM "${s}".accountless_enrollment_ledger`);
    await denied(writer, `SELECT access_token_hash FROM "${s}".participants`);
    await denied(writer, `SELECT * FROM "${s}".web_sessions`);
    await denied(writer, `CREATE TABLE "${s}".not_permitted(value text)`);
    for (const version of [3, 4]) {
      const leg = { ...base(s), envelopeText: envelope(version), expectedVersion: version, allowEffectiveChange: false };
      const loadPlan = await ops.planCatalogManifestLoad(writer, leg);
      await ops.applyCatalogManifestLoad(writer, { ...leg, expectedPlanSha256: loadPlan.planSha256 });
      const input = { ...base(s), request: pinRequest(version) };
      const pinPlan = await ops.planCatalogPin(writer, input);
      await ops.applyCatalogPin(writer, { ...input, expectedPlanSha256: pinPlan.planSha256 });
      const receipt = await ops.catalogOpsStatus(reader, { ...base(s), channel: "staging", historyLimit: 10 });
      assert.equal(receipt.effective.manifestVersion, version);
    }
    // The operator must be able to repeat the complete locked review. In
    // particular, SELECT by itself would be insufficient for these SHARE locks.
    const state = await vite.ssrLoadModule("/src/analytics-v2/catalog-shadow-state.ts");
    const client = await writer.connect();
    try {
      await client.query("BEGIN");
      await state.lockCatalogShadowSources(client, s);
      assert.match(await state.readCatalogShadowState(client, s, nowMs), /^[0-9a-f]{64}$/u);
    } finally { await client.query("ROLLBACK"); client.release(); }
    await reader.query(`BEGIN; LOCK TABLE "${s}".catalog_manifests, "${s}".catalog_pin_events IN SHARE MODE; ROLLBACK`);
  } finally {
    await pool.query(`DROP SCHEMA "${s}" CASCADE`);
    schemas.splice(schemas.indexOf(s), 1);
    await roles.close();
  }
});
