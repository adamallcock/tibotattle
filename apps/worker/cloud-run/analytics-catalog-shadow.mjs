#!/usr/bin/env node

/**
 * analytics-catalog-shadow: the read-only shadow a production catalog change
 * must present (build entry "analytics-catalog-shadow" ->
 * dist/analytics-catalog-shadow.mjs, analytics build group). It binds a
 * stored candidate manifest exactly as the refresh would bind it in this
 * image, reads the current selection, and prints a content-free report whose
 * hash, and the binding a pin plan re-derives, it issues only for a complete
 * report with a bindable verdict.
 *
 *   node dist/analytics-catalog-shadow.mjs --manifest=<N> [--accept-verdict=changes]
 *     [--max-published-days=<1..4000>] [--schema=<id>] [--now=<ISO>]
 *
 * ORDER (each step refuses before the next; nothing that evaluates a kernel
 * runs before the bind, S-OPS V9):
 *   configuration (arguments, the refresh Job's closed environment and target
 *   rules) -> catalog-modules (the bundled kernel's registry entry, refused
 *   before any connection; the analytics catalog modules and the binding
 *   request, loaded through the refresh entry's literal imports; this entry's
 *   own explicit-version reads) -> connection (one pool, two connections,
 *   application tibotattle-catalog-shadow) -> candidate (the stored version
 *   N, re-verified against the code-pinned keys of the target's channel;
 *   inactive is allowed) -> bind (the binding request's shadow binder, which
 *   gates on this image's `refresh` capability; its refusals pass through)
 *   -> modules (the kernels evaluate the bound catalog; the binder must be
 *   explicitly bound to the candidate) -> stamp (analyticsV2RunStamp at the
 *   candidate's version, its catalog guard proven against the binder's stamp
 *   facts) -> snapshot (one REPEATABLE READ READ ONLY transaction: the current
 *   selection and its delta, the candidate re-read, the report) -> receipt.
 *
 * READ ONLY. No advisory lock (a scheduled refresh never sees it held), no
 * write, no transition record, no reprice. The snapshot is bounded by
 * SET LOCAL statement_timeout (120 s) and lock_timeout (5 s).
 *
 * Export-equivalent selections need no source examination. Other selections
 * require a complete retained-source examination. Missing evidence prevents
 * the shadow from issuing a binding.
 *
 * TARGETS. A dedicated operator job uses the refresh image and its closed
 * target rules, with a separate operator IAM identity and real clock
 * (readAnalyticsRefreshProductionTarget / resolveAnalyticsRefreshDatabase).
 * Under a production or staging target `--schema` and `--now` are refused.
 * Trust is the code pins of the target's channel; a local harness may hand
 * synthetic keys only through the binding request's scoped test-key reader
 * (local database, no target).
 *
 * CONTENT-FREE. The receipt (stdout, one line) carries versions, digests,
 * the pin, closed delta tokens, counts, hashes, instants and timings. A
 * failure is one line on stderr, the refresh failure shape with this
 * receipt's schema version: `{schemaVersion, status:"failed", code, phase}`
 * with a closed ANALYTICS_V2_* (or connection) code. Its schema version is
 * not the refresh's, so the refresh log metrics never count it. Exit 0 (ok),
 * 2 (usage) or 1 (failure). No retries. main() runs only when this file, by
 * its own basename, is the process entry.
 *
 * The binding identifies the outcome and selection pair. The pin operation
 * independently reproduces the report, checks explicit acceptance of `changes`,
 * and rechecks the source identity before applying the pin.
 */
import { basename, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Connector } from "@google-cloud/cloud-sql-connector";
import pg from "pg";
import { closeCloudSqlResources, createIamPool } from "./cloud-sql.mjs";
import {
  analyticsRefreshProductionTargetRequested, analyticsRefreshRunStamp, analyticsRefreshTestClockAllowed,
  resolveAnalyticsCatalogRequest, resolveAnalyticsRefreshDatabase,
} from "./analytics-refresh.mjs";
import {
  ANALYTICS_CATALOG_CODES, ANALYTICS_CATALOG_MODULES_UNAVAILABLE, ANALYTICS_CATALOG_REFUSAL_CODES,
  ANALYTICS_CATALOG_UNAVAILABLE, ANALYTICS_UNBUNDLED_COMPILED_BINDER, analyticsUnbundledCatalogGuard,
  resolveAnalyticsCatalogModules,
} from "./analytics-refresh-catalog.mjs";

