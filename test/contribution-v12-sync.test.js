import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  canonicalTelemetryV12Json, parseTelemetryV12DayManifest, parseTelemetryV12DomainManifest,
  telemetryV12RequiredConsent, telemetryV12DomainManifestDigestInput,
} from "@app-usagemonitor/telemetry-contract";
import {
  ACCOUNTLESS_V12_UPLOAD_AUTHORIZATION_BASIS,
  ACCOUNTLESS_V12_UPLOAD_POLICY_VERSION,
  ACCOUNTLESS_V12_UPLOAD_SCHEMA_VERSION,
  createTelemetryV12Day, readTelemetryV12Capabilities, runTelemetryV12Sync, telemetryV12FieldInventory,
} from "../src/contribution/index.js";
import { DEPLOYMENT_ENDPOINTS } from "../config/deployment-endpoints.js";

const day = "2026-08-28";
const now = Date.parse(day + "T13:00:00.000Z");
const origin = "https://community.example.test";
const uuid = (number) => "00000000-0000-4000-8000-" + number.toString(16).padStart(12, "0");
const authorization = "Device um_device_" + uuid(1) + "." + "a".repeat(43);
const hash = (value) => createHash("sha256").update(value, "utf8").digest("hex");
const json = (value, status = 200, headers = {}) => new Response(JSON.stringify(value), {
  status, headers: { "content-type": "application/json", "cache-control": "no-store", ...headers },
});
function usage(index, selectedDay = day) {
  return {
    schemaVersion: "usage-event-v1.0", eventId: "event:v2:" + index.toString(16).padStart(64, "0"),
    eventTime: selectedDay + "T12:05:00.000Z", sessionUuid: "synthetic-session",
    provider: "openai_codex", modelId: "gpt-5.6-sol", speedMode: "standard", apiServiceTier: "default",
    surface: "local_interactive_unclassified", billingSurface: "chatgpt_subscription",
    reasoningEffort: "high", agentScope: "root", outcome: "completed", totalInputContextTokens: 100,
    components: { inputUncachedTokens: 10, inputCacheReadTokens: 90, inputCacheWriteTokens: 0,
      outputTextTokens: 20, outputReasoningTokens: 1, outputCombinedTokens: null },
  };
}
function quota(index = 0, selectedDay = day) {
  return {
    observationId: `quota-occurrence:v1:${index.toString(16).padStart(64, "0")}`,
    observedTime: selectedDay + "T12:05:00.000Z", provider: "openai_codex",
    planType: "plus", planVariant: "unknown", limitId: "codex", slot: "secondary",
    usedPercent: 12, windowDurationMinutes: 10_080, resetsAt: "2026-08-31T12:00:00.000Z",
  };
}
function preparedDay(selectedDay = day, count = 1, parserVersion = "synthetic-v12-sync") {
  return createTelemetryV12Day({ day: selectedDay, parserVersion,
    recordsByStream: { usage: Array.from({ length: count }, (_, index) => usage(index, selectedDay)) } });
}

// The synthetic predecessor follows the Worker contract: its range is the
// device's ready days, seeded with the current day while none is ready, and its
// fingerprint pins only the active generation. The two legacy switches restore
// the earlier server contract (refuse a device without a ready day; fingerprint
// its ready days) so the client-visible consequence of each stays tested.
function server({ count = 1, capabilitiesChange = {}, predecessorChange = {}, destinationOrigin = origin,
  refuseWithoutReadyDay = false, fingerprintReadyDays = false } = {}) {
  let sequence = 10;
  const manifests = new Map();
  const envelopes = new Map();
  const authorizations = new Map();
  const calls = [];
  let active = null;
  const capability = {
    schemaVersion: "device-sync-capabilities-v1.2", destinationOrigin,
    enrollmentNamespace: "synthetic_enrollment_namespace", identityVersion: "account-track-v2",
    authorityKind: "social", successor: {
      schemaVersion: "telemetry-contribution-v1.2", envelopeSchemaVersion: "telemetry-envelope-v1.2",
      lifecycle: "accepted", requiredConsent: telemetryV12RequiredConsent(),
      consentCurrent: true, authorizationCurrent: true, activationTime: "2026-08-28T00:00:00.000Z",
    }, ...capabilitiesChange,
  };
  const fetchImpl = async (url, options) => {
    assert.equal(options.credentials, "omit");
    assert.equal(options.redirect, "error");
    assert.equal(options.cache, "no-store");
    assert.ok(options.signal instanceof AbortSignal);
    assert.equal(new URL(url).origin, destinationOrigin);
    const path = new URL(url).pathname;
    const body = options.body === undefined ? null : JSON.parse(options.body);
    calls.push({ path, body });
    if (path === "/api/v1/device/sync-capabilities-v1.2") return json(capability);
    if (path === "/api/v1/me/telemetry-v12/domain-predecessor") {
      assert.deepEqual(body, {});
      const readyDays = [...manifests.values()]
        .filter((candidate) => candidate.chunks.size === candidate.manifest.chunks.length)
        .map((candidate) => candidate.manifest.day).sort();
      if (refuseWithoutReadyDay && readyDays.length === 0) {
        return json({ error: { code: "TELEMETRY_MANIFEST_INCOMPLETE" } }, 409);
      }
      const known = readyDays.length ? readyDays : [new Date(now).toISOString().slice(0, 10)];
      return json({
        schemaVersion: "telemetry-domain-predecessor-v1.2", token: uuid(sequence++),
        previousGenerationId: active?.generationId ?? null,
        legacyFingerprint: hash(JSON.stringify([active?.generationId ?? null,
          ...(fingerprintReadyDays ? readyDays : [])])),
        fromDay: known[0], throughDay: known.at(-1), expiresAt: "2026-08-29T13:00:00.000Z", ...predecessorChange,
      }, 201);
    }
    if (path === "/api/v1/device/telemetry/v1.2/day-manifests") {
      parseTelemetryV12DayManifest(body);
      const key = body.day + ":" + body.manifestDigest;
      if (!manifests.has(key)) manifests.set(key, { manifest: body, id: uuid(sequence++), chunks: new Map() });
      const candidate = manifests.get(key);
      return json({ manifestId: candidate.id, day: body.day, manifestDigest: body.manifestDigest,
        state: candidate.chunks.size === body.chunks.length ? "ready" : "staged",
        expectedChunks: body.chunks.length,
        stagedChunks: [...candidate.chunks.values()].map((chunk) => ({
          chunkId: chunk.chunkId, chunkDigest: chunk.chunkDigest, recordCount: chunk.records.length,
        })),
      }, 201);
    }
    if (path === "/api/v1/device/upload-authorizations") {
      assert.equal(body.telemetrySchemaVersion, "telemetry-contribution-v1.2");
      const uploadAuthorization = "um_device_upload_" + uuid(sequence++) + "." + "b".repeat(43);
      authorizations.set("Upload " + uploadAuthorization, body);
      return json({ uploadAuthorization, expiresAt: "2026-08-28T14:00:00.000Z" }, 201);
    }
    if (path === "/api/v1/contributions") {
      const bound = authorizations.get(options.headers.authorization);
      assert.equal(bound.envelopeDigest, hash(options.body));
      assert.equal(bound.contentLengthBytes, Buffer.byteLength(options.body, "utf8"));
      assert.equal(body.schemaVersion, "telemetry-envelope-v1.2");
      const chunk = envelopes.get(body.ciphertext);
      const candidate = manifests.get(chunk.chunkId.split(":")[1] + ":" + chunk.manifestDigest);
      const replayed = candidate.chunks.has(chunk.chunkId);
      candidate.chunks.set(chunk.chunkId, chunk);
      return json({ schemaVersion: "telemetry-chunk-receipt-v1.2", contributionId: "chunk:" + uuid(sequence++),
        manifestId: candidate.id, chunkId: chunk.chunkId, chunkRevision: 1, status: "staged", replayed,
        recordCounts: { declared: chunk.records.length, accepted: chunk.records.length },
      }, 202);
    }
    if (path === "/api/v1/me/telemetry-v12/domain-activate") {
      parseTelemetryV12DomainManifest(body);
      assert.equal(body.manifestDigest, hash(telemetryV12DomainManifestDigestInput(body)));
      for (const entry of body.days) {
        const candidate = manifests.get(entry.day + ":" + entry.manifestDigest);
        assert.equal(candidate.id, entry.manifestId);
        assert.equal(candidate.chunks.size, candidate.manifest.chunks.length);
      }
      active = { schemaVersion: "telemetry-domain-activation-v1.2", generationId: uuid(sequence++),
        manifestDigest: body.manifestDigest, fromDay: body.fromDay, throughDay: body.throughDay, replay: false };
      return json(active, 201);
    }
    throw new Error("Unexpected synthetic route");
  };
  return {
    calls, manifests, envelopes, capability, active: () => active,
    options: {
      serverBaseUrl: destinationOrigin, deviceAuthorization: authorization, consent: telemetryV12RequiredConsent(),
      days: [day], clock: () => now, readDay: (selectedDay) => preparedDay(selectedDay, selectedDay === day ? count : 0),
      createEnvelope: async (chunk) => {
        assert.ok(Object.isFrozen(chunk.records[0].components));
        const ciphertext = (sequence++).toString(16).padStart(64, "0");
        envelopes.set(ciphertext, chunk);
        return { schemaVersion: "telemetry-envelope-v1.2", synthetic: false, keyId: "key:synthetic-v12",
          wrappedKey: "a".repeat(342), iv: "a".repeat(16), ciphertext };
      },
      fetchImpl,
    },
  };
}

