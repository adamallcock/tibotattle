export type DecimalString = string;
export type PricingCoverageStatus =
  | "fully_priced"
  | "partially_priced"
  | "unpriced";
export type PricingComponentStatus = "priced" | "unpriced" | "unavailable";

export interface AccountingWarning {
  code: string;
  message: string;
  metadata: Readonly<Record<string, unknown>>;
}

export interface PriceComponent {
  usage_component: string;
  unit: string;
  price: {
    amount: DecimalString;
    currency: "USD";
    per: DecimalString;
  };
  conditions?: Readonly<Record<string, DecimalString>>;
}

export interface PriceCard {
  schema_version: string;
  id: string;
  provider: string;
  model: string;
  aliases?: readonly string[];
  service_tier?: string;
  region?: string;
  effective?: {
    /** Inclusive UTC day or canonical UTC instant. */
    from?: string;
    /** Inclusive UTC day or canonical UTC instant. */
    to?: string;
  };
  components: readonly PriceComponent[];
  source: Readonly<Record<string, unknown>>;
  metadata?: Readonly<Record<string, unknown>>;
  surface?: string;
  pricing_period?: string;
}

export interface PriceRegistryManifest {
  version: string;
  sha256: string | null;
  observedAt: string | null;
  priceBasis: string;
  historicalDefault: string;
  sources: readonly Readonly<Record<string, unknown>>[];
  catalogManifest?: CatalogManifestStamp;
}

export interface OfficialPriceRegistryManifest extends PriceRegistryManifest {
  sha256: string;
  observedAt: string;
}

/** The signed catalog manifest a catalog price registry was projected from. */
export interface CatalogManifestStamp {
  version: number;
  digest: string;
}

export interface CatalogPriceRegistryManifest extends OfficialPriceRegistryManifest {
  catalogManifest: CatalogManifestStamp;
}

export interface UsageComponentResult {
  name: string;
  pricedAs: string | null;
  quantity: DecimalString | null;
  unit: string;
  pricingStatus: PricingComponentStatus;
  unitPriceUsd: DecimalString | null;
  costUsd: DecimalString | null;
  priceCardId: string | null;
  reasonCode?: string;
  metadata?: Readonly<Record<string, unknown>>;
}

export interface PriceCardBreakdown {
  priceCardId: string;
  events: number;
  costUsd: DecimalString;
}

export interface PriceUsageResult {
  schemaVersion: string;
  basis: string;
  provider: string;
  model: string;
  surface: string;
  pricingContext: {
    serviceTier: string;
    tierSource: string;
    pricedAt: string | null;
    region: string | null;
    priceEpochBasis: string;
    historicalPriceReasonCode?: string;
  };
  coverageStatus: PricingCoverageStatus;
  coverageCounts: {
    pricedComponents: number;
    unpricedComponents: number;
    unavailableComponents: number;
  };
  totalUsd: DecimalString;
  components: UsageComponentResult[];
  selectedPriceCardId: string | null;
  selectedPriceCardIds: string[];
  priceCardBreakdown: PriceCardBreakdown[];
  warnings: {
    coverage: AccountingWarning[];
    informational: AccountingWarning[];
  };
  ledger: unknown;
  methodVersion?: string;
  registry?: PriceRegistryManifest;
}

export interface AggregateCostResult {
  schemaVersion: string;
  basis: string;
  eventCount: number;
  coverageStatus: PricingCoverageStatus;
  coverageCounts: {
    fullyPriced: number;
    partiallyPriced: number;
    unpriced: number;
    pricedComponents: number;
    unpricedComponents: number;
    unavailableComponents: number;
  };
  totalUsd: DecimalString;
  selectedPriceCardIds: string[];
  priceCardBreakdown: PriceCardBreakdown[];
  warnings: {
    coverage: AccountingWarning[];
    informational: AccountingWarning[];
  };
  ledger: unknown;
  methodVersion?: string;
  registry?: PriceRegistryManifest;
}

export interface NormalizedUsageEvent {
  provider: string;
  model: string;
  surface?: string;
  serviceTier?: string | null;
  apiTier?: string | null;
  pricedAt?: string | Date | null;
  timestamp?: string | Date | null;
  region?: string | null;
  totalInputTokens?: string | number | null;
  /** Request context for rate selection when it differs from billed input quantities. */
  totalInputContextTokens?: string | number | null;
  /** OpenAI cache writes use disjoint 30-minute (inputCacheWriteTokens) and 12-hour
   * (inputCacheWrite12hTokens) counts where the selected card supports both. */
  components?: Readonly<
    Record<string, string | number | null | undefined>
  >;
  componentAvailability?: Readonly<Record<string, boolean | null | undefined>>;
  billableToolUnits?: readonly {
    provider?: string;
    name?: string;
    component?: string;
    quantity: string | number;
    unit?: string;
    billingSource?: string;
    toolName?: string;
  }[];
}

