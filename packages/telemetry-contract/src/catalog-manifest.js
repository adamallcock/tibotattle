/**
 * Signed catalog data shared by the publisher, desktop and hosted readers.
 * The subpath keeps signing and feed data separate from the telemetry wire
 * contract and its browser mirrors. Golden vectors retain historical behavior.
 *
 * The manifest is the reviewed vocabulary and price data a consumer may load
 * without a code release: providers, models, price cards, speed rules, API
 * service tiers, plans and (schema v2) the public roster. It is append-only,
 * versioned by a contiguous integer (`version`), hash-chained
 * (`previousDigest`) and distributed inside a signed envelope
 * (`catalog-envelope-v1`, Ed25519 over a domain-separated message).
 *
 * Schema v1 is manifest 1 only (the d43c8f92 projection, the chain root).
 * Schema v2 adds `compat.registrySources` (the ACTIVE registry's sources, in
 * compiled order), `normalization.historicalDefault`, the `exact_tier_card`
 * speed rule, lowercase ids and aliases, the reverse alias rule and the
 * `display` roster. A v1 reader refuses a v2 payload (closed keys); this
 * reader reports an unknown schema as CATALOG_SCHEMA_VERSION_UNSUPPORTED.
 *
 * The name guard is EXACTLY the v1.x wire grammar `[A-Za-z0-9._:-]{1,64}`,
 * case preserved. Recognition (`catalogModelForObservedToken`) runs the guard
 * first and only then folds ASCII case; it is the local recognition rule and
 * never chooses a wire model string (pass-through days upload the guarded
 * token verbatim; see the KC-3 wire rule).
 *
 * Boundary. No imports and no platform primitives: digests and signature
 * checks are REQUIRED adapters (the Node adapter is `NODE_CATALOG_CRYPTO`
 * from the root platform facade). A missing adapter is a programming error
 * (TypeError CATALOG_ADAPTER_REQUIRED), not a manifest refusal.
 *
 * Errors carry a closed code and a structural path, never a value.
 */

/** Lowest accepted public feed release. The packaged registry remains usable offline. */
export const CATALOG_RELEASE_ANCHOR = Object.freeze({
  version: 3,
  digest: "4deb6a24d3800f16a6b58ef0237fbed96a61f408e9f4bb92ff133fb31bbd365b",
});
export const CATALOG_MANIFEST_SCHEMA_VERSION = "tibotattle-catalog-manifest-v1";
export const CATALOG_MANIFEST_SCHEMA_VERSION_V2 = "tibotattle-catalog-manifest-v2";
/** Schema rank = index; a successor never moves to a lower rank. */
export const CATALOG_MANIFEST_SCHEMA_VERSIONS = Object.freeze([
  CATALOG_MANIFEST_SCHEMA_VERSION,
  CATALOG_MANIFEST_SCHEMA_VERSION_V2,
]);
export const CATALOG_ENVELOPE_FORMAT = "catalog-envelope-v1";
/** Signed message = this prefix || payload bytes. Stops cross-protocol reuse. */
export const CATALOG_SIGNATURE_DOMAIN = "tibotattle-catalog-manifest-v1\n";
export const CATALOG_TOKEN_GUARD_VERSION = "catalog-token-guard-v1";
/** The v1.0/v1.1/v1.2 wire token grammar. */
export const CATALOG_TOKEN_PATTERN = /^[A-Za-z0-9._:-]{1,64}$/u;
/** Consumers refuse a larger envelope before parsing it. */
export const CATALOG_MAX_ENVELOPE_BYTES = 1_048_576;
/** Leaves room for base64url expansion and the envelope keys under the envelope cap. */
export const CATALOG_MAX_PAYLOAD_BYTES = 778_240;
export const CATALOG_MAX_VERSION = 2_147_483_647;
export const CATALOG_REGISTRY_HISTORICAL_DEFAULT = "event_time_when_official_effective_window_matches";
/** The API price provider whose tier an `exact_tier_card` speed prices with. */
export const CATALOG_SPEED_SURFACE_PRICE_PROVIDER = Object.freeze({
  chatgpt_subscription: "openai",
  claude_subscription: "anthropic",
});
// Copies of the public v1.3 reader grammar (server line
// public-allowance-breakdowns-v13.ts, module-private there).
export const CATALOG_PUBLIC_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/u;
export const CATALOG_PUBLIC_LABEL_PATTERN = /^[\p{L}\p{N}][\p{L}\p{N} .+_()×·/:-]{0,79}$/u;
export const CATALOG_PUBLIC_FAMILY_PATTERN = /^[a-z][a-z0-9-]{0,23}$/u;
export const CATALOG_PUBLIC_ROSTER_MAX_PINS = 128;
/** The Ed25519 group order L, little-endian hex; a canonical signature has S < L. */
export const CATALOG_ED25519_ORDER_LE_HEX = "edd3f55c1a631258d69cf7a2def9de1400000000000000000000000000000010";

/** Append-only, identical order on both lines. */
export const CATALOG_ERROR_CODES = Object.freeze([
  "CATALOG_ENVELOPE_TOO_LARGE",
  "CATALOG_ENVELOPE_INVALID",
  "CATALOG_KEY_UNTRUSTED",
  "CATALOG_SIGNATURE_INVALID",
  "CATALOG_PAYLOAD_TOO_LARGE",
  "CATALOG_PAYLOAD_NOT_CANONICAL",
  "CATALOG_SCHEMA_INVALID",
  "CATALOG_TOKEN_OUT_OF_GRAMMAR",
  "CATALOG_PRICE_CARDS_INVALID",
  "CATALOG_REGISTRY_SHA_MISMATCH",
  "CATALOG_VERSION_REGRESSION",
  "CATALOG_VERSION_GAP",
  "CATALOG_CHAIN_MISMATCH",
  "CATALOG_NOT_APPEND_ONLY",
  "CATALOG_TRUSTED_KEYS_INVALID",
  "CATALOG_SIGNING_KEY_INVALID",
  "CATALOG_SCHEMA_VERSION_UNSUPPORTED",
  "CATALOG_DISPLAY_INVALID",
  "CATALOG_COMPILED_NOT_COVERED",
]);

export class CatalogManifestError extends Error {
  /**
   * @param {string} code one of CATALOG_ERROR_CODES
   * @param {string | null} detail a structural path such as `priceCards[3].components[1]`; never a value
   */
  constructor(code, detail = null) {
    super(code);
    this.name = "CatalogManifestError";
    this.code = code;
    this.detail = detail;
  }
}

function manifestFail(code, detail = null) {
  throw new CatalogManifestError(code, detail);
}

/** Adapters are required on the client; a missing one is a programming error. */
function manifestRequireAdapter(adapter) {
  if (typeof adapter !== "function") throw new TypeError("CATALOG_ADAPTER_REQUIRED");
  return adapter;
}

// ---------------------------------------------------------------------------
// Token guard (catalog-token-guard-v1 = the wire grammar, nothing else)
// ---------------------------------------------------------------------------

export function isCatalogToken(value) {
  return typeof value === "string" && CATALOG_TOKEN_PATTERN.test(value);
}

/**
 * Classify an observed vocabulary value. A string inside the wire grammar is
 * passed through as plain text, case preserved; any other string is
 * `unrecognized` (counted, never refused); null, undefined and the empty
 * string are `missing`.
 */
function manifestGuardCatalogToken(value) {
  if (value === null || value === undefined || value === "") return { status: "missing" };
  return isCatalogToken(value) ? { status: "token", token: value } : { status: "unrecognized" };
}

// ---------------------------------------------------------------------------
// Primitive checks
// ---------------------------------------------------------------------------

const MANIFEST_HEX64 = /^[0-9a-f]{64}$/u;
const MANIFEST_HEX40 = /^[0-9a-f]{40}$/u;
const MANIFEST_KEY_ID = /^[a-z0-9][a-z0-9-]{0,47}$/u;
const MANIFEST_CARD_ID = /^[A-Za-z0-9._:-]{1,160}$/u;
const MANIFEST_VERSION_LABEL = /^[A-Za-z0-9._:-]{1,128}$/u;
const MANIFEST_SOURCE_NAME = /^[a-z0-9][a-z0-9._-]{0,95}$/u;
const MANIFEST_COMPONENT_NAME = /^[a-z0-9_]{1,64}$/u;
const MANIFEST_UNIT_NAME = /^[a-z]{1,32}$/u;
const MANIFEST_SURFACE = /^[a-z0-9._-]{1,64}$/u;
const MANIFEST_DECIMAL = /^(?:0|[1-9]\d*)(?:\.\d+)?$/u;
const MANIFEST_INTEGER_STRING = /^(?:0|[1-9]\d{0,17})$/u;
const MANIFEST_DAY = /^\d{4}-\d{2}-\d{2}$/u;
const MANIFEST_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/u;
const MANIFEST_LABEL = /^[^\p{C}]{1,80}$/u;
const MANIFEST_NOTE = /^[^\p{C}]{1,1024}$/u;
const MANIFEST_MAX_URL_LENGTH = 512;

function manifestIsRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    && Object.getPrototypeOf(value) === Object.prototype;
}

function manifestSchema(path) {
  return manifestFail("CATALOG_SCHEMA_INVALID", path);
}

function manifestCards(path) {
  return manifestFail("CATALOG_PRICE_CARDS_INVALID", path);
}

function manifestDisplay(path) {
  return manifestFail("CATALOG_DISPLAY_INVALID", path);
}

/** Exact keys, in exactly this order. */
function manifestExactKeys(value, keys, path, onFail = manifestSchema) {
  if (!manifestIsRecord(value)) onFail(path);
  const actual = Object.keys(value);
  if (actual.length !== keys.length || actual.some((key, index) => key !== keys[index])) onFail(path);
  return value;
}

/** Required keys plus allowed optional keys, any order, nothing else. */
function manifestClosedKeys(value, required, optional, path, onFail) {
  if (!manifestIsRecord(value)) onFail(path);
  const keys = Object.keys(value);
  for (const key of required) if (!Object.hasOwn(value, key)) onFail(`${path}.${key}`);
  for (const key of keys) {
    if (!required.includes(key) && !optional.includes(key)) onFail(`${path}.${key}`);
  }
  return value;
}

function manifestToken(value, path) {
  if (!isCatalogToken(value)) manifestFail("CATALOG_TOKEN_OUT_OF_GRAMMAR", path);
  return value;
}

function manifestText(value, pattern, path, onFail = manifestSchema) {
  if (typeof value !== "string" || !pattern.test(value)) onFail(path);
  return value;
}

