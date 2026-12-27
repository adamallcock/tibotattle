import {
  ADMIN_MODEL_CONFIG,
  ADMIN_MODEL_HISTORY_CATALOG_VERSION,
  SEPTEMBER29_ADMIN_MODEL_CONFIG,
  SEPTEMBER29_ADMIN_MODEL_HISTORY_CATALOG_VERSION,
  expandAdminModelHistoryDay,
} from "./telemetry-shared.generated.js";

const ADMIN_OVERVIEW_SCHEMA_VERSION = "admin-overview-v0.5";
/**
 * The Google Cloud origin's overview (owner round 12, 2026-10-02): v0.5 plus
 * an explicit { status: "unavailable" } for a block with no source there. The
 * Cloudflare Worker keeps serving v0.5 until the switch; both are read.
 */
const ADMIN_OVERVIEW_UNAVAILABLE_SCHEMA_VERSION = "admin-overview-v0.6";
const ADMIN_OVERVIEW_SCHEMA_VERSIONS = new Set([
  ADMIN_OVERVIEW_SCHEMA_VERSION, ADMIN_OVERVIEW_UNAVAILABLE_SCHEMA_VERSION,
]);
/**
 * admin-database-health-v0.1 is the Worker's; v0.2 is the Google Cloud
 * origin's, where the removed deletion ledger is always not_applicable.
 */
const ADMIN_DATABASE_HEALTH_LEDGERLESS_SCHEMA_VERSION = "admin-database-health-v0.2";
const ADMIN_DATABASE_HEALTH_SCHEMA_VERSIONS = new Set([
  "admin-database-health-v0.1", ADMIN_DATABASE_HEALTH_LEDGERLESS_SCHEMA_VERSION,
]);
const ADMIN_RECONSTRUCTION_SCHEMA_VERSION = "admin-reconstruction-progress-v0.1";
const ADMIN_RECONSTRUCTION_STATUSES = new Set(["available", "unavailable"]);
const ADMIN_RECONSTRUCTION_MODES = new Set([
  "resumable", "synchronous", "paused", "unknown",
]);
const ADMIN_RECONSTRUCTION_PUBLICATION_STATES = new Set([
  "updating", "ready", "unknown",
]);
const ADMIN_ACTION_SCHEMA_VERSION = "admin-action-v0.1";
const ADMIN_ALLOWANCE_PREVIEW_SCHEMA_VERSION =
  "admin-community-allowance-preview-v0.3";
const ADMIN_ALLOWANCE_PREVIEW_BASIS =
  "seven_day_codex_pro20x_equivalent_personal_plans_trailing_30d_preview";
const ADMIN_ALLOWANCE_PREVIEW_DAYS = 70;
const ADMIN_METRICS_HISTORY_SCHEMA_VERSION = "admin-metrics-history-v0.3";
const ADMIN_METRICS_HISTORY_MAX_DAYS = 30;
const ADMIN_METRICS_HISTORY_MAX_SNAPSHOTS = 400;
const ADMIN_METRICS_HISTORY_MAX_GAUGES = 128;
const ADMIN_ALLOWANCE_PREVIEW_PLANS = Object.freeze([
  Object.freeze({ planType: "pro", label: "Pro 20x", multiplier: 1 }),
  Object.freeze({ planType: "prolite", label: "Pro 5x", multiplier: 4 }),
  Object.freeze({ planType: "plus", label: "Plus", multiplier: 20 }),
]);
const ADMIN_ALLOWANCE_PREVIEW_MODELS = ADMIN_MODEL_CONFIG;
const SEPTEMBER23_ADMIN_MODEL_CONFIG = Object.freeze(SEPTEMBER29_ADMIN_MODEL_CONFIG.slice(0, 42));
const ADMIN_ALLOWANCE_PREVIEW_CATALOGS = Object.freeze([
  [ADMIN_MODEL_HISTORY_CATALOG_VERSION, ADMIN_MODEL_CONFIG],
  [SEPTEMBER29_ADMIN_MODEL_HISTORY_CATALOG_VERSION, SEPTEMBER29_ADMIN_MODEL_CONFIG],
  ["reviewed-model-catalog-2026-09-23.1", SEPTEMBER23_ADMIN_MODEL_CONFIG],
]);
const ADMIN_ALLOWANCE_MODELS_BASIS =
  "seven_day_codex_pro20x_equivalent_per_model_composition";
const ADMIN_ALLOWANCE_PREVIEW_CONTRACTS = Object.freeze({
  [ADMIN_ALLOWANCE_PREVIEW_SCHEMA_VERSION]: Object.freeze({
    basis: ADMIN_ALLOWANCE_PREVIEW_BASIS,
    plans: ADMIN_ALLOWANCE_PREVIEW_PLANS,
    modelBasis: ADMIN_ALLOWANCE_MODELS_BASIS,
  }),
  "admin-community-allowance-preview-v0.4": Object.freeze({
    basis: "seven_day_codex_pro10x_equivalent_personal_plans_trailing_30d_promax25_preview",
    plans: Object.freeze([
      Object.freeze({ planType: "pro", label: "Pro 10x", multiplier: 1 }),
      Object.freeze({ planType: "prolite", label: "Pro 5x", multiplier: 2 }),
      Object.freeze({ planType: "promax", label: "Pro Max 25x", multiplier: 0.4 }),
      Object.freeze({ planType: "plus", label: "Plus", multiplier: 10 }),
    ]),
    modelBasis: "seven_day_codex_pro10x_equivalent_per_model_composition",
  }),
  // Owner option B (2026-10-10): every plan in Pro 20x-week units, with Pro
  // Max 25x at x0.8. A new identity; v0.3 and v0.4 keep their exact contracts.
  "admin-community-allowance-preview-v0.5": Object.freeze({
    basis: "seven_day_codex_pro20x_equivalent_personal_plans_trailing_30d_promax25_preview",
    plans: Object.freeze([
      Object.freeze({ planType: "pro", label: "Pro 20x", multiplier: 1 }),
      Object.freeze({ planType: "prolite", label: "Pro 5x", multiplier: 4 }),
      Object.freeze({ planType: "promax", label: "Pro Max 25x", multiplier: 0.8 }),
      Object.freeze({ planType: "plus", label: "Plus", multiplier: 20 }),
    ]),
    modelBasis: "seven_day_codex_pro20x_equivalent_per_model_composition_promax25",
  }),
});
const ADMIN_ALLOWANCE_MODELS_GATE =
  "shared_composition_kernel_identification";
const DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/u;
const ADMIN_GRAPH_WORK_STATES = new Set(["building", "queued", "idle"]);
const ADMIN_GRAPH_METRICS = new Set(["model", "fits"]);
// Refusal reasons and checkpoint phases are closed code words, not free text:
// bounded snake_case tokens that carry no identifier, path or raw error. The
// set itself stays open so a newly coded upstream reason reaches the operator
// as its code rather than silently disappearing from the refusal totals.
const ADMIN_GRAPH_CODE_PATTERN = /^[a-z][a-z0-9_]{2,63}$/u;
const ADMIN_GRAPH_MAX_WINDOW_DAYS = 400;
const ADMIN_GRAPH_MAX_REFUSALS = 64;
const ADMIN_GRAPH_MAX_PHASES = 32;
const ADMIN_ACTIONS = new Set([
  "set_collection_controls",
  "run_maintenance",
  "sync_distribution",
]);
const COLLECTION_STATES = new Set(["operational", "degraded", "contained"]);
const LIFECYCLE_STATES = new Set(["never_run", "running", "completed", "failed"]);
const RECONCILIATION_STATES = new Set([
  "never_run",
  "running",
  "completed",
  "failed",
]);
const SNAPSHOT_STATES = new Set(["published", "suppressed", "withdrawn"]);
const AUDIT_OUTCOMES = new Set(["started", "success", "failure"]);
const DISTRIBUTION_SOURCE_STATUSES = new Set([
  "available",
  "not_configured",
  "unavailable",
]);
const DISTRIBUTION_CLIENTS = new Set(["native", "electron"]);
const DISTRIBUTION_OPERATING_SYSTEMS = new Set(["macos", "windows", "linux"]);
const DISTRIBUTION_ARCHITECTURES = new Set(["arm64", "x64"]);
const ERROR_CODE_PATTERN = /^[A-Z][A-Z0-9_]{2,79}$/u;
const REQUEST_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;

export class AdminResponseError extends Error {
  constructor(code, requestId = null, httpStatus = null) {
    super(code);
    this.name = "AdminResponseError";
    this.code = code;
    this.requestId = requestId;
    this.httpStatus = Number.isSafeInteger(httpStatus) && httpStatus >= 100 && httpStatus <= 599
      ? httpStatus : null;
  }
}

/** One bounded read per resource. Invalidating a lane fences even a fetch or
 * body reader that ignores abort, so a revoked page cannot be repopulated by
 * an older in-flight response. Mutating actions do not use this retry lane. */
export function createAdminReadLane({
  read, publish, failed, timeoutMs = 15_000,
  schedule = globalThis.setTimeout, cancel = globalThis.clearTimeout,
}) {
  let active = null;
  return {
    run() {
      if (active !== null) return active.promise;
      const operation = { controller: new AbortController(), promise: null, timer: null };
      active = operation;
      const cancelled = new Promise((_, reject) => {
        operation.controller.signal.addEventListener("abort", () => {
          reject(new AdminResponseError("ADMIN_READ_CANCELLED"));
        }, { once: true });
      });
      const timedOut = new Promise((_, reject) => {
        operation.timer = schedule(() => {
          reject(new AdminResponseError("ADMIN_READ_TIMEOUT"));
          operation.controller.abort();
        }, timeoutMs);
      });
      operation.promise = Promise.race([
        Promise.resolve().then(() => read({ signal: operation.controller.signal })),
        timedOut, cancelled,
      ]).then(value => {
        if (active === operation) publish(value);
      }, error => {
        if (active === operation) failed(error);
      }).finally(() => {
        cancel(operation.timer);
        if (active === operation) active = null;
      });
      return operation.promise;
    },
    invalidate() {
      const operation = active;
      active = null;
      if (operation !== null) {
        cancel(operation.timer);
        operation.controller.abort();
      }
    },
  };
}

export function isTransientAdminReadError(error) {
  if (!(error instanceof AdminResponseError)) return false;
  if (error.httpStatus === null) return [
    "ADMIN_NETWORK_ERROR", "ADMIN_READ_TIMEOUT", "ADMIN_RESPONSE_INVALID",
  ].includes(error.code);
  // An absent/invalid cache is authoritative, unlike an unsuccessful read.
  return error.httpStatus >= 500 && error.httpStatus <= 599 && [
    "INTERNAL_ERROR", "BACKEND_STORAGE_UNAVAILABLE",
    "ADMIN_ALLOWANCE_STORAGE_UNAVAILABLE", "ADMIN_METRICS_HISTORY_STORAGE_UNAVAILABLE",
    `HTTP_${error.httpStatus}`,
  ].includes(error.code);
}

function invalid(code) {
  throw new AdminResponseError(code);
}

function record(value, code) {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    invalid(code);
  }
  return value;
}

function string(value, code) {
  if (typeof value !== "string" || value.length === 0) invalid(code);
  return value;
}

function nullableString(value, code) {
  return value === null ? null : string(value, code);
}

function boolean(value, code) {
  if (typeof value !== "boolean") invalid(code);
  return value;
}

function count(value, code) {
  if (!Number.isSafeInteger(value) || value < 0) invalid(code);
  return value;
}

function positiveInteger(value, code) {
  if (!Number.isSafeInteger(value) || value < 1) invalid(code);
  return value;
}

function positiveNumber(value, code) {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    invalid(code);
  }
  return value;
}

function array(value, code) {
  if (!Array.isArray(value)) invalid(code);
  return value;
}

function enumValue(value, values, code) {
  if (typeof value !== "string" || !values.has(value)) invalid(code);
  return value;
}

function calendarDay(value, code) {
  if (typeof value !== "string" || !DAY_PATTERN.test(value)) invalid(code);
  const epoch = Date.parse(`${value}T00:00:00.000Z`);
  if (!Number.isFinite(epoch)
      || new Date(epoch).toISOString().slice(0, 10) !== value) {
    invalid(code);
  }
  return value;
}

function isoTimestamp(value, code) {
  const timestamp = string(value, code);
  const epoch = Date.parse(timestamp);
  if (!Number.isFinite(epoch)) invalid(code);
  return timestamp;
}

export function projectAdminDatabaseHealth(value) {
  const code = "ADMIN_DATABASE_HEALTH_INVALID";
  const source = record(value, code);
  if (!ADMIN_DATABASE_HEALTH_SCHEMA_VERSIONS.has(source.schemaVersion)) invalid(code);
  const ledgerless = source.schemaVersion === ADMIN_DATABASE_HEALTH_LEDGERLESS_SCHEMA_VERSION;
  const storageMode = enumValue(source.storageMode, new Set(["json", "typed", "unknown"]), code);
  const roles = ["primary", "deletion_ledger", "analytics"];
  const rows = array(source.databases, code);
  if (rows.length !== roles.length) invalid(code);
  const databases = rows.map((value, index) => {
    const row = record(value, code);
    if (row.role !== roles[index]) invalid(code);
    const status = enumValue(row.status, new Set([
      "reachable", "unavailable", "timeout", "not_configured", "not_applicable",
    ]), code);
    const unused = (row.role === "analytics" && storageMode === "json")
      || (ledgerless && row.role === "deletion_ledger");
    if ((status === "not_applicable") !== unused) invalid(code);
    if (status !== "reachable" && (row.responseMs !== null || row.databaseBytes !== null)) invalid(code);
    if (status === "reachable" && row.responseMs === null) invalid(code);
    return { role: row.role, status,
      responseMs: row.responseMs === null ? null : count(row.responseMs, code),
      databaseBytes: row.databaseBytes === null ? null : count(row.databaseBytes, code) };
  });
  const status = storageMode !== "unknown" && databases.every(row =>
    row.status === "reachable" || row.status === "not_applicable") ? "available" : "degraded";
  if (source.status !== status) invalid(code);
  return { schemaVersion: source.schemaVersion, observedAt: isoTimestamp(source.observedAt, code),
    storageMode, status, databases };
}

/*
 * admin-performance-intake-v0.1: the origin's read-only owner view of the
 * accountless model-performance intake (GET /api/v1/admin/performance-intake;
 * docs/runbooks/production-operations.md, "Model performance intake"). Counts, UTC days,
 * instants and closed labels only: no participant, device, report or
 * enrollment id ever reaches this page. Every key set is closed, and every
 * enum is written out here because this line's telemetry mirror predates the
 * performance dictionaries. A data block may instead be exactly
 * { status: "unavailable" } (a host without that source). Any other shape or
 * contradiction between the counts is ADMIN_PERFORMANCE_INTAKE_INVALID: the
 * section then reads as unavailable, and nothing is clamped or inferred.
 */
const ADMIN_PERFORMANCE_INTAKE_SCHEMA_VERSION = "admin-performance-intake-v0.1";
const ADMIN_PERFORMANCE_INTAKE_MAX_WINDOW_DAYS = 400;
const ADMIN_PERFORMANCE_DICTIONARY_PATTERN =
  /^telemetry-performance-registry-[0-9]{4}-[0-9]{2}-[0-9]{2}[.][0-9]{1,3}$/u;