export const ANALYTICS_CATALOG_SHADOW_ENTRY = "analytics-catalog-shadow";
/** Mirrors catalog-shadow.ts ANALYTICS_CATALOG_SHADOW_RECEIPT_VERSION; the check pins the equality. */
export const ANALYTICS_CATALOG_SHADOW_RECEIPT_VERSION = "analytics-catalog-shadow-receipt-v1";
export const ANALYTICS_CATALOG_SHADOW_POOL_MAX = 2;
export const ANALYTICS_CATALOG_SHADOW_APPLICATION_NAME = "tibotattle-catalog-shadow";
/** Mirrors catalog-shadow.ts ANALYTICS_CATALOG_SHADOW_LIMITS.publishedDays (default and maximum). */
export const ANALYTICS_CATALOG_SHADOW_MAX_PUBLISHED_DAYS = 4000;
export const ANALYTICS_CATALOG_SHADOW_SNAPSHOT = Object.freeze({ statementTimeoutMilliseconds: 120_000,
  lockTimeoutMilliseconds: 5_000 });
export const ANALYTICS_CATALOG_SHADOW_USAGE = `Usage: node analytics-catalog-shadow.mjs --manifest=<N>
  [--accept-verdict=changes] [--max-published-days=<1..4000>]
  [--schema=<identifier>] [--now=<ISO instant>]

Binds the stored catalog manifest version N as the refresh would in this
image, compares it with the current selection in one read-only snapshot, and
prints a content-free report. A shadow binding is issued only for a complete
report whose verdict is no_change or equivalent_only, or changes with
--accept-verdict=changes. --max-published-days defaults to 4000; a capped run
never binds. Under a production or staging target the schema and clock come
from the job, and --schema and --now are refused. --now needs the existing
test-clock guard. It takes no lock and writes nothing. --help must be used
alone. No automatic execution or retries.
`;

const FLAGS = new Set(["manifest", "accept-verdict", "max-published-days", "schema", "now"]);
const SCHEMA_IDENTIFIER = /^[a-z_][a-z0-9_]{0,62}$/u;
const POSITIVE_DECIMAL = /^[1-9][0-9]{0,9}$/u;
const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/u;
const SHA256 = /^[0-9a-f]{64}$/u;
const MAX_VERSION = 2_147_483_647;
const MAX_FLAG_VALUE = 256;
const DELTA_KINDS = Object.freeze(["registry", "catalog"]);
const PIN_MODES = Object.freeze(["latest_verified", "pinned", "frozen"]);
export const ANALYTICS_CATALOG_SHADOW_PHASES = Object.freeze(["configuration", "catalog-modules", "connection",
  "candidate", "bind", "modules", "stamp", "snapshot", "receipt", "cleanup"]);
/** The shadow's own codes. */
export const ANALYTICS_CATALOG_SHADOW_CODES = Object.freeze([
  "ANALYTICS_V2_CATALOG_SHADOW_ARGUMENT_INVALID",
  "ANALYTICS_V2_CATALOG_SHADOW_ARGUMENT_FORBIDDEN",
  "ANALYTICS_V2_CATALOG_SHADOW_MODULES_UNAVAILABLE",
  "ANALYTICS_V2_CATALOG_SHADOW_REPORT_INVALID",
  "ANALYTICS_V2_CATALOG_SHADOW_FAILED",
]);
/** Anything outside the closed set below. */
export const ANALYTICS_CATALOG_SHADOW_FAILED = "ANALYTICS_V2_CATALOG_SHADOW_FAILED";
/** Every code a failure line can carry. */
export const ANALYTICS_CATALOG_SHADOW_FAILURE_CODES = Object.freeze([...new Set([
  ...ANALYTICS_CATALOG_SHADOW_CODES,
  "ANALYTICS_V2_KERNEL_REGISTRY_INVALID", "ANALYTICS_V2_KERNEL_UNREGISTERED", "ANALYTICS_V2_REFRESH_PIPELINE_UNAVAILABLE",
  "ANALYTICS_V2_REFRESH_ENV_FORBIDDEN", "ANALYTICS_V2_REFRESH_ENV_INVALID", "ANALYTICS_V2_REFRESH_ENV_MISSING",
  "ANALYTICS_V2_REFRESH_TARGET_INVALID", "ANALYTICS_V2_REFRESH_TARGET_FORBIDDEN",
  "ANALYTICS_V2_REFRESH_CONTEXT_INVALID", "ANALYTICS_V2_REFRESH_PLANE_MISMATCH",
  "ANALYTICS_V2_REFRESH_TEST_TARGET_FORBIDDEN", "ANALYTICS_V2_REFRESH_DATABASE_INVALID",
  "ANALYTICS_V2_REFRESH_DATABASE_UNCONFIGURED", "ANALYTICS_V2_TEST_CLOCK_FORBIDDEN",
  "CLOUD_SQL_CONNECTOR_OPTIONS_FAILED", "CLOUD_SQL_CONNECTOR_CLOSE_FAILED",
  "POSTGRES_CONNECTION_FAILED", "POSTGRES_POOL_CLOSE_FAILED",
  // The catalog steps: the bootstrap's store map, the pin rule, and the
  // binding request's and the binder's codes (analytics-refresh-catalog.mjs).
  ...ANALYTICS_CATALOG_REFUSAL_CODES,
])]);
const FAILURE_CODES = new Set(ANALYTICS_CATALOG_SHADOW_FAILURE_CODES);
const PHASES = new Set(ANALYTICS_CATALOG_SHADOW_PHASES);
const CATALOG_CODE = /^ANALYTICS_V2_CATALOG_[A-Z_]+$/u;
/** What this entry needs from the binding request module (catalog-binding-request.ts). */
const REQUEST_FUNCTIONS = Object.freeze(["createAnalyticsV2CatalogBinder", "analyticsV2CatalogGuardForSelection",
  "analyticsV2CatalogDeltaForSelection", "readAnalyticsV2CatalogTestTrustedKeys"]);
