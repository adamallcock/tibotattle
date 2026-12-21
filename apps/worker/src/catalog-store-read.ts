/**
 * The catalog store's one D2 read policy and its one write-time guard (S-OPS
 * A over primary migration `0070_catalog_manifest_store.sql`).
 *
 * D2. `manifest_version` 1 names the catalog COMPILED with the kernel; the
 * stored version-1 row is only the chain root. It is never parsed, served or
 * bound: a resolved version 1 is checked by its `digest` column alone, which
 * the table binds to the payload bytes by a CHECK and which no row can change
 * (append-only), so "digest = CATALOG_BASELINE_DIGEST" proves the row is the
 * baseline without reading it. A resolved version 2 or above is re-verified
 * in full (signature against the caller's pins, closed schema, registry SHA)
 * on every read. No branch falls back on a fault: a tampered row, a key no
 * longer pinned, a schema this build does not read or a pin on a version not
 * active yet is refused, never replaced by the compiled catalog.
 *
 * Resolution, in this order (resolveSelectionRow): no tables -> compiled
 * (`no_store`); the newest pin event, or the compiled version-1 pin;
 * `latest_verified` -> the highest active legacy version below 3, none ->
 * compiled (`no_active_manifest`); newer versions require an explicit pin.
 * `pinned`/`frozen` ->
 * exactly that version, missing -> CATALOG_STORE_TAMPERED, not active ->
 * CATALOG_PIN_NOT_ACTIVE; version 1 -> compiled (`manifest_1`) after the
 * digest check; version >= 2 -> the re-verified envelope.
 *
 * BOOTSTRAP READS, never request-path reads: a selection of version >= 2
 * fetches and re-verifies a full envelope (about 0.6 MB). Call once per run,
 * or once per pin re-read interval in a long-running process that keeps the
 * result in memory. readCatalogSelectionIdentity reads columns only and is
 * the cheap key for "did the effective selection change".
 *
 * WRITE GUARD. assertCatalogPinAllowsWrite is the single write-time rule
 * (S-PRICE D-S7): inside the writer's own READ COMMITTED transaction it takes
 * `LOCK TABLE catalog_manifests, catalog_pin_events IN SHARE MODE` (held to
 * commit, so no pin event and no load can land before the write commits),
 * re-resolves the pin at the run's clock with the rules above and refuses
 * ANALYTICS_V2_CATALOG_PIN_MOVED unless the resolution is still the version
 * the writer bound, and, for a bound version >= 2, ANALYTICS_V2_CATALOG_STORE_
 * TAMPERED when the stored digest differs from the bound one. It runs for
 * every writer and every version, version 1 included. Its only caller is the
 * analytics write-identity plumbing; it never parses an envelope.
 *
 * READ COMMITTED ONLY. The re-resolution is sound only because each statement
 * after the lock is granted takes a fresh snapshot and so sees every pin event
 * and load committed before the grant. Under REPEATABLE READ or SERIALIZABLE
 * the transaction snapshot is fixed by the first snapshot-taking statement,
 * which can precede the lock (any earlier read of the writer, or the guard's
 * own table probe), so a pin committed in between would stay invisible and a
 * stale writer would pass. The guard therefore reads `transaction_isolation`
 * first (SHOW takes no snapshot) and refuses CATALOG_STORE_ARGUMENT_INVALID
 * in any other isolation, before it reads or locks anything.
 *
 * PRE-BIND. This module is evaluated before a manifest is bound into the
 * analytics kernels, so it must reach no workspace package: it imports only
 * ./catalog-manifest and ./postgres-client (both import-free) and a type from
 * ./catalog-manifest-keys (T-READ-PURE in scripts/catalog-manifest.check.mjs).
 * Runtime importers are reviewed file by file (RT1, same check).
 *
 * Every table is schema-qualified: origin pools set no search_path.
 */

import {
  CATALOG_BASELINE_DIGEST,
  CATALOG_MAX_VERSION,
  CatalogManifestError,
  assertHostedCatalogAnchor,
  verifyCatalogEnvelope,
  webCryptoSha256Hex,
  type CatalogDigest,
  type CatalogTrustedKey,
  type VerifiedCatalogManifest,
} from "./catalog-manifest";
import type { CatalogKeyChannel } from "./catalog-manifest-keys";
import {
  quotePostgresIdentifier,
  withPostgresRead,
  type PostgresClient,
  type PostgresPool,
} from "./postgres-client";

export const CATALOG_STORE_TABLES = Object.freeze({
  manifests: "catalog_manifests",
  cards: "catalog_cards",
  retractions: "catalog_card_retractions",
  pinEvents: "catalog_pin_events",
} as const);

export const CATALOG_PIN_MODES = Object.freeze(["latest_verified", "pinned", "frozen"] as const);
export type CatalogPinMode = (typeof CATALOG_PIN_MODES)[number];
export const CATALOG_PIN_REASONS = Object.freeze(["advance", "rollback", "staging", "freeze", "release"] as const);
export type CatalogPinReason = (typeof CATALOG_PIN_REASONS)[number];

