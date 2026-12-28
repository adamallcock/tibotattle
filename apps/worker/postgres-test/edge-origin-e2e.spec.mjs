// E12: the thin edge end to end, locally.
//
//   client (dispatchFetch, synthetic CF-Connecting-IP)
//     -> the edge bundle in workerd (Miniflare), EDGE_UPSTREAM_MODE=gcp
//     -> its only network, scripts/edge-e2e/google-front-end.mjs: the token
//        issuer for the edge-minted ID token and the Cloud Run IAM front-end
//        emulator
//     -> the fastpath-test origin from cloud-run/dist/server.mjs behind the
//        EP-6 boundary (EDGE_ORIGIN_MODE=edge-test) on 127.0.0.1
//     -> PostgreSQL 17 (a fresh rehearsal-prefixed schema pair, dropped after)
//
// The unchanged Worker is the reference: the same bundle in worker mode
// (index.ts's default export, as E5's worker mode runs it) with full D1, R2,
// Durable Object and rate-limit storage. Requests that the Worker comparator
// covers are sent pairwise, edge first, with the same CF-Connecting-IP.
//
// Stages (design/edge-fastpath/E12.json): S0 modes, S1 edge-local classes,
// S2 the admin host, S3 forwarded rows and the route sweep, S4 admission under
// the checked-in production limits, S5 shipped-client flows, S6 upstream
// failures, S7 privacy on every exchange, S8 the Sparkle guard, S9 the golden
// community/daily read and the live check's write tier on the golden-seeded
// schema (EDGE_E2E_GOLDEN), S10 detector controls. S9 holds the golden's
// withheld model dates to the oracle's per-date expectation (OD-12, decision
// D7): EDGE_E2E_PER_DATE_EXPECTED, or for the committed Q-1 golden the one
// `npm run gcp:fastpath:rehearsal` uses.
//
// The community model speed decisions of 2026-10-10 add: S4, the two public
// reads (community/daily and community/model-performance) spending one
// per-client budget at the production limits, in either order; S9, a
// community-model-performance-v1 head written by the store's own writer
// served through the edge unchanged (public, max-age=300) and an unpublished
// slot as the origin's 404 no-store; S5, this line's shipped performance
// client (the exact grant v1 body of apps/local/accountless-contribution.js,
// runTelemetryPerformanceSync, a v20 day manifest) granted, given a
// 2026-09-29.1 capability, reporting and re-running idempotently through the
// edge after the owner's activation on a production origin's admin host, then
// the deployable refresh Job's run read back through
// GET /api/v1/admin/performance-intake and the published slot through the
// edge.
//
// Local only: nothing is deployed, nothing reaches Cloudflare or Google, and
// every key, token, account, address and row is synthetic and content-free.
// Run it serially under the image runtime (Node 22). The fast-path test-deploy
// script this spec imports reaches src/edge-origin-contract.ts through the
// rollout tooling, so a Node 22 before 22.18 needs --experimental-strip-types
// (the origin itself still loads from the bundled cloud-run/dist):
//
//   cd apps/worker && node cloud-run/build.mjs
//   PG_TEST_SOCKET=... PG_TEST_PORT=... ~/.nvm/versions/node/v22.16.0/bin/node \
//     --experimental-strip-types --test --test-concurrency=1 postgres-test/edge-origin-e2e.spec.mjs

import assert from "node:assert/strict";
import { after, mock, test } from "node:test";
import { execFile } from "node:child_process";
import { createHash, createHmac, randomBytes, randomUUID, webcrypto } from "node:crypto";
import { existsSync } from "node:fs";
import { lstat, mkdtemp, readdir, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import http from "node:http";
import { promisify } from "node:util";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Miniflare } from "miniflare";
import pg from "pg";
import { createServer } from "vite";
import {
  COMMUNITY_MODEL_PERFORMANCE_METHOD_VERSION,
  COMMUNITY_MODEL_PERFORMANCE_SCHEMA_VERSION,
  PERFORMANCE_FIELD_DICTIONARY_VERSION,
  buildCommunityModelPerformancePoint,
  buildPerformanceHistogram,
  canonicalTelemetryV11Json,
  canonicalTelemetryV12Json,
  parseCommunityModelPerformance,
  poolPerformanceHistograms,
  telemetryV11DayManifestDigestInput,
  telemetryV11RequiredConsent,
  telemetryV12DayManifestDigestInput,
  telemetryV12RequiredConsent,
} from "@app-usagemonitor/telemetry-contract";
import {
  compareAnalyticsV2Parity,
  perDateExpectationFor,
  withheldModelDatesOf,
} from "../scripts/analytics-v2-parity-compare.mjs";
import {
  ANALYTICS_V2_Q1_CURRENT_CONTRACT,
  loadQ1CurrentContract,
} from "../scripts/analytics-v2-parity-current-contract.mjs";
import { applyCurrentPostgresMigrations } from "../scripts/postgres-migrations.mjs";
import { buildEdgeBundle, readCompatibility } from "../scripts/edge-e2e/edge-bundle.mjs";
import {
  EDGE_E2E_ADMIN_ORIGIN,
  EDGE_E2E_AUDIENCE,
  EDGE_E2E_COMPATIBILITY,
  EDGE_E2E_INVOKER,
  EDGE_E2E_PUBLIC_ORIGIN,
  EDGE_E2E_SOURCE_COMMIT,
  EDGE_E2E_STRANGER,
  EDGE_E2E_UPSTREAM_ORIGIN,
  EDGE_E2E_VERIFIER,
  EDGE_E2E_WWW_ORIGIN,
  createAccessFixture,
  createEdgeInstance,
  createFixtureAssets,
  createReferenceInstance,
  createSparkleFixture,
  readCheckedInProductionLimits,
  readSanitizedProductionVars,
} from "../scripts/edge-e2e/edge-instances.mjs";
import {
  SIGNATURE_REMOVED,
  createGoogleFrontEnd,
  createSyntheticServiceAccountKey,
  loopbackOrigin,
} from "../scripts/edge-e2e/google-front-end.mjs";
import {
  MATRIX_VALUES,
  PUBLICATION_DISABLED_ROWS,
  SAME_ORIGIN,
  UNKNOWN_DEVICE_BEARER,
  UNKNOWN_UPLOAD_BEARER,
  adminRows,
  admissionRows,
  forwardedRows,
  localRows,
  performanceIntakeRows,
  sweepRows,
} from "../scripts/edge-e2e/request-matrix.mjs";
import { runTelemetryV11Sync } from "../test/helpers/contribution-v11-runner.js";
import { runTelemetryV12Sync } from "../test/helpers/contribution-v12-runner.js";
import {
  createTelemetryV11Envelope,
  createUnifiedIndexWriter,
  openLocalUnifiedIndex,
  outcomeOrdinal,
  reasoningEffortOrdinal,
  runIncrementalContributionSyncOnce,
  syncPreparedContributionEntryOnce,
} from "../test/helpers/contribution-shipped-client.js";
import { createTelemetryV12Envelope } from "../../../src/platform/telemetry-v12-envelope.js";
import { createTelemetryPerformanceEnvelope } from "../../../src/platform/telemetry-performance-envelope.js";
import { createTelemetryPerformanceClient } from "../../../src/application/telemetry-performance-client.js";
import {
  prepareTelemetryPerformanceDay,
  runTelemetryPerformanceSync,
} from "../../../src/contribution/telemetry-performance-sync.js";
import { liveWriteRows } from "../scripts/edge-live-check.mjs";
import { PERFORMANCE_TELEMETRY_ROUTE_IDS } from "../cloud-run/routes/performance-telemetry.mjs";
import { goldenSourceIdentity } from "../scripts/gcp-fastpath-seed.mjs";
import { REFRESH_JOB_RESOURCES, edgeTestProductionEnv, originSourceEnv } from "../scripts/gcp-fastpath-test-deploy.mjs";
import analyticsV2Config from "../vitest.analytics-v2.config.mjs";
import {
  PERFORMANCE_DICTIONARY_2026_09_29,
  ensurePerformanceFixtureKernel,
  seedPerformanceV12DayManifest,
  syntheticPerformanceRecord,
} from "./fixtures/performance-telemetry.mjs";

const PG_TEST_SOCKET = process.env.PG_TEST_SOCKET;
const PG_TEST_PORT = Number(process.env.PG_TEST_PORT ?? "55432");
const SKIP = !PG_TEST_SOCKET;
const GOLDEN = process.env.EDGE_E2E_GOLDEN ? resolve(process.env.EDGE_E2E_GOLDEN) : null;
const EDGE_TREE = process.env.EDGE_E2E_EDGE_TREE ? resolve(process.env.EDGE_E2E_EDGE_TREE) : null;
const WORKER_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/** Whether the edge tree's index.ts re-exports isPostgresWorkerRequestPathSupported. */
async function edgeIndexExportsPostgresPath() {
  const index = await readFile(join(EDGE_TREE ?? WORKER_ROOT, "src", "index.ts"), "utf8");
  return /^export \{ isPostgresWorkerRequestPathSupported \} from "\.\/backend-composition";$/mu.test(index);
}
const DIST_SERVER = join(WORKER_ROOT, "cloud-run", "dist", "server.mjs");
const SOURCE_ID = "synthetic-edge-e2e-journal";
const NAMESPACE = "synthetic-edge-e2e-namespace";
const KEY_ID = "key:synthetic-edge-e2e";
const DAY_MS = 86_400_000;
const LONG = 1_800_000;
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
/** Laboratory origin the shipped accountless client is configured with (see accountlessClientFetch). */
const LABORATORY_ORIGIN = "http://127.0.0.1:49111";
const RATE_LIMIT_PURPOSES = Object.freeze([
  "enrollment", "sign_in_start", "recovery", "device_disconnect", "device_credential_renew", "device_sync",
  "accountless_ownership", "accountless_renewal", "public_aggregate_read", "upload_authorization", "upload_ingress",
]);
/**
 * Headers a forwarded request may carry besides the contract's: Host, the
 * platform's CF-Worker zone header (Cloudflare adds it to every Worker
 * subrequest; its value is the zone, never client data), and the
 * cache-control/pragma pair workerd renders for the edge's cache: 'no-store'.
 * Miniflare's own mf-* transport headers never leave the harness.
 *
 * Claim boundary: this is what the edge's code and workerd send. Miniflare
 * does not add the headers Cloudflare's network adds to a production
 * subrequest; Cloudflare documents that a subrequest for a non-Cloudflare host
 * carries the client address in CF-Connecting-IP, which no Worker can change.
 * S7 cannot observe that. The owner-run probe in scripts/edge-ip-probe does
 * (decision record, section 5, OD-E6).
 */
const PLATFORM_REQUEST_HEADERS = Object.freeze({
  "cf-worker": /^[a-z0-9.-]+$/u,
  "cache-control": /^no-cache$/u,
  pragma: /^no-cache$/u,
});
/** Response headers that are transport framing, not content, on either hop. */
const TRANSPORT_RESPONSE_HEADERS = new Set(["content-length", "transfer-encoding", "connection", "keep-alive", "date"]);

// ---------------------------------------------------------------------------
// Fixture

let vite;
let fixturePromise = null;
const disposers = [];
const ipState = { next: 1 };

after(async () => {
  for (const dispose of disposers.reverse()) await dispose().catch(() => {});
  await vite?.close();
});

/** A fresh client address per row: 203.0.113.0/24, then 2001:db8::/32. */
function nextIp() {
  const index = ipState.next;
  ipState.next += 1;
  if (index < 255) return `203.0.113.${index}`;
  return `2001:db8::${index.toString(16)}`;
}

async function loadModules() {
  vite = await createServer({
    root: WORKER_ROOT,
    configFile: false,
    server: { middlewareMode: true, hmr: false, ws: false },
    appType: "custom",
    logLevel: "silent",
  });
  const load = (path) => vite.ssrLoadModule(path);
  const [registry, policy, contract, composition, session, codec, constants, subrequest, readiness, ingressBudget] =
    await Promise.all([
      load("/src/route-registry.ts"),
      load("/src/edge-admission-policy.ts"),
      load("/src/edge-origin-contract.ts"),
      load("/src/backend-composition.ts"),
      load("/src/session.ts"),
      load("/src/typed-telemetry-codec.ts"),
      load("/src/constants.ts"),
      load("/src/edge-google-subrequest.ts"),
      load("/src/postgres-readiness-contract.ts"),
      load("/src/postgres-ingress-budget.ts"),
    ]);
  return { registry, policy, contract, composition, session, codec, constants, subrequest, readiness, ingressBudget };
}

async function localSocket() {
  assert.match(PG_TEST_SOCKET ?? "", /^\/private\/tmp\/tibotattle-pg-[^/]+\/socket$/u);
  assert.ok(Number.isSafeInteger(PG_TEST_PORT) && PG_TEST_PORT > 0 && PG_TEST_PORT <= 65_535);
  const link = await lstat(PG_TEST_SOCKET);
  const host = await realpath(PG_TEST_SOCKET);
  const metadata = await stat(host);
  assert.equal(link.isSymbolicLink(), false);
  assert.ok(host.startsWith("/private/tmp/tibotattle-pg-"));
  assert.equal(metadata.isDirectory(), true);
  assert.equal(metadata.mode & 0o077, 0);
  assert.equal(metadata.uid, process.getuid());
  return { host, port: PG_TEST_PORT };
}

function poolOptions(socket, max, applicationName) {
  return {
    ...socket,
    user: process.env.PG_TEST_USER || "postgres",
    password: process.env.PG_TEST_PASSWORD || "synthetic-local-only",
    database: process.env.PG_TEST_DATABASE || "postgres",
    application_name: applicationName,
    ssl: false,
    max,
    connectionTimeoutMillis: 5_000,
  };
}

async function envelopeKeys() {
  const pair = await webcrypto.subtle.generateKey({
    name: "RSA-OAEP", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256",
  }, true, ["encrypt", "decrypt"]);
  return {
    publicText: JSON.stringify({ ...await webcrypto.subtle.exportKey("jwk", pair.publicKey), kid: KEY_ID }),
    privateText: JSON.stringify({ ...await webcrypto.subtle.exportKey("jwk", pair.privateKey), kid: KEY_ID }),
  };
}

/**
 * The upload-ingress budget the origin takes its shared lease from (D-CRB:
 * the contributions preamble now leases as the Worker does), set to the
 * checked-in env.production values the reference Worker's Durable Object
 * runs, so both refuse at the same budget.
 */
const ORIGIN_INGRESS_VAR_NAMES = Object.freeze([
  "UPLOAD_INGRESS_MAX_CONCURRENT", "UPLOAD_INGRESS_MAX_STARTS_PER_MINUTE", "UPLOAD_INGRESS_BURST",
  "UPLOAD_INGRESS_LEASE_SECONDS", "UPLOAD_INGRESS_BODY_TOTAL_SECONDS", "UPLOAD_INGRESS_BODY_IDLE_SECONDS",
]);

const RUNTIME_ENVIRONMENT_NAMES = Object.freeze([
  "POSTGRES_TEST_HTTP_MODE", "HOST", "PORT", "HOST_ORIGIN", "PUBLIC_ORIGIN", "ADMIN_HOST_ORIGIN",
  "K_SERVICE", "PRIMARY_DATABASE", "PRIMARY_SCHEMA", "PRIMARY_INSTANCE_CONNECTION_NAME",
  "LEDGER_DATABASE", "LEDGER_SCHEMA", "LEDGER_INSTANCE_CONNECTION_NAME", "POSTGRES_IAM_USER",
  "POSTGRES_SOURCE_ID", "POSTGRES_SOURCE_NAMESPACE", "POSTGRES_RATE_LIMIT_SECRET",
  "ENVELOPE_PUBLIC_JWK", "ENVELOPE_PRIVATE_JWK", "GCS_BUCKET_NAME", "GCS_QUARANTINE_BUCKET_HISTORY_PROOF",
  "GCS_ERASURE_BUCKET_HISTORY_PROOF",
  "ENVIRONMENT", "ENROLLMENT_MODE", "IDENTITY_LINK_SECRET", "IDENTITY_LINK_SECRET_VERSION",
  "GOOGLE_OIDC_CLIENT_ID", "GOOGLE_OIDC_CLIENT_SECRET", "SIGN_IN_START_MAX_PER_MINUTE",
  "ACCOUNTLESS_ENROLLMENT_MODE", "ACCOUNTLESS_OWNERSHIP_MODE", "SOURCE_CONTENT_DIGEST",
  "ANALYTICS_V2_ENABLED", "ANALYTICS_V2_TEST_NOW_MS",
  "EDGE_ORIGIN_MODE", "EDGE_ORIGIN_AUDIENCE", "EDGE_INVOKER_SERVICE_ACCOUNT",
  "EDGE_ORIGIN_VERIFIER_SERVICE_ACCOUNTS", ...ORIGIN_INGRESS_VAR_NAMES,
]);

async function withEnvironment(environment, work) {
  const saved = new Map(RUNTIME_ENVIRONMENT_NAMES.map((name) => [name, process.env[name]]));
  for (const name of RUNTIME_ENVIRONMENT_NAMES) delete process.env[name];
  for (const [name, value] of Object.entries(environment)) process.env[name] = value;
  try {
    return await work();
  } finally {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

async function freePort() {
  return new Promise((resolvePort, reject) => {
    const probe = createNetServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address();
      probe.close(() => resolvePort(port));
    });
  });
}

/** A migrated rehearsal schema with the state the intake specs seed (no deletion ledger: D4, SIMP-4). */
async function seedSchema(base, m, schema) {
  await applyCurrentPostgresMigrations({ role: "primary", schema, pool: base });
  const t = (name) => `"${schema}"."${name}"`;
  const now = new Date().toISOString();
  await base.query(`UPDATE ${t("collection_controls")}
      SET revision=2, control_state='operational', enrollment_enabled=true, upload_registration_enabled=true,
          processing_enabled=true, publication_enabled=true, updated_at=$1
    WHERE singleton=1`, [now]);
  await base.query(`INSERT INTO ${t("storage_source_state")} (singleton, source_id, authority_epoch)
    VALUES (1, $1, 0)`, [SOURCE_ID]);
  const namespace = await base.query(`INSERT INTO ${t("typed_telemetry_namespaces")} (original_id)
    VALUES ($1) RETURNING id`, [Buffer.from(m.codec.encodeTypedTelemetryId(NAMESPACE))]);
  for (const family of ["typed_v1_admission_state", "typed_v11_admission_state"]) {
    await base.query(`INSERT INTO ${t(family)}
        (id, source_namespace, namespace_id, runtime_contract_version, next_source_row_id)
      VALUES (1, $1, $2, 1, 1)`, [NAMESPACE, namespace.rows[0].id]);
  }
  await base.query(`UPDATE ${t("telemetry_transport_formats")} SET lifecycle='accepted'
    WHERE schema_version='telemetry-contribution-v1.1'`);
  await base.query(`UPDATE ${t("telemetry_v12_runtime")} SET state='active', changed_at=$1 WHERE id=1`, [now]);
  await base.query(`UPDATE ${t("telemetry_v12_typed_runtime")} SET state='active', changed_at=$1 WHERE id=1`, [now]);
  // Production always holds this row (the cutover's usage-correction stage
  // requires exactly one, and 0034's trigger keeps it immutable). The
  // effective reader (occurrence-source.ts readOwnerScope, mirroring the
  // d43c8f92 Worker's inner join) refuses every v1.2 owner without it, so a
  // refresh over a schema built from migrations alone fails its read phase
  // with ANALYTICS_V2_SOURCE_UNAVAILABLE once a v1.2 owner exists.
  await base.query(`INSERT INTO ${t("telemetry_usage_correction_runtime")}
      (id, schema_version, method_version, source_state, max_capture_rows, max_history_page)
    VALUES (1, 'telemetry-usage-correction-v1', 'usage-total-correction-v1', 'active', 200, 200)`);
  return t;
}

let serverModule = null;

/**
 * cloud-run/dist/server.mjs composed and served as the rehearsal's startOrigin does, behind EP-6.
 * `settings` replaces env values (S9: what the deploy gives an origin over a seeded schema).
 */
async function startOrigin({ socket, schema, keys, nowMs = null, objects, settings = {} }) {
  serverModule ??= await import(pathToFileURL(DIST_SERVER).href);
  const productionVars = await readSanitizedProductionVars(WORKER_ROOT);
  const port = await freePort();
  const hostOrigin = `http://127.0.0.1:${port}`;
  const bucket = "synthetic-edge-e2e-bucket";
  const pools = [];
  const env = {
    POSTGRES_TEST_HTTP_MODE: "fastpath-test",
    HOST: "127.0.0.1",
    PORT: String(port),
    HOST_ORIGIN: hostOrigin,
    PRIMARY_SCHEMA: schema,
    PRIMARY_DATABASE: process.env.PG_TEST_DATABASE || "postgres",
    PRIMARY_INSTANCE_CONNECTION_NAME: "synthetic-project:us-east1:synthetic-edge-e2e-primary",
    POSTGRES_IAM_USER: "synthetic-edge-e2e-runtime@synthetic.iam",
    POSTGRES_SOURCE_ID: SOURCE_ID,
    POSTGRES_SOURCE_NAMESPACE: NAMESPACE,
    POSTGRES_RATE_LIMIT_SECRET: randomBytes(32).toString("hex"),
    ENVELOPE_PUBLIC_JWK: keys.publicText,
    ENVELOPE_PRIVATE_JWK: keys.privateText,
    GCS_BUCKET_NAME: bucket,
    GCS_QUARANTINE_BUCKET_HISTORY_PROOF: JSON.stringify({
      bucket, bucketGeneration: "1", bucketMetageneration: "1", softDeleteRetentionDurationSeconds: "0",
    }),
    ACCOUNTLESS_ENROLLMENT_MODE: "enabled",
    ACCOUNTLESS_OWNERSHIP_MODE: "enabled",
    ANALYTICS_V2_ENABLED: "1",
    ...(nowMs === null ? {} : { ANALYTICS_V2_TEST_NOW_MS: String(nowMs) }),
    EDGE_ORIGIN_MODE: "edge-test",
    EDGE_ORIGIN_AUDIENCE: EDGE_E2E_AUDIENCE,
    EDGE_INVOKER_SERVICE_ACCOUNT: EDGE_E2E_INVOKER,
    EDGE_ORIGIN_VERIFIER_SERVICE_ACCOUNTS: EDGE_E2E_VERIFIER,
    ...Object.fromEntries(ORIGIN_INGRESS_VAR_NAMES.map((name) => [name, productionVars[name]])),
    ...settings,
  };
  const sigterm = process.listeners("SIGTERM");
  const sigint = process.listeners("SIGINT");
  const { runtime, close } = await withEnvironment(env, async () => {
    const runtime = await serverModule.createRuntime({
      dependencies: {
        ...serverModule.originCompositionDependencies(env),
        createConnector: () => ({ close() {} }),
        async createIamPool(options) {
          const pool = new pg.Pool(poolOptions(socket, options.max ?? 3, `edge-e2e-origin-${options.role}`));
          pool.on("error", () => {});
          pools.push(pool);
          return pool;
        },
        async createGoogleAccessTokenProvider() { return async () => "synthetic-access-token"; },
        createGcsQuarantineObjectStore: () => ({
          // RD-3's probe reads one key, which no upload ever writes.
          async head(key) { return objects.has(key) ? { key } : null; },
          async put(key, value) { objects.set(key, typeof value === "string" ? value : Buffer.from(value).toString()); },
          async delete(key) { objects.delete(key); },
        }),
      },
    });
    return { runtime, close: await serverModule.serve(runtime) };
  });
  assert.equal(runtime.postgresTestHostMode, "fastpath-test");
  assert.equal(runtime.edgeTestOrigin.listen.hostOrigin, hostOrigin);
  return {
    port,
    hostOrigin,
    async close() {
      await close().catch(() => {});
      for (const pool of pools) await pool.end().catch(() => {});
      for (const listener of process.listeners("SIGTERM")) {
        if (!sigterm.includes(listener)) process.removeListener("SIGTERM", listener);
      }
      for (const listener of process.listeners("SIGINT")) {
        if (!sigint.includes(listener)) process.removeListener("SIGINT", listener);
      }
    },
  };
}

async function fixture() {
  fixturePromise ??= (async () => {
    assert.ok(existsSync(DIST_SERVER), "run `node cloud-run/build.mjs` first");
    const m = await loadModules();
    // With EDGE_E2E_EDGE_TREE, the checked-in settings and main are the edge
    // tree's: S0 compares worker mode with that line's own main.
    const compatibility = await readCompatibility(EDGE_TREE ?? WORKER_ROOT);
    const bundle = await buildEdgeBundle({ workerRoot: WORKER_ROOT, edgeTree: EDGE_TREE });
    disposers.push(() => bundle.cleanup());
    const socket = await localSocket();
    const base = new pg.Pool(poolOptions(socket, 4, "edge-e2e-spec"));
    base.on("error", () => {});
    const version = await base.query("SELECT current_setting('server_version_num')::integer AS version, "
      + "inet_server_addr() AS address");
    assert.equal(version.rows[0].address, null, "the local Unix socket only");
    assert.equal(Math.floor(version.rows[0].version / 10_000), 17, "PostgreSQL 17");
    const schema = `tibotattle_fastpath_edge_e2e_${randomBytes(4).toString("hex")}`;
    const created = [];
    disposers.push(async () => {
      for (const name of [...created].reverse()) await base.query(`DROP SCHEMA IF EXISTS "${name}" CASCADE`);
      await base.end();
    });
    for (const name of [schema]) {
      await base.query(`CREATE SCHEMA "${name}"`);
      created.push(name);
    }
    const t = await seedSchema(base, m, schema);
    const keys = await envelopeKeys();
    const objects = new Map();
    const origin = await startOrigin({ socket, schema, keys, objects });
    disposers.push(() => origin.close());
    const invoker = createSyntheticServiceAccountKey(EDGE_E2E_INVOKER);
    const frontEnd = createGoogleFrontEnd({
      invoker, verifiers: [EDGE_E2E_VERIFIER], audience: EDGE_E2E_AUDIENCE,
      upstreamOrigin: EDGE_E2E_UPSTREAM_ORIGIN, origin: loopbackOrigin(origin.port),
    });
    const access = createAccessFixture();
    const sparkle = await createSparkleFixture(WORKER_ROOT);
    const assets = await createFixtureAssets(WORKER_ROOT);
    const clientKeySecret = randomBytes(32).toString("hex");
    const common = { bundle, access, sparkle, assets };
    const edge = await createEdgeInstance({ ...common, mode: "gcp", frontEnd, invokerKeyJson: invoker.keyJson,
      clientKeySecret });
    disposers.push(() => edge.dispose());
    const reference = await createReferenceInstance({ ...common, envelope: keys });
    disposers.push(() => reference.dispose());
    return {
      m, compatibility, bundle, socket, base, schema, created, t, keys, objects, origin, invoker,
      frontEnd, access, sparkle, assets, clientKeySecret, edge, reference, common,
      allExchanges: [],
      rows: [],
      transportRetries: [],
    };
  })();
  return fixturePromise;
}

// ---------------------------------------------------------------------------
// Requests

const HOST_ORIGINS = Object.freeze({ apex: EDGE_E2E_PUBLIC_ORIGIN, admin: EDGE_E2E_ADMIN_ORIGIN, www: EDGE_E2E_WWW_ORIGIN });

function unknownDeviceBearer() {
  return `Device um_device_${randomUUID()}.${randomBytes(32).toString("base64url")}`;
}

function unknownUploadBearer() {
  return `Upload um_device_upload_${randomUUID()}.${"A".repeat(43)}`;
}

/** The concrete request for a matrix row. */
function materialize(row, f) {
  const headers = {};
  for (const [name, value] of Object.entries(row.headers ?? {})) {
    if (value === UNKNOWN_DEVICE_BEARER) headers[name] = unknownDeviceBearer();
    else if (value === UNKNOWN_UPLOAD_BEARER) headers[name] = unknownUploadBearer();
    else if (value === SAME_ORIGIN) headers[name] = HOST_ORIGINS[row.host];
    else headers[name] = value;
  }
  if (row.accessToken !== undefined && row.accessToken !== null) {
    const token = row.accessToken === "malformed" ? "not.a-valid.access-token" : f.access[row.accessToken]();
    if (row.accessCarrier === "cookie") {
      headers.cookie = headers.cookie === undefined ? `CF_Authorization=${token}` : `${headers.cookie}; CF_Authorization=${token}`;
    } else {
      headers["cf-access-jwt-assertion"] = token;
    }
  }
  const body = row.bodyBytes === undefined ? row.body : "x".repeat(row.bodyBytes);
  return {
    url: `${HOST_ORIGINS[row.host]}${row.path}`,
    options: { method: row.method, headers, body, chunked: row.chunked === true },
  };
}

/** The production handler's closed unported code (CR-6, D-CRB). */
const UNPORTED_CODE = "POSTGRES_ROUTE_NOT_PORTED";

/**
 * The origin's closed unported answer through the edge: 503 with exactly the
 * Worker envelope keys and POSTGRES_ROUTE_NOT_PORTED, no-store, and no
 * retry-after (OD-CR-6 (iv)). The body carries a request id, so fields are
 * compared, never bytes.
 */
