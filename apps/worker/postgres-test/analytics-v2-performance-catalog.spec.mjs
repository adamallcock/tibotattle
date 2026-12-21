/** Signed catalog and public performance response integration, using synthetic keys. */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { after, before, test } from "node:test";
import pg from "pg";
import { createServer } from "vite";
import { catalogE2eSequence, CATALOG_E2E_MODEL } from "../scripts/catalog-e2e-fixtures.mjs";
import { applyPostgresMigrations } from "../scripts/postgres-migrations.mjs";
import { postgresTestEndpoint } from "./staged-migrations-harness.mjs";
import { insertPerformancePublicationHead, syntheticCommunityModelPerformancePayload } from "./fixtures/performance-telemetry.mjs";
import { createTelemetryPerformanceCatalogReader, parseCommunityModelPerformance } from "@app-usagemonitor/telemetry-contract";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const endpoint = await postgresTestEndpoint();
const skip = endpoint === null ? "set PG_TEST_SOCKET or PG_TEST_HOST for PostgreSQL 17" : false;
let pool;
let vite;
let schema;
let route;
let sequence;
const get = async (handler, format = "") => handler(new Request(
  `http://127.0.0.1/api/v1/community/model-performance?period=7&speedMode=standard${format}`));

before(async () => {
  if (skip) return;
  sequence = await catalogE2eSequence();
  pool = new pg.Pool({ ...endpoint, ssl: false, max: 3 });
  schema = `perf_catalog_${randomBytes(6).toString("hex")}`;
  await pool.query(`CREATE SCHEMA "${schema}"`);
  await applyPostgresMigrations({ role: "primary", schema, pool });
  await applyPostgresMigrations({ role: "primary", series: "catalog", schema, pool });
  await pool.query(`UPDATE "${schema}".collection_controls SET control_state='operational',
    enrollment_enabled=true, upload_registration_enabled=true, processing_enabled=true, publication_enabled=true,
    reason_code='maintenance', updated_at=clock_timestamp() WHERE singleton=1`);
  vite = await createServer({ root, configFile: false, appType: "custom", logLevel: "silent",
    server: { middlewareMode: true, hmr: false, watch: null },
    plugins: [{
      name: "synthetic-catalog-trust", enforce: "pre",
      resolveId(source, importer) {
        if (source === "../catalog-manifest-keys" && importer?.includes("community-model-performance-route.ts")) {
          return "\0synthetic-catalog-trust";
        }
        return null;
      },
      load(id) {
        if (id === "\0synthetic-catalog-trust") return `export const catalogTrustedKeys = () => ${JSON.stringify(sequence.trustedKeys)};`;
        return null;
      },
    }],
  });
  const store = await vite.ssrLoadModule("/src/postgres-catalog-store.ts");
  for (const item of sequence.envelopes.slice(0, 4)) {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await store.loadCatalogManifestInTransaction({ client, schema, envelopeText: item.envelopeText, trustedKeys: sequence.trustedKeys });
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally { client.release(); }
  }
  const module = await vite.ssrLoadModule("/src/analytics-v2/community-model-performance-route.ts");
  route = module.createAnalyticsV2CommunityModelPerformanceRoute({ pool, schema, catalogChannel: "staging",
    assertPublicReadAllowed: async () => {} }).handler;
  const payload = syntheticCommunityModelPerformancePayload({ contributors: 1, devices: 1, reports: 1,
    models: [{ provider: "openai_codex", modelId: CATALOG_E2E_MODEL, turns: 1, speedTurns: 0, ttftTurns: 0,
      timedResponses: 0, toolFreeTurns: 0, contributors: 1, devices: 1,
      speed: { unit: "tokens_per_second", points: [] }, ttft: { unit: "milliseconds", points: [] } }] });
  const publication = await vite.ssrLoadModule("/src/analytics-v2/performance-publication-contract.ts");
  await insertPerformancePublicationHead(pool, { schema, payload, manifestVersion: 5,
    payloadSha256: await publication.analyticsV2PerformanceContentSha256(payload),
    releasedAtEpoch: Date.parse(payload.generatedAt) });
});

after(async () => {
  await vite?.close();
  if (pool && schema) await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
  await pool?.end();
});

