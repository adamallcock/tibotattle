// The bundled catalog baseline (apps/local/catalog-bundled-envelopes.js).
//
// Every shipped entry must be the exact bytes of a published
// `config/catalog/published/manifest-NNNN.envelope.json`, ascending, verify
// under the production pins and build a usable context on this binary. The
// list starts empty (`[]` passes); adding manifest 2 after the owner signs it
// is a reviewed release edit. The checker itself is exercised with synthetic,
// per-run test keys so that it cannot pass vacuously.
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  CatalogManifestError,
  verifyCatalogEnvelope,
} from "@app-usagemonitor/telemetry-contract/catalog-manifest";
import { catalogTrustedKeys } from "@app-usagemonitor/telemetry-contract/catalog-manifest-keys";

import { BUNDLED_CATALOG_ENVELOPES } from "../apps/local/catalog-bundled-envelopes.js";
import {
  LocalCatalogContextError,
  createLocalCatalogContext,
} from "../src/local-catalog-context.js";
import { NODE_CATALOG_CRYPTO } from "../src/platform/index.js";
import * as fx from "./helpers/catalog-manifest-fixtures.js";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const PUBLISHED_DIRECTORY = join(ROOT, "config/catalog/published");
const PUBLISHED_ENVELOPE = /^manifest-(\d{4})\.envelope\.json$/u;
const BUNDLED_MODULE = join(ROOT, "apps/local/catalog-bundled-envelopes.js");

/** version -> exact text of each published envelope file (empty when none are published yet). */
function publishedEnvelopes(directory = PUBLISHED_DIRECTORY) {
  const published = new Map();
  if (!existsSync(directory)) return published;
  for (const name of readdirSync(directory)) {
    const match = PUBLISHED_ENVELOPE.exec(name);
    if (match) published.set(Number(match[1]), readFileSync(join(directory, name), "utf8"));
  }
  return published;
}

/** The cross-check every bundled entry must pass (C-KC2-KC4 §9, A-KC24-1). */
async function assertBundledEnvelopes(entries, { published, trustedKeys, extensionsEnabled = true }) {
  assert.ok(Array.isArray(entries), "the bundled list is an array");
  assert.ok(Object.isFrozen(entries), "the bundled list is frozen");
  let previousVersion = 0;
  const contexts = [];
  for (const entry of entries) {
    const text = JSON.stringify(entry);
    const verified = await verifyCatalogEnvelope(text, { trustedKeys, ...NODE_CATALOG_CRYPTO });
    assert.ok(verified.version > previousVersion, "bundled entries are strictly ascending");
    previousVersion = verified.version;
    assert.equal(published.get(verified.version), text,
      `manifest ${verified.version} is the exact bytes of its published envelope file`);
    // Usable on this binary with its shipped extension flag (at least compiled_equivalent).
    contexts.push(await createLocalCatalogContext({ verified, source: "bundled", extensionsEnabled }));
  }
  return contexts;
}

test("the shipped bundled list verifies under the production pins against the published envelope files ([] passes)", async () => {
  const contexts = await assertBundledEnvelopes(BUNDLED_CATALOG_ENVELOPES, {
    published: publishedEnvelopes(),
    trustedKeys: catalogTrustedKeys("production"),
  });
  for (const context of contexts) assert.equal(context.source, "bundled");
  assert.ok(BUNDLED_CATALOG_ENVELOPES.length <= 64, "the feed accepts at most 64 bundled entries");
});

test("the bundled module holds only reviewed static JSON imports of published envelopes", () => {
  const source = readFileSync(BUNDLED_MODULE, "utf8");
  const code = source.replace(/\/\*[\s\S]*?\*\//gu, "").replace(/^\s*\/\/.*$/gmu, "").trim();
  const imports = [...code.matchAll(/^import (\w+) from "([^"]+)" with \{ type: "json" \};$/gmu)];
  const allowedSpecifier = /^\.\.\/\.\.\/config\/catalog\/published\/manifest-\d{4}\.envelope\.json$/u;
  for (const [, , specifier] of imports) assert.match(specifier, allowedSpecifier);
  const identifiers = imports.map(([, identifier]) => identifier);
  const remainder = code.replace(/^import .*$/gmu, "").trim();
  assert.equal(remainder, `export const BUNDLED_CATALOG_ENVELOPES = Object.freeze([${identifiers.join(", ")}]);`);
  assert.equal(identifiers.length, BUNDLED_CATALOG_ENVELOPES.length);
});

test("the cross-check refuses unordered, unpublished, mismatched, unverifiable and unusable entries", async () => {
  const key = fx.catalogTestKey("catalog-test-bundled-a");
  const other = fx.catalogTestKey("catalog-test-bundled-b");
  const M2 = fx.manifestTwo();
  const M3 = fx.relabelledSuccessor(M2);
  const X3 = await fx.extensionSuccessor(M2);
  const two = fx.signedEnvelope(M2, key);
  const three = fx.signedEnvelope(M3, key);
  const entries = (...texts) => Object.freeze(texts.map((text) => JSON.parse(text)));
  const published = new Map([[2, two], [3, three]]);
  const trust = [key.trust];

  const contexts = await assertBundledEnvelopes(entries(two, three), { published, trustedKeys: trust });
  assert.deepEqual(contexts.map((context) => context.equivalence), ["compiled_equivalent", "compiled_equivalent"]);

  await assert.rejects(assertBundledEnvelopes(entries(three, two), { published, trustedKeys: trust }),
    /strictly ascending/u);
  await assert.rejects(assertBundledEnvelopes(entries(two), { published: new Map(), trustedKeys: trust }),
    /exact bytes/u);
  await assert.rejects(assertBundledEnvelopes(entries(three), {
    published: new Map([[3, fx.signedEnvelope(fx.relabelledSuccessor(M2, { label: "GPT-5.4 other" }), key)]]),
    trustedKeys: trust,
  }), /exact bytes/u);
  await assert.rejects(assertBundledEnvelopes(entries(fx.signedEnvelope(M2, other)), { published, trustedKeys: trust }),
    (error) => error instanceof CatalogManifestError && error.code === "CATALOG_KEY_UNTRUSTED");
  await assert.rejects(assertBundledEnvelopes([JSON.parse(two)], { published, trustedKeys: trust }), /frozen/u);
  const extension = fx.signedEnvelope(X3, key);
  const extended = await assertBundledEnvelopes(entries(extension), {
    published: new Map([[3, extension]]), trustedKeys: trust,
  });
  assert.equal(extended[0].equivalence, "manifest");
  await assert.rejects(assertBundledEnvelopes(entries(extension), {
    published: new Map([[3, extension]]),
    trustedKeys: trust,
    extensionsEnabled: false,
  }), (error) => error instanceof LocalCatalogContextError && error.code === "extensions_disabled");
  // Production trust never accepts a test key.
  await assert.rejects(assertBundledEnvelopes(entries(two), { published, trustedKeys: catalogTrustedKeys("production") }),
    (error) => error instanceof CatalogManifestError && error.code === "CATALOG_KEY_UNTRUSTED");
});
