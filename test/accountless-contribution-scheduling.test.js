import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAccountlessContributionScheduler } from "../src/application/index.js";
import { attachAccountlessParentChannel, createAccountlessChildChannel } from "../src/platform/index.js";
import { ensureContributionDeviceCapability } from "../src/contribution-device-capability.js";
import { runAccountlessContributionSyncOnce } from "../src/contribution-accountless-client.js";
import {
  ACCOUNTLESS_UPLOAD_OWNER_AUTHORIZATION_BASIS,
  ACCOUNTLESS_UPLOAD_OWNER_POLICY_VERSION,
  ACCOUNTLESS_UPLOAD_OWNER_SCHEMA_VERSION,
  ACCOUNTLESS_UPLOAD_OWNER_SCOPE,
  ACCOUNTLESS_UPLOAD_OWNER_TELEMETRY_SCHEMA_VERSION,
} from "../src/contribution/index.js";
import { createDesktopSharingCoordinator } from "../apps/electron/desktop-sharing.js";
import { createDesktopMacOSAccountlessCredentialBackend } from "../apps/electron/desktop-macos-keychain.js";
import { createCompanionSupervisor } from "../apps/electron/companion-supervisor.js";
import { fileURLToPath } from "node:url";
import {
  MACOS_KEYCHAIN_ADAPTER_CAPABILITIES,
  MACOS_KEYCHAIN_ADAPTER_CONTRACT_VERSION,
} from "../native/macos-keychain/contract.js";

const origin = "http://127.0.0.1:18765";
const ready = { available: true, current: true, enabled: true,
  policyVersion: "accountless-opt-out-v1", destinationOrigin: origin };
const tick = () => new Promise((resolve) => setImmediate(resolve));
function timers() {
  const pending = new Map();
  let id = 0;
  return { pending, setTimer(fn, delay) { pending.set(++id, { fn, delay }); return id; },
    clearTimer(id) { pending.delete(id); } };
}
function channels() {
  const parent = new EventEmitter();
  const child = new EventEmitter();
  for (const [from, to] of [[parent, child], [child, parent]]) {
    from.connected = true;
    from.send = (message, callback) => { queueMicrotask(() => { to.emit("message", structuredClone(message)); callback?.(); }); };
  }
  return { parent, child };
}
function vault() {
  let secret = null;
  return {
    async read() { return secret === null ? null : Buffer.from(secret); },
    async createIfMissing(value) { if (secret !== null) return "existing"; secret = Buffer.from(value); return "created"; },
    async deleteExact(value) { if (secret?.equals(value)) { secret.fill(0); secret = null; return "deleted"; } return "mismatch"; },
  };
}

test("fresh default schedules once; durable opt-out stops and survives a restart", async () => {
  let text = null;
  const storage = { load: async () => text, save: async (value) => { text = value; } };
  let scheduler;
  const policy = createDesktopSharingCoordinator({ backend: storage, installationState: "fresh", destinationOrigin: origin,
    onAuthorizationChanged: () => scheduler?.preferenceChanged() });
  await policy.initialize();
  let calls = 0;
  const clock = timers();
  scheduler = createAccountlessContributionScheduler({ origin, readPreference: policy.readAuthorization,
    runner: async () => { calls++; return { status: "complete", chunksUploaded: 1 }; }, ...clock });
  scheduler.start();
  await Promise.all([scheduler.runNow(), scheduler.runNow()]);
  assert.equal(calls, 1);
  assert.equal(scheduler.inspect().state, "up_to_date");
  await policy.setEnabled(false);
  await scheduler.runNow();
  assert.equal(calls, 1);
  assert.equal(scheduler.inspect().state, "off");
  await scheduler.stop();
  const restored = createDesktopSharingCoordinator({ backend: storage, installationState: "fresh", destinationOrigin: origin });
  assert.equal((await restored.initialize()).enabled, false);
  const restarted = createAccountlessContributionScheduler({ origin, readPreference: restored.readAuthorization,
    runner: async () => { calls++; }, ...timers() });
  restarted.start();
  await restarted.runNow();
  assert.equal(calls, 1);
  await restarted.stop();
});

test("partial uploads keep remaining work explicit until the next bounded pass", async () => {
  const clock = timers();
  let pass = 0;
  const scheduler = createAccountlessContributionScheduler({ origin,
    readPreference: async () => ready,
    runner: async () => (++pass === 1
      ? { status: "partial", chunksUploaded: 1, hasMore: true }
      : { status: "complete", chunksUploaded: 0, hasMore: false }), ...clock });
  scheduler.start();
  await scheduler.runNow();
  assert.equal(scheduler.inspect().state, "pending");
  const accepted = scheduler.inspect().lastAcceptedAt;
  assert.ok(accepted);
  assert.ok([...clock.pending.values()].some((item) => item.delay === 60_000));
  await scheduler.runNow();
  assert.equal(scheduler.inspect().state, "up_to_date");
  assert.equal(scheduler.inspect().lastAcceptedAt, accepted);
  await scheduler.stop();
});

test("the foreground deadline starts before preference and renews on each bounded pass", async (t) => {
  const clock = timers();
  let elapsed = 123;
  t.mock.method(performance, "now", () => elapsed);
  const observed = [];
  const scheduler = createAccountlessContributionScheduler({ origin, ...clock,
    readPreference: async () => { elapsed += 41_000; return ready; },
    runner: async ({ signal, syncDeadlineMonotonicMs }) => {
      observed.push({ remaining: syncDeadlineMonotonicMs - performance.now(),
        watchdog: [...clock.pending.values()].map(item => item.delay), aborted: signal.aborted });
      elapsed += 229_000;
      return { status: "partial", activationAccepted: false, chunksUploaded: 0 };
    } });
  t.after(() => scheduler.stop());
  scheduler.start();
  for (let pass = 0; pass < 3; pass++) {
    await scheduler.runNow();
    assert.deepEqual(observed[pass], { remaining: 229_000, watchdog: [300_000], aborted: false });
    assert.deepEqual([...clock.pending.values()].map(item => item.delay), [60_000]);
    assert.equal(scheduler.inspect().state, "pending");
    assert.equal(scheduler.inspect().lastAcceptedAt, null);
    assert.equal(scheduler.inspectDiagnostics().lastSuccessfulSyncAt, null);
    elapsed += 60_000;
  }
});

test("the hard watchdog still aborts a stalled runner and backs off without credit", async (t) => {
  const clock = timers();
  const runs = [];
  const scheduler = createAccountlessContributionScheduler({ origin, ...clock,
    readPreference: async () => ready, maximumPassMilliseconds: 50_000,
    runner: (input) => new Promise((resolve) => runs.push({ ...input, resolve })),
  });
  t.after(() => scheduler.stop());
  scheduler.start();
  for (let pass = 0; pass < 2; pass++) {
    const started = performance.now();
    const result = scheduler.runNow();
    await tick();
    const run = runs[pass];
    assert.ok(run.syncDeadlineMonotonicMs >= started + 45_000
      && run.syncDeadlineMonotonicMs <= performance.now() + 45_000);
    assert.deepEqual([...clock.pending.values()].map(timer => timer.delay), [50_000]);
    [...clock.pending.values()][0].fn();
    await result;
    assert.equal(run.signal.aborted, true);
    run.resolve({ status: "complete", chunksUploaded: 1 });
    await tick();
    assert.equal(scheduler.inspect().state, "retry_wait");
    assert.equal(scheduler.inspectDiagnostics().lastFailureCode, "transient_failure");
    assert.equal(scheduler.inspect().lastAcceptedAt, null);
    assert.equal(scheduler.inspectDiagnostics().lastSuccessfulSyncAt, null);
    assert.deepEqual([...clock.pending.values()].map(timer => timer.delay), [60_000 * 2 ** pass]);
  }
});

