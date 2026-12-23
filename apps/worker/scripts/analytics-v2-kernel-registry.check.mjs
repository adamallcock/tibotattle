/**
 * K-STAMP: src/analytics-v2/kernel-registry.json is append-only and names the
 * code the build bundles.
 *
 * - Every entry is pinned here by the sha256 of its canonical JSON
 *   (REGISTRY_PINS): editing or removing an entry fails; appending one needs
 *   its pin added in the same change, which a reviewer sees.
 * - The newest entry names the current build: `node cloud-run/build.mjs
 *   --kernel-closure` reports the bundle's kernel identity (the compute-closure
 *   digest and the vendored manifest digest it stamps through esbuild
 *   defines), and some entry must name it, or the Job would refuse every run
 *   with ANALYTICS_V2_KERNEL_UNREGISTERED. A change to any module of the
 *   compute closure (comments included) therefore needs a new entry before it
 *   merges; the failure lists every closure input.
 * - The build itself refuses an identity no entry names
 *   (CLOUD_RUN_BUILD_KERNEL_UNREGISTERED, through the Job's own resolver), so
 *   the image build fails instead of deploying a Job that refuses every run;
 *   `--check` and the default build report the entry's id.
 * - The closure holds every module that decides a stored value (the compute
 *   core, the community fold, the readers and their codecs) and none of the
 *   I/O plumbing, and a change to the community fold or the occurrence
 *   reader is a closure no entry names.
 * - Each entry's production commit and price registry agree with the
 *   vendored kernels it names (MANIFEST.json, price-registry.js).
 * - The run-stamps migration seeds no kernel row: a kernel is registered
 *   by the run that first stamps with it, and the rows written before the
 *   migration keep no kernel (unattributed, never inferred).
 */

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join, resolve, sep } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import {
  ANALYTICS_KERNEL_CLOSURE_PLUMBING,
  ANALYTICS_KERNEL_CLOSURE_ROOTS,
  ANALYTICS_KERNEL_FACADE_COMMIT_MASK,
  analyticsKernelFacadeComputeText,
  computeAnalyticsKernelIdentity,
  resolveAnalyticsKernelRegistryEntry,
} from "../cloud-run/analytics-kernel-closure.mjs";
import { CATALOG_BINDING_POLICY } from "../cloud-run/analytics-catalog-binding.mjs";

const execFileAsync = promisify(execFile);
import { analyticsKernelBuildPlugins, cloudRunBuildPlugins } from "../cloud-run/node-host-build.mjs";

