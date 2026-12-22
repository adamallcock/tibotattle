/**
 * The analytics catalog core (S-DELTA §6.4, kernel K_B): one digest that
 * names the model catalog a price identity bound, recorded per identity in
 * analytics_v2_price_identity_catalogs (primary 0081) and compared by the
 * method-2 transition rule and the serving equivalences.
 *
 * The core digests, in this order, the core method, the provider-derivation
 * version (S-DELTA §5), the catalog version and the six-field models in
 * catalog order: [id, label, provider, allowanceTrack, pricingStatus,
 * priceModelId]. So one core names exactly one derivation as well as one
 * catalog: a later derivation is a new core even over the same models.
 * Hidden flags, aliases and display data are not catalog-core fields.
 *
 * Both sides compute it from the same inputs: the analytics process from the
 * model catalog it bound (price-identity.ts), the origin from the pinned
 * manifest's compat.catalogVersion and models (origin-catalog.ts). Pure apart
 * from hashing; no I/O and no workspace package.
 */
import { canonicalJson } from "../canonical-json";
import { sha256Hex } from "../crypto";

export const ANALYTICS_V2_CATALOG_CORE_METHOD = "analytics-v2-catalog-core-v1" as const;
/** The exact-match provider derivation version (S-DELTA §5.1; owner decision B-6). Recorded per identity. */
export const ANALYTICS_V2_PROVIDER_DERIVATION_VERSION = "analytics-v2-provider-derivation-v1" as const;

/** One catalog model's core fields (the six the reviewed catalog rows carry). */
export interface AnalyticsV2CatalogCoreModel {
  readonly id: string;
  readonly label: string;
  readonly provider: string;
  readonly allowanceTrack: string;
  readonly pricingStatus: string;
  readonly priceModelId: string | null;
}

/** analytics_v2_price_identity_catalogs.catalog_version (migration 0081's CHECK). */
const CATALOG_VERSION = /^[A-Za-z0-9._:-]{1,128}$/u;
const STRING_FIELDS = Object.freeze(["id", "label", "provider", "allowanceTrack", "pricingStatus"] as const);

/** A catalog core that cannot be computed from its inputs (content-free). */
export class AnalyticsV2CatalogCoreError extends Error {
  readonly code = "ANALYTICS_V2_CATALOG_CORE_INVALID" as const;

  constructor(readonly field: "catalogVersion" | "models") {
    super("ANALYTICS_V2_CATALOG_CORE_INVALID");
    this.name = "AnalyticsV2CatalogCoreError";
  }
}

/** The six core fields of each model, in catalog order (a fresh array; extra fields are dropped). */
export function analyticsV2CatalogCoreModels(models: readonly AnalyticsV2CatalogCoreModel[]): readonly (string | null)[][] {
  if (!Array.isArray(models) || models.length === 0) throw new AnalyticsV2CatalogCoreError("models");
  return models.map((model) => {
    if (model === null || typeof model !== "object"
        || STRING_FIELDS.some((field) => typeof model[field] !== "string" || model[field].length === 0)
        || !(model.priceModelId === null || (typeof model.priceModelId === "string" && model.priceModelId.length > 0))) {
      throw new AnalyticsV2CatalogCoreError("models");
    }
    return [model.id, model.label, model.provider, model.allowanceTrack, model.pricingStatus, model.priceModelId];
  });
}

/**
 * sha256Hex(canonicalJson([METHOD, DERIVATION_VERSION, catalogVersion,
 * models as six-field rows])). Throws AnalyticsV2CatalogCoreError for a
 * catalog version outside 0081's CHECK or a model without its six fields.
 */
export async function analyticsV2CatalogCoreSha256(catalogVersion: string,
  models: readonly AnalyticsV2CatalogCoreModel[]): Promise<string> {
  if (typeof catalogVersion !== "string" || !CATALOG_VERSION.test(catalogVersion)) {
    throw new AnalyticsV2CatalogCoreError("catalogVersion");
  }
  return sha256Hex(canonicalJson([ANALYTICS_V2_CATALOG_CORE_METHOD, ANALYTICS_V2_PROVIDER_DERIVATION_VERSION,
    catalogVersion, analyticsV2CatalogCoreModels(models)]));
}
