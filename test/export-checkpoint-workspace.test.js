import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as zlib from "node:zlib";
import { exportCompatibilityTuple } from "../src/export-contract.js";
import { deriveParticipantId } from "../src/export-identity.js";
import { EXPORT_RESOURCE_POLICY_VERSION } from "../src/export-resource-policy.js";
import {
  createCodexExportSourcePlan, openVerifiedCodexExportSource, verifyCodexExportSourcePlan,
} from "../src/export-source-plan.js";
import { readCompressedRolloutBytes } from "../src/platform/index.js";
import { localCodexCheckpointState, localExportWorkspace } from
  "../src/local-node-runtime.js";
const {
  buildExportWorkspaceDescriptor,
  createExportWorkspace,
  ExportWorkspaceError,
  openExportWorkspace,
  sourceCheckpointBatchSha256,
} = localExportWorkspace;
const { createEmptyCodexCheckpointState } = localCodexCheckpointState;

const SECRET = Buffer.alloc(32, 73);

function privateKey(label) {
  return createHash("sha256").update(`checkpoint-workspace-test:${label}`).digest("hex");
}

function usageRecord(id = "a", tokens = 10) {
  return {
    schemaVersion: "usage-event-v0.1",
    eventTime: "2026-07-24T12:30:00.000Z",
    provider: "openai_codex",
    modelId: "gpt-5.6-sol",
    modelRecognition: "recognized",
    modelFingerprint: null,
    billingSurface: "chatgpt_subscription",
    speedMode: "standard",
    apiServiceTier: "unknown",
    reasoningEffort: "unknown",
    components: {
      inputUncachedTokens: tokens,
      inputCacheReadTokens: 0,
      inputCacheWriteTokens: 0,
      inputCacheWrite5mTokens: null,
      inputCacheWrite1hTokens: null,
      outputTextTokens: 1,
      outputReasoningTokens: 0,
      outputCombinedTokens: null,
    },
    totalInputContextTokens: tokens,
    surface: "local_interactive_unclassified",
    agentScope: "root",
    lineageDisposition: "standalone",
    toolClassCounts: {
      webSearch: 0, fileSearch: 0, codeInterpreter: 0, hostedShell: 0, computerUse: 0,
      mcp: 0, applyPatch: 0, localShell: 0, subagent: 0, toolGateway: 0, other: 0, unknown: 0,
    },
    outcome: "unknown",
    eventId: `event:v2:${id.repeat(64)}`,
    sessionScopeId: `session:v1:${"9".repeat(64)}`,
    accountScopeId: "unattributed",
  };
}

async function fixture({ fork = false, compressed = false, manyLines = false } = {}) {
  const root = await mkdtemp(join(tmpdir(), "usage-monitor-checkpoint-workspace-"));
  const home = join(root, "codex-home");
  await mkdir(join(home, "sessions"), { recursive: true });
  await mkdir(join(home, "archived_sessions"), { recursive: true });
  const parentPath = join(home, "sessions", "rollout-2026-07-24T12-00-00-parent.jsonl" + (compressed ? ".zst" : ""));
  const parentText = `${JSON.stringify({
    timestamp: "2026-07-24T12:00:00.000Z",
    type: "session_meta",
    payload: { id: "PRIVATE_PARENT_SESSION", prompt: "PRIVATE_PARENT_PROMPT" },
  })}\n`;
  const frame = (text) => zlib.zstdCompressSync(Buffer.from(text));
  const line = JSON.stringify({ type: "other", payload: "x".repeat(64) });
  const contents = (separator) => Buffer.concat([
    frame(parentText + (line + "\n").repeat(8_190) + line),
    frame(separator), frame(line + "\n"),
  ]);
  await writeFile(parentPath, manyLines ? contents("\n") : compressed ? frame(parentText) : parentText);
  if (fork) {
    const childPath = join(home, "sessions", "rollout-2026-07-24T12-01-00-child.jsonl");
    await writeFile(childPath, `${JSON.stringify({
      timestamp: "2026-07-24T12:01:00.000Z",
      type: "session_meta",
      payload: { id: "PRIVATE_CHILD_SESSION", forked_from_id: "PRIVATE_PARENT_SESSION" },
    })}\n`);
  }
  const sourcePlan = await createCodexExportSourcePlan({
    codexHome: home,
    startAt: "2026-07-24T11:00:00.000Z",
    endAt: "2026-07-24T13:00:00.000Z",
  });
  const descriptor = buildExportWorkspaceDescriptor({
    participantId: deriveParticipantId(SECRET),
    createdAt: "2026-07-24T13:00:00.000Z",
    coveredAt: { startAt: sourcePlan.startAt, endAt: sourcePlan.endAt },
    compatibility: exportCompatibilityTuple(),
    sourcePlan,
    activityPlan: {
      recordCount: 0,
      recordsSha256: createHash("sha256")
        .update("app-usagemonitor/export-activity-plan/v1\0")
        .update("[]")
        .digest("hex"),
    },
  });
  return { root, sourcePlan, descriptor, workspace: join(root, "workspace"),
    ...(manyLines ? { contents, tailBytes: Buffer.byteLength(line) + 1 } : {}) };
}

