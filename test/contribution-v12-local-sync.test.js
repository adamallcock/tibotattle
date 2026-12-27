import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { telemetryV12RequiredConsent } from "@app-usagemonitor/telemetry-contract";
import { readIncrementalContributionV12Review, runIncrementalContributionSyncOnce } from "../src/contribution-incremental-sync.js";
import {
  LOCAL_UNIFIED_INDEX_MODEL_TOKEN_EPOCH_META_KEY,
  defaultLocalUnifiedIndexModelTokenEpochPath, defaultLocalUnifiedIndexSecretPath,
  localUnifiedIndexModelTokenEpochFileBytes,
} from "../src/local-unified-index.js";
import { ATTRIBUTION_FIXTURE_BINDING as binding, ATTRIBUTION_FIXTURE_DAY, ATTRIBUTION_FIXTURE_START as start,
  writeAttributionFixture } from "./helpers/local-attribution-fixture.js";
import { createAttributionFixtureDevice, createAttributionFixtureService } from "./helpers/attribution-transport-fixture.js";

async function fixture(t, serviceOptions = {}, fixtureOptions = {}) {
  const directory = await mkdtemp(join(tmpdir(), "v12-local-sync-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const indexFile = join(directory, "index.sqlite");
  const stateFile = join(directory, "device.json");
  await writeAttributionFixture(indexFile, { boundaryFlags: [1, 3], ...fixtureOptions });
  const backend = await createAttributionFixtureDevice(stateFile);
  const service = createAttributionFixtureService({ successor: true, ...serviceOptions });
  return { service, options: { indexFile, stateFile, backend, origin: binding.destinationOrigin,
    consent: { ...telemetryV12RequiredConsent(), destinationOrigin: binding.destinationOrigin },
    fetchImpl: service.fetchImpl, createV12Envelope: service.createEnvelope, now: () => start,
    createV11Envelope: () => assert.fail("Successor must use its own envelope"),
    loadExistingAccountObservationSecret: async () => assert.fail("Historical plans do not load identity") } };
}

test("normal local dispatcher projects v1.2 from the actual index and resumes its own journal", async (t) => {
  const { options, service } = await fixture(t);
  const first = await runIncrementalContributionSyncOnce({ ...options, maximumChunks: 1 });
  assert.equal(first.status, "partial");
  const interrupted = await runIncrementalContributionSyncOnce({ ...options,
    fetchImpl: (url, request) => new URL(url).pathname.endsWith("/domain-activate")
      ? Promise.resolve(new Response(JSON.stringify({ error: { code: "SERVICE_UNAVAILABLE" } }),
        { status: 503, headers: { "content-type": "application/json", "cache-control": "no-store" } }))
      : options.fetchImpl(url, request) });
  assert.equal(interrupted.status, "failed");
  assert.equal(interrupted.failure.code, "service_unavailable");
  const saved = JSON.parse(await readFile(`${options.indexFile}.telemetry-v12-progress.json`, "utf8"));
  assert.equal(saved.schemaVersion, "telemetry-v12-sync-progress-v1");
  await assert.rejects(readFile(`${options.indexFile}.telemetry-v11-progress.json`), { code: "ENOENT" });
  const second = await runIncrementalContributionSyncOnce(options);
  assert.equal(second.status, "complete");
  const rows = [...service.envelopes.values()].flatMap((chunk) => chunk.records)
    .filter((row) => row.schemaVersion === "usage-event-v1.2");
  assert.equal(rows.length, 2);
  assert.equal(rows[0].boundaryFlags, null, "pre-cutoff continuity stays unknown");
  assert.equal(rows[0].tieOrder, null);
  assert.equal(rows[1].boundaryFlags, 3, "post-cutoff source boundary reaches the real upload dispatcher");
  assert.equal(rows[1].tieOrder, 0);
  assert.equal(service.capability.successor.activationTime, "2026-08-01T12:00:00.500Z");
  assert.ok(service.active());
  assert.ok(service.calls.every(({ path }) => !path.includes("telemetry-v11")));
});

test("successor grants and a persisted cutoff are required before local day projection", async (t) => {
  const { options, service } = await fixture(t, { activationTime: null });
  const result = await runIncrementalContributionSyncOnce(options);
  assert.equal(result.status, "failed");
  assert.equal(result.failure.code, "response_invalid");
  assert.equal(service.envelopes.size, 0);
  assert.equal(service.active(), null);
});

test("v1.2 consent cannot borrow the previous dictionary or an extra authority field", async (t) => {
  const { options, service } = await fixture(t);
  for (const consent of [{ ...options.consent, fieldDictionaryVersion: "telemetry-fields-v1.1" },
    { ...options.consent, activationTime: "2026-08-01T00:00:00.000Z" }]) {
    await assert.rejects(runIncrementalContributionSyncOnce({ ...options, consent }),
      { code: "contribution_incremental_sync_consent_invalid" });
  }
  assert.equal(service.calls.length, 0);
});


test("ungranted v1.2 review presents the exact inventory without inventing a cutoff", async (t) => {
  const { options, service } = await fixture(t, { granted: false });
  const review = await readIncrementalContributionV12Review(options);
  assert.equal(review.status, "ready");
  assert.equal(review.capabilities.successor.activationTime, null);
  assert.equal(review.capabilities.successor.authorizationCurrent, false);
  assert.equal(review.inventory.consent.telemetrySchemaVersion, "telemetry-contribution-v1.2");
  assert.deepEqual(review.sample.recordCounts, { usage: 2, quota: 2, session: 1 });
  assert.deepEqual(service.calls.map(({ path }) => path), ["/api/v1/device/sync-capabilities-v1.2"]);
  assert.equal(service.envelopes.size, 0);
});

test("envelope-key transport preserves transient retry floors and terminal response rejection", async (t) => {
  for (const kind of ["gateway", "redirect", "utf8", "io"]) {
    const { options } = await fixture(t);
    const result = await runIncrementalContributionSyncOnce({ ...options,
      fetchImpl: async (url, request) => {
        if (new URL(url).pathname !== "/api/v1/envelope-key") return options.fetchImpl(url, request);
        const response = new Response(new ReadableStream({
          start(controller) {
            if (kind === "io") controller.error(new Error("synthetic-key-io"));
            else {
              controller.enqueue(kind === "utf8" ? Uint8Array.of(0xff) : new TextEncoder().encode("<html>gateway</html>"));
              controller.close();
            }
          },
        }), { status: kind === "gateway" || kind === "redirect" ? 503 : 200,
          headers: { "content-type": "application/json", "cache-control": "no-store", "retry-after": "60" } });
        if (kind === "redirect") Object.defineProperty(response, "redirected", { value: true });
        return response;
      },
    });
    assert.equal(result.failure.code, ["gateway", "io"].includes(kind) ? "service_unavailable" : "response_invalid", kind);
    assert.equal(result.failure.retryable, ["gateway", "io"].includes(kind), kind);
    if (kind === "gateway") assert.equal(result.failure.retryAfterMilliseconds, 60_000);
    assert.equal(result.acknowledgedThroughDay, null);
    assert.equal(result.chunksUploaded, 0);
  }
});

// ---------------------------------------------------------------------------
// KC-3 model-name pass-through at the v1.1/v1.2 root. Synthetic names only.
// ---------------------------------------------------------------------------

const NEXT_DAY = "2026-08-02";
const wire = (token) => ({ disposition: "wire_token", token });
const epochFileFor = (indexFile) => defaultLocalUnifiedIndexModelTokenEpochPath(
  defaultLocalUnifiedIndexSecretPath(indexFile),
);

test("a pass-through upgrade re-stages earlier days with unchanged chunk digests and uploads tokens only for new days", async (t) => {
  const { options, service } = await fixture(t, { throughDay: NEXT_DAY },
    { eventOffsetsMs: [0, 86_400_000], declarations: [undefined, { model: ["unknown", "unrecognized"] }] });
  const usageRows = (calls) => calls.filter(({ path }) => path === "/api/v1/contributions")
    .map(({ body }) => service.envelopes.get(body.ciphertext))
    .flatMap((chunk) => chunk.records.filter((record) => record.schemaVersion === "usage-event-v1.2"));
  const manifests = (calls) => new Map(calls
    .filter(({ path }) => path === "/api/v1/device/telemetry/v1.2/day-manifests")
    .map(({ body }) => [body.day, body]));
  // Before the upgrade: the token-less rows a 0.1.28 index holds.
  const first = await runIncrementalContributionSyncOnce(options);
  assert.equal(first.status, "complete");
  const firstCalls = [...service.calls];
  assert.deepEqual(usageRows(firstCalls).map((row) => [row.eventTime.slice(0, 10), row.modelId, row.provider]), [
    [ATTRIBUTION_FIXTURE_DAY, "gpt-5.6-sol", "openai_codex"], [NEXT_DAY, "unknown", "unknown"],
  ]);
  // After the upgrade: the v24 reparse records the declared names and the
  // pass-through day is the next day. Same events, same device, same service.
  const upgraded = join(options.indexFile, "..", "upgraded");
  await mkdir(upgraded, { mode: 0o700 });
  const indexFile = join(upgraded, "index.sqlite");
  await writeAttributionFixture(indexFile, { boundaryFlags: [1, 3], eventOffsetsMs: [0, 86_400_000],
    modelTokenPassThroughFromDay: NEXT_DAY, declarations: [
      { token: wire("GPT-5.6-SOL") },
      { model: ["unknown", "unrecognized"], token: wire("Nova-9:preview") },
    ] });
  const second = await runIncrementalContributionSyncOnce({ ...options, indexFile });
  assert.equal(second.status, "complete");
  const secondCalls = service.calls.slice(firstCalls.length);
  const before = manifests(firstCalls);
  const after = manifests(secondCalls);
  // The earlier day is staged again with byte-identical chunks, so none of
  // its chunks is uploaded again.
  assert.deepEqual(after.get(ATTRIBUTION_FIXTURE_DAY).chunks, before.get(ATTRIBUTION_FIXTURE_DAY).chunks);
  assert.notDeepEqual(after.get(NEXT_DAY).chunks, before.get(NEXT_DAY).chunks);
  const uploaded = secondCalls.filter(({ path }) => path === "/api/v1/contributions")
    .map(({ body }) => service.envelopes.get(body.ciphertext).chunkId);
  assert.ok(uploaded.length > 0);
  assert.ok(uploaded.every((chunkId) => chunkId.split(":")[1] === NEXT_DAY), uploaded.join(","));
  assert.deepEqual(usageRows(secondCalls).map((row) => [row.eventTime.slice(0, 10), row.modelId, row.provider]), [
    [NEXT_DAY, "Nova-9:preview", "unknown"],
  ]);
});

test("contribution refuses an unavailable epoch and never falls back to legacy", async (t) => {
  for (const [label, fixtureOptions, prepare, code, retryable] of [
    ["meta_missing", { modelTokenPassThroughFromDay: null }, async () => {}, "index_unavailable", true],
    ["meta_invalid", {}, async (indexFile) => {
      const raw = new DatabaseSync(indexFile);
      try {
        raw.prepare("UPDATE meta SET value = ? WHERE key = ?")
          .run("2026-02-30", LOCAL_UNIFIED_INDEX_MODEL_TOKEN_EPOCH_META_KEY);
      } finally { raw.close(); }
    }, "model_token_epoch_unavailable", false],
    ["file_invalid", {}, async (indexFile) => writeFile(epochFileFor(indexFile), "", { mode: 0o600 }),
      "model_token_epoch_unavailable", false],
    ["file_conflict", {}, async (indexFile) => writeFile(epochFileFor(indexFile),
      localUnifiedIndexModelTokenEpochFileBytes("2026-01-01"), { mode: 0o600 }),
    "model_token_epoch_unavailable", false],
  ]) {
    const { options, service } = await fixture(t, {}, fixtureOptions);
    await prepare(options.indexFile);
    const result = await runIncrementalContributionSyncOnce(options);
    assert.equal(result.status, "failed", label);
    assert.deepEqual(result.failure, { code, retryable, deviceUnavailable: false, retryAfterMilliseconds: null }, label);
    assert.equal(result.networkActivity, false, label);
    assert.equal(service.calls.length, 0, label);
    assert.equal(service.envelopes.size, 0, label);
    // The review shows the upload's exact projection, so it refuses alike.
    assert.deepEqual(await readIncrementalContributionV12Review(options), { status: "unavailable", code }, label);
    assert.equal(service.envelopes.size, 0, label);
  }
});

test("the pass-through day is part of the resumable projection identity", async (t) => {
  const { options } = await fixture(t);
  const sourceFingerprints = async () => {
    const written = [];
    await runIncrementalContributionSyncOnce({ ...options,
      progressStore: { read: async () => null, write: async (value) => { if (value !== null) written.push(value); } } });
    assert.ok(written.length > 0);
    return [...new Set(written.map((value) => value.sourceFingerprint))];
  };
  const before = await sourceFingerprints();
  assert.equal(before.length, 1);
  assert.deepEqual(await sourceFingerprints(), before, "an unchanged publication resumes");
  // Same generation, same projected bytes for this legacy day, different
  // pass-through day: a staged prefix from the old day must not be resumed.
  const raw = new DatabaseSync(options.indexFile);
  try {
    raw.prepare("UPDATE meta SET value = ? WHERE key = ?")
      .run("2026-09-01", LOCAL_UNIFIED_INDEX_MODEL_TOKEN_EPOCH_META_KEY);
  } finally { raw.close(); }
  const after = await sourceFingerprints();
  assert.equal(after.length, 1);
  assert.notEqual(after[0], before[0]);
});

test("only the activation request receives the extended local v1.2 proof deadline", async (t) => {
  const { options } = await fixture(t);
  const observed = [];
  const runV12Sync = async ({ requestTimeoutMs, activationTimeoutMs, maxDurationMs }) => {
    observed.push({ requestTimeoutMs, activationTimeoutMs, maxDurationMs });
    return { status: "partial", daysTotal: 1, daysSynced: 0, daysPending: 1, chunksUploaded: 0 };
  };
  const input = { ...options, runV12Sync, requestTimeoutMilliseconds: 15_000, maximumDurationMilliseconds: 150_000 };
  await runIncrementalContributionSyncOnce({ ...input, activationTimeoutMilliseconds: 105_000 });
  await runIncrementalContributionSyncOnce(input);
  assert.deepEqual(observed, [
    { requestTimeoutMs: 15_000, activationTimeoutMs: 105_000, maxDurationMs: 150_000 },
    { requestTimeoutMs: 15_000, activationTimeoutMs: 15_000, maxDurationMs: 150_000 },
  ]);
  for (const activationTimeoutMilliseconds of [999, 300_001, null, "1000"]) {
    await assert.rejects(runIncrementalContributionSyncOnce({ ...input, activationTimeoutMilliseconds }),
      error => error.code?.endsWith("invalid_configuration"));
  }
  assert.equal(observed.length, 2);
});