const WORKER_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const REGISTRY_PATH = join(WORKER_ROOT, "src", "analytics-v2", "kernel-registry.json");
const VENDOR_ROOT = join(WORKER_ROOT, "vendor", "analytics-d43c8f92");
/** sha256 of each entry's canonical JSON, in id order. Append only. */
const REGISTRY_PINS = Object.freeze([
  "3de37fc69519e9db59e6d8c81a6920547e4292b6e0f493c8f4df6f68c4f21a8a",
  // Kernel 2: K-VENDOR2's export patch of buildPricingEvent and the entry
  // facade's pricing re-exports, met with K-CORE-A at the PROD-PREP merge.
  "f45bc8e89f659bcecfab40c37b81ae130de36ceff7831f0cc0b057328421daef",
  // Kernel 3: K-PERCARD's prepared-day price observer (price-attribution.ts in
  // compute-owner.ts, the ownerDayPrices output) and the transition proof
  // (price-transition.ts, a closure root). Daily, fit and model values are
  // unchanged; the price rows are new stored values. (Re-derived on the
  // K-PERCARD branch before any merge or durable stamped run, when its review
  // fixes changed price-transition.ts.)
  "c18c6dd6017885fcfaddf7df87ce6c80162737039f00dd208c4e83f4fed66f6f",
  // Kernel 4: the fast-path final line's merged closure. K-PERCARD's price
  // inputs (kernel 3) met E-OWNERSET's owner-set reader (owner-sets.ts, a
  // closure root) and its orchestration method analytics-v2-method-v2 at the
  // 733e143c merge.
  "5140704aab3e55affbbb63da08a043615f119936c093cae25afc4b7d6e9c53c6",
  // Kernel 5: settled Wave25 REFRESH, PRICER, W1A and KPAR compute closure.
  "3e81ee257f82806f03ed6aa4bb545d8d416b22d4e144a1042e6a9acda22b8248",
  // Kernel 6: composed Wave26 reader/model sources and local diagnostic plumbing.
  "fb1f6c882c5b60c208405b754cd0f69eb734aeeae79e1100ad5cbbe3b703d2d5",
  // Kernel 7: admitted Wave27 internal-native replay and exact Node byte composition.
  "974d2df796bb3c4c1c232f3c6068cfbbf1097cfac41429bf7660a4c521fa12d9",
  // Kernel 8: bounded one-hour analytics reads and closed operational timeout failures.
  "174ae7da2b2870ab3d8ae73fda5b5345699f077059a2a67bda2f409a18a1a509",
  // Kernel 9: v1 candidate selection, terminal expansion timeouts and closed failure diagnostics.
  "ac773e95cf827e171023e6545ec6cb70c35a6fd4f248aa61bde63ef90f2dca37",
  // Kernel 10: set-based v1.1 candidate completeness and pair eligibility.
  "bfc68ed47745b2aa4dac9c47640a31fa522f8dd5dff28a14233243ccba951077",
  // Kernel 11: reviewed client catalog/pricing and additive classification overlays.
  "610be70b21a3c5c6fe52ba0a90907954e48d109507a3d4bd5d72c6e9899cc8ea",
  // Kernel 12: retained publication reader compatibility; pricing identity unchanged.
  "a5e06ca4657eda0b6ee412fdfd0c40dec0664c3834b86780cff4e00216525c1e",
  // Kernel 13: bounded saved-cohort repricing and genuine four-plan Pro 10x projection.
  "1efa523ef3859e11d04f4b9e59651b384bb03b5724d2d93bb3a20472082e7e5b",
  // Kernel 14: activation-only classification proof working sets share the
  // overlay reader's module; overlay reads and pricing identity unchanged.
  "2caee1ed3c56982a8cc6b945ca33ec727cc130ce9e4f7ad230582202d9594967",
  // Kernel 15: the activation proof leaves the overlay reader's module, so
  // later proof changes stay outside the closure; overlay reads and pricing
  // identity unchanged.
  "c661f21794fd5321f94bfcd5fdaa75a4e2184bd9cd6c0725213d244171773da0",
  // Kernel 16: Pro 20x-equivalent B' allowance projection (preview v0.5,
  // breakdowns v1.5) beside the retained Pro 10x v0.4 contract; pricing
  // identity unchanged.
  "871135e33844da3f2142da76da1429d0cd02a1b0544c1eba264680ce47a8447f",
  // Kernel 17: main/production source integration, including the quota facade
  // export and reviewed historical admin catalog compatibility. Vendor, prices
  // and B' allowance projection remain unchanged; this source is not deployed.
  "5b24da66e2c07be8f53f4af303eadde84ba5209c3d78bbbdf03c9932cddbff4f",
  // Kernel 18: classify shared proof reads in the existing correction-source
  // statement family. Query results, vendor and prices remain unchanged.
  "5f808f13dccf3aa6eb919bb56d7ca9b57b1ea2e474fc1bb5847102a73c78a5fd",
  // Kernel 19: era-isolated model composition on the production hotfix line.
  // Existing single-era math is unchanged; each owner votes once per model.
  "e27e4b4f0f3d6f24a9ce2e85bc3bb90424465ec06c555830b0236d46fe935bfb",
  // Kernel 20: one entry for three closure changes on the live origin's
  // kernel 19, so one reprice. Kernel 19's era-isolated model composition and
  // its vendored manifest are kept as they are. The community model speed
  // port (performance-histogram-v2, dictionary adapters, community
  // performance shape) reaches the closure through the telemetry-contract
  // barrel, with the performance reader and fold as closure roots. The v1.2
  // future-day bound (decision 2026-10-12) makes the refresh plan through its
  // own UTC day and defers later queued days as blocked. errors.ts gains
  // COMMUNITY_MODEL_PERFORMANCE_UNPUBLISHED, ADMIN_PERFORMANCE_INTAKE_UNAVAILABLE
  // and TELEMETRY_DAY_NOT_YET_ADMISSIBLE. Vendor, prices and the pricer are
  // unchanged from kernel 19; this source is not deployed.
  "981fbd1a86e62732b725a922f8c31cffec2f5f184d2721d6fb4001b2b0eeb97e",
  // Kernel 21: reviewed Terra catalog/prices and exact retained admin catalogs,
  // plus current scientific-plan recognition with unknown allowance. The live
  // performance/era implementation and all predecessor identities are retained.
  "00de5d3dd296f79a2d7bb90361f126621d4155593787045baec137454775705e",
  // Kernel 22: restore classification proof-read attribution in the existing
  // correction-source family. Live performance/era behavior, vendor and prices
  // are unchanged; this is the server branch successor to its kernel 21.
  "93113d9c87614c9e01b29dbe0a01e8480031175dddc31648bf07f20302b4d1f8",
  // Kernel 23: exact daily-state key matching and the primitive-zero decimal
  // shortcut preserve historical acceptance, arithmetic and refusal behavior.
  "340b9dab35a63d6c7baaf25b3f5ecde8d5ef683bedf3db2c30c423146a3b6273",
  // Kernel 24: preserve genuine saved-version pricing inputs before ordinary
  // refresh replacement. Vendor, price catalog and calculation are unchanged.
  "eaef4fff91fbe3a790e7ac336a0b3bdb413510d39497701005542dd2c3b0efbf",
  // Kernel 25: bounded current-owner-day correction with new-version provenance;
  // prior registry entries, vendor and price catalog remain unchanged.
  "01e8207c8f36afc40b20fe1368531afb99a04adceb029debff53a70d469e8e85",
  // Kernel 26: the live job line adopts reviewed GPT-6.2 prices and exact time boundaries.
  "6e66db8933cabf629a29017555688f90f224b3f867219630c1a44c0c37e3a332",
  // Kernel 27: the desktop review line has its own compute closure and vendor manifest.
  "fbeceaad8a635073bae47f7910a03242f7f0a3bc9a1b6b35073a6638e3e5fd9b",
  // Kernel 28: the live line aligns compiled Worker prices with the existing v0.11 vendor cards.
  "fde674719fa2eeb7dae540ebc44841ea2d3eb818a709ceef0da40961b7f3b04b",
  // Kernel 29: additive GPT-6.3 Astra pricing, model identities, and retained roster.
  "9e731cb3f9021656eeb9c400d6674643582fd216b5c975144096414e036da75c",
  // Kernel 30: the desktop review line has its own closure.
  "2fc492b6055e0f8a9a56498228c0f320e8510beaaf851a16aac4f15e866d1f3a",
  // Kernel 31: live Astra input provenance with a corrected vendored parity fixture.
  "78d8ad2a477c184bc4d72bc629f1eae276e1816d258650e805b4cb40c5067da5",
  // Kernel 32 is the existing desktop closure.
  "90931939be63b6f4f81ea33ed20e118e7b2d3075862c3770724b69222d421474",
  // Kernel 33 includes the three additional Codex wire plan IDs.
  "c55ebaabcdf2659f0c49d4547388d8c28f04fcf2c3369c64cbc8b2e826c8d27c",
  // Kernel 34: reviewed model recovery and Persistent proofs on the production source line.
  "5c892f3b856af9d338b5df677594cfc4544b674d6cb64edd5424e719074c736a",
  // Kernel 35: reviewed model recovery and Persistent proofs on the desktop source line.
  "ca389574220fcbc7a1aaf009d62070b15fd49605d0e73f46bd21a498613682da",
  // Kernel 36: signed catalog binding and dated price transitions.
  "27e38db2b6d8c116c3646091e1ebbf9a1cd5900dea7fb0779a9f51ae01d4ea00",
  // Kernel 37: signed catalog binding on the hosted performance source line.
  "27ad615a31692ba2d0ab7bc1aacf2588abca77c42c5b16c6095c053c3fc275e1",
  // Kernel 38: signed catalog selection and replay with the Rust refresh and occurrence joins.
  "50ce6df78bb9122fa5f719bc9d17d5ddccaed4f1840e907db68822e1df0f6b53",
  // Kernel 39: retain verified pricing inputs on deferred replay days on the hosted line.
  "70c4ffe82305c918ac4032619559c084dfd314267477c33888e16f19b6dec5fc",
]);
const ENTRY_KEYS = ["computeClosureSha256", "kernelId", "methodVersion", "priceRegistrySha256", "priceRegistryVersion",
  "productionCommit", "vendorManifestSha256"];
