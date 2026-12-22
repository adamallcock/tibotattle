/**
 * What this image can do with a stored catalog manifest of version 2 or
 * above, and the pre-flight that says whether one manifest is bindable here
 * (CONTRACT CS-2).
 *
 * CAPABILITIES. Each flag describes this operations image. The deployed
 * origin revision rolls separately and must support the selected catalog.
 * - `refresh`, `reprice`: the analytics refresh job (and its compute Workers)
 *   and the reprice job bind a pinned manifest >= 2 (the binding work);
 * - `origin`: the origin binds the pinned catalog and serves heads stamped
 *   >= 2 under it, strict registry currency (origin catalog binding);
 * - `registryDelta`, `catalogDelta`: mirrors of the binder's admitted deltas
 *   (the delta packages flip them with the binder's own flags).
 * While any of the first three is false, the operations facade refuses every
 * load or pin that would make a version >= 2 effective, now or at its
 * activation (CATALOG_OPS_BINDING_UNSUPPORTED): an older reader never meets
 * newer state.
 *
 * PRE-FLIGHT. The same runtime compatibility check as the binder admits
 * supported additions and dated corrections. The remaining checks cover
 * admitted deltas, speed ratios and origin servability. A production selection
 * change also requires a shadow that ran the actual binder.
 *
 * The analytics binding request (analytics-v2/catalog-binding-request.ts)
 * reads the same `refresh` / `reprice` flags as its own gate (CS-1 runs
 * there, against the kernel's vendored inputs). `registryDelta` and
 * `catalogDelta` must equal the binder's ANALYTICS_V2_CATALOG_DELTA_ADMITTED,
 * which this plumbing module may not import (it is a compute-closure
 * constant); the catalog-binding spec (A15) and the operations spec tie them.
 *
 * The caller supplies the compiled inputs and bundled kernel entry.
 */

import {
  CatalogManifestError,
  activeCatalogPriceCards,
  assertCatalogRuntimeCompatibility,
  catalogManifestSchemaRank,
  catalogPublicRoster,
  webCryptoSha256Hex,
  type CatalogDigest,
  type CatalogManifest,
  type CompiledCatalogInputs,
} from "./catalog-manifest";
import type { AnalyticsV2KernelEntry } from "./analytics-v2/kernel";
import { originCatalogServable } from "./analytics-v2/origin-catalog-rules";
import { analyticsV2CatalogSpeedRatios } from "./analytics-v2/catalog-delta-rules";

export interface CatalogBindingCapabilities {
  readonly refresh: boolean;
  readonly reprice: boolean;
  readonly origin: boolean;
  readonly registryDelta: boolean;
  readonly catalogDelta: boolean;
}

export const CATALOG_BINDING_CAPABILITIES: CatalogBindingCapabilities = Object.freeze({
  // Refresh and reprice bind reviewed catalog updates before evaluating the kernel.
  refresh: true,
  reprice: true,
  // The origin binds the pinned catalog and serves heads stamped >= 2
  // against it (S-ORIGIN Phase A, src/analytics-v2/origin-catalog-binding.ts).
  origin: true,
  registryDelta: true,
  catalogDelta: true,
});

/** The closed refusal details of the composed pre-flight, in composition order. */
export const CATALOG_BINDABLE_DETAILS = Object.freeze([
  "refresh",
  "reprice",
  "origin",
  "schema",
  "coverage",
  "registry_delta",
  "catalog_delta",
  "speed",
  "origin_display",
  "origin_preview",
] as const);
export type CatalogBindableDetail = (typeof CATALOG_BINDABLE_DETAILS)[number];
export type CatalogBindingDelta = "registry" | "catalog";
export type CatalogBindableResult =
  | { readonly ok: true; readonly delta: readonly CatalogBindingDelta[] }
  | { readonly ok: false; readonly detail: CatalogBindableDetail };

/** The compiled inputs the pre-flight compares against. */
export type CatalogBindingCompiledInputs = Pick<CompiledCatalogInputs,
  "priceCards" | "modelCatalog" | "modelCatalogVersion" | "planTypes" | "speeds">;