const BINDER_FUNCTIONS = Object.freeze(["bindCatalog", "transfer", "stampFacts", "compiledPriceCardSource"]);
const READ_FUNCTIONS = Object.freeze(["readCatalogVersionSelectionFromPool", "readCatalogVersionSelection",
  "readCatalogSelection", "CatalogStoreError"]);
const MODULE_FUNCTIONS = Object.freeze({
  store: ["analyticsV2RunStamp", "resolveAnalyticsV2Kernel", "analyticsV2BundledKernelIdentity"],
  shadow: ["computeAnalyticsCatalogShadow", "analyticsCatalogShadowOutcome", "validAnalyticsCatalogShadowReportCore"],
});

function fail(code, { usage = false } = {}) {
  throw Object.assign(new Error(code), { code, usage });
}
const usage = (code) => fail(code, { usage: true });
const isFunction = (value) => typeof value === "function";
const isVersion = (value) => Number.isSafeInteger(value) && value >= 1 && value <= MAX_VERSION;

// ---------------------------------------------------------------------------
// Arguments
// ---------------------------------------------------------------------------

function decimal(text, max) {
  if (typeof text !== "string" || !POSITIVE_DECIMAL.test(text) || Number(text) > max) {
    usage("ANALYTICS_V2_CATALOG_SHADOW_ARGUMENT_INVALID");
  }
  return Number(text);
}

/**
 * Parse argv against the closed grammar and the target rules. Never touches
 * the database, the network or the filesystem. Refusals are usage errors.
 */
export function parseAnalyticsCatalogShadowArguments(argv, env = {}) {
  if (!Array.isArray(argv) || argv.some((value) => typeof value !== "string")) {
    usage("ANALYTICS_V2_CATALOG_SHADOW_ARGUMENT_INVALID");
  }
  if (argv.length === 1 && argv[0] === "--help") return Object.freeze({ help: true });
  const flags = new Map();
  for (const argument of argv) {
    const match = /^--([a-z][a-z0-9-]*)=(.*)$/su.exec(argument);
    if (!match || !FLAGS.has(match[1]) || flags.has(match[1]) || match[2].length === 0
        || match[2].length > MAX_FLAG_VALUE) {
      usage("ANALYTICS_V2_CATALOG_SHADOW_ARGUMENT_INVALID");
    }
    flags.set(match[1], match[2]);
  }
  if (!flags.has("manifest")) usage("ANALYTICS_V2_CATALOG_SHADOW_ARGUMENT_INVALID");
  // Under a production or staging target, the schema and the clock come from the job.
  if (analyticsRefreshProductionTargetRequested(env) && (flags.has("schema") || flags.has("now"))) {
    usage("ANALYTICS_V2_CATALOG_SHADOW_ARGUMENT_FORBIDDEN");
  }
  const manifestVersion = decimal(flags.get("manifest"), MAX_VERSION);
  const acceptVerdict = flags.has("accept-verdict") ? flags.get("accept-verdict") : null;
  if (acceptVerdict !== null && acceptVerdict !== "changes") usage("ANALYTICS_V2_CATALOG_SHADOW_ARGUMENT_INVALID");
  const maxPublishedDays = flags.has("max-published-days")
    ? decimal(flags.get("max-published-days"), ANALYTICS_CATALOG_SHADOW_MAX_PUBLISHED_DAYS)
    : ANALYTICS_CATALOG_SHADOW_MAX_PUBLISHED_DAYS;
  const schema = flags.get("schema") ?? env.PRIMARY_SCHEMA;
  if (typeof schema !== "string" || !SCHEMA_IDENTIFIER.test(schema) || schema.startsWith("pg_")
      || schema === "information_schema") {
    usage("ANALYTICS_V2_CATALOG_SHADOW_ARGUMENT_INVALID");
  }
  let nowMs = null;
  if (flags.has("now")) {
    if (!analyticsRefreshTestClockAllowed(env)) usage("ANALYTICS_V2_TEST_CLOCK_FORBIDDEN");
    const text = flags.get("now");
    nowMs = Date.parse(text);
    if (!ISO_INSTANT.test(text) || !Number.isSafeInteger(nowMs) || nowMs < 0
        || new Date(nowMs).toISOString().slice(0, 19) !== text.slice(0, 19)) {
      usage("ANALYTICS_V2_CATALOG_SHADOW_ARGUMENT_INVALID");
    }
  }
  return Object.freeze({ help: false, manifestVersion, acceptVerdict, maxPublishedDays, schema, nowMs });
}

