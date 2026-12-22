/**
 * Local catalog contexts (K-MANIFEST KC-2a): the catalog a local read or
 * accounting run prices and recognises with.
 *
 * A context is either the compiled catalog or a signed catalog manifest that
 * the caller has already verified with the package port
 * (`verifyCatalogEnvelope`), checked here against this binary's compiled
 * catalog. The shared policy admits new reviewed identities and immutable
 * price replacements. The accounting engine checks its premium tier rules
 * before we allow a catalog to affect any local read or cache.
 *
 * Equivalence classes:
 * - `compiled`: this binary's own catalog (no manifest).
 * - `compiled_equivalent`: a manifest whose registry and Codex recognition
 *   core equal the compiled ones (labels may differ). It reuses the compiled
 *   price registry and recognition and keeps today's cache identity.
 * - `recognition_extension`: the compiled registry plus unpriced primary Codex
 *   models only; prices are identical, the cache identity names the manifest.
 * - `manifest`: a different registry, observed strictly after the compiled
 *   one (so no older binary can share its registry pair); it prices with the
 *   manifest's active cards.
 * Only `compiled_equivalent` is usable while catalog extensions are disabled.
 *
 * The manifest is local-only: nothing here reaches an upload. Contexts carry
 * no raw observed token, error text, URL or key material, and refusals are a
 * closed code (`LocalCatalogContextError`, message === code). A worker or
 * child process receives `transport` (`{ payloadText, digest }`) and rebuilds
 * the same context with `restoreLocalCatalogContext`.
 */
import {
  APP_OFFICIAL_PRICE_CARDS,
  APP_PRICE_REGISTRY_MANIFEST,
  COMPILED_LOCAL_PRICE_REGISTRY,
  FAST_MODE_ASSUMED_MULTIPLIER,
  createLocalPriceRegistry,
  deriveSpeedModeApiRatiosFromRegistry,
} from "@app-usagemonitor/accounting";
import {
  REVIEWED_MODEL_CATALOG,
  REVIEWED_MODEL_CATALOG_VERSION,
} from "@app-usagemonitor/telemetry-contract";
import {
  CATALOG_MAX_PAYLOAD_BYTES,
  CatalogManifestError,
  activeCatalogPriceCards,
  assertCatalogRuntimeCompatibility,
  canonicalCatalogPayloadText,
  catalogManifestSchemaRank,
  catalogRegistryManifest,
  parseCanonicalCatalogPayload,
  validateCatalogManifest,
} from "@app-usagemonitor/telemetry-contract/catalog-manifest";

import {
  COMPILED_CODEX_MODEL_RECOGNITION,
  createCodexModelRecognition,
} from "./export/index.js";
import { NODE_CATALOG_CRYPTO } from "./platform/index.js";

export const LOCAL_CATALOG_CONTEXT_SCHEMA_VERSION = "local-catalog-context-v1";

/** Tests and read-only clients can explicitly limit adoption to the compiled core. */
export const LOCAL_CATALOG_EXTENSIONS_ENABLED = true;

/** Closed refusal vocabulary; the feed maps each to a camelCase counter. */
export const LOCAL_CATALOG_CONTEXT_ERROR_CODES = Object.freeze([
  "schema_not_usable",
  "assertion_mismatch",
  "not_covering_compiled",
  "compiled_cards_changed",
  "compat_inconsistent",
  "compat_ambiguous",
  "extensions_disabled",
  "model_id_collision",
  "transport_invalid",
  "transport_digest_mismatch",
]);

const ERROR_CODE_SET = new Set(LOCAL_CATALOG_CONTEXT_ERROR_CODES);

/**
 * A manifest this binary cannot use. `forward` is true when the refusal may
 * mean the manifest is newer than this binary (a later release may accept it),
 * so a feed must keep it untouched rather than drop it. The message is the
 * code; nothing from the manifest is ever included.
 */
export class LocalCatalogContextError extends Error {
  constructor(code, { forward = false } = {}) {
    if (!ERROR_CODE_SET.has(code)) throw new TypeError("unknown local catalog context error code");
    if (typeof forward !== "boolean") throw new TypeError("forward must be a boolean");
    super(code);
    this.name = "LocalCatalogContextError";
    this.code = code;
    this.forward = forward;
  }
}

