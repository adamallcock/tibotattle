/**
 * analytics-refresh-catalog: the analytics jobs' catalog bootstrap (S-BIND §7,
 * PLAN §2.4 X-5 and X-10). The refresh Job, the reprice Job and their compute
 * Workers price with one catalog per process. This module chooses it, before
 * any kernel module is evaluated, and keeps the choice honest until the write.
 *
 * ORDER (the entries own it; every step here refuses before the next):
 *   configuration -> catalog-modules -> connection -> catalog -> modules ->
 *   stamp -> lock -> read (recheck) -> ... -> write (the store's write guard).
 * - catalog-modules: loadAnalyticsCatalogModules() reaches exactly three
 *   package-free modules through literal dynamic imports (the D2 read module,
 *   the pinned keys and the kernel registry), so an unregistered kernel or a
 *   broken module is refused before any connection, and nothing here can
 *   evaluate a kernel data module (T-NOVENDOR in scripts/catalog-manifest.check.mjs
 *   bundles this file and refuses any vendored or workspace-package input).
 * - catalog: bootstrapAnalyticsCatalog reads the D2 selection under the pin
 *   with the code-pinned keys of the target's channel (or a local harness's
 *   test keys, which only the binding request's scoped reader can supply) and
 *   hands it to the binder. Store faults map through ANALYTICS_CATALOG_CODES;
 *   nothing falls back to the compiled catalog on a fault.
 * - read: recheckAnalyticsCatalog re-resolves the pin inside the run's read
 *   snapshot and applies the write guard's own rule (catalogPinGuardRefusal),
 *   so a pin that moved since the bind ends the run before hours of compute
 *   (ANALYTICS_V2_CATALOG_PIN_MOVED, phase "read"). The write guard re-proves
 *   the same rule inside the write transaction (S-PRICE D-S7).
 *
 * UNBUNDLED RUNS. A spec or check that injects `catalogModules` runs the
 * sources without esbuild, so the kernels import the vendored data modules
 * directly and no substitute exists: it can bind the compiled catalog only.
 * ANALYTICS_UNBUNDLED_COMPILED_BINDER is that binder (its compiled transfer is
 * ANALYTICS_COMPILED_CATALOG_TRANSFER, which the binding check B14 ties to the
 * binder's own), and analyticsUnbundledCatalogGuard its write guard. A bundled
 * entry loads the binding request through its OWN literal dynamic import,
 * never through this module.
 *
 * CONTENT-FREE. Errors carry closed codes only (ANALYTICS_V2_CATALOG_* or the
 * kernel's); analyticsCatalogReceipt states the selection by version, digest,
 * pin and reason. No manifest, envelope, key or SQL text leaves this module.
 *
 * This file is plain JavaScript with no static import: Node loads it natively
 * (the entries' --help, the unbundled checks), and esbuild bundles the three
 * literal imports into each analytics entry.
 */

/** The store read faults a run can meet, as the analytics jobs' closed codes (one map for refresh, reprice and shadow). */
export const ANALYTICS_CATALOG_CODES = Object.freeze({
  CATALOG_STORE_TAMPERED: "ANALYTICS_V2_CATALOG_STORE_TAMPERED",
  CATALOG_STORE_KEY_UNTRUSTED: "ANALYTICS_V2_CATALOG_KEY_UNTRUSTED",
  CATALOG_STORE_SCHEMA_UNSUPPORTED: "ANALYTICS_V2_CATALOG_MANIFEST_UNSUPPORTED",
  CATALOG_STORE_VERSION_UNKNOWN: "ANALYTICS_V2_CATALOG_VERSION_UNKNOWN",
  CATALOG_PIN_NOT_ACTIVE: "ANALYTICS_V2_CATALOG_PIN_NOT_ACTIVE",
});
/** Any other store fault (the database, an argument): the catalog could not be read. */
export const ANALYTICS_CATALOG_UNAVAILABLE = "ANALYTICS_V2_CATALOG_UNAVAILABLE";
/** The catalog modules (or the binding request) could not be loaded, or an injected set is malformed. */
export const ANALYTICS_CATALOG_MODULES_UNAVAILABLE = "ANALYTICS_V2_CATALOG_MODULES_UNAVAILABLE";
/**
 * Every closed code a catalog step of an analytics job can end with: the
 * store map above, the pin rule (read-start recheck and write guard), the
 * module and binder-stage codes, and the binder's and binding request's own
 * (catalog-binding.ts ANALYTICS_V2_CATALOG_ERROR_CODES; the catalog binding
 * PostgreSQL spec ties the two lists). The reprice Job's closed SAFE_CODES
 * take them from here.
 */