function manifestIsDay(value) {
  if (typeof value !== "string" || !MANIFEST_DAY.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

// Days cover the whole UTC day. A timestamp denotes the inclusive millisecond.
function manifestIsCardBoundary(value) {
  if (manifestIsDay(value)) return true;
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u.test(value)) return false;
  const parsed = new Date(value);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString() === value;
}

function manifestCardBound(value, side) {
  if (value === undefined) return side === "from" ? "" : "\uffff";
  if (value.length !== 10) return value;
  return value + (side === "from" ? "T00:00:00.000Z" : "T23:59:59.999Z");
}

function manifestIsInstant(value) {
  if (typeof value !== "string" || !MANIFEST_INSTANT.test(value)) return false;
  const parsed = new Date(value);
  return Number.isFinite(parsed.getTime()) && `${parsed.toISOString().slice(0, 19)}Z` === value;
}

function manifestHttpsUrl(value, path, onFail = manifestCards) {
  if (typeof value !== "string" || value.length > MANIFEST_MAX_URL_LENGTH || /[\s\p{C}]/u.test(value)) onFail(path);
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    return onFail(path);
  }
  if (parsed.protocol !== "https:" || parsed.username !== "" || parsed.password !== "") onFail(path);
  return value;
}

function manifestArray(value, min, max, path, onFail = manifestSchema) {
  if (!Array.isArray(value) || value.length < min || value.length > max) onFail(path);
  return value;
}

// ---------------------------------------------------------------------------
// Price cards (the accounting section)
// ---------------------------------------------------------------------------

const MANIFEST_CARD_REQUIRED = Object.freeze(["schema_version", "id", "provider", "model", "service_tier", "region",
  "effective", "components", "source", "metadata"]);
const MANIFEST_CARD_OPTIONAL = Object.freeze(["aliases"]);
const MANIFEST_CARD_METADATA_REQUIRED = Object.freeze(["pricing_basis", "api_service_tier", "subscription_speed_tier",
  "provenance"]);
const MANIFEST_CARD_METADATA_OPTIONAL = Object.freeze(["total_input_context_band", "alias_assumptions", "coverage_note",
  "price_card_kind"]);
const MANIFEST_PROVENANCE_KEYS = Object.freeze(["observed_at", "evidence_version", "evidence_sha256",
  "evidence_hash_scope", "evidence_urls", "vendor_effective_from", "vendor_effective_to", "historical_validity"]);
const MANIFEST_HISTORICAL_VALIDITY = Object.freeze(["official_vendor_window",
  "reviewed_rate_without_vendor_effective_date"]);
const MANIFEST_SHORT_BOUND = "max_total_input_tokens";
const MANIFEST_LONG_BOUND = "min_total_input_tokens";

/** Returns `{ band, bound }`: the card's context band and its own boundary (BigInt or null). */
function manifestValidateCardStructure(card, index, priceBasis) {
  const path = `priceCards[${index}]`;
  const value = manifestClosedKeys(card, MANIFEST_CARD_REQUIRED, MANIFEST_CARD_OPTIONAL, path, manifestCards);
  if (value.schema_version !== "0.1") manifestCards(`${path}.schema_version`);
  manifestText(value.id, MANIFEST_CARD_ID, `${path}.id`, manifestCards);
  manifestToken(value.provider, `${path}.provider`);
  manifestToken(value.model, `${path}.model`);
  manifestToken(value.service_tier, `${path}.service_tier`);
  manifestToken(value.region, `${path}.region`);
  if (Object.hasOwn(value, "aliases")) {
    const aliases = manifestArray(value.aliases, 1, 16, `${path}.aliases`, manifestCards);
    const seen = new Set();
    aliases.forEach((alias, aliasIndex) => {
      manifestToken(alias, `${path}.aliases[${aliasIndex}]`);
      if (seen.has(alias) || alias === value.model) manifestCards(`${path}.aliases[${aliasIndex}]`);
      seen.add(alias);
    });
  }
  const effective = manifestClosedKeys(value.effective, [], ["from", "to"], `${path}.effective`, manifestCards);
  for (const key of ["from", "to"]) {
    if (Object.hasOwn(effective, key) && !manifestIsCardBoundary(effective[key])) manifestCards(`${path}.effective.${key}`);
  }
  if (typeof effective.from === "string" && typeof effective.to === "string"
      && manifestCardBound(effective.from, "from") > manifestCardBound(effective.to, "to")) {
    manifestCards(`${path}.effective`);
  }

  const metadata = manifestClosedKeys(value.metadata, MANIFEST_CARD_METADATA_REQUIRED,
    MANIFEST_CARD_METADATA_OPTIONAL, `${path}.metadata`, manifestCards);
  if (metadata.pricing_basis !== priceBasis) manifestCards(`${path}.metadata.pricing_basis`);
  if (metadata.api_service_tier !== value.service_tier) manifestCards(`${path}.metadata.api_service_tier`);
  if (metadata.subscription_speed_tier !== null) manifestCards(`${path}.metadata.subscription_speed_tier`);
  const band = Object.hasOwn(metadata, "total_input_context_band") ? metadata.total_input_context_band : null;
  if (band !== null && band !== "short" && band !== "long") manifestCards(`${path}.metadata.total_input_context_band`);
  if (Object.hasOwn(metadata, "coverage_note")) {
    manifestText(metadata.coverage_note, MANIFEST_NOTE, `${path}.metadata.coverage_note`, manifestCards);
  }
  if (Object.hasOwn(metadata, "price_card_kind")) {
    manifestToken(metadata.price_card_kind, `${path}.metadata.price_card_kind`);
  }
  if (Object.hasOwn(metadata, "alias_assumptions")) {
    const assumptions = metadata.alias_assumptions;
    const aliases = value.aliases ?? [];
    if (!manifestIsRecord(assumptions) || Object.keys(assumptions).length !== aliases.length
        || aliases.some((alias) => !Object.hasOwn(assumptions, alias))) {
      manifestCards(`${path}.metadata.alias_assumptions`);
    }
    for (const alias of aliases) {
      manifestText(assumptions[alias], MANIFEST_NOTE, `${path}.metadata.alias_assumptions`, manifestCards);
    }
  }

  const source = manifestExactKeys(value.source, ["name", "url", "retrieved_at", "version"], `${path}.source`,
    manifestCards);
  manifestText(source.name, MANIFEST_SOURCE_NAME, `${path}.source.name`, manifestCards);
  manifestHttpsUrl(source.url, `${path}.source.url`);
  if (!manifestIsInstant(source.retrieved_at)) manifestCards(`${path}.source.retrieved_at`);
  manifestText(source.version, MANIFEST_VERSION_LABEL, `${path}.source.version`, manifestCards);

  const provenance = manifestExactKeys(metadata.provenance, MANIFEST_PROVENANCE_KEYS, `${path}.metadata.provenance`,
    manifestCards);
  if (provenance.observed_at !== source.retrieved_at
      || provenance.evidence_version !== source.version) {
    manifestCards(`${path}.metadata.provenance`);
  }
  manifestText(provenance.evidence_sha256, MANIFEST_HEX64, `${path}.metadata.provenance.evidence_sha256`,
    manifestCards);
  manifestToken(provenance.evidence_hash_scope, `${path}.metadata.provenance.evidence_hash_scope`);
  manifestArray(provenance.evidence_urls, 1, 32, `${path}.metadata.provenance.evidence_urls`, manifestCards)
    .forEach((url, urlIndex) => manifestHttpsUrl(url, `${path}.metadata.provenance.evidence_urls[${urlIndex}]`));
  for (const key of ["vendor_effective_from", "vendor_effective_to"]) {
    if (provenance[key] !== null && !manifestIsCardBoundary(provenance[key])) {
      manifestCards(`${path}.metadata.provenance.${key}`);
    }
  }
  if (!MANIFEST_HISTORICAL_VALIDITY.includes(provenance.historical_validity)) {
    manifestCards(`${path}.metadata.provenance.historical_validity`);
  }

  // Per-card boundary rule: every component of a banded card carries the
  // same explicit boundary, short as an inclusive maximum, long as an
  // inclusive minimum; an unbanded card carries no conditions. The boundary
  // value is the card's own (no model-name branch); the short/long pairing
  // is checked across cards below.
  let bound = null;
  manifestArray(value.components, 1, 32, `${path}.components`, manifestCards).forEach((component, componentIndex) => {
    const componentPath = `${path}.components[${componentIndex}]`;
    const entry = manifestClosedKeys(component, ["usage_component", "unit", "price"], ["conditions"], componentPath,
      manifestCards);
    manifestText(entry.usage_component, MANIFEST_COMPONENT_NAME, `${componentPath}.usage_component`, manifestCards);
    manifestText(entry.unit, MANIFEST_UNIT_NAME, `${componentPath}.unit`, manifestCards);
    const price = manifestExactKeys(entry.price, ["amount", "currency", "per"], `${componentPath}.price`,
      manifestCards);
    manifestText(price.amount, MANIFEST_DECIMAL, `${componentPath}.price.amount`, manifestCards);
    if (price.currency !== "USD") manifestCards(`${componentPath}.price.currency`);
    manifestText(price.per, MANIFEST_DECIMAL, `${componentPath}.price.per`, manifestCards);
    if (/^0(?:\.0+)?$/u.test(price.per)) manifestCards(`${componentPath}.price.per`);
    if (band === null) {
      if (Object.hasOwn(entry, "conditions")) manifestCards(`${componentPath}.conditions`);
      return;
    }
    const key = band === "short" ? MANIFEST_SHORT_BOUND : MANIFEST_LONG_BOUND;
    const conditions = manifestExactKeys(entry.conditions, [key], `${componentPath}.conditions`, manifestCards);
    const raw = manifestText(conditions[key], MANIFEST_INTEGER_STRING, `${componentPath}.conditions.${key}`,
      manifestCards);
    const parsed = BigInt(raw);
    if (bound !== null && bound !== parsed) manifestCards(`${componentPath}.conditions`);
    bound = parsed;
  });
  return { band, bound };
}

function manifestRangeOverlap(left, right) {
  const l = left.effective;
  const r = right.effective;
  return manifestCardBound(l.from, "from") <= manifestCardBound(r.to, "to")
    && manifestCardBound(r.from, "from") <= manifestCardBound(l.to, "to");
}

function manifestSameContext(left, right) {
  return left.provider === right.provider && left.model === right.model
    && left.service_tier === right.service_tier && left.region === right.region;
}