function refuse(code, forward = false) {
  throw new LocalCatalogContextError(code, { forward });
}

const CODEX_PROVIDER = "openai_codex";
const CONTEXT_SOURCES = new Set(["bundled", "fetched"]);
const HEX64 = /^[0-9a-f]{64}$/u;
const MAX_MANIFEST_VERSION = 2 ** 31 - 1;
/** Local projection bounds match the signed catalog manifest's card limits. */
export const LOCAL_CATALOG_MAX_PRICE_CARDS = 4096;
export const LOCAL_CATALOG_MAX_PRICE_CARD_ID_LENGTH = 160;
/** Presentation rows are bounded; recognition and pricing are not affected by the bound. */
const MAX_PRESENTATION_MODELS = 512;
/** Held + bundled manifests; generous, but a bound. */
const MAX_EQUIVALENT_MANIFEST_STAMPS = 256;
const TEXT_ENCODER = new TextEncoder();

const COMPILED_REGISTRY_PAIR = Object.freeze({
  priceRegistryVersion: APP_PRICE_REGISTRY_MANIFEST.version,
  priceRegistryObservedAt: APP_PRICE_REGISTRY_MANIFEST.observedAt,
});
const COMPILED_REGISTRY_IDENTITY_TEXT = JSON.stringify(APP_PRICE_REGISTRY_MANIFEST);
const COMPILED_COVERAGE_INPUTS = Object.freeze({
  priceCards: APP_OFFICIAL_PRICE_CARDS,
  modelCatalog: REVIEWED_MODEL_CATALOG,
});
const COMPILED_CODEX_MODEL_IDS = new Set(
  REVIEWED_MODEL_CATALOG
    .filter((model) => model.provider === CODEX_PROVIDER)
    .map((model) => model.id),
);

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isManifestStamp(value) {
  if (!isRecord(value)) return false;
  const keys = Object.keys(value);
  return keys.length === 2
    && Object.hasOwn(value, "version")
    && Object.hasOwn(value, "digest")
    && Number.isSafeInteger(value.version)
    && value.version >= 1
    && value.version <= MAX_MANIFEST_VERSION
    && typeof value.digest === "string"
    && HEX64.test(value.digest);
}

function sameManifestStamp(left, right) {
  return left.version === right.version && left.digest === right.digest;
}

/** The id-sorted `[id, allowanceTrack, pricingStatus, priceModelId]` rows; labels and hidden excluded. */
function recognitionCore(models) {
  return JSON.stringify(models
    .map((model) => [model.id, model.allowanceTrack, model.pricingStatus, model.priceModelId])
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0)));
}

/**
 * Rule 5: the Codex rows this binary recognises. Other providers, ids that are
 * not lowercase (schema v2 forbids them) and spark-track rows other than the
 * compiled spark identity are ignored and counted, never recognised.
 */
function keptCodexModels(models) {
  const kept = [];
  const ignored = { nonCodexProvider: 0, nonLowercase: 0, sparkTrackNotCompiled: 0 };
  for (const model of models) {
    if (model.provider !== CODEX_PROVIDER) {
      ignored.nonCodexProvider += 1;
    } else if (model.id !== model.id.toLowerCase()) {
      ignored.nonLowercase += 1;
    } else if (model.allowanceTrack === "spark" && !COMPILED_CODEX_MODEL_IDS.has(model.id)) {
      ignored.sparkTrackNotCompiled += 1;
    } else {
      kept.push(model);
    }
  }
  return { kept, ignoredModels: Object.freeze(ignored) };
}

function presentationModels(kept) {
  return Object.freeze(kept
    .map((model) => Object.freeze({
      id: model.id,
      label: model.label,
      provider: CODEX_PROVIDER,
      pricingStatus: model.pricingStatus === "unpriced" ? "known_unpriced" : "priced",
      allowanceTrack: model.allowanceTrack,
      hidden: model.hidden === true,
    }))
    .sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0))
    .slice(0, MAX_PRESENTATION_MODELS));
}

