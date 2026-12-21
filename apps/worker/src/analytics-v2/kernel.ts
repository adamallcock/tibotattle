/**
 * analytics-v2 kernel stamps (K-STAMP, owner decision round 7: two integers).
 *
 * - kernel_id (smallint) names the code: the vendored kernels, the GCP compute
 *   closure and the orchestration method. Ids are assigned in
 *   kernel-registry.json (append-only), never by a database, so they are
 *   identical in every environment. A bundle carries its own identity (the
 *   vendored manifest digest and the compute-closure digest, stamped at build
 *   time by cloud-run/build.mjs through two esbuild defines); the Job resolves
 *   it to a registry entry and refuses ANALYTICS_V2_KERNEL_UNREGISTERED when
 *   none matches.
 * - manifest_version (int) names the configuration the kernels priced and
 *   classified with (coordinator D2; S-PRICE D-S8). It is never 0 or
 *   unknown. 1 is the compiled baseline: the catalog and price registry
 *   vendored at productionCommit, the kernel's own; it never names
 *   catalog_manifests version 1. A version m >= 2 is catalog_manifests
 *   version m, bound by the process. (kernel_id, manifest_version) is the
 *   run's price identity; the store reads the digest and compat registry of
 *   m >= 2 from the stored envelope at write time. The stamp carries only the
 *   version: the bound digest travels in the write's catalog guard.
 *   analyticsV2RunStamp is the one stamp constructor.
 * - The compatibility class of a run is the compute closure, the method and
 *   the resource configuration that decides which owners and days are
 *   refused (memory model and budget, output model, day backstops). It is
 *   recorded on the run row (compatibility_sha256) so a memo can tell when a
 *   stored result was computed under different resources.
 *
 * - The compute class (K-PERCARD, engine v2 section 5.3: compute_sha256) is
 *   the compute closure WITHOUT the vendored price registry (its cards and
 *   manifest), stamped at build time through a third define. Two kernels
 *   with the same compute class differ at most in their price cards, so a
 *   transition between them can be compatible once its proof over the
 *   stored price inputs holds (price-transition.ts). It is derived from the
 *   closure the registry entry pins, so it is not a registry field; the
 *   store records it per kernel (analytics_v2_kernel_prices) and refuses a
 *   kernel that states another one. A bundle that states none (a spec
 *   running the sources unbundled) records null: no compatibility claim.
 *
 * - The pricing class (W1E, refresh optimization program section 3.2.1;
 *   owner decision round 18: a row is priced once per pricing version) is
 *   (pricer_sha256, the pricing method version, the price-input projection
 *   version, cards_sha256). The pricer digest and method version are
 *   computed at build time from a tree-shaken pass over the pricing
 *   functions alone (cloud-run/analytics-kernel-closure.mjs) and stamped
 *   through two more defines; every pricer input is a closure input, so a
 *   registry entry pins its pricing class. It is narrower than the compute
 *   class: a kernel bump that changes no pricing code keeps the class, and
 *   its transition is proven by that identity with a sampled reprice
 *   (store-price.ts) instead of a full reprice. A bundle that states no
 *   pricer (a spec running the sources unbundled) has an unknown class,
 *   which is never equal to another: every transition then reprices in full.
 *
 * Every analytics_v2 row a run writes carries its kernel_id and
 * manifest_version (staged migration analytics_v2_run_stamps; the store
 * refuses ANALYTICS_V2_KERNEL_CONFLICT for a registry entry that disagrees
 * with the stored kernel row and ANALYTICS_V2_KERNEL_REGRESSION when a newer
 * kernel already wrote, so an older reader never mutates newer state).
 *
 * Pure apart from WebCrypto hashing; no I/O.
 */
import { canonicalJson } from "../canonical-json";
import { sha256Hex } from "../crypto";
import registryJson from "./kernel-registry.json";