test("v1.2 capabilities are separate, read-only and cannot authorize themselves", async () => {
  const fixture = server();
  assert.deepEqual(await readTelemetryV12Capabilities(fixture.options), fixture.capability);
  assert.deepEqual(fixture.calls.map(({ path }) => path), ["/api/v1/device/sync-capabilities-v1.2"]);
  assert.equal(fixture.manifests.size, 0);
});

test("v1.2 stages, encrypts and acknowledges only a complete successor domain", async () => {
  const fixture = server();
  const result = await runTelemetryV12Sync(fixture.options);
  assert.equal(result.status, "complete");
  assert.equal(result.failure, null);
  assert.equal(result.recordsUploaded, 1);
  assert.equal(result.acknowledgedThroughDay, day);
  assert.ok(fixture.calls.some(({ path }) => path === "/api/v1/me/telemetry-v12/domain-activate"));
  assert.ok(fixture.calls.every(({ path }) => !path.includes("v1.1") && !path.includes("telemetry-v11")));
});

test("v1.2 stages a corrected Astra day against its acknowledged predecessor and skips identical retried chunks", async () => {
  const fixture = server();
  const prior = [
    { ...usage(0), modelId: "unknown", reasoningEffort: "unknown" },
    { ...usage(1), modelId: "unknown", reasoningEffort: "unknown" },
    { ...usage(2), modelId: "unknown", speedMode: "unknown", reasoningEffort: "unknown" },
  ];
  const corrected = [
    { ...prior[0], modelId: "gpt-6.3-astra", reasoningEffort: "persistent" },
    { ...prior[1], modelId: "gpt-6.3-astra-healthcare" },
    prior[2],
  ];
  const run = (parserVersion, records) => runTelemetryV12Sync({ ...fixture.options,
    readDay: (selectedDay) => createTelemetryV12Day({ day: selectedDay, parserVersion,
      recordsByStream: { usage: records } }),
  });
  const initial = await run("unified-rollout-typed-v22", prior);
  assert.equal(initial.status, "complete");
  assert.equal(initial.recordsUploaded, 3);
  const previous = fixture.active();
  const replacement = await run("unified-rollout-typed-v23", corrected);
  assert.equal(replacement.status, "complete");
  assert.equal(replacement.recordsUploaded, 3);
  assert.notEqual(fixture.active().manifestDigest, previous.manifestDigest);
  const uploaded = [...fixture.envelopes.values()];
  assert.equal(uploaded.length, 2);
  assert.deepEqual(uploaded[1].records.map(record => record.eventId),
    uploaded[0].records.map(record => record.eventId));
  assert.deepEqual(uploaded[1].records.map(record => [record.modelId, record.speedMode, record.reasoningEffort]),
    [["gpt-6.3-astra", "standard", "persistent"], ["gpt-6.3-astra-healthcare", "standard", "unknown"],
      ["unknown", "unknown", "unknown"]]);
  const replay = await run("unified-rollout-typed-v23", corrected);
  assert.equal(replay.status, "complete");
  assert.equal(replay.chunksSkipped, 1);
  assert.equal(replay.chunksUploaded, 0);
  assert.equal(replay.recordsUploaded, 0);
  assert.equal(fixture.manifests.size, 2);
});

test("v1.2 resumes a partial day without reposting an accepted chunk", async () => {
  const fixture = server({ count: 201 });
  const first = await runTelemetryV12Sync({ ...fixture.options, maxChunks: 1 });
  assert.equal(first.status, "partial");
  assert.equal(first.acknowledgedThroughDay, null);
  const second = await runTelemetryV12Sync(fixture.options);
  assert.equal(second.status, "complete");
  assert.equal(second.chunksUploaded, 1);
  assert.equal(second.chunksSkipped, 1);
  assert.equal(fixture.calls.filter(({ path }) => path === "/api/v1/contributions").length, 2);
});

function recordedPredecessors(fixture) {
  const responses = [];
  return {
    responses,
    fetchImpl: async (url, request) => {
      const response = await fixture.options.fetchImpl(url, request);
      if (new URL(url).pathname === "/api/v1/me/telemetry-v12/domain-predecessor") {
        responses.push({ status: response.status, body: await response.clone().json() });
      }
      return response;
    },
  };
}

function journalOptions() {
  let saved = null;
  return {
    current: () => saved,
    options: {
      progressStore: { read: async () => saved, write: async (value) => { saved = value; } },
      sourcePublication: { fingerprint: "synthetic-v12-publication", parserVersion: "synthetic-v12-sync" },
    },
  };
}

test("a never-uploaded install bootstraps its first domain and keeps the journal's pin", async () => {
  const fixture = server();
  const recorded = recordedPredecessors(fixture);
  const journal = journalOptions();
  const result = await runTelemetryV12Sync({ ...fixture.options, ...journal.options,
    days: ["2026-08-27", day], readDay: (selectedDay) => preparedDay(selectedDay, 1),
    fetchImpl: recorded.fetchImpl });
  assert.equal(result.status, "complete");
  assert.equal(result.failure, null);
  assert.equal(result.chunksUploaded, 2);
  assert.equal(result.acknowledgedThroughDay, day);
  assert.equal(journal.current(), null);
  // Before staging: nothing is ready, so the range is the current day. After
  // staging: the range is the run's own ready days, under the same pin.
  assert.deepEqual(recorded.responses.map(({ status, body }) => [status, body.fromDay, body.throughDay]),
    [[201, day, day], [201, "2026-08-27", day]]);
  assert.equal(recorded.responses[1].body.legacyFingerprint, recorded.responses[0].body.legacyFingerprint);
});

test("a predecessor refused until a day is ready strands a never-uploaded install", async () => {
  const fixture = server({ refuseWithoutReadyDay: true });
  for (let pass = 0; pass < 2; pass += 1) {
    const result = await runTelemetryV12Sync(fixture.options);
    assert.equal(result.status, "failed");
    assert.equal(result.failure.code, "revision_conflict");
    assert.equal(result.failure.retryable, true);
    assert.equal(result.chunksUploaded, 0);
  }
  assert.equal(fixture.manifests.size, 0);
  assert.ok(fixture.calls.every(({ path }) => path !== "/api/v1/contributions"));
});

