/**
 * The seven admin console routes on the PostgreSQL origin (GCP): C-ADMIN's
 * six and the owner-decided read-only performance-intake view (2026-10-10,
 * gate answers 4 and 23: routes/admin-performance-intake.mjs, no activation
 * control), as one family for the composition root to register (D-CRB). The production
 * host registers it only when its admin-host policy is 'chokepoint'
 * (OD-CR-3), which it is since ADMIN-R12: the owner answered OWN-17 in round
 * 12 (open with what is ported; sections without a GCP source say
 * "unavailable"; the removed deletion ledger is not_applicable).
 * Registering it is the composition root's decision, not this module's.
 *
 * Root contract (d43c8f92 handleRequest, admin-hostname branch):
 * 1. A request on the admin host first passes the chokepoint
 *    (createPostgresAdminAccessChokepoint from src/postgres-admin-access.ts,
 *    built once over the frozen env). Its ApiError (403 ACCESS_REQUIRED,
 *    403 ADMIN_REQUIRED, 503 ADMIN_NOT_CONFIGURED) is the answer, rendered
 *    with no-store and no Allow, for every path on the admin host.
 * 2. For the seven ids, the root registers {requestId, routeId,
 *    adminIdentityKey} on the exact Request (postgres-request-context.mjs)
 *    and calls the handler from createAdminConsoleHandlers. The registry
 *    method envelope must NOT run first for these ids: the handler answers
 *    its own 405, after the identity check, as the Worker does.
 * 3. On the apex host the seven ids are 404 NOT_FOUND (the edge already answers
 *    them locally; the root keeps the Worker's answer as defense in depth).
 *
 * Defaults: every PostgreSQL reader and writer is bound here from the primary
 * pool and schema. Admin reads with no GCP source stay unavailable unless the
 * root injects one: the overview's three sourceless blocks answer the closed
 * { status: "unavailable" } ('admin-overview-v0.6'), and the metrics history
 * route answers the Worker's own unavailable status. Reconstruction progress
 * defaults to the aggregate-only PostgreSQL full-refresh reader (v4), with
 * unavailable incremental graph counters and current execution state.
 * The database-health analytics role defaults to the primary pool, because
 * primary migration 0059 places the analytics_v2 tables in that database.
 * The performance-intake reader is bound to the primary pool too (the
 * telemetry_performance_* tables of primary 0079), with closed inputs: the
 * performance routes' classes from PRODUCTION_ROUTE_TABLE, the deployment
 * (env DEPLOYMENT_SOURCE_COMMIT or null, and the history digest of this
 * image's POSTGRES_RUNTIME_MIGRATIONS.primary) and the contract's
 * PERFORMANCE_FIELD_DICTIONARIES.
 */

import { PERFORMANCE_FIELD_DICTIONARIES } from "@app-usagemonitor/telemetry-contract";

import { beginPostgresAdminOperation, finishPostgresAdminOperation,
  finishPostgresAdminOperationBestEffort } from "../../src/postgres-admin-audit.ts";
import { readPostgresAdminAllowancePreview } from "../../src/postgres-admin-allowance-preview.ts";
import { setPostgresCollectionControls } from "../../src/postgres-admin-collection-controls.ts";
import { readPostgresAdminDatabaseHealth } from "../../src/postgres-admin-database-health.ts";
import { readPostgresAdminOverview } from "../../src/postgres-admin-overview.ts";
import { readPostgresAdminPerformanceIntake } from "../../src/postgres-admin-performance-intake.ts";
import { readPostgresAdminReconstructionProgress } from "../../src/postgres-admin-reconstruction-progress.ts";
import { POSTGRES_RUNTIME_MIGRATIONS } from "../../src/postgres-runtime-schema.ts";
import { postgresRuntimeMigrationHistorySha256 } from "../../src/postgres-telemetry-runtime-activation.ts";
import { assertFrozenPathnames } from "../postgres-family-contract.mjs";
import { ADMIN_ACTION_PATHNAMES, createAdminActionDispatch } from "./admin-action.mjs";
import {
  ADMIN_COMMUNITY_ALLOWANCE_PREVIEW_PATHNAMES,
  createAdminCommunityAllowancePreviewDispatch,
} from "./admin-community-allowance-preview.mjs";
import { ADMIN_DATABASE_HEALTH_PATHNAMES, createAdminDatabaseHealthDispatch } from "./admin-database-health.mjs";
import { ADMIN_METRICS_HISTORY_PATHNAMES, createAdminMetricsHistoryDispatch } from "./admin-metrics-history.mjs";
import { ADMIN_OVERVIEW_PATHNAMES, createAdminOverviewDispatch } from "./admin-overview.mjs";
import {
  ADMIN_PERFORMANCE_INTAKE_PATHNAMES,
  createAdminPerformanceIntakeDispatch,
} from "./admin-performance-intake.mjs";
import {
  ADMIN_RECONSTRUCTION_PROGRESS_PATHNAMES,
  createAdminReconstructionProgressDispatch,
} from "./admin-reconstruction-progress.mjs";
import { adminRouteConfigurationError, assertAdminFamilyDeps } from "./admin-route-support.mjs";
import { PRODUCTION_ROUTE_TABLE } from "../postgres-production-registry.mjs";

