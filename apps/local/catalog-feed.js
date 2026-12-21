/**
 * Signed model-catalog feed for the local companion (K-MANIFEST KC-2a).
 *
 * The feed holds three catalog slots (confirmed, candidate, pending) plus
 * one signed checkpoint for incomplete chains. Checkpoints cannot serve reads.
 *
 * - `readContext()` is the confirmed manifest's context, or this binary's
 *   compiled catalog. Reads move to a newly adopted manifest only after a
 *   refresh run durably wrote an accounting cache stamped with its identity,
 *   or when the manifest has the same cache identity as the current reads.
 * - `beginRun()` hands a refresh run the candidate (pinned for the run, with a
 *   durable breadcrumb written first). A candidate that fails three runs, or
 *   whose run was open when the process died three times, is quarantined.
 * - When enabled, the feed polls one fixed URL with constant headers and no
 *   cookies, credentials, locale, identifiers or conditional validators, and
 *   walks the signed hash chain across version gaps. Every response is
 *   bounded and verified before use; refusals are counted under closed keys.
 *
 * State lives in two owner-only files written through the injected storage
 * (manifests first, then state). Held state that this binary cannot
 * interpret because it may be newer (an unknown file schema, a newer payload
 * schema, an unknown key, or a manifest a newer release would accept) puts
 * the feed in read-only mode: no fetch, no staging and no write to either
 * file, so an older binary never mutates newer state.
 *
 * The module is pure apart from its injected storage, fetch, clock, timers,
 * randomness and crypto. Nothing here reaches an upload, and nothing it
 * returns carries a URL, header, error text, key material or raw token.
 */
import {
  CatalogManifestError,
  assertCatalogManifestSuccessor,
  verifyCatalogEnvelope,
} from "@app-usagemonitor/telemetry-contract/catalog-manifest";

import {
  LocalCatalogContextError,
  cacheMatchesCatalogContext,
  withEquivalentManifestStamps,
} from "../../src/local-catalog-context.js";

export const CATALOG_FEED_STATE_SCHEMA_VERSION = "local-catalog-feed-state-v1";
/** The v1 file remains readable and is written whenever no checkpoint is needed. */
export const CATALOG_MANIFESTS_SCHEMA_VERSION = "local-catalog-manifests-v1";
export const CATALOG_MANIFESTS_CHECKPOINT_SCHEMA_VERSION = "local-catalog-manifests-v2";
export const CATALOG_FEED_USER_AGENT = "TiboTattle-Catalog/1";
/** The reviewed feed path below the public origin (`<origin>/catalog/v1/latest.json`). */
export const CATALOG_FEED_PATH_PREFIX = "/catalog/v1/";
export const CATALOG_FEED_TIMING = Object.freeze({
  intervalMs: 21_600_000,
  intervalJitterMs: 1_800_000,
  minimumAttemptIntervalMs: 3_600_000,
  firstBackoffMs: 3_600_000,
  maximumBackoffMs: 86_400_000,
  backoffJitterFraction: 0.1,
  startupDelayMs: 90_000,
  startupJitterMs: 60_000,
  requestTimeoutMs: 15_000,
  attemptDeadlineMs: 600_000,
  maximumEnvelopeBytes: 1_048_576,
  maximumChainLinks: 32,
  quarantineStrikes: 3,
  maximumQuarantined: 16,
  staleRunMs: 21_600_000,
  maximumTimerMs: 2_147_483_647,
});
export const CATALOG_MANIFESTS_FILE_MAX_BYTES = 4 * 1_048_576 + 8_192;
export const CATALOG_FEED_STATE_FILE_MAX_BYTES = 16_384;
export const CATALOG_FEED_COUNTER_KEYS = Object.freeze([
  "attempts", "unchanged", "adoptedCandidate", "adoptedPending", "activatedPending",
  "confirmed", "confirmedEquivalent", "confirmedOnLoad", "quarantined", "quarantinedSkip",
  "deferredBehindPending", "deferredDuringRun", "runFailed", "abnormalExit",
  "networkError", "timeout", "httpStatus", "redirectRefused", "tooLarge", "bodyInvalid",
  "envelopeInvalid", "keyUntrusted", "signatureInvalid", "payloadInvalid", "schemaInvalid",
  "schemaUnsupported", "displayInvalid", "registryShaMismatch",
  "notAppendOnly", "versionRegression", "versionConflict", "chainTooLong", "chainLinkMismatch",
  "schemaNotUsable", "assertionMismatch", "notCoveringCompiled", "compiledCardsChanged",
  "compatInconsistent", "compatAmbiguous", "extensionsDisabled", "modelIdCollision",
  "heldInvalid", "heldForward", "bundledInvalid", "persistFailed", "verificationError",
]);
export const CATALOG_FEED_STATES = Object.freeze(["disabled", "read_only", "idle", "waiting", "checking"]);
export const CATALOG_FEED_REASONS = Object.freeze([
  "not_production_app", "marker_invalid", "state_newer", "state_unavailable",
  "legacy_accounting_mode", "trusted_keys_invalid",
]);
export const CATALOG_RUN_OUTCOMES = Object.freeze(["committed", "not_attempted", "aborted", "deferred", "failed"]);

const CONFIGURATION_DISABLED_REASONS = new Set(["not_production_app", "marker_invalid"]);
const RUN_OUTCOMES = new Set(CATALOG_RUN_OUTCOMES);
const COUNTER_MAX = 2 ** 31 - 1;
const MAX_MANIFEST_VERSION = 2 ** 31 - 1;
const MAX_TRUSTED_KEYS = 16;
const MAX_BUNDLED_ENVELOPES = 64;
const HEX64 = /^[0-9a-f]{64}$/u;
const CANONICAL_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u;
const MANIFESTS_FILE_KEYS = Object.freeze(["schemaVersion", "confirmed", "candidate", "pending"]);
const CHECKPOINT_FILE_KEYS = Object.freeze([...MANIFESTS_FILE_KEYS, "checkpoint"]);
const STATE_FILE_KEYS = Object.freeze([
  "schemaVersion", "lastAttemptAt", "lastSuccessAt", "consecutiveFailures",
  "candidateRun", "quarantined", "counters",
]);
const SLOT_NAMES = Object.freeze(["confirmed", "candidate", "pending"]);

/** Port refusal codes to their closed counters; anything else is `verificationError`. */
const PORT_ERROR_COUNTERS = new Map([
  ["CATALOG_ENVELOPE_TOO_LARGE", "tooLarge"],
  ["CATALOG_ENVELOPE_INVALID", "envelopeInvalid"],
  ["CATALOG_KEY_UNTRUSTED", "keyUntrusted"],
  ["CATALOG_SIGNATURE_INVALID", "signatureInvalid"],
  ["CATALOG_PAYLOAD_TOO_LARGE", "payloadInvalid"],
  ["CATALOG_PAYLOAD_NOT_CANONICAL", "payloadInvalid"],
  ["CATALOG_SCHEMA_VERSION_UNSUPPORTED", "schemaUnsupported"],
  ["CATALOG_SCHEMA_INVALID", "schemaInvalid"],
  ["CATALOG_TOKEN_OUT_OF_GRAMMAR", "schemaInvalid"],
  ["CATALOG_PRICE_CARDS_INVALID", "schemaInvalid"],
  ["CATALOG_DISPLAY_INVALID", "displayInvalid"],
  ["CATALOG_REGISTRY_SHA_MISMATCH", "registryShaMismatch"],
  ["CATALOG_VERSION_GAP", "notAppendOnly"],
  ["CATALOG_CHAIN_MISMATCH", "notAppendOnly"],
  ["CATALOG_NOT_APPEND_ONLY", "notAppendOnly"],
  ["CATALOG_VERSION_REGRESSION", "versionRegression"],
  ["CATALOG_COMPILED_NOT_COVERED", "notCoveringCompiled"],
]);
/** Local context refusals to their closed counters (the camelCase of the code). */
const CONTEXT_ERROR_COUNTERS = new Map([
  ["schema_not_usable", "schemaNotUsable"],
  ["assertion_mismatch", "assertionMismatch"],
  ["not_covering_compiled", "notCoveringCompiled"],
  ["compiled_cards_changed", "compiledCardsChanged"],
  ["compat_inconsistent", "compatInconsistent"],
  ["compat_ambiguous", "compatAmbiguous"],
  ["extensions_disabled", "extensionsDisabled"],
  ["model_id_collision", "modelIdCollision"],
]);

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    && Object.getPrototypeOf(value) === Object.prototype;
}

function hasExactKeys(value, keys) {
  if (!isRecord(value)) return false;
  const actual = Object.keys(value);
  return actual.length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}

