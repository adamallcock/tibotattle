// The pinned catalog signing keys, served as the package subpath
// `@app-usagemonitor/telemetry-contract/catalog-manifest-keys`
// (src/catalog-manifest-keys.js). The package index never re-exports this
// module (see catalog-manifest.d.ts): a key rotation or revocation is a
// client release, never a kernel change.

export type CatalogKeyChannel = "production" | "staging";
export type CatalogKeySlot = "current" | "next";
export interface PinnedCatalogKey {
  /** The envelope key id, for example `catalog-prod-2026a`. */
  keyId: string;
  /** Standard base64 of the raw 32-byte Ed25519 public key. */
  publicKey: string;
  /** Lowercase hex SHA-256 of the raw 32-byte public key. */
  sha256: string;
}
export const CATALOG_KEY_CHANNELS: readonly ["production", "staging"];
export const CATALOG_KEY_SLOTS: readonly ["current", "next"];
export const CATALOG_PINNED_KEYS: Readonly<Record<CatalogKeyChannel, Readonly<Record<CatalogKeySlot,
  Readonly<PinnedCatalogKey> | null>>>>;
/** The trusted keys for one channel, in slot order; throws TypeError CATALOG_KEY_CHANNEL_INVALID otherwise. */
export function catalogTrustedKeys(channel: CatalogKeyChannel): PinnedCatalogKey[];
