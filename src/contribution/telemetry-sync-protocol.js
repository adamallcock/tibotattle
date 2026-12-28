import { createHash } from "node:crypto";
import { sanitizeTelemetryAttributionBinding } from "./account-track.js";
import { accountlessDeviceUnavailableCode, accountlessTransportOrigin } from "./accountless-transport-contract.js";

// Only reviewed static dialects construct this closure; callers cannot override
// versions, parsers, routes or authorization through per-run options.
export function createTelemetrySyncProtocol(contract) {
// One foreground pass, one immutable day and one envelope in flight. The
// application injects an already-reviewed reader and a leased secret adapter;
// this module never opens the index, auth profile or platform secret store.
const RUN_VERSION = "incremental-contribution-sync-run-v1.0";
const PROGRESS_VERSION = contract.progressVersion;
const DAY_MS = 86_400_000;
const MAX_RESPONSE_BYTES = 32_768;
const MAX_VECTOR_RESPONSE_BYTES = 1_250_000;
const MAX_DAY_BYTES = 64_000_000;
const MAX_RETRY_MS = 7 * DAY_MS;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
const DIGEST = /^[0-9a-f]{64}$/u;
const DEVICE_AUTH = /^Device um_device_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.[A-Za-z0-9_-]{43}$/u;
const UPLOAD_AUTH = /^um_device_upload_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.[A-Za-z0-9_-]{43}$/u;
const FORMATS = contract.formats;
const hash = (value) => createHash("sha256").update(value, "utf8").digest("hex");
const plain = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const exact = (value, keys) => plain(value) && Object.keys(value).length === keys.length
  && keys.every((key) => Object.hasOwn(value, key));
const integer = (value, maximum = Number.MAX_SAFE_INTEGER) =>
  Number.isSafeInteger(value) && value >= 0 && value <= maximum;
const freeze = (value) => {
  if (value !== null && typeof value === "object") {
    for (const item of Object.values(value)) freeze(item);
    Object.freeze(value);
  }
  return value;
};
const instant = (value) => typeof value === "string" && value.length === 24
  && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
const dayValid = (value) => typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/u.test(value)
  && instant(value + "T00:00:00.000Z");

class SyncFailure extends Error {
  constructor(code, { retryable = false, deviceUnavailable = false, retryAfterMilliseconds = null } = {}) {
    super("Attribution contribution sync stopped");
    this.name = contract.failureName;
    this.failureCode = code;
    this.retryable = retryable;
    this.deviceUnavailable = deviceUnavailable;
    this.retryAfterMilliseconds = retryAfterMilliseconds;
  }
}
class PassBudgetReached extends Error {}
class DeviceAttemptLimit extends SyncFailure {
  constructor(delay) {
    super("admission_exhausted", { retryable: true, retryAfterMilliseconds: delay });
  }
}
const stop = (code, options) => { throw new SyncFailure(code, options); };
function invalidConfiguration() {
  const error = new TypeError("Attribution contribution configuration is invalid");
  error.code = "contribution_incremental_sync_invalid_configuration";
  throw error;
}

function configuration({ serverBaseUrl, deviceAuthorization, fetchImpl, signal, clock, requestTimeoutMs }) {
  let url;
  try { url = new URL(serverBaseUrl); } catch { invalidConfiguration(); }
  if (typeof serverBaseUrl !== "string" || url.username || url.password
      || url.pathname !== "/" || url.search || url.hash
      || (url.protocol !== "https:" && !(url.protocol === "http:"
        && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)))
      || typeof deviceAuthorization !== "string" || !DEVICE_AUTH.test(deviceAuthorization)
      || typeof fetchImpl !== "function" || typeof clock !== "function"
      || !integer(requestTimeoutMs, 300_000) || requestTimeoutMs < 1
      || (signal !== undefined && !(signal instanceof AbortSignal))) invalidConfiguration();
  return url.origin;
}

function retryAfter(response, now) {
  const value = response.headers.get("retry-after")?.trim() ?? "";
  if (value.length === 0 || value.length > 128) return null;
  let delay;
  if (/^\d+$/u.test(value)) delay = Number(value) * 1_000;
  else if (/^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), \d{2} (?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) \d{4} \d{2}:\d{2}:\d{2} GMT$/u.test(value)) {
    delay = Math.max(0, Date.parse(value) - now);
  } else return null;
  return Number.isSafeInteger(delay) && delay >= 0 ? Math.min(MAX_RETRY_MS, delay) : null;
}

function discardResponseBody(response) {
  if (!(response instanceof Response)) return;
  try { void response.body?.cancel().catch(() => {}); } catch { /* best effort */ }
}

