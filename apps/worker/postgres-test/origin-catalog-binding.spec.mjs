// PostgreSQL 17 spec for the origin catalog binding (S-ORIGIN Phase A, P3)
// over the real catalog store and its one D2 read policy: missing tables, an
// empty store, version 1 only, manifest 2 loaded and pinned, a pinned
// rollback to 1, a tampered version-2 row, a key outside the trust list and
// an inactive pin; the cheap identity skips the envelope; a connection fault
// keeps the last view stale; and the production composition, which trusts
// only the code pins, never trusts a test key.
//
// Signing uses CONTRACT's derived golden test key (seed re-derived here,
// never written), injected through the read's trust list only. Schemas are
// prefixed origin_cat_ and dropped; every fixture is synthetic.
//
// Run: PG_TEST_SOCKET=/private/tmp/tibotattle-pg-.../socket PG_TEST_PORT=55433 \
//   node --test postgres-test/origin-catalog-binding.spec.mjs
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { after, before, test } from "node:test";
import frozenManifest2 from "../../../config/catalog/published/manifest-0002.payload.json" with { type: "json" };
import frozenManifest3 from "../../../config/catalog/published/manifest-0003.payload.json" with { type: "json" };
import pg from "pg";
import { createServer } from "vite";
import { applyPostgresMigrations } from "../scripts/postgres-migrations.mjs";
import {
  CATALOG_GOLDEN_B_KEY_ID,
  CATALOG_GOLDEN_B_KEY_SEED_TEXT,
  CATALOG_GOLDEN_KEY_ID,
  CATALOG_GOLDEN_KEY_SEED_TEXT,
  catalogGoldenKey,
} from "../scripts/catalog-golden-vectors.mjs";
import { postgresTestEndpoint } from "./staged-migrations-harness.mjs";

const WORKER_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const NOW_MS = Date.parse("2026-10-11T00:00:00.000Z");

const endpoint = await postgresTestEndpoint();
const skip = endpoint === null ? "set PG_TEST_SOCKET or PG_TEST_HOST to a local PostgreSQL 17" : false;

let vite;
let contract;
let store;
let binding;
let origin;
let pool;
let golden;
let goldenB;
const schemas = [];

const clone = (value) => JSON.parse(JSON.stringify(value));
const q = (schema, name) => `"${schema}"."${name}"`;

async function loadModules() {
  vite = await createServer({
    root: WORKER_ROOT,
    configFile: false,
    server: { middlewareMode: true },
    appType: "custom",
    logLevel: "silent",
    resolve: { mainFields: ["module", "main"] },
  });
  return {
    contract: await vite.ssrLoadModule("/src/catalog-manifest.ts"),
    store: await vite.ssrLoadModule("/src/postgres-catalog-store.ts"),
    binding: await vite.ssrLoadModule("/src/analytics-v2/origin-catalog-binding.ts"),
    origin: await vite.ssrLoadModule("/src/analytics-v2/origin-catalog.ts"),
  };
}

/** A derived golden test key as a signer and a one-key trust list. */
async function goldenSigner(seedText, keyId) {
  const key = await catalogGoldenKey(seedText);
  return {
    trustedKeys: [{ keyId, publicKey: key.publicKey }],
    sign: async (manifest) => (await contract.signCatalogPayload({
      payloadText: contract.canonicalCatalogPayloadText(manifest), keyId, privateKeyPkcs8: key.pkcs8,
    })).envelopeText,
  };
}

async function createSchema({ migrate = true } = {}) {
  const schema = `origin_cat_${randomBytes(6).toString("hex")}`;
  schemas.push(schema);
  await pool.query(`CREATE SCHEMA "${schema}"`);
  if (migrate) await applyPostgresMigrations({ role: "primary", schema, pool });
  return schema;
}

const load = async (schema, manifest, signer = golden) => store.loadCatalogManifest({
  pool, schema, envelopeText: await signer.sign(manifest), trustedKeys: signer.trustedKeys,
});

async function pin(schema, mode, version, reason) {
  const client = await pool.connect();
  try {
    return await store.setCatalogPin({ client, schema, mode, version, reason });
  } finally {
    client.release();
  }
}