test("a verified historical hold waits for the regular interval or a new publication", async () => {
  const clock = timers();
  let time = Date.parse("2026-09-22T12:00:00.000Z");
  let calls = 0;
  let current = ready;
  const scheduler = createAccountlessContributionScheduler({ origin, ...clock, now: () => time,
    readPreference: async () => current,
    runner: async () => {
      calls++;
      return { status: "partial", daysTotal: 5, daysSynced: 2, daysPending: 3,
        acknowledgedThroughDay: null, domainGenerationId: "11111111-1111-4111-8111-111111111111",
        chunksUploaded: 0, failure: { code: "history_conflict", retryable: true,
          deviceUnavailable: false, retryAfterMilliseconds: null } };
    } });
  scheduler.start();
  await scheduler.runNow();
  assert.equal(scheduler.inspect().state, "history_hold");
  assert.equal(scheduler.inspect().lastAcceptedAt, null, "a hold does not invent an upload receipt");
  assert.equal(scheduler.inspectDiagnostics().lastSuccessfulSyncAt, null, "partial is never a full sync");
  assert.equal(scheduler.inspectDiagnostics().lastFailureCode, "history_conflict");
  assert.equal([...clock.pending.values()][0].delay, 4 * 60 * 60_000);
  assert.equal(scheduler.notifyIndexPublished(), true);
  assert.equal(scheduler.inspect().state, "history_hold");
  assert.equal([...clock.pending.values()][0].delay, 60_000);
  const deadline = scheduler.inspect().nextAttemptAt;
  time += 30_000;
  assert.equal(scheduler.notifyIndexPublished(), true);
  assert.equal(scheduler.inspect().nextAttemptAt, deadline);
  current = { ...ready, enabled: false };
  await scheduler.runNow();
  assert.equal(calls, 1, "opt-out prevents the next attempt");
  assert.equal(scheduler.inspect().state, "off");
  await scheduler.stop();
});

test("a publication during a held pass queues one retry and malformed holds use backoff", async () => {
  const clock = timers();
  let finish;
  const scheduler = createAccountlessContributionScheduler({ origin, ...clock,
    readPreference: async () => ready,
    runner: () => new Promise((resolve) => { finish = resolve; }) });
  scheduler.start();
  const pass = scheduler.runNow();
  await tick();
  assert.equal(scheduler.notifyIndexPublished(), true);
  finish({ status: "partial", daysTotal: 3, daysSynced: 0, daysPending: 3,
    acknowledgedThroughDay: null, domainGenerationId: null, chunksUploaded: 0,
    failure: { code: "history_conflict", retryable: true, deviceUnavailable: false, retryAfterMilliseconds: null } });
  await pass;
  assert.equal(scheduler.inspect().state, "history_hold");
  assert.equal([...clock.pending.values()][0].delay, 60_000);
  const next = scheduler.runNow();
  await tick();
  finish({ status: "partial", daysTotal: 3, daysSynced: 3, daysPending: 0,
    acknowledgedThroughDay: "2026-09-22", domainGenerationId: null,
    failure: { code: "history_conflict", retryable: true, deviceUnavailable: false, retryAfterMilliseconds: null } });
  await next;
  assert.equal(scheduler.inspect().state, "retry_wait");
  assert.equal(scheduler.inspectDiagnostics().lastFailureCode, "transient_failure");
  await scheduler.stop();
});

test("history holds negotiate once promptly and record only fresh activation receipts", async () => {
  const clock = timers();
  let time = Date.parse("2026-09-22T12:00:00.000Z");
  const generation = "11111111-1111-4111-8111-111111111111";
  const hold = (domainGenerationId, activationAccepted, chunksUploaded = 0) => ({
    status: "partial", daysTotal: 5, daysSynced: domainGenerationId ? 2 : 0,
    daysPending: domainGenerationId ? 3 : 5, acknowledgedThroughDay: null,
    domainGenerationId, activationAccepted, chunksUploaded,
    failure: { code: "history_conflict", retryable: true, deviceUnavailable: false, retryAfterMilliseconds: null },
  });
  const results = [
    hold(null, false, 1), hold(null, false, 1),
    hold(generation, true), hold(generation, false, 1),
    { status: "complete", activationAccepted: true, domainGenerationId: generation,
      acknowledgedThroughDay: "2026-09-22", chunksUploaded: 0 },
    { status: "complete", activationAccepted: false, domainGenerationId: generation,
      acknowledgedThroughDay: "2026-09-22", chunksUploaded: 2 },
  ];
  const scheduler = createAccountlessContributionScheduler({ origin, ...clock, now: () => time,
    readPreference: async () => ready, runner: async () => results.shift() });
  scheduler.start();
  await scheduler.runNow();
  assert.equal(scheduler.inspect().state, "history_hold");
  assert.equal([...clock.pending.values()][0].delay, 60_000);
  assert.equal(scheduler.inspect().lastAcceptedAt, null);
  assert.equal(scheduler.inspectDiagnostics().lastSuccessfulSyncAt, null);
  time += 60_000;
  await scheduler.runNow();
  assert.equal([...clock.pending.values()][0].delay, 4 * 60 * 60_000);
  assert.equal(scheduler.inspect().lastAcceptedAt, null);
  time += 60_000;
  await scheduler.runNow();
  const accepted = new Date(time).toISOString();
  assert.equal(scheduler.inspect().lastAcceptedAt, accepted, "previously staged activation is fresh");
  assert.equal(scheduler.inspectDiagnostics().lastSuccessfulSyncAt, null);
  time += 60_000;
  await scheduler.runNow();
  assert.equal(scheduler.inspect().lastAcceptedAt, accepted, "replayed activation does not refresh acceptance");
  assert.equal(scheduler.inspectDiagnostics().lastSuccessfulSyncAt, null);
  time += 60_000;
  await scheduler.runNow();
  const completeAccepted = new Date(time).toISOString();
  assert.equal(scheduler.inspect().lastAcceptedAt, completeAccepted);
  assert.equal(scheduler.inspectDiagnostics().lastSuccessfulSyncAt, completeAccepted);
  time += 60_000;
  await scheduler.runNow();
  assert.equal(scheduler.inspect().lastAcceptedAt, completeAccepted, "uploads alone cannot refresh acceptance");
  assert.equal(scheduler.inspectDiagnostics().lastSuccessfulSyncAt, new Date(time).toISOString(),
    "a verified complete replay still finishes synchronization");
  await scheduler.stop();
});

