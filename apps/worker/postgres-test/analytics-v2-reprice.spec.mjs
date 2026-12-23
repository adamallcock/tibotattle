/** Genuine PostgreSQL saved-cohort repricing regression tests. Synthetic only. */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { after, before, test } from "node:test";
import pg from "pg";
import { catalogTestKey, signedEnvelope } from "../../../test/helpers/catalog-manifest-fixtures.js";
import { createServer } from "vite";
import config from "../vitest.analytics-v2.config.mjs";
import { applyPostgresMigrations, readPostgresMigrations } from "../cloud-run/postgres-migrations.mjs";
import { grantAndVerifyRuntimePrivileges } from "../cloud-run/postgres-runtime-grants.mjs";
import { applyStockAndStagedMigrations, postgresTestEndpoint,
  NO_ANALYTICS_V2_EXCLUSIONS_SHA256 } from "./staged-migrations-harness.mjs";
import { dayMs, syntheticOwner, usage } from "../analytics-v2-test/fixtures/synthetic-occurrences.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const ENDPOINT = await postgresTestEndpoint();
const SKIP = ENDPOINT === null ? "set the reviewed local PG_TEST_HOST/socket and PG_TEST_PORT" : false;
const REGISTRY = JSON.parse(await readFile(join(ROOT, "src/analytics-v2/kernel-registry.json"), "utf8")).kernels;
const BUNDLED = REGISTRY.at(-1);
// The continuity child emulates the admitted 39 build even on a later registry.
const CONTINUITY_CHILD = process.env.TIBOTATTLE_TEST_REGISTRY_CONTINUITY_CHILD === "1";
const TEST_BUNDLED = CONTINUITY_CHILD ? REGISTRY[38] : BUNDLED;
const DAY = "2026-09-20", NEXT_DAY = "2026-09-21";
const NOW = "2026-10-09T12:00:00.000Z", RELEASED = "2026-09-22T03:00:00.000Z";
const hash = (value) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const owner = (n) => n.toString(16).padStart(64, "0");
let vite, pool, store, derivedStore, runStore, domain, reprice, readReprice, prices, kernels, route, canonical, target, old;

before(async () => {
  vite = await createServer({ root: ROOT, configFile: false, plugins: config.plugins,
    resolve: config.resolve, server: { middlewareMode: true, hmr: false, watch: null }, appType: "custom",
    logLevel: "silent", define: {
      __ANALYTICS_V2_COMPUTE_CLOSURE_SHA256__: JSON.stringify(TEST_BUNDLED.computeClosureSha256),
      __ANALYTICS_V2_VENDOR_MANIFEST_SHA256__: JSON.stringify(TEST_BUNDLED.vendorManifestSha256),
      ...(CONTINUITY_CHILD ? {
        __ANALYTICS_V2_PRICER_SHA256__: JSON.stringify("8d70421ce11f15f5464c97c4cb46ac8890f2634f65323d20ecbd45ea30f7eb6f"),
        __ANALYTICS_V2_PRICING_METHOD_VERSION__: JSON.stringify("server-api-price-equivalent-v0.6"),
      } : {}),
    } });
  const load = (path) => vite.ssrLoadModule(path);
  store = await load("/src/analytics-v2/store.ts");
  derivedStore = await load("/src/analytics-v2/store-derived.ts");
  runStore = await load("/src/analytics-v2/store-run.ts");
  domain = await load("/src/analytics-v2/reprice.ts");
  reprice = await load("/src/analytics-v2/reprice-store.ts");
  readReprice = await load("/src/analytics-v2/reprice-read.ts");
  prices = await load("/src/analytics-v2/price-attribution.ts");
  kernels = await load("/vendor/analytics-d43c8f92/entry.ts");
  route = await load("/src/analytics-v2/community-daily-route.ts");
  canonical = (await load("/src/canonical-json.ts")).canonicalJson;
  target = store.analyticsV2BaselineRunStamp(BUNDLED);
  old = store.analyticsV2BaselineRunStamp(store.analyticsV2KernelRegistry()[9]);
  if (ENDPOINT) pool = new pg.Pool({ ...ENDPOINT, ssl: false, max: 4, connectionTimeoutMillis: 5000,
    application_name: "analytics-v2-reprice-spec", options: "-c search_path=pg_catalog" });
});
after(async () => { await pool?.end(); await vite?.close(); });

function q(schema, table) {
  assert.match(schema, /^k_reprice_[0-9a-f]+$/u);
  assert.match(table, /^[a-z_][a-z0-9_]*$/u);
  return `"${schema}"."${table}"`;
}
async function withSchema(work, { beforeReprice = false, beforeVersion = beforeReprice ? 77 : null } = {}) {
  const schema = `k_reprice_${randomBytes(5).toString("hex")}`;
  let prefix;
  await pool.query(`CREATE SCHEMA "${schema}"`);
  try {
    if (beforeVersion !== null) {
      prefix = await mkdtemp(join(tmpdir(), "tibotattle-reprice-migrations-"));
      await mkdir(join(prefix, "primary"));
      for (const migration of await readPostgresMigrations({ role: "primary" })) {
        if (migration.version < beforeVersion) await copyFile(join(ROOT, "postgres/migrations/primary", migration.name),
          join(prefix, "primary", migration.name));
      }
    }
    await applyStockAndStagedMigrations({ role: "primary", schema, pool, stagedFiles: [],
      ...(prefix ? { rootDirectory: prefix } : {}) });
    if (beforeVersion === null) await applyPostgresMigrations({ role: "primary", series: "catalog", schema, pool });
    return await work(schema);
  } finally {
    await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    if (prefix) await rm(prefix, { recursive: true, force: true });
  }
}
async function transaction(work, { rollback = false } = {}) {
  const client = await pool.connect();
  await client.query("BEGIN");
  try {
    const result = await work(client);
    await client.query(rollback ? "ROLLBACK" : "COMMIT");
    return result;
  } catch (error) { await client.query("ROLLBACK"); throw error; }
  finally { client.release(); }
}
async function insert(client, schema, table, values) {
  const keys = Object.keys(values);
  return client.query(`INSERT INTO ${q(schema, table)} (${keys.map((key) => `"${key}"`).join(",")})
    VALUES (${keys.map((_, index) => `$${index + 1}`).join(",")})`, Object.values(values));
}
const bounds = (overrides = {}) => ({ fromDay: DAY, throughDay: NEXT_DAY,
  maxDays: 2, maxMembers: 10, maxInputBytes: 1048576, ...overrides });
const options = (schema, overrides = {}) => ({ schema, stamp: target, bounds: bounds(overrides) });
async function plan(schema, overrides) { return reprice.planAnalyticsV2Reprice(pool, options(schema, overrides)); }
async function execute(schema, receipt, overrides = {}) {
  let sourceFailure;
  const observedPool = { connect: async () => {
    const client = await pool.connect();
    return { release: () => client.release(), query: async (...args) => {
      try { return await client.query(...args); }
      catch (error) {
        sourceFailure = { sqlstate: error.code, constraint: error.constraint ?? null,
          table: [...coreTables, ...auditTables].find((table) => String(args[0]).includes(table)) ?? null };
        throw error;
      }
    } };
  } };
  try {
    return await reprice.executeAnalyticsV2Reprice(observedPool, { ...options(schema), runId: randomUUID(),
      expectedPlanSha256: receipt.planSha256, nowMs: Date.parse(NOW), ...overrides });
  } catch (error) {
    if (sourceFailure) error.sourceFailure = sourceFailure; // Safe structural diagnostics; never bind values or driver text.
    throw error;
  }
}
const coreTables = ["analytics_v2_runs", "analytics_v2_kernels", "analytics_v2_owner_day", "analytics_v2_owner_day_price",
  "analytics_v2_published_daily", "analytics_v2_daily_owner_sets", "analytics_v2_daily_contributions",
  "analytics_v2_daily_owner_set_bootstrap", "analytics_v2_journal_cursor", "analytics_v2_preview"];
const auditTables = ["analytics_v2_reprice_runs", "analytics_v2_price_equivalences",
  "analytics_v2_published_daily_log", "analytics_v2_contribution_price_inputs"];