const ADMIN_PERFORMANCE_BUCKET_SCHEMES = new Set(["performance-histogram-v1", "performance-histogram-v2"]);
const ADMIN_PERFORMANCE_RUNTIME_STATES = new Set(["staged", "active"]);
const ADMIN_PERFORMANCE_RUNTIME_SCHEMA_VERSION = "model-performance-daily-v1";
const ADMIN_PERFORMANCE_RUNTIME_PRIVACY_CONTRACT_VERSION = "privacy-safe-model-performance-v1";
const ADMIN_PERFORMANCE_RUNTIME_METHOD_VERSION = "performance-daily-histogram-v1";
const ADMIN_PERFORMANCE_DICTIONARY_BASES = new Set([
  "v12_parser_inference", "default_no_manifest", "client_declared",
]);
/** Every cohort speed mode the intake stores; only the first three are ever published. */
export const ADMIN_PERFORMANCE_PUBLISHED_SPEED_MODES = Object.freeze(["standard", "fast", "ultrafast"]);
const ADMIN_PERFORMANCE_UNPUBLISHED_SPEED_MODES = Object.freeze(["unknown", "mixed", "other"]);
const ADMIN_PERFORMANCE_COHORT_SPEED_MODES = new Set([
  ...ADMIN_PERFORMANCE_PUBLISHED_SPEED_MODES, ...ADMIN_PERFORMANCE_UNPUBLISHED_SPEED_MODES,
]);
export const ADMIN_PERFORMANCE_PERIODS = Object.freeze(["1", "7", "30", "all"]);
/** The twelve publication slots, period-major, as the origin keys them. */
export const ADMIN_PERFORMANCE_SLOT_KEYS = Object.freeze(ADMIN_PERFORMANCE_PERIODS.flatMap(period =>
  ADMIN_PERFORMANCE_PUBLISHED_SPEED_MODES.map(speedMode => `${period}:${speedMode}`)));
export const ADMIN_PERFORMANCE_REFUSAL_ROUTE_IDS = Object.freeze([
  "accountless_telemetry_performance_authorization",
  "telemetry_performance_capabilities",
  "telemetry_performance_reports",
]);
const ADMIN_PERFORMANCE_WITHHELD_CODES = new Set([
  "ANALYTICS_V2_PERFORMANCE_CAPACITY",
  "ANALYTICS_V2_PERFORMANCE_RECORD_INVALID",
  "ANALYTICS_V2_PERFORMANCE_MODELS_EXCEEDED",
  "ANALYTICS_V2_PERFORMANCE_POINTS_EXCEEDED",
]);
const ADMIN_PERFORMANCE_UNAVAILABLE_BLOCKS = Object.freeze([
  "runtime", "dictionaries", "grants", "capabilities", "reports", "cohorts", "refusals", "publication",
]);
const ADMIN_PERFORMANCE_MODEL_TOKEN = /^[A-Za-z0-9._:-]{1,64}$/u;
const ADMIN_PERFORMANCE_REFUSAL_CODE = /^[A-Z][A-Z0-9_]{1,63}$/u;
const ADMIN_PERFORMANCE_ROUTE_ID = /^[a-z][a-z0-9_]{0,63}$/u;
const ADMIN_PERFORMANCE_ROUTE_CLASS = /^[a-z][a-z0-9_-]{0,63}$/u;
const ADMIN_PERFORMANCE_CONTRACT_STATE = /^[a-z][a-z_]{0,31}$/u;
const ADMIN_PERFORMANCE_COMMIT = /^[0-9a-f]{40}$/u;
const ADMIN_PERFORMANCE_SHA256 = /^[0-9a-f]{64}$/u;
const ADMIN_PERFORMANCE_MAX_ROUTES = 64;
const ADMIN_PERFORMANCE_MAX_DICTIONARIES = 64;
const ADMIN_PERFORMANCE_MAX_MODEL_ROWS = 2_048;
const ADMIN_PERFORMANCE_MAX_REFUSAL_ROWS = 4_096;
const DAY_MILLISECONDS = 86_400_000;

export function projectAdminPerformanceIntake(value) {
  const code = "ADMIN_PERFORMANCE_INTAKE_INVALID";
  const closed = (candidate, keys) => {
    const result = record(candidate, code);
    const actual = Object.keys(result);
    if (actual.length !== keys.length || actual.some(key => !keys.includes(key))) invalid(code);
    return result;
  };
  const instant = candidate => {
    const result = isoTimestamp(candidate, code);
    if (new Date(result).toISOString() !== result) invalid(code);
    return result;
  };
  const nullableInstant = candidate => candidate === null ? null : instant(candidate);
  const day = candidate => calendarDay(candidate, code);
  const token = (candidate, pattern) => {
    if (typeof candidate !== "string" || !pattern.test(candidate)) invalid(code);
    return candidate;
  };
  const exact = (candidate, expected) => {
    if (candidate !== expected) invalid(code);
    return expected;
  };
  const rows = (candidate, maximum, project) => {
    const list = array(candidate, code);
    if (list.length > maximum) invalid(code);
    return Object.freeze(list.map(project));
  };
  const unique = (list, key) => {
    const keys = list.map(key);
    if (new Set(keys).size !== keys.length) invalid(code);
  };
  const ascending = (list, key, strict) => {
    for (let index = 1; index < list.length; index += 1) {
      const previous = key(list[index - 1]);
      const current = key(list[index]);
      if (strict ? previous >= current : previous > current) invalid(code);
    }
  };
  const sum = (list, field) => list.reduce((total, row) => total + row[field], 0);
  const block = (candidate, project) => isUnavailableBlock(candidate) ? UNAVAILABLE_BLOCK : project(candidate);
  const available = candidate => candidate !== UNAVAILABLE_BLOCK;

  const source = closed(value, [
    "schemaVersion", "generatedAt", "windows", "routes", "deployment", ...ADMIN_PERFORMANCE_UNAVAILABLE_BLOCKS,
  ]);
  if (source.schemaVersion !== ADMIN_PERFORMANCE_INTAKE_SCHEMA_VERSION) invalid(code);
  const generatedAt = instant(source.generatedAt);
  const generatedEpoch = Date.parse(generatedAt);

  // The per-day window ends on the snapshot's UTC day; the rolling bounds are exact.
  const windowSource = closed(source.windows, ["days", "from", "through", "last24HoursFrom", "last7DaysFrom"]);
  const windows = Object.freeze({
    days: positiveInteger(windowSource.days, code),
    from: day(windowSource.from),
    through: day(windowSource.through),
    last24HoursFrom: instant(windowSource.last24HoursFrom),
    last7DaysFrom: instant(windowSource.last7DaysFrom),
  });
  if (windows.days > ADMIN_PERFORMANCE_INTAKE_MAX_WINDOW_DAYS
      || windows.through !== generatedAt.slice(0, 10)
      || (Date.parse(`${windows.through}T00:00:00.000Z`) - Date.parse(`${windows.from}T00:00:00.000Z`))
        / DAY_MILLISECONDS + 1 !== windows.days
      || Date.parse(windows.last24HoursFrom) !== generatedEpoch - DAY_MILLISECONDS
      || Date.parse(windows.last7DaysFrom) !== generatedEpoch - 7 * DAY_MILLISECONDS) invalid(code);
  const inWindow = candidate => candidate >= windows.from && candidate <= windows.through;
  const last24HoursFromDay = windows.last24HoursFrom.slice(0, 10);

  const routes = rows(source.routes, ADMIN_PERFORMANCE_MAX_ROUTES, item => {
    const route = closed(item, ["routeId", "routeClass"]);
    return Object.freeze({
      routeId: token(route.routeId, ADMIN_PERFORMANCE_ROUTE_ID),
      routeClass: token(route.routeClass, ADMIN_PERFORMANCE_ROUTE_CLASS),
    });
  });
  ascending(routes, route => route.routeId, true);
  const deploymentSource = closed(source.deployment, ["sourceCommit", "historySha256"]);
  const deployment = Object.freeze({
    sourceCommit: deploymentSource.sourceCommit === null ? null
      : token(deploymentSource.sourceCommit, ADMIN_PERFORMANCE_COMMIT),
    historySha256: token(deploymentSource.historySha256, ADMIN_PERFORMANCE_SHA256),
  });

  const runtime = block(source.runtime, candidate => {
    const item = closed(candidate, [
      "state", "policyRevision", "schemaVersion", "privacyContractVersion", "methodVersion", "updatedAt",
    ]);
    return Object.freeze({
      state: enumValue(item.state, ADMIN_PERFORMANCE_RUNTIME_STATES, code),
      policyRevision: positiveInteger(item.policyRevision, code),
      schemaVersion: exact(item.schemaVersion, ADMIN_PERFORMANCE_RUNTIME_SCHEMA_VERSION),
      privacyContractVersion: exact(item.privacyContractVersion, ADMIN_PERFORMANCE_RUNTIME_PRIVACY_CONTRACT_VERSION),
      methodVersion: exact(item.methodVersion, ADMIN_PERFORMANCE_RUNTIME_METHOD_VERSION),
      updatedAt: instant(item.updatedAt),
    });
  });

  const dictionaries = block(source.dictionaries, candidate => {
    const list = rows(candidate, ADMIN_PERFORMANCE_MAX_DICTIONARIES, item => {
      const row = closed(item, ["fieldDictionaryVersion", "bucketSchemeVersion", "contractState"]);
      return Object.freeze({
        fieldDictionaryVersion: token(row.fieldDictionaryVersion, ADMIN_PERFORMANCE_DICTIONARY_PATTERN),
        bucketSchemeVersion: enumValue(row.bucketSchemeVersion, ADMIN_PERFORMANCE_BUCKET_SCHEMES, code),
        contractState: token(row.contractState, ADMIN_PERFORMANCE_CONTRACT_STATE),
      });
    });
    ascending(list, row => row.fieldDictionaryVersion, true);
    return list;
  });
  const knownDictionary = version => {
    const valid = token(version, ADMIN_PERFORMANCE_DICTIONARY_PATTERN);
    if (available(dictionaries) && !dictionaries.some(row => row.fieldDictionaryVersion === valid)) invalid(code);
    return valid;
  };

  const grants = block(source.grants, candidate => {
    const item = closed(candidate, [
      "active", "expired", "revoked", "total", "authorizedLast24Hours", "authorizedLast7Days", "activeByDictionary",
    ]);
    const projected = Object.freeze({
      active: count(item.active, code),
      expired: count(item.expired, code),
      revoked: count(item.revoked, code),
      total: count(item.total, code),
      authorizedLast24Hours: count(item.authorizedLast24Hours, code),
      authorizedLast7Days: count(item.authorizedLast7Days, code),
      activeByDictionary: rows(item.activeByDictionary, ADMIN_PERFORMANCE_MAX_DICTIONARIES * 3, entry => {
        const row = closed(entry, ["fieldDictionaryVersion", "dictionaryBasis", "devices"]);
        return Object.freeze({
          fieldDictionaryVersion: knownDictionary(row.fieldDictionaryVersion),
          dictionaryBasis: enumValue(row.dictionaryBasis, ADMIN_PERFORMANCE_DICTIONARY_BASES, code),
          devices: positiveInteger(row.devices, code),
        });
      }),
    });
    unique(projected.activeByDictionary, row => `${row.fieldDictionaryVersion}\0${row.dictionaryBasis}`);
    if (projected.active + projected.expired + projected.revoked !== projected.total
        || projected.authorizedLast24Hours > projected.authorizedLast7Days
        || sum(projected.activeByDictionary, "devices") !== projected.active) invalid(code);
    return projected;
  });

  const capabilities = block(source.capabilities, candidate => {
    const item = closed(candidate, ["active", "expired", "revoked"]);
    return Object.freeze({
      active: count(item.active, code),
      expired: count(item.expired, code),
      revoked: count(item.revoked, code),
    });
  });

  const reports = block(source.reports, candidate => {
    const item = closed(candidate, [
      "current", "superseded", "contributors", "devices", "latestReportDay", "latestAcceptedAt",
      "byEvidenceDay", "byArrivalDay", "byDictionary", "outsideWindow",
    ]);
    const outside = closed(item.outsideWindow, ["evidenceBefore", "evidenceAfter", "arrivalBefore", "arrivalAfter"]);
    const projected = Object.freeze({
      current: count(item.current, code),
      superseded: count(item.superseded, code),
      contributors: count(item.contributors, code),
      devices: count(item.devices, code),
      latestReportDay: item.latestReportDay === null ? null : day(item.latestReportDay),
      latestAcceptedAt: nullableInstant(item.latestAcceptedAt),
      byEvidenceDay: rows(item.byEvidenceDay, windows.days, entry => {
        const row = closed(entry, ["day", "current", "superseded", "records"]);
        const projectedRow = Object.freeze({
          day: day(row.day),
          current: count(row.current, code),
          superseded: count(row.superseded, code),
          records: count(row.records, code),
        });
        if (!inWindow(projectedRow.day) || projectedRow.current + projectedRow.superseded === 0) invalid(code);
        return projectedRow;
      }),
      byArrivalDay: rows(item.byArrivalDay, windows.days, entry => {
        const row = closed(entry, ["day", "accepted", "replaced"]);
        const projectedRow = Object.freeze({
          day: day(row.day),
          accepted: count(row.accepted, code),
          replaced: count(row.replaced, code),
        });
        if (!inWindow(projectedRow.day) || projectedRow.accepted + projectedRow.replaced === 0) invalid(code);
        return projectedRow;
      }),
      byDictionary: rows(item.byDictionary, ADMIN_PERFORMANCE_MAX_DICTIONARIES, entry => {
        const row = closed(entry, ["fieldDictionaryVersion", "current", "superseded", "records"]);
        return Object.freeze({
          fieldDictionaryVersion: knownDictionary(row.fieldDictionaryVersion),
          current: count(row.current, code),
          superseded: count(row.superseded, code),
          records: count(row.records, code),
        });
      }),
      outsideWindow: Object.freeze({
        evidenceBefore: count(outside.evidenceBefore, code),
        evidenceAfter: count(outside.evidenceAfter, code),
        arrivalBefore: count(outside.arrivalBefore, code),
        arrivalAfter: count(outside.arrivalAfter, code),
      }),
    });
    ascending(projected.byEvidenceDay, row => row.day, true);
    ascending(projected.byArrivalDay, row => row.day, true);
    ascending(projected.byDictionary, row => row.fieldDictionaryVersion, true);
    const inside = sum(projected.byEvidenceDay, "current") + sum(projected.byEvidenceDay, "superseded");
    if (projected.devices < projected.contributors || projected.current < projected.devices
        || (projected.current === 0) !== (projected.latestReportDay === null)
        || sum(projected.byDictionary, "current") !== projected.current
        || sum(projected.byDictionary, "superseded") !== projected.superseded
        || inside + projected.outsideWindow.evidenceBefore + projected.outsideWindow.evidenceAfter
          !== projected.current + projected.superseded) invalid(code);
    return projected;
  });

  const cohorts = block(source.cohorts, candidate => {
    const item = closed(candidate, ["bySpeedMode", "byModel", "excludedFromPublicationTurns"]);
    const cohortRow = (row, keys) => {
      const result = closed(row, keys);
      return {
        speedMode: enumValue(result.speedMode, ADMIN_PERFORMANCE_COHORT_SPEED_MODES, code),
        cohorts: positiveInteger(result.cohorts, code),
        turns: positiveInteger(result.turns, code),
      };
    };
    const projected = Object.freeze({
      bySpeedMode: rows(item.bySpeedMode, ADMIN_PERFORMANCE_COHORT_SPEED_MODES.size,
        entry => Object.freeze(cohortRow(entry, ["speedMode", "cohorts", "turns"]))),
      byModel: rows(item.byModel, ADMIN_PERFORMANCE_MAX_MODEL_ROWS, entry => {
        const row = record(entry, code);
        const counts = cohortRow(entry, ["provider", "modelId", "speedMode", "cohorts", "turns"]);
        return Object.freeze({
          provider: token(row.provider, ADMIN_PERFORMANCE_MODEL_TOKEN),
          modelId: token(row.modelId, ADMIN_PERFORMANCE_MODEL_TOKEN),
          ...counts,
        });
      }),
      excludedFromPublicationTurns: count(item.excludedFromPublicationTurns, code),
    });
    // Order is the database collation's; only uniqueness and the totals are checked.
    unique(projected.bySpeedMode, row => row.speedMode);
    unique(projected.byModel, row => `${row.provider}\0${row.modelId}\0${row.speedMode}`);
    for (const mode of projected.bySpeedMode) {
      const models = projected.byModel.filter(row => row.speedMode === mode.speedMode);
      if (sum(models, "cohorts") !== mode.cohorts || sum(models, "turns") !== mode.turns) invalid(code);
    }
    if (projected.byModel.some(row => !projected.bySpeedMode.some(mode => mode.speedMode === row.speedMode))
        || sum(projected.bySpeedMode.filter(row => ADMIN_PERFORMANCE_UNPUBLISHED_SPEED_MODES.includes(row.speedMode)),
          "turns") !== projected.excludedFromPublicationTurns) invalid(code);
    return projected;
  });

  const refusals = block(source.refusals, candidate => {
    const item = closed(candidate, ["last24Hours", "byDay", "outsideWindow"]);
    const outside = closed(item.outsideWindow, ["before", "after"]);
    const projected = Object.freeze({
      last24Hours: count(item.last24Hours, code),
      byDay: rows(item.byDay, ADMIN_PERFORMANCE_MAX_REFUSAL_ROWS, entry => {
        const row = closed(entry, ["day", "routeId", "code", "status", "refusals"]);
        const projectedRow = Object.freeze({
          day: day(row.day),
          routeId: enumValue(row.routeId, new Set(ADMIN_PERFORMANCE_REFUSAL_ROUTE_IDS), code),
          code: token(row.code, ADMIN_PERFORMANCE_REFUSAL_CODE),
          status: count(row.status, code),
          refusals: positiveInteger(row.refusals, code),
        });
        if (!inWindow(projectedRow.day) || projectedRow.status < 400 || projectedRow.status > 599) invalid(code);
        return projectedRow;
      }),
      outsideWindow: Object.freeze({ before: count(outside.before, code), after: count(outside.after, code) }),
    });
    ascending(projected.byDay, row => row.day, false);
    unique(projected.byDay, row => `${row.day}\0${row.routeId}\0${row.code}\0${row.status}`);
    // The 24-hour figure is the sum of the whole UTC-day rows it overlaps.
    if (sum(projected.byDay.filter(row => row.day >= last24HoursFromDay), "refusals")
        !== projected.last24Hours) invalid(code);
    return projected;
  });

  const publication = block(source.publication, candidate => {
    const item = closed(candidate, ["slots", "lastRun"]);
    const slots = rows(item.slots, ADMIN_PERFORMANCE_SLOT_KEYS.length, entry => {
      const row = closed(entry, ["period", "speedMode", "revision", "releasedAt", "end", "kernelId"]);
      return Object.freeze({
        period: enumValue(row.period, new Set(ADMIN_PERFORMANCE_PERIODS), code),
        speedMode: enumValue(row.speedMode, new Set(ADMIN_PERFORMANCE_PUBLISHED_SPEED_MODES), code),
        revision: positiveInteger(row.revision, code),
        releasedAt: instant(row.releasedAt),
        end: day(row.end),
        kernelId: positiveInteger(row.kernelId, code),
      });
    });
    ascending(slots, slot => ADMIN_PERFORMANCE_SLOT_KEYS.indexOf(`${slot.period}:${slot.speedMode}`), true);
    let lastRun = null;
    if (item.lastRun !== null) {
      const run = closed(item.lastRun, ["finishedAt", "published", "unchanged", "withheld", "deferredEmpty"]);
      const slotKeys = list => {
        const keys = rows(list, ADMIN_PERFORMANCE_SLOT_KEYS.length,
          key => enumValue(key, new Set(ADMIN_PERFORMANCE_SLOT_KEYS), code));
        unique(keys, key => key);
        return keys;
      };
      lastRun = Object.freeze({
        finishedAt: instant(run.finishedAt),
        published: slotKeys(run.published),
        unchanged: slotKeys(run.unchanged),
        withheld: run.withheld === null ? null : enumValue(run.withheld, ADMIN_PERFORMANCE_WITHHELD_CODES, code),
        deferredEmpty: boolean(run.deferredEmpty, code),
      });
      if (lastRun.published.some(key => lastRun.unchanged.includes(key))) invalid(code);
    }
    return Object.freeze({ slots, lastRun });
  });

  return Object.freeze({
    schemaVersion: ADMIN_PERFORMANCE_INTAKE_SCHEMA_VERSION,
    generatedAt,
    windows,
    routes,
    deployment,
    runtime,
    dictionaries,
    grants,
    capabilities,
    reports,
    cohorts,
    refusals,
    publication,
  });
}

