# Sparkle streaming signature verification

This module verifies ordinary detached Ed25519 signatures over a stream of
public installer bytes. It uses the pinned ed25519-dalek 3.0.0
`verify_stream` API and curve25519-dalek 5.1.0. The wrapper rejects weak
public keys and small-order signature points as in dalek's `verify_strict`.
The dalek verifier checks the signature scalar and compares the computed
encoded point. This is ordinary Ed25519, with no prehash variant.

The WASM has no imports. Each instance has a 65,536-byte scratch area and
one verifier. The host writes a 32-byte public key followed by a 64-byte
signature into scratch, calls `init()`, then writes chunks to scratch and
calls `update(length)`. Call `finish()` once to obtain the result. All
operations return 1 for success and 0 for failure. `input_ptr()` returns
the scratch offset in exported memory. Calls must be serialized within an
instance. A failed init or oversized update clears the verifier; finish
consumes it. The linker also exports the standard data and heap offsets.

## Rebuild

Install Rust 1.90.0 (1159e78c4) with the
`wasm32-unknown-unknown` target and use the checked-in Cargo.lock.
From this directory run

```sh
node build.mjs --check
node verify.mjs
```

Use `node build.mjs --write` to replace the generated WASM after reviewing
source changes. The build uses an isolated temporary target directory and
checks the compiler version. The test compares ordinary Node Ed25519
signatures with the module, including a synthetic 134,249,920-byte message,
corrupted messages and signatures, weak keys, invalid lengths and state
reset. The source and lockfile are the authority for the generated file.

The Worker check runs the interop tests through `npm run sparkle:verify`.
The hosted backend CI checks shard on the main branch also rebuilds the
module and compares its exact bytes before running the Worker partition.