/** cloud-run/build.mjs's analytics-build options, as far as they decide the refresh bundles' import graph. */
const BUILD_OPTIONS = Object.freeze({ plugins: analyticsKernelBuildPlugins(WORKER_ROOT), bundle: true, platform: "node", format: "esm", target: "node22",
  external: ["@google-cloud/cloud-sql-connector", "google-auth-library", "jsonc-parser", "pg"], logLevel: "silent" });

const canonical = (entry) => JSON.stringify(Object.fromEntries(ENTRY_KEYS.map((key) => [key, entry[key]])));
const sha256 = (value) => createHash("sha256").update(value).digest("hex");

async function registry() {
  return JSON.parse(await readFile(REGISTRY_PATH, "utf8"));
}

async function buildReport(flag) {
  const { stdout } = await execFileAsync(process.execPath, [join(WORKER_ROOT, "cloud-run", "build.mjs"), flag],
    { cwd: join(WORKER_ROOT, "cloud-run"), maxBuffer: 4 * 1024 * 1024 });
  return JSON.parse(stdout.trim().split("\n").at(-1));
}

const esbuild = () => createRequire(join(WORKER_ROOT, "cloud-run", "package.json"))("esbuild");

/** The closure identity under the build's own esbuild, with `read` substituted (a mutation). */
async function identityWith(read) {
  return computeAnalyticsKernelIdentity({ build: esbuild().build, options: BUILD_OPTIONS, vendorRoot: VENDOR_ROOT,
    cwd: join(WORKER_ROOT, "cloud-run"), ...(read === undefined ? {} : { read }) });
}

/** The registry entry the build resolves for `identity` (the build's own check). */
function entryFor(identity) {
  return resolveAnalyticsKernelRegistryEntry({ build: esbuild().build, options: BUILD_OPTIONS, identity,
    cwd: join(WORKER_ROOT, "cloud-run") });
}

/** The orchestration method the code declares (src/analytics-v2/kernel.ts ANALYTICS_V2_METHOD_VERSION). */
const METHOD_VERSION = (await readFile(join(WORKER_ROOT, "src", "analytics-v2", "kernel.ts"), "utf8"))
  .match(/export const ANALYTICS_V2_METHOD_VERSION = "(analytics-v2-method-v[1-9][0-9]{0,5})" as const;/u)?.[1];
assert.ok(METHOD_VERSION !== undefined, "kernel.ts declares ANALYTICS_V2_METHOD_VERSION");

const named = (entries, identity) => entries.filter((entry) => entry.computeClosureSha256 === identity.computeClosureSha256
  && entry.vendorManifestSha256 === identity.vendorManifestSha256 && entry.methodVersion === METHOD_VERSION);

