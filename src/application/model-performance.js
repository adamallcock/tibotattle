import { createParser, createToolFreeParser, createCatalogLocalTimingParser, digest, METHOD, TOOL_FREE_METHOD, MAX_STATE_BYTES, INFERENCE_TIMING_PARSER_VERSION } from '../providers/codex/logs.js';
import { modelPerformanceProjection } from '../reporting/index.js';
export { validModelPerformanceTimeZone, modelPerformanceLabels } from '../reporting/index.js';

// Composition contract: the application selects diagnostic semantics; the
// companion supplies the private local storage adapter.
export function createModelPerformanceContext({ openStore, catalogContext = null }) {
  const extended = catalogContext !== null
    && ['manifest', 'recognition_extension'].includes(catalogContext.equivalence);
  if (extended && (!Number.isSafeInteger(catalogContext.manifestVersion) || catalogContext.manifestVersion < 1)) {
    throw new TypeError('invalid_performance_catalog');
  }
  return {
    parserVersion: INFERENCE_TIMING_PARSER_VERSION,
    open: directory => openStore(directory, { createParser, digest, METHOD, MAX_STATE_BYTES,
      parserVersion: INFERENCE_TIMING_PARSER_VERSION }),
    openSupplement: (directory, correlationKey) => openStore(directory, {
      createParser: createToolFreeParser, digest, METHOD: TOOL_FREE_METHOD, MAX_STATE_BYTES, correlationKey,
      parserVersion: INFERENCE_TIMING_PARSER_VERSION,
    }),
    // The local-only store has independent parser provenance. The frozen
    // sharing stores above retain their original parser and version.
    openCatalogLocal: extended ? (directory, correlationKey) => openStore(directory, {
      createParser: (key, saved, emit) => createCatalogLocalTimingParser(
        key, saved, emit, catalogContext.models.map(model => model.id),
        catalogContext.recognition.recognizedCodexModelId),
      digest, METHOD: 4, MAX_STATE_BYTES: 2 * MAX_STATE_BYTES + 1024, correlationKey,
      catalogIdentity: { version: catalogContext.manifestVersion, digest: catalogContext.manifestDigest },
      parserVersion: INFERENCE_TIMING_PARSER_VERSION + catalogContext.manifestVersion,
    }) : null,
    catalogParserVersion: extended ? INFERENCE_TIMING_PARSER_VERSION + catalogContext.manifestVersion : null,
    catalogModels: catalogContext?.source && catalogContext.source !== 'compiled' ? catalogContext.models : null,
    project: modelPerformanceProjection,
  };
}
