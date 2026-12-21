import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import test from "node:test";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  COMPILED_LOCAL_CATALOG_CONTEXT,
  createLocalCatalogContext,
} from "../src/local-catalog-context.js";
import { readConfirmedUsageCatalog, readLocalUsageCatalog } from "../src/local-usage-catalog-reader.js";
import { createLocalUsageExplainer } from "../src/local-usage-explainer.js";
import { NODE_CATALOG_CRYPTO } from "../src/platform/index.js";
import {
  CATALOG_ENVELOPE_FORMAT, CATALOG_MAX_ENVELOPE_BYTES, canonicalCatalogPayloadText,
  catalogSignedMessage, encodeBase64Url, verifyCatalogEnvelope,
} from "@app-usagemonitor/telemetry-contract/catalog-manifest";
import { catalogE2eSequence, CATALOG_E2E_MODEL } from "../apps/worker/scripts/catalog-e2e-fixtures.mjs";
import { USAGE_EXPLAINER_SCHEMA_VERSION } from "../src/reporting/index.js";

const { trustedKeys, envelopes } = await catalogE2eSequence();
const envelope = JSON.parse(envelopes.find(({ version }) => version === 5).envelopeText);
const verified = await verifyCatalogEnvelope(JSON.stringify(envelope), {
  trustedKeys, ...NODE_CATALOG_CRYPTO,
});
const context = await createLocalCatalogContext({ verified, source: "fetched" });
const file = { schemaVersion: "local-catalog-manifests-v1", confirmed: envelope, candidate: null, pending: null };
async function read(overrides = {}) {
  return readConfirmedUsageCatalog({
    manifestsFile: "synthetic", collectorStateFile: "synthetic",
    storage: { readSettingsText: async () => JSON.stringify(file) },
    readIdentity: async () => context.cacheIdentity,
    trustedKeys, crypto: NODE_CATALOG_CRYPTO,
    now: () => Date.parse("2099-01-01T00:00:00Z"), ...overrides,
  });
}

test("CLI uses only the verified confirmed catalog matching the committed cache", async () => {
  const result = await read();
  assert.equal(result.identityKey, context.identityKey);
  assert.equal(result.recognition.recognizedCodexModelId(CATALOG_E2E_MODEL), CATALOG_E2E_MODEL);
  assert.equal(await read({ readIdentity: async () => null }), COMPILED_LOCAL_CATALOG_CONTEXT);
  assert.equal(await read({ readIdentity: async () => ({ ...context.cacheIdentity,
    priceCatalogManifest: { version: 5, digest: "0".repeat(64) } }) }), COMPILED_LOCAL_CATALOG_CONTEXT);
  assert.equal(await read({ now: () => 0 }), COMPILED_LOCAL_CATALOG_CONTEXT);
});

test("untrusted, malformed, unconfirmed and unreadable state falls back without writes", async () => {
  const storageFor = (value) => ({ readSettingsText: async () => JSON.stringify(value) });
  const altered = structuredClone(file);
  altered.confirmed.signature = "A".repeat(altered.confirmed.signature.length);
  for (const options of [
    { storage: storageFor(altered) },
    { storage: storageFor({ ...file, confirmed: null, candidate: envelope }) },
    { storage: storageFor({ ...file, schemaVersion: "future" }) },
    { storage: { readSettingsText: async () => "{" } },
    { storage: { readSettingsText: async () => { throw new Error("unavailable"); } } },
    { trustedKeys: [] },
  ]) assert.equal(await read(options), COMPILED_LOCAL_CATALOG_CONTEXT);
  assert.equal(await readLocalUsageCatalog({ indexFile: "/synthetic/other.sqlite" }), COMPILED_LOCAL_CATALOG_CONTEXT);
});

