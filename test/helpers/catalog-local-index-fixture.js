// A synthetic, content-free unified local index for the KC-4b catalog read-path
// tests (cache identity, evidence read, repricing).
//
// One complete, published generation. Usage rows carry the KC-3 model-token
// shapes a real index holds: recognised declarations (including a case
// variant of a compiled id), an unrecognised in-grammar token that a test
// catalog manifest names (`gpt-test-catalog-nova`, also as a case variant),
// an unrecognised token no catalog names, an out-of-grammar declaration, a
// missing declaration, a stored Claude id and a legacy row without a token.
// Every name is invented or a reviewed catalog id; no rollout, path, prompt or
// account identifier exists anywhere in the fixture.
import { canonicalCatalogPayloadText } from "@app-usagemonitor/telemetry-contract/catalog-manifest";

import { createTelemetryV11Day, createTelemetryV12Day } from "../../src/contribution/index.js";
import { createTelemetryV1IndexReader } from "../../src/contribution/telemetry-v1-chunks.js";
import { createCatalogManifestFeed } from "../../apps/local/catalog-feed.js";
import {
  COMPILED_LOCAL_CATALOG_CONTEXT,
  createLocalCatalogContext,
  restoreLocalCatalogContext,
} from "../../src/local-catalog-context.js";
import { readLocalCollectorAccountingCacheIdentity } from "../../src/local-collector-state.js";
import { NODE_CATALOG_CRYPTO } from "../../src/platform/index.js";
import {
  LOCAL_UNIFIED_INDEX_PARSER_VERSION,
  outcomeName,
  reasoningEffortName,
  beginUnifiedIndexGeneration,
  createUnifiedIndexWriter,
  openLocalUnifiedIndex,
  readUnifiedIndexGenerationDescriptor,
} from "../../src/local-unified-index.js";
import { payloadDigest, signedEnvelope } from "./catalog-manifest-fixtures.js";

/** A manifest's context transport (canonical payload text and its digest). */
export function catalogTransportFor(manifest) {
  return { payloadText: canonicalCatalogPayloadText(manifest), digest: payloadDigest(manifest) };
}

/**
 * The local catalog context of a synthetic manifest, built exactly as a
 * worker restores one (payload re-validated, every context rule applied).
 * Tests can explicitly disable extensions for a compiled-only reader.
 */
export function catalogContextFor(manifest, { extensionsEnabled = true } = {}) {
  return restoreLocalCatalogContext(catalogTransportFor(manifest), { extensionsEnabled });
}

export const FIXTURE_NOW = Date.parse("2026-10-09T12:00:00.000Z");
export const FIXTURE_NOVA = "gpt-test-catalog-nova";
export const FIXTURE_UNNAMED = "gpt-test-catalog-orbit";
export const FIXTURE_CLAUDE = "claude-opus-4-8";
const CONTRACT = "usage-event-v0.2";
const DAY_MS = 86_400_000;
const WEEK_MS = 7 * DAY_MS;
const FIRST_DAY_MS = Date.parse("2026-10-02T00:00:00.000Z");


/**
 * The per-day row shapes: `model` is the stored dimension, `token` the KC-3
 * declaration (`null` = no token row), `recognition` the dimension's first
 * writer. Token counts differ per shape so aggregates cannot coincide.
 */
export const FIXTURE_ROW_SHAPES = Object.freeze([
  { name: "sol", model: "gpt-5.6-sol", recognition: "recognized", token: ["wire_token", "gpt-5.6-sol"], scale: 3 },
  { name: "sol-case", model: "gpt-5.6-sol", recognition: "recognized", token: ["wire_token", "GPT-5.6-SOL"], scale: 2 },
  { name: "terra-legacy", model: "gpt-5.6-terra", recognition: "recognized", token: null, scale: 5 },
  { name: "claude", model: FIXTURE_CLAUDE, recognition: "recognized", token: ["wire_token", FIXTURE_CLAUDE], scale: 1 },
  { name: "nova", model: "unknown", recognition: "unrecognized", token: ["wire_token", FIXTURE_NOVA], scale: 7 },
  { name: "nova-case", model: "unknown", recognition: "unrecognized", token: ["wire_token", "GPT-Test-Catalog-Nova"], scale: 4 },
  { name: "unnamed", model: "unknown", recognition: "unrecognized", token: ["wire_token", FIXTURE_UNNAMED], scale: 6 },
  { name: "out-of-grammar", model: "unknown", recognition: "unrecognized", token: ["out_of_grammar", null], scale: 8 },
  { name: "missing", model: "unknown", recognition: "unrecognized", token: null, scale: 9 },
]);

