import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { after, before, mock, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";

// CR-7 production composition (D-CRB) without a database: HOST_MODE
// production and staging compose from the CR-3 configuration alone, with
// the plane's origin-tier limits; the bind address is 0.0.0.0 only for a
// validated Cloud Run service; refusals happen before any pool and close
// what opened; the registry ports the production list (plus the seven admin
// routes only when the composition root opens the admin host); requests
// that need no storage (unported routes, the refused or chokepointed admin
// host, EP-6 refusals) answer through the real EP-6 boundary and the CR-6
// handler; startup refuses a drift between the edge-tier binding lists and
// between the health flags and the registry; and run_maintenance answers a
// refused or failed lifecycle pass with an error and a failure audit. The
// storage paths (RD-2, RD-3, the families, the lifecycle pass, the admin
// action over it and the ingress lease) run against PostgreSQL 17 in
// postgres-test/postgres-production-host.spec.mjs. Every value is synthetic.

const WORKER_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const COMMIT = "0123456789abcdef0123456789abcdef01234567";
const INVOKER = "edge-invoker@synthetic-project.iam.gserviceaccount.com";
const VERIFIER = "edge-verifier@synthetic-project.iam.gserviceaccount.com";
const AUDIENCE = "tibotattle-origin-audience";
const RUN_APP_ORIGIN = "https://tibotattle-origin-abc123def4-ue.a.run.app";
const REQUEST_ID = "4f2c8a7e-1b3d-4e5f-9a6b-7c8d9e0f1a2b";

let vite;
let host;
let configuration;
let composition;
let dispatchModule;
let errors;
let routeRegistry;
let runtimeSchema;
let registry;
let compiledCatalogSnapshot;
let viteCacheDir;

before(async () => {
  viteCacheDir = await mkdtemp(join(tmpdir(), "tibotattle-production-host-check-"));
  vite = await createServer({
    root: WORKER_ROOT,
    cacheDir: viteCacheDir,
    configFile: false,
    logLevel: "silent",
    server: { middlewareMode: true, hmr: false, ws: false },
    appType: "custom",
  });
  [host, configuration, composition, dispatchModule, errors, routeRegistry, runtimeSchema, registry] = await Promise.all([
    vite.ssrLoadModule("/cloud-run/postgres-production-host.mjs"),
    vite.ssrLoadModule("/cloud-run/postgres-production-configuration.mjs"),
    vite.ssrLoadModule("/src/backend-composition.ts"),
    vite.ssrLoadModule("/cloud-run/postgres-test-dispatch.mjs"),
    vite.ssrLoadModule("/src/errors.ts"),
    vite.ssrLoadModule("/src/route-registry.ts"),
    vite.ssrLoadModule("/src/postgres-runtime-schema.ts"),
    vite.ssrLoadModule("/cloud-run/postgres-production-registry.mjs"),
  ]);
  ({ COMPILED_ORIGIN_CATALOG_SNAPSHOT: compiledCatalogSnapshot } =
    await vite.ssrLoadModule("/src/analytics-v2/origin-catalog.ts"));
});

after(async () => {
  await vite?.close();
  if (viteCacheDir) await rm(viteCacheDir, { recursive: true, force: true });
});

test("activation observations distinguish success, replay, unchanged and safe refusals without identifiers", async () => {
  const { createTelemetryActivationObserver } = await vite.ssrLoadModule("/src/telemetry-activation-observation.ts");
  const events = [];
  let now = Date.parse("2026-10-11T12:00:00.000Z");
  const observe = createTelemetryActivationObserver(event => events.push(event), () => now += 5);
  const secretResult = { generationId: "synthetic-private-generation", participantId: "synthetic-private-owner",
    token: "synthetic-private-token", replay: false };
  assert.equal(await observe("v1.1", async () => secretResult), secretResult);
  await observe("v1.1", async () => ({ ...secretResult, replay: true }));
  await observe("v1.2", async () => ({ ...secretResult, replay: true, unchanged: true }));
  const refused = new errors.ApiError(409, "TELEMETRY_COMPATIBILITY_PROOF_UNAVAILABLE");
  await assert.rejects(observe("v1.2", async () => { throw refused; }), error => error === refused);
  const unsafe = Object.assign(new Error("synthetic-private-provider-message"), { code: "synthetic-private-code" });
  await assert.rejects(observe("v1.1", async () => { throw unsafe; }), error => error === unsafe);
  assert.deepEqual(events.map(event => event.outcome), ["activated", "replayed", "unchanged", "refused", "failed"]);
  assert.deepEqual(events.map(event => event.status), [201, 201, 201, 409, 500]);
  assert.deepEqual(events.map(event => event.code), [null, null, null,
    "TELEMETRY_COMPATIBILITY_PROOF_UNAVAILABLE", "ACTIVATION_UNAVAILABLE"]);
  for (const event of events) {
    assert.deepEqual(Object.keys(event).sort(), ["at", "code", "elapsedMs", "event", "failureStage", "outcome",
      "protocol", "refusalPhase", "status"]);
    assert.equal(event.elapsedMs, 5);
  }
  assert.deepEqual(events.map(event => event.refusalPhase), [null, null, null, null, null]);
  assert.deepEqual(events.map(event => event.failureStage), [null, null, null, null, null]);
  assert.equal(JSON.stringify(events).includes("synthetic-private"), false);
});

test("activation refusal phases are closed metadata and never change the public error response", async () => {
  const { createTelemetryActivationObserver, markTelemetryActivationRefusalPhase } =
    await vite.ssrLoadModule("/src/telemetry-activation-observation.ts");
  const phases = ["rekey", "classification", "state", "session_closure", "closure"];
  const events = [];
  const observe = createTelemetryActivationObserver(event => events.push(event), () => Date.parse("2026-10-14T12:00:00Z"));
  for (const phase of phases) {
    const error = new errors.ApiError(409, "TELEMETRY_MANIFEST_CONFLICT", {
      publicDetails: { reason: "synthetic-closed-reason" }, responseHeaders: { "retry-after": "30" },
    });
    const plain = new errors.ApiError(409, "TELEMETRY_MANIFEST_CONFLICT", {
      publicDetails: { reason: "synthetic-closed-reason" }, responseHeaders: { "retry-after": "30" },
    });
    assert.equal(markTelemetryActivationRefusalPhase(error, phase), error);
    assert.equal(markTelemetryActivationRefusalPhase(error, "synthetic-private-phase"), error,
      "an invalid or later phase cannot replace the first closed tag");
    await assert.rejects(observe("v1.2", async () => { throw error; }), actual => actual === error);
    const [actualResponse, expectedResponse] = [errors.errorResponse(error, REQUEST_ID), errors.errorResponse(plain, REQUEST_ID)];
    assert.equal(actualResponse.status, expectedResponse.status);
    assert.deepEqual([...actualResponse.headers], [...expectedResponse.headers]);
    assert.equal(await actualResponse.text(), await expectedResponse.text());
  }
  assert.deepEqual(events.map(event => event.refusalPhase), phases);
  for (const event of events) {
    assert.deepEqual(Object.keys(event).sort(), ["at", "code", "elapsedMs", "event", "failureStage", "outcome",
      "protocol", "refusalPhase", "status"]);
    assert.equal(event.status, 409);
    assert.equal(event.code, "TELEMETRY_MANIFEST_CONFLICT");
  }

  const forged = new errors.ApiError(409, "TELEMETRY_MANIFEST_CONFLICT");
  Object.defineProperty(forged, "refusalPhase", { get() { throw new Error("synthetic-private-getter"); } });
  markTelemetryActivationRefusalPhase(forged, "synthetic-private-phase");
  await assert.rejects(observe("v1.2", async () => { throw forged; }), error => error === forged);
  const hostile = new errors.ApiError(409, "TELEMETRY_MANIFEST_CONFLICT");
  markTelemetryActivationRefusalPhase(hostile, "state");
  Object.defineProperty(hostile, "status", { get() { throw new Error("synthetic-private-status"); } });
  Object.defineProperty(hostile, "code", { get() { throw new Error("synthetic-private-code"); } });
  await assert.rejects(observe("v1.2", async () => { throw hostile; }), error => error === hostile);
  assert.equal(events.at(-2).refusalPhase, null);
  assert.deepEqual({ status: events.at(-1).status, code: events.at(-1).code, phase: events.at(-1).refusalPhase },
    { status: 500, code: "ACTIVATION_UNAVAILABLE", phase: null });
  const unavailable = new errors.ApiError(503, "BACKEND_STORAGE_UNAVAILABLE");
  markTelemetryActivationRefusalPhase(unavailable, "state");
  await assert.rejects(observe("v1.2", async () => { throw unavailable; }), error => error === unavailable);
  assert.equal(events.at(-1).outcome, "failed");
  assert.equal(events.at(-1).refusalPhase, null);
  const taggedV11 = new errors.ApiError(409, "TELEMETRY_MANIFEST_CONFLICT");
  markTelemetryActivationRefusalPhase(taggedV11, "state");
  await assert.rejects(observe("v1.1", async () => { throw taggedV11; }), error => error === taggedV11);
  assert.equal(events.at(-1).refusalPhase, null);
  const nonApi = Object.assign(new Error("synthetic-private-non-api"), { refusalPhase: "state" });
  assert.equal(markTelemetryActivationRefusalPhase(nonApi, "state"), nonApi);
  await assert.rejects(observe("v1.2", async () => { throw nonApi; }), error => error === nonApi);
  assert.equal(events.at(-1).refusalPhase, null);
  assert.equal(JSON.stringify(events).includes("synthetic-private"), false);
});

test("activation failure stages are closed, private v1.2 failed metadata", async () => {
  const { createTelemetryActivationObserver, markTelemetryActivationFailureStage,
    TELEMETRY_ACTIVATION_FAILURE_STAGES } = await vite.ssrLoadModule("/src/telemetry-activation-observation.ts");
  const events = [];
  const observe = createTelemetryActivationObserver(event => events.push(event), () => Date.parse("2026-10-15T12:00:00Z"));
  for (const stage of TELEMETRY_ACTIVATION_FAILURE_STAGES) {
    const error = new errors.ApiError(503, "BACKEND_STORAGE_UNAVAILABLE", {
      publicDetails: { reason: "synthetic-private-error-detail" },
    });
    assert.equal(markTelemetryActivationFailureStage(error, stage), error);
    assert.equal(markTelemetryActivationFailureStage(error, "synthetic-private-stage"), error,
      "unknown stages cannot replace a first valid tag");
    await assert.rejects(observe("v1.2", async () => { throw error; }), actual => actual === error);
    assert.equal(events.at(-1).failureStage, stage);
    assert.equal(JSON.stringify(events.at(-1)).includes("synthetic-private"), false);
    assert.deepEqual(Object.keys(events.at(-1)).sort(), ["at", "code", "elapsedMs", "event", "failureStage",
      "outcome", "protocol", "refusalPhase", "status"]);
  }
  const untagged = new errors.ApiError(503, "BACKEND_STORAGE_UNAVAILABLE");
  markTelemetryActivationFailureStage(untagged, "not-a-stage");
  await assert.rejects(observe("v1.2", async () => { throw untagged; }), error => error === untagged);
  assert.equal(events.at(-1).failureStage, null);

  const invalidStatus = new errors.ApiError(Number.NaN, "BACKEND_STORAGE_UNAVAILABLE");
  markTelemetryActivationFailureStage(invalidStatus, "candidate_ctas");
  await assert.rejects(observe("v1.2", async () => { throw invalidStatus; }), error => error === invalidStatus);
  assert.equal(events.at(-1).failureStage, null, "fallback status cannot validate an invalid status value");
  const unknownCode = new errors.ApiError(503, "synthetic-private-code");
  markTelemetryActivationFailureStage(unknownCode, "candidate_ctas");
  await assert.rejects(observe("v1.2", async () => { throw unknownCode; }), error => error === unknownCode);
  assert.equal(events.at(-1).failureStage, null, "unknown error codes cannot carry diagnostic stages");

  const hostile = new errors.ApiError(503, "BACKEND_STORAGE_UNAVAILABLE");
  markTelemetryActivationFailureStage(hostile, "candidate_ctas");
  Object.defineProperty(hostile, "status", { get() { throw new Error("synthetic-private-status-getter"); } });
  await assert.rejects(observe("v1.2", async () => { throw hostile; }), error => error === hostile);
  assert.equal(events.at(-1).failureStage, null, "a hostile error getter suppresses stage metadata");

  const refusal = new errors.ApiError(409, "TELEMETRY_MANIFEST_CONFLICT");
  markTelemetryActivationFailureStage(refusal, "source_11_analyze");
  await assert.rejects(observe("v1.2", async () => { throw refusal; }), error => error === refusal);
  assert.equal(events.at(-1).failureStage, null, "refusals remain untagged");
  const v11 = new errors.ApiError(503, "BACKEND_STORAGE_UNAVAILABLE");
  markTelemetryActivationFailureStage(v11, "candidate_ctas");
  await assert.rejects(observe("v1.1", async () => { throw v11; }), error => error === v11);
  assert.equal(events.at(-1).failureStage, null, "v1.1 stays unchanged");
  const replay = await observe("v1.2", async () => ({ replay: true }));
  assert.equal(replay.replay, true);
  assert.equal(events.at(-1).outcome, "replayed");
  assert.equal(events.at(-1).failureStage, null, "successful replay stays untagged");
  assert.equal(JSON.stringify(events).includes("synthetic-private"), false);
});

test("classification proof reports the precise rejected query stage and rethrows the same error", async () => {
  const { preparePostgresClassificationActivation } = await vite.ssrLoadModule("/src/postgres-classification-activation.ts");
  const input = {
    participantId: "synthetic-participant", deviceId: "synthetic-device", format: 12,
    previousGenerationId: null, generationId: "synthetic-generation", predecessorTokenHash: "a".repeat(64),
    inputRevision: 1, manifestDigest: "b".repeat(64), days: [], predecessorDays: [],
  };
  // Both the head lock and the bound-day check must retain their format's
  // failure stage even when other proof queries are added or reordered.
  const headLock = format => text => text.includes(`telemetry_v${format}_domain_heads`) && text.includes("FOR UPDATE");
  const manifestCheck = format => text => text.includes("WITH bound_days") && text.includes(`telemetry_v${format}_day_manifests`);
  const failures = [
    ["manifest_integrity_11", headLock(11)],
    ["manifest_integrity_11", manifestCheck(11)],
    ["manifest_integrity_12", headLock(12)],
    ["manifest_integrity_12", manifestCheck(12)],
    ["activation_ownership", (text) => text.includes("storage_v11_owner_links")],
    ["work_mem_read", (text) => text === "SELECT current_setting('work_mem') AS setting"],
    ["work_mem_apply", (text, values) => text.includes("set_config('work_mem'") && values?.[0] === "64MB"],
    ["candidate_ctas", (text) => text.startsWith("CREATE TEMP TABLE") && text.includes("classification_candidate")],
    ["candidate_analyze", (text) => text.startsWith("ANALYZE") && text.includes("classification_candidate")],
    ["source_10_ctas", (text) => text.startsWith("CREATE TEMP TABLE") && text.includes("classification_source_10")],
    ["source_10_analyze", (text) => text.startsWith("ANALYZE") && text.includes("classification_source_10")],
    ["source_11_ctas", (text) => text.startsWith("CREATE TEMP TABLE") && text.includes("classification_source_11")],
    ["source_11_analyze", (text) => text.startsWith("ANALYZE") && text.includes("classification_source_11")],
    ["source_12_ctas", (text) => text.startsWith("CREATE TEMP TABLE") && text.includes("classification_source_12")],
    ["source_12_analyze", (text) => text.startsWith("ANALYZE") && text.includes("classification_source_12")],
    ["rekey_scope", (text) => text.includes("SELECT DISTINCT retained.device_id")],
    ["rekey_planner_read", (text, values) => text.includes("current_setting($1)") && values?.[0] === "enable_nestloop"],
    ["rekey_planner_disable", (text, values) => text.includes("set_config('enable_nestloop'") && values?.[0] === "off"],
    ["rekey_pairs_ctas", (text) => text.startsWith("CREATE TEMP TABLE") && text.includes("classification_rekey_twins")],
    ["rekey_nestloop_restore", (text, values) => text.includes("set_config('enable_nestloop'") && values?.[0] === "on"],
    ["pair_foreign_10_ctas", (text) => text.startsWith("CREATE TEMP TABLE") && text.includes("classification_foreign_10")],
    ["pair_foreign_10_index", (text) => text.startsWith("CREATE INDEX") && text.includes("classification_foreign_10")],
    ["pair_foreign_page", (text) => text.includes("SELECT pair.before_id") && text.includes("classification_foreign_10")],
    ["pair_exact_10_ctas", (text) => text.startsWith("CREATE TEMP TABLE") && text.includes("classification_exact_10")],
    ["pair_exact_10_index", (text) => text.startsWith("CREATE INDEX") && text.includes("classification_exact_10")],
    ["pair_exact_page", (text) => text.includes("SELECT pair.before_id") && text.includes("classification_exact_10")],
    ["session_closure_link_page", (text) => text.includes("SELECT DISTINCT after_record_id AS id")],
    ["work_cleanup", (text) => text.startsWith("DROP TABLE")],
    ["work_mem_restore", (text, values) => text.includes("set_config('work_mem'") && values?.[0] === "4MB"],
  ];

  for (const [expectedStage, matches] of failures) {
    const originalError = Object.assign(new Error("synthetic-private-driver-message"), { code: "57014" });
    let actualStage = null;
    const client = {
      async query(text, values) {
        if (matches(text, values)) throw originalError;
        if (text === "SELECT current_setting('work_mem') AS setting") return { rows: [{ setting: "4MB" }], rowCount: 1 };
        if (text.includes("current_setting($1)") && values?.[0] === "enable_nestloop") return { rows: [{ setting: "on" }], rowCount: 1 };
        if (text.startsWith('CREATE TEMP TABLE pg_temp."classification_candidate"')) return { rows: [], rowCount: 1 };
        return { rows: [], rowCount: 0 };
      },
      release() {},
    };
    let caughtError;
    try {
      await preparePostgresClassificationActivation(client, "synthetic_schema", input,
        stage => { actualStage = stage; });
    } catch (error) { caughtError = error; }
    assert.equal(caughtError, originalError, expectedStage);
    assert.equal(actualStage, expectedStage, `${expectedStage}: stage belongs to the rejected query`);
  }

  const firstError = Object.assign(new Error("synthetic-private-first"), { code: "57014" });
  const secondError = Object.assign(new Error("synthetic-private-second"), { code: "57014" });
  const rejectManifest = (format, error) => {
    const matches = manifestCheck(format);
    return { stage: null, client: { async query(text) {
      if (matches(text)) throw error;
      return { rows: [], rowCount: 0 };
    }, release() {} } };
  };
  const first = rejectManifest(11, firstError);
  const second = rejectManifest(12, secondError);
  const results = await Promise.allSettled([
    preparePostgresClassificationActivation(first.client, "synthetic_schema", input, stage => { first.stage = stage; }),
    preparePostgresClassificationActivation(second.client, "synthetic_schema", input, stage => { second.stage = stage; }),
  ]);
  assert.equal(results[0].status, "rejected");
  assert.equal(results[0].reason, firstError);
  assert.equal(first.stage, "manifest_integrity_11");
  assert.equal(results[1].status, "rejected");
  assert.equal(results[1].reason, secondError);
  assert.equal(second.stage, "manifest_integrity_12");
});

test("a rejected v1.2 authority query is reported as preflight, without exposing driver details", async () => {
  const contract = await vite.ssrLoadModule("@app-usagemonitor/telemetry-contract");
  const crypto = await vite.ssrLoadModule("/src/crypto.ts");
  const { createPostgresTypedV12Domain } = await vite.ssrLoadModule("/src/postgres-typed-v12-domain.ts");
  const { createTelemetryActivationObserver } = await vite.ssrLoadModule("/src/telemetry-activation-observation.ts");
  const day = "2026-10-14";
  const now = Date.parse(`${day}T12:00:00.000Z`);
  const manifest = {
    schemaVersion: "telemetry-domain-manifest-v1.2",
    fromDay: day,
    throughDay: day,
    predecessor: { token: "11111111-1111-4111-8111-111111111111", previousGenerationId: null,
      legacyFingerprint: "a".repeat(64) },
    days: [{ day, manifestId: "22222222-2222-4222-8222-222222222222", manifestDigest: "b".repeat(64) }],
    manifestDigest: "0".repeat(64),
  };
  manifest.manifestDigest = await crypto.sha256Hex(contract.telemetryV12DomainManifestDigestInput(manifest));
  const driverError = Object.assign(new Error("synthetic-private-driver-detail"), { code: "57014" });
  const client = {
    async query(sql) {
      if (sql.startsWith("SELECT d.id, d.manifest_digest")) return { rows: [], rowCount: 0 };
      if (sql.startsWith("SELECT ") && !sql.startsWith("SELECT set_config")) throw driverError;
      return { rows: [], rowCount: 0 };
    },
    release() {},
  };
  const domain = createPostgresTypedV12Domain({ async connect() { return client; } },
    { schema: { primarySchema: "synthetic_schema" } });
  const events = [];
  const observe = createTelemetryActivationObserver(event => events.push(event), () => now);
  await assert.rejects(observe("v1.2", () => domain.activate({ participantId: "synthetic-participant",
    deviceId: "synthetic-device" }, manifest, now)), error =>
    error?.status === 503 && error?.code === "BACKEND_STORAGE_UNAVAILABLE");
  assert.equal(events.length, 1);
  assert.equal(events[0].failureStage, "activation_preflight");
  assert.equal(JSON.stringify(events).includes("synthetic-private"), false);
});

test("v1.2 failure stages follow the terminal transaction lifecycle and replay remains successful", async () => {
  const contract = await vite.ssrLoadModule("@app-usagemonitor/telemetry-contract");
  const crypto = await vite.ssrLoadModule("/src/crypto.ts");
  const constants = await vite.ssrLoadModule("/src/constants.ts");
  const { createPostgresTypedV12Domain } = await vite.ssrLoadModule("/src/postgres-typed-v12-domain.ts");
  const { createTelemetryActivationObserver } = await vite.ssrLoadModule("/src/telemetry-activation-observation.ts");
  const day = "2026-10-14";
  const now = Date.parse(`${day}T12:00:00.000Z`);
  const manifest = {
    schemaVersion: "telemetry-domain-manifest-v1.2",
    fromDay: day,
    throughDay: day,
    predecessor: { token: "11111111-1111-4111-8111-111111111111", previousGenerationId: null,
      legacyFingerprint: "a".repeat(64) },
    days: [{ day, manifestId: "22222222-2222-4222-8222-222222222222", manifestDigest: "b".repeat(64) }],
    manifestDigest: "0".repeat(64),
  };
  manifest.manifestDigest = await crypto.sha256Hex(contract.telemetryV12DomainManifestDigestInput(manifest));
  const activeRow = { id: "synthetic-generation", manifest_digest: manifest.manifestDigest,
    from_day: day, through_day: day };
  const versions = {
    schema_version: contract.TELEMETRY_V12_CONTRIBUTION_SCHEMA_VERSION,
    envelope_schema_version: contract.TELEMETRY_V12_ENVELOPE_SCHEMA_VERSION,
    field_dictionary_version: contract.TELEMETRY_V12_FIELD_DICTIONARY_VERSION,
    privacy_contract_version: contract.TELEMETRY_V12_PRIVACY_CONTRACT_VERSION,
    state: "active", policy_revision: 1, max_day_chunks: contract.MAX_TELEMETRY_V12_DAY_CHUNKS,
    max_chunk_records: contract.MAX_TELEMETRY_V12_CHUNK_RECORDS,
    max_day_bytes: contract.MAX_TELEMETRY_V12_DAY_CANONICAL_BYTES, legacy_state: "active",
  };
  const authority = {
    owner_kind: "social", participant_consent_version: constants.TELEMETRY_CONSENT_VERSION,
    participant_state: "active", authority_kind: "social", device_state: "active",
    device_expires_at: new Date(now + 60_000), enrollment_device_id: null,
  };
  const capability = {
    state: "accepted", telemetry_schema_version: contract.TELEMETRY_V12_CONTRIBUTION_SCHEMA_VERSION,
    field_dictionary_version: contract.TELEMETRY_V12_FIELD_DICTIONARY_VERSION,
    privacy_contract_version: contract.TELEMETRY_V12_PRIVACY_CONTRACT_VERSION,
  };
  const trigger = Object.assign(new Error("synthetic-private-driver-detail"), { code: "57014" });

  async function runScenario(scenario) {
    let connections = 0;
    const replayClockReads = [];
    const makeClient = (main) => ({
      async query(sql, values) {
        if (main && scenario === "begin" && sql === "BEGIN") throw trigger;
        if (main && (scenario === "rollback" || scenario === "release")
            && sql.includes("SELECT typed.schema_version")) throw trigger;
        if (main && (scenario === "commit" || scenario === "commit_replay") && sql === "COMMIT") throw trigger;
        if (sql === "SELECT clock_timestamp() AS now") {
          replayClockReads.push(main ? "original" : "readback");
          return { rows: [{ now: new Date(now + replayClockReads.length) }], rowCount: 1 };
        }
        if (sql.startsWith("SELECT typed.schema_version")) return { rows: [versions], rowCount: 1 };
        if (sql.startsWith("SELECT v.revision AS input_revision")) {
          assert.match(sql, /FOR UPDATE OF v/u);
          return { rows: [{ input_revision: "7" }], rowCount: 1 };
        }
        if (sql.startsWith("SELECT h.generation_id, d.manifest_digest")) {
          const visible = scenario === "commit_replay" || (main && scenario === "commit");
          return { rows: [{ generation_id: visible ? activeRow.id : null,
            manifest_digest: visible ? activeRow.manifest_digest : null }], rowCount: 1 };
        }
        if (sql.includes("FROM \"synthetic_schema\".\"participants\"")) return { rows: [authority], rowCount: 1 };
        if (sql.includes("telemetry_v12_device_capabilities")) return { rows: [capability], rowCount: 1 };
        if (sql.startsWith("SELECT d.id, d.manifest_digest")) {
          assert.deepEqual(values, ["synthetic-participant", "synthetic-device", manifest.manifestDigest,
            activeRow.id, 7, day, day, contract.canonicalTelemetryV12Json(manifest.days)]);
          assert.match(sql, /FOR SHARE OF h, d/u);
          if (main && (scenario === "commit" || scenario === "commit_replay")) {
            return { rows: [activeRow], rowCount: 1 };
          }
          if (!main && scenario === "commit_replay") return { rows: [activeRow], rowCount: 1 };
          return { rows: [], rowCount: 0 };
        }
        if (sql === "ROLLBACK" && main && scenario === "rollback") throw trigger;
        return { rows: [], rowCount: 0 };
      },
      release() {
        if (main && scenario === "release") throw new Error("synthetic-private-release-detail");
      },
    });
    const pool = {
      async connect() {
        connections += 1;
        if (scenario === "connect" && connections === 1) throw trigger;
        return makeClient(connections === 1);
      },
    };
    const domain = createPostgresTypedV12Domain(pool, { schema: { primarySchema: "synthetic_schema" } });
    const events = [];
    const observe = createTelemetryActivationObserver(event => events.push(event), () => now);
    const activate = () => domain.activate({ participantId: "synthetic-participant",
      deviceId: "synthetic-device" }, manifest, now);
    if (scenario === "commit_replay") {
      const result = await observe("v1.2", activate);
      assert.equal(result.replay, true);
      assert.equal(connections, 2, "a failed commit requires fresh authorized readback");
      assert.deepEqual(replayClockReads, ["original", "readback"],
        "each replay must recheck current database time under its own lock");
      assert.equal(events.length, 1);
      assert.equal(events[0].outcome, "replayed");
      assert.equal(events[0].failureStage, null, "a recovered commit error is a successful replay, not a failure stage");
      return;
    }
    let routedError;
    await assert.rejects(observe("v1.2", activate), error => {
      routedError = error;
      return error?.status === 503 && error?.code === "BACKEND_STORAGE_UNAVAILABLE";
    });
    assert.equal(events.length, 1);
    assert.equal(events[0].outcome, "failed");
    assert.equal(events[0].failureStage, {
      connect: null,
      begin: "transaction_setup",
      commit: "transaction_finalization",
      rollback: "transaction_rollback",
      release: "transaction_release",
    }[scenario]);
    const safeError = new errors.ApiError(503, "BACKEND_STORAGE_UNAVAILABLE");
    const [actualResponse, expectedResponse] = [errors.errorResponse(routedError, REQUEST_ID),
      errors.errorResponse(safeError, REQUEST_ID)];
    assert.equal(actualResponse.status, expectedResponse.status);
    assert.deepEqual([...actualResponse.headers], [...expectedResponse.headers]);
    assert.equal(await actualResponse.text(), await expectedResponse.text());
    assert.equal(JSON.stringify(events).includes("synthetic-private"), false);
  }

  for (const scenario of ["connect", "begin", "commit", "rollback", "release", "commit_replay"]) {
    await runScenario(scenario);
  }
});

test("a v1.2 predecessor-state refusal reaches the aggregate observer with its routed phase", async () => {
  const contract = await vite.ssrLoadModule("@app-usagemonitor/telemetry-contract");
  const crypto = await vite.ssrLoadModule("/src/crypto.ts");
  const constants = await vite.ssrLoadModule("/src/constants.ts");
  const { createPostgresTypedV12Domain } = await vite.ssrLoadModule("/src/postgres-typed-v12-domain.ts");
  const { createTelemetryActivationObserver } = await vite.ssrLoadModule("/src/telemetry-activation-observation.ts");
  const day = "2026-10-14";
  const now = Date.parse(`${day}T12:00:00.000Z`);
  const manifest = {
    schemaVersion: "telemetry-domain-manifest-v1.2",
    fromDay: day,
    throughDay: day,
    predecessor: { token: "11111111-1111-4111-8111-111111111111", previousGenerationId: null,
      legacyFingerprint: "a".repeat(64) },
    days: [{ day, manifestId: "22222222-2222-4222-8222-222222222222", manifestDigest: "b".repeat(64) }],
    manifestDigest: "0".repeat(64),
  };
  manifest.manifestDigest = await crypto.sha256Hex(contract.telemetryV12DomainManifestDigestInput(manifest));
  const versions = {
    schema_version: contract.TELEMETRY_V12_CONTRIBUTION_SCHEMA_VERSION,
    envelope_schema_version: contract.TELEMETRY_V12_ENVELOPE_SCHEMA_VERSION,
    field_dictionary_version: contract.TELEMETRY_V12_FIELD_DICTIONARY_VERSION,
    privacy_contract_version: contract.TELEMETRY_V12_PRIVACY_CONTRACT_VERSION,
    state: "active", policy_revision: 1, max_day_chunks: contract.MAX_TELEMETRY_V12_DAY_CHUNKS,
    max_chunk_records: contract.MAX_TELEMETRY_V12_CHUNK_RECORDS,
    max_day_bytes: contract.MAX_TELEMETRY_V12_DAY_CANONICAL_BYTES, legacy_state: "active",
  };
  const client = {
    async query(sql) {
      if (sql.startsWith("SELECT typed.schema_version")) return { rows: [versions], rowCount: 1 };
      if (sql.startsWith("SELECT v.revision AS input_revision")) {
        assert.match(sql, /FOR UPDATE OF v/u);
        return { rows: [{ input_revision: "7" }], rowCount: 1 };
      }
      if (sql.startsWith("SELECT h.generation_id, d.manifest_digest")) {
        return { rows: [{ generation_id: null, manifest_digest: null }], rowCount: 1 };
      }
      if (sql.includes("FROM \"synthetic_schema\".\"participants\"")) return { rows: [{
        owner_kind: "social", participant_consent_version: constants.TELEMETRY_CONSENT_VERSION,
        participant_state: "active", authority_kind: "social", device_state: "active",
        device_expires_at: new Date(now + 60_000), enrollment_device_id: null,
      }], rowCount: 1 };
      if (sql.includes("telemetry_v12_device_capabilities")) return { rows: [{ state: "accepted",
        telemetry_schema_version: contract.TELEMETRY_V12_CONTRIBUTION_SCHEMA_VERSION,
        field_dictionary_version: contract.TELEMETRY_V12_FIELD_DICTIONARY_VERSION,
        privacy_contract_version: contract.TELEMETRY_V12_PRIVACY_CONTRACT_VERSION }], rowCount: 1 };
      if (sql.includes("telemetry_v12_domain_heads") && sql.includes("telemetry_v12_domains")) {
        return { rows: [], rowCount: 0 };
      }
      if (sql.includes("telemetry_v12_domain_predecessors") && sql.includes("FOR UPDATE")) {
        return { rows: [], rowCount: 0 };
      }
      if (sql.includes("clock_timestamp()")) return { rows: [{ now: new Date(now) }], rowCount: 1 };
      return { rows: [], rowCount: 0 };
    },
    release() {},
  };
  const pool = { async connect() { return client; } };
  const domain = createPostgresTypedV12Domain(pool, { schema: { primarySchema: "synthetic_schema" } });
  const events = [];
  const observe = createTelemetryActivationObserver(event => events.push(event), () => now);
  await assert.rejects(observe("v1.2", () => domain.activate({ participantId: "synthetic-participant",
    deviceId: "synthetic-device" }, manifest, now)), error =>
    error?.status === 409 && error?.code === "TELEMETRY_MANIFEST_CONFLICT");
  assert.equal(events.length, 1);
  assert.equal(events[0].refusalPhase, "state");
  assert.equal(events[0].code, "TELEMETRY_MANIFEST_CONFLICT");
  assert.equal(JSON.stringify(events).includes("synthetic-participant"), false);
});

test("a broken or stalled observation sink cannot change activation or failure", async () => {
  const { createTelemetryActivationObserver } = await vite.ssrLoadModule("/src/telemetry-activation-observation.ts");
  const value = { replay: false };
  for (const log of [() => { throw new Error("synthetic"); }, () => Promise.reject(new Error("synthetic")),
    () => new Promise(() => {})]) {
    const observe = createTelemetryActivationObserver(log);
    assert.equal(await observe("v1.1", async () => value), value);
    const error = new errors.ApiError(503, "BACKEND_STORAGE_UNAVAILABLE");
    await assert.rejects(observe("v1.2", async () => { throw error; }), actual => actual === error);
  }
});

test("upload stage observations count success and refusal without reading bodies or logging unknown routes", async () => {
  const { createTelemetryRequestObserver } = await vite.ssrLoadModule("/src/telemetry-activation-observation.ts");
  const events = [];
  let now = Date.parse("2026-10-11T12:00:00.000Z");
  const observe = createTelemetryRequestObserver(event => events.push(event), () => now += 10);
  for (const status of [201, 409, 429, 503]) {
    const response = new Response("synthetic-private-body", { status });
    assert.equal(await observe("telemetry_v11_day_manifests", async () => response), response);
    assert.equal(response.bodyUsed, false);
  }
  await observe("synthetic-private-unrecognised-route", async () => new Response("synthetic-private-body"));
  assert.equal(events.length, 4);
  assert.deepEqual(events.map(event => event.status), [201, 409, 429, 503]);
  for (const event of events) {
    assert.deepEqual(Object.keys(event).sort(), ["at", "elapsedMs", "event", "operation", "status"]);
    assert.equal(event.elapsedMs, 10);
  }
  assert.equal(JSON.stringify(events).includes("synthetic-private"), false);
  const broken = createTelemetryRequestObserver(() => { throw new Error("synthetic"); });
  assert.equal((await broken("contributions", async () => new Response(null, { status: 201 }))).status, 201);
});

function proof(bucket) {
  return JSON.stringify({ bucket, bucketGeneration: "1700000000000001", bucketMetageneration: "1",
    softDeleteRetentionDurationSeconds: "0" });
}

function envelopeKeys(kid) {
  return {
    ENVELOPE_PUBLIC_JWK: JSON.stringify({ kty: "RSA", kid, n: "synthetic-modulus", e: "AQAB" }),
    ENVELOPE_PRIVATE_JWK: JSON.stringify({ kty: "RSA", kid, n: "synthetic-modulus", e: "AQAB", d: "synthetic-d" }),
  };
}

const SECRETS = Object.freeze({
  IDENTITY_LINK_SECRET: "synthetic-identity-link-secret-value-0000000001",
  POSTGRES_RATE_LIMIT_SECRET: "synthetic-rate-limit-secret-value-00000000002",
});

function productionEnv(overrides = {}) {
  return {
    HOST_MODE: "production",
    HOST: "0.0.0.0",
    PORT: "8080",
    K_SERVICE: "tibotattle-origin",
    HOST_ORIGIN: RUN_APP_ORIGIN,
    PUBLIC_ORIGIN: "https://tibotattle.com",
    EDGE_ORIGIN_MODE: "cloudflare-worker-iam",
    EDGE_ORIGIN_AUDIENCE: AUDIENCE,
    EDGE_INVOKER_SERVICE_ACCOUNT: INVOKER,
    EDGE_ORIGIN_VERIFIER_SERVICE_ACCOUNTS: VERIFIER,
    DEPLOYMENT_SOURCE_COMMIT: COMMIT,
    TELEMETRY_STORAGE_NAMESPACE: "synthetic-namespace",
    PRIMARY_INSTANCE_CONNECTION_NAME: "synthetic-project:us-east1:origin-primary",
    PRIMARY_DATABASE: "origin_primary",
    PRIMARY_SCHEMA: "origin_primary",
    POSTGRES_IAM_USER: "origin-runtime@synthetic-project.iam",
    GCS_BUCKET_NAME: "synthetic-origin-quarantine",
    GCS_QUARANTINE_BUCKET_HISTORY_PROOF: proof("synthetic-origin-quarantine"),
    ...envelopeKeys("key:synthetic-production-host"),
    ...SECRETS,
    ...overrides,
  };
}

function stagingEnv(overrides = {}) {
  return productionEnv({
    HOST_MODE: "staging",
    K_SERVICE: "tibotattle-staging-origin",
    HOST_ORIGIN: "https://tibotattle-staging-origin-abc123def4-ue.a.run.app",
    PUBLIC_ORIGIN: "https://staging.synthetic.example",
    ADMIN_HOST_ORIGIN: "https://admin.staging.synthetic.example",
    TELEMETRY_STORAGE_NAMESPACE: "synthetic-staging-namespace",
    PRIMARY_INSTANCE_CONNECTION_NAME: "synthetic-project:us-east1:origin-staging-primary",
    GCS_BUCKET_NAME: "synthetic-staging-quarantine",
    GCS_QUARANTINE_BUCKET_HISTORY_PROOF: proof("synthetic-staging-quarantine"),
    ACCESS_TEAM_DOMAIN: "synthetic.cloudflareaccess.com",
    ACCESS_AUD: "a".repeat(64),
    ACCESS_ADMIN_EMAIL: "owner@synthetic.example",
    IDENTITY_LINK_SECRET_VERSION: "staging-v1",
    GOOGLE_OIDC_CLIENT_ID: "123456789012-syntheticstaging.apps.googleusercontent.com",
    ...envelopeKeys("key:synthetic-staging-host"),
    ...overrides,
  });
}

/** Injected seams that record every construction and never reach a network. */
function dependencies({ factory } = {}) {
  const calls = [];
  const pools = [];
  return {
    calls,
    pools,
    dependencies: {
      createOriginCatalogBinding() {
        return { async start() {}, snapshot: () => compiledCatalogSnapshot, requestRefresh() {}, close() {} };
      },
      createConnector() {
        calls.push("connector");
        return { close() { calls.push("connector-closed"); } };
      },
      async createIamPool(options) {
        calls.push(`pool:${options.applicationName}:${options.max}`);
        const pool = {
          options,
          async connect() { throw new Error("no connection in the offline check"); },
          async end() { calls.push(`pool-end:${options.applicationName}`); },
        };
        pools.push(pool);
        return pool;
      },
      async createGoogleAccessTokenProvider() {
        calls.push("token-provider");
        return async () => "synthetic-access-token";
      },
      createGcsQuarantineObjectStore(bucket, _token, _fetch, _timeout, historyProof) {
        calls.push(`object-store:${bucket}:${historyProof?.bucket}`);
        return { async head() { return null; }, async put() {}, async delete() {} };
      },
      ...(factory === undefined ? {} : { createAnalyticsV2CommunityDailyRoute: factory }),
      logger: () => {},
    },
  };
}

async function refusedBefore(work, code, label) {
  await assert.rejects(work, (error) => {
    assert.equal(error?.code, code, label);
    return true;
  }, label);
}

function base64UrlJson(value) {
  return Buffer.from(JSON.stringify(value)).toString("base64url");
}

function token(overrides = {}) {
  const now = Math.floor(Date.now() / 1000);
  const payload = { aud: AUDIENCE, email: INVOKER, email_verified: true, exp: now + 3_000, iat: now - 60,
    iss: "https://accounts.google.com", sub: "100000000000000000000", ...overrides };
  return `Bearer ${base64UrlJson({ alg: "RS256", kid: "0".repeat(40), typ: "JWT" })}.${base64UrlJson(payload)}`
    + ".SIGNATURE_REMOVED_BY_GOOGLE";
}

function invokerRequest(path, { method = "GET", hostKind = "apex", headers = {} } = {}) {
  return new Request(`${RUN_APP_ORIGIN}${path}`, {
    method,
    headers: {
      "x-serverless-authorization": token(),
      "x-tibotattle-edge-host": hostKind,
      "x-tibotattle-edge-request-id": REQUEST_ID,
      ...headers,
    },
  });
}

test("constants: the composition root's owner answers", () => {
  assert.deepEqual({ ...host.PRODUCTION_HOST_MODES }, { production: "production", staging: "staging" });
  // OWN-17 was answered in round 12 (open with what is ported): ADMIN-R12
  // opens the production and staging admin host (OD-CR-3). The edge-test
  // rehearsal composes no admin family, so its admin host stays refused.
  assert.equal(host.PRODUCTION_ADMIN_HOST_POLICY, "chokepoint");
  assert.equal(host.EDGE_TEST_ADMIN_HOST_POLICY, "refuse");
  assert.equal(host.PRODUCTION_UNPORTED_RETRY_AFTER_SECONDS, null, "OD-CR-6 (iv)");
  assert.equal(host.PRODUCTION_STORAGE_GATE_TTL_MILLISECONDS, 0, "OD-ROLL / OD-CR-10");
  assert.deepEqual(Object.keys(host.createUploadIngressAuthority()).sort(),
    ["acquireLease", "assertConfiguration", "bodyReadPolicy", "releaseLease", "startHeartbeat"]);
});

test("the bind address: 0.0.0.0 only for a validated Cloud Run service, else 127.0.0.1", () => {
  const cfg = configuration.readProductionConfiguration(productionEnv(), "production");
  const env = (overrides) => ({ K_SERVICE: "tibotattle-origin", ...overrides });
  assert.equal(host.productionListenHost(env({ HOST: "0.0.0.0" }), cfg), "0.0.0.0");
  assert.equal(host.productionListenHost(env({ HOST: "127.0.0.1" }), cfg), "127.0.0.1");
  assert.equal(host.productionListenHost(env({}), cfg), "127.0.0.1", "unset binds loopback");
  assert.equal(host.productionListenHost(env({ HOST: "" }), cfg), "127.0.0.1");
  for (const [label, processEnv, configurationValue] of [
    ["another K_SERVICE", { HOST: "0.0.0.0", K_SERVICE: "other-service" }, cfg],
    ["no K_SERVICE", { HOST: "0.0.0.0" }, cfg],
    ["a job configuration", env({ HOST: "0.0.0.0" }), { deployment: { workload: { kind: "job", name: "tibotattle-origin" } },
      origins: cfg.origins }],
    ["a non-run.app host origin", env({ HOST: "0.0.0.0" }), { ...cfg,
      origins: { ...cfg.origins, host: "https://tibotattle.com" } }],
    ["no configuration", env({ HOST: "0.0.0.0" }), null],
    ["another address", env({ HOST: "10.0.0.1" }), cfg],
    ["localhost by name", env({ HOST: "localhost" }), cfg],
  ]) {
    assert.throws(() => host.productionListenHost(processEnv, configurationValue), { code: "HOST_INVALID" }, label);
  }
});

test("HOST_MODE production composes from CR-3: three primary pools, the production list, EP-6 in front", async () => {
  const seams = dependencies();
  const runtime = await host.createPostgresProductionRuntime({
    processEnv: productionEnv(), hostMode: "production", dependencies: seams.dependencies,
  });
  try {
    assert.deepEqual(seams.calls, [
      "connector",
      "pool:tibotattle-origin-data:3",
      "pool:tibotattle-origin-admission:4",
      "pool:tibotattle-origin-readiness:1",
      "token-provider",
      "object-store:synthetic-origin-quarantine:synthetic-origin-quarantine",
    ], "every pool on the primary, the store with CR-3's bucket birth proof (OD-2)");
    for (const pool of seams.pools) {
      assert.equal(pool.options.instanceConnectionName, "synthetic-project:us-east1:origin-primary");
      assert.equal(pool.options.database, "origin_primary");
      assert.equal(pool.options.user, "origin-runtime@synthetic-project.iam");
    }
    assert.equal(runtime.hostMode, "production");
    assert.equal(runtime.hostOrigin, RUN_APP_ORIGIN);
    assert.equal(runtime.listenHost, "0.0.0.0");
    assert.equal(runtime.listenPort, 8080);
    assert.equal(configuration.isProductionConfiguration(runtime.configuration), true);
    // Round 12 (ADMIN-R12): the default composition opens the admin host,
    // so the seven admin routes are ported beside the production list.
    assert.deepEqual([...runtime.registry.portedRouteIds].sort(), [
      ...composition.POSTGRES_PORTED_WORKER_ROUTE_IDS, ...composition.POSTGRES_ADMIN_HOST_ROUTE_IDS].sort());
    assert.deepEqual([...runtime.registry.unportedRouteIds], [...registry.RETIRED_ROUTE_IDS].sort());
    assert.equal(runtime.registry.portedRouteIds.length, 41, "scope 21, od-cr-1 9, admin 7, performance 4");
    for (const id of ["community_model_performance", "admin_performance_intake"]) {
      assert.equal(runtime.registry.resolve(id).disposition, "ported", id);
    }
    for (const id of registry.PERFORMANCE_ROUTE_IDS) {
      assert.equal(runtime.registry.resolve(id).disposition, "ported", id);
    }

    // A retired route: the closed 503 under the edge's request id, no
    // retry-after (OD-CR-6 iv), no-store, marked by EP-6. No storage is read.
    for (const [path, method] of [["/api/v1/me/export", "GET"], ["/api/v1/enroll", "POST"],
      ["/api/v1/identity/google/start", "POST"], ["/api/v1/identity/apple/start", "POST"],
      ["/api/v1/me/security-reset", "POST"],
      ["/api/v1/me/device-telemetry-performance-consents", "POST"]]) {
      const unported = await runtime.productionDispatch(invokerRequest(path, { method }));
      assert.equal(unported.status, 503, path);
      assert.deepEqual(await unported.json(), { error: { code: "POSTGRES_ROUTE_NOT_PORTED", requestId: REQUEST_ID } },
        path);
      assert.equal(unported.headers.get("retry-after"), null, path);
      assert.equal(unported.headers.get("cache-control"), "no-store", path);
      assert.equal(unported.headers.get("x-tibotattle-origin"), "1", path);
    }
    // Decision 1 (2026-10-10): the performance grant is the composed family
    // (routes/performance-telemetry.mjs): a session cookie is its first
    // refusal, 401 AUTH_INVALID, before any read. The rest of the sequence is
    // proved by routes/performance-telemetry.check.mjs and, over PostgreSQL,
    // postgres-production-host.spec.mjs and the E12 edge-origin-e2e spec.
    assert.equal(typeof runtime.registry.resolve("accountless_telemetry_performance_authorization").handler,
      "function");
    const performance = await runtime.productionDispatch(invokerRequest(
      "/api/v1/accountless/telemetry-performance-authorization",
      { method: "POST", headers: { cookie: "__Host-usage_monitor_session=synthetic" } }));
    assert.equal(performance.status, 401);
    assert.deepEqual(await performance.json(), { error: { code: "AUTH_INVALID", requestId: REQUEST_ID } });
    assert.equal(performance.headers.get("retry-after"), null);
    assert.equal(performance.headers.get("cache-control"), "no-store");
    assert.equal(performance.headers.get("x-tibotattle-origin"), "1");
    // The device routes reach their family too, never the uniform 503: with
    // no readable database (this offline check) the family's storage gate
    // answers 503 BACKEND_STORAGE_UNAVAILABLE first, as for every gated route.
    for (const [path, method] of [["/api/v1/device/telemetry/performance/capabilities", "GET"],
      ["/api/v1/device/telemetry/performance/reports", "GET"],
      ["/api/v1/device/telemetry/performance/reports", "POST"]]) {
      const gated = await runtime.productionDispatch(invokerRequest(path, { method }));
      assert.equal(gated.status, 503, path);
      assert.deepEqual(await gated.json(), { error: { code: "BACKEND_STORAGE_UNAVAILABLE", requestId: REQUEST_ID } },
        path);
      assert.equal(gated.headers.get("cache-control"), "no-store", path);
    }
    // The admin host now runs the Access chokepoint first: a forged assertion
    // is the Worker's 403, before any family or read.
    const admin = await runtime.productionDispatch(invokerRequest("/api/v1/admin/overview",
      { hostKind: "admin", headers: { "cf-access-jwt-assertion": "synthetic.access.jwt" } }));
    assert.equal(admin.status, 403);
    assert.equal((await admin.json()).error.code, "ACCESS_REQUIRED");
    // The seven admin ids are 404 on the apex.
    const apexAdmin = await runtime.productionDispatch(invokerRequest("/api/v1/admin/overview"));
    assert.equal(apexAdmin.status, 404);
    const apexIntake = await runtime.productionDispatch(invokerRequest("/api/v1/admin/performance-intake"));
    assert.equal(apexIntake.status, 404);
    // The public model-performance read passes the storage gate first: with
    // no database it is the gate's 503, never a family answer.
    const read = await runtime.productionDispatch(invokerRequest(
      "/api/v1/community/model-performance?period=7&speedMode=fast"));
    assert.equal(read.status, 503);
    assert.deepEqual(await read.json(), { error: { code: "BACKEND_STORAGE_UNAVAILABLE", requestId: REQUEST_ID } });
    assert.equal(read.headers.get("cache-control"), "no-store");
    // EP-6 refuses a stranger and a verifier off its read paths: the unmarked 421.
    const stranger = await runtime.productionDispatch(new Request(`${RUN_APP_ORIGIN}/api/health`, {
      headers: { "x-serverless-authorization": token({ email: "stranger@synthetic-project.iam.gserviceaccount.com" }) },
    }));
    assert.equal(stranger.status, 421);
    assert.equal(stranger.headers.get("x-tibotattle-origin"), null);
    const verifierWrite = await runtime.productionDispatch(new Request(`${RUN_APP_ORIGIN}/api/v1/contributions`, {
      method: "POST", body: "{}", headers: { "x-serverless-authorization": token({ email: VERIFIER }) },
    }));
    assert.equal(verifierWrite.status, 421);
  } finally {
    for (const pool of runtime.pools) await pool.end();
  }
});

for (const [source, task] of [
  ["../src/postgres-v11-evidence-adoption.ts", "createPostgresV11EvidenceAdoption"],
  ["../src/postgres-v12-owner-recovery.ts", "createPostgresV12OwnerRecovery"],
]) {
  test(`${task} receives the origin's live classification binding, including rollback`, async () => {
    const { server, cacheDir, drifted, loadSubstitute } = await hostWithSubstitute(source, `
      export let catalog;
      export function ${task}({ classificationCatalog }) {
        catalog = classificationCatalog;
        return async () => { throw new Error("unexpected maintenance execution"); };
      }
    `);
    let runtime;
    try {
      const seams = dependencies();
      let current = compiledCatalogSnapshot;
      seams.dependencies.createOriginCatalogBinding = () => ({
        async start() {}, snapshot: () => current, requestRefresh() {}, close() {},
      });
      runtime = await drifted.createPostgresProductionRuntime({
        processEnv: productionEnv(), hostMode: "production", dependencies: seams.dependencies,
      });
      const { catalog } = await loadSubstitute();
      const ids = () => [...catalog.catalogedCodexModelIds()];
      assert.deepEqual(ids(), [], "compiled intake remains v1");
      const signed = { codexModelIds: new Set(["gpt-synthetic-signed"]) };
      current = { status: "bound", current: signed };
      assert.deepEqual(ids(), ["gpt-synthetic-signed"], "a later pin takes effect without restart");
      current = { status: "compiled_fault", current: signed };
      assert.deepEqual(ids(), [], "faults cannot reuse a signed name");
      current = compiledCatalogSnapshot;
      assert.deepEqual(ids(), [], "rollback restores compiled intake");
    } finally {
      runtime?.catalogBinding.close();
      for (const pool of runtime?.pools ?? []) await pool.end();
      await server.close();
      await rm(cacheDir, { recursive: true, force: true });
    }
  });
}

test("catalog binding starts on the data pool and closes when startup is refused", async () => {
  const seams = dependencies();
  const events = [];
  seams.dependencies.createOriginCatalogBinding = ({ pool, channel }) => {
    assert.equal(pool, seams.pools[0]);
    assert.equal(channel, "production");
    return {
      snapshot: () => compiledCatalogSnapshot,
      requestRefresh() {},
      async start({ deadlineMs }) {
        assert.ok(Number.isSafeInteger(deadlineMs) && deadlineMs > 0);
        events.push("start");
        throw Object.assign(new Error("synthetic"), { code: "SYNTHETIC_CATALOG_START" });
      },
      close() { events.push("close"); },
    };
  };
  await assert.rejects(() => host.createPostgresProductionRuntime({
    processEnv: productionEnv(), hostMode: "production", dependencies: seams.dependencies,
  }));
  assert.deepEqual(events, ["start", "close"]);
  assert.ok(seams.calls.includes("pool-end:tibotattle-origin-data"));
});


test("OD-CR-3 'refuse' stays available to a caller that passes it: the admin host is the unported 503", async () => {
  const seams = dependencies();
  const runtime = await host.createPostgresProductionRuntime({
    processEnv: productionEnv(), hostMode: "production", adminHostPolicy: "refuse",
    dependencies: seams.dependencies,
  });
  try {
    assert.deepEqual([...runtime.registry.portedRouteIds], [...composition.POSTGRES_PORTED_WORKER_ROUTE_IDS]);
    for (const id of composition.POSTGRES_ADMIN_HOST_ROUTE_IDS) {
      assert.equal(runtime.registry.resolve(id).disposition, "unported", id);
    }
    const admin = await runtime.productionDispatch(invokerRequest("/api/v1/admin/overview",
      { hostKind: "admin", headers: { "cf-access-jwt-assertion": "synthetic.access.jwt" } }));
    assert.equal(admin.status, 503);
    assert.equal((await admin.json()).error.code, "POSTGRES_ROUTE_NOT_PORTED");
  } finally {
    for (const pool of runtime.pools) await pool.end();
  }
});

test("OD-CR-3 'chokepoint' (the OWN-17 switch, ADMIN-R12 default): seven more routes, Access before any family", async () => {
  const seams = dependencies();
  const runtime = await host.createPostgresProductionRuntime({
    processEnv: productionEnv(), hostMode: "production",
    dependencies: seams.dependencies,
  });
  try {
    assert.deepEqual([...runtime.registry.portedRouteIds].sort(), [
      ...composition.POSTGRES_PORTED_WORKER_ROUTE_IDS, ...composition.POSTGRES_ADMIN_HOST_ROUTE_IDS].sort());
    // Without an Access token the chokepoint answers before any family or read.
    const missing = await runtime.productionDispatch(invokerRequest("/api/v1/admin/overview", { hostKind: "admin" }));
    assert.equal(missing.status, 403);
    assert.equal((await missing.json()).error.code, "ACCESS_REQUIRED");
    const action = await runtime.productionDispatch(invokerRequest("/api/v1/admin/action",
      { method: "POST", hostKind: "admin" }));
    assert.equal(action.status, 403);
    const intake = await runtime.productionDispatch(invokerRequest("/api/v1/admin/performance-intake",
      { hostKind: "admin" }));
    assert.equal(intake.status, 403);
    assert.equal((await intake.json()).error.code, "ACCESS_REQUIRED");
  } finally {
    for (const pool of runtime.pools) await pool.end();
  }
});

test("owner recovery preview receives the origin-only cursor secret through the production runtime", async (t) => {
  const { clearAdminAccessJwksCacheForTests } = await vite.ssrLoadModule("/src/admin-access.ts");
  const team = "synthetic-recovery.cloudflareaccess.com";
  const audience = "d".repeat(64);
  const owner = "owner@synthetic.example";
  const keys = await crypto.subtle.generateKey({ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048,
    publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["sign", "verify"]);
  const publicJwk = { ...await crypto.subtle.exportKey("jwk", keys.publicKey), kid: "synthetic-recovery-key", alg: "RS256" };
  const now = Math.floor(Date.now() / 1000);
  const signingInput = `${base64UrlJson({ alg: "RS256", kid: publicJwk.kid })}.${base64UrlJson({
    iss: `https://${team}`, aud: audience, email: owner, sub: "synthetic-recovery-owner", iat: now - 1, exp: now + 300,
  })}`;
  const signature = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", keys.privateKey, new TextEncoder().encode(signingInput));
  const assertion = `${signingInput}.${Buffer.from(signature).toString("base64url")}`;
  t.mock.method(globalThis, "fetch", async (url) => {
    assert.equal(String(url), `https://${team}/cdn-cgi/access/certs`, "only the synthetic Access certificate fetch is allowed");
    return Response.json({ keys: [publicJwk] });
  });
  clearAdminAccessJwksCacheForTests();
  try {
    {
      // Staging permits a synthetic Access owner. Both planes use the same
      // maintenance composition; production's fixed owner pin stays intact.
      const hostMode = "staging";
      const seams = dependencies();
      const statements = [];
      const createPool = seams.dependencies.createIamPool;
      const env = stagingEnv({ ACCESS_TEAM_DOMAIN: team, ACCESS_AUD: audience, ACCESS_ADMIN_EMAIL: owner });
      const runtime = await host.createPostgresProductionRuntime({ processEnv: env, hostMode,
        dependencies: { ...seams.dependencies, async createIamPool(options) {
          const pool = await createPool(options);
          pool.connect = async () => ({
            async query(sql) {
              statements.push(String(sql));
              if (/^(?:BEGIN|SET LOCAL|COMMIT|ROLLBACK)\b/u.test(sql)) return { rows: [], rowCount: 0 };
              if (sql.includes('"collection_controls"')) return { rows: [{ control_state: "operational", revision: "1",
                enrollment_enabled: true, upload_registration_enabled: true, processing_enabled: true,
                publication_enabled: true }], rowCount: 1 };
              if (sql.includes("WITH candidates AS") || sql.includes("WITH eligible_devices AS")) {
                return { rows: [], rowCount: 0 };
              }
              throw new Error("unexpected synthetic recovery read");
            }, release() {},
          });
          return pool;
        } },
      });
      try {
        assert.equal(runtime.configuration.workerEnvKeys.includes("POSTGRES_RATE_LIMIT_SECRET"), false,
          "the origin-only secret must remain outside Worker bindings");
        const request = new Request(invokerRequest("/api/v1/admin/action", { method: "POST", hostKind: "admin",
          headers: { "cf-access-jwt-assertion": assertion, "x-usage-monitor-admin": "1",
            "content-type": "application/json", origin: env.ADMIN_HOST_ORIGIN } }), {
          body: JSON.stringify({ action: "run_maintenance", v11EvidenceAdoption: { dryRun: true, maxDevices: 1 } }),
        });
        const response = await runtime.productionDispatch(request);
        const body = await response.json();
        assert.equal(response.status, 200,
          `${hostMode}: configured origin secret must reach the recovery task (${body.error?.code ?? "success"})`);
        assert.equal(body.result.task, "v11_evidence_adoption");
        assert.equal(body.result.dryRun, true);
        assert.equal(body.result.examined, 0);
        const v12Request = new Request(invokerRequest("/api/v1/admin/action", { method: "POST", hostKind: "admin",
          headers: { "cf-access-jwt-assertion": assertion, "x-usage-monitor-admin": "1",
            "content-type": "application/json", origin: env.ADMIN_HOST_ORIGIN } }), {
          body: JSON.stringify({
            action: "run_maintenance",
            v12DomainRecovery: { dryRun: true, maxDevices: 1 },
          }),
        });
        const reconciliation = new Request(v12Request.clone(), {
          body: JSON.stringify({ action: "run_maintenance",
            v12DomainRecovery: { dryRun: true, maxDevices: 1, reconcileFromDay: "2026-10-01" } }),
        });
        const v12Response = await runtime.productionDispatch(v12Request);
        const v12Body = await v12Response.json();
        assert.equal(v12Response.status, 200,
          `${hostMode}: configured origin secret must reach v1.2 recovery (${v12Body.error?.code ?? "success"})`);
        assert.equal(v12Body.result.task, "v12_domain_recovery");
        assert.equal(v12Body.result.method, "v12-owner-domain-recovery-1");
        assert.equal(v12Body.result.dryRun, true);
        assert.equal(v12Body.result.examined, 0);
        assert.equal(v12Body.result.nextAfterParticipantId, null);
        const scopedResponse = await runtime.productionDispatch(reconciliation);
        const scoped = await scopedResponse.json();
        assert.equal(scopedResponse.status, 200);
        assert.deepEqual(scoped.result, { ...v12Body.result, method: "v12-owner-history-reconciliation-1",
          daysDeferred: 0, daysAdvanced: 0 });
        assert.ok(statements.some(sql => sql.startsWith("BEGIN") && sql.includes("READ ONLY")));
        assert.ok(statements.every(sql => !/^(?:INSERT|UPDATE|DELETE|CREATE|ALTER|DROP)\b/u.test(sql)));
        assert.equal(JSON.stringify([body, v12Body]).includes(SECRETS.POSTGRES_RATE_LIMIT_SECRET), false);
      } finally {
        for (const pool of runtime.pools) await pool.end();
        runtime.connector.close();
      }
    }
  } finally { clearAdminAccessJwksCacheForTests(); }
});

