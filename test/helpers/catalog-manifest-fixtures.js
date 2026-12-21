// Synthetic, content-free catalog-manifest fixtures for the client catalog
// tests (feed, route, bundled list).
//
// This synthetic sequence starts at test version 2, using the current
// compiled data with the historical transport vocabulary. The production
// version 2 is independently frozen in config/catalog/published. Each successor is
// derived from it with invented labels, models and cards
// (`gpt-test-catalog-*`, example.com evidence). Keys are generated per run
// (`catalog-test-*` ids) and injected as the only trust; nothing here is a
// pinned key, a real price change or a real model.
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign as signBytes } from "node:crypto";
import { readFileSync } from "node:fs";

import {
  APP_OFFICIAL_PRICE_CARDS,
  APP_PRICE_REGISTRY_MANIFEST,
  FAST_MODE_ASSUMED_MULTIPLIER,
} from "@app-usagemonitor/accounting";
import {
  REVIEWED_MODEL_CATALOG,
  REVIEWED_MODEL_CATALOG_VERSION,
} from "@app-usagemonitor/telemetry-contract";
import {
  CATALOG_ENVELOPE_FORMAT,
  activeCatalogPriceCards,
  canonicalCatalogPayloadText,
  catalogRegistrySha256,
  catalogSignedMessage,
  encodeBase64Url,
  projectCatalogManifestV2,
} from "@app-usagemonitor/telemetry-contract/catalog-manifest";

import { NODE_CATALOG_CRYPTO } from "../../src/platform/catalog-manifest-crypto.js";

export const digest = NODE_CATALOG_CRYPTO.digest;
export const MANIFEST_2_DIGEST = "38d9446c1ff8839b85fe30cadc857f8cf9e829ee88ead7a2bf316f440a8ba225";
export const NOVA_MODEL = "gpt-test-catalog-nova";
export const SYNTHETIC_OBSERVED_AT = "2026-12-12T00:00:00Z";

const GOLDEN = JSON.parse(readFileSync(new URL("../fixtures/catalog-golden-vectors-v1.json", import.meta.url), "utf8"));
const MANIFEST_2_INPUT = GOLDEN.realManifests["2"];
const historical = JSON.parse(readFileSync(
  new URL("../../config/catalog/published/manifest-0002.payload.json", import.meta.url), "utf8"));
const additions = REVIEWED_MODEL_CATALOG.filter((model) => model.provider === "openai_codex"
  && model.allowanceTrack === "primary" && !historical.models.some((older) => older.id === model.id));
const NOVA_URL = "https://example.com/test/nova-pricing";
const NOVA_EVIDENCE_VERSION = "test-nova-pricing-2026-10-01";
const NOVA_EVIDENCE_SHA256 = createHash("sha256").update("tibotattle-catalog-feed-test-nova").digest("hex");
const RELABELLED_MODEL = "gpt-5.4";
const RETRACTABLE_CARD = "openai:gpt-5.4-mini:batch:current:official-observed-2026-08-30";

function compiledProjectionInputs() {
  const registry = APP_PRICE_REGISTRY_MANIFEST;
  return {
    priceCards: APP_OFFICIAL_PRICE_CARDS,
    registryVersion: registry.version,
    registrySha256: registry.sha256,
    registryObservedAt: registry.observedAt,
    registrySources: registry.sources,
    registryHistoricalDefault: registry.historicalDefault,
    modelCatalog: REVIEWED_MODEL_CATALOG,
    modelCatalogVersion: REVIEWED_MODEL_CATALOG_VERSION,
    planTypes: historical.plans.map(({ id }) => id),
    planDisplayNames: Object.fromEntries(historical.plans.map(({ id, label }) => [id, label])),
    fastModeAssumedMultiplier: FAST_MODE_ASSUMED_MULTIPLIER,
    providers: MANIFEST_2_INPUT.providers,
    speeds: MANIFEST_2_INPUT.speeds,
  };
}

