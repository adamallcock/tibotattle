// Verify the append-only catalog publication chain and derive the release-site
// feed. Payloads 1 and 2 are pinned historical records. Payload 3 is the
// pinned public baseline. Only independently verified envelopes from version 3
// onward may be served. One unsigned successor may be pending at a time.
//
// Production trust is pinned in code. The trust argument is a test seam and
// is never selected by command-line flags, environment variables or files.

import { createHash } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { lstat, open, readdir, realpath } from "node:fs/promises";
import { isAbsolute, join } from "node:path";

import {
  CATALOG_BASELINE_DIGEST,
  CATALOG_RELEASE_ANCHOR,
  CATALOG_MANIFEST_SCHEMA_VERSION_V2,
  CATALOG_MAX_ENVELOPE_BYTES,
  CATALOG_MAX_VERSION,
  CatalogManifestError,
  assertCatalogRuntimeCompatibility,
  assertCatalogManifestSuccessor,
  canonicalCatalogPayloadText,
  parseCanonicalCatalogPayload,
  validateCatalogManifest,
  verifyCatalogEnvelope,
} from "../../packages/telemetry-contract/src/catalog-manifest.js";
import { catalogTrustedKeys } from "../../packages/telemetry-contract/src/catalog-manifest-keys.js";
import { NODE_CATALOG_CRYPTO } from "../../src/platform/catalog-manifest-crypto.js";


export const CATALOG_PUBLISHED_DIRECTORY = "config/catalog/published";
/** Site-relative prefix of the served feed (`https://<public origin>/catalog/v1/…`). */
export const CATALOG_FEED_PATH_PREFIX = "catalog/v1/";
export const CATALOG_FEED_LATEST_PATH = `${CATALOG_FEED_PATH_PREFIX}latest.json`;
export const CATALOG_FEED_MANIFEST_SCHEMA = "usage-monitor-release-site-catalog-feed-v1";
export const CATALOG_FEED_CHANNEL = "production";
/** Every published file is at most 1 MiB (the envelope cap). */
export const CATALOG_PUBLISHED_FILE_MAX_BYTES = CATALOG_MAX_ENVELOPE_BYTES;
/** The first public signed version is 3. Versions 1 and 2 are unsigned historical payloads. */
export const CATALOG_FEED_MINIMUM_VERSION = 3;

/**
 * Versions 1 and 2 are imported from the server line, the producer of record,
 * and must be these exact canonical payloads (CONTRACT: `CATALOG_BASELINE_DIGEST`
 * and manifest 2's `4812245a…`, also the golden fixture's `realManifests["2"]`).
 */
export const CATALOG_ANCHORED_PAYLOAD_DIGESTS = Object.freeze({
  1: CATALOG_BASELINE_DIGEST,
  2: "4812245af93041031901f29dc17270d9e4be0f151f8dd9f2c637049bf89ae8b5",
});

/**
 * Every successor must activate no earlier than its predecessor, and a client
 * holds a future-dated manifest as pending with every later future-dated one
 * behind it, so one far-future activation (a mistyped year in `--activate-at`
 * or in the data file's registry `observedAt`) would freeze the chain on every
 * client and on the server until that date, with no recovery short of a
 * release. S-14 as amended by AUD-CB-FIX therefore bounds a manifest of
 * version 3 or later twice:
 *
 * - relative: its `activateAt` is at most CATALOG_ACTIVATION_MAX_LEAD_DAYS
 *   after its `publishedAt` (`prepare` and every check, published-only included);
 * - absolute: its registry observation is at most
 *   CATALOG_OBSERVATION_MAX_SKEW_HOURS, and its activation at most
 *   CATALOG_ACTIVATION_MAX_LEAD_DAYS, after a reference instant
 *   (`catalogInstantPastBound`). The reference is the wall clock at `prepare`
 *   and `accept`, and the committer time of the commit that recorded the
 *   observation in the full check (observation only). The generator and the
 *   published-only check stay clock-free, so they cannot apply it.
 */
export const CATALOG_ACTIVATION_MAX_LEAD_DAYS = 30;
export const CATALOG_ACTIVATION_MAX_LEAD_MS = CATALOG_ACTIVATION_MAX_LEAD_DAYS * 86_400_000;
export const CATALOG_OBSERVATION_MAX_SKEW_HOURS = 24;
export const CATALOG_OBSERVATION_MAX_SKEW_MS = CATALOG_OBSERVATION_MAX_SKEW_HOURS * 3_600_000;

function activationLeadMs({ publishedAt, activateAt }) {
  return Date.parse(activateAt) - Date.parse(publishedAt);
}

/**
 * The absolute bound (S-14 as amended): the first of a release's instants that
 * lies past its bound after `referenceMs` (epoch milliseconds), or null. The
 * registry observation may be at most CATALOG_OBSERVATION_MAX_SKEW_MS later
 * (an observation cannot postdate the moment it is recorded, beyond clock
 * skew); the activation, when given, at most CATALOG_ACTIVATION_MAX_LEAD_MS
 * later. An unparsable instant is past its bound; an unusable reference throws.
 */
