/**
 * Server catalog store (KM-3): the loader and the pin writer over primary
 * migration `0070_catalog_manifest_store.sql`, plus this build's compiled
 * catalog inputs. This is the OPS module: analytics, the origin and the
 * operator tools read the store only through the D2 read module imported
 * below, the one read policy (version 1 = the compiled catalog; the stored
 * version-1 row is only the chain root; a version >= 2 is re-verified on
 * every read). Module names are kept out of comments here: the import
 * ratchet counts every mention (scripts/catalog-manifest.check.mjs).
 *
 * LOADER. loadCatalogManifestInTransaction verifies BEFORE it inserts:
 *   1. the envelope signature against the code-pinned keys the composition
 *      root passes (src/catalog-manifest-keys.ts), the closed schema, the
 *      canonical payload bytes and the registry SHA reproduction;
 *   2. the compiled assertions (no plan outside the compiled roster, the
 *      assumed Fast multiplier equal to the compiled one);
 *   3. under a lock on the manifest, card and retraction tables, append-only
 *      continuity against the held head, which is itself re-verified (the
 *      database is never trusted): version 1 first and equal to the compiled
 *      baseline projection, then exactly the held version plus one, naming the
 *      held digest, never activating before it, carrying every earlier card,
 *      model, plan, speed, tier and retraction;
 *   4. under the same lock, that the derived vocabulary (catalog_cards and
 *      catalog_card_retractions) is exactly the projection of that verified
 *      head: the same card ids with the same digest, provider, model and
 *      service tier, first_version within the chain, and the same retractions.
 *      A row written outside the loader is CATALOG_STORE_TAMPERED, so the
 *      card_no vocabulary can never disagree with the signed chain.
 * Reloading an identical manifest is a no-op; a different manifest for a
 * loaded version is refused. The migration enforces the chain, activation
 * order, head-version vocabulary rows and immutability again with triggers.
 *
 * PIN. setCatalogPin appends one event to the pin log; it checks only that a
 * pinned or frozen version is loaded. Which pins an operator may set, and
 * when, is the operations facade's rule.
 *
 * There are no read APIs here: the version-1-serving reads (F1) were deleted
 * when the D2 read module replaced them, and intake prices with the compiled
 * registry (R-V1).
 *
 * Every table is schema-qualified: origin pools set no search_path.
 */

import frozenBaselineManifest from "../catalog/manifest-0001.json";
// Read the compiled reference directly. Package barrels are rebound in the
// analytics bundle and would consume the catalog before the shadow can bind it.
import { compiledPriceRegistry, compiledModelCatalog, TELEMETRY_PLAN_DISPLAY_NAMES,
  TELEMETRY_PLAN_TYPES } from "./analytics-v2/catalog-compiled-reference.js";
// The bundle's catalog binding check also verifies this compiled speed assertion.
const COMPILED_FAST_MODE_ASSUMED_MULTIPLIER = 2 as const;
import {
  CATALOG_BASELINE_DIGEST,
  CATALOG_COMPILED_PROVIDERS,
  CATALOG_SERVER_PRICING_SPEEDS,
  CatalogManifestError,
  assertCatalogCompiledAssertions,
  assertHostedCatalogAnchor,
  assertCatalogManifestSuccessor,
  assertCatalogRuntimeCompatibility,
  canonicalCatalogPayloadText,
  catalogCardDigest,
  verifyCatalogEnvelope,
  webCryptoSha256Hex,
  type CatalogDigest,
  type CatalogManifest,
  type CatalogTrustedKey,
  type CompiledCatalogInputs,
  type CompiledCatalogInputsV2,
  type PriceCard,
  type VerifiedCatalogManifest,
} from "./catalog-manifest";
import {
  CATALOG_MANIFEST_COLUMNS,
  CATALOG_PIN_MODES,
  CATALOG_PIN_REASONS,
  CATALOG_STORE_LOCK_TIMEOUT_MILLISECONDS,
  CATALOG_STORE_STATEMENT_TIMEOUT_MILLISECONDS,
  assertCatalogStoreClient,
  catalogStoreError,
  catalogStoreTables,
  preserveCatalogStoreError,
  verifyStoredCatalogRow,
  type CatalogManifestRow,
  type CatalogPin,
  type CatalogPinMode,
  type CatalogPinReason,
  type CatalogStoreTableNames,
} from "./catalog-store-read";
import {
  withPostgresTransaction,
  type PostgresClient,
  type PostgresPool,
} from "./postgres-client";

// ---------------------------------------------------------------------------
// The compiled baseline
// ---------------------------------------------------------------------------