test("a fingerprint that moves when the run's own days become ready fails the journal's final check", async () => {
  const fixture = server({ fingerprintReadyDays: true });
  const journal = journalOptions();
  const result = await runTelemetryV12Sync({ ...fixture.options, ...journal.options });
  assert.equal(result.status, "failed");
  assert.equal(result.failure.code, "revision_conflict");
  assert.equal(result.chunksUploaded, 1);
  assert.equal(fixture.active(), null);
  assert.ok(fixture.calls.every(({ path }) => !path.endsWith("/domain-activate")));
});

test("v1.2 rejects legacy consent and legacy capability shapes before preparing data", async () => {
  const fixture = server();
  await assert.rejects(runTelemetryV12Sync({ ...fixture.options,
    consent: { ...telemetryV12RequiredConsent(), telemetrySchemaVersion: "telemetry-contribution-v1.1" } }),
  { code: "contribution_incremental_sync_consent_invalid" });
  assert.equal(fixture.calls.length, 0);
  for (const change of [{ schemaVersion: "device-sync-capabilities-v1.1" }, { extra: true }]) {
    const incompatible = server({ capabilitiesChange: change });
    const result = await runTelemetryV12Sync({ ...incompatible.options, readDay: () => assert.fail("must not prepare") });
    assert.equal(result.failure.code, "response_invalid");
    assert.equal(incompatible.manifests.size, 0);
  }
});

test("staged or ungranted successors cannot use an otherwise valid legacy device", async () => {
  for (const change of [{ lifecycle: "staged", authorizationCurrent: false },
    { consentCurrent: false, authorizationCurrent: false }]) {
    const fixture = server();
    Object.assign(fixture.capability.successor, change);
    const result = await runTelemetryV12Sync({ ...fixture.options, readDay: () => assert.fail("must not prepare") });
    assert.equal(result.failure.code, "consent_rejected");
    assert.equal(fixture.manifests.size, 0);
  }
});

test("accountless v1.2 requires its separate exact policy tuple", async () => {
  const localOrigin = "http://127.0.0.1:9876";
  const fixture = server({ destinationOrigin: localOrigin, capabilitiesChange: { authorityKind: "accountless" } });
  fixture.capability.successor.consentCurrent = false;
  const { consent: unused, ...options } = fixture.options;
  void unused;
  const authority = { schemaVersion: ACCOUNTLESS_V12_UPLOAD_SCHEMA_VERSION,
    policyVersion: ACCOUNTLESS_V12_UPLOAD_POLICY_VERSION,
    authorizationBasis: ACCOUNTLESS_V12_UPLOAD_AUTHORIZATION_BASIS,
    telemetrySchemaVersion: "telemetry-contribution-v1.2" };
  await assert.rejects(runTelemetryV12Sync({ ...options, laboratory: true,
    authorization: { ...authority, telemetrySchemaVersion: "telemetry-contribution-v1.1" } }),
  { code: "contribution_incremental_sync_authorization_invalid" });
  assert.equal(fixture.calls.length, 0);
  const result = await runTelemetryV12Sync({ ...options, laboratory: true, authorization: authority });
  assert.equal(result.status, "complete");
});


test("a changed collection cutoff fences final activation and invalidates the resumed context", async () => {
  const fixture = server();
  const result = await runTelemetryV12Sync({ ...fixture.options,
    readDay: async (selectedDay, context) => {
      assert.equal(context.activationTime, "2026-08-28T00:00:00.000Z");
      return fixture.options.readDay(selectedDay, context);
    },
    createEnvelope: async (chunk) => {
      const envelope = await fixture.options.createEnvelope(chunk);
      fixture.capability.successor.activationTime = "2026-08-28T01:00:00.000Z";
      return envelope;
    } });
  assert.equal(result.status, "failed");
  assert.equal(result.failure.code, "revision_conflict");
  assert.ok(fixture.calls.every(({ path }) => !path.endsWith("/domain-activate")));
});


test("transient gateway responses retry with bounded delays and discard rejected bodies", async () => {
  for (const status of [408, 429, 502, 503]) {
    for (const headers of [{ "content-type": "text/html" }, { "content-type": "application/json", "cache-control": "no-store" }]) {
      let cancelled = false;
      const fixture = server();
      const result = await runTelemetryV12Sync({ ...fixture.options, fetchImpl: async () => new Response(
        new ReadableStream({
          start(controller) { controller.enqueue(new TextEncoder().encode("<html>synthetic gateway error</html>")); },
          pull(controller) { controller.close(); },
          cancel() { cancelled = true; },
        }), { status, headers: { ...headers, "retry-after": "60" } },
      ) });
      assert.equal(result.failure.code, "service_unavailable");
      assert.equal(result.failure.retryable, true);
      assert.equal(result.failure.retryAfterMilliseconds, 60_000);
      assert.equal(result.acknowledgedThroughDay, null);
      assert.equal(result.chunksUploaded, 0);
      if (status !== 429 || headers["content-type"] === "text/html") assert.equal(cancelled, true);
    }
  }
  for (const [header, delay] of [["999999999", 604_800_000], ["invalid", null],
    ["Fri, 28 Aug 2026 13:01:00 GMT", 60_000]]) {
    const result = await runTelemetryV12Sync({ ...server().options,
      fetchImpl: async () => new Response(null, { status: 503, headers: { "retry-after": header } }) });
    assert.equal(result.failure.retryAfterMilliseconds, delay);
  }
});

test("body IO interruptions retry while malformed successful receipts and redirects stay terminal", async () => {
  for (const kind of ["io", "json", "utf8", "redirect", "redirect503", "401", "403"]) {
    const response = new Response(new ReadableStream({
      start(controller) {
        if (kind === "io") controller.error(new Error("private-synthetic-body-error"));
        else {
          controller.enqueue(kind === "utf8" ? Uint8Array.of(0xff) : new TextEncoder().encode('{"incomplete":'));
          controller.close();
        }
      },
    }), { status: kind === "redirect503" ? 503 : ["401", "403"].includes(kind) ? Number(kind) : 200,
      headers: { "content-type": "application/json", "cache-control": "no-store" } });
    if (kind.startsWith("redirect")) Object.defineProperty(response, "redirected", { value: true });
    const result = await runTelemetryV12Sync({ ...server().options, fetchImpl: async () => response });
    assert.equal(result.failure.code, kind === "io" ? "service_unavailable" : "response_invalid", kind);
    assert.equal(result.failure.retryable, kind === "io", kind);
    assert.equal(result.acknowledgedThroughDay, null);
    assert.equal(JSON.stringify(result).includes("private-synthetic"), false);
  }
});


// Offline characterization of the 0.1.34 and c03b4dff4 reader. All endpoints
// are in memory. A partial vector must never be represented as an unchanged one.
function receiptHarness({ narrow = false, extra = null } = {}) {
  const fixture = server({
    destinationOrigin: "http://127.0.0.1:9876",
    capabilitiesChange: { authorityKind: "accountless" },
    predecessorChange: { ...(narrow ? { fromDay: day, throughDay: day } : {}),
      ...(extra === "predecessor" ? { supportsScopedActivation: true } : {}) },
  });
  fixture.capability.successor.consentCurrent = false;
  if (extra === "successor") fixture.capability.successor.supportsScopedActivation = true;
  const { consent: unused, ...options } = fixture.options;
  void unused;
  const authority = {
    schemaVersion: ACCOUNTLESS_V12_UPLOAD_SCHEMA_VERSION,
    policyVersion: ACCOUNTLESS_V12_UPLOAD_POLICY_VERSION,
    authorizationBasis: ACCOUNTLESS_V12_UPLOAD_AUTHORIZATION_BASIS,
    telemetrySchemaVersion: "telemetry-contribution-v1.2",
  };
  const days = ["2026-08-26", "2026-08-27", day];
  const journal = journalOptions();
  const requests = [];
  async function attempt(reply) {
    const outcome = await runTelemetryV12Sync({
      ...options, ...journal.options, laboratory: true, authorization: authority,
      requestTimeoutMs: 15_000, maxDurationMs: 60_000, days,
      readDay: (date) => createTelemetryV12Day({ day: date, parserVersion: "synthetic-v12-sync",
        recordsByStream: { usage: [usage(days.indexOf(date) + 1, date)] } }),
      fetchImpl: async (url, init) => {
        if (!new URL(url).pathname.endsWith("/domain-activate")) return options.fetchImpl(url, init);
        const body = JSON.parse(init.body);
        parseTelemetryV12DomainManifest(body);
        requests.push(body);
        const commit = () => options.fetchImpl(url, init);
        return reply ? reply(body, commit) : commit();
      },
    });
    return { outcome, staged: journal.current()?.validatedDays ?? null };
  }
  return { requests, attempt, days, active: fixture.active, registrations: () =>
    fixture.calls.filter(({ path }) => path.endsWith("/day-manifests")).length };
}

