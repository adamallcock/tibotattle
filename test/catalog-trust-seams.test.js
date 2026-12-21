import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { join } from "node:path";

import { CATALOG_RELEASE_ANCHOR } from "@app-usagemonitor/telemetry-contract/catalog-manifest";
import { catalogTrustedKeys } from "@app-usagemonitor/telemetry-contract/catalog-manifest-keys";
import { parseCatalogPublicationArgs } from "../scripts/catalog-publication.mjs";
import { CATALOG_ANCHORED_PAYLOAD_DIGESTS, PRODUCTION_CATALOG_TRUST } from "../scripts/lib/catalog-published.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));

test("publication trust is pinned to production and the immutable history", () => {
  assert.deepEqual(PRODUCTION_CATALOG_TRUST.trustedKeys, catalogTrustedKeys("production"));
  assert.deepEqual(PRODUCTION_CATALOG_TRUST.anchors, { ...CATALOG_ANCHORED_PAYLOAD_DIGESTS, [CATALOG_RELEASE_ANCHOR.version]: CATALOG_RELEASE_ANCHOR.digest });
  const staging = new Set(catalogTrustedKeys("staging").map(({ keyId }) => keyId));
  assert.ok(PRODUCTION_CATALOG_TRUST.trustedKeys.every(({ keyId }) => !staging.has(keyId)));
  assert.throws(() => { PRODUCTION_CATALOG_TRUST.anchors[3] = "0".repeat(64); }, TypeError);
  assert.throws(() => { PRODUCTION_CATALOG_TRUST.trustedKeys[0].keyId = "other"; }, TypeError);
});

test("production entrypoints cannot select test trust or read signing secrets", async () => {
  for (const path of ["scripts/catalog-publication.mjs", "scripts/lib/catalog-published.mjs"]) {
    const source = (await readFile(join(root, path), "utf8")).replace(/\/\*[\s\S]*?\*\//gu, "").replace(/^\s*\/\/.*$/gmu, "");
    assert.doesNotMatch(source, /process\.env|createPrivateKey|generateKeyPair|\bsign\(/u);
    assert.doesNotMatch(source, /catalogTrustedKeys\("staging"\)/u);
  }
  for (const flag of ["--catalog-trust", "--trusted-keys", "--channel", "--signing-key"]) {
    assert.throws(() => parseCatalogPublicationArgs(["check", flag, "example"]));
  }
});
