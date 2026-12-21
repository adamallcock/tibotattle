/**
 * The kernel's own projection of a signed catalog manifest payload
 * (S-DELTA §4.1; S-BIND §6.2): which payload fields become which bound
 * exports.
 *
 * The binder (catalog-binding.ts) receives the verified payload TEXT, never a
 * projection built elsewhere, and projects it here: the bytes are bounded,
 * hashed to the digest the selection names, parsed, required canonical
 * (JSON.stringify of the parse is the text, so a BOM, other whitespace or a
 * reordered key is refused), required schema v2 at the requested version
 * with the closed top-level key list, and then projected. Under an admitted
 * delta the projection decides the bound cards, catalog and registry, so it
 * is a compute-closure input and part of the pricing class (hashed by rule
 * whenever the pricer reaches a catalog substitute): a change here is a
 * kernel change.
 *
 * It does NOT re-run CONTRACT validation (the store verified the envelope
 * and validated the manifest; the plumbing request ran the CONTRACT checks).
 * It re-implements only CONTRACT's activeCatalogPriceCards and
 * catalogRegistryManifest for a v2 payload, and refuses any shape it cannot
 * project into the closed projection.
 *
 * Imports only ../crypto (sha256Hex). Never imports catalog-manifest.ts, so
 * manifest schema, envelope and display edits never change the kernel. A
 * refusal is an AnalyticsV2CatalogProjectionRefusal with a closed reason;
 * the binder maps it to its own closed code.
 */
import { sha256Hex } from "../crypto";

export const ANALYTICS_V2_CATALOG_PROJECTION_METHOD = "analytics-v2-catalog-projection-v1" as const;
export const ANALYTICS_V2_CATALOG_PROJECTION_SCHEMA = "analytics-v2-catalog-binding-projection-v1" as const;
/** CONTRACT's CATALOG_MAX_PAYLOAD_BYTES (a test ties them). */
export const ANALYTICS_V2_CATALOG_MAX_PAYLOAD_BYTES = 778_240;
/** CONTRACT's CATALOG_MANIFEST_SCHEMA_VERSION_V2. */
export const ANALYTICS_V2_CATALOG_SCHEMA_V2 = "tibotattle-catalog-manifest-v2" as const;
/** CONTRACT's MANIFEST_KEYS_V2, in its order (a test ties them). */
export const ANALYTICS_V2_CATALOG_MANIFEST_KEYS_V2 = Object.freeze(["schemaVersion", "version", "previousVersion",
  "previousDigest", "publishedAt", "activateAt", "projectedFromCommit", "compat", "normalization", "assertions",
  "providers", "models", "priceCards", "retractions", "speeds", "tiers", "plans", "display"] as const);

/** The closed projection the binder derives its exports from. Closed, ordered keys at every level. */
export interface AnalyticsV2CatalogProjection {
  readonly schema: typeof ANALYTICS_V2_CATALOG_PROJECTION_SCHEMA;
  /** >= 2. */
  readonly manifestVersion: number;
  /** sha256 of the signed payload. */
  readonly manifestDigest: string;
  /** catalogRegistryManifest(manifest), in the key order of APP_PRICE_REGISTRY_MANIFEST. */
  readonly registry: {
    readonly version: string;
    readonly sha256: string;
    readonly observedAt: string;
    readonly priceBasis: string;
    readonly historicalDefault: string;
    readonly sources: readonly {
      readonly provider: string;
      readonly url: string;
      readonly observedAt: string;
      readonly evidenceVersion: string;
      readonly evidenceUrls: readonly string[];
      readonly evidenceSha256: string;
    }[];
  };
  /** activeCatalogPriceCards(manifest), manifest order. */
  readonly priceCards: readonly Readonly<Record<string, unknown>>[];
  /** compat.catalogVersion. */
  readonly catalogVersion: string;
  /** Manifest order; `hidden` dropped (display only). */
  readonly models: readonly {
    readonly id: string;
    readonly label: string;
    readonly provider: string;
    readonly allowanceTrack: string;
    readonly pricingStatus: string;
    readonly priceModelId: string | null;
  }[];
}

