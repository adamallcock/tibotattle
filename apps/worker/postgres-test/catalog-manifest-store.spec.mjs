// PostgreSQL 17 catalog contract. All keys, successors, and database schemas
// are synthetic. The signed anchor contains the reviewed public payload only.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { after, before, test } from "node:test";
import { priceUsageEvent } from "@app-usagemonitor/accounting";
import pg from "pg";
import { createServer } from "vite";
import { applyPostgresMigrations } from "../cloud-run/postgres-migrations.mjs";
import { classifyContractOperations } from "../cloud-run/postgres-production-migrations.mjs";
import { postgresTestEndpoint } from "./staged-migrations-harness.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const payload = async (version) => JSON.parse(await readFile(
  resolve(root, `config/catalog/published/manifest-${String(version).padStart(4, "0")}.payload.json`), "utf8"));
const endpoint = await postgresTestEndpoint();
const skip = endpoint === null ? "set PG_TEST_SOCKET or PG_TEST_HOST to a local PostgreSQL 17" : false;
let pool;
let vite;
let contract;
let store;
let reads;
let signer;
const schemas = [];

async function makeSigner(keyId = "catalog-test-store") {
  const pair = await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"]);
  const privateKeyPkcs8 = new Uint8Array(await crypto.subtle.exportKey("pkcs8", pair.privateKey));
  const raw = await crypto.subtle.exportKey("raw", pair.publicKey);
  return {
    trustedKeys: [{ keyId, publicKey: Buffer.from(raw).toString("base64") }],
    // Sign arbitrary canonical JSON to exercise the verifier on invalid payloads.
    signRaw: async (manifest) => {
      const payloadText = contract.canonicalCatalogPayloadText(manifest);
      const signature = new Uint8Array(await crypto.subtle.sign("Ed25519", pair.privateKey,
        contract.catalogSignedMessage(new TextEncoder().encode(payloadText))));
      return contract.encodeCatalogEnvelope({ keyId, payloadText, signature });
    },
    sign: async (manifest) => (await contract.signCatalogPayload({
      payloadText: contract.canonicalCatalogPayloadText(manifest), keyId, privateKeyPkcs8,
    })).envelopeText,
  };
}

async function schemaForTest() {
  const schema = `catalog_test_${randomBytes(8).toString("hex")}`;
  await pool.query(`CREATE SCHEMA "${schema}"`);
  schemas.push(schema);
  await applyPostgresMigrations({ role: "primary", schema, pool });
  await applyPostgresMigrations({ role: "primary", series: "catalog", schema, pool });
  return schema;
}

async function withClient(work) {
  const client = await pool.connect();
  try { return await work(client); } finally { client.release(); }
}

const load = (schema, envelopeText, trustedKeys = signer.trustedKeys) =>
  store.loadCatalogManifest({ pool, schema, envelopeText, trustedKeys });
const select = (schema, nowMs, trustedKeys = signer.trustedKeys) =>
  withClient((client) => reads.readCatalogSelection({ client, schema, nowMs, trustedKeys }));
const pin = (schema, mode, version, reason) =>
  withClient((client) => store.setCatalogPin({ client, schema, mode, version, reason }));

async function codeOf(work) {
  try { await work(); return "NO_ERROR"; } catch (error) { return error.code ?? error.message; }
}

async function successor(held, edit = () => {}) {
  const next = structuredClone(held);
  next.version += 1;
  next.previousVersion = held.version;
  next.previousDigest = await contract.webCryptoSha256Hex(contract.canonicalCatalogPayloadText(held));
  next.publishedAt = "2027-01-01T00:00:00Z";
  next.activateAt = "2027-01-02T00:00:00Z";
  next.projectedFromCommit = null;
  edit(next);
  next.compat.registrySha256 = await contract.webCryptoSha256Hex(JSON.stringify(contract.activeCatalogPriceCards(next)));
  return next;
}

before(async () => {
  if (skip) return;
  pool = new pg.Pool({ ...endpoint, ssl: false, max: 4, connectionTimeoutMillis: 5000 });
  const version = await pool.query("SELECT version() AS version");
  assert.match(version.rows[0].version, /^PostgreSQL 17\./u);
  vite = await createServer({ root: resolve(root, "apps/worker"), configFile: false,
    server: { middlewareMode: true }, appType: "custom", logLevel: "silent" });
  contract = await vite.ssrLoadModule("/src/catalog-manifest.ts");
  store = await vite.ssrLoadModule("/src/postgres-catalog-store.ts");
  reads = await vite.ssrLoadModule("/src/catalog-store-read.ts");
  signer = await makeSigner();
});

