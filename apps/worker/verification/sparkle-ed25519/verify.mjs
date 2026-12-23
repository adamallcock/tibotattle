import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { generateKeyPairSync, sign, verify } from 'node:crypto';

const wasm = await readFile(new URL('../../src/sparkle-ed25519.wasm', import.meta.url));
const module = await WebAssembly.compile(wasm);
assert.deepEqual(WebAssembly.Module.imports(module), []);
const { exports: api } = await WebAssembly.instantiate(module);
assert.deepEqual(Object.keys(api).sort(), ['__data_end', '__heap_base', 'finish', 'init', 'input_ptr', 'memory', 'update']);
const scratch = () => new Uint8Array(api.memory.buffer, api.input_ptr(), 65536);
const { privateKey, publicKey } = generateKeyPairSync('ed25519');
const key = publicKey.export({ type: 'spki', format: 'der' }).subarray(-32);

function start(signature, pub = key) {
  scratch().set(pub);
  scratch().set(signature, 32);
  return api.init();
}
function stream(message, signature, size) {
  assert.equal(start(signature), 1);
  for (let at = 0; at < message.length; at += size) {
    const chunk = message.subarray(at, at + size);
    scratch().set(chunk);
    assert.equal(api.update(chunk.length), 1);
  }
  return api.finish();
}
for (const length of [0, 1, 31, 65535, 65536, 65537, 134249920]) {
  const message = Buffer.alloc(length, 0x5a);
  const signature = sign(null, message, privateKey);
  assert.equal(verify(null, message, publicKey, signature), true);
  assert.equal(stream(message, signature, 65536), 1);
  assert.equal(api.finish(), 0);
  const wrong = Buffer.from(signature);
  wrong[63] ^= 1;
  assert.equal(stream(message, wrong, 65536), 0);
  if (length > 0) {
    message[0] ^= 1;
    assert.equal(stream(message, signature, 16381), 0);
  }
}
assert.equal(api.update(1), 0);
assert.equal(start(Buffer.alloc(64)), 0);
assert.equal(start(Buffer.alloc(64, 0xff)), 0);
const valid = sign(null, Buffer.from('test'), privateKey);
assert.equal(start(valid, Buffer.alloc(32)), 0);
assert.equal(start(valid), 1);
assert.equal(api.update(65537), 0);
assert.equal(api.finish(), 0);
assert.equal(start(valid), 1);
assert.equal(start(Buffer.alloc(64)), 0);
assert.equal(api.finish(), 0);
console.log('WASM Ed25519 interoperability and rejection checks passed');
