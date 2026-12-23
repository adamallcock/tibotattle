import signatureModule from "./sparkle-ed25519.wasm";

interface StreamExports {
  readonly memory: WebAssembly.Memory;
  input_ptr(): number;
  init(): number;
  update(length: number): number;
  finish(): number;
}

const CHUNK_SIZE = 65536;

function instance(): StreamExports {
  const exports = new WebAssembly.Instance(signatureModule).exports;
  if (!(exports.memory instanceof WebAssembly.Memory)
      || typeof exports.input_ptr !== "function" || typeof exports.init !== "function"
      || typeof exports.update !== "function" || typeof exports.finish !== "function") {
    throw new Error("Invalid signature verifier");
  }
  return exports as unknown as StreamExports;
}

/** Verify the original Ed25519 signature and SHA-256 over the same bounded stream. */
export async function verifySparkleArtifactStream(
  body: ReadableStream<Uint8Array>,
  expectedLength: number,
  expectedSha256: string,
  publicKey: Uint8Array,
  signature: Uint8Array,
): Promise<boolean> {
  const reader = body.getReader();
  let writer: WritableStreamDefaultWriter<ArrayBuffer | ArrayBufferView> | undefined;
  let digest: DigestStream | undefined;
  let complete = false;
  try {
    if (publicKey.length !== 32 || signature.length !== 64) return false;
    const verifier = instance();
    const pointer = verifier.input_ptr() >>> 0;
    if (pointer + CHUNK_SIZE > verifier.memory.buffer.byteLength) return false;
    const scratch = () => new Uint8Array(verifier.memory.buffer, pointer, CHUNK_SIZE);
    scratch().set(publicKey);
    scratch().set(signature, 32);
    if (verifier.init() !== 1) return false;
    digest = new crypto.DigestStream("SHA-256");
    // Observe rejection even when verification stops early.
    void digest.digest.catch(() => {});
    writer = digest.getWriter();
    let length = 0;
    while (true) {
      const result = await reader.read();
      if (result.done) break;
      const chunk = result.value;
      if (!(chunk instanceof Uint8Array) || chunk.byteLength > expectedLength - length) return false;
      length += chunk.byteLength;
      for (let offset = 0; offset < chunk.length; offset += CHUNK_SIZE) {
        const part = chunk.subarray(offset, Math.min(offset + CHUNK_SIZE, chunk.length));
        scratch().set(part);
        if (verifier.update(part.length) !== 1) return false;
        await writer.write(part);
      }
    }
    if (length !== expectedLength) return false;
    await writer.close();
    const hash = new Uint8Array(await digest.digest);
    const actual = [...hash].map((byte) => byte.toString(16).padStart(2, "0")).join("");
    complete = true;
    return actual === expectedSha256 && verifier.finish() === 1;
  } finally {
    if (!complete) {
      await reader.cancel().catch(() => {});
      await writer?.abort().catch(() => {});
    }
    reader.releaseLock();
    writer?.releaseLock();
  }
}