declare const __ANALYTICS_V2_COMPUTE_CLOSURE_SHA256__: string | undefined;
declare const __ANALYTICS_V2_VENDOR_MANIFEST_SHA256__: string | undefined;
declare const __ANALYTICS_V2_COMPUTE_SHA256__: string | undefined;
declare const __ANALYTICS_V2_PRICER_SHA256__: string | undefined;
declare const __ANALYTICS_V2_PRICING_METHOD_VERSION__: string | undefined;

/**
 * The GCP orchestration method (pin, digests, memo and owner-set rules). A
 * bump is a new kernel. v2: a published day folds its saved owner set
 * (E-OWNERSET, compute-community.ts).
 */
export const ANALYTICS_V2_METHOD_VERSION = "analytics-v2-method-v2" as const;
/** manifest_version of the compiled baseline (the catalog vendored with the kernels). */
export const ANALYTICS_V2_MANIFEST_BASELINE_VERSION = 1 as const;
export const ANALYTICS_V2_KERNEL_REGISTRY_VERSION = "analytics-v2-kernel-registry-v1" as const;
export const ANALYTICS_V2_COMPATIBILITY_METHOD = "analytics-v2-compatibility-v1" as const;
/** PostgreSQL smallint: the kernel id column's range. */
export const ANALYTICS_V2_MAX_KERNEL_ID = 32_767;
/** PostgreSQL integer: the manifest_version column's range (validRunStamp's bound). */
const MAX_MANIFEST_VERSION = 2_147_483_647;
/** W1E: the pricing class's digest method (analyticsV2PricingClass). */
export const ANALYTICS_V2_PRICING_CLASS_METHOD = "analytics-v2-pricing-class-v1" as const;

export type AnalyticsV2KernelErrorCode =
  | "ANALYTICS_V2_KERNEL_REGISTRY_INVALID"
  | "ANALYTICS_V2_KERNEL_UNREGISTERED";

export class AnalyticsV2KernelError extends Error {
  constructor(readonly code: AnalyticsV2KernelErrorCode) {
    super(code);
    this.name = "AnalyticsV2KernelError";
  }
}

/** One kernel-registry.json entry. */
export interface AnalyticsV2KernelEntry {
  readonly kernelId: number;
  readonly productionCommit: string;
  readonly vendorManifestSha256: string;
  readonly computeClosureSha256: string;
  readonly priceRegistrySha256: string;
  readonly priceRegistryVersion: string;
  readonly methodVersion: string;
}

/** What a bundle (or a spec) says it is. */
export interface AnalyticsV2KernelIdentity {
  readonly vendorManifestSha256: string;
  readonly computeClosureSha256: string;
  readonly methodVersion: string;
  /** The compute class (the closure without the vendored price registry); absent when unknown. */
  readonly computeSha256?: string;
  /** W1E: the pricer digest and the pricing method version it was built with; absent when unknown. */
  readonly pricerSha256?: string;
  readonly pricingMethodVersion?: string;
}

/** W1E: the pricing code a bundle prices with (see the module comment). */
export interface AnalyticsV2Pricer {
  readonly pricerSha256: string;
  readonly pricingMethodVersion: string;
}

/** W1E: the version key a row's price is cached under. */
export interface AnalyticsV2PricingClass {
  /** sha256 over the method and the four components. */
  readonly classSha256: string;
  readonly pricerSha256: string;
  readonly pricingMethodVersion: string;
  readonly projectionVersion: string;
  readonly cardsSha256: string;
}

/** The stamp one run writes on every row (kernel and manifest) and on its run row (compatibility). */
export interface AnalyticsV2RunStamp {
  readonly kernel: AnalyticsV2KernelEntry;
  readonly manifestVersion: number;
  /** K-PERCARD: the bundle's compute class, or null (absent) when it stated none. */
  readonly computeSha256?: string | null;
}

const SHA256 = /^[0-9a-f]{64}$/u;
const COMMIT = /^[0-9a-f]{40}$/u;
const TOKEN = /^[A-Za-z0-9._:-]{1,64}$/u;
const METHOD = /^analytics-v2-method-v[1-9][0-9]{0,5}$/u;
const PROJECTION = /^analytics-v2-price-input-v[1-9][0-9]{0,5}$/u;
const ENTRY_KEYS = "computeClosureSha256,kernelId,methodVersion,priceRegistrySha256,priceRegistryVersion,productionCommit,vendorManifestSha256";

