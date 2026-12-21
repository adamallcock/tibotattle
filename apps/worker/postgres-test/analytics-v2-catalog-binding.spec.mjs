import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { createServer } from "vite";
import { catalogTestKey, extensionSuccessor, signedEnvelope } from "../../../test/helpers/catalog-manifest-fixtures.js";
import { applyStockAndStagedMigrations, postgresTestEndpoint } from "./staged-migrations-harness.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const endpoint = await postgresTestEndpoint();
const skip = endpoint === null ? "set PG_TEST_SOCKET or PG_TEST_HOST to a local PostgreSQL 17" : false;
const schema = `km_binding_${randomBytes(6).toString("hex")}`;
let pool, vite, store, reader, request, binder;
before(async () => {
  if (skip) return;
  pool = new pg.Pool({ ...endpoint, ssl: false, max: 3, connectionTimeoutMillis: 5000 });
  assert.match((await pool.query("SELECT version() AS version")).rows[0].version, /^PostgreSQL 17\./u);
  await pool.query(`CREATE SCHEMA "${schema}"`);
  await applyStockAndStagedMigrations({ role: "primary", schema, pool, stagedFiles: [] });
  vite = await createServer({ root, configFile: false, server: { middlewareMode: true }, appType: "custom", logLevel: "silent" });
  store = await vite.ssrLoadModule("/src/postgres-catalog-store.ts");
  reader = await vite.ssrLoadModule("/src/catalog-store-read.ts");
  request = await vite.ssrLoadModule("/src/analytics-v2/catalog-binding-request.ts");
  binder = await vite.ssrLoadModule("/src/analytics-v2/catalog-binding.ts");
});
after(async () => {
  if (pool) {
    await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await pool.end();
  }
  if (vite) await vite.close();
});

test("a verified stored successor binds and transfers its exact catalog identity", { skip }, async () => {
  const key = catalogTestKey("catalog-test-binding-pg");
  const manifests = [];
  for (const version of [1, 2, 3]) {
    const path = resolve(root, `../../config/catalog/published/manifest-000${version}.payload.json`);
    manifests.push(JSON.parse(await readFile(path, "utf8")));
  }
  const successor = await extensionSuccessor(manifests[2]);
  manifests.push(successor);
  for (const manifest of manifests) {
    const result = await store.loadCatalogManifest({ pool, schema, envelopeText: signedEnvelope(manifest, key), trustedKeys: [key.trust] });
    assert.equal(result.status, "loaded");
  }
  const client = await pool.connect();
  try {
    const initial = await reader.readCatalogSelection({ client, schema, trustedKeys: [key.trust], nowMs: Date.parse("2026-12-21T00:00:00Z") });
    assert.equal(initial.manifestVersion, 1, "loaded catalogs remain staged until explicitly pinned");
    await store.setCatalogPin({ client, schema, mode: "pinned", version: 4, reason: "staging" });
    const selected = await reader.readCatalogSelection({ client, schema, trustedKeys: [key.trust], nowMs: Date.parse("2026-12-21T00:00:00Z") });
    assert.equal(selected.manifestVersion, 4);
    const prepared = await request.prepareAnalyticsV2CatalogBinding(selected, { process: "refresh" });
    const identity = await binder.bindAnalyticsV2Catalog(prepared);
    assert.equal(identity.manifestDigest, selected.manifestDigest);
    assert.equal(binder.analyticsV2CatalogModelCatalogExports().reviewedModelIdentity("gpt-test-catalog-nova")?.id, "gpt-test-catalog-nova");
    const transfer = binder.analyticsV2CatalogTransfer();
    assert.equal((await binder.bindAnalyticsV2CatalogFromTransfer(transfer)).manifestDigest, selected.manifestDigest);
    await assert.rejects(() => reader.readCatalogSelection({ client, schema, trustedKeys: [], nowMs: Date.parse("2026-12-21T00:00:00Z") }));
  } finally {
    client.release();
  }
});