function finalizedBatch(batch) {
  return { ...batch, batchSha256: sourceCheckpointBatchSha256(batch) };
}

function batchFor({
  sourceKey,
  expected,
  next,
  records = [],
  seenOccurrences = [],
  localSnapshots = [],
  tierEvents = [],
  openTaskAdds = [],
  openTaskDeletes = [],
  diagnosticDeltas = [],
  resourceDeltas = {},
}) {
  return finalizedBatch({
    sourceKey,
    expected: {
      checkpointSeq: expected.checkpointSeq,
      phase: expected.phase,
      byteOffset: expected.byteOffset,
      lineOrdinal: expected.lineOrdinal,
    },
    next,
    records,
    seenOccurrences,
    localSnapshots,
    tierEvents,
    openTaskAdds,
    openTaskDeletes,
    diagnosticDeltas,
    resourceDeltas,
  });
}

function sameCheckpointShape(checkpoint) {
  return {
    sourceKey: checkpoint.sourceKey,
    phase: checkpoint.phase,
    byteOffset: checkpoint.byteOffset,
    lineOrdinal: checkpoint.lineOrdinal,
    checkpointSeq: checkpoint.checkpointSeq,
    parserVersion: checkpoint.parserVersion,
    parserState: checkpoint.parserState,
    lastBatchSha256: checkpoint.lastBatchSha256,
    parentSourceKey: checkpoint.parentSourceKey,
    isFork: checkpoint.isFork,
    parentMissing: checkpoint.parentMissing,
    prefixBytes: checkpoint.prefixBytes,
  };
}

test("compressed checkpoint commits recheck the line ending after the source was verified", {
  skip: !zlib.zstdCompressSync && "Native Zstd is required",
}, async (t) => {
  const value = await fixture({ compressed: true });
  t.after(() => rm(value.root, { recursive: true, force: true }));
  const { sourcePlan, descriptor } = value;
  const [source] = sourcePlan.sources;
  await verifyCodexExportSourcePlan(sourcePlan);
  const workspace = await createExportWorkspace({ directory: value.workspace, descriptor, sourcePlan });
  t.after(() => workspace.close());
  const expected = workspace.loadSourceCheckpoint(source.sourceKey);
  const batch = batchFor({
    sourceKey: source.sourceKey, expected,
    next: {
      phase: "record_scan", byteOffset: 0, lineOrdinal: 0,
      parserState: createEmptyCodexCheckpointState(),
      completedPhaseCursor: { byteOffset: source.prefixBytes, lineOrdinal: 1 },
    },
    resourceDeltas: { lines: 1 },
  });
  const replacement = Buffer.alloc(source.prefixBytes, 0x20);
  await writeFile(source.path, zlib.zstdCompressSync(replacement));
  await assert.rejects(workspace.commitSourceBatch(batch), { code: "export_workspace_checkpoint_mismatch" });
  assert.deepEqual(workspace.loadSourceCheckpoint(source.sourceKey), expected);
  await assert.rejects(verifyCodexExportSourcePlan(sourcePlan), { code: "export_source_source_changed" });
});