export const ANALYTICS_CATALOG_REFUSAL_CODES = Object.freeze([
  ...new Set([
    ...Object.values(ANALYTICS_CATALOG_CODES),
    ANALYTICS_CATALOG_UNAVAILABLE,
    ANALYTICS_CATALOG_MODULES_UNAVAILABLE,
    "ANALYTICS_V2_CATALOG_PIN_MOVED",
    "ANALYTICS_V2_CATALOG_BINDING_UNAVAILABLE",
    "ANALYTICS_V2_CATALOG_MANIFEST_INVALID",
    "ANALYTICS_V2_CATALOG_MANIFEST_UNSUPPORTED",
    "ANALYTICS_V2_CATALOG_LOGIC_UNSUPPORTED",
    "ANALYTICS_V2_CATALOG_BASELINE_NOT_CARRIED",
    "ANALYTICS_V2_CATALOG_KERNEL_REFUSED",
    "ANALYTICS_V2_CATALOG_DELTA_UNSUPPORTED",
    "ANALYTICS_V2_CATALOG_BIND_STATE",
    "ANALYTICS_V2_CATALOG_TRANSFER_INVALID",
    "ANALYTICS_V2_CATALOG_WORKER_MISMATCH",
    "ANALYTICS_V2_CATALOG_TEST_KEYS_FORBIDDEN",
  ]),
]);

/**
 * The compiled catalog's transfer to a compute Worker (equal to the binder's
 * own compiled transfer: B14). A manifest transfer carries the verified
 * payload text instead, which the Worker re-binds (S-DELTA §4.2).
 */
export const ANALYTICS_COMPILED_CATALOG_TRANSFER = Object.freeze({
  schema: "analytics-v2-catalog-transfer-v2",
  mode: "compiled",
  manifestVersion: 1,
  manifestDigest: null,
  payloadText: null,
  key: "[\"analytics-v2-catalog-binding-v2\",\"compiled\",1,null,null]",
});
/** The write guard of a run on the compiled catalog (D2 version 1, no digest). */
export const ANALYTICS_COMPILED_CATALOG_GUARD = Object.freeze({ manifestVersion: 1, manifestDigest: null });

const CATALOG_CODE = /^ANALYTICS_V2_CATALOG_[A-Z_]+$/u;
const KERNEL_REGISTRY_INVALID = "ANALYTICS_V2_KERNEL_REGISTRY_INVALID";
const KERNEL_UNREGISTERED = "ANALYTICS_V2_KERNEL_UNREGISTERED";
const DIGEST = /^[0-9a-f]{64}$/u;
const MAX_VERSION = 2_147_483_647;
const PIN_MODES = Object.freeze(["latest_verified", "pinned", "frozen"]);
const COMPILED_REASONS = Object.freeze(["no_store", "no_active_manifest", "manifest_1"]);
/** What a bundled entry needs from the binding request module (catalog-binding-request.ts). */
const REQUEST_FUNCTIONS = Object.freeze(["createAnalyticsV2CatalogBinder", "analyticsV2CatalogGuardForSelection",
  "readAnalyticsV2CatalogTestTrustedKeys"]);
const BINDER_FUNCTIONS = Object.freeze(["bindCatalog", "transfer", "stampFacts", "compiledPriceCardSource"]);

function refusal(code) {
  return Object.assign(new Error(code), { code });
}

function fail(code) {
  throw refusal(code);
}

const isFunction = (value) => typeof value === "function";
const isVersion = (value) => Number.isSafeInteger(value) && value >= 1 && value <= MAX_VERSION;

/**
 * The catalog module set an analytics job uses, from the three modules
 * loadAnalyticsCatalogModules imports (a spec composes Vite-loaded modules the
 * same way): the D2 selection reads, the pin rule, the store's error classes,
 * the code-pinned keys and the bundled kernel's registry entry.
 * ANALYTICS_V2_CATALOG_MODULES_UNAVAILABLE when a member is missing.
 */