test("the registry is closed, numbered 1..n and pinned entry by entry (append-only)", async () => {
  const value = await registry();
  assert.deepEqual(Object.keys(value).sort(), ["kernels", "rule", "schemaVersion"]);
  assert.equal(value.schemaVersion, "analytics-v2-kernel-registry-v1");
  assert.ok(Array.isArray(value.kernels) && value.kernels.length >= 1);
  assert.equal(value.kernels.length, REGISTRY_PINS.length,
    "every entry is pinned: append the new entry's pin with the entry");
  const identities = new Set();
  for (const [index, entry] of value.kernels.entries()) {
    assert.deepEqual(Object.keys(entry).sort(), ENTRY_KEYS);
    assert.equal(entry.kernelId, index + 1);
    assert.ok(entry.kernelId <= 32_767, "kernel_id is a PostgreSQL smallint");
    assert.match(entry.productionCommit, /^[0-9a-f]{40}$/u);
    for (const key of ["vendorManifestSha256", "computeClosureSha256", "priceRegistrySha256"]) {
      assert.match(entry[key], /^[0-9a-f]{64}$/u, key);
    }
    assert.match(entry.priceRegistryVersion, /^[A-Za-z0-9._:-]{1,64}$/u);
    assert.match(entry.methodVersion, /^analytics-v2-method-v[1-9][0-9]{0,5}$/u);
    assert.equal(sha256(canonical(entry)), REGISTRY_PINS[index], `entry ${entry.kernelId} was edited`);
    const identity = `${entry.vendorManifestSha256}:${entry.computeClosureSha256}:${entry.methodVersion}`;
    assert.equal(identities.has(identity), false, "two entries name the same code");
    identities.add(identity);
  }
});

test("an entry names the code this checkout builds, and its vendored kernels", async () => {
  const value = await registry();
  const report = await buildReport("--kernel-closure");
  assert.equal(report.status, "ok");
  assert.match(report.kernel.computeClosureSha256, /^[0-9a-f]{64}$/u);
  assert.ok(report.kernel.closureInputs > 50, "the closure holds the vendored kernels");
  const current = named(value.kernels, report.kernel);
  if (current.length !== 1) {
    assert.fail(`no kernel-registry.json entry names this build's compute closure ${report.kernel.computeClosureSha256}`
      + ` (${report.names.length} inputs): append one with its pin. The closure:\n${report.names.join("\n")}`);
  }
  assert.equal(current[0].kernelId, value.kernels.length, "the build is the newest kernel");
  // The build resolves the same entry through the Job's resolver and reports it.
  const checked = await buildReport("--check");
  assert.deepEqual(checked.kernel, { ...report.kernel, kernelId: current[0].kernelId });
  const manifestBytes = await readFile(join(VENDOR_ROOT, "MANIFEST.json"));
  assert.equal(sha256(manifestBytes), report.kernel.vendorManifestSha256);
  const manifest = JSON.parse(manifestBytes.toString("utf8"));
  const prices = await import(pathToFileURL(join(VENDOR_ROOT, "packages", "accounting", "src", "price-registry.js")).href);
  assert.equal(current[0].productionCommit, manifest.sourceCommit);
  assert.equal(current[0].priceRegistrySha256, prices.APP_PRICE_REGISTRY_SHA256);
  assert.equal(current[0].priceRegistryVersion, prices.APP_PRICE_REGISTRY_VERSION);
});

test("the closure holds every module that decides a stored value and no I/O plumbing", async () => {
  const report = await buildReport("--kernel-closure");
  const identity = await identityWith();
  // The check computes the build's own identity (same graph, same names).
  assert.equal(identity.computeClosureSha256, report.kernel.computeClosureSha256);
  assert.deepEqual([...identity.names], report.names);
  const names = new Set(report.names);
  for (const decides of [
    "apps/worker/src/analytics-v2/compute.ts", "apps/worker/src/analytics-v2/compute-owner.ts",
    "apps/worker/src/analytics-v2/compute-community.ts", "apps/worker/src/analytics-v2/native-path.ts",
    "apps/worker/src/analytics-v2/model-era-composition.ts",
    "apps/worker/src/analytics-v2/occurrence-source.ts", "apps/worker/src/analytics-v2/owners.ts",
    "apps/worker/src/analytics-v2/devices.ts", "apps/worker/src/analytics-v2/queued-days.ts",
    "apps/worker/src/analytics-v2/owner-sets.ts",
    "apps/worker/src/analytics-v2/reprice.ts", "apps/worker/src/analytics-v2/reprice-read.ts",
    "apps/worker/src/analytics-v2/reprice-store.ts", "apps/worker/src/analytics-v2/store-owner-sets.ts",
    "apps/worker/src/telemetry-usage-reconciliation.ts", "apps/worker/src/typed-telemetry-codec.ts",
    "apps/worker/src/telemetry-v12-typed-codec.ts", "apps/worker/cloud-run/analytics-refresh-read.mjs",
    "apps/worker/cloud-run/analytics-refresh-worker.mjs", "packages/telemetry-contract/index.js",
    // K-PERCARD: the price attribution decides analytics_v2_owner_day_price, the transition proof the stale sets.
    "apps/worker/src/analytics-v2/price-attribution.ts", "apps/worker/src/analytics-v2/price-transition.ts",
    // SPD-P3: the performance reader and fold decide analytics_v2_published_performance;
    // contract.ts names the optional run field they fill.
    "apps/worker/src/analytics-v2/performance-source.ts", "apps/worker/src/analytics-v2/compute-performance.ts",
    "apps/worker/src/analytics-v2/contract.ts",
    // S-PRICE: the price identity decides the registry a reprice targets and records (reached from reprice-read.ts).
    "apps/worker/src/analytics-v2/price-identity.ts",
    // S-DELTA: the catalog core decides the identity catalog every write records (reached from price-identity.ts).
    "apps/worker/src/analytics-v2/catalog-core.ts",
  ]) {
    assert.ok(names.has(decides), `${decides} decides stored values and is in the closure`);
  }
  // The performance publication's store-side contract is plumbing: contract.ts
  // and the fold import it type-only (erased), so naming a table, a store code
  // or the store's digest there mints no compute class. A runtime import from
  // a closure module would put it here and fail.
  assert.equal(names.has("apps/worker/src/analytics-v2/performance-publication-contract.ts"), false,
    "performance-publication-contract.ts is no closure input");
  assert.ok(report.names.some((name) => name.startsWith("apps/worker/vendor/analytics-d43c8f92/")));
  for (const plumbing of ANALYTICS_KERNEL_CLOSURE_PLUMBING) {
    assert.equal(names.has(plumbing), false, `${plumbing} is I/O plumbing`);
  }
  // Names never carry where an install put a module.
  assert.equal(report.names.some((name) => name.includes("node_modules")), false);
});

