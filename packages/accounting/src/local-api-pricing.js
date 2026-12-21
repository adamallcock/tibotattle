import { addUsdStrings, aggregateCostResults, priceUsageEvent } from "./cost-ledger.js";
import {
  APP_OFFICIAL_PRICE_CARDS,
  APP_PRICE_REGISTRY_MANIFEST,
  APP_PRICE_REGISTRY_OBSERVED_AT,
} from "./price-registry.js";

export const LOCAL_API_PRICING_METHOD_VERSION = "provider-neutral-api-price-equivalent-v0.3";

const CODEX_TOOL_UNIT_MAPPING = Object.freeze({
  responses_web_search_call: Object.freeze({ name: "web_search_units", unit: "search" }),
  responses_file_search_call: Object.freeze({ name: "file_search_units", unit: "call" }),
});

const UNKNOWN_PROVIDER_TOOL_UNIT = Object.freeze({
  name: "unknown_provider_billable_units",
  unit: "custom",
});

function canonicalEventTime(value) {
  if (typeof value !== "string" || value.length > 32) return null;
  const epoch = Date.parse(value);
  return Number.isFinite(epoch) && new Date(epoch).toISOString() === value
    ? value
    : null;
}

function priceEpoch({ eventTime, priceEpochBasis, registryObservedAt }) {
  if (priceEpochBasis === "event_time") {
    const pricedAt = canonicalEventTime(eventTime);
    return {
      pricedAt,
      priceEpochBasis: "event_time_when_registry_has_effective_evidence",
      historicalPriceReasonCode: pricedAt === null
        ? "historical_price_timestamp_missing"
        : null,
    };
  }
  if (priceEpochBasis !== undefined && priceEpochBasis !== "current_price_sensitivity") {
    throw new TypeError("priceEpochBasis must be event_time or current_price_sensitivity");
  }
  return {
    pricedAt: registryObservedAt,
    priceEpochBasis: "current_price_sensitivity_at_registry_observation",
  };
}

function priceCardsAndManifest(priceCards) {
  if (priceCards !== null && priceCards !== undefined) {
    if (!Array.isArray(priceCards)) throw new TypeError("priceCards must be an array or null");
    return {
      priceCards,
      manifest: {
        version: "caller-provided-price-cards",
        sha256: null,
        observedAt: null,
        priceBasis: "api_price_equivalent_not_subscription_allowance",
        historicalDefault: "caller_declared",
        sources: [],
      },
      registryObservedAt: APP_PRICE_REGISTRY_OBSERVED_AT,
      selectedSource: "caller-provided-price-cards",
    };
  }
  return {
    priceCards: APP_OFFICIAL_PRICE_CARDS,
    manifest: APP_PRICE_REGISTRY_MANIFEST,
    registryObservedAt: APP_PRICE_REGISTRY_OBSERVED_AT,
    selectedSource: "app-official-price-registry",
  };
}

// A local price registry is the one value a caller hands the Codex pricers to
// price with something other than the compiled cards: the compiled registry
// itself, or the active cards and registry identity of a signed catalog
// manifest that the caller has already verified. The package has no crypto,
// so it does not re-derive the registry SHA; it only accepts registries this
// module built (a module-private brand), which keeps a forged or cloned object
// from stamping results with an identity it never proved.
export const LOCAL_PRICE_REGISTRY_SCHEMA_VERSION = "local-price-registry-v1";

const LOCAL_PRICE_REGISTRIES = new WeakSet();
const LOCAL_PRICE_REGISTRY_INPUT_KEYS = Object.freeze(["manifest", "priceCards"]);
const LOCAL_PRICE_REGISTRY_MANIFEST_KEYS = Object.freeze([
  "catalogManifest",
  "historicalDefault",
  "observedAt",
  "priceBasis",
  "sha256",
  "sources",
  "version",
]);
const CATALOG_MANIFEST_STAMP_KEYS = Object.freeze(["digest", "version"]);
const REGISTRY_TEXT_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/u;
const HEX64_PATTERN = /^[0-9a-f]{64}$/u;
const CANONICAL_INSTANT_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/u;
const MAX_REGISTRY_SOURCES = 64;
const MAX_REGISTRY_PRICE_CARDS = 4096;
const MAX_CATALOG_MANIFEST_VERSION = 2 ** 31 - 1;
const MAX_REGISTRY_DATA_DEPTH = 32;
const ARRAY_INDEX_PATTERN = /^(?:0|[1-9]\d*)$/u;
const CARD_IDENTITY_KEYS = Object.freeze(["id", "provider", "model", "service_tier"]);