/** Every context has exactly these keys, in this order, whatever its class. */
function freezeContext({
  source,
  equivalence,
  manifestVersion,
  manifestDigest,
  activateAt,
  catalogVersion,
  priceRegistry,
  recognition,
  models,
  ignoredModels,
  cacheIdentity,
  equivalentManifestStamps,
  identityKey,
  transport,
}) {
  return Object.freeze({
    schemaVersion: LOCAL_CATALOG_CONTEXT_SCHEMA_VERSION,
    source,
    equivalence,
    manifestVersion,
    manifestDigest,
    activateAt,
    catalogVersion,
    priceRegistry,
    recognition,
    models,
    ignoredModels,
    cacheIdentity,
    equivalentManifestStamps,
    identityKey,
    transport,
  });
}

const CONTEXT_KEYS = Object.freeze([
  "schemaVersion", "source", "equivalence", "manifestVersion", "manifestDigest", "activateAt",
  "catalogVersion", "priceRegistry", "recognition", "models", "ignoredModels", "cacheIdentity",
  "equivalentManifestStamps", "identityKey", "transport",
]);

function compiledCacheIdentity() {
  return Object.freeze({ ...COMPILED_REGISTRY_PAIR, priceCatalogManifest: null });
}

function compiledIdentityKey() {
  return `compiled:${COMPILED_REGISTRY_PAIR.priceRegistryVersion}:${COMPILED_REGISTRY_PAIR.priceRegistryObservedAt}`;
}

const COMPILED_KEPT = keptCodexModels(REVIEWED_MODEL_CATALOG);

/** This binary's own catalog: the default everywhere and the only context without a manifest. */
export const COMPILED_LOCAL_CATALOG_CONTEXT = freezeContext({
  source: "compiled",
  equivalence: "compiled",
  manifestVersion: null,
  manifestDigest: null,
  activateAt: null,
  catalogVersion: REVIEWED_MODEL_CATALOG_VERSION,
  priceRegistry: COMPILED_LOCAL_PRICE_REGISTRY,
  recognition: COMPILED_CODEX_MODEL_RECOGNITION,
  models: presentationModels(COMPILED_KEPT.kept),
  ignoredModels: COMPILED_KEPT.ignoredModels,
  cacheIdentity: compiledCacheIdentity(),
  equivalentManifestStamps: Object.freeze([]),
  identityKey: compiledIdentityKey(),
  transport: null,
});

const COMPILED_RECOGNITION_CORE = recognitionCore(COMPILED_KEPT.kept);

/**
 * The caller's `verified` must be the port's verification result for exactly
 * these payload bytes. A mismatch is a programming error, not a manifest
 * refusal: the transport handed to workers is derived from these fields.
 */
async function verifiedManifest(verified) {
  if (!isRecord(verified) || !isRecord(verified.manifest)
      || typeof verified.payloadText !== "string"
      || typeof verified.digest !== "string" || !HEX64.test(verified.digest)
      || (verified.keyId !== null && typeof verified.keyId !== "string")
      || verified.version !== verified.manifest.version) {
    throw new TypeError("verified must be a catalog manifest verification result");
  }
  if (canonicalCatalogPayloadText(verified.manifest) !== verified.payloadText
      || await NODE_CATALOG_CRYPTO.digest(verified.payloadText) !== verified.digest) {
    throw new TypeError("verified must be a catalog manifest verification result");
  }
  return verified.manifest;
}

/**
 * Build the context for a verified catalog manifest, or refuse it with a
 * closed `LocalCatalogContextError`. `verified` is the package port's
 * `verifyCatalogEnvelope` result (or the equivalent rebuilt by
 * `restoreLocalCatalogContext`); `source` is `"bundled"` or `"fetched"`.
 */
