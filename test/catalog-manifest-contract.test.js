// The client port of the signed catalog-manifest contract (K-MANIFEST CONTRACT
// M1-M5). The port's own boundary, adapters, pins, ratchets and contract rules
// are proven with synthetic, content-free manifests signed by a derived test
// key that is never pinned. Cross-line parity is proven with the server line's
// golden vectors (test/fixtures/catalog-golden-vectors-v1.json, a byte copy of
// the server generator's committed fixture, pinned by sha256 on both lines),
// and the cross-line drift ratchet keeps main's compiled catalog equal to the
// newest manifest in that fixture unless CLIENT_AHEAD_OF_NEWEST_MANIFEST says
// otherwise.
import assert from "node:assert/strict";
import {
  createHash,
  createPrivateKey,
  createPublicKey,
  sign as signBytes,
} from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  APP_OFFICIAL_PRICE_CARDS,
  APP_PRICE_REGISTRY_MANIFEST,
  FAST_MODE_ASSUMED_MULTIPLIER,
} from "../packages/accounting/index.js";
import * as contract from "../packages/telemetry-contract/index.js";
import * as catalogPort from "@app-usagemonitor/telemetry-contract/catalog-manifest";
import * as catalogKeys from "@app-usagemonitor/telemetry-contract/catalog-manifest-keys";
import * as platform from "../src/platform/index.js";
import {
  NODE_CATALOG_CRYPTO,
  nodeCatalogSha256Hex,
  nodeCatalogVerifyEd25519,
} from "../src/platform/catalog-manifest-crypto.js";

const {
  CATALOG_BASELINE_DIGEST,
  CATALOG_COMPILED_PROVIDERS,
  CATALOG_COMPILED_SPEEDS,
  CATALOG_ED25519_ORDER_LE_HEX,
  CATALOG_ENVELOPE_FORMAT,
  CATALOG_ERROR_CODES,
  CATALOG_KEY_CHANNELS,
  CATALOG_MANIFEST_SCHEMA_VERSION,
  CATALOG_MANIFEST_SCHEMA_VERSION_V2,
  CATALOG_MANIFEST_SCHEMA_VERSIONS,
  CATALOG_MAX_ENVELOPE_BYTES,
  CATALOG_MAX_PAYLOAD_BYTES,
  CATALOG_MAX_VERSION,
  CATALOG_PINNED_KEYS,
  CATALOG_PUBLIC_FAMILY_PATTERN,
  CATALOG_PUBLIC_ID_PATTERN,
  CATALOG_PUBLIC_LABEL_PATTERN,
  CATALOG_PUBLIC_ROSTER_MAX_PINS,
  CATALOG_SIGNATURE_DOMAIN,
  CATALOG_TOKEN_PATTERN,
  CatalogManifestError,
  REVIEWED_MODEL_CATALOG,
  REVIEWED_MODEL_CATALOG_VERSION,
  TELEMETRY_PLAN_DISPLAY_NAMES,
  TELEMETRY_PLAN_TYPES,
  activeCatalogPriceCards,
  assertCatalogCompiledAssertions,
  assertCatalogCoversCompiled,
  assertCatalogManifestSuccessor,
  canonicalCatalogPayloadText,
  catalogModelForObservedToken,
  catalogPublicRoster,
  catalogRegistryManifest,
  catalogRegistrySha256,
  catalogTrustedKeys,
  decodeBase64,
  encodeBase64Url,
  guardCatalogToken,
  isCanonicalEd25519Signature,
  isCatalogToken,
  isTelemetryV11ShareableToken,
  parseCanonicalCatalogPayload,
  parseCatalogEnvelope,
  projectCatalogManifestV2,
  validateCatalogManifest,
  validateCatalogManifestPayload,
  verifyCatalogEnvelope,
} = { ...contract, ...catalogPort, ...catalogKeys };

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const PACKAGE_SOURCES = Object.freeze([
  "packages/telemetry-contract/src/catalog-manifest.js",
  "packages/telemetry-contract/src/catalog-manifest-keys.js",
]);
const digest = NODE_CATALOG_CRYPTO.digest;

// ---------------------------------------------------------------------------
// Test keys: derived, never written to a file, never pinned.
// ---------------------------------------------------------------------------

const PKCS8_ED25519_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");
const GOLDEN_KEY_ID = "catalog-test-golden-a";
const GOLDEN_PUBLIC_KEY = "nMJgy7l1+jf7q1nad6njtxbxwoGmtzm6mYV2PxQ72TA=";
const GOLDEN_PUBLIC_KEY_SHA256 = "332988799a1f7183db4497ba09b0e6cd488f05ef409839eae580ce8c27aa3238";
/** sha256(JSON.stringify(CATALOG_PINNED_KEYS)) computed on the server line's catalog-manifest-keys.ts. */
const SERVER_PINS_SHA256 = "c9554caf76ab6daf38b771e6ecb5f203cea4e4af0ed3b47a5ade80ebf21dcaf0";

function derivedKey(label) {
  const seed = createHash("sha256").update(label, "utf8").digest();
  const privateKey = createPrivateKey({
    key: Buffer.concat([PKCS8_ED25519_PREFIX, seed]),
    format: "der",
    type: "pkcs8",
  });
  const raw = createPublicKey(privateKey).export({ format: "der", type: "spki" }).subarray(12);
  return Object.freeze({ privateKey, publicKey: raw.toString("base64") });
}

const GOLDEN = derivedKey("tibotattle-catalog-golden-test-key-v1");
const GOLDEN_B = derivedKey("tibotattle-catalog-golden-test-key-b-v1");
const GOLDEN_TRUST = Object.freeze([{ keyId: GOLDEN_KEY_ID, publicKey: GOLDEN.publicKey }]);

// ---------------------------------------------------------------------------
// Golden vectors: the server line's fixture, copied byte for byte
// ---------------------------------------------------------------------------

/**
 * sha256 of test/fixtures/catalog-golden-vectors-v1.json. Only the server
 * line's generator (apps/worker/scripts/catalog-golden-vectors.mjs) writes the
 * vectors; this line copies the committed file with `git show
 * <commit>:apps/worker/test/fixtures/catalog-golden-vectors-v1.json` and pins
 * the same value as the server's apps/worker/test/catalog-manifest.spec.ts and
 * apps/worker/scripts/catalog-manifest.check.mjs. Changing the vectors is a
 * change on both lines; never edit the copy by hand.
 */
const CATALOG_GOLDEN_VECTORS_SHA256 = "95881d02b0f5a3166607170df3ac6ec34ed8a6e31c1e39439c2b31286d2dfd28";
const GOLDEN_VECTORS_BYTES = readFileSync(join(ROOT, "test/fixtures/catalog-golden-vectors-v1.json"));
const GOLDEN_VECTORS_TEXT = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(GOLDEN_VECTORS_BYTES);
const golden = JSON.parse(GOLDEN_VECTORS_TEXT);
const GOLDEN_FIXTURE_KEYS = Object.freeze(["schemaVersion", "generator", "contract", "testKey", "pinsSha256",
  "manifests", "accept", "refuse", "generatedRefusals", "successors", "coverage", "tokenGuard", "recognition",
  "compiledInputs", "realManifests"]);

/** The fixture's trust names (server spec `goldenTrust`). */
function goldenTrust(name) {
  if (name === "golden") return [{ keyId: golden.testKey.keyId, publicKey: golden.testKey.publicKey }];
  if (name === "production" || name === "staging") return catalogTrustedKeys(name);
  if (name === "none") return [];
  throw new Error(`unknown golden trust ${name}`);
}

/** `"<code> <detail>"` of a CatalogManifestError, or "NO_ERROR"; any other error propagates. */
async function faultOf(work) {
  try {
    await work();
  } catch (error) {
    if (error instanceof CatalogManifestError) return `${error.code} ${error.detail}`;
    throw error;
  }
  return "NO_ERROR";
}

function expectedFault(vector) {
  return vector.code === null ? "NO_ERROR" : `${vector.code} ${vector.detail}`;
}

/**
 * The generated refusal recipes, built exactly as the generator's module
 * header states (too large to commit): `envelope-bytes:N` is "a" repeated N
 * times; `payload-bytes:N` is a canonical envelope whose payload is N bytes of
 * 0x61 and whose signature is 64 zero bytes, under the golden key id.
 */
function goldenRecipeEnvelope(recipe) {
  const match = /^(envelope-bytes|payload-bytes):([1-9][0-9]{0,8})$/u.exec(recipe);
  if (match === null) throw new Error(`unknown golden recipe ${recipe}`);
  const size = Number(match[2]);
  if (match[1] === "envelope-bytes") return "a".repeat(size);
  return JSON.stringify({
    format: CATALOG_ENVELOPE_FORMAT,
    keyId: golden.testKey.keyId,
    payload: encodeBase64Url(new Uint8Array(size).fill(0x61)),
    signature: encodeBase64Url(new Uint8Array(64)),
  });
}

/**
 * Coverage inputs from a fixture manifest (generator module header): active
 * cards, models without `hidden`, plan ids and speeds; `add-plan:<id>` then
 * appends one compiled plan type.
 */
function goldenCoverageInputs(manifest, modify) {
  const planTypes = manifest.plans.map((plan) => plan.id);
  if (modify !== null) {
    const [kind, id, ...rest] = modify.split(":");
    if (kind !== "add-plan" || id === undefined || id === "" || rest.length !== 0) {
      throw new Error(`unknown golden coverage modification ${modify}`);
    }
    planTypes.push(id);
  }
  return {
    priceCards: activeCatalogPriceCards(manifest),
    modelCatalog: manifest.models.map(({ hidden: _hidden, ...rest }) => rest),
    planTypes,
    speeds: manifest.speeds,
  };
}

let goldenManifestsPromise;
/** g1-g3 verified under golden trust with the Node adapter, by fixture name. */
function goldenManifests() {
  goldenManifestsPromise ??= (async () => {
    const parsed = {};
    for (const [name, entry] of Object.entries(golden.manifests)) {
      parsed[name] = (await verifyCatalogEnvelope(entry.envelopeText, {
        trustedKeys: goldenTrust("golden"),
        ...NODE_CATALOG_CRYPTO,
      })).manifest;
    }
    return Object.freeze(parsed);
  })();
  return goldenManifestsPromise;
}

function signedMessage(payloadBytes) {
  return Buffer.concat([Buffer.from(CATALOG_SIGNATURE_DOMAIN, "utf8"), payloadBytes]);
}