function isPlainObject(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function isPlainArray(value) {
  return Array.isArray(value) && Object.getPrototypeOf(value) === Array.prototype;
}

function hasExactKeys(value, keys) {
  const own = Reflect.ownKeys(value);
  return own.length === keys.length
    && own.every((key) => typeof key === "string" && keys.includes(key));
}

function isCanonicalInstant(value) {
  if (typeof value !== "string" || !CANONICAL_INSTANT_PATTERN.test(value)) return false;
  const epoch = Date.parse(value);
  return Number.isFinite(epoch) && `${new Date(epoch).toISOString().slice(0, 19)}Z` === value;
}

// Registry inputs must be plain JSON-shaped data: no accessors, class
// instances, functions, symbols, sparse slots, non-finite numbers or cycles.
// Messages name the input, never a value from it.
function assertPlainData(value, label) {
  const validated = new WeakSet();
  const ancestors = new Set();
  const visit = (node, depth) => {
    if (node === null || typeof node === "string" || typeof node === "boolean") return;
    if (typeof node === "number") {
      if (!Number.isFinite(node)) throw new TypeError(`${label} must be plain JSON data`);
      return;
    }
    if (typeof node !== "object" || (!isPlainArray(node) && !isPlainObject(node))) {
      throw new TypeError(`${label} must be plain JSON data`);
    }
    if (validated.has(node)) return;
    if (ancestors.has(node) || depth >= MAX_REGISTRY_DATA_DEPTH) {
      throw new TypeError(`${label} must be plain JSON data`);
    }
    ancestors.add(node);
    const isArray = Array.isArray(node);
    for (const key of Reflect.ownKeys(node)) {
      if (typeof key !== "string") throw new TypeError(`${label} must be plain JSON data`);
      if (isArray && key === "length") continue;
      if (isArray && !ARRAY_INDEX_PATTERN.test(key)) throw new TypeError(`${label} must be plain JSON data`);
      const descriptor = Object.getOwnPropertyDescriptor(node, key);
      if (!descriptor.enumerable || !Object.hasOwn(descriptor, "value")) {
        throw new TypeError(`${label} must be plain JSON data`);
      }
      visit(descriptor.value, depth + 1);
    }
    if (isArray) {
      for (let index = 0; index < node.length; index += 1) {
        if (!Object.hasOwn(node, index)) throw new TypeError(`${label} must be plain JSON data`);
      }
    }
    ancestors.delete(node);
    validated.add(node);
  };
  visit(value, 0);
}

function deepFreeze(value) {
  if (value === null || typeof value !== "object" || Object.isFrozen(value)) return value;
  for (const key of Reflect.ownKeys(value)) deepFreeze(value[key]);
  return Object.freeze(value);
}

function frozenPlainCopy(value) {
  return deepFreeze(structuredClone(value));
}

function validatedRegistryManifest(manifest) {
  if (!isPlainObject(manifest)) throw new TypeError("registry manifest must be a plain object");
  if (!hasExactKeys(manifest, LOCAL_PRICE_REGISTRY_MANIFEST_KEYS)) {
    throw new TypeError("registry manifest must have exactly the reviewed keys");
  }
  // Shape first: no accessor runs and no non-data value is read below.
  assertPlainData(manifest, "registry manifest");
  for (const key of ["version", "priceBasis", "historicalDefault"]) {
    if (typeof manifest[key] !== "string" || !REGISTRY_TEXT_PATTERN.test(manifest[key])) {
      throw new TypeError(`registry manifest ${key} is invalid`);
    }
  }
  if (typeof manifest.sha256 !== "string" || !HEX64_PATTERN.test(manifest.sha256)) {
    throw new TypeError("registry manifest sha256 must be lowercase hex64");
  }
  if (!isCanonicalInstant(manifest.observedAt)) {
    throw new TypeError("registry manifest observedAt must be a canonical UTC instant");
  }
  const { sources } = manifest;
  if (
    !isPlainArray(sources)
    || sources.length < 1
    || sources.length > MAX_REGISTRY_SOURCES
    || !sources.every(isPlainObject)
  ) {
    throw new TypeError(`registry manifest sources must be 1-${MAX_REGISTRY_SOURCES} plain objects`);
  }
  const stamp = manifest.catalogManifest;
  if (
    !isPlainObject(stamp)
    || !hasExactKeys(stamp, CATALOG_MANIFEST_STAMP_KEYS)
    || !Number.isSafeInteger(stamp.version)
    || stamp.version < 1
    || stamp.version > MAX_CATALOG_MANIFEST_VERSION
    || typeof stamp.digest !== "string"
    || !HEX64_PATTERN.test(stamp.digest)
  ) {
    throw new TypeError("registry manifest catalogManifest must be { version, digest }");
  }
  return manifest;
}

function validatedRegistryPriceCards(priceCards) {
  if (
    !isPlainArray(priceCards)
    || priceCards.length < 1
    || priceCards.length > MAX_REGISTRY_PRICE_CARDS
  ) {
    throw new TypeError(`registry priceCards must be 1-${MAX_REGISTRY_PRICE_CARDS} plain objects`);
  }
  assertPlainData(priceCards, "registry priceCards");
  for (const card of priceCards) {
    if (!isPlainObject(card)) throw new TypeError("registry priceCards entries must be plain objects");
    for (const key of CARD_IDENTITY_KEYS) {
      if (typeof card[key] !== "string" || card[key].length === 0) {
        throw new TypeError(`registry priceCards entries must carry a string ${key}`);
      }
    }
  }
  return priceCards;
}

function brandLocalPriceRegistry(registry) {
  LOCAL_PRICE_REGISTRIES.add(registry);
  return registry;
}

export const COMPILED_LOCAL_PRICE_REGISTRY = brandLocalPriceRegistry(Object.freeze({
  schemaVersion: LOCAL_PRICE_REGISTRY_SCHEMA_VERSION,
  kind: "compiled",
  priceCards: APP_OFFICIAL_PRICE_CARDS,
  manifest: APP_PRICE_REGISTRY_MANIFEST,
}));

export function createLocalPriceRegistry(input) {
  if (!isPlainObject(input) || !hasExactKeys(input, LOCAL_PRICE_REGISTRY_INPUT_KEYS)) {
    throw new TypeError("createLocalPriceRegistry requires exactly { priceCards, manifest }");
  }
  const manifest = validatedRegistryManifest(input.manifest);
  const priceCards = validatedRegistryPriceCards(input.priceCards);
  return brandLocalPriceRegistry(Object.freeze({
    schemaVersion: LOCAL_PRICE_REGISTRY_SCHEMA_VERSION,
    kind: "catalog_manifest",
    priceCards: frozenPlainCopy(priceCards),
    manifest: frozenPlainCopy(manifest),
  }));
}

// Codex pricers take either caller cards (stamped as caller-provided, as
// before) or a branded registry, never both. Without either, the compiled
// registry applies exactly as it always has.
function resolveCodexPriceRegistry(priceCards, registry) {
  if (registry === null || registry === undefined) return priceCardsAndManifest(priceCards);
  if (priceCards !== null && priceCards !== undefined) {
    throw new TypeError("priceCards and registry are mutually exclusive");
  }
  if (!LOCAL_PRICE_REGISTRIES.has(registry)) {
    throw new TypeError("registry must come from createLocalPriceRegistry");
  }
  return {
    priceCards: registry.priceCards,
    manifest: registry.manifest,
    registryObservedAt: registry.manifest.observedAt,
    selectedSource: registry.kind === "catalog_manifest"
      ? "catalog-manifest-price-registry"
      : "app-official-price-registry",
  };
}

export function priceCodexUsageEvent(event, {
  priceCards = null,
  registry: priceRegistry = null,
  priceEpochBasis = "event_time",
  apiServiceTier = "standard",
  region = null,
} = {}) {
  if (!event || typeof event !== "object") throw new TypeError("Codex usage event is required");
  const registry = resolveCodexPriceRegistry(priceCards, priceRegistry);
  const epoch = priceEpoch({
    eventTime: event.timestamp,
    priceEpochBasis,
    registryObservedAt: registry.registryObservedAt,
  });
  const rawInputContext = event.rawAvailability === undefined || event.rawAvailability?.input_tokens === true
    ? event.raw?.input_tokens
    : undefined;
  const result = priceUsageEvent({
    provider: "openai",
    model: event.model,
    surface: "openai.responses",
    apiTier: apiServiceTier,
    pricedAt: epoch.pricedAt,
    ...(region ? { region } : {}),
    totalInputContextTokens: event.totalInputContextTokens ?? rawInputContext,
    components: event.components,
    componentAvailability: event.componentAvailability,
  }, {
    priceCards: registry.priceCards,
    pricingContext: {
      priceEpochBasis: epoch.priceEpochBasis,
      ...(epoch.historicalPriceReasonCode ? { historicalPriceReasonCode: epoch.historicalPriceReasonCode } : {}),
    },
  });
  return { ...result, methodVersion: LOCAL_API_PRICING_METHOD_VERSION, registry: registry.manifest };
}

export function priceClaudeUsageRecord(record, {
  priceCards = null,
  priceEpochBasis = "event_time",
  apiServiceTier = "standard",
  region = null,
} = {}) {
  if (!record || typeof record !== "object") throw new TypeError("Claude usage record is required");
  const registry = priceCardsAndManifest(priceCards);
  const epoch = priceEpoch({
    eventTime: record.eventTime,
    priceEpochBasis,
    registryObservedAt: registry.registryObservedAt,
  });
  const components = record.components ?? {};
  const result = priceUsageEvent({
    provider: "anthropic",
    model: record.modelRecognition === "recognized" ? record.modelId : "unknown",
    surface: "anthropic.messages",
    apiTier: apiServiceTier,
    pricedAt: epoch.pricedAt,
    ...(region ? { region } : {}),
    totalInputContextTokens: record.totalInputContextTokens,
    components: {
      inputUncachedTokens: components.inputUncachedTokens,
      inputCacheReadTokens: components.inputCacheReadTokens,
      inputCacheWriteTokens: components.inputCacheWriteTokens,
      inputCacheWrite5mTokens: components.inputCacheWrite5mTokens,
      inputCacheWrite1hTokens: components.inputCacheWrite1hTokens,
      outputCombinedTokens: components.outputCombinedTokens,
    },
  }, {
    priceCards: registry.priceCards,
    pricingContext: {
      priceEpochBasis: epoch.priceEpochBasis,
      ...(epoch.historicalPriceReasonCode ? { historicalPriceReasonCode: epoch.historicalPriceReasonCode } : {}),
    },
  });
  return { ...result, methodVersion: LOCAL_API_PRICING_METHOD_VERSION, registry: registry.manifest };
}

export function codexProviderBillableToolUnits(serverBillableUnits) {
  if (!serverBillableUnits || typeof serverBillableUnits !== "object" || Array.isArray(serverBillableUnits)) {
    return [];
  }
  const units = [];
  let unknownQuantity = 0;
  for (const [providerUnit, rawQuantity] of Object.entries(serverBillableUnits)) {
    const mapping = CODEX_TOOL_UNIT_MAPPING[providerUnit];
    const quantity = Number(rawQuantity);
    if (!Number.isSafeInteger(quantity) || quantity <= 0) continue;
    if (!mapping) {
      unknownQuantity += quantity;
      continue;
    }
    units.push({
      provider: "openai",
      name: mapping.name,
      quantity: String(quantity),
      unit: mapping.unit,
      billingSource: "provider",
      toolName: providerUnit,
    });
  }
  if (unknownQuantity > 0) {
    units.push({
      provider: "openai",
      name: UNKNOWN_PROVIDER_TOOL_UNIT.name,
      quantity: String(unknownQuantity),
      unit: UNKNOWN_PROVIDER_TOOL_UNIT.unit,
      billingSource: "provider",
      // Provider-specific unknown names are deliberately collapsed instead of
      // being retained as an arbitrary metadata channel.
      toolName: UNKNOWN_PROVIDER_TOOL_UNIT.name,
    });
  }
  return units.sort((left, right) => left.name.localeCompare(right.name));
}

export function priceCodexProviderToolUnits(serverBillableUnits, {
  priceCards = null,
  registry: priceRegistry = null,
  priceEpochBasis = "event_time",
  eventTime = null,
} = {}) {
  const registry = resolveCodexPriceRegistry(priceCards, priceRegistry);
  const epoch = priceEpoch({
    eventTime,
    priceEpochBasis,
    registryObservedAt: registry.registryObservedAt,
  });
  const result = priceUsageEvent({
    provider: "openai",
    model: "openai-provider-tools",
    surface: "openai.responses",
    apiTier: "standard",
    pricedAt: epoch.pricedAt,
    components: {},
    billableToolUnits: codexProviderBillableToolUnits(serverBillableUnits),
  }, {
    priceCards: registry.priceCards,
    pricingContext: {
      priceEpochBasis: epoch.priceEpochBasis,
      ...(epoch.historicalPriceReasonCode ? { historicalPriceReasonCode: epoch.historicalPriceReasonCode } : {}),
    },
  });
  return { ...result, methodVersion: LOCAL_API_PRICING_METHOD_VERSION, registry: registry.manifest };
}

export function aggregateLocalApiPriceResults(results) {
  const aggregate = aggregateCostResults(results);
  return {
    ...aggregate,
    methodVersion: LOCAL_API_PRICING_METHOD_VERSION,
    registry: results[0]?.registry ?? APP_PRICE_REGISTRY_MANIFEST,
  };
}

export function summarizeClaudeApiPriceRecords(records, options = {}) {
  if (!Array.isArray(records)) throw new TypeError("Claude usage records must be an array");
  const results = records.map((record) => priceClaudeUsageRecord(record, options));
  const aggregate = aggregateLocalApiPriceResults(results);
  const byModel = {};
  for (let index = 0; index < records.length; index += 1) {
    const record = records[index];
    const priced = results[index];
    const model = record.modelRecognition === "recognized" ? record.modelId : "unknown";
    const summary = byModel[model] ??= {
      events: 0,
      totalUsdExact: "0",
      fullyPricedEvents: 0,
      partiallyPricedEvents: 0,
      unpricedEvents: 0,
    };
    summary.events += 1;
    summary.totalUsdExact = addUsdStrings(summary.totalUsdExact, priced.totalUsd);
    if (priced.coverageStatus === "fully_priced") summary.fullyPricedEvents += 1;
    else if (priced.coverageStatus === "partially_priced") summary.partiallyPricedEvents += 1;
    else summary.unpricedEvents += 1;
  }
  return {
    ...aggregate,
    provider: "anthropic_claude_code",
    byModel,
    assumptions: [
      "Claude combined output is priced at the ordinary output-token rate without inventing text or reasoning shares.",
      "Cache writes are priced only when both five-minute and one-hour quantities are structurally available and reconcile to the aggregate.",
      "Subscription speed is not interpreted as an Anthropic API service tier; Standard API pricing is the default counterfactual.",
    ],
  };
}

export function costWarningCodes(result) {
  return [...new Set([
    ...(result?.warnings?.coverage ?? []).map((warning) => warning.code),
    ...(result?.warnings?.informational ?? []).map((warning) => warning.code),
  ])].sort();
}

export function apiPriceResolutionSummary({
  priceCards = null,
  registry: priceRegistry = null,
  apiServiceTier = "standard",
} = {}) {
  const registry = resolveCodexPriceRegistry(priceCards, priceRegistry);
  return {
    selectedSource: registry.selectedSource,
    methodVersion: LOCAL_API_PRICING_METHOD_VERSION,
    registry: registry.manifest,
    serviceTier: {
      observed: null,
      apiPriceAssumption: apiServiceTier,
      reason: "Subscription logs do not expose an API billing tier; this is an explicit API-price-equivalent counterfactual.",
    },
  };
}