/**
 * The compiled kernel's cards and models match the current workspace data.
 * The plan list here is the signed transport vocabulary from that kernel,
 * which is a subset of the current wire's plan IDs. The shared runtime
 * contract independently checks the exact signed transport roster.
 */
export const COMPILED_CATALOG_INPUTS: Readonly<CompiledCatalogInputsV2> = Object.freeze({
  priceCards: compiledPriceRegistry.APP_OFFICIAL_PRICE_CARDS as unknown as readonly PriceCard[],
  registryVersion: compiledPriceRegistry.APP_PRICE_REGISTRY_MANIFEST.version,
  registrySha256: compiledPriceRegistry.APP_PRICE_REGISTRY_MANIFEST.sha256,
  registryObservedAt: compiledPriceRegistry.APP_PRICE_REGISTRY_MANIFEST.observedAt,
  modelCatalog: compiledModelCatalog.REVIEWED_MODEL_CATALOG as unknown as CompiledCatalogInputs["modelCatalog"],
  modelCatalogVersion: compiledModelCatalog.REVIEWED_MODEL_CATALOG_VERSION,
  planTypes: TELEMETRY_PLAN_TYPES,
  planDisplayNames: TELEMETRY_PLAN_DISPLAY_NAMES as Readonly<Record<string, string>>,
  fastModeAssumedMultiplier: COMPILED_FAST_MODE_ASSUMED_MULTIPLIER,
  speeds: CATALOG_SERVER_PRICING_SPEEDS,
  providers: CATALOG_COMPILED_PROVIDERS,
  registryHistoricalDefault: compiledPriceRegistry.APP_PRICE_REGISTRY_MANIFEST.historicalDefault,
  registrySources: compiledPriceRegistry.APP_PRICE_REGISTRY_MANIFEST.sources as unknown as CompiledCatalogInputsV2["registrySources"],
});

/** Immutable cutover manifest 1; new compiled contracts never relabel it. */
export function compiledBaselineCatalogManifest(): CatalogManifest {
  return JSON.parse(JSON.stringify(frozenBaselineManifest)) as CatalogManifest;
}

/** sha256 of the immutable cutover manifest, always CATALOG_BASELINE_DIGEST. */
export async function compiledBaselineDigest(): Promise<string> {
  return webCryptoSha256Hex(canonicalCatalogPayloadText(compiledBaselineCatalogManifest()));
}

// ---------------------------------------------------------------------------
// Vocabulary
// ---------------------------------------------------------------------------

interface CardRow {
  card_no: number;
  card_id: string;
  card_digest: string;
  provider: string;
  model: string;
  service_tier: string;
  first_version: number;
}

interface RetractionRow {
  card_id: string;
  retracted_in: number;
  reason: string;
}

/**
 * The derived vocabulary must be exactly the projection of the verified head
 * (the database is never trusted, and the runtime role can INSERT):
 * - with no head, both tables are empty;
 * - otherwise catalog_cards holds exactly the head's card ids (every earlier
 *   card is carried, so the head names every card ever loaded), each with the
 *   head card's digest, provider, model and service tier, and a first_version
 *   inside the chain (1 to the head version) that never decreases in card_no
 *   order, which is load order;
 * - catalog_card_retractions holds exactly the head's retractions, each with
 *   its retracted_in version and reason.
 * Any other row is CATALOG_STORE_TAMPERED. Run at every load under the
 * loader's lock, this keeps first_version exact by induction: a row can only
 * be written under the head version (the migration's trigger), and a row
 * written outside the loader is extra at the next load.
 * Returns the known card ids.
 */