function normalReceipt(request) {
  return { schemaVersion: "telemetry-domain-activation-v1.2", generationId: uuid(777),
    manifestDigest: request.manifestDigest, fromDay: request.fromDay,
    throughDay: request.throughDay, replay: false };
}

for (const [label, reply, status, retryable, saved] of [
  ["unexpected pending body with 202", () => json({ status: "pending" }, 202), "response_invalid", false, 3],
  ["unexpected result field in 201", (m) => json({ ...normalReceipt(m), deferredDays: 1 }, 201), "response_invalid", false, 3],
  ["narrower 201 result", (m) => json({ ...normalReceipt(m), fromDay: day }, 201), "response_invalid", false, 3],
  ["changed manifest digest", (m) => json({ ...normalReceipt(m), manifestDigest: hash("other") }, 201), "response_invalid", false, 3],
  ["unrecognized 409", () => json({ error: { code: "NEW_DEFERRED_STATUS" } }, 409), "authorization_rejected", false, 3],
  ["known conflict 409", () => json({ error: { code: "TELEMETRY_MANIFEST_CONFLICT" } }, 409), "revision_conflict", true, null],
  ["attempt limiter", () => json({ error: { code: "ATTEMPT_LIMIT_REACHED" } }, 429, { "Retry-After": "60" }), "admission_exhausted", true, 3],
  ["bounded service unavailable", () => json({ error: { code: "BACKEND_STORAGE_UNAVAILABLE" } }, 503, { "Retry-After": "60" }), "service_unavailable", true, 3],
]) {
  test("v1.2 release response behavior for " + label, async () => {
    const h = receiptHarness();
    const { outcome, staged } = await h.attempt(reply);
    assert.deepEqual(h.requests[0].days.map((x) => x.day), h.days);
    assert.deepEqual([outcome.status, outcome.failure?.code, outcome.failure?.retryable,
      outcome.daysSynced, outcome.acknowledgedThroughDay, staged],
    [status === "admission_exhausted" ? "partial" : "failed", status, retryable, 0, null, saved]);
    assert.equal(h.requests.length, 1);
    if (["admission_exhausted", "service_unavailable"].includes(status)) {
      assert.equal(outcome.failure.retryAfterMilliseconds, 60_000);
    }
  });
}

test("v1.2 narrowed predecessor still sends all local days and retries without another chunk", async () => {
  const h = receiptHarness({ narrow: true });
  const first = await h.attempt(() => json({}, 503, { "Retry-After": "60" }));
  const second = await h.attempt();
  assert.deepEqual(h.requests.map((r) => r.days.map((d) => d.day)), [h.days, h.days]);
  assert.notEqual(h.requests[0].predecessor.token, h.requests[1].predecessor.token);
  assert.equal(h.requests[0].manifestDigest, h.requests[1].manifestDigest);
  assert.equal(h.registrations(), 3);
  assert.equal(first.outcome.chunksUploaded, 3);
  assert.equal(second.outcome.chunksUploaded, 0);
  assert.equal(second.outcome.status, "complete");
  assert.equal(second.outcome.daysSynced, 3);
  assert.equal(second.staged, null);
});

test("a legacy unchanged receipt represents the whole vector to the reader", async () => {
  const h = receiptHarness();
  const { outcome, staged } = await h.attempt((m) => json({
    ...normalReceipt(m), requestedManifestDigest: m.manifestDigest,
    unchanged: true, replay: true, manifestDigest: hash("previous-activation"),
  }, 201));
  assert.deepEqual([outcome.status, outcome.daysSynced, outcome.daysPending, outcome.acknowledgedThroughDay, staged],
    ["complete", 3, 0, day, null]);
});

test("a v1.2 generation cannot omit a middle UTC day", async () => {
  const h = receiptHarness();
  await h.attempt();
  const [m] = h.requests;
  assert.throws(() => parseTelemetryV12DomainManifest({ ...m, days: [m.days[0], m.days[2]] }));
  const shorter = { ...m, days: m.days.slice(1), fromDay: m.days[1].day };
  assert.notEqual(hash(telemetryV12DomainManifestDigestInput(shorter)), m.manifestDigest);
});

for (const extra of ["successor", "predecessor"]) {
  test("an extra scoped capability in the closed v1.2 " + extra + " fails before upload", async () => {
    const h = receiptHarness({ extra });
    const { outcome, staged } = await h.attempt();
    assert.deepEqual([outcome.status, outcome.failure?.code, outcome.failure?.retryable,
      outcome.acknowledgedThroughDay, staged, h.registrations(), h.requests.length],
    ["failed", "response_invalid", false, null, null, 0, 0]);
  });
}

test("losing the activation response changes the next digest and revalidates every day", async () => {
  const h = receiptHarness();
  const first = await h.attempt(async (_request, commit) => {
    // Commit the exact domain using the in-memory server, then lose the body.
    const receipt = await commit();
    return new Response(new ReadableStream({
      start(controller) { controller.error(new Error("synthetic-reset")); },
    }), { status: receipt.status, headers: receipt.headers });
  });
  const active = h.active();
  assert.equal(active.manifestDigest, h.requests[0].manifestDigest);
  assert.deepEqual([first.outcome.failure.code, first.outcome.failure.retryable, first.staged,
    first.outcome.acknowledgedThroughDay, first.outcome.chunksUploaded, h.registrations()],
  ["service_unavailable", true, 3, null, 3, 3]);
  const second = await h.attempt((retry) => {
    // Echo the existing, unchanged generation only for the identical day vector.
    assert.equal(retry.predecessor.previousGenerationId, active.generationId);
    assert.deepEqual(retry.days, h.requests[0].days);
    assert.notEqual(retry.manifestDigest, active.manifestDigest);
    return json({ ...active, unchanged: true, replay: true,
      requestedManifestDigest: retry.manifestDigest }, 201);
  });
  assert.equal(h.active(), active);
  assert.deepEqual([second.outcome.status, second.outcome.daysSynced, second.outcome.daysPending,
    second.outcome.acknowledgedThroughDay, second.outcome.chunksUploaded, h.registrations(), second.staged],
  ["complete", 3, 0, day, 0, 6, null]);
});

test("an interrupted upload acknowledgement retries through server replay without double contribution", async () => {
  const fixture = server();
  let lostReceipt = false;
  const first = await runTelemetryV12Sync({ ...fixture.options, fetchImpl: async (url, request) => {
    const receipt = await fixture.options.fetchImpl(url, request);
    if (new URL(url).pathname === "/api/v1/contributions" && !lostReceipt) {
      lostReceipt = true;
      return new Response(new ReadableStream({
        start(controller) { controller.error(new Error("synthetic-connection-reset")); },
      }), { status: receipt.status, headers: receipt.headers });
    }
    return receipt;
  } });
  assert.equal(first.failure.code, "service_unavailable");
  assert.equal(first.failure.retryable, true);
  assert.equal(first.acknowledgedThroughDay, null);
  assert.equal(first.chunksUploaded, 0);
  const second = await runTelemetryV12Sync(fixture.options);
  assert.equal(second.status, "complete");
  assert.equal(second.acknowledgedThroughDay, day);
  assert.ok(second.chunksSkipped >= 1);
  assert.equal(fixture.calls.filter((call) => call.path === "/api/v1/contributions").length, 1);
});