export interface PricingContext {
  surface?: string;
  serviceTier?: string | null;
  apiTier?: string | null;
  pricedAt?: string | Date | null;
  timestamp?: string | Date | null;
  region?: string | null;
  totalInputTokens?: string | number | null;
  totalInputContextTokens?: string | number | null;
  priceEpochBasis?: string;
  historicalPriceReasonCode?: string;
}

export interface PriceUsageOptions {
  priceCards?: readonly PriceCard[];
  pricingContext?: PricingContext;
}

export const OPENAI_PRICE_EVIDENCE_START_DATE: string;
export const APP_OFFICIAL_PRICE_CARDS: readonly PriceCard[];
export const APP_PRICE_REGISTRY_MANIFEST: OfficialPriceRegistryManifest;

export function addUsdStrings(...values: Array<string | number>): DecimalString;
export function priceUsageEvent(
  event: NormalizedUsageEvent,
  options?: PriceUsageOptions,
): PriceUsageResult;

export interface CodexUsageEvent {
  model: string;
  timestamp?: string | Date | null;
  totalInputContextTokens?: string | number | null;
  components?: NormalizedUsageEvent["components"];
  componentAvailability?: NormalizedUsageEvent["componentAvailability"];
  raw?: Readonly<Record<string, unknown>>;
  rawAvailability?: Readonly<Record<string, boolean | null | undefined>>;
}

export interface ClaudeUsageRecord {
  eventTime?: string | Date | null;
  modelId: string;
  modelRecognition: string;
  totalInputContextTokens?: string | number | null;
  components?: Readonly<Record<string, string | number | null | undefined>>;
}

export type LocalPriceRegistrySchemaVersion = "local-price-registry-v1";

export interface CompiledLocalPriceRegistry {
  readonly schemaVersion: LocalPriceRegistrySchemaVersion;
  readonly kind: "compiled";
  readonly priceCards: readonly PriceCard[];
  readonly manifest: OfficialPriceRegistryManifest;
}

export interface CatalogLocalPriceRegistry {
  readonly schemaVersion: LocalPriceRegistrySchemaVersion;
  readonly kind: "catalog_manifest";
  readonly priceCards: readonly PriceCard[];
  readonly manifest: Readonly<CatalogPriceRegistryManifest>;
}

/** Only values returned by this package are accepted; copies are refused. */
export type LocalPriceRegistry = CompiledLocalPriceRegistry | CatalogLocalPriceRegistry;

export const LOCAL_PRICE_REGISTRY_SCHEMA_VERSION: LocalPriceRegistrySchemaVersion;
export const COMPILED_LOCAL_PRICE_REGISTRY: CompiledLocalPriceRegistry;
export function createLocalPriceRegistry(input: {
  priceCards: readonly PriceCard[];
  manifest: CatalogPriceRegistryManifest;
}): CatalogLocalPriceRegistry;

export interface LocalPricingOptions {
  priceCards?: readonly PriceCard[] | null;
  /** Mutually exclusive with priceCards. */
  registry?: LocalPriceRegistry | null;
  priceEpochBasis?: "event_time" | "current_price_sensitivity";
  apiServiceTier?: string;
  region?: string | null;
  eventTime?: string | Date | null;
}

export function priceCodexUsageEvent(
  event: CodexUsageEvent,
  options?: LocalPricingOptions,
): PriceUsageResult;
/** Local Claude pricing stays compiled; it takes no catalog registry. */
export function priceClaudeUsageRecord(
  record: ClaudeUsageRecord,
  options?: Omit<LocalPricingOptions, "registry">,
): PriceUsageResult;
export function priceCodexProviderToolUnits(
  serverBillableUnits: Readonly<Record<string, unknown>> | null | undefined,
  options?: Pick<LocalPricingOptions, "priceCards" | "registry" | "priceEpochBasis" | "eventTime">,
): PriceUsageResult;
export function aggregateLocalApiPriceResults(
  results: readonly PriceUsageResult[],
): AggregateCostResult;
export function costWarningCodes(result: PriceUsageResult): string[];
export function apiPriceResolutionSummary(options?: {
  priceCards?: readonly PriceCard[] | null;
  registry?: LocalPriceRegistry | null;
  apiServiceTier?: string;
}): Readonly<Record<string, unknown>>;