async function snapshot(schema, tables = [...coreTables, ...auditTables]) {
  const output = {};
  for (const table of tables) output[table] = (await pool.query(`SELECT
    COALESCE(jsonb_agg(to_jsonb(t) ORDER BY to_jsonb(t)::text),'[]'::jsonb)::text AS rows FROM ${q(schema, table)} t`)).rows[0].rows;
  return output;
}
async function headRow(schema, day = DAY) {
  return (await pool.query(`SELECT day::text,revision,payload,payload_sha256::text,run_id::text,kernel_id,
    released_at::text FROM ${q(schema, "analytics_v2_published_daily")} WHERE day=$1`, [day])).rows[0];
}
async function infrastructure(schema) {
  await transaction(async (client) => {
    await runStore.registerAnalyticsV2RunKernel(client, `"${schema}"`, old, RELEASED);
    await insert(client, schema, "analytics_v2_kernel_prices", { kernel_id: old.kernel.kernelId,
      compute_sha256: null, cards_sha256: hash("synthetic-cards"), cards: 1,
      projection_version: prices.ANALYTICS_V2_PRICE_PROJECTION_VERSION, registered_at: RELEASED });
    await insert(client, schema, "analytics_v2_price_bases", { price_basis_id: 1, basis_sha256: hash([]), card_refs: [] });
    const runId = randomUUID();
    await insert(client, schema, "analytics_v2_runs", { run_id: runId, started_at: RELEASED, finished_at: RELEASED,
      mode: "full", state: "complete", owners: 0, owner_days: 0, refusals: "[]",
      publication: JSON.stringify({ published: [], unchanged: [], blocked: [] }), timings: "{}",
      kernel_id: old.kernel.kernelId, manifest_version: 1, compatibility_sha256: hash("synthetic-compatibility"),
      exclusions_sha256: NO_ANALYTICS_V2_EXCLUSIONS_SHA256 });
    await insert(client, schema, "analytics_v2_journal_cursor", { id: 1, last_sequence: 123, run_id: runId });
    await insert(client, schema, "analytics_v2_preview", { id: 1, preview: JSON.stringify({ synthetic: "sentinel" }),
      computed_at: RELEASED, run_id: runId, kernel_id: old.kernel.kernelId, manifest_version: 1 });
  });
  await openSyntheticPublication(schema);
}
async function openSyntheticPublication(schema) {
  await pool.query(`UPDATE ${q(schema, "collection_controls")} SET revision=revision+1, control_state='operational',
    enrollment_enabled=true,upload_registration_enabled=true,processing_enabled=true,publication_enabled=true,
    reason_code='maintenance',updated_at=clock_timestamp() WHERE singleton=1`);
}
/** Old stamps and pricing are hand-built; all non-price values use the real kernel fold. */
async function seedDay(schema, { day = DAY, owners = [1], quotaOnly = false, changedCost = false,
  wrongAssociation = false, excluded = [], eventCount = 1, stalePublicSpend = false,
  manifestVersion = 1, publishedRegistry = null, pricingMethod = null, publishedRunId = null,
  headKernelId = null, headRunId = null, headManifestVersion = null, releasedAt = RELEASED } = {}) {
  const runId = publishedRunId ?? randomUUID(), members = [];
  await transaction(async (client) => {
    await insert(client, schema, "analytics_v2_daily_owner_set_bootstrap", { day, provenance: 1,
      set_size: owners.length, first_revision: 4, run_id: runId, kernel_id: old.kernel.kernelId, manifest_version: manifestVersion });
    for (const n of owners) {
      const ownerDigest = owner(n), participant = `synthetic-reprice-owner-${n}`;
      await client.query(`INSERT INTO ${q(schema, "participants")} (id,created_at) VALUES($1,$2) ON CONFLICT DO NOTHING`,
        [participant, RELEASED]);
      await client.query(`INSERT INTO ${q(schema, "storage_v11_owner_links")} (participant_id,owner_digest,state)
        VALUES($1,$2,'withdrawn') ON CONFLICT DO NOTHING`, [participant, ownerDigest]);
      let values = kernels.createV11DailyProjectionValues(day), events = [];
      if (quotaOnly) values.counts.quota = n;
      else {
        const record = JSON.parse(usage(syntheticOwner(1), n, dayMs(day) + n * 1000).recordJson);
        const projection = kernels.foldV11DailyProjectionValues(values, [record]);
        // Distinct synthetic occurrences have identical pricing projections.
        // Merge their fold in groups while respecting the normal fold page limit.
        for (let remaining = eventCount, group = projection; remaining > 0; remaining = Math.floor(remaining / 2)) {
          if (remaining % 2 !== 0) values = kernels.mergeV11DailyProjectionValues(values, group);
          if (remaining > 1) group = kernels.mergeV11DailyProjectionValues(group, group);
        }
        const input = prices.analyticsV2PriceInput(record);
        const priced = prices.priceAnalyticsV2Input(input);
        assert.equal(priced.status, prices.ANALYTICS_V2_PRICE_STATUS.fullyPriced);
        events = Array(eventCount).fill({ input, priced: changedCost ? { ...priced, costNanousd: 1 } : priced });
        if (changedCost) { values.pricing.knownNanousd = "1"; values.cells[0].pricing.knownNanousd = "1"; }
      }
      values.registrySha256 = old.kernel.priceRegistrySha256;
      values.pricingMethodVersion = pricingMethod ?? "server-api-price-equivalent-v0.5";
      const digests = await store.analyticsV2ContributionDigests(values);
      await insert(client, schema, "analytics_v2_daily_owner_sets", { day, owner_digest: ownerDigest,
        first_revision: 4, provenance: 1, run_id: runId, kernel_id: old.kernel.kernelId, manifest_version: manifestVersion });
      await insert(client, schema, "analytics_v2_daily_contributions", { day, owner_digest: ownerDigest, version: 1,
        daily_values: JSON.stringify(values), values_schema: values.schemaVersion, values_sha256: digests.valuesSha256,
        stable_values_sha256: digests.stableValuesSha256, devices: n, price_kernel_id: old.kernel.kernelId,
        first_revision: 4, run_id: runId, kernel_id: old.kernel.kernelId, manifest_version: manifestVersion });
      if (!quotaOnly) {
        const priceRun = wrongAssociation ? randomUUID() : runId;
        const { inputs } = await prices.encodeAnalyticsV2PriceInputs(events);
        await insert(client, schema, "analytics_v2_owner_day", { day, owner_digest: ownerDigest,
          daily: JSON.stringify(values), refusal: null, run_id: priceRun, kernel_id: old.kernel.kernelId, manifest_version: manifestVersion });
        await insert(client, schema, "analytics_v2_owner_day_price", { day, owner_digest: ownerDigest, price_basis_id: 1,
          usage_events: eventCount, unpriced_events: 0, partially_priced_events: 0, projection_version: inputs.projectionVersion,
          codec: inputs.codec, inputs: Buffer.from(inputs.data, "base64"), inputs_sha256: inputs.sha256, input_events: eventCount,
          run_id: priceRun, kernel_id: old.kernel.kernelId, manifest_version: manifestVersion });
      }
      if (excluded.includes(n)) await insert(client, schema, "community_aggregate_exclusions", {
        exclusion_id: `synthetic-reprice-exclusion-${n}`, participant_id: participant, scope: "community_weekly",
        reason_code: "manual_review", state: "active", effective_at: "2026-01-01T00:00:00.000Z",
        created_at: RELEASED, created_by_digest: hash("synthetic-admin") });
      members.push({ ownerDigest, values, devices: n, excluded: excluded.includes(n) });
    }
    const folded = members.filter((m) => !m.excluded);
    const normalized = folded.map((m) => ({ ...m.values,
      registrySha256: kernels.createV11DailyProjectionValues(day).registrySha256,
      pricingMethodVersion: kernels.createV11DailyProjectionValues(day).pricingMethodVersion }));
    const payload = kernels.buildCommunityDailyPayload({ day, revision: 4, releasedAt,
      ...kernels.publicInputs(normalized, folded.map((m) => m.devices)) });
    payload.apiEquivalentSpend.registrySha256 = publishedRegistry
      ?? (stalePublicSpend ? hash("synthetic-stale-spend") : old.kernel.priceRegistrySha256);
    payload.apiEquivalentSpend.pricingMethodVersion = stalePublicSpend ? "server-api-price-equivalent-v0.1"
      : (pricingMethod ?? "server-api-price-equivalent-v0.5");
    await insert(client, schema, "analytics_v2_published_daily", { day, revision: 4, released_at: releasedAt,
      payload: JSON.stringify(payload), payload_sha256: await store.analyticsV2DailyContentSha256(payload),
      run_id: headRunId ?? runId, kernel_id: headKernelId ?? old.kernel.kernelId,
      manifest_version: headManifestVersion ?? manifestVersion });
  });
  return members;
}
async function expectCode(promise, code) { await assert.rejects(promise, (error) => error?.code === code); }

/** Exercise the real refresh replacement stage in its caller-owned transaction. */
async function replaceDerived(schema, { computedOwners = [owner(1)], fromDay = DAY, retainedDays = new Set(), afterReplace } = {}) {
  return transaction(async (client) => {
    await derivedStore.writeAnalyticsV2DerivedFamilies(client, `"${schema}"`,
      { ownerDays: [], cacheBands: [], ownerFits: [], ownerModelDates: [] }, computedOwners,
      { ownerDayFromDay: fromDay, cacheBandsFromDay: fromDay }, randomUUID(), old, retainedDays);
    await afterReplace?.(client);
  });
}
async function expectedArchive(schema, day = DAY, ownerDigest = owner(1)) {
  return (await pool.query(`SELECT c.day::text,c.owner_digest,c.version,c.values_sha256::text,
    p.projection_version,p.codec,p.inputs,p.inputs_sha256::text,p.inputs_sha256::text AS source_inputs_sha256,
    p.input_events,c.run_id::text,c.price_kernel_id::integer AS kernel_id
    FROM ${q(schema, "analytics_v2_daily_contributions")} c
    JOIN ${q(schema, "analytics_v2_owner_day_price")} p USING(day,owner_digest)
    WHERE c.day=$1 AND c.owner_digest=$2 ORDER BY c.version`, [day, ownerDigest])).rows;
}
async function archives(schema) {
  return (await pool.query(`SELECT day::text,owner_digest,version,values_sha256::text,
    projection_version,codec,inputs,inputs_sha256::text,source_inputs_sha256::text,input_events,run_id::text,kernel_id::integer
    FROM ${q(schema, "analytics_v2_contribution_price_inputs")} ORDER BY day,owner_digest,version`)).rows;
}

test("PG: refresh replacement preserves exact historical inputs before the mutable price cascade", { skip: SKIP }, async () => {
  await withSchema(async (schema) => {
    await infrastructure(schema);
    await seedDay(schema, { changedCost: true });
    const expected = await expectedArchive(schema), originalHead = await headRow(schema);
    const contributions = await snapshot(schema, ["analytics_v2_daily_contributions", "analytics_v2_daily_owner_sets"]);
    await replaceDerived(schema);
    assert.deepEqual(await archives(schema), expected, "the original bytea, digest, version, run and kernel survive unchanged");
    assert.equal((await pool.query(`SELECT count(*)::int AS n FROM ${q(schema, "analytics_v2_owner_day_price")}`)).rows[0].n, 0);
    assert.deepEqual(await headRow(schema), originalHead);
    assert.deepEqual(await snapshot(schema, Object.keys(contributions)), contributions);
    const receipt = await execute(schema, await plan(schema));
    assert.deepEqual(receipt.counts, { planned: 1, changed: 1, equivalent: 0, unchanged: 0, refused: 0, contributionVersions: 1 });
    assert.equal(domain.analyticsV2RepriceNonSpend((await headRow(schema)).payload),
      domain.analyticsV2RepriceNonSpend(originalHead.payload));
  });
});

test("PG: a deferred day keeps mutable inputs while the adjacent replacement archives its own version", { skip: SKIP }, async () => {
  await withSchema(async (schema) => {
    await infrastructure(schema);
    await seedDay(schema, { owners: [1] });
    await seedDay(schema, { day: NEXT_DAY, owners: [1] });
    const first = await expectedArchive(schema, DAY);
    const next = await expectedArchive(schema, NEXT_DAY);
    assert.equal(first.length, 1);
    assert.equal(next.length, 1);
    await replaceDerived(schema, { retainedDays: new Set([DAY]) });
    assert.deepEqual(await archives(schema), next);
    assert.deepEqual(await expectedArchive(schema, DAY), first);
    assert.deepEqual(await expectedArchive(schema, NEXT_DAY), []);
    await replaceDerived(schema);
    assert.deepEqual(await archives(schema), [...first, ...next]);
  });
});

test("PG: refresh archives only matching versions inside the computed-owner replacement horizon", { skip: SKIP }, async () => {
  await withSchema(async (schema) => {
    await infrastructure(schema);
    await seedDay(schema, { owners: [1, 2] });
    await seedDay(schema, { day: NEXT_DAY, owners: [1, 2] });
    // A later version does not borrow an earlier version's genuine input association.
    await pool.query(`INSERT INTO ${q(schema, "analytics_v2_daily_contributions")}
      (day,owner_digest,version,daily_values,values_schema,values_sha256,stable_values_sha256,
       devices,price_kernel_id,first_revision,run_id,kernel_id,manifest_version)
      SELECT day,owner_digest,2,daily_values,values_schema,values_sha256,stable_values_sha256,
        devices,price_kernel_id,5,$3::uuid,kernel_id,manifest_version
      FROM ${q(schema, "analytics_v2_daily_contributions")} WHERE day=$1 AND owner_digest=$2`,
    [NEXT_DAY, owner(1), randomUUID()]);
    const expected = (await expectedArchive(schema, NEXT_DAY)).filter((row) => row.version === 1);
    const retained = (await pool.query(`SELECT owner_digest,day::text,run_id::text,inputs_sha256::text
      FROM ${q(schema, "analytics_v2_owner_day_price")} WHERE owner_digest<>$1 OR day<$2 ORDER BY day,owner_digest`,
    [owner(1), NEXT_DAY])).rows;
    await replaceDerived(schema, { fromDay: NEXT_DAY });
    assert.deepEqual(await archives(schema), expected);
    assert.deepEqual((await pool.query(`SELECT owner_digest,day::text,run_id::text,inputs_sha256::text
      FROM ${q(schema, "analytics_v2_owner_day_price")} ORDER BY day,owner_digest`)).rows, retained);
    await replaceDerived(schema, { computedOwners: [], fromDay: DAY });
    assert.deepEqual(await archives(schema), expected, "an empty computed set archives nothing else");
  });
});

for (const mismatch of ["run", "kernel", "values"]) test(`PG: refresh does not retro-associate ${mismatch}-mismatched saved inputs`,
  { skip: SKIP }, async () => {
    await withSchema(async (schema) => {
      await infrastructure(schema);
      await seedDay(schema, { wrongAssociation: mismatch === "run" });
      if (mismatch !== "run") await transaction(async (client) => {
        const prior = (await client.query(`SELECT * FROM ${q(schema, "analytics_v2_owner_day_price")}`)).rows[0];
        const daily = (await client.query(`SELECT daily FROM ${q(schema, "analytics_v2_owner_day")}`)).rows[0].daily;
        await client.query(`DELETE FROM ${q(schema, "analytics_v2_owner_day")}`);
        const replacement = { ...prior };
        if (mismatch === "kernel") {
          await runStore.registerAnalyticsV2RunKernel(client, `"${schema}"`, target, NOW);
          await insert(client, schema, "analytics_v2_kernel_prices", { kernel_id: target.kernel.kernelId,
            compute_sha256: null, cards_sha256: hash("synthetic-new-cards"), cards: 1,
            projection_version: prices.ANALYTICS_V2_PRICE_PROJECTION_VERSION, registered_at: NOW });
          replacement.kernel_id = target.kernel.kernelId;
        } else daily.counts.quota++;
        await insert(client, schema, "analytics_v2_owner_day", { owner_digest: owner(1), day: DAY,
          daily: JSON.stringify(daily), refusal: null, run_id: prior.run_id, kernel_id: replacement.kernel_id, manifest_version: 1 });
        await insert(client, schema, "analytics_v2_owner_day_price", replacement);
      });
      const saved = await snapshot(schema, ["analytics_v2_daily_contributions", "analytics_v2_published_daily"]);
      await replaceDerived(schema);
      assert.deepEqual(await archives(schema), []);
      assert.deepEqual(await snapshot(schema, Object.keys(saved)), saved);
    });
  });

