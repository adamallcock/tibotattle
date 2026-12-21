/**
 * The model-catalog substitute (S-BIND §5.6). In the analytics bundles the
 * catalog binding plugin (cloud-run/analytics-catalog-binding.mjs) resolves
 * the reviewed rebind edges into the vendored model-catalog.js (the
 * telemetry-contract barrel and admin-model-history.js) to this module. The
 * closed-wire importers (constants.js, telemetry-v0.1.js, the performance
 * contracts and the completeness contract) keep the compiled module.
 *
 * It exports exactly the vendored module's 7 names, each as its own
 * `export const`. Evaluating it registers the substitute with the catalog
 * binder (catalog-binding.ts); when nothing is bound yet, that latches the
 * compiled catalog. Under a compiled or delta-none manifest binding every
 * export is the vendored object itself (===).
 */
import { analyticsV2CatalogModelCatalogExports } from "./catalog-binding";

const bound = analyticsV2CatalogModelCatalogExports();

export const REVIEWED_MODEL_CATALOG_VERSION = bound.REVIEWED_MODEL_CATALOG_VERSION;
export const REVIEWED_MODEL_CATALOG = bound.REVIEWED_MODEL_CATALOG;
export const REVIEWED_CODEX_MODEL_IDS = bound.REVIEWED_CODEX_MODEL_IDS;
export const REVIEWED_CLAUDE_MODEL_IDS = bound.REVIEWED_CLAUDE_MODEL_IDS;
export const reviewedModelIdentity = bound.reviewedModelIdentity;
export const codexRequestReasoningEffort = bound.codexRequestReasoningEffort;
export const codexCacheReasoningConfiguration = bound.codexCacheReasoningConfiguration;
