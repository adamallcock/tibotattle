import assert from "node:assert/strict";
import test from "node:test";
import {
  addUsageToPeriod,
  finalizeUsagePeriod,
  newUsagePeriod,
  usageProjection,
} from "../src/local-companion-usage-model.js";
import { createAccountingPricer } from "../src/replay-safe-accounting-cache.js";

const record = (observedAt, model = "gpt-6.3-astra") => ({
  observedAt,
  model,
  components: {
    input_uncached_tokens: 1000,
    input_cache_read_tokens: 0,
    input_cache_write_tokens: 0,
    output_text_tokens: 100,
    output_reasoning_tokens: 0,
  },
});
const before = "2026-12-10T12:00:00.000Z";
const after = "2026-12-11T00:00:00.000Z";
const coverage = (fullyPricedEvents, partiallyPricedEvents, unpricedEvents) => ({
  fullyPricedEvents, partiallyPricedEvents, unpricedEvents,
});

test("model coverage follows event-time prices through the first price boundary", () => {
  for (const pricer of [null, createAccountingPricer()]) {
    const period = newUsagePeriod("all", "All");
    const add = (entry) => addUsageToPeriod(period, usageProjection(entry, "unknown", pricer));
    add(record(before));
    let result = finalizeUsagePeriod(period);
    assert.equal(result.byModel[0].pricingStatus, "priced");
    assert.deepEqual(result.byModel[0].pricingCoverage, coverage(0, 0, 1));
    assert.equal(result.byModel[0].apiPriceEquivalentUsd, 0);
    add(record(after));
    result = finalizeUsagePeriod(period);
    assert.deepEqual(result.byModel[0].pricingCoverage, coverage(1, 0, 1));
    assert.deepEqual(result.pricingCoverage, result.byModel[0].pricingCoverage);
    assert.ok(result.byModel[0].apiPriceEquivalentUsd > 0);
    const partial = record(after);
    delete partial.components.input_uncached_tokens;
    delete partial.components.input_cache_read_tokens;
    delete partial.components.input_cache_write_tokens;
    partial.totalInputContextTokens = 0;
    add(partial);
    result = finalizeUsagePeriod(period);
    assert.deepEqual(result.byModel[0].pricingCoverage, coverage(1, 1, 1));
    assert.deepEqual(result.pricingCoverage, result.byModel[0].pricingCoverage);
  }
});

test("a proven zero price is covered and separate allowance keeps its own coverage", () => {
  const period = newUsagePeriod("all", "All");
  const freePricer = () => ({ totalUsd: "0", coverageStatus: "fully_priced", components: [] });
  const free = usageProjection(record(after), "unknown", freePricer);
  addUsageToPeriod(period, free);
  const separate = { ...free, isSeparateAllowance: true, modelAllowanceTrack: "separate" };
  addUsageToPeriod(period, separate);
  const result = finalizeUsagePeriod(period);
  assert.equal(result.byModel[0].pricingStatus, "priced");
  assert.equal(result.byModel[0].apiPriceEquivalentUsd, 0);
  assert.deepEqual(result.byModel[0].pricingCoverage, coverage(1, 0, 0));
  assert.deepEqual(result.spark.byModel[0].pricingCoverage, coverage(1, 0, 0));
  assert.deepEqual(result.spark.pricingCoverage, coverage(1, 0, 0));
});