test("PG: refresh preserves an identical archive and refuses a conflicting archive atomically", { skip: SKIP }, async () => {
  for (const conflict of [false, true]) await withSchema(async (schema) => {
    await infrastructure(schema);
    await seedDay(schema);
    const expected = (await expectedArchive(schema))[0];
    await transaction((client) => insert(client, schema, "analytics_v2_contribution_price_inputs",
      { ...expected, ...(conflict ? { source_inputs_sha256: hash("different-source") } : {}) }));
    const before = await snapshot(schema);
    if (conflict) {
      await assert.rejects(replaceDerived(schema), { code: "ANALYTICS_V2_STATE_INVALID", field: "contributionPriceInputs" });
      assert.deepEqual(await snapshot(schema), before);
    } else {
      await replaceDerived(schema);
      assert.deepEqual(await archives(schema), [expected]);
    }
  });
});

test("PG: refresh refuses an unsupported archive projection without losing mutable inputs", { skip: SKIP }, async () => {
  await withSchema(async (schema) => {
    await infrastructure(schema);
    await seedDay(schema);
    await transaction(async (client) => {
      const prior = (await client.query(`SELECT * FROM ${q(schema, "analytics_v2_owner_day_price")}`)).rows[0];
      await client.query(`DELETE FROM ${q(schema, "analytics_v2_owner_day_price")}`);
      await insert(client, schema, "analytics_v2_owner_day_price",
        { ...prior, projection_version: "analytics-v2-price-input-v3" });
    });
    const before = await snapshot(schema);
    await assert.rejects(replaceDerived(schema), { code: "23514", table: "analytics_v2_contribution_price_inputs" });
    assert.deepEqual(await snapshot(schema), before, "0077 remains closed and the unsupported source row survives rollback");
  });
});

test("PG: a later refresh-stage failure rolls back the pre-cascade archive and deletion", { skip: SKIP }, async () => {
  await withSchema(async (schema) => {
    await infrastructure(schema);
    await seedDay(schema);
    const before = await snapshot(schema);
    const failure = new Error("synthetic-later-refresh-stage-failure");
    await assert.rejects(replaceDerived(schema, { afterReplace: async (client) => {
      assert.equal((await client.query(`SELECT count(*)::int AS n FROM ${q(schema, "analytics_v2_contribution_price_inputs")}`)).rows[0].n, 1);
      throw failure;
    } }), (error) => error === failure);
    assert.deepEqual(await snapshot(schema), before);
  });
});

test("PG: pre-migration planning/execution refuse; post-migration planning is stable and read-only", { skip: SKIP }, async () => {
  await withSchema(async (schema) => {
    await expectCode(plan(schema), "ANALYTICS_V2_REPRICE_SCHEMA_UNAVAILABLE");
    await expectCode(execute(schema, { planSha256: "0".repeat(64) }), "ANALYTICS_V2_REPRICE_SCHEMA_UNAVAILABLE");
    const metadata = await pool.query("SELECT count(*)::int AS n FROM information_schema.tables WHERE table_schema=$1 AND table_name LIKE 'analytics_v2_reprice%'", [schema]);
    assert.equal(metadata.rows[0].n, 0);
  }, { beforeReprice: true });
  await withSchema(async (schema) => {
    await infrastructure(schema);
    await seedDay(schema, { quotaOnly: true });
    const before = await snapshot(schema);
    let readOnly = false;
    const observedPool = { connect: async () => {
      const client = await pool.connect();
      return { release: () => client.release(), query: async (...args) => {
        const result = await client.query(...args);
        if (String(args[0]).startsWith("BEGIN")) {
          readOnly = (await client.query("SHOW transaction_read_only")).rows[0].transaction_read_only === "on";
        }
        for (const row of result.rows ?? []) {
          assert.equal(Object.hasOwn(row, "inputs"), false, "planning never retrieves compressed input bodies");
          assert.equal(Object.hasOwn(row, "daily_values"), false, "planning never retrieves contribution documents");
          assert.equal(Object.hasOwn(row, "payload"), false, "planning never retrieves published payloads");
        }
        return result;
      } };
    } };
    const first = await reprice.planAnalyticsV2Reprice(observedPool, options(schema)), second = await plan(schema);
    assert.equal(readOnly, true);
    assert.deepEqual(first, second);
    assert.match(first.planSha256, /^[0-9a-f]{64}$/u);
    assert.deepEqual(first.counts, { heads: 1, members: 1, inputBytes: 0 });
    assert.deepEqual(first.caps, { heads: false, members: false, inputBytes: false });
    assert.deepEqual(Object.keys(first).sort(), ["caps", "counts", "planSha256", "schema", "status", "target"]);
    assert.deepEqual(await snapshot(schema), before);
  });
});

test("PG: quota-only equivalence preserves heads, proves the public reader and replays without writes", { skip: SKIP }, async () => {
  await withSchema(async (schema) => {
    await infrastructure(schema);
    await seedDay(schema, { quotaOnly: true, owners: [1, 2], excluded: [2] });
    const before = await snapshot(schema, coreTables), original = await headRow(schema), planned = await plan(schema);
    const runId = randomUUID(), receipt = await execute(schema, planned, { runId });
    assert.deepEqual(receipt.counts, { planned: 1, changed: 0, equivalent: 1, unchanged: 0, refused: 0, contributionVersions: 0 });
    assert.deepEqual(await snapshot(schema, coreTables), { ...before,
      analytics_v2_kernels: (await snapshot(schema, ["analytics_v2_kernels"])).analytics_v2_kernels });
    assert.deepEqual(await headRow(schema), original);
    const heads = [{ day: DAY, revision: original.revision, payloadSha256: original.payload_sha256 }];
    const proof = await transaction((client) => readReprice.readAnalyticsV2RepriceEquivalences(client,
      { schema, stamp: target, heads }), { rollback: true });
    assert.deepEqual([...proof], [[DAY, { registrySha256: target.kernel.priceRegistrySha256,
      pricingMethodVersion: kernels.createV11DailyProjectionValues(DAY).pricingMethodVersion }]]);
    const response = await route.createAnalyticsV2CommunityDailyRoute({ pool, schema }).handler(
      new Request(`http://127.0.0.1/api/v1/community/daily?from=${DAY}&to=${DAY}`));
    assert.equal(response.status, 200);
    const served = (await response.json()).days[0];
    assert.equal(served.revision, 4);
    assert.equal(served.payload.apiEquivalentSpend.registrySha256, target.kernel.priceRegistrySha256);
    assert.equal(served.payload.apiEquivalentSpend.knownCostUsd, 0);
    const after = await snapshot(schema);
    assert.deepEqual(await execute(schema, planned, { runId }), { ...receipt, replayed: true });
    assert.deepEqual(await snapshot(schema), after);
    const next = await execute(schema, await plan(schema));
    assert.deepEqual(next.counts, { planned: 1, changed: 0, equivalent: 0, unchanged: 1, refused: 0, contributionVersions: 0 });
    assert.equal((await pool.query(`SELECT count(*)::int AS n FROM ${q(schema, "analytics_v2_price_equivalences")}`)).rows[0].n, 1);
  });
});

test("PG: changed dollars advance one revision, archive the prior head and retain exact versioned inputs", { skip: SKIP }, async () => {
  await withSchema(async (schema) => {
    await infrastructure(schema);
    await seedDay(schema, { changedCost: true });
    const before = await snapshot(schema, ["analytics_v2_journal_cursor", "analytics_v2_preview", "analytics_v2_runs"]);
    const original = await headRow(schema), runId = randomUUID(), planned = await plan(schema);
    const receipt = await execute(schema, planned, { runId });
    assert.deepEqual(receipt.counts, { planned: 1, changed: 1, equivalent: 0, unchanged: 0, refused: 0, contributionVersions: 1 });
    const current = await headRow(schema);
    assert.equal(current.revision, 5);
    assert.equal(current.kernel_id, target.kernel.kernelId);
    assert.notEqual(current.payload.apiEquivalentSpend.knownCostUsd, original.payload.apiEquivalentSpend.knownCostUsd);
    assert.equal(domain.analyticsV2RepriceNonSpend(current.payload), domain.analyticsV2RepriceNonSpend(original.payload));
    const archived = (await pool.query(`SELECT revision,payload,payload_sha256::text,run_id::text,kernel_id FROM
      ${q(schema, "analytics_v2_published_daily_log")} WHERE day=$1`, [DAY])).rows;
    assert.deepEqual(archived, [{ revision: 4, payload: original.payload, payload_sha256: original.payload_sha256,
      run_id: original.run_id, kernel_id: original.kernel_id }]);
    const retained = (await pool.query(`SELECT version,values_sha256::text,inputs_sha256::text,source_inputs_sha256::text,
      inputs,input_events,run_id::text,kernel_id FROM ${q(schema, "analytics_v2_contribution_price_inputs")}`)).rows[0];
    assert.equal(retained.version, 2);
    assert.equal(retained.run_id, runId);
    assert.equal(retained.kernel_id, target.kernel.kernelId);
    const values = (await pool.query(`SELECT daily_values,values_sha256::text FROM
      ${q(schema, "analytics_v2_daily_contributions")} WHERE version=2`)).rows[0];
    assert.equal(retained.values_sha256, values.values_sha256);
    const decoded = await prices.decodeAnalyticsV2PriceInputs({ projectionVersion: prices.ANALYTICS_V2_PRICE_PROJECTION_VERSION,
      codec: prices.ANALYTICS_V2_PRICE_INPUTS_CODEC, sha256: retained.inputs_sha256,
      bytes: retained.inputs, events: retained.input_events });
    prices.assertAnalyticsV2PricesMatchDaily(DAY, decoded.events, values.daily_values);
    assert.equal(decoded.events[0].priced.costNanousd, prices.priceAnalyticsV2Input(decoded.events[0].input).costNanousd);
    assert.deepEqual(await snapshot(schema, Object.keys(before)), before);
    const after = await snapshot(schema);
    assert.deepEqual(await execute(schema, planned, { runId }), { ...receipt, replayed: true });
    assert.deepEqual(await snapshot(schema), after);
    assert.equal((await plan(schema)).counts.heads, 0);
    // Ordinary owner-day replacement cascades its mutable price row, never the saved version's input archive.
    await pool.query(`DELETE FROM ${q(schema, "analytics_v2_owner_day")} WHERE owner_digest=$1 AND day=$2`, [owner(1), DAY]);
    assert.equal((await pool.query(`SELECT count(*)::int AS n FROM ${q(schema, "analytics_v2_owner_day_price")}`)).rows[0].n, 0);
    const replacementRun = randomUUID(), replacementValues = kernels.createV11DailyProjectionValues(DAY);
    replacementValues.counts.quota = 9;
    const replacementInputs = (await prices.encodeAnalyticsV2PriceInputs([])).inputs;
    await transaction(async (client) => {
      await insert(client, schema, "analytics_v2_owner_day", { day: DAY, owner_digest: owner(1),
        daily: JSON.stringify(replacementValues), refusal: null, run_id: replacementRun,
        kernel_id: old.kernel.kernelId, manifest_version: 1 });
      await insert(client, schema, "analytics_v2_owner_day_price", { day: DAY, owner_digest: owner(1), price_basis_id: 1,
        usage_events: 0, unpriced_events: 0, partially_priced_events: 0,
        projection_version: replacementInputs.projectionVersion, codec: replacementInputs.codec,
        inputs: Buffer.from(replacementInputs.data, "base64"), inputs_sha256: replacementInputs.sha256,
        input_events: 0, run_id: replacementRun, kernel_id: old.kernel.kernelId, manifest_version: 1 });
    });
    const replacement = (await pool.query(`SELECT run_id::text,inputs_sha256::text,input_events FROM
      ${q(schema, "analytics_v2_owner_day_price")} WHERE owner_digest=$1 AND day=$2`, [owner(1), DAY])).rows[0];
    assert.deepEqual(replacement, { run_id: replacementRun, inputs_sha256: replacementInputs.sha256, input_events: 0 });
    assert.notEqual(replacement.inputs_sha256, retained.inputs_sha256);
    assert.deepEqual((await pool.query(`SELECT version,values_sha256::text,inputs_sha256::text,source_inputs_sha256::text,
      inputs,input_events,run_id::text,kernel_id FROM ${q(schema, "analytics_v2_contribution_price_inputs")}`)).rows[0], retained);
  });
});