test("HOST_MODE staging uses the staging plane's origin-tier limits (300/6), not production's", async () => {
  const seams = dependencies();
  const runtime = await host.createPostgresProductionRuntime({
    processEnv: stagingEnv(), hostMode: "staging", dependencies: seams.dependencies,
  });
  try {
    assert.equal(runtime.configuration.plane, "staging");
    assert.equal(runtime.configuration.rateLimits.originTier.UPLOAD_AUTHORIZATION.limit, 300);
    assert.equal(runtime.configuration.rateLimits.originTier.UPLOAD_PRINCIPAL.limit, 6);
    // createProductionWorkerEnv refuses a limiter whose limit is not the
    // plane's (<NAME>_BINDING_LIMIT_MISMATCH); the composition succeeded, so
    // both origin-tier limiters carry the staging values. Staging opens its
    // admin host as production does (round 12).
    assert.deepEqual([...runtime.registry.portedRouteIds].sort(), [
      ...composition.POSTGRES_PORTED_WORKER_ROUTE_IDS, ...composition.POSTGRES_ADMIN_HOST_ROUTE_IDS].sort());
  } finally {
    for (const pool of runtime.pools) await pool.end();
  }
});

test("refusals: closed codes before any pool, and a later refusal closes what opened", async () => {
  for (const [label, options, code] of [
    ["unknown mode", { processEnv: productionEnv(), hostMode: "preview" }, "HOST_MODE_INVALID"],
    ["no mode", { processEnv: productionEnv() }, "HOST_MODE_INVALID"],
    ["undecided admin host", { processEnv: productionEnv(), hostMode: "production", adminHostPolicy: "open" },
      "ADMIN_HOST_POLICY_INVALID"],
    // CR-3's own codes pass through, first refused setting first.
    ["no commit", { processEnv: productionEnv({ DEPLOYMENT_SOURCE_COMMIT: undefined }), hostMode: "production" },
      "DEPLOYMENT_SOURCE_COMMIT_MISSING"],
    ["a test mode", { processEnv: productionEnv({ POSTGRES_TEST_HTTP_MODE: "" }), hostMode: "production" },
      "POSTGRES_TEST_HTTP_MODE_FORBIDDEN"],
    ["a ledger setting", { processEnv: productionEnv({ LEDGER_DATABASE: "x" }), hostMode: "production" },
      "LEDGER_DATABASE_FORBIDDEN"],
    // Round 12: a pre-round-12 template that still mounts a sign-in secret fails closed.
    ["a retired Google secret", { processEnv: productionEnv({ GOOGLE_OIDC_CLIENT_SECRET: "x" }), hostMode: "production" },
      "GOOGLE_OIDC_CLIENT_SECRET_RETIRED"],
    ["a retired Apple key", { processEnv: productionEnv({ APPLE_PRIVATE_KEY: "" }), hostMode: "production" },
      "APPLE_PRIVATE_KEY_RETIRED"],
    ["a retired Apple id", { processEnv: stagingEnv({ APPLE_KEY_ID: "SYNTHKEY01" }), hostMode: "staging" },
      "APPLE_KEY_ID_RETIRED"],
    ["a test JWKS seam", { processEnv: productionEnv({ ACCESS_TEST_JWKS_JSON: "{}" }), hostMode: "production" },
      "ACCESS_TEST_JWKS_JSON_FORBIDDEN"],
    ["staging values under production", { processEnv: stagingEnv(), hostMode: "production" },
      "PUBLIC_ORIGIN_INVALID"],
    ["a public bind without the service", { processEnv: productionEnv({ K_SERVICE: undefined }), hostMode: "production" },
      "K_SERVICE_MISSING"],
    ["a non-run.app host origin", { processEnv: productionEnv({ HOST_ORIGIN: "https://tibotattle.com" }),
      hostMode: "production" }, "HOST_ORIGIN_INVALID"],
    ["a bad port", { processEnv: productionEnv({ PORT: "80800" }), hostMode: "production" }, "PORT_INVALID"],
  ]) {
    const seams = dependencies();
    const env = Object.fromEntries(Object.entries(options.processEnv).filter(([, value]) => value !== undefined));
    await refusedBefore(() => host.createPostgresProductionRuntime({ ...options, processEnv: env,
      dependencies: seams.dependencies }), code, label);
    assert.deepEqual(seams.calls, [], `${label}: no connector, pool or store`);
  }
  // The analytics module is mandatory: without a factory the composition
  // refuses after opening its pools, and closes every one.
  const seams = dependencies({ factory: false });
  await refusedBefore(() => host.createPostgresProductionRuntime({ processEnv: productionEnv(), hostMode: "production",
    dependencies: seams.dependencies }), "ANALYTICS_V2_COMMUNITY_DAILY_ROUTE_UNAVAILABLE", "no analytics factory");
  assert.deepEqual(seams.calls.filter((call) => call.startsWith("pool-end:")).sort(), [
    "pool-end:tibotattle-origin-admission", "pool-end:tibotattle-origin-data", "pool-end:tibotattle-origin-readiness",
  ]);
  assert.ok(seams.calls.includes("connector-closed"));
});

