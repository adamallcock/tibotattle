import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";

import {
  APP_OFFICIAL_PRICE_CARDS,
  APP_PRICE_REGISTRY_MANIFEST,
  COMPILED_LOCAL_PRICE_REGISTRY,
  LOCAL_PRICE_REGISTRY_SCHEMA_VERSION,
  aggregateLocalApiPriceResults,
  apiPriceResolutionSummary,
  createLocalPriceRegistry,
  priceCodexProviderToolUnits,
  priceCodexUsageEvent,
} from "@app-usagemonitor/accounting";

// Synthetic, content-free inputs only: the compiled registry plus one
// invented model whose card is derived from a compiled card's shape.
const NOVA_MODEL = "gpt-test-catalog-nova";
const NOVA_CARD_ID = "openai-gpt-test-catalog-nova-standard-2026-10-01";
const NOVA_OBSERVED_AT = "2026-10-05T00:00:00Z";
const SYNTHETIC_REGISTRY_SHA256 = createHash("sha256")
  .update("tibotattle-local-price-registry-test-registry-v1")
  .digest("hex");
const SYNTHETIC_CATALOG_DIGEST = createHash("sha256")
  .update("tibotattle-local-price-registry-test-manifest-v1")
  .digest("hex");
const SENTINEL = "Sentinel-Value-7f3a";
const TOKEN_COMPONENTS = Object.freeze([
  "input_uncached_tokens",
  "input_cache_read_tokens",
  "input_cache_write_tokens",
  "output_text_tokens",
  "output_reasoning_tokens",
]);

function novaCard() {
  const base = APP_OFFICIAL_PRICE_CARDS.find((card) => (
    card.model === "gpt-6.1-sol"
    && card.service_tier === "standard"
    && card.metadata?.total_input_context_band === "short"
  ));
  assert.ok(base, "a compiled short-band Standard card shapes the synthetic card");
  const card = structuredClone(base);
  card.id = NOVA_CARD_ID;
  card.model = NOVA_MODEL;
  card.effective = { from: "2026-10-01" };
  card.components = card.components
    .filter((component) => [
      "input_uncached_tokens",
      "input_cache_read_tokens",
      "output_text_tokens",
    ].includes(component.usage_component))
    .map(({ conditions: _conditions, ...component }) => component);
  return card;
}

function catalogManifest(overrides = {}) {
  return {
    ...structuredClone(APP_PRICE_REGISTRY_MANIFEST),
    version: "synthetic-test-registry-v1",
    sha256: SYNTHETIC_REGISTRY_SHA256,
    observedAt: NOVA_OBSERVED_AT,
    catalogManifest: { version: 3, digest: SYNTHETIC_CATALOG_DIGEST },
    ...overrides,
  };
}

function registryInput(overrides = {}) {
  return {
    priceCards: [...structuredClone(APP_OFFICIAL_PRICE_CARDS), novaCard()],
    manifest: catalogManifest(),
    ...overrides,
  };
}

function novaEvent(overrides = {}) {
  return {
    timestamp: "2026-10-02T00:00:00.000Z",
    model: NOVA_MODEL,
    totalInputContextTokens: 1_000,
    components: {
      input_uncached_tokens: 1_000_000,
      input_cache_read_tokens: 1_000_000,
      output_text_tokens: 1_000_000,
    },
    componentAvailability: {
      input_uncached_tokens: true,
      input_cache_read_tokens: true,
      output_text_tokens: true,
    },
    ...overrides,
  };
}

function tokenEvent({ model, timestamp, totalInputContextTokens }) {
  return {
    timestamp,
    model,
    ...(totalInputContextTokens === undefined ? {} : { totalInputContextTokens }),
    components: Object.fromEntries(TOKEN_COMPONENTS.map((name, index) => [name, 100_000 * (index + 1)])),
    componentAvailability: Object.fromEntries(TOKEN_COMPONENTS.map((name) => [name, true])),
  };
}