export async function createLocalCatalogContext({
  verified,
  source,
  extensionsEnabled = LOCAL_CATALOG_EXTENSIONS_ENABLED,
} = {}) {
  if (!CONTEXT_SOURCES.has(source)) throw new TypeError("source must be bundled or fetched");
  if (typeof extensionsEnabled !== "boolean") throw new TypeError("extensionsEnabled must be a boolean");
  const manifest = await verifiedManifest(verified);
  const digest = verified.digest;

  // 1. Schema v2 or later. Version 1 (schema v1) is the chain root and is
  //    never content (R-V1): selecting it means "the compiled catalog".
  if (catalogManifestSchemaRank(manifest.schemaVersion) < 1) refuse("schema_not_usable");

  // 2. The only compiled assertion the client enforces (D-I).
  if (manifest.assertions.fastModeAssumedMultiplier !== String(FAST_MODE_ASSUMED_MULTIPLIER)) {
    refuse("assertion_mismatch", true);
  }

  // Keep the preflight identical to the publisher and the hosted binder.
  // Semantic refusals never include a model, price, URL or source detail.
  const active = activeCatalogPriceCards(manifest);
  try {
    assertCatalogRuntimeCompatibility(manifest, COMPILED_COVERAGE_INPUTS);
    for (const mode of ["fast", "ultrafast"]) deriveSpeedModeApiRatiosFromRegistry(mode, active);
  } catch (error) {
    if (error instanceof CatalogManifestError && error.code === "CATALOG_COMPILED_NOT_COVERED") {
      refuse("not_covering_compiled");
    }
    if (error instanceof CatalogManifestError && error.code === "CATALOG_SCHEMA_INVALID") {
      refuse("assertion_mismatch", true);
    }
    if (error instanceof CatalogManifestError || error instanceof TypeError) {
      refuse("compiled_cards_changed", manifest.compat.registryObservedAt > APP_PRICE_REGISTRY_MANIFEST.observedAt);
    }
    throw error;
  }

  // 5. The Codex rows this binary recognises.
  const { kept, ignoredModels } = keptCodexModels(manifest.models);
  if (new Set(kept.map((model) => model.id)).size !== kept.length) refuse("model_id_collision");

  // 6. Equivalence class and the registry-identity guards (D-E).
  const { compat } = manifest;
  const keptCore = recognitionCore(kept);
  let equivalence;
  if (compat.registrySha256 === APP_PRICE_REGISTRY_MANIFEST.sha256) {
    // One registry SHA, one registry identity: the same pair and the same
    // ordered sources, so the compiled registry stamp is this manifest's.
    if (compat.registryVersion !== COMPILED_REGISTRY_PAIR.priceRegistryVersion
        || compat.registryObservedAt !== COMPILED_REGISTRY_PAIR.priceRegistryObservedAt
        || JSON.stringify(catalogRegistryManifest(manifest)) !== COMPILED_REGISTRY_IDENTITY_TEXT) {
      refuse("compat_inconsistent");
    }
    if (keptCore === COMPILED_RECOGNITION_CORE) {
      equivalence = "compiled_equivalent";
    } else {
      // The compiled cards are the whole active set, so the only honest
      // extension is new models with no price: every compiled Codex row
      // keeps its core and every added row is unpriced.
      const compiledById = new Map(COMPILED_KEPT.kept.map((model) => [model.id, model]));
      const pricedAddition = kept.some((model) => {
        const compiled = compiledById.get(model.id);
        return compiled === undefined
          ? model.pricingStatus !== "unpriced"
          : recognitionCore([model]) !== recognitionCore([compiled]);
      });
      if (pricedAddition) refuse("compat_inconsistent");
      equivalence = "recognition_extension";
    }
  } else {
    // A different registry must be observed strictly after this binary's,
    // so no older binary can share its (version, observedAt) pair.
    if (!(compat.registryObservedAt > APP_PRICE_REGISTRY_MANIFEST.observedAt)) refuse("compat_ambiguous");
    equivalence = "manifest";
  }

  // 7. Catalog extensions (D-U).
  if (equivalence !== "compiled_equivalent" && !extensionsEnabled) refuse("extensions_disabled", true);

  // 8. Pricing and recognition; 9. cache identity.
  const stamp = Object.freeze({ version: manifest.version, digest });
  const models = presentationModels(kept);
  if (equivalence === "compiled_equivalent") {
    // Labels are part of the displayed snapshot even when the price cache
    // can be reused. Invalidate worker presentation state, not accounting.
    const relabelled = JSON.stringify(models) !== JSON.stringify(COMPILED_LOCAL_CATALOG_CONTEXT.models);
    return freezeContext({
      source,
      equivalence,
      manifestVersion: manifest.version,
      manifestDigest: digest,
      activateAt: manifest.activateAt,
      catalogVersion: compat.catalogVersion,
      priceRegistry: COMPILED_LOCAL_PRICE_REGISTRY,
      recognition: COMPILED_CODEX_MODEL_RECOGNITION,
      models,
      ignoredModels,
      cacheIdentity: compiledCacheIdentity(),
      equivalentManifestStamps: Object.freeze([]),
      identityKey: relabelled ? `presentation:${manifest.version}:${digest}` : compiledIdentityKey(),
      transport: relabelled ? Object.freeze({ payloadText: verified.payloadText, digest }) : null,
    });
  }
  return freezeContext({
    source,
    equivalence,
    manifestVersion: manifest.version,
    manifestDigest: digest,
    activateAt: manifest.activateAt,
    catalogVersion: compat.catalogVersion,
    priceRegistry: createLocalPriceRegistry({
      priceCards: active,
      manifest: { ...catalogRegistryManifest(manifest), catalogManifest: { ...stamp } },
    }),
    recognition: createCodexModelRecognition(kept),
    models,
    ignoredModels,
    cacheIdentity: Object.freeze({
      priceRegistryVersion: compat.registryVersion,
      priceRegistryObservedAt: compat.registryObservedAt,
      priceCatalogManifest: stamp,
    }),
    equivalentManifestStamps: Object.freeze([]),
    identityKey: `manifest:${manifest.version}:${digest}`,
    transport: Object.freeze({ payloadText: verified.payloadText, digest }),
  });
}

