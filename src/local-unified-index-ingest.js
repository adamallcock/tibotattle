import { createHmac } from "node:crypto";
import { constants } from "node:fs";
import { copyFile } from "node:fs/promises";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { localCodexLogScanner } from "./local-node-runtime.js";
import {
  createLineageSnapshots,
  extractRolloutUsage,
  inheritedTierSeed,
  ownObservedTier,
  resolveLogicalRolloutHeads,
  rolloutContentQuarantineReason,
} from "./local-unified-index-extract.js";
import {
  createEventSink,
  defaultRebuildWorkerCount,
  lineageComponents,
  localUnifiedIndexStageFile,
  persistingCollector,
  readStagedModelTokenEpoch,
  rebuildLocalUnifiedIndex,
  sourceIdentityForInfo,
  sourceRepresentationIdentityForInfo,
  sourcePhysicalIdentityToken,
  sourcePhysicalStateToken,
  surfaceRow,
  validateLocalUnifiedIndexAttemptToken,
  writeCursorForOutcome,
} from "./local-unified-index-build.js";
import {
  createHistoryBaseSeedResolver,
  createParentModelResolver,
  selectRolloutUsageSeed,
} from "./local-unified-index-history.js";
import { withStableRolloutSource } from "./rollout-source-snapshot.js";
import {
  acquireLocalUnifiedIndexCheckpointLock,
  assertLocalUnifiedIndexNotNewer,
  assertSafeLocalUnifiedIndexTarget,
  assertVacantLocalUnifiedIndexAttemptStage,
  beginUnifiedIndexCheckpointRun,
  createUnifiedIndexWriter,
  beginUnifiedIndexGeneration,
  defaultLocalUnifiedIndexModelTokenEpochPath,
  defaultLocalUnifiedIndexPath,
  defaultLocalUnifiedIndexSecretPath,
  inspectLocalUnifiedIndexModelTokenEpochFileForWrite,
  localUnifiedIndexModelTokenEpochStamp,
  LOCAL_UNIFIED_INDEX_MINIMUM_READER_USER_VERSION,
  LOCAL_UNIFIED_INDEX_MINIMUM_WRITER_USER_VERSION,
  LOCAL_UNIFIED_INDEX_PARSER_VERSION,
  LOCAL_UNIFIED_INDEX_SCHEMA_VERSION,
  LOCAL_UNIFIED_INDEX_SOURCE_IDENTITY_VERSION,
  LOCAL_UNIFIED_INDEX_USER_VERSION,
  openLocalUnifiedIndex,
  openLocalUnifiedIndexCheckpoint,
  planLocalUnifiedIndexModelTokenEpoch,
  publishStagedUnifiedIndex,
  readLocalUnifiedIndexModelTokenEpochEvidence,
  recoverUnifiedIndexGenerations,
  readOrCreateDeviceSalt,
  readUnifiedIndexGenerationDescriptor,
  removeAbandonedLocalUnifiedIndexStages,
  removeLocalUnifiedIndexCheckpoint,
  restoreLocalUnifiedIndexModelTokenEpochFile,
  sessionLocal,
  snapshotLocal,
  sourceLocal,
} from "./local-unified-index.js";

const MAXIMUM_COLD_BACKFILL_WORKERS = 10;
const {
  codexRolloutDiscoveryReceipt,
  discoverCodexRolloutInfos,
} = localCodexLogScanner;
const MINIMUM_AUTOMATIC_PARALLEL_BACKFILL_BYTES = 1024 * 1024 * 1024;
const LOCAL_UNIFIED_INDEX_APPLICATION_ID = 0x554d5549;
const LEGACY_LOCAL_UNIFIED_INDEX_SCHEMA_VERSION = "local-unified-index-v1";
// Physical v10 already carries the current rollout identity, snapshot,
// quarantine, parser, and logical-schema semantics. Schema v11 adds only the
// required cleanup indexes, so it can migrate on the staged incremental copy.
// Versions through v9 still require the existing cold rebuild because their
// fact or cursor semantics changed.
const MINIMUM_ADDITIVE_INDEX_MIGRATION_USER_VERSION = 10;
const CHECKPOINT_CONTEXT_KEY = "incremental_checkpoint_context";
const CHECKPOINT_BASE_KEY = "incremental_checkpoint_base";
const CHECKPOINT_COMPONENT_PREFIX = "incremental_checkpoint_component:";

function checkpointSourceMaterial(info, ordinal) {
  const lineage = info.lineage;
  const base = lineage?.historyBase;
  return [
    sourceIdentityForInfo(info),
    sourceRepresentationIdentityForInfo(info),
    sourcePhysicalIdentityToken(info),
    sourcePhysicalStateToken(info),
    Number(info.size ?? 0),
    Number(info.physicalSize ?? 0),
    info.compressed === true,
    info.quarantineReason ?? null,
    ordinal ?? null,
    // A selected leaf may change without moving in component order or altering
    // any file. Its descendants still inherit a different lineage seed.
    info.resolvedHead === true,
    info.threadId ?? null,
    info.rolloutId ?? null,
    lineage?.sessionId ?? null,
    lineage?.parentId ?? null,
    lineage?.isInlineFork === true,
    lineage?.historyMode ?? null,
    base == null ? null : [base.rolloutId, base.endOrdinalExclusive, base.endByteOffset],
    surfaceRow(lineage?.surfaceClassification),
  ];
}

function checkpointDigest(deviceSalt, kind, context, infos, ordinals = null) {
  const digest = createHmac("sha256", deviceSalt)
    .update(`app-usagemonitor/unified-index-checkpoint/${kind}/v2\0`);
  // One JSON value per frame. JSON escapes any literal newlines in path or
  // identifier strings, so a large component or quarantine set can be
  // streamed without relaxing the bound on individual local digest subjects.
  digest.update(JSON.stringify(context)).update("\n");
  for (const info of infos) {
    digest.update(JSON.stringify(checkpointSourceMaterial(info, ordinals?.get(info))))
      .update("\n");
  }
  return digest.digest("hex");
}

function readPublishedGeneration(indexFile, sourceOrdinals = null) {
  // Read only the base generation and its source order. The staged writer may
  // be about to repair a supported index whose secondary indexes fail normal
  // read checks.
  const database = new DatabaseSync(indexFile, { readOnly: true, timeout: 5_000 });
  try {
    assertKnownLocalUnifiedIndexIdentity(database);
    if (sourceOrdinals !== null) {
      for (const row of database.prepare(
        "SELECT source_local, source_ordinal FROM source_cursor",
      ).iterate()) {
        if (Number.isSafeInteger(row.source_ordinal) && row.source_ordinal >= 0) {
          sourceOrdinals.set(
            Buffer.from(row.source_local).toString("hex"), row.source_ordinal,
          );
        }
      }
    }
    return database.prepare(
      "SELECT value FROM meta WHERE key = 'current_generation_id'",
    ).get()?.value ?? null;
  } finally {
    database.close();
  }
}

function checkpointBaseIdentity(metadata) {
  return metadata === null ? null : [
    metadata.dev, metadata.ino, metadata.size, metadata.mtimeMs, metadata.ctimeMs,
  ].join(":");
}

function planIncrementalSourceOrdinals(deviceSalt, publishedOrdinals, infos, quarantined) {
  const ordinals = new Map();
  let nextOrdinal = -1;
  for (const ordinal of publishedOrdinals.values()) {
    nextOrdinal = Math.max(nextOrdinal, ordinal);
  }
  for (const info of infos) {
    const sourceKey = sourceLocal(deviceSalt, sourceIdentityForInfo(info)).toString("hex");
    ordinals.set(info, publishedOrdinals.get(sourceKey) ?? ++nextOrdinal);
  }
  for (const info of quarantined) ordinals.set(info, ++nextOrdinal);
  return ordinals;
}

async function revalidateCheckpointSources(components, signal) {
  for (const component of components) {
    for (const info of component.members) {
      if (signal?.aborted) throw fixedError("local_unified_index_aborted");
      // Validate the discovery snapshot using the same descriptor and
      // append-only rules as a scan, without parsing the reused byte range.
      await withStableRolloutSource(info, () => null);
    }
  }
}

function incrementalCheckpointBaseKey(deviceSalt, metadata, generation) {
  return checkpointDigest(deviceSalt, "base", [checkpointBaseIdentity(metadata), generation], []);
}

async function copyIndexExclusively(source, target) {
  try {
    // FICLONE uses a reflink where supported, with a regular copy fallback in Node.
    await copyFile(source, target, constants.COPYFILE_EXCL | (constants.COPYFILE_FICLONE ?? 0));
  } catch (error) {
    if (["ENOSPC", "EDQUOT"].includes(error?.code)) {
      throw fixedError("local_unified_index_space_unavailable");
    }
    throw fixedError("local_unified_index_unavailable");
  }
}

async function pruneObsoleteIncrementalCheckpoint(indexFile, deviceSalt, {
  lockHeld = false,
} = {}) {
  const stageFile = `${indexFile}.incremental-checkpoint`;
  let releaseLock;
  let database;
  try {
    if (await assertSafeLocalUnifiedIndexTarget(stageFile) === null) return;
    if (!lockHeld) releaseLock = acquireLocalUnifiedIndexCheckpointLock(indexFile);
    const stageMetadata = await assertSafeLocalUnifiedIndexTarget(stageFile);
    const liveMetadata = await assertSafeLocalUnifiedIndexTarget(indexFile);
    if (stageMetadata === null || liveMetadata === null) return;
    const liveGeneration = readPublishedGeneration(indexFile);
    const currentBase = incrementalCheckpointBaseKey(deviceSalt, liveMetadata, liveGeneration);
    database = openLocalUnifiedIndex(stageFile, { readOnly: true, checkpoint: true });
    assertKnownLocalUnifiedIndexIdentity(database);
    const savedBase = database.prepare("SELECT value FROM meta WHERE key = ?").get(
      CHECKPOINT_BASE_KEY,
    )?.value;
    database.close();
    const checkedLive = await assertSafeLocalUnifiedIndexTarget(indexFile);
    if (typeof savedBase === "string" && /^[0-9a-f]{64}$/u.test(savedBase)
        && savedBase !== currentBase
        && checkpointBaseIdentity(liveMetadata) === checkpointBaseIdentity(checkedLive)) {
      await removeLocalUnifiedIndexCheckpoint(stageFile, stageMetadata);
    }
  } catch {
    // Cleanup is best effort. An active writer, uncertain identity, or unreadable
    // artifact cannot invalidate an already authoritative live generation.
  } finally {
    if (database?.isOpen) database.close();
    releaseLock?.();
  }
}

function readIncrementalCheckpoint(database, expected) {
  const meta = database.prepare("SELECT value FROM meta WHERE key = ?");
  if (meta.get(CHECKPOINT_CONTEXT_KEY)?.value !== expected.context
      || meta.get(CHECKPOINT_BASE_KEY)?.value !== expected.baseKey
      || (meta.get("current_generation_id")?.value ?? null) !== expected.baseGeneration
      || database.prepare("PRAGMA quick_check").get()?.quick_check !== "ok") {
    return null;
  }
  const active = database.prepare(`
    SELECT g.id, g.contract_version, p.parser_version
    FROM index_generation g
    JOIN parser_version p ON p.id = g.parser_version_id
    WHERE g.status = 'in_progress'
  `).all();
  if (active.length !== 1
      || active[0].parser_version !== LOCAL_UNIFIED_INDEX_PARSER_VERSION
      || active[0].contract_version !== expected.contractVersion) return null;
  const completed = new Set(database.prepare(
    "SELECT key FROM meta WHERE key GLOB ?",
  ).all(`${CHECKPOINT_COMPONENT_PREFIX}*`).map((row) => row.key));
  // If an already committed group changed, its staged tables cannot be safely
  // rolled back independently. Changes outside completed groups are fine.
  for (const key of completed) {
    if (!expected.componentKeys.has(key)) return null;
  }
  return { generationId: Number(active[0].id), completed };
}

