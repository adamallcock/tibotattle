import assert from "node:assert/strict";
import { createPublicKey, verify } from "node:crypto";
import { test } from "node:test";
import {
  CATALOG_RELEASE_ANCHOR, activeCatalogPriceCards, verifyCatalogEnvelope,
} from "@app-usagemonitor/telemetry-contract/catalog-manifest";
import {
  CATALOG_E2E_BOUNDARY, CATALOG_E2E_COMPILED_MODEL, CATALOG_E2E_COMPILED_RATES,
  CATALOG_E2E_MODEL, CATALOG_E2E_RATES, catalogE2eSequence,
} from "./catalog-e2e-fixtures.mjs";
import { createHash } from "node:crypto";

const digest = (text) => createHash("sha256").update(text).digest("hex");
function verifySignature({ publicKey, message, signature }) {
  const prefix = Buffer.from("302a300506032b6570032100", "hex");
  const key = createPublicKey({ key: Buffer.concat([prefix, publicKey]), format: "der", type: "spki" });
  return verify(null, message, key, signature);
}

test("signed synthetic successors preserve exact event boundaries and immutable history", async () => {
  const { trustedKeys, envelopes } = await catalogE2eSequence();
  assert.equal(trustedKeys.length, 2);
  const [first, next] = trustedKeys;
  assert.notEqual(first.keyId, next.keyId);
  assert.notEqual(first.publicKey, next.publicKey);
  for (const [entry, wrongSlot] of [[envelopes[2], next], [envelopes[3], first]]) {
    await assert.rejects(verifyCatalogEnvelope(entry.envelopeText, { trustedKeys: [wrongSlot], digest, verifySignature }),
      { code: "CATALOG_KEY_UNTRUSTED" });
  }
  const verified = [];
  for (const entry of envelopes) {
    const result = await verifyCatalogEnvelope(entry.envelopeText, { trustedKeys, digest, verifySignature });
    assert.equal(result.digest, entry.digest);
    assert.equal(result.keyId, entry.version < 6 ? first.keyId : next.keyId);
    verified.push(result.manifest);
  }
  assert.equal(envelopes[0].digest, CATALOG_RELEASE_ANCHOR.digest);
  assert.deepEqual(verified.map((m) => m.version), [3, 4, 5, 6, 7, 8, 9]);
  const model = (m) => m.models.find((entry) => entry.id === CATALOG_E2E_MODEL);
  assert.equal(model(verified[0]), undefined);
  assert.equal(model(verified[1]).pricingStatus, "unpriced");
  assert.equal(model(verified[2]).pricingStatus, "published");
  const cardFor = (m, name, at) => activeCatalogPriceCards(m).filter((card) => card.model === name
    && card.service_tier === "standard"
    && (!card.effective.from || Date.parse(card.effective.from) <= at)
    && (!card.effective.to || Date.parse(card.effective.to) >= at));
  const amount = (card) => card.components.find((c) => c.usage_component === "input_uncached_tokens").price.amount;
  const boundary = Date.parse(CATALOG_E2E_BOUNDARY);
  for (const [index, name, rates] of [[3, CATALOG_E2E_MODEL, CATALOG_E2E_RATES],
    [4, CATALOG_E2E_MODEL, CATALOG_E2E_RATES], [5, CATALOG_E2E_COMPILED_MODEL, CATALOG_E2E_COMPILED_RATES],
    [6, CATALOG_E2E_COMPILED_MODEL, CATALOG_E2E_COMPILED_RATES]]) {
    const before = cardFor(verified[index], name, boundary - 1);
    const after = cardFor(verified[index], name, boundary);
    assert.equal(before.length, 1);
    assert.equal(after.length, 1);
    assert.equal(amount(before[0]), rates.first);
    assert.equal(amount(after[0]), index === 3 || index === 5 ? rates.changed : rates.corrected);
  }
  assert.deepEqual(verified[5].priceCards.find((card) => card.id ===
    "openai:gpt-5.4-nano:standard:current:official-observed-2026-08-30"),
  verified[0].priceCards.find((card) => card.id ===
    "openai:gpt-5.4-nano:standard:current:official-observed-2026-08-30"));
  const bad = JSON.parse(envelopes[1].envelopeText);
  bad.signature = JSON.parse(envelopes[2].envelopeText).signature;
  await assert.rejects(verifyCatalogEnvelope(JSON.stringify(bad), { trustedKeys, digest, verifySignature }),
    { code: "CATALOG_SIGNATURE_INVALID" });
  await assert.rejects(verifyCatalogEnvelope(envelopes[0].envelopeText, { trustedKeys: [], digest, verifySignature }),
    { code: "CATALOG_KEY_UNTRUSTED" });
});

test("display-only successor preserves the pricing and model identities", async () => {
  const { trustedKeys, envelopes } = await catalogE2eSequence({ includeDisplayOnly: true });
  const read = async (entry) => (await verifyCatalogEnvelope(entry.envelopeText, { trustedKeys, digest, verifySignature })).manifest;
  const prior = await read(envelopes.at(-2));
  const display = await read(envelopes.at(-1));
  assert.equal(display.version, 10);
  assert.deepEqual(display.compat, prior.compat);
  assert.deepEqual(display.models, prior.models);
  assert.deepEqual(display.priceCards, prior.priceCards);
  assert.deepEqual(display.display.publicPins, [...prior.display.publicPins].reverse());
});