// Stream with a byte cap. Reading response.text() and measuring afterward
// would leave an unbounded network allocation before the check.
async function boundedBody(response, maximumBytes, signal) {
  if (!(response instanceof Response) || response.redirected
      || response.headers.get("cache-control") !== "no-store"
      || !(response.headers.get("content-type") ?? "").toLowerCase().startsWith("application/json")) {
    discardResponseBody(response);
    stop("response_invalid");
  }
  const declared = response.headers.get("content-length");
  if (declared !== null && (!/^\d+$/u.test(declared) || Number(declared) > maximumBytes)) {
    discardResponseBody(response);
    stop("response_invalid");
  }
  if (!response.body) stop("response_invalid");
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let bytes = 0;
  let body = "";
  let complete = false;
  const aborted = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener("abort", aborted, { once: true });
  try {
    while (true) {
      if (signal.aborted) stop("interrupted", { retryable: true });
      let next;
      try { next = await reader.read(); }
      catch { stop("service_unavailable", { retryable: true }); }
      if (signal.aborted) stop("interrupted", { retryable: true });
      if (next.done) break;
      if (!(next.value instanceof Uint8Array)) stop("response_invalid");
      bytes += next.value.byteLength;
      if (bytes > maximumBytes) stop("response_invalid");
      body += decoder.decode(next.value, { stream: true });
    }
    body += decoder.decode();
    complete = true;
    try { return JSON.parse(body); } catch { stop("response_invalid"); }
  } catch (error) {
    if (error instanceof SyncFailure) throw error;
    stop("response_invalid");
  } finally {
    signal.removeEventListener("abort", aborted);
    if (!complete) void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

function classifyResponse(response, body, clock, deviceAuthorized) {
  const backend = body?.error?.code;
  if (["DEVICE_AUTH_INVALID", "PARTICIPANT_DELETING"].includes(backend)
      || accountlessDeviceUnavailableCode(backend)) {
    stop("device_unavailable", { deviceUnavailable: true });
  }
  if (backend === "TELEMETRY_CONSENT_INVALID" || backend === "TELEMETRY_TRANSPORT_BLOCKED") stop("consent_rejected");
  if (response.status === 429
      && ["CHUNK_ADMISSION_LIMIT_REACHED", "UPLOAD_ADMISSION_LIMIT_REACHED"].includes(backend)) {
    stop("admission_exhausted", { retryable: true, retryAfterMilliseconds: retryAfter(response, clock()) });
  }
  if (response.status === 409 && [
    "CHUNK_REVISION_CONFLICT", "TELEMETRY_MANIFEST_CONFLICT", "TELEMETRY_MANIFEST_INCOMPLETE",
    "TELEMETRY_COMPATIBILITY_PROOF_UNAVAILABLE",
  ].includes(backend)) stop("revision_conflict", { retryable: true });
  if (response.status === 408 || response.status === 429 || response.status >= 500) {
    stop("service_unavailable", { retryable: true, retryAfterMilliseconds: retryAfter(response, clock()) });
  }
  stop(deviceAuthorized ? "authorization_rejected" : "upload_rejected");
}

function transport(options, maxDurationMs) {
  const { fetchImpl, signal, clock, requestTimeoutMs, deviceAuthorization } = options;
  const origin = configuration(options);
  const start = clock();
  const wallStart = performance.now();
  if (!Number.isFinite(start)) invalidConfiguration();
  let last = start;
  let networkActivity = false;
  function remaining() {
    if (signal?.aborted) stop("interrupted", { retryable: true });
    const current = clock();
    if (!Number.isFinite(current) || current < last) stop("interrupted", { retryable: true });
    last = current;
    const left = Math.min(maxDurationMs - (current - start), maxDurationMs - (performance.now() - wallStart));
    if (left <= 0) throw new PassBudgetReached();
    return left;
  }
  async function bounded(operation, timeoutMs = null) {
    const left = remaining();
    const limit = Math.max(1, Math.ceil(Math.min(left, timeoutMs ?? left)));
    const passDeadline = timeoutMs === null || left <= timeoutMs;
    const controller = new AbortController();
    let timer;
    let abort;
    const interruption = new Promise((_, reject) => {
      abort = () => {
        reject(new SyncFailure("interrupted", { retryable: true }));
        controller.abort();
      };
      signal?.addEventListener("abort", abort, { once: true });
      timer = setTimeout(() => {
        reject(passDeadline ? new PassBudgetReached() : new SyncFailure("service_unavailable", { retryable: true }));
        controller.abort();
      }, limit);
    });
    try {
      return await Promise.race([Promise.resolve().then(() => operation(controller.signal)), interruption]);
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      controller.abort();
    }
  }
  async function requestOnce(path, { body, authorization = deviceAuthorization, maximumBytes = MAX_RESPONSE_BYTES,
    planHeaders = false, recognizeRekeyHold = false, allowHeadRecheck = false, timeoutMs = requestTimeoutMs } = {}) {
    return bounded(async (requestSignal) => {
      let response;
      try {
        response = await fetchImpl(new URL(path, origin), {
          method: body === undefined ? "GET" : "POST",
          headers: { accept: "application/json", authorization,
            ...(body === undefined ? {} : { "content-type": "application/json" }) },
          ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }),
          credentials: "omit", redirect: "error", cache: "no-store", signal: requestSignal,
        });
        networkActivity = true;
      } catch {
        if (signal?.aborted) stop("interrupted", { retryable: true });
        stop("service_unavailable", { retryable: true });
      }
      if (!(response instanceof Response) || response.redirected) {
        discardResponseBody(response);
        stop("response_invalid");
      }
      const transient = response.status === 408 || response.status === 429 || response.status >= 500;
      // Only a bounded, valid JSON 429 can carry the special admission code.
      // Other transient statuses have no acknowledgement body to interpret.
      if (transient && response.status !== 429) {
        discardResponseBody(response);
        classifyResponse(response, null, clock, authorization === deviceAuthorization);
      }
      let value;
      try { value = await boundedBody(response, maximumBytes, requestSignal); }
      catch (error) {
        if (transient && error instanceof SyncFailure
        && ["response_invalid", "service_unavailable"].includes(error.failureCode)) {
          classifyResponse(response, null, clock, authorization === deviceAuthorization);
        }
        throw error;
      }
      if (!response.ok) {
        // These four routes share the edge's device_sync bucket. The edge's
        // explicit refusal precedes dispatch. Neither an uncertain write nor
        // a rejected upload authorization can enter the retry path.
        if (options.paceDeviceSync && response.status === 429 && authorization === deviceAuthorization
            && [contract.capabilitiesPath, contract.predecessorPath, contract.dayManifestsPath,
              contract.activationPath].includes(path) && value?.error?.code === "ATTEMPT_LIMIT_REACHED") {
          const delay = retryAfter(response, clock());
          if (delay > 0) throw new DeviceAttemptLimit(delay);
        }
        if (recognizeRekeyHold && response.status === 409
            && value?.error?.code === "TELEMETRY_MANIFEST_CONFLICT"
            && response.headers.get("x-tibotattle-sync-hold") === "rekey") {
          stop("history_conflict", { retryable: true });
        }
        if (allowHeadRecheck && response.status === 409 && value?.error?.code === "TELEMETRY_MANIFEST_CONFLICT") {
          const error = new SyncFailure("revision_conflict", { retryable: true });
          error.recheckHead = true;
          throw error;
        }
        classifyResponse(response, value, clock, authorization === deviceAuthorization);
      }
      return planHeaders ? { value, supported: response.headers.get("x-tibotattle-sync-plan") === "v1" } : value;
    }, timeoutMs);
  }
  let waits = 0;
  async function request(path, parameters = {}) {
    try { return await requestOnce(path, parameters); }
    catch (error) {
      if (!(error instanceof DeviceAttemptLimit)) throw error;
      // A fully staged pass can need six calls against a five-call window.
      // Restarting at discovery after every refusal would repeat that prefix
      // forever. Keep the exact, guarded request and allow one retry of it.
      const delay = error.retryAfterMilliseconds;
      const expires = parameters.predecessorExpiresAt ?? Infinity;
      const requestBudget = parameters.timeoutMs ?? requestTimeoutMs;
      if (waits >= 2 || delay > 60_000 || remaining() <= delay + requestBudget
          || clock() + delay >= expires) throw error;
      waits++;
      await bounded((waitSignal) => new Promise((resolve) => {
        if (waitSignal.aborted) return resolve();
        const timer = setTimeout(resolve, delay);
        waitSignal.addEventListener("abort", () => clearTimeout(timer), { once: true });
      }));
      if (remaining() <= requestBudget || clock() >= expires) throw error;
      return requestOnce(path, parameters);
    }
  }
  return { origin, request, bounded, remaining, clock, networkActivity: () => networkActivity };
}