function probeInstants(card) {
  const instants = new Set(["2026-08-01T12:00:00.000Z"]);
  for (const [edge, boundary] of Object.entries(card.effective ?? {})) {
    if (typeof boundary !== "string") continue;
    const instant = boundary.length === 10
      ? `${boundary}T${edge === "to" ? "23:59:59.999" : "00:00:00.000"}Z`
      : boundary;
    instants.add(instant);
    instants.add(new Date(Date.parse(instant) - 1).toISOString());
    instants.add(new Date(Date.parse(instant) + 1).toISOString());
  }
  return [...instants];
}

function probeContextTotals(card) {
  const totals = new Set([undefined, 1_000]);
  for (const component of card.components) {
    for (const key of ["max_total_input_tokens", "min_total_input_tokens"]) {
      const threshold = component.conditions?.[key];
      if (threshold === undefined) continue;
      totals.add(Number(threshold));
      totals.add(Number(threshold) + 1);
    }
  }
  return [...totals];
}

function assertDeepFrozen(value, label) {
  if (value === null || typeof value !== "object") return;
  assert.equal(Object.isFrozen(value), true, label);
  for (const key of Reflect.ownKeys(value)) assertDeepFrozen(value[key], `${label}.${String(key)}`);
}

test("compiled registry prices every compiled card exactly like the default path", () => {
  assert.equal(LOCAL_PRICE_REGISTRY_SCHEMA_VERSION, "local-price-registry-v1");
  assert.equal(COMPILED_LOCAL_PRICE_REGISTRY.schemaVersion, LOCAL_PRICE_REGISTRY_SCHEMA_VERSION);
  assert.equal(COMPILED_LOCAL_PRICE_REGISTRY.kind, "compiled");
  assert.equal(COMPILED_LOCAL_PRICE_REGISTRY.priceCards, APP_OFFICIAL_PRICE_CARDS);
  assert.equal(COMPILED_LOCAL_PRICE_REGISTRY.manifest, APP_PRICE_REGISTRY_MANIFEST);

  const probes = new Map();
  for (const card of APP_OFFICIAL_PRICE_CARDS) {
    if (card.provider !== "openai" || card.model === "openai-provider-tools") continue;
    for (const model of [card.model, ...(card.aliases ?? [])]) {
      for (const timestamp of probeInstants(card)) {
        for (const totalInputContextTokens of probeContextTotals(card)) {
          const key = JSON.stringify([model, card.service_tier, timestamp, totalInputContextTokens ?? null]);
          probes.set(key, { model, apiServiceTier: card.service_tier, timestamp, totalInputContextTokens });
        }
      }
    }
  }
  let compared = 0;
  let fullyPriced = 0;
  const pricedCardIds = new Set();
  for (const { model, apiServiceTier, timestamp, totalInputContextTokens } of probes.values()) {
    const event = tokenEvent({ model, timestamp, totalInputContextTokens });
    for (const priceEpochBasis of ["event_time", "current_price_sensitivity"]) {
      const expected = priceCodexUsageEvent(event, { apiServiceTier, priceEpochBasis });
      const actual = priceCodexUsageEvent(event, {
        apiServiceTier,
        priceEpochBasis,
        registry: COMPILED_LOCAL_PRICE_REGISTRY,
      });
      assert.deepEqual(actual, expected, `${model}/${apiServiceTier}/${timestamp}/${totalInputContextTokens}`);
      assert.equal(actual.registry, APP_PRICE_REGISTRY_MANIFEST);
      compared += 1;
      if (actual.coverageStatus === "fully_priced") fullyPriced += 1;
      for (const id of actual.selectedPriceCardIds) pricedCardIds.add(id);
    }
  }
  // The comparison is not vacuous: it selects every compiled OpenAI token card.
  const openAiTokenCardIds = APP_OFFICIAL_PRICE_CARDS
    .filter((card) => card.provider === "openai" && card.model !== "openai-provider-tools")
    .map((card) => card.id);
  assert.ok(compared > 1_000, `compared ${compared} probes`);
  assert.ok(fullyPriced > compared / 4, `fully priced ${fullyPriced} of ${compared}`);
  assert.deepEqual(openAiTokenCardIds.filter((id) => !pricedCardIds.has(id)), []);

  const toolCard = APP_OFFICIAL_PRICE_CARDS.find((card) => card.model === "openai-provider-tools");
  for (const eventTime of [...probeInstants(toolCard), null]) {
    for (const priceEpochBasis of ["event_time", "current_price_sensitivity"]) {
      const units = { responses_web_search_call: 3, responses_file_search_call: 2, responses_unknown_tool: 1 };
      assert.deepEqual(
        priceCodexProviderToolUnits(units, { eventTime, priceEpochBasis, registry: COMPILED_LOCAL_PRICE_REGISTRY }),
        priceCodexProviderToolUnits(units, { eventTime, priceEpochBasis }),
      );
    }
  }
  assert.deepEqual(
    apiPriceResolutionSummary({ registry: COMPILED_LOCAL_PRICE_REGISTRY, apiServiceTier: "priority" }),
    apiPriceResolutionSummary({ apiServiceTier: "priority" }),
  );
  assert.equal(apiPriceResolutionSummary({ registry: null }).selectedSource, "app-official-price-registry");
});

