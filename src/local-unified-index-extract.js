import {
  canonicalRateLimitSnapshot,
  codexSessionMetaIdentity,
  codexTierObservation,
  cumulativeSnapshotKey,
  extractToolObservations,
} from "./providers/codex/logs.js";
import { forEachRolloutLine, ROLLOUT_LINE_BYTES } from "./rollout-line-reader.js";

// Projection from one Codex rollout file to typed usage facts.
//
// Codex #41912 also persists top-level token_usage_record and compaction
// checkpoint copies. They overlap the still-emitted legacy token_count stream
// and are intentionally not additional accounting sources. Authored
// configuration_update controls are likewise not backend application receipts;
// reasoningEffort remains the recorded turn/request setting, not inferred
// effective effort. See docs/reference/unified-index-schema.md.
//
// This module is pure: no SQLite, no filesystem writes, no identity. That is
// what lets the identical code run in-process and inside a worker thread. Its
// one owner-area import is the reviewed `cumulativeSnapshotKey`, measured at
// 5.1 ms to load per thread.
//
// The accounting records are `turn_context`, `token_count` and
// `thread_settings_applied`; typed `response_item` tool descriptors are also
// classified through the reviewed privacy-safe normalizer. A fourth boundary,
// top-level `compacted`, is recognised from its bounded header without ever
// parsing its payload. No prompt, reply, reasoning, tool name, tool input or
// file content is retained — the normalizer returns only fixed classes. The
// fields taken from accounting records are enumerated by hand below rather
// than copied wholesale, so a new content-bearing field appearing upstream
// cannot leak in by default. Note in particular that `turn_context` carries `cwd`,
// `workspace_roots` and a
// `collaboration_mode.settings.developer_instructions` block: all three are
// content or filesystem paths, and none is used by accounting extraction.
// The separate optional metadata-only traversal below reads only bounded cwd
// for the owner-approved transient local Projects & threads view.

const COMPACTION_TIMESTAMP_PREFIX = Buffer.from('{"timestamp":"');
const COMPACTION_TYPE_SUFFIX = Buffer.from(',"type":"compacted"');
const COMPACTION_TYPE_PREFIX = Buffer.from('{"type":"compacted","timestamp":"');
const COMPACTION_ORDINAL_PREFIX = Buffer.from(',"ordinal":');

// A compacted record can contain an enormous replacement_history payload. Its
// top-level header is bounded and arrives first. Codex's current serializer
// emits timestamp, optional ordinal, then type; older producers may emit
// the two top-level scalars in the opposite order:
//
//   {"timestamp":"...","type":"compacted","payload":...}
//   {"timestamp":"...","ordinal":123,"type":"compacted","payload":...}
//   {"type":"compacted","timestamp":"...","payload":...}
//
// Match only those exact byte headers and decode only the timestamp
// scalar. Unknown fields, whitespace variants and any marker appearing after
// payload fail closed. This is
// deliberately not JSON.parse, and it never converts even the bounded start
// of `payload` to text. A nested `"type":"compacted"` inside content cannot
// match because the byte comparison starts at offset zero.
export function parseCompactionPrefix(line) {
  if (!Buffer.isBuffer(line)) return null;
  let timestampStart;
  let timestampFirst = false;
  if (line.length >= COMPACTION_TIMESTAMP_PREFIX.length
      && line.subarray(0, COMPACTION_TIMESTAMP_PREFIX.length)
        .equals(COMPACTION_TIMESTAMP_PREFIX)) {
    timestampStart = COMPACTION_TIMESTAMP_PREFIX.length;
    timestampFirst = true;
  } else if (line.length >= COMPACTION_TYPE_PREFIX.length
      && line.subarray(0, COMPACTION_TYPE_PREFIX.length)
        .equals(COMPACTION_TYPE_PREFIX)) {
    timestampStart = COMPACTION_TYPE_PREFIX.length;
  } else {
    return null;
  }
  const timestampEnd = line.indexOf(0x22, timestampStart);
  if (timestampEnd < timestampStart
      || timestampEnd - timestampStart > 64) return null;
  if (timestampFirst) {
    let typeStart = timestampEnd + 1;
    if (line.subarray(typeStart, typeStart + COMPACTION_ORDINAL_PREFIX.length)
      .equals(COMPACTION_ORDINAL_PREFIX)) {
      const ordinalStart = typeStart + COMPACTION_ORDINAL_PREFIX.length;
      let ordinalEnd = ordinalStart;
      while (ordinalEnd < line.length && ordinalEnd - ordinalStart < 20
          && line[ordinalEnd] >= 0x30 && line[ordinalEnd] <= 0x39) ordinalEnd += 1;
      const digits = ordinalEnd - ordinalStart;
      // Validate the bounded unsigned integer without reading payload or
      // rounding a possible u64 ordinal through a JavaScript number.
      if (digits === 0 || line[ordinalEnd] !== 0x2c
          || (digits > 1 && line[ordinalStart] === 0x30)
          || (digits === 20 && line.toString("ascii", ordinalStart, ordinalEnd)
            > "18446744073709551615")) return null;
      typeStart = ordinalEnd;
    }
    const typeEnd = typeStart + COMPACTION_TYPE_SUFFIX.length;
    if (line.length <= typeEnd
        || !line.subarray(typeStart, typeEnd).equals(COMPACTION_TYPE_SUFFIX)
        || (line[typeEnd] !== 0x2c && line[typeEnd] !== 0x7d)) return null;
  } else {
    const headerEnd = timestampEnd + 1;
    if (line.length <= headerEnd
        || (line[headerEnd] !== 0x2c && line[headerEnd] !== 0x7d)) return null;
  }
  const observedAtMs = Date.parse(
    line.toString("ascii", timestampStart, timestampEnd),
  );
  return Number.isFinite(observedAtMs) ? { observedAtMs } : null;
}

const REASONING_EFFORT_VALUES = new Set([
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
  "ultra",
  "persistent",
]);

function observedCodexEffort(model, effort) {
  return effort === "persistent" && model?.toLowerCase() !== "gpt-6.3-astra"
    ? null : effort;
}

