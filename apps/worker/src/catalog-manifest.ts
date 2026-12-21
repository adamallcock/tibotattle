/** Hosted facade over the shared, runtime-neutral signed catalog contract. */
export * from "@app-usagemonitor/telemetry-contract/catalog-manifest";
export type { CatalogPriceCard as PriceCard } from "@app-usagemonitor/telemetry-contract/catalog-manifest";
import type { CatalogSpeed } from "@app-usagemonitor/telemetry-contract/catalog-manifest";

export async function webCryptoSha256Hex(text: string): Promise<string> {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export async function webCryptoVerifyEd25519({ publicKey, message, signature }: {
  publicKey: Uint8Array; message: Uint8Array; signature: Uint8Array;
}): Promise<boolean> {
  try {
    const key = await crypto.subtle.importKey("raw", Uint8Array.from(publicKey), "Ed25519", false, ["verify"]);
    return await crypto.subtle.verify("Ed25519", key, Uint8Array.from(signature), Uint8Array.from(message));
  } catch { return false; }
}

/** Server pricing has an exact-tier path for ChatGPT Ultrafast. */
export const CATALOG_SERVER_PRICING_SPEEDS: readonly CatalogSpeed[] = Object.freeze([
  { billingSurface: "chatgpt_subscription", token: "standard", rule: "standard_counterfactual" },
  { billingSurface: "chatgpt_subscription", token: "fast", rule: "priority_ratio" },
  { billingSurface: "chatgpt_subscription", token: "unknown", rule: "standard_counterfactual" },
  { billingSurface: "chatgpt_subscription", token: "other", rule: "standard_counterfactual" },
  { billingSurface: "claude_subscription", token: "standard", rule: "standard_counterfactual" },
  { billingSurface: "claude_subscription", token: "fast", rule: "standard_counterfactual" },
  { billingSurface: "claude_subscription", token: "unknown", rule: "standard_counterfactual" },
  { billingSurface: "claude_subscription", token: "other", rule: "standard_counterfactual" },
  { billingSurface: "chatgpt_subscription", token: "ultrafast", rule: "exact_tier_card" },
  { billingSurface: "claude_subscription", token: "ultrafast", rule: "unpriced" },
]);

/** Digest of the archived, unsigned schema-v2 predecessor. */
export const CATALOG_MANIFEST_0002_DIGEST = "4812245af93041031901f29dc17270d9e4be0f151f8dd9f2c637049bf89ae8b5";

import {
  CATALOG_BASELINE_DIGEST, CATALOG_RELEASE_ANCHOR, CATALOG_ENVELOPE_FORMAT, CatalogManifestError, catalogSignedMessage, encodeBase64,
  encodeBase64Url, decodeBase64Url, parseCanonicalCatalogPayload, verifyCatalogEnvelope as verifySharedCatalogEnvelope,
  type CatalogDigest, type CatalogTrustedKey, type CatalogSignatureVerifier,
} from "@app-usagemonitor/telemetry-contract/catalog-manifest";

/** Historical roots and the first signed release have fixed reviewed identities. */
export function assertHostedCatalogAnchor({ version, digest }: { version: number; digest: string }): void {
  const pinned = version === 1 ? CATALOG_BASELINE_DIGEST
    : version === 2 ? CATALOG_MANIFEST_0002_DIGEST
      : version === CATALOG_RELEASE_ANCHOR.version ? CATALOG_RELEASE_ANCHOR.digest : null;
  if (pinned !== null && pinned !== digest) throw new CatalogManifestError("CATALOG_CHAIN_MISMATCH");
}

/** Runtime defaults are supplied explicitly to the portable contract. */
export function verifyCatalogEnvelope(envelopeText: string, options: {
  trustedKeys: readonly CatalogTrustedKey[];
  digest?: CatalogDigest;
  verifySignature?: CatalogSignatureVerifier;
}) {
  return verifySharedCatalogEnvelope(envelopeText, {
    trustedKeys: options.trustedKeys,
    digest: options.digest ?? webCryptoSha256Hex,
    verifySignature: options.verifySignature ?? webCryptoVerifyEd25519,
  });
}

export function guardCatalogToken(value: unknown):
  { status: "missing" } | { status: "unrecognized" } | { status: "token"; token: string } {
  if (value === null || value === undefined || value === "") return { status: "missing" };
  return typeof value === "string" && /^[A-Za-z0-9._:-]{1,64}$/u.test(value)
    ? { status: "token", token: value } : { status: "unrecognized" };
}

export function encodeCatalogEnvelope({ keyId, payloadText, signature }: {
  keyId: string; payloadText: string; signature: Uint8Array;
}): string {
  if (!/^[a-z0-9][a-z0-9-]{0,47}$/u.test(keyId) || signature.byteLength !== 64) {
    throw new CatalogManifestError("CATALOG_ENVELOPE_INVALID");
  }
  return JSON.stringify({ format: CATALOG_ENVELOPE_FORMAT, keyId,
    payload: encodeBase64Url(new TextEncoder().encode(payloadText)), signature: encodeBase64Url(signature) });
}

/** Used only by the explicitly owner-run signing tool and synthetic tests. */
export async function signCatalogPayload({ payloadText, keyId, privateKeyPkcs8 }: {
  payloadText: string; keyId: string; privateKeyPkcs8: Uint8Array;
}): Promise<{ envelopeText: string; publicKey: string }> {
  parseCanonicalCatalogPayload(payloadText);
  let privateKey: CryptoKey;
  try {
    privateKey = await crypto.subtle.importKey("pkcs8", Uint8Array.from(privateKeyPkcs8), "Ed25519", true, ["sign"]);
  } catch { throw new CatalogManifestError("CATALOG_SIGNING_KEY_INVALID"); }
  const jwk = await crypto.subtle.exportKey("jwk", privateKey) as JsonWebKey;
  const publicKey = typeof jwk.x === "string" ? decodeBase64Url(jwk.x) : null;
  if (publicKey === null || publicKey.byteLength !== 32) throw new CatalogManifestError("CATALOG_SIGNING_KEY_INVALID");
  const signature = new Uint8Array(await crypto.subtle.sign("Ed25519", privateKey,
    catalogSignedMessage(new TextEncoder().encode(payloadText))));
  return { envelopeText: encodeCatalogEnvelope({ keyId, payloadText, signature }), publicKey: encodeBase64(publicKey) };
}