function assertUnported(answer, label) {
  assert.equal(answer.status, 503, `${label}: ${answer.text}`);
  assert.deepEqual(errorEnvelope(answer), { keys: ["error"], errorKeys: ["code", "requestId"], code: UNPORTED_CODE },
    label);
  assert.equal(answer.header("retry-after"), null, `${label}: no retry-after`);
  assert.equal(answer.header("cache-control"), "no-store", label);
}

function errorEnvelope(answer) {
  const value = answer.json();
  if (value === null || typeof value !== "object" || value.error === null || typeof value.error !== "object") {
    return null;
  }
  return { keys: Object.keys(value).sort(), errorKeys: Object.keys(value.error).sort(), code: value.error.code };
}

/** The Worker comparator: the fields E12 names, and the bytes when the row asks. */
function workerMismatches(edgeAnswer, referenceAnswer, { bodyEqual = false } = {}) {
  const fields = (answer) => ({
    status: answer.status,
    allow: answer.header("allow"),
    location: answer.header("location"),
    cacheControl: answer.header("cache-control"),
    contentType: answer.header("content-type"),
    retryAfter: answer.header("retry-after"),
    setCookies: answer.headers.filter(([name]) => name === "set-cookie").length,
    envelope: errorEnvelope(answer),
  });
  const mismatches = [];
  const edgeFields = fields(edgeAnswer);
  const referenceFields = fields(referenceAnswer);
  for (const key of Object.keys(edgeFields)) {
    if (JSON.stringify(edgeFields[key]) !== JSON.stringify(referenceFields[key])) {
      mismatches.push(`${key}: edge ${JSON.stringify(edgeFields[key])} worker ${JSON.stringify(referenceFields[key])}`);
    }
  }
  if (bodyEqual && !edgeAnswer.body.equals(referenceAnswer.body)) mismatches.push("body bytes differ");
  return mismatches;
}

/** The admission verdict only: status, retry-after and the error envelope. */
function verdictMismatches(edgeAnswer, referenceAnswer) {
  return workerMismatches(edgeAnswer, referenceAnswer).filter((mismatch) =>
    /^(?:status|retryAfter|envelope):/u.test(mismatch));
}

function comparableHeaders(pairs, { dropContract }) {
  const dropped = new Set(dropContract);
  return pairs
    .filter(([name]) => !TRANSPORT_RESPONSE_HEADERS.has(name) && !dropped.has(name)
      && !name.startsWith("mf-"))
    .map(([name, value]) => `${name}: ${value}`)
    .sort();
}

/** The transparency comparator for one forwarded exchange and the client's answer. */
function transparencyMismatches(f, answer, exchange) {
  const mismatches = [];
  if (exchange.originStatus === undefined) return [`no origin answer (${exchange.outcome})`];
  if (answer.status !== exchange.originStatus) mismatches.push(`status ${answer.status} != origin ${exchange.originStatus}`);
  if (!answer.body.equals(exchange.originBody ?? Buffer.alloc(0))) mismatches.push("body bytes differ from the origin's");
  const contractDropped = f.m.contract.DROPPED_RESPONSE_HEADERS;
  const fromOrigin = comparableHeaders(exchange.originHeaders, { dropContract: contractDropped });
  const atClient = comparableHeaders(answer.headers, { dropContract: [] });
  if (JSON.stringify(fromOrigin) !== JSON.stringify(atClient)) {
    mismatches.push(`headers differ: origin ${JSON.stringify(fromOrigin)} client ${JSON.stringify(atClient)}`);
  }
  // transfer-encoding, connection and keep-alive at the client are the client
  // hop's own framing (workerd and Miniflare frame the response themselves);
  // every other dropped name must be gone.
  for (const name of contractDropped) {
    if (!TRANSPORT_RESPONSE_HEADERS.has(name) && answer.header(name) !== null) {
      mismatches.push(`dropped header ${name} reached the client`);
    }
  }
  return mismatches;
}

function rateLimitKeys(secret, ip) {
  const keys = [];
  for (const purpose of RATE_LIMIT_PURPOSES) {
    const material = `app-usagemonitor/rate-limit/v1\0${purpose}\0${ip.toLowerCase()}`;
    keys.push(createHmac("sha256", secret).update(material).digest("hex"));
    keys.push(createHash("sha256").update(material).digest("hex"));
  }
  return keys;
}

