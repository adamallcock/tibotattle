/**
 * TypeScript declarations of catalog-compiled-reference.js (the worker
 * tsconfig is allowJs:false). They declare exactly the module's five runtime
 * exports; the types describe the vendored price-registry.js, model-catalog.js,
 * constants.js and model-catalog-contract.js values at the vendored commit.
 */

type CompiledPriceCard = Readonly<Record<string, unknown>> & {
  readonly id: string;
  readonly provider: string;
  readonly model: string;
  readonly service_tier: string;
};

type CompiledRegistrySource = {
  readonly provider: string;
  readonly url: string;
  readonly observedAt: string;
  readonly evidenceVersion: string;
  readonly evidenceUrls: readonly string[];
  readonly evidenceSha256: string;
};

type CompiledModelEntry = {
  readonly id: string;
  readonly label: string;
  readonly provider: string;
  readonly allowanceTrack: string;
  readonly pricingStatus: string;
  readonly priceModelId: string | null;
};

/** The vendored price-registry.js module (15 exports). */
export declare const compiledPriceRegistry: {
  readonly APP_PRICE_REGISTRY_OBSERVED_AT: string;
  readonly OPENAI_PRICE_EVIDENCE_START_DATE: string;
  readonly APP_PRICE_REGISTRY_VERSION: string;
  readonly OFFICIAL_PRICE_SOURCE_URLS: Readonly<Record<string, string>>;
  readonly OPENAI_LONG_CONTEXT_SOURCE_URLS: readonly string[];
  readonly OPENAI_CODEX_MODEL_SOURCE_URLS: readonly string[];
  readonly NORMALIZED_PRICE_EVIDENCE_ROWS: Readonly<Record<string, unknown>>;
  readonly OPENAI_OFFICIAL_PRICE_CARDS: readonly CompiledPriceCard[];
  readonly ANTHROPIC_OFFICIAL_PRICE_CARDS: readonly CompiledPriceCard[];
  readonly PROVIDER_TOOL_PRICE_CARDS: readonly CompiledPriceCard[];
  readonly APP_OFFICIAL_PRICE_CARDS: readonly CompiledPriceCard[];
  readonly APP_PRICE_REGISTRY_SHA256: string;
  readonly APP_PRICE_REGISTRY_MANIFEST: {
    readonly version: string;
    readonly sha256: string;
    readonly observedAt: string;
    readonly priceBasis: string;
    readonly historicalDefault: string;
    readonly sources: readonly CompiledRegistrySource[];
  };
  readonly validateOfficialPriceRegistry: (cards?: readonly CompiledPriceCard[]) => readonly CompiledPriceCard[];
  readonly priceCardEffectiveBoundary: (card: CompiledPriceCard, edge: "from" | "to") => number;
  readonly priceCardEffectiveRangesOverlap: (left: CompiledPriceCard, right: CompiledPriceCard) => boolean;
  readonly addOfficialPriceRegistry: (resolution: unknown, cards?: readonly CompiledPriceCard[]) => Record<string, unknown>;
};

/** The vendored model-catalog.js module (7 exports). */
export declare const compiledModelCatalog: {
  readonly REVIEWED_MODEL_CATALOG_VERSION: string;
  readonly REVIEWED_MODEL_CATALOG: readonly CompiledModelEntry[];
  readonly REVIEWED_CODEX_MODEL_IDS: readonly string[];
  readonly REVIEWED_CLAUDE_MODEL_IDS: readonly string[];
  readonly reviewedModelIdentity: (value: unknown) => CompiledModelEntry | null;
  readonly codexRequestReasoningEffort: (modelId: unknown, effort: unknown) => string | null;
  readonly codexCacheReasoningConfiguration: (modelId: unknown, effort: unknown) => string | null;
};

/** The vendored constants.js plan roster (the closed v1.x wire). */
export declare const TELEMETRY_PLAN_TYPES: readonly string[];
export declare const TELEMETRY_PLAN_DISPLAY_NAMES: Readonly<Record<string, string>>;

/** The vendored model-catalog-contract.js completeness contract; throws on the first gap. */
export declare function assertReviewedModelCatalogCompleteness(options?: {
  readonly catalog?: readonly CompiledModelEntry[];
}): {
  readonly version: string;
  readonly identityCount: number;
  readonly modelIds: readonly string[];
  readonly identities: readonly Readonly<Record<string, unknown>>[];
};