// Offline diagnostic. Real 15-second deadlines, synthetic evidence and a stub
// response at activation. PostgreSQL decides whether there is a conflict in
// production. This test isolates what the accountless client does afterwards.
test("accountless v1.2 retries a whole staged history after an activation timeout", {
  timeout: 60_000,
}, async () => {
  const fixture = server({
    destinationOrigin: "http://127.0.0.1:9876",
    capabilitiesChange: { authorityKind: "accountless" },
  });
  fixture.capability.successor.consentCurrent = false;
  const { consent: unused, ...options } = fixture.options;
  void unused;
  const authority = {
    schemaVersion: ACCOUNTLESS_V12_UPLOAD_SCHEMA_VERSION,
    policyVersion: ACCOUNTLESS_V12_UPLOAD_POLICY_VERSION,
    authorizationBasis: ACCOUNTLESS_V12_UPLOAD_AUTHORIZATION_BASIS,
    telemetrySchemaVersion: "telemetry-contribution-v1.2",
  };
  const journal = journalOptions();
  const dates = Array.from({ length: 198 }, (_, i) =>
    new Date(now + (i - 197) * 86_400_000).toISOString().slice(0, 10));
  let previousDays = [];
  async function attempt(response) {
    const start = fixture.calls.length;
    const submittedDays = [];
    let reads = 0;
    let aborted = false;
    const result = await runTelemetryV12Sync({
      ...options, ...journal.options, laboratory: true, authorization: authority,
      requestTimeoutMs: 15_000, maxDurationMs: 60_000, days: dates,
      sourcePublication: {
        ...journal.options.sourcePublication,
        fingerprint: "synthetic-publication-" + dates.length,
      },
      readDay: (date) => {
        reads += 1;
        return preparedDay(date, 1);
      },
      fetchImpl: async (url, request) => {
        if (!new URL(url).pathname.endsWith("/domain-activate")) {
          return options.fetchImpl(url, request);
        }
        const domain = JSON.parse(request.body);
        parseTelemetryV12DomainManifest(domain);
        assert.equal(domain.manifestDigest, hash(telemetryV12DomainManifestDigestInput(domain)));
        submittedDays.push(domain.days);
        if (response === "timeout") {
          return new Promise((_, reject) => request.signal.addEventListener("abort", () => {
            aborted = true;
            reject(new Error("Synthetic client cancellation"));
          }, { once: true }));
        }
        if (response === "refused") {
          return json({ error: { code: "TELEMETRY_MANIFEST_CONFLICT" } }, 409);
        }
        return options.fetchImpl(url, request);
      },
    });
    assert.equal(aborted, response === "timeout");
    assert.equal(submittedDays.length, 1);
    assert.deepEqual(submittedDays[0].slice(0, previousDays.length), previousDays);
    previousDays = submittedDays[0];
    const calls = fixture.calls.slice(start);
    return {
      reads,
      registrations: calls.filter(({ path }) => path.endsWith("/day-manifests")).length,
      chunks: calls.filter(({ path }) => path.endsWith("/contributions")).length,
      submitted: previousDays.length,
      outcome: result.failure?.code ?? result.status,
      staged: journal.current()?.validatedDays ?? null,
      acknowledged: result.acknowledgedThroughDay,
    };
  }

  const first = await attempt("timeout");
  assert.deepEqual(first, {
    reads: 198, registrations: 198, chunks: 198, submitted: 198,
    outcome: "service_unavailable", staged: 198, acknowledged: null,
  });
  assert.deepEqual(await attempt("timeout"), {
    ...first, reads: 0, registrations: 0, chunks: 0,
  });
  dates.push("2026-08-29");
  const changed = await attempt("refused");
  assert.deepEqual(changed, {
    reads: 199, registrations: 1, chunks: 1, submitted: 199,
    outcome: "revision_conflict", staged: null, acknowledged: null,
  });
  assert.deepEqual(await attempt("refused"), {
    ...changed, registrations: 199, chunks: 0,
  });
  assert.equal(fixture.active(), null);
  assert.deepEqual(await attempt("accepted"), {
    ...changed, registrations: 199, chunks: 0, outcome: "complete", acknowledged: dates.at(-1),
  });
  assert.equal(fixture.active().throughDay, dates.at(-1));
});

const planDays = ["2026-08-26", "2026-08-27", day];

// The authenticated in-memory server advertises the new protocol only on the
// initial predecessor. Its plan and activation are independently observable.
function planHarness({ state = "full", advertise = true, mutatePlan = (value) => value,
  activationMode = "accept", initialHead = null } = {}) {
  const fixture = server();
  const originalFetch = fixture.options.fetchImpl;
  const requests = [];
  const registered = new Map();
  let head = initialHead;
  let revision = 0;
  let advances = 0;
  let mode = activationMode;
  let lastPredecessor;
  let committed;
  const baseFingerprint = () => hash(JSON.stringify(revision ? ["base", head, revision] : ["base", head]));
  const advance = () => { head = uuid(700 + ++advances); };
  const fetchImpl = async (url, options) => {
    const path = new URL(url).pathname;
    const body = options.body === undefined ? null : JSON.parse(options.body);
    requests.push({ path, body });
    if (path.endsWith("/domain-predecessor") && Object.keys(body).length === 0) {
      const response = await originalFetch(url, options);
      lastPredecessor = { ...await response.json(), previousGenerationId: head, legacyFingerprint: baseFingerprint() };
      return json(lastPredecessor, 201, advertise ? { "x-tibotattle-sync-plan": "v1" } : {});
    }
    if (path.endsWith("/domain-predecessor") && body.schemaVersion === "telemetry-sync-plan-request-v1.2") {
      assert.equal(body.previousGenerationId, head);
      assert.equal(body.legacyFingerprint, baseFingerprint());
      assert.deepEqual([body.fromDay, body.throughDay], [planDays[0], day]);
      const entries = [...registered.values()].sort((a, b) => a.day.localeCompare(b.day));
      assert.equal(body.daysDigest, hash(canonicalTelemetryV12Json(entries)));
      if (mode === "advance_plan" || mode === "revise_plan" || mode === "incomplete_plan") {
        if (mode === "revise_plan") revision++;
        else advance();
        return json({ error: { code: mode === "incomplete_plan" ? "TELEMETRY_MANIFEST_INCOMPLETE"
          : "TELEMETRY_MANIFEST_CONFLICT" } }, 409);
      }
      if (mode === "conflict_plan") return json({ error: { code: "TELEMETRY_MANIFEST_CONFLICT" } }, 409);
      let plan = { schemaVersion: "telemetry-sync-plan-v1.2", state, daysDigest: body.daysDigest };
      if (state === "full") plan.predecessor = {
        ...lastPredecessor, fromDay: body.fromDay, throughDay: body.throughDay,
        legacyFingerprint: hash(JSON.stringify(["v12-participant-full-1", baseFingerprint(), body.daysDigest])),
      };
      if (state === "held") plan.heldThroughDay = day;
      if (state === "scoped") {
        plan.heldThroughDay = planDays[1];
        plan.retainedDays = initialHead === null ? [] : planDays.slice(0, 2).map((entry, i) => ({
          day: entry, manifestId: uuid(900 + i), manifestDigest: hash("retained-" + i),
        }));
        plan.predecessor = { ...lastPredecessor, legacyFingerprint: hash(JSON.stringify(["scoped", head])),
          fromDay: plan.retainedDays[0]?.day ?? day, throughDay: day };
      }
      return json(mutatePlan(plan, entries), 201);
    }
    if (path.endsWith("/domain-activate")) {
      parseTelemetryV12DomainManifest(body);
      assert.equal(body.manifestDigest, hash(telemetryV12DomainManifestDigestInput(body)));
      if (mode === "hold") return json({ error: { code: "TELEMETRY_MANIFEST_CONFLICT" } }, 409,
        { "x-tibotattle-sync-hold": "rekey" });
      if (mode === "advance_activation") {
        advance();
        return json({ error: { code: "TELEMETRY_MANIFEST_CONFLICT" } }, 409);
      }
      if (mode === "conflict") return json({ error: { code: "TELEMETRY_MANIFEST_CONFLICT" } }, 409);
      if (mode === "bad_receipt") return json({ schemaVersion: "telemetry-domain-activation-v1.2",
        generationId: uuid(800), manifestDigest: hash("wrong"), fromDay: body.fromDay, throughDay: body.throughDay, replay: false }, 201);
      const replay = committed !== undefined;
      if (!replay) {
        head = uuid(800);
        committed = { schemaVersion: "telemetry-domain-activation-v1.2", generationId: head,
          manifestDigest: body.manifestDigest, fromDay: body.fromDay, throughDay: body.throughDay, replay: false };
      }
      if (mode === "lost") { mode = "accept"; throw new Error("Synthetic lost response"); }
      if (replay && mode === "replay_direct") return json({
        ...committed, manifestDigest: body.manifestDigest, fromDay: body.fromDay, throughDay: body.throughDay, replay: true,
      }, 201);
      return json(replay ? { ...committed, replay: true, unchanged: true,
        requestedManifestDigest: body.manifestDigest } : committed, 201);
    }
    const response = await originalFetch(url, options);
    if (path.endsWith("/day-manifests") && response.ok) {
      const candidate = await response.clone().json();
      registered.set(candidate.day, { day: candidate.day, manifestId: candidate.manifestId, manifestDigest: candidate.manifestDigest });
    }
    return response;
  };
  return { fixture, requests, setMode: (value) => { mode = value; },
    options: { ...fixture.options, days: planDays, readDay: (selectedDay) => preparedDay(selectedDay), fetchImpl } };
}

