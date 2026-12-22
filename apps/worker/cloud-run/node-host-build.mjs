import { analyticsCatalogBindingPlugin, catalogBindingProductionDefines } from "./analytics-catalog-binding.mjs";
import { analyticsFastPricerPlugin } from "./analytics-fast-pricer-binding.mjs";
import { telemetryByteBoundsPlugin } from "./telemetry-byte-bounds-binding.mjs";
import { relative, resolve } from "node:path";

// Build-time composition of the Cloud Run Node host primitives (Wave 1A).
// Never bundled and never run in a served or refresh process: cloud-run/build.mjs,
// the kernel-registry check, host.check.mjs and the v0x admission scan import
// it so that every in-repo esbuild of the Cloud Run entries sees the import
// graph that ships. It is outside the analytics kernel compute closure, so an
// edit here does not change the compute class; what it resolves to
// (node-host-primitives.mjs) is inside it. The telemetry byte-bound transform
// policy is also explicitly hashed by analytics-kernel-closure.mjs, and so is
// the catalog binding policy (analytics-catalog-binding.mjs) the analytics
// builds add.

/** The files nodeHostAliasPlugin resolves to node-host-primitives.mjs (a build asserts neither remains in a bundle). */
export function nodeHostAliasedFiles(workerRoot) {
  if (typeof workerRoot !== "string" || workerRoot.length === 0) throw new TypeError("NODE_HOST_ALIAS_ROOT_INVALID");
  return Object.freeze([
    resolve(workerRoot, "src", "host-primitives.ts"),
    resolve(workerRoot, "vendor", "analytics-d43c8f92", "apps", "worker", "src", "crypto.ts"),
  ]);
}

/** The runtime module the aliased files resolve to. */
export function nodeHostPrimitivesModule(workerRoot) {
  if (typeof workerRoot !== "string" || workerRoot.length === 0) throw new TypeError("NODE_HOST_ALIAS_ROOT_INVALID");
  return resolve(workerRoot, "cloud-run", "node-host-primitives.mjs");
}

/**
 * The esbuild plugin that composes the Node host primitives into the Cloud
 * Run bundles. It resolves exactly the nodeHostAliasedFiles, from any
 * relative importer, to node-host-primitives.mjs. The vendored crypto.ts stays
 * byte-identical: it leaves the bundle, and the primitives module enters the
 * compute closure in its place (a new kernel id). An importer the filter does
 * not see (an absolute path, a `.js` specifier) leaves the replaced file in
 * the bundle, which assertNodeHostAlias refuses.
 *
 * Only ESM output is aliased. The kernel-registry resolver bundles
 * src/analytics-v2/kernel.ts as a self-contained IIFE and evaluates it in a
 * bare vm context with WebCrypto and no `require`; there the portable
 * default stays, and it computes the same digests.
 */
export function nodeHostAliasPlugin(workerRoot) {
  const aliased = new Set(nodeHostAliasedFiles(workerRoot));
  const primitives = nodeHostPrimitivesModule(workerRoot);
  return Object.freeze({
    name: "node-host-primitives",
    setup(build) {
      if (build.initialOptions.format !== "esm") return;
      // esbuild filters are Go regular expressions: no `u` flag.
      build.onResolve({ filter: /^\.{1,2}\/(?:.*\/)?(?:host-primitives|crypto)(?:\.ts)?$/ }, (args) => {
        const target = resolve(args.resolveDir, args.path);
        return aliased.has(target.endsWith(".ts") ? target : `${target}.ts`) ? { path: primitives } : undefined;
      });
    },
  });
}

/** The plugins of cloud-run/build.mjs, for every in-repo esbuild of the Cloud Run entries. */
export function cloudRunBuildPlugins(workerRoot, sourceOptions = {}) {
  return [analyticsFastPricerPlugin(), nodeHostAliasPlugin(workerRoot), telemetryByteBoundsPlugin(workerRoot, sourceOptions)];
}

/**
 * The entries whose bundles evaluate the analytics kernels and so bind a
 * catalog (S-BIND §9.1): the refresh Job, its compute Worker, the reprice Job,
 * the catalog operator command (A-OPS-7: it imports the refresh entry's
 * helpers, and through them the refresh's binding request and kernels, so its
 * bundle reaches the binder) and the catalog shadow (S-OPS E1: it binds the
 * candidate as the refresh would, so a manifest the refresh could not bind
 * fails the shadow the same way). Every other entry is a service bundle,
 * which never holds the binder or a substitute.
 */
export const ANALYTICS_KERNEL_ENTRY_NAMES = Object.freeze(["analytics-refresh", "analytics-refresh-worker",
  "analytics-reprice", "catalog-manifest-ops", "analytics-catalog-shadow"]);

