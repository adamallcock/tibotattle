import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { APP_OFFICIAL_PRICE_CARDS, priceUsageEvent } from "@app-usagemonitor/accounting";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
export async function compareCatalogPricing() {
  const manifest = JSON.parse(await readFile(resolve(root, "config/catalog/published/manifest-0003.payload.json"), "utf8"));
  const retracted = new Set(manifest.retractions.map(({ cardId }) => cardId));
  const bound = manifest.priceCards.filter(({ id }) => !retracted.has(id));
  const events = APP_OFFICIAL_PRICE_CARDS.filter((card) => card.provider === "openai"
    && card.metadata?.price_card_kind !== "provider_billable_tool_units").map((card) => ({
    provider: "openai", model: card.model, apiTier: card.service_tier,
    pricedAt: "2026-12-20T12:00:00.000Z", totalInputContextTokens: "1000",
    components: { inputUncachedTokens: 1234, inputCacheReadTokens: 123, inputCacheWriteTokens: 0,
      outputTextTokens: 123, outputReasoningTokens: 45 },
  }));
  const price = (priceCards) => events.map((event) => priceUsageEvent(event, { priceCards,
    pricingContext: { priceEpochBasis: "event_time_when_registry_has_effective_evidence" } }));
  const measure = (cards) => {
    const start = performance.now();
    const results = price(cards);
    return { results, elapsedMs: performance.now() - start };
  };
  const a = measure(APP_OFFICIAL_PRICE_CARDS);
  const b = measure(bound);
  return { count: events.length, compiled: a, bound: b };
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const report = await compareCatalogPricing();
  process.stdout.write(JSON.stringify({ count: report.count, compiledMs: report.compiled.elapsedMs,
    boundMs: report.bound.elapsedMs, identical: JSON.stringify(report.compiled.results) === JSON.stringify(report.bound.results) }) + "\n");
}
