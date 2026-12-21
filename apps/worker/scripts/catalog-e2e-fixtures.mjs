/**
 * Synthetic catalog release sequence for local acceptance tests. The v3
 * payload is the pinned unsigned baseline. Two Ed25519 keys are generated in
 * memory for each invocation. Only public keys and signed envelopes leave
 * this module. No production key or credentials are used.
 */
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { readFileSync } from "node:fs";
import {
  CATALOG_ENVELOPE_FORMAT, CATALOG_RELEASE_ANCHOR, activeCatalogPriceCards,
  canonicalCatalogPayloadText, catalogRegistrySha256, catalogSignedMessage,
  encodeBase64Url, validateCatalogManifest, assertCatalogManifestSuccessor,
} from "@app-usagemonitor/telemetry-contract/catalog-manifest";

export const CATALOG_E2E_MODEL = "gpt-test-catalog-nova";
export const CATALOG_E2E_BOUNDARY = "2026-12-21T12:00:00.500Z";
export const CATALOG_E2E_COMPILED_MODEL = "gpt-5.4-nano";
export const CATALOG_E2E_COMPILED_RATES = Object.freeze({ first: "0.2", changed: "0.4", corrected: "0.3" });
export const CATALOG_E2E_RATES = Object.freeze({ first: "2", changed: "4", corrected: "3" });
const EVIDENCE_URL = "https://example.com/test/catalog-nova";
const EVIDENCE = "test-catalog-nova-2026-12-21";
const sha = (text) => createHash("sha256").update(text, "utf8").digest("hex");
const anchorText = () => readFileSync(new URL("../../../config/catalog/published/manifest-0003.payload.json", import.meta.url), "utf8");

function nextRelease(previous) {
  const version = previous.version + 1;
  const at = `2026-12-21T0${version - 4}:00:00Z`;
  return {
    ...structuredClone(previous), version, previousVersion: previous.version,
    previousDigest: sha(canonicalCatalogPayloadText(previous)),
    publishedAt: at, activateAt: at, projectedFromCommit: null,
    compat: { ...structuredClone(previous.compat), catalogVersion: `test-catalog-${version}` },
  };
}

function setRegistryIdentity(manifest) {
  manifest.compat.registryVersion = `test-registry-${manifest.version}`;
  manifest.compat.registryObservedAt = manifest.publishedAt;
  const used = new Set(activeCatalogPriceCards(manifest).map((card) => card.metadata.provenance.evidence_version));
  manifest.compat.registrySources = manifest.compat.registrySources.filter((source) => used.has(source.evidenceVersion));
  manifest.compat.registrySha256 = sha(JSON.stringify(activeCatalogPriceCards(manifest)));
}

function firstCard(base, firstFrom) {
  const card = structuredClone(base.priceCards.find((entry) => entry.model === "gpt-6.1-sol"
    && entry.service_tier === "standard" && entry.metadata.total_input_context_band === "short"));
  card.id = "openai-test-nova-standard-first";
  card.model = CATALOG_E2E_MODEL;
  delete card.aliases;
  card.effective = { from: firstFrom };
  card.components = card.components.filter((component) =>
    ["input_uncached_tokens", "input_cache_read_tokens", "output_text_tokens"].includes(component.usage_component))
    .map(({ conditions: _conditions, ...component }) => ({ ...component,
      price: { ...component.price, amount: component.usage_component === "output_text_tokens" ? "10" : "2" } }));
  delete card.metadata.total_input_context_band;
  delete card.metadata.alias_assumptions;
  delete card.metadata.coverage_note;
  card.source = { name: "test-catalog-nova", url: EVIDENCE_URL, retrieved_at: "2026-12-21T00:00:00Z", version: EVIDENCE };
  card.metadata.provenance = {
    ...card.metadata.provenance, observed_at: card.source.retrieved_at, evidence_version: EVIDENCE,
    evidence_sha256: sha("synthetic catalog nova price evidence"), evidence_urls: [EVIDENCE_URL],
    vendor_effective_from: card.effective.from, vendor_effective_to: null,
    historical_validity: "official_vendor_window",
  };
  return card;
}