test("an explicitly unverified partial pass does not claim a successful synchronization", async () => {
  const clock = timers();
  const scheduler = createAccountlessContributionScheduler({ origin, ...clock,
    readPreference: async () => ready,
    runner: async () => ({ status: "partial", activationAccepted: false, chunksUploaded: 3 }) });
  scheduler.start();
  await scheduler.runNow();
  assert.equal(scheduler.inspect().state, "pending");
  assert.equal(scheduler.inspect().lastAcceptedAt, null);
  assert.equal(scheduler.inspectDiagnostics().lastSuccessfulSyncAt, null);
  await scheduler.stop();
});

test("an explicit activation flag cannot turn uploaded chunks into a full receipt", async () => {
  const clock = timers();
  const scheduler = createAccountlessContributionScheduler({ origin, ...clock,
    readPreference: async () => ready,
    runner: async () => ({ status: "complete", activationAccepted: false, chunksUploaded: 3 }) });
  scheduler.start();
  await scheduler.runNow();
  assert.equal(scheduler.inspect().state, "retry_wait");
  assert.equal(scheduler.inspect().lastAcceptedAt, null);
  assert.equal(scheduler.inspectDiagnostics().lastSuccessfulSyncAt, null);
  await scheduler.stop();
});

test("index publications coalesce without postponing an earlier upload", async () => {
  const clock = timers();
  let time = Date.parse("2026-09-22T12:00:00.000Z");
  let calls = 0;
  const scheduler = createAccountlessContributionScheduler({ origin, ...clock, now: () => time,
    readPreference: async () => ready,
    runner: async () => { calls++; return { status: "complete", chunksUploaded: 0 }; } });
  assert.equal(scheduler.notifyIndexPublished(), false, "normal startup owns pre-start publications");
  scheduler.start();
  await scheduler.runNow();
  assert.equal(scheduler.notifyIndexPublished(), true);
  assert.equal(scheduler.inspect().state, "pending", "new local usage awaits upload");
  const [id, timer] = [...clock.pending.entries()][0];
  const next = scheduler.inspect().nextAttemptAt;
  assert.equal(timer.delay, 60_000);
  time += 30_000;
  assert.equal(scheduler.notifyIndexPublished(), true);
  assert.equal(scheduler.inspect().nextAttemptAt, next);
  assert.equal(clock.pending.get(id), timer);
  assert.equal(clock.pending.size, 1);
  assert.equal(calls, 1);
  await scheduler.stop();
  assert.equal(scheduler.notifyIndexPublished(), false);
  assert.equal(clock.pending.size, 0);
});

test("a partial pass already scheduled sooner keeps its pending deadline on publication", async () => {
  const clock = timers();
  let time = Date.parse("2026-09-22T12:00:00.000Z");
  const scheduler = createAccountlessContributionScheduler({ origin, ...clock, now: () => time,
    readPreference: async () => ready,
    runner: async () => ({ status: "partial", chunksUploaded: 1, hasMore: true }) });
  scheduler.start();
  await scheduler.runNow();
  const before = [...clock.pending.entries()];
  const deadline = scheduler.inspect().nextAttemptAt;
  time += 45_000;
  assert.equal(scheduler.notifyIndexPublished(), true);
  assert.equal(scheduler.inspect().state, "pending");
  assert.equal(scheduler.inspect().nextAttemptAt, deadline);
  assert.deepEqual([...clock.pending.entries()], before);
  await scheduler.stop();
});

test("a publication during upload queues one bounded follow-up with no overlapping runner", async () => {
  const clock = timers();
  let finish;
  let calls = 0;
  const scheduler = createAccountlessContributionScheduler({ origin, ...clock,
    readPreference: async () => ready,
    runner: () => { calls++; return new Promise((resolve) => { finish = resolve; }); } });
  scheduler.start();
  const pass = scheduler.runNow();
  await tick();
  assert.equal(scheduler.notifyIndexPublished(), true);
  assert.equal(scheduler.notifyIndexPublished(), true);
  const duplicate = scheduler.runNow();
  assert.equal(calls, 1);
  finish({ status: "complete", chunksUploaded: 1 });
  await Promise.all([pass, duplicate]);
  assert.equal(scheduler.inspect().state, "pending");
  assert.equal(clock.pending.size, 1);
  assert.equal([...clock.pending.values()][0].delay, 60_000);
  const nextPass = scheduler.runNow();
  await tick();
  finish({ status: "complete", chunksUploaded: 0 });
  await nextPass;
  assert.equal(calls, 2);
  assert.equal(scheduler.inspect().state, "up_to_date");
  assert.equal([...clock.pending.values()][0].delay, 4 * 60 * 60_000);
  await scheduler.stop();
});

test("index publications cannot override Retry-After, backoff, recovery or opt-out", async (t) => {
  for (const [name, preference, result, expectedState, expectedDelay] of [
    ["Retry-After", ready, { status: "failed", failure: { retryable: true, retryAfterMilliseconds: 600_000 } }, "retry_wait", 600_000],
    ["backoff", ready, { status: "failed", failure: { retryable: true } }, "retry_wait", 60_000],
    ["terminal", ready, { status: "failed", failure: { retryable: false } }, "paused", null],
    ["recovery", ready, { status: "failed", failure: { code: "credential_recovery_required", retryable: false } }, "recovery_required", null],
    ["opt-out", { ...ready, enabled: false }, null, "off", 60_000],
    ["unavailable", { ...ready, available: false }, null, "unavailable", 60_000],
  ]) {
    await t.test(name, async () => {
      const clock = timers();
      let scheduler;
      scheduler = createAccountlessContributionScheduler({ origin, ...clock,
        readPreference: async () => preference,
        runner: async () => {
          scheduler.notifyIndexPublished();
          return result;
        } });
      scheduler.start();
      await scheduler.runNow();
      const before = [...clock.pending.entries()];
      assert.equal(scheduler.inspect().state, expectedState);
      assert.equal(scheduler.inspectDiagnostics().lastFailureCode, {
        retry_wait: "transient_failure", paused: "terminal_failure",
        recovery_required: "credential_recovery_required", off: null,
        unavailable: "preference_unavailable",
      }[expectedState]);
      assert.equal(scheduler.notifyIndexPublished(), false);
      assert.deepEqual([...clock.pending.entries()], before);
      assert.deepEqual(before.map(([, timer]) => timer.delay), expectedDelay === null ? [] : [expectedDelay]);
      if (name === "backoff") {
        await scheduler.runNow();
        assert.equal([...clock.pending.values()][0].delay, 120_000);
        assert.equal(scheduler.notifyIndexPublished(), false);
        assert.equal([...clock.pending.values()][0].delay, 120_000);
      }
      await scheduler.stop();
    });
  }
});

test("opt-out clears a publication queued during an aborted pass", async () => {
  const clock = timers();
  let preference = ready;
  let finish;
  const scheduler = createAccountlessContributionScheduler({ origin, ...clock,
    readPreference: async () => preference,
    runner: () => new Promise((resolve) => { finish = resolve; }) });
  scheduler.start();
  const pass = scheduler.runNow();
  await tick();
  assert.equal(scheduler.notifyIndexPublished(), true);
  preference = { ...ready, enabled: false };
  scheduler.preferenceChanged();
  finish({ status: "complete", chunksUploaded: 1 });
  await pass;
  await scheduler.runNow();
  assert.equal(scheduler.inspect().state, "off");
  assert.equal(scheduler.inspect().lastAcceptedAt, null);
  preference = ready;
  scheduler.preferenceChanged();
  const resumed = scheduler.runNow();
  await tick();
  finish({ status: "complete", chunksUploaded: 0 });
  await resumed;
  assert.equal(scheduler.inspect().state, "up_to_date");
  assert.equal([...clock.pending.values()][0].delay, 4 * 60 * 60_000);
  await scheduler.stop();
});