test("a verified interior newline cannot be reused after a same-size compressed rewrite", {
  skip: !zlib.zstdCompressSync && "Native Zstd is required",
}, async (t) => {
  const value = await fixture({ compressed: true, manyLines: true });
  const { sourcePlan, descriptor, contents, tailBytes } = value;
  const [source] = sourcePlan.sources;
  let workspace;
  let handle;
  let reader;
  try {
    await verifyCodexExportSourcePlan(sourcePlan);
    workspace = await createExportWorkspace({ directory: value.workspace, descriptor, sourcePlan });
    workspace.close();
    workspace = await openExportWorkspace({ directory: value.workspace });
    workspace.rebindSourcePaths(sourcePlan);
    handle = await openVerifiedCodexExportSource(source);
    reader = readCompressedRolloutBytes(handle);
    let consumed = 0;
    const offset = source.prefixBytes - tailBytes;
    while (consumed < offset) {
      const { value: chunk, done } = await reader.next();
      assert.equal(done, false);
      if (consumed + chunk.length >= offset) {
        const local = offset - consumed - 1;
        assert.equal(chunk[local], 10);
        if (local > 0) chunk[local - 1] = 10;
      }
      consumed += chunk.length;
    }
    const expected = workspace.loadSourceCheckpoint(source.sourceKey);
    const batch = batchFor({
      sourceKey: source.sourceKey, expected,
      next: { phase: "tier_scan", byteOffset: source.prefixBytes - tailBytes, lineOrdinal: 8_192,
        parserState: createEmptyCodexCheckpointState() },
      resourceDeltas: { lines: 8_192 },
    });
    const invalid = batchFor({
      sourceKey: source.sourceKey, expected,
      next: { ...batch.next, byteOffset: offset - 1 },
      resourceDeltas: { lines: 8_192 },
    });
    await assert.rejects(workspace.commitSourceBatch(invalid), { code: "export_workspace_checkpoint_mismatch" });
    assert.equal(contents(" ").length, contents("\n").length);
    await writeFile(source.path, contents(" "));
    await assert.rejects(workspace.commitSourceBatch(batch), { code: "export_workspace_checkpoint_mismatch" });
    assert.deepEqual(workspace.loadSourceCheckpoint(source.sourceKey), expected);
    await writeFile(source.path, contents("\n"));
    assert.equal((await workspace.commitSourceBatch(batch)).checkpoint.lineOrdinal, 8_192);
  } finally {
    await reader?.return();
    await handle?.close();
    workspace?.close();
    await rm(value.root, { recursive: true, force: true });
  }
});

test("interleaved short readers retain authentic boundaries across cancellation and path replacement", {
  skip: !zlib.zstdCompressSync && "Native Zstd is required",
}, async (t) => {
  const value = await fixture({ compressed: true, manyLines: true });
  const { sourcePlan, descriptor, contents, tailBytes } = value;
  const [source] = sourcePlan.sources;
  let workspace, firstHandle, secondHandle, first, second;
  try {
    workspace = await createExportWorkspace({ directory: value.workspace, descriptor, sourcePlan });
    firstHandle = await openVerifiedCodexExportSource(source);
    secondHandle = await openVerifiedCodexExportSource(source);
    const offset = source.prefixBytes - tailBytes;
    first = readCompressedRolloutBytes(firstHandle);
    second = readCompressedRolloutBytes(secondHandle, { start: offset - 2, end: offset + 1 });
    assert.equal((await first.next()).done, false);
    let position = offset - 2;
    while (position < offset + 1) {
      const { value: chunk, done } = await second.next();
      assert.equal(done, false);
      for (let i = 0; i < chunk.length; i++, position++) {
        if (position === offset - 2) {
          assert.notEqual(chunk[i], 10);
          chunk[i] = 10;
        } else if (position === offset - 1) {
          assert.equal(chunk[i], 10);
          chunk[i] = 32;
        }
      }
    }
    await first.return();
    const expected = workspace.loadSourceCheckpoint(source.sourceKey);
    const batchAt = (byteOffset, lineOrdinal) => batchFor({
      sourceKey: source.sourceKey, expected,
      next: { phase: "tier_scan", byteOffset, lineOrdinal, parserState: createEmptyCodexCheckpointState() },
      resourceDeltas: { lines: lineOrdinal },
    });
    await assert.rejects(workspace.commitSourceBatch(batchAt(offset - 1, 8_191)),
      { code: "export_workspace_checkpoint_mismatch" });
    assert.equal(contents(" ").length, contents("\n").length);
    const original = `${source.path}.original`;
    await rename(source.path, original);
    try {
      await writeFile(source.path, contents(" "));
      await assert.rejects(workspace.commitSourceBatch(batchAt(offset, 8_192)),
        { code: "export_workspace_checkpoint_mismatch" });
    } finally {
      await rm(source.path, { force: true });
      await rename(original, source.path);
    }
    assert.equal((await workspace.commitSourceBatch(batchAt(offset, 8_192))).checkpoint.lineOrdinal, 8_192);
  } finally {
    await first?.return();
    await second?.return();
    await firstHandle?.close();
    await secondHandle?.close();
    workspace?.close();
    await rm(value.root, { recursive: true, force: true });
  }
});