/** Closed, aggregate-only owner progress. It describes recorded work and
 * publication generations, never estimates remaining time or missing counts. */
export function projectAdminReconstructionProgress(value) {
  const code = "ADMIN_RECONSTRUCTION_PROGRESS_INVALID";
  const closed = (candidate, keys) => {
    const result = record(candidate, code);
    const actual = Object.keys(result);
    if (actual.length !== keys.length || actual.some(key => !keys.includes(key))) invalid(code);
    return result;
  };
  const timestamp = value => {
    const result = isoTimestamp(value, code);
    if (new Date(result).toISOString() !== result) invalid(code);
    return result;
  };
  const nullableTime = value => value === null ? null : timestamp(value);
  const nullableCount = value => value === null ? null : count(value, code);
  const nullableEnum = (value, values) => value === null ? null : enumValue(value, new Set(values), code);
  const candidate = record(value, code);
  if (candidate.schemaVersion === 4) return projectFullRefreshProgress(candidate, code, closed, nullableTime);
  if (candidate.schemaVersion === 5) return projectFreshFullRefreshProgress(candidate, code, closed, nullableTime);
  if (![1, 2, 3].includes(candidate.schemaVersion)) invalid(code);
  // v3 keeps every v2 key and adds `graph`; `preparation` becomes optional
  // there, so a v2 payload relabelled as v3 still fails the closed-key check.
  const optionalPreparation = candidate.schemaVersion === 3
    && Object.hasOwn(candidate, "preparation");
  // v3 Workers since the pipeline view add `pipeline` (null when that block
  // alone was unreadable); older v3 payloads simply omit it.
  const hasPipeline = candidate.schemaVersion === 3 && Object.hasOwn(candidate, "pipeline");
  const progress = closed(candidate, [
    "schemaVersion", "generatedAt", "publication", "work", "history",
    ...(candidate.schemaVersion === 2 || optionalPreparation ? ["preparation"] : []),
    ...(candidate.schemaVersion === 3 ? ["graph"] : []),
    ...(hasPipeline ? ["pipeline"] : []),
  ]);
  const publication = closed(progress.publication, [
    "state", "requestedGeneration", "preparedGeneration", "publishedGeneration", "publishedAt",
  ]);
  const work = closed(progress.work, ["state", "phase", "updatedAt", "trigger", "restartReason"]);
  const history = closed(progress.history, [
    "resolvedDays", "requiredDays", "activeDay", "completeAccounts", "requiredAccounts",
  ]);
  const projectedPublication = Object.freeze({
    state: enumValue(publication.state, new Set(["ready", "empty", "invalidated"]), code),
    requestedGeneration: nullableCount(publication.requestedGeneration),
    preparedGeneration: nullableCount(publication.preparedGeneration),
    publishedGeneration: nullableCount(publication.publishedGeneration),
    publishedAt: nullableTime(publication.publishedAt),
  });
  if (projectedPublication.requestedGeneration !== null
      && [projectedPublication.preparedGeneration, projectedPublication.publishedGeneration]
        .some(value => value !== null && value > projectedPublication.requestedGeneration)) invalid(code);
  const projectedHistory = Object.freeze({
    resolvedDays: count(history.resolvedDays, code),
    requiredDays: count(history.requiredDays, code),
    activeDay: history.activeDay === null ? null : calendarDay(history.activeDay, code),
    completeAccounts: nullableCount(history.completeAccounts),
    requiredAccounts: nullableCount(history.requiredAccounts),
  });
  if (projectedHistory.requiredDays > 70
      || projectedHistory.resolvedDays > projectedHistory.requiredDays
      || (projectedHistory.completeAccounts !== null && projectedHistory.requiredAccounts !== null
        && projectedHistory.completeAccounts > projectedHistory.requiredAccounts)) invalid(code);
  let preparation = null;
  const hasPreparation = progress.schemaVersion === 2 || optionalPreparation;
  if (hasPreparation && progress.preparation !== null) {
    const source = closed(progress.preparation, [
      "trackedDays", "completeDays", "buildingDays", "retiringDays", "checkpointSteps",
      "quotaObservations", "usageEvents",
    ]);
    preparation = Object.freeze({
      trackedDays: count(source.trackedDays, code),
      completeDays: count(source.completeDays, code),
      buildingDays: count(source.buildingDays, code),
      retiringDays: count(source.retiringDays, code),
      checkpointSteps: count(source.checkpointSteps, code),
      quotaObservations: count(source.quotaObservations, code),
      usageEvents: count(source.usageEvents, code),
    });
    if (preparation.completeDays + preparation.buildingDays + preparation.retiringDays
          !== preparation.trackedDays) invalid(code);
  }
  return Object.freeze({
    schemaVersion: progress.schemaVersion,
    generatedAt: timestamp(progress.generatedAt),
    publication: projectedPublication,
    work: Object.freeze({
      state: enumValue(work.state, new Set(["idle", "queued", "building", "paused", "unavailable"]), code),
      phase: nullableEnum(work.phase, ["current", "history", "daily", "publication"]),
      updatedAt: nullableTime(work.updatedAt),
      trigger: nullableEnum(work.trigger, ["contribution", "correction", "day_boundary", "method_change", "reconciliation", "privacy"]),
      restartReason: nullableEnum(work.restartReason, ["input_changed", "lease_expired", "method_changed", "retry"]),
    }),
    history: projectedHistory,
    ...(hasPreparation ? { preparation } : {}),
    ...(progress.schemaVersion === 3
      ? { graph: projectGraphRebuild(progress.graph, code, closed, nullableTime) }
      : {}),
    ...(hasPipeline ? { pipeline: projectPipeline(progress.pipeline, code, closed, nullableTime) } : {}),
  });
}

/** Full-refresh origin evidence. Unobserved execution and incremental counters
 * have closed unavailable states; missing cursors and bounded totals are null. */
function projectFreshFullRefreshProgress(candidate, code, closed, nullableTime) {
  const source = closed(candidate, ["schemaVersion", "generatedAt", "pipeline", "publication", "work", "history", "graph", "v12Freshness"]);
  const { v12Freshness, ...base } = source;
  const progress = projectFullRefreshProgress({ ...base, schemaVersion: 4 }, code, closed, nullableTime);
  const freshness = closed(v12Freshness, ["state", "latestHeadUpdatedAt", "latestActivationRecordedAt", "latestActivatedThroughDay"]);
  const state = enumValue(freshness.state, new Set(["available", "unavailable"]), code);
  const latestHeadUpdatedAt = nullableTime(freshness.latestHeadUpdatedAt);
  const latestActivationRecordedAt = nullableTime(freshness.latestActivationRecordedAt);
  const latestActivatedThroughDay = freshness.latestActivatedThroughDay === null ? null : calendarDay(freshness.latestActivatedThroughDay, code);
  if ((state === "unavailable") !== (progress.pipeline.ingestion.v12Heads === null)
      || (state === "unavailable" && (latestHeadUpdatedAt !== null || latestActivationRecordedAt !== null || latestActivatedThroughDay !== null))
      || (state === "available" && (progress.pipeline.ingestion.v12Heads === 0) !== (latestHeadUpdatedAt === null))
      || (latestActivationRecordedAt === null) !== (latestActivatedThroughDay === null)
      || (latestHeadUpdatedAt === null && latestActivationRecordedAt !== null)) invalid(code);
  return Object.freeze({ ...progress, schemaVersion: 5,
    v12Freshness: Object.freeze({ state, latestHeadUpdatedAt, latestActivationRecordedAt, latestActivatedThroughDay }) });
}

function projectFullRefreshProgress(candidate, code, closed, nullableTime) {
  const nullableCount = value => value === null ? null : count(value, code);
  const nullableDay = value => value === null ? null : calendarDay(value, code);
  const unavailable = value => {
    if (closed(value, ["status"]).status !== "unavailable") invalid(code);
    return Object.freeze({ status: "unavailable" });
  };
  const progress = closed(candidate, ["schemaVersion", "generatedAt", "pipeline", "publication", "work", "history", "graph"]);
  const pipeline = closed(progress.pipeline, ["ingestion", "delivery", "daily"]);
  const ingestion = closed(pipeline.ingestion, ["journalHead", "latestRecordedAt", "v12Heads", "v12Days", "pendingActivations"]);
  const delivery = closed(pipeline.delivery, ["appliedSequence", "pendingChanges", "pendingOwnerActivations", "current"]);
  const daily = closed(pipeline.daily, ["queuedDays", "oldestQueuedDay", "newestQueuedDay", "lastReleasedAt", "releasedLastHour"]);
  const publication = closed(progress.publication, ["publishedDays", "latestEvidenceDay", "preview"]);
  const preview = closed(publication.preview, ["state", "computedAt"]);
  const work = closed(progress.work, ["currentState", "lastRun", "nextScheduledAt", "scheduleState"]);
  if (work.currentState !== "unavailable" || work.scheduleState !== "unavailable") invalid(code);
  let lastRun = null;
  if (work.lastRun !== null) {
    const run = closed(work.lastRun, ["state", "startedAt", "finishedAt", "kernelId", "owners", "ownerDays"]);
    lastRun = Object.freeze({
      state: enumValue(run.state, new Set(["complete", "failed"]), code),
      startedAt: nullableTime(run.startedAt), finishedAt: nullableTime(run.finishedAt),
      kernelId: run.kernelId === null ? null : positiveInteger(run.kernelId, code),
      owners: count(run.owners, code), ownerDays: count(run.ownerDays, code),
    });
    if (lastRun.startedAt === null || lastRun.finishedAt === null || lastRun.finishedAt < lastRun.startedAt) invalid(code);
  }
  const projected = Object.freeze({
    schemaVersion: 4, generatedAt: nullableTime(progress.generatedAt),
    pipeline: Object.freeze({
      ingestion: Object.freeze({ journalHead: nullableCount(ingestion.journalHead), latestRecordedAt: nullableTime(ingestion.latestRecordedAt),
        v12Heads: nullableCount(ingestion.v12Heads), v12Days: nullableCount(ingestion.v12Days), pendingActivations: nullableCount(ingestion.pendingActivations) }),
      delivery: Object.freeze({ appliedSequence: nullableCount(delivery.appliedSequence), pendingChanges: nullableCount(delivery.pendingChanges),
        pendingOwnerActivations: nullableCount(delivery.pendingOwnerActivations), current: unavailable(delivery.current) }),
      daily: Object.freeze({ queuedDays: nullableCount(daily.queuedDays), oldestQueuedDay: nullableDay(daily.oldestQueuedDay),
        newestQueuedDay: nullableDay(daily.newestQueuedDay), lastReleasedAt: nullableTime(daily.lastReleasedAt), releasedLastHour: count(daily.releasedLastHour, code) }),
    }),
    publication: Object.freeze({ publishedDays: count(publication.publishedDays, code), latestEvidenceDay: nullableDay(publication.latestEvidenceDay),
      preview: Object.freeze({ state: enumValue(preview.state, new Set(["recorded", "unavailable", "not_recorded"]), code), computedAt: nullableTime(preview.computedAt) }) }),
    work: Object.freeze({ currentState: "unavailable", lastRun, nextScheduledAt: nullableTime(work.nextScheduledAt), scheduleState: "unavailable" }),
    history: unavailable(progress.history), graph: unavailable(progress.graph),
  });
  const { ingestion: head, delivery: sent, daily: queue } = projected.pipeline;
  const previewRead = projected.publication.preview;
  if (projected.generatedAt === null || projected.work.nextScheduledAt === null
      || projected.work.nextScheduledAt <= projected.generatedAt
      || (head.journalHead === null) !== (head.latestRecordedAt === null)
      || (sent.appliedSequence !== null && sent.appliedSequence > (head.journalHead ?? 0))
      || (sent.appliedSequence === null && (sent.pendingChanges !== null || queue.queuedDays !== null))
      || (sent.pendingChanges === null) !== (sent.pendingOwnerActivations === null)
      || (sent.pendingChanges === null && queue.queuedDays !== null)
      || (sent.pendingChanges !== null && sent.pendingOwnerActivations > sent.pendingChanges)
      || ((queue.queuedDays === null || queue.queuedDays === 0) !== (queue.oldestQueuedDay === null))
      || (queue.oldestQueuedDay === null) !== (queue.newestQueuedDay === null)
      || (queue.oldestQueuedDay !== null && queue.oldestQueuedDay > queue.newestQueuedDay)
      || (projected.publication.publishedDays === 0) !== (projected.publication.latestEvidenceDay === null)
      || (previewRead.state === "not_recorded") !== (previewRead.computedAt === null)) invalid(code);
  return projected;
}