function manifestSameEffective(left, right) {
  const l = left.effective;
  const r = right.effective;
  return manifestCardBound(l.from, "from") === manifestCardBound(r.from, "from")
    && manifestCardBound(l.to, "to") === manifestCardBound(r.to, "to");
}

function manifestBandOf(card) {
  return card.metadata.total_input_context_band ?? null;
}

/**
 * The active price-card set must stand on its own as a registry: unique ids,
 * no overlapping cards in one pricing context, aliases that never claim a
 * second canonical model, and short/long bands that meet exactly (the long
 * minimum is the short maximum plus one).
 */
function manifestValidateActiveCardSet(active, shapes) {
  const claimed = new Map();
  for (const [index, card] of active.entries()) {
    for (const name of [card.model, ...(card.aliases ?? [])]) {
      const key = `${card.provider}\u0000${name}`;
      const prior = claimed.get(key);
      if (prior !== undefined && prior !== card.model) manifestCards(`priceCards.active[${index}].aliases`);
      claimed.set(key, card.model);
    }
  }
  for (let left = 0; left < active.length; left += 1) {
    for (let right = left + 1; right < active.length; right += 1) {
      const a = active[left];
      const b = active[right];
      if (!manifestSameContext(a, b) || !manifestRangeOverlap(a, b)) continue;
      const bandA = manifestBandOf(a);
      const bandB = manifestBandOf(b);
      if (bandA === null || bandB === null || bandA === bandB) manifestCards("priceCards.overlap");
      // A short and a long card for the same window must meet exactly.
      if (manifestSameEffective(a, b)) {
        const short = bandA === "short" ? shapes.get(a.id) : shapes.get(b.id);
        const long = bandA === "long" ? shapes.get(a.id) : shapes.get(b.id);
        if (short.bound === null || long.bound === null || long.bound !== short.bound + 1n) {
          manifestCards("priceCards.contextBoundary");
        }
      }
    }
  }
}

/** The active cards (not retracted), in manifest order. */
export function activeCatalogPriceCards(manifest) {
  const retracted = new Set(manifest.retractions.map((entry) => entry.cardId));
  return manifest.priceCards.filter((card) => !retracted.has(card.id));
}

/** The digest of one card's canonical bytes (JSON.stringify, key order preserved). */
export async function catalogCardDigest(card, digest) {
  return manifestRequireAdapter(digest)(JSON.stringify(card));
}

/**
 * The registry SHA the compiled consumers stamp, reproduced from the manifest:
 * sha256 of JSON.stringify(active cards), exactly as APP_PRICE_REGISTRY_SHA256
 * is sha256 of JSON.stringify(APP_OFFICIAL_PRICE_CARDS).
 */
export async function catalogRegistrySha256(manifest, digest) {
  return manifestRequireAdapter(digest)(JSON.stringify(activeCatalogPriceCards(manifest)));
}

// ---------------------------------------------------------------------------
// The manifest payload
// ---------------------------------------------------------------------------

const MANIFEST_KEYS = Object.freeze(["schemaVersion", "version", "previousVersion", "previousDigest", "publishedAt",
  "activateAt", "projectedFromCommit", "compat", "normalization", "assertions", "providers", "models",
  "priceCards", "retractions", "speeds", "tiers", "plans"]);
const MANIFEST_KEYS_V2 = Object.freeze([...MANIFEST_KEYS, "display"]);
const MANIFEST_COMPAT_KEYS = Object.freeze(["registryVersion", "registryObservedAt", "registrySha256",
  "catalogVersion"]);
const MANIFEST_COMPAT_KEYS_V2 = Object.freeze([...MANIFEST_COMPAT_KEYS, "registrySources"]);
const MANIFEST_SOURCE_KEYS = Object.freeze(["provider", "url", "observedAt", "evidenceVersion", "evidenceUrls",
  "evidenceSha256"]);
const MANIFEST_NORMALIZATION = Object.freeze({
  priceBasis: "official_api_price_not_subscription_allowance",
  currency: "USD",
  per: "1000000",
  priceEpochBasis: "event_time_when_registry_has_effective_evidence",
  tokenGuard: CATALOG_TOKEN_GUARD_VERSION,
});
const MANIFEST_NORMALIZATION_V2 = Object.freeze({
  ...MANIFEST_NORMALIZATION,
  historicalDefault: CATALOG_REGISTRY_HISTORICAL_DEFAULT,
});
const MANIFEST_ALLOWANCE_TRACKS = Object.freeze(["primary", "spark"]);
const MANIFEST_PRICING_STATUSES = Object.freeze(["published", "assumed_alias", "unpriced"]);
const MANIFEST_RETRACTION_REASONS = Object.freeze(["price_correction", "withdrawn", "superseded"]);
const MANIFEST_SPEED_SURFACES = Object.freeze(["chatgpt_subscription", "claude_subscription"]);
const MANIFEST_SPEED_RULES = Object.freeze(["standard_counterfactual", "priority_ratio", "unpriced"]);
const MANIFEST_SPEED_RULES_V2 = Object.freeze([...MANIFEST_SPEED_RULES, "exact_tier_card"]);
const MANIFEST_DISPLAY_KEYS = Object.freeze(["publicPins", "publicHidden"]);
const MANIFEST_PIN_KEYS = Object.freeze(["modelId", "family"]);
const MANIFEST_MAX_PUBLIC_HIDDEN = 4096;
/** The provider whose primary models form the public roster partition. */
const MANIFEST_PUBLIC_PROVIDER = "openai_codex";

function manifestVersion(value, path) {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1 || value > CATALOG_MAX_VERSION) {
    manifestSchema(path);
  }
  return value;
}

function manifestUnique(entries, key, path) {
  const seen = new Set();
  entries.forEach((entry, index) => {
    const name = key(entry);
    if (seen.has(name)) manifestSchema(`${path}[${index}]`);
    seen.add(name);
  });
}

function manifestSameJson(left, right) {
  return JSON.stringify(left) === JSON.stringify(right);
}

/** The schema rank of a payload schema identifier: 0 (v1), 1 (v2) or -1 (unknown). */
export function catalogManifestSchemaRank(schemaVersion) {
  return CATALOG_MANIFEST_SCHEMA_VERSIONS.indexOf(schemaVersion);
}

/**
 * v2 `compat.registrySources` structure, per entry in CONTRACT §2.3 step 5
 * order: provider, url and evidence urls, observedAt, a unique evidence
 * version, evidence sha. Every structural failure is CATALOG_SCHEMA_INVALID; a
 * repeated evidence version fails at that entry's `.evidenceVersion`.
 */
function manifestValidateRegistrySources(value) {
  const versions = new Set();
  return manifestArray(value, 1, 64, "compat.registrySources").map((entry, index) => {
    const path = `compat.registrySources[${index}]`;
    const source = manifestExactKeys(entry, MANIFEST_SOURCE_KEYS, path);
    manifestToken(source.provider, `${path}.provider`);
    manifestHttpsUrl(source.url, `${path}.url`, manifestSchema);
    manifestArray(source.evidenceUrls, 1, 32, `${path}.evidenceUrls`)
      .forEach((url, urlIndex) => manifestHttpsUrl(url, `${path}.evidenceUrls[${urlIndex}]`, manifestSchema));
    if (!manifestIsInstant(source.observedAt)) manifestSchema(`${path}.observedAt`);
    manifestText(source.evidenceVersion, MANIFEST_VERSION_LABEL, `${path}.evidenceVersion`);
    if (versions.has(source.evidenceVersion)) manifestSchema(`${path}.evidenceVersion`);
    versions.add(source.evidenceVersion);
    manifestText(source.evidenceSha256, MANIFEST_HEX64, `${path}.evidenceSha256`);
    return source;
  });
}

/**
 * v2 source cross-reference, over ACTIVE cards only, in priceCards index
 * order: each active card's provenance names a listed source that agrees with
 * it, and every listed source is used by at least one active card. Retracted
 * cards keep their own provenance in their immutable bytes, so a source only
 * retracted cards cite is not listed (an in-place re-review replaces it).
 */
function manifestValidateSourceReferences(sources, priceCards, retracted) {
  const used = new Set();
  priceCards.forEach((card, index) => {
    if (retracted.has(card.id)) return;
    const provenance = card.metadata.provenance;
    const sourceIndex = sources.findIndex((source) => source.evidenceVersion === provenance.evidence_version);
    const source = sources[sourceIndex];
    if (source === undefined
        || source.provider !== card.provider
        || source.url !== card.source.url
        || source.observedAt !== provenance.observed_at
        || source.evidenceSha256 !== provenance.evidence_sha256
        || !manifestSameJson(source.evidenceUrls, provenance.evidence_urls)) {
      manifestCards(`priceCards[${index}].metadata.provenance`);
    }
    used.add(sourceIndex);
  });
  sources.forEach((_source, index) => {
    if (!used.has(index)) manifestCards(`compat.registrySources[${index}]`);
  });
}

/**
 * v2 reverse alias rule (card -> model): every card alias, active or
 * retracted, is a model row of the card's provider with pricingStatus
 * `assumed_alias` and priceModelId equal to the card's model. With the
 * model -> card rule this makes recognition and pricing name exactly the same
 * tokens.
 */
function manifestValidateReverseAliases(priceCards, modelById, providerById) {
  priceCards.forEach((card, index) => {
    (card.aliases ?? []).forEach((alias, aliasIndex) => {
      const row = modelById.get(alias);
      if (row === undefined
          || providerById.get(row.provider).priceProvider !== card.provider
          || row.pricingStatus !== "assumed_alias"
          || row.priceModelId !== card.model) {
        manifestCards(`priceCards[${index}].aliases[${aliasIndex}]`);
      }
    });
  });
}

/**
 * v2 display: an explicit ordered pin list (pin order = public order) and a
 * hidden list that together partition every visible primary Codex model.
 * Every failure is CATALOG_DISPLAY_INVALID.
 */