const TOKEN_KEYS = [
  "input_tokens",
  "cached_input_tokens",
  "cache_write_input_tokens",
  "output_tokens",
  "reasoning_output_tokens",
  "total_tokens",
];

// Classify only the outer discriminator and event_msg's immediate payload
// discriminator. Never search nested content for accounting marker strings.
// Complete bounded records use their parsed shape, including fields after
// content and JSON duplicate-member semantics. Oversized/malformed records
// use a prefix reader that accepts scalar header fields in either order, stops
// at content containers, and spends at most 4 KiB on headers. An incomplete
// unknown header cannot establish that accounting is absent and is quarantined.
const RECORD_HEADER_BYTES = 4 * 1024;
const ACCOUNTING_KINDS = new Set([
  "session_meta", "turn_context", "token_count", "thread_settings_applied",
]);
const IGNORED_RECORD_KINDS = new Set([
  "compacted", "token_usage_record", "configuration_update", "item_completed",
]);

function classifiedRecordKind(type, eventType = null) {
  if (type === "event_msg") {
    if (eventType === null) return null;
    return eventType === "token_count" || eventType === "thread_settings_applied"
      ? eventType : "other";
  }
  if (type === "session_meta" || type === "turn_context" || type === "response_item") {
    return type;
  }
  return IGNORED_RECORD_KINDS.has(type) ? "other" : null;
}

function recordPrefixKind(line) {
  const limit = Math.min(line.length, RECORD_HEADER_BYTES);
  let at = 0;
  function whitespace() {
    while (at < limit && (line[at] === 0x20 || line[at] === 0x09
      || line[at] === 0x0d || line[at] === 0x0a)) at += 1;
  }
  function string(decode) {
    if (line[at] !== 0x22) return null;
    const start = at++;
    while (at < limit) {
      const byte = line[at++];
      if (byte < 0x20) return null;
      if (byte === 0x5c) { at += 1; continue; }
      if (byte !== 0x22) continue;
      if (!decode) return true;
      if (at - start > 128) return null;
      try { return JSON.parse(line.toString("utf8", start, at)); }
      catch { return null; }
    }
    return null;
  }
  function objectType(eventPayload = false) {
    whitespace();
    if (line[at++] !== 0x7b) return null;
    let type = null;
    for (;;) {
      whitespace();
      if (line[at] === 0x7d) return eventPayload ? type : classifiedRecordKind(type);
      const key = string(true);
      if (key === null) return null;
      whitespace();
      if (line[at++] !== 0x3a) return null;
      whitespace();
      if (key === "type") {
        // Duplicate discriminators in a header cannot establish an identity.
        if (type !== null) return null;
        type = string(true);
        if (type === null) return null;
      } else if (!eventPayload && key === "payload") {
        if (type === "event_msg") return classifiedRecordKind(type, objectType(true));
        return classifiedRecordKind(type);
      } else if (line[at] === 0x7b || line[at] === 0x5b) {
        // A container is content, not another place to seek a discriminator.
        return eventPayload ? type : classifiedRecordKind(type);
      } else if (eventPayload && type !== null) {
        // The immediate payload discriminator precedes its content. Do not
        // decode an item_completed output or scan it for nested type fields.
        return type;
      } else if (line[at] === 0x22) {
        if (string(false) === null) return null;
      } else {
        const start = at;
        while (at < limit && line[at] !== 0x2c && line[at] !== 0x7d) at += 1;
        if (at === limit || at - start > 32) return null;
        const scalar = line.toString("ascii", start, at).trim();
        if (!/^(?:null|true|false|-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?)$/u.test(scalar)) return null;
      }
      whitespace();
      if (line[at] === 0x7d) return eventPayload ? type : classifiedRecordKind(type);
      if (line[at++] !== 0x2c) return null;
    }
  }
  return objectType();
}

export function rolloutContentQuarantineReason(outcome) {
  if (outcome?.read?.partialDeferred === true) {
    return "codex_rollout_tail_incomplete";
  }
  if (Number(outcome?.diagnostics?.malformedAccountingRecords ?? 0) > 0
      || Number(outcome?.diagnostics?.malformedUsageRecords ?? 0) > 0) {
    return "codex_rollout_content_invalid";
  }
  // A malformed provider quota window is bounded to that one observation.
  // The extractor already omits the invalid window and records its diagnostic;
  // quarantining the source here would also discard unrelated measured usage
  // and tool facts from the same otherwise-valid rollout.
  if (Number(outcome?.diagnostics?.sourceStartedAtOffset ?? -1) === 0
      && Number(outcome?.diagnostics?.sessionMetaRecords ?? 0) < 1) {
    return "codex_rollout_content_invalid";
  }
  return null;
}

function normalizeUsage(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const normalized = {};
  for (const key of TOKEN_KEYS) {
    const quantity = value[key];
    // Nullable counters preserve provider missingness through worker messages,
    // SQLite and incremental cursor seeds. Missing is not an observed zero.
    if (quantity === undefined || quantity === null) {
      normalized[key] = null;
      continue;
    }
    if (!Number.isSafeInteger(quantity) || quantity < 0) return null;
    normalized[key] = quantity;
  }
  return normalized;
}

function lineageUsage(value) {
  if (value === null) return null;
  // This is only the pre-existing replay identity representation, never usage
  // evidence. Retain the provider scanner/v11 snapshot-key contract so a new
  // child still matches snapshots of a parent whose source has rotated away.
  if (TOKEN_KEYS.every((key) => value[key] !== null)) return value;
  return Object.fromEntries(TOKEN_KEYS.map((key) => [key, value[key] ?? 0]));
}

function subtract(current, previous) {
  const result = {};
  for (const key of TOKEN_KEYS) {
    result[key] = current[key] === null
      || (previous !== null && previous !== undefined && previous[key] == null)
      ? null
      : Math.max(0, current[key] - (previous?.[key] ?? 0));
  }
  return result;
}