test("PG: a strict association refusal preserves its head while an independent valid day commits", { skip: SKIP }, async () => {
  await withSchema(async (schema) => {
    await infrastructure(schema);
    await seedDay(schema, { changedCost: true, wrongAssociation: true });
    await seedDay(schema, { day: NEXT_DAY, changedCost: true, owners: [2] });
    const original = await headRow(schema), planned = await plan(schema);
    const receipt = await execute(schema, planned);
    assert.equal(receipt.counts.refused, 1);
    assert.equal(receipt.counts.changed, 1);
    assert.equal(receipt.refusals.price_input_association_unproven, 1);
    assert.deepEqual(await headRow(schema), original);
    assert.equal((await headRow(schema, NEXT_DAY)).revision, 5);
    assert.equal((await pool.query(`SELECT count(*)::int AS n FROM ${q(schema, "analytics_v2_contribution_price_inputs")} WHERE day=$1`, [DAY])).rows[0].n, 0);
  });
});

test("PG: changed plans and each planning cap refuse without writes", { skip: SKIP }, async () => {
  await withSchema(async (schema) => {
    await infrastructure(schema);
    await seedDay(schema, { quotaOnly: true, owners: [1, 2] });
    const planned = await plan(schema);
    await pool.query(`INSERT INTO ${q(schema, "community_aggregate_exclusions")}
      (exclusion_id,participant_id,scope,reason_code,state,effective_at,created_at,created_by_digest)
      VALUES('synthetic-plan-change','synthetic-reprice-owner-1','community_weekly','manual_review','active',$1,$1,$2)`,
      [RELEASED, hash("synthetic-admin")]);
    const changed = await snapshot(schema);
    await expectCode(execute(schema, planned), "ANALYTICS_V2_REPRICE_PLAN_CHANGED");
    assert.deepEqual(await snapshot(schema), changed);
    await seedDay(schema, { day: NEXT_DAY, quotaOnly: true, owners: [3] });
    for (const [overrides, cap] of [[{ maxDays: 1 }, "heads"], [{ maxMembers: 1 }, "members"], [{ maxInputBytes: 1 }, "inputBytes"]]) {
      const capped = await plan(schema, overrides), before = await snapshot(schema);
      assert.equal(capped.caps[cap], true);
      await expectCode(execute(schema, capped, { bounds: bounds(overrides) }), "ANALYTICS_V2_REPRICE_LIMIT");
      assert.deepEqual(await snapshot(schema), before);
    }
  });
});

test("PG: a late receipt-write failure rolls back publication, contribution, archive and registration together", { skip: SKIP }, async () => {
  await withSchema(async (schema) => {
    await infrastructure(schema);
    await seedDay(schema, { changedCost: true });
    await pool.query(`CREATE FUNCTION "${schema}".synthetic_receipt_failure() RETURNS trigger LANGUAGE plpgsql AS
      $$ BEGIN RAISE EXCEPTION 'synthetic receipt failure' USING ERRCODE='P1005'; END $$`);
    await pool.query(`CREATE TRIGGER synthetic_receipt_failure BEFORE INSERT ON ${q(schema, "analytics_v2_reprice_runs")}
      FOR EACH ROW EXECUTE FUNCTION "${schema}".synthetic_receipt_failure()`);
    const planned = await plan(schema), before = await snapshot(schema);
    await assert.rejects(execute(schema, planned), (error) => error.code === "ANALYTICS_V2_REPRICE_WRITE_FAILED"
      && error.sourceFailure?.sqlstate === "P1005" && error.sourceFailure?.table === "analytics_v2_reprice_runs");
    assert.deepEqual(await snapshot(schema), before);
  });
});

test("PG: audit/archive rows are append-only and archived inputs allow only exact-owner offline deletion", { skip: SKIP }, async () => {
  await withSchema(async (schema) => {
    await infrastructure(schema);
    await seedDay(schema, { changedCost: true });
    await seedDay(schema, { day: NEXT_DAY, quotaOnly: true, owners: [2] });
    await execute(schema, await plan(schema));
    const before = await snapshot(schema);
    for (const table of auditTables) {
      const column = table === "analytics_v2_contribution_price_inputs" ? "version" : table === "analytics_v2_reprice_runs" ? "manifest_version" : "revision";
      for (const sql of [`UPDATE ${q(schema, table)} SET ${column}=${column}`, `DELETE FROM ${q(schema, table)}`,
        `TRUNCATE ${q(schema, table)} CASCADE`]) {
        await assert.rejects(pool.query(sql), (error) => error.code === "P1005");
      }
    }
    await assert.rejects(transaction(async (client) => {
      await client.query("SELECT set_config('tibotattle.analytics_v2_offline_purge',$1,true)", [owner(2)]);
      await client.query(`DELETE FROM ${q(schema, "analytics_v2_contribution_price_inputs")} WHERE owner_digest=$1`, [owner(1)]);
    }), (error) => error.code === "P1005");
    await transaction(async (client) => {
      await client.query("SELECT set_config('tibotattle.analytics_v2_offline_purge',$1,true)", [owner(1)]);
      const result = await client.query(`DELETE FROM ${q(schema, "analytics_v2_contribution_price_inputs")} WHERE owner_digest=$1`, [owner(1)]);
      assert.equal(result.rowCount, 1);
    }, { rollback: true });
    await transaction(async (client) => {
      await client.query("SELECT set_config('tibotattle.analytics_v2_offline_purge',$1,true)", [owner(1)]);
      const contributions = await client.query(`DELETE FROM ${q(schema, "analytics_v2_daily_contributions")}
        WHERE owner_digest=$1`, [owner(1)]);
      assert.equal(contributions.rowCount, 2);
      const members = await client.query(`DELETE FROM ${q(schema, "analytics_v2_daily_owner_sets")}
        WHERE owner_digest=$1`, [owner(1)]);
      assert.equal(members.rowCount, 1);
      assert.equal((await client.query(`SELECT count(*)::int AS n FROM
        ${q(schema, "analytics_v2_contribution_price_inputs")} WHERE owner_digest=$1`, [owner(1)])).rows[0].n, 0,
      "exact-owner contribution deletion cascades to its immutable input archive");
      assert.equal((await client.query(`SELECT count(*)::int AS n FROM
        ${q(schema, "analytics_v2_daily_contributions")} WHERE owner_digest=$1`, [owner(2)])).rows[0].n, 1);
      assert.equal((await client.query(`SELECT count(*)::int AS n FROM
        ${q(schema, "analytics_v2_published_daily")}`)).rows[0].n, 2);
      await client.query("SET CONSTRAINTS ALL IMMEDIATE");
    }, { rollback: true });
    assert.deepEqual(await snapshot(schema), before);
  });
});

test("PG: a completed newer reprice prevents an ordinary writer from registering an older kernel", { skip: SKIP }, async () => {
  await withSchema(async (schema) => {
    await infrastructure(schema);
    await seedDay(schema, { quotaOnly: true });
    await execute(schema, await plan(schema));
    const before = await snapshot(schema);
    const previous = store.analyticsV2BaselineRunStamp(store.analyticsV2KernelRegistry().at(-2));
    await expectCode(transaction((client) => runStore.registerAnalyticsV2RunKernel(client, `"${schema}"`, previous, NOW)),
      "ANALYTICS_V2_KERNEL_REGRESSION");
    assert.deepEqual(await snapshot(schema), before);
  });
});

test("PG: an unattributed pre-0069 head retains its NULL kernel in the archive after a forward publication", { skip: SKIP }, async () => {
  await withSchema(async (schema) => {
    const values = kernels.createV11DailyProjectionValues(DAY);
    values.counts.quota = 1;
    const payload = kernels.buildCommunityDailyPayload({ day: DAY, revision: 4, releasedAt: RELEASED,
      ...kernels.publicInputs([values], [1]) });
    const runId = randomUUID(), digest = await store.analyticsV2DailyContentSha256(payload);
    await insert(pool, schema, "analytics_v2_published_daily", { day: DAY, revision: 4, released_at: RELEASED,
      payload: JSON.stringify(payload), payload_sha256: digest, run_id: runId });
    await applyStockAndStagedMigrations({ role: "primary", schema, pool, stagedFiles: [] });
    await applyPostgresMigrations({ role: "primary", series: "catalog", schema, pool });
    assert.equal((await headRow(schema)).kernel_id, null);
    await transaction(async (client) => {
      await runStore.registerAnalyticsV2RunKernel(client, `"${schema}"`, target, NOW);
      const changed = { ...payload, totals: { ...payload.totals, quotaObservations: 2 } };
      await (await vite.ssrLoadModule("/src/analytics-v2/store-publication.ts")).writeAnalyticsV2PublishedDaily(
        client, `"${schema}"`, { revisionSeed: 0, dailyCandidates: [{ day: DAY, payload: changed,
          payloadSha256: await store.analyticsV2DailyContentSha256(changed), members: [], bootstrap: null }] },
        randomUUID(), NOW, target);
    });
    const archived = (await pool.query(`SELECT revision,kernel_id,manifest_version,payload_sha256::text,payload
      FROM ${q(schema, "analytics_v2_published_daily_log")} WHERE day=$1`, [DAY])).rows;
    assert.deepEqual(archived, [{ revision: 4, kernel_id: null, manifest_version: 1,
      payload_sha256: digest, payload }]);
    assert.equal((await headRow(schema)).kernel_id, target.kernel.kernelId);
    const newPayload = { ...payload, day: NEXT_DAY, aggregateId: `community-daily:${NEXT_DAY}:r4` };
    await assert.rejects(insert(pool, schema, "analytics_v2_published_daily", { day: NEXT_DAY, revision: 4,
      released_at: RELEASED, payload: JSON.stringify(newPayload), payload_sha256: await store.analyticsV2DailyContentSha256(newPayload),
      run_id: randomUUID(), kernel_id: null, manifest_version: 1 }),
    (error) => error.code === "23514" && error.constraint === "analytics_v2_published_daily_kernel_stamped");
  }, { beforeVersion: 69 });
});

test("PG: the runtime grant policy alone plans, executes and replays (the reprice Job's least-privilege role)", { skip: SKIP }, async () => {
  // The production reprice Job connects as the runtime IAM database user, the
  // refresh Job's role, whose only schema privileges are the one runtime
  // policy (USAGE, table DML, sequence use, EXECUTE on the runtime functions).
  // No migrator, owner or superuser privilege is needed to plan or execute.
  const runtimeRole = `k_reprice_runtime_${randomBytes(5).toString("hex")}`;
  await pool.query(`CREATE ROLE "${runtimeRole}" NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT`);
  try {
    await withSchema(async (schema) => {
      await infrastructure(schema);
      await seedDay(schema, { changedCost: true });
      await seedDay(schema, { day: NEXT_DAY, quotaOnly: true, owners: [2] });
      await grantAndVerifyRuntimePrivileges(pool, { role: "primary", schema, runtimeRole, codePrefix: "" });
      const roles = [];
      const runtimePool = { connect: async () => {
        const client = await pool.connect();
        await client.query(`SET ROLE "${runtimeRole}"`);
        roles.push((await client.query("SELECT current_user AS role")).rows[0].role);
        return { query: (...args) => client.query(...args), release: async () => {
          try { await client.query("RESET ROLE"); client.release(); } catch (error) { client.release(true); throw error; }
        } };
      } };
      const denied = await pool.connect();
      try {
        await denied.query(`SET ROLE "${runtimeRole}"`);
        await assert.rejects(denied.query(`CREATE TABLE ${q(schema, "synthetic_runtime_create")} (id int)`),
          (error) => error.code === "42501", "the runtime role cannot create in the schema");
      } finally { await denied.query("RESET ROLE"); denied.release(); }
      const planned = await reprice.planAnalyticsV2Reprice(runtimePool, options(schema));
      assert.deepEqual(planned.counts, { heads: 2, members: 2, inputBytes: planned.counts.inputBytes });
      const runId = randomUUID();
      const receipt = await reprice.executeAnalyticsV2Reprice(runtimePool, { ...options(schema), runId,
        expectedPlanSha256: planned.planSha256, nowMs: Date.parse(NOW) });
      assert.deepEqual(receipt.counts, { planned: 2, changed: 1, equivalent: 1, unchanged: 0, refused: 0, contributionVersions: 1 });
      assert.equal((await headRow(schema)).revision, 5);
      const replay = await reprice.executeAnalyticsV2Reprice(runtimePool, { ...options(schema), runId,
        expectedPlanSha256: planned.planSha256, nowMs: Date.parse(NOW) });
      assert.deepEqual(replay, { ...receipt, replayed: true });
      assert.ok(roles.length >= 3);
      assert.deepEqual([...new Set(roles)], [runtimeRole]);
    });
  } finally {
    await pool.query(`DROP OWNED BY "${runtimeRole}"`);
    await pool.query(`DROP ROLE "${runtimeRole}"`);
  }
});