function manifestValidateDisplay(value, models) {
  const display = manifestExactKeys(value, MANIFEST_DISPLAY_KEYS, "display", manifestDisplay);
  const modelById = new Map(models.map((entry) => [entry.id, entry]));
  const pinned = new Set();
  manifestArray(display.publicPins, 1, CATALOG_PUBLIC_ROSTER_MAX_PINS, "display.publicPins", manifestDisplay)
    .forEach((entry, index) => {
      const path = `display.publicPins[${index}]`;
      const pin = manifestExactKeys(entry, MANIFEST_PIN_KEYS, path, manifestDisplay);
      if (typeof pin.modelId !== "string" || !CATALOG_PUBLIC_ID_PATTERN.test(pin.modelId)
          || pinned.has(pin.modelId)) {
        manifestDisplay(`${path}.modelId`);
      }
      const model = modelById.get(pin.modelId);
      if (model === undefined
          || model.provider !== MANIFEST_PUBLIC_PROVIDER
          || model.allowanceTrack !== "primary"
          || model.hidden !== false
          || model.pricingStatus !== "published"
          || !CATALOG_PUBLIC_LABEL_PATTERN.test(model.label)) {
        manifestDisplay(`${path}.modelId`);
      }
      if (typeof pin.family !== "string" || !CATALOG_PUBLIC_FAMILY_PATTERN.test(pin.family)) {
        manifestDisplay(`${path}.family`);
      }
      pinned.add(pin.modelId);
    });
  const hidden = new Set();
  manifestArray(display.publicHidden, 0, MANIFEST_MAX_PUBLIC_HIDDEN, "display.publicHidden", manifestDisplay)
    .forEach((modelId, index) => {
      const path = `display.publicHidden[${index}]`;
      if (!isCatalogToken(modelId) || hidden.has(modelId) || pinned.has(modelId)) manifestDisplay(path);
      const model = modelById.get(modelId);
      if (model === undefined || model.provider !== MANIFEST_PUBLIC_PROVIDER || model.allowanceTrack !== "primary") {
        manifestDisplay(path);
      }
      hidden.add(modelId);
    });
  models.forEach((model, index) => {
    if (model.provider === MANIFEST_PUBLIC_PROVIDER && model.allowanceTrack === "primary" && model.hidden === false
        && !pinned.has(model.id) && !hidden.has(model.id)) {
      manifestDisplay(`display.models[${index}]`);
    }
  });
}

/**
 * Validate a parsed payload against the closed v1 or v2 schema and its
 * internal cross-references (CONTRACT §2.3 steps 1-16, in that order).
 * Synchronous and digest-free; the registry SHA and the signature are checked
 * by verifyCatalogEnvelope / validateCatalogManifest.
 */
export function validateCatalogManifestPayload(value) {
  if (!manifestIsRecord(value)) manifestSchema("manifest");
  const rank = catalogManifestSchemaRank(value.schemaVersion);
  if (rank < 0) manifestFail("CATALOG_SCHEMA_VERSION_UNSUPPORTED", "schemaVersion");
  const v2 = rank === 1;
  const manifest = manifestExactKeys(value, v2 ? MANIFEST_KEYS_V2 : MANIFEST_KEYS, "manifest");
  const current = manifestVersion(manifest.version, "version");
  if (current === 1) {
    if (manifest.previousVersion !== null || manifest.previousDigest !== null) manifestSchema("previousVersion");
  } else {
    if (manifest.previousVersion !== current - 1) manifestSchema("previousVersion");
    manifestText(manifest.previousDigest, MANIFEST_HEX64, "previousDigest");
  }
  if (!manifestIsInstant(manifest.publishedAt)) manifestSchema("publishedAt");
  if (!manifestIsInstant(manifest.activateAt) || manifest.activateAt < manifest.publishedAt) {
    manifestSchema("activateAt");
  }
  if (manifest.projectedFromCommit !== null) {
    manifestText(manifest.projectedFromCommit, MANIFEST_HEX40, "projectedFromCommit");
  }

  const compat = manifestExactKeys(manifest.compat, v2 ? MANIFEST_COMPAT_KEYS_V2 : MANIFEST_COMPAT_KEYS, "compat");
  manifestText(compat.registryVersion, MANIFEST_VERSION_LABEL, "compat.registryVersion");
  if (!manifestIsInstant(compat.registryObservedAt)) manifestSchema("compat.registryObservedAt");
  manifestText(compat.registrySha256, MANIFEST_HEX64, "compat.registrySha256");
  manifestText(compat.catalogVersion, MANIFEST_VERSION_LABEL, "compat.catalogVersion");
  const sources = v2 ? manifestValidateRegistrySources(compat.registrySources) : null;

  const expectedNormalization = v2 ? MANIFEST_NORMALIZATION_V2 : MANIFEST_NORMALIZATION;
  const normalization = manifestExactKeys(manifest.normalization, Object.keys(expectedNormalization),
    "normalization");
  for (const [key, expected] of Object.entries(expectedNormalization)) {
    if (normalization[key] !== expected) manifestSchema(`normalization.${key}`);
  }
  const assertions = manifestExactKeys(manifest.assertions, ["fastModeAssumedMultiplier"], "assertions");
  manifestText(assertions.fastModeAssumedMultiplier, MANIFEST_DECIMAL, "assertions.fastModeAssumedMultiplier");

  const providers = manifestArray(manifest.providers, 1, 16, "providers").map((entry, index) => {
    const provider = manifestExactKeys(entry, ["id", "priceProvider", "surface"], `providers[${index}]`);
    manifestToken(provider.id, `providers[${index}].id`);
    manifestToken(provider.priceProvider, `providers[${index}].priceProvider`);
    manifestText(provider.surface, MANIFEST_SURFACE, `providers[${index}].surface`);
    return provider;
  });
  manifestUnique(providers, (entry) => entry.id, "providers");
  const providerIds = new Set(providers.map((entry) => entry.id));
  const priceProviders = new Set(providers.map((entry) => entry.priceProvider));

  const tiers = manifestArray(manifest.tiers, 1, 64, "tiers").map((entry, index) => {
    const tier = manifestExactKeys(entry, ["priceProvider", "token"], `tiers[${index}]`);
    manifestToken(tier.priceProvider, `tiers[${index}].priceProvider`);
    manifestToken(tier.token, `tiers[${index}].token`);
    if (!priceProviders.has(tier.priceProvider)) manifestSchema(`tiers[${index}].priceProvider`);
    return tier;
  });
  manifestUnique(tiers, (entry) => `${entry.priceProvider}\u0000${entry.token}`, "tiers");
  const tierKeys = new Set(tiers.map((entry) => `${entry.priceProvider}\u0000${entry.token}`));

  const speedRules = v2 ? MANIFEST_SPEED_RULES_V2 : MANIFEST_SPEED_RULES;
  const speeds = manifestArray(manifest.speeds, 1, 64, "speeds").map((entry, index) => {
    const speed = manifestExactKeys(entry, ["billingSurface", "token", "rule"], `speeds[${index}]`);
    if (!MANIFEST_SPEED_SURFACES.includes(speed.billingSurface)) manifestSchema(`speeds[${index}].billingSurface`);
    manifestToken(speed.token, `speeds[${index}].token`);
    if (!speedRules.includes(speed.rule)) manifestSchema(`speeds[${index}].rule`);
    if (speed.rule === "exact_tier_card"
        && !tierKeys.has(`${CATALOG_SPEED_SURFACE_PRICE_PROVIDER[speed.billingSurface]}\u0000${speed.token}`)) {
      manifestSchema(`speeds[${index}].rule`);
    }
    return speed;
  });
  manifestUnique(speeds, (entry) => `${entry.billingSurface}\u0000${entry.token}`, "speeds");

  const plans = manifestArray(manifest.plans, 1, 256, "plans").map((entry, index) => {
    const plan = manifestExactKeys(entry, ["id", "label"], `plans[${index}]`);
    manifestToken(plan.id, `plans[${index}].id`);
    if (plan.label !== null) manifestText(plan.label, MANIFEST_LABEL, `plans[${index}].label`);
    return plan;
  });
  manifestUnique(plans, (entry) => entry.id, "plans");

  const priceCards = manifestArray(manifest.priceCards, 1, 4096, "priceCards", manifestCards);
  const shapes = new Map();
  priceCards.forEach((card, index) => {
    const shape = manifestValidateCardStructure(card, index, MANIFEST_NORMALIZATION.priceBasis);
    if (v2) {
      if (card.model !== card.model.toLowerCase()) manifestCards(`priceCards[${index}].model`);
      (card.aliases ?? []).forEach((alias, aliasIndex) => {
        if (alias !== alias.toLowerCase()) manifestCards(`priceCards[${index}].aliases[${aliasIndex}]`);
      });
    }
    if (shapes.has(card.id)) manifestCards(`priceCards[${index}].id`);
    shapes.set(card.id, shape);
    if (!priceProviders.has(card.provider)) manifestCards(`priceCards[${index}].provider`);
  });

  const retractions = manifestArray(manifest.retractions, 0, 4096, "retractions").map((entry, index) => {
    const path = `retractions[${index}]`;
    const retraction = manifestExactKeys(entry, ["cardId", "inVersion", "reason", "supersededBy"], path);
    manifestText(retraction.cardId, MANIFEST_CARD_ID, `${path}.cardId`);
    if (!shapes.has(retraction.cardId)) manifestSchema(`${path}.cardId`);
    const inVersion = manifestVersion(retraction.inVersion, `${path}.inVersion`);
    if (inVersion < 2 || inVersion > current) manifestSchema(`${path}.inVersion`);
    if (!MANIFEST_RETRACTION_REASONS.includes(retraction.reason)) manifestSchema(`${path}.reason`);
    manifestArray(retraction.supersededBy, 0, 16, `${path}.supersededBy`).forEach((cardId, supersededIndex) => {
      manifestText(cardId, MANIFEST_CARD_ID, `${path}.supersededBy[${supersededIndex}]`);
      if (!shapes.has(cardId) || cardId === retraction.cardId) {
        manifestSchema(`${path}.supersededBy[${supersededIndex}]`);
      }
    });
    return retraction;
  });
  manifestUnique(retractions, (entry) => entry.cardId, "retractions");

  const active = activeCatalogPriceCards({ priceCards, retractions });
  if (active.length === 0) manifestCards("priceCards.active");
  for (const [index, card] of active.entries()) {
    if (!tierKeys.has(`${card.provider}\u0000${card.service_tier}`)) {
      manifestCards(`priceCards.active[${index}].service_tier`);
    }
  }
  manifestValidateActiveCardSet(active, shapes);
  if (v2) {
    manifestValidateSourceReferences(sources, priceCards, new Set(retractions.map((entry) => entry.cardId)));
  }

  const providerById = new Map(providers.map((entry) => [entry.id, entry]));
  const models = manifestArray(manifest.models, 1, 4096, "models").map((entry, index) => {
    const path = `models[${index}]`;
    const model = manifestExactKeys(entry, ["id", "label", "provider", "allowanceTrack", "pricingStatus",
      "priceModelId", "hidden"], path);
    manifestToken(model.id, `${path}.id`);
    if (v2 && model.id !== model.id.toLowerCase()) manifestSchema(`${path}.id`);
    manifestText(model.label, MANIFEST_LABEL, `${path}.label`);
    if (!providerIds.has(model.provider)) manifestSchema(`${path}.provider`);
    if (!MANIFEST_ALLOWANCE_TRACKS.includes(model.allowanceTrack)) manifestSchema(`${path}.allowanceTrack`);
    if (!MANIFEST_PRICING_STATUSES.includes(model.pricingStatus)) manifestSchema(`${path}.pricingStatus`);
    if (model.pricingStatus === "unpriced") {
      if (model.priceModelId !== null) manifestSchema(`${path}.priceModelId`);
    } else {
      manifestToken(model.priceModelId, `${path}.priceModelId`);
    }
    if (typeof model.hidden !== "boolean") manifestSchema(`${path}.hidden`);
    return model;
  });
  manifestUnique(models, (entry) => entry.id, "models");
  const modelById = new Map(models.map((entry) => [entry.id, entry]));
  // Price references resolve inside the catalog and to a card that names them.
  models.forEach((model, index) => {
    if (model.pricingStatus === "unpriced") return;
    const priceProvider = providerById.get(model.provider).priceProvider;
    const target = modelById.get(model.priceModelId);
    if (target === undefined || target.provider !== model.provider) manifestSchema(`models[${index}].priceModelId`);
    const named = priceCards.some((card) => card.provider === priceProvider
      && card.model === model.priceModelId
      && (model.pricingStatus === "published"
        ? model.priceModelId === model.id
        : (card.aliases ?? []).includes(model.id)));
    if (!named) manifestSchema(`models[${index}].priceModelId`);
  });
  if (v2) {
    manifestValidateReverseAliases(priceCards, modelById, providerById);
    manifestValidateDisplay(manifest.display, models);
  }
  return manifest;
}

