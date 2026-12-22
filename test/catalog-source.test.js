import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import test from "node:test";

import {
  activeCatalogCards, bundledCatalogSource, catalogIdentities, catalogSourceDigests, projectCatalogManifestFromSource,
  readCatalogSource, renderCatalogOutputs, updateCatalogIdentities, validateCatalogSource,
} from "../scripts/lib/catalog-source.mjs";
import {
  assertCatalogManifestSuccessor, assertCatalogRuntimeCompatibility, canonicalCatalogPayloadText, validateCatalogManifest,
} from "@app-usagemonitor/telemetry-contract/catalog-manifest";

const sha = (text) => createHash("sha256").update(text).digest("hex");
const readJson = async (path) => JSON.parse(await readFile(new URL(path, import.meta.url), "utf8"));
const source = await readCatalogSource();
const bundled = await bundledCatalogSource(source);
const previous = await readJson("../config/catalog/published/manifest-0002.payload.json");
const release = {
  version: 3, previousVersion: 2,
  previousDigest: sha(canonicalCatalogPayloadText(previous)),
  projectedFromCommit: "cec1422032cd120e647a39e840a9bf6393ea71eb",
  publishedAt: "2026-12-20T23:33:34Z", activateAt: "2026-12-20T23:33:34Z",
};

test("reviewed source reproduces the bundled outputs and anchored manifest", async () => {
  assert.equal(bundled.models.length, 58);
  assert.equal(activeCatalogCards(bundled).length, 226);
  assert.equal(catalogSourceDigests(bundled).registry, "831a2bceaec118f1d29a4e2c81d9c5b807598075860a50b3efe80541b36b5b3f");
  const ledger = await readJson("../config/catalog/identities.json");
  assert.deepEqual(updateCatalogIdentities(ledger, source), ledger);
  const outputs = renderCatalogOutputs(bundled);
  for (const [path, text] of Object.entries(outputs)) {
    assert.equal(await readFile(new URL(`../${path}`, import.meta.url), "utf8"), text);
  }
  const manifest = projectCatalogManifestFromSource(bundled, { release, previous });
  await validateCatalogManifest(manifest, sha);
  await assertCatalogManifestSuccessor({ held: previous, heldDigest: release.previousDigest, next: manifest, digest: sha });
  assert.equal(sha(canonicalCatalogPayloadText(manifest)), "4deb6a24d3800f16a6b58ef0237fbed96a61f408e9f4bb92ff133fb31bbd365b");
});

test("a successor can add models, price an unpriced model and correct a card using only data", async () => {
  const held = projectCatalogManifestFromSource(bundled, { release, previous });
  const next = structuredClone(bundled);
  const sample = next.priceCards.find((card) => card.model === "gpt-5.4-nano"
    && card.service_tier === "standard" && !card.aliases
    && card.metadata.total_input_context_band === null && !Object.keys(card.effective).length);
  assert.ok(sample);
  const newId = "gpt-7-synthetic";
  const makeCard = (id) => {
    const card = structuredClone(sample);
    card.id = card.id.replaceAll(sample.model, id);
    card.model = id;
    card.effective = { from: "2026-12-21" };
    card.components = card.components.filter(({ usage_component }) => [
      "input_uncached_tokens", "input_cache_read_tokens", "input_cache_write_tokens",
      "input_cache_write_12h_tokens", "output_text_tokens",
    ].includes(usage_component));
    return card;
  };
  next.models.push({ id: newId, label: "GPT Synthetic", provider: "openai_codex",
    allowanceTrack: "primary", pricingStatus: "published", priceModelId: newId });
  next.display.publicHidden.push(newId);
  const forecast = next.models.find((model) => model.id === "gpt-6.1-astra");
  forecast.pricingStatus = "published";
  forecast.priceModelId = forecast.id;
  next.priceCards.push(makeCard(newId), makeCard(forecast.id));
  const old = next.priceCards.find((card) => card.id === sample.id);
  const correction = structuredClone(old);
  correction.id += ":synthetic-correction";
  correction.components[0].price.amount = "999";
  next.priceCards.push(correction);
  next.retractions.push({ cardId: old.id, inVersion: 4, reason: "price_correction", supersededBy: [correction.id] });
  next.registry.version = "app-official-api-prices-v0.13";
  next.registry.observedAt = "2026-12-21T00:00:00Z";
  next.modelCatalogVersion = "reviewed-model-catalog-synthetic-2";
  next.registry.sha256 = catalogSourceDigests(next).registry;
  validateCatalogSource(next);
  const manifest = projectCatalogManifestFromSource(next, {
    previous: held, release: { ...release, version: 4, previousVersion: 3,
      previousDigest: sha(canonicalCatalogPayloadText(held)),
      publishedAt: "2026-12-21T00:00:00Z", activateAt: "2026-12-21T00:00:00Z" },
  });
  await validateCatalogManifest(manifest, sha);
  await assertCatalogManifestSuccessor({ held, heldDigest: sha(canonicalCatalogPayloadText(held)), next: manifest, digest: sha });
  const runtime = { priceCards: bundled.priceCards, modelCatalog: bundled.models };
  assertCatalogRuntimeCompatibility(manifest, runtime);
  assert.ok(manifest.priceCards.some((card) => card.id === old.id));
  assert.equal(activeCatalogCards(next).some((card) => card.id === old.id), false);
  assert.equal(manifest.models.find((model) => model.id === forecast.id).pricingStatus, "published");
  assert.deepEqual(renderCatalogOutputs(await bundledCatalogSource(next)), renderCatalogOutputs(bundled));

  const revision = structuredClone(next);
  const correctedAgain = structuredClone(correction);
  correctedAgain.id += ":second-correction";
  correctedAgain.components[0].price.amount = "998";
  revision.priceCards.push(correctedAgain);
  revision.retractions.push({ cardId: correction.id, inVersion: 5, reason: "price_correction",
    supersededBy: [correctedAgain.id] });
  revision.registry.version = "app-official-api-prices-v0.14";
  revision.registry.observedAt = "2026-12-22T00:00:00Z";
  revision.registry.sha256 = catalogSourceDigests(revision).registry;
  const fifth = projectCatalogManifestFromSource(revision, {
    previous: manifest, release: { ...release, version: 5, previousVersion: 4,
      previousDigest: sha(canonicalCatalogPayloadText(manifest)),
      publishedAt: "2026-12-22T00:00:00Z", activateAt: "2026-12-22T00:00:00Z" },
  });
  await validateCatalogManifest(fifth, sha);
  await assertCatalogManifestSuccessor({ held: manifest, heldDigest: sha(canonicalCatalogPayloadText(manifest)),
    next: fifth, digest: sha });
  assertCatalogRuntimeCompatibility(fifth, runtime);
  const withdrawal = structuredClone(fifth);
  withdrawal.retractions.at(-1).reason = "withdrawn";
  assert.throws(() => assertCatalogRuntimeCompatibility(withdrawal, runtime));
});