test("PG: independent completed proofs survive the writer's cross-day event cap in public reads", { skip: SKIP }, async () => {
  await withSchema(async (schema) => {
    await infrastructure(schema);
    const days = [DAY, NEXT_DAY, "2026-09-22"];
    const limits = domain.ANALYTICS_V2_REPRICE_LIMITS;
    const eventCount = Math.floor(limits.events / days.length) + 1;
    const maximums = { maxDays: limits.days, maxMembers: limits.members, maxInputBytes: limits.inputBytes };
    for (const day of days) {
      await seedDay(schema, { day, eventCount, stalePublicSpend: true });
      const single = { ...maximums, fromDay: day, throughDay: day };
      const singlePlan = await plan(schema, single);
      assert.deepEqual(singlePlan.caps, { heads: false, members: false, inputBytes: false });
      const receipt = await execute(schema, singlePlan, { bounds: bounds(single) });
      assert.deepEqual(receipt.counts, { planned: 1, changed: 0, equivalent: 1, unchanged: 0,
        refused: 0, contributionVersions: 0 });
    }

    const wide = { ...maximums, fromDay: days[0], throughDay: days.at(-1) };
    const widePlan = await plan(schema, wide);
    assert.deepEqual(widePlan.caps, { heads: false, members: false, inputBytes: true });
    const size = await pool.query(`SELECT sum(input_events)::int AS events, sum(octet_length(inputs))::int AS bytes
      FROM ${q(schema, "analytics_v2_owner_day_price")}`);
    assert.equal(size.rows[0].events, eventCount * days.length);
    assert.ok(size.rows[0].bytes < limits.inputBytes, "the compressed inputs do not reach the byte cap");
    const values = await pool.query(`SELECT sum(octet_length(daily_values::text))::int AS bytes
      FROM ${q(schema, "analytics_v2_daily_contributions")}`);
    assert.ok(values.rows[0].bytes < limits.inputBytes, "the saved values do not reach the byte cap");
    await expectCode(execute(schema, widePlan, { bounds: bounds(wide) }), "ANALYTICS_V2_REPRICE_LIMIT");

    const read = async (from, to, readPool = pool) => {
      const response = await route.createAnalyticsV2CommunityDailyRoute({ pool: readPool, schema }).handler(
        new Request(`http://127.0.0.1/api/v1/community/daily?from=${from}&to=${to}`));
      assert.equal(response.status, 200);
      return (await response.json()).days;
    };
    const narrow = (await Promise.all(days.map((day) => read(day, day)))).flat();
    assert.equal(narrow.length, days.length);
    for (const { payload } of narrow) {
      assert.equal(payload.apiEquivalentSpend.registrySha256, target.kernel.priceRegistrySha256);
    }
    const withoutSpend = ({ payload, ...row }) => {
      const { apiEquivalentSpend: _spend, ...nonSpend } = payload;
      return { ...row, payload: nonSpend };
    };
    const combined = await read(days[0], days.at(-1));
    assert.deepEqual(combined.map(withoutSpend), narrow.map(withoutSpend), "revisions and non-spend payloads agree");
    assert.deepEqual(combined, narrow, "a wider query must retain the exact same individually proved spend");

    // Every day carries a stale published head. Only the last three have
    // completed proofs. Trace the normal PostgreSQL route at its range limit.
    const lastDay = days.at(-1);
    const firstDay = new Date(dayMs(lastDay) - 365 * 86_400_000).toISOString().slice(0, 10);
    const storedHead = await headRow(schema);
    await transaction(async (client) => {
      for (let epoch = dayMs(firstDay); epoch < dayMs(days[0]); epoch += 86_400_000) {
        const day = new Date(epoch).toISOString().slice(0, 10);
        const payload = { ...storedHead.payload, day, aggregateId: `community-daily:${day}:r${storedHead.revision}` };
        await insert(client, schema, "analytics_v2_published_daily", { day, revision: storedHead.revision,
          released_at: payload.releasedAt, payload: JSON.stringify(payload),
          payload_sha256: await store.analyticsV2DailyContentSha256(payload),
          run_id: storedHead.run_id, kernel_id: storedHead.kernel_id, manifest_version: 1 });
      }
    });
    const queries = [];
    const tracedPool = { connect: async () => {
      const client = await pool.connect();
      return { release: () => client.release(), query: async (sql, params) => {
        const result = await client.query(sql, params);
        queries.push({ sql, params, rows: result.rowCount });
        // Preserve compatibility with adapters that return SQL integer
        // revisions as decimal strings in both related statements.
        if (/^SELECT (?:e\.)?day::text,(?:e\.)?revision,/u.test(sql)) {
          result.rows = result.rows.map((row) => ({ ...row, revision: String(row.revision) }));
        }
        return result;
      } };
    } };
    const year = await read(firstDay, lastDay, tracedPool);
    assert.equal(year.length, 366);
    assert.deepEqual(year.slice(-days.length), narrow);
    assert.ok(year.slice(0, -days.length).every(({ payload }) => !("apiEquivalentSpend" in payload)));
    const proofReads = queries.filter(({ sql }) => sql.includes(`FROM ${q(schema, "analytics_v2_price_equivalences")} e`));
    const currentProofReads = proofReads.filter(({ params }) => params[1] === BUNDLED.kernelId);
    assert.equal(currentProofReads.length, 12);
    assert.equal(currentProofReads.reduce((total, { params }) => total + params[0].length, 0), 366);
    const retainedProofReads = proofReads.filter(({ params }) => params[1] !== BUNDLED.kernelId);
    assert.ok(retainedProofReads.every(({ params }) => params[1] === 28));
    assert.equal(retainedProofReads.reduce((total, { params }) => total + params[0].length, 0), 366 - days.length);
    for (const { sql, params, rows } of proofReads) {
      assert.match(sql, /LIMIT 1001$/u);
      assert.ok(params[0].length <= limits.days && rows <= 1001);
    }
    const memberReads = queries.filter(({ sql }) => sql.includes("AS input_bytes"));
    assert.equal(memberReads.length, 1, "only a batch with completed proofs reads source metadata");
    assert.deepEqual(memberReads[0].params, [days, limits.members + 1]);
    assert.equal(memberReads[0].rows, days.length);
    assert.ok(queries.every(({ sql }) => !/SELECT daily_values,version|\bAS inputs\b/u.test(sql)),
      "the public reader fetches neither private values documents nor compressed input bodies");

    const single = { ...maximums, fromDay: days[0], throughDay: days[0] };
    const prior = await readReprice.readAnalyticsV2RepriceMetadata(pool, { schema, stamp: target, bounds: bounds(single) });
    // A corrupt over-cap replacement retains the original declared digest.
    // Length checks must refuse it even though every proof binding still agrees.
    const priceTable = q(schema, "analytics_v2_owner_day_price");
    await pool.query(`WITH prior AS (DELETE FROM ${priceTable} WHERE day=$1 RETURNING *)
      INSERT INTO ${priceTable} (day,owner_digest,price_basis_id,usage_events,unpriced_events,partially_priced_events,
        projection_version,codec,inputs,inputs_sha256,input_events,run_id,kernel_id,manifest_version)
      SELECT day,owner_digest,price_basis_id,usage_events,unpriced_events,partially_priced_events,
        projection_version,codec,inputs || decode(repeat('00',$2),'hex'),inputs_sha256,input_events,run_id,kernel_id,manifest_version
      FROM prior`, [days[0], limits.inputBytes]);
    const overCap = await readReprice.readAnalyticsV2RepriceMetadata(pool, { schema, stamp: target, bounds: bounds(single) });
    assert.equal(overCap.sourceSha256.get(days[0]), prior.sourceSha256.get(days[0]));
    assert.equal(overCap.exclusionsSha256, prior.exclusionsSha256);
    assert.equal(overCap.caps.inputBytes, true);
    const measured = await read(days[0], lastDay);
    assert.deepEqual(measured.map(withoutSpend), narrow.map(withoutSpend));
    assert.equal("apiEquivalentSpend" in measured[0].payload, false);
    assert.deepEqual(measured.slice(1), narrow.slice(1), "one over-cap day cannot displace a sibling's proof");
    assert.equal("apiEquivalentSpend" in (await read(days[0], days[0]))[0].payload, false);

    // An additive version changes the source digest even with identical values.
    await pool.query(`INSERT INTO ${q(schema, "analytics_v2_daily_contributions")}
      (day,owner_digest,version,daily_values,values_schema,values_sha256,stable_values_sha256,
       devices,price_kernel_id,first_revision,run_id,kernel_id,manifest_version)
      SELECT day,owner_digest,version+1,daily_values,values_schema,values_sha256,stable_values_sha256,
        devices,price_kernel_id,first_revision+1,run_id,kernel_id,manifest_version
      FROM ${q(schema, "analytics_v2_daily_contributions")} WHERE day=$1`, [days[1]]);
    const drifted = await read(days[0], lastDay);
    assert.deepEqual(drifted.map(withoutSpend), narrow.map(withoutSpend));
    assert.equal("apiEquivalentSpend" in drifted[1].payload, false);
    assert.deepEqual(drifted[2], narrow[2]);
  });
});

