import { describe, expect, it } from "vitest";
import {
  APP_OFFICIAL_PRICE_CARDS,
  priceCodexUsageEvent,
  quotaWeightedApiPriceEquivalent,
  resolveEffectiveSpeedMode,
  type SpeedModeProvenance,
} from "@app-usagemonitor/accounting";
import {
  priceTelemetryUsageEvent,
  SERVER_PRICING_METHOD_VERSION,
} from "../src/server-pricing";
import {
  validateTelemetryContribution,
  type TelemetryUsageEvent,
} from "../src/telemetry-validation";
import parityFixture from "../../../packages/accounting/test/fixtures/accounting-parity-v0.1.json";

function fixture(overrides: Partial<TelemetryUsageEvent> = {}): TelemetryUsageEvent {
  return {
    schemaVersion: "usage-event-v0.1",
    eventTime: "2026-08-01T13:47:00.000Z",
    provider: "openai_codex",
    modelId: "gpt-5.6-sol",
    modelRecognition: "recognized",
    modelFingerprint: null,
    billingSurface: "chatgpt_subscription",
    speedMode: "fast",
    apiServiceTier: "priority",
    reasoningEffort: "xhigh",
    components: {
      inputUncachedTokens: 100,
      inputCacheReadTokens: 900,
      inputCacheWriteTokens: 0,
      inputCacheWrite5mTokens: null,
      inputCacheWrite1hTokens: null,
      outputTextTokens: 50,
      outputReasoningTokens: 25,
      outputCombinedTokens: null,
    },
    totalInputContextTokens: 1000,
    surface: "local_interactive_unclassified",
    agentScope: "root",
    lineageDisposition: "standalone",
    toolClassCounts: {
      webSearch: 0,
      fileSearch: 0,
      codeInterpreter: 0,
      hostedShell: 0,
      computerUse: 0,
      mcp: 0,
      applyPatch: 0,
      localShell: 0,
      subagent: 0,
      toolGateway: 0,
      other: 0,
      unknown: 0,
    },
    outcome: "completed",
    eventId: `event:v2:${"a".repeat(64)}`,
    accounting: {
      estimatedApiCostUsd: "99999999.000000",
      pricingCoveragePercent: 0,
      unknownBillableUnits: 999999999,
      priceBasis: "current_api_prices",
    },
    ...overrides,
  };
}

// Exercise the pricing kernel independently of the contribution fixture's
// literal type. Ingestibility is established separately through the closed
// shared catalog, not by this test-only cast.
function registryModelPricingFixture(
  modelId: string,
  overrides: Omit<Partial<TelemetryUsageEvent>, "modelId"> = {},
): TelemetryUsageEvent {
  return { ...fixture(overrides), modelId } as TelemetryUsageEvent;
}

interface PriceCardValidity {
  effective: { from?: string; to?: string };
  vendorEffectiveFrom: string | null;
  vendorEffectiveTo: string | null;
}

// Reads the registry's own validity window for a selected card so a pricing
// test can prove the card legitimately covers the event instant it priced,
// rather than trusting a card id string alone.
function priceCardValidity(cardId: string): PriceCardValidity {
  const card = APP_OFFICIAL_PRICE_CARDS.find((entry) => entry.id === cardId);
  if (!card) throw new Error(`price card ${cardId} is absent from the registry`);
  const provenance = (card.metadata?.provenance ?? {}) as {
    vendor_effective_from?: string | null;
    vendor_effective_to?: string | null;
  };
  return {
    effective: { ...(card.effective ?? {}) },
    vendorEffectiveFrom: provenance.vendor_effective_from ?? null,
    vendorEffectiveTo: provenance.vendor_effective_to ?? null,
  };
}

function validateIngestibleEvent(event: TelemetryUsageEvent): TelemetryUsageEvent {
  // The envelope window is derived from the event's own instant so parity
  // fixtures may pin event times in any price epoch (e.g. after the Sol
  // 2026-08-21 repricing) without failing covered-window validation.
  const eventMs = Date.parse(event.eventTime);
  const contribution = validateTelemetryContribution({
    schemaVersion: "telemetry-contribution-v0.1",
    synthetic: false,
    createdAt: new Date(eventMs + 3 * 60 * 1000).toISOString(),
    coveredAt: {
      startAt: new Date(eventMs - 7 * 60 * 1000).toISOString(),
      endAt: new Date(eventMs + 3 * 60 * 1000).toISOString(),
    },
    clientPlatform: "macos",
    providerPolicyEpoch: event.provider === "anthropic_claude_code"
      ? "anthropic_unknown"
      : "openai_agentic_pool_2026_07_09",
    usageEvents: [event],
    quotaSnapshots: [],
    activityMarkers: [],
    accounting: {
      estimatedApiCostUsd: event.accounting.estimatedApiCostUsd,
      pricedEventCoveragePercent: event.accounting.pricingCoveragePercent,
      unknownModelEventCount: event.modelId === "unknown" ? 1 : 0,
      unknownBillableUnits: event.accounting.unknownBillableUnits,
      priceBasis: event.accounting.priceBasis,
    },
  });
  return contribution.usageEvents[0]!;
}