/** Route id -> pathname, in WORKER_ROUTE_POLICY order (route-registry.ts). */
export const ADMIN_CONSOLE_ROUTES = Object.freeze([
  Object.freeze({ id: "admin_overview", pathname: ADMIN_OVERVIEW_PATHNAMES[0], method: "GET" }),
  Object.freeze({ id: "admin_metrics_history", pathname: ADMIN_METRICS_HISTORY_PATHNAMES[0], method: "GET" }),
  Object.freeze({
    id: "admin_community_allowance_preview",
    pathname: ADMIN_COMMUNITY_ALLOWANCE_PREVIEW_PATHNAMES[0],
    method: "GET",
  }),
  Object.freeze({ id: "admin_database_health", pathname: ADMIN_DATABASE_HEALTH_PATHNAMES[0], method: "GET" }),
  Object.freeze({
    id: "admin_reconstruction_progress",
    pathname: ADMIN_RECONSTRUCTION_PROGRESS_PATHNAMES[0],
    method: "GET",
  }),
  Object.freeze({ id: "admin_action", pathname: ADMIN_ACTION_PATHNAMES[0], method: "POST" }),
  Object.freeze({
    id: "admin_performance_intake",
    pathname: ADMIN_PERFORMANCE_INTAKE_PATHNAMES[0],
    method: "GET",
  }),
]);

export const ADMIN_CONSOLE_ROUTE_IDS = Object.freeze(ADMIN_CONSOLE_ROUTES.map((route) => route.id));
export const ADMIN_CONSOLE_PATHNAMES = assertFrozenPathnames(
  Object.freeze(ADMIN_CONSOLE_ROUTES.map((route) => route.pathname)),
);

const OVERVIEW_SOURCE_KEYS = Object.freeze(["syntheticContributions", "historicalPublication", "deletionLedger"]);
/**
 * The pools and schema options a composition root may pass. The PostgreSQL
 * line has one database and no deletion ledger (decisions D2, D4 and D6 of
 * 2026-09-26), so any other key, a ledger pool or schema from a stale root
 * included, is refused rather than ignored.
 */
const POOL_KEYS = Object.freeze(["primary", "analytics"]);
const SCHEMA_OPTION_KEYS = Object.freeze(["primarySchema"]);

/**
 * The performance-intake view's route classes: every performance route of
 * PRODUCTION_ROUTE_TABLE (the intake, the public read, the retired signed-in
 * consent route and this admin view) with its class, as data.
 */
export const ADMIN_PERFORMANCE_INTAKE_ROUTE_CLASSES = Object.freeze(Object.fromEntries(PRODUCTION_ROUTE_TABLE
  .filter((route) => route.id.includes("performance"))
  .map((route) => [route.id, route.routeClass])));

function closedKeys(value, allowed) {
  return value !== null && typeof value === "object" && Object.keys(value).every((key) => allowed.includes(key));
}

function isPool(value) {
  return value !== null && typeof value === "object" && typeof value.connect === "function";
}

function optionalPool(name, value) {
  if (value !== undefined && !isPool(value)) throw adminRouteConfigurationError("admin_console", name);
  return value;
}

/**
 * Bind the default PostgreSQL adapters.
 *
 * deps (FC-3): requestContext, clock?, env (frozen Worker-shaped env),
 *   pools: {primary, analytics?} (analytics defaults to primary, where 0059
 *     places analytics_v2; an explicit analytics pool is probed as given and
 *     never falls back to primary). There is no ledger pool: the database
 *     health's deletion_ledger role is always 'not_applicable'
 *     ('admin-database-health-v0.2', OWN-17 question 3, round 12),
 *   schemaOptions: {primarySchema},
 *   overviewSources?: {syntheticContributions?, historicalPublication?, deletionLedger?}
 *     (none has a default: each block is { status: "unavailable" } until the
 *     root injects its source, OWN-17 questions 1 and 2, round 12),
 *   readMetricsHistory? (no GCP source: unavailable),
 *   readReconstructionProgress? (overrides the PostgreSQL full-refresh reader),
 *   maintenance?: {runMaintenance?, syncDistribution?, telemetryRuntimeActivation?,
 *     transportRollback?, v11EvidenceAdoption?, v12DomainRecovery?}. Production injects lifecycle
 *     maintenance and forced public GitHub sync; absent tasks answer 503
 *     POSTGRES_ROUTE_NOT_PORTED.
 */