after(async () => {
  if (pool) {
    for (const schema of schemas) await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await pool.end();
  }
  if (vite) await vite.close();
});

test("signed anchor bootstraps without unsigned predecessors and later versions activate atomically", { skip }, async () => {
  const schema = await schemaForTest();
  const anchor = await payload(3);
  const now = Date.parse(anchor.activateAt);
  assert.equal((await select(schema, now)).source, "compiled");
  const envelope = await signer.sign(anchor);
  const receipt = await load(schema, envelope);
  assert.equal(receipt.version, 3);
  assert.equal(receipt.digest, contract.CATALOG_RELEASE_ANCHOR.digest);
  assert.equal(receipt.cardsAdded, anchor.priceCards.length);
  assert.equal((await load(schema, envelope)).status, "already_loaded");
  assert.equal((await select(schema, now)).source, "compiled", "loading leaves the signed anchor staged");
  assert.equal((await select(schema, now - 1)).source, "compiled");
  await pin(schema, "pinned", 3, "advance");
  const active = await select(schema, now);
  assert.equal(active.manifestVersion, 3);
  assert.equal(active.manifestDigest, receipt.digest);
  assert.deepEqual(active.verified.manifest.priceCards, anchor.priceCards);
  assert.equal(await codeOf(() => select(schema, now - 1)), "CATALOG_PIN_NOT_ACTIVE");
  await pin(schema, "pinned", 1, "rollback");
  const compiled = await select(schema, now);
  assert.deepEqual([compiled.source, compiled.manifestVersion, compiled.compiledReason], ["compiled", 1, "manifest_1"]);
  const compiledVersion = await withClient((client) => reads.readCatalogVersionSelection({
    client, schema, trustedKeys: signer.trustedKeys, version: 1, nowMs: now,
  }));
  assert.deepEqual([compiledVersion.loaded, compiledVersion.active], [true, true]);
  await pin(schema, "pinned", 3, "advance");

  const next = await successor(anchor, (m) => {
    m.compat.catalogVersion = "reviewed-model-catalog-synthetic-4";
    m.models.push({ id: "synthetic-next-model", label: "Synthetic Next Model", provider: "openai_codex",
      allowanceTrack: "primary", pricingStatus: "unpriced", priceModelId: null, hidden: false });
    m.display.publicHidden.push("synthetic-next-model");
  });
  const nextEnvelope = await signer.sign(next);
  const nextReceipt = await load(schema, nextEnvelope);
  assert.equal(nextReceipt.version, 4);
  assert.equal(nextReceipt.cardsAdded, 0);
  assert.equal((await select(schema, Date.parse(next.activateAt) - 1)).manifestVersion, 3);
  assert.equal((await select(schema, Date.parse(next.activateAt))).manifestVersion, 3);
  await pin(schema, "pinned", 3, "rollback");
  assert.equal((await select(schema, Date.parse(next.activateAt))).manifestVersion, 3);
  await pin(schema, "frozen", 4, "freeze");
  assert.equal(await codeOf(() => select(schema, now)), "CATALOG_PIN_NOT_ACTIVE");
  await pin(schema, "latest_verified", null, "release");
  assert.equal((await select(schema, Date.parse(next.activateAt))).source, "compiled", "legacy latest cannot activate v3+");
  await pin(schema, "pinned", 4, "advance");
  assert.equal((await select(schema, Date.parse(next.activateAt))).manifestVersion, 4);

  const guard = { manifestVersion: 3, manifestDigest: receipt.digest };
  assert.equal(await codeOf(() => withClient(async (client) => {
    await client.query("BEGIN ISOLATION LEVEL READ COMMITTED");
    try { await reads.assertCatalogPinAllowsWrite(client, schema, guard, Date.parse(next.activateAt)); }
    finally { await client.query("ROLLBACK"); }
  })), "ANALYTICS_V2_CATALOG_PIN_MOVED");
  assert.equal(await codeOf(() => withClient(async (client) => {
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ");
    try { await reads.assertCatalogPinAllowsWrite(client, schema, guard, now); }
    finally { await client.query("ROLLBACK"); }
  })), "CATALOG_STORE_ARGUMENT_INVALID");

  const rows = await pool.query(`SELECT version, previous_loaded_version FROM "${schema}".catalog_manifests ORDER BY version`);
  assert.deepEqual(rows.rows, [{ version: 3, previous_loaded_version: null }, { version: 4, previous_loaded_version: 3 }]);
  await assert.rejects(pool.query(`DELETE FROM "${schema}".catalog_manifests WHERE version=3`),
    { code: "P1005", message: "catalog_append_only" });
});

