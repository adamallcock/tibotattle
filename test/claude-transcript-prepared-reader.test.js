import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { localExportSourcePipeline } from "../src/local-node-runtime.js";
import { createExportResourceGuard } from "../src/export-resource-policy.js";

const api = localExportSourcePipeline.claudeTranscriptExport;
const secret = Buffer.alloc(32, 43);
const otherSecret = Buffer.alloc(32, 44);
const guard = () => createExportResourceGuard({ scope: "export_set" });
const startAt = "2026-07-24T12:00:00.000Z";
const endAt = "2026-07-24T13:00:00.000Z";

function row(index) {
  return JSON.stringify({
    type: "assistant", sessionId: "synthetic-session", timestamp: startAt,
    message: {
      id: "synthetic-message-" + index, model: "claude-opus-4-8",
      content: [{ type: "tool_use", id: "synthetic-tool-" + index, name: "Read" }],
      usage: { input_tokens: 1, cache_read_input_tokens: 2, cache_creation_input_tokens: 3, output_tokens: 4 },
    },
  });
}

async function fixture({ multiCost = false } = {}) {
  const root = await mkdtemp(join(tmpdir(), "claude-prepared-reader-"));
  const path = join(root, "synthetic.jsonl");
  const lines = [row(1), row(2), row(3)];
  if (multiCost) {
    const first = JSON.parse(lines[0]);
    first.message.usage.iterations = [
      { type: "message", model: "claude-opus-4-8", input_tokens: 1,
        cache_read_input_tokens: 2, cache_creation_input_tokens: 3, output_tokens: 2 },
      { type: "fallback_message", model: "claude-sonnet-4-6", input_tokens: 1,
        cache_read_input_tokens: 2, cache_creation_input_tokens: 3, output_tokens: 2 },
    ];
    lines[0] = JSON.stringify(first);
  }
  await writeFile(path, lines.join("\n") + "\n");
  try {
    const plan = await api.createClaudeTranscriptExportSourcePlan({
      projectsDirectory: root, startAt, endAt, secret, resourceGuard: guard(),
    });
    return { root, path, lines, plan, sourceKey: plan.sources[0].sourceKey };
  } catch (error) {
    await rm(root, { recursive: true, force: true });
    throw error;
  }
}

test("prepared Claude reads match raw batches and bind the snapshot and secret", async () => {
  const value = await fixture();
  try {
    const { plan, sourceKey } = value;
    const mutable = structuredClone(plan);
    const reader = api.prepareClaudeTranscriptWorkspaceReader(mutable, sourceKey, { secret });
    mutable.sources[0].selections[0].toolClassCounts.file_search += 99;
    assert.throws(() => api.prepareClaudeTranscriptWorkspaceReader(mutable, sourceKey, { secret }), {
      code: "claude_transcript_export_plan_invalid",
    });
    assert.throws(() => api.prepareClaudeTranscriptWorkspaceReader(plan, sourceKey, { secret: otherSecret }), {
      code: "claude_transcript_export_plan_invalid",
    });
    let cursor = api.createClaudeTranscriptExportCursor(plan, sourceKey, { secret });
    await assert.rejects(reader.scan({ secret: otherSecret, cursor, resourceGuard: guard() }), {
      code: "claude_transcript_export_plan_invalid",
    });
    await assert.rejects(reader.verify({ secret: otherSecret, resourceGuard: guard() }), {
      code: "claude_transcript_export_plan_invalid",
    });
    for (let i = 0; i < 3; i += 1) {
      const options = { secret, cursor, maximumCandidateRecords: 1, resourceGuard: guard() };
      const actual = await reader.scan(options);
      const expected = await api.scanClaudeTranscriptExportSource(plan, sourceKey, {
        ...options, resourceGuard: guard(), verifyWholePrefix: false,
      });
      assert.deepEqual(actual, expected);
      if (i === 0) {
        actual.candidates[0].toolClassCounts.file_search += 10;
        await assert.rejects(reader.scan({ ...options, resourceGuard: guard() }), {
          code: "claude_transcript_export_cursor_invalid",
        });
      }
      cursor = actual.cursor;
    }
    assert.equal((await reader.verify({ secret, cursor, resourceGuard: guard() })).complete, true);
    await assert.rejects(api.scanClaudeTranscriptExportSource(mutable, sourceKey, {
      secret, cursor, resourceGuard: guard(),
    }), { code: "claude_transcript_export_plan_invalid" });
  } finally {
    await rm(value.root, { recursive: true, force: true });
  }
});

