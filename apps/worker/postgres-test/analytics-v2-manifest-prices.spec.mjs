/**
 * Catalog-series price identities and source-replay receipts on PostgreSQL.
 * Uses synthetic public configuration and a disposable schema only.
 */
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { after, before, test } from "node:test";
import pg from "pg";
import { createServer } from "vite";
import analyticsV2Config from "../vitest.analytics-v2.config.mjs";
import { applyPostgresMigrations } from "../cloud-run/postgres-migrations.mjs";
import { postgresTestEndpoint } from "./staged-migrations-harness.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const endpoint = await postgresTestEndpoint();
const skip = endpoint === null ? "requires a disposable PostgreSQL test endpoint" : false;
const schema = "catalog_prices_" + randomBytes(8).toString("hex");
const s = '"' + schema + '"';
let pool, vite, queue;

before(async () => {
  if (skip) return;
  pool = new pg.Pool(endpoint);
  await pool.query(`CREATE SCHEMA ${s}`);
  await applyPostgresMigrations({ role: "primary", schema, pool });
  await applyPostgresMigrations({ role: "primary", series: "catalog", schema, pool });
  vite = await createServer({ root, configFile: false, plugins: analyticsV2Config.plugins,
    resolve: analyticsV2Config.resolve, server: { middlewareMode: true, hmr: false, watch: null },
    appType: "custom", logLevel: "silent" });
  queue = await vite.ssrLoadModule("/src/analytics-v2/catalog-recompute-store.ts");
  const payload = await readFile(resolve(root, "../../config/catalog/published/manifest-0003.payload.json"), "utf8");
  const manifest = JSON.parse(payload);
  const digest = createHash("sha256").update(payload).digest("hex");
  const envelope = JSON.stringify({ format: "catalog-envelope-v1", keyId: "test-key",
    payload: Buffer.from(payload).toString("base64url"), signature: "synthetic" });
  await pool.query(`INSERT INTO ${s}.catalog_manifests
    (version,previous_version,previous_digest,digest,key_id,envelope_text,published_at,activate_at)
    VALUES (3,2,$5,$1,'test-key',$2,$3,$4)`,
  [digest,envelope,manifest.publishedAt,manifest.activateAt,manifest.previousDigest]);
});

after(async () => {
  await vite?.close();
  if (pool) {
    await pool.query(`DROP SCHEMA IF EXISTS ${s} CASCADE`);
    await pool.end();
  }
});

test("catalog price identity tables and receipts are append-only", { skip }, async () => {
  const tables = await pool.query(`SELECT table_name FROM information_schema.tables
    WHERE table_schema=$1 AND table_name=ANY($2::text[])`, [schema, [
    "analytics_v2_manifest_prices", "analytics_v2_price_identity_catalogs", "catalog_recompute_days",
    "catalog_recompute_attempts", "catalog_recompute_completions", "catalog_public_disclosures" ]]);
  assert.equal(tables.rows.length, 6);
  const pin = await pool.query(`INSERT INTO ${s}.catalog_pin_events(mode,version,reason)
    VALUES ('pinned',3,'advance') RETURNING event_no::text`);
  const event = pin.rows[0].event_no;
  await pool.query(`INSERT INTO ${s}.catalog_recompute_days VALUES ($1,'2026-01-01'),($1,'2026-01-02')`, [event]);
  for (const table of ["catalog_pin_events", "catalog_recompute_days", "catalog_recompute_attempts",
    "catalog_recompute_completions", "catalog_public_disclosures"]) {
    await assert.rejects(pool.query(`TRUNCATE ${s}.${table} CASCADE`), { code: "P1005" });
  }
});

test("source replay rotates blocked days, checks pin and only acknowledges requested days", { skip }, async () => {
  const result = await pool.query(`SELECT max(event_no)::text AS event FROM ${s}.catalog_pin_events`);
  const eventNo = result.rows[0].event;
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    assert.deepEqual(await queue.readAnalyticsV2CatalogRecomputeDays(client, { schema, eventNo, limit: 1 }),
      ["2026-01-01"]);
    await queue.recordAnalyticsV2CatalogRecompute(client, schema,
      { eventNo, days: ["2026-01-01"] }, randomUUID(), []);
    assert.deepEqual(await queue.readAnalyticsV2CatalogRecomputeDays(client, { schema, eventNo, limit: 1 }),
      ["2026-01-02"]);
    await assert.rejects(queue.recordAnalyticsV2CatalogRecompute(client, schema,
      { eventNo: String(BigInt(eventNo) + 1n), days: ["2026-01-02"] }, randomUUID(), []),
    { code: "ANALYTICS_V2_CATALOG_PIN_MOVED" });
    await client.query("ROLLBACK");
    assert.deepEqual(await queue.readAnalyticsV2CatalogRecomputeDays(client, { schema, eventNo, limit: 1 }),
      ["2026-01-01"]);
  } finally {
    await client.query("ROLLBACK");
    client.release();
  }
});

