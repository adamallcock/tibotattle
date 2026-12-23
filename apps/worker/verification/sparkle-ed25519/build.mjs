import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const mode = process.argv[2];
assert.ok(process.argv.length === 3 && ['--check', '--write'].includes(mode));
const cwd = fileURLToPath(new URL('.', import.meta.url));
function run(command, args, env = process.env) {
  const result = spawnSync(command, args, { cwd, env, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}
assert.match(run('rustc', ['--version']), /^rustc 1\.90\.0 \(1159e78c4 2025-09-14\)$/);
const target = await mkdtemp(join(tmpdir(), 'tibotattle-sparkle-wasm-'));
try {
  run('cargo', ['build', '--locked', '--release', '--target', 'wasm32-unknown-unknown'], {
    ...process.env, CARGO_TARGET_DIR: target, RUSTFLAGS: '', CARGO_ENCODED_RUSTFLAGS: '',
  });
  const generated = await readFile(join(target, 'wasm32-unknown-unknown/release/sparkle_ed25519_stream.wasm'));
  const output = new URL('../../src/sparkle-ed25519.wasm', import.meta.url);
  if (mode === '--write') await writeFile(output, generated);
  else assert.deepEqual(generated, await readFile(output), 'WASM differs from the pinned build');
} finally {
  await rm(target, { recursive: true, force: true });
}
console.log('Pinned WASM build verified');
