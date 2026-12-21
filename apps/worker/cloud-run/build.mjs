#!/usr/bin/env node

import { mkdir, readFile } from "node:fs/promises";
import { dirname, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import {
  ANALYTICS_REFRESH_WORKER_ENTRY,
  ANALYTICS_REPRICE_JOB_ENTRY,
  analyticsKernelDefines,
  computeAnalyticsKernelIdentity,
  resolveAnalyticsKernelRegistryEntry,
} from "./analytics-kernel-closure.mjs";
import {
  assertAnalyticsCatalogBinding,
  assertAnalyticsCatalogBindingAbsent,
  assertCatalogBindingProductionDefines,
} from "./analytics-catalog-binding.mjs";
import { assertNodeHostAlias, partitionCloudRunBuildOptions } from "./node-host-build.mjs";
import { assertTelemetryByteBoundsBinding } from "./telemetry-byte-bounds-binding.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)));
const ENTRY = resolve(ROOT, "server.mjs");
const OAUTH_GATEWAY_ENTRY = resolve(ROOT, "oauth-gateway.mjs");
const MIGRATIONS_ENTRY = resolve(ROOT, "test-migrations.mjs");
const ACTIVATION_ENTRY = resolve(ROOT, "test-activation.mjs");
const COMMUNITY_GRAPH_BENCHMARK_ENTRY = resolve(ROOT, "postgres-community-graph-benchmark.mjs");
const COMMUNITY_GRAPH_READBACK_DIAGNOSTIC_ENTRY = resolve(ROOT, "postgres-community-graph-readback-diagnostic.mjs");
const ANALYTICS_REFRESH_ENTRY = resolve(ROOT, "analytics-refresh.mjs");
const PRODUCTION_MIGRATIONS_ENTRY = resolve(ROOT, "postgres-production-migrations.mjs");
const MAINTENANCE_JOB_ENTRY = resolve(ROOT, "postgres-maintenance-job.mjs");
const OPS_RUNTIME_PROBE_ENTRY = resolve(ROOT, "ops-runtime-probe-job.mjs");
const OPS_BACKUP_AUDIT_ENTRY = resolve(ROOT, "ops-backup-audit-job.mjs");
// S-OPS B: the catalog store operator command (status, load, pin), run as an
// args-override execution of the analytics refresh Job.
const CATALOG_MANIFEST_OPS_ENTRY = resolve(ROOT, "catalog-manifest-ops.mjs");
// S-OPS C: K-DETECT against the pinned catalog, the scheduled unseen-token
// probe Job (a service entry: it reads the pin, never binds a manifest).
const UNSEEN_TOKEN_PROBE_JOB_ENTRY = resolve(ROOT, "unseen-token-probe-job.mjs");
// S-OPS E1: the read-only catalog shadow a production pin advance presents,
// run as an args-override execution of the analytics refresh Job (an
// analytics entry: it binds the candidate as the refresh would).
const ANALYTICS_CATALOG_SHADOW_ENTRY = resolve(ROOT, "analytics-catalog-shadow.mjs");
const OUTDIR = resolve(ROOT, "dist");
// The vendored d43c8f92 kernels resolve @app-usagemonitor/* to the packages
// vendored beside them through vendor/analytics-d43c8f92/tsconfig.json
// `paths`, found by esbuild's per-directory tsconfig discovery. Passing a
// tsconfig or tsconfigRaw here would override that discovery and silently
// bundle this checkout's packages under the vendored kernels instead.
const VENDOR_ROOT = resolve(ROOT, "../vendor/analytics-d43c8f92");
const VENDORED_PACKAGES = resolve(VENDOR_ROOT, "packages");
const WORKER_ROOT = resolve(ROOT, "..");
const options = {
  entryPoints: {
    server: ENTRY,
    "oauth-gateway": OAUTH_GATEWAY_ENTRY,
    "test-migrations": MIGRATIONS_ENTRY,
    "test-activation": ACTIVATION_ENTRY,
    "postgres-community-graph-benchmark": COMMUNITY_GRAPH_BENCHMARK_ENTRY,
    "postgres-community-graph-readback-diagnostic": COMMUNITY_GRAPH_READBACK_DIAGNOSTIC_ENTRY,
    "analytics-refresh": ANALYTICS_REFRESH_ENTRY,
    "analytics-reprice": ANALYTICS_REPRICE_JOB_ENTRY,
    // K-PAR: the compute Worker the refresh Job spawns (dist/ beside it).
    "analytics-refresh-worker": ANALYTICS_REFRESH_WORKER_ENTRY,
    "production-migrations": PRODUCTION_MIGRATIONS_ENTRY,
    "postgres-maintenance-job": MAINTENANCE_JOB_ENTRY,
    "ops-runtime-probe-job": OPS_RUNTIME_PROBE_ENTRY,
    "ops-backup-audit-job": OPS_BACKUP_AUDIT_ENTRY,
    "catalog-manifest-ops": CATALOG_MANIFEST_OPS_ENTRY,
    "unseen-token-probe-job": UNSEEN_TOKEN_PROBE_JOB_ENTRY,
    "analytics-catalog-shadow": ANALYTICS_CATALOG_SHADOW_ENTRY,
  },
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  outdir: OUTDIR,
  entryNames: "[name]",
  outExtension: { ".js": ".mjs" },
  sourcemap: false,
  external: ["@google-cloud/cloud-sql-connector", "google-auth-library", "jsonc-parser", "pg"],
  logLevel: "silent",
  metafile: true,
  // No plugin list here: partitionCloudRunBuildOptions (node-host-build.mjs)
  // decides it per build. Wave 1A: node:crypto's synchronous SHA-256 and
  // Buffer hex behind both sha256Hex implementations (src/host-primitives.ts
  // and the vendored crypto.ts resolve to node-host-primitives.mjs; the
  // vendored file stays byte-identical) in every bundle; S-BIND: the catalog
  // binding plugin in the analytics bundles only. Both decide the import
  // graph, so every in-repo esbuild of these entries takes the same lists from
  // node-host-build.mjs.
};
// S-BIND: the one literal block above is split into the analytics build (the
// entries in ANALYTICS_KERNEL_ENTRY_NAMES, which evaluate the kernels and so
// bind a catalog) and the service build (every other entry). Both write into
// dist/ with the same names; nothing is split into shared chunks.
const partitioned = partitionCloudRunBuildOptions(options, WORKER_ROOT);
let analytics = partitioned.analytics;
let service = partitioned.service;
// The analytics bundles carry the literal `null` for the test delta admission.
assertCatalogBindingProductionDefines(analytics);
const analyticsEntryFiles = Object.values(analytics.entryPoints);
const serviceEntryFiles = Object.values(service.entryPoints);

// Every entry whose bundle must hash through node-host-primitives.mjs: the
// refresh/reprice Jobs and the compute Worker (stored digests), the server (auth and
// session digests), the catalog operator command (plan hashes compared
// across executions) and the catalog shadow (report and binding hashes a pin
// plan re-derives). assertNodeHostAlias refuses the build otherwise.
const NODE_HOST_REQUIRED_ENTRIES = Object.freeze([ENTRY, ANALYTICS_REFRESH_ENTRY, ANALYTICS_REFRESH_WORKER_ENTRY, ANALYTICS_REPRICE_JOB_ENTRY,
  CATALOG_MANIFEST_OPS_ENTRY, ANALYTICS_CATALOG_SHADOW_ENTRY]);

/**
 * Refuse a bundle in which a vendored kernel file imports a workspace package
 * that did not resolve inside the vendor tree. Code outside the vendor tree
 * keeps this checkout's packages by design. `refreshKernels` (the analytics
 * build) also requires the refresh Job's output to hold the vendored kernels.
 */
function assertVendoredPackageResolution(metafile, { refreshKernels }) {
  const cwd = process.cwd();
  const absolute = (path) => resolve(cwd, path);
  const insideVendor = (path) => absolute(path).startsWith(`${VENDOR_ROOT}${sep}`);
  let vendoredInputs = 0;
  for (const [path, input] of Object.entries(metafile.inputs)) {
    if (!insideVendor(path)) continue;
    vendoredInputs += 1;
    for (const imported of input.imports ?? []) {
      if (typeof imported.original !== "string" || !imported.original.startsWith("@app-usagemonitor/")) continue;
      if (imported.external || !absolute(imported.path).startsWith(`${VENDORED_PACKAGES}${sep}`)) {
        throw Object.assign(new Error("CLOUD_RUN_BUILD_VENDORED_PACKAGE_UNRESOLVED"), {
          code: "CLOUD_RUN_BUILD_VENDORED_PACKAGE_UNRESOLVED",
          input: relative(ROOT, absolute(path)),
          imported: imported.original,
        });
      }
    }
  }
  if (!refreshKernels) return vendoredInputs;
  const refreshOutput = Object.entries(metafile.outputs)
    .find(([, output]) => output.entryPoint !== undefined && absolute(output.entryPoint) === ANALYTICS_REFRESH_ENTRY);
  if (refreshOutput === undefined
      || !Object.keys(refreshOutput[1].inputs).some((path) => insideVendor(path))) {
    throw Object.assign(new Error("CLOUD_RUN_BUILD_ANALYTICS_REFRESH_KERNELS_MISSING"), {
      code: "CLOUD_RUN_BUILD_ANALYTICS_REFRESH_KERNELS_MISSING",
    });
  }
  return vendoredInputs;
}

/**
 * The assertions over the two builds' metafiles. Analytics: the vendored
 * packages and the refresh kernels, the Node host alias on its required
 * entries, the telemetry byte bounds on the refresh Job and its Worker, and
 * the catalog binding on every analytics entry (with the written or in-memory
 * outputs, so no bundle still names the test define). Service: the vendored
 * packages, the Node host alias on its required entries, and no binder,
 * binding request or substitute in any bundle.
 */
function assertBuilds(analyticsResult, serviceResult, analyticsOutputs) {
  assertVendoredPackageResolution(analyticsResult.metafile, { refreshKernels: true });
  assertNodeHostAlias(analyticsResult.metafile, { workerRoot: WORKER_ROOT,
    requiredEntries: NODE_HOST_REQUIRED_ENTRIES.filter((entry) => analyticsEntryFiles.includes(entry)) });
  assertTelemetryByteBoundsBinding(analyticsResult.metafile, { workerRoot: WORKER_ROOT,
    requiredEntries: [ANALYTICS_REFRESH_ENTRY, ANALYTICS_REFRESH_WORKER_ENTRY] });
  assertAnalyticsCatalogBinding(analyticsResult.metafile, { workerRoot: WORKER_ROOT, requiredEntries: analyticsEntryFiles,
    outputs: analyticsOutputs });
  assertVendoredPackageResolution(serviceResult.metafile, { refreshKernels: false });
  assertNodeHostAlias(serviceResult.metafile, { workerRoot: WORKER_ROOT,
    requiredEntries: NODE_HOST_REQUIRED_ENTRIES.filter((entry) => serviceEntryFiles.includes(entry)) });
  assertAnalyticsCatalogBindingAbsent(serviceResult.metafile, { workerRoot: WORKER_ROOT });
}

// K-STAMP: the kernel identity (vendored manifest and compute closure) every
// bundle carries; src/analytics-v2/kernel.ts reads it, the Job refuses a
// bundle whose identity has no kernel-registry.json entry.
const kernelIdentity = await computeAnalyticsKernelIdentity({ build, options: analytics, vendorRoot: VENDOR_ROOT });
const kernelDefines = analyticsKernelDefines(kernelIdentity);
// Both builds carry the kernel identity defines (as the one build did).
analytics = { ...analytics, define: { ...analytics.define, ...kernelDefines } };
service = { ...service, define: { ...(service.define ?? {}), ...kernelDefines } };
assertCatalogBindingProductionDefines(analytics);
const kernel = { computeClosureSha256: kernelIdentity.computeClosureSha256,
  vendorManifestSha256: kernelIdentity.vendorManifestSha256, closureInputs: kernelIdentity.inputs,
  // K-PERCARD: the compute class (the closure without the vendored price registry).
  computeSha256: kernelIdentity.computeSha256 };
const kernelClosureOnly = process.argv.includes("--kernel-closure");
// Refuse to build (or check) a bundle no kernel-registry.json entry names
// (CLOUD_RUN_BUILD_KERNEL_UNREGISTERED), before anything is bundled: the image
// build runs this, so an unregistered compute closure fails the image rather
// than deploying a Job that refuses every run. The entry's id is reported with
// the digests. --kernel-closure skips it: that is how a new entry's digests
// are found.
if (!kernelClosureOnly) {
  kernel.kernelId = (await resolveAnalyticsKernelRegistryEntry({ build, options: analytics, identity: kernelIdentity })).kernelId;
}
if (kernelClosureOnly) {
  // Every input of the compute class, by the name it is hashed under (K-STAMP).
  console.log(JSON.stringify({ status: "ok", mode: "kernel-closure", kernel, names: kernelIdentity.names }));
} else if (process.argv.includes("--check")) {
  const [analyticsResult, serviceResult] = await Promise.all([build({ ...analytics, write: false }),
    build({ ...service, write: false })]);
  assertBuilds(analyticsResult, serviceResult, analyticsResult.outputFiles);
  console.log(JSON.stringify({
    status: "ok",
    mode: "check",
    entries: ["server.mjs", "oauth-gateway.mjs", "test-migrations.mjs", "test-activation.mjs", "postgres-community-graph-benchmark.mjs", "postgres-community-graph-readback-diagnostic.mjs", "analytics-refresh.mjs", "analytics-refresh-worker.mjs", "analytics-reprice.mjs", "postgres-production-migrations.mjs", "postgres-maintenance-job.mjs", "ops-runtime-probe-job.mjs", "ops-backup-audit-job.mjs", "catalog-manifest-ops.mjs", "unseen-token-probe-job.mjs", "analytics-catalog-shadow.mjs"],
    kernel,
  }));
} else {
  await mkdir(OUTDIR, { recursive: true });
  const analyticsResult = await build(analytics);
  const serviceResult = await build(service);
  // The written analytics bundles, read back for the test-define scan.
  const written = await Promise.all(Object.keys(analyticsResult.metafile.outputs)
    .map(async (path) => ({ contents: await readFile(resolve(process.cwd(), path)) })));
  assertBuilds(analyticsResult, serviceResult, written);
  console.log(JSON.stringify({
    status: "ok",
    mode: "build",
    outputs: ["dist/server.mjs", "dist/oauth-gateway.mjs", "dist/test-migrations.mjs", "dist/test-activation.mjs", "dist/postgres-community-graph-benchmark.mjs", "dist/postgres-community-graph-readback-diagnostic.mjs", "dist/analytics-refresh.mjs", "dist/analytics-refresh-worker.mjs", "dist/analytics-reprice.mjs", "dist/production-migrations.mjs", "dist/postgres-maintenance-job.mjs", "dist/ops-runtime-probe-job.mjs", "dist/ops-backup-audit-job.mjs", "dist/catalog-manifest-ops.mjs", "dist/unseen-token-probe-job.mjs", "dist/analytics-catalog-shadow.mjs"],
    kernel,
  }));
}