// ---------------------------------------------------------------------------
// Modules
// ---------------------------------------------------------------------------

/**
 * This entry's explicit-version reads from the D2 read module (package-free,
 * so pre-bind safe): the candidate by version, the current selection, and
 * the store's error class. The only reference to that module in this file.
 */
export async function loadAnalyticsCatalogShadowReads() {
  try {
    const {
      readCatalogVersionSelectionFromPool, readCatalogVersionSelection, readCatalogSelection, CatalogStoreError,
    } = await import("../src/catalog-store-read.ts");
    return analyticsCatalogShadowReadsFrom({ readCatalogVersionSelectionFromPool, readCatalogVersionSelection,
      readCatalogSelection, CatalogStoreError });
  } catch {
    return fail(ANALYTICS_CATALOG_MODULES_UNAVAILABLE);
  }
}

/** A read set (bundled, or a spec's Vite-loaded one): exactly the four functions, else MODULES_UNAVAILABLE. */
export function analyticsCatalogShadowReadsFrom(reads) {
  if (reads === null || typeof reads !== "object" || !READ_FUNCTIONS.every((name) => isFunction(reads[name]))) {
    fail(ANALYTICS_CATALOG_MODULES_UNAVAILABLE);
  }
  return Object.freeze(Object.fromEntries(READ_FUNCTIONS.map((name) => [name, reads[name]])));
}

/** The kernel modules the shadow evaluates after the bind (bundled by esbuild from these literals). */
export async function loadAnalyticsCatalogShadowModules() {
  const [store, repriceRead, reprice, shadow, examine] = await Promise.all([
    import("../src/analytics-v2/store.ts"),
    import("../src/analytics-v2/reprice-read.ts"),
    import("../src/analytics-v2/reprice.ts"),
    import("../src/analytics-v2/catalog-shadow.ts"),
    import("../src/analytics-v2/catalog-shadow-examine.ts"),
  ]);
  return { store, repriceRead, reprice, shadow, examine };
}

function assertShadowModules(modules) {
  if (modules === null || typeof modules !== "object"
      || Object.entries(MODULE_FUNCTIONS).some(([name, functions]) =>
        functions.some((fn) => !isFunction(modules[name]?.[fn])))
      || modules.shadow.ANALYTICS_CATALOG_SHADOW_RECEIPT_VERSION !== ANALYTICS_CATALOG_SHADOW_RECEIPT_VERSION
      || modules.shadow.ANALYTICS_CATALOG_SHADOW_LIMITS?.publishedDays !== ANALYTICS_CATALOG_SHADOW_MAX_PUBLISHED_DAYS) {
    fail("ANALYTICS_V2_CATALOG_SHADOW_MODULES_UNAVAILABLE");
  }
  return modules;
}

/**
 * The shadow's catalog binding: with the binding request (bundled, or a
 * spec's), its shadow binder (which gates on this image's `refresh`
 * capability: the shadow predicts the refresh), the guard rule (the binder's
 * stamp facts must name the candidate), the delta helper (binds nothing) and
 * the scoped test-key reader. Without it (an unbundled run that injects its
 * catalog modules), the compiled-only binder and guard, a delta only for a
 * compiled selection, and no test keys.
 */
export function analyticsCatalogShadowBinding(request) {
  if (request === null) {
    return Object.freeze({
      binder: ANALYTICS_UNBUNDLED_COMPILED_BINDER,
      guardFor: analyticsUnbundledCatalogGuard,
      async deltaFor(selection) {
        if (selection?.source !== "compiled") fail("ANALYTICS_V2_CATALOG_BINDING_UNAVAILABLE");
        return [];
      },
      async readTestTrustedKeys() {
        return null;
      },
    });
  }
  if (request === undefined || typeof request !== "object" || !REQUEST_FUNCTIONS.every((name) => isFunction(request[name]))) {
    fail(ANALYTICS_CATALOG_MODULES_UNAVAILABLE);
  }
  const binder = request.createAnalyticsV2CatalogBinder("shadow");
  if (binder === null || typeof binder !== "object" || !BINDER_FUNCTIONS.every((name) => isFunction(binder[name]))) {
    fail(ANALYTICS_CATALOG_MODULES_UNAVAILABLE);
  }
  return Object.freeze({
    binder,
    guardFor: (selection) => request.analyticsV2CatalogGuardForSelection(selection, binder),
    deltaFor: (selection) => request.analyticsV2CatalogDeltaForSelection(selection),
    readTestTrustedKeys: (input) => request.readAnalyticsV2CatalogTestTrustedKeys(input),
  });
}