export type FastModeModelFamily =
  | "gpt-4.1" | "gpt-4.1-mini" | "gpt-4.1-nano" | "gpt-4o"
  | "gpt-5" | "gpt-5-mini" | "gpt-5.1" | "gpt-5.1-codex" | "gpt-5.2"
  | "gpt-5.4" | "gpt-5.4-mini" | "gpt-5.5"
  | "gpt-5.6-luna" | "gpt-5.6-sol" | "gpt-5.6-terra" | "gpt-6-astra"
  | "gpt-6-sol" | "gpt-6-luna" | "gpt-6.1-sol" | "gpt-6.1-terra"
  | "gpt-6.2-astra" | "gpt-6.2-sol";
export type FastModeModelFamilyKey = FastModeModelFamily | "gpt-6.2-astra-law" | "unsupported";
export type UltrafastModeModelFamily =
  | "gpt-6-astra" | "gpt-6.1-sol"
  | "gpt-6.2-astra:3x" | "gpt-6.2-astra:6x" | "gpt-6.2-sol:3x" | "gpt-6.2-sol:6x";
export type SpeedModeModelFamily = FastModeModelFamily | UltrafastModeModelFamily | "gpt-6.2-astra-law";
export type SpeedModeModelFamilyKey = SpeedModeModelFamily | "unsupported";
export type PremiumSpeedMode = "fast" | "ultrafast";
export type KnownSpeedMode = "standard" | PremiumSpeedMode;
export type ObservedSpeedMode = KnownSpeedMode | "unknown";
export type SpeedModeProvenance =
  | "observed"
  | "declared_codex_config"
  | "assumed_standard_default"
  | "assumed_fast_scenario"
  | "inferred"
  | "unknown";

export interface CodexSpeedModeDeclaration {
  provenance: "declared_codex_config";
  source: "codex_config_service_tier_key";
  retainedKeys: readonly ["service_tier"];
  appliesTo: string;
  neverBackfillsHistory: true;
  reason: string;
}

export interface QuotaWeightedApiPriceMetric {
  key: "quotaWeightedApiPriceEquivalentUsd";
  label: string;
  shortLabel: string;
  standardMetricKey: "apiPriceEquivalentUsd";
  standardMetricLabel: string;
  explainer: string;
}

export interface SpeedWeightingCell {
  events: number;
  apiPriceEquivalentUsd: number;
}
export type SpeedWeightingCrossing = Record<
  ObservedSpeedMode,
  Record<SpeedModeModelFamilyKey, SpeedWeightingCell>
>;

export type UnresolvedSpeedScenario =
  | "unresolved_as_standard"
  | "unresolved_as_fast";

export interface QuotaWeightedAccountingSummary {
  metric: QuotaWeightedApiPriceMetric;
  multiplierSource: Readonly<Record<string, string>>;
  assumedMultiplierSource: Readonly<Record<string, string>>;
  declarationSource: CodexSpeedModeDeclaration;
  unresolvedScenario: UnresolvedSpeedScenario;
  standardApiPriceEquivalentUsd: number;
  quotaWeightedApiPriceEquivalentUsd: number | null;
  unweightedUnknownApiPriceEquivalentUsd: number;
  assumedRatioStandardApiPriceEquivalentUsd: number;
  weightingStatus: "complete" | "partial" | "unknown";
  appliedMultipliers: Readonly<Record<string, number>>;
  coverage: {
    totalEvents: number;
    observedEvents: number;
    declaredFromConfigEvents: number;
    assumedEvents: number;
    inferredEvents: number;
    unknownEvents: number;
    observedSharePercent: number | null;
    unknownSharePercent: number | null;
  };
  inference: {
    status: string;
    reasonCode: string | null;
    inferredFastWindows: number;
    appliedToWeighting: false;
    appliedToWeightingReason: string;
  };
}

export interface FastModeCalibrationWindow {
  id?: string | null;
  startAt?: string | null;
  endAt?: string | null;
  apiPriceEquivalentUsd: number;
  knownSpeedFraction?: number | null;
  fastFractionOfKnown?: number | null;
  ultrafastFractionOfKnown?: number | null;
  eligibleTransitions?: number;
  uniqueBoundaries?: number;
  observedSpanPercentagePoints?: number;
  unknownSpeedEvents?: number;
}

export interface FastModeInferenceWindow {
  id: string | null;
  startAt: string | null;
  endAt: string | null;
  mode: "fast" | "standard" | "unknown";
  provenance: "inferred" | "unknown";
  observedToStandardPredictedRatio: number;
  matchedMultiple: number | null;
  reasonCode: string;
  isStandardReference: boolean;
  unknownSpeedEvents: number;
}