/** Where analytics processing stands, as counts, UTC days and instants only.
 * A contradiction between the counts is a broken read, never something to
 * clamp: the view then reports the pipeline as unreadable. */
function projectPipeline(value, code, closed, nullableTime) {
  if (value === null) return null;
  const pipeline = closed(value, ["ingestion", "delivery", "daily"]);
  const ingestion = closed(pipeline.ingestion, ["journalHead", "latestRecordedAt"]);
  const delivery = closed(pipeline.delivery, ["appliedSequence", "pendingChanges", "pendingActivations", "current"]);
  const daily = closed(pipeline.daily, [
    "queuedDays", "oldestQueuedDay", "newestQueuedDay", "lastReleasedAt", "releasedLastHour",
  ]);
  const nullableDay = (day) => day === null ? null : calendarDay(day, code);
  let current = null;
  if (delivery.current !== null) {
    const position = closed(delivery.current, ["fromDay", "throughDay", "nextDay", "daysDone", "daysTotal"]);
    current = Object.freeze({
      fromDay: calendarDay(position.fromDay, code),
      throughDay: calendarDay(position.throughDay, code),
      nextDay: calendarDay(position.nextDay, code),
      daysDone: count(position.daysDone, code),
      daysTotal: positiveInteger(position.daysTotal, code),
    });
    if (current.fromDay > current.throughDay || current.daysDone > current.daysTotal) invalid(code);
  }
  const projected = Object.freeze({
    ingestion: Object.freeze({
      journalHead: count(ingestion.journalHead, code),
      latestRecordedAt: nullableTime(ingestion.latestRecordedAt),
    }),
    delivery: Object.freeze({
      appliedSequence: count(delivery.appliedSequence, code),
      pendingChanges: count(delivery.pendingChanges, code),
      pendingActivations: count(delivery.pendingActivations, code),
      current,
    }),
    daily: Object.freeze({
      queuedDays: count(daily.queuedDays, code),
      oldestQueuedDay: nullableDay(daily.oldestQueuedDay),
      newestQueuedDay: nullableDay(daily.newestQueuedDay),
      lastReleasedAt: nullableTime(daily.lastReleasedAt),
      releasedLastHour: count(daily.releasedLastHour, code),
    }),
  });
  const { delivery: sent, daily: queue } = projected;
  if (sent.appliedSequence > projected.ingestion.journalHead || sent.pendingActivations > sent.pendingChanges
      || (queue.queuedDays === 0) !== (queue.oldestQueuedDay === null)
      || (queue.oldestQueuedDay === null) !== (queue.newestQueuedDay === null)
      || (queue.oldestQueuedDay !== null && queue.oldestQueuedDay > queue.newestQueuedDay)) invalid(code);
  return projected;
}

/** The typed-storage rebuild view: a closed, aggregate-only description of the
 * graph window. Every count is an exact integer the reader recorded, so a
 * violated invariant is a broken read, never something to round or infer. */
function projectGraphRebuild(value, code, closed, nullableTime) {
  const graph = closed(value, [
    "window", "owners", "currentFits", "days", "refusals", "work",
    "throughput", "retirement",
  ]);
  const codeWord = candidate => {
    if (!ADMIN_GRAPH_CODE_PATTERN.test(string(candidate, code))) invalid(code);
    return candidate;
  };
  const nullableCount = candidate => candidate === null ? null : count(candidate, code);
  const source = closed(graph.window, ["days", "from", "to"]);
  const window = Object.freeze({
    days: count(source.days, code),
    from: calendarDay(source.from, code),
    to: calendarDay(source.to, code),
  });
  const span = (Date.parse(`${window.to}T00:00:00.000Z`)
    - Date.parse(`${window.from}T00:00:00.000Z`)) / 86_400_000;
  if (window.days > ADMIN_GRAPH_MAX_WINDOW_DAYS || span !== window.days - 1) invalid(code);
  const owners = Object.freeze({
    active: count(closed(graph.owners, ["active"]).active, code),
  });
  // Fits are stored as JSON arrays, so an unusable fit is an empty array with
  // no recorded reason: the day-level refusal buckets have no fits counterpart.
  const fitsSource = closed(graph.currentFits, ["day", "ready", "noFit", "missing"]);
  const currentFits = Object.freeze({
    day: calendarDay(fitsSource.day, code),
    ready: count(fitsSource.ready, code),
    noFit: count(fitsSource.noFit, code),
    missing: count(fitsSource.missing, code),
  });
  if (currentFits.ready + currentFits.noFit + currentFits.missing !== owners.active) invalid(code);
  const entries = array(graph.days, code);
  if (entries.length !== window.days) invalid(code);
  const days = Object.freeze(entries.map((candidate, index) => {
    const entry = closed(candidate, [
      "day", "ready", "refused", "unsupported", "missing", "published", "publishedAt",
    ]);
    const projected = Object.freeze({
      day: calendarDay(entry.day, code),
      ready: count(entry.ready, code),
      refused: count(entry.refused, code),
      unsupported: count(entry.unsupported, code),
      missing: count(entry.missing, code),
      published: boolean(entry.published, code),
      publishedAt: nullableTime(entry.publishedAt),
    });
    if (projected.ready + projected.refused + projected.unsupported + projected.missing
        !== owners.active) invalid(code);
    // Newest first, strictly descending, anchored on the declared window.
    const expectedEdge = index === 0 ? window.to : index === entries.length - 1 ? window.from : null;
    if (expectedEdge !== null && projected.day !== expectedEdge) invalid(code);
    if (index > 0 && projected.day >= calendarDay(entries[index - 1].day, code)) invalid(code);
    return projected;
  }));
  const refusalEntries = boundedArray(graph.refusals, ADMIN_GRAPH_MAX_REFUSALS, code);
  const seenRefusals = new Set();
  const refusals = Object.freeze(refusalEntries.map(candidate => {
    const refusal = closed(candidate, ["reason", "owners"]);
    const projected = Object.freeze({
      reason: codeWord(refusal.reason),
      owners: count(refusal.owners, code),
    });
    if (seenRefusals.has(projected.reason)) invalid(code);
    seenRefusals.add(projected.reason);
    return projected;
  }));
  const work = closed(graph.work, [
    "state", "activeDay", "activeMetric", "leaseExpiresAt", "selections", "checkpoints",
  ]);
  const selections = closed(work.selections, ["pending", "claimed"]);
  // A counter the reader could not finish within its cap is null, never 0.
  const checkpoints = work.checkpoints === null
    ? null
    : closed(work.checkpoints, ["stages", "parts", "bytes", "phases"]);
  const phases = checkpoints === null
    ? []
    : boundedArray(checkpoints.phases, ADMIN_GRAPH_MAX_PHASES, code);
  const seenPhases = new Set();
  const throughput = closed(graph.throughput, [
    "resultsLastHour", "resultsLast6Hours", "remainingResults", "estimatedHoursRemaining",
  ]);
  const resultsLastHour = nullableCount(throughput.resultsLastHour);
  const resultsLast6Hours = nullableCount(throughput.resultsLast6Hours);
  const estimate = throughput.estimatedHoursRemaining;
  if (estimate !== null
      && (typeof estimate !== "number" || !Number.isFinite(estimate) || estimate < 0)) invalid(code);
  // An estimate cannot survive the rate it was derived from going uncounted.
  if (estimate !== null && (resultsLastHour === null || resultsLast6Hours === null)) invalid(code);
  return Object.freeze({
    window,
    owners,
    currentFits,
    days,
    refusals,
    work: Object.freeze({
      state: enumValue(work.state, ADMIN_GRAPH_WORK_STATES, code),
      activeDay: work.activeDay === null ? null : calendarDay(work.activeDay, code),
      activeMetric: work.activeMetric === null
        ? null
        : enumValue(work.activeMetric, ADMIN_GRAPH_METRICS, code),
      leaseExpiresAt: nullableTime(work.leaseExpiresAt),
      selections: Object.freeze({
        pending: count(selections.pending, code),
        claimed: count(selections.claimed, code),
      }),
      checkpoints: checkpoints === null ? null : Object.freeze({
        stages: count(checkpoints.stages, code),
        parts: count(checkpoints.parts, code),
        bytes: count(checkpoints.bytes, code),
        phases: Object.freeze(phases.map(candidate => {
          const entry = closed(candidate, ["phase", "stages", "parts"]);
          const phase = codeWord(entry.phase);
          if (seenPhases.has(phase)) invalid(code);
          seenPhases.add(phase);
          return Object.freeze({
            phase,
            stages: count(entry.stages, code),
            parts: count(entry.parts, code),
          });
        })),
      }),
    }),
    throughput: Object.freeze({
      resultsLastHour,
      resultsLast6Hours,
      remainingResults: count(throughput.remainingResults, code),
      estimatedHoursRemaining: estimate,
    }),
    retirement: Object.freeze({
      staleResults: nullableCount(closed(graph.retirement, ["staleResults"]).staleResults),
    }),
  });
}

function boundedArray(value, maximum, code) {
  const values = array(value, code);
  if (values.length > maximum) invalid(code);
  return values;
}

function projectAllowancePreviewCoverage(value) {
  if (value === undefined || value === null) return null;
  const code = "ADMIN_ALLOWANCE_PREVIEW_INVALID";
  const coverage = record(value, code);
  const projected = Object.freeze({
    uploadingParticipantCount: count(coverage.uploadingParticipantCount, code),
    cachedParticipantCount: count(coverage.cachedParticipantCount, code),
    recentFittedParticipantCount: count(coverage.recentFittedParticipantCount, code),
    mergeEligibleParticipantCount: count(coverage.mergeEligibleParticipantCount, code),
    noQualifyingFitParticipantCount: count(
      coverage.noQualifyingFitParticipantCount,
      code,
    ),
    noRecentFitParticipantCount: count(coverage.noRecentFitParticipantCount, code),
    unsupportedPlanParticipantCount: count(
      coverage.unsupportedPlanParticipantCount,
      code,
    ),
  });
  const gapCount = projected.noQualifyingFitParticipantCount
    + projected.noRecentFitParticipantCount
    + projected.unsupportedPlanParticipantCount;
  if (projected.cachedParticipantCount > projected.uploadingParticipantCount
      || projected.recentFittedParticipantCount > projected.cachedParticipantCount
      || projected.mergeEligibleParticipantCount > projected.recentFittedParticipantCount
      || gapCount !== projected.uploadingParticipantCount
        - projected.mergeEligibleParticipantCount) {
    invalid(code);
  }
  return projected;
}

function projectAllowancePreviewSummary(value) {
  const code = "ADMIN_ALLOWANCE_PREVIEW_INVALID";
  const summary = record(value, code);
  const fitCount = count(summary.fitCount, code);
  const participantCount = count(summary.participantCount, code);
  if ((fitCount === 0) !== (participantCount === 0)
      || participantCount > fitCount) {
    invalid(code);
  }
  if (fitCount === 0) {
    if (summary.centralUsd !== null || summary.band80Usd !== null) invalid(code);
    return Object.freeze({
      fitCount,
      participantCount,
      centralUsd: null,
      band80Usd: null,
    });
  }
  const centralUsd = positiveNumber(summary.centralUsd, code);
  let band80Usd = null;
  if (summary.band80Usd !== null) {
    const band = record(summary.band80Usd, code);
    const lowerUsd = positiveNumber(band.lowerUsd, code);
    const upperUsd = positiveNumber(band.upperUsd, code);
    if (upperUsd < lowerUsd
        || centralUsd < lowerUsd
        || centralUsd > upperUsd) {
      invalid(code);
    }
    band80Usd = Object.freeze({ lowerUsd, upperUsd });
  }
  if ((fitCount >= 3) !== (band80Usd !== null)) invalid(code);
  return Object.freeze({
    fitCount,
    participantCount,
    centralUsd,
    band80Usd,
  });
}

// The authenticated origin supplies this binding after validating the stored
// preview against its verified catalog snapshot. Retained rosters travel with
// the binding because browser and origin releases can be independent.
function projectAllowanceRoster(value, code) {
  const models = boundedArray(value, 4096, code);
  if (models.length === 0) invalid(code);
  const ids = new Set();
  return Object.freeze(models.map(entry => {
    const model = record(entry, code);
    if (Object.keys(model).sort().join("|") !== "allowanceTrack|label|modelId|pricingStatus"
        || typeof model.modelId !== "string" || !/^[A-Za-z0-9._:-]{1,64}$/u.test(model.modelId)
        || ids.has(model.modelId) || typeof model.label !== "string"
        || !/^[^\p{C}]{1,80}$/u.test(model.label)
        || !["primary", "spark"].includes(model.allowanceTrack)
        || !["published", "assumed_alias", "unpriced"].includes(model.pricingStatus)) invalid(code);
    ids.add(model.modelId);
    return Object.freeze({ modelId: model.modelId, label: model.label,
      allowanceTrack: model.allowanceTrack, pricingStatus: model.pricingStatus });
  }));
}

function projectAllowanceCatalogBinding(value, suppliedModels, code) {
  const binding = record(value, code);
  if (Object.keys(binding).sort().join("|") !== "catalogVersion|historicalCatalogs|models|schemaVersion"
      || binding.schemaVersion !== "admin-allowance-catalog-binding-v0.1") invalid(code);
  const versionOf = value => {
    if (typeof value !== "string" || !/^[A-Za-z0-9._:-]{1,128}$/u.test(value)) invalid(code);
    return value;
  };
  const version = versionOf(binding.catalogVersion);
  const models = projectAllowanceRoster(binding.models, code);
  if (models.length !== suppliedModels.length || models.some((model, index) => {
    const supplied = record(suppliedModels[index], code);
    return Object.keys(supplied).sort().join("|") !== "allowanceTrack|label|modelId|pricingStatus"
      || ["modelId", "label", "allowanceTrack", "pricingStatus"].some(key => supplied[key] !== model[key]);
  })) invalid(code);
  const catalogs = new Map([[version, { version, models }]]);
  const currentById = new Map(models.map(model => [model.modelId, model]));
  for (const entry of boundedArray(binding.historicalCatalogs, ADMIN_ALLOWANCE_PREVIEW_DAYS, code)) {
    const history = record(entry, code);
    if (Object.keys(history).sort().join("|") !== "catalogVersion|models") invalid(code);
    const historicalVersion = versionOf(history.catalogVersion);
    if (catalogs.has(historicalVersion)) invalid(code);
    const historicalModels = projectAllowanceRoster(history.models, code);
    if (historicalModels.some(model =>
      currentById.get(model.modelId)?.allowanceTrack !== model.allowanceTrack)) invalid(code);
    catalogs.set(historicalVersion, { version: historicalVersion, models: historicalModels });
  }
  for (const [catalogVersion, catalog] of catalogs) {
    const known = ADMIN_ALLOWANCE_PREVIEW_CATALOGS.find(([id]) => id === catalogVersion);
    if (known && (known[1].length !== catalog.models.length || known[1].some((model, index) =>
      ["modelId", "allowanceTrack", "pricingStatus"].some(key => model[key] !== catalog.models[index][key])))) invalid(code);
  }
  return { version, models, catalogs };
}

