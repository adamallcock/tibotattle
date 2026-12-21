// The compiled catalog reference of the analytics catalog binding (S-BIND
// §5.7): the vendored price registry and reviewed model catalog, by their
// ORIGINAL vendored paths, plus the compiled plan roster and the catalog's
// own completeness contract.
//
// This is the one JavaScript module under src/. The Worker tsconfig sets
// allowJs:false, so TypeScript cannot import the untyped vendored data
// modules directly; a TypeScript module cannot go through entry.ts or the
// package barrels either, because the analytics bundles rebind those edges
// to the catalog substitutes (cloud-run/analytics-catalog-binding.mjs). The
// specifiers below are vendored paths, which the binding plugin's resolve
// filter never matches, so these imports always reach the compiled objects.
// catalog-compiled-reference.d.ts declares exactly these exports.
//
// Every module reached here is safe to evaluate before a catalog is bound:
// the two data modules import nothing, and constants.js and
// model-catalog-contract.js reach model-catalog.js only through edges the
// binding policy keeps compiled.
import * as compiledPriceRegistry from "../../vendor/analytics-d43c8f92/packages/accounting/src/price-registry.js";
import * as compiledModelCatalog from "../../vendor/analytics-d43c8f92/packages/telemetry-contract/src/model-catalog.js";
import {
  TELEMETRY_PLAN_DISPLAY_NAMES,
  TELEMETRY_PLAN_TYPES,
} from "../../vendor/analytics-d43c8f92/packages/telemetry-contract/src/constants.js";
import {
  assertReviewedModelCatalogCompleteness,
} from "../../vendor/analytics-d43c8f92/packages/telemetry-contract/src/model-catalog-contract.js";

export {
  assertReviewedModelCatalogCompleteness,
  compiledModelCatalog,
  compiledPriceRegistry,
  TELEMETRY_PLAN_DISPLAY_NAMES,
  TELEMETRY_PLAN_TYPES,
};