export function analyticsCatalogModulesFrom({ read, keys, kernel } = {}) {
  if (![read?.readCatalogSelectionFromPool, read?.readCatalogSelectionIdentity, read?.catalogKeyChannelForTarget,
    read?.catalogPinGuardRefusal, read?.CatalogPinGuardError, read?.CatalogStoreError, keys?.catalogTrustedKeys,
    kernel?.analyticsV2BundledKernelIdentity, kernel?.resolveAnalyticsV2Kernel].every(isFunction)) {
    fail(ANALYTICS_CATALOG_MODULES_UNAVAILABLE);
  }
  return Object.freeze({
    readCatalogSelectionFromPool: read.readCatalogSelectionFromPool,
    readCatalogSelectionIdentity: read.readCatalogSelectionIdentity,
    catalogKeyChannelForTarget: read.catalogKeyChannelForTarget,
    catalogPinGuardRefusal: read.catalogPinGuardRefusal,
    CatalogPinGuardError: read.CatalogPinGuardError,
    CatalogStoreError: read.CatalogStoreError,
    catalogTrustedKeys: keys.catalogTrustedKeys,
    /**
     * The registry entry naming `identity` (or the bundle's build-time one):
     * ANALYTICS_V2_KERNEL_UNREGISTERED when no entry names it, including an
     * unbundled run that states none.
     */
    resolveBundledCatalogKernel(identity) {
      try {
        return kernel.resolveAnalyticsV2Kernel(identity ?? kernel.analyticsV2BundledKernelIdentity());
      } catch (error) {
        return fail(error?.code === KERNEL_REGISTRY_INVALID ? KERNEL_REGISTRY_INVALID : KERNEL_UNREGISTERED);
      }
    },
  });
}

/** Load the catalog modules (bundled by esbuild from these literals; package-free, so pre-bind safe). */
export async function loadAnalyticsCatalogModules() {
  let parts;
  try {
    const {
      readCatalogSelectionFromPool, readCatalogSelectionIdentity, catalogKeyChannelForTarget, catalogPinGuardRefusal,
      CatalogPinGuardError, CatalogStoreError,
    } = await import("../src/catalog-store-read.ts");
    const { catalogTrustedKeys } = await import("../src/catalog-manifest-keys.ts");
    const { analyticsV2BundledKernelIdentity, resolveAnalyticsV2Kernel } = await import("../src/analytics-v2/kernel.ts");
    parts = {
      read: { readCatalogSelectionFromPool, readCatalogSelectionIdentity, catalogKeyChannelForTarget,
        catalogPinGuardRefusal, CatalogPinGuardError, CatalogStoreError },
      keys: { catalogTrustedKeys },
      kernel: { analyticsV2BundledKernelIdentity, resolveAnalyticsV2Kernel },
    };
  } catch {
    return fail(ANALYTICS_CATALOG_MODULES_UNAVAILABLE);
  }
  return analyticsCatalogModulesFrom(parts);
}

/** An injected module set as is (its functions are checked), or the bundled one. */
export async function resolveAnalyticsCatalogModules(injected) {
  if (injected === undefined) return loadAnalyticsCatalogModules();
  const names = ["readCatalogSelectionFromPool", "readCatalogSelectionIdentity", "catalogKeyChannelForTarget",
    "catalogPinGuardRefusal", "CatalogPinGuardError", "CatalogStoreError", "catalogTrustedKeys",
    "resolveBundledCatalogKernel"];
  if (injected === null || typeof injected !== "object" || !names.every((name) => isFunction(injected[name]))) {
    fail(ANALYTICS_CATALOG_MODULES_UNAVAILABLE);
  }
  return injected;
}

/** The selection a binder must refuse unless it is compiled: an unbundled process has no substitutes to bind. */
export async function refuseManifestBinding(selection) {
  if (selection?.source !== "compiled") fail("ANALYTICS_V2_CATALOG_BINDING_UNAVAILABLE");
  return Object.freeze({ mode: "compiled", manifestVersion: 1, manifestDigest: null });
}

/**
 * The binder of an unbundled run (S-BIND §7.1): it binds the compiled
 * catalog only, its Workers receive the compiled transfer, and it can never
 * state manifest stamp facts. It holds no price-card source of its own.
 */