// Tolerance when deciding that a cumulative delta "materially exceeds" the
// co-reported per-turn `last_token_usage`. Counters are exact integers written
// by one process, so this absorbs only rounding/reporting noise — it is not a
// plausibility band. Mirrors the reviewed provider parser exactly
// (src/providers/codex/log-parser.js); keep the two identical. The defect the
// pair guards against was measured on the live corpus: two cumulative streams
// interleaving line-by-line within one rollout (~5.5236B vs ~5.5224B, both
// climbing) plus mid-file counter resets, which the old delta derivation
// charged as ~378 phantom events totaling 13.02B tokens in one session while
// `last_token_usage` stayed honest throughout.
const CUMULATIVE_DELTA_VS_LAST_TOLERANCE_TOKENS = 16;

function sameUsage(left, right) {
  // A missing cumulative component cannot contradict an explicit per-response
  // component. Prefer the latter when the observed delta agrees everywhere
  // it has evidence, including the total used to enter this branch.
  return TOKEN_KEYS.every((key) => right[key] === null || left[key] === right[key]);
}

// Mirrors the reviewed provider normalization and component availability,
// projecting unavailable components directly as null instead of a separate
// presence object. `cumulativeSnapshotKey`
// above is imported rather than restated for the opposite reason: it defines
// the fork-replay boundary, and a boundary that drifts from the reviewed
// definition would silently change what counts as spend.
export function canonicalComponents(raw) {
  const has = (key) => Number.isSafeInteger(raw[key]) && raw[key] >= 0;
  const inputKnown = has("input_tokens") && has("cached_input_tokens");
  const allInputKnown = inputKnown && has("cache_write_input_tokens");
  const inputConsistent = (raw.cached_input_tokens ?? 0)
    + (raw.cache_write_input_tokens ?? 0) <= (raw.input_tokens ?? 0);
  const outputKnown = has("output_tokens") && has("reasoning_output_tokens")
    && raw.reasoning_output_tokens <= raw.output_tokens;
  return {
    inputUncachedTokens: allInputKnown && inputConsistent
      ? raw.input_tokens - raw.cached_input_tokens - raw.cache_write_input_tokens
      : null,
    inputCacheReadTokens: inputKnown && inputConsistent ? raw.cached_input_tokens : null,
    inputCacheWriteTokens: allInputKnown && inputConsistent ? raw.cache_write_input_tokens : null,
    outputTextTokens: outputKnown ? raw.output_tokens - raw.reasoning_output_tokens : null,
    outputReasoningTokens: outputKnown ? raw.reasoning_output_tokens : null,
  };
}

// Preserve the exact totals from the selected usage sample. Known components
// can disprove a total even when other components are unavailable; missing
// components cannot be reconstructed from the total. These fields are separate
// from the additive component vector used by replay and cache calculations.
function canonicalUsageTotals(raw) {
  const known = (key) => Number.isSafeInteger(raw?.[key]) && raw[key] >= 0;
  const input = known("input_tokens")
    && (raw.cached_input_tokens ?? 0) + (raw.cache_write_input_tokens ?? 0)
      <= raw.input_tokens;
  const output = known("output_tokens")
    && (raw.reasoning_output_tokens ?? 0) <= raw.output_tokens;
  return {
    totalInputContextTokens: input ? raw.input_tokens : null,
    outputCombinedTokens: output ? raw.output_tokens : null,
  };
}

function safeClassification(value) {
  return typeof value === "string" && /^[a-zA-Z0-9._:-]{1,64}$/u.test(value)
    ? value
    : null;
}

function quotaSnapshot(rateLimits, observedAtMs) {
  const snapshot = canonicalRateLimitSnapshot(rateLimits);
  if (snapshot === null) return null;
  return {
    windows: snapshot.windows.map((window) => ({
      observedAtMs,
      limitId: window.limitId,
      slot: window.slot,
      planType: window.planType,
      usedPercent: window.usedPercent,
      resetsAtMs: window.resetsAt * 1_000,
      durationMins: window.windowDurationMins,
    })),
  };
}

// A truncated prefix cannot be handed to JSON.parse. Rather than dropping the
// record, pull the handful of scalar metadata fields that are still visible in
// the prefix. The extraction is marker-driven and value-shape-bounded: it only
// ever returns a number or a short identifier-shaped string, so it cannot
// return free text even if a content field happens to bear a matching name.
const SALVAGE_NUMBER = /^\s*(-?\d{1,15})/u;
const SALVAGE_TOKEN = /^\s*"([A-Za-z0-9._:-]{1,64})"/u;

function salvageScalar(text, key, shape) {
  const marker = `"${key}":`;
  const at = text.indexOf(marker);
  if (at < 0) return null;
  const match = shape.exec(text.slice(at + marker.length, at + marker.length + 80));
  if (match === null) return null;
  return shape === SALVAGE_NUMBER ? Number(match[1]) : match[1];
}

/**
 * Salvage a `token_count` record whose tail was truncated by the bounded-line
 * cap. The six cumulative counters sit together near the front of the payload,
 * so a record cut short by an oversized `rate_limits` blob still yields exact
 * accounting.
 *
 * All six must be present. A partial counter set would silently corrupt the
 * running cumulative baseline for every later event in the file, and a wrong
 * number is worse than a missing one — so an incomplete salvage returns null
 * and is counted rather than guessed at.
 */
export function salvagePartialTokenCount(text) {
  const usage = {};
  for (const key of TOKEN_KEYS) {
    const value = salvageScalar(text, key, SALVAGE_NUMBER);
    if (value === null || value < 0) return null;
    usage[key] = value;
  }
  return usage;
}

/**
 * True only for a tier state that this file itself declared (or that its own
 * resume cursor carried, which is the same declaration seen earlier). An
 * inherited seed is provenance-distinct: it must never be persisted into the
 * cursor's carry as if it were an own observation — the next pass re-derives
 * it only from the exact physical history base for a paginated source or the
 * ancestor chain for a legacy inline source, so the `lineage_inherited` label
 * survives a resume rather than being laundered into
 * `rollout_thread_settings`.
 */
export function ownObservedTier(tierState) {
  return tierState !== null
    && tierState !== undefined
    && tierState.inherited !== true
    ? tierState
    : null;
}

