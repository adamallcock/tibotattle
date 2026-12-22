import assert from "node:assert/strict";
import test from "node:test";
import { priceCodexUsageEvent } from "@app-usagemonitor/accounting";
import {
  assertCatalogManifestSuccessor, catalogRegistrySha256, verifyCatalogEnvelope,
} from "@app-usagemonitor/telemetry-contract/catalog-manifest";
import {
  CATALOG_E2E_BOUNDARY, CATALOG_E2E_MODEL, catalogE2eSequence,
} from "../apps/worker/scripts/catalog-e2e-fixtures.mjs";
import {
  COMPILED_LOCAL_CATALOG_CONTEXT, cacheMatchesCatalogContext, createLocalCatalogContext,
  restoreTransportedLocalCatalogContext, withEquivalentManifestStamps,
} from "../src/local-catalog-context.js";
import { NODE_CATALOG_CRYPTO } from "../src/platform/index.js";
import { createAccountingPricer } from "../src/replay-safe-accounting-cache.js";
import { catalogContextFor } from "./helpers/catalog-local-index-fixture.js";

const { digest } = NODE_CATALOG_CRYPTO;
const { trustedKeys, envelopes } = await catalogE2eSequence({ includeDisplayOnly: true });
const verified = new Map();
for (const row of envelopes) {
  const envelope = await verifyCatalogEnvelope(row.envelopeText, { ...NODE_CATALOG_CRYPTO, trustedKeys });
  assert.equal(envelope.digest, row.digest);
  verified.set(row.version, envelope);
}
const context = version => createLocalCatalogContext({ verified: verified.get(version), source: "fetched" });
const copy = version => structuredClone(verified.get(version).manifest);
async function recomputeRegistry(manifest) {
  manifest.compat.registrySha256 = await catalogRegistrySha256(manifest, digest);
  return manifest;
}

test("each child restores only the exact reviewed payload, including on a memo hit", async () => {
  assert.equal(await restoreTransportedLocalCatalogContext(null), COMPILED_LOCAL_CATALOG_CONTEXT);
  const { transport } = await context(5);
  const restored = await restoreTransportedLocalCatalogContext(transport);
  assert.equal(await restoreTransportedLocalCatalogContext({ ...transport }), restored);
  assert.equal(restored.manifestDigest, verified.get(5).digest);
  assert.ok(Object.isFrozen(restored.cacheIdentity.priceCatalogManifest));
  const inherited = Object.assign(Object.create(transport), { first: 1, second: 2 });
  for (const input of [inherited, {}, { ...transport, extra: true }, { ...transport, digest: "x" }]) {
    await assert.rejects(restoreTransportedLocalCatalogContext(input), { code: "transport_invalid" });
  }
  await assert.rejects(restoreTransportedLocalCatalogContext({
    ...transport, payloadText: verified.get(6).payloadText,
  }), { code: "transport_digest_mismatch" });
  assert.equal(await restoreTransportedLocalCatalogContext(transport), restored);
});

test("equal registries permit only proven equivalent caches, with separate presentation identities", async () => {
  const compiled = COMPILED_LOCAL_CATALOG_CONTEXT;
  const [anchor, added, priced, corrected, reordered] = await Promise.all([3, 4, 5, 9, 10].map(context));
  assert.equal(anchor.equivalence, "compiled_equivalent");
  assert.equal(added.equivalence, "recognition_extension");
  assert.equal(priced.equivalence, "manifest");
  assert.equal(cacheMatchesCatalogContext(compiled.cacheIdentity, anchor), true);
  assert.equal(cacheMatchesCatalogContext(added.cacheIdentity, anchor), false);
  assert.equal(cacheMatchesCatalogContext(anchor.cacheIdentity, added), false);
  const stamp = { version: 3, digest: anchor.manifestDigest };
  const upgraded = withEquivalentManifestStamps(anchor, [stamp]);
  assert.equal(cacheMatchesCatalogContext({ ...compiled.cacheIdentity, priceCatalogManifest: stamp }, upgraded), true);
  assert.equal(cacheMatchesCatalogContext({ ...compiled.cacheIdentity,
    priceCatalogManifest: { ...stamp, extra: true } }, upgraded), false);
  assert.equal(corrected.priceRegistry.manifest.sha256, reordered.priceRegistry.manifest.sha256);
  assert.equal(cacheMatchesCatalogContext(corrected.cacheIdentity, reordered), false);
  assert.equal(cacheMatchesCatalogContext(reordered.cacheIdentity, reordered), true);
  const changedLabel = copy(3);
  const primary = changedLabel.models.find(row => row.id === "gpt-5.4");
  primary.label = "GPT 5.4 Test Label";
  const relabelled = await catalogContextFor(changedLabel);
  assert.notEqual(relabelled.identityKey, anchor.identityKey);
  assert.deepEqual(relabelled.cacheIdentity, compiled.cacheIdentity);
  assert.equal((await restoreTransportedLocalCatalogContext(relabelled.transport)).models
    .find(row => row.id === primary.id).label, primary.label);
});