test("refuses invalid signatures, wrong anchors, broken chains, and edits without partial writes", { skip }, async () => {
  const schema = await schemaForTest();
  const anchor = await payload(3);
  const envelope = JSON.parse(await signer.sign(anchor));
  const stranger = await makeSigner("catalog-test-stranger");
  assert.equal(await codeOf(() => load(schema, JSON.stringify(envelope), stranger.trustedKeys)), "CATALOG_KEY_UNTRUSTED");
  const badSignature = { ...envelope, signature: "A".repeat(86) };
  assert.equal(await codeOf(() => load(schema, JSON.stringify(badSignature))), "CATALOG_SIGNATURE_INVALID");
  const modified = structuredClone(anchor);
  modified.models[0].label = "Incorrect Anchor";
  assert.equal(await codeOf(async () => load(schema, await signer.sign(modified))), "CATALOG_CHAIN_MISMATCH");
  const two = await payload(2);
  assert.equal(await codeOf(async () => load(schema, await signer.sign(two))), "CATALOG_VERSION_GAP");
  await load(schema, JSON.stringify(envelope));
  const broken = await successor(anchor, (m) => { m.previousDigest = "e".repeat(64); });
  assert.equal(await codeOf(async () => load(schema, await signer.sign(broken))), "CATALOG_CHAIN_MISMATCH");
  const edit = await successor(anchor, (m) => { m.priceCards[0].components[0].price.amount = "0.01"; });
  assert.equal(await codeOf(async () => load(schema, await signer.sign(edit))), "CATALOG_COMPILED_NOT_COVERED");
  const count = await pool.query(`SELECT count(*)::int AS n FROM "${schema}".catalog_manifests`);
  assert.equal(count.rows[0].n, 1);
});

test("historical v1 and v2 remain readable and may advance to the pinned v3", { skip }, async () => {
  const schema = await schemaForTest();
  for (const version of [1, 2, 3]) {
    const manifest = await payload(version);
    const receipt = await load(schema, await signer.sign(manifest));
    assert.equal(receipt.version, version);
  }
  const anchor = await payload(3);
  await pin(schema, "pinned", 3, "advance");
  const selected = await select(schema, Date.parse(anchor.activateAt));
  assert.equal(selected.manifestVersion, 3);
  const legacy = await withClient((client) => reads.readCatalogVersionSelection({
    client, schema, trustedKeys: signer.trustedKeys, version: 2, nowMs: Date.parse(anchor.activateAt),
  }));
  assert.equal(legacy.manifestVersion, 2);
  assert.equal(legacy.verified.digest, contract.CATALOG_MANIFEST_0002_DIGEST);
});

test("stored envelopes are reverified and untrusted keys fail closed", { skip }, async () => {
  const schema = await schemaForTest();
  const anchor = await payload(3);
  const signed = await signer.sign(anchor);
  await load(schema, signed);
  await pin(schema, "pinned", 3, "advance");
  const stranger = await makeSigner("catalog-test-other");
  assert.equal(await codeOf(() => select(schema, Date.parse(anchor.activateAt), stranger.trustedKeys)),
    "CATALOG_STORE_KEY_UNTRUSTED");
  const next = await successor(anchor);
  const nextEnvelope = JSON.parse(await signer.sign(next));
  nextEnvelope.signature = "A".repeat(86);
  assert.equal(await codeOf(() => load(schema, JSON.stringify(nextEnvelope))), "CATALOG_SIGNATURE_INVALID");

  // Simulate corruption in this disposable schema. Idempotent loads must
  // validate the stored row and its derived vocabulary as well as the input.
  await pool.query(`ALTER TABLE "${schema}".catalog_cards DISABLE TRIGGER catalog_cards_append_only`);
  try {
    await pool.query(`UPDATE "${schema}".catalog_cards SET card_digest = $1 WHERE card_no = 1`, ["e".repeat(64)]);
  } finally {
    await pool.query(`ALTER TABLE "${schema}".catalog_cards ENABLE TRIGGER catalog_cards_append_only`);
  }
  assert.equal(await codeOf(() => load(schema, signed)), "CATALOG_STORE_TAMPERED");
  await pool.query(`ALTER TABLE "${schema}".catalog_manifests DISABLE TRIGGER catalog_manifests_append_only`);
  try {
    await pool.query(`UPDATE "${schema}".catalog_manifests SET envelope_text = replace(envelope_text, $1, $2) WHERE version = 3`,
      [JSON.parse(signed).signature, "A".repeat(86)]);
  } finally {
    await pool.query(`ALTER TABLE "${schema}".catalog_manifests ENABLE TRIGGER catalog_manifests_append_only`);
  }
  assert.equal(await codeOf(() => select(schema, Date.parse(anchor.activateAt))), "CATALOG_STORE_TAMPERED");
  assert.equal(await codeOf(() => load(schema, signed)), "CATALOG_STORE_TAMPERED");
});

