#!/usr/bin/env node

/**
 * Golden vectors for the catalog manifest contract (schema v1 and v2, the
 * catalog-envelope-v1 envelope, successors, coverage, the token guard and
 * the recognition rule). The hosted facade and desktop use the same portable
 * contract. The fixture preserves independent expected results for both.
 *
 * MODES (one JSON receipt line on stdout; one JSON error line on stderr):
 *   write   Build the vectors, prove every one against the implementation,
 *           and write test/fixtures/catalog-golden-vectors-v1.json.
 *   check   Build them in memory and byte-compare with the committed file
 *           (CATALOG_GOLDEN_DRIFT on any difference).
 *
 * EXPECTATIONS ARE HAND-WRITTEN. Every expected code, detail, status and
 * roster is written here next to the construction that should produce it;
 * the generator runs the implementation and refuses to write when they
 * disagree, so a contract bug cannot be baked into the fixture. Digests and
 * signatures are computed (Ed25519 is deterministic).
 *
 * EXACTLY ONE FAULT per refusal vector: a vector that edits cards recomputes
 * `compat.registrySha256` and keeps the sources consistent, so the pinned
 * code is the fault the vector names, not a side effect.
 *
 * TEST KEYS. `catalog-test-golden-a` (seed = sha256(UTF-8
 * "tibotattle-catalog-golden-test-key-v1")) signs the vectors;
 * `catalog-test-golden-b` (seed = sha256(UTF-8
 * "tibotattle-catalog-golden-test-key-b-v1")) is used only for the wrong-key
 * negative. Seeds are re-derived on every run and never written to a file. No
 * pinned key id starts `catalog-test-`, and the golden envelopes are
 * CATALOG_KEY_UNTRUSTED under both real channels.
 *
 * GENERATED REFUSAL RECIPES (too large to commit; every consumer builds them
 * the same way, with the golden key id):
 *   envelope-bytes:N  the text "a" repeated N times;
 *   payload-bytes:N   JSON.stringify({ format: "catalog-envelope-v1",
 *                     keyId: "catalog-test-golden-a", payload: base64url(N
 *                     bytes of 0x61), signature: base64url(64 zero bytes) }).
 *
 * COVERAGE INPUTS from a fixture manifest m (`compiledFrom`):
 *   priceCards = activeCatalogPriceCards(m); modelCatalog = m.models without
 *   `hidden`; planTypes = m.plans ids; speeds = m.speeds; `modify:
 *   "add-plan:<id>"` then appends one compiled plan type.
 *
 * The root and hosted checks share test/fixtures/catalog-golden-vectors-v1.json.
 *
 * Run from apps/worker: node scripts/catalog-golden-vectors.mjs check
 */

import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  CATALOG_COMPILED_PROVIDERS,
  CATALOG_ED25519_ORDER_LE_HEX,
  CATALOG_ENVELOPE_FORMAT,
  CATALOG_ERROR_CODES,
  CATALOG_MANIFEST_0002_DIGEST,
  CATALOG_MANIFEST_SCHEMA_VERSION,
  CATALOG_MANIFEST_SCHEMA_VERSION_V2,
  CATALOG_MANIFEST_SCHEMA_VERSIONS,
  CATALOG_MAX_ENVELOPE_BYTES,
  CATALOG_MAX_PAYLOAD_BYTES,
  CATALOG_MAX_VERSION,
  CATALOG_PUBLIC_FAMILY_PATTERN,
  CATALOG_PUBLIC_ID_PATTERN,
  CATALOG_PUBLIC_LABEL_PATTERN,
  CATALOG_PUBLIC_ROSTER_MAX_PINS,
  CATALOG_REGISTRY_HISTORICAL_DEFAULT,
  CATALOG_SERVER_PRICING_SPEEDS,
  CATALOG_SIGNATURE_DOMAIN,
  CATALOG_TOKEN_PATTERN,
  CatalogManifestError,
  activeCatalogPriceCards,
  assertCatalogCoversCompiled,
  assertCatalogManifestSuccessor,
  canonicalCatalogPayloadText,
  catalogModelForObservedToken,
  catalogPublicRoster,
  catalogRegistryManifest,
  catalogSignedMessage,
  encodeBase64Url,
  guardCatalogToken,
  parseCanonicalCatalogPayload,
  signCatalogPayload,
  validateCatalogManifest,
  verifyCatalogEnvelope,
  webCryptoSha256Hex,
} from "../src/catalog-manifest.ts";
import { CATALOG_PINNED_KEYS, catalogTrustedKeys } from "../src/catalog-manifest-keys.ts";
// Reconstruct the immutable historical inputs from the pinned v2 payload.
// The independently pinned digests below detect any change to that archive.
const historical = JSON.parse(await readFile(new URL("../../../config/catalog/published/manifest-0002.payload.json", import.meta.url), "utf8"));
const CATALOG_MANIFEST_0002_RELEASE = {
  version: historical.version, previousVersion: historical.previousVersion, previousDigest: historical.previousDigest,
  publishedAt: historical.publishedAt, activateAt: historical.activateAt, projectedFromCommit: historical.projectedFromCommit,
};
const CATALOG_MANIFEST_0002_DISPLAY = historical.display;
const VENDORED_COMPILED_INPUTS_V2 = {
  registryVersion: historical.compat.registryVersion, registrySha256: historical.compat.registrySha256,
  registryObservedAt: historical.compat.registryObservedAt, modelCatalogVersion: historical.compat.catalogVersion,
  modelCatalog: historical.models.map(({ hidden, ...model }) => model),
  planTypes: historical.plans.map(({ id }) => id),
  planDisplayNames: Object.fromEntries(historical.plans.filter(({ label }) => label !== null).map(({ id, label }) => [id, label])),
  fastModeAssumedMultiplier: Number(historical.assertions.fastModeAssumedMultiplier),
  registrySources: historical.compat.registrySources, registryHistoricalDefault: historical.normalization.historicalDefault,
};
const projectManifest0002 = () => historical;

const WORKER_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const CATALOG_GOLDEN_VECTORS_FILE = resolve(WORKER_ROOT, "../../test/fixtures/catalog-golden-vectors-v1.json");
export const CATALOG_GOLDEN_VECTORS_SCHEMA_VERSION = "tibotattle-catalog-golden-vectors-v1";
export const CATALOG_GOLDEN_KEY_ID = "catalog-test-golden-a";
export const CATALOG_GOLDEN_KEY_SEED_TEXT = "tibotattle-catalog-golden-test-key-v1";
/** Hand-pinned: the public key and fingerprint the derived seed must produce. */
export const CATALOG_GOLDEN_PUBLIC_KEY = "nMJgy7l1+jf7q1nad6njtxbxwoGmtzm6mYV2PxQ72TA=";
export const CATALOG_GOLDEN_PUBLIC_KEY_SHA256 = "332988799a1f7183db4497ba09b0e6cd488f05ef409839eae580ce8c27aa3238";
export const CATALOG_GOLDEN_B_KEY_ID = "catalog-test-golden-b";
export const CATALOG_GOLDEN_B_KEY_SEED_TEXT = "tibotattle-catalog-golden-test-key-b-v1";
const MAX_FIXTURE_BYTES = 512 * 1024;
const ED25519_PKCS8_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");

export class CatalogGoldenError extends Error {
  constructor(code, detail = null) {
    super(code);
    this.code = code;
    this.detail = detail;
  }
}