/** A binding over the real store, the injected clock and trust, manual timers, and a log capture. */
function bindingFor(schema, { trustedKeys = golden.trustedKeys, readPool = pool, nowMs = NOW_MS } = {}) {
  const lines = [];
  const statements = [];
  const countingPool = { async connect() {
    const client = await readPool.connect();
    return { query: (sql, values) => { statements.push(String(sql)); return client.query(sql, values); },
      release: (discard) => client.release(discard) };
  } };
  const value = binding.createOriginCatalogBinding({
    read: binding.originCatalogPoolRead({ pool: countingPool, schema, trustedKeys }),
    clock: () => nowMs,
    setTimer: () => null,
    clearTimer: () => {},
    onTransition: (line) => lines.push(JSON.parse(line)),
  });
  return { binding: value, lines, statements };
}

const facts = (snapshot) => [snapshot.status, snapshot.code, snapshot.effectiveVersion, snapshot.pin?.mode ?? null,
  snapshot.pin?.version ?? null];

before(async () => {
  if (skip) return;
  ({ contract, store, binding, origin } = await loadModules());
  pool = new pg.Pool({ ...endpoint, ssl: false, max: 4, application_name: "origin-catalog-binding-test",
    connectionTimeoutMillis: 5_000 });
  const version = await pool.query("SELECT version() AS version");
  assert.match(version.rows[0]?.version ?? "", /^PostgreSQL 17\./u);
  golden = await goldenSigner(CATALOG_GOLDEN_KEY_SEED_TEXT, CATALOG_GOLDEN_KEY_ID);
  goldenB = await goldenSigner(CATALOG_GOLDEN_B_KEY_SEED_TEXT, CATALOG_GOLDEN_B_KEY_ID);
});

after(async () => {
  if (pool) {
    for (const schema of schemas) await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await pool.end();
  }
  if (vite) await vite.close();
});

test("missing tables, an empty store and version 1 only all bind the compiled catalog", { skip }, async () => {
  const bare = await createSchema({ migrate: false });
  const missing = bindingFor(bare);
  assert.deepEqual(facts(await missing.binding.start()), ["compiled", null, 1, "pinned", 1]);
  assert.equal(missing.binding.snapshot().publicNames, origin.COMPILED_ORIGIN_PUBLIC_NAMES);
  missing.binding.close();

  const schema = await createSchema();
  const empty = bindingFor(schema);
  assert.deepEqual(facts(await empty.binding.start()), ["compiled", null, 1, "pinned", 1]);
  assert.equal(empty.statements.some((sql) => sql.includes("envelope_text")), false, "nothing to verify");
  empty.binding.close();

  await load(schema, store.compiledBaselineCatalogManifest());
  const v1 = bindingFor(schema);
  const snapshot = await v1.binding.start();
  assert.deepEqual(facts(snapshot), ["compiled", null, 1, "pinned", 1]);
  assert.equal(snapshot.current, null);
  assert.equal(v1.statements.some((sql) => sql.includes("envelope_text")), false, "the stored v0.8 row is never parsed");
  v1.binding.close();
});