export const CATALOG_STORE_ERROR_CODES = Object.freeze([
  "CATALOG_STORE_ARGUMENT_INVALID",
  "CATALOG_STORE_UNAVAILABLE",
  "CATALOG_STORE_TAMPERED",
  "CATALOG_STORE_KEY_UNTRUSTED",
  "CATALOG_BASELINE_MISMATCH",
  "CATALOG_VERSION_CONFLICT",
  "CATALOG_PIN_VERSION_UNKNOWN",
  "CATALOG_PIN_NOT_ACTIVE",
  "CATALOG_FROZEN_PIN_MISMATCH",
  // Append-only. A stored row whose payload schema this build does not read
  // (a newer image loaded it): fail-closed like tampering, without the false
  // tampering alarm.
  "CATALOG_STORE_SCHEMA_UNSUPPORTED",
  // An explicit version selection (shadow, pin and load plans) names a
  // version >= 2 that is not loaded.
  "CATALOG_STORE_VERSION_UNKNOWN",
] as const);
export type CatalogStoreErrorCode = (typeof CATALOG_STORE_ERROR_CODES)[number];

export class CatalogStoreError extends Error {
  readonly code: CatalogStoreErrorCode;

  constructor(code: CatalogStoreErrorCode) {
    super(code);
    this.name = "CatalogStoreError";
    this.code = code;
  }
}

export interface CatalogPin {
  mode: CatalogPinMode;
  version: number | null;
}

export const CATALOG_STORE_STATEMENT_TIMEOUT_MILLISECONDS = 30_000;
export const CATALOG_STORE_LOCK_TIMEOUT_MILLISECONDS = 5_000;

export function catalogStoreError(code: CatalogStoreErrorCode): never {
  throw new CatalogStoreError(code);
}

// ---------------------------------------------------------------------------
// Shared internals (the store module imports these back)
// ---------------------------------------------------------------------------

export interface CatalogStoreTableNames {
  readonly manifests: string;
  readonly cards: string;
  readonly retractions: string;
  readonly pinEvents: string;
  /** The text to_regclass resolves to decide whether the store exists. */
  readonly regclass: string;
}

/** The schema-qualified table names; an invalid schema is CATALOG_STORE_ARGUMENT_INVALID. */
export function catalogStoreTables(schema: string): CatalogStoreTableNames {
  let quoted: string;
  try {
    quoted = quotePostgresIdentifier(schema);
  } catch {
    return catalogStoreError("CATALOG_STORE_ARGUMENT_INVALID");
  }
  return Object.freeze({
    manifests: `${quoted}.${CATALOG_STORE_TABLES.manifests}`,
    cards: `${quoted}.${CATALOG_STORE_TABLES.cards}`,
    retractions: `${quoted}.${CATALOG_STORE_TABLES.retractions}`,
    pinEvents: `${quoted}.${CATALOG_STORE_TABLES.pinEvents}`,
    regclass: `${quoted}.${CATALOG_STORE_TABLES.manifests}`,
  });
}

export function assertCatalogStoreClient(client: unknown): asserts client is PostgresClient {
  if (client === null || typeof client !== "object" || typeof (client as PostgresClient).query !== "function") {
    catalogStoreError("CATALOG_STORE_ARGUMENT_INVALID");
  }
}

export function assertCatalogStoreNow(nowMs: unknown): asserts nowMs is number {
  if (typeof nowMs !== "number" || !Number.isSafeInteger(nowMs) || nowMs < 0) {
    catalogStoreError("CATALOG_STORE_ARGUMENT_INVALID");
  }
}

/** The closed catalog errors a bounded transaction may pass through unchanged. */
export function preserveCatalogStoreError(error: unknown): Error | null {
  return error instanceof CatalogManifestError || error instanceof CatalogStoreError ? error : null;
}

export interface CatalogManifestRow {
  version: number;
  digest: string;
  key_id: string;
  envelope_text: string;
  activate_at: Date | string;
}

export const CATALOG_MANIFEST_COLUMNS = "version, digest, key_id, envelope_text, activate_at";

/**
 * Re-verify a stored row; any disagreement is tampering, never a fallback. A
 * row naming a key that is not pinned is reported separately
 * (CATALOG_STORE_KEY_UNTRUSTED) and refused the same way: usually a key
 * rotated out of the pins, though a row written outside the loader can name
 * any key, so the code never proves the row genuine. A validly signed row of
 * a payload schema this build does not read is CATALOG_STORE_SCHEMA_UNSUPPORTED.
 */
export async function verifyStoredCatalogRow(
  row: CatalogManifestRow,
  trustedKeys: readonly CatalogTrustedKey[],
  digest: CatalogDigest,
): Promise<VerifiedCatalogManifest> {
  let verified: VerifiedCatalogManifest;
  try {
    verified = await verifyCatalogEnvelope(row.envelope_text, { trustedKeys, digest });
    assertHostedCatalogAnchor(verified);
  } catch (error) {
    if (error instanceof CatalogManifestError && error.code === "CATALOG_KEY_UNTRUSTED") {
      return catalogStoreError("CATALOG_STORE_KEY_UNTRUSTED");
    }
    if (error instanceof CatalogManifestError && error.code === "CATALOG_SCHEMA_VERSION_UNSUPPORTED") {
      return catalogStoreError("CATALOG_STORE_SCHEMA_UNSUPPORTED");
    }
    // The caller's pinned-key list is malformed: a configuration error, not a table fault.
    if (error instanceof CatalogManifestError && error.code === "CATALOG_TRUSTED_KEYS_INVALID") {
      return catalogStoreError("CATALOG_STORE_ARGUMENT_INVALID");
    }
    return catalogStoreError("CATALOG_STORE_TAMPERED");
  }
  if (verified.version !== Number(row.version) || verified.digest !== row.digest || verified.keyId !== row.key_id) {
    catalogStoreError("CATALOG_STORE_TAMPERED");
  }
  return verified;
}