test("private scheduler diagnostics distinguish attempts, successful passes and accepted chunks", async () => {
  const clock = timers();
  let time = Date.parse("2026-09-22T12:00:00.000Z");
  let pass = 0;
  const observations = [];
  const scheduler = createAccountlessContributionScheduler({ origin, ...clock, now: () => time,
    readPreference: async () => ready,
    onDiagnostics: (value) => {
      observations.push(value);
      if (pass % 2) return Promise.reject(new Error("observer failure"));
      throw new Error("observer failure");
    },
    runner: async () => {
      pass++;
      time += 1000;
      if (pass === 1) throw Object.assign(new Error("untrusted provider detail"), { code: "unknown_provider_code", retryable: true });
      return { status: "complete", chunksUploaded: pass === 2 ? 1 : 0 };
    } });
  assert.deepEqual(Object.keys(scheduler.inspectDiagnostics()).sort(), [
    "state", "lastAttemptAt", "lastSuccessfulSyncAt", "lastAcceptedAt", "nextAttemptAt", "lastFailureCode",
  ].sort());
  scheduler.start();
  await scheduler.runNow();
  assert.deepEqual(scheduler.inspectDiagnostics(), {
    state: "retry_wait", lastAttemptAt: "2026-09-22T12:00:00.000Z", lastSuccessfulSyncAt: null,
    lastAcceptedAt: null, nextAttemptAt: "2026-09-22T12:01:01.000Z", lastFailureCode: "transient_failure",
  });
  await scheduler.runNow();
  assert.equal(scheduler.inspectDiagnostics().lastFailureCode, null);
  assert.equal(scheduler.inspectDiagnostics().lastSuccessfulSyncAt, "2026-09-22T12:00:02.000Z");
  assert.equal(scheduler.inspectDiagnostics().lastAcceptedAt, "2026-09-22T12:00:02.000Z");
  await scheduler.runNow();
  assert.equal(scheduler.inspectDiagnostics().lastSuccessfulSyncAt, "2026-09-22T12:00:03.000Z");
  assert.equal(scheduler.inspectDiagnostics().lastAcceptedAt, "2026-09-22T12:00:02.000Z");
  assert.equal(Object.isFrozen(scheduler.inspectDiagnostics()), true);
  assert.deepEqual(Object.keys(scheduler.inspect()).sort(), ["state", "lastAcceptedAt", "nextAttemptAt"].sort());
  assert.doesNotMatch(JSON.stringify(observations), /untrusted provider detail|unknown_provider_code|observer failure/u);
  await scheduler.stop();
});

test("preference change aborts enrollment/upload before waiting for durable persistence", async () => {
  let preference = ready;
  let observed;
  let finish;
  const scheduler = createAccountlessContributionScheduler({ origin,
    readPreference: async () => preference,
    runner: ({ signal }) => { observed = signal; return new Promise((resolve) => { finish = resolve; }); }, ...timers() });
  scheduler.start();
  const pass = scheduler.runNow();
  await tick();
  preference = { ...ready, enabled: false };
  scheduler.preferenceChanged();
  assert.equal(observed.aborted, true);
  finish({ status: "complete", chunksUploaded: 1 });
  await pass;
  assert.equal(scheduler.inspect().state, "off", "a late completion cannot overwrite opt-out");
  await scheduler.stop();
});

test("offline retries are bounded and terminal revocation does not spin", async () => {
  const clock = timers();
  let calls = 0;
  const scheduler = createAccountlessContributionScheduler({ origin, readPreference: async () => ready,
    runner: async () => {
      calls++;
      if (calls < 3) throw Object.assign(new Error("offline"), { retryable: true });
      return { status: "failed", failure: { deviceUnavailable: true, retryable: false } };
    }, ...clock });
  scheduler.start();
  await scheduler.runNow();
  assert.equal(scheduler.inspect().state, "retry_wait");
  assert.ok([...clock.pending.values()].some((item) => item.delay === 60_000));
  await scheduler.runNow();
  assert.ok([...clock.pending.values()].some((item) => item.delay === 120_000));
  await scheduler.runNow();
  assert.equal(scheduler.inspect().state, "paused");
  await scheduler.stop();
  assert.equal(clock.pending.size, 0);
});

test("owned process channel carries only the installation credential and rejects off-state reads", async () => {
  const { parent, child } = channels();
  let preference = ready;
  let invalidated = 0;
  const host = attachAccountlessParentChannel({ channel: parent, readPreference: async () => preference, backend: vault() });
  const client = createAccountlessChildChannel({ channel: child, onInvalidated: () => invalidated++ });
  const secret = randomBytes(32);
  assert.deepEqual(await client.readPreference(), ready);
  assert.equal(await client.backend.createIfMissing({}, secret), "created");
  assert.deepEqual(await client.backend.read({}), secret);
  preference = { ...ready, enabled: false };
  host.invalidate();
  await tick();
  assert.equal(invalidated, 1);
  await assert.rejects(client.backend.read({}), { code: "contribution_device_credential_unavailable" });
  assert.equal((await client.readPreference()).enabled, false);
  secret.fill(0);
  client.dispose();
  host.dispose();
});

test("private-channel read errors retain only explicit retryable credential availability", async () => {
  const assertRead = async (upstream, retryable) => {
    const { parent, child } = channels();
    const host = attachAccountlessParentChannel({ channel: parent,
      readPreference: async () => ready,
      backend: { async read() { throw upstream; } } });
    const client = createAccountlessChildChannel({ channel: child });
    try {
      await assert.rejects(client.backend.read({}), (error) => error?.code === "contribution_device_credential_unavailable"
        && error.retryable === retryable);
    } finally {
      client.dispose();
      host.dispose();
    }
  };
  await assertRead(Object.assign(new Error("temporary provider unavailable"), {
    code: "contribution_device_credential_unavailable", retryable: true,
  }), true);
  await assertRead(Object.assign(new Error("corrupt protected credential"), {
    code: "contribution_device_credential_unavailable", retryable: false,
  }), false);
  await assertRead(Object.assign(new Error("unrecognized backend failure"), {
    code: "unexpected_backend_failure", retryable: true,
  }), false);
});