test("manifest 2 loaded and pinned binds version 2; an unchanged identity skips the envelope; a pinned rollback to 1 is compiled", { skip }, async () => {
  const schema = await createSchema();
  await load(schema, store.compiledBaselineCatalogManifest());
  await load(schema, clone(frozenManifest2));
  const staged = bindingFor(schema);
  assert.deepEqual(facts(await staged.binding.start()), ["compiled", null, 1, "pinned", 1]);
  staged.binding.close();
  await pin(schema, "pinned", 2, "advance");
  const { binding: bound, lines, statements } = bindingFor(schema);
  const snapshot = await bound.start();
  assert.deepEqual(facts(snapshot), ["bound", null, 2, "pinned", 2]);
  assert.equal(snapshot.current.digest, contract.CATALOG_MANIFEST_0002_DIGEST);
  assert.equal(snapshot.current.compiledEquivalent, false, "the frozen v2 roster differs from the current compiled catalog");
  assert.equal(snapshot.spendIdentity.registrySha256, frozenManifest2.compat.registrySha256);
  assert.equal(snapshot.spendIdentity.pricingMethodVersion, origin.COMPILED_SPEND_IDENTITY.pricingMethodVersion);
  assert.equal(statements.filter((sql) => sql.includes("envelope_text")).length, 1, "one verified envelope read");
  assert.deepEqual(lines.at(-1), { event: "origin_catalog_binding", status: "bound", code: null, pinMode: "pinned",
    pinVersion: 2, version: 2, stale: false });

  // Unchanged: identity columns only, the same view, no new log line.
  const before = statements.length;
  const again = await bound.refresh();
  assert.equal(again.current, snapshot.current);
  assert.equal(statements.slice(before).some((sql) => sql.includes("envelope_text")), false);
  assert.equal(lines.length, 1);

  // A pinned rollback to version 1 is the compiled catalog at the next refresh.
  await pin(schema, "pinned", 1, "rollback");
  const rolledBack = await bound.refresh();
  assert.deepEqual(facts(rolledBack), ["compiled", null, 1, "pinned", 1]);
  assert.deepEqual(lines.at(-1), { event: "origin_catalog_binding", status: "compiled", code: null, pinMode: "pinned",
    pinVersion: 1, version: 1, stale: false });
  // And back to 2.
  await pin(schema, "pinned", 2, "advance");
  assert.deepEqual(facts(await bound.refresh()), ["bound", null, 2, "pinned", 2]);
  bound.close();
});

test("a loaded v3 stays staged even after activation until explicitly pinned", { skip }, async () => {
  const schema = await createSchema();
  await load(schema, store.compiledBaselineCatalogManifest());
  await load(schema, clone(frozenManifest2));
  await load(schema, clone(frozenManifest3));
  const { binding: value } = bindingFor(schema, { nowMs: Date.parse("2026-12-21T00:00:00Z") });
  assert.deepEqual(facts(await value.start()), ["compiled", null, 1, "pinned", 1]);
  await pin(schema, "latest_verified", null, "advance");
  assert.deepEqual(facts(await value.refresh()), ["bound", null, 2, "latest_verified", null]);
  await pin(schema, "pinned", 3, "advance");
  assert.deepEqual(facts(await value.refresh()), ["bound", null, 3, "pinned", 3]);
  value.close();
});

test("a tampered version-2 row, a key outside the trust list and an inactive pin drop to compiled_fault with their codes", { skip }, async () => {
  // Tampered: the signature edited behind the append-only trigger (superuser only).
  const tampered = await createSchema();
  await load(tampered, store.compiledBaselineCatalogManifest());
  await load(tampered, clone(frozenManifest2));
  await pin(tampered, "pinned", 2, "advance");
  const { binding: watching } = bindingFor(tampered);
  assert.equal((await watching.start()).status, "bound");
  const row = await pool.query(`SELECT envelope_text FROM ${q(tampered, "catalog_manifests")} WHERE version = 2`);
  const envelope = JSON.parse(row.rows[0].envelope_text);
  const flipped = JSON.stringify({ ...envelope,
    signature: `${envelope.signature.slice(0, 7)}${envelope.signature[7] === "A" ? "B" : "A"}${envelope.signature.slice(8)}` });
  await pool.query(`ALTER TABLE ${q(tampered, "catalog_manifests")} DISABLE TRIGGER catalog_manifests_append_only`);
  await pool.query(`UPDATE ${q(tampered, "catalog_manifests")} SET envelope_text = $1 WHERE version = 2`, [flipped]);
  await pool.query(`ALTER TABLE ${q(tampered, "catalog_manifests")} ENABLE TRIGGER catalog_manifests_append_only`);
  // A fresh binding verifies at once; the watching one keeps its (unchanged-identity) view.
  const fresh = bindingFor(tampered);
  assert.deepEqual(facts(await fresh.binding.start()), ["compiled_fault", "CATALOG_STORE_TAMPERED", 1, null, null]);
  fresh.binding.close();
  assert.equal((await watching.refresh()).status, "bound", "identity unchanged: the digest column is CHECK-bound");
  watching.close();

  // A key outside the trust list: refused and named apart from tampering, never a fallback.
  const untrusted = await createSchema();
  await load(untrusted, store.compiledBaselineCatalogManifest());
  await load(untrusted, clone(frozenManifest2));
  await pin(untrusted, "pinned", 2, "advance");
  const other = bindingFor(untrusted, { trustedKeys: goldenB.trustedKeys });
  assert.deepEqual(facts(await other.binding.start()), ["compiled_fault", "CATALOG_STORE_KEY_UNTRUSTED", 1, null, null]);
  other.binding.close();
  // The production composition trusts only the code pins: a test-key envelope is never trusted there.
  for (const channel of ["production", "staging"]) {
    const lines = [];
    const pinned = binding.createOriginCatalogBindingForPool({ pool, schema: untrusted, channel, clock: () => NOW_MS,
      onTransition: (line) => lines.push(JSON.parse(line)) });
    const snapshot = await pinned.start();
    pinned.close();
    assert.deepEqual(facts(snapshot), ["compiled_fault", "CATALOG_STORE_KEY_UNTRUSTED", 1, null, null], channel);
    assert.deepEqual(lines.map((line) => line.code), ["CATALOG_STORE_KEY_UNTRUSTED"], channel);
  }

  // An inactive pin: a loaded successor that activates later, pinned now.
  const inactive = await createSchema();
  await load(inactive, store.compiledBaselineCatalogManifest());
  await load(inactive, clone(frozenManifest2));
  await load(inactive, clone(frozenManifest3));
  await pin(inactive, "pinned", 3, "staging");
  const early = bindingFor(inactive);
  assert.deepEqual(facts(await early.binding.start()), ["compiled_fault", "CATALOG_PIN_NOT_ACTIVE", 1, null, null]);
  // Pin back to 2: the next refresh is a full read again and binds.
  await pin(inactive, "pinned", 2, "rollback");
  assert.deepEqual(facts(await early.binding.refresh()), ["bound", null, 2, "pinned", 2]);
  early.binding.close();
});