function assertKnownLocalUnifiedIndexIdentity(database) {
  const compatibility = assertLocalUnifiedIndexNotNewer(database, {
    readOnly: false,
  });
  let schemaVersion;
  try {
    schemaVersion = database.prepare(
      "SELECT value FROM meta WHERE key = 'schema_version'",
    ).get()?.value ?? null;
  } catch {
    throw fixedError("local_unified_index_schema_invalid");
  }
  const migratable = Number.isSafeInteger(compatibility.userVersion)
    && compatibility.userVersion >= 1
    && compatibility.userVersion < LOCAL_UNIFIED_INDEX_USER_VERSION
    && [
      LEGACY_LOCAL_UNIFIED_INDEX_SCHEMA_VERSION,
      LOCAL_UNIFIED_INDEX_SCHEMA_VERSION,
    ].includes(schemaVersion);
  const currentCompatibilitySupported = !compatibility.metadataPartial
    && (!compatibility.metadataPresent
      || (compatibility.formatUserVersion === LOCAL_UNIFIED_INDEX_USER_VERSION
        && compatibility.minimumReaderUserVersion
          === LOCAL_UNIFIED_INDEX_MINIMUM_READER_USER_VERSION
        && compatibility.minimumWriterUserVersion
          === LOCAL_UNIFIED_INDEX_MINIMUM_WRITER_USER_VERSION));
  const current = compatibility.userVersion === LOCAL_UNIFIED_INDEX_USER_VERSION
    && schemaVersion === LOCAL_UNIFIED_INDEX_SCHEMA_VERSION
    && currentCompatibilitySupported;
  if (compatibility.applicationId !== LOCAL_UNIFIED_INDEX_APPLICATION_ID
      || (!migratable && !current)) {
    throw fixedError("local_unified_index_schema_invalid");
  }
  return compatibility;
}

// Incremental ingest: advance the live unified index by exactly the bytes the
// rollout corpus grew since the last pass.
//
// A cold rebuild reads the whole 79 GiB corpus in one run, which is fine once
// and absurd per refresh. This path resumes from per-source cursors — the
// same shape as the collector's checkpoint — so an ordinary pass reads only
// appended bytes plus whatever sources are new.
//
// Two facts make resuming SAFE rather than merely cheap:
//
//   1. Event keys are deterministic over (rollout, byte offset, observed-at),
//      so a crash between committing events and committing their cursor costs
//      one re-scan that re-inserts identical keys into `ON CONFLICT DO
//      NOTHING`. Nothing is ever double-counted.
//   2. The fork-replay boundary's ancestor snapshot sets are persisted
//      (`lineage_snapshot`, salted digests). The in-memory-only design was
//      recorded as valid strictly for one-pass rebuilds; an incremental pass
//      must answer for ancestors it is not currently scanning, and the
//      persisted sets are what answers.
//
// Memory stays bounded regardless of corpus or file size: the bounded-line
// cap governs the read, commit batches govern the write, and in-memory
// snapshot sets exist only for sources actually scanned in this pass, one
// lineage component at a time.

function fixedError(code) {
  const error = new Error(code);
  error.code = code;
  return error;
}

function loadCursors(database) {
  const cursors = new Map();
  // The cursor's ingest run names the parser version its rows were derived
  // under. A LEFT JOIN keeps a cursor loadable even if its run row is somehow
  // missing; a NULL parser_version then reads as "unknown", which classifies
  // as a forced rescan — the safe direction.
  const rows = database.prepare(`
    SELECT sc.source_local, sc.source_ordinal, sc.session_local,
           sc.scanned_bytes, sc.size_bytes,
           sc.mtime_ms, sc.source_dev, sc.source_ino,
           sc.source_birthtime_ms, sc.source_ctime_ms,
           sc.source_identity_token, sc.source_state_token,
           sc.quarantine_code,
           sc.snapshots_persisted, sc.turn_context_seen,
           sc.carry_model, sc.carry_effort, sc.carry_tier_raw,
           sc.carry_tier_observed_at_ms, sc.carry_total_input,
           sc.carry_total_cached, sc.carry_total_cache_write,
           sc.carry_total_output, sc.carry_total_reasoning,
           sc.carry_total_total, cs.compacted_at_ms,
           cs.source_offset AS compaction_source_offset,
           cs.turn_context_pending,
           pv.parser_version AS parser_version
    FROM source_cursor sc
    LEFT JOIN source_boundary_state cs ON cs.source_local = sc.source_local
    LEFT JOIN ingest_run ir ON ir.id = sc.ingest_run_id
    LEFT JOIN parser_version pv ON pv.id = ir.parser_version_id`).all();
  for (const row of rows) {
    cursors.set(Buffer.from(row.source_local).toString("hex"), row);
  }
  return cursors;
}

function carriedTotals(cursor) {
  const totals = {
    input_tokens: cursor.carry_total_input,
    cached_input_tokens: cursor.carry_total_cached,
    cache_write_input_tokens: cursor.carry_total_cache_write,
    output_tokens: cursor.carry_total_output,
    reasoning_output_tokens: cursor.carry_total_reasoning,
    total_tokens: cursor.carry_total_total,
  };
  for (const value of Object.values(totals)) {
    if (value !== null && (!Number.isSafeInteger(value) || value < 0)) return null;
  }
  // SQL NULL is unavailable evidence, not Number(null) === 0. An entirely
  // absent vector is the no-baseline state; sparse vectors retain their gaps.
  return Object.values(totals).every((value) => value === null) ? null : totals;
}

function carriedTier(cursor) {
  const observedAtMs = cursor.carry_tier_observed_at_ms;
  if (observedAtMs === null) return null;
  return {
    providerTierRaw: cursor.carry_tier_raw ?? null,
    observedAtMs: Number(observedAtMs),
  };
}

function carriedCompaction(cursor) {
  if (cursor.compacted_at_ms === null || cursor.compaction_source_offset === null) {
    return null;
  }
  const observedAtMs = Number(cursor.compacted_at_ms);
  const sourceOffset = Number(cursor.compaction_source_offset);
  if (!Number.isSafeInteger(observedAtMs) || observedAtMs < 0
      || !Number.isSafeInteger(sourceOffset) || sourceOffset < 0) {
    return null;
  }
  return { observedAtMs, sourceOffset };
}

function carriedTurnContextPending(cursor) {
  return Number(cursor.turn_context_pending ?? 0) === 1;
}

/**
 * Decide what this pass has to do for one source.
 *
 * - `skip`: nothing appended, cursor already current.
 * - `resume`: the file grew; scan from the cursor with carried state.
 * - `rescan`: no cursor, or the file shrank (rotation/truncation), or the
 *   cursor was stamped by an older parser version (`reason:
 *   "parser_version"`) — the stored rows may be poisoned by the old
 *   derivation, so the whole file is re-derived and its old rows replaced.
 */
export function classifySource(info, cursor, expectedParserVersion = null) {
  const size = Number(info.size ?? 0);
  if (cursor === undefined) return { mode: "rescan" };
  if (expectedParserVersion !== null
      && cursor.parser_version !== expectedParserVersion) {
    return { mode: "rescan", reason: "parser_version" };
  }
  const identityMatches = sourcePhysicalIdentityToken(info) !== null
    && cursor.source_identity_token === sourcePhysicalIdentityToken(info);
  if (!identityMatches) return { mode: "rescan", reason: "identity_changed" };
  const cursorSize = Number(cursor.size_bytes);
  const scannedBytes = Number(cursor.scanned_bytes);
  if (!Number.isSafeInteger(cursorSize) || cursorSize < 0
      || !Number.isSafeInteger(scannedBytes) || scannedBytes < 0
      || scannedBytes > cursorSize
      || (cursor.quarantine_code === null && scannedBytes !== cursorSize)
      || (cursor.quarantine_code !== null && scannedBytes !== 0)) {
    return { mode: "rescan", reason: "cursor_invalid" };
  }
  if (size === cursorSize) {
    if (cursor.source_state_token === sourcePhysicalStateToken(info)) {
      return cursor.quarantine_code === null
        ? { mode: "skip" }
        : { mode: "quarantined", reason: cursor.quarantine_code };
    }
    return { mode: "rescan", reason: "same_size_changed" };
  }
  if (size > cursorSize) {
    if (info.compressed === true) return { mode: "rescan", reason: "compressed_changed" };
    return cursor.quarantine_code === null
      ? { mode: "resume" }
      : { mode: "rescan", reason: "quarantine_changed" };
  }
  return { mode: "rescan", reason: "shrink" };
}

/**
 * Advance the live unified index incrementally. Returns measured counts and
 * timings; `usageEvents` counts only rows actually inserted by this pass.
 */
