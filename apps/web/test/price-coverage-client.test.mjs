import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { LocalCompanionClient, normalizeDashboardPayload } from "../public/data-client.js";
import { DIAGNOSTIC_REFERENCE_PATTERN } from "../public/lib.js";
import { translate as t } from "../public/localization.js";
import { eventPriceForDisplay, finite, formatApiMoney, formatMoney, formatPercent } from "../public/ui-format.js";

const coverage = (fullyPricedEvents, partiallyPricedEvents, unpricedEvents) => ({
  fullyPricedEvents, partiallyPricedEvents, unpricedEvents,
});

test("the overview and exported card agree on dated prices, missing evidence and small amounts", async () => {
  const source = await readFile(new URL("../public/app.js", import.meta.url), "utf8");
  function section(start, end) {
    const from = source.indexOf(start);
    const to = source.indexOf(end, from);
    assert.ok(from > 0 && to > from);
    return source.slice(from, to);
  }
  const elements = new Map(["#cost-period", "#cost-total", "#cost-metric-kicker", "#cost-components"]
    .map(id => [id, { append() {} }]));
  const env = {
    t, eventPriceForDisplay, finite, formatApiMoney, formatMoney, formatPercent, DIAGNOSTIC_REFERENCE_PATTERN,
    $: id => elements.get(id), node() {}, clear() {}, renderHistoryProgress() {},
    setRawText(element, value) { element.textContent = value; },
    setLocalizedText(element, key) { element.textContent = t(key); },
    dashboardAccountingProjection: data => data.accounting.projection ?? { status: "available" },
    staleAccountingServePeriod: data => data.accounting.staleServe?.periods[0] ?? null,
    projectionUnavailableCopyKey: () => "accounting.projection.unavailable",
    SHARE_CARD_PERIOD_KEYS: new Map(),
    shareCardWindow: () => null, shareCardWindowKind: () => null, shareCardWindowLabel: () => "",
    shareCardPlan: () => "", shareCardHeadlineDate: () => "", shareCardPeriodLabel: () => "",
    shareCardTrendLegend: () => [], shareCardTrendLineLegend: () => [],
  };
  const api = Function(...Object.keys(env), [
    section("function renderPricing(data)", "// Decimal steps"),
    section("function localAccountingPeriodLabel(", "function shareCardWindowLabel("),
    section("function buildShareCard(data,", "function shareCardTrendCountLabel("),
    section("const SHARE_CARD_RANGE_PERIODS =", "function renderShareCard("),
    "return { renderPricing, shareCardActivitySelection, buildShareCard };",
  ].join("\n"))(...Object.values(env));
  for (const [pricingCoverage, events, totalCostUsd, expected, percent, caveat] of [
    [coverage(0, 0, 1), 1, 0, null, 0],
    [coverage(0, 1, 0), 1, .8, .8, null, t("share.caveat.partialPrice")],
    [coverage(1, 0, 1), 2, .8, .8, 50, t("share.caveat.coverage", { percent: formatPercent(50, 1) })],
    [coverage(1, 0, 0), 1, 0, 0, 100],
    [coverage(1, 0, 0), 1, .00001, .00001, 100],
    [null, 1, 0, null, null],
    [null, 1, .8, .8, null],
  ]) {
    const fastMode = { weightingStatus: "complete" };
    const data = { pricing: { periodLabel: "Week", pricingCoverage, totalCostUsd,
      quotaWeightedTotalCostUsd: null, fastMode, components: [], coveragePercent: percent },
      accounting: { periods: [{ periodId: "7d", apiPriceEquivalentUsd: totalCostUsd,
        events, pricingCoverage, fastMode }] } };
    api.renderPricing(data);
    assert.equal(elements.get("#cost-total").textContent, expected === null ? "—" : formatApiMoney(expected));
    const selected = api.shareCardActivitySelection(data, 7);
    assert.equal(selected.coveragePercent, percent);
    for (const activity of [null, selected]) {
      const card = api.buildShareCard(data, { activity, reference: "TT-ABCDEF" });
      assert.equal(card.stats[2].value, expected === null ? t("share.value.notAvailable")
        : expected === 0 ? formatMoney(0, 0) : formatApiMoney(expected));
      assert.deepEqual(card.caveats, caveat ? [caveat] : []);
    }
  }

  // The last verified projection is bounded. It may name a missing rate,
  // but it cannot promote a placeholder zero or borrow the live weighting.
  const period = { periodLabel: "Indexed history", events: 2, apiPriceEquivalentUsd: .8,
    quotaWeightedApiPriceEquivalentUsd: 123, projection: { status: "retained" } };
  const retained = t("accounting.projection.lastVerifiedPeriod", {
    period: t("accounting.period.indexedHistory"),
  });
  for (const [counts, cost, label, expected] of [
    [coverage(1, 0, 1), .8, retained + " · " + t("accounting.pricing.pricedOnly"), formatApiMoney(.8)],
    [coverage(1, 1, 0), .8, retained + " · " + t("accounting.pricing.pricedOnly"), formatApiMoney(.8)],
    [coverage(0, 0, 2), 0, retained + " · " + t("accounting.pricing.noMatch"), "—"],
    [coverage(2, 0, 0), .8, retained, formatApiMoney(.8)],
    [coverage(2, 0, 0), 0, t("accounting.projection.periodUnavailable"), "—"],
    [null, 0, t("accounting.projection.periodUnavailable"), "—"],
    [null, .8, retained + " · " + t("accounting.pricing.coverageUnknown"), formatApiMoney(.8)],
  ]) {
    api.renderPricing({ accounting: { ...period, pricingCoverage: counts, apiPriceEquivalentUsd: cost } });
    assert.equal(elements.get("#cost-period").textContent, label);
    assert.equal(elements.get("#cost-total").textContent, expected);
  }
  // A previous-version cache serves only scalar totals. In particular the
  // current period's price coverage cannot qualify the old subtotal.
  const prior = { periodId: "all", periodLabel: period.periodLabel, events: 2,
    totalTokens: 200_000, apiPriceEquivalentUsd: .8 };
  api.renderPricing({ accounting: { ...period, pricingCoverage: coverage(2, 0, 0),
    apiPriceEquivalentUsd: 99, staleServe: { stale: true, periods: [prior] } } });
  assert.equal(elements.get("#cost-total").textContent, formatApiMoney(.8));
  assert.equal(elements.get("#cost-period").textContent,
    retained + " · " + t("accounting.pricing.coverageUnknown"));
  api.renderPricing({ accounting: { ...period, projection: { status: "unavailable" } } });
  assert.equal(elements.get("#cost-total").textContent, "—");
});