test("saved-cohort repricing and price-identity decisions change the compute class without changing the pricing class", async () => {
  const identity = await identityWith();
  // S-PRICE D-S10: price-identity.ts is outside the pricer pass, so it alone keeps the pricing class; so does
  // S-DELTA's catalog-core.ts, which the pricer pass never reaches (the identity catalog, not a price, §6.4).
  for (const module of ["reprice.ts", "reprice-read.ts", "reprice-store.ts", "store-owner-sets.ts", "price-identity.ts",
    "catalog-core.ts"]) {
    const target = join(WORKER_ROOT, "src", "analytics-v2", module);
    assert.ok(identity.names.includes(`apps/worker/src/analytics-v2/${module}`), `${module} decides stored values`);
    const mutated = await identityWith(async (path, ...rest) => {
      const bytes = await readFile(path, ...rest);
      return path === target ? Buffer.concat([Buffer.from(bytes), Buffer.from("\n// reprice decision mutation\n")]) : bytes;
    });
    assert.notEqual(mutated.computeClosureSha256, identity.computeClosureSha256, module);
    assert.notEqual(mutated.computeSha256, identity.computeSha256, module);
    assert.equal(mutated.pricerSha256, identity.pricerSha256, `${module} is outside the pure pricing class`);
    assert.equal(mutated.pricingMethodVersion, identity.pricingMethodVersion);
    await assert.rejects(entryFor(mutated), { code: "CLOUD_RUN_BUILD_KERNEL_UNREGISTERED" });
  }
});

test("the allowance projection decides the stored preview: compute class changes, pricing class does not", async () => {
  const identity = await identityWith();
  // B' (preview v0.5, breakdowns v1.5) and the retained v0.4/v1.4 contract
  // live in these modules; each is a compute-closure input of the refresh Job.
  for (const module of ["src/admin-community-allowance.ts", "src/community-allowance.ts",
    "src/public-allowance-breakdowns.ts", "src/analytics-v2/allowance-projection.ts",
    "src/analytics-v2/public-allowance-breakdowns-v15.ts", "src/analytics-v2/model-era-composition.ts"]) {
    const target = join(WORKER_ROOT, ...module.split("/"));
    assert.ok(identity.names.includes(`apps/worker/${module}`), `${module} decides the stored preview`);
    const mutated = await identityWith(async (path, ...rest) => {
      const bytes = await readFile(path, ...rest);
      return path === target ? Buffer.concat([Buffer.from(bytes), Buffer.from("\n// allowance projection mutation\n")]) : bytes;
    });
    assert.notEqual(mutated.computeClosureSha256, identity.computeClosureSha256, module);
    assert.notEqual(mutated.computeSha256, identity.computeSha256, module);
    assert.equal(mutated.pricerSha256, identity.pricerSha256, `${module} is outside the pure pricing class`);
    assert.equal(mutated.pricingMethodVersion, identity.pricingMethodVersion);
    await assert.rejects(entryFor(mutated), { code: "CLOUD_RUN_BUILD_KERNEL_UNREGISTERED" });
  }
  // The route's current-presentation metadata is origin-only, never a closure input.
  assert.equal(identity.names.includes("apps/worker/src/analytics-v2/public-model-metadata-current.ts"), false);
});