function registryFail(): never {
  throw new AnalyticsV2KernelError("ANALYTICS_V2_KERNEL_REGISTRY_INVALID");
}

/** A registry entry with exactly the closed keys and well-formed values. */
export function validAnalyticsV2KernelEntry(value: unknown): AnalyticsV2KernelEntry {
  const entry = value as Record<string, unknown> | null;
  if (entry === null || typeof entry !== "object" || Array.isArray(entry)
      || Object.keys(entry).sort().join(",") !== ENTRY_KEYS
      || !Number.isSafeInteger(entry.kernelId) || (entry.kernelId as number) < 1
      || (entry.kernelId as number) > ANALYTICS_V2_MAX_KERNEL_ID
      || typeof entry.productionCommit !== "string" || !COMMIT.test(entry.productionCommit)
      || typeof entry.vendorManifestSha256 !== "string" || !SHA256.test(entry.vendorManifestSha256)
      || typeof entry.computeClosureSha256 !== "string" || !SHA256.test(entry.computeClosureSha256)
      || typeof entry.priceRegistrySha256 !== "string" || !SHA256.test(entry.priceRegistrySha256)
      || typeof entry.priceRegistryVersion !== "string" || !TOKEN.test(entry.priceRegistryVersion)
      || typeof entry.methodVersion !== "string" || !METHOD.test(entry.methodVersion)) {
    registryFail();
  }
  return Object.freeze({ kernelId: entry.kernelId as number, productionCommit: entry.productionCommit as string,
    vendorManifestSha256: entry.vendorManifestSha256 as string,
    computeClosureSha256: entry.computeClosureSha256 as string,
    priceRegistrySha256: entry.priceRegistrySha256 as string,
    priceRegistryVersion: entry.priceRegistryVersion as string, methodVersion: entry.methodVersion as string });
}

/**
 * The validated registry: ids 1, 2, ... in order with no gap, and no two
 * entries naming the same code identity.
 */
export function analyticsV2KernelRegistry(value: unknown = registryJson): readonly AnalyticsV2KernelEntry[] {
  const registry = value as { schemaVersion?: unknown; kernels?: unknown } | null;
  if (registry === null || typeof registry !== "object" || registry.schemaVersion !== ANALYTICS_V2_KERNEL_REGISTRY_VERSION
      || !Array.isArray(registry.kernels) || registry.kernels.length < 1) {
    registryFail();
  }
  const entries = (registry.kernels as unknown[]).map(validAnalyticsV2KernelEntry);
  const identities = new Set<string>();
  for (const [index, entry] of entries.entries()) {
    if (entry.kernelId !== index + 1) registryFail();
    const identity = `${entry.vendorManifestSha256}:${entry.computeClosureSha256}:${entry.methodVersion}`;
    if (identities.has(identity)) registryFail();
    identities.add(identity);
  }
  return Object.freeze(entries);
}

/** A pricer with a well-formed digest and method version; ANALYTICS_V2_KERNEL_REGISTRY_INVALID otherwise. */
export function validAnalyticsV2Pricer(value: unknown): AnalyticsV2Pricer {
  const pricer = value as Record<string, unknown> | null;
  if (pricer === null || typeof pricer !== "object" || Array.isArray(pricer)
      || Object.keys(pricer).sort().join(",") !== "pricerSha256,pricingMethodVersion"
      || typeof pricer.pricerSha256 !== "string" || !SHA256.test(pricer.pricerSha256)
      || typeof pricer.pricingMethodVersion !== "string" || !TOKEN.test(pricer.pricingMethodVersion)) {
    registryFail();
  }
  return Object.freeze({ pricerSha256: pricer!.pricerSha256 as string,
    pricingMethodVersion: pricer!.pricingMethodVersion as string });
}

