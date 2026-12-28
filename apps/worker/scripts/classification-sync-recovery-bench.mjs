// Disposable PG17 only. Exercises the production device plan and activation
// against synthetic retained history. No network, private inputs or SQL output.
// From apps/worker: PG_TEST_SOCKET=/private/tmp/tibotattle-pg-.../socket \
//   PG_TEST_PORT=55434 PG_TEST_USER=postgres PG_TEST_DATABASE=postgres \
//   node scripts/classification-sync-recovery-bench.mjs --days 8 --per-day 1000 --legacy
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import pg from "pg";
import { createServer } from "vite";
import { canonicalTelemetryV12Json } from "@app-usagemonitor/telemetry-contract";
import { applyCurrentPostgresMigrations } from "./postgres-migrations.mjs";
import { postgresTestEndpoint } from "../postgres-test/staged-migrations-harness.mjs";
import analyticsV2Config from "../vitest.analytics-v2.config.mjs";
import {
  enableScaleV12, grantScaleV11, initializeScaleV11, prepareScaleSchema, scaleDays, scaleSession,
  scaleUsage, scaleV11DomainManifest, scaleV12DomainManifest, seedScaleDevice, seedScaleParticipant,
  stageScaleV11Day, stageScaleV12Day, statementTimer, SCALE_NAMESPACE,
} from "../postgres-test/fixtures/classification-scale.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const { values } = parseArgs({ options: {
  days: { type: "string", default: "2" }, "per-day": { type: "string", default: "200" },
  legacy: { type: "boolean", default: false },
} });
const daysCount = Number(values.days), perDay = Number(values["per-day"]);
assert.ok(Number.isSafeInteger(daysCount) && daysCount >= 2 && daysCount <= 30);
assert.ok(Number.isSafeInteger(perDay) && perDay >= 1 && perDay <= 5000);
const endpoint = await postgresTestEndpoint(process.env);
assert.ok(endpoint?.host?.startsWith("/private/tmp/tibotattle-pg-"), "private PG17 socket required");
const pool = new pg.Pool({ ...endpoint, password: process.env.PG_TEST_PASSWORD ?? "synthetic-local-only",
  ssl: false, max: 2, connectionTimeoutMillis: 5000, application_name: "classification-sync-recovery-bench" });
