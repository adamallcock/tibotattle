import { createHash } from "node:crypto";

import {
  TELEMETRY_PLAN_TYPES,
  isTelemetryV11ShareableToken,
} from "@app-usagemonitor/telemetry-contract";

import {
  exportLimitProvider,
  exportModelProvider,
  recognizedExportModelId,
} from "../export/index.js";

// telemetry-contribution-v1.0 chunk derivation over the local unified index.
// Maintained lifecycle and privacy boundaries live in
// docs/reference/schema-contracts.md and docs/reference/local-data-and-privacy.md.
//
// History is deterministically partitioned client-side: per stream, per UTC
// day, ordered by a total order any two scans reproduce, split into segments
// of at most 200 records. The digest identity is SHA-256 over the canonical
// minified JSON array of a chunk's records — the same serialization the
// worker recomputes — so an unchanged day re-derives to the identical digest
// and is never re-sent, and a changed day supersedes at revision + 1.
//
// The worker's fail-closed validators (apps/worker/src/telemetry-v1.ts) are
// the wire contract; every bound here mirrors one there. A row the contract
// cannot carry is excluded deterministically and counted, never shipped and
// never silently mutated.

export const TELEMETRY_V1_CONTRIBUTION_SCHEMA_VERSION =
  "telemetry-contribution-v1.0";
export const TELEMETRY_V1_ENVELOPE_SCHEMA_VERSION = "telemetry-envelope-v1.0";
// Required consent identifiers (design section 5). Drift against the stored
// consent record halts auto-upload by construction because equality is exact.
export const TELEMETRY_V1_FIELD_DICTIONARY_VERSION =
  "telemetry-v1.0-registry-2026-08-07.1";
export const TELEMETRY_V1_PRIVACY_CONTRACT_VERSION =
  "ongoing-privacy-safe-telemetry-v1.0";

export const MAX_TELEMETRY_V1_CHUNK_RECORDS = 200;
export const MAX_TELEMETRY_V1_CHUNK_CANONICAL_BYTES = 1_250_000;

export const TELEMETRY_V1_STREAMS = Object.freeze(["quota", "session", "usage"]);

const DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/u;
const DAY_MILLISECONDS = 24 * 60 * 60 * 1_000;
const BOUNDED_TOKEN = /^[A-Za-z0-9._:-]{1,64}$/u;
const OCCURRENCE_ID = /^[A-Za-z0-9._:-]{8,128}$/u;
const SESSION_UUID = /^[A-Za-z0-9._:-]{8,128}$/u;
const TOOL_CLASS_KEY = /^[a-zA-Z][A-Za-z0-9]{0,31}$/u;
const PARSER_VERSION = /^[A-Za-z0-9._-]{1,64}$/u;
const DIGEST_HEX = /^[0-9a-f]{64}$/u;
const CHUNK_ID =
  /^(usage|quota|session):(\d{4}-\d{2}-\d{2}):(0|[1-9]\d{0,4})$/u;
const MAX_TOKEN_COMPONENT = 1_000_000_000_000;
const MAX_TOOL_CLASS_COUNT = 1_000_000_000;
const MAX_TOOL_CLASS_ENTRIES = 32;
const MAX_WINDOW_DURATION_MINUTES = 527_040;
const MAX_CHUNK_REVISION = 1_000_000;
const MAX_ORPHAN_CHUNK_IDS = 64;
const PLAN_TYPES = new Set(TELEMETRY_PLAN_TYPES);
// Transport canary, re-pinned from the v0.1 projection for v1.0: raw scope
// identifiers never leave the device. `sessionUuid` is the one deliberate
// v1.0 addition and is allowlisted by exact name; these remain forbidden in
// any serialized chunk plaintext.
const FORBIDDEN_TRANSPORT_KEYS = Object.freeze([
  "\"accountScopeId\"",
  "\"sessionScopeId\"",
  "\"participantId\"",
  "\"providerStateId\"",
]);
// A model token is a bare string value, so the transport canary can match it
// only by exact serialized equality (its grammar admits no quote).
const FORBIDDEN_TRANSPORT_VALUES = new Set(FORBIDDEN_TRANSPORT_KEYS);
// The per-row guarded declared model name (KC-3). Same text as the local
// index's UNIFIED_MODEL_EVIDENCE_JOIN (aliases `u` = usage_event,
// `mt` = model_token); a test pins the equality.
const MODEL_TOKEN_JOIN = "LEFT JOIN model_token mt ON mt.id = u.model_token_id";
const MODEL_TOKEN_DISPOSITIONS = new Set(["wire_token", "out_of_grammar"]);
const UNRECOGNIZED_MODEL = Object.freeze({
  modelId: "unrecognized",
  provider: "unknown",
});