function capabilities(value, origin) {
  if (contract.capabilitiesKind === "successor") {
    if (!exact(value, ["schemaVersion", "destinationOrigin", "enrollmentNamespace",
      "identityVersion", "authorityKind", "successor"])
        || value.schemaVersion !== contract.capabilitiesVersion || value.destinationOrigin !== origin
        || value.identityVersion !== "account-track-v2"
        || !["social", "accountless"].includes(value.authorityKind)
        || !sanitizeTelemetryAttributionBinding({ destinationOrigin: value.destinationOrigin,
          enrollmentNamespace: value.enrollmentNamespace })
        || !exact(value.successor, ["schemaVersion", "envelopeSchemaVersion", "lifecycle",
          "requiredConsent", "consentCurrent", "authorizationCurrent", "activationTime"])
        || value.successor.schemaVersion !== contract.contributionSchemaVersion
        || value.successor.envelopeSchemaVersion !== contract.envelopeSchemaVersion
        || !["accepted", "staged", "blocked"].includes(value.successor.lifecycle)
        || !contract.isConsentCurrent(value.successor.requiredConsent)
        || typeof value.successor.consentCurrent !== "boolean"
        || typeof value.successor.authorizationCurrent !== "boolean"
        || (value.successor.activationTime !== null && !instant(value.successor.activationTime))
        || (value.successor.authorizationCurrent && value.successor.activationTime === null)
        || (value.authorityKind === "accountless" && value.successor.consentCurrent)
        || (value.successor.authorizationCurrent && (value.successor.lifecycle !== "accepted"
          || (value.authorityKind === "social" && !value.successor.consentCurrent)))) stop("response_invalid");
    // Normalize only inside this transport engine. The public capability reader
    // returns the validated wire representation unchanged.
    return freeze({ schemaVersion: value.schemaVersion, destinationOrigin: value.destinationOrigin,
      enrollmentNamespace: value.enrollmentNamespace, identityVersion: value.identityVersion,
      ...(value.authorityKind === "accountless" ? { authorityKind: "accountless",
        authorizationCurrent: value.successor.authorizationCurrent } : {}),
      consentCurrent: value.successor.consentCurrent && value.successor.authorizationCurrent,
      requiredConsent: value.successor.requiredConsent, minimumWriteRank: 12,
      activationTime: value.successor.activationTime,
      policyRevision: hash(JSON.stringify([value.successor.requiredConsent, value.successor.activationTime])),
      formats: [{ schemaVersion: value.successor.schemaVersion, rank: 12,
        lifecycle: value.successor.lifecycle }],
    });
  }
  const accountless = value?.authorityKind === "accountless";
  const keys = ["schemaVersion", "destinationOrigin", "enrollmentNamespace", "identityVersion",
    "minimumWriteRank", "policyRevision", "requiredConsent", "consentCurrent", "formats"];
  if (accountless) keys.push("authorityKind", "authorizationCurrent");
  if (!exact(value, keys)
      || (accountless && (value.consentCurrent !== false
        || typeof value.authorizationCurrent !== "boolean"))
      || value.schemaVersion !== contract.capabilitiesVersion || value.destinationOrigin !== origin
      || value.identityVersion !== "account-track-v2" || !Object.values(FORMATS).includes(value.minimumWriteRank)
      || !integer(value.policyRevision) || typeof value.consentCurrent !== "boolean"
      || !contract.isConsentCurrent(value.requiredConsent)
      || !Array.isArray(value.formats) || value.formats.length !== Object.keys(FORMATS).length
      || !sanitizeTelemetryAttributionBinding({ destinationOrigin: value.destinationOrigin,
        enrollmentNamespace: value.enrollmentNamespace })) stop("response_invalid");
  const seen = new Set();
  for (const format of value.formats) {
    if (!exact(format, ["schemaVersion", "rank", "lifecycle"])
        || !Object.hasOwn(FORMATS, format.schemaVersion) || FORMATS[format.schemaVersion] !== format.rank
        || !["accepted", "staged", "blocked"].includes(format.lifecycle)
        || seen.has(format.schemaVersion)) stop("response_invalid");
    seen.add(format.schemaVersion);
  }
  return freeze(JSON.parse(JSON.stringify(value)));
}
function requireTransportAdmission(capability, accountless) {
  const format = capability.formats.find((item) => item.schemaVersion === contract.contributionSchemaVersion);
  const authorized = accountless
    ? capability.authorityKind === "accountless" && capability.authorizationCurrent === true
    : capability.authorityKind === undefined && capability.consentCurrent === true;
  if (!authorized || format.lifecycle !== "accepted"
      || format.rank < capability.minimumWriteRank) stop("consent_rejected");
}