test("round 16: under the rotated identity-link label no identity-link consumer may be composed", () => {
  // Production carries the rotated label; staging its own, unrotated one.
  assert.equal(configuration.readProductionConfiguration(productionEnv(), "production").vars.IDENTITY_LINK_SECRET_VERSION,
    "production-v2");
  const ported = [...composition.POSTGRES_PORTED_WORKER_ROUTE_IDS];
  const admin = [...composition.POSTGRES_ADMIN_HOST_ROUTE_IDS];
  assert.equal(host.assertIdentityLinkRotationComposable("production-v2", ported), true);
  assert.equal(host.assertIdentityLinkRotationComposable("production-v2", [...ported, ...admin]), true);
  assert.equal(host.assertIdentityLinkRotationComposable("staging-v1", [...ported, "enroll"]), false,
    "an unrotated label is left to the registry's own retired-route refusal");
  for (const id of ["enroll", "identity_google_callback", "identity_apple_result", "security_reset", "participant_export"]) {
    assert.throws(() => host.assertIdentityLinkRotationComposable("production-v2", [...ported, id]),
      (error) => error.code === "IDENTITY_LINK_ROTATION_CONSUMER_PORTED" && error.message === error.code, id);
  }
  // The production composition itself passes it (the composition test above runs under production-v2).
});