test("checkpoint workspace atomically persists an initial tier batch and rejects replay or stale progress", async () => {
  const value = await fixture();
  let workspace;
  try {
    workspace = await createExportWorkspace({
      directory: value.workspace,
      descriptor: value.descriptor,
      sourcePlan: value.sourcePlan,
    });
    const source = value.sourcePlan.sources[0];
    const initial = workspace.loadSourceCheckpoint(source.sourceKey);
    assert.deepEqual(sameCheckpointShape(initial), {
      sourceKey: source.sourceKey,
      phase: "tier_scan",
      byteOffset: 0,
      lineOrdinal: 0,
      checkpointSeq: 0,
      parserVersion: "codex-checkpoint-state-v0.3",
      parserState: createEmptyCodexCheckpointState(),
      lastBatchSha256: null,
      parentSourceKey: null,
      isFork: false,
      parentMissing: false,
      prefixBytes: source.prefixBytes,
    });
    assert.deepEqual(workspace.resourceUsage(), {
      policyVersion: EXPORT_RESOURCE_POLICY_VERSION,
      sourceFiles: 1,
      sourceBytes: source.prefixBytes,
      directoryEntries: 0,
      lines: 0,
      oversizedIrrelevantLines: 0,
      outputRecords: 0,
      expandedRecordBytes: 0,
      cumulativeElapsedMs: 0,
      peakRssBytes: 0,
      workspaceHighWaterBytes: 0,
      recoveryReservations: 0,
    });
    assert.deepEqual(workspace.beginInvocation({ nowMs: 100 }), {
      recoveredStaleInvocation: false,
      recoveryReservationMs: 0,
    });
    assert.deepEqual(workspace.beginInvocation({ nowMs: 101, recoveryReservationMs: 250 }), {
      recoveredStaleInvocation: true,
      recoveryReservationMs: 250,
    });
    assert.equal(workspace.resourceUsage().cumulativeElapsedMs, 250);
    assert.equal(workspace.resourceUsage().recoveryReservations, 1);
    workspace.finishInvocation();

    const occurrenceKey = privateKey("usage-occurrence");
    const snapshotKey = privateKey("cumulative-snapshot");
    const taskKey = privateKey("open-task");
    const parserState = createEmptyCodexCheckpointState();
    parserState.tier = { timelineIndex: 1, speedMode: "fast", apiServiceTier: "priority", tierSource: "rollout_thread_settings" };
    const batch = batchFor({
      sourceKey: source.sourceKey,
      expected: initial,
      next: {
        phase: "record_scan", byteOffset: 0, lineOrdinal: 0, parserState,
        completedPhaseCursor: { byteOffset: source.prefixBytes, lineOrdinal: 1 },
      },
      records: [{ recordType: "usageEvent", record: usageRecord("a", 10) }],
      seenOccurrences: [{ kind: "usage_event", occurrenceKey, lineOrdinal: 1 }],
      localSnapshots: [{ kind: "cumulative_usage", snapshotKey }],
      tierEvents: [{
        tierIndex: 0,
        eventTimeMs: Date.parse("2026-07-24T12:00:00.000Z"),
        lineOrdinal: 1,
        tierState: { timelineIndex: 1, speedMode: "fast", apiServiceTier: "priority", tierSource: "rollout_thread_settings" },
      }],
      openTaskAdds: [taskKey],
      diagnosticDeltas: [{ code: "malformed_lines", count: 2 }],
      resourceDeltas: {
        directoryEntries: 3,
        lines: 1,
        oversizedIrrelevantLines: 0,
        cumulativeElapsedMs: 17,
        peakRssBytes: 4096,
      },
    });
    assert.equal(workspace.hasSeenOccurrence("usage_event", occurrenceKey), false);
    assert.equal(workspace.hasLocalSnapshot(source.sourceKey, "cumulative_usage", snapshotKey), false);
    assert.equal(workspace.sourceTierAt(source.sourceKey, Date.parse("2026-07-24T12:00:00.000Z")), null);
    const committed = await workspace.commitSourceBatch(batch);
    assert.equal(committed.alreadyCommitted, false);
    assert.equal(committed.checkpoint.phase, "record_scan");
    assert.equal(committed.checkpoint.checkpointSeq, 1);
    assert.equal(committed.checkpoint.lastBatchSha256, batch.batchSha256);
    assert.deepEqual(committed.checkpoint.parserState, parserState);
    assert.deepEqual(workspace.counts(), { usageEvents: 1, quotaSnapshots: 0, activityMarkers: 0 });
    assert.equal(workspace.hasSeenOccurrence("usage_event", occurrenceKey), true);
    assert.equal(workspace.hasLocalSnapshot(source.sourceKey, "cumulative_usage", snapshotKey), true);
    const tierTime = Date.parse("2026-07-24T12:00:00.000Z");
    assert.equal(workspace.sourceTierAt(source.sourceKey, tierTime - 1), null);
    assert.deepEqual(workspace.sourceTierAt(source.sourceKey, tierTime), {
      tierIndex: 0, eventTimeMs: tierTime, lineOrdinal: 1, tierState: parserState.tier,
    });
    assert.deepEqual(workspace.sourceTierEvents(source.sourceKey), [{
      tierIndex: 0,
      eventTimeMs: Date.parse("2026-07-24T12:00:00.000Z"),
      lineOrdinal: 1,
      tierState: { timelineIndex: 1, speedMode: "fast", apiServiceTier: "priority", tierSource: "rollout_thread_settings" },
    }]);
    assert.deepEqual(workspace.sourceOpenTaskKeys(source.sourceKey), [taskKey]);
    assert.deepEqual(workspace.diagnostics(), [{ code: "malformed_lines", count: 2 }]);
    const usage = workspace.resourceUsage();
    assert.equal(usage.directoryEntries, 3);
    assert.equal(usage.lines, 1);
    assert.equal(usage.outputRecords, 1);
    assert.ok(usage.expandedRecordBytes > 0);
    assert.equal(usage.cumulativeElapsedMs, 267);
    assert.equal(usage.peakRssBytes, 4096);

    const replay = await workspace.commitSourceBatch(batch);
    assert.equal(replay.alreadyCommitted, true);
    assert.equal(replay.checkpoint.checkpointSeq, 1);
    assert.deepEqual(workspace.resourceUsage(), usage);

    const stale = batchFor({
      sourceKey: source.sourceKey,
      expected: initial,
      next: {
        phase: "record_scan", byteOffset: 0, lineOrdinal: 0,
        parserState: createEmptyCodexCheckpointState(),
        completedPhaseCursor: { byteOffset: source.prefixBytes, lineOrdinal: 1 },
      },
      resourceDeltas: { lines: 1 },
    });
    await assert.rejects(
      workspace.commitSourceBatch(stale),
      (error) => error instanceof ExportWorkspaceError && error.code === "export_workspace_checkpoint_mismatch",
    );

    const current = workspace.loadSourceCheckpoint(source.sourceKey);
    const nonNewline = batchFor({
      sourceKey: source.sourceKey,
      expected: current,
      next: { phase: "record_scan", byteOffset: 1, lineOrdinal: 1, parserState: current.parserState },
    });
    await assert.rejects(
      workspace.commitSourceBatch(nonNewline),
      (error) => error instanceof ExportWorkspaceError && error.code === "export_workspace_checkpoint_mismatch",
    );

    const privacyCanary = "PRIVATE_CHECKPOINT_STATE_CANARY";
    const malformedState = createEmptyCodexCheckpointState();
    malformedState.privateSession = privacyCanary;
    const malformed = batchFor({
      sourceKey: source.sourceKey,
      expected: current,
      next: { phase: "record_scan", byteOffset: 0, lineOrdinal: 0, parserState: malformedState },
    });
    await assert.rejects(workspace.commitSourceBatch(malformed), (error) => {
      assert.equal(String(error).includes(privacyCanary), false);
      return error instanceof TypeError && /Invalid privacy-safe Codex checkpoint state/.test(error.message);
    });
  } finally {
    workspace?.close();
    await rm(value.root, { recursive: true, force: true });
  }
});

