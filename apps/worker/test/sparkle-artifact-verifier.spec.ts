import { describe, expect, it } from "vitest";
import { verifySparkleArtifactStream } from "../src/sparkle-artifact-verifier";

function stream(bytes: Uint8Array, sizes: number[]): ReadableStream<Uint8Array> {
  let offset = 0;
  let index = 0;
  return new ReadableStream({
    pull(controller) {
      if (offset === bytes.length) {
        controller.close();
        return;
      }
      const size = sizes[index++ % sizes.length]!;
      const end = Math.min(offset + size, bytes.length);
      controller.enqueue(bytes.subarray(offset, end));
      offset = end;
    },
  });
}

async function sha(bytes: Uint8Array): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return [...digest].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

describe("streamed Sparkle artifact verification", () => {
  it("verifies ordinary Ed25519 and SHA-256 over irregular chunks and rejects altered inputs", async () => {
    const bytes = Uint8Array.from({ length: 200_013 }, (_, i) => i % 251);
    const keys = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]) as CryptoKeyPair;
    const publicKey = new Uint8Array(await crypto.subtle.exportKey("raw", keys.publicKey) as ArrayBuffer);
    const signature = new Uint8Array(await crypto.subtle.sign("Ed25519", keys.privateKey, bytes));
    const digest = await sha(bytes);
    const chunks = [1, 17, 65535, 90000, 3];
    expect(await verifySparkleArtifactStream(stream(bytes, chunks), bytes.length, digest, publicKey, signature)).toBe(true);
    const altered = bytes.slice();
    altered[90000] = altered[90000]! ^ 1;
    expect(await verifySparkleArtifactStream(stream(altered, chunks), bytes.length, digest, publicKey, signature)).toBe(false);
    expect(await verifySparkleArtifactStream(stream(altered, chunks), bytes.length, await sha(altered), publicKey, signature)).toBe(false);
    const wrongSignature = signature.slice();
    wrongSignature[12] = wrongSignature[12]! ^ 1;
    expect(await verifySparkleArtifactStream(stream(bytes, chunks), bytes.length, digest, publicKey, wrongSignature)).toBe(false);
    expect(await verifySparkleArtifactStream(stream(bytes, chunks), bytes.length, "0".repeat(64), publicKey, signature)).toBe(false);
    expect(await verifySparkleArtifactStream(stream(bytes, chunks), bytes.length + 1, digest, publicKey, signature)).toBe(false);
    expect(await verifySparkleArtifactStream(stream(bytes, chunks), bytes.length - 1, digest, publicKey, signature)).toBe(false);
  });

  it("cancels an oversized stream and propagates read failures", async () => {
    const keys = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]) as CryptoKeyPair;
    const publicKey = new Uint8Array(await crypto.subtle.exportKey("raw", keys.publicKey) as ArrayBuffer);
    const signature = new Uint8Array(await crypto.subtle.sign("Ed25519", keys.privateKey, new Uint8Array(1)));
    let canceled = false;
    const oversized = new ReadableStream<Uint8Array>({
      pull(controller) { controller.enqueue(new Uint8Array(2)); },
      cancel() { canceled = true; },
    });
    expect(await verifySparkleArtifactStream(oversized, 1, "0".repeat(64), publicKey, signature)).toBe(false);
    expect(canceled).toBe(true);
    const failed = new ReadableStream<Uint8Array>({
      pull(controller) { controller.error(new Error("fixture read failure")); },
    });
    await expect(verifySparkleArtifactStream(failed, 1, "0".repeat(64), publicKey, signature))
      .rejects.toThrow("fixture read failure");
  });
});