function disagree(detail) {
  throw new CatalogGoldenError("CATALOG_GOLDEN_IMPLEMENTATION_DISAGREES", detail);
}

const clone = (value) => JSON.parse(JSON.stringify(value));
const sha256Hex = (value) => createHash("sha256").update(value).digest("hex");
const utf8 = (text) => new TextEncoder().encode(text);

// ---------------------------------------------------------------------------
// Keys and signing
// ---------------------------------------------------------------------------

/** A derived test key: seed = sha256(UTF-8 seedText), wrapped in the fixed Ed25519 PKCS#8 prefix. */
export async function catalogGoldenKey(seedText) {
  const seed = createHash("sha256").update(seedText, "utf8").digest();
  const pkcs8 = new Uint8Array(Buffer.concat([ED25519_PKCS8_PREFIX, seed]));
  seed.fill(0);
  const privateKey = await crypto.subtle.importKey("pkcs8", pkcs8, { name: "Ed25519" }, true, ["sign"]);
  const jwk = await crypto.subtle.exportKey("jwk", privateKey);
  const raw = Buffer.from(jwk.x, "base64url");
  return { pkcs8, privateKey, publicKey: raw.toString("base64"), sha256: sha256Hex(raw) };
}

/** Sign arbitrary payload bytes (canonical or not) into an envelope under keyId. */
async function signedEnvelope(key, keyId, payloadBytes) {
  const signature = new Uint8Array(await crypto.subtle.sign({ name: "Ed25519" }, key.privateKey,
    catalogSignedMessage(payloadBytes)));
  return envelopeText(keyId, payloadBytes, signature);
}

function envelopeText(keyId, payloadBytes, signature) {
  return JSON.stringify({ format: CATALOG_ENVELOPE_FORMAT, keyId, payload: encodeBase64Url(payloadBytes),
    signature: encodeBase64Url(signature) });
}

/** Canonical manifests go through the implementation's own signer. */
async function signManifest(key, manifest, keyId = CATALOG_GOLDEN_KEY_ID) {
  return (await signCatalogPayload({ payloadText: canonicalCatalogPayloadText(manifest), keyId,
    privateKeyPkcs8: key.pkcs8 })).envelopeText;
}

function decodeEnvelope(text) {
  const envelope = JSON.parse(text);
  return { ...envelope, payloadBytes: Buffer.from(envelope.payload, "base64url"),
    signatureBytes: Buffer.from(envelope.signature, "base64url") };
}

// ---------------------------------------------------------------------------
// The synthetic chain g1 -> g2 -> g3
// ---------------------------------------------------------------------------

const NORMALIZATION_V1 = Object.freeze({
  priceBasis: "official_api_price_not_subscription_allowance",
  currency: "USD",
  per: "1000000",
  priceEpochBasis: "event_time_when_registry_has_effective_evidence",
  tokenGuard: "catalog-token-guard-v1",
});

function goldenSource(evidenceVersion, url, observedAt) {
  return Object.freeze({ provider: "openai", url, observedAt, evidenceVersion, evidenceUrls: Object.freeze([url]),
    evidenceSha256: sha256Hex(`golden-evidence:${evidenceVersion}`) });
}

const SOURCE_A = goldenSource("golden-a", "https://example.com/a",
  "2026-01-01T00:00:00Z");
const SOURCE_G = goldenSource("golden-g", "https://example.com/g",
  "2026-02-01T00:00:00Z");
/** G re-reviewed in place: same provider and page, new evidence. */
const SOURCE_G_PRIME = goldenSource("golden-g2", "https://example.com/g",
  "2026-03-01T00:00:00Z");
const SOURCE_D = goldenSource("golden-d", "https://example.com/d",
  "2026-03-01T00:00:00Z");
const SOURCE_UNUSED = goldenSource("golden-z", "https://example.com/z",
  "2026-02-01T00:00:00Z");

function goldenCard({ id, model, tier = "standard", band = null, aliases = null, source, input }) {
  const conditions = band === "short" ? { max_total_input_tokens: "271999" }
    : band === "long" ? { min_total_input_tokens: "272000" } : null;
  const component = (usageComponent, amount) => ({
    usage_component: usageComponent,
    unit: "token",
    price: { amount, currency: "USD", per: "1000000" },
    ...(conditions === null ? {} : { conditions: { ...conditions } }),
  });
  return {
    schema_version: "0.1",
    id,
    provider: "openai",
    model,
    ...(aliases === null ? {} : { aliases: [...aliases] }),
    service_tier: tier,
    region: "global",
    effective: {},
    components: [component("input_uncached_tokens", input)],
    source: { name: "golden", url: source.url, retrieved_at: source.observedAt,
      version: source.evidenceVersion },
    metadata: {
      pricing_basis: NORMALIZATION_V1.priceBasis,
      api_service_tier: tier,
      subscription_speed_tier: null,
      ...(band === null ? {} : { total_input_context_band: band }),
      provenance: {
        observed_at: source.observedAt,
        evidence_version: source.evidenceVersion,
        evidence_sha256: source.evidenceSha256,
        evidence_hash_scope: "golden",
        evidence_urls: [...source.evidenceUrls],
        vendor_effective_from: null,
        vendor_effective_to: null,
        historical_validity: "official_vendor_window",
      },
      ...(aliases === null ? {} : {
        alias_assumptions: Object.fromEntries(aliases.map((alias) => [alias, "Synthetic alias."])),
      }),
    },
  };
}

function goldenModel(id, label, { allowanceTrack = "primary", pricingStatus = "published", priceModelId = id } = {}) {
  return { id, label, provider: "openai_codex", allowanceTrack, pricingStatus,
    priceModelId: pricingStatus === "unpriced" ? null : priceModelId, hidden: false };
}

const CARDS = {
  alphaShort: goldenCard({ id: "openai:golden-alpha:short:a", model: "golden-alpha", band: "short",
    source: SOURCE_A, input: "1" }),
  alphaLong: goldenCard({ id: "openai:golden-alpha:long:a", model: "golden-alpha", band: "long",
    source: SOURCE_A, input: "2" }),
  beta: goldenCard({ id: "openai:golden-beta:a", model: "golden-beta", aliases: ["golden-beta-wm"],
    source: SOURCE_A, input: "0.5" }),
  gamma: goldenCard({ id: "openai:golden-gamma:g", model: "golden-gamma", source: SOURCE_G,
    input: "3" }),
  gammaUltrafast: goldenCard({ id: "openai:golden-gamma:ultrafast:g", model: "golden-gamma", tier: "ultrafast",
    source: SOURCE_G, input: "6" }),
  alphaShortRev2: goldenCard({ id: "openai:golden-alpha:short:a-rev2", model: "golden-alpha",
    band: "short", source: SOURCE_A, input: "1.25" }),
  gammaRev2: goldenCard({ id: "openai:golden-gamma:g-rev2", model: "golden-gamma", source: SOURCE_G_PRIME,
    input: "3" }),
  gammaUltrafastRev2: goldenCard({ id: "openai:golden-gamma:ultrafast:g-rev2", model: "golden-gamma",
    tier: "ultrafast", source: SOURCE_G_PRIME, input: "6" }),
  delta: goldenCard({ id: "openai:golden-delta:d", model: "golden-delta", source: SOURCE_D,
    input: "0.25" }),
  omega: goldenCard({ id: "openai:golden-omega:d", model: "golden-omega", source: SOURCE_D,
    input: "0.75" }),
};