function replaceCard(previous, next, { correction, boundary }) {
  const old = activeCatalogPriceCards(previous).find((card) => card.model === CATALOG_E2E_MODEL
    && card.effective.to === undefined);
  const replacement = structuredClone(old);
  replacement.id = correction ? "openai-test-nova-standard-corrected" : "openai-test-nova-standard-after";
  replacement.effective.from = boundary;
  replacement.metadata.provenance.vendor_effective_from = boundary;
  replacement.components.find((component) => component.usage_component === "input_uncached_tokens").price.amount =
    correction ? CATALOG_E2E_RATES.corrected : CATALOG_E2E_RATES.changed;
  const replacements = [];
  if (!correction) {
    const before = structuredClone(old);
    before.id = "openai-test-nova-standard-before";
    before.effective.to = new Date(Date.parse(boundary) - 1).toISOString();
    before.metadata.provenance.vendor_effective_to = before.effective.to;
    replacements.push(before);
  }
  replacements.push(replacement);
  next.priceCards.push(...replacements);
  next.retractions.push({ cardId: old.id, inVersion: next.version,
    reason: correction ? "price_correction" : "superseded", supersededBy: replacements.map((card) => card.id) });
}

function replaceCompiledCard(previous, next, { correction, boundary }) {
  const old = activeCatalogPriceCards(previous).find((card) => card.model === CATALOG_E2E_COMPILED_MODEL
    && card.service_tier === "standard" && card.effective.to === undefined);
  if (!old) throw new Error("CATALOG_E2E_COMPILED_CARD_MISSING");
  const after = structuredClone(old);
  after.id = correction ? "openai-test-nano-standard-corrected" : "openai-test-nano-standard-after";
  after.effective = { from: boundary };
  after.components.find((component) => component.usage_component === "input_uncached_tokens").price.amount =
    correction ? CATALOG_E2E_COMPILED_RATES.corrected : CATALOG_E2E_COMPILED_RATES.changed;
  after.source = { name: "test-catalog-nova", url: EVIDENCE_URL, retrieved_at: "2026-12-21T00:00:00Z", version: EVIDENCE };
  after.metadata.provenance = { ...after.metadata.provenance, observed_at: after.source.retrieved_at,
    evidence_version: EVIDENCE, evidence_sha256: sha("synthetic catalog nova price evidence"),
    evidence_urls: [EVIDENCE_URL], vendor_effective_from: boundary, vendor_effective_to: null,
    historical_validity: "official_vendor_window" };
  const replacements = [];
  if (!correction) {
    const before = structuredClone(old);
    before.id = "openai-test-nano-standard-before";
    before.effective.to = new Date(Date.parse(boundary) - 1).toISOString();
    before.metadata.provenance.vendor_effective_to = before.effective.to;
    replacements.push(before);
  }
  replacements.push(after);
  next.priceCards.push(...replacements);
  next.retractions.push({ cardId: old.id, inVersion: next.version,
    reason: correction ? "price_correction" : "superseded", supersededBy: replacements.map((card) => card.id) });
}

/** Substitute synthetic public keys in the in-process Vite route only. */
export function catalogTestRouteKeys(trustedKeys) {
  return { name: "catalog-e2e-route-test-keys", enforce: "post", transform(source, id) {
    if (!id.endsWith("/src/catalog-manifest-keys.ts")) return null;
    return `${source}\nexport function catalogTrustedKeys(channel) {\n`
      + `if (channel !== "production") throw new Error("CATALOG_E2E_CHANNEL_INVALID");\n`
      + `return ${JSON.stringify(trustedKeys)};\n}`;
  } };
}