function projectBoundAllowanceDay(day, catalog, code) {
  // The shared reader checks the exact day envelope and counts. Validate the
  // tuples against the origin's bound primary roster for this date.
  const envelope = expandAdminModelHistoryDay({ ...day,
    catalogVersion: ADMIN_MODEL_HISTORY_CATALOG_VERSION, values: [] });
  const allowed = new Set(catalog.models.filter(model => model.allowanceTrack === "primary")
    .map(model => model.modelId));
  const values = boundedArray(day.values, allowed.size, code);
  if (envelope === null) invalid(code);
  const seen = new Set();
  const projected = values.map(tuple => {
    if (!Array.isArray(tuple) || tuple.length !== 3 || !allowed.has(tuple[0])
        || seen.has(tuple[0]) || typeof tuple[1] !== "number" || !Number.isFinite(tuple[1])
        || tuple[1] <= 0 || !Number.isSafeInteger(tuple[2]) || tuple[2] < 1
        || tuple[2] > envelope.fittedParticipantCount) invalid(code);
    seen.add(tuple[0]);
    return Object.freeze([...tuple]);
  }).sort((a, b) => a[0].localeCompare(b[0], "en"));
  const identified = new Map(projected.map(([id, capacityUsd, participantCount]) =>
    [id, Object.freeze({ capacityUsd, participantCount })]));
  const byModel = Object.freeze(Object.fromEntries(catalog.models.map(({ modelId, allowanceTrack }) =>
    [modelId, identified.get(modelId) ?? Object.freeze({ capacityUsd: null,
      participantCount: allowanceTrack === "primary" ? 0 : null })])));
  return Object.freeze({ ...envelope, catalogVersion: catalog.version,
    values: Object.freeze(projected), byModel });
}

function projectAllowanceModels(value, latestAllowedDay, modelBasis, catalogBinding) {
  const code = "ADMIN_ALLOWANCE_PREVIEW_INVALID";
  const models = record(value, code);
  if (models.basis !== modelBasis || models.gate !== ADMIN_ALLOWANCE_MODELS_GATE) invalid(code);
  const suppliedModels = array(models.modelConfig, code);
  const binding = catalogBinding === undefined ? null
    : projectAllowanceCatalogBinding(catalogBinding, suppliedModels, code);
  const catalogIndex = binding === null ? ADMIN_ALLOWANCE_PREVIEW_CATALOGS.findIndex(([, roster]) =>
    roster.length === suppliedModels.length && roster.every((model, index) =>
      suppliedModels[index]?.modelId === model.modelId
        && suppliedModels[index]?.allowanceTrack === model.allowanceTrack
        && suppliedModels[index]?.pricingStatus === model.pricingStatus))
    : ADMIN_ALLOWANCE_PREVIEW_CATALOGS.findIndex(([version]) => version === binding.version);
  if (binding === null && catalogIndex < 0) invalid(code);
  const expectedModels = binding?.models ?? ADMIN_ALLOWANCE_PREVIEW_CATALOGS[catalogIndex][1];
  const newerCatalogVersions = new Set(catalogIndex < 0 ? [] :
    ADMIN_ALLOWANCE_PREVIEW_CATALOGS.slice(0, catalogIndex).map(([version]) => version));
  const september23Catalog = expectedModels === SEPTEMBER23_ADMIN_MODEL_CONFIG;
  const modelConfig = suppliedModels.map((entry, index) => {
    const model = record(entry, code);
    const expected = expectedModels[index];
    if (!expected || model.modelId !== expected.modelId
        || typeof model.label !== "string" || model.label.length === 0 || model.label.length > 80
        || (september23Catalog && model.label !== expected.label)
        || model.allowanceTrack !== expected.allowanceTrack || model.pricingStatus !== expected.pricingStatus) invalid(code);
    return expected;
  });
  if (modelConfig.length !== expectedModels.length) invalid(code);
  let previousDay = "";
  const usedHistory = new Set();
  const days = boundedArray(models.days, ADMIN_ALLOWANCE_PREVIEW_DAYS, code).map((entry) => {
    const day = record(entry, code);
    const dayValue = calendarDay(day.day, code);
    if (dayValue <= previousDay || dayValue > latestAllowedDay) invalid(code);
    previousDay = dayValue;
    if (day.catalogVersion === undefined || newerCatalogVersions.has(day.catalogVersion)) invalid(code);
    if (binding !== null) {
      const catalog = binding.catalogs.get(day.catalogVersion);
      if (!catalog) invalid(code);
      if (day.catalogVersion !== binding.version) usedHistory.add(day.catalogVersion);
      return projectBoundAllowanceDay(day, catalog, code);
    }
    const projected = expandAdminModelHistoryDay(day);
    if (projected === null || projected.values.some(([id]) => !modelConfig.some(model => model.modelId === id))) invalid(code);
    return projected;
  });
  if (binding !== null && usedHistory.size !== binding.catalogs.size - 1) invalid(code);
  return Object.freeze({ modelConfig: Object.freeze(modelConfig), basis: modelBasis,
    gate: ADMIN_ALLOWANCE_MODELS_GATE, days: Object.freeze(days) });
}

/**
 * Fail-closed projection for the owner-only preview. Version and declared
 * basis select one exact plan/model contract; published amounts are preserved.
 */
export function projectAdminAllowancePreview(value) {
  const code = "ADMIN_ALLOWANCE_PREVIEW_INVALID";
  const preview = record(value, code);
  const contract = Object.hasOwn(ADMIN_ALLOWANCE_PREVIEW_CONTRACTS, preview.schemaVersion)
    ? ADMIN_ALLOWANCE_PREVIEW_CONTRACTS[preview.schemaVersion] : null;
  if (contract === null
      || preview.basis !== contract.basis
      || preview.referencePlanType !== "pro"
      || preview.trailingDays !== 30
      || preview.qualification !== "shared_reset_fit_gates_25pp_span_floor"
      || preview.spanFloorPp !== 25) {
    invalid(code);
  }
  if (preview.catalogBinding !== undefined && preview.schemaVersion !== "admin-community-allowance-preview-v0.5") invalid(code);
  const from = calendarDay(preview.from, code);
  const to = calendarDay(preview.to, code);
  const plans = array(preview.plans, code).map((value, index) => {
    const plan = record(value, code);
    const expected = contract.plans[index];
    if (!expected
        || plan.planType !== expected.planType
        || plan.label !== expected.label
        || plan.multiplier !== expected.multiplier) {
      invalid(code);
    }
    return expected;
  });
  if (plans.length !== contract.plans.length) invalid(code);
  const expectedPlanKeys = contract.plans
    .map((plan) => plan.planType)
    .sort();
  const days = array(preview.days, code).map((value, index) => {
    const day = record(value, code);
    const dayValue = calendarDay(day.day, code);
    const expectedDay = new Date(
      Date.parse(`${from}T00:00:00.000Z`) + index * 24 * 60 * 60 * 1000,
    ).toISOString().slice(0, 10);
    if (dayValue !== expectedDay) invalid(code);
    const byPlanType = record(day.byPlanType, code);
    if (Object.keys(byPlanType).sort().join("|") !== expectedPlanKeys.join("|")) {
      invalid(code);
    }
    return Object.freeze({
      day: dayValue,
      combined: projectAllowancePreviewSummary(day.combined),
      byPlanType: Object.freeze(Object.fromEntries(
        contract.plans.map((plan) => [
          plan.planType,
          projectAllowancePreviewSummary(byPlanType[plan.planType]),
        ]),
      )),
    });
  });
  if (days.length !== ADMIN_ALLOWANCE_PREVIEW_DAYS
      || days[0]?.day !== from
      || days.at(-1)?.day !== to) {
    invalid(code);
  }
  return Object.freeze({
    schemaVersion: preview.schemaVersion,
    generatedAt: string(preview.generatedAt, code),
    from,
    to,
    basis: contract.basis,
    referencePlanType: "pro",
    trailingDays: 30,
    qualification: preview.qualification,
    spanFloorPp: preview.schemaVersion === ADMIN_ALLOWANCE_PREVIEW_SCHEMA_VERSION ? 40 : preview.spanFloorPp,
    plans: Object.freeze(plans),
    days: Object.freeze(days),
    coverage: projectAllowancePreviewCoverage(preview.coverage),
    models: projectAllowanceModels(preview.models, to, contract.modelBasis, preview.catalogBinding),
  });
}

function projectAdminEventSeries(value, generatedDay, expectedStartsAt) {
  const code = "ADMIN_METRICS_HISTORY_INVALID";
  const series = record(value, code);
  const byDayStartsAt = calendarDay(series.byDayStartsAt, code);
  if (byDayStartsAt !== expectedStartsAt) invalid(code);
  const byDay = boundedArray(series.byDay, ADMIN_METRICS_HISTORY_MAX_DAYS, code)
    .map((candidate) => {
      const row = record(candidate, code);
      return Object.freeze({
        day: calendarDay(row.day, code),
        count: count(row.count, code),
      });
    });
  let previousDay = null;
  for (const row of byDay) {
    if ((previousDay !== null && row.day <= previousDay)
        || row.day < byDayStartsAt
        || row.day > generatedDay) {
      invalid(code);
    }
    previousDay = row.day;
  }
  const total = count(series.total, code);
  const last24Hours = count(series.last24Hours, code);
  const previous24Hours = count(series.previous24Hours, code);
  if (last24Hours > total || previous24Hours > total) invalid(code);
  return Object.freeze({
    total,
    last24Hours,
    previous24Hours,
    byDayStartsAt,
    byDay: Object.freeze(byDay),
  });
}

/**
 * Fail-closed projection for the single aggregate history payload. New gauge
 * names are additive: the projector accepts only bounded, non-negative safe
 * integer values, while the renderer decides which known metric each key can
 * support. Missing new gauges remain an explicit history gap.
 */
export function projectAdminMetricsHistory(value) {
  const code = "ADMIN_METRICS_HISTORY_INVALID";
  const history = record(value, code);
  if (history.schemaVersion !== ADMIN_METRICS_HISTORY_SCHEMA_VERSION) invalid(code);
  const generatedAt = isoTimestamp(history.generatedAt, code);
  const generatedEpoch = Date.parse(generatedAt);
  const generatedDay = generatedAt.slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/u.test(generatedDay)) invalid(code);
  const expectedStartsAtDate = new Date(`${generatedDay}T00:00:00.000Z`);
  expectedStartsAtDate.setUTCDate(expectedStartsAtDate.getUTCDate() - 29);
  const expectedStartsAt = expectedStartsAtDate.toISOString().slice(0, 10);
  const events = record(history.events, code);
  const eventNames = [
    "participants",
    "webSessions",
    "devicePairings",
    "deviceCredentials",
    "deviceConsents",
    "uploadedChunks",
    "acceptedUploads",
    "uploadedRecords",
    "uploadingParticipants",
  ];
  const projectedEvents = Object.fromEntries(eventNames.map((name) => [
    name,
    projectAdminEventSeries(events[name], generatedDay, expectedStartsAt),
  ]));
  const downloads = record(history.downloads, code);
  const downloadStartsAt = calendarDay(downloads.byDayStartsAt, code);
  if (downloadStartsAt !== expectedStartsAt) invalid(code);
  const downloadRows = boundedArray(
    downloads.byDay,
    ADMIN_METRICS_HISTORY_MAX_DAYS,
    code,
  ).map((candidate) => {
    const row = record(candidate, code);
    return Object.freeze({
      day: calendarDay(row.day, code),
      cumulativeDmgDownloads: count(row.cumulativeDmgDownloads, code),
    });
  });
  let previousDownloadDay = null;
  for (const row of downloadRows) {
    if ((previousDownloadDay !== null && row.day <= previousDownloadDay)
        || row.day < downloadStartsAt
        || row.day > generatedDay) {
      invalid(code);
    }
    previousDownloadDay = row.day;
  }
  const downloadsAvailable = boolean(downloads.available, code);
  if (!downloadsAvailable && downloadRows.length !== 0) invalid(code);

  const gauges = record(history.gauges, code);
  const gaugeKeyPattern = /^[A-Za-z][A-Za-z0-9_]{0,79}$/u;
  const snapshots = boundedArray(
    gauges.snapshots,
    ADMIN_METRICS_HISTORY_MAX_SNAPSHOTS,
    code,
  ).map((candidate) => {
    const snapshot = record(candidate, code);
    const capturedAt = isoTimestamp(snapshot.capturedAt, code);
    const rawMetrics = record(snapshot.metrics, code);
    const entries = Object.entries(rawMetrics);
    if (entries.length > ADMIN_METRICS_HISTORY_MAX_GAUGES) invalid(code);
    const metrics = {};
    for (const [key, metricValue] of entries) {
      if (!gaugeKeyPattern.test(key)) invalid(code);
      const projected = count(metricValue, code);
      if (key.endsWith("Bounded") && projected > 1) invalid(code);
      metrics[key] = projected;
    }
    return Object.freeze({ capturedAt, metrics: Object.freeze(metrics) });
  });
  let previousCapturedAt = -Infinity;
  const earliestSnapshotAt = generatedEpoch - 30 * 24 * 60 * 60 * 1_000;
  for (const snapshot of snapshots) {
    const capturedAt = Date.parse(snapshot.capturedAt);
    if (capturedAt < earliestSnapshotAt
        || capturedAt <= previousCapturedAt
        || capturedAt > generatedEpoch) invalid(code);
    previousCapturedAt = capturedAt;
  }
  return Object.freeze({
    schemaVersion: ADMIN_METRICS_HISTORY_SCHEMA_VERSION,
    generatedAt,
    events: Object.freeze(projectedEvents),
    downloads: Object.freeze({
      available: downloadsAvailable,
      byDayStartsAt: downloadStartsAt,
      byDay: Object.freeze(downloadRows),
    }),
    gauges: Object.freeze({ snapshots: Object.freeze(snapshots) }),
  });
}

function projectCollection(value, code = "ADMIN_OVERVIEW_INVALID") {
  const collection = record(value, code);
  const flags = {
    enrollment: boolean(collection.enrollment, code),
    uploadRegistration: boolean(collection.uploadRegistration, code),
    processing: boolean(collection.processing, code),
    publication: boolean(collection.publication, code),
  };
  const state = enumValue(collection.state, COLLECTION_STATES, code);
  const enabled = Object.values(flags).filter(Boolean).length;
  if ((state === "operational" && enabled !== 4)
      || (state === "contained" && enabled !== 0)
      || (state === "degraded" && (enabled === 0 || enabled === 4))) {
    invalid(code);
  }
  return Object.freeze({
    state,
    revision: positiveInteger(collection.revision, code),
    ...flags,
  });
}