test("a standard-price chart cannot fill a missing rate with zero or a later bucket", async () => {
  const source = await readFile(new URL("../public/app.js", import.meta.url), "utf8");
  const from = source.indexOf("function groupedUsageTimeline(data)");
  const to = source.indexOf("function usagePointsWithAllowance(", from);
  assert.ok(from > 0 && to > from);
  const group = Function("timelineCalibrationCapacity", "timelineCutoffMs", "allowanceTimelineUsage",
    "timelineAllowanceWeightedCost", "activeUsageGrouping", "activeUsageRangeDays",
    `${source.slice(from, to)}\nreturn groupedUsageTimeline;`)(
    () => null, () => 0, data => data.timeline.usage, () => null, "hour", 30,
  );
  const interval = (minute, pricingCoverage, apiPriceEquivalentUsd) => {
    const start = Date.UTC(2026, 11, 10, 12, minute);
    return {
      startAt: new Date(start).toISOString(), endAt: new Date(start + 900_000).toISOString(),
      usageEvents: 1, totalTokens: 100_000, apiPriceEquivalentUsd, pricingCoverage,
    };
  };
  const normalized = (...usage) => normalizeDashboardPayload({ timeline: { usage } });
  for (const incomplete of [undefined, coverage(0, 0, 1), coverage(0, 1, 0), coverage(1, 0, 1)]) {
    const gap = interval(0, incomplete, 0);
    const priced = interval(15, coverage(1, 0, 0), .8);
    for (const usage of [[gap], [gap, priced], [priced, gap]]) {
      const points = group(normalized(...usage));
      assert.equal(points.length, 1);
      assert.equal(points[0].standardApiCostUsd, null);
      assert.equal(points[0].usageEvents, usage.length);
      assert.equal(points[0].totalTokens, usage.length * 100_000);
    }
  }
  const paid = interval(0, coverage(1, 0, 0), .8);
  const free = interval(15, coverage(1, 0, 0), 0);
  assert.equal(group(normalized(free))[0].standardApiCostUsd, 0);
  assert.equal(group(normalized(paid, free))[0].standardApiCostUsd, .8);
});
const component = (tokens, pricedTokens, unpricedTokens, costUsd) => ({
  tokens, pricedTokens, unpricedTokens, costUsd,
});
const model = (id, events, cost, pricingCoverage, extra = {}) => ({
  model: id, events, totalTokens: 10, apiPriceEquivalentUsd: cost,
  pricingStatus: "priced", allowanceTrack: "primary", pricingCoverage,
  components: { input_uncached_tokens: 10 },
  componentCosts: { input_uncached_tokens: component(10, 0, 10, 0) },
  ...extra,
});

async function accounting(rows, periodCoverage, events, extra = {}) {
  const period = { periodId: "all", events, totalTokens: 10, apiPriceEquivalentUsd: 3,
    pricingCoverage: periodCoverage, byModel: rows, ...extra };
  const client = new LocalCompanionClient({ fetchImpl: async (url) => {
    if (url.endsWith("/catalog")) return new Response("", { status: 404 });
    if (url.endsWith("/overview")) return Response.json({ mode: "real_local_evidence",
      accounting: { ...period, periods: [period] } });
    return Response.json({});
  } });
  return (await client.load()).accounting;
}