export function catalogInstantPastBound({ registryObservedAt, activateAt = null }, referenceMs) {
  if (typeof referenceMs !== "number" || !Number.isFinite(referenceMs)) throw new TypeError("CATALOG_REFERENCE_TIME_INVALID");
  if (!(Date.parse(registryObservedAt) <= referenceMs + CATALOG_OBSERVATION_MAX_SKEW_MS)) return "registryObservedAt";
  if (activateAt !== null && !(Date.parse(activateAt) <= referenceMs + CATALOG_ACTIVATION_MAX_LEAD_MS)) return "activateAt";
  return null;
}

/** Production trust: the code-pinned production keys and the three anchors. Never a test key. */
export const PRODUCTION_CATALOG_TRUST = Object.freeze({
  trustedKeys: Object.freeze(catalogTrustedKeys("production").map((entry) => Object.freeze(entry))),
  anchors: Object.freeze({ ...CATALOG_ANCHORED_PAYLOAD_DIGESTS, [CATALOG_RELEASE_ANCHOR.version]: CATALOG_RELEASE_ANCHOR.digest }),
});

/** The closed refusal vocabulary of the publication library and CLI. */
export const CATALOG_PUBLICATION_ERROR_CODES = Object.freeze([
  "CATALOG_PUBLICATION_USAGE",
  "CATALOG_PUBLICATION_INTERNAL",
  "CATALOG_PUBLICATION_DIRECTORY_INVALID",
  "CATALOG_PUBLICATION_INPUT_INVALID",
  "CATALOG_PUBLICATION_ANCHOR_MISMATCH",
  "CATALOG_PUBLICATION_NOT_CONTIGUOUS",
  "CATALOG_PUBLICATION_PAYLOAD_INVALID",
  "CATALOG_PUBLICATION_ENVELOPE_INVALID",
  "CATALOG_PUBLISHED_IDENTITY_CONFLICT",
  "CATALOG_PUBLICATION_LEDGER_MISMATCH",
  "CATALOG_PENDING_PAYLOAD_STALE",
  "CATALOG_SOURCE_NOT_ADDITIVE",
  "CATALOG_PUBLICATION_SOURCE_INVALID",
  "CATALOG_PUBLICATION_VERSION_INVALID",
  "CATALOG_PUBLICATION_PENDING",
  "CATALOG_PUBLICATION_PROMOTION_INVALID",
  "CATALOG_PUBLICATION_NO_CHANGE",
  "CATALOG_PUBLICATION_COMMIT_INVALID",
  "CATALOG_PUBLICATION_NOT_MERGED",
  "CATALOG_PUBLICATION_NOT_TRACKED",
  "CATALOG_PUBLICATION_EXISTS",
  "CATALOG_PUBLICATION_FEED_INVALID",
  "CATALOG_PUBLICATION_FEED_REGRESSION",
  "CATALOG_LIVE_NOTHING_SIGNED",
  "CATALOG_LIVE_REQUEST_FAILED",
  "CATALOG_LIVE_REDIRECT",
  "CATALOG_LIVE_STATUS",
  "CATALOG_LIVE_CONTENT_TYPE",
  "CATALOG_LIVE_TOO_LARGE",
  "CATALOG_LIVE_BYTES_MISMATCH",
  "CATALOG_LIVE_NOT_VERIFIED",
  "CATALOG_LIVE_LATEST_MISMATCH",
  "CATALOG_LIVE_FEED_BLOCK_MISMATCH",
  "CATALOG_LIVE_NOT_REVALIDATED",
]);

/**
 * A closed refusal. `path` is a repository-relative path, a site path or a
 * flag name; `cause` is the CONTRACT port's (or the data file's) code and
 * `detail` its structural path. None of them ever carries a payload value, key
 * material or an absolute path, so the error can be printed as is.
 */
export class CatalogPublicationError extends Error {
  constructor(code, path, { cause = null, detail = null } = {}) {
    if (!CATALOG_PUBLICATION_ERROR_CODES.includes(code)) throw new TypeError("unknown catalog publication error code");
    super(`${code} ${path}`, cause === null ? undefined : { cause });
    this.name = "CatalogPublicationError";
    this.code = code;
    this.path = path;
    if (cause === null) this.cause = null;
    this.detail = detail;
  }
}

function fail(code, path, options) {
  throw new CatalogPublicationError(code, path, options);
}

/** Rethrow a port or data-file refusal as `code`, keeping its code and structural detail. */
function failFrom(error, code, path) {
  if (error instanceof CatalogManifestError) fail(code, path, { cause: error.code, detail: error.detail });

  throw error;
}