/** S7: the privacy assertions on one forwarded exchange. */
function privacyViolations(f, exchange, { ip, hostKind = null }) {
  const violations = [];
  const contract = f.m.contract;
  const allowed = new Set([
    ...contract.FORWARDED_REQUEST_HEADERS,
    ...contract.EDGE_CONTRACT_REQUEST_HEADERS,
    contract.EDGE_HEADERS.invokerToken,
    f.m.subrequest.EDGE_SUBREQUEST_REAL_IP_HEADER,
    "host",
    "transfer-encoding",
  ]);
  const kind = exchange.requestHeaders.find(([name]) => name === contract.EDGE_HEADERS.host)?.[1] ?? null;
  if (hostKind !== null && kind !== hostKind) violations.push(`host kind ${kind} != ${hostKind}`);
  if (kind === "admin") allowed.add("cf-access-jwt-assertion");
  const secrets = ip === null ? [] : [ip.toLowerCase(), ...rateLimitKeys(f.clientKeySecret, ip)];
  for (const [name, value] of exchange.requestHeaders) {
    if (name.startsWith("mf-")) continue;
    const platform = PLATFORM_REQUEST_HEADERS[name];
    if (!allowed.has(name)) {
      if (platform === undefined) violations.push(`header ${name} forwarded`);
      else if (!platform.test(value)) violations.push(`platform header ${name} carries a client value`);
    }
    if (/^(?:x-forwarded-|forwarded$|true-client-ip$|user-agent$)/u.test(name)) {
      violations.push(`forbidden header ${name}`);
    }
    // The edge sets x-real-ip, and only to the constant placeholder (the one
    // address header a Worker can set on a subrequest; Cloudflare fills it
    // with the client address otherwise).
    if (name === f.m.subrequest.EDGE_SUBREQUEST_REAL_IP_HEADER && value !== f.m.subrequest.EDGE_SUBREQUEST_REAL_IP) {
      violations.push(`x-real-ip is not the placeholder`);
    }
    if (name.startsWith("cf-") && name !== "cf-worker" && !(name === "cf-access-jwt-assertion" && kind === "admin")) {
      violations.push(`cf header ${name}`);
    }
    for (const secret of secrets) {
      if (value.toLowerCase().includes(secret)) violations.push(`header ${name} carries the client address or its key`);
    }
  }
  for (const secret of secrets) {
    if (exchange.url.toLowerCase().includes(secret)) violations.push("URL carries the client address or its key");
  }
  const realIps = exchange.requestHeaders.filter(([name]) => name === f.m.subrequest.EDGE_SUBREQUEST_REAL_IP_HEADER);
  if (realIps.length !== 1) violations.push(`x-real-ip sent ${realIps.length} times`);
  const requestId = exchange.requestHeaders.find(([name]) => name === contract.EDGE_HEADERS.requestId)?.[1];
  if (!UUID_V4.test(requestId ?? "")) violations.push("request id is not a UUID v4");
  const path = exchange.url.split("?")[0];
  const route = f.m.registry.matchWorkerRoute(path);
  const policy = route.kind === "exact" ? f.m.policy.edgeAdmissionPolicyFor(route.id) : null;
  const admission = exchange.requestHeaders.find(([name]) => name === contract.EDGE_HEADERS.admission)?.[1] ?? null;
  if (policy === null && admission !== null) violations.push(`admission header on ${route.id}`);
  if (policy !== null && (admission === null || contract.decodeEdgeAdmission(admission)?.purpose !== policy.purpose)) {
    violations.push(`admission header ${admission} on ${route.id}`);
  }
  if (path === contract.GOOGLE_CALLBACK_PATH && exchange.url.includes("?")) violations.push("callback query on the URL");
  const token = exchange.requestHeaders.find(([name]) => name === contract.EDGE_HEADERS.invokerToken)?.[1] ?? "";
  if (!/^Bearer [A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/u.test(token)) violations.push("no edge ID token");
  const delivered = exchange.forwardedHeaders?.["x-serverless-authorization"] ?? "";
  if (exchange.forwardedHeaders !== undefined && !delivered.endsWith(`.${SIGNATURE_REMOVED}`)) {
    violations.push("front end did not strip the token signature");
  }
  return violations;
}

/**
 * One row against the edge (and the reference, pairwise, when the Worker
 * comparator applies). Records the exchanges, asserts the row's comparators
 * and S7, and returns the answers.
 */
/**
 * A multi-MiB body that the server refuses before reading it is answered
 * early, and workerd then closes the local client connection while
 * Miniflare's client (undici) may still be sending; undici can report that as
 * a "terminated" fetch instead of the answer. That race is in the local
 * client transport, for the Worker and the edge alike, so such a row is sent
 * again (at most twice) and the retry is recorded in the report.
 */
async function sendRow(f, instance, url, options, row, beforeAttempt = () => {}) {
  for (let attempt = 0; ; attempt += 1) {
    beforeAttempt();
    try {
      return await instance.fetch(url, options);
    } catch (error) {
      const largeBody = (row.bodyBytes ?? 0) >= 1024 * 1024;
      if (!largeBody || attempt >= 2 || !(error instanceof TypeError)) throw error;
      f.transportRetries.push({ row: row.id, attempt: attempt + 1, message: String(error.message).slice(0, 40) });
    }
  }
}

async function runRow(f, row, { edge = f.edge, reference = f.reference, ip = nextIp(), extraCheck } = {}) {
  const { url, options } = materialize(row, f);
  let mark = f.frontEnd.mark();
  const edgeAnswer = await sendRow(f, edge, url, { ...options, ip }, row, () => { mark = f.frontEnd.mark(); });
  const exchanges = f.frontEnd.since(mark);
  let referenceAnswer = null;
  if (row.comparators.includes("worker")) {
    referenceAnswer = await sendRow(f, reference, url, { ...options, ip }, row);
    assert.deepEqual(workerMismatches(edgeAnswer, referenceAnswer, row), [],
      `${row.id}: edge and Worker differ (edge ${edgeAnswer.status} ${edgeAnswer.text.slice(0, 200)}; `
      + `exchanges ${JSON.stringify(exchanges.map((exchange) => [exchange.outcome, exchange.originStatus,
        exchange.framing, exchange.requestBodyBytes ?? null]))}; edge log ${edge.warnLines().at(-1) ?? "none"})`);
  }
  if (row.comparators.includes("local")) assert.equal(exchanges.length, 0, `${row.id}: answered at the edge`);
  if (row.comparators.includes("transparency")) {
    assert.equal(exchanges.length, 1, `${row.id}: exactly one forwarded exchange`);
    assert.deepEqual(transparencyMismatches(f, edgeAnswer, exchanges[0]), [], `${row.id}: transparency`);
  }
  if (row.comparators.includes("unported")) assertUnported(edgeAnswer, row.id);
  const expect = row.expect ?? {};
  if (expect.status !== undefined) assert.equal(edgeAnswer.status, expect.status, `${row.id}: ${edgeAnswer.text.slice(0, 300)}`);
  if (expect.code !== undefined) assert.equal(errorEnvelope(edgeAnswer)?.code, expect.code, row.id);
  if (expect.location !== undefined) assert.equal(edgeAnswer.header("location"), expect.location, row.id);
  if (expect.allow !== undefined) assert.equal(edgeAnswer.header("allow"), expect.allow, row.id);
  if (expect.served !== undefined) {
    assert.equal(errorEnvelope(edgeAnswer)?.code === UNPORTED_CODE, !expect.served,
      `${row.id}: served=${expect.served} (${edgeAnswer.status} ${edgeAnswer.text.slice(0, 160)})`);
  }
  for (const exchange of exchanges) {
    assert.deepEqual(privacyViolations(f, exchange, { ip, hostKind: expect.forwardedHostKind ?? null }), [],
      `${row.id}: S7 privacy`);
    f.allExchanges.push({ exchange, ip, row: row.id });
  }
  if (expect.forwardsAccessAssertion !== undefined) {
    const forwarded = exchanges[0].requestHeaders.some(([name]) => name === "cf-access-jwt-assertion");
    assert.equal(forwarded, expect.forwardsAccessAssertion, `${row.id}: Access assertion forwarded`);
    assert.ok(exchanges[0].requestHeaders.some(([name, value]) => name === "cookie" && value.length > 0),
      `${row.id}: cookie forwarded`);
  }
  if (expect.callbackHeader !== undefined) {
    const header = exchanges[0].requestHeaders.find(([name]) => name === f.m.contract.EDGE_HEADERS.callbackQuery);
    assert.equal(header?.[1], expect.callbackHeader, `${row.id}: callback query travels in the header`);
  }
  f.rows.push({ stage: row.stage ?? null, id: row.id, status: edgeAnswer.status, exchanges: exchanges.length,
    framing: exchanges.map((exchange) => exchange.framing) });
  if (extraCheck) await extraCheck({ edgeAnswer, referenceAnswer, exchanges });
  return { edgeAnswer, referenceAnswer, exchanges };
}

// ---------------------------------------------------------------------------
// S0: modes

test("S0 modes: fenced, absent and invalid gcp answer at the edge; worker mode equals today's main byte for byte", {
  skip: SKIP, timeout: LONG,
}, async () => {
  const f = await fixture();
  // The e2e bundle carries the checked-in compatibility settings.
  assert.equal(f.compatibility.e2e.date, f.compatibility.checkedIn.date);
  assert.deepEqual(f.compatibility.e2e.flags, f.compatibility.checkedIn.flags);
  // workerd starts the bundle only when every named export is a handler or function.
  // The production line's index.ts (d43c8f92) has no PostgreSQL request-path
  // export; an edge tree that lacks it is held to the list without it.
  assert.deepEqual([...f.bundle.exports], ["UploadIngressBudget", "contributionRequestPreflight", "default", "handleRequest",
    ...(await edgeIndexExportsPostgresPath() ? ["isPostgresWorkerRequestPathSupported"] : []),
    "runScheduledMaintenance"]);

  const fenced = await createEdgeInstance({ ...f.common, mode: "fenced", invokerKeyJson: f.invoker.keyJson });
  disposers.push(() => fenced.dispose());
  const health = await fenced.fetch(`${EDGE_E2E_PUBLIC_ORIGIN}/api/health`, { ip: nextIp() });
  assert.equal(health.status, 200);
  assert.deepEqual(health.json(), {
    status: "ok", mode: "migration-mutation-barrier",
    maintenance: { state: "fenced", storageQualified: false },
    deployment: { sourceCommit: EDGE_E2E_SOURCE_COMMIT },
  });
  for (const [url, method] of [
    [`${EDGE_E2E_PUBLIC_ORIGIN}/api/ready`, "GET"],
    [`${EDGE_E2E_PUBLIC_ORIGIN}/api/v1/contributions`, "POST"],
    [`${EDGE_E2E_PUBLIC_ORIGIN}/api/v1/community/daily${MATRIX_VALUES.dailyQuery}`, "GET"],
    [`${EDGE_E2E_PUBLIC_ORIGIN}/admin`, "GET"],
    [`${EDGE_E2E_ADMIN_ORIGIN}/api/v1/admin/overview`, "GET"],
    [`${EDGE_E2E_PUBLIC_ORIGIN}/api/v1/internal/release/appcast`, "POST"],
  ]) {
    const answer = await fenced.fetch(url, { method, ip: nextIp(), ...(method === "POST" ? { body: "{}",
      headers: { "content-type": "application/json" } } : {}) });
    assert.equal(answer.status, 503, url);
    assert.equal(errorEnvelope(answer)?.code, "MUTATION_BARRIER_ACTIVE", url);
    assert.equal(answer.header("retry-after"), "300", url);
    assert.equal(answer.header("cache-control"), "no-store", url);
  }
  const wwwApi = await fenced.fetch(`${EDGE_E2E_WWW_ORIGIN}/api/x`, { ip: nextIp() });
  assert.equal(wwwApi.status, 503);
  assert.equal(errorEnvelope(wwwApi)?.code, "MUTATION_BARRIER_ACTIVE");
  assert.equal(wwwApi.header("retry-after"), "300");
  const asset = await fenced.fetch(`${EDGE_E2E_PUBLIC_ORIGIN}/privacy.html`, { ip: nextIp() });
  assert.equal(asset.status, 200);
  assert.equal(asset.header("retry-after"), null);
  assert.equal(fenced.refusals.length, 0, "fenced mode makes no subrequest");

  for (const [label, mode, overrides] of [
    ["absent mode", null, {}],
    ["cased mode", "GCP", {}],
    ["gcp with a short client-key secret", "gcp", { EDGE_CLIENT_KEY_SECRET: "too-short" }],
    ["gcp with an http upstream", "gcp", { EDGE_UPSTREAM_ORIGIN: "http://edge-e2e-origin-000000000000.us-east1.run.app" }],
    ["gcp without the invoker key", "gcp", { EDGE_INVOKER_KEY_JSON: undefined }],
    ["gcp without PUBLIC_ORIGIN", "gcp", { PUBLIC_ORIGIN: undefined }],
  ]) {
    const instance = await createEdgeInstance({ ...f.common, mode, frontEnd: f.frontEnd,
      invokerKeyJson: f.invoker.keyJson, overrides });
    disposers.push(() => instance.dispose());
    const mark = f.frontEnd.mark();
    const tokenMark = f.frontEnd.tokenRequests.length;
    const page = await instance.fetch(`${EDGE_E2E_PUBLIC_ORIGIN}/privacy.html`, { ip: nextIp() });
    assert.equal(page.status, 200, `${label}: assets serve`);
    if (overrides.PUBLIC_ORIGIN === undefined && Object.hasOwn(overrides, "PUBLIC_ORIGIN")) {
      // Without a pinned origin there is no www alias to redirect.
    } else {
      const www = await instance.fetch(`${EDGE_E2E_WWW_ORIGIN}/privacy.html`, { ip: nextIp() });
      assert.equal(www.status, 308, `${label}: www redirects`);
    }
    for (const path of ["/api/health", "/api/v1/envelope-key", `/api/v1/community/daily${MATRIX_VALUES.dailyQuery}`]) {
      const answer = await instance.fetch(`${EDGE_E2E_PUBLIC_ORIGIN}${path}`, { ip: nextIp() });
      assert.equal(answer.status, 503, `${label} ${path}`);
      assert.equal(errorEnvelope(answer)?.code, "EDGE_NOT_CONFIGURED", `${label} ${path}`);
      assert.equal(answer.header("retry-after"), "60", `${label} ${path}`);
      assert.equal(answer.header("cache-control"), "no-store", `${label} ${path}`);
    }
    assert.equal(f.frontEnd.since(mark).length, 0, `${label}: no front-end exchange`);
    assert.equal(f.frontEnd.tokenRequests.length, tokenMark, `${label}: no token request`);
    const warns = instance.warnLines().filter((line) => line.includes("EDGE_NOT_CONFIGURED"));
    assert.equal(warns.length, 3, `${label}: one warn line per refusal`);
    for (const line of warns) assert.equal(line, "{\"level\":\"warn\",\"code\":\"EDGE_NOT_CONFIGURED\"}");
  }

  // Worker mode is today's main: the edge bundle in worker mode and the
  // checked-in wrangler.jsonc main, built with the same settings, answer the
  // same requests with the same bytes (request ids aside).
  const todayBundle = await buildEdgeBundle({ workerRoot: WORKER_ROOT, edgeTree: EDGE_TREE,
    main: f.compatibility.checkedIn.main });
  disposers.push(() => todayBundle.cleanup());
  const today = await createReferenceInstance({ ...f.common, bundle: todayBundle, mode: null, envelope: f.keys });
  disposers.push(() => today.dispose());
  const workerMode = await createReferenceInstance({ ...f.common, envelope: f.keys });
  disposers.push(() => workerMode.dispose());
  const mask = (text) => text.replace(/[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}/gu, "<uuid>");
  const samples = [
    [EDGE_E2E_WWW_ORIGIN, "/x?y=1", "GET"], [EDGE_E2E_PUBLIC_ORIGIN, "/", "GET"],
    [EDGE_E2E_PUBLIC_ORIGIN, "/api/health", "GET"], [EDGE_E2E_PUBLIC_ORIGIN, "/api/v1/envelope-key", "GET"],
    [EDGE_E2E_PUBLIC_ORIGIN, "/api/v1/nope", "GET"], [EDGE_E2E_PUBLIC_ORIGIN, "/api/v1/session", "POST"],
    [EDGE_E2E_PUBLIC_ORIGIN, `/api/v1/community/daily${MATRIX_VALUES.dailyQuery}`, "GET"],
    [EDGE_E2E_PUBLIC_ORIGIN, "/api/v1/device/sync/state", "GET"],
    [EDGE_E2E_PUBLIC_ORIGIN, "/api/v1/contributions", "POST"],
    [EDGE_E2E_ADMIN_ORIGIN, "/admin", "GET"],
  ];
  for (const [originUrl, path, method] of samples) {
    const ip = nextIp();
    const options = { method, ip, ...(method === "POST" ? { body: "{}", headers: { "content-type": "application/json" } } : {}) };
    const a = await workerMode.fetch(`${originUrl}${path}`, options);
    const b = await today.fetch(`${originUrl}${path}`, options);
    assert.equal(a.status, b.status, path);
    assert.deepEqual(a.headers.filter(([name]) => name !== "date"), b.headers.filter(([name]) => name !== "date"), path);
    assert.equal(mask(a.text), mask(b.text), path);
  }
  assert.equal(today.refusals.length + workerMode.refusals.length, 0, "the Worker made no subrequest");

  // E5 caches one proxy per env object (a WeakMap). workerd hands the same env
  // object to every request of an isolate, sequential or concurrent, so the
  // invoker key is imported once per isolate.
  const probe = new Miniflare({ modules: true, compatibilityDate: EDGE_E2E_COMPATIBILITY.date,
    compatibilityFlags: [...EDGE_E2E_COMPATIBILITY.flags], bindings: { SETTING: "1" },
    script: "const seen = new WeakSet(); export default { async fetch(request, env) {"
      + " const had = seen.has(env); seen.add(env); return new Response(String(had)); } };" });
  try {
    const sequential = [];
    for (let index = 0; index < 3; index += 1) sequential.push(await (await probe.dispatchFetch("http://probe.test/")).text());
    const concurrent = await Promise.all([1, 2, 3].map(async () => (await probe.dispatchFetch("http://probe.test/")).text()));
    assert.deepEqual([...sequential, ...concurrent], ["false", "true", "true", "true", "true", "true"]);
  } finally {
    await probe.dispose();
  }
});

// ---------------------------------------------------------------------------
// S1: edge-local classes

test("S1 local: www, assets, unknown API, admin APIs on the apex, Apple, 405s and PUBLICATION_DISABLED equal the Worker", {
  skip: SKIP, timeout: LONG,
}, async () => {
  const f = await fixture();
  for (const row of localRows({ registry: f.m.registry.WORKER_ROUTE_POLICY })) {
    await runRow(f, { ...row, stage: "S1" });
  }
  const disabledEdge = await createEdgeInstance({ ...f.common, mode: "gcp", frontEnd: f.frontEnd,
    invokerKeyJson: f.invoker.keyJson, publicAnalyticsMode: "disabled" });
  disposers.push(() => disabledEdge.dispose());
  const disabledReference = await createReferenceInstance({ ...f.common, envelope: f.keys,
    overrides: { PUBLIC_ANALYTICS_MODE: "disabled" } });
  disposers.push(() => disabledReference.dispose());
  // Both public reads (community/daily and the owner-decided model-performance
  // read of 2026-10-10) answer the pre-gate locally, before any limiter.
  for (const row of PUBLICATION_DISABLED_ROWS) {
    await runRow(f, { ...row, stage: "S1" }, { edge: disabledEdge, reference: disabledReference });
  }
});

// ---------------------------------------------------------------------------
// S2: the admin host

test("S2 admin: the Access chokepoint equals the Worker; owner admin APIs forward with the assertion and answer unported", {
  skip: SKIP, timeout: LONG,
}, async () => {
  const f = await fixture();
  for (const row of adminRows()) await runRow(f, { ...row, stage: "S2" });

  // A production-ENVIRONMENT edge: no test JWKS reaches the Worker code, so
  // the chokepoint fetches the Access JWKS over the edge's own network, and
  // with distribution analytics configured an owner overview read starts the
  // Cloudflare GraphQL reads on that same single path. The front end serves
  // the synthetic JWKS and refuses api.cloudflare.com; the overview is the
  // origin's closed unported 503 (the edge-test origin composes no admin
  // family, so its admin host stays refused, OD-CR-3; production opens it,
  // ADMIN-R12), so nothing is merged and the answer passes through.
  const jwksHost = "synthetic-edge.cloudflareaccess.com";
  const frontEnd = createGoogleFrontEnd({ invoker: f.invoker, verifiers: [EDGE_E2E_VERIFIER], audience: EDGE_E2E_AUDIENCE,
    upstreamOrigin: EDGE_E2E_UPSTREAM_ORIGIN, origin: loopbackOrigin(f.origin.port),
    fixtureHosts: { [jwksHost]: (req, res) => {
      req.resume();
      res.writeHead(200, { "content-type": "application/json" });
      res.end(f.access.jwksJson);
    } } });
  const production = await createEdgeInstance({ ...f.common, mode: "gcp", frontEnd, invokerKeyJson: f.invoker.keyJson,
    overrides: { ENVIRONMENT: "production", DISTRIBUTION_ANALYTICS_ZONE_ID: "0".repeat(32),
      DISTRIBUTION_ANALYTICS_API_TOKEN: "synthetic-distribution-token" } });
  disposers.push(() => production.dispose());
  const overview = await production.fetch(`${EDGE_E2E_ADMIN_ORIGIN}/api/v1/admin/overview`, { ip: nextIp(),
    headers: { "cf-access-jwt-assertion": f.access.owner() } });
  assertUnported(overview, "production-environment overview");
  assert.equal(frontEnd.exchanges.length, 1, "the overview was forwarded once");
  assert.deepEqual(transparencyMismatches(f, overview, frontEnd.exchanges[0]), []);
  assert.deepEqual(frontEnd.fixtureRequests.map((request) => request.host), [jwksHost], "the JWKS came over the edge's network");
  const graphql = frontEnd.refusals.filter((refusal) => refusal.host === "api.cloudflare.com");
  assert.ok(graphql.length > 0 && graphql.length === frontEnd.refusals.length,
    "the distribution reads used the same single path, and only they were refused");
  const nonOwner = await production.fetch(`${EDGE_E2E_ADMIN_ORIGIN}/admin`, { ip: nextIp(),
    headers: { "cf-access-jwt-assertion": f.access.nonOwner() } });
  assert.equal(nonOwner.status, 403);
  f.rows.push({ stage: "S2", id: "production-environment-overview", graphqlReads: graphql.length,
    jwksFetches: frontEnd.fixtureRequests.length });
});

// ---------------------------------------------------------------------------
// S3: forwarded rows and the route sweep

test("S3 forwarded: Worker-comparable refusals match, every forwarded pair is served or unported, verifier reads", {
  skip: SKIP, timeout: LONG,
}, async () => {
  const f = await fixture();
  const registry = f.m.registry.WORKER_ROUTE_POLICY;
  for (const row of forwardedRows({ registry })) await runRow(f, { ...row, stage: "S3" });
  for (const row of sweepRows({ registry, servedRouteIds: f.m.composition.POSTGRES_PORTED_WORKER_ROUTE_IDS,
    bearerRefusedRouteIds: PERFORMANCE_TELEMETRY_ROUTE_IDS })) {
    await runRow(f, { ...row, stage: "S3" });
  }
  // Decision 1 (2026-10-10): the restored performance intake without any
  // credential answers the unchanged Worker's 401, never a 5xx first.
  for (const row of performanceIntakeRows({ registry, routeIds: PERFORMANCE_TELEMETRY_ROUTE_IDS })) {
    await runRow(f, { ...row, stage: "S3" });
  }
  // The verifier reads health and readiness straight through the front end.
  // RD-3 health (the Worker body minus the two append-only keys) and RD-2
  // ready, Worker-exact: not_ready until a lifecycle pass ran (OD-CR-4).
  const health = await f.frontEnd.direct({ path: "/api/health", email: EDGE_E2E_VERIFIER });
  assert.equal(health.status, 200);
  assert.equal(health.headers["x-tibotattle-origin"], "1");
  assert.equal(JSON.parse(health.body.toString()).status, "ok");
  const ready = await f.frontEnd.direct({ path: "/api/ready", email: EDGE_E2E_VERIFIER });
  assert.equal(ready.status, 503);
  assert.equal(ready.headers["x-tibotattle-origin"], "1");
  const readyBody = JSON.parse(ready.body.toString());
  assert.deepEqual(f.m.readiness.validatePostgresReadinessBody(readyBody), []);
  assert.equal(readyBody.status, "not_ready");
  // Without a token Google's front end refuses before the origin, unmarked.
  const anonymous = await f.frontEnd.direct({ path: "/api/health" });
  assert.equal(anonymous.status, 401);
  assert.equal(anonymous.headers["x-tibotattle-origin"], undefined);
  const stranger = await f.frontEnd.direct({ path: "/api/health", email: EDGE_E2E_STRANGER });
  assert.equal(stranger.status, 403);
  assert.equal(stranger.headers["x-tibotattle-origin"], undefined);
  // The edge reaches /api/ready as the invoker: RD-2's not_ready 503, passed through.
  await runRow(f, { id: "ready-through-edge", stage: "S3", routeId: "ready", host: "apex", method: "GET",
    path: "/api/ready", headers: {}, comparators: ["transparency"], expect: { status: 503, served: true } });
});

// ---------------------------------------------------------------------------
// S5: shipped clients through the edge

const sha256Hex = (value) => createHash("sha256").update(value).digest("hex");
const CONTRIBUTIONS_PATH = "/api/v1/contributions";
const UPLOAD_AUTHORIZATIONS_PATH = "/api/v1/device/upload-authorizations";
const V1_CONSENT = Object.freeze({
  telemetrySchemaVersion: "telemetry-contribution-v1.0",
  fieldDictionaryVersion: "telemetry-v1.0-registry-2026-08-07.1",
  privacyContractVersion: "ongoing-privacy-safe-telemetry-v1.0",
});
const ACCOUNTLESS_V11_AUTHORIZATION = Object.freeze({
  schemaVersion: "accountless-upload-owner-v0.1",
  policyVersion: "accountless-opt-out-v1",
  authorizationBasis: "accountless-policy-v1",
  telemetrySchemaVersion: "telemetry-contribution-v1.1",
});
const ACCOUNTLESS_V12_AUTHORIZATION = Object.freeze({
  schemaVersion: "accountless-upload-owner-v1.2",
  policyVersion: "accountless-telemetry-v1.2-policy-v1",
  authorizationBasis: "accountless-policy-v1.2",
  telemetrySchemaVersion: "telemetry-contribution-v1.2",
});
const CAPABILITY_PATHS = new Set(["/api/v1/device/sync-capabilities", "/api/v1/device/sync-capabilities-v1.2"]);

/** The client's view of an edge answer: a plain global Response, as fetch returns it. */
function toClientResponse(answer) {
  const headers = new Headers();
  for (const [name, value] of answer.headers) headers.append(name, value);
  const nullBody = [101, 204, 205, 304].includes(answer.status);
  return new Response(nullBody ? null : answer.body, { status: answer.status, headers });
}

/**
 * A fetch for shipped client code: each call goes through the edge from one
 * client address, must forward exactly once, and passes the transparency and
 * S7 checks. With laboratoryOrigin, the client is configured for the
 * loopback laboratory origin (the only accountless destination it accepts
 * besides staging and production) and the harness maps that origin to the
 * edge's public origin on the way in, and the capability answers'
 * destinationOrigin back on the way out; nothing else is touched.
 */
function edgeClientFetch(f, { ip = nextIp(), log = [], laboratoryOrigin = null } = {}) {
  const state = { log, originRewrites: 0 };
  const fetchImpl = async (input, init = {}) => {
    let url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (laboratoryOrigin !== null) {
      assert.ok(url.startsWith(`${laboratoryOrigin}/`), "the laboratory client only calls its origin");
      url = `${EDGE_E2E_PUBLIC_ORIGIN}${url.slice(laboratoryOrigin.length)}`;
    }
    const headers = Object.fromEntries(new Headers(init.headers ?? {}));
    const method = init.method ?? "GET";
    const mark = f.frontEnd.mark();
    const answer = await f.edge.fetch(url, { method, headers, body: init.body, ip });
    const exchanges = f.frontEnd.since(mark);
    const path = new URL(url).pathname;
    assert.equal(exchanges.length, 1, `${method} ${path}: one forwarded exchange`);
    assert.deepEqual(transparencyMismatches(f, answer, exchanges[0]), [], `${method} ${path}: transparency`);
    assert.deepEqual(privacyViolations(f, exchanges[0], { ip }), [], `${method} ${path}: S7 privacy`);
    f.allExchanges.push({ exchange: exchanges[0], ip, row: `S5 ${method} ${path}` });
    log.push({ method, path, status: answer.status, body: typeof init.body === "string" ? init.body : undefined,
      framing: exchanges[0].framing });
    if (laboratoryOrigin !== null && CAPABILITY_PATHS.has(path) && answer.status === 200) {
      const value = JSON.parse(answer.text);
      assert.equal(value.destinationOrigin, EDGE_E2E_PUBLIC_ORIGIN, "the origin names the edge's public origin");
      value.destinationOrigin = laboratoryOrigin;
      state.originRewrites += 1;
      return new Response(JSON.stringify(value), { status: 200, headers: toClientResponse(answer).headers });
    }
    return toClientResponse(answer);
  };
  return Object.assign(fetchImpl, { state });
}

function deviceSecretHash(deviceId, secret) {
  return createHash("sha256").update(`app-usagemonitor/device/v1\0${deviceId}\0`).update(secret).digest();
}

/** A paired, active social participant and device (the intake spec's seed). */
async function socialOwner(f, { participantId, pairingConsent }) {
  const { base, t, m } = f;
  const nowEpoch = Date.now();
  const now = new Date(nowEpoch).toISOString();
  const expires = new Date(nowEpoch + 30 * DAY_MS).toISOString();
  await base.query(`INSERT INTO ${t("participants")} (id, owner_kind, state, consent_version, created_at)
    VALUES ($1, 'social', 'active', $2, $3)`, [participantId, m.constants.TELEMETRY_CONSENT_VERSION, now]);
  const session = await m.session.createSessionMaterial(participantId, nowEpoch);
  await base.query(`INSERT INTO ${t("web_sessions")} (
      id, participant_id, secret_hash, csrf_hash, scope, state, issued_at, expires_at, last_used_at
    ) VALUES ($1, $2, $3, $4, $5, 'active', $6, $7, $6)`,
  [session.id, participantId, session.secretHash, session.csrfHash, session.scope, session.issuedAt, session.expiresAt]);
  const deviceId = randomUUID();
  const pairingId = randomUUID();
  const secret = randomBytes(32);
  await base.query(`INSERT INTO ${t("device_pairings")} (
      id, participant_id, issued_by_session_id, secret_hash, consent_version,
      transport_consent_version, state, issued_at, expires_at, consumed_at, claimed_device_id
    ) VALUES ($1, $2, $3, $4, $5, $6, 'consumed', $7, $8, $7, $9)`,
  [pairingId, participantId, session.id, randomBytes(32), pairingConsent.consentVersion,
    pairingConsent.transportConsentVersion, now, expires, deviceId]);
  await base.query(`INSERT INTO ${t("device_credentials")} (
      id, participant_id, authority_kind, paired_via_pairing_id, secret_hash,
      state, issued_at, expires_at, last_used_at, social_verified_at
    ) VALUES ($1, $2, 'social', $3, $4, 'active', $5, $6, $5, $5)`,
  [deviceId, participantId, pairingId, deviceSecretHash(deviceId, secret), now, expires]);
  return {
    participantId, deviceId, secret, session,
    cookie: m.session.sessionCookie(session).split(";", 1)[0],
    deviceAuthorization: `Device um_device_${deviceId}.${secret.toString("base64url")}`,
  };
}

function browserHeaders(owner) {
  return {
    origin: EDGE_E2E_PUBLIC_ORIGIN,
    "sec-fetch-site": "same-origin",
    cookie: owner.cookie,
    "x-usage-monitor-csrf": owner.session.csrfToken,
  };
}

function post(fetchImpl, base, path, body, headers = {}) {
  return fetchImpl(new URL(path, base), {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

/** test/helpers/telemetry-v11.ts makeV11Day: one day's manifest and its 200-record chunks. */
function makeV11Day(day, recordsByStream, parserVersion) {
  const consent = telemetryV11RequiredConsent();
  const chunks = [];
  for (const stream of ["quota", "session", "usage"]) {
    const source = recordsByStream[stream] ?? [];
    for (let offset = 0; offset < source.length; offset += 200) {
      const records = source.slice(offset, offset + 200);
      chunks.push({
        schemaVersion: "telemetry-contribution-v1.1", manifestDigest: "0".repeat(64),
        chunkId: `${stream}:${day}:${offset / 200}`, chunkRevision: 1,
        chunkDigest: sha256Hex(canonicalTelemetryV11Json(records)), parserVersion, consent, records,
      });
    }
  }
  const manifest = {
    schemaVersion: "telemetry-day-manifest-v1.1", day, parserVersion, consent,
    chunks: chunks.map((chunk) => ({ chunkId: chunk.chunkId, chunkDigest: chunk.chunkDigest, recordCount: chunk.records.length })),
    excluded: { quota: 0, session: 0, usage: 0 }, manifestDigest: "0".repeat(64),
  };
  manifest.manifestDigest = sha256Hex(telemetryV11DayManifestDigestInput(manifest));
  for (const chunk of chunks) chunk.manifestDigest = manifest.manifestDigest;
  return { manifest, chunks };
}

async function q1Day(name) {
  const fixture = JSON.parse(await readFile(resolve(WORKER_ROOT, "postgres-test/fixtures", name), "utf8"));
  return {
    day: fixture.day,
    readDay: (day) => makeV11Day(day, day === fixture.day ? fixture.records : {}, fixture.parserVersion),
    recordCount: Object.values(fixture.records).reduce((sum, records) => sum + records.length, 0),
  };
}

function envelopeFactory(fetchImpl, base, create) {
  let key;
  return async (chunk) => {
    key ??= await (await fetchImpl(new URL("/api/v1/envelope-key", base), { headers: { accept: "application/json" } })).json();
    return create({ chunk, publicJwk: key.publicJwk, keyId: key.keyId, cryptoImpl: webcrypto });
  };
}

function v12UsageRecord(eventId, eventTime) {
  return {
    schemaVersion: "usage-event-v1.2", eventId, eventTime, sessionUuid: "0a49f9db-8b2d-4c3e-9a6f-2f4f1c7d9e0b",
    provider: "openai_codex", modelId: "gpt-5.6-sol", speedMode: "standard", apiServiceTier: "default",
    surface: "local_interactive_unclassified", billingSurface: "chatgpt_subscription", reasoningEffort: "high",
    agentScope: "root", outcome: "completed", totalInputContextTokens: 1000,
    components: { inputUncachedTokens: 100, inputCacheReadTokens: 900, inputCacheWriteTokens: 0,
      outputTextTokens: 50, outputReasoningTokens: 25, outputCombinedTokens: 75 },
    accountPlanAttribution: { accountBasis: "unavailable", accountTrackId: null, planBasis: "same_source_occurrence",
      planType: "pro", planEraId: null },
    boundaryFlags: null, tieOrder: null, cacheWriteTtl: null,
  };
}

/** cloud-run/host.check.mjs hostV12ClientDay: one deterministic local v1.2 day. */
function makeV12Day(day, count, parserVersion) {
  const consent = telemetryV12RequiredConsent();
  const records = Array.from({ length: count }, (_, index) => v12UsageRecord(
    `event:v2:${sha256Hex(`edge-e2e-v12:${parserVersion}:${day}:${index}`)}`,
    `${day}T12:${String(10 + index).padStart(2, "0")}:00.000Z`,
  ));
  const chunks = count === 0 ? [] : [{
    schemaVersion: "telemetry-contribution-v1.2", manifestDigest: "0".repeat(64), chunkId: `usage:${day}:0`,
    chunkRevision: 1, chunkDigest: sha256Hex(Buffer.from(canonicalTelemetryV12Json(records))), parserVersion,
    consent, records,
  }];
  const manifest = {
    schemaVersion: "telemetry-day-manifest-v1.2", day, parserVersion, consent,
    chunks: chunks.map((chunk) => ({ chunkId: chunk.chunkId, chunkDigest: chunk.chunkDigest, recordCount: chunk.records.length })),
    excluded: { quota: 0, session: 0, usage: 0 }, manifestDigest: "0".repeat(64),
  };
  manifest.manifestDigest = sha256Hex(Buffer.from(telemetryV12DayManifestDigestInput(manifest)));
  for (const chunk of chunks) chunk.manifestDigest = manifest.manifestDigest;
  return { manifest, chunks };
}

async function grantStates(f, participantId) {
  return (await f.base.query(`SELECT state, count(*)::int AS n FROM ${f.t("device_upload_authorizations")}
    WHERE participant_id = $1 GROUP BY state ORDER BY state`, [participantId])).rows;
}

async function v11Counts(f, participantId) {
  const { base, t } = f;
  return (await base.query(`SELECT
      (SELECT count(*)::int FROM ${t("telemetry_v11_chunks")} WHERE participant_id = $1) AS chunks,
      (SELECT count(*)::int FROM ${t("typed_v11_record_admissions")} admission
         JOIN ${t("telemetry_v11_chunks")} chunk ON chunk.id = admission.chunk_id WHERE chunk.participant_id = $1) AS records,
      (SELECT count(*)::int FROM ${t("telemetry_v11_domains")} WHERE participant_id = $1) AS domains,
      (SELECT revision::int FROM ${t("telemetry_v11_domain_heads")} WHERE participant_id = $1) AS head`,
  [participantId])).rows[0];
}

async function v12Counts(f, participantId) {
  const { base, t } = f;
  return (await base.query(`SELECT
      (SELECT count(*)::int FROM ${t("telemetry_v12_chunks")} WHERE participant_id = $1) AS chunks,
      (SELECT count(*)::int FROM ${t("telemetry_v12_domains")} WHERE participant_id = $1) AS domains,
      (SELECT revision::int FROM ${t("telemetry_v12_domain_heads")} WHERE participant_id = $1) AS head`,
  [participantId])).rows[0];
}

/** Re-post one retained envelope under a fresh authorization: the shipped re-upload. */
async function reupload(fetchImpl, base, deviceAuthorization, raw, telemetrySchemaVersion) {
  const authorization = await post(fetchImpl, base, UPLOAD_AUTHORIZATIONS_PATH, {
    envelopeDigest: sha256Hex(raw), contentLengthBytes: Buffer.byteLength(raw), contentType: "application/json",
    ...(telemetrySchemaVersion === undefined ? {} : { telemetrySchemaVersion }),
  }, { authorization: deviceAuthorization });
  assert.equal(authorization.status, 201);
  const { uploadAuthorization } = await authorization.json();
  return post(fetchImpl, base, CONTRIBUTIONS_PATH, raw, { authorization: `Upload ${uploadAuthorization}` });
}

async function accountlessEnroll(f, fetchImpl, base) {
  const deviceId = randomUUID();
  const secret = randomBytes(32);
  const deviceAuthorization = `Device um_device_${deviceId}.${secret.toString("base64url")}`;
  const enrolled = await post(fetchImpl, base, "/api/v1/accountless/enrollment", {
    schemaVersion: "accountless-enrollment-v0.1", deviceId,
    deviceSecretHash: deviceSecretHash(deviceId, secret).toString("hex"),
    policyVersion: "accountless-opt-out-v1", authorizationBasis: "accountless-policy-v1",
  });
  assert.equal(enrolled.status, 201, await enrolled.clone().text());
  const owned = await post(fetchImpl, base, "/api/v1/accountless/ownership", ACCOUNTLESS_V11_AUTHORIZATION,
    { authorization: deviceAuthorization });
  assert.equal(owned.status, 201, await owned.clone().text());
  const participantId = (await f.base.query(`SELECT participant_id FROM ${f.t("accountless_upload_owners")}
    WHERE enrollment_device_id = $1`, [deviceId])).rows[0].participant_id;
  return { deviceId, secret, deviceAuthorization, participantId };
}

test("S5 v1.1: a shipped social client and a shipped accountless client sync through the edge and replay", {
  skip: SKIP, timeout: LONG,
}, async () => {
  const f = await fixture();
  // Social: consent through the real route with the web session, then sync.
  const log = [];
  const fetchImpl = edgeClientFetch(f, { log });
  const owner = await socialOwner(f, {
    participantId: `synthetic-edge-e2e-v11-${randomBytes(4).toString("hex")}`,
    pairingConsent: { consentVersion: f.m.constants.TELEMETRY_CONSENT_VERSION,
      transportConsentVersion: "ongoing-privacy-safe-telemetry-v1.0" },
  });
  const q1 = await q1Day("telemetry-v11-live-q1-owner-a-2026-09-30.json");
  const sync = () => runTelemetryV11Sync({
    serverBaseUrl: EDGE_E2E_PUBLIC_ORIGIN, deviceAuthorization: owner.deviceAuthorization,
    consent: telemetryV11RequiredConsent(), days: [q1.day], readDay: q1.readDay,
    createEnvelope: envelopeFactory(fetchImpl, EDGE_E2E_PUBLIC_ORIGIN, createTelemetryV11Envelope), fetchImpl,
    maxDurationMs: 240_000,
  });
  const refused = await sync();
  assert.equal(refused.status, "failed");
  assert.equal(refused.failure.code, "consent_rejected");
  const consent = await post(fetchImpl, EDGE_E2E_PUBLIC_ORIGIN, "/api/v1/me/device-telemetry-consents",
    { deviceId: owner.deviceId, consent: telemetryV11RequiredConsent(), ongoingUpload: true }, browserHeaders(owner));
  assert.equal(consent.status, 201);
  assert.deepEqual(await consent.json(), { consent: telemetryV11RequiredConsent(), minimumWriteRank: 11 });
  const first = await sync();
  assert.equal(first.status, "complete", JSON.stringify(first.failure));
  assert.equal(first.recordsUploaded, q1.recordCount);
  assert.ok(first.chunksUploaded >= 3);
  const paths = new Set(log.map((entry) => `${entry.method} ${entry.path}`));
  for (const expected of ["GET /api/v1/device/sync-capabilities", "POST /api/v1/me/telemetry-v11/domain-predecessor",
    "POST /api/v1/device/telemetry/v1.1/day-manifests", `POST ${UPLOAD_AUTHORIZATIONS_PATH}`, `POST ${CONTRIBUTIONS_PATH}`,
    "POST /api/v1/me/telemetry-v11/domain-activate"]) {
    assert.ok(paths.has(expected), `${expected} went through the edge`);
  }
  assert.deepEqual(await v11Counts(f, owner.participantId),
    { chunks: first.chunksUploaded, records: q1.recordCount, domains: 1, head: 1 });
  const second = await sync();
  assert.equal(second.status, "complete", JSON.stringify(second.failure));
  assert.equal(second.chunksUploaded, 0);
  assert.equal(second.domainGenerationId, first.domainGenerationId);
  const uploaded = log.find((entry) => entry.path === CONTRIBUTIONS_PATH && entry.status === 202);
  const replay = await reupload(fetchImpl, EDGE_E2E_PUBLIC_ORIGIN, owner.deviceAuthorization, uploaded.body,
    "telemetry-contribution-v1.1");
  assert.equal(replay.status, 202);
  assert.equal(replay.headers.get("idempotency-replayed"), "true");
  assert.deepEqual(await v11Counts(f, owner.participantId),
    { chunks: first.chunksUploaded, records: q1.recordCount, domains: 1, head: 1 });
  assert.deepEqual(await grantStates(f, owner.participantId), [{ state: "consumed", n: first.chunksUploaded + 1 }]);
  // Uploads carry a fixed-length body through the edge, as the shipped client sends it.
  assert.ok(log.filter((entry) => entry.path === CONTRIBUTIONS_PATH)
    .every((entry) => entry.framing.contentLength !== null && !entry.framing.chunked));

  // Accountless: enrollment and ownership through the edge, then the v1.1 grant chain.
  const accountlessLog = [];
  const direct = edgeClientFetch(f, { log: accountlessLog });
  const device = await accountlessEnroll(f, direct, EDGE_E2E_PUBLIC_ORIGIN);
  const laboratory = edgeClientFetch(f, { log: accountlessLog, laboratoryOrigin: LABORATORY_ORIGIN });
  const q1b = await q1Day("telemetry-v11-live-q1-owner-b-2026-09-30.json");
  const syncAccountless = () => runTelemetryV11Sync({
    serverBaseUrl: LABORATORY_ORIGIN, deviceAuthorization: device.deviceAuthorization,
    authorization: ACCOUNTLESS_V11_AUTHORIZATION, laboratory: true, days: [q1b.day], readDay: q1b.readDay,
    createEnvelope: envelopeFactory(laboratory, LABORATORY_ORIGIN, createTelemetryV11Envelope), fetchImpl: laboratory,
    maxDurationMs: 240_000,
  });
  const accountlessFirst = await syncAccountless();
  assert.equal(accountlessFirst.status, "complete", JSON.stringify(accountlessFirst.failure));
  assert.equal(accountlessFirst.recordsUploaded, q1b.recordCount);
  const accountlessSecond = await syncAccountless();
  assert.equal(accountlessSecond.status, "complete");
  assert.equal(accountlessSecond.chunksUploaded, 0);
  assert.equal(accountlessSecond.domainGenerationId, accountlessFirst.domainGenerationId);
  assert.ok(laboratory.state.originRewrites >= 2, "only the capability answers' destinationOrigin was mapped");
  assert.deepEqual(await v11Counts(f, device.participantId),
    { chunks: accountlessFirst.chunksUploaded, records: q1b.recordCount, domains: 1, head: 1 });
});

test("S5 performance: an accountless device enrolled through the edge is refused 403 while the runtime is staged", {
  skip: SKIP, timeout: LONG,
}, async () => {
  const f = await fixture();
  const log = [];
  const fetchImpl = edgeClientFetch(f, { log });
  const device = await accountlessEnroll(f, fetchImpl, EDGE_E2E_PUBLIC_ORIGIN);
  // Decision 1 (2026-10-10), before the owner's activation (decision 2): the
  // grant and the capability read pass every earlier step for a real
  // accountless device and answer 403 TELEMETRY_TRANSPORT_BLOCKED through the
  // edge, marked and no-store, never a storage or runtime 5xx.
  const grant = await post(fetchImpl, EDGE_E2E_PUBLIC_ORIGIN, "/api/v1/accountless/telemetry-performance-authorization", {
    schemaVersion: "accountless-performance-owner-v1",
    policyVersion: "accountless-telemetry-performance-policy-v1",
    authorizationBasis: "accountless-performance-policy-v1",
  }, { authorization: device.deviceAuthorization });
  const capabilities = await fetchImpl(new URL("/api/v1/device/telemetry/performance/capabilities",
    EDGE_E2E_PUBLIC_ORIGIN), { headers: { authorization: device.deviceAuthorization } });
  for (const [label, answer] of [["grant", grant], ["capabilities", capabilities]]) {
    assert.equal(answer.status, 403, `${label}: ${await answer.clone().text()}`);
    assert.equal((await answer.json()).error.code, "TELEMETRY_TRANSPORT_BLOCKED", label);
    assert.equal(answer.headers.get("cache-control"), "no-store", label);
    assert.equal(answer.headers.get("retry-after"), null, label);
  }
  for (const path of ["/api/v1/accountless/telemetry-performance-authorization",
    "/api/v1/device/telemetry/performance/capabilities"]) {
    assert.ok(log.some((entry) => entry.path === path && entry.status === 403), `${path} went through the edge`);
  }
  assert.deepEqual((await f.base.query(`SELECT state FROM ${f.t("telemetry_performance_runtime")}`)).rows,
    [{ state: "staged" }]);
  assert.equal((await f.base.query(`SELECT count(*)::int AS n
      FROM ${f.t("accountless_telemetry_performance_authorizations")} WHERE participant_id = $1`,
  [device.participantId])).rows[0].n, 0);
  f.rows.push({ stage: "S5", id: "performance-staged", answers: 2 });
});

test("S5 v1.2: a shipped social client and a shipped accountless client sync through the edge and re-run idempotently", {
  skip: SKIP, timeout: LONG,
}, async () => {
  const f = await fixture();
  const parser = "synthetic-edge-e2e-v12";
  const day = (offset) => new Date(Date.now() + offset * DAY_MS).toISOString().slice(0, 10);
  const records = new Map([[day(-2), 2], [day(-1), 0], [day(0), 3]]);
  const days = [...records.keys()].sort();
  const readDay = (value) => makeV12Day(value, records.get(value) ?? 0, parser);

  // Social: the v1.2 consent through the real route, then sync.
  const log = [];
  const fetchImpl = edgeClientFetch(f, { log });
  const owner = await socialOwner(f, {
    participantId: `synthetic-edge-e2e-v12-${randomBytes(4).toString("hex")}`,
    pairingConsent: { consentVersion: "ongoing-privacy-safe-telemetry-v0.1",
      transportConsentVersion: "ongoing-privacy-safe-telemetry-v1.2" },
  });
  const consent = await post(fetchImpl, EDGE_E2E_PUBLIC_ORIGIN, "/api/v1/me/device-telemetry-v12-consents",
    { deviceId: owner.deviceId, consent: telemetryV12RequiredConsent(), ongoingUpload: true }, browserHeaders(owner));
  assert.equal(consent.status, 201, await consent.clone().text());
  const sync = () => runTelemetryV12Sync({
    serverBaseUrl: EDGE_E2E_PUBLIC_ORIGIN, deviceAuthorization: owner.deviceAuthorization,
    consent: telemetryV12RequiredConsent(), days, readDay,
    createEnvelope: envelopeFactory(fetchImpl, EDGE_E2E_PUBLIC_ORIGIN, createTelemetryV12Envelope), fetchImpl,
    maxDurationMs: 240_000,
  });
  const first = await sync();
  assert.equal(first.status, "complete", JSON.stringify(first.failure));
  assert.equal(first.chunksUploaded, 2);
  assert.equal(first.recordsUploaded, 5);
  const paths = new Set(log.map((entry) => `${entry.method} ${entry.path}`));
  for (const expected of ["GET /api/v1/device/sync-capabilities-v1.2", "POST /api/v1/me/telemetry-v12/domain-predecessor",
    "POST /api/v1/device/telemetry/v1.2/day-manifests", `POST ${UPLOAD_AUTHORIZATIONS_PATH}`, `POST ${CONTRIBUTIONS_PATH}`,
    "POST /api/v1/me/telemetry-v12/domain-activate"]) {
    assert.ok(paths.has(expected), `${expected} went through the edge`);
  }
  const counts = await v12Counts(f, owner.participantId);
  assert.deepEqual(counts, { chunks: 2, domains: 1, head: 1 });
  const second = await sync();
  assert.equal(second.status, "complete", JSON.stringify(second.failure));
  assert.equal(second.chunksUploaded, 0);
  assert.equal(second.domainGenerationId, first.domainGenerationId);
  assert.deepEqual(await v12Counts(f, owner.participantId), counts);

  // Accountless: enrollment, ownership and the v1.2 authorization through the edge.
  const accountlessLog = [];
  const direct = edgeClientFetch(f, { log: accountlessLog });
  const device = await accountlessEnroll(f, direct, EDGE_E2E_PUBLIC_ORIGIN);
  const granted = await post(direct, EDGE_E2E_PUBLIC_ORIGIN, "/api/v1/accountless/telemetry-v1.2-authorization",
    ACCOUNTLESS_V12_AUTHORIZATION, { authorization: device.deviceAuthorization });
  assert.equal(granted.status, 201, await granted.clone().text());
  assert.deepEqual(await granted.json(), ACCOUNTLESS_V12_AUTHORIZATION);
  const laboratory = edgeClientFetch(f, { log: accountlessLog, laboratoryOrigin: LABORATORY_ORIGIN });
  const syncAccountless = () => runTelemetryV12Sync({
    serverBaseUrl: LABORATORY_ORIGIN, deviceAuthorization: device.deviceAuthorization,
    authorization: ACCOUNTLESS_V12_AUTHORIZATION, laboratory: true, days, readDay,
    createEnvelope: envelopeFactory(laboratory, LABORATORY_ORIGIN, createTelemetryV12Envelope), fetchImpl: laboratory,
    maxDurationMs: 240_000,
  });
  const accountlessFirst = await syncAccountless();
  assert.equal(accountlessFirst.status, "complete", JSON.stringify(accountlessFirst.failure));
  assert.equal(accountlessFirst.chunksUploaded, 2);
  const accountlessCounts = await v12Counts(f, device.participantId);
  assert.deepEqual(accountlessCounts, { chunks: 2, domains: 1, head: 1 });
  const accountlessSecond = await syncAccountless();
  assert.equal(accountlessSecond.status, "complete", JSON.stringify(accountlessSecond.failure));
  assert.equal(accountlessSecond.chunksUploaded, 0);
  assert.deepEqual(await v12Counts(f, device.participantId), accountlessCounts);
  assert.ok(laboratory.state.originRewrites >= 2);
});

// A real accountless v1.1 head followed by a differently keyed v1.2 occurrence.
async function scopedAccountlessScenario(f, nextDay = new Date().toISOString().slice(0, 10)) {
  const log = [];
  const direct = edgeClientFetch(f, { log });
  const device = await accountlessEnroll(f, direct, EDGE_E2E_PUBLIC_ORIGIN);
  const granted = await post(direct, EDGE_E2E_PUBLIC_ORIGIN, "/api/v1/accountless/telemetry-v1.2-authorization",
    ACCOUNTLESS_V12_AUTHORIZATION, { authorization: device.deviceAuthorization });
  assert.equal(granted.status, 201);
  const laboratory = edgeClientFetch(f, { log, laboratoryOrigin: LABORATORY_ORIGIN });
  const source = JSON.parse(await readFile(resolve(WORKER_ROOT,
    "postgres-test/fixtures/telemetry-v11-live-q1-owner-b-2026-09-30.json"), "utf8"));
  const oldDay = new Date(Date.parse(nextDay + "T00:00:00.000Z") - DAY_MS).toISOString().slice(0, 10);
  const oldRecord = { ...source.records.usage[0], eventTime: `${oldDay}T06:29:24.000Z` };
  const baseline = await runTelemetryV11Sync({
    serverBaseUrl: LABORATORY_ORIGIN, deviceAuthorization: device.deviceAuthorization,
    authorization: ACCOUNTLESS_V11_AUTHORIZATION, laboratory: true, days: [oldDay],
    readDay: (day) => makeV11Day(day, { usage: day === oldDay ? [oldRecord] : [] }, "synthetic-scoped-v11"),
    createEnvelope: envelopeFactory(laboratory, LABORATORY_ORIGIN, createTelemetryV11Envelope),
    fetchImpl: laboratory, maxDurationMs: 240_000,
  });
  assert.equal(baseline.status, "complete", JSON.stringify(baseline.failure));

  function preparedDay(day) {
    const records = day === oldDay
      ? [{ ...oldRecord, schemaVersion: "usage-event-v1.2", boundaryFlags: 1, tieOrder: null, cacheWriteTtl: null,
        eventId: `event:v2:${sha256Hex("synthetic-disputed-occurrence")}` }]
      : day === nextDay ? [v12UsageRecord(`event:v2:${sha256Hex("synthetic-clean-occurrence")}`, `${day}T12:10:00.000Z`)] : [];
    const consent = telemetryV12RequiredConsent();
    const parserVersion = "synthetic-scoped-v12";
    const chunk = { schemaVersion: "telemetry-contribution-v1.2", manifestDigest: "0".repeat(64),
      chunkId: `usage:${day}:0`, chunkRevision: 1, parserVersion, consent, records,
      chunkDigest: sha256Hex(canonicalTelemetryV12Json(records)) };
    const manifest = { schemaVersion: "telemetry-day-manifest-v1.2", day, parserVersion, consent,
      chunks: records.length ? [{ chunkId: chunk.chunkId, chunkDigest: chunk.chunkDigest, recordCount: records.length }] : [],
      excluded: { quota: 0, session: 0, usage: 0 }, manifestDigest: "0".repeat(64) };
    manifest.manifestDigest = sha256Hex(telemetryV12DayManifestDigestInput(manifest));
    chunk.manifestDigest = manifest.manifestDigest;
    return { manifest, chunks: records.length ? [chunk] : [] };
  }
  return { device, laboratory, oldDay, nextDay, preparedDay };
}

// All calls pass through the edge, origin and PostgreSQL. The client receives
// only the exact scoped receipt and never credits the disputed day.
test("S5 v1.2: accountless sync holds a re-key and activates only the clean suffix", {
  skip: SKIP, timeout: LONG,
}, async () => {
  const f = await fixture();
  const { device, laboratory, oldDay, nextDay, preparedDay } = await scopedAccountlessScenario(f);
  const wire = [];
  const fetchImpl = async (url, init) => {
    const response = await laboratory(url, init);
    const path = new URL(url).pathname;
    if (path.endsWith("/domain-predecessor") || path.endsWith("/domain-activate")) {
      wire.push({ path, status: response.status,
        plan: response.headers.get("x-tibotattle-sync-plan"),
        hold: response.headers.get("x-tibotattle-sync-hold"),
        body: typeof init?.body === "string" ? JSON.parse(init.body) : null });
    }
    return response;
  };
  const sync = () => runTelemetryV12Sync({
    serverBaseUrl: LABORATORY_ORIGIN, deviceAuthorization: device.deviceAuthorization,
    authorization: ACCOUNTLESS_V12_AUTHORIZATION, laboratory: true, days: [oldDay, nextDay],
    readDay: preparedDay, createEnvelope: envelopeFactory(laboratory, LABORATORY_ORIGIN, createTelemetryV12Envelope),
    fetchImpl, maxDurationMs: 240_000,
  });
  const journal = async () => (await f.base.query(`SELECT count(*)::int AS n FROM ${f.t("storage_ingestion_changes")} change
    JOIN ${f.t("storage_v11_owner_links")} link ON link.owner_digest=change.owner_digest
    WHERE link.participant_id=$1 AND change.kind='owner-active'`, [device.participantId])).rows[0].n;
  const headDays = async (version) => (await f.base.query(`SELECT to_char(day.observed_day,'YYYY-MM-DD') AS day,
      day.manifest_id, manifest.manifest_digest
    FROM ${f.t(`telemetry_${version}_domain_heads`)} head
    JOIN ${f.t(`telemetry_${version}_domain_days`)} day ON day.generation_id=head.generation_id
    JOIN ${f.t(`telemetry_${version}_day_manifests`)} manifest ON manifest.id=day.manifest_id
    WHERE head.participant_id=$1 ORDER BY day.observed_day`, [device.participantId])).rows;
  const retainedLegacy = await headDays("v11");
  assert.ok(retainedLegacy.some(entry => entry.day === oldDay));
  const priorJournal = await journal();
  const first = await sync();
  assert.equal(first.status, "partial", JSON.stringify(first.failure));
  assert.equal(first.failure.code, "history_conflict");
  assert.equal(first.domainGenerationId, null);
  assert.ok(wire.some(entry => entry.path.endsWith("/domain-predecessor") && entry.plan === "v1"));
  assert.ok(wire.some(entry => entry.path.endsWith("/domain-activate") && entry.status === 409 && entry.hold === "rekey"));
  assert.equal(await journal(), priorJournal);
  assert.equal((await v12Counts(f, device.participantId)).domains, 0);

  const invalid = await post(laboratory, LABORATORY_ORIGIN, "/api/v1/me/telemetry-v12/domain-predecessor",
    { schemaVersion: "telemetry-sync-plan-request-v1.2", extra: true }, { authorization: device.deviceAuthorization });
  assert.equal(invalid.status, 400);

  const second = await sync();
  assert.equal(second.status, "partial", JSON.stringify(second.failure));
  assert.equal(second.failure.code, "history_conflict");
  assert.equal(second.daysSynced, 1);
  assert.equal(second.daysPending, 1);
  assert.equal(second.acknowledgedThroughDay, null);
  assert.ok(second.domainGenerationId);
  assert.equal(await journal(), priorJournal + 1);
  const activated = wire.filter(entry => entry.path.endsWith("/domain-activate") && entry.status === 201).at(-1);
  assert.equal(activated.body.fromDay, nextDay);
  assert.equal(activated.body.throughDay, nextDay);
  assert.deepEqual(activated.body.days.map(day => day.day), [nextDay]);
  assert.deepEqual((await headDays("v12")).map(entry => entry.day), [nextDay]);
  assert.deepEqual(await headDays("v11"), retainedLegacy, "the original legacy head remains intact");
  const counts = await v12Counts(f, device.participantId);
  const replay = await sync();
  assert.equal(replay.status, "partial", JSON.stringify(replay.failure));
  assert.equal(replay.domainGenerationId, second.domainGenerationId);
  assert.deepEqual(await v12Counts(f, device.participantId), counts);
  assert.equal(await journal(), priorJournal + 1);

  await f.base.query(`UPDATE ${f.t("accountless_v12_device_authorizations")}
    SET state='revoked', revoked_at=now(), revocation_reason='user_opt_out' WHERE enrollment_device_id=$1`,
  [device.deviceId]);
  const revoked = await post(laboratory, LABORATORY_ORIGIN, "/api/v1/me/telemetry-v12/domain-predecessor", {},
    { authorization: device.deviceAuthorization });
  assert.ok([401, 403].includes(revoked.status));
  assert.equal(await journal(), priorJournal + 1);
});

test("S5 v1.2: a disconnected activation still records the re-key hold and recovers a lost scoped commit", {
  skip: SKIP, timeout: LONG,
}, async () => {
  const f = await fixture();
  const { device, laboratory, oldDay, nextDay, preparedDay } = await scopedAccountlessScenario(f);
  const sync = (fetchImpl) => runTelemetryV12Sync({
    serverBaseUrl: LABORATORY_ORIGIN, deviceAuthorization: device.deviceAuthorization,
    authorization: ACCOUNTLESS_V12_AUTHORIZATION, laboratory: true, days: [oldDay, nextDay],
    readDay: preparedDay, createEnvelope: envelopeFactory(laboratory, LABORATORY_ORIGIN, createTelemetryV12Envelope),
    fetchImpl, maxDurationMs: 240_000,
  });
  async function waitFor(check, description) {
    const deadline = Date.now() + 3_000;
    do {
      if (await check()) return;
      await new Promise(resolve => setTimeout(resolve, 25));
    } while (Date.now() < deadline);
    assert.fail(`timed out waiting for ${description}`);
  }
  let disconnected = false;
  let publishing = false;
  let refusedDigest;
  let interruptionError;
  const interrupt = async (url, init) => {
    if (!new URL(url).pathname.endsWith("/domain-activate")) return laboratory(url, init);
    assert.equal(disconnected, false);
    if (!publishing) refusedDigest = JSON.parse(init.body).manifestDigest;
    const lock = await f.base.connect();
    const controller = new AbortController();
    let pending;
    try {
      await lock.query("BEGIN");
      if (publishing) {
        // In this isolated schema, let all reads and classification finish
        // but hold the first head INSERT until the connection has gone away.
        await lock.query(`LOCK TABLE ${f.t("telemetry_v12_domain_heads")} IN SHARE MODE`);
      } else {
        // Pause classification preparation after validation of the first
        // proposal, which must be refused even if the response is lost.
        const locked = await lock.query(`SELECT 1 FROM ${f.t("telemetry_v11_domain_heads")}
          WHERE participant_id=$1 FOR UPDATE`, [device.participantId]);
        assert.equal(locked.rowCount, 1);
      }
      const headers = new Headers(init.headers);
      const token = f.frontEnd.mintToken(EDGE_E2E_INVOKER).split(".").slice(0, 2).join(".");
      headers.set("x-serverless-authorization", `Bearer ${token}.SIGNATURE_REMOVED_BY_GOOGLE`);
      headers.set("x-tibotattle-edge-host", "apex");
      headers.set("x-tibotattle-edge-request-id", randomUUID());
      headers.set("x-tibotattle-edge-admission", "v1;device_sync;allowed");
      pending = fetch(`${f.origin.hostOrigin}${new URL(url).pathname}`, {
        method: "POST", headers, body: init.body, signal: controller.signal,
      }).then(response => ({ response }), error => ({ error }));
      await waitFor(async () => (await f.base.query(`SELECT 1 FROM pg_stat_activity
        WHERE application_name='edge-e2e-origin-primary' AND wait_event_type='Lock'
          AND query LIKE $1 AND query LIKE $2`, publishing
        ? [`%${f.schema}%telemetry_v12_domain_heads%`, "%INSERT INTO%"]
        : [`%${f.schema}%telemetry_v11_domain_heads%`, "%FOR UPDATE%"])).rowCount === 1,
      publishing ? "the clean head insert" : "the origin classification proof to wait on its owner head");
      controller.abort();
      const result = await pending;
      assert.equal(result.error?.name, "AbortError", "the HTTP response was lost");
      disconnected = true;
    } catch (error) {
      interruptionError = error;
      throw error;
    } finally {
      controller.abort();
      await lock.query("ROLLBACK").catch(() => {});
      lock.release();
    }
    throw new Error("synthetic client disconnect");
  };
  const first = await sync(interrupt);
  assert.equal(disconnected, true, interruptionError?.stack);
  assert.equal(first.failure.code, "service_unavailable");
  await waitFor(async () => (await f.base.query(`SELECT 1 FROM ${f.t("telemetry_v12_activation_holds")}
    WHERE participant_id=$1 AND device_id=$2 AND held_through_day=$3::date AND refused_manifest_digest=$4`,
  [device.participantId, device.deviceId, oldDay, refusedDigest])).rowCount === 1, "the durable re-key hold");
  assert.equal((await v12Counts(f, device.participantId)).domains, 0);
  publishing = true;
  disconnected = false;
  const lostReceipt = await sync(interrupt);
  assert.equal(disconnected, true, interruptionError?.stack);
  assert.equal(lostReceipt.failure.code, "service_unavailable");
  assert.equal(lostReceipt.domainGenerationId, null);
  assert.equal(lostReceipt.daysSynced, 0);
  assert.equal(lostReceipt.acknowledgedThroughDay, null);
  await waitFor(async () => (await v12Counts(f, device.participantId)).domains === 1, "the committed clean suffix");
  const committed = await v12Counts(f, device.participantId);
  const recovered = await sync(laboratory);
  assert.equal(recovered.status, "partial", JSON.stringify(recovered.failure));
  assert.equal(recovered.daysSynced, 1);
  assert.equal(recovered.daysPending, 1);
  assert.equal(recovered.acknowledgedThroughDay, null);
  assert.equal(recovered.activationAccepted, false);
  assert.ok(recovered.domainGenerationId);
  const counts = await v12Counts(f, device.participantId);
  assert.deepEqual(counts, committed);
  const replay = await sync(laboratory);
  assert.equal(replay.domainGenerationId, recovered.domainGenerationId);
  assert.deepEqual(await v12Counts(f, device.participantId), counts);
});

/** root test/contribution-v1-sync-engine.test.js writeEvents: a real local unified index. */
async function writeUnifiedIndex(file, events) {
  const database = openLocalUnifiedIndex(file, { readOnly: false, create: true });
  const writer = createUnifiedIndexWriter(database, { contractVersion: "telemetry-contribution-v0.1" });
  const accountScopeId = writer.internAccountScope({
    status: "unavailable", reason: "missing_account", planType: null, scopeLocal: null,
  });
  for (const event of events) {
    writer.writeUsageEvent({
      eventKey: event.eventKey, observedAtMs: event.observedAtMs, sessionLocal: Buffer.alloc(32, 0x0c),
      accountScopeId, modelId: writer.internModel("gpt-5.6-sol", "recognized"),
      tierId: writer.internTier({
        apiServiceTier: "unknown", billingSurface: "chatgpt_subscription", codexSpeedMode: "standard",
        tierSource: "rollout_thread_settings", providerTierRaw: "default",
      }),
      surfaceId: writer.internSurface({
        agentScope: "root", surface: "extension_or_ide", threadSource: "rollout", lineageDisposition: "standalone",
      }),
      quotaObservationId: null, reasoningEffort: reasoningEffortOrdinal("medium"), outcome: outcomeOrdinal("unknown"),
      tokensInUncached: event.tokens, tokensInCacheRead: null, tokensInCacheWrite: null,
      tokensInCacheWrite5m: null, tokensInCacheWrite1h: null, tokensOutText: 1, tokensOutReasoning: null,
      tokensOutCombined: null, totalInputContext: null,
    });
  }
  await writer.close({ integrityCheck: true, fsyncPath: null });
}

/** The intake spec's synthetic v0.1 contribution: one usage event, one quota snapshot. */
function v01Contribution() {
  const toolClassCounts = {
    webSearch: 1, fileSearch: 0, codeInterpreter: 0, hostedShell: 0, computerUse: 0, mcp: 0,
    applyPatch: 1, localShell: 2, subagent: 0, toolGateway: 1, other: 0, unknown: 0,
  };
  return {
    schemaVersion: "telemetry-contribution-v0.1", synthetic: false, createdAt: "2026-07-25T13:00:00.000Z",
    coveredAt: { startAt: "2026-07-25T12:00:00.000Z", endAt: "2026-07-25T12:30:00.000Z" },
    clientPlatform: "macos", providerPolicyEpoch: "openai_agentic_pool_2026_07_09",
    usageEvents: [{
      schemaVersion: "usage-event-v0.1", eventTime: "2026-07-25T12:05:00.000Z", provider: "openai_codex",
      modelId: "gpt-5.6-sol", modelRecognition: "recognized", modelFingerprint: null,
      billingSurface: "chatgpt_subscription", speedMode: "fast", apiServiceTier: "priority", reasoningEffort: "xhigh",
      components: {
        inputUncachedTokens: 100, inputCacheReadTokens: 900, inputCacheWriteTokens: 0, inputCacheWrite5mTokens: null,
        inputCacheWrite1hTokens: null, outputTextTokens: 50, outputReasoningTokens: 25, outputCombinedTokens: null,
      },
      totalInputContextTokens: 1000, surface: "local_interactive_unclassified", agentScope: "root",
      lineageDisposition: "standalone", toolClassCounts, outcome: "completed", eventId: `event:v2:${"e".repeat(64)}`,
      accounting: { estimatedApiCostUsd: "1.000000", pricingCoveragePercent: 100, unknownBillableUnits: 0,
        priceBasis: "current_api_prices" },
    }],
    quotaSnapshots: [{
      schemaVersion: "quota-snapshot-v0.1", observedTime: "2026-07-25T12:10:00.000Z",
      receivedTime: "2026-07-25T12:10:01.000Z", provider: "openai_codex", planType: "pro", planVariant: "pro-20x",
      limitId: "codex", slot: "seven_day", usedPercent: 31, displayPrecision: 0, windowDurationMinutes: 10080,
      resetsAt: "2026-07-31T12:00:00.000Z", snapshotSource: "rollout", providerSurface: "account_shared_unallocated",
      snapshotId: `snapshot:v2:${"e".repeat(64)}`,
    }],
    activityMarkers: [],
    accounting: { estimatedApiCostUsd: "1.000000", pricedEventCoveragePercent: 100, unknownModelEventCount: 0,
      unknownBillableUnits: 0, priceBasis: "current_api_prices" },
  };
}

test("S5 v1.0 and v0.1: the shipped backfill engine runs through the edge; the retired v0.1 uploader is the definite 403", {
  skip: SKIP, timeout: LONG,
}, async () => {
  const f = await fixture();
  const { base, t } = f;
  const log = [];
  const fetchImpl = edgeClientFetch(f, { log });
  const owner = await socialOwner(f, {
    participantId: `synthetic-edge-e2e-v1-${randomBytes(4).toString("hex")}`,
    pairingConsent: { consentVersion: V1_CONSENT.privacyContractVersion,
      transportConsentVersion: V1_CONSENT.privacyContractVersion },
  });
  await base.query(`INSERT INTO ${t("telemetry_v1_device_consents")} (participant_id, device_id,
      telemetry_schema_version, field_dictionary_version, privacy_contract_version, consented_at)
    VALUES ($1, $2, $3, $4, $5, $6)`, [owner.participantId, owner.deviceId, V1_CONSENT.telemetrySchemaVersion,
    V1_CONSENT.fieldDictionaryVersion, V1_CONSENT.privacyContractVersion, new Date().toISOString()]);
  const directory = await mkdtemp(join(tmpdir(), "edge-e2e-v1-index-"));
  try {
    const indexFile = join(directory, "index.sqlite");
    const backfillDays = 12;
    const firstDay = Date.parse("2026-09-18T00:00:00.000Z");
    await writeUnifiedIndex(indexFile, Array.from({ length: backfillDays }, (_, index) => {
      const eventKey = Buffer.alloc(32, 0);
      eventKey.writeUInt32BE(index + 1, 28);
      return { eventKey, observedAtMs: firstDay + index * DAY_MS + 1_000, tokens: 10 + index };
    }));
    const engine = () => runIncrementalContributionSyncOnce({
      indexFile, origin: EDGE_E2E_PUBLIC_ORIGIN, backend: {}, fetchImpl,
      withDeviceSecret: async ({ expectedOrigin, operation }) =>
        operation(owner.secret, { origin: expectedOrigin, deviceId: owner.deviceId }),
    });
    const first = await engine();
    assert.equal(first.status, "complete", JSON.stringify(first.failure));
    assert.equal(first.chunksUploaded, backfillDays);
    assert.equal(first.acknowledgedThroughDay, "2026-09-29");
    const uploads = log.filter((entry) => entry.path === CONTRIBUTIONS_PATH);
    assert.equal(uploads.length, backfillDays);
    assert.ok(uploads.every((entry) => entry.status === 202
      && JSON.parse(entry.body).schemaVersion === "telemetry-envelope-v1.0"));
    const authorizations = log.filter((entry) => entry.path === UPLOAD_AUTHORIZATIONS_PATH);
    assert.ok(authorizations.every((entry) => entry.status === 201
      && Object.keys(JSON.parse(entry.body)).sort().join() === "contentLengthBytes,contentType,envelopeDigest"));
    const rows = async () => (await base.query(`SELECT
        (SELECT count(*)::int FROM ${t("telemetry_v1_chunks")} WHERE participant_id = $1) AS chunks,
        (SELECT count(*)::int FROM ${t("typed_v1_record_admissions")} admission
           JOIN ${t("telemetry_v1_chunks")} chunk ON chunk.id = admission.chunk_id WHERE chunk.participant_id = $1) AS records`,
    [owner.participantId])).rows[0];
    assert.deepEqual(await rows(), { chunks: backfillDays, records: backfillDays });
    const second = await engine();
    assert.equal(second.status, "complete", JSON.stringify(second.failure));
    assert.equal(second.chunksUploaded, 0);
    const replay = await reupload(fetchImpl, EDGE_E2E_PUBLIC_ORIGIN, owner.deviceAuthorization, uploads[0].body);
    assert.equal(replay.status, 202);
    assert.equal(replay.headers.get("idempotency-replayed"), "true");
    assert.deepEqual(await rows(), { chunks: backfillDays, records: backfillDays });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }

  // v0.1: owner round 12 retires v0.x uploads. The prepared contribution is
  // authorized under the default v1.0 format, claimed, then refused at the
  // transport write-authority step with d43c8f92's definite 403
  // TELEMETRY_TRANSPORT_BLOCKED (round 19) through the edge, and nothing is
  // admitted.
  const v01Log = [];
  const v01Fetch = edgeClientFetch(f, { log: v01Log });
  const v01Owner = await socialOwner(f, {
    participantId: `synthetic-edge-e2e-v01-${randomBytes(4).toString("hex")}`,
    pairingConsent: { consentVersion: V1_CONSENT.privacyContractVersion,
      transportConsentVersion: V1_CONSENT.privacyContractVersion },
  });
  const syncPrepared = () => syncPreparedContributionEntryOnce({
    directory: "synthetic-prepared-set", entry: { basename: "synthetic-v01.json" }, origin: EDGE_E2E_PUBLIC_ORIGIN,
    backend: {}, fetchImpl: v01Fetch, cryptoImpl: webcrypto, loadContribution: async () => v01Contribution(),
    withDeviceSecret: async ({ expectedOrigin, operation }) =>
      operation(v01Owner.secret, { origin: expectedOrigin, deviceId: v01Owner.deviceId }),
  });
  await assert.rejects(syncPrepared());
  const upload = v01Log.find((entry) => entry.path === CONTRIBUTIONS_PATH);
  assert.equal(upload.status, 403);
  const v01Rows = async () => (await base.query(`SELECT
      (SELECT count(*)::int FROM ${t("telemetry_contributions")} WHERE participant_id = $1) AS contributions,
      (SELECT count(*)::int FROM ${t("telemetry_records")} WHERE participant_id = $1) AS records`,
  [v01Owner.participantId])).rows[0];
  assert.deepEqual(await v01Rows(), { contributions: 0, records: 0 });
  const v01Retry = await reupload(v01Fetch, EDGE_E2E_PUBLIC_ORIGIN, v01Owner.deviceAuthorization, upload.body);
  assert.equal(v01Retry.status, 403);
  assert.equal(v01Retry.headers.get("retry-after"), null);
  assert.equal((await v01Retry.json()).error.code, "TELEMETRY_TRANSPORT_BLOCKED");
  assert.deepEqual(await v01Rows(), { contributions: 0, records: 0 });
});

test("S5 personal routes: session, pairing create and claim, devices, revoke, disconnect and logout through the edge", {
  skip: SKIP, timeout: LONG,
}, async () => {
  const f = await fixture();
  const { base, t } = f;
  const log = [];
  const fetchImpl = edgeClientFetch(f, { log });
  const owner = await socialOwner(f, {
    participantId: `synthetic-edge-e2e-personal-${randomBytes(4).toString("hex")}`,
    pairingConsent: { consentVersion: f.m.constants.TELEMETRY_CONSENT_VERSION,
      transportConsentVersion: "ongoing-privacy-safe-telemetry-v1.0" },
  });
  const session = await fetchImpl(new URL("/api/v1/session", EDGE_E2E_PUBLIC_ORIGIN), {
    headers: { cookie: owner.cookie },
  });
  assert.equal(session.status, 200);
  const sessionBody = await session.json();
  assert.equal(sessionBody.participantId, owner.participantId);
  assert.equal(session.headers.get("vary"), "Cookie");

  const pairing = await post(fetchImpl, EDGE_E2E_PUBLIC_ORIGIN, "/api/v1/me/device-pairings",
    { consentVersion: "ongoing-privacy-safe-telemetry-v0.1", ongoingUpload: true }, browserHeaders(owner));
  assert.equal(pairing.status, 201, await pairing.clone().text());
  const { pairingCode } = await pairing.json();
  assert.match(pairingCode, /^um_pair_/u);
  const deviceId = randomUUID();
  const secret = randomBytes(32);
  const claim = () => post(fetchImpl, EDGE_E2E_PUBLIC_ORIGIN, "/api/v1/device-pairings/claim",
    { deviceId, deviceSecretHash: deviceSecretHash(deviceId, secret).toString("hex") },
    { authorization: `Pairing ${pairingCode}` });
  const claimed = await claim();
  assert.equal(claimed.status, 201, await claimed.clone().text());
  assert.equal((await claimed.json()).deviceId, deviceId);
  const credentials = async () => (await base.query(`SELECT count(*)::int AS n FROM ${t("device_credentials")}
    WHERE participant_id = $1`, [owner.participantId])).rows[0].n;
  assert.equal(await credentials(), 2);
  // The same claim again is a replay of the same device; another device cannot use the consumed code.
  const reclaimed = await claim();
  assert.ok(reclaimed.status < 300, `the replayed claim answers as before (${reclaimed.status})`);
  assert.equal((await reclaimed.json()).deviceId, deviceId);
  const otherDevice = randomUUID();
  const stolen = await post(fetchImpl, EDGE_E2E_PUBLIC_ORIGIN, "/api/v1/device-pairings/claim",
    { deviceId: otherDevice, deviceSecretHash: deviceSecretHash(otherDevice, randomBytes(32)).toString("hex") },
    { authorization: `Pairing ${pairingCode}` });
  assert.ok(stolen.status >= 400, `a consumed code does not pair another device (${stolen.status})`);
  assert.equal(await credentials(), 2, "neither re-run created a credential");

  const devices = await fetchImpl(new URL("/api/v1/me/devices", EDGE_E2E_PUBLIC_ORIGIN), {
    headers: { cookie: owner.cookie },
  });
  assert.equal(devices.status, 200);
  const listed = (await devices.json()).devices.map((device) => device.deviceId).sort();
  assert.deepEqual(listed, [owner.deviceId, deviceId].sort());

  const revoked = await post(fetchImpl, EDGE_E2E_PUBLIC_ORIGIN, "/api/v1/me/devices/revoke", { deviceId },
    browserHeaders(owner));
  assert.equal(revoked.status, 200, await revoked.clone().text());
  const disconnect = await fetchImpl(new URL("/api/v1/device/disconnect", EDGE_E2E_PUBLIC_ORIGIN), {
    method: "POST", headers: { authorization: owner.deviceAuthorization },
  });
  assert.equal(disconnect.status, 200, await disconnect.clone().text());
  const states = (await base.query(`SELECT id, state FROM ${t("device_credentials")} WHERE participant_id = $1
    ORDER BY id`, [owner.participantId])).rows;
  assert.equal(states.length, 2);
  assert.ok(states.every((row) => row.state !== "active"), JSON.stringify(states));

  const logout = await post(fetchImpl, EDGE_E2E_PUBLIC_ORIGIN, "/api/v1/logout", {}, browserHeaders(owner));
  assert.equal(logout.status, 200, await logout.clone().text());
  assert.equal(logout.headers.getSetCookie().length, 1, "the Set-Cookie passes through the edge");
  const after = await fetchImpl(new URL("/api/v1/session", EDGE_E2E_PUBLIC_ORIGIN), { headers: { cookie: owner.cookie } });
  assert.equal(after.status, 401);
});

// ---------------------------------------------------------------------------
// S6: upstream failures

const UPSTREAM_LOG_KEYS = ["code", "event", "level", "method", "requestId", "routeClass"];

/** The edge's 503 for an upstream failure, and its one content-free warn line. */
function assertUpstreamUnavailable(answer, instance, code, label, { ip = null } = {}) {
  assert.equal(answer.status, 503, `${label}: ${answer.text}`);
  const envelope = answer.json();
  assert.equal(envelope?.error?.code, "EDGE_ORIGIN_UNAVAILABLE", label);
  assert.match(envelope.error.requestId, UUID_V4, label);
  assert.equal(answer.header("retry-after"), "60", label);
  assert.equal(answer.header("cache-control"), "no-store", label);
  const lines = instance.warnLines().filter((line) => line.includes(envelope.error.requestId));
  assert.equal(lines.length, 1, `${label}: one warn line`);
  const line = JSON.parse(lines[0]);
  assert.deepEqual(Object.keys(line).sort(), UPSTREAM_LOG_KEYS, label);
  assert.equal(line.event, "edge_upstream_unavailable", label);
  assert.equal(line.code, code, label);
  for (const forbidden of ["tibotattle", "run.app", "http", "Bearer", ...(ip === null ? [] : [ip])]) {
    assert.ok(!lines[0].includes(forbidden), `${label}: the log line names no ${forbidden}`);
  }
}

test("S6 failures: network, headers timeout, token failure and unmarked answers are 503 EDGE_ORIGIN_UNAVAILABLE", {
  skip: SKIP, timeout: LONG,
}, async () => {
  const f = await fixture();
  const path = `${EDGE_E2E_PUBLIC_ORIGIN}/api/v1/envelope-key`;
  try {
    // The origin is gone: the front end cannot connect and the edge sees a network failure.
    f.frontEnd.setOrigin(loopbackOrigin(await freePort()));
    let ip = nextIp();
    assertUpstreamUnavailable(await f.edge.fetch(path, { ip }), f.edge, "EDGE_UPSTREAM_NETWORK", "origin stopped", { ip });
    f.frontEnd.setOrigin(loopbackOrigin(f.origin.port));

    // Headers later than EDGE_UPSTREAM_HEADERS_TIMEOUT_SECONDS (5 s).
    f.frontEnd.setHooks({ delayHeadersMs: 6_500 });
    ip = nextIp();
    const started = performance.now();
    const slow = await f.edge.fetch(path, { ip });
    assert.ok(performance.now() - started < 6_400, "the edge stops waiting at its headers timeout");
    assertUpstreamUnavailable(slow, f.edge, "EDGE_UPSTREAM_TIMEOUT", "headers timeout", { ip });
    f.frontEnd.clearHooks();

    // Unmarked answers from Google's front end (or anything that is not the origin).
    for (const [status, extra] of [[401, {}], [403, {}], [429, { "retry-after": "1" }], [503, {}],
      [302, { location: "https://accounts.google.com/" }]]) {
      f.frontEnd.setHooks({ respondInstead: () => ({ status, headers: { "content-type": "text/html", ...extra },
        body: `<html>${status}</html>` }) });
      ip = nextIp();
      const answer = await f.edge.fetch(path, { ip });
      assertUpstreamUnavailable(answer, f.edge, "EDGE_UPSTREAM_UNMARKED", `unmarked ${status}`, { ip });
      assert.equal(answer.header("location"), null, `unmarked ${status}: no redirect is passed on`);
    }
    // A marked origin 500 is the origin's answer and passes through byte for byte.
    const marked = "{\"error\":{\"code\":\"INTERNAL_ERROR\",\"requestId\":\"00000000-0000-4000-8000-000000000500\"}}";
    f.frontEnd.setHooks({ respondInstead: () => ({ status: 500, headers: { "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store", "x-tibotattle-origin": "1" }, body: marked }) });
    const mark = f.frontEnd.mark();
    const passed = await f.edge.fetch(path, { ip: nextIp() });
    assert.equal(passed.status, 500);
    assert.equal(passed.text, marked);
    assert.deepEqual(transparencyMismatches(f, passed, f.frontEnd.since(mark)[0]), []);
    f.frontEnd.clearHooks();
  } finally {
    f.frontEnd.clearHooks();
    f.frontEnd.setOrigin(loopbackOrigin(f.origin.port));
  }

  // A token endpoint failure, in a fresh isolate (the main edge holds a cached token).
  const tokenFrontEnd = createGoogleFrontEnd({ invoker: f.invoker, verifiers: [EDGE_E2E_VERIFIER],
    audience: EDGE_E2E_AUDIENCE, upstreamOrigin: EDGE_E2E_UPSTREAM_ORIGIN, origin: loopbackOrigin(f.origin.port) });
  tokenFrontEnd.setHooks({ tokenEndpointStatus: 500 });
  const tokenEdge = await createEdgeInstance({ ...f.common, mode: "gcp", frontEnd: tokenFrontEnd,
    invokerKeyJson: f.invoker.keyJson });
  disposers.push(() => tokenEdge.dispose());
  const ip = nextIp();
  assertUpstreamUnavailable(await tokenEdge.fetch(path, { ip }), tokenEdge, "EDGE_TOKEN_UNAVAILABLE", "token 500", { ip });
  assert.equal(tokenFrontEnd.exchanges.length, 0, "nothing is forwarded without a token");
  // The negative cache: a second request within ten seconds does not ask again.
  const asked = tokenFrontEnd.tokenRequests.length;
  assertUpstreamUnavailable(await tokenEdge.fetch(path, { ip: nextIp() }), tokenEdge, "EDGE_TOKEN_UNAVAILABLE",
    "token negative cache");
  assert.equal(tokenFrontEnd.tokenRequests.length, asked, "the failed exchange is not retried at once");

  // A client that goes away cancels the edge's subrequest.
  f.frontEnd.setHooks({ delayHeadersMs: 3_000 });
  try {
    const controller = new AbortController();
    const mark = f.frontEnd.mark();
    const pending = f.edge.fetch(path, { ip: nextIp(), signal: controller.signal }).catch((error) => error);
    await new Promise((resolveWait) => setTimeout(resolveWait, 500));
    controller.abort();
    await pending;
    await new Promise((resolveWait) => setTimeout(resolveWait, 3_500));
    const [exchange] = f.frontEnd.since(mark);
    assert.ok(exchange !== undefined, "the request reached the front end");
    f.rows.push({ stage: "S6", id: "client-disconnect", edgeClosedEarly: exchange.edgeClosedEarly === true });
  } finally {
    f.frontEnd.clearHooks();
  }
});

// ---------------------------------------------------------------------------
// S8: the Sparkle appcast guard stays at the edge

test("S8 guard: a signed appcast POST equals the Worker's; the edge writes only nonce rows; replay refused equally", {
  skip: SKIP, timeout: LONG,
}, async () => {
  const f = await fixture();
  const request = await f.sparkle.guardRequest({ version: "1" });
  const mark = f.frontEnd.mark();
  const url = `${EDGE_E2E_PUBLIC_ORIGIN}${request.path}`;
  const ip = nextIp();
  const edgeAnswer = await f.edge.fetch(url, { method: "POST", headers: request.headers, body: request.body, ip });
  const referenceAnswer = await f.reference.fetch(url, { method: "POST", headers: request.headers, body: request.body, ip });
  assert.equal(edgeAnswer.status, 200, edgeAnswer.text);
  assert.deepEqual(workerMismatches(edgeAnswer, referenceAnswer, { bodyEqual: false }), []);
  const mask = (text) => text.replace(/"(?:etag|uploaded|httpEtag|requestId)":"[^"]*"/gu, "\"<masked>\"");
  assert.equal(mask(edgeAnswer.text), mask(referenceAnswer.text));
  for (const bucket of [f.edge.sparkleBucket, f.reference.sparkleBucket]) {
    const appcast = await bucket.get(f.sparkle.contract.appcastObjectKey);
    assert.ok(appcast !== null, "the appcast was written");
  }
  const edgeAppcast = await (await f.edge.sparkleBucket.get(f.sparkle.contract.appcastObjectKey)).text();
  const referenceAppcast = await (await f.reference.sparkleBucket.get(f.sparkle.contract.appcastObjectKey)).text();
  assert.equal(edgeAppcast, referenceAppcast);
  const tables = await f.edge.guardDb.prepare("SELECT name FROM sqlite_master WHERE type = 'table' "
    + "AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' AND name <> 'd1_migrations' ORDER BY name").all();
  assert.deepEqual(tables.results.map((table) => table.name), ["sparkle_appcast_guard_nonces"]);
  const nonces = await f.edge.guardDb.prepare("SELECT count(*) AS n FROM sparkle_appcast_guard_nonces").first();
  assert.equal(nonces.n, 1);
  // The same signed request again is a replay on both sides.
  const edgeReplay = await f.edge.fetch(url, { method: "POST", headers: request.headers, body: request.body, ip });
  const referenceReplay = await f.reference.fetch(url, { method: "POST", headers: request.headers, body: request.body, ip });
  assert.deepEqual(workerMismatches(edgeReplay, referenceReplay, {}), []);
  assert.equal(edgeReplay.status, 401);
  assert.equal(errorEnvelope(edgeReplay)?.code, "SPARKLE_APPCAST_GUARD_REPLAY_INVALID");
  assert.equal(f.frontEnd.since(mark).length, 0, "the guard never leaves the edge");
  f.rows.push({ stage: "S8", id: "sparkle-guard", status: edgeAnswer.status, exchanges: 0 });
});

// ---------------------------------------------------------------------------
// S10: detector controls

test("S10 detectors: each injected fault is caught, and the same row passes once the fault is removed", {
  skip: SKIP, timeout: LONG,
}, async () => {
  const f = await fixture();
  const upload = { "content-type": "application/json", authorization: UNKNOWN_UPLOAD_BEARER };
  const contributionRow = { id: "detector-contributions", routeId: "contributions", host: "apex", method: "POST",
    path: "/api/v1/contributions", headers: upload, body: "{\"schemaVersion\":\"telemetry-envelope-v1.1\"}",
    comparators: [] };
  const healthRow = { id: "detector-envelope-key", routeId: "envelope_key", host: "apex", method: "GET",
    path: "/api/v1/envelope-key", headers: {}, comparators: [] };
  const send = async (row) => {
    const { url, options } = materialize(row, f);
    const ip = nextIp();
    const mark = f.frontEnd.mark();
    const edgeAnswer = await f.edge.fetch(url, { ...options, ip });
    const referenceAnswer = await f.reference.fetch(url, { ...options, ip });
    return { edgeAnswer, referenceAnswer, exchanges: f.frontEnd.since(mark) };
  };
  try {
    // (a) The admission purpose is rewritten in transit: the origin refuses the
    // replay, and the Worker comparator reports the difference.
    f.frontEnd.setHooks({ requestHeaders: (headers) => {
      if (headers["x-tibotattle-edge-admission"] === "v1;upload_ingress;allowed") {
        headers["x-tibotattle-edge-admission"] = "v1;device_sync;allowed";
      }
    } });
    const rewritten = await send(contributionRow);
    assert.equal(rewritten.edgeAnswer.status, 503);
    assert.equal(errorEnvelope(rewritten.edgeAnswer)?.code, "UPLOAD_INGRESS_UNAVAILABLE");
    assert.notDeepEqual(workerMismatches(rewritten.edgeAnswer, rewritten.referenceAnswer), [],
      "the Worker comparator detects the rewritten admission");
    f.frontEnd.clearHooks();
    const clean = await send(contributionRow);
    assert.deepEqual(workerMismatches(clean.edgeAnswer, clean.referenceAnswer), []);

    // (b) The origin marker is stripped: the edge refuses the unmarked answer.
    f.frontEnd.setHooks({ responseHeaders: (pairs) => pairs.filter(([name]) => name !== "x-tibotattle-origin") });
    const stripped = await send(healthRow);
    assertUpstreamUnavailable(stripped.edgeAnswer, f.edge, "EDGE_UPSTREAM_UNMARKED", "marker stripped");
    f.frontEnd.clearHooks();
    assert.equal((await send(healthRow)).edgeAnswer.status, 200);

    // (c) A client-key header is injected: EP-6 refuses with its 421 and the edge maps it.
    f.frontEnd.setHooks({ requestHeaders: (headers) => { headers["x-tibotattle-edge-client-key"] = "0".repeat(64); } });
    const injected = await send(healthRow);
    assert.equal(injected.exchanges[0].originStatus, 421);
    assertUpstreamUnavailable(injected.edgeAnswer, f.edge, "EDGE_UPSTREAM_UNMARKED", "client key injected");
    f.frontEnd.clearHooks();
    assert.equal((await send(healthRow)).edgeAnswer.status, 200);

    // (d) The token names an account Cloud Run IAM does not admit: Google's unmarked 403.
    f.frontEnd.setHooks({ iamRemoved: [EDGE_E2E_INVOKER] });
    const unknown = await send(healthRow);
    assert.equal(unknown.exchanges[0].outcome, "front_end_403");
    assertUpstreamUnavailable(unknown.edgeAnswer, f.edge, "EDGE_UPSTREAM_UNMARKED", "unknown email");
    f.frontEnd.clearHooks();
    assert.equal((await send(healthRow)).edgeAnswer.status, 200);

    // (e) S7 flags an x-real-ip that carries the client address, a missing
    // one and a repeated one; the recorded exchange itself passes.
    const ip = nextIp();
    const { url, options } = materialize(healthRow, f);
    const mark = f.frontEnd.mark();
    assert.equal((await f.edge.fetch(url, { ...options, ip })).status, 200);
    const [recorded] = f.frontEnd.since(mark);
    assert.deepEqual(privacyViolations(f, recorded, { ip }), []);
    const realIp = f.m.subrequest.EDGE_SUBREQUEST_REAL_IP_HEADER;
    const withHeaders = (requestHeaders) => ({ ...recorded, requestHeaders });
    const others = recorded.requestHeaders.filter(([name]) => name !== realIp);
    assert.ok(privacyViolations(f, withHeaders([...others, [realIp, ip]]), { ip })
      .includes("x-real-ip is not the placeholder"));
    assert.ok(privacyViolations(f, withHeaders(others), { ip }).includes("x-real-ip sent 0 times"));
    assert.ok(privacyViolations(f, withHeaders([...recorded.requestHeaders, [realIp, f.m.subrequest.EDGE_SUBREQUEST_REAL_IP]]), { ip })
      .includes("x-real-ip sent 2 times"));
  } finally {
    f.frontEnd.clearHooks();
  }
});

// ---------------------------------------------------------------------------
// S4: admission under the checked-in production limits

const WINDOW_MS = 60_000;
const windowIndex = () => Math.floor(Date.now() / WINDOW_MS);
const sleep = (milliseconds) => new Promise((resolveSleep) => setTimeout(resolveSleep, milliseconds));

/** Starts the next fixed one-minute window when fewer than `needMs` remain in this one. */
async function windowWithRoom(needMs) {
  const remaining = WINDOW_MS - (Date.now() % WINDOW_MS);
  if (remaining < needMs) await sleep(remaining + 150);
}

const S4_CONTRIBUTION_BODY = "{\"schemaVersion\":\"telemetry-envelope-v1.1\"}";

/** One request to the edge and then the reference from the same address; checks transparency and S7. */
async function pairOnce(f, row, { edge, reference, ip, compare = true, concurrent = false }) {
  const { url, options } = materialize(row, f);
  const mark = f.frontEnd.mark();
  const edgeAnswer = await edge.fetch(url, { ...options, ip });
  // Concurrent sends share the front end: each request is matched to its own
  // exchange by its (per-request random) authorization header.
  const exchanges = concurrent
    ? f.frontEnd.since(mark).filter((exchange) => exchange.requestHeaders
      .some(([name, value]) => name === "authorization" && value === options.headers.authorization))
    : f.frontEnd.since(mark);
  if (concurrent) assert.equal(exchanges.length, 1, `${row.id}: one exchange for this request`);
  for (const exchange of exchanges) {
    assert.deepEqual(transparencyMismatches(f, edgeAnswer, exchange), [], `${row.id}: transparency`);
    assert.deepEqual(privacyViolations(f, exchange, { ip }), [], `${row.id}: S7 privacy`);
    f.allExchanges.push({ exchange, ip, row: row.id });
  }
  const referenceAnswer = compare ? await reference.fetch(url, { ...options, ip }) : null;
  return { edgeAnswer, referenceAnswer, exchanges };
}

function admissionOf(exchanges) {
  const header = exchanges[0]?.requestHeaders.find(([name]) => name === "x-tibotattle-edge-admission");
  return header?.[1] ?? null;
}

/**
 * Sends `row` pairwise from one address until the Worker answers 429 (at most
 * `bound` times). Every pair must match; the last must be the limiter's 429.
 * A run that straddles a window boundary and mismatches is retried once from
 * a fresh address in a fresh window.
 */
async function untilLimited(f, row, { edge, reference, bound, limitedCode, expectedAllowed = null }) {
  const attempt = async (ip) => {
    const startWindow = windowIndex();
    const pairs = [];
    for (let index = 1; index <= bound; index += 1) {
      const { edgeAnswer, referenceAnswer, exchanges } = await pairOnce(f, row, { edge, reference, ip });
      // A limited pair must match in full; an admitted pair must match on the
      // verdict (status, retry-after, error envelope). The admitted 200 of
      // community/daily is content from two different stores: the reference's
      // json-mode D1 reports allowanceReadState confirmed with no preview (public,
      // max-age=300), the origin and production's typed read temporarily_unavailable
      // (no-store).
      const limited = referenceAnswer.status === 429 || edgeAnswer.status === 429;
      pairs.push({ index, edgeAnswer, referenceAnswer, admission: admissionOf(exchanges),
        mismatches: limited ? workerMismatches(edgeAnswer, referenceAnswer) : verdictMismatches(edgeAnswer, referenceAnswer) });
      if (referenceAnswer.status === 429) break;
    }
    return { pairs, straddled: windowIndex() !== startWindow };
  };
  let run = await attempt(nextIp());
  const failed = (candidate) => candidate.pairs.some((pair) => pair.mismatches.length > 0)
    || candidate.pairs.at(-1).referenceAnswer.status !== 429
    || (expectedAllowed !== null && candidate.pairs.length !== expectedAllowed + 1);
  if (failed(run) && run.straddled) {
    await windowWithRoom(WINDOW_MS);
    run = await attempt(nextIp());
  }
  for (const pair of run.pairs) {
    assert.deepEqual(pair.mismatches, [], `${row.id} pair ${pair.index}`);
  }
  const last = run.pairs.at(-1);
  assert.equal(last.referenceAnswer.status, 429, `${row.id}: the Worker limits within ${bound}`);
  assert.equal(last.edgeAnswer.status, 429, `${row.id}: the edge limits on the same request`);
  assert.equal(errorEnvelope(last.edgeAnswer)?.code, limitedCode, row.id);
  assert.equal(last.edgeAnswer.header("retry-after"), "60", row.id);
  assert.equal(last.edgeAnswer.header("cache-control"), "no-store", row.id);
  if (expectedAllowed !== null) {
    assert.equal(run.pairs.length, expectedAllowed + 1, `${row.id}: limited exactly after ${expectedAllowed}`);
    assert.ok(run.pairs.slice(0, -1).every((pair) => pair.admission?.endsWith(";allowed")), `${row.id}: allowed first`);
    assert.ok(last.admission?.endsWith(";limited"), `${row.id}: the limited verdict travels to the origin`);
  }
  f.rows.push({ stage: "S4", id: row.id, pairs: run.pairs.length, retried: run.straddled });
  return run.pairs.length;
}

/** Concurrent pairwise sends of `count` requests, each from its own or a shared address. */
async function burst(f, row, { edge, reference, count, ip = null, concurrency = 24, compareFirst = count }) {
  const answers = [];
  let next = 0;
  const workers = Array.from({ length: concurrency }, async () => {
    while (next < count) {
      const index = next;
      next += 1;
      const { edgeAnswer, referenceAnswer } = await pairOnce(f, row, {
        edge, reference, ip: ip ?? nextIp(), compare: index < compareFirst, concurrent: concurrency > 1,
      });
      answers[index] = { edgeAnswer, referenceAnswer };
    }
  });
  await Promise.all(workers);
  return answers;
}

test("S4 admission: every EP-1 policy route the origin serves is limited exactly as the Worker at the production limits", {
  skip: SKIP, timeout: LONG,
}, async () => {
  const f = await fixture();
  const limits = await readCheckedInProductionLimits(WORKER_ROOT);
  assert.deepEqual(limits, {
    ENROLLMENT_RATE_LIMIT: 20, RECOVERY_RATE_LIMIT: 20, CLIENT_ATTEMPT_RATE_LIMIT: 5, PUBLIC_READ_RATE_LIMIT: 120,
    UPLOAD_AUTHORIZATION_RATE_LIMIT: 3000, UPLOAD_PRINCIPAL_RATE_LIMIT: 3000,
    UPLOAD_INGRESS_REQUEST_RATE_LIMIT: 3000, UPLOAD_INGRESS_CLIENT_RATE_LIMIT: 3000,
  }, "the checked-in env.production limits");
  const edge = await createEdgeInstance({ ...f.common, mode: "gcp", frontEnd: f.frontEnd,
    invokerKeyJson: f.invoker.keyJson, limits });
  disposers.push(() => edge.dispose());
  const reference = await createReferenceInstance({ ...f.common, envelope: f.keys, limits });
  disposers.push(() => reference.dispose());
  const pair = { edge, reference };
  const registry = f.m.registry.WORKER_ROUTE_POLICY;
  const rows = admissionRows({ registry, policyFor: f.m.policy.edgeAdmissionPolicyFor,
    servedRouteIds: f.m.composition.POSTGRES_PORTED_WORKER_ROUTE_IDS })
    .map((row) => (row.routeId === "contributions" ? { ...row, body: S4_CONTRIBUTION_BODY } : row));
  const byRoute = (routeId, method = null) => rows.find((row) => row.routeId === routeId
    && (method === null || row.method === method));
  const attemptBound = limits.CLIENT_ATTEMPT_RATE_LIMIT + 2;

  // A. One route per purpose, in one window: the client limit trips exactly after its value.
  await windowWithRoom(30_000);
  for (const routeId of ["accountless_enrollment", "accountless_ownership", "accountless_renewal", "device_disconnect",
    "device_credential_renew", "device_sync_state"]) {
    await untilLimited(f, byRoute(routeId), { ...pair, bound: attemptBound, limitedCode: "ATTEMPT_LIMIT_REACHED",
      expectedAllowed: limits.CLIENT_ATTEMPT_RATE_LIMIT });
  }
  await untilLimited(f, byRoute("community_daily"), { ...pair, bound: limits.PUBLIC_READ_RATE_LIMIT + 2,
    limitedCode: "ATTEMPT_LIMIT_REACHED", expectedAllowed: limits.PUBLIC_READ_RATE_LIMIT });
  await untilLimited(f, byRoute("community_model_performance"), { ...pair, bound: limits.PUBLIC_READ_RATE_LIMIT + 2,
    limitedCode: "ATTEMPT_LIMIT_REACHED", expectedAllowed: limits.PUBLIC_READ_RATE_LIMIT });

  // A'. Owner decision 2026-10-10: the two public reads share one per-client
  // budget. From one address in one window, half the budget on community/daily
  // leaves exactly the other half for community/model-performance.
  await windowWithRoom(40_000);
  const sharedIp = nextIp();
  const half = Math.floor(limits.PUBLIC_READ_RATE_LIMIT / 2);
  for (let index = 0; index < half; index += 1) {
    const { edgeAnswer, referenceAnswer } = await pairOnce(f, byRoute("community_daily"), { ...pair, ip: sharedIp });
    assert.deepEqual(verdictMismatches(edgeAnswer, referenceAnswer), [], `shared daily ${index + 1}`);
    assert.notEqual(edgeAnswer.status, 429, `shared daily ${index + 1}`);
  }
  let sharedAllowed = 0;
  for (let index = 0; index <= limits.PUBLIC_READ_RATE_LIMIT - half; index += 1) {
    const { edgeAnswer, referenceAnswer } = await pairOnce(f, byRoute("community_model_performance"),
      { ...pair, ip: sharedIp });
    const limited = edgeAnswer.status === 429 || referenceAnswer.status === 429;
    assert.deepEqual(limited ? workerMismatches(edgeAnswer, referenceAnswer)
      : verdictMismatches(edgeAnswer, referenceAnswer), [], `shared model-performance ${index + 1}`);
    if (limited) break;
    sharedAllowed += 1;
  }
  assert.equal(sharedAllowed, limits.PUBLIC_READ_RATE_LIMIT - half, "the two public reads spend one budget");
  f.rows.push({ stage: "S4", id: "public-read-shared-budget", pairs: half + sharedAllowed + 1 });

  // A''. Either route counts against the same client binding, in any order:
  // alternating the two reads from one address in a fresh window admits
  // exactly the production budget in total (every pair equal to the Worker,
  // every forwarded verdict naming the one public_aggregate_read purpose),
  // and once the address is limited the other route is limited as well.
  await windowWithRoom(40_000);
  const alternatingIp = nextIp();
  const inTurn = [byRoute("community_daily"), byRoute("community_model_performance")];
  const purposeOf = (exchanges) => f.m.contract.decodeEdgeAdmission(admissionOf(exchanges) ?? "")?.purpose ?? null;
  let alternatingAllowed = 0;
  let limitedAt = null;
  for (let index = 0; index <= limits.PUBLIC_READ_RATE_LIMIT; index += 1) {
    const row = inTurn[index % 2];
    const { edgeAnswer, referenceAnswer, exchanges } = await pairOnce(f, row, { ...pair, ip: alternatingIp });
    const limited = edgeAnswer.status === 429 || referenceAnswer.status === 429;
    assert.deepEqual(limited ? workerMismatches(edgeAnswer, referenceAnswer)
      : verdictMismatches(edgeAnswer, referenceAnswer), [], `alternating ${row.routeId} ${index + 1}`);
    assert.equal(purposeOf(exchanges), "public_aggregate_read", `alternating ${row.routeId} ${index + 1}: one purpose`);
    if (limited) {
      limitedAt = index;
      break;
    }
    alternatingAllowed += 1;
  }
  assert.equal(alternatingAllowed, limits.PUBLIC_READ_RATE_LIMIT,
    "alternating the two reads admits exactly one budget between them");
  assert.equal(limitedAt, limits.PUBLIC_READ_RATE_LIMIT);
  const otherRoute = inTurn[(limitedAt + 1) % 2];
  const afterLimit = await pairOnce(f, { ...otherRoute, id: `${otherRoute.routeId} after the shared budget` },
    { ...pair, ip: alternatingIp });
  assert.deepEqual(workerMismatches(afterLimit.edgeAnswer, afterLimit.referenceAnswer), []);
  assert.equal(afterLimit.edgeAnswer.status, 429, "the other read is limited on the same binding");
  assert.equal(errorEnvelope(afterLimit.edgeAnswer)?.code, "ATTEMPT_LIMIT_REACHED");
  assert.ok(admissionOf(afterLimit.exchanges)?.endsWith(";limited"));
  f.rows.push({ stage: "S4", id: "public-read-shared-budget-alternating", pairs: alternatingAllowed + 2 });

  // B. Every other attempt-limited route: pairwise equal until the Worker limits.
  for (const row of rows) {
    if (row.purpose === "upload_ingress") continue;
    const bound = row.purpose === "public_aggregate_read" ? limits.PUBLIC_READ_RATE_LIMIT + 2 : attemptBound;
    await windowWithRoom(10_000);
    await untilLimited(f, row, { ...pair, bound, limitedCode: "ATTEMPT_LIMIT_REACHED" });
  }

  // C. The d43c8f92 order rows while limited (EORIGIN's fixes), and an upload authorization that is never limited.
  await windowWithRoom(20_000);
  const limitedIp = nextIp();
  for (let index = 0; index < limits.CLIENT_ATTEMPT_RATE_LIMIT + 1; index += 1) {
    await pairOnce(f, byRoute("device_sync_state"), { ...pair, ip: limitedIp });
  }
  for (const [label, row] of [
    ["v1.2 day manifest POST, unknown bearer, limited", byRoute("telemetry_v12_day_manifests", "POST")],
    ["v1.2 day manifest POST with a cookie, limited", { ...byRoute("telemetry_v12_day_manifests", "POST"),
      headers: { ...byRoute("telemetry_v12_day_manifests", "POST").headers, cookie: MATRIX_VALUES.unrelatedCookie } }],
  ]) {
    const { edgeAnswer, referenceAnswer } = await pairOnce(f, { ...row, id: label }, { ...pair, ip: limitedIp });
    assert.deepEqual(workerMismatches(edgeAnswer, referenceAnswer), [], label);
    assert.equal(edgeAnswer.status, 429, label);
  }
  const renewIp = nextIp();
  for (let index = 0; index < limits.CLIENT_ATTEMPT_RATE_LIMIT; index += 1) {
    await pairOnce(f, byRoute("device_credential_renew"), { ...pair, ip: renewIp });
  }
  const renew = await pairOnce(f, { ...byRoute("device_credential_renew"), id: "renew with a cookie, limited",
    headers: { ...byRoute("device_credential_renew").headers, cookie: MATRIX_VALUES.sessionCookie } }, { ...pair, ip: renewIp });
  assert.deepEqual(workerMismatches(renew.edgeAnswer, renew.referenceAnswer), []);
  assert.equal(renew.edgeAnswer.status, 429);
  const uploadAuthorizationIp = nextIp();
  for (let index = 0; index < limits.CLIENT_ATTEMPT_RATE_LIMIT * 3; index += 1) {
    const { edgeAnswer, referenceAnswer, exchanges } = await pairOnce(f, {
      id: "device upload authorization", routeId: "device_upload_authorization", host: "apex", method: "POST",
      path: "/api/v1/device/upload-authorizations",
      headers: { "content-type": "application/json", authorization: UNKNOWN_DEVICE_BEARER }, body: "{}",
      comparators: [] }, { ...pair, ip: uploadAuthorizationIp });
    assert.deepEqual(workerMismatches(edgeAnswer, referenceAnswer), []);
    assert.notEqual(edgeAnswer.status, 429, "the edge never limits upload authorization");
    assert.equal(admissionOf(exchanges), null, "upload authorization carries no admission verdict");
  }

  // D. Coarse exhaustion with many addresses, in a fresh window.
  await windowWithRoom(WINDOW_MS);
  for (const [routeId, coarse] of [["device_disconnect", limits.RECOVERY_RATE_LIMIT],
    ["accountless_enrollment", limits.ENROLLMENT_RATE_LIMIT]]) {
    const answers = [];
    for (let index = 0; index <= coarse; index += 1) {
      const { edgeAnswer, referenceAnswer } = await pairOnce(f, byRoute(routeId), { ...pair, ip: nextIp() });
      assert.deepEqual(workerMismatches(edgeAnswer, referenceAnswer), [], `${routeId} coarse ${index + 1}`);
      answers.push(edgeAnswer.status);
    }
    assert.ok(answers.slice(0, coarse).every((status) => status !== 429), `${routeId}: ${coarse} addresses admitted`);
    assert.equal(answers.at(-1), 429, `${routeId}: address ${coarse + 1} meets the coarse limit`);
    f.rows.push({ stage: "S4", id: `coarse-${routeId}`, pairs: answers.length });
  }

  // E. Upload ingress at the production limits. The Worker's own upload budget
  // (a Durable Object: 1200 starts per minute, burst 1200) refuses before its
  // 3000/60 address limiters can, and the origin now takes the same shared
  // lease over its PostgreSQL budget with the same values (D-CRB), so it
  // refuses there too. The first 1000 pairs are compared with the Worker.
  // The rest pins the origin's budget to its configured size through the
  // budget's own accounting. The burst starts on a full budget (it waits for
  // the refill first). From the first start on, each start takes one token
  // and the configured rate refills startsPerMinute / 60 000 tokens per
  // millisecond of the database clock the budget keeps, so after the burst
  //   claims = burst - tokens left + rate * (last update - first start).
  // The first start comes after the start reading, and within
  // FIRST_START_ALLOWANCE_MS of it; claims outside the range that gives mean
  // another burst size or rate. The burst must also outrun the refill, so
  // the budget refuses, and every other request is the budget's 429. A
  // missing, unlimited or wrongly sized budget fails. Then the edge's own
  // address limiter is checked alone: 3000 forwarded from one address and
  // the 3001st limited at the edge.
  const ingressVars = await readSanitizedProductionVars(WORKER_ROOT);
  const ingressBurst = Number(ingressVars.UPLOAD_INGRESS_BURST);
  const startsPerMinute = Number(ingressVars.UPLOAD_INGRESS_MAX_STARTS_PER_MINUTE);
  assert.ok(Number.isSafeInteger(ingressBurst) && ingressBurst >= 1_000 && ingressBurst < limits.UPLOAD_INGRESS_CLIENT_RATE_LIMIT,
    "the checked-in burst lies between the compared pairs and the address limit");
  assert.ok(Number.isSafeInteger(startsPerMinute) && startsPerMinute > 0);
  const budgetName = f.m.ingressBudget.POSTGRES_UPLOAD_INGRESS_BUDGET_NAME;
  /** The budget's start tokens now (its own refill rule, capped at the burst) and the database clock. */
  const ingressBudgetNow = async () => {
    const clock = (await f.base.query(
      "SELECT floor(extract(epoch FROM clock_timestamp())*1000)::float8 AS now_ms")).rows[0].now_ms;
    const row = (await f.base.query(`SELECT tokens::float8 AS tokens,
        floor(extract(epoch FROM updated_at)*1000)::float8 AS updated_ms
      FROM ${f.t("upload_ingress_budget_states")} WHERE budget_name=$1`, [budgetName])).rows[0];
    // No row yet: the first acquire creates the budget full.
    const tokens = row === undefined ? ingressBurst
      : Math.min(ingressBurst, row.tokens + ((clock - row.updated_ms) * startsPerMinute) / 60_000);
    return { tokens, nowMs: clock };
  };
  const beforeRefill = await ingressBudgetNow();
  if (beforeRefill.tokens < ingressBurst) {
    await sleep(Math.ceil(((ingressBurst - beforeRefill.tokens) * 60_000) / startsPerMinute) + 250);
  }
  await windowWithRoom(WINDOW_MS);
  const ingressStart = await ingressBudgetNow();
  assert.equal(ingressStart.tokens, ingressBurst, "the burst starts on a full budget");
  const ingressIp = nextIp();
  const ingressRow = { ...byRoute("contributions"), id: "contributions at the production limit" };
  const answers = await burst(f, ingressRow, { ...pair, count: limits.UPLOAD_INGRESS_CLIENT_RATE_LIMIT, ip: ingressIp,
    compareFirst: 1_000 });
  const ingressEnd = (await f.base.query(`SELECT tokens::float8 AS tokens,
      floor(extract(epoch FROM updated_at)*1000)::float8 AS updated_ms
    FROM ${f.t("upload_ingress_budget_states")} WHERE budget_name=$1`, [budgetName])).rows[0];
  assert.ok(ingressEnd !== undefined, "the burst went through the origin's budget");
  const claimed = answers.filter(({ edgeAnswer }) => edgeAnswer.status === 401).length;
  const budgetRefused = answers.filter(({ edgeAnswer }) => edgeAnswer.status === 429
    && errorEnvelope(edgeAnswer)?.code === "UPLOAD_INGRESS_LIMIT_REACHED").length;
  assert.equal(claimed + budgetRefused, answers.length,
    "3000 forwarded: each admitted to the claim or refused by the shared ingress budget");
  assert.ok(budgetRefused >= 1, "the burst outran the budget's refill, so the budget refused");
  const FIRST_START_ALLOWANCE_MS = 2_000;
  const burstMs = ingressEnd.updated_ms - ingressStart.nowMs;
  const tokensPerMs = startsPerMinute / 60_000;
  const mostClaims = ingressBurst - ingressEnd.tokens + tokensPerMs * burstMs;
  const leastClaims = mostClaims - tokensPerMs * FIRST_START_ALLOWANCE_MS;
  // One start of slack either way for the budget's millisecond clock.
  assert.ok(claimed <= Math.floor(mostClaims) + 1 && claimed >= Math.ceil(leastClaims) - 1,
    `claimed ${claimed} in ${burstMs} ms: a ${ingressBurst} burst at ${startsPerMinute} a minute allows `
    + `${leastClaims.toFixed(1)} to ${mostClaims.toFixed(1)}`);
  for (const [index, { edgeAnswer, referenceAnswer }] of answers.slice(0, 1_000).entries()) {
    assert.deepEqual(workerMismatches(edgeAnswer, referenceAnswer), [], `ingress pair ${index + 1}`);
  }
  const over = await pairOnce(f, ingressRow, { ...pair, ip: ingressIp, compare: false });
  assert.equal(over.edgeAnswer.status, 429);
  assert.equal(errorEnvelope(over.edgeAnswer)?.code, "UPLOAD_INGRESS_LIMIT_REACHED");
  assert.equal(over.edgeAnswer.header("retry-after"), "60");
  assert.ok(admissionOf(over.exchanges)?.endsWith(";limited"));
  f.rows.push({ stage: "S4", id: "ingress-production-edge", pairs: answers.length + 1, compared: 1_000,
    claimed, budgetRefused, burstMs });

  // F. Request-only refusals spend no budget, as in the Worker, where they come
  // before its limiter: from one address, more refused requests than the
  // client limit, then a request each side admits.
  await windowWithRoom(WINDOW_MS);
  const enrollment = byRoute("accountless_enrollment");
  const cookieIp = nextIp();
  for (let index = 0; index < limits.CLIENT_ATTEMPT_RATE_LIMIT + 2; index += 1) {
    const refused = await pairOnce(f, { ...enrollment, id: "accountless enrollment with a session cookie",
      headers: { ...enrollment.headers, cookie: MATRIX_VALUES.sessionCookie } }, { ...pair, ip: cookieIp });
    assert.deepEqual(workerMismatches(refused.edgeAnswer, refused.referenceAnswer), [], `cookie ${index + 1}`);
    assert.equal(errorEnvelope(refused.edgeAnswer)?.code, "AUTH_INVALID");
    assert.equal(refused.exchanges.length, 0, "answered at the edge");
  }
  const afterCookies = await pairOnce(f, { ...enrollment, id: "accountless enrollment after refused ones" },
    { ...pair, ip: cookieIp });
  assert.deepEqual(verdictMismatches(afterCookies.edgeAnswer, afterCookies.referenceAnswer), []);
  assert.notEqual(afterCookies.edgeAnswer.status, 429);
  assert.equal(admissionOf(afterCookies.exchanges), "v1;enrollment;allowed");
  // enroll is not served by the test origin, so its admitted request is
  // checked by its admission verdict alone.
  const enroll = registry.find((route) => route.id === "enroll");
  const foreignRow = { id: "enroll from a foreign origin", routeId: "enroll", host: "apex", method: "POST",
    path: enroll.pathname, headers: { "content-type": "application/json", origin: "https://evil.example" }, body: "{}",
    comparators: [] };
  const foreignIp = nextIp();
  for (let index = 0; index < limits.CLIENT_ATTEMPT_RATE_LIMIT + 2; index += 1) {
    const refused = await pairOnce(f, foreignRow, { ...pair, ip: foreignIp });
    assert.deepEqual(workerMismatches(refused.edgeAnswer, refused.referenceAnswer), [], `foreign ${index + 1}`);
    assert.equal(errorEnvelope(refused.edgeAnswer)?.code, "CSRF_INVALID");
    assert.equal(refused.exchanges.length, 0, "answered at the edge");
  }
  const sameOrigin = await pairOnce(f, { ...foreignRow, id: "enroll same-origin after refused ones",
    headers: { "content-type": "application/json", origin: SAME_ORIGIN } }, { ...pair, ip: foreignIp, compare: false });
  assert.notEqual(sameOrigin.edgeAnswer.status, 429);
  assert.equal(admissionOf(sameOrigin.exchanges), "v1;enrollment;allowed");
  f.rows.push({ stage: "S4", id: "refusals-spend-no-attempt-budget", refused: 2 * (limits.CLIENT_ATTEMPT_RATE_LIMIT + 2) });
});

test("S4 ingress: a pair with 100/60 ingress limits shows the client, coarse, preflight and held-body rows equal the Worker", {
  skip: SKIP, timeout: LONG,
}, async () => {
  const f = await fixture();
  const production = await readCheckedInProductionLimits(WORKER_ROOT);
  const limits = { ...production, UPLOAD_INGRESS_REQUEST_RATE_LIMIT: 100, UPLOAD_INGRESS_CLIENT_RATE_LIMIT: 100 };
  const edge = await createEdgeInstance({ ...f.common, mode: "gcp", frontEnd: f.frontEnd,
    invokerKeyJson: f.invoker.keyJson, limits });
  disposers.push(() => edge.dispose());
  const reference = await createReferenceInstance({ ...f.common, envelope: f.keys, limits });
  disposers.push(() => reference.dispose());
  const pair = { edge, reference };
  const row = { id: "contributions-ingress", routeId: "contributions", host: "apex", method: "POST",
    path: "/api/v1/contributions", headers: { "content-type": "application/json", authorization: UNKNOWN_UPLOAD_BEARER },
    body: S4_CONTRIBUTION_BODY, comparators: ["worker"] };
  await windowWithRoom(30_000);
  await untilLimited(f, row, { ...pair, bound: 102, limitedCode: "UPLOAD_INGRESS_LIMIT_REACHED", expectedAllowed: 100 });
  // While the address is limited, the preflight still answers first (401 for a malformed header).
  const limitedIp = nextIp();
  for (let index = 0; index < 100; index += 1) await pairOnce(f, row, { ...pair, ip: limitedIp });
  const malformed = await pairOnce(f, { ...row, id: "malformed upload, limited",
    headers: { ...row.headers, authorization: MATRIX_VALUES.malformedUpload } }, { ...pair, ip: limitedIp });
  assert.deepEqual(workerMismatches(malformed.edgeAnswer, malformed.referenceAnswer), []);
  assert.equal(malformed.edgeAnswer.status, 401);
  // A valid-shape upload while limited, with the body held open for 2 s. The
  // origin answers 429 before reading it (the front end records the answer
  // while the body is still arriving), and so does the Worker. workerd hands
  // the edge's answer to the client only once the client's body has finished
  // streaming into the subrequest, so the edge's 429 arrives after the hold.
  const holdMs = 2_000;
  const heldUpload = (instance) => {
    const held = new ReadableStream({ start(controller) {
      controller.enqueue(new TextEncoder().encode("{\"schemaVersion\":"));
      setTimeout(() => { try { controller.close(); } catch { /* closed */ } }, holdMs);
    } });
    return instance.fetch(`${EDGE_E2E_PUBLIC_ORIGIN}/api/v1/contributions`, { method: "POST", ip: limitedIp,
      headers: { "content-type": "application/json", authorization: `Upload um_device_upload_${randomUUID()}.${"A".repeat(43)}` },
      body: held });
  };
  const heldMark = f.frontEnd.mark();
  let started = performance.now();
  const referenceHeld = await heldUpload(reference);
  const referenceMs = performance.now() - started;
  started = performance.now();
  const edgeHeld = await heldUpload(edge);
  const edgeMs = performance.now() - started;
  const [heldExchange] = f.frontEnd.since(heldMark);
  assert.equal(referenceHeld.status, 429);
  assert.ok(referenceMs < holdMs / 2, `the Worker answers before the body ends (${Math.round(referenceMs)} ms)`);
  assert.equal(heldExchange.originStatus, 429);
  assert.equal(heldExchange.earlyAnswer, true, "the origin answered while the body was still arriving");
  assert.deepEqual(workerMismatches(edgeHeld, referenceHeld), []);
  assert.equal(errorEnvelope(edgeHeld)?.code, "UPLOAD_INGRESS_LIMIT_REACHED");
  f.rows.push({ stage: "S4", id: "held-body-limited", workerMs: Math.round(referenceMs), edgeMs: Math.round(edgeMs),
    holdMs, originAnsweredEarly: heldExchange.earlyAnswer === true });
  // Refused uploads spend no ingress budget, as in the Worker, whose preflight
  // precedes its limiter: more refusals from one address than the 100/60
  // client limit, then a well-formed upload that both sides admit.
  await windowWithRoom(WINDOW_MS);
  const refusedIp = nextIp();
  const refusals = [
    ["no Upload header", { "content-type": "application/json" }, 401],
    ["session cookie", { ...row.headers, cookie: MATRIX_VALUES.sessionCookie }, 401],
    ["text/plain", { ...row.headers, "content-type": "text/plain" }, 415],
  ];
  for (let index = 0; index < 102; index += 1) {
    const [label, headers, status] = refusals[index % refusals.length];
    const refused = await pairOnce(f, { ...row, id: `refused upload: ${label}`, headers }, { ...pair, ip: refusedIp });
    assert.deepEqual(workerMismatches(refused.edgeAnswer, refused.referenceAnswer), [], label);
    assert.equal(refused.edgeAnswer.status, status, label);
    assert.equal(refused.exchanges.length, 0, `${label}: answered at the edge`);
  }
  const afterRefusals = await pairOnce(f, { ...row, id: "upload after refused ones" }, { ...pair, ip: refusedIp });
  assert.deepEqual(workerMismatches(afterRefusals.edgeAnswer, afterRefusals.referenceAnswer), []);
  assert.notEqual(afterRefusals.edgeAnswer.status, 429);
  assert.equal(admissionOf(afterRefusals.exchanges), "v1;upload_ingress;allowed");
  f.rows.push({ stage: "S4", id: "refusals-spend-no-ingress-budget", refused: 102 });
  // Coarse: 101 addresses in a fresh window.
  await windowWithRoom(WINDOW_MS);
  const coarse = await burst(f, row, { ...pair, count: 100, concurrency: 10 });
  for (const [index, { edgeAnswer, referenceAnswer }] of coarse.entries()) {
    assert.deepEqual(workerMismatches(edgeAnswer, referenceAnswer), [], `coarse ${index + 1}`);
    assert.notEqual(edgeAnswer.status, 429);
  }
  const overCoarse = await pairOnce(f, row, { ...pair, ip: nextIp() });
  assert.deepEqual(workerMismatches(overCoarse.edgeAnswer, overCoarse.referenceAnswer), []);
  assert.equal(overCoarse.edgeAnswer.status, 429);
  f.rows.push({ stage: "S4", id: "ingress-coarse-scaled", pairs: 101 });
});

// ---------------------------------------------------------------------------
// S9: the golden community/daily read through the edge (EDGE_E2E_GOLDEN)

const execFileAsync = promisify(execFile);

/**
 * The oracle's per-date expectation for the S9 golden (OD-12): the file
 * EDGE_E2E_PER_DATE_EXPECTED names, else for the committed Q-1 golden the
 * expectation `npm run gcp:fastpath:rehearsal` passes, else none (the withheld
 * dates' publications then stay unverified, as in the rehearsal without one).
 */
const PER_DATE_EXPECTED = process.env.EDGE_E2E_PER_DATE_EXPECTED
  ? resolve(process.env.EDGE_E2E_PER_DATE_EXPECTED)
  : GOLDEN === join(WORKER_ROOT, "analytics-v2-test", "golden")
    ? join(WORKER_ROOT, "analytics-v2-test", "golden-q1-node", "per-date-expected.json")
    : null;
// Only the committed Q-1 lane opts into its separately pinned current contract.
// Custom golden inputs retain the historical comparison unless separately reviewed.
const COMPARISON_CONTRACT = GOLDEN === join(WORKER_ROOT, "analytics-v2-test", "golden")
  ? ANALYTICS_V2_Q1_CURRENT_CONTRACT : null;

function familyTable(report) {
  return Object.fromEntries(report.families.map((entry) => [entry.family,
    { expected: entry.expected, compared: entry.compared, equal: entry.equal, diffCount: entry.diffCount }]));
}

/**
 * The Q-2 rehearsal on this commit, with --keep-schema: it seeds a rehearsal
 * schema from the golden (importers, then dist/analytics-refresh.mjs under
 * Node 22 at the golden's clock), reads community/daily from the plain
 * fast-path origin and reports its parity table. Its importers need a newer
 * node:sqlite than the image runtime has, so the rehearsal runs under
 * EDGE_E2E_REHEARSAL_NODE (default: `node` on PATH) and keeps this process's
 * Node 22 for its refresh and origin, as it does when run by hand.
 */
async function seededRehearsal() {
  const node = process.env.EDGE_E2E_REHEARSAL_NODE || "node";
  // The report goes to a file: the rehearsal exits right after writing it,
  // which can cut a piped stdout short on macOS.
  const directory = await mkdtemp(join(tmpdir(), "edge-e2e-rehearsal-"));
  const out = join(directory, "report.json");
  // A line whose code needs a staged (not yet promoted) primary migration
  // rehearses with it applied, as its specs do (K-STAMP's kernel stamps).
  const staged = (await readdir(join(WORKER_ROOT, "postgres", "staged-migrations", "primary")).catch(() => []))
    .filter((name) => /^\d{4}_[a-z][a-z0-9_-]*\.sql$/u.test(name)).sort();
  try {
    await execFileAsync(node,
      [join(WORKER_ROOT, "scripts", "gcp-fastpath-rehearsal.mjs"), "--golden", GOLDEN, "--keep-schema", "--out", out,
        ...(PER_DATE_EXPECTED === null ? [] : ["--per-date-expected", PER_DATE_EXPECTED]),
        ...(COMPARISON_CONTRACT === null ? [] : ["--comparison-contract", COMPARISON_CONTRACT]),
        ...staged.flatMap((name) => ["--staged-primary", name])], {
        cwd: WORKER_ROOT, maxBuffer: 256 * 1024 * 1024, timeout: 40 * 60_000,
        env: { PATH: process.env.PATH, HOME: process.env.HOME, PG_TEST_SOCKET: process.env.PG_TEST_SOCKET,
          PG_TEST_PORT: String(PG_TEST_PORT), GCP_FASTPATH_NODE22: process.execPath,
          ...(process.env.PG_TEST_USER ? { PG_TEST_USER: process.env.PG_TEST_USER } : {}),
          ...(process.env.PG_TEST_DATABASE ? { PG_TEST_DATABASE: process.env.PG_TEST_DATABASE } : {}) },
      }).catch(() => undefined);
    return JSON.parse(await readFile(out, "utf8"));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

test("S9 golden: the community/daily read is byte-equal through the edge and reproduces the rehearsal's parity table; "
  + "the live check's write tier completes on the seeded schema at the deploy's origin settings", {
  skip: SKIP || GOLDEN === null, timeout: 3_600_000,
}, async () => {
  const f = await fixture();
  const golden = JSON.parse(await readFile(join(GOLDEN, "community-daily-response.json"), "utf8"));
  const goldenPreview = JSON.parse(await readFile(join(GOLDEN, "preview.json"), "utf8"));
  const manifest = JSON.parse(await readFile(join(GOLDEN, "manifest.json"), "utf8"));
  const currentContract = COMPARISON_CONTRACT === null ? null : await loadQ1CurrentContract({
    goldenDirectory: GOLDEN, perDateExpectedPath: PER_DATE_EXPECTED,
  });
  const rehearsal = await seededRehearsal();
  const kept = Array.isArray(rehearsal.keptSchemas) ? rehearsal.keptSchemas : [];
  let origin = null;
  let instance = null;
  try {
    assert.notEqual(rehearsal.status, "error", JSON.stringify(rehearsal.error ?? null));
    assert.equal(rehearsal.steps.read.status, 200);
    assert.ok(rehearsal.parity?.families, "the rehearsal produced a parity table");
    // The rehearsal keeps its one primary schema and the importers' control
    // schema; there is no deletion-ledger schema (LEAD-SIMP).
    const [schema, controlSchema] = kept;
    assert.equal(kept.length, 2, JSON.stringify(kept));
    assert.match(controlSchema, /^typed_legacy_transfer_rehearsal_ctl_[0-9a-f]{8}$/u);
    assert.equal(kept.some((name) => /ledger/u.test(name)), false, "no ledger schema is created");
    // What scripts/gcp-fastpath-test-deploy.mjs gives an edge-test origin over a
    // seeded schema: the golden's source (without it every typed route of the
    // live write tier answered 503 BACKEND_STORAGE_UNAVAILABLE, 2026-10-01) and
    // env.production's enrollment, accountless and sign-in settings.
    const dump = JSON.parse(await readFile(join(GOLDEN, "dump", "usage-monitor-db.json"), "utf8"));
    const settings = Object.fromEntries([...originSourceEnv(goldenSourceIdentity(dump)), ...edgeTestProductionEnv()]);
    origin = await startOrigin({ socket: f.socket, schema, keys: f.keys, nowMs: manifest.nowMs,
      objects: new Map(), settings });
    const frontEnd = createGoogleFrontEnd({ invoker: f.invoker, verifiers: [EDGE_E2E_VERIFIER], audience: EDGE_E2E_AUDIENCE,
      upstreamOrigin: EDGE_E2E_UPSTREAM_ORIGIN, origin: loopbackOrigin(origin.port) });
    instance = await createEdgeInstance({ ...f.common, mode: "gcp", frontEnd, invokerKeyJson: f.invoker.keyJson });
    const path = `/api/v1/community/daily?from=${golden.from}&to=${golden.to}`;
    const ip = nextIp();
    const answer = await instance.fetch(`${EDGE_E2E_PUBLIC_ORIGIN}${path}`, { ip });
    assert.equal(answer.status, 200, answer.text.slice(0, 300));
    assert.equal(answer.header("cache-control"), rehearsal.steps.read.cacheControl);
    assert.equal(answer.body.length, rehearsal.steps.read.bytes, "the same bytes the rehearsal read directly");
    const [exchange] = frontEnd.exchanges;
    assert.deepEqual(transparencyMismatches(f, answer, exchange), []);
    assert.deepEqual(privacyViolations(f, exchange, { ip }), []);
    const direct = await frontEnd.direct({ path, email: EDGE_E2E_INVOKER, headers: {
      "x-tibotattle-edge-host": "apex", "x-tibotattle-edge-request-id": randomUUID(),
      "x-tibotattle-edge-admission": "v1;public_aggregate_read;allowed" } });
    assert.equal(direct.status, 200);
    assert.ok(answer.body.equals(direct.body), "the edge read equals a direct origin read byte for byte");
    const actualPreview = (await f.base.query(`SELECT preview FROM "${schema}".analytics_v2_preview WHERE id = 1`))
      .rows[0]?.preview ?? null;
    // The rehearsal's own compare: the golden's withheld model dates, held to
    // the per-date expectation when there is one.
    const perDateExpected = PER_DATE_EXPECTED === null ? null
      : perDateExpectationFor(JSON.parse(await readFile(PER_DATE_EXPECTED, "utf8")), manifest);
    const parity = compareAnalyticsV2Parity({ golden, actual: JSON.parse(answer.text), goldenPreview, actualPreview,
      withheldModelDates: withheldModelDatesOf(manifest), perDateExpected, currentContract });
    assert.deepEqual(familyTable(parity), familyTable(rehearsal.parity),
      "the edge read reproduces the rehearsal's parity table on this commit");
    if (perDateExpected !== null) {
      // Fixed comparator families and counters only; never include leaf paths or values.
      assert.equal(parity.unexpectedDiffs, 0, "the edge read equals the golden and its per-date expectation: "
        + JSON.stringify({ families: familyTable(parity) }));
    }
    if (currentContract !== null) {
      assert.deepEqual(parity.currentContract, { id: COMPARISON_CONTRACT, accepted: true });
      assert.equal(rehearsal.comparisonContract, COMPARISON_CONTRACT);
      assert.equal(rehearsal.gates.currentQ1ContractDeclared, true);
      assert.equal(rehearsal.gates.perDateEqual, true);
      assert.equal(rehearsal.status, "pass", "the current Q-1 rehearsal passes every declared gate");
    }
    f.rows.push({ stage: "S9", id: "golden", bytes: answer.body.length,
      sha256: createHash("sha256").update(answer.body).digest("hex"), cacheControl: answer.header("cache-control"),
      unexpectedDiffs: parity.unexpectedDiffs, unexpectedFamilies: parity.unexpectedFamilies,
      families: familyTable(parity), rehearsalStatus: rehearsal.status });

    // The live check's write tier, unchanged, through the same edge: accountless
    // enrollment, ownership and v1.2 authorization, then one shipped-client v1.2
    // sync (capabilities, predecessor, day manifest, upload, activation).
    const writes = [];
    await liveWriteRows({ publicOrigin: EDGE_E2E_PUBLIC_ORIGIN, send: async (id, path, init = {}) => {
      const written = await instance.fetch(`${EDGE_E2E_PUBLIC_ORIGIN}${path}`, { ip: nextIp(), ...init });
      writes.push({ id, path: new URL(path, EDGE_E2E_PUBLIC_ORIGIN).pathname, status: written.status });
      return { answer: written, row: writes.at(-1) };
    } });
    assert.deepEqual(writes.slice(0, 3).map(({ status }) => status), [201, 201, 201]);
    const capabilities = writes.filter(({ path }) => path === "/api/v1/device/sync-capabilities-v1.2");
    assert.ok(capabilities.length >= 1 && capabilities.every(({ status }) => status === 200), JSON.stringify(writes));
    assert.ok(writes.some(({ path, status }) => path === "/api/v1/me/telemetry-v12/domain-activate" && status === 201));
    f.rows.push({ stage: "S9", id: "golden-write-tier", statuses: writes.map(({ id, status }) => [id, status]) });
  } finally {
    await instance?.dispose().catch(() => {});
    await origin?.close().catch(() => {});
    for (const name of [...kept].reverse()) {
      if (/^[a-z_][a-z0-9_]{0,62}$/u.test(name)) await f.base.query(`DROP SCHEMA IF EXISTS "${name}" CASCADE`);
    }
  }
});

// ---------------------------------------------------------------------------
// S9: a published community model-performance head through the edge
//
// This runs after S4, whose admitted model-performance pairs compare with the
// Worker, which publishes no head: the head is written by the store's own
// writer into the main schema and stays (the table is forward-only).

const COMMUNITY_MODEL_PERFORMANCE_PATH = "/api/v1/community/model-performance";
const PUBLIC_MODEL_PERFORMANCE_CACHE = "public, max-age=300";
const PERFORMANCE_SLOT_KEYS = Object.freeze(["1", "7", "30", "all"]
  .flatMap((period) => ["standard", "fast", "ultrafast"].map((speedMode) => `${period}:${speedMode}`)));
const utcDay = (epochMs) => new Date(epochMs).toISOString().slice(0, 10);

let analyticsVite = null;
let analyticsModulesPromise = null;

/** The analytics-v2 store modules as the analytics-v2 gate loads them (the vendored-kernel resolution). */
function analyticsStoreModules() {
  analyticsModulesPromise ??= (async () => {
    analyticsVite = await createServer({
      root: WORKER_ROOT,
      configFile: false,
      plugins: analyticsV2Config.plugins,
      resolve: analyticsV2Config.resolve,
      server: { middlewareMode: true, hmr: false, watch: null },
      appType: "custom",
      logLevel: "silent",
    });
    disposers.push(() => analyticsVite.close());
    const load = (path) => analyticsVite.ssrLoadModule(path);
    return {
      publication: await load("/src/analytics-v2/store-publication.ts"),
      contract: await load("/src/analytics-v2/performance-publication-contract.ts"),
    };
  })();
  return analyticsModulesPromise;
}

/** One pooled point per metric through the contract's own pool and point builder. */
function contractPoint(day, metric, values) {
  return buildCommunityModelPerformancePoint(day, poolPerformanceHistograms([buildPerformanceHistogram(metric, values)]));
}

/** One GET through the edge, held to transparency and S7; returns the answer and its one exchange. */
async function edgeRead(f, path, label) {
  const ip = nextIp();
  const mark = f.frontEnd.mark();
  const answer = await f.edge.fetch(`${EDGE_E2E_PUBLIC_ORIGIN}${path}`, { ip });
  const exchanges = f.frontEnd.since(mark);
  assert.equal(exchanges.length, 1, `${label}: exactly one forwarded exchange`);
  assert.deepEqual(transparencyMismatches(f, answer, exchanges[0]), [], `${label}: transparency`);
  assert.deepEqual(privacyViolations(f, exchanges[0], { ip, hostKind: "apex" }), [], `${label}: S7 privacy`);
  f.allExchanges.push({ exchange: exchanges[0], ip, row: label });
  return { answer, exchange: exchanges[0] };
}

test("S9 model performance: a head the store wrote passes through the edge unchanged (public, max-age=300); "
  + "an unpublished slot is 404 no-store", {
  skip: SKIP, timeout: LONG,
}, async () => {
  const f = await fixture();
  const { publication, contract } = await analyticsStoreModules();
  const nowMs = Date.now();
  const generatedAt = new Date(nowMs).toISOString();
  const end = utcDay(nowMs - DAY_MS);
  const earlier = utcDay(nowMs - 3 * DAY_MS);
  const slot = { period: "30", speedMode: "fast" };
  // A synthetic, content-free publication for one slot: one reviewed model,
  // its points pooled and bounded by the contract (the under-5 rule leaves
  // the later speed day median-only).
  const payload = parseCommunityModelPerformance({
    schemaVersion: COMMUNITY_MODEL_PERFORMANCE_SCHEMA_VERSION,
    methodVersion: COMMUNITY_MODEL_PERFORMANCE_METHOD_VERSION,
    population: "reported_samples",
    approximate: true,
    revision: 1,
    generatedAt,
    period: slot.period,
    interval: "day",
    start: utcDay(nowMs - 30 * DAY_MS),
    end,
    speedMode: slot.speedMode,
    excludedUnknownTurns: 0,
    contributors: 1,
    devices: 1,
    reports: 2,
    models: [{
      provider: "openai_codex",
      modelId: "gpt-5.5",
      turns: 8,
      speedTurns: 8,
      ttftTurns: 5,
      timedResponses: 8,
      toolFreeTurns: 0,
      contributors: 1,
      devices: 1,
      speed: { unit: "tokens_per_second", points: [
        contractPoint(earlier, "speed", [120, 128, 136, 144, 152, 160]),
        contractPoint(end, "speed", [131, 188]),
      ] },
      ttft: { unit: "milliseconds", points: [contractPoint(earlier, "ttft", [700, 800, 900, 1000, 1100])] },
    }],
  });
  const heads = f.t("analytics_v2_published_performance");
  assert.equal((await f.base.query(`SELECT count(*)::int AS n FROM ${heads}`)).rows[0].n, 0, "nothing published yet");
  // SPD-P1's writer, in its own transaction, under the kernel this build stamps.
  const kernelId = await ensurePerformanceFixtureKernel(f.base, { schema: f.schema, index: -1 });
  const client = await f.base.connect();
  try {
    await client.query("BEGIN");
    const written = await publication.writeAnalyticsV2PublishedPerformance(client, {
      schema: `"${f.schema}"`,
      candidates: [{ ...slot, payload, payloadSha256: await contract.analyticsV2PerformanceContentSha256(payload) }],
      releasedAt: generatedAt, seed: 0, kernelId, manifestVersion: 1, runId: randomUUID(),
    });
    await client.query("COMMIT");
    assert.deepEqual(written, { published: [`${slot.period}:${slot.speedMode}`], unchanged: [], deferredEmpty: false });
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
  const stored = (await f.base.query(`SELECT payload::text AS payload FROM ${heads} WHERE period = $1 AND speed_mode = $2`,
    [slot.period, slot.speedMode])).rows[0].payload;

  // The published slot: the origin's 200 reaches the client unchanged, with
  // the one publicly cacheable answer of the route.
  const path = `${COMMUNITY_MODEL_PERFORMANCE_PATH}?period=${slot.period}&speedMode=${slot.speedMode}`;
  const { answer } = await edgeRead(f, path, "S9 model-performance published");
  assert.equal(answer.status, 200, answer.text.slice(0, 300));
  assert.equal(answer.header("cache-control"), PUBLIC_MODEL_PERFORMANCE_CACHE);
  assert.equal(answer.header("content-type"), "application/json; charset=utf-8");
  const served = JSON.parse(answer.text);
  assert.deepEqual(served, JSON.parse(stored), "the edge serves the head the store wrote");
  assert.deepEqual(parseCommunityModelPerformance(served), served);
  assert.equal(served.revision, 1);
  assert.deepEqual(served.models.map(({ provider, modelId }) => [provider, modelId]), [["openai_codex", "gpt-5.5"]]);
  const direct = await f.frontEnd.direct({ path, email: EDGE_E2E_INVOKER, headers: {
    "x-tibotattle-edge-host": "apex", "x-tibotattle-edge-request-id": randomUUID(),
    "x-tibotattle-edge-admission": "v1;public_aggregate_read;allowed" } });
  assert.equal(direct.status, 200);
  assert.equal(direct.headers["cache-control"], PUBLIC_MODEL_PERFORMANCE_CACHE);
  assert.ok(answer.body.equals(direct.body), "the edge read equals a direct origin read byte for byte");

  // An unpublished slot: the origin's 404, no-store, passed through as well.
  const unpublished = await edgeRead(f, `${COMMUNITY_MODEL_PERFORMANCE_PATH}?period=1&speedMode=ultrafast`,
    "S9 model-performance unpublished");
  assert.equal(unpublished.answer.status, 404);
  assert.equal(errorEnvelope(unpublished.answer)?.code, "COMMUNITY_MODEL_PERFORMANCE_UNPUBLISHED");
  assert.equal(unpublished.answer.header("cache-control"), "no-store");
  assert.equal(unpublished.answer.header("retry-after"), null);
  f.rows.push({ stage: "S9", id: "model-performance-head", bytes: answer.body.length,
    cacheControl: answer.header("cache-control"), unpublishedStatus: unpublished.answer.status });
});

// ---------------------------------------------------------------------------
// S5: the shipped performance client through the edge, after the owner's
// activation on the composed production origin's admin host
//
// The edge-test origin composes no admin family (OD-CR-3), so the activation
// (owner decision 2026-10-10, decision 2) runs where it runs in production:
// POST /api/v1/admin/action on a HOST_MODE=production origin from the same
// dist bundle over the same schema, through the Access chokepoint and the
// admin CSRF headers. Its Access JWKS is served by a fetch stub that answers
// only the configured team's certs URL; nothing reaches any network.

const PRODUCTION_RUN_APP_ORIGIN = "https://tibotattle-origin-e12e12e12e-ue.a.run.app";
const PRODUCTION_AUDIENCE = "tibotattle-edge-e2e-origin-audience";
const PRODUCTION_INVOKER = "edge-e2e-production-invoker@synthetic-edge-0.iam.gserviceaccount.com";
const PRODUCTION_BUCKET = "synthetic-edge-e2e-production-bucket";
const PERFORMANCE_GRANT_PATH = "/api/v1/accountless/telemetry-performance-authorization";
const PERFORMANCE_CAPABILITIES_PATH = "/api/v1/device/telemetry/performance/capabilities";
const PERFORMANCE_REPORTS_PATH = "/api/v1/device/telemetry/performance/reports";
const ENVELOPE_KEY_PATH = "/api/v1/envelope-key";
const ADMIN_PERFORMANCE_INTAKE_PATH = "/api/v1/admin/performance-intake";
const REPOSITORY_ROOT = resolve(WORKER_ROOT, "..", "..");
const DIST_REFRESH = join(WORKER_ROOT, "cloud-run", "dist", "analytics-refresh.mjs");
/** State the S5 performance flow leaves for the refresh-and-read test after it. */
const performanceFlow = { production: null, device: null, day: null, reportRevision: null };
let performanceLanePromise = null;

/**
 * The performance flow's own lane: a fresh seeded schema behind its own
 * edge-test origin, Google front end and gcp edge (the same bundle, Access,
 * Sparkle and asset fixtures, and the run's client-key secret), so the
 * refresh Job reads only what this flow wrote. Its exchanges join the run's
 * S7 record. The main schema keeps the other S5 flows' synthetic residue,
 * so the lane keeps the publication's counts (one report, one contributor,
 * one device) exact and independent of those flows and of their order.
 *
 * The lane was first added because the deployable refresh failed over the
 * main schema after the S5 v1.2 flow with ANALYTICS_V2_SOURCE_UNAVAILABLE
 * (2026-10-11). Cause (diagnosed 2026-10-12): seedSchema did not insert the
 * telemetry_usage_correction_runtime row that production always holds, and
 * the effective reader refuses every v1.2 owner without it. seedSchema now
 * inserts it, so the lane is isolation, not a workaround.
 */
function performanceLane() {
  performanceLanePromise ??= (async () => {
    const f = await fixture();
    const schema = `tibotattle_fastpath_edge_e2e_perf_${randomBytes(4).toString("hex")}`;
    await f.base.query(`CREATE SCHEMA "${schema}"`);
    f.created.push(schema);
    const t = await seedSchema(f.base, f.m, schema);
    const origin = await startOrigin({ socket: f.socket, schema, keys: f.keys, objects: new Map() });
    disposers.push(() => origin.close());
    const frontEnd = createGoogleFrontEnd({ invoker: f.invoker, verifiers: [EDGE_E2E_VERIFIER], audience: EDGE_E2E_AUDIENCE,
      upstreamOrigin: EDGE_E2E_UPSTREAM_ORIGIN, origin: loopbackOrigin(origin.port) });
    const edge = await createEdgeInstance({ ...f.common, mode: "gcp", frontEnd, invokerKeyJson: f.invoker.keyJson,
      clientKeySecret: f.clientKeySecret });
    disposers.push(() => edge.dispose());
    return { ...f, schema, t, origin, frontEnd, edge };
  })();
  return performanceLanePromise;
}

test("S5 scoped accountless recovery: deployable refresh and public daily preserve the held day", {
  skip: SKIP, timeout: LONG,
}, async () => {
  const base = await fixture();
  // Isolate this refresh from the other S5 writers in the shared schema.
  const schema = `tibotattle_fastpath_edge_e2e_scoped_${randomBytes(4).toString("hex")}`;
  await base.base.query(`CREATE SCHEMA "${schema}"`);
  base.created.push(schema);
  const t = await seedSchema(base.base, base.m, schema);
  const origin = await startOrigin({ socket: base.socket, schema, keys: base.keys, objects: new Map() });
  disposers.push(() => origin.close());
  const frontEnd = createGoogleFrontEnd({ invoker: base.invoker, verifiers: [EDGE_E2E_VERIFIER],
    audience: EDGE_E2E_AUDIENCE, upstreamOrigin: EDGE_E2E_UPSTREAM_ORIGIN, origin: loopbackOrigin(origin.port) });
  const edge = await createEdgeInstance({ ...base.common, mode: "gcp", frontEnd, invokerKeyJson: base.invoker.keyJson,
    clientKeySecret: base.clientKeySecret });
  disposers.push(() => edge.dispose());
  const f = { ...base, schema, t, origin, frontEnd, edge };
  const { device, laboratory, oldDay, nextDay, preparedDay } = await scopedAccountlessScenario(f,
    new Date(Date.now() - DAY_MS).toISOString().slice(0, 10));
  const sync = () => runTelemetryV12Sync({
    serverBaseUrl: LABORATORY_ORIGIN, deviceAuthorization: device.deviceAuthorization,
    authorization: ACCOUNTLESS_V12_AUTHORIZATION, laboratory: true, days: [oldDay, nextDay],
    readDay: preparedDay, createEnvelope: envelopeFactory(laboratory, LABORATORY_ORIGIN, createTelemetryV12Envelope),
    fetchImpl: laboratory, maxDurationMs: 240_000,
  });
  const refused = await sync();
  assert.equal(refused.failure.code, "history_conflict");
  const hold = await f.base.query(`SELECT to_char(held_through_day,'YYYY-MM-DD') AS day
    FROM ${t("telemetry_v12_activation_holds")} WHERE participant_id=$1`, [device.participantId]);
  assert.deepEqual(hold.rows.map(row => row.day), [oldDay], "the actual re-key is held before retry");
  const recovered = await sync();
  // The client's initial predecessor also includes the current UTC day, which
  // is staged as an empty, still-open day and is not published by the job.
  assert.equal(recovered.daysSynced, 2);
  assert.equal(recovered.daysPending, 1);
  const head = await f.base.query(`SELECT to_char(day.observed_day,'YYYY-MM-DD') AS day
    FROM ${t("telemetry_v12_domain_heads")} head JOIN ${t("telemetry_v12_domain_days")} day
      ON day.generation_id=head.generation_id WHERE head.participant_id=$1 ORDER BY day.observed_day`, [device.participantId]);
  assert.deepEqual(head.rows.map(row => row.day), [nextDay, new Date().toISOString().slice(0, 10)]);
  assert.ok(existsSync(DIST_REFRESH), "run `node cloud-run/build.mjs` first");
  async function refresh() {
    const { stdout } = await execFileAsync(process.execPath, [
      `--max-old-space-size=${REFRESH_JOB_RESOURCES.heapMiB}`, `--max-semi-space-size=${REFRESH_JOB_RESOURCES.semiSpaceMiB}`,
      DIST_REFRESH, "--mode=full", `--now=${new Date().toISOString()}`, `--schema=${schema}`], {
      cwd: join(WORKER_ROOT, "cloud-run"), maxBuffer: 64 * 1024 * 1024, timeout: 15 * 60_000,
      env: { PATH: process.env.PATH, HOME: process.env.HOME, ANALYTICS_V2_TEST_CLOCK: "1",
        PG_TEST_SOCKET: process.env.PG_TEST_SOCKET, PG_TEST_PORT: String(PG_TEST_PORT),
        ...(process.env.PG_TEST_USER ? { PG_TEST_USER: process.env.PG_TEST_USER } : {}),
        ...(process.env.PG_TEST_DATABASE ? { PG_TEST_DATABASE: process.env.PG_TEST_DATABASE } : {}) },
    });
    const receipt = JSON.parse(String(stdout).trim().split("\n").filter(Boolean).at(-1));
    assert.equal(receipt.state, "complete");
    return receipt;
  }
  const published = await refresh();
  assert.ok(published.published.includes(nextDay), "the clean suffix is published");
  assert.deepEqual(published.blocked, []);
  async function readDaily() {
    const { answer } = await edgeRead(f, `/api/v1/community/daily?from=${oldDay}&to=${nextDay}`, "scoped publication");
    assert.equal(answer.status, 200, answer.text.slice(0, 300));
    return JSON.parse(answer.text).days;
  }
  const days = await readDaily();
  assert.deepEqual(days.map(row => [row.day, row.payload.totals.usageEvents]), [[oldDay, 1], [nextDay, 1]],
    "the held replacement does not duplicate the retained legacy occurrence");
  const repeat = await refresh();
  assert.deepEqual(repeat.published, []);
  assert.deepEqual(await readDaily(), days, "repeat refresh preserves the published heads and counts");
});

const base64UrlJson = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");

/** A signed-shape synthetic ID token; Cloud Run's front end replaces the signature. */
function productionFrontEndToken(email) {
  const now = Math.floor(Date.now() / 1000);
  return `Bearer ${base64UrlJson({ alg: "RS256", kid: "0".repeat(40), typ: "JWT" })}.${base64UrlJson({
    aud: PRODUCTION_AUDIENCE, azp: "100000000000000000000", email, email_verified: true, exp: now + 3_000,
    iat: now - 60, iss: "https://accounts.google.com", sub: "100000000000000000000" })}.SIGNATURE_REMOVED_BY_GOOGLE`;
}

/** One HTTP exchange with the production origin as Cloud Run's front end delivers it. */
function productionSend(port, { method = "GET", path, hostKind, headers = {}, body }) {
  return new Promise((resolveSend, reject) => {
    const request = http.request({ host: "127.0.0.1", port, method, path, agent: false, headers: {
      host: new URL(PRODUCTION_RUN_APP_ORIGIN).host,
      "x-serverless-authorization": productionFrontEndToken(PRODUCTION_INVOKER),
      "x-tibotattle-edge-host": hostKind,
      "x-tibotattle-edge-request-id": randomUUID(),
      ...headers,
    } });
    const timer = setTimeout(() => request.destroy(new Error(`no answer: ${method} ${path}`)), 30_000);
    request.on("error", (error) => { clearTimeout(timer); reject(error); });
    request.on("response", (response) => {
      const chunks = [];
      response.on("data", (chunk) => chunks.push(chunk));
      response.on("end", () => {
        clearTimeout(timer);
        resolveSend({ status: response.statusCode, headers: response.headers, text: Buffer.concat(chunks).toString("utf8") });
      });
    });
    request.end(body);
  });
}

/** Runs `work` with `environment` in process.env, restoring every name it or the origin harness touches. */
async function withProductionEnvironment(environment, work) {
  const names = [...new Set([...RUNTIME_ENVIRONMENT_NAMES, ...Object.keys(environment)])];
  const saved = new Map(names.map((name) => [name, process.env[name]]));
  for (const name of RUNTIME_ENVIRONMENT_NAMES) delete process.env[name];
  for (const [name, value] of Object.entries(environment)) process.env[name] = value;
  try {
    return await work();
  } finally {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

/**
 * A HOST_MODE=production origin from cloud-run/dist/server.mjs over the E12
 * schema, with the owner's Access fixture: `act(body)` posts an admin action
 * and `read(path)` an admin read, each with a fresh Access assertion of the
 * pinned owner verified against the stubbed team JWKS.
 */
async function startProductionAdminOrigin(f, { createOriginCatalogBinding } = {}) {
  serverModule ??= await import(pathToFileURL(DIST_SERVER).href);
  const configuration = await vite.ssrLoadModule("/cloud-run/postgres-production-configuration.mjs");
  const runtimeSchema = await vite.ssrLoadModule("/src/postgres-runtime-schema.ts");
  const activation = await vite.ssrLoadModule("/src/postgres-telemetry-runtime-activation.ts");
  const vars = configuration.PRODUCTION_VARS;
  const port = await freePort();
  const pools = [];
  const lines = [];
  const objects = new Map();
  const env = {
    HOST_MODE: "production",
    HOST: "127.0.0.1",
    PORT: String(port),
    K_SERVICE: "tibotattle-origin",
    HOST_ORIGIN: PRODUCTION_RUN_APP_ORIGIN,
    PUBLIC_ORIGIN: configuration.PRODUCTION_PUBLIC_ORIGIN,
    EDGE_ORIGIN_MODE: "cloudflare-worker-iam",
    EDGE_ORIGIN_AUDIENCE: PRODUCTION_AUDIENCE,
    EDGE_INVOKER_SERVICE_ACCOUNT: PRODUCTION_INVOKER,
    EDGE_ORIGIN_VERIFIER_SERVICE_ACCOUNTS: EDGE_E2E_VERIFIER,
    DEPLOYMENT_SOURCE_COMMIT: EDGE_E2E_SOURCE_COMMIT,
    TELEMETRY_STORAGE_NAMESPACE: NAMESPACE,
    PRIMARY_INSTANCE_CONNECTION_NAME: "synthetic-project:us-east1:synthetic-edge-e2e-production",
    PRIMARY_DATABASE: process.env.PG_TEST_DATABASE || "postgres",
    PRIMARY_SCHEMA: f.schema,
    POSTGRES_IAM_USER: "synthetic-edge-e2e-production@synthetic.iam",
    GCS_BUCKET_NAME: PRODUCTION_BUCKET,
    GCS_QUARANTINE_BUCKET_HISTORY_PROOF: JSON.stringify({ bucket: PRODUCTION_BUCKET,
      bucketGeneration: "1700000000000001", bucketMetageneration: "1", softDeleteRetentionDurationSeconds: "0" }),
    ENVELOPE_PUBLIC_JWK: f.keys.publicText,
    ENVELOPE_PRIVATE_JWK: f.keys.privateText,
    IDENTITY_LINK_SECRET: randomBytes(32).toString("hex"),
    POSTGRES_RATE_LIMIT_SECRET: randomBytes(32).toString("hex"),
  };
  const sigterm = process.listeners("SIGTERM");
  const sigint = process.listeners("SIGINT");
  const { runtime, close } = await withProductionEnvironment(env, async () => {
    const created = await serverModule.createRuntime({
      dependencies: {
        createOriginCatalogBinding,
        createConnector: () => ({ close() {} }),
        async createIamPool(options) {
          const pool = new pg.Pool(poolOptions(f.socket, options.max ?? 3, `edge-e2e-production-${options.role}`));
          pool.on("error", () => {});
          pools.push(pool);
          return pool;
        },
        async createGoogleAccessTokenProvider() { return async () => "synthetic-access-token"; },
        createGcsQuarantineObjectStore: () => ({
          async head(key) { return objects.has(key) ? { key } : null; },
          async put(key, value) { objects.set(key, value); },
          async delete(key) { objects.delete(key); },
        }),
        logger: (line) => { lines.push(line); },
      },
    });
    return { runtime: created, close: await serverModule.serve(created) };
  });
  assert.equal(runtime.hostMode, "production");
  // The owner's Access application token, signed by one synthetic key whose
  // JWKS only the stub serves.
  const pair = await webcrypto.subtle.generateKey({ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048,
    publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["sign", "verify"]);
  const kid = `synthetic-access-${randomBytes(6).toString("hex")}`;
  const jwks = JSON.stringify({ keys: [{ ...await webcrypto.subtle.exportKey("jwk", pair.publicKey), kid,
    alg: "RS256", use: "sig" }] });
  const certsUrl = `https://${vars.ACCESS_TEAM_DOMAIN}/cdn-cgi/access/certs`;
  const fetched = [];
  const assertion = async () => {
    const now = Math.floor(Date.now() / 1000);
    const head = base64UrlJson({ alg: "RS256", kid, typ: "JWT" });
    const claims = base64UrlJson({ aud: [vars.ACCESS_AUD], email: vars.ACCESS_ADMIN_EMAIL, exp: now + 600,
      iat: now - 5, nbf: now - 5, iss: `https://${vars.ACCESS_TEAM_DOMAIN}`, sub: randomUUID(), type: "app" });
    const signature = await webcrypto.subtle.sign("RSASSA-PKCS1-v1_5", pair.privateKey,
      new TextEncoder().encode(`${head}.${claims}`));
    return `${head}.${claims}.${Buffer.from(signature).toString("base64url")}`;
  };
  const withAccessKeys = async (work) => {
    const stub = mock.method(globalThis, "fetch", async (input) => {
      const url = String(input instanceof Request ? input.url : input);
      fetched.push(url);
      if (url !== certsUrl) throw new TypeError("network access refused in this spec");
      return new Response(jwks, { status: 200, headers: { "content-type": "application/json" } });
    });
    try {
      return await work();
    } finally {
      stub.mock.restore();
    }
  };
  const adminHeaders = async () => ({ "cf-access-jwt-assertion": await assertion() });
  const production = {
    port,
    catalogBinding: runtime.catalogBinding,
    lines,
    fetched,
    certsUrl,
    ownerEmail: vars.ACCESS_ADMIN_EMAIL,
    historySha256: await activation.postgresRuntimeMigrationHistorySha256(runtimeSchema.POSTGRES_RUNTIME_MIGRATIONS.primary),
    act: (body) => withAccessKeys(async () => productionSend(port, { method: "POST", path: "/api/v1/admin/action",
      hostKind: "admin", body, headers: { ...await adminHeaders(), "content-type": "application/json",
        origin: configuration.PRODUCTION_ADMIN_ORIGIN, "sec-fetch-site": "same-origin", "x-usage-monitor-admin": "1" } })),
    read: (path) => withAccessKeys(async () => productionSend(port, { path, hostKind: "admin",
      headers: await adminHeaders() })),
    async close() {
      await close().catch(() => {});
      for (const pool of pools) await pool.end().catch(() => {});
      for (const listener of process.listeners("SIGTERM")) {
        if (!sigterm.includes(listener)) process.removeListener("SIGTERM", listener);
      }
      for (const listener of process.listeners("SIGINT")) {
        if (!sigint.includes(listener)) process.removeListener("SIGINT", listener);
      }
    },
  };
  disposers.push(() => production.close());
  return production;
}

/**
 * The exact grant body of this line's shipped client composition
 * (apps/local/accountless-contribution.js PERFORMANCE_AUTHORIZATION), read
 * from its source: the frozen literal, string values only.
 */
async function shippedPerformanceGrantBody() {
  const source = await readFile(join(REPOSITORY_ROOT, "apps", "local", "accountless-contribution.js"), "utf8");
  const literal = /const PERFORMANCE_AUTHORIZATION = Object\.freeze\(\{\n((?:  [a-zA-Z]+: "[^"\n]+",\n)+)\}\);/u
    .exec(source);
  assert.ok(literal, "apps/local/accountless-contribution.js names a literal PERFORMANCE_AUTHORIZATION");
  return Object.freeze(Object.fromEntries([...literal[1].matchAll(/^ {2}([a-zA-Z]+): "([^"\n]+)",$/gmu)]
    .map((match) => [match[1], match[2]])));
}

/** Every captured production-origin line carries none of the device's identifiers or bodies. */
function assertProductionLinesClean(production, secrets) {
  for (const line of production.lines) {
    for (const secret of secrets) assert.ok(!line.includes(secret), "a production origin line carries an identifier");
    for (const marker of ["um_device_", "ciphertext", "wrappedKey", "reportRevision", "fieldDictionaryVersion"]) {
      assert.ok(!line.includes(marker), `a production origin line carries ${marker}`);
    }
  }
}

test("S5 performance flow: the shipped client is granted through the edge (201, echo), reads a 2026-09-29.1 "
  + "capability, reports 202 and re-runs idempotently, after the owner's activation on the admin host", {
  skip: SKIP, timeout: LONG,
}, async () => {
  const f = await performanceLane();
  const runtimeRow = async () => (await f.base.query(`SELECT state, policy_revision
    FROM ${f.t("telemetry_performance_runtime")}`)).rows;
  assert.deepEqual(await runtimeRow(), [{ state: "staged", policy_revision: 1 }], "staged until the owner acts");
  const refusalTotal = async () => (await f.base.query(`SELECT coalesce(sum(refusals), 0)::int AS n
    FROM ${f.t("telemetry_performance_refusal_counts")}`)).rows[0].n;

  // Decision 2: the owner's activation, on the production origin's admin host.
  const production = await startProductionAdminOrigin(f);
  performanceFlow.production = production;
  const idempotencyKey = randomUUID();
  const activated = await production.act(JSON.stringify({
    action: "run_maintenance",
    telemetryRuntimeActivation: {
      confirmation: "activate_telemetry_performance_runtime",
      deployment: { historySha256: production.historySha256, sourceCommit: EDGE_E2E_SOURCE_COMMIT },
      expectedRevision: 1,
      idempotencyKey,
      target: "performance",
    },
  }));
  assert.equal(activated.status, 200, activated.text.slice(0, 300));
  assert.equal(activated.headers["cache-control"], "no-store");
  assert.deepEqual({ ...JSON.parse(activated.text).result }, {
    task: "telemetry_runtime_activation", operationId: idempotencyKey, target: "performance", state: "active",
    fromRevision: 1, toRevision: 2, revision: 2, replayed: false, reconciled: false,
  });
  assert.deepEqual(await runtimeRow(), [{ state: "active", policy_revision: 2 }]);
  assert.ok(production.fetched.length >= 1 && production.fetched.every((url) => url === production.certsUrl),
    "the chokepoint fetched only the Access certs URL");
  const refusalsBefore = await refusalTotal();

  // A 0.1.27/0.1.28 device: enrolled and owned through the edge, with a v20
  // v1.2 day manifest as its newest evidence (decision 3, GATE-Q 2: v19 or
  // higher maps to 2026-09-29.1).
  const log = [];
  const fetchImpl = edgeClientFetch(f, { log });
  const device = await accountlessEnroll(f, fetchImpl, EDGE_E2E_PUBLIC_ORIGIN);
  const day = utcDay(Date.now() - DAY_MS);
  await seedPerformanceV12DayManifest(f.base, { schema: f.schema, owner: device, chunkDay: day,
    parserVersion: "unified-rollout-typed-v20" });
  assert.equal(PERFORMANCE_FIELD_DICTIONARY_VERSION, PERFORMANCE_DICTIONARY_2026_09_29,
    "this line's shipped client emits 2026-09-29.1");

  // The composition's grant step (accountless-contribution.js readAuthorization):
  // the exact v1 body, 200 or 201, and an echo with the same keys and values.
  const shippedBody = await shippedPerformanceGrantBody();
  assert.deepEqual(Object.keys(shippedBody), ["schemaVersion", "policyVersion", "authorizationBasis"]);
  assert.equal(shippedBody.schemaVersion, "accountless-performance-owner-v1", "this line's client sends grant v1");
  const grant = await fetchImpl(new URL(PERFORMANCE_GRANT_PATH, EDGE_E2E_PUBLIC_ORIGIN).href, {
    method: "POST", cache: "no-store", credentials: "omit", redirect: "error",
    headers: { Accept: "application/json", "Content-Type": "application/json", Authorization: device.deviceAuthorization },
    body: JSON.stringify(shippedBody),
  });
  assert.equal(grant.status, 201);
  assert.equal(grant.headers.get("cache-control"), "no-store");
  const grantText = await grant.text();
  assert.equal(grantText, JSON.stringify(shippedBody), "the origin echoes the exact body");
  const stored = (await f.base.query(`SELECT schema_version, field_dictionary_version, dictionary_basis, state
      FROM ${f.t("accountless_telemetry_performance_authorizations")} WHERE participant_id = $1`,
  [device.participantId])).rows;
  assert.deepEqual(stored, [{ schema_version: "accountless-performance-owner-v1",
    field_dictionary_version: PERFORMANCE_DICTIONARY_2026_09_29, dictionary_basis: "v12_parser_inference",
    state: "active" }]);

  // This line's shipped transport over the edge: capability, envelope key,
  // the encrypted report, then the same day again.
  const capabilities = [];
  const receipts = [];
  const observed = async (input, init = {}) => {
    const response = await fetchImpl(input, init);
    const path = new URL(String(input)).pathname;
    if (path === PERFORMANCE_CAPABILITIES_PATH && response.status === 200) capabilities.push(await response.clone().json());
    if (path === PERFORMANCE_REPORTS_PATH && init.method === "POST") {
      receipts.push({ status: response.status, replayed: response.headers.get("idempotency-replayed"),
        body: response.status === 202 ? await response.clone().json() : null });
    }
    return response;
  };
  const readEnvelopeKey = async () => {
    const response = await observed(new URL(ENVELOPE_KEY_PATH, EDGE_E2E_PUBLIC_ORIGIN).href, {
      method: "GET", headers: { Accept: "application/json" } });
    assert.equal(response.status, 200);
    const value = await response.json();
    assert.equal(value.keyId, KEY_ID);
    return { keyId: value.keyId, publicJwk: value.publicJwk };
  };
  const records = [syntheticPerformanceRecord({ day, fieldDictionaryVersion: PERFORMANCE_DICTIONARY_2026_09_29 })];
  let state = null;
  const transport = createTelemetryPerformanceClient({
    origin: EDGE_E2E_PUBLIC_ORIGIN,
    fetchImpl: observed,
    readAuthorization: async () => device.deviceAuthorization,
    readPreparedDay: async ({ day: selectedDay }) => prepareTelemetryPerformanceDay({
      records, day: selectedDay, sourceGeneration: "timing:synthetic-edge-e2e-1",
      sourceDigest: sha256Hex(`synthetic-edge-e2e-performance:${selectedDay}`), sourceRevision: 1,
      parserVersion: "unified-rollout-typed-v20" }),
    readState: async () => state,
    saveState: async (value) => { state = value; },
    createEnvelope: async ({ report }) => createTelemetryPerformanceEnvelope({ report, ...await readEnvelopeKey() }),
    sync: runTelemetryPerformanceSync,
  });
  const firstRun = await transport.runDay({ day, nowEpoch: Date.now() });
  assert.equal(firstRun.status, "succeeded", JSON.stringify(firstRun.state?.lastOutcome ?? null));
  assert.equal(firstRun.state.lastOutcome.code, "accepted");
  assert.equal(firstRun.state.cursorDay, day);
  assert.equal(capabilities.length, 1);
  assert.equal(capabilities[0].requiredConsent.fieldDictionaryVersion, PERFORMANCE_DICTIONARY_2026_09_29,
    "the capability names the dictionary the grant inferred");
  assert.equal(capabilities[0].lifecycle, "accepted");
  assert.deepEqual(receipts.map(({ status, replayed }) => [status, replayed]), [[202, null]]);
  assert.equal(receipts[0].body.status, "accepted");
  assert.equal(receipts[0].body.reportRevision, firstRun.reportRevision);
  // The next pass re-sends the same day: answered idempotently, nothing new stored.
  const secondRun = await transport.runDay({ day, nowEpoch: Date.now() });
  assert.equal(secondRun.status, "succeeded");
  assert.equal(secondRun.reportRevision, firstRun.reportRevision);
  assert.deepEqual([receipts[1].status, receipts[1].replayed, receipts[1].body.status, receipts[1].body.replayed],
    [202, "true", "idempotent", true]);
  const counts = (await f.base.query(`SELECT
      (SELECT count(*)::int FROM ${f.t("telemetry_performance_reports")} WHERE participant_id = $1) AS reports,
      (SELECT count(*)::int FROM ${f.t("telemetry_performance_receipts")} WHERE participant_id = $1) AS receipts`,
  [device.participantId])).rows[0];
  assert.deepEqual(counts, { reports: 1, receipts: 1 });
  assert.equal(await refusalTotal(), refusalsBefore, "the shipped client met no refusal");

  // Every exchange of the flow went through the edge, once each, transparent and S7-clean.
  assert.deepEqual(log.filter(({ path }) => path.startsWith("/api/v1/device/telemetry/performance")
    || path === PERFORMANCE_GRANT_PATH || path === ENVELOPE_KEY_PATH).map(({ method, path, status }) => `${method} ${path} ${status}`), [
    `POST ${PERFORMANCE_GRANT_PATH} 201`,
    `GET ${PERFORMANCE_CAPABILITIES_PATH} 200`,
    `GET ${ENVELOPE_KEY_PATH} 200`,
    `POST ${PERFORMANCE_REPORTS_PATH} 202`,
    `GET ${PERFORMANCE_CAPABILITIES_PATH} 200`,
    `GET ${ENVELOPE_KEY_PATH} 200`,
    `POST ${PERFORMANCE_REPORTS_PATH} 202`,
  ]);
  assertProductionLinesClean(production, [device.deviceId, device.participantId, device.secret.toString("base64url"),
    firstRun.reportRevision]);
  Object.assign(performanceFlow, { device, day, reportRevision: firstRun.reportRevision });
  f.rows.push({ stage: "S5", id: "performance-shipped-client", exchanges: log.length,
    statuses: log.map(({ path, status }) => [path, status]) });
});

test("S5 performance publication: the deployable refresh Job publishes all 12 slots, the admin performance-intake "
  + "route reads its run (RUN_PERFORMANCE_KEYS), and the edge serves the published slot", {
  skip: SKIP, timeout: LONG,
}, async () => {
  const f = await performanceLane();
  const { production, device, day } = performanceFlow;
  assert.ok(production !== null && device !== null, "the S5 performance flow ran first");
  assert.ok(existsSync(DIST_REFRESH), "run `node cloud-run/build.mjs` first");
  // cloud-run/dist/analytics-refresh.mjs under the image runtime with the
  // deployed Job's standard heap (as the rehearsal runs it), over this schema
  // at the current instant.
  const nowIso = new Date().toISOString();
  let stdout = "";
  let exitCode = 0;
  try {
    ({ stdout } = await execFileAsync(process.execPath, [
      `--max-old-space-size=${REFRESH_JOB_RESOURCES.heapMiB}`, `--max-semi-space-size=${REFRESH_JOB_RESOURCES.semiSpaceMiB}`,
      DIST_REFRESH, "--mode=full", `--now=${nowIso}`, `--schema=${f.schema}`], {
      cwd: join(WORKER_ROOT, "cloud-run"), maxBuffer: 64 * 1024 * 1024, timeout: 15 * 60_000,
      env: { PATH: process.env.PATH, HOME: process.env.HOME, ANALYTICS_V2_TEST_CLOCK: "1",
        PG_TEST_SOCKET: process.env.PG_TEST_SOCKET, PG_TEST_PORT: String(PG_TEST_PORT),
        ...(process.env.PG_TEST_USER ? { PG_TEST_USER: process.env.PG_TEST_USER } : {}),
        ...(process.env.PG_TEST_DATABASE ? { PG_TEST_DATABASE: process.env.PG_TEST_DATABASE } : {}) },
    }));
  } catch (error) {
    stdout = String(error.stdout ?? "");
    exitCode = typeof error.code === "number" ? error.code : 1;
    assert.fail(`analytics-refresh exited ${exitCode}: ${String(error.stderr ?? "").trim().split("\n").at(-1)
      ?.slice(0, 300)}`);
  }
  const receipt = JSON.parse(String(stdout).trim().split("\n").filter(Boolean).at(-1));
  assert.equal(receipt.state, "complete", JSON.stringify(receipt.state));
  assert.equal(receipt.performance.reports, 1);
  assert.equal(receipt.performance.withheld, null);
  assert.equal(receipt.performance.deferredEmpty, false);
  // The first run with an included record publishes all twelve slots (GATE-Q 12).
  assert.deepEqual(receipt.performance.published, PERFORMANCE_SLOT_KEYS);
  const runRow = (await f.base.query(`SELECT publication -> 'performance' AS performance
      FROM ${f.t("analytics_v2_runs")} WHERE run_id = $1::uuid`, [receipt.runId])).rows[0];
  assert.deepEqual(Object.keys(runRow.performance).sort(), ["deferredEmpty", "published", "unchanged", "withheld"]);

  // GET /api/v1/admin/performance-intake on the production admin host reads that run.
  const intakeAnswer = await production.read(ADMIN_PERFORMANCE_INTAKE_PATH);
  assert.equal(intakeAnswer.status, 200, intakeAnswer.text.slice(0, 300));
  assert.equal(intakeAnswer.headers["cache-control"], "no-store");
  const intake = JSON.parse(intakeAnswer.text);
  assert.equal(intake.schemaVersion, "admin-performance-intake-v0.1");
  assert.deepEqual(intake.deployment, { sourceCommit: EDGE_E2E_SOURCE_COMMIT, historySha256: production.historySha256 });
  assert.deepEqual([intake.runtime.state, intake.runtime.policyRevision], ["active", 2]);
  assert.deepEqual(Object.keys(intake.publication.lastRun).sort(),
    ["deferredEmpty", "finishedAt", "published", "unchanged", "withheld"]);
  assert.deepEqual({ ...intake.publication.lastRun, finishedAt: undefined }, {
    finishedAt: undefined, published: PERFORMANCE_SLOT_KEYS, unchanged: [], withheld: null, deferredEmpty: false });
  assert.deepEqual(intake.publication.slots.map(({ period, speedMode }) => `${period}:${speedMode}`),
    PERFORMANCE_SLOT_KEYS);
  assert.ok(intake.publication.slots.every(({ end }) => end === utcDay(Date.parse(nowIso) - DAY_MS)));
  assert.deepEqual(intake.grants.activeByDictionary, [{ fieldDictionaryVersion: PERFORMANCE_DICTIONARY_2026_09_29,
    dictionaryBasis: "v12_parser_inference", devices: 1 }]);
  assert.equal(intake.reports.current, 1);
  assert.equal(intake.reports.latestReportDay, day);
  for (const secret of [device.deviceId, device.participantId]) {
    assert.ok(!intakeAnswer.text.includes(secret), "the admin view carries no identifier");
  }

  // The refreshed slot through the edge: the origin's public 200, unchanged,
  // with the device's day and model.
  const { answer } = await edgeRead(f, `${COMMUNITY_MODEL_PERFORMANCE_PATH}?period=7&speedMode=standard`,
    "S5 model-performance after the refresh");
  assert.equal(answer.status, 200, answer.text.slice(0, 300));
  assert.equal(answer.header("cache-control"), PUBLIC_MODEL_PERFORMANCE_CACHE);
  const served = parseCommunityModelPerformance(JSON.parse(answer.text));
  assert.deepEqual([served.period, served.speedMode, served.end], ["7", "standard", utcDay(Date.parse(nowIso) - DAY_MS)]);
  assert.deepEqual(served.models.map(({ provider, modelId }) => [provider, modelId]), [["openai_codex", "gpt-5.5"]]);
  assert.deepEqual([served.contributors, served.devices, served.reports], [1, 1, 1]);
  assert.ok(served.models[0].speed.points.some((point) => point.day === day));
  assertProductionLinesClean(production, [device.deviceId, device.participantId, device.secret.toString("base64url")]);
  f.rows.push({ stage: "S5", id: "performance-refresh-admin-intake", published: receipt.performance.published.length,
    adminStatus: intakeAnswer.status, publicStatus: answer.status });
});

// A separate schema keeps these staged pins out of the performance and
// publication fixtures. The compiled production host composes both intake
// and classification. Only its trust list comes from the local test signer.
async function signedCatalogLane() {
  const shared = await fixture();
  const schema = `tibotattle_edge_e2e_catalog_${randomBytes(4).toString("hex")}`;
  await shared.base.query(`CREATE SCHEMA "${schema}"`);
  shared.created.push(schema);
  const t = await seedSchema(shared.base, shared.m, schema);
  const f = { ...shared, schema, t };
  const { catalogE2eSequence, CATALOG_E2E_MODEL } = await import("../scripts/catalog-e2e-fixtures.mjs");
  const { trustedKeys, envelopes } = await catalogE2eSequence();
  const { createOriginCatalogBinding, originCatalogPoolRead } =
    await vite.ssrLoadModule("/src/analytics-v2/origin-catalog-binding.ts");
  const { PRODUCTION_PUBLIC_ORIGIN: publicOrigin } =
    await vite.ssrLoadModule("/cloud-run/postgres-production-configuration.mjs");
  const production = await startProductionAdminOrigin(f, {
    createOriginCatalogBinding(options) {
      assert.equal(options.schema, schema);
      assert.equal(options.channel, "production");
      const read = originCatalogPoolRead({ pool: options.pool, schema, trustedKeys });
      return createOriginCatalogBinding({ read, clock: options.clock });
    },
  });
  const binding = production.catalogBinding;
  assert.equal(binding.snapshot().effectiveVersion, 1);
  const invoker = createSyntheticServiceAccountKey(PRODUCTION_INVOKER);
  const frontEnd = createGoogleFrontEnd({
    invoker, verifiers: [EDGE_E2E_VERIFIER], audience: PRODUCTION_AUDIENCE, upstreamOrigin: PRODUCTION_RUN_APP_ORIGIN,
    origin: { ...loopbackOrigin(production.port), host: new URL(PRODUCTION_RUN_APP_ORIGIN).host },
  });
  const edge = await createEdgeInstance({ ...f.common, mode: "gcp", frontEnd, invokerKeyJson: invoker.keyJson,
    clientKeySecret: f.clientKeySecret, overrides: {
      PUBLIC_ORIGIN: publicOrigin, EDGE_UPSTREAM_ORIGIN: PRODUCTION_RUN_APP_ORIGIN,
      EDGE_ORIGIN_AUDIENCE: PRODUCTION_AUDIENCE, EDGE_INVOKER_SERVICE_ACCOUNT: PRODUCTION_INVOKER,
    } });
  disposers.push(() => edge.dispose());
  return { ...f, edge, frontEnd, invoker, publicOrigin, production, binding, trustedKeys, envelopes, model: CATALOG_E2E_MODEL };
}

async function checkSignedRelabel(isAccountless) {
  const f = await signedCatalogLane();
  const { model, publicOrigin, production, binding, trustedKeys, envelopes } = f;
  const opsPath = pathToFileURL(join(WORKER_ROOT, "cloud-run", "dist", "catalog-manifest-ops.mjs")).href;
  const parser = "synthetic-edge-e2e-signed-relabel";
  const day = new Date().toISOString().slice(0, 10);
  let corrected = false;
  const readDay = () => {
    const prepared = makeV12Day(day, 1, parser);
    const chunk = prepared.chunks[0];
    Object.assign(chunk.records[0], corrected
      ? { provider: "openai_codex", modelId: model }
      : { provider: "unknown", modelId: "unknown" });
    chunk.chunkDigest = sha256Hex(Buffer.from(canonicalTelemetryV12Json(chunk.records)));
    prepared.manifest.chunks[0].chunkDigest = chunk.chunkDigest;
    prepared.manifest.manifestDigest = sha256Hex(telemetryV12DayManifestDigestInput(prepared.manifest));
    chunk.manifestDigest = prepared.manifest.manifestDigest;
    return prepared;
  };
  const log = [];
  const fetchImpl = edgeClientFetch(f, { log });
  let owner;
  if (isAccountless) {
    owner = await accountlessEnroll(f, fetchImpl, publicOrigin);
    const granted = await post(fetchImpl, publicOrigin, "/api/v1/accountless/telemetry-v1.2-authorization",
      ACCOUNTLESS_V12_AUTHORIZATION, { authorization: owner.deviceAuthorization });
    assert.equal(granted.status, 201);
    assert.deepEqual(await granted.json(), ACCOUNTLESS_V12_AUTHORIZATION);
  } else {
    owner = await socialOwner(f, {
      participantId: `synthetic-edge-signed-relabel-${randomBytes(4).toString("hex")}`,
      pairingConsent: { consentVersion: "ongoing-privacy-safe-telemetry-v0.1",
        transportConsentVersion: "ongoing-privacy-safe-telemetry-v1.2" },
    });
    const consent = await post(fetchImpl, publicOrigin, "/api/v1/me/device-telemetry-v12-consents",
      { deviceId: owner.deviceId, consent: telemetryV12RequiredConsent(), ongoingUpload: true }, { ...browserHeaders(owner), origin: publicOrigin });
    assert.equal(consent.status, 201);
  }
  const sync = () => runTelemetryV12Sync({
    serverBaseUrl: publicOrigin, deviceAuthorization: owner.deviceAuthorization,
    ...(isAccountless ? { authorization: ACCOUNTLESS_V12_AUTHORIZATION, production: true }
                       : { consent: telemetryV12RequiredConsent() }),
    days: [day], readDay,
    createEnvelope: envelopeFactory(fetchImpl, publicOrigin, createTelemetryV12Envelope),
    fetchImpl, maxDurationMs: 240_000,
  });
  const first = await sync();
  assert.equal(first.status, "complete", first.failure?.code);
  const initial = await v12Counts(f, owner.participantId);
  assert.deepEqual(initial, { chunks: 1, domains: 1, head: 1 });
  const linkRows = async () => (await f.base.query(`SELECT method_version,kind,after_record_json,owner_revision::text,authority_epoch::text
    FROM ${f.t("telemetry_classification_correction_links")} WHERE participant_id=$1 ORDER BY id`,
  [owner.participantId])).rows;
  const journal = async () => (await f.base.query(`SELECT count(*)::integer AS n
    FROM ${f.t("storage_ingestion_changes")} WHERE owner_digest=(
      SELECT owner_digest FROM ${f.t("storage_v11_owner_links")} WHERE participant_id=$1)`,
  [owner.participantId])).rows[0].n;
  const { readOwnerOccurrences } = await vite.ssrLoadModule("/src/analytics-v2/occurrence-source.ts");
  const ownerDigest = (await f.base.query(`SELECT owner_digest FROM ${f.t("storage_v11_owner_links")}
    WHERE participant_id=$1`, [owner.participantId])).rows[0].owner_digest;
  const evidence = () => readOwnerOccurrences({ pool: f.base, schema: f.schema, nowMs: Date.now() },
    { ownerDigest, fromDay: day, throughDay: day, stream: "usage" });
  const oldEvidence = await evidence();
  assert.equal(oldEvidence.get(day)?.length, 1);
  const oldJournal = await journal();
  assert.equal((await f.base.query(`SELECT 1 FROM ${f.t("analytics_owner_state")} WHERE owner_digest=$1`, [ownerDigest])).rowCount, 0);
  const ownerHead = async () => (await f.base.query(`SELECT h.revision::text,h.authority_epoch::text,h.state,h.seeded_partial
    FROM ${f.t("storage_owner_revisions")} h JOIN ${f.t("storage_source_state")} s ON h.source_id=s.source_id AND s.singleton=1
    WHERE h.owner_digest=$1`, [ownerDigest])).rows;
  const beforeHead = await ownerHead();
  assert.deepEqual(beforeHead, [{ revision: "1", authority_epoch: "1", state: "active", seeded_partial: false }]);
  assert.deepEqual(await linkRows(), []);
  const context = { schema: f.schema, target: null, channel: "staging", trustedKeys };
  const pin = async version => {
    const mod = await import(opsPath + "?pin=" + version + "-" + randomUUID());
    const ops = await mod.loadCatalogOperationsModule();
    const input = { ...context, nowMs: Date.now(), kernel: ops.resolveBundledCatalogKernel(),
      request: { mode: "pinned", version, reason: "staging", unfreeze: false, shadow: null, acceptVerdict: null } };
    const plan = await ops.planCatalogPin(f.base, input);
    await ops.applyCatalogPin(f.base, { ...input, expectedPlanSha256: plan.planSha256 });
    return binding.refresh();
  };
  for (const envelope of envelopes.filter(entry => entry.version <= 5)) {
    const mod = await import(opsPath + "?load=" + envelope.version + "-" + randomUUID());
    const ops = await mod.loadCatalogOperationsModule();
    const input = { ...context, nowMs: Date.now(), kernel: ops.resolveBundledCatalogKernel(),
      envelopeText: envelope.envelopeText, expectedVersion: envelope.version, allowEffectiveChange: false };
    const plan = await ops.planCatalogManifestLoad(f.base, input);
    await ops.applyCatalogManifestLoad(f.base, { ...input, expectedPlanSha256: plan.planSha256 });
    if (envelope.version === 3) assert.equal((await pin(3)).effectiveVersion, 3);
  }
  assert.equal(binding.snapshot().effectiveVersion, 3);
  corrected = true;
  const failedRoutes = () => log.filter(row => row.status >= 400).map(row => [row.path, row.status]);
  const denied = await sync();
  assert.equal(denied.status, "failed");
  assert.deepEqual(failedRoutes(), [["/api/v1/me/telemetry-v12/domain-activate", 409]]);
  assert.equal(denied.failure.code, "revision_conflict");
  assert.deepEqual(await evidence(), oldEvidence, "staging and denial leave the accepted history intact");
  assert.equal(await journal(), oldJournal);
  assert.deepEqual(await linkRows(), []);
  assert.deepEqual(await ownerHead(), beforeHead);
  const held = await v12Counts(f, owner.participantId);
  assert.equal(held.domains, 1);
  assert.equal(held.head, 1);
  assert.equal((await pin(5)).effectiveVersion, 5);
  assert.ok(binding.snapshot().current.codexModelIds.has(model));
  const accepted = await sync();
  assert.equal(accepted.status, "complete", accepted.failure?.code);
  assert.notEqual(accepted.domainGenerationId, first.domainGenerationId);
  const proof = await linkRows();
  assert.equal(proof.length, 1);
  assert.equal(proof[0].method_version, "classification-correction-v2");
  assert.equal(proof[0].owner_revision, beforeHead[0].revision);
  assert.equal(proof[0].authority_epoch, beforeHead[0].authority_epoch);
  assert.equal(proof[0].kind, "usage-model-provider");
  assert.equal(JSON.parse(proof[0].after_record_json).modelId, model);
  const acceptedEvidence = await evidence();
  assert.equal(acceptedEvidence.get(day)?.length, 1, "the correction does not duplicate the occurrence");
  const afterHead = await ownerHead();
  assert.deepEqual(afterHead, [{ revision: "2", authority_epoch: "2", state: "active", seeded_partial: false }]);
  const acceptedJournal = await journal();
  assert.equal(acceptedJournal, oldJournal + 1);
  const acceptedCounts = await v12Counts(f, owner.participantId);
  assert.equal(acceptedCounts.domains, 2);
  assert.equal(acceptedCounts.head, 2);
  assert.equal((await pin(3)).effectiveVersion, 3);
  assert.deepEqual(await linkRows(), proof, "rollback retains the exact v2 proof");
  assert.deepEqual(await evidence(), acceptedEvidence, "the reader re-proves the historical link after rollback");
  const replay = await sync();
  assert.equal(replay.status, "complete", replay.failure?.code);
  assert.equal(replay.domainGenerationId, accepted.domainGenerationId);
  assert.equal(replay.chunksUploaded, 0);
  assert.equal(await journal(), acceptedJournal);
  assert.deepEqual(await ownerHead(), afterHead);
  assert.deepEqual(await v12Counts(f, owner.participantId), acceptedCounts);
  assert.deepEqual(await linkRows(), proof);
  for (const path of ["/api/v1/device/sync-capabilities-v1.2", "/api/v1/me/telemetry-v12/domain-predecessor",
    "/api/v1/device/telemetry/v1.2/day-manifests", UPLOAD_AUTHORIZATIONS_PATH, CONTRIBUTIONS_PATH,
    "/api/v1/me/telemetry-v12/domain-activate"]) {
    assert.ok(log.some(entry => entry.path === path), path + " traversed the edge");
  }
  assert.deepEqual(failedRoutes(), [["/api/v1/me/telemetry-v12/domain-activate", 409]]);
  assertProductionLinesClean(production, [owner.participantId, owner.deviceId, owner.deviceAuthorization].filter(Boolean));
  assert.deepEqual(f.frontEnd.refusals, []);
  assert.equal(f.edge.refusals.length, 0);
}

for (const kind of ["social", "accountless"]) {
  test(`S5 signed catalog relabel through the production host for a fresh ${kind} owner`, {
    skip: SKIP, timeout: LONG,
  }, async () => checkSignedRelabel(kind === "accountless"));
}

// ---------------------------------------------------------------------------
// S7 over the whole run, and the content-free report

test("S7 privacy over every exchange of the run; the gcp edge never touched storage; the report", {
  skip: SKIP, timeout: LONG,
}, async () => {
  const f = await fixture();
  assert.ok(f.allExchanges.length > 0);
  const ids = new Set();
  for (const { exchange, ip, row } of f.allExchanges) {
    assert.deepEqual(privacyViolations(f, exchange, { ip }), [], `${row}: S7`);
    const id = exchange.requestHeaders.find(([name]) => name === "x-tibotattle-edge-request-id")?.[1];
    assert.ok(!ids.has(id), `${row}: request id reused`);
    ids.add(id);
  }
  assert.deepEqual(f.frontEnd.refusals, [], "the edge reached no host but Google's two");
  assert.equal(f.edge.refusals.length, 0);
  const decoyTables = await f.edge.decoyDb.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type = 'table' "
    + "AND name NOT LIKE '_cf_%' AND name NOT LIKE 'sqlite_%'").first();
  assert.equal(decoyTables.n, 0, "the gcp edge never wrote USAGE_MONITOR_DB");
  assert.equal((await f.edge.decoyBucket.list()).objects.length, 0, "the gcp edge never wrote QUARANTINE");
  const issued = f.frontEnd.tokenRequests.filter((request) => request.verdict === "issued").length;
  assert.ok(issued >= 1 && issued <= 6, `one ID-token exchange per edge isolate (${issued})`);

  if (process.env.EDGE_E2E_REPORT) {
    const framing = { contentLength: 0, chunked: 0, none: 0 };
    for (const { exchange } of f.allExchanges) {
      if (exchange.framing.chunked) framing.chunked += 1;
      else if (exchange.framing.contentLength !== null) framing.contentLength += 1;
      else framing.none += 1;
    }
    const report = {
      schemaVersion: "edge-origin-e2e-report-v1",
      node: process.version,
      bundle: { main: f.bundle.main, sha256: f.bundle.sha256, bytes: f.bundle.bytes, exports: f.bundle.exports,
        contractSha256: f.bundle.contractSha256 },
      compatibility: f.compatibility.e2e,
      exchanges: f.allExchanges.length,
      uniqueRequestIds: ids.size,
      framing,
      tokenExchangesIssued: issued,
      transportRetries: f.transportRetries,
      rows: f.rows,
    };
    await writeFile(resolve(process.env.EDGE_E2E_REPORT), `${JSON.stringify(report, null, 2)}\n`, { mode: 0o600 });
  }
});