/**
 * Rebuild a context inside a worker or child process from its transport
 * (`{ payloadText, digest }`, or null for unchanged compiled content). The
 * payload is re-validated with the port, not re-verified: parent, workers and
 * child are one trust domain, and the parent verified the signature.
 */
export async function restoreLocalCatalogContext(transport, {
  extensionsEnabled = LOCAL_CATALOG_EXTENSIONS_ENABLED,
} = {}) {
  if (transport === null) return COMPILED_LOCAL_CATALOG_CONTEXT;
  if (!isRecord(transport)
      || Object.keys(transport).length !== 2
      || !Object.hasOwn(transport, "payloadText")
      || !Object.hasOwn(transport, "digest")
      || typeof transport.payloadText !== "string"
      // UTF-8 never has fewer bytes than UTF-16 code units, so this bound is safe before encoding.
      || transport.payloadText.length > CATALOG_MAX_PAYLOAD_BYTES
      || TEXT_ENCODER.encode(transport.payloadText).byteLength > CATALOG_MAX_PAYLOAD_BYTES
      || typeof transport.digest !== "string"
      || !HEX64.test(transport.digest)) {
    refuse("transport_invalid");
  }
  const { payloadText, digest } = transport;
  if (await NODE_CATALOG_CRYPTO.digest(payloadText) !== digest) refuse("transport_digest_mismatch");
  const manifest = await validateCatalogManifest(parseCanonicalCatalogPayload(payloadText),
    NODE_CATALOG_CRYPTO.digest);
  return createLocalCatalogContext({
    verified: Object.freeze({ manifest, payloadText, digest, keyId: null, version: manifest.version }),
    source: "fetched",
    extensionsEnabled,
  });
}

/** Receivers keep at most this many restored transports (spec D-J). */
const TRANSPORT_MEMO_ENTRIES = 2;
const transportMemo = new Map();

/**
 * Parent and worker share a trust boundary. The parent applies the user
 * policy and verifies signatures. The worker checks the exact payload and
 * digest again before use. Keep only two successful restorations, with
 * separate presentation state for label-only updates.
 */