/** Why a payload cannot be projected: `payload` (not this digest's canonical v2 text) or `schemaVersion`. */
export type AnalyticsV2CatalogProjectionReason = "payload" | "schemaVersion";

export class AnalyticsV2CatalogProjectionRefusal extends Error {
  readonly reason: AnalyticsV2CatalogProjectionReason;

  constructor(reason: AnalyticsV2CatalogProjectionReason) {
    super(`ANALYTICS_V2_CATALOG_PROJECTION_${reason === "payload" ? "PAYLOAD" : "SCHEMA_VERSION"}`);
    this.name = "AnalyticsV2CatalogProjectionRefusal";
    this.reason = reason;
  }
}

function refuse(reason: AnalyticsV2CatalogProjectionReason): never {
  throw new AnalyticsV2CatalogProjectionRefusal(reason);
}

const HEX64 = /^[0-9a-f]{64}$/u;
const MAX_MANIFEST_VERSION = 2_147_483_647;
const utf8 = new TextEncoder();

type JsonRecord = Record<string, unknown>;

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasOrderedKeys(value: unknown, keys: readonly string[]): value is JsonRecord {
  if (!isRecord(value)) return false;
  const actual = Object.keys(value);
  return actual.length === keys.length && actual.every((key, index) => key === keys[index]);
}

const isString = (value: unknown): value is string => typeof value === "string";

/** CONTRACT's activeCatalogPriceCards: the cards no retraction names, in manifest order. */
export function activeCatalogPriceCards<Card extends { readonly id?: unknown }>(manifest: {
  readonly priceCards: readonly Card[];
  readonly retractions: readonly { readonly cardId: unknown }[];
}): Card[] {
  const retracted = new Set(manifest.retractions.map((entry) => entry.cardId));
  return manifest.priceCards.filter((card) => !retracted.has(card.id));
}

/**
 * CONTRACT's catalogRegistryManifest for a v2 payload: the registry identity
 * in the key order of the compiled APP_PRICE_REGISTRY_MANIFEST (version,
 * sha256, observedAt, priceBasis, historicalDefault, sources).
 */
export function catalogRegistryManifest(manifest: {
  readonly compat: {
    readonly registryVersion: string;
    readonly registrySha256: string;
    readonly registryObservedAt: string;
    readonly registrySources: readonly AnalyticsV2CatalogProjection["registry"]["sources"][number][];
  };
  readonly normalization: { readonly priceBasis: string; readonly historicalDefault: string };
}): AnalyticsV2CatalogProjection["registry"] {
  return {
    version: manifest.compat.registryVersion,
    sha256: manifest.compat.registrySha256,
    observedAt: manifest.compat.registryObservedAt,
    priceBasis: manifest.normalization.priceBasis,
    historicalDefault: manifest.normalization.historicalDefault,
    sources: manifest.compat.registrySources.map((source) => ({
      provider: source.provider,
      url: source.url,
      observedAt: source.observedAt,
      evidenceVersion: source.evidenceVersion,
      evidenceUrls: [...source.evidenceUrls],
      evidenceSha256: source.evidenceSha256,
    })),
  };
}