test("checkpoint commits roll back conflicts and finalization requires every source to complete", async () => {
  const value = await fixture();
  let workspace;
  try {
    workspace = await createExportWorkspace({
      directory: value.workspace,
      descriptor: value.descriptor,
      sourcePlan: value.sourcePlan,
    });
    const source = value.sourcePlan.sources[0];
    const initial = workspace.loadSourceCheckpoint(source.sourceKey);
    const first = batchFor({
      sourceKey: source.sourceKey,
      expected: initial,
      next: {
        phase: "record_scan", byteOffset: 0, lineOrdinal: 0,
        parserState: createEmptyCodexCheckpointState(),
        completedPhaseCursor: { byteOffset: source.prefixBytes, lineOrdinal: 1 },
      },
      records: [{ recordType: "usageEvent", record: usageRecord("b", 10) }],
      diagnosticDeltas: [{ code: "malformed_lines", count: 1 }],
      resourceDeltas: { lines: 1, cumulativeElapsedMs: 3 },
    });
    await workspace.commitSourceBatch(first);
    await assert.throws(() => workspace.finalizeScan(), (error) => error instanceof ExportWorkspaceError
      && error.code === "export_workspace_checkpoint_mismatch");

    const beforeCheckpoint = workspace.loadSourceCheckpoint(source.sourceKey);
    const beforeDiagnostics = workspace.diagnostics();
    const beforeResources = workspace.resourceUsage();
    const conflicting = batchFor({
      sourceKey: source.sourceKey,
      expected: beforeCheckpoint,
      next: {
        phase: "record_scan",
        byteOffset: source.prefixBytes,
        lineOrdinal: 1,
        parserState: createEmptyCodexCheckpointState(),
      },
      records: [{ recordType: "usageEvent", record: usageRecord("b", 99) }],
      diagnosticDeltas: [{ code: "malformed_lines", count: 99 }],
      resourceDeltas: { lines: 1, cumulativeElapsedMs: 99, peakRssBytes: 99999 },
    });
    await assert.rejects(
      workspace.commitSourceBatch(conflicting),
      (error) => error instanceof ExportWorkspaceError && error.code === "export_workspace_record_conflict",
    );
    assert.deepEqual(workspace.loadSourceCheckpoint(source.sourceKey), beforeCheckpoint);
    assert.deepEqual(workspace.diagnostics(), beforeDiagnostics);
    assert.deepEqual(workspace.resourceUsage(), beforeResources);
    assert.equal(workspace.counts().usageEvents, 1);

    const complete = batchFor({
      sourceKey: source.sourceKey,
      expected: beforeCheckpoint,
      next: {
        phase: "complete",
        byteOffset: source.prefixBytes,
        lineOrdinal: 1,
        parserState: beforeCheckpoint.parserState,
      },
      resourceDeltas: { lines: 1 },
    });
    await workspace.commitSourceBatch(complete);
    workspace.finalizeScan();
    assert.equal(workspace.isScanComplete(), true);
    assert.deepEqual(workspace.scanDiagnostics(), {
      sourceFilesScanned: 1,
      codes: [{ code: "malformed_lines", count: 1 }],
    });
  } finally {
    workspace?.close();
    await rm(value.root, { recursive: true, force: true });
  }
});