test("a change to the community fold, the occurrence reader or the owner-set reader is a closure no entry names, and the build refuses it", async () => {
  const value = await registry();
  for (const module of ["compute-community.ts", "occurrence-source.ts", "owners.ts", "owner-sets.ts",
    // SPD-P3: the performance fold and its reader.
    "compute-performance.ts", "performance-source.ts"]) {
    const target = join(WORKER_ROOT, "src", "analytics-v2", module);
    const mutated = await identityWith(async (path, ...rest) => {
      const bytes = await readFile(path, ...rest);
      // One comment line appended: no behaviour changes, the class does.
      return path === target ? Buffer.concat([Buffer.from(bytes), Buffer.from("\n// mutation\n")]) : bytes;
    });
    assert.equal(named(value.kernels, mutated).length, 0, `${module} changed without a registry entry`);
    // The build's own check refuses it, naming the digests (an image build fails here).
    await assert.rejects(entryFor(mutated), { code: "CLOUD_RUN_BUILD_KERNEL_UNREGISTERED",
      computeClosureSha256: mutated.computeClosureSha256, vendorManifestSha256: mutated.vendorManifestSha256 });
  }
  // The unmutated identity resolves to the newest entry; a changed vendored
  // manifest alone is refused too.
  const identity = await identityWith();
  assert.equal((await entryFor(identity)).kernelId, value.kernels.length);
  await assert.rejects(entryFor({ ...identity, vendorManifestSha256: "0".repeat(64) }),
    { code: "CLOUD_RUN_BUILD_KERNEL_UNREGISTERED" });
  // A stale workspace package copy is refused rather than hashed.
  const copy = `${sep}node_modules${sep}@app-usagemonitor${sep}telemetry-contract${sep}index.js`;
  await assert.rejects(identityWith(async (path, ...rest) => {
    const bytes = await readFile(path, ...rest);
    return path.endsWith(copy) ? Buffer.concat([Buffer.from(bytes), Buffer.from("\n")]) : bytes;
  }), { code: "ANALYTICS_KERNEL_CLOSURE_WORKSPACE_COPY_STALE" });
});

test("the catalog binder is a closure root and its policy is hashed; an identity without the binding is refused", async () => {
  const identity = await identityWith();
  const binder = "apps/worker/src/analytics-v2/catalog-binding.ts";
  assert.ok(ANALYTICS_KERNEL_CLOSURE_ROOTS.includes(binder), "the binder is an explicit closure root");
  for (const name of [binder, "apps/worker/src/analytics-v2/catalog-bound-price-registry.ts",
    "apps/worker/src/analytics-v2/catalog-bound-model-catalog.ts", "apps/worker/src/analytics-v2/catalog-compiled-reference.js",
    "apps/worker/cloud-run/analytics-catalog-binding.mjs"]) {
    assert.ok(identity.names.includes(name), `${name} is a closure input`);
  }
  // The line copy of the price registry has no importer left (the substitute serves it); its bytes are
  // still required equal to the vendored copy by the plugin.
  assert.equal(identity.names.includes("packages/accounting/src/price-registry.js"), false);
  // A comment in the policy is a new compute class, and (the pricer reaches a substitute) a new pricing class.
  const mutated = await identityWith(async (path, ...rest) => {
    const bytes = await readFile(path, ...rest);
    return path === CATALOG_BINDING_POLICY ? Buffer.concat([Buffer.from(bytes), Buffer.from("\n// policy mutation\n")]) : bytes;
  });
  assert.notEqual(mutated.computeClosureSha256, identity.computeClosureSha256);
  assert.notEqual(mutated.computeSha256, identity.computeSha256);
  assert.notEqual(mutated.pricerSha256, identity.pricerSha256);
  await assert.rejects(entryFor(mutated), { code: "CLOUD_RUN_BUILD_KERNEL_UNREGISTERED" });
  // The identity of a bundle built without the catalog binding plugin is refused, not computed.
  await assert.rejects(computeAnalyticsKernelIdentity({ build: esbuild().build,
    options: { ...BUILD_OPTIONS, plugins: cloudRunBuildPlugins(WORKER_ROOT) }, vendorRoot: VENDOR_ROOT,
    cwd: join(WORKER_ROOT, "cloud-run") }), { code: "CATALOG_BINDING_EDGE_UNREVIEWED" });
});

test("catalog-manifest.ts edits change no kernel identity: the manifest contract stays outside the closure", async () => {
  const identity = await identityWith();
  const manifest = join(WORKER_ROOT, "src", "catalog-manifest.ts");
  assert.equal(identity.names.includes("apps/worker/src/catalog-manifest.ts"), false);
  let read = 0;
  const mutated = await identityWith(async (path, ...rest) => {
    const bytes = await readFile(path, ...rest);
    if (path !== manifest) return bytes;
    read += 1;
    return Buffer.concat([Buffer.from(bytes), Buffer.from("\n// manifest contract mutation\n")]);
  });
  assert.equal(read, 0, "the identity never reads the manifest contract");
  assert.equal(mutated.computeClosureSha256, identity.computeClosureSha256);
  assert.equal(mutated.computeSha256, identity.computeSha256);
  assert.equal(mutated.pricerSha256, identity.pricerSha256);
});

test("the shared runtime catalog admission contract is part of the compute closure", async () => {
  const identity = await identityWith();
  const shared = join(WORKER_ROOT, "..", "..", "packages", "telemetry-contract", "src", "catalog-manifest.js");
  assert.ok(identity.names.includes("packages/telemetry-contract/src/catalog-manifest.js"));
  const mutated = await identityWith(async (path, ...rest) => {
    const bytes = await readFile(path, ...rest);
    return path === shared || path.endsWith("/@app-usagemonitor/telemetry-contract/src/catalog-manifest.js")
      ? Buffer.concat([Buffer.from(bytes), Buffer.from("\n// admission mutation\n")]) : bytes;
  });
  assert.notEqual(mutated.computeClosureSha256, identity.computeClosureSha256);
  await assert.rejects(entryFor(mutated), { code: "CLOUD_RUN_BUILD_KERNEL_UNREGISTERED" });
});