function eventKey(ordinal) {
  const key = Buffer.alloc(32, 11);
  key.writeUInt32BE(ordinal, 28);
  return key;
}

/**
 * Write the fixture index and return `{ indexFile, expectedGeneration,
 * usageRows, rowsByShape }`. `shapes` selects which row shapes exist (all by
 * default); `days` is the number of UTC days with usage (from 2026-10-02).
 * `withTokens: false` writes the same rows without any token (every row then
 * evidences its stored id, exactly as a read without the evidence join).
 */
export async function writeCatalogTokenIndex(indexFile, {
  rowShapes = FIXTURE_ROW_SHAPES,
  firstDayMs = FIRST_DAY_MS,
  shapes = rowShapes.map((shape) => shape.name),
  days = 6,
  withTokens = true,
} = {}) {
  const selected = rowShapes.filter((shape) => shapes.includes(shape.name));
  const scannedBytes = 8_192;
  const receivedAtMs = firstDayMs;
  const resetStartMs = firstDayMs - DAY_MS;
  const database = openLocalUnifiedIndex(indexFile, { create: true });
  const generation = beginUnifiedIndexGeneration(database, {
    contractVersion: CONTRACT,
    receivedAtMs,
    discoveredSourceCount: 1,
    discoveredSourceBytes: scannedBytes,
  });
  const writer = createUnifiedIndexWriter(database, {
    contractVersion: CONTRACT,
    receivedAtMs,
    generationId: generation.generationId,
    parserVersionId: generation.parserVersionId,
    ingestRunId: generation.ingestRunId,
  });
  writer.writeMeta("contract_version", CONTRACT);
  writer.writeMeta("status", "complete");
  writer.writeMeta("generated_at", new Date(receivedAtMs).toISOString());
  writer.writeMeta("source_count", 1);
  writer.writeMeta("source_bytes", scannedBytes);
  const sourceLocal = Buffer.alloc(32, 5);
  const sessionLocal = Buffer.alloc(32, 6);
  const accountScopeId = writer.internAccountScope({
    status: "unavailable",
    reason: "missing_account",
    planType: null,
    scopeLocal: null,
  });
  const tierId = writer.internTier({
    apiServiceTier: "unknown",
    billingSurface: "chatgpt_subscription",
    codexSpeedMode: "standard",
    tierSource: "rollout_thread_settings",
    providerTierRaw: null,
  });
  const surfaceId = writer.internSurface({
    agentScope: "root",
    surface: "cli_exec",
    threadSource: "user",
    lineageDisposition: "standalone",
  });
  const modelIds = new Map();
  const tokenIds = new Map();
  for (const shape of selected) {
    if (!modelIds.has(shape.model)) modelIds.set(shape.model, writer.internModel(shape.model, shape.recognition));
    if (withTokens && shape.token !== null) {
      tokenIds.set(shape.name, writer.internModelToken(...shape.token));
    }
  }
  let sourceOffset = 0;
  let usageRows = 0;
  const rowsByShape = Object.fromEntries(selected.map((shape) => [shape.name, 0]));
  for (let day = 0; day < days; day += 1) {
    const dayMs = firstDayMs + day * DAY_MS;
    const quotaAtMs = dayMs + 60 * 60_000;
    const usedPercent = 10 + day * 7;
    const quotaObservationId = writer.internQuota({
      observedAtMs: quotaAtMs,
      limitId: "codex",
      slot: "secondary",
      planType: "pro",
      usedPercent,
      resetsAtMs: resetStartMs + WEEK_MS + Math.floor(day / 7) * WEEK_MS,
      durationMins: 10_080,
    });
    writer.writeQuotaOccurrence({
      generationId: generation.generationId,
      sourceLocal,
      sourceOffset,
      sourceOrdinal: 0,
      surfaceId,
      canonicalObservationId: quotaObservationId,
      observedAtMs: quotaAtMs,
      provider: "openai_codex",
      planType: "pro",
      limitId: "codex",
      slot: "secondary",
      slotOrder: 0,
      usedPercent,
      resetsAtMs: resetStartMs + WEEK_MS + Math.floor(day / 7) * WEEK_MS,
      durationMins: 10_080,
      admission: "admitted",
    });
    sourceOffset += 1;
    for (const [index, shape] of selected.entries()) {
      const observedAtMs = shape.offsetMs === undefined ? quotaAtMs + (index + 1) * 60_000 : dayMs + shape.offsetMs;
      const uncached = shape.uncached ?? 1_000 * shape.scale + day;
      const cached = 500 * shape.scale;
      writer.writeUsageEvent({
        eventKey: eventKey(usageRows),
        observedAtMs,
        generationId: generation.generationId,
        sourceLocal,
        sourceOffset,
        sourceOrdinal: 0,
        tierObservedAtMs: observedAtMs - 1_000,
        sessionLocal,
        accountScopeId,
        modelId: modelIds.get(shape.model),
        tierId,
        surfaceId,
        quotaObservationId,
        reasoningEffort: 4,
        outcome: 5,
        tokensInUncached: uncached,
        tokensInCacheRead: cached,
        tokensInCacheWrite: 0,
        tokensInCacheWrite5m: null,
        tokensInCacheWrite1h: null,
        tokensOutText: 100 * shape.scale,
        tokensOutReasoning: 50 * shape.scale,
        tokensOutCombined: 0,
        totalInputContext: uncached + cached,
        modelTokenId: tokenIds.get(shape.name) ?? null,
        partial: false,
      });
      rowsByShape[shape.name] += 1;
      usageRows += 1;
      sourceOffset += 1;
    }
  }
  writer.writeSourceCursor({
    sourceLocal,
    sourceOrdinal: 0,
    sessionLocal,
    scannedBytes,
    sizeBytes: scannedBytes,
    mtimeMs: receivedAtMs,
    snapshotsPersisted: true,
    turnContextSeen: true,
    carryModel: "gpt-5.6-sol",
    carryEffort: "high",
    carryTierRaw: null,
    carryTierObservedAtMs: receivedAtMs,
    carryTotals: null,
  });
  writer.writeGenerationSource({
    generationId: generation.generationId,
    sourceLocal,
    sourceOrdinal: 0,
    sessionLocal,
    surfaceId,
    status: "complete",
    discoveredSizeBytes: scannedBytes,
    scannedBytes,
    mtimeMs: receivedAtMs,
    diagnosticsComplete: true,
  });
  writer.writeSourceDiagnostics(sourceLocal, {}, { generationId: generation.generationId });
  writer.finalizeGeneration({
    status: "complete",
    blockReason: null,
    discoveredSourceCount: 1,
    discoveredSourceBytes: scannedBytes,
    indexedSourceCount: 1,
    indexedSourceBytes: scannedBytes,
    discoveryComplete: true,
    diagnosticsComplete: true,
  });
  await writer.close({ integrityCheck: true, fsyncPath: indexFile });
  const readback = openLocalUnifiedIndex(indexFile, { readOnly: true });
  try {
    const descriptor = readUnifiedIndexGenerationDescriptor(readback);
    return {
      indexFile,
      usageRows,
      rowsByShape,
      expectedGeneration: { id: descriptor.id, fingerprint: descriptor.fingerprint },
    };
  } finally {
    readback.close();
  }
}