async function assertVocabularyIsHeadProjection(
  client: PostgresClient,
  sql: CatalogStoreTableNames,
  held: VerifiedCatalogManifest | null,
  digest: CatalogDigest,
): Promise<Set<string>> {
  const cards = await client.query<CardRow>(
    `SELECT card_no, card_id, card_digest, provider, model, service_tier, first_version
     FROM ${sql.cards} ORDER BY card_no`);
  const retractions = await client.query<RetractionRow>(
    `SELECT card.card_id, retraction.retracted_in, retraction.reason
     FROM ${sql.retractions} AS retraction JOIN ${sql.cards} AS card USING (card_no)`);
  const retractionCount = await client.query<{ count: number }>(
    `SELECT count(*)::integer AS count FROM ${sql.retractions}`);
  if (held === null) {
    if (cards.rows.length !== 0 || Number(retractionCount.rows[0]?.count) !== 0) catalogStoreError("CATALOG_STORE_TAMPERED");
    return new Set();
  }
  const { manifest } = held;
  if (cards.rows.length !== manifest.priceCards.length) catalogStoreError("CATALOG_STORE_TAMPERED");
  const headCards = new Map(manifest.priceCards.map((card) => [card.id, card]));
  let previousFirstVersion = 1;
  for (const row of cards.rows) {
    const card = headCards.get(row.card_id);
    const firstVersion = Number(row.first_version);
    if (card === undefined
        || row.card_digest !== await catalogCardDigest(card, digest)
        || row.provider !== card.provider
        || row.model !== card.model
        || row.service_tier !== card.service_tier
        || !Number.isSafeInteger(firstVersion)
        || firstVersion < previousFirstVersion
        || firstVersion > held.version) {
      catalogStoreError("CATALOG_STORE_TAMPERED");
    }
    previousFirstVersion = firstVersion;
  }
  // card_id is UNIQUE and the counts match, so the id sets are equal.
  const headRetractions = new Map(manifest.retractions.map((entry) => [entry.cardId, entry]));
  if (Number(retractionCount.rows[0]?.count) !== manifest.retractions.length
      || retractions.rows.length !== manifest.retractions.length) {
    catalogStoreError("CATALOG_STORE_TAMPERED");
  }
  for (const row of retractions.rows) {
    const entry = headRetractions.get(row.card_id);
    if (entry === undefined || Number(row.retracted_in) !== entry.inVersion || row.reason !== entry.reason) {
      catalogStoreError("CATALOG_STORE_TAMPERED");
    }
  }
  return new Set(headCards.keys());
}

// ---------------------------------------------------------------------------
// Loader
// ---------------------------------------------------------------------------

export interface CatalogLoadReceipt {
  status: "loaded" | "already_loaded";
  version: number;
  digest: string;
  keyId: string;
  cardsAdded: number;
  retractionsAdded: number;
}

/**
 * Verify and insert one envelope inside the caller's transaction. Refusals
 * are CatalogManifestError (signature, schema, grammar, continuity) or
 * CatalogStoreError (baseline, conflict); nothing is inserted on refusal.
 */