test("prepared Claude reads check resumed cursors and verify the final frozen prefix", async () => {
  const value = await fixture();
  try {
    const { plan, sourceKey, lines, path } = value;
    const reader = api.prepareClaudeTranscriptWorkspaceReader(plan, sourceKey, { secret });
    const initial = api.createClaudeTranscriptExportCursor(plan, sourceKey, { secret });
    const wrong = { ...initial, nextByte: Buffer.byteLength(lines[0] + "\n"), nextLineOrdinal: 1 };
    await assert.rejects(reader.scan({ secret, cursor: wrong, resourceGuard: guard() }), {
      code: "claude_transcript_export_cursor_invalid",
    });
    const first = await reader.scan({ secret, cursor: initial, maximumCandidateRecords: 1, resourceGuard: guard() });
    await writeFile(path, lines.join("\n").replace("synthetic-session", "synthetic-sessioN") + "\n");
    await assert.rejects(reader.verify({ secret, cursor: first.cursor, resourceGuard: guard() }), {
      code: "claude_transcript_export_source_changed",
    });
  } finally {
    await rm(value.root, { recursive: true, force: true });
  }
});

test("a fresh prepared reader resumes a multi-cost line and protects its returned cursor", async () => {
  const value = await fixture({ multiCost: true });
  try {
    const { plan, sourceKey } = value;
    const initial = api.createClaudeTranscriptExportCursor(plan, sourceKey, { secret });
    const reader = api.prepareClaudeTranscriptWorkspaceReader(plan, sourceKey, { secret });
    const first = await reader.scan({ secret, cursor: initial, maximumCandidateRecords: 1, resourceGuard: guard() });
    assert.equal(first.cursor.nextByte, 0);
    assert.equal(first.cursor.nextLineOrdinal, 1);
    assert.equal(first.cursor.nextCostOrdinal, 1);
    const saved = structuredClone(first.cursor);
    first.cursor.nextCostOrdinal = 0;
    await assert.rejects(reader.scan({
      secret, cursor: first.cursor, maximumCandidateRecords: 1, resourceGuard: guard(),
    }), { code: "claude_transcript_export_cursor_invalid" });

    const resumed = api.prepareClaudeTranscriptWorkspaceReader(plan, sourceKey, { secret });
    const options = { secret, cursor: saved, maximumCandidateRecords: 1 };
    const actual = await resumed.scan({ ...options, resourceGuard: guard() });
    const expected = await api.scanClaudeTranscriptExportSource(plan, sourceKey, {
      ...options, resourceGuard: guard(), verifyWholePrefix: false,
    });
    assert.deepEqual(actual, expected);
    assert.equal(actual.cursor.nextCostOrdinal, 0);
    assert.equal(actual.cursor.nextLineOrdinal, 2);
    assert.deepEqual(await reader.scan({ ...options, resourceGuard: guard() }), expected);
  } finally {
    await rm(value.root, { recursive: true, force: true });
  }
});

test("a failed prepared scan can retry the same cursor after the source is restored", async () => {
  const value = await fixture({ multiCost: true });
  try {
    const { plan, sourceKey, path, lines } = value;
    const reader = api.prepareClaudeTranscriptWorkspaceReader(plan, sourceKey, { secret });
    const initial = api.createClaudeTranscriptExportCursor(plan, sourceKey, { secret });
    const first = await reader.scan({ secret, cursor: initial, maximumCandidateRecords: 1, resourceGuard: guard() });
    const options = { secret, cursor: first.cursor, maximumCandidateRecords: 1 };
    const original = lines.join("\n") + "\n";
    await writeFile(path, original.replace("synthetic-message-1", "synthetic-message-X"));
    await assert.rejects(reader.scan({ ...options, resourceGuard: guard() }), {
      code: "claude_transcript_export_record_invalid",
    });
    await writeFile(path, original);
    const actual = await reader.scan({ ...options, resourceGuard: guard() });
    const expected = await api.scanClaudeTranscriptExportSource(plan, sourceKey, {
      ...options, resourceGuard: guard(), verifyWholePrefix: false,
    });
    assert.deepEqual(actual, expected);
    assert.equal((await reader.verify({ secret, cursor: actual.cursor, resourceGuard: guard() })).complete, false);
  } finally {
    await rm(value.root, { recursive: true, force: true });
  }
});