const deviceAttemptLimit = (seconds = "60") => json({ error: { code: "ATTEMPT_LIMIT_REACHED" } },
  429, { "Retry-After": seconds });

function pacedHarness(t, options = {}) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const harness = planHarness(options);
  const journal = journalOptions();
  let elapsed = 0;
  const advance = (ms) => { elapsed += ms; t.mock.timers.tick(ms); };
  const calls = [];
  const run = (intercept, overrides = {}) => runTelemetryV12Sync({
    ...harness.options, ...journal.options, clock: () => now + elapsed,
    maxDurationMs: 270_000, requestTimeoutMs: 15_000, activationTimeoutMs: 105_000,
    fetchImpl: async (url, init) => {
      const path = new URL(url).pathname;
      const call = { path, body: init.body, at: elapsed };
      calls.push(call);
      return intercept(call) ?? harness.options.fetchImpl(url, init);
    },
    ...overrides,
  });
  return { run, calls, advance, journal };
}

for (const state of ["full", "scoped"]) {
  test(`five device calls per minute allow a ${state} plan without restarting or resending chunks`, async t => {
    const { run, advance, calls, journal } = pacedHarness(t, { state });
    let used = 1; // The desktop already negotiated the successor on this device.
    let refusal;
    const result = await run(call => {
      if (!/\/(?:sync-capabilities-v1\.2|domain-predecessor|day-manifests|domain-activate)$/u.test(call.path)) return;
      if (++used <= 5) return;
      refusal = call;
      setImmediate(() => {
        advance(59_999);
        used = 0;
        advance(1);
      });
      return deviceAttemptLimit();
    });
    assert.ok(refusal.path.endsWith("/day-manifests"));
    assert.deepEqual(calls[calls.indexOf(refusal) + 1], { ...refusal, at: 60_000 });
    assert.equal(calls.filter(c => c.path.endsWith("/contributions")).length, result.chunksUploaded);
    assert.equal(calls.filter(c => c.path.endsWith("/domain-activate")).length, 1);
    assert.deepEqual([result.activationAccepted, result.daysSynced, result.acknowledgedThroughDay],
      [true, state === "full" ? 3 : 1, state === "full" ? day : null]);
    assert.equal(journal.current()?.validatedDays ?? null, state === "full" ? null : 3);
  });
}

test("a fully staged retry waits at activation and submits only that same manifest again", async t => {
  const { run, advance, calls, journal } = pacedHarness(t);
  const staged = await run(call => call.path.endsWith("/domain-activate") ? json({}, 503) : null);
  assert.equal(staged.failure.code, "service_unavailable");
  assert.equal(journal.current().validatedDays, 3);
  calls.length = 0;
  const attempts = [];
  const committed = await run(call => {
    if (!call.path.endsWith("/domain-activate")) return;
    attempts.push(call);
    if (attempts.length > 1) return;
    setImmediate(() => advance(60_000));
    return deviceAttemptLimit();
  });
  assert.deepEqual(attempts.map(a => a.at), [0, 60_000]);
  assert.equal(attempts[0].body, attempts[1].body);
  assert.equal(calls.some(c => /\/(?:day-manifests|contributions)$/u.test(c.path)), false);
  assert.deepEqual([committed.status, committed.activationAccepted, committed.chunksUploaded, committed.daysSynced],
    ["complete", true, 0, 3]);
  assert.equal(journal.current(), null);
});

for (const scenario of ["repeat", "third wait", "cancel", "expired", "late wake", "clock rollback", "short deadline", "long floor"]) {
  test(`device admission defers safely on ${scenario}`, async t => {
    const { run, advance, journal } = pacedHarness(t, {
      mutatePlan: plan => {
        if (scenario === "expired" || scenario === "late wake") {
          plan.predecessor.expiresAt = new Date(now + (scenario === "expired" ? 60_000 : 65_000)).toISOString();
        }
        return plan;
      },
    });
    const controller = new AbortController();
    let refusals = 0;
    let rolledBack = false;
    const result = await run(call => {
      if (scenario === "third wait" ? !call.path.endsWith("/day-manifests") : !call.path.endsWith("/domain-activate")) return;
      if (scenario === "third wait" && JSON.parse(call.body).day !== planDays[refusals]) return;
      refusals++;
      if (scenario === "cancel") setImmediate(() => controller.abort());
      if ((scenario === "repeat" && refusals === 1) || (scenario === "third wait" && refusals <= 2)) {
        setImmediate(() => advance(60_000));
      }
      if (scenario === "clock rollback") setImmediate(() => { rolledBack = true; advance(60_000); });
      if (scenario === "late wake") setImmediate(() => advance(70_000));
      return deviceAttemptLimit(scenario === "long floor" ? "61" : "60");
    }, { signal: controller.signal, ...(scenario === "short deadline" ? { maxDurationMs: 160_000 } : {}),
      ...(scenario === "clock rollback" ? { clock: () => now - Number(rolledBack) } : {}) });
    const interrupted = scenario === "cancel" || scenario === "clock rollback";
    assert.deepEqual([result.failure.code, result.failure.retryAfterMilliseconds, result.daysSynced, result.activationAccepted],
      interrupted ? ["interrupted", null, 0, false] : ["admission_exhausted", scenario === "long floor" ? 61_000 : 60_000, 0, false]);
    assert.equal(refusals, scenario === "repeat" ? 2 : scenario === "third wait" ? 3 : 1);
    assert.equal(journal.current().validatedDays, scenario === "third wait" ? 2 : 3);
    assert.equal(result.admissionProgress, interrupted ? undefined : true);
  });
}

test("reading an already complete journal is not fresh progress under a device limit", async t => {
  const { run, journal } = pacedHarness(t);
  const defer = call => call.path.endsWith("/domain-activate") ? deviceAttemptLimit("61") : null;
  const first = await run(defer);
  const again = await run(defer);
  assert.equal(first.admissionProgress, true);
  assert.equal(again.admissionProgress, undefined);
  assert.equal(again.failure.code, "admission_exhausted");
  assert.equal(again.chunksUploaded, 0);
  assert.equal(journal.current().validatedDays, 3);
});