export async function restoreTransportedLocalCatalogContext(transport) {
  if (transport === null) return COMPILED_LOCAL_CATALOG_CONTEXT;
  const memoKey = isRecord(transport) && typeof transport.digest === "string"
    ? transport.digest
    : null;
  const memo = memoKey === null ? undefined : transportMemo.get(memoKey);
  if (memo !== undefined && Object.keys(transport).length === 2
      && Object.hasOwn(transport, "digest") && Object.hasOwn(transport, "payloadText")
      && memo.payloadText === transport.payloadText) {
    transportMemo.delete(memoKey);
    transportMemo.set(memoKey, memo);
    return memo.context;
  }
  const context = await restoreLocalCatalogContext(transport, { extensionsEnabled: true });
  transportMemo.delete(memoKey);
  transportMemo.set(memoKey, Object.freeze({ payloadText: transport.payloadText, context }));
  while (transportMemo.size > TRANSPORT_MEMO_ENTRIES) {
    transportMemo.delete(transportMemo.keys().next().value);
  }
  return context;
}

function assertContext(context) {
  if (!isRecord(context)
      || JSON.stringify(Object.keys(context)) !== JSON.stringify(CONTEXT_KEYS)
      || context.schemaVersion !== LOCAL_CATALOG_CONTEXT_SCHEMA_VERSION
      || !isRecord(context.cacheIdentity)
      || !Array.isArray(context.equivalentManifestStamps)) {
    throw new TypeError("context must be a local catalog context");
  }
  return context;
}

/**
 * A compiled-identity context (no manifest in its cache identity) also accepts
 * a cache stamped with any of `stamps`: manifests that are compiled-equivalent
 * on this binary, so a release that compiles a held manifest rebuilds nothing.
 * Stamps mean nothing to a manifest-identity context, which is returned
 * unchanged. Stamps are validated, de-duplicated and ordered.
 */
export function withEquivalentManifestStamps(context, stamps) {
  assertContext(context);
  if (!Array.isArray(stamps) || stamps.length > MAX_EQUIVALENT_MANIFEST_STAMPS
      || !stamps.every(isManifestStamp)) {
    throw new TypeError("stamps must be catalog manifest stamps { version, digest }");
  }
  if (context.cacheIdentity.priceCatalogManifest !== null) return context;
  const unique = [];
  for (const stamp of stamps) {
    if (!unique.some((entry) => sameManifestStamp(entry, stamp))) {
      unique.push(Object.freeze({ version: stamp.version, digest: stamp.digest }));
    }
  }
  unique.sort((left, right) => left.version - right.version
    || (left.digest < right.digest ? -1 : left.digest > right.digest ? 1 : 0));
  return freezeContext({ ...context, equivalentManifestStamps: Object.freeze(unique) });
}

/**
 * Whether a stored accounting cache stamp (`{ priceRegistryVersion,
 * priceRegistryObservedAt, priceCatalogManifest }`; a cache written before
 * catalog contexts carries no manifest field, which reads as null) was built
 * under `context`'s identity. Never throws for a malformed stamp.
 */
export function cacheMatchesCatalogContext(stamp, context) {
  const identity = assertContext(context).cacheIdentity;
  if (!isRecord(stamp)
      || stamp.priceRegistryVersion !== identity.priceRegistryVersion
      || stamp.priceRegistryObservedAt !== identity.priceRegistryObservedAt) {
    return false;
  }
  const manifest = stamp.priceCatalogManifest ?? null;
  if (manifest !== null && !isManifestStamp(manifest)) return false;
  if (identity.priceCatalogManifest === null) {
    return manifest === null
      || context.equivalentManifestStamps.some((entry) => sameManifestStamp(entry, manifest));
  }
  return manifest !== null && sameManifestStamp(manifest, identity.priceCatalogManifest);
}

/**
 * The model key a stored index row contributes under `recognition` (D-T). A
 * row whose evidence is its stored id keeps that id exactly as today
 * (including a stored Claude id); otherwise the evidence is an unrecognised
 * in-grammar token, which becomes a recognised Codex id or `"unknown"`, so a
 * raw token never becomes a key.
 */
export function catalogStoredModelKey(row, recognition) {
  if (!isRecord(row) || (row.model_evidence === undefined && row.model_id !== undefined)) {
    throw new TypeError("row must carry model_evidence beside model_id");
  }
  if (row.model_evidence === row.model_id) return row.model_id;
  return recognition.recognizedCodexModelId(row.model_evidence) ?? "unknown";
}