function requireFunction(value, name) {
  if (typeof value !== "function") throw new TypeError(`${name} must be a function`);
  return value;
}

function canonicalHttpsOrigin(value) {
  if (typeof value !== "string" || value.length === 0 || value.length > 256) return false;
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    return false;
  }
  return parsed.protocol === "https:"
    && parsed.hostname !== ""
    && parsed.username === ""
    && parsed.password === ""
    && parsed.pathname === "/"
    && parsed.search === ""
    && parsed.hash === ""
    && parsed.origin === value;
}

function validFeedConfiguration(feed) {
  if (hasExactKeys(feed, ["status", "channel", "origin"])) {
    return feed.status === "enabled" && feed.channel === "production" && canonicalHttpsOrigin(feed.origin);
  }
  return hasExactKeys(feed, ["status", "reason"])
    && feed.status === "disabled"
    && CONFIGURATION_DISABLED_REASONS.has(feed.reason);
}

function canonicalInstant(value) {
  return typeof value === "string" && CANONICAL_INSTANT.test(value)
    && new Date(value).toISOString() === value;
}

function boundedCount(value) {
  return Number.isSafeInteger(value) && value >= 0 && value <= COUNTER_MAX;
}

function manifestStamp(value) {
  return hasExactKeys(value, ["version", "digest"])
    && Number.isSafeInteger(value.version) && value.version >= 1 && value.version <= MAX_MANIFEST_VERSION
    && typeof value.digest === "string" && HEX64.test(value.digest);
}

function freshCounters() {
  return Object.fromEntries(CATALOG_FEED_COUNTER_KEYS.map((key) => [key, 0]));
}

function freshState() {
  return {
    lastAttemptAt: null,
    lastSuccessAt: null,
    consecutiveFailures: 0,
    candidateRun: null,
    quarantined: [],
    counters: freshCounters(),
  };
}

/** The known state-file shape, or null when it is malformed. */
function parseStateFile(value) {
  if (!hasExactKeys(value, STATE_FILE_KEYS)) return null;
  const { lastAttemptAt, lastSuccessAt, consecutiveFailures, candidateRun, quarantined, counters } = value;
  if ((lastAttemptAt !== null && !canonicalInstant(lastAttemptAt))
      || (lastSuccessAt !== null && !canonicalInstant(lastSuccessAt))
      || !boundedCount(consecutiveFailures)) {
    return null;
  }
  if (candidateRun !== null
      && !(hasExactKeys(candidateRun, ["digest", "strikes", "open"])
        && typeof candidateRun.digest === "string" && HEX64.test(candidateRun.digest)
        && [0, 1, 2].includes(candidateRun.strikes)
        && typeof candidateRun.open === "boolean")) {
    return null;
  }
  if (!Array.isArray(quarantined) || quarantined.length > CATALOG_FEED_TIMING.maximumQuarantined
      || !quarantined.every(manifestStamp)) {
    return null;
  }
  if (!hasExactKeys(counters, CATALOG_FEED_COUNTER_KEYS)
      || !CATALOG_FEED_COUNTER_KEYS.every((key) => boundedCount(counters[key]))) {
    return null;
  }
  return {
    lastAttemptAt,
    lastSuccessAt,
    consecutiveFailures,
    candidateRun: candidateRun === null ? null : { ...candidateRun },
    quarantined: quarantined.map(({ version, digest }) => ({ version, digest })),
    counters: Object.fromEntries(CATALOG_FEED_COUNTER_KEYS.map((key) => [key, counters[key]])),
  };
}

/** The known manifests-file shape, or null when it is malformed (slots are verified later). */
function parseManifestsFile(value) {
  const hasCheckpoint = value.schemaVersion === CATALOG_MANIFESTS_CHECKPOINT_SCHEMA_VERSION;
  if (!hasExactKeys(value, hasCheckpoint ? CHECKPOINT_FILE_KEYS : MANIFESTS_FILE_KEYS)) return null;
  for (const name of SLOT_NAMES) {
    if (value[name] !== null && !isRecord(value[name])) return null;
  }
  return {
    confirmed: value.confirmed, candidate: value.candidate, pending: value.pending,
    checkpoint: hasCheckpoint ? value.checkpoint : null,
    hasCheckpoint,
  };
}

function classifyManifestsFile(text) {
  if (text === null) return { status: "absent", value: null };
  let parsed;
  try { parsed = JSON.parse(text); } catch { return { status: "malformed", value: null }; }
  if (!isRecord(parsed) || typeof parsed.schemaVersion !== "string") {
    return { status: "malformed", value: null };
  }
  if (![CATALOG_MANIFESTS_SCHEMA_VERSION, CATALOG_MANIFESTS_CHECKPOINT_SCHEMA_VERSION].includes(parsed.schemaVersion)) {
    return { status: "newer", value: null };
  }
  const value = parseManifestsFile(parsed);
  return value === null ? { status: "malformed", value: null } : { status: "ok", value };
}

/**
 * Classify an owner-only file read. `newer` = an unknown `schemaVersion`
 * (read-only); `unavailable` = an unreadable file (read-only); `malformed`
 * with the known schema is treated as absent and overwritten at its next write.
 */
function classifyFileText(text, schemaVersion, parse) {
  if (text === null) return { status: "absent", value: null };
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { status: "malformed", value: null };
  }
  if (!isRecord(parsed) || typeof parsed.schemaVersion !== "string") return { status: "malformed", value: null };
  if (parsed.schemaVersion !== schemaVersion) return { status: "newer", value: null };
  const value = parse(parsed);
  return value === null ? { status: "malformed", value: null } : { status: "ok", value };
}

function sameCacheIdentity(left, right) {
  const leftManifest = left.priceCatalogManifest ?? null;
  const rightManifest = right.priceCatalogManifest ?? null;
  return left.priceRegistryVersion === right.priceRegistryVersion
    && left.priceRegistryObservedAt === right.priceRegistryObservedAt
    && (leftManifest === null
      ? rightManifest === null
      : rightManifest !== null
        && leftManifest.version === rightManifest.version
        && leftManifest.digest === rightManifest.digest);
}

function contextFingerprint(context) {
  return JSON.stringify([
    context.identityKey,
    context.source,
    context.manifestVersion,
    context.manifestDigest,
    context.equivalentManifestStamps,
  ]);
}

/**
 * Create the feed. The constructor validates every argument (TypeError on
 * misuse) and performs no I/O; `ready()` loads, `start()` arms timers.
 */
