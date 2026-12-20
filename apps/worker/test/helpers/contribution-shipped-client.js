// Test-only seam: the shipped desktop client's own v1.0 sync engine, its
// local unified-index writer, its v1.1 envelope builder and its v0.1
// prepared-contribution uploader, so an origin spec drives production client
// code rather than a hand-built request.
export { runIncrementalContributionSyncOnce } from "../../../../src/contribution-incremental-sync.js";
export { syncPreparedContributionEntryOnce } from "../../../../src/contribution-device-sync.js";
import {
  LOCAL_UNIFIED_INDEX_MODEL_TOKEN_EPOCH_META_KEY,
  createUnifiedIndexWriter,
  openLocalUnifiedIndex,
  outcomeOrdinal,
  reasoningEffortOrdinal,
} from "../../../../src/local-unified-index.js";
export { createTelemetryV11Envelope } from "../../../../src/platform/telemetry-v11-envelope.js";

/** A synthetic pre-pass-through history for the shipped v1.0 backfill engine. */
export async function writeUnifiedIndex(file, events) {
  const database = openLocalUnifiedIndex(file, { readOnly: false, create: true });
  const writer = createUnifiedIndexWriter(database, { contractVersion: "telemetry-contribution-v0.1" });
  const accountScopeId = writer.internAccountScope({
    status: "unavailable", reason: "missing_account", planType: null, scopeLocal: null,
  });
  for (const event of events) {
    writer.writeUsageEvent({
      eventKey: event.eventKey, observedAtMs: event.observedAtMs, sessionLocal: Buffer.alloc(32, 0x0c),
      accountScopeId, modelId: writer.internModel("gpt-5.6-sol", "recognized"),
      modelTokenId: null,
      tierId: writer.internTier({
        apiServiceTier: "unknown", billingSurface: "chatgpt_subscription", codexSpeedMode: "standard",
        tierSource: "rollout_thread_settings", providerTierRaw: "default",
      }),
      surfaceId: writer.internSurface({
        agentScope: "root", surface: "extension_or_ide", threadSource: "rollout", lineageDisposition: "standalone",
      }),
      quotaObservationId: null, reasoningEffort: reasoningEffortOrdinal("medium"), outcome: outcomeOrdinal("unknown"),
      tokensInUncached: event.tokens, tokensInCacheRead: null, tokensInCacheWrite: null,
      tokensInCacheWrite5m: null, tokensInCacheWrite1h: null, tokensOutText: 1, tokensOutReasoning: null,
      tokensOutCombined: null, totalInputContext: null,
    });
  }
  // Direct writers skip generation publication. Match the legacy-day fixture
  // in test/contribution-v1-sync-engine.test.js and keep the epoch check enabled.
  writer.writeMeta(LOCAL_UNIFIED_INDEX_MODEL_TOKEN_EPOCH_META_KEY, "9999-12-31");
  await writer.close({ integrityCheck: true, fsyncPath: null });
}