test("signed snapshot controls the v2 roster and exact model vocabulary", { skip }, async () => {
  const reads = await vite.ssrLoadModule("/src/catalog-store-read.ts");
  const client = await pool.connect();
  try {
    const selection = await reads.readCatalogVersionSelection({ client, schema, version: 5,
      trustedKeys: sequence.trustedKeys, nowMs: Date.now() });
    assert.equal(selection.manifestVersion, 5);
  } finally { client.release(); }
  const response = await get(route, "&format=2");
  assert.equal(response.status, 200, response.status === 200 ? "" : await response.text());
  const body = await response.json();
  assert.equal(body.schemaVersion, "community-model-performance-v2");
  assert.equal(body.catalog.manifestVersion, 5);
  assert.equal(body.catalog.manifestDigest, sequence.envelopes[2].digest);
  assert.deepEqual(body.catalog.modelConfig.map(({ order }) => order), body.catalog.modelConfig.map((_, i) => i));
  assert.equal(body.catalog.modelConfig.at(-1).id, CATALOG_E2E_MODEL);
  assert.equal(body.performance.models[0].modelId, CATALOG_E2E_MODEL);
  assert.throws(() => parseCommunityModelPerformance(body.performance));
  const reader = createTelemetryPerformanceCatalogReader([{ provider: "openai_codex", id: CATALOG_E2E_MODEL }]);
  assert.deepEqual(reader.parsePublication(body.performance), body.performance);
  // A case change or different provider is never accepted by the catalog reader.
  for (const patch of [{ modelId: CATALOG_E2E_MODEL.toUpperCase() }, { provider: "anthropic_claude_code" }]) {
    assert.throws(() => reader.parsePublication({ ...body.performance,
      models: [{ ...body.performance.models[0], ...patch }] }));
  }
  const legacy = await get(route);
  assert.equal(legacy.status, 200);
  assert.deepEqual((await legacy.json()).models, []);
});

test("a catalog-only update advances the head stamp without changing the measurement digest", { skip }, async () => {
  const publication = await vite.ssrLoadModule("/src/analytics-v2/store-publication.ts");
  const original = (await pool.query(`SELECT payload, kernel_id FROM "${schema}".analytics_v2_published_performance
    WHERE period='7' AND speed_mode='standard'`)).rows[0];
  // Use a compiled model here so the unbundled writer retains its compiled reader.
  const payload = { ...original.payload, period: "1", start: original.payload.end,
    models: [{ ...original.payload.models[0], modelId: "gpt-5.5" }] };
  const contract = await vite.ssrLoadModule("/src/analytics-v2/performance-publication-contract.ts");
  const digest = await contract.analyticsV2PerformanceContentSha256(payload);
  await insertPerformancePublicationHead(pool, { schema, payload, manifestVersion: 5, kernelId: original.kernel_id,
    payloadSha256: digest, releasedAtEpoch: Date.parse(payload.generatedAt) });
  const head = { revision: payload.revision, manifest_version: 5, kernel_id: original.kernel_id, digest, payload };
  const candidate = { period: "1", speedMode: "standard", payload, payloadSha256: digest };
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const options = { schema, candidates: [candidate], releasedAt: "2026-10-11T04:00:00.000Z",
      seed: 0, kernelId: head.kernel_id, manifestVersion: 6, runId: crypto.randomUUID() };
    assert.deepEqual(await publication.writeAnalyticsV2PublishedPerformance(client, options),
      { published: ["1:standard"], unchanged: [], deferredEmpty: false });
    assert.deepEqual(await publication.writeAnalyticsV2PublishedPerformance(client, options),
      { published: [], unchanged: ["1:standard"], deferredEmpty: false });
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally { client.release(); }
  const next = (await pool.query(`SELECT revision, manifest_version, payload_sha256::text AS digest
    FROM "${schema}".analytics_v2_published_performance WHERE period='1' AND speed_mode='standard'`)).rows[0];
  assert.equal(next.revision, head.revision + 1);
  assert.equal(next.manifest_version, 6);
  assert.equal(next.digest, head.digest);
  const response = await route(new Request("http://127.0.0.1/api/v1/community/model-performance?period=1&speedMode=standard&format=2"));
  assert.equal(response.status, 200);
  assert.equal((await response.json()).catalog.manifestDigest, sequence.envelopes[3].digest);
});

test("untrusted and unavailable catalog selections fail closed", { skip }, async () => {
  const module = await vite.ssrLoadModule("/src/analytics-v2/community-model-performance-route.ts");
  const untrusted = module.createAnalyticsV2CommunityModelPerformanceRoute({ pool, schema,
    assertPublicReadAllowed: async () => {} }).handler;
  const response = await get(untrusted, "&format=2");
  assert.equal(response.status, 503);
  assert.equal(response.headers.get("cache-control"), "no-store");
});