// ---------------------------------------------------------------------------
// Catalog facts (closed, content-free)
// ---------------------------------------------------------------------------

/** A store read fault as a closed analytics code; a non-store error is "unavailable". Nothing is echoed. */
async function storeRead(reads, operation) {
  try {
    return await operation();
  } catch (error) {
    const code = error instanceof reads.CatalogStoreError ? error.code : null;
    return fail(typeof code === "string" && Object.hasOwn(ANALYTICS_CATALOG_CODES, code)
      ? ANALYTICS_CATALOG_CODES[code] : ANALYTICS_CATALOG_UNAVAILABLE);
  }
}

function validPin(selection) {
  const pin = selection?.pin;
  return (selection?.pinEventNo === null || (Number.isSafeInteger(selection?.pinEventNo) && selection.pinEventNo >= 1))
    && pin !== null && typeof pin === "object" && PIN_MODES.includes(pin.mode)
    && (pin.mode === "latest_verified" ? pin.version === null : isVersion(pin.version));
}

/** The D2 selection's closed facts: compiled is version 1 with no digest; a manifest is >= 2 with its digest and payload. */
function selectionFacts(selection) {
  const compiled = selection?.source === "compiled";
  const valid = selection !== null && typeof selection === "object"
    && (compiled || selection.source === "manifest") && isVersion(selection.manifestVersion)
    && (compiled ? selection.manifestVersion === 1 && selection.manifestDigest === null && selection.verified === null
      : selection.manifestVersion >= 2 && typeof selection.manifestDigest === "string"
        && SHA256.test(selection.manifestDigest) && selection.verified !== null && typeof selection.verified === "object")
    && validPin(selection);
  if (!valid) fail(ANALYTICS_CATALOG_UNAVAILABLE);
  return Object.freeze({ source: selection.source, manifestVersion: selection.manifestVersion,
    manifestDigest: selection.manifestDigest,
    pin: Object.freeze({ eventNo: selection.pinEventNo, mode: selection.pin.mode, version: selection.pin.version }) });
}

function candidateFacts(selection, manifestVersion) {
  const facts = selectionFacts(selection);
  if (facts.manifestVersion !== manifestVersion || typeof selection.active !== "boolean") {
    fail(ANALYTICS_CATALOG_UNAVAILABLE);
  }
  return Object.freeze({ source: facts.source, manifestVersion: facts.manifestVersion,
    manifestDigest: facts.manifestDigest, active: selection.active });
}

function validDelta(delta) {
  if (!Array.isArray(delta) || delta.length > DELTA_KINDS.length
      || delta.some((kind, index) => !DELTA_KINDS.includes(kind) || delta.indexOf(kind) !== index)) {
    fail("ANALYTICS_V2_CATALOG_BIND_STATE");
  }
  return Object.freeze(DELTA_KINDS.filter((kind) => delta.includes(kind)));
}

// ---------------------------------------------------------------------------
// Receipts
// ---------------------------------------------------------------------------

function closed(value, keys) {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    && Object.keys(value).sort().join(",") === [...keys].sort().join(",");
}
const millis = (value) => Number.isSafeInteger(value) && value >= 0;

export const ANALYTICS_CATALOG_SHADOW_RECEIPT_KEYS = Object.freeze(["schemaVersion", "status", "state", "target", "now",
  "clock", "kernel", "from", "candidate", "maxPublishedDays", "report", "reportSha256", "acceptVerdict",
  "shadowBindingSha256", "timings"]);

/**
 * A success receipt's closed shape (the report core is validated by the
 * shadow module before it is hashed): every key and nested key exactly, and
 * a binding only for a complete report with a bindable verdict (`changes`
 * only with acceptance).
 */