test("dated unpriced, mixed and genuinely zero prices survive normalization", async () => {
  const rows = [
    model("gpt-6-astra", 1, 0, coverage(0, 0, 1)),
    model("gpt-5.5", 3, 3, coverage(1, 1, 1), {
      componentCosts: { input_uncached_tokens: component(10, 6, 4, 3) },
    }),
    model("gpt-5.4", 1, 0, coverage(1, 0, 0), {
      componentCosts: { input_uncached_tokens: component(10, 10, 0, 0) },
    }),
  ];
  const result = await accounting(rows, coverage(2, 1, 2), 5);
  const byId = Object.fromEntries(result.byModel.map(row => [row.model, row]));
  assert.deepEqual(byId["gpt-6-astra"].pricingCoverage, coverage(0, 0, 1));
  assert.equal(byId["gpt-6-astra"].pricingStatus, "priced");
  assert.equal(byId["gpt-6-astra"].apiPriceEquivalentUsd, 0);
  assert.deepEqual(byId["gpt-5.5"].pricingCoverage, coverage(1, 1, 1));
  assert.equal(byId["gpt-5.5"].apiPriceEquivalentUsd, 3);
  assert.deepEqual(byId["gpt-5.5"].componentCosts.input_uncached_tokens,
    component(10, 6, 4, 3));
  assert.deepEqual(byId["gpt-5.4"].pricingCoverage, coverage(1, 0, 0));
  assert.deepEqual(byId["gpt-5.4"].componentCosts.input_uncached_tokens,
    component(10, 10, 0, 0));
  assert.deepEqual(result.pricingCoverage, coverage(2, 1, 2));
  assert.deepEqual(result.periods[0].pricingCoverage, coverage(2, 1, 2));
  assert.deepEqual(result.modelUsage.find(row => row.model === "gpt-5.5").pricingCoverage, coverage(1, 1, 1));
});

test("missing, partial, contradictory and non-integer counts remain unknown", async () => {
  const cases = [undefined, {}, { fullyPricedEvents: 1, unpricedEvents: 0 },
    coverage(0, 0, 2), coverage(-1, 1, 1), coverage(0.5, 0.5, 0), coverage("1", 0, 0)];
  for (const value of cases) {
    const row = model("gpt-6-astra", 1, 0, value, {
      componentCosts: { input_uncached_tokens: { tokens: 10, pricedTokens: 8, costUsd: 0 } },
    });
    const result = await accounting([row], value, 1);
    assert.equal(result.byModel[0].pricingCoverage, null);
    assert.equal(result.pricingCoverage, null);
    assert.equal(result.periods[0].pricingCoverage, null);
    assert.deepEqual(result.byModel[0].componentCosts.input_uncached_tokens,
      component(10, null, null, 0));
  }
  const result = await accounting([model("gpt-6-astra", 1, 0, coverage(0, 0, 1), {
    componentCosts: { input_uncached_tokens: component(10, 8, 8, 0) },
  })], coverage(0, 0, 1), 1);
  assert.deepEqual(result.byModel[0].componentCosts.input_uncached_tokens, component(10, null, null, 0));
});

test("separate allowance rows keep their own price evidence", async () => {
  const spark = model("gpt-5.3-codex-spark", 1, 0, coverage(0, 0, 1), {
    pricingStatus: "known_unpriced", allowanceTrack: "spark", apiPriceEquivalentApplicable: false,
  });
  const result = await accounting([], coverage(0, 0, 0), 0, { spark: { byModel: [spark] } });
  const row = result.modelUsage[0];
  assert.equal(row.allowanceTrack, "spark");
  assert.equal(row.apiPriceEquivalentApplicable, false);
  assert.equal(row.pricingStatus, "known_unpriced");
  assert.deepEqual(row.pricingCoverage, coverage(0, 0, 1));
});

test("overview pricing preserves selected period coverage and component evidence", () => {
  const selected = { id: "7d", events: 3, apiPriceEquivalentUsd: 4,
    pricingCoverage: coverage(1, 1, 1),
    components: { input_uncached_tokens: component(10, 6, 4, 4) } };
  const result = normalizeDashboardPayload({ mode: "real_local_evidence", usage: [selected] });
  assert.equal(result.pricing.totalCostUsd, 4);
  assert.deepEqual(result.pricing.pricingCoverage, coverage(1, 1, 1));
  assert.deepEqual(result.usagePeriods[0].pricingCoverage, coverage(1, 1, 1));
  assert.deepEqual(result.pricing.components[0], { name: "input_uncached_tokens",
    ...component(10, 6, 4, 4) });
  const missing = normalizeDashboardPayload({ mode: "real_local_evidence", pricing: {
    eventCount: 1, pricingCoverage: coverage(1, 0, 1),
    components: [{ name: "input_uncached_tokens", tokens: 10, pricedTokens: 10 }],
  } });
  assert.equal(missing.pricing.totalCostUsd, null);
  assert.equal(missing.pricing.pricingCoverage, null);
  assert.deepEqual(missing.pricing.components[0], { name: "input_uncached_tokens",
    ...component(10, null, null, null) });
});