test("the original catalog store migration is additive and functions pin their search path", { skip }, async () => {
  const sql = await readFile(resolve(root, "apps/worker/postgres/migrations/primary/0070_catalog_manifest_store.sql"), "utf8");
  assert.deepEqual(classifyContractOperations(sql), []);
  const schema = await schemaForTest();
  const functions = await pool.query(`SELECT p.proname, p.proconfig FROM pg_catalog.pg_proc p
    JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = $1 AND p.proname = ANY($2) ORDER BY p.proname`, [schema,
  ["catalog_append_only", "catalog_envelope_payload_text", "catalog_manifests_continuity",
    "catalog_vocabulary_head_version"]]);
  assert.equal(functions.rows.length, 4);
  for (const row of functions.rows) {
    assert.ok(row.proconfig?.some((entry) => entry === `search_path=${schema}`
      || entry === `search_path="${schema}"` || entry.startsWith(`search_path=${schema},`)), row.proname);
  }
});

test("the signed anchor materializes exact card bytes and repeated loads preserve the projection", { skip }, async () => {
  const schema = await schemaForTest();
  const anchor = await payload(3);
  const nowMs = Date.parse(anchor.activateAt);
  const baseline = await select(schema, nowMs);
  assert.deepEqual([baseline.source, baseline.manifestVersion, baseline.manifestDigest, baseline.compiledReason],
    ["compiled", 1, null, "no_active_manifest"]);
  const envelope = await signer.sign(anchor);
  const receipt = await load(schema, envelope);
  assert.equal(receipt.status, "loaded");
  const again = await load(schema, envelope);
  assert.deepEqual([again.status, again.digest, again.cardsAdded, again.retractionsAdded],
    ["already_loaded", receipt.digest, 0, 0]);
  const cards = await pool.query(`SELECT card_id, card_digest, provider, model, service_tier, first_version
    FROM "${schema}".catalog_cards ORDER BY card_no`);
  assert.equal(cards.rows.length, anchor.priceCards.length);
  for (const [index, card] of anchor.priceCards.entries()) {
    assert.deepEqual(cards.rows[index], { card_id: card.id,
      card_digest: await contract.catalogCardDigest(card, contract.webCryptoSha256Hex),
      provider: card.provider, model: card.model, service_tier: card.service_tier, first_version: 3 });
  }
  await pin(schema, "pinned", 3, "advance");
  const selected = await select(schema, nowMs);
  const expectedCards = contract.activeCatalogPriceCards(anchor);
  const actualCards = contract.activeCatalogPriceCards(selected.verified.manifest);
  assert.deepEqual(actualCards, expectedCards);
  assert.equal(await contract.webCryptoSha256Hex(JSON.stringify(actualCards)), anchor.compat.registrySha256);
  assert.equal((await load(schema, envelope)).status, "already_loaded");
});