export function validateAnalyticsCatalogShadowReceipt(receipt) {
  const { from, candidate, report, timings } = receipt ?? {};
  const bindable = report?.complete === true && (["no_change", "equivalent_only"].includes(report?.verdict)
    || (report?.verdict === "changes" && receipt?.acceptVerdict === "changes"));
  const valid = closed(receipt, ANALYTICS_CATALOG_SHADOW_RECEIPT_KEYS)
    && receipt.schemaVersion === ANALYTICS_CATALOG_SHADOW_RECEIPT_VERSION && receipt.status === "ok"
    && receipt.state === "SHADOW" && [null, "production", "staging"].includes(receipt.target)
    && typeof receipt.now === "string" && ISO_INSTANT.test(receipt.now) && ["wall", "test"].includes(receipt.clock)
    && closed(receipt.kernel, ["kernelId"]) && Number.isSafeInteger(receipt.kernel.kernelId) && receipt.kernel.kernelId >= 1
    && closed(from, ["source", "manifestVersion", "manifestDigest", "pin"])
    && closed(from.pin, ["eventNo", "mode", "version"])
    && closed(candidate, ["source", "manifestVersion", "manifestDigest", "active"]) && typeof candidate.active === "boolean"
    && Number.isSafeInteger(receipt.maxPublishedDays) && receipt.maxPublishedDays >= 1
    && receipt.maxPublishedDays <= ANALYTICS_CATALOG_SHADOW_MAX_PUBLISHED_DAYS
    && report !== null && typeof report === "object" && report.kernelId === receipt.kernel.kernelId
    && report.from?.manifestVersion === from.manifestVersion && report.from?.manifestDigest === from.manifestDigest
    && report.candidate?.manifestVersion === candidate.manifestVersion
    && report.candidate?.manifestDigest === candidate.manifestDigest
    && typeof receipt.reportSha256 === "string" && SHA256.test(receipt.reportSha256)
    && [null, "changes"].includes(receipt.acceptVerdict)
    && (bindable ? typeof receipt.shadowBindingSha256 === "string" && SHA256.test(receipt.shadowBindingSha256)
      : receipt.shadowBindingSha256 === null)
    && closed(timings, ["bindMs", "snapshotMs", "totalMs"]) && millis(timings.bindMs) && millis(timings.snapshotMs)
    && millis(timings.totalMs);
  if (!valid) fail("ANALYTICS_V2_CATALOG_SHADOW_REPORT_INVALID");
  return receipt;
}

function safeCode(error) {
  try {
    if (FAILURE_CODES.has(error?.code)) return error.code;
  } catch { /* closed below */ }
  return ANALYTICS_CATALOG_SHADOW_FAILED;
}

/** The content-free failure line: a closed code and the phase it ended in. */
export function analyticsCatalogShadowFailureReceipt(error) {
  let phase = "configuration";
  try {
    if (PHASES.has(error?.phase)) phase = error.phase;
  } catch { /* configuration */ }
  return Object.freeze({ schemaVersion: ANALYTICS_CATALOG_SHADOW_RECEIPT_VERSION, status: "failed", code: safeCode(error),
    phase });
}

function failure(error, phase) {
  const code = safeCode(error);
  return Object.assign(new Error(code), { code, phase, usage: error?.usage === true });
}

// ---------------------------------------------------------------------------
// Run
// ---------------------------------------------------------------------------

async function defaultCreatePool(database, { connector }) {
  if (database.kind === "cloud-sql") return createIamPool({ connector,
    instanceConnectionName: database.instanceConnectionName, database: database.database, user: database.iamUser,
    max: ANALYTICS_CATALOG_SHADOW_POOL_MAX, applicationName: ANALYTICS_CATALOG_SHADOW_APPLICATION_NAME });
  const pool = new pg.Pool({ host: database.host, port: database.port, user: database.user, database: database.database,
    ...(database.password === undefined ? {} : { password: database.password }), max: ANALYTICS_CATALOG_SHADOW_POOL_MAX,
    connectionTimeoutMillis: 10_000, idleTimeoutMillis: 30_000,
    application_name: ANALYTICS_CATALOG_SHADOW_APPLICATION_NAME });
  pool.on("error", () => {});
  return pool;
}

/**
 * The snapshot: one REPEATABLE READ READ ONLY transaction that reads the
 * current selection (with its delta), re-reads the candidate (a different
 * version or digest is ANALYTICS_V2_CATALOG_PIN_MOVED: impossible under
 * append-only rows, cheap to assert) and computes the report. Commits; rolls
 * back on any failure.
 */
