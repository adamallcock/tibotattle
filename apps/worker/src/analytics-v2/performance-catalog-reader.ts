/**
 * The analytics bundle rebinds the reviewed catalog after catalog binding.
 * Other bundles retain the compiled catalog and never import the binder.
 */
import { REVIEWED_MODEL_CATALOG, createTelemetryPerformanceCatalogReader } from "@app-usagemonitor/telemetry-contract";

export function analyticsV2PerformanceCatalog() {
  return { catalog: REVIEWED_MODEL_CATALOG, reader: createTelemetryPerformanceCatalogReader(REVIEWED_MODEL_CATALOG) };
}