test("private channel preserves the fixed recovery boundary before credential mutation", async () => {
  const failure = Object.assign(new Error("legacy credential detail must not cross FD3"), {
    code: "contribution_device_credential_recovery_required",
    retryable: false,
  });
  for (const [operation, backend, request] of [
    ["read", { async read() { throw failure; } }, (client) => client.backend.read({})],
    ["create", { async createIfMissing() { throw failure; } },
      (client) => client.backend.createIfMissing({}, Buffer.alloc(32, 12))],
  ]) {
    const { parent, child } = channels();
    const host = attachAccountlessParentChannel({ channel: parent,
      readPreference: async () => ready, backend });
    const client = createAccountlessChildChannel({ channel: child });
    try {
      await assert.rejects(request(client), (error) => {
        assert.equal(error?.code, "contribution_device_credential_recovery_required", operation);
        assert.equal(error?.retryable, false, operation);
        assert.equal(error?.message, "Installation credential recovery is required", operation);
        assert.equal(`${error?.stack}\n${JSON.stringify(error)}`.includes("legacy credential detail"), false);
        return true;
      });
    } finally {
      client.dispose();
      host.dispose();
    }
  }
});

test("a status update is accepted while a credential read is pending", async () => {
  const { parent, child } = channels();
  let finishRead;
  const seen = [];
  const host = attachAccountlessParentChannel({ channel: parent,
    readPreference: async () => ready,
    backend: { read: () => new Promise((resolve, reject) => { finishRead = { resolve, reject }; }) },
    onStatus: (value) => seen.push(value.state) });
  const client = createAccountlessChildChannel({ channel: child });
  try {
    const read = client.backend.read({});
    await tick();
    await client.reportStatus({ state: "retry_wait", lastAcceptedAt: null, nextAttemptAt: null });
    await client.reportStatus({ state: "history_hold", lastAcceptedAt: null, nextAttemptAt: null });
    assert.deepEqual(seen, ["retry_wait", "history_hold"]);
    finishRead.reject(Object.assign(new Error("temporary provider unavailable"), {
      code: "contribution_device_credential_unavailable", retryable: true,
    }));
    await assert.rejects(read, (error) => error?.code === "contribution_device_credential_unavailable"
      && error.retryable === true);
  } finally {
    client.dispose();
    host.dispose();
  }
});

test("busy private-channel refusals are retryable known non-mutations", async () => {
  const { parent, child } = channels();
  let beginRead;
  let finishRead;
  const started = new Promise((resolve) => { beginRead = resolve; });
  const finish = new Promise((resolve) => { finishRead = resolve; });
  let mutations = 0;
  const host = attachAccountlessParentChannel({ channel: parent,
    readPreference: async () => ready,
    backend: {
      async read() { beginRead(); await finish; return null; },
      async createIfMissing() { mutations++; return "created"; },
      async deleteExact() { mutations++; return "deleted"; },
    } });
  const client = createAccountlessChildChannel({ channel: child });
  const secret = Buffer.alloc(32, 7);
  const read = client.backend.read({});
  try {
    await started;
    for (const operation of [
      () => client.readPreference(),
      () => client.backend.read({}),
      () => client.backend.createIfMissing({}, secret),
      () => client.backend.deleteExact({}, secret),
    ]) {
      await assert.rejects(operation(), (error) => error.code === "contribution_device_credential_unavailable"
        && error.retryable === true);
    }
    assert.equal(mutations, 0);
    for (const [operation, value] of [["preference", true], ["read", "invalid"], ["create", null], ["delete", "invalid"]]) {
      const response = new Promise((resolve) => child.once("message", resolve));
      parent.emit("message", { schemaVersion: "accountless-process-v1", kind: "request", id: 100,
        operation, value });
      assert.deepEqual(await response, { schemaVersion: "accountless-process-v1", kind: "response",
        id: 100, ok: false, value: null });
    }
    assert.equal(mutations, 0);
    finishRead();
    assert.equal(await read, null);
    assert.deepEqual(await client.readPreference(), ready);
  } finally {
    finishRead();
    await read.catch(() => {});
    secret.fill(0);
    client.dispose();
    host.dispose();
  }
});

test("channel contention before enrollment schedules a bounded retry that completes after release", { timeout: 5_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), "usage-monitor-accountless-contention-"));
  const { parent, child } = channels();
  const clock = timers();
  const initialNow = Date.parse("2026-09-04T00:00:00.000Z");
  let now = initialNow;
  let holdPreference = false;
  let beginHold;
  let finishHold;
  const holding = new Promise((resolve) => { beginHold = resolve; });
  const finish = new Promise((resolve) => { finishHold = resolve; });
  const storage = vault();
  const backendCalls = { read: 0, create: 0, delete: 0 };
  const host = attachAccountlessParentChannel({ channel: parent,
    readPreference: async () => {
      if (holdPreference) { beginHold(); await finish; }
      return ready;
    },
    backend: {
      async read() { backendCalls.read++; return storage.read(); },
      async createIfMissing(value) { backendCalls.create++; return storage.createIfMissing(value); },
      async deleteExact(value) { backendCalls.delete++; return storage.deleteExact(value); },
    } });
  const bridge = createAccountlessChildChannel({ channel: child });
  let overlapOnce = true;
  let competingPreference;
  let passes = 0;
  let capabilityCalls = 0;
  let syncCalls = 0;
  let lastResult;
  const requests = [];
  const deviceId = "11111111-1111-4111-8111-111111111111";
  const response = (path) => new Response(JSON.stringify({
    schemaVersion: path.endsWith("/enrollment") ? "accountless-enrollment-v0.1" : ACCOUNTLESS_UPLOAD_OWNER_SCHEMA_VERSION,
    state: "existing", deviceId, expiresAt: "2026-09-28T00:00:00.000Z",
    policyVersion: path.endsWith("/enrollment") ? "accountless-opt-out-v1" : ACCOUNTLESS_UPLOAD_OWNER_POLICY_VERSION,
    authorizationBasis: path.endsWith("/enrollment") ? "accountless-policy-v1" : ACCOUNTLESS_UPLOAD_OWNER_AUTHORIZATION_BASIS,
    scope: path.endsWith("/enrollment") ? "enrollment_only" : ACCOUNTLESS_UPLOAD_OWNER_SCOPE,
    ...(path.endsWith("/enrollment") ? {} : { telemetrySchemaVersion: ACCOUNTLESS_UPLOAD_OWNER_TELEMETRY_SCHEMA_VERSION }),
  }), { headers: { "Cache-Control": "no-store", "Content-Type": "application/json" } });
  const scheduler = createAccountlessContributionScheduler({ origin, ...clock, now: () => now,
    readPreference: async () => {
      const preference = await bridge.readPreference();
      if (overlapOnce) {
        overlapOnce = false;
        holdPreference = true;
        competingPreference = bridge.readPreference();
        await holding;
      }
      return preference;
    },
    runner: async ({ signal }) => {
      passes++;
      lastResult = await runAccountlessContributionSyncOnce({ laboratory: true, origin,
        stateFile: join(root, "binding.json"), indexFile: join(root, "unused-index.sqlite"),
        backend: bridge.backend, readPreference: bridge.readPreference, signal, now: () => now,
        ensureCapability: async (options) => {
          capabilityCalls++;
          return ensureContributionDeviceCapability({ ...options,
            generateDeviceId: () => deviceId, generateSecret: () => Buffer.alloc(32, 7), clock: () => now });
        },
        fetchImpl: async (url) => {
          const path = new URL(url).pathname;
          assert.ok(["/api/v1/accountless/enrollment", "/api/v1/accountless/ownership"].includes(path));
          requests.push(path);
          return response(path);
        },
        runIncrementalSync: async () => { syncCalls++; return { status: "complete", chunksUploaded: 1 }; },
      });
      return lastResult;
    } });
  try {
    scheduler.start();
    await scheduler.runNow();
    assert.deepEqual(lastResult.failure, { code: "preference_unavailable", retryable: true,
      deviceUnavailable: false, retryAfterMilliseconds: null });
    assert.equal(lastResult.networkActivity, false);
    assert.deepEqual(scheduler.inspectDiagnostics(), { state: "retry_wait",
      lastAttemptAt: new Date(initialNow).toISOString(), lastSuccessfulSyncAt: null,
      lastAcceptedAt: null, nextAttemptAt: new Date(initialNow + 60_000).toISOString(),
      lastFailureCode: "transient_failure" });
    assert.equal(passes, 1);
    assert.equal(capabilityCalls, 0);
    assert.equal(syncCalls, 0);
    assert.deepEqual(requests, []);
    assert.deepEqual(backendCalls, { read: 0, create: 0, delete: 0 });
    const [scheduled] = [...clock.pending.values()];
    assert.equal(clock.pending.size, 1);
    assert.equal(scheduled.delay, 60_000);
    holdPreference = false;
    finishHold();
    assert.deepEqual(await competingPreference, ready);
    now += scheduled.delay;
    scheduled.fn();
    // Observe the pass already started by its timer; runNow remains single-flight.
    await scheduler.runNow();
    assert.equal(passes, 2);
    assert.equal(capabilityCalls, 1);
    assert.equal(syncCalls, 1);
    assert.deepEqual(requests, ["/api/v1/accountless/enrollment", "/api/v1/accountless/ownership"]);
    assert.equal(backendCalls.create, 1);
    assert.equal(backendCalls.delete, 0);
    assert.equal(lastResult.status, "complete");
    assert.equal(scheduler.inspect().state, "up_to_date");
    assert.equal(scheduler.inspectDiagnostics().lastFailureCode, null);
    assert.equal(scheduler.inspectDiagnostics().lastSuccessfulSyncAt, new Date(now).toISOString());
    assert.equal(scheduler.inspect().lastAcceptedAt, new Date(now).toISOString());
  } finally {
    holdPreference = false;
    finishHold();
    await scheduler.stop();
    await competingPreference?.catch(() => {});
    bridge.dispose();
    host.dispose();
    await rm(root, { recursive: true, force: true });
  }
});