async function shadowSnapshot(pool, { parsed, nowMs, trustedKeys, reads, binding, candidate, candidateDelta, stamp,
  shadow, examine }) {
  const client = await pool.connect();
  let open = false;
  let broken = false;
  try {
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    open = true;
    await client.query(`SET LOCAL statement_timeout='${ANALYTICS_CATALOG_SHADOW_SNAPSHOT.statementTimeoutMilliseconds}ms'`);
    await client.query(`SET LOCAL lock_timeout='${ANALYTICS_CATALOG_SHADOW_SNAPSHOT.lockTimeoutMilliseconds}ms'`);
    await client.query("SET LOCAL idle_in_transaction_session_timeout=0");
    const options = { client, schema: parsed.schema, trustedKeys, nowMs };
    const fromSelection = await storeRead(reads, () => reads.readCatalogSelection(options));
    const from = selectionFacts(fromSelection);
    let fromDelta;
    try {
      fromDelta = validDelta(await binding.deltaFor(fromSelection));
    } catch (error) {
      if (typeof error?.code === "string" && CATALOG_CODE.test(error.code)) fail(error.code);
      throw error;
    }
    const again = await storeRead(reads, () => reads.readCatalogVersionSelection({ ...options,
      version: parsed.manifestVersion }));
    if (again?.manifestVersion !== candidate.manifestVersion || again?.manifestDigest !== candidate.manifestDigest) {
      fail("ANALYTICS_V2_CATALOG_PIN_MOVED");
    }
    let core;
    try {
      let examination;
      if (fromDelta.length > 0 || candidateDelta.length > 0) {
        try {
          examination = await examine.examineAnalyticsCatalogShadow({ pool, client, schema: parsed.schema, nowMs },
            examine.catalogShadowChangedModels(fromSelection, again), parsed.maxPublishedDays,
            examine.catalogShadowPreviewChanged(fromSelection, again));
        } catch {
          // An incomplete source proof cannot issue a binding.
          examination = undefined;
        }
      }
      core = shadow.validAnalyticsCatalogShadowReportCore(await shadow.computeAnalyticsCatalogShadow({
        kernelId: stamp.kernel.kernelId, from, candidate, fromDelta, candidateDelta,
        maxPublishedDays: parsed.maxPublishedDays, examination }));
    } catch {
      fail("ANALYTICS_V2_CATALOG_SHADOW_REPORT_INVALID");
    }
    await client.query("COMMIT");
    open = false;
    return { from, core };
  } catch (error) {
    if (open) {
      try {
        await client.query("ROLLBACK");
      } catch {
        broken = true;
      }
    } else {
      // BEGIN did not complete: the session's state is unknown, so it is not reused.
      broken = true;
    }
    throw error;
  } finally {
    client.release(broken ? true : undefined);
  }
}

/**
 * One shadow run. `dependencies` exists for synthetic checks and local
 * qualification: `catalogModules` (the bootstrap's module set), `reads`
 * (this entry's explicit-version reads), `catalogRequest` (the binding
 * request), `modules` ({ store, shadow, ... }), `kernelIdentity`,
 * `wallClock`, `createConnector`, `createPool` and `closeResources`. main()
 * sets none of them; none carries trust or capabilities.
 */