async function withRegistrySha(manifest) {
  manifest.compat.registrySha256 = await webCryptoSha256Hex(JSON.stringify(activeCatalogPriceCards(manifest)));
  return manifest;
}

async function digestOf(manifest) {
  return webCryptoSha256Hex(canonicalCatalogPayloadText(manifest));
}

/** g1: schema v1, version 1. */
async function buildG1() {
  return withRegistrySha({
    schemaVersion: CATALOG_MANIFEST_SCHEMA_VERSION,
    version: 1,
    previousVersion: null,
    previousDigest: null,
    publishedAt: "2026-01-01T00:00:00Z",
    activateAt: "2026-01-01T00:00:00Z",
    projectedFromCommit: null,
    compat: { registryVersion: "golden-registry-v1", registryObservedAt: "2026-01-01T00:00:00Z",
      registrySha256: "", catalogVersion: "golden-catalog-v1" },
    normalization: { ...NORMALIZATION_V1 },
    assertions: { fastModeAssumedMultiplier: "2" },
    providers: [{ id: "openai_codex", priceProvider: "openai", surface: "openai.responses" }],
    models: [
      goldenModel("golden-alpha", "Golden Alpha"),
      goldenModel("golden-beta", "Golden Beta"),
      goldenModel("golden-beta-wm", "Golden Beta WM", { pricingStatus: "assumed_alias", priceModelId: "golden-beta" }),
      goldenModel("golden-spark", "Golden Spark", { allowanceTrack: "spark", pricingStatus: "unpriced" }),
    ],
    priceCards: [clone(CARDS.alphaShort), clone(CARDS.alphaLong), clone(CARDS.beta)],
    retractions: [],
    speeds: [
      { billingSurface: "chatgpt_subscription", token: "standard", rule: "standard_counterfactual" },
      { billingSurface: "chatgpt_subscription", token: "fast", rule: "priority_ratio" },
    ],
    tiers: [{ priceProvider: "openai", token: "standard" }],
    plans: [{ id: "pro", label: "Pro" }, { id: "unknown", label: null }],
  });
}

/** The v2 key order: v1's keys with the v2 sub-keys appended, then display. */
function asV2(v1, { registrySources, display }) {
  const { compat, normalization, ...rest } = v1;
  const ordered = {};
  for (const key of ["version", "previousVersion", "previousDigest", "publishedAt", "activateAt",
    "projectedFromCommit"]) ordered[key] = rest[key];
  return {
    schemaVersion: CATALOG_MANIFEST_SCHEMA_VERSION_V2,
    ...ordered,
    compat: { ...compat, registrySources: registrySources.map((source) => clone(source)) },
    normalization: { ...normalization, historicalDefault: CATALOG_REGISTRY_HISTORICAL_DEFAULT },
    assertions: rest.assertions,
    providers: rest.providers,
    models: rest.models,
    priceCards: rest.priceCards,
    retractions: rest.retractions,
    speeds: rest.speeds,
    tiers: rest.tiers,
    plans: rest.plans,
    display: clone(display),
  };
}

/** g2: schema v2, version 2, the successor of g1 (adds gamma with Ultrafast, unpriced omega, sources A and G). */
async function buildG2(g1) {
  const next = clone(g1);
  next.version = 2;
  next.previousVersion = 1;
  next.previousDigest = await digestOf(g1);
  next.publishedAt = "2026-02-01T00:00:00Z";
  next.activateAt = "2026-02-01T00:00:00Z";
  next.compat.registryVersion = "golden-registry-v2";
  next.compat.registryObservedAt = "2026-02-01T00:00:00Z";
  next.compat.catalogVersion = "golden-catalog-v2";
  next.tiers.push({ priceProvider: "openai", token: "ultrafast" });
  next.speeds.push({ billingSurface: "chatgpt_subscription", token: "ultrafast", rule: "exact_tier_card" });
  next.models.push(goldenModel("golden-gamma", "Golden Γ × Gamma"));
  next.models.push(goldenModel("golden-omega", "Golden Omega", { pricingStatus: "unpriced" }));
  next.priceCards.push(clone(CARDS.gamma), clone(CARDS.gammaUltrafast));
  return withRegistrySha(asV2(next, {
    registrySources: [SOURCE_A, SOURCE_G],
    display: {
      publicPins: [{ modelId: "golden-alpha", family: "alpha" }, { modelId: "golden-gamma", family: "gamma" }],
      publicHidden: ["golden-beta", "golden-beta-wm", "golden-omega"],
    },
  }));
}

/**
 * g3: schema v2, version 3, the successor of g2. Re-reviews source G in place
 * (both gamma cards retracted as superseded, -rev2 copies cite G'), corrects
 * one alpha price (retracted, -rev2 cites A), adds delta (source D), prices
 * omega (unpriced -> published, card cites D), relabels beta, and moves gamma
 * from the pins to the hidden list while pinning delta.
 */
async function buildG3(g2) {
  const next = clone(g2);
  next.version = 3;
  next.previousVersion = 2;
  next.previousDigest = await digestOf(g2);
  next.publishedAt = "2026-03-01T00:00:00Z";
  next.activateAt = "2026-03-01T00:00:00Z";
  next.compat.registryVersion = "golden-registry-v3";
  next.compat.registryObservedAt = "2026-03-01T00:00:00Z";
  next.compat.catalogVersion = "golden-catalog-v3";
  next.compat.registrySources = [clone(SOURCE_A), clone(SOURCE_G_PRIME), clone(SOURCE_D)];
  next.priceCards.push(clone(CARDS.alphaShortRev2), clone(CARDS.gammaRev2), clone(CARDS.gammaUltrafastRev2),
    clone(CARDS.delta), clone(CARDS.omega));
  next.retractions.push(
    { cardId: CARDS.alphaShort.id, inVersion: 3, reason: "price_correction", supersededBy: [CARDS.alphaShortRev2.id] },
    { cardId: CARDS.gamma.id, inVersion: 3, reason: "superseded", supersededBy: [CARDS.gammaRev2.id] },
    { cardId: CARDS.gammaUltrafast.id, inVersion: 3, reason: "superseded", supersededBy: [CARDS.gammaUltrafastRev2.id] },
  );
  next.models.find((model) => model.id === "golden-beta").label = "Golden Beta (relabelled)";
  Object.assign(next.models.find((model) => model.id === "golden-omega"),
    { pricingStatus: "published", priceModelId: "golden-omega" });
  next.models.push(goldenModel("golden-delta", "Golden Delta"));
  next.display = {
    publicPins: [{ modelId: "golden-alpha", family: "alpha" }, { modelId: "golden-delta", family: "delta" }],
    publicHidden: ["golden-beta", "golden-beta-wm", "golden-gamma", "golden-omega"],
  };
  return withRegistrySha(next);
}

// ---------------------------------------------------------------------------
// Vector tables
// ---------------------------------------------------------------------------

/** The token-guard table: the values test/catalog-manifest.spec.ts already used (each consumer adds `undefined`). */
const TOKEN_GUARD = [
  ...["gpt-6-sol", "Claude-Opus-5", "claude-haiku-4-5-20251001", "self_serve_business_prolite",
    "anthropic.claude-v2:1", "arn:aws:bedrock:us-east-1:123456789012:inference-profile", "123456789012",
    "x".repeat(64), "a"].map((value) => ({ value, status: "token" })),
  ...["arn:aws:bedrock:us-east-1:123456789012:foundation-model/anthropic.claude", "x".repeat(65), "gpt 5", "gpt/5",
    "gpt@5", "gpt-5\n", "gpt-é", "\u0000", 5, {}, []].map((value) => ({ value, status: "unrecognized" })),
  ...[null, ""].map((value) => ({ value, status: "missing" })),
];