function isoInstant(value: Date | string): string {
  const instant = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(instant.getTime())) catalogStoreError("CATALOG_STORE_TAMPERED");
  return instant.toISOString();
}

function validVersion(version: unknown): version is number {
  return typeof version === "number" && Number.isSafeInteger(version) && version >= 1 && version <= CATALOG_MAX_VERSION;
}

// ---------------------------------------------------------------------------
// D2 selection
// ---------------------------------------------------------------------------

/** D2: manifest_version 1 names the catalog compiled with the kernel; the stored v1 row is only the chain root. */
export const CATALOG_COMPILED_MANIFEST_VERSION = 1 as const;
export type CatalogCompiledReason = "no_store" | "no_active_manifest" | "manifest_1";
/** The deployment a caller acts for; null is a local or test target. */
export type CatalogOpsTarget = "production" | "staging" | null;

const KEY_CHANNELS: readonly CatalogKeyChannel[] = Object.freeze(["production", "staging"]);

/**
 * The key channel for a target: production -> "production", staging ->
 * "staging" (a different `requested` channel is CATALOG_STORE_ARGUMENT_INVALID),
 * no target -> `requested`, else "staging".
 */
export function catalogKeyChannelForTarget(target: CatalogOpsTarget, requested?: CatalogKeyChannel): CatalogKeyChannel {
  if (requested !== undefined && !KEY_CHANNELS.includes(requested)) catalogStoreError("CATALOG_STORE_ARGUMENT_INVALID");
  if (target === null) return requested ?? "staging";
  if (target !== "production" && target !== "staging") return catalogStoreError("CATALOG_STORE_ARGUMENT_INVALID");
  if (requested !== undefined && requested !== target) catalogStoreError("CATALOG_STORE_ARGUMENT_INVALID");
  return target;
}

export interface CatalogSelectionIdentity {
  readonly tablesPresent: boolean;
  /** null: no pin event (the implicit compiled pin) or no tables. */
  readonly pinEventNo: number | null;
  readonly pin: Readonly<CatalogPin>;
  /** The stored version the pin resolves to; null when none. */
  readonly resolvedVersion: number | null;
  /** The D2 effective version: 1 when resolvedVersion is null or 1. */
  readonly manifestVersion: number;
  /** null iff manifestVersion === 1. */
  readonly manifestDigest: string | null;
  /** null iff manifestVersion >= 2. */
  readonly compiledReason: CatalogCompiledReason | null;
}

export interface CatalogSelection extends CatalogSelectionIdentity {
  readonly source: "compiled" | "manifest";
  /** Non-null iff source === "manifest". */
  readonly verified: VerifiedCatalogManifest | null;
  /** manifest.compat.registrySha256; null when compiled (each consumer takes the compiled one from its own authority). */
  readonly registrySha256: string | null;
}

export interface CatalogVersionSelection extends CatalogSelection {
  /** The stored row exists (always true for >= 2). */
  readonly loaded: boolean;
  /** activate_at <= now (true for version 1). */
  readonly active: boolean;
}

interface PinRow {
  event_no: number | string;
  mode: CatalogPinMode;
  version: number | null;
}

interface StoredPin {
  eventNo: number | null;
  pin: Readonly<CatalogPin>;
}

const IMPLICIT_PIN: Readonly<CatalogPin> = Object.freeze({ mode: "pinned", version: 1 });

async function tablesPresent(client: PostgresClient, sql: CatalogStoreTableNames): Promise<boolean> {
  const present = await client.query<{ present: boolean }>(
    "SELECT pg_catalog.to_regclass($1) IS NOT NULL AS present", [sql.regclass]);
  return present.rows[0]?.present === true;
}

async function readStoredPin(client: PostgresClient, sql: CatalogStoreTableNames): Promise<StoredPin> {
  const pin = await client.query<PinRow>(
    `SELECT event_no, mode, version FROM ${sql.pinEvents} ORDER BY event_no DESC LIMIT 1`);
  const row = pin.rows[0];
  if (row === undefined) return { eventNo: null, pin: IMPLICIT_PIN };
  const eventNo = Number(row.event_no);
  const version = row.version === null ? null : Number(row.version);
  if (!Number.isSafeInteger(eventNo) || !CATALOG_PIN_MODES.includes(row.mode)
      || (row.mode === "latest_verified") !== (version === null)) {
    catalogStoreError("CATALOG_STORE_TAMPERED");
  }
  return { eventNo, pin: Object.freeze({ mode: row.mode, version }) };
}

interface IdentityRow {
  version: number;
  digest: string;
  activate_at: Date | string;
  active: boolean;
}