export async function runAnalyticsCatalogShadow({ argv = process.argv.slice(2), env = process.env, dependencies = {} } = {}) {
  const parsed = parseAnalyticsCatalogShadowArguments(argv, env);
  if (parsed.help) return { status: "help" };
  const wallClock = dependencies.wallClock ?? Date.now;
  const startedMs = wallClock();
  let phase = "configuration";
  let pool;
  let connector;
  let thrown;
  let receipt;
  try {
    const database = await resolveAnalyticsRefreshDatabase(env, { schema: parsed.schema });
    const target = database.target ?? null;
    const nowMs = parsed.nowMs ?? startedMs;
    if (!Number.isSafeInteger(nowMs) || nowMs < 0 || !Number.isFinite(new Date(nowMs).getTime())) {
      fail("ANALYTICS_V2_CATALOG_SHADOW_ARGUMENT_INVALID");
    }
    // The catalog modules and the bundled kernel (an unregistered kernel is
    // refused before any connection), the binding request and this entry's
    // reads: none of them evaluates a kernel data module.
    phase = "catalog-modules";
    const catalogModules = await resolveAnalyticsCatalogModules(dependencies.catalogModules);
    const kernel = catalogModules.resolveBundledCatalogKernel(dependencies.kernelIdentity);
    const binding = analyticsCatalogShadowBinding(await resolveAnalyticsCatalogRequest(dependencies));
    const reads = dependencies.reads === undefined ? await loadAnalyticsCatalogShadowReads()
      : analyticsCatalogShadowReadsFrom(dependencies.reads);
    const pinnedKeys = catalogModules.catalogTrustedKeys(catalogModules.catalogKeyChannelForTarget(target));
    // A local harness's synthetic keys (no target, local database only; refused otherwise).
    const testKeys = await binding.readTestTrustedKeys({ env, databaseKind: database.kind, target, pinnedKeys });
    const trustedKeys = testKeys ?? pinnedKeys;
    phase = "connection";
    if (database.kind === "cloud-sql") connector = (dependencies.createConnector ?? (() => new Connector()))();
    pool = await (dependencies.createPool ?? defaultCreatePool)(database, { connector });
    // The candidate: version N, re-verified; inactive is allowed.
    phase = "candidate";
    const candidateSelection = await storeRead(reads, () => reads.readCatalogVersionSelectionFromPool({ pool,
      schema: parsed.schema, trustedKeys, version: parsed.manifestVersion, nowMs }));
    const candidate = candidateFacts(candidateSelection, parsed.manifestVersion);
    // Bind it as the refresh would in this image, before any kernel module evaluates.
    phase = "bind";
    const bindStartedMs = wallClock();
    let bound;
    try {
      bound = await binding.binder.bindCatalog(candidateSelection);
    } catch (error) {
      if (typeof error?.code === "string" && CATALOG_CODE.test(error.code)) fail(error.code);
      throw error;
    }
    if (bound === null || typeof bound !== "object" || bound.mode !== candidate.source
        || bound.manifestVersion !== candidate.manifestVersion || bound.manifestDigest !== candidate.manifestDigest) {
      fail("ANALYTICS_V2_CATALOG_BIND_STATE");
    }
    const candidateDelta = validDelta(bound.delta ?? []);
    const bindMs = Math.max(0, wallClock() - bindStartedMs);
    phase = "modules";
    let loaded = dependencies.modules;
    if (loaded === undefined) {
      try {
        loaded = await loadAnalyticsCatalogShadowModules();
      } catch (error) {
        // A kernel module that refuses the bound catalog as it evaluates keeps its own closed code.
        fail(typeof error?.code === "string" && CATALOG_CODE.test(error.code) ? error.code
          : "ANALYTICS_V2_CATALOG_SHADOW_MODULES_UNAVAILABLE");
      }
    }
    const modules = assertShadowModules(loaded);
    // The kernels evaluated the catalog this process explicitly bound to the candidate.
    const transfer = binding.binder.transfer();
    if (transfer?.manifestVersion !== candidate.manifestVersion || transfer?.manifestDigest !== candidate.manifestDigest) {
      fail("ANALYTICS_V2_CATALOG_BIND_STATE");
    }
    phase = "stamp";
    const catalogGuard = binding.guardFor(candidateSelection);
    const stamp = analyticsRefreshRunStamp(modules.store, dependencies.kernelIdentity, catalogGuard);
    if (stamp?.kernel?.kernelId !== kernel.kernelId || stamp.manifestVersion !== candidate.manifestVersion) {
      fail("ANALYTICS_V2_CATALOG_BIND_STATE");
    }
    phase = "snapshot";
    const snapshotStartedMs = wallClock();
    const { from, core } = await shadowSnapshot(pool, { parsed, nowMs, trustedKeys, reads, binding, candidate,
      candidateDelta, stamp, shadow: modules.shadow, examine: modules.examine });
    const snapshotMs = Math.max(0, wallClock() - snapshotStartedMs);
    phase = "receipt";
    let outcome;
    try {
      outcome = await modules.shadow.analyticsCatalogShadowOutcome(core, { schema: parsed.schema,
        acceptVerdict: parsed.acceptVerdict });
    } catch {
      fail("ANALYTICS_V2_CATALOG_SHADOW_REPORT_INVALID");
    }
    receipt = validateAnalyticsCatalogShadowReceipt({
      schemaVersion: ANALYTICS_CATALOG_SHADOW_RECEIPT_VERSION, status: "ok", state: "SHADOW", target,
      now: new Date(nowMs).toISOString(), clock: parsed.nowMs === null ? "wall" : "test",
      kernel: { kernelId: stamp.kernel.kernelId }, from, candidate, maxPublishedDays: parsed.maxPublishedDays,
      report: core, reportSha256: outcome.reportSha256, acceptVerdict: parsed.acceptVerdict,
      shadowBindingSha256: outcome.shadowBindingSha256,
      timings: { bindMs, snapshotMs, totalMs: Math.max(0, wallClock() - startedMs) },
    });
  } catch (error) {
    thrown = failure(error, phase);
  }
  try {
    await (dependencies.closeResources ?? closeCloudSqlResources)({ pools: pool === undefined ? [] : [pool], connector });
  } catch (error) {
    thrown ??= failure(error, "cleanup");
  }
  if (thrown) throw thrown;
  return receipt;
}

async function main() {
  try {
    const receipt = await runAnalyticsCatalogShadow();
    process.stdout.write(receipt.status === "help" ? ANALYTICS_CATALOG_SHADOW_USAGE : `${JSON.stringify(receipt)}\n`);
  } catch (error) {
    process.stderr.write(`${JSON.stringify(analyticsCatalogShadowFailureReceipt(error))}\n`);
    process.exitCode = error?.usage === true ? 2 : 1;
  }
}

// An imported entry is bundled at the importing entry's URL: only this
// entry's own file runs its CLI.
if (basename(fileURLToPath(import.meta.url)) === `${ANALYTICS_CATALOG_SHADOW_ENTRY}.mjs`
    && resolve(process.argv[1] ?? "") === fileURLToPath(import.meta.url)) await main();