test("a catalog registry over the compiled cards changes only the registry stamp", () => {
  const registry = createLocalPriceRegistry({
    priceCards: structuredClone(APP_OFFICIAL_PRICE_CARDS),
    manifest: {
      ...structuredClone(APP_PRICE_REGISTRY_MANIFEST),
      catalogManifest: { version: 2, digest: SYNTHETIC_CATALOG_DIGEST },
    },
  });
  for (const card of APP_OFFICIAL_PRICE_CARDS) {
    if (card.provider !== "openai" || card.model === "openai-provider-tools") continue;
    for (const timestamp of probeInstants(card)) {
      const event = tokenEvent({ model: card.model, timestamp, totalInputContextTokens: 1_000 });
      for (const priceEpochBasis of ["event_time", "current_price_sensitivity"]) {
        const options = { apiServiceTier: card.service_tier, priceEpochBasis };
        const { registry: stamp, ...actual } = priceCodexUsageEvent(event, { ...options, registry });
        const { registry: compiledStamp, ...expected } = priceCodexUsageEvent(event, options);
        assert.deepEqual(actual, expected, `${card.id}/${timestamp}/${priceEpochBasis}`);
        assert.equal(compiledStamp, APP_PRICE_REGISTRY_MANIFEST);
        assert.equal(stamp, registry.manifest);
      }
    }
  }
});

test("catalog registry stamps its manifest and never a null sha", () => {
  const input = registryInput();
  const registry = createLocalPriceRegistry(input);
  assert.equal(registry.schemaVersion, LOCAL_PRICE_REGISTRY_SCHEMA_VERSION);
  assert.equal(registry.kind, "catalog_manifest");
  assert.deepEqual(registry.manifest, input.manifest);
  assert.match(registry.manifest.sha256, /^[0-9a-f]{64}$/u);

  const priced = priceCodexUsageEvent(novaEvent(), { registry });
  assert.equal(priced.registry, registry.manifest);
  assert.deepEqual(priced.registry.catalogManifest, { version: 3, digest: SYNTHETIC_CATALOG_DIGEST });
  assert.notEqual(priced.registry.sha256, null);
  assert.equal(priced.coverageStatus, "fully_priced");
  assert.equal(priced.totalUsd, "12.1");
  assert.deepEqual(priced.selectedPriceCardIds, [NOVA_CARD_ID]);

  // The registry, not the compiled cards, supplies the price: the default
  // path does not know the synthetic model at all.
  const compiled = priceCodexUsageEvent(novaEvent());
  assert.equal(compiled.coverageStatus, "unpriced");
  assert.equal(compiled.totalUsd, "0");
  assert.equal(compiled.registry, APP_PRICE_REGISTRY_MANIFEST);

  const tools = priceCodexProviderToolUnits({ responses_web_search_call: 2 }, {
    registry,
    eventTime: "2026-10-02T00:00:00.000Z",
  });
  assert.equal(tools.registry, registry.manifest);
  assert.equal(tools.coverageStatus, "fully_priced");

  const summary = apiPriceResolutionSummary({ registry });
  assert.equal(summary.selectedSource, "catalog-manifest-price-registry");
  assert.equal(summary.registry, registry.manifest);
  assert.notEqual(summary.registry.sha256, null);

  const aggregate = aggregateLocalApiPriceResults([priced, tools]);
  assert.equal(aggregate.registry, registry.manifest);
  assert.equal(aggregate.totalUsd, "12.12");
});