/** The pricer a bundle was built with, or null when it stated none (sources run unbundled): an unknown class. */
export function analyticsV2BundledPricer(): AnalyticsV2Pricer | null {
  const pricer = typeof __ANALYTICS_V2_PRICER_SHA256__ === "string" ? __ANALYTICS_V2_PRICER_SHA256__ : null;
  const method = typeof __ANALYTICS_V2_PRICING_METHOD_VERSION__ === "string"
    ? __ANALYTICS_V2_PRICING_METHOD_VERSION__ : null;
  if (pricer === null || method === null || !SHA256.test(pricer) || !TOKEN.test(method)) return null;
  return Object.freeze({ pricerSha256: pricer, pricingMethodVersion: method });
}

/**
 * The pricing class of `pricer` pricing projection `projectionVersion` with
 * the cards whose set digest is `cardsSha256` (price-attribution.ts
 * analyticsV2PriceCardSetSha256). Equal classes price every stored input
 * identically; the class names no kernel.
 *
 * "Identically" is per pricer ARGUMENT: a stored price input of the
 * projection, or exactly the (record text, observedAt) pair
 * priceChunkUsageRecord was called with. The code that derives those
 * arguments from a stored row (the daily projection's canonical record and
 * ISO time, the v1.1 readers' row fields) is outside the pricer, so its edit
 * keeps the class. A price cached under a class (Wave 3b) must therefore be
 * keyed by the class AND a digest of the exact arguments priced, never by the
 * raw stored row alone.
 */
export async function analyticsV2PricingClass(input: {
  readonly pricer: AnalyticsV2Pricer; readonly projectionVersion: string; readonly cardsSha256: string;
}): Promise<AnalyticsV2PricingClass> {
  const pricer = validAnalyticsV2Pricer(input?.pricer);
  if (typeof input.projectionVersion !== "string" || !PROJECTION.test(input.projectionVersion)
      || typeof input.cardsSha256 !== "string" || !SHA256.test(input.cardsSha256)) {
    registryFail();
  }
  const classSha256 = await sha256Hex(canonicalJson([ANALYTICS_V2_PRICING_CLASS_METHOD, pricer.pricerSha256,
    pricer.pricingMethodVersion, input.projectionVersion, input.cardsSha256]));
  return Object.freeze({ classSha256, pricerSha256: pricer.pricerSha256,
    pricingMethodVersion: pricer.pricingMethodVersion, projectionVersion: input.projectionVersion,
    cardsSha256: input.cardsSha256 });
}

/** The identity a bundle was built with, or null outside a build (sources run unbundled). */
export function analyticsV2BundledKernelIdentity(): AnalyticsV2KernelIdentity | null {
  const closure = typeof __ANALYTICS_V2_COMPUTE_CLOSURE_SHA256__ === "string"
    ? __ANALYTICS_V2_COMPUTE_CLOSURE_SHA256__ : null;
  const manifest = typeof __ANALYTICS_V2_VENDOR_MANIFEST_SHA256__ === "string"
    ? __ANALYTICS_V2_VENDOR_MANIFEST_SHA256__ : null;
  if (closure === null || manifest === null) return null;
  const compute = typeof __ANALYTICS_V2_COMPUTE_SHA256__ === "string" && SHA256.test(__ANALYTICS_V2_COMPUTE_SHA256__)
    ? __ANALYTICS_V2_COMPUTE_SHA256__ : null;
  const pricer = analyticsV2BundledPricer();
  return Object.freeze({ vendorManifestSha256: manifest, computeClosureSha256: closure,
    methodVersion: ANALYTICS_V2_METHOD_VERSION, ...(compute === null ? {} : { computeSha256: compute }),
    ...(pricer === null ? {} : pricer) });
}