function sha256Text(text) {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function utf8Bytes(text) {
  return Buffer.byteLength(text, "utf8");
}

// ---------------------------------------------------------------------------
// Names and reading
// ---------------------------------------------------------------------------

const PUBLISHED_FILE_NAME = /^manifest-([0-9]{4,10})\.(payload|envelope|promotion)\.json$/u;
const PUBLISHED_DIRECTORY_MAX_ENTRIES = 8192;
const STRICT_UTF8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/** `manifest-NNNN.<kind>.json`: the version zero-padded to at least four digits. */
export function catalogPublishedFileName(version, kind) {
  if (!Number.isSafeInteger(version) || version < 1 || version > CATALOG_MAX_VERSION
      || !["payload", "envelope", "promotion"].includes(kind)) {
    throw new TypeError("CATALOG_PUBLISHED_NAME_INVALID");
  }
  return `manifest-${String(version).padStart(4, "0")}.${kind}.json`;
}

/** The repository-relative path of a published file. */
export function catalogPublishedPath(version, kind) {
  return `${CATALOG_PUBLISHED_DIRECTORY}/${catalogPublishedFileName(version, kind)}`;
}

/**
 * Read one regular file's text: no symlink, no other link, at most `maxBytes`,
 * strict UTF-8 (a BOM is kept, so a canonical-JSON check refuses it). Every
 * refusal is `code` at `label`, with a content-free detail.
 */
export async function readRegularText(path, { label, maxBytes, code }) {
  let before;
  try {
    before = await lstat(path);
  } catch (error) {
    if (error?.code === "ENOENT") fail(code, label, { detail: "missing" });
    throw error;
  }
  if (!before.isFile()) fail(code, label, { detail: "type" });
  if (before.nlink !== 1) fail(code, label, { detail: "links" });
  if ((before.mode & 0o022) !== 0) fail(code, label, { detail: "permissions" });
  if (typeof process.getuid === "function" && before.uid !== process.getuid()) fail(code, label, { detail: "owner" });
  if (before.size > maxBytes) fail(code, label, { detail: "size" });
  let handle;
  try {
    handle = await open(path, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
  } catch {
    return fail(code, label, { detail: "type" });
  }
  let bytes;
  try {
    const opened = await handle.stat();
    if (!opened.isFile() || opened.nlink !== 1 || opened.ino !== before.ino || opened.dev !== before.dev) fail(code, label, { detail: "changed" });
    const buffer = Buffer.alloc(maxBytes + 1);
    let length = 0;
    for (;;) {
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
      if (bytesRead === 0) break;
      length += bytesRead;
      if (length > maxBytes) fail(code, label, { detail: "size" });
    }
    const after = await handle.stat();
    if (after.nlink !== 1 || after.size !== opened.size || after.mtimeMs !== opened.mtimeMs
        || after.ctimeMs !== opened.ctimeMs || length !== after.size) fail(code, label, { detail: "changed" });
    bytes = buffer.subarray(0, length);
  } finally {
    await handle.close();
  }
  try {
    return STRICT_UTF8.decode(bytes);
  } catch {
    return fail(code, label, { detail: "utf8" });
  }
}

function sortedMap(map) {
  return new Map([...map.entries()].sort(([left], [right]) => left - right));
}

/**
 * Read `directory` (absolute) as the published catalog: only
 * `manifest-NNNN.payload.json`, `.envelope.json` and `.promotion.json`
 * regular files of at most 1 MiB. A missing directory is an empty catalog.
 * Returns `{ payloads, envelopes, promotions }`, each a Map from version
 * to exact text, ascending.
 */
export async function readPublishedCatalog({ directory } = {}) {
  if (typeof directory !== "string" || !isAbsolute(directory)) throw new TypeError("CATALOG_PUBLISHED_DIRECTORY_REQUIRED");
  let metadata;
  try {
    metadata = await lstat(directory);
  } catch (error) {
    if (error?.code === "ENOENT") return Object.freeze({ payloads: new Map(), envelopes: new Map(), promotions: new Map() });
    throw error;
  }
  if (!metadata.isDirectory() || (metadata.mode & 0o022) !== 0 || await realpath(directory) !== directory
      || (typeof process.getuid === "function" && metadata.uid !== process.getuid())) {
    fail("CATALOG_PUBLICATION_DIRECTORY_INVALID", CATALOG_PUBLISHED_DIRECTORY, { detail: "type" });
  }
  const names = (await readdir(directory)).sort();
  if (names.length > PUBLISHED_DIRECTORY_MAX_ENTRIES) {
    fail("CATALOG_PUBLICATION_DIRECTORY_INVALID", CATALOG_PUBLISHED_DIRECTORY, { detail: "entries" });
  }
  const payloads = new Map();
  const envelopes = new Map();
  const promotions = new Map();
  for (const name of names) {
    const match = PUBLISHED_FILE_NAME.exec(name);
    const version = match === null ? 0 : Number(match[1]);
    if (match === null || version < 1 || version > CATALOG_MAX_VERSION
        || name !== catalogPublishedFileName(version, match[2])) {
      // Never echo an unknown entry's name.
      fail("CATALOG_PUBLICATION_DIRECTORY_INVALID", CATALOG_PUBLISHED_DIRECTORY, { detail: "entry" });
    }
    const text = await readRegularText(join(directory, name), {
      label: `${CATALOG_PUBLISHED_DIRECTORY}/${name}`,
      maxBytes: CATALOG_PUBLISHED_FILE_MAX_BYTES,
      code: "CATALOG_PUBLICATION_DIRECTORY_INVALID",
    });
    ({ payload: payloads, envelope: envelopes, promotion: promotions })[match[2]].set(version, text);
  }
  return Object.freeze({ payloads: sortedMap(payloads), envelopes: sortedMap(envelopes), promotions: sortedMap(promotions) });
}

// ---------------------------------------------------------------------------
// Identities and release fields
// ---------------------------------------------------------------------------

const RELEASE_FIELDS = Object.freeze(["version", "previousVersion", "previousDigest", "publishedAt", "activateAt",
  "projectedFromCommit"]);

/** sha256 of the canonical manifest JSON without its release fields: equal content, equal digest. */
export function catalogContentDigest(manifest) {
  const content = Object.fromEntries(Object.entries(manifest).filter(([key]) => !RELEASE_FIELDS.includes(key)));
  return sha256Text(JSON.stringify(content));
}

/** A manifest's release fields, in manifest key order. */
export function catalogReleaseFields(manifest) {
  return Object.fromEntries(RELEASE_FIELDS.map((key) => [key, manifest[key]]));
}

/** Construct the next release fields. Preparation records its UTC publication
 * time; clock-free checks use an admissible instant when comparing content. */
export function catalogNextRelease({ previous, previousDigest, registryObservedAt, activateAt = null,
  projectedFromCommit = null, publishedAt = null }) {
  // Explicit publication time is recorded in the prepared payload. Clock-free
  // projections use the earliest admissible time and compare content only.
  publishedAt ??= registryObservedAt > previous.activateAt ? registryObservedAt : previous.activateAt;
  if (publishedAt < previous.publishedAt) throw new TypeError("CATALOG_PUBLISHED_AT_EARLIER");
  const earliestActivation = publishedAt > previous.activateAt ? publishedAt : previous.activateAt;
  if (activateAt !== null && activateAt < earliestActivation) throw new TypeError("CATALOG_ACTIVATE_AT_EARLIER");
  activateAt ??= earliestActivation;
  if (!(activationLeadMs({ publishedAt, activateAt }) <= CATALOG_ACTIVATION_MAX_LEAD_MS)) {
    throw new TypeError("CATALOG_ACTIVATE_AT_LEAD");
  }
  return {
    version: previous.version + 1,
    previousVersion: previous.version,
    previousDigest,
    publishedAt,
    activateAt,
    projectedFromCommit,
  };
}

function assertTrust(catalogTrust) {
  if (catalogTrust === null || typeof catalogTrust !== "object" || !Array.isArray(catalogTrust.trustedKeys)
      || catalogTrust.anchors === null || typeof catalogTrust.anchors !== "object"
      || ![1, 2].every((version) => /^[0-9a-f]{64}$/u.test(catalogTrust.anchors[version] ?? ""))) {
    throw new TypeError("CATALOG_PUBLICATION_TRUST_INVALID");
  }
}

function hidden(target, values) {
  for (const [key, value] of Object.entries(values)) {
    Object.defineProperty(target, key, { value, enumerable: false, writable: false, configurable: false });
  }
  return target;
}

// Compare active price cards so a retraction is visible even if the historical
// card remains in the manifest. The digest binds the complete review, including
// before/after model and display values and every price component.
function activeCards(manifest) {
  const removed = new Set(manifest.retractions.map((entry) => entry.cardId));
  return new Map(manifest.priceCards.filter((card) => !removed.has(card.id)).map((card) => [card.id, card]));
}
function changes(before, after) {
  const keys = [...new Set([...before.keys(), ...after.keys()])].sort();
  return keys.flatMap((id) => {
    const old = before.get(id) ?? null;
    const next = after.get(id) ?? null;
    return JSON.stringify(old) === JSON.stringify(next) ? [] : [{ id, before: old, after: next }];
  });
}
function priceSummary(card) {
  if (!card) return null;
  const { provider, model, service_tier, region, effective, components } = card;
  return { provider, model, service_tier, region, effective, components };
}
export function catalogPublicationReview(previous, candidate, previousDigest, candidateDigest) {
  const prices = changes(activeCards(previous), activeCards(candidate)).map(({ id, before, after }) => ({
    id, before: priceSummary(before), after: priceSummary(after),
  }));
  const models = changes(new Map(previous.models.map((m) => [m.id, m])), new Map(candidate.models.map((m) => [m.id, m])));
  const review = {
    version: candidate.version, previousDigest, candidateDigest,
    prices, models, display: JSON.stringify(previous.display) === JSON.stringify(candidate.display)
      ? null : { before: previous.display, after: candidate.display },
    registry: { before: previous.compat.registryVersion, after: candidate.compat.registryVersion },
    catalog: { before: previous.compat.catalogVersion, after: candidate.compat.catalogVersion },
    retractions: candidate.retractions.slice(previous.retractions.length),
  };
  return { ...review, reviewDigest: sha256Text(JSON.stringify(review)) };
}

export const CATALOG_PROMOTION_SCHEMA = "tibotattle-catalog-promotion-v1";

// Receipts bind a promotion to the prior promoted payload, the exact signed
// envelope and the same price-impact review required for signing.
function promotionText(row, previous) {
  const review = catalogPublicationReview(row.previous.manifest, row.manifest, row.previous.digest, row.digest);
  return JSON.stringify({
    schemaVersion: CATALOG_PROMOTION_SCHEMA, version: row.version,
    previousVersion: previous.version, previousDigest: previous.digest,
    payloadDigest: row.digest, envelopeSha256: row.envelopeSha256,
    keyId: row.keyId, reviewDigest: review.reviewDigest,
  });
}

/** Create the one receipt eligible for promotion from a verified signed chain. */
export function createCatalogPromotionReceipt(verified, version) {
  if (!Number.isSafeInteger(version) || version < 4 || version !== verified.signedHighest
      || version <= verified.latestVersion) {
    fail("CATALOG_PUBLICATION_VERSION_INVALID", "--version");
  }
  const row = verified.versions[version - 1];
  const previous = verified.versions[verified.latestVersion - 1];
  if (!row?.signed || !previous?.signed) fail("CATALOG_PUBLICATION_ENVELOPE_INVALID", "--version");
  return promotionText({ version: row.version, manifest: row.manifest, digest: row.digest,
    envelopeSha256: row.envelopeSha256, keyId: row.keyId, previous: verified.versions[version - 2] }, previous);
}

// ---------------------------------------------------------------------------
// Verification
// ---------------------------------------------------------------------------

// Rows expose receipt fields normally. Exact payload and envelope bytes and
// parsed manifests are non-enumerable so routine receipts remain compact.

// Registry and catalog identities retain one meaning throughout the chain.
// Display visibility is independently reviewed and does not change a model's
// source identity.
function recordIdentities(manifest, registries, catalogs, path) {
  const { registryVersion, registryObservedAt, registrySha256, registrySources, catalogVersion } = manifest.compat;
  const registry = sha256Text(JSON.stringify({
    registryObservedAt, registrySha256, registrySources, historicalDefault: manifest.normalization.historicalDefault,
  }));
  const catalog = sha256Text(JSON.stringify(manifest.models.map(({ hidden: _hidden, ...model }) => model)));
  for (const [map, id, digest, field] of [
    [registries, registryVersion, registry, "registryVersion"],
    [catalogs, catalogVersion, catalog, "catalogVersion"],
  ]) {
    if (map.has(id) && map.get(id) !== digest) {
      fail("CATALOG_PUBLISHED_IDENTITY_CONFLICT", path, { detail: `compat.${field}` });
    }
    map.set(id, digest);
  }
}

/** Release metadata alone cannot justify a new public version. */
export function catalogHasMeaningfulChange(previous, next) {
  const byId = (entries) => [...entries].sort((a, b) => a.id.localeCompare(b.id, "en"));
  const comparable = (manifest) => JSON.stringify({
    models: byId(manifest.models), prices: byId(manifest.priceCards), retractions: manifest.retractions,
    display: manifest.display,
  });
  return comparable(previous) !== comparable(next);
}

// The first two payloads are historical chain anchors. New installations start
// at the current signed baseline (3); its signature authenticates the chain
// digest without requiring old production signatures to be in the repository.
export async function verifyPublishedCatalog(published, {
  catalogTrust = PRODUCTION_CATALOG_TRUST,
  crypto = NODE_CATALOG_CRYPTO,
  projectNext = null,
  expectedBaselineDigest = null,
} = {}) {
  assertTrust(catalogTrust);
  const payloadVersions = [...published.payloads.keys()].sort((a, b) => a - b);
  if (payloadVersions.length < CATALOG_FEED_MINIMUM_VERSION) {
    fail("CATALOG_PUBLICATION_NOT_CONTIGUOUS", CATALOG_PUBLISHED_DIRECTORY);
  }
  const envelopeVersions = [...published.envelopes.keys()].sort((a, b) => a - b);
  for (const [i, version] of payloadVersions.entries()) {
    if (version !== i + 1) fail("CATALOG_PUBLICATION_NOT_CONTIGUOUS", CATALOG_PUBLISHED_DIRECTORY);
  }
  for (const [i, version] of envelopeVersions.entries()) {
    if (version !== i + CATALOG_FEED_MINIMUM_VERSION || version > payloadVersions.length) {
      fail("CATALOG_PUBLICATION_NOT_CONTIGUOUS", CATALOG_PUBLISHED_DIRECTORY);
    }
  }
  const signedHighest = envelopeVersions.at(-1) ?? 0;
  const firstPending = signedHighest === 0 ? 3 : signedHighest + 1;
  if (payloadVersions.length > firstPending) fail("CATALOG_PUBLICATION_PENDING", CATALOG_PUBLISHED_DIRECTORY);
  const rows = [];
  const registries = new Map();
  const catalogs = new Map();
  for (const version of payloadVersions) {
    const path = catalogPublishedPath(version, "payload");
    const payloadText = published.payloads.get(version);
    const digest = crypto.digest(payloadText);
    const anchor = catalogTrust.anchors[version] ?? (version === 3 ? expectedBaselineDigest : null);
    if (anchor && digest !== anchor) fail("CATALOG_PUBLICATION_ANCHOR_MISMATCH", path);
    let manifest;
    try {
      manifest = await validateCatalogManifest(parseCanonicalCatalogPayload(payloadText), crypto.digest);
      if (manifest.version !== version || (version >= 2 && manifest.schemaVersion !== CATALOG_MANIFEST_SCHEMA_VERSION_V2)) {
        fail("CATALOG_PUBLICATION_PAYLOAD_INVALID", path, { detail: "version" });
      }
      if (version > 1) await assertCatalogManifestSuccessor({
        held: rows.at(-1).manifest, heldDigest: rows.at(-1).digest, next: manifest, digest: crypto.digest,
      });
      if (version >= 3 && (!(Date.parse(manifest.activateAt) - Date.parse(manifest.publishedAt) <= CATALOG_ACTIVATION_MAX_LEAD_MS))) {
        fail("CATALOG_PUBLICATION_PAYLOAD_INVALID", path, { detail: "activateAt" });
      }
    } catch (error) {
      if (error instanceof CatalogPublicationError) throw error;
      failFrom(error, "CATALOG_PUBLICATION_PAYLOAD_INVALID", path);
    }
    if (version >= 3) {
      try {
        const anchor = version === 3 ? manifest : rows[2].manifest;
        assertCatalogRuntimeCompatibility(manifest, { priceCards: anchor.priceCards, modelCatalog: anchor.models });
      } catch (error) {
        failFrom(error, "CATALOG_PUBLICATION_PAYLOAD_INVALID", path);
      }
    }
    recordIdentities(manifest, registries, catalogs, path);
    if (version >= 4 && !catalogHasMeaningfulChange(rows.at(-1).manifest, manifest)) {
      fail("CATALOG_PUBLICATION_NO_CHANGE", path);
    }
    const envelopeText = published.envelopes.get(version) ?? null;
    let keyId = null;
    if (envelopeText !== null) {
      try {
        const verified = await verifyCatalogEnvelope(envelopeText, {
          trustedKeys: catalogTrust.trustedKeys, digest: crypto.digest, verifySignature: crypto.verifySignature,
        });
        if (verified.payloadText !== payloadText || verified.version !== version) {
          fail("CATALOG_PUBLICATION_ENVELOPE_INVALID", catalogPublishedPath(version, "envelope"), { detail: "payload" });
        }
        keyId = verified.keyId;
      } catch (error) {
        if (error instanceof CatalogPublicationError) throw error;
        failFrom(error, "CATALOG_PUBLICATION_ENVELOPE_INVALID", catalogPublishedPath(version, "envelope"));
      }
    }
    rows.push({ version, manifest, payloadText, digest, envelopeText, keyId });
  }
  const promotionMap = published.promotions ?? new Map();
  const promotionVersions = [...promotionMap.keys()].sort((a, b) => a - b);
  let latestVersion = signedHighest >= CATALOG_FEED_MINIMUM_VERSION ? CATALOG_FEED_MINIMUM_VERSION : 0;
  const promotions = [];
  for (const version of promotionVersions) {
    const path = catalogPublishedPath(version, "promotion");
    if (version < 4 || version > signedHighest || latestVersion === 0) {
      fail("CATALOG_PUBLICATION_PROMOTION_INVALID", path);
    }
    const row = rows[version - 1];
    const previous = rows[latestVersion - 1];
    const envelopeSha256 = sha256Text(row.envelopeText);
    const text = promotionText({ ...row, envelopeSha256, previous: rows[version - 2] }, previous);
    if (promotionMap.get(version) !== text) fail("CATALOG_PUBLICATION_PROMOTION_INVALID", path);
    const parsed = JSON.parse(text);
    promotions.push(Object.freeze({
      version, previousVersion: latestVersion, previousDigest: previous.digest, payloadDigest: row.digest,
      envelopeSha256, keyId: row.keyId, reviewDigest: parsed.reviewDigest,
      sourcePath: catalogPublishedFileName(version, "promotion"), bytes: utf8Bytes(text), sha256: sha256Text(text),
    }));
    latestVersion = version;
  }
  let preview = null;
  let unpublishedChanges = null;
  if (projectNext && rows.length >= 3) {
    const latest = rows.at(-1);
    const pending = latest.version > (signedHighest || 2);
    const base = pending ? rows.at(-2) : latest;
    const release = catalogNextRelease({
      previous: base.manifest, previousDigest: base.digest,
      registryObservedAt: latest.manifest.compat.registryObservedAt,
    });
    // A pending payload must be reproduced using its own release fields.
    const projected = await projectNext(pending ? catalogReleaseFields(latest.manifest) : release, base.manifest);
    const text = canonicalCatalogPayloadText(projected);
    if (pending && text !== latest.payloadText) fail("CATALOG_PENDING_PAYLOAD_STALE", catalogPublishedPath(latest.version, "payload"));
    unpublishedChanges = catalogContentDigest(projected) !== catalogContentDigest(latest.manifest);
    if (!pending) {
      const candidate = await projectNext(catalogNextRelease({
        previous: latest.manifest, previousDigest: latest.digest,
        registryObservedAt: projected.compat.registryObservedAt,
      }), latest.manifest);
      const candidateText = canonicalCatalogPayloadText(candidate);
      await validateCatalogManifest(parseCanonicalCatalogPayload(candidateText), crypto.digest);
      try {
        const anchor = rows[2].manifest;
        assertCatalogRuntimeCompatibility(candidate, { priceCards: anchor.priceCards, modelCatalog: anchor.models });
      } catch (error) {
        failFrom(error, "CATALOG_PUBLICATION_PAYLOAD_INVALID", "preview");
      }
      recordIdentities(candidate, registries, catalogs, "preview");
      await assertCatalogManifestSuccessor({ held: latest.manifest, heldDigest: latest.digest, next: candidate, digest: crypto.digest });
      preview = Object.freeze({ version: candidate.version, manifest: candidate, payloadText: candidateText, digest: crypto.digest(candidateText) });
    }
  }
  const versions = rows.map((row) => Object.freeze(hidden({
    version: row.version, schemaVersion: row.manifest.schemaVersion, digest: row.digest,
    payloadBytes: utf8Bytes(row.payloadText), registryVersion: row.manifest.compat.registryVersion,
    registryObservedAt: row.manifest.compat.registryObservedAt, registrySha256: row.manifest.compat.registrySha256,
    catalogVersion: row.manifest.compat.catalogVersion, signed: row.envelopeText !== null, keyId: row.keyId,
    envelopeBytes: row.envelopeText === null ? null : utf8Bytes(row.envelopeText),
    envelopeSha256: row.envelopeText === null ? null : sha256Text(row.envelopeText),
  }, { payloadText: row.payloadText, manifest: row.manifest, envelopeText: row.envelopeText })));
  return Object.freeze(hidden({
    versions: Object.freeze(versions), signedHighest, latestVersion, promotions: Object.freeze(promotions),
    pending: Object.freeze(payloadVersions.filter((v) => v >= 3 && v > signedHighest)),
    unpublishedChanges,
  }, { preview }));
}

/** `catalog/v1/manifest-<N>.json` (no zero padding: the client feed fetches this name). */
export function catalogFeedManifestPath(version) {
  return `${CATALOG_FEED_PATH_PREFIX}manifest-${version}.json`;
}

/**
 * The served feed files of a verified catalog: `catalog/v1/manifest-<N>.json`
 * with the exact envelope bytes of every signed version from
 * `CATALOG_FEED_MINIMUM_VERSION` (3) on, then `catalog/v1/latest.json` with the
 * bytes of the promoted version. Signed versions are immutable staged files
 * until promoted. Pending unsigned payloads are never served. `sourcePath` is relative to
 * `CATALOG_PUBLISHED_DIRECTORY`, the provenance root.
 */
export function catalogFeedFiles(verified) {
  if (verified.signedHighest < CATALOG_FEED_MINIMUM_VERSION) return Object.freeze([]);
  const signed = verified.versions.slice(0, verified.signedHighest);
  const row = (path, version) => {
    const entry = signed[version - 1];
    if (entry.envelopeText === null || entry.version !== version) throw new TypeError("CATALOG_FEED_VERIFIED_REQUIRED");
    return Object.freeze({
      path,
      version,
      sourcePath: catalogPublishedFileName(version, "envelope"),
      text: entry.envelopeText,
      bytes: entry.envelopeBytes,
      sha256: entry.envelopeSha256,
      digest: entry.digest,
      keyId: entry.keyId,
    });
  };
  return Object.freeze([
    ...signed.filter((entry) => entry.version >= CATALOG_FEED_MINIMUM_VERSION)
      .map((entry) => row(catalogFeedManifestPath(entry.version), entry.version)),
    row(CATALOG_FEED_LATEST_PATH, verified.latestVersion),
  ]);
}

/**
 * The `catalogFeed` block of the release-site manifest, or null when nothing
 * is served (the site is then byte-identical to one without a feed).
 * `sourceProvenance` is the release site's source provenance of exactly the
 * served envelope files and promotion receipts under
 * `CATALOG_PUBLISHED_DIRECTORY`; every source must match by name, bytes and sha256.
 */
export function catalogFeedManifestBlock(verified, sourceProvenance) {
  const files = catalogFeedFiles(verified);
  if (files.length === 0) return null;
  const provenanceFiles = sourceProvenance?.files;
  if (sourceProvenance === null || typeof sourceProvenance !== "object"
      || sourceProvenance.root !== CATALOG_PUBLISHED_DIRECTORY || !Array.isArray(provenanceFiles)) {
    fail("CATALOG_PUBLICATION_FEED_INVALID", "catalogFeed.source");
  }
  const served = new Map([
    ...files.map((file) => [file.sourcePath, file]),
    ...verified.promotions.map((promotion) => [promotion.sourcePath, promotion]),
  ]);
  if (provenanceFiles.length !== served.size) fail("CATALOG_PUBLICATION_FEED_INVALID", "catalogFeed.source.files");
  const seen = new Set();
  provenanceFiles.forEach((entry, index) => {
    const file = served.get(entry?.path);
    if (file === undefined || seen.has(entry.path) || entry.bytes !== file.bytes || entry.sha256 !== file.sha256) {
      fail("CATALOG_PUBLICATION_FEED_INVALID", `catalogFeed.source.files[${index}]`);
    }
    seen.add(entry.path);
  });
  return Object.freeze({
    schemaVersion: CATALOG_FEED_MANIFEST_SCHEMA,
    channel: CATALOG_FEED_CHANNEL,
    latestVersion: verified.latestVersion,
    source: sourceProvenance,
    files: Object.freeze(files.map((file) => Object.freeze({
      path: file.path,
      version: file.version,
      sourcePath: file.sourcePath,
      bytes: file.bytes,
      sha256: file.sha256,
      digest: file.digest,
      keyId: file.keyId,
    }))),
  });
}

const FEED_MANIFEST_PATH = /^catalog\/v1\/manifest-([1-9][0-9]{0,9})\.json$/u;

function feedBlockShape(block) {
  if (block === null || typeof block !== "object" || Array.isArray(block)
      || block.schemaVersion !== CATALOG_FEED_MANIFEST_SCHEMA || block.channel !== CATALOG_FEED_CHANNEL
      || !Number.isSafeInteger(block.latestVersion) || block.latestVersion < CATALOG_FEED_MINIMUM_VERSION
      || block.latestVersion > CATALOG_MAX_VERSION || !Array.isArray(block.files)) return false;
  const count = block.files.length - 1;
  if (count < 1 || count > PUBLISHED_DIRECTORY_MAX_ENTRIES / 2
      || block.latestVersion >= CATALOG_FEED_MINIMUM_VERSION + count) return false;
  const hash = /^[0-9a-f]{64}$/u;
  for (let i = 0; i < block.files.length; i++) {
    const row = block.files[i];
    const version = i === count ? block.latestVersion : CATALOG_FEED_MINIMUM_VERSION + i;
    const path = i === count ? CATALOG_FEED_LATEST_PATH : catalogFeedManifestPath(version);
    if (row === null || typeof row !== "object" || Array.isArray(row) || row.path !== path
        || row.version !== version || row.sourcePath !== catalogPublishedFileName(version, "envelope")
        || !Number.isSafeInteger(row.bytes) || row.bytes < 1 || row.bytes > CATALOG_PUBLISHED_FILE_MAX_BYTES
        || typeof row.sha256 !== "string" || !hash.test(row.sha256)
        || typeof row.digest !== "string" || !hash.test(row.digest)
        || typeof row.keyId !== "string" || !/^[a-z0-9][a-z0-9-]{0,47}$/u.test(row.keyId)) return false;
  }
  const head = block.files[block.latestVersion - CATALOG_FEED_MINIMUM_VERSION];
  const latest = block.files[count];
  return ["version", "sourcePath", "bytes", "sha256", "digest", "keyId"].every((key) => head[key] === latest[key]);
}

/**
 * Deploy monotonicity: retain every live immutable file and never regress
 * latest. An advancement must already exist in the live immutable files.
 * A site without a feed may bootstrap only at version 3.
 */
export function assertCatalogFeedNotRegressed({ live = null, candidate = null } = {}) {
  if (live === null || live === undefined) {
    if (candidate !== null && candidate !== undefined
        && (!feedBlockShape(candidate) || candidate.latestVersion !== CATALOG_FEED_MINIMUM_VERSION)) {
      fail("CATALOG_PUBLICATION_FEED_REGRESSION", "catalogFeed");
    }
    return;
  }
  if (!feedBlockShape(live)) fail("CATALOG_PUBLICATION_FEED_REGRESSION", "live.catalogFeed");
  if (!feedBlockShape(candidate)) fail("CATALOG_PUBLICATION_FEED_REGRESSION", "catalogFeed");
  const liveImmutableHighest = CATALOG_FEED_MINIMUM_VERSION + live.files.length - 2;
  if (candidate.latestVersion < live.latestVersion || candidate.latestVersion > liveImmutableHighest) {
    fail("CATALOG_PUBLICATION_FEED_REGRESSION", "catalogFeed.latestVersion");
  }
  const candidateRows = new Map(candidate.files.map((row) => [row?.path, row]));
  live.files.forEach((row, index) => {
    if (!FEED_MANIFEST_PATH.test(row.path)) return;
    const next = candidateRows.get(row.path);
    if (next === undefined || !["version", "sourcePath", "bytes", "sha256", "digest", "keyId"]
      .every((key) => next[key] === row[key])) {
      fail("CATALOG_PUBLICATION_FEED_REGRESSION", `live.catalogFeed.files[${index}]`);
    }
  });
}