function accountlessAuthorization(value, laboratory, rehearsal, production, serverBaseUrl) {
  if (accountlessTransportOrigin({ laboratory, rehearsal, production, origin: serverBaseUrl }) === null
      || !exact(value, ["authorizationBasis", "policyVersion", "schemaVersion", "telemetrySchemaVersion"])
      || value.schemaVersion !== contract.accountlessSchemaVersion
      || value.policyVersion !== contract.accountlessPolicyVersion
      || value.authorizationBasis !== contract.accountlessAuthorizationBasis
      || value.telemetrySchemaVersion !== contract.contributionSchemaVersion) {
    const error = new TypeError("Accountless contribution authorization is invalid");
    error.code = "contribution_incremental_sync_authorization_invalid";
    throw error;
  }
  return freeze({ ...value });
}

// The exact dialect dictionary stays on the wire for both modes. In the
// accountless mode it describes the content contract only: authorization is
// the separately versioned policy record checked by the service, never a
// fabricated local consent event.
function transportAuthorization({ consent, authorization, laboratory, rehearsal, production, serverBaseUrl }) {
  if (authorization !== undefined) {
    if (consent !== undefined) {
      const error = new TypeError("Accountless contribution authorization is invalid");
      error.code = "contribution_incremental_sync_authorization_invalid";
      throw error;
    }
    const accountless = accountlessAuthorization(authorization, laboratory, rehearsal, production, serverBaseUrl);
    return Object.freeze({ journalBinding: Object.freeze({ mode: "accountless_policy", accountless }) });
  }
  if (!contract.isConsentCurrent(consent)) {
    const error = new TypeError("Explicit attribution contribution consent is required");
    error.code = "contribution_incremental_sync_consent_invalid";
    throw error;
  }
  return Object.freeze({ journalBinding: consent });
}

/** Read-only, authenticated review preflight; it never grants consent. */
async function readCapabilities({
  serverBaseUrl, deviceAuthorization, fetchImpl = globalThis.fetch, signal,
  clock = Date.now, requestTimeoutMs = 30_000,
} = {}) {
  const client = transport({ serverBaseUrl, deviceAuthorization, fetchImpl, signal, clock, requestTimeoutMs }, requestTimeoutMs + 1);
  try {
    const value = await client.request(contract.capabilitiesPath);
    const validated = capabilities(value, client.origin);
    return contract.capabilitiesKind === "successor" ? freeze(value) : validated;
  }
  catch (error) {
    if (error instanceof SyncFailure) throw error;
    stop("service_unavailable", { retryable: true });
  }
}

function predecessor(value, clock) {
  if (!exact(value, ["schemaVersion", "token", "previousGenerationId", "legacyFingerprint", "fromDay", "throughDay", "expiresAt"])
      || value.schemaVersion !== contract.predecessorVersion
      || !UUID.test(value.token ?? "") || !(value.previousGenerationId === null || UUID.test(value.previousGenerationId ?? ""))
      || !DIGEST.test(value.legacyFingerprint ?? "") || !dayValid(value.fromDay) || !dayValid(value.throughDay)
      || value.fromDay > value.throughDay || !instant(value.expiresAt)
      || Date.parse(value.expiresAt) <= clock()) stop("response_invalid");
  return freeze(value);
}

function renewedPredecessor(value, before, fromDay, throughDay, clock) {
  const renewed = predecessor(value, clock);
  if (renewed.previousGenerationId !== before.previousGenerationId
      || renewed.legacyFingerprint !== before.legacyFingerprint
      || renewed.fromDay < fromDay || renewed.throughDay > throughDay) {
    stop("revision_conflict", { retryable: true });
  }
  return renewed;
}

// The server binds a plan to the complete staged vector. A scoped plan may
// retain previously accepted references in place of disputed local references.
// Its receipt must subsequently identify the exact vector we construct here.
function syncPlan(value, { before, vector, fromDay, throughDay, daysDigest, clock }) {
  if (!plain(value) || value.schemaVersion !== "telemetry-sync-plan-v1.2"
      || value.daysDigest !== daysDigest) stop("response_invalid");
  if (value.state === "full") {
    if (!exact(value, ["schemaVersion", "state", "daysDigest", "predecessor"])) stop("response_invalid");
    // Unlike the discovery token, this one authorizes exactly the staged
    // vector. The server checks the registration again under the write lock.
    const renewed = predecessor(value.predecessor, clock);
    const fingerprint = hash(JSON.stringify(["v12-participant-full-1", before.legacyFingerprint, daysDigest]));
    if (renewed.previousGenerationId !== before.previousGenerationId
        || renewed.legacyFingerprint !== fingerprint || renewed.fromDay !== fromDay || renewed.throughDay !== throughDay) {
      stop("response_invalid");
    }
    return { before: renewed, fromDay, throughDay, days: vector, pending: 0 };
  }
  if (value.state === "held") {
    if (!exact(value, ["schemaVersion", "state", "daysDigest", "heldThroughDay"])
        || value.heldThroughDay !== throughDay) stop("response_invalid");
    stop("history_conflict", { retryable: true });
  }
  if (value.state !== "scoped"
      || !exact(value, ["schemaVersion", "state", "daysDigest", "heldThroughDay", "predecessor", "retainedDays"])
      || !dayValid(value.heldThroughDay) || value.heldThroughDay < fromDay || value.heldThroughDay >= throughDay
      || !Array.isArray(value.retainedDays) || value.retainedDays.length > vector.length) stop("response_invalid");
  const renewed = predecessor(value.predecessor, clock);
  if (renewed.previousGenerationId !== before.previousGenerationId
      || renewed.legacyFingerprint === before.legacyFingerprint
      || typeof renewed.token !== "string" || typeof renewed.legacyFingerprint !== "string"
      || (renewed.previousGenerationId === null && value.retainedDays.length !== 0)) stop("response_invalid");
  const pending = (Date.parse(value.heldThroughDay + "T00:00:00.000Z") - Date.parse(fromDay + "T00:00:00.000Z")) / DAY_MS + 1;
  if (!Number.isSafeInteger(pending) || pending < 1 || pending >= vector.length
      || value.retainedDays.length > pending) stop("response_invalid");
  const retained = [];
  const ids = new Set();
  const localDaysById = new Map();
  for (const entry of vector) {
    if (localDaysById.has(entry.manifestId)) stop("response_invalid");
    localDaysById.set(entry.manifestId, entry);
  }
  for (let i = 0; i < value.retainedDays.length; i += 1) {
    const entry = value.retainedDays[i];
    const expected = vector[pending - value.retainedDays.length + i];
    if (!exact(entry, ["day", "manifestId", "manifestDigest"]) || entry.day !== expected?.day
        || typeof entry.manifestId !== "string" || typeof entry.manifestDigest !== "string"
        || !UUID.test(entry.manifestId ?? "") || !DIGEST.test(entry.manifestDigest ?? "")
        || ids.has(entry.manifestId)
        || (localDaysById.has(entry.manifestId)
          && (localDaysById.get(entry.manifestId).day !== entry.day
            || localDaysById.get(entry.manifestId).manifestDigest !== entry.manifestDigest))) stop("response_invalid");
    ids.add(entry.manifestId);
    retained.push(Object.freeze({ ...entry }));
  }
  const selected = [...retained, ...vector.slice(pending)];
  if (renewed.fromDay !== selected[0]?.day || renewed.throughDay !== throughDay) stop("response_invalid");
  return { before: renewed, fromDay: renewed.fromDay, throughDay, days: selected, pending };
}