test("PG: an Astra 6.3 kernel serves completed kernel 28 spend without changing its price identity", { skip: SKIP }, async () => {
  await withSchema(async (schema) => {
    const noneDay = "2026-09-22";
    const nativeDay = DAY;
    const provedDay = NEXT_DAY;
    const kernel28 = store.analyticsV2KernelRegistry()[27];
    const retained = store.analyticsV2BaselineRunStamp(kernel28);
    const retainedMethod = "server-api-price-equivalent-v0.6";
    assert.equal(kernel28.kernelId, 28);
    assert.ok(BUNDLED.kernelId > 28);
    assert.notEqual(kernel28.priceRegistrySha256, BUNDLED.priceRegistrySha256);
    await infrastructure(schema);
    for (const day of [nativeDay, provedDay, noneDay]) {
      await seedDay(schema, { day, stalePublicSpend: true });
    }

    const persisted = await headRow(schema, nativeDay);
    const nativeSpend = { ...persisted.payload.apiEquivalentSpend, pricingMethodVersion: retainedMethod,
      registrySha256: kernel28.priceRegistrySha256 };
    const revision = persisted.revision + 1;
    const releasedAt = "2026-09-23T03:00:00.000Z";
    const nativePayload = { ...persisted.payload, revision, aggregateId: `community-daily:${nativeDay}:r${revision}`,
      releasedAt, apiEquivalentSpend: nativeSpend };
    const currentMetadata = await readReprice.readAnalyticsV2RepriceMetadata(pool, { schema, stamp: target,
      bounds: bounds({ fromDay: provedDay, throughDay: provedDay }) });
    const proofHead = currentMetadata.headRows[0];
    const proofPlan = currentMetadata.planSha256;
    await transaction(async (client) => {
      await runStore.registerAnalyticsV2RunKernel(client, `"${schema}"`, retained, RELEASED);
      const runId = randomUUID();
      await client.query(`INSERT INTO ${q(schema, "analytics_v2_runs")}
        SELECT $1,started_at,finished_at,mode,state,owners,owner_days,refusals,publication,timings,28,manifest_version,
          compatibility_sha256,exclusions_sha256 FROM ${q(schema, "analytics_v2_runs")} WHERE kernel_id=10`, [runId]);
      await client.query(`UPDATE ${q(schema, "analytics_v2_published_daily")}
        SET payload=$2,payload_sha256=$3,kernel_id=28,run_id=$4,revision=$5,released_at=$6 WHERE day=$1`,
      [nativeDay, JSON.stringify(nativePayload), await store.analyticsV2DailyContentSha256(nativePayload), runId, revision, releasedAt]);
      const proofId = randomUUID();
      await insert(client, schema, "analytics_v2_reprice_runs", {
        run_id: proofId, plan_sha256: proofPlan, kernel_id: 28, manifest_version: 1,
        registry_sha256: kernel28.priceRegistrySha256, pricing_method_version: retainedMethod,
        bounds: JSON.stringify(bounds()), finished_at: RELEASED,
        receipt: JSON.stringify({
          schema: "analytics-v2-reprice-execution-v1", status: "complete", replayed: false, planSha256: proofPlan,
          counts: { planned: 1, changed: 0, equivalent: 1, unchanged: 0, refused: 0, contributionVersions: 0 },
          refusals: { contribution_invalid: 0, member_link_unavailable: 0, owner_set_unavailable: 0,
            price_input_association_unproven: 0, price_inputs_corrupt: 0, price_inputs_unavailable: 0,
            reprice_membership_or_evidence_drift: 0 },
        }),
      });
      await insert(client, schema, "analytics_v2_price_equivalences", {
        day: provedDay, revision: proofHead.revision, payload_sha256: proofHead.payload_sha256,
        source_sha256: currentMetadata.sourceSha256.get(provedDay), exclusions_sha256: currentMetadata.exclusionsSha256,
        kernel_id: 28, manifest_version: 1, registry_sha256: kernel28.priceRegistrySha256,
        pricing_method_version: retainedMethod, run_id: proofId,
      });
    });

    const read = async () => {
      const response = await route.createAnalyticsV2CommunityDailyRoute({ pool, schema }).handler(
        new Request(`http://127.0.0.1/api/v1/community/daily?from=${nativeDay}&to=${noneDay}`));
      assert.equal(response.status, 200);
      return (await response.json()).days;
    };
    const before = await snapshot(schema);
    const known = await read();
    assert.deepEqual(known.map(({ day }) => day), [nativeDay, provedDay, noneDay]);
    assert.deepEqual(known[0].payload.apiEquivalentSpend, nativeSpend);
    assert.deepEqual(known[1].payload.apiEquivalentSpend, {
      ...(await headRow(schema, provedDay)).payload.apiEquivalentSpend,
      registrySha256: kernel28.priceRegistrySha256, pricingMethodVersion: retainedMethod,
    });
    assert.equal(known[2].payload.apiEquivalentSpend, undefined);
    assert.deepEqual(await snapshot(schema), before, "serving proofs must leave stored publications and inputs intact");

    await insert(pool, schema, "community_aggregate_exclusions", {
      exclusion_id: "synthetic-retained-spend-exclusion", participant_id: "synthetic-reprice-owner-1",
      scope: "community_weekly", reason_code: "manual_review", state: "active",
      effective_at: "2026-01-01T00:00:00.000Z", created_at: RELEASED, created_by_digest: hash("synthetic-admin"),
    });
    assert.ok((await read()).every(({ payload }) => payload.apiEquivalentSpend === undefined));
  });
});

test("PG: equal public payloads retain changed owner inputs in a new revision and block unproven members", { skip: SKIP }, async () => {
  await withSchema(async schema => {
    await infrastructure(schema);
    await seedDay(schema);
    const replayMembers = await vite.ssrLoadModule("/src/analytics-v2/catalog-replay-members.ts");
    const publication = await vite.ssrLoadModule("/src/analytics-v2/store-publication.ts");
    const ownerStore = await vite.ssrLoadModule("/src/analytics-v2/store-owner-sets.ts");
    const head = await headRow(schema);
    const contribution = (await pool.query(`SELECT * FROM ${q(schema,"analytics_v2_daily_contributions")} WHERE day=$1`,[DAY])).rows[0];
    const day = (await pool.query(`SELECT * FROM ${q(schema,"analytics_v2_owner_day")} WHERE day=$1`,[DAY])).rows[0];
    const price = (await pool.query(`SELECT * FROM ${q(schema,"analytics_v2_owner_day_price")} WHERE day=$1`,[DAY])).rows[0];
    const decoded = await prices.decodeAnalyticsV2PriceInputs({ projectionVersion: price.projection_version,
      codec: price.codec, sha256: price.inputs_sha256, events: price.input_events, bytes: price.inputs });
    const updated = await prices.encodeAnalyticsV2PriceInputs(decoded.events.map(event => ({
      ...event, input: { ...event.input, eventTimeMs: event.input.eventTimeMs + 1 },
    })));
    assert.notEqual(updated.inputs.sha256, price.inputs_sha256);
    const member = { ownerDigest: owner(1), origin: "computed", values: contribution.daily_values,
      devices: contribution.devices, savedVersion: null };
    const candidate = { day: DAY, payload: head.payload, payloadSha256: head.payload_sha256, members: [member], bootstrap: null };
    const input = { schema, days: [DAY], candidates: [candidate], evidenceOwners: new Map([[DAY,[owner(1)]]]) };
    const same = await replayMembers.readAnalyticsV2CatalogReplayMemberChanges(pool,
      { ...input, prices: [{ day: DAY, ownerDigest: owner(1), inputs: { sha256: price.inputs_sha256 } }] });
    assert.equal(same.changedOwners.size,0);
    const stampOnlyValues = { ...contribution.daily_values, registrySha256: hash("synthetic-new-registry") };
    const stampOnly = await replayMembers.readAnalyticsV2CatalogReplayMemberChanges(pool, { ...input,
      candidates: [{ ...candidate, members: [{ ...member,values: stampOnlyValues }] }],
      prices: [{ day: DAY,ownerDigest: owner(1),inputs: { sha256: price.inputs_sha256 } }] });
    assert.equal(stampOnly.changedOwners.size,0,"a price-identity stamp alone does not force a revision");
    const blocked = await replayMembers.readAnalyticsV2CatalogReplayMemberChanges(pool, { ...input, prices: [],
      candidates: [{ ...candidate, members: [{ ...member, origin: "saved", values: null, devices: null, savedVersion: 1 }] }] });
    assert.deepEqual([...blocked.blockedDays],[DAY]);
    const uncovered = await replayMembers.readAnalyticsV2CatalogReplayMemberChanges(pool, { ...input,
      evidenceOwners: new Map([[DAY,[owner(1),owner(2)]]]), prices: [{ day: DAY,ownerDigest: owner(1),inputs: price }] });
    assert.deepEqual([...uncovered.blockedDays],[DAY]);
    const absent = await replayMembers.readAnalyticsV2CatalogReplayMemberChanges(pool,
      { ...input, candidates: [],prices: [] });
    assert.deepEqual([...absent.blockedDays],[DAY]);
    const missing = await replayMembers.readAnalyticsV2CatalogReplayMemberChanges(pool, { ...input, prices: [] });
    assert.deepEqual([...missing.blockedDays],[DAY]);
    await transaction(async client => {
      const changes = await replayMembers.readAnalyticsV2CatalogReplayMemberChanges(client,
        { ...input, prices: [{ day: DAY, ownerDigest: owner(1), inputs: updated.inputs }] });
      assert.deepEqual([...changes.changedOwners.get(DAY)],[owner(1)]);
      const runId = randomUUID();
      await ownerStore.preserveAnalyticsV2ContributionPriceInputs(client,schema,[owner(1)],DAY);
      await client.query(`DELETE FROM ${q(schema,"analytics_v2_owner_day")} WHERE day=$1`,[DAY]);
      await insert(client,schema,"analytics_v2_owner_day",{ ...day, run_id: runId });
      await insert(client,schema,"analytics_v2_owner_day_price",{ ...price, run_id: runId,
        inputs: Buffer.from(updated.inputs.data,"base64"), inputs_sha256: updated.inputs.sha256 });
      const published = await publication.writeAnalyticsV2PublishedDaily(client,schema,
        { dailyCandidates: [candidate],revisionSeed: 0 },runId,NOW,old,{ changedOwners: changes.changedOwners });
      assert.deepEqual(published.published,[DAY]);
      const saved = await ownerStore.writeAnalyticsV2OwnerSets(client,schema,[candidate],published,
        { contributionRetainedEvidenceAbsent: 0,savedMembersFolded: 0,memberContributionUnavailableDays: [],
          memberLinkUnavailableDays: [] },runId,old,changes.changedOwners);
      assert.equal(saved.contributionVersions,1);
      await insert(client,schema,"analytics_v2_runs",{ run_id: runId, started_at: NOW,finished_at: NOW,mode: "full",
        state: "complete",owners: 1,owner_days: 1,refusals: "[]",
        publication: JSON.stringify({ published: [DAY],unchanged: [],blocked: [] }), timings: "{}",
        kernel_id: old.kernel.kernelId,manifest_version: 1,compatibility_sha256: hash("synthetic-compatibility"),
        exclusions_sha256: NO_ANALYTICS_V2_EXCLUSIONS_SHA256 });
    });
    const current = await headRow(schema);
    assert.equal(current.revision,head.revision+1);
    assert.equal(current.payload_sha256,head.payload_sha256);
    const archives = (await pool.query(`SELECT version,inputs_sha256::text FROM ${q(schema,"analytics_v2_contribution_price_inputs")}
      WHERE day=$1 ORDER BY version`,[DAY])).rows;
    assert.deepEqual(archives,[{ version: 1,inputs_sha256: price.inputs_sha256 },{ version: 2,inputs_sha256: updated.inputs.sha256 }]);
  });
});

test("PG: saved-input repricing refuses a pending catalog source replay", { skip: SKIP }, async () => {
  await withSchema(async schema => {
    await infrastructure(schema);
    await seedDay(schema);
    const payload = await readFile(resolve(ROOT,"../../config/catalog/published/manifest-0003.payload.json"),"utf8");
    const manifest = JSON.parse(payload);
    const digest = createHash("sha256").update(payload).digest("hex");
    const envelope = JSON.stringify({ format: "catalog-envelope-v1",keyId: "test-key",
      payload: Buffer.from(payload).toString("base64url"),signature: "synthetic" });
    await pool.query(`INSERT INTO ${q(schema,"catalog_manifests")}
      (version,previous_version,previous_digest,digest,key_id,envelope_text,published_at,activate_at)
      VALUES (3,2,$1,$2,'test-key',$3,$4,$5)`,
      [manifest.previousDigest,digest,envelope,manifest.publishedAt,manifest.activateAt]);
    const event = (await pool.query(`INSERT INTO ${q(schema,"catalog_pin_events")}(mode,version,reason)
      VALUES ('pinned',3,'advance') RETURNING event_no::text`)).rows[0].event_no;
    await pool.query(`INSERT INTO ${q(schema,"catalog_recompute_days")} VALUES ($1,$2::date)`,[event,DAY]);
    await expectCode(plan(schema),"ANALYTICS_V2_REPRICE_PLAN_CHANGED");
  });
});