const ERROR_CODES = new Set([
  "index_unavailable",
  "derivation_invalid",
  "chunk_invalid",
  "plan_invalid",
]);

export class TelemetryV1ChunkError extends Error {
  constructor(code) {
    if (!ERROR_CODES.has(code)) {
      throw new TypeError("Unknown telemetry v1 chunk error code");
    }
    super("Telemetry v1 chunk derivation failed closed");
    this.name = "TelemetryV1ChunkError";
    this.code = `telemetry_v1_${code}`;
  }
}

function fail(code) {
  throw new TelemetryV1ChunkError(code);
}

/**
 * The canonical serializer both sides digest: compact JSON with object keys
 * sorted by UTF-16 code unit, arrays in order. Byte-identical to the worker's
 * `canonicalJson` (apps/worker/src/canonical-json.ts) by construction.
 */
export function telemetryV1CanonicalJson(value) {
  if (Array.isArray(value)) {
    return `[${value.map((entry) => telemetryV1CanonicalJson(entry)).join(",")}]`;
  }
  if (typeof value === "object" && value !== null) {
    return `{${Object.keys(value).sort()
      .map((key) => `${JSON.stringify(key)}:${telemetryV1CanonicalJson(value[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

function sha256Hex(text) {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

export function telemetryV1ChunkDigest(records) {
  return sha256Hex(telemetryV1CanonicalJson(records));
}

/**
 * Day digest: SHA-256 over the day's chunk digests concatenated in
 * (stream ASC, seq ASC) order — the exact order the worker reads back from
 * its journal. History digest: SHA-256 over day digests in day order.
 */
export function telemetryV1DayDigest(chunks) {
  const ordered = [...chunks].sort((left, right) => (
    left.stream === right.stream
      ? left.chunkSeq - right.chunkSeq
      : left.stream < right.stream ? -1 : 1
  ));
  return sha256Hex(ordered.map((chunk) => chunk.chunkDigest).join(""));
}

export function telemetryV1HistoryDigest(days) {
  if (days.length === 0) return null;
  const ordered = [...days].sort((left, right) => (
    left.day < right.day ? -1 : left.day > right.day ? 1 : 0
  ));
  return sha256Hex(ordered.map((day) => day.dayDigest).join(""));
}

function isUtcDay(value) {
  if (typeof value !== "string" || !DAY_PATTERN.test(value)) return false;
  const epoch = Date.parse(`${value}T00:00:00.000Z`);
  return Number.isFinite(epoch)
    && new Date(epoch).toISOString().slice(0, 10) === value;
}

function dayBounds(day) {
  if (!isUtcDay(day)) fail("derivation_invalid");
  const startMs = Date.parse(`${day}T00:00:00.000Z`);
  return { startMs, endMs: startMs + DAY_MILLISECONDS };
}

function instant(milliseconds) {
  return new Date(Number(milliseconds)).toISOString();
}

function utcDay(milliseconds) {
  const value = Number(milliseconds);
  if (!Number.isSafeInteger(value)) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString().slice(0, 10);
}

function tokenComponent(value) {
  if (value === null || value === undefined) return null;
  const selected = Number(value);
  if (!Number.isSafeInteger(selected)
      || selected < 0
      || selected > MAX_TOKEN_COMPONENT) {
    return undefined;
  }
  return selected;
}

function boundedToken(value) {
  return typeof value === "string" && BOUNDED_TOKEN.test(value) ? value : null;
}

/**
 * True when a stored model token may leave the device as itself: inside the
 * v1.x token grammar, clear of the contract's privacy canary, and not one of
 * v1.0's forbidden transport values. Anything else ships as `unrecognized`.
 */
function shareableTelemetryModelToken(token) {
  return isTelemetryV11ShareableToken(token)
    && !FORBIDDEN_TRANSPORT_VALUES.has(JSON.stringify(token));
}

/**
 * The one model-identity rule of the v1.0, v1.1 and v1.2 usage projection
 * (C-KC3 §2.4; docs/decisions/2026-10-02-catalog-vocabulary-plain-text.md).
 *
 * Legacy mode (a day before this device's pass-through day, or a reader
 * built without one) never reads the token: it projects the stored catalog
 * id exactly as 0.1.28 did, so a later catalog edit cannot relabel a legacy
 * day; only a reviewed parser bump changes `m.model_id`.
 *
 * Pass-through mode ships the stored token verbatim. Recognition decides only
 * the provider, and only for a token byte-equal to a compiled catalog id; a
 * case variant or an unreviewed name carries `unknown`. Out-of-grammar
 * declarations, and tokens the privacy canary or the v1.0 transport check
 * would refuse, ship as `unrecognized`. Rows without a token (written before
 * v24, or with no declared model) project from `m.model_id` in both modes.
 */
export function projectTelemetryModelIdentity(row, {
  passThrough = false,
  shareable = shareableTelemetryModelToken,
} = {}) {
  const disposition = row?.model_token_disposition ?? null;
  if (passThrough !== true || disposition === null) {
    const modelId = boundedToken(row?.model_id);
    return { modelId, provider: exportModelProvider(modelId) };
  }
  if (!MODEL_TOKEN_DISPOSITIONS.has(disposition)) fail("derivation_invalid");
  if (disposition === "out_of_grammar") return UNRECOGNIZED_MODEL;
  const token = boundedToken(row.model_token);
  if (token === null) fail("derivation_invalid");
  if (!shareable(token)) return UNRECOGNIZED_MODEL;
  return {
    modelId: token,
    provider: recognizedExportModelId(token) === token
      ? exportModelProvider(token)
      : "unknown",
  };
}

function tableExists(database, name) {
  return database.prepare(
    "SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = ?",
  ).get(name) !== undefined;
}

function splitIntoChunks(stream, day, records, parserVersions, fallbackParserVersion) {
  const chunks = [];
  for (let offset = 0; offset < records.length;
    offset += MAX_TELEMETRY_V1_CHUNK_RECORDS) {
    const seq = offset / MAX_TELEMETRY_V1_CHUNK_RECORDS;
    const segment = records.slice(
      offset,
      offset + MAX_TELEMETRY_V1_CHUNK_RECORDS,
    );
    const canonical = telemetryV1CanonicalJson(segment);
    if (Buffer.byteLength(canonical, "utf8")
        > MAX_TELEMETRY_V1_CHUNK_CANONICAL_BYTES) {
      fail("derivation_invalid");
    }
    // The chunk's parser stamp is the lexicographically greatest distinct
    // parser version among its source rows — deterministic under any scan
    // order, and honest about a mixed-parser day: the digest identity is the
    // records alone, so the stamp never perturbs supersession.
    const stamped = parserVersions === null
      ? fallbackParserVersion
      : [...parserVersions.slice(offset, offset + MAX_TELEMETRY_V1_CHUNK_RECORDS)]
        .sort()
        .at(-1) ?? fallbackParserVersion;
    if (!PARSER_VERSION.test(stamped)) fail("derivation_invalid");
    chunks.push(Object.freeze({
      stream,
      chunkDay: day,
      chunkSeq: seq,
      chunkId: `${stream}:${day}:${seq}`,
      chunkDigest: sha256Hex(canonical),
      recordCount: segment.length,
      parserVersion: stamped,
      records: Object.freeze(segment),
    }));
  }
  return chunks;
}

/**
 * A bounded reader over one open unified index connection. Reads are strictly
 * read-only; per-day queries stream off the observed-at index, and the
 * session dimension is grouped once via the session index. The reader carries
 * no device salt: `sessionUuid` is a stored column (raw, per the owner's
 * ruling), with the stable hex of the local join key as the deterministic
 * stand-in for sessions indexed before identity recording existed.
 *
 * The unified index is reached only through injected ports: the open database
 * handle plus the index's own row codecs — the outcome and reasoning-effort
 * ordinal decoders and the fallback parser stamp — supplied by the
 * composition root that owns the index module. The contribution owner never
 * reaches back into legacy flat source for them.
 *
 * `modelTokenPassThroughFromDay` is this device's pass-through day E, read by
 * the composition root from the published index through the fail-closed
 * epoch authority: days on or after E project guarded model tokens
 * (`projectTelemetryModelIdentity`). Its `null` default (every day legacy)
 * exists only for fixtures that call the reader directly; every production
 * call site passes the authority value (a source ratchet enforces it).
 */
export function createTelemetryV1IndexReader(database, {
  outcomeName,
  reasoningEffortName,
  fallbackParserVersion,
  modelTokenPassThroughFromDay = null,
} = {}) {
  if (!database || typeof database.prepare !== "function"
      || typeof outcomeName !== "function"
      || typeof reasoningEffortName !== "function"
      || typeof fallbackParserVersion !== "string"
      || !PARSER_VERSION.test(fallbackParserVersion)
      || (modelTokenPassThroughFromDay !== null
        && !isUtcDay(modelTokenPassThroughFromDay))) {
    fail("index_unavailable");
  }
  const identityAvailable = tableExists(database, "session_identity");
  const toolClassAvailable = tableExists(database, "tool_class_count");
  const identityJoin = identityAvailable
    ? "LEFT JOIN session_identity si ON si.session_local = u.session_local"
    : "";
  const identityColumn = identityAvailable
    ? "si.session_uuid"
    : "NULL";
  // Indexes older than user_version 14 have no token table or column; their
  // rows project exactly like token-less v14 rows (from `m.model_id`).
  const modelTokenAvailable = tableExists(database, "model_token")
    && database.prepare(
      "SELECT 1 AS present FROM pragma_table_info('usage_event') WHERE name = 'model_token_id'",
    ).get() !== undefined;
  const modelTokenJoin = modelTokenAvailable ? MODEL_TOKEN_JOIN : "";
  const modelTokenColumns = modelTokenAvailable
    ? "mt.disposition AS model_token_disposition, mt.token AS model_token"
    : "NULL AS model_token_disposition, NULL AS model_token";
  const passThroughDay = (day) => modelTokenPassThroughFromDay !== null
    && typeof day === "string"
    && day >= modelTokenPassThroughFromDay;
  // Withholding is decided once per distinct token for this reader.
  const shareableCache = new Map();
  const shareable = (token) => {
    let result = shareableCache.get(token);
    if (result === undefined) {
      result = shareableTelemetryModelToken(token);
      shareableCache.set(token, result);
    }
    return result;
  };

  const usageStatement = database.prepare(`
    SELECT u.event_key AS event_key,
           u.observed_at_ms AS observed_at_ms,
           u.session_local AS session_local,
           ${identityColumn} AS session_uuid,
           m.model_id AS model_id,
           ${modelTokenColumns},
           t.api_service_tier AS api_service_tier,
           t.billing_surface AS billing_surface,
           t.codex_speed_mode AS codex_speed_mode,
           s.agent_scope AS agent_scope,
           s.surface AS surface,
           u.reasoning_effort AS reasoning_effort,
           u.outcome AS outcome,
           u.tokens_in_uncached AS tokens_in_uncached,
           u.tokens_in_cache_read AS tokens_in_cache_read,
           u.tokens_in_cache_write AS tokens_in_cache_write,
           u.tokens_out_text AS tokens_out_text,
           u.tokens_out_reasoning AS tokens_out_reasoning,
           u.tokens_out_combined AS tokens_out_combined,
           u.total_input_context AS total_input_context,
           p.parser_version AS parser_version
    FROM usage_event u
    JOIN model m ON m.id = u.model_id
    JOIN tier_semantics t ON t.id = u.tier_id
    JOIN surface_class s ON s.id = u.surface_id
    JOIN parser_version p ON p.id = u.parser_version_id
    ${identityJoin}
    ${modelTokenJoin}
    WHERE u.observed_at_ms >= ? AND u.observed_at_ms < ?
    ORDER BY u.observed_at_ms, u.event_key`);
  const quotaStatement = database.prepare(`
    SELECT observed_at_ms, limit_id, slot, plan_type, used_percent,
           resets_at_ms, duration_mins
    FROM quota_observation
    WHERE observed_at_ms >= ? AND observed_at_ms < ?
    ORDER BY observed_at_ms, limit_id, slot`);
  // One corpus-wide GROUP BY, cached across days. The previous per-day
  // statement re-grouped every usage_event row (a string-keyed scan) for
  // every derived day, which made a first full-history pass quadratic in
  // corpus size and pinned the companion's event loop for its whole
  // duration (observed live 2026-08-10: sqlite3BlobCompare dominating a
  // 99%-CPU spin). The global ordering (first_ms, session_local) restricted
  // to a day's range is exactly the order the per-day statement produced,
  // so derived chunk digests are unchanged.
  const allSessionsStatement = database.prepare(`
    SELECT u.session_local AS session_local,
           MIN(u.observed_at_ms) AS first_ms,
           ${identityColumn} AS session_uuid
    FROM usage_event u
    ${identityJoin}
    GROUP BY u.session_local
    ORDER BY first_ms, u.session_local`);
  let sessionFirstsCache = null;
  function sessionFirsts() {
    sessionFirstsCache ??= allSessionsStatement.all();
    return sessionFirstsCache;
  }
  // Same treatment for tool-class counts: one ordered scan into a map
  // instead of one indexed-by-nothing lookup per session per day. Rows are
  // pre-ordered by tool_class within each session, matching the order the
  // per-session statement produced.
  const allToolClassStatement = toolClassAvailable
    ? database.prepare(`
      SELECT session_local, tool_class, count FROM tool_class_count
      ORDER BY session_local, tool_class`)
    : null;
  // A session dimension record carries no model, so its provider is the one
  // its own events agree on. A session spanning two vendors has no single
  // honest answer, so it reports "unknown" rather than picking a winner.
  // One ordered corpus-wide scan, same shape as the tool-class map below.
  // Each event's provider is projected in the mode of the session's first
  // day (the day its record ships on), so a session uploaded under legacy
  // rules keeps a byte-identical record.
  const sessionProviderGroup = modelTokenAvailable
    ? "u.session_local, m.model_id, u.model_token_id"
    : "u.session_local, m.model_id";
  const allSessionProviderStatement = database.prepare(`
    SELECT u.session_local AS session_local, m.model_id AS model_id,
           ${modelTokenColumns}
    FROM usage_event u
    JOIN model m ON m.id = u.model_id
    ${modelTokenJoin}
    GROUP BY ${sessionProviderGroup}
    ORDER BY ${sessionProviderGroup}`);
  let sessionProviderCache = null;
  function providerBySession() {
    if (sessionProviderCache === null) {
      const passThroughBySession = new Map();
      for (const row of sessionFirsts()) {
        passThroughBySession.set(
          sessionKey(row.session_local),
          passThroughDay(utcDay(row.first_ms)),
        );
      }
      sessionProviderCache = new Map();
      for (const row of allSessionProviderStatement.all()) {
        const key = sessionKey(row.session_local);
        const providers = sessionProviderCache.get(key);
        const { provider } = projectTelemetryModelIdentity(row, {
          passThrough: passThroughBySession.get(key) === true,
          shareable,
        });
        if (providers === undefined) {
          sessionProviderCache.set(key, new Set([provider]));
        } else {
          providers.add(provider);
        }
      }
    }
    return sessionProviderCache;
  }
  // session_local is stored as a BLOB, which node:sqlite surfaces as a fresh
  // Uint8Array per row — a Map keyed on the raw value would compare by
  // reference and never hit. Key on a canonical string encoding instead.
  function sessionKey(value) {
    return typeof value === "string"
      ? `s:${value}`
      : `b:${Buffer.from(value).toString("hex")}`;
  }
  let toolClassCache = null;
  function toolClassBySession() {
    if (toolClassCache === null) {
      toolClassCache = new Map();
      if (allToolClassStatement !== null) {
        for (const row of allToolClassStatement.all()) {
          const key = sessionKey(row.session_local);
          const rows = toolClassCache.get(key);
          if (rows === undefined) {
            toolClassCache.set(key, [row]);
          } else {
            rows.push(row);
          }
        }
      }
    }
    return toolClassCache;
  }
  const daysStatement = database.prepare(`
    SELECT DISTINCT day FROM (
      SELECT date(observed_at_ms / 1000, 'unixepoch') AS day FROM usage_event
      UNION
      SELECT date(observed_at_ms / 1000, 'unixepoch') AS day
      FROM quota_observation
    )
    ORDER BY day`);

  function sessionUuidFor(row) {
    const stored = row.session_uuid;
    if (typeof stored === "string" && SESSION_UUID.test(stored)) return stored;
    // Deterministic stand-in for pre-identity rows: the stable hex of the
    // local join key. Content-free by construction and stable across scans,
    // so dedupe and supersession keep working; the day revises itself the
    // moment a re-scan records the raw identity.
    const key = Buffer.from(row.session_local).toString("hex");
    return SESSION_UUID.test(key) ? key : null;
  }

  function usageRecords(day) {
    const { startMs, endMs } = dayBounds(day);
    const passThrough = passThroughDay(day);
    const records = [];
    const parserVersions = [];
    let excluded = 0;
    for (const row of usageStatement.iterate(startMs, endMs)) {
      const sessionUuid = sessionUuidFor(row);
      // Model names are vocabulary, not account identifiers
      // (docs/decisions/2026-10-02-catalog-vocabulary-plain-text.md). Days
      // before this device's pass-through day keep the stored catalog id or
      // `unknown`; days on or after it carry the guarded declared name as
      // stored, or `unrecognized` when it is out of grammar or trips the
      // privacy canary. The provider is `openai_codex` only for a name
      // byte-equal to a compiled catalog id. Nothing logs or lists names.
      const { modelId, provider } = projectTelemetryModelIdentity(row, {
        passThrough,
        shareable,
      });
      const eventId = Buffer.from(row.event_key).toString("hex");
      const components = {
        inputUncachedTokens: tokenComponent(row.tokens_in_uncached),
        inputCacheReadTokens: tokenComponent(row.tokens_in_cache_read),
        inputCacheWriteTokens: tokenComponent(row.tokens_in_cache_write),
        outputTextTokens: tokenComponent(row.tokens_out_text),
        outputReasoningTokens: tokenComponent(row.tokens_out_reasoning),
        outputCombinedTokens: tokenComponent(row.tokens_out_combined),
      };
      const totalInputContextTokens = tokenComponent(row.total_input_context);
      const bounded = {
        speedMode: boundedToken(row.codex_speed_mode),
        apiServiceTier: boundedToken(row.api_service_tier),
        surface: boundedToken(row.surface),
        billingSurface: boundedToken(row.billing_surface),
        agentScope: boundedToken(row.agent_scope),
      };
      if (sessionUuid === null
          || modelId === null
          || !OCCURRENCE_ID.test(eventId)
          || totalInputContextTokens === undefined
          || Object.values(components).includes(undefined)
          || Object.values(bounded).includes(null)) {
        excluded += 1;
        continue;
      }
      records.push({
        schemaVersion: "usage-event-v1.0",
        eventId,
        eventTime: instant(row.observed_at_ms),
        sessionUuid,
        provider,
        modelId,
        speedMode: bounded.speedMode,
        apiServiceTier: bounded.apiServiceTier,
        surface: bounded.surface,
        billingSurface: bounded.billingSurface,
        reasoningEffort: reasoningEffortName(Number(row.reasoning_effort)),
        agentScope: bounded.agentScope,
        outcome: outcomeName(Number(row.outcome)),
        totalInputContextTokens,
        components,
      });
      parserVersions.push(
        typeof row.parser_version === "string"
          && PARSER_VERSION.test(row.parser_version)
          ? row.parser_version
          : fallbackParserVersion,
      );
    }
    return { records, parserVersions, excluded };
  }

  function quotaRecords(day) {
    const { startMs, endMs } = dayBounds(day);
    const records = [];
    let excluded = 0;
    for (const row of quotaStatement.iterate(startMs, endMs)) {
      const limitId = boundedToken(row.limit_id);
      const slot = boundedToken(row.slot);
      const usedPercent = Number(row.used_percent);
      const windowDurationMinutes = Number(row.duration_mins);
      const resetsAtMs = Number(row.resets_at_ms);
      const observationId = limitId !== null && slot !== null
        ? `q:${row.observed_at_ms}:${limitId}:${slot}`
        : "";
      // The contract carries only complete observations: a reading without a
      // percentage, window or reset instant cannot satisfy the worker's
      // closed schema and is excluded deterministically rather than invented.
      if (limitId === null || slot === null
          || !OCCURRENCE_ID.test(observationId)
          || !Number.isFinite(usedPercent)
          || usedPercent < 0 || usedPercent > 100
          || !Number.isSafeInteger(windowDurationMinutes)
          || windowDurationMinutes < 1
          || windowDurationMinutes > MAX_WINDOW_DURATION_MINUTES
          || !Number.isSafeInteger(resetsAtMs)) {
        excluded += 1;
        continue;
      }
      records.push({
        schemaVersion: "quota-observation-v1.0",
        observationId,
        observedTime: instant(row.observed_at_ms),
        // A quota reading carries no model, so its provider comes from the
        // reviewed limit-identity registry instead.
        provider: exportLimitProvider(limitId),
        planType: typeof row.plan_type === "string"
          && PLAN_TYPES.has(row.plan_type)
          ? row.plan_type
          : "unknown",
        planVariant: "unknown",
        limitId,
        slot,
        usedPercent,
        windowDurationMinutes,
        resetsAt: instant(resetsAtMs),
      });
    }
    return { records, excluded };
  }

  function sessionRecords(day) {
    const { startMs, endMs } = dayBounds(day);
    const records = [];
    let excluded = 0;
    for (const row of sessionFirsts()) {
      if (row.first_ms < startMs || row.first_ms >= endMs) continue;
      const sessionUuid = sessionUuidFor(row);
      if (sessionUuid === null) {
        excluded += 1;
        continue;
      }
      const toolClassCounts = {};
      let entries = 0;
      let invalid = false;
      if (allToolClassStatement !== null) {
        for (const tool of toolClassBySession().get(sessionKey(row.session_local)) ?? []) {
          const count = Number(tool.count);
          if (typeof tool.tool_class !== "string"
              || !TOOL_CLASS_KEY.test(tool.tool_class)
              || !Number.isSafeInteger(count)
              || count < 0
              || count > MAX_TOOL_CLASS_COUNT) {
            invalid = true;
            break;
          }
          toolClassCounts[tool.tool_class] = count;
          entries += 1;
        }
      }
      // The worker's closed schema requires 1..32 tool-class entries: a
      // session the index holds no counts for has no dimension record yet
      // and simply appears — as a day revision — once counts are ingested.
      if (invalid || entries < 1 || entries > MAX_TOOL_CLASS_ENTRIES) {
        if (invalid) excluded += 1;
        continue;
      }
      const sessionProviders = providerBySession().get(
        sessionKey(row.session_local),
      );
      records.push({
        schemaVersion: "session-dimension-v1.0",
        sessionUuid,
        firstEventTime: instant(row.first_ms),
        provider: sessionProviders?.size === 1
          ? [...sessionProviders][0]
          : "unknown",
        toolClassCounts,
      });
    }
    return { records, excluded };
  }

  return Object.freeze({
    days() {
      return daysStatement.all()
        .map((row) => row.day)
        .filter((day) => isUtcDay(day));
    },

    /**
     * Derive one UTC day: all three streams, ordered, split, digested. The
     * same index slice always produces byte-identical chunks; changing or
     * adding any row in the day changes that day's digests and only that
     * day's.
     */
    deriveDay(day) {
      const usage = usageRecords(day);
      const quota = quotaRecords(day);
      const session = sessionRecords(day);
      const chunks = [
        ...splitIntoChunks("quota", day, quota.records, null, fallbackParserVersion),
        ...splitIntoChunks("session", day, session.records, null, fallbackParserVersion),
        ...splitIntoChunks("usage", day, usage.records, usage.parserVersions, fallbackParserVersion),
      ];
      return Object.freeze({
        day,
        dayDigest: telemetryV1DayDigest(chunks),
        chunks: Object.freeze(chunks),
        excluded: Object.freeze({
          usage: usage.excluded,
          quota: quota.excluded,
          session: session.excluded,
        }),
      });
    },
  });
}

function validConsent(value) {
  return value !== null
    && typeof value === "object"
    && !Array.isArray(value)
    && Object.keys(value).sort().join("\0")
      === "fieldDictionaryVersion\0privacyContractVersion\0telemetrySchemaVersion"
    && value.telemetrySchemaVersion === TELEMETRY_V1_CONTRIBUTION_SCHEMA_VERSION
    && value.fieldDictionaryVersion === TELEMETRY_V1_FIELD_DICTIONARY_VERSION
    && value.privacyContractVersion === TELEMETRY_V1_PRIVACY_CONTRACT_VERSION;
}

/**
 * Build the chunk plaintext the worker decrypts, and fail closed before
 * anything leaves the device: exact keys, worker-mirrored bounds, digest
 * consistency, and the transport canary — raw scope identifiers stay
 * forbidden; `sessionUuid` is the one allowlisted v1.0 addition.
 */
export function buildTelemetryV1ChunkPlaintext({
  chunk,
  revision,
  consent,
} = {}) {
  if (!chunk || typeof chunk !== "object"
      || !Number.isSafeInteger(revision)
      || revision < 1
      || revision > MAX_CHUNK_REVISION
      || !validConsent(consent)) {
    fail("chunk_invalid");
  }
  const match = CHUNK_ID.exec(chunk.chunkId ?? "");
  if (!match
      || match[1] !== chunk.stream
      || match[2] !== chunk.chunkDay
      || Number(match[3]) !== chunk.chunkSeq
      || !isUtcDay(chunk.chunkDay)
      || !DIGEST_HEX.test(chunk.chunkDigest ?? "")
      || !PARSER_VERSION.test(chunk.parserVersion ?? "")
      || !Array.isArray(chunk.records)
      || chunk.records.length < 1
      || chunk.records.length > MAX_TELEMETRY_V1_CHUNK_RECORDS) {
    fail("chunk_invalid");
  }
  const canonicalRecords = telemetryV1CanonicalJson(chunk.records);
  if (Buffer.byteLength(canonicalRecords, "utf8")
        > MAX_TELEMETRY_V1_CHUNK_CANONICAL_BYTES
      || sha256Hex(canonicalRecords) !== chunk.chunkDigest) {
    fail("chunk_invalid");
  }
  for (const record of chunk.records) {
    const observedAt = chunk.stream === "usage"
      ? record?.eventTime
      : chunk.stream === "quota"
        ? record?.observedTime
        : record?.firstEventTime;
    if (typeof observedAt !== "string"
        || observedAt.slice(0, 10) !== chunk.chunkDay) {
      fail("chunk_invalid");
    }
  }
  const plaintext = {
    schemaVersion: TELEMETRY_V1_CONTRIBUTION_SCHEMA_VERSION,
    chunkId: chunk.chunkId,
    chunkRevision: revision,
    chunkDigest: chunk.chunkDigest,
    parserVersion: chunk.parserVersion,
    consent: {
      telemetrySchemaVersion: consent.telemetrySchemaVersion,
      fieldDictionaryVersion: consent.fieldDictionaryVersion,
      privacyContractVersion: consent.privacyContractVersion,
    },
    records: chunk.records,
  };
  const serialized = JSON.stringify(plaintext);
  for (const forbidden of FORBIDDEN_TRANSPORT_KEYS) {
    if (serialized.includes(forbidden)) fail("chunk_invalid");
  }
  return plaintext;
}

function validManifestDay(value) {
  return value !== null
    && typeof value === "object"
    && isUtcDay(value.day)
    && DIGEST_HEX.test(value.dayDigest ?? "")
    && Array.isArray(value.chunks)
    && value.chunks.every((chunk) => (
      chunk !== null
      && typeof chunk === "object"
      && CHUNK_ID.test(chunk.chunkId ?? "")
      && Number.isSafeInteger(chunk.revision)
      && chunk.revision >= 1
      && chunk.revision <= MAX_CHUNK_REVISION
      && DIGEST_HEX.test(chunk.chunkDigest ?? "")
    ));
}

/**
 * Diff the locally derived days against the service's manifest and produce
 * the exact upload set, oldest day first: a chunk the service has never seen
 * uploads at revision 1, a chunk whose content digest changed supersedes at
 * revision + 1, and an identical digest is never re-sent. A server chunk with
 * no local counterpart cannot be superseded from here — the ids are reported,
 * bounded, for the status surface.
 */
export function planTelemetryV1Upload({ localDays, manifestDays = [] } = {}) {
  if (!Array.isArray(localDays) || !Array.isArray(manifestDays)) {
    fail("plan_invalid");
  }
  const manifestByDay = new Map();
  for (const day of manifestDays) {
    if (!validManifestDay(day) || manifestByDay.has(day.day)) {
      fail("plan_invalid");
    }
    manifestByDay.set(day.day, day);
  }
  const uploads = [];
  const orphanChunkIds = [];
  let skippedChunks = 0;
  const orderedLocalDays = [...localDays].sort((left, right) => (
    left.day < right.day ? -1 : left.day > right.day ? 1 : 0
  ));
  const localDaySet = new Set();
  for (const localDay of orderedLocalDays) {
    if (!isUtcDay(localDay?.day)
        || !DIGEST_HEX.test(localDay?.dayDigest ?? "")
        || !Array.isArray(localDay?.chunks)
        || localDaySet.has(localDay.day)) {
      fail("plan_invalid");
    }
    localDaySet.add(localDay.day);
    const manifestDay = manifestByDay.get(localDay.day);
    if (manifestDay !== undefined
        && manifestDay.dayDigest === localDay.dayDigest) {
      skippedChunks += localDay.chunks.length;
      continue;
    }
    const manifestChunks = new Map(
      (manifestDay?.chunks ?? []).map((chunk) => [chunk.chunkId, chunk]),
    );
    const localChunkIds = new Set();
    for (const chunk of localDay.chunks) {
      localChunkIds.add(chunk.chunkId);
      const existing = manifestChunks.get(chunk.chunkId);
      if (existing === undefined) {
        uploads.push(Object.freeze({
          day: localDay.day,
          chunkId: chunk.chunkId,
          stream: chunk.stream,
          chunkSeq: chunk.chunkSeq,
          chunkDigest: chunk.chunkDigest,
          revision: 1,
        }));
      } else if (existing.chunkDigest === chunk.chunkDigest) {
        skippedChunks += 1;
      } else {
        uploads.push(Object.freeze({
          day: localDay.day,
          chunkId: chunk.chunkId,
          stream: chunk.stream,
          chunkSeq: chunk.chunkSeq,
          chunkDigest: chunk.chunkDigest,
          revision: existing.revision + 1,
        }));
      }
    }
    for (const chunkId of manifestChunks.keys()) {
      if (!localChunkIds.has(chunkId)
          && orphanChunkIds.length < MAX_ORPHAN_CHUNK_IDS) {
        orphanChunkIds.push(chunkId);
      }
    }
  }
  return Object.freeze({
    uploads: Object.freeze(uploads),
    skippedChunks,
    orphanChunkIds: Object.freeze(orphanChunkIds),
  });
}

/**
 * The consent record the approve-once flow persists and every chunk carries.
 */
export function telemetryV1RequiredConsent() {
  return Object.freeze({
    telemetrySchemaVersion: TELEMETRY_V1_CONTRIBUTION_SCHEMA_VERSION,
    fieldDictionaryVersion: TELEMETRY_V1_FIELD_DICTIONARY_VERSION,
    privacyContractVersion: TELEMETRY_V1_PRIVACY_CONTRACT_VERSION,
  });
}