function snapshotDay(value, day) {
  try {
    if (!exact(value, ["manifest", "chunks"]) || !Array.isArray(value.chunks)
        || value.chunks.length > contract.maximumDayChunks) stop("index_unavailable", { retryable: true });
    const manifest = JSON.parse(contract.canonicalJson(contract.parseDayManifest(value.manifest)));
    if (manifest.day !== day || manifest.chunks.length !== value.chunks.length
        || hash(contract.dayManifestDigestInput(manifest)) !== manifest.manifestDigest) stop("local_index_changed", { retryable: true });
    let byteCount = 0;
    const seen = { quota: new Set(), session: new Set(), usage: new Set() };
    const chunks = [];
    for (let i = 0; i < value.chunks.length; i += 1) {
      const serialized = contract.canonicalJson(contract.parseChunk(value.chunks[i]));
      byteCount += Buffer.byteLength(serialized, "utf8");
      if (byteCount > MAX_DAY_BYTES) stop("index_unavailable");
      const chunk = JSON.parse(serialized);
      const expected = manifest.chunks[i];
      if (chunk.manifestDigest !== manifest.manifestDigest || chunk.parserVersion !== manifest.parserVersion
          || chunk.chunkId !== expected.chunkId || chunk.chunkDigest !== expected.chunkDigest
          || chunk.records.length !== expected.recordCount
          || hash(contract.canonicalJson(chunk.records)) !== chunk.chunkDigest) stop("local_index_changed", { retryable: true });
      const { stream } = contract.parseChunkId(chunk.chunkId);
      for (const record of chunk.records) {
        const id = contract.recordAnchor(stream, record).occurrenceId;
        if (seen[stream].has(id)) stop("index_unavailable");
        seen[stream].add(id);
      }
      chunks.push(chunk);
    }
    if (contract.validateUsageDay) contract.validateUsageDay(day, chunks
      .filter((chunk) => contract.parseChunkId(chunk.chunkId).stream === "usage")
      .flatMap((chunk) => chunk.records));
    return freeze({ manifest, chunks });
  } catch (error) {
    if (error instanceof SyncFailure) throw error;
    stop("index_unavailable", { retryable: true });
  }
}

function dayCandidate(value, manifest) {
  if (!exact(value, ["manifestId", "day", "manifestDigest", "state", "expectedChunks", "stagedChunks"])
      || !UUID.test(value.manifestId ?? "") || value.day !== manifest.day || value.manifestDigest !== manifest.manifestDigest
      || !["staged", "ready"].includes(value.state) || value.expectedChunks !== manifest.chunks.length
      || !Array.isArray(value.stagedChunks) || value.stagedChunks.length > manifest.chunks.length) stop("response_invalid");
  const expected = new Map(manifest.chunks.map((chunk) => [chunk.chunkId, chunk]));
  const staged = new Set();
  for (const chunk of value.stagedChunks) {
    if (!exact(chunk, ["chunkId", "chunkDigest", "recordCount"]) || staged.has(chunk.chunkId)
        || chunk.chunkDigest !== expected.get(chunk.chunkId)?.chunkDigest
        || chunk.recordCount !== expected.get(chunk.chunkId)?.recordCount) stop("response_invalid");
    staged.add(chunk.chunkId);
  }
  if ((value.state === "ready") !== (staged.size === manifest.chunks.length)) stop("response_invalid");
  return { ...value, staged };
}

function chunkReceipt(value, chunk, candidate) {
  if (!exact(value, ["schemaVersion", "contributionId", "manifestId", "chunkId", "chunkRevision", "status", "replayed", "recordCounts"])
      || value.schemaVersion !== contract.chunkReceiptVersion
      || typeof value.contributionId !== "string" || !value.contributionId.startsWith("chunk:")
      || !UUID.test(value.contributionId.slice(6)) || value.manifestId !== candidate.manifestId
      || value.chunkId !== chunk.chunkId || value.chunkRevision !== 1 || value.status !== "staged"
      || typeof value.replayed !== "boolean" || !exact(value.recordCounts, ["declared", "accepted"])
      || value.recordCounts.declared !== chunk.records.length || value.recordCounts.accepted !== chunk.records.length) stop("response_invalid");
  return value;
}

function activation(value, manifest) {
  const commonKeys = ["schemaVersion", "generationId", "manifestDigest", "fromDay", "throughDay", "replay"];
  const unchanged = exact(value, [...commonKeys, "unchanged", "requestedManifestDigest"])
    && value.unchanged === true && value.replay === true && value.requestedManifestDigest === manifest.manifestDigest;
  if ((!exact(value, commonKeys) && !unchanged) || value.schemaVersion !== contract.activationVersion
      || !UUID.test(value.generationId ?? "") || !DIGEST.test(value.manifestDigest ?? "")
      || (!unchanged && value.manifestDigest !== manifest.manifestDigest)
      || value.fromDay !== manifest.fromDay || value.throughDay !== manifest.throughDay
      || typeof value.replay !== "boolean") stop("response_invalid");
  return value;
}