test("fork checkpoints can see a parent snapshot without storing a raw session identity", async () => {
  const value = await fixture({ fork: true });
  let workspace;
  try {
    workspace = await createExportWorkspace({
      directory: value.workspace,
      descriptor: value.descriptor,
      sourcePlan: value.sourcePlan,
    });
    assert.equal(value.sourcePlan.sources.length, 2);
    const [parent, child] = value.sourcePlan.sources;
    assert.equal(child.parentSourceKey, parent.sourceKey);
    const snapshotKey = privateKey("inherited-cumulative-snapshot");
    assert.equal(workspace.hasInheritedSnapshot(child.sourceKey, "cumulative_usage", snapshotKey), false);
    const initial = workspace.loadSourceCheckpoint(parent.sourceKey);
    await workspace.commitSourceBatch(batchFor({
      sourceKey: parent.sourceKey,
      expected: initial,
      next: {
        phase: "record_scan", byteOffset: 0, lineOrdinal: 0,
        parserState: createEmptyCodexCheckpointState(),
        completedPhaseCursor: { byteOffset: parent.prefixBytes, lineOrdinal: 1 },
      },
      resourceDeltas: { lines: 1 },
      localSnapshots: [{ kind: "cumulative_usage", snapshotKey }],
    }));
    assert.equal(workspace.hasInheritedSnapshot(child.sourceKey, "cumulative_usage", snapshotKey), true);
    assert.equal(workspace.hasInheritedSnapshot(child.sourceKey, "tool_call", snapshotKey), false);
    const secondSnapshotKey = privateKey("second-inherited-cumulative-snapshot");
    assert.equal(workspace.hasInheritedSnapshot(child.sourceKey, "cumulative_usage", secondSnapshotKey), false);
    const current = workspace.loadSourceCheckpoint(parent.sourceKey);
    await workspace.commitSourceBatch(batchFor({
      sourceKey: parent.sourceKey,
      expected: current,
      next: {
        phase: "record_scan", byteOffset: 0, lineOrdinal: 0,
        parserState: current.parserState,
      },
      localSnapshots: [{ kind: "cumulative_usage", snapshotKey: secondSnapshotKey }],
    }));
    assert.equal(workspace.hasInheritedSnapshot(child.sourceKey, "cumulative_usage", secondSnapshotKey), true);
    assert.equal(workspace.hasInheritedSnapshot(child.sourceKey, "cumulative_usage", snapshotKey), true);
    const status = await workspace.status();
    assert.equal(JSON.stringify(status).includes("PRIVATE_PARENT_SESSION"), false);
    assert.equal(JSON.stringify(status).includes("PRIVATE_CHILD_SESSION"), false);
  } finally {
    workspace?.close();
    await rm(value.root, { recursive: true, force: true });
  }
});

