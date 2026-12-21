/**
 * The analytics catalog binding policy (S-BIND §5.3): build time only.
 *
 * The analytics kernels read the vendored price registry and reviewed model
 * catalog at module evaluation. In the analytics bundles (refresh Job, compute
 * Worker, reprice Job, shadow) this esbuild plugin resolves exactly the
 * reviewed import edges into those two data modules (CATALOG_BINDING_EDGES,
 * action "rebind") to the substitutes under src/analytics-v2/, which take
 * their exports from the catalog binder (catalog-binding.ts). Every other edge
 * keeps the compiled module: the closed wire vocabularies (constants.js,
 * telemetry-v0.1.js, the performance contracts) and the completeness contract.
 * An importer the table does not name is left alone by the plugin and refused
 * after the build (assertAnalyticsCatalogBinding, CATALOG_BINDING_EDGE_UNREVIEWED).
 *
 * The policy applies to the vendored copy and to the line copy of each
 * package (an apps/worker/node_modules/@app-usagemonitor/<pkg>/ copy or the
 * repository's packages/<pkg>/, which the image links). One substitute serves
 * both, so a line-copy rebind requires identical bytes or the explicitly
 * reviewed pair of generated and vendored source digests below.
 * The two vendored accounting edges into cost-ledger.js use the current
 * line ledger so zero-quantity coverage is checked against the bound cards.
 * The compute closure hashes that line module as an ordinary source input.
 *
 * At setup the plugin ties the binder's asserted Fast multiplier to the
 * vendored subscription-speed.js literal (CATALOG_BINDING_ASSERTION_DRIFT):
 * the binder cannot import that constant without evaluating a substitute.
 *
 * Nothing at runtime imports this module. Its file is hashed into the kernel
 * compute closure and the pricer as a binding policy (it decides which
 * modules the kernels evaluate), as the fast-pricer and telemetry-bounds
 * policies are.
 */