function publicationSnapshot(value) {
  if (!exact(value, ["fingerprint", "parserVersion"])
      || typeof value.fingerprint !== "string" || !/^[A-Za-z0-9:_-]{1,256}$/u.test(value.fingerprint)
      || typeof value.parserVersion !== "string" || !/^[A-Za-z0-9._:-]{1,128}$/u.test(value.parserVersion)) {
    invalidConfiguration();
  }
  return Object.freeze({ ...value });
}

// A journal is a retry cursor, not an acknowledgement. It holds only the
// immutable manifest identities already staged for an exact local publication.
// The root secret, upload authority and short-lived predecessor token never
// enter it. Every resumed vector still needs the server's full activation proof.
function progressContext(publication, capability, deviceAuthorization, journalBinding) {
  const deviceId = deviceAuthorization.slice("Device um_device_".length,
    "Device um_device_".length + 36);
  const context = {
    schemaVersion: PROGRESS_VERSION,
    parserVersion: publication.parserVersion,
    destinationOrigin: capability.destinationOrigin,
    deviceId,
    enrollmentNamespace: capability.enrollmentNamespace,
    identityVersion: capability.identityVersion,
    policyRevision: capability.policyRevision,
  };
  if (journalBinding?.mode === "accountless_policy") {
    context.authorization = journalBinding.accountless;
  } else {
    // Retain the historical key for the explicit-consent path so existing
    // resumability journals remain valid under the same authorization.
    context.consent = journalBinding;
  }
  return hash(contract.canonicalJson(context));
}

function progressSnapshot(value, expected, revalidateProgress, allowHeadAdvance = false) {
  if (!exact(value, ["schemaVersion", "contextDigest", "sourceFingerprint", "validatedDays",
    "previousGenerationId", "legacyFingerprint", "fromDay", "throughDay", "days"])
      || value.schemaVersion !== PROGRESS_VERSION || value.contextDigest !== expected.contextDigest
      || !DIGEST.test(value.sourceFingerprint ?? "")
      || !(value.previousGenerationId === null || UUID.test(value.previousGenerationId ?? ""))
      || !DIGEST.test(value.legacyFingerprint ?? "")
      || (!allowHeadAdvance && (value.previousGenerationId !== expected.previousGenerationId
        || value.legacyFingerprint !== expected.legacyFingerprint))
      || value.fromDay !== expected.fromDay || !dayValid(value.throughDay)
      || value.throughDay < value.fromDay || value.throughDay > expected.throughDay
      || !Array.isArray(value.days) || value.days.length > expected.count
      || value.days.length > (Date.parse(value.throughDay + "T00:00:00.000Z") - expected.first) / DAY_MS + 1
      || !integer(value.validatedDays, value.days.length)) return null;
  const days = [];
  for (let index = 0; index < value.days.length; index += 1) {
    const entry = value.days[index];
    if (!exact(entry, ["day", "manifestId", "manifestDigest"])
        || entry.day !== new Date(expected.first + index * DAY_MS).toISOString().slice(0, 10)
        || !UUID.test(entry.manifestId ?? "") || !DIGEST.test(entry.manifestDigest ?? "")) return null;
    days.push(Object.freeze({ ...entry }));
  }
  // An acknowledged head can advance while the client loses the response.
  // Recheck every local digest before using the staged references with a new
  // predecessor. The server must still validate the exact vector in its plan.
  const reset = revalidateProgress || value.sourceFingerprint !== expected.sourceFingerprint
    || value.previousGenerationId !== expected.previousGenerationId
    || value.legacyFingerprint !== expected.legacyFingerprint
    || value.throughDay !== expected.throughDay;
  return { days, validatedDays: reset ? 0 : value.validatedDays, reset };
}

