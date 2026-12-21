#!/usr/bin/env node

/**
 * Bounded saved-cohort repricing Job. --mode=plan reads only; --mode=execute
 * requires the reviewed plan hash and a run UUID. There is no default mode,
 * retry, schema migration, HTTP endpoint, or credential override. Production
 * uses the refresh Job's closed environment, IAM connection and real clock.
 * Literal TypeScript imports are bundled into dist/analytics-reprice.mjs.
 *
 * Catalog (S-BIND §7.3): the Job prices with one catalog, bound before any
 * kernel module evaluates, in the refresh Job's order: configuration;
 * catalog-modules (the package-free catalog modules and the bundled kernel's
 * registry entry, refused before any connection; the binding request through
 * the refresh entry's one literal import); connection; catalog (the D2
 * selection under the pin with the code-pinned keys of the target's channel;
 * a version-2 selection binds only with this image's `reprice` capability,
 * else ANALYTICS_V2_CATALOG_BINDING_UNAVAILABLE); modules; the stamp
 * (analyticsV2RunStamp at the bound version, its write guard proven against
 * the binder's stamp facts); plan or execute (the execute's write guard
 * re-proves the pin inside its READ COMMITTED transaction; a pin that moves
 * between plan and execute changes the plan target); the receipt, whose
 * `catalog` key states the selection bound. A run that injects
 * `catalogModules` (the sources unbundled) binds the compiled catalog only.
 */
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Connector } from "@google-cloud/cloud-sql-connector";
import pg from "pg";
import { closeCloudSqlResources, createIamPool } from "./cloud-sql.mjs";
import {
  analyticsRefreshProductionTargetRequested, analyticsRefreshRunStamp,
  analyticsRefreshTestClockAllowed, resolveAnalyticsCatalogRequest, resolveAnalyticsRefreshDatabase,
} from "./analytics-refresh.mjs";
import {
  ANALYTICS_CATALOG_REFUSAL_CODES, analyticsCatalogBinding, analyticsCatalogReceipt, bootstrapAnalyticsCatalog,
  resolveAnalyticsCatalogModules,
} from "./analytics-refresh-catalog.mjs";

export const ANALYTICS_REPRICE_ENTRY = "analytics-reprice";
export const ANALYTICS_REPRICE_RECEIPT_VERSION = "analytics-reprice-receipt-v1";
export const ANALYTICS_CURRENT_CORRECTION_RECEIPT_VERSION = "analytics-reprice-receipt-v2";
export const ANALYTICS_CURRENT_CORRECTION_INPUT_SOURCE = "current-owner-day";
export const ANALYTICS_REPRICE_POOL_MAX = 2;
/** Mirror the domain's hard caps; run-time equality is checked before connecting. */
export const ANALYTICS_REPRICE_LIMITS = Object.freeze({ days: 32, members: 1_000,
  inputBytes: 16 * 1024 * 1024, events: 500_000 });
export const ANALYTICS_REPRICE_REFUSALS = Object.freeze([
  "owner_set_unavailable", "member_link_unavailable", "price_inputs_unavailable",
  "price_input_association_unproven", "price_inputs_corrupt", "contribution_invalid",
  "reprice_membership_or_evidence_drift",
]);
export const ANALYTICS_CURRENT_CORRECTION_REFUSALS = Object.freeze([
  ...ANALYTICS_REPRICE_REFUSALS, "current_source_unavailable", "current_source_binding_unproven",
  "current_source_run_unproven", "current_source_non_spend_drift", "current_source_values_unchanged",
]);
export const ANALYTICS_REPRICE_USAGE = `Usage: node analytics-reprice.mjs --mode=<plan|execute>
  --from-day=YYYY-MM-DD --through-day=YYYY-MM-DD
  --max-days=<1..32> --max-members=<1..1000> --max-input-bytes=<1..16777216>

Execute also requires --run-id=<UUID> --expected-plan-sha256=<64 lowercase hex>.
For a signed catalog, --expected-catalog-sha256=<manifest digest> is required.
Current-input correction additionally requires --input-source=current-owner-day
and --source-kernel=<registered source kernel>. It creates new contribution
versions; it never proves an old snapshot's input association.
Local synthetic targets may use --schema=<identifier> and --now=<ISO instant>
under the existing test-clock guard. Production uses PRIMARY_SCHEMA and the
real clock. --help must be used alone. No automatic execution or retries.
`;
const FLAGS = new Set(["mode", "from-day", "through-day", "max-days", "max-members",
  "max-input-bytes", "run-id", "expected-plan-sha256", "expected-catalog-sha256", "schema", "now", "input-source", "source-kernel"]);