export async function ingestLocalUnifiedIndexIncrement({
  codexHome,
  indexFile = defaultLocalUnifiedIndexPath(),
  secretFile = null,
  contractVersion,
  startAt = "1970-01-01T00:00:00.000Z",
  endAt = null,
  commitRows = 10_000,
  maximumLineBytes,
  coldBackfillWorkerCount = null,
  coldRebuildIfMissing = false,
  attemptToken = null,
  signal = null,
  onProgress = null,
  onDiscoveryProgress = null,
  discoveryLimits = null,
} = {}) {
  if (typeof codexHome !== "string" || codexHome.length < 1) {
    throw new TypeError("codexHome must be a non-empty string");
  }
  if (typeof contractVersion !== "string" || contractVersion.length < 1) {
    throw new TypeError("contractVersion must be a non-empty string");
  }
  if (coldBackfillWorkerCount !== null
      && (!Number.isSafeInteger(coldBackfillWorkerCount)
        || coldBackfillWorkerCount < 1
        || coldBackfillWorkerCount > MAXIMUM_COLD_BACKFILL_WORKERS)) {
    throw new TypeError(
      `coldBackfillWorkerCount must be null or between 1 and ${MAXIMUM_COLD_BACKFILL_WORKERS}`,
    );
  }
  if (typeof coldRebuildIfMissing !== "boolean") {
    throw new TypeError("coldRebuildIfMissing must be a boolean");
  }
  if (onDiscoveryProgress !== null && typeof onDiscoveryProgress !== "function") {
    throw new TypeError("onDiscoveryProgress must be a function or null");
  }
  validateLocalUnifiedIndexAttemptToken(attemptToken);
  const startedAt = performance.now();
  const resolvedIndexFile = resolve(indexFile);
  const existingIndexMetadata = await assertSafeLocalUnifiedIndexTarget(
    resolvedIndexFile,
    {
      allowMissing: true,
    },
  );
  let coldRebuildReason = process.platform !== "win32"
      && existingIndexMetadata === null
      && coldRebuildIfMissing
    ? "missing_index"
    : null;
  // Inspect only the SQLite header/meta needed to identify a pre-current index.
  // The normal reader intentionally rejects old source-identity contracts;
  // this narrow preflight must detect them before a device salt is created or
  // a writable clone can retain old rollout-key facts beside current
  // rollout-id/snapshot facts.
  // Live pass-through epoch evidence: an absent index has none; a present one
  // is read below from the same raw handle. The evidence reader never throws,
  // so the preflight's error mapping is unchanged.
  let modelTokenEpochLive = Object.freeze({ state: "absent" });
  if (existingIndexMetadata !== null) {
    let raw;
    try {
      raw = new DatabaseSync(resolvedIndexFile, {
        readOnly: true,
        timeout: 5_000,
      });
      const userVersion = Number(raw.prepare(
        "PRAGMA user_version",
      ).get()?.user_version);
      // Prove this is a known current or migratable TiboTattle index before
      // readOrCreateDeviceSalt can mutate the identity domain. Merely checking
      // for N+1 metadata is insufficient: an unrelated SQLite file has no
      // compatibility metadata and would otherwise pass this preflight.
      assertKnownLocalUnifiedIndexIdentity(raw);
      modelTokenEpochLive = readLocalUnifiedIndexModelTokenEpochEvidence(raw);
      if (userVersion < MINIMUM_ADDITIVE_INDEX_MIGRATION_USER_VERSION) {
        coldRebuildReason = "source_identity_changed";
      }
    } catch (error) {
      if (error?.code === "local_unified_index_schema_newer"
          || error?.code === "local_unified_index_schema_invalid") {
        throw error;
      }
      throw fixedError("local_unified_index_schema_invalid");
    } finally {
      raw?.close();
    }
  }
  await removeAbandonedLocalUnifiedIndexStages(resolvedIndexFile, {
    activeAttemptToken: attemptToken,
  });
  const resolvedSecretFile = secretFile
    ?? defaultLocalUnifiedIndexSecretPath(resolvedIndexFile);
  const deviceSalt = await readOrCreateDeviceSalt(resolvedSecretFile);
  const modelTokenEpochFile = defaultLocalUnifiedIndexModelTokenEpochPath(
    resolvedSecretFile,
  );
  const modelTokenEpochPlan = planLocalUnifiedIndexModelTokenEpoch({
    file: await inspectLocalUnifiedIndexModelTokenEpochFileForWrite(modelTokenEpochFile),
    live: modelTokenEpochLive,
  });
  // The zero-work return publishes nothing, so it may be taken only when the
  // plan needs no meta write: nothing to mint, and either nothing to stamp or
  // the live meta already holds the carried value. Otherwise the staged path
  // stamps or mints (the preflight is an optimization, never a gate).
  const modelTokenEpochSettled = modelTokenEpochPlan.mint === false
    && (modelTokenEpochPlan.stamp === null
      || modelTokenEpochLive.meta?.state === "valid");
  const publishDiscoveryProgress = onDiscoveryProgress === null ? null : async (counts) => {
    await onDiscoveryProgress({
      kind: "unified_index",
      status: "scanning",
      phase: "rollout_discovery",
      filesDiscovered: counts.filesDiscovered,
      filesSelected: counts.filesDiscovered,
      filesProcessed: counts.filesProcessed,
      recordsWritten: 0,
    });
  };
  const infos = await discoverCodexRolloutInfos({
    codexHome,
    startAt,
    endAt,
    signal,
    discoveryLimits,
    onDiscoveryProgress: publishDiscoveryProgress,
  });
  const discovery = codexRolloutDiscoveryReceipt(infos);
  const discoveredAt = performance.now();
  const sourceBytes = discovery.discoveredSourceBytes;
  // Read-only preflight avoids cloning/publishing when every current source
  // is byte-for-byte unchanged. A same-size mtime change is deliberately a
  // rescan (classifySource's conservative race policy), so this reads no
  // rollout body bytes and still catches replacement files.
  if (!signal?.aborted && coldRebuildReason === null) {
    let unchangedDatabase = null;
    try {
      unchangedDatabase = openLocalUnifiedIndex(resolvedIndexFile, { readOnly: true });
      const schema = unchangedDatabase.prepare(
        "SELECT value FROM meta WHERE key = 'schema_version'",
      ).get()?.value;
      const userVersion = Number(
        unchangedDatabase.prepare("PRAGMA user_version").get()?.user_version,
      );
      if (schema !== LOCAL_UNIFIED_INDEX_SCHEMA_VERSION
          || userVersion !== LOCAL_UNIFIED_INDEX_USER_VERSION) {
        coldRebuildReason = "legacy_schema";
      }
      const storedContract = unchangedDatabase.prepare(
        "SELECT value FROM meta WHERE key = 'contract_version'",
      ).get()?.value;
      if (coldRebuildReason === null && storedContract !== contractVersion) {
        coldRebuildReason = "contract_changed";
      }
      const storedSourceIdentity = unchangedDatabase.prepare(
        "SELECT value FROM meta WHERE key = 'source_identity_version'",
      ).get()?.value;
      if (coldRebuildReason === null
          && storedSourceIdentity !== LOCAL_UNIFIED_INDEX_SOURCE_IDENTITY_VERSION) {
        coldRebuildReason = "source_identity_changed";
      }
      const storedQuarantineFingerprint = unchangedDatabase.prepare(
        "SELECT value FROM meta WHERE key = 'rollout_quarantine_fingerprint'",
      ).get()?.value;
      const quarantineSetUnchanged = storedQuarantineFingerprint
        === discovery.quarantineFingerprint;
      if (coldRebuildReason === null
          && schema === LOCAL_UNIFIED_INDEX_SCHEMA_VERSION
          && storedContract === contractVersion) {
        const cursors = loadCursors(unchangedDatabase);
        const descriptor = readUnifiedIndexGenerationDescriptor(
          unchangedDatabase,
        );
        const discoveryQuarantineKeys = new Set(discovery.quarantined.map((info) => (
          sourceLocal(
            deviceSalt,
            sourceIdentityForInfo(info),
          ).toString("hex")
        )));
        // A runtime quarantine remains an honest historical gap even if Codex
        // later rotates the damaged file away. The cursor is the durable,
        // content-free receipt for that gap; discovery-only quarantines are
        // counted by the discovery receipt instead and must not be doubled.
        const runtimeQuarantines = [...cursors.entries()]
          .filter(([sourceHex, cursor]) => (
            typeof cursor?.quarantine_code === "string"
              && !discoveryQuarantineKeys.has(sourceHex)
          ))
          .map(([sourceHex, cursor]) => ({ sourceHex, cursor }));
        const runtimeSkippedBytes = runtimeQuarantines.reduce(
          (sum, entry) => sum + Number(entry.cursor.size_bytes ?? 0),
          0,
        );
        const expectedSkippedThreads = new Set(discovery.quarantined.map((info) => (
          sessionLocal(
            deviceSalt,
            info.threadId ?? info.lineage?.sessionId ?? info.rolloutKey,
          ).toString("hex")
        )));
        for (const { cursor } of runtimeQuarantines) {
          if (cursor.session_local !== null) {
            expectedSkippedThreads.add(
              Buffer.from(cursor.session_local).toString("hex"),
            );
          }
        }
        const expectedSkippedSourceCount = discovery.skippedSourceCount
          + runtimeQuarantines.length;
        const expectedSkippedSourceBytes = discovery.skippedSourceBytes
          + runtimeSkippedBytes;
        const expectedSkippedThreadCount = expectedSkippedThreads.size;
        const expectedPartial = descriptor?.status === "partial"
          && descriptor.blockReason === "codex_rollout_sources_quarantined"
          && descriptor.skippedSourceCount === expectedSkippedSourceCount
          && descriptor.skippedSourceBytes === expectedSkippedSourceBytes
          && descriptor.skippedThreadCount === expectedSkippedThreadCount;
        const expectedToolPartial = descriptor?.status === "partial"
          && descriptor.blockReason === "tool_provenance_incomplete"
          && descriptor.skippedSourceCount === expectedSkippedSourceCount
          && descriptor.skippedSourceBytes === expectedSkippedSourceBytes
          && descriptor.skippedThreadCount === expectedSkippedThreadCount
          && descriptor.toolProvenanceComplete === false;
        // A previously published terminal partial remains a trustworthy base
        // for an incremental healing pass even when the current corpus no
        // longer has the same gap. The expected* forms above are deliberately
        // stricter: only an exact current match may take the zero-work return.
        const terminalQuarantinePartial = descriptor?.status === "partial"
          && descriptor.blockReason === "codex_rollout_sources_quarantined"
          && descriptor.skippedSourceCount > 0;
        const terminalToolPartial = descriptor?.status === "partial"
          && descriptor.blockReason === "tool_provenance_incomplete"
          && descriptor.toolProvenanceComplete === false;
        const supportedPreviousStatus = (descriptor?.status === "complete"
            && descriptor.blockReason === null)
          || terminalQuarantinePartial
          || terminalToolPartial;
        if (descriptor !== null && (
          !supportedPreviousStatus
          || descriptor.discoveryComplete !== true
          || descriptor.diagnosticsComplete !== true
          || descriptor.usageProvenanceComplete !== true
          || descriptor.sourceOrderComplete !== true
          || descriptor.quotaProvenanceComplete !== true
          || (descriptor.status === "complete"
            && descriptor.toolProvenanceComplete !== true)
        )) {
          coldRebuildReason = "incomplete_generation";
        }
        if (coldRebuildReason === null && descriptor !== null) {
          const unattestedSources = Number(unchangedDatabase.prepare(`
            SELECT (
              (SELECT COUNT(*) FROM source_cursor sc
               WHERE NOT EXISTS (
                 SELECT 1 FROM generation_source gs
                 WHERE gs.generation_id = ?
                   AND gs.source_local = sc.source_local))
              +
              (SELECT COUNT(*) FROM usage_event u
               WHERE u.source_local IS NOT NULL AND NOT EXISTS (
                 SELECT 1 FROM generation_source gs
                 WHERE gs.generation_id = ?
                   AND gs.source_local = u.source_local))
              +
              (SELECT COUNT(*) FROM quota_occurrence q
               WHERE NOT EXISTS (
                 SELECT 1 FROM generation_source gs
                 WHERE gs.generation_id = ?
                   AND gs.source_local = q.source_local))
              +
              (SELECT COUNT(*) FROM usage_event u
               WHERE u.source_local IS NOT NULL AND NOT EXISTS (
                 SELECT 1 FROM source_cursor sc
                 WHERE sc.source_local = u.source_local))
              +
              (SELECT COUNT(*) FROM quota_occurrence q
               WHERE NOT EXISTS (
                 SELECT 1 FROM source_cursor sc
                 WHERE sc.source_local = q.source_local))
            ) AS count`).get(
            descriptor.id,
            descriptor.id,
            descriptor.id,
          )?.count ?? 0);
          if (unattestedSources > 0) {
            coldRebuildReason = "source_attestation_incomplete";
          }
        }
        const generationAuthoritative = (descriptor?.status === "complete"
            || expectedPartial || expectedToolPartial)
          && descriptor.discoveryComplete === true
          && descriptor.diagnosticsComplete === true
          && descriptor.usageProvenanceComplete === true
          && descriptor.sourceOrderComplete === true
          && descriptor.quotaProvenanceComplete === true
          && (descriptor.status !== "complete"
            || descriptor.toolProvenanceComplete === true);
        const sourceSetUnchanged = descriptor?.discoveredSourceCount
            === discovery.discoveredSourceCount
          && descriptor?.discoveredSourceBytes === sourceBytes;
        const sourceClassifications = infos.map((info) => {
          const cursor = cursors.get(
            sourceLocal(
              deviceSalt,
              sourceIdentityForInfo(info),
            ).toString("hex"),
          );
          return {
            cursor,
            classification: classifySource(
              info,
              cursor,
              LOCAL_UNIFIED_INDEX_PARSER_VERSION,
            ),
          };
        });
        const unchanged = coldRebuildReason === null
          && modelTokenEpochSettled
          && generationAuthoritative
          && sourceSetUnchanged
          && quarantineSetUnchanged
          && sourceClassifications.every(({ classification }) => (
            ["skip", "quarantined"].includes(classification.mode)
          ));
        if (unchanged) {
          const totalBoundaryLinks = Number(
            unchangedDatabase.prepare(
              "SELECT COUNT(*) AS count FROM usage_event_boundary",
            ).get()?.count ?? 0,
          );
          unchangedDatabase.close();
          await pruneObsoleteIncrementalCheckpoint(resolvedIndexFile, deviceSalt);
          // Restore a missing durable copy from the published value before
          // returning. Non-fatal; the result shape is unchanged.
          await restoreLocalUnifiedIndexModelTokenEpochFile(
            modelTokenEpochPlan,
            modelTokenEpochFile,
            modelTokenEpochPlan.stamp,
          );
          return {
            status: "ingested",
            unchanged: true,
            indexFile: resolvedIndexFile,
            generation: descriptor,
            generationDescriptor: descriptor,
            sources: discovery.discoveredSourceCount,
            sourceBytes,
            skippedSourceCount: descriptor.skippedSourceCount,
            skippedSourceBytes: descriptor.skippedSourceBytes,
            skippedThreadCount: descriptor.skippedThreadCount,
            quarantineReasonCounts: Object.fromEntries(
              Object.entries(descriptor.issueCounts).map(([code, counts]) => (
                [code, counts.threadCount]
              )),
            ),
            sourcesSkipped: infos.length,
            sourcesTouched: 0,
            sourcesResumed: 0,
            sourcesRescanned: 0,
            sourcesReparsedForParserVersion: 0,
            usageRowsDeletedForReparse: 0,
            sourcesScanned: 0,
            bytesScanned: 0,
            insertedUsageEvents: 0,
            insertedBoundaryLinks: 0,
            totalUsageEvents: descriptor.usageEvents ?? 0,
            totalBoundaryLinks,
            quotaOccurrences: descriptor.quotaOccurrences ?? 0,
            discoveryWallMs: discoveredAt - startedAt,
            scanWallMs: 0,
            wallMs: performance.now() - startedAt,
            peakRssBytes: process.memoryUsage.rss(),
          };
        }
      }
    } catch {
      // The normal staged path handles missing/legacy indexes and any cursor
      // shape mismatch. Preflight is an optimization, never a gate.
    } finally {
      if (unchangedDatabase?.isOpen) unchangedDatabase.close();
    }
  }
  if (coldRebuildReason !== null) {
    const releaseLock = acquireLocalUnifiedIndexCheckpointLock(resolvedIndexFile);
    try {
      const checkedLive = await assertSafeLocalUnifiedIndexTarget(resolvedIndexFile);
      if (checkpointBaseIdentity(existingIndexMetadata) !== checkpointBaseIdentity(checkedLive)) {
        throw fixedError("local_unified_index_checkpoint_base_changed");
      }
      const parallelBackfillRequested = coldBackfillWorkerCount !== null
        || sourceBytes >= MINIMUM_AUTOMATIC_PARALLEL_BACKFILL_BYTES;
      const workerCount = parallelBackfillRequested
        ? coldBackfillWorkerCount ?? defaultRebuildWorkerCount()
        : 1;
      const rebuilt = await rebuildLocalUnifiedIndex({
        codexHome,
        indexFile: resolvedIndexFile,
        secretFile: secretFile
          ?? defaultLocalUnifiedIndexSecretPath(resolvedIndexFile),
        startAt,
        endAt,
        contractVersion,
        workerCount,
        commitRows,
        maximumLineBytes,
        attemptToken,
        signal,
        onProgress,
        onDiscoveryProgress: publishDiscoveryProgress,
        discoveryLimits,
      });
      await pruneObsoleteIncrementalCheckpoint(resolvedIndexFile, deviceSalt, { lockHeld: true });
      return {
        ...rebuilt,
        status: "ingested",
        unchanged: false,
        rebuilt: true,
        rebuildReason: coldRebuildReason,
        sourcesSkipped: 0,
        sourcesTouched: 0,
        sourcesResumed: 0,
        sourcesRescanned: rebuilt.sourcesScanned,
        sourcesReparsedForParserVersion: 0,
        usageRowsDeletedForReparse: 0,
        quotaOccurrenceRowsDeletedForRescan: 0,
        insertedUsageEvents: rebuilt.usageEvents,
        insertedBoundaryLinks: rebuilt.boundaryLinks ?? 0,
        totalUsageEvents: rebuilt.usageEvents,
        totalBoundaryLinks: rebuilt.boundaryLinks ?? 0,
      };
    } finally {
      releaseLock();
    }
  }
  // Keep one private SQLite stage beside the publication. The stage itself is
  // the checkpoint: its source cursors and facts commit together, while the
  // live index remains the last complete generation until final publication.
  const stageFile = `${resolvedIndexFile}.incremental-checkpoint`;
  const components = lineageComponents(infos, { groupThreadMembers: true });
  const quarantined = discovery.quarantined.toSorted((left, right) => (
    left.rolloutKey.localeCompare(right.rolloutKey) || left.path.localeCompare(right.path)
  ));
  const releaseLock = acquireLocalUnifiedIndexCheckpointLock(resolvedIndexFile);
  let database = null;
  let writer = null;
  let checkpointResume = null;
  let copiedBase = null;
  let checkpointInitialized = false;
  let publicationFile = null;
  let publicationMetadata = null;
  let publicationDatabase = null;
  try {
    const liveMetadata = await assertSafeLocalUnifiedIndexTarget(
      resolvedIndexFile,
      { allowMissing: true },
    );
    const liveExists = liveMetadata !== null;
    const baseIdentity = checkpointBaseIdentity(liveMetadata);
    const publishedOrdinals = new Map();
    const expectedBaseGeneration = liveExists
      ? readPublishedGeneration(resolvedIndexFile, publishedOrdinals) : null;
    // A staged cursor may belong to a later component that completed first.
    // Plan against the published base so retry uses uninterrupted discovery
    // order, including when a newly discovered source sorts ahead of it.
    const sourceOrdinals = planIncrementalSourceOrdinals(
      deviceSalt, publishedOrdinals, infos, quarantined,
    );
    const componentKeys = new Map(components.map((component) => [
      component,
      CHECKPOINT_COMPONENT_PREFIX + checkpointDigest(
        deviceSalt, "component", null, component.members, sourceOrdinals,
      ),
    ]));
    const baseKey = incrementalCheckpointBaseKey(deviceSalt, liveMetadata, expectedBaseGeneration);
    const context = checkpointDigest(deviceSalt, "context", [
      expectedBaseGeneration,
      baseIdentity,
      LOCAL_UNIFIED_INDEX_PARSER_VERSION,
      LOCAL_UNIFIED_INDEX_SCHEMA_VERSION,
      LOCAL_UNIFIED_INDEX_USER_VERSION,
      LOCAL_UNIFIED_INDEX_SOURCE_IDENTITY_VERSION,
      contractVersion,
      startAt,
      endAt,
      maximumLineBytes === undefined,
      maximumLineBytes ?? null,
    ], quarantined);
    const candidate = localUnifiedIndexStageFile(resolvedIndexFile, "incremental", attemptToken);
    const stageMetadata = await assertSafeLocalUnifiedIndexTarget(stageFile);
    if (stageMetadata !== null && stageMetadata.size > 0) {
      try {
        database = await openLocalUnifiedIndexCheckpoint(stageFile, candidate);
        checkpointResume = readIncrementalCheckpoint(database, {
          baseGeneration: expectedBaseGeneration,
          baseKey,
          contractVersion,
          context,
          componentKeys: new Set(componentKeys.values()),
        });
      } catch (error) {
        if (error?.code !== "local_unified_index_checkpoint_corrupt") throw error;
      }
    }
    if (checkpointResume === null) {
      if (database?.isOpen) database.close();
      // Also clears a leftover journal after a crash between discarding a
      // checkpoint and removing its journal. Never replay it into a fresh clone.
      await removeLocalUnifiedIndexCheckpoint(stageFile, stageMetadata);
      if (liveExists) {
        await copyIndexExclusively(resolvedIndexFile, stageFile);
        copiedBase = await assertSafeLocalUnifiedIndexTarget(stageFile, { allowMissing: false });
      }
      database = openLocalUnifiedIndex(stageFile, { create: !liveExists });
    }
    const previousGenerationValue = database.prepare(
      "SELECT value FROM meta WHERE key = 'current_generation_id'",
    ).get()?.value;
    const previousGenerationId = previousGenerationValue === undefined
      ? null
      : Number(previousGenerationValue);
    let generation;
    if (checkpointResume !== null) {
      generation = beginUnifiedIndexCheckpointRun(database, {
        generationId: checkpointResume.generationId,
        parserVersion: LOCAL_UNIFIED_INDEX_PARSER_VERSION,
        contractVersion,
      });
    } else {
      recoverUnifiedIndexGenerations(database);
      generation = beginUnifiedIndexGeneration(database, {
        contractVersion,
        discoveredSourceCount: discovery.discoveredSourceCount,
        discoveredSourceBytes: sourceBytes,
      });
    }
    const cursors = loadCursors(database);
    const selectLineageSnapshot = database.prepare(`
      SELECT 1 AS present FROM lineage_snapshot
      WHERE session_local = ? AND snapshot_local = ? LIMIT 1`);
    writer = createUnifiedIndexWriter(database, {
      commitRows,
      manualCommit: true,
      contractVersion,
      generationId: generation.generationId,
      parserVersionId: generation.parserVersionId,
      ingestRunId: generation.ingestRunId,
    });
    const completed = checkpointResume?.completed ?? new Set();
    const reusedComponents = [];
    if (checkpointResume === null) {
      writer.writeMeta(CHECKPOINT_CONTEXT_KEY, context);
      writer.writeMeta(CHECKPOINT_BASE_KEY, baseKey);
      writer.flush();
    }
    checkpointInitialized = true;
    const accountScopeId = writer.internAccountScope({
      status: "unavailable",
      reason: "missing_account",
      planType: null,
      scopeLocal: null,
    });
    const sink = createEventSink({
      writer,
      deviceSalt,
      accountScopeId,
      generationId: generation.generationId,
      onCounts: null,
    });
    const countSourceBoundaries = database.prepare(`
      SELECT COUNT(*) AS count
      FROM usage_event_boundary boundary
      JOIN usage_event event
        ON event.event_key = boundary.current_event_key
      WHERE event.source_local = ?`);

    const diagnostics = {
      sources: discovery.discoveredSourceCount,
      skippedSourceCount: discovery.skippedSourceCount,
      skippedSourceBytes: discovery.skippedSourceBytes,
      skippedThreadCount: discovery.skippedThreadCount,
      quarantineReasonCounts: { ...discovery.reasonCounts },
      sourcesSkipped: 0,
      sourcesTouched: 0,
      sourcesResumed: 0,
      sourcesRescanned: 0,
      sourcesReparsedForParserVersion: 0,
      usageRowsDeletedForReparse: 0,
      boundaryRowsDeletedForReparse: 0,
      usageRowsDeletedForSourceRescan: 0,
      boundaryRowsDeletedForSourceRescan: 0,
      quotaOccurrenceRowsDeletedForRescan: 0,
      sourcesScanned: 0,
      bytesScanned: 0,
      relevantLines: 0,
      malformedLines: 0,
      partialLines: 0,
      salvagedRecords: 0,
      compactionEvents: 0,
      oversizedLines: 0,
      forkReplayEventsSkipped: 0,
      unattributedForkReplayEventsSkipped: 0,
      cumulativeCounterRegressions: 0,
      lineageSnapshotLookups: 0,
      peakRetainedSnapshotKeys: 0,
    };
    function observeOutcome(outcome, {
      resuming,
      startOffset,
      retainedSnapshotKeys,
    }) {
      diagnostics[resuming ? "sourcesResumed" : "sourcesRescanned"] += 1;
      diagnostics.sourcesScanned += 1;
      diagnostics.bytesScanned += Math.max(
        0,
        Number(outcome.read.nextOffset ?? 0) - startOffset,
      );
      diagnostics.relevantLines += outcome.diagnostics.relevantLines;
      diagnostics.malformedLines += outcome.diagnostics.malformedLines;
      diagnostics.partialLines += outcome.diagnostics.partialLines;
      diagnostics.salvagedRecords += outcome.diagnostics.salvagedRecords;
      diagnostics.compactionEvents += outcome.diagnostics.compactionEvents;
      diagnostics.oversizedLines += outcome.read.oversizedLines;
      diagnostics.forkReplayEventsSkipped
        += outcome.diagnostics.forkReplayEventsSkipped;
      diagnostics.unattributedForkReplayEventsSkipped
        += outcome.diagnostics.unattributedForkReplayEventsSkipped;
      diagnostics.cumulativeCounterRegressions
        += outcome.diagnostics.cumulativeCounterRegressions;
      diagnostics.peakRetainedSnapshotKeys = Math.max(
        diagnostics.peakRetainedSnapshotKeys,
        retainedSnapshotKeys,
      );
    }
    // A resumed checkpoint and unchanged or quarantined sources are already
    // accounted for even when this attempt did not scan their bytes. Keep
    // that distinction out of the scan diagnostics used for accounting.
    let sourcesProcessed = discovery.quarantined.length;
    let lastReportedSources = sourcesProcessed;
    let lastProgressAt = performance.now();
    async function reportProgress() {
      lastReportedSources = sourcesProcessed;
      lastProgressAt = performance.now();
      await onProgress?.({
        ...diagnostics,
        sourcesProcessed,
        usageEvents: sink.counts.usageEvents,
      });
    }
    async function reportProgressIfDue(force = false) {
      if (onProgress !== null && (force
          || sourcesProcessed - lastReportedSources >= 128
          || performance.now() - lastProgressAt >= 1_000)) {
        await reportProgress();
      }
    }
    async function completeSource(force = false) {
      sourcesProcessed += 1;
      await reportProgressIfDue(force);
    }

    const logicalHeads = resolveLogicalRolloutHeads(infos);
    const sessionLocals = new Map();
    const localForSession = (sessionId) => {
      let cached = sessionLocals.get(sessionId);
      if (cached === undefined) {
        cached = sessionLocal(deviceSalt, sessionId);
        // The raw session UUID travels in v1.0 contribution records (owner
        // decision). The writer refuses anything that is not UUID-shaped, so
        // a rollout-key fallback id is never recorded.
        writer.recordSessionIdentity(cached, sessionId);
        sessionLocals.set(sessionId, cached);
      }
      return cached;
    };
    // Final carried state for sources scanned in THIS pass, keyed by session
    // id, so a child seeds from the selected head's freshest values. Retired
    // physical generations still emit facts but cannot replace that authority.
    const finalBySessionId = new Map();
    const currentSourceKeys = new Set([...infos, ...discovery.quarantined].map((info) => (
      sourceLocal(deviceSalt, sourceIdentityForInfo(info)).toString("hex")
    )));
    const previousRetainedSource = previousGenerationId === null
      ? null
      : database.prepare(`
        SELECT source_ordinal, session_local, surface_id, status,
               discovered_size_bytes, scanned_bytes, mtime_ms,
               diagnostics_complete
        FROM generation_source
        WHERE generation_id = ? AND source_local = ?`);
    const retainedRuntimeQuarantines = [];
    for (const [sourceHex, cursor] of cursors) {
      if (currentSourceKeys.has(sourceHex) || previousRetainedSource === null) {
        continue;
      }
      const sourceKey = Buffer.from(sourceHex, "hex");
      const retained = previousRetainedSource.get(previousGenerationId, sourceKey);
      if (retained === undefined) continue;
      const runtimeQuarantine = typeof cursor.quarantine_code === "string";
      writer.copySourceDiagnostics(sourceKey, previousGenerationId);
      if (cursor.parser_version !== LOCAL_UNIFIED_INDEX_PARSER_VERSION
          && cursor.parser_version !== "unified-rollout-typed-v23"
          && cursor.parser_version !== "unified-rollout-typed-v22"
          && cursor.parser_version !== "unified-rollout-typed-v21") {
        // v21 through v24 have the same typed-tool semantics. For older
        // versions, retain usage and quota facts and mark the tool history
        // gap. Any previously recorded gap was copied above.
        writer.writeSourceDiagnostics(sourceKey, {
          toolSourceHistoryUnavailable: 1,
        });
      }
      if (!runtimeQuarantine) writer.rebindToolFactsForSource(sourceKey);
      writer.writeGenerationSource({
        sourceLocal: sourceKey,
        sourceOrdinal: Number(retained.source_ordinal),
        sessionLocal: retained.session_local === null
          ? cursor.session_local
          : Buffer.from(retained.session_local),
        surfaceId: Number(retained.surface_id),
        status: runtimeQuarantine ? "failed" : "skipped",
        discoveredSizeBytes: Number(retained.discovered_size_bytes),
        scannedBytes: Number(retained.scanned_bytes),
        mtimeMs: Number(retained.mtime_ms),
        diagnosticsComplete: Number(retained.diagnostics_complete) === 1,
      });
      if (runtimeQuarantine) {
        retainedRuntimeQuarantines.push({ sourceHex, sourceKey, cursor, retained });
      }
    }

    const issueTotals = new Map();
    const issueGroups = new Map();
    const issueThreadCounts = new Map();
    const skippedThreadLocals = new Set();
    for (const info of discovery.quarantined) {
      const sessionId = info.threadId
        ?? info.lineage?.sessionId
        ?? info.rolloutKey;
      const sessionKey = localForSession(sessionId);
      const factSourceKey = sourceLocal(
        deviceSalt,
        sourceIdentityForInfo(info),
      );
      // Discovery diagnostics count physical representations. Keep their
      // failed generation rows distinct even when two filenames claim the same
      // immutable rollout id; rollback below targets the shared fact identity.
      const sourceKey = sourceLocal(
        deviceSalt,
        sourceRepresentationIdentityForInfo(info),
      );
      const surface = surfaceRow(info.lineage?.surfaceClassification);
      // This logical source may have been accepted by the previous generation
      // and become discovery-invalid only now (for example, after a divergent
      // duplicate appeared). Remove its old facts and cursor before attesting
      // the failed source so stale accounting can never survive quarantine.
      const priorCursor = cursors.get(factSourceKey.toString("hex"));
      // Cleanup must trust the identity attested by the prior cursor, not the
      // ID in the newly damaged metadata. Otherwise an in-place identity
      // mismatch can leave the former thread's replay snapshots behind (or
      // delete derived state belonging to the newly claimed thread).
      const priorSessionKey = priorCursor?.session_local === null
          || priorCursor?.session_local === undefined
        ? null
        : Buffer.from(priorCursor.session_local);
      writer.deleteSourceFacts(factSourceKey, priorSessionKey);
      sink.discardSource({ sourceLocal: factSourceKey });
      writer.writeGenerationSource({
        sourceLocal: sourceKey,
        sourceOrdinal: sourceOrdinals.get(info),
        sessionLocal: sessionKey,
        surfaceId: writer.internSurface(surface),
        status: "failed",
        discoveredSizeBytes: Number(info.size ?? 0),
        scannedBytes: 0,
        mtimeMs: Math.floor(Number(info.mtimeMs ?? 0)),
        diagnosticsComplete: true,
      });
      const totals = issueTotals.get(info.quarantineReason) ?? {
        sourceCount: 0,
        sourceBytes: 0,
      };
      totals.sourceCount += 1;
      totals.sourceBytes += Number(info.size ?? 0);
      issueTotals.set(info.quarantineReason, totals);
      const groupKey = `${sessionKey.toString("hex")}\0${info.quarantineReason}`;
      skippedThreadLocals.add(sessionKey.toString("hex"));
      const newGroup = !issueGroups.has(groupKey);
      const group = issueGroups.get(groupKey) ?? {
        groupLocal: sessionKey,
        code: info.quarantineReason,
        sourceCount: 0,
        sourceBytes: 0,
      };
      group.sourceCount += 1;
      group.sourceBytes += Number(info.size ?? 0);
      issueGroups.set(groupKey, group);
      if (newGroup) {
        issueThreadCounts.set(
          info.quarantineReason,
          (issueThreadCounts.get(info.quarantineReason) ?? 0) + 1,
        );
      }
    }
    for (const [code, totals] of issueTotals) {
      writer.writeGenerationIssue(code, {
        ...totals,
        threadCount: issueThreadCounts.get(code) ?? 0,
      });
    }
    for (const group of issueGroups.values()) {
      writer.writeGenerationIssueGroup(group.groupLocal, group.code, group);
    }

    function recordRuntimeIssue(info, code, state) {
      const totals = issueTotals.get(code) ?? { sourceCount: 0, sourceBytes: 0 };
      totals.sourceCount += 1;
      totals.sourceBytes += Number(info.size ?? 0);
      issueTotals.set(code, totals);
      const sessionHex = state.sessionLocal.toString("hex");
      const groupKey = `${sessionHex}\0${code}`;
      const newGroup = !issueGroups.has(groupKey);
      skippedThreadLocals.add(sessionHex);
      const group = issueGroups.get(groupKey) ?? {
        groupLocal: state.sessionLocal,
        code,
        sourceCount: 0,
        sourceBytes: 0,
      };
      group.sourceCount += 1;
      group.sourceBytes += Number(info.size ?? 0);
      issueGroups.set(groupKey, group);
      if (newGroup) {
        issueThreadCounts.set(code, (issueThreadCounts.get(code) ?? 0) + 1);
      }
      writer.writeGenerationIssue(code, {
        ...totals,
        threadCount: issueThreadCounts.get(code) ?? 0,
      });
      writer.writeGenerationIssueGroup(group.groupLocal, code, group);
      diagnostics.skippedSourceCount += 1;
      diagnostics.skippedSourceBytes += Number(info.size ?? 0);
      diagnostics.skippedThreadCount = skippedThreadLocals.size;
      if (newGroup) {
        diagnostics.quarantineReasonCounts[code]
          = (diagnostics.quarantineReasonCounts[code] ?? 0) + 1;
      }
    }

    const invalidRolloutIds = new Set();
    const invalidSessionIds = new Set();
    const invalidSourceLocals = new Set();
    const invalidSessionLocals = new Set();
    function dependencyUnavailable(info) {
      const baseId = info.lineage?.historyBase?.rolloutId ?? null;
      if (baseId !== null && (invalidRolloutIds.has(baseId)
          || invalidSourceLocals.has(
            sourceLocal(deviceSalt, baseId).toString("hex"),
          ))) return true;
      const parentId = info.lineage?.parentId ?? null;
      return info.lineage?.isInlineFork === true
        && parentId !== null
        && (invalidSessionIds.has(parentId)
          || invalidSessionLocals.has(
            localForSession(parentId).toString("hex"),
          ));
    }
    function markUnavailable(info) {
      if (typeof info.rolloutId === "string") {
        invalidRolloutIds.add(info.rolloutId);
        invalidSourceLocals.add(
          sourceLocal(deviceSalt, info.rolloutId).toString("hex"),
        );
      }
      if (typeof info.lineage?.sessionId === "string") {
        invalidSessionIds.add(info.lineage.sessionId);
        invalidSessionLocals.add(
          localForSession(info.lineage.sessionId).toString("hex"),
        );
      }
    }
    for (const retained of retainedRuntimeQuarantines) {
      const sessionKey = retained.cursor.session_local === null
        ? retained.retained.session_local
        : Buffer.from(retained.cursor.session_local);
      if (sessionKey === null) continue;
      const state = { sessionLocal: Buffer.from(sessionKey) };
      recordRuntimeIssue(
        { size: Number(retained.cursor.size_bytes ?? 0) },
        retained.cursor.quarantine_code,
        state,
      );
      invalidSourceLocals.add(retained.sourceHex);
      invalidSessionLocals.add(state.sessionLocal.toString("hex"));
    }

    const deleteUsageForSource = database.prepare(
      "DELETE FROM usage_event WHERE source_local = ?",
    );
    const affectedQuotaForSource = database.prepare(`
      SELECT DISTINCT canonical_observation_id AS id
      FROM quota_occurrence WHERE source_local = ?`);
    const deleteQuotaForSource = database.prepare(
      "DELETE FROM quota_occurrence WHERE source_local = ?",
    );
    const replacementQuota = database.prepare(`
      SELECT plan_type, used_percent, resets_at_ms, duration_mins
      FROM quota_occurrence WHERE canonical_observation_id = ?
      ORDER BY used_percent DESC, COALESCE(resets_at_ms, -1) DESC, id ASC
      LIMIT 1`);
    const updateCanonicalQuota = database.prepare(`
      UPDATE quota_observation SET plan_type = ?, used_percent = ?,
        resets_at_ms = ?, duration_mins = ? WHERE id = ?`);
    const deleteOrphanQuota = database.prepare(`
      DELETE FROM quota_observation WHERE id = ?
        AND NOT EXISTS (
          SELECT 1 FROM quota_occurrence WHERE canonical_observation_id = ?)
        AND NOT EXISTS (
          SELECT 1 FROM usage_event WHERE quota_observation_id = ?)`);
    const deleteLineageSnapshots = database.prepare(
      "DELETE FROM lineage_snapshot WHERE session_local = ?",
    );
    const deleteToolCounts = database.prepare(
      "DELETE FROM tool_class_count WHERE session_local = ?",
    );
    const deleteToolFactsForSource = database.prepare(
      "DELETE FROM tool_class_fact WHERE source_local = ?",
    );
    const resetSessions = new Set();

    function replaceSourceFacts(sourceKey, sessionKey, { parserReparse }) {
      const deletedBoundaries = Number(
        countSourceBoundaries.get(sourceKey)?.count ?? 0,
      );
      const affectedQuotaIds = affectedQuotaForSource.all(sourceKey)
        .map((row) => Number(row.id));
      const deletedUsage = Number(
        deleteUsageForSource.run(sourceKey).changes ?? 0,
      );
      diagnostics.quotaOccurrenceRowsDeletedForRescan += Number(
        deleteQuotaForSource.run(sourceKey).changes ?? 0,
      );
      deleteToolFactsForSource.run(sourceKey);
      for (const quotaId of affectedQuotaIds) {
        const replacement = replacementQuota.get(quotaId);
        if (replacement === undefined) {
          deleteOrphanQuota.run(quotaId, quotaId, quotaId);
        } else {
          updateCanonicalQuota.run(
            replacement.plan_type,
            replacement.used_percent,
            replacement.resets_at_ms,
            replacement.duration_mins,
            quotaId,
          );
        }
      }
      if (parserReparse) {
        diagnostics.sourcesReparsedForParserVersion += 1;
        diagnostics.usageRowsDeletedForReparse += deletedUsage;
        diagnostics.boundaryRowsDeletedForReparse += deletedBoundaries;
      } else {
        diagnostics.usageRowsDeletedForSourceRescan += deletedUsage;
        diagnostics.boundaryRowsDeletedForSourceRescan += deletedBoundaries;
      }
      const sessionHex = sessionKey.toString("hex");
      if (!resetSessions.has(sessionHex)) {
        resetSessions.add(sessionHex);
        deleteLineageSnapshots.run(sessionKey);
        deleteToolCounts.run(sessionKey);
      }
    }

    function quarantineSource(info, state, reason, {
      sourceDiagnostics = {},
      copyPreviousDiagnostics = false,
    } = {}) {
      writer.deleteSourceFacts(state.sourceLocal, state.sessionLocal);
      sink.discardSource(state);
      if (reason === "codex_rollout_content_invalid"
          || reason === "codex_rollout_tail_incomplete"
          || reason === "codex_rollout_lineage_invalid") {
        writeCursorForOutcome(writer, deviceSalt, info, state, {
          nextOffset: 0,
          finalModel: null,
          finalEffort: null,
          finalTierRaw: null,
          finalTierObservedAtMs: null,
          finalTotals: null,
          turnContextSeen: false,
          snapshotsPersisted: false,
          quarantineCode: reason,
        });
      }
      if (copyPreviousDiagnostics) {
        writer.copySourceDiagnostics(state.sourceLocal, previousGenerationId);
      } else {
        writer.writeSourceDiagnostics(state.sourceLocal, sourceDiagnostics);
      }
      writer.writeGenerationSource({
        sourceLocal: state.sourceLocal,
        sourceOrdinal: state.sourceOrdinal,
        sessionLocal: state.sessionLocal,
        surfaceId: state.surfaceId,
        status: "failed",
        discoveredSizeBytes: Number(info.size ?? 0),
        scannedBytes: 0,
        mtimeMs: Math.floor(Number(info.mtimeMs ?? 0)),
        diagnosticsComplete: true,
      });
      recordRuntimeIssue(info, reason, state);
      markUnavailable(info);
    }

    const cursorByInfo = new Map();
    const classificationByInfo = new Map();
    const changedQuarantineRolloutIds = new Set();
    const changedQuarantineSessionIds = new Set();
    function markChangedQuarantineDependency(info) {
      if (typeof info.rolloutId === "string") {
        changedQuarantineRolloutIds.add(info.rolloutId);
      }
      if (typeof info.lineage?.sessionId === "string") {
        changedQuarantineSessionIds.add(info.lineage.sessionId);
      }
    }
    for (const info of infos) {
      const cursor = cursors.get(
        sourceLocal(deviceSalt, sourceIdentityForInfo(info)).toString("hex"),
      );
      const classification = classifySource(
        info,
        cursor,
        LOCAL_UNIFIED_INDEX_PARSER_VERSION,
      );
      cursorByInfo.set(info, cursor);
      classificationByInfo.set(info, classification);
      if (typeof cursor?.quarantine_code === "string"
          && classification.mode !== "quarantined") {
        markChangedQuarantineDependency(info);
      }
    }

    // A dependency-derived quarantine is terminal only while its damaged root
    // is unchanged. Re-scan just the unchanged lineage-invalid descendants of
    // a changed quarantined source. Components are parent-first, so one pass
    // propagates repair work through an arbitrarily deep chain. If the root is
    // still damaged, normal dependency gating atomically re-quarantines them.
    for (const component of components) {
      for (const info of component.members) {
        const cursor = cursorByInfo.get(info);
        const classification = classificationByInfo.get(info);
        if (cursor?.quarantine_code !== "codex_rollout_lineage_invalid"
            || classification.mode !== "quarantined") continue;
        const baseId = info.lineage?.historyBase?.rolloutId ?? null;
        const parentId = info.lineage?.parentId ?? null;
        const dependencyChanged = (baseId !== null
            && changedQuarantineRolloutIds.has(baseId))
          || (info.lineage?.isInlineFork === true
            && parentId !== null
            && changedQuarantineSessionIds.has(parentId));
        if (!dependencyChanged) continue;
        classificationByInfo.set(info, {
          mode: "rescan",
          reason: "dependency_quarantine_changed",
        });
        markChangedQuarantineDependency(info);
      }
    }

    const replacementReasons = new Set([
      "parser_version",
      "identity_changed",
      "cursor_invalid",
      "quarantine_changed",
      "dependency_quarantine_changed",
      "same_size_changed",
      "shrink",
    ]);
    const replacementSessionIds = new Set();
    for (const info of infos) {
      const cursor = cursorByInfo.get(info);
      const classification = classificationByInfo.get(info);
      if (cursor !== undefined && replacementReasons.has(classification.reason)) {
        replacementSessionIds.add(
          info.lineage?.sessionId ?? info.rolloutKey,
        );
      }
    }
    function seedForNew(info) {
      const parentId = info.lineage?.parentId;
      if (!parentId) return { seedModel: null, seedEffort: null };
      const scanned = finalBySessionId.get(parentId);
      if (scanned !== undefined) {
        return { seedModel: scanned.model, seedEffort: scanned.effort };
      }
      const parent = logicalHeads.get(parentId);
      if (parent === undefined) return { seedModel: null, seedEffort: null };
      const cursor = cursors.get(
        sourceLocal(deviceSalt, sourceIdentityForInfo(parent)).toString("hex"),
      );
      if (cursor === undefined) return { seedModel: null, seedEffort: null };
      return {
        seedModel: cursor.carry_model ?? null,
        seedEffort: cursor.carry_effort ?? null,
      };
    }

    // Lineage speed carry-forward (design: composition-aware-expected-line
    // §4). Walk the fork/parent ancestor chain nearest-first and seed the
    // child's initial tier from the first ancestor whose final tier is known —
    // this pass's freshest derived state when the ancestor was scanned here,
    // its persisted cursor otherwise. Strictly lineage-scoped: only the chain
    // named by `lineage.parentId` is ever consulted, never concurrent
    // unrelated threads — Codex `service_tier` is per-thread, and a global
    // "most recent switch anywhere" carry would mislabel the majority of Fast
    // sessions. A paginated ancestor closes the logical chain: only its own
    // declaration or exact physical base can supply a tier. No reachable
    // declaration within that boundary leaves the child's turns unobserved.
    const lineageTierSeeds = new Map();
    async function lineageSeedTier(info) {
      const seen = new Set();
      const visited = [];
      let parentId = info.lineage?.parentId ?? null;
      let resolved = null;
      while (parentId && !seen.has(parentId)) {
        seen.add(parentId);
        visited.push(parentId);
        if (lineageTierSeeds.has(parentId)) {
          resolved = lineageTierSeeds.get(parentId);
          break;
        }
        const scanned = finalBySessionId.get(parentId);
        if (scanned !== undefined) {
          // Freshly scanned this pass: its final tier already folds in ITS
          // own seed, so it is the authoritative closure of the ancestor
          // chain. A null proves that chain had no declaration; walking it
          // again for every descendant would become quadratic.
          if (scanned.tier !== null && scanned.tier !== undefined) {
            resolved = inheritedTierSeed(scanned.tier);
          }
          break;
        } else {
          const parent = logicalHeads.get(parentId);
          const cursor = parent === undefined
            ? undefined
            : cursors.get(
              sourceLocal(
                deviceSalt,
                sourceIdentityForInfo(parent),
              ).toString("hex"),
            );
          const carried = cursor === undefined ? null : carriedTier(cursor);
          if (carried !== null) {
            resolved = inheritedTierSeed(carried);
            break;
          }
          if (parent?.lineage?.historyMode === "paginated") {
            // An unchanged paginated parent intentionally omits inherited
            // tiers from its own cursor. Recover only its immutable base,
            // including an explicit unknown; do not walk past its reset to
            // a logical grandparent's later declaration.
            const exact = parent.lineage.historyBase == null
              ? null
              : await historySeeds.resolveSeed(parent);
            resolved = inheritedTierSeed(exact?.seedTier ?? null);
            break;
          }
        }
        parentId = logicalHeads.get(parentId)?.lineage?.parentId ?? null;
      }
      for (const sessionId of visited) {
        lineageTierSeeds.set(sessionId, resolved);
      }
      return resolved;
    }

    function ancestorSessionLocalsFor(info) {
      const chain = [];
      const seen = new Set();
      let parentId = info.lineage?.parentId ?? null;
      while (parentId && !seen.has(parentId)) {
        seen.add(parentId);
        chain.push(localForSession(parentId));
        const parent = logicalHeads.get(parentId);
        // Its persisted set already resolves the exact paginated history.
        // Consulting logical ancestors beyond that set resurrects discarded
        // snapshots and can suppress legitimate post-reset work.
        if (parent?.lineage?.historyMode === "paginated") break;
        parentId = parent?.lineage?.parentId ?? null;
      }
      return chain;
    }
    const parentModels = createParentModelResolver(infos, { maximumLineBytes, signal });
    const historySeeds = createHistoryBaseSeedResolver(infos, {
      maximumLineBytes,
      signal,
    });

    // Group into lineage components exactly as the rebuild does, so a fork is
    // always processed after its ancestors within one pass.
    for (const component of components) {
      if (signal?.aborted) throw fixedError("local_unified_index_aborted");
      const checkpointKey = componentKeys.get(component);
      if (completed.has(checkpointKey)) {
        reusedComponents.push(component);
        diagnostics.sourcesSkipped += component.members.length;
        let hasRuntimeIssues = false;
        for (const info of component.members) {
          const cursor = cursorByInfo.get(info);
          if (typeof cursor?.quarantine_code !== "string") continue;
          if (!hasRuntimeIssues) writer.beginCheckpointGroup();
          hasRuntimeIssues = true;
          const sessionKey = localForSession(info.lineage?.sessionId ?? info.rolloutKey);
          recordRuntimeIssue(info, cursor.quarantine_code, { sessionLocal: sessionKey });
          markUnavailable(info);
        }
        if (hasRuntimeIssues) writer.completeCheckpointGroup({ changed: false });
        sourcesProcessed += component.members.length;
        await reportProgressIfDue();
        continue;
      }
      writer.beginCheckpointGroup();
      for (const info of component.members) {
        const sessionId = info.lineage?.sessionId ?? info.rolloutKey;
        if (!replacementSessionIds.has(sessionId)) continue;
        const sessionKey = localForSession(sessionId);
        const sessionHex = sessionKey.toString("hex");
        if (resetSessions.has(sessionHex)) continue;
        resetSessions.add(sessionHex);
        deleteLineageSnapshots.run(sessionKey);
        deleteToolCounts.run(sessionKey);
      }
      const plans = component.members.map((info) => ({
        info,
        cursor: cursorByInfo.get(info),
      })).map((plan) => ({
        ...plan,
        ...classificationByInfo.get(plan.info),
      })).map((plan) => (
        replacementSessionIds.has(
          plan.info.lineage?.sessionId ?? plan.info.rolloutKey,
        ) && plan.mode !== "rescan"
          ? { ...plan, mode: "rescan", reason: "session_rescan" }
          : plan
      ));
      const planByInfo = new Map(plans.map((plan) => [plan.info, plan]));
      const plansBySessionId = new Map();
      for (const plan of plans) {
        if (plan.info.lineage?.sessionId) {
          const sessionPlans = plansBySessionId.get(
            plan.info.lineage.sessionId,
          ) ?? [];
          sessionPlans.push(plan);
          plansBySessionId.set(plan.info.lineage.sessionId, sessionPlans);
        }
      }
      // Fork-boundary durability. A fork about to be scanned checks its
      // ancestors' persisted snapshot sets — but an ancestor scanned before
      // anything forked from it was never asked to collect one. Re-scan such
      // an ancestor once, from the start, so its set becomes durable before
      // the fork reads it. Traverse each fork plan and ancestor session at most
      // once: a repeated whole-component fixpoint becomes quadratic for a deep
      // but otherwise valid fork chain.
      const ancestryQueue = [];
      const queuedAncestryPlans = new Set();
      function enqueueForkAncestry(plan) {
        if (queuedAncestryPlans.has(plan)
            || ["skip", "quarantined"].includes(plan.mode)
            || plan.info.lineage?.isInlineFork !== true) return;
        queuedAncestryPlans.add(plan);
        ancestryQueue.push(plan);
      }
      function rescanSession(sessionId) {
        for (const plan of plansBySessionId.get(sessionId) ?? []) {
          if (plan.mode !== "rescan") {
            plan.mode = "rescan";
            plan.reason = "session_rescan";
          }
          enqueueForkAncestry(plan);
        }
      }

      // A newly discovered physical rollout is an independent delta even when
      // it shares the stable thread with older generations. Session-wide
      // propagation is required only when snapshot persistence explicitly
      // upgrades one member; parser/replacement invalidations were already
      // expanded through replacementSessionIds.
      const rescanSessions = new Set(plans
        .filter((plan) => plan.mode === "rescan"
          && ["snapshot_persistence", "session_rescan"].includes(plan.reason))
        .map((plan) => plan.info.lineage?.sessionId ?? plan.info.rolloutKey));
      for (const sessionId of rescanSessions) rescanSession(sessionId);
      for (const plan of plans) enqueueForkAncestry(plan);

      const requiredAncestorSessions = new Set();
      for (let index = 0; index < ancestryQueue.length; index += 1) {
        let parentId = ancestryQueue[index].info.lineage?.parentId ?? null;
        while (parentId && !requiredAncestorSessions.has(parentId)) {
          requiredAncestorSessions.add(parentId);
          const parent = logicalHeads.get(parentId);
          const ancestor = planByInfo.get(parent);
          if (ancestor !== undefined
              && ["skip", "resume"].includes(ancestor.mode)
              && Number(ancestor.cursor?.snapshots_persisted ?? 0) !== 1) {
            ancestor.mode = "rescan";
            ancestor.reason = "snapshot_persistence";
            rescanSession(parentId);
          }
          if (parent?.lineage?.historyMode === "paginated") break;
          parentId = parent?.lineage?.parentId ?? null;
        }
      }
      const snapshots = createLineageSnapshots(component.members);
      let componentChanged = false;
      try {
        for (const plan of plans) {
          if (signal?.aborted) throw fixedError("local_unified_index_aborted");
          const {
            info,
            cursor,
            mode,
            reason,
          } = plan;
          const sourceKey = sourceLocal(
            deviceSalt,
            sourceIdentityForInfo(info),
          );
          const sourceOrdinal = sourceOrdinals.get(info);
          const sessionId = info.lineage?.sessionId ?? info.rolloutKey;
          const surface = surfaceRow(info.lineage?.surfaceClassification);
          const surfaceId = writer.internSurface(surface);
          const sessionKey = localForSession(sessionId);
          const previousSource = writer.previousGenerationSource(
            sourceKey,
            previousGenerationId,
          );
          writer.writeGenerationSource({
            sourceLocal: sourceKey,
            sourceOrdinal,
            sessionLocal: sessionKey,
            surfaceId,
            status: "pending",
            discoveredSizeBytes: Number(info.size ?? 0),
            scannedBytes: Number(cursor?.scanned_bytes ?? 0),
            mtimeMs: Math.floor(Number(info.mtimeMs ?? 0)),
            diagnosticsComplete: false,
          });
          const state = {
            sessionLocal: sessionKey,
            sourceLocal: sourceKey,
            sourceId: writer.internSource(sourceKey),
            sourceOrdinal,
            surface,
            surfaceId,
          };
          if (mode === "quarantined") {
            componentChanged = true;
            diagnostics.sourcesSkipped += 1;
            quarantineSource(info, state, reason, {
              copyPreviousDiagnostics: true,
            });
            await completeSource(plans.length > 1);
            continue;
          }
          if (dependencyUnavailable(info)) {
            componentChanged = true;
            quarantineSource(
              info,
              state,
              "codex_rollout_lineage_invalid",
            );
            await completeSource(plans.length > 1);
            continue;
          }
          if (mode === "skip") {
            diagnostics.sourcesSkipped += 1;
            writer.rebindToolFactsForSource(sourceKey);
            writer.copySourceDiagnostics(sourceKey, previousGenerationId);
            writer.writeGenerationSource({
              sourceLocal: sourceKey,
              sourceOrdinal,
              sessionLocal: sessionKey,
              surfaceId,
              status: "skipped",
              discoveredSizeBytes: Number(info.size ?? 0),
              scannedBytes: Number(cursor?.scanned_bytes ?? 0),
              mtimeMs: Math.floor(Number(info.mtimeMs ?? 0)),
              diagnosticsComplete: previousSource?.diagnosticsComplete === true,
            });
            await completeSource();
            continue;
          }
          const resuming = mode === "resume";
          componentChanged = true;
          if (resuming) {
            // Existing facts from the scanned prefix remain authoritative;
            // bind them to this publication before appending the new tail.
            writer.rebindToolFactsForSource(sourceKey);
          }
          if (!resuming && cursor !== undefined
              && replacementReasons.has(reason)) {
            replaceSourceFacts(sourceKey, sessionKey, {
              parserReparse: reason === "parser_version",
            });
          }
          const paginated = info.lineage?.historyMode === "paginated";
          const ownCursorTier = resuming ? carriedTier(cursor) : null;
          const logicalSeed = paginated || resuming ? null : {
            ...seedForNew(info),
            seedTier: await lineageSeedTier(info),
          };
          const cursorSeed = resuming ? {
            seedModel: cursor.carry_model ?? null,
            seedEffort: cursor.carry_effort ?? null,
            seedTier: ownCursorTier ?? (paginated ? null : await lineageSeedTier(info)),
            seedTotals: carriedTotals(cursor),
          } : null;
          const collector = snapshots.collectorFor(info);
          // Inherited tiers are deliberately absent from the own-file cursor.
          // Reconstruct only that missing tier from the exact immutable base;
          // never from the logical parent's newer state. An explicit null tier
          // has a timestamped cursor object and does not enter this branch.
          const needsHistorySeed = !resuming || (paginated
            && ownCursorTier === null && info.lineage?.historyBase != null);
          const historySeed = needsHistorySeed
            ? await historySeeds.resolveSeed(info, {
              includeSnapshots: !resuming && collector !== null,
            })
            : null;
          const selectedSeed = selectRolloutUsageSeed(info, {
            historySeed,
            logicalSeed,
            cursorSeed,
          });
          const memoryInherited = snapshots.inheritedFor(info);
          const ancestors = info.lineage?.isInlineFork === true
            ? ancestorSessionLocalsFor(info)
            : [];
          const inherited = ancestors.length === 0
            ? memoryInherited
            : {
              has: (key) => {
                if (memoryInherited?.has(key) === true) return true;
                const digest = snapshotLocal(deviceSalt, key);
                diagnostics.lineageSnapshotLookups += 1;
                return ancestors.some((ancestor) => (
                  selectLineageSnapshot.get(ancestor, digest) !== undefined
                ));
              },
            };
          const startOffset = resuming ? Number(cursor.scanned_bytes) : 0;
          if (!resuming && collector !== null
              && snapshots.replaceFor(info, historySeed?.seedSnapshots ?? [])) {
            writer.clearLineageSnapshots(state.sessionLocal);
            for (const key of historySeed?.seedSnapshots ?? []) {
              writer.addLineageSnapshot(
                state.sessionLocal,
                snapshotLocal(deviceSalt, key),
              );
            }
          }
          const parentModelAt = selectedSeed.seedModel === null
            ? await parentModels.forSource(info) : null;
          const outcome = await withStableRolloutSource(info, (source) => (
            extractRolloutUsage(source, {
            size: Number(info.size ?? 0),
            startOffset,
            isFork: info.lineage?.isInlineFork === true,
            inheritedSnapshots: info.lineage?.isInlineFork === true
              ? inherited
              : null,
            collectSnapshots: persistingCollector(
              collector,
              writer,
              deviceSalt,
              state.sessionLocal,
            ),
            ...selectedSeed,
            parentModelAt,
            seedCompactionPending: resuming ? carriedCompaction(cursor) : null,
            seedTurnContextPending: resuming
              && carriedTurnContextPending(cursor),
            seedTurnContextSeen: resuming
              && Number(cursor.turn_context_seen) === 1,
            ...(maximumLineBytes === undefined ? {} : { maximumLineBytes }),
            signal,
            onEvent: (event) => sink.write(state, event),
            onBoundary: (event) => sink.writeBoundary(state, event),
              onTool: (event) => sink.writeTool(state, event),
            })
          ));
          sink.finishSource(state);
          const sourceDiagnostics = {
            ...outcome.diagnostics,
            oversizedLines: outcome.read.oversizedLines,
            ...sink.diagnosticsForSource(state),
          };
          observeOutcome(outcome, {
            resuming,
            startOffset,
            retainedSnapshotKeys: snapshots.retainedKeys,
          });
          const quarantineReason = rolloutContentQuarantineReason(outcome);
          if (quarantineReason !== null) {
            quarantineSource(info, state, quarantineReason, {
              sourceDiagnostics,
            });
            await completeSource(plans.length > 1);
            continue;
          }
          if (info.lineage?.sessionId
              && logicalHeads.get(info.lineage.sessionId) === info) {
            finalBySessionId.set(info.lineage.sessionId, {
              model: outcome.finalModel,
              effort: outcome.finalEffort,
              tier: outcome.finalTier,
            });
          }
          writeCursorForOutcome(writer, deviceSalt, info, state, {
            nextOffset: outcome.read.nextOffset,
            finalModel: outcome.finalModel,
            finalEffort: outcome.finalEffort,
            // Only this file's own declarations are carried in the cursor. An
            // inherited seed is re-derived from the exact physical base or
            // selected inline ancestor chain on the next pass, so its
            // provenance is never laundered into an own observation by resume.
            finalTierRaw: ownObservedTier(outcome.finalTier)?.providerTierRaw ?? null,
            finalTierObservedAtMs: ownObservedTier(outcome.finalTier)?.observedAtMs ?? null,
            finalTotals: outcome.finalTotals,
            finalCompactionPending: outcome.finalCompactionPending,
            finalTurnContextPending: outcome.finalTurnContextPending,
            turnContextSeen: outcome.finalTurnContextSeen,
            // A whole-file scan makes the collected set durable; a resumed
            // tail keeps whatever durability the earlier scan established.
            snapshotsPersisted: collector !== null
              && (startOffset === 0
                || Number(cursor?.snapshots_persisted ?? 0) === 1),
          });
          if (resuming) {
            // These flags describe the start of the file. An append seeds
            // extraction from the cursor and does not add another start.
            delete sourceDiagnostics.modelSeededFromLineage;
            delete sourceDiagnostics.tierSeededFromLineage;
          }
          writer.writeSourceDiagnostics(state.sourceLocal, sourceDiagnostics, {
            // A full, successful scan supersedes an earlier retained-history
            // diagnostic. A tail scan must preserve the published prefix.
            replace: !resuming && cursor !== undefined,
            prefixGenerationId: resuming ? previousGenerationId : null,
          });
          writer.writeGenerationSource({
            sourceLocal: state.sourceLocal,
            sourceOrdinal: state.sourceOrdinal,
            sessionLocal: state.sessionLocal,
            surfaceId: state.surfaceId,
            status: resuming ? "resumed" : "rescanned",
            discoveredSizeBytes: Number(info.size ?? 0),
            scannedBytes: outcome.read.nextOffset,
            mtimeMs: Math.floor(Number(info.mtimeMs ?? 0)),
            diagnosticsComplete: true,
          });
          await completeSource(plans.length > 1);
        }
        if (componentChanged) writer.writeMeta(checkpointKey, "complete");
        writer.completeCheckpointGroup({ changed: componentChanged });
        if (componentChanged) {
          completed.add(checkpointKey);
          await reportProgress();
        }
      } finally {
        snapshots.release();
      }
    }

    if (sourcesProcessed !== lastReportedSources) await reportProgressIfDue(true);
    const scannedAt = performance.now();
    writer.flush();
    const totalUsageEvents = Number(
      database.prepare("SELECT COUNT(*) AS events FROM usage_event").get().events,
    );
    const totalBoundaryLinks = Number(
      database.prepare("SELECT COUNT(*) AS events FROM usage_event_boundary").get().events,
    );
    const indexedSources = database.prepare(`
      SELECT COUNT(*) AS count,
             COALESCE(SUM(discovered_size_bytes), 0) AS bytes
      FROM generation_source
      WHERE generation_id = ? AND status <> 'failed'`).get(
      generation.generationId,
    );
    if (signal?.aborted) throw fixedError("local_unified_index_aborted");
    const closed = await writer.close({ integrityCheck: false, optimize: false });
    writer = null;
    const completedCheckpoint = await assertSafeLocalUnifiedIndexTarget(
      stageFile, { allowMissing: false },
    );
    if (signal?.aborted) throw fixedError("local_unified_index_aborted");
    // Finalization changes generation status and removes the resume markers.
    // Do it on an attempt-owned clone so cancellation or an I/O failure right
    // up to rename leaves the full checkpoint recoverable.
    assertVacantLocalUnifiedIndexAttemptStage(candidate);
    await copyIndexExclusively(stageFile, candidate);
    publicationFile = candidate;
    publicationMetadata = await assertSafeLocalUnifiedIndexTarget(
      candidate, { allowMissing: false },
    );
    if (signal?.aborted) throw fixedError("local_unified_index_aborted");
    assertVacantLocalUnifiedIndexAttemptStage(candidate, { allowMain: true });
    publicationDatabase = openLocalUnifiedIndex(candidate, { staging: true });
    const publicationWriter = createUnifiedIndexWriter(publicationDatabase, {
      manualCommit: true,
      contractVersion,
      generationId: generation.generationId,
      parserVersionId: generation.parserVersionId,
      ingestRunId: generation.ingestRunId,
    });
    publicationWriter.writeMeta("source_count", discovery.discoveredSourceCount);
    publicationWriter.writeMeta("source_bytes", sourceBytes);
    publicationWriter.writeMeta("usage_events", totalUsageEvents);
    publicationWriter.writeMeta("boundary_links", totalBoundaryLinks);
    publicationWriter.writeMeta("generated_at", new Date().toISOString());
    publicationWriter.writeMeta("contract_version", contractVersion);
    publicationWriter.writeMeta(
      "source_identity_version",
      LOCAL_UNIFIED_INDEX_SOURCE_IDENTITY_VERSION,
    );
    publicationWriter.writeMeta("rollout_discovery_fingerprint", discovery.fingerprint);
    publicationWriter.writeMeta(
      "rollout_quarantine_fingerprint",
      discovery.quarantineFingerprint,
    );
    const totalSkippedSourceCount = [...issueTotals.values()]
      .reduce((sum, totals) => sum + totals.sourceCount, 0);
    const totalSkippedSourceBytes = [...issueTotals.values()]
      .reduce((sum, totals) => sum + totals.sourceBytes, 0);
    const generationStatus = totalSkippedSourceCount > 0
      ? "partial"
      : "complete";
    publicationWriter.deleteMeta(CHECKPOINT_CONTEXT_KEY);
    publicationWriter.deleteMeta(CHECKPOINT_BASE_KEY);
    for (const key of completed) publicationWriter.deleteMeta(key);
    publicationWriter.writeMeta("status", generationStatus);
    publicationWriter.finalizeGeneration({
      status: generationStatus,
      blockReason: generationStatus === "partial"
        ? "codex_rollout_sources_quarantined"
        : null,
      discoveredSourceCount: discovery.discoveredSourceCount,
      discoveredSourceBytes: sourceBytes,
      indexedSourceCount: Number(indexedSources.count),
      indexedSourceBytes: Number(indexedSources.bytes),
      skippedSourceCount: totalSkippedSourceCount,
      skippedSourceBytes: totalSkippedSourceBytes,
      skippedThreadCount: skippedThreadLocals.size,
      discoveryComplete: true,
      diagnosticsComplete: true,
      modelTokenPassThroughFromDay: localUnifiedIndexModelTokenEpochStamp(
        modelTokenEpochPlan,
      ),
    });
    const generationDescriptor = readUnifiedIndexGenerationDescriptor(
      publicationDatabase,
      generation.generationId,
    );
    const publishedModelTokenEpoch = readStagedModelTokenEpoch(publicationDatabase);
    const finalized = await publicationWriter.close();
    if (signal?.aborted) throw fixedError("local_unified_index_aborted");
    const liveBeforePublish = await assertSafeLocalUnifiedIndexTarget(resolvedIndexFile);
    if (baseIdentity !== checkpointBaseIdentity(liveBeforePublish)
        || (liveBeforePublish !== null
          && readPublishedGeneration(resolvedIndexFile) !== expectedBaseGeneration)) {
      throw fixedError("local_unified_index_checkpoint_base_changed");
    }
    await revalidateCheckpointSources(reusedComponents, signal);
    await publishStagedUnifiedIndex(publicationFile, resolvedIndexFile, {
      expectedTarget: liveMetadata,
      signal,
    });
    publicationFile = null;
    try {
      await removeLocalUnifiedIndexCheckpoint(stageFile, completedCheckpoint);
    } catch {
      // Publication already advanced the base. A later pass can prune the
      // obsolete checkpoint without downgrading this successful result.
    }
    // Only after publication succeeded: create the durable copy from the
    // value the published generation carries. Non-fatal by construction.
    await restoreLocalUnifiedIndexModelTokenEpochFile(
      modelTokenEpochPlan,
      modelTokenEpochFile,
      publishedModelTokenEpoch,
    );
    return {
      status: "ingested",
      indexFile: resolvedIndexFile,
      generation: generationDescriptor,
      generationDescriptor,
      ...diagnostics,
      ...sink.counts,
      // `usageEvents` above counts write attempts; a resumed pass can re-scan
      // rows it already holds and those land in `ON CONFLICT DO NOTHING`.
      // This is the number of rows this pass actually added.
      insertedUsageEvents: closed.usageRows,
      insertedBoundaryLinks: closed.boundaryRows,
      totalUsageEvents,
      totalBoundaryLinks,
      batches: closed.batches + finalized.batches,
      discoveryWallMs: discoveredAt - startedAt,
      scanWallMs: scannedAt - discoveredAt,
      wallMs: performance.now() - startedAt,
      peakRssBytes: process.memoryUsage.rss(),
    };
  } catch (error) {
    if (database?.isOpen) {
      try {
        writer?.preserveCheckpointGroups();
      } catch {
        // Preserve the original failure. Closing rolls back any unsettled batch.
      }
      database.close();
    }
    if (publicationDatabase?.isOpen) publicationDatabase.close();
    try {
      if (publicationFile !== null && publicationMetadata !== null) {
        await removeLocalUnifiedIndexCheckpoint(publicationFile, publicationMetadata, {
          removeJournal: false,
        });
      }
      if (copiedBase !== null && !checkpointInitialized) {
        await removeLocalUnifiedIndexCheckpoint(stageFile, copiedBase);
      }
    } catch {
      // Cleanup failures do not replace the indexing or publication error.
    }
    if (signal?.aborted && error?.published !== true) {
      throw fixedError("local_unified_index_aborted");
    }
    throw error;
  } finally {
    releaseLock();
  }
}