export async function loadCatalogManifestInTransaction({
  client,
  schema,
  envelopeText,
  trustedKeys,
  digest = webCryptoSha256Hex,
}: {
  client: PostgresClient;
  schema: string;
  envelopeText: string;
  trustedKeys: readonly CatalogTrustedKey[];
  digest?: CatalogDigest;
}): Promise<CatalogLoadReceipt> {
  assertCatalogStoreClient(client);
  const sql = catalogStoreTables(schema);
  const candidate = await verifyCatalogEnvelope(envelopeText, { trustedKeys, digest });
  assertHostedCatalogAnchor(candidate);
  assertCatalogCompiledAssertions(candidate.manifest, COMPILED_CATALOG_INPUTS);
  if (candidate.version >= 3) assertCatalogRuntimeCompatibility(candidate.manifest, COMPILED_CATALOG_INPUTS);

  // One lock over the chain and its derived vocabulary: SHARE ROW EXCLUSIVE
  // conflicts with every INSERT, so no row can appear between the checks
  // below and the appends.
  await client.query(
    `LOCK TABLE ${sql.manifests}, ${sql.cards}, ${sql.retractions} IN SHARE ROW EXCLUSIVE MODE`);
  const existing = await client.query<CatalogManifestRow>(
    `SELECT ${CATALOG_MANIFEST_COLUMNS} FROM ${sql.manifests} WHERE version = $1`, [candidate.version]);
  const receiptFor = (status: CatalogLoadReceipt["status"], cardsAdded = 0, retractionsAdded = 0) => ({
    status, version: candidate.version, digest: candidate.digest, keyId: candidate.keyId, cardsAdded,
    retractionsAdded,
  });
  if (existing.rows.length === 1) {
    if (existing.rows[0]!.digest !== candidate.digest) return catalogStoreError("CATALOG_VERSION_CONFLICT");
    // Idempotency is only a success when the stored envelope and its derived
    // vocabulary still agree with the signed chain.
    await verifyStoredCatalogRow(existing.rows[0]!, trustedKeys, digest);
    const current = await client.query<CatalogManifestRow>(
      `SELECT ${CATALOG_MANIFEST_COLUMNS} FROM ${sql.manifests} ORDER BY version DESC LIMIT 1`);
    const head = current.rows[0];
    if (head === undefined) return catalogStoreError("CATALOG_STORE_TAMPERED");
    const verifiedHead = await verifyStoredCatalogRow(head, trustedKeys, digest);
    await assertVocabularyIsHeadProjection(client, sql, verifiedHead, digest);
    return receiptFor("already_loaded");
  }
  const head = await client.query<CatalogManifestRow>(
    `SELECT ${CATALOG_MANIFEST_COLUMNS} FROM ${sql.manifests} ORDER BY version DESC LIMIT 1`);
  let held: VerifiedCatalogManifest | null = null;
  if (head.rows.length === 0) {
    if (candidate.version !== 1 && candidate.version !== 3) {
      throw new CatalogManifestError("CATALOG_VERSION_GAP", "version");
    }
    if (candidate.version === 1 && candidate.digest !== CATALOG_BASELINE_DIGEST) {
      catalogStoreError("CATALOG_BASELINE_MISMATCH");
    }
  } else {
    held = await verifyStoredCatalogRow(head.rows[0]!, trustedKeys, digest);
    await assertCatalogManifestSuccessor({
      held: held.manifest, heldDigest: held.digest, next: candidate.manifest, digest,
    });
  }
  const knownIds = await assertVocabularyIsHeadProjection(client, sql, held, digest);

  const manifest = candidate.manifest;
  await client.query(
    `INSERT INTO ${sql.manifests} (version, previous_version, previous_digest, digest, key_id, envelope_text,
       published_at, activate_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7::timestamptz, $8::timestamptz)`,
    [manifest.version, manifest.previousVersion, manifest.previousDigest, candidate.digest, candidate.keyId,
      envelopeText, manifest.publishedAt, manifest.activateAt],
  );

  let cardsAdded = 0;
  for (const card of manifest.priceCards) {
    if (knownIds.has(card.id)) continue;
    await client.query(
      `INSERT INTO ${sql.cards} (card_id, card_digest, provider, model, service_tier, first_version)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [card.id, await catalogCardDigest(card, digest), card.provider, card.model, card.service_tier,
        manifest.version],
    );
    cardsAdded += 1;
  }
  let retractionsAdded = 0;
  for (const retraction of manifest.retractions) {
    if (retraction.inVersion !== manifest.version) continue;
    const inserted = await client.query(
      `INSERT INTO ${sql.retractions} (card_no, retracted_in, reason)
       SELECT card_no, $2, $3 FROM ${sql.cards} WHERE card_id = $1`,
      [retraction.cardId, manifest.version, retraction.reason],
    );
    // The validator guarantees the card is in the manifest, and the vocabulary
    // check and the inserts above guarantee its row: anything else is a fault.
    if (inserted.rowCount !== 1) catalogStoreError("CATALOG_STORE_TAMPERED");
    retractionsAdded += 1;
  }
  return receiptFor("loaded", cardsAdded, retractionsAdded);
}

/** loadCatalogManifestInTransaction in a bounded transaction of its own. */
export async function loadCatalogManifest(options: {
  pool: PostgresPool;
  schema: string;
  envelopeText: string;
  trustedKeys: readonly CatalogTrustedKey[];
  digest?: CatalogDigest;
}): Promise<CatalogLoadReceipt> {
  const { pool, ...rest } = options;
  catalogStoreTables(rest.schema);
  return withPostgresTransaction(pool, (client) => loadCatalogManifestInTransaction({ client, ...rest }), {
    operation: "catalog_manifest.load",
    statementTimeoutMilliseconds: CATALOG_STORE_STATEMENT_TIMEOUT_MILLISECONDS,
    lockTimeoutMilliseconds: CATALOG_STORE_LOCK_TIMEOUT_MILLISECONDS,
    preserveSafeError: preserveCatalogStoreError,
  });
}

// ---------------------------------------------------------------------------
// Pin
// ---------------------------------------------------------------------------

/** Append a pin event. pinned/frozen must name a loaded version. */
export async function setCatalogPin({ client, schema, mode, version, reason }: {
  client: PostgresClient;
  schema: string;
  mode: CatalogPinMode;
  version: number | null;
  reason: CatalogPinReason;
}): Promise<CatalogPin> {
  assertCatalogStoreClient(client);
  const sql = catalogStoreTables(schema);
  if (!CATALOG_PIN_MODES.includes(mode) || !CATALOG_PIN_REASONS.includes(reason)
      || (mode === "latest_verified") !== (version === null)
      || (version !== null && (!Number.isSafeInteger(version) || version < 1))) {
    catalogStoreError("CATALOG_STORE_ARGUMENT_INVALID");
  }
  // Version 1 is the compiled catalog even when the signed v3 anchor was
  // bootstrapped without storing the historical v1 row.
  if (version !== null && version !== 1) {
    const loaded = await client.query(`SELECT 1 FROM ${sql.manifests} WHERE version = $1`, [version]);
    if (loaded.rows.length !== 1) catalogStoreError("CATALOG_PIN_VERSION_UNKNOWN");
  }
  await client.query(`INSERT INTO ${sql.pinEvents} (mode, version, reason) VALUES ($1, $2, $3)`,
    [mode, version, reason]);
  return { mode, version };
}