const timer = statementTimer(pool);
const hash = value => createHash("sha256").update(value).digest("hex");
const report = { days: daysCount, perDay, legacy: values.legacy, steps: [] };
let vite, schema, phase = "connect";
const check = (ok, code) => { if (!ok) throw Object.assign(new Error(code), { code }); };
try {
  const server = (await pool.query("SELECT inet_server_addr() AS addr,current_setting('server_version_num')::integer AS version")).rows[0];
  check(server.addr === null && Math.floor(server.version / 10000) === 17, "PRIVATE_PG17_REQUIRED");
  phase = "setup";
  vite = await createServer({ root, configFile: false, logLevel: "silent", plugins: analyticsV2Config.plugins,
    resolve: analyticsV2Config.resolve, server: { middlewareMode: true, hmr: false, ws: false, watch: null }, appType: "custom" });
  const modules = {
    ...await vite.ssrLoadModule("/src/postgres-typed-v12-domain.ts"),
    ...await vite.ssrLoadModule("/src/postgres-typed-v12-admission.ts"),
    live: await vite.ssrLoadModule("/src/postgres-telemetry-v11-live-admission.ts"),
    transport: await vite.ssrLoadModule("/src/postgres-typed-v12-transport.ts"),
    occurrences: await vite.ssrLoadModule("/src/analytics-v2/occurrence-source.ts"),
  };
  const name = `classification_sync_${randomBytes(6).toString("hex")}`;
  await pool.query(`CREATE SCHEMA "${name}"`); schema = name;
  await applyCurrentPostgresMigrations({ role: "primary", schema, pool });
  await prepareScaleSchema(pool, schema);
  const table = name => `"${schema}"."${name}"`;
  const options = { schema: { primarySchema: schema }, sourceNamespace: SCALE_NAMESPACE };
  const participant = await seedScaleParticipant(pool, schema, "sync-bench");
  const principal = await seedScaleDevice(pool, schema, participant, "sync-bench", { v12: false });
  const days = scaleDays(daysCount, new Date(Date.now() - (daysCount - 1) * 86400000).toISOString().slice(0, 10));
  const known = { provider: "openai_codex", modelId: "gpt-6.1-sol" };
  const records = (day, format, count = perDay, rekey = false) => {
    const index = days.indexOf(day);
    const usage = Array.from({ length: count }, (_, i) => ({ ...scaleUsage(format, day, i, { ...known, session: index }),
      ...(rekey && i === 0 ? { eventId: `event:v2:${hash(`sync-rekey:${day}:${i}`)}` } : {}) }));
    return [scaleSession(format, day, index, known.provider), ...usage];
  };
  const stage12 = (day, count, rekey = false) => stageScaleV12Day(modules, pool, schema, options, principal,
    day, records(day, 12, count, rekey));
  if (values.legacy) {
    phase = "legacy-baseline";
    await initializeScaleV11(modules, pool, schema, options);
    phase = "legacy-consent";
    await grantScaleV11(modules, pool, participant, principal, options);
    const legacy = modules.live.createPostgresTelemetryV11Domain(pool, options);
    const staged = [];
    phase = "legacy-stage";
    for (const day of days) staged.push(await stageScaleV11Day(modules, pool, schema, options, principal, day, records(day, 11)));
    phase = "legacy-activate";
    await legacy.activate(principal, scaleV11DomainManifest(await legacy.createPredecessor(principal), staged));
    phase = "legacy-journal";
    const digests = Array.from({ length: 3 }, () => randomBytes(32).toString("hex"));
    await pool.query(`SELECT ${table("storage_journal_append")}($1,$2,$3,$4,$5)`, ["source-updated", participant.ownerDigest, ...digests]);
  }
  await enableScaleV12(pool, schema, principal);
  const domain = modules.createPostgresTypedV12Domain(pool, options);
  const manifest = async staged => scaleV12DomainManifest(await domain.createPredecessor(principal), staged);
  const snapshot = async () => {
    const head = (await pool.query(`SELECT generation_id,revision::text FROM ${table("telemetry_v12_domain_heads")} WHERE participant_id=$1`, [principal.participantId])).rows[0];
    const counts = (await pool.query(`SELECT
      (SELECT count(*)::integer FROM ${table("telemetry_v12_domains")} WHERE participant_id=$1) AS generations,
      (SELECT count(*)::integer FROM ${table("telemetry_classification_correction_links")} WHERE participant_id=$1) AS links,
      (SELECT count(*)::integer FROM ${table("storage_ingestion_changes")} WHERE source_id=$2) AS journal`,
    [principal.participantId, "synthetic-classification-scale-source"])).rows[0];
    return { head, ...counts };
  };
  const run = async (name, fn) => {
    phase = name;
    const start = process.hrtime.bigint(); timer.start();
    try { return await fn(); }
    finally {
      const { statements, families } = timer.stop();
      report.steps.push({ name, wallMs: Math.round(Number(process.hrtime.bigint() - start) / 1e6), statements, families });
    }
  };
  const proposal = async staged => {
    const before = await domain.createPredecessor(principal);
    const local = scaleV12DomainManifest(before, staged);
    const request = { schemaVersion: "telemetry-sync-plan-request-v1.2", previousGenerationId: before.previousGenerationId,
      legacyFingerprint: before.legacyFingerprint, fromDay: local.fromDay, throughDay: local.throughDay,
      daysDigest: hash(canonicalTelemetryV12Json(local.days)) };
    const plan = await domain.createSyncPlan(principal, request);
    check(plan.daysDigest === request.daysDigest, "PLAN_DIGEST_MISMATCH");
    const selected = plan.state === "held" ? null : scaleV12DomainManifest(plan.predecessor,
      plan.state === "scoped" ? [...plan.retainedDays, ...local.days.filter(day => day.day > plan.heldThroughDay)] : local.days);
    return { plan, selected, local };
  };
  phase = "stage-baseline";
  const stageStart = process.hrtime.bigint(), accepted = [];
  for (const day of days) accepted.push(await stage12(day, perDay));
  report.stageBaselineMs = Math.round(Number(process.hrtime.bigint() - stageStart) / 1e6);
  await run("baseline", async () => check(!(await domain.activate(principal, await manifest(accepted))).replay, "BASELINE_REPLAY"));
  // Retain a distinct earlier manifest of this device as well as its head.
  // The next proof therefore reads the non-head and head generations.
  phase = "stage-prior-append";
  const prior = [await stage12(days[0], perDay + 1), ...accepted.slice(1)];
  await run("prior-append", async () => check(!(await domain.activate(principal, await manifest(prior))).replay,
    "PRIOR_APPEND_REPLAY"));
  phase = "stage-replacements";
  const disputed = await stage12(days[0], perDay + 1, true);
  const clean = await stage12(days.at(-1), perDay + 1);
  const vector = [disputed, ...prior.slice(1, -1), clean];
  const first = await proposal(vector);
  check(first.plan.state === "full" && first.selected, "FULL_PLAN_REQUIRED");
  const before = await snapshot();
  await run("refuse-rekey", async () => {
    let error;
    try { await domain.activate(principal, first.selected); } catch (caught) { error = caught; }
    check(error?.status === 409 && error?.code === "TELEMETRY_MANIFEST_CONFLICT"
      && error?.responseHeaders?.["x-tibotattle-sync-hold"] === "rekey", "EXPECTED_REKEY_REFUSAL");
  });
  check(JSON.stringify(await snapshot()) === JSON.stringify(before), "REFUSAL_MUTATED_HEAD");
  const retry = await proposal(vector);
  check(retry.plan.state === "scoped" && retry.plan.heldThroughDay === days[0] && retry.selected,
    "SCOPED_PLAN_REQUIRED");
  check(retry.selected.days[0].manifestId === prior[0].manifestId
    && retry.selected.days.at(-1).manifestId === clean.manifestId
    && retry.selected.manifestDigest !== first.selected.manifestDigest, "SCOPE_BINDING_MISMATCH");
  const committed = await run("activate-scoped", () => domain.activate(principal, retry.selected));
  check(!committed.replay && committed.manifestDigest === retry.selected.manifestDigest, "COMMIT_MISMATCH");
  const pinned = await snapshot();
  check(pinned.generations === before.generations + 1 && pinned.journal === before.journal + 1, "COMMIT_NOT_ATOMIC");
  // Simulate losing the successful receipt: re-plan the original vector and
  // verify the exact committed scope without advancing durable state.
  const lost = await proposal(vector);
  check(lost.plan.state === "scoped" && lost.selected, "LOST_PLAN_REQUIRED");
  const replay = await run("lost-receipt-replay", () => domain.activate(principal, lost.selected));
  check(replay.replay && replay.unchanged && replay.generationId === committed.generationId
    && replay.requestedManifestDigest === lost.selected.manifestDigest, "LOST_RECEIPT_MISMATCH");
  const exact = await run("exact-replay", () => domain.activate(principal, retry.selected));
  check(exact.replay && exact.generationId === committed.generationId, "REPLAY_MISMATCH");
  check(JSON.stringify(await snapshot()) === JSON.stringify(pinned), "REPLAY_MUTATED_STATE");
  phase = "effective-readback";
  const read = await run("effective-readback", () => modules.occurrences.readOwnerOccurrences(
    { pool, schema, nowMs: Date.now() }, { ownerDigest: participant.ownerDigest, stream: "usage", fromDay: days[0], throughDay: days.at(-1) }));
  for (const day of days) check(read.get(day)?.length === perDay + (day === days[0] || day === days.at(-1) ? 1 : 0),
    "EFFECTIVE_COUNT_MISMATCH");
  report.ok = true;
} catch (error) {
  report.ok = false; report.failure = { phase, code: error?.code ?? error?.name ?? "UNKNOWN" };
  process.exitCode = 1;
} finally {
  try { if (schema) await pool.query(`DROP SCHEMA "${schema}" CASCADE`); }
  catch (error) { report.cleanupFailed = error?.code ?? "UNKNOWN"; process.exitCode = 1; }
  await pool.end(); if (vite) await vite.close();
  console.log(JSON.stringify(report, null, 1));
}
