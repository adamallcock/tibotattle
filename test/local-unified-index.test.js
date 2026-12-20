import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fsPromises, {
  appendFile,
  chmod,
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readFile,
  readdir,
  rm,
  stat,
  symlink,
  unlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { link } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { Worker } from "node:worker_threads";

import { REVIEWED_MODEL_CATALOG, guardCatalogToken } from "@app-usagemonitor/telemetry-contract";

import { readCacheImpacts } from "../src/cache-switch-impact.js";
import { buildLocalCompanionSnapshot } from "../src/local-companion-data.js";
import { readLocalUnifiedCompanionProjection } from "../src/local-unified-companion-source.js";
import { createLocalUnifiedAccountingSource } from "../src/local-unified-accounting-source.js";

import {
  balanceComponents,
  createLocalUnifiedIndexWorkerBatchControl,
  createLocalUnifiedIndexProgressPump,
  defaultRebuildWorkerCount,
  LOCAL_UNIFIED_INDEX_WORKER_BATCH_EVENTS,
  LOCAL_UNIFIED_INDEX_WORKER_BATCH_WINDOW,
  lineageComponents,
  localUnifiedIndexStageFile,
  localUnifiedIndexWorkerBatchControlSnapshot,
  modelDeclaration,
  rebuildLocalUnifiedIndex,
  releaseLocalUnifiedIndexWorkerBatch,
} from "../src/local-unified-index-build.js";
import {
  extractRolloutUsage,
  extractRolloutWorkContexts,
  parseCompactionPrefix,
  resolveLogicalRolloutHeads,
  rolloutContentQuarantineReason,
  salvagePartialTokenCount,
} from "../src/local-unified-index-extract.js";
import {
  classifySource,
  ingestLocalUnifiedIndexIncrement,
} from "../src/local-unified-index-ingest.js";
import {
  createLocalUnifiedIndexSecondaryIndexes,
  createLocalUnifiedIndexModelTokenEpochFile,
  createUnifiedIndexWriter,
  beginUnifiedIndexGeneration,
  defaultLocalUnifiedIndexModelTokenEpochPath,
  defaultLocalUnifiedIndexRecoveryLockPath,
  inspectLocalUnifiedIndex,
  inspectLocalUnifiedIndexModelTokenEpochFile,
  inspectLocalUnifiedIndexModelTokenEpochFileForWrite,
  isLocalUnifiedIndexBoundaryParserVersion,
  LOCAL_UNIFIED_INDEX_MINIMUM_READER_USER_VERSION,
  LOCAL_UNIFIED_INDEX_MINIMUM_WRITER_USER_VERSION,
  LOCAL_UNIFIED_INDEX_MODEL_TOKEN_EPOCH_META_KEY,
  LOCAL_UNIFIED_INDEX_MODEL_TOKEN_EPOCH_SCHEMA_VERSION,
  LOCAL_UNIFIED_INDEX_PARSER_VERSION,
  LOCAL_UNIFIED_INDEX_USER_VERSION,
  localDigest,
  localUnifiedIndexModelTokenEpochCandidate,
  localUnifiedIndexModelTokenEpochFileBytes,
  localUnifiedIndexModelTokenEpochStamp,
  planLocalUnifiedIndexModelTokenEpoch,
  readLocalUnifiedIndexModelTokenEpochAuthority,
  readLocalUnifiedIndexModelTokenEpochEvidence,
  readLocalUnifiedIndexModelTokenEpochMeta,
  UNIFIED_MODEL_EVIDENCE_JOIN,
  UNIFIED_MODEL_EVIDENCE_SQL,
  openLocalUnifiedIndex,
  OUTCOMES,
  outcomeOrdinal,
  publishStagedUnifiedIndex,
  readUnifiedIndexAggregate,
  readUnifiedIndexGenerationDescriptor,
  REASONING_EFFORTS,
  reasoningEffortOrdinal,
  sessionLocal,
  withReadOnlyUnifiedIndex,
} from "../src/local-unified-index.js";
import { readLocalUnifiedWindowBreakdown } from "../src/local-unified-window-breakdown.js";

const CONTRACT = "usage-event-v0.2";

function runWindowsPublicationChild({ failPublishedFileSync = false } = {}) {
  const moduleUrl = new URL("../src/local-unified-index.js", import.meta.url).href;
  const source = `
    import { createRequire, syncBuiltinESMExports } from "node:module";
    import { lstat, mkdtemp, rm, writeFile } from "node:fs/promises";
    import { tmpdir } from "node:os";
    import { basename, join } from "node:path";

    const require = createRequire(import.meta.url);
    const promises = require("node:fs/promises");
    const originalOpen = promises.open;
    const syncedFiles = [];
    const failPublishedFileSync = ${JSON.stringify(failPublishedFileSync)};
    promises.open = async (path, ...rest) => {
      const metadata = await promises.lstat(path);
      if (metadata.isDirectory()) {
        const error = new Error("directory open unavailable");
        error.code = "EPERM";
        throw error;
      }
      const handle = await originalOpen(path, ...rest);
      const sync = handle.sync.bind(handle);
      handle.sync = async (...syncArguments) => {
        const fileName = basename(path);
        syncedFiles.push(fileName);
        if (failPublishedFileSync && fileName === "published-index.sqlite") {
          const error = new Error("published file sync failed");
          error.code = "EIO";
          throw error;
        }
        return sync(...syncArguments);
      };
      return handle;
    };
    syncBuiltinESMExports();
    Object.defineProperty(process, "platform", {
      value: "win32",
      configurable: true,
    });
    const { publishStagedUnifiedIndex } = await import(${JSON.stringify(moduleUrl)});
    const root = await mkdtemp(join(tmpdir(), "unified-index-win-publish-"));
    const stageFile = join(root, "stage.sqlite");
    const indexFile = join(root, "published-index.sqlite");
    try {
      await writeFile(stageFile, "synthetic");
      await publishStagedUnifiedIndex(stageFile, indexFile);
      process.stdout.write(\`published:\${syncedFiles.join(",")}\`);
    } catch (error) {
      const target = await lstat(indexFile).then(
        () => "target_present",
        (failure) => failure?.code === "ENOENT" ? "target_absent" : "target_unknown",
      );
      const stage = await lstat(stageFile).then(
        () => "stage_present",
        (failure) => failure?.code === "ENOENT" ? "stage_absent" : "stage_unknown",
      );
      process.stdout.write(
        \`failed:\${error?.code ?? "unclassified"}:\${error?.published === true ? "published" : "unpublished"}:\${target}:\${stage}:\${syncedFiles.join(",")}\`,
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  `;
  return spawnSync(process.execPath, ["--input-type=module", "--eval", source], {
    cwd: process.cwd(),
    encoding: "utf8",
  });
}

test("Windows staged publication records exact file flushes when directory fsync is unavailable", () => {
  const result = runWindowsPublicationChild();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "published:stage.sqlite,published-index.sqlite");
});

test("a post-rename unified-index file sync failure remains durability uncertainty", () => {
  const result = runWindowsPublicationChild({ failPublishedFileSync: true });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(
    result.stdout,
    "failed:local_unified_index_publication_durability_uncertain:published:target_present:stage_absent:stage.sqlite,published-index.sqlite",
  );
});

test("worker batches bound synchronous companion write turns", () => {
  assert.equal(LOCAL_UNIFIED_INDEX_WORKER_BATCH_EVENTS, 500);
  assert.equal(LOCAL_UNIFIED_INDEX_WORKER_BATCH_WINDOW, 2);
});

test("progress pump retains one latest snapshot across many small sources", async () => {
  let releaseFirst;
  let markStarted;
  const started = new Promise((resolve) => {
    markStarted = resolve;
  });
  const firstBlocked = new Promise((resolve) => {
    releaseFirst = resolve;
  });
  const delivered = [];
  const pump = createLocalUnifiedIndexProgressPump(async (progress) => {
    delivered.push(progress.sourcesScanned);
    if (progress.sourcesScanned === 1) {
      markStarted();
      await firstBlocked;
    }
  });

  pump.offer({ sourcesScanned: 1 });
  await started;
  for (let source = 2; source <= 5_000; source += 1) {
    pump.offer({ sourcesScanned: source });
  }
  assert.deepEqual(delivered, [1]);
  releaseFirst();
  await pump.drain();
  assert.deepEqual(delivered, [1, 5_000]);
});

test("progress pump drains its final snapshot before propagating callback failure", async () => {
  const expected = new Error("synthetic progress failure");
  const delivered = [];
  const pump = createLocalUnifiedIndexProgressPump((progress) => {
    delivered.push(progress.sourcesScanned);
    if (progress.sourcesScanned === 1) throw expected;
  });
  pump.offer({ sourcesScanned: 1 });
  pump.offer({ sourcesScanned: 2 });
  await assert.rejects(pump.drain(), (error) => error === expected);
  assert.deepEqual(delivered, [1, 2]);
});

test("direct rebuild bounds callbacks across many small sources", async () => {
  const sourceCount = 160;
  const files = Object.fromEntries(Array.from({ length: sourceCount }, (_, index) => {
    const sessionId = `00000000-0000-4000-8000-${(index + 1)
      .toString(16).padStart(12, "0")}`;
    return [
      canonicalRolloutName("2026-07-25T00-00-00", sessionId),
      [
        sessionMeta(sessionId),
        turnContext("2026-07-25T00:00:00.500Z", "gpt-5.6-sol"),
        tokenCount("2026-07-25T00:00:01.000Z", usage(index + 1), usage(1)),
      ],
    ];
  }));
  const { root } = await corpus(files);
  const progress = [];
  try {
    const result = await build(root, {
      workerCount: 1,
      onProgress: (value) => progress.push(value.sourcesScanned),
    });
    assert.equal(result.sourcesScanned, sourceCount);
    assert.equal(progress[0], 0);
    assert.equal(progress.at(-1), sourceCount);
    assert.ok(
      progress.length < sourceCount / 4,
      `${progress.length} callbacks were not bounded relative to ${sourceCount} sources`,
    );
  } finally {
    await rm(root, { recursive: true });
  }
});

test("automatic rebuild workers reserve the companion and outer worker CPUs", () => {
  for (const [parallelism, expected] of [
    [1, 1],
    [3, 1],
    [4, 1],
    [5, 2],
    [8, 5],
    [9, 6],
    [64, 6],
  ]) {
    assert.equal(defaultRebuildWorkerCount(parallelism), expected, `${parallelism} CPUs`);
  }
  assert.throws(() => defaultRebuildWorkerCount(0), /positive safe integer/u);
  assert.throws(() => defaultRebuildWorkerCount(1.5), /positive safe integer/u);
});
const THREAD_ONE = "11111111-1111-4111-8111-111111111111";
const THREAD_TWO = "22222222-2222-4222-8222-222222222222";
const ROLLOUT_TWO = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const ROLLOUT_THREE = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

function canonicalRolloutName(timestamp, threadId, rolloutId = null) {
  return `rollout-${timestamp}-${threadId}${rolloutId === null ? "" : `_${rolloutId}`}.jsonl`;
}

function paginatedSessionMeta(sessionId, {
  ordinal,
  baseRolloutId,
  endOrdinalExclusive,
  endByteOffset,
  parentId = null,
} = {}) {
  return JSON.stringify({
    ordinal,
    timestamp: "2026-07-25T00:00:00.000Z",
    type: "session_meta",
    payload: {
      id: sessionId,
      session_id: sessionId,
      history_mode: "paginated",
      history_base: {
        thread_id: baseRolloutId,
        end_ordinal_exclusive: endOrdinalExclusive,
        end_byte_offset: endByteOffset,
      },
      ...(parentId === null ? {} : {
        forked_from_id: parentId,
        parent_thread_id: parentId,
      }),
      thread_source: "user",
      originator: "codex_cli_rs",
    },
  });
}

function paginatedResetSessionMeta(sessionId, { ordinal = 0, parentId = null } = {}) {
  return JSON.stringify({
    ordinal,
    timestamp: "2026-07-25T00:00:00.000Z",
    type: "session_meta",
    payload: {
      id: sessionId,
      session_id: sessionId,
      history_mode: "paginated",
      ...(parentId === null ? {} : {
        forked_from_id: parentId,
        parent_thread_id: parentId,
      }),
      thread_source: "user",
      originator: "codex_cli_rs",
    },
  });
}

function jsonlBytes(lines) {
  return Buffer.byteLength(`${lines.join("\n")}\n`);
}

function sessionMeta(sessionId, { parentId = null, threadSource = "user", source } = {}) {
  return JSON.stringify({
    timestamp: "2026-07-25T00:00:00.000Z",
    type: "session_meta",
    payload: {
      id: sessionId,
      session_id: sessionId,
      ...(parentId === null ? {} : { forked_from_id: parentId, parent_thread_id: parentId }),
      thread_source: threadSource,
      ...(source === undefined ? {} : { source }),
      originator: "codex_cli_rs",
      cwd: "/Users/nobody/project",
    },
  });
}

function turnContext(timestamp, model, effort = "high") {
  return JSON.stringify({
    timestamp,
    type: "turn_context",
    payload: {
      turn_id: "turn-1",
      cwd: "/Users/nobody/project",
      model,
      effort,
      summary: "auto",
      collaboration_mode: {
        mode: "default",
        settings: { developer_instructions: "SECRET INSTRUCTIONS DO NOT INDEX" },
      },
    },
  });
}

function threadSettings(timestamp, serviceTier) {
  return JSON.stringify({
    timestamp,
    type: "event_msg",
    payload: {
      type: "thread_settings_applied",
      thread_settings: { service_tier: serviceTier, reasoning_effort: "medium" },
    },
  });
}

function toolCall(timestamp, payload) {
  return JSON.stringify({
    timestamp,
    type: "response_item",
    payload,
  });
}

function tokenCount(timestamp, total, last, { usedPercent = null } = {}) {
  return JSON.stringify({
    timestamp,
    type: "event_msg",
    payload: {
      type: "token_count",
      info: { total_token_usage: total, last_token_usage: last },
      ...(usedPercent === null ? {} : {
        rate_limits: {
          limit_id: "codex",
          plan_type: "pro",
          primary: {
            used_percent: usedPercent,
            window_minutes: 10_080,
            resets_at: 1_785_258_363,
          },
        },
      }),
    },
  });
}

function tokenCountTotalOnly(timestamp, total) {
  return JSON.stringify({
    timestamp,
    type: "event_msg",
    payload: { type: "token_count", info: { total_token_usage: total } },
  });
}

function compacted(timestamp, paddingBytes = 0, ordinal = null) {
  return JSON.stringify({
    timestamp,
    ...(ordinal === null ? {} : { ordinal }),
    type: "compacted",
    payload: {
      message: "SECRET COMPACTION SUMMARY DO NOT INDEX",
      replacement_history: [{
        role: "user",
        content: "SECRET REPLACEMENT HISTORY DO NOT INDEX",
      }],
      padding: "p".repeat(paddingBytes),
    },
  });
}

function usage(input, output = 0, cached = 0, write = 0, reasoning = 0) {
  return {
    input_tokens: input,
    cached_input_tokens: cached,
    cache_write_input_tokens: write,
    output_tokens: output,
    reasoning_output_tokens: reasoning,
    total_tokens: input + output,
  };
}

async function corpus(files) {
  const root = await mkdtemp(join(tmpdir(), "unified-index-"));
  const sessions = join(root, "sessions", "2026", "07", "25");
  await mkdir(sessions, { recursive: true });
  for (const [name, lines] of Object.entries(files)) {
    await writeFile(join(sessions, name), `${lines.join("\n")}\n`);
  }
  return { root, sessions };
}

async function build(root, extra = {}) {
  return rebuildLocalUnifiedIndex({
    codexHome: root,
    indexFile: join(root, "index.sqlite"),
    secretFile: join(root, "salt"),
    contractVersion: CONTRACT,
    ...extra,
  });
}

function instrumentReadOnlyIndex(indexFile, {
  failRollback = false,
  failClose = false,
} = {}) {
  const calls = [];
  const connection = openLocalUnifiedIndex(indexFile, { readOnly: true });
  const cleanupError = new Error("synthetic read-only cleanup failure");
  return {
    calls,
    cleanupError,
    database: {
      get isOpen() {
        return connection.isOpen;
      },
      exec(sql) {
        calls.push(sql);
        if (failRollback && sql === "ROLLBACK") throw cleanupError;
        return connection.exec(sql);
      },
      prepare(...args) {
        return connection.prepare(...args);
      },
      close() {
        calls.push("close");
        connection.close();
        if (failClose) throw cleanupError;
      },
    },
  };
}

test("read-only unified-index transactions stay open through async callbacks and clean up in order", async () => {
  const { root } = await corpus({
    "rollout-2026-07-25T00-00-00-read-only-helper.jsonl": [
      sessionMeta("session-read-only-helper"),
      turnContext("2026-07-25T00:00:00.000Z", "gpt-5.6-sol"),
      tokenCount("2026-07-25T00:00:01.000Z", usage(100), usage(100)),
    ],
  });
  try {
    await build(root);
    const indexFile = join(root, "index.sqlite");
    const instrumented = instrumentReadOnlyIndex(indexFile);
    const result = await withReadOnlyUnifiedIndex(
      indexFile,
      async ({ database, generation }) => {
        assert.equal(database.isOpen, true);
        assert.equal(generation.status, "complete");
        await new Promise((resolve) => setImmediate(resolve));
        assert.equal(database.isOpen, true);
        return generation.id;
      },
      { openIndex: () => instrumented.database },
    );
    assert.equal(result, 1);
    assert.deepEqual(instrumented.calls, ["BEGIN", "ROLLBACK", "close"]);

    await assert.rejects(
      withReadOnlyUnifiedIndex(indexFile, ({ database }) =>
        database.exec("CREATE TABLE forbidden_read_only_write(value INTEGER)")),
      (error) => error.code === "ERR_SQLITE_ERROR"
        && /readonly database/u.test(error.message),
    );

    const primary = new Error("synthetic callback failure");
    const primaryInstrumented = instrumentReadOnlyIndex(indexFile, { failRollback: true });
    await assert.rejects(
      withReadOnlyUnifiedIndex(
        indexFile,
        async () => {
          await new Promise((resolve) => setImmediate(resolve));
          throw primary;
        },
        { openIndex: () => primaryInstrumented.database },
      ),
      (error) => error === primary,
    );
    assert.deepEqual(primaryInstrumented.calls, ["BEGIN", "ROLLBACK", "close"]);

    const cleanupInstrumented = instrumentReadOnlyIndex(indexFile, { failRollback: true });
    await assert.rejects(
      withReadOnlyUnifiedIndex(
        indexFile,
        () => "result",
        { openIndex: () => cleanupInstrumented.database },
      ),
      (error) => error === cleanupInstrumented.cleanupError,
    );
    assert.deepEqual(cleanupInstrumented.calls, ["BEGIN", "ROLLBACK", "close"]);

    const closeInstrumented = instrumentReadOnlyIndex(indexFile, { failClose: true });
    await assert.rejects(
      withReadOnlyUnifiedIndex(
        indexFile,
        () => "result",
        { openIndex: () => closeInstrumented.database },
      ),
      (error) => error === closeInstrumented.cleanupError,
    );
    assert.deepEqual(closeInstrumented.calls, ["BEGIN", "ROLLBACK", "close"]);

    const primaryWithCloseFailure = new Error("synthetic callback close failure");
    const primaryCloseInstrumented = instrumentReadOnlyIndex(indexFile, { failClose: true });
    await assert.rejects(
      withReadOnlyUnifiedIndex(
        indexFile,
        () => {
          throw primaryWithCloseFailure;
        },
        { openIndex: () => primaryCloseInstrumented.database },
      ),
      (error) => error === primaryWithCloseFailure,
    );
    assert.deepEqual(primaryCloseInstrumented.calls, ["BEGIN", "ROLLBACK", "close"]);
  } finally {
    await rm(root, { recursive: true });
  }
});

function promiseWithin(promise, timeoutMs, message) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(message)), timeoutMs);
    }),
  ]).finally(() => clearTimeout(timer));
}

async function abortWhenStageGenerationFinalizes(
  stageFile,
  controller,
  { timeoutMs = 2_000, afterGenerationId = 0 } = {},
) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    let database = null;
    try {
      // This is a test-only observer of an already-known synthetic stage, not
      // a production index reader. Never wait synchronously for its exclusive
      // writer: that writer needs this event loop to finish and close. A busy
      // stage is retried after yielding, within the same bounded deadline.
      database = new DatabaseSync(stageFile, { readOnly: true, timeout: 0 });
      const status = database.prepare(`
        SELECT status FROM index_generation WHERE id > ?
        ORDER BY id DESC LIMIT 1`).get(afterGenerationId)?.status ?? null;
      if (["complete", "partial"].includes(status)) {
        controller.abort();
        return status;
      }
    } catch {
      // The stage is absent, incomplete, or momentarily locked. It becomes a
      // readable terminal generation only after the writer's final commit.
    } finally {
      try {
        database?.close();
      } catch {
        // A failed read-only probe does not own the writer or publication.
      }
    }
    await new Promise((resolve) => setImmediate(resolve));
  }
  throw new Error("stage generation did not finalize before publication");
}

async function waitForBatchControl(control, predicate, message) {
  const deadline = Date.now() + 2_000;
  while (Date.now() < deadline) {
    const snapshot = localUnifiedIndexWorkerBatchControlSnapshot(control);
    if (predicate(snapshot)) return snapshot;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(message);
}

function parserWorkerData(source, batchControl) {
  return {
    batchEvents: LOCAL_UNIFIED_INDEX_WORKER_BATCH_EVENTS,
    batchControl: batchControl.buffer,
    batchWindow: LOCAL_UNIFIED_INDEX_WORKER_BATCH_WINDOW,
    components: [[{
      path: source.path,
      size: source.size,
      sessionId: THREAD_ONE,
      parentId: null,
      isFork: false,
      isInlineFork: false,
      historyMode: "legacy",
      historyBase: null,
      startOrdinal: 0,
      rolloutId: null,
      rolloutKey: source.path,
      dev: source.dev,
      ino: source.ino,
      birthtimeMs: source.birthtimeMs,
      mtimeMs: source.mtimeMs,
      ctimeMs: source.ctimeMs,
    }]],
  };
}

test("parser worker blocks at its acknowledgement window and resumes without deadlock", async () => {
  const startMs = Date.parse("2026-07-25T00:00:01.000Z");
  const { root, sessions } = await corpus({
    [canonicalRolloutName("2026-07-25T00-00-00", THREAD_ONE)]: [
      sessionMeta(THREAD_ONE),
      turnContext("2026-07-25T00:00:00.500Z", "gpt-5.6-sol"),
      ...Array.from({ length: 1_600 }, (_, index) => tokenCount(
        new Date(startMs + index).toISOString(),
        usage(index + 1),
        usage(1),
      )),
    ],
  });
  const path = join(
    sessions,
    canonicalRolloutName("2026-07-25T00-00-00", THREAD_ONE),
  );
  const source = { path, ...await stat(path) };
  const control = createLocalUnifiedIndexWorkerBatchControl();
  const batches = [];
  let acknowledge = false;
  const worker = new Worker(
    new URL("../src/local-unified-index-worker.js", import.meta.url),
    { workerData: parserWorkerData(source, control), execArgv: [] },
  );
  worker.on("message", (message) => {
    if (message.type !== "batch") return;
    batches.push(message);
    if (acknowledge) releaseLocalUnifiedIndexWorkerBatch(control);
  });
  const exited = new Promise((resolve, reject) => {
    worker.once("error", reject);
    worker.once("exit", resolve);
  });
  try {
    const blocked = await waitForBatchControl(
      control,
      (snapshot) => snapshot.waitCount > 0
        && snapshot.outstanding === LOCAL_UNIFIED_INDEX_WORKER_BATCH_WINDOW
        && batches.length === LOCAL_UNIFIED_INDEX_WORKER_BATCH_WINDOW,
      "parser did not block at its acknowledgement window",
    );
    assert.deepEqual(blocked, {
      credits: 0,
      outstanding: 2,
      peakOutstanding: 2,
      waitCount: blocked.waitCount,
      window: 2,
    });

    acknowledge = true;
    for (let index = 0; index < blocked.outstanding; index += 1) {
      releaseLocalUnifiedIndexWorkerBatch(control);
    }
    assert.equal(
      await promiseWithin(exited, 2_000, "acknowledged parser worker did not exit"),
      0,
    );
    assert.equal(batches.reduce((sum, batch) => sum + batch.events.length, 0), 1_600);
    assert.equal(batches.at(-1).final, true);
    const finished = localUnifiedIndexWorkerBatchControlSnapshot(control);
    assert.equal(finished.outstanding, 0);
    assert.equal(finished.credits, finished.window);
    assert.equal(finished.peakOutstanding, finished.window);
  } finally {
    if (worker.threadId !== -1) await worker.terminate();
    await rm(root, { recursive: true });
  }
});

test("blocked parser termination and pre-batch failure do not await credits", async () => {
  const startMs = Date.parse("2026-07-25T00:00:01.000Z");
  const { root, sessions } = await corpus({
    [canonicalRolloutName("2026-07-25T00-00-00", THREAD_ONE)]: [
      sessionMeta(THREAD_ONE),
      turnContext("2026-07-25T00:00:00.500Z", "gpt-5.6-sol"),
      ...Array.from({ length: 1_600 }, (_, index) => tokenCount(
        new Date(startMs + index).toISOString(),
        usage(index + 1),
        usage(1),
      )),
    ],
  });
  const path = join(
    sessions,
    canonicalRolloutName("2026-07-25T00-00-00", THREAD_ONE),
  );
  const source = { path, ...await stat(path) };
  const blockedControl = createLocalUnifiedIndexWorkerBatchControl();
  const blockedWorker = new Worker(
    new URL("../src/local-unified-index-worker.js", import.meta.url),
    { workerData: parserWorkerData(source, blockedControl), execArgv: [] },
  );
  let failedWorker = null;
  try {
    await waitForBatchControl(
      blockedControl,
      (snapshot) => snapshot.waitCount > 0
        && snapshot.outstanding === LOCAL_UNIFIED_INDEX_WORKER_BATCH_WINDOW,
      "parser did not reach the blocked state before termination",
    );
    const terminationCode = await promiseWithin(
      blockedWorker.terminate(),
      2_000,
      "blocked parser worker did not terminate",
    );
    assert.notEqual(terminationCode, 0);

    const failedControl = createLocalUnifiedIndexWorkerBatchControl({
      initialCredits: 0,
    });
    failedWorker = new Worker(
      new URL("../src/local-unified-index-worker.js", import.meta.url),
      {
        workerData: {
          batchEvents: LOCAL_UNIFIED_INDEX_WORKER_BATCH_EVENTS,
          batchControl: failedControl.buffer,
          batchWindow: LOCAL_UNIFIED_INDEX_WORKER_BATCH_WINDOW,
          components: null,
        },
        execArgv: [],
      },
    );
    let failureMessage = null;
    failedWorker.on("message", (message) => {
      failureMessage = message;
    });
    const failedExit = new Promise((resolve, reject) => {
      failedWorker.once("error", reject);
      failedWorker.once("exit", resolve);
    });
    assert.equal(
      await promiseWithin(failedExit, 2_000, "invalid parser worker did not exit"),
      1,
    );
    assert.equal(failureMessage?.type, "failed");
    assert.deepEqual(localUnifiedIndexWorkerBatchControlSnapshot(failedControl), {
      credits: 0,
      outstanding: 0,
      peakOutstanding: 0,
      waitCount: 0,
      window: 2,
    });
  } finally {
    if (blockedWorker.threadId !== -1) await blockedWorker.terminate();
    if (failedWorker !== null && failedWorker.threadId !== -1) {
      await failedWorker.terminate();
    }
    await rm(root, { recursive: true });
  }
});

test("direct rebuild reports record progress before a large source completes", async () => {
  const startMs = Date.parse("2026-07-25T00:00:01.000Z");
  const lines = [
    sessionMeta(THREAD_ONE),
    turnContext("2026-07-25T00:00:00.500Z", "gpt-5.6-sol"),
    ...Array.from({ length: 600 }, (_, index) => tokenCount(
      new Date(startMs + index).toISOString(),
      usage(index + 1),
      usage(1),
    )),
  ];
  const { root } = await corpus({
    [canonicalRolloutName("2026-07-25T00-00-00", THREAD_ONE)]: lines,
  });
  const progress = [];
  try {
    const result = await build(root, {
      workerCount: 1,
      onProgress(value) {
        progress.push({
          sources: value.sources,
          sourcesScanned: value.sourcesScanned,
          usageEvents: value.usageEvents,
        });
      },
    });
    assert.equal(result.usageEvents, 600);
    assert.deepEqual(progress[0], {
      sources: 1,
      sourcesScanned: 0,
      usageEvents: 0,
    });
    assert.ok(
      progress.some((value) => (
        value.sourcesScanned === 0 && value.usageEvents > 0
      )),
      "record count must prove direct work inside a source before it completes",
    );
    assert.deepEqual(progress.at(-1), {
      sources: 1,
      sourcesScanned: 1,
      usageEvents: 600,
    });
  } finally {
    await rm(root, { recursive: true });
  }
});

test("parallel rebuild reports record progress before a large source completes", async () => {
  const startMs = Date.parse("2026-07-25T00:00:01.000Z");
  const lines = [
    sessionMeta(THREAD_ONE),
    turnContext("2026-07-25T00:00:00.500Z", "gpt-5.6-sol"),
    ...Array.from({ length: 600 }, (_, index) => tokenCount(
      new Date(startMs + index).toISOString(),
      usage(index + 1),
      usage(1),
    )),
  ];
  const { root } = await corpus({
    [canonicalRolloutName("2026-07-25T00-00-00", THREAD_ONE)]: lines,
  });
  const progress = [];
  try {
    const result = await build(root, {
      workerCount: 2,
      onProgress(value) {
        progress.push({
          sources: value.sources,
          sourcesScanned: value.sourcesScanned,
          usageEvents: value.usageEvents,
        });
      },
    });
    assert.equal(result.usageEvents, 600);
    assert.deepEqual(progress[0], {
      sources: 1,
      sourcesScanned: 0,
      usageEvents: 0,
    });
    assert.ok(
      progress.some((value) => (
        value.sourcesScanned === 0 && value.usageEvents > 0
      )),
      "record count must prove work inside a source before it completes",
    );
    assert.deepEqual(progress.at(-1), {
      sources: 1,
      sourcesScanned: 1,
      usageEvents: 600,
    });
  } finally {
    await rm(root, { recursive: true });
  }
});

const SECONDARY_INDEX_NAMES = [
  "usage_event_observed",
  "usage_event_session",
  "usage_event_source",
  "usage_event_source_predecessor",
  "usage_event_session_predecessor",
  "usage_event_quota_observation",
  "usage_event_boundary_session",
  "usage_event_replay_order",
  "quota_occurrence_canonical",
  "quota_occurrence_replay_order",
  "tool_class_fact_generation",
  "tool_class_fact_source",
];

function secondaryIndexNames(database) {
  const placeholders = SECONDARY_INDEX_NAMES.map(() => "?").join(", ");
  return database.prepare(
    `SELECT name FROM sqlite_master
     WHERE type = 'index' AND name IN (${placeholders}) ORDER BY name`,
  ).all(...SECONDARY_INDEX_NAMES).map((row) => row.name);
}

function logicalProjection(database) {
  return {
    usage: database.prepare(`
      SELECT hex(u.event_key) AS event_key, u.observed_at_ms,
             m.model_id, mt.disposition AS model_token_disposition,
             mt.token AS model_token, t.billing_surface, t.codex_speed_mode,
             t.api_service_tier, t.tier_source,
             s.surface, s.thread_source, s.agent_scope,
             s.lineage_disposition,
             u.tokens_in_uncached, u.tokens_in_cache_read,
             u.tokens_in_cache_write, u.tokens_in_cache_write_5m,
             u.tokens_in_cache_write_1h, u.tokens_out_text,
             u.tokens_out_reasoning, u.tokens_out_combined,
             u.total_input_context, hex(u.source_local) AS source_local,
             u.source_offset, u.source_ordinal, u.tier_observed_at_ms
      FROM usage_event u
      JOIN model m ON m.id = u.model_id
      LEFT JOIN model_token mt ON mt.id = u.model_token_id
      JOIN tier_semantics t ON t.id = u.tier_id
      JOIN surface_class s ON s.id = u.surface_id
      ORDER BY u.observed_at_ms, u.source_ordinal, u.source_local,
               u.source_offset, u.event_key`).all(),
    quotaObservations: database.prepare(`
      SELECT observed_at_ms, limit_id, slot, plan_type, used_percent,
             resets_at_ms, duration_mins
      FROM quota_observation
      ORDER BY observed_at_ms, limit_id, slot`).all(),
    quotaOccurrences: database.prepare(`
      SELECT hex(q.source_local) AS source_local, q.source_offset,
             q.source_ordinal, q.observed_at_ms, q.provider, q.plan_type,
             q.limit_id, q.slot, q.slot_order, q.used_percent,
             q.resets_at_ms, q.duration_mins, q.admission,
             s.surface, s.thread_source, s.agent_scope,
             s.lineage_disposition
      FROM quota_occurrence q
      JOIN surface_class s ON s.id = q.surface_id
      ORDER BY q.observed_at_ms, q.source_ordinal, q.source_local,
               q.source_offset, q.slot_order`).all(),
  };
}

test("typed ordinals preserve the old members and append the observed Persistent setting", () => {
  assert.deepEqual(REASONING_EFFORTS, [
    "none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra", "unknown", "persistent",
  ]);
  assert.deepEqual(OUTCOMES, ["completed", "failed", "cancelled", "interrupted", "retry", "unknown"]);
  for (const [ordinal, effort] of REASONING_EFFORTS.entries()) {
    assert.equal(reasoningEffortOrdinal(effort), ordinal);
  }
  assert.equal(reasoningEffortOrdinal("not-a-member"), 8);
  assert.equal(outcomeOrdinal("cancelled"), 2);
  assert.equal(outcomeOrdinal("not-a-member"), 5);
});

test("a model declaration is guard-first and separates recognized, unrecognized and never-observed", () => {
  assert.deepEqual(modelDeclaration("gpt-5.6-sol"), {
    modelId: "gpt-5.6-sol",
    recognition: "recognized",
    tokenDisposition: "wire_token",
    token: "gpt-5.6-sol",
  });
  // An in-grammar case variant is recognized through the ASCII-lowercase
  // lookup, and its declared spelling is kept raw.
  assert.deepEqual(modelDeclaration("GPT-5.6-SOL"), {
    modelId: "gpt-5.6-sol",
    recognition: "recognized",
    tokenDisposition: "wire_token",
    token: "GPT-5.6-SOL",
  });
  assert.deepEqual(modelDeclaration("some-unreviewed-model"), {
    modelId: "unknown",
    recognition: "unrecognized",
    tokenDisposition: "wire_token",
    token: "some-unreviewed-model",
  });
  // The old collector collapsed the last two into the same "unknown" string,
  // which is how a 309,946-record data gap stayed invisible.
  for (const missing of [null, undefined, ""]) {
    assert.deepEqual(modelDeclaration(missing), {
      modelId: "unknown",
      recognition: "missing",
      tokenDisposition: null,
      token: null,
    });
  }
  // Guard-first: KELVIN SIGN no longer folds onto the unpriced Spark id, and
  // out-of-grammar text (including a non-string) is never kept.
  for (const outside of ["gpt-5.3-codex-spar\u212A", "acme/deploy", "a".repeat(65), " ", 7, {}]) {
    assert.deepEqual(modelDeclaration(outside), {
      modelId: "unknown",
      recognition: "unrecognized",
      tokenDisposition: "out_of_grammar",
      token: null,
    }, String(outside));
  }
});

test("GPT-6.1 Terra stays distinct through full and restarted incremental ingestion", async () => {
  for (const pipeline of ["full", "incremental"]) {
    const name = "rollout-2026-07-25T00-00-00-terra.jsonl";
    const prefix = [
      sessionMeta("synthetic-terra-session"),
      turnContext("2026-07-25T00:00:00.000Z", "gpt-6.1-terra"),
      tokenCount("2026-07-25T00:00:01.000Z", usage(100, 10), usage(100, 10)),
    ];
    const suffix = [
      threadSettings("2026-07-25T00:00:01.500Z", "priority"),
      turnContext("2026-07-25T00:00:02.000Z", "gpt-5.6-terra"),
      tokenCount("2026-07-25T00:00:03.000Z", usage(200, 20), usage(100, 10)),
      turnContext("2026-07-25T00:00:04.000Z", "gpt-6.1-terra-unreviewed"),
      tokenCount("2026-07-25T00:00:05.000Z", usage(250, 25), usage(50, 5)),
      turnContext("2026-07-25T00:00:06.000Z", "gpt-6.1-terra"),
      tokenCount("2026-07-25T00:00:07.000Z", usage(300, 30), usage(50, 5)),
    ];
    const { root, sessions } = await corpus({ [name]: pipeline === "full" ? [...prefix, ...suffix] : prefix });
    const indexFile = join(root, "index.sqlite");
    const ingest = () => ingestLocalUnifiedIndexIncrement({
      codexHome: root, indexFile, secretFile: join(root, "salt"), contractVersion: CONTRACT,
    });
    const facts = () => {
      const database = openLocalUnifiedIndex(indexFile, { readOnly: true });
      try { return logicalProjection(database).usage.map(row => ({ ...row })); }
      finally { database.close(); }
    };
    try {
      if (pipeline === "full") await build(root);
      else {
        assert.equal((await ingest()).insertedUsageEvents, 1);
        const first = facts();
        assert.equal(first[0].model_id, "gpt-6.1-terra");
        assert.equal(first[0].codex_speed_mode, "unknown");
        await appendFile(join(sessions, name), `${suffix.join("\n")}\n`);
        const resumed = await ingest();
        assert.equal(resumed.sourcesResumed, 1);
        assert.equal(resumed.insertedUsageEvents, 3);
        assert.deepEqual(facts()[0], first[0], "later declarations cannot change the prior Terra event");
      }
      const rows = facts();
      assert.deepEqual(rows.map(row => row.model_id), ["gpt-6.1-terra", "gpt-5.6-terra", "unknown", "gpt-6.1-terra"]);
      assert.deepEqual(rows.map(row => row.codex_speed_mode), ["unknown", "fast", "fast", "fast"]);
      assert.deepEqual(rows.map(row => row.tier_source), ["unobserved", ...Array(3).fill("rollout_thread_settings")]);
      assert.deepEqual(rows.map(row => row.tokens_in_uncached), [100, 100, 50, 50]);
      assert.deepEqual(rows.map(row => row.tokens_out_text), [10, 10, 5, 5]);
      assert.equal(new Set(rows.map(row => row.event_key)).size, 4);
      const repeated = await ingest();
      assert.equal(repeated.insertedUsageEvents, 0);
      assert.equal(repeated.totalUsageEvents, 4);
      assert.deepEqual(facts(), rows, `${pipeline} retry is exactly once`);
    } finally { await rm(root, { recursive: true }); }
  }
});

test("sparse turn configuration means unchanged rather than missing", async () => {
  const sparseTurnContext = JSON.stringify({
    timestamp: "2026-07-25T00:00:02.000Z",
    type: "turn_context",
    payload: {
      turn_id: "turn-2",
      cwd: "/Users/nobody/project",
      // Model and effort are intentionally absent: this is a state delta, not
      // evidence that either applied value became unknown.
    },
  });
  const { root } = await corpus({
    "rollout-2026-07-25T00-00-00-sparse.jsonl": [
      sessionMeta("session-sparse"),
      turnContext("2026-07-25T00:00:00.000Z", "gpt-5.6-sol", "high"),
      tokenCount(
        "2026-07-25T00:00:01.000Z",
        usage(100, 0, 80),
        usage(100, 0, 80),
      ),
      sparseTurnContext,
      tokenCount(
        "2026-07-25T00:00:03.000Z",
        usage(300, 0, 150),
        usage(200, 0, 70),
      ),
    ],
  });
  try {
    await build(root);
    const database = openLocalUnifiedIndex(join(root, "index.sqlite"), {
      readOnly: true,
    });
    try {
      const rows = database.prepare(`
        SELECT m.model_id AS model, m.recognition AS recognition,
               u.reasoning_effort AS effort
        FROM usage_event u
        JOIN model m ON m.id = u.model_id
        ORDER BY u.observed_at_ms`).all();
      assert.equal(rows.length, 2);
      assert.deepEqual(rows.map((row) => row.model), [
        "gpt-5.6-sol",
        "gpt-5.6-sol",
      ]);
      assert.deepEqual(rows.map((row) => row.recognition), [
        "recognized",
        "recognized",
      ]);
      assert.deepEqual(rows.map((row) => row.effort), [
        reasoningEffortOrdinal("high"),
        reasoningEffortOrdinal("high"),
      ]);
    } finally {
      database.close();
    }
  } finally {
    await rm(root, { recursive: true });
  }
});

test("session_local is a stable irreversible digest and is domain separated from scope_local", () => {
  const salt = Buffer.alloc(32, 7);
  const session = sessionLocal(salt, "019f978f-51a4-7ae3");
  assert.equal(session.length, 32);
  assert.deepEqual(session, sessionLocal(salt, "019f978f-51a4-7ae3"));
  assert.notDeepEqual(session, sessionLocal(Buffer.alloc(32, 8), "019f978f-51a4-7ae3"));
  assert.notDeepEqual(
    session,
    localDigest(salt, "unified-index-scope", "019f978f-51a4-7ae3"),
  );
  assert.ok(!session.toString("hex").includes("019f978f"));
});

test("a rebuild indexes typed usage events and never stores content", async () => {
  const { root } = await corpus({
    "rollout-2026-07-25T00-00-00-aaaa.jsonl": [
      sessionMeta("session-a"),
      turnContext("2026-07-25T00:00:00.000Z", "gpt-5.6-sol"),
      threadSettings("2026-07-25T00:00:01.000Z", "priority"),
      tokenCount("2026-07-25T00:00:02.000Z", usage(100, 10), usage(100, 10), { usedPercent: 12 }),
      tokenCount("2026-07-25T00:00:03.000Z", usage(300, 40), usage(200, 30)),
    ],
  });
  try {
    const result = await build(root);
    assert.equal(result.status, "built");
    assert.equal(result.sources, 1);
    assert.equal(result.usageEvents, 2);
    assert.equal(result.modelMissing, 0);

    const database = openLocalUnifiedIndex(join(root, "index.sqlite"), { readOnly: true });
    try {
      const rows = database.prepare(`
        SELECT u.observed_at_ms AS ms, m.model_id AS model, m.recognition AS recognition,
               t.codex_speed_mode AS speed, t.provider_tier_raw AS raw,
               u.reasoning_effort AS effort, u.outcome AS outcome,
               u.tokens_in_uncached AS iu, u.tokens_in_cache_read AS icr,
               u.tokens_out_text AS ot, u.tokens_out_reasoning AS orz,
               u.total_input_context AS tic,
               u.tokens_in_cache_write_5m AS w5, u.tokens_out_combined AS oc,
               u.quota_observation_id AS quota
        FROM usage_event u
        JOIN model m ON m.id = u.model_id
        JOIN tier_semantics t ON t.id = u.tier_id
        ORDER BY u.observed_at_ms`).all();
      assert.equal(rows.length, 2);
      assert.equal(rows[0].model, "gpt-5.6-sol");
      assert.equal(rows[0].recognition, "recognized");
      assert.equal(rows[0].speed, "fast");
      assert.equal(rows[0].raw, "priority");
      assert.equal(rows[0].effort, reasoningEffortOrdinal("high"));
      assert.equal(rows[0].outcome, outcomeOrdinal("unknown"));
      assert.equal(rows[0].iu, 100);
      assert.equal(rows[0].ot, 10);
      assert.notEqual(rows[0].quota, null);
      // Exact raw totals survive; unavailable cache-write TTL splits remain
      // distinct from observed zero.
      assert.equal(rows[0].tic, 100);
      assert.equal(rows[0].w5, null);
      assert.equal(rows[0].oc, 10);
      assert.equal(rows[1].quota, null);
      assert.equal(rows[1].iu, 200);

      // There is no column in this schema that can hold rollout text, and the
      // developer instructions present in every turn_context must not appear.
      const dump = [
        ...database.prepare("SELECT * FROM model").all(),
        ...database.prepare("SELECT * FROM tier_semantics").all(),
        ...database.prepare("SELECT * FROM surface_class").all(),
        ...database.prepare("SELECT * FROM account_scope").all(),
        ...database.prepare("SELECT * FROM meta").all(),
      ].map((row) => JSON.stringify(row)).join("\n");
      assert.ok(!dump.includes("SECRET INSTRUCTIONS"));
      assert.ok(!dump.includes("/Users/nobody"));
      assert.ok(!dump.includes("session-a"));
      assert.ok(!dump.includes("turn-1"));
    } finally {
      database.close();
    }
  } finally {
    await rm(root, { recursive: true });
  }
});

test("deferred secondary indexes preserve logical facts and are present before publication", async () => {
  const { root } = await corpus({
    "rollout-2026-07-25T00-00-00-deferred.jsonl": [
      sessionMeta("session-deferred"),
      turnContext("2026-07-25T00:00:00.000Z", "gpt-5.6-sol"),
      threadSettings("2026-07-25T00:00:01.000Z", "priority"),
      tokenCount(
        "2026-07-25T00:00:02.000Z",
        usage(100, 10),
        usage(100, 10),
        { usedPercent: 12 },
      ),
      tokenCount(
        "2026-07-25T00:00:03.000Z",
        usage(300, 40),
        usage(200, 30),
      ),
    ],
  });
  const indexFile = join(root, "index.sqlite");
  const readProjection = () => {
    const database = openLocalUnifiedIndex(indexFile, { readOnly: true });
    try {
      return {
        aggregate: readUnifiedIndexAggregate(database),
        logical: logicalProjection(database),
        secondaryIndexes: secondaryIndexNames(database),
      };
    } finally {
      database.close();
    }
  };
  try {
    await build(root, { deferSecondaryIndexes: false });
    const online = readProjection();
    assert.deepEqual(online.secondaryIndexes, [...SECONDARY_INDEX_NAMES].sort());

    const deferred = await build(root, { deferSecondaryIndexes: true });
    assert.equal(deferred.generation.status, "complete");
    const rebuilt = readProjection();
    assert.deepEqual(rebuilt.secondaryIndexes, [...SECONDARY_INDEX_NAMES].sort());
    assert.deepEqual(rebuilt.aggregate, online.aggregate);
    assert.deepEqual(rebuilt.logical, online.logical);
  } finally {
    await rm(root, { recursive: true });
  }
});

test("predecessor indexes are additive writable maintenance and read-only opens preserve their absence", async () => {
  const { root } = await corpus({
    "rollout-2026-07-25T00-00-00-attribution-index.jsonl": [
      sessionMeta("session-attribution-index"),
      turnContext("2026-07-25T00:00:00.000Z", "gpt-5.6-sol"),
      tokenCount(
        "2026-07-25T00:00:01.000Z",
        usage(100, 10),
        usage(100, 10),
        { usedPercent: 12 },
      ),
    ],
  });
  const indexFile = join(root, "index.sqlite");
  const compatibleIndexNames = [
    "usage_event_source_predecessor", "usage_event_session_predecessor",
  ];
  try {
    await build(root);
    const old = openLocalUnifiedIndex(indexFile);
    const facts = logicalProjection(old);
    const generation = readUnifiedIndexGenerationDescriptor(old);
    assert.deepEqual(secondaryIndexNames(old), [...SECONDARY_INDEX_NAMES].sort());
    assert.equal(Number(old.prepare("PRAGMA user_version").get().user_version), LOCAL_UNIFIED_INDEX_USER_VERSION);
    old.exec(`
      DROP INDEX usage_event_source_predecessor;
      DROP INDEX usage_event_session_predecessor;
    `);
    old.close();
    const bytesBefore = await readFile(indexFile);
    const readOnly = openLocalUnifiedIndex(indexFile, { readOnly: true });
    try {
      assert.deepEqual(logicalProjection(readOnly), facts);
      assert.deepEqual(readUnifiedIndexGenerationDescriptor(readOnly), generation);
      assert.deepEqual(secondaryIndexNames(readOnly), SECONDARY_INDEX_NAMES
        .filter((name) => !compatibleIndexNames.includes(name)).sort());
    } finally {
      readOnly.close();
    }
    assert.deepEqual(await readFile(indexFile), bytesBefore,
      "a read-only open must not create compatible accelerators in the live file");

    const upgraded = openLocalUnifiedIndex(indexFile);
    try {
      assert.deepEqual(secondaryIndexNames(upgraded), [...SECONDARY_INDEX_NAMES].sort());
      assert.deepEqual(logicalProjection(upgraded), facts);
      assert.deepEqual(readUnifiedIndexGenerationDescriptor(upgraded), generation);
      assert.equal(Number(upgraded.prepare("PRAGMA user_version").get().user_version), LOCAL_UNIFIED_INDEX_USER_VERSION);
      assert.deepEqual(Object.fromEntries(upgraded.prepare(`
        SELECT key, value FROM meta WHERE key LIKE 'compatibility_%'
      `).all().map((row) => [row.key, row.value])), {
        compatibility_format_user_version: String(LOCAL_UNIFIED_INDEX_USER_VERSION),
        compatibility_minimum_reader_user_version: String(LOCAL_UNIFIED_INDEX_MINIMUM_READER_USER_VERSION),
        compatibility_minimum_writer_user_version: String(LOCAL_UNIFIED_INDEX_MINIMUM_WRITER_USER_VERSION),
      });
    } finally {
      upgraded.close();
    }
  } finally {
    await rm(root, { recursive: true });
  }
});

test("quota coverage proof is planned through its canonical-occurrence index", async () => {
  const { root } = await corpus({
    "rollout-2026-07-25T00-00-00-proof-index.jsonl": [
      sessionMeta("session-proof-index"),
      turnContext("2026-07-25T00:00:00.000Z", "gpt-5.6-sol"),
      tokenCount(
        "2026-07-25T00:00:01.000Z",
        usage(100, 10),
        usage(100, 10),
        { usedPercent: 12 },
      ),
    ],
  });
  const indexFile = join(root, "index.sqlite");
  try {
    await build(root, { deferSecondaryIndexes: true });
    const database = openLocalUnifiedIndex(indexFile, { readOnly: true });
    try {
      const plan = database.prepare(`
        EXPLAIN QUERY PLAN
        SELECT COUNT(*) AS count FROM quota_observation q
        WHERE NOT EXISTS (
          SELECT 1 FROM quota_occurrence o
          WHERE o.canonical_observation_id = q.id)
      `).all();
      assert.ok(
        plan.some((row) => String(row.detail).includes(
          "quota_occurrence_canonical",
        )),
        () => `quota proof plan did not use canonical index: ${JSON.stringify(plan)}`,
      );
      assert.equal(
        Number(database.prepare(`
          SELECT COUNT(*) AS count FROM quota_observation q
          WHERE NOT EXISTS (
            SELECT 1 FROM quota_occurrence o
            WHERE o.canonical_observation_id = q.id)
        `).get().count),
        0,
      );
    } finally {
      database.close();
    }
  } finally {
    await rm(root, { recursive: true });
  }
});

test("schema-11 cleanup queries use every required source and quota index", async () => {
  const root = await mkdtemp(join(tmpdir(), "unified-index-cleanup-plans-"));
  const indexFile = join(root, "index.sqlite");
  const plan = (database, sql) => database.prepare(
    `EXPLAIN QUERY PLAN ${sql}`,
  ).all(Buffer.alloc(32)).map((row) => String(row.detail));
  try {
    const database = openLocalUnifiedIndex(indexFile, { create: true });
    try {
      assert.deepEqual(plan(database,
        "DELETE FROM usage_event WHERE source_local = ?"), [
        "SEARCH usage_event USING COVERING INDEX usage_event_source (source_local=?)",
        "SEARCH usage_event_boundary USING COVERING INDEX sqlite_autoindex_usage_event_boundary_1 (current_event_key=?)",
      ]);
      assert.deepEqual(plan(database,
        "SELECT 1 FROM usage_event WHERE quota_observation_id = ?"), [
        "SEARCH usage_event USING COVERING INDEX usage_event_quota_observation (quota_observation_id=?)",
      ]);
      assert.deepEqual(plan(database, `
        SELECT plan_type, used_percent, resets_at_ms, duration_mins
        FROM quota_occurrence WHERE canonical_observation_id = ?
        ORDER BY used_percent DESC, COALESCE(resets_at_ms, -1) DESC, id ASC
        LIMIT 1`), [
        "SEARCH quota_occurrence USING INDEX quota_occurrence_canonical (canonical_observation_id=?)",
        "USE TEMP B-TREE FOR ORDER BY",
      ]);
      assert.deepEqual(plan(database, `
        SELECT DISTINCT canonical_observation_id AS id
        FROM quota_occurrence WHERE source_local = ?`), [
        "SEARCH quota_occurrence USING INDEX sqlite_autoindex_quota_occurrence_1 (source_local=?)",
        "USE TEMP B-TREE FOR DISTINCT",
      ]);
      assert.deepEqual(plan(database,
        "DELETE FROM tool_class_fact WHERE source_local = ?"), [
        "SEARCH tool_class_fact USING COVERING INDEX tool_class_fact_source (source_local=?)",
      ]);
    } finally {
      database.close();
    }
  } finally {
    await rm(root, { recursive: true });
  }
});

test("source cleanup is impossible until a deferred stage has all schema-11 indexes", async () => {
  const root = await mkdtemp(join(tmpdir(), "unified-index-cleanup-guard-"));
  const stageFile = join(root, "stage.sqlite");
  let database = null;
  try {
    database = openLocalUnifiedIndex(stageFile, {
      create: true,
      staging: true,
      deferSecondaryIndexes: true,
    });
    const writer = createUnifiedIndexWriter(database, {
      contractVersion: CONTRACT,
    });
    assert.throws(
      () => writer.deleteSourceFacts(Buffer.alloc(32), Buffer.alloc(32)),
      (error) => error?.code === "local_unified_index_secondary_indexes_missing",
    );
    writer.flush();
    createLocalUnifiedIndexSecondaryIndexes(database);
    assert.deepEqual(
      writer.deleteSourceFacts(Buffer.alloc(32), Buffer.alloc(32)),
      { usageEvents: 0, quotaOccurrences: 0, toolFacts: 0 },
    );
    writer.flush();
  } finally {
    database?.close();
    await rm(root, { recursive: true });
  }
});

test("late runtime quarantine waits for deferred indexes before removing many quota facts", async () => {
  const malformedAccounting = "{\"timestamp\":\"2026-07-25T03:00:00.000Z\",\"type\":\"event_msg\",\"payload\":{\"type\":\"token_count\"";
  const quotaEvents = Array.from({ length: 600 }, (_, index) => tokenCount(
    new Date(Date.parse("2026-07-25T01:00:00.000Z") + index).toISOString(),
    usage((index + 1) * 100, index + 1),
    usage(100, 1),
    { usedPercent: (index % 99) + 1 },
  ));
  const { root } = await corpus({
    "rollout-2026-07-25T00-00-00-valid.jsonl": [
      sessionMeta("11111111-1111-4111-8111-111111111111"),
      turnContext("2026-07-25T00:00:00.000Z", "gpt-5.6-sol"),
      tokenCount(
        "2026-07-25T00:00:01.000Z",
        usage(100, 10),
        usage(100, 10),
        { usedPercent: 12 },
      ),
    ],
    "rollout-2026-07-25T01-00-00-quarantined.jsonl": [
      sessionMeta("22222222-2222-4222-8222-222222222222"),
      turnContext("2026-07-25T01:00:00.000Z", "gpt-5.6-terra"),
      ...quotaEvents,
      malformedAccounting,
    ],
  });
  const indexFile = join(root, "index.sqlite");
  try {
    const built = await build(root, {
      deferSecondaryIndexes: true,
      workerCount: 2,
    });
    assert.equal(built.usageEvents, 1);
    assert.equal(built.quotaObservations, 1);
    assert.equal(built.generation.status, "partial");
    assert.equal(built.generation.indexedSourceCount, 1);
    assert.equal(built.generation.skippedSourceCount, 1);
    assert.equal(built.generation.usageEvents, 1);
    assert.equal(built.generation.quotaOccurrences, 1);
    assert.equal(
      built.generation.issueCounts.codex_rollout_content_invalid.sourceCount,
      1,
    );

    const database = openLocalUnifiedIndex(indexFile, { readOnly: true });
    try {
      assert.equal(Number(database.prepare(
        "PRAGMA user_version",
      ).get().user_version), LOCAL_UNIFIED_INDEX_USER_VERSION);
      assert.deepEqual(
        secondaryIndexNames(database),
        [...SECONDARY_INDEX_NAMES].sort(),
      );
      assert.equal(Number(database.prepare(
        "SELECT COUNT(*) AS count FROM usage_event",
      ).get().count), 1);
      assert.equal(Number(database.prepare(
        "SELECT COUNT(*) AS count FROM quota_occurrence",
      ).get().count), 1);
      assert.equal(Number(database.prepare(
        "SELECT COUNT(*) AS count FROM quota_observation",
      ).get().count), 1);
      assert.deepEqual(database.prepare(`
        SELECT status, COUNT(*) AS count FROM generation_source
        GROUP BY status ORDER BY status`).all().map((row) => ({ ...row })), [
        { status: "complete", count: 1 },
        { status: "failed", count: 1 },
      ]);
      const cursors = database.prepare(`
        SELECT quarantine_code, scanned_bytes FROM source_cursor
        ORDER BY quarantine_code IS NULL, quarantine_code`).all()
        .map((row) => ({ ...row }));
      assert.equal(cursors.length, 2);
      assert.deepEqual(cursors[0], {
        quarantine_code: "codex_rollout_content_invalid",
        scanned_bytes: 0,
      });
      assert.equal(cursors[1].quarantine_code, null);
      assert.ok(Number(cursors[1].scanned_bytes) > 0);
    } finally {
      database.close();
    }
  } finally {
    await rm(root, { recursive: true });
  }
});

test("writable ingest repairs required cleanup indexes while read-only validation rejects their absence", async () => {
  const { root } = await corpus({
    "rollout-2026-07-25T00-00-00-proof-migration.jsonl": [
      sessionMeta("session-proof-migration"),
      turnContext("2026-07-25T00:00:00.000Z", "gpt-5.6-sol"),
      tokenCount("2026-07-25T00:00:01.000Z", usage(100, 10), usage(100, 10)),
    ],
  });
  const indexFile = join(root, "index.sqlite");
  try {
    await build(root);
    const writable = openLocalUnifiedIndex(indexFile, { readOnly: false });
    writable.exec(`
      DROP INDEX usage_event_source;
      DROP INDEX usage_event_quota_observation;
      DROP INDEX quota_occurrence_canonical;
    `);
    writable.close();

    assert.throws(
      () => openLocalUnifiedIndex(indexFile, { readOnly: true }),
      (error) => error?.code === "local_unified_index_secondary_indexes_missing",
    );

    const result = await ingestLocalUnifiedIndexIncrement({
      codexHome: root,
      indexFile,
      secretFile: join(root, "salt"),
      contractVersion: CONTRACT,
    });
    assert.equal(result.status, "ingested");
    assert.equal(result.insertedUsageEvents, 0);
    assert.equal(result.totalUsageEvents, 1);

    const repaired = openLocalUnifiedIndex(indexFile, { readOnly: true });
    try {
      assert.deepEqual(
        secondaryIndexNames(repaired),
        [...SECONDARY_INDEX_NAMES].sort(),
      );
    } finally {
      repaired.close();
    }
  } finally {
    await rm(root, { recursive: true });
  }
});

test("deferred secondary-index failure rolls back the stage and cannot target an existing index", async () => {
  const { root } = await corpus({
    "rollout-2026-07-25T00-00-00-deferred-failure.jsonl": [
      sessionMeta("session-deferred-failure"),
      turnContext("2026-07-25T00:00:00.000Z", "gpt-5.6-sol"),
      tokenCount("2026-07-25T00:00:01.000Z", usage(100, 10), usage(100, 10)),
    ],
  });
  const indexFile = join(root, "index.sqlite");
  const stageFile = join(root, "blocked-stage.sqlite");
  try {
    await build(root, { deferSecondaryIndexes: false });
    const before = await stat(indexFile);
    const beforeProjection = (() => {
      const database = openLocalUnifiedIndex(indexFile, { readOnly: true });
      try {
        return logicalProjection(database);
      } finally {
        database.close();
      }
    })();

    const staging = openLocalUnifiedIndex(stageFile, {
      readOnly: false,
      create: true,
      staging: true,
      deferSecondaryIndexes: true,
    });
    try {
      assert.deepEqual(secondaryIndexNames(staging), []);
      // The first index can be created, but the second is deliberately blocked
      // by a table with the same name. The helper's transaction must roll the
      // first one back rather than leaving a partially indexed stage.
      staging.exec("CREATE TABLE usage_event_session(blocked INTEGER)");
      assert.throws(
        () => createLocalUnifiedIndexSecondaryIndexes(staging),
        (error) => error?.code === "local_unified_index_secondary_indexes_failed",
      );
      assert.deepEqual(secondaryIndexNames(staging), []);
    } finally {
      staging.close();
    }

    assert.throws(
      () => openLocalUnifiedIndex(indexFile, {
        readOnly: false,
        create: true,
        staging: true,
        deferSecondaryIndexes: true,
      }),
      (error) => error?.code
        === "local_unified_index_deferred_indexes_requires_new_stage",
    );
    const after = await stat(indexFile);
    assert.equal(after.size, before.size);
    assert.equal(after.mtimeMs, before.mtimeMs);
    const database = openLocalUnifiedIndex(indexFile, { readOnly: true });
    try {
      assert.deepEqual(logicalProjection(database), beforeProjection);
      assert.deepEqual(secondaryIndexNames(database), [...SECONDARY_INDEX_NAMES].sort());
    } finally {
      database.close();
    }
  } finally {
    await rm(root, { recursive: true });
  }
});

test("a published generation attests provenance, source order and quota occurrences", async () => {
  const { root } = await corpus({
    "rollout-2026-07-25T00-00-00-attested.jsonl": [
      sessionMeta("session-attested"),
      turnContext("2026-07-25T00:00:00.000Z", "gpt-5.6-sol"),
      threadSettings("2026-07-25T00:00:01.000Z", "priority"),
      tokenCount(
        "2026-07-25T00:00:02.000Z",
        usage(100, 10),
        usage(100, 10),
        { usedPercent: 12 },
      ),
    ],
  });
  try {
    const built = await build(root);
    assert.equal(built.generation.status, "complete");
    assert.equal(built.generation.usageProvenanceComplete, true);
    assert.equal(built.generation.sourceOrderComplete, true);
    assert.equal(built.generation.quotaProvenanceComplete, true);

    const database = openLocalUnifiedIndex(join(root, "index.sqlite"), { readOnly: true });
    try {
      const generation = database.prepare(`
        SELECT status, usage_events, quota_occurrences,
               usage_provenance_complete, source_order_complete,
               quota_provenance_complete
        FROM index_generation
        WHERE id = (SELECT CAST(value AS INTEGER)
                    FROM meta WHERE key = 'current_generation_id')
      `).get();
      assert.equal(generation.status, "complete");
      assert.equal(generation.usage_events, 1);
      assert.equal(generation.quota_occurrences, 1);
      assert.equal(generation.usage_provenance_complete, 1);
      assert.equal(generation.source_order_complete, 1);
      assert.equal(generation.quota_provenance_complete, 1);

      const usageRow = database.prepare(`
        SELECT length(source_local) AS source_bytes, source_offset,
               source_ordinal, tier_observed_at_ms
        FROM usage_event
      `).get();
      assert.equal(usageRow.source_bytes, 32);
      assert.ok(Number.isSafeInteger(usageRow.source_offset));
      assert.equal(usageRow.source_ordinal, 0);
      assert.ok(Number.isSafeInteger(usageRow.tier_observed_at_ms));

      const quota = database.prepare(`
        SELECT length(source_local) AS source_bytes, source_offset,
               source_ordinal, slot_order, admission, resets_at_ms
        FROM quota_occurrence
      `).get();
      assert.equal(quota.source_bytes, 32);
      assert.ok(Number.isSafeInteger(quota.source_offset));
      assert.equal(quota.source_ordinal, 0);
      assert.equal(quota.slot_order, 0);
      assert.equal(quota.admission, "admitted");
      assert.ok(Number.isSafeInteger(quota.resets_at_ms));

      const source = database.prepare(`
        SELECT source_ordinal, status, diagnostics_complete
        FROM generation_source
      `).get();
      assert.equal(source.source_ordinal, 0);
      assert.equal(source.status, "complete");
      assert.equal(source.diagnostics_complete, 1);

      const descriptor = readUnifiedIndexGenerationDescriptor(database);
      assert.equal(descriptor.fingerprint, built.generation.fingerprint);
      assert.equal(descriptor.usageProvenanceComplete, true);
      assert.equal(descriptor.sourceOrderComplete, true);
      assert.equal(descriptor.quotaProvenanceComplete, true);
    } finally {
      database.close();
    }
  } finally {
    await rm(root, { recursive: true });
  }
});

test("generation finalization rejects a cursor with missing source ordinal", async () => {
  const { root } = await corpus({
    "rollout-2026-07-25T00-00-00-cursor-order.jsonl": [
      sessionMeta("session-cursor-order"),
      turnContext("2026-07-25T00:00:00.000Z", "gpt-5.6-sol"),
      tokenCount("2026-07-25T00:00:01.000Z", usage(100, 10), usage(100, 10)),
    ],
  });
  const indexFile = join(root, "index.sqlite");
  try {
    await build(root);
    const database = openLocalUnifiedIndex(indexFile, { readOnly: false });
    const source = database.prepare(`
      SELECT source_local, source_ordinal, session_local, surface_id,
             discovered_size_bytes, scanned_bytes, mtime_ms, diagnostics_complete
      FROM generation_source
      WHERE generation_id = (SELECT CAST(value AS INTEGER) FROM meta
                             WHERE key = 'current_generation_id')`).get();
    database.prepare("UPDATE source_cursor SET source_ordinal = NULL").run();
    const generation = beginUnifiedIndexGeneration(database, {
      contractVersion: CONTRACT,
    });
    const writer = createUnifiedIndexWriter(database, {
      contractVersion: CONTRACT,
      generationId: generation.generationId,
      parserVersionId: generation.parserVersionId,
      ingestRunId: generation.ingestRunId,
    });
    writer.writeGenerationSource({
      sourceLocal: Buffer.from(source.source_local),
      sourceOrdinal: Number(source.source_ordinal),
      sessionLocal: Buffer.from(source.session_local),
      surfaceId: Number(source.surface_id),
      status: "complete",
      discoveredSizeBytes: Number(source.discovered_size_bytes),
      scannedBytes: Number(source.scanned_bytes),
      mtimeMs: Number(source.mtime_ms),
      diagnosticsComplete: Number(source.diagnostics_complete) === 1,
    });
    writer.finalizeGeneration({
      status: "complete",
      discoveryComplete: true,
      diagnosticsComplete: true,
    });
    await writer.close({ integrityCheck: true, fsyncPath: null });
    const published = openLocalUnifiedIndex(indexFile, { readOnly: true });
    // The staged test generation is not published over the path, but its
    // descriptor is durable in this connection before close; the source-order
    // proof itself is asserted by the generation row below.
    try {
      const row = published.prepare(`
        SELECT source_order_complete, status, block_reason
        FROM index_generation WHERE id = ?`).get(generation.generationId);
      assert.equal(row.source_order_complete, 0);
      assert.equal(row.status, "partial");
      assert.equal(row.block_reason, "source_order_incomplete");
    } finally {
      published.close();
    }
  } finally {
    await rm(root, { recursive: true });
  }
});

test("held and suppressed quota observations remain represented by a complete generation", async () => {
  const { root } = await corpus({
    "rollout-2026-07-25T00-00-00-quota-gate.jsonl": [
      sessionMeta("session-quota-gate"),
      turnContext("2026-07-25T00:00:00.000Z", "gpt-5.6-sol"),
      tokenCount(
        "2026-07-25T00:00:01.000Z",
        usage(100, 10),
        usage(100, 10),
        { usedPercent: 12 },
      ),
      // The quick ten-minute rise is withheld as a contradicted leading
      // snapshot; the later reading is admitted when the source is flushed.
      tokenCount(
        "2026-07-25T00:00:02.000Z",
        usage(200, 20),
        usage(100, 10),
        { usedPercent: 25 },
      ),
    ],
  });
  try {
    const built = await build(root);
    assert.equal(built.generation.status, "complete");
    assert.equal(built.generation.quotaProvenanceComplete, true);
    const database = openLocalUnifiedIndex(join(root, "index.sqlite"), { readOnly: true });
    try {
      const rows = database.prepare(`
        SELECT admission, canonical_observation_id
        FROM quota_occurrence ORDER BY slot_order, id
      `).all();
      assert.ok(rows.some((row) => row.admission === "suppressed"));
      assert.ok(rows.some((row) => row.admission === "admitted"));
      assert.equal(
        Number(database.prepare(`
          SELECT COUNT(*) AS c FROM quota_observation q
          WHERE NOT EXISTS (
            SELECT 1 FROM quota_occurrence o
            WHERE o.canonical_observation_id = q.id)
        `).get().c),
        0,
      );
    } finally {
      database.close();
    }
  } finally {
    await rm(root, { recursive: true });
  }
});

test("a forked source contributes only its post-fork turns", async () => {
  // Owner ruling: a fork's replayed parent history is not our spend. Those
  // turns were charged against the allowance in the parent thread; Codex
  // copying them into the child rollout does not make them new. Only turns at
  // or after the fork point count.
  //
  // The parent runs two turns (100 then 300 cumulative). The child replays
  // both, then runs one turn of its own taking the cumulative to 400. The only
  // new spend in the child is that last 100 input / 20 output.
  const { root } = await corpus({
    "rollout-2026-07-25T00-00-00-parent.jsonl": [
      sessionMeta("session-parent"),
      turnContext("2026-07-25T00:00:00.000Z", "gpt-5.6-terra"),
      tokenCount("2026-07-25T00:00:01.000Z", usage(100, 10), usage(100, 10)),
      tokenCount("2026-07-25T00:00:02.000Z", usage(300, 30), usage(200, 20)),
    ],
    "rollout-2026-07-25T01-00-00-child.jsonl": [
      sessionMeta("session-child", { parentId: "session-parent", threadSource: "subagent" }),
      // Replayed prefix, byte-identical cumulative snapshots, no turn_context.
      tokenCount("2026-07-25T01:00:00.000Z", usage(100, 10), usage(100, 10)),
      tokenCount("2026-07-25T01:00:01.000Z", usage(300, 30), usage(200, 20)),
      turnContext("2026-07-25T01:00:02.000Z", "gpt-5.6-sol"),
      tokenCount("2026-07-25T01:00:03.000Z", usage(400, 50), usage(100, 20)),
    ],
  });
  try {
    const result = await build(root);
    // Two parent turns + one real child turn. Not five.
    assert.equal(result.usageEvents, 3);
    assert.equal(result.forkReplayEventsSkipped, 2);
    assert.equal(result.modelMissing, 0);

    const database = openLocalUnifiedIndex(join(root, "index.sqlite"), { readOnly: true });
    try {
      const rows = database.prepare(`
        SELECT u.observed_at_ms AS ms, m.model_id AS model,
               u.tokens_in_uncached AS iu, u.tokens_out_text AS ot
        FROM usage_event u JOIN model m ON m.id = u.model_id
        ORDER BY u.observed_at_ms`).all();
      assert.deepEqual(rows.map((row) => row.model), [
        "gpt-5.6-terra",
        "gpt-5.6-terra",
        "gpt-5.6-sol",
      ]);
      // The child's own turn is charged as a delta against the replayed
      // baseline. Without the rebase on a suppressed row it would be charged
      // the entire inherited 400 as one turn.
      assert.equal(rows[2].iu, 100);
      assert.equal(rows[2].ot, 20);
      // Total spend equals the parent's real history plus the child's one turn.
      const totals = database.prepare(`
        SELECT SUM(tokens_in_uncached) AS iu, SUM(tokens_out_text) AS ot
        FROM usage_event`).get();
      assert.equal(Number(totals.iu), 400);
      assert.equal(Number(totals.ot), 50);
    } finally {
      database.close();
    }
  } finally {
    await rm(root, { recursive: true });
  }
});

test("a fork whose ancestor rollout has rotated away still suppresses its replay", async () => {
  // Rule 1 cannot fire when the parent is not in the corpus: there is no
  // ancestor snapshot set to match against. Rule 2 — no turn_context of this
  // file's own yet — is what keeps the replayed history out, and it is the
  // rule that covers the whole of a long history whose early rollouts have
  // rotated away.
  const { root } = await corpus({
    "rollout-2026-07-25T01-00-00-orphan.jsonl": [
      sessionMeta("session-child", { parentId: "session-absent", threadSource: "subagent" }),
      tokenCount("2026-07-25T01:00:00.000Z", usage(100, 10), usage(100, 10)),
      tokenCount("2026-07-25T01:00:01.000Z", usage(300, 30), usage(200, 20)),
      turnContext("2026-07-25T01:00:02.000Z", "gpt-5.6-sol"),
      tokenCount("2026-07-25T01:00:03.000Z", usage(400, 50), usage(100, 20)),
    ],
  });
  try {
    const result = await build(root);
    assert.equal(result.usageEvents, 1);
    assert.equal(result.forkReplayEventsSkipped, 0);
    assert.equal(result.unattributedForkReplayEventsSkipped, 2);
    const database = openLocalUnifiedIndex(join(root, "index.sqlite"), { readOnly: true });
    try {
      const row = database.prepare(
        "SELECT tokens_in_uncached AS iu, tokens_out_text AS ot FROM usage_event",
      ).get();
      assert.equal(row.iu, 100);
      assert.equal(row.ot, 20);
    } finally {
      database.close();
    }
  } finally {
    await rm(root, { recursive: true });
  }
});

test("a suppressed replay rebases the cumulative baseline", async () => {
  // The post-fork turn reports only a cumulative total — there is no
  // `last_token_usage` to fall back on. If a suppressed replayed row did not
  // move the baseline, this turn would have no baseline to subtract from and
  // would be dropped entirely rather than charged its real 100 tokens. (When
  // `last` is present it masks the bug, which is why this case reports only a
  // total.)
  const { root } = await corpus({
    "rollout-2026-07-25T00-00-00-parent.jsonl": [
      sessionMeta("session-parent"),
      turnContext("2026-07-25T00:00:00.000Z", "gpt-5.6-terra"),
      tokenCount("2026-07-25T00:00:01.000Z", usage(300, 30), usage(300, 30)),
    ],
    "rollout-2026-07-25T01-00-00-child.jsonl": [
      sessionMeta("session-child", { parentId: "session-parent", threadSource: "subagent" }),
      tokenCount("2026-07-25T01:00:00.000Z", usage(300, 30), usage(300, 30)),
      turnContext("2026-07-25T01:00:02.000Z", "gpt-5.6-sol"),
      tokenCountTotalOnly("2026-07-25T01:00:03.000Z", usage(400, 50)),
    ],
  });
  try {
    const result = await build(root);
    assert.equal(result.usageEvents, 2);
    const database = openLocalUnifiedIndex(join(root, "index.sqlite"), { readOnly: true });
    try {
      const rows = database.prepare(`
        SELECT m.model_id AS model, u.tokens_in_uncached AS iu, u.tokens_out_text AS ot
        FROM usage_event u JOIN model m ON m.id = u.model_id
        ORDER BY u.observed_at_ms`).all();
      assert.deepEqual(rows.map((row) => row.model), ["gpt-5.6-terra", "gpt-5.6-sol"]);
      assert.equal(rows[1].iu, 100);
      assert.equal(rows[1].ot, 20);
    } finally {
      database.close();
    }
  } finally {
    await rm(root, { recursive: true });
  }
});

test("replay after the fork's own first turn_context is still suppressed", async () => {
  // A fork can replay `turn_context` records too. Once one has been seen, rule
  // 2 stops applying and only the ancestor snapshot set can tell the remaining
  // replayed turns from real ones. This is the case that makes rule 1
  // load-bearing rather than merely corroborating.
  const { root } = await corpus({
    "rollout-2026-07-25T00-00-00-parent.jsonl": [
      sessionMeta("session-parent"),
      turnContext("2026-07-25T00:00:00.000Z", "gpt-5.6-terra"),
      tokenCount("2026-07-25T00:00:01.000Z", usage(100, 10), usage(100, 10)),
      compacted("2026-07-25T00:00:01.500Z"),
      tokenCount("2026-07-25T00:00:02.000Z", usage(300, 30), usage(200, 20)),
    ],
    "rollout-2026-07-25T01-00-00-child.jsonl": [
      sessionMeta("session-child", { parentId: "session-parent", threadSource: "subagent" }),
      // The replay carries the parent's turn_context with it.
      turnContext("2026-07-25T01:00:00.000Z", "gpt-5.6-terra"),
      tokenCount("2026-07-25T01:00:01.000Z", usage(100, 10), usage(100, 10)),
      // The inherited compaction marker must be consumed with the suppressed
      // positive replay, not attached to the child's first genuine request.
      compacted("2026-07-25T01:00:01.500Z"),
      tokenCount("2026-07-25T01:00:02.000Z", usage(300, 30), usage(200, 20)),
      // Only this is new spend.
      tokenCount("2026-07-25T01:00:03.000Z", usage(400, 50), usage(100, 20)),
    ],
  });
  try {
    const result = await build(root);
    assert.equal(result.usageEvents, 3);
    assert.equal(result.forkReplayEventsSkipped, 2);
    assert.equal(result.unattributedForkReplayEventsSkipped, 0);
    assert.equal(result.compactionEvents, 2);
    assert.equal(result.boundaryLinks, 2);
    const database = openLocalUnifiedIndex(join(root, "index.sqlite"), { readOnly: true });
    try {
      const totals = database.prepare(
        "SELECT SUM(tokens_in_uncached) AS iu, SUM(tokens_out_text) AS ot FROM usage_event",
      ).get();
      assert.equal(Number(totals.iu), 400);
      assert.equal(Number(totals.ot), 50);
      assert.equal(
        Number(database.prepare(`
          SELECT COUNT(*) AS c FROM usage_event_boundary
          WHERE compaction_before = 1`).get().c),
        1,
      );
      const child = database.prepare(`
        SELECT b.compaction_before, b.turn_context_before
        FROM usage_event u
        LEFT JOIN usage_event_boundary b ON b.current_event_key = u.event_key
        WHERE u.observed_at_ms = ?`).get(Date.parse("2026-07-25T01:00:03.000Z"));
      assert.equal(child.compaction_before, null);
      assert.equal(child.turn_context_before, null);
    } finally {
      database.close();
    }
  } finally {
    await rm(root, { recursive: true });
  }
});

test("a standalone source is never suppressed", async () => {
  // Suppression must key off lineage, not off "an event before a turn_context".
  const { root } = await corpus({
    "rollout-2026-07-25T00-00-00-solo.jsonl": [
      sessionMeta("session-solo"),
      tokenCount("2026-07-25T00:00:00.000Z", usage(100, 10), usage(100, 10)),
      turnContext("2026-07-25T00:00:01.000Z", "gpt-5.6-sol"),
      tokenCount("2026-07-25T00:00:02.000Z", usage(300, 30), usage(200, 20)),
    ],
  });
  try {
    const result = await build(root);
    assert.equal(result.usageEvents, 2);
    assert.equal(result.forkReplayEventsSkipped, 0);
    assert.equal(result.unattributedForkReplayEventsSkipped, 0);
  } finally {
    await rm(root, { recursive: true });
  }
});

test("a paginated replacement charges old removed work and only its post-boundary delta", async () => {
  const baseLines = [
    sessionMeta(THREAD_ONE),
    turnContext("2026-07-25T00:00:00.000Z", "gpt-5.6-sol"),
    tokenCount("2026-07-25T00:00:01.000Z", usage(100, 10), usage(100, 10)),
    // Work later removed from the visible branch remains actual spend.
    tokenCount("2026-07-25T00:00:02.000Z", usage(300, 30), usage(200, 20)),
  ];
  const retainedPrefix = baseLines.slice(0, 3);
  const replacementLines = [
    paginatedSessionMeta(THREAD_ONE, {
      ordinal: retainedPrefix.length,
      baseRolloutId: THREAD_ONE,
      endOrdinalExclusive: retainedPrefix.length,
      endByteOffset: jsonlBytes(retainedPrefix),
    }),
    turnContext("2026-07-25T01:00:00.000Z", "gpt-5.6-sol"),
    // No last_token_usage: the exact history seed is the only way to derive
    // the new 150/15 delta from this cumulative 250/25 counter.
    tokenCountTotalOnly("2026-07-25T01:00:01.000Z", usage(250, 25)),
  ];
  const { root } = await corpus({
    [canonicalRolloutName("2026-07-25T00-00-00", THREAD_ONE)]: baseLines,
    [canonicalRolloutName("2026-07-25T01-00-00", THREAD_ONE, ROLLOUT_TWO)]: replacementLines,
  });
  try {
    const single = await build(root);
    assert.equal(single.generation.status, "complete");
    assert.equal(single.usageEvents, 3);
    const database = openLocalUnifiedIndex(join(root, "index.sqlite"), { readOnly: true });
    try {
      const totals = database.prepare(`
        SELECT SUM(tokens_in_uncached) AS input,
               SUM(tokens_out_text) AS output,
               COUNT(DISTINCT source_local) AS sources,
               COUNT(DISTINCT session_local) AS sessions
        FROM usage_event`).get();
      assert.equal(Number(totals.input), 450);
      assert.equal(Number(totals.output), 45);
      assert.equal(Number(totals.sources), 2);
      assert.equal(Number(totals.sessions), 1);
    } finally {
      database.close();
    }

    // Exercise the worker implementation separately; its history-base seed
    // resolver must be bit-for-bit equivalent to the in-process reference.
    await rebuildLocalUnifiedIndex({
      codexHome: root,
      indexFile: join(root, "parallel.sqlite"),
      secretFile: join(root, "salt"),
      contractVersion: CONTRACT,
      workerCount: 2,
    });
    const reference = openLocalUnifiedIndex(join(root, "index.sqlite"), { readOnly: true });
    const parallel = openLocalUnifiedIndex(join(root, "parallel.sqlite"), { readOnly: true });
    try {
      assert.deepEqual(logicalProjection(parallel), logicalProjection(reference));
    } finally {
      reference.close();
      parallel.close();
    }
  } finally {
    await rm(root, { recursive: true });
  }
});

function paginatedSeedRows(indexFile) {
  const database = openLocalUnifiedIndex(indexFile, { readOnly: true });
  try {
    return database.prepare(`
      SELECT m.model_id AS model, u.reasoning_effort AS effort,
             t.codex_speed_mode AS speed, t.tier_source AS tierSource,
             t.provider_tier_raw AS rawTier, u.tokens_in_uncached AS input,
             u.tokens_out_text AS output
      FROM usage_event u
      JOIN model m ON m.id = u.model_id
      JOIN tier_semantics t ON t.id = u.tier_id
      WHERE u.observed_at_ms >= ? AND u.observed_at_ms < ?
      ORDER BY u.observed_at_ms`).all(
      Date.parse("2026-07-25T01:00:00.000Z"),
      Date.parse("2026-07-25T02:00:00.000Z"),
    ).map((row) => ({ ...row }));
  } finally {
    database.close();
  }
}

const UNKNOWN_PAGINATED_SEED_ROW = Object.freeze({
  model: "unknown",
  effort: reasoningEffortOrdinal(null),
  speed: "unknown",
  tierSource: "unobserved",
  rawTier: null,
  input: 50,
  output: 5,
});

for (const history of ["reset", "anchored-null"]) {
  for (const pipeline of ["serial rebuild", "worker rebuild", "incremental"]) {
    test(`paginated seed isolation: ${history} ${pipeline} ignores the live parent's final state`, async () => {
      const parentName = canonicalRolloutName("2026-07-25T00-00-00", THREAD_ONE);
      const childName = canonicalRolloutName("2026-07-25T01-00-00", THREAD_TWO);
      const prefix = [sessionMeta(THREAD_ONE)];
      const childMeta = history === "reset"
        ? paginatedResetSessionMeta(THREAD_TWO, { parentId: THREAD_ONE })
        : paginatedSessionMeta(THREAD_TWO, {
          ordinal: prefix.length,
          baseRolloutId: THREAD_ONE,
          endOrdinalExclusive: prefix.length,
          endByteOffset: jsonlBytes(prefix),
          parentId: THREAD_ONE,
        });
      const laterParentSettings = [
        turnContext("2026-07-25T03:00:00.000Z", "gpt-6-astra", "ultra"),
        threadSettings("2026-07-25T03:00:00.500Z", "priority"),
        tokenCount("2026-07-25T03:00:01.000Z", usage(300, 30), usage(200, 20)),
      ];
      const { root, sessions } = await corpus({
        [parentName]: [
          ...prefix,
          turnContext("2026-07-25T00:00:00.000Z", "gpt-5.6-sol", "low"),
          tokenCount("2026-07-25T00:00:01.000Z", usage(100, 10), usage(100, 10)),
          // This update occurs after the child's usage. Neither a reset nor
          // the exact all-null prefix may inherit the live parent's suffix.
          ...(pipeline === "incremental" ? [] : laterParentSettings),
        ],
        [childName]: [
          childMeta,
          // The first own observation establishes the independent counter;
          // its later total-only append must continue from this exact value.
          tokenCount("2026-07-25T01:00:01.000Z", usage(50, 5), usage(50, 5)),
        ],
      });
      // A reset now inherits the parent's historical model only. The exact
      // all-null base still remains unknown; later Astra never rewrites either.
      const seedRow = { ...UNKNOWN_PAGINATED_SEED_ROW,
        model: history === "reset" ? "gpt-5.6-sol" : "unknown" };
      const indexFile = join(root, "index.sqlite");
      const ingest = () => ingestLocalUnifiedIndexIncrement({
        codexHome: root,
        indexFile,
        secretFile: join(root, "salt"),
        contractVersion: CONTRACT,
      });
      try {
        const initial = pipeline === "incremental"
          ? await ingest()
          : await build(root, { workerCount: pipeline === "serial rebuild" ? 1 : 2 });
        assert.equal(initial.generation.status, "complete");
        if (pipeline !== "incremental") {
          assert.equal(initial.modelSeededFromLineage, 0);
        }
        assert.deepEqual(paginatedSeedRows(indexFile), [seedRow]);
        const provenance = openLocalUnifiedIndex(indexFile, { readOnly: true });
        try {
          const stamp = provenance.prepare(`SELECT p.parser_version
            FROM usage_event u JOIN parser_version p ON p.id = u.parser_version_id
            WHERE u.observed_at_ms = ?`).get(Date.parse("2026-07-25T01:00:01.000Z"));
          assert.equal(stamp.parser_version, history === "reset"
            ? `${LOCAL_UNIFIED_INDEX_PARSER_VERSION}-parent-model` : LOCAL_UNIFIED_INDEX_PARSER_VERSION);
        } finally { provenance.close(); }

        if (pipeline !== "incremental") return;

        // The parent also changes physically between passes: neither its
        // newly observed final model nor tier may rewrite the child's past.
        await appendFile(join(sessions, parentName), `${laterParentSettings.join("\n")}\n`);
        await appendFile(join(sessions, childName), `${tokenCountTotalOnly(
          "2026-07-25T01:00:02.000Z", usage(80, 8),
        )}\n`);
        const resumed = await ingest();
        assert.equal(resumed.sourcesResumed, 2);
        assert.equal(resumed.insertedUsageEvents, 2);
        const unknownRows = [
          seedRow,
          { ...seedRow, input: 30, output: 3 },
        ];
        assert.deepEqual(paginatedSeedRows(indexFile), unknownRows);

        // A later own declaration is positive evidence from this point only;
        // replay must neither backfill the earlier unknowns nor duplicate work.
        await appendFile(join(sessions, childName), `${[
          turnContext("2026-07-25T01:00:03.000Z", "gpt-5.6-terra", "high"),
          threadSettings("2026-07-25T01:00:03.500Z", "default"),
          tokenCountTotalOnly("2026-07-25T01:00:04.000Z", usage(120, 12)),
        ].join("\n")}\n`);
        const own = await ingest();
        assert.equal(own.sourcesResumed, 1);
        assert.equal(own.insertedUsageEvents, 1);
        assert.equal(own.totalUsageEvents, 5);
        const expected = [...unknownRows, {
          model: "gpt-5.6-terra",
          effort: reasoningEffortOrdinal("high"),
          speed: "standard",
          tierSource: "rollout_thread_settings",
          rawTier: "default",
          input: 40,
          output: 4,
        }];
        assert.deepEqual(paginatedSeedRows(indexFile), expected);

        const raw = openLocalUnifiedIndex(indexFile, { readOnly: false });
        try {
          raw.prepare(
            "UPDATE parser_version SET parser_version = replace(parser_version, ?, ?)",
          ).run(LOCAL_UNIFIED_INDEX_PARSER_VERSION, "unified-rollout-typed-v13");
        } finally {
          raw.close();
        }
        const reparsed = await ingest();
        assert.equal(reparsed.sourcesReparsedForParserVersion, 2);
        assert.equal(reparsed.usageRowsDeletedForReparse, 5);
        assert.equal(reparsed.totalUsageEvents, 5);
        assert.deepEqual(paginatedSeedRows(indexFile), expected);
        const settled = await ingest();
        assert.equal(settled.insertedUsageEvents, 0);
        assert.equal(settled.totalUsageEvents, 5);
        assert.deepEqual(paginatedSeedRows(indexFile), expected);
      } finally {
        await rm(root, { recursive: true });
      }
    });
  }
}

for (const ownTier of ["absent", "explicit-null"]) {
  test(`paginated seed isolation: anchored resume preserves ${ownTier} tier authority`, async () => {
    const parentName = canonicalRolloutName("2026-07-25T00-00-00", THREAD_ONE);
    const childName = canonicalRolloutName("2026-07-25T01-00-00", THREAD_TWO);
    const prefix = [
      sessionMeta(THREAD_ONE),
      turnContext("2026-07-25T00:00:00.000Z", "gpt-5.6-sol", "high"),
      threadSettings("2026-07-25T00:00:00.500Z", "priority"),
      tokenCount("2026-07-25T00:00:01.000Z", usage(100, 10), usage(100, 10)),
    ];
    const ownDeclarationMs = Date.parse("2026-07-25T01:00:00.500Z");
    const { root, sessions } = await corpus({
      [parentName]: [
        ...prefix,
        turnContext("2026-07-25T03:00:00.000Z", "gpt-6-astra", "ultra"),
        threadSettings("2026-07-25T03:00:00.500Z", "default"),
        tokenCount("2026-07-25T03:00:01.000Z", usage(300, 30), usage(200, 20)),
      ],
      [childName]: [
        paginatedSessionMeta(THREAD_TWO, {
          ordinal: prefix.length,
          baseRolloutId: THREAD_ONE,
          endOrdinalExclusive: prefix.length,
          endByteOffset: jsonlBytes(prefix),
          parentId: THREAD_ONE,
        }),
        ...(ownTier === "explicit-null" ? [
          threadSettings(new Date(ownDeclarationMs).toISOString(), null),
        ] : []),
        tokenCountTotalOnly("2026-07-25T01:00:01.000Z", usage(150, 15)),
      ],
    });
    const indexFile = join(root, "index.sqlite");
    const ingest = () => ingestLocalUnifiedIndexIncrement({
      codexHome: root,
      indexFile,
      secretFile: join(root, "salt"),
      contractVersion: CONTRACT,
    });
    const row = {
      model: "gpt-5.6-sol",
      effort: reasoningEffortOrdinal("high"),
      speed: ownTier === "explicit-null" ? "unknown" : "fast",
      tierSource: ownTier === "explicit-null"
        ? "rollout_thread_settings" : "lineage_inherited",
      rawTier: ownTier === "explicit-null" ? null : "priority",
      input: 50,
      output: 5,
    };
    try {
      const initial = await ingest();
      assert.equal(initial.generation.status, "complete");
      assert.deepEqual(paginatedSeedRows(indexFile), [row]);
      const database = openLocalUnifiedIndex(indexFile, { readOnly: true });
      try {
        const cursor = database.prepare(`
          SELECT carry_tier_raw AS raw, carry_tier_observed_at_ms AS observed
          FROM source_cursor WHERE carry_model = 'gpt-5.6-sol'`).get();
        assert.equal(cursor.raw, null);
        assert.equal(cursor.observed, ownTier === "explicit-null" ? ownDeclarationMs : null);
      } finally {
        database.close();
      }
      await appendFile(join(sessions, childName), `${tokenCountTotalOnly(
        "2026-07-25T01:00:02.000Z", usage(180, 18),
      )}\n`);
      const resumed = await ingest();
      assert.equal(resumed.sourcesResumed, 1);
      assert.equal(resumed.insertedUsageEvents, 1);
      assert.equal(resumed.totalUsageEvents, 4);
      const expected = [row, { ...row, input: 30, output: 3 }];
      assert.deepEqual(paginatedSeedRows(indexFile), expected);

      // Reconstructing an inherited tier must use exactly the retained prefix,
      // and an own explicit null remains authoritative after restart/rebuild.
      for (const workerCount of [1, 2]) {
        const rebuiltIndex = join(root, `rebuilt-${workerCount}.sqlite`);
        const rebuilt = await build(root, { indexFile: rebuiltIndex, workerCount });
        assert.equal(rebuilt.usageEvents, 4);
        assert.deepEqual(paginatedSeedRows(rebuiltIndex), expected);
        const reference = openLocalUnifiedIndex(indexFile, { readOnly: true });
        const fresh = openLocalUnifiedIndex(rebuiltIndex, { readOnly: true });
        try {
          assert.deepEqual(logicalProjection(reference), logicalProjection(fresh));
        } finally {
          reference.close();
          fresh.close();
        }
      }
      const settled = await ingest();
      assert.equal(settled.insertedUsageEvents, 0);
      assert.equal(settled.totalUsageEvents, 4);
    } finally {
      await rm(root, { recursive: true });
    }
  });
}

for (const history of ["reset", "anchored", "anchored-own-null"]) {
  for (const entry of ["new child", "resumed child"]) {
    test(`paginated ancestor isolation: ${history} retains tier authority for a warm inline ${entry}`, async () => {
      const childId = "33333333-3333-4333-8333-333333333333";
      const laterChildId = "44444444-4444-4444-8444-444444444444";
      const grandparentName = canonicalRolloutName("2026-07-25T00-00-00", THREAD_ONE);
      const parentName = canonicalRolloutName("2026-07-25T00-30-00", THREAD_TWO);
      const childName = canonicalRolloutName("2026-07-25T01-00-00", childId);
      const prefix = [
        sessionMeta(THREAD_ONE),
        turnContext("2026-07-25T00:00:00.000Z", "gpt-5.6-sol", "high"),
        threadSettings("2026-07-25T00:00:00.500Z", "default"),
        tokenCount("2026-07-25T00:00:01.000Z", usage(100, 10), usage(100, 10)),
      ];
      const parentMeta = history === "reset"
        ? paginatedResetSessionMeta(THREAD_TWO, { parentId: THREAD_ONE })
        : paginatedSessionMeta(THREAD_TWO, {
          ordinal: prefix.length,
          baseRolloutId: THREAD_ONE,
          endOrdinalExclusive: prefix.length,
          endByteOffset: jsonlBytes(prefix),
          parentId: THREAD_ONE,
        });
      const childLines = (id, minute) => [
        sessionMeta(id, { parentId: THREAD_TWO, threadSource: "subagent" }),
        turnContext(`2026-07-25T01:${minute}:00.000Z`, "gpt-5.6-sol", "high"),
        tokenCount(`2026-07-25T01:${minute}:01.000Z`, usage(225, 22), usage(75, 7)),
      ];
      const { root, sessions } = await corpus({
        [grandparentName]: [
          ...prefix,
          // The live logical grandparent is Fast. An unchanged paginated
          // ancestor must terminate traversal before this unrelated suffix.
          turnContext("2026-07-25T03:00:00.000Z", "gpt-6-astra", "ultra"),
          threadSettings("2026-07-25T03:00:00.500Z", "priority"),
          tokenCount("2026-07-25T03:00:01.000Z", usage(300, 30), usage(200, 20)),
        ],
        [parentName]: [
          parentMeta,
          turnContext("2026-07-25T00:30:00.000Z", "gpt-5.6-sol", "high"),
          ...(history === "anchored-own-null" ? [
            threadSettings("2026-07-25T00:30:00.500Z", null),
          ] : []),
          tokenCount("2026-07-25T00:30:01.000Z", usage(150, 15), usage(50, 5)),
        ],
        // This first inline descendant makes replay snapshots durable before
        // the warm pass; the paginated parent must genuinely remain unscanned.
        [childName]: childLines(childId, "00"),
      });
      const indexFile = join(root, "index.sqlite");
      const ingest = () => ingestLocalUnifiedIndexIncrement({
        codexHome: root,
        indexFile,
        secretFile: join(root, "salt"),
        contractVersion: CONTRACT,
      });
      const row = {
        model: "gpt-5.6-sol",
        effort: reasoningEffortOrdinal("high"),
        speed: history === "anchored" ? "standard" : "unknown",
        tierSource: history === "reset" ? "unobserved" : "lineage_inherited",
        rawTier: history === "anchored" ? "default" : null,
        input: 75,
        output: 7,
      };
      try {
        const initial = await ingest();
        assert.equal(initial.generation.status, "complete");
        assert.equal(initial.totalUsageEvents, 4);
        assert.deepEqual(paginatedSeedRows(indexFile), [row]);
        for (const workerCount of [1, 2]) {
          const freshIndex = join(root, `fresh-${workerCount}.sqlite`);
          const fresh = await build(root, { indexFile: freshIndex, workerCount });
          assert.equal(fresh.usageEvents, 4);
          assert.deepEqual(paginatedSeedRows(freshIndex), [row]);
        }
        if (entry === "new child") {
          await writeFile(join(sessions, canonicalRolloutName(
            "2026-07-25T01-10-00", laterChildId,
          )), `${childLines(laterChildId, "10").join("\n")}\n`);
        } else {
          await appendFile(join(sessions, childName), `${tokenCount(
            "2026-07-25T01:00:02.000Z", usage(250, 25), usage(25, 3),
          )}\n`);
        }
        const warm = await ingest();
        assert.equal(warm.sourcesRescanned, entry === "new child" ? 1 : 0);
        assert.equal(warm.sourcesResumed, entry === "resumed child" ? 1 : 0);
        assert.equal(warm.sourcesSkipped, entry === "new child" ? 3 : 2);
        assert.equal(warm.insertedUsageEvents, 1);
        assert.equal(warm.totalUsageEvents, 5);
        const expected = [row, entry === "new child"
          ? row : { ...row, input: 25, output: 3 }];
        assert.deepEqual(paginatedSeedRows(indexFile), expected);
        for (const workerCount of [1, 2]) {
          const freshIndex = join(root, `fresh-warm-${workerCount}.sqlite`);
          const fresh = await build(root, { indexFile: freshIndex, workerCount });
          assert.equal(fresh.usageEvents, 5);
          assert.deepEqual(paginatedSeedRows(freshIndex), expected);
          const warmDatabase = openLocalUnifiedIndex(indexFile, { readOnly: true });
          const freshDatabase = openLocalUnifiedIndex(freshIndex, { readOnly: true });
          try {
            assert.deepEqual(logicalProjection(warmDatabase), logicalProjection(freshDatabase));
          } finally {
            warmDatabase.close();
            freshDatabase.close();
          }
        }
        const settled = await ingest();
        assert.equal(settled.insertedUsageEvents, 0);
        assert.equal(settled.totalUsageEvents, warm.totalUsageEvents);
        assert.deepEqual(paginatedSeedRows(indexFile), expected);
      } finally {
        await rm(root, { recursive: true });
      }
    });
  }
}

for (const history of ["reset", "anchored"]) {
  for (const pipeline of ["serial rebuild", "worker rebuild", "warm new child", "warm resume"]) {
    test(`paginated replay isolation: ${history} ${pipeline} limits inline suppression to selected history`, async () => {
      const childId = "33333333-3333-4333-8333-333333333333";
      const grandparentName = canonicalRolloutName("2026-07-25T00-00-00", THREAD_ONE);
      const parentName = canonicalRolloutName("2026-07-25T00-30-00", THREAD_TWO);
      const childName = canonicalRolloutName("2026-07-25T01-00-00", childId);
      const prefix = [
        sessionMeta(THREAD_ONE),
        turnContext("2026-07-25T00:00:00.000Z", "gpt-5.6-sol", "high"),
        tokenCount("2026-07-25T00:00:01.000Z", usage(100, 10), usage(100, 10)),
      ];
      const parentMeta = history === "reset"
        ? paginatedResetSessionMeta(THREAD_TWO, { parentId: THREAD_ONE })
        : paginatedSessionMeta(THREAD_TWO, {
          ordinal: prefix.length,
          baseRolloutId: THREAD_ONE,
          endOrdinalExclusive: prefix.length,
          endByteOffset: jsonlBytes(prefix),
          parentId: THREAD_ONE,
        });
      const parentTotal = history === "reset" ? usage(50, 5) : usage(150, 15);
      const childTail = [
        // X is new work after a reset, but actual selected history for an
        // anchored parent. It is suppressed only in the anchored variant.
        tokenCount("2026-07-25T01:00:01.000Z", usage(100, 10), usage(100, 10)),
        // Z matches removed grandparent suffix work, never the parent's
        // selected history. It is real child usage in both variants.
        tokenCount("2026-07-25T01:00:02.000Z", usage(300, 30), usage(200, 20)),
        // Y is the paginated parent's own snapshot and must still suppress.
        tokenCount("2026-07-25T01:00:03.000Z", parentTotal, usage(50, 5)),
      ];
      const { root, sessions } = await corpus({
        [grandparentName]: [
          ...prefix,
          tokenCount("2026-07-25T00:00:02.000Z", usage(300, 30), usage(200, 20)),
        ],
        [parentName]: [
          parentMeta,
          turnContext("2026-07-25T00:30:00.000Z", "gpt-5.6-sol", "high"),
          tokenCount("2026-07-25T00:30:01.000Z", parentTotal, usage(50, 5)),
        ],
        [childName]: [
          sessionMeta(childId, { parentId: THREAD_TWO, threadSource: "subagent" }),
          turnContext("2026-07-25T01:00:00.000Z", "gpt-5.6-sol", "high"),
          ...(pipeline.startsWith("warm ") ? [] : childTail),
        ],
      });
      const indexFile = join(root, "index.sqlite");
      const ingest = () => ingestLocalUnifiedIndexIncrement({
        codexHome: root,
        indexFile,
        secretFile: join(root, "salt"),
        contractVersion: CONTRACT,
      });
      const row = {
        model: "gpt-5.6-sol",
        effort: reasoningEffortOrdinal("high"),
        speed: "unknown",
        tierSource: "unobserved",
        rawTier: null,
        input: 100,
        output: 10,
      };
      const expected = [
        ...(history === "reset" ? [row] : []),
        { ...row, input: 200, output: 20 },
      ];
      try {
        let result;
        if (pipeline.startsWith("warm ")) {
          const initial = await ingest();
          assert.equal(initial.totalUsageEvents, 3);
          if (pipeline === "warm new child") {
            const laterChildId = "44444444-4444-4444-8444-444444444444";
            await writeFile(join(sessions, canonicalRolloutName(
              "2026-07-25T01-10-00", laterChildId,
            )), `${[
              sessionMeta(laterChildId, { parentId: THREAD_TWO, threadSource: "subagent" }),
              turnContext("2026-07-25T01:00:00.000Z", "gpt-5.6-sol", "high"),
              ...childTail,
            ].join("\n")}\n`);
          } else {
            await appendFile(join(sessions, childName), `${childTail.join("\n")}\n`);
          }
          result = await ingest();
          assert.equal(result.sourcesRescanned, pipeline === "warm new child" ? 1 : 0);
          assert.equal(result.sourcesResumed, pipeline === "warm resume" ? 1 : 0);
          assert.equal(result.sourcesSkipped, pipeline === "warm new child" ? 3 : 2);
        } else {
          result = await build(root, { workerCount: pipeline === "serial rebuild" ? 1 : 2 });
        }
        assert.equal(result.generation.status, "complete");
        assert.deepEqual(paginatedSeedRows(indexFile), expected);
        assert.equal(result.forkReplayEventsSkipped, history === "reset" ? 1 : 2);
        const settled = await ingest();
        assert.equal(settled.insertedUsageEvents, 0);
        assert.equal(settled.totalUsageEvents, 3 + expected.length);
        assert.deepEqual(paginatedSeedRows(indexFile), expected);
      } finally {
        await rm(root, { recursive: true });
      }
    });
  }
}

test("a later inline fork inherits only the selected paginated history snapshots", async () => {
  const baseLines = [
    sessionMeta(THREAD_ONE),
    turnContext("2026-07-25T00:00:00.000Z", "gpt-5.6-sol"),
    tokenCount("2026-07-25T00:00:01.000Z", usage(100, 10), usage(100, 10)),
    // This paid work is retained in accounting but removed from the visible
    // branch. Its cumulative snapshot must not suppress coincidentally equal
    // new work in a later inline fork.
    tokenCount("2026-07-25T00:00:02.000Z", usage(300, 30), usage(200, 20)),
  ];
  const retainedPrefix = baseLines.slice(0, 3);
  const replacementLines = [
    paginatedSessionMeta(THREAD_ONE, {
      ordinal: retainedPrefix.length,
      baseRolloutId: THREAD_ONE,
      endOrdinalExclusive: retainedPrefix.length,
      endByteOffset: jsonlBytes(retainedPrefix),
    }),
  ];
  const childLines = [
    sessionMeta(THREAD_TWO, {
      parentId: THREAD_ONE,
      threadSource: "subagent",
    }),
    // Replayed retained prefix, suppressed by the pre-turn-context rule.
    tokenCount("2026-07-25T02:00:00.000Z", usage(100, 10), usage(100, 10)),
    turnContext("2026-07-25T02:00:01.000Z", "gpt-5.6-sol"),
    // This is genuinely new spend but deliberately shares the removed
    // suffix's cumulative/last snapshot. A union of every physical parent
    // generation would wrongly suppress it.
    tokenCount("2026-07-25T02:00:02.000Z", usage(300, 30), usage(200, 20)),
  ];
  const { root } = await corpus({
    [canonicalRolloutName("2026-07-25T00-00-00", THREAD_ONE)]: baseLines,
    [canonicalRolloutName(
      "2026-07-25T01-00-00",
      THREAD_ONE,
      ROLLOUT_TWO,
    )]: replacementLines,
    [canonicalRolloutName("2026-07-25T02-00-00", THREAD_TWO)]: childLines,
  });
  try {
    const single = await build(root);
    assert.equal(single.generation.status, "complete");
    assert.equal(single.usageEvents, 3);
    assert.equal(single.forkReplayEventsSkipped, 1);
    const database = openLocalUnifiedIndex(join(root, "index.sqlite"), {
      readOnly: true,
    });
    try {
      const totals = database.prepare(`
        SELECT SUM(tokens_in_uncached) AS input,
               SUM(tokens_out_text) AS output
        FROM usage_event`).get();
      assert.equal(Number(totals.input), 500);
      assert.equal(Number(totals.output), 50);
    } finally {
      database.close();
    }

    const parallel = await rebuildLocalUnifiedIndex({
      codexHome: root,
      indexFile: join(root, "parallel-history.sqlite"),
      secretFile: join(root, "salt"),
      contractVersion: CONTRACT,
      workerCount: 2,
    });
    assert.equal(parallel.usageEvents, 3);
    const parallelDatabase = openLocalUnifiedIndex(
      join(root, "parallel-history.sqlite"),
      { readOnly: true },
    );
    try {
      const totals = parallelDatabase.prepare(`
        SELECT SUM(tokens_in_uncached) AS input,
               SUM(tokens_out_text) AS output
        FROM usage_event`).get();
      assert.equal(Number(totals.input), 500);
      assert.equal(Number(totals.output), 50);
    } finally {
      parallelDatabase.close();
    }
  } finally {
    await rm(root, { recursive: true });
  }
});

test("a no-base paginated replacement resets persisted and worker lineage snapshots", async () => {
  const originalName = canonicalRolloutName(
    "2026-07-25T00-00-00",
    THREAD_ONE,
  );
  const replacementName = canonicalRolloutName(
    "2026-07-25T01-00-00",
    THREAD_ONE,
    ROLLOUT_TWO,
  );
  const childName = canonicalRolloutName(
    "2026-07-25T02-00-00",
    THREAD_TWO,
  );
  const { root, sessions } = await corpus({
    [originalName]: [
      sessionMeta(THREAD_ONE),
      turnContext("2026-07-25T00:00:00.000Z", "gpt-5.6-sol"),
      tokenCount("2026-07-25T00:00:01.000Z", usage(100, 10), usage(100, 10)),
      tokenCount("2026-07-25T00:00:02.000Z", usage(300, 30), usage(200, 20)),
    ],
    [replacementName]: [
      paginatedResetSessionMeta(THREAD_ONE),
      turnContext("2026-07-25T01:00:00.000Z", "gpt-5.6-sol"),
      tokenCount("2026-07-25T01:00:01.000Z", usage(50, 5), usage(50, 5)),
    ],
  });
  try {
    const stateFile = join(root, "state_5.sqlite");
    const state = new DatabaseSync(stateFile);
    state.exec("CREATE TABLE threads(id TEXT, rollout_path TEXT)");
    state.prepare("INSERT INTO threads(id, rollout_path) VALUES (?, ?)").run(
      THREAD_ONE,
      join(sessions, replacementName),
    );
    state.close();
    await chmod(stateFile, 0o600);

    const initial = await build(root);
    assert.equal(initial.generation.status, "complete");
    assert.equal(initial.usageEvents, 3);

    await writeFile(join(sessions, childName), `${[
      sessionMeta(THREAD_TWO, {
        parentId: THREAD_ONE,
        threadSource: "subagent",
      }),
      turnContext("2026-07-25T02:00:00.000Z", "gpt-5.6-sol"),
      // This selected-generation snapshot is inherited and suppressed.
      tokenCount("2026-07-25T02:00:01.000Z", usage(50, 5), usage(50, 5)),
      // This matches the replaced physical generation. It is genuinely new
      // work and must remain after the no-base reset clears that old set.
      tokenCount("2026-07-25T02:00:02.000Z", usage(300, 30), usage(200, 20)),
    ].join("\n")}\n`);

    const incremental = await ingestLocalUnifiedIndexIncrement({
      codexHome: root,
      indexFile: join(root, "index.sqlite"),
      secretFile: join(root, "salt"),
      contractVersion: CONTRACT,
    });
    assert.equal(incremental.generation.status, "complete");
    assert.equal(incremental.totalUsageEvents, 4);
    assert.equal(incremental.forkReplayEventsSkipped, 1);

    const serial = await rebuildLocalUnifiedIndex({
      codexHome: root,
      indexFile: join(root, "serial-reset.sqlite"),
      secretFile: join(root, "salt"),
      contractVersion: CONTRACT,
      workerCount: 1,
    });
    assert.equal(serial.generation.status, "complete");
    assert.equal(serial.usageEvents, 4);
    assert.equal(serial.forkReplayEventsSkipped, 1);

    const parallel = await rebuildLocalUnifiedIndex({
      codexHome: root,
      indexFile: join(root, "parallel-reset.sqlite"),
      secretFile: join(root, "salt"),
      contractVersion: CONTRACT,
      workerCount: 2,
    });
    assert.equal(parallel.generation.status, "complete");
    assert.equal(parallel.usageEvents, 4);
    assert.equal(parallel.forkReplayEventsSkipped, 1);

    const referenceDatabase = openLocalUnifiedIndex(
      join(root, "index.sqlite"),
      { readOnly: true },
    );
    const parallelDatabase = openLocalUnifiedIndex(
      join(root, "parallel-reset.sqlite"),
      { readOnly: true },
    );
    const serialDatabase = openLocalUnifiedIndex(
      join(root, "serial-reset.sqlite"),
      { readOnly: true },
    );
    try {
      assert.deepEqual(
        logicalProjection(serialDatabase),
        logicalProjection(referenceDatabase),
      );
      assert.deepEqual(
        logicalProjection(parallelDatabase),
        logicalProjection(referenceDatabase),
      );
    } finally {
      referenceDatabase.close();
      serialDatabase.close();
      parallelDatabase.close();
    }
  } finally {
    await rm(root, { recursive: true });
  }
});

test("lineage snapshots follow the selected original instead of a newer unselected reset", async () => {
  const originalName = canonicalRolloutName(
    "2026-07-25T00-00-00",
    THREAD_ONE,
  );
  const replacementName = canonicalRolloutName(
    "2026-07-25T01-00-00",
    THREAD_ONE,
    ROLLOUT_TWO,
  );
  const childName = canonicalRolloutName(
    "2026-07-25T02-00-00",
    THREAD_TWO,
  );
  const { root, sessions } = await corpus({
    [originalName]: [
      sessionMeta(THREAD_ONE),
      turnContext("2026-07-25T00:00:00.000Z", "gpt-5.6-sol"),
      tokenCount("2026-07-25T00:00:01.000Z", usage(100), usage(100)),
    ],
    [replacementName]: [
      paginatedResetSessionMeta(THREAD_ONE),
      turnContext("2026-07-25T01:00:00.000Z", "gpt-5.6-sol"),
      tokenCount("2026-07-25T01:00:01.000Z", usage(50), usage(50)),
    ],
  });
  try {
    const stateFile = join(root, "state_5.sqlite");
    const state = new DatabaseSync(stateFile);
    state.exec("CREATE TABLE threads(id TEXT, rollout_path TEXT)");
    state.prepare("INSERT INTO threads(id, rollout_path) VALUES (?, ?)").run(
      THREAD_ONE,
      join(sessions, originalName),
    );
    state.close();
    await chmod(stateFile, 0o600);

    const initial = await build(root);
    assert.equal(initial.generation.status, "complete");
    assert.equal(initial.usageEvents, 2);

    await writeFile(join(sessions, childName), `${[
      sessionMeta(THREAD_TWO, {
        parentId: THREAD_ONE,
        threadSource: "subagent",
      }),
      turnContext("2026-07-25T02:00:00.000Z", "gpt-5.6-sol"),
      // The explicitly selected original owns this inherited snapshot.
      tokenCount("2026-07-25T02:00:01.000Z", usage(100), usage(100)),
      // The unselected replacement reported this snapshot. It is new work on
      // the selected branch and must not be suppressed by filename order.
      tokenCount("2026-07-25T02:00:02.000Z", usage(50), usage(50)),
    ].join("\n")}\n`);

    const incremental = await ingestLocalUnifiedIndexIncrement({
      codexHome: root,
      indexFile: join(root, "index.sqlite"),
      secretFile: join(root, "salt"),
      contractVersion: CONTRACT,
    });
    assert.equal(incremental.generation.status, "complete");
    assert.equal(incremental.totalUsageEvents, 3);
    assert.equal(incremental.forkReplayEventsSkipped, 1);

    const parallel = await rebuildLocalUnifiedIndex({
      codexHome: root,
      indexFile: join(root, "parallel-selected-original.sqlite"),
      secretFile: join(root, "salt"),
      contractVersion: CONTRACT,
      workerCount: 2,
    });
    assert.equal(parallel.generation.status, "complete");
    assert.equal(parallel.usageEvents, 3);
    assert.equal(parallel.forkReplayEventsSkipped, 1);

    for (const indexFile of [
      join(root, "index.sqlite"),
      join(root, "parallel-selected-original.sqlite"),
    ]) {
      const database = openLocalUnifiedIndex(indexFile, { readOnly: true });
      try {
        const totals = database.prepare(`
          SELECT COUNT(*) AS events, SUM(tokens_in_uncached) AS input
          FROM usage_event
        `).get();
        assert.equal(Number(totals.events), 3);
        assert.equal(Number(totals.input), 200);
      } finally {
        database.close();
      }
    }
  } finally {
    await rm(root, { recursive: true });
  }
});

test("selected head isolation: logical head resolution refuses ambiguous and retired canonical sources", () => {
  const source = (fields = {}) => Object.freeze({
    lineage: Object.freeze({ sessionId: THREAD_ONE }),
    ...fields,
  });
  const selected = source({ rolloutId: ROLLOUT_TWO, resolvedHead: true });
  const retired = source({ rolloutId: ROLLOUT_THREE, resolvedHead: false });
  const original = source({ rolloutId: THREAD_ONE, resolvedHead: false });
  for (const members of [
    [selected, original, retired],
    [retired, selected, original],
    [original, retired, selected],
  ]) {
    const heads = resolveLogicalRolloutHeads(Object.freeze(members));
    assert.equal(heads.size, 1);
    assert.equal(heads.get(THREAD_ONE), selected, "return the explicit head, not the last visited source");
  }
  for (const legacy of [source(), source({ rolloutId: null })]) {
    const heads = resolveLogicalRolloutHeads([legacy]);
    assert.equal(heads.size, 1);
    assert.equal(heads.get(THREAD_ONE), legacy, "single legacy source remains compatible");
  }
  for (const members of [
    [],
    [retired],
    [source({ rolloutId: THREAD_ONE })],
    [original, retired],
    [source(), source()],
    [source(), retired],
    [selected, source({ rolloutId: ROLLOUT_THREE, resolvedHead: true })],
    [{ rolloutId: THREAD_ONE, resolvedHead: true }],
  ]) {
    assert.equal(resolveLogicalRolloutHeads(members).size, 0);
  }
  const otherLegacy = source({ lineage: Object.freeze({ sessionId: THREAD_TWO }) });
  const mixed = resolveLogicalRolloutHeads([original, retired, otherLegacy]);
  assert.equal(mixed.size, 1);
  assert.equal(mixed.has(THREAD_ONE), false);
  assert.equal(mixed.get(THREAD_TWO), otherLegacy, "ambiguity is scoped to its logical session");
});

for (const pipeline of ["serial rebuild", "worker rebuild", "warm new child", "warm resume"]) {
  test(`selected head isolation: ${pipeline} ignores a deeper retired continuation for inline inheritance`, async () => {
    const originalName = canonicalRolloutName("2026-07-25T00-00-00", THREAD_ONE);
    const selectedName = canonicalRolloutName("2026-07-25T01-00-00", THREAD_ONE, ROLLOUT_TWO);
    const retiredName = canonicalRolloutName("2026-07-25T02-00-00", THREAD_ONE, ROLLOUT_THREE);
    const childName = canonicalRolloutName("2026-07-25T03-00-00", THREAD_TWO);
    const original = [
      sessionMeta(THREAD_ONE),
      turnContext("2026-07-25T00:00:00.000Z", "gpt-5.6-sol", "high"),
      tokenCount("2026-07-25T00:00:01.000Z", usage(100, 10), usage(100, 10)),
    ];
    const childContext = JSON.stringify({
      timestamp: "2026-07-25T03:00:00.000Z",
      type: "turn_context",
      payload: {},
    });
    const childTail = [
      // The retired branch's snapshot is not selected history. Coincidentally
      // equal work after the child's own turn remains a genuine new charge.
      tokenCount("2026-07-25T03:00:01.000Z", usage(300, 30), usage(200, 20)),
      // Conversely, the selected reset's own snapshot still suppresses.
      tokenCount("2026-07-25T03:00:02.000Z", usage(50, 5), usage(50, 5)),
    ];
    const { root, sessions } = await corpus({
      [originalName]: original,
      [selectedName]: [
        paginatedResetSessionMeta(THREAD_ONE),
        turnContext("2026-07-25T01:00:00.000Z", "gpt-5.6-terra", "low"),
        threadSettings("2026-07-25T01:00:00.500Z", "default"),
        tokenCount("2026-07-25T01:00:01.000Z", usage(50, 5), usage(50, 5)),
      ],
      [retiredName]: [
        paginatedSessionMeta(THREAD_ONE, {
          ordinal: original.length,
          baseRolloutId: THREAD_ONE,
          endOrdinalExclusive: original.length,
          endByteOffset: jsonlBytes(original),
        }),
        turnContext("2026-07-25T02:00:00.000Z", "gpt-6-astra", "ultra"),
        threadSettings("2026-07-25T02:00:00.500Z", "priority"),
        tokenCount("2026-07-25T02:00:01.000Z", usage(300, 30), usage(200, 20)),
      ],
      [childName]: [
        sessionMeta(THREAD_TWO, { parentId: THREAD_ONE, threadSource: "subagent" }),
        childContext,
        ...(pipeline.startsWith("warm ") ? [] : childTail),
      ],
    });
    const indexFile = join(root, "index.sqlite");
    const ingest = () => ingestLocalUnifiedIndexIncrement({
      codexHome: root,
      indexFile,
      secretFile: join(root, "salt"),
      contractVersion: CONTRACT,
    });
    const expected = [{
      model: "gpt-5.6-terra",
      effort: reasoningEffortOrdinal("low"),
      speed: "standard",
      tierSource: "lineage_inherited",
      input: 200,
      output: 20,
    }];
    const inspectSelected = (file) => {
      const database = openLocalUnifiedIndex(file, { readOnly: true });
      try {
        const childRows = database.prepare(`
          SELECT m.model_id AS model, u.reasoning_effort AS effort,
                 t.codex_speed_mode AS speed, t.tier_source AS tierSource,
                 u.tokens_in_uncached AS input, u.tokens_out_text AS output
          FROM usage_event u
          JOIN model m ON m.id = u.model_id
          JOIN tier_semantics t ON t.id = u.tier_id
          WHERE u.observed_at_ms >= ?
          ORDER BY u.observed_at_ms`).all(Date.parse("2026-07-25T03:00:00.000Z"))
          .map((row) => ({ ...row }));
        assert.deepEqual(childRows, expected);
        const totals = database.prepare(`
          SELECT COUNT(*) AS events, SUM(tokens_in_uncached) AS input,
                 SUM(tokens_out_text) AS output FROM usage_event`).get();
        assert.equal(totals.events, 4);
        assert.equal(totals.input, 550);
        assert.equal(totals.output, 55);
        // Selection controls inheritance, not retention: all three paid
        // parent physical generations remain accounted under their own model.
        assert.deepEqual(database.prepare(`
          SELECT m.model_id AS model, SUM(u.tokens_in_uncached) AS input
          FROM usage_event u JOIN model m ON m.id = u.model_id
          WHERE u.observed_at_ms < ? GROUP BY m.model_id ORDER BY m.model_id`)
          .all(Date.parse("2026-07-25T03:00:00.000Z")).map((row) => ({ ...row })), [
          { model: "gpt-5.6-sol", input: 100 },
          { model: "gpt-5.6-terra", input: 50 },
          { model: "gpt-6-astra", input: 200 },
        ]);
      } finally {
        database.close();
      }
    };
    try {
      const stateFile = join(root, "state_5.sqlite");
      const state = new DatabaseSync(stateFile);
      try {
        state.exec("CREATE TABLE threads(id TEXT, rollout_path TEXT)");
        state.prepare("INSERT INTO threads(id, rollout_path) VALUES (?, ?)").run(
          THREAD_ONE, join(sessions, selectedName),
        );
      } finally {
        state.close();
      }
      await chmod(stateFile, 0o600);
      let result;
      if (pipeline.startsWith("warm ")) {
        const initial = await ingest();
        assert.equal(initial.totalUsageEvents, 3);
        if (pipeline === "warm new child") {
          const laterChildId = "33333333-3333-4333-8333-333333333333";
          await writeFile(join(sessions, canonicalRolloutName(
            "2026-07-25T03-10-00", laterChildId,
          )), `${[
            sessionMeta(laterChildId, { parentId: THREAD_ONE, threadSource: "subagent" }),
            childContext,
            ...childTail,
          ].join("\n")}\n`);
        } else {
          await appendFile(join(sessions, childName), `${childTail.join("\n")}\n`);
        }
        result = await ingest();
        assert.equal(result.sourcesRescanned, pipeline === "warm new child" ? 1 : 0);
        assert.equal(result.sourcesResumed, pipeline === "warm resume" ? 1 : 0);
        assert.equal(result.sourcesSkipped, pipeline === "warm new child" ? 4 : 3);
      } else {
        result = await build(root, { workerCount: pipeline === "serial rebuild" ? 1 : 2 });
      }
      assert.equal(result.generation.status, "complete");
      assert.equal(result.forkReplayEventsSkipped, 1);
      inspectSelected(indexFile);
      const settled = await ingest();
      assert.equal(settled.insertedUsageEvents, 0);
      assert.equal(settled.totalUsageEvents, 4);
      inspectSelected(indexFile);
    } finally {
      await rm(root, { recursive: true });
    }
  });
}

test("a replacement counter reset re-anchors once, charges per-turn usage, and records the regression", async () => {
  const baseLines = [
    sessionMeta(THREAD_ONE),
    turnContext("2026-07-25T00:00:00.000Z", "gpt-5.6-sol"),
    tokenCount("2026-07-25T00:00:01.000Z", usage(100, 10), usage(100, 10)),
  ];
  const replacementLines = [
    paginatedSessionMeta(THREAD_ONE, {
      ordinal: baseLines.length,
      baseRolloutId: THREAD_ONE,
      endOrdinalExclusive: baseLines.length,
      endByteOffset: jsonlBytes(baseLines),
    }),
    turnContext("2026-07-25T01:00:00.000Z", "gpt-5.6-sol"),
    tokenCount("2026-07-25T01:00:01.000Z", usage(50, 5), usage(50, 5)),
    tokenCount("2026-07-25T01:00:02.000Z", usage(100, 10), usage(50, 5)),
  ];
  const { root } = await corpus({
    [canonicalRolloutName("2026-07-25T00-00-00", THREAD_ONE)]: baseLines,
    [canonicalRolloutName("2026-07-25T01-00-00", THREAD_ONE, ROLLOUT_TWO)]: replacementLines,
  });
  try {
    await build(root);
    const database = openLocalUnifiedIndex(join(root, "index.sqlite"), { readOnly: true });
    try {
      const totals = database.prepare(`
        SELECT SUM(tokens_in_uncached) AS input,
               SUM(tokens_out_text) AS output
        FROM usage_event`).get();
      assert.equal(Number(totals.input), 200);
      assert.equal(Number(totals.output), 20);
      assert.equal(Number(database.prepare(`
        SELECT COALESCE(SUM(count), 0) AS count FROM source_diagnostic
        WHERE code = 'cumulativeCounterRegressions'`).get().count), 1);
    } finally {
      database.close();
    }
  } finally {
    await rm(root, { recursive: true });
  }
});

test("a third physical generation appends incrementally with a recursively resolved history seed", async () => {
  const baseLines = [
    sessionMeta(THREAD_ONE),
    turnContext("2026-07-25T00:00:00.000Z", "gpt-5.6-sol"),
    tokenCount("2026-07-25T00:00:01.000Z", usage(100, 10), usage(100, 10)),
  ];
  const replacementLines = [
    paginatedSessionMeta(THREAD_ONE, {
      ordinal: baseLines.length,
      baseRolloutId: THREAD_ONE,
      endOrdinalExclusive: baseLines.length,
      endByteOffset: jsonlBytes(baseLines),
    }),
    turnContext("2026-07-25T01:00:00.000Z", "gpt-5.6-sol"),
    tokenCountTotalOnly("2026-07-25T01:00:01.000Z", usage(150, 15)),
  ];
  const baseName = canonicalRolloutName("2026-07-25T00-00-00", THREAD_ONE);
  const replacementName = canonicalRolloutName(
    "2026-07-25T01-00-00",
    THREAD_ONE,
    ROLLOUT_TWO,
  );
  const { root, sessions } = await corpus({
    [baseName]: baseLines,
    [replacementName]: replacementLines,
  });
  const indexFile = join(root, "index.sqlite");
  try {
    const first = await build(root);
    assert.equal(first.usageEvents, 2);
    const thirdLines = [
      paginatedSessionMeta(THREAD_ONE, {
        ordinal: baseLines.length + replacementLines.length,
        baseRolloutId: ROLLOUT_TWO,
        endOrdinalExclusive: baseLines.length + replacementLines.length,
        endByteOffset: jsonlBytes(replacementLines),
      }),
      turnContext("2026-07-25T02:00:00.000Z", "gpt-5.6-sol"),
      tokenCountTotalOnly("2026-07-25T02:00:01.000Z", usage(190, 19)),
    ];
    await writeFile(join(
      sessions,
      canonicalRolloutName("2026-07-25T02-00-00", THREAD_ONE, ROLLOUT_THREE),
    ), `${thirdLines.join("\n")}\n`);

    const advanced = await ingestLocalUnifiedIndexIncrement({
      codexHome: root,
      indexFile,
      secretFile: join(root, "salt"),
      contractVersion: CONTRACT,
    });
    assert.equal(advanced.rebuilt, undefined);
    assert.equal(advanced.sourcesRescanned, 1);
    assert.equal(advanced.insertedUsageEvents, 1);
    assert.equal(advanced.totalUsageEvents, 3);
    const database = openLocalUnifiedIndex(indexFile, { readOnly: true });
    try {
      const totals = database.prepare(`
        SELECT SUM(tokens_in_uncached) AS input,
               SUM(tokens_out_text) AS output,
               COUNT(DISTINCT source_local) AS sources
        FROM usage_event`).get();
      assert.equal(Number(totals.input), 190);
      assert.equal(Number(totals.output), 19);
      assert.equal(Number(totals.sources), 3);
    } finally {
      database.close();
    }
  } finally {
    await rm(root, { recursive: true });
  }
});

test("same-thread rollout events at identical timestamp and byte offset keep distinct event keys", async () => {
  const baseMeta = sessionMeta(THREAD_ONE);
  const baseCutoffBytes = Buffer.byteLength(`${baseMeta}\n`);
  const replacementMeta = paginatedSessionMeta(THREAD_ONE, {
    ordinal: 1,
    baseRolloutId: THREAD_ONE,
    endOrdinalExclusive: 1,
    endByteOffset: baseCutoffBytes,
  });
  const context = turnContext("2026-07-25T00:00:00.000Z", "gpt-5.6-sol");
  const event = tokenCount(
    "2026-07-25T00:00:01.000Z",
    usage(10, 1),
    usage(10, 1),
  );
  const basePrefixBytes = Buffer.byteLength(`${baseMeta}\n${context}\n`);
  const replacementPrefixBytes = Buffer.byteLength(`${replacementMeta}\n${context}\n`);
  assert.ok(replacementPrefixBytes >= basePrefixBytes);
  const paddedContext = `${context}${" ".repeat(replacementPrefixBytes - basePrefixBytes)}`;
  assert.equal(
    Buffer.byteLength(`${baseMeta}\n${paddedContext}\n`),
    replacementPrefixBytes,
  );
  const { root } = await corpus({
    [canonicalRolloutName("2026-07-25T00-00-00", THREAD_ONE)]: [
      baseMeta,
      paddedContext,
      event,
    ],
    [canonicalRolloutName("2026-07-25T01-00-00", THREAD_ONE, ROLLOUT_TWO)]: [
      replacementMeta,
      context,
      event,
    ],
  });
  try {
    await build(root);
    const database = openLocalUnifiedIndex(join(root, "index.sqlite"), { readOnly: true });
    try {
      const rows = database.prepare(`
        SELECT observed_at_ms, source_offset, hex(source_local) AS source_local,
               hex(event_key) AS event_key
        FROM usage_event ORDER BY source_local`).all();
      assert.equal(rows.length, 2);
      assert.equal(rows[0].observed_at_ms, rows[1].observed_at_ms);
      assert.equal(rows[0].source_offset, rows[1].source_offset);
      assert.notEqual(rows[0].source_local, rows[1].source_local);
      assert.notEqual(rows[0].event_key, rows[1].event_key);
    } finally {
      database.close();
    }
  } finally {
    await rm(root, { recursive: true });
  }
});

test("one divergent thread publishes an attested partial generation and an unchanged pass terminates", async () => {
  const validLines = [
    sessionMeta(THREAD_TWO),
    turnContext("2026-07-25T00:00:00.000Z", "gpt-5.6-sol"),
    tokenCount("2026-07-25T00:00:01.000Z", usage(25, 2), usage(25, 2)),
  ];
  const divergentA = [sessionMeta(THREAD_ONE)];
  const divergentB = [
    sessionMeta(THREAD_ONE),
    turnContext("2026-07-25T00:00:00.000Z", "gpt-5.6-terra"),
  ];
  const { root } = await corpus({
    [canonicalRolloutName("2026-07-25T00-00-00", THREAD_ONE)]: divergentA,
    [canonicalRolloutName("2026-07-25T00-00-01", THREAD_ONE)]: divergentB,
    [canonicalRolloutName("2026-07-25T00-00-02", THREAD_TWO)]: validLines,
  });
  const indexFile = join(root, "index.sqlite");
  try {
    const built = await build(root);
    assert.equal(built.generation.status, "partial");
    assert.equal(built.generation.blockReason, "codex_rollout_sources_quarantined");
    assert.equal(built.generation.discoveredSourceCount, 3);
    assert.equal(built.generation.indexedSourceCount, 1);
    assert.equal(built.generation.skippedSourceCount, 2);
    assert.equal(built.generation.skippedThreadCount, 1);
    assert.deepEqual(built.generation.issueCounts, {
      codex_rollout_generation_ambiguous: {
        threadCount: 1,
        sourceCount: 2,
        sourceBytes: jsonlBytes(divergentA) + jsonlBytes(divergentB),
      },
    });
    const database = openLocalUnifiedIndex(indexFile, { readOnly: true });
    try {
      assert.deepEqual(database.prepare(`
        SELECT status, COUNT(*) AS count FROM generation_source
        WHERE generation_id = ? GROUP BY status ORDER BY status
      `).all(built.generation.id).map((row) => ({ ...row })), [
        { status: "complete", count: 1 },
        { status: "failed", count: 2 },
      ]);
      const groups = database.prepare(`
        SELECT code, source_count, source_bytes, length(group_local) AS local_bytes
        FROM generation_issue_group WHERE generation_id = ?
      `).all(built.generation.id).map((row) => ({ ...row }));
      assert.deepEqual(groups, [{
        code: "codex_rollout_generation_ambiguous",
        source_count: 2,
        source_bytes: jsonlBytes(divergentA) + jsonlBytes(divergentB),
        local_bytes: 32,
      }]);
    } finally {
      database.close();
    }

    const rows = [];
    const accountingSource = createLocalUnifiedAccountingSource({
      indexFile,
      requireComplete: true,
      expectedGeneration: built.generation,
      contextBehavior: "legacy_zero",
    });
    const accounting = await accountingSource({
      startAt: "2026-07-25T00:00:00.000Z",
      endAt: "2026-07-26T00:00:00.000Z",
      onUsage: (row) => rows.push(row),
    });
    assert.equal(accounting.coverage.status, "partial");
    assert.equal(accounting.coverage.generationProof, true);
    assert.equal(accounting.coverage.skippedSourceCount, 2);
    assert.equal(accounting.coverage.skippedThreadCount, 1);
    assert.equal(rows.length, 1);

    const unchanged = await ingestLocalUnifiedIndexIncrement({
      codexHome: root,
      indexFile,
      secretFile: join(root, "salt"),
      contractVersion: CONTRACT,
    });
    assert.equal(unchanged.unchanged, true);
    assert.equal(unchanged.generation.id, built.generation.id);
    assert.equal(unchanged.sourcesScanned, 0);
    assert.equal(unchanged.skippedSourceCount, 2);
  } finally {
    await rm(root, { recursive: true });
  }
});

test("the worker rebuild produces the same index as the single-threaded rebuild", async () => {
  const files = {};
  for (let index = 0; index < 6; index += 1) {
    files[`rollout-2026-07-25T0${index}-00-00-s${index}.jsonl`] = [
      sessionMeta(`session-${index}`),
      turnContext(`2026-07-25T0${index}:00:00.000Z`, index % 2 === 0 ? "gpt-5.6-sol" : "gpt-5.5"),
      tokenCount(`2026-07-25T0${index}:00:01.000Z`, usage(100, 10), usage(100, 10), { usedPercent: 5 }),
      compacted(`2026-07-25T0${index}:00:01.500Z`, 2_000),
      tokenCount(`2026-07-25T0${index}:00:02.000Z`, usage(250, 25), usage(150, 15)),
    ];
  }
  const { root } = await corpus(files);
  try {
    const single = await build(root, { workerCount: 1 });
    const singleDatabase = openLocalUnifiedIndex(join(root, "index.sqlite"), { readOnly: true });
    const singleAggregate = readUnifiedIndexAggregate(singleDatabase);
    const singleBoundaries = singleDatabase.prepare(`
      SELECT hex(current_event_key) AS event_key, compacted_at_ms,
             compaction_before, turn_context_before,
             hex(session_local) AS session_local
      FROM usage_event_boundary ORDER BY event_key`).all();
    const singleOrder = singleDatabase.prepare(`
      SELECT hex(event.event_key) AS event_key,
             hex(source.source_local) AS source_local, event.source_offset
      FROM usage_event event
      JOIN source_dimension source ON source.id = event.source_id
      ORDER BY event_key`).all();
    singleDatabase.close();

    const parallel = await build(root, { workerCount: 3 });
    const parallelDatabase = openLocalUnifiedIndex(join(root, "index.sqlite"), { readOnly: true });
    const parallelAggregate = readUnifiedIndexAggregate(parallelDatabase);
    const parallelBoundaries = parallelDatabase.prepare(`
      SELECT hex(current_event_key) AS event_key, compacted_at_ms,
             compaction_before, turn_context_before,
             hex(session_local) AS session_local
      FROM usage_event_boundary ORDER BY event_key`).all();
    const parallelOrder = parallelDatabase.prepare(`
      SELECT hex(event.event_key) AS event_key,
             hex(source.source_local) AS source_local, event.source_offset
      FROM usage_event event
      JOIN source_dimension source ON source.id = event.source_id
      ORDER BY event_key`).all();
    parallelDatabase.close();

    assert.equal(single.usageEvents, 12);
    assert.equal(parallel.usageEvents, single.usageEvents);
    assert.equal(single.compactionEvents, 6);
    assert.equal(parallel.compactionEvents, single.compactionEvents);
    assert.equal(single.boundaryLinks, 12);
    assert.equal(parallel.boundaryLinks, single.boundaryLinks);
    assert.deepEqual(parallelBoundaries, singleBoundaries);
    assert.equal(singleOrder.length, single.usageEvents);
    assert.deepEqual(parallelOrder, singleOrder);
    assert.deepEqual(parallelAggregate, singleAggregate);
  } finally {
    await rm(root, { recursive: true });
  }
});

test("two rollout files reporting the same quota millisecond resolve deterministically", async () => {
  // Real corpus data: a fork replays the parent's older percentage stamped
  // with the fork's own timestamp, so the same (observed_at_ms, limit_id,
  // slot) genuinely arrives twice with different readings. Under a
  // first-arrival rule that resolved differently in a single-threaded and a
  // worker rebuild — measured at 180 of 1,934,526 rows.
  const shared = "2026-07-25T00:00:02.000Z";
  const files = {};
  for (const [name, percent] of [["aaaa", 14], ["bbbb", 15], ["cccc", 9]]) {
    files[`rollout-2026-07-25T00-00-00-${name}.jsonl`] = [
      sessionMeta(`session-${name}`),
      turnContext("2026-07-25T00:00:00.000Z", "gpt-5.6-sol"),
      tokenCount(shared, usage(100, 10), usage(100, 10), { usedPercent: percent }),
    ];
  }
  const { root } = await corpus(files);
  try {
    const observed = [];
    for (const workerCount of [1, 3, 1]) {
      await build(root, { workerCount });
      const database = openLocalUnifiedIndex(join(root, "index.sqlite"), { readOnly: true });
      try {
        observed.push(database.prepare(`
          SELECT observed_at_ms, limit_id, slot, used_percent, plan_type
          FROM quota_observation ORDER BY observed_at_ms, limit_id, slot`).all());
      } finally {
        database.close();
      }
    }
    assert.equal(observed[0].length, 1, "the three readings share one uniqueness key");
    assert.deepEqual(observed[1], observed[0]);
    assert.deepEqual(observed[2], observed[0]);
    // The tie-break keeps one whole observed tuple, the highest reading.
    assert.equal(observed[0][0].used_percent, 15);
  } finally {
    await rm(root, { recursive: true });
  }
});

test("a rerun is idempotent: the same source produces the same event keys", async () => {
  const { root } = await corpus({
    "rollout-2026-07-25T00-00-00-aaaa.jsonl": [
      sessionMeta("session-a"),
      turnContext("2026-07-25T00:00:00.000Z", "gpt-5.6-sol"),
      tokenCount("2026-07-25T00:00:02.000Z", usage(100, 10), usage(100, 10)),
      tokenCount("2026-07-25T00:00:03.000Z", usage(300, 40), usage(200, 30)),
    ],
  });
  try {
    await build(root);
    const first = await inspectLocalUnifiedIndex({ indexFile: join(root, "index.sqlite") });
    await build(root);
    const second = await inspectLocalUnifiedIndex({ indexFile: join(root, "index.sqlite") });
    assert.equal(second.usageEvents, first.usageEvents);
    assert.deepEqual(second.models, first.models);
  } finally {
    await rm(root, { recursive: true });
  }
});

for (const outerType of ["item_completed", "event_msg"]) {
test(`oversized ${outerType} content markers cannot quarantine or alter accounting carry`, async () => {
  const unrelated = JSON.stringify({
    timestamp: "2026-07-25T00:00:02.000Z",
    type: outerType,
    payload: {
      type: "item_completed",
      nested: {
        type: "turn_context",
        model: "gpt-5.6-terra",
        effort: "low",
        other: { type: "token_count", total_token_usage: usage(90_000, 9_000) },
        settings: { type: "thread_settings_applied", service_tier: "priority" },
      },
      padding: "x".repeat(600 * 1024),
    },
  });
  const name = "rollout-2026-07-25T00-00-00-markers.jsonl";
  const { root, sessions } = await corpus({
    [name]: [
      sessionMeta(THREAD_ONE),
      turnContext("2026-07-25T00:00:00.000Z", "gpt-5.6-sol", "high"),
      tokenCount("2026-07-25T00:00:01.000Z", usage(100, 10), usage(100, 10)),
      unrelated,
      tokenCount("2026-07-25T00:00:03.000Z", usage(150, 15), usage(50, 5)),
    ],
  });
  try {
    const path = join(sessions, name);
    const events = [];
    const extracted = await extractRolloutUsage(path, {
      size: (await stat(path)).size,
      onEvent: (event) => events.push(event),
    });
    assert.equal(extracted.read.oversizedLines, 1);
    assert.equal(rolloutContentQuarantineReason(extracted), null);
    assert.equal(extracted.diagnostics.malformedAccountingRecords, 0);
    assert.equal(extracted.diagnostics.salvagedRecords, 0);
    assert.equal(extracted.diagnostics.turnContexts, 1);
    assert.deepEqual(events.map((event) => ({
      model: event.model,
      effort: event.reasoningEffort,
      input: event.components.inputUncachedTokens,
      output: event.components.outputTextTokens,
    })), [
      { model: "gpt-5.6-sol", effort: "high", input: 100, output: 10 },
      { model: "gpt-5.6-sol", effort: "high", input: 50, output: 5 },
    ]);
    const built = await build(root);
    assert.equal(built.generation.status, "complete");
    assert.equal(built.generation.skippedSourceCount, 0);
    assert.equal(built.usageEvents, 2);
    const database = openLocalUnifiedIndex(join(root, "index.sqlite"), { readOnly: true });
    try {
      const rows = database.prepare(`
        SELECT b.turn_context_before FROM usage_event u
        LEFT JOIN usage_event_boundary b ON u.event_key = b.current_event_key
        ORDER BY u.source_offset`).all();
      assert.equal(rows.length, 2);
      assert.equal(rows[0].turn_context_before, 1);
      assert.equal(rows[1].turn_context_before, null);
    } finally {
      database.close();
    }
  } finally {
    await rm(root, { recursive: true });
  }
});
}

for (const [label, record] of [
  ["malformed accounting", '{"timestamp":"2026-07-25T00:00:02.000Z","type":"event_msg","payload":{"type":"token_count"'],
  ["oversized accounting", JSON.stringify({
    timestamp: "2026-07-25T00:00:02.000Z", type: "turn_context",
    payload: { padding: "x".repeat(600 * 1024), model: "gpt-5.6-terra" },
  })],
  ["unknown oversized outer type", JSON.stringify({
    timestamp: "2026-07-25T00:00:02.000Z", type: "unknown_future_record",
    payload: { padding: "x".repeat(600 * 1024) },
  })],
  ["oversized event without a visible payload discriminator", JSON.stringify({
    timestamp: "2026-07-25T00:00:02.000Z", type: "event_msg",
    payload: { padding: "x".repeat(600 * 1024), type: "token_count" },
  })],
  ["duplicate oversized outer discriminator", '{"timestamp":"2026-07-25T00:00:02.000Z","type":"item_completed","type":"turn_context","payload":{"padding":"'
    + "x".repeat(600 * 1024) + '"}}'],
]) {
test(`${label} remains quarantined instead of certifying complete accounting`, async () => {
  const name = "rollout-2026-07-25T00-00-00-invalid-header.jsonl";
  const { root, sessions } = await corpus({
    [name]: [
      sessionMeta(THREAD_ONE),
      turnContext("2026-07-25T00:00:00.000Z", "gpt-5.6-sol"),
      tokenCount("2026-07-25T00:00:01.000Z", usage(100, 10), usage(100, 10)),
      record,
    ],
  });
  try {
    const path = join(sessions, name);
    const extracted = await extractRolloutUsage(path, {
      size: (await stat(path)).size,
      onEvent() {},
    });
    assert.equal(rolloutContentQuarantineReason(extracted), "codex_rollout_content_invalid");
    const built = await build(root);
    assert.equal(built.generation.status, "partial");
    assert.equal(built.generation.skippedSourceCount, 1);
    assert.equal(built.generation.issueCounts.codex_rollout_content_invalid.sourceCount, 1);
    assert.equal(built.usageEvents, 0);
  } finally {
    await rm(root, { recursive: true });
  }
});
}

test("structural classification preserves whitespace, escaped discriminators, and complete payload-first accounting", async () => {
  const name = "rollout-2026-07-25T00-00-00-structural.jsonl";
  const escaped = '{ "timestamp" : "2026-07-25T00:00:01.000Z", "ty\\u0070e" : "event_msg", '
    + '"payload" : { "type" : "item_\\u0063ompleted", "nested" : { "type" : "turn_context", "model" : "gpt-5.6-terra" }, "padding" : "'
    + "x".repeat(600 * 1024) + '" } }';
  const payloadFirst = JSON.stringify({
    payload: { model: "gpt-5.6-sol", effort: "medium" },
    timestamp: "2026-07-25T00:00:02.000Z",
    type: "turn_context",
  });
  const { root, sessions } = await corpus({
    [name]: [
      sessionMeta(THREAD_ONE),
      escaped,
      payloadFirst,
      tokenCount("2026-07-25T00:00:03.000Z", usage(100, 10), usage(100, 10)),
    ],
  });
  try {
    const path = join(sessions, name);
    const events = [];
    const result = await extractRolloutUsage(path, {
      size: (await stat(path)).size,
      onEvent: (event) => events.push(event),
    });
    assert.equal(rolloutContentQuarantineReason(result), null);
    assert.equal(result.read.oversizedLines, 1);
    assert.equal(events.length, 1);
    assert.equal(events[0].model, "gpt-5.6-sol");
    assert.equal(events[0].reasoningEffort, "medium");
    assert.equal(events[0].components.inputUncachedTokens, 100);
  } finally {
    await rm(root, { recursive: true });
  }
});

test("malformed unrelated content with accounting markers preserves workspace and quota carry", async () => {
  const name = "rollout-2026-07-25T00-00-00-work-context.jsonl";
  const malformedUnrelated = '{"timestamp":"2026-07-25T00:00:02.000Z","type":"event_msg",'
    + '"payload":{"type":"item_completed","nested":{"type":"turn_context","cwd":"/synthetic/poison"},';
  const oversizedUnrelated = JSON.stringify({
    timestamp: "2026-07-25T00:00:02.500Z",
    type: "event_msg",
    payload: {
      type: "item_completed",
      nested: { type: "token_count", info: { total_token_usage: usage(999, 99) } },
      context: { type: "turn_context", cwd: "/synthetic/poison" },
      padding: "x".repeat(600 * 1024),
    },
  });
  const { root, sessions } = await corpus({
    [name]: [
      sessionMeta(THREAD_ONE),
      turnContext("2026-07-25T00:00:00.000Z", "gpt-5.6-sol"),
      tokenCount("2026-07-25T00:00:01.000Z", usage(100, 10), usage(100, 10), { usedPercent: 12 }),
      malformedUnrelated,
      oversizedUnrelated,
      tokenCount("2026-07-25T00:00:03.000Z", usage(100, 10), usage(0, 0), { usedPercent: 13 }),
    ],
  });
  try {
    const path = join(sessions, name);
    const size = (await stat(path)).size;
    const contexts = [];
    const quotaOnly = [];
    await extractRolloutWorkContexts(path, {
      end: size,
      onContext: (row) => contexts.push(row),
      onQuotaOnly: (row) => quotaOnly.push(row),
    });
    assert.deepEqual(contexts.map((row) => row.cwd), ["/Users/nobody/project", "/Users/nobody/project"]);
    assert.deepEqual(quotaOnly, [{ offset: size }]);
    const events = [];
    const result = await extractRolloutUsage(path, {
      size,
      onEvent: (event) => events.push(event),
    });
    assert.equal(rolloutContentQuarantineReason(result), null);
    assert.equal(result.diagnostics.malformedAccountingRecords, 0);
    assert.equal(events.length, 2);
    assert.equal(events[0].components.inputUncachedTokens, 100);
    assert.equal(events[0].components.outputTextTokens, 10);
    assert.equal(events[1].components, null, "a repeated snapshot contributes quota only");
    assert.equal(events[1].quota.length, 1);
  } finally {
    await rm(root, { recursive: true });
  }
});

test("blank and whitespace-only rollout lines do not quarantine accounting or invalidate workspace carry", async () => {
  const name = "rollout-2026-07-25T00-00-00-blank-lines.jsonl";
  const { root, sessions } = await corpus({
    [name]: [
      "", " \t\r ",
      sessionMeta(THREAD_ONE),
      "", "   ",
      turnContext("2026-07-25T00:00:00.000Z", "gpt-5.6-sol"),
      "\t",
      tokenCount("2026-07-25T00:00:01.000Z", usage(100, 10), usage(100, 10)),
      "",
    ],
  });
  try {
    const path = join(sessions, name);
    const size = (await stat(path)).size;
    const events = [];
    const extracted = await extractRolloutUsage(path, { size, onEvent: (event) => events.push(event) });
    assert.equal(rolloutContentQuarantineReason(extracted), null);
    assert.equal(extracted.diagnostics.malformedAccountingRecords, 0);
    assert.equal(events.length, 1);
    assert.equal(events[0].components.inputUncachedTokens, 100);
    const contexts = [];
    await extractRolloutWorkContexts(path, { end: size, onContext: (row) => contexts.push(row) });
    assert.deepEqual(contexts.map((row) => row.cwd), ["/Users/nobody/project", "/Users/nobody/project"]);
    assert.equal((await build(root)).generation.status, "complete");
  } finally {
    await rm(root, { recursive: true });
  }
});

for (const duplicate of ["outer type", "outer payload", "payload type"]) {
test(`complete accounting with duplicate ${duplicate} after a container follows the parsed effective discriminator`, async () => {
  const timestamp = '"timestamp":"2026-07-25T00:00:01.000Z"';
  const info = JSON.stringify({ total_token_usage: usage(100, 10), last_token_usage: usage(100, 10) });
  const payload = `{"type":"token_count","info":${info}}`;
  const record = duplicate === "outer type"
    ? `{${timestamp},"type":"item_completed","content":{},"type":"event_msg","payload":${payload}}`
    : duplicate === "outer payload"
      ? `{${timestamp},"type":"event_msg","payload":{"type":"item_completed","content":{}},"payload":${payload}}`
      : `{${timestamp},"type":"event_msg","payload":{"type":"item_completed","content":{},"type":"token_count","info":${info}}}`;
  assert.equal(JSON.parse(record).type, "event_msg");
  assert.equal(JSON.parse(record).payload.type, "token_count");
  const name = "rollout-2026-07-25T00-00-00-effective-type.jsonl";
  const { root, sessions } = await corpus({
    [name]: [
      sessionMeta(THREAD_ONE),
      turnContext("2026-07-25T00:00:00.000Z", "gpt-5.6-sol"),
      record,
    ],
  });
  try {
    const path = join(sessions, name);
    const events = [];
    const extracted = await extractRolloutUsage(path, {
      size: (await stat(path)).size,
      onEvent: (event) => events.push(event),
    });
    assert.equal(rolloutContentQuarantineReason(extracted), null);
    assert.equal(events.length, 1);
    assert.equal(events[0].model, "gpt-5.6-sol");
    assert.equal(events[0].components.inputUncachedTokens, 100);
    assert.equal(events[0].components.outputTextTokens, 10);
  } finally {
    await rm(root, { recursive: true });
  }
});
}

test("malformed complete context with an unknown prefix clears cwd with and without quota callbacks", async () => {
  const name = "rollout-2026-07-25T00-00-00-malformed-context.jsonl";
  const { root, sessions } = await corpus({
    [name]: [
      sessionMeta(THREAD_ONE),
      '{"payload":{"cwd":"/synthetic/changed"},"type":"turn_context"',
    ],
  });
  try {
    const path = join(sessions, name);
    const size = (await stat(path)).size;
    for (const withQuota of [false, true]) {
      const contexts = [];
      const quotaOnly = [];
      await extractRolloutWorkContexts(path, {
        end: size,
        onContext: (row) => contexts.push(row),
        ...(withQuota ? { onQuotaOnly: (row) => quotaOnly.push(row) } : {}),
      });
      assert.deepEqual(contexts.map((row) => row.cwd), ["/Users/nobody/project", null]);
      assert.equal(contexts[1].offset, size);
      assert.deepEqual(quotaOnly, []);
    }
  } finally {
    await rm(root, { recursive: true });
  }
});

test("an oversized token_count is salvaged from its prefix rather than dropped", async () => {
  const root = await mkdtemp(join(tmpdir(), "unified-salvage-"));
  const sessions = join(root, "sessions", "2026", "07", "25");
  await mkdir(sessions, { recursive: true });
  // A token_count whose tail is padded past the cap. The six cumulative
  // counters survive in the prefix, so the accounting is exact.
  const padded = JSON.stringify({
    timestamp: "2026-07-25T00:00:02.000Z",
    type: "event_msg",
    payload: {
      type: "token_count",
      info: { total_token_usage: usage(100, 10), last_token_usage: usage(100, 10) },
      padding: "p".repeat(4_000),
    },
  });
  const path = join(sessions, "rollout-2026-07-25T00-00-00-aaaa.jsonl");
  await writeFile(path, `${[
    sessionMeta("session-a"),
    turnContext("2026-07-25T00:00:00.000Z", "gpt-5.6-sol"),
    padded,
  ].join("\n")}\n`);
  try {
    const { size } = await stat(path);
    const salvaged = [];
    const run = await extractRolloutUsage(path, {
      size,
      maximumLineBytes: 1_024,
      onEvent: (event) => salvaged.push(event),
    });
    assert.equal(run.diagnostics.partialLines, 1);
    assert.equal(run.diagnostics.salvagedRecords, 1);
    assert.equal(salvaged.length, 1);
    assert.equal(salvaged[0].partial, true);
    assert.equal(salvaged[0].components.inputUncachedTokens, 100);
    assert.equal(salvaged[0].components.outputTextTokens, 10);
    // The model carried forward from turn_context survives the degraded read.
    assert.equal(salvaged[0].model, "gpt-5.6-sol");
  } finally {
    await rm(root, { recursive: true });
  }
});

test("a compaction is recognized only from its bounded top-level header", async () => {
  assert.deepEqual(
    parseCompactionPrefix(Buffer.from(compacted("2026-07-25T00:00:01.000Z"))),
    { observedAtMs: Date.parse("2026-07-25T00:00:01.000Z") },
  );
  // JSON object members are unordered. Accept the only other bounded header
  // shape without decoding payload or any free text.
  assert.deepEqual(
    parseCompactionPrefix(Buffer.from(
      '{"type":"compacted","timestamp":"2026-07-25T00:00:02.000Z",'
        + '"payload":{"content":"SECRET"}}',
    )),
    { observedAtMs: Date.parse("2026-07-25T00:00:02.000Z") },
  );
  for (const ordinal of ["0", "123", "18446744073709551615"]) {
    assert.deepEqual(parseCompactionPrefix(Buffer.from(
      `{"timestamp":"2026-07-25T00:00:02.000Z","ordinal":${ordinal},`
      + '"type":"compacted","payload":{"content":"SECRET"}}',
    )), { observedAtMs: Date.parse("2026-07-25T00:00:02.000Z") });
  }
  for (const ordinal of ["", "-1", "1.5", "1e3", '"1"', "null", "01",
    "18446744073709551616", "1".repeat(1000)]) {
    assert.equal(parseCompactionPrefix(Buffer.from(
      `{"timestamp":"2026-07-25T00:00:02.000Z","ordinal":${ordinal},`
      + '"type":"compacted","payload":{}}',
    )), null);
  }
  assert.equal(parseCompactionPrefix(Buffer.from(
    '{"timestamp":"2026-07-25T00:00:02.000Z","ordinal":1,"payload":'
      + '{"type":"compacted"},"type":"compacted"}',
  )), null);
  // A content-bearing record may itself contain an object whose type happens
  // to be `compacted`. Anchoring on the top-level timestamp/type header keeps
  // that nested marker from becoming a false boundary (or making the parser
  // decode the surrounding content record).
  const nested = Buffer.from(JSON.stringify({
    timestamp: "2026-07-25T00:00:01.000Z",
    type: "response_item",
    payload: { metadata: { type: "compacted" }, content: "SECRET" },
  }));
  assert.equal(parseCompactionPrefix(nested), null);
  // Do not search later fields: once payload/unknown metadata comes first,
  // the bounded content-free proof is no longer available.
  assert.equal(parseCompactionPrefix(Buffer.from(JSON.stringify({
    timestamp: "2026-07-25T00:00:01.000Z",
    payload: { content: "SECRET", type: "compacted" },
    type: "compacted",
  }))), null);
});

for (const ordinal of [null, 123]) {
test(`an oversized compaction stores only a content-free boundary with provenance (ordinal ${ordinal})`, async () => {
  const root = await mkdtemp(join(tmpdir(), "unified-compaction-"));
  const sessions = join(root, "sessions", "2026", "07", "25");
  await mkdir(sessions, { recursive: true });
  const compactedAt = "2026-07-25T00:00:01.500Z";
  const path = join(sessions, "rollout-2026-07-25T00-00-00-aaaa.jsonl");
  await writeFile(path, `${[
    sessionMeta("session-a"),
    turnContext("2026-07-25T00:00:00.000Z", "gpt-5.6-sol"),
    JSON.stringify({
      timestamp: "2026-07-25T00:00:01.000Z",
      type: "response_item",
      payload: { metadata: { type: "compacted" }, content: "SECRET NESTED" },
    }),
    compacted(compactedAt, 20_000, ordinal),
    tokenCount("2026-07-25T00:00:02.000Z", usage(100, 10), usage(100, 10)),
  ].join("\n")}\n`);
  try {
    const { size } = await stat(path);
    const boundaries = [];
    const extracted = await extractRolloutUsage(path, {
      size,
      maximumLineBytes: 512,
      onEvent: () => {},
      onBoundary: (event) => boundaries.push(event),
    });
    assert.equal(extracted.read.oversizedLines, 1);
    assert.equal(extracted.diagnostics.compactionEvents, 1);
    assert.equal(boundaries.length, 1);
    assert.equal(boundaries[0].compactedAtMs, Date.parse(compactedAt));
    assert.equal(boundaries[0].compactionBefore, true);
    assert.equal(boundaries[0].turnContextBefore, true);
    assert.ok(Number.isSafeInteger(boundaries[0].currentSourceOffset));

    const built = await build(root, { maximumLineBytes: 512 });
    assert.equal(built.compactionEvents, 1);
    assert.equal(built.boundaryLinks, 1);
    const database = openLocalUnifiedIndex(join(root, "index.sqlite"), { readOnly: true });
    try {
      const rows = database.prepare(`
        SELECT ce.current_event_key, ce.compaction_before,
               ce.turn_context_before, ce.compacted_at_ms, ce.session_local,
               pv.parser_version, ir.received_at_ms
        FROM usage_event_boundary ce
        JOIN parser_version pv ON pv.id = ce.parser_version_id
        JOIN ingest_run ir ON ir.id = ce.ingest_run_id`).all();
      assert.equal(rows.length, 1);
      assert.equal(rows[0].compacted_at_ms, Date.parse(compactedAt));
      assert.equal(rows[0].compaction_before, 1);
      assert.equal(rows[0].turn_context_before, 1);
      assert.equal(Buffer.from(rows[0].current_event_key).length, 32);
      assert.equal(Buffer.from(rows[0].session_local).length, 32);
      assert.equal(rows[0].parser_version, LOCAL_UNIFIED_INDEX_PARSER_VERSION);
      assert.ok(Number.isSafeInteger(rows[0].received_at_ms));
      assert.deepEqual(
        database.prepare("PRAGMA table_info(usage_event_boundary)").all()
          .map((column) => column.name),
        [
          "current_event_key",
          "compaction_before",
          "turn_context_before",
          "compacted_at_ms",
          "ingest_run_id",
          "parser_version_id",
          "session_local",
        ],
      );
    } finally {
      database.close();
    }
  } finally {
    await rm(root, { recursive: true });
  }
});
}

test("boundaries attach to the exact next positive input and require a real turn marker", async () => {
  const tied = "2026-07-25T00:05:00.000Z";
  const { root } = await corpus({
    "rollout-2026-07-25T00-00-00-aaaa.jsonl": [
      sessionMeta("session-a"),
      turnContext("2026-07-25T00:00:00.000Z", "gpt-5.6-sol"),
      tokenCount("2026-07-25T00:00:01.000Z", usage(100, 10), usage(100, 10)),
      compacted(tied),
      // Real logs can co-stamp compaction, a zero-input bookkeeping row and
      // the first positive request. The zero-input row must not consume the
      // boundary merely because its timestamp ties.
      tokenCount(tied, usage(100, 11), usage(0, 1)),
      turnContext(tied, "gpt-5.6-sol"),
      tokenCount(tied, usage(200, 20), usage(100, 9)),
      // A long tool/agent pause inside the same turn is not an older-thread
      // return: no top-level turn_context appeared before this request.
      tokenCount("2026-07-25T06:00:00.000Z", usage(300, 30), usage(100, 10)),
      turnContext("2026-07-25T07:00:00.000Z", "gpt-5.6-sol"),
      tokenCount("2026-07-25T07:00:01.000Z", usage(400, 40), usage(100, 10)),
    ],
  });
  try {
    await build(root);
    const database = openLocalUnifiedIndex(join(root, "index.sqlite"), { readOnly: true });
    try {
      const rows = database.prepare(`
        SELECT u.observed_at_ms, u.tokens_in_uncached, u.tokens_out_text,
               b.compaction_before, b.turn_context_before, b.compacted_at_ms,
               u.source_offset, source.source_local
        FROM usage_event u
        LEFT JOIN usage_event_boundary b ON b.current_event_key = u.event_key
        LEFT JOIN source_dimension source ON source.id = u.source_id`).all();
      const zeroInput = rows.find((row) => (
        row.observed_at_ms === Date.parse(tied)
          && row.tokens_in_uncached === 0
          && row.tokens_out_text === 1
      ));
      assert.equal(zeroInput.compaction_before, null);
      assert.equal(zeroInput.turn_context_before, null);

      const tiedPositive = rows.find((row) => (
        row.observed_at_ms === Date.parse(tied)
          && row.tokens_in_uncached === 100
          && row.tokens_out_text === 9
      ));
      assert.equal(tiedPositive.compaction_before, 1);
      assert.equal(tiedPositive.turn_context_before, 1);
      assert.equal(tiedPositive.compacted_at_ms, Date.parse(tied));
      assert.ok(zeroInput.source_offset < tiedPositive.source_offset);
      assert.equal(Buffer.from(tiedPositive.source_local).length, 32);

      const longToolPause = rows.find((row) => (
        row.observed_at_ms === Date.parse("2026-07-25T06:00:00.000Z")
      ));
      assert.equal(longToolPause.compaction_before, null);
      assert.equal(longToolPause.turn_context_before, null);

      const realReturn = rows.find((row) => (
        row.observed_at_ms === Date.parse("2026-07-25T07:00:01.000Z")
      ));
      assert.equal(realReturn.compaction_before, 0);
      assert.equal(realReturn.turn_context_before, 1);
      assert.equal(
        Number(database.prepare(`
          SELECT COUNT(*) AS c FROM usage_event
          WHERE source_id IS NOT NULL AND source_offset IS NOT NULL`).get().c),
        rows.length,
      );
    } finally {
      database.close();
    }
  } finally {
    await rm(root, { recursive: true });
  }
});

test("cache adjacency follows exact source order and exposes incomplete order coverage", async () => {
  const tied = "2026-07-25T00:00:01.000Z";
  // With this fixed local salt/session pair, HMAC event-key order is
  // [max, high, high], while source order is [high, max, high]. That makes the
  // fixture a deterministic regression for the former HMAC tie-breaker.
  const { root } = await corpus({
    "rollout-2026-07-25T00-00-00-aaaa.jsonl": [
      sessionMeta("session-1"),
      turnContext(tied, "gpt-5.6-sol", "high"),
      tokenCount(tied, usage(1_200, 0, 1_000), usage(1_200, 0, 1_000)),
      turnContext(tied, "gpt-5.6-sol", "max"),
      tokenCount(tied, usage(2_400, 0, 1_000), usage(1_200, 0, 0)),
      turnContext(tied, "gpt-5.6-sol", "high"),
      tokenCount(tied, usage(3_600, 0, 2_000), usage(1_200, 0, 1_000)),
    ],
  });
  const indexFile = join(root, "index.sqlite");
  const nowMs = Date.parse("2026-07-25T00:10:00.000Z");
  const zeroPricer = () => ({ coverageStatus: "fully_priced", totalUsd: "0" });
  try {
    await writeFile(join(root, "salt"), Buffer.alloc(32, 7), { mode: 0o600 });
    await build(root);
    {
      const database = openLocalUnifiedIndex(indexFile, { readOnly: true });
      try {
        const sourceOrder = database.prepare(`
          SELECT source_offset FROM usage_event
          ORDER BY source_offset`).all().map((row) => row.source_offset);
        const hmacOrder = database.prepare(`
          SELECT source_offset FROM usage_event
          ORDER BY event_key`).all().map((row) => row.source_offset);
        assert.notDeepEqual(hmacOrder, sourceOrder);

        const impacts = readCacheImpacts(database, { nowMs, pricer: zeroPricer });
        const switched = impacts.cacheSwitchImpact.periods.find(
          (period) => period.periodId === "24h",
        );
        assert.equal(switched.configurationChanges, 2);
        assert.equal(switched.cacheReadDrops, 1);
        assert.equal(switched.recent[0].previous.reasoningEffort, "high");
        assert.equal(switched.recent[0].current.reasoningEffort, "max");
      } finally {
        database.close();
      }
    }

    // Simulate one retained older-parser event without exact order. The lens
    // keeps its periods and observed counts, but withholds affected totals
    // through a total-only coverage gap rather than inventing a category.
    {
      const database = openLocalUnifiedIndex(indexFile, { readOnly: false });
      database.prepare(`
        UPDATE usage_event SET source_id = NULL, source_offset = NULL
        WHERE source_offset = (SELECT MIN(source_offset) FROM usage_event)`).run();
      database.close();
    }
    {
      const database = openLocalUnifiedIndex(indexFile, { readOnly: true });
      try {
        const impacts = readCacheImpacts(database, { nowMs, pricer: zeroPricer });
        for (const projection of [
          impacts.cacheSwitchImpact,
          impacts.cacheContinuityImpact,
        ]) {
          assert.equal(projection.status, "available");
          const period = projection.periods.find(
            (candidate) => candidate.periodId === "24h",
          );
          assert.equal(period.orderingCoverageGaps, 1);
          assert.equal(period.coverageStatus, "incomplete");
          assert.equal(period.estimatedPremiumUsd, null);
          assert.equal(period.estimatedPremiumUsdExact, null);
          assert.equal(period.coveredSubtotal, null);
        }
        const switchPeriod = impacts.cacheSwitchImpact.periods.find(
          (candidate) => candidate.periodId === "24h",
        );
        assert.ok(Object.values(switchPeriod.byChangeType).every(
          (summary) => !Object.hasOwn(summary, "orderingCoverageGaps"),
        ));
        const continuityPeriod = impacts.cacheContinuityImpact.periods.find(
          (candidate) => candidate.periodId === "24h",
        );
        assert.ok(Object.values(continuityPeriod.byGapBand).every(
          (summary) => !Object.hasOwn(summary, "orderingCoverageGaps"),
        ));
      } finally {
        database.close();
      }
    }
  } finally {
    await rm(root, { recursive: true });
  }
});

test("ordering coverage is period-scoped and ignores sessions without adjacency", async () => {
  const nowMs = Date.parse("2026-07-25T12:00:00.000Z");
  const oldLatest = "2026-07-15T11:05:00.000Z";
  const singletonAt = "2026-07-25T10:00:00.000Z";
  const { root } = await corpus({
    "rollout-2026-07-25T11-00-00-recent.jsonl": [
      sessionMeta("session-recent"),
      turnContext("2026-07-25T11:00:00.000Z", "gpt-5.6-sol", "high"),
      tokenCount(
        "2026-07-25T11:00:00.000Z",
        usage(1_200, 0, 1_000),
        usage(1_200, 0, 1_000),
      ),
      turnContext("2026-07-25T11:05:00.000Z", "gpt-5.6-sol", "max"),
      tokenCount(
        "2026-07-25T11:05:00.000Z",
        usage(2_400, 0, 1_000),
        usage(1_200, 0, 0),
      ),
    ],
    "rollout-2026-07-15T11-00-00-old.jsonl": [
      sessionMeta("session-old"),
      turnContext("2026-07-15T11:00:00.000Z", "gpt-5.6-sol", "high"),
      tokenCount(
        "2026-07-15T11:00:00.000Z",
        usage(100, 0, 50),
        usage(100, 0, 50),
      ),
      tokenCount(
        oldLatest,
        usage(200, 0, 100),
        usage(100, 0, 50),
      ),
    ],
    "rollout-2026-07-25T10-00-00-single.jsonl": [
      sessionMeta("session-single"),
      turnContext(singletonAt, "gpt-5.6-sol", "high"),
      tokenCount(singletonAt, usage(100, 0, 50), usage(100, 0, 50)),
    ],
  });
  const indexFile = join(root, "index.sqlite");
  const zeroPricer = () => ({ coverageStatus: "fully_priced", totalUsd: "0" });
  try {
    await build(root);
    {
      const database = openLocalUnifiedIndex(indexFile, { readOnly: false });
      database.prepare(`
        UPDATE usage_event SET source_id = NULL, source_offset = NULL
        WHERE observed_at_ms <= ? OR observed_at_ms = ?`).run(
        Date.parse(oldLatest),
        Date.parse(singletonAt),
      );
      database.close();
    }
    const database = openLocalUnifiedIndex(indexFile, { readOnly: true });
    try {
      const impacts = readCacheImpacts(database, { nowMs, pricer: zeroPricer });
      for (const projection of [
        impacts.cacheSwitchImpact,
        impacts.cacheContinuityImpact,
      ]) {
        assert.equal(projection.status, "available");
        for (const periodId of ["24h", "7d"]) {
          const period = projection.periods.find(
            (candidate) => candidate.periodId === periodId,
          );
          assert.equal(period.orderingCoverageGaps, 0, periodId);
          assert.equal(period.coverageStatus, "complete", periodId);
          assert.equal(period.estimatedPremiumUsd, 0, periodId);
        }
        for (const periodId of ["30d", "all"]) {
          const period = projection.periods.find(
            (candidate) => candidate.periodId === periodId,
          );
          assert.equal(period.orderingCoverageGaps, 1, periodId);
          assert.equal(period.coverageStatus, "incomplete", periodId);
          assert.equal(period.estimatedPremiumUsd, null, periodId);
        }
      }

      // The known recent switch remains counted even where an older
      // unorderable session withholds the period total. The ordering gap is
      // not fabricated into a change-type bucket.
      const switchThirty = impacts.cacheSwitchImpact.periods.find(
        (period) => period.periodId === "30d",
      );
      assert.equal(switchThirty.configurationChanges, 1);
      assert.equal(switchThirty.byChangeType.reasoning_only.configurationChanges, 1);
      assert.equal(
        switchThirty.byChangeType.reasoning_only.coverageStatus,
        "complete",
      );
      assert.equal(
        switchThirty.byChangeType.reasoning_only.estimatedPremiumUsd,
        0,
      );
      assert.equal(switchThirty.coveredSubtotal.scope, "covered_priced_drops");
      assert.equal(switchThirty.coveredSubtotal.pricedDrops, 1);
      assert.equal(switchThirty.coveredSubtotal.standardApiPremiumUsdExact, "0");
    } finally {
      database.close();
    }
  } finally {
    await rm(root, { recursive: true });
  }
});

test("covered cache subtotals survive a multi-source session exclusion through companion projection", async () => {
  const nowMs = Date.parse("2026-07-25T12:00:00.000Z");
  const turnAt = (timestamp, effort, totalInput, totalCached, cached) => [
    turnContext(timestamp, "gpt-5.6-sol", effort),
    tokenCount(timestamp, usage(totalInput, 0, totalCached), usage(1_200, 0, cached)),
  ];
  const { root } = await corpus({
    "rollout-2026-07-25T10-00-00-covered.jsonl": [
      sessionMeta("session-covered"),
      ...turnAt("2026-07-25T10:00:00.000Z", "high", 1_200, 1_000, 1_000),
      ...turnAt("2026-07-25T10:01:00.000Z", "max", 2_400, 1_000, 0),
      ...turnAt("2026-07-25T10:02:00.000Z", "max", 3_600, 2_000, 1_000),
      ...turnAt("2026-07-25T10:03:00.000Z", "max", 4_800, 2_000, 0),
    ],
    "rollout-2026-07-25T11-00-00-part-a.jsonl": [
      sessionMeta("session-part-a"),
      ...turnAt("2026-07-25T11:00:00.000Z", "high", 1_200, 1_000, 1_000),
      ...turnAt("2026-07-25T11:01:00.000Z", "max", 2_400, 1_000, 0),
    ],
    "rollout-2026-07-25T11-10-00-part-b.jsonl": [
      sessionMeta("session-part-b"),
      ...turnAt("2026-07-25T11:10:00.000Z", "high", 1_200, 1_000, 1_000),
      ...turnAt("2026-07-25T11:11:00.000Z", "max", 2_400, 1_000, 0),
    ],
  });
  const indexFile = join(root, "index.sqlite");
  try {
    await build(root);
    const database = openLocalUnifiedIndex(indexFile, { readOnly: false });
    try {
      // Synthetic retained structure: both source-local offsets remain valid,
      // but they cannot order one session across two coordinate systems.
      database.prepare(`
        UPDATE usage_event SET session_local = (
          SELECT session_local FROM usage_event WHERE observed_at_ms = ? LIMIT 1
        ) WHERE observed_at_ms >= ?`).run(
        Date.parse("2026-07-25T11:00:00.000Z"),
        Date.parse("2026-07-25T11:10:00.000Z"),
      );
      const coverage = database.prepare(`
        SELECT COUNT(*) AS events, COUNT(source_id) AS sourced,
               COUNT(source_offset) AS ordered, COUNT(DISTINCT source_id) AS sources
        FROM usage_event WHERE observed_at_ms >= ?`).get(
        Date.parse("2026-07-25T11:00:00.000Z"),
      );
      assert.deepEqual({ ...coverage }, { events: 4, sourced: 4, ordered: 4, sources: 2 });
      const impacts = readCacheImpacts(database, {
        nowMs,
        pricer: (_event, components) => ({
          coverageStatus: "fully_priced",
          totalUsd: String(components.input_uncached_tokens),
        }),
      });
      for (const projection of [impacts.cacheSwitchImpact, impacts.cacheContinuityImpact]) {
        for (const period of projection.periods) {
          assert.equal(period.orderingCoverageGaps, 1, period.periodId);
          assert.equal(period.coverageStatus, "incomplete", period.periodId);
          assert.equal(period.cacheReadDrops, 1, period.periodId);
          assert.equal(period.pricedDrops, 1, period.periodId);
          assert.equal(period.estimatedPremiumUsd, null, period.periodId);
          assert.equal(period.standardApiPremiumUsd, null, period.periodId);
          assert.equal(period.allowanceWeighting.status, "unavailable", period.periodId);
          assert.equal(period.coveredSubtotal.standardApiPremiumUsdExact, "1000", period.periodId);
          assert.equal(period.recent.length, 1, period.periodId);
        }
      }
    } finally {
      database.close();
    }

    const snapshot = await buildLocalCompanionSnapshot({
      root,
      unifiedIndexFile: indexFile,
      allowDevelopmentArtifactFallback: false,
      now: () => nowMs,
    });
    for (const key of ["cacheSwitchImpact", "cacheContinuityImpact"]) {
      const impact = snapshot.overview.accounting[key];
      assert.equal(impact.status, "available", key);
      assert.equal(impact.periodId, "7d", key);
      assert.equal(impact.orderingCoverageGaps, 1, key);
      assert.equal(impact.estimatedPremiumUsd, null, key);
      assert.equal(impact.allowanceWeighting.status, "unavailable", key);
      assert.equal(impact.allowanceImpact.status, "unavailable", key);
      assert.equal(impact.allowanceImpact.medianPercentagePoints, null, key);
      assert.equal(impact.coveredSubtotal.scope, "covered_priced_drops", key);
      assert.equal(impact.coveredSubtotal.pricedDrops, 1, key);
      assert.ok(impact.coveredSubtotal.standardApiPremiumUsd > 0, key);
      assert.equal(impact.coveredSubtotal.allowanceWeighting.status, "complete", key);
      assert.equal(impact.coveredSubtotal.allowanceWeighting.selectedPremiumUsd,
        impact.coveredSubtotal.standardApiPremiumUsd, key);
      for (const period of impact.periods) {
        assert.deepEqual(period.coveredSubtotal, impact.coveredSubtotal, key);
        assert.equal(period.allowanceImpact.status, "unavailable", key);
      }
      assert.doesNotMatch(JSON.stringify(impact), /session-covered|session-part|source_id|source_offset/u);
    }
  } finally {
    await rm(root, { recursive: true });
  }
});

test("an incomplete counter set is never guessed at", () => {
  assert.equal(salvagePartialTokenCount('{"input_tokens":10,"output_tokens":2'), null);
  assert.deepEqual(
    salvagePartialTokenCount(JSON.stringify(usage(10, 2))),
    usage(10, 2),
  );
});

test("lineage components keep a fork with its ancestors and balance by bytes", () => {
  const infos = [
    { rolloutKey: "a", size: 100, lineage: { sessionId: "a", parentId: null } },
    { rolloutKey: "b", size: 10, lineage: { sessionId: "b", parentId: "a" } },
    { rolloutKey: "c", size: 500, lineage: { sessionId: "c", parentId: null } },
  ];
  const components = lineageComponents(infos);
  assert.equal(components.length, 2);
  assert.deepEqual(components[0].members.map((info) => info.rolloutKey), ["c"]);
  assert.deepEqual(components[1].members.map((info) => info.rolloutKey), ["a", "b"]);

  const lanes = balanceComponents(components, 2);
  assert.equal(lanes.length, 2);
  // A child never lands in a different lane from its parent, which is what
  // makes the lineage model seed work without cross-thread coordination.
  const laneOf = new Map();
  for (const [index, lane] of lanes.entries()) {
    for (const member of lane.members) laneOf.set(member.rolloutKey, index);
  }
  assert.equal(laneOf.get("a"), laneOf.get("b"));
});

test("a rebuild refuses an unstated contract version", async () => {
  const { root } = await corpus({
    "rollout-2026-07-25T00-00-00-aaaa.jsonl": [sessionMeta("session-a")],
  });
  try {
    await assert.rejects(
      () => rebuildLocalUnifiedIndex({
        codexHome: root,
        indexFile: join(root, "index.sqlite"),
        secretFile: join(root, "salt"),
      }),
      TypeError,
    );
  } finally {
    await rm(root, { recursive: true });
  }
});

test("a rebuild setup failure removes its unpublished staging database", async () => {
  const { root } = await corpus({
    "rollout-2026-07-25T00-00-00-setup.jsonl": [sessionMeta("session-setup")],
  });
  try {
    await assert.rejects(
      build(root, { commitRows: 0 }),
      /commitRows must be a positive safe integer/u,
    );
    assert.deepEqual(
      (await readdir(root)).filter((name) => name.includes(".building-")),
      [],
    );
  } finally {
    await rm(root, { recursive: true });
  }
});

test("writers refuse to replace an unsafe published-index target", async () => {
  const { root } = await corpus({
    "rollout-2026-07-25T00-00-00-target.jsonl": [sessionMeta("session-target")],
  });
  const sentinel = join(root, "sentinel.txt");
  const indexFile = join(root, "index.sqlite");
  try {
    await writeFile(sentinel, "do-not-touch", { mode: 0o600 });
    await symlink(sentinel, indexFile);
    await assert.rejects(
      build(root),
      (error) => error?.code === "local_unified_index_file_invalid",
    );
    assert.equal(await readFile(sentinel, "utf8"), "do-not-touch");
    assert.equal((await lstat(indexFile)).isSymbolicLink(), true);
  } finally {
    await rm(root, { recursive: true });
  }
});

// --- Incremental ingest -----------------------------------------------------

test("an incremental pass resumes a cold rebuild's cursors and reads only appended bytes", async () => {
  const { root, sessions } = await corpus({
    "rollout-2026-07-25T00-00-00-aaaa.jsonl": [
      sessionMeta("session-a"),
      turnContext("2026-07-25T00:00:00.000Z", "gpt-5.6-sol"),
      tokenCount("2026-07-25T00:00:01.000Z", usage(100, 10), usage(100, 10)),
      tokenCount("2026-07-25T00:00:02.000Z", usage(300, 30), usage(200, 20)),
    ],
  });
  const path = join(sessions, "rollout-2026-07-25T00-00-00-aaaa.jsonl");
  try {
    const built = await build(root);
    assert.equal(built.usageEvents, 2);
    assert.equal(built.boundaryLinks, 1);

    // Append one turn that reports only a cumulative total. The delta can
    // only be computed against the carried baseline, so this fails loudly if
    // the cursor's carry state is wrong.
    const appendedBoundary = `${compacted("2026-07-25T00:00:02.500Z")}\n`
      + `${turnContext("2026-07-25T00:00:02.600Z", "gpt-5.6-sol")}\n`;
    const appendedUsage = `${tokenCountTotalOnly(
      "2026-07-25T00:00:03.000Z",
      usage(450, 55),
    )}\n`;
    // First append only boundary markers. Both must remain in bounded,
    // content-free source state rather than being lost at EOF or linked to an
    // earlier request.
    await appendFile(path, appendedBoundary);
    const first = await ingestLocalUnifiedIndexIncrement({
      codexHome: root,
      indexFile: join(root, "index.sqlite"),
      secretFile: join(root, "salt"),
      contractVersion: CONTRACT,
    });
    assert.equal(first.sourcesResumed, 1);
    assert.equal(first.sourcesRescanned, 0);
    assert.equal(first.insertedUsageEvents, 0);
    assert.equal(first.insertedBoundaryLinks, 0);
    assert.equal(first.totalUsageEvents, 2);
    assert.equal(first.totalBoundaryLinks, 1);
    // Only the appended bytes were read.
    assert.equal(first.bytesScanned, Buffer.byteLength(appendedBoundary));
    {
      const database = openLocalUnifiedIndex(join(root, "index.sqlite"), { readOnly: true });
      try {
        const pending = database.prepare(`
          SELECT compacted_at_ms, source_offset, turn_context_pending
          FROM source_boundary_state`).get();
        assert.equal(pending.compacted_at_ms, Date.parse("2026-07-25T00:00:02.500Z"));
        assert.ok(Number.isSafeInteger(pending.source_offset));
        assert.equal(pending.turn_context_pending, 1);
      } finally {
        database.close();
      }
    }

    await appendFile(path, appendedUsage);
    const second = await ingestLocalUnifiedIndexIncrement({
      codexHome: root,
      indexFile: join(root, "index.sqlite"),
      secretFile: join(root, "salt"),
      contractVersion: CONTRACT,
    });
    assert.equal(second.sourcesResumed, 1);
    assert.equal(second.insertedUsageEvents, 1);
    assert.equal(second.insertedBoundaryLinks, 1);
    assert.equal(second.totalUsageEvents, 3);
    assert.equal(second.totalBoundaryLinks, 2);
    assert.equal(second.bytesScanned, Buffer.byteLength(appendedUsage));

    const database = openLocalUnifiedIndex(join(root, "index.sqlite"), { readOnly: true });
    try {
      const rows = database.prepare(`
        SELECT u.tokens_in_uncached AS iu, u.tokens_out_text AS ot,
               b.compaction_before, b.turn_context_before
        FROM usage_event u
        LEFT JOIN usage_event_boundary b ON b.current_event_key = u.event_key
        ORDER BY u.observed_at_ms`).all();
      assert.equal(rows.length, 3);
      // 450 - 300 input, 55 - 30 output against the carried baseline.
      assert.equal(rows[2].iu, 150);
      assert.equal(rows[2].ot, 25);
      assert.equal(rows[2].compaction_before, 1);
      assert.equal(rows[2].turn_context_before, 1);
      assert.equal(
        Number(database.prepare("SELECT COUNT(*) AS c FROM source_boundary_state").get().c),
        0,
      );
    } finally {
      database.close();
    }

    // Nothing changed: the next pass reads nothing and inserts nothing.
    const settled = await ingestLocalUnifiedIndexIncrement({
      codexHome: root,
      indexFile: join(root, "index.sqlite"),
      secretFile: join(root, "salt"),
      contractVersion: CONTRACT,
    });
    assert.equal(settled.sourcesSkipped, 1);
    assert.equal(settled.sourcesScanned, 0);
    assert.equal(settled.bytesScanned, 0);
    assert.equal(settled.insertedUsageEvents, 0);
    assert.equal(settled.insertedBoundaryLinks, 0);
    assert.equal(settled.totalUsageEvents, 3);
    assert.equal(settled.totalBoundaryLinks, 2);
  } finally {
    await rm(root, { recursive: true });
  }
});

test("a same-parser shrink removes stale usage and boundary rows before rescan", async () => {
  const keptLines = [
    sessionMeta("session-a"),
    turnContext("2026-07-25T00:00:00.000Z", "gpt-5.6-sol"),
    tokenCount("2026-07-25T00:00:01.000Z", usage(100, 10), usage(100, 10)),
    compacted("2026-07-25T00:00:01.500Z"),
    turnContext("2026-07-25T00:00:01.600Z", "gpt-5.6-sol"),
    tokenCount("2026-07-25T00:00:02.000Z", usage(300, 30), usage(200, 20)),
  ];
  const { root, sessions } = await corpus({
    "rollout-2026-07-25T00-00-00-aaaa.jsonl": [
      ...keptLines,
      turnContext("2026-07-25T00:00:02.500Z", "gpt-5.6-sol"),
      tokenCount("2026-07-25T00:00:03.000Z", usage(600, 60), usage(300, 30)),
    ],
  });
  const path = join(sessions, "rollout-2026-07-25T00-00-00-aaaa.jsonl");
  const ingest = () => ingestLocalUnifiedIndexIncrement({
    codexHome: root,
    indexFile: join(root, "index.sqlite"),
    secretFile: join(root, "salt"),
    contractVersion: CONTRACT,
  });
  try {
    const first = await ingest();
    assert.equal(first.insertedUsageEvents, 3);
    assert.equal(first.insertedBoundaryLinks, 3);

    // Replace the file with a valid shorter prefix. The removed request had
    // both a usage row and a turn-boundary relation, neither of which can be
    // displaced by deterministic ON CONFLICT re-insertion alone.
    await writeFile(path, `${keptLines.join("\n")}\n`);
    const shrunk = await ingest();
    assert.equal(shrunk.sourcesRescanned, 1);
    assert.equal(shrunk.usageRowsDeletedForSourceRescan, 3);
    assert.equal(shrunk.boundaryRowsDeletedForSourceRescan, 3);
    assert.equal(shrunk.insertedUsageEvents, 2);
    assert.equal(shrunk.insertedBoundaryLinks, 2);
    assert.equal(shrunk.totalUsageEvents, 2);
    assert.equal(shrunk.totalBoundaryLinks, 2);

    const database = openLocalUnifiedIndex(join(root, "index.sqlite"), { readOnly: true });
    try {
      assert.deepEqual(database.prepare(`
        SELECT observed_at_ms FROM usage_event
        ORDER BY observed_at_ms`).all().map((row) => row.observed_at_ms), [
        Date.parse("2026-07-25T00:00:01.000Z"),
        Date.parse("2026-07-25T00:00:02.000Z"),
      ]);
      assert.equal(
        Number(database.prepare(`
          SELECT COUNT(*) AS c FROM usage_event
          WHERE source_id IS NOT NULL AND source_offset IS NOT NULL`).get().c),
        2,
      );
      assert.equal(
        Number(database.prepare("SELECT COUNT(*) AS c FROM usage_event_boundary").get().c),
        2,
      );
    } finally {
      database.close();
    }
  } finally {
    await rm(root, { recursive: true });
  }
});

test("an unchanged incremental pass preserves the live generation and file metadata", async () => {
  const { root } = await corpus({
    "rollout-2026-07-25T00-00-00-unchanged.jsonl": [
      sessionMeta("session-unchanged"),
      turnContext("2026-07-25T00:00:00.000Z", "gpt-5.6-sol"),
      tokenCount("2026-07-25T00:00:01.000Z", usage(100, 10), usage(100, 10)),
    ],
  });
  const indexFile = join(root, "index.sqlite");
  try {
    const built = await build(root);
    const before = await stat(indexFile);
    const result = await ingestLocalUnifiedIndexIncrement({
      codexHome: root,
      indexFile,
      secretFile: join(root, "salt"),
      contractVersion: CONTRACT,
    });
    const after = await stat(indexFile);
    assert.equal(result.unchanged, true);
    assert.equal(result.bytesScanned, 0);
    assert.equal(result.insertedUsageEvents, 0);
    assert.equal(result.generation.fingerprint, built.generation.fingerprint);
    assert.equal(after.size, before.size);
    assert.equal(after.mtimeMs, before.mtimeMs);
    assert.deepEqual(
      (await readdir(root)).filter((name) => name.includes(".incremental-")),
      [],
    );
  } finally {
    await rm(root, { recursive: true });
  }
});

test("tool facts are private, generation-bound, incremental and rescan-safe", async () => {
  const sourceName = "rollout-2026-07-25T00-00-00-tools.jsonl";
  const privateToolName = "PRIVATE_TOOL_NAME_CANARY";
  const privateCallId = "PRIVATE_TOOL_CALL_ID_CANARY";
  const initialLines = [
    sessionMeta("session-tools"),
    turnContext("2026-07-25T00:00:00.000Z", "gpt-5.6-sol"),
    toolCall("2026-07-25T00:00:01.000Z", {
      type: "function_call",
      name: "thread_spawn",
      call_id: privateCallId,
    }),
    toolCall("2026-07-25T00:00:02.000Z", {
      type: "custom_tool_call",
      name: privateToolName,
      call_id: `${privateCallId}-other`,
    }),
  ];
  const { root, sessions } = await corpus({ [sourceName]: initialLines });
  const sourceFile = join(sessions, sourceName);
  const indexFile = join(root, "index.sqlite");
  const ingest = () => ingestLocalUnifiedIndexIncrement({
    codexHome: root,
    indexFile,
    secretFile: join(root, "salt"),
    contractVersion: CONTRACT,
  });
  const readFacts = () => {
    const database = openLocalUnifiedIndex(indexFile, { readOnly: true });
    try {
      return {
        descriptor: readUnifiedIndexGenerationDescriptor(database),
        facts: database.prepare(`
          SELECT hex(event_key) AS event_key, tool_class, source_kind,
                 source_offset, tool_ordinal, generation_id
          FROM tool_class_fact ORDER BY source_offset, tool_ordinal`).all(),
        compatibility: database.prepare(`
          SELECT tool_class, SUM(count) AS count
          FROM tool_class_count GROUP BY tool_class ORDER BY tool_class`).all()
          .map((row) => ({
            tool_class: row.tool_class,
            count: Number(row.count),
          })),
      };
    } finally {
      database.close();
    }
  };
  try {
    const built = await build(root);
    assert.equal(built.toolEvents, 2);
    assert.equal(built.generation.toolFacts, 2);
    assert.equal(built.generation.toolProvenanceComplete, true);
    assert.match(built.generation.toolFactFingerprint, /^tool-facts-v1-[a-f0-9]{64}$/u);
    const cold = readFacts();
    assert.deepEqual(cold.facts.map((row) => row.tool_class), [
      "subagent",
      "other",
    ]);
    assert.deepEqual(cold.compatibility, [
      { tool_class: "other", count: 1 },
      { tool_class: "subagent", count: 1 },
    ]);
    const publishedBytes = await readFile(indexFile);
    assert.equal(publishedBytes.includes(privateToolName), false);
    assert.equal(publishedBytes.includes(privateCallId), false);

    const before = await stat(indexFile);
    const unchanged = await ingest();
    const after = await stat(indexFile);
    assert.equal(unchanged.unchanged, true);
    assert.equal(unchanged.bytesScanned, 0);
    assert.equal(after.size, before.size);
    assert.equal(after.mtimeMs, before.mtimeMs);

    await appendFile(sourceFile, `${toolCall(
      "2026-07-25T00:00:03.000Z",
      { type: "web_search_call", id: `${privateCallId}-server` },
    )}\n`);
    const appended = await ingest();
    assert.equal(appended.sourcesResumed, 1);
    assert.equal(appended.toolEvents, 1);
    assert.equal(appended.generation.toolFacts, 3);
    assert.equal(appended.generation.toolProvenanceComplete, true);
    const afterAppend = readFacts();
    assert.deepEqual(afterAppend.facts.slice(0, 2).map((row) => row.event_key),
      cold.facts.map((row) => row.event_key));
    assert.deepEqual(afterAppend.facts.map((row) => row.tool_class), [
      "subagent",
      "other",
      "web_search",
    ]);
    assert.ok(afterAppend.facts.every((row) => (
      row.generation_id === appended.generation.id
    )));

    await writeFile(sourceFile, `${[
      sessionMeta("session-tools"),
      turnContext("2026-07-25T00:00:00.000Z", "gpt-5.6-sol"),
      toolCall("2026-07-25T00:00:04.000Z", {
        type: "shell_call",
        id: `${privateCallId}-replacement`,
      }),
    ].join("\n")}\n`);
    const rescanned = await ingest();
    assert.equal(rescanned.sourcesRescanned, 1);
    assert.equal(rescanned.generation.toolFacts, 1);
    const afterRescan = readFacts();
    assert.deepEqual(afterRescan.facts.map((row) => row.tool_class), [
      "hosted_shell",
    ]);
    assert.deepEqual(afterRescan.compatibility, [
      { tool_class: "hosted_shell", count: 1 },
    ]);
  } finally {
    await rm(root, { recursive: true });
  }
});

test("an oversized typed tool record blocks complete generation publication", async () => {
  const { root } = await corpus({
    "rollout-2026-07-25T00-00-00-tool-limit.jsonl": [
      sessionMeta("session-tool-limit"),
      turnContext("2026-07-25T00:00:00.000Z", "gpt-5.6-sol"),
      toolCall("2026-07-25T00:00:01.000Z", {
        type: "custom_tool_call",
        name: "exec",
        input: `PRIVATE_OVERSIZED_TOOL_INPUT_${"x".repeat(4_096)}`,
      }),
    ],
  });
  try {
    const built = await build(root, { maximumLineBytes: 512 });
    assert.equal(built.generation.status, "partial");
    assert.equal(built.generation.blockReason, "tool_provenance_incomplete");
    assert.equal(built.generation.toolProvenanceComplete, false);
    const database = openLocalUnifiedIndex(join(root, "index.sqlite"), {
      readOnly: true,
    });
    try {
      const skipped = database.prepare(`
        SELECT count FROM source_diagnostic
        WHERE generation_id = ? AND code = 'toolRecordsSkipped'
      `).get(built.generation.id);
      assert.equal(Number(skipped?.count), 1);
      assert.equal(Number(database.prepare(
        "SELECT COUNT(*) AS count FROM tool_class_fact",
      ).get().count), 0);
    } finally {
      database.close();
    }
    const unchanged = await ingestLocalUnifiedIndexIncrement({
      codexHome: root,
      indexFile: join(root, "index.sqlite"),
      secretFile: join(root, "salt"),
      contractVersion: CONTRACT,
      maximumLineBytes: 512,
    });
    assert.equal(unchanged.unchanged, true);
    assert.equal(unchanged.sourcesScanned, 0);
    assert.equal(unchanged.generation.blockReason, "tool_provenance_incomplete");
  } finally {
    await rm(root, { recursive: true });
  }
});

test("same-size replacement and truncation replace source usage and quota facts", async () => {
  const sourceName = "rollout-2026-07-25T00-00-00-replaced.jsonl";
  const initialLines = [
    sessionMeta("session-replaced"),
    turnContext("2026-07-25T00:00:00.000Z", "gpt-5.6-sol"),
    tokenCount(
      "2026-07-25T00:00:01.000Z",
      usage(100, 10),
      usage(100, 10),
      { usedPercent: 12 },
    ),
  ];
  const { root, sessions } = await corpus({ [sourceName]: initialLines });
  const sourceFile = join(sessions, sourceName);
  const indexFile = join(root, "index.sqlite");
  try {
    await build(root);
    const original = await stat(sourceFile);
    const replacementLines = [
      sessionMeta("session-replaced"),
      turnContext("2026-07-25T00:00:00.000Z", "gpt-5.6-sol"),
      tokenCount(
        "2026-07-25T00:00:01.000Z",
        usage(900, 90),
        usage(900, 90),
        { usedPercent: 92 },
      ),
    ];
    await writeFile(sourceFile, `${replacementLines.join("\n")}\n`);
    assert.equal((await stat(sourceFile)).size, original.size);
    await utimes(
      sourceFile,
      original.atime,
      new Date(original.mtimeMs + 2_000),
    );

    const replaced = await ingestLocalUnifiedIndexIncrement({
      codexHome: root,
      indexFile,
      secretFile: join(root, "salt"),
      contractVersion: CONTRACT,
    });
    assert.equal(replaced.sourcesRescanned, 1);
    assert.equal(replaced.totalUsageEvents, 1);
    assert.equal(replaced.quotaOccurrenceRowsDeletedForRescan, 1);
    {
      const database = openLocalUnifiedIndex(indexFile, { readOnly: true });
      try {
        assert.equal(Number(database.prepare(`
          SELECT SUM(tokens_in_uncached) AS total FROM usage_event`).get().total), 900);
        assert.equal(Number(database.prepare(`
          SELECT used_percent FROM quota_observation`).get().used_percent), 92);
        assert.equal(Number(database.prepare(`
          SELECT COUNT(*) AS count FROM quota_occurrence`).get().count), 1);
      } finally {
        database.close();
      }
    }

    await writeFile(sourceFile, `${initialLines.slice(0, 2).join("\n")}\n`);
    const truncated = await ingestLocalUnifiedIndexIncrement({
      codexHome: root,
      indexFile,
      secretFile: join(root, "salt"),
      contractVersion: CONTRACT,
    });
    assert.equal(truncated.sourcesRescanned, 1);
    assert.equal(truncated.totalUsageEvents, 0);
    {
      const database = openLocalUnifiedIndex(indexFile, { readOnly: true });
      try {
        assert.equal(Number(database.prepare(`
          SELECT COUNT(*) AS count FROM usage_event`).get().count), 0);
        assert.equal(Number(database.prepare(`
          SELECT COUNT(*) AS count FROM quota_occurrence`).get().count), 0);
        assert.equal(Number(database.prepare(`
          SELECT COUNT(*) AS count FROM quota_observation`).get().count), 0);
      } finally {
        database.close();
      }
    }
  } finally {
    await rm(root, { recursive: true });
  }
});

test("a shrunken discovered source set publishes a new generation", async () => {
  const firstName = "rollout-2026-07-25T00-00-00-source-a.jsonl";
  const secondName = "rollout-2026-07-25T00-00-00-source-b.jsonl";
  const { root, sessions } = await corpus({
    [firstName]: [
      sessionMeta("session-source-a"),
      turnContext("2026-07-25T00:00:00.000Z", "gpt-5.6-sol"),
      tokenCount("2026-07-25T00:00:01.000Z", usage(100, 10), usage(100, 10)),
    ],
    [secondName]: [
      sessionMeta("session-source-b"),
      turnContext("2026-07-25T00:00:00.000Z", "gpt-5.6-sol"),
      tokenCount("2026-07-25T00:00:01.000Z", usage(200, 20), usage(200, 20)),
    ],
  });
  const indexFile = join(root, "index.sqlite");
  try {
    const built = await build(root);
    assert.equal(built.generation.discoveredSourceCount, 2);
    await rm(join(sessions, secondName));

    const result = await ingestLocalUnifiedIndexIncrement({
      codexHome: root,
      indexFile,
      secretFile: join(root, "salt"),
      contractVersion: CONTRACT,
    });

    assert.notEqual(result.unchanged, true);
    assert.ok(result.generation.id > built.generation.id);
    assert.equal(result.generation.discoveredSourceCount, 1);
    assert.equal(result.generation.indexedSourceCount, 2);
    assert.equal(result.generation.status, "complete");
    assert.equal(result.sources, 1);
    assert.equal(result.sourcesSkipped, 1);
    assert.equal(result.bytesScanned, 0);
    assert.equal(result.totalUsageEvents, 2, "rotated raw sources remain indexed");
    const database = openLocalUnifiedIndex(indexFile, { readOnly: true });
    try {
      assert.equal(Number(database.prepare(`
        SELECT COUNT(*) AS count FROM generation_source
        WHERE generation_id = ?`).get(result.generation.id).count), 2);
    } finally {
      database.close();
    }
    const projection = await readLocalUnifiedCompanionProjection({
      indexFile,
      nowMs: Date.parse("2026-07-25T12:00:00.000Z"),
    });
    assert.equal(projection.status, "available");
    assert.equal(projection.discoveredSourceCount, 1);
    assert.equal(projection.indexedSourceCount, 2);
    assert.ok(projection.indexedSourceBytes > projection.discoveredSourceBytes);
  } finally {
    await rm(root, { recursive: true });
  }
});

test("a rotated pre-tool source withholds tools without blocking accounting", async () => {
  const firstName = "rollout-2026-07-25T00-00-00-current-tools.jsonl";
  const secondName = "rollout-2026-07-25T00-00-00-rotated-v7.jsonl";
  const { root, sessions } = await corpus({
    [firstName]: [
      sessionMeta("session-current-tools"),
      turnContext("2026-07-25T00:00:00.000Z", "gpt-5.6-sol"),
      tokenCount("2026-07-25T00:00:01.000Z", usage(100, 10), usage(100, 10)),
    ],
    [secondName]: [
      sessionMeta("session-rotated-v7"),
      turnContext("2026-07-25T00:00:00.000Z", "gpt-5.6-sol"),
      tokenCount("2026-07-25T00:00:02.000Z", usage(200, 20), usage(200, 20)),
    ],
  });
  const indexFile = join(root, "index.sqlite");
  try {
    await build(root);
    const database = openLocalUnifiedIndex(indexFile, { readOnly: false });
    database.prepare(`
      INSERT INTO parser_version(parser_version, contract_version)
      VALUES ('unified-rollout-typed-v7', ?)
      ON CONFLICT(parser_version, contract_version) DO NOTHING
    `).run(CONTRACT);
    const parserVersionId = database.prepare(`
      SELECT id FROM parser_version
      WHERE parser_version = 'unified-rollout-typed-v7'
        AND contract_version = ?
    `).get(CONTRACT).id;
    const runId = database.prepare(`
      INSERT INTO ingest_run(received_at_ms, parser_version_id)
      VALUES (?, ?)
    `).run(Date.parse("2026-07-25T00:00:03.000Z"), parserVersionId)
      .lastInsertRowid;
    database.prepare(`
      UPDATE source_cursor SET ingest_run_id = ? WHERE source_ordinal = 1
    `).run(runId);
    database.close();
    await rm(join(sessions, secondName));

    const ingested = await ingestLocalUnifiedIndexIncrement({
      codexHome: root,
      indexFile,
      secretFile: join(root, "salt"),
      contractVersion: CONTRACT,
    });
    assert.equal(ingested.generation.status, "partial");
    assert.equal(
      ingested.generation.blockReason,
      "tool_provenance_incomplete",
    );
    assert.equal(ingested.generation.usageProvenanceComplete, true);
    assert.equal(ingested.generation.sourceOrderComplete, true);
    assert.equal(ingested.generation.quotaProvenanceComplete, true);
    assert.equal(ingested.generation.toolProvenanceComplete, false);

    const source = createLocalUnifiedAccountingSource({
      indexFile,
      requireComplete: true,
      expectedGeneration: ingested.generation,
      contextBehavior: "legacy_zero",
    });
    const accounting = await source({
      startAt: "2026-07-25T00:00:00.000Z",
      endAt: "2026-07-26T00:00:00.000Z",
    });
    assert.equal(accounting.coverage.status, "complete");
    assert.equal(accounting.coverage.generationProof, true);
    assert.equal(accounting.coverage.toolFactsComplete, false);

    const projection = await readLocalUnifiedCompanionProjection({
      indexFile,
      nowMs: Date.parse("2026-07-25T12:00:00.000Z"),
    });
    assert.equal(projection.status, "available");
    assert.equal(projection.toolCoverageStatus, "partial");
    assert.equal(projection.tools.total, 0);
    assert.equal(projection.discoveredSourceCount, 1);
    assert.equal(projection.indexedSourceCount, 2);

    const unchanged = await ingestLocalUnifiedIndexIncrement({
      codexHome: root,
      indexFile,
      secretFile: join(root, "salt"),
      contractVersion: CONTRACT,
    });
    assert.equal(unchanged.unchanged, true);
    assert.equal(unchanged.sourcesScanned, 0);
    assert.equal(unchanged.totalUsageEvents, 2);
    assert.equal(unchanged.generation.status, "partial");
    assert.equal(
      unchanged.generation.blockReason,
      "tool_provenance_incomplete",
    );
    assert.equal(unchanged.generation.toolProvenanceComplete, false);
  } finally {
    await rm(root, { recursive: true });
  }
});

test("an abort after rebuild close cannot cross the pre-rename publication boundary", async () => {
  const { root, sessions } = await corpus({
    "rollout-2026-07-25T00-00-00-late-rebuild-abort.jsonl": [
      sessionMeta("session-late-rebuild-abort"),
      turnContext("2026-07-25T00:00:00.000Z", "gpt-5.6-sol"),
      tokenCount("2026-07-25T00:00:01.000Z", usage(100, 10), usage(100, 10)),
    ],
  });
  const indexFile = join(root, "index.sqlite");
  const sourceFile = join(
    sessions,
    "rollout-2026-07-25T00-00-00-late-rebuild-abort.jsonl",
  );
  const attemptToken = "9".repeat(32);
  const stageFile = localUnifiedIndexStageFile(
    indexFile,
    "building",
    attemptToken,
  );
  try {
    const built = await build(root);
    const before = await readFile(indexFile);
    await appendFile(
      sourceFile,
      `${tokenCountTotalOnly("2026-07-25T00:00:02.000Z", usage(150, 15))}\n`,
    );
    const controller = new AbortController();
    let abortQueued = false;
    let confirmAbort;
    const abortedAtPublication = new Promise((resolve) => {
      confirmAbort = resolve;
    });
    const pending = rebuildLocalUnifiedIndex({
      codexHome: root,
      indexFile,
      secretFile: join(root, "salt"),
      contractVersion: CONTRACT,
      attemptToken,
      signal: controller.signal,
      onProgress(progress) {
        if (abortQueued || progress.sourcesScanned !== 1) return;
        abortQueued = true;
        setImmediate(() => {
          controller.abort();
          confirmAbort();
        });
      },
    });
    await Promise.all([
      assert.rejects(
        pending,
        (error) => error?.code === "local_unified_index_aborted",
      ),
      abortedAtPublication,
    ]);
    assert.deepEqual(await readFile(indexFile), before);
    await assert.rejects(() => stat(stageFile), { code: "ENOENT" });
    const database = openLocalUnifiedIndex(indexFile, { readOnly: true });
    try {
      assert.equal(
        Number(database.prepare(
          "SELECT value FROM meta WHERE key = 'current_generation_id'",
        ).get().value),
        built.generation.id,
      );
    } finally {
      database.close();
    }
  } finally {
    await rm(root, { recursive: true });
  }
});

test("a recovery lock acquired during target validation blocks staged publication", async () => {
  const { root } = await corpus({
    "rollout-2026-07-25T00-00-00-recovery-publication-race.jsonl": [
      sessionMeta("session-recovery-publication-race"),
      turnContext("2026-07-25T00:00:00.000Z", "gpt-5.6-sol"),
      tokenCount("2026-07-25T00:00:01.000Z", usage(100, 10), usage(100, 10)),
    ],
  });
  const indexFile = join(root, "index.sqlite");
  const stageFile = join(root, "candidate.sqlite");
  const recoveryLockFile = defaultLocalUnifiedIndexRecoveryLockPath(indexFile);
  try {
    await build(root);
    const publishedBefore = await readFile(indexFile);
    await copyFile(indexFile, stageFile);

    const controller = new AbortController();
    let abortedReads = 0;
    let resolveLockAcquired;
    const lockAcquired = new Promise((resolve) => {
      resolveLockAcquired = resolve;
    });
    Object.defineProperty(controller.signal, "aborted", {
      configurable: true,
      get() {
        abortedReads += 1;
        // The third read is the pre-validation cancellation check. Queueing a
        // microtask here lets assertSafeLocalUnifiedIndexTarget start and yield
        // on its asynchronous lstat before the recovery owner acquires its
        // owner-only lock. This deterministically exercises the former gap
        // between the pre-validation lock check and the final rename.
        if (abortedReads === 3) {
          queueMicrotask(() => {
            writeFileSync(recoveryLockFile, "recovery owns publication\n", {
              flag: "wx",
              mode: 0o600,
            });
            resolveLockAcquired();
          });
        }
        return false;
      },
    });

    await assert.rejects(
      publishStagedUnifiedIndex(stageFile, indexFile, {
        signal: controller.signal,
      }),
      (error) => error?.code === "local_unified_index_recovery_in_progress",
    );
    await lockAcquired;
    assert.ok(abortedReads >= 4);
    assert.deepEqual(await readFile(indexFile), publishedBefore);
    assert.deepEqual(await readFile(stageFile), publishedBefore);
  } finally {
    await rm(root, { recursive: true });
  }
});

test("the finalized-stage observer yields to an exclusive writer on the same event loop", async () => {
  const { root } = await corpus({});
  const indexFile = join(root, "index.sqlite");
  const stageFile = join(root, "finalized-stage.sqlite");
  let writer = null;
  let released = null;
  try {
    await build(root);
    await copyFile(indexFile, stageFile);
    writer = new DatabaseSync(stageFile);
    writer.exec("BEGIN EXCLUSIVE");
    released = new Promise((resolve, reject) => {
      setImmediate(() => {
        try {
          writer.exec("COMMIT");
          writer.close();
          writer = null;
          resolve();
        } catch (error) {
          reject(error);
        }
      });
    });
    const controller = new AbortController();
    // The observer's existing two-second deadline must include contention.
    // A synchronous five-second busy wait prevents the queued COMMIT above
    // from running, so the old probe fails this deterministically.
    const status = await abortWhenStageGenerationFinalizes(stageFile, controller);
    await released;
    assert.equal(status, "complete");
    assert.equal(controller.signal.aborted, true);
    assert.equal(writer, null);
  } finally {
    await released?.catch(() => {});
    if (writer?.isOpen) writer.close();
    await rm(root, { recursive: true });
  }
});

test("an abort after finalization preserves incremental progress and the live base", async () => {
  const { root, sessions } = await corpus({
    "rollout-2026-07-25T00-00-00-late-incremental-abort.jsonl": [
      sessionMeta("session-late-incremental-abort"),
      turnContext("2026-07-25T00:00:00.000Z", "gpt-5.6-sol"),
      tokenCount("2026-07-25T00:00:01.000Z", usage(100, 10), usage(100, 10)),
    ],
  });
  const indexFile = join(root, "index.sqlite");
  const sourceFile = join(
    sessions,
    "rollout-2026-07-25T00-00-00-late-incremental-abort.jsonl",
  );
  const attemptToken = "8".repeat(32);
  const checkpointFile = `${indexFile}.incremental-checkpoint`;
  const stageFile = localUnifiedIndexStageFile(indexFile, "incremental", attemptToken);
  try {
    const built = await build(root);
    const before = await readFile(indexFile);
    await appendFile(
      sourceFile,
      `${tokenCountTotalOnly("2026-07-25T00:00:02.000Z", usage(150, 15))}\n`,
    );
    const controller = new AbortController();
    const originalOpen = fsPromises.open;
    let stagedStatus;
    fsPromises.open = async (path, ...args) => {
      if (path === stageFile) {
        const candidate = openLocalUnifiedIndex(stageFile, { readOnly: true });
        try {
          stagedStatus = readUnifiedIndexGenerationDescriptor(candidate)?.status;
          assert.equal(readUnifiedIndexGenerationDescriptor(candidate)?.id, built.generation.id + 1);
        } finally {
          candidate.close();
        }
        controller.abort();
      }
      return originalOpen(path, ...args);
    };
    syncBuiltinESMExports();
    try {
      await assert.rejects(ingestLocalUnifiedIndexIncrement({
        codexHome: root,
        indexFile,
        secretFile: join(root, "salt"),
        contractVersion: CONTRACT,
        attemptToken,
        signal: controller.signal,
      }), { code: "local_unified_index_aborted" });
    } finally {
      fsPromises.open = originalOpen;
      syncBuiltinESMExports();
    }
    assert.equal(stagedStatus, "complete");
    assert.deepEqual(await readFile(indexFile), before);
    await assert.rejects(() => stat(stageFile), { code: "ENOENT" });
    const checkpoint = openLocalUnifiedIndex(checkpointFile, { readOnly: true });
    try {
      assert.equal(checkpoint.prepare(
        "SELECT COUNT(*) AS count FROM index_generation WHERE status = 'in_progress'",
      ).get().count, 1);
      assert.equal(checkpoint.prepare("SELECT COUNT(*) AS count FROM usage_event").get().count,
        built.usageEvents + 1);
    } finally {
      checkpoint.close();
    }
    const database = openLocalUnifiedIndex(indexFile, { readOnly: true });
    try {
      assert.equal(
        Number(database.prepare(
          "SELECT value FROM meta WHERE key = 'current_generation_id'",
        ).get().value),
        built.generation.id,
      );
    } finally {
      database.close();
    }
    for (const suffix of ["-journal", "-wal", "-shm"]) {
      const orphan = stageFile + suffix;
      const orphanBytes = Buffer.from("unrelated attempt fixture");
      await writeFile(orphan, orphanBytes, { mode: 0o600 });
      await assert.rejects(ingestLocalUnifiedIndexIncrement({
        codexHome: root,
        indexFile,
        secretFile: join(root, "salt"),
        contractVersion: CONTRACT,
        attemptToken,
      }), { code: "local_unified_index_attempt_stage_exists" });
      assert.deepEqual(await readFile(orphan), orphanBytes);
      await assert.rejects(stat(stageFile), { code: "ENOENT" });
      await rm(orphan);
    }

    const originalCopy = fsPromises.copyFile;
    fsPromises.copyFile = async (source, target, flags) => {
      if (source === checkpointFile && target === stageFile) {
        throw Object.assign(new Error("fixture full volume"), { code: "ENOSPC" });
      }
      return originalCopy(source, target, flags);
    };
    syncBuiltinESMExports();
    try {
      await assert.rejects(ingestLocalUnifiedIndexIncrement({
        codexHome: root,
        indexFile,
        secretFile: join(root, "salt"),
        contractVersion: CONTRACT,
        attemptToken,
      }), { code: "local_unified_index_space_unavailable" });
      assert.deepEqual(await readFile(indexFile), before);
      assert.equal((await stat(checkpointFile)).isFile(), true);
    } finally {
      fsPromises.copyFile = originalCopy;
      syncBuiltinESMExports();
    }
    const resumed = await ingestLocalUnifiedIndexIncrement({
      codexHome: root,
      indexFile,
      secretFile: join(root, "salt"),
      contractVersion: CONTRACT,
      attemptToken,
    });
    assert.equal(resumed.sourcesScanned, 0);
    assert.equal(resumed.totalUsageEvents, built.usageEvents + 1);
    await assert.rejects(() => stat(checkpointFile), { code: "ENOENT" });
    const live = openLocalUnifiedIndex(indexFile, { readOnly: true });
    try {
      assert.equal(live.prepare(
        "SELECT COUNT(*) AS count FROM meta WHERE key GLOB 'incremental_checkpoint_*'",
      ).get().count, 0);
    } finally {
      live.close();
    }
  } finally {
    await rm(root, { recursive: true });
  }
});

test("checkpoint recovery reuses completed sources even after a new log arrives", async () => {
  const { root, sessions } = await corpus({
    "rollout-2026-07-25T00-00-00-abort.jsonl": [
      sessionMeta("session-abort"),
      turnContext("2026-07-25T00:00:00.000Z", "gpt-5.6-sol"),
      tokenCount("2026-07-25T00:00:01.000Z", usage(100, 10), usage(100, 10)),
    ],
  });
  const indexFile = join(root, "index.sqlite");
  const sourceFile = join(
    sessions,
    "rollout-2026-07-25T00-00-00-abort.jsonl",
  );
  try {
    const built = await build(root);
    const before = await stat(indexFile);
    await appendFile(
      sourceFile,
      `${tokenCountTotalOnly("2026-07-25T00:00:02.000Z", usage(150, 15))}\n`,
    );
    const controller = new AbortController();
    await assert.rejects(
      () => ingestLocalUnifiedIndexIncrement({
        codexHome: root,
        indexFile,
        secretFile: join(root, "salt"),
        contractVersion: CONTRACT,
        signal: controller.signal,
        onProgress: async () => {
          await assert.rejects(
            ingestLocalUnifiedIndexIncrement({
              codexHome: root,
              indexFile,
              secretFile: join(root, "salt"),
              contractVersion: CONTRACT,
            }),
            { code: "local_unified_index_checkpoint_busy" },
          );
          controller.abort();
        },
      }),
      (error) => error?.code === "local_unified_index_aborted",
    );
    const after = await stat(indexFile);
    assert.equal(after.size, before.size);
    assert.equal(after.mtimeMs, before.mtimeMs);
    const database = openLocalUnifiedIndex(indexFile, { readOnly: true });
    try {
      assert.equal(
        Number(database.prepare("SELECT COUNT(*) AS c FROM usage_event").get().c),
        built.usageEvents,
      );
      assert.equal(
        Number(database.prepare(
          "SELECT value FROM meta WHERE key = 'current_generation_id'",
        ).get().value),
        built.generation.id,
      );
    } finally {
      database.close();
    }
    assert.deepEqual(
      (await readdir(root)).filter((name) => name.endsWith(".incremental-checkpoint")),
      ["index.sqlite.incremental-checkpoint"],
    );
    await writeFile(join(sessions, "rollout-2026-07-25T01-00-00-new.jsonl"), [
      sessionMeta("session-new"),
      turnContext("2026-07-25T01:00:00.000Z", "gpt-5.6-sol"),
      tokenCount("2026-07-25T01:00:01.000Z", usage(25, 2), usage(25, 2)),
      "",
    ].join("\n"));
    const resumed = await ingestLocalUnifiedIndexIncrement({
      codexHome: root,
      indexFile,
      secretFile: join(root, "salt"),
      contractVersion: CONTRACT,
    });
    assert.equal(resumed.sourcesScanned, 1);
    assert.equal(resumed.sourcesSkipped, 1);
    assert.equal(resumed.insertedUsageEvents, 1);
    assert.equal(resumed.totalUsageEvents, built.usageEvents + 2);
    assert.deepEqual(
      (await readdir(root)).filter((name) => name.endsWith(".incremental-checkpoint")),
      [],
    );
    const resumedDatabase = openLocalUnifiedIndex(indexFile, { readOnly: true });
    try {
      assert.equal(
        Number(resumedDatabase.prepare("SELECT COUNT(*) AS c FROM usage_event").get().c),
        built.usageEvents + 2,
      );
    } finally {
      resumedDatabase.close();
    }
  } finally {
    await rm(root, { recursive: true });
  }
});

test("a successful cold rebuild prunes its superseded incremental checkpoint", async () => {
  const name = "rollout-2026-07-25T00-00-00-obsolete.jsonl";
  const { root, sessions } = await corpus({
    [name]: [
      sessionMeta("session-obsolete"),
      turnContext("2026-07-25T00:00:00.000Z", "gpt-5.6-sol"),
      tokenCount("2026-07-25T00:00:01.000Z", usage(100, 10), usage(100, 10)),
    ],
  });
  const indexFile = join(root, "index.sqlite");
  const stageFile = `${indexFile}.incremental-checkpoint`;
  const options = {
    codexHome: root,
    indexFile,
    secretFile: join(root, "salt"),
    contractVersion: CONTRACT,
  };
  try {
    await build(root);
    await appendFile(join(sessions, name),
      `${tokenCountTotalOnly("2026-07-25T00:00:02.000Z", usage(150, 15))}
`);
    const controller = new AbortController();
    await assert.rejects(ingestLocalUnifiedIndexIncrement({
      ...options,
      signal: controller.signal,
      onProgress: () => controller.abort(),
    }), { code: "local_unified_index_aborted" });
    assert.equal((await stat(stageFile)).isFile(), true);
    const rebuilt = await ingestLocalUnifiedIndexIncrement({
      ...options,
      contractVersion: "next-contract",
    });
    assert.equal(rebuilt.rebuildReason, "contract_changed");
    assert.equal(rebuilt.totalUsageEvents, 2);
    await assert.rejects(stat(stageFile), { code: "ENOENT" });
  } finally {
    await rm(root, { recursive: true });
  }
});

test("a newer or unknown checkpoint is preserved while definite corruption is rebuilt", async () => {
  const name = "rollout-2026-07-25T00-00-00-checkpoint-refusal.jsonl";
  const { root, sessions } = await corpus({
    [name]: [
      sessionMeta("session-checkpoint-refusal"),
      turnContext("2026-07-25T00:00:00.000Z", "gpt-5.6-sol"),
      tokenCount("2026-07-25T00:00:01.000Z", usage(100, 10), usage(100, 10)),
    ],
  });
  const indexFile = join(root, "index.sqlite");
  const stageFile = `${indexFile}.incremental-checkpoint`;
  const options = {
    codexHome: root,
    indexFile,
    secretFile: join(root, "salt"),
    contractVersion: CONTRACT,
  };
  try {
    const initial = await build(root);
    const original = await readFile(indexFile);
    await appendFile(join(sessions, name),
      `${tokenCountTotalOnly("2026-07-25T00:00:02.000Z", usage(150, 15))}
`);
    await copyFile(indexFile, stageFile);
    let database = new DatabaseSync(stageFile);
    database.exec(`PRAGMA user_version=${LOCAL_UNIFIED_INDEX_USER_VERSION + 1}`);
    database.close();
    let before = await readFile(stageFile);
    await assert.rejects(ingestLocalUnifiedIndexIncrement(options), {
      code: "local_unified_index_schema_newer",
    });
    assert.deepEqual(await readFile(stageFile), before);
    assert.deepEqual(await readFile(indexFile), original);

    database = new DatabaseSync(stageFile);
    database.exec("PRAGMA application_id=0");
    database.close();
    before = await readFile(stageFile);
    await assert.rejects(ingestLocalUnifiedIndexIncrement(options), {
      code: "local_unified_index_schema_invalid",
    });
    assert.deepEqual(await readFile(stageFile), before);
    assert.deepEqual(await readFile(indexFile), original);

    await writeFile(stageFile, Buffer.alloc(1024, 255));
    const repaired = await ingestLocalUnifiedIndexIncrement(options);
    assert.equal(repaired.sourcesScanned, 1);
    assert.equal(repaired.totalUsageEvents, initial.usageEvents + 1);
    await assert.rejects(stat(stageFile), { code: "ENOENT" });
  } finally {
    await rm(root, { recursive: true });
  }
});

test("cold rebuild and unchanged cleanup preserve a superseded newer-writer checkpoint", async () => {
  const name = "rollout-2026-07-25T00-00-00-newer-writer.jsonl";
  const { root, sessions } = await corpus({
    [name]: [
      sessionMeta("session-newer-writer"),
      turnContext("2026-07-25T00:00:00.000Z", "gpt-5.6-sol"),
      tokenCount("2026-07-25T00:00:01.000Z", usage(100, 10), usage(100, 10)),
    ],
  });
  const indexFile = join(root, "index.sqlite");
  const stageFile = `${indexFile}.incremental-checkpoint`;
  const options = {
    codexHome: root,
    indexFile,
    secretFile: join(root, "salt"),
    contractVersion: CONTRACT,
  };
  function setMinimumWriter(version) {
    const database = new DatabaseSync(stageFile);
    try {
      database.prepare(
        "UPDATE meta SET value = ? WHERE key = 'compatibility_minimum_writer_user_version'",
      ).run(String(version));
    } finally {
      database.close();
    }
  }
  try {
    await build(root);
    await appendFile(join(sessions, name),
      `${tokenCountTotalOnly("2026-07-25T00:00:02.000Z", usage(150, 15))}
`);
    const controller = new AbortController();
    await assert.rejects(ingestLocalUnifiedIndexIncrement({
      ...options,
      signal: controller.signal,
      onProgress: () => controller.abort(),
    }), { code: "local_unified_index_aborted" });
    setMinimumWriter(LOCAL_UNIFIED_INDEX_USER_VERSION + 1);
    const future = await readFile(stageFile);
    const otherContract = { ...options, contractVersion: "other-contract" };
    const rebuilt = await ingestLocalUnifiedIndexIncrement(otherContract);
    assert.equal(rebuilt.rebuildReason, "contract_changed");
    assert.deepEqual(await readFile(stageFile), future);
    assert.equal((await ingestLocalUnifiedIndexIncrement(otherContract)).unchanged, true);
    assert.deepEqual(await readFile(stageFile), future);

    setMinimumWriter(LOCAL_UNIFIED_INDEX_MINIMUM_WRITER_USER_VERSION);
    assert.equal((await ingestLocalUnifiedIndexIncrement(otherContract)).unchanged, true);
    await assert.rejects(stat(stageFile), { code: "ENOENT" });
  } finally {
    await rm(root, { recursive: true });
  }
});

test("newer-writer hot rollback journal is probed without changing the checkpoint", async () => {
  const name = "rollout-2026-07-25T00-00-00-newer-hot-writer.jsonl";
  const { root, sessions } = await corpus({
    [name]: [
      sessionMeta("session-newer-hot-writer"),
      turnContext("2026-07-25T00:00:00.000Z", "gpt-5.6-sol"),
      tokenCount("2026-07-25T00:00:01.000Z", usage(100, 10), usage(100, 10)),
    ],
  });
  const indexFile = join(root, "index.sqlite");
  const stageFile = `${indexFile}.incremental-checkpoint`;
  const journalFile = stageFile + "-journal";
  const attemptToken = "9".repeat(32);
  const probeFile = localUnifiedIndexStageFile(indexFile, "incremental", attemptToken);
  try {
    await build(root);
    await appendFile(join(sessions, name),
      `${tokenCountTotalOnly("2026-07-25T00:00:02.000Z", usage(150, 15))}
`);
    await copyFile(indexFile, stageFile);
    const writer = spawnSync(process.execPath, ["--input-type=module", "-e", `
      import { DatabaseSync } from "node:sqlite";
      const db = new DatabaseSync(process.argv[1]);
      db.exec(\`
        PRAGMA journal_mode=DELETE;
        PRAGMA synchronous=FULL;
        UPDATE meta SET value = '${LOCAL_UNIFIED_INDEX_USER_VERSION + 1}'
          WHERE key = 'compatibility_minimum_writer_user_version';
        CREATE TABLE future_fixture (payload BLOB NOT NULL);
        WITH RECURSIVE fill(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM fill WHERE n<64)
          INSERT INTO future_fixture SELECT zeroblob(8192) FROM fill;
        PRAGMA cache_size=1;
        PRAGMA cache_spill=ON;
        BEGIN IMMEDIATE;
        UPDATE future_fixture SET payload=randomblob(8192);
      \`);
      process.kill(process.pid, "SIGKILL");
    `, stageFile], { encoding: "utf8" });
    assert.equal(writer.signal, "SIGKILL", writer.stderr);
    const liveBefore = await readFile(indexFile);
    const mainBefore = await readFile(stageFile);
    const journalBefore = await readFile(journalFile);
    const hot = new DatabaseSync(stageFile, { readOnly: true });
    try {
      assert.throws(() => hot.prepare("PRAGMA application_id").get(), { errcode: 776 });
    } finally {
      hot.close();
    }
    const orphan = probeFile + "-journal";
    const orphanBytes = Buffer.from("unrelated probe fixture");
    await writeFile(orphan, orphanBytes, { mode: 0o600 });
    await assert.rejects(ingestLocalUnifiedIndexIncrement({
      codexHome: root,
      indexFile,
      secretFile: join(root, "salt"),
      contractVersion: CONTRACT,
      attemptToken,
    }), { code: "local_unified_index_attempt_stage_exists" });
    assert.deepEqual(await readFile(orphan), orphanBytes);
    assert.deepEqual(await readFile(stageFile), mainBefore);
    assert.deepEqual(await readFile(journalFile), journalBefore);
    await rm(orphan);
    await assert.rejects(ingestLocalUnifiedIndexIncrement({
      codexHome: root,
      indexFile,
      secretFile: join(root, "salt"),
      contractVersion: CONTRACT,
      attemptToken,
    }), { code: "local_unified_index_schema_newer" });
    assert.deepEqual(await readFile(stageFile), mainBefore);
    assert.deepEqual(await readFile(journalFile), journalBefore);
    assert.deepEqual(await readFile(indexFile), liveBefore);
    await assert.rejects(stat(probeFile), { code: "ENOENT" });
    await assert.rejects(stat(probeFile + "-journal"), { code: "ENOENT" });
  } finally {
    await rm(root, { recursive: true });
  }
});

test("cancellation rolls back all writes in an unfinished lineage group", async () => {
  const parent = "rollout-2026-07-25T00-00-00-parent.jsonl";
  const child = "rollout-2026-07-25T01-00-00-child.jsonl";
  const { root, sessions } = await corpus({
    [parent]: [
      sessionMeta("session-parent"),
      turnContext("2026-07-25T00:00:00.000Z", "gpt-5.6-sol"),
      tokenCount("2026-07-25T00:00:01.000Z", usage(100, 10), usage(100, 10)),
    ],
  });
  const indexFile = join(root, "index.sqlite");
  const options = {
    codexHome: root,
    indexFile,
    secretFile: join(root, "salt"),
    contractVersion: CONTRACT,
    commitRows: 1,
  };
  try {
    const built = await build(root);
    await appendFile(join(sessions, parent),
      `${tokenCountTotalOnly("2026-07-25T00:00:02.000Z", usage(150, 15))}\n`);
    await writeFile(join(sessions, child), [
      sessionMeta("session-child", { parentId: "session-parent", threadSource: "subagent" }),
      turnContext("2026-07-25T01:00:00.000Z", "gpt-5.6-sol"),
      tokenCount("2026-07-25T01:00:01.000Z", usage(50, 5), usage(50, 5)),
      "",
    ].join("\n"));
    const controller = new AbortController();
    await assert.rejects(ingestLocalUnifiedIndexIncrement({
      ...options,
      signal: controller.signal,
      onProgress: ({ sourcesScanned }) => {
        if (sourcesScanned === 1) controller.abort();
      },
    }), { code: "local_unified_index_aborted" });

    const checkpoint = openLocalUnifiedIndex(`${indexFile}.incremental-checkpoint`, {
      readOnly: true,
    });
    try {
      assert.equal(checkpoint.prepare("SELECT COUNT(*) AS n FROM usage_event").get().n,
        built.usageEvents);
      assert.equal(checkpoint.prepare(`
        SELECT COUNT(*) AS n FROM generation_source gs
        JOIN index_generation g ON g.id = gs.generation_id
        WHERE g.status = 'in_progress'
      `).get().n, 0);
    } finally {
      checkpoint.close();
    }
    const resumed = await ingestLocalUnifiedIndexIncrement(options);
    assert.equal(resumed.sourcesScanned, 2);
    assert.equal(resumed.generation.status, "complete");
    assert.equal(resumed.totalUsageEvents, built.usageEvents + 2);
  } finally {
    await rm(root, { recursive: true });
  }
});

test("a fork created after its parent was indexed still suppresses replay", async () => {
  // The parent is indexed in one pass, alone: nothing references it yet, so
  // no snapshot set was collected for it. The fork appears later and replays
  // the parent's history WITH its turn_context, which disarms rule 2 — only
  // the ancestor set (rule 1) can tell the replay from real spend. The
  // incremental pass must therefore re-scan the parent once to make its set
  // durable before scanning the fork.
  const { root, sessions } = await corpus({
    "rollout-2026-07-25T00-00-00-parent.jsonl": [
      sessionMeta("session-parent"),
      turnContext("2026-07-25T00:00:00.000Z", "gpt-5.6-terra"),
      tokenCount("2026-07-25T00:00:01.000Z", usage(100, 10), usage(100, 10)),
      tokenCount("2026-07-25T00:00:02.000Z", usage(300, 30), usage(200, 20)),
    ],
  });
  const ingest = () => ingestLocalUnifiedIndexIncrement({
    codexHome: root,
    indexFile: join(root, "index.sqlite"),
    secretFile: join(root, "salt"),
    contractVersion: CONTRACT,
  });
  try {
    const first = await ingest();
    assert.equal(first.insertedUsageEvents, 2);

    await writeFile(join(sessions, "rollout-2026-07-25T01-00-00-child.jsonl"), `${[
      sessionMeta("session-child", { parentId: "session-parent", threadSource: "subagent" }),
      turnContext("2026-07-25T01:00:00.000Z", "gpt-5.6-terra"),
      tokenCount("2026-07-25T01:00:01.000Z", usage(100, 10), usage(100, 10)),
      tokenCount("2026-07-25T01:00:02.000Z", usage(300, 30), usage(200, 20)),
      tokenCount("2026-07-25T01:00:03.000Z", usage(400, 50), usage(100, 20)),
    ].join("\n")}\n`);
    const second = await ingest();
    // The parent was re-scanned once to build its durable set; its rows are
    // re-inserted into ON CONFLICT DO NOTHING, so nothing double-counts.
    assert.equal(second.sourcesRescanned, 2);
    assert.equal(second.forkReplayEventsSkipped, 2);
    assert.equal(second.insertedUsageEvents, 1);
    assert.equal(second.totalUsageEvents, 3);

    // A SECOND fork of the same parent, in a later pass. The parent's set is
    // durable now, so the parent is NOT re-scanned: suppression must come
    // from the persisted lineage_snapshot table alone.
    await writeFile(join(sessions, "rollout-2026-07-25T02-00-00-second.jsonl"), `${[
      sessionMeta("session-second", { parentId: "session-parent", threadSource: "subagent" }),
      turnContext("2026-07-25T02:00:00.000Z", "gpt-5.6-terra"),
      tokenCount("2026-07-25T02:00:01.000Z", usage(100, 10), usage(100, 10)),
      tokenCount("2026-07-25T02:00:02.000Z", usage(300, 30), usage(200, 20)),
      tokenCount("2026-07-25T02:00:03.000Z", usage(500, 70), usage(200, 40)),
    ].join("\n")}\n`);
    const third = await ingest();
    assert.equal(third.sourcesRescanned, 1, "only the new fork is scanned");
    assert.equal(third.forkReplayEventsSkipped, 2);
    assert.ok(third.lineageSnapshotLookups > 0, "membership came from the persisted set");
    assert.equal(third.insertedUsageEvents, 1);
    assert.equal(third.totalUsageEvents, 4);

    const database = openLocalUnifiedIndex(join(root, "index.sqlite"), { readOnly: true });
    try {
      const totals = database.prepare(
        "SELECT SUM(tokens_in_uncached) AS iu, SUM(tokens_out_text) AS ot FROM usage_event",
      ).get();
      // Parent 300/30 + child's own 100/20 + second fork's own 200/40.
      assert.equal(Number(totals.iu), 600);
      assert.equal(Number(totals.ot), 90);
    } finally {
      database.close();
    }
  } finally {
    await rm(root, { recursive: true });
  }
});

test("a version-1 index can be opened through the additive v12 schema migration", async () => {
  const { root } = await corpus({
    "rollout-2026-07-25T00-00-00-aaaa.jsonl": [
      sessionMeta("session-a"),
      turnContext("2026-07-25T00:00:00.000Z", "gpt-5.6-sol"),
      tokenCount("2026-07-25T00:00:01.000Z", usage(100, 10), usage(100, 10)),
    ],
  });
  try {
    await build(root);
    // Regress the file to version 1: drop the widened tables, stamp the old
    // user_version. This is byte-equivalent to an index produced before the
    // 2026-08-07 widenings.
    {
      const { DatabaseSync } = await import("node:sqlite");
      const raw = new DatabaseSync(join(root, "index.sqlite"));
      raw.exec(`
        DROP TABLE source_boundary_state;
        DROP TABLE source_cursor;
        DROP TABLE lineage_snapshot;
        DROP TABLE session_identity;
        DROP TABLE usage_event_boundary;
        DROP INDEX usage_event_replay_order;
        DROP INDEX usage_event_source_predecessor;
        DROP INDEX usage_event_session_predecessor;
        UPDATE usage_event SET source_id = NULL, source_offset = NULL;
        ALTER TABLE usage_event DROP COLUMN source_offset;
        ALTER TABLE usage_event DROP COLUMN source_id;
        DROP TABLE source_dimension;
        INSERT INTO meta(key, value) VALUES ('schema_version', 'local-unified-index-v1')
          ON CONFLICT(key) DO UPDATE SET value = excluded.value;
        PRAGMA user_version=1;
      `);
      raw.close();
    }
    // Read-only: accepted as-is. Rows must survive.
    const readOnly = openLocalUnifiedIndex(join(root, "index.sqlite"), { readOnly: true });
    assert.equal(
      Number(readOnly.prepare("SELECT COUNT(*) AS c FROM usage_event").get().c),
      1,
    );
    readOnly.close();
    // Writable: migrated in place. The widened tables exist again and the
    // indexed rows are untouched.
    const writable = openLocalUnifiedIndex(join(root, "index.sqlite"), { readOnly: false });
    assert.equal(
      Number(writable.prepare("PRAGMA user_version").get().user_version),
      LOCAL_UNIFIED_INDEX_USER_VERSION,
    );
    assert.equal(
      Number(writable.prepare("SELECT COUNT(*) AS c FROM usage_event").get().c),
      1,
    );
    writable.prepare("SELECT COUNT(*) AS c FROM source_cursor").get();
    writable.prepare("SELECT COUNT(*) AS c FROM usage_event_boundary").get();
    writable.prepare("SELECT COUNT(*) AS c FROM source_dimension").get();
    assert.ok(writable.prepare("PRAGMA table_info(usage_event)").all()
      .some((column) => column.name === "source_offset"));
    writable.prepare("SELECT COUNT(*) AS c FROM source_boundary_state").get();
    writable.prepare("SELECT COUNT(*) AS c FROM generation_issue").get();
    writable.prepare("SELECT COUNT(*) AS c FROM generation_issue_group").get();
    writable.close();
  } finally {
    await rm(root, { recursive: true });
  }
});

test("the schema-8 index shipped by v0.1.16 migrates transactionally to v12", async () => {
  const { root } = await corpus({
    "rollout-2026-07-25T00-00-00-v016-schema8.jsonl": [
      sessionMeta("session-v016-schema8"),
      turnContext("2026-07-25T00:00:00.000Z", "gpt-5.6-sol"),
      tokenCount("2026-07-25T00:00:01.000Z", usage(100, 10), usage(100, 10)),
    ],
  });
  const indexFile = join(root, "index.sqlite");
  try {
    await build(root);
    const { DatabaseSync } = await import("node:sqlite");
    const shipped = new DatabaseSync(indexFile);
    const before = Number(shipped.prepare(
      "SELECT COUNT(*) AS count FROM usage_event",
    ).get().count);
    // Recreate the exact schema widenings that were absent from the tagged
    // v0.1.16 source: schema 8 had no compatibility metadata, generation
    // issue tables, skipped-source attestation, physical cursor identity, or
    // the three malformed-record diagnostic codes.
    shipped.exec(`
      BEGIN IMMEDIATE;
      DROP TABLE generation_issue_group;
      DROP TABLE generation_issue;
      ALTER TABLE index_generation DROP COLUMN skipped_thread_count;
      ALTER TABLE index_generation DROP COLUMN skipped_source_bytes;
      ALTER TABLE index_generation DROP COLUMN skipped_source_count;
      ALTER TABLE source_cursor DROP COLUMN quarantine_code;
      ALTER TABLE source_cursor DROP COLUMN source_state_token;
      ALTER TABLE source_cursor DROP COLUMN source_identity_token;
      ALTER TABLE source_cursor DROP COLUMN source_ctime_ms;
      ALTER TABLE source_cursor DROP COLUMN source_birthtime_ms;
      ALTER TABLE source_cursor DROP COLUMN source_ino;
      ALTER TABLE source_cursor DROP COLUMN source_dev;
      ALTER TABLE source_diagnostic RENAME TO source_diagnostic_v10;
      CREATE TABLE source_diagnostic(
        generation_id INTEGER NOT NULL REFERENCES index_generation ON DELETE CASCADE,
        source_local BLOB NOT NULL CHECK(length(source_local) = 32),
        code TEXT NOT NULL CHECK(code IN (
          'relevantLines', 'malformedLines', 'malformedTimestamps',
          'partialLines', 'salvagedRecords', 'turnContexts', 'tokenCounts',
          'forkReplayEventsSkipped', 'unattributedForkReplayEventsSkipped',
          'cumulativeCounterRegressions', 'tierEvents', 'modelSeededFromLineage',
          'tierSeededFromLineage', 'modelMissing', 'oversizedLines',
          'contradictedLeadingSnapshotsSkipped', 'toolRecords', 'toolEvents',
          'toolRecordsSkipped', 'toolSourceHistoryUnavailable')),
        count INTEGER NOT NULL CHECK(count >= 0),
        PRIMARY KEY(generation_id, source_local, code)) STRICT, WITHOUT ROWID;
      INSERT INTO source_diagnostic(generation_id, source_local, code, count)
        SELECT generation_id, source_local, code, count
        FROM source_diagnostic_v10
        WHERE code NOT IN (
          'malformedAccountingRecords',
          'malformedUsageRecords',
          'malformedRateLimitRecords');
      DROP TABLE source_diagnostic_v10;
      UPDATE parser_version
        SET parser_version = 'unified-rollout-typed-v8';
      DELETE FROM meta WHERE key LIKE 'compatibility_%';
      PRAGMA user_version=8;
      COMMIT;
    `);
    assert.equal(
      Number(shipped.prepare("PRAGMA user_version").get().user_version),
      8,
    );
    assert.equal(shipped.prepare(
      "SELECT value FROM meta WHERE key = 'schema_version'",
    ).get().value, "local-unified-index-v2");
    assert.deepEqual(shipped.prepare(
      "SELECT parser_version FROM parser_version ORDER BY id",
    ).all().map((row) => row.parser_version), ["unified-rollout-typed-v8"]);
    assert.equal(Number(shipped.prepare(`
      SELECT COUNT(*) AS count FROM meta WHERE key LIKE 'compatibility_%'
    `).get().count), 0);
    assert.equal(shipped.prepare(
      "SELECT name FROM sqlite_master WHERE name = 'generation_issue'",
    ).get(), undefined);
    assert.equal(shipped.prepare(
      "SELECT sql FROM sqlite_master WHERE name = 'source_diagnostic'",
    ).get().sql.includes("malformedAccountingRecords"), false);
    shipped.close();

    const migrated = openLocalUnifiedIndex(indexFile, { readOnly: false });
    try {
      assert.equal(
        Number(migrated.prepare("PRAGMA user_version").get().user_version),
        LOCAL_UNIFIED_INDEX_USER_VERSION,
      );
      assert.equal(Number(migrated.prepare(
        "SELECT COUNT(*) AS count FROM usage_event",
      ).get().count), before);
      const generationColumns = new Set(migrated.prepare(
        "PRAGMA table_info(index_generation)",
      ).all().map((column) => column.name));
      for (const column of [
        "skipped_source_count",
        "skipped_source_bytes",
        "skipped_thread_count",
      ]) {
        assert.ok(generationColumns.has(column), `migration restored ${column}`);
      }
      const cursorColumns = new Set(migrated.prepare(
        "PRAGMA table_info(source_cursor)",
      ).all().map((column) => column.name));
      for (const column of [
        "source_dev",
        "source_ino",
        "source_birthtime_ms",
        "source_ctime_ms",
        "source_identity_token",
        "source_state_token",
        "quarantine_code",
      ]) {
        assert.ok(cursorColumns.has(column), `migration restored ${column}`);
      }
      migrated.prepare("SELECT COUNT(*) AS count FROM generation_issue").get();
      migrated.prepare(
        "SELECT COUNT(*) AS count FROM generation_issue_group",
      ).get();
      assert.equal(migrated.prepare(
        "SELECT sql FROM sqlite_master WHERE name = 'source_diagnostic'",
      ).get().sql.includes("malformedAccountingRecords"), true);
      const compatibility = Object.fromEntries(migrated.prepare(`
        SELECT key, value FROM meta WHERE key LIKE 'compatibility_%'
      `).all().map((row) => [row.key, row.value]));
      assert.deepEqual(compatibility, {
        compatibility_format_user_version: String(LOCAL_UNIFIED_INDEX_USER_VERSION),
        compatibility_minimum_reader_user_version:
          String(LOCAL_UNIFIED_INDEX_MINIMUM_READER_USER_VERSION),
        compatibility_minimum_writer_user_version:
          String(LOCAL_UNIFIED_INDEX_MINIMUM_WRITER_USER_VERSION),
      });
    } finally {
      migrated.close();
    }
  } finally {
    await rm(root, { recursive: true });
  }
});

test("a version-9 index migrates transactionally to v12 with compatibility metadata", async () => {
  const { root } = await corpus({
    "rollout-2026-07-25T00-00-00-v9.jsonl": [
      sessionMeta("session-v9"),
      turnContext("2026-07-25T00:00:00.000Z", "gpt-5.6-sol"),
      tokenCount("2026-07-25T00:00:01.000Z", usage(100, 10), usage(100, 10)),
    ],
  });
  const indexFile = join(root, "index.sqlite");
  try {
    await build(root);
    const { DatabaseSync } = await import("node:sqlite");
    const old = new DatabaseSync(indexFile);
    const before = Number(old.prepare(
      "SELECT COUNT(*) AS count FROM usage_event",
    ).get().count);
    old.exec(`
      BEGIN IMMEDIATE;
      ALTER TABLE source_cursor DROP COLUMN quarantine_code;
      ALTER TABLE source_cursor DROP COLUMN source_state_token;
      ALTER TABLE source_cursor DROP COLUMN source_identity_token;
      ALTER TABLE source_cursor DROP COLUMN source_ctime_ms;
      ALTER TABLE source_cursor DROP COLUMN source_birthtime_ms;
      ALTER TABLE source_cursor DROP COLUMN source_ino;
      ALTER TABLE source_cursor DROP COLUMN source_dev;
      DELETE FROM meta WHERE key LIKE 'compatibility_%';
      PRAGMA user_version=9;
      COMMIT;
    `);
    old.close();

    const migrated = openLocalUnifiedIndex(indexFile, { readOnly: false });
    try {
      assert.equal(
        Number(migrated.prepare("PRAGMA user_version").get().user_version),
        LOCAL_UNIFIED_INDEX_USER_VERSION,
      );
      assert.equal(Number(migrated.prepare(
        "SELECT COUNT(*) AS count FROM usage_event",
      ).get().count), before);
      const cursorColumns = new Set(migrated.prepare(
        "PRAGMA table_info(source_cursor)",
      ).all().map((column) => column.name));
      for (const column of [
        "source_dev",
        "source_ino",
        "source_birthtime_ms",
        "source_ctime_ms",
        "source_identity_token",
        "source_state_token",
        "quarantine_code",
      ]) {
        assert.ok(cursorColumns.has(column), `migration restored ${column}`);
      }
      const compatibility = Object.fromEntries(migrated.prepare(`
        SELECT key, value FROM meta WHERE key LIKE 'compatibility_%'
      `).all().map((row) => [row.key, row.value]));
      assert.deepEqual(compatibility, {
        compatibility_format_user_version: String(LOCAL_UNIFIED_INDEX_USER_VERSION),
        compatibility_minimum_reader_user_version:
          String(LOCAL_UNIFIED_INDEX_MINIMUM_READER_USER_VERSION),
        compatibility_minimum_writer_user_version:
          String(LOCAL_UNIFIED_INDEX_MINIMUM_WRITER_USER_VERSION),
      });
    } finally {
      migrated.close();
    }
  } finally {
    await rm(root, { recursive: true });
  }
});

test("normal ingest cold-rebuilds recognized v8 and v9 indexes atomically into v12", async (t) => {
  for (const userVersion of [8, 9]) {
    await t.test(`physical schema ${userVersion}`, async () => {
      const { root } = await corpus({
        [`rollout-2026-07-25T00-00-00-v${userVersion}-cold.jsonl`]: [
          sessionMeta(`session-v${userVersion}-cold`),
          turnContext("2026-07-25T00:00:00.000Z", "gpt-5.6-sol"),
          tokenCount(
            "2026-07-25T00:00:01.000Z",
            usage(100, 10),
            usage(100, 10),
            { usedPercent: 12 },
          ),
        ],
      });
      const indexFile = join(root, "index.sqlite");
      const attemptToken = String(userVersion).repeat(32);
      const stageFile = localUnifiedIndexStageFile(
        indexFile,
        "building",
        attemptToken,
      );
      try {
        await build(root);
        const { DatabaseSync } = await import("node:sqlite");
        const legacy = new DatabaseSync(indexFile);
        legacy.exec(`
          BEGIN IMMEDIATE;
          DROP INDEX usage_event_source;
          DROP INDEX usage_event_quota_observation;
          ALTER TABLE source_cursor DROP COLUMN quarantine_code;
          ALTER TABLE source_cursor DROP COLUMN source_state_token;
          ALTER TABLE source_cursor DROP COLUMN source_identity_token;
          ALTER TABLE source_cursor DROP COLUMN source_ctime_ms;
          ALTER TABLE source_cursor DROP COLUMN source_birthtime_ms;
          ALTER TABLE source_cursor DROP COLUMN source_ino;
          ALTER TABLE source_cursor DROP COLUMN source_dev;
          DELETE FROM meta WHERE key LIKE 'compatibility_%';
          PRAGMA user_version=9;
          COMMIT;
        `);
        if (userVersion === 8) {
          // Schema 8, as shipped by v0.1.16, also predates skipped-source
          // attestation, issue tables and the widened diagnostic vocabulary.
          legacy.exec(`
            BEGIN IMMEDIATE;
            DROP TABLE generation_issue_group;
            DROP TABLE generation_issue;
            ALTER TABLE index_generation DROP COLUMN skipped_thread_count;
            ALTER TABLE index_generation DROP COLUMN skipped_source_bytes;
            ALTER TABLE index_generation DROP COLUMN skipped_source_count;
            ALTER TABLE source_diagnostic RENAME TO source_diagnostic_v11;
            CREATE TABLE source_diagnostic(
              generation_id INTEGER NOT NULL
                REFERENCES index_generation ON DELETE CASCADE,
              source_local BLOB NOT NULL CHECK(length(source_local) = 32),
              code TEXT NOT NULL CHECK(code IN (
                'relevantLines', 'malformedLines', 'malformedTimestamps',
                'partialLines', 'salvagedRecords', 'turnContexts', 'tokenCounts',
                'forkReplayEventsSkipped', 'unattributedForkReplayEventsSkipped',
                'cumulativeCounterRegressions', 'tierEvents',
                'modelSeededFromLineage', 'tierSeededFromLineage',
                'modelMissing', 'oversizedLines',
                'contradictedLeadingSnapshotsSkipped', 'toolRecords',
                'toolEvents', 'toolRecordsSkipped',
                'toolSourceHistoryUnavailable')),
              count INTEGER NOT NULL CHECK(count >= 0),
              PRIMARY KEY(generation_id, source_local, code)
            ) STRICT, WITHOUT ROWID;
            INSERT INTO source_diagnostic(
              generation_id, source_local, code, count)
              SELECT generation_id, source_local, code, count
              FROM source_diagnostic_v11
              WHERE code NOT IN (
                'malformedAccountingRecords',
                'malformedUsageRecords',
                'malformedRateLimitRecords');
            DROP TABLE source_diagnostic_v11;
            UPDATE parser_version
              SET parser_version = 'unified-rollout-typed-v8';
            PRAGMA user_version=8;
            COMMIT;
          `);
        }
        assert.equal(Number(legacy.prepare(
          "PRAGMA user_version",
        ).get().user_version), userVersion);
        assert.equal(legacy.prepare(
          "SELECT value FROM meta WHERE key = 'schema_version'",
        ).get().value, "local-unified-index-v2");
        assert.deepEqual(secondaryIndexNames(legacy), [
          ...SECONDARY_INDEX_NAMES,
        ].filter((name) => ![
          "usage_event_source",
          "usage_event_quota_observation",
        ].includes(name)).sort());
        legacy.close();
        const publishedBefore = await readFile(indexFile);
        let progressCalls = 0;

        const rebuilt = await ingestLocalUnifiedIndexIncrement({
          codexHome: root,
          indexFile,
          secretFile: join(root, "salt"),
          contractVersion: CONTRACT,
          attemptToken,
          onProgress: async () => {
            progressCalls += 1;
            assert.deepEqual(
              await readFile(indexFile),
              publishedBefore,
              "the legacy live index remains untouched while its replacement builds",
            );
          },
        });

        assert.ok(progressCalls > 0);
        assert.equal(rebuilt.status, "ingested");
        assert.equal(rebuilt.rebuilt, true);
        assert.equal(rebuilt.rebuildReason, "source_identity_changed");
        assert.equal(rebuilt.sourcesRescanned, 1);
        assert.equal(rebuilt.totalUsageEvents, 1);
        assert.equal(rebuilt.generation.status, "complete");
        await assert.rejects(() => stat(stageFile), { code: "ENOENT" });

        const current = openLocalUnifiedIndex(indexFile, { readOnly: true });
        try {
          assert.equal(Number(current.prepare(
            "PRAGMA user_version",
          ).get().user_version), LOCAL_UNIFIED_INDEX_USER_VERSION);
          assert.deepEqual(
            secondaryIndexNames(current),
            [...SECONDARY_INDEX_NAMES].sort(),
          );
          assert.equal(Number(current.prepare(
            "SELECT COUNT(*) AS count FROM usage_event",
          ).get().count), 1);
        } finally {
          current.close();
        }
      } finally {
        await rm(root, { recursive: true });
      }
    });
  }
});

test("a version-10 index migrates transactionally to v12 with cleanup indexes", async () => {
  const { root } = await corpus({
    "rollout-2026-07-25T00-00-00-v10-transition.jsonl": [
      sessionMeta("session-v10-transition"),
      turnContext("2026-07-25T00:00:00.000Z", "gpt-5.6-sol"),
      tokenCount("2026-07-25T00:00:01.000Z", usage(100, 10), usage(100, 10)),
    ],
  });
  const indexFile = join(root, "index.sqlite");
  try {
    await build(root);
    const { DatabaseSync } = await import("node:sqlite");
    const old = new DatabaseSync(indexFile);
    const before = Number(old.prepare(
      "SELECT COUNT(*) AS count FROM usage_event",
    ).get().count);
    old.exec(`
      BEGIN IMMEDIATE;
      DROP INDEX usage_event_source;
      DROP INDEX usage_event_quota_observation;
      UPDATE meta SET value = '10'
      WHERE key IN (
        'compatibility_format_user_version',
        'compatibility_minimum_reader_user_version',
        'compatibility_minimum_writer_user_version');
      PRAGMA user_version=10;
      COMMIT;
    `);
    assert.equal(Number(old.prepare(
      "PRAGMA user_version",
    ).get().user_version), 10);
    assert.deepEqual(secondaryIndexNames(old), [
      ...SECONDARY_INDEX_NAMES,
    ].filter((name) => ![
      "usage_event_source",
      "usage_event_quota_observation",
    ].includes(name)).sort());
    old.close();

    const writable = openLocalUnifiedIndex(indexFile, { readOnly: false });
    try {
      assert.equal(Number(writable.prepare(
        "PRAGMA user_version",
      ).get().user_version), LOCAL_UNIFIED_INDEX_USER_VERSION);
      assert.equal(Number(writable.prepare(
        "SELECT COUNT(*) AS count FROM usage_event",
      ).get().count), before);
      assert.deepEqual(
        secondaryIndexNames(writable),
        [...SECONDARY_INDEX_NAMES].sort(),
      );
      assert.deepEqual(Object.fromEntries(writable.prepare(`
        SELECT key, value FROM meta WHERE key LIKE 'compatibility_%'
      `).all().map((row) => [row.key, row.value])), {
        compatibility_format_user_version: String(LOCAL_UNIFIED_INDEX_USER_VERSION),
        compatibility_minimum_reader_user_version: String(LOCAL_UNIFIED_INDEX_MINIMUM_READER_USER_VERSION),
        compatibility_minimum_writer_user_version: String(LOCAL_UNIFIED_INDEX_MINIMUM_WRITER_USER_VERSION),
      });
    } finally {
      writable.close();
    }
  } finally {
    await rm(root, { recursive: true });
  }
});

test("unchanged v10 ingest migrates its staged copy without a cold rebuild", async () => {
  const { root } = await corpus({
    "rollout-2026-07-25T00-00-00-v10-staged-migration.jsonl": [
      sessionMeta("11111111-1111-4111-8111-111111111111"),
      turnContext("2026-07-25T00:00:00.000Z", "gpt-5.6-sol"),
      tokenCount(
        "2026-07-25T00:00:01.000Z",
        usage(100, 10),
        usage(100, 10),
        { usedPercent: 12 },
      ),
    ],
  });
  const indexFile = join(root, "index.sqlite");
  try {
    await build(root);
    const { DatabaseSync } = await import("node:sqlite");
    const old = new DatabaseSync(indexFile);
    old.exec(`
      BEGIN IMMEDIATE;
      DROP INDEX usage_event_source;
      DROP INDEX usage_event_quota_observation;
      UPDATE meta SET value = '10'
      WHERE key IN (
        'compatibility_format_user_version',
        'compatibility_minimum_reader_user_version',
        'compatibility_minimum_writer_user_version');
      PRAGMA user_version=10;
      COMMIT;
    `);
    old.close();

    const migrated = await ingestLocalUnifiedIndexIncrement({
      codexHome: root,
      indexFile,
      secretFile: join(root, "salt"),
      contractVersion: CONTRACT,
    });
    assert.equal(migrated.rebuilt, undefined);
    assert.equal(migrated.rebuildReason, undefined);
    assert.equal(migrated.sourcesScanned, 0);
    assert.equal(migrated.sourcesSkipped, 1);
    assert.equal(migrated.totalUsageEvents, 1);
    assert.equal(migrated.generation.status, "complete");

    const database = openLocalUnifiedIndex(indexFile, { readOnly: true });
    try {
      assert.equal(Number(database.prepare(
        "PRAGMA user_version",
      ).get().user_version), LOCAL_UNIFIED_INDEX_USER_VERSION);
      assert.deepEqual(
        secondaryIndexNames(database),
        [...SECONDARY_INDEX_NAMES].sort(),
      );
      assert.equal(Number(database.prepare(
        "SELECT COUNT(*) AS count FROM usage_event",
      ).get().count), 1);
    } finally {
      database.close();
    }
  } finally {
    await rm(root, { recursive: true });
  }
});

test("a failed staged v10 migration leaves the live index byte-identical", async () => {
  const { root } = await corpus({
    "rollout-2026-07-25T00-00-00-v10-stage-failure.jsonl": [
      sessionMeta("11111111-1111-4111-8111-111111111111"),
      turnContext("2026-07-25T00:00:00.000Z", "gpt-5.6-sol"),
      tokenCount(
        "2026-07-25T00:00:01.000Z",
        usage(100, 10),
        usage(100, 10),
        { usedPercent: 12 },
      ),
    ],
  });
  const indexFile = join(root, "index.sqlite");
  const attemptToken = "a".repeat(32);
  const stageFile = `${indexFile}.incremental-checkpoint`;
  try {
    await build(root);
    const { DatabaseSync } = await import("node:sqlite");
    const old = new DatabaseSync(indexFile);
    old.exec(`
      BEGIN IMMEDIATE;
      DROP INDEX usage_event_source;
      DROP INDEX usage_event_quota_observation;
      UPDATE meta SET value = '10'
      WHERE key IN (
        'compatibility_format_user_version',
        'compatibility_minimum_reader_user_version',
        'compatibility_minimum_writer_user_version');
      CREATE TRIGGER reject_current_compatibility_stamp
      BEFORE UPDATE OF value ON meta
      WHEN OLD.key = 'compatibility_format_user_version'
        AND NEW.value = '${LOCAL_UNIFIED_INDEX_USER_VERSION}'
      BEGIN
        SELECT RAISE(ABORT, 'fixture rejects current compatibility stamp');
      END;
      PRAGMA user_version=10;
      COMMIT;
    `);
    assert.equal(Number(old.prepare(
      "PRAGMA user_version",
    ).get().user_version), 10);
    assert.deepEqual(secondaryIndexNames(old), [
      ...SECONDARY_INDEX_NAMES,
    ].filter((name) => ![
      "usage_event_source",
      "usage_event_quota_observation",
    ].includes(name)).sort());
    old.close();
    const publishedBefore = await readFile(indexFile);

    await assert.rejects(
      ingestLocalUnifiedIndexIncrement({
        codexHome: root,
        indexFile,
        secretFile: join(root, "salt"),
        contractVersion: CONTRACT,
        attemptToken,
      }),
      (error) => error?.code === "local_unified_index_unavailable",
    );

    assert.deepEqual(await readFile(indexFile), publishedBefore);
    await assert.rejects(() => stat(stageFile), { code: "ENOENT" });
    const retained = new DatabaseSync(indexFile, { readOnly: true });
    try {
      assert.equal(Number(retained.prepare(
        "PRAGMA user_version",
      ).get().user_version), 10);
      assert.deepEqual(secondaryIndexNames(retained), [
        ...SECONDARY_INDEX_NAMES,
      ].filter((name) => ![
        "usage_event_source",
        "usage_event_quota_observation",
      ].includes(name)).sort());
      assert.deepEqual(Object.fromEntries(retained.prepare(`
        SELECT key, value FROM meta WHERE key LIKE 'compatibility_%'
      `).all().map((row) => [row.key, row.value])), {
        compatibility_format_user_version: "10",
        compatibility_minimum_reader_user_version: "10",
        compatibility_minimum_writer_user_version: "10",
      });
    } finally {
      retained.close();
    }
  } finally {
    await rm(root, { recursive: true });
  }
});

test("a failed v9 to v11 migration rolls back its widening and version stamp", async () => {
  const { root } = await corpus({
    "rollout-2026-07-25T00-00-00-v9-rollback.jsonl": [
      sessionMeta("session-v9-rollback"),
      turnContext("2026-07-25T00:00:00.000Z", "gpt-5.6-sol"),
      tokenCount("2026-07-25T00:00:01.000Z", usage(100, 10), usage(100, 10)),
    ],
  });
  const indexFile = join(root, "index.sqlite");
  try {
    await build(root);
    const { DatabaseSync } = await import("node:sqlite");
    const old = new DatabaseSync(indexFile);
    old.exec(`
      BEGIN IMMEDIATE;
      ALTER TABLE source_cursor DROP COLUMN quarantine_code;
      DELETE FROM meta WHERE key LIKE 'compatibility_%';
      CREATE TRIGGER reject_compatibility_stamp
      BEFORE INSERT ON meta
      WHEN NEW.key = 'compatibility_format_user_version'
      BEGIN
        SELECT RAISE(ABORT, 'fixture rejects compatibility stamp');
      END;
      PRAGMA user_version=9;
      COMMIT;
    `);
    const before = Number(old.prepare(
      "SELECT COUNT(*) AS count FROM usage_event",
    ).get().count);
    old.close();

    assert.throws(
      () => openLocalUnifiedIndex(indexFile, { readOnly: false }),
      (error) => error?.code === "local_unified_index_unavailable",
    );

    const retained = new DatabaseSync(indexFile, { readOnly: true });
    try {
      assert.equal(Number(
        retained.prepare("PRAGMA user_version").get().user_version,
      ), 9);
      assert.equal(Number(retained.prepare(
        "SELECT COUNT(*) AS count FROM usage_event",
      ).get().count), before);
      assert.ok(!retained.prepare("PRAGMA table_info(source_cursor)").all()
        .some((column) => column.name === "quarantine_code"));
      assert.equal(Number(retained.prepare(`
        SELECT COUNT(*) AS count FROM meta WHERE key LIKE 'compatibility_%'
      `).get().count), 0);
    } finally {
      retained.close();
    }
  } finally {
    await rm(root, { recursive: true });
  }
});

test("writable opens refuse unrelated SQLite files byte-for-byte", async (t) => {
  for (const fixture of ["foreign-application", "spoofed-application-id"]) {
    await t.test(fixture, async () => {
      const root = await mkdtemp(join(tmpdir(), `unified-index-unrelated-${fixture}-`));
      const indexFile = join(root, "unrelated.sqlite");
      try {
        const { DatabaseSync } = await import("node:sqlite");
        const unrelated = new DatabaseSync(indexFile);
        unrelated.exec(`
          CREATE TABLE unrelated_record(id INTEGER PRIMARY KEY, value TEXT);
          INSERT INTO unrelated_record(value) VALUES ('must survive');
          PRAGMA user_version=1;
          ${fixture === "spoofed-application-id"
            ? "PRAGMA application_id=0x554d5549;"
            : ""}
        `);
        unrelated.close();
        await chmod(indexFile, 0o600);
        const before = await readFile(indexFile);

        for (const options of [
          { readOnly: false },
          { readOnly: false, create: true },
        ]) {
          assert.throws(
            () => openLocalUnifiedIndex(indexFile, options),
            (error) => error?.code === "local_unified_index_schema_invalid",
          );
          assert.deepEqual(await readFile(indexFile), before);
        }

        const retained = new DatabaseSync(indexFile, { readOnly: true });
        const retainedRows = retained.prepare(
          "SELECT id, value FROM unrelated_record",
        ).all();
        assert.equal(retainedRows.length, 1);
        assert.equal(retainedRows[0].id, 1);
        assert.equal(retainedRows[0].value, "must survive");
        retained.close();
      } finally {
        await rm(root, { recursive: true });
      }
    });
  }
});

test("symlinks to a migratable v9 index are refused without touching the target", async () => {
  const { root } = await corpus({
    "rollout-2026-07-25T00-00-00-symlink-v9.jsonl": [
      sessionMeta("session-symlink-v9"),
      turnContext("2026-07-25T00:00:00.000Z", "gpt-5.6-sol"),
      tokenCount("2026-07-25T00:00:01.000Z", usage(100, 10), usage(100, 10)),
    ],
  });
  const targetFile = join(root, "index.sqlite");
  const linkFile = join(root, "index-via-link.sqlite");
  try {
    await build(root);
    const { DatabaseSync } = await import("node:sqlite");
    const legacy = new DatabaseSync(targetFile);
    legacy.exec(`
      BEGIN IMMEDIATE;
      ALTER TABLE source_cursor DROP COLUMN quarantine_code;
      DELETE FROM meta WHERE key LIKE 'compatibility_%';
      PRAGMA user_version=9;
      COMMIT;
    `);
    legacy.close();
    await symlink(targetFile, linkFile);
    const targetBefore = await readFile(targetFile);

    for (const options of [
      { readOnly: true },
      { readOnly: false },
      { readOnly: false, create: true },
      { readOnly: false, create: true, staging: true },
    ]) {
      assert.throws(
        () => openLocalUnifiedIndex(linkFile, options),
        (error) => error?.code === "local_unified_index_file_invalid",
      );
      assert.deepEqual(await readFile(targetFile), targetBefore);
    }

    const retained = new DatabaseSync(targetFile, { readOnly: true });
    assert.equal(Number(retained.prepare(
      "PRAGMA user_version",
    ).get().user_version), 9);
    assert.equal(retained.prepare("PRAGMA table_info(source_cursor)").all()
      .some((column) => column.name === "quarantine_code"), false);
    retained.close();
  } finally {
    await rm(root, { recursive: true });
  }
});

test("a symlinked parent directory is never traversed for index opens or creation", async () => {
  const { root } = await corpus({
    "rollout-2026-07-25T00-00-00-parent-link.jsonl": [
      sessionMeta("session-parent-link"),
      turnContext("2026-07-25T00:00:00.000Z", "gpt-5.6-sol"),
      tokenCount("2026-07-25T00:00:01.000Z", usage(100, 10), usage(100, 10)),
    ],
  });
  const realParent = join(root, "real-index-parent");
  const linkedParent = join(root, "linked-index-parent");
  const targetFile = join(realParent, "index.sqlite");
  const linkedExistingFile = join(linkedParent, "index.sqlite");
  const linkedNewFile = join(linkedParent, "new.sqlite");
  const realNewFile = join(realParent, "new.sqlite");
  try {
    await mkdir(realParent, { mode: 0o700 });
    await rebuildLocalUnifiedIndex({
      codexHome: root,
      indexFile: targetFile,
      secretFile: join(root, "salt"),
      contractVersion: CONTRACT,
      workerCount: 1,
    });
    await symlink(realParent, linkedParent);
    const targetBefore = await readFile(targetFile);

    for (const options of [
      { readOnly: true },
      { readOnly: false },
      { readOnly: false, create: true },
      { readOnly: false, staging: true },
    ]) {
      assert.throws(
        () => openLocalUnifiedIndex(linkedExistingFile, options),
        (error) => error?.code === "local_unified_index_file_invalid",
      );
      assert.deepEqual(await readFile(targetFile), targetBefore);
    }

    for (const options of [
      { readOnly: false, create: true },
      { readOnly: false, create: true, staging: true },
      {
        readOnly: false,
        create: true,
        staging: true,
        deferSecondaryIndexes: true,
      },
    ]) {
      assert.throws(
        () => openLocalUnifiedIndex(linkedNewFile, options),
        (error) => error?.code === "local_unified_index_file_invalid",
      );
      await assert.rejects(
        lstat(realNewFile),
        (error) => error?.code === "ENOENT",
      );
    }
  } finally {
    await rm(root, { recursive: true });
  }
});

test("the v11 to v14 semantics migration preserves every table and row and fences v11 access", async () => {
  const { root } = await corpus({
    "rollout-2026-07-25T00-00-00-v11-semantics.jsonl": [
      sessionMeta("synthetic-v11-source"),
      turnContext("2026-07-25T00:00:00.000Z", "gpt-5.6-sol"),
      tokenCount("2026-07-25T00:00:01.000Z", usage(100, 10), usage(100, 10), { usedPercent: 12 }),
    ],
  });
  const indexFile = join(root, "index.sqlite");
  function retainedTables(database) {
    return database.prepare(`SELECT name, sql FROM sqlite_master
      WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name`).all()
      .map(({ name, sql }) => ({
        name,
        sql,
        rows: database.prepare(`SELECT * FROM "${name.replaceAll('"', '""')}"`).all()
          .filter((row) => name !== "meta" || !row.key.startsWith("compatibility_")),
      }));
  }
  try {
    await build(root);
    const old = new DatabaseSync(indexFile);
    old.exec(`
      UPDATE meta SET value = '11' WHERE key LIKE 'compatibility_%';
      UPDATE parser_version SET parser_version = 'unified-rollout-typed-v19';
      PRAGMA user_version=11;
    `);
    const tablesBefore = retainedTables(old);
    old.close();
    const migrated = openLocalUnifiedIndex(indexFile);
    try {
      assert.equal(migrated.prepare("PRAGMA user_version").get().user_version, 14);
      assert.deepEqual(retainedTables(migrated), tablesBefore);
      assert.deepEqual(migrated.prepare(`SELECT value FROM meta
        WHERE key LIKE 'compatibility_%' ORDER BY key`).all().map((row) => row.value), ["14", "14", "14"]);
      assert.equal(migrated.prepare("PRAGMA quick_check").get().quick_check, "ok");
      assert.deepEqual(migrated.prepare("PRAGMA foreign_key_check").all(), []);
    } finally {
      migrated.close();
    }

    // Exercise the unchanged reader/writer preflight with the previous
    // reader's fixed v11 capability. Only the three version constants differ;
    // the fixture imports the same platform guard and cannot mutate the file.
    let legacyReaderSource = await readFile(new URL("../src/local-unified-index.js", import.meta.url), "utf8");
    let changedConstants = 0;
    legacyReaderSource = legacyReaderSource.replace(
      /export const (LOCAL_UNIFIED_INDEX_(?:USER_VERSION|MINIMUM_READER_USER_VERSION|MINIMUM_WRITER_USER_VERSION)) = 14;/gu,
      (_match, name) => { changedConstants += 1; return `export const ${name} = 11;`; },
    ).replace('"./platform/index.js"', JSON.stringify(new URL("../src/platform/index.js", import.meta.url).href));
    assert.equal(changedConstants, 3);
    const legacyReader = await import(`data:text/javascript;base64,${Buffer.from(legacyReaderSource).toString("base64")}`);
    const bytesBeforeRefusal = await readFile(indexFile);
    for (const readOnly of [true, false]) {
      assert.throws(() => legacyReader.openLocalUnifiedIndex(indexFile, { readOnly }), (error) => {
        assert.equal(error.code, "local_unified_index_schema_newer");
        assert.equal(error.compatibility.supportedUserVersion, 11);
        assert.equal(error.compatibility.requiredUserVersion, 14);
        assert.equal(error.compatibility.accessMode, readOnly ? "read" : "write");
        return true;
      });
      assert.deepEqual(await readFile(indexFile), bytesBeforeRefusal);
    }
  } finally {
    await rm(root, { recursive: true });
  }
});

test("an N+1 index is refused by readers and ingest without mutating it", async () => {
  const { root } = await corpus({
    "rollout-2026-07-25T00-00-00-newer.jsonl": [
      sessionMeta("session-newer"),
      turnContext("2026-07-25T00:00:00.000Z", "gpt-5.6-sol"),
      tokenCount("2026-07-25T00:00:01.000Z", usage(100, 10), usage(100, 10)),
    ],
  });
  const indexFile = join(root, "index.sqlite");
  try {
    await build(root);
    const { DatabaseSync } = await import("node:sqlite");
    const newer = new DatabaseSync(indexFile);
    const nextVersion = LOCAL_UNIFIED_INDEX_USER_VERSION + 1;
    const stamp = newer.prepare(`
      INSERT INTO meta(key, value) VALUES (?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value
    `);
    stamp.run("compatibility_format_user_version", String(nextVersion));
    stamp.run("compatibility_minimum_reader_user_version", String(nextVersion));
    stamp.run("compatibility_minimum_writer_user_version", String(nextVersion));
    newer.exec(`PRAGMA user_version=${nextVersion}`);
    newer.close();
    const before = await readFile(indexFile);

    for (const readOnly of [true, false]) {
      assert.throws(
        () => openLocalUnifiedIndex(indexFile, { readOnly }),
        (error) => {
          assert.equal(error?.code, "local_unified_index_schema_newer");
          assert.deepEqual(error?.compatibility, {
            accessMode: readOnly ? "read" : "write",
            databaseUserVersion: nextVersion,
            formatUserVersion: nextVersion,
            supportedUserVersion: LOCAL_UNIFIED_INDEX_USER_VERSION,
            minimumReaderUserVersion: nextVersion,
            minimumWriterUserVersion: nextVersion,
            requiredUserVersion: nextVersion,
            requirements: [
              { requirement: "pragma_user_version", version: nextVersion },
              { requirement: "format_user_version", version: nextVersion },
              {
                requirement: readOnly
                  ? "minimum_reader_user_version"
                  : "minimum_writer_user_version",
                version: nextVersion,
              },
            ],
          });
          return true;
        },
      );
      assert.deepEqual(await readFile(indexFile), before);
    }

    await assert.rejects(
      ingestLocalUnifiedIndexIncrement({
        codexHome: root,
        indexFile,
        secretFile: join(root, "salt"),
        contractVersion: CONTRACT,
      }),
      (error) => error?.code === "local_unified_index_schema_newer",
    );
    assert.deepEqual(await readFile(indexFile), before);
  } finally {
    await rm(root, { recursive: true });
  }
});

test("ingest refuses an N+1 index before creating an absent device salt", async () => {
  const { root } = await corpus({
    "rollout-2026-07-25T00-00-00-newer-no-salt.jsonl": [
      sessionMeta("session-newer-no-salt"),
      turnContext("2026-07-25T00:00:00.000Z", "gpt-5.6-sol"),
      tokenCount("2026-07-25T00:00:01.000Z", usage(100, 10), usage(100, 10)),
    ],
  });
  const indexFile = join(root, "index.sqlite");
  const secretFile = join(root, "salt");
  try {
    await build(root);
    const { DatabaseSync } = await import("node:sqlite");
    const nextVersion = LOCAL_UNIFIED_INDEX_USER_VERSION + 1;
    const newer = new DatabaseSync(indexFile);
    const stamp = newer.prepare(`
      INSERT INTO meta(key, value) VALUES (?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value
    `);
    stamp.run("compatibility_format_user_version", String(nextVersion));
    stamp.run("compatibility_minimum_reader_user_version", String(nextVersion));
    stamp.run("compatibility_minimum_writer_user_version", String(nextVersion));
    newer.exec(`PRAGMA user_version=${nextVersion}`);
    newer.close();
    await rm(secretFile);
    await assert.rejects(lstat(secretFile), (error) => error?.code === "ENOENT");
    const before = await readFile(indexFile);

    await assert.rejects(
      ingestLocalUnifiedIndexIncrement({
        codexHome: root,
        indexFile,
        secretFile,
        contractVersion: CONTRACT,
      }),
      (error) => error?.code === "local_unified_index_schema_newer",
    );

    await assert.rejects(lstat(secretFile), (error) => error?.code === "ENOENT");
    assert.deepEqual(await readFile(indexFile), before);
  } finally {
    await rm(root, { recursive: true });
  }
});

test("ingest refuses a foreign index before creating an absent device salt", async () => {
  const root = await mkdtemp(join(tmpdir(), "unified-index-foreign-no-salt-"));
  const indexFile = join(root, "index.sqlite");
  const secretFile = join(root, "salt");
  try {
    const { DatabaseSync } = await import("node:sqlite");
    const foreign = new DatabaseSync(indexFile);
    foreign.exec(`
      CREATE TABLE meta(key TEXT PRIMARY KEY, value TEXT NOT NULL);
      INSERT INTO meta(key, value) VALUES
        ('schema_version', 'local-unified-index-v2'),
        ('compatibility_format_user_version', '10'),
        ('compatibility_minimum_reader_user_version', '10'),
        ('compatibility_minimum_writer_user_version', '10');
      PRAGMA application_id=1234;
      PRAGMA user_version=10;
    `);
    foreign.close();
    await chmod(indexFile, 0o600);
    const before = await readFile(indexFile);

    await assert.rejects(
      ingestLocalUnifiedIndexIncrement({
        codexHome: root,
        indexFile,
        secretFile,
        contractVersion: CONTRACT,
      }),
      (error) => error?.code === "local_unified_index_schema_invalid",
    );

    await assert.rejects(lstat(secretFile), (error) => error?.code === "ENOENT");
    assert.deepEqual(await readFile(indexFile), before);
  } finally {
    await rm(root, { recursive: true });
  }
});

test("metadata-only N+1 requirements refuse each access mode without mutation", async () => {
  const { root } = await corpus({
    "rollout-2026-07-25T00-00-00-metadata-newer.jsonl": [
      sessionMeta("session-metadata-newer"),
      turnContext("2026-07-25T00:00:00.000Z", "gpt-5.6-sol"),
      tokenCount("2026-07-25T00:00:01.000Z", usage(100, 10), usage(100, 10)),
    ],
  });
  const indexFile = join(root, "index.sqlite");
  try {
    await build(root);
    const { DatabaseSync } = await import("node:sqlite");
    const nextVersion = LOCAL_UNIFIED_INDEX_USER_VERSION + 1;
    const newer = new DatabaseSync(indexFile);
    const stamp = newer.prepare(`
      INSERT INTO meta(key, value) VALUES (?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value
    `);
    // PRAGMA remains current: only the explicit compatibility contract moves.
    stamp.run("compatibility_format_user_version", String(nextVersion));
    stamp.run("compatibility_minimum_reader_user_version", String(nextVersion));
    stamp.run("compatibility_minimum_writer_user_version", String(nextVersion));
    newer.close();
    const before = await readFile(indexFile);

    for (const readOnly of [true, false]) {
      assert.throws(
        () => openLocalUnifiedIndex(indexFile, { readOnly }),
        (error) => {
          assert.equal(error?.code, "local_unified_index_schema_newer");
          assert.equal(error?.compatibility?.accessMode, readOnly ? "read" : "write");
          assert.equal(
            error?.compatibility?.databaseUserVersion,
            LOCAL_UNIFIED_INDEX_USER_VERSION,
          );
          assert.equal(error?.compatibility?.formatUserVersion, nextVersion);
          assert.equal(error?.compatibility?.requiredUserVersion, nextVersion);
          assert.deepEqual(
            error?.compatibility?.requirements.map((entry) => entry.requirement),
            [
              "format_user_version",
              readOnly
                ? "minimum_reader_user_version"
                : "minimum_writer_user_version",
            ],
          );
          return true;
        },
      );
      assert.deepEqual(await readFile(indexFile), before);
    }

    await assert.rejects(
      ingestLocalUnifiedIndexIncrement({
        codexHome: root,
        indexFile,
        secretFile: join(root, "salt"),
        contractVersion: CONTRACT,
      }),
      (error) => error?.code === "local_unified_index_schema_newer"
        && error?.compatibility?.accessMode === "write",
    );
    assert.deepEqual(await readFile(indexFile), before);
  } finally {
    await rm(root, { recursive: true });
  }
});

test("partial or malformed compatibility metadata is refused without mutation", async (t) => {
  for (const fixture of ["partial", "malformed"]) {
    await t.test(fixture, async () => {
      const { root } = await corpus({
        [`rollout-2026-07-25T00-00-00-compatibility-${fixture}.jsonl`]: [
          sessionMeta(`session-compatibility-${fixture}`),
          turnContext("2026-07-25T00:00:00.000Z", "gpt-5.6-sol"),
          tokenCount(
            "2026-07-25T00:00:01.000Z",
            usage(100, 10),
            usage(100, 10),
          ),
        ],
      });
      const indexFile = join(root, "index.sqlite");
      try {
        await build(root);
        const { DatabaseSync } = await import("node:sqlite");
        const database = new DatabaseSync(indexFile);
        if (fixture === "partial") {
          database.prepare(`
            DELETE FROM meta
            WHERE key = 'compatibility_minimum_writer_user_version'
          `).run();
        } else {
          database.prepare(`
            UPDATE meta SET value = 'not-a-version'
            WHERE key = 'compatibility_format_user_version'
          `).run();
        }
        database.close();
        const before = await readFile(indexFile);

        for (const readOnly of [true, false]) {
          assert.throws(
            () => openLocalUnifiedIndex(indexFile, { readOnly }),
            (error) => error?.code === "local_unified_index_schema_invalid",
          );
          assert.deepEqual(await readFile(indexFile), before);
        }
        await assert.rejects(
          ingestLocalUnifiedIndexIncrement({
            codexHome: root,
            indexFile,
            secretFile: join(root, "salt"),
            contractVersion: CONTRACT,
          }),
          (error) => error?.code === "local_unified_index_schema_invalid",
        );
        assert.deepEqual(await readFile(indexFile), before);
      } finally {
        await rm(root, { recursive: true });
      }
    });
  }
});

test("minimum reader and writer metadata are enforced for their access modes", async () => {
  const { root } = await corpus({
    "rollout-2026-07-25T00-00-00-access-newer.jsonl": [
      sessionMeta("session-access-newer"),
      turnContext("2026-07-25T00:00:00.000Z", "gpt-5.6-sol"),
      tokenCount("2026-07-25T00:00:01.000Z", usage(100, 10), usage(100, 10)),
    ],
  });
  const indexFile = join(root, "index.sqlite");
  try {
    await build(root);
    const { DatabaseSync } = await import("node:sqlite");
    const nextVersion = LOCAL_UNIFIED_INDEX_USER_VERSION + 1;
    const database = new DatabaseSync(indexFile);
    database.prepare(`
      UPDATE meta SET value = ?
      WHERE key = 'compatibility_minimum_reader_user_version'
    `).run(String(nextVersion));
    database.close();
    const readerBefore = await readFile(indexFile);
    assert.throws(
      () => openLocalUnifiedIndex(indexFile, { readOnly: true }),
      (error) => error?.code === "local_unified_index_schema_newer"
        && error?.compatibility?.requirements.some((entry) => (
          entry.requirement === "minimum_reader_user_version"
        )),
    );
    assert.deepEqual(await readFile(indexFile), readerBefore);

    // A separate writer-only fixture proves the writable preflight chooses the
    // writer requirement and refuses before configureDatabase can touch bytes.
    const writer = new DatabaseSync(indexFile);
    writer.prepare(`
      UPDATE meta SET value = ?
      WHERE key = 'compatibility_minimum_reader_user_version'
    `).run(String(LOCAL_UNIFIED_INDEX_USER_VERSION));
    writer.prepare(`
      UPDATE meta SET value = ?
      WHERE key = 'compatibility_minimum_writer_user_version'
    `).run(String(nextVersion));
    writer.close();
    const writerBefore = await readFile(indexFile);
    assert.throws(
      () => openLocalUnifiedIndex(indexFile, { readOnly: false }),
      (error) => error?.code === "local_unified_index_schema_newer"
        && error?.compatibility?.requirements.some((entry) => (
          entry.requirement === "minimum_writer_user_version"
        )),
    );
    assert.deepEqual(await readFile(indexFile), writerBefore);
  } finally {
    await rm(root, { recursive: true });
  }
});

test("v7 diagnostic rows survive the closed-vocabulary v11 migration", async () => {
  const { root } = await corpus({
    "rollout-2026-07-25T00-00-00-v7-diagnostics.jsonl": [
      sessionMeta("session-v7-diagnostics"),
      turnContext("2026-07-25T00:00:00.000Z", "gpt-5.6-sol"),
      tokenCount("2026-07-25T00:00:01.000Z", usage(100, 10), usage(100, 10)),
    ],
  });
  const indexFile = join(root, "index.sqlite");
  try {
    await build(root);
    const { DatabaseSync } = await import("node:sqlite");
    const old = new DatabaseSync(indexFile);
    const before = Number(old.prepare(
      "SELECT COUNT(*) AS count FROM source_diagnostic",
    ).get().count);
    old.exec(`
      BEGIN IMMEDIATE;
      ALTER TABLE source_diagnostic RENAME TO source_diagnostic_v8;
      CREATE TABLE source_diagnostic(
        generation_id INTEGER NOT NULL REFERENCES index_generation ON DELETE CASCADE,
        source_local BLOB NOT NULL CHECK(length(source_local) = 32),
        code TEXT NOT NULL CHECK(code IN (
          'relevantLines', 'malformedLines', 'malformedTimestamps',
          'partialLines', 'salvagedRecords', 'turnContexts', 'tokenCounts',
          'forkReplayEventsSkipped', 'unattributedForkReplayEventsSkipped',
          'cumulativeCounterRegressions', 'tierEvents', 'modelSeededFromLineage',
          'tierSeededFromLineage', 'modelMissing', 'oversizedLines',
          'contradictedLeadingSnapshotsSkipped')),
        count INTEGER NOT NULL CHECK(count >= 0),
        PRIMARY KEY(generation_id, source_local, code)) STRICT, WITHOUT ROWID;
      INSERT INTO source_diagnostic(generation_id, source_local, code, count)
        SELECT generation_id, source_local, code, count
        FROM source_diagnostic_v8
        WHERE code NOT IN (
          'toolRecords', 'toolEvents', 'toolRecordsSkipped',
          'toolSourceHistoryUnavailable', 'malformedAccountingRecords',
          'malformedUsageRecords', 'malformedRateLimitRecords');
      DROP TABLE source_diagnostic_v8;
      PRAGMA user_version=7;
      COMMIT;
    `);
    const retained = Number(old.prepare(
      "SELECT COUNT(*) AS count FROM source_diagnostic",
    ).get().count);
    assert.ok(retained <= before);
    old.close();

    const migrated = openLocalUnifiedIndex(indexFile, { readOnly: false });
    try {
      assert.equal(
        Number(migrated.prepare("PRAGMA user_version").get().user_version),
        LOCAL_UNIFIED_INDEX_USER_VERSION,
      );
      assert.equal(Number(migrated.prepare(
        "SELECT COUNT(*) AS count FROM source_diagnostic",
      ).get().count), retained);
      const sql = migrated.prepare(`
        SELECT sql FROM sqlite_master
        WHERE type = 'table' AND name = 'source_diagnostic'
      `).get()?.sql;
      assert.match(sql, /toolRecordsSkipped/u);
      assert.match(sql, /malformedAccountingRecords/u);
    } finally {
      migrated.close();
    }
  } finally {
    await rm(root, { recursive: true });
  }
});

test("the first ingest after a legacy migration publishes a clean authoritative rebuild", async () => {
  const { root } = await corpus({
    "rollout-2026-07-25T00-00-00-migrated.jsonl": [
      sessionMeta("session-migrated"),
      turnContext("2026-07-25T00:00:00.000Z", "gpt-5.6-sol"),
      tokenCount(
        "2026-07-25T00:00:01.000Z",
        usage(100, 10),
        usage(100, 10),
        { usedPercent: 12 },
      ),
    ],
  });
  const indexFile = join(root, "index.sqlite");
  try {
    await build(root);
    {
      const { DatabaseSync } = await import("node:sqlite");
      const raw = new DatabaseSync(indexFile);
      raw.exec(`
        UPDATE usage_event SET source_local = NULL, source_offset = NULL,
          source_ordinal = NULL;
        INSERT INTO meta(key, value) VALUES ('schema_version', 'local-unified-index-v1')
          ON CONFLICT(key) DO UPDATE SET value = excluded.value;
        PRAGMA user_version=1;
      `);
      raw.close();
    }

    const healed = await ingestLocalUnifiedIndexIncrement({
      codexHome: root,
      indexFile,
      secretFile: join(root, "salt"),
      contractVersion: CONTRACT,
    });
    assert.equal(healed.rebuilt, true);
    assert.equal(healed.rebuildReason, "source_identity_changed");
    assert.equal(healed.generation.status, "complete");
    assert.equal(healed.generation.usageProvenanceComplete, true);
    assert.equal(healed.generation.sourceOrderComplete, true);
    assert.equal(healed.generation.quotaProvenanceComplete, true);
    const database = openLocalUnifiedIndex(indexFile, { readOnly: true });
    try {
      assert.equal(Number(database.prepare(`
        SELECT COUNT(*) AS count FROM usage_event
        WHERE source_local IS NULL OR source_offset IS NULL
          OR source_ordinal IS NULL`).get().count), 0);
    } finally {
      database.close();
    }
  } finally {
    await rm(root, { recursive: true });
  }
});

test("an additively widened but unattested generation rebuilds in one refresh", async () => {
  const { root } = await corpus({
    "rollout-2026-07-25T00-00-00-unattested.jsonl": [
      sessionMeta("session-unattested"),
      turnContext("2026-07-25T00:00:00.000Z", "gpt-5.6-sol"),
      tokenCount("2026-07-25T00:00:01.000Z", usage(100, 10), usage(100, 10)),
    ],
  });
  const indexFile = join(root, "index.sqlite");
  try {
    await build(root);
    {
      const database = openLocalUnifiedIndex(indexFile, { readOnly: false });
      database.prepare(`
        UPDATE index_generation SET usage_provenance_complete = 0,
          source_order_complete = 0, quota_provenance_complete = 0
        WHERE id = (SELECT CAST(value AS INTEGER) FROM meta
                    WHERE key = 'current_generation_id')`).run();
      database.close();
    }
    const healed = await ingestLocalUnifiedIndexIncrement({
      codexHome: root,
      indexFile,
      secretFile: join(root, "salt"),
      contractVersion: CONTRACT,
    });
    assert.equal(healed.rebuilt, true);
    assert.equal(healed.rebuildReason, "incomplete_generation");
    assert.equal(healed.generation.status, "complete");
  } finally {
    await rm(root, { recursive: true });
  }
});

test("classifySource maps growth, identity, corruption, shrink and novelty to the right work", () => {
  const info = {
    size: 100,
    mtimeMs: 5,
    ctimeMs: 6,
    dev: 7,
    ino: 8,
    birthtimeMs: 9,
  };
  const physicalCursor = {
    source_identity_token: "7:8:9",
    source_state_token: "5:6",
    quarantine_code: null,
    scanned_bytes: 100,
  };
  assert.deepEqual(classifySource(info, undefined), { mode: "rescan" });
  assert.deepEqual(
    classifySource(info, { ...physicalCursor, size_bytes: 100, mtime_ms: 5 }),
    { mode: "skip" },
  );
  assert.deepEqual(
    classifySource(info, {
      ...physicalCursor,
      size_bytes: 100,
      mtime_ms: 4,
      source_state_token: "4:6",
    }),
    { mode: "rescan", reason: "same_size_changed" },
  );
  assert.deepEqual(
    classifySource(info, {
      ...physicalCursor,
      size_bytes: 60,
      scanned_bytes: 60,
      mtime_ms: 5,
    }),
    { mode: "resume" },
  );
  assert.deepEqual(
    classifySource(info, {
      ...physicalCursor,
      size_bytes: 160,
      scanned_bytes: 160,
      mtime_ms: 5,
    }),
    { mode: "rescan", reason: "shrink" },
  );
  assert.deepEqual(
    classifySource(info, {
      ...physicalCursor,
      size_bytes: 100,
      scanned_bytes: 99,
    }),
    { mode: "rescan", reason: "cursor_invalid" },
  );
});

test("classifySource forces a whole-file rescan for cursors stamped by an older parser", () => {
  const info = {
    size: 100,
    mtimeMs: 5,
    ctimeMs: 6,
    dev: 7,
    ino: 8,
    birthtimeMs: 9,
  };
  // An up-to-date cursor keeps its cheap classification.
  assert.deepEqual(
    classifySource(
      info,
      {
        size_bytes: 100,
        mtime_ms: 5,
        source_identity_token: "7:8:9",
        source_state_token: "5:6",
        quarantine_code: null,
        scanned_bytes: 100,
        parser_version: LOCAL_UNIFIED_INDEX_PARSER_VERSION,
      },
      LOCAL_UNIFIED_INDEX_PARSER_VERSION,
    ),
    { mode: "skip" },
  );
  // A cursor stamped by an older parser is re-derived regardless of size or
  // state — skip and resume are both overridden.
  for (const cursor of [
    { size_bytes: 100, mtime_ms: 5, parser_version: "unified-rollout-typed-v1" },
    { size_bytes: 100, mtime_ms: 4, parser_version: "unified-rollout-typed-v1" },
    { size_bytes: 60, mtime_ms: 5, parser_version: "unified-rollout-typed-v1" },
    // v2 rows label lineage descendants' pre-declaration turns "unobserved"
    // even when an ancestor declaration is reachable; the v3 bump (lineage
    // speed carry-forward) must flag them for re-derivation.
    { size_bytes: 100, mtime_ms: 5, parser_version: "unified-rollout-typed-v2" },
    // A cursor whose run row is missing reads as unknown, the safe direction.
    { size_bytes: 100, mtime_ms: 5, parser_version: null },
  ]) {
    assert.deepEqual(
      classifySource(info, cursor, LOCAL_UNIFIED_INDEX_PARSER_VERSION),
      { mode: "rescan", reason: "parser_version" },
    );
  }
});

test("a v5 development cursor cold-rebuilds into v10 rollout identity", async () => {
  const { root } = await corpus({
    "rollout-2026-07-25T00-00-00-aaaa.jsonl": [
      sessionMeta("session-a"),
      turnContext("2026-07-25T00:00:00.000Z", "gpt-5.6-sol"),
      tokenCount("2026-07-25T00:00:01.000Z", usage(100, 10), usage(100, 10)),
      compacted("2026-07-25T00:00:01.500Z"),
      tokenCount("2026-07-25T00:00:02.000Z", usage(300, 30), usage(200, 20)),
    ],
  });
  const indexFile = join(root, "index.sqlite");
  const ingest = () => ingestLocalUnifiedIndexIncrement({
    codexHome: root,
    indexFile,
    secretFile: join(root, "salt"),
    contractVersion: CONTRACT,
  });
  try {
    const first = await ingest();
    assert.equal(first.insertedUsageEvents, 2);
    assert.equal(first.insertedBoundaryLinks, 2);

    // Reproduce the release-blocking development state: schema version 5,
    // cursor provenance that would look current if the parser identifier were
    // not advanced, and newly migrated exact-order columns still NULL.
    {
      const database = openLocalUnifiedIndex(indexFile, { readOnly: false });
      database.prepare(`
        UPDATE parser_version
        SET parser_version = 'unified-rollout-typed-v5'`).run();
      database.prepare(`
        UPDATE usage_event SET source_id = NULL, source_offset = NULL`).run();
      database.exec("PRAGMA user_version=5");
      database.close();
    }

    const healed = await ingest();
    assert.equal(healed.rebuilt, true);
    assert.equal(healed.rebuildReason, "source_identity_changed");
    assert.equal(healed.sourcesReparsedForParserVersion ?? 0, 0);
    assert.equal(healed.usageRowsDeletedForReparse ?? 0, 0);
    assert.equal(healed.boundaryRowsDeletedForReparse ?? 0, 0);
    assert.equal(healed.generation.status, "complete");
    assert.equal(healed.generation.usageProvenanceComplete, true);
    assert.equal(healed.generation.sourceOrderComplete, true);
    assert.equal(healed.sourcesRescanned, 1);
    assert.equal(healed.insertedUsageEvents, 2);
    assert.equal(healed.insertedBoundaryLinks, 2);

    const database = openLocalUnifiedIndex(indexFile, { readOnly: true });
    try {
      assert.equal(
        Number(database.prepare("PRAGMA user_version").get().user_version),
        LOCAL_UNIFIED_INDEX_USER_VERSION,
      );
      assert.equal(
        Number(database.prepare(`
          SELECT COUNT(*) AS c FROM usage_event
          WHERE source_id IS NULL OR source_local IS NULL
            OR source_offset IS NULL OR source_ordinal IS NULL`).get().c),
        0,
      );
      assert.equal(Number(database.prepare(
        "SELECT COUNT(*) AS c FROM usage_event_boundary",
      ).get().c), 2);
      assert.deepEqual(database.prepare(`
        SELECT DISTINCT parser.parser_version
        FROM usage_event event
        JOIN parser_version parser ON parser.id = event.parser_version_id`).all()
        .map((row) => row.parser_version), [
        LOCAL_UNIFIED_INDEX_PARSER_VERSION,
      ]);
      const cursor = database.prepare(`
        SELECT parser.parser_version
        FROM source_cursor source
        JOIN ingest_run run ON run.id = source.ingest_run_id
        JOIN parser_version parser ON parser.id = run.parser_version_id`).get();
      assert.equal(cursor.parser_version, LOCAL_UNIFIED_INDEX_PARSER_VERSION);
    } finally {
      database.close();
    }
  } finally {
    await rm(root, { recursive: true });
  }
});

test("v20 reclassifies present guardian sources once while absent v19 facts and tokens remain intact", async () => {
  const presentName = "rollout-2026-07-25T00-00-00-present-review.jsonl";
  const absentName = "rollout-2026-07-25T01-00-00-absent-review.jsonl";
  const guardianSource = { threadSource: "guardian_review", source: { subagent: { other: "guardian" } } };
  const { root, sessions } = await corpus({
    [presentName]: [
      sessionMeta("synthetic-present-review", guardianSource),
      turnContext("2026-07-25T00:00:00.000Z", "gpt-5.6-sol"),
      tokenCount("2026-07-25T00:00:01.000Z", usage(100, 10), usage(100, 10), { usedPercent: 10 }),
      tokenCount("2026-07-25T00:00:02.000Z", usage(300, 30), usage(200, 20), { usedPercent: 12 }),
    ],
    [absentName]: [
      sessionMeta("synthetic-absent-review", guardianSource),
      turnContext("2026-07-25T01:00:00.000Z", "gpt-5.6-auto-review"),
      tokenCount("2026-07-25T01:00:01.000Z", usage(50, 5), usage(50, 5), { usedPercent: 13 }),
    ],
    "rollout-2026-07-25T02-00-00-ordinary-model.jsonl": [
      sessionMeta("synthetic-ordinary-model"),
      turnContext("2026-07-25T02:00:00.000Z", "gpt-5.6-auto-review"),
      tokenCount("2026-07-25T02:00:01.000Z", usage(70, 7), usage(70, 7), { usedPercent: 14 }),
    ],
  });
  const indexFile = join(root, "index.sqlite");
  const ingest = () => ingestLocalUnifiedIndexIncrement({
    codexHome: root, indexFile, secretFile: join(root, "salt"), contractVersion: CONTRACT,
  });
  const facts = (database) => database.prepare(`SELECT hex(u.event_key) AS event_key,
    u.observed_at_ms, u.tokens_in_uncached, u.tokens_out_text,
    s.thread_source, s.surface, s.agent_scope, s.lineage_disposition, p.parser_version
    FROM usage_event u JOIN surface_class s ON s.id = u.surface_id
    JOIN parser_version p ON p.id = u.parser_version_id ORDER BY u.observed_at_ms`).all()
    .map((row) => ({ ...row }));
  try {
    await ingest();
    const old = new DatabaseSync(indexFile);
    old.exec(`
      UPDATE surface_class SET thread_source = 'unknown' WHERE thread_source = 'auto_review';
      UPDATE parser_version SET parser_version = 'unified-rollout-typed-v19';
      UPDATE meta SET value = '11' WHERE key LIKE 'compatibility_%';
      PRAGMA user_version=11;
    `);
    const oldFacts = facts(old);
    assert.equal(oldFacts.length, 4);
    old.close();
    const sourceBefore = await readFile(join(sessions, presentName));
    await rm(join(sessions, absentName));

    const upgraded = await ingest();
    assert.equal(upgraded.rebuilt, undefined, "v11 keeps its additive staged migration");
    assert.equal(upgraded.sourcesReparsedForParserVersion, 2);
    assert.equal(upgraded.totalUsageEvents, 4);
    const database = openLocalUnifiedIndex(indexFile, { readOnly: true });
    let upgradedFacts;
    try {
      assert.equal(database.prepare("PRAGMA user_version").get().user_version, 14);
      upgradedFacts = facts(database);
      assert.deepEqual(upgradedFacts, oldFacts.map((row, index) => ({
        ...row,
        thread_source: index < 2 ? "auto_review" : row.thread_source,
        parser_version: index === 2 ? "unified-rollout-typed-v19" : LOCAL_UNIFIED_INDEX_PARSER_VERSION,
      })));
      assert.equal(upgradedFacts.reduce((sum, row) => sum + row.tokens_in_uncached, 0), 420);
      assert.equal(upgradedFacts.reduce((sum, row) => sum + row.tokens_out_text, 0), 42);
    } finally {
      database.close();
    }
    const repeated = await ingest();
    assert.equal(repeated.sourcesReparsedForParserVersion, 0);
    assert.equal(repeated.insertedUsageEvents, 0);
    assert.equal(repeated.totalUsageEvents, 4);
    const settled = openLocalUnifiedIndex(indexFile, { readOnly: true });
    try { assert.deepEqual(facts(settled), upgradedFacts); } finally { settled.close(); }
    assert.deepEqual(await readFile(join(sessions, presentName)), sourceBefore);
  } finally {
    await rm(root, { recursive: true });
  }
});

test("v19 through v23 parser provenance variants remain qualified after the v24 upgrade", () => {
  for (const suffix of ["", "-partial", "-parent-model", "-parent-model-partial"]) {
    for (const assumption of ["", "-cache-write-zero"]) {
      assert.equal(isLocalUnifiedIndexBoundaryParserVersion(`unified-rollout-typed-v19${suffix}${assumption}`), true);
      assert.equal(isLocalUnifiedIndexBoundaryParserVersion(`unified-rollout-typed-v20${suffix}${assumption}`), true);
      assert.equal(isLocalUnifiedIndexBoundaryParserVersion(`unified-rollout-typed-v21${suffix}${assumption}`), true);
      assert.equal(isLocalUnifiedIndexBoundaryParserVersion(`unified-rollout-typed-v22${suffix}${assumption}`), true);
      assert.equal(isLocalUnifiedIndexBoundaryParserVersion(`unified-rollout-typed-v23${suffix}${assumption}`), true);
      assert.equal(isLocalUnifiedIndexBoundaryParserVersion(`unified-rollout-typed-v24${suffix}${assumption}`), true);
    }
  }
  assert.equal(isLocalUnifiedIndexBoundaryParserVersion("unified-rollout-typed-v25"), false);
  assert.equal(isLocalUnifiedIndexBoundaryParserVersion("unified-rollout-typed-v20-unreviewed"), false);
});

async function assertModelUpgradeReplay({ predecessor, day, models, tier, effort, firstEffort = "ultra" }) {
  const presentName = `rollout-${day}T00-00-00-present-model.jsonl`;
  const absentName = `rollout-${day}T01-00-00-absent-model.jsonl`;
  const { root, sessions } = await corpus({
    [presentName]: [
      sessionMeta("synthetic-present-model"),
      turnContext(`${day}T00:00:00.000Z`, models[0], firstEffort),
      tokenCount(`${day}T00:00:01.000Z`, usage(100, 10), usage(100, 10)),
      threadSettings(`${day}T00:00:01.500Z`, tier),
      turnContext(`${day}T00:00:01.700Z`, models[1], effort),
      tokenCount(`${day}T00:00:02.000Z`, usage(300, 30), usage(200, 20)),
    ],
    [absentName]: [
      sessionMeta("synthetic-absent-model"),
      turnContext(`${day}T01:00:00.000Z`, models[1]),
      tokenCount(`${day}T01:00:01.000Z`, usage(50, 5), usage(50, 5)),
      toolCall(`${day}T01:00:02.000Z`, { type: "function_call", name: "thread_spawn", call_id: "synthetic-retained-tool" }),
    ],
  });
  const indexFile = join(root, "index.sqlite");
  const ingest = options => ingestLocalUnifiedIndexIncrement({
    codexHome: root, indexFile, secretFile: join(root, "salt"), contractVersion: CONTRACT, ...options,
  });
  const facts = database => database.prepare(`SELECT hex(u.event_key) AS event_key,
    u.observed_at_ms, m.model_id, m.recognition, t.codex_speed_mode, t.tier_source,
    t.api_service_tier, u.reasoning_effort,
    u.tokens_in_uncached, u.tokens_in_cache_read, u.tokens_in_cache_write,
    u.tokens_out_text, u.tokens_out_reasoning, u.tokens_out_combined,
    u.total_input_context, hex(u.source_local) AS source_local, u.source_offset,
    u.source_ordinal, p.parser_version
    FROM usage_event u JOIN model m ON m.id = u.model_id
    JOIN tier_semantics t ON t.id = u.tier_id JOIN parser_version p ON p.id = u.parser_version_id
    ORDER BY u.observed_at_ms`).all().map(row => ({ ...row }));
  try {
    await ingest();
    const prior = openLocalUnifiedIndex(indexFile, { readOnly: false });
    prior.exec(`INSERT INTO model(model_id,recognition) VALUES('unknown','unrecognized') ON CONFLICT DO NOTHING;
      UPDATE usage_event SET model_id=(SELECT id FROM model WHERE model_id='unknown');
      UPDATE parser_version SET parser_version=replace(parser_version,'${LOCAL_UNIFIED_INDEX_PARSER_VERSION}','unified-rollout-typed-${predecessor}');`);
    if (firstEffort === "persistent") {
      prior.prepare("UPDATE usage_event SET reasoning_effort = ? WHERE reasoning_effort = ?")
        .run(reasoningEffortOrdinal("unknown"), reasoningEffortOrdinal(firstEffort));
    }
    const before = facts(prior);
    assert.equal(before.length, 3);
    assert.ok(before.every(row => row.model_id === "unknown" && row.parser_version === `unified-rollout-typed-${predecessor}`));
    prior.close();
    await rm(join(sessions, absentName));
    const sourceBefore = await readFile(join(sessions, presentName));
    const controller = new AbortController();
    let reparsedBeforeCancel = 0;
    await assert.rejects(ingest({
      signal: controller.signal,
      onProgress: ({ sourcesReparsedForParserVersion }) => {
        reparsedBeforeCancel = sourcesReparsedForParserVersion;
        controller.abort();
      },
    }),
      error => error?.code === "local_unified_index_aborted");
    assert.equal(reparsedBeforeCancel, 1);
    const cancelled = openLocalUnifiedIndex(indexFile, { readOnly: true });
    try { assert.deepEqual(facts(cancelled), before, "cancelled reparse preserves the published predecessor generation"); }
    finally { cancelled.close(); }
    const upgraded = await ingest();
    assert.equal(upgraded.sourcesReparsedForParserVersion, 0);
    assert.equal(upgraded.sourcesScanned, 0);
    assert.equal(upgraded.totalUsageEvents, 3);
    if (predecessor === "v21" || predecessor === "v22") {
      assert.equal(upgraded.generation.status, "complete");
      assert.equal(upgraded.generation.toolProvenanceComplete, true);
      const projection = await readLocalUnifiedCompanionProjection({ indexFile, nowMs: Date.parse(`${day}T02:00:00.000Z`) });
      assert.equal(projection.toolCoverageStatus, "complete");
      assert.equal(projection.tools.total, 1);
    }
    const current = openLocalUnifiedIndex(indexFile, { readOnly: true });
    let after;
    try {
      after = facts(current);
      assert.deepEqual(after, before.map((row, index) => index < 2 ? {
        ...row, model_id: models[index], recognition: "recognized", parser_version: LOCAL_UNIFIED_INDEX_PARSER_VERSION,
        reasoning_effort: reasoningEffortOrdinal(index === 0 ? firstEffort : effort),
      } : row));
      assert.deepEqual(after.slice(0, 2).map(row => row.codex_speed_mode), ["unknown", tier]);
      assert.deepEqual(after.slice(0, 2).map(row => row.api_service_tier), ["unknown", "unknown"]);
      assert.deepEqual(after.slice(0, 2).map(row => row.reasoning_effort),
        [firstEffort, effort].map(reasoningEffortOrdinal));
      assert.equal(after.reduce((sum, row) => sum + row.tokens_in_uncached, 0), 350);
      assert.equal(after.reduce((sum, row) => sum + row.tokens_out_text, 0), 35);
      assert.equal(current.prepare("PRAGMA user_version").get().user_version, LOCAL_UNIFIED_INDEX_USER_VERSION);
    } finally { current.close(); }
    const repeated = await ingest();
    assert.equal(repeated.sourcesReparsedForParserVersion, 0);
    assert.equal(repeated.insertedUsageEvents, 0);
    assert.equal(repeated.totalUsageEvents, 3);
    const settled = openLocalUnifiedIndex(indexFile, { readOnly: true });
    try { assert.deepEqual(facts(settled), after); } finally { settled.close(); }
    assert.deepEqual(await readFile(join(sessions, presentName)), sourceBefore);
  } finally { await rm(root, { recursive: true }); }
}

for (const fixture of [
  { predecessor: "v20", day: "2026-10-26", models: ["gpt-6.1-terra", "gpt-6.1-terra"], tier: "ultrafast", effort: "max" },
  { predecessor: "v21", day: "2026-11-17", models: ["gpt-6.2-astra", "gpt-6.2-sol"], tier: "ultrafast", effort: "max" },
  { predecessor: "v21", day: "2026-11-17", models: ["gpt-6.2-astra", "gpt-6.2-astra-law"], tier: "standard", effort: "high" },
  { predecessor: "v22", day: "2026-12-11", models: ["gpt-6.3-astra", "gpt-6.3-astra-healthcare"], tier: "fast", effort: "high", firstEffort: "persistent" },
]) {
  const models = [...new Set(fixture.models)].join(" and ");
  test(`replay recognizes ${models} once while absent ${fixture.predecessor} facts retain exact provenance`,
    () => assertModelUpgradeReplay(fixture));
}

test("a parser-version bump heals unchanged content and dependent lineage quarantines exactly once", async () => {
  const parentName = canonicalRolloutName("2026-07-25T00-00-00", THREAD_ONE);
  const childName = canonicalRolloutName("2026-07-25T01-00-00", THREAD_TWO);
  const unrelated = JSON.stringify({
    timestamp: "2026-07-25T00:00:02.000Z",
    type: "event_msg",
    payload: {
      type: "item_completed",
      nested: { type: "turn_context", model: "gpt-5.6-terra" },
      padding: "x".repeat(600 * 1024),
    },
  });
  const { root, sessions } = await corpus({
    [parentName]: [
      sessionMeta(THREAD_ONE),
      turnContext("2026-07-25T00:00:00.000Z", "gpt-5.6-sol"),
      tokenCount("2026-07-25T00:00:01.000Z", usage(100, 10), usage(100, 10)),
      unrelated,
    ],
    [childName]: [
      sessionMeta(THREAD_TWO, { parentId: THREAD_ONE }),
      turnContext("2026-07-25T01:00:00.000Z", "gpt-5.6-sol"),
      tokenCount("2026-07-25T01:00:01.000Z", usage(50, 5), usage(50, 5)),
    ],
  });
  const indexFile = join(root, "index.sqlite");
  const ingest = () => ingestLocalUnifiedIndexIncrement({
    codexHome: root,
    indexFile,
    secretFile: join(root, "salt"),
    contractVersion: CONTRACT,
  });
  try {
    const built = await build(root);
    assert.equal(built.generation.status, "complete");
    assert.equal(built.usageEvents, 2);
    const before = await Promise.all([parentName, childName].map(async (name) => {
      const path = join(sessions, name);
      return { content: await readFile(path), metadata: await stat(path) };
    }));

    // Seed the historical false-positive state without changing either source:
    // the parent was content-quarantined, so its child had no available lineage.
    // Keep physical identity/state tokens intact to prove the version change is
    // what schedules both unchanged files for re-derivation.
    const old = openLocalUnifiedIndex(indexFile, { readOnly: false });
    try {
      const sources = old.prepare(`
        SELECT source_local FROM usage_event ORDER BY observed_at_ms`).all();
      old.prepare("UPDATE parser_version SET parser_version = 'unified-rollout-typed-v17'").run();
      for (const [index, source] of sources.entries()) {
        old.prepare(`UPDATE source_cursor SET scanned_bytes = 0, quarantine_code = ?
          WHERE source_local = ?`).run(index === 0
          ? "codex_rollout_content_invalid" : "codex_rollout_lineage_invalid", source.source_local);
      }
      old.exec("DELETE FROM usage_event_boundary; DELETE FROM usage_event; DELETE FROM lineage_snapshot;");
      assert.deepEqual(old.prepare(`SELECT quarantine_code FROM source_cursor
        ORDER BY quarantine_code`).all().map((row) => row.quarantine_code), [
        "codex_rollout_content_invalid", "codex_rollout_lineage_invalid",
      ]);
    } finally {
      old.close();
    }

    const healed = await ingest();
    assert.equal(healed.sourcesReparsedForParserVersion, 2);
    assert.equal(healed.sourcesRescanned, 2);
    assert.equal(healed.insertedUsageEvents, 2);
    assert.equal(healed.totalUsageEvents, 2);
    assert.equal(healed.generation.status, "complete");
    assert.equal(healed.generation.skippedSourceCount, 0);

    const database = openLocalUnifiedIndex(indexFile, { readOnly: true });
    let projection;
    try {
      assert.equal(database.prepare(`SELECT COUNT(*) AS count FROM source_cursor
        WHERE quarantine_code IS NOT NULL`).get().count, 0);
      const totals = database.prepare(`SELECT SUM(tokens_in_uncached) AS input,
        SUM(tokens_out_text) AS output FROM usage_event`).get();
      assert.equal(totals.input, 150);
      assert.equal(totals.output, 15);
      projection = logicalProjection(database);
    } finally {
      database.close();
    }
    const settled = await ingest();
    assert.equal(settled.sourcesReparsedForParserVersion, 0);
    assert.equal(settled.sourcesSkipped, 2);
    assert.equal(settled.insertedUsageEvents, 0);
    assert.equal(settled.totalUsageEvents, 2);
    const repeated = openLocalUnifiedIndex(indexFile, { readOnly: true });
    try {
      assert.deepEqual(logicalProjection(repeated), projection);
    } finally {
      repeated.close();
    }
    for (const [index, name] of [parentName, childName].entries()) {
      const path = join(sessions, name);
      assert.deepEqual(await readFile(path), before[index].content);
      const after = await stat(path);
      assert.equal(after.size, before[index].metadata.size);
      assert.equal(after.mtimeMs, before[index].metadata.mtimeMs);
      assert.equal(after.ino, before[index].metadata.ino);
    }
  } finally {
    await rm(root, { recursive: true });
  }
});

test("a parser-version bump re-derives poisoned sources and replaces their rows", async () => {
  const { root } = await corpus({
    "rollout-2026-07-25T00-00-00-aaaa.jsonl": [
      sessionMeta("session-a"),
      turnContext("2026-07-25T00:00:00.000Z", "gpt-5.6-sol"),
      tokenCount("2026-07-25T00:00:01.000Z", usage(100, 10), usage(100, 10)),
      compacted("2026-07-25T00:00:01.500Z"),
      tokenCount("2026-07-25T00:00:02.000Z", usage(300, 30), usage(200, 20)),
    ],
  });
  const ingest = () => ingestLocalUnifiedIndexIncrement({
    codexHome: root,
    indexFile: join(root, "index.sqlite"),
    secretFile: join(root, "salt"),
    contractVersion: CONTRACT,
  });
  try {
    const first = await ingest();
    assert.equal(first.insertedUsageEvents, 2);
    assert.equal(first.insertedBoundaryLinks, 2);
    assert.equal(first.sourcesReparsedForParserVersion, 0);

    // Regress the index to an older-parser state: restamp the parser_version
    // dimension row the cursor's ingest run references, and poison the stored
    // token values the way the old delta derivation did. Event keys are
    // (session, offset, observed-at), so without deletion the rescan's
    // ON CONFLICT DO NOTHING would silently keep these phantom values.
    {
      const raw = openLocalUnifiedIndex(join(root, "index.sqlite"), { readOnly: false });
      raw.prepare(
        "UPDATE parser_version SET parser_version = 'unified-rollout-typed-v1'",
      ).run();
      raw.prepare(
        "UPDATE usage_event SET tokens_in_uncached = 5420000000",
      ).run();
      raw.prepare(
        "UPDATE usage_event_boundary SET compacted_at_ms = 0 WHERE compaction_before = 1",
      ).run();
      raw.close();
    }

    const healed = await ingest();
    assert.equal(healed.sourcesReparsedForParserVersion, 1);
    assert.equal(healed.usageRowsDeletedForReparse, 2);
    assert.equal(healed.boundaryRowsDeletedForReparse, 2);
    assert.equal(healed.sourcesRescanned, 1);
    assert.equal(healed.insertedUsageEvents, 2, "rows are re-derived, not kept");
    assert.equal(healed.insertedBoundaryLinks, 2);
    assert.equal(healed.totalUsageEvents, 2);
    assert.equal(healed.totalBoundaryLinks, 2);

    const database = openLocalUnifiedIndex(join(root, "index.sqlite"), { readOnly: true });
    try {
      const totals = database.prepare(`
        SELECT SUM(tokens_in_uncached) AS iu, MAX(tokens_in_uncached) AS max_iu
        FROM usage_event`).get();
      assert.equal(Number(totals.iu), 300, "the phantom values are gone");
      assert.equal(Number(totals.max_iu), 200);
      const boundary = database.prepare(`
        SELECT ce.compacted_at_ms, pv.parser_version
        FROM usage_event_boundary ce
        JOIN parser_version pv ON pv.id = ce.parser_version_id
        WHERE ce.compaction_before = 1`).get();
      assert.equal(boundary.compacted_at_ms, Date.parse("2026-07-25T00:00:01.500Z"));
      assert.equal(boundary.parser_version, LOCAL_UNIFIED_INDEX_PARSER_VERSION);
    } finally {
      database.close();
    }

    // The healed cursor is stamped with the current parser version, so the
    // next pass is quiet again.
    const settled = await ingest();
    assert.equal(settled.sourcesReparsedForParserVersion, 0);
    assert.equal(settled.sourcesSkipped, 1);
    assert.equal(settled.insertedUsageEvents, 0);
    assert.equal(settled.insertedBoundaryLinks, 0);
  } finally {
    await rm(root, { recursive: true });
  }
});

test("parser healing preserves stored shared-session sibling facts and quota occurrences", async () => {
  const { root } = await corpus({
    "rollout-2026-07-25T00-00-00-segment-a.jsonl": [
      sessionMeta("session-segment-a"),
      turnContext("2026-07-25T00:00:00.000Z", "gpt-5.6-sol"),
      tokenCount(
        "2026-07-25T00:00:01.000Z",
        usage(100, 10),
        usage(100, 10),
        { usedPercent: 12 },
      ),
    ],
    "rollout-2026-07-25T00-00-00-segment-b.jsonl": [
      sessionMeta("session-segment-b"),
      turnContext("2026-07-25T00:01:00.000Z", "gpt-5.6-sol"),
      tokenCount(
        "2026-07-25T00:01:01.000Z",
        usage(200, 20),
        usage(200, 20),
        { usedPercent: 22 },
      ),
    ],
  });
  const indexFile = join(root, "index.sqlite");
  try {
    await build(root);
    {
      const database = openLocalUnifiedIndex(indexFile, { readOnly: false });
      database.prepare(`
        INSERT INTO parser_version(parser_version, contract_version)
        VALUES ('unified-rollout-typed-v1', ?)
        ON CONFLICT DO NOTHING`).run(CONTRACT);
      const parserId = Number(database.prepare(`
        SELECT id FROM parser_version
        WHERE parser_version = 'unified-rollout-typed-v1'
          AND contract_version = ?`).get(CONTRACT).id);
      const ingestRunId = Number(database.prepare(`
        INSERT INTO ingest_run(received_at_ms, parser_version_id)
        VALUES (?, ?)`).run(Date.now(), parserId).lastInsertRowid);
      const sources = database.prepare(`
        SELECT source_local, session_local FROM source_cursor
        ORDER BY source_ordinal`).all();
      const firstSource = sources[0];
      const secondSource = sources[1];
      database.prepare(`
        UPDATE source_cursor SET ingest_run_id = ? WHERE source_local = ?`)
        .run(ingestRunId, firstSource.source_local);
      // Model a migrated segmented session: two distinct rollout sources share
      // one stored session key. The old session-wide parser repair deleted both
      // sources while rescanning only the stale one.
      database.prepare(`
        UPDATE source_cursor SET session_local = ? WHERE source_local = ?`)
        .run(firstSource.session_local, secondSource.source_local);
      database.prepare(`
        UPDATE usage_event SET session_local = ? WHERE source_local = ?`)
        .run(firstSource.session_local, secondSource.source_local);
      database.close();
    }

    const healed = await ingestLocalUnifiedIndexIncrement({
      codexHome: root,
      indexFile,
      secretFile: join(root, "salt"),
      contractVersion: CONTRACT,
    });
    assert.equal(healed.sourcesReparsedForParserVersion, 1);
    assert.equal(healed.sourcesRescanned, 1);
    assert.equal(healed.totalUsageEvents, 2);
    const database = openLocalUnifiedIndex(indexFile, { readOnly: true });
    try {
      assert.equal(Number(database.prepare(`
        SELECT COUNT(*) AS count FROM usage_event`).get().count), 2);
      assert.equal(Number(database.prepare(`
        SELECT SUM(tokens_in_uncached) AS total FROM usage_event`).get().total), 300);
      assert.equal(Number(database.prepare(`
        SELECT COUNT(*) AS count FROM quota_occurrence`).get().count), 2);
      assert.equal(Number(database.prepare(`
        SELECT COUNT(*) AS count FROM quota_observation q
        WHERE NOT EXISTS (
          SELECT 1 FROM quota_occurrence o
          WHERE o.canonical_observation_id = q.id)`).get().count), 0);
    } finally {
      database.close();
    }
  } finally {
    await rm(root, { recursive: true });
  }
});

// --- Lineage speed carry-forward --------------------------------------------

function tierRows(database) {
  return database.prepare(`
    SELECT u.observed_at_ms AS ms, m.model_id AS model,
           t.codex_speed_mode AS speed, t.tier_source AS source,
           t.provider_tier_raw AS raw
    FROM usage_event u
    JOIN model m ON m.id = u.model_id
    JOIN tier_semantics t ON t.id = u.tier_id
    ORDER BY u.observed_at_ms`).all().map((row) => ({
      model: row.model,
      speed: row.speed,
      source: row.source,
      raw: row.raw,
    }));
}

test("a fork descendant inherits its ancestor's declared speed as lineage_inherited", async () => {
  // Root declares Fast; the child forks with no thread_settings_applied of its
  // own; the grandchild forks from the child, which itself only inherited.
  // The nearest reachable declaration wins for both descendants, and the
  // provenance says so: inherited tier never masquerades as an own-file
  // declaration.
  const files = {
    "rollout-2026-07-25T00-00-00-root.jsonl": [
      sessionMeta("session-root"),
      turnContext("2026-07-25T00:00:00.000Z", "gpt-5.6-sol"),
      threadSettings("2026-07-25T00:00:00.500Z", "priority"),
      tokenCount("2026-07-25T00:00:01.000Z", usage(100, 10), usage(100, 10)),
    ],
    "rollout-2026-07-25T01-00-00-mid.jsonl": [
      sessionMeta("session-mid", { parentId: "session-root", threadSource: "subagent" }),
      // Replayed parent history, then the child's own turn. No declaration.
      tokenCount("2026-07-25T01:00:00.000Z", usage(100, 10), usage(100, 10)),
      turnContext("2026-07-25T01:00:01.000Z", "gpt-5.6-sol"),
      tokenCount("2026-07-25T01:00:02.000Z", usage(200, 20), usage(100, 10)),
    ],
    "rollout-2026-07-25T02-00-00-leaf.jsonl": [
      sessionMeta("session-leaf", { parentId: "session-mid", threadSource: "subagent" }),
      tokenCount("2026-07-25T02:00:00.000Z", usage(100, 10), usage(100, 10)),
      tokenCount("2026-07-25T02:00:01.000Z", usage(200, 20), usage(100, 10)),
      turnContext("2026-07-25T02:00:02.000Z", "gpt-5.6-sol"),
      tokenCount("2026-07-25T02:00:03.000Z", usage(300, 30), usage(100, 10)),
    ],
  };
  const { root } = await corpus(files);
  const expected = [
    { model: "gpt-5.6-sol", speed: "fast", source: "rollout_thread_settings", raw: "priority" },
    { model: "gpt-5.6-sol", speed: "fast", source: "lineage_inherited", raw: "priority" },
    { model: "gpt-5.6-sol", speed: "fast", source: "lineage_inherited", raw: "priority" },
  ];
  try {
    // The single-threaded rebuild and the worker rebuild must attribute
    // identically — the seed travels with the lineage component either way.
    for (const workerCount of [1, 3]) {
      await build(root, { workerCount });
      const database = openLocalUnifiedIndex(join(root, "index.sqlite"), { readOnly: true });
      try {
        assert.deepEqual(tierRows(database), expected, `workerCount ${workerCount}`);
        // The cursor carries only own-file declarations: the descendants'
        // inherited tier is re-derived from the chain next pass, never
        // laundered into an own observation.
        const carries = database.prepare(
          "SELECT carry_tier_raw AS raw FROM source_cursor ORDER BY raw",
        ).all().map((row) => row.raw);
        assert.deepEqual(carries, [null, null, "priority"]);
      } finally {
        database.close();
      }
    }
  } finally {
    await rm(root, { recursive: true });
  }
});

test("concurrent unrelated sessions never cross-contaminate speed", async () => {
  // Three overlapping standalone threads: one Fast, one Standard, one silent.
  // service_tier is per-thread; only a session's own lineage may seed it, so
  // the silent thread stays unobserved even though two contemporaneous
  // declarations exist elsewhere.
  const { root } = await corpus({
    "rollout-2026-07-25T00-00-00-fastt.jsonl": [
      sessionMeta("session-fast"),
      turnContext("2026-07-25T00:00:00.000Z", "gpt-5.6-sol"),
      threadSettings("2026-07-25T00:00:01.000Z", "priority"),
      tokenCount("2026-07-25T00:00:02.000Z", usage(100, 10), usage(100, 10)),
    ],
    "rollout-2026-07-25T00-00-00-stand.jsonl": [
      sessionMeta("session-standard"),
      turnContext("2026-07-25T00:00:00.500Z", "gpt-5.5"),
      threadSettings("2026-07-25T00:00:01.500Z", "default"),
      tokenCount("2026-07-25T00:00:02.500Z", usage(100, 10), usage(100, 10)),
    ],
    "rollout-2026-07-25T00-00-00-quiet.jsonl": [
      sessionMeta("session-quiet"),
      turnContext("2026-07-25T00:00:01.000Z", "gpt-5.4-mini"),
      tokenCount("2026-07-25T00:00:03.000Z", usage(100, 10), usage(100, 10)),
    ],
  });
  try {
    await build(root);
    const database = openLocalUnifiedIndex(join(root, "index.sqlite"), { readOnly: true });
    try {
      assert.deepEqual(tierRows(database), [
        { model: "gpt-5.6-sol", speed: "fast", source: "rollout_thread_settings", raw: "priority" },
        { model: "gpt-5.5", speed: "standard", source: "rollout_thread_settings", raw: "default" },
        { model: "gpt-5.4-mini", speed: "unknown", source: "unobserved", raw: null },
      ]);
    } finally {
      database.close();
    }
  } finally {
    await rm(root, { recursive: true });
  }
});

test("a fork child whose ancestor chain never declared stays unobserved", async () => {
  const { root } = await corpus({
    "rollout-2026-07-25T00-00-00-parent.jsonl": [
      sessionMeta("session-parent"),
      turnContext("2026-07-25T00:00:00.000Z", "gpt-5.6-terra"),
      tokenCount("2026-07-25T00:00:01.000Z", usage(100, 10), usage(100, 10)),
    ],
    "rollout-2026-07-25T01-00-00-child.jsonl": [
      sessionMeta("session-child", { parentId: "session-parent", threadSource: "subagent" }),
      tokenCount("2026-07-25T01:00:00.000Z", usage(100, 10), usage(100, 10)),
      turnContext("2026-07-25T01:00:01.000Z", "gpt-5.6-sol"),
      tokenCount("2026-07-25T01:00:02.000Z", usage(200, 20), usage(100, 10)),
    ],
  });
  try {
    await build(root);
    const database = openLocalUnifiedIndex(join(root, "index.sqlite"), { readOnly: true });
    try {
      assert.deepEqual(tierRows(database), [
        { model: "gpt-5.6-terra", speed: "unknown", source: "unobserved", raw: null },
        { model: "gpt-5.6-sol", speed: "unknown", source: "unobserved", raw: null },
      ]);
    } finally {
      database.close();
    }
  } finally {
    await rm(root, { recursive: true });
  }
});

test("a child's own declaration supersedes the inherited seed from that turn on", async () => {
  const { root } = await corpus({
    "rollout-2026-07-25T00-00-00-parent.jsonl": [
      sessionMeta("session-parent"),
      turnContext("2026-07-25T00:00:00.000Z", "gpt-5.6-sol"),
      threadSettings("2026-07-25T00:00:00.500Z", "priority"),
      tokenCount("2026-07-25T00:00:01.000Z", usage(100, 10), usage(100, 10)),
    ],
    "rollout-2026-07-25T01-00-00-child.jsonl": [
      sessionMeta("session-child", { parentId: "session-parent", threadSource: "subagent" }),
      tokenCount("2026-07-25T01:00:00.000Z", usage(100, 10), usage(100, 10)),
      turnContext("2026-07-25T01:00:01.000Z", "gpt-5.6-sol"),
      // Pre-declaration: inherits the ancestor's Fast.
      tokenCount("2026-07-25T01:00:02.000Z", usage(200, 20), usage(100, 10)),
      // The child then declares its own tier.
      threadSettings("2026-07-25T01:00:03.000Z", "default"),
      tokenCount("2026-07-25T01:00:04.000Z", usage(300, 30), usage(100, 10)),
    ],
  });
  try {
    await build(root);
    const database = openLocalUnifiedIndex(join(root, "index.sqlite"), { readOnly: true });
    try {
      assert.deepEqual(tierRows(database), [
        { model: "gpt-5.6-sol", speed: "fast", source: "rollout_thread_settings", raw: "priority" },
        { model: "gpt-5.6-sol", speed: "fast", source: "lineage_inherited", raw: "priority" },
        { model: "gpt-5.6-sol", speed: "standard", source: "rollout_thread_settings", raw: "default" },
      ]);
      // The child's cursor now carries its OWN declaration.
      const carries = database.prepare(
        "SELECT carry_tier_raw AS raw FROM source_cursor ORDER BY raw",
      ).all().map((row) => row.raw);
      assert.deepEqual(carries, ["default", "priority"]);
    } finally {
      database.close();
    }
  } finally {
    await rm(root, { recursive: true });
  }
});

test("a fork indexed in a later pass inherits from the parent's cursor and keeps provenance across resume", async () => {
  const { root, sessions } = await corpus({
    "rollout-2026-07-25T00-00-00-parent.jsonl": [
      sessionMeta("session-parent"),
      turnContext("2026-07-25T00:00:00.000Z", "gpt-5.6-sol"),
      threadSettings("2026-07-25T00:00:00.500Z", "priority"),
      tokenCount("2026-07-25T00:00:01.000Z", usage(100, 10), usage(100, 10)),
    ],
  });
  const ingest = () => ingestLocalUnifiedIndexIncrement({
    codexHome: root,
    indexFile: join(root, "index.sqlite"),
    secretFile: join(root, "salt"),
    contractVersion: CONTRACT,
  });
  const readTiers = () => {
    const database = openLocalUnifiedIndex(join(root, "index.sqlite"), { readOnly: true });
    try {
      return {
        rows: tierRows(database),
        carries: database.prepare(
          "SELECT carry_tier_raw AS raw FROM source_cursor ORDER BY raw",
        ).all().map((row) => row.raw),
      };
    } finally {
      database.close();
    }
  };
  const forkFile = (name, sessionId) => [
    sessionMeta(sessionId, { parentId: "session-parent", threadSource: "subagent" }),
    turnContext(`${name}`, "gpt-5.6-sol"),
    tokenCount(`${name.replace(".000Z", ".100Z")}`, usage(100, 10), usage(100, 10)),
    tokenCount(`${name.replace(".000Z", ".200Z")}`, usage(200, 20), usage(100, 10)),
  ];
  try {
    const first = await ingest();
    assert.equal(first.insertedUsageEvents, 1);

    // Pass 2: the first fork appears. The parent is re-scanned once for its
    // durable snapshot set, so the seed comes from THIS pass's derived state.
    await writeFile(
      join(sessions, "rollout-2026-07-25T01-00-00-child.jsonl"),
      `${forkFile("2026-07-25T01:00:00.000Z", "session-child").join("\n")}\n`,
    );
    const second = await ingest();
    assert.equal(second.sourcesRescanned, 2);
    assert.equal(second.insertedUsageEvents, 1);
    assert.deepEqual(readTiers().rows, [
      { model: "gpt-5.6-sol", speed: "fast", source: "rollout_thread_settings", raw: "priority" },
      { model: "gpt-5.6-sol", speed: "fast", source: "lineage_inherited", raw: "priority" },
    ]);

    // Pass 3: a second fork, with the parent's set durable — the parent is
    // NOT re-scanned, so the seed can only come from its persisted cursor.
    await writeFile(
      join(sessions, "rollout-2026-07-25T02-00-00-second.jsonl"),
      `${forkFile("2026-07-25T02:00:00.000Z", "session-second").join("\n")}\n`,
    );
    const third = await ingest();
    assert.equal(third.sourcesRescanned, 1, "only the new fork is scanned");
    assert.equal(third.insertedUsageEvents, 1);
    const afterThird = readTiers();
    assert.deepEqual(afterThird.rows[2], {
      model: "gpt-5.6-sol",
      speed: "fast",
      source: "lineage_inherited",
      raw: "priority",
    });
    // Provenance is never persisted as an own observation: only the parent's
    // cursor carries a tier.
    assert.deepEqual(afterThird.carries, [null, null, "priority"]);

    // Pass 4: the first fork's file grows. Its cursor carries no tier — it
    // never declared — so the resumed segment re-derives the lineage seed and
    // the appended turn keeps lineage_inherited, exactly as a whole-file
    // rescan would label it.
    await appendFile(
      join(sessions, "rollout-2026-07-25T01-00-00-child.jsonl"),
      `${tokenCountTotalOnly("2026-07-25T01:00:05.000Z", usage(300, 30))}\n`,
    );
    const fourth = await ingest();
    assert.equal(fourth.sourcesResumed, 1);
    assert.equal(fourth.insertedUsageEvents, 1);
    const afterFourth = readTiers();
    assert.deepEqual(afterFourth.rows[3], {
      model: "gpt-5.6-sol",
      speed: "fast",
      source: "lineage_inherited",
      raw: "priority",
    });
    assert.deepEqual(afterFourth.carries, [null, null, "priority"]);
  } finally {
    await rm(root, { recursive: true });
  }
});

test("an inherited Fast turn reaches Fast pricing through the speed crossing", async () => {
  // Pricing keys off codex_speed_mode alone; lineage_inherited is provenance.
  // The child's inherited-Fast turn must land in the fast speed bucket of the
  // windowed repricing with a real nonzero priced cost.
  const { root } = await corpus({
    "rollout-2026-07-25T00-00-00-parent.jsonl": [
      sessionMeta("session-parent"),
      turnContext("2026-07-25T00:00:00.000Z", "gpt-5.6-sol"),
      threadSettings("2026-07-25T00:00:00.500Z", "priority"),
      tokenCount("2026-07-25T00:00:01.000Z", usage(1_000_000, 100_000), usage(1_000_000, 100_000)),
    ],
    "rollout-2026-07-25T01-00-00-child.jsonl": [
      sessionMeta("session-child", { parentId: "session-parent", threadSource: "subagent" }),
      tokenCount("2026-07-25T01:00:00.000Z", usage(1_000_000, 100_000), usage(1_000_000, 100_000)),
      turnContext("2026-07-25T01:00:01.000Z", "gpt-5.6-sol"),
      tokenCount("2026-07-25T01:00:02.000Z", usage(2_000_000, 200_000), usage(1_000_000, 100_000)),
    ],
  });
  try {
    await build(root);
    const breakdown = await readLocalUnifiedWindowBreakdown({
      indexFile: join(root, "index.sqlite"),
      fromMs: Date.parse("2026-07-25T00:00:00.000Z"),
      toMs: Date.parse("2026-07-25T02:00:00.000Z"),
    });
    assert.equal(breakdown.status, "available");
    // The parent's own-declared Fast turn and the child's inherited one.
    assert.equal(breakdown.fastEvents, 2);
    assert.equal(breakdown.bySpeed.fast.events, 2);
    assert.ok(breakdown.bySpeed.fast.costUsd > 0, "inherited Fast is priced, not unknown");
    assert.equal(breakdown.bySpeed.unknown, undefined, "no turn fell back to unknown speed");
  } finally {
    await rm(root, { recursive: true });
  }
});

// ---------------------------------------------------------------------------
// KC-3: guarded model tokens (schema 14, parser v24) and the pass-through epoch
// ---------------------------------------------------------------------------

const MODEL_TOKEN_EPOCH_FILE = "local-unified-index-model-token-epoch-v1";
// Directory modes deny creation only for an ordinary POSIX user.
const CAN_DENY_DIRECTORY_WRITES = process.platform !== "win32"
  && (typeof process.getuid !== "function" || process.getuid() !== 0);

function canonicalEpochText(day) {
  return `${JSON.stringify({
    passThroughFromDay: day,
    schemaVersion: "local-unified-index-model-token-epoch-v1",
  })}\n`;
}

function publishedEpochMeta(indexFile) {
  const database = new DatabaseSync(indexFile, { readOnly: true });
  try {
    return database.prepare("SELECT value FROM meta WHERE key = ?")
      .get(LOCAL_UNIFIED_INDEX_MODEL_TOKEN_EPOCH_META_KEY)?.value ?? null;
  } finally {
    database.close();
  }
}

function currentGenerationId(indexFile) {
  const database = new DatabaseSync(indexFile, { readOnly: true });
  try {
    return Number(database.prepare(
      "SELECT value FROM meta WHERE key = 'current_generation_id'",
    ).get()?.value);
  } finally {
    database.close();
  }
}

function epochCandidates(maxObservedDay = null) {
  // A mint happens at the finalize call; accept a UTC midnight crossing
  // between the two bounds rather than racing the clock.
  return [Date.now(), Date.now() + 86_400_000].map((nowMs) => (
    localUnifiedIndexModelTokenEpochCandidate({ nowMs, maxObservedDay })
  ));
}

function ingestKc3(root, extra = {}) {
  return ingestLocalUnifiedIndexIncrement({
    codexHome: root,
    indexFile: join(root, "index.sqlite"),
    secretFile: join(root, "salt"),
    contractVersion: CONTRACT,
    ...extra,
  });
}

function oneModelRollout(sessionId, timestamp, model) {
  const lines = [sessionMeta(sessionId)];
  if (model !== undefined) lines.push(turnContext(timestamp, model));
  lines.push(tokenCount(
    timestamp.replace(/:00\.000Z$/u, ":01.000Z"),
    usage(100, 10),
    usage(100, 10),
  ));
  return lines;
}

// Rewrite a current index into the exact 0.1.28 (schema 12, parser v20)
// physical shape: no model_token table, no usage_event.model_token_id column,
// no epoch meta, v12 compatibility. Rows and every other table are unchanged.
function downgradeToSchema12(indexFile) {
  const database = new DatabaseSync(indexFile, { enableForeignKeyConstraints: false });
  try {
    const usageSql = database.prepare(
      "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'usage_event'",
    ).get().sql;
    const v12UsageSql = usageSql.replace(
      /,\s*-- NULL for rows written before parser v24[\s\S]*?model_token_id INTEGER REFERENCES model_token\)/u,
      ")",
    );
    assert.notEqual(v12UsageSql, usageSql);
    assert.doesNotMatch(v12UsageSql, /model_token/u);
    const usageIndexes = database.prepare(`
      SELECT sql FROM sqlite_master
      WHERE type = 'index' AND tbl_name = 'usage_event' AND sql IS NOT NULL
      ORDER BY name`).all().map((row) => row.sql);
    const columns = database.prepare("PRAGMA table_info(usage_event)").all()
      .map((row) => row.name).filter((name) => name !== "model_token_id");
    database.exec("PRAGMA legacy_alter_table=ON");
    database.exec("BEGIN IMMEDIATE");
    database.exec("ALTER TABLE usage_event RENAME TO usage_event_v14");
    database.exec(v12UsageSql);
    database.exec(`INSERT INTO usage_event(${columns.join(", ")})
      SELECT ${columns.join(", ")} FROM usage_event_v14`);
    database.exec("DROP TABLE usage_event_v14");
    for (const sql of usageIndexes) database.exec(sql);
    database.exec("DROP TABLE model_token");
    database.prepare("DELETE FROM meta WHERE key = ?")
      .run(LOCAL_UNIFIED_INDEX_MODEL_TOKEN_EPOCH_META_KEY);
    database.exec(`
      UPDATE meta SET value = '12' WHERE key LIKE 'compatibility_%';
      UPDATE parser_version
        SET parser_version = replace(parser_version, 'unified-rollout-typed-v24', 'unified-rollout-typed-v20');
    `);
    database.exec("COMMIT");
    database.exec("PRAGMA user_version=12");
    assert.equal(database.prepare("PRAGMA quick_check").get().quick_check, "ok");
    assert.deepEqual(database.prepare("PRAGMA foreign_key_check").all(), []);
  } finally {
    database.close();
  }
}

function tableSnapshot(indexFile) {
  const database = new DatabaseSync(indexFile, { readOnly: true });
  try {
    const encode = (row) => JSON.stringify(row, (_key, value) => (
      value instanceof Uint8Array ? Buffer.from(value).toString("hex") : value));
    return Object.fromEntries(database.prepare(`SELECT name FROM sqlite_master
      WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name`).all()
      .map(({ name }) => [name, database.prepare(`SELECT * FROM "${name}"`).all()
        .map((row) => ({ ...row }))
        .filter((row) => name !== "meta" || !row.key.startsWith("compatibility_"))
        .sort((left, right) => (encode(left) < encode(right) ? -1 : encode(left) > encode(right) ? 1 : 0))]));
  } finally {
    database.close();
  }
}

test("modelDeclaration agrees with the reviewed catalog after the wire grammar check", () => {
  const compiledIds = REVIEWED_MODEL_CATALOG.map(model => model.id);
  assert.ok(compiledIds.length > 0);
  const corpus = [
    ...compiledIds,
    ...compiledIds.map((id) => id.toUpperCase()),
    ...compiledIds.map((id) => `${id}-unreviewed`),
    "gpt-5.3-codex-sparK", "", null, undefined, "x".repeat(64), "x".repeat(65),
    "acme/deploy", "accountScopeId", "um_session_x", "participantId", 7,
  ];
  for (const value of corpus) {
    const declaration = modelDeclaration(value);
    const inGrammar = typeof value === "string" && /^[A-Za-z0-9._:-]{1,64}$/u.test(value);
    const model = inGrammar && REVIEWED_MODEL_CATALOG.find(row => row.id === value.toLowerCase());
    const recognition = model ? { status: "recognized", model }
      : inGrammar ? { status: "unseen", token: value }
      : { status: value == null || value === "" ? "missing" : "unrecognized" };
    const label = String(value);
    if (recognition.status === "recognized") {
      assert.deepEqual(declaration, {
        modelId: recognition.model.id,
        recognition: "recognized",
        tokenDisposition: "wire_token",
        token: value,
      }, label);
    } else if (recognition.status === "unseen") {
      assert.deepEqual(declaration, {
        modelId: "unknown",
        recognition: "unrecognized",
        tokenDisposition: "wire_token",
        token: recognition.token,
      }, label);
    } else if (recognition.status === "unrecognized") {
      assert.deepEqual(declaration, {
        modelId: "unknown",
        recognition: "unrecognized",
        tokenDisposition: "out_of_grammar",
        token: null,
      }, label);
    } else {
      assert.equal(recognition.status, "missing", label);
      assert.equal(declaration.recognition, "missing", label);
      assert.equal(declaration.tokenDisposition, null, label);
    }
  }
});

test("model_token CHECK agrees with guardCatalogToken, including NUL-bearing values", async () => {
  const root = await mkdtemp(join(tmpdir(), "unified-index-token-check-"));
  const indexFile = join(root, "index.sqlite");
  const database = openLocalUnifiedIndex(indexFile, { readOnly: false, create: true });
  try {
    const values = [
      "gpt-7-preview", "GPT-7:v1.0_x", "-lead", "x".repeat(63), "x".repeat(64),
      "x".repeat(65), "a b", "a/b", "é", "", "]", "^", "\\", "*", "[ab]", "`",
      "\t", "\n", "ſ", "K", "x\u0000y", "\u0000", "a\u0000",
      `${"x".repeat(63)}\u0000`, `${"x".repeat(64)}\u0000`,
    ];
    const insert = database.prepare(
      "INSERT INTO model_token(disposition, token) VALUES (?, ?)",
    );
    let mismatches = 0;
    for (const value of values) {
      database.exec("SAVEPOINT token_check");
      let accepted = true;
      try {
        insert.run("wire_token", value);
      } catch (error) {
        assert.match(String(error?.message), /CHECK constraint failed/u);
        accepted = false;
      }
      database.exec("ROLLBACK TO token_check");
      database.exec("RELEASE token_check");
      const expected = guardCatalogToken(value).status === "token";
      if (accepted !== expected) mismatches += 1;
      assert.equal(accepted, expected, JSON.stringify(value));
    }
    assert.equal(mismatches, 0);
    const outOfGrammar = database.prepare(`INSERT INTO model_token(disposition, token)
      VALUES ('out_of_grammar', ?) ON CONFLICT(disposition, token) DO NOTHING`);
    outOfGrammar.run("");
    outOfGrammar.run("");
    assert.throws(() => outOfGrammar.run("acme/deploy"), /CHECK constraint failed/u);
    assert.throws(() => insert.run("unknown_disposition", "x"), /CHECK constraint failed/u);
    assert.deepEqual(database.prepare(
      "SELECT disposition, token FROM model_token",
    ).all().map((row) => ({ ...row })), [{ disposition: "out_of_grammar", token: "" }]);
  } finally {
    database.close();
    await rm(root, { recursive: true });
  }
});

test("the writer stores guarded names and never out-of-grammar text", async () => {
  const outside = ["acme/deploy", "a".repeat(65), "gpt-5.3-codex-sparK"];
  const { root } = await corpus({
    "rollout-2026-07-25T00-00-00-sol.jsonl": oneModelRollout("session-sol", "2026-07-25T00:00:00.000Z", "gpt-5.6-sol"),
    "rollout-2026-07-25T01-00-00-nova.jsonl": oneModelRollout("session-nova", "2026-07-25T01:00:00.000Z", "Nova-9:preview"),
    "rollout-2026-07-25T02-00-00-slash.jsonl": oneModelRollout("session-slash", "2026-07-25T02:00:00.000Z", outside[0]),
    "rollout-2026-07-25T03-00-00-long.jsonl": oneModelRollout("session-long", "2026-07-25T03:00:00.000Z", outside[1]),
    "rollout-2026-07-25T04-00-00-kelvin.jsonl": oneModelRollout("session-kelvin", "2026-07-25T04:00:00.000Z", outside[2]),
  });
  const indexFile = join(root, "index.sqlite");
  try {
    await build(root);
    const database = openLocalUnifiedIndex(indexFile, { readOnly: true });
    try {
      assert.deepEqual(database.prepare(`SELECT disposition, token FROM model_token
        ORDER BY disposition, token`).all().map((row) => ({ ...row })), [
        { disposition: "out_of_grammar", token: "" },
        { disposition: "wire_token", token: "Nova-9:preview" },
        { disposition: "wire_token", token: "gpt-5.6-sol" },
      ]);
      assert.deepEqual(database.prepare(`SELECT u.observed_at_ms, m.model_id, m.recognition,
          mt.disposition, mt.token
        FROM usage_event u JOIN model m ON m.id = u.model_id
        LEFT JOIN model_token mt ON mt.id = u.model_token_id
        ORDER BY u.observed_at_ms`).all().map(({ observed_at_ms: _ignored, ...row }) => ({ ...row })), [
        { model_id: "gpt-5.6-sol", recognition: "recognized", disposition: "wire_token", token: "gpt-5.6-sol" },
        { model_id: "unknown", recognition: "unrecognized", disposition: "wire_token", token: "Nova-9:preview" },
        { model_id: "unknown", recognition: "unrecognized", disposition: "out_of_grammar", token: "" },
        { model_id: "unknown", recognition: "unrecognized", disposition: "out_of_grammar", token: "" },
        { model_id: "unknown", recognition: "unrecognized", disposition: "out_of_grammar", token: "" },
      ]);
      // source_cursor.carry_model is the pre-existing raw resume field (R12);
      // every fact and dimension table must stay free of out-of-grammar text.
      for (const table of ["usage_event", "model", "model_token"]) {
        const text = JSON.stringify(database.prepare(`SELECT * FROM ${table}`).all(),
          (_key, value) => (value instanceof Uint8Array ? Buffer.from(value).toString("hex") : value));
        for (const value of outside) assert.equal(text.includes(value), false, `${table} holds out-of-grammar text`);
        assert.equal(text.includes("K"), false, `${table} holds U+212A`);
      }
    } finally {
      database.close();
    }
  } finally {
    await rm(root, { recursive: true });
  }
});

test("UNIFIED_MODEL_EVIDENCE_SQL resolves each disposition", async () => {
  const { root } = await corpus({
    "rollout-2026-07-25T00-00-00-sol.jsonl": oneModelRollout("session-sol", "2026-07-25T00:00:00.000Z", "GPT-5.6-SOL"),
    "rollout-2026-07-25T01-00-00-nova.jsonl": oneModelRollout("session-nova", "2026-07-25T01:00:00.000Z", "Nova-9:preview"),
    "rollout-2026-07-25T02-00-00-slash.jsonl": oneModelRollout("session-slash", "2026-07-25T02:00:00.000Z", "acme/deploy"),
    "rollout-2026-07-25T03-00-00-missing.jsonl": oneModelRollout("session-missing", "2026-07-25T03:00:00.000Z", undefined),
    "rollout-2026-07-25T04-00-00-legacy.jsonl": oneModelRollout("session-legacy", "2026-07-25T04:00:00.000Z", "Legacy-7"),
  });
  const indexFile = join(root, "index.sqlite");
  try {
    await build(root);
    const writable = new DatabaseSync(indexFile);
    try {
      // A row retained from before parser v24 carries no token.
      writable.prepare(`UPDATE usage_event SET model_token_id = NULL
        WHERE observed_at_ms = ?`).run(Date.parse("2026-07-25T04:00:01.000Z"));
    } finally {
      writable.close();
    }
    const database = openLocalUnifiedIndex(indexFile, { readOnly: true });
    try {
      assert.equal(UNIFIED_MODEL_EVIDENCE_JOIN, "LEFT JOIN model_token mt ON mt.id = u.model_token_id");
      // `model.recognition` is per interned id, so only `recognized` is exact;
      // the evidence expression depends on nothing else from that column.
      const rows = database.prepare(`SELECT ${UNIFIED_MODEL_EVIDENCE_SQL} AS evidence,
          m.model_id AS modelId, mt.disposition AS disposition
        FROM usage_event u JOIN model m ON m.id = u.model_id
        ${UNIFIED_MODEL_EVIDENCE_JOIN}
        ORDER BY u.observed_at_ms`).all().map((row) => ({ ...row }));
      assert.deepEqual(rows, [
        // recognized (declared as a case variant) -> the catalog id
        { evidence: "gpt-5.6-sol", modelId: "gpt-5.6-sol", disposition: "wire_token" },
        // in-grammar but unreviewed -> the guarded token
        { evidence: "Nova-9:preview", modelId: "unknown", disposition: "wire_token" },
        // out of grammar -> the stored dimension, never text
        { evidence: "unknown", modelId: "unknown", disposition: "out_of_grammar" },
        // missing declaration -> no token row
        { evidence: "unknown", modelId: "unknown", disposition: null },
        // legacy row retained without a token
        { evidence: "unknown", modelId: "unknown", disposition: null },
      ]);
    } finally {
      database.close();
    }
  } finally {
    await rm(root, { recursive: true });
  }
});

test("the v12 index migrates additively to v14 and fences v12 access", async () => {
  const { root } = await corpus({
    "rollout-2026-07-25T00-00-00-v12.jsonl": oneModelRollout("session-v12", "2026-07-25T00:00:00.000Z", "gpt-5.6-sol"),
  });
  const indexFile = join(root, "index.sqlite");
  try {
    await build(root);
    downgradeToSchema12(indexFile);
    const before = tableSnapshot(indexFile);
    assert.equal(Object.hasOwn(before, "model_token"), false);
    assert.equal(Object.hasOwn(before.usage_event[0], "model_token_id"), false);

    const migrated = openLocalUnifiedIndex(indexFile);
    try {
      assert.equal(migrated.prepare("PRAGMA user_version").get().user_version, 14);
      assert.deepEqual(migrated.prepare(`SELECT value FROM meta
        WHERE key LIKE 'compatibility_%' ORDER BY key`).all().map((row) => row.value), ["14", "14", "14"]);
      assert.equal(migrated.prepare("PRAGMA quick_check").get().quick_check, "ok");
      assert.deepEqual(migrated.prepare("PRAGMA foreign_key_check").all(), []);
      // A migration never stamps the epoch; only a publication does.
      assert.equal(readLocalUnifiedIndexModelTokenEpochMeta(migrated), null);
    } finally {
      migrated.close();
    }
    const after = tableSnapshot(indexFile);
    assert.deepEqual(after.model_token, []);
    assert.deepEqual(Object.keys(after).filter((name) => !Object.hasOwn(before, name)), ["model_token"]);
    for (const [name, rows] of Object.entries(before)) {
      const expected = name === "usage_event"
        ? rows.map((row) => ({ ...row, model_token_id: null }))
        : rows;
      assert.deepEqual(after[name], expected, name);
    }

    // The 0.1.28 reader and writer (fixed v12 capability) refuse the v14
    // index without changing a byte.
    let legacyReaderSource = await readFile(new URL("../src/local-unified-index.js", import.meta.url), "utf8");
    let changedConstants = 0;
    legacyReaderSource = legacyReaderSource.replace(
      /export const (LOCAL_UNIFIED_INDEX_(?:USER_VERSION|MINIMUM_READER_USER_VERSION|MINIMUM_WRITER_USER_VERSION)) = 14;/gu,
      (_match, name) => { changedConstants += 1; return `export const ${name} = 12;`; },
    ).replace('"./platform/index.js"', JSON.stringify(new URL("../src/platform/index.js", import.meta.url).href));
    assert.equal(changedConstants, 3);
    const legacyReader = await import(`data:text/javascript;base64,${Buffer.from(legacyReaderSource).toString("base64")}`);
    const bytesBeforeRefusal = await readFile(indexFile);
    for (const readOnly of [true, false]) {
      assert.throws(() => legacyReader.openLocalUnifiedIndex(indexFile, { readOnly }), (error) => {
        assert.equal(error.code, "local_unified_index_schema_newer");
        assert.equal(error.compatibility.supportedUserVersion, 12);
        assert.equal(error.compatibility.requiredUserVersion, 14);
        assert.equal(error.compatibility.accessMode, readOnly ? "read" : "write");
        return true;
      });
      assert.deepEqual(await readFile(indexFile), bytesBeforeRefusal);
    }
  } finally {
    await rm(root, { recursive: true });
  }
});

test("parser v24 backfills tokens for present sources and keeps absent-source rows legacy", async () => {
  const presentName = "rollout-2026-07-25T00-00-00-present-token.jsonl";
  const absentName = "rollout-2026-07-25T01-00-00-absent-token.jsonl";
  const { root, sessions } = await corpus({
    [presentName]: oneModelRollout("session-present-token", "2026-07-25T00:00:00.000Z", "Nova-9:preview"),
    [absentName]: oneModelRollout("session-absent-token", "2026-07-25T01:00:00.000Z", "gpt-5.6-sol"),
  });
  const indexFile = join(root, "index.sqlite");
  const epochFile = join(root, MODEL_TOKEN_EPOCH_FILE);
  const facts = (database) => database.prepare(`SELECT u.observed_at_ms, m.model_id,
      p.parser_version, mt.disposition, mt.token
    FROM usage_event u JOIN model m ON m.id = u.model_id
    JOIN parser_version p ON p.id = u.parser_version_id
    LEFT JOIN model_token mt ON mt.id = u.model_token_id
    ORDER BY u.observed_at_ms`).all().map((row) => ({ ...row }));
  try {
    await ingestKc3(root);
    downgradeToSchema12(indexFile);
    await rm(epochFile);
    await rm(join(sessions, absentName));
    const candidates = epochCandidates("2026-07-25");

    const upgraded = await ingestKc3(root);
    assert.equal(upgraded.rebuilt, undefined, "v12 keeps the additive staged migration");
    assert.equal(upgraded.sourcesReparsedForParserVersion, 1);
    assert.equal(upgraded.totalUsageEvents, 2);
    const database = openLocalUnifiedIndex(indexFile, { readOnly: true });
    try {
      assert.equal(database.prepare("PRAGMA user_version").get().user_version, 14);
      assert.deepEqual(facts(database).map(({ observed_at_ms: _ignored, ...row }) => row), [
        { model_id: "unknown", parser_version: LOCAL_UNIFIED_INDEX_PARSER_VERSION,
          disposition: "wire_token", token: "Nova-9:preview" },
        { model_id: "gpt-5.6-sol", parser_version: "unified-rollout-typed-v20",
          disposition: null, token: null },
      ]);
    } finally {
      database.close();
    }
    // The first v14 publication minted the epoch and only then created the
    // durable copy.
    const epoch = publishedEpochMeta(indexFile);
    assert.ok(candidates.includes(epoch), epoch);
    assert.deepEqual(await inspectLocalUnifiedIndexModelTokenEpochFile(epochFile), { state: "valid", day: epoch });
    assert.equal(await readFile(epochFile, "utf8"), canonicalEpochText(epoch));

    const repeated = await ingestKc3(root);
    assert.equal(repeated.unchanged, true);
    assert.equal(publishedEpochMeta(indexFile), epoch);
  } finally {
    await rm(root, { recursive: true });
  }
});

test("epoch plan table: carry, restore, mint and refuse exactly as specified", () => {
  const L = "2026-10-12";
  const F = "2026-11-01";
  const valid = (day) => ({ state: "valid", day });
  const present = (meta, maxObservedDay = "2026-10-11") => ({ state: "present", meta, maxObservedDay });
  const absentFile = { state: "absent" };
  const invalidFile = { state: "invalid" };
  const plan = (file, live) => ({ ...planLocalUnifiedIndexModelTokenEpoch({ file, live }) });
  const result = (stamp, mint, restoreFile, maxObservedDay) => ({ stamp, mint, restoreFile, maxObservedDay });
  for (const maxObservedDay of ["2026-10-11", null, "failed"]) {
    // live meta valid L: always carried, never changed.
    assert.deepEqual(plan(absentFile, present(valid(L), maxObservedDay)), result(L, false, true, maxObservedDay));
    assert.deepEqual(plan(valid(L), present(valid(L), maxObservedDay)), result(L, false, false, maxObservedDay));
    assert.deepEqual(plan(valid(F), present(valid(L), maxObservedDay)), result(L, false, false, maxObservedDay));
    assert.deepEqual(plan(invalidFile, present(valid(L), maxObservedDay)), result(L, false, false, maxObservedDay));
    // live meta invalid: nothing stamped (a clone keeps its bytes).
    for (const file of [absentFile, valid(F), invalidFile]) {
      assert.deepEqual(plan(file, present({ state: "invalid" }, maxObservedDay)), result(null, false, false, maxObservedDay));
    }
    // live meta failed: only a valid file restores (insert only if absent).
    assert.deepEqual(plan(valid(F), present({ state: "failed" }, maxObservedDay)), result(F, false, false, maxObservedDay));
    assert.deepEqual(plan(absentFile, present({ state: "failed" }, maxObservedDay)), result(null, false, false, maxObservedDay));
    assert.deepEqual(plan(invalidFile, present({ state: "failed" }, maxObservedDay)), result(null, false, false, maxObservedDay));
    // live meta absent.
    assert.deepEqual(plan(valid(F), present({ state: "absent" }, maxObservedDay)), result(F, false, false, maxObservedDay));
    assert.deepEqual(plan(invalidFile, present({ state: "absent" }, maxObservedDay)), result(null, false, false, maxObservedDay));
  }
  assert.deepEqual(plan(absentFile, present({ state: "absent" }, "2026-10-11")), result(null, true, true, "2026-10-11"));
  assert.deepEqual(plan(absentFile, present({ state: "absent" }, null)), result(null, true, true, null));
  // No mint when the latest observed day could not be read.
  assert.deepEqual(plan(absentFile, present({ state: "absent" }, "failed")), result(null, false, false, "failed"));
  // No live index.
  assert.deepEqual(plan(valid(F), { state: "absent" }), result(F, false, false, null));
  assert.deepEqual(plan(absentFile, { state: "absent" }), result(null, true, true, null));
  assert.deepEqual(plan(invalidFile, { state: "absent" }), result(null, false, false, null));
  // Malformed inputs fail toward "no mint": unknown file shapes are invalid,
  // unknown meta shapes are failed.
  assert.deepEqual(plan({ state: "valid", day: "2026-02-30" }, { state: "absent" }), result(null, false, false, null));
  assert.deepEqual(plan(undefined, present(undefined)), result(null, false, false, "2026-10-11"));
  assert.equal(Object.isFrozen(planLocalUnifiedIndexModelTokenEpoch({ file: absentFile, live: { state: "absent" } })), true);

  // Candidate: the first UTC day strictly after max(today, latest day).
  const noon = Date.parse("2026-10-11T12:00:00.000Z");
  assert.equal(localUnifiedIndexModelTokenEpochCandidate({ nowMs: noon, maxObservedDay: null }), "2026-10-12");
  assert.equal(localUnifiedIndexModelTokenEpochCandidate({ nowMs: noon, maxObservedDay: "2026-07-25" }), "2026-10-12");
  assert.equal(localUnifiedIndexModelTokenEpochCandidate({ nowMs: noon, maxObservedDay: "2030-01-01" }), "2030-01-02");
  assert.equal(localUnifiedIndexModelTokenEpochCandidate({
    nowMs: Date.parse("2026-12-31T23:59:59.999Z"),
    maxObservedDay: null,
  }), "2027-01-01");
  // Clamped: 9999-12-31 keeps every representable day legacy.
  assert.equal(localUnifiedIndexModelTokenEpochCandidate({ nowMs: noon, maxObservedDay: "9999-12-31" }), "9999-12-31");
  assert.throws(() => localUnifiedIndexModelTokenEpochCandidate({ nowMs: Number.NaN }), TypeError);
  assert.throws(() => localUnifiedIndexModelTokenEpochCandidate({ nowMs: noon, maxObservedDay: "failed" }), TypeError);
  assert.equal(localUnifiedIndexModelTokenEpochStamp({ mint: false, stamp: L }), L);
  assert.equal(localUnifiedIndexModelTokenEpochStamp({ mint: true, stamp: null, maxObservedDay: "2030-01-01" }, noon), "2030-01-02");
  assert.equal(localUnifiedIndexModelTokenEpochStamp({ mint: false, stamp: null }), null);
});

test("epoch evidence reads meta and the latest observed day independently and never throws", () => {
  const database = new DatabaseSync(":memory:");
  try {
    assert.deepEqual(readLocalUnifiedIndexModelTokenEpochEvidence(database), {
      state: "present",
      meta: { state: "absent" },
      maxObservedDay: null,
    });
    database.exec(`
      CREATE TABLE meta(key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
      CREATE TABLE usage_event(observed_at_ms INTEGER NOT NULL) STRICT;
      CREATE TABLE quota_observation(observed_at_ms INTEGER NOT NULL) STRICT;
    `);
    database.prepare("INSERT INTO usage_event VALUES (?)").run(Date.parse("2026-07-25T23:59:59.999Z"));
    database.prepare("INSERT INTO quota_observation VALUES (?)").run(Date.parse("2026-07-26T00:00:00.000Z"));
    // quota_occurrence is missing: it counts as no rows.
    assert.deepEqual(readLocalUnifiedIndexModelTokenEpochEvidence(database), {
      state: "present",
      meta: { state: "absent" },
      maxObservedDay: "2026-07-26",
    });
    database.prepare("INSERT INTO meta VALUES (?, ?)").run(LOCAL_UNIFIED_INDEX_MODEL_TOKEN_EPOCH_META_KEY, "2026-10-12");
    assert.deepEqual(readLocalUnifiedIndexModelTokenEpochEvidence(database).meta, { state: "valid", day: "2026-10-12" });
    database.prepare("UPDATE meta SET value = ? WHERE key = ?").run("2026-02-30", LOCAL_UNIFIED_INDEX_MODEL_TOKEN_EPOCH_META_KEY);
    assert.deepEqual(readLocalUnifiedIndexModelTokenEpochEvidence(database).meta, { state: "invalid" });
    // Far-future evidence is clamped to the last representable day.
    database.prepare("INSERT INTO usage_event VALUES (?)").run(Date.parse("9999-12-31T00:00:00.000Z") + 10 * 86_400_000);
    assert.equal(readLocalUnifiedIndexModelTokenEpochEvidence(database).maxObservedDay, "9999-12-31");
  } finally {
    database.close();
  }
  const stub = ({ failMeta = false, failMax = false } = {}) => ({
    prepare(sql) {
      if (failMeta && /FROM meta\b/u.test(sql)) throw new Error("synthetic meta failure");
      if (failMax && /MAX\(observed_at_ms\)/u.test(sql)) throw new Error("synthetic max failure");
      return {
        get() {
          if (/sqlite_master/u.test(sql)) return { present: 1 };
          if (/FROM meta\b/u.test(sql)) return { value: "2026-10-12" };
          return { value: Date.parse("2026-07-25T00:00:00.000Z") };
        },
      };
    },
  });
  assert.deepEqual(readLocalUnifiedIndexModelTokenEpochEvidence(stub({ failMeta: true })), {
    state: "present",
    meta: { state: "failed" },
    maxObservedDay: "2026-07-25",
  });
  assert.deepEqual(readLocalUnifiedIndexModelTokenEpochEvidence(stub({ failMax: true })), {
    state: "present",
    meta: { state: "valid", day: "2026-10-12" },
    maxObservedDay: "failed",
  });
  assert.deepEqual(readLocalUnifiedIndexModelTokenEpochEvidence({ prepare() { throw new Error("closed"); } }), {
    state: "present",
    meta: { state: "failed" },
    maxObservedDay: "failed",
  });
});

test("epoch file creation is atomic, owner-only and never rewrites", async () => {
  const root = await mkdtemp(join(tmpdir(), "unified-index-epoch-create-"));
  const outside = await mkdtemp(join(tmpdir(), "unified-index-epoch-outside-"));
  const epochFile = join(root, MODEL_TOKEN_EPOCH_FILE);
  try {
    assert.equal(defaultLocalUnifiedIndexModelTokenEpochPath(join(root, "salt")), epochFile);
    assert.equal(
      localUnifiedIndexModelTokenEpochFileBytes("2026-10-12").toString("utf8"),
      canonicalEpochText("2026-10-12"),
    );
    // Abandoned temps are removed; a symlink or a non-matching name is not.
    const abandoned = join(root, `.${MODEL_TOKEN_EPOCH_FILE}.0123456789abcdef.tmp`);
    await writeFile(abandoned, "torn", { mode: 0o600 });
    const decoyTarget = join(outside, "target");
    await writeFile(decoyTarget, "outside", { mode: 0o600 });
    const decoyLink = join(root, `.${MODEL_TOKEN_EPOCH_FILE}.fedcba9876543210.tmp`);
    await symlink(decoyTarget, decoyLink);
    const unrelated = join(root, `.${MODEL_TOKEN_EPOCH_FILE}.unrelated.tmp`);
    await writeFile(unrelated, "unrelated", { mode: 0o600 });

    assert.equal(await createLocalUnifiedIndexModelTokenEpochFile(epochFile, "2026-10-12"), "created");
    assert.equal(await readFile(epochFile, "utf8"), canonicalEpochText("2026-10-12"));
    const created = await lstat(epochFile);
    assert.equal(created.mode & 0o777, 0o600);
    assert.equal(created.nlink, 1);
    assert.deepEqual(await inspectLocalUnifiedIndexModelTokenEpochFile(epochFile), { state: "valid", day: "2026-10-12" });
    assert.deepEqual((await readdir(root)).sort(), [
      `.${MODEL_TOKEN_EPOCH_FILE}.fedcba9876543210.tmp`,
      `.${MODEL_TOKEN_EPOCH_FILE}.unrelated.tmp`,
      MODEL_TOKEN_EPOCH_FILE,
    ].sort());
    assert.equal((await lstat(decoyLink)).isSymbolicLink(), true);
    assert.equal(await readFile(decoyTarget, "utf8"), "outside");

    // Never rewritten: a second creation reports `exists` and changes nothing.
    const before = await lstat(epochFile);
    assert.equal(await createLocalUnifiedIndexModelTokenEpochFile(epochFile, "2026-10-13"), "exists");
    assert.equal(await readFile(epochFile, "utf8"), canonicalEpochText("2026-10-12"));
    const after = await lstat(epochFile);
    assert.deepEqual([after.ino, after.mtimeMs, after.nlink], [before.ino, before.mtimeMs, 1]);
    assert.equal((await readdir(root)).filter((name) => /^\.local-unified-index-model-token-epoch-v1\.[0-9a-f]{16}\.tmp$/u.test(name)
      && name !== `.${MODEL_TOKEN_EPOCH_FILE}.fedcba9876543210.tmp`).length, 0);

    // A symlink at the final path is never followed or replaced.
    const linkedRoot = await mkdtemp(join(tmpdir(), "unified-index-epoch-linked-"));
    try {
      const linkedEpoch = join(linkedRoot, MODEL_TOKEN_EPOCH_FILE);
      await symlink(decoyTarget, linkedEpoch);
      assert.equal(await createLocalUnifiedIndexModelTokenEpochFile(linkedEpoch, "2026-10-12"), "exists");
      assert.equal((await lstat(linkedEpoch)).isSymbolicLink(), true);
      assert.equal(await readFile(decoyTarget, "utf8"), "outside");
      assert.deepEqual(await inspectLocalUnifiedIndexModelTokenEpochFile(linkedEpoch), { state: "invalid" });
    } finally {
      await rm(linkedRoot, { recursive: true });
    }
    // An unwritable directory fails without throwing and leaves nothing.
    if (CAN_DENY_DIRECTORY_WRITES) {
      const lockedRoot = await mkdtemp(join(tmpdir(), "unified-index-epoch-locked-"));
      try {
        await chmod(lockedRoot, 0o500);
        assert.equal(await createLocalUnifiedIndexModelTokenEpochFile(join(lockedRoot, MODEL_TOKEN_EPOCH_FILE), "2026-10-12"), "failed");
        await chmod(lockedRoot, 0o700);
        assert.deepEqual(await readdir(lockedRoot), []);
      } finally {
        await chmod(lockedRoot, 0o700);
        await rm(lockedRoot, { recursive: true });
      }
    }
    await assert.rejects(createLocalUnifiedIndexModelTokenEpochFile(epochFile, "2026-02-30"), TypeError);
  } finally {
    await rm(root, { recursive: true });
    await rm(outside, { recursive: true });
  }
});

test("epoch inspection refuses torn, foreign or unsafe files", async () => {
  const root = await mkdtemp(join(tmpdir(), "unified-index-epoch-inspect-"));
  try {
    const path = (name) => join(root, name);
    assert.deepEqual(await inspectLocalUnifiedIndexModelTokenEpochFile(path("absent")), { state: "absent" });
    await writeFile(path("valid"), canonicalEpochText("2026-10-12"), { mode: 0o600 });
    assert.deepEqual(await inspectLocalUnifiedIndexModelTokenEpochFile(path("valid")), { state: "valid", day: "2026-10-12" });
    const invalidContents = {
      empty: "",
      extraKey: `${JSON.stringify({ passThroughFromDay: "2026-10-12", schemaVersion: LOCAL_UNIFIED_INDEX_MODEL_TOKEN_EPOCH_SCHEMA_VERSION, extra: 1 })}\n`,
      noNewline: canonicalEpochText("2026-10-12").trimEnd(),
      reordered: `${JSON.stringify({ schemaVersion: LOCAL_UNIFIED_INDEX_MODEL_TOKEN_EPOCH_SCHEMA_VERSION, passThroughFromDay: "2026-10-12" })}\n`,
      pretty: `${JSON.stringify({ passThroughFromDay: "2026-10-12", schemaVersion: LOCAL_UNIFIED_INDEX_MODEL_TOKEN_EPOCH_SCHEMA_VERSION }, null, 2)}\n`,
      impossibleDay: canonicalEpochText("2026-02-30"),
      foreignSchema: `${JSON.stringify({ passThroughFromDay: "2026-10-12", schemaVersion: "other-v1" })}\n`,
      notJson: "2026-10-12\n",
      oversized: `${canonicalEpochText("2026-10-12")}${" ".repeat(300)}`,
    };
    for (const [name, contents] of Object.entries(invalidContents)) {
      await writeFile(path(name), contents, { mode: 0o600 });
      assert.deepEqual(await inspectLocalUnifiedIndexModelTokenEpochFile(path(name)), { state: "invalid" }, name);
    }
    await writeFile(path("shared"), canonicalEpochText("2026-10-12"), { mode: 0o644 });
    await chmod(path("shared"), 0o644);
    assert.deepEqual(await inspectLocalUnifiedIndexModelTokenEpochFile(path("shared")), { state: "invalid" });
    await symlink(path("valid"), path("symlinked"));
    assert.deepEqual(await inspectLocalUnifiedIndexModelTokenEpochFile(path("symlinked")), { state: "invalid" });
    await writeFile(path("linked"), canonicalEpochText("2026-10-12"), { mode: 0o600 });
    await link(path("linked"), path("second-link"));
    assert.deepEqual(await inspectLocalUnifiedIndexModelTokenEpochFile(path("linked")), { state: "invalid" });
    await mkdir(path("directory"), { mode: 0o700 });
    assert.deepEqual(await inspectLocalUnifiedIndexModelTokenEpochFile(path("directory")), { state: "invalid" });
    if (process.platform !== "win32") {
      const fifo = spawnSync("mkfifo", ["-m", "600", path("fifo")]);
      assert.equal(fifo.status, 0);
      // Opened non-blocking: a FIFO with no writer is refused, never awaited.
      assert.deepEqual(await inspectLocalUnifiedIndexModelTokenEpochFile(path("fifo")), { state: "invalid" });
    }
    for (const bad of [null, undefined, "", "a\u0000b", 7]) {
      assert.deepEqual(await inspectLocalUnifiedIndexModelTokenEpochFile(bad), { state: "invalid" });
    }
  } finally {
    await rm(root, { recursive: true });
  }
});

test("the contribution epoch authority fails closed with closed reasons", async () => {
  const { root } = await corpus({
    "rollout-2026-07-25T00-00-00-authority.jsonl": oneModelRollout("session-authority", "2026-07-25T00:00:00.000Z", "gpt-5.6-sol"),
  });
  const indexFile = join(root, "index.sqlite");
  const epochFile = join(root, MODEL_TOKEN_EPOCH_FILE);
  const authority = async () => {
    const database = openLocalUnifiedIndex(indexFile, { readOnly: true });
    try {
      return await readLocalUnifiedIndexModelTokenEpochAuthority({ database, epochFile });
    } finally {
      database.close();
    }
  };
  const refused = (reason, retryable) => (error) => {
    assert.equal(error.code, "local_unified_index_model_token_epoch_unavailable");
    assert.equal(error.reason, reason);
    assert.equal(error.retryable, retryable);
    return true;
  };
  try {
    await ingestKc3(root);
    const epoch = publishedEpochMeta(indexFile);
    assert.equal(await authority(), epoch);
    // A missing file is restored by the next ingest; meta stays authoritative.
    await rm(epochFile);
    assert.equal(await authority(), epoch);
    await writeFile(epochFile, canonicalEpochText("2031-01-01"), { mode: 0o600 });
    await assert.rejects(authority(), refused("file_conflict", false));
    await writeFile(epochFile, "", { mode: 0o600 });
    await assert.rejects(authority(), refused("file_invalid", false));
    await rm(epochFile);
    const writable = new DatabaseSync(indexFile);
    try {
      writable.prepare("UPDATE meta SET value = 'not-a-day' WHERE key = ?").run(LOCAL_UNIFIED_INDEX_MODEL_TOKEN_EPOCH_META_KEY);
    } finally {
      writable.close();
    }
    await assert.rejects(authority(), refused("meta_invalid", false));
    const removed = new DatabaseSync(indexFile);
    try {
      removed.prepare("DELETE FROM meta WHERE key = ?").run(LOCAL_UNIFIED_INDEX_MODEL_TOKEN_EPOCH_META_KEY);
    } finally {
      removed.close();
    }
    await assert.rejects(authority(), refused("meta_missing", true));
  } finally {
    await rm(root, { recursive: true });
  }
});

test("ingest publishes despite every epoch fault and never changes the file", async () => {
  for (const fault of ["torn", "conflict", "malformed_meta"]) {
    const { root, sessions } = await corpus({
      "rollout-2026-07-25T00-00-00-fault.jsonl": oneModelRollout("session-fault", "2026-07-25T00:00:00.000Z", "gpt-5.6-sol"),
    });
    const indexFile = join(root, "index.sqlite");
    const epochFile = join(root, MODEL_TOKEN_EPOCH_FILE);
    try {
      await ingestKc3(root);
      const epoch = publishedEpochMeta(indexFile);
      if (fault === "torn") await writeFile(epochFile, "", { mode: 0o600 });
      if (fault === "conflict") await writeFile(epochFile, canonicalEpochText("2031-01-01"), { mode: 0o600 });
      if (fault === "malformed_meta") {
        const writable = new DatabaseSync(indexFile);
        try {
          writable.prepare("UPDATE meta SET value = 'not-a-day' WHERE key = ?").run(LOCAL_UNIFIED_INDEX_MODEL_TOKEN_EPOCH_META_KEY);
        } finally {
          writable.close();
        }
      }
      const fileBefore = await readFile(epochFile);
      const generationBefore = currentGenerationId(indexFile);
      await writeFile(join(sessions, "rollout-2026-07-25T01-00-00-fault-next.jsonl"),
        `${oneModelRollout("session-fault-next", "2026-07-25T01:00:00.000Z", "Nova-9:preview").join("\n")}\n`);
      const staged = await ingestKc3(root);
      assert.equal(staged.status, "ingested", fault);
      assert.notEqual(staged.unchanged, true, fault);
      assert.equal(staged.totalUsageEvents, 2, fault);
      assert.ok(currentGenerationId(indexFile) > generationBefore, fault);
      const unchanged = await ingestKc3(root);
      assert.equal(unchanged.status, "ingested", fault);
      assert.deepEqual(await readFile(epochFile), fileBefore, fault);
      assert.equal(publishedEpochMeta(indexFile), fault === "malformed_meta" ? "not-a-day" : epoch, fault);
    } finally {
      await rm(root, { recursive: true });
    }
  }
});

test("first v14 publication mints once and creates the file only after publication", async () => {
  const { root, sessions } = await corpus({
    "rollout-2026-07-25T00-00-00-mint.jsonl": oneModelRollout("session-mint", "2026-07-25T00:00:00.000Z", "gpt-5.6-sol"),
  });
  const stateDirectory = join(root, "state");
  const secretFile = join(stateDirectory, "salt");
  const indexFile = join(root, "index.sqlite");
  const epochFile = join(stateDirectory, MODEL_TOKEN_EPOCH_FILE);
  const ingest = () => ingestKc3(root, { secretFile });
  const lockFile = defaultLocalUnifiedIndexRecoveryLockPath(indexFile);
  try {
    // A crash before publication leaves neither an index nor an epoch file.
    await writeFile(lockFile, "synthetic recovery lock", { mode: 0o600 });
    await assert.rejects(ingest(), { code: "local_unified_index_recovery_in_progress" });
    await rm(lockFile);
    await assert.rejects(lstat(indexFile), { code: "ENOENT" });
    assert.deepEqual(await inspectLocalUnifiedIndexModelTokenEpochFile(epochFile), { state: "absent" });

    // A failure between publication and file creation leaves meta as the only
    // copy: the publication itself succeeds. Where a directory mode cannot
    // deny creation, the same state is reached by removing the new file.
    const candidates = epochCandidates(null);
    let published;
    if (CAN_DENY_DIRECTORY_WRITES) {
      await chmod(stateDirectory, 0o500);
      try {
        published = await ingest();
      } finally {
        await chmod(stateDirectory, 0o700);
      }
    } else {
      published = await ingest();
      await rm(epochFile);
    }
    assert.equal(published.status, "ingested");
    const epoch = publishedEpochMeta(indexFile);
    assert.ok(candidates.includes(epoch), epoch);
    assert.deepEqual(await inspectLocalUnifiedIndexModelTokenEpochFile(epochFile), { state: "absent" });

    // The unchanged fast path restores the durable copy from meta.
    const fast = await ingest();
    assert.equal(fast.unchanged, true);
    assert.deepEqual(await inspectLocalUnifiedIndexModelTokenEpochFile(epochFile), { state: "valid", day: epoch });

    // So does the staged path, and neither ever mints again.
    await rm(epochFile);
    await writeFile(join(sessions, "rollout-2026-07-25T01-00-00-mint-next.jsonl"),
      `${oneModelRollout("session-mint-next", "2026-07-25T01:00:00.000Z", "gpt-5.6-sol").join("\n")}\n`);
    const staged = await ingest();
    assert.notEqual(staged.unchanged, true);
    assert.deepEqual(await inspectLocalUnifiedIndexModelTokenEpochFile(epochFile), { state: "valid", day: epoch });
    assert.equal(publishedEpochMeta(indexFile), epoch);
  } finally {
    await chmod(stateDirectory, 0o700).catch(() => {});
    await rm(root, { recursive: true });
  }
});

test("every published generation carries the epoch across incremental, fast and cold paths", async () => {
  const { root, sessions } = await corpus({
    "rollout-2026-07-25T00-00-00-carry.jsonl": oneModelRollout("session-carry", "2026-07-25T00:00:00.000Z", "gpt-5.6-sol"),
  });
  const indexFile = join(root, "index.sqlite");
  const epochFile = join(root, MODEL_TOKEN_EPOCH_FILE);
  // A distinctive held value proves carriage: a fresh mint would be tomorrow.
  const held = "2031-01-01";
  try {
    await writeFile(epochFile, canonicalEpochText(held), { mode: 0o600 });
    const first = await ingestKc3(root);
    assert.equal(first.status, "ingested");
    assert.equal(publishedEpochMeta(indexFile), held);
    const fileBytes = await readFile(epochFile);

    await writeFile(join(sessions, "rollout-2026-07-25T01-00-00-carry-next.jsonl"),
      `${oneModelRollout("session-carry-next", "2026-07-25T01:00:00.000Z", "gpt-5.6-sol").join("\n")}\n`);
    const incremental = await ingestKc3(root);
    assert.notEqual(incremental.unchanged, true);
    assert.equal(publishedEpochMeta(indexFile), held);

    const fast = await ingestKc3(root);
    assert.equal(fast.unchanged, true);
    assert.equal(publishedEpochMeta(indexFile), held);

    const cold = await ingestKc3(root, { contractVersion: "usage-event-v0.2-kc3-synthetic" });
    assert.equal(cold.rebuilt, true);
    assert.equal(cold.rebuildReason, "contract_changed");
    assert.equal(publishedEpochMeta(indexFile), held);

    // A cold rebuild with no live index stamps the durable file's value.
    await rm(indexFile);
    const missing = await ingestKc3(root, { coldRebuildIfMissing: true });
    assert.equal(missing.rebuilt, true);
    assert.equal(missing.rebuildReason, "missing_index");
    assert.equal(publishedEpochMeta(indexFile), held);
    assert.deepEqual(await readFile(epochFile), fileBytes);

    // And a direct rebuild over a live index carries its meta even when the
    // durable copy is gone, then restores the copy.
    await rm(epochFile);
    await build(root);
    assert.equal(publishedEpochMeta(indexFile), held);
    assert.deepEqual(await readFile(epochFile), fileBytes);
  } finally {
    await rm(root, { recursive: true });
  }
});

// Inherited (parent-model fallback) rows: the model dimension keeps the
// resolver's reviewed id exactly as before parser v24, while the token is the
// parent's own declared name under the same guard as a direct row.
const INHERITED_DECLARATIONS = [
  {
    declared: "Nova-9:preview",
    parent: { model_id: "unknown", recognition: "unrecognized", disposition: "wire_token", token: "Nova-9:preview" },
    child: { model_id: "unknown", recognition: "unrecognized", disposition: "wire_token", token: "Nova-9:preview" },
  },
  {
    declared: "GPT-5.6-SOL",
    parent: { model_id: "gpt-5.6-sol", recognition: "recognized", disposition: "wire_token", token: "GPT-5.6-SOL" },
    child: { model_id: "gpt-5.6-sol", recognition: "recognized", disposition: "wire_token", token: "GPT-5.6-SOL" },
  },
  {
    declared: "acme/deploy",
    parent: { model_id: "unknown", recognition: "unrecognized", disposition: "out_of_grammar", token: "" },
    child: { model_id: "unknown", recognition: "unrecognized", disposition: "out_of_grammar", token: "" },
  },
  {
    // U+212A: the guard refuses the name for both rows. The inherited row's
    // model dimension keeps the resolver's pre-v24 reviewed id.
    declared: "gpt-5.3-codex-sparK",
    parent: { model_id: "unknown", recognition: "unrecognized", disposition: "out_of_grammar", token: "" },
    child: { model_id: "gpt-5.3-codex-spark", recognition: "recognized", disposition: "out_of_grammar", token: "" },
  },
];

for (const pipeline of ["serial rebuild", "worker rebuild", "incremental new child", "incremental resume"]) {
  test(`inherited rows keep the parent's guarded declared name: ${pipeline}`, async () => {
    for (const { declared, parent, child } of INHERITED_DECLARATIONS) {
      const label = `${pipeline} ${JSON.stringify(declared)}`;
      const parentName = canonicalRolloutName("2026-07-25T00-00-00", THREAD_ONE);
      const childName = canonicalRolloutName("2026-07-25T01-00-00", THREAD_TWO);
      const parentLines = [
        sessionMeta(THREAD_ONE),
        turnContext("2026-07-25T00:00:00.000Z", declared),
        tokenCount("2026-07-25T00:00:01.000Z", usage(100, 10), usage(100, 10)),
      ];
      // A paginated reset child with no model declaration of its own.
      const childLines = [
        paginatedResetSessionMeta(THREAD_TWO, { parentId: THREAD_ONE }),
        tokenCount("2026-07-25T01:00:01.000Z", usage(50, 5), usage(50, 5)),
      ];
      const childNext = tokenCount("2026-07-25T01:00:02.000Z", usage(80, 8), usage(30, 3));
      const incremental = pipeline.startsWith("incremental ");
      const { root, sessions } = await corpus({
        [parentName]: parentLines,
        ...(pipeline === "incremental new child" ? {} : { [childName]: childLines }),
      });
      const indexFile = join(root, "index.sqlite");
      try {
        if (pipeline === "serial rebuild") await build(root, { workerCount: 1 });
        if (pipeline === "worker rebuild") await build(root, { workerCount: 2 });
        if (incremental) {
          await ingestKc3(root);
          if (pipeline === "incremental new child") {
            await writeFile(join(sessions, childName), `${[...childLines, childNext].join("\n")}\n`);
          } else {
            await appendFile(join(sessions, childName), `${childNext}\n`);
          }
          const next = await ingestKc3(root);
          assert.equal(next.status, "ingested", label);
          assert.equal(next.rebuilt, undefined, label);
          assert.notEqual(next.unchanged, true, label);
        }
        const database = openLocalUnifiedIndex(indexFile, { readOnly: true });
        try {
          const rows = database.prepare(`SELECT u.observed_at_ms, m.model_id, m.recognition,
              mt.disposition, mt.token, p.parser_version
            FROM usage_event u JOIN model m ON m.id = u.model_id
            JOIN parser_version p ON p.id = u.parser_version_id
            ${UNIFIED_MODEL_EVIDENCE_JOIN}
            ORDER BY u.observed_at_ms`).all().map(({ observed_at_ms: _ignored, ...row }) => ({ ...row }));
          const inherited = { ...child, parser_version: `${LOCAL_UNIFIED_INDEX_PARSER_VERSION}-parent-model` };
          assert.deepEqual(rows, [
            { ...parent, parser_version: LOCAL_UNIFIED_INDEX_PARSER_VERSION },
            inherited,
            ...(pipeline === "serial rebuild" || pipeline === "worker rebuild" ? [] : [inherited]),
          ], label);
          for (const table of ["usage_event", "model", "model_token"]) {
            const text = JSON.stringify(database.prepare(`SELECT * FROM ${table}`).all(),
              (_key, value) => (value instanceof Uint8Array ? Buffer.from(value).toString("hex") : value));
            assert.equal(text.includes("acme/deploy"), false, `${label} ${table}`);
            assert.equal(text.includes("K"), false, `${label} ${table}`);
          }
        } finally {
          database.close();
        }
      } finally {
        await rm(root, { recursive: true });
      }
    }
  });
}

const MODEL_TOKEN_EPOCH_TEMP_NAME = /^\.local-unified-index-model-token-epoch-v1\.[0-9a-f]{16}\.tmp$/u;

async function modelTokenEpochTemps(directory) {
  return (await readdir(directory)).filter((name) => MODEL_TOKEN_EPOCH_TEMP_NAME.test(name));
}

// Run the real creation in a child process that dies by SIGKILL exactly when
// it reaches the temp unlink, i.e. after link(temp, final). Deterministic: the
// kill point is the unlink call, never a timer.
function killModelTokenEpochCreatorAfterLink(epochFile, day) {
  const script = `
    import fsp from "node:fs/promises";
    import { syncBuiltinESMExports } from "node:module";
    const [epochFile, day, moduleUrl] = process.argv.slice(1);
    fsp.unlink = async () => {
      process.kill(process.pid, "SIGKILL");
      await new Promise(() => {});
    };
    syncBuiltinESMExports();
    const { createLocalUnifiedIndexModelTokenEpochFile } = await import(moduleUrl);
    await createLocalUnifiedIndexModelTokenEpochFile(epochFile, day);
    process.exit(3);
  `;
  const result = spawnSync(process.execPath, [
    "--input-type=module", "-e", script, epochFile, day,
    new URL("../src/local-unified-index.js", import.meta.url).href,
  ], { encoding: "utf8" });
  assert.equal(result.signal, "SIGKILL", result.stderr);
}

// Temporarily observe FileHandle#stat to replay a concurrent creator's step
// at an exact point of an inspection.
async function withFileHandleStatHook(hook, run) {
  const probeRoot = await mkdtemp(join(tmpdir(), "unified-index-stat-hook-"));
  const probeFile = join(probeRoot, "probe");
  await writeFile(probeFile, "probe");
  const probe = await open(probeFile, "r");
  const prototype = Object.getPrototypeOf(probe);
  await probe.close();
  await rm(probeRoot, { recursive: true });
  const original = prototype.stat;
  let calls = 0;
  prototype.stat = async function hookedStat(...args) {
    const result = await original.apply(this, args);
    calls += 1;
    await hook(calls);
    return result;
  };
  try {
    return { result: await run(), calls: () => calls };
  } finally {
    prototype.stat = original;
  }
}

test("a creator killed between link and unlink leaves a valid epoch file the next writer heals", async () => {
  const { root, sessions } = await corpus({
    "rollout-2026-07-25T00-00-00-crash.jsonl": oneModelRollout("session-crash", "2026-07-25T00:00:00.000Z", "gpt-5.6-sol"),
  });
  const indexFile = join(root, "index.sqlite");
  const epochFile = join(root, MODEL_TOKEN_EPOCH_FILE);
  const authority = async () => {
    const database = openLocalUnifiedIndex(indexFile, { readOnly: true });
    try {
      return await readLocalUnifiedIndexModelTokenEpochAuthority({ database, epochFile });
    } finally {
      database.close();
    }
  };
  try {
    await ingestKc3(root);
    const epoch = publishedEpochMeta(indexFile);
    for (const writer of ["fast ingest", "staged ingest", "rebuild"]) {
      await rm(epochFile);
      killModelTokenEpochCreatorAfterLink(epochFile, epoch);
      const temps = await modelTokenEpochTemps(root);
      assert.equal(temps.length, 1, writer);
      const crashed = await lstat(epochFile);
      assert.equal(crashed.nlink, 2, writer);
      assert.equal((await lstat(join(root, temps[0]))).ino, crashed.ino, writer);
      // The published value, never a terminal refusal.
      assert.deepEqual(await inspectLocalUnifiedIndexModelTokenEpochFile(epochFile), { state: "valid", day: epoch }, writer);
      assert.equal(await authority(), epoch, writer);

      // Every writer removes the creation temp before it inspects the file.
      if (writer === "fast ingest") {
        assert.equal((await ingestKc3(root)).unchanged, true);
      } else if (writer === "staged ingest") {
        await writeFile(join(sessions, "rollout-2026-07-25T01-00-00-crash-next.jsonl"),
          `${oneModelRollout("session-crash-next", "2026-07-25T01:00:00.000Z", "gpt-5.6-sol").join("\n")}\n`);
        assert.notEqual((await ingestKc3(root)).unchanged, true);
      } else {
        assert.equal((await build(root)).status, "built");
      }
      assert.deepEqual(await modelTokenEpochTemps(root), [], writer);
      const healed = await lstat(epochFile);
      assert.deepEqual([healed.nlink, healed.ino], [1, crashed.ino], writer);
      assert.equal(await readFile(epochFile, "utf8"), canonicalEpochText(epoch), writer);
      assert.equal(publishedEpochMeta(indexFile), epoch, writer);
      assert.equal(await authority(), epoch, writer);
    }
  } finally {
    await rm(root, { recursive: true });
  }
});

test("only a creator's own temp name is an admissible extra epoch link", async () => {
  const root = await mkdtemp(join(tmpdir(), "unified-index-epoch-links-"));
  const other = await mkdtemp(join(tmpdir(), "unified-index-epoch-links-other-"));
  const epochFile = join(root, MODEL_TOKEN_EPOCH_FILE);
  const tempName = `.${MODEL_TOKEN_EPOCH_FILE}.0123456789abcdef.tmp`;
  const valid = { state: "valid", day: "2026-10-12" };
  const invalid = { state: "invalid" };
  try {
    await writeFile(epochFile, canonicalEpochText("2026-10-12"), { mode: 0o600 });
    // Same directory, temp pattern, same inode: admissible.
    await link(epochFile, join(root, tempName));
    assert.deepEqual(await inspectLocalUnifiedIndexModelTokenEpochFile(epochFile), valid);
    // A further foreign link is not.
    await link(epochFile, join(root, "foreign-link"));
    assert.deepEqual(await inspectLocalUnifiedIndexModelTokenEpochFile(epochFile), invalid);
    await rm(join(root, "foreign-link"));
    await rm(join(root, tempName));
    // A temp-pattern name in another directory is foreign.
    await link(epochFile, join(other, tempName));
    assert.deepEqual(await inspectLocalUnifiedIndexModelTokenEpochFile(epochFile), invalid);
    assert.deepEqual(await inspectLocalUnifiedIndexModelTokenEpochFileForWrite(epochFile), invalid);
    assert.equal((await lstat(join(other, tempName))).nlink, 2);
    await rm(join(other, tempName));
    // A temp-pattern symlink or a separate abandoned temp never excuses a
    // foreign link, and the writer-side clean-up leaves the foreign link.
    await link(epochFile, join(root, "foreign-link"));
    await symlink(epochFile, join(root, tempName));
    const abandoned = `.${MODEL_TOKEN_EPOCH_FILE}.fedcba9876543210.tmp`;
    await writeFile(join(root, abandoned), canonicalEpochText("2026-10-12"), { mode: 0o600 });
    assert.deepEqual(await inspectLocalUnifiedIndexModelTokenEpochFile(epochFile), invalid);
    assert.deepEqual(await inspectLocalUnifiedIndexModelTokenEpochFileForWrite(epochFile), invalid);
    assert.equal((await lstat(join(root, tempName))).isSymbolicLink(), true);
    await assert.rejects(lstat(join(root, abandoned)), { code: "ENOENT" });
    assert.equal((await lstat(epochFile)).nlink, 2);
    await rm(join(root, "foreign-link"));
    await rm(join(root, tempName));
    // The writer-side inspection heals the admissible state.
    await link(epochFile, join(root, tempName));
    assert.deepEqual(await inspectLocalUnifiedIndexModelTokenEpochFileForWrite(epochFile), valid);
    assert.deepEqual(await readdir(root), [MODEL_TOKEN_EPOCH_FILE]);
    assert.equal((await lstat(epochFile)).nlink, 1);
    assert.deepEqual(await inspectLocalUnifiedIndexModelTokenEpochFileForWrite(join(root, "absent")), { state: "absent" });
    assert.deepEqual(await inspectLocalUnifiedIndexModelTokenEpochFileForWrite("a\u0000b"), invalid);
    // No clean-up runs through an unsafe (group-writable) directory.
    if (process.platform !== "win32") {
      const shared = join(other, "shared");
      await mkdir(shared, { mode: 0o700 });
      await chmod(shared, 0o770);
      await writeFile(join(shared, abandoned), "abandoned", { mode: 0o600 });
      assert.deepEqual(await inspectLocalUnifiedIndexModelTokenEpochFileForWrite(join(shared, MODEL_TOKEN_EPOCH_FILE)), invalid);
      assert.equal(await readFile(join(shared, abandoned), "utf8"), "abandoned");
    }
  } finally {
    await rm(root, { recursive: true });
    await rm(other, { recursive: true });
  }
});

test("an epoch read racing a creator or a removal re-inspects once instead of refusing", async () => {
  const root = await mkdtemp(join(tmpdir(), "unified-index-epoch-race-"));
  const epochFile = join(root, MODEL_TOKEN_EPOCH_FILE);
  const temp = join(root, `.${MODEL_TOKEN_EPOCH_FILE}.0123456789abcdef.tmp`);
  const valid = { state: "valid", day: "2026-10-12" };
  const linkedState = async () => {
    await rm(epochFile, { force: true });
    await rm(temp, { force: true });
    await writeFile(temp, canonicalEpochText("2026-10-12"), { mode: 0o600 });
    await link(temp, epochFile);
  };
  try {
    // The creator unlinks its temp while the file is being read (the link
    // count, and with it ctime, changes between the two stats).
    await linkedState();
    const duringRead = await withFileHandleStatHook(async (call) => {
      if (call === 1) await unlink(temp);
    }, () => inspectLocalUnifiedIndexModelTokenEpochFile(epochFile));
    assert.deepEqual(duringRead.result, valid);
    assert.ok(duringRead.calls() >= 3, "a second inspection ran");

    // The creator unlinks its temp after the read, before the temp is found.
    await linkedState();
    const beforeScan = await withFileHandleStatHook(async (call) => {
      if (call === 2) await unlink(temp);
    }, () => inspectLocalUnifiedIndexModelTokenEpochFile(epochFile));
    assert.deepEqual(beforeScan.result, valid);

    // The file is removed while it is read: the second look reports absence.
    await linkedState();
    await unlink(temp);
    const removed = await withFileHandleStatHook(async (call) => {
      if (call === 1) await unlink(epochFile);
    }, () => inspectLocalUnifiedIndexModelTokenEpochFile(epochFile));
    assert.deepEqual(removed.result, { state: "absent" });

    // The re-inspection is bounded: a link count that keeps changing is refused.
    await writeFile(epochFile, canonicalEpochText("2026-10-12"), { mode: 0o600 });
    let extra = 0;
    const unstable = await withFileHandleStatHook(async (call) => {
      if (call % 2 === 1) {
        extra += 1;
        await link(epochFile, join(root, `foreign-${extra}`));
      }
    }, () => inspectLocalUnifiedIndexModelTokenEpochFile(epochFile));
    assert.deepEqual(unstable.result, { state: "invalid" });
    assert.equal(extra, 2);
  } finally {
    await rm(root, { recursive: true });
  }
});

test("authority reads during a creation never see a non-retryable refusal", async () => {
  const root = await mkdtemp(join(tmpdir(), "unified-index-epoch-concurrent-"));
  const epochFile = join(root, MODEL_TOKEN_EPOCH_FILE);
  const temp = join(root, `.${MODEL_TOKEN_EPOCH_FILE}.0123456789abcdef.tmp`);
  const database = new DatabaseSync(":memory:");
  database.exec("CREATE TABLE meta(key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT");
  database.prepare("INSERT INTO meta VALUES (?, ?)").run(LOCAL_UNIFIED_INDEX_MODEL_TOKEN_EPOCH_META_KEY, "2026-10-12");
  const authority = () => readLocalUnifiedIndexModelTokenEpochAuthority({ database, epochFile });
  try {
    // Each state a creation passes through, in order.
    await writeFile(temp, canonicalEpochText("2026-10-12"), { mode: 0o600 });
    assert.equal(await authority(), "2026-10-12", "temp written, not linked");
    await link(temp, epochFile);
    assert.equal(await authority(), "2026-10-12", "linked, temp not yet removed");
    await unlink(temp);
    assert.equal(await authority(), "2026-10-12", "temp removed");

    // The real creation interleaved with reads in one process.
    const refusals = [];
    for (let attempt = 0; attempt < 40; attempt += 1) {
      await rm(epochFile, { force: true });
      const reads = Array.from({ length: 6 }, () => authority().catch((error) => {
        refusals.push(`${error.reason}/${error.retryable}`);
      }));
      assert.equal(await createLocalUnifiedIndexModelTokenEpochFile(epochFile, "2026-10-12"), "created");
      await Promise.all(reads);
    }
    assert.deepEqual(refusals, []);
    assert.deepEqual(await modelTokenEpochTemps(root), []);
  } finally {
    database.close();
    await rm(root, { recursive: true });
  }
});