test("priceCards and registry together are refused; foreign or cloned registries are refused", () => {
  const registry = createLocalPriceRegistry(registryInput());
  const callers = [
    (options) => priceCodexUsageEvent(novaEvent(), options),
    (options) => priceCodexProviderToolUnits({ responses_web_search_call: 1 }, options),
    (options) => apiPriceResolutionSummary(options),
  ];
  for (const call of callers) {
    for (const [priceCards, selected] of [
      [APP_OFFICIAL_PRICE_CARDS, COMPILED_LOCAL_PRICE_REGISTRY],
      [[], registry],
      [registry.priceCards, registry],
    ]) {
      assert.throws(
        () => call({ priceCards, registry: selected }),
        (error) => error instanceof TypeError
          && error.message === "priceCards and registry are mutually exclusive",
      );
    }
    const forgeries = [
      { ...COMPILED_LOCAL_PRICE_REGISTRY },
      { ...registry },
      structuredClone(registry),
      Object.freeze({ ...registry }),
      Object.create(registry),
      {
        schemaVersion: LOCAL_PRICE_REGISTRY_SCHEMA_VERSION,
        kind: "compiled",
        priceCards: APP_OFFICIAL_PRICE_CARDS,
        manifest: APP_PRICE_REGISTRY_MANIFEST,
      },
      true,
      false,
      0,
      "compiled",
      [],
    ];
    for (const forged of forgeries) {
      assert.throws(
        () => call({ registry: forged }),
        (error) => error instanceof TypeError
          && error.message === "registry must come from createLocalPriceRegistry",
      );
    }
    for (const absent of [null, undefined]) {
      assert.doesNotThrow(() => call({ registry: absent }));
    }
  }
});

test("current-price sensitivity uses the registry observation instant", () => {
  const registry = createLocalPriceRegistry(registryInput());
  const current = priceCodexUsageEvent(novaEvent({ timestamp: "2026-07-01T00:00:00.000Z" }), {
    registry,
    priceEpochBasis: "current_price_sensitivity",
  });
  assert.equal(current.pricingContext.pricedAt, "2026-10-05T00:00:00.000Z");
  assert.equal(current.pricingContext.priceEpochBasis, "current_price_sensitivity_at_registry_observation");
  assert.equal(current.coverageStatus, "fully_priced");
  assert.equal(current.totalUsd, "12.1");

  // The same cards observed before the synthetic card took effect leave the
  // current-price view unpriced: the instant is the registry's, not compiled.
  const earlier = createLocalPriceRegistry(registryInput({
    manifest: catalogManifest({ observedAt: "2026-09-30T00:00:00Z" }),
  }));
  const beforeEffective = priceCodexUsageEvent(novaEvent(), {
    registry: earlier,
    priceEpochBasis: "current_price_sensitivity",
  });
  assert.equal(beforeEffective.pricingContext.pricedAt, "2026-09-30T00:00:00.000Z");
  assert.equal(beforeEffective.coverageStatus, "unpriced");
  assert.equal(beforeEffective.totalUsd, "0");

  // Event-time pricing ignores the registry instant.
  const historical = priceCodexUsageEvent(novaEvent(), { registry: earlier });
  assert.equal(historical.pricingContext.pricedAt, "2026-10-02T00:00:00.000Z");
  assert.equal(historical.coverageStatus, "fully_priced");

  const tools = priceCodexProviderToolUnits({ responses_web_search_call: 2 }, {
    registry,
    priceEpochBasis: "current_price_sensitivity",
  });
  assert.equal(tools.pricingContext.pricedAt, "2026-10-05T00:00:00.000Z");

  const compiledCurrent = priceCodexUsageEvent(novaEvent({ model: "gpt-6.1-sol" }), {
    priceEpochBasis: "current_price_sensitivity",
  });
  assert.equal(
    compiledCurrent.pricingContext.pricedAt,
    new Date(APP_PRICE_REGISTRY_MANIFEST.observedAt).toISOString(),
  );
});