test("public successors preserve order, unique identities and exclusive replacement history", async () => {
  for (const [version, change] of [
    [4, (m, old) => { m.compat.catalogVersion = old.compat.catalogVersion; }],
    [4, m => { m.compat.registryVersion += "-different"; }],
    [4, m => { m.models.reverse(); }],
    [5, (m, old) => { m.compat.registryObservedAt = old.compat.registryObservedAt; }],
    [5, (m, old) => { m.compat.registryVersion = old.compat.registryVersion; }],
    [6, m => { m.priceCards.reverse(); }],
    [6, m => { m.retractions[0].inVersion = 5; }],
    [6, m => { m.retractions[0].supersededBy = [m.priceCards[0].id]; }],
    [6, m => { m.retractions[0].supersededBy.push(m.retractions[0].supersededBy[0]); }],
    [7, m => { m.retractions[1].cardId = m.retractions[0].cardId; }],
    [7, m => { m.retractions[0].reason = "price_correction"; }],
    [9, m => { m.models.at(-1).pricingStatus = "unpriced"; }],
  ]) {
    const { manifest: held, digest: heldDigest } = verified.get(version - 1);
    const next = copy(version);
    change(next, held);
    await assert.rejects(assertCatalogManifestSuccessor({ held, heldDigest, next, digest }),
      { code: "CATALOG_NOT_APPEND_ONLY" });
  }
});

test("catalog data cannot modify plans, introduce aliases or redefine supported units", async () => {
  const renamed = copy(4);
  renamed.plans[0].label = "Different Plan";
  await assert.rejects(catalogContextFor(renamed), { code: "assertion_mismatch" });
  const inconsistent = copy(4);
  inconsistent.compat.registryVersion += "-different";
  await assert.rejects(catalogContextFor(inconsistent), { code: "compat_inconsistent" });
  for (const change of [
    card => { card.aliases = ["gpt-test-alt"]; },
    card => { card.components[0].price.per = "1000"; },
    card => { card.components = card.components.filter(c => c.usage_component !== "output_text_tokens"); },
  ]) {
    const changed = copy(5);
    change(changed.priceCards.at(-1));
    await recomputeRegistry(changed);
    await assert.rejects(catalogContextFor(changed),
      error => ["CATALOG_PRICE_CARDS_INVALID", "compiled_cards_changed"].includes(error.code));
  }
});

test("the memoized local pricer agrees with the ledger across a one-millisecond gap in either direction", async () => {
  const boundary = Date.parse(CATALOG_E2E_BOUNDARY);
  const time = offset => offset === null ? null : new Date(boundary + offset).toISOString();
  const gap = copy(6);
  const after = gap.priceCards.at(-1);
  after.effective.from = time(1);
  after.metadata.provenance.vendor_effective_from = after.effective.from;
  const catalog = await catalogContextFor(await recomputeRegistry(gap));
  const price = createAccountingPricer({ catalog });
  const facts = ({ coverageStatus, totalUsd, selectedPriceCardIds }) =>
    ({ coverageStatus, totalUsd, selectedPriceCardIds });
  for (const [offset, expectedRate] of [[1, "4"], [-1, "2"], [0, null], [2, "4"], [null, null],
    [0, null], [-2, "2"], [1, "4"], [0, null]]) {
    const event = { model: CATALOG_E2E_MODEL, timestamp: time(offset) };
    for (const quantity of [1_000_000, 0]) {
      const components = { input_uncached_tokens: quantity, input_cache_read_tokens: 0,
        input_cache_write_tokens: 0, output_text_tokens: 0, output_reasoning_tokens: 0 };
      const oracle = priceCodexUsageEvent({ ...event, components }, {
        registry: catalog.priceRegistry, apiServiceTier: "standard", priceEpochBasis: "event_time",
      });
      const result = price(event, components);
      assert.deepEqual(facts(result), facts(oracle));
      assert.equal(result.coverageStatus, expectedRate === null ? "unpriced" : "fully_priced");
      if (quantity && expectedRate !== null) assert.equal(result.totalUsd, expectedRate);
      if (quantity === 0 || expectedRate === null) assert.deepEqual(result.selectedPriceCardIds, []);
    }
  }
});
