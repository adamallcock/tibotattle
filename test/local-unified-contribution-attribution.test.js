import test from "node:test";
import { createHash } from "node:crypto";
import { buildPlanAttributionIndex, planAttributionContextKey } from "@app-usagemonitor/quota-analysis";
import {
  parseTelemetryV11Chunk, parseTelemetryV11DayManifest, parseTelemetryV12Chunk, parseTelemetryV12DayManifest,
} from "@app-usagemonitor/telemetry-contract";
import assert from "node:assert/strict";
import { appendFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  beginUnifiedIndexGeneration, createUnifiedIndexWriter, openLocalUnifiedIndex,
  LOCAL_UNIFIED_INDEX_PARSER_VERSION, LOCAL_UNIFIED_INDEX_USER_VERSION, outcomeName, reasoningEffortName,
  LOCAL_UNIFIED_INDEX_MODEL_TOKEN_EPOCH_META_KEY, readLocalUnifiedIndexModelTokenEpochMeta,
} from "../src/local-unified-index.js";
import { compactQuotaPlanEvidence, createLocalUnifiedTelemetryV11Reader } from "../src/local-unified-contribution-attribution.js";
import { createLocalUnifiedUsageAttributionReader } from "../src/local-unified-accounting-source.js";
import { createTelemetryV1IndexReader } from "../src/contribution/telemetry-v1-chunks.js";
import { createTelemetryV11Day, createTelemetryV12Day } from "../src/contribution/index.js";
import { ingestLocalUnifiedIndexIncrement } from "../src/local-unified-index-ingest.js";

const DAY = "2026-08-01";
const START = Date.parse(`${DAY}T12:00:00.000Z`);
const RESET = Date.parse("2026-08-08T12:00:00.000Z");
// Fixture publications stamp a pass-through day no fixture day reaches, so
// every existing expectation is the legacy (token-less) projection.
const LEGACY_EPOCH = "9999-12-31";
const codecs = { outcomeName, reasoningEffortName, fallbackParserVersion: LOCAL_UNIFIED_INDEX_PARSER_VERSION,
  modelTokenPassThroughFromDay: LEGACY_EPOCH };
const binding = { destinationOrigin: "https://telemetry.example", enrollmentNamespace: "synthetic_enrollment_0001" };
const secret = Buffer.alloc(32, 9);
const stamp = (offset) => new Date(START + offset).toISOString();
const eventKey = (id) => { const key = Buffer.alloc(32); key.writeUInt32BE(id, 28); return key; };
const scope = (id = 7, planType = "pro") => ({
  status: "available", reason: null, version: "openai-account-v1",
  scopeId: `openai-account:v1:${Buffer.alloc(32, id).toString("base64url")}`, planType,
});
const marker = (options = {}) => ({
  version: "provisional-account-marker-v2", capturedAt: stamp(-1), receivedAt: stamp(2_000),
  accountScope: scope(), source: "app_server_read", observationBinding: binding, ...options,
});