/** The row the pin resolves to (columns only), or null when nothing is active under latest_verified. */
async function resolveSelectionRow(client: PostgresClient, sql: CatalogStoreTableNames, pin: Readonly<CatalogPin>,
  nowMs: number, implicit: boolean): Promise<IdentityRow | null> {
  // The compiled catalog is available before any signed row exists. Loading a
  // signed anchor must leave it staged until an operator explicitly pins it.
  if (implicit) return null;
  const now = new Date(nowMs).toISOString();
  if (pin.mode === "latest_verified") {
    const rows = await client.query<IdentityRow>(
      `SELECT version, digest, activate_at, true AS active FROM ${sql.manifests}
       WHERE version < 3 AND activate_at <= $1::timestamptz ORDER BY version DESC LIMIT 1`, [now]);
    return rows.rows[0] ?? null;
  }
  const rows = await client.query<IdentityRow>(
    `SELECT version, digest, activate_at, activate_at <= $2::timestamptz AS active FROM ${sql.manifests}
     WHERE version = $1`, [pin.version, now]);
  if (pin.version === 1 && rows.rows.length === 0) return null;
  // The pin log's foreign key makes a missing row impossible: anything else is a fault.
  if (rows.rows.length !== 1) catalogStoreError("CATALOG_STORE_TAMPERED");
  if (rows.rows[0]!.active !== true) catalogStoreError("CATALOG_PIN_NOT_ACTIVE");
  return rows.rows[0]!;
}

/** Rule 5: a stored version 1 is the baseline by its digest column, never by parsing it. */
function assertBaselineRow(row: { version: number; digest: string }): void {
  if (Number(row.version) === CATALOG_COMPILED_MANIFEST_VERSION && row.digest !== CATALOG_BASELINE_DIGEST) {
    catalogStoreError("CATALOG_STORE_TAMPERED");
  }
}

function compiledIdentity(present: boolean, stored: StoredPin, resolvedVersion: number | null,
  compiledReason: CatalogCompiledReason): CatalogSelectionIdentity {
  return Object.freeze({
    tablesPresent: present,
    pinEventNo: stored.eventNo,
    pin: stored.pin,
    resolvedVersion,
    manifestVersion: CATALOG_COMPILED_MANIFEST_VERSION,
    manifestDigest: null,
    compiledReason,
  });
}

interface ResolvedIdentity {
  identity: CatalogSelectionIdentity;
  sql: CatalogStoreTableNames | null;
}

async function resolveIdentity(client: PostgresClient, schema: string, nowMs: number): Promise<ResolvedIdentity> {
  assertCatalogStoreClient(client);
  assertCatalogStoreNow(nowMs);
  const sql = catalogStoreTables(schema);
  if (!await tablesPresent(client, sql)) {
    return { identity: compiledIdentity(false, { eventNo: null, pin: IMPLICIT_PIN }, null, "no_store"), sql: null };
  }
  const stored = await readStoredPin(client, sql);
  const row = await resolveSelectionRow(client, sql, stored.pin, nowMs, stored.eventNo === null);
  if (row === null) {
    const compiledPin = stored.eventNo !== null && stored.pin.version === 1;
    return { identity: compiledIdentity(true, stored, compiledPin ? 1 : null,
      compiledPin ? "manifest_1" : "no_active_manifest"), sql };
  }
  assertBaselineRow(row);
  const version = Number(row.version);
  if (version === CATALOG_COMPILED_MANIFEST_VERSION) {
    return { identity: compiledIdentity(true, stored, version, "manifest_1"), sql };
  }
  return {
    identity: Object.freeze({
      tablesPresent: true,
      pinEventNo: stored.eventNo,
      pin: stored.pin,
      resolvedVersion: version,
      manifestVersion: version,
      manifestDigest: row.digest,
      compiledReason: null,
    }),
    sql,
  };
}

/** Cheap: the pin row and the (version, digest, activate_at) columns; never parses an envelope. */
export async function readCatalogSelectionIdentity({ client, schema, nowMs }: {
  client: PostgresClient;
  schema: string;
  nowMs: number;
}): Promise<CatalogSelectionIdentity> {
  return (await resolveIdentity(client, schema, nowMs)).identity;
}

async function readManifestRow(client: PostgresClient, sql: CatalogStoreTableNames,
  version: number): Promise<CatalogManifestRow | null> {
  const rows = await client.query<CatalogManifestRow>(
    `SELECT ${CATALOG_MANIFEST_COLUMNS} FROM ${sql.manifests} WHERE version = $1`, [version]);
  return rows.rows[0] ?? null;
}

function compiledSelection(identity: CatalogSelectionIdentity): CatalogSelection {
  return Object.freeze({ ...identity, source: "compiled", verified: null, registrySha256: null });
}

function manifestSelection(identity: CatalogSelectionIdentity, verified: VerifiedCatalogManifest): CatalogSelection {
  return Object.freeze({
    ...identity,
    source: "manifest",
    verified,
    registrySha256: verified.manifest.compat.registrySha256,
  });
}