/** Signs the variant of `base` that `edit` makes, recomputing the registry SHA unless told not to. */
async function signedVariant(key, base, edit, { recomputeSha = true } = {}) {
  const manifest = clone(base);
  edit(manifest);
  if (recomputeSha) await withRegistrySha(manifest);
  return signManifest(key, manifest);
}

/** Envelope-level variants of an envelope text: the JSON object with one change. */
function envelopeVariant(text, edit) {
  const envelope = JSON.parse(text);
  return edit(envelope);
}

function flipPayloadByte(text) {
  // Flip one ASCII digit inside the payload bytes (stays valid UTF-8), keep the signature.
  const envelope = decodeEnvelope(text);
  const bytes = new Uint8Array(envelope.payloadBytes);
  const index = bytes.findIndex((byte, at) => at > 100 && byte >= 0x31 && byte <= 0x38);
  bytes[index] += 1;
  return envelopeText(envelope.keyId, bytes, envelope.signatureBytes);
}

function malleateSignature(text) {
  // S + L (little-endian, 256-bit): verifies on a lenient backend, refused as non-canonical.
  const envelope = decodeEnvelope(text);
  const signature = new Uint8Array(envelope.signatureBytes);
  const order = Buffer.from(CATALOG_ED25519_ORDER_LE_HEX, "hex");
  let carry = 0;
  for (let index = 0; index < 32; index += 1) {
    const sum = signature[32 + index] + order[index] + carry;
    signature[32 + index] = sum & 0xff;
    carry = sum >> 8;
  }
  if (carry !== 0) throw new Error("S + L overflowed 256 bits");
  return envelopeText(envelope.keyId, envelope.payloadBytes, signature);
}

/** Generated refusals: built by every consumer from the recipe (see the module header). */
export function catalogGoldenRecipeEnvelope(recipe) {
  const [kind, count] = recipe.split(":");
  const size = Number(count);
  if (kind === "envelope-bytes") return "a".repeat(size);
  if (kind === "payload-bytes") {
    return envelopeText(CATALOG_GOLDEN_KEY_ID, new Uint8Array(size).fill(0x61), new Uint8Array(64));
  }
  throw new Error("unknown recipe");
}

/** The trust a vector names. */
export function catalogGoldenTrust(name, goldenPublicKey) {
  if (name === "golden") return [{ keyId: CATALOG_GOLDEN_KEY_ID, publicKey: goldenPublicKey }];
  if (name === "production" || name === "staging") return catalogTrustedKeys(name);
  if (name === "none") return [];
  throw new Error("unknown trust");
}

/** The coverage inputs a vector names (the module header's three-line rule). */
export function catalogGoldenCoverageInputs(manifest, modify) {
  const planTypes = manifest.plans.map((plan) => plan.id);
  if (modify !== null) {
    const [kind, id] = modify.split(":");
    if (kind !== "add-plan") throw new Error("unknown modify");
    planTypes.push(id);
  }
  return {
    priceCards: activeCatalogPriceCards(manifest),
    modelCatalog: manifest.models.map(({ hidden: _hidden, ...model }) => model),
    planTypes,
    speeds: manifest.speeds,
  };
}