test("catalog prices use their own exact tier, component and effective evidence", () => {
  const cards = structuredClone(APP_OFFICIAL_PRICE_CARDS);
  const standard = cards.find((card) => card.model === "gpt-6.3-astra"
    && card.service_tier === "standard" && card.metadata?.total_input_context_band === "short");
  assert.ok(standard);
  standard.id = "synthetic-astra-standard";
  standard.components.find((part) => part.usage_component === "input_uncached_tokens").price.amount = "9";
  standard.components.find((part) => part.usage_component === "input_cache_write_12h_tokens").price.amount = "25";
  const priority = cards.find((card) => card.model === "gpt-6.3-astra"
    && card.service_tier === "priority" && card.metadata?.total_input_context_band === "short");
  assert.ok(priority);
  priority.id = "synthetic-astra-priority";
  priority.components.find((part) => part.usage_component === "input_uncached_tokens").price.amount = "19";
  priority.components.find((part) => part.usage_component === "input_cache_write_12h_tokens").price.amount = "45";
  const registry = createLocalPriceRegistry({
    priceCards: cards,
    manifest: catalogManifest({ observedAt: "2026-12-12T00:00:00Z" }),
  });
  const event = {
    model: "gpt-6.3-astra",
    timestamp: "2026-12-11T00:00:00.000Z",
    totalInputContextTokens: 272_000,
    components: { input_uncached_tokens: 1_000_000, input_cache_write_12h_tokens: 1_000_000 },
  };
  const result = priceCodexUsageEvent(event, { registry });
  assert.equal(result.coverageStatus, "fully_priced");
  assert.equal(result.totalUsd, "34");
  assert.deepEqual(result.selectedPriceCardIds, ["synthetic-astra-standard"]);
  assert.equal(result.components.find((part) => part.name === "input_cache_write_12h_tokens").costUsd, "25");
  assert.equal(priceCodexUsageEvent(event).totalUsd, "28");

  // Fast resolves the updated Priority card, and Batch retains its own rate.
  const fast = priceCodexUsageEvent(event, { registry, apiServiceTier: "fast" });
  assert.equal(fast.totalUsd, "64");
  assert.deepEqual(fast.selectedPriceCardIds, ["synthetic-astra-priority"]);
  assert.equal(priceCodexUsageEvent(event, { apiServiceTier: "fast" }).totalUsd, "56");
  assert.equal(priceCodexUsageEvent(event, { registry, apiServiceTier: "batch" }).totalUsd,
    priceCodexUsageEvent(event, { apiServiceTier: "batch" }).totalUsd);
  const unsupported = priceCodexUsageEvent(event, { registry, apiServiceTier: "flex" });
  assert.equal(unsupported.coverageStatus, "unpriced");
  assert.ok(unsupported.warnings.coverage.some((item) => item.code === "service_tier_exact_card_missing"));

  const missing = structuredClone(cards);
  const missingStandard = missing.find((card) => card.id === standard.id);
  missingStandard.components = missingStandard.components.filter((part) => part.usage_component !== "input_cache_write_12h_tokens");
  const missingRegistry = createLocalPriceRegistry({ priceCards: missing, manifest: catalogManifest() });
  const partial = priceCodexUsageEvent(event, { registry: missingRegistry });
  assert.equal(partial.coverageStatus, "partially_priced");
  assert.equal(partial.totalUsd, "9");
  assert.equal(partial.components.find((part) => part.name === "input_cache_write_12h_tokens").pricingStatus, "unpriced");
  assert.ok(partial.warnings.coverage.some((item) => item.code === "component_price_missing"));
});