/** The effective selection under the pin; re-verifies the envelope only for a resolved version >= 2. */
export async function readCatalogSelection({ client, schema, trustedKeys, nowMs, digest = webCryptoSha256Hex }: {
  client: PostgresClient;
  schema: string;
  trustedKeys: readonly CatalogTrustedKey[];
  nowMs: number;
  digest?: CatalogDigest;
}): Promise<CatalogSelection> {
  const { identity, sql } = await resolveIdentity(client, schema, nowMs);
  if (identity.compiledReason !== null || sql === null) return compiledSelection(identity);
  const row = await readManifestRow(client, sql, identity.manifestVersion);
  // Rows are append-only: the row resolved a statement ago is still there.
  if (row === null || row.digest !== identity.manifestDigest) catalogStoreError("CATALOG_STORE_TAMPERED");
  return manifestSelection(identity, await verifyStoredCatalogRow(row, trustedKeys, digest));
}

/**
 * An explicit version, ignoring the pin (shadow, pin and load plans). Version
 * 1 is the compiled catalog (loaded or not; the digest rule applies when
 * loaded). A version >= 2 that is not loaded is CATALOG_STORE_VERSION_UNKNOWN;
 * otherwise it is re-verified. Activation is reported, never refused. The
 * identity fields describe the version selected; `pin` and `pinEventNo` are
 * the current pin, for information.
 */
export async function readCatalogVersionSelection({
  client, schema, trustedKeys, version, nowMs, digest = webCryptoSha256Hex,
}: {
  client: PostgresClient;
  schema: string;
  trustedKeys: readonly CatalogTrustedKey[];
  version: number;
  nowMs: number;
  digest?: CatalogDigest;
}): Promise<CatalogVersionSelection> {
  assertCatalogStoreClient(client);
  assertCatalogStoreNow(nowMs);
  if (!validVersion(version)) catalogStoreError("CATALOG_STORE_ARGUMENT_INVALID");
  const sql = catalogStoreTables(schema);
  const present = await tablesPresent(client, sql);
  const stored = present ? await readStoredPin(client, sql) : { eventNo: null, pin: IMPLICIT_PIN };
  const row = present ? await readManifestRow(client, sql, version) : null;
  if (version === CATALOG_COMPILED_MANIFEST_VERSION) {
    if (row !== null) assertBaselineRow(row);
    const identity = compiledIdentity(present, stored, row === null ? null : version,
      present ? "manifest_1" : "no_store");
    return Object.freeze({ ...compiledSelection(identity), loaded: true, active: true });
  }
  if (row === null) return catalogStoreError("CATALOG_STORE_VERSION_UNKNOWN");
  const verified = await verifyStoredCatalogRow(row, trustedKeys, digest);
  const identity: CatalogSelectionIdentity = Object.freeze({
    tablesPresent: true,
    pinEventNo: stored.eventNo,
    pin: stored.pin,
    resolvedVersion: version,
    manifestVersion: version,
    manifestDigest: row.digest,
    compiledReason: null,
  });
  return Object.freeze({
    ...manifestSelection(identity, verified),
    loaded: true,
    active: Date.parse(isoInstant(row.activate_at)) <= nowMs,
  });
}

export interface CatalogPendingActivation {
  readonly version: number;
  readonly digest: string;
  readonly activateAt: string;
}

/**
 * The legacy versions latest_verified would still activate on its own.
 * Versions 3 and later require an explicit pin.
 */
export async function readCatalogPendingActivations({ client, schema, nowMs }: {
  client: PostgresClient;
  schema: string;
  nowMs: number;
}): Promise<readonly CatalogPendingActivation[]> {
  assertCatalogStoreClient(client);
  assertCatalogStoreNow(nowMs);
  const sql = catalogStoreTables(schema);
  if (!await tablesPresent(client, sql)) return Object.freeze([]);
  const rows = await client.query<{ version: number; digest: string; activate_at: Date | string }>(
    `SELECT version, digest, activate_at FROM ${sql.manifests} WHERE version < 3 AND activate_at > $1::timestamptz
     ORDER BY version`, [new Date(nowMs).toISOString()]);
  return Object.freeze(rows.rows.map((row) => Object.freeze({
    version: Number(row.version), digest: row.digest, activateAt: isoInstant(row.activate_at),
  })));
}

export interface CatalogStoreHead {
  readonly version: number;
  readonly digest: string;
  readonly keyId: string;
}

/** The highest loaded version (columns only); null with no tables or no row. */
export async function readCatalogStoreHead({ client, schema }: {
  client: PostgresClient;
  schema: string;
}): Promise<CatalogStoreHead | null> {
  assertCatalogStoreClient(client);
  const sql = catalogStoreTables(schema);
  if (!await tablesPresent(client, sql)) return null;
  const rows = await client.query<{ version: number; digest: string; key_id: string }>(
    `SELECT version, digest, key_id FROM ${sql.manifests} ORDER BY version DESC LIMIT 1`);
  const row = rows.rows[0];
  return row === undefined ? null : Object.freeze({ version: Number(row.version), digest: row.digest, keyId: row.key_id });
}

// ---------------------------------------------------------------------------
// Inventory (operator status)
// ---------------------------------------------------------------------------

export const CATALOG_STORE_VERIFICATIONS = Object.freeze([
  "verified", "tampered", "key_untrusted", "schema_unsupported", "baseline_digest",
] as const);
export type CatalogStoreVerification = (typeof CATALOG_STORE_VERIFICATIONS)[number];
export const CATALOG_STORE_HISTORY_LIMIT_MAX = 200;