/** The registry entry naming `identity`; ANALYTICS_V2_KERNEL_UNREGISTERED when none does. */
export function resolveAnalyticsV2Kernel(identity: AnalyticsV2KernelIdentity | null,
  registry: readonly AnalyticsV2KernelEntry[] = analyticsV2KernelRegistry()): AnalyticsV2KernelEntry {
  if (identity === null || typeof identity !== "object") throw new AnalyticsV2KernelError("ANALYTICS_V2_KERNEL_UNREGISTERED");
  const entry = registry.find((candidate) => candidate.vendorManifestSha256 === identity.vendorManifestSha256
    && candidate.computeClosureSha256 === identity.computeClosureSha256
    && candidate.methodVersion === identity.methodVersion);
  if (entry === undefined) throw new AnalyticsV2KernelError("ANALYTICS_V2_KERNEL_UNREGISTERED");
  return entry;
}

/** The catalog argument of a stamp: exactly { manifestVersion }, an integer 1..2^31-1. */
function stampManifestVersion(catalog: unknown): number {
  const value = catalog as Record<string, unknown> | null;
  if (value === null || typeof value !== "object" || Array.isArray(value)
      || (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null)
      || Object.keys(value).join(",") !== "manifestVersion") {
    registryFail();
  }
  const manifestVersion = value!.manifestVersion;
  if (!Number.isSafeInteger(manifestVersion) || (manifestVersion as number) < ANALYTICS_V2_MANIFEST_BASELINE_VERSION
      || (manifestVersion as number) > MAX_MANIFEST_VERSION) {
    registryFail();
  }
  return manifestVersion as number;
}

/**
 * The run stamp for kernel `kernel` priced with catalog version
 * `catalog.manifestVersion` (1 = compiled with the kernel; m >= 2 =
 * catalog_manifests.version m), with the bundle's compute class when it
 * stated one (K-PERCARD). The only stamp constructor for refresh, reprice,
 * shadow and origin callers (S-PRICE D-S11). For version 1 the result is
 * byte-identical to analyticsV2BaselineRunStamp(kernel, computeSha256).
 * `catalog` is closed: exactly { manifestVersion }, an integer 1..2^31-1.
 * The stamp names no digest or registry; validRunStamp (store-run.ts)
 * accepts every stamp this makes. A malformed argument is refused
 * ANALYTICS_V2_KERNEL_REGISTRY_INVALID, as a malformed compute class is.
 */
export function analyticsV2RunStamp(kernel: AnalyticsV2KernelEntry, catalog: { readonly manifestVersion: number },
  computeSha256: string | null = null): AnalyticsV2RunStamp {
  if (computeSha256 !== null && (typeof computeSha256 !== "string" || !SHA256.test(computeSha256))) registryFail();
  const manifestVersion = stampManifestVersion(catalog);
  return Object.freeze({ kernel: validAnalyticsV2KernelEntry(kernel), manifestVersion,
    ...(computeSha256 === null ? {} : { computeSha256 }) });
}

/**
 * The stamp of a run on the compiled baseline (manifest version 1), with the
 * bundle's compute class when it stated one (K-PERCARD).
 */
export function analyticsV2BaselineRunStamp(kernel: AnalyticsV2KernelEntry,
  computeSha256: string | null = null): AnalyticsV2RunStamp {
  return analyticsV2RunStamp(kernel, { manifestVersion: ANALYTICS_V2_MANIFEST_BASELINE_VERSION }, computeSha256);
}

/**
 * The run's compatibility class: the code (compute closure and method) and
 * the resource configuration that decides refusals. Two runs with the same
 * class compute the same rows from the same evidence.
 */
export async function analyticsV2CompatibilitySha256(kernel: AnalyticsV2KernelEntry, configuration: {
  readonly memoryModel: string; readonly outputModel: string; readonly memoryBudgetBytes: number;
  readonly maxDayOccurrences: number; readonly maxDayRecordBytes: number;
}): Promise<string> {
  return sha256Hex(canonicalJson([ANALYTICS_V2_COMPATIBILITY_METHOD, kernel.computeClosureSha256, kernel.methodVersion,
    configuration.memoryModel, configuration.outputModel, configuration.memoryBudgetBytes,
    configuration.maxDayOccurrences, configuration.maxDayRecordBytes]));
}