export function createCatalogManifestFeed({
  feed,
  trustedKeys,
  bundledEnvelopes,
  releaseAnchor = null,
  crypto,
  createContext,
  compiledContext,
  storage,
  manifestsFile,
  stateFile,
  readStoredCacheIdentity = async () => null,
  fetch = null,
  now = () => Date.now(),
  setTimer = setTimeout,
  clearTimer = clearTimeout,
  random = Math.random,
  pinCompiled = false,
  onReadContextChange = () => {},
} = {}) {
  if (!validFeedConfiguration(feed)) throw new TypeError("feed must be an enabled or disabled feed configuration");
  if (!Array.isArray(trustedKeys) || trustedKeys.length > MAX_TRUSTED_KEYS
      || !trustedKeys.every((entry) => isRecord(entry)
        && typeof entry.keyId === "string" && typeof entry.publicKey === "string")) {
    throw new TypeError("trustedKeys must be a list of { keyId, publicKey }");
  }
  if (!Array.isArray(bundledEnvelopes) || bundledEnvelopes.length > MAX_BUNDLED_ENVELOPES
      || !bundledEnvelopes.every(isRecord)) {
    throw new TypeError("bundledEnvelopes must be a list of envelope objects");
  }
  if (releaseAnchor !== null && !manifestStamp(releaseAnchor)) {
    throw new TypeError("releaseAnchor must be a manifest stamp");
  }
  if (crypto === null || typeof crypto !== "object") {
    throw new TypeError("crypto must provide digest and verifySignature");
  }
  requireFunction(crypto.digest, "crypto.digest");
  requireFunction(crypto.verifySignature, "crypto.verifySignature");
  requireFunction(createContext, "createContext");
  // A compiled-identity context carries no manifest and no transport.
  withEquivalentManifestStamps(compiledContext, []);
  if (compiledContext.cacheIdentity.priceCatalogManifest !== null || compiledContext.transport !== null) {
    throw new TypeError("compiledContext must be the compiled catalog context");
  }
  if (storage === null || typeof storage !== "object") throw new TypeError("storage must be an object");
  requireFunction(storage.readSettingsText, "storage.readSettingsText");
  requireFunction(storage.writeSettingsText, "storage.writeSettingsText");
  if (typeof manifestsFile !== "string" || manifestsFile.length === 0
      || typeof stateFile !== "string" || stateFile.length === 0 || manifestsFile === stateFile) {
    throw new TypeError("manifestsFile and stateFile must be distinct paths");
  }
  requireFunction(readStoredCacheIdentity, "readStoredCacheIdentity");
  if (feed.status === "enabled") requireFunction(fetch, "fetch");
  else if (fetch !== null) requireFunction(fetch, "fetch");
  requireFunction(now, "now");
  requireFunction(setTimer, "setTimer");
  requireFunction(clearTimer, "clearTimer");
  requireFunction(random, "random");
  if (typeof pinCompiled !== "boolean") throw new TypeError("pinCompiled must be a boolean");
  requireFunction(onReadContextChange, "onReadContextChange");

  const T = CATALOG_FEED_TIMING;
  const keys = Object.freeze(trustedKeys.map((entry) => Object.freeze({ ...entry })));
  const bundledInputs = Object.freeze([...bundledEnvelopes]);
  const anchor = releaseAnchor === null ? null : Object.freeze({ ...releaseAnchor });
  const fetchImpl = fetch;
  const digestOf = crypto.digest;
  const verificationOptions = Object.freeze({
    trustedKeys: keys,
    digest: crypto.digest,
    verifySignature: crypto.verifySignature,
  });

  let readyPromise = null;
  let readyDone = false;
  let started = false;
  let closed = false;
  let closePromise = null;
  let readOnlyReason = null;
  let keysInvalid = false;
  const slots = { confirmed: null, candidate: null, pending: null };
  let bundled = [];
  let bundledBest = null;
  let state = freshState();
  let currentReadContext = compiledContext;
  const openRuns = new Set();
  const deferred = { attempt: false, activation: false };
  let attemptTimer = null;
  let pendingTimer = null;
  let nextAttemptAtMs = null;
  let attemptInFlight = null;
  let attemptController = null;
  let attemptAbortReason = null;
  // A checkpoint is non-adoptable. Its signed intermediate is verified on
  // load and is only used after the fetched target and held base both match.
  let chainProgress = null;
  let checkpoint = null;
  let continuationPending = false;
  let manifestsSeq = 0;
  let manifestsWrittenSeq = 0;
  let stateSeq = 0;
  let stateWrittenSeq = 0;
  let queue = Promise.resolve();

  // ---------------------------------------------------------------------------
  // Small helpers
  // ---------------------------------------------------------------------------

  function nowMs() {
    const value = Number(now());
    return Number.isFinite(value) ? value : Date.now();
  }

  function randomUnit() {
    const value = Number(random());
    return Number.isFinite(value) ? Math.min(Math.max(value, 0), 1) : 0;
  }

  function iso(ms) {
    return new Date(ms).toISOString();
  }

  function exclusive(task) {
    const run = queue.then(task, task);
    queue = run.catch(() => {});
    return run;
  }

  function markManifests() {
    manifestsSeq += 1;
  }

  function markState() {
    stateSeq += 1;
  }

  function count(key) {
    state.counters[key] = Math.min(state.counters[key] + 1, COUNTER_MAX);
    markState();
  }

  function canWrite() {
    return readOnlyReason === null && !pinCompiled && !keysInvalid;
  }

  /** Staging (adopting, activating, confirming, breadcrumbs) needs writable, unpinned state. */
  function stagingAllowed() {
    return readyDone && !closed && canWrite();
  }

  function pollingAllowed() {
    return feed.status === "enabled" && stagingAllowed();
  }

  function enterReadOnly(reason) {
    if (readOnlyReason === null) readOnlyReason = reason;
  }

  function disableForTrustedKeys() {
    keysInvalid = true;
    clearAttemptTimer();
    clearPendingTimer();
  }

  function isQuarantined(digest) {
    return state.quarantined.some((entry) => entry.digest === digest);
  }

  function activateAtMs(slot) {
    return Date.parse(slot.activateAt);
  }

  function makeSlot(verified, context, envelope, source) {
    return Object.freeze({
      version: verified.version,
      digest: verified.digest,
      activateAt: verified.manifest.activateAt,
      manifest: verified.manifest,
      envelope,
      context,
      source,
    });
  }

  function topSlot() {
    let top = null;
    for (const slot of [slots.pending, slots.candidate, slots.confirmed, bundledBest]) {
      if (slot !== null && (top === null || slot.version > top.version)) top = slot;
    }
    return top;
  }

  function isBelowOrConflictsWithAnchor(stamp) {
    return anchor !== null && (stamp.version < anchor.version
      || (stamp.version === anchor.version && stamp.digest !== anchor.digest)
      || (stamp.version === anchor.version + 1
        && (stamp.manifest.previousVersion !== anchor.version || stamp.manifest.previousDigest !== anchor.digest)));
  }

  function counterForError(error) {
    if (error instanceof LocalCatalogContextError) return CONTEXT_ERROR_COUNTERS.get(error.code) ?? "verificationError";
    if (error instanceof CatalogManifestError) return PORT_ERROR_COUNTERS.get(error.code) ?? "verificationError";
    return "verificationError";
  }

  function isTrustedKeysFault(error) {
    return error instanceof CatalogManifestError && error.code === "CATALOG_TRUSTED_KEYS_INVALID";
  }

  async function verifyText(text) {
    return verifyCatalogEnvelope(text, verificationOptions);
  }

  /** Verify an envelope and build its context; never throws. */
  async function verifyAndContext(envelopeText, source) {
    let verified;
    try {
      verified = await verifyText(envelopeText);
    } catch (error) {
      return { ok: false, error, stage: "verify" };
    }
    const contextSource = typeof source === "function" ? source(verified) : source;
    let context;
    try {
      context = await createContext({ verified, source: contextSource });
    } catch (error) {
      return { ok: false, error, stage: "context" };
    }
    return { ok: true, verified, context, source: contextSource };
  }

  async function successorHolds(held, next) {
    try {
      await assertCatalogManifestSuccessor({
        held: held.manifest,
        heldDigest: held.digest,
        next: next.manifest,
        digest: digestOf,
      });
      return true;
    } catch {
      return false;
    }
  }

  // ---------------------------------------------------------------------------
  // Read context
  // ---------------------------------------------------------------------------

  function equivalentStamps() {
    const stamps = [];
    for (const slot of [...bundled, slots.confirmed, slots.candidate, slots.pending]) {
      if (slot !== null && slot.context.equivalence === "compiled_equivalent") {
        stamps.push({ version: slot.version, digest: slot.digest });
      }
    }
    return stamps;
  }

  function computeReadContext() {
    if (pinCompiled || keysInvalid) return compiledContext;
    const base = readOnlyReason === null
      ? slots.confirmed?.context ?? compiledContext
      : slots.confirmed?.context ?? bundledBest?.context ?? compiledContext;
    const stamps = equivalentStamps();
    return stamps.length === 0 ? base : withEquivalentManifestStamps(base, stamps);
  }

  function notifyReadContextChange() {
    try {
      onReadContextChange();
    } catch {
      // Content-free notification; a consumer fault never affects the feed.
    }
  }

  /** Recompute reads; notify (after ready) when the observable context changed. */
  function refreshReadContext() {
    const previous = currentReadContext;
    currentReadContext = computeReadContext();
    if (readyDone && contextFingerprint(previous) !== contextFingerprint(currentReadContext)) {
      notifyReadContextChange();
    }
  }

  function readContext() {
    return readyDone ? currentReadContext : compiledContext;
  }

  // ---------------------------------------------------------------------------
  // Slot mutations (memory only; the caller persists)
  // ---------------------------------------------------------------------------

  function setSlot(name, slot) {
    if (slots[name] !== slot) {
      slots[name] = slot;
      markManifests();
      invalidateCheckpointIfBaseChanged();
    }
  }

  function dropSlot(name) {
    if (slots[name] !== null) {
      slots[name] = null;
      markManifests();
      invalidateCheckpointIfBaseChanged();
      count("heldInvalid");
    }
  }

  function clearCandidateRun() {
    if (state.candidateRun !== null) {
      state.candidateRun = null;
      markState();
    }
  }

  /** Confirm the candidate: reads move to it now; the write order is manifests, then state. */
  function confirmCandidate(counter) {
    setSlot("confirmed", slots.candidate);
    setSlot("candidate", null);
    clearCandidateRun();
    count(counter);
    refreshReadContext();
  }

  /** A candidate with the read context's cache identity needs no run. */
  function confirmIfEquivalent() {
    const candidate = slots.candidate;
    if (candidate !== null && sameCacheIdentity(candidate.context.cacheIdentity, currentReadContext.cacheIdentity)) {
      confirmCandidate("confirmedEquivalent");
    }
  }

  function activatePendingNow() {
    const pending = slots.pending;
    setSlot("candidate", pending);
    setSlot("pending", null);
    clearCandidateRun();
    count("activatedPending");
  }

  function quarantineCandidate() {
    const candidate = slots.candidate;
    state.quarantined = [
      ...state.quarantined.filter((entry) => entry.digest !== candidate.digest),
      { version: candidate.version, digest: candidate.digest },
    ].slice(-T.maximumQuarantined);
    markState();
    setSlot("candidate", null);
    clearCandidateRun();
    count("quarantined");
  }

  function recordSuccess() {
    state.lastSuccessAt = iso(nowMs());
    state.consecutiveFailures = 0;
    markState();
  }

  function recordFailure() {
    state.consecutiveFailures = Math.min(state.consecutiveFailures + 1, COUNTER_MAX);
    markState();
  }

  // ---------------------------------------------------------------------------
  // Persistence
  // ---------------------------------------------------------------------------

  function manifestsFileText() {
    return JSON.stringify({
      schemaVersion: checkpoint === null ? CATALOG_MANIFESTS_SCHEMA_VERSION : CATALOG_MANIFESTS_CHECKPOINT_SCHEMA_VERSION,
      confirmed: slots.confirmed?.envelope ?? null,
      candidate: slots.candidate?.envelope ?? null,
      pending: slots.pending?.envelope ?? null,
      ...(checkpoint === null ? {} : { checkpoint }),
    });
  }

  function baseStamp() {
    const top = topSlot();
    return top === null ? anchor : { version: top.version, digest: top.digest };
  }

  function proofKey(base, target) {
    return JSON.stringify([base?.version ?? null, base?.digest ?? null, target.version, target.digest]);
  }

  function sameBase(left, right) {
    return left === null ? right === null
      : right !== null && left.version === right.version && left.digest === right.digest;
  }

  function clearCheckpoint() {
    chainProgress = null;
    if (checkpoint !== null) {
      checkpoint = null;
      markManifests();
    }
  }

  function invalidateCheckpointIfBaseChanged() {
    if (checkpoint !== null && !sameBase(checkpoint.base, baseStamp())) clearCheckpoint();
  }

  // Serialize the non-adoptable checkpoint with other state changes. A
  // concurrent run may have changed the base since this proof began.
  async function saveCheckpoint(base, target, envelope, signal) {
    if (base === null) return;
    await exclusive(async () => {
      if (closed || signal.aborted || !canWrite() || proofKey(baseStamp(), target) !== proofKey(base, target)) return;
      const before = checkpoint;
      checkpoint = {
        base: base === null ? null : { version: base.version, digest: base.digest },
        target: { version: target.version, digest: target.digest },
        previous: envelope,
      };
      markManifests();
      const written = await persistNow();
      if (written.manifests === "failed") {
        checkpoint = before;
        markManifests();
      }
    });
  }

  function stateFileText(overrides = {}) {
    const merged = { ...state, ...overrides };
    return JSON.stringify({
      schemaVersion: CATALOG_FEED_STATE_SCHEMA_VERSION,
      lastAttemptAt: merged.lastAttemptAt,
      lastSuccessAt: merged.lastSuccessAt,
      consecutiveFailures: merged.consecutiveFailures,
      candidateRun: merged.candidateRun,
      quarantined: merged.quarantined,
      counters: Object.fromEntries(CATALOG_FEED_COUNTER_KEYS.map((key) => [key, merged.counters[key]])),
    });
  }

  function dirty() {
    return manifestsSeq !== manifestsWrittenSeq || stateSeq !== stateWrittenSeq;
  }

  /**
   * Write the manifests file (only when its slots changed), then the state
   * file. Returns `{ manifests, state }`, each `"written" | "skipped" |
   * "failed"`. A failure counts `persistFailed`; memory stays as it is and
   * the write is retried at the next persist or at `close()`.
   */
  async function persistNow({ stateOverrides = null } = {}) {
    if (!canWrite()) return { manifests: "skipped", state: "skipped" };
    let manifests = "skipped";
    if (manifestsSeq !== manifestsWrittenSeq) {
      const seq = manifestsSeq;
      try {
        await storage.writeSettingsText({
          settingsFile: manifestsFile,
          text: manifestsFileText(),
          maximumBytes: CATALOG_MANIFESTS_FILE_MAX_BYTES,
        });
        manifestsWrittenSeq = seq;
        manifests = "written";
      } catch {
        count("persistFailed");
        return { manifests: "failed", state: "skipped" };
      }
    }
    const seq = stateSeq;
    try {
      await storage.writeSettingsText({
        settingsFile: stateFile,
        text: stateFileText(stateOverrides ?? {}),
        maximumBytes: CATALOG_FEED_STATE_FILE_MAX_BYTES,
      });
      if (stateOverrides === null) stateWrittenSeq = seq;
      return { manifests, state: "written" };
    } catch {
      count("persistFailed");
      return { manifests, state: "failed" };
    }
  }

  async function persistBestEffort() {
    if (dirty()) await persistNow();
  }

  async function readOwnerOnlyText(settingsFile, maximumBytes) {
    try {
      const text = await storage.readSettingsText({ settingsFile, maximumBytes });
      return text === null || typeof text === "string" ? { ok: true, text } : { ok: false, text: null };
    } catch {
      return { ok: false, text: null };
    }
  }

  // ---------------------------------------------------------------------------
  // Load (ready)
  // ---------------------------------------------------------------------------

  /** Classify a held-slot failure (forward = keep on disk, read-only; integrity = drop). */
  function classifyHeldFailure(error) {
    if (isTrustedKeysFault(error)) return "trust";
    if (error instanceof CatalogManifestError) {
      return error.code === "CATALOG_SCHEMA_VERSION_UNSUPPORTED" || error.code === "CATALOG_KEY_UNTRUSTED"
        ? "forward"
        : "integrity";
    }
    if (error instanceof LocalCatalogContextError) return error.forward ? "forward" : "integrity";
    // An unexpected fault is never a reason to drop held state.
    return "unknown";
  }

  async function loadBundled() {
    const loaded = [];
    for (const envelope of bundledInputs) {
      let text;
      try {
        text = JSON.stringify(envelope);
      } catch {
        count("bundledInvalid");
        continue;
      }
      const result = await verifyAndContext(text, "bundled");
      if (!result.ok) {
        if (isTrustedKeysFault(result.error)) {
          disableForTrustedKeys();
          count("verificationError");
          return;
        }
        count(result.error instanceof LocalCatalogContextError ? counterForError(result.error) : "bundledInvalid");
        continue;
      }
      if (isBelowOrConflictsWithAnchor(result.verified)) {
        count("bundledInvalid");
        continue;
      }
      if (anchor !== null) {
        const previous = loaded.at(-1) ?? null;
        if ((previous === null && result.verified.version !== anchor.version)
            || (previous !== null && !(await successorHolds(previous, result.verified)))) {
          count("bundledInvalid");
          continue;
        }
      }
      if (loaded.length > 0 && result.verified.version <= loaded.at(-1).version) {
        // The reviewed list is strictly ascending; a duplicate or out-of-order entry is not used.
        count("bundledInvalid");
        continue;
      }
      loaded.push(makeSlot(result.verified, result.context, JSON.parse(text), "bundled"));
    }
    bundled = loaded;
    bundledBest = loaded.at(-1) ?? null;
  }

  async function loadHeldSlots(held) {
    const bundledDigests = new Set(bundled.map((slot) => slot.digest));
    for (const name of SLOT_NAMES) {
      const envelope = held[name];
      if (envelope === null) continue;
      let text;
      try {
        text = JSON.stringify(envelope);
      } catch {
        dropSlotBeforeLoad();
        continue;
      }
      const result = await verifyAndContext(text,
        (verified) => (bundledDigests.has(verified.digest) ? "bundled" : "fetched"));
      if (result.ok) {
        if (isBelowOrConflictsWithAnchor(result.verified)) {
          dropSlotBeforeLoad();
          continue;
        }
        slots[name] = makeSlot(result.verified, result.context, JSON.parse(text), result.source);
        continue;
      }
      const kind = classifyHeldFailure(result.error);
      if (kind === "trust") {
        disableForTrustedKeys();
        count("verificationError");
        return;
      }
      if (kind === "forward") {
        count("heldForward");
        enterReadOnly("state_newer");
      } else if (kind === "unknown") {
        count("verificationError");
        enterReadOnly("state_unavailable");
      } else {
        dropSlotBeforeLoad();
      }
    }
  }

  async function loadCheckpoint(raw) {
    const discard = () => {
      markManifests();
      count("heldInvalid");
    };
    if (!hasExactKeys(raw, ["base", "target", "previous"])
        || !manifestStamp(raw.base) || !manifestStamp(raw.target) || !isRecord(raw.previous)) {
      discard();
      return;
    }
    const base = baseStamp();
    if (base === null || raw.base.version !== base.version || raw.base.digest !== base.digest
        || raw.target.version <= base.version + 1) {
      discard();
      return;
    }
    let previous;
    try {
      previous = await verifyText(JSON.stringify(raw.previous));
    } catch (error) {
      const kind = classifyHeldFailure(error);
      if (kind === "trust") {
        disableForTrustedKeys();
        count("verificationError");
      } else if (kind === "forward") {
        count("heldForward");
        enterReadOnly("state_newer");
      } else if (kind === "unknown") {
        count("verificationError");
        enterReadOnly("state_unavailable");
      } else {
        discard();
      }
      return;
    }
    if (isBelowOrConflictsWithAnchor(previous) || previous.version <= base.version
        || previous.version >= raw.target.version) {
      discard();
      return;
    }
    if (previous.version === base.version + 1) {
      const top = topSlot();
      const linked = top === null
        ? previous.manifest.previousVersion === base.version && previous.manifest.previousDigest === base.digest
        : await successorHolds(top, previous);
      if (!linked) {
        discard();
        return;
      }
    }
    checkpoint = raw;
    chainProgress = { key: proofKey(base, raw.target), previous, envelope: raw.previous };
  }

  /** A held slot that failed integrity is not loaded; the file is rewritten without it. */
  function dropSlotBeforeLoad() {
    markManifests();
    count("heldInvalid");
  }

  async function enforceOrder() {
    if (slots.confirmed !== null && slots.candidate !== null
        && slots.candidate.version <= slots.confirmed.version) {
      dropSlot("candidate");
    }
    let below = slots.candidate ?? slots.confirmed;
    if (below !== null && slots.pending !== null && slots.pending.version <= below.version) dropSlot("pending");
    if (slots.confirmed !== null && slots.candidate !== null
        && slots.candidate.version === slots.confirmed.version + 1
        && !(await successorHolds(slots.confirmed, slots.candidate))) {
      dropSlot("candidate");
    }
    below = slots.candidate ?? slots.confirmed;
    if (below !== null && slots.pending !== null
        && slots.pending.version === below.version + 1
        && !(await successorHolds(below, slots.pending))) {
      dropSlot("pending");
    }
  }

  /** §5.6 step 5: a newer bundled manifest is staged; an equal-version conflict prefers bundled. */
  async function stageBundled() {
    const best = bundledBest;
    if (best === null || isQuarantined(best.digest)) return;
    const confirmed = slots.confirmed;
    if (confirmed !== null && best.version === confirmed.version) {
      if (best.digest !== confirmed.digest) {
        count("versionConflict");
        setSlot("confirmed", best);
        await enforceOrder();
      }
      return;
    }
    if (confirmed !== null && best.version < confirmed.version) return;
    const candidate = slots.candidate;
    if (candidate !== null
        && (candidate.version > best.version || candidate.digest === best.digest)) {
      return;
    }
    setSlot("candidate", best);
    clearCandidateRun();
    if (slots.pending !== null
        && (slots.pending.version <= best.version
          || (slots.pending.version === best.version + 1 && !(await successorHolds(best, slots.pending))))) {
      dropSlot("pending");
    }
  }

  async function selfHealFromStoredCache() {
    if (slots.candidate === null) return;
    let stamp = null;
    try {
      stamp = await readStoredCacheIdentity();
    } catch {
      stamp = null;
    }
    if (stamp === null || slots.candidate === null) return;
    let matchesCandidate = false;
    let matchesReads = false;
    try {
      matchesCandidate = cacheMatchesCatalogContext(stamp, slots.candidate.context);
      matchesReads = cacheMatchesCatalogContext(stamp, currentReadContext);
    } catch {
      return;
    }
    if (matchesCandidate && !matchesReads) confirmCandidate("confirmedOnLoad");
  }

  function accountForCrashedRun() {
    const crumb = state.candidateRun;
    if (crumb === null) return;
    const candidate = slots.candidate;
    if (candidate === null || crumb.digest !== candidate.digest) {
      clearCandidateRun();
      return;
    }
    if (!crumb.open) return;
    const strikes = crumb.strikes + 1;
    count("abnormalExit");
    if (strikes >= T.quarantineStrikes) {
      quarantineCandidate();
      return;
    }
    state.candidateRun = { digest: crumb.digest, strikes, open: false };
    markState();
  }

  async function load() {
    // 1. Bundled envelopes (code-shipped, re-verified every load).
    await loadBundled();

    // 2. Files: manifests first, then state.
    const manifestsRead = await readOwnerOnlyText(manifestsFile, CATALOG_MANIFESTS_FILE_MAX_BYTES);
    const stateRead = await readOwnerOnlyText(stateFile, CATALOG_FEED_STATE_FILE_MAX_BYTES);
    const manifestsFileState = manifestsRead.ok
      ? classifyManifestsFile(manifestsRead.text)
      : { status: "unavailable", value: null };
    const stateFileState = stateRead.ok
      ? classifyFileText(stateRead.text, CATALOG_FEED_STATE_SCHEMA_VERSION, parseStateFile)
      : { status: "unavailable", value: null };
    for (const fileState of [manifestsFileState, stateFileState]) {
      if (fileState.status === "newer") enterReadOnly("state_newer");
      if (fileState.status === "unavailable") enterReadOnly("state_unavailable");
    }
    if (stateFileState.status === "ok") state = stateFileState.value;

    // 3. Held slots, re-verified and classified.
    if (!keysInvalid && manifestsFileState.status === "ok") await loadHeldSlots(manifestsFileState.value);
    if (!keysInvalid && canWrite()) {
      for (const name of SLOT_NAMES) {
        if (slots[name] !== null && isQuarantined(slots[name].digest)) dropSlot(name);
      }
    }

    // 4. Order and adjacent lineage.
    if (!keysInvalid) await enforceOrder();
    if (!keysInvalid && manifestsFileState.status === "ok" && manifestsFileState.value.hasCheckpoint) {
      await loadCheckpoint(manifestsFileState.value.checkpoint);
    }

    const staging = canWrite();
    // 5. Bundled versus confirmed; 6. pending activation.
    if (staging) {
      await stageBundled();
      if (slots.pending !== null && activateAtMs(slots.pending) <= nowMs()) activatePendingNow();
    }

    // 7. Read context (with compiled-equivalent manifest stamps).
    currentReadContext = computeReadContext();

    if (staging) {
      // 8. Equivalent fast path; 9. self-heal from the stored cache stamp.
      confirmIfEquivalent();
      await selfHealFromStoredCache();
      // 10. Crash accounting for a run that never ended.
      accountForCrashedRun();
    }

    // 11. Persist only what changed, never in read-only or pinned mode, never after close.
    if (staging && !closed && dirty()) await persistNow();
  }

  function ready() {
    if (readyPromise === null) {
      readyPromise = exclusive(async () => {
        try {
          await load();
        } catch {
          // An unexpected load fault leaves nothing writable and reads compiled.
          enterReadOnly("state_unavailable");
          currentReadContext = computeReadContext();
        }
        readyDone = true;
        if (contextFingerprint(currentReadContext) !== contextFingerprint(compiledContext)) {
          notifyReadContextChange();
        }
      });
    }
    return readyPromise;
  }

  // ---------------------------------------------------------------------------
  // Runs (D-C, D-S)
  // ---------------------------------------------------------------------------

  function isBlockingRun(run, atMs = nowMs()) {
    return atMs - run.startedAtMs < T.staleRunMs;
  }

  /**
   * The instant the earliest still-blocking open run turns stale, or null
   * when no open run blocks. Runs that are already stale are ignored, so the
   * result is always later than `atMs`: a deferral can never re-arm at an
   * instant that has passed.
   */
  function blockingRunStaleAtMs(atMs = nowMs()) {
    let earliest = null;
    for (const run of openRuns) {
      if (!isBlockingRun(run, atMs)) continue;
      const staleAt = run.startedAtMs + T.staleRunMs;
      if (earliest === null || staleAt < earliest) earliest = staleAt;
    }
    return earliest;
  }

  function hasBlockingRun() {
    return blockingRunStaleAtMs() !== null;
  }

  function safeMatch(stamp, context) {
    try {
      return cacheMatchesCatalogContext(stamp, context);
    } catch {
      return false;
    }
  }

  async function assertOutcome(outcome) {
    if (!RUN_OUTCOMES.has(outcome)) throw new TypeError("outcome must be a catalog run outcome");
  }

  function pinnedRun() {
    const context = readContext();
    return Object.freeze({
      context,
      readContext: context,
      observeCacheIdentity: () => false,
      end: async ({ outcome } = {}) => assertOutcome(outcome),
    });
  }

  function exercisingRun(candidate) {
    const run = {
      candidate,
      startedAtMs: nowMs(),
      ended: false,
      confirmedByRun: false,
    };
    const readsAtStart = readContext();
    const observeCacheIdentity = (stamp) => {
      if (run.confirmedByRun) return safeMatch(stamp, candidate.context);
      if (run.ended || closed || !stagingAllowed() || slots.candidate !== candidate) return false;
      if (!safeMatch(stamp, candidate.context)) return false;
      run.confirmedByRun = true;
      confirmCandidate("confirmed");
      void exclusive(() => persistNow());
      return true;
    };
    const end = async ({ outcome } = {}) => {
      await assertOutcome(outcome);
      if (run.ended) return;
      run.ended = true;
      openRuns.delete(run);
      if (closed) return;
      await exclusive(async () => {
        if (closed || !canWrite()) return;
        const crumb = state.candidateRun;
        if (slots.candidate === candidate && crumb !== null && crumb.digest === candidate.digest) {
          const stillExercised = [...openRuns].some((other) => other.candidate === candidate);
          const strikes = crumb.strikes + (outcome === "failed" ? 1 : 0);
          if (outcome === "failed") count("runFailed");
          if (strikes >= T.quarantineStrikes) {
            quarantineCandidate();
          } else {
            state.candidateRun = { digest: crumb.digest, strikes, open: stillExercised && crumb.open };
            markState();
          }
        }
        await persistBestEffort();
      });
      if (!hasBlockingRun()) runDeferredWork();
    };
    openRuns.add(run);
    return Object.freeze({
      context: candidate.context,
      readContext: readsAtStart,
      observeCacheIdentity,
      end,
    });
  }

  async function beginRun() {
    await ready();
    if (closed || !stagingAllowed() || slots.candidate === null) return pinnedRun();
    return exclusive(async () => {
      const candidate = slots.candidate;
      if (closed || !stagingAllowed() || candidate === null) return pinnedRun();
      const previous = state.candidateRun;
      const crumb = {
        digest: candidate.digest,
        strikes: previous !== null && previous.digest === candidate.digest ? previous.strikes : 0,
        open: true,
      };
      // The breadcrumb is durable before the candidate is exercised.
      const written = await persistNow({ stateOverrides: { candidateRun: crumb } });
      if (written.state !== "written") return pinnedRun();
      if (closed || slots.candidate !== candidate) {
        // The open breadcrumb reached disk, but no run will exercise the
        // candidate (a clean close landed during the write, or the candidate
        // was confirmed meanwhile). Make the durable breadcrumb agree before
        // handing out a pinned run, so the next load counts no strike.
        if (slots.candidate === candidate) state.candidateRun = { ...crumb, open: false };
        markState();
        await persistNow();
        return pinnedRun();
      }
      state.candidateRun = crumb;
      return exercisingRun(candidate);
    });
  }

  // ---------------------------------------------------------------------------
  // Scheduling
  // ---------------------------------------------------------------------------

  function unref(handle) {
    try {
      handle?.unref?.();
    } catch {
      // Timers that cannot be unreferenced still work.
    }
    return handle;
  }

  function clearAttemptTimer() {
    if (attemptTimer !== null) clearTimer(attemptTimer);
    attemptTimer = null;
    nextAttemptAtMs = null;
  }

  function clearPendingTimer() {
    if (pendingTimer !== null) clearTimer(pendingTimer);
    pendingTimer = null;
  }

  function armAttemptTimerAt(atMs) {
    clearAttemptTimer();
    if (!pollingAllowed()) return;
    const delay = Math.max(0, atMs - nowMs());
    nextAttemptAtMs = atMs;
    if (delay > T.maximumTimerMs) {
      attemptTimer = unref(setTimer(() => {
        attemptTimer = null;
        armAttemptTimerAt(atMs);
      }, T.maximumTimerMs));
      return;
    }
    attemptTimer = unref(setTimer(() => {
      attemptTimer = null;
      nextAttemptAtMs = null;
      return runAttempt().catch(() => {});
    }, delay));
  }

  function backoffMs(failures) {
    const base = Math.min(T.maximumBackoffMs, T.firstBackoffMs * 2 ** Math.min(failures - 1, 30));
    return base * (1 + randomUnit() * T.backoffJitterFraction);
  }

  function nextAttemptMs({ startup }) {
    const current = nowMs();
    const lastAttemptMs = state.lastAttemptAt === null
      ? null
      : Math.min(Date.parse(state.lastAttemptAt), current);
    const lastSuccessMs = state.lastSuccessAt === null
      ? null
      : Math.min(Date.parse(state.lastSuccessAt), current);
    let scheduled;
    if (startup && (lastSuccessMs === null || current - lastSuccessMs >= T.intervalMs)) {
      scheduled = current + T.startupDelayMs + randomUnit() * T.startupJitterMs;
    } else if (lastSuccessMs === null) {
      scheduled = current;
    } else {
      scheduled = lastSuccessMs + T.intervalMs + (randomUnit() * 2 - 1) * T.intervalJitterMs;
    }
    if (state.consecutiveFailures > 0 && lastAttemptMs !== null) {
      scheduled = Math.max(scheduled, lastAttemptMs + backoffMs(state.consecutiveFailures));
    }
    if (lastAttemptMs !== null) scheduled = Math.max(scheduled, lastAttemptMs + T.minimumAttemptIntervalMs);
    return Math.max(scheduled, current);
  }

  function scheduleNextAttempt({ startup = false } = {}) {
    if (!pollingAllowed()) {
      clearAttemptTimer();
      return;
    }
    armAttemptTimerAt(nextAttemptMs({ startup }));
  }

  function floorAtMs() {
    const current = nowMs();
    const lastAttemptMs = state.lastAttemptAt === null
      ? null
      : Math.min(Date.parse(state.lastAttemptAt), current);
    return lastAttemptMs === null ? current : Math.max(current, lastAttemptMs + T.minimumAttemptIntervalMs);
  }

  function armPendingTimer() {
    clearPendingTimer();
    // With nothing pending, no activation can still be waiting behind a run.
    if (slots.pending === null) deferred.activation = false;
    if (!pollingAllowed() || slots.pending === null) return;
    const delay = Math.max(0, activateAtMs(slots.pending) - nowMs());
    if (delay > T.maximumTimerMs) {
      pendingTimer = unref(setTimer(() => {
        pendingTimer = null;
        armPendingTimer();
      }, T.maximumTimerMs));
      return;
    }
    pendingTimer = unref(setTimer(() => {
      pendingTimer = null;
      return activatePendingWhenDue().catch(() => {});
    }, delay));
  }

  /**
   * Re-check deferred work at `staleAt`, the instant the earliest
   * still-blocking run turns stale (it then defers nothing). `staleAt` comes
   * from `blockingRunStaleAtMs`, so it is always in the future: a lost or hung
   * run that is already stale cannot make a fresh run's deferral spin.
   */
  function armStaleRecheck(staleAt) {
    if (!pollingAllowed()) return;
    if (deferred.attempt) armAttemptTimerAt(staleAt);
    if (deferred.activation) {
      clearPendingTimer();
      pendingTimer = unref(setTimer(() => {
        pendingTimer = null;
        return activatePendingWhenDue().catch(() => {});
      }, Math.max(0, Math.min(staleAt - nowMs(), T.maximumTimerMs))));
    }
  }

  /**
   * Defer an attempt (or its adoption) while a run blocks. Returns false,
   * leaving the flag clear, when no open run blocks, so the caller proceeds.
   */
  function deferAttemptBehindRun() {
    const staleAt = blockingRunStaleAtMs();
    if (staleAt === null) return false;
    deferred.attempt = true;
    count("deferredDuringRun");
    armStaleRecheck(staleAt);
    return true;
  }

  function deferActivationBehindRun() {
    const staleAt = blockingRunStaleAtMs();
    if (staleAt === null) return false;
    deferred.activation = true;
    count("deferredDuringRun");
    armStaleRecheck(staleAt);
    return true;
  }

  function runDeferredWork() {
    if (closed) return;
    if (deferred.activation) {
      deferred.activation = false;
      void activatePendingWhenDue().catch(() => {});
    }
    if (deferred.attempt) {
      deferred.attempt = false;
      armAttemptTimerAt(floorAtMs());
    }
  }

  /**
   * After an attempt that ended deferred: its stale recheck normally waits on
   * the attempt timer. If that timer already fired while the attempt was in
   * flight (and was skipped), re-arm it behind the run that still blocks, or
   * run the deferred work now that none does.
   */
  function rearmDeferredAttempt() {
    if (attemptTimer !== null) return;
    const staleAt = blockingRunStaleAtMs();
    if (staleAt === null) runDeferredWork();
    else armStaleRecheck(staleAt);
  }

  async function activatePendingWhenDue() {
    // Whatever happens below decides afresh whether the activation waits.
    deferred.activation = false;
    if (!stagingAllowed() || slots.pending === null) return;
    if (activateAtMs(slots.pending) > nowMs()) {
      armPendingTimer();
      return;
    }
    if (deferActivationBehindRun()) {
      await exclusive(persistBestEffort);
      return;
    }
    await exclusive(async () => {
      if (!stagingAllowed() || slots.pending === null) return;
      if (activateAtMs(slots.pending) > nowMs()) {
        armPendingTimer();
        return;
      }
      // A run may have opened while this task was queued: it defers too.
      if (deferActivationBehindRun()) {
        await persistBestEffort();
        return;
      }
      activatePendingNow();
      confirmIfEquivalent();
      await persistNow();
    });
  }

  // ---------------------------------------------------------------------------
  // Network (D-F, D-Q): one fixed GET, constant headers, bounded and verified
  // ---------------------------------------------------------------------------

  /** Built only from the reviewed origin (no trailing slash) and fixed path segments. */
  function feedUrl(name) {
    return `${feed.origin}${CATALOG_FEED_PATH_PREFIX}${name}`;
  }

  function cancelBody(response) {
    try {
      void response?.body?.cancel?.().catch?.(() => {});
    } catch {
      // Best effort: the response is discarded either way.
    }
  }

  /** `{ ok: true, text }` or `{ ok: false, counter | aborted }`; never throws, never stores headers. */
  async function fetchEnvelope(url, attemptSignal) {
    const controller = new AbortController();
    let timedOut = false;
    const abortFromAttempt = () => controller.abort();
    if (attemptSignal.aborted) controller.abort();
    attemptSignal.addEventListener("abort", abortFromAttempt, { once: true });
    const timer = unref(setTimer(() => {
      timedOut = true;
      controller.abort();
    }, T.requestTimeoutMs));
    const failed = () => {
      if (attemptSignal.aborted) {
        return attemptAbortReason === "deadline" ? { ok: false, counter: "timeout" } : { ok: false, aborted: true };
      }
      return { ok: false, counter: timedOut ? "timeout" : "networkError" };
    };
    try {
      let response;
      try {
        response = await fetchImpl(url, {
          method: "GET",
          credentials: "omit",
          cache: "no-store",
          redirect: "manual",
          referrerPolicy: "no-referrer",
          signal: controller.signal,
          headers: { "User-Agent": CATALOG_FEED_USER_AGENT, Accept: "application/json" },
        });
      } catch {
        return failed();
      }
      const status = Number(response?.status);
      // Every redirect is refused and its Location never followed; 304 is not
      // a redirect (no validator is ever sent) and falls to httpStatus below.
      if (Number.isInteger(status) && status >= 300 && status <= 399 && status !== 304) {
        cancelBody(response);
        return { ok: false, counter: "redirectRefused" };
      }
      if (status !== 200) {
        cancelBody(response);
        return { ok: false, counter: "httpStatus" };
      }
      let declared = null;
      try {
        declared = response.headers?.get?.("content-length") ?? null;
      } catch {
        declared = null;
      }
      if (typeof declared === "string" && /^\d+$/u.test(declared.trim())
          && Number(declared.trim()) > T.maximumEnvelopeBytes) {
        cancelBody(response);
        return { ok: false, counter: "tooLarge" };
      }
      const reader = response.body?.getReader?.();
      if (!reader) return { ok: false, counter: "bodyInvalid" };
      const chunks = [];
      let total = 0;
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!(value instanceof Uint8Array)) {
            void reader.cancel().catch(() => {});
            return { ok: false, counter: "bodyInvalid" };
          }
          total += value.byteLength;
          if (total > T.maximumEnvelopeBytes) {
            void reader.cancel().catch(() => {});
            return { ok: false, counter: "tooLarge" };
          }
          chunks.push(value);
        }
      } catch {
        return failed();
      }
      const bytes = new Uint8Array(total);
      let offset = 0;
      for (const chunk of chunks) {
        bytes.set(chunk, offset);
        offset += chunk.byteLength;
      }
      try {
        // A byte-order mark is kept (not stripped), so it fails envelope parsing.
        return { ok: true, text: new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes) };
      } catch {
        return { ok: false, counter: "bodyInvalid" };
      }
    } finally {
      clearTimer(timer);
      attemptSignal.removeEventListener("abort", abortFromAttempt);
    }
  }

  function refusal(error) {
    if (isTrustedKeysFault(error)) {
      disableForTrustedKeys();
      return { kind: "settled", counter: "verificationError" };
    }
    return { kind: "settled", counter: counterForError(error) };
  }

  function stoppedOutcome() {
    return attemptAbortReason === "deadline" ? { kind: "transport", counter: "timeout" } : { kind: "aborted" };
  }

  async function fetchChainLink(version, signal) {
    const fetched = await fetchEnvelope(feedUrl(`manifest-${version}.json`), signal);
    if (!fetched.ok) {
      return { outcome: fetched.aborted ? { kind: "aborted" } : { kind: "transport", counter: fetched.counter } };
    }
    let link;
    try {
      link = await verifyText(fetched.text);
    } catch (error) {
      if (signal.aborted) return { outcome: stoppedOutcome() };
      return { outcome: refusal(error) };
    }
    if (signal.aborted) return { outcome: stoppedOutcome() };
    if (link.version !== version) return { outcome: { kind: "settled", counter: "chainLinkMismatch" } };
    return { link, envelope: JSON.parse(fetched.text) };
  }

  async function checkSuccessor(previous, next) {
    try {
      await assertCatalogManifestSuccessor({
        held: previous.manifest,
        heldDigest: previous.digest,
        next: next.manifest,
        digest: digestOf,
      });
      return null;
    } catch (error) {
      return refusal(error);
    }
  }

  /** Fetch the head and verify every link, resuming at most 32 links per attempt. */
  async function pollOnce(signal) {
    const latest = await fetchEnvelope(feedUrl("latest.json"), signal);
    if (!latest.ok) {
      if (["bodyInvalid", "tooLarge", "redirectRefused"].includes(latest.counter)) clearCheckpoint();
      return latest.aborted ? { kind: "aborted" } : { kind: "transport", counter: latest.counter };
    }
    let next;
    try {
      next = await verifyText(latest.text);
    } catch (error) {
      if (signal.aborted) return stoppedOutcome();
      clearCheckpoint();
      return refusal(error);
    }
    if (signal.aborted) return stoppedOutcome();
    if (isBelowOrConflictsWithAnchor(next)) {
      clearCheckpoint();
      return { kind: "settled", counter: next.version < anchor.version ? "versionRegression" : "versionConflict" };
    }
    const top = topSlot();
    if (top !== null) {
      if (next.version === top.version) {
        clearCheckpoint();
        return { kind: "settled", counter: next.digest === top.digest ? "unchanged" : "versionConflict" };
      }
      if (next.version < top.version) {
        clearCheckpoint();
        return { kind: "settled", counter: "versionRegression" };
      }
    }
    if (isQuarantined(next.digest)) {
      clearCheckpoint();
      return { kind: "settled", counter: "quarantinedSkip" };
    }

    // Reject a head this binary cannot use before requesting any links.
    let context;
    try {
      context = await createContext({ verified: next, source: "fetched" });
    } catch (error) {
      if (signal.aborted) return stoppedOutcome();
      clearCheckpoint();
      return refusal(error);
    }
    if (signal.aborted) return stoppedOutcome();

    const base = baseStamp();
    const key = proofKey(base, next);
    if (checkpoint !== null && checkpoint.target.version > next.version) {
      clearCheckpoint();
      return { kind: "settled", counter: "versionRegression" };
    }
    if (checkpoint !== null && checkpoint.target.version === next.version && checkpoint.target.digest !== next.digest) {
      clearCheckpoint();
      return { kind: "settled", counter: "versionConflict" };
    }
    if (chainProgress !== null && chainProgress.key !== key) clearCheckpoint();
    let previous = chainProgress?.previous ?? top;
    let previousEnvelope = chainProgress?.envelope ?? null;
    let links = 0;
    if (previous === null && anchor !== null && next.version > anchor.version) {
      const result = await fetchChainLink(anchor.version, signal);
      if (result.outcome) return result.outcome;
      if (result.link.digest !== anchor.digest) {
        clearCheckpoint();
        return { kind: "settled", counter: "versionConflict" };
      }
      previous = result.link;
      previousEnvelope = result.envelope;
      links += 1;
      chainProgress = { key, previous, envelope: previousEnvelope };
    }
    if (previous !== null) {
      for (let version = previous.version + 1; version < next.version; version += 1) {
        if (signal.aborted) return stoppedOutcome();
        if (links >= T.maximumChainLinks) {
          chainProgress = { key, previous, envelope: previousEnvelope };
          await saveCheckpoint(base, next, previousEnvelope, signal);
          if (signal.aborted) return stoppedOutcome();
          return { kind: "continue" };
        }
        const result = await fetchChainLink(version, signal);
        if (result.outcome) {
          if (result.outcome.kind === "settled") clearCheckpoint();
          return result.outcome;
        }
        const failure = await checkSuccessor(previous, result.link);
        if (signal.aborted) return stoppedOutcome();
        if (failure !== null) {
          clearCheckpoint();
          return failure;
        }
        previous = result.link;
        previousEnvelope = result.envelope;
        links += 1;
        chainProgress = { key, previous, envelope: previousEnvelope };
        if ((checkpoint !== null || (base !== null && next.version - base.version > T.maximumChainLinks))
            && links % 8 === 0) {
          await saveCheckpoint(base, next, previousEnvelope, signal);
          if (signal.aborted) return stoppedOutcome();
        }
      }
      const failure = await checkSuccessor(previous, next);
      if (signal.aborted) return stoppedOutcome();
      if (failure !== null) {
        clearCheckpoint();
        return failure;
      }
    }
    clearCheckpoint();
    return { kind: "adopt", base, slot: makeSlot(next, context, JSON.parse(latest.text), "fetched") };
  }

  /** Step 6-7: adopt (or record the outcome) and persist; runs inside `exclusive`. */
  async function applyOutcome(outcome) {
    if (closed || !pollingAllowed()) return;
    if (outcome.kind === "transport") {
      count(outcome.counter);
      recordFailure();
      await persistNow();
      return;
    }
    if (outcome.kind === "settled") {
      count(outcome.counter);
      recordSuccess();
      await persistNow();
      return;
    }
    if (!sameBase(outcome.base, baseStamp())) {
      count("versionConflict");
      await persistNow();
      return;
    }
    // Adoption waits while a refresh run exercises the current candidate.
    if (deferAttemptBehindRun()) {
      await persistNow();
      return;
    }
    const slot = outcome.slot;
    const top = topSlot();
    if (top !== null && slot.version <= top.version) {
      count(slot.version === top.version && slot.digest === top.digest ? "unchanged" : "versionRegression");
      recordSuccess();
      await persistNow();
      return;
    }
    const before = {
      ...slots,
      candidateRun: state.candidateRun,
      lastSuccessAt: state.lastSuccessAt,
      manifestsDirty: manifestsSeq !== manifestsWrittenSeq,
    };
    if (activateAtMs(slot) > nowMs()) {
      if (slots.pending !== null) {
        count("deferredBehindPending");
        recordSuccess();
        await persistNow();
        return;
      }
      setSlot("pending", slot);
      count("adoptedPending");
    } else {
      if (slots.pending !== null && slots.pending.version <= slot.version) setSlot("pending", null);
      setSlot("candidate", slot);
      clearCandidateRun();
      count("adoptedCandidate");
      confirmIfEquivalent();
    }
    recordSuccess();
    const written = await persistNow();
    if (written.manifests === "failed") {
      // The adoption is not durable, so memory returns to what is on disk and
      // the attempt counts as a failure for backoff.
      for (const name of SLOT_NAMES) slots[name] = before[name];
      state.candidateRun = before.candidateRun;
      state.lastSuccessAt = before.lastSuccessAt;
      markManifests();
      if (!before.manifestsDirty) manifestsWrittenSeq = manifestsSeq;
      recordFailure();
      refreshReadContext();
      await persistNow();
      return;
    }
    armPendingTimer();
  }

  async function attemptBody() {
    const controller = new AbortController();
    attemptController = controller;
    attemptAbortReason = null;
    const deadline = unref(setTimer(() => {
      attemptAbortReason = "deadline";
      controller.abort();
    }, T.attemptDeadlineMs));
    try {
      // 1. The floor write precedes any network call; a failed write skips the network.
      const floor = await exclusive(async () => {
        if (!pollingAllowed()) return null;
        count("attempts");
        state.lastAttemptAt = iso(nowMs());
        markState();
        return persistNow();
      });
      if (floor === null) return;
      if (floor.state !== "written") {
        await exclusive(async () => {
          recordFailure();
          await persistNow();
        });
        return;
      }
      const outcome = await pollOnce(controller.signal);
      if (outcome.kind === "aborted") return;
      if (outcome.kind === "continue") {
        continuationPending = true;
        return;
      }
      await exclusive(() => applyOutcome(outcome));
    } finally {
      clearTimer(deadline);
      attemptController = null;
    }
  }

  async function runAttempt() {
    if (!pollingAllowed() || attemptInFlight !== null) return;
    if (deferAttemptBehindRun()) {
      await exclusive(persistBestEffort);
      return;
    }
    // No run blocks: any earlier deferral is being served now (a run that
    // turned stale defers nothing), so the attempt returns to the normal
    // schedule afterwards unless its adoption is deferred again.
    deferred.attempt = false;
    attemptInFlight = attemptBody().catch(() => {});
    try {
      await attemptInFlight;
    } finally {
      attemptInFlight = null;
      if (!closed) {
        if (deferred.attempt) rearmDeferredAttempt();
        else if (continuationPending) {
          continuationPending = false;
          armAttemptTimerAt(floorAtMs());
        } else scheduleNextAttempt();
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Public surface
  // ---------------------------------------------------------------------------

  function start() {
    if (started || closed) return;
    started = true;
    void ready().then(() => {
      if (closed || !pollingAllowed()) return;
      scheduleNextAttempt({ startup: true });
      armPendingTimer();
    }).catch(() => {});
  }

  function feedStateName() {
    if (readOnlyReason !== null) return "read_only";
    if (pinCompiled || keysInvalid || feed.status !== "enabled") return "disabled";
    if (attemptInFlight !== null) return "checking";
    if (deferred.attempt || deferred.activation) return "waiting";
    return "idle";
  }

  function feedReason() {
    if (readOnlyReason !== null) return readOnlyReason;
    if (pinCompiled) return "legacy_accounting_mode";
    if (keysInvalid) return "trusted_keys_invalid";
    if (feed.status !== "enabled") return feed.reason;
    return null;
  }

  function diagnostics() {
    return Object.freeze({
      state: feedStateName(),
      reason: feedReason(),
      lastAttemptAt: state.lastAttemptAt,
      lastSuccessAt: state.lastSuccessAt,
      nextAttemptAt: nextAttemptAtMs === null ? null : iso(nextAttemptAtMs),
      consecutiveFailures: state.consecutiveFailures,
      counters: Object.freeze(Object.fromEntries(CATALOG_FEED_COUNTER_KEYS.map((key) => [key, state.counters[key]]))),
      candidate: slots.candidate === null
        ? null
        : Object.freeze({ manifestVersion: slots.candidate.version, manifestDigest: slots.candidate.digest }),
      pending: slots.pending === null
        ? null
        : Object.freeze({ manifestVersion: slots.pending.version, activateAt: slots.pending.activateAt }),
    });
  }

  function close() {
    if (closePromise !== null) return closePromise;
    closed = true;
    clearAttemptTimer();
    clearPendingTimer();
    if (attemptController !== null) {
      attemptAbortReason = "closed";
      attemptController.abort();
    }
    closePromise = (async () => {
      try {
        await readyPromise;
      } catch {
        // ready() never rejects; nothing to recover here.
      }
      try {
        await attemptInFlight;
      } catch {
        // Aborted attempts settle without effect.
      }
      await exclusive(async () => {
        if (!canWrite() || !readyDone) return;
        // A clean exit is not a strike: the breadcrumb closes without one.
        if (state.candidateRun !== null && state.candidateRun.open) {
          state.candidateRun = { ...state.candidateRun, open: false };
          markState();
        }
        await persistBestEffort();
      }).catch(() => {});
    })();
    return closePromise;
  }

  return Object.freeze({
    ready,
    start,
    readContext,
    beginRun,
    diagnostics,
    close,
  });
}
