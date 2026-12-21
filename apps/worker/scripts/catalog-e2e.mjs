/**
 * Local PostgreSQL acceptance for the signed catalog chain. Test private keys
 * exist only in memory. Each run owns a random schema and removes it after
 * the final assertion. Source and bundled-runtime tests are separate gates.
 */
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { access, mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { promisify } from "node:util";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import pg from "pg";
import { createServer } from "vite";
import { applyPostgresMigrations } from "../cloud-run/postgres-migrations.mjs";
import { postgresTestEndpoint } from "../postgres-test/staged-migrations-harness.mjs";
import analyticsConfig from "../vitest.analytics-v2.config.mjs";
import {
  catalogTestRouteKeys, catalogE2eSequence, CATALOG_E2E_MODEL, CATALOG_E2E_COMPILED_MODEL, CATALOG_RETAINED_BOUNDARY, retainedCatalogSequence,
} from "./catalog-e2e-fixtures.mjs";
import { createCatalogTestRoles } from "../postgres-test/fixtures/catalog-roles.mjs";
import * as seed from "../postgres-test/fixtures/analytics-v2/direct-seed.mjs";

const execFileAsync = promisify(execFile);

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const FIXTURE_TIME = "2026-12-21T12:00:01.000Z";
const NOW = Date.parse(FIXTURE_TIME);

async function prepareCatalogFixture(pool, schema) {
  await applyPostgresMigrations({ role: "primary", schema, pool });
  await applyPostgresMigrations({ role: "primary", series: "catalog", schema, pool });
  // Rollback verifies that a retained head was released at or after its pin.
  // Only this disposable schema shares the jobs' fixed clock for pin inserts.
  await pool.query(`ALTER TABLE "${schema}".catalog_pin_events ALTER COLUMN set_at
    SET DEFAULT TIMESTAMPTZ '${FIXTURE_TIME}'`);
}

export async function runCatalogE2e() {
  const endpoint = await postgresTestEndpoint();
  if (!endpoint) throw new Error("CATALOG_E2E_LOCAL_POSTGRES_REQUIRED");
  const pool = new pg.Pool({ ...endpoint, ssl: false, max: 4, options: "-c search_path=pg_catalog" });
  const schema = `catalog_e2e_${randomBytes(6).toString("hex")}`;
  const vite = await createServer({ root: ROOT, configFile: false, plugins: analyticsConfig.plugins,
    resolve: analyticsConfig.resolve, server: { middlewareMode: true, hmr: false, watch: null },
    appType: "custom", logLevel: "silent" });
  let created = false;
  try {
    const version = await pool.query("SELECT current_setting('server_version_num')::integer AS version");
    assert.equal(Math.floor(version.rows[0].version / 10000), 17);
    await pool.query(`CREATE SCHEMA "${schema}"`);
    created = true;
    await prepareCatalogFixture(pool, schema);
    const load = (path) => vite.ssrLoadModule(path);
    const ops = await load("/src/catalog-operations.ts");
    const request = await load("/src/analytics-v2/catalog-binding-request.ts");
    const kernelModule = await load("/src/analytics-v2/kernel.ts");
    const { trustedKeys, envelopes } = await catalogE2eSequence({ includeDisplayOnly: true });
    const kernel = kernelModule.analyticsV2KernelRegistry().at(-1);
    const context = { schema, target: null, channel: "staging", nowMs: NOW, kernel, trustedKeys };
    const status = () => ops.catalogOpsStatus(pool, { schema, channel: "staging", nowMs: NOW, kernel,
      trustedKeys, historyLimit: 20 });
    const pin = async (version, reason) => {
      const input = { ...context, request: { mode: "pinned", version, reason, unfreeze: false,
        shadow: null, acceptVerdict: null } };
      const plan = await ops.planCatalogPin(pool, input);
      return ops.applyCatalogPin(pool, { ...input, expectedPlanSha256: plan.planSha256 });
    };
    const results = [];
    for (const envelope of envelopes) {
      const input = { ...context, envelopeText: envelope.envelopeText, expectedVersion: envelope.version,
        allowEffectiveChange: false };
      const plan = await ops.planCatalogManifestLoad(pool, input);
      const applied = await ops.applyCatalogManifestLoad(pool, { ...input, expectedPlanSha256: plan.planSha256 });
      assert.equal(applied.result.status, "loaded");
      assert.equal((await status()).effective.manifestVersion, envelope.version === 3 ? 1 : envelope.version - 1,
        "loading preserves both the implicit compiled selection and every explicit pin");
      const pinResult = await pin(envelope.version, "staging");
      assert.equal(pinResult.after.effective.manifestVersion, envelope.version);
      const selection = await (await load("/src/catalog-store-read.ts")).readCatalogSelectionFromPool({
        pool, schema, trustedKeys, nowMs: NOW,
      });
      assert.equal(selection.manifestDigest, envelope.digest);
      const delta = await request.analyticsV2CatalogDeltaForSelection(selection);
      results.push({ version: envelope.version, delta });
    }
    return { versions: results };
  } finally {
    try {
      if (created) await pool.query(`DROP SCHEMA "${schema}" CASCADE`);
    } finally {
      await vite.close();
      await pool.end();
    }
  }
}

/**
 * Runs the built refresh and shadow jobs against reconciled, synthetic
 * v1/v1.1/v1.2 source records. The boundary falls within a seeded day.
 * The jobs use only ephemeral test public keys and a local database.
 * An optional loopback publisher supplies the same signed bytes to this
 * store and a real desktop companion. Observe the public route during each
 * transition. Promote only after a second, idempotent refresh.
 */
export async function runCatalogE2eReplay({ sequence, fetchImmutable, observeDaily, afterReplay } = {}) {
  const endpoint = await postgresTestEndpoint();
  if (!endpoint) throw new Error("CATALOG_E2E_LOCAL_POSTGRES_REQUIRED");
  const node22 = process.env.GCP_FASTPATH_NODE22 ?? join(homedir(), ".nvm/versions/node/v22.16.0/bin/node");
  const { stdout: nodeVersion } = await execFileAsync(node22, ["--version"]);
  assert.match(nodeVersion.trim(), /^v22\./u, "the bundled jobs run under Node 22");
  const boundary = CATALOG_RETAINED_BOUNDARY;
  const { trustedKeys, envelopes } = sequence ?? await retainedCatalogSequence();
  const pool = new pg.Pool({ ...endpoint, ssl: false, max: 4, options: "-c search_path=pg_catalog" });
  const schema = `catalog_e2e_${randomBytes(6).toString("hex")}`;
  const scratch = await mkdtemp(resolve(tmpdir(), "catalog-e2e-"));
  const testRouteKeys = catalogTestRouteKeys(trustedKeys);
  const vite = await createServer({ root: ROOT, configFile: false, plugins: [...analyticsConfig.plugins, testRouteKeys],
    resolve: analyticsConfig.resolve, server: { middlewareMode: true, hmr: false, watch: null },
    appType: "custom", logLevel: "silent" });
  const now = FIXTURE_TIME;
  const keyFile = resolve(scratch, "test-public-keys.json");
  const env = { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "",
    ANALYTICS_V2_TEST_CLOCK: "1", ANALYTICS_V2_CATALOG_TEST_TRUSTED_KEYS_FILE: keyFile,
    ANALYTICS_V2_MEMORY_BUDGET_MIB: "1024" };
  for (const name of ["PG_TEST_SOCKET", "PG_TEST_HOST", "PG_TEST_PORT", "PG_TEST_USER",
    "PG_TEST_DATABASE", "PG_TEST_PASSWORD"]) {
    if (process.env[name]) env[name] = process.env[name];
  }
  let roles = null;
  let currentVersion = null;
  const job = async (entry, args) => {
    try {
      const { stdout } = await execFileAsync(node22, [
        resolve(ROOT, "cloud-run/dist", entry + ".mjs"), ...args, `--schema=${schema}`, `--now=${now}`,
      ], { cwd: resolve(ROOT, "cloud-run"),
        // Only the local, isolated test launcher supplies libpq options.
        env: { ...env, PGOPTIONS: ["analytics-catalog-shadow", "catalog-manifest-ops"].includes(entry)
          ? roles.operatorOptions : roles.runtimeOptions },
        maxBuffer: 16 * 1024 * 1024, timeout: 600_000 });
      return JSON.parse(stdout.trim().split("\n").at(-1));
    } catch (error) {
      throw new Error(`CATALOG_E2E_JOB_FAILED ${entry} version ${currentVersion}`, { cause: error });
    }
  };
  const heads = async () => (await pool.query(
    `SELECT to_char(day,'YYYY-MM-DD') AS day, revision, payload_sha256, payload, manifest_version
       FROM "${schema}".analytics_v2_published_daily ORDER BY day`)).rows;
  // Repeat the inline result with the configured worker count. Exercise
  // model-block workers as well as owner workers on the first price split.
  const checkWorkerReplay = async (manifestVersion, manifestDigest, published) => {
    const flags = ["--mode=full", "--workers=4"];
    if (manifestVersion === 6) flags.push("--model-fanout=all", "--model-block-size=3");
    const receipt = await job("analytics-refresh", flags);
    assert.equal(receipt.state, "complete");
    assert.equal(receipt.workers, 4);
    assert.equal(receipt.catalog.manifestVersion, manifestVersion);
    assert.equal(receipt.catalog.manifestDigest, manifestDigest);
    assert.ok(receipt.memory.workerPool.started > 0, "the replay dispatched real workers");
    if (manifestVersion === 6) {
      assert.ok(receipt.memory.workerPool.modelBlocks?.grantsGranted > 0, "model-block workers used the signed transfer");
    }
    assert.deepEqual(receipt.published, [], "worker replay produces no new public revisions");
    assert.deepEqual(await heads(), published, "inline and worker runs preserve the same published evidence");
  };
  const pendingWork = async (version) => (await pool.query(`SELECT count(*)::integer AS total,
      count(*) FILTER (WHERE c.run_id IS NULL)::integer AS pending
    FROM "${schema}".catalog_recompute_days d JOIN "${schema}".catalog_pin_events p USING(event_no)
    LEFT JOIN "${schema}".catalog_recompute_completions c USING(event_no,day) WHERE p.version=$1`, [version])).rows[0];
  let created = false;
  try {
    await writeFile(keyFile, JSON.stringify(trustedKeys), { mode: 0o600, flag: "wx" });
    await pool.query(`CREATE SCHEMA "${schema}"`);
    created = true;
    await prepareCatalogFixture(pool, schema);
    const load = (path) => vite.ssrLoadModule(path);
    const codec = await load("/src/typed-telemetry-codec.ts");
    const v12codec = await load("/src/telemetry-v12-typed-codec.ts");
    const remap = (record, format) => {
      if (!record || typeof record !== "object" || !record.eventId) return record;
      if (record.eventId === seed.OCCURRENCES.shared) {
        return { ...record, provider: "unknown", modelId: CATALOG_E2E_MODEL };
      }
      if (record.eventId === seed.OCCURRENCES.v12Only) {
        return { ...record, provider: "unknown", modelId: CATALOG_E2E_MODEL, eventTime: boundary };
      }
      if (record.eventId === seed.OCCURRENCES.echo || record.eventId === seed.OCCURRENCES.v11Only) {
        // Keep the changed amount visible at the public USD 0.0001 precision.
        return { ...record, modelId: CATALOG_E2E_COMPILED_MODEL,
          totalInputContextTokens: record.totalInputContextTokens * 10,
          components: Object.fromEntries(Object.entries(record.components).map(([key, value]) =>
            [key, value === null ? null : value * 10])) };
      }
      // The fixture's crossed occurrence intentionally conflicts across days.
      // Give each source its own identity so both days can be published here.
      if (record.eventId === seed.OCCURRENCES.crossed) {
        return { ...record, ...(format === "v1" ? { provider: "unknown", modelId: "gpt-test-unreviewed-secret" } : {}),
          eventId: `event:v2:${seed.digest(`e2e-crossed:${format}`)}` };
      }
      return record;
    };
    const modules = {
      codec: { ...codec, encodeTypedTelemetryRecord: (format, record) =>
        codec.encodeTypedTelemetryRecord(format, remap(record, format)) },
      v12codec: { ...v12codec, encodeTelemetryV12Record: (stream, record, digest) =>
        v12codec.encodeTelemetryV12Record(stream, remap(record, "v12"), digest) },
      reconciliation: await load("/src/telemetry-usage-reconciliation.ts"),
      sha256Hex: (await load("/src/crypto.ts")).sha256Hex,
    };
    await seed.seedAnalyticsV2Fixture({ pool, schema, modules, correctionRuntime: "active" });
    await pool.query(`UPDATE "${schema}".collection_controls SET revision=revision+1, control_state='operational',
      enrollment_enabled=true, upload_registration_enabled=true, processing_enabled=true, publication_enabled=true,
      reason_code='maintenance', updated_at=clock_timestamp() WHERE singleton=1`);
    // The schema owner seeds the synthetic evidence. The actual publisher,
    // refresh jobs and public reads use the two restricted database roles.
    roles = await createCatalogTestRoles(pool, schema);
    await roles.grantRuntime();
    await roles.grantOperator();
    const { reader, writer } = roles;
    const storeRead = await load("/src/catalog-store-read.ts");
    const origin = await load("/src/analytics-v2/origin-catalog.ts");
    const daily = await load("/src/analytics-v2/community-daily-route.ts");
    const repriceRead = await load("/src/analytics-v2/reprice-read.ts");
    const runs = [];
    // Rehearse the serving API's manual saved-input job against an actual
    // price-changing pin. The job reads the pinned manifest itself. A
    // displaced selection must refuse before any change to a public head.
    const repriceSigned = async (version, manifestDigest, pending) => {
      const bounds = ["--from-day=2026-09-28", "--through-day=2026-09-29",
        "--max-days=2", "--max-members=1000", "--max-input-bytes=16777216"];
      const before = await heads();
      if (pending) {
        await assert.rejects(job("analytics-reprice", ["--mode=plan", ...bounds]),
          (error) => JSON.parse(error.cause.stderr.trim()).code === "ANALYTICS_V2_REPRICE_PLAN_CHANGED");
        assert.deepEqual(await heads(), before, "saved inputs cannot substitute for pending source replay");
        return;
      }
      const plan = await job("analytics-reprice", ["--mode=plan", ...bounds]);
      assert.equal(plan.status, "ok");
      assert.equal(plan.catalog.source, "manifest");
      assert.equal(plan.catalog.manifestVersion, version);
      assert.equal(plan.catalog.manifestDigest, manifestDigest);
      assert.equal(plan.result.target.registrySha256, plan.catalog.registrySha256);
      assert.equal(plan.result.target.manifestVersion, version);
      assert.ok(plan.result.counts.heads > 0);
      assert.deepEqual(plan.result.caps, { heads: false, members: false, inputBytes: false });
      const execute = ["--mode=execute", ...bounds, `--run-id=${randomUUID()}`,
        `--expected-plan-sha256=${plan.result.planSha256}`];
      await assert.rejects(job("analytics-reprice", [...execute, `--expected-catalog-sha256=${"0".repeat(64)}`]),
        (error) => JSON.parse(error.cause.stderr.trim()).code === "ANALYTICS_V2_CATALOG_PIN_MOVED");
      assert.deepEqual(await heads(), before, "a mismatched signed manifest cannot update a head");
      const request = [...execute, `--expected-catalog-sha256=${manifestDigest}`];
      const result = await job("analytics-reprice", request);
      assert.equal(result.status, "ok");
      assert.deepEqual(result.catalog, plan.catalog);
      assert.equal(result.result.planSha256, plan.result.planSha256);
      assert.equal(result.result.counts.planned, plan.result.counts.heads);
      assert.equal(result.result.counts.refused, 0, "every reviewed input is accounted for");
      assert.equal(result.result.counts.changed, 0, "normal replay already published the price change");
      assert.equal(result.result.replayed, false);
      const after = await heads();
      const replay = await job("analytics-reprice", request);
      assert.deepEqual(replay.result, { ...result.result, replayed: true });
      assert.deepEqual(await heads(), after, "same reprice request cannot publish a second correction");
    };
    // Exercise the production host's channel as well as its snapshot. Without
    // the channel, unchanged heads from an earlier catalog cannot be reverified.
    const publicResponse = async () => {
      const selection = await storeRead.readCatalogSelectionFromPool({ pool: reader, schema, trustedKeys, nowMs: Date.parse(now) });
      const snapshot = origin.originCatalogSnapshot({
        identity: { pin: selection.pin, pinEventNo: selection.pinEventNo, manifestVersion: selection.manifestVersion },
        selection: selection.verified === null ? null : { manifestVersion: selection.manifestVersion,
          manifestDigest: selection.manifestDigest, registrySha256: selection.registrySha256,
          manifest: selection.verified.manifest },
        readStartedAtMs: Date.parse(now),
      });
      const route = daily.createAnalyticsV2CommunityDailyRoute({ pool: reader, schema, clock: () => Date.parse(now),
        originMode: "fastpath-test", catalogKeyChannel: "production",
        catalogBinding: { snapshot: () => snapshot, requestRefresh: () => {} } });
      const response = await route.handler(new Request("https://example.com/api/v1/community/daily?from=2026-09-28&to=2026-09-30"));
      assert.equal(response.status, 200, "the origin serves the selected and retained signed catalogs");
      const publicText = await response.text();
      assert.equal(publicText.includes("gpt-test-unreviewed-secret"), false, "unreviewed names stay private");
      const body = JSON.parse(publicText);
      await observeDaily?.({ publicDaily: body, version: snapshot.effectiveVersion, nowMs: Date.parse(now) });
      return { body, snapshot, publicText };
    };

    const checkPublicHeads = (body, published) => {
      assert.deepEqual(body.days.map(row => row.day), published.map(row => row.day));
      for (const [index, { day, revision, payload }] of body.days.entries()) {
        const head = published[index];
        assert.equal(revision, Number(head.revision));
        const spend = payload.apiEquivalentSpend;
        assert.ok(spend, "published spend remains visible on " + day);
        const stored = head.payload.apiEquivalentSpend;
        // Serving-equivalence proofs may advance the price identity. They
        // cannot change an amount, its coverage or the measured quantities.
        for (const field of ["basis", "currency", "knownCostUsd", "coverage", "usageEvents", "fullyPricedUsageEvents",
          "partiallyPricedUsageEvents", "unpricedUsageEvents"]) {
          assert.equal(spend[field], stored[field], day + " " + field);
        }
        if (!origin.isCurrentSpendFor(spend, body.catalogPricing ?? body.compiledCatalogPricing
          ?? origin.COMPILED_ORIGIN_CATALOG_SNAPSHOT.spendIdentity)) {
          assert.ok(body.publishedCatalogPricing?.some(group => group.days.includes(day)
            && group.manifestVersion === head.manifest_version && origin.isCurrentSpendFor(spend, group)),
            "retained spend names its verified catalog on " + day);
        }
      }
    };
    const bootstrap = await import("./../cloud-run/dist/catalog-manifest-ops.mjs?candidate=bootstrap");
    const bootstrapOps = await bootstrap.loadCatalogOperationsModule();
    const bootstrapContext = { schema, target: "production", channel: "production", nowMs: Date.parse(now),
      kernel: bootstrapOps.resolveBundledCatalogKernel(), trustedKeys };
    const bootstrapPin = { ...bootstrapContext, request: { mode: "pinned", version: 1, reason: "release",
      unfreeze: false, shadow: null, acceptVerdict: null } };
    const bootstrapPlan = await bootstrapOps.planCatalogPin(writer, bootstrapPin);
    await bootstrapOps.applyCatalogPin(writer, { ...bootstrapPin, expectedPlanSha256: bootstrapPlan.planSha256 });
    for (const envelope of envelopes) {
      currentVersion = envelope.version;
      // The bundled operator binds one candidate per module instance, just as
      // each separate invocation of the operator command does.
      const operator = await import(`./../cloud-run/dist/catalog-manifest-ops.mjs?candidate=${envelope.version}`);
      const ops = await operator.loadCatalogOperationsModule();
      const kernel = ops.resolveBundledCatalogKernel();
      const context = { schema, target: "production", channel: "production", nowMs: Date.parse(now), kernel, trustedKeys };
      const envelopeText = fetchImmutable === undefined ? envelope.envelopeText :
        await ops.fetchImmutableCatalogEnvelope(`https://tibotattle.com/catalog/v1/manifest-${envelope.version}.json`,
          envelope.version, { fetch: fetchImmutable });
      assert.ok(envelopeText === envelope.envelopeText, "the API reads exactly the staged bytes");
      const input = { ...context, envelopeText, expectedVersion: envelope.version, allowEffectiveChange: false };
      const plan = await ops.planCatalogManifestLoad(writer, input);
      await ops.applyCatalogManifestLoad(writer, { ...input, expectedPlanSha256: plan.planSha256 });
      let evidence = null;
      {
        const shadow = await job("analytics-catalog-shadow", [`--manifest=${envelope.version}`, "--accept-verdict=changes"]);
        assert.equal(shadow.status, "ok");
        assert.equal(shadow.report.complete, true, JSON.stringify(shadow.report));
        assert.ok(["no_change", "equivalent_only", "changes"].includes(shadow.report.verdict));
        if (envelope.version === 10) assert.equal(shadow.report.verdict, "equivalent_only", "display order cannot change prices");
        assert.match(shadow.shadowBindingSha256, /^[0-9a-f]{64}$/u);
        evidence = { bindingSha256: shadow.shadowBindingSha256, verdict: shadow.report.verdict,
          reportSha256: shadow.reportSha256 };
      }
      const pin = { ...context, request: { mode: "pinned", version: envelope.version, reason: "advance",
        unfreeze: false, shadow: evidence, acceptVerdict: evidence?.verdict === "changes" ? "changes" : null } };
      if (envelope.version === 3) {
        await assert.rejects(ops.planCatalogPin(writer, { ...pin, request: { ...pin.request, shadow: null, acceptVerdict: null } }),
          { code: "CATALOG_OPS_SHADOW_BINDING_REQUIRED" });
      }
      if (envelope.version === 4) {
        await assert.rejects(ops.planCatalogPin(writer, { ...pin, request: { ...pin.request,
          shadow: { ...evidence, reportSha256: "0".repeat(64) } } }),
        { code: "CATALOG_OPS_SHADOW_BINDING_MISMATCH" });
      }
      const beforePin = await heads();
      const pinPlan = await ops.planCatalogPin(writer, pin);
      await ops.applyCatalogPin(writer, { ...pin, expectedPlanSha256: pinPlan.planSha256 });
      assert.deepEqual(await heads(), beforePin, "pin records work before any public replacement");
      if (envelope.version > 3) {
        const work = await pendingWork(envelope.version);
        assert.ok(work.total > 0, "the pin persists reviewed days for restart");
        assert.equal(work.pending, work.total, "work remains pending until a separate refresh process runs");
        const pending = await publicResponse();
        assert.equal(pending.snapshot.effectiveVersion, envelope.version);
        checkPublicHeads(pending.body, beforePin);
      }
      if (envelope.version === 6) await repriceSigned(envelope.version, envelope.digest, true);
      const refresh = await job("analytics-refresh", ["--mode=full"]);
      assert.equal(refresh.state, "complete");
      if (envelope.version > 3) assert.equal((await pendingWork(envelope.version)).pending, 0,
        "a restarted refresh completes the persisted work");
      const published = await heads();
      assert.ok(published.length >= 2, "the synthetic source produces published days");
      runs.push({ version: envelope.version, published });
      const selection = await storeRead.readCatalogSelectionFromPool({ pool: reader, schema, trustedKeys, nowMs: Date.parse(now) });
      const preview = (await pool.query(`SELECT preview,manifest_version FROM "${schema}".analytics_v2_preview WHERE id=1`)).rows[0];
      assert.equal(preview.manifest_version, envelope.version, "preview is stamped with the selected manifest");
      assert.ok(preview.preview?.models, "synthetic preview is available");
      const manifest = selection.verified.manifest;
      const modelConfig = manifest.models.filter((model) => model.provider === "openai_codex")
        .map(({ id, label, allowanceTrack, pricingStatus }) => ({ modelId: id, label, allowanceTrack, pricingStatus }));
      assert.deepEqual(preview.preview.models.modelConfig, modelConfig, "preview uses the selected model catalog");
      const primaryModels = new Set(modelConfig.filter((model) => model.allowanceTrack === "primary").map((model) => model.modelId));
      for (const day of preview.preview.models.days) {
        assert.equal(day.catalogVersion, manifest.compat.catalogVersion);
        for (const [modelId] of day.values) assert.ok(primaryModels.has(modelId), "preview values use primary models");
      }
      const { body: publicDaily, snapshot, publicText } = await publicResponse();
      checkPublicHeads(publicDaily, published);
      if (envelope.version === 4) {
        const candidates = published.map((row) => ({ day: row.day, revision: row.revision, payloadSha256: row.payload_sha256 }));
        const client = await reader.connect();
        try {
          await client.query("BEGIN");
          const proofOptions = { schema, heads: candidates, kernelId: kernel.kernelId, ...snapshot.spendIdentity,
            catalogCoreSha256: await snapshot.catalogCoreSha256 };
          const proven = await repriceRead.readAnalyticsV2ServingEquivalences(client, proofOptions);
          assert.ok(proven.size > 0, "unchanged heads have a scoped replay proof");
          const provenDay = proven.keys().next().value;
          await client.query("SAVEPOINT missing_link");
          const unlink = await client.query(`UPDATE "${schema}".storage_v11_owner_links SET state='withdrawn' WHERE owner_digest=
            (SELECT owner_digest FROM "${schema}".analytics_v2_daily_owner_sets WHERE day=$1::date LIMIT 1)`, [provenDay]);
          assert.equal(unlink.rowCount, 1);
          const shadowState = await load("/src/analytics-v2/catalog-shadow-state.ts");
          await assert.rejects(shadowState.readCatalogShadowState(client, schema, Date.parse(now), 4000),
            "a missing owner link prevents a complete shadow");
          await client.query("ROLLBACK TO SAVEPOINT missing_link");
          await client.query("SAVEPOINT source_change");
          const inserted = await client.query(`INSERT INTO "${schema}".analytics_v2_daily_contributions
            (day,owner_digest,version,evidence_fp,daily_values,values_schema,values_sha256,stable_values_sha256,
              devices,price_basis_id,price_kernel_id,first_revision,run_id,kernel_id,manifest_version)
            SELECT day,owner_digest,version+1,evidence_fp,daily_values,values_schema,values_sha256,stable_values_sha256,
              devices+1,price_basis_id,price_kernel_id,first_revision+1,run_id,kernel_id,manifest_version
            FROM (SELECT DISTINCT ON (owner_digest) * FROM "${schema}".analytics_v2_daily_contributions
              WHERE day=$1::date ORDER BY owner_digest,version DESC LIMIT 1) latest`, [provenDay]);
          assert.equal(inserted.rowCount, 1);
          assert.equal((await repriceRead.readAnalyticsV2ServingEquivalences(client, proofOptions)).has(provenDay), false,
            "changed source invalidates its replay proof");
          await client.query("ROLLBACK TO SAVEPOINT source_change");
          assert.equal((await repriceRead.readAnalyticsV2ServingEquivalences(client, proofOptions)).has(provenDay), true);
          await client.query(`INSERT INTO "${schema}".community_aggregate_exclusions
            (exclusion_id,participant_id,scope,reason_code,state,effective_at,created_at,created_by_digest)
            VALUES ('synthetic-proof-test','synthetic-other','community_weekly','manual_review','active',
              '2026-09-01T00:00:00Z','2026-09-01T00:00:00Z',repeat('0',64))`);
          assert.equal((await repriceRead.readAnalyticsV2ServingEquivalences(client, proofOptions)).size, 0,
            "changed exclusions invalidate replay proofs");
        } finally { await client.query("ROLLBACK"); client.release(); }
      }
      if (envelope.version === 3) assert.equal(publicText.includes(CATALOG_E2E_MODEL), false);
      if (envelope.version >= 5) assert.equal(publicText.includes(CATALOG_E2E_MODEL), true, "reviewed name is public");
      if (envelope.version === 6) await repriceSigned(envelope.version, envelope.digest, false);
      const again = await job("analytics-refresh", ["--mode=full"]);
      assert.equal(again.state, "complete");
      assert.deepEqual(await heads(), published, "repeated refresh is idempotent");
      await checkWorkerReplay(envelope.version, envelope.digest, published);
      assert.equal(publicDaily.catalogPricing?.manifestVersion, envelope.version);
      assert.equal(publicDaily.catalogPricing.manifestDigest, envelope.digest);
      assert.equal(publicDaily.catalogPricing.registrySha256, selection.registrySha256);
      await afterReplay?.({ version: envelope.version, digest: envelope.digest });
    }
    // The same source quantities survive every catalog transition. The
    // changed amounts are confined to the events after the exact boundary.
    const byVersion = (version) => runs.find((run) => run.version === version).published;
    const day = (version, date) => byVersion(version).find((row) => row.day === date).payload;
    const near = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-10,
      `expected ${expected}, received ${actual}`);
    // Recognition moves the synthetic model out of the unknown cell. All
    // other cells and every token quantity must remain identical.
    const normalizedCells = (cells) => {
      const groups = new Map();
      for (const cell of cells) {
        const { modelId, provider, ...quantities } = cell;
        const key = modelId === CATALOG_E2E_MODEL ? "unknown:unknown" : `${provider}:${modelId}`;
        const sum = groups.get(key) ?? {};
        for (const [field, value] of Object.entries(quantities)) {
          assert.equal(typeof value, "number");
          sum[field] = (sum[field] ?? 0) + value;
        }
        groups.set(key, sum);
      }
      return [...groups].sort(([a], [b]) => a.localeCompare(b));
    };
    for (const { published } of runs.slice(1)) {
      for (const row of published) {
        const baseline = byVersion(3).find((entry) => entry.day === row.day).payload;
        assert.deepEqual(row.payload.totals, baseline.totals, "usage counts do not change");
        assert.deepEqual(normalizedCells(row.payload.cells), normalizedCells(baseline.cells),
          "token quantities and unaffected model cells do not change");
      }
    }
    assert.equal(day(3, "2026-09-28").apiEquivalentSpend.unpricedUsageEvents, 3);
    assert.equal(day(4, "2026-09-28").apiEquivalentSpend.unpricedUsageEvents, 3);
    assert.equal(day(5, "2026-09-28").apiEquivalentSpend.unpricedUsageEvents, 1);
    assert.ok(day(5, "2026-09-28").apiEquivalentSpend.knownCostUsd > day(4, "2026-09-28").apiEquivalentSpend.knownCostUsd);
    near(day(6, "2026-09-28").apiEquivalentSpend.knownCostUsd - day(5, "2026-09-28").apiEquivalentSpend.knownCostUsd, 0.0002);
    near(day(7, "2026-09-28").apiEquivalentSpend.knownCostUsd - day(6, "2026-09-28").apiEquivalentSpend.knownCostUsd, -0.0001);
    near(day(8, "2026-09-28").apiEquivalentSpend.knownCostUsd, day(7, "2026-09-28").apiEquivalentSpend.knownCostUsd);
    near(day(8, "2026-09-29").apiEquivalentSpend.knownCostUsd - day(7, "2026-09-29").apiEquivalentSpend.knownCostUsd, 0.0002);
    near(day(9, "2026-09-29").apiEquivalentSpend.knownCostUsd - day(8, "2026-09-29").apiEquivalentSpend.knownCostUsd, -0.0001);
    const signedPublic = await publicResponse();
    // Roll back to the implicit compiled catalog, which has no stored v1 row,
    // then re-advance. Both transitions require a fresh production-policy
    // shadow and retain the reviewed work across a process restart.
    const switchPin = async (version, reason, label) => {
      currentVersion = label;
      const operator = await import(`./../cloud-run/dist/catalog-manifest-ops.mjs?candidate=${label}`);
      const ops = await operator.loadCatalogOperationsModule();
      const context = { schema, target: "production", channel: "production", nowMs: Date.parse(now),
        kernel: ops.resolveBundledCatalogKernel(), trustedKeys };
      const request = { mode: "pinned", version, reason, unfreeze: false, shadow: null, acceptVerdict: null };
      await assert.rejects(ops.planCatalogPin(writer, { ...context, request }), { code: "CATALOG_OPS_SHADOW_BINDING_REQUIRED" });
      const shadow = await job("catalog-manifest-ops", ["shadow", `--manifest=${version}`, "--accept-verdict=changes"]);
      assert.equal(shadow.status, "ok");
      assert.equal(shadow.report.complete, true, JSON.stringify(shadow.report));
      assert.equal(shadow.report.verdict, "changes");
      const evidence = { bindingSha256: shadow.shadowBindingSha256, verdict: shadow.report.verdict,
        reportSha256: shadow.reportSha256 };
      const input = { ...context, request: { ...request, shadow: evidence, acceptVerdict: "changes" } };
      await assert.rejects(ops.planCatalogPin(writer, { ...input, request: { ...input.request, acceptVerdict: null } }),
        { code: "CATALOG_OPS_SHADOW_ACCEPTANCE_REQUIRED" });
      const plan = await ops.planCatalogPin(writer, input);
      assert.equal(plan.historicalChanges, true);
      const applied = await ops.applyCatalogPin(writer, { ...input, expectedPlanSha256: plan.planSha256 });
      assert.equal(applied.after.effective.manifestVersion, version);
      const disclosure = await pool.query(`SELECT manifest_version,report_sha256 FROM "${schema}".catalog_public_disclosures
        WHERE event_no=$1`, [applied.after.pinEventNo]);
      assert.deepEqual(disclosure.rows, [{ manifest_version: version, report_sha256: shadow.reportSha256 }],
        "accepted historical changes disclose the selected catalog, including compiled v1");
      const work = await pendingWork(version);
      assert.ok(work.pending > 0, "the transition persists work before refresh");
      const pending = await publicResponse();
      assert.equal(pending.snapshot.effectiveVersion, version);
      const priorHeads = await heads();
      checkPublicHeads(pending.body, priorHeads);
      if (version === 1) {
        assert.deepEqual(priorHeads, byVersion(10));
        const publicStamps = new Map(pending.body.publishedCatalogPricing?.flatMap((entry) =>
          entry.days.map((day) => [day, entry.manifestVersion])));
        for (const prior of priorHeads) {
          if (!origin.isCurrentSpendFor(prior.payload.apiEquivalentSpend, pending.snapshot.spendIdentity)) {
            assert.equal(publicStamps.get(prior.day), prior.manifest_version,
              "pending rollback names the signed catalog that produced each retained head");
          } else {
            assert.equal(publicStamps.has(prior.day), false, "compiled-equivalent spend needs no historical label");
          }
        }
        assert.equal(pending.body.compiledCatalogPricing?.registrySha256, pending.snapshot.spendIdentity.registrySha256,
          "the rollback target identifies the compiled pricing");
        for (const row of pending.body.days) {
          const prior = byVersion(10).find((entry) => entry.day === row.day);
          assert.deepEqual(row.payload.apiEquivalentSpend, prior.payload.apiEquivalentSpend);
        }
        // The seed has a valid preview but no fitted public graph. Verify the
        // retained preview's own catalog directly, including its signed roster.
        const preview = (await pool.query(`SELECT preview,manifest_version FROM "${schema}".analytics_v2_preview WHERE id=1`)).rows[0];
        assert.equal(preview.manifest_version, 10);
        const prior = await load("/src/analytics-v2/origin-published-catalog-pricing.ts");
        const client = await reader.connect();
        try {
          const options = { schema, version: 10, effectiveVersion: 1, generatedAtMs: Date.parse(preview.preview.generatedAt),
            nowMs: Date.parse(now), trustedKeys, rollbackPinEventNo: pending.snapshot.pinEventNo };
          const retained = await prior.readPriorPreviewCatalog(client, options);
          assert.deepEqual(retained?.roster, signedPublic.snapshot.current.roster, "retained preview uses its signed roster");
          assert.equal(await prior.readPriorPreviewCatalog(client, { ...options, generatedAtMs: NOW - 1 }), null,
            "a preview generated even one millisecond before its pin cannot be retained");
          const historical = (releasedAt) => prior.readPriorPublishedCatalogPricing(client, {
            ...options, rows: priorHeads.map(row => ({ day: row.day, manifest_version: String(row.manifest_version),
              payload_text: JSON.stringify(row.payload), released_at: releasedAt })),
          });
          assert.equal((await historical(now)).size, priorHeads.length, "publication at the pin is eligible");
          assert.equal((await historical(new Date(NOW - 1).toISOString())).size, 0,
            "publication one millisecond before the pin is ineligible");
          assert.equal(await prior.readPriorPreviewCatalog(client, { ...options, rollbackPinEventNo: null }), null,
            "a rollback without current pin proof cannot admit the prior preview");
        } finally { client.release(); }
      }
      assert.equal((await job("analytics-refresh", ["--mode=full"])).state, "complete");
      assert.equal((await pendingWork(version)).pending, 0);
      const completed = await publicResponse();
      assert.equal(completed.snapshot.effectiveVersion, version);
      checkPublicHeads(completed.body, await heads());
      if (version === 1) {
        assert.equal(completed.body.publishedCatalogPricing, undefined);
        assert.ok(completed.body.catalogDisclosures?.some((entry) => entry.manifestVersion === 1
          && entry.reportSha256 === shadow.reportSha256), "completed rollback discloses the accepted correction");
        assert.deepEqual(completed.body.compiledCatalogPricing, completed.snapshot.spendIdentity,
          "after replay the edge still needs the selected compiled registry and method");
      }
      const published = await heads();
      await checkWorkerReplay(version, version === 1 ? null : envelopes.find(entry => entry.version === version).digest,
        published);
      return published;
    };
    const rolledBack = await switchPin(1, "rollback", "rollback-1");
    for (const row of rolledBack) {
      const baseline = byVersion(3).find((entry) => entry.day === row.day).payload;
      assert.deepEqual(row.payload.totals, baseline.totals);
      assert.deepEqual(normalizedCells(row.payload.cells), normalizedCells(baseline.cells));
      near(row.payload.apiEquivalentSpend.knownCostUsd, baseline.apiEquivalentSpend.knownCostUsd);
    }
    const restored = await switchPin(10, "advance", "readvance-10");
    for (const row of restored) {
      const prior = byVersion(10).find((entry) => entry.day === row.day).payload;
      assert.deepEqual(row.payload.totals, prior.totals);
      assert.deepEqual(normalizedCells(row.payload.cells), normalizedCells(prior.cells));
      near(row.payload.apiEquivalentSpend.knownCostUsd, prior.apiEquivalentSpend.knownCostUsd);
    }
    const withoutStamp = (payload) => {
      const copy = structuredClone(payload);
      for (const key of ["revision", "aggregateId", "releasedAt", "generatedAt"]) delete copy[key];
      return copy;
    };
    return { runs: runs.map(({ version, published }) => ({ version, days: published.map((row) => ({
      day: row.day, revision: row.revision, payload: withoutStamp(row.payload),
    })) })) };
  } finally {
    try {
      if (created) await pool.query(`DROP SCHEMA "${schema}" CASCADE`);
      await roles?.close();
    } finally {
      await pool.end();
      await vite.close();
      await rm(scratch, { recursive: true, force: true });
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  if (args.length > 1 || (args.length === 1 && args[0] !== "--bundled")) {
    throw new Error("CATALOG_E2E_ARGUMENT_INVALID");
  }
  if (args[0] === "--bundled") {
    for (const name of ["analytics-refresh", "analytics-refresh-worker", "analytics-reprice", "analytics-catalog-shadow", "catalog-manifest-ops"]) {
      await access(resolve(ROOT, "cloud-run/dist", name + ".mjs"));
    }
    const result = await runCatalogE2eReplay();
    console.log(JSON.stringify({ status: "ok", mode: "bundled", versions: result.runs.map(({ version }) => version) }));
  } else {
    console.log(JSON.stringify({ status: "ok", mode: "source", ...await runCatalogE2e() }));
  }
}