const MANIFEST_FILE = join(VENDOR_ROOT, "MANIFEST.json");
const FACADE_FILE = join(VENDOR_ROOT, "entry.ts");
const PRICE_REGISTRY_FILE = join(VENDOR_ROOT, "packages", "accounting", "src", "price-registry.js");
/** A synthetic next production commit (40 hex digits), for re-vendor-shaped fixtures. */
const NEXT_COMMIT = createHash("sha1").update("analytics-v2-kernel-registry-check:next-commit").digest("hex");

/**
 * The identity of a re-vendor-shaped fixture, as scripts/vendor-analytics-kernels.mjs
 * would leave the vendored directory for `commit`: MANIFEST.json names it,
 * the reviewed facade's provenance text names it (the workflow refuses a
 * facade that names another), and `files` rewrites other vendored files'
 * text (path to function). `facade` edits the facade after that.
 */
async function revendoredIdentity({ commit, facade = (text) => text, files = {} }) {
  const current = JSON.parse(await readFile(MANIFEST_FILE, "utf8")).sourceCommit;
  return identityWith(async (path, ...rest) => {
    const bytes = await readFile(path, ...rest);
    const text = () => Buffer.from(bytes).toString("utf8");
    if (path === MANIFEST_FILE) {
      return Buffer.from(`${JSON.stringify({ ...JSON.parse(text()), sourceCommit: commit }, null, 2)}\n`, "utf8");
    }
    if (path === FACADE_FILE) {
      assert.ok(text().includes(current.slice(0, 8)), "the facade names its vendored commit");
      return Buffer.from(facade(text().replaceAll(current, commit).replaceAll(current.slice(0, 8), commit.slice(0, 8))), "utf8");
    }
    return Object.hasOwn(files, path) ? Buffer.from(files[path](text()), "utf8") : bytes;
  });
}

test("the compute class is the closure without the vendored price registry and the facade's provenance commit (K-PERCARD)", async () => {
  const identity = await identityWith();
  const report = await buildReport("--kernel-closure");
  assert.match(identity.computeSha256, /^[0-9a-f]{64}$/u);
  assert.notEqual(identity.computeSha256, identity.computeClosureSha256);
  // The build stamps the same class it reports.
  assert.equal(report.kernel.computeSha256, identity.computeSha256);
  const prices = await import(pathToFileURL(PRICE_REGISTRY_FILE).href);
  const current = JSON.parse(await readFile(MANIFEST_FILE, "utf8")).sourceCommit;
  // A price change arrives only by re-vendoring a new production commit: a
  // new manifest, a facade whose provenance names the new commit, and here
  // only the price registry's content changed (its cards and digest). It is
  // a new kernel (closure and manifest move) with the same compute class, so
  // its transition can be compatible once the proof over the stored price
  // inputs holds.
  const repriced = await revendoredIdentity({ commit: NEXT_COMMIT, files: { [PRICE_REGISTRY_FILE]: (text) =>
    text.replace(prices.APP_PRICE_REGISTRY_SHA256, sha256("analytics-v2-kernel-registry-check:next-registry")) } });
  assert.notEqual(repriced.computeClosureSha256, identity.computeClosureSha256);
  assert.notEqual(repriced.vendorManifestSha256, identity.vendorManifestSha256);
  assert.equal(repriced.computeSha256, identity.computeSha256);
  // Re-vendoring alone (the same files from another commit) keeps the class too.
  const moved = await revendoredIdentity({ commit: NEXT_COMMIT });
  assert.notEqual(moved.computeClosureSha256, identity.computeClosureSha256);
  assert.equal(moved.computeSha256, identity.computeSha256);
  // Only the manifest's commit, named in a facade comment, is masked:
  // - a facade that still names the old commit (the workflow refuses it) is another class;
  const unreviewed = await revendoredIdentity({ commit: NEXT_COMMIT,
    facade: (text) => text.replaceAll(NEXT_COMMIT.slice(0, 8), current.slice(0, 8)) });
  assert.notEqual(unreviewed.computeSha256, identity.computeSha256);
  // - any other edit of the facade's text, comments included, is another class;
  const reworded = await revendoredIdentity({ commit: NEXT_COMMIT,
    facade: (text) => text.replace("The one import surface", "The single import surface") });
  assert.notEqual(reworded.computeSha256, identity.computeSha256);
  // - the commit named in code is not masked.
  const inCode = (commit) => revendoredIdentity({ commit,
    facade: (text) => `${text}export const VENDORED_SOURCE_COMMIT = "${commit.slice(0, 8)}";\n` });
  assert.notEqual((await inCode(NEXT_COMMIT)).computeSha256, (await inCode(current)).computeSha256);
  // Any other change to the closure (the pricer, the attribution, the compute core) moves the class too.
  const mutatedAt = (target) => identityWith(async (path, ...rest) => {
    const bytes = await readFile(path, ...rest);
    return path === target ? Buffer.concat([Buffer.from(bytes), Buffer.from("\n// mutation\n")]) : bytes;
  });
  for (const target of [join(VENDOR_ROOT, "apps", "worker", "src", "server-pricing.ts"),
    join(WORKER_ROOT, "src", "analytics-v2", "price-attribution.ts"), join(WORKER_ROOT, "src", "analytics-v2", "compute-owner.ts")]) {
    const mutated = await mutatedAt(target);
    assert.notEqual(mutated.computeClosureSha256, identity.computeClosureSha256, target);
    assert.notEqual(mutated.computeSha256, identity.computeSha256, target);
  }
});