export interface FastModeInferenceResult {
  status: "inferred" | "insufficient_signal";
  reasonCode: string | null;
  thresholds: Readonly<Record<string, number>>;
  referenceStandardCapacityUsd: number | null;
  referenceWindowCount: number;
  scoredWindowCount: number;
  inferredFastWindowCount: number;
  inferredFastUnknownSpeedEvents: number;
  windows: readonly FastModeInferenceWindow[];
}

export const FAST_MODE_MULTIPLIER_SOURCE: Readonly<Record<string, string>>;
export const CODEX_SPEED_MODE_OBSERVABILITY: Readonly<{
  recordedEvent: string;
  recordedTurnContext: string;
  observedValues: Readonly<Record<string, string>>;
  firesOn: string;
  sessionBaselineRecorded: false;
  resolution: string;
  unobservedMeans: string;
}>;
export const FAST_MODE_QUOTA_MULTIPLIERS: Readonly<
  Record<FastModeModelFamily, number>
>;
export const FAST_MODE_MODEL_FAMILY_KEYS: readonly FastModeModelFamilyKey[];
export const SPEED_MODE_API_MULTIPLIERS: Readonly<{
  fast: Readonly<Record<FastModeModelFamily, number>>;
  ultrafast: Readonly<Record<UltrafastModeModelFamily, number>>;
}>;
export const SPEED_MODE_MODEL_FAMILY_KEYS: readonly SpeedModeModelFamilyKey[];
export const OBSERVED_SPEED_MODE_KEYS: readonly ObservedSpeedMode[];
export const FAST_MODE_ASSUMED_MULTIPLIER: number;
export const FAST_MODE_ASSUMED_MULTIPLIER_SOURCE: Readonly<Record<string, string>>;
export const SPEED_MODE_PROVENANCE_VALUES: readonly SpeedModeProvenance[];
export const CODEX_SPEED_MODE_DECLARATION: CodexSpeedModeDeclaration;
export const QUOTA_WEIGHTED_API_PRICE_METRIC: QuotaWeightedApiPriceMetric;

export interface FastModePriceEvidence {
  eventTime?: string | null;
  totalInputContextTokens?: number | null;
  standardPriceCardIds?: readonly string[];
}
export type SpeedModePriceEvidence = FastModePriceEvidence;
export function speedModeModelFamilyKey(
  model: unknown, mode: string, evidence?: SpeedModePriceEvidence,
): SpeedModeModelFamilyKey;
export function speedModeApiMultiplier(
  model: unknown, mode: string, evidence?: SpeedModePriceEvidence,
): number | null;
export function deriveSpeedModeApiRatiosFromRegistry(
  mode: PremiumSpeedMode, cards?: readonly PriceCard[],
): Readonly<Record<string, number>>;
export function fastModeModelFamilyKey(
  model: unknown, evidence?: FastModePriceEvidence,
): FastModeModelFamilyKey;
export function fastModeQuotaMultiplier(
  model: unknown, evidence?: FastModePriceEvidence,
): number | null;
export function deriveFastModePriorityRatiosFromRegistry(
  cards?: readonly PriceCard[],
): Readonly<Record<string, number>>;
export function emptySpeedWeightingCrossing(): SpeedWeightingCrossing;
export const DEFAULT_UNRESOLVED_SPEED_SCENARIO: UnresolvedSpeedScenario;
export function resolveEffectiveSpeedMode(input?: {
  observedMode?: string;
  declaredMode?: string;
  unresolvedScenario?: string;
}): { mode: KnownSpeedMode; provenance: SpeedModeProvenance };
export function quotaWeightedApiPriceEquivalent(input?: {
  apiPriceEquivalentUsd?: number;
  model?: string;
  mode?: string;
  eventTime?: string | null;
  totalInputContextTokens?: number | null;
  standardPriceCardIds?: readonly string[];
}): { usd: number | null; multiplier: number | null; status: string };
export function summarizeQuotaWeightedAccounting(input?: {
  speedWeighting?: SpeedWeightingCrossing | null;
  declaredSpeedWeighting?: SpeedWeightingCrossing | null;
  unresolvedScenario?: string;
  inferredFastEvents?: number;
  inference?: FastModeInferenceResult | null;
}): QuotaWeightedAccountingSummary;
export function inferFastModeFromCalibrationWindows(
  windows: readonly FastModeCalibrationWindow[] | null | undefined,
): FastModeInferenceResult;