test("newly checkpointed days keep progressing across admission windows without sync credit", async () => {
  const clock = timers();
  let progress = true;
  let stagedDays = 0;
  let floor = 60_000;
  const scheduler = createAccountlessContributionScheduler({ origin, readPreference: async () => ready,
    ...clock, runner: async () => ({
      status: "partial", activationAccepted: false, acknowledgedThroughDay: null, domainGenerationId: null,
      daysSynced: 0, stagedDays: progress ? ++stagedDays : stagedDays, ...(progress ? { admissionProgress: true } : {}),
      failure: { code: "admission_exhausted", retryable: true, deviceUnavailable: false, retryAfterMilliseconds: floor },
    }) });
  scheduler.start();
  async function check(delay) {
    await scheduler.runNow();
    assert.equal(scheduler.inspect().state, "retry_wait");
    assert.equal(scheduler.notifyIndexPublished(), false);
    assert.deepEqual([...clock.pending.values()].map(timer => timer.delay), [delay]);
    assert.equal(scheduler.inspectDiagnostics().lastSuccessfulSyncAt, null);
    assert.equal(scheduler.inspect().lastAcceptedAt, null);
  }
  for (let i = 0; i < 12; i++) await check(60_000);
  progress = false;
  await check(60_000);
  await check(120_000);
  await check(240_000);
  progress = true;
  floor = 90_000;
  await check(90_000);
  await scheduler.stop();
});

test("server Retry-After remains the minimum delay after admission rejection", async () => {
  const clock = timers();
  const scheduler = createAccountlessContributionScheduler({ origin, readPreference: async () => ready,
    runner: async () => ({ status: "failed", failure: { retryable: true, retryAfterMilliseconds: 86_400_000 } }), ...clock });
  scheduler.start();
  await scheduler.runNow();
  assert.ok([...clock.pending.values()].some((timer) => timer.delay === 86_400_000));
  await scheduler.stop();
});

test("partial progress survives the private channel and a saved opt-out masks late status", async () => {
  let text = null;
  const coordinator = createDesktopSharingCoordinator({
    installationState: "fresh", destinationOrigin: origin,
    backend: { load: async () => text, save: async (value) => { text = value; } },
  });
  await coordinator.initialize();
  const { parent, child } = channels();
  const host = attachAccountlessParentChannel({ channel: parent,
    readPreference: coordinator.readAuthorization, backend: vault(),
    onStatus: coordinator.updateTransport });
  const client = createAccountlessChildChannel({ channel: child });
  try {
    await client.reportStatus({ state: "pending", lastAcceptedAt: null, nextAttemptAt: null });
    assert.equal((await coordinator.inspect()).transportStatus, "pending");
    await coordinator.setEnabled(false);
    await client.reportStatus({ state: "up_to_date", lastAcceptedAt: null, nextAttemptAt: null });
    assert.equal((await coordinator.inspect()).transportStatus, "off");
  } finally {
    client.dispose();
    host.dispose();
    coordinator.dispose();
  }
});

test("fresh scoped activation with no new chunks reaches the desktop through the private channel", async () => {
  const coordinator = createDesktopSharingCoordinator({
    installationState: "fresh", destinationOrigin: origin,
    backend: { load: async () => null, save: async () => {} },
  });
  await coordinator.initialize();
  const { parent, child } = channels();
  const host = attachAccountlessParentChannel({ channel: parent,
    readPreference: coordinator.readAuthorization, backend: vault(), onStatus: coordinator.updateTransport });
  const client = createAccountlessChildChannel({ channel: child });
  const time = Date.parse("2026-09-22T12:00:00.000Z");
  const scheduler = createAccountlessContributionScheduler({ origin, ...timers(), now: () => time,
    readPreference: coordinator.readAuthorization,
    onStatus: (status) => { void client.reportStatus(status).catch(() => {}); },
    runner: async () => ({ status: "partial", daysTotal: 5, daysSynced: 2, daysPending: 3,
      acknowledgedThroughDay: null, domainGenerationId: "11111111-1111-4111-8111-111111111111",
      chunksUploaded: 0, activationAccepted: true,
      failure: { code: "history_conflict", retryable: true, deviceUnavailable: false, retryAfterMilliseconds: null } }) });
  try {
    scheduler.start();
    await scheduler.runNow();
    await tick();
    const projected = await coordinator.inspect();
    assert.equal(projected.transportStatus, "history_hold");
    assert.equal(projected.lastAcceptedAt, new Date(time).toISOString());
    assert.equal(scheduler.inspectDiagnostics().lastSuccessfulSyncAt, null);
  } finally {
    await scheduler.stop();
    await tick();
    client.dispose();
    host.dispose();
    coordinator.dispose();
  }
});

