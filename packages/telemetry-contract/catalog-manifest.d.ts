// Shared signed catalog data. Served only from the catalog-manifest subpath.

export const CATALOG_RELEASE_ANCHOR: Readonly<{version: 3; digest: string}>;
export const CATALOG_MANIFEST_SCHEMA_VERSION: "tibotattle-catalog-manifest-v1";
export const CATALOG_MANIFEST_SCHEMA_VERSION_V2: "tibotattle-catalog-manifest-v2";
export const CATALOG_MANIFEST_SCHEMA_VERSIONS: readonly [
  typeof CATALOG_MANIFEST_SCHEMA_VERSION,
  typeof CATALOG_MANIFEST_SCHEMA_VERSION_V2,
];
export const CATALOG_ENVELOPE_FORMAT: "catalog-envelope-v1";
export const CATALOG_SIGNATURE_DOMAIN: "tibotattle-catalog-manifest-v1\n";
export const CATALOG_TOKEN_GUARD_VERSION: "catalog-token-guard-v1";
export const CATALOG_TOKEN_PATTERN: RegExp;
export const CATALOG_MAX_ENVELOPE_BYTES: 1048576;
export const CATALOG_MAX_PAYLOAD_BYTES: 778240;
export const CATALOG_MAX_VERSION: 2147483647;
export const CATALOG_REGISTRY_HISTORICAL_DEFAULT: "event_time_when_official_effective_window_matches";
export const CATALOG_SPEED_SURFACE_PRICE_PROVIDER: Readonly<{
  chatgpt_subscription: "openai";
  claude_subscription: "anthropic";
}>;
export const CATALOG_PUBLIC_ID_PATTERN: RegExp;
export const CATALOG_PUBLIC_LABEL_PATTERN: RegExp;
export const CATALOG_PUBLIC_FAMILY_PATTERN: RegExp;
export const CATALOG_PUBLIC_ROSTER_MAX_PINS: 128;
export const CATALOG_ED25519_ORDER_LE_HEX: "edd3f55c1a631258d69cf7a2def9de1400000000000000000000000000000010";
export const CATALOG_ERROR_CODES: readonly [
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
];
export type CatalogErrorCode = typeof CATALOG_ERROR_CODES[number];

export class CatalogManifestError extends Error {
  constructor(code: CatalogErrorCode, detail?: string | null);
  readonly name: "CatalogManifestError";
  readonly code: CatalogErrorCode;
  /** A structural path such as `priceCards[3].components[1]`; never a value. */
  readonly detail: string | null;
}

/** sha256 of the UTF-8 bytes of `text`, as 64 lowercase hex. */
export type CatalogDigest = (text: string) => Promise<string> | string;
export type CatalogSignatureVerifier = (input: {
  publicKey: Uint8Array;
  message: Uint8Array;
  signature: Uint8Array;
}) => Promise<boolean> | boolean;

export interface CatalogTrustedKey {
  keyId: string;
  /** Standard base64 of the raw 32-byte Ed25519 public key. */
  publicKey: string;
}

export type CatalogPriceCard = Readonly<Record<string, unknown>> & {
  readonly id: string;
  readonly provider: string;
  readonly model: string;
  readonly service_tier: string;
};
export interface CatalogProvider { id: string; priceProvider: string; surface: string }
export interface CatalogModel {
  id: string;
  label: string;
  provider: string;
  allowanceTrack: "primary" | "spark";
  pricingStatus: "published" | "assumed_alias" | "unpriced";
  priceModelId: string | null;
  hidden: boolean;
}
export interface CatalogRetraction {
  cardId: string;
  inVersion: number;
  reason: "price_correction" | "withdrawn" | "superseded";
  supersededBy: string[];
}
export interface CatalogSpeed {
  billingSurface: "chatgpt_subscription" | "claude_subscription";
  token: string;
  rule: "standard_counterfactual" | "priority_ratio" | "unpriced" | "exact_tier_card";
}
export interface CatalogTier { priceProvider: string; token: string }
export interface CatalogPlan { id: string; label: string | null }
export interface CatalogRegistrySource {
  provider: string;
  url: string;
  observedAt: string;
  evidenceVersion: string;
  evidenceUrls: string[];
  evidenceSha256: string;
}
export interface CatalogPublicPin { modelId: string; family: string }
export interface CatalogDisplay { publicPins: CatalogPublicPin[]; publicHidden: string[] }