async function buildFixture() {
  const golden = await catalogGoldenKey(CATALOG_GOLDEN_KEY_SEED_TEXT);
  if (golden.publicKey !== CATALOG_GOLDEN_PUBLIC_KEY || golden.sha256 !== CATALOG_GOLDEN_PUBLIC_KEY_SHA256) {
    disagree("testKey");
  }
  const goldenB = await catalogGoldenKey(CATALOG_GOLDEN_B_KEY_SEED_TEXT);
  const pinnedIds = new Set(Object.values(CATALOG_PINNED_KEYS).flatMap((slots) => Object.values(slots))
    .filter((entry) => entry !== null).map((entry) => entry.keyId));
  const pinnedKeys = new Set(Object.values(CATALOG_PINNED_KEYS).flatMap((slots) => Object.values(slots))
    .filter((entry) => entry !== null).map((entry) => entry.publicKey));
  for (const key of [golden, goldenB]) if (pinnedKeys.has(key.publicKey)) disagree("testKey.pinned");
  for (const id of pinnedIds) if (id.startsWith("catalog-test-")) disagree("pins.testPrefix");

  const g1 = await buildG1();
  const g2 = await buildG2(g1);
  const g3 = await buildG3(g2);
  const objects = { g1, g2, g3 };
  const manifests = {};
  for (const [name, manifest] of Object.entries(objects)) {
    const payloadText = canonicalCatalogPayloadText(manifest);
    manifests[name] = { payloadText, digest: await webCryptoSha256Hex(payloadText),
      envelopeText: await signManifest(golden, manifest) };
  }

  const roster = (pins) => pins.map(([id, label, family], order) => ({ id, label, family, order }));
  const accept = [
    { name: "g1", manifest: "g1", expect: { schemaVersion: CATALOG_MANIFEST_SCHEMA_VERSION, version: 1,
      registryManifest: null, publicRoster: null } },
    { name: "g2", manifest: "g2", expect: { schemaVersion: CATALOG_MANIFEST_SCHEMA_VERSION_V2, version: 2,
      registryManifest: { version: "golden-registry-v2", observedAt: "2026-02-01T00:00:00Z", sources: [SOURCE_A, SOURCE_G] },
      publicRoster: roster([["golden-alpha", "Golden Alpha", "alpha"], ["golden-gamma", "Golden Γ × Gamma", "gamma"]]) } },
    { name: "g3", manifest: "g3", expect: { schemaVersion: CATALOG_MANIFEST_SCHEMA_VERSION_V2, version: 3,
      registryManifest: { version: "golden-registry-v3", observedAt: "2026-03-01T00:00:00Z",
        sources: [SOURCE_A, SOURCE_G_PRIME, SOURCE_D] },
      publicRoster: roster([["golden-alpha", "Golden Alpha", "alpha"], ["golden-delta", "Golden Delta", "delta"]]) } },
  ].map(({ name, manifest, expect }) => {
    const object = objects[manifest];
    const registryManifest = expect.registryManifest === null ? null : {
      version: expect.registryManifest.version,
      sha256: object.compat.registrySha256,
      observedAt: expect.registryManifest.observedAt,
      priceBasis: NORMALIZATION_V1.priceBasis,
      historicalDefault: CATALOG_REGISTRY_HISTORICAL_DEFAULT,
      sources: clone(expect.registryManifest.sources),
    };
    return { name, manifest, expect: { schemaVersion: expect.schemaVersion, version: expect.version,
      digest: manifests[manifest].digest, keyId: CATALOG_GOLDEN_KEY_ID, registrySha256: object.compat.registrySha256,
      registryManifest, publicRoster: expect.publicRoster } };
  });

  const g1Envelope = manifests.g1.envelopeText;
  const g1Bytes = utf8(manifests.g1.payloadText);
  const g2Index = (id) => g2.models.findIndex((model) => model.id === id);
  const refuse = [];
  const add = (name, envelope, trust, code, detail) => refuse.push({ name, envelopeText: envelope, trust, code, detail });

  // Envelope structure.
  add("envelope-extra-key", envelopeVariant(g1Envelope, (envelope) => JSON.stringify({ ...envelope, extra: 1 })),
    "golden", "CATALOG_ENVELOPE_INVALID", null);
  add("envelope-reordered-keys", envelopeVariant(g1Envelope, (envelope) => JSON.stringify({ keyId: envelope.keyId,
    format: envelope.format, payload: envelope.payload, signature: envelope.signature })),
  "golden", "CATALOG_ENVELOPE_INVALID", null);
  add("envelope-trailing-whitespace", `${g1Envelope} `, "golden", "CATALOG_ENVELOPE_INVALID", null);
  const padding = "=".repeat((4 - (JSON.parse(g1Envelope).payload.length % 4)) % 4);
  if (padding === "") disagree("g1 payload needs base64 padding for the padded-payload vector");
  add("envelope-padded-payload", envelopeVariant(g1Envelope, (envelope) => JSON.stringify({ ...envelope,
    payload: `${envelope.payload}${padding}` })), "golden", "CATALOG_ENVELOPE_INVALID", "payload");
  add("envelope-wrong-format", envelopeVariant(g1Envelope, (envelope) => JSON.stringify({ ...envelope,
    format: "catalog-envelope-v2" })), "golden", "CATALOG_ENVELOPE_INVALID", "format");
  add("envelope-uppercase-key-id", envelopeVariant(g1Envelope, (envelope) => JSON.stringify({ ...envelope,
    keyId: "Catalog-test-golden-a" })), "golden", "CATALOG_ENVELOPE_INVALID", "keyId");
  add("envelope-63-byte-signature", envelopeText(CATALOG_GOLDEN_KEY_ID, g1Bytes,
    decodeEnvelope(g1Envelope).signatureBytes.subarray(0, 63)), "golden", "CATALOG_ENVELOPE_INVALID", "signature");

  // Keys and trust.
  add("unknown-key-id", envelopeVariant(g1Envelope, (envelope) => JSON.stringify({ ...envelope,
    keyId: "catalog-test-golden-z" })), "golden", "CATALOG_KEY_UNTRUSTED", "keyId");
  add("golden-under-production-pins", g1Envelope, "production", "CATALOG_KEY_UNTRUSTED", "keyId");
  add("golden-under-staging-pins", g1Envelope, "staging", "CATALOG_KEY_UNTRUSTED", "keyId");
  add("no-trusted-keys", g1Envelope, "none", "CATALOG_KEY_UNTRUSTED", "keyId");
  const impostor = await signManifest(golden, g1, "catalog-prod-2026a");
  add("golden-key-under-production-key-id", impostor, "production", "CATALOG_SIGNATURE_INVALID", null);
  add("golden-key-under-production-key-id-on-staging", impostor, "staging", "CATALOG_KEY_UNTRUSTED", "keyId");
  add("wrong-key-golden-b", await signManifest(goldenB, g1, CATALOG_GOLDEN_KEY_ID), "golden",
    "CATALOG_SIGNATURE_INVALID", null);

  // Signatures.
  add("flipped-payload-byte", flipPayloadByte(g1Envelope), "golden", "CATALOG_SIGNATURE_INVALID", null);
  add("signature-over-bare-payload", envelopeText(CATALOG_GOLDEN_KEY_ID, g1Bytes,
    new Uint8Array(await crypto.subtle.sign({ name: "Ed25519" }, golden.privateKey, g1Bytes))),
  "golden", "CATALOG_SIGNATURE_INVALID", null);
  add("signature-s-plus-l", malleateSignature(g1Envelope), "golden", "CATALOG_SIGNATURE_INVALID", null);

  // Payload bytes, each validly signed.
  const bom = new Uint8Array([0xef, 0xbb, 0xbf, ...g1Bytes]);
  add("payload-bom-prefixed", await signedEnvelope(golden, CATALOG_GOLDEN_KEY_ID, bom), "golden",
    "CATALOG_PAYLOAD_NOT_CANONICAL", null);
  add("payload-pretty-printed", await signedEnvelope(golden, CATALOG_GOLDEN_KEY_ID,
    utf8(JSON.stringify(g1, null, 2))), "golden", "CATALOG_PAYLOAD_NOT_CANONICAL", null);
  add("payload-duplicate-key", await signedEnvelope(golden, CATALOG_GOLDEN_KEY_ID,
    utf8(manifests.g1.payloadText.replace("\"version\":1,", "\"version\":1,\"version\":1,"))), "golden",
  "CATALOG_PAYLOAD_NOT_CANONICAL", null);
  const invalidUtf8 = new Uint8Array([...g1Bytes]);
  invalidUtf8[invalidUtf8.indexOf(0x7d, 1)] = 0xff;
  add("payload-invalid-utf8", await signedEnvelope(golden, CATALOG_GOLDEN_KEY_ID, invalidUtf8), "golden",
    "CATALOG_PAYLOAD_NOT_CANONICAL", null);

  // Schema versions.
  add("schema-version-v3", await signedVariant(golden, g2, (manifest) => {
    manifest.schemaVersion = "tibotattle-catalog-manifest-v3";
  }), "golden", "CATALOG_SCHEMA_VERSION_UNSUPPORTED", "schemaVersion");
  add("v1-with-display", await signedVariant(golden, g1, (manifest) => {
    manifest.display = clone(g2.display);
  }), "golden", "CATALOG_SCHEMA_INVALID", "manifest");

  // Display.
  add("display-unclassified-primary-model", await signedVariant(golden, g2, (manifest) => {
    manifest.display.publicHidden = manifest.display.publicHidden.filter((id) => id !== "golden-omega");
  }), "golden", "CATALOG_DISPLAY_INVALID", `display.models[${g2Index("golden-omega")}]`);
  add("display-pin-on-hidden-model", await signedVariant(golden, g2, (manifest) => {
    manifest.models.find((model) => model.id === "golden-gamma").hidden = true;
  }), "golden", "CATALOG_DISPLAY_INVALID", "display.publicPins[1].modelId");
  add("display-pin-on-unpriced-model", await signedVariant(golden, g2, (manifest) => {
    manifest.display.publicHidden = manifest.display.publicHidden.filter((id) => id !== "golden-omega");
    manifest.display.publicPins.push({ modelId: "golden-omega", family: "omega" });
  }), "golden", "CATALOG_DISPLAY_INVALID", "display.publicPins[2].modelId");
  add("display-pin-on-spark-model", await signedVariant(golden, g2, (manifest) => {
    manifest.display.publicPins.push({ modelId: "golden-spark", family: "spark" });
  }), "golden", "CATALOG_DISPLAY_INVALID", "display.publicPins[2].modelId");
  add("display-pin-on-assumed-alias", await signedVariant(golden, g2, (manifest) => {
    manifest.display.publicHidden = manifest.display.publicHidden.filter((id) => id !== "golden-beta-wm");
    manifest.display.publicPins.push({ modelId: "golden-beta-wm", family: "beta" });
  }), "golden", "CATALOG_DISPLAY_INVALID", "display.publicPins[2].modelId");
  add("display-duplicate-pin", await signedVariant(golden, g2, (manifest) => {
    manifest.display.publicPins.push({ modelId: "golden-alpha", family: "alpha" });
  }), "golden", "CATALOG_DISPLAY_INVALID", "display.publicPins[2].modelId");
  add("display-pinned-and-hidden", await signedVariant(golden, g2, (manifest) => {
    manifest.display.publicHidden.push("golden-alpha");
  }), "golden", "CATALOG_DISPLAY_INVALID", "display.publicHidden[3]");
  add("display-bad-family", await signedVariant(golden, g2, (manifest) => {
    manifest.display.publicPins[1].family = "Gamma";
  }), "golden", "CATALOG_DISPLAY_INVALID", "display.publicPins[1].family");
  add("display-unpublishable-label", await signedVariant(golden, g2, (manifest) => {
    manifest.models.find((model) => model.id === "golden-gamma").label = " Golden Gamma";
  }), "golden", "CATALOG_DISPLAY_INVALID", "display.publicPins[1].modelId");
  add("display-no-pins", await signedVariant(golden, g2, (manifest) => {
    manifest.display.publicHidden.push(...manifest.display.publicPins.map((pin) => pin.modelId));
    manifest.display.publicPins = [];
  }), "golden", "CATALOG_DISPLAY_INVALID", "display.publicPins");

  // Sources (active-registry semantics).
  add("sources-unused-source", await signedVariant(golden, g2, (manifest) => {
    manifest.compat.registrySources.push(clone(SOURCE_UNUSED));
  }), "golden", "CATALOG_PRICE_CARDS_INVALID", "compat.registrySources[2]");
  add("sources-retracted-only-source", await signedVariant(golden, g3, (manifest) => {
    manifest.compat.registrySources.push(clone(SOURCE_G));
  }), "golden", "CATALOG_PRICE_CARDS_INVALID", "compat.registrySources[3]");
  add("sources-card-cites-unlisted-source", await signedVariant(golden, g2, (manifest) => {
    manifest.compat.registrySources[1] = clone(SOURCE_G_PRIME);
  }), "golden", "CATALOG_PRICE_CARDS_INVALID", "priceCards[3].metadata.provenance");

  // Lowercase and the reverse alias rule.
  const betaIndex = g2.priceCards.findIndex((card) => card.id === CARDS.beta.id);
  add("alias-without-model-row", await signedVariant(golden, g2, (manifest) => {
    const card = manifest.priceCards[betaIndex];
    card.aliases.push("golden-beta-xx");
    card.metadata.alias_assumptions["golden-beta-xx"] = "Synthetic alias.";
  }), "golden", "CATALOG_PRICE_CARDS_INVALID", `priceCards[${betaIndex}].aliases[1]`);
  add("uppercase-model-id", await signedVariant(golden, g2, (manifest) => {
    manifest.models.find((model) => model.id === "golden-omega").id = "Golden-Omega";
    manifest.display.publicHidden = manifest.display.publicHidden.map((id) => (id === "golden-omega"
      ? "Golden-Omega" : id));
  }), "golden", "CATALOG_SCHEMA_INVALID", `models[${g2Index("golden-omega")}].id`);
  add("uppercase-card-alias", await signedVariant(golden, g2, (manifest) => {
    const card = manifest.priceCards[betaIndex];
    card.aliases = ["Golden-Beta-WM"];
    card.metadata.alias_assumptions = { "Golden-Beta-WM": "Synthetic alias." };
  }), "golden", "CATALOG_PRICE_CARDS_INVALID", `priceCards[${betaIndex}].aliases[0]`);

  // Speeds, registry SHA and the token grammar.
  add("exact-tier-speed-without-tier", await signedVariant(golden, g2, (manifest) => {
    manifest.speeds.push({ billingSurface: "claude_subscription", token: "ultrafast", rule: "exact_tier_card" });
  }), "golden", "CATALOG_SCHEMA_INVALID", "speeds[3].rule");
  add("registry-sha-mismatch", await signedVariant(golden, g2, (manifest) => {
    manifest.compat.registrySha256 = "0".repeat(64);
  }, { recomputeSha: false }), "golden", "CATALOG_REGISTRY_SHA_MISMATCH", "compat.registrySha256");
  add("out-of-grammar-token", await signedVariant(golden, g2, (manifest) => {
    manifest.plans[0].id = "plan/pro";
  }), "golden", "CATALOG_TOKEN_OUT_OF_GRAMMAR", "plans[0].id");

  const generatedRefusals = [
    { name: "envelope-over-cap", recipe: `envelope-bytes:${CATALOG_MAX_ENVELOPE_BYTES + 1}`,
      code: "CATALOG_ENVELOPE_TOO_LARGE", detail: null },
    { name: "payload-over-cap", recipe: `payload-bytes:${CATALOG_MAX_PAYLOAD_BYTES + 1}`,
      code: "CATALOG_PAYLOAD_TOO_LARGE", detail: null },
  ];

  // Successors. Every next payload is itself a valid manifest.
  const nextText = async (manifest) => canonicalCatalogPayloadText(await withRegistrySha(manifest));
  const g1PrimeAtVersion3 = (() => {
    const { display: _display, ...rest } = clone(g2);
    const { registrySources: _sources, ...compat } = rest.compat;
    const { historicalDefault: _default, ...normalization } = rest.normalization;
    return { ...rest, schemaVersion: CATALOG_MANIFEST_SCHEMA_VERSION, version: 3, previousVersion: 2,
      previousDigest: manifests.g2.digest, compat, normalization,
      speeds: rest.speeds.filter((speed) => speed.rule !== "exact_tier_card") };
  })();
  const g1Successor = async (edit) => {
    const next = clone(g1);
    next.version = 2;
    next.previousVersion = 1;
    next.previousDigest = manifests.g1.digest;
    edit(next);
    return nextText(next);
  };
  const g3Variant = async (edit) => {
    const next = clone(g3);
    edit(next);
    return nextText(next);
  };
  const successors = [
    { name: "g1-to-g2", held: "g1", next: "g2", code: null, detail: null },
    { name: "g2-to-g3", held: "g2", next: "g3", code: null, detail: null },
    { name: "g2-to-v1-schema-at-version-3", held: "g2", next: null, nextPayloadText: await nextText(g1PrimeAtVersion3),
      code: "CATALOG_NOT_APPEND_ONLY", detail: "schemaVersion" },
    { name: "g1-to-g3-gap", held: "g1", next: "g3", code: "CATALOG_VERSION_GAP", detail: "version" },
    { name: "g2-to-g2-regression", held: "g2", next: "g2", code: "CATALOG_VERSION_REGRESSION", detail: "version" },
    { name: "g2-to-g3-wrong-previous-digest", held: "g2", next: null,
      nextPayloadText: await g3Variant((manifest) => { manifest.previousDigest = "f".repeat(64); }),
      code: "CATALOG_CHAIN_MISMATCH", detail: "previousDigest" },
    { name: "g2-to-g3-published-becomes-unpriced", held: "g2", next: null,
      nextPayloadText: await g3Variant((manifest) => {
        Object.assign(manifest.models.find((model) => model.id === "golden-alpha"),
          { pricingStatus: "unpriced", priceModelId: null });
        manifest.display.publicPins = manifest.display.publicPins.filter((pin) => pin.modelId !== "golden-alpha");
        manifest.display.publicHidden.push("golden-alpha");
      }),
      code: "CATALOG_NOT_APPEND_ONLY", detail: `models[${g2Index("golden-alpha")}]` },
    { name: "g2-to-g3-allowance-track-changes", held: "g2", next: null,
      nextPayloadText: await g3Variant((manifest) => {
        manifest.models.find((model) => model.id === "golden-omega").allowanceTrack = "spark";
        manifest.display.publicHidden = manifest.display.publicHidden.filter((id) => id !== "golden-omega");
      }),
      code: "CATALOG_NOT_APPEND_ONLY", detail: `models[${g2Index("golden-omega")}]` },
    { name: "g1-to-v1-published-becomes-unpriced", held: "g1", next: null,
      nextPayloadText: await g1Successor((manifest) => {
        Object.assign(manifest.models.find((model) => model.id === "golden-beta"),
          { pricingStatus: "unpriced", priceModelId: null });
      }),
      code: "CATALOG_NOT_APPEND_ONLY", detail: "models[1]" },
    { name: "g1-to-v1-unpriced-becomes-published", held: "g1", next: null,
      nextPayloadText: await g1Successor((manifest) => {
        Object.assign(manifest.models.find((model) => model.id === "golden-spark"),
          { pricingStatus: "published", priceModelId: "golden-spark" });
        manifest.priceCards.push(goldenCard({ id: "openai:golden-spark:a", model: "golden-spark",
          source: SOURCE_A, input: "0.1" }));
      }),
      code: "CATALOG_NOT_APPEND_ONLY", detail: "models[3]" },
  ].map(({ nextPayloadText, ...entry }) => (nextPayloadText === undefined ? entry : { ...entry, nextPayloadText }));

  const coverage = [
    { name: "g3-covers-g2", manifest: "g3", compiledFrom: "g2", modify: null, code: null, detail: null },
    { name: "g2-does-not-cover-g3", manifest: "g2", compiledFrom: "g3", modify: null,
      code: "CATALOG_COMPILED_NOT_COVERED", detail: "compiled.priceCards[2]" },
    { name: "g1-does-not-cover-g2", manifest: "g1", compiledFrom: "g2", modify: null,
      code: "CATALOG_COMPILED_NOT_COVERED", detail: "compiled.priceCards[3]" },
    { name: "g2-does-not-cover-an-added-plan", manifest: "g2", compiledFrom: "g2", modify: "add-plan:plus",
      code: "CATALOG_COMPILED_NOT_COVERED", detail: "compiled.plans[2]" },
  ];

  const row = (id) => clone(g2.models.find((model) => model.id === id));
  const recognition = [
    { value: "golden-alpha", provider: null, expect: { status: "recognized", model: row("golden-alpha") } },
    { value: "GOLDEN-ALPHA", provider: null, expect: { status: "recognized", model: row("golden-alpha") } },
    { value: "golden-alpha", provider: "openai_codex", expect: { status: "recognized", model: row("golden-alpha") } },
    { value: "golden-spark", provider: null, expect: { status: "recognized", model: row("golden-spark") } },
    { value: "golden-omega", provider: null, expect: { status: "recognized", model: row("golden-omega") } },
    { value: "golden-beta-wm", provider: null, expect: { status: "recognized", model: row("golden-beta-wm") } },
    { value: "Golden-Zeta-2026", provider: null, expect: { status: "unseen", token: "Golden-Zeta-2026" } },
    { value: "golden-alpha-2026", provider: null, expect: { status: "unseen", token: "golden-alpha-2026" } },
    { value: "GOLDEN-ALPHA", provider: "anthropic_claude_code", expect: { status: "unseen", token: "GOLDEN-ALPHA" } },
    { value: "golden-sparK", provider: null, expect: { status: "unrecognized" } },
    { value: "golden/alpha", provider: null, expect: { status: "unrecognized" } },
    { value: "a".repeat(65), provider: null, expect: { status: "unrecognized" } },
    { value: "", provider: null, expect: { status: "missing" } },
    { value: null, provider: null, expect: { status: "missing" } },
  ].map((entry) => ({ manifest: "g2", ...entry }));

  const inputs = VENDORED_COMPILED_INPUTS_V2;
  const compiledInputs = {
    registryVersion: inputs.registryVersion,
    registrySha256: inputs.registrySha256,
    registryObservedAt: inputs.registryObservedAt,
    catalogVersion: inputs.modelCatalogVersion,
    catalogSha256: sha256Hex(JSON.stringify(inputs.modelCatalog)),
    planTypesSha256: sha256Hex(JSON.stringify(inputs.planTypes)),
    planDisplayNamesSha256: sha256Hex(JSON.stringify(inputs.planDisplayNames)),
    fastModeAssumedMultiplier: inputs.fastModeAssumedMultiplier,
    registrySourcesSha256: sha256Hex(JSON.stringify(inputs.registrySources)),
    registryHistoricalDefault: inputs.registryHistoricalDefault,
  };
  // Hand-pinned from the vendored 62ad218f inputs (CONTRACT baseline facts).
  const expectedCompiled = {
    registryVersion: "app-official-api-prices-v0.9",
    registrySha256: "d57a7443bb43a756f1458872897dfcfcafdde0893433fc83b1036d58184de78d",
    catalogSha256: "35efeb83cd34864315dbef2b9bc3d65beb23a5b8abbd4f35b69522f5fb854d18",
    planTypesSha256: "9c6e16484f99a20bfe87e65ab7b3d0ba3ffef04b476b85b14f67188dbcd4359a",
    planDisplayNamesSha256: "b8d4d9bd8b0c8653466ed9defbb0c2f2960a2806e5ac1c86e17fd95fe3c6eedc",
    fastModeAssumedMultiplier: 2,
    registrySourcesSha256: "c7b287c2e66138638e8449c397ccc7ccf52ef1f400ba35f20de0c58bcb4bc47d",
    registryHistoricalDefault: CATALOG_REGISTRY_HISTORICAL_DEFAULT,
  };
  for (const [key, value] of Object.entries(expectedCompiled)) {
    if (compiledInputs[key] !== value) disagree(`compiledInputs.${key}`);
  }

  const manifest2Text = canonicalCatalogPayloadText(projectManifest0002());
  if (await webCryptoSha256Hex(manifest2Text) !== CATALOG_MANIFEST_0002_DIGEST) disagree("realManifests.2");
  const realManifests = {
    2: {
      digest: CATALOG_MANIFEST_0002_DIGEST,
      payloadBytes: utf8(manifest2Text).byteLength,
      release: clone(CATALOG_MANIFEST_0002_RELEASE),
      display: clone(CATALOG_MANIFEST_0002_DISPLAY),
      providers: clone(CATALOG_COMPILED_PROVIDERS),
      speeds: clone(CATALOG_SERVER_PRICING_SPEEDS),
    },
  };

  return {
    schemaVersion: CATALOG_GOLDEN_VECTORS_SCHEMA_VERSION,
    generator: "apps/worker/scripts/catalog-golden-vectors.mjs",
    contract: {
      manifestSchemaVersions: [...CATALOG_MANIFEST_SCHEMA_VERSIONS],
      envelopeFormat: CATALOG_ENVELOPE_FORMAT,
      signatureDomain: CATALOG_SIGNATURE_DOMAIN,
      tokenPattern: CATALOG_TOKEN_PATTERN.source,
      maxEnvelopeBytes: CATALOG_MAX_ENVELOPE_BYTES,
      maxPayloadBytes: CATALOG_MAX_PAYLOAD_BYTES,
      maxVersion: CATALOG_MAX_VERSION,
      errorCodes: [...CATALOG_ERROR_CODES],
      ed25519OrderLeHex: CATALOG_ED25519_ORDER_LE_HEX,
      publicIdPattern: CATALOG_PUBLIC_ID_PATTERN.source,
      publicLabelPattern: CATALOG_PUBLIC_LABEL_PATTERN.source,
      publicFamilyPattern: CATALOG_PUBLIC_FAMILY_PATTERN.source,
      publicRosterMaxPins: CATALOG_PUBLIC_ROSTER_MAX_PINS,
    },
    testKey: {
      keyId: CATALOG_GOLDEN_KEY_ID,
      seedDerivation: `sha256(utf8(${JSON.stringify(CATALOG_GOLDEN_KEY_SEED_TEXT)}))`,
      publicKey: golden.publicKey,
      sha256: golden.sha256,
    },
    pinsSha256: sha256Hex(JSON.stringify(CATALOG_PINNED_KEYS)),
    manifests,
    accept,
    refuse,
    generatedRefusals,
    successors,
    coverage,
    tokenGuard: TOKEN_GUARD,
    recognition,
    compiledInputs,
    realManifests,
  };
}