/**
 * Shape an ancestor's final tier state as a fork child's seed. The child's
 * turns carry it with `lineage_inherited` provenance; the ancestor's own
 * `inherited` flag (it may itself have seeded from further up) is irrelevant —
 * from the child's perspective the value always arrives through lineage.
 */
export function inheritedTierSeed(finalTier) {
  if (finalTier === null || finalTier === undefined) return null;
  return {
    providerTierRaw: finalTier.providerTierRaw ?? null,
    observedAtMs: finalTier.observedAtMs,
    inherited: true,
  };
}

/**
 * Scan one rollout file and emit typed usage facts in file order.
 *
 * `seedModel` / `seedEffort` carry the lineage parent's last observed values
 * into a forked child. This is the fix for the measured data gap: Codex writes
 * the parent thread's replayed history into the child rollout *before* the
 * child's first `turn_context`, so a strictly forward carry within one file
 * leaves every replayed `token_count` with no model at all. Measured on the
 * live corpus, that is exactly the population that came out as
 * `model: "unknown"` — 309,946 records, every one of them
 * `lineageDisposition: "forked"` — while `token_count` itself never carries a
 * model of its own (0 of 26,884 sampled records had `payload.model` or
 * `payload.info.model`).
 *
 * `seedTier` carries tier state the same way, with provenance: a resume passes
 * the cursor's own-file carry (still `rollout_thread_settings`), while a fork
 * child passes its ancestor lineage's last observed tier marked
 * `inherited: true` (surfaced as `lineage_inherited`). Inheritance flows ONLY
 * along a session's own resume segments and its fork/parent ancestor chain —
 * never across concurrent unrelated threads, whose per-thread `service_tier`
 * a global carry would mislabel. No reachable declaration leaves the seed
 * null and the turns unobserved.
 */