/**
 * The plugins of the analytics builds: cloud-run/build.mjs's plugins plus the
 * catalog binding plugin, which rewires the reviewed import edges into the
 * vendored price registry and model catalog to the binder's substitutes.
 * Every in-repo esbuild that computes the kernel identity, prices with the
 * kernels or evaluates an analytics entry the way it ships uses these
 * (analytics-kernel-closure.mjs refuses an identity computed without them).
 */
export function analyticsKernelBuildPlugins(workerRoot, sourceOptions = {}) {
  return [...cloudRunBuildPlugins(workerRoot, sourceOptions), analyticsCatalogBindingPlugin(workerRoot, sourceOptions)];
}

/**
 * Split cloud-run/build.mjs's one options object (one literal entryPoints
 * block, which the v0x admission scan parses) into the analytics build and
 * the service build:
 * - analytics: the entries named in ANALYTICS_KERNEL_ENTRY_NAMES, with
 *   analyticsKernelBuildPlugins and the production catalog defines (the test
 *   delta admission is the literal `null`);
 * - service: every other entry, with cloudRunBuildPlugins.
 * Both keep every other option (outdir, entryNames, outExtension, externals),
 * so the two builds write beside each other with no shared chunk. The
 * partition decides the plugins, so options that already carry a plugin list
 * are refused rather than silently replaced, and so is an entryPoints value
 * that is not a name-to-file record or that lacks a named analytics entry
 * (CLOUD_RUN_BUILD_ENTRY_PARTITION_INVALID). `sourceOptions` ({ read }) reach
 * both plugin lists, so a check can substitute source bytes.
 */
export function partitionCloudRunBuildOptions(options, workerRoot, sourceOptions = {}) {
  const entryPoints = options?.entryPoints;
  if (entryPoints === null || typeof entryPoints !== "object" || Array.isArray(entryPoints)) {
    refuse("CLOUD_RUN_BUILD_ENTRY_PARTITION_INVALID", { detail: "entryPoints" });
  }
  if (options.plugins !== undefined) refuse("CLOUD_RUN_BUILD_ENTRY_PARTITION_INVALID", { detail: "plugins" });
  const names = Object.keys(entryPoints);
  const missing = ANALYTICS_KERNEL_ENTRY_NAMES.filter((name) => !names.includes(name));
  if (missing.length > 0) refuse("CLOUD_RUN_BUILD_ENTRY_PARTITION_INVALID", { detail: "analytics", missing });
  const pick = (analytics) => Object.fromEntries(Object.entries(entryPoints)
    .filter(([name]) => ANALYTICS_KERNEL_ENTRY_NAMES.includes(name) === analytics));
  return Object.freeze({
    analytics: { ...options, entryPoints: pick(true), plugins: analyticsKernelBuildPlugins(workerRoot, sourceOptions),
      define: { ...(options.define ?? {}), ...catalogBindingProductionDefines() } },
    service: { ...options, entryPoints: pick(false), plugins: cloudRunBuildPlugins(workerRoot, sourceOptions) },
  });
}

function refuse(code, detail) {
  throw Object.assign(new Error(code), { code, ...detail });
}

/**
 * Refuse a bundle that still holds a file the Node host alias replaces
 * (CLOUD_RUN_BUILD_NODE_HOST_ALIAS_ESCAPED), or in which a required entry
 * does not hash through node-host-primitives.mjs
 * (CLOUD_RUN_BUILD_NODE_HOST_ALIAS_MISSING): an importer that escaped the
 * alias would otherwise silently fall back to WebCrypto. `metafile` paths are
 * relative to `cwd` (esbuild's working directory); `requiredEntries` are
 * absolute entry-point paths.
 */
export function assertNodeHostAlias(metafile, { workerRoot, requiredEntries, cwd = process.cwd() }) {
  if (!Array.isArray(requiredEntries) || requiredEntries.length === 0) {
    throw new TypeError("NODE_HOST_ALIAS_REQUIRED_ENTRIES_INVALID");
  }
  const primitives = nodeHostPrimitivesModule(workerRoot);
  const absolute = (path) => resolve(cwd, path);
  const inputs = new Set(Object.keys(metafile?.inputs ?? {}).map(absolute));
  for (const file of nodeHostAliasedFiles(workerRoot)) {
    if (inputs.has(file)) {
      refuse("CLOUD_RUN_BUILD_NODE_HOST_ALIAS_ESCAPED", { input: relative(workerRoot, file) });
    }
  }
  const outputs = Object.values(metafile?.outputs ?? {});
  for (const entry of requiredEntries) {
    const output = outputs.find((candidate) => candidate.entryPoint !== undefined && absolute(candidate.entryPoint) === entry);
    if (output === undefined || !Object.keys(output.inputs ?? {}).some((path) => absolute(path) === primitives)) {
      refuse("CLOUD_RUN_BUILD_NODE_HOST_ALIAS_MISSING", { entry: relative(workerRoot, entry) });
    }
  }
}