describe("server pricing", () => {
  it("prices all eight Astra cards identically through validated telemetry and the local adapter", () => {
    const expected = {
      standard: ["6.99999", "7", "11.50002"],
      batch: ["3.499995", "3.5", "5.75001"],
      flex: ["3.499995", "3.5", "5.75001"],
      priority: ["13.99998", "14", "23.00004"],
    } as const;
    for (const apiServiceTier of ["standard", "batch", "flex", "priority"] as const) {
      for (const [index, totalInputContextTokens] of [271_999, 272_000, 272_001].entries()) {
        const event = validateIngestibleEvent(fixture({
          modelId: "gpt-6-astra", eventTime: "2026-09-03T12:00:00.000Z",
          billingSurface: "openai_api", apiServiceTier, speedMode: "standard",
          totalInputContextTokens, reasoningEffort: "max",
          components: {
            ...fixture().components,
            inputUncachedTokens: totalInputContextTokens - 172_000,
            inputCacheReadTokens: 100_000, inputCacheWriteTokens: 72_000,
            outputTextTokens: 40_000, outputReasoningTokens: 60_000,
          },
        }));
        const worker = priceTelemetryUsageEvent(event);
        const local = priceCodexUsageEvent({
          model: event.modelId, timestamp: event.eventTime,
          totalInputContextTokens, components: event.components,
        }, { apiServiceTier, priceEpochBasis: "event_time" });
        expect(worker.coverageStatus).toBe("fully_priced");
        expect(worker.exactCostUsd).toBe(expected[apiServiceTier][index]);
        expect(worker.exactCostUsd).toBe(local.totalUsd);
        expect(worker.selectedPriceCardIds).toEqual(local.selectedPriceCardIds);
        if (!local.registry) throw new Error("A priced Astra event must include registry provenance");
        expect(worker.registryVersion).toBe(local.registry.version);
        expect(worker.registrySha256).toBe(local.registry.sha256);
      }
    }
  });

  it("prices Sol and Luna through validated client/server contracts at every tier and context boundary", () => {
    const expected = {
      "gpt-6-sol": {
        standard: ["1.399998", "1.4", "2.300004"],
        batch: ["0.699999", "0.7", "1.150002"],
        flex: ["0.699999", "0.7", "1.150002"],
        priority: ["2.799996", "2.8", "4.600008"],
      },
      "gpt-6-luna": {
        standard: ["0.0699999", "0.07", "0.1150002"],
        batch: ["0.03499995", "0.035", "0.0575001"],
        flex: ["0.03499995", "0.035", "0.0575001"],
        priority: ["0.1399998", "0.14", "0.2300004"],
      },
    } as const;
    for (const modelId of ["gpt-6-sol", "gpt-6-luna"] as const) {
      for (const apiServiceTier of ["standard", "batch", "flex", "priority"] as const) {
        for (const [index, totalInputContextTokens] of [271_999, 272_000, 272_001].entries()) {
          const event = validateIngestibleEvent(fixture({
            modelId, eventTime: "2026-09-22T18:00:00.000Z",
            billingSurface: "openai_api", apiServiceTier, speedMode: "standard",
            totalInputContextTokens,
            components: { ...fixture().components,
              inputUncachedTokens: totalInputContextTokens - 172_000,
              inputCacheReadTokens: 100_000, inputCacheWriteTokens: 72_000,
              outputTextTokens: 40_000, outputReasoningTokens: 60_000,
            },
          }));
          const server = priceTelemetryUsageEvent(event);
          const local = priceCodexUsageEvent({ model: modelId, timestamp: event.eventTime,
            totalInputContextTokens, components: event.components,
          }, { apiServiceTier, priceEpochBasis: "event_time" });
          expect(server.coverageStatus).toBe("fully_priced");
          expect(server.exactCostUsd).toBe(expected[modelId][apiServiceTier][index]);
          expect(server.exactCostUsd).toBe(local.totalUsd);
          expect(server.selectedPriceCardIds).toEqual(local.selectedPriceCardIds);
          expect(server.registryVersion).toBe(local.registry?.version);
          expect(server.registrySha256).toBe(local.registry?.sha256);
          expect(priceTelemetryUsageEvent({ ...event, eventTime: "2026-09-21T23:59:59.999Z" }).coverageStatus).toBe("unpriced");
          expect(priceTelemetryUsageEvent({ ...event, totalInputContextTokens: null }).coverageStatus).toBe("unpriced");
        }
      }
    }
  });

  it("uses Astra's API 2x Fast ratio while rejecting missing context and pre-release price epochs", () => {
    const event = validateIngestibleEvent(fixture({
      modelId: "gpt-6-astra", eventTime: "2026-09-03T12:00:00.000Z",
      totalInputContextTokens: 272_000, speedMode: "fast",
      components: { ...fixture().components, inputUncachedTokens: 272_000,
        inputCacheReadTokens: 0, inputCacheWriteTokens: 0,
        outputTextTokens: 0, outputReasoningTokens: 0 },
    }));
    expect(priceTelemetryUsageEvent(event)).toMatchObject({
      exactCostUsd: "5.44", speedMultiplier: 2, coverageStatus: "fully_priced",
    });
    expect(priceTelemetryUsageEvent({ ...event, totalInputContextTokens: null })).toMatchObject({
      coverageStatus: "unpriced", unpricedReasonCodes: ["total_input_context_missing"],
    });
    expect(priceTelemetryUsageEvent({ ...event, eventTime: "2026-09-02T12:00:00.000Z" }).coverageStatus).toBe("unpriced");
  });

  it("prices Sol 6.1 through admitted telemetry at every API tier and both subscription speeds", () => {
    const expected = {
      standard: ["1.389998", "1.39", "2.280004"],
      batch: ["0.694999", "0.695", "1.140002"],
      flex: ["0.694999", "0.695", "1.140002"],
      priority: ["2.779996", "2.78", "4.560008"],
    } as const;
    for (const [index, totalInputContextTokens] of [271_999, 272_000, 272_001].entries()) {
      const baseline = fixture({
        modelId: "gpt-6.1-sol", eventTime: "2026-09-29T00:00:00.000Z", totalInputContextTokens,
        components: { ...fixture().components,
          inputUncachedTokens: totalInputContextTokens - 172_000,
          inputCacheReadTokens: 100_000, inputCacheWriteTokens: 72_000,
          outputTextTokens: 40_000, outputReasoningTokens: 60_000, outputCombinedTokens: null,
        },
      });
      for (const apiServiceTier of ["standard", "batch", "flex", "priority"] as const) {
        const event = validateIngestibleEvent({ ...baseline, billingSurface: "openai_api", apiServiceTier });
        const worker = priceTelemetryUsageEvent(event);
        const local = priceCodexUsageEvent({ model: event.modelId, timestamp: event.eventTime,
          totalInputContextTokens, components: event.components,
        }, { apiServiceTier, priceEpochBasis: "event_time" });
        expect(worker).toMatchObject({ exactCostUsd: expected[apiServiceTier][index],
          coverageStatus: "fully_priced", coveragePercent: 100, unknownBillableUnits: 0,
          apiServiceTier, tierBasis: "observed_api_service_tier", speedMultiplier: null,
        });
        expect(worker.exactCostUsd).toBe(local.totalUsd);
        expect(worker.selectedPriceCardIds).toEqual(local.selectedPriceCardIds);
        expect(worker.registrySha256).toBe(local.registry?.sha256);
        expect(priceTelemetryUsageEvent({ ...event, eventTime: "2026-09-28T23:59:59.999Z" }).coverageStatus).toBe("unpriced");
        expect(priceTelemetryUsageEvent({ ...event, totalInputContextTokens: null })).toMatchObject({
          coverageStatus: "unpriced", unpricedReasonCodes: ["total_input_context_missing"],
        });
      }
      for (const speedMode of ["standard", "fast"] as const) {
        const event = validateIngestibleEvent({ ...baseline, billingSurface: "chatgpt_subscription",
          apiServiceTier: "unknown", speedMode });
        const worker = priceTelemetryUsageEvent(event);
        const standard = priceCodexUsageEvent({ model: event.modelId, timestamp: event.eventTime,
          totalInputContextTokens, components: event.components,
        }, { apiServiceTier: "standard" });
        const local = quotaWeightedApiPriceEquivalent({ apiPriceEquivalentUsd: Number(standard.totalUsd),
          model: event.modelId, mode: speedMode, eventTime: event.eventTime, totalInputContextTokens,
          standardPriceCardIds: standard.selectedPriceCardIds });
        expect(worker.exactCostUsd).toBe(expected[speedMode === "fast" ? "priority" : "standard"][index]);
        expect(Number(worker.exactCostUsd)).toBe(local.usd);
        expect(worker.speedMultiplier).toBe(speedMode === "fast" ? 2 : null);
        expect(worker.selectedPriceCardIds).toEqual(standard.selectedPriceCardIds);
        expect(worker.coverageStatus).toBe("fully_priced");
      }
    }
  });

  it("admits Terra 6.1 and prices its four supported tiers without inferring Ultrafast or pre-launch prices", () => {
    const expected = {
      standard: ["0.694999", "0.695", "1.140002"],
      batch: ["0.3474995", "0.3475", "0.570001"],
      flex: ["0.3474995", "0.3475", "0.570001"],
      priority: ["1.389998", "1.39", "2.280004"],
    } as const;
    for (const [index, totalInputContextTokens] of [271_999, 272_000, 272_001].entries()) {
      const baseline = fixture({ modelId: "gpt-6.1-terra", eventTime: "2026-10-26T00:00:00.000Z",
        totalInputContextTokens, speedMode: "standard", components: { ...fixture().components,
          inputUncachedTokens: totalInputContextTokens - 172_000, inputCacheReadTokens: 100_000,
          inputCacheWriteTokens: 72_000, outputTextTokens: 40_000, outputReasoningTokens: 60_000,
          outputCombinedTokens: null,
        } });
      for (const apiServiceTier of ["standard", "batch", "flex", "priority"] as const) {
        const event = validateIngestibleEvent({ ...baseline, billingSurface: "openai_api", apiServiceTier });
        const worker = priceTelemetryUsageEvent(event);
        const local = priceCodexUsageEvent({ model: event.modelId, timestamp: event.eventTime,
          totalInputContextTokens, components: event.components }, { apiServiceTier, priceEpochBasis: "event_time" });
        expect(worker).toMatchObject({ exactCostUsd: expected[apiServiceTier][index], coverageStatus: "fully_priced",
          coveragePercent: 100, unknownBillableUnits: 0, apiServiceTier, tierBasis: "observed_api_service_tier" });
        expect(worker.exactCostUsd).toBe(local.totalUsd);
        expect(worker.selectedPriceCardIds).toEqual(local.selectedPriceCardIds);
        expect(worker.selectedPriceCardIds.every(id => id.includes("gpt-6.1-terra"))).toBe(true);
        expect(worker.registrySha256).toBe(local.registry?.sha256);
        expect(priceTelemetryUsageEvent({ ...event, eventTime: "2026-10-25T23:59:59.999Z" }).coverageStatus).toBe("unpriced");
        expect(priceTelemetryUsageEvent({ ...event, totalInputContextTokens: null }).coverageStatus).toBe("unpriced");
      }
      for (const speedMode of ["standard", "fast"] as const) {
        const event = validateIngestibleEvent({ ...baseline, billingSurface: "chatgpt_subscription",
          apiServiceTier: "unknown", speedMode });
        expect(priceTelemetryUsageEvent(event)).toMatchObject({
          exactCostUsd: expected[speedMode === "fast" ? "priority" : "standard"][index],
          speedMultiplier: speedMode === "fast" ? 2 : null, coverageStatus: "fully_priced",
        });
      }
      for (const billingSurface of ["chatgpt_subscription", "openai_api"] as const) {
        const event = validateIngestibleEvent({ ...baseline, billingSurface, speedMode: "ultrafast", apiServiceTier: "ultrafast" });
        expect(priceTelemetryUsageEvent(event)).toMatchObject({ costNanousd: 0, coverageStatus: "unpriced", priceBasis: "unpriced" });
      }
    }
  });

  it("prices Astra Ultrafast once at the exact API card for API and subscription surfaces", () => {
    const expected = ["41.99994", "42", "69.00012"];
    for (const [index, totalInputContextTokens] of [271_999, 272_000, 272_001].entries()) {
      for (const billingSurface of ["openai_api", "chatgpt_subscription"] as const) {
        const event = validateIngestibleEvent(fixture({ modelId: "gpt-6-astra", billingSurface,
          eventTime: "2026-09-29T00:00:00.000Z", totalInputContextTokens,
          apiServiceTier: billingSurface === "openai_api" ? "ultrafast" : "unknown", speedMode: "ultrafast",
          components: { ...fixture().components,
            inputUncachedTokens: totalInputContextTokens - 172_000,
            inputCacheReadTokens: 100_000, inputCacheWriteTokens: 72_000,
            outputTextTokens: 40_000, outputReasoningTokens: 60_000, outputCombinedTokens: null,
          },
        }));
        const worker = priceTelemetryUsageEvent(event);
        const local = priceCodexUsageEvent({ model: event.modelId, timestamp: event.eventTime,
          totalInputContextTokens, components: event.components,
        }, { apiServiceTier: "ultrafast", priceEpochBasis: "event_time" });
        const standard = priceCodexUsageEvent({ model: event.modelId, timestamp: event.eventTime,
          totalInputContextTokens, components: event.components,
        }, { apiServiceTier: "standard", priceEpochBasis: "event_time" });
        const weighted = quotaWeightedApiPriceEquivalent({ apiPriceEquivalentUsd: Number(standard.totalUsd),
          model: event.modelId, mode: "ultrafast", eventTime: event.eventTime, totalInputContextTokens,
          standardPriceCardIds: standard.selectedPriceCardIds });
        expect(worker).toMatchObject({ exactCostUsd: expected[index], coverageStatus: "fully_priced",
          coveragePercent: 100, unknownBillableUnits: 0, speedMultiplier: null, apiServiceTier: "ultrafast",
          tierBasis: billingSurface === "openai_api" ? "observed_api_service_tier" : "subscription_speed_exact_ultrafast_card",
          subscriptionSpeedMode: "ultrafast", methodVersion: "server-api-price-equivalent-v0.6" });
        expect(worker.exactCostUsd).toBe(local.totalUsd);
        expect(Number(worker.exactCostUsd)).toBe(weighted.usd);
        expect(weighted.multiplier).toBe(6);
        expect(worker.selectedPriceCardIds).toEqual(local.selectedPriceCardIds);
        expect(worker.selectedPriceCardIds.every((id) => id.includes("ultrafast"))).toBe(true);
        expect(worker.registrySha256).toBe(local.registry?.sha256);
      }
    }
  });

  it.each([
    { modelId: "gpt-6.2-astra" as const, standard: ["5.559992", "5.56", "9.120016"],
      batch: ["2.779996", "2.78", "4.560008"], priority: ["11.119984", "11.12", "18.240032"],
      ultrafast: ["16.679976", "16.68", "27.360048"], list: ["33.359952", "33.36", "54.720096"] },
    { modelId: "gpt-6.2-sol" as const, standard: ["1.389998", "1.39", "2.280004"],
      batch: ["0.694999", "0.695", "1.140002"], priority: ["2.779996", "2.78", "4.560008"],
      ultrafast: ["4.169994", "4.17", "6.840012"], list: ["8.339988", "8.34", "13.680024"] },
  ])("prices admitted $modelId by tier, context, and exact promotion cutover", ({ modelId, list, ...expected }) => {
    for (const [index, totalInputContextTokens] of [271_999, 272_000, 272_001].entries()) {
      const baseline = fixture({ modelId, eventTime: "2026-11-17T00:00:00.000Z", totalInputContextTokens,
        speedMode: "standard", components: { ...fixture().components,
          inputUncachedTokens: totalInputContextTokens - 172_000,
          inputCacheReadTokens: 100_000, inputCacheWriteTokens: 72_000,
          outputTextTokens: 40_000, outputReasoningTokens: 60_000,
        } });
      for (const apiServiceTier of ["standard", "batch", "priority", "ultrafast"] as const) {
        const event = validateIngestibleEvent({ ...baseline, billingSurface: "openai_api", apiServiceTier });
        const price = priceTelemetryUsageEvent(event);
        const local = priceCodexUsageEvent({ model: modelId, timestamp: event.eventTime,
          totalInputContextTokens, components: event.components,
        }, { apiServiceTier, priceEpochBasis: "event_time" });
        expect(price).toMatchObject({ exactCostUsd: expected[apiServiceTier][index], coverageStatus: "fully_priced",
          apiServiceTier, tierBasis: "observed_api_service_tier", selectedPriceCardIds: local.selectedPriceCardIds,
          registrySha256: local.registry?.sha256 });
        expect(priceTelemetryUsageEvent({ ...event, eventTime: "2026-11-16T23:59:59.999Z" }).coverageStatus).toBe("unpriced");
        expect(priceTelemetryUsageEvent({ ...event, totalInputContextTokens: null }).unpricedReasonCodes)
          .toEqual(["total_input_context_missing"]);
      }
      const flex = validateIngestibleEvent({ ...baseline, billingSurface: "openai_api", apiServiceTier: "flex" });
      expect(priceTelemetryUsageEvent(flex)).toMatchObject({ coverageStatus: "unpriced", selectedPriceCardIds: [] });
      for (const billingSurface of ["chatgpt_subscription", "openai_api"] as const) {
        const promo = validateIngestibleEvent({ ...baseline, billingSurface, speedMode: "ultrafast",
          apiServiceTier: billingSurface === "openai_api" ? "ultrafast" : "unknown" });
        expect(priceTelemetryUsageEvent({ ...promo, eventTime: "2027-03-01T07:59:59.999Z" }))
          .toMatchObject({ exactCostUsd: expected.ultrafast[index], speedMultiplier: null });
        expect(priceTelemetryUsageEvent({ ...promo, eventTime: "2027-03-01T08:00:00.000Z" }))
          .toMatchObject({ exactCostUsd: list[index], coverageStatus: "fully_priced", speedMultiplier: null });
      }
      const fast = validateIngestibleEvent({ ...baseline, speedMode: "fast", apiServiceTier: "unknown" });
      expect(priceTelemetryUsageEvent(fast)).toMatchObject({ exactCostUsd: expected.priority[index],
        coverageStatus: "fully_priced", speedMultiplier: 2, tierBasis: "subscription_speed_priority_price_ratio" });
    }
  });

  it("prices only published GPT-6.3 Astra tiers and keeps Healthcare unpriced", () => {
    const instant = "2026-12-11T00:00:00.000Z";
    const baseline = validateIngestibleEvent(fixture({
      modelId: "gpt-6.3-astra", eventTime: instant, reasoningEffort: "ultra",
      billingSurface: "openai_api", speedMode: "standard", apiServiceTier: "standard",
      totalInputContextTokens: 272_000,
    }));
    for (const [context, rates] of [[272_000, ["0.00416", "0.00208", "0.00832"]],
      [272_001, ["0.00682", "0.00341", "0.01364"]]] as const) {
      for (const [index, apiServiceTier] of (["standard", "batch", "priority"] as const).entries()) {
        expect(priceTelemetryUsageEvent({ ...baseline, apiServiceTier, totalInputContextTokens: context }))
          .toMatchObject({ exactCostUsd: rates[index], coverageStatus: "fully_priced" });
      }
      const fast = { ...baseline, billingSurface: "chatgpt_subscription", apiServiceTier: "unknown",
        speedMode: "fast", totalInputContextTokens: context } as const;
      expect(priceTelemetryUsageEvent(fast)).toMatchObject({ exactCostUsd: rates[2],
        coverageStatus: "fully_priced", speedMultiplier: 2, tierBasis: "subscription_speed_priority_price_ratio" });
    }
    for (const apiServiceTier of ["flex", "ultrafast"] as const) {
      expect(priceTelemetryUsageEvent({ ...baseline, apiServiceTier }))
        .toMatchObject({ coverageStatus: "unpriced", selectedPriceCardIds: [] });
    }
    expect(priceTelemetryUsageEvent({ ...baseline, eventTime: "2026-12-10T23:59:59.999Z" }))
      .toMatchObject({ coverageStatus: "unpriced", selectedPriceCardIds: [] });
    const healthcare = validateIngestibleEvent({ ...baseline, modelId: "gpt-6.3-astra-healthcare",
      reasoningEffort: "unknown" });
    expect(priceTelemetryUsageEvent(healthcare)).toMatchObject({ exactCostUsd: "0",
      coverageStatus: "unpriced", selectedPriceCardIds: [] });
  });

  it("prices the exact GPT-6.2 Astra for Law identity only at the reviewed Standard rate", () => {
    const event = validateIngestibleEvent(fixture({ modelId: "gpt-6.2-astra-law", speedMode: "standard",
      eventTime: "2026-11-17T00:00:00.000Z", billingSurface: "openai_api", apiServiceTier: "standard" }));
    const standard = priceTelemetryUsageEvent(event);
    expect(standard).toMatchObject({ exactCostUsd: "0.00416", coverageStatus: "fully_priced" });
    expect(standard.selectedPriceCardIds).toHaveLength(1);
    expect(standard.selectedPriceCardIds[0]).toContain(":gpt-6.2-astra-law:");
    expect(priceTelemetryUsageEvent({ ...event, eventTime: "2026-12-31T23:59:59.999Z" }).exactCostUsd).toBe("0.00416");
    for (const eventTime of ["2026-11-16T23:59:59.999Z", "2027-01-01T00:00:00.000Z"]) {
      expect(priceTelemetryUsageEvent({ ...event, eventTime }).coverageStatus).toBe("unpriced");
    }
    for (const apiServiceTier of ["batch", "flex", "priority", "ultrafast"] as const) {
      expect(priceTelemetryUsageEvent({ ...event, apiServiceTier })).toMatchObject({
        coverageStatus: "unpriced", selectedPriceCardIds: [],
      });
    }
    for (const speedMode of ["fast", "ultrafast"] as const) {
      expect(priceTelemetryUsageEvent({ ...event, billingSurface: "chatgpt_subscription", speedMode })).toMatchObject({
        coverageStatus: "unpriced", selectedPriceCardIds: [], speedMultiplier: null,
      });
    }
  });

  it("keeps unsupported GPT-6.2 prices unpriced when observed units are all zero", () => {
    const baseline = validateIngestibleEvent(fixture({ modelId: "gpt-6.2-sol", speedMode: "standard",
      eventTime: "2026-11-17T00:00:00.000Z", billingSurface: "openai_api", apiServiceTier: "standard",
      components: { ...fixture().components, inputUncachedTokens: 0, inputCacheReadTokens: 0,
        outputTextTokens: 0, outputReasoningTokens: 0 }, totalInputContextTokens: 0 }));
    expect(priceTelemetryUsageEvent(baseline)).toMatchObject({ exactCostUsd: "0", coverageStatus: "fully_priced" });
    for (const event of [
      { ...baseline, eventTime: "2026-11-16T23:59:59.999Z" },
      { ...baseline, apiServiceTier: "flex" as const },
      { ...baseline, modelId: "gpt-6.2-astra-law" as const, eventTime: "2027-01-01T00:00:00.000Z" },
    ]) {
      expect(priceTelemetryUsageEvent(event)).toMatchObject({ coverageStatus: "unpriced", selectedPriceCardIds: [] });
    }
  });

  it("keeps unsupported Ultrafast models, pre-release epochs and unknown contexts unpriced", () => {
    for (const billingSurface of ["openai_api", "chatgpt_subscription"] as const) {
      const baseline = fixture({ billingSurface, modelId: "gpt-6-astra", eventTime: "2026-09-29T00:00:00.000Z",
        speedMode: "ultrafast", apiServiceTier: billingSurface === "openai_api" ? "ultrafast" : "unknown" });
      const unsupported = [
        ...(["gpt-6.1-sol", "gpt-6-sol", "gpt-6-luna", "gpt-5.6-sol"] as const).map((modelId) => ({ ...baseline, modelId })),
        { ...baseline, eventTime: "2026-09-28T23:59:59.999Z" },
        { ...baseline, totalInputContextTokens: null },
      ];
      for (const rawEvent of unsupported) {
        const event = validateIngestibleEvent(rawEvent);
        const worker = priceTelemetryUsageEvent(event);
        const local = priceCodexUsageEvent({ model: event.modelId, timestamp: event.eventTime,
          totalInputContextTokens: event.totalInputContextTokens, components: event.components,
        }, { apiServiceTier: "ultrafast", priceEpochBasis: "event_time" });
        expect(worker).toMatchObject({ exactCostUsd: "0", costNanousd: 0,
          coverageStatus: "unpriced", coveragePercent: 0, priceBasis: "unpriced",
          selectedPriceCardIds: [], speedMultiplier: null, apiServiceTier: "ultrafast" });
        expect(worker.unknownBillableUnits).toBeGreaterThan(0);
        expect(worker.unpricedReasonCodes.length).toBeGreaterThan(0);
        // The server has an explicit context guard; the local kernel may
        // recover input context from known token components when none is supplied.
        if (event.totalInputContextTokens !== null) {
          expect(local.coverageStatus).toBe("unpriced");
          expect(local.selectedPriceCardIds).toEqual([]);
        } else expect(worker.unpricedReasonCodes).toEqual(["total_input_context_missing"]);
      }
    }
    const claude = validateIngestibleEvent(fixture({ provider: "anthropic_claude_code", modelId: "claude-sonnet-4-6",
      eventTime: "2026-09-29T00:00:00.000Z", billingSurface: "claude_subscription", speedMode: "ultrafast",
      apiServiceTier: "unknown", reasoningEffort: "unknown", components: { ...fixture().components,
        inputCacheWrite5mTokens: 0, inputCacheWrite1hTokens: 0,
        outputTextTokens: null, outputReasoningTokens: null, outputCombinedTokens: 75 },
    }));
    expect(priceTelemetryUsageEvent(claude)).toMatchObject({ exactCostUsd: "0", costNanousd: 0,
      coverageStatus: "unpriced", apiServiceTier: "unknown", selectedPriceCardIds: [],
      speedMultiplier: null, unpricedReasonCodes: ["api_service_tier_unavailable"] });
  });

  it("does not turn unsupported zero-token Ultrafast into a fully priced event", () => {
    const baseline = fixture({ eventTime: "2026-09-29T00:00:00.000Z", speedMode: "ultrafast", apiServiceTier: "ultrafast",
      components: { ...fixture().components, inputUncachedTokens: 0, inputCacheReadTokens: 0,
        inputCacheWriteTokens: 0, outputTextTokens: 0, outputReasoningTokens: 0 } });
    for (const billingSurface of ["openai_api", "chatgpt_subscription"] as const) {
      for (const modelId of ["gpt-6.1-sol", "gpt-6-astra"] as const) {
        for (const eventTime of ["2026-09-29T00:00:00.000Z", "2026-09-28T23:59:59.999Z"]) {
          const event = validateIngestibleEvent({ ...baseline, billingSurface, modelId, eventTime });
          const worker = priceTelemetryUsageEvent(event);
          if (modelId === "gpt-6-astra" && eventTime === baseline.eventTime) {
            expect(worker).toMatchObject({ exactCostUsd: "0", coverageStatus: "fully_priced" });
          } else {
            expect(worker).toMatchObject({ exactCostUsd: "0", coverageStatus: "unpriced", coveragePercent: 0,
              selectedPriceCardIds: [], speedMultiplier: null, unpricedReasonCodes: ["service_tier_exact_card_missing"] });
          }
        }
      }
    }
  });

  it("prices every registry Priority model, alias and epoch identically to the local kernel", () => {
    let checked = 0;
    let checkedAstra = 0;
    let checkedTerra = 0;
    let checkedGpt62Astra = 0;
    let checkedGpt62Sol = 0;
    let checkedGpt63Astra = 0;
    for (const card of APP_OFFICIAL_PRICE_CARDS.filter(
      (entry) => entry.provider === "openai" && entry.service_tier === "priority",
    )) {
      const eventTime = `${card.effective?.from ?? card.effective?.to ?? "2026-08-30"}T12:00:00.000Z`;
      const totalInputContextTokens = card.metadata?.total_input_context_band === "long"
        ? Number(card.components[0]?.conditions?.min_total_input_tokens) : 4_000;
      const tokens = Object.fromEntries(card.components
        // The Worker usage envelope carries the generic cache-write count.
        // The separate 12-hour quantity is covered in the accounting tests.
        .filter(({ usage_component }) => usage_component.endsWith("_tokens")
          && usage_component !== "input_cache_write_12h_tokens")
        .map((component) => [component.usage_component, 1_000]));
      for (const modelId of [card.model, ...(card.aliases ?? [])]) {
        const localEvent = { model: modelId, timestamp: eventTime, totalInputContextTokens, components: tokens };
        const standard = priceCodexUsageEvent(localEvent, { apiServiceTier: "standard" });
        const priority = priceCodexUsageEvent(localEvent, { apiServiceTier: "priority" });
        const event = registryModelPricingFixture(modelId, { eventTime, totalInputContextTokens, components: {
          inputUncachedTokens: tokens.input_uncached_tokens ?? 0,
          inputCacheReadTokens: tokens.input_cache_read_tokens ?? 0,
          inputCacheWriteTokens: tokens.input_cache_write_tokens ?? 0,
          inputCacheWrite5mTokens: null,
          inputCacheWrite1hTokens: null,
          outputTextTokens: tokens.output_text_tokens ?? 0,
          outputReasoningTokens: 0,
          outputCombinedTokens: null,
        } });
        const worker = priceTelemetryUsageEvent(event);
        const localWeighted = quotaWeightedApiPriceEquivalent({
          apiPriceEquivalentUsd: Number(standard.totalUsd), model: modelId, mode: "fast",
          eventTime, totalInputContextTokens, standardPriceCardIds: standard.selectedPriceCardIds,
        });
        expect(worker.coverageStatus, card.id).toBe("fully_priced");
        expect(priority.selectedPriceCardIds, card.id).toContain(card.id);
        expect(worker.tierBasis, card.id).toBe("subscription_speed_priority_price_ratio");
        expect(Number(worker.exactCostUsd), `${card.id}/${modelId}`).toBe(Number(priority.totalUsd));
        expect(Number(worker.exactCostUsd), `${card.id}/${modelId}`).toBe(localWeighted.usd);
        checked += 1;
        if (card.model === "gpt-6-astra") checkedAstra += 1;
        if (card.model === "gpt-6.1-terra") checkedTerra += 1;
        if (card.model === "gpt-6.2-astra") checkedGpt62Astra += 1;
        if (card.model === "gpt-6.2-sol") checkedGpt62Sol += 1;
        if (card.model === "gpt-6.3-astra") checkedGpt63Astra += 1;
      }
    }
    expect(checkedAstra).toBe(2);
    expect(checkedTerra).toBe(2);
    expect(checkedGpt62Astra).toBe(2);
    expect(checkedGpt62Sol).toBe(2);
    expect(checkedGpt63Astra).toBe(2);
    expect(checked - checkedAstra - checkedTerra - checkedGpt62Astra - checkedGpt62Sol - checkedGpt63Astra).toBe(32);
    expect(checked).toBe(42);
    const provenance: SpeedModeProvenance = "assumed_fast_scenario";
    expect(resolveEffectiveSpeedMode({ unresolvedScenario: "unresolved_as_fast" }).provenance).toBe(provenance);
  });

  it("discloses missing-model and missing-context Priority assumptions instead of borrowing a prefix rate", () => {
    for (const event of [
      registryModelPricingFixture("gpt-5.5-pro", { components: {
        ...fixture().components, inputCacheReadTokens: 0,
      } }),
      fixture({ modelId: "gpt-5.5", totalInputContextTokens: 272_000 }),
      fixture({ modelId: "gpt-5.6-sol", eventTime: "2026-08-20T23:59:59.999Z", totalInputContextTokens: 272_000 }),
    ]) {
      const result = priceTelemetryUsageEvent(event);
      expect(result.coverageStatus).toBe("fully_priced");
      expect(result.tierBasis).toBe("subscription_speed_assumed_priority_ratio");
      expect(result.speedMultiplier).toBe(2);
      const standard = priceTelemetryUsageEvent({ ...event, speedMode: "standard" });
      expect(Number(result.exactCostUsd)).toBe(Number(standard.exactCostUsd) * 2);
    }
    const missing = priceTelemetryUsageEvent(registryModelPricingFixture("gpt-5.6-sol-wm", { totalInputContextTokens: null }));
    expect(missing.coverageStatus).toBe("unpriced");
    expect(missing.unpricedReasonCodes).toContain("total_input_context_missing");
    expect(SERVER_PRICING_METHOD_VERSION).toBe("server-api-price-equivalent-v0.6");
  });

  it("matches the frozen accounting kernel projection on supported fixtures", () => {
    expect(parityFixture.schemaVersion).toBe("accounting-parity-fixture-v0.1");
    expect(parityFixture.cases).toHaveLength(6);
    for (const item of parityFixture.cases) {
      const event = validateIngestibleEvent(fixture(
        item.workerOverrides as Partial<TelemetryUsageEvent>,
      ));
      const priced = priceTelemetryUsageEvent(event);
      expect({
        exactCostUsd: priced.exactCostUsd,
        costNanousd: priced.costNanousd,
        coverageStatus: priced.coverageStatus,
        unknownBillableUnits: priced.unknownBillableUnits,
        unpricedReasonCodes: priced.unpricedReasonCodes,
        selectedPriceCardIds: priced.selectedPriceCardIds,
      }, item.id).toEqual(item.expected);
    }
  });

  it("projects only redundant OpenAI combined output at the Worker pricing boundary", () => {
    const consistent = fixture({
      components: {
        ...fixture().components,
        outputCombinedTokens: 75,
      },
    });
    const consistentBefore = structuredClone(consistent);
    const withoutAggregate = fixture();
    expect(priceTelemetryUsageEvent(consistent)).toEqual(priceTelemetryUsageEvent(withoutAggregate));
    expect(consistent).toEqual(consistentBefore);

    const zeroCombined = fixture({
      components: {
        ...fixture().components,
        outputTextTokens: 0,
        outputReasoningTokens: 0,
        outputCombinedTokens: 0,
      },
    });
    const zeroWithoutAggregate = fixture({
      components: {
        ...fixture().components,
        outputTextTokens: 0,
        outputReasoningTokens: 0,
        outputCombinedTokens: null,
      },
    });
    expect(priceTelemetryUsageEvent(zeroCombined)).toEqual(priceTelemetryUsageEvent(zeroWithoutAggregate));

    const mismatch = priceTelemetryUsageEvent(fixture({
      components: {
        ...fixture().components,
        outputCombinedTokens: 76,
      },
    }));
    expect(mismatch.coverageStatus).toBe("partially_priced");
    expect(mismatch.unpricedReasonCodes).toContain("unknown_component");

    const missingSplit = priceTelemetryUsageEvent(fixture({
      components: {
        ...fixture().components,
        outputReasoningTokens: null,
        outputCombinedTokens: 50,
      },
    }));
    expect(missingSplit.coverageStatus).toBe("partially_priced");
    expect(missingSplit.unpricedReasonCodes).toContain("unknown_component");
    expect(missingSplit.unknownBillableUnits).toBe(50);

    const anthropic = validateIngestibleEvent(fixture({
      provider: "anthropic_claude_code",
      modelId: "claude-sonnet-4-6",
      billingSurface: "claude_subscription",
      speedMode: "standard",
      apiServiceTier: "unknown",
      reasoningEffort: "unknown",
      components: {
        inputUncachedTokens: 100,
        inputCacheReadTokens: 900,
        inputCacheWriteTokens: 0,
        inputCacheWrite5mTokens: 0,
        inputCacheWrite1hTokens: 0,
        outputTextTokens: null,
        outputReasoningTokens: null,
        outputCombinedTokens: 75,
      },
    }));
    const anthropicBefore = structuredClone(anthropic);
    const anthropicWithCombined = priceTelemetryUsageEvent(anthropic);
    const anthropicWithoutCombined = priceTelemetryUsageEvent({
      ...anthropic,
      components: { ...anthropic.components, outputCombinedTokens: null },
    });
    expect(anthropicWithCombined).toMatchObject({
      exactCostUsd: "0.001695",
      coverageStatus: "fully_priced",
    });
    expect(anthropicWithCombined.exactCostUsd).not.toBe(anthropicWithoutCombined.exactCostUsd);
    expect(anthropic).toEqual(anthropicBefore);
  });

  it("rejects unsupported providers instead of pricing them as Anthropic", () => {
    const knownClaude = validateIngestibleEvent(fixture({
      provider: "anthropic_claude_code",
      modelId: "claude-sonnet-4-6",
      billingSurface: "claude_subscription",
      speedMode: "standard",
      apiServiceTier: "unknown",
      reasoningEffort: "unknown",
      components: {
        inputUncachedTokens: 100,
        inputCacheReadTokens: 900,
        inputCacheWriteTokens: 0,
        inputCacheWrite5mTokens: 0,
        inputCacheWrite1hTokens: 0,
        outputTextTokens: null,
        outputReasoningTokens: null,
        outputCombinedTokens: 75,
      },
    }));
    expect(priceTelemetryUsageEvent(knownClaude)).toMatchObject({
      exactCostUsd: "0.001695",
      coverageStatus: "fully_priced",
    });
    // Stored v1/v1.1 records admit bounded provider tokens, unlike the older
    // fixture validator's enum. Widen only that field at the shared boundary.
    const unsupported = {
      ...knownClaude,
      provider: "other" as TelemetryUsageEvent["provider"],
    };
    expect(priceTelemetryUsageEvent(unsupported)).toMatchObject({
      exactCostUsd: "0",
      costNanousd: 0,
      coveragePercent: 0,
      coverageStatus: "unpriced",
      unpricedReasonCodes: ["unknown_provider"],
      selectedPriceCardIds: [],
      priceBasis: "unpriced",
    });
  });

  it("keeps Anthropic cache writes unpriced when the TTL split is missing", () => {
    const priced = priceTelemetryUsageEvent(validateIngestibleEvent(fixture({
      provider: "anthropic_claude_code",
      modelId: "claude-sonnet-4-6",
      billingSurface: "claude_subscription",
      speedMode: "standard",
      apiServiceTier: "unknown",
      reasoningEffort: "unknown",
      components: {
        inputUncachedTokens: 100,
        inputCacheReadTokens: 900,
        inputCacheWriteTokens: 30,
        inputCacheWrite5mTokens: null,
        inputCacheWrite1hTokens: null,
        outputTextTokens: null,
        outputReasoningTokens: null,
        outputCombinedTokens: 75,
      },
    })));
    expect(priced).toMatchObject({
      exactCostUsd: "0.001695",
      costNanousd: 1_695_000,
      coveragePercent: 97.285,
      coverageStatus: "partially_priced",
      unknownBillableUnits: 30,
      unpricedReasonCodes: [
        "anthropic_cache_write_ttl_split_missing",
        "component_observation_unavailable",
      ],
    });
  });

  it("ignores client cost and prices subscription Fast at the Priority ratio over Standard cards", () => {
    const first = priceTelemetryUsageEvent(fixture());
    const second = priceTelemetryUsageEvent(fixture({
      accounting: {
        estimatedApiCostUsd: "0.000000",
        pricingCoveragePercent: 100,
        unknownBillableUnits: 0,
        priceBasis: "current_api_prices",
      },
    }));

    expect(first).toEqual(second);
    // The Standard-card total (0.0032 at the pre-2026-08-21 sol rates) scaled
    // by the published GPT-5.6 Priority/Standard ratio of 2.
    expect(first).toMatchObject({
      exactCostUsd: "0.0064",
      costNanousd: 6_400_000,
      coverageStatus: "fully_priced",
      apiServiceTier: "standard",
      tierBasis: "subscription_speed_priority_price_ratio",
      subscriptionSpeedMode: "fast",
      speedMultiplier: 2,
      methodVersion: SERVER_PRICING_METHOD_VERSION,
    });
    expect(first.selectedPriceCardIds.join(",")).toContain(":standard:");
    expect(first.selectedPriceCardIds.join(",")).not.toContain(":priority:");
    // Standard and unknown speed stay the plain counterfactual with no ratio.
    expect(priceTelemetryUsageEvent(fixture({ speedMode: "standard" }))).toMatchObject({
      exactCostUsd: "0.0032",
      costNanousd: 3_200_000,
      tierBasis: "subscription_standard_counterfactual",
      speedMultiplier: null,
    });
    expect(priceTelemetryUsageEvent(fixture({ speedMode: "unknown" }))).toMatchObject({
      exactCostUsd: "0.0032",
      tierBasis: "subscription_standard_counterfactual",
      speedMultiplier: null,
    });
  });

  it("selects explicit API Flex and Batch while unknown tiers fail closed", () => {
    for (const apiServiceTier of ["flex", "batch"] as const) {
      expect(priceTelemetryUsageEvent(fixture({
        billingSurface: "openai_api",
        apiServiceTier,
        speedMode: "standard",
      }))).toMatchObject({
        exactCostUsd: "0.0016",
        costNanousd: 1_600_000,
        coverageStatus: "fully_priced",
        apiServiceTier,
        tierBasis: "observed_api_service_tier",
        selectedPriceCardIds: [
          `openai:gpt-5.6-sol:${apiServiceTier}:short-through-2026-08-20:official-observed-2026-08-30`,
        ],
      });
    }
    for (const apiServiceTier of ["unknown", "other"] as const) {
      expect(priceTelemetryUsageEvent(fixture({
        billingSurface: "openai_api",
        apiServiceTier,
        speedMode: "standard",
      }))).toMatchObject({
        exactCostUsd: "0",
        coverageStatus: "unpriced",
        apiServiceTier: "unknown",
        tierBasis: "api_service_tier_unavailable",
        unpricedReasonCodes: ["api_service_tier_unavailable"],
      });
    }
  });

  it("uses an explicit API Priority tier only on an API-billed surface", () => {
    const priced = priceTelemetryUsageEvent(fixture({
      billingSurface: "openai_api",
    }));
    expect(priced).toMatchObject({
      exactCostUsd: "0.0064",
      costNanousd: 6_400_000,
      apiServiceTier: "priority",
      tierBasis: "observed_api_service_tier",
    });
    expect(priced.selectedPriceCardIds.join(",")).toContain(":priority:");
  });

  it("retains sub-micro event prices exactly in fixed-scale nanousd", () => {
    const priced = priceTelemetryUsageEvent(fixture({
      modelId: "gpt-5.6-terra",
      components: {
        ...fixture().components,
        inputUncachedTokens: 1,
        inputCacheReadTokens: 0,
        outputTextTokens: 0,
        outputReasoningTokens: 0,
      },
      totalInputContextTokens: 1,
    }));
    expect(priced).toMatchObject({
      exactCostUsd: "0.000004",
      costNanousd: 4_000,
      coverageStatus: "fully_priced",
    });
  });

  it("fails closed before one event can make participant nanousd totals unsafe", () => {
    const priced = priceTelemetryUsageEvent(fixture({
      components: {
        ...fixture().components,
        inputUncachedTokens: 1_000_000_000,
        inputCacheReadTokens: 1_000_000_000,
        outputTextTokens: 1_000_000_000,
        outputReasoningTokens: 1_000_000_000,
      },
      totalInputContextTokens: 1_000_000_000,
    }));
    expect(priced).toMatchObject({
      exactCostUsd: "0",
      costNanousd: 0,
      coverageStatus: "unpriced",
      unpricedReasonCodes: ["event_price_exceeds_safe_participant_aggregate"],
    });
  });

  it("does not price client tool-class counts as provider-billable calls", () => {
    const baseline = priceTelemetryUsageEvent(fixture());
    const withTools = priceTelemetryUsageEvent(fixture({
      toolClassCounts: {
        ...fixture().toolClassCounts,
        webSearch: 1_000_000,
        fileSearch: 1_000_000,
        hostedShell: 1_000_000,
      },
    }));
    expect(withTools.exactCostUsd).toBe(baseline.exactCostUsd);
    expect(withTools.selectedPriceCardIds).toEqual(baseline.selectedPriceCardIds);
  });

  it("switches at exactly 272K context and does not invent Priority long rates", () => {
    const components = {
      ...fixture().components,
      inputUncachedTokens: 1_000_000,
      inputCacheReadTokens: 0,
      outputTextTokens: 1_000_000,
      outputReasoningTokens: 0,
    };
    const short = priceTelemetryUsageEvent(fixture({
      speedMode: "standard",
      components,
      totalInputContextTokens: 271_999,
    }));
    const long = priceTelemetryUsageEvent(fixture({
      speedMode: "standard",
      components,
      totalInputContextTokens: 272_000,
    }));
    const priorityLong = priceTelemetryUsageEvent(fixture({
      billingSurface: "openai_api",
      speedMode: "standard",
      components,
      totalInputContextTokens: 272_000,
    }));

    expect(short.exactCostUsd).toBe("35");
    expect(long.exactCostUsd).toBe("55");
    expect(priorityLong.coverageStatus).toBe("unpriced");
    expect(priorityLong.exactCostUsd).toBe("0");
    expect(priorityLong.selectedPriceCardIds).toEqual([]);
  });

  it("fails closed when a context-sensitive model lacks total input context", () => {
    const priced = priceTelemetryUsageEvent(fixture({
      totalInputContextTokens: null,
    }));
    expect(priced).toMatchObject({
      exactCostUsd: "0",
      costNanousd: 0,
      coveragePercent: 0,
      coverageStatus: "unpriced",
      unpricedReasonCodes: ["total_input_context_missing"],
    });
  });

  it("fails closed for an unknown model without resolving its fingerprint", () => {
    const priced = priceTelemetryUsageEvent(fixture({
      modelId: "unknown",
      modelRecognition: "unrecognized",
      modelFingerprint: `model:v1:${"b".repeat(64)}`,
    }));
    expect(priced.coverageStatus).toBe("unpriced");
    expect(priced.unpricedReasonCodes).toEqual(["unknown_model"]);
    expect(priced.selectedPriceCardIds).toEqual([]);
  });

  it("uses retained telemetry event time and fails closed when it is absent", () => {
    const before = priceTelemetryUsageEvent(fixture({
      eventTime: "2026-07-29T23:59:59.999Z",
      modelId: "gpt-5.6-terra",
    }));
    const after = priceTelemetryUsageEvent(fixture({
      eventTime: "2026-07-30T00:00:00.000Z",
      modelId: "gpt-5.6-terra",
    }));
    const missing = priceTelemetryUsageEvent(fixture({ eventTime: undefined as unknown as string }));

    expect(before.selectedPriceCardIds).toEqual([
      "openai:gpt-5.6-terra:standard:short-through-2026-07-29:official-observed-2026-08-30",
    ]);
    expect(after.selectedPriceCardIds).toEqual([
      "openai:gpt-5.6-terra:standard:short-from-2026-07-30:official-observed-2026-08-30",
    ]);
    expect(before).toMatchObject({
      priceBasis: "historical_api_prices",
      priceEventTime: "2026-07-29T23:59:59.999Z",
    });
    expect(after).toMatchObject({
      priceBasis: "historical_api_prices",
      priceEventTime: "2026-07-30T00:00:00.000Z",
    });
    expect(missing).toMatchObject({
      exactCostUsd: "0",
      coverageStatus: "unpriced",
      priceBasis: "unpriced",
      priceEventTime: null,
      priceEpochBasis: "event_time_when_registry_has_effective_evidence",
      unpricedReasonCodes: ["historical_price_timestamp_missing"],
    });
  });

  it("prices January history from the undated reviewed card", () => {
    const januaryEventTime = "2026-01-15T12:00:00.000Z";
    const priced = priceTelemetryUsageEvent(fixture({
      eventTime: januaryEventTime,
    }));
    expect(priced).toMatchObject({
      // The fast-subscription fixture doubles the January Standard-card total
      // via the GPT-5.6 Priority ratio; the selected card itself stays the
      // pre-repricing Standard card.
      exactCostUsd: "0.0064",
      costNanousd: 6_400_000,
      coveragePercent: 100,
      coverageStatus: "fully_priced",
      selectedPriceCardIds: [
        "openai:gpt-5.6-sol:standard:short-through-2026-08-20:official-observed-2026-08-30",
      ],
      unpricedReasonCodes: [],
      priceBasis: "historical_api_prices",
      priceEventTime: januaryEventTime,
      priceEpochBasis: "event_time_when_registry_has_effective_evidence",
    });
    expect(priced.unpricedReasonCodes).not.toContain("historical_price_missing");
    // Since the 2026-08-21 Sol repricing the selected card closes at the
    // published vendor boundary, but it stays open backwards: the review date
    // is provenance only and never acts as a lower bound on how far back the
    // model rate may be applied, so January history still prices.
    expect(priceCardValidity(priced.selectedPriceCardIds[0]!)).toEqual({
      effective: { to: "2026-08-20" },
      vendorEffectiveFrom: null,
      vendorEffectiveTo: "2026-08-20",
    });
    // The identical event inside the reviewed epoch selects the same card at
    // the same rate: event age alone never changes the pricing outcome.
    const reviewedEpoch = priceTelemetryUsageEvent(fixture({
      eventTime: "2026-07-25T12:05:00.000Z",
    }));
    expect(reviewedEpoch.exactCostUsd).toBe(priced.exactCostUsd);
    expect(reviewedEpoch.selectedPriceCardIds).toEqual(priced.selectedPriceCardIds);
  });

  it("prices January history for a repriced model from its pre-repricing window", () => {
    const priced = priceTelemetryUsageEvent(fixture({
      modelId: "gpt-5.6-terra",
      eventTime: "2026-01-15T12:00:00.000Z",
    }));
    expect(priced).toMatchObject({
      // 0.0016 at the pre-repricing terra Standard rates, doubled by the
      // GPT-5.6 Priority ratio for the fast-subscription fixture.
      exactCostUsd: "0.0032",
      costNanousd: 3_200_000,
      coveragePercent: 100,
      coverageStatus: "fully_priced",
      selectedPriceCardIds: [
        "openai:gpt-5.6-terra:standard:short-through-2026-07-29:official-observed-2026-08-30",
      ],
      unpricedReasonCodes: [],
      priceBasis: "historical_api_prices",
      priceEventTime: "2026-01-15T12:00:00.000Z",
    });
    expect(priced.unpricedReasonCodes).not.toContain("historical_price_missing");
    // The pre-repricing card is closed only at the vendor's published
    // 2026-07-30 change and stays open-ended backwards, so a January instant
    // falls legitimately inside its validity window.
    expect(priceCardValidity(priced.selectedPriceCardIds[0]!)).toEqual({
      effective: { to: "2026-07-29" },
      vendorEffectiveFrom: null,
      vendorEffectiveTo: "2026-07-29",
    });
  });

  it("fails closed for date-only and noncanonical historical instants", () => {
    for (const eventTime of [
      "2026-07-30",
      "2026-07-30T00:00:00Z",
      "2026-07-30T00:00:00.000+00:00",
    ]) {
      const priced = priceTelemetryUsageEvent(fixture({ eventTime }));
      expect(priced.exactCostUsd, eventTime).toBe("0");
      expect(priced.coverageStatus, eventTime).toBe("unpriced");
      expect(priced.selectedPriceCardIds, eventTime).toEqual([]);
      expect(priced.unpricedReasonCodes, eventTime).toEqual([
        "historical_price_timestamp_missing",
      ]);
    }
  });
});