test("catalog registries retain precise promotional boundaries and observation-time sensitivity", () => {
  const registry = createLocalPriceRegistry({
    priceCards: structuredClone(APP_OFFICIAL_PRICE_CARDS),
    manifest: catalogManifest({ observedAt: "2027-03-01T08:00:00Z" }),
  });
  const event = {
    model: "gpt-6.2-astra",
    timestamp: "2027-03-01T07:59:59.999Z",
    totalInputContextTokens: 272_000,
    components: { input_uncached_tokens: 100_000 },
  };
  for (const [timestamp, total, period] of [
    ["2026-11-16T23:59:59.999Z", "0", null],
    ["2026-11-17T00:00:00.000Z", "2.4", "promo"],
    ["2027-03-01T07:59:59.999Z", "2.4", "promo"],
    ["2027-03-01T08:00:00.000Z", "4.8", "list"],
    ["2027-03-01T08:00:00.001Z", "4.8", "list"],
  ]) {
    const result = priceCodexUsageEvent({ ...event, timestamp }, { registry, apiServiceTier: "ultrafast" });
    assert.equal(result.totalUsd, total, timestamp);
    assert.equal(result.coverageStatus, period === null ? "unpriced" : "fully_priced", timestamp);
    if (period) assert.ok(result.selectedPriceCardIds[0].includes(period));
  }
  const current = priceCodexUsageEvent(event, {
    registry, apiServiceTier: "ultrafast", priceEpochBasis: "current_price_sensitivity",
  });
  assert.equal(current.pricingContext.pricedAt, "2027-03-01T08:00:00.000Z");
  assert.equal(current.totalUsd, "4.8");
  assert.ok(current.selectedPriceCardIds[0].includes("list"));
});

test("zero usage cannot establish coverage for unknown models, tiers, epochs or input context", () => {
  const registry = createLocalPriceRegistry({
    priceCards: structuredClone(APP_OFFICIAL_PRICE_CARDS),
    manifest: catalogManifest({ observedAt: "2026-12-12T00:00:00Z" }),
  });
  const event = {
    model: "gpt-6.3-astra",
    timestamp: "2026-12-11T00:00:00.000Z",
    totalInputContextTokens: 0,
    components: { input_uncached_tokens: 0, output_text_tokens: 0 },
  };
  for (const priceEpochBasis of ["event_time", "current_price_sensitivity"]) {
    assert.equal(priceCodexUsageEvent(event, { registry, priceEpochBasis }).coverageStatus, "fully_priced");
    for (const [input, options, code] of [
      [{ ...event, model: "gpt-6.3-astra-healthcare" }, {}, "unknown_model"],
      [event, { apiServiceTier: "flex" }, "service_tier_exact_card_missing"],
    ]) {
      const result = priceCodexUsageEvent(input, { registry, priceEpochBasis, ...options });
      assert.equal(result.coverageStatus, "unpriced");
      assert.ok(result.warnings.coverage.some((item) => item.code === code));
    }
  }
  const prior = priceCodexUsageEvent({ ...event, timestamp: "2026-12-10T23:59:59.999Z" }, { registry });
  assert.equal(prior.coverageStatus, "unpriced");
  assert.ok(prior.warnings.coverage.some((item) => item.code === "historical_price_missing"));
  const absentContext = priceCodexUsageEvent({
    ...event, totalInputContextTokens: null, components: { output_text_tokens: 0 },
  }, { registry });
  assert.equal(absentContext.coverageStatus, "unpriced");
  assert.ok(absentContext.warnings.coverage.some((item) => item.code === "total_input_context_missing"));
});

test("registry inputs are frozen copies", () => {
  const input = registryInput();
  const snapshot = structuredClone(input);
  const registry = createLocalPriceRegistry(input);

  assert.notEqual(registry.priceCards, input.priceCards);
  assert.notEqual(registry.manifest, input.manifest);
  assert.equal(Object.isFrozen(input.priceCards), false, "caller inputs are not frozen in place");
  assert.equal(Object.isFrozen(input.manifest), false, "caller inputs are not frozen in place");
  assertDeepFrozen(registry, "registry");
  assertDeepFrozen(COMPILED_LOCAL_PRICE_REGISTRY, "compiled registry");

  const nova = input.priceCards.at(-1);
  nova.components[0].price.amount = "999";
  input.priceCards.push(structuredClone(nova));
  input.manifest.sources[0].url = "https://example.invalid/changed";
  input.manifest.catalogManifest.version = 99;
  input.manifest.observedAt = "2026-12-31T00:00:00Z";
  assert.deepEqual(registry.priceCards, snapshot.priceCards);
  assert.deepEqual(registry.manifest, snapshot.manifest);
  assert.equal(priceCodexUsageEvent(novaEvent(), { registry }).totalUsd, "12.1");

  assert.throws(() => { registry.manifest.catalogManifest.version = 4; }, TypeError);
  assert.throws(() => { registry.priceCards.push(nova); }, TypeError);
  assert.throws(() => { registry.priceCards[0].components[0].price.amount = "0"; }, TypeError);
  assert.throws(() => { registry.kind = "compiled"; }, TypeError);
});