test("an upload refusal or an unrecognized rate limit never retries the write in place", async () => {
  for (const [route, response] of [
    ["upload-authorizations", () => deviceAttemptLimit("1")], ["contributions", () => deviceAttemptLimit("1")],
    ["domain-activate", () => deviceAttemptLimit("bad")], ["domain-activate", () => deviceAttemptLimit("0")],
    ["domain-activate", () => json({ error: { code: "UNKNOWN" } }, 429, { "Retry-After": "1" })],
  ]) {
    const harness = planHarness();
    let attempts = 0;
    const result = await runTelemetryV12Sync({
      ...harness.options, maxDurationMs: 270_000,
      fetchImpl: (url, init) => {
        if (!new URL(url).pathname.endsWith("/" + route)) return harness.options.fetchImpl(url, init);
        attempts++;
        return response();
      },
    });
    assert.deepEqual([result.failure?.code, result.activationAccepted, attempts], ["service_unavailable", false, 1], route);
  }
});

test("negotiated full plan binds the staged vector and returns the complete receipt", async () => {
  const harness = planHarness();
  const result = await runTelemetryV12Sync(harness.options);
  assert.equal(result.status, "complete");
  assert.equal(result.activationAccepted, true);
  assert.equal(result.daysSynced, 3);
  assert.equal(result.acknowledgedThroughDay, day);
  assert.equal(harness.requests.filter(({ body }) => body?.schemaVersion === "telemetry-sync-plan-request-v1.2").length, 1);
  assert.equal(harness.requests.filter(({ path }) => path.endsWith("/domain-activate")).length, 1);
});

test("a full plan needs the exact negotiated fingerprint, generation and complete range", async () => {
  for (const change of [
    { legacyFingerprint: hash(JSON.stringify(["base", null])) },
    { legacyFingerprint: hash(JSON.stringify(["v12-participant-full-1", hash(JSON.stringify(["base", null])), hash("other")])) },
    { previousGenerationId: uuid(701) },
    { fromDay: planDays[1] },
    { throughDay: planDays[1] },
  ]) {
    const harness = planHarness({ mutatePlan: plan => ({
      ...plan, predecessor: { ...plan.predecessor, ...change },
    }) });
    const result = await runTelemetryV12Sync(harness.options);
    assert.equal(result.failure?.code, "response_invalid");
    assert.equal(result.activationAccepted, false);
    assert.equal(harness.requests.some(({ path }) => path.endsWith("/domain-activate")), false);
  }
});

test("held plans preserve the journal and never activate or acknowledge staged days", async () => {
  const harness = planHarness({ state: "held" });
  const journal = journalOptions();
  const result = await runTelemetryV12Sync({ ...harness.options, ...journal.options });
  assert.equal(result.status, "partial");
  assert.deepEqual([result.daysSynced, result.daysPending, result.acknowledgedThroughDay, result.domainGenerationId], [0, 3, null, null]);
  assert.equal(result.activationAccepted, false);
  assert.deepEqual(result.failure, { code: "history_conflict", retryable: true, deviceUnavailable: false, retryAfterMilliseconds: null });
  assert.equal(journal.current().days.length, 3);
  assert.equal(harness.requests.some(({ path }) => path.endsWith("/domain-activate")), false);
});

for (const initialHead of [null, uuid(700)]) {
  test(`scoped plans preserve ${initialHead === null ? "no previous" : "previously accepted"} prefix and acknowledge only the suffix`, async () => {
    const harness = planHarness({ state: "scoped", initialHead });
    const journal = journalOptions();
    const result = await runTelemetryV12Sync({ ...harness.options, ...journal.options });
    assert.equal(result.status, "partial");
    assert.deepEqual([result.daysSynced, result.daysPending, result.acknowledgedThroughDay, result.domainGenerationId], [1, 2, null, uuid(800)]);
    assert.equal(result.failure.code, "history_conflict");
    assert.equal(result.activationAccepted, true);
    const activation = harness.requests.find(({ path }) => path.endsWith("/domain-activate")).body;
    assert.equal(activation.fromDay, initialHead === null ? day : planDays[0]);
    assert.equal(activation.days.at(-1).day, day);
    if (initialHead !== null) assert.equal(activation.days[0].manifestId, uuid(900));
    assert.equal(journal.current().days.length, 3);
    const replay = await runTelemetryV12Sync({ ...harness.options, ...journal.options });
    assert.equal(replay.status, "partial");
    assert.equal(replay.daysSynced, 1);
    assert.equal(replay.chunksUploaded, 0);
    assert.equal(replay.domainGenerationId, uuid(800));
    assert.equal(replay.activationAccepted, false);
  });
}

test("invalid scoped plans never activate or discard the staged journal", async () => {
  const mutations = [
    (p) => ({ ...p, daysDigest: hash("other") }),
    (p) => ({ ...p, extra: true }),
    (p) => ({ ...p, heldThroughDay: "2026-08-25" }),
    (p) => ({ ...p, heldThroughDay: day }),
    (p) => ({ ...p, predecessor: { ...p.predecessor, previousGenerationId: uuid(999) } }),
    (p) => ({ ...p, predecessor: { ...p.predecessor, legacyFingerprint: hash(JSON.stringify(["base", uuid(700)])) } }),
    (p) => ({ ...p, predecessor: { ...p.predecessor, fromDay: day } }),
    (p) => ({ ...p, predecessor: { ...p.predecessor, expiresAt: "2026-08-27T13:00:00.000Z" } }),
    (p) => ({ ...p, retainedDays: [...p.retainedDays].reverse() }),
    (p) => ({ ...p, retainedDays: [{ ...p.retainedDays[0], extra: true }, p.retainedDays[1]] }),
    (p) => ({ ...p, retainedDays: [p.retainedDays[0], { ...p.retainedDays[1], manifestId: p.retainedDays[0].manifestId }] }),
    (p) => ({ ...p, retainedDays: [{ ...p.retainedDays[0], manifestDigest: "bad" }, p.retainedDays[1]] }),
    (p, local) => ({ ...p, retainedDays: [{ ...p.retainedDays[0], manifestId: local[1].manifestId }, p.retainedDays[1]] }),
    (p, local) => ({ ...p, retainedDays: [{ ...p.retainedDays[0], manifestId: local[2].manifestId }, p.retainedDays[1]] }),
    (p, local) => ({ ...p, retainedDays: [{ ...p.retainedDays[0], manifestId: local[0].manifestId }, p.retainedDays[1]] }),
  ];
  for (const mutatePlan of mutations) {
    const harness = planHarness({ state: "scoped", initialHead: uuid(700), mutatePlan });
    const journal = journalOptions();
    const result = await runTelemetryV12Sync({ ...harness.options, ...journal.options });
    assert.equal(result.failure?.code, "response_invalid");
    assert.equal(result.activationAccepted, false);
    assert.equal(result.acknowledgedThroughDay, null);
    assert.equal(journal.current().days.length, 3);
    assert.equal(harness.requests.some(({ path }) => path.endsWith("/domain-activate")), false);
  }
});

test("retained references may match the same local immutable manifest", async () => {
  const harness = planHarness({ state: "scoped", initialHead: uuid(700),
    mutatePlan: (p, local) => ({ ...p, retainedDays: [local[0], p.retainedDays[1]] }) });
  const result = await runTelemetryV12Sync(harness.options);
  assert.equal(result.status, "partial");
  assert.equal(result.activationAccepted, true);
});

test("a plain replay never reports a newly accepted activation", async () => {
  const harness = planHarness();
  const first = await runTelemetryV12Sync(harness.options);
  assert.equal(first.activationAccepted, true);
  harness.setMode("replay_direct");
  const replay = await runTelemetryV12Sync(harness.options);
  assert.equal(replay.status, "complete");
  assert.equal(replay.activationAccepted, false);
});