test("v2 held state uses only confirmed and bounds the entire file", async () => {
  const held = { ...file, schemaVersion: "local-catalog-manifests-v2", checkpoint: {
    base: { version: 5, digest: verified.digest }, target: { version: 7, digest: "a".repeat(64) },
    previous: JSON.parse(envelopes.find(({ version }) => version === 6).envelopeText),
  } };
  const storageFor = (value) => ({ readSettingsText: async () => JSON.stringify(value) });
  assert.equal((await read({ storage: storageFor(held) })).identityKey, context.identityKey);
  assert.equal(await read({ storage: storageFor({ ...held, confirmed: null, candidate: envelope }) }), COMPILED_LOCAL_CATALOG_CONTEXT);
  assert.equal(await read({ storage: storageFor({ ...held, candidate: [] }) }), COMPILED_LOCAL_CATALOG_CONTEXT);
  assert.equal(await read({ storage: storageFor({ ...held, unexpected: true }) }), COMPILED_LOCAL_CATALOG_CONTEXT);
  const { checkpoint: _checkpoint, ...missingCheckpoint } = held;
  assert.equal(await read({ storage: storageFor(missingCheckpoint) }), COMPILED_LOCAL_CATALOG_CONTEXT);
  const oversized = JSON.stringify(held) + " ".repeat(4 * CATALOG_MAX_ENVELOPE_BYTES + 8192);
  assert.equal(await read({ storage: { readSettingsText: async () => oversized } }), COMPILED_LOCAL_CATALOG_CONTEXT);
});

test("a signed confirmed manifest immediately after the anchor must link to it", async () => {
  const first = JSON.parse(envelopes.find(({ version }) => version === 4).envelopeText);
  const original = await verifyCatalogEnvelope(JSON.stringify(first), { trustedKeys, ...NODE_CATALOG_CRYPTO });
  const manifest = { ...original.manifest, previousDigest: "0".repeat(64) };
  const bytes = Buffer.from(canonicalCatalogPayloadText(manifest));
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const keyId = "catalog-test-wrong-anchor";
  const keys = [{ keyId, publicKey: publicKey.export({ format: "der", type: "spki" }).subarray(12).toString("base64") }];
  const confirmed = { format: CATALOG_ENVELOPE_FORMAT, keyId, payload: encodeBase64Url(bytes),
    signature: encodeBase64Url(sign(null, catalogSignedMessage(bytes), privateKey)) };
  assert.equal((await verifyCatalogEnvelope(JSON.stringify(confirmed), { trustedKeys: keys, ...NODE_CATALOG_CRYPTO })).version, 4);
  assert.equal(await read({ trustedKeys: keys,
    storage: { readSettingsText: async () => JSON.stringify({ ...file, confirmed }) } }), COMPILED_LOCAL_CATALOG_CONTEXT);
});

test("both comparison windows pin the same catalog for a single explainer", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "catalog-explainer-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const secretFile = join(directory, "synthetic-salt");
  await writeFile(secretFile, Buffer.alloc(32, 7), { mode: 0o600 });
  let calls = 0;
  const seen = [];
  const explainer = createLocalUsageExplainer({
    indexFile: join(directory, "index.sqlite"),
    secretFile,
    clock: () => 2_000_000_000_000,
    readCatalog: async () => { calls++; return context; },
    readWorkUsage: async (options) => {
      seen.push(options.catalog);
      return { status: "available", generation: { fingerprint: "synthetic" }, metadata: { status: "available" } };
    },
    readHealth: async () => ({ status: "available", generation: {
      status: "complete", fingerprint: "synthetic", completedAtMs: 2_000_000_000_000,
      usageProvenanceComplete: true, discoveryComplete: true, diagnosticsComplete: true,
    } }),
  });
  await explainer.query({ schemaVersion: USAGE_EXPLAINER_SCHEMA_VERSION, plan: "period_drivers", period: "7d", limit: 10 });
  assert.equal(calls, 1);
  assert.deepEqual(seen, [context.transport, context.transport]);
});