export async function extractRolloutUsage(path, {
  size,
  startOffset = 0,
  isFork = false,
  inheritedSnapshots = null,
  collectSnapshots = null,
  seedModel = null,
  seedEffort = null,
  seedTier = null,
  seedTotals = null,
  seedCompactionPending = null,
  seedTurnContextPending = false,
  // Cursor resume: whether an earlier scan of THIS file already saw one of
  // its own `turn_context` records. The fork boundary's rule 2 depends on it,
  // so a mid-file resume must carry it rather than re-deriving it wrongly as
  // false.
  seedTurnContextSeen = false,
  maximumLineBytes = ROLLOUT_LINE_BYTES,
  highWaterMark = 1024 * 1024,
  signal = null,
  onEvent,
  parentModelAt = null,
  onBoundary = null,
  onTool = null,
} = {}) {
  if (typeof onEvent !== "function") {
    throw new TypeError("onEvent must be a function");
  }
  if (onBoundary !== null && typeof onBoundary !== "function") {
    throw new TypeError("onBoundary must be a function or null");
  }
  if (onTool !== null && typeof onTool !== "function") {
    throw new TypeError("onTool must be a function or null");
  }
  if (parentModelAt !== null && typeof parentModelAt !== "function") {
    throw new TypeError("parentModelAt must be a function or null");
  }
  let currentModel = seedModel;
  let currentEffort = seedEffort;
  let settingsEffort = null;
  // Strictly this file's own `turn_context`, never the inherited seed. A fork
  // has not reached its own first turn until it writes one. A cursor resume
  // seeds it from the earlier scan of the same file.
  let turnContextSeenHere = seedTurnContextSeen === true;
  let tierState = seedTier;
  let previousTotals = seedTotals;
  let compactionPending = seedCompactionPending !== null
      && Number.isSafeInteger(seedCompactionPending.observedAtMs)
      && Number.isSafeInteger(seedCompactionPending.sourceOffset)
    ? {
      observedAtMs: seedCompactionPending.observedAtMs,
      sourceOffset: seedCompactionPending.sourceOffset,
    }
    : null;
  let turnContextPending = seedTurnContextPending === true;
  // Set when the cumulative baseline was re-anchored on a counter regression.
  // Until the next positive swing is derived, the delta from the new anchor
  // may span two interleaved streams, so that swing charges only its own
  // per-turn value when one is present. Transient within one scan: a cursor
  // resume that split exactly at a regression falls back to rule 1 (material
  // excess over `last`), which covers every measured gap.
  let reAnchored = false;

  // Every movement of the cumulative baseline goes through here, including
  // the fork-replay skip paths, so a regression under a replayed prefix still
  // counts as stream-switch evidence.
  function rebaseTotals(total) {
    if (previousTotals !== null
        && total.total_tokens < previousTotals.total_tokens) {
      reAnchored = true;
    }
    previousTotals = total;
  }

  function positiveInput(usage) {
    return usage !== null && usage !== undefined && usage.input_tokens > 0;
  }

  // Emit the usage row first, then its exact boundary relation. The host can
  // therefore insert a foreign-keyed relation without buffering arbitrary
  // rows. Output-only and quota-only records leave the marker pending: the
  // continuity lens compares positive-input requests, so only the next one is
  // a meaningful boundary.
  function emitUsage(event, rawUsage) {
    // Product-approved assumption: historical Codex counters can omit cache
    // writes. Apply it only after choosing the charged usage, keeping raw
    // cumulative counters unchanged for replay and delta decisions.
    if (rawUsage != null && rawUsage.cache_write_input_tokens == null
        && Number.isSafeInteger(rawUsage.input_tokens) && rawUsage.input_tokens >= 0
        && Number.isSafeInteger(rawUsage.cached_input_tokens) && rawUsage.cached_input_tokens >= 0
        && rawUsage.cached_input_tokens <= rawUsage.input_tokens) {
      event.components = canonicalComponents({ ...rawUsage, cache_write_input_tokens: 0 });
      event.cacheWriteAssumedZero = true;
    }
    Object.assign(event, canonicalUsageTotals(rawUsage));
    if (event.model === null && parentModelAt !== null) {
      event.model = parentModelAt(event.observedAtMs);
      event.modelInherited = event.model !== null;
      // `event.model` stays the reviewed id (the pre-v24 identity); the
      // parent's declared name, already guarded, travels beside it so the row
      // keeps that name under the same rule as a direct declaration.
      if (event.modelInherited) {
        event.inheritedModelToken = parentModelAt.declaredAt?.(event.observedAtMs) ?? null;
      }
    }
    if (event.model === null) diagnostics.modelMissing += 1;
    const finish = () => {
      if ((compactionPending === null && !turnContextPending)
          || !positiveInput(rawUsage)) return;
      const compaction = compactionPending;
      const turnContextBefore = turnContextPending;
      compactionPending = null;
      turnContextPending = false;
      return onBoundary?.({
        compactionBefore: compaction !== null,
        turnContextBefore,
        compactedAtMs: compaction?.observedAtMs ?? null,
        currentObservedAtMs: event.observedAtMs,
        currentSourceOffset: event.sourceOffset,
      });
    };
    const pending = onEvent(event);
    if (pending === null
        || (typeof pending !== "object" && typeof pending !== "function")) {
      return finish();
    }
    return Promise.resolve(pending).then(finish);
  }

  function emitToolObservations(observations, observedAtMs, sourceOffset) {
    let pending = null;
    for (const [toolOrdinal, observation] of observations.entries()) {
      const event = {
        observedAtMs,
        sourceOffset,
        toolOrdinal,
        toolClass: observation.toolClass,
        sourceKind: observation.sourceKind,
      };
      diagnostics.toolEvents += 1;
      const emit = () => onTool?.(event);
      if (pending !== null) {
        pending = pending.then(emit);
        continue;
      }
      const candidate = emit();
      if (candidate !== null
          && (typeof candidate === "object" || typeof candidate === "function")) {
        pending = Promise.resolve(candidate);
      }
    }
    return pending;
  }

  // Forks replay parent records into the child file. If the next positive
  // input is rejected by either fork boundary, pending turn and compaction
  // markers belong to that replay as well and must be consumed without
  // linking them to the child's first genuine request.
  function consumeReplayedBoundary(usage) {
    if ((compactionPending !== null || turnContextPending)
        && positiveInput(usage)) {
      compactionPending = null;
      turnContextPending = false;
    }
  }
  const diagnostics = {
    sourceStartedAtOffset: startOffset,
    sessionMetaRecords: 0,
    unexpectedSessionMetaRecords: 0,
    relevantLines: 0,
    malformedLines: 0,
    malformedTimestamps: 0,
    malformedAccountingRecords: 0,
    malformedUsageRecords: 0,
    malformedRateLimitRecords: 0,
    partialLines: 0,
    salvagedRecords: 0,
    turnContexts: 0,
    tokenCounts: 0,
    forkReplayEventsSkipped: 0,
    unattributedForkReplayEventsSkipped: 0,
    cumulativeCounterRegressions: 0,
    tierEvents: 0,
    compactionEvents: 0,
    modelSeededFromLineage: 0,
    tierSeededFromLineage: 0,
    modelMissing: 0,
    toolRecords: 0,
    toolEvents: 0,
    toolRecordsSkipped: 0,
  };
  if (seedModel !== null) diagnostics.modelSeededFromLineage = 1;
  if (seedTier?.inherited === true) diagnostics.tierSeededFromLineage = 1;

  const read = await forEachRolloutLine(path, {
    start: startOffset,
    end: size,
    maximumLineBytes,
    highWaterMark,
    signal,
    onLine: (line, lineEndOffset, partial) => {
      const compaction = parseCompactionPrefix(line);
      if (compaction !== null) {
        diagnostics.relevantLines += 1;
        if (partial) diagnostics.partialLines += 1;
        diagnostics.compactionEvents += 1;
        compactionPending = {
          observedAtMs: compaction.observedAtMs,
          sourceOffset: lineEndOffset,
        };
        return;
      }
      // Empty JSONL separators do not contain accounting evidence.
      if (line.length === 0) return;
      let kind;
      let record = null;
      let text;
      if (partial) {
        kind = recordPrefixKind(line);
        if (kind === "other") return;
        text = line.toString("utf8");
        diagnostics.relevantLines += 1;
        diagnostics.partialLines += 1;
        if (kind === null || ACCOUNTING_KINDS.has(kind)) {
          diagnostics.malformedAccountingRecords += 1;
        }
      } else {
        text = line.toString("utf8");
        if (text.trim().length === 0) return;
        try {
          record = JSON.parse(text);
        } catch {
          kind = recordPrefixKind(line);
          if (kind === "other") return;
          diagnostics.relevantLines += 1;
          diagnostics.malformedLines += 1;
          if (kind === null || ACCOUNTING_KINDS.has(kind)) {
            diagnostics.malformedAccountingRecords += 1;
          }
          if (kind === "response_item") diagnostics.toolRecordsSkipped += 1;
          return;
        }
        kind = classifiedRecordKind(record?.type, record?.payload?.type ?? null);
        if (kind === null || kind === "other") return;
        diagnostics.relevantLines += 1;
      }
      if (record === null) {
        // Degrade, don't discard.
        const observedAtMs = Date.parse(
          salvageScalar(text, "timestamp", SALVAGE_TOKEN) ?? "",
        );
        if (!Number.isFinite(observedAtMs)) return;
        if (kind === "turn_context") {
          turnContextPending = true;
          const model = salvageScalar(text, "model", SALVAGE_TOKEN);
          if (model !== null) currentModel = model;
          const effort = salvageScalar(text, "effort", SALVAGE_TOKEN);
          if (effort !== null && REASONING_EFFORT_VALUES.has(effort)) {
            currentEffort = effort;
          }
          diagnostics.salvagedRecords += 1;
          return;
        }
        if (kind === "response_item") {
          // A response item that exceeds the bounded line cap cannot be
          // classified without decoding its payload. Withhold it and let the
          // generation attestation mark tool evidence incomplete.
          diagnostics.toolRecordsSkipped += 1;
          return;
        }
        if (kind !== "token_count") return;
        const salvaged = salvagePartialTokenCount(text);
        if (salvaged === null) return;
        diagnostics.salvagedRecords += 1;
        const delta = subtract(salvaged, previousTotals);
        rebaseTotals(salvaged);
        // A degraded record still obeys the fork boundary. Only rule 2 is
        // available here: rule 1 needs the `last_token_usage` half of the
        // snapshot key, which a truncated record may not carry, and guessing
        // at it could let a replayed turn through as new spend.
        if (isFork && !turnContextSeenHere) {
          consumeReplayedBoundary(delta);
          diagnostics.unattributedForkReplayEventsSkipped += 1;
          return;
        }
        if (delta.total_tokens <= 0) return;
        // A truncated record carries no per-turn value, so after a counter
        // regression the best available charge is the delta from the new
        // anchor — which this already is.
        reAnchored = false;
        return emitUsage({
          observedAtMs,
          sourceOffset: lineEndOffset,
          model: currentModel,
          reasoningEffort: observedCodexEffort(currentModel, currentEffort ?? settingsEffort),
          tier: tierState,
          components: canonicalComponents(delta),
          quota: [],
          partial: true,
        }, delta);
      }

      if (record.type === "session_meta") {
        diagnostics.sessionMetaRecords += 1;
        if (codexSessionMetaIdentity(record.payload) === null) {
          diagnostics.unexpectedSessionMetaRecords += 1;
          diagnostics.malformedAccountingRecords += 1;
        }
        return;
      }
      const observedAtMs = typeof record?.timestamp === "string"
        ? Date.parse(record.timestamp)
        : Number.NaN;
      if (!Number.isFinite(observedAtMs)) {
        diagnostics.malformedTimestamps += 1;
        if (record?.type === "turn_context"
            || (record?.type === "event_msg"
              && ["token_count", "thread_settings_applied"]
                .includes(record?.payload?.type))) {
          diagnostics.malformedAccountingRecords += 1;
        }
        return;
      }
      if (record.type === "turn_context") {
        diagnostics.turnContexts += 1;
        turnContextSeenHere = true;
        turnContextPending = true;
        // Enumerated by hand. `cwd`, `workspace_roots`, `turn_id`,
        // `personality` and the collaboration-mode developer instructions in
        // the same payload are never touched.
        // Configuration records are state updates, not presence receipts.
        // An omitted model or effort means that setting did not change; only
        // a value that has never been observed is genuinely missing. Keep the
        // prior state instead of turning a sparse UI update into false unknown
        // coverage (or a false switch when the field reappears later).
        if (typeof record.payload?.model === "string") {
          currentModel = record.payload.model;
        }
        const tierObservation = codexTierObservation(record);
        if (tierObservation?.status === "malformed") {
          diagnostics.malformedAccountingRecords += 1;
          return;
        }
        if (tierObservation?.status === "observed") {
          const priorMs = tierState === null || tierState.inherited === true
            ? Number.NEGATIVE_INFINITY : tierState.observedAtMs;
          if (observedAtMs >= priorMs) tierState = {
            providerTierRaw: tierObservation.rawTier, observedAtMs,
            tierSource: "turn_override",
          };
          diagnostics.tierEvents += 1;
        }
        const effort = record.payload?.effort;
        if (typeof effort === "string" && REASONING_EFFORT_VALUES.has(effort)) {
          currentEffort = effort;
        }
        return;
      }
      if (record.type === "response_item") {
        const observations = extractToolObservations(record.payload);
        if (observations.length === 0) return;
        diagnostics.toolRecords += 1;
        return emitToolObservations(
          observations,
          observedAtMs,
          lineEndOffset,
        );
      }
      if (record.type !== "event_msg") return;
      if (record.payload?.type === "thread_settings_applied") {
        const settings = record.payload?.thread_settings;
        if (!settings || typeof settings !== "object" || Array.isArray(settings)) {
          diagnostics.malformedAccountingRecords += 1;
          return;
        }
        // An explicit UI selection supersedes the inherited default. A later
        // turn_context remains authoritative for its own turn.
        if (typeof settings.model === "string") currentModel = settings.model;
        if (Object.hasOwn(settings, "service_tier")) {
          const raw = settings.service_tier;
          if (raw !== null && typeof raw !== "string") {
            diagnostics.malformedAccountingRecords += 1;
            return;
          }
          diagnostics.tierEvents += 1;
          // An own-file declaration always supersedes an inherited seed — the
          // ancestor's declaration is upstream of everything in this file, so
          // its timestamp must not outvote a genuine local observation. Among
          // own declarations the latest-at-or-before rule stands.
          const priorMs = tierState === null || tierState.inherited === true
            ? Number.NEGATIVE_INFINITY
            : tierState.observedAtMs;
          if (observedAtMs >= priorMs) {
            tierState = {
              providerTierRaw: safeClassification(raw),
              observedAtMs,
              tierSource: "rollout_thread_settings",
            };
          }
        }
        // A thread setting is only a fallback. `turn_context.effort` is what
        // actually applied to the turn, and the two genuinely disagree in real
        // logs — a thread settled on `xhigh` while the turn ran at `high`.
        const effort = settings.reasoning_effort;
        if (typeof effort === "string" && REASONING_EFFORT_VALUES.has(effort)) {
          settingsEffort = effort;
        }
        return;
      }
      if (record.payload?.type !== "token_count") return;
      diagnostics.tokenCounts += 1;
      const info = record.payload?.info;
      const total = normalizeUsage(info?.total_token_usage);
      const last = normalizeUsage(info?.last_token_usage);
      const malformedInfo = info !== null && info !== undefined
        && (typeof info !== "object" || Array.isArray(info));
      if (malformedInfo
          || (info?.total_token_usage !== null
            && info?.total_token_usage !== undefined && total === null)
          || (info?.last_token_usage !== null
            && info?.last_token_usage !== undefined && last === null)) {
        diagnostics.malformedUsageRecords += 1;
      }

      // Fork-replay suppression.
      //
      // Codex writes the parent thread's history into a forked child before
      // the child's own first turn. Those turns were spent by the parent and
      // were already charged against the allowance there; replaying them into
      // the child is not new spend. Only turns at or after the fork point are.
      //
      // The boundary is the reviewed one used by the analysis index, not an
      // approximation of it, and the two rules are applied in its order:
      //
      //   1. the event's cumulative snapshot is already known from an
      //      ancestor, so it is literally the parent's turn replayed; then
      //   2. this file has not yet written a `turn_context` of its own, so the
      //      fork point has not been reached — which catches replayed turns
      //      whose ancestor rollout has since rotated away and can no longer
      //      vouch for them.
      //
      // A skipped row still rebases the cumulative baseline. Without that, the
      // first genuine post-fork turn would be charged the entire inherited
      // total as if it were one enormous turn.
      const snapshotKey = cumulativeSnapshotKey(lineageUsage(total), lineageUsage(last));
      if (isFork && snapshotKey !== null && inheritedSnapshots?.has(snapshotKey)) {
        consumeReplayedBoundary(last ?? total);
        if (total) rebaseTotals(total);
        diagnostics.forkReplayEventsSkipped += 1;
        return;
      }
      // Ordering matters and mirrors the reviewed implementation: a row
      // suppressed by rule 1 is not offered to descendants, a row suppressed
      // by rule 2 is.
      if (snapshotKey !== null) {
        collectSnapshots?.add(snapshotKey, lineEndOffset);
      }
      if (isFork && !turnContextSeenHere) {
        consumeReplayedBoundary(last ?? total);
        if (total) rebaseTotals(total);
        diagnostics.unattributedForkReplayEventsSkipped += 1;
        return;
      }

      let usage = null;
      if (total) {
        const first = previousTotals === null;
        const regressed = !first
          && total.total_tokens < previousTotals.total_tokens;
        const delta = subtract(total, previousTotals);
        const chargePerTurnOnly = reAnchored;
        previousTotals = total;
        if (regressed) {
          // A cumulative counter never legitimately goes down: this is a
          // stream switch or a mid-file reset. Re-anchor without charging any
          // swing. The row itself is still a real turn when it co-reports a
          // per-turn value — measured on the live corpus, every regressed
          // row's total equals its own stream's prior total plus its own
          // `last_token_usage` — so that per-turn value, and only it, is
          // charged.
          reAnchored = true;
          diagnostics.cumulativeCounterRegressions += 1;
          if (last && last.total_tokens > 0) usage = last;
        } else if (first) {
          usage = last;
        } else if (delta.total_tokens > 0) {
          if (last && (sameUsage(last, delta)
              || chargePerTurnOnly
              || delta.total_tokens
                > last.total_tokens + CUMULATIVE_DELTA_VS_LAST_TOLERANCE_TOKENS)) {
            // Either the per-turn value confirms the delta, or the delta
            // materially exceeds it (an inter-stream gap, not spend), or the
            // baseline was just re-anchored after a regression. In every
            // case the honest charge is the per-turn value.
            usage = last;
          } else {
            usage = delta;
          }
          reAnchored = false;
        }
      } else {
        usage = last;
      }
      const normalizedQuota = quotaSnapshot(record.payload?.rate_limits, observedAtMs);
      const quota = normalizedQuota?.windows ?? [];
      if (record.payload?.rate_limits !== null
          && record.payload?.rate_limits !== undefined
          && normalizedQuota === null) {
        diagnostics.malformedRateLimitRecords += 1;
      }
      if ((!usage || !(usage.input_tokens > 0 || usage.output_tokens > 0))
          && quota.length === 0) return;
      return emitUsage({
        observedAtMs,
        sourceOffset: lineEndOffset,
        model: currentModel,
        reasoningEffort: observedCodexEffort(currentModel, currentEffort ?? settingsEffort),
        // The at-or-before gate applies to own-file declarations. An
        // inherited seed is by construction upstream of every turn in this
        // file (lineage order, not wall-clock order), so it applies from the
        // first event regardless of the ancestor clock's skew.
        tier: tierState !== null
          && (tierState.inherited === true
            || tierState.observedAtMs <= observedAtMs)
          ? tierState
          : null,
        components: usage ? canonicalComponents(usage) : null,
        quota,
        partial: false,
      }, usage);
    },
  });

  return {
    diagnostics,
    read,
    finalModel: currentModel,
    finalEffort: observedCodexEffort(currentModel, currentEffort),
    finalTier: tierState,
    finalTotals: previousTotals,
    finalCompactionPending: compactionPending,
    finalTurnContextPending: turnContextPending,
    finalTurnContextSeen: turnContextSeenHere,
  };
}

