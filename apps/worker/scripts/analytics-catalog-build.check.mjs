import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import {
  catalogBindingProductionDefines,
  assertCatalogBindingProductionDefines,
  reviewedCatalogLinePair,
} from "../cloud-run/analytics-catalog-binding.mjs";

test("catalog line-copy exceptions require both reviewed source files", async () => {
  for (const [data, path] of [
    ["price-registry", "../accounting/src/price-registry.js"],
    ["model-catalog", "../telemetry-contract/src/model-catalog.js"],
  ]) {
    const packagePath = path.slice("../".length);
    const line = await readFile(new URL(`../../../packages/${packagePath}`, import.meta.url));
    const vendor = await readFile(new URL(`../vendor/analytics-d43c8f92/packages/${packagePath}`, import.meta.url));
    assert.equal(reviewedCatalogLinePair(data, line, vendor), true);
    assert.equal(reviewedCatalogLinePair(data, Buffer.concat([line, Buffer.from("\n")]), vendor), false);
    assert.equal(reviewedCatalogLinePair(data, line, Buffer.concat([vendor, Buffer.from("\n")])), false);
    assert.equal(reviewedCatalogLinePair("unknown", line, vendor), false);
  }
});

test("production builds always disable test catalog admission", () => {
  assertCatalogBindingProductionDefines({ define: catalogBindingProductionDefines() });
  assert.throws(() => assertCatalogBindingProductionDefines({ define: {} }),
    { code: "CATALOG_BINDING_TEST_DEFINE_FORBIDDEN" });
});

test("the reviewed line and vendored catalog modules expose identical data", async () => {
  for (const path of ["accounting/src/price-registry.js", "telemetry-contract/src/model-catalog.js"]) {
    const line = await import(new URL(`../../../packages/${path}`, import.meta.url));
    const vendored = await import(new URL(`../vendor/analytics-d43c8f92/packages/${path}`, import.meta.url));
    assert.deepEqual(Object.keys(line).sort(), Object.keys(vendored).sort());
    for (const [name, value] of Object.entries(vendored)) {
      if (typeof value !== "function") assert.deepEqual(line[name], value, name);
    }
  }
});