function envelopeFor(payloadBytes, { keyId = GOLDEN_KEY_ID, key = GOLDEN, signature } = {}) {
  const bytes = Buffer.from(payloadBytes);
  const signed = signature ?? signBytes(null, signedMessage(bytes), key.privateKey);
  return JSON.stringify({
    format: "catalog-envelope-v1",
    keyId,
    payload: encodeBase64Url(new Uint8Array(bytes)),
    signature: encodeBase64Url(new Uint8Array(signed)),
  });
}

function envelopeForManifest(manifest, options) {
  return envelopeFor(Buffer.from(canonicalCatalogPayloadText(manifest), "utf8"), options);
}

async function refusal(promiseOrFunction) {
  try {
    await (typeof promiseOrFunction === "function" ? promiseOrFunction() : promiseOrFunction);
  } catch (error) {
    assert.ok(error instanceof CatalogManifestError, `expected a CatalogManifestError, got ${error}`);
    return { code: error.code, detail: error.detail };
  }
  assert.fail("expected a refusal");
}

// ---------------------------------------------------------------------------
// Synthetic manifests (example.com evidence, golden-* vocabulary only)
// ---------------------------------------------------------------------------

const PRICE_BASIS = "official_api_price_not_subscription_allowance";

function source(letter, { version = `golden-${letter}-2026-01-01`, sha = letter.repeat(64) } = {}) {
  const url = `https://example.com/golden/${letter}`;
  return Object.freeze({
    provider: "openai",
    url,
    observedAt: "2026-01-01T00:00:00Z",
    evidenceVersion: version,
    evidenceUrls: Object.freeze([url]),
    evidenceSha256: sha,
  });
}

// Evidence hashes are hex, so source G uses the letter "c" for its synthetic URL and hash.
const SOURCE_A = source("a");
const SOURCE_G = source("c");
const SOURCE_D = source("d");

function card(id, model, tier, from, citing, { aliases } = {}) {
  const value = {
    schema_version: "0.1",
    id,
    provider: "openai",
    model,
    service_tier: tier,
    region: "global",
    effective: { from },
    components: [{
      usage_component: "input_uncached",
      unit: "token",
      price: { amount: "1.25", currency: "USD", per: "1000000" },
    }],
    source: {
      name: "golden-pricing",
      url: citing.url,
      retrieved_at: citing.observedAt,
      version: citing.evidenceVersion,
    },
    metadata: {
      pricing_basis: PRICE_BASIS,
      api_service_tier: tier,
      subscription_speed_tier: null,
      provenance: {
        observed_at: citing.observedAt,
        evidence_version: citing.evidenceVersion,
        evidence_sha256: citing.evidenceSha256,
        evidence_hash_scope: "page",
        evidence_urls: [...citing.evidenceUrls],
        vendor_effective_from: null,
        vendor_effective_to: null,
        historical_validity: "official_vendor_window",
      },
    },
  };
  if (aliases !== undefined) {
    value.aliases = [...aliases];
    value.metadata.alias_assumptions = Object.fromEntries(aliases.map((alias) => [alias, "Synthetic alias."]));
  }
  return value;
}

function model(id, label, { track = "primary", status = "published", priceModelId = id, hidden = false } = {}) {
  return {
    id,
    label,
    provider: "openai_codex",
    allowanceTrack: track,
    pricingStatus: status,
    priceModelId: status === "unpriced" ? null : priceModelId,
    hidden,
  };
}

const PROVIDERS = Object.freeze([{ id: "openai_codex", priceProvider: "openai", surface: "openai.responses" }]);

async function finish(manifest) {
  manifest.compat.registrySha256 = await catalogRegistrySha256(manifest, digest);
  return manifest;
}

async function syntheticV1() {
  return finish({
    schemaVersion: CATALOG_MANIFEST_SCHEMA_VERSION,
    version: 1,
    previousVersion: null,
    previousDigest: null,
    publishedAt: "2026-01-01T00:00:00Z",
    activateAt: "2026-01-01T00:00:00Z",
    projectedFromCommit: null,
    compat: {
      registryVersion: "golden-registry-1",
      registryObservedAt: "2026-01-01T00:00:00Z",
      registrySha256: "0".repeat(64),
      catalogVersion: "golden-catalog-1",
    },
    normalization: {
      priceBasis: PRICE_BASIS,
      currency: "USD",
      per: "1000000",
      priceEpochBasis: "event_time_when_registry_has_effective_evidence",
      tokenGuard: "catalog-token-guard-v1",
    },
    assertions: { fastModeAssumedMultiplier: "2" },
    providers: PROVIDERS.map((entry) => ({ ...entry })),
    models: [
      model("golden-alpha", "Golden Alpha"),
      model("golden-beta", "Golden Beta"),
      model("golden-beta-wm", "Golden Beta WM", { status: "assumed_alias", priceModelId: "golden-beta" }),
      model("golden-spark", "Golden Spark", { track: "spark", status: "unpriced" }),
      model("golden-omega", "Golden Omega", { status: "unpriced" }),
    ],
    priceCards: [
      card("golden-alpha:standard", "golden-alpha", "standard", "2026-01-01", SOURCE_A),
      card("golden-beta:standard", "golden-beta", "standard", "2026-01-01", SOURCE_A, { aliases: ["golden-beta-wm"] }),
    ],
    retractions: [],
    speeds: [
      { billingSurface: "chatgpt_subscription", token: "standard", rule: "standard_counterfactual" },
      { billingSurface: "chatgpt_subscription", token: "fast", rule: "priority_ratio" },
    ],
    tiers: [{ priceProvider: "openai", token: "standard" }],
    plans: [{ id: "pro", label: "Pro" }, { id: "unknown", label: null }],
  });
}

async function syntheticV2(previous) {
  const base = structuredClone(previous);
  return finish({
    ...base,
    schemaVersion: CATALOG_MANIFEST_SCHEMA_VERSION_V2,
    version: 2,
    previousVersion: 1,
    previousDigest: digest(canonicalCatalogPayloadText(previous)),
    compat: {
      ...base.compat,
      registryVersion: "golden-registry-2",
      registrySources: [structuredClone(SOURCE_A), structuredClone(SOURCE_G)],
    },
    normalization: { ...base.normalization, historicalDefault: "event_time_when_official_effective_window_matches" },
    models: [...base.models, model("golden-gamma", "Golden Γ × Gamma")],
    priceCards: [
      ...base.priceCards,
      card("golden-gamma:standard", "golden-gamma", "standard", "2026-01-01", SOURCE_G),
      card("golden-gamma:ultrafast", "golden-gamma", "ultrafast", "2026-01-01", SOURCE_G),
    ],
    speeds: [...base.speeds, { billingSurface: "chatgpt_subscription", token: "ultrafast", rule: "exact_tier_card" }],
    tiers: [...base.tiers, { priceProvider: "openai", token: "ultrafast" }],
    display: {
      publicPins: [{ modelId: "golden-alpha", family: "alpha" }, { modelId: "golden-gamma", family: "gamma" }],
      publicHidden: ["golden-beta", "golden-beta-wm", "golden-omega"],
    },
  });
}

async function syntheticV3(previous) {
  const base = structuredClone(previous);
  return finish({
    ...base,
    version: 3,
    previousVersion: 2,
    previousDigest: digest(canonicalCatalogPayloadText(previous)),
    compat: { ...base.compat, registrySources: [...base.compat.registrySources, structuredClone(SOURCE_D)] },
    models: base.models.map((entry) => (entry.id === "golden-omega"
      ? model("golden-omega", "Golden Omega")
      : entry)),
    priceCards: [...base.priceCards, card("golden-omega:standard", "golden-omega", "standard", "2026-01-01", SOURCE_D)],
    display: {
      publicPins: [...base.display.publicPins, { modelId: "golden-omega", family: "omega" }],
      publicHidden: ["golden-beta", "golden-beta-wm"],
    },
  });
}

function compiledFrom(manifest) {
  return {
    priceCards: activeCatalogPriceCards(manifest),
    modelCatalog: manifest.models.map(({ hidden: _hidden, ...rest }) => rest),
    planTypes: manifest.plans.map((plan) => plan.id),
    speeds: manifest.speeds,
  };
}

// ---------------------------------------------------------------------------
// Boundary
// ---------------------------------------------------------------------------

