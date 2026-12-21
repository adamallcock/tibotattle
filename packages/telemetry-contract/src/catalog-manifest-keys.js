/**
 * Pinned catalog-manifest public keys (client copy of the server line's
 * `apps/worker/src/catalog-manifest-keys.ts`, byte-for-byte the same values).
 *
 * Trust in a manifest comes only from these code-pinned public keys, never
 * from configuration, the environment, files or a database. Each channel has
 * two slots, `current` and `next`, so a key can rotate without a flag day; a
 * staging key never verifies on the production channel. Each pin carries the
 * key id, the standard base64 of the raw 32-byte Ed25519 public key and the
 * SHA-256 fingerprint of those 32 bytes. There is no `test` channel: tests
 * inject trust through the verifier's `trustedKeys` argument only, under a
 * reserved test key-id prefix that runtime sources never name (enforced by
 * test/catalog-manifest-contract.test.js).
 *
 * The client never signs, so this module carries no signing references. The
 * private halves stay with the owner (server-line signing runbook).
 *
 * No imports, so the browser mirror and every runtime load it unchanged.
 */

export const CATALOG_KEY_CHANNELS = Object.freeze(["production", "staging"]);
export const CATALOG_KEY_SLOTS = Object.freeze(["current", "next"]);

export const CATALOG_PINNED_KEYS = Object.freeze({
  production: Object.freeze({
    current: Object.freeze({
      keyId: "catalog-prod-2026a",
      publicKey: "7nzLOQZ02fOV27RWXFba3VTHOxiynf52KzSeuivRd3w=",
      sha256: "a50e9d9390b077f1602c2441b803ab4eac697153a3aba5128cdd41218d2d2e47",
    }),
    next: Object.freeze({
      keyId: "catalog-prod-2026b",
      publicKey: "K1qDGceqvUpvqcK/EV0DbOznewe0Ry7o05KN/2B0tkc=",
      sha256: "c6c5a025258402d726507f7c71ef4cc1df13995e3dcebeedacefb07e548cb906",
    }),
  }),
  staging: Object.freeze({
    current: Object.freeze({
      keyId: "catalog-staging-2026a",
      publicKey: "AZEgwHLwS6dF8HTW/+xiS8KUN+x7iWftqCTYZzhoDr0=",
      sha256: "c248132989967ed694518200ac7eb40ae67e30fd354c8d56d6f20a5a8d8af8fa",
    }),
    next: Object.freeze({
      keyId: "catalog-staging-2026b",
      publicKey: "IsaCR0soqJOP/tSPdVpZ+sIySy8BhtfzHXCRUYgM9mM=",
      sha256: "14d243042dff76dbbb5ede044409e2c075dfbf88424557de5cfff9180f94fa3d",
    }),
  }),
});

/** The trusted keys for one channel, in slot order (current, then next), as fresh copies. */
export function catalogTrustedKeys(channel) {
  if (!CATALOG_KEY_CHANNELS.includes(channel)) throw new TypeError("CATALOG_KEY_CHANNEL_INVALID");
  const slots = CATALOG_PINNED_KEYS[channel];
  return CATALOG_KEY_SLOTS.map((slot) => slots[slot])
    .filter((entry) => entry !== null)
    .map((entry) => ({ ...entry }));
}