test("out-of-grammar tokens are refused by the loader and the vocabulary table", { skip }, async () => {
  const schema = await schemaForTest();
  const anchor = await payload(3);
  await load(schema, await signer.sign(anchor));
  for (const id of ["arn:aws:bedrock:us-east-1:123456789012:foundation-model/anthropic.claude", "m".repeat(65), "gpt 7"]) {
    const invalid = await successor(anchor, (m) => {
      m.models.push({ id, label: "Synthetic invalid model", provider: "openai_codex",
        allowanceTrack: "primary", pricingStatus: "unpriced", priceModelId: null, hidden: false });
      m.display.publicHidden.push(id);
    });
    assert.equal(await codeOf(async () => load(schema, await signer.signRaw(invalid))), "CATALOG_TOKEN_OUT_OF_GRAMMAR");
    await assert.rejects(pool.query(`INSERT INTO "${schema}".catalog_cards
      (card_id, card_digest, provider, model, service_tier, first_version) VALUES ($1, $2, 'openai', $3, 'standard', 3)`,
    ["synthetic-invalid:standard", "a".repeat(64), id]), { code: "23514" });
  }
  const rows = await pool.query(`SELECT count(*)::int AS n FROM "${schema}".catalog_manifests`);
  assert.equal(rows.rows[0].n, 1);
});

test("activation cannot move backwards in either the loader or the database", { skip }, async () => {
  const schema = await schemaForTest();
  const anchor = await payload(3);
  await load(schema, await signer.sign(anchor));
  const later = await successor(anchor);
  await load(schema, await signer.sign(later));
  const early = await successor(later, (m) => {
    m.publishedAt = "2027-01-01T12:00:00Z";
    m.activateAt = "2027-01-01T12:00:00Z";
  });
  const envelope = await signer.sign(early);
  assert.equal(await codeOf(() => load(schema, envelope)), "CATALOG_NOT_APPEND_ONLY");
  const digest = await contract.webCryptoSha256Hex(contract.canonicalCatalogPayloadText(early));
  await assert.rejects(pool.query(`INSERT INTO "${schema}".catalog_manifests
    (version, previous_version, previous_digest, digest, key_id, envelope_text, published_at, activate_at)
    VALUES ($1, $2, $3, $4, $5, $6, $7::timestamptz, $8::timestamptz)`,
  [early.version, early.previousVersion, early.previousDigest, digest, signer.trustedKeys[0].keyId, envelope,
    early.publishedAt, early.activateAt]), { code: "P1005", message: "catalog_manifests_activation_regression" });
  const together = await successor(later, (m) => { m.activateAt = later.activateAt; });
  assert.equal((await load(schema, await signer.sign(together))).status, "loaded");
  await pin(schema, "pinned", together.version, "advance");
  assert.equal(await codeOf(() => select(schema, Date.parse(together.activateAt) - 1)), "CATALOG_PIN_NOT_ACTIVE");
  assert.equal((await select(schema, Date.parse(together.activateAt))).manifestVersion, together.version);
});

test("forged vocabulary and retractions fail closed on idempotent and successor loads", { skip }, async () => {
  const schema = await schemaForTest();
  const anchor = await payload(3);
  const signed = await signer.sign(anchor);
  await load(schema, signed);
  const next = await signer.sign(await successor(anchor));
  const card = anchor.priceCards[0];
  await pool.query(`INSERT INTO "${schema}".catalog_cards
    (card_id, card_digest, provider, model, service_tier, first_version)
    VALUES ('synthetic-forged:standard', $1, 'openai', 'synthetic-forged', 'standard', 3)`, ["a".repeat(64)]);
  assert.equal(await codeOf(() => load(schema, signed)), "CATALOG_STORE_TAMPERED");
  assert.equal(await codeOf(() => load(schema, next)), "CATALOG_STORE_TAMPERED");

  const retractionSchema = await schemaForTest();
  await load(retractionSchema, signed);
  await pool.query(`INSERT INTO "${retractionSchema}".catalog_card_retractions (card_no, retracted_in, reason)
    SELECT card_no, 3, 'withdrawn' FROM "${retractionSchema}".catalog_cards WHERE card_id = $1`, [card.id]);
  assert.equal(await codeOf(() => load(retractionSchema, signed)), "CATALOG_STORE_TAMPERED");
  assert.equal(await codeOf(() => load(retractionSchema, next)), "CATALOG_STORE_TAMPERED");
  for (const statement of [
    `UPDATE "${retractionSchema}".catalog_card_retractions SET reason = reason`,
    `DELETE FROM "${retractionSchema}".catalog_card_retractions`,
    `TRUNCATE "${retractionSchema}".catalog_card_retractions`,
  ]) {
    await assert.rejects(pool.query(statement), { code: "P1005", message: "catalog_append_only" });
  }
  await assert.rejects(pool.query(`INSERT INTO "${retractionSchema}".catalog_card_retractions (card_no, retracted_in, reason)
    SELECT card_no, 2, 'withdrawn' FROM "${retractionSchema}".catalog_cards WHERE card_id = $1`, [anchor.priceCards[1].id]),
  { code: "P1005", message: "catalog_vocabulary_not_head_version" });

  const clean = await schemaForTest();
  await load(clean, signed);
  // Runtime compatibility requires a supported replacement for a retired card.
  const original = anchor.priceCards.find((c) => c.provider === "openai" && c.service_tier === "standard"
    && c.metadata.price_card_kind === undefined
    && !anchor.priceCards.some((other) => other.model === c.model && other.service_tier !== "standard"));
  assert.ok(original);
  const cleanNext = await successor(anchor, (m) => {
    const replacement = structuredClone(original);
    replacement.id = "synthetic-correction:standard";
    replacement.components[0].price.amount = "0.01";
    m.priceCards.push(replacement);
    m.retractions.push({ cardId: original.id, inVersion: 4, reason: "price_correction", supersededBy: [replacement.id] });
    m.compat.registryVersion = "synthetic-registry-4";
    m.compat.registryObservedAt = "2027-01-01T00:00:00Z";
  });
  const cleanEnvelope = await signer.sign(cleanNext);
  const receipt = await load(clean, cleanEnvelope);
  assert.equal(receipt.retractionsAdded, 1);
  await pool.query(`ALTER TABLE "${clean}".catalog_card_retractions DISABLE TRIGGER catalog_card_retractions_append_only`);
  try {
    await pool.query(`UPDATE "${clean}".catalog_card_retractions SET reason = 'superseded'`);
  } finally {
    await pool.query(`ALTER TABLE "${clean}".catalog_card_retractions ENABLE TRIGGER catalog_card_retractions_append_only`);
  }
  assert.equal(await codeOf(() => load(clean, cleanEnvelope)), "CATALOG_STORE_TAMPERED");
});