/**
 * Resolve logical-parent authority independently of physical scan order.
 * Every physical source remains accounting evidence, but only the explicit
 * selected head supplies descendants. Old noncanonical single-source inputs
 * have no immutable rollout id or head receipt and remain unambiguous; a
 * canonical retired source or an unresolved multi-source thread never wins
 * merely because it happened to be visited last.
 */
export function resolveLogicalRolloutHeads(members) {
  const bySessionId = new Map();
  for (const info of members) {
    const sessionId = info.lineage?.sessionId;
    if (!sessionId) continue;
    const generations = bySessionId.get(sessionId) ?? [];
    generations.push(info);
    bySessionId.set(sessionId, generations);
  }
  const heads = new Map();
  for (const [sessionId, generations] of bySessionId) {
    const selected = generations.filter((generation) => generation.resolvedHead === true);
    if (selected.length === 1) heads.set(sessionId, selected[0]);
    else if (selected.length === 0 && generations.length === 1
        && generations[0].rolloutId == null) heads.set(sessionId, generations[0]);
  }
  return heads;
}

/**
 * A tracker for the fork-replay boundary over one lineage component.
 *
 * These in-memory sets exist for the length of a component and are dropped
 * when it ends — sufficient on their own strictly for a one-pass rebuild, as
 * originally recorded. Since 2026-08-07 the index also updates incrementally,
 * which is exactly the moment that in-memory-only design stops being valid:
 * an ancestor's set must outlive the pass that built it so a later-ingested
 * fork can still recognise replayed turns. The build and ingest paths
 * therefore persist the selected physical-history snapshot set into the
 * `lineage_snapshot` table (as salted digests), and the incremental path
 * consults that table for ancestors it is not currently scanning. Paginated
 * generations replace the set with the exact history-base prefix before
 * adding their local rows, so a reverted suffix cannot suppress later work.
 * The in-memory sets remain the hot path within a single pass.
 *
 * Only a source that some later source names as an ancestor gets a set at all,
 * so a corpus of unforked sessions allocates nothing.
 */