test("a connection fault keeps the last view stale, never compiled; the read is read-only and bounded", { skip }, async () => {
  const schema = await createSchema();
  await load(schema, store.compiledBaselineCatalogManifest());
  await load(schema, clone(frozenManifest2));
  await pin(schema, "pinned", 2, "advance");
  let down = false;
  const flaky = { async connect() {
    if (down) throw new Error("synthetic: connection refused");
    return pool.connect();
  } };
  const { binding: value, statements } = bindingFor(schema, { readPool: flaky });
  assert.equal((await value.start()).status, "bound");
  // One REPEATABLE READ READ ONLY transaction with the bounded timeouts, then rolled back or committed.
  assert.equal(statements[0], "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
  assert.deepEqual(statements.slice(1, 3), ["SET LOCAL statement_timeout='5000ms'", "SET LOCAL lock_timeout='1000ms'"]);
  assert.equal(statements.some((sql) => /\b(?:INSERT|UPDATE|DELETE|LOCK)\b/u.test(sql)), false);
  down = true;
  const stale = await value.refresh();
  assert.deepEqual([stale.status, stale.stale, stale.code, stale.current.version],
    ["bound", true, "ORIGIN_CATALOG_STORE_UNAVAILABLE", 2]);
  down = false;
  const recovered = await value.refresh();
  assert.deepEqual([recovered.status, recovered.stale, recovered.code], ["bound", false, null]);
  value.close();
});

test("prior published prices require the exact active signed catalog and immutable payload", { skip }, async () => {
  const schema = await createSchema();
  await load(schema, store.compiledBaselineCatalogManifest());
  await load(schema, clone(frozenManifest2));
  const { readPriorPreviewCatalog, readPriorPublishedCatalogPricing, MAX_PRIOR_PUBLISHED_CATALOGS } =
    await vite.ssrLoadModule("/src/analytics-v2/origin-published-catalog-pricing.ts");
  const identity = origin.COMPILED_SPEND_IDENTITY;
  const spend = { basis: "reported_usage_event_time_api_price_equivalent_v1", currency: "USD",
    knownCostUsd: 1.25, coverage: "complete", usageEvents: 1, fullyPricedUsageEvents: 1,
    partiallyPricedUsageEvents: 0, unpricedUsageEvents: 0,
    pricingMethodVersion: identity.pricingMethodVersion, registrySha256: frozenManifest2.compat.registrySha256 };
  const payload = { schemaVersion: "community-daily-aggregate-v1.0", policyVersion: "community-daily-v1.0",
    immutableRevision: true, recomputesOnLateData: true, totals: { usageEvents: 1 }, apiEquivalentSpend: spend };
  const row = (day, version, released, value = payload) => ({ day, manifest_version: String(version),
    released_at: released, payload_text: JSON.stringify(value) });
  const rows = [
    row("2026-10-01", 2, "2026-10-02T00:00:00.000Z"),
    row("2026-10-02", 2, "2026-09-01T00:00:00.000Z"),
    row("2026-10-03", 2, "2026-10-04T00:00:00.000Z", { ...payload,
      apiEquivalentSpend: { ...spend, registrySha256: "0".repeat(64) } }),
    row("2026-10-04", 3, "2026-10-05T00:00:00.000Z"),
  ];
  const options = { schema, rows, effectiveVersion: 3, nowMs: NOW_MS, trustedKeys: golden.trustedKeys };
  const prices = await readPriorPublishedCatalogPricing(pool, options);
  assert.deepEqual([...prices.keys()], ["2026-10-01"]);
  assert.deepEqual(prices.get("2026-10-01").pricing, {
    manifestVersion: 2, manifestDigest: await contract.webCryptoSha256Hex(contract.canonicalCatalogPayloadText(frozenManifest2)),
    publishedAt: frozenManifest2.publishedAt, catalogVersion: frozenManifest2.compat.catalogVersion,
    registrySha256: spend.registrySha256, pricingMethodVersion: identity.pricingMethodVersion,
  });
  assert.match(prices.get("2026-10-01").pricing.manifestDigest, /^[0-9a-f]{64}$/u);
  assert.equal((await readPriorPublishedCatalogPricing(pool, { ...options, trustedKeys: goldenB.trustedKeys })).size, 0);
  assert.equal((await readPriorPublishedCatalogPricing(pool, { ...options, effectiveVersion: 2 })).size, 0);
  assert.equal(MAX_PRIOR_PUBLISHED_CATALOGS, 8);
  const previewOptions = { schema, version: 2, effectiveVersion: 3, generatedAtMs: NOW_MS,
    nowMs: NOW_MS, trustedKeys: golden.trustedKeys };
  const previewCatalog = await readPriorPreviewCatalog(pool, previewOptions);
  assert.equal(previewCatalog?.version, 2);
  assert.equal(previewCatalog?.allowanceCatalog.version, frozenManifest2.compat.catalogVersion);
  assert.deepEqual(previewCatalog?.allowanceCatalog.models,
    frozenManifest2.models.filter(({ provider }) => provider === "openai_codex")
      .map(({ id, label, allowanceTrack, pricingStatus }) => ({ modelId: id, label, allowanceTrack, pricingStatus })));
  const admin = await vite.ssrLoadModule("/src/admin-community-allowance.ts");
  const graph = await vite.ssrLoadModule("/src/public-allowance-breakdowns.ts");
  const preview = admin.buildAdminCommunityAllowancePreview([], NOW_MS, [], {
    modelConfig: previewCatalog.allowanceCatalog.models, basis: admin.ADMIN_COMMUNITY_ALLOWANCE_MODELS_BASIS,
    gate: admin.ADMIN_COMMUNITY_ALLOWANCE_MODELS_GATE, days: [{ day: "2026-10-10",
      catalogVersion: previewCatalog.allowanceCatalog.version,
      values: [[previewCatalog.allowanceCatalog.models.find((model) => model.allowanceTrack === "primary").modelId, 100, 1]],
      fittedParticipantCount: 1, unstableParticipantCount: 0, staleParticipantCount: 0, refusedParticipantCount: 0,
      v1ParticipantCount: 1, unsupportedSourceParticipantCount: 0 }],
  });
  assert.equal(admin.validBoundAdminCommunityAllowancePreview(preview, preview.generatedAt, NOW_MS,
    previewCatalog.allowanceCatalog), true);
  assert.notEqual(graph.projectBoundPublicAllowanceGraph({ generated_at: preview.generatedAt, payload_json: JSON.stringify(preview) },
    { nowMs: NOW_MS, publishedDays: ["2026-10-10"] }, previewCatalog.allowanceCatalog), null);
  const relabelled = structuredClone(preview);
  relabelled.models.days[0].catalogVersion = "different-catalog";
  assert.equal(admin.validBoundAdminCommunityAllowancePreview(relabelled, preview.generatedAt, NOW_MS,
    previewCatalog.allowanceCatalog), false, "a retained day cannot be relabelled to an unknown catalog");
  assert.equal(await readPriorPreviewCatalog(pool, { ...previewOptions, trustedKeys: goldenB.trustedKeys }), null);
  assert.equal(await readPriorPreviewCatalog(pool, { ...previewOptions, effectiveVersion: 1 }), null);
  assert.equal(await readPriorPreviewCatalog(pool, { ...previewOptions, generatedAtMs: 0 }), null);
});

test("explicit rollback retains only heads and previews from a previously pinned catalog", { skip }, async () => {
  const schema = await createSchema();
  await load(schema, store.compiledBaselineCatalogManifest());
  await load(schema, clone(frozenManifest2));
  const { readPriorPreviewCatalog, readPriorPublishedCatalogPricing } =
    await vite.ssrLoadModule("/src/analytics-v2/origin-published-catalog-pricing.ts");
  await pin(schema, "pinned", 2, "advance");
  const pinned = await pool.query(`SELECT (extract(epoch FROM set_at)*1000)::text AS ms
    FROM ${q(schema, "catalog_pin_events")} ORDER BY event_no DESC LIMIT 1`);
  const pinnedMs = Math.ceil(Number(pinned.rows[0].ms));
  await pin(schema, "pinned", 1, "rollback");
  const current = await pool.query(`SELECT event_no::text AS n FROM ${q(schema, "catalog_pin_events")}
    ORDER BY event_no DESC LIMIT 1`);
  const rollbackPinEventNo = Number(current.rows[0].n);
  const nowMs = Math.max(Date.now(), pinnedMs + 1000) + 1000;
  const options = { schema, effectiveVersion: 1, nowMs, trustedKeys: golden.trustedKeys, rollbackPinEventNo };
  const spend = { basis: "reported_usage_event_time_api_price_equivalent_v1", currency: "USD", knownCostUsd: 1.25,
    coverage: "complete", usageEvents: 1, fullyPricedUsageEvents: 1, partiallyPricedUsageEvents: 0,
    unpricedUsageEvents: 0, pricingMethodVersion: origin.COMPILED_SPEND_IDENTITY.pricingMethodVersion,
    registrySha256: frozenManifest2.compat.registrySha256 };
  const payload = { schemaVersion: "community-daily-aggregate-v1.0", policyVersion: "community-daily-v1.0",
    immutableRevision: true, recomputesOnLateData: true, totals: { usageEvents: 1 }, apiEquivalentSpend: spend };
  const row = (day, ms) => ({ day, manifest_version: "2", released_at: new Date(ms).toISOString(), payload_text: JSON.stringify(payload) });
  const rows = [row("2026-10-01", pinnedMs + 1), row("2026-10-02", pinnedMs - 1)];
  const retained = await readPriorPublishedCatalogPricing(pool, { ...options, rows });
  assert.deepEqual([...retained.keys()], ["2026-10-01"]);
  assert.equal(retained.get("2026-10-01").pricing.manifestVersion, 2);
  assert.equal((await readPriorPublishedCatalogPricing(pool, { ...options, rows, rollbackPinEventNo: null })).size, 0);
  assert.equal((await readPriorPublishedCatalogPricing(pool, { ...options, rows, rollbackPinEventNo: rollbackPinEventNo - 1 })).size, 0);
  const preview = { ...options, version: 2, generatedAtMs: pinnedMs + 1 };
  assert.equal((await readPriorPreviewCatalog(pool, preview))?.version, 2);
  assert.equal(await readPriorPreviewCatalog(pool, { ...preview, rollbackPinEventNo: null }), null);
  assert.equal(await readPriorPreviewCatalog(pool, { ...preview, rollbackPinEventNo: rollbackPinEventNo - 1 }), null);
  assert.equal(await readPriorPreviewCatalog(pool, { ...preview, generatedAtMs: pinnedMs - 1 }), null);
  assert.equal(await readPriorPreviewCatalog(pool, { ...preview, trustedKeys: goldenB.trustedKeys }), null);
});