/** v1.0 day digests and v1.1/v1.2 day manifests and chunks, for every day. */
export function uploadBytes(indexFile, passThroughFromDay) {
  const database = openLocalUnifiedIndex(indexFile, { readOnly: true });
  try {
    const reader = createTelemetryV1IndexReader(database, {
      outcomeName,
      reasoningEffortName,
      fallbackParserVersion: LOCAL_UNIFIED_INDEX_PARSER_VERSION,
      modelTokenPassThroughFromDay: passThroughFromDay,
    });
    return reader.days().map((day) => {
      const derived = reader.deriveDay(day);
      const recordsByStream = Object.fromEntries(["usage", "quota", "session"].map((stream) => [
        stream,
        derived.chunks.filter((chunk) => chunk.stream === stream).flatMap((chunk) => chunk.records),
      ]));
      const v11 = createTelemetryV11Day({ day, recordsByStream, parserVersion: LOCAL_UNIFIED_INDEX_PARSER_VERSION });
      const v12 = createTelemetryV12Day({
        day, recordsByStream, parserVersion: LOCAL_UNIFIED_INDEX_PARSER_VERSION, activationTime: null,
      });
      return JSON.stringify({ day, v10: derived.dayDigest, v11, v12 });
    });
  } finally {
    database.close();
  }
}