const MANIFEST_2 = Object.freeze(projectCatalogManifestV2(
  compiledProjectionInputs(),
  MANIFEST_2_INPUT.release,
  { publicPins: historical.display.publicPins,
    publicHidden: [...historical.display.publicHidden, ...additions.map(({ id }) => id)] },
));
assert.equal(digest(canonicalCatalogPayloadText(MANIFEST_2)), MANIFEST_2_DIGEST,
  "this binary's packages reproduce the synthetic baseline");

/** A fresh, mutable manifest 2 (version 2, compiled-equivalent on this binary). */
export function manifestTwo() {
  return structuredClone(MANIFEST_2);
}

/** The digest of a manifest's canonical payload. */
export function payloadDigest(manifest) {
  return digest(canonicalCatalogPayloadText(manifest));
}

function successorOf(previous, { activateAt, publishedAt } = {}) {
  const next = structuredClone(previous);
  next.version = previous.version + 1;
  next.previousVersion = previous.version;
  next.previousDigest = payloadDigest(previous);
  next.publishedAt = publishedAt ?? previous.publishedAt;
  next.activateAt = activateAt ?? previous.activateAt;
  next.projectedFromCommit = null;
  next.compat.catalogVersion = `${REVIEWED_MODEL_CATALOG_VERSION}-test.${next.version}`;
  return next;
}

/**
 * A label-only successor: compiled-equivalent on this binary (labels are not
 * part of the recognition core), so it needs no cache rebuild.
 */
export function relabelledSuccessor(previous, { activateAt, publishedAt, label } = {}) {
  const next = successorOf(previous, { activateAt, publishedAt });
  next.models.find((model) => model.id === RELABELLED_MODEL).label = label ?? `GPT-5.4 test ${next.version}`;
  return next;
}

/** Recompute the registry sources (compiled order, then new ones) and SHA from the active cards. */
export async function finalize(manifest, { extraSources = [] } = {}) {
  const active = activeCatalogPriceCards(manifest);
  const used = new Set(active.map((card) => card.metadata.provenance.evidence_version));
  manifest.compat.registrySources = [...structuredClone(APP_PRICE_REGISTRY_MANIFEST.sources), ...extraSources]
    .filter((source) => used.has(source.evidenceVersion));
  manifest.compat.registrySha256 = await catalogRegistrySha256(manifest, digest);
  return manifest;
}

function novaSource() {
  return {
    provider: "openai",
    url: NOVA_URL,
    observedAt: SYNTHETIC_OBSERVED_AT,
    evidenceVersion: NOVA_EVIDENCE_VERSION,
    evidenceUrls: [NOVA_URL],
    evidenceSha256: NOVA_EVIDENCE_SHA256,
  };
}

/** An unbanded Standard card for a synthetic model, shaped like a compiled card (key order kept). */
function syntheticCard({ id, model }) {
  const base = APP_OFFICIAL_PRICE_CARDS.find((card) => (
    card.model === "gpt-6.1-sol"
    && card.service_tier === "standard"
    && card.metadata?.total_input_context_band === "short"
  ));
  assert.ok(base, "a compiled short-band Standard card shapes the synthetic card");
  const card = structuredClone(base);
  card.id = id;
  card.model = model;
  delete card.aliases;
  card.effective = { from: "2026-10-01" };
  card.components = card.components
    .filter((component) => ["input_uncached_tokens", "input_cache_read_tokens", "output_text_tokens"]
      .includes(component.usage_component))
    .map(({ conditions: _conditions, ...component }) => component);
  delete card.metadata.total_input_context_band;
  delete card.metadata.alias_assumptions;
  card.source.name = "test-catalog-nova-pricing";
  card.source.url = NOVA_URL;
  card.source.retrieved_at = SYNTHETIC_OBSERVED_AT;
  card.source.version = NOVA_EVIDENCE_VERSION;
  const provenance = card.metadata.provenance;
  provenance.observed_at = SYNTHETIC_OBSERVED_AT;
  provenance.evidence_version = NOVA_EVIDENCE_VERSION;
  provenance.evidence_sha256 = NOVA_EVIDENCE_SHA256;
  provenance.evidence_urls = [NOVA_URL];
  provenance.vendor_effective_from = "2026-10-01";
  provenance.vendor_effective_to = null;
  provenance.historical_validity = "official_vendor_window";
  return card;
}