export interface CatalogManifestV1 {
  schemaVersion: typeof CATALOG_MANIFEST_SCHEMA_VERSION;
  version: number;
  previousVersion: number | null;
  previousDigest: string | null;
  publishedAt: string;
  activateAt: string;
  projectedFromCommit: string | null;
  compat: {
    registryVersion: string;
    registryObservedAt: string;
    registrySha256: string;
    catalogVersion: string;
  };
  normalization: {
    priceBasis: "official_api_price_not_subscription_allowance";
    currency: "USD";
    per: "1000000";
    priceEpochBasis: "event_time_when_registry_has_effective_evidence";
    tokenGuard: typeof CATALOG_TOKEN_GUARD_VERSION;
  };
  assertions: { fastModeAssumedMultiplier: string };
  providers: CatalogProvider[];
  models: CatalogModel[];
  priceCards: CatalogPriceCard[];
  retractions: CatalogRetraction[];
  speeds: CatalogSpeed[];
  tiers: CatalogTier[];
  plans: CatalogPlan[];
}
export interface CatalogManifestV2 extends Omit<CatalogManifestV1, "schemaVersion" | "compat" | "normalization"> {
  schemaVersion: typeof CATALOG_MANIFEST_SCHEMA_VERSION_V2;
  compat: CatalogManifestV1["compat"] & { registrySources: CatalogRegistrySource[] };
  normalization: CatalogManifestV1["normalization"] & {
    historicalDefault: typeof CATALOG_REGISTRY_HISTORICAL_DEFAULT;
  };
  display: CatalogDisplay;
}
export type CatalogManifest = CatalogManifestV1 | CatalogManifestV2;

export interface VerifiedCatalogManifest {
  readonly manifest: CatalogManifest;
  /** The exact signed payload text (canonical JSON). */
  readonly payloadText: string;
  /** sha256 of payloadText; the hash-chain link. */
  readonly digest: string;
  readonly keyId: string;
  readonly version: number;
}
export interface ParsedCatalogEnvelope {
  keyId: string;
  payloadBytes: Uint8Array;
  payloadText: string;
  signature: Uint8Array;
}

export type CatalogTokenGuardResult =
  | { status: "token"; token: string }
  | { status: "unrecognized" }
  | { status: "missing" };
export type CatalogRecognition =
  | { status: "recognized"; model: CatalogModel }
  | { status: "unseen"; token: string }
  | { status: "unrecognized" }
  | { status: "missing" };

export interface CompiledCatalogInputs {
  priceCards: readonly CatalogPriceCard[];
  registryVersion: string;
  registrySha256: string;
  registryObservedAt: string;
  modelCatalog: readonly Readonly<Omit<CatalogModel, "hidden">>[];
  modelCatalogVersion: string;
  planTypes: readonly string[];
  planDisplayNames: Readonly<Record<string, string>>;
  fastModeAssumedMultiplier: number;
  speeds?: readonly CatalogSpeed[];
}
export interface CompiledCatalogInputsV2 extends CompiledCatalogInputs {
  registrySources: readonly CatalogRegistrySource[];
  registryHistoricalDefault: string;
  providers: readonly CatalogProvider[];
  speeds: readonly CatalogSpeed[];
}
export interface CatalogCoverageInputs {
  priceCards: readonly CatalogPriceCard[];
  modelCatalog: CompiledCatalogInputs["modelCatalog"];
  planTypes: readonly string[];
  speeds?: readonly CatalogSpeed[];
}
export interface CatalogRelease {
  version: number;
  previousVersion: number | null;
  previousDigest: string | null;
  publishedAt: string;
  activateAt: string;
  projectedFromCommit: string | null;
}
export interface CatalogRegistryManifest {
  readonly version: string;
  readonly sha256: string;
  readonly observedAt: string;
  readonly priceBasis: string;
  readonly historicalDefault: string;
  readonly sources: readonly Readonly<CatalogRegistrySource>[];
}
export interface CatalogPublicRosterEntry {
  readonly id: string;
  readonly label: string;
  readonly family: string;
  readonly order: number;
}

