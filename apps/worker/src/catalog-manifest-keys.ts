/** The same reviewed key pins are used by the desktop and hosted readers. */
export * from "@app-usagemonitor/telemetry-contract/catalog-manifest-keys";
import { CATALOG_KEY_CHANNELS, CATALOG_KEY_SLOTS, CATALOG_PINNED_KEYS,
  type CatalogKeyChannel, type CatalogKeySlot } from "@app-usagemonitor/telemetry-contract/catalog-manifest-keys";
export const CATALOG_SIGNING_ENVIRONMENT_VARIABLE = "TIBOTATTLE_CATALOG_SIGNING_KEY";
export const CATALOG_SIGNING_SECRET_HELPER_PREFIX = "tibotattle-";

export interface CatalogSigningKeyReference {
  channel: CatalogKeyChannel;
  slot: CatalogKeySlot;
  keyId: string;
  /** The `secret` helper name: `tibotattle-<keyId>` (Keychain service `codex-secret-tibotattle-<keyId>`). */
  secretHelperName: string;
  environmentVariable: string;
}

/** The signing reference for one channel and slot; null when that slot is empty. */
export function catalogSigningKeyReference(channel: CatalogKeyChannel,
  slot: CatalogKeySlot = "current"): CatalogSigningKeyReference | null {
  if (!CATALOG_KEY_CHANNELS.includes(channel)) throw new TypeError("CATALOG_KEY_CHANNEL_INVALID");
  if (!CATALOG_KEY_SLOTS.includes(slot)) throw new TypeError("CATALOG_KEY_SLOT_INVALID");
  const pinned = CATALOG_PINNED_KEYS[channel][slot];
  if (pinned === null) return null;
  return Object.freeze({
    channel,
    slot,
    keyId: pinned.keyId,
    secretHelperName: `${CATALOG_SIGNING_SECRET_HELPER_PREFIX}${pinned.keyId}`,
    environmentVariable: CATALOG_SIGNING_ENVIRONMENT_VARIABLE,
  });
}