/** The fields the projection reads, each of the type it projects, else a `payload` refusal. */
function projectable(manifest: JsonRecord): void {
  const { compat, normalization, priceCards, retractions, models } = manifest;
  if (!isRecord(compat) || !isString(compat.registryVersion) || !isString(compat.registrySha256)
      || !HEX64.test(compat.registrySha256) || !isString(compat.registryObservedAt)
      || !isString(compat.catalogVersion) || !Array.isArray(compat.registrySources)) {
    refuse("payload");
  }
  if (!compat.registrySources.every((source) => isRecord(source) && isString(source.provider) && isString(source.url)
      && isString(source.observedAt) && isString(source.evidenceVersion) && Array.isArray(source.evidenceUrls)
      && source.evidenceUrls.every(isString) && isString(source.evidenceSha256))) {
    refuse("payload");
  }
  if (!isRecord(normalization) || !isString(normalization.priceBasis) || !isString(normalization.historicalDefault)) {
    refuse("payload");
  }
  if (!Array.isArray(priceCards) || !priceCards.every(isRecord)) refuse("payload");
  if (!Array.isArray(retractions) || !retractions.every((entry) => isRecord(entry) && isString(entry.cardId))) {
    refuse("payload");
  }
  if (!Array.isArray(models) || !models.every((model) => isRecord(model) && isString(model.id) && isString(model.label)
      && isString(model.provider) && isString(model.allowanceTrack) && isString(model.pricingStatus)
      && (model.priceModelId === null || isString(model.priceModelId)))) {
    refuse("payload");
  }
}

/**
 * Re-hash and project a verified payload: the text is at most
 * ANALYTICS_V2_CATALOG_MAX_PAYLOAD_BYTES, hashes to `manifestDigest`, is the
 * canonical JSON of its parse, states schema v2 at `manifestVersion` with
 * exactly the v2 top-level keys in order, and has the fields the projection
 * reads. Then the S-BIND §6.2 projection. Refusals: `schemaVersion` for any
 * other payload schema, `payload` for everything else.
 */
export async function analyticsV2CatalogProjectionOfPayload(input: {
  readonly manifestVersion: number;
  readonly manifestDigest: string;
  readonly payloadText: string;
}): Promise<AnalyticsV2CatalogProjection> {
  const { manifestVersion, manifestDigest, payloadText } = input ?? {};
  if (typeof manifestVersion !== "number" || !Number.isSafeInteger(manifestVersion) || manifestVersion < 2
      || manifestVersion > MAX_MANIFEST_VERSION || !isString(manifestDigest) || !HEX64.test(manifestDigest)
      || !isString(payloadText)) {
    refuse("payload");
  }
  if (payloadText.length > ANALYTICS_V2_CATALOG_MAX_PAYLOAD_BYTES
      || utf8.encode(payloadText).byteLength > ANALYTICS_V2_CATALOG_MAX_PAYLOAD_BYTES) {
    refuse("payload");
  }
  if (await sha256Hex(payloadText) !== manifestDigest) refuse("payload");
  let parsed: unknown;
  try {
    parsed = JSON.parse(payloadText);
  } catch {
    return refuse("payload");
  }
  if (JSON.stringify(parsed) !== payloadText || !isRecord(parsed)) refuse("payload");
  if (parsed.schemaVersion !== ANALYTICS_V2_CATALOG_SCHEMA_V2) refuse("schemaVersion");
  if (parsed.version !== manifestVersion || !hasOrderedKeys(parsed, ANALYTICS_V2_CATALOG_MANIFEST_KEYS_V2)) {
    refuse("payload");
  }
  projectable(parsed);
  const manifest = parsed as unknown as Parameters<typeof catalogRegistryManifest>[0] & {
    readonly compat: { readonly catalogVersion: string };
    readonly priceCards: readonly JsonRecord[];
    readonly retractions: readonly { readonly cardId: string }[];
    readonly models: readonly AnalyticsV2CatalogProjection["models"][number][];
  };
  return {
    schema: ANALYTICS_V2_CATALOG_PROJECTION_SCHEMA,
    manifestVersion,
    manifestDigest,
    registry: catalogRegistryManifest(manifest),
    priceCards: activeCatalogPriceCards(manifest),
    catalogVersion: manifest.compat.catalogVersion,
    models: manifest.models.map(({ id, label, provider, allowanceTrack, pricingStatus, priceModelId }) =>
      ({ id, label, provider, allowanceTrack, pricingStatus, priceModelId })),
  };
}