export function isCatalogToken(value: unknown): value is string;
export function activeCatalogPriceCards(
  manifest: Pick<CatalogManifest, "priceCards" | "retractions">,
): CatalogPriceCard[];
export function catalogCardDigest(card: CatalogPriceCard, digest: CatalogDigest): Promise<string>;
export function catalogRegistrySha256(
  manifest: Pick<CatalogManifest, "priceCards" | "retractions">,
  digest: CatalogDigest,
): Promise<string>;
export function catalogManifestSchemaRank(schemaVersion: unknown): number;
export function validateCatalogManifestPayload(value: unknown): CatalogManifest;
export function canonicalCatalogPayloadText(manifest: CatalogManifest): string;
export function parseCanonicalCatalogPayload(payloadText: string): unknown;
export function validateCatalogManifest(value: unknown, digest: CatalogDigest): Promise<CatalogManifest>;
export function assertCatalogManifestSuccessor(args: {
  held: CatalogManifest;
  heldDigest: string;
  next: CatalogManifest;
  digest: CatalogDigest;
}): Promise<void>;
export function encodeBase64(bytes: Uint8Array): string;
export function encodeBase64Url(bytes: Uint8Array): string;
export function decodeBase64(value: string): Uint8Array | null;
export function decodeBase64Url(value: string): Uint8Array | null;
export function catalogSignedMessage(payloadBytes: Uint8Array): Uint8Array;
export function parseCatalogEnvelope(envelopeText: string): ParsedCatalogEnvelope;
/** 64 bytes and the little-endian scalar S below the group order L. */
export function isCanonicalEd25519Signature(signature: Uint8Array): boolean;
/**
 * All three options are required; a missing or non-function adapter throws
 * TypeError("CATALOG_ADAPTER_REQUIRED").
 */
export function verifyCatalogEnvelope(envelopeText: string, options: {
  trustedKeys: readonly CatalogTrustedKey[];
  digest: CatalogDigest;
  verifySignature: CatalogSignatureVerifier;
}): Promise<VerifiedCatalogManifest>;
export const CATALOG_BASELINE_SOURCE_COMMIT: "d43c8f92a059d9c577776f7eca8a331eb305b8a6";
export const CATALOG_BASELINE_RELEASE: Readonly<CatalogRelease>;
export const CATALOG_BASELINE_DIGEST: "da55288b83bbc6d012a3c087dc82db05000dfaa9c4570e73c0a74d279deec941";
export const CATALOG_COMPILED_PROVIDERS: readonly Readonly<CatalogProvider>[];
export const CATALOG_COMPILED_SPEEDS: readonly Readonly<CatalogSpeed>[];
export function projectCatalogManifest(compiled: CompiledCatalogInputs, release: CatalogRelease): CatalogManifestV1;
export function projectCatalogManifestV2(
  compiled: CompiledCatalogInputsV2,
  release: CatalogRelease,
  display: CatalogDisplay,
): CatalogManifestV2;
export function assertCatalogCompiledAssertions(manifest: CatalogManifest, compiled: {
  planTypes: readonly string[];
  fastModeAssumedMultiplier: number;
  speeds?: readonly CatalogSpeed[];
}): void;
export function assertCatalogRuntimeCompatibility(
  manifest: CatalogManifest,
  compiled: Pick<CatalogCoverageInputs, "priceCards" | "modelCatalog">,
): void;
export function assertCatalogCoversCompiled(
  manifest: CatalogManifest,
  compiled: CatalogCoverageInputs,
  digest: CatalogDigest,
): Promise<void>;
export function catalogRegistryManifest(manifest: CatalogManifest): CatalogRegistryManifest | null;
export function catalogPublicRoster(manifest: CatalogManifest): readonly CatalogPublicRosterEntry[] | null;
export function catalogModelForObservedToken(
  manifest: CatalogManifest,
  value: unknown,
  options?: { provider?: string },
): CatalogRecognition;
