/**
 * The price-registry substitute (S-BIND §5.6). In the analytics bundles the
 * catalog binding plugin (cloud-run/analytics-catalog-binding.mjs) resolves
 * the reviewed rebind edges into the vendored price-registry.js (the
 * accounting barrel, subscription-speed.js and local-api-pricing.js) to this
 * module, so every kernel that reads the registry reads it from the catalog
 * binder (catalog-binding.ts).
 *
 * It exports exactly the vendored module's 15 names, each as its own
 * `export const` (no star re-export, no enum: the pricer pass hashes what a
 * binding resolves to). Evaluating it registers the substitute with the
 * binder; when nothing is bound yet, that latches the compiled catalog. Under
 * a compiled or delta-none manifest binding every export is the vendored
 * object itself (===).
 */
import { analyticsV2CatalogPriceRegistryExports } from "./catalog-binding";

const bound = analyticsV2CatalogPriceRegistryExports();

export const APP_PRICE_REGISTRY_OBSERVED_AT = bound.APP_PRICE_REGISTRY_OBSERVED_AT;
export const OPENAI_PRICE_EVIDENCE_START_DATE = bound.OPENAI_PRICE_EVIDENCE_START_DATE;
export const APP_PRICE_REGISTRY_VERSION = bound.APP_PRICE_REGISTRY_VERSION;
export const OFFICIAL_PRICE_SOURCE_URLS = bound.OFFICIAL_PRICE_SOURCE_URLS;
export const OPENAI_LONG_CONTEXT_SOURCE_URLS = bound.OPENAI_LONG_CONTEXT_SOURCE_URLS;
export const OPENAI_CODEX_MODEL_SOURCE_URLS = bound.OPENAI_CODEX_MODEL_SOURCE_URLS;
export const NORMALIZED_PRICE_EVIDENCE_ROWS = bound.NORMALIZED_PRICE_EVIDENCE_ROWS;
export const OPENAI_OFFICIAL_PRICE_CARDS = bound.OPENAI_OFFICIAL_PRICE_CARDS;
export const ANTHROPIC_OFFICIAL_PRICE_CARDS = bound.ANTHROPIC_OFFICIAL_PRICE_CARDS;
export const PROVIDER_TOOL_PRICE_CARDS = bound.PROVIDER_TOOL_PRICE_CARDS;
export const APP_OFFICIAL_PRICE_CARDS = bound.APP_OFFICIAL_PRICE_CARDS;
export const APP_PRICE_REGISTRY_SHA256 = bound.APP_PRICE_REGISTRY_SHA256;
export const APP_PRICE_REGISTRY_MANIFEST = bound.APP_PRICE_REGISTRY_MANIFEST;
export const validateOfficialPriceRegistry = bound.validateOfficialPriceRegistry;
export const priceCardEffectiveBoundary = bound.priceCardEffectiveBoundary;
export const priceCardEffectiveRangesOverlap = bound.priceCardEffectiveRangesOverlap;
export const addOfficialPriceRegistry = bound.addOfficialPriceRegistry;