test("the package source has no imports, no crypto and no require", () => {
  for (const relativePath of PACKAGE_SOURCES) {
    const text = readFileSync(join(ROOT, relativePath), "utf8");
    assert.doesNotMatch(text, /^\s*import[\s{*"']/mu, `${relativePath} has a static import`);
    assert.doesNotMatch(text, /\bimport\s*\(/u, `${relativePath} has a dynamic import`);
    assert.doesNotMatch(text, /^\s*export\s[^;]*?\bfrom\s*["']/mu, `${relativePath} re-exports a module`);
    assert.doesNotMatch(text, /\brequire\s*\(/u, `${relativePath} calls require`);
    assert.doesNotMatch(text, /\bcrypto\b/u, `${relativePath} names crypto`);
    assert.doesNotMatch(text, /\bprocess\b|\bBuffer\b|\bglobalThis\b/u, `${relativePath} reaches a runtime global`);
  }
});

test("signed data and keys stay on their own subpaths, outside the index and both browser mirrors", async () => {
  const manifest = JSON.parse(readFileSync(join(ROOT, "packages/telemetry-contract/package.json"), "utf8"));
  assert.deepEqual(Object.keys(manifest.exports), [".", "./catalog-manifest", "./catalog-manifest-keys"]);
  for (const [relativePath, subpath, exported] of [[PACKAGE_SOURCES[0], "./catalog-manifest", catalogPort],
    [PACKAGE_SOURCES[1], "./catalog-manifest-keys", catalogKeys]]) {
    assert.equal(manifest.exports[subpath].import, `./${relative("packages/telemetry-contract", relativePath)}`);
    const module = await import(new URL(`../${relativePath}`, import.meta.url));
    assert.deepEqual(Object.keys(exported), Object.keys(module), `${subpath} is the whole module`);
    for (const name of Object.keys(module)) {
      assert.equal(exported[name], module[name], `${name} is the module's own binding`);
      // On the server line the package index is an analytics kernel compute-closure input (closure modules
      // import it). Re-exporting the port there would make every port fix, key rotation or revocation a new
      // kernel (AUD-SB); the server's T-CLOSURE, B11 and registry checks prove the port stays outside.
      assert.equal(Object.hasOwn(contract, name), false, `${name} is re-exported by the package index`);
    }
  }
  assert.doesNotMatch(readFileSync(join(ROOT, "packages/telemetry-contract/index.js"), "utf8"),
    /\bfrom\s*["']\.\/src\/catalog-manifest/u, "the package index imports no catalog module");
  const packageExports = [...Object.keys(contract), ...Object.keys(catalogPort), ...Object.keys(catalogKeys)];
  assert.equal(new Set(packageExports).size, packageExports.length, "the three entry points share no name");
  const mirror = await import("../apps/web/public/telemetry-shared.generated.js");
  assert.deepEqual(Object.keys(mirror), Object.keys(contract));
  assert.doesNotMatch(readFileSync(join(ROOT, "apps/web/public/telemetry-shared.generated.js"), "utf8"),
    /catalog-manifest|CATALOG_PINNED_KEYS|verifyCatalogEnvelope/u);
  const publicMirror = readFileSync(join(ROOT, "apps/web/public/model-catalog.generated.js"), "utf8");
  assert.doesNotMatch(publicMirror, /catalog-manifest|CATALOG_PINNED_KEYS|verifyCatalogEnvelope/u);
});

test("the error codes are the append-only nineteen, in contract order", () => {
  assert.equal(CATALOG_ERROR_CODES.length, 19);
  assert.deepEqual(CATALOG_ERROR_CODES.slice(16), [
    "CATALOG_SCHEMA_VERSION_UNSUPPORTED",
    "CATALOG_DISPLAY_INVALID",
    "CATALOG_COMPILED_NOT_COVERED",
  ]);
  assert.equal(new Set(CATALOG_ERROR_CODES).size, 19);
  assert.ok(Object.isFrozen(CATALOG_ERROR_CODES));
});

// ---------------------------------------------------------------------------
// Node adapter
// ---------------------------------------------------------------------------

test("the Node adapter hashes UTF-8 text and verifies Ed25519 without throwing", () => {
  assert.equal(platform.NODE_CATALOG_CRYPTO, NODE_CATALOG_CRYPTO);
  assert.ok(Object.isFrozen(NODE_CATALOG_CRYPTO));
  assert.equal(nodeCatalogSha256Hex(""), "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
  assert.equal(nodeCatalogSha256Hex("é"), createHash("sha256").update(Buffer.from([0xc3, 0xa9])).digest("hex"));
  assert.throws(() => nodeCatalogSha256Hex(new Uint8Array(1)), TypeError);

  const message = new Uint8Array(Buffer.from("synthetic catalog message"));
  const signature = new Uint8Array(signBytes(null, message, GOLDEN.privateKey));
  const publicKey = decodeBase64(GOLDEN.publicKey);
  assert.equal(nodeCatalogVerifyEd25519({ publicKey, message, signature }), true);
  const flipped = Uint8Array.from(signature);
  flipped[0] ^= 1;
  assert.equal(nodeCatalogVerifyEd25519({ publicKey, message, signature: flipped }), false);
  assert.equal(nodeCatalogVerifyEd25519({ publicKey: decodeBase64(GOLDEN_B.publicKey), message, signature }), false);
  assert.equal(nodeCatalogVerifyEd25519({ publicKey: publicKey.subarray(1), message, signature }), false);
  assert.equal(nodeCatalogVerifyEd25519({ publicKey, message, signature: signature.subarray(1) }), false);
  assert.equal(nodeCatalogVerifyEd25519({ publicKey, message: "text", signature }), false);
  assert.equal(nodeCatalogVerifyEd25519({ publicKey: Array.from(publicKey), message, signature }), false);
  assert.equal(nodeCatalogVerifyEd25519(), false);
});

test("the derived golden key is the contract's test key and is never trusted by a pinned channel", async () => {
  assert.equal(GOLDEN.publicKey, GOLDEN_PUBLIC_KEY);
  assert.equal(createHash("sha256").update(Buffer.from(GOLDEN.publicKey, "base64")).digest("hex"),
    GOLDEN_PUBLIC_KEY_SHA256);
  const envelope = envelopeForManifest(await syntheticV1());
  for (const channel of CATALOG_KEY_CHANNELS) {
    assert.deepEqual(await refusal(verifyCatalogEnvelope(envelope, {
      trustedKeys: catalogTrustedKeys(channel),
      ...NODE_CATALOG_CRYPTO,
    })), { code: "CATALOG_KEY_UNTRUSTED", detail: "keyId" });
  }
  // The golden key signing under a pinned production id is an impostor.
  const impostor = envelopeForManifest(await syntheticV1(), { keyId: "catalog-prod-2026a" });
  assert.deepEqual(await refusal(verifyCatalogEnvelope(impostor, {
    trustedKeys: catalogTrustedKeys("production"),
    ...NODE_CATALOG_CRYPTO,
  })), { code: "CATALOG_SIGNATURE_INVALID", detail: null });
});

// ---------------------------------------------------------------------------
// Pins and trust
// ---------------------------------------------------------------------------

test("the pins equal the server's and never include a test key", () => {
  assert.equal(createHash("sha256").update(JSON.stringify(CATALOG_PINNED_KEYS)).digest("hex"), SERVER_PINS_SHA256);
  assert.deepEqual(Object.keys(CATALOG_PINNED_KEYS), ["production", "staging"]);
  const ids = new Set();
  const keys = new Set();
  for (const channel of CATALOG_KEY_CHANNELS) {
    for (const slot of ["current", "next"]) {
      const pin = CATALOG_PINNED_KEYS[channel][slot];
      assert.deepEqual(Object.keys(pin), ["keyId", "publicKey", "sha256"]);
      assert.ok(!pin.keyId.startsWith("catalog-test-"));
      assert.notEqual(pin.publicKey, GOLDEN_PUBLIC_KEY);
      assert.notEqual(pin.publicKey, GOLDEN_B.publicKey);
      const raw = decodeBase64(pin.publicKey);
      assert.equal(raw.byteLength, 32);
      assert.equal(createHash("sha256").update(raw).digest("hex"), pin.sha256);
      assert.ok(!ids.has(pin.keyId) && !keys.has(pin.publicKey), "a key or key id is shared between slots");
      ids.add(pin.keyId);
      keys.add(pin.publicKey);
    }
  }
  assert.deepEqual(catalogTrustedKeys("production").map((entry) => entry.keyId),
    ["catalog-prod-2026a", "catalog-prod-2026b"]);
  assert.deepEqual(catalogTrustedKeys("staging").map((entry) => entry.keyId),
    ["catalog-staging-2026a", "catalog-staging-2026b"]);
  const copy = catalogTrustedKeys("production");
  copy[0].publicKey = GOLDEN_PUBLIC_KEY;
  assert.notEqual(catalogTrustedKeys("production")[0].publicKey, GOLDEN_PUBLIC_KEY);
  for (const channel of ["test", "Production", "", undefined]) {
    assert.throws(() => catalogTrustedKeys(channel), { name: "TypeError", message: "CATALOG_KEY_CHANNEL_INVALID" });
  }
});

function runtimeSourceFiles() {
  const files = [];
  const skipDirectory = new Set(["node_modules", "test", "tests", "__tests__", "fixtures", "dist", "out"]);
  const walk = (directory) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) {
        if (!skipDirectory.has(entry.name)) walk(path);
      } else if (entry.isFile() && /\.(?:c?js|mjs|ts|json|html)$/u.test(entry.name)
          && !/\.(?:test|spec|check)\./u.test(entry.name)) {
        files.push(path);
      }
    }
  };
  for (const entry of readdirSync(join(ROOT, "packages"), { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const packageRoot = join(ROOT, "packages", entry.name);
    const children = new Set(readdirSync(packageRoot));
    if (children.has("index.js")) files.push(join(packageRoot, "index.js"));
    if (children.has("src")) walk(join(packageRoot, "src"));
  }
  for (const directory of ["src", "apps/local", "apps/electron"]) walk(join(ROOT, directory));
  return files;
}

test("no runtime source names the golden test key or a catalog-test key id", () => {
  const files = runtimeSourceFiles();
  assert.ok(files.some((path) => path.endsWith(join("telemetry-contract", "src", "catalog-manifest-keys.js"))));
  assert.ok(files.length > 300, "the runtime scope scan found too few files");
  // Every encoding of both derived test keys (the server ratchet scans the same forms).
  const needles = ["catalog-test-", GOLDEN_PUBLIC_KEY_SHA256];
  for (const key of [GOLDEN, GOLDEN_B]) {
    const raw = Buffer.from(key.publicKey, "base64");
    needles.push(key.publicKey, raw.toString("base64url"), raw.toString("hex"),
      createHash("sha256").update(raw).digest("hex"));
  }
  for (const path of files) {
    const text = readFileSync(path, "utf8");
    for (const needle of needles) {
      assert.ok(!text.includes(needle), `${relative(ROOT, path)} names a test-only catalog key`);
    }
  }
});

// ---------------------------------------------------------------------------
// Envelope verification
// ---------------------------------------------------------------------------

test("verification requires every adapter and accepts a validly signed v2 manifest", async () => {
  const v2 = await syntheticV2(await syntheticV1());
  const envelope = envelopeForManifest(v2);
  for (const options of [undefined, null, {}, { trustedKeys: GOLDEN_TRUST, digest },
    { trustedKeys: GOLDEN_TRUST, verifySignature: nodeCatalogVerifyEd25519 },
    { trustedKeys: GOLDEN_TRUST, digest: "sha256", verifySignature: nodeCatalogVerifyEd25519 }]) {
    await assert.rejects(verifyCatalogEnvelope(envelope, options),
      { name: "TypeError", message: "CATALOG_ADAPTER_REQUIRED" });
  }
  const verified = await verifyCatalogEnvelope(envelope, { trustedKeys: GOLDEN_TRUST, ...NODE_CATALOG_CRYPTO });
  assert.ok(Object.isFrozen(verified));
  assert.equal(verified.version, 2);
  assert.equal(verified.keyId, GOLDEN_KEY_ID);
  assert.equal(verified.payloadText, canonicalCatalogPayloadText(v2));
  assert.equal(verified.digest, digest(verified.payloadText));
  assert.deepEqual(verified.manifest, v2);
  assert.deepEqual(await refusal(verifyCatalogEnvelope(envelope, { trustedKeys: "golden", ...NODE_CATALOG_CRYPTO })),
    { code: "CATALOG_TRUSTED_KEYS_INVALID", detail: null });
});

test("a BOM-prefixed payload is not canonical even when validly signed", async () => {
  const payload = Buffer.from(canonicalCatalogPayloadText(await syntheticV1()), "utf8");
  const envelope = envelopeFor(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), payload]));
  assert.deepEqual(await refusal(verifyCatalogEnvelope(envelope, { trustedKeys: GOLDEN_TRUST, ...NODE_CATALOG_CRYPTO })),
    { code: "CATALOG_PAYLOAD_NOT_CANONICAL", detail: null });
  const invalidUtf8 = envelopeFor(Buffer.concat([payload.subarray(0, 10), Buffer.from([0xff]), payload.subarray(10)]));
  assert.deepEqual(await refusal(verifyCatalogEnvelope(invalidUtf8, { trustedKeys: GOLDEN_TRUST, ...NODE_CATALOG_CRYPTO })),
    { code: "CATALOG_PAYLOAD_NOT_CANONICAL", detail: null });
  const pretty = envelopeFor(Buffer.from(JSON.stringify(await syntheticV1(), null, 2), "utf8"));
  assert.deepEqual(await refusal(verifyCatalogEnvelope(pretty, { trustedKeys: GOLDEN_TRUST, ...NODE_CATALOG_CRYPTO })),
    { code: "CATALOG_PAYLOAD_NOT_CANONICAL", detail: null });
});

function addOrderToScalar(signature) {
  const order = Buffer.from(CATALOG_ED25519_ORDER_LE_HEX, "hex");
  const out = Uint8Array.from(signature);
  let carry = 0;
  for (let index = 0; index < 32; index += 1) {
    const sum = out[32 + index] + order[index] + carry;
    out[32 + index] = sum & 0xff;
    carry = sum >> 8;
  }
  return out;
}

test("a non-canonical S is refused before the signature adapter runs", async () => {
  const payload = Buffer.from(canonicalCatalogPayloadText(await syntheticV1()), "utf8");
  const signature = new Uint8Array(signBytes(null, signedMessage(payload), GOLDEN.privateKey));
  assert.equal(isCanonicalEd25519Signature(signature), true);
  const malleated = addOrderToScalar(signature);
  assert.equal(isCanonicalEd25519Signature(malleated), false);
  let calls = 0;
  const spy = (input) => {
    calls += 1;
    return nodeCatalogVerifyEd25519(input);
  };
  assert.deepEqual(await refusal(verifyCatalogEnvelope(envelopeFor(payload, { signature: malleated }), {
    trustedKeys: GOLDEN_TRUST, digest, verifySignature: spy,
  })), { code: "CATALOG_SIGNATURE_INVALID", detail: null });
  assert.equal(calls, 0);
  const order = Uint8Array.from(Buffer.concat([Buffer.alloc(32), Buffer.from(CATALOG_ED25519_ORDER_LE_HEX, "hex")]));
  assert.equal(isCanonicalEd25519Signature(order), false);
  const belowOrder = Uint8Array.from(order);
  belowOrder[32] -= 1;
  assert.equal(isCanonicalEd25519Signature(belowOrder), true);
  assert.equal(isCanonicalEd25519Signature(new Uint8Array(63)), false);
  assert.equal(isCanonicalEd25519Signature(Array.from(signature)), false);
  // An adapter that throws or returns a truthy non-boolean never verifies.
  for (const verifySignature of [() => { throw new Error("boom"); }, () => 1, async () => "true"]) {
    assert.deepEqual(await refusal(verifyCatalogEnvelope(envelopeFor(payload), {
      trustedKeys: GOLDEN_TRUST, digest, verifySignature,
    })), { code: "CATALOG_SIGNATURE_INVALID", detail: null });
  }
});

// ---------------------------------------------------------------------------
// Schema v2 rules
// ---------------------------------------------------------------------------

async function payloadRefusal(manifest) {
  return refusal(() => validateCatalogManifestPayload(manifest));
}

test("schema v2 refuses unknown schemas, v1 with display, sources, case, aliases and exact-tier speeds", async () => {
  const v1 = await syntheticV1();
  const v2 = await syntheticV2(v1);
  assert.equal(validateCatalogManifestPayload(structuredClone(v2)).version, 2);
  await validateCatalogManifest(structuredClone(v2), digest);

  const cases = [
    [(m) => { m.schemaVersion = "tibotattle-catalog-manifest-v3"; }, "CATALOG_SCHEMA_VERSION_UNSUPPORTED", "schemaVersion"],
    [(m) => { delete m.schemaVersion; }, "CATALOG_SCHEMA_VERSION_UNSUPPORTED", "schemaVersion"],
    [(m) => { m.compat.registrySources.push(structuredClone(SOURCE_D)); }, "CATALOG_PRICE_CARDS_INVALID",
      "compat.registrySources[2]"],
    [(m) => { m.compat.registrySources[1].evidenceSha256 = "e".repeat(64); }, "CATALOG_PRICE_CARDS_INVALID",
      "priceCards[2].metadata.provenance"],
    [(m) => { m.compat.registrySources[0].url = "http://example.com/golden/a"; }, "CATALOG_SCHEMA_INVALID",
      "compat.registrySources[0].url"],
    [(m) => { m.compat.registrySources = []; }, "CATALOG_SCHEMA_INVALID", "compat.registrySources"],
    [(m) => { m.compat.registrySources.push(structuredClone(SOURCE_A)); }, "CATALOG_SCHEMA_INVALID",
      "compat.registrySources[2].evidenceVersion"],
    [(m) => { m.normalization.historicalDefault = "other"; }, "CATALOG_SCHEMA_INVALID",
      "normalization.historicalDefault"],
    [(m) => { m.models[0].id = "Golden-Alpha"; }, "CATALOG_SCHEMA_INVALID", "models[0].id"],
    [(m) => {
      m.priceCards[1].aliases[0] = "Golden-Beta-WM";
      m.priceCards[1].metadata.alias_assumptions = { "Golden-Beta-WM": "Synthetic alias." };
    }, "CATALOG_PRICE_CARDS_INVALID", "priceCards[1].aliases[0]"],
    [(m) => {
      m.priceCards[1].aliases.push("golden-beta-xx");
      m.priceCards[1].metadata.alias_assumptions["golden-beta-xx"] = "Synthetic alias.";
    }, "CATALOG_PRICE_CARDS_INVALID", "priceCards[1].aliases[1]"],
    [(m) => { m.tiers.pop(); m.priceCards.pop(); }, "CATALOG_SCHEMA_INVALID", "speeds[2].rule"],
  ];
  for (const [mutate, code, detail] of cases) {
    const candidate = structuredClone(v2);
    mutate(candidate);
    assert.deepEqual(await payloadRefusal(candidate), { code, detail }, `${code} ${detail}`);
  }
  const v1WithDisplay = structuredClone(v1);
  v1WithDisplay.display = structuredClone(v2.display);
  assert.deepEqual(await payloadRefusal(v1WithDisplay), { code: "CATALOG_SCHEMA_INVALID", detail: "manifest" });
  const v1WithExactTier = structuredClone(v1);
  v1WithExactTier.speeds.push({ billingSurface: "chatgpt_subscription", token: "standard2", rule: "exact_tier_card" });
  assert.deepEqual(await payloadRefusal(v1WithExactTier), { code: "CATALOG_SCHEMA_INVALID", detail: "speeds[2].rule" });
  // v1 keeps its own (case-insensitive) id rule: an uppercase id is still a valid v1 token.
  const v1Upper = structuredClone(v1);
  v1Upper.models.push(model("Golden-Upper", "Golden Upper", { status: "unpriced" }));
  assert.equal(validateCatalogManifestPayload(v1Upper).models.at(-1).id, "Golden-Upper");
  assert.deepEqual(await payloadRefusal([]), { code: "CATALOG_SCHEMA_INVALID", detail: "manifest" });
});

test("display is a total, reviewed partition of the visible primary Codex models", async () => {
  const v2 = await syntheticV2(await syntheticV1());
  const cases = [
    [(m) => { m.display.publicHidden = m.display.publicHidden.filter((id) => id !== "golden-omega"); },
      "display.models[4]"],
    [(m) => { m.models[1].hidden = true; m.display.publicPins.push({ modelId: "golden-beta", family: "beta" });
      m.display.publicHidden = ["golden-beta-wm", "golden-omega"]; }, "display.publicPins[2].modelId"],
    [(m) => { m.display.publicPins.push({ modelId: "golden-omega", family: "omega" });
      m.display.publicHidden = ["golden-beta", "golden-beta-wm"]; }, "display.publicPins[2].modelId"],
    [(m) => { m.display.publicPins.push({ modelId: "golden-spark", family: "spark" }); },
      "display.publicPins[2].modelId"],
    [(m) => { m.display.publicPins.push({ modelId: "golden-alpha", family: "alpha" }); },
      "display.publicPins[2].modelId"],
    [(m) => { m.display.publicHidden.push("golden-alpha"); }, "display.publicHidden[3]"],
    [(m) => { m.display.publicHidden.push("golden-beta"); }, "display.publicHidden[3]"],
    [(m) => { m.display.publicPins[0].family = "Alpha"; }, "display.publicPins[0].family"],
    [(m) => { m.models[0].label = "Golden Alpha!"; }, "display.publicPins[0].modelId"],
    [(m) => { m.display.publicPins = []; }, "display.publicPins"],
    [(m) => { m.display.extra = []; }, "display"],
    [(m) => { m.display.publicPins[0] = { family: "alpha", modelId: "golden-alpha" }; }, "display.publicPins[0]"],
  ];
  for (const [mutate, detail] of cases) {
    const candidate = structuredClone(v2);
    mutate(candidate);
    assert.deepEqual(await payloadRefusal(candidate), { code: "CATALOG_DISPLAY_INVALID", detail }, detail);
  }
});

// ---------------------------------------------------------------------------
// Successors, coverage and readers
// ---------------------------------------------------------------------------

test("successors: v1 to v2 allowed, v2 to v1 refused, unpriced may become published, nothing else in a core may", async () => {
  const v1 = await syntheticV1();
  const v2 = await syntheticV2(v1);
  const v3 = await syntheticV3(v2);
  const d1 = digest(canonicalCatalogPayloadText(v1));
  const d2 = digest(canonicalCatalogPayloadText(v2));
  await validateCatalogManifest(structuredClone(v3), digest);
  await assertCatalogManifestSuccessor({ held: v1, heldDigest: d1, next: v2, digest });
  await assertCatalogManifestSuccessor({ held: v2, heldDigest: d2, next: v3, digest });

  const backToV1 = { ...structuredClone(v1), version: 3, previousVersion: 2, previousDigest: d2 };
  assert.deepEqual(await refusal(assertCatalogManifestSuccessor({ held: v2, heldDigest: d2, next: backToV1, digest })),
    { code: "CATALOG_NOT_APPEND_ONLY", detail: "schemaVersion" });
  const unpublished = structuredClone(v3);
  unpublished.models[0] = model("golden-alpha", "Golden Alpha", { status: "unpriced" });
  assert.deepEqual(await refusal(assertCatalogManifestSuccessor({ held: v2, heldDigest: d2, next: unpublished, digest })),
    { code: "CATALOG_NOT_APPEND_ONLY", detail: "models[0]" });
  const retracked = structuredClone(v3);
  retracked.models[4] = model("golden-omega", "Golden Omega", { track: "spark" });
  assert.deepEqual(await refusal(assertCatalogManifestSuccessor({ held: v2, heldDigest: d2, next: retracked, digest })),
    { code: "CATALOG_NOT_APPEND_ONLY", detail: "models[4]" });
  // A v1 successor keeps the strict core rule: no unpriced transition.
  const v1Next = { ...structuredClone(v1), version: 2, previousVersion: 1, previousDigest: d1 };
  v1Next.models[4] = model("golden-omega", "Golden Omega");
  assert.deepEqual(await refusal(assertCatalogManifestSuccessor({ held: v1, heldDigest: d1, next: v1Next, digest })),
    { code: "CATALOG_NOT_APPEND_ONLY", detail: "models[4]" });
  assert.deepEqual(await refusal(assertCatalogManifestSuccessor({ held: v1, heldDigest: d1, next: v3, digest })),
    { code: "CATALOG_VERSION_GAP", detail: "version" });
  assert.deepEqual(await refusal(assertCatalogManifestSuccessor({ held: v2, heldDigest: d2, next: v2, digest })),
    { code: "CATALOG_VERSION_REGRESSION", detail: "version" });
  assert.deepEqual(await refusal(assertCatalogManifestSuccessor({ held: v2, heldDigest: d1, next: v3, digest })),
    { code: "CATALOG_CHAIN_MISMATCH", detail: "previousDigest" });
});

test("coverage: plans, speeds, cards and transition-aware model cores", async () => {
  const v2 = await syntheticV2(await syntheticV1());
  const v3 = await syntheticV3(v2);
  await assertCatalogCoversCompiled(v3, compiledFrom(v2), digest);
  await assertCatalogCoversCompiled(v2, compiledFrom(v2), digest);
  assert.deepEqual(await refusal(assertCatalogCoversCompiled(v2, compiledFrom(v3), digest)),
    { code: "CATALOG_COMPILED_NOT_COVERED", detail: "compiled.priceCards[4]" });
  const addPlan = compiledFrom(v2);
  addPlan.planTypes = [...addPlan.planTypes, "plus"];
  assert.deepEqual(await refusal(assertCatalogCoversCompiled(v2, addPlan, digest)),
    { code: "CATALOG_COMPILED_NOT_COVERED", detail: "compiled.plans[2]" });
  const speed = compiledFrom(v2);
  speed.speeds = speed.speeds.map((entry) => (entry.token === "fast" ? { ...entry, rule: "unpriced" } : entry));
  assert.deepEqual(await refusal(assertCatalogCoversCompiled(v2, speed, digest)),
    { code: "CATALOG_COMPILED_NOT_COVERED", detail: "compiled.speeds[1]" });
  const { speeds: _speeds, ...withoutSpeeds } = speed;
  await assertCatalogCoversCompiled(v2, withoutSpeeds, digest);
  const changedCard = compiledFrom(v2);
  changedCard.priceCards = changedCard.priceCards.map((entry, index) => (index === 1
    ? { ...entry, region: "eu" }
    : entry));
  assert.deepEqual(await refusal(assertCatalogCoversCompiled(v2, changedCard, digest)),
    { code: "CATALOG_COMPILED_NOT_COVERED", detail: "compiled.priceCards[1]" });
  const published = compiledFrom(v3);
  assert.deepEqual(await refusal(assertCatalogCoversCompiled(v2, { ...published, priceCards: [] }, digest)),
    { code: "CATALOG_COMPILED_NOT_COVERED", detail: "compiled.models[4]" });

  assertCatalogCompiledAssertions(v2, { planTypes: ["pro", "unknown"], fastModeAssumedMultiplier: 2, speeds: v2.speeds });
  assert.throws(() => assertCatalogCompiledAssertions(v2, { planTypes: ["pro"], fastModeAssumedMultiplier: 2 }),
    { code: "CATALOG_SCHEMA_INVALID", detail: "plans[1].id" });
  assert.throws(() => assertCatalogCompiledAssertions(v2, {
    planTypes: ["pro", "unknown"], fastModeAssumedMultiplier: 2, speeds: v2.speeds.slice(0, 2),
  }), { code: "CATALOG_SCHEMA_INVALID", detail: "speeds[2].rule" });
});

test("recognition: guard first, ASCII lowercase lookup, unseen keeps case", async () => {
  const v2 = await syntheticV2(await syntheticV1());
  const row = (id) => v2.models.find((entry) => entry.id === id);
  const cases = [
    ["golden-alpha", undefined, { status: "recognized", model: row("golden-alpha") }],
    ["GOLDEN-ALPHA", undefined, { status: "recognized", model: row("golden-alpha") }],
    ["golden-spark", undefined, { status: "recognized", model: row("golden-spark") }],
    ["golden-omega", undefined, { status: "recognized", model: row("golden-omega") }],
    ["Golden-Zeta-2026", undefined, { status: "unseen", token: "Golden-Zeta-2026" }],
    ["golden-alpha-2026", undefined, { status: "unseen", token: "golden-alpha-2026" }],
    ["GOLDEN-ALPHA", "anthropic_claude_code", { status: "unseen", token: "GOLDEN-ALPHA" }],
    ["GOLDEN-ALPHA", "openai_codex", { status: "recognized", model: row("golden-alpha") }],
    ["golden-sparK", undefined, { status: "unrecognized" }],
    ["golden/alpha", undefined, { status: "unrecognized" }],
    ["a".repeat(65), undefined, { status: "unrecognized" }],
    [7, undefined, { status: "unrecognized" }],
    ["", undefined, { status: "missing" }],
    [null, undefined, { status: "missing" }],
    [undefined, undefined, { status: "missing" }],
  ];
  for (const [value, provider, expected] of cases) {
    const options = provider === undefined ? undefined : { provider };
    assert.deepEqual(catalogModelForObservedToken(v2, value, options), expected, String(value));
  }
  assert.deepEqual(guardCatalogToken("Nova-9:preview"), { status: "token", token: "Nova-9:preview" });
});

test("readers: public roster in pin order and the v2 registry identity; null for v1", async () => {
  const v1 = await syntheticV1();
  const v2 = await syntheticV2(v1);
  assert.equal(catalogPublicRoster(v1), null);
  assert.equal(catalogRegistryManifest(v1), null);
  const roster = catalogPublicRoster(v2);
  assert.ok(Object.isFrozen(roster) && roster.every((entry) => Object.isFrozen(entry)));
  assert.deepEqual(roster, [
    { id: "golden-alpha", label: "Golden Alpha", family: "alpha", order: 0 },
    { id: "golden-gamma", label: "Golden Γ × Gamma", family: "gamma", order: 1 },
  ]);
  const registry = catalogRegistryManifest(v2);
  assert.deepEqual(Object.keys(registry), ["version", "sha256", "observedAt", "priceBasis", "historicalDefault",
    "sources"]);
  assert.deepEqual(registry.sources, [SOURCE_A, SOURCE_G]);
  assert.equal(registry.sha256, v2.compat.registrySha256);
});

// ---------------------------------------------------------------------------
// Golden vectors: the same inputs, codes and details as the server line
// ---------------------------------------------------------------------------

test("the golden vectors fixture is byte-identical to the server line's", () => {
  assert.equal(createHash("sha256").update(GOLDEN_VECTORS_BYTES).digest("hex"), CATALOG_GOLDEN_VECTORS_SHA256);
  assert.ok(GOLDEN_VECTORS_BYTES.byteLength <= 512 * 1024, `${GOLDEN_VECTORS_BYTES.byteLength} bytes`);
  // The generator writes two-space JSON plus one newline; any hand edit breaks this or the pin.
  assert.equal(GOLDEN_VECTORS_TEXT, `${JSON.stringify(golden, null, 2)}\n`);
  assert.deepEqual(Object.keys(golden), [...GOLDEN_FIXTURE_KEYS]);
  assert.equal(golden.schemaVersion, "tibotattle-catalog-golden-vectors-v1");
  assert.equal(golden.generator, "apps/worker/scripts/catalog-golden-vectors.mjs");
  assert.deepEqual(Object.keys(golden.manifests), ["g1", "g2", "g3"]);
  for (const table of ["accept", "refuse", "generatedRefusals", "successors", "coverage"]) {
    const names = golden[table].map((vector) => vector.name);
    assert.equal(new Set(names).size, names.length, `${table} names are unique`);
  }
  // Both derived seeds are re-derived by every consumer and never written to a file.
  for (const label of ["tibotattle-catalog-golden-test-key-v1", "tibotattle-catalog-golden-test-key-b-v1"]) {
    const seed = createHash("sha256").update(label, "utf8").digest();
    for (const encoded of [seed.toString("hex"), seed.toString("base64"), seed.toString("base64url")]) {
      assert.ok(!GOLDEN_VECTORS_TEXT.includes(encoded), "a derived test seed is written in the fixture");
    }
  }
});

test("contract constants equal the fixture's contract block", () => {
  assert.deepEqual(golden.contract, {
    manifestSchemaVersions: [...CATALOG_MANIFEST_SCHEMA_VERSIONS],
    envelopeFormat: CATALOG_ENVELOPE_FORMAT,
    signatureDomain: CATALOG_SIGNATURE_DOMAIN,
    tokenPattern: CATALOG_TOKEN_PATTERN.source,
    maxEnvelopeBytes: CATALOG_MAX_ENVELOPE_BYTES,
    maxPayloadBytes: CATALOG_MAX_PAYLOAD_BYTES,
    maxVersion: CATALOG_MAX_VERSION,
    errorCodes: [...CATALOG_ERROR_CODES],
    ed25519OrderLeHex: CATALOG_ED25519_ORDER_LE_HEX,
    publicIdPattern: CATALOG_PUBLIC_ID_PATTERN.source,
    publicLabelPattern: CATALOG_PUBLIC_LABEL_PATTERN.source,
    publicFamilyPattern: CATALOG_PUBLIC_FAMILY_PATTERN.source,
    publicRosterMaxPins: CATALOG_PUBLIC_ROSTER_MAX_PINS,
  });
  // The fixture carries pattern sources only; both lines compile them with the u flag.
  for (const pattern of [CATALOG_TOKEN_PATTERN, CATALOG_PUBLIC_ID_PATTERN, CATALOG_PUBLIC_LABEL_PATTERN,
    CATALOG_PUBLIC_FAMILY_PATTERN]) {
    assert.equal(pattern.flags, "u", pattern.source);
  }
  assert.deepEqual(golden.testKey, {
    keyId: GOLDEN_KEY_ID,
    seedDerivation: "sha256(utf8(\"tibotattle-catalog-golden-test-key-v1\"))",
    publicKey: GOLDEN.publicKey,
    sha256: GOLDEN_PUBLIC_KEY_SHA256,
  });
  // The server computed pinsSha256 over its own pins; equality makes the client pins the server pins.
  assert.equal(golden.pinsSha256, SERVER_PINS_SHA256);
  assert.equal(createHash("sha256").update(JSON.stringify(CATALOG_PINNED_KEYS)).digest("hex"), golden.pinsSha256);
});

test("accept vectors verify with the Node adapter to the expected version, digest, key, registry identity and roster", async () => {
  for (const [name, entry] of Object.entries(golden.manifests)) {
    const verified = await verifyCatalogEnvelope(entry.envelopeText, {
      trustedKeys: goldenTrust("golden"),
      ...NODE_CATALOG_CRYPTO,
    });
    assert.equal(verified.payloadText, entry.payloadText, name);
    assert.equal(verified.digest, entry.digest, name);
    assert.equal(nodeCatalogSha256Hex(entry.payloadText), entry.digest, name);
  }
  assert.deepEqual(golden.accept.map((vector) => vector.manifest), Object.keys(golden.manifests));
  for (const vector of golden.accept) {
    const verified = await verifyCatalogEnvelope(golden.manifests[vector.manifest].envelopeText, {
      trustedKeys: goldenTrust("golden"),
      ...NODE_CATALOG_CRYPTO,
    });
    assert.equal(JSON.stringify({
      schemaVersion: verified.manifest.schemaVersion,
      version: verified.version,
      digest: verified.digest,
      keyId: verified.keyId,
      registrySha256: verified.manifest.compat.registrySha256,
      registryManifest: catalogRegistryManifest(verified.manifest),
      publicRoster: catalogPublicRoster(verified.manifest),
    }), JSON.stringify(vector.expect), vector.name);
    // The registry SHA is reproduced by this line's digest, not only read from the payload.
    assert.equal(await catalogRegistrySha256(verified.manifest, digest), vector.expect.registrySha256, vector.name);
  }
});

test("refuse vectors fail with the same code and detail as the server", async () => {
  assert.ok(golden.refuse.length >= 40, `${golden.refuse.length} refusal vectors`);
  const trusts = new Set();
  for (const vector of golden.refuse) {
    assert.ok(CATALOG_ERROR_CODES.includes(vector.code), `${vector.name}: ${vector.code} is a contract code`);
    trusts.add(vector.trust);
    assert.equal(await faultOf(() => verifyCatalogEnvelope(vector.envelopeText, {
      trustedKeys: goldenTrust(vector.trust),
      ...NODE_CATALOG_CRYPTO,
    })), `${vector.code} ${vector.detail}`, vector.name);
  }
  assert.deepEqual([...trusts].sort(), ["golden", "none", "production", "staging"]);
});

test("generated refusal recipes (envelope and payload over cap) fail as specified", async () => {
  assert.deepEqual(golden.generatedRefusals.map((vector) => vector.recipe),
    [`envelope-bytes:${CATALOG_MAX_ENVELOPE_BYTES + 1}`, `payload-bytes:${CATALOG_MAX_PAYLOAD_BYTES + 1}`]);
  for (const vector of golden.generatedRefusals) {
    assert.equal(await faultOf(() => verifyCatalogEnvelope(goldenRecipeEnvelope(vector.recipe), {
      trustedKeys: goldenTrust("golden"),
      ...NODE_CATALOG_CRYPTO,
    })), `${vector.code} ${vector.detail}`, vector.name);
  }
  // One byte below each cap the size check passes and the next layer refuses instead.
  const atCap = (recipe) => faultOf(() => verifyCatalogEnvelope(goldenRecipeEnvelope(recipe), {
    trustedKeys: goldenTrust("golden"),
    ...NODE_CATALOG_CRYPTO,
  }));
  assert.equal(await atCap(`envelope-bytes:${CATALOG_MAX_ENVELOPE_BYTES}`), "CATALOG_ENVELOPE_INVALID null");
  assert.equal(await atCap(`payload-bytes:${CATALOG_MAX_PAYLOAD_BYTES}`), "CATALOG_SIGNATURE_INVALID null");
  assert.throws(() => goldenRecipeEnvelope("payload-bytes:-1"), /unknown golden recipe/u);
});

test("successor and coverage vectors give the server's results", async () => {
  const parsed = await goldenManifests();
  const successorOutcomes = new Set();
  for (const vector of golden.successors) {
    const nextText = vector.nextPayloadText ?? golden.manifests[vector.next].payloadText;
    const next = await validateCatalogManifest(parseCanonicalCatalogPayload(nextText), digest);
    const outcome = await faultOf(() => assertCatalogManifestSuccessor({
      held: parsed[vector.held],
      heldDigest: golden.manifests[vector.held].digest,
      next,
      digest,
    }));
    assert.equal(outcome, expectedFault(vector), vector.name);
    successorOutcomes.add(vector.code);
  }
  for (const code of [null, "CATALOG_NOT_APPEND_ONLY", "CATALOG_VERSION_GAP", "CATALOG_VERSION_REGRESSION",
    "CATALOG_CHAIN_MISMATCH"]) {
    assert.ok(successorOutcomes.has(code), `the successor table exercises ${code ?? "an accepted successor"}`);
  }
  const coverageOutcomes = new Set();
  for (const vector of golden.coverage) {
    const outcome = await faultOf(() => assertCatalogCoversCompiled(parsed[vector.manifest],
      goldenCoverageInputs(parsed[vector.compiledFrom], vector.modify), digest));
    assert.equal(outcome, expectedFault(vector), vector.name);
    coverageOutcomes.add(vector.code);
  }
  assert.deepEqual([...coverageOutcomes].sort(), ["CATALOG_COMPILED_NOT_COVERED", null].sort());
  assert.throws(() => goldenCoverageInputs(parsed.g2, "drop-plan:pro"), /unknown golden coverage modification/u);
});

test("token-guard and recognition tables match", async () => {
  for (const vector of [...golden.tokenGuard, { value: undefined, status: "missing" }]) {
    const guarded = guardCatalogToken(vector.value);
    assert.equal(guarded.status, vector.status, JSON.stringify(vector.value));
    assert.equal(isCatalogToken(vector.value), vector.status === "token", JSON.stringify(vector.value));
    if (vector.status === "token") assert.equal(guarded.token, vector.value, "the guard never rewrites a token");
  }
  const parsed = await goldenManifests();
  for (const vector of golden.recognition) {
    const result = catalogModelForObservedToken(parsed[vector.manifest], vector.value,
      vector.provider === null ? {} : { provider: vector.provider });
    assert.equal(JSON.stringify(result), JSON.stringify(vector.expect), JSON.stringify(vector.value));
    // unseen.token is exactly the guarded original: case preserved, never lowercased.
    if (vector.expect.status === "unseen") assert.equal(result.token, vector.value);
    if (vector.expect.status === "recognized") assert.equal(result.model.id, result.model.id.toLowerCase());
  }
  // The guard runs before folding: KELVIN SIGN never folds onto a catalogued id.
  assert.ok(golden.recognition.some((vector) => vector.value === "golden-sparK"
    && vector.expect.status === "unrecognized"), "the KELVIN SIGN vector is present");
  assert.ok(golden.recognition.some((vector) => vector.expect.status === "unseen"
    && vector.value !== vector.value.toLowerCase()), "a case-preserving unseen vector is present");
});

/**
 * How each fixture envelope's signature was made, written by hand from the
 * generator's vector list. "golden" (the default) is the derived golden key
 * over domain || payload; the named exceptions are the signature faults.
 */
const GOLDEN_SIGNATURE_PROVENANCE = Object.freeze({
  "wrong-key-golden-b": "golden-b",
  "signature-over-bare-payload": "golden-without-domain",
  "signature-s-plus-l": "golden-s-plus-l",
  "flipped-payload-byte": "golden-over-another-payload",
});

test("the Node adapter signs the golden payloads to the committed envelopes", async () => {
  // Ed25519 is deterministic: node:crypto under the re-derived seed must reproduce the
  // server generator's WebCrypto signatures byte for byte.
  for (const [name, entry] of Object.entries(golden.manifests)) {
    const rebuilt = envelopeFor(Buffer.from(entry.payloadText, "utf8"), { keyId: golden.testKey.keyId });
    assert.equal(rebuilt, entry.envelopeText, name);
  }
  let resigned = 0;
  for (const vector of golden.refuse) {
    let envelope;
    try {
      envelope = parseCatalogEnvelope(vector.envelopeText);
    } catch (error) {
      assert.ok(error instanceof CatalogManifestError, vector.name);
      continue; // malformed envelope or payload text: no signature to reproduce
    }
    const payloadBytes = Buffer.from(envelope.payloadBytes);
    const signature = new Uint8Array(envelope.signature);
    const message = new Uint8Array(signedMessage(payloadBytes));
    const provenance = GOLDEN_SIGNATURE_PROVENANCE[vector.name] ?? "golden";
    // The adapter verifies exactly the honestly signed vectors, under the key that signed them.
    const verifies = (key) => nodeCatalogVerifyEd25519({ publicKey: decodeBase64(key.publicKey), message, signature });
    assert.equal(verifies(GOLDEN), provenance === "golden", `${vector.name} under the golden key`);
    assert.equal(verifies(GOLDEN_B), provenance === "golden-b", `${vector.name} under golden-b`);
    if (provenance === "golden-over-another-payload") continue;
    const expected = {
      "golden": () => signBytes(null, message, GOLDEN.privateKey),
      "golden-b": () => signBytes(null, message, GOLDEN_B.privateKey),
      "golden-without-domain": () => signBytes(null, payloadBytes, GOLDEN.privateKey),
      "golden-s-plus-l": () => addOrderToScalar(signBytes(null, message, GOLDEN.privateKey)),
    }[provenance]();
    assert.equal(Buffer.compare(Buffer.from(expected), Buffer.from(signature)), 0, `${vector.name} (${provenance})`);
    assert.equal(envelopeFor(payloadBytes, { keyId: envelope.keyId, signature: expected }), vector.envelopeText,
      vector.name);
    resigned += 1;
  }
  for (const name of Object.keys(GOLDEN_SIGNATURE_PROVENANCE)) {
    assert.ok(golden.refuse.some((vector) => vector.name === name), `${name} is a fixture vector`);
  }
  assert.ok(resigned >= 30, `${resigned} refusal envelopes re-signed`);
});

test("every golden envelope is untrusted under both pinned channels", async () => {
  for (const channel of CATALOG_KEY_CHANNELS) {
    for (const [name, entry] of Object.entries(golden.manifests)) {
      assert.equal(await faultOf(() => verifyCatalogEnvelope(entry.envelopeText, {
        trustedKeys: catalogTrustedKeys(channel),
        ...NODE_CATALOG_CRYPTO,
      })), "CATALOG_KEY_UNTRUSTED keyId", `${name} under ${channel}`);
    }
  }
});

test("registry sources are checked in CONTRACT §2.3 step 5 order, as on the server line", async () => {
  // Mirrors the server's workerd test "checks each registry source in CONTRACT §2.3 step 5
  // order, not key order": a multi-fault source reports the same first fault on both lines.
  const base = (await goldenManifests()).g2;
  const original = base.compat.registrySources[0];
  const path = "compat.registrySources[0]";
  const current = {
    provider: "Not A Token!",
    url: "http://insecure.example/pricing",
    observedAt: "not-an-instant",
    evidenceVersion: "bad label!",
    evidenceUrls: ["http://insecure.example/evidence"],
    evidenceSha256: "not-hex",
  };
  const steps = [
    [null, `CATALOG_TOKEN_OUT_OF_GRAMMAR ${path}.provider`],
    ["provider", `CATALOG_SCHEMA_INVALID ${path}.url`],
    ["url", `CATALOG_SCHEMA_INVALID ${path}.evidenceUrls[0]`],
    ["evidenceUrls", `CATALOG_SCHEMA_INVALID ${path}.observedAt`],
    ["observedAt", `CATALOG_SCHEMA_INVALID ${path}.evidenceVersion`],
    ["evidenceVersion", `CATALOG_SCHEMA_INVALID ${path}.evidenceSha256`],
    ["evidenceSha256", "NO_ERROR"],
  ];
  for (const [repair, expected] of steps) {
    if (repair !== null) current[repair] = structuredClone(original[repair]);
    const manifest = structuredClone(base);
    manifest.compat.registrySources[0] = structuredClone(current);
    assert.equal(await faultOf(() => validateCatalogManifestPayload(manifest)), expected, `after repairing ${repair}`);
  }
  const pair = async (edit) => {
    const manifest = structuredClone(base);
    Object.assign(manifest.compat.registrySources[0], edit);
    return faultOf(() => validateCatalogManifestPayload(manifest));
  };
  assert.equal(await pair({ observedAt: "bad", evidenceUrls: ["http://insecure.example/evidence"] }),
    `CATALOG_SCHEMA_INVALID ${path}.evidenceUrls[0]`);
  assert.equal(await pair({ evidenceVersion: "bad label!", evidenceUrls: [] }),
    `CATALOG_SCHEMA_INVALID ${path}.evidenceUrls`);
  const repeated = structuredClone(base);
  Object.assign(repeated.compat.registrySources[1], {
    evidenceVersion: original.evidenceVersion,
    evidenceUrls: Array.from({ length: 33 }, () => original.url),
  });
  assert.equal(await faultOf(() => validateCatalogManifestPayload(repeated)),
    "CATALOG_SCHEMA_INVALID compat.registrySources[1].evidenceUrls");
  Object.assign(repeated.compat.registrySources[1], { evidenceUrls: [original.url] });
  assert.equal(await faultOf(() => validateCatalogManifestPayload(repeated)),
    "CATALOG_SCHEMA_INVALID compat.registrySources[1].evidenceVersion");
});

// ---------------------------------------------------------------------------
// Manifest 2 and the cross-line drift ratchet
// ---------------------------------------------------------------------------

/** Manifest 2 as CONTRACT §4.2 states it, reviewed independently of the fixture. */
const MANIFEST_0002 = Object.freeze({
  digest: "4812245af93041031901f29dc17270d9e4be0f151f8dd9f2c637049bf89ae8b5",
  bytes: 465_328,
  release: Object.freeze({
    version: 2,
    previousVersion: 1,
    previousDigest: CATALOG_BASELINE_DIGEST,
    publishedAt: "2026-09-29T18:16:22Z",
    activateAt: "2026-09-29T18:16:22Z",
    projectedFromCommit: "62ad218f1991e1b4fd36cd1938491ae4b5e1ce8a",
  }),
  display: Object.freeze({
    publicPins: Object.freeze([
      ["gpt-6-astra", "astra"], ["gpt-6.1-sol", "sol"], ["gpt-6-sol", "sol"], ["gpt-6-luna", "luna"],
      ["gpt-5.6-terra", "terra"], ["gpt-5.6-sol", "sol"], ["gpt-5.6-luna", "luna"],
    ].map(([modelId, family]) => Object.freeze({ modelId, family }))),
    publicHidden: Object.freeze([
      "codex-auto-review", "gpt-4-turbo-2024-04-09", "gpt-4.1", "gpt-4.1-mini", "gpt-4.1-nano",
      "gpt-4o", "gpt-4o-2024-05-13", "gpt-4o-mini", "gpt-5", "gpt-5-codex", "gpt-5-mini",
      "gpt-5-nano", "gpt-5-pro", "gpt-5.1", "gpt-5.1-codex", "gpt-5.1-codex-mini", "gpt-5.2",
      "gpt-5.2-codex", "gpt-5.2-pro", "gpt-5.3-codex", "gpt-5.4", "gpt-5.4-mini", "gpt-5.4-nano",
      "gpt-5.4-pro", "gpt-5.5", "gpt-5.5-codex", "gpt-5.5-pro", "gpt-5.6-sol-wm", "o1", "o1-pro",
      "o3", "o3-mini", "o3-pro", "o4-mini", "gpt-6.1-astra",
    ]),
  }),
  // CATALOG_SERVER_PRICING_SPEEDS: the compiled d43c8f92 table plus the v0.9 Ultrafast rules.
  speeds: Object.freeze([
    ...CATALOG_COMPILED_SPEEDS,
    Object.freeze({ billingSurface: "chatgpt_subscription", token: "ultrafast", rule: "exact_tier_card" }),
    Object.freeze({ billingSurface: "claude_subscription", token: "ultrafast", rule: "unpriced" }),
  ]),
});

test("the fixture's manifest-2 record is the contract's manifest 2", () => {
  assert.deepEqual(golden.realManifests["2"], {
    digest: MANIFEST_0002.digest,
    payloadBytes: MANIFEST_0002.bytes,
    release: { ...MANIFEST_0002.release },
    display: {
      publicPins: MANIFEST_0002.display.publicPins.map((pin) => ({ ...pin })),
      publicHidden: [...MANIFEST_0002.display.publicHidden],
    },
    providers: CATALOG_COMPILED_PROVIDERS.map((entry) => ({ ...entry })),
    speeds: MANIFEST_0002.speeds.map((entry) => ({ ...entry })),
  });
});

/**
 * CLIENT_AHEAD_OF_NEWEST_MANIFEST: the only way main's compiled catalog may
 * differ from the newest manifest in the golden fixture (CONTRACT §9 Main,
 * §10; the mechanical guard against F1, two catalogs under one manifest
 * version, recurring on the client). An entry is
 *   { compiledInputs: <main's exact compiled identity, the fixture's
 *       compiledInputs shape, as mainCompiledInputs() computes it>,
 *     newestManifest: { version, digest } of the fixture's newest manifest,
 *     reason: why main may run ahead of it }.
 * Remove the entry once the server line ships a manifest equal to main's
 * catalog and the fixture is re-copied; a stale or mismatched entry fails.
 * It must stay empty while main equals the newest manifest.
 */
const CLIENT_AHEAD_OF_NEWEST_MANIFEST = Object.freeze([]);
const CLIENT_AHEAD_ENTRY_KEYS = Object.freeze(["compiledInputs", "newestManifest", "reason"]);

/** Main's compiled identity in the shape of the fixture's `compiledInputs` (server generator). */
function mainCompiledInputs() {
  const registry = APP_PRICE_REGISTRY_MANIFEST;
  const sha = (value) => nodeCatalogSha256Hex(JSON.stringify(value));
  return {
    registryVersion: registry.version,
    registrySha256: registry.sha256,
    registryObservedAt: registry.observedAt,
    catalogVersion: REVIEWED_MODEL_CATALOG_VERSION,
    catalogSha256: sha(REVIEWED_MODEL_CATALOG),
    planTypesSha256: sha(TELEMETRY_PLAN_TYPES),
    planDisplayNamesSha256: sha(TELEMETRY_PLAN_DISPLAY_NAMES),
    fastModeAssumedMultiplier: FAST_MODE_ASSUMED_MULTIPLIER,
    registrySourcesSha256: sha(registry.sources),
    registryHistoricalDefault: registry.historicalDefault,
  };
}

/** The highest manifest version the fixture records (never version 1: R-V1). */
function newestRealManifest(realManifests) {
  const versions = Object.keys(realManifests).map((key) => {
    assert.match(key, /^[1-9][0-9]{0,9}$/u);
    return Number(key);
  });
  assert.ok(versions.length > 0, "the fixture records at least one real manifest");
  assert.ok(versions.every((version) => version >= 2), "version 1 is never manifest content (R-V1)");
  const version = Math.max(...versions);
  return { version, ...realManifests[String(version)] };
}

/**
 * The drift ratchet's verdict: "equal" when main's compiled identity equals
 * the fixture's (the ledger must then be empty), "ahead" only when exactly one
 * ledger entry names main's current identity and the fixture's newest
 * manifest with a reason. Anything else throws, naming the fix.
 */
function crossLineDriftVerdict({ main, fixtureInputs, newest, ledger }) {
  if (!Array.isArray(ledger)) throw new Error("CLIENT_AHEAD_OF_NEWEST_MANIFEST must be an array");
  ledger.forEach((entry, index) => {
    if (entry === null || typeof entry !== "object"
        || JSON.stringify(Object.keys(entry)) !== JSON.stringify(CLIENT_AHEAD_ENTRY_KEYS)) {
      throw new Error(`CLIENT_AHEAD_OF_NEWEST_MANIFEST[${index}] must have exactly the keys `
        + CLIENT_AHEAD_ENTRY_KEYS.join(", "));
    }
    if (typeof entry.reason !== "string" || entry.reason.trim().length < 20) {
      throw new Error(`CLIENT_AHEAD_OF_NEWEST_MANIFEST[${index}].reason must say why main runs ahead`);
    }
  });
  if (ledger.length > 1) {
    throw new Error("CLIENT_AHEAD_OF_NEWEST_MANIFEST has more than one entry; "
      + "only main's current identity may be listed");
  }
  if (JSON.stringify(Object.keys(main)) !== JSON.stringify(Object.keys(fixtureInputs))) {
    throw new Error("the fixture's compiledInputs fields changed; compute every field in mainCompiledInputs()");
  }
  const mainText = JSON.stringify(main);
  if (mainText === JSON.stringify(fixtureInputs)) {
    if (ledger.length !== 0) {
      throw new Error(`CLIENT_AHEAD_OF_NEWEST_MANIFEST[0] is stale: main equals manifest ${newest.version} again; `
        + "remove the entry");
    }
    return Object.freeze({ status: "equal" });
  }
  const differing = Object.keys(main).filter((key) => main[key] !== fixtureInputs[key]);
  const [entry] = ledger;
  if (entry === undefined) {
    throw new Error(`main's compiled catalog differs from manifest ${newest.version} in ${differing.join(", ")}: `
      + "re-copy a fixture whose newest manifest covers main, or add a CLIENT_AHEAD_OF_NEWEST_MANIFEST entry");
  }
  if (JSON.stringify(entry.compiledInputs) !== mainText) {
    throw new Error("CLIENT_AHEAD_OF_NEWEST_MANIFEST[0].compiledInputs is not main's current compiled identity; "
      + "re-review the entry");
  }
  if (JSON.stringify(entry.newestManifest) !== JSON.stringify({ version: newest.version, digest: newest.digest })) {
    throw new Error("CLIENT_AHEAD_OF_NEWEST_MANIFEST[0].newestManifest is not the fixture's newest manifest; "
      + "re-review the entry");
  }
  return Object.freeze({ status: "ahead", differing: Object.freeze(differing) });
}

test("the pinned v3 release covers current compiled inputs and extends the immutable historical vectors", async () => {
  const main = mainCompiledInputs();
  assert.equal(nodeCatalogSha256Hex(JSON.stringify(APP_OFFICIAL_PRICE_CARDS)), main.registrySha256);
  const releases = [1, 2, 3].map((version) => {
    const payload = readFileSync(join(ROOT, "config/catalog/published",
      `manifest-${String(version).padStart(4, "0")}.payload.json`), "utf8");
    return { payload, digest: digest(payload), parsed: parseCanonicalCatalogPayload(payload) };
  });
  for (const [i, { parsed, digest: sha }] of releases.entries()) {
    await validateCatalogManifest(parsed, digest);
    assert.equal(parsed.version, i + 1);
    if (i > 0) {
      await assertCatalogManifestSuccessor({ held: releases[i - 1].parsed, heldDigest: releases[i - 1].digest,
        next: parsed, digest });
    }
    assert.equal(sha, [CATALOG_BASELINE_DIGEST, newestRealManifest(golden.realManifests).digest,
      catalogPort.CATALOG_RELEASE_ANCHOR.digest][i]);
  }
  const predecessor = releases[1].parsed;
  const { parsed: anchor, payload, digest: sha } = releases[2];
  const { version, previousVersion, previousDigest, projectedFromCommit, publishedAt, activateAt } = anchor;
  const newest = { ...anchor, digest: sha, payloadBytes: Buffer.byteLength(payload, "utf8"),
    release: { version, previousVersion, previousDigest, projectedFromCommit, publishedAt, activateAt } };
  const hash = (value) => digest(JSON.stringify(value));
  const transportPlans = predecessor.plans.map(({ id }) => id);
  assert.ok(transportPlans.every((id) => TELEMETRY_PLAN_TYPES.includes(id)));
  assert.deepEqual(anchor.plans, predecessor.plans);
  // The envelope freezes the historical plan list. Additional wire plans are
  // still owned by this binary and must not change the published prices.
  const projectedInputs = {
    registryVersion: anchor.compat.registryVersion, registrySha256: anchor.compat.registrySha256,
    registryObservedAt: anchor.compat.registryObservedAt, catalogVersion: anchor.compat.catalogVersion,
    catalogSha256: hash(anchor.models.map(({ hidden: _hidden, ...rest }) => rest)),
    planTypesSha256: hash(transportPlans), planDisplayNamesSha256: hash(predecessor.plans),
    fastModeAssumedMultiplier: Number(anchor.assertions.fastModeAssumedMultiplier),
    registrySourcesSha256: hash(anchor.compat.registrySources), registryHistoricalDefault: anchor.normalization.historicalDefault,
  };
  assert.equal(crossLineDriftVerdict({
    main: { ...main, planTypesSha256: hash(transportPlans), planDisplayNamesSha256: hash(anchor.plans) },
    fixtureInputs: projectedInputs, newest, ledger: CLIENT_AHEAD_OF_NEWEST_MANIFEST,
  }).status, "equal");
  // Equal: main's own packages project the newest manifest byte for byte.
  const registry = APP_PRICE_REGISTRY_MANIFEST;
  const manifest = projectCatalogManifestV2({
    priceCards: APP_OFFICIAL_PRICE_CARDS,
    registryVersion: registry.version,
    registrySha256: registry.sha256,
    registryObservedAt: registry.observedAt,
    registrySources: registry.sources,
    registryHistoricalDefault: registry.historicalDefault,
    modelCatalog: REVIEWED_MODEL_CATALOG,
    modelCatalogVersion: REVIEWED_MODEL_CATALOG_VERSION,
    planTypes: transportPlans,
    planDisplayNames: Object.fromEntries(predecessor.plans.map(({ id, label }) => [id, label])),
    fastModeAssumedMultiplier: FAST_MODE_ASSUMED_MULTIPLIER,
    providers: newest.providers,
    speeds: newest.speeds,
  }, newest.release, newest.display);
  const payloadText = canonicalCatalogPayloadText(manifest);
  assert.equal(Buffer.byteLength(payloadText, "utf8"), newest.payloadBytes);
  assert.equal(digest(payloadText), newest.digest);
  const validated = await validateCatalogManifest(parseCanonicalCatalogPayload(payloadText), digest);
  assert.equal(validated.version, newest.version);
  // The registry identity caches and reports use is main's compiled registry manifest, byte for byte.
  assert.deepEqual(catalogRegistryManifest(validated), JSON.parse(JSON.stringify(registry)));
  assert.equal(JSON.stringify(catalogRegistryManifest(validated)), JSON.stringify(registry));
  assert.equal(JSON.stringify(activeCatalogPriceCards(validated)), JSON.stringify(APP_OFFICIAL_PRICE_CARDS));
  assert.equal(JSON.stringify(validated.models.map(({ hidden: _hidden, ...rest }) => rest)),
    JSON.stringify(REVIEWED_MODEL_CATALOG));
  assert.deepEqual(validated.plans.map((plan) => plan.id), transportPlans);
  assert.deepEqual(catalogPublicRoster(validated).map((entry) => [entry.id, entry.family]),
    newest.display.publicPins.map((pin) => [pin.modelId, pin.family]));
  // CS-5: the newest manifest covers main's compiled pricing inputs (client form: no speeds).
  const compiled = {
    priceCards: APP_OFFICIAL_PRICE_CARDS,
    modelCatalog: REVIEWED_MODEL_CATALOG,
    planTypes: transportPlans,
  };
  await assertCatalogCoversCompiled(validated, compiled, digest);
  catalogPort.assertCatalogRuntimeCompatibility(validated, compiled);
  assertCatalogCompiledAssertions(validated, {
    planTypes: transportPlans,
    fastModeAssumedMultiplier: FAST_MODE_ASSUMED_MULTIPLIER,
  });
  assertCatalogCompiledAssertions(validated, {
    planTypes: transportPlans,
    fastModeAssumedMultiplier: FAST_MODE_ASSUMED_MULTIPLIER,
    speeds: newest.speeds,
  });
});

test("the drift ratchet refuses an unledgered, stale or mismatched divergence", () => {
  const main = mainCompiledInputs();
  const newest = { version: 2, digest: MANIFEST_0002.digest };
  const ahead = { ...main, catalogVersion: "reviewed-model-catalog-2099-01-01.1", catalogSha256: "f".repeat(64) };
  const entry = (overrides = {}) => ({
    compiledInputs: { ...ahead },
    newestManifest: { ...newest },
    reason: "Synthetic: main reviews a catalog change before the server manifest.",
    ...overrides,
  });
  const verdict = (inputs, ledger) => crossLineDriftVerdict({ main: inputs, fixtureInputs: main, newest, ledger });
  assert.deepEqual(verdict(main, []), { status: "equal" });
  assert.deepEqual(verdict(ahead, [entry()]), { status: "ahead", differing: ["catalogVersion", "catalogSha256"] });
  assert.throws(() => verdict(ahead, []), /differs from manifest 2 in catalogVersion, catalogSha256/u);
  assert.throws(() => verdict(main, [entry()]), /is stale: main equals manifest 2 again/u);
  assert.throws(() => verdict({ ...ahead, registryVersion: "app-official-api-prices-v9.9" }, [entry()]),
    /is not main's current compiled identity/u);
  assert.throws(() => verdict(ahead, [entry({ newestManifest: { version: 1, digest: CATALOG_BASELINE_DIGEST } })]),
    /is not the fixture's newest manifest/u);
  assert.throws(() => verdict(ahead, [entry({ reason: "" })]), /reason must say why main runs ahead/u);
  assert.throws(() => verdict(ahead, [{ ...entry(), note: "x" }]), /must have exactly the keys/u);
  assert.throws(() => verdict(ahead, [entry(), entry()]), /more than one entry/u);
  assert.throws(() => verdict(ahead, "none"), /must be an array/u);
  const { registryHistoricalDefault: _dropped, ...fewer } = main;
  assert.throws(() => crossLineDriftVerdict({ main, fixtureInputs: fewer, newest, ledger: [] }),
    /compiledInputs fields changed/u);
  assert.throws(() => newestRealManifest({ 1: {} }), /never manifest content/u);
  assert.equal(newestRealManifest({ 2: { digest: "a" }, 10: { digest: "b" } }).version, 10);
  assert.ok(Object.isFrozen(CLIENT_AHEAD_OF_NEWEST_MANIFEST));
});

// ---------------------------------------------------------------------------
// Fold-A package API used by KC-3
// ---------------------------------------------------------------------------

test("isTelemetryV11ShareableToken admits only in-grammar names that pass the privacy canary", () => {
  for (const value of ["gpt-5.6-sol", "Nova-9:preview", "GPT-E2E-ZETA", "a".repeat(64), "participantId"]) {
    assert.equal(isTelemetryV11ShareableToken(value), true, value);
  }
  for (const value of ["accountScopeId", "um_session_x", "acme-providerAccountId", `participant:${"a".repeat(36)}`,
    "centralParticipantId", "a/b", "a".repeat(65), "", "gptK", null, undefined, 7, ["gpt-5"]]) {
    assert.equal(isTelemetryV11ShareableToken(value), false, String(value));
  }
});