test("PG: signed catalog forward kernel skips an unused identity and rejects both older writers", { skip: SKIP }, async () => {
  // Binding is process-wide and cannot be reset. Run this case in its own
  // process so the remaining tests can use the compiled catalog.
  if (process.env.TIBOTATTLE_TEST_FORWARD_KERNEL_CHILD !== "1") {
    const { stdout } = await promisify(execFile)(process.execPath, ["--test", "--test-reporter=tap", "--test-concurrency=1",
      "--test-name-pattern=PG: signed catalog forward kernel", fileURLToPath(import.meta.url)], {
      env: { ...process.env, NODE_TEST_CONTEXT: undefined, TIBOTATTLE_TEST_FORWARD_KERNEL_CHILD: "1" }, maxBuffer: 1024 * 1024,
    });
    assert.match(stdout, /# pass 1/u);
    assert.match(stdout, /# skipped 0/u);
    return;
  }
  await withSchema(async (schema) => {
    const registry = store.analyticsV2KernelRegistry();
    const previous = store.analyticsV2BaselineRunStamp(registry[36]);
    const current = store.analyticsV2RunStamp(registry.at(-1), { manifestVersion: 3 });
    assert.equal(previous.kernel.kernelId, 37);
    assert.ok(current.kernel.kernelId >= 39);
    const key = catalogTestKey("catalog-test-forward-kernel-transition");
    const catalogStore = await vite.ssrLoadModule("/src/postgres-catalog-store.ts");
    const catalogReader = await vite.ssrLoadModule("/src/catalog-store-read.ts");
    const bindingRequest = await vite.ssrLoadModule("/src/analytics-v2/catalog-binding-request.ts");
    const binder = await vite.ssrLoadModule("/src/analytics-v2/catalog-binding.ts");
    for (const version of [1, 2, 3]) {
      const payload = await readFile(resolve(ROOT, `../../config/catalog/published/manifest-000${version}.payload.json`), "utf8");
      const loaded = await catalogStore.loadCatalogManifest({ pool, schema,
        envelopeText: signedEnvelope(JSON.parse(payload), key), trustedKeys: [key.trust] });
      assert.equal(loaded.status, "loaded");
    }
    const client = await pool.connect();
    const nowMs = Date.parse("2026-12-22T12:00:00.000Z");
    try {
      await catalogStore.setCatalogPin({ client, schema, mode: "pinned", version: 3, reason: "staging" });
      const selection = await catalogReader.readCatalogSelection({ client, schema, trustedKeys: [key.trust], nowMs });
      assert.equal(selection.manifestVersion, 3);
      await binder.bindAnalyticsV2Catalog(await bindingRequest.prepareAnalyticsV2CatalogBinding(selection, { process: "refresh" }));
      binder.analyticsV2CatalogPriceRegistryExports();
      binder.analyticsV2CatalogModelCatalogExports();
      const catalogGuard = bindingRequest.analyticsV2CatalogGuardForSelection(selection, { stampFacts: binder.analyticsV2CatalogStampFacts });
      assert.equal(catalogGuard.manifestDigest, selection.manifestDigest);
      await transaction(async (tx) => {
        await runStore.registerAnalyticsV2RunKernel(tx, `"${schema}"`, previous, RELEASED);
        await insert(tx, schema, "analytics_v2_runs", { run_id: randomUUID(), started_at: RELEASED, finished_at: RELEASED,
          mode: "full", state: "complete", owners: 0, owner_days: 0, refusals: "[]",
          publication: JSON.stringify({ published: [], unchanged: [], blocked: [] }), timings: "{}",
          kernel_id: 37, manifest_version: 1, compatibility_sha256: hash("synthetic-compatibility"),
          exclusions_sha256: NO_ANALYTICS_V2_EXCLUSIONS_SHA256 });
      });
      const outputs = { contractVersion: (await vite.ssrLoadModule("/src/analytics-v2/contract.ts")).ANALYTICS_V2_CONTRACT_VERSION,
        mode: "full", nowMs, today: "2026-12-22", revisionSeed: 0, owners: [], ownerDays: [], ownerDayPrices: [],
        cacheBands: [], ownerFits: [], ownerModelDates: [], dailyCandidates: [], blockedDays: [],
        ownerSets: { contributionRetainedEvidenceAbsent: 0, savedMembersFolded: 0,
          memberContributionUnavailableDays: [], memberLinkUnavailableDays: [] },
        preview: null, refusals: [], journal: { lastSequence: null }, timings: {} };
      const write = (stamp, guard) => store.writeRunOutputs(client, outputs, { schema, runId: randomUUID(),
        startedAtMs: nowMs, expectedCursor: null, horizon: { ownerDayFromDay: "2026-01-01", cacheBandsFromDay: "2026-01-01" },
        stamp, catalogGuard: guard, exclusionsSha256: NO_ANALYTICS_V2_EXCLUSIONS_SHA256 });
      const receipt = await write(current, catalogGuard);
      assert.equal(receipt.state, "complete");
      assert.deepEqual((await pool.query(`SELECT kernel_id,manifest_version FROM ${q(schema, "analytics_v2_runs")} ORDER BY kernel_id`)).rows,
        [{ kernel_id: 37, manifest_version: 1 }, { kernel_id: current.kernel.kernelId, manifest_version: 3 }]);
      const before = await snapshot(schema);
      await expectCode(write(previous, undefined), "ANALYTICS_V2_KERNEL_REGRESSION");
      const previousPlan = await reprice.planAnalyticsV2Reprice(pool, { ...options(schema), stamp: previous });
      let checkedNewest;
      const observedPool = { connect: async () => {
        const tx = await pool.connect();
        return { release: () => tx.release(), query: async (...args) => {
          const result = await tx.query(...args);
          if (String(args[0]).includes("completed_kernel_runs")) checkedNewest = result.rows[0]?.newest;
          return result;
        } };
      } };
      // The reprice boundary translates the shared regression error into WRITE_FAILED.
      await expectCode(reprice.executeAnalyticsV2Reprice(observedPool, { ...options(schema), stamp: previous,
        runId: randomUUID(), expectedPlanSha256: previousPlan.planSha256, nowMs }), "ANALYTICS_V2_REPRICE_WRITE_FAILED");
      assert.equal(checkedNewest, current.kernel.kernelId);
      assert.deepEqual(await snapshot(schema), before);
    } finally { client.release(); }
  });
});


test("PG: signed catalog public registry continuity across forward kernels", { skip: SKIP }, async () => {
  // Binding is process-wide. Isolate it from the other repricing tests.
  if (!CONTINUITY_CHILD) {
    const { stdout } = await promisify(execFile)(process.execPath, ["--test", "--test-reporter=tap", "--test-concurrency=1",
      "--test-name-pattern=PG: signed catalog public registry continuity", fileURLToPath(import.meta.url)], {
      env: { ...process.env, NODE_TEST_CONTEXT: undefined, TIBOTATTLE_TEST_REGISTRY_CONTINUITY_CHILD: "1" },
      maxBuffer: 1024 * 1024,
    });
    assert.match(stdout, /# pass 1/u);
    assert.match(stdout, /# skipped 0/u);
    return;
  }
  await withSchema(async (schema) => {
    const registry = store.analyticsV2KernelRegistry();
    const previous = store.analyticsV2RunStamp(registry[36], { manifestVersion: 3 });
    const current = store.analyticsV2RunStamp(registry[38], { manifestVersion: 3 });
    assert.equal(previous.kernel.kernelId, 37);
    assert.equal(current.kernel.kernelId, 39);
    assert.equal(previous.kernel.priceRegistrySha256, current.kernel.priceRegistrySha256);
    const key = catalogTestKey("catalog-test-public-registry-continuity");
    const catalogStore = await vite.ssrLoadModule("/src/postgres-catalog-store.ts");
    const catalogReader = await vite.ssrLoadModule("/src/catalog-store-read.ts");
    const bindingRequest = await vite.ssrLoadModule("/src/analytics-v2/catalog-binding-request.ts");
    const binder = await vite.ssrLoadModule("/src/analytics-v2/catalog-binding.ts");
    const origin = await vite.ssrLoadModule("/src/analytics-v2/origin-catalog-binding.ts");
    const recorder = await vite.ssrLoadModule("/src/analytics-v2/catalog-recompute-store.ts");
    const manifest = (version) => readFile(resolve(ROOT, `../../config/catalog/published/manifest-000${version}.payload.json`), "utf8").then(JSON.parse);
    const priorManifest = await manifest(2);
    for (const version of [1, 2, 3]) {
      const loaded = await catalogStore.loadCatalogManifest({ pool, schema,
        envelopeText: signedEnvelope(await manifest(version), key), trustedKeys: [key.trust] });
      assert.equal(loaded.status, "loaded");
    }
    const nowMs = Date.parse("2026-12-22T12:00:00.000Z");
    const client = await pool.connect();
    let selection;
    try {
      await catalogStore.setCatalogPin({ client, schema, mode: "pinned", version: 3, reason: "staging" });
      selection = await catalogReader.readCatalogSelection({ client, schema, trustedKeys: [key.trust], nowMs });
    } finally { client.release(); }
    assert.equal(selection.manifestVersion, 3);
    assert.equal(selection.pin.mode, "pinned");
    assert.equal(selection.pin.version, 3);
    assert.ok(Number.isSafeInteger(selection.pinEventNo) && selection.pinEventNo > 0);
    await binder.bindAnalyticsV2Catalog(await bindingRequest.prepareAnalyticsV2CatalogBinding(selection, { process: "refresh" }));
    binder.analyticsV2CatalogPriceRegistryExports();
    binder.analyticsV2CatalogModelCatalogExports();
    const guard = bindingRequest.analyticsV2CatalogGuardForSelection(selection, { stampFacts: binder.analyticsV2CatalogStampFacts });
    const outputs = { contractVersion: (await vite.ssrLoadModule("/src/analytics-v2/contract.ts")).ANALYTICS_V2_CONTRACT_VERSION,
      mode: "full", nowMs, today: "2026-12-22", revisionSeed: 0, owners: [], ownerDays: [], ownerDayPrices: [],
      cacheBands: [], ownerFits: [], ownerModelDates: [], dailyCandidates: [], blockedDays: [],
      ownerSets: { contributionRetainedEvidenceAbsent: 0, savedMembersFolded: 0,
        memberContributionUnavailableDays: [], memberLinkUnavailableDays: [] },
      preview: null, refusals: [], journal: { lastSequence: null }, timings: {} };
    const write = (stamp, dailyCandidates = []) => transactionClientWrite(stamp, dailyCandidates);
    async function transactionClientWrite(stamp, dailyCandidates) {
      const tx = await pool.connect();
      try {
        return await store.writeRunOutputs(tx, { ...outputs, dailyCandidates }, { schema, runId: randomUUID(), startedAtMs: nowMs,
          expectedCursor: null, horizon: { ownerDayFromDay: "2026-01-01", cacheBandsFromDay: "2026-01-01" },
          stamp, catalogGuard: guard, exclusionsSha256: NO_ANALYTICS_V2_EXCLUSIONS_SHA256 });
      } finally { tx.release(); }
    }
    // A physical pre-28 head can have both a later 28 reprice proof and a
    // completed 37 catalog proof. Register its historical identities first.
    const kernel25 = store.analyticsV2BaselineRunStamp(registry[24]);
    const kernel28 = store.analyticsV2BaselineRunStamp(registry[27]);
    const historicalRunId = randomUUID();
    await transaction(async (tx) => {
      await runStore.registerAnalyticsV2RunKernel(tx, `"${schema}"`, kernel25, RELEASED);
      await runStore.registerAnalyticsV2RunKernel(tx, `"${schema}"`, kernel28, RELEASED);
      await insert(tx, schema, "analytics_v2_runs", { run_id: historicalRunId,
        started_at: RELEASED, finished_at: RELEASED, mode: "full", state: "complete",
        owners: 0, owner_days: 0, refusals: "[]",
        publication: JSON.stringify({ published: [], unchanged: [], blocked: [] }), timings: "{}",
        kernel_id: 25, manifest_version: 1, compatibility_sha256: hash("synthetic-historical-compatibility"),
        exclusions_sha256: NO_ANALYTICS_V2_EXCLUSIONS_SHA256 });
    });
    const seedRun = await write(previous);
    assert.equal(seedRun.state, "complete");

    const savedOld = old;
    old = previous;
    const days = Array.from({ length: 10 }, (_, i) => `2026-09-${20 + i}`);
    const overlappingDays = [days[0], days[1], days[6]];
    try {
      await insert(pool, schema, "analytics_v2_price_bases", { price_basis_id: 1, basis_sha256: hash([]), card_refs: [] });
      for (const day of days) {
        // The old public head retains its prior registry when a v3 replay
        // changes only the identity stamp. Insert it once with its final bytes.
        const overlap = overlappingDays.includes(day);
        await seedDay(schema, { day, manifestVersion: 3, publishedRunId: seedRun.runId,
          publishedRegistry: overlap ? kernel25.kernel.priceRegistrySha256 : priorManifest.compat.registrySha256,
          pricingMethod: "server-api-price-equivalent-v0.6",
          ...(overlap ? { headKernelId: 25, headRunId: historicalRunId, headManifestVersion: 1 } : {}),
          releasedAt: "2026-12-22T10:00:00.000Z" });
      }
    } finally { old = savedOld; }
    // Publish the full run's actual unchanged receipt using the v3 identity.
    // The stored heads keep their prior registry because only the stamp differs.
    const candidates = [];
    for (const day of days) {
      const head = await headRow(schema, day);
      const payload = { ...head.payload, apiEquivalentSpend: { ...head.payload.apiEquivalentSpend,
        registrySha256: previous.kernel.priceRegistrySha256 } };
      candidates.push({ day, payload, payloadSha256: await store.analyticsV2DailyContentSha256(payload),
        members: [{ ownerDigest: owner(1), origin: "saved", values: null, devices: null, savedVersion: 1 }],
        bootstrap: null });
    }
    const proofRun = await write(previous, candidates);
    assert.equal(proofRun.state, "complete");
    assert.deepEqual(proofRun.publication.unchanged, days);
    assert.equal(proofRun.publication.stampOnlyKept, days.length);
    const metadata = await readReprice.readAnalyticsV2RepriceMetadata(pool, { schema, stamp: previous,
      bounds: bounds({ fromDay: days[0], throughDay: days.at(-1), maxDays: days.length }),
      headDays: days });
    assert.equal(metadata.headRows.length, days.length);
    assert.ok(Object.values(metadata.caps).every((cap) => !cap));
    // This is the same closed, qualifying receipt shape used by the kernel-28
    // compatibility test. Bind each equivalence to the actual physical head
    // and saved-source fingerprint, so both historical lanes can qualify.
    await transaction(async (tx) => {
      const runId = randomUUID(), planSha256 = hash("synthetic-kernel-28-overlap-plan");
      await insert(tx, schema, "analytics_v2_reprice_runs", { run_id: runId, plan_sha256: planSha256,
        kernel_id: 28, manifest_version: 1, registry_sha256: kernel28.kernel.priceRegistrySha256,
        pricing_method_version: "server-api-price-equivalent-v0.6",
        bounds: JSON.stringify(bounds({ fromDay: days[0], throughDay: days[6], maxDays: 7 })),
        finished_at: RELEASED, receipt: JSON.stringify({
          schema: "analytics-v2-reprice-execution-v1", status: "complete", replayed: false, planSha256,
          counts: { planned: 3, changed: 0, equivalent: 3, unchanged: 0, refused: 0, contributionVersions: 0 },
          refusals: { contribution_invalid: 0, member_link_unavailable: 0, owner_set_unavailable: 0,
            price_input_association_unproven: 0, price_inputs_corrupt: 0, price_inputs_unavailable: 0,
            reprice_membership_or_evidence_drift: 0 },
        }) });
      for (const head of metadata.headRows.filter((row) => overlappingDays.includes(row.day))) {
        await insert(tx, schema, "analytics_v2_price_equivalences", { day: head.day, revision: head.revision,
          payload_sha256: head.payload_sha256, source_sha256: metadata.sourceSha256.get(head.day),
          exclusions_sha256: metadata.exclusionsSha256, kernel_id: 28, manifest_version: 1,
          registry_sha256: kernel28.kernel.priceRegistrySha256,
          pricing_method_version: "server-api-price-equivalent-v0.6", run_id: runId });
      }
    });
    const eventNo = String(selection.pinEventNo);
    const proofDays = [...days.slice(0, 6), days[7], days[8]];
    await transaction(async (tx) => {
      for (const day of proofDays) {
        await tx.query(`INSERT INTO ${q(schema, "catalog_recompute_days")}(event_no,day) VALUES ($1,$2)`, [eventNo, day]);
      }
      const proofs = metadata.headRows.filter((h) => proofDays.includes(h.day)).map((h, i) => ({
        day: h.day, revision: h.revision,
        payloadSha256: i === 1 || h.day === days[8] ? hash("wrong-payload") : h.payload_sha256,
        sourceSha256: i === 2 ? hash("wrong-source") : metadata.sourceSha256.get(h.day),
        exclusionsSha256: i === 3 ? hash("wrong-exclusions") : metadata.exclusionsSha256,
        registrySha256: i === 4 ? hash("wrong-registry") : previous.kernel.priceRegistrySha256,
        pricingMethodVersion: i === 5 ? "wrong-method" : "server-api-price-equivalent-v0.6",
      }));
      await recorder.recordAnalyticsV2CatalogRecompute(tx, schema, { eventNo, days: proofDays },
        proofRun.runId, proofDays, proofs);
    });
    await openSyntheticPublication(schema);
    const binding = origin.createOriginCatalogBinding({
      read: origin.originCatalogPoolRead({ pool, schema, trustedKeys: [key.trust] }),
      clock: () => nowMs, setTimer: () => null, clearTimer: () => {},
    });
    try {
      assert.equal((await binding.refresh()).effectiveVersion, 3);
      const read = async () => {
        const response = await route.createAnalyticsV2CommunityDailyRoute({ pool, schema, clock: () => nowMs,
          originMode: "fastpath-test", catalogBinding: binding }).handler(
          new Request(`http://127.0.0.1/api/v1/community/daily?from=${days[0]}&to=${days.at(-1)}`));
        assert.equal(response.status, 200);
        return (await response.json()).days;
      };
      const beforeForwardWrite = await read();
      assert.deepEqual(beforeForwardWrite.map((row) => row.day), days);
      const original = await headRow(schema, days[0]);
      const expectedSpend = { ...original.payload.apiEquivalentSpend, registrySha256: current.kernel.priceRegistrySha256 };
      assert.deepEqual(beforeForwardWrite[0].payload.apiEquivalentSpend, expectedSpend,
        "the 39 origin serves the completed 37 proof before any 39 writer runs");
      assert.deepEqual(beforeForwardWrite[0].payload.totals, original.payload.totals);
      const lone = await headRow(schema, days[7]);
      assert.deepEqual(beforeForwardWrite[7].payload.apiEquivalentSpend, { ...lone.payload.apiEquivalentSpend,
        registrySha256: current.kernel.priceRegistrySha256 }, "a lone 37 proof remains usable");
      for (const i of [1, 6]) {
        const stored = await headRow(schema, days[i]);
        assert.deepEqual(beforeForwardWrite[i].payload.apiEquivalentSpend, { ...stored.payload.apiEquivalentSpend,
          registrySha256: kernel28.kernel.priceRegistrySha256 },
          "invalid or missing 37 proof falls back to the independently valid 28 proof");
      }
      assert.ok(beforeForwardWrite.slice(2, 6).every((row) => row.payload.apiEquivalentSpend === undefined),
        "wrong source, exclusions, registry or method must fail closed");
      assert.ok(beforeForwardWrite.slice(8).every((row) => row.payload.apiEquivalentSpend === undefined),
        "wrong payload or missing proof without a fallback must fail closed");
      const narrow = await route.createAnalyticsV2CommunityDailyRoute({ pool, schema, clock: () => nowMs,
        originMode: "fastpath-test", catalogBinding: binding }).handler(
        new Request(`http://127.0.0.1/api/v1/community/daily?from=${days[0]}&to=${days[0]}`));
      assert.equal(narrow.status, 200);
      assert.deepEqual((await narrow.json()).days, [beforeForwardWrite[0]],
        "the valid 37 proof takes precedence over 28 in both narrow and wide reads");
      assert.equal((await write(current)).state, "complete");
      assert.deepEqual(await read(), beforeForwardWrite, "the first 39 write preserves the public result");
      const head = metadata.headRows[0];
      const proofOptions = { schema, heads: [{ day: head.day, revision: head.revision, payloadSha256: head.payload_sha256 }],
        kernelId: current.kernel.kernelId, registrySha256: current.kernel.priceRegistrySha256,
        pricingMethodVersion: "server-api-price-equivalent-v0.6", catalogCoreSha256: await binding.snapshot().catalogCoreSha256 };
      assert.equal((await readReprice.readAnalyticsV2ServingEquivalences(pool, proofOptions)).size, 0,
        "kernel 39 has no independent proof for this head");
      assert.equal((await readReprice.readAnalyticsV2ServingEquivalences(pool, { ...proofOptions, kernelId: 37 })).size, 1);
      assert.equal((await readReprice.readAnalyticsV2ServingEquivalences(pool, { ...proofOptions,
        kernelId: 37, catalogCoreSha256: hash("wrong-core") })).size, 0);
      // Exercise the retained reader within a rolled-back transaction so the
      // original immutable proof remains valid for the independent pin checks.
      const retained = await vite.ssrLoadModule("/src/analytics-v2/origin-retained-catalog-pricing.ts");
      await transaction(async (tx) => {
        const retainedOptions = { schema, reader: current.kernel, catalog: binding.snapshot(), heads: proofOptions.heads };
        assert.equal((await retained.readRetainedCatalogPricing(tx, retainedOptions)).size, 1);
        const { catalog } = retainedOptions;
        for (const change of [
          { reader: registry[37] },
          { reader: { ...current.kernel, computeClosureSha256: hash("unknown-reader") } },
          { catalog: { ...catalog, stale: true } },
          { catalog: { ...catalog, current: { ...catalog.current, digest: hash("other-v3") } } },
          { catalog: { ...catalog, catalogCoreSha256: Promise.resolve(hash("wrong-core")) } },
          { heads: [{ ...proofOptions.heads[0], revision: Number(head.revision) + 1 }] },
        ]) {
          assert.equal((await retained.readRetainedCatalogPricing(tx, { ...retainedOptions, ...change })).size, 0);
        }
        await insert(tx, schema, "community_aggregate_exclusions", {
          exclusion_id: "synthetic-continuity-exclusion", participant_id: "synthetic-reprice-owner-1",
          scope: "community_weekly", reason_code: "manual_review", state: "active",
          effective_at: "2026-01-01T00:00:00.000Z", created_at: RELEASED, created_by_digest: hash("synthetic-admin"),
        });
        assert.equal((await retained.readRetainedCatalogPricing(tx, retainedOptions)).size, 0,
          "an added exclusion invalidates the proof");
        // Revocation retains the audit row and changes its exact fingerprint again.
        await tx.query(`UPDATE ${q(schema, "community_aggregate_exclusions")}
          SET state='revoked',revoked_at=$2,revoked_by_digest=$3 WHERE exclusion_id=$1`,
        ["synthetic-continuity-exclusion", "2026-12-22T13:00:00.000Z", hash("synthetic-admin")]);
        assert.equal((await retained.readRetainedCatalogPricing(tx, retainedOptions)).size, 0,
          "revocation does not restore the original fingerprint");
      }, { rollback: true });
      assert.deepEqual(await read(), beforeForwardWrite, "rolled-back evidence changes leave the proof intact");
      const noRetainedSpend = async (message) => {
        const served = await read();
        assert.deepEqual(served.map((row) => row.day), days);
        for (const row of served) {
          if (overlappingDays.includes(row.day)) {
            const stored = await headRow(schema, row.day);
            assert.deepEqual(row.payload.apiEquivalentSpend, { ...stored.payload.apiEquivalentSpend,
              registrySha256: kernel28.kernel.priceRegistrySha256 }, message);
          } else assert.equal(row.payload.apiEquivalentSpend, undefined, message);
        }
      };
      const pin = async (version, reason) => {
        const tx = await pool.connect();
        try { await catalogStore.setCatalogPin({ client: tx, schema, mode: "pinned", version, reason }); }
        finally { tx.release(); }
      };
      // Keep the origin snapshot deliberately stale across both pin transitions.
      await pin(1, "rollback");
      await noRetainedSpend("a rollback invalidates the 37 proof before the binding refreshes");
      await pin(3, "advance");
      await noRetainedSpend("re-pinning cannot revive the 37 proof for the earlier event");
    } finally { binding.close(); }
  });
});