const SHA = /^[0-9a-f]{64}$/u;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const TOKEN = /^[A-Za-z0-9._:-]{1,64}$/u;
const PHASES = new Set(["configuration", "catalog-modules", "connection", "catalog", "modules", "plan", "execute",
  "receipt", "cleanup"]);
const SAFE_CODES = new Set([
  "ANALYTICS_V2_REPRICE_ARGUMENT_INVALID", "ANALYTICS_V2_REPRICE_ARGUMENT_FORBIDDEN",
  "ANALYTICS_V2_REPRICE_INVALID", "ANALYTICS_V2_REPRICE_LIMIT", "ANALYTICS_V2_REPRICE_PLAN_CHANGED",
  "ANALYTICS_V2_REPRICE_WRITE_FAILED", "ANALYTICS_V2_REPRICE_SCHEMA_UNAVAILABLE",
  "ANALYTICS_V2_REPRICE_MODULES_UNAVAILABLE", "ANALYTICS_V2_REPRICE_RECEIPT_INVALID",
  "ANALYTICS_V2_REPRICE_FAILED", "ANALYTICS_V2_KERNEL_REGISTRY_INVALID", "ANALYTICS_V2_KERNEL_UNREGISTERED",
  "ANALYTICS_V2_REFRESH_ENV_FORBIDDEN", "ANALYTICS_V2_REFRESH_ENV_INVALID", "ANALYTICS_V2_REFRESH_ENV_MISSING",
  "ANALYTICS_V2_REFRESH_TARGET_INVALID", "ANALYTICS_V2_REFRESH_TARGET_FORBIDDEN",
  "ANALYTICS_V2_REFRESH_CONTEXT_INVALID", "ANALYTICS_V2_REFRESH_PLANE_MISMATCH",
  "ANALYTICS_V2_REFRESH_TEST_TARGET_FORBIDDEN", "ANALYTICS_V2_REFRESH_DATABASE_INVALID",
  "ANALYTICS_V2_REFRESH_DATABASE_UNCONFIGURED", "ANALYTICS_V2_TEST_CLOCK_FORBIDDEN",
  "CLOUD_SQL_CONNECTOR_OPTIONS_FAILED", "CLOUD_SQL_CONNECTOR_CLOSE_FAILED",
  "POSTGRES_CONNECTION_FAILED", "POSTGRES_POOL_CLOSE_FAILED",
  // S-PRICE: the write-identity refusals the execute passes through (store-run.ts
  // ANALYTICS_V2_WRITE_IDENTITY_CODES; the catalog write guard's among them).
  "ANALYTICS_V2_PRICE_IDENTITY_MISMATCH", "ANALYTICS_V2_MANIFEST_PRICES_CONFLICT",
  "ANALYTICS_V2_PRICE_IDENTITY_SCHEMA_UNAVAILABLE", "ANALYTICS_V2_CATALOG_PIN_MOVED",
  "ANALYTICS_V2_CATALOG_STORE_TAMPERED", "ANALYTICS_V2_CATALOG_STORE_UNAVAILABLE",
  // S-BIND: every refusal of the catalog steps (the bootstrap's store map, the
  // binding request's and the binder's codes; analytics-refresh-catalog.mjs).
  ...ANALYTICS_CATALOG_REFUSAL_CODES,
]);
function fail(code, usage = false) { throw Object.assign(new Error(code), { code, usage }); }
function closed(value, keys) {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    && Object.keys(value).sort().join(",") === [...keys].sort().join(",");
}
function count(value) { return Number.isSafeInteger(value) && value >= 0; }
function day(value) {
  return typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/u.test(value)
    && Number.isFinite(Date.parse(`${value}T00:00:00Z`))
    && new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) === value;
}
function integer(text, max) {
  if (typeof text !== "string" || !/^[1-9][0-9]*$/u.test(text)
      || !Number.isSafeInteger(Number(text)) || Number(text) > max) {
    fail("ANALYTICS_V2_REPRICE_ARGUMENT_INVALID", true);
  }
  return Number(text);
}
export function parseAnalyticsRepriceArguments(argv, env = {}) {
  if (!Array.isArray(argv) || argv.some(value => typeof value !== "string")) fail("ANALYTICS_V2_REPRICE_ARGUMENT_INVALID", true);
  if (argv.length === 1 && argv[0] === "--help") return Object.freeze({ help: true });
  const flags = new Map();
  for (const argument of argv) {
    const match = /^--([a-z][a-z0-9-]*)=(.*)$/su.exec(argument);
    if (!match || !FLAGS.has(match[1]) || flags.has(match[1])) fail("ANALYTICS_V2_REPRICE_ARGUMENT_INVALID", true);
    flags.set(match[1], match[2]);
  }
  const mode = flags.get("mode");
  if (!["plan", "execute"].includes(mode)) fail("ANALYTICS_V2_REPRICE_ARGUMENT_INVALID", true);
  const inputSource = flags.get("input-source");
  if (inputSource !== undefined && inputSource !== ANALYTICS_CURRENT_CORRECTION_INPUT_SOURCE
      || (inputSource !== undefined) !== flags.has("source-kernel")) {
    fail("ANALYTICS_V2_REPRICE_ARGUMENT_INVALID", true);
  }
  const sourceKernelId = inputSource === undefined ? null : integer(flags.get("source-kernel"), 32767);
  try {
    if (analyticsRefreshProductionTargetRequested(env) && (flags.has("schema") || flags.has("now"))) {
      fail("ANALYTICS_V2_REPRICE_ARGUMENT_FORBIDDEN", true);
    }
    const schema = flags.get("schema") ?? env.PRIMARY_SCHEMA;
    if (typeof schema !== "string" || !/^[A-Za-z_][A-Za-z0-9_]{0,62}$/u.test(schema)
        || schema.startsWith("pg_") || schema === "information_schema") fail("ANALYTICS_V2_REPRICE_ARGUMENT_INVALID", true);
    const fromDay = flags.get("from-day"), throughDay = flags.get("through-day");
    if (!day(fromDay) || !day(throughDay) || fromDay > throughDay) fail("ANALYTICS_V2_REPRICE_ARGUMENT_INVALID", true);
    const bounds = Object.freeze({ fromDay, throughDay,
      maxDays: integer(flags.get("max-days"), ANALYTICS_REPRICE_LIMITS.days),
      maxMembers: integer(flags.get("max-members"), ANALYTICS_REPRICE_LIMITS.members),
      maxInputBytes: integer(flags.get("max-input-bytes"), ANALYTICS_REPRICE_LIMITS.inputBytes) });
    const runId = flags.get("run-id") ?? null, expectedPlanSha256 = flags.get("expected-plan-sha256") ?? null;
    if (mode === "execute" ? !UUID.test(runId ?? "") || !SHA.test(expectedPlanSha256 ?? "")
      : runId !== null || expectedPlanSha256 !== null) fail("ANALYTICS_V2_REPRICE_ARGUMENT_INVALID", true);
    const expectedCatalogSha256 = flags.get("expected-catalog-sha256") ?? null;
    if (expectedCatalogSha256 !== null && (mode !== "execute" || !SHA.test(expectedCatalogSha256))) {
      fail("ANALYTICS_V2_REPRICE_ARGUMENT_INVALID", true);
    }
    let nowMs = null;
    if (flags.has("now")) {
      if (!analyticsRefreshTestClockAllowed(env)) fail("ANALYTICS_V2_TEST_CLOCK_FORBIDDEN", true);
      const text = flags.get("now");
      nowMs = Date.parse(text);
      if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/u.test(text)
          || !Number.isSafeInteger(nowMs) || nowMs < 0 || new Date(nowMs).toISOString().slice(0, 19) !== text.slice(0, 19)) {
        fail("ANALYTICS_V2_REPRICE_ARGUMENT_INVALID", true);
      }
    }
    return Object.freeze({ help: false, mode, schema, bounds, runId, expectedPlanSha256, expectedCatalogSha256, nowMs,
      ...(inputSource === undefined ? {} : { inputSource, sourceKernelId }) });
  } catch (error) {
    // Once the explicit source pair is valid, even an early environment refusal
    // must be discoverable by the operator's source-specific receipt filter.
    if (validCorrectionSource(inputSource, sourceKernelId)) Object.assign(error, {
      inputSource, sourceKernelId, phase: "configuration",
    });
    throw error;
  }
}
function figures(value, keys) { return closed(value, keys) && keys.every(key => count(value[key])); }
function validCorrectionSource(inputSource, sourceKernelId) {
  return inputSource === ANALYTICS_CURRENT_CORRECTION_INPUT_SOURCE && Number.isSafeInteger(sourceKernelId)
    && sourceKernelId >= 1 && sourceKernelId <= 32767;
}
/** The new source strategy has its own closed result; the saved-input v1 contract stays unchanged. */
export function validateAnalyticsCurrentCorrectionResult(result, { mode, bounds, stamp, pricingMethodVersion,
  expectedPlanSha256, inputSource, sourceKernelId, processRegistrySha256 }) {
  let valid = validCorrectionSource(inputSource, sourceKernelId) && sourceKernelId <= stamp.kernel.kernelId
    && result?.inputSource === inputSource && result.sourceKernelId === sourceKernelId;
  if (mode === "plan") {
    const keys = ["heads", "members", "inputBytes"];
    valid &&= closed(result, ["schema", "status", "inputSource", "sourceKernelId", "planSha256", "counts", "caps", "target"])
      && result.schema === "analytics-v2-current-correction-plan-v1" && result.status === "planned"
      && figures(result.counts, keys) && closed(result.caps, keys)
      && keys.every(key => typeof result.caps[key] === "boolean")
      && result.counts.heads <= bounds.maxDays && result.counts.members <= bounds.maxMembers
      && result.counts.inputBytes <= bounds.maxInputBytes
      && closed(result.target, ["kernelId", "manifestVersion", "registrySha256", "pricingMethodVersion"])
      && result.target.kernelId === stamp.kernel.kernelId && result.target.manifestVersion === stamp.manifestVersion
      && result.target.registrySha256 === processRegistrySha256
      && result.target.pricingMethodVersion === pricingMethodVersion;
  } else {
    valid &&= mode === "execute"
      && closed(result, ["schema", "status", "inputSource", "sourceKernelId", "planSha256", "counts", "refusals", "replayed"])
      && result.schema === "analytics-v2-current-correction-execution-v1" && result.status === "complete"
      && figures(result.counts, ["planned", "changed", "unchanged", "refused", "contributionVersions", "currentSourceVersions", "archiveSourceVersions"])
      && figures(result.refusals, ANALYTICS_CURRENT_CORRECTION_REFUSALS) && typeof result.replayed === "boolean"
      && result.planSha256 === expectedPlanSha256 && result.counts.planned <= bounds.maxDays
      && result.counts.contributionVersions <= bounds.maxMembers
      && result.counts.currentSourceVersions + result.counts.archiveSourceVersions === result.counts.contributionVersions
      && result.counts.changed + result.counts.unchanged + result.counts.refused === result.counts.planned
      && Object.values(result.refusals).reduce((sum, value) => sum + value, 0) === result.counts.refused;
  }
  if (!valid || typeof result.planSha256 !== "string" || !SHA.test(result.planSha256)) fail("ANALYTICS_V2_REPRICE_RECEIPT_INVALID");
  return structuredClone(result);
}
/** Reject unexpected fields rather than printing a domain/driver object wholesale. */
export function validateAnalyticsRepriceResult(result, options) {
  const { mode, bounds, stamp, pricingMethodVersion, expectedPlanSha256, inputSource, sourceKernelId, processRegistrySha256 } = options;
  if (inputSource !== undefined || sourceKernelId !== undefined) return validateAnalyticsCurrentCorrectionResult(result, options);
  let valid;
  if (mode === "plan") {
    const keys = ["heads", "members", "inputBytes"];
    valid = closed(result, ["schema", "status", "planSha256", "counts", "caps", "target"])
      && result.schema === "analytics-v2-reprice-plan-v1" && result.status === "planned"
      && figures(result.counts, keys) && closed(result.caps, keys)
      && keys.every(key => typeof result.caps[key] === "boolean")
      && result.counts.heads <= bounds.maxDays && result.counts.members <= bounds.maxMembers
      && result.counts.inputBytes <= bounds.maxInputBytes
      && closed(result.target, ["kernelId", "manifestVersion", "registrySha256", "pricingMethodVersion"])
      && result.target.kernelId === stamp.kernel.kernelId && result.target.manifestVersion === stamp.manifestVersion
      && typeof processRegistrySha256 === "string" && SHA.test(processRegistrySha256)
      && result.target.registrySha256 === processRegistrySha256
      && (stamp.manifestVersion !== 1 || result.target.registrySha256 === stamp.kernel.priceRegistrySha256)
      && result.target.pricingMethodVersion === pricingMethodVersion;
  } else {
    valid = closed(result, ["schema", "status", "planSha256", "counts", "refusals", "replayed"])
      && result.schema === "analytics-v2-reprice-execution-v1" && result.status === "complete"
      && figures(result.counts, ["planned", "changed", "equivalent", "unchanged", "refused", "contributionVersions"])
      && figures(result.refusals, ANALYTICS_REPRICE_REFUSALS) && typeof result.replayed === "boolean"
      && result.planSha256 === expectedPlanSha256 && result.counts.planned <= bounds.maxDays
      && result.counts.contributionVersions <= bounds.maxMembers
      && result.counts.changed + result.counts.equivalent + result.counts.unchanged + result.counts.refused === result.counts.planned
      && Object.values(result.refusals).reduce((sum, value) => sum + value, 0) === result.counts.refused;
  }
  if (!valid || typeof result.planSha256 !== "string" || !SHA.test(result.planSha256)) fail("ANALYTICS_V2_REPRICE_RECEIPT_INVALID");
  return structuredClone(result);
}
export async function loadAnalyticsRepriceModules() {
  const [reprice, contract, store] = await Promise.all([
    import("../src/analytics-v2/reprice-store.ts"), import("../src/analytics-v2/reprice.ts"), import("../src/analytics-v2/store.ts"),
  ]);
  return { reprice, contract, store };
}
async function defaultCreatePool(database, { connector }) {
  if (database.kind === "cloud-sql") return createIamPool({ connector,
    instanceConnectionName: database.instanceConnectionName, database: database.database, user: database.iamUser,
    max: ANALYTICS_REPRICE_POOL_MAX, applicationName: "tibotattle-analytics-reprice" });
  const pool = new pg.Pool({ host: database.host, port: database.port, user: database.user, database: database.database,
    ...(database.password === undefined ? {} : { password: database.password }), max: ANALYTICS_REPRICE_POOL_MAX,
    connectionTimeoutMillis: 10_000, idleTimeoutMillis: 30_000, application_name: "tibotattle-analytics-reprice" });
  pool.on("error", () => {});
  return pool;
}
function safeCode(error) {
  try { return SAFE_CODES.has(error?.code) ? error.code : SAFE_CODES.has(error?.message) ? error.message : "ANALYTICS_V2_REPRICE_FAILED"; }
  catch { return "ANALYTICS_V2_REPRICE_FAILED"; }
}
export function analyticsRepriceFailureReceipt(error) {
  const correction = validCorrectionSource(error?.inputSource, error?.sourceKernelId);
  return { schemaVersion: correction ? ANALYTICS_CURRENT_CORRECTION_RECEIPT_VERSION : ANALYTICS_REPRICE_RECEIPT_VERSION,
    ...(correction ? { inputSource: error.inputSource, sourceKernelId: error.sourceKernelId } : {}),
    status: "failed", code: safeCode(error),
    ...(PHASES.has(error?.phase) ? { phase: error.phase } : {}) };
}
export async function runAnalyticsReprice({ argv = process.argv.slice(2), env = process.env, dependencies = {} } = {}) {
  const parsed = parseAnalyticsRepriceArguments(argv, env);
  if (parsed.help) return { status: "help" };
  let phase = "configuration", pool, connector, failure, receipt;
  try {
    const database = await resolveAnalyticsRefreshDatabase(env, { schema: parsed.schema });
    const target = database.target ?? null;
    const nowMs = parsed.nowMs ?? (dependencies.wallClock ?? Date.now)();
    if (!Number.isSafeInteger(nowMs) || nowMs < 0 || !Number.isFinite(new Date(nowMs).getTime())) fail("ANALYTICS_V2_REPRICE_INVALID");
    // S-BIND: the catalog modules, the kernel (an unregistered one is refused
    // before any connection) and the binding request, none of which evaluates
    // a kernel data module.
    phase = "catalog-modules";
    const catalogModules = await resolveAnalyticsCatalogModules(dependencies.catalogModules);
    const bundledKernel = catalogModules.resolveBundledCatalogKernel(dependencies.kernelIdentity);
    if (parsed.inputSource === ANALYTICS_CURRENT_CORRECTION_INPUT_SOURCE
        && parsed.sourceKernelId > bundledKernel.kernelId) fail("ANALYTICS_V2_REPRICE_INVALID");
    const catalogBinding = analyticsCatalogBinding(await resolveAnalyticsCatalogRequest(dependencies), "reprice");
    // A local harness's synthetic keys (no target, local database only; refused otherwise).
    const trustedKeys = await catalogBinding.readAnalyticsV2CatalogTestTrustedKeys({ env, databaseKind: database.kind,
      target, pinnedKeys: catalogModules.catalogTrustedKeys(catalogModules.catalogKeyChannelForTarget(target)) });
    phase = "connection";
    if (database.kind === "cloud-sql") connector = (dependencies.createConnector ?? (() => new Connector()))();
    pool = await (dependencies.createPool ?? defaultCreatePool)(database, { connector });
    // The D2 selection under the pin, bound before any kernel module evaluates.
    phase = "catalog";
    const catalog = await bootstrapAnalyticsCatalog({ pool, schema: parsed.schema, nowMs, target, catalogModules,
      bindCatalog: catalogBinding.binder.bindCatalog, trustedKeys });
    phase = "modules";
    const { reprice, contract, store } = dependencies.modules ?? await loadAnalyticsRepriceModules();
    if (typeof reprice?.planAnalyticsV2Reprice !== "function" || typeof reprice?.executeAnalyticsV2Reprice !== "function"
        || typeof contract?.validAnalyticsV2RepriceBounds !== "function"
        || !figures(contract.ANALYTICS_V2_REPRICE_LIMITS, Object.keys(ANALYTICS_REPRICE_LIMITS))
        || Object.keys(ANALYTICS_REPRICE_LIMITS).some(key => contract.ANALYTICS_V2_REPRICE_LIMITS[key] !== ANALYTICS_REPRICE_LIMITS[key])) {
      fail("ANALYTICS_V2_REPRICE_MODULES_UNAVAILABLE");
    }
    const correction = parsed.inputSource === ANALYTICS_CURRENT_CORRECTION_INPUT_SOURCE;
    if (correction && (typeof reprice.planAnalyticsV2CurrentCorrection !== "function"
        || typeof reprice.executeAnalyticsV2CurrentCorrection !== "function"
        || !figures(reprice.ANALYTICS_V2_CURRENT_CORRECTION_LIMITS, Object.keys(ANALYTICS_REPRICE_LIMITS))
        || Object.keys(ANALYTICS_REPRICE_LIMITS).some(key => reprice.ANALYTICS_V2_CURRENT_CORRECTION_LIMITS[key] !== ANALYTICS_REPRICE_LIMITS[key])
        || !Array.isArray(reprice.ANALYTICS_V2_CURRENT_CORRECTION_REFUSALS)
        || [...reprice.ANALYTICS_V2_CURRENT_CORRECTION_REFUSALS].sort().join(",") !== [...ANALYTICS_CURRENT_CORRECTION_REFUSALS].sort().join(","))) {
      fail("ANALYTICS_V2_REPRICE_MODULES_UNAVAILABLE");
    }
    const bounds = contract.validAnalyticsV2RepriceBounds(parsed.bounds);
    // S-PRICE: the bound catalog is the write guard; the stamp prices at its version.
    if (parsed.mode === "execute" && (catalog.facts.source === "manifest"
      ? parsed.expectedCatalogSha256 !== catalog.facts.manifestDigest : parsed.expectedCatalogSha256 !== null)) {
      fail("ANALYTICS_V2_CATALOG_PIN_MOVED");
    }
    const catalogGuard = catalogBinding.guardFor(catalog.selection);
    const stamp = analyticsRefreshRunStamp(store, dependencies.kernelIdentity, catalogGuard);
    if (correction && parsed.sourceKernelId > stamp.kernel.kernelId) fail("ANALYTICS_V2_REPRICE_INVALID");
    const pricingMethodVersion = store.analyticsV2BundledPricer?.().pricingMethodVersion;
    if (typeof pricingMethodVersion !== "string" || !TOKEN.test(pricingMethodVersion)) fail("ANALYTICS_V2_REPRICE_MODULES_UNAVAILABLE");
    const processRegistrySha256 = typeof store.analyticsV2ProcessPriceRegistry === "function"
      ? (await store.analyticsV2ProcessPriceRegistry())?.registrySha256 : undefined;
    if (typeof processRegistrySha256 !== "string" || !SHA.test(processRegistrySha256)) fail("ANALYTICS_V2_REPRICE_MODULES_UNAVAILABLE");
    phase = parsed.mode;
    const options = { schema: parsed.schema, bounds, stamp, catalogGuard, ...(correction ? { sourceKernelId: parsed.sourceKernelId } : {}) };
    const plan = correction ? reprice.planAnalyticsV2CurrentCorrection : reprice.planAnalyticsV2Reprice;
    const execute = correction ? reprice.executeAnalyticsV2CurrentCorrection : reprice.executeAnalyticsV2Reprice;
    const result = parsed.mode === "plan" ? await plan(pool, options)
      : await execute(pool, { ...options, runId: parsed.runId,
        expectedPlanSha256: parsed.expectedPlanSha256, nowMs });
    phase = "receipt";
    receipt = { schemaVersion: correction ? ANALYTICS_CURRENT_CORRECTION_RECEIPT_VERSION : ANALYTICS_REPRICE_RECEIPT_VERSION,
      ...(correction ? { inputSource: parsed.inputSource, sourceKernelId: parsed.sourceKernelId } : {}),
      status: "ok", mode: parsed.mode,
      target, now: new Date(nowMs).toISOString(), clock: parsed.nowMs === null ? "wall" : "test",
      kernel: { kernelId: stamp.kernel.kernelId, manifestVersion: stamp.manifestVersion },
      catalog: { ...analyticsCatalogReceipt(catalog), registrySha256: processRegistrySha256 },
      result: validateAnalyticsRepriceResult(result, { ...parsed, bounds, stamp, pricingMethodVersion,
        processRegistrySha256 }) };
  } catch (error) { failure = Object.assign(new Error(safeCode(error)), { code: safeCode(error), phase }); }
  try { await (dependencies.closeResources ?? closeCloudSqlResources)({ pools: pool === undefined ? [] : [pool], connector }); }
  catch (error) { failure ??= Object.assign(new Error(safeCode(error)), { code: safeCode(error), phase: "cleanup" }); }
  if (failure) throw Object.assign(failure, parsed.inputSource === undefined ? {} : {
    inputSource: parsed.inputSource, sourceKernelId: parsed.sourceKernelId,
  });
  return receipt;
}
async function main() {
  try {
    const receipt = await runAnalyticsReprice();
    process.stdout.write(receipt.status === "help" ? ANALYTICS_REPRICE_USAGE : `${JSON.stringify(receipt)}\n`);
  } catch (error) {
    process.stderr.write(`${JSON.stringify(analyticsRepriceFailureReceipt(error))}\n`);
    process.exitCode = error?.usage === true ? 2 : 1;
  }
}
if (resolve(process.argv[1] ?? "") === fileURLToPath(import.meta.url)) await main();