test("only negotiated re-key refusals retain the journal as a history hold", async () => {
  for (const [advertise, mode, expected, retained] of [
    [true, "hold", "history_conflict", true],
    [true, "conflict", "revision_conflict", false],
    [false, "hold", "revision_conflict", false],
  ]) {
    const harness = planHarness({ advertise, activationMode: mode });
    const journal = journalOptions();
    const result = await runTelemetryV12Sync({ ...harness.options, ...journal.options });
    assert.equal(result.failure?.code, expected);
    assert.equal(result.acknowledgedThroughDay, null);
    assert.equal(journal.current() !== null, retained);
    assert.equal(harness.requests.some(({ body }) => body?.schemaVersion === "telemetry-sync-plan-request-v1.2"), advertise);
  }
});

test("a lost scoped receipt revalidates the local journal against the advanced head", async () => {
  const harness = planHarness({ state: "scoped", initialHead: uuid(700), activationMode: "lost" });
  const journal = journalOptions();
  const options = { ...harness.options, ...journal.options };
  const first = await runTelemetryV12Sync(options);
  assert.equal(first.failure?.code, "service_unavailable");
  assert.equal(first.domainGenerationId, null);
  assert.equal(journal.current().days.length, 3);
  let reads = 0;
  const replay = await runTelemetryV12Sync({ ...options, readDay: (selectedDay) => {
    reads += 1;
    return preparedDay(selectedDay);
  } });
  assert.equal(replay.status, "partial");
  assert.equal(replay.domainGenerationId, uuid(800));
  assert.equal(replay.chunksUploaded, 0);
  assert.equal(reads, 3);
});

test("a malformed scoped activation receipt cannot acknowledge any day", async () => {
  const harness = planHarness({ state: "scoped", initialHead: uuid(700), activationMode: "bad_receipt" });
  const journal = journalOptions();
  const result = await runTelemetryV12Sync({ ...harness.options, ...journal.options });
  assert.equal(result.failure?.code, "response_invalid");
  assert.deepEqual([result.daysSynced, result.acknowledgedThroughDay, result.domainGenerationId], [0, null, null]);
  assert.equal(journal.current().days.length, 3);
});

test("successive head advances preserve staged days and revalidate them before a fresh plan", async () => {
  const harness = planHarness({ activationMode: "advance_plan" });
  const journal = journalOptions();
  let reads = 0;
  const options = { ...harness.options, ...journal.options, readDay: (selectedDay) => {
    reads++;
    return preparedDay(selectedDay);
  } };
  for (const mode of ["advance_plan", "advance_activation", "revise_plan"]) {
    harness.setMode(mode);
    const result = await runTelemetryV12Sync(options);
    assert.equal(result.failure?.code, "revision_conflict");
    assert.equal(result.activationAccepted, false);
    assert.equal(result.acknowledgedThroughDay, null);
    assert.equal(journal.current().days.length, 3);
    assert.equal(result.chunksUploaded, mode === "advance_plan" ? 3 : 0);
  }
  harness.setMode("accept");
  const result = await runTelemetryV12Sync(options);
  assert.equal(result.status, "complete");
  assert.equal(result.activationAccepted, true);
  assert.equal(result.chunksUploaded, 0);
  assert.equal(reads, 12);
  assert.equal(journal.current(), null);
  assert.equal(harness.requests.filter(({ path }) => path.endsWith("/day-manifests")).length, 3);
});

test("an unchanged head or a specific evidence refusal does not retain a conflicting cursor", async () => {
  for (const mode of ["conflict_plan", "incomplete_plan"]) {
    const harness = planHarness({ activationMode: mode });
    const journal = journalOptions();
    const result = await runTelemetryV12Sync({ ...harness.options, ...journal.options });
    assert.equal(result.failure?.code, "revision_conflict");
    assert.equal(result.activationAccepted, false);
    assert.equal(journal.current(), null);
  }
});

test("a changed source is revalidated after a head advance before any activation", async () => {
  const harness = planHarness({ activationMode: "advance_plan" });
  const journal = journalOptions();
  const first = await runTelemetryV12Sync({ ...harness.options, ...journal.options });
  assert.equal(first.failure?.code, "revision_conflict");
  assert.equal(journal.current().days.length, 3);
  harness.setMode("accept");
  const changed = await runTelemetryV12Sync({ ...harness.options, ...journal.options,
    sourcePublication: { fingerprint: "changed-v12-publication", parserVersion: "synthetic-v12-sync" },
    readDay: (selectedDay) => preparedDay(selectedDay, selectedDay === planDays[0] ? 0 : 1),
  });
  assert.equal(changed.status, "complete");
  const sent = harness.requests.find(({ path }) => path.endsWith("/domain-activate")).body;
  assert.equal(sent.days[0].manifestDigest, preparedDay(planDays[0], 0).manifest.manifestDigest);
  assert.equal(sent.days[0].day, planDays[0]);
});

test("an unauthenticated or malformed predecessor cannot prove a changed head", async () => {
  for (const recheck of ["no_advertisement", "malformed", "denied"]) {
    const harness = planHarness({ activationMode: "advance_plan" });
    const journal = journalOptions();
    const fetchImpl = async (url, request) => {
      const body = request.body === undefined ? null : JSON.parse(request.body);
      if (body?.schemaVersion === "telemetry-sync-plan-request-v1.2") {
        fetchImpl.recheck = true;
        return harness.options.fetchImpl(url, request);
      }
      if (fetchImpl.recheck && new URL(url).pathname.endsWith("/domain-predecessor")) {
        if (recheck === "denied") return json({ error: { code: "DEVICE_AUTH_INVALID" } }, 401);
        const response = await harness.options.fetchImpl(url, request);
        if (recheck === "malformed") return json({ ...await response.json(), token: null }, 201,
          { "x-tibotattle-sync-plan": "v1" });
        return json(await response.json(), 201);
      }
      return harness.options.fetchImpl(url, request);
    };
    const result = await runTelemetryV12Sync({ ...harness.options, ...journal.options, fetchImpl });
    assert.equal(result.failure?.code, "revision_conflict");
    assert.equal(result.activationAccepted, false);
    assert.equal(journal.current(), null);
  }
});

test("a slow v1.2 proof has a separate deadline bounded by the pass and cancellation", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const attempt = async ({ elapsed, at = "domain-activate", pass = 150_000, cancel = false }) => {
    const controller = new AbortController();
    const fixture = server();
    let aborted;
    const result = await runTelemetryV12Sync({
      ...fixture.options, requestTimeoutMs: 15_000, activationTimeoutMs: 105_000,
      maxDurationMs: pass, signal: controller.signal,
      fetchImpl: async (url, options) => {
        if (new URL(url).pathname.endsWith("/" + at)) {
          if (cancel) controller.abort();
          t.mock.timers.tick(elapsed);
          aborted = options.signal.aborted;
          if (aborted) throw new Error("Synthetic deadline reached");
        }
        return fixture.options.fetchImpl(url, options);
      },
    });
    return { aborted, result, active: fixture.active() };
  };
  const slow = await attempt({ elapsed: 69_000 });
  assert.equal(slow.aborted, false);
  assert.equal(slow.result.status, "complete");
  assert.equal(slow.result.domainGenerationId, slow.active.generationId);
  for (const item of [
    { elapsed: 106_000 }, { elapsed: 60_000, pass: 40_000 },
    { elapsed: 100, cancel: true }, { elapsed: 16_000, at: "domain-predecessor" },
  ]) {
    const { aborted, result, active } = await attempt(item);
    assert.equal(aborted, true, JSON.stringify(item));
    assert.equal(active, null);
    assert.equal(result.domainGenerationId, null);
    assert.equal(result.acknowledgedThroughDay, null);
    assert.equal(result.daysSynced, 0);
    assert.equal(result.daysPending, 1);
    if (!item.pass) assert.equal(result.failure.retryable, true);
  }
  for (const activationTimeoutMs of [-1, 0, 1.5, 300_001, null]) {
    await assert.rejects(runTelemetryV12Sync({ ...server().options, activationTimeoutMs }), TypeError);
  }
});