test("source rejects corrupt identities, incomplete display and invalid evidence", () => {
  // The first historical card may already have been replaced.
  const corrupt = structuredClone(source);
  activeCatalogCards(corrupt)[0].components[0].price.amount = "invalid";
  assert.throws(() => validateCatalogSource(corrupt), /digest/);
  const missing = structuredClone(source);
  if (missing.display.publicHidden.length) missing.display.publicHidden.pop();
  else missing.display.publicPins.pop();
  assert.throws(() => validateCatalogSource(missing), /Incomplete public roster/);
  const evidence = structuredClone(source);
  const { evidence_version: version } = activeCatalogCards(evidence)[0].metadata.provenance;
  evidence.registry.sources.find(row => row.evidenceVersion === version).evidenceUrls.pop();
  assert.throws(() => validateCatalogSource(evidence), /Missing card evidence/);
  const duplicate = structuredClone(source);
  duplicate.models.push(duplicate.models[0]);
  assert.throws(() => validateCatalogSource(duplicate), /Duplicate/);
  const invalidPin = structuredClone(source);
  invalidPin.models.find((model) => model.id === invalidPin.display.publicPins[0].modelId).label = 'GPT-6 "Astra"';
  assert.throws(() => validateCatalogSource(invalidPin), /Invalid public model identity/);
});

test("a supersession retains the historic rate and introduces a new effective window", async () => {
  const held = projectCatalogManifestFromSource(bundled, { release, previous });
  const next = structuredClone(bundled);
  const old = next.priceCards.find((card) => card.model === "gpt-5.4-nano"
    && card.service_tier === "standard" && !card.aliases
    && card.metadata.total_input_context_band === null && !Object.keys(card.effective).length);
  const historic = structuredClone(old);
  historic.id += ":historic";
  historic.effective = { to: "2026-12-20" };
  const current = structuredClone(old);
  current.id += ":current";
  current.effective = { from: "2026-12-21" };
  current.components[0].price.amount = "999";
  next.priceCards.push(historic, current);
  next.retractions.push({ cardId: old.id, inVersion: 4, reason: "superseded",
    supersededBy: [historic.id, current.id] });
  next.registry.version = "app-official-api-prices-v0.13";
  next.registry.observedAt = "2026-12-21T00:00:00Z";
  next.registry.sha256 = catalogSourceDigests(next).registry;
  const candidate = projectCatalogManifestFromSource(next, {
    previous: held, release: { ...release, version: 4, previousVersion: 3,
      previousDigest: sha(canonicalCatalogPayloadText(held)),
      publishedAt: "2026-12-21T00:00:00Z", activateAt: "2026-12-21T00:00:00Z" },
  });
  await validateCatalogManifest(candidate, sha);
  await assertCatalogManifestSuccessor({ held, heldDigest: sha(canonicalCatalogPayloadText(held)),
    next: candidate, digest: sha });
  const runtime = { priceCards: bundled.priceCards, modelCatalog: bundled.models };
  assertCatalogRuntimeCompatibility(candidate, runtime);
  const invalid = structuredClone(candidate);
  invalid.retractions.at(-1).supersededBy.pop();
  assert.throws(() => assertCatalogRuntimeCompatibility(invalid, runtime));
});

test("identity ledger refuses reuse and records new versions explicitly", () => {
  const ledger = catalogIdentities(source);
  const next = structuredClone(source);
  next.models[0].label = "Changed label";
  assert.throws(() => updateCatalogIdentities(ledger, next, { record: true }), /Reused catalog/);
  next.modelCatalogVersion = "reviewed-model-catalog-synthetic-2";
  assert.throws(() => updateCatalogIdentities(ledger, next), /Unrecorded/);
  const recorded = updateCatalogIdentities(ledger, next, { record: true });
  assert.equal(recorded.catalog.length, 2);
  assert.throws(() => updateCatalogIdentities(recorded, source, { record: true }), /reused catalog/);
});