function projectOverviewCounts(value) {
  const counts = record(value, "ADMIN_OVERVIEW_INVALID");
  const participants = record(counts.participants, "ADMIN_OVERVIEW_INVALID");
  const contributions = record(counts.contributions, "ADMIN_OVERVIEW_INVALID");
  const contributingAccounts = record(
    contributions.contributingAccounts,
    "ADMIN_OVERVIEW_INVALID",
  );
  const telemetry = record(contributions.telemetry, "ADMIN_OVERVIEW_INVALID");
  const incrementalChunks = record(
    contributions.incrementalChunks,
    "ADMIN_OVERVIEW_INVALID",
  );
  return Object.freeze({
    participants: Object.freeze({
      active: count(participants.active, "ADMIN_OVERVIEW_INVALID"),
      total: count(participants.total, "ADMIN_OVERVIEW_INVALID"),
      bounded: boolean(participants.bounded, "ADMIN_OVERVIEW_INVALID"),
      enrolledLast24Hours: count(
        participants.enrolledLast24Hours,
        "ADMIN_OVERVIEW_INVALID",
      ),
      enrolledLast7Days: count(
        participants.enrolledLast7Days,
        "ADMIN_OVERVIEW_INVALID",
      ),
    }),
    contributions: Object.freeze({
      contributingAccounts: Object.freeze({
        total: count(contributingAccounts.total, "ADMIN_OVERVIEW_INVALID"),
        bounded: boolean(
          contributingAccounts.bounded,
          "ADMIN_OVERVIEW_INVALID",
        ),
        acceptedLast24Hours: count(
          contributingAccounts.acceptedLast24Hours,
          "ADMIN_OVERVIEW_INVALID",
        ),
        acceptedLast7Days: count(
          contributingAccounts.acceptedLast7Days,
          "ADMIN_OVERVIEW_INVALID",
        ),
        acceptedLast30Days: count(
          contributingAccounts.acceptedLast30Days,
          "ADMIN_OVERVIEW_INVALID",
        ),
      }),
      telemetry: Object.freeze({
        accepted: count(telemetry.accepted, "ADMIN_OVERVIEW_INVALID"),
        total: count(telemetry.total, "ADMIN_OVERVIEW_INVALID"),
        bounded: boolean(telemetry.bounded, "ADMIN_OVERVIEW_INVALID"),
        acceptedLast24Hours: count(
          telemetry.acceptedLast24Hours,
          "ADMIN_OVERVIEW_INVALID",
        ),
        acceptedLast7Days: count(
          telemetry.acceptedLast7Days,
          "ADMIN_OVERVIEW_INVALID",
        ),
      }),
      incrementalChunks: Object.freeze({
        current: count(incrementalChunks.current, "ADMIN_OVERVIEW_INVALID"),
        total: count(incrementalChunks.total, "ADMIN_OVERVIEW_INVALID"),
        bounded: boolean(incrementalChunks.bounded, "ADMIN_OVERVIEW_INVALID"),
        acceptedLast24Hours: count(
          incrementalChunks.acceptedLast24Hours,
          "ADMIN_OVERVIEW_INVALID",
        ),
        acceptedLast7Days: count(
          incrementalChunks.acceptedLast7Days,
          "ADMIN_OVERVIEW_INVALID",
        ),
      }),
      acceptedLast24Hours: count(
        contributions.acceptedLast24Hours,
        "ADMIN_OVERVIEW_INVALID",
      ),
      acceptedLast7Days: count(
        contributions.acceptedLast7Days,
        "ADMIN_OVERVIEW_INVALID",
      ),
      latestAcceptedAt: nullableString(
        contributions.latestAcceptedAt,
        "ADMIN_OVERVIEW_INVALID",
      ),
      storedTelemetryRecords: count(
        contributions.storedTelemetryRecords,
        "ADMIN_OVERVIEW_INVALID",
      ),
      storedTelemetryRecordsBounded: boolean(
        contributions.storedTelemetryRecordsBounded,
        "ADMIN_OVERVIEW_INVALID",
      ),
    }),
  });
}

function projectQuarantine(value) {
  const quarantine = record(value, "ADMIN_OVERVIEW_INVALID");
  const pendingObjects = count(
    quarantine.pendingObjects,
    "ADMIN_OVERVIEW_INVALID",
  );
  const withinGrace = count(quarantine.withinGrace, "ADMIN_OVERVIEW_INVALID");
  const dueReferenced = count(
    quarantine.dueReferenced,
    "ADMIN_OVERVIEW_INVALID",
  );
  const dueUnreferenced = count(
    quarantine.dueUnreferenced,
    "ADMIN_OVERVIEW_INVALID",
  );
  const oldestRegisteredAt = nullableString(
    quarantine.oldestRegisteredAt,
    "ADMIN_OVERVIEW_INVALID",
  );
  const newestRegisteredAt = nullableString(
    quarantine.newestRegisteredAt,
    "ADMIN_OVERVIEW_INVALID",
  );
  const nextEligibleAt = nullableString(
    quarantine.nextEligibleAt,
    "ADMIN_OVERVIEW_INVALID",
  );
  const hasRegistrationBounds = oldestRegisteredAt !== null
    && newestRegisteredAt !== null;
  if (withinGrace + dueReferenced + dueUnreferenced !== pendingObjects
      || (pendingObjects === 0 && (
        oldestRegisteredAt !== null || newestRegisteredAt !== null
      ))
      || (pendingObjects > 0 && !hasRegistrationBounds)
      || (withinGrace === 0) !== (nextEligibleAt === null)) {
    invalid("ADMIN_OVERVIEW_INVALID");
  }
  return Object.freeze({
    pendingObjects,
    pendingObjectsBounded: boolean(
      quarantine.pendingObjectsBounded,
      "ADMIN_OVERVIEW_INVALID",
    ),
    gracePeriodMinutes: positiveInteger(
      quarantine.gracePeriodMinutes,
      "ADMIN_OVERVIEW_INVALID",
    ),
    cutoffAt: string(quarantine.cutoffAt, "ADMIN_OVERVIEW_INVALID"),
    withinGrace,
    dueReferenced,
    dueUnreferenced,
    oldestRegisteredAt,
    newestRegisteredAt,
    nextEligibleAt,
  });
}

function projectDailyPublication(value) {
  const publication = record(value, "ADMIN_OVERVIEW_INVALID");
  return Object.freeze({
    latestEvidenceDay: nullableString(
      publication.latestEvidenceDay,
      "ADMIN_OVERVIEW_INVALID",
    ),
    latestReleasedAt: nullableString(
      publication.latestReleasedAt,
      "ADMIN_OVERVIEW_INVALID",
    ),
    pendingRebuilds: count(
      publication.pendingRebuilds,
      "ADMIN_OVERVIEW_INVALID",
    ),
    pendingRebuildsBounded: boolean(
      publication.pendingRebuildsBounded,
      "ADMIN_OVERVIEW_INVALID",
    ),
  });
}

/** The closed state of a v0.6 overview block that has no source on the origin. */
function isUnavailableBlock(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    && Object.keys(value).length === 1 && value.status === "unavailable";
}

const UNAVAILABLE_BLOCK = Object.freeze({ status: "unavailable" });

function projectHistoricalPublication(value) {
  if (value === null) return null;
  const publication = record(value, "ADMIN_OVERVIEW_INVALID");
  return Object.freeze({
    publishedDays: count(
      publication.publishedDays,
      "ADMIN_OVERVIEW_INVALID",
    ),
    publishedDaysBounded: boolean(
      publication.publishedDaysBounded,
      "ADMIN_OVERVIEW_INVALID",
    ),
    latestEvidenceDay: nullableString(
      publication.latestEvidenceDay,
      "ADMIN_OVERVIEW_INVALID",
    ),
    latestComputedAt: nullableString(
      publication.latestComputedAt,
      "ADMIN_OVERVIEW_INVALID",
    ),
    previewState: enumValue(
      publication.previewState,
      new Set(["current", "stale", "not_published"]),
      "ADMIN_OVERVIEW_INVALID",
    ),
    previewGeneratedAt: nullableString(
      publication.previewGeneratedAt,
      "ADMIN_OVERVIEW_INVALID",
    ),
  });
}

function projectDistributionWindow(value) {
  const window = record(value, "ADMIN_OVERVIEW_INVALID");
  return Object.freeze({
    last24Hours: count(window.last24Hours, "ADMIN_OVERVIEW_INVALID"),
    last7Days: count(window.last7Days, "ADMIN_OVERVIEW_INVALID"),
  });
}

function projectDistributionRequests(value) {
  const requests = record(value, "ADMIN_OVERVIEW_INVALID");
  return Object.freeze({
    requests: projectDistributionWindow(requests.requests),
    sourceAddresses: projectDistributionWindow(requests.sourceAddresses),
  });
}