export function createAdminConsoleAdapters(deps) {
  assertAdminFamilyDeps("admin_console", deps);
  const pools = deps.pools;
  if (pools === null || typeof pools !== "object" || !isPool(pools.primary)) {
    throw adminRouteConfigurationError("admin_console", "pools.primary");
  }
  if (!closedKeys(pools, POOL_KEYS)) throw adminRouteConfigurationError("admin_console", "pools");
  // The analytics role's database is the primary database on GCP (0059).
  const analyticsPool = optionalPool("pools.analytics", pools.analytics) ?? pools.primary;
  const schema = deps.schemaOptions?.primarySchema;
  if (typeof schema !== "string" || !closedKeys(deps.schemaOptions, SCHEMA_OPTION_KEYS)) {
    throw adminRouteConfigurationError("admin_console", "schemaOptions");
  }
  if (deps.catalogBinding !== undefined && (deps.catalogBinding === null
      || typeof deps.catalogBinding.snapshot !== "function")) {
    throw adminRouteConfigurationError("admin_console", "catalogBinding");
  }
  const env = deps.env;
  if (env === null || typeof env !== "object" || !Object.isFrozen(env)) {
    throw adminRouteConfigurationError("admin_console", "env");
  }
  const injected = deps.overviewSources ?? {};
  if (injected === null || typeof injected !== "object"
      || Object.keys(injected).some((key) => !OVERVIEW_SOURCE_KEYS.includes(key)
        || typeof injected[key] !== "function")) {
    throw adminRouteConfigurationError("admin_console", "overviewSources");
  }
  const overviewSources = Object.freeze({ ...injected });
  const clock = deps.clock ?? Date.now;
  const sourceCommit = env.DEPLOYMENT_SOURCE_COMMIT ?? null;
  let historySha256 = null;
  const deploymentHistorySha256 = () => {
    historySha256 ??= postgresRuntimeMigrationHistorySha256(POSTGRES_RUNTIME_MIGRATIONS.primary);
    return historySha256;
  };
  return Object.freeze({
    readOverview: ({ nowEpoch, diagnosticReference }) => readPostgresAdminOverview({
      pool: pools.primary, schema, env, nowEpoch, diagnosticReference, sources: overviewSources,
    }),
    readAllowancePreview: ({ nowEpoch }) => readPostgresAdminAllowancePreview(
      pools.primary, schema, nowEpoch, deps.catalogBinding?.snapshot(), { includeCatalogBinding: true },
    ),
    readDatabaseHealth: () => readPostgresAdminDatabaseHealth({
      env, clock, pools: { primary: pools.primary, analytics: analyticsPool },
    }),
    readPerformanceIntake: async ({ nowEpoch }) => readPostgresAdminPerformanceIntake(pools.primary, {
      schema: { primarySchema: schema },
      nowEpoch,
      routeClasses: ADMIN_PERFORMANCE_INTAKE_ROUTE_CLASSES,
      deployment: { sourceCommit, historySha256: await deploymentHistorySha256() },
      contractDictionaries: PERFORMANCE_FIELD_DICTIONARIES,
    }),
    ...(deps.readMetricsHistory === undefined ? {} : { readMetricsHistory: deps.readMetricsHistory }),
    readReconstructionProgress: deps.readReconstructionProgress === undefined
      ? ({ nowEpoch, includePreparation, includeFreshness }) => readPostgresAdminReconstructionProgress({
        pool: pools.primary, schema, nowEpoch, includePreparation, includeFreshness,
      })
      : deps.readReconstructionProgress,
    setCollectionControls: (input) => setPostgresCollectionControls(pools.primary, schema, input),
    beginAudit: (input) => beginPostgresAdminOperation(pools.primary, schema, input),
    finishAudit: (input) => finishPostgresAdminOperation(pools.primary, schema, input),
    finishAuditBestEffort: (input) => finishPostgresAdminOperationBestEffort(pools.primary, schema, input),
    maintenance: deps.maintenance ?? {},
  });
}

/**
 * The seven handlers keyed by route id, each async (request) => Response. A
 * root that passes deps.admin uses those adapters instead of the defaults
 * (tests and the edge-test origin).
 */
export function createAdminConsoleHandlers(deps) {
  assertAdminFamilyDeps("admin_console", deps);
  const admin = deps.admin ?? createAdminConsoleAdapters(deps);
  const familyDeps = Object.freeze({ requestContext: deps.requestContext, clock: deps.clock, admin });
  return new Map([
    ["admin_overview", createAdminOverviewDispatch(familyDeps)],
    ["admin_metrics_history", createAdminMetricsHistoryDispatch(familyDeps)],
    ["admin_community_allowance_preview", createAdminCommunityAllowancePreviewDispatch(familyDeps)],
    ["admin_database_health", createAdminDatabaseHealthDispatch(familyDeps)],
    ["admin_reconstruction_progress", createAdminReconstructionProgressDispatch(familyDeps)],
    ["admin_action", createAdminActionDispatch(familyDeps)],
    ["admin_performance_intake", createAdminPerformanceIntakeDispatch(familyDeps)],
  ]);
}

/** One FC-2 dispatcher over ADMIN_CONSOLE_PATHNAMES (exact pathname match). */
export function createAdminConsoleDispatch(deps) {
  const handlers = createAdminConsoleHandlers(deps);
  const byPathname = new Map(ADMIN_CONSOLE_ROUTES.map((route) => [route.pathname, handlers.get(route.id)]));
  return async function adminConsoleDispatch(request) {
    const handler = byPathname.get(new URL(request.url).pathname);
    if (handler === undefined) {
      throw adminRouteConfigurationError("admin_console", "a pathname outside ADMIN_CONSOLE_PATHNAMES");
    }
    return handler(request);
  };
}