test("the performance policy binding adapts the storage switch to SPD-G2's typed mode (the G2/G4 hazard)", async () => {
  assert.equal(host.PERFORMANCE_TELEMETRY_STORAGE_ENABLED, "enabled");
  const policy = host.createPerformanceTelemetryPolicy({ sourceNamespace: "synthetic-namespace" });
  assert.ok(Object.isFrozen(policy));
  assert.deepEqual(Object.keys(policy), ["assertStorage", "parseGrantRequest", "grant", "readCapability"]);
  const schema = Object.freeze({ primarySchema: "origin_primary" });
  let connects = 0;
  const statements = [];
  const pool = (ready) => ({
    async connect() {
      connects += 1;
      return {
        async query(text) {
          statements.push(String(text).trim().split(/\s+/u).slice(0, 2).join(" "));
          return ready ? { rows: [{ ready: 1 }], rowCount: 1 } : { rows: [], rowCount: 0 };
        },
        release() {},
      };
    },
  });
  // Any switch value but 'enabled' (the parsed object G2 wants included) is
  // the closed 503 before any connection.
  for (const mode of [undefined, "disabled", "typed", "", { kind: "typed", sourceNamespace: "synthetic-namespace" }]) {
    await assert.rejects(policy.assertStorage(pool(true), { schema, mode }),
      (error) => error instanceof errors.ApiError && error.status === 503 && error.code === "BACKEND_STORAGE_UNAVAILABLE",
      String(mode));
  }
  assert.equal(connects, 0, "a disabled switch reads nothing");
  // 'enabled' (the production, staging and edge-test pin) reaches G2's
  // runtime-row check under the composition's typed namespace: it passes
  // when the row exists and is G2's 503 when it does not.
  await policy.assertStorage(pool(true), { schema, mode: "enabled" });
  assert.equal(connects, 1);
  assert.ok(statements.some((statement) => statement === "SELECT 1"), statements.join("; "));
  await assert.rejects(policy.assertStorage(pool(false), { schema, mode: "enabled" }),
    (error) => error instanceof errors.ApiError && error.code === "BACKEND_STORAGE_UNAVAILABLE");
  // A composition without a typed namespace cannot build the binding.
  for (const sourceNamespace of [undefined, "", 7]) {
    assert.throws(() => host.createPerformanceTelemetryPolicy({ sourceNamespace }),
      { code: host.ORIGIN_COMPOSITION_INVALID }, String(sourceNamespace));
  }
  // The grant parser is G2's: the v1 wire shape parses, an extra key is 400.
  const parsed = policy.parseGrantRequest({ schemaVersion: "accountless-performance-owner-v1",
    policyVersion: "accountless-telemetry-performance-policy-v1",
    authorizationBasis: "accountless-performance-policy-v1" });
  assert.equal(parsed.declaredFieldDictionaryVersion, null);
  assert.throws(() => policy.parseGrantRequest({ synthetic: true }),
    (error) => error instanceof errors.ApiError && error.status === 400 && error.code === "BODY_INVALID");
  assert.deepEqual(Object.keys(host.PERFORMANCE_TELEMETRY_REPORTS), ["admit", "read"]);
});