async function writeFixture(t, { records = [], sources = [1], file = null, replace = false, size = 4096, publish = true,
  epoch = LEGACY_EPOCH } = {}) {
  if (file === null) {
    const root = await mkdtemp(join(tmpdir(), "telemetry-v11-local-proof-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    file = join(root, "index.sqlite");
  }
  const database = openLocalUnifiedIndex(file, { create: true });
  const generation = beginUnifiedIndexGeneration(database, {
    contractVersion: "usage-event-v0.2", receivedAtMs: START,
    discoveredSourceCount: sources.length, discoveredSourceBytes: sources.length * size,
  });
  const writer = createUnifiedIndexWriter(database, {
    contractVersion: "usage-event-v0.2", receivedAtMs: START,
    generationId: generation.generationId, parserVersionId: generation.parserVersionId,
    ingestRunId: generation.ingestRunId,
  });
  if (replace) {
    for (const source of sources) writer.deleteSourceFacts(Buffer.alloc(32, source), Buffer.alloc(32, source + 20));
  }
  const accountScopeId = writer.internAccountScope({ status: "unavailable", reason: "missing_account", planType: null, scopeLocal: null });
  // Each record may declare its stored model row and the per-row guarded
  // name v24 ingest records: `model: [id, recognition]`, `token:
  // { disposition, token }` (none = pre-v24 row or no declared model).
  const modelIds = new Map();
  const modelFor = ({ model = ["gpt-5.6-sol", "recognized"] }) => {
    if (!modelIds.has(model[0])) modelIds.set(model[0], writer.internModel(model[0], model[1]));
    return modelIds.get(model[0]);
  };
  const modelTokenFor = ({ token = null }) => token === null
    ? null : writer.internModelToken(token.disposition, token.token ?? null);
  const tierId = writer.internTier({
    apiServiceTier: "unknown", billingSurface: "chatgpt_subscription", codexSpeedMode: "standard",
    tierSource: "unknown", providerTierRaw: null,
  });
  const surfaceId = writer.internSurface({ agentScope: "root", surface: "cli_exec", threadSource: "user", lineageDisposition: "standalone" });
  const coords = (source = 1) => ({
    sourceLocal: Buffer.alloc(32, source), sourceOrdinal: sources.indexOf(source), sessionLocal: Buffer.alloc(32, source + 20),
  });
  for (const [index, record] of records.entries()) {
    const source = coords(record.source);
    const at = START + (record.at ?? index * 1_000);
    const offset = record.offset ?? index + 1;
    let quotaObservationId = null;
    for (const [slotOrder, quota] of (record.quotas ?? []).entries()) {
      const window = {
        observedAtMs: at, limitId: quota.limitId ?? "codex", slot: quota.slot ?? (slotOrder ? "secondary" : "primary"),
        planType: quota.plan ?? null, usedPercent: quota.percent ?? 10, resetsAtMs: quota.missingReset ? null : RESET,
        durationMins: quota.duration ?? 10_080,
      };
      const canonicalObservationId = writer.internQuota(window);
      quotaObservationId ??= canonicalObservationId;
      writer.writeQuotaOccurrence({
        ...source, sourceOffset: offset, generationId: generation.generationId, surfaceId,
        canonicalObservationId, ...window, provider: "openai_codex", slotOrder,
        admission: quota.admission ?? "admitted",
      });
    }
    if (record.usage !== false) writer.writeUsageEvent({
      eventKey: eventKey(record.id ?? index + 1), observedAtMs: at, generationId: generation.generationId,
      ...source, sourceOffset: offset, accountScopeId, modelId: modelFor(record),
      modelTokenId: modelTokenFor(record), tierId, surfaceId, quotaObservationId,
      reasoningEffort: 4, outcome: 5, tierObservedAtMs: null,
      tokensInUncached: record.tokens ?? 10, tokensInCacheRead: 20, tokensInCacheWrite: 0,
      tokensInCacheWrite5m: null, tokensInCacheWrite1h: null, tokensOutText: 1,
      tokensOutReasoning: 0, tokensOutCombined: null, totalInputContext: null, partial: false,
    });
    if (record.usage !== false && record.boundaryFlags) writer.writeUsageEventBoundary({
      currentEventKey: eventKey(record.id ?? index + 1), sessionLocal: source.sessionLocal,
      turnContextBefore: Boolean(record.boundaryFlags & 1),
      compactionBefore: Boolean(record.boundaryFlags & 2),
      compactedAtMs: record.boundaryFlags & 2 ? at - 1 : null,
    });
  }
  for (const sourceId of sources) {
    const source = coords(sourceId);
    writer.recordSessionIdentity(source.sessionLocal, `11111111-2222-4333-8444-${String(sourceId).padStart(12, "0")}`);
    if (records.length) writer.writeToolClassFact({ ...source, eventKey: Buffer.alloc(32, sourceId + 71),
      sourceOffset: 1, generationId: generation.generationId, observedAtMs: START,
      toolOrdinal: 0, toolClass: "localShell", sourceKind: "response_item" });
    writer.writeSourceCursor({
      ...source, scannedBytes: size, sizeBytes: size, mtimeMs: START,
      snapshotsPersisted: true, turnContextSeen: true, carryModel: "gpt-5.6-sol", carryEffort: "high",
      carryTierRaw: null, carryTierObservedAtMs: null, carryTotals: null,
    });
    writer.writeGenerationSource({
      ...source, generationId: generation.generationId, surfaceId, status: "complete",
      discoveredSizeBytes: size, scannedBytes: size, mtimeMs: START, diagnosticsComplete: true,
    });
    writer.writeSourceDiagnostics(source.sourceLocal, {}, { generationId: generation.generationId });
  }
  writer.writeMeta("contract_version", "usage-event-v0.2");
  writer.writeMeta("status", "complete");
  const commitPublication = async () => {
    writer.finalizeGeneration({
      status: "complete", blockReason: null, discoveredSourceCount: sources.length,
      discoveredSourceBytes: sources.length * size, indexedSourceCount: sources.length,
      indexedSourceBytes: sources.length * size, discoveryComplete: true, diagnosticsComplete: true,
      modelTokenPassThroughFromDay: epoch,
    });
    await writer.close({ fsyncPath: file });
  };
  if (publish) await commitPublication();
  else {
    writer.flush();
    t.after(async () => { if (database.isOpen) await writer.close({ fsyncPath: file }); });
  }
  return { file, generationId: generation.generationId, commitPublication };
}

function readFixture(t, file, options = {}, readOnly = true) {
  const database = openLocalUnifiedIndex(file, { readOnly });
  t.after(() => database.close());
  return { database, reader: createLocalUnifiedTelemetryV11Reader(database, { ...codecs, ...options }) };
}

function project(day, options = {}) {
  return createTelemetryV11Day({ day: DAY, ...day, accountObservationSecret: secret, binding,
    parserVersion: LOCAL_UNIFIED_INDEX_PARSER_VERSION, ...options });
}
const stream = (result, name) => result.chunks.filter((chunk) => (chunk.stream ?? chunk.chunkId.split(":")[0]) === name).flatMap((chunk) => chunk.records);

test("exact historical plans survive canonical collisions while usage/session identities and totals stay unchanged", async (t) => {
  const { file } = await writeFixture(t, { sources: [1, 2], records: [
    { source: 1, at: 0, tokens: 23, quotas: [{ plan: "pro", duration: 300 }, { plan: "pro" }] },
    { source: 2, at: 0, tokens: 47, quotas: [{ plan: "plus", duration: 300, percent: 90 }, { plan: "plus", percent: 90 }] },
  ] });
  const { database, reader } = readFixture(t, file);
  assert.deepEqual(database.prepare("SELECT DISTINCT plan_type FROM quota_observation").all().map((row) => row.plan_type), ["plus"]);
  const base = createTelemetryV1IndexReader(database, codecs).deriveDay(DAY);
  const legacyDay = reader.readDay(DAY);
  assert.equal(Object.hasOwn(legacyDay, "telemetryV12Evidence"), false);
  const day = reader.readDayWithV12Evidence(DAY);
  assert.deepEqual(day.recordsByStream.usage, stream(base, "usage"));
  assert.deepEqual(day.recordsByStream.session, stream(base, "session"));
  assert.equal(day.telemetryV12Evidence.boundaryLookupComplete, true);
  assert.deepEqual(day.recordsByStream.usage.map((record) =>
    day.telemetryV12Evidence.continuityForRecord("usage", record)), [
    { boundaryFlags: 0, tieOrder: 0 },
    { boundaryFlags: 0, tieOrder: 0 },
  ]);
  assert.equal(day.recordsByStream.quota.length, 4);
  assert.equal(new Set(day.recordsByStream.quota.map((row) => row.observationId)).size, 4);
  const result = project(day);
  assert.deepEqual(stream(result, "usage").map((row) => row.accountPlanAttribution), ["pro", "plus"].map((planType) => ({
    accountBasis: "unavailable", accountTrackId: null, planBasis: "same_source_occurrence", planType, planEraId: null,
  })));
  assert.equal(stream(result, "usage").reduce((sum, row) => sum + row.components.inputUncachedTokens, 0), 70);
  const successor = createTelemetryV12Day({
    day: DAY,
    recordsByStream: day.recordsByStream,
    attributionForRecord: day.attributionForRecord,
    accountObservationSecret: secret,
    binding,
    parserVersion: LOCAL_UNIFIED_INDEX_PARSER_VERSION,
    activationTime: `${DAY}T00:00:00.000Z`,
    continuityForRecord: day.telemetryV12Evidence.continuityForRecord,
  });
  const successorUsage = successor.chunks.filter((chunk) => chunk.chunkId.startsWith("usage:"))
    .flatMap((chunk) => chunk.records);
  assert.deepEqual(successorUsage.map((record) => [record.boundaryFlags, record.tieOrder]), [
    [0, 0], [0, 0],
  ]);
  assert.deepEqual(reader.days(), [DAY]);
  assert.deepEqual(project(reader.readDay(DAY)), result);
});

test("attribution readers accept the reviewed v14 index and refuse older or future physical formats", async (t) => {
  assert.equal(LOCAL_UNIFIED_INDEX_USER_VERSION, 14,
    "another format change must explicitly review the attribution reader contract");
  const { file } = await writeFixture(t, { records: [{ id: 1, quotas: [{ plan: "pro" }] }] });
  const { database, reader } = readFixture(t, file, {}, false);
  const accepted = project(reader.readDay(DAY));
  assert.equal(stream(accepted, "usage").length, 1);
  assert.equal(reader.readDayWithV12Evidence(DAY).telemetryV12Evidence.boundaryLookupComplete, true);
  for (const version of [12, 13, 15]) {
    database.exec(`
      PRAGMA user_version=${version};
      UPDATE meta SET value='${version}' WHERE key IN (
        'compatibility_format_user_version', 'compatibility_minimum_reader_user_version',
        'compatibility_minimum_writer_user_version');
    `);
    for (const read of [() => reader.days(), () => reader.readDay(DAY),
      () => reader.readDayWithV12Evidence(DAY), () => reader.projectionEvidence({ binding })]) {
      assert.throws(read, { code: "local_telemetry_v11_index_unavailable" });
    }
    assert.equal(database.prepare("PRAGMA user_version").get().user_version, version);
    assert.equal(database.prepare("SELECT COUNT(*) AS count FROM usage_event").get().count, 1);
  }
  database.exec(`
    PRAGMA user_version=14;
    UPDATE meta SET value='14' WHERE key IN (
      'compatibility_format_user_version', 'compatibility_minimum_reader_user_version',
      'compatibility_minimum_writer_user_version');
  `);
  assert.deepEqual(project(reader.readDay(DAY)), accepted);
});

test("source cursor ordinal mismatch withholds local order while preserving a proven boundary absence", async (t) => {
  const { file } = await writeFixture(t, { records: [{ id: 1 }] });
  const { database, reader } = readFixture(t, file, {}, false);
  database.prepare("UPDATE source_cursor SET source_ordinal = NULL").run();
  const day = reader.readDayWithV12Evidence(DAY);
  const [record] = day.recordsByStream.usage;
  assert.deepEqual(day.telemetryV12Evidence.continuityForRecord("usage", record), {
    boundaryFlags: 0,
    tieOrder: null,
  });
});

test("exact index boundary joins reach v1.2 preparation across clock ties and the activation cutoff", async (t) => {
  const { file } = await writeFixture(t, { records: [
    { id: 1, at: 0, offset: 40, boundaryFlags: 0 },
    { id: 2, at: 0, offset: 10, boundaryFlags: 1 },
    { id: 3, at: 0, offset: 30, boundaryFlags: 2 },
    { id: 4, at: 0, offset: 20, boundaryFlags: 3 },
  ] });
  const { reader } = readFixture(t, file);
  const legacy = reader.readDay(DAY);
  const day = reader.readDayWithV12Evidence(DAY);
  const prepare = (activationTime) => createTelemetryV12Day({
    day: DAY, recordsByStream: day.recordsByStream,
    attributionForRecord: day.attributionForRecord,
    accountObservationSecret: secret, binding,
    parserVersion: LOCAL_UNIFIED_INDEX_PARSER_VERSION,
    activationTime, continuityForRecord: day.telemetryV12Evidence.continuityForRecord,
  });
  assert.deepEqual(stream(prepare(stamp(-1)), "usage")
    .map((record) => [record.boundaryFlags, record.tieOrder]), [
    [0, 3], [1, 0], [2, 2], [3, 1],
  ]);
  assert.deepEqual(stream(prepare(stamp(1)), "usage")
    .map((record) => [record.boundaryFlags, record.tieOrder]), [
    [null, null], [null, null], [null, null], [null, null],
  ]);
  assert.equal(Object.hasOwn(legacy, "telemetryV12Evidence"), false);
  assert.deepEqual(project(day), project(legacy));
});

test("held/suppressed quota cannot attribute usage and quota-only plan changes are retained", async (t) => {
  const { file } = await writeFixture(t, { records: [
    { quotas: [{ plan: "plus", admission: "held" }] },
    { quotas: [{ plan: "plus", admission: "suppressed" }] },
    { usage: false, quotas: [{ plan: "plus" }] },
    { quotas: [{ plan: "pro" }, { plan: "plus" }] },
    { quotas: [{ plan: null }] },
    { quotas: [{ plan: "pro", missingReset: true }] },
  ] });
  const { reader } = readFixture(t, file);
  const day = reader.readDay(DAY);
  const result = project(day);
  assert.equal(stream(result, "usage").length, 5);
  assert.equal(stream(result, "quota").length, 5);
  assert.equal(stream(result, "quota").find((row) => row.observedTime === stamp(5_000)).resetsAt, null);
  assert.deepEqual(day.excluded, { usage: 0, quota: 0, session: 0 });
  assert.deepEqual(stream(result, "usage").map((row) => [row.accountPlanAttribution.planBasis, row.accountPlanAttribution.planType]), [
    ["unavailable", "unknown"], ["unavailable", "unknown"], ["conflicted", "unknown"],
    ["unavailable", "unknown"], ["same_source_occurrence", "pro"],
  ]);
});

test("published source coordinates are required, and duplicate slot labels do not collapse occurrences", async (t) => {
  const { file } = await writeFixture(t, { records: [
    { quotas: [{ plan: "pro", slot: "primary", duration: 300 }, { plan: "pro", slot: "primary" }] },
  ] });
  const { database, reader } = readFixture(t, file, {}, false);
  const original = project(reader.readDay(DAY));
  assert.equal(stream(original, "quota").length, 2);
  assert.equal(new Set(stream(original, "quota").map((row) => row.observationId)).size, 2);
  database.prepare("UPDATE generation_source SET source_ordinal = source_ordinal + 1").run();
  assert.throws(() => reader.readDay(DAY), { code: "local_telemetry_v11_publication_mismatch" });
  assert.equal(database.prepare("SELECT COUNT(*) AS count FROM usage_event").get().count, 1);
  assert.equal(database.prepare("SELECT tokens_in_uncached FROM usage_event").get().tokens_in_uncached, 10);
});

test("copy-forward membership retains exact occurrence identities; replacement refreshes plan proof", async (t) => {
  const fixture = await writeFixture(t, { records: [{ quotas: [{ plan: "pro" }] }] });
  const { reader } = readFixture(t, fixture.file);
  const first = project(reader.readDay(DAY));
  const next = await writeFixture(t, { file: fixture.file });
  assert.notEqual(next.generationId, fixture.generationId);
  assert.deepEqual(project(reader.readDay(DAY)), first);
  await writeFixture(t, { file: fixture.file, replace: true, records: [{ quotas: [{ plan: "plus" }] }] });
  const changed = project(reader.readDay(DAY));
  assert.equal(stream(changed, "usage")[0].eventId, stream(first, "usage")[0].eventId);
  assert.equal(stream(changed, "quota")[0].observationId, stream(first, "quota")[0].observationId);
  assert.equal(stream(changed, "usage")[0].accountPlanAttribution.planType, "plus");
  assert.notDeepEqual(changed.manifest, first.manifest);
});

test("same-source staged appends cannot borrow old byte bounds or publish before their generation", async (t) => {
  const first = await writeFixture(t, { size: 64, records: [{ id: 1, at: 0, offset: 1, quotas: [{ plan: "pro" }] }] });
  const { database, reader } = readFixture(t, first.file);
  const accepted = project(reader.readDay(DAY));
  const staged = await writeFixture(t, { file: first.file, size: 128, publish: false,
    records: [{ id: 2, at: 1_000, offset: 65, quotas: [{ plan: "plus" }] }],
  });
  const exact = createLocalUnifiedUsageAttributionReader({ database, generationId: first.generationId });
  const rows = database.prepare("SELECT * FROM usage_event ORDER BY observed_at_ms").all();
  assert.equal(exact.read(rows[0]).planAttribution.planType, "pro");
  assert.equal(exact.read(rows[1]).planAttribution.basis, "unavailable");
  assert.equal(exact.read(rows[1]).usageIntervalStartedAt, null);
  assert.throws(() => reader.readDay(DAY), { code: "local_telemetry_v11_index_unavailable" });
  assert.equal(stream(accepted, "usage")[0].accountPlanAttribution.planType, "pro", "last accepted result remains immutable");
  await staged.commitPublication();
  const published = project(reader.readDay(DAY));
  assert.equal(stream(published, "usage").length, 2);
  assert.deepEqual(stream(published, "usage").map((row) => row.accountPlanAttribution.planType), ["pro", "plus"]);
  assert.equal(database.prepare("SELECT generation_id FROM usage_event WHERE event_key = ?").get(eventKey(1)).generation_id,
    first.generationId, "copy-forward fact keeps its original row generation");
});

test("production final-line offsets remain admitted through cold publication, skipped replay and resumed append", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "telemetry-v11-production-offset-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const sessions = join(root, "sessions", "2026", "08", "01");
  await mkdir(sessions, { recursive: true });
  const file = join(root, "index.sqlite");
  const rollout = join(sessions, "rollout-2026-08-01T12-00-00-11111111-2222-4333-8444-000000000001.jsonl");
  const count = (offset, planType, total) => JSON.stringify({
    timestamp: stamp(offset), type: "event_msg", payload: { type: "token_count",
      info: { total_token_usage: { input_tokens: total, cached_input_tokens: 0,
        output_tokens: 0, reasoning_output_tokens: 0, total_tokens: total },
      last_token_usage: { input_tokens: 100, cached_input_tokens: 0,
        output_tokens: 0, reasoning_output_tokens: 0, total_tokens: 100 } },
      rate_limits: { limit_id: "codex", plan_type: planType, secondary: {
        used_percent: 20, window_minutes: 10080, resets_at: RESET / 1000,
      } },
    },
  });
  let body = [JSON.stringify({ timestamp: stamp(-2), type: "session_meta", payload: {
    id: "11111111-2222-4333-8444-000000000001", thread_source: "user", originator: "codex_cli_rs",
  } }), JSON.stringify({ timestamp: stamp(-1), type: "turn_context", payload: {
    model: "gpt-5.6-sol", effort: "high",
  } }), count(0, "pro", 100), count(1_000, "pro", 200)].join("\n") + "\n";
  await writeFile(rollout, body);
  const ingest = () => ingestLocalUnifiedIndexIncrement({ codexHome: root, indexFile: file,
    secretFile: join(root, "synthetic-salt"), contractVersion: "usage-event-v0.2",
    coldRebuildIfMissing: true, coldBackfillWorkerCount: 1 });
  const inspect = (expected, expectedStatus) => {
    const database = openLocalUnifiedIndex(file, { readOnly: true });
    try {
      const member = database.prepare("SELECT * FROM generation_source ORDER BY generation_id DESC LIMIT 1").get();
      const finalUsage = database.prepare("SELECT * FROM usage_event ORDER BY source_offset DESC LIMIT 1").get();
      const finalQuota = database.prepare("SELECT * FROM quota_occurrence ORDER BY source_offset DESC LIMIT 1").get();
      assert.equal(member.scanned_bytes, Buffer.byteLength(body));
      assert.equal(finalUsage.source_offset, member.scanned_bytes, "extractor stores the complete line end, not its start");
      assert.equal(finalQuota.source_offset, member.scanned_bytes);
      assert.equal(member.diagnostics_complete, 1);
      if (expectedStatus) assert.equal(member.status, expectedStatus);
      const exact = createLocalUnifiedUsageAttributionReader({ database, generationId: member.generation_id });
      assert.equal(exact.read(finalUsage).planAttribution.planType, expected.at(-1));
      // Real ingest mints the pass-through day after the latest indexed day.
      const epoch = readLocalUnifiedIndexModelTokenEpochMeta(database);
      assert.ok(epoch > DAY);
      const day = createLocalUnifiedTelemetryV11Reader(database, { ...codecs, modelTokenPassThroughFromDay: epoch })
        .readDay(DAY);
      assert.equal(day.recordsByStream.usage.length, expected.length);
      assert.equal(day.recordsByStream.quota.length, expected.length, JSON.stringify({
        quota: database.prepare("SELECT source_offset, observed_at_ms, plan_type, admission, duration_mins, used_percent FROM quota_occurrence ORDER BY source_offset").all(),
        excluded: day.excluded,
      }));
      assert.deepEqual(day.recordsByStream.usage.map((row) => day.attributionForRecord("usage", row).planType), expected);
    } finally { database.close(); }
  };
  await ingest();
  inspect(["pro", "pro"]);
  await ingest();
  // A wholly unchanged pass can retain its already-published generation.
  inspect(["pro", "pro"], "complete");
  const appended = count(2_000, "plus", 300) + "\n";
  await appendFile(rollout, appended);
  body += appended;
  await ingest();
  inspect(["pro", "pro", "plus"], "resumed");
  await ingest();
  inspect(["pro", "pro", "plus"], "resumed");
});

test("published source modes require complete diagnostics but retain every admitted fact", async (t) => {
  const { file, generationId } = await writeFixture(t, { size: 64,
    records: [{ id: 1, at: 0, offset: 64, quotas: [{ plan: "pro" }] }],
  });
  const { database } = readFixture(t, file, {}, false);
  const row = database.prepare("SELECT * FROM usage_event").get();
  for (const status of ["skipped", "touched", "resumed", "rescanned", "complete"]) {
    database.prepare("UPDATE generation_source SET status = ?").run(status);
    const exact = createLocalUnifiedUsageAttributionReader({ database, generationId });
    assert.equal(exact.read(row).planAttribution.planType, "pro", status);
    assert.equal(createLocalUnifiedTelemetryV11Reader(database, codecs).readDay(DAY).recordsByStream.quota.length, 1, status);
  }
  for (const status of ["pending", "failed"]) {
    database.prepare("UPDATE generation_source SET status = ?").run(status);
    assert.equal(createLocalUnifiedUsageAttributionReader({ database, generationId }).read(row).planAttribution.basis, "unavailable");
    assert.throws(() => createLocalUnifiedTelemetryV11Reader(database, codecs).readDay(DAY), { code: "local_telemetry_v11_publication_mismatch" });
  }
  database.exec("UPDATE generation_source SET status = 'complete', diagnostics_complete = 0");
  assert.equal(createLocalUnifiedUsageAttributionReader({ database, generationId }).read(row).planAttribution.basis, "unavailable");
  assert.throws(() => createLocalUnifiedTelemetryV11Reader(database, codecs).readDay(DAY), { code: "local_telemetry_v11_publication_mismatch" });
  assert.equal(database.prepare("SELECT COUNT(*) AS count FROM usage_event").get().count, 1);
});

test("captured consent/account bracket labels only fully contained intervals and deduplicates paired quota era anchors", async (t) => {
  const { file } = await writeFixture(t, { records: [
    { at: 0, quotas: [{ plan: "pro", duration: 300 }, { plan: "pro" }] },
    { at: 1_000, quotas: [{ plan: "pro", duration: 300 }, { plan: "pro" }] },
  ] });
  const { reader } = readFixture(t, file, { accountMarkers: [marker()] });
  const day = reader.readDay(DAY);
  const result = project(day);
  const [first, second] = stream(result, "usage").map((row) => row.accountPlanAttribution);
  assert.equal(first.planType, "pro");
  assert.equal(first.accountTrackId, null, "first cumulative interval has no proven lower bound");
  assert.equal(second.accountBasis, "provisional_marker");
  assert.match(second.accountTrackId, /^account-track:v2:/u);
  assert.notEqual(second.planEraId, null);
  const quotaEras = stream(result, "quota").map((row) => row.accountPlanAttribution.planEraId);
  assert.deepEqual(new Set(quotaEras), new Set([second.planEraId]));
  assert.equal(day.attributionForRecord("session", day.recordsByStream.session[0]), null);
  assert.equal(day.attributionForRecord("quota", day.recordsByStream.usage[1]).planType, "unknown");
  assert.equal(day.attributionForRecord("usage", { ...day.recordsByStream.usage[1] }).planType, "unknown");
  assert.throws(() => { day.recordsByStream.usage[1].components.inputUncachedTokens = 999; }, TypeError);
  const serialized = JSON.stringify(result);
  for (const forbidden of [scope().scopeId, binding.enrollmentNamespace, binding.destinationOrigin,
    "source_local", "source_offset", "source_ordinal", "accountScope", "observationBinding"]) {
    assert.equal(serialized.includes(forbidden), false, forbidden);
  }
  const rebound = project(day, { binding: { ...binding, enrollmentNamespace: "synthetic_enrollment_0002" } });
  assert.ok(stream(rebound, "usage").every((row) => row.accountPlanAttribution.accountTrackId === null));
  assert.ok(stream(rebound, "usage").every((row) => row.accountPlanAttribution.planType === "pro"));
});

test("untrusted plan and marker extras cannot enter content-free prepared records", async (t) => {
  const canary = "PRIVATE_CONTENT_CANARY";
  const { file } = await writeFixture(t, { records: [{ quotas: [{ plan: canary }] }, { quotas: [{ plan: "pro" }] }] });
  const { database, reader } = readFixture(t, file, {
    accountMarkers: [marker({ rawPath: `/${canary}/session.jsonl`,
      accountScope: { ...scope(), rawEmail: `${canary}@example.test` } })],
  }, false);
  database.prepare("INSERT INTO meta(key, value) VALUES (?, ?)").run("synthetic_private_canary", canary);
  const result = project(reader.readDay(DAY));
  assert.equal(stream(result, "usage")[0].accountPlanAttribution.planType, "unknown");
  assert.equal(JSON.stringify(result).includes(canary), false);
  assert.equal(JSON.stringify(result).includes("rawEmail"), false);
  assert.equal(JSON.stringify(result).includes("rawPath"), false);
});

test("private projection evidence is stable for equivalent markers and binds every effective attribution input", async (t) => {
  const { file } = await writeFixture(t, { records: [
    { at: 0, quotas: [{ plan: "pro" }] }, { at: 1_000, quotas: [{ plan: "pro" }] },
  ] });
  const markers = [marker(), marker({ capturedAt: stamp(500) })];
  const readEvidence = (accountMarkers, selectedBinding = binding) => {
    const { reader } = readFixture(t, file, { accountMarkers });
    return reader.projectionEvidence({ binding: selectedBinding });
  };
  const evidence = readEvidence(markers);
  assert.deepEqual(Object.keys(evidence).sort(), ["boundDays", "fingerprint"]);
  assert.match(evidence.fingerprint, /^[0-9a-f]{64}$/u);
  assert.deepEqual(evidence.boundDays, [DAY]);
  assert.ok(Object.isFrozen(evidence) && Object.isFrozen(evidence.boundDays));
  assert.deepEqual(readEvidence([...markers].reverse().map((value) => ({ ...value,
    source: "active-account", rawPath: "/PRIVATE_SYNTHETIC_CONTENT",
    accountScope: { ...value.accountScope, rawEmail: "PRIVATE_SYNTHETIC_CONTENT@example.test" },
  }))), evidence);
  assert.equal(readEvidence([...markers, marker({ observationBinding: null })]).fingerprint, evidence.fingerprint);
  for (const changed of [
    [marker({ accountScope: scope(8) }), markers[1]],
    [marker({ receivedAt: stamp(1_500) }), markers[1]],
    [marker({ observationBinding: { ...binding, enrollmentNamespace: "synthetic_enrollment_0002" } }), markers[1]],
    [markers[0]],
  ]) assert.notEqual(readEvidence(changed).fingerprint, evidence.fingerprint);
  assert.deepEqual(readEvidence(markers, { ...binding, enrollmentNamespace: "synthetic_enrollment_0002" }).boundDays, []);
  assert.deepEqual(readEvidence([marker({ accountScope: scope(7, "plus") })]), readEvidence([]),
    "a marker contradicted by indexed quota cannot affect projection");
  const { reader } = readFixture(t, file, { accountMarkers: markers });
  assert.throws(() => reader.projectionEvidence({ binding: null }), { code: "local_telemetry_v11_invalid_binding" });
  assert.doesNotMatch(JSON.stringify(evidence), /PRIVATE|scopeId|accountScope|enrollment|destination|account:v1/iu);
});

test("old, future, expired, conflicting, and reversed-clock markers do not acquire historical ownership", async (t) => {
  const { file } = await writeFixture(t, { records: [
    { at: 0, quotas: [{ plan: "pro" }] }, { at: 1_000, quotas: [{ plan: "pro" }] },
  ] });
  const invalidCases = [
    [marker({ observationBinding: null })],
    [marker({ receivedAt: undefined })],
    [marker({ capturedAt: stamp(1_500), receivedAt: stamp(2_000) })],
    [marker({ capturedAt: stamp(-600_000) })],
    [marker({ capturedAt: stamp(2_000), receivedAt: stamp(-1) })],
    [marker(), marker({ accountScope: scope(8), capturedAt: stamp(500) })],
    [marker({ accountScope: scope(7, "plus") })],
  ];
  for (const accountMarkers of invalidCases) {
    const { reader } = readFixture(t, file, { accountMarkers });
    const attribution = stream(project(reader.readDay(DAY)), "usage")[1].accountPlanAttribution;
    assert.equal(attribution.accountTrackId, null);
    assert.equal(attribution.planEraId, null);
    assert.equal(attribution.planType, "pro");
  }
});

test("quota-only intervening changes and reversed source clocks retain ending plan without interval-era claims", async (t) => {
  const { file } = await writeFixture(t, { records: [
    { at: 0, offset: 1, quotas: [{ plan: "pro" }] },
    { at: 500, offset: 2, usage: false, quotas: [{ plan: "plus", duration: 300 }] },
    { at: 1_000, offset: 3, quotas: [{ plan: "pro" }] },
    { at: 900, offset: 4, quotas: [{ plan: "pro" }] },
  ] });
  const { reader } = readFixture(t, file, { accountMarkers: [marker()] });
  const result = project(reader.readDay(DAY));
  assert.equal(stream(result, "quota").length, 4);
  assert.equal(stream(result, "usage").length, 3);
  assert.ok(stream(result, "usage").every((row) => row.accountPlanAttribution.planType === "pro"));
  assert.ok(stream(result, "usage").every((row) => row.accountPlanAttribution.planEraId === null));
  assert.ok(stream(result, "usage").every((row) => row.accountPlanAttribution.accountTrackId === null));
});

test("pinned reader rejects generation mutation, rolls back its scope, and can be retried", async (t) => {
  const { file } = await writeFixture(t, { records: [{ quotas: [{ plan: "pro" }] }] });
  const database = openLocalUnifiedIndex(file);
  t.after(() => database.close());
  const before = database.prepare("SELECT value FROM meta WHERE key = 'current_generation_id'").get().value;
  let mutate = true;
  const reader = createLocalUnifiedTelemetryV11Reader(database, { ...codecs,
    outcomeName(value) {
      if (mutate) {
        mutate = false;
        database.prepare("UPDATE meta SET value = '999999' WHERE key = 'current_generation_id'").run();
      }
      return outcomeName(value);
    },
  });
  assert.throws(() => reader.readDay(DAY), { code: "local_telemetry_v11_generation_changed" });
  assert.equal(database.isTransaction, false);
  assert.equal(database.prepare("SELECT value FROM meta WHERE key = 'current_generation_id'").get().value, before);
  assert.equal(reader.readDay(DAY).recordsByStream.usage.length, 1);
  database.exec("BEGIN");
  assert.equal(reader.readDay(DAY).recordsByStream.usage.length, 1);
  assert.equal(database.isTransaction, true, "the caller's outer transaction remains open");
  database.exec("ROLLBACK");
});

test("acquisition bounds fail closed without dropping records or mutating the index", async (t) => {
  const { file } = await writeFixture(t, { records: [{ quotas: [{ plan: "pro" }] }, { quotas: [{ plan: "pro" }] }] });
  const { database, reader } = readFixture(t, file, { limits: { dayRows: 1 } });
  const before = database.prepare("SELECT * FROM usage_event ORDER BY event_key").all();
  assert.throws(() => reader.readDay(DAY), { code: "local_telemetry_v11_day_limit_exceeded" });
  assert.throws(() => reader.readDayWithV12Evidence(DAY), { code: "local_telemetry_v11_day_limit_exceeded" });
  assert.deepEqual(database.prepare("SELECT * FROM usage_event ORDER BY event_key").all(), before);
  assert.equal(database.prepare("PRAGMA user_version").get().user_version, LOCAL_UNIFIED_INDEX_USER_VERSION);
  assert.throws(() => reader.readDay("2026-02-30"), { code: "local_telemetry_v11_invalid_day" });
  assert.throws(() => createLocalUnifiedTelemetryV11Reader(database, { ...codecs, limits: { dayRows: Infinity } }), {
    code: "local_telemetry_v11_invalid_limits",
  });
});


test("streamed quota anchors match the eager policy across runs, unknowns and equal-time contradictions", () => {
  const hash = parts => createHash("sha256").update(JSON.stringify(parts)).digest("hex");
  const contextKey = planAttributionContextKey("openai_codex", "account-plan");
  // Repeated positive anchors, ignored unknowns, tied same-plan different
  // sources, paired slots, contradictions and subsequent era restarts.
  const cases = [
    ["unknown", "unknown", "unknown"],
    ["pro", "pro", "unknown", "pro", "plus", "plus", "pro"],
    ["unknown", ["pro", "unknown"], "pro", ["unknown", "plus"], "plus"],
    ["pro", ["pro", "pro"], ["pro", "plus"], "pro", "pro", "unknown"],
    [["pro", "pro"], "pro", "plus", "unknown", "plus"],
  ];
  for (const plans of cases) {
    const rows = plans.flatMap((entry, time) => (Array.isArray(entry) ? entry : [entry])
      .map((plan, tie) => ({ observed_at_ms: START + time, plan_type: plan, limit_id: "codex",
        source_local: Buffer.alloc(32, tie + 1), source_offset: time + 1, source_ordinal: tie })));
    const eager = rows.map(row => ({ contextKey, accountScopeId: null,
      observedAtMs: row.observed_at_ms, planType: row.plan_type, planVariant: "unknown" }));
    const expected = buildPlanAttributionIndex(eager);
    const compact = compactQuotaPlanEvidence(rows.values(), [], 100);
    const actual = buildPlanAttributionIndex(compact.observations);
    assert.deepEqual(actual.eras, expected.eras);
    assert.deepEqual(actual.conflicts, expected.conflicts);
    assert.deepEqual(actual.contexts, expected.contexts);
    for (const era of expected.eras) {
      const anchors = rows.filter(row => row.observed_at_ms === era.firstObservedAtMs && row.plan_type === era.planType);
      const digests = new Set(anchors.map(row => hash(["local-quota-record-v1", row.source_local.toString("hex"),
        row.source_offset, row.source_ordinal, row.observed_at_ms])));
      assert.equal(compact.seeds.get(JSON.stringify([contextKey, null, era.planType, era.firstObservedAtMs])),
        digests.size === 1 ? [...digests][0] : null);
    }
  }
});

test("quota iteration retains two anchors beyond the former acquisition cap and refuses genuine transition overflow", () => {
  let acquired = 0;
  function* repeated() {
    for (let i = 0; i < 1_000_001; i += 1) {
      acquired += 1;
      yield { observed_at_ms: START + i, plan_type: "pro", limit_id: "codex",
        source_local: Buffer.alloc(32, 1), source_offset: i, source_ordinal: 0 };
    }
  }
  const compact = compactQuotaPlanEvidence(repeated(), [], 2);
  assert.equal(acquired, 1_000_001);
  assert.equal(compact.observations.length, 2);
  assert.equal(compact.seeds.size, 1);
  assert.equal(compact.observations[0].observedAtMs, START);
  assert.equal(compact.observations[1].observedAtMs, START + 1_000_000);
  const alternating = ["pro", "plus", "pro"].map((plan, i) => ({observed_at_ms: START+i,
    plan_type:plan,limit_id:"codex",source_local:Buffer.alloc(32,1),source_offset:i,source_ordinal:0}));
  assert.throws(() => compactQuotaPlanEvidence(alternating, [], 2), {code:"local_telemetry_v11_quota_limit_exceeded"});
});

test("small anchor budget exports every quota record and preserves marker conflicts without eager corpus acquisition", async t => {
  const records = Array.from({length:40}, (_, i) => ({at:i*1_000,quotas:[{plan:"pro"}]}));
  // A contradictory observation invalidates the captured account bracket,
  // including earlier records; streaming must inspect the entire bracket.
  records.at(-1).quotas = [{plan:"plus"}];
  const {file} = await writeFixture(t, {records});
  const markers = [marker({receivedAt:stamp(39_000)})];
  const reference = readFixture(t,file,{accountMarkers:markers});
  const expected = project(reference.reader.readDay(DAY));
  const database = openLocalUnifiedIndex(file,{readOnly:true});
  t.after(() => database.close());
  let streamed = 0;
  const guarded = new Proxy(database, {get(target,key) {
    if (key !== "prepare") { const value=Reflect.get(target,key,target); return typeof value === "function" ? value.bind(target) : value; }
    return sql => {
      const statement=target.prepare(sql);
      const corpusQuota=sql.includes("FROM quota_occurrence q") && sql.includes("ORDER BY q.observed_at_ms") && !sql.includes("q.observed_at_ms >=");
      if (!corpusQuota) return statement;
      return new Proxy(statement,{get(inner,method) {
        if(method==="all") return () => assert.fail("quota corpus must never be acquired eagerly");
        if(method==="iterate") return (...args) => {streamed+=1; return inner.iterate(...args);};
        const value=Reflect.get(inner,method,inner);return typeof value === "function" ? value.bind(inner):value;
      }});
    };
  }});
  const reader=createLocalUnifiedTelemetryV11Reader(guarded,{...codecs,accountMarkers:markers,limits:{quotaObservations:3}});
  assert.deepEqual(reader.days(),[DAY]);
  assert.deepEqual(project(reader.readDay(DAY)),expected);
  assert.equal(reader.readDay(DAY).recordsByStream.quota.length,40);
  assert.equal(streamed,2,"two streaming passes in one pinned snapshot, reused by later day reads");
  assert.ok(stream(expected,"quota").every(row=>row.accountPlanAttribution.accountTrackId===null));
});

// ---------------------------------------------------------------------------
// KC-3 model-name pass-through through the v1.1/v1.2 reader. Synthetic names.
// ---------------------------------------------------------------------------

const wire = (token) => ({ disposition: "wire_token", token });
const passThroughRecords = () => [
  { at: 0, quotas: [{ plan: "pro" }], model: ["gpt-5.6-sol", "recognized"], token: wire("gpt-5.6-sol") },
  { at: 1_000, quotas: [{ plan: "pro" }], model: ["unknown", "unrecognized"], token: wire("Nova-9:preview") },
  { at: 2_000, quotas: [{ plan: "pro" }], model: ["unknown", "unrecognized"], token: wire("accountScopeId") },
  { at: 3_000, quotas: [{ plan: "pro" }], model: ["unknown", "unrecognized"], token: { disposition: "out_of_grammar" } },
  { at: 4_000, quotas: [{ plan: "pro" }], model: ["gpt-5.6-sol", "recognized"], token: wire("GPT-5.6-SOL") },
];
const v12Successor = (day) => createTelemetryV12Day({
  day: DAY, recordsByStream: day.recordsByStream, attributionForRecord: day.attributionForRecord,
  accountObservationSecret: secret, binding, parserVersion: LOCAL_UNIFIED_INDEX_PARSER_VERSION,
  activationTime: `${DAY}T00:00:00.000Z`, continuityForRecord: day.telemetryV12Evidence.continuityForRecord,
});

test("v1.1 and v1.2 days carry pass-through tokens only from the epoch", async (t) => {
  for (const [epoch, expected] of [
    [DAY, [["gpt-5.6-sol", "openai_codex"], ["Nova-9:preview", "unknown"], ["unrecognized", "unknown"],
      ["unrecognized", "unknown"], ["GPT-5.6-SOL", "unknown"]]],
    ["2026-07-15", [["gpt-5.6-sol", "openai_codex"], ["Nova-9:preview", "unknown"], ["unrecognized", "unknown"],
      ["unrecognized", "unknown"], ["GPT-5.6-SOL", "unknown"]]],
    ["2026-08-02", [["gpt-5.6-sol", "openai_codex"], ["unknown", "unknown"], ["unknown", "unknown"],
      ["unknown", "unknown"], ["gpt-5.6-sol", "openai_codex"]]],
    [LEGACY_EPOCH, [["gpt-5.6-sol", "openai_codex"], ["unknown", "unknown"], ["unknown", "unknown"],
      ["unknown", "unknown"], ["gpt-5.6-sol", "openai_codex"]]],
  ]) {
    const { file } = await writeFixture(t, { epoch, records: passThroughRecords() });
    const { reader } = readFixture(t, file, { modelTokenPassThroughFromDay: epoch });
    const v11 = project(reader.readDay(DAY));
    parseTelemetryV11DayManifest(v11.manifest);
    for (const chunk of v11.chunks) parseTelemetryV11Chunk(chunk);
    const v12 = v12Successor(reader.readDayWithV12Evidence(DAY));
    parseTelemetryV12DayManifest(v12.manifest);
    for (const chunk of v12.chunks) parseTelemetryV12Chunk(chunk);
    for (const result of [v11, v12]) {
      assert.deepEqual(stream(result, "usage").map((row) => [row.modelId, row.provider]), expected, epoch);
      assert.equal(result.manifest.excluded.usage, 0);
      assert.equal(JSON.stringify(result).toLowerCase().includes("accountscopeid"), false);
    }
  }
});

test("pass-through attribution follows the projected provider (pinned coupling, D-ATTR)", async (t) => {
  // Inside one bound marker bracket on a pass-through day, the reviewed name
  // receives the bound account basis and the unreviewed one does not: the
  // projected provider feeds attribution, so a later catalog addition that
  // promotes `unknown` to `openai_codex` also changes this field (D-ATTR is
  // not built; the server refuses that delta until it is).
  const { file } = await writeFixture(t, { epoch: DAY, records: [
    { at: 0, quotas: [{ plan: "pro" }], model: ["gpt-5.6-sol", "recognized"], token: wire("gpt-5.6-sol") },
    { at: 1_000, quotas: [{ plan: "pro" }], model: ["gpt-5.6-sol", "recognized"], token: wire("gpt-5.6-sol") },
    { at: 1_500, quotas: [{ plan: "pro" }], model: ["unknown", "unrecognized"], token: wire("Nova-9:preview") },
  ] });
  const bracketed = stream(project(readFixture(t, file, {
    modelTokenPassThroughFromDay: DAY, accountMarkers: [marker()],
  }).reader.readDay(DAY)), "usage");
  assert.deepEqual(bracketed.map((row) => [row.modelId, row.provider]), [
    ["gpt-5.6-sol", "openai_codex"], ["gpt-5.6-sol", "openai_codex"], ["Nova-9:preview", "unknown"],
  ]);
  assert.equal(bracketed[1].accountPlanAttribution.accountBasis, "provisional_marker");
  assert.match(bracketed[1].accountPlanAttribution.accountTrackId, /^account-track:v2:/u);
  assert.equal(bracketed[2].accountPlanAttribution.accountBasis, "unavailable");
  assert.equal(bracketed[2].accountPlanAttribution.accountTrackId, null);
  // Outside any bracket the two records differ only in model and provider.
  const unbracketed = stream(project(readFixture(t, file, {
    modelTokenPassThroughFromDay: DAY,
  }).reader.readDay(DAY)), "usage");
  const strip = ({ eventId, eventTime, modelId, provider, ...rest }) => rest;
  assert.deepEqual(strip(unbracketed[2]), strip(unbracketed[1]));
  assert.notDeepEqual(strip(bracketed[2]), strip(bracketed[1]));
});

test("the reader refuses an epoch that differs from the snapshot meta", async (t) => {
  for (const value of [undefined, null, "", "2026-02-30", "2026-8-1", 20260801]) {
    assert.throws(() => createLocalUnifiedTelemetryV11Reader({ prepare() {}, exec() {} },
      { ...codecs, modelTokenPassThroughFromDay: value }), { code: "local_telemetry_v11_invalid_epoch" });
  }
  const { file } = await writeFixture(t, { records: [{ quotas: [{ plan: "pro" }] }] });
  const { database, reader } = readFixture(t, file, { modelTokenPassThroughFromDay: DAY }, false);
  for (const read of [() => reader.days(), () => reader.readDay(DAY),
    () => reader.readDayWithV12Evidence(DAY), () => reader.projectionEvidence({ binding })]) {
    assert.throws(read, { code: "local_telemetry_v11_index_unavailable" });
  }
  const matching = createLocalUnifiedTelemetryV11Reader(database, codecs);
  assert.equal(stream(project(matching.readDay(DAY)), "usage").length, 1);
  // A meta change re-initializes the snapshot and is refused, as are a
  // malformed and a missing value. Nothing is written by the reader.
  for (const change of [
    () => database.prepare("UPDATE meta SET value = ? WHERE key = ?").run(DAY, LOCAL_UNIFIED_INDEX_MODEL_TOKEN_EPOCH_META_KEY),
    () => database.prepare("UPDATE meta SET value = ? WHERE key = ?").run("not-a-day", LOCAL_UNIFIED_INDEX_MODEL_TOKEN_EPOCH_META_KEY),
    () => database.prepare("DELETE FROM meta WHERE key = ?").run(LOCAL_UNIFIED_INDEX_MODEL_TOKEN_EPOCH_META_KEY),
  ]) {
    change();
    assert.throws(() => matching.readDay(DAY), { code: "local_telemetry_v11_index_unavailable" });
  }
  assert.equal(database.prepare("SELECT COUNT(*) AS count FROM usage_event").get().count, 1);
});

test("session-model bound counts token-distinct groups", async (t) => {
  // Two unreviewed names share the stored `unknown` row in one session; the
  // session-provider scan groups by token too, so the bound must count both.
  const { file } = await writeFixture(t, { records: [
    { at: 0, quotas: [{ plan: "pro" }], model: ["unknown", "unrecognized"], token: wire("Nova-9:preview") },
    { at: 1_000, quotas: [{ plan: "pro" }], model: ["unknown", "unrecognized"], token: wire("Nova-10") },
  ] });
  assert.throws(() => readFixture(t, file, { limits: { sessionModels: 1 } }).reader.readDay(DAY),
    { code: "local_telemetry_v11_corpus_limit_exceeded" });
  assert.equal(stream(project(readFixture(t, file, { limits: { sessionModels: 2 } }).reader.readDay(DAY)),
    "usage").length, 2);
});
