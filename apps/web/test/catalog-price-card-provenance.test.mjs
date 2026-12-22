import assert from "node:assert/strict";
import test from "node:test";
import { normalizeDashboardPayload } from "../public/data-client.js";

function dashboard(ids, breakdown) {
  const provenance = { priceCardIds: ids, priceCardBreakdown: breakdown };
  return normalizeDashboardPayload({
    mode: "real_local_evidence",
    pricing: provenance,
    accounting: { ...provenance, periods: [{ periodId: "7d", ...provenance }] },
    weekly: { datasets: { weeklyValues: [provenance] } },
  });
}

function surfaces(result) {
  return [
    result.pricing,
    result.accounting,
    result.accounting.periods[0],
    result.weekly.weeklyValues[0],
  ];
}

test("all local price provenance survives beyond 32 cards through the catalog limit", () => {
  const ids = Array.from({ length: 4096 }, (_, index) => `card-${index}`);
  ids[0] = "x".repeat(160);
  const breakdown = ids.map((priceCardId, events) => ({
    priceCardId, events, costUsd: "0.000000001",
  }));
  for (const surface of surfaces(dashboard(ids, breakdown))) {
    assert.deepEqual(surface.priceCardIds, ids);
    assert.deepEqual(surface.priceCardBreakdown, breakdown);
  }
});

test("invalid or oversized local provenance is withheld as a whole", () => {
  const valid = { priceCardId: "card", events: 1, costUsd: "1.25" };
  for (const [ids, breakdown] of [
    [Array(4097).fill("card"), Array(4097).fill(valid)],
    [["card", "x".repeat(161)], [valid, { ...valid, priceCardId: "x".repeat(161) }]],
    [["card", ""], [valid, { ...valid, events: -1 }]],
    [["card", null], [valid, { ...valid, costUsd: 1 }]],
  ]) {
    for (const surface of surfaces(dashboard(ids, breakdown))) {
      assert.deepEqual(surface.priceCardIds, []);
      assert.deepEqual(surface.priceCardBreakdown, []);
    }
  }
});

test("weekly legacy field names retain the same bounded local provenance", () => {
  const result = normalizeDashboardPayload({
    weekly: { datasets: { weekly_values: [{
      price_card_ids: ["legacy"],
      price_card_breakdown: [{ priceCardId: "legacy", events: 2, costUsd: "0" }],
    }] } },
  });
  assert.deepEqual(result.weekly.weeklyValues[0].priceCardIds, ["legacy"]);
  assert.deepEqual(result.weekly.weeklyValues[0].priceCardBreakdown,
    [{ priceCardId: "legacy", events: 2, costUsd: "0" }]);
});