export function createLineageSnapshots(members) {
  const referenced = new Set();
  for (const info of members) {
    const parentId = info.lineage?.parentId;
    if (parentId) referenced.add(parentId);
  }
  const logicalHeads = resolveLogicalRolloutHeads(members);
  const sets = new Map();

  function suppliesResolvedHistory(info) {
    const sessionId = info.lineage?.sessionId;
    if (!sessionId) return false;
    return logicalHeads.get(sessionId) === info;
  }

  return {
    /**
     * The selected physical head's set, or null when this generation cannot
     * supply logical descendants. Unselected generations remain accounting
     * evidence but must never influence replay suppression.
     */
    collectorFor(info) {
      const sessionId = info.lineage?.sessionId;
      if (!sessionId || !referenced.has(sessionId)
          || !suppliesResolvedHistory(info)) return null;
      const set = sets.get(sessionId) ?? new Set();
      sets.set(sessionId, set);
      return set;
    },
    replaceFor(info, values) {
      const sessionId = info.lineage?.sessionId;
      if (!sessionId || !referenced.has(sessionId)
          || !suppliesResolvedHistory(info)) return false;
      const set = sets.get(sessionId) ?? new Set();
      set.clear();
      for (const value of values ?? []) set.add(value);
      sets.set(sessionId, set);
      return true;
    },
    /** Ancestor sets nearest first, ending at an exact paginated history. */
    inheritedFor(info) {
      const chain = [];
      const seen = new Set();
      let parentId = info.lineage?.parentId ?? null;
      while (parentId && !seen.has(parentId)) {
        seen.add(parentId);
        const set = sets.get(parentId);
        if (set) chain.push(set);
        const selected = logicalHeads.get(parentId);
        // This set already is the selected physical base-prefix plus own
        // snapshots, or only own snapshots after an independent reset. A
        // logical grandparent beyond it may contain discarded history and
        // must not suppress genuinely new matching counters in a descendant.
        if (selected?.lineage?.historyMode === "paginated") break;
        parentId = selected?.lineage?.parentId ?? null;
      }
      if (chain.length === 0) return null;
      return { has: (key) => chain.some((set) => set.has(key)) };
    },
    release() {
      sets.clear();
    },
    get retainedSets() {
      return sets.size;
    },
    get retainedKeys() {
      let total = 0;
      for (const set of sets.values()) total += set.size;
      return total;
    },
  };
}