const CAPABILITY_KEYS = Object.freeze(["catalogDelta", "origin", "refresh", "registryDelta", "reprice"]);

/** A closed capability set: exactly the five boolean flags; TypeError otherwise. */
export function validCatalogBindingCapabilities(value: unknown): CatalogBindingCapabilities {
  const capabilities = value as Record<string, unknown> | null;
  if (capabilities === null || typeof capabilities !== "object" || Array.isArray(capabilities)
      || Object.keys(capabilities).sort().join(",") !== CAPABILITY_KEYS.join(",")
      || CAPABILITY_KEYS.some((key) => typeof capabilities[key] !== "boolean")) {
    throw new TypeError("CATALOG_BINDING_CAPABILITIES_INVALID");
  }
  return capabilities as unknown as CatalogBindingCapabilities;
}

/** The model core the catalog clause compares, in catalog order. */
function modelCatalogCore(models: readonly {
  id: string; provider: string; allowanceTrack: string; pricingStatus: string; priceModelId: string | null;
  label: string;
}[]): string {
  return JSON.stringify(models.map((model) => [model.id, model.provider, model.allowanceTrack, model.pricingStatus,
    model.priceModelId, model.label]));
}

const refused = (detail: CatalogBindableDetail): CatalogBindableResult => Object.freeze({ ok: false, detail });

/**
 * Whether `manifest` (already verified) can be bound by this image against
 * `kernel` and `compiled`. Returns the deltas the manifest carries when it
 * is bindable (empty for an export-equivalent manifest such as manifest 2).
 */
export async function catalogManifestBindable(manifest: CatalogManifest, {
  kernel,
  compiled,
  capabilities = CATALOG_BINDING_CAPABILITIES,
  digest = webCryptoSha256Hex,
}: {
  kernel: Pick<AnalyticsV2KernelEntry, "priceRegistrySha256" | "priceRegistryVersion">;
  compiled: CatalogBindingCompiledInputs;
  capabilities?: CatalogBindingCapabilities;
  digest?: CatalogDigest;
}): Promise<CatalogBindableResult> {
  const flags = validCatalogBindingCapabilities(capabilities);
  if (!flags.refresh) return refused("refresh");
  if (!flags.reprice) return refused("reprice");
  if (!flags.origin) return refused("origin");
  if (catalogManifestSchemaRank(manifest.schemaVersion) < 1) return refused("schema");
  try {
    assertCatalogRuntimeCompatibility(manifest, compiled);
  } catch (error) {
    if (error instanceof CatalogManifestError) return refused("coverage");
    throw error;
  }
  const delta: CatalogBindingDelta[] = [];
  if (manifest.compat.registrySha256 !== kernel.priceRegistrySha256
      || manifest.compat.registryVersion !== kernel.priceRegistryVersion) {
    if (!flags.registryDelta) return refused("registry_delta");
    delta.push("registry");
  }
  if (manifest.compat.catalogVersion !== compiled.modelCatalogVersion
      || modelCatalogCore(manifest.models) !== modelCatalogCore(compiled.modelCatalog)) {
    if (!flags.catalogDelta) return refused("catalog_delta");
    delta.push("catalog");
  }
  // The binder's module-evaluation proof must also hold before activation.
  const openAiCards = activeCatalogPriceCards(manifest).filter((card) => card.provider === "openai");
  if (analyticsV2CatalogSpeedRatios(openAiCards as unknown as readonly Readonly<Record<string, unknown>>[]) === null) {
    return refused("speed");
  }
  const servable = originCatalogServable({
    rosterPresent: catalogPublicRoster(manifest) !== null,
    catalogVersion: manifest.compat.catalogVersion,
  });
  if (!servable.ok) {
    return refused(servable.code === "ORIGIN_CATALOG_DISPLAY_MISSING" ? "origin_display" : "origin_preview");
  }
  return Object.freeze({ ok: true, delta: Object.freeze(delta) });
}
