import test from "node:test";
import assert from "node:assert/strict";
import { createCodexCheckpointContext } from "../src/application/export-sources/codex-checkpoint.js";

// Independent copy of the previously reviewed substring contract.
const needles = [
  '"type":"session_meta"', '"type":"turn_context"',
  '"type":"thread_settings_applied"', '"type":"token_count"',
  '"type":"task_started"', '"type":"task_complete"', '"type":"custom_tool_call"',
  '"type":"function_call"', '"type":"web_search_call"', '"type":"file_search_call"',
  '"type":"code_interpreter_call"', '"type":"shell_call"', '"type":"computer_call"',
  '"type":"mcp_call"', '"type":"apply_patch_call"', '"type":"local_shell_call"',
];
const accounting = needles.slice(0, 4);

async function scanSyntheticLine(line) {
  let done = false;
  const batches = [];
  class SourceError extends Error {
    constructor(code) { super(code); this.code = code; }
  }
  class WorkspaceError extends Error {}
  const snapshot = { directoryEntries: 0, cumulativeElapsedMs: 0, peakRssBytes: 0 };
  const context = createCodexCheckpointContext({
    bufferByteLength: Buffer.byteLength,
    codexSourcePlan: {
      ExportSourcePlanError: SourceError,
      openVerifiedCodexExportSource: async () => ({ close: async () => {} }),
      verifyCodexExportSourceHandle: async () => {},
    },
    createCodexCheckpointStateContext: {},
    createHmac: () => { throw new Error("unexpected hashing"); },
    deriveSessionScopeId: () => "synthetic",
    readBoundedUtf8LineEntries: async function* (_, options) {
      assert.deepEqual(options.oversizedIrrelevantNeedles, needles);
      yield { line, endByteExclusive: 1, lineOrdinal: 1 };
    },
    safeRecords: { createEmptySafeToolClassCounts: () => ({}) },
    workspace: {
      ExportWorkspaceError: WorkspaceError,
      sourceCheckpointBatchSha256: () => "0".repeat(64),
    },
  });
  const workspace = {
    loadNextSourceCheckpoint: () => done ? null : {
      sourceKey: "synthetic", phase: "record_scan", byteOffset: 0, lineOrdinal: 0,
      checkpointSeq: 0, parserState: { pendingToolCounts: {} },
    },
    sourceOpenTaskKeys: () => [],
    resourceUsage: () => snapshot,
    commitSourceBatch: async (batch) => {
      batches.push(batch);
      done = batch.next.phase === "complete";
      return { checkpoint: { ...batch.next, checkpointSeq: 1 } };
    },
    markPoisoned: () => {},
  };
  await context.populateCheckpointedCodexSources({
    workspace,
    sourcePlan: {
      sources: [{ sourceKey: "synthetic", prefixBytes: 1, parentSourceKey: null }],
      startAt: "2026-01-01T00:00:00.000Z", endAt: "2026-01-02T00:00:00.000Z",
    },
    secret: Buffer.alloc(32),
    resourceGuard: { limits: { maximumLineBytes: 1024 }, durableSnapshot: () => snapshot },
  });
  return batches.at(-1);
}

test("checkpoint line selection preserves exact substring and oversized behavior", async () => {
  const lines = [
    "", "ordinary text", "雪🙂", '"type": "token_count"', '"TYPE":"token_count"',
    String.raw`\\"type\\":\\"token_count\\"`,
    '"type":"token_count_extra"', '"type":"function_call"suffix',
    '"type":"function_call""type":"local_shell_call"',
    '"type":"function_call"type":"local_shell_call"',
    JSON.stringify({ text: '"type":"token_count"' }),
    "\0\ud800" + '"type":"mcp_call"' + "\udfff",
    ...needles.flatMap((needle) => [
      needle, `雪prefix${needle}🙂suffix`, `x${needle}${needle}y`,
    ]),
    "雪".repeat(100_000) + '"type":"function_call"',
    '"type":"function_call"' + "🙂".repeat(100_000),
    "雪".repeat(100_000),
  ];
  for (const line of lines) {
    const matched = needles.some((needle) => line.includes(needle));
    const accountingMatched = accounting.some((needle) => line.includes(needle));
    if (accountingMatched) {
      await assert.rejects(() => scanSyntheticLine("!" + line), {
        code: "codex_rollout_content_invalid",
      });
    } else {
      const batch = await scanSyntheticLine("!" + line);
      assert.deepEqual(batch.diagnosticDeltas, matched ? [{ code: "malformed_lines", count: 1 }] : []);
    }
  }
  const oversized = await scanSyntheticLine(null);
  assert.equal(oversized.resourceDeltas.oversizedIrrelevantLines, 1);
  assert.deepEqual(oversized.diagnosticDeltas, []);
});
