import {
  beginUnifiedIndexGeneration, createUnifiedIndexWriter, openLocalUnifiedIndex,
} from "../../src/local-unified-index.js";

export const ATTRIBUTION_FIXTURE_DAY = "2026-08-01";
export const ATTRIBUTION_FIXTURE_START = Date.parse(`${ATTRIBUTION_FIXTURE_DAY}T12:00:00.000Z`);
export const ATTRIBUTION_FIXTURE_DEVICE_ID = "11111111-1111-4111-8111-111111111111";
export const ATTRIBUTION_FIXTURE_BINDING = Object.freeze({
  destinationOrigin: "https://usage.example", enrollmentNamespace: "synthetic_enrollment_0001",
});
export function attributionFixtureMarker(overrides = {}) {
  return {
    version: "provisional-account-marker-v2", source: "app_server_read",
    capturedAt: new Date(ATTRIBUTION_FIXTURE_START - 1).toISOString(),
    receivedAt: new Date(ATTRIBUTION_FIXTURE_START + 2_000).toISOString(),
    accountScope: { status: "available", reason: null, version: "openai-account-v1",
      scopeId: `openai-account:v1:${Buffer.alloc(32, 7).toString("base64url")}`, planType: "pro" },
    observationBinding: ATTRIBUTION_FIXTURE_BINDING, ...overrides,
  };
}

// A pass-through day no fixture day reaches: every day projects in legacy mode,
// so expected bytes are those of a token-less index (C-KC3 §6 fixture rule).
export const ATTRIBUTION_FIXTURE_LEGACY_EPOCH = "9999-12-31";

/** Synthetic, content-free current-schema publication through the real writer. */
export async function writeAttributionFixture(
  file,
  {
    plans = ["pro", "plus"], publish = true, observedAtMs = ATTRIBUTION_FIXTURE_START, boundaryFlags = [],
    modelTokenPassThroughFromDay = ATTRIBUTION_FIXTURE_LEGACY_EPOCH,
    // Per event (by plan index): `{ model: [id, recognition], token:
    // { disposition, token } }` as v24 ingest stores them, and an offset from
    // `observedAtMs` (default one second apart).
    declarations = [], eventOffsetsMs = [],
  } = {},
) {
  if (!Number.isSafeInteger(observedAtMs) || observedAtMs < 0) {
    throw new TypeError("observedAtMs must be a non-negative safe integer");
  }
  const database = openLocalUnifiedIndex(file, { create: true });
  const generation = beginUnifiedIndexGeneration(database, {
    contractVersion: "usage-event-v0.2", receivedAtMs: observedAtMs,
    discoveredSourceCount: 1, discoveredSourceBytes: 4096,
  });
  const writer = createUnifiedIndexWriter(database, {
    contractVersion: "usage-event-v0.2", receivedAtMs: observedAtMs,
    generationId: generation.generationId, parserVersionId: generation.parserVersionId, ingestRunId: generation.ingestRunId,
  });
  const source = { sourceLocal: Buffer.alloc(32, 1), sourceOrdinal: 0, sessionLocal: Buffer.alloc(32, 21) };
  const accountScopeId = writer.internAccountScope({ status: "unavailable", reason: "missing_account", planType: null, scopeLocal: null });
  const modelId = writer.internModel("gpt-5.6-sol", "recognized");
  const modelFor = (declaration) => declaration?.model === undefined
    ? modelId : writer.internModel(declaration.model[0], declaration.model[1]);
  const modelTokenFor = (declaration) => declaration?.token === undefined
    ? null : writer.internModelToken(declaration.token.disposition, declaration.token.token ?? null);
  const tierId = writer.internTier({ apiServiceTier: "unknown", billingSurface: "chatgpt_subscription",
    codexSpeedMode: "standard", tierSource: "unknown", providerTierRaw: null });
  const surfaceId = writer.internSurface({ agentScope: "root", surface: "cli_exec", threadSource: "user", lineageDisposition: "standalone" });
  for (const [index, planType] of plans.entries()) {
    const eventKey = Buffer.alloc(32); eventKey.writeUInt32BE(index + 1, 28);
    const eventObservedAtMs = observedAtMs + (eventOffsetsMs[index] ?? index * 1_000);
    const window = { observedAtMs: eventObservedAtMs, limitId: "codex", slot: "secondary", planType, usedPercent: 10 + index,
      resetsAtMs: observedAtMs + 604_800_000, durationMins: 10_080 };
    const canonicalObservationId = writer.internQuota(window);
    writer.writeQuotaOccurrence({ ...source, sourceOffset: index + 1, generationId: generation.generationId,
      surfaceId, canonicalObservationId, ...window, provider: "openai_codex", slotOrder: 0, admission: "admitted" });
    writer.writeUsageEvent({ ...source, eventKey, observedAtMs: eventObservedAtMs, sourceOffset: index + 1, generationId: generation.generationId,
      accountScopeId, modelId: modelFor(declarations[index]), modelTokenId: modelTokenFor(declarations[index]),
      tierId, surfaceId, quotaObservationId: canonicalObservationId,
      reasoningEffort: 4, outcome: 5, tierObservedAtMs: null,
      tokensInUncached: 10, tokensInCacheRead: 20, tokensInCacheWrite: 0, tokensInCacheWrite5m: null,
      tokensInCacheWrite1h: null, tokensOutText: 1, tokensOutReasoning: 0, tokensOutCombined: null,
      totalInputContext: null, partial: false });
    const flags = boundaryFlags[index] ?? 0;
    if (flags) writer.writeUsageEventBoundary({
      currentEventKey: eventKey, sessionLocal: source.sessionLocal,
      turnContextBefore: Boolean(flags & 1), compactionBefore: Boolean(flags & 2),
      compactedAtMs: flags & 2 ? eventObservedAtMs - 1 : null,
    });
  }
  writer.recordSessionIdentity(source.sessionLocal, "11111111-2222-4333-8444-000000000001");
  writer.writeToolClassFact({ ...source, eventKey: Buffer.alloc(32, 71), sourceOffset: 1,
    generationId: generation.generationId, observedAtMs,
    toolOrdinal: 0, toolClass: "localShell", sourceKind: "response_item" });
  writer.writeSourceCursor({ ...source, scannedBytes: 4096, sizeBytes: 4096, mtimeMs: observedAtMs,
    snapshotsPersisted: true, turnContextSeen: true, carryModel: "gpt-5.6-sol", carryEffort: "high",
    carryTierRaw: null, carryTierObservedAtMs: null, carryTotals: null });
  writer.writeGenerationSource({ ...source, generationId: generation.generationId, surfaceId, status: "complete",
    discoveredSizeBytes: 4096, scannedBytes: 4096, mtimeMs: observedAtMs, diagnosticsComplete: true });
  writer.writeSourceDiagnostics(source.sourceLocal, {}, { generationId: generation.generationId });
  writer.writeMeta("contract_version", "usage-event-v0.2");
  writer.writeMeta("status", "complete");
  if (publish) writer.finalizeGeneration({ status: "complete", blockReason: null, discoveredSourceCount: 1,
    discoveredSourceBytes: 4096, indexedSourceCount: 1, indexedSourceBytes: 4096,
    discoveryComplete: true, diagnosticsComplete: true, modelTokenPassThroughFromDay });
  await writer.close({ fsyncPath: file });
  return generation;
}