test("the composed families register the performance family under its three ids, before the v1.2 dispatch", () => {
  const storageGate = { async assertCurrent() {}, probe: async () => new Response(null) };
  const families = host.composeOriginFamilies({
    dataPool: { async connect() { throw new Error("offline"); } },
    primarySchema: "origin_primary",
    sourceIdentity: { sourceId: "synthetic-source", sourceNamespace: "synthetic-namespace" },
    admissionEnv: Object.freeze({ PERFORMANCE_TELEMETRY_STORAGE_MODE: "enabled" }),
    storageGate,
    dispatchOrigin: "http://127.0.0.1:43017",
    objectStore: { async head() { return null; }, async put() {}, async delete() {} },
    envelopePublicJwk: envelopeKeys("key:synthetic").ENVELOPE_PUBLIC_JWK,
    envelopePrivateJwk: envelopeKeys("key:synthetic").ENVELOPE_PRIVATE_JWK,
    requestContext: () => undefined,
    uploadIngress: host.createUploadIngressAuthority(),
    statusDispatchers: { health: async () => new Response(null), ready: null },
    routeModuleContext: () => Object.freeze({}),
    composeIntake: false,
  });
  for (const id of registry.PERFORMANCE_ROUTE_IDS) {
    assert.equal(typeof families.handlers.get(id), "function", id);
  }
  assert.equal(families.handlers.get("telemetry_performance_consent"), undefined, "consent stays retired");
  // The public read is the analytics-v2 route, not the intake family.
  assert.notEqual(families.handlers.get("community_model_performance"),
    families.handlers.get("telemetry_performance_reports"));
  assert.equal(families.dispatchers.communityModelPerformance, families.handlers.get("community_model_performance"));
  assert.deepEqual([...families.dispatchers.performance.pathnames], [
    "/api/v1/accountless/telemetry-performance-authorization",
    "/api/v1/device/telemetry/performance/capabilities",
    "/api/v1/device/telemetry/performance/reports",
  ]);
  assert.equal(Object.hasOwn(families.dispatchers, "retiredPerformanceAuthorization"), false);
});