function projectDistribution(value) {
  const distribution = record(value, "ADMIN_OVERVIEW_INVALID");
  const methodology = record(
    distribution.methodology,
    "ADMIN_OVERVIEW_INVALID",
  );
  if (methodology.unit !== "distinct_source_ip_addresses"
      || methodology.lookbackDays !== 7
      || methodology.storesRawAddresses !== false) {
    invalid("ADMIN_OVERVIEW_INVALID");
  }

  const cloudflare = record(distribution.cloudflare, "ADMIN_OVERVIEW_INVALID");
  const cloudflareStatus = enumValue(
    cloudflare.status,
    DISTRIBUTION_SOURCE_STATUSES,
    "ADMIN_OVERVIEW_INVALID",
  );
  const observedVersions = array(
    cloudflare.observedVersions,
    "ADMIN_OVERVIEW_INVALID",
  ).map((value) => {
    const version = record(value, "ADMIN_OVERVIEW_INVALID");
    const client = enumValue(version.client, DISTRIBUTION_CLIENTS, "ADMIN_OVERVIEW_INVALID");
    const operatingSystem = enumValue(
      version.operatingSystem, DISTRIBUTION_OPERATING_SYSTEMS, "ADMIN_OVERVIEW_INVALID",
    );
    const architecture = enumValue(
      version.architecture, DISTRIBUTION_ARCHITECTURES, "ADMIN_OVERVIEW_INVALID",
    );
    if ((client === "native" && operatingSystem !== "macos")
        || (operatingSystem !== "macos" && architecture !== "x64")) {
      invalid("ADMIN_OVERVIEW_INVALID");
    }
    return Object.freeze({
      client,
      operatingSystem,
      architecture,
      version: nullableString(version.version, "ADMIN_OVERVIEW_INVALID"),
      requestsLast7Days: count(
        version.requestsLast7Days,
        "ADMIN_OVERVIEW_INVALID",
      ),
      sourceAddressesLast7Days: count(
        version.sourceAddressesLast7Days,
        "ADMIN_OVERVIEW_INVALID",
      ),
    });
  });
  // Older overview caches do not include totals. Never sum version rows: addresses overlap.
  let observedTotals = null;
  if (cloudflare.observedTotals != null) {
    const totals = record(cloudflare.observedTotals, "ADMIN_OVERVIEW_INVALID");
    const projectCounts = (value) => {
      const row = record(value, "ADMIN_OVERVIEW_INVALID");
      return Object.freeze({
        requestsLast7Days: count(row.requestsLast7Days, "ADMIN_OVERVIEW_INVALID"),
        sourceAddressesLast7Days: count(row.sourceAddressesLast7Days, "ADMIN_OVERVIEW_INVALID"),
      });
    };
    const overall = projectCounts(totals.overall);
    const platforms = boundedArray(totals.platforms, 3, "ADMIN_OVERVIEW_INVALID").map(value => {
      const row = record(value, "ADMIN_OVERVIEW_INVALID");
      return Object.freeze({
        operatingSystem: enumValue(row.operatingSystem, DISTRIBUTION_OPERATING_SYSTEMS, "ADMIN_OVERVIEW_INVALID"),
        ...projectCounts(row),
      });
    });
    if (platforms.length !== 3 || new Set(platforms.map(row => row.operatingSystem)).size !== 3
        || platforms.some(row => row.sourceAddressesLast7Days > overall.sourceAddressesLast7Days)
        || platforms.reduce((sum, row) => sum + row.requestsLast7Days, 0) !== overall.requestsLast7Days) {
      invalid("ADMIN_OVERVIEW_INVALID");
    }
    // Older cached overviews only contain OS totals. Keep the macOS subtotal
    // available without inventing an architecture breakdown for those reads.
    const macosArchitectures = totals.macosArchitectures === undefined
      ? null
      : boundedArray(totals.macosArchitectures, 2, "ADMIN_OVERVIEW_INVALID").map(value => {
        const row = record(value, "ADMIN_OVERVIEW_INVALID");
        return Object.freeze({
          architecture: enumValue(row.architecture, DISTRIBUTION_ARCHITECTURES, "ADMIN_OVERVIEW_INVALID"),
          ...projectCounts(row),
        });
      });
    if (macosArchitectures !== null) {
      const macos = platforms.find(row => row.operatingSystem === "macos");
      if (macosArchitectures.length !== 2
          || new Set(macosArchitectures.map(row => row.architecture)).size !== 2
          || macosArchitectures.some(row => row.sourceAddressesLast7Days > macos.sourceAddressesLast7Days)
          || macosArchitectures.reduce((sum, row) => sum + row.requestsLast7Days, 0)
            !== macos.requestsLast7Days
          || macosArchitectures.reduce((sum, row) => sum + row.sourceAddressesLast7Days, 0)
            < macos.sourceAddressesLast7Days) {
        invalid("ADMIN_OVERVIEW_INVALID");
      }
    }
    observedTotals = Object.freeze({
      platforms: Object.freeze(platforms),
      macosArchitectures: macosArchitectures === null ? null : Object.freeze(macosArchitectures),
      overall,
    });
  }
  const bySegment = boundedArray(
    cloudflare.bySegment ?? [],
    32,
    "ADMIN_OVERVIEW_INVALID",
  ).map((value) => {
    const segment = record(value, "ADMIN_OVERVIEW_INVALID");
    const startsAt = isoTimestamp(segment.startsAt, "ADMIN_OVERVIEW_INVALID");
    const endsAt = isoTimestamp(segment.endsAt, "ADMIN_OVERVIEW_INVALID");
    if (Date.parse(endsAt) <= Date.parse(startsAt)) invalid("ADMIN_OVERVIEW_INVALID");
    return Object.freeze({
      startsAt,
      endsAt,
      activeSourceAddresses: count(
        segment.activeSourceAddresses,
        "ADMIN_OVERVIEW_INVALID",
      ),
      preflightRequests: count(segment.preflightRequests, "ADMIN_OVERVIEW_INVALID"),
      sparkleCheckRequests: count(
        segment.sparkleCheckRequests,
        "ADMIN_OVERVIEW_INVALID",
      ),
      electronCheckRequests: count(
        segment.electronCheckRequests,
        "ADMIN_OVERVIEW_INVALID",
      ),
      sparkleDownloadRequests: count(
        segment.sparkleDownloadRequests,
        "ADMIN_OVERVIEW_INVALID",
      ),
      currentVersionSourceAddresses: segment.currentVersionSourceAddresses === null
        ? null
        : count(
          segment.currentVersionSourceAddresses,
          "ADMIN_OVERVIEW_INVALID",
        ),
    });
  });
  for (let index = 1; index < bySegment.length; index += 1) {
    if (bySegment[index].startsAt < bySegment[index - 1].endsAt) {
      invalid("ADMIN_OVERVIEW_INVALID");
    }
  }
  let cloudflareWindow = null;
  let activeSourceAddresses = null;
  let preflight = null;
  let sparkleChecks = null;
  let electronChecks = null;
  let sparkleDownloads = null;
  if (cloudflareStatus === "available") {
    if (cloudflare.reasonCode !== null
        || typeof cloudflare.sampled !== "boolean"
        || typeof cloudflare.bounded !== "boolean") {
      invalid("ADMIN_OVERVIEW_INVALID");
    }
    cloudflareWindow = record(cloudflare.window, "ADMIN_OVERVIEW_INVALID");
    activeSourceAddresses = projectDistributionWindow(
      cloudflare.activeSourceAddresses,
    );
    if (observedTotals && observedTotals.overall.sourceAddressesLast7Days !== activeSourceAddresses.last7Days) {
      invalid("ADMIN_OVERVIEW_INVALID");
    }
    preflight = projectDistributionRequests(cloudflare.preflight);
    sparkleChecks = projectDistributionRequests(cloudflare.sparkleChecks);
    electronChecks = projectDistributionRequests(cloudflare.electronChecks);
    sparkleDownloads = projectDistributionRequests(cloudflare.sparkleDownloads);
  } else if (cloudflare.window !== null
      || cloudflare.activeSourceAddresses !== null
      || cloudflare.preflight !== null
      || cloudflare.sparkleChecks !== null
      || cloudflare.electronChecks !== null
      || cloudflare.sparkleDownloads !== null
      || cloudflare.sampled !== null
      || cloudflare.bounded !== null
      || cloudflare.currentVersion !== null
      || cloudflare.currentVersionSourceAddresses !== null
      || observedTotals !== null
      || observedVersions.length !== 0
      || bySegment.length !== 0
      || cloudflare.observedVersionsBounded !== false
      || typeof cloudflare.reasonCode !== "string") {
    invalid("ADMIN_OVERVIEW_INVALID");
  }
  const currentVersion = nullableString(
    cloudflare.currentVersion,
    "ADMIN_OVERVIEW_INVALID",
  );
  const currentVersionSourceAddresses = cloudflare.currentVersionSourceAddresses
    === null
    ? null
    : projectDistributionWindow(cloudflare.currentVersionSourceAddresses);
  if ((currentVersion === null) !== (currentVersionSourceAddresses === null)) {
    invalid("ADMIN_OVERVIEW_INVALID");
  }
  if (bySegment.some((segment) => (
    (segment.currentVersionSourceAddresses === null) !== (currentVersion === null)
  ))) {
    invalid("ADMIN_OVERVIEW_INVALID");
  }

  const github = record(distribution.github, "ADMIN_OVERVIEW_INVALID");
  const githubStatus = enumValue(
    github.status,
    DISTRIBUTION_SOURCE_STATUSES,
    "ADMIN_OVERVIEW_INVALID",
  );
  const projectGithubRelease = (value) => {
    const candidate = record(value, "ADMIN_OVERVIEW_INVALID");
    const installerSource = record(candidate.installerDownloads, "ADMIN_OVERVIEW_INVALID");
    const installerKeys = ["macArm64", "macX64", "windowsX64", "linuxX64"];
    if (Object.keys(installerSource).length !== installerKeys.length
        || installerKeys.some(key => !Object.hasOwn(installerSource, key))) {
      invalid("ADMIN_OVERVIEW_INVALID");
    }
    const installerDownloads = Object.freeze(Object.fromEntries(
      installerKeys.map(key => [key, installerSource[key] === null
        ? null : count(installerSource[key], "ADMIN_OVERVIEW_INVALID")]),
    ));
    const release = Object.freeze({
      id: positiveInteger(candidate.id, "ADMIN_OVERVIEW_INVALID"),
      tag: string(candidate.tag, "ADMIN_OVERVIEW_INVALID"),
      publishedAt: string(candidate.publishedAt, "ADMIN_OVERVIEW_INVALID"),
      prerelease: boolean(candidate.prerelease, "ADMIN_OVERVIEW_INVALID"),
      dmgDownloads: count(candidate.dmgDownloads, "ADMIN_OVERVIEW_INVALID"),
      allAssetDownloads: count(
        candidate.allAssetDownloads,
        "ADMIN_OVERVIEW_INVALID",
      ),
      dmgAssetCount: count(candidate.dmgAssetCount, "ADMIN_OVERVIEW_INVALID"),
      assetCount: count(candidate.assetCount, "ADMIN_OVERVIEW_INVALID"),
      installerDownloads,
    });
    if (release.dmgDownloads > release.allAssetDownloads
        || release.dmgAssetCount > release.assetCount
        || (installerDownloads.macArm64 ?? 0) + (installerDownloads.macX64 ?? 0)
          > release.dmgDownloads
        || Object.values(installerDownloads).reduce((sum, value) => sum + (value ?? 0), 0)
          > release.allAssetDownloads) {
      invalid("ADMIN_OVERVIEW_INVALID");
    }
    return release;
  };
  const projectGithubHistory = (value) => {
    const history = record(value, "ADMIN_OVERVIEW_INVALID");
    const projected = Object.freeze({
      firstObservedAt: nullableString(
        history.firstObservedAt,
        "ADMIN_OVERVIEW_INVALID",
      ),
      previousObservedAt: nullableString(
        history.previousObservedAt,
        "ADMIN_OVERVIEW_INVALID",
      ),
      latestObservedAt: nullableString(
        history.latestObservedAt,
        "ADMIN_OVERVIEW_INVALID",
      ),
      dmgDownloadsSincePrevious: history.dmgDownloadsSincePrevious === null
        ? null
        : count(history.dmgDownloadsSincePrevious, "ADMIN_OVERVIEW_INVALID"),
      counterRegressions: count(
        history.counterRegressions,
        "ADMIN_OVERVIEW_INVALID",
      ),
    });
    if ((projected.firstObservedAt === null) !== (projected.latestObservedAt === null)
        || (projected.previousObservedAt === null)
          !== (projected.dmgDownloadsSincePrevious === null)) {
      invalid("ADMIN_OVERVIEW_INVALID");
    }
    return projected;
  };
  const projectGithubSync = (value) => {
    const sync = record(value, "ADMIN_OVERVIEW_INVALID");
    return Object.freeze({
      lastAttemptedAt: nullableString(
        sync.lastAttemptedAt,
        "ADMIN_OVERVIEW_INVALID",
      ),
      lastSuccessAt: nullableString(
        sync.lastSuccessAt,
        "ADMIN_OVERVIEW_INVALID",
      ),
      lastFailureCode: nullableString(
        sync.lastFailureCode,
        "ADMIN_OVERVIEW_INVALID",
      ),
      stale: boolean(sync.stale, "ADMIN_OVERVIEW_INVALID"),
    });
  };
  const githubHistory = projectGithubHistory(github.history);
  const githubSync = projectGithubSync(github.sync);
  const releasesBounded = boolean(
    github.releasesBounded,
    "ADMIN_OVERVIEW_INVALID",
  );
  const releases = array(github.releases, "ADMIN_OVERVIEW_INVALID")
    .map(projectGithubRelease);
  const releaseIds = new Set();
  for (const candidate of releases) {
    if (releaseIds.has(candidate.id)) invalid("ADMIN_OVERVIEW_INVALID");
    releaseIds.add(candidate.id);
  }
  let release = null;
  let summary = null;
  if (githubStatus === "available") {
    if (github.reasonCode !== null || releasesBounded) {
      invalid("ADMIN_OVERVIEW_INVALID");
    }
    const candidate = github.release === null
      ? null
      : record(github.release, "ADMIN_OVERVIEW_INVALID");
    release = candidate === null
      ? null
      : Object.freeze({
        tag: string(candidate.tag, "ADMIN_OVERVIEW_INVALID"),
        publishedAt: string(candidate.publishedAt, "ADMIN_OVERVIEW_INVALID"),
        dmgDownloads: count(candidate.dmgDownloads, "ADMIN_OVERVIEW_INVALID"),
        allAssetDownloads: count(
          candidate.allAssetDownloads,
          "ADMIN_OVERVIEW_INVALID",
        ),
      });
    if (release !== null && release.dmgDownloads > release.allAssetDownloads) {
      invalid("ADMIN_OVERVIEW_INVALID");
    }
    const candidateSummary = record(github.summary, "ADMIN_OVERVIEW_INVALID");
    summary = Object.freeze({
      dmgDownloads: count(candidateSummary.dmgDownloads, "ADMIN_OVERVIEW_INVALID"),
      allAssetDownloads: count(
        candidateSummary.allAssetDownloads,
        "ADMIN_OVERVIEW_INVALID",
      ),
      dmgAssetCount: count(
        candidateSummary.dmgAssetCount,
        "ADMIN_OVERVIEW_INVALID",
      ),
      assetCount: count(candidateSummary.assetCount, "ADMIN_OVERVIEW_INVALID"),
      releaseCount: count(
        candidateSummary.releaseCount,
        "ADMIN_OVERVIEW_INVALID",
      ),
    });
    if (summary.dmgDownloads > summary.allAssetDownloads
        || summary.dmgAssetCount > summary.assetCount
        || summary.releaseCount !== releases.length) {
      invalid("ADMIN_OVERVIEW_INVALID");
    }
    const calculated = releases.reduce((totals, candidateRelease) => ({
      dmgDownloads: totals.dmgDownloads + candidateRelease.dmgDownloads,
      allAssetDownloads: totals.allAssetDownloads + candidateRelease.allAssetDownloads,
      dmgAssetCount: totals.dmgAssetCount + candidateRelease.dmgAssetCount,
      assetCount: totals.assetCount + candidateRelease.assetCount,
    }), {
      dmgDownloads: 0,
      allAssetDownloads: 0,
      dmgAssetCount: 0,
      assetCount: 0,
    });
    if (!Number.isSafeInteger(calculated.dmgDownloads)
        || !Number.isSafeInteger(calculated.allAssetDownloads)
        || !Number.isSafeInteger(calculated.dmgAssetCount)
        || !Number.isSafeInteger(calculated.assetCount)
        || calculated.dmgDownloads !== summary.dmgDownloads
        || calculated.allAssetDownloads !== summary.allAssetDownloads
        || calculated.dmgAssetCount !== summary.dmgAssetCount
        || calculated.assetCount !== summary.assetCount
        || (release === null) !== (releases.length === 0)) {
      invalid("ADMIN_OVERVIEW_INVALID");
    }
    if (release !== null && !releases.some((candidateRelease) =>
      candidateRelease.tag === release.tag
      && candidateRelease.publishedAt === release.publishedAt
      && candidateRelease.dmgDownloads === release.dmgDownloads
      && candidateRelease.allAssetDownloads === release.allAssetDownloads)) {
      invalid("ADMIN_OVERVIEW_INVALID");
    }
  } else if (github.release !== null
      || github.summary !== null
      || releases.length !== 0
      || releasesBounded
      || githubHistory.firstObservedAt !== null
      || githubHistory.previousObservedAt !== null
      || githubHistory.latestObservedAt !== null
      || githubHistory.dmgDownloadsSincePrevious !== null
      || githubHistory.counterRegressions !== 0
      || typeof github.reasonCode !== "string") {
    invalid("ADMIN_OVERVIEW_INVALID");
  }

  return Object.freeze({
    methodology: Object.freeze({
      unit: methodology.unit,
      lookbackDays: 7,
      storesRawAddresses: false,
    }),
    cloudflare: Object.freeze({
      status: cloudflareStatus,
      reasonCode: nullableString(
        cloudflare.reasonCode,
        "ADMIN_OVERVIEW_INVALID",
      ),
      sampled: cloudflare.sampled === null
        ? null
        : boolean(cloudflare.sampled, "ADMIN_OVERVIEW_INVALID"),
      bounded: cloudflare.bounded === null
        ? null
        : boolean(cloudflare.bounded, "ADMIN_OVERVIEW_INVALID"),
      window: cloudflareWindow === null
        ? null
        : Object.freeze({
          startsAt: string(cloudflareWindow.startsAt, "ADMIN_OVERVIEW_INVALID"),
          endsAt: string(cloudflareWindow.endsAt, "ADMIN_OVERVIEW_INVALID"),
        }),
      activeSourceAddresses,
      preflight,
      sparkleChecks,
      electronChecks,
      sparkleDownloads,
      currentVersion,
      currentVersionSourceAddresses,
      observedVersions: Object.freeze(observedVersions),
      observedTotals,
      bySegment: Object.freeze(bySegment),
      observedVersionsBounded: boolean(
        cloudflare.observedVersionsBounded,
        "ADMIN_OVERVIEW_INVALID",
      ),
    }),
    github: Object.freeze({
      status: githubStatus,
      reasonCode: nullableString(github.reasonCode, "ADMIN_OVERVIEW_INVALID"),
      repository: string(github.repository, "ADMIN_OVERVIEW_INVALID"),
      release,
      summary,
      releases: Object.freeze(releases),
      releasesBounded,
      history: githubHistory,
      sync: githubSync,
    }),
  });
}

function projectLifecycle(value) {
  const lifecycle = record(value, "ADMIN_OVERVIEW_INVALID");
  return Object.freeze({
    state: enumValue(lifecycle.state, LIFECYCLE_STATES, "ADMIN_OVERVIEW_INVALID"),
    quarantineRetentionComplete: boolean(
      lifecycle.quarantineRetentionComplete,
      "ADMIN_OVERVIEW_INVALID",
    ),
    restoreReplayComplete: boolean(
      lifecycle.restoreReplayComplete,
      "ADMIN_OVERVIEW_INVALID",
    ),
    lastCompletedAt: nullableString(lifecycle.lastCompletedAt ?? null, "ADMIN_OVERVIEW_INVALID"),
    maintenanceRunAt: nullableString(
      lifecycle.maintenanceRunAt,
      "ADMIN_OVERVIEW_INVALID",
    ),
    failureCode: nullableString(lifecycle.failureCode, "ADMIN_OVERVIEW_INVALID"),
  });
}

function projectReconciliation(value) {
  const reconciliation = record(value, "ADMIN_OVERVIEW_INVALID");
  const state = enumValue(
    reconciliation.state,
    RECONCILIATION_STATES,
    "ADMIN_OVERVIEW_INVALID",
  );
  const reconciliationComplete = boolean(
    reconciliation.reconciliationComplete,
    "ADMIN_OVERVIEW_INVALID",
  );
  const failureCode = nullableString(
    reconciliation.failureCode,
    "ADMIN_OVERVIEW_INVALID",
  );
  if ((reconciliationComplete && state !== "completed")
      || (state === "failed") !== (failureCode !== null)) {
    invalid("ADMIN_OVERVIEW_INVALID");
  }
  return Object.freeze({
    state,
    lastCompletedAt: nullableString(
      reconciliation.lastCompletedAt,
      "ADMIN_OVERVIEW_INVALID",
    ),
    maintenanceRunAt: nullableString(
      reconciliation.maintenanceRunAt,
      "ADMIN_OVERVIEW_INVALID",
    ),
    cutoffAt: nullableString(
      reconciliation.cutoffAt,
      "ADMIN_OVERVIEW_INVALID",
    ),
    registrationsExamined: count(
      reconciliation.registrationsExamined,
      "ADMIN_OVERVIEW_INVALID",
    ),
    orphanObjectsDeleted: count(
      reconciliation.orphanObjectsDeleted,
      "ADMIN_OVERVIEW_INVALID",
    ),
    referencedObjectsPreserved: count(
      reconciliation.referencedObjectsPreserved,
      "ADMIN_OVERVIEW_INVALID",
    ),
    reconciliationComplete,
    failureCode,
  });
}

/**
 * The ingress budget is a separate Durable Object; the Worker deliberately
 * reports `null` when it is unconfigured or unreachable so the rest of the
 * overview stays renderable. `null` is therefore a valid projected value.
 */
function projectIngress(value) {
  if (value === null || value === undefined) return null;
  const ingress = record(value, "ADMIN_OVERVIEW_INVALID");
  return Object.freeze({
    activeLeases: count(ingress.activeLeases, "ADMIN_OVERVIEW_INVALID"),
    maximumConcurrent: positiveInteger(
      ingress.maximumConcurrent,
      "ADMIN_OVERVIEW_INVALID",
    ),
    availableStartTokens: count(
      ingress.availableStartTokens,
      "ADMIN_OVERVIEW_INVALID",
    ),
    burst: positiveInteger(ingress.burst, "ADMIN_OVERVIEW_INVALID"),
    concurrencyDenials: count(
      ingress.concurrencyDenials,
      "ADMIN_OVERVIEW_INVALID",
    ),
    startRateDenials: count(ingress.startRateDenials, "ADMIN_OVERVIEW_INVALID"),
    lastDeniedAt: nullableString(ingress.lastDeniedAt, "ADMIN_OVERVIEW_INVALID"),
  });
}