test("append-only tables and version continuity reject direct mutations and conflicts", { skip }, async () => {
  const schema = await schemaForTest();
  const anchor = await payload(3);
  const signed = await signer.sign(anchor);
  await load(schema, signed);
  await pin(schema, "pinned", 3, "advance");
  const next = await successor(anchor);
  const nextEnvelope = await signer.sign(next);
  await load(schema, nextEnvelope);
  const conflict = await successor(anchor, (m) => { m.compat.catalogVersion = "synthetic-conflicting-catalog"; });
  assert.equal(await codeOf(async () => load(schema, await signer.sign(conflict))), "CATALOG_VERSION_CONFLICT");
  const gap = await successor(next);
  const gapEnvelope = await signer.sign(gap);
  const fresh = await schemaForTest();
  await load(fresh, signed);
  assert.equal(await codeOf(() => load(fresh, gapEnvelope)), "CATALOG_VERSION_GAP");

  for (const statement of [
    `UPDATE "${schema}".catalog_manifests SET key_id = key_id WHERE version = 3`,
    `DELETE FROM "${schema}".catalog_manifests WHERE version = 4`,
    `UPDATE "${schema}".catalog_cards SET card_digest = card_digest WHERE card_no = 1`,
    `DELETE FROM "${schema}".catalog_pin_events`,
    `TRUNCATE "${schema}".catalog_cards CASCADE`,
    `TRUNCATE "${schema}".catalog_manifests CASCADE`,
  ]) {
    await assert.rejects(pool.query(statement), { code: "P1005", message: "catalog_append_only" });
  }
  await assert.rejects(pool.query(`INSERT INTO "${schema}".catalog_cards
    (card_id, card_digest, provider, model, service_tier, first_version)
    VALUES ('synthetic-old:standard', $1, 'openai', 'synthetic-old', 'standard', 3)`, ["a".repeat(64)]),
  { code: "P1005", message: "catalog_vocabulary_not_head_version" });

  const digest = await contract.webCryptoSha256Hex(contract.canonicalCatalogPayloadText(gap));
  const insert = (manifest, envelope, digest, target = schema) => pool.query(`INSERT INTO "${target}".catalog_manifests
    (version, previous_version, previous_digest, digest, key_id, envelope_text, published_at, activate_at)
    VALUES ($1, $2, $3, $4, $5, $6, $7::timestamptz, $8::timestamptz)`,
  [manifest.version, manifest.previousVersion, manifest.previousDigest, digest, signer.trustedKeys[0].keyId,
    envelope, manifest.publishedAt, manifest.activateAt]);
  await assert.rejects(insert(anchor, signed, contract.CATALOG_RELEASE_ANCHOR.digest),
    { code: "P1005", message: "catalog_manifests_version_regression" });
  await assert.rejects(insert(gap, gapEnvelope, digest, fresh),
    { code: "P1005", message: "catalog_manifests_version_gap" });
  const skipped = await successor(gap);
  const skippedEnvelope = await signer.sign(skipped);
  await assert.rejects(insert(skipped, skippedEnvelope,
    await contract.webCryptoSha256Hex(contract.canonicalCatalogPayloadText(skipped))),
  { code: "P1005", message: "catalog_manifests_version_gap" });
});