/** Metadata-only traversal using the index's bounded line reader. Never derives usage. */
export async function extractRolloutWorkContexts(path, { end, onContext, onQuotaOnly = null, signal = null } = {}) {
  if (typeof onContext !== "function") throw new TypeError("onContext is required");
  let previousReportedTotal = null;
  const completeConsistentTotal = (value) => value !== null
    && TOKEN_KEYS.every((key) => Number.isSafeInteger(value[key]) && value[key] >= 0)
    && value.input_tokens + value.output_tokens === value.total_tokens
    && value.cached_input_tokens + value.cache_write_input_tokens <= value.input_tokens
    && value.reasoning_output_tokens <= value.output_tokens;
  return forEachRolloutLine(path, { end, signal, onLine(line, offset, partial) {
    let kind;
    let record;
    if (partial) {
      kind = recordPrefixKind(line);
      if (kind === "other" || kind === "response_item") return;
      if (kind === "token_count" || kind === null) previousReportedTotal = null;
      if (kind !== "token_count") return onContext({ offset, cwd: null });
      return;
    }
    const text = line.toString("utf8");
    if (text.trim().length === 0) return;
    try { record = JSON.parse(text); } catch {
      kind = recordPrefixKind(line);
      if (kind === "other" || kind === "response_item") return;
      if (kind === "token_count" || kind === null) previousReportedTotal = null;
      if (kind !== "token_count") return onContext({ offset, cwd: null });
      return;
    }
    kind = classifiedRecordKind(record?.type, record?.payload?.type ?? null);
    if (kind === "other" || kind === "response_item" || kind === null) return;
    if (onQuotaOnly && kind === "token_count") {
      // Classify only a verified status update. Ambiguous, malformed or
      // incomplete usage objects remain unknown even when quota is present.
      // This observes record kind; it never calculates or replays token deltas.
      const total = normalizeUsage(record.payload.info?.total_token_usage);
      const unchanged = completeConsistentTotal(total) && completeConsistentTotal(previousReportedTotal)
        && TOKEN_KEYS.every((key) => total[key] === previousReportedTotal[key]);
      if (record.payload.info != null) previousReportedTotal = total;
      const at = Date.parse(record.timestamp);
      if ((record.payload.info == null || unchanged) && Number.isFinite(at)
          && quotaSnapshot(record.payload.rate_limits, at)?.windows.length > 0) {
        return onQuotaOnly({ offset });
      }
    }
    if (!["turn_context", "session_meta", "thread_settings_applied"].includes(kind)) return;
    let settings;
    if (record?.type === "session_meta" || record?.type === "turn_context") {
      settings = record.payload;
    } else if (record?.type === "event_msg"
        && record.payload?.type === "thread_settings_applied") {
      settings = record.payload.thread_settings;
    } else return;
    if (!settings || typeof settings !== "object" || Array.isArray(settings)) {
      return onContext({ offset, cwd: null });
    }
    // The initial session directory applies before the first turn. Later
    // applied settings can move it; sparse settings leave it unchanged.
    // Never fill earlier usage backwards from a later directory observation.
    if (!Object.hasOwn(settings, "cwd")) return;
    const cwd = settings.cwd;
    return onContext({ offset, cwd: typeof cwd === "string" && cwd.length <= 4096 && !/[\u0000-\u001f\u007f]/u.test(cwd) ? cwd : null });
  } });
}