// ---------------------------------------------------------------------------
// Canonical bytes
// ---------------------------------------------------------------------------

const MANIFEST_ENCODER = new TextEncoder();
// ignoreBOM: true keeps a leading BOM in the decoded text, so JSON.parse
// refuses it and a BOM-prefixed payload is CATALOG_PAYLOAD_NOT_CANONICAL.
const MANIFEST_STRICT_DECODER = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/** The canonical payload text: JSON.stringify with the validated key order. */
export function canonicalCatalogPayloadText(manifest) {
  return JSON.stringify(manifest);
}

/**
 * Parse payload text, refusing any form other than the canonical one: no
 * whitespace, no duplicate keys, no non-canonical escapes or numbers. The
 * refusal works because JSON.stringify(JSON.parse(text)) differs from text
 * for each of those.
 */
export function parseCanonicalCatalogPayload(payloadText) {
  if (MANIFEST_ENCODER.encode(payloadText).byteLength > CATALOG_MAX_PAYLOAD_BYTES) {
    manifestFail("CATALOG_PAYLOAD_TOO_LARGE");
  }
  let parsed;
  try {
    parsed = JSON.parse(payloadText);
  } catch {
    return manifestFail("CATALOG_PAYLOAD_NOT_CANONICAL");
  }
  if (JSON.stringify(parsed) !== payloadText) manifestFail("CATALOG_PAYLOAD_NOT_CANONICAL");
  return parsed;
}

/** Validate a manifest object completely, including the registry SHA reproduction. */
export async function validateCatalogManifest(value, digest) {
  manifestRequireAdapter(digest);
  const manifest = validateCatalogManifestPayload(value);
  if (await catalogRegistrySha256(manifest, digest) !== manifest.compat.registrySha256) {
    manifestFail("CATALOG_REGISTRY_SHA_MISMATCH", "compat.registrySha256");
  }
  return manifest;
}

// ---------------------------------------------------------------------------
// Append-only continuity
// ---------------------------------------------------------------------------

/**
 * The one-way core transition: a held `unpriced` model may become
 * `published` (priceModelId === id) or `assumed_alias` when the successor is
 * schema v2. Everything else in a model core is carried unchanged.
 */
function manifestModelCoreCarried(held, next, nextIsV2) {
  if (held.id !== next.id || held.provider !== next.provider || held.allowanceTrack !== next.allowanceTrack) {
    return false;
  }
  if (held.pricingStatus === next.pricingStatus && held.priceModelId === next.priceModelId) return true;
  return nextIsV2 && held.pricingStatus === "unpriced"
    && ((next.pricingStatus === "published" && next.priceModelId === next.id)
      || next.pricingStatus === "assumed_alias");
}

/**
 * The successor rules between the held manifest and a candidate:
 * - the version is exactly held + 1, naming the held version and digest;
 * - the schema never regresses (v2 -> v1 refused);
 * - every provider, speed and tier entry is carried unchanged;
 * - every model and plan id is carried; a model's core is unchanged except
 *   the one-way `unpriced -> published | assumed_alias` when next is v2 (a
 *   model's label and hidden flag, and a plan's label, may change);
 * - every card is carried with identical canonical bytes, active or retracted;
 * - earlier retractions are carried unchanged and new ones are in this version;
 * - publication and activation time never move backwards;
 * - `display` and `compat.registrySources` describe the current version and
 *   are not carried.
 */
export async function assertCatalogManifestSuccessor({ held, heldDigest, next, digest }) {
  manifestRequireAdapter(digest);
  if (next.version <= held.version) manifestFail("CATALOG_VERSION_REGRESSION", "version");
  if (next.version !== held.version + 1 || next.previousVersion !== held.version) {
    manifestFail("CATALOG_VERSION_GAP", "version");
  }
  if (next.previousDigest !== heldDigest) manifestFail("CATALOG_CHAIN_MISMATCH", "previousDigest");
  if (catalogManifestSchemaRank(next.schemaVersion) < catalogManifestSchemaRank(held.schemaVersion)) {
    manifestFail("CATALOG_NOT_APPEND_ONLY", "schemaVersion");
  }
  // Instants are fixed-width UTC, so text order is time order.
  if (next.publishedAt < held.publishedAt) manifestFail("CATALOG_NOT_APPEND_ONLY", "publishedAt");
  if (next.activateAt < held.activateAt) manifestFail("CATALOG_NOT_APPEND_ONLY", "activateAt");

  // Versions 1 and 2 predate the public feed. Their projections intentionally
  // differ in order. From the pinned baseline on, positions are permanent.
  const publicHistory = held.version >= CATALOG_RELEASE_ANCHOR.version
    && held.schemaVersion === CATALOG_MANIFEST_SCHEMA_VERSION_V2;
  if (publicHistory) {
    const before = held.compat;
    const after = next.compat;
    if (before.registrySha256 === after.registrySha256) {
      if (before.registryVersion !== after.registryVersion || before.registryObservedAt !== after.registryObservedAt
          || !manifestSameJson(before.registrySources, after.registrySources)) {
        manifestFail("CATALOG_NOT_APPEND_ONLY", "compat.registryVersion");
      }
    } else if (before.registryVersion === after.registryVersion || after.registryObservedAt <= before.registryObservedAt) {
      manifestFail("CATALOG_NOT_APPEND_ONLY", "compat.registryObservedAt");
    }
    const identities = (models) => models.map(({ hidden: _hidden, ...row }) => row);
    if (before.catalogVersion === after.catalogVersion
        && !manifestSameJson(identities(held.models), identities(next.models))) {
      manifestFail("CATALOG_NOT_APPEND_ONLY", "compat.catalogVersion");
    }
  }

  const carried = (section, before, after, key, core) => {
    const byKey = new Map(after.map((entry) => [key(entry), entry]));
    before.forEach((entry, index) => {
      const successor = byKey.get(key(entry));
      if (successor === undefined || !manifestSameJson(core(entry), core(successor))) {
        manifestFail("CATALOG_NOT_APPEND_ONLY", `${section}[${index}]`);
      }
    });
  };
  carried("providers", held.providers, next.providers, (entry) => entry.id, (entry) => entry);
  carried("speeds", held.speeds, next.speeds, (entry) => `${entry.billingSurface}\u0000${entry.token}`,
    (entry) => entry);
  carried("tiers", held.tiers, next.tiers, (entry) => `${entry.priceProvider}\u0000${entry.token}`,
    (entry) => entry);
  const nextIsV2 = next.schemaVersion === CATALOG_MANIFEST_SCHEMA_VERSION_V2;
  const nextModels = new Map(next.models.map((entry) => [entry.id, entry]));
  held.models.forEach((entry, index) => {
    const successor = nextModels.get(entry.id);
    if (successor === undefined || (publicHistory && successor !== next.models[index])
        || !manifestModelCoreCarried(entry, successor, nextIsV2)) {
      manifestFail("CATALOG_NOT_APPEND_ONLY", `models[${index}]`);
    }
  });
  carried("plans", held.plans, next.plans, (entry) => entry.id, (entry) => entry.id);

  const nextCards = new Map(next.priceCards.map((card) => [card.id, card]));
  for (const [index, card] of held.priceCards.entries()) {
    const successor = nextCards.get(card.id);
    if (successor === undefined || (publicHistory && successor !== next.priceCards[index])
        || await catalogCardDigest(card, digest) !== await catalogCardDigest(successor, digest)) {
      manifestFail("CATALOG_NOT_APPEND_ONLY", `priceCards[${index}]`);
    }
  }
  held.retractions.forEach((entry, index) => {
    if (!manifestSameJson(entry, next.retractions[index])) {
      manifestFail("CATALOG_NOT_APPEND_ONLY", `retractions[${index}]`);
    }
  });
  const eligible = new Set(activeCatalogPriceCards(held).map((card) => card.id));
  const introduced = new Set(next.priceCards.slice(held.priceCards.length).map((card) => card.id));
  next.retractions.slice(held.retractions.length).forEach((entry, offset) => {
    if (entry.inVersion !== next.version || (publicHistory
        && (!eligible.delete(entry.cardId) || entry.supersededBy.some((id) => !introduced.delete(id))))) {
      manifestFail("CATALOG_NOT_APPEND_ONLY", `retractions[${held.retractions.length + offset}]`);
    }
  });
}

// ---------------------------------------------------------------------------
// Envelope (catalog-envelope-v1)
// ---------------------------------------------------------------------------

const MANIFEST_ENVELOPE_KEYS = Object.freeze(["format", "keyId", "payload", "signature"]);
const MANIFEST_BASE64URL = /^[A-Za-z0-9_-]*$/u;
const MANIFEST_BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u;

function manifestBytesToBinary(bytes) {
  let binary = "";
  for (let index = 0; index < bytes.length; index += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
  }
  return binary;
}

export function encodeBase64(bytes) {
  return btoa(manifestBytesToBinary(bytes));
}