import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { dirname, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

/** This policy file (hashed into the compute closure and the pricer). */
export const CATALOG_BINDING_POLICY = fileURLToPath(import.meta.url);
/** The vendored kernel directory, relative to the Worker root (fixed across re-vendors). */
const VENDOR_RELATIVE = "vendor/analytics-d43c8f92";
const WORKSPACE_SCOPE = "@app-usagemonitor";
/** The substitutes, by data module (Worker-root-relative). */
export const CATALOG_BINDING_SUBSTITUTES = Object.freeze({
  "price-registry": "src/analytics-v2/catalog-bound-price-registry.ts",
  "model-catalog": "src/analytics-v2/catalog-bound-model-catalog.ts",
});
/** The binder and the compiled reference shim (Worker-root-relative), in every analytics bundle. */
export const CATALOG_BINDING_CORE = Object.freeze([
  "src/analytics-v2/catalog-binding.ts",
  "src/analytics-v2/catalog-compiled-reference.js",
]);
const CATALOG_BINDING_SHIM = CATALOG_BINDING_CORE[1];
/** The plumbing binding request (Worker-root-relative): never in the compute closure, never in a service bundle. */
export const CATALOG_BINDING_REQUEST = "src/analytics-v2/catalog-binding-request.ts";
/** The two data modules, by package and path inside the package. */
export const CATALOG_BINDING_DATA_MODULES = Object.freeze({
  "price-registry": Object.freeze({ package: "accounting", inside: "src/price-registry.js" }),
  "model-catalog": Object.freeze({ package: "telemetry-contract", inside: "src/model-catalog.js" }),
});
/** The esbuild define a test bundle may set to admit a delta; production bundles define it as `null`. */
export const CATALOG_BINDING_TEST_ADMIT_DEFINE = "__ANALYTICS_V2_CATALOG_TEST_ADMIT__";

const edge = (pkg, importer, specifier, data, action) => Object.freeze({ package: pkg, importer, specifier, data, action });
/**
 * Every reviewed importer of a data module (package, path inside it, the
 * specifier it imports with). "rebind" resolves to the substitute; "compiled"
 * keeps the vendored or line data module.
 */
export const CATALOG_BINDING_EDGES = Object.freeze([
  edge("accounting", "index.js", "./src/price-registry.js", "price-registry", "rebind"),
  edge("accounting", "src/subscription-speed.js", "./price-registry.js", "price-registry", "rebind"),
  edge("accounting", "src/local-api-pricing.js", "./price-registry.js", "price-registry", "rebind"),
  edge("accounting", "src/cost-ledger.js", "./price-registry.js", "price-registry", "rebind"),
  edge("telemetry-contract", "index.js", "./src/model-catalog.js", "model-catalog", "rebind"),
  edge("telemetry-contract", "src/admin-model-history.js", "./model-catalog.js", "model-catalog", "rebind"),
  // The closed v0.2 TELEMETRY_MODEL_IDS enum.
  edge("telemetry-contract", "src/constants.js", "./model-catalog.js", "model-catalog", "compiled"),
  // The closed v0.1 wire.
  edge("telemetry-contract", "src/telemetry-v0.1.js", "./model-catalog.js", "model-catalog", "compiled"),
  // The closed performance wire.
  edge("telemetry-contract", "src/telemetry-performance-v1.js", "./model-catalog.js", "model-catalog", "compiled"),
  // Not bundled today; listed so a future importer fails closed on the compiled module.
  edge("telemetry-contract", "src/telemetry-performance-v1-schemas.js", "./model-catalog.js", "model-catalog", "compiled"),
  // The completeness contract's default argument; the binder calls it with an explicit catalog.
  edge("telemetry-contract", "src/model-catalog-contract.js", "./model-catalog.js", "model-catalog", "compiled"),
]);

/** Build-time refusal codes. */
export const CATALOG_BINDING_BUILD_CODES = Object.freeze([
  "CATALOG_BINDING_EDGE_UNREVIEWED",
  "CATALOG_BINDING_MISSING",
  "CATALOG_BINDING_IN_SERVICE_BUNDLE",
  "CATALOG_BINDING_WEB_MIRROR_REACHED",
  "CATALOG_BINDING_LINE_COPY_DIVERGED",
  "CATALOG_BINDING_ASSERTION_DRIFT",
  "CATALOG_BINDING_TEST_DEFINE_FORBIDDEN",
  "CATALOG_BINDING_TEST_DEFINE_UNREPLACED",
]);

/** The vendored subscription-speed.js literal and the binder's asserted copy of it (one line each). */
const VENDORED_FAST_MULTIPLIER = /^export const FAST_MODE_ASSUMED_MULTIPLIER = (\d+);$/gmu;
const ASSERTED_FAST_MULTIPLIER = /^export const ANALYTICS_V2_CATALOG_ASSERTED_FAST_MODE_MULTIPLIER = (\d+);$/gmu;
/** esbuild filters are Go regular expressions: no `u` flag. Never matches the shim's vendored-path specifiers. */
const DATA_MODULE_SPECIFIER = /^\.{1,2}\/(?:src\/)?(?:price-registry|model-catalog)\.js$/;
// The current generated line reproduces the vendored data. Pin both complete
// modules so a future source change requires a new reviewed comparison.
const REVIEWED_LINE_PAIRS = Object.freeze({
  "price-registry": Object.freeze([
    "2d4060f2136e288a82da7b385f24fec3aea4fdc2a44f434199c29721a6d8dd4a",
    "434befd4e05911cdf16e3ba24a2186360f0dafe14324da2db6da10cdd3627a89",
  ]),
  "model-catalog": Object.freeze([
    "767437ec677f81ddaaa01ea05104f096bf5b286ec46789c401248297c304a47b",
    "930ba2f785f9fafcf68fcdb29bff20c29d5908611830608295f819c1686670ad",
  ]),
});

export function reviewedCatalogLinePair(data, line, vendored) {
  if (Buffer.from(line).equals(Buffer.from(vendored))) return true;
  const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
  const pair = REVIEWED_LINE_PAIRS[data];
  return pair !== undefined && digest(line) === pair[0] && digest(vendored) === pair[1];
}

function refuse(code, detail = {}) {
  throw Object.assign(new Error(code), { code, ...detail });
}

function workerRootOf(workerRoot) {
  if (typeof workerRoot !== "string" || workerRoot.length === 0) throw new TypeError("CATALOG_BINDING_ROOT_INVALID");
  return resolve(workerRoot);
}

/** Absolute paths of the binding modules for one Worker root. */
export function catalogBindingPaths(workerRoot) {
  const root = workerRootOf(workerRoot);
  const at = (path) => resolve(root, ...path.split("/"));
  return Object.freeze({
    policy: CATALOG_BINDING_POLICY,
    substitutes: Object.freeze(Object.fromEntries(Object.entries(CATALOG_BINDING_SUBSTITUTES)
      .map(([data, path]) => [data, at(path)]))),
    core: Object.freeze(CATALOG_BINDING_CORE.map(at)),
    shim: at(CATALOG_BINDING_SHIM),
    request: at(CATALOG_BINDING_REQUEST),
    vendorPackages: resolve(root, ...VENDOR_RELATIVE.split("/"), "packages"),
    linePackages: resolve(root, "..", "..", "packages"),
    webMirror: resolve(root, "..", "web", "public", "model-catalog.generated.js"),
  });
}

/** The node_modules parsing of analytics-kernel-closure.mjs packageOf; null where packageOf refuses. */
function nodeModulesPackage(absolute) {
  const parts = absolute.split(sep);
  const at = parts.lastIndexOf("node_modules");
  if (at < 0) return null;
  const scoped = parts[at + 1]?.startsWith("@");
  const nameParts = parts.slice(at + 1, at + (scoped ? 3 : 2));
  if (nameParts.length !== (scoped ? 2 : 1) || nameParts.some((part) => !part)) return null;
  const inside = parts.slice(at + 1 + nameParts.length);
  return inside.length === 0 ? null : { nameParts, inside };
}

/**
 * Which binding-relevant module a path is: the compiled reference shim
 * (`{ kind: "shim" }`), a file of a workspace package's vendored copy or line
 * copy (`{ kind: "package", copy, package, inside }`), or null.
 */
export function catalogBindingModuleKey(path, workerRoot) {
  if (typeof path !== "string" || path.length === 0) return null;
  const paths = catalogBindingPaths(workerRoot);
  const absolute = resolve(path.split("?")[0]);
  if (absolute === paths.shim) return Object.freeze({ kind: "shim" });
  const insidePackages = (root, copy) => {
    if (!absolute.startsWith(`${root}${sep}`)) return null;
    const [name, ...inside] = relative(root, absolute).split(sep);
    return name && inside.length > 0 ? Object.freeze({ kind: "package", copy, package: name, inside: inside.join("/") })
      : null;
  };
  const vendored = insidePackages(paths.vendorPackages, "vendored");
  if (vendored !== null) return vendored;
  const installed = nodeModulesPackage(absolute);
  if (installed !== null) {
    return installed.nameParts[0] === WORKSPACE_SCOPE && installed.nameParts.length === 2
      ? Object.freeze({ kind: "package", copy: "line", package: installed.nameParts[1], inside: installed.inside.join("/") })
      : null;
  }
  return insidePackages(paths.linePackages, "line");
}

/** The data module (`"price-registry"` / `"model-catalog"`) a path is, vendored or line copy, else null. */
function dataModuleOf(path, workerRoot) {
  const key = catalogBindingModuleKey(path, workerRoot);
  if (key?.kind !== "package") return null;
  for (const [data, module] of Object.entries(CATALOG_BINDING_DATA_MODULES)) {
    if (key.package === module.package && key.inside === module.inside) return data;
  }
  return null;
}

function reviewedEdge(key, specifier) {
  return key?.kind === "package"
    ? CATALOG_BINDING_EDGES.find((entry) => entry.package === key.package && entry.importer === key.inside
      && entry.specifier === specifier) ?? null
    : null;
}

function textOf(bytes) {
  return typeof bytes === "string" ? bytes : Buffer.from(bytes).toString("utf8");
}

function singleMatch(text, pattern) {
  const matches = [...text.matchAll(pattern)];
  return matches.length === 1 ? matches[0][1] : null;
}

/**
 * The Fast multiplier tie: exactly one vendored
 * `export const FAST_MODE_ASSUMED_MULTIPLIER = N;` line and exactly one binder
 * `export const ANALYTICS_V2_CATALOG_ASSERTED_FAST_MODE_MULTIPLIER = N;` line,
 * with the same N; CATALOG_BINDING_ASSERTION_DRIFT otherwise.
 */
export async function assertCatalogBindingFastMultiplier(workerRoot, { read = readFile } = {}) {
  const root = workerRootOf(workerRoot);
  const paths = catalogBindingPaths(root);
  let vendored;
  let asserted;
  try {
    vendored = singleMatch(textOf(await read(resolve(paths.vendorPackages, "accounting", "src", "subscription-speed.js"))),
      VENDORED_FAST_MULTIPLIER);
    asserted = singleMatch(textOf(await read(paths.core[0])), ASSERTED_FAST_MULTIPLIER);
  } catch {
    refuse("CATALOG_BINDING_ASSERTION_DRIFT");
  }
  if (vendored === null || asserted === null || vendored !== asserted) refuse("CATALOG_BINDING_ASSERTION_DRIFT");
  return Number(asserted);
}

/**
 * The esbuild plugin of the analytics bundles. Active only for
 * platform "node" and format "esm". `read` is fs readFile (a check may
 * substitute it).
 */
export function analyticsCatalogBindingPlugin(workerRoot, { read = readFile } = {}) {
  const root = workerRootOf(workerRoot);
  const paths = catalogBindingPaths(root);
  return Object.freeze({
    name: "analytics-v2-catalog-binding",
    async setup(build) {
      if (build.initialOptions.platform !== "node" || build.initialOptions.format !== "esm") return;
      await assertCatalogBindingFastMultiplier(root, { read });
      // The current accounting ledger checks zero-quantity events against the
      // supplied price cards. The older vendored ledger only checks the
      // compiled array. Resolve the two reviewed vendor edges to the current
      // ledger so a bound catalog retains that coverage check.
      build.onResolve({ filter: /^\.\/(?:src\/)?cost-ledger\.js$/ }, (args) => {
        const key = catalogBindingModuleKey(args.importer, root);
        if (key?.kind !== "package" || key.copy !== "vendored" || key.package !== "accounting") return undefined;
        if ((key.inside === "index.js" && args.path === "./src/cost-ledger.js")
          || (key.inside === "src/local-api-pricing.js" && args.path === "./cost-ledger.js")) {
          return { path: resolve(paths.linePackages, "accounting", "src", "cost-ledger.js") };
        }
        return undefined;
      });
      build.onResolve({ filter: DATA_MODULE_SPECIFIER }, async (args) => {
        const key = catalogBindingModuleKey(args.importer, root);
        const entry = reviewedEdge(key, args.path);
        if (entry === null || entry.action !== "rebind") return undefined;
        const target = resolve(dirname(resolve(args.importer)), args.path);
        if (dataModuleOf(target, root) !== entry.data) return undefined;
        if (key.copy === "line") {
          const module = CATALOG_BINDING_DATA_MODULES[entry.data];
          let line;
          let vendored;
          try {
            [line, vendored] = await Promise.all([read(target),
              read(resolve(paths.vendorPackages, module.package, ...module.inside.split("/")))]);
          } catch {
            refuse("CATALOG_BINDING_LINE_COPY_DIVERGED", { data: entry.data });
          }
          if (!reviewedCatalogLinePair(entry.data, line, vendored)) {
            refuse("CATALOG_BINDING_LINE_COPY_DIVERGED", { data: entry.data });
          }
        }
        return { path: paths.substitutes[entry.data] };
      });
    },
  });
}

function outputOf(metafile, entry, absolute) {
  return Object.values(metafile?.outputs ?? {})
    .find((candidate) => candidate.entryPoint !== undefined && absolute(candidate.entryPoint) === entry);
}

/**
 * Refuse an analytics bundle whose catalog binding is incomplete. `metafile`
 * paths are relative to `cwd` (esbuild's working directory);
 * `requiredEntries` are absolute entry paths; `outputs`, when given, are the
 * written bundles (`{ text }` or `{ contents }`).
 * - every edge into a data module is a reviewed "compiled" edge, or the
 *   shim's import of a vendored data module (CATALOG_BINDING_EDGE_UNREVIEWED);
 * - each required entry's output holds both substitutes, the binder and the
 *   shim (CATALOG_BINDING_MISSING);
 * - the stale web mirror is never an input (CATALOG_BINDING_WEB_MIRROR_REACHED);
 * - no output still names the test define (CATALOG_BINDING_TEST_DEFINE_UNREPLACED).
 */
export function assertAnalyticsCatalogBinding(metafile, { workerRoot, cwd = process.cwd(), requiredEntries,
  outputs } = {}) {
  if (!Array.isArray(requiredEntries) || requiredEntries.length === 0) {
    throw new TypeError("CATALOG_BINDING_REQUIRED_ENTRIES_INVALID");
  }
  const root = workerRootOf(workerRoot);
  const paths = catalogBindingPaths(root);
  const absolute = (path) => resolve(cwd, path);
  for (const [path, input] of Object.entries(metafile?.inputs ?? {})) {
    const importer = absolute(path);
    if (importer === paths.webMirror) refuse("CATALOG_BINDING_WEB_MIRROR_REACHED");
    const module = catalogBindingModuleKey(importer, root);
    if (module?.kind === "package" && module.copy === "vendored"
      && module.package === "accounting" && module.inside === "src/cost-ledger.js") {
      refuse("CATALOG_BINDING_EDGE_UNREVIEWED", { importer: relative(root, importer).split(sep).join("/") });
    }
    for (const imported of input?.imports ?? []) {
      if (imported.external) continue;
      const target = absolute(imported.path);
      if (target === paths.webMirror) refuse("CATALOG_BINDING_WEB_MIRROR_REACHED");
      const data = dataModuleOf(target, root);
      if (data === null) continue;
      const key = catalogBindingModuleKey(importer, root);
      if (key?.kind === "shim" && catalogBindingModuleKey(target, root)?.copy === "vendored") continue;
      const entry = reviewedEdge(key, imported.original);
      if (entry === null || entry.action !== "compiled" || entry.data !== data) {
        refuse("CATALOG_BINDING_EDGE_UNREVIEWED", { importer: relative(root, importer).split(sep).join("/"),
          specifier: typeof imported.original === "string" ? imported.original : null });
      }
    }
  }
  const required = [...Object.values(paths.substitutes), ...paths.core];
  for (const entry of requiredEntries) {
    const output = outputOf(metafile, resolve(entry), absolute);
    const inputs = new Set(Object.keys(output?.inputs ?? {}).map(absolute));
    if (output === undefined || required.some((path) => !inputs.has(path))) {
      refuse("CATALOG_BINDING_MISSING", { entry: relative(root, resolve(entry)).split(sep).join("/") });
    }
  }
  if (outputs !== undefined) {
    for (const output of outputs) {
      const text = typeof output?.text === "string" ? output.text : textOf(output?.contents ?? "");
      if (text.includes(CATALOG_BINDING_TEST_ADMIT_DEFINE)) refuse("CATALOG_BINDING_TEST_DEFINE_UNREPLACED");
    }
  }
}

/**
 * Refuse a service bundle (the origin and every non-analytics entry) that
 * reaches a substitute, the binder or the binding request
 * (CATALOG_BINDING_IN_SERVICE_BUNDLE): the origin is never process-bound.
 */
export function assertAnalyticsCatalogBindingAbsent(metafile, { workerRoot, cwd = process.cwd() } = {}) {
  const root = workerRootOf(workerRoot);
  const paths = catalogBindingPaths(root);
  const forbidden = new Set([...Object.values(paths.substitutes), paths.core[0], paths.request]);
  const absolute = (path) => resolve(cwd, path);
  const reached = [
    ...Object.keys(metafile?.inputs ?? {}),
    ...Object.values(metafile?.outputs ?? {}).flatMap((output) => Object.keys(output?.inputs ?? {})),
  ].map(absolute).find((path) => forbidden.has(path));
  if (reached !== undefined) {
    refuse("CATALOG_BINDING_IN_SERVICE_BUNDLE", { input: relative(root, reached).split(sep).join("/") });
  }
}

/** The production defines of every analytics build: the test admission is the literal `null`. */
export function catalogBindingProductionDefines() {
  return Object.freeze({ [CATALOG_BINDING_TEST_ADMIT_DEFINE]: "null" });
}

/** Refuse build options whose define does not map the test admission to exactly `null`. */
export function assertCatalogBindingProductionDefines(options) {
  const define = options?.define;
  if (define === null || typeof define !== "object" || define[CATALOG_BINDING_TEST_ADMIT_DEFINE] !== "null") {
    refuse("CATALOG_BINDING_TEST_DEFINE_FORBIDDEN");
  }
}