// ---------------------------------------------------------------------------
// Evaluation: every vector against the implementation
// ---------------------------------------------------------------------------

async function outcome(work) {
  try {
    await work();
  } catch (error) {
    if (error instanceof CatalogManifestError) return { code: error.code, detail: error.detail };
    throw error;
  }
  return { code: null, detail: null };
}

function expectOutcome(name, actual, code, detail) {
  if (actual.code !== code || actual.detail !== detail) {
    disagree(`${name}: expected ${code} ${detail}, implementation gave ${actual.code} ${actual.detail}`);
  }
}

/**
 * Evaluate a fixture (built or committed) against this line's implementation.
 * Throws CATALOG_GOLDEN_IMPLEMENTATION_DISAGREES on the first difference;
 * returns the count of each table.
 */
export async function evaluateCatalogGoldenVectors(fixture) {
  const goldenTrust = catalogGoldenTrust("golden", fixture.testKey.publicKey);
  const parsed = {};
  for (const [name, entry] of Object.entries(fixture.manifests)) {
    const verified = await verifyCatalogEnvelope(entry.envelopeText, { trustedKeys: goldenTrust });
    if (verified.payloadText !== entry.payloadText || verified.digest !== entry.digest) disagree(`manifests.${name}`);
    parsed[name] = verified.manifest;
  }
  for (const vector of fixture.accept) {
    const verified = await verifyCatalogEnvelope(fixture.manifests[vector.manifest].envelopeText,
      { trustedKeys: goldenTrust });
    const actual = {
      schemaVersion: verified.manifest.schemaVersion,
      version: verified.version,
      digest: verified.digest,
      keyId: verified.keyId,
      registrySha256: verified.manifest.compat.registrySha256,
      registryManifest: catalogRegistryManifest(verified.manifest),
      publicRoster: catalogPublicRoster(verified.manifest),
    };
    if (JSON.stringify(actual) !== JSON.stringify(vector.expect)) disagree(`accept ${vector.name}`);
  }
  for (const vector of fixture.refuse) {
    const trustedKeys = catalogGoldenTrust(vector.trust, fixture.testKey.publicKey);
    expectOutcome(`refuse ${vector.name}`,
      await outcome(() => verifyCatalogEnvelope(vector.envelopeText, { trustedKeys })), vector.code, vector.detail);
  }
  for (const vector of fixture.generatedRefusals) {
    expectOutcome(`generated ${vector.name}`, await outcome(() => verifyCatalogEnvelope(
      catalogGoldenRecipeEnvelope(vector.recipe), { trustedKeys: goldenTrust })), vector.code, vector.detail);
  }
  for (const vector of fixture.successors) {
    const nextText = vector.nextPayloadText ?? fixture.manifests[vector.next].payloadText;
    const next = await validateCatalogManifest(parseCanonicalCatalogPayload(nextText), webCryptoSha256Hex);
    expectOutcome(`successor ${vector.name}`, await outcome(() => assertCatalogManifestSuccessor({
      held: parsed[vector.held], heldDigest: fixture.manifests[vector.held].digest, next, digest: webCryptoSha256Hex,
    })), vector.code, vector.detail);
  }
  for (const vector of fixture.coverage) {
    const compiled = catalogGoldenCoverageInputs(parsed[vector.compiledFrom], vector.modify);
    expectOutcome(`coverage ${vector.name}`, await outcome(() => assertCatalogCoversCompiled(
      parsed[vector.manifest], compiled, webCryptoSha256Hex)), vector.code, vector.detail);
  }
  for (const vector of fixture.tokenGuard) {
    if (guardCatalogToken(vector.value).status !== vector.status) disagree(`tokenGuard ${JSON.stringify(vector.value)}`);
  }
  for (const vector of fixture.recognition) {
    const actual = catalogModelForObservedToken(parsed[vector.manifest], vector.value,
      vector.provider === null ? {} : { provider: vector.provider });
    if (JSON.stringify(actual) !== JSON.stringify(vector.expect)) {
      disagree(`recognition ${JSON.stringify(vector.value)} ${vector.provider}`);
    }
  }
  return {
    manifests: Object.keys(fixture.manifests).length,
    accept: fixture.accept.length,
    refuse: fixture.refuse.length,
    generatedRefusals: fixture.generatedRefusals.length,
    successors: fixture.successors.length,
    coverage: fixture.coverage.length,
    tokenGuard: fixture.tokenGuard.length,
    recognition: fixture.recognition.length,
  };
}