export interface CatalogStoreInventoryVersion {
  readonly version: number;
  readonly digest: string;
  readonly keyId: string;
  readonly publishedAt: string;
  readonly activateAt: string;
  readonly loadedAt: string;
  readonly active: boolean;
  /** Version 1 is checked by its digest only (`baseline_digest`), never parsed. */
  readonly verification: CatalogStoreVerification;
  /** compat.registrySha256 of a `verified` row; null otherwise. */
  readonly registrySha256: string | null;
}

export interface CatalogPinHistoryEntry {
  readonly eventNo: number;
  readonly mode: CatalogPinMode;
  readonly version: number | null;
  readonly reason: CatalogPinReason;
  readonly setAt: string;
}

export interface CatalogStoreInventory {
  readonly tablesPresent: boolean;
  readonly versions: readonly CatalogStoreInventoryVersion[];
  readonly head: CatalogStoreHead | null;
  readonly cards: number;
  readonly retractions: number;
  readonly pin: Readonly<CatalogPin>;
  readonly pinEventNo: number | null;
  /** Newest first, at most historyLimit. */
  readonly pinHistory: readonly CatalogPinHistoryEntry[];
  readonly effective: CatalogSelectionIdentity;
  readonly pendingActivations: readonly { readonly version: number; readonly activateAt: string }[];
}

interface InventoryRow extends CatalogManifestRow {
  published_at: Date | string;
  loaded_at: Date | string;
}

async function rowVerification(row: CatalogManifestRow, trustedKeys: readonly CatalogTrustedKey[],
  digest: CatalogDigest): Promise<{ verification: CatalogStoreVerification; registrySha256: string | null }> {
  if (Number(row.version) === CATALOG_COMPILED_MANIFEST_VERSION) {
    return { verification: row.digest === CATALOG_BASELINE_DIGEST ? "baseline_digest" : "tampered",
      registrySha256: null };
  }
  try {
    const verified = await verifyStoredCatalogRow(row, trustedKeys, digest);
    return { verification: "verified", registrySha256: verified.manifest.compat.registrySha256 };
  } catch (error) {
    if (!(error instanceof CatalogStoreError)) throw error;
    switch (error.code) {
      case "CATALOG_STORE_TAMPERED": return { verification: "tampered", registrySha256: null };
      case "CATALOG_STORE_KEY_UNTRUSTED": return { verification: "key_untrusted", registrySha256: null };
      case "CATALOG_STORE_SCHEMA_UNSUPPORTED": return { verification: "schema_unsupported", registrySha256: null };
      default: throw error;
    }
  }
}

/**
 * Everything an operator's status needs, content-free: every stored version
 * verified against the pins (a fault is reported per row, never thrown), the
 * head, counts, the pin and its newest history, the effective identity and the
 * versions latest_verified would still activate. The effective identity is
 * resolved by columns only; a pin that cannot resolve still throws.
 */
export async function readCatalogStoreInventory({
  client, schema, trustedKeys, nowMs, historyLimit, digest = webCryptoSha256Hex,
}: {
  client: PostgresClient;
  schema: string;
  trustedKeys: readonly CatalogTrustedKey[];
  nowMs: number;
  historyLimit: number;
  digest?: CatalogDigest;
}): Promise<CatalogStoreInventory> {
  if (typeof historyLimit !== "number" || !Number.isSafeInteger(historyLimit) || historyLimit < 1
      || historyLimit > CATALOG_STORE_HISTORY_LIMIT_MAX) {
    catalogStoreError("CATALOG_STORE_ARGUMENT_INVALID");
  }
  const { identity, sql } = await resolveIdentity(client, schema, nowMs);
  if (sql === null) {
    return Object.freeze({ tablesPresent: false, versions: Object.freeze([]), head: null, cards: 0, retractions: 0,
      pin: identity.pin, pinEventNo: null, pinHistory: Object.freeze([]), effective: identity,
      pendingActivations: Object.freeze([]) });
  }
  const rows = await client.query<InventoryRow>(
    `SELECT ${CATALOG_MANIFEST_COLUMNS}, published_at, loaded_at FROM ${sql.manifests} ORDER BY version`);
  const versions: CatalogStoreInventoryVersion[] = [];
  for (const row of rows.rows) {
    const activateAt = isoInstant(row.activate_at);
    versions.push(Object.freeze({
      version: Number(row.version),
      digest: row.digest,
      keyId: row.key_id,
      publishedAt: isoInstant(row.published_at),
      activateAt,
      loadedAt: isoInstant(row.loaded_at),
      active: Date.parse(activateAt) <= nowMs,
      ...await rowVerification(row, trustedKeys, digest),
    }));
  }
  const counts = await client.query<{ cards: number; retractions: number }>(
    `SELECT (SELECT count(*)::integer FROM ${sql.cards}) AS cards,
       (SELECT count(*)::integer FROM ${sql.retractions}) AS retractions`);
  const history = await client.query<PinRow & { reason: CatalogPinReason; set_at: Date | string }>(
    `SELECT event_no, mode, version, reason, set_at FROM ${sql.pinEvents} ORDER BY event_no DESC LIMIT $1`,
    [historyLimit]);
  const last = versions.at(-1);
  return Object.freeze({
    tablesPresent: true,
    versions: Object.freeze(versions),
    head: last === undefined ? null : Object.freeze({ version: last.version, digest: last.digest, keyId: last.keyId }),
    cards: Number(counts.rows[0]?.cards ?? 0),
    retractions: Number(counts.rows[0]?.retractions ?? 0),
    pin: identity.pin,
    pinEventNo: identity.pinEventNo,
    pinHistory: Object.freeze(history.rows.map((row) => Object.freeze({
      eventNo: Number(row.event_no),
      mode: row.mode,
      version: row.version === null ? null : Number(row.version),
      reason: row.reason,
      setAt: isoInstant(row.set_at),
    }))),
    effective: identity,
    pendingActivations: Object.freeze(versions.filter((entry) => !entry.active)
      .map((entry) => Object.freeze({ version: entry.version, activateAt: entry.activateAt }))),
  });
}