test("the composed families serve the public model-performance read through SPD-P4's route", async () => {
  const storageGate = { async assertCurrent() {}, probe: async () => new Response(null) };
  const contexts = [];
  const families = host.composeOriginFamilies({
    dataPool: { async connect() { throw new Error("offline"); } },
    primarySchema: "origin_primary",
    sourceIdentity: { sourceId: "synthetic-source", sourceNamespace: "synthetic-namespace" },
    admissionEnv: Object.freeze({ PERFORMANCE_TELEMETRY_STORAGE_MODE: "enabled" }),
    storageGate,
    dispatchOrigin: "http://127.0.0.1:43017",
    objectStore: { async head() { return null; }, async put() {}, async delete() {} },
    envelopePublicJwk: envelopeKeys("key:synthetic").ENVELOPE_PUBLIC_JWK,
    envelopePrivateJwk: envelopeKeys("key:synthetic").ENVELOPE_PRIVATE_JWK,
    requestContext: () => undefined,
    uploadIngress: host.createUploadIngressAuthority(),
    statusDispatchers: { health: async () => new Response(null), ready: null },
    routeModuleContext: (request) => {
      contexts.push(request);
      return Object.freeze({ requestId: "4f2c8a7e-1b3d-4e5f-9a6b-7c8d9e0f1a2b" });
    },
    composeIntake: false,
  });
  const handler = families.handlers.get("community_model_performance");
  assert.equal(typeof handler, "function");
  // The route's own 405 comes first and reads nothing; the module context
  // carries the request id into its envelope.
  const request = new Request("http://127.0.0.1:43017/api/v1/community/model-performance", { method: "POST", body: "{}" });
  const refused = await handler(request);
  assert.equal(refused.status, 405);
  assert.equal(refused.headers.get("allow"), "GET");
  assert.equal(refused.headers.get("cache-control"), "no-store");
  assert.deepEqual(await refused.json(), { error: { code: "METHOD_NOT_ALLOWED",
    requestId: "4f2c8a7e-1b3d-4e5f-9a6b-7c8d9e0f1a2b" } });
  assert.deepEqual(contexts, [request]);
  // A GET reaches the publication control read on the pool: offline, it fails closed.
  const offline = await handler(new Request(
    "http://127.0.0.1:43017/api/v1/community/model-performance?period=7&speedMode=fast"));
  assert.equal(offline.status, 503);
  assert.equal(offline.headers.get("cache-control"), "no-store");
});

test("composeOriginFamilies refuses an incomplete dependency set", () => {
  assert.throws(() => host.composeOriginFamilies(null), { code: host.ORIGIN_COMPOSITION_INVALID });
  assert.throws(() => host.composeOriginFamilies({ dataPool: { connect() {} } }), { code: host.ORIGIN_COMPOSITION_INVALID });
});

/**
 * Pools whose connections answer from a script: the data pool can be held
 * (every connect waits until released, then fails), the admission pool
 * answers the ingress-budget probe as a fresh, full budget, and the
 * readiness pool answers every statement with no rows. Connects are counted
 * per pool name; no network is reached.
 */
function scriptedPools() {
  const connects = new Map();
  const held = [];
  let hold = false;
  const client = (name) => ({
    async query(sql) {
      const text = String(sql);
      const now = String(Date.now());
      if (name === "tibotattle-origin-admission" && text.includes("SELECT tokens")) {
        return { rows: [{ tokens: "64", updated_at_ms: now, concurrency_denials: "0", start_rate_denials: "0",
          last_denied_at_ms: null }], rowCount: 1 };
      }
      if (text.includes("AS now_ms")) return { rows: [{ now_ms: now }], rowCount: 1 };
      return { rows: [], rowCount: 1 };
    },
    release() {},
  });
  return {
    connects,
    hold() { hold = true; },
    release() {
      hold = false;
      for (const reject of held.splice(0)) reject(new Error("synthetic: released without a connection"));
    },
    heldCount: () => held.length,
    async createIamPool(options) {
      const name = options.applicationName;
      connects.set(name, 0);
      return {
        options,
        async connect() {
          connects.set(name, connects.get(name) + 1);
          if (name === "tibotattle-origin-data") {
            if (hold) return new Promise((_, reject) => { held.push(reject); });
            throw new Error("synthetic: no data connection");
          }
          return client(name);
        },
        async end() {},
      };
    },
  };
}

test("OD-CR-6 (i): every ported route's error answer is the Worker envelope under the edge's request id, query or not",
  async () => {
    const seams = dependencies();
    const runtime = await host.createPostgresProductionRuntime({
      processEnv: productionEnv(), hostMode: "production", dependencies: seams.dependencies,
    });
    try {
      const ported = new Set(composition.POSTGRES_PORTED_WORKER_ROUTE_IDS);
      const queryRefused = [];
      let answered = 0;
      for (const route of routeRegistry.WORKER_ROUTE_POLICY) {
        if (!ported.has(route.id)) continue;
        const methods = route.methods === "all" ? ["GET", "POST"] : route.methods;
        for (const method of methods) {
          for (const query of ["", "?synthetic=1"]) {
            const label = `${method} ${route.id}${query}`;
            const response = await runtime.productionDispatch(invokerRequest(`${route.pathname}${query}`, {
              method,
              headers: {
                "content-type": "application/json",
                authorization: `Upload um_device_upload_${crypto.randomUUID()}.${"A".repeat(43)}`,
              },
              ...(method === "GET" ? {} : { body: "{}" }),
            }));
            answered += 1;
            assert.equal(response.headers.get("x-tibotattle-origin"), "1", label);
            if (response.status < 400) continue;
            const body = await response.json();
            assert.deepEqual(Object.keys(body), ["error"], `${label}: the Worker envelope, never a flat body`);
            assert.equal(body.error.requestId, REQUEST_ID, `${label}: the edge's request id`);
            assert.match(body.error.code, /^[A-Z0-9_]+$/u, label);
            if (body.error.code === "POSTGRES_TEST_ROUTE_UNSUPPORTED") {
              assert.equal(response.status, 503, label);
              assert.equal(response.headers.get("retry-after"), null, label);
              assert.equal(query, "?synthetic=1", `${label}: only a query string reaches this refusal`);
              queryRefused.push(route.id);
            }
          }
        }
      }
      assert.ok(answered > 60, "every ported route and method was asked");
      // OD-CR-6 (ii), accepted: exactly the POST routes that serve no query.
      assert.deepEqual(queryRefused.sort(), [
        "accountless_enrollment", "accountless_ownership", "accountless_renewal",
        "accountless_telemetry_v12_authorization", "contributions", "device_credential_renew",
        "device_upload_authorization", "telemetry_v12_day_manifests", "telemetry_v12_domain_activate",
        "telemetry_v12_domain_predecessor",
      ]);
    } finally {
      for (const pool of runtime.pools) await pool.end();
    }
  });

test("the storage gate reads on the data pool: forty gated requests never queue /api/ready or /api/health", async () => {
  // TTL 0 (OD-ROLL / OD-CR-10) gives every gated request its own receipt
  // read. On the one readiness connection those reads would queue RD-2 and
  // RD-3 behind request traffic; on the data pool they wait where the
  // request's own reads wait, and the readiness pool stays the status
  // families' alone.
  const pools = scriptedPools();
  const seams = dependencies();
  const runtime = await host.createPostgresProductionRuntime({
    processEnv: productionEnv(), hostMode: "production",
    dependencies: { ...seams.dependencies, createIamPool: pools.createIamPool },
  });
  try {
    pools.hold();
    const gated = Array.from({ length: 40 }, () => runtime.productionDispatch(invokerRequest("/api/v1/community/daily")));
    for (let turn = 0; turn < 50 && pools.heldCount() < 40; turn += 1) await new Promise((done) => setImmediate(done));
    assert.equal(pools.heldCount(), 40, "each gated request makes its own read (no shared read, no reuse)");
    assert.equal(pools.connects.get("tibotattle-origin-data"), 40);
    assert.equal(pools.connects.get("tibotattle-origin-readiness"), 0, "no gate read touches the readiness pool");
    // While every data connection is held, readiness and health still answer
    // from the readiness pool (and the budget probe from the admission pool).
    for (const path of ["/api/ready", "/api/health"]) {
      const before = pools.connects.get("tibotattle-origin-readiness");
      const answer = await Promise.race([
        runtime.productionDispatch(invokerRequest(path)),
        new Promise((done) => { setTimeout(() => done(null), 5_000).unref(); }),
      ]);
      assert.notEqual(answer, null, `${path} answered while the gate's reads were held`);
      assert.equal(answer.headers.get("x-tibotattle-origin"), "1", path);
      assert.ok(pools.connects.get("tibotattle-origin-readiness") > before, `${path} read the readiness pool`);
    }
    assert.equal(pools.connects.get("tibotattle-origin-data"), 40, "readiness and health took no data connection");
    assert.equal(pools.heldCount(), 40, "the gated requests were still waiting");
    pools.release();
    for (const response of await Promise.all(gated)) {
      assert.equal(response.status, 503);
      assert.deepEqual(await response.json(),
        { error: { code: "BACKEND_STORAGE_UNAVAILABLE", requestId: REQUEST_ID } }, "a failed read refuses closed");
    }
  } finally {
    pools.release();
    for (const pool of runtime.pools) await pool.end();
  }
});

/** The community-daily family over a pool it never reaches. */
function communityDailyFamily(overrides) {
  return dispatchModule.createPostgresTestCommunityDailyDispatch({
    requestContext: () => ({ requestId: REQUEST_ID }),
    primaryPool: { async connect() { throw new Error("synthetic: the family must not read"); } },
    schemaOptions: { primarySchema: "origin_primary" },
    sourceIdentity: { sourceId: "synthetic-source", sourceNamespace: "synthetic-namespace" },
    readPostgresPublishedCommunityDaily: async () => { throw new Error("synthetic: the family must not read"); },
    healthDispatch: async () => new Response(null, { status: 503 }),
    ...overrides,
  });
}

const COMMUNITY_DAILY_READ = "/api/v1/community/daily?from=2026-09-01&to=2026-09-30";

async function assertAdmitted(family, origin, label) {
  const response = await family(new Request(`${origin}${COMMUNITY_DAILY_READ}`));
  assert.equal(response.status, 503, label);
  assert.deepEqual(await response.json(), { error: { code: "BACKEND_STORAGE_UNAVAILABLE", requestId: REQUEST_ID } },
    `${label}: admitted, so the storage gate answered`);
}

async function assertRefused(family, origin, label) {
  const response = await family(new Request(`${origin}${COMMUNITY_DAILY_READ}`));
  assert.equal(response.status, 503, label);
  assert.deepEqual(await response.json(), { status: "not_ready", error: "POSTGRES_TEST_ROUTE_UNSUPPORTED" },
    `${label}: refused before the gate`);
}