export const ANALYTICS_UNBUNDLED_COMPILED_BINDER = Object.freeze({
  bindCatalog: refuseManifestBinding,
  transfer: () => ANALYTICS_COMPILED_CATALOG_TRANSFER,
  stampFacts: () => fail("ANALYTICS_V2_CATALOG_BINDING_UNAVAILABLE"),
  compiledPriceCardSource: () => null,
});

/** The write guard of an unbundled run: the compiled catalog, the only one it can bind. */
export function analyticsUnbundledCatalogGuard(selection) {
  if (selection?.source !== "compiled") fail("ANALYTICS_V2_CATALOG_BINDING_UNAVAILABLE");
  return ANALYTICS_COMPILED_CATALOG_GUARD;
}

/**
 * The catalog binding an entry composes for `process` ("refresh" or
 * "reprice"): with the binding request module (bundled, or injected by a
 * spec) its binder, its write-guard rule (the binder's stamp facts must name
 * the selection) and its scoped test-key reader; without it (unbundled), the
 * compiled-only binder and guard, and no test keys.
 */
export function analyticsCatalogBinding(request, process) {
  if (process !== "refresh" && process !== "reprice") fail(ANALYTICS_CATALOG_MODULES_UNAVAILABLE);
  if (request === null) {
    return Object.freeze({ binder: ANALYTICS_UNBUNDLED_COMPILED_BINDER, guardFor: analyticsUnbundledCatalogGuard,
      readAnalyticsV2CatalogTestTrustedKeys: async () => null });
  }
  if (request === undefined || typeof request !== "object" || !REQUEST_FUNCTIONS.every((name) => isFunction(request[name]))) {
    fail(ANALYTICS_CATALOG_MODULES_UNAVAILABLE);
  }
  const binder = request.createAnalyticsV2CatalogBinder(process);
  if (binder === null || typeof binder !== "object" || !BINDER_FUNCTIONS.every((name) => isFunction(binder[name]))) {
    fail(ANALYTICS_CATALOG_MODULES_UNAVAILABLE);
  }
  return Object.freeze({
    binder,
    guardFor: (selection) => request.analyticsV2CatalogGuardForSelection(selection, binder),
    readAnalyticsV2CatalogTestTrustedKeys: (input) => request.readAnalyticsV2CatalogTestTrustedKeys(input),
  });
}

/** A store read fault as a closed analytics code (a non-store error is "unavailable"; nothing is echoed). */
function storeFailure(error, catalogModules) {
  const code = error instanceof catalogModules.CatalogStoreError ? error.code : null;
  return refusal(typeof code === "string" && Object.hasOwn(ANALYTICS_CATALOG_CODES, code)
    ? ANALYTICS_CATALOG_CODES[code] : ANALYTICS_CATALOG_UNAVAILABLE);
}

/** The D2 selection facts this module relies on (closed values; the verified manifest stays with the selection). */
function selectionFacts(selection) {
  const pin = selection?.pin;
  const compiled = selection?.source === "compiled";
  const valid = selection !== null && typeof selection === "object"
    && (compiled || selection?.source === "manifest")
    && isVersion(selection.manifestVersion)
    && (compiled ? selection.manifestVersion === 1 && selection.manifestDigest === null
      && selection.verified === null && COMPILED_REASONS.includes(selection.compiledReason)
      : selection.manifestVersion >= 2 && typeof selection.manifestDigest === "string"
        && DIGEST.test(selection.manifestDigest) && selection.compiledReason === null
        && selection.verified !== null && typeof selection.verified === "object")
    && (selection.pinEventNo === null || (Number.isSafeInteger(selection.pinEventNo) && selection.pinEventNo >= 1))
    && pin !== null && typeof pin === "object" && PIN_MODES.includes(pin.mode)
    && (pin.mode === "latest_verified" ? pin.version === null : isVersion(pin.version));
  if (!valid) fail(ANALYTICS_CATALOG_UNAVAILABLE);
  return Object.freeze({
    source: selection.source,
    manifestVersion: selection.manifestVersion,
    manifestDigest: selection.manifestDigest,
    pinEventNo: selection.pinEventNo,
    pin: Object.freeze({ mode: pin.mode, version: pin.version }),
    compiledReason: selection.compiledReason,
  });
}