test("the facade's compute text masks only the vendored commit, only in line comments", () => {
  const commit = NEXT_COMMIT;
  const text = [
    `// a byte copy of commit ${commit.slice(0, 8)} (${commit.slice(0, 12).toUpperCase()}, ${commit})`,
    `  // indented: ${commit.slice(0, 7)}; too short: ${commit.slice(0, 6)}; another: ${"f".repeat(8)}`,
    `export const SOURCE = "${commit.slice(0, 8)}"; // ${commit.slice(0, 8)}`,
  ].join("\n");
  const mask = ANALYTICS_KERNEL_FACADE_COMMIT_MASK;
  assert.equal(analyticsKernelFacadeComputeText(text, commit), [
    `// a byte copy of commit ${mask} (${mask}, ${mask})`,
    `  // indented: ${mask}; too short: ${commit.slice(0, 6)}; another: ${"f".repeat(8)}`,
    `export const SOURCE = "${commit.slice(0, 8)}"; // ${commit.slice(0, 8)}`,
  ].join("\n"));
  for (const invalid of [commit.slice(0, 39), commit.toUpperCase(), null]) {
    assert.throws(() => analyticsKernelFacadeComputeText(text, invalid), { code: "ANALYTICS_KERNEL_CLOSURE_FACADE_INVALID" });
  }
});

test("the closure refuses a kernel set without its price registry, or with an unreadable manifest or facade", async () => {
  // esbuild's own graph, with modules taken out of it.
  const without = (...targets) => async (options) => {
    const result = await esbuild().build(options);
    const cwd = options.absWorkingDir;
    for (const [path, input] of Object.entries(result.metafile.inputs)) {
      if (targets.includes(resolve(cwd, path))) delete result.metafile.inputs[path];
      else input.imports = (input.imports ?? []).filter((imported) => imported.external || !targets.includes(resolve(cwd, imported.path)));
    }
    return result;
  };
  const identity = (build, read) => computeAnalyticsKernelIdentity({ build, options: BUILD_OPTIONS, vendorRoot: VENDOR_ROOT,
    cwd: join(WORKER_ROOT, "cloud-run"), ...(read === undefined ? {} : { read }) });
  // The price registry outside the closure would put the cards into the compute class.
  await assert.rejects(identity(without(PRICE_REGISTRY_FILE)), { code: "ANALYTICS_KERNEL_CLOSURE_PRICE_REGISTRY_MISSING" });
  // Every vendored kernel is reached through the facade. The catalog binder's
  // compiled reference (S-BIND, a closure root) still reaches the vendored
  // data modules without it, which ANALYTICS_KERNEL_CLOSURE_FACADE_MISSING
  // refuses; without the reference too, the closure has no kernels at all.
  await assert.rejects(identity(without(FACADE_FILE)), { code: "ANALYTICS_KERNEL_CLOSURE_FACADE_MISSING" });
  await assert.rejects(identity(without(FACADE_FILE, join(WORKER_ROOT, "src", "analytics-v2", "catalog-compiled-reference.js"))),
    { code: "ANALYTICS_KERNEL_CLOSURE_KERNELS_MISSING" });
  // The facade's provenance commit comes from the manifest: no commit, no class.
  for (const manifest of ["{", JSON.stringify({ sourceCommit: NEXT_COMMIT.slice(0, 12) }), JSON.stringify({})]) {
    await assert.rejects(identity(esbuild().build, async (path, ...rest) => (path === MANIFEST_FILE
      ? Buffer.from(manifest, "utf8") : readFile(path, ...rest))), { code: "ANALYTICS_KERNEL_CLOSURE_MANIFEST_INVALID" });
  }
  // A facade that is not text the mask can see in full is refused, not masked.
  await assert.rejects(identity(esbuild().build, async (path, ...rest) => (path === FACADE_FILE
    ? Buffer.concat([await readFile(path), Buffer.from([0xff, 0x0a])]) : readFile(path, ...rest))),
  { code: "ANALYTICS_KERNEL_CLOSURE_FACADE_INVALID" });
});

test("the run-stamps migration seeds no kernel and leaves earlier rows unattributed", async () => {
  const directory = join(WORKER_ROOT, "postgres", "staged-migrations", "primary");
  const promoted = join(WORKER_ROOT, "postgres", "migrations", "primary");
  const find = async (root) => (await readdir(root).catch(() => [])).find((name) => /^\d{4}_analytics_v2_run_stamps\.sql$/u.test(name));
  const staged = await find(directory);
  const name = staged ?? await find(promoted);
  assert.ok(name, "the run-stamps migration is staged or promoted");
  const sql = await readFile(join(staged ? directory : promoted, name), "utf8");
  assert.doesNotMatch(sql, /INSERT\s+INTO\s+analytics_v2_kernels/iu, "kernels are registered by the run that stamps with them");
  assert.doesNotMatch(sql, /kernel_id\s+smallint\s+NOT\s+NULL\s+DEFAULT/iu, "no row is given a kernel it was not written by");
});