test("the families' origin admission: an issued configuration admits its public and admin origins, nothing else does",
  async () => {
    for (const [plane, env] of [["production", productionEnv()], ["staging", stagingEnv()]]) {
      const issued = configuration.readProductionConfiguration(env, plane);
      assert.equal(configuration.isProductionConfiguration(issued), true);
      const { public: publicOrigin, admin: adminOrigin } = issued.origins;
      assert.notEqual(publicOrigin, adminOrigin);
      const family = communityDailyFamily({ productionConfiguration: issued, privateOrigin: publicOrigin });
      await assertAdmitted(family, publicOrigin, `${plane} public origin`);
      // EP-6 rebuilds an admin-host request on the admin origin (critic hostGap 6).
      await assertAdmitted(family, adminOrigin, `${plane} admin origin`);
      for (const other of [issued.origins.host, "https://evil.tibotattle.com", "http://127.0.0.1:8080",
        "https://tibotattle.test", plane === "production" ? "https://admin.staging.synthetic.example"
          : "https://admin.tibotattle.com"]) {
        await assertRefused(family, other, `${plane} ${other}`);
      }
      // A lookalike (a copy CR-3 never issued, frozen or not) is refused at
      // construction; so is an issued configuration under another origin.
      for (const [label, lookalike] of [
        ["frozen copy", Object.freeze({ ...issued })],
        ["deep copy", JSON.parse(JSON.stringify(issued))],
        ["frozen deep copy", Object.freeze(JSON.parse(JSON.stringify(issued)))],
      ]) {
        assert.equal(configuration.isProductionConfiguration(lookalike), false, label);
        assert.throws(() => communityDailyFamily({ productionConfiguration: lookalike, privateOrigin: publicOrigin }),
          { code: "POSTGRES_TEST_PRIVATE_ORIGIN_INVALID" }, `${plane} ${label}`);
        assert.throws(() => host.composeOriginFamilies({
          dataPool: { async connect() { throw new Error("synthetic"); } },
          primarySchema: "origin_primary",
          sourceIdentity: { sourceId: "synthetic-source", sourceNamespace: "synthetic-namespace" },
          admissionEnv: Object.freeze({}),
          storageGate: { async assertCurrent() {}, async probe() { return new Response(null, { status: 200 }); } },
          dispatchOrigin: publicOrigin,
          productionConfiguration: lookalike,
          requestContext: () => undefined,
          routeModuleContext: () => Object.freeze({}),
          statusDispatchers: { health: async () => new Response(null), ready: async () => new Response(null) },
        }), { code: "POSTGRES_TEST_PRIVATE_ORIGIN_INVALID" }, `composeOriginFamilies: ${plane} ${label}`);
      }
      for (const privateOrigin of [adminOrigin, issued.origins.host, "http://127.0.0.1:8080"]) {
        assert.throws(() => communityDailyFamily({ productionConfiguration: issued, privateOrigin }),
          { code: "POSTGRES_TEST_PRIVATE_ORIGIN_INVALID" }, `${plane} private origin ${privateOrigin}`);
      }
    }
    // A test configuration admits its own private origin only: never an admin origin.
    const loopback = communityDailyFamily({ privateOrigin: "http://127.0.0.1:8080" });
    await assertAdmitted(loopback, "http://127.0.0.1:8080", "loopback test origin");
    for (const other of ["https://admin.tibotattle.com", "https://tibotattle.com", "https://tibotattle.test"]) {
      await assertRefused(loopback, other, `loopback test configuration: ${other}`);
    }
    const edgeTest = communityDailyFamily({ privateOrigin: "https://tibotattle.test" });
    await assertAdmitted(edgeTest, "https://tibotattle.test", "edge-test origin");
    await assertRefused(edgeTest, "https://admin.tibotattle.test", "edge-test configuration: an admin origin");
  });

const UPLOAD_ORIGIN = "http://127.0.0.1:8080";
const LEASE = Object.freeze({ leaseId: "synthetic-lease" });

/** A v1.2 dispatch whose contributions preamble runs on stubs (no pool is reached). */
function contributionsDispatch({ uploadIngress = null, claims = [] } = {}) {
  const unreachable = (name) => async () => { throw new Error(`synthetic: ${name} must not run`); };
  return dispatchModule.createPostgresTestV12DayManifestDispatch({
    requestContext: () => ({ requestId: REQUEST_ID }),
    primaryPool: { async connect() { throw new Error("synthetic: no pool"); } },
    expectedMigrations: runtimeSchema.POSTGRES_RUNTIME_MIGRATIONS,
    storageGate: { async assertCurrent() {}, async probe() { return new Response(null, { status: 200 }); } },
    privateOrigin: UPLOAD_ORIGIN,
    healthDispatch: async () => new Response(null, { status: 200 }),
    admissionEnv: Object.freeze({
      UPLOAD_INGRESS_REQUEST_RATE_LIMIT: { async limit() { return { success: true }; } },
      UPLOAD_INGRESS_CLIENT_RATE_LIMIT: { async limit() { return { success: true }; } },
    }),
    assertAdmissionBindings() {},
    assertAttemptAllowed: async () => {},
    assertUploadAuthorizationBindings() {},
    assertUploadAuthorizationAllowed: async () => {},
    assertUploadIngressRequestAllowed: async () => {},
    uploadIngress,
    authenticatePostgresDevice: unreachable("authenticatePostgresDevice"),
    disconnectPostgresAuthenticatedDevice: unreachable("disconnectPostgresAuthenticatedDevice"),
    readPostgresDeviceSyncState: unreachable("readPostgresDeviceSyncState"),
    readPostgresDeviceSyncCapabilities: unreachable("readPostgresDeviceSyncCapabilities"),
    readPostgresDeviceSyncV12Capabilities: unreachable("readPostgresDeviceSyncV12Capabilities"),
    readPostgresV12DayCandidates: unreachable("readPostgresV12DayCandidates"),
    createPostgresTypedV12Domain: () => ({ createPredecessor: unreachable("createPredecessor"),
      activate: unreachable("activate") }),
    readPostgresTelemetryV12EffectivePage: unreachable("readPostgresTelemetryV12EffectivePage"),
    publicEnvelopeKey: () => { throw new Error("synthetic: no envelope key"); },
    sourceNamespace: "synthetic-namespace",
    assertPostgresV12UploadAllowed: unreachable("assertPostgresV12UploadAllowed"),
    createPostgresDeviceUploadAuthorization: unreachable("createPostgresDeviceUploadAuthorization"),
    registerPostgresTypedV12DayManifest: unreachable("registerPostgresTypedV12DayManifest"),
    claimPostgresDeviceUploadAuthorization: async () => { claims.push("claim"); throw new Error("synthetic: no claim"); },
    abandonPostgresDeviceUploadAuthorization: async () => {},
    persistPostgresTypedV12StagedChunk: unreachable("persistPostgresTypedV12StagedChunk"),
    decryptSyntheticEnvelope: unreachable("decryptSyntheticEnvelope"),
    validateTelemetryV12Envelope() {},
    validateTelemetryV12StagedChunk: unreachable("validateTelemetryV12StagedChunk"),
    sha256Hex: async () => "0".repeat(64),
    objectStore: { async put() {}, async delete() {} },
    envelopePublicJwk: '{"synthetic":"public"}',
    envelopePrivateJwk: '{"synthetic":"private"}',
    readBoundedRequestBody: async () => new TextEncoder().encode("{}"),
    maxRequestBytes: 1_024,
  });
}

const UPLOAD_CREDENTIAL = `Upload um_device_upload_${"0".repeat(8)}-0000-4000-8000-${"0".repeat(12)}.${"A".repeat(43)}`;

function contribution() {
  return new Request(`${UPLOAD_ORIGIN}/api/v1/contributions`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: UPLOAD_CREDENTIAL },
    body: "{}",
  });
}

/** An ingress authority that records every call; heartbeat and release behaviour are injected. */
function recordingAuthority({ assertActive = async () => {}, releaseLease = async () => {} } = {}) {
  const calls = [];
  return {
    calls,
    authority: Object.freeze({
      assertConfiguration() { calls.push("configuration"); },
      bodyReadPolicy() { calls.push("body-policy"); return { maximumTotalMilliseconds: 60_000, maximumIdleMilliseconds: 15_000 }; },
      async acquireLease() { calls.push("acquire"); return LEASE; },
      startHeartbeat(_env, lease) {
        calls.push(`heartbeat:${lease.leaseId}`);
        return {
          async assertActive() { calls.push("assert-active"); await assertActive(); },
          async stop() { calls.push("stop"); },
        };
      },
      async releaseLease(_env, lease) { calls.push(`release:${lease.leaseId}`); await releaseLease(); },
    }),
  };
}

test("contributions: no ingress authority fails closed, a lost heartbeat answers the Worker's code, the lease is always released",
  async (t) => {
    // Built without the authority, the route fails closed before any byte or claim.
    const claims = [];
    const bare = await contributionsDispatch({ claims })(contribution());
    assert.equal(bare.status, 503);
    assert.deepEqual(await bare.json(), { error: { code: "ADMISSION_CONFIGURATION_INVALID", requestId: REQUEST_ID } });
    assert.deepEqual(claims, []);
    // A malformed authority is refused when the dispatch is built.
    assert.throws(() => contributionsDispatch({ uploadIngress: { acquireLease() {} } }),
      { code: "POSTGRES_TEST_V12_DISPATCH_CONFIGURATION_INVALID" });

    // The heartbeat fails after the body: the Worker's 503
    // UPLOAD_INGRESS_UNAVAILABLE (with its retry-after), no claim, and the
    // heartbeat is stopped and the lease released.
    const lost = recordingAuthority({
      assertActive: async () => {
        throw new errors.ApiError(503, "UPLOAD_INGRESS_UNAVAILABLE", { responseHeaders: { "retry-after": "60" } });
      },
    });
    const lostClaims = [];
    const fenced = await contributionsDispatch({ uploadIngress: lost.authority, claims: lostClaims })(contribution());
    assert.equal(fenced.status, 503);
    assert.deepEqual(await fenced.json(), { error: { code: "UPLOAD_INGRESS_UNAVAILABLE", requestId: REQUEST_ID } });
    assert.equal(fenced.headers.get("retry-after"), "60");
    assert.deepEqual(lostClaims, [], "the claim is never reached once the lease is lost");
    assert.deepEqual(lost.calls, ["configuration", "body-policy", "acquire", "heartbeat:synthetic-lease",
      "assert-active", "stop", "release:synthetic-lease"]);

    // A failed release never changes the answer; it writes exactly one
    // content-free warn line.
    const warnings = [];
    const warn = mock.method(console, "warn", (...args) => { warnings.push(args.join(" ")); });
    t.after(() => warn.mock.restore());
    const failing = recordingAuthority({ releaseLease: async () => {
      throw new Error(`synthetic release failure ${UPLOAD_CREDENTIAL}`);
    } });
    const refused = await contributionsDispatch({ uploadIngress: failing.authority })(contribution());
    warn.mock.restore();
    assert.equal(refused.status, 400, "the body's own refusal stands");
    assert.deepEqual(await refused.json(), { error: { code: "ENVELOPE_INVALID", requestId: REQUEST_ID } });
    assert.deepEqual(failing.calls.slice(-2), ["stop", "release:synthetic-lease"]);
    assert.deepEqual(warnings, ['{"level":"warn","event":"upload_ingress_lease_release_failed"}']);
    assert.deepEqual(Object.keys(JSON.parse(warnings[0])), ["level", "event"]);
  });

test("the image runs every entry as the unprivileged node user, which owns none of its files", async () => {
  const dockerfile = await readFile(resolve(WORKER_ROOT, "cloud-run/Dockerfile"), "utf8");
  const runtimeStage = dockerfile.slice(dockerfile.lastIndexOf("\nFROM "));
  const lines = runtimeStage.split("\n").map((line) => line.trim()).filter(Boolean);
  // USER node is the last instruction before CMD, so every entry (the host,
  // the jobs and the migrator) runs without root.
  assert.deepEqual(lines.slice(-2), ["USER node", 'CMD ["node", "dist/server.mjs"]']);
  assert.equal(lines.filter((line) => line.startsWith("USER ")).length, 1);
  // The copied code stays root-owned (read-only to node): nothing chowns it.
  assert.doesNotMatch(dockerfile, /--chown|\bchown\b|\bchmod\b/u);
});

// ---------------------------------------------------------------------------
// Startup drift refusals (wave-3 host brief: the EDGE_TIER drift assertion,
// and the OD-CR-5 flags against the registry)

/**
 * The host loaded in its own Vite graph with one of its own imports replaced
 * by `code` (only where the host is the importer), so a startup assertion
 * meets the drift it must refuse without any seam in the production module.
 */
async function hostWithSubstitute(source, code) {
  const substituteId = "\0d-crb-drift-substitute.mjs";
  const cacheDir = await mkdtemp(join(tmpdir(), "tibotattle-drift-host-check-"));
  const server = await createServer({
    root: WORKER_ROOT,
    cacheDir,
    configFile: false,
    logLevel: "silent",
    server: { middlewareMode: true, hmr: false, ws: false },
    appType: "custom",
    plugins: [{
      name: "d-crb-drift-substitute",
      enforce: "pre",
      resolveId(requested, importer) {
        return requested === source && importer?.endsWith("/cloud-run/postgres-production-host.mjs")
          ? substituteId : null;
      },
      load(id) {
        return id === substituteId ? code : null;
      },
    }],
  });
  try {
    return { server, cacheDir, drifted: await server.ssrLoadModule("/cloud-run/postgres-production-host.mjs"),
      loadSubstitute: () => server.ssrLoadModule(substituteId) };
  } catch (error) {
    await server.close();
    await rm(cacheDir, { recursive: true, force: true });
    throw error;
  }
}

test("EDGE_TIER_BINDINGS_DRIFT: any of the three edge-tier lists drifting refuses, before any pool", async () => {
  const [limiters, edgePolicy] = await Promise.all([
    vite.ssrLoadModule("/cloud-run/postgres-edge-admission-limiters.mjs"),
    vite.ssrLoadModule("/src/edge-admission-policy.ts"),
  ]);
  const lists = {
    configuration: [...configuration.EDGE_TIER_RATE_LIMIT_BINDINGS],
    replay: [...limiters.EDGE_ADMISSION_REPLAY_BINDINGS],
    policy: [...edgePolicy.EDGE_ADMISSION_BINDINGS],
  };
  assert.ok(lists.configuration.length > 1);
  host.assertEdgeTierBindings();
  host.assertEdgeTierBindings(lists);
  host.assertEdgeTierBindings({ ...lists, replay: [...lists.replay].reverse() });
  for (const name of Object.keys(lists)) {
    for (const [label, drifted] of [
      ["one missing", lists[name].slice(1)],
      ["one extra", [...lists[name], "SYNTHETIC_EXTRA_RATE_LIMIT"]],
      ["one renamed", [`${lists[name][0]}_RENAMED`, ...lists[name].slice(1)]],
    ]) {
      assert.throws(() => host.assertEdgeTierBindings({ ...lists, [name]: drifted }),
        { code: "EDGE_TIER_BINDINGS_DRIFT" }, `${name}: ${label}`);
    }
  }
  // The composed runtime makes the check itself: EP-6's replay list missing
  // one binding refuses before a connector, pool or store exists.
  const { server, cacheDir, drifted } = await hostWithSubstitute("./postgres-edge-admission-limiters.mjs", [
    "import * as real from \"/cloud-run/postgres-edge-admission-limiters.mjs\";",
    "export const createEdgeAdmissionLimiters = real.createEdgeAdmissionLimiters;",
    "export const EDGE_ADMISSION_REPLAY_BINDINGS = Object.freeze(real.EDGE_ADMISSION_REPLAY_BINDINGS.slice(1));",
  ].join("\n"));
  try {
    const seams = dependencies();
    await refusedBefore(() => drifted.createPostgresProductionRuntime({ processEnv: productionEnv(),
      hostMode: "production", dependencies: seams.dependencies }), "EDGE_TIER_BINDINGS_DRIFT", "a drifted replay list");
    assert.deepEqual(seams.calls, [], "no connector, pool or store");
  } finally {
    await server.close();
    await rm(cacheDir, { recursive: true, force: true });
  }
});