/** The committed bytes: two-space JSON plus one newline, at most 512 KiB. */
export async function buildCatalogGoldenVectorsText() {
  const fixture = await buildFixture();
  const counts = await evaluateCatalogGoldenVectors(fixture);
  const text = `${JSON.stringify(fixture, null, 2)}\n`;
  const bytes = utf8(text).byteLength;
  if (bytes > MAX_FIXTURE_BYTES) throw new CatalogGoldenError("CATALOG_GOLDEN_TOO_LARGE", "fixture");
  return { text, bytes, counts, sha256: sha256Hex(text) };
}

export async function runCatalogGoldenVectorsTool(argv, { file = CATALOG_GOLDEN_VECTORS_FILE } = {}) {
  const [mode, ...rest] = argv;
  if (!["write", "check"].includes(mode) || rest.length !== 0) {
    throw new CatalogGoldenError("CATALOG_GOLDEN_USAGE", "mode");
  }
  const built = await buildCatalogGoldenVectorsText();
  if (mode === "write") {
    await writeFile(file, built.text, { mode: 0o644 });
  } else {
    let committed;
    try {
      committed = await readFile(file, "utf8");
    } catch {
      throw new CatalogGoldenError("CATALOG_GOLDEN_DRIFT", "missing");
    }
    if (committed !== built.text) throw new CatalogGoldenError("CATALOG_GOLDEN_DRIFT", "bytes");
  }
  return { status: "ok", mode, bytes: built.bytes, sha256: built.sha256, counts: built.counts };
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.stdout.write(`${JSON.stringify(await runCatalogGoldenVectorsTool(process.argv.slice(2)))}\n`);
  } catch (error) {
    const known = error instanceof CatalogGoldenError || error instanceof CatalogManifestError;
    process.stderr.write(`${JSON.stringify({
      status: "error",
      code: known ? error.code : "CATALOG_GOLDEN_FAILED",
      detail: known ? error.detail : null,
    })}\n`);
    process.exitCode = error instanceof CatalogGoldenError && error.code === "CATALOG_GOLDEN_USAGE" ? 2 : 1;
  }
}