test("checkpoint workspace rejects unrecognized columns and executable schema objects", async (t) => {
  const mutations = [
    "ALTER TABLE workspace_meta ADD COLUMN unexpected_private_text TEXT",
    "ALTER TABLE workspace_meta ADD COLUMN unexpected_hidden_text TEXT GENERATED ALWAYS AS (value_json) VIRTUAL",
    "CREATE VIEW unexpected_private_view AS SELECT value_json FROM workspace_meta",
    "CREATE TRIGGER unexpected_private_trigger AFTER UPDATE ON workspace_meta BEGIN SELECT 1; END",
    "DROP INDEX source_tier_lookup; CREATE INDEX source_tier_lookup ON source_tier_events(source_key)",
  ];
  for (const [index, sql] of mutations.entries()) {
    await t.test(`schema mutation ${index + 1}`, async () => {
      const value = await fixture();
      let workspace;
      try {
        workspace = await createExportWorkspace({
          directory: value.workspace,
          descriptor: value.descriptor,
          sourcePlan: value.sourcePlan,
        });
        const databaseFile = workspace.databaseFile;
        workspace.close();
        workspace = null;
        const { DatabaseSync } = await import("node:sqlite");
        const database = new DatabaseSync(databaseFile);
        try {
          database.exec(sql);
        } finally {
          database.close();
        }
        await assert.rejects(
          openExportWorkspace({ directory: value.workspace }),
          (error) => error instanceof ExportWorkspaceError && error.code === "export_workspace_schema",
        );
      } finally {
        workspace?.close();
        await rm(value.root, { recursive: true, force: true });
      }
    });
  }
});