test("HEALTH_CAPABILITY_FLAGS_DRIFT: a registry that disagrees with the health flags refuses and closes what opened",
  async () => {
    // The registry the runtime builds, wrapped so that resolve() may claim one
    // more route ported than the list the flags came from.
    const claim = Symbol.for("d-crb.production-host.registry-claim");
    const { server, cacheDir, drifted } = await hostWithSubstitute("./postgres-production-registry.mjs", [
      "import * as real from \"/cloud-run/postgres-production-registry.mjs\";",
      "export const ADMIN_HOST_ROUTE_IDS = real.ADMIN_HOST_ROUTE_IDS;",
      // composeOriginFamilies registers the performance family under these ids.
      "export const PERFORMANCE_ROUTE_IDS = real.PERFORMANCE_ROUTE_IDS;",
      // The round-16 boot refusal (assertIdentityLinkRotationComposable) reads it too.
      "export const assertIdentityLinkConsumersRetired = real.assertIdentityLinkConsumersRetired;",
      "export function createProductionRouteRegistry(options) {",
      "  const registry = real.createProductionRouteRegistry(options);",
      "  return Object.freeze({ ...registry, resolve(id) {",
      `    return id === globalThis[Symbol.for(${JSON.stringify(claim.description)})]`,
      "      ? Object.freeze({ disposition: real.ORIGIN_ROUTE_DISPOSITIONS.PORTED, handler: async () => new Response(null) })",
      "      : registry.resolve(id);",
      "  } });",
      "}",
    ].join("\n"));
    try {
      // Control: with no claim the flags agree and the composition goes on to
      // the CR-6 handler, which refuses the wrapper as an unissued registry.
      const control = dependencies();
      await refusedBefore(() => drifted.createPostgresProductionRuntime({ processEnv: productionEnv(),
        hostMode: "production", dependencies: control.dependencies }), "PRODUCTION_HANDLER_REGISTRY_INVALID",
      "no claim: past the flags check");
      // Each OD-CR-5 flag's route claimed ported by the registry alone.
      for (const routeId of ["participant_export", "identity_google_start"]) {
        globalThis[claim] = routeId;
        const seams = dependencies();
        await refusedBefore(() => drifted.createPostgresProductionRuntime({ processEnv: productionEnv(),
          hostMode: "production", dependencies: seams.dependencies }), "HEALTH_CAPABILITY_FLAGS_DRIFT", routeId);
        assert.deepEqual(seams.calls.filter((call) => call.startsWith("pool-end:")).sort(), [
          "pool-end:tibotattle-origin-admission", "pool-end:tibotattle-origin-data",
          "pool-end:tibotattle-origin-readiness",
        ], `${routeId}: every opened pool is closed`);
        assert.ok(seams.calls.includes("connector-closed"), `${routeId}: the connector is closed`);
      }
    } finally {
      delete globalThis[claim];
      await server.close();
      await rm(cacheDir, { recursive: true, force: true });
    }
  });

// ---------------------------------------------------------------------------
// run_maintenance over C-MAINT's lifecycle pass (the ADMIN-R12 path)

const ADMIN_ORIGIN = "https://admin.synthetic.example";
const ADMIN_OWNER = "owner@synthetic.example";
const MAINTENANCE_NOW = Date.parse("2026-10-02T12:00:30.000Z");

/**
 * A pool whose sessions answer the lifecycle pass from a script: the
 * maintenance lock (held or not), the migration fence, the transaction
 * statements and the one receipt probe, with `serverVersionNum`. Any other
 * statement fails the check. Statements are recorded by their first words.
 */
function scriptedPassPool({ maintenanceLock = true, serverVersionNum = 170_004 } = {}) {
  const statements = [];
  return {
    statements,
    pool: {
      async connect() {
        return {
          async query(text) {
            const sql = String(text).trim();
            statements.push(sql.split(/\s+/u).slice(0, 2).join(" "));
            if (sql.startsWith("SELECT pg_try_advisory_lock(")) return { rows: [{ acquired: maintenanceLock }] };
            if (sql.startsWith("SELECT pg_try_advisory_lock_shared(")) return { rows: [{ acquired: true }] };
            if (sql.startsWith("SELECT pg_advisory_unlock")) return { rows: [{ released: true }] };
            if (sql.includes("current_setting('server_version_num')")) {
              return { rows: [{ server_version_num: serverVersionNum, schema_exists: true, history: "synthetic" }] };
            }
            if (/^(?:BEGIN|SET LOCAL|COMMIT|ROLLBACK)\b/u.test(sql)) return { rows: [] };
            throw new Error("the scripted pass reached a statement it does not answer");
          },
          release() {},
        };
      },
    },
  };
}

/** C-ADMIN's admin_action family with recording audit adapters and the real lifecycle-pass task. */
async function maintenanceAction(pool) {
  const action = await vite.ssrLoadModule("/cloud-run/routes/admin-action.mjs");
  const calls = [];
  const audit = (name, value) => async (input) => {
    calls.push([name, input.outcome ?? null, JSON.parse(JSON.stringify(input.details))]);
    return value;
  };
  const contexts = new WeakMap();
  const dispatch = action.createAdminActionDispatch({
    requestContext: (request) => contexts.get(request),
    clock: () => MAINTENANCE_NOW,
    admin: {
      setCollectionControls: async () => { throw new Error("not reached"); },
      beginAudit: audit("beginAudit", "11111111-2222-4333-8444-555555555555"),
      finishAudit: audit("finishAudit", undefined),
      finishAuditBestEffort: audit("finishAuditBestEffort", undefined),
      maintenance: host.createLifecyclePassMaintenance({
        pool, objectStore: { async head() { return null; }, async delete() {} }, primarySchema: "origin_primary",
      }),
    },
  });
  return {
    calls,
    async run() {
      const request = new Request(`${ADMIN_ORIGIN}/api/v1/admin/action`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: ADMIN_ORIGIN, "sec-fetch-site": "same-origin",
          "x-usage-monitor-admin": "1" },
        body: JSON.stringify({ action: "run_maintenance" }),
      });
      contexts.set(request, Object.freeze({ requestId: REQUEST_ID, routeId: "admin_action", adminIdentityKey: ADMIN_OWNER }));
      return dispatch(request);
    },
  };
}

test("run_maintenance over the lifecycle pass: a refused or failed pass is a failure audit and an error, never 200",
  async () => {
    const pass = await vite.ssrLoadModule("/src/postgres-lifecycle-pass.ts");
    // Every refused and failed pass code has exactly one of the three Worker answers.
    const { refused, failure } = pass.POSTGRES_LIFECYCLE_PASS_CODES;
    assert.deepEqual(Object.keys(host.LIFECYCLE_PASS_ADMIN_ERRORS).sort(), [...refused, ...failure].sort());
    const answers = Object.values(host.LIFECYCLE_PASS_ADMIN_ERRORS).map((answer) => `${answer.status} ${answer.code}`);
    assert.deepEqual([...new Set(answers)].sort(),
      ["500 INTERNAL_ERROR", "503 BACKEND_STORAGE_UNAVAILABLE", "503 LIFECYCLE_STATE_CONFLICT"]);
    for (const code of failure) {
      assert.equal(`${host.LIFECYCLE_PASS_ADMIN_ERRORS[code].status} ${host.LIFECYCLE_PASS_ADMIN_ERRORS[code].code}`,
        "500 INTERNAL_ERROR", code);
    }
    for (const code of ["POSTGRES_VERSION_UNSUPPORTED", "POSTGRES_SCHEMA_RECEIPT_MISMATCH", "LIFECYCLE_STATE_MISSING",
      "LIFECYCLE_STATE_SHAPE_INVALID"]) {
      assert.equal(host.LIFECYCLE_PASS_ADMIN_ERRORS[code].code, "BACKEND_STORAGE_UNAVAILABLE", code);
    }
    for (const code of ["LIFECYCLE_LEASE_CONFLICT", "LIFECYCLE_CYCLE_REGRESSED", "LIFECYCLE_STATE_CHECK_CONFLICT",
      "LIFECYCLE_RESTORE_PIN_CONFLICT"]) {
      assert.equal(host.LIFECYCLE_PASS_ADMIN_ERRORS[code].code, "LIFECYCLE_STATE_CONFLICT", code);
    }

    const expectFailure = async (pool, status, code, label) => {
      const action = await maintenanceAction(pool);
      const response = await action.run();
      assert.equal(response.status, status, label);
      assert.deepEqual(await response.json(), { error: { code, requestId: REQUEST_ID } }, label);
      assert.equal(response.headers.get("retry-after"), null, label);
      assert.deepEqual(action.calls, [
        ["beginAudit", null, { phase: "started" }],
        ["finishAuditBestEffort", "failure", { code }],
      ], `${label}: a started and a failure audit, no success`);
    };
    // A failed pass (no session): the Worker's raw-failure answer.
    await expectFailure({ async connect() { throw new Error("synthetic connect failure"); } },
      500, "INTERNAL_ERROR", "failure: POSTGRES_MAINTENANCE_UNAVAILABLE");
    // A refused pass: PostgreSQL 16 under the lock, read through the one
    // receipt reader inside the pass's transaction; nothing is written.
    const old = scriptedPassPool({ serverVersionNum: 160_004 });
    await expectFailure(old.pool, 503, "BACKEND_STORAGE_UNAVAILABLE", "refused: POSTGRES_VERSION_UNSUPPORTED");
    assert.ok(old.statements.includes("SELECT current_setting('server_version_num')::integer"), old.statements.join("; "));
    assert.ok(old.statements.includes("ROLLBACK"), "the refused transaction rolls back");
    assert.ok(!old.statements.some((statement) => /^(?:INSERT|UPDATE|DELETE)\b/u.test(statement)), "nothing written");
    assert.equal(old.statements.filter((statement) => statement.startsWith("SELECT pg_advisory_unlock")).length, 2,
      "the lock and the fence are released");
    // A skipped pass is still the Worker's 409 (C-ADMIN's mapping).
    const busy = scriptedPassPool({ maintenanceLock: false });
    await expectFailure(busy.pool, 409, "LIFECYCLE_STATE_CONFLICT", "skipped: MAINTENANCE_IN_PROGRESS");
  });

test("admin maintenance: SPD-G5's owner-only runtime activation is the telemetryRuntimeActivation task", async () => {
  const action = await vite.ssrLoadModule("/cloud-run/routes/admin-action.mjs");
  const unreachable = { async connect() { throw new Error("synthetic connect failure"); } };
  const maintenance = host.createPostgresOwnerMaintenance({
    pool: unreachable, objectStore: { async head() { return null; }, async delete() {} },
    primarySchema: "origin_primary", sourceCommit: COMMIT, clock: () => MAINTENANCE_NOW,
  });
  assert.ok(Object.isFrozen(maintenance));
  // One owner maintenance carries every optional task: the lifecycle pass, the
  // forced distribution sync, the v1.1 evidence adoption, the guarded v1.2
  // owner recovery and this activation.
  assert.deepEqual(Object.keys(maintenance).sort(),
    ["runMaintenance", "syncDistribution", "telemetryRuntimeActivation", "v11EvidenceAdoption", "v12DomainRecovery"]);
  const contexts = new WeakMap();
  const audits = [];
  const dispatch = action.createAdminActionDispatch({
    requestContext: (request) => contexts.get(request),
    clock: () => MAINTENANCE_NOW,
    admin: {
      setCollectionControls: async () => { throw new Error("not reached"); },
      beginAudit: async (input) => { audits.push(input); return "11111111-2222-4333-8444-555555555555"; },
      finishAudit: async (input) => { audits.push(input); },
      finishAuditBestEffort: async (input) => { audits.push(input); },
      maintenance,
    },
  });
  const send = (body) => {
    const request = new Request(`${ADMIN_ORIGIN}/api/v1/admin/action`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: ADMIN_ORIGIN, "sec-fetch-site": "same-origin",
        "x-usage-monitor-admin": "1" },
      body: JSON.stringify(body),
    });
    contexts.set(request, Object.freeze({ requestId: REQUEST_ID, routeId: "admin_action", adminIdentityKey: ADMIN_OWNER }));
    return dispatch(request);
  };
  // A malformed activation is the task's own 400, never the unported 503.
  const malformed = await send({ action: "run_maintenance", telemetryRuntimeActivation: { target: "performance" } });
  assert.equal(malformed.status, 400);
  assert.equal((await malformed.json()).error.code, "BODY_INVALID");
  // A well-formed activation reaches the task, which reads its database in
  // one transaction; with none reachable it answers its closed 503.
  const wellFormed = await send({
    action: "run_maintenance",
    telemetryRuntimeActivation: {
      confirmation: "activate_telemetry_performance_runtime",
      deployment: { historySha256: "a".repeat(64), sourceCommit: COMMIT },
      expectedRevision: 1,
      idempotencyKey: "4f2c8a7e-1b3d-4e5f-9a6b-7c8d9e0f1a2b",
      target: "performance",
    },
  });
  const answered = await wellFormed.json();
  assert.notEqual(answered.error?.code, "POSTGRES_ROUTE_NOT_PORTED");
  assert.equal(wellFormed.status, 503, JSON.stringify(answered));
  assert.equal(answered.error.code, "TELEMETRY_RUNTIME_ACTIVATION_UNAVAILABLE");
  assert.deepEqual(audits, [], "the activation task writes its own audit; the route writes none");
  // The lifecycle pass stays the plain run_maintenance task.
  assert.equal(typeof maintenance.runMaintenance, "function");
});