/** Build, validate and sign the full test-only chain. No private key is returned. */
export async function catalogE2eSequence({
  boundary = CATALOG_E2E_BOUNDARY, firstFrom = "2026-12-21T00:00:00.000Z", includeDisplayOnly = false,
} = {}) {
  const baseText = anchorText();
  if (sha(baseText) !== CATALOG_RELEASE_ANCHOR.digest) throw new Error("CATALOG_E2E_ANCHOR_CHANGED");
  const manifests = [JSON.parse(baseText)];
  const unpriced = nextRelease(manifests.at(-1));
  unpriced.models.push({ id: CATALOG_E2E_MODEL, label: "GPT Test Catalog Nova", provider: "openai_codex",
    allowanceTrack: "primary", pricingStatus: "unpriced", priceModelId: null, hidden: false });
  unpriced.display.publicHidden.push(CATALOG_E2E_MODEL);
  manifests.push(unpriced);
  const priced = nextRelease(unpriced);
  Object.assign(priced.models.at(-1), { pricingStatus: "published", priceModelId: CATALOG_E2E_MODEL });
  priced.display.publicHidden = priced.display.publicHidden.filter((id) => id !== CATALOG_E2E_MODEL);
  priced.display.publicPins.push({ modelId: CATALOG_E2E_MODEL, family: "nova" });
  priced.priceCards.push(firstCard(priced, firstFrom));
  priced.compat.registrySources.push({ provider: "openai", url: EVIDENCE_URL, observedAt: "2026-12-21T00:00:00Z",
    evidenceVersion: EVIDENCE, evidenceUrls: [EVIDENCE_URL], evidenceSha256: sha("synthetic catalog nova price evidence") });
  setRegistryIdentity(priced);
  manifests.push(priced);
  for (const correction of [false, true]) {
    const next = nextRelease(manifests.at(-1));
    replaceCard(manifests.at(-1), next, { correction, boundary });
    setRegistryIdentity(next);
    manifests.push(next);
  }
  for (const correction of [false, true]) {
    const next = nextRelease(manifests.at(-1));
    replaceCompiledCard(manifests.at(-1), next, { correction, boundary });
    setRegistryIdentity(next);
    manifests.push(next);
  }
  if (includeDisplayOnly) {
    const previous = manifests.at(-1);
    const display = nextRelease(previous);
    display.compat.catalogVersion = previous.compat.catalogVersion;
    display.display.publicPins.reverse();
    manifests.push(display);
  }
  // Both slots are trusted from the start. The first dated price change
  // switches signers while earlier catalog versions remain verifiable.
  const signers = ["catalog-test-rehearsal", "catalog-test-rehearsal-next"].map(keyId => ({
    keyId, ...generateKeyPairSync("ed25519"),
  }));
  const trustedKeys = signers.map(({ keyId, publicKey }) => ({
    keyId, publicKey: publicKey.export({ format: "der", type: "spki" }).subarray(12).toString("base64"),
  }));
  const digest = sha;
  const envelopes = [];
  for (const [index, manifest] of manifests.entries()) {
    await validateCatalogManifest(manifest, digest);
    if (index > 0) await assertCatalogManifestSuccessor({ held: manifests[index - 1],
      heldDigest: sha(canonicalCatalogPayloadText(manifests[index - 1])), next: manifest, digest });
    const payloadText = canonicalCatalogPayloadText(manifest);
    const bytes = Buffer.from(payloadText);
    const { keyId, privateKey } = signers[manifest.version < 6 ? 0 : 1];
    const signature = sign(null, catalogSignedMessage(bytes), privateKey);
    const envelopeText = JSON.stringify({ format: CATALOG_ENVELOPE_FORMAT, keyId,
      payload: encodeBase64Url(bytes), signature: encodeBase64Url(signature) });
    envelopes.push({ version: manifest.version, digest: sha(payloadText), envelopeText });
  }
  return { trustedKeys, envelopes };
}

// The retained-source fixture has usage in September. Publication and
// activation stay in December so a newly priced name covers earlier usage.
export const CATALOG_RETAINED_BOUNDARY = "2026-09-28T15:00:00.500Z";
export function retainedCatalogSequence() {
  return catalogE2eSequence({ boundary: CATALOG_RETAINED_BOUNDARY, firstFrom: "2026-09-01T00:00:00.000Z",
    includeDisplayOnly: true });
}