/**
 * A successor that adds the synthetic priced model and its card under a
 * later registry: a `manifest`-class context, usable only with catalog
 * extensions enabled.
 */
export async function extensionSuccessor(previous, {
  activateAt,
  model = NOVA_MODEL,
  registryObservedAt = SYNTHETIC_OBSERVED_AT,
} = {}) {
  const next = successorOf(previous, { activateAt });
  next.compat.registryVersion = `${APP_PRICE_REGISTRY_MANIFEST.version}-test.${next.version}`;
  next.compat.registryObservedAt = registryObservedAt;
  if (!next.models.some((row) => row.id === model)) {
    next.models.push({
      id: model,
      label: `GPT Test Catalog ${model.slice("gpt-test-catalog-".length)}`,
      provider: "openai_codex",
      allowanceTrack: "primary",
      pricingStatus: "published",
      priceModelId: model,
      hidden: false,
    });
    next.priceCards.push(syntheticCard({ id: `openai-${model}-standard-2026-10-01`, model }));
    next.display.publicPins.push({ modelId: model, family: model.slice("gpt-test-catalog-".length) });
  }
  return finalize(next, { extraSources: [novaSource()] });
}

/**
 * A successor that retracts a compiled card under a later registry: a
 * compiled-card change a newer release might accept (forward on this binary).
 */
export async function retractedCompiledCardSuccessor(previous) {
  const next = successorOf(previous);
  next.compat.registryVersion = `${APP_PRICE_REGISTRY_MANIFEST.version}-test.retracted.${next.version}`;
  next.compat.registryObservedAt = SYNTHETIC_OBSERVED_AT;
  next.retractions.push({ cardId: RETRACTABLE_CARD, inVersion: next.version, reason: "withdrawn", supersededBy: [] });
  return finalize(next);
}

/** A per-run Ed25519 key under a reserved test id, with its injected trust entry. */
export function catalogTestKey(keyId) {
  assert.ok(keyId.startsWith("catalog-test-"), "test keys use the reserved prefix");
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const raw = publicKey.export({ format: "der", type: "spki" }).subarray(12);
  return Object.freeze({
    keyId,
    privateKey,
    trust: Object.freeze({ keyId, publicKey: raw.toString("base64") }),
  });
}

/** A canonical `catalog-envelope-v1` text over `payloadText` (canonical by default). */
export function envelopeForPayloadText(payloadText, key, { signedText = payloadText } = {}) {
  const payloadBytes = Buffer.from(payloadText, "utf8");
  const signature = signBytes(null, catalogSignedMessage(Buffer.from(signedText, "utf8")), key.privateKey);
  return JSON.stringify({
    format: CATALOG_ENVELOPE_FORMAT,
    keyId: key.keyId,
    payload: encodeBase64Url(payloadBytes),
    signature: encodeBase64Url(signature),
  });
}

/** A signed envelope text for a manifest object. */
export function signedEnvelope(manifest, key) {
  return envelopeForPayloadText(canonicalCatalogPayloadText(manifest), key);
}

/** The cache stamp a refresh run writes under a manifest-identity context. */
export function manifestCacheStamp(manifest) {
  return {
    priceRegistryVersion: manifest.compat.registryVersion,
    priceRegistryObservedAt: manifest.compat.registryObservedAt,
    priceCatalogManifest: { version: manifest.version, digest: payloadDigest(manifest) },
  };
}

/** Today's (compiled) cache stamp. */
export function compiledCacheStamp() {
  return {
    priceRegistryVersion: APP_PRICE_REGISTRY_MANIFEST.version,
    priceRegistryObservedAt: APP_PRICE_REGISTRY_MANIFEST.observedAt,
  };
}