test("createLocalPriceRegistry rejects malformed manifests with no values in messages", () => {
  const card = novaCard();
  const withGetter = structuredClone(card);
  Object.defineProperty(withGetter, "region", { enumerable: true, get: () => SENTINEL });
  const cyclic = structuredClone(card);
  cyclic.metadata.self = cyclic;
  let deep = { leaf: SENTINEL };
  for (let depth = 0; depth < 40; depth += 1) deep = { deep };
  const sparse = structuredClone(card);
  sparse.components = [card.components[0]];
  sparse.components[2] = card.components[1];
  const labelledArray = structuredClone(card);
  labelledArray.components[SENTINEL] = SENTINEL;
  class SourceRecord {
    constructor() { this.url = SENTINEL; }
  }

  const manifestCases = [
    ["missing key", (manifest) => { delete manifest.historicalDefault; }],
    ["extra key", (manifest) => { manifest[SENTINEL] = SENTINEL; }],
    ["symbol key", (manifest) => { manifest[Symbol(SENTINEL)] = SENTINEL; }],
    ["version grammar", (manifest) => { manifest.version = `${SENTINEL} v1`; }],
    ["version length", (manifest) => { manifest.version = SENTINEL.repeat(10); }],
    ["version type", (manifest) => { manifest.version = 1; }],
    ["priceBasis empty", (manifest) => { manifest.priceBasis = ""; }],
    ["priceBasis grammar", (manifest) => { manifest.priceBasis = `${SENTINEL}\n`; }],
    ["historicalDefault type", (manifest) => { manifest.historicalDefault = null; }],
    ["sha256 uppercase", (manifest) => { manifest.sha256 = manifest.sha256.toUpperCase(); }],
    ["sha256 sentinel", (manifest) => { manifest.sha256 = SENTINEL; }],
    ["sha256 null", (manifest) => { manifest.sha256 = null; }],
    ["observedAt milliseconds", (manifest) => { manifest.observedAt = "2026-10-05T00:00:00.000Z"; }],
    ["observedAt offset", (manifest) => { manifest.observedAt = "2026-10-05T00:00:00+00:00"; }],
    ["observedAt impossible", (manifest) => { manifest.observedAt = "2026-02-30T00:00:00Z"; }],
    ["observedAt sentinel", (manifest) => { manifest.observedAt = SENTINEL; }],
    ["sources empty", (manifest) => { manifest.sources = []; }],
    ["sources too many", (manifest) => {
      manifest.sources = Array.from({ length: 65 }, () => structuredClone(manifest.sources[0]));
    }],
    ["sources not array", (manifest) => { manifest.sources = { 0: manifest.sources[0] }; }],
    ["source not plain", (manifest) => { manifest.sources = [new SourceRecord()]; }],
    ["source array", (manifest) => { manifest.sources = [[SENTINEL]]; }],
    ["source map", (manifest) => { manifest.sources = [new Map([[SENTINEL, SENTINEL]])]; }],
    ["source function", (manifest) => { manifest.sources[0].evidenceVersion = () => SENTINEL; }],
    ["source undefined", (manifest) => { manifest.sources[0].evidenceVersion = undefined; }],
    ["source non-finite", (manifest) => { manifest.sources[0].observedAt = Number.NaN; }],
    ["catalogManifest missing", (manifest) => { delete manifest.catalogManifest; }],
    ["catalogManifest null", (manifest) => { manifest.catalogManifest = null; }],
    ["catalogManifest version zero", (manifest) => { manifest.catalogManifest.version = 0; }],
    ["catalogManifest version too large", (manifest) => { manifest.catalogManifest.version = 2 ** 31; }],
    ["catalogManifest version fraction", (manifest) => { manifest.catalogManifest.version = 2.5; }],
    ["catalogManifest version text", (manifest) => { manifest.catalogManifest.version = "2"; }],
    ["catalogManifest digest", (manifest) => { manifest.catalogManifest.digest = SENTINEL; }],
    ["catalogManifest extra key", (manifest) => { manifest.catalogManifest[SENTINEL] = 1; }],
  ];
  const cardCases = [
    ["cards empty", () => []],
    ["cards not array", () => ({ 0: card })],
    ["cards too many", () => Array.from({ length: 4097 }, () => card)],
    ["card not plain", () => [new SourceRecord()]],
    ["card array", () => [[SENTINEL]]],
    ...["id", "provider", "model", "service_tier"].flatMap((key) => [
      [`card ${key} missing`, () => { const bad = structuredClone(card); delete bad[key]; return [bad]; }],
      [`card ${key} empty`, () => [{ ...structuredClone(card), [key]: "" }]],
      [`card ${key} type`, () => [{ ...structuredClone(card), [key]: 7 }]],
    ]),
    ["card getter", () => [withGetter]],
    ["card cycle", () => [cyclic]],
    ["card depth", () => [{ ...structuredClone(card), metadata: deep }]],
    ["card sparse array", () => [sparse]],
    ["card array with a named property", () => [labelledArray]],
    ["card function", () => [{ ...structuredClone(card), metadata: { note: () => SENTINEL } }]],
    ["card symbol value", () => [{ ...structuredClone(card), metadata: { note: Symbol(SENTINEL) } }]],
    ["card bigint", () => [{ ...structuredClone(card), metadata: { note: 1n } }]],
    ["card date", () => [{ ...structuredClone(card), metadata: { note: new Date(0) } }]],
    ["card infinity", () => [{ ...structuredClone(card), metadata: { note: Number.POSITIVE_INFINITY } }]],
  ];
  const inputCases = [
    ["input null", () => null],
    ["input array", () => [registryInput().priceCards, registryInput().manifest]],
    ["input extra key", () => ({ ...registryInput(), [SENTINEL]: SENTINEL })],
    ["input missing manifest", () => ({ priceCards: registryInput().priceCards })],
  ];

  const assertRefused = (name, input) => {
    assert.throws(
      () => createLocalPriceRegistry(input),
      (error) => {
        assert.ok(error instanceof TypeError, name);
        assert.match(error.message, /^(?:registry |createLocalPriceRegistry )/u, name);
        assert.equal(error.message.includes(SENTINEL), false, `${name}: message carries a value`);
        return true;
      },
      name,
    );
  };
  for (const [name, mutate] of manifestCases) {
    const manifest = catalogManifest();
    mutate(manifest);
    assertRefused(name, { priceCards: [card], manifest });
  }
  for (const [name, priceCards] of cardCases) {
    assertRefused(name, { priceCards: priceCards(), manifest: catalogManifest() });
  }
  for (const [name, input] of inputCases) assertRefused(name, input());

  // The bounds themselves are accepted.
  for (const version of [1, 2 ** 31 - 1]) {
    assert.doesNotThrow(() => createLocalPriceRegistry({
      priceCards: [card],
      manifest: catalogManifest({ catalogManifest: { version, digest: SYNTHETIC_CATALOG_DIGEST } }),
    }));
  }
  const maximal = catalogManifest();
  maximal.sources = Array.from({ length: 64 }, () => structuredClone(maximal.sources[0]));
  assert.doesNotThrow(() => createLocalPriceRegistry({
    priceCards: Array.from({ length: 4096 }, () => card),
    manifest: maximal,
  }));
  const nullPrototype = Object.assign(Object.create(null), catalogManifest());
  assert.doesNotThrow(() => createLocalPriceRegistry({ priceCards: [card], manifest: nullPrototype }));
});
