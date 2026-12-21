/**
 * Node adapters for the catalog-manifest verifier
 * (`@app-usagemonitor/telemetry-contract` `verifyCatalogEnvelope`).
 *
 * The package contract has no imports and no crypto; it requires a digest
 * and an Ed25519 signature check from the caller. These adapters use
 * `node:crypto`, so they run under Node and under Electron's Node runtime
 * (whose BoringSSL backend is a separate runtime gate). They carry no trust:
 * the trusted keys are always the caller's `catalogTrustedKeys(<channel>)`.
 */
import { createHash, createPublicKey, verify } from "node:crypto";

/** DER SubjectPublicKeyInfo prefix for a raw 32-byte Ed25519 public key (RFC 8410). */
const ED25519_SPKI_PREFIX = Uint8Array.from([
  0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00,
]);

/** sha256 of the UTF-8 bytes of `text`, as 64 lowercase hex. */
export function nodeCatalogSha256Hex(text) {
  if (typeof text !== "string") throw new TypeError("CATALOG_DIGEST_INPUT_INVALID");
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/**
 * Ed25519 (RFC 8032, pure) verification of `signature` over `message` with a
 * raw 32-byte public key. Returns false, never throws, for any malformed
 * input: a non-Uint8Array argument, a key that is not 32 bytes, a signature
 * that is not 64 bytes, or a key the runtime refuses to import.
 */
export function nodeCatalogVerifyEd25519({ publicKey, message, signature } = {}) {
  if (!(publicKey instanceof Uint8Array) || publicKey.byteLength !== 32
      || !(message instanceof Uint8Array)
      || !(signature instanceof Uint8Array) || signature.byteLength !== 64) {
    return false;
  }
  try {
    const der = new Uint8Array(ED25519_SPKI_PREFIX.byteLength + publicKey.byteLength);
    der.set(ED25519_SPKI_PREFIX, 0);
    der.set(publicKey, ED25519_SPKI_PREFIX.byteLength);
    const key = createPublicKey({ key: Buffer.from(der), format: "der", type: "spki" });
    return verify(null, message, key, signature) === true;
  } catch {
    return false;
  }
}

export const NODE_CATALOG_CRYPTO = Object.freeze({
  digest: nodeCatalogSha256Hex,
  verifySignature: nodeCatalogVerifyEd25519,
});