// ---------------------------------------------------------------------------
// Pool variants: each read in its own bounded read-only snapshot
// ---------------------------------------------------------------------------

function readFromPool<T>(pool: PostgresPool, schema: string, operation: string,
  work: (client: PostgresClient) => Promise<T>): Promise<T> {
  catalogStoreTables(schema);
  return withPostgresRead(pool, work, {
    operation,
    statementTimeoutMilliseconds: CATALOG_STORE_STATEMENT_TIMEOUT_MILLISECONDS,
    lockTimeoutMilliseconds: CATALOG_STORE_LOCK_TIMEOUT_MILLISECONDS,
    preserveSafeError: preserveCatalogStoreError,
  });
}

export function readCatalogSelectionIdentityFromPool({ pool, schema, nowMs }: {
  pool: PostgresPool;
  schema: string;
  nowMs: number;
}): Promise<CatalogSelectionIdentity> {
  return readFromPool(pool, schema, "catalog_manifest.read_identity",
    (client) => readCatalogSelectionIdentity({ client, schema, nowMs }));
}

export function readCatalogSelectionFromPool({ pool, schema, trustedKeys, nowMs }: {
  pool: PostgresPool;
  schema: string;
  trustedKeys: readonly CatalogTrustedKey[];
  nowMs: number;
}): Promise<CatalogSelection> {
  return readFromPool(pool, schema, "catalog_manifest.read_selection",
    (client) => readCatalogSelection({ client, schema, trustedKeys, nowMs }));
}

export function readCatalogVersionSelectionFromPool({ pool, schema, trustedKeys, version, nowMs }: {
  pool: PostgresPool;
  schema: string;
  trustedKeys: readonly CatalogTrustedKey[];
  version: number;
  nowMs: number;
}): Promise<CatalogVersionSelection> {
  return readFromPool(pool, schema, "catalog_manifest.read_version",
    (client) => readCatalogVersionSelection({ client, schema, trustedKeys, version, nowMs }));
}

export function readCatalogStoreInventoryFromPool({ pool, schema, trustedKeys, nowMs, historyLimit }: {
  pool: PostgresPool;
  schema: string;
  trustedKeys: readonly CatalogTrustedKey[];
  nowMs: number;
  historyLimit: number;
}): Promise<CatalogStoreInventory> {
  return readFromPool(pool, schema, "catalog_manifest.inventory",
    (client) => readCatalogStoreInventory({ client, schema, trustedKeys, nowMs, historyLimit }));
}

// ---------------------------------------------------------------------------
// The write-time guard (S-PRICE D-S7)
// ---------------------------------------------------------------------------

/** The catalog an analytics writer bound: its D2 version and, for >= 2, the stored digest. */
export interface CatalogWriteGuard {
  readonly manifestVersion: number;
  /** null iff manifestVersion === 1. */
  readonly manifestDigest: string | null;
}

export const CATALOG_PIN_GUARD_ERROR_CODES = Object.freeze([
  "ANALYTICS_V2_CATALOG_PIN_MOVED",
  "ANALYTICS_V2_CATALOG_STORE_TAMPERED",
] as const);
export type CatalogPinGuardErrorCode = (typeof CATALOG_PIN_GUARD_ERROR_CODES)[number];

/**
 * A refusal of the pin rule. `phase` tells a read-start recheck ("read") from
 * the write-time guard ("write"); the code is the same rule in both.
 */
export class CatalogPinGuardError extends Error {
  readonly code: CatalogPinGuardErrorCode;
  readonly phase: "read" | "write";

  constructor(code: CatalogPinGuardErrorCode, phase: "read" | "write") {
    super(code);
    this.name = "CatalogPinGuardError";
    this.code = code;
    this.phase = phase;
  }
}

const DIGEST = /^[0-9a-f]{64}$/u;

/** A closed guard: exactly the two keys; the digest is null iff the version is 1. */
export function validCatalogWriteGuard(value: unknown): CatalogWriteGuard {
  const guard = value as Record<string, unknown> | null;
  if (guard === null || typeof guard !== "object" || Array.isArray(guard)
      || Object.keys(guard).sort().join(",") !== "manifestDigest,manifestVersion"
      || !validVersion(guard.manifestVersion)
      || (guard.manifestVersion === CATALOG_COMPILED_MANIFEST_VERSION
        ? guard.manifestDigest !== null
        : typeof guard.manifestDigest !== "string" || !DIGEST.test(guard.manifestDigest))) {
    return catalogStoreError("CATALOG_STORE_ARGUMENT_INVALID");
  }
  return Object.freeze({ manifestVersion: guard.manifestVersion as number,
    manifestDigest: guard.manifestDigest as string | null });
}