test("queue inputs and public disclosures fail closed", { skip }, async () => {
  await assert.rejects(queue.readAnalyticsV2CatalogRecomputeDays(pool, { schema, eventNo: "0", limit: 1 }),
    { code: "ANALYTICS_V2_RUN_INVALID" });
  await assert.rejects(queue.readAnalyticsV2CatalogRecomputeDays(pool, { schema, eventNo: "1", limit: 65 }),
    { code: "ANALYTICS_V2_RUN_INVALID" });
  assert.deepEqual(await queue.readAnalyticsV2CatalogPublicDisclosures(pool, { schema, days: ["2026-01-01"] }), []);
});

test("completion removes only the published day and rollback restores the queue", { skip }, async () => {
  const eventNo = (await pool.query(`SELECT max(event_no)::text AS event FROM ${s}.catalog_pin_events`)).rows[0].event;
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await queue.recordAnalyticsV2CatalogRecompute(client, schema,
      { eventNo, days: ["2026-01-01", "2026-01-02"] }, randomUUID(), ["2026-01-02"]);
    assert.deepEqual(await queue.readAnalyticsV2CatalogRecomputeDays(client, { schema, eventNo, limit: 64 }),
      ["2026-01-01"]);
    await assert.rejects(queue.recordAnalyticsV2CatalogRecompute(client, schema,
      { eventNo, days: ["2026-01-01"] }, randomUUID(), ["2026-01-03"]),
    { code: "ANALYTICS_V2_RUN_INVALID" });
    await client.query("ROLLBACK");
    assert.deepEqual(await queue.readAnalyticsV2CatalogRecomputeDays(client, { schema, eventNo, limit: 64 }),
      ["2026-01-01", "2026-01-02"]);
  } finally {
    await client.query("ROLLBACK");
    client.release();
  }
});

test("replay selects a contiguous fair prefix and uses earlier usage only to size the first proof", { skip }, async () => {
  const client = await pool.connect();
  // Keep the sizing fixtures independent of the immutable publication triggers.
  const local = "replay_hint_" + randomBytes(8).toString("hex");
  const ns = '"' + local + '"';
  try {
    await client.query("BEGIN");
    await client.query(`CREATE SCHEMA ${ns};
      CREATE TABLE ${ns}.catalog_recompute_days(event_no bigint, day date);
      CREATE TABLE ${ns}.catalog_recompute_attempts(event_no bigint, day date, attempted_at timestamptz);
      CREATE TABLE ${ns}.catalog_recompute_completions(event_no bigint, day date);
      CREATE TABLE ${ns}.analytics_v2_published_daily(day date PRIMARY KEY, payload jsonb);
      INSERT INTO ${ns}.catalog_recompute_days VALUES
        (1,'2026-02-01'),(1,'2026-02-02'),(1,'2026-02-03'),(1,'2026-04-01');`);
    const select = () => queue.readAnalyticsV2CatalogRecomputeDays(client, { schema: local, eventNo: "1", limit: 64 });
    const counts = async (a, b, c) => {
      await client.query(`INSERT INTO ${ns}.analytics_v2_published_daily
        SELECT '2026-01-31'::date + i::integer, jsonb_build_object('totals',jsonb_build_object('usageEvents',n))
        FROM unnest($1::integer[]) WITH ORDINALITY t(n,i)
        ON CONFLICT (day) DO UPDATE SET payload=EXCLUDED.payload`, [[a, b, c]]);
    };
    const [one, two, three] = ["2026-02-01", "2026-02-02", "2026-02-03"];
    assert.deepEqual(await select(), [one, two, three], "unknown counts cannot drop an unproven date or span a gap");
    await counts(20_000, 20_000, 1);
    assert.deepEqual(await select(), [one, two]);
    await counts(217_720, 1, 2);
    assert.deepEqual(await select(), [one], "an oversized day still needs its own exact proof");
    await client.query(`INSERT INTO ${ns}.catalog_recompute_attempts VALUES (1,'2026-02-01',now())`);
    assert.deepEqual(await select(), [two, three], "a blocked day rotates behind unattempted work");
    await client.query(`INSERT INTO ${ns}.catalog_recompute_completions VALUES (1,'2026-02-02'),(1,'2026-02-03')`);
    assert.deepEqual(await select(), ["2026-04-01"], "the earlier blocked date cannot drag a gap into replay");
    await client.query(`INSERT INTO ${ns}.catalog_recompute_completions VALUES (1,'2026-04-01')`);
    assert.deepEqual(await select(), [one]);
  } finally {
    await client.query("ROLLBACK");
    client.release();
  }
});