// ---------------------------------------------------------------------------
// A real catalog feed for read-path and refresh tests
// ---------------------------------------------------------------------------

export const TEST_FEED_ORIGIN = "https://catalog.test";
export const TEST_FEED_MANIFESTS_FILE = "/synthetic-state/private/catalog-manifests-v1.json";
export const TEST_FEED_STATE_FILE = "/synthetic-state/private/catalog-feed-state-v1.json";

/** Owner-only storage stand-in: an in-memory map of file texts. */
export function memoryCatalogStorage() {
  const files = new Map();
  return {
    files,
    async readSettingsText({ settingsFile }) {
      return files.get(settingsFile) ?? null;
    },
    async writeSettingsText({ settingsFile, text }) {
      files.set(settingsFile, text);
    },
    /** The feed-state file's candidate breadcrumb (`null` when absent). */
    candidateRun() {
      const text = files.get(TEST_FEED_STATE_FILE);
      return text === undefined ? null : JSON.parse(text).candidateRun;
    },
  };
}

/** A manual clock and timer queue (timers fire only when asked). */
export function manualCatalogTime(startMs) {
  let current = startMs;
  let nextId = 1;
  const timers = new Map();
  return {
    now: () => current,
    setTimer: (callback, delay) => {
      const id = nextId;
      nextId += 1;
      timers.set(id, { at: current + Math.max(0, Number(delay) || 0), callback });
      return Object.freeze({ id, unref() {} });
    },
    clearTimer: (handle) => {
      if (handle !== null && typeof handle === "object") timers.delete(handle.id);
    },
    /** Fire every timer due at or before `ms` from now, in order. */
    async advance(ms) {
      const target = current + ms;
      for (;;) {
        let best = null;
        for (const [id, timer] of timers) {
          if (timer.at <= target && (best === null || timer.at < best[1].at)) best = [id, timer];
        }
        if (best === null) break;
        timers.delete(best[0]);
        current = Math.max(current, best[1].at);
        await best[1].callback();
        for (let turn = 0; turn < 40; turn += 1) await new Promise((resolve) => setImmediate(resolve));
      }
      current = target;
    },
  };
}

/**
 * The companion's catalog feed with injected test trust (`key`), bundled
 * manifests (staged as the candidate at load), in-memory state, a manual
 * clock and, when `fetch` is given, polling enabled against a test origin.
 * Catalog extensions are injected on. The stored cache identity is read from
 * `collectorStateFile` exactly as the companion composition reads it.
 */
export function createTestCatalogFeed({
  key,
  bundled = [],
  collectorStateFile = null,
  storage = memoryCatalogStorage(),
  time = manualCatalogTime(FIXTURE_NOW),
  fetch = null,
  extensions = true,
} = {}) {
  const feed = createCatalogManifestFeed({
    feed: fetch === null
      ? { status: "disabled", reason: "not_production_app" }
      : { status: "enabled", channel: "production", origin: TEST_FEED_ORIGIN },
    trustedKeys: [key.trust],
    bundledEnvelopes: bundled.map((manifest) => JSON.parse(signedEnvelope(manifest, key))),
    crypto: NODE_CATALOG_CRYPTO,
    createContext: extensions
      ? (options) => createLocalCatalogContext({ ...options, extensionsEnabled: true })
      : createLocalCatalogContext,
    compiledContext: COMPILED_LOCAL_CATALOG_CONTEXT,
    storage,
    manifestsFile: TEST_FEED_MANIFESTS_FILE,
    stateFile: TEST_FEED_STATE_FILE,
    ...(collectorStateFile === null
      ? {}
      : { readStoredCacheIdentity: () => readLocalCollectorAccountingCacheIdentity({ stateFile: collectorStateFile }) }),
    ...(fetch === null ? {} : { fetch }),
    now: time.now,
    setTimer: time.setTimer,
    clearTimer: time.clearTimer,
    random: () => 0,
  });
  return { feed, storage, time };
}
