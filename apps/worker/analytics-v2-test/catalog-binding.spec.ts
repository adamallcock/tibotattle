import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { describe, expect, it, vi } from "vitest";
import { extensionSuccessor, finalize, payloadDigest, relabelledSuccessor, retractedCompiledCardSuccessor } from "../../../test/helpers/catalog-manifest-fixtures.js";
import { priceUsageEvent } from "@app-usagemonitor/accounting";
import { validateCatalogManifest } from "../src/catalog-manifest";
import { sha256Hex } from "../src/crypto";
import { catalogE2eSequence, CATALOG_E2E_MODEL, CATALOG_E2E_BOUNDARY } from "../scripts/catalog-e2e-fixtures.mjs";

const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const anchor = JSON.parse(await readFile(new URL("../../../config/catalog/published/manifest-0003.payload.json", import.meta.url), "utf8"));
function request(manifest: Record<string, unknown>) {
  const payloadText = JSON.stringify(manifest);
  return { mode: "manifest" as const, manifestVersion: manifest.version as number, manifestDigest: sha(payloadText), payloadText };
}
async function fresh() {
  vi.resetModules();
  return import("../src/analytics-v2/catalog-binding");
}

describe("hosted catalog binding", () => {
  it("reproduces compiled values from the current baseline", async () => {
    const binder = await fresh();
    const identity = await binder.bindAnalyticsV2Catalog(request(anchor));
    expect(identity.manifestVersion).toBe(3);
    expect(binder.analyticsV2CatalogPriceRegistryExports().APP_OFFICIAL_PRICE_CARDS).toEqual(anchor.priceCards);
    expect(binder.analyticsV2CatalogModelCatalogExports().REVIEWED_MODEL_CATALOG).toEqual(
      anchor.models.map(({ hidden: _hidden, ...model }: { hidden: boolean }) => model));
  });

  it("binds new reviewed models with exact matching and carries the identity to a worker", async () => {
    const manifest = await extensionSuccessor(anchor);
    const binder = await fresh();
    const identity = await binder.bindAnalyticsV2Catalog(request(manifest));
    const catalog = binder.analyticsV2CatalogModelCatalogExports();
    expect(catalog.reviewedModelIdentity("gpt-test-catalog-nova")?.id).toBe("gpt-test-catalog-nova");
    expect(catalog.reviewedModelIdentity("GPT-TEST-CATALOG-NOVA")).toBeNull();
    expect(catalog.reviewedModelIdentity("GPT-5.4")?.id).toBe("gpt-5.4");
    expect(identity.manifestVersion).toBe(4);
    const transfer = binder.analyticsV2CatalogTransfer();
    const second = await fresh();
    expect(await second.bindAnalyticsV2CatalogFromTransfer(transfer)).toEqual(identity);
  });

  it("allows reviewed presentation updates and refuses historical price withdrawal", async () => {
    const binder = await fresh();
    const relabelled = relabelledSuccessor(anchor);
    await binder.bindAnalyticsV2Catalog(request(relabelled));
    expect(binder.analyticsV2CatalogModelCatalogExports().reviewedModelIdentity("gpt-5.4")?.label)
      .toBe(relabelled.models.find((model: { id: string }) => model.id === "gpt-5.4").label);
    const next = await fresh();
    await expect(next.bindAnalyticsV2Catalog(request(await retractedCompiledCardSuccessor(anchor)))).rejects.toThrow();
  });

  it("binds a dated replacement and prices the millisecond boundary", async () => {
    const next = structuredClone(anchor);
    next.version = 4;
    next.previousVersion = 3;
    next.previousDigest = payloadDigest(anchor);
    next.projectedFromCommit = null;
    const originals = next.priceCards.filter((card: { provider: string; model: string }) =>
      card.provider === "openai" && card.model === "gpt-5.4-mini");
    for (const original of originals) {
      const before = structuredClone(original);
      const after = structuredClone(original);
      before.id += ":before";
      before.effective = { to: "2026-12-14T23:59:59.999Z" };
      after.id += ":after";
      after.effective = { from: "2026-12-15T00:00:00.000Z" };
      after.components[0].price.amount = String(Number(after.components[0].price.amount) * 2);
      next.priceCards.push(before, after);
      next.retractions.push({ cardId: original.id, inVersion: 4, reason: "superseded", supersededBy: [before.id, after.id] });
    }
    await finalize(next);
    await validateCatalogManifest(next, sha256Hex);
    const binder = await fresh();
    await binder.bindAnalyticsV2Catalog(request(next));
    const cards = binder.analyticsV2CatalogPriceRegistryExports().APP_OFFICIAL_PRICE_CARDS;
    const event = (pricedAt: string) => ({ provider: "openai", model: "gpt-5.4-mini", apiTier: "standard", pricedAt,
      totalInputContextTokens: "1000", components: { inputUncachedTokens: 1000, outputTextTokens: 0 } });
    const options = { priceCards: cards, pricingContext: { priceEpochBasis: "event_time_when_registry_has_effective_evidence" } };
    const old = priceUsageEvent(event("2026-12-14T23:59:59.999Z"), options);
    const updated = priceUsageEvent(event("2026-12-15T00:00:00.000Z"), options);
    expect(old.totalUsd).toEqual(priceUsageEvent(event("2026-12-14T23:59:59.999Z"), { ...options, priceCards: anchor.priceCards }).totalUsd);
    expect(old.totalUsd).toBe("0.00075");
    expect(updated.totalUsd).toBe("0.0015");
    expect(old.selectedPriceCardId).toMatch(/:before$/u);
    expect(updated.selectedPriceCardId).toMatch(/:after$/u);
    const zero = priceUsageEvent({ ...event("2026-12-15T00:00:00.000Z"),
      components: { inputUncachedTokens: 0, outputTextTokens: 0 } }, options);
    expect(zero.totalUsd).toBe("0");
    const unknown = priceUsageEvent({ ...event("2026-12-15T00:00:00.000Z"), model: "gpt-unseen-test",
      components: { inputUncachedTokens: 0, outputTextTokens: 0 } }, options);
    expect(unknown.coverageStatus).toBe("unpriced");
    const invalid = structuredClone(next);
    invalid.priceCards.at(-2).components[0].price.amount = "8";
    const other = await fresh();
    await expect(other.bindAnalyticsV2Catalog(request(invalid))).rejects.toThrow();
  });

  it("refuses tampered payload and attempts to rebind after use", async () => {
    const binder = await fresh();
    await expect(binder.bindAnalyticsV2Catalog({ ...request(anchor), manifestDigest: "0".repeat(64) })).rejects.toThrow();
    binder.analyticsV2CatalogPriceRegistryExports();
    await expect(binder.bindAnalyticsV2Catalog(request(anchor))).rejects.toThrow();
  });

  it("rejects changes to plan authority, unsafe names and tool charges", async () => {
    const badPlan = structuredClone(anchor);
    badPlan.plans[0].label = "New entitlement";
    const badName = await extensionSuccessor(anchor);
    badName.models.at(-1).label = "<script>alert(1)</script>";
    const badTool = structuredClone(anchor);
    badTool.priceCards.find((card: { provider: string; model: string }) =>
      card.provider === "openai" && card.model === "gpt-5.4-mini").components.at(-1).price.amount = "999";
    await finalize(badTool);
    for (const candidate of [badPlan, badName, badTool]) {
      const binder = await fresh();
      await expect(binder.bindAnalyticsV2Catalog(request(candidate))).rejects.toThrow();
    }
  });

  it("binds the complete unpriced, priced, corrected and compiled-price sequence", async () => {
    const { envelopes } = await catalogE2eSequence();
    const price = (cards: readonly Record<string, unknown>[], model: string, pricedAt: string) =>
      priceUsageEvent({ provider: "openai", model, apiTier: "standard", pricedAt,
        totalInputContextTokens: "1000", components: { inputUncachedTokens: 1_000_000, outputTextTokens: 0 } },
      { priceCards: cards, pricingContext: { priceEpochBasis: "event_time_when_registry_has_effective_evidence" } });
    for (const [index, envelope] of envelopes.entries()) {
      const text = Buffer.from(JSON.parse(envelope.envelopeText).payload, "base64url").toString("utf8");
      const binder = await fresh();
      await binder.bindAnalyticsV2Catalog({ mode: "manifest", manifestVersion: envelope.version,
        manifestDigest: envelope.digest, payloadText: text });
      const models = binder.analyticsV2CatalogModelCatalogExports();
      const cards = binder.analyticsV2CatalogPriceRegistryExports().APP_OFFICIAL_PRICE_CARDS;
      if (index === 1) {
        expect(models.reviewedModelIdentity(CATALOG_E2E_MODEL)?.pricingStatus).toBe("unpriced");
        expect(price(cards, CATALOG_E2E_MODEL, CATALOG_E2E_BOUNDARY).coverageStatus).toBe("unpriced");
      }
      if (index === 2) expect(price(cards, CATALOG_E2E_MODEL, CATALOG_E2E_BOUNDARY).totalUsd).toBe("2");
      if (index === 3) {
        expect(price(cards, CATALOG_E2E_MODEL, "2026-12-21T12:00:00.499Z").totalUsd).toBe("2");
        expect(price(cards, CATALOG_E2E_MODEL, CATALOG_E2E_BOUNDARY).totalUsd).toBe("4");
      }
      if (index === 4) expect(price(cards, CATALOG_E2E_MODEL, CATALOG_E2E_BOUNDARY).totalUsd).toBe("3");
      if (index === 5) expect(price(cards, "gpt-5.4-nano", CATALOG_E2E_BOUNDARY).totalUsd).toBe("0.4");
      if (index === 6) expect(price(cards, "gpt-5.4-nano", CATALOG_E2E_BOUNDARY).totalUsd).toBe("0.3");
    }
  });
});