test("compiled fallback and real channel pins remain independent of synthetic signatures", { skip }, async () => {
  const bare = `catalog_test_${randomBytes(8).toString("hex")}`;
  await pool.query(`CREATE SCHEMA "${bare}"`);
  schemas.push(bare);
  const anchor = await payload(3);
  const nowMs = Date.parse(anchor.activateAt);
  const fallback = await select(bare, nowMs);
  assert.deepEqual([fallback.source, fallback.manifestVersion, fallback.manifestDigest, fallback.compiledReason],
    ["compiled", 1, null, "no_store"]);
  const schema = await schemaForTest();
  const { catalogTrustedKeys } = await vite.ssrLoadModule("/src/catalog-manifest-keys.ts");
  const production = catalogTrustedKeys("production");
  const staging = catalogTrustedKeys("staging");
  assert.ok(production.length > 0 && staging.length > 0);
  assert.ok(production.every((key) => !staging.some((other) => key.keyId === other.keyId)));
  for (const trustedKeys of [production, staging]) {
    assert.equal((await select(schema, nowMs, trustedKeys)).source, "compiled");
    assert.equal(await codeOf(async () => load(schema, await signer.sign(anchor), trustedKeys)), "CATALOG_KEY_UNTRUSTED");
  }
  const impersonator = await makeSigner(production[0].keyId);
  const forged = await impersonator.sign(anchor);
  assert.equal(await codeOf(() => load(schema, forged, production)), "CATALOG_SIGNATURE_INVALID");
  assert.equal(await codeOf(() => load(schema, forged, staging)), "CATALOG_KEY_UNTRUSTED");
  const counts = await pool.query(`SELECT count(*)::int AS n FROM "${schema}".catalog_manifests`);
  assert.equal(counts.rows[0].n, 0);
});

test("served signed prices reproduce the reviewed anchor across synthetic event boundaries", { skip }, async () => {
  const schema = await schemaForTest();
  const anchor = await payload(3);
  await load(schema, await signer.sign(anchor));
  await pin(schema, "pinned", 3, "advance");
  const selected = await select(schema, Date.parse(anchor.activateAt));
  const expected = contract.activeCatalogPriceCards(anchor);
  const actual = contract.activeCatalogPriceCards(selected.verified.manifest);
  const pricingContext = { priceEpochBasis: "event_time_when_registry_has_effective_evidence" };
  let priced = 0;
  for (const card of expected) {
    const band = card.metadata?.total_input_context_band;
    const conditions = card.components[0]?.conditions;
    const totalInputContextTokens = band === "short" ? conditions.max_total_input_tokens
      : band === "long" ? conditions.min_total_input_tokens : "1000";
    for (const day of [card.effective.from, card.effective.to, "2026-12-20"].filter(Boolean)) {
      const event = { provider: card.provider, model: card.model, apiTier: card.service_tier,
        pricedAt: `${day}T12:00:00.000Z`, totalInputContextTokens,
        components: card.provider === "openai"
          ? { inputUncachedTokens: 1234, inputCacheReadTokens: 5678, inputCacheWriteTokens: 91,
            outputTextTokens: 2345, outputReasoningTokens: 678 }
          : { inputUncachedTokens: 1234, inputCacheReadTokens: 5678, inputCacheWrite5mTokens: 91,
            inputCacheWrite1hTokens: 17, outputCombinedTokens: 3023 } };
      const reference = priceUsageEvent(event, { priceCards: expected, pricingContext });
      assert.deepEqual(priceUsageEvent(event, { priceCards: actual, pricingContext }), reference);
      if (reference.coverageStatus !== "unpriced") priced += 1;
    }
  }
  assert.ok(priced > 150, "the sweep prices real synthetic events");
});