/**
 * The catalog phase: read the D2 selection under the pin at the run's clock
 * (`trustedKeys` from a local harness, else the code-pinned keys of the
 * target's channel), then bind it with `bindCatalog`. Returns
 * `{ selection, facts }`: the store's selection (the binding request's guard
 * rule reads it) and its content-free facts. Store faults are refused with
 * ANALYTICS_CATALOG_CODES; a binder's ANALYTICS_V2_CATALOG_* refusal passes
 * through unchanged; any other binder error is rethrown for the job's generic
 * code. A binder that reports another catalog than the selection is
 * ANALYTICS_V2_CATALOG_BIND_STATE.
 */
export async function bootstrapAnalyticsCatalog({ pool, schema, nowMs, target = null, catalogModules, bindCatalog,
  trustedKeys = null }) {
  if (!isFunction(bindCatalog)) fail(ANALYTICS_CATALOG_MODULES_UNAVAILABLE);
  let selection;
  try {
    const keys = trustedKeys ?? catalogModules.catalogTrustedKeys(catalogModules.catalogKeyChannelForTarget(target));
    selection = await catalogModules.readCatalogSelectionFromPool({ pool, schema, trustedKeys: keys, nowMs });
  } catch (error) {
    throw storeFailure(error, catalogModules);
  }
  const facts = selectionFacts(selection);
  let bound;
  try {
    bound = await bindCatalog(selection);
  } catch (error) {
    if (typeof error?.code === "string" && CATALOG_CODE.test(error.code)) throw refusal(error.code);
    throw error;
  }
  if (bound === null || typeof bound !== "object" || bound.mode !== facts.source
      || bound.manifestVersion !== facts.manifestVersion || bound.manifestDigest !== facts.manifestDigest) {
    fail("ANALYTICS_V2_CATALOG_BIND_STATE");
  }
  return Object.freeze({ selection, facts });
}

/**
 * The read-start recheck (phase "read"): the pin, re-resolved in the run's
 * read snapshot at the run's clock, must still be the catalog the run bound
 * (`guard`). Same rule and mapping as the write guard: a version not active
 * yet or another version is ANALYTICS_V2_CATALOG_PIN_MOVED; another digest
 * or a tampered table is ANALYTICS_V2_CATALOG_STORE_TAMPERED; any other
 * fault is ANALYTICS_V2_CATALOG_UNAVAILABLE. Reads columns only.
 */
export async function recheckAnalyticsCatalog({ client, schema, nowMs, guard, catalogModules }) {
  const { CatalogPinGuardError, CatalogStoreError } = catalogModules;
  let identity;
  try {
    identity = await catalogModules.readCatalogSelectionIdentity({ client, schema, nowMs });
  } catch (error) {
    if (error instanceof CatalogStoreError && error.code === "CATALOG_PIN_NOT_ACTIVE") {
      throw new CatalogPinGuardError("ANALYTICS_V2_CATALOG_PIN_MOVED", "read");
    }
    if (error instanceof CatalogStoreError && error.code === "CATALOG_STORE_TAMPERED") {
      throw new CatalogPinGuardError("ANALYTICS_V2_CATALOG_STORE_TAMPERED", "read");
    }
    throw refusal(ANALYTICS_CATALOG_UNAVAILABLE);
  }
  const code = catalogModules.catalogPinGuardRefusal(identity, guard);
  if (code !== null) throw new CatalogPinGuardError(code, "read");
  return identity;
}

/**
 * The receipt's `catalog` key (first-roll safety: an operator reads which
 * catalog a run bound, and under which pin): the D2 source, version and
 * digest, the pin read and its event, and why a compiled run is compiled.
 */
export function analyticsCatalogReceipt(catalog) {
  const facts = catalog?.facts;
  if (facts === null || typeof facts !== "object") fail(ANALYTICS_CATALOG_UNAVAILABLE);
  return Object.freeze({
    source: facts.source,
    manifestVersion: facts.manifestVersion,
    manifestDigest: facts.manifestDigest,
    pin: facts.pin,
    pinEventNo: facts.pinEventNo,
    compiledReason: facts.compiledReason,
  });
}