/** A closed explicit consent or accountless policy authorization is required. */
async function runSync({
  serverBaseUrl, deviceAuthorization, consent, authorization = undefined, laboratory = undefined, rehearsal = false, production = false, days, readDay, createEnvelope,
  fetchImpl = globalThis.fetch, signal, clock = Date.now,
  maxChunks = 500, maxDurationMs = 60_000, requestTimeoutMs = 30_000,
  activationTimeoutMs = requestTimeoutMs, maxDays = contract.maximumDomainDays,
  progressStore = null, sourcePublication = null, revalidateProgress = false,
  preparePublication = null,
} = {}) {
  const selectedAuthorization = transportAuthorization({ consent, authorization, laboratory, rehearsal, production, serverBaseUrl });
  if (!integer(maxChunks, 2_000) || maxChunks < 1 || !integer(maxDurationMs, 300_000) || maxDurationMs < 1
      || !integer(activationTimeoutMs, 300_000) || activationTimeoutMs < 1
      || !integer(maxDays, contract.maximumDomainDays) || maxDays < 1
      || !Array.isArray(days) || days.length > maxDays || typeof readDay !== "function" || typeof createEnvelope !== "function"
      || days.some((day, index) => !dayValid(day) || (index > 0 && day <= days[index - 1]))) invalidConfiguration();
  if (typeof revalidateProgress !== "boolean"
      || (preparePublication !== null && (typeof preparePublication !== "function" || sourcePublication !== null))
      || (progressStore !== null && (!plain(progressStore)
      || typeof progressStore.read !== "function" || typeof progressStore.write !== "function"))) invalidConfiguration();
  let publication = progressStore === null || preparePublication !== null ? null : publicationSnapshot(sourcePublication);
  const localDays = [...days];
  const client = transport({ serverBaseUrl, deviceAuthorization, fetchImpl, signal, clock, requestTimeoutMs,
    paceDeviceSync: contract.scopedSyncPlan === true }, maxDurationMs);
  let daysTotal = localDays.length;
  let stagedDays = 0;
  let newDayCheckpoint = false;
  let chunksUploaded = 0;
  let chunksSkipped = 0;
  let recordsUploaded = 0;
  let active = null;
  let scopedPending = 0;
  let conflictDiscovery = null;
  async function progressOperation(operation) {
    try { return await client.bounded(operation); }
    catch (error) {
      if (error instanceof SyncFailure || error instanceof PassBudgetReached) throw error;
      stop("index_unavailable", { retryable: true });
    }
  }
  function outcome(error = null) {
    const failure = scopedPending > 0 ? Object.freeze({
      code: "history_conflict", retryable: true, deviceUnavailable: false, retryAfterMilliseconds: null,
    }) : error instanceof SyncFailure ? Object.freeze({
      code: error.failureCode, retryable: error.retryable, deviceUnavailable: error.deviceUnavailable,
      retryAfterMilliseconds: error.retryAfterMilliseconds,
    }) : null;
    return Object.freeze({
      schemaVersion: RUN_VERSION,
      status: scopedPending > 0 ? "partial" : active ? "complete"
        : failure && !["admission_exhausted", "interrupted", "history_conflict"].includes(failure.code) ? "failed" : "partial",
      daysTotal, daysSynced: active ? daysTotal - scopedPending : 0,
      daysPending: active ? scopedPending : daysTotal,
      chunksUploaded, chunksSkipped, recordsUploaded, stagedDays,
      acknowledgedThroughDay: scopedPending > 0 ? null : active?.throughDay ?? null,
      domainGenerationId: active?.generationId ?? null,
      ...(contract.scopedSyncPlan === true ? {
        activationAccepted: active !== null && active.replay === false && active.unchanged !== true,
        // An in-process scheduling hint only. Re-reading an old checkpoint
        // or validating it against a new local index is not new network work.
        ...(error instanceof DeviceAttemptLimit && newDayCheckpoint ? { admissionProgress: true } : {}),
      } : {}),
      orphanChunkIds: Object.freeze([]), failure, networkActivity: client.networkActivity(),
    });
  }
  try {
    const capability = capabilities(await client.request(contract.capabilitiesPath), client.origin);
    requireTransportAdmission(capability, authorization !== undefined);
    const binding = Object.freeze({ destinationOrigin: capability.destinationOrigin, enrollmentNamespace: capability.enrollmentNamespace });
    const projectionContext = Object.freeze({ binding, ...(contract.capabilitiesKind === "successor"
      ? { activationTime: capability.activationTime } : {}) });
    // The local projection can depend on an existing account root as well as
    // indexed facts. Resolve and pin that evidence under the authenticated
    // binding before any saved prefix is trusted. The hook is pass-bounded.
    if (preparePublication !== null) {
      try { publication = publicationSnapshot(await client.bounded(() => preparePublication(projectionContext))); }
      catch (error) {
        if (error instanceof SyncFailure || error instanceof PassBudgetReached) throw error;
        stop((error?.code ?? error?.failureCode) === "local_index_changed" ? "local_index_changed" : "index_unavailable",
          { retryable: true });
      }
    }
    const initial = await client.request(contract.predecessorPath, { body: {}, planHeaders: contract.scopedSyncPlan === true });
    const negotiated = contract.scopedSyncPlan === true && initial.supported === true;
    let before = predecessor(contract.scopedSyncPlan === true ? initial.value : initial, clock);
    const fromDay = localDays.length ? [before.fromDay, localDays[0]].sort()[0] : before.fromDay;
    const throughDay = localDays.length ? [before.throughDay, localDays.at(-1)].sort().at(-1) : before.throughDay;
    const first = Date.parse(fromDay + "T00:00:00.000Z");
    const count = (Date.parse(throughDay + "T00:00:00.000Z") - first) / DAY_MS + 1;
    if (!integer(count, maxDays) || count < 1) stop("index_unavailable");
    daysTotal = count;
    const scope = progressStore === null ? null : {
      contextDigest: progressContext(publication, capability, deviceAuthorization,
        selectedAuthorization.journalBinding),
      sourceFingerprint: hash(publication.fingerprint),
      previousGenerationId: before.previousGenerationId, legacyFingerprint: before.legacyFingerprint,
      fromDay, throughDay, count, first,
    };
    let vector = [];
    let validatedDays = 0;
    async function saveProgress() {
      if (progressStore === null) return;
      const saved = freeze({ schemaVersion: PROGRESS_VERSION,
        contextDigest: scope.contextDigest, sourceFingerprint: scope.sourceFingerprint, validatedDays,
        previousGenerationId: scope.previousGenerationId, legacyFingerprint: scope.legacyFingerprint,
        fromDay, throughDay, days: vector.map((entry) => ({ ...entry })),
      });
      await progressOperation(() => progressStore.write(saved));
    }
    if (progressStore !== null) {
      const saved = await progressOperation(() => progressStore.read());
      const resumed = progressSnapshot(saved, scope, revalidateProgress, negotiated);
      if (resumed !== null) {
        vector = resumed.days;
        validatedDays = resumed.validatedDays;
        if (resumed.reset) await saveProgress();
      } else if (saved !== null) await progressOperation(() => progressStore.write(null));
    }
    async function prepareDay(day) {
      let prepared;
      try { prepared = snapshotDay(await client.bounded(() => readDay(day, projectionContext)), day); }
      catch (error) {
        if (error instanceof SyncFailure || error instanceof PassBudgetReached) throw error;
        stop(error?.code === "local_index_changed" ? "local_index_changed" : "index_unavailable", { retryable: true });
      }
      if (publication !== null && prepared.manifest.parserVersion !== publication.parserVersion) {
        stop("local_index_changed", { retryable: true });
      }
      return prepared;
    }
    stagedDays = validatedDays;
    let changedDay = null;
    // An ordinary append may publish a new generation between passes while
    // leaving years of earlier days identical. Verify those manifests locally
    // under the NEW pinned reader; do not repeat their network round trips.
    // Revalidation itself checkpoints, so a stable generation can span passes.
    for (let i = validatedDays; i < vector.length; i += 1) {
      const prepared = await prepareDay(vector[i].day);
      if (prepared.manifest.manifestDigest !== vector[i].manifestDigest) {
        vector = vector.slice(0, i);
        validatedDays = i;
        stagedDays = i;
        changedDay = prepared;
        await saveProgress();
        break;
      }
      validatedDays += 1;
      stagedDays = validatedDays;
      await saveProgress();
      await client.bounded(() => new Promise((resolve) => setImmediate(resolve)));
    }
    for (let i = vector.length; i < count; i += 1) {
      client.remaining();
      const day = new Date(first + i * DAY_MS).toISOString().slice(0, 10);
      const prepared = changedDay ?? await prepareDay(day);
      changedDay = null;
      const candidate = dayCandidate(await client.request(contract.dayManifestsPath,
        { body: prepared.manifest, maximumBytes: MAX_VECTOR_RESPONSE_BYTES }), prepared.manifest);
      for (const chunk of prepared.chunks) {
        if (candidate.staged.has(chunk.chunkId)) { chunksSkipped += 1; continue; }
        if (chunksUploaded >= maxChunks) return outcome();
        client.remaining();
        let body;
        try {
          const envelope = await client.bounded(() => createEnvelope(chunk));
          body = JSON.stringify(contract.validateEnvelope(envelope));
        } catch (error) {
          if (error instanceof SyncFailure || error instanceof PassBudgetReached) throw error;
          stop("index_unavailable", { retryable: true });
        }
        const authorization = await client.request("/api/v1/device/upload-authorizations", { body: {
          envelopeDigest: hash(body), contentLengthBytes: Buffer.byteLength(body, "utf8"),
          contentType: "application/json", telemetrySchemaVersion: contract.contributionSchemaVersion,
        } });
        if (!exact(authorization, ["uploadAuthorization", "expiresAt"])
            || !UPLOAD_AUTH.test(authorization.uploadAuthorization ?? "")
            || !instant(authorization.expiresAt) || Date.parse(authorization.expiresAt) <= clock()) stop("response_invalid");
        chunkReceipt(await client.request("/api/v1/contributions", {
          body, authorization: "Upload " + authorization.uploadAuthorization,
        }), chunk, candidate);
        chunksUploaded += 1;
        recordsUploaded += chunk.records.length;
      }
      stagedDays += 1;
      vector.push({ day, manifestId: candidate.manifestId, manifestDigest: prepared.manifest.manifestDigest });
      validatedDays = vector.length;
      await saveProgress();
      if (progressStore !== null) newDayCheckpoint = true;
      // Yield between days without retaining their records; the local
      // companion must remain responsive while historical projection runs.
      await client.bounded(() => new Promise((resolve) => setImmediate(resolve)));
    }
    const after = capabilities(await client.request(contract.capabilitiesPath), client.origin);
    requireTransportAdmission(after, authorization !== undefined);
    if (after.enrollmentNamespace !== capability.enrollmentNamespace
        || after.policyRevision !== capability.policyRevision) stop("revision_conflict", { retryable: true });
    // A resumed prefix is trusted only for the pinned predecessor, not merely
    // for its date range. Re-read that state before the atomic server proof;
    // this also renews the short-lived token without persisting a capability.
    let selected = { fromDay, throughDay, days: vector, pending: 0 };
    if (negotiated) {
      // Only conflicts while planning or activating this negotiated vector
      // can be retried against a newly proven head. Keep the original
      // discovery state, since a scoped predecessor has a different digest.
      conflictDiscovery = before;
      const daysDigest = hash(contract.canonicalJson(vector));
      const response = await client.request(contract.predecessorPath, {
        body: { schemaVersion: "telemetry-sync-plan-request-v1.2",
          previousGenerationId: before.previousGenerationId, legacyFingerprint: before.legacyFingerprint,
          fromDay, throughDay, daysDigest },
        maximumBytes: MAX_VECTOR_RESPONSE_BYTES, allowHeadRecheck: true,
      });
      selected = syncPlan(response, { before, vector, fromDay, throughDay, daysDigest, clock });
      before = selected.before;
    } else if (progressStore !== null || Date.parse(before.expiresAt) <= clock() + activationTimeoutMs) {
      before = renewedPredecessor(await client.request(contract.predecessorPath, { body: {} }), before, fromDay, throughDay, clock);
    }
    const manifest = {
      schemaVersion: contract.domainManifestSchemaVersion, fromDay: selected.fromDay, throughDay: selected.throughDay,
      predecessor: { token: before.token, previousGenerationId: before.previousGenerationId, legacyFingerprint: before.legacyFingerprint },
      days: selected.days, manifestDigest: "0".repeat(64),
    };
    manifest.manifestDigest = hash(contract.domainManifestDigestInput(manifest));
    try { contract.parseDomainManifest(manifest); } catch { stop("response_invalid"); }
    // A full proof can outlast an ordinary request. Its own deadline is
    // still capped by the remaining pass and the caller's cancellation.
    active = activation(await client.request(contract.activationPath, {
      body: manifest, recognizeRekeyHold: negotiated, allowHeadRecheck: negotiated, timeoutMs: activationTimeoutMs,
      predecessorExpiresAt: Date.parse(before.expiresAt),
    }), manifest);
    conflictDiscovery = null;
    scopedPending = selected.pending;
    if (progressStore !== null && scopedPending === 0) {
      // The verified server receipt is authoritative even if cleanup fails.
      // A leftover cursor has the old predecessor and cannot acknowledge a
      // different generation on the next pass.
      try { await progressOperation(() => progressStore.write(null)); } catch { /* Recover on the next pass. */ }
    }
    return outcome();
  } catch (error) {
    let changedHead = false;
    if (progressStore !== null && conflictDiscovery !== null && error instanceof SyncFailure
        && error.failureCode === "revision_conflict" && error.recheckHead === true) {
      try {
        const fresh = await client.request(contract.predecessorPath, { body: {}, planHeaders: true });
        if (fresh.supported) {
          const current = predecessor(fresh.value, clock);
          changedHead = current.previousGenerationId !== conflictDiscovery.previousGenerationId
            || current.legacyFingerprint !== conflictDiscovery.legacyFingerprint;
        }
      } catch { /* An unproven change cannot preserve a conflicting cursor. */ }
    }
    if (progressStore !== null && error instanceof SyncFailure
        && (error.failureCode === "local_index_changed"
          || (error.failureCode === "revision_conflict" && !changedHead))) {
      try { await progressOperation(() => progressStore.write(null)); } catch { /* The next read revalidates its scope. */ }
    }
    if (error instanceof PassBudgetReached || error instanceof SyncFailure) return outcome(error);
    return outcome(new SyncFailure("response_invalid"));
  }
}

return Object.freeze({ readCapabilities, runSync });
}