/**
 * The pin rule over a resolved identity: null when a writer bound to `guard`
 * may still write; otherwise the refusal code. One rule for the read-start
 * recheck and the write guard.
 */
export function catalogPinGuardRefusal(identity: CatalogSelectionIdentity,
  guard: CatalogWriteGuard): CatalogPinGuardErrorCode | null {
  if (identity.manifestVersion !== guard.manifestVersion) return "ANALYTICS_V2_CATALOG_PIN_MOVED";
  if (identity.manifestVersion !== CATALOG_COMPILED_MANIFEST_VERSION
      && identity.manifestDigest !== guard.manifestDigest) {
    return "ANALYTICS_V2_CATALOG_STORE_TAMPERED";
  }
  return null;
}

/** The only isolation the write guard runs in (see READ COMMITTED ONLY in the module header). */
const WRITE_GUARD_ISOLATION = "read committed";

/**
 * Refuse CATALOG_STORE_ARGUMENT_INVALID unless the transaction is READ
 * COMMITTED. SHOW is a utility statement that takes no snapshot, so this check
 * cannot itself fix a REPEATABLE READ snapshot.
 */
async function assertWriteGuardIsolation(client: PostgresClient): Promise<void> {
  const shown = await client.query<{ transaction_isolation: string }>("SHOW transaction_isolation");
  if (shown.rows[0]?.transaction_isolation !== WRITE_GUARD_ISOLATION) {
    catalogStoreError("CATALOG_STORE_ARGUMENT_INVALID");
  }
}

/**
 * The write-time catalog guard (S-PRICE D-S7). Call inside the writer's
 * read-write READ COMMITTED transaction, before its writes; the SHARE locks it
 * takes are held to commit. Any other isolation (REPEATABLE READ,
 * SERIALIZABLE, read uncommitted) is refused CATALOG_STORE_ARGUMENT_INVALID
 * before anything is read or locked: a snapshot taken before the lock could
 * hide a pin committed before the grant. Refuses
 * ANALYTICS_V2_CATALOG_PIN_MOVED unless the pin still resolves, at the run's
 * `nowMs`, to the bound version (no tables, nothing active and version 1 all
 * resolve to 1), and ANALYTICS_V2_CATALOG_STORE_TAMPERED when a bound version
 * >= 2 has a different stored digest. Resolution faults map onto the same
 * rule: a pin on a version not active yet cannot be the version bound
 * (PIN_MOVED), and a tampered table is STORE_TAMPERED. Other faults
 * (arguments, isolation, database) propagate unchanged. Returns the resolved
 * identity.
 *
 * Every analytics writer, the reprice execute included, calls it inside its
 * READ COMMITTED write transaction, and the guard and every write of the run
 * share that one transaction. A writer that needs snapshot-consistent reads
 * takes them in a separate read transaction first, then re-proves its inputs
 * inside the write transaction after this guard. This refusal is the
 * protection; T-GUARD-RC in scripts/catalog-manifest.check.mjs is only a text
 * tripwire for it.
 *
 * S-PRICE's store wires this guard into the analytics writers through
 * store-price.ts assertAnalyticsV2WriteIdentity: the refresh store's write
 * transaction (a plain BEGIN) and executeAnalyticsV2Reprice, whose write
 * transaction is READ COMMITTED for it. A PostgreSQL test drives the execute
 * through this guard in READ COMMITTED and sees ANALYTICS_V2_CATALOG_PIN_MOVED,
 * and a session defaulting to REPEATABLE READ is refused here.
 */
export async function assertCatalogPinAllowsWrite(client: PostgresClient, schema: string, guard: CatalogWriteGuard,
  nowMs: number): Promise<CatalogSelectionIdentity> {
  const bound = validCatalogWriteGuard(guard);
  assertCatalogStoreClient(client);
  assertCatalogStoreNow(nowMs);
  const sql = catalogStoreTables(schema);
  // First, before any snapshot-taking statement.
  await assertWriteGuardIsolation(client);
  if (await tablesPresent(client, sql)) {
    // One statement, this order: blocks pin events and loads until the writer commits.
    await client.query(`LOCK TABLE ${sql.manifests}, ${sql.pinEvents} IN SHARE MODE`);
  }
  let identity: CatalogSelectionIdentity;
  try {
    identity = await readCatalogSelectionIdentity({ client, schema, nowMs });
  } catch (error) {
    if (error instanceof CatalogStoreError && error.code === "CATALOG_PIN_NOT_ACTIVE") {
      throw new CatalogPinGuardError("ANALYTICS_V2_CATALOG_PIN_MOVED", "write");
    }
    if (error instanceof CatalogStoreError && error.code === "CATALOG_STORE_TAMPERED") {
      throw new CatalogPinGuardError("ANALYTICS_V2_CATALOG_STORE_TAMPERED", "write");
    }
    throw error;
  }
  const refusal = catalogPinGuardRefusal(identity, bound);
  if (refusal !== null) throw new CatalogPinGuardError(refusal, "write");
  return identity;
}
