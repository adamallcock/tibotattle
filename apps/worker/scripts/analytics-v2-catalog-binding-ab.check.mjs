import assert from "node:assert/strict";
import test from "node:test";
import { compareCatalogPricing } from "./analytics-v2-catalog-binding-ab.mjs";

test("the current catalog prices the synthetic sweep identically to compiled data", async () => {
  const { count, compiled, bound } = await compareCatalogPricing();
  assert.ok(count > 100);
  assert.deepEqual(bound.results, compiled.results);
  assert.ok(compiled.results.some((result) => result.coverageStatus !== "unpriced"));
});