test("credential recovery reaches the desktop sharing projection without retry data", async () => {
  const coordinator = createDesktopSharingCoordinator({
    installationState: "fresh", destinationOrigin: origin,
    backend: { load: async () => null, save: async () => {} },
  });
  await coordinator.initialize();
  const { parent, child } = channels();
  const host = attachAccountlessParentChannel({ channel: parent,
    readPreference: coordinator.readAuthorization, backend: vault(),
    onStatus: coordinator.updateTransport });
  const client = createAccountlessChildChannel({ channel: child });
  try {
    await client.reportStatus({ state: "recovery_required", lastAcceptedAt: null, nextAttemptAt: null });
    const projected = await coordinator.inspect();
    assert.equal(projected.transportStatus, "recovery_required");
    assert.equal(projected.enabled, true);
  } finally {
    client.dispose();
    host.dispose();
    coordinator.dispose();
  }
});

test("credential recovery pauses scheduling without an automatic retry", async () => {
  const clock = timers();
  const scheduler = createAccountlessContributionScheduler({ origin,
    readPreference: async () => ready,
    runner: async () => ({ status: "failed", failure: {
      code: "credential_recovery_required", retryable: false, deviceUnavailable: false,
    } }), ...clock });
  scheduler.start();
  await scheduler.runNow();
  assert.equal(scheduler.inspect().state, "recovery_required");
  assert.equal(scheduler.inspect().nextAttemptAt, null);
  assert.equal(clock.pending.size, 0);
  await scheduler.stop();
});

test("a locked macOS create crosses FD3 as retryable and schedules one bounded retry", async () => {
  const calls = [];
  const items = new Map();
  const backend = createDesktopMacOSAccountlessCredentialBackend({
    binding: {
      capabilities: [...MACOS_KEYCHAIN_ADAPTER_CAPABILITIES],
      contractVersion: MACOS_KEYCHAIN_ADAPTER_CONTRACT_VERSION,
      identityStatus: () => "valid",
      inspect: async () => "absent",
      read: async () => ({ status: "absent", value: null }),
      store: async () => assert.fail("accountless create must not use generic store"),
      remove: async () => "absent",
      createIfMissing: async (capability, value) => {
        calls.push(["createIfMissing", capability]);
        if (items.has(capability)) return "existing";
        assert.equal(value.length, 32);
        // Simulate the adapter's locked pre-mutation result.
        return "locked";
      },
      deleteExact: async () => "missing",
    },
    legacyCredentialProbe: async () => "absent",
  });
  const { parent, child } = channels();
  const host = attachAccountlessParentChannel({
    channel: parent,
    readPreference: async () => ready,
    backend,
  });
  const client = createAccountlessChildChannel({ channel: child });
  const clock = timers();
  const states = [];
  let observedError = null;
  const scheduler = createAccountlessContributionScheduler({
    origin,
    readPreference: async () => ready,
    runner: async () => {
      const secret = Buffer.alloc(32, 31);
      try {
        return await client.backend.createIfMissing({}, secret);
      } catch (error) {
        observedError = { code: error?.code, retryable: error?.retryable };
        throw error;
      } finally {
        secret.fill(0);
      }
    },
    onStatus: (status) => states.push(status.state),
    ...clock,
  });
  try {
    scheduler.start();
    await scheduler.runNow();
    assert.deepEqual(calls, [["createIfMissing", "accountless_installation"]]);
    assert.deepEqual(observedError, {
      code: "contribution_device_credential_unavailable",
      retryable: true,
    });
    assert.equal(items.has("accountless_installation"), false,
      "a locked create must not rotate or create an identity");
    assert.deepEqual(states, ["uploading", "retry_wait"]);
    assert.equal(scheduler.inspect().state, "retry_wait");
    assert.notEqual(scheduler.inspect().nextAttemptAt, null);
    assert.ok([...clock.pending.values()].some((timer) => timer.delay === 60_000));
  } finally {
    await scheduler.stop();
    client.dispose();
    host.dispose();
  }
});

test("shutdown settles even when an injected runner ignores cancellation", async () => {
  let signal;
  const scheduler = createAccountlessContributionScheduler({ origin, readPreference: async () => ready,
    runner: (options) => { signal = options.signal; return new Promise(() => {}); }, ...timers() });
  scheduler.start();
  void scheduler.runNow();
  await tick();
  await scheduler.stop();
  assert.equal(signal.aborted, true);
  assert.equal(scheduler.inspect().state, "off");
});

test("malformed upload counts cannot manufacture a successful sharing timestamp", async () => {
  for (const chunksUploaded of ["1", -1, NaN, Infinity, 2001]) {
    const scheduler = createAccountlessContributionScheduler({ origin, readPreference: async () => ready,
      runner: async () => ({ status: "complete", chunksUploaded }), ...timers() });
    scheduler.start();
    await scheduler.runNow();
    assert.equal(scheduler.inspect().state, "retry_wait");
    assert.equal(scheduler.inspect().lastAcceptedAt, null);
    await scheduler.stop();
  }
});

test("opt-out fences a credential read whose result arrives after invalidation", async () => {
  const { parent, child } = channels();
  let finish;
  const host = attachAccountlessParentChannel({ channel: parent, readPreference: async () => ready,
    backend: { read: () => new Promise((resolve) => { finish = resolve; }) } });
  const client = createAccountlessChildChannel({ channel: child });
  const read = client.backend.read({});
  const denied = assert.rejects(read, { code: "contribution_device_credential_unavailable" });
  await tick();
  host.invalidate();
  await denied;
  const bytes = randomBytes(32);
  finish(bytes);
  await tick();
  assert.equal(bytes.every((value) => value === 0), true);
  client.dispose();
  host.dispose();
});

test("opt-out preserves the acknowledgement of an accepted local credential write", async () => {
  const { parent, child } = channels();
  let finish;
  let preference = ready;
  const host = attachAccountlessParentChannel({ channel: parent, readPreference: async () => preference,
    backend: { createIfMissing: () => new Promise((resolve) => { finish = resolve; }) } });
  const client = createAccountlessChildChannel({ channel: child });
  const operation = client.backend.createIfMissing({}, randomBytes(32));
  await tick();
  preference = { ...ready, enabled: false };
  host.invalidate();
  await tick();
  finish("created");
  assert.equal(await operation, "created");
  assert.equal((await client.readPreference()).enabled, false);
  client.dispose();
  host.dispose();
});