/**
 * Reconstruction is additive operational evidence, not a prerequisite for the
 * existing overview. Omit invalid evidence without concealing other sections.
 */
function projectReconstruction(value) {
  if (value === null || value === undefined) return null;
  const code = "ADMIN_RECONSTRUCTION_INVALID";
  const timestamp = (value) => {
    const result = isoTimestamp(value, code);
    if (new Date(result).toISOString() !== result) invalid(code);
    return result;
  };
  const nullableTimestamp = (value) => value === null ? null : timestamp(value);
  try {
    const reconstruction = record(value, code);
    if (reconstruction.schemaVersion !== ADMIN_RECONSTRUCTION_SCHEMA_VERSION) {
      invalid(code);
    }
    const base = {
      schemaVersion: ADMIN_RECONSTRUCTION_SCHEMA_VERSION,
      status: enumValue(reconstruction.status, ADMIN_RECONSTRUCTION_STATUSES, code),
      observedAt: timestamp(reconstruction.observedAt),
      mode: enumValue(reconstruction.mode, ADMIN_RECONSTRUCTION_MODES, code),
    };
    if (base.status === "unavailable") return Object.freeze(base);

    const lookup = record(reconstruction.lookup, code);
    const calculations = record(reconstruction.calculations, code);
    const maintenance = record(reconstruction.maintenance, code);
    const publication = record(reconstruction.publication, code);
    const projectedLookup = Object.freeze({
      complete: boolean(lookup.complete, code),
      lastRecordId: count(lookup.lastRecordId, code),
      throughRecordId: count(lookup.throughRecordId, code),
    });
    if (projectedLookup.lastRecordId > projectedLookup.throughRecordId
        || (projectedLookup.complete
          && projectedLookup.lastRecordId !== projectedLookup.throughRecordId)) invalid(code);
    const projectedCalculations = Object.freeze({
      trackedAccounts: count(calculations.trackedAccounts, code),
      completedAccounts: count(calculations.completedAccounts, code),
      preparingAccounts: count(calculations.preparingAccounts, code),
      scanningAccounts: count(calculations.scanningAccounts, code),
      finalizingAccounts: count(calculations.finalizingAccounts, code),
      sourceChangedAccounts: count(calculations.sourceChangedAccounts, code),
      checkpointsWritten: count(calculations.checkpointsWritten, code),
      bounded: boolean(calculations.bounded, code),
      newestResultAt: nullableTimestamp(calculations.newestResultAt),
    });
    const phaseCount = projectedCalculations.completedAccounts
      + projectedCalculations.preparingAccounts
      + projectedCalculations.scanningAccounts
      + projectedCalculations.finalizingAccounts
      + projectedCalculations.sourceChangedAccounts;
    if (!Number.isSafeInteger(phaseCount)
        || phaseCount !== projectedCalculations.trackedAccounts) invalid(code);
    const publishedDays = count(publication.publishedDays, code);
    const pricedDays = count(publication.pricedDays, code);
    if (pricedDays > publishedDays) invalid(code);

    return Object.freeze({
      ...base,
      lookup: projectedLookup,
      calculations: projectedCalculations,
      maintenance: Object.freeze({
        running: boolean(maintenance.running, code),
        lastRunAt: nullableTimestamp(maintenance.lastRunAt),
        leaseExpiresAt: nullableTimestamp(maintenance.leaseExpiresAt),
      }),
      publication: Object.freeze({
        state: enumValue(publication.state, ADMIN_RECONSTRUCTION_PUBLICATION_STATES, code),
        pendingDays: count(publication.pendingDays, code),
        pendingDaysBounded: boolean(publication.pendingDaysBounded, code),
        publishedDays,
        pricedDays,
        latestPublishedAt: nullableTimestamp(publication.latestPublishedAt),
      }),
    });
  } catch (error) {
    if (error instanceof AdminResponseError && error.code === code) return null;
    throw error;
  }
}

function projectErrors(value) {
  const errors = record(value, "ADMIN_OVERVIEW_INVALID");
  const groups = array(errors.groups, "ADMIN_OVERVIEW_INVALID").map((value) => {
    const group = record(value, "ADMIN_OVERVIEW_INVALID");
    if (!Number.isSafeInteger(group.status)
        || group.status < 500
        || group.status > 599) {
      invalid("ADMIN_OVERVIEW_INVALID");
    }
    return Object.freeze({
      routeClass: string(group.routeClass, "ADMIN_OVERVIEW_INVALID"),
      errorCode: string(group.errorCode, "ADMIN_OVERVIEW_INVALID"),
      status: group.status,
      occurrences: count(group.occurrences, "ADMIN_OVERVIEW_INVALID"),
      ratePerDay: typeof group.ratePerDay === "number" && Number.isFinite(group.ratePerDay)
        ? group.ratePerDay
        : invalid("ADMIN_OVERVIEW_INVALID"),
      latestAt: string(group.latestAt, "ADMIN_OVERVIEW_INVALID"),
    });
  });
  const projectLookup = (value) => {
    if (value === null) return null;
    const lookup = record(value, "ADMIN_OVERVIEW_INVALID");
    if (!Number.isSafeInteger(lookup.status)
        || lookup.status < 500
        || lookup.status > 599) {
      invalid("ADMIN_OVERVIEW_INVALID");
    }
    return Object.freeze({
      requestId: string(lookup.requestId, "ADMIN_OVERVIEW_INVALID"),
      errorCode: string(lookup.errorCode, "ADMIN_OVERVIEW_INVALID"),
      routeClass: string(lookup.routeClass, "ADMIN_OVERVIEW_INVALID"),
      occurredAt: string(lookup.occurredAt, "ADMIN_OVERVIEW_INVALID"),
      status: lookup.status,
    });
  };
  const recentDiagnostics = array(
    errors.recentDiagnostics,
    "ADMIN_OVERVIEW_INVALID",
  ).map((value) => {
    const diagnostic = record(value, "ADMIN_OVERVIEW_INVALID");
    if (!Number.isSafeInteger(diagnostic.status)
        || diagnostic.status < 100
        || diagnostic.status > 599) {
      invalid("ADMIN_OVERVIEW_INVALID");
    }
    return Object.freeze({
      requestId: string(diagnostic.requestId, "ADMIN_OVERVIEW_INVALID"),
      routeClass: string(diagnostic.routeClass, "ADMIN_OVERVIEW_INVALID"),
      errorCode: string(diagnostic.errorCode, "ADMIN_OVERVIEW_INVALID"),
      status: diagnostic.status,
      occurredAt: string(diagnostic.occurredAt, "ADMIN_OVERVIEW_INVALID"),
    });
  });
  return Object.freeze({
    retentionDays: positiveInteger(errors.retentionDays, "ADMIN_OVERVIEW_INVALID"),
    sampled: boolean(errors.sampled, "ADMIN_OVERVIEW_INVALID"),
    capacity: positiveInteger(errors.capacity, "ADMIN_OVERVIEW_INVALID"),
    groups: Object.freeze(groups),
    recentDiagnostics: Object.freeze(recentDiagnostics),
    lookup: projectLookup(errors.lookup),
  });
}

/**
 * Project exactly the fields the operations renderer consumes. A server
 * response is either rendered from this stable local shape or rejected before
 * it can put controls into an unknown state.
 */
export function projectAdminOverview(value) {
  const overview = record(value, "ADMIN_OVERVIEW_INVALID");
  if (!ADMIN_OVERVIEW_SCHEMA_VERSIONS.has(overview.schemaVersion)) {
    invalid("ADMIN_OVERVIEW_INVALID");
  }
  const unavailableAllowed = overview.schemaVersion === ADMIN_OVERVIEW_UNAVAILABLE_SCHEMA_VERSION;
  const service = record(overview.service, "ADMIN_OVERVIEW_INVALID");
  const storageMode = enumValue(service.telemetryStorageMode, new Set(["json", "typed"]), "ADMIN_OVERVIEW_INVALID");
  const typed = storageMode === "typed";
  if (!typed && overview.historicalPublication !== null) {
    invalid("ADMIN_OVERVIEW_INVALID");
  }
  const snapshots = array(overview.snapshots, "ADMIN_OVERVIEW_INVALID").map((value) => {
    const snapshot = record(value, "ADMIN_OVERVIEW_INVALID");
    return Object.freeze({
      snapshotId: string(snapshot.snapshotId, "ADMIN_OVERVIEW_INVALID"),
      weekStart: string(snapshot.weekStart, "ADMIN_OVERVIEW_INVALID"),
      weekEnd: string(snapshot.weekEnd, "ADMIN_OVERVIEW_INVALID"),
      releaseState: enumValue(
        snapshot.releaseState,
        SNAPSHOT_STATES,
        "ADMIN_OVERVIEW_INVALID",
      ),
      releasedAt: string(snapshot.releasedAt, "ADMIN_OVERVIEW_INVALID"),
    });
  });
  const audit = array(overview.audit, "ADMIN_OVERVIEW_INVALID").map((value) => {
    const item = record(value, "ADMIN_OVERVIEW_INVALID");
    return Object.freeze({
      action: enumValue(item.action, ADMIN_ACTIONS, "ADMIN_OVERVIEW_INVALID"),
      outcome: enumValue(item.outcome, AUDIT_OUTCOMES, "ADMIN_OVERVIEW_INVALID"),
      details: item.details,
      createdAt: string(item.createdAt, "ADMIN_OVERVIEW_INVALID"),
    });
  });
  // v0.6 only: a typed origin with no historical source says so explicitly.
  const historicalPublication = typed
    ? unavailableAllowed && isUnavailableBlock(overview.historicalPublication)
      ? UNAVAILABLE_BLOCK
      : projectHistoricalPublication(overview.historicalPublication)
    : null;
  if (typed && historicalPublication === null) {
    invalid("ADMIN_OVERVIEW_INVALID");
  }
  return Object.freeze({
    generatedAt: string(overview.generatedAt, "ADMIN_OVERVIEW_INVALID"),
    service: Object.freeze({
      environment: string(service.environment, "ADMIN_OVERVIEW_INVALID"),
      telemetryStorageMode: typed ? "typed" : "json",
    }),
    collection: projectCollection(overview.collection),
    counts: projectOverviewCounts(overview.counts),
    quarantine: projectQuarantine(overview.quarantine),
    lifecycle: projectLifecycle(overview.lifecycle),
    reconciliation: projectReconciliation(overview.reconciliation),
    ingress: projectIngress(overview.ingress),
    reconstruction: projectReconstruction(overview.reconstruction),
    distribution: projectDistribution(overview.distribution),
    snapshots: Object.freeze(snapshots),
    dailyPublication: projectDailyPublication(overview.dailyPublication),
    pendingHistoricalRebuildsBounded: typed
      ? overview.pendingHistoricalRebuildsBounded === null ? null : invalid("ADMIN_OVERVIEW_INVALID")
      : boolean(overview.pendingHistoricalRebuildsBounded, "ADMIN_OVERVIEW_INVALID"),
    pendingHistoricalRebuilds: typed
      ? overview.pendingHistoricalRebuilds === null
        ? null
        : invalid("ADMIN_OVERVIEW_INVALID")
      : count(overview.pendingHistoricalRebuilds, "ADMIN_OVERVIEW_INVALID"),
    historicalPublication,
    errors: projectErrors(overview.errors),
    audit: Object.freeze(audit),
  });
}

export function projectAdminAction(value, expectedAction) {
  if (!ADMIN_ACTIONS.has(expectedAction)) invalid("ADMIN_ACTION_INVALID");
  const action = record(value, "ADMIN_ACTION_INVALID");
  if (action.schemaVersion !== ADMIN_ACTION_SCHEMA_VERSION
      || action.action !== expectedAction) {
    invalid("ADMIN_ACTION_INVALID");
  }
  if (expectedAction === "set_collection_controls") {
    return Object.freeze({
      action: expectedAction,
      collection: projectCollection(action.collection, "ADMIN_ACTION_INVALID"),
    });
  }
  const result = record(action.result, "ADMIN_ACTION_INVALID");
  return Object.freeze({
    action: expectedAction,
    result: Object.freeze({
      code: string(result.code, "ADMIN_ACTION_INVALID"),
    }),
  });
}

export const V11_ADOPTION_OUTCOMES = Object.freeze([
  "adopted", "adoptable", "unchanged", "authority_unavailable", "client_syncing",
  "successor_active", "unsupported_history", "no_contiguous_days", "refused",
]);
const V11_ADOPTION_METHOD = "v11-uploaded-evidence-adoption-1";
const V11_ADOPTION_CURSOR_PATTERN = /^[A-Za-z0-9._:-]{1,256}$/u;
const V11_ADOPTION_MAX_REFUSAL_CODES = 32;

/** One page of the owner's stranded v1.1 upload adoption. Counts are closed;
 * `nextAfterParticipantId` is the service's paging cursor and is returned only
 * for the next request, never for display or storage. */
export function projectV11EvidenceAdoption(value, expectedDryRun) {
  const code = "ADMIN_ACTION_INVALID";
  const action = record(value, code);
  if (action.schemaVersion !== ADMIN_ACTION_SCHEMA_VERSION || action.action !== "run_maintenance") invalid(code);
  const result = record(action.result, code);
  if (result.task !== "v11_evidence_adoption" || result.method !== V11_ADOPTION_METHOD
      || boolean(result.dryRun, code) !== expectedDryRun) invalid(code);
  const outcomes = record(result.outcomes, code);
  if (Object.keys(outcomes).sort().join("\0") !== [...V11_ADOPTION_OUTCOMES].sort().join("\0")) invalid(code);
  const refusals = record(result.refusals, code);
  const refusalEntries = Object.entries(refusals);
  if (refusalEntries.length > V11_ADOPTION_MAX_REFUSAL_CODES
      || refusalEntries.some(([key]) => !ERROR_CODE_PATTERN.test(key))) invalid(code);
  const cursor = result.nextAfterParticipantId;
  if (cursor !== null && (typeof cursor !== "string" || !V11_ADOPTION_CURSOR_PATTERN.test(cursor))) invalid(code);
  return Object.freeze({
    dryRun: expectedDryRun,
    examined: count(result.examined, code),
    outcomes: Object.freeze(Object.fromEntries(V11_ADOPTION_OUTCOMES.map((key) => [key, count(outcomes[key], code)]))),
    refusals: Object.freeze(Object.fromEntries(refusalEntries.map(([key, value]) => [key, positiveInteger(value, code)]))),
    daysCovered: count(result.daysCovered, code),
    newDays: count(result.newDays, code),
    keptAcceptedDays: count(result.keptAcceptedDays, code),
    nextAfterParticipantId: cursor,
  });
}

export function adminResponseError(status, value) {
  const error = typeof value === "object" && value !== null && !Array.isArray(value)
    ? value.error
    : null;
  const details = typeof error === "object" && error !== null && !Array.isArray(error)
    ? error
    : null;
  const code = typeof details?.code === "string" && ERROR_CODE_PATTERN.test(details.code)
    ? details.code
    : `HTTP_${Number.isSafeInteger(status) ? status : 0}`;
  const requestId = typeof details?.requestId === "string"
      && REQUEST_ID_PATTERN.test(details.requestId)
    ? details.requestId
    : null;
  return new AdminResponseError(code, requestId, status);
}

export function adminActionErrorMessage(error) {
  const response = error instanceof AdminResponseError ? error : null;
  if (response?.code === "ADMIN_ACTION_CONFLICT") {
    return "The collection state changed elsewhere. Refresh the operations view before trying again.";
  }
  if (response?.code === "ADMIN_ACTION_INVALID") {
    return "The service returned an invalid action response. No further action was taken.";
  }
  const code = response?.code ?? "UNEXPECTED_ERROR";
  const reference = response?.requestId ? ` (${response.requestId})` : "";
  return `${code}${reference}`;
}
