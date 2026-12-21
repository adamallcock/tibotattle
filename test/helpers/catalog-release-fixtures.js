import { readFileSync } from "node:fs";
import { NODE_CATALOG_CRYPTO } from "../../src/platform/catalog-manifest-crypto.js";

// Historical anchors are unsigned. Synthetic signed successors exercise the
// release and deployment paths using test-only keys supplied by each test.
const published = new URL("../../config/catalog/published/", import.meta.url);
const first = readFileSync(new URL("manifest-0001.payload.json", published), "utf8");
const second = readFileSync(new URL("manifest-0002.payload.json", published), "utf8");
function successor(text, version) {
  return JSON.stringify({
    ...JSON.parse(text),
    version,
    previousVersion: version - 1,
    previousDigest: NODE_CATALOG_CRYPTO.digest(text),
    projectedFromCommit: null,
  });
}
const third = readFileSync(new URL("manifest-0003.payload.json", published), "utf8");
const fourth = JSON.parse(successor(third, 4));
fourth.models.find(({ id }) => id === "gpt-4.1").label = "GPT-4.1 Test";
fourth.compat.catalogVersion = "reviewed-model-catalog-2026-12-20.2";
export const CATALOG_RELEASE_PAYLOADS = Object.freeze({
  1: first, 2: second, 3: third, 4: JSON.stringify(fourth),
});