test("a lost create acknowledgement retains the binding and restart recovers the exact credential", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "accountless-channel-"));
  const stateFile = join(root, "accountless-device-binding-v1.json");
  let saved = null;
  let creates = 0;
  let beginCreate;
  let finishCreate;
  const started = new Promise((resolve) => { beginCreate = resolve; });
  const finish = new Promise((resolve) => { finishCreate = resolve; });
  const { parent, child } = channels();
  const host = attachAccountlessParentChannel({ channel: parent, readPreference: async () => ready,
    backend: {
      async read() { return saved === null ? null : Buffer.from(saved); },
      async createIfMissing(value) {
        creates += 1;
        beginCreate();
        await finish;
        saved = Buffer.from(value);
        return "created";
      },
      async deleteExact() { return "missing"; },
    } });
  const first = createAccountlessChildChannel({ channel: child, timeoutMilliseconds: 25 });
  t.after(async () => {
    saved?.fill(0);
    first.dispose();
    host.dispose();
    await rm(root, { recursive: true, force: true });
  });

  const initial = ensureContributionDeviceCapability({
    backend: first.backend,
    origin,
    stateFile,
    generateDeviceId: () => "11111111-1111-4111-8111-111111111111",
    generateSecret: () => Buffer.alloc(32, 7),
    clock: () => Date.parse("2026-09-05T00:00:00.000Z"),
  });
  await started;
  await assert.rejects(initial, (error) => {
    assert.equal(error.code, "contribution_device_credential_mutation_uncertain");
    assert.equal(error.message, "Contribution device capability operation failed");
    return true;
  });
  await stat(stateFile);
  finishCreate();
  await tick();
  await tick();

  first.dispose();
  const restarted = createAccountlessChildChannel({ channel: child, timeoutMilliseconds: 25 });
  t.after(() => restarted.dispose());
  const recovered = await ensureContributionDeviceCapability({
    backend: restarted.backend,
    origin,
    stateFile,
    generateDeviceId: () => assert.fail("restart must not enroll a second credential"),
    generateSecret: () => assert.fail("restart must not generate a second secret"),
  });
  assert.equal(recovered.status, "existing");
  assert.equal(recovered.deviceId, "11111111-1111-4111-8111-111111111111");
  assert.equal(creates, 1);
});

test("an uncertain create that never saves remains bound and fails closed without another enrollment", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "accountless-channel-"));
  const stateFile = join(root, "accountless-device-binding-v1.json");
  let creates = 0;
  let beginCreate;
  let finishCreate;
  const started = new Promise((resolve) => { beginCreate = resolve; });
  const finish = new Promise((resolve) => { finishCreate = resolve; });
  const { parent, child } = channels();
  const host = attachAccountlessParentChannel({ channel: parent, readPreference: async () => ready,
    backend: {
      async read() { return null; },
      async createIfMissing() {
        creates += 1;
        beginCreate();
        await finish;
        throw new Error("storage unavailable");
      },
      async deleteExact() { return "missing"; },
    } });
  const first = createAccountlessChildChannel({ channel: child, timeoutMilliseconds: 25 });
  t.after(async () => {
    first.dispose();
    host.dispose();
    await rm(root, { recursive: true, force: true });
  });

  const initial = ensureContributionDeviceCapability({
    backend: first.backend,
    origin,
    stateFile,
    generateDeviceId: () => "22222222-2222-4222-8222-222222222222",
    generateSecret: () => Buffer.alloc(32, 8),
    clock: () => Date.parse("2026-09-05T00:00:00.000Z"),
  });
  await started;
  await assert.rejects(initial, { code: "contribution_device_credential_mutation_uncertain" });
  await stat(stateFile);
  finishCreate();
  await tick();
  await tick();

  first.dispose();
  const restarted = createAccountlessChildChannel({ channel: child, timeoutMilliseconds: 25 });
  t.after(() => restarted.dispose());
  await assert.rejects(ensureContributionDeviceCapability({
    backend: restarted.backend,
    origin,
    stateFile,
    generateDeviceId: () => assert.fail("restart must not enroll a second credential"),
    generateSecret: () => assert.fail("restart must not generate a second secret"),
  }), { code: "contribution_device_credential_missing" });
  assert.equal(creates, 1);
});

test("a disconnected dispatched credential write has a fixed uncertain outcome", async () => {
  let beginCreate;
  let finishCreate;
  const started = new Promise((resolve) => { beginCreate = resolve; });
  const finish = new Promise((resolve) => { finishCreate = resolve; });
  const { parent, child } = channels();
  const host = attachAccountlessParentChannel({ channel: parent, readPreference: async () => ready,
    backend: {
      async createIfMissing() { beginCreate(); await finish; return "created"; },
      async read() { return null; },
      async deleteExact() { return "missing"; },
    } });
  const client = createAccountlessChildChannel({ channel: child });
  const secret = randomBytes(32);
  try {
    const operation = client.backend.createIfMissing({}, secret);
    await started;
    child.connected = false;
    parent.connected = false;
    child.emit("disconnect");
    await assert.rejects(operation, (error) => {
      assert.equal(error.code, "contribution_device_credential_mutation_uncertain");
      assert.equal(error.message, "Contribution channel mutation uncertain");
      return true;
    });
    finishCreate();
    await tick();
  } finally {
    secret.fill(0);
    client.dispose();
    host.dispose();
  }
});

test("pending-notice and unavailable policies never invoke an uploader", async () => {
  let calls = 0;
  for (const value of [{ ...ready, enabled: false }, { ...ready, current: false }, { ...ready, available: false }]) {
    const scheduler = createAccountlessContributionScheduler({ origin, readPreference: async () => value,
      runner: async () => { calls++; }, ...timers() });
    scheduler.start();
    await scheduler.runNow();
    await scheduler.stop();
  }
  assert.equal(calls, 0);
});

test("real owned child process receives opt-out cancellation without a renderer or HTTP capability", async () => {
  let preference = ready;
  const seen = [];
  const backend = vault();
  await backend.createIfMissing(randomBytes(32));
  const supervisor = createCompanionSupervisor({
    command: process.execPath,
    args: [fileURLToPath(new URL("./fixtures/accountless-process-child.mjs", import.meta.url))],
    environment: {},
    attachPrivateChannel: (channel) => attachAccountlessParentChannel({ channel,
      readPreference: async () => preference, backend, onStatus: (value) => seen.push(value.state) }),
  });
  await supervisor.start();
  try {
    const waitFor = async (state) => {
      const deadline = Date.now() + 3000;
      while (!seen.includes(state) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
      assert.ok(seen.includes(state), `expected ${state}`);
    };
    await waitFor("uploading");
    preference = { ...ready, enabled: false };
    await supervisor.invalidatePrivateChannel();
    await waitFor("off");
    assert.equal(seen.includes("up_to_date"), false);
  } finally { await supervisor.stop(); }
  assert.equal(supervisor.state.state, "stopped");
});

test("desktop opt-out is durable before waiting for the child cancellation acknowledgement", async () => {
  let text = null;
  let acknowledge;
  const policy = createDesktopSharingCoordinator({ installationState: "fresh", destinationOrigin: origin,
    backend: { load: async () => text, save: async (value) => { text = value; } },
    onAuthorizationChanged: () => new Promise((resolve) => { acknowledge = resolve; }),
  });
  await policy.initialize();
  let completed = false;
  const choice = policy.setEnabled(false).then(() => { completed = true; });
  await tick();
  assert.equal(JSON.parse(text).enabled, false);
  assert.equal(completed, false);
  acknowledge();
  await choice;
  assert.equal(completed, true);
  acknowledge();
});

test("a broken cancellation channel cannot roll back a saved opt-out", async () => {
  let text = null;
  const policy = createDesktopSharingCoordinator({ installationState: "fresh", destinationOrigin: origin,
    backend: { load: async () => text, save: async (value) => { text = value; } },
    onAuthorizationChanged: () => { throw new Error("child unavailable"); },
  });
  await policy.initialize();
  await assert.rejects(policy.setEnabled(false), { code: "desktop_sharing_unavailable" });
  assert.equal(JSON.parse(text).enabled, false);
  assert.equal((await policy.inspect()).enabled, false);
});