export function encodeBase64Url(bytes) {
  return encodeBase64(bytes).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/u, "");
}

function manifestBinaryToBytes(binary) {
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

/** Canonical standard base64 only (re-encoding must reproduce the input). */
export function decodeBase64(value) {
  if (!MANIFEST_BASE64.test(value)) return null;
  const bytes = manifestBinaryToBytes(atob(value));
  return encodeBase64(bytes) === value ? bytes : null;
}

/** Canonical unpadded base64url only. */
export function decodeBase64Url(value) {
  if (!MANIFEST_BASE64URL.test(value) || value.length % 4 === 1) return null;
  const standard = value.replaceAll("-", "+").replaceAll("_", "/");
  const padded = standard + "=".repeat((4 - (standard.length % 4)) % 4);
  let bytes;
  try {
    bytes = manifestBinaryToBytes(atob(padded));
  } catch {
    return null;
  }
  return encodeBase64Url(bytes) === value ? bytes : null;
}

export function catalogSignedMessage(payloadBytes) {
  const prefix = MANIFEST_ENCODER.encode(CATALOG_SIGNATURE_DOMAIN);
  const message = new Uint8Array(prefix.byteLength + payloadBytes.byteLength);
  message.set(prefix, 0);
  message.set(payloadBytes, prefix.byteLength);
  return message;
}

/** Parse the closed envelope. Never parses the payload JSON. */
export function parseCatalogEnvelope(envelopeText) {
  if (typeof envelopeText !== "string") manifestFail("CATALOG_ENVELOPE_INVALID");
  if (MANIFEST_ENCODER.encode(envelopeText).byteLength > CATALOG_MAX_ENVELOPE_BYTES) {
    manifestFail("CATALOG_ENVELOPE_TOO_LARGE");
  }
  let parsed;
  try {
    parsed = JSON.parse(envelopeText);
  } catch {
    return manifestFail("CATALOG_ENVELOPE_INVALID");
  }
  if (!manifestIsRecord(parsed) || JSON.stringify(parsed) !== envelopeText) manifestFail("CATALOG_ENVELOPE_INVALID");
  const keys = Object.keys(parsed);
  if (keys.length !== MANIFEST_ENVELOPE_KEYS.length
      || keys.some((key, index) => key !== MANIFEST_ENVELOPE_KEYS[index])) {
    manifestFail("CATALOG_ENVELOPE_INVALID");
  }
  if (parsed.format !== CATALOG_ENVELOPE_FORMAT) manifestFail("CATALOG_ENVELOPE_INVALID", "format");
  if (typeof parsed.keyId !== "string" || !MANIFEST_KEY_ID.test(parsed.keyId)) {
    manifestFail("CATALOG_ENVELOPE_INVALID", "keyId");
  }
  const payloadBytes = typeof parsed.payload === "string" ? decodeBase64Url(parsed.payload) : null;
  if (payloadBytes === null || payloadBytes.byteLength === 0) manifestFail("CATALOG_ENVELOPE_INVALID", "payload");
  if (payloadBytes.byteLength > CATALOG_MAX_PAYLOAD_BYTES) manifestFail("CATALOG_PAYLOAD_TOO_LARGE");
  const signature = typeof parsed.signature === "string" ? decodeBase64Url(parsed.signature) : null;
  if (signature === null || signature.byteLength !== 64) manifestFail("CATALOG_ENVELOPE_INVALID", "signature");
  let payloadText;
  try {
    payloadText = MANIFEST_STRICT_DECODER.decode(payloadBytes);
  } catch {
    return manifestFail("CATALOG_PAYLOAD_NOT_CANONICAL");
  }
  return { keyId: parsed.keyId, payloadBytes, payloadText, signature };
}

function manifestTrustedKeyBytes(trustedKeys, keyId) {
  if (!Array.isArray(trustedKeys)) manifestFail("CATALOG_TRUSTED_KEYS_INVALID");
  const ids = new Set();
  let found = null;
  for (const entry of trustedKeys) {
    if (!manifestIsRecord(entry) || typeof entry.keyId !== "string" || !MANIFEST_KEY_ID.test(entry.keyId)
        || ids.has(entry.keyId) || typeof entry.publicKey !== "string") {
      manifestFail("CATALOG_TRUSTED_KEYS_INVALID");
    }
    ids.add(entry.keyId);
    const bytes = decodeBase64(entry.publicKey);
    if (bytes === null || bytes.byteLength !== 32) manifestFail("CATALOG_TRUSTED_KEYS_INVALID");
    if (entry.keyId === keyId) found = bytes;
  }
  if (found === null) manifestFail("CATALOG_KEY_UNTRUSTED", "keyId");
  return found;
}

const MANIFEST_ED25519_ORDER_LE = Uint8Array.from(
  CATALOG_ED25519_ORDER_LE_HEX.match(/../gu),
  (pair) => Number.parseInt(pair, 16),
);

/**
 * True for a 64-byte signature whose little-endian scalar S (bytes 32-63) is
 * below the group order L. Checked before the adapter, so malleated
 * signatures are refused identically under every Ed25519 backend.
 */
export function isCanonicalEd25519Signature(signature) {
  if (!(signature instanceof Uint8Array) || signature.byteLength !== 64) return false;
  for (let index = 31; index >= 0; index -= 1) {
    const scalar = signature[32 + index];
    const order = MANIFEST_ED25519_ORDER_LE[index];
    if (scalar < order) return true;
    if (scalar > order) return false;
  }
  return false;
}

/**
 * Verify an envelope completely, in this order: envelope shape and size, a
 * trusted key for its key id, a canonical S, the Ed25519 signature over the
 * domain-prefixed exact payload bytes, canonical payload JSON, the closed
 * schema (v1 or v2), the registry SHA reproduction and the digest. Nothing is
 * parsed before the signature passes. All three options are required: trust
 * comes only from the caller (production composition passes
 * `catalogTrustedKeys(<channel>)`), and the digest and signature adapters are
 * injected.
 */
export async function verifyCatalogEnvelope(envelopeText, options) {
  const { trustedKeys, digest, verifySignature } = options === null || options === undefined ? {} : options;
  manifestRequireAdapter(digest);
  manifestRequireAdapter(verifySignature);
  const envelope = parseCatalogEnvelope(envelopeText);
  const publicKey = manifestTrustedKeyBytes(trustedKeys, envelope.keyId);
  if (!isCanonicalEd25519Signature(envelope.signature)) manifestFail("CATALOG_SIGNATURE_INVALID");
  let verified = false;
  try {
    verified = await verifySignature({
      publicKey,
      message: catalogSignedMessage(envelope.payloadBytes),
      signature: envelope.signature,
    }) === true;
  } catch {
    verified = false;
  }
  if (!verified) manifestFail("CATALOG_SIGNATURE_INVALID");
  const manifest = await validateCatalogManifest(parseCanonicalCatalogPayload(envelope.payloadText), digest);
  return Object.freeze({
    manifest,
    payloadText: envelope.payloadText,
    digest: await digest(envelope.payloadText),
    keyId: envelope.keyId,
    version: manifest.version,
  });
}

// ---------------------------------------------------------------------------
// Projections (version 1 = the compiled registry at d43c8f92; version 2 = v0.9)
// ---------------------------------------------------------------------------

/** The production commit of the version-1 baseline. */
export const CATALOG_BASELINE_SOURCE_COMMIT = "d43c8f92a059d9c577776f7eca8a331eb305b8a6";

/**
 * Version 1. Its publication and activation instants are the compiled
 * registry's own observation instant at d43c8f92, so the baseline is active
 * for every event the compiled registry already prices and the projection is
 * deterministic. Version 1 is the chain root only: no consumer serves, binds
 * or activates it as content (selecting 1 means "this consumer's compiled
 * catalog").
 */
export const CATALOG_BASELINE_RELEASE = Object.freeze({
  version: 1,
  previousVersion: null,
  previousDigest: null,
  publishedAt: "2026-09-23T14:52:10Z",
  activateAt: "2026-09-23T14:52:10Z",
  projectedFromCommit: CATALOG_BASELINE_SOURCE_COMMIT,
});

/** The digest of the canonical version-1 payload (the d43c8f92 projection, byte for byte). */
export const CATALOG_BASELINE_DIGEST = "da55288b83bbc6d012a3c087dc82db05000dfaa9c4570e73c0a74d279deec941";

/**
 * How compiled pricing treats each provider and speed. The manifest states
 * them; it does not change them. Unknown and `other` subscription speeds are
 * priced as Standard.
 */
export const CATALOG_COMPILED_PROVIDERS = Object.freeze([
  Object.freeze({ id: "openai_codex", priceProvider: "openai", surface: "openai.responses" }),
  Object.freeze({ id: "anthropic_claude_code", priceProvider: "anthropic", surface: "anthropic.messages" }),
]);
export const CATALOG_COMPILED_SPEEDS = Object.freeze([
  Object.freeze({ billingSurface: "chatgpt_subscription", token: "standard", rule: "standard_counterfactual" }),
  Object.freeze({ billingSurface: "chatgpt_subscription", token: "fast", rule: "priority_ratio" }),
  Object.freeze({ billingSurface: "chatgpt_subscription", token: "unknown", rule: "standard_counterfactual" }),
  Object.freeze({ billingSurface: "chatgpt_subscription", token: "other", rule: "standard_counterfactual" }),
  Object.freeze({ billingSurface: "claude_subscription", token: "standard", rule: "standard_counterfactual" }),
  Object.freeze({ billingSurface: "claude_subscription", token: "fast", rule: "standard_counterfactual" }),
  Object.freeze({ billingSurface: "claude_subscription", token: "unknown", rule: "standard_counterfactual" }),
  Object.freeze({ billingSurface: "claude_subscription", token: "other", rule: "standard_counterfactual" }),
]);

function manifestProjectTiers(priceCards) {
  const tiers = [];
  const seenTiers = new Set();
  for (const card of priceCards) {
    const key = `${card.provider}\u0000${card.service_tier}`;
    if (!seenTiers.has(key)) {
      seenTiers.add(key);
      tiers.push({ priceProvider: card.provider, token: card.service_tier });
    }
  }
  return tiers;
}

function manifestProjectModels(modelCatalog) {
  return modelCatalog.map((entry) => ({
    id: entry.id,
    label: entry.label,
    provider: entry.provider,
    allowanceTrack: entry.allowanceTrack,
    pricingStatus: entry.pricingStatus,
    priceModelId: entry.priceModelId,
    hidden: false,
  }));
}

function manifestProjectPlans(planTypes, planDisplayNames) {
  return planTypes.map((id) => ({
    id,
    label: Object.hasOwn(planDisplayNames, id) ? planDisplayNames[id] : null,
  }));
}

/**
 * Project compiled code into a v1 manifest. Price cards are taken by
 * reference in their exact order and key order; nothing is re-derived, so the
 * canonical bytes of the cards equal JSON.stringify of the compiled registry.
 */
export function projectCatalogManifest(compiled, release) {
  return {
    schemaVersion: CATALOG_MANIFEST_SCHEMA_VERSION,
    version: release.version,
    previousVersion: release.previousVersion,
    previousDigest: release.previousDigest,
    publishedAt: release.publishedAt,
    activateAt: release.activateAt,
    projectedFromCommit: release.projectedFromCommit,
    compat: {
      registryVersion: compiled.registryVersion,
      registryObservedAt: compiled.registryObservedAt,
      registrySha256: compiled.registrySha256,
      catalogVersion: compiled.modelCatalogVersion,
    },
    normalization: { ...MANIFEST_NORMALIZATION },
    assertions: { fastModeAssumedMultiplier: String(compiled.fastModeAssumedMultiplier) },
    providers: CATALOG_COMPILED_PROVIDERS.map((entry) => ({ ...entry })),
    models: manifestProjectModels(compiled.modelCatalog),
    priceCards: [...compiled.priceCards],
    retractions: [],
    speeds: CATALOG_COMPILED_SPEEDS.map((entry) => ({ ...entry })),
    tiers: manifestProjectTiers(compiled.priceCards),
    plans: manifestProjectPlans(compiled.planTypes, compiled.planDisplayNames),
  };
}

/**
 * Project compiled inputs (with their ordered registry sources, historical
 * default, providers and speeds) and a reviewed display into a v2 manifest,
 * in the v2 key order. Throws nothing itself; callers validate.
 */
export function projectCatalogManifestV2(compiled, release, display) {
  return {
    schemaVersion: CATALOG_MANIFEST_SCHEMA_VERSION_V2,
    version: release.version,
    previousVersion: release.previousVersion,
    previousDigest: release.previousDigest,
    publishedAt: release.publishedAt,
    activateAt: release.activateAt,
    projectedFromCommit: release.projectedFromCommit,
    compat: {
      registryVersion: compiled.registryVersion,
      registryObservedAt: compiled.registryObservedAt,
      registrySha256: compiled.registrySha256,
      catalogVersion: compiled.modelCatalogVersion,
      registrySources: compiled.registrySources.map((source) => ({
        provider: source.provider,
        url: source.url,
        observedAt: source.observedAt,
        evidenceVersion: source.evidenceVersion,
        evidenceUrls: [...source.evidenceUrls],
        evidenceSha256: source.evidenceSha256,
      })),
    },
    normalization: { ...MANIFEST_NORMALIZATION, historicalDefault: compiled.registryHistoricalDefault },
    assertions: { fastModeAssumedMultiplier: String(compiled.fastModeAssumedMultiplier) },
    providers: compiled.providers.map((entry) => ({
      id: entry.id,
      priceProvider: entry.priceProvider,
      surface: entry.surface,
    })),
    models: manifestProjectModels(compiled.modelCatalog),
    priceCards: [...compiled.priceCards],
    retractions: [],
    speeds: compiled.speeds.map((entry) => ({
      billingSurface: entry.billingSurface,
      token: entry.token,
      rule: entry.rule,
    })),
    tiers: manifestProjectTiers(compiled.priceCards),
    plans: manifestProjectPlans(compiled.planTypes, compiled.planDisplayNames),
    display: {
      publicPins: display.publicPins.map((pin) => ({ modelId: pin.modelId, family: pin.family })),
      publicHidden: [...display.publicHidden],
    },
  };
}

// ---------------------------------------------------------------------------
// Compiled assertions (load time) and coverage (serve/bind/activate time)
// ---------------------------------------------------------------------------

/**
 * The compiled assertions a consumer checks before trusting a manifest: the
 * manifest may never widen the compiled plan roster (the v1.x wire is
 * closed), every constant in `assertions` must equal the compiled value, and,
 * when the consumer states its speed table, every manifest speed must be a
 * compiled speed with the same rule.
 */
export function assertCatalogCompiledAssertions(manifest, compiled) {
  const roster = new Set(compiled.planTypes);
  manifest.plans.forEach((plan, index) => {
    if (!roster.has(plan.id)) manifestFail("CATALOG_SCHEMA_INVALID", `plans[${index}].id`);
  });
  if (manifest.assertions.fastModeAssumedMultiplier !== String(compiled.fastModeAssumedMultiplier)) {
    manifestFail("CATALOG_SCHEMA_INVALID", "assertions.fastModeAssumedMultiplier");
  }
  if (compiled.speeds !== undefined) {
    const rules = new Map(compiled.speeds.map((entry) => [`${entry.billingSurface}\u0000${entry.token}`, entry.rule]));
    manifest.speeds.forEach((speed, index) => {
      if (rules.get(`${speed.billingSurface}\u0000${speed.token}`) !== speed.rule) {
        manifestFail("CATALOG_SCHEMA_INVALID", `speeds[${index}].rule`);
      }
    });
  }
}

/**
 * Coverage: a consumer must not serve, bind or activate a manifest version
 * >= 2 unless it covers the consumer's OWN compiled pricing inputs: every
 * compiled card (active or retracted, equal card digest), every compiled
 * model core (allowing only the one-way unpriced transition), every compiled
 * plan type and, when given, every compiled speed rule. Coverage is never
 * evaluated for version 1, which always means "this consumer's compiled
 * catalog".
 */
export async function assertCatalogCoversCompiled(manifest, compiled, digest) {
  manifestRequireAdapter(digest);
  const cardsById = new Map(manifest.priceCards.map((card) => [card.id, card]));
  for (const [index, card] of compiled.priceCards.entries()) {
    const covered = cardsById.get(card.id);
    if (covered === undefined
        || await catalogCardDigest(card, digest) !== await catalogCardDigest(covered, digest)) {
      manifestFail("CATALOG_COMPILED_NOT_COVERED", `compiled.priceCards[${index}]`);
    }
  }
  const modelsById = new Map(manifest.models.map((model) => [model.id, model]));
  compiled.modelCatalog.forEach((model, index) => {
    const covered = modelsById.get(model.id);
    if (covered === undefined || !manifestModelCoreCarried(model, covered, true)) {
      manifestFail("CATALOG_COMPILED_NOT_COVERED", `compiled.models[${index}]`);
    }
  });
  const planIds = new Set(manifest.plans.map((plan) => plan.id));
  compiled.planTypes.forEach((planType, index) => {
    if (!planIds.has(planType)) manifestFail("CATALOG_COMPILED_NOT_COVERED", `compiled.plans[${index}]`);
  });
  if (compiled.speeds !== undefined) {
    const rules = new Map(manifest.speeds.map((entry) => [`${entry.billingSurface}\u0000${entry.token}`, entry.rule]));
    compiled.speeds.forEach((speed, index) => {
      if (rules.get(`${speed.billingSurface}\u0000${speed.token}`) !== speed.rule) {
        manifestFail("CATALOG_COMPILED_NOT_COVERED", `compiled.speeds[${index}]`);
      }
    });
  }
}

// This is the transport vocabulary from the signed predecessor. The wire
// protocol has additional plan IDs. Neither a new ID nor a label here can
// grant an entitlement or change any allowance calculation.
const MANIFEST_RUNTIME_PLANS = [
  ["free", "Free"], ["go", "Go"], ["plus", "Plus"], ["pro", "Pro (More)"],
  ["prolite", "Pro"], ["promax", "Pro (Max)"], ["team", "Team"],
  ["self_serve_business_prolite", "Self Serve Business ProLite"],
  ["self_serve_business_usage_based", "Self Serve Business Usage Based"],
  ["business", "Business"], ["ent26", "Enterprise"],
  ["enterprise_cbp_automation", "Enterprise (Automation)"],
  ["enterprise_cbp_usage_based", "Enterprise CBP Usage Based"],
  ["enterprise", "Enterprise"], ["edu", "Edu"], ["edu_plus", "Edu Plus"],
  ["edu_pro", "Edu Pro"], ["unknown", null],
];
const MANIFEST_RUNTIME_SPEEDS = [
  ...CATALOG_COMPILED_SPEEDS,
  { billingSurface: "chatgpt_subscription", token: "ultrafast", rule: "exact_tier_card" },
  { billingSurface: "claude_subscription", token: "ultrafast", rule: "unpriced" },
];
const MANIFEST_RUNTIME_COMPONENTS = new Set([
  "input_uncached_tokens", "input_cache_read_tokens", "input_cache_write_tokens",
  "input_cache_write_12h_tokens", "output_text_tokens",
]);

function manifestRuntimeReplacement(old, card, path) {
  if (!manifestSameContext(old, card) || manifestBandOf(old) !== manifestBandOf(card)
      || !manifestSameJson(old.aliases, card.aliases)
      || !manifestSameJson(old.metadata.alias_assumptions, card.metadata.alias_assumptions)) {
    manifestCards(path);
  }
  // Token rates may change. Tool prices, token definitions, units and
  // context thresholds are independent contracts.
  const shapes = (row) => row.components.map((component) => MANIFEST_RUNTIME_COMPONENTS.has(component.usage_component)
    ? { ...component, price: { ...component.price, amount: null } } : component);
  if (!manifestSameJson(shapes(old), shapes(card))) manifestCards(path);
}

function manifestRuntimeRetractions(manifest, compiledCount) {
  const cards = new Map(manifest.priceCards.map((card, i) => [card.id, { card, i }]));
  const retired = new Map(manifest.retractions.map((entry) => [entry.cardId, entry.inVersion]));
  const replacements = new Set();
  for (const [i, entry] of manifest.retractions.entries()) {
    const path = "retractions[" + i + "]";
    const old = cards.get(entry.cardId);
    if (entry.reason === "withdrawn" || !entry.supersededBy.length
        || (entry.reason === "superseded" && entry.supersededBy.length < 2)
        || old.card.provider !== "openai" || old.card.metadata.price_card_kind !== undefined) {
      manifestCards(path);
    }
    let prior;
    for (const id of entry.supersededBy) {
      const replacement = cards.get(id);
      // Later positions and strictly later retirements form an acyclic
      // history. A successor can be the replacement of just one parent.
      if (replacement.i < compiledCount || replacement.i <= old.i || replacements.has(id)
          || retired.get(id) <= entry.inVersion) manifestCards(path);
      replacements.add(id);
      const card = replacement.card;
      manifestRuntimeReplacement(old.card, card, path);
      const from = manifestCardBound(card.effective.from, "from");
      if (prior === undefined) {
        if (from !== manifestCardBound(old.card.effective.from, "from")) manifestCards(path);
        if (entry.reason === "superseded" && !manifestSameJson(card.components, old.card.components)) {
          manifestCards(path);
        }
      } else if (from <= manifestCardBound(prior.effective.to, "to")) {
        manifestCards(path);
      }
      prior = card;
    }
    if (manifestCardBound(prior.effective.to, "to") !== manifestCardBound(old.card.effective.to, "to")) {
      manifestCards(path);
    }
  }
  return replacements;
}

// The site publisher can run on an older binary than the app. Prove
// premium rates against the submitted data without importing that binary's
// registry. The accounting kernel also derives its own event-time buckets.
function manifestValidatePremiumRates(active) {
  const reject = () => manifestCards("speed-ratios");
  const tokenPrices = (card) => card.components.filter((row) => row.usage_component.endsWith("_tokens"));
  const scaled = (amount) => {
    if (!/^\d{1,9}(?:\.\d{1,12})?$/u.test(amount)) reject();
    const [whole, fraction = ""] = amount.split(".");
    return BigInt(whole + fraction.padEnd(12, "0"));
  };
  const equal = (a, b) => a.premium * b.standard === b.premium * a.standard;
  const ratios = new Map();
  for (const card of active) {
    const tier = card.service_tier;
    if (card.provider !== "openai" || (tier !== "priority" && tier !== "ultrafast")) continue;
    const premium = tokenPrices(card);
    if (new Set(premium.map((row) => row.usage_component)).size !== premium.length) reject();
    let ratio;
    for (const base of active) {
      if (base.provider !== card.provider || base.model !== card.model || base.service_tier !== "standard"
          || base.region !== card.region || manifestBandOf(base) !== manifestBandOf(card)
          || !manifestRangeOverlap(base, card)) continue;
      const standard = tokenPrices(base);
      const byName = new Map(standard.map((row) => [row.usage_component, row]));
      if (byName.size !== standard.length || byName.size !== premium.length) reject();
      for (const row of premium) {
        const other = byName.get(row.usage_component);
        if (!other || row.unit !== "token" || other.unit !== row.unit || row.price.per !== other.price.per
            || !manifestSameJson(row.conditions ?? {}, other.conditions ?? {})) reject();
        const pair = { premium: scaled(row.price.amount), standard: scaled(other.price.amount) };
        if (!pair.standard || (ratio && !equal(ratio, pair))) reject();
        ratio = pair;
      }
    }
    if (!ratio) reject();
    const key = tier + "/" + card.model;
    const prior = ratios.get(key) ?? [];
    for (const entry of prior) {
      if ((tier === "priority" || manifestRangeOverlap(entry.card, card)) && !equal(entry.ratio, ratio)) reject();
    }
    prior.push({ card, ratio });
    ratios.set(key, prior);
  }
}

/**
 * Admission after schema, registry and signature verification. A valid
 * historical envelope can describe more than this runtime can safely serve.
 * Keep the compiled prefixes, including retired cards, and admit only
 * reviewed primary Codex identities and the token prices understood here.
 * The publisher, local reader and hosted binder all apply this same policy.
 */
export function assertCatalogRuntimeCompatibility(manifest, compiled) {
  if (manifest.schemaVersion !== CATALOG_MANIFEST_SCHEMA_VERSION_V2
      || manifest.assertions.fastModeAssumedMultiplier !== "2"
      || !manifestSameJson(manifest.providers, CATALOG_COMPILED_PROVIDERS)
      || !manifestSameJson(manifest.speeds, MANIFEST_RUNTIME_SPEEDS)
      || !manifestSameJson(manifest.tiers, manifestProjectTiers(compiled.priceCards))
      || !manifestSameJson(manifest.plans.map(({ id, label }) => [id, label]), MANIFEST_RUNTIME_PLANS)) {
    manifestSchema("runtime.vocabulary");
  }
  if (manifest.models.length < compiled.modelCatalog.length
      || manifest.models.filter((row) => row.provider === "openai_codex").length > 512) {
    manifestSchema("runtime.models");
  }
  const models = new Map();
  for (const [i, row] of manifest.models.entries()) {
    const original = compiled.modelCatalog[i];
    const path = "models[" + i + "]";
    if (original && !manifestModelCoreCarried(original, row, true)) {
      manifestFail("CATALOG_COMPILED_NOT_COVERED", path);
    }
    if (row.provider !== "openai_codex" || row.allowanceTrack !== "primary") {
      if (!original || !manifestModelCoreCarried(original, row, false)
          || original.label !== row.label || row.hidden) manifestSchema(path);
    } else {
      if (!CATALOG_PUBLIC_ID_PATTERN.test(row.id) || !CATALOG_PUBLIC_LABEL_PATTERN.test(row.label)
          || (!original && (["unknown", "unrecognized", "missing", "other", "constructor", "prototype"].includes(row.id)
            || row.hidden))
          || (row.pricingStatus === "assumed_alias" && original?.pricingStatus !== "assumed_alias")) {
        manifestSchema(path);
      }
      models.set(row.id, row);
    }
  }
  for (const [i, card] of compiled.priceCards.entries()) {
    if (!manifestSameJson(manifest.priceCards[i], card)) {
      manifestFail("CATALOG_COMPILED_NOT_COVERED", "compiled.priceCards[" + i + "]");
    }
  }
  const replacements = manifestRuntimeRetractions(manifest, compiled.priceCards.length);
  const active = activeCatalogPriceCards(manifest);
  const activeIds = new Set(active.map((card) => card.id));
  for (let i = compiled.priceCards.length; i < manifest.priceCards.length; i += 1) {
    const card = manifest.priceCards[i];
    const path = "priceCards[" + i + "]";
    const row = models.get(card.model);
    if (card.provider !== "openai" || card.region !== "global" || row?.pricingStatus !== "published"
        || card.metadata.price_card_kind !== undefined
        || (!replacements.has(card.id) && (card.aliases !== undefined || !card.effective.from))) {
      manifestCards(path);
    }
    const seen = new Set();
    for (const component of card.components) {
      const name = component.usage_component;
      if (seen.has(name)) manifestCards(path + ".components");
      seen.add(name);
      if (!MANIFEST_RUNTIME_COMPONENTS.has(name)) {
        // Replacements already proved exact equality for tool components.
        if (!replacements.has(card.id)) manifestCards(path + ".components");
        continue;
      }
      if (component.unit !== "token" || component.price.per !== "1000000"
          || !/^(?:0|[1-9]\d{0,8})(?:\.\d{1,12})?$/u.test(component.price.amount)) {
        manifestCards(path + ".components");
      }
    }
    if (!seen.has("input_uncached_tokens") || !seen.has("output_text_tokens")) manifestCards(path + ".components");
    if (activeIds.has(card.id) && manifestBandOf(card) !== null
        && !active.some((pair) => manifestSameContext(card, pair) && manifestSameEffective(card, pair)
          && manifestBandOf(pair) !== null && manifestBandOf(card) !== manifestBandOf(pair))) {
      manifestCards(path + ".contextBoundary");
    }
  }
  manifestValidatePremiumRates(active);
  for (const model of models.values()) {
    if (model.pricingStatus === "assumed_alias") continue;
    const standard = active.some((card) => card.model === model.id && card.provider === "openai"
      && card.service_tier === "standard" && card.metadata.price_card_kind === undefined);
    if (standard !== (model.pricingStatus === "published")) manifestCards("runtime.priceCoverage");
  }
}

// ---------------------------------------------------------------------------
// Readers: registry identity, public roster, recognition
// ---------------------------------------------------------------------------

/**
 * The registry identity a v2 manifest states, in the compiled
 * APP_PRICE_REGISTRY_MANIFEST shape (version, sha256, observedAt, priceBasis,
 * historicalDefault, ordered sources). Null for v1, which has no ordered
 * sources.
 */
export function catalogRegistryManifest(manifest) {
  if (manifest.schemaVersion !== CATALOG_MANIFEST_SCHEMA_VERSION_V2) return null;
  return Object.freeze({
    version: manifest.compat.registryVersion,
    sha256: manifest.compat.registrySha256,
    observedAt: manifest.compat.registryObservedAt,
    priceBasis: manifest.normalization.priceBasis,
    historicalDefault: manifest.normalization.historicalDefault,
    sources: Object.freeze(manifest.compat.registrySources.map((source) => Object.freeze({
      provider: source.provider,
      url: source.url,
      observedAt: source.observedAt,
      evidenceVersion: source.evidenceVersion,
      evidenceUrls: Object.freeze([...source.evidenceUrls]),
      evidenceSha256: source.evidenceSha256,
    }))),
  });
}

/**
 * The public roster of a validated v2 manifest: frozen `{ id, label, family,
 * order }` entries in pin order (order = pin index; label from the model
 * row). The ONLY reader of `display`. Null for v1: the caller keeps its
 * code-defined roster, never an empty or partial block.
 */
export function catalogPublicRoster(manifest) {
  if (manifest.schemaVersion !== CATALOG_MANIFEST_SCHEMA_VERSION_V2) return null;
  const labels = new Map(manifest.models.map((model) => [model.id, model.label]));
  return Object.freeze(manifest.display.publicPins.map((pin, order) => Object.freeze({
    id: pin.modelId,
    label: labels.get(pin.modelId),
    family: pin.family,
    order,
  })));
}

/**
 * The recognition rule (normative on both lines). The guard runs first, so a
 * value outside the wire grammar is `unrecognized` even when its case fold
 * would equal an id; an in-grammar token is looked up by its ASCII lowercase
 * form. `recognized.model` is the manifest row (lowercase id); `unseen.token`
 * is exactly the guarded original, case preserved, never lowercased.
 * Recognition is identity, not pricing (`unpriced`, `spark` and `hidden` rows
 * are recognized). It never chooses a wire model string.
 */
export function catalogModelForObservedToken(manifest, value, { provider } = {}) {
  const guarded = manifestGuardCatalogToken(value);
  if (guarded.status === "missing") return { status: "missing" };
  if (guarded.status === "unrecognized") return { status: "unrecognized" };
  const key = guarded.token.toLowerCase();
  const row = manifest.models.find((entry) => entry.id === key
    && (provider === undefined || entry.provider === provider));
  return row === undefined ? { status: "unseen", token: guarded.token } : { status: "recognized", model: row };
}
