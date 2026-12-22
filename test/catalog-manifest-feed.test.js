// KC-2a signed model-catalog feed (apps/local/catalog-feed.js): request shape,
// scheduling, transport and verification refusals, chain walk, pending
// activation, run pinning, staged commit, self-heal, persistence, forward-only
// read-only mode, bundled baseline, quarantine, clean exits, disabled and
// legacy modes, diagnostics, the stored cache-identity reader and the KC-2
// trust ratchet.
//
// Synthetic and content-free: manifests derive from this binary's projection
// of manifest 2 (test/helpers/catalog-manifest-fixtures.js), keys are
// generated per run under the reserved `catalog-test-` prefix, fetch, clock,
// timers, randomness and storage are injected, and the only network is a
// loopback server in the wire-level test.
import assert from "node:assert/strict";
import { generateKeyPairSync, sign as signBytes } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { APP_PRICE_REGISTRY_MANIFEST } from "@app-usagemonitor/accounting";
import {
  CATALOG_ENVELOPE_FORMAT,
  canonicalCatalogPayloadText,
  catalogSignedMessage,
  encodeBase64Url,
} from "@app-usagemonitor/telemetry-contract/catalog-manifest";

import {
  CATALOG_FEED_COUNTER_KEYS,
  CATALOG_FEED_PATH_PREFIX,
  CATALOG_FEED_REASONS,
  CATALOG_FEED_STATE_SCHEMA_VERSION,
  CATALOG_FEED_STATES,
  CATALOG_FEED_TIMING,
  CATALOG_FEED_USER_AGENT,
  CATALOG_MANIFESTS_SCHEMA_VERSION,
  CATALOG_MANIFESTS_CHECKPOINT_SCHEMA_VERSION,
  createCatalogManifestFeed,
} from "../apps/local/catalog-feed.js";
import {
  COMPILED_LOCAL_CATALOG_CONTEXT,
  createLocalCatalogContext,
} from "../src/local-catalog-context.js";
import {
  readLocalCollectorAccountingCacheIdentity,
  writeLocalCollectorAccountingCache,
} from "../src/local-collector-state.js";
import { NODE_CATALOG_CRYPTO } from "../src/platform/index.js";
import * as fx from "./helpers/catalog-manifest-fixtures.js";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const ORIGIN = "https://catalog.test";
const LATEST_URL = `${ORIGIN}/catalog/v1/latest.json`;
const MANIFESTS_FILE = "/synthetic-state/private/catalog-manifests-v1.json";
const STATE_FILE = "/synthetic-state/private/catalog-feed-state-v1.json";
const START_MS = Date.parse("2026-10-12T00:00:00.000Z");
const MINUTE = 60_000;
const HOUR = 3_600_000;
const STARTUP_ATTEMPT_MS = START_MS + CATALOG_FEED_TIMING.startupDelayMs;

const KEY_A = fx.catalogTestKey("catalog-test-feed-a");
const KEY_B = fx.catalogTestKey("catalog-test-feed-b");

// Synthetic chain: M2 (manifest 2) -> M3 .. M6 label-only successors
// (compiled-equivalent); X3 adds a priced synthetic model under a later
// registry (a manifest-class context, extensions only); X4 relabels X3.
const M2 = fx.manifestTwo();
const M3 = fx.relabelledSuccessor(M2);
const M4 = fx.relabelledSuccessor(M3);
const M5 = fx.relabelledSuccessor(M4);
const M6 = fx.relabelledSuccessor(M5);
const X3 = await fx.extensionSuccessor(M2);
const X4 = fx.relabelledSuccessor(X3);

const ENVELOPES = new Map();
function env(manifest, key = KEY_A) {
  const cacheKey = `${key.keyId}:${fx.payloadDigest(manifest)}`;
  if (!ENVELOPES.has(cacheKey)) ENVELOPES.set(cacheKey, fx.signedEnvelope(manifest, key));
  return ENVELOPES.get(cacheKey);
}
const digestOf = (manifest) => fx.payloadDigest(manifest);

// ---------------------------------------------------------------------------
// Harness: storage, clock and timers, fetch
// ---------------------------------------------------------------------------

async function settle() {
  for (let index = 0; index < 40; index += 1) await new Promise((resolve) => setImmediate(resolve));
}

/** Turn the event loop until `predicate()` holds (bounded), for gated storage and fetch. */
async function settleUntil(predicate) {
  for (let index = 0; index < 2_000 && !predicate(); index += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.ok(predicate(), "the gated operation was reached");
}

function storageError() {
  return Object.assign(new Error("settings_unavailable"), { code: "settings_unavailable" });
}

function memoryStorage(initial = {}) {
  const files = new Map(Object.entries(initial));
  const log = [];
  let failWrite = null;
  let failRead = null;
  return {
    files,
    log,
    failWritesWhen(predicate) { failWrite = predicate; },
    failReadsWhen(predicate) { failRead = predicate; },
    async readSettingsText({ settingsFile, maximumBytes }) {
      if (failRead?.(settingsFile)) throw storageError();
      const text = files.get(settingsFile);
      if (text === undefined) return null;
      if (Buffer.byteLength(text) > maximumBytes) throw storageError();
      return text;
    },
    async writeSettingsText({ settingsFile, text, maximumBytes }) {
      log.push(settingsFile);
      if (failWrite?.(settingsFile)) throw storageError();
      assert.ok(Buffer.byteLength(text) <= maximumBytes, "writes stay within the file bound");
      files.set(settingsFile, text);
    },
  };
}

function fakeTime(startMs = START_MS) {
  let current = startMs;
  let nextId = 1;
  const timers = new Map();
  const earliest = () => {
    let best = null;
    for (const [id, timer] of timers) {
      if (best === null || timer.at < best[1].at) best = [id, timer];
    }
    return best;
  };
  const time = {
    now: () => current,
    setTimer: (callback, delay) => {
      const id = nextId;
      nextId += 1;
      timers.set(id, { at: current + Math.max(0, Number(delay) || 0), callback });
      return Object.freeze({ id, unref() {} });
    },
    clearTimer: (handle) => {
      if (handle !== null && typeof handle === "object") timers.delete(handle.id);
    },
    jump(ms) { current += ms; },
    armed() { return [...timers.values()].map((timer) => timer.at).sort((left, right) => left - right); },
    fireNext() {
      const best = earliest();
      assert.ok(best !== null, "a timer is armed");
      timers.delete(best[0]);
      current = Math.max(current, best[1].at);
      return Promise.resolve(best[1].callback());
    },
    async runNext() {
      await time.fireNext();
      await settle();
    },
  };
  return time;
}

function okResponse(text, headers = {}) {
  return new Response(text, { status: 200, headers: { "content-type": "application/json", ...headers } });
}

/** routes: url -> envelope text | "network" | "hang" | (init) => Response */
function servingFetch(routes = new Map()) {
  const calls = [];
  const fetch = async (url, init) => {
    calls.push({ url, init });
    const route = routes.get(url);
    if (route === undefined) return new Response(null, { status: 404 });
    if (route === "network") throw new TypeError("fetch failed");
    if (route === "hang") {
      return new Promise((_resolve, reject) => {
        init.signal.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
      });
    }
    return typeof route === "function" ? route(init) : okResponse(route);
  };
  fetch.calls = calls;
  return fetch;
}

function makeFeed({
  storage = memoryStorage(),
  time = fakeTime(),
  fetch = servingFetch(),
  enabled = true,
  trust = [KEY_A.trust],
  bundled = [],
  extensions = false,
  random = () => 0,
  pinCompiled = false,
  releaseAnchor = null,
  contextFactory = null,
  readStoredCacheIdentity,
  onReadContextChange,
} = {}) {
  const feed = createCatalogManifestFeed({
    feed: enabled
      ? { status: "enabled", channel: "production", origin: ORIGIN }
      : { status: "disabled", reason: "not_production_app" },
    trustedKeys: trust,
    bundledEnvelopes: bundled.map((text) => JSON.parse(text)),
    releaseAnchor,
    crypto: NODE_CATALOG_CRYPTO,
    createContext: contextFactory ?? ((options) => createLocalCatalogContext({ ...options, extensionsEnabled: extensions })),
    compiledContext: COMPILED_LOCAL_CATALOG_CONTEXT,
    storage,
    manifestsFile: MANIFESTS_FILE,
    stateFile: STATE_FILE,
    ...(readStoredCacheIdentity === undefined ? {} : { readStoredCacheIdentity }),
    fetch,
    now: time.now,
    setTimer: time.setTimer,
    clearTimer: time.clearTimer,
    random,
    pinCompiled,
    ...(onReadContextChange === undefined ? {} : { onReadContextChange }),
  });
  return { feed, storage, time, fetch };
}

async function started(harness) {
  harness.feed.start();
  await harness.feed.ready();
  await settle();
  return harness;
}

function manifestsText({ confirmed = null, candidate = null, pending = null, schemaVersion } = {}) {
  return JSON.stringify({
    schemaVersion: schemaVersion ?? CATALOG_MANIFESTS_SCHEMA_VERSION,
    confirmed: confirmed === null ? null : JSON.parse(confirmed),
    candidate: candidate === null ? null : JSON.parse(candidate),
    pending: pending === null ? null : JSON.parse(pending),
  });
}

function stateText(overrides = {}) {
  return JSON.stringify({
    schemaVersion: CATALOG_FEED_STATE_SCHEMA_VERSION,
    lastAttemptAt: null,
    lastSuccessAt: null,
    consecutiveFailures: 0,
    candidateRun: null,
    quarantined: [],
    counters: Object.fromEntries(CATALOG_FEED_COUNTER_KEYS.map((key) => [key, 0])),
    ...overrides,
  });
}

function heldStorage({ confirmed = null, candidate = null, pending = null, state } = {}) {
  const files = { [MANIFESTS_FILE]: manifestsText({ confirmed, candidate, pending }) };
  if (state !== undefined) files[STATE_FILE] = stateText(state);
  return memoryStorage(files);
}

function storedManifests(storage) {
  const text = storage.files.get(MANIFESTS_FILE);
  if (text === undefined) return null;
  const parsed = JSON.parse(text);
  const digestOfSlot = (slot) => (slot === null ? null : JSON.stringify(slot));
  return {
    confirmed: digestOfSlot(parsed.confirmed),
    candidate: digestOfSlot(parsed.candidate),
    pending: digestOfSlot(parsed.pending),
  };
}

function storedState(storage) {
  const text = storage.files.get(STATE_FILE);
  return text === undefined ? null : JSON.parse(text);
}

const iso = (ms) => new Date(ms).toISOString();

// ---------------------------------------------------------------------------
// 1-3. Request shape, ETag, 304
// ---------------------------------------------------------------------------

test("the request is content-free and constant", async () => {
  const fetch = servingFetch(new Map([[LATEST_URL, env(M2)]]));
  const harness = await started(makeFeed({ fetch }));
  assert.deepEqual(harness.time.armed(), [STARTUP_ATTEMPT_MS]);
  await harness.time.runNext();
  assert.equal(fetch.calls.length, 1);
  const [{ url, init }] = fetch.calls;
  assert.equal(url, LATEST_URL);
  assert.equal(CATALOG_FEED_PATH_PREFIX, "/catalog/v1/");
  assert.deepEqual(Object.keys(init).sort(),
    ["cache", "credentials", "headers", "method", "redirect", "referrerPolicy", "signal"]);
  assert.equal(init.method, "GET");
  assert.equal(init.credentials, "omit");
  assert.equal(init.cache, "no-store");
  assert.equal(init.redirect, "manual");
  assert.equal(init.referrerPolicy, "no-referrer");
  assert.ok(init.signal instanceof AbortSignal);
  assert.deepEqual(init.headers, { "User-Agent": CATALOG_FEED_USER_AGENT, Accept: "application/json" });
  // Manifest 2 over compiled has the compiled cache identity: confirmed at once.
  assert.equal(harness.feed.readContext().manifestVersion, 2);
  assert.equal(harness.feed.readContext().identityKey, COMPILED_LOCAL_CATALOG_CONTEXT.identityKey);
  assert.equal(harness.feed.diagnostics().counters.confirmedEquivalent, 1);
  await harness.feed.close();
});

test("on the wire only constant headers are sent; a unique ETag per response is never echoed or stored", async (t) => {
  const seen = [];
  const server = createServer((request, response) => {
    seen.push({ url: request.url, headers: { ...request.headers } });
    response.writeHead(200, {
      "Content-Type": "application/json",
      ETag: `"synthetic-etag-${seen.length}-${process.hrtime.bigint()}"`,
      "Set-Cookie": `synthetic-feed-cookie=${seen.length}; Path=/`,
      "Last-Modified": new Date(START_MS).toUTCString(),
    });
    response.end(env(M2));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  // Only the scheme and host differ from production; path, init and headers are the feed's own.
  const loopbackFetch = (url, init) => globalThis.fetch(url.replace(ORIGIN, base), init);
  const harness = await started(makeFeed({ fetch: loopbackFetch }));
  await harness.time.runNext();
  await harness.time.runNext();
  assert.equal(seen.length, 2);
  const allowedConstantHeaders = new Set([
    "host", "connection", "user-agent", "accept", "accept-language", "sec-fetch-mode",
    "pragma", "cache-control", "accept-encoding",
  ]);
  for (const { url, headers } of seen) {
    assert.equal(url, "/catalog/v1/latest.json");
    assert.equal(headers["user-agent"], CATALOG_FEED_USER_AGENT);
    assert.equal(headers.accept, "application/json");
    for (const name of Object.keys(headers)) assert.ok(allowedConstantHeaders.has(name), `unexpected header ${name}`);
    for (const name of ["cookie", "authorization", "if-none-match", "if-modified-since", "referer", "origin"]) {
      assert.equal(headers[name], undefined, name);
    }
    if (headers["accept-language"] !== undefined) assert.equal(headers["accept-language"], "*");
  }
  assert.deepEqual(seen[0].headers, { ...seen[1].headers, host: seen[0].headers.host });
  for (const text of harness.storage.files.values()) {
    assert.doesNotMatch(text, /synthetic-etag|synthetic-feed-cookie|etag|set-cookie|last-modified|127\.0\.0\.1|catalog\.test/iu);
  }
  assert.equal(harness.feed.diagnostics().counters.unchanged, 1);
  await harness.feed.close();
});

test("304 is httpStatus", async () => {
  const fetch = servingFetch(new Map([[LATEST_URL, () => new Response(null, { status: 304, headers: { ETag: "\"x\"" } })]]));
  const harness = await started(makeFeed({ fetch }));
  await harness.time.runNext();
  const diagnostics = harness.feed.diagnostics();
  assert.equal(diagnostics.counters.httpStatus, 1);
  assert.equal(diagnostics.consecutiveFailures, 1);
  assert.equal(harness.storage.files.has(MANIFESTS_FILE), false);
  await harness.feed.close();
});

// ---------------------------------------------------------------------------
// 4-5. Schedule and floor
// ---------------------------------------------------------------------------

test("normal schedule is 6h ±30m", async () => {
  for (const [random, offset] of [[0, -30 * MINUTE], [0.5, 0], [0.75, 15 * MINUTE]]) {
    const fetch = servingFetch(new Map([[LATEST_URL, env(M2)]]));
    const harness = await started(makeFeed({ fetch, random: () => random }));
    await harness.time.runNext();
    const attemptAt = harness.time.now();
    assert.equal(harness.feed.diagnostics().lastSuccessAt, iso(attemptAt));
    assert.equal(harness.feed.diagnostics().nextAttemptAt, iso(attemptAt + 6 * HOUR + offset));
    await harness.feed.close();
  }
});

test("startup checks only when the last success is older than 6h", async () => {
  const recent = await started(makeFeed({
    storage: memoryStorage({ [STATE_FILE]: stateText({ lastAttemptAt: iso(START_MS - HOUR), lastSuccessAt: iso(START_MS - HOUR) }) }),
  }));
  assert.equal(recent.feed.diagnostics().nextAttemptAt, iso(START_MS - HOUR + 6 * HOUR - 30 * MINUTE));
  await recent.feed.close();
  const old = await started(makeFeed({
    storage: memoryStorage({ [STATE_FILE]: stateText({ lastAttemptAt: iso(START_MS - 7 * HOUR), lastSuccessAt: iso(START_MS - 7 * HOUR) }) }),
    random: () => 0.5,
  }));
  assert.equal(old.feed.diagnostics().nextAttemptAt, iso(START_MS + CATALOG_FEED_TIMING.startupDelayMs + 30_000));
  await old.feed.close();
});

test("failures back off 1,2,4,8,16,24,24 hours", async () => {
  const fetch = servingFetch(new Map([[LATEST_URL, "network"]]));
  const harness = await started(makeFeed({ fetch }));
  const gaps = [];
  for (let attempt = 0; attempt < 7; attempt += 1) {
    await harness.time.runNext();
    const diagnostics = harness.feed.diagnostics();
    assert.equal(diagnostics.consecutiveFailures, attempt + 1);
    gaps.push((Date.parse(diagnostics.nextAttemptAt) - Date.parse(diagnostics.lastAttemptAt)) / HOUR);
  }
  assert.deepEqual(gaps, [1, 2, 4, 8, 16, 24, 24]);
  assert.equal(fetch.calls.length, 7);
  assert.equal(harness.feed.diagnostics().counters.networkError, 7);
  assert.equal(harness.feed.diagnostics().lastSuccessAt, null);
  await harness.feed.close();
});

test("no two attempts within an hour across restarts or a clock moving backwards", async () => {
  // A restart ten minutes after an attempt, with a stale last success: the startup check waits for the floor.
  const restarted = await started(makeFeed({
    storage: memoryStorage({ [STATE_FILE]: stateText({ lastAttemptAt: iso(START_MS - 10 * MINUTE), lastSuccessAt: iso(START_MS - 7 * HOUR) }) }),
  }));
  assert.equal(restarted.feed.diagnostics().nextAttemptAt, iso(START_MS - 10 * MINUTE + HOUR));
  await restarted.feed.close();
  // The clock moved backwards: the last attempt is "in the future" and is treated as now.
  const backwards = await started(makeFeed({
    storage: memoryStorage({ [STATE_FILE]: stateText({ lastAttemptAt: iso(START_MS + 2 * HOUR), lastSuccessAt: null }) }),
  }));
  assert.equal(backwards.feed.diagnostics().nextAttemptAt, iso(START_MS + HOUR));
  await backwards.feed.close();
  // Within one process: an attempt, then the earliest next attempt is at least an hour later.
  const fetch = servingFetch(new Map([[LATEST_URL, "network"]]));
  const harness = await started(makeFeed({ fetch, random: () => 0 }));
  await harness.time.runNext();
  const first = harness.time.now();
  await harness.time.runNext();
  assert.ok(harness.time.now() - first >= CATALOG_FEED_TIMING.minimumAttemptIntervalMs);
  await harness.feed.close();
});

test("a failed lastAttemptAt write skips the network", async () => {
  const fetch = servingFetch(new Map([[LATEST_URL, env(M2)]]));
  const storage = memoryStorage();
  storage.failWritesWhen((file) => file === STATE_FILE);
  const harness = await started(makeFeed({ fetch, storage }));
  await harness.time.runNext();
  assert.equal(fetch.calls.length, 0);
  const diagnostics = harness.feed.diagnostics();
  assert.equal(diagnostics.counters.attempts, 1);
  assert.ok(diagnostics.counters.persistFailed >= 1);
  assert.equal(diagnostics.consecutiveFailures, 1);
  assert.equal(harness.feed.readContext(), COMPILED_LOCAL_CATALOG_CONTEXT);
  // The in-memory floor still holds: no retry inside the hour.
  assert.ok(Date.parse(diagnostics.nextAttemptAt) >= Date.parse(diagnostics.lastAttemptAt) + HOUR);
  await harness.feed.close();
});

// ---------------------------------------------------------------------------
// 6. Transport refusals
// ---------------------------------------------------------------------------

test("timeout aborts at 15s; content-length or streamed body above 1 MiB is refused without buffering it", async () => {
  const hanging = await started(makeFeed({ fetch: servingFetch(new Map([[LATEST_URL, "hang"]])) }));
  const attempt = hanging.time.fireNext();
  await settle();
  const attemptStart = hanging.time.now();
  await hanging.time.fireNext();
  await attempt;
  await settle();
  assert.equal(hanging.time.now() - attemptStart, CATALOG_FEED_TIMING.requestTimeoutMs);
  assert.equal(hanging.feed.diagnostics().counters.timeout, 1);
  assert.equal(hanging.feed.diagnostics().consecutiveFailures, 1);
  await hanging.feed.close();

  const pulls = { declared: 0, streamed: 0, cancelled: false };
  const declared = servingFetch(new Map([[LATEST_URL, () => ({
    status: 200,
    headers: new Headers({ "content-length": String(2 * 1_048_576) }),
    body: new ReadableStream({
      pull(controller) {
        pulls.declared += 1;
        controller.enqueue(new Uint8Array(65_536));
      },
    }),
  })]]));
  const declaredHarness = await started(makeFeed({ fetch: declared }));
  await declaredHarness.time.runNext();
  assert.equal(declaredHarness.feed.diagnostics().counters.tooLarge, 1);
  assert.ok(pulls.declared <= 1, "a declared oversize body is never read");
  await declaredHarness.feed.close();

  let streamedBytes = 0;
  const streamed = servingFetch(new Map([[LATEST_URL, () => new Response(new ReadableStream({
    pull(controller) {
      streamedBytes += 65_536;
      controller.enqueue(new Uint8Array(65_536));
    },
    cancel() { pulls.cancelled = true; },
  }), { status: 200 })]]));
  const streamedHarness = await started(makeFeed({ fetch: streamed }));
  await streamedHarness.time.runNext();
  assert.equal(streamedHarness.feed.diagnostics().counters.tooLarge, 1);
  assert.equal(pulls.cancelled, true);
  assert.ok(streamedBytes <= 1_048_576 + 3 * 65_536, `pulled ${streamedBytes} bytes`);
  assert.equal(streamedHarness.feed.diagnostics().consecutiveFailures, 1);
  await streamedHarness.feed.close();
});

test("every 3xx is refused and Location is never fetched", async () => {
  for (const status of [300, 301, 302, 303, 307, 308]) {
    const fetch = servingFetch(new Map([[LATEST_URL, () => new Response(null, {
      status,
      headers: { location: `${ORIGIN}/catalog/v1/manifest-2.json` },
    })]]));
    const harness = await started(makeFeed({ fetch }));
    await harness.time.runNext();
    assert.equal(fetch.calls.length, 1, `status ${status}`);
    assert.equal(harness.feed.diagnostics().counters.redirectRefused, 1);
    assert.equal(harness.feed.diagnostics().consecutiveFailures, 1);
    await harness.feed.close();
  }
});

test("non-2xx and network errors back off and change nothing", async () => {
  for (const [route, counter] of [
    [() => new Response("{}", { status: 500 }), "httpStatus"],
    [() => new Response("{}", { status: 404 }), "httpStatus"],
    [() => new Response(env(M2), { status: 201 }), "httpStatus"],
    ["network", "networkError"],
    [() => new Response(Uint8Array.from([0xff, 0xfe, 0x00]), { status: 200 }), "bodyInvalid"],
  ]) {
    const storage = heldStorage({ confirmed: env(M2) });
    const before = storage.files.get(MANIFESTS_FILE);
    const harness = await started(makeFeed({ fetch: servingFetch(new Map([[LATEST_URL, route]])), storage }));
    const readsBefore = harness.feed.readContext();
    await harness.time.runNext();
    const diagnostics = harness.feed.diagnostics();
    assert.equal(diagnostics.counters[counter], 1, counter);
    assert.equal(diagnostics.consecutiveFailures, 1);
    assert.equal(diagnostics.lastSuccessAt, null);
    assert.equal(harness.feed.readContext(), readsBefore);
    assert.equal(storage.files.get(MANIFESTS_FILE), before);
    await harness.feed.close();
  }
});

// ---------------------------------------------------------------------------
// 7-8. Verification refusals and versions
// ---------------------------------------------------------------------------

function manualEnvelope({ payloadText, keyId, privateKey, signedText = payloadText }) {
  const signature = signBytes(null, catalogSignedMessage(Buffer.from(signedText, "utf8")), privateKey);
  return JSON.stringify({
    format: CATALOG_ENVELOPE_FORMAT,
    keyId,
    payload: encodeBase64Url(Buffer.from(payloadText, "utf8")),
    signature: encodeBase64Url(signature),
  });
}

test("invalid signature, unknown key, staging key on production, non-canonical bytes, schema-invalid and registry-sha-mismatch are counted; files are untouched", async () => {
  const twoText = canonicalCatalogPayloadText(M2);
  const stagingShaped = generateKeyPairSync("ed25519").privateKey;
  const schemaInvalid = { ...fx.manifestTwo(), unexpectedField: true };
  const shaMismatch = fx.manifestTwo();
  shaMismatch.compat.registrySha256 = "0".repeat(64);
  const cases = [
    [envelopeFromKey(twoText, KEY_A, canonicalCatalogPayloadText(M3)), "signatureInvalid", [KEY_A.trust]],
    [env(M2, KEY_B), "keyUntrusted", [KEY_A.trust]],
    // A staging-channel key id never verifies under production trust.
    [manualEnvelope({ payloadText: twoText, keyId: "catalog-staging-2026a", privateKey: stagingShaped }),
      "keyUntrusted", (await import("@app-usagemonitor/telemetry-contract/catalog-manifest-keys")).catalogTrustedKeys("production")],
    [env(M2).replace("{\"format\"", "{ \"format\""), "envelopeInvalid", [KEY_A.trust]],
    [envelopeFromKey(twoText.replace("{\"", "{ \""), KEY_A), "payloadInvalid", [KEY_A.trust]],
    [envelopeFromKey(canonicalCatalogPayloadText(schemaInvalid), KEY_A), "schemaInvalid", [KEY_A.trust]],
    [envelopeFromKey(canonicalCatalogPayloadText(shaMismatch), KEY_A), "registryShaMismatch", [KEY_A.trust]],
  ];
  for (const [envelope, counter, trust] of cases) {
    const storage = memoryStorage();
    const harness = await started(makeFeed({ fetch: servingFetch(new Map([[LATEST_URL, envelope]])), storage, trust }));
    await harness.time.runNext();
    const diagnostics = harness.feed.diagnostics();
    assert.equal(diagnostics.counters[counter], 1, counter);
    // A refusal is a success for scheduling: retrying sooner cannot help.
    assert.equal(diagnostics.consecutiveFailures, 0, counter);
    assert.equal(storage.files.has(MANIFESTS_FILE), false, counter);
    assert.equal(harness.feed.readContext(), COMPILED_LOCAL_CATALOG_CONTEXT, counter);
    await harness.feed.close();
  }
});

function envelopeFromKey(payloadText, key, signedText = payloadText) {
  return fx.envelopeForPayloadText(payloadText, key, { signedText });
}

test("a newer payload schema counts schemaUnsupported and keeps the context", async () => {
  const newer = { ...fx.manifestTwo(), schemaVersion: "tibotattle-catalog-manifest-v3", version: 3 };
  const storage = heldStorage({ confirmed: env(M2) });
  const before = storage.files.get(MANIFESTS_FILE);
  const harness = await started(makeFeed({
    fetch: servingFetch(new Map([[LATEST_URL, envelopeFromKey(canonicalCatalogPayloadText(newer), KEY_A)]])),
    storage,
  }));
  const reads = harness.feed.readContext();
  assert.equal(reads.manifestVersion, 2);
  await harness.time.runNext();
  assert.equal(harness.feed.diagnostics().counters.schemaUnsupported, 1);
  assert.equal(harness.feed.readContext(), reads);
  assert.equal(storage.files.get(MANIFESTS_FILE), before);
  await harness.feed.close();
});

test("regression, an equal-version conflict and a quarantined digest are refused", async () => {
  const M3b = fx.relabelledSuccessor(M2, { label: "GPT-5.4 conflicting variant" });
  for (const [latest, counter, state] of [
    [env(M2), "versionRegression", undefined],
    [env(M3b), "versionConflict", undefined],
  ]) {
    const storage = heldStorage({ confirmed: env(M3), state });
    const before = storage.files.get(MANIFESTS_FILE);
    const harness = await started(makeFeed({ fetch: servingFetch(new Map([[LATEST_URL, latest]])), storage }));
    await harness.time.runNext();
    assert.equal(harness.feed.diagnostics().counters[counter], 1, counter);
    assert.equal(harness.feed.readContext().manifestDigest, digestOf(M3));
    assert.equal(storage.files.get(MANIFESTS_FILE), before);
    await harness.feed.close();
  }
  const storage = heldStorage({ confirmed: env(M2), state: { quarantined: [{ version: 3, digest: digestOf(X3) }] } });
  const harness = await started(makeFeed({
    fetch: servingFetch(new Map([[LATEST_URL, env(X3)]])), storage, extensions: true,
  }));
  await harness.time.runNext();
  assert.equal(harness.feed.diagnostics().counters.quarantinedSkip, 1);
  assert.equal(harness.feed.diagnostics().candidate, null);
  await harness.feed.close();
});

// ---------------------------------------------------------------------------
// 9. Chain walk
// ---------------------------------------------------------------------------

test("a gap of 3 fetches exactly manifest-<top+1>..manifest-<next-1> then adopts; a broken link refuses everything", async () => {
  const chainRoutes = (overrides = {}) => new Map([
    [LATEST_URL, env(M6)],
    [`${ORIGIN}/catalog/v1/manifest-3.json`, env(M3)],
    [`${ORIGIN}/catalog/v1/manifest-4.json`, env(M4)],
    [`${ORIGIN}/catalog/v1/manifest-5.json`, env(M5)],
    ...Object.entries(overrides),
  ]);
  const fetch = servingFetch(chainRoutes());
  const harness = await started(makeFeed({ fetch, storage: heldStorage({ confirmed: env(M2) }) }));
  await harness.time.runNext();
  assert.deepEqual(fetch.calls.map(({ url }) => url.slice(ORIGIN.length)), [
    "/catalog/v1/latest.json", "/catalog/v1/manifest-3.json", "/catalog/v1/manifest-4.json",
    "/catalog/v1/manifest-5.json",
  ]);
  assert.equal(harness.feed.readContext().manifestVersion, 6);
  assert.equal(harness.feed.readContext().manifestDigest, digestOf(M6));
  assert.equal(harness.feed.diagnostics().counters.adoptedCandidate, 1);
  assert.equal(harness.feed.diagnostics().counters.confirmedEquivalent, 1);
  await harness.feed.close();

  // Broken links: a card's bytes changed, a chain digest that does not match, a version mismatch.
  const cardChanged = fx.relabelledSuccessor(M3);
  cardChanged.priceCards[0].source.name = `${cardChanged.priceCards[0].source.name}-changed`;
  await fx.finalize(cardChanged);
  const forked = fx.relabelledSuccessor(M3, { label: "GPT-5.4 forked link" });
  for (const [overrides, counter] of [
    [{ [`${ORIGIN}/catalog/v1/manifest-4.json`]: env(cardChanged) }, "notAppendOnly"],
    [{ [`${ORIGIN}/catalog/v1/manifest-4.json`]: env(forked) }, "notAppendOnly"],
    [{ [`${ORIGIN}/catalog/v1/manifest-4.json`]: env(M5) }, "chainLinkMismatch"],
  ]) {
    const storage = heldStorage({ confirmed: env(M2) });
    const before = storage.files.get(MANIFESTS_FILE);
    const broken = await started(makeFeed({ fetch: servingFetch(chainRoutes(overrides)), storage }));
    await broken.time.runNext();
    assert.equal(broken.feed.diagnostics().counters[counter], 1, counter);
    assert.equal(broken.feed.readContext().manifestVersion, 2, counter);
    assert.equal(broken.feed.diagnostics().candidate, null, counter);
    assert.equal(storage.files.get(MANIFESTS_FILE), before, counter);
    await broken.feed.close();
  }
});

test("long gaps resume bounded verification without adopting an unproven head", async () => {
  const chain = [M2];
  for (let index = 0; index < CATALOG_FEED_TIMING.maximumChainLinks + 3; index += 1) {
    chain.push(fx.relabelledSuccessor(chain.at(-1)));
  }
  const head = chain.at(-1);
  const routes = new Map(chain.slice(0, -1).map((manifest) => [
    `${ORIGIN}/catalog/v1/manifest-${manifest.version}.json`, env(manifest),
  ]));
  routes.set(LATEST_URL, env(head));
  // Simulate a process loss in the middle of the first attempt, before its
  // 32-link budget. Only the last durable checkpoint is copied to the new
  // process; the interrupted run cannot publish any partial catalog.
  const interruptedRoutes = new Map(routes);
  const interruptedUrl = `${ORIGIN}/catalog/v1/manifest-11.json`;
  interruptedRoutes.set(interruptedUrl, "hang");
  const interruptedFetch = servingFetch(interruptedRoutes);
  let reached;
  const reachedLink = new Promise((resolve) => { reached = resolve; });
  const gatedFetch = (url, init) => {
    if (url === interruptedUrl) reached();
    return interruptedFetch(url, init);
  };
  const interrupted = await started(makeFeed({
    fetch: gatedFetch, storage: heldStorage({ confirmed: env(M2) }),
    releaseAnchor: { version: M2.version, digest: digestOf(M2) },
  }));
  const inFlight = interrupted.time.fireNext();
  await reachedLink;
  const crashFiles = Object.fromEntries(interrupted.storage.files);
  assert.equal(JSON.parse(crashFiles[MANIFESTS_FILE]).schemaVersion, CATALOG_MANIFESTS_CHECKPOINT_SCHEMA_VERSION);
  assert.equal(interrupted.feed.readContext().manifestVersion, M2.version);
  await interrupted.feed.close();
  await inFlight;
  const afterCrashFetch = servingFetch(routes);
  const afterCrash = await started(makeFeed({
    fetch: afterCrashFetch, storage: memoryStorage(crashFiles),
    releaseAnchor: { version: M2.version, digest: digestOf(M2) },
  }));
  await afterCrash.time.runNext();
  assert.equal(afterCrashFetch.calls[0].url, LATEST_URL);
  assert.equal(afterCrashFetch.calls[1].url, interruptedUrl);
  assert.equal(afterCrash.feed.readContext().manifestVersion, head.version);
  await afterCrash.feed.close();

  const fetch = servingFetch(routes);
  const harness = await started(makeFeed({
    fetch, storage: heldStorage({ confirmed: env(M2) }),
    releaseAnchor: { version: M2.version, digest: digestOf(M2) },
  }));
  await harness.time.runNext();
  assert.equal(fetch.calls.length, 1 + CATALOG_FEED_TIMING.maximumChainLinks);
  assert.equal(harness.feed.readContext().manifestVersion, M2.version);
  assert.equal(harness.feed.diagnostics().candidate, null);
  const saved = JSON.parse(harness.storage.files.get(MANIFESTS_FILE));
  assert.equal(saved.schemaVersion, CATALOG_MANIFESTS_CHECKPOINT_SCHEMA_VERSION);
  assert.equal(saved.checkpoint.base.digest, digestOf(M2));
  assert.equal(saved.checkpoint.target.digest, digestOf(head));
  assert.equal(saved.confirmed.payload, JSON.parse(env(M2)).payload);
  assert.equal(saved.candidate, null);
  await harness.feed.close();
  const before = fetch.calls.length;
  const restarted = await started(makeFeed({
    fetch, storage: harness.storage, time: harness.time,
    releaseAnchor: { version: M2.version, digest: digestOf(M2) },
  }));
  await restarted.time.runNext();
  assert.equal(fetch.calls[before].url, LATEST_URL);
  assert.equal(fetch.calls.length - before, 3); // head plus the two remaining intermediate links
  assert.equal(restarted.feed.readContext().manifestVersion, head.version);
  assert.equal(JSON.parse(harness.storage.files.get(MANIFESTS_FILE)).schemaVersion, CATALOG_MANIFESTS_SCHEMA_VERSION);
  await restarted.feed.close();

  // Damaged checkpoint metadata or signatures cannot bypass the base.
  for (const damage of [
    (file) => { file.checkpoint.base.digest = "a".repeat(64); },
    (file) => { file.checkpoint.previous = {}; },
    (file) => { file.checkpoint.previous.signature = "A".repeat(86); },
    (file) => { file.checkpoint.previous = JSON.parse(env(M2)); },
  ]) {
    const file = structuredClone(saved);
    damage(file);
    const storage = memoryStorage({ [MANIFESTS_FILE]: JSON.stringify(file) });
    const damagedFetch = servingFetch(routes);
    const damaged = await started(makeFeed({
      fetch: damagedFetch, storage,
      releaseAnchor: { version: M2.version, digest: digestOf(M2) },
    }));
    assert.equal(damaged.feed.readContext().manifestVersion, M2.version);
    assert.equal(JSON.parse(storage.files.get(MANIFESTS_FILE)).schemaVersion, CATALOG_MANIFESTS_SCHEMA_VERSION);
    await damaged.time.runNext();
    assert.equal(damagedFetch.calls[1].url, `${ORIGIN}/catalog/v1/manifest-3.json`);
    assert.equal(damaged.feed.readContext().manifestVersion, M2.version);
    await damaged.feed.close();
  }

  // A checkpoint signed by a key this binary does not know belongs to
  // potentially newer state. Preserve both files and do not poll.
  const forward = structuredClone(saved);
  forward.checkpoint.previous = JSON.parse(env(chain[32], KEY_B));
  const forwardText = JSON.stringify(forward);
  const forwardStorage = memoryStorage({ [MANIFESTS_FILE]: forwardText });
  const forwardFetch = servingFetch(routes);
  const blocked = await started(makeFeed({
    fetch: forwardFetch, storage: forwardStorage,
    releaseAnchor: { version: M2.version, digest: digestOf(M2) },
  }));
  assert.equal(blocked.feed.diagnostics().state, "read_only");
  assert.equal(blocked.feed.diagnostics().reason, "state_newer");
  await blocked.feed.close();
  assert.equal(forwardFetch.calls.length, 0);
  assert.equal(forwardStorage.files.get(MANIFESTS_FILE), forwardText);

  // An unchanged or invalid head never causes a request for an intermediate.
  for (const headText of [env(M2), "invalid envelope"]) {
    const storage = memoryStorage({ [MANIFESTS_FILE]: JSON.stringify(saved) });
    const headFetch = servingFetch(new Map([[LATEST_URL, headText]]));
    const resumed = await started(makeFeed({
      fetch: headFetch, storage,
      releaseAnchor: { version: M2.version, digest: digestOf(M2) },
    }));
    await resumed.time.runNext();
    assert.deepEqual(headFetch.calls.map(({ url }) => url), [LATEST_URL]);
    assert.equal(resumed.feed.readContext().manifestVersion, M2.version);
    assert.equal(JSON.parse(storage.files.get(MANIFESTS_FILE)).schemaVersion, CATALOG_MANIFESTS_SCHEMA_VERSION);
    await resumed.feed.close();
  }

  // A different signed head cannot inherit progress from the previous target.
  const changedFetch = servingFetch(routes);
  const changed = await started(makeFeed({
    fetch: changedFetch, storage: heldStorage({ confirmed: env(M2) }),
    releaseAnchor: { version: M2.version, digest: digestOf(M2) },
  }));
  await changed.time.runNext();
  const fork = fx.relabelledSuccessor(chain.at(-2), { label: "Changed head" });
  routes.set(LATEST_URL, env(fork));
  const changedAt = changedFetch.calls.length;
  await changed.time.runNext();
  assert.equal(changedFetch.calls.length, changedAt + 1, "a conflicting head is refused without fetching links");
  assert.equal(changed.feed.readContext().manifestVersion, M2.version);
  await changed.time.runNext();
  assert.equal(changedFetch.calls[changedAt + 2].url, `${ORIGIN}/catalog/v1/manifest-3.json`);
  await changed.time.runNext();
  assert.equal(changed.feed.readContext().manifestDigest, digestOf(fork));
  await changed.feed.close();
});

test("first adoption must match the release anchor before following its successors", async () => {
  const anchor = { version: M3.version, digest: digestOf(M3) };
  const fork = fx.relabelledSuccessor(M2, { label: "Forked anchor" });
  for (const [latest, anchorEnvelope, counter] of [
    [env(M2), env(M3), "versionRegression"],
    [env(fork), env(M3), "versionConflict"],
    [env(M4), env(fork), "versionConflict"],
  ]) {
    const fetch = servingFetch(new Map([
      [LATEST_URL, latest],
      [`${ORIGIN}/catalog/v1/manifest-3.json`, anchorEnvelope],
    ]));
    const harness = await started(makeFeed({ fetch, releaseAnchor: anchor }));
    await harness.time.runNext();
    assert.equal(harness.feed.diagnostics().counters[counter], 1);
    assert.equal(harness.feed.readContext(), COMPILED_LOCAL_CATALOG_CONTEXT);
    await harness.feed.close();
  }
  const fetch = servingFetch(new Map([
    [LATEST_URL, env(M4)],
    [`${ORIGIN}/catalog/v1/manifest-3.json`, env(M3)],
  ]));
  const harness = await started(makeFeed({ fetch, releaseAnchor: anchor }));
  await harness.time.runNext();
  assert.equal(harness.feed.readContext().manifestVersion, M4.version);
  await harness.feed.close();
});

test("a signed head this binary cannot use never requests intermediate links", async () => {
  const fetch = servingFetch(new Map([[LATEST_URL, env(X4)]]));
  const harness = await started(makeFeed({ fetch, storage: heldStorage({ confirmed: env(M2) }) }));
  await harness.time.runNext();
  assert.deepEqual(fetch.calls.map(({ url }) => url), [LATEST_URL]);
  assert.equal(harness.feed.diagnostics().counters.extensionsDisabled, 1);
  assert.equal(harness.feed.readContext().manifestVersion, M2.version);
  await harness.feed.close();
});

test("held and bundled manifests below or conflicting with the release anchor cannot become reads", async () => {
  const releaseAnchor = { version: M3.version, digest: digestOf(M3) };
  const fork = fx.relabelledSuccessor(M2, { label: "Conflicting anchor" });
  const adjacentFork = fx.relabelledSuccessor(fork);
  for (const invalid of [M2, fork, adjacentFork]) {
    const storage = heldStorage({ confirmed: env(invalid) });
    const harness = makeFeed({ enabled: false, storage, releaseAnchor, bundled: [env(invalid)] });
    await harness.feed.ready();
    assert.equal(harness.feed.readContext(), COMPILED_LOCAL_CATALOG_CONTEXT);
    assert.equal(harness.feed.diagnostics().counters.heldInvalid, 1);
    assert.equal(harness.feed.diagnostics().counters.bundledInvalid, 1);
    await harness.feed.close();
  }
});

test("an attempt deadline during context construction cannot stage the verified head", async () => {
  let release;
  let entered = false;
  const gate = new Promise((resolve) => { release = resolve; });
  const fetch = servingFetch(new Map([[LATEST_URL, env(M2)]]));
  const harness = await started(makeFeed({
    fetch,
    contextFactory: async (options) => {
      entered = true;
      await gate;
      return createLocalCatalogContext(options);
    },
  }));
  const attempt = harness.time.fireNext();
  await settleUntil(() => entered);
  await harness.time.fireNext(); // attempt deadline
  release();
  await attempt;
  assert.equal(harness.feed.readContext(), COMPILED_LOCAL_CATALOG_CONTEXT);
  assert.equal(harness.feed.diagnostics().counters.timeout, 1);
  assert.equal(harness.feed.diagnostics().counters.adoptedCandidate, 0);
  await harness.feed.close();
});

// ---------------------------------------------------------------------------
// 10. Pending
// ---------------------------------------------------------------------------

test("future activateAt is pending and activated offline; a second future manifest waits", async () => {
  const pending3 = fx.relabelledSuccessor(M2, { activateAt: "2026-10-12T03:00:00Z", label: "GPT-5.4 pending 3" });
  const pending4 = fx.relabelledSuccessor(pending3, { activateAt: "2026-10-12T04:00:00Z", label: "GPT-5.4 pending 4" });
  const fetch = servingFetch(new Map([[LATEST_URL, env(pending3)]]));
  const harness = await started(makeFeed({ fetch, storage: heldStorage({ confirmed: env(M2) }) }));
  await harness.time.runNext();
  let diagnostics = harness.feed.diagnostics();
  assert.equal(diagnostics.counters.adoptedPending, 1);
  assert.deepEqual(diagnostics.pending, { manifestVersion: 3, activateAt: "2026-10-12T03:00:00Z" });
  assert.equal(harness.feed.readContext().manifestVersion, 2);
  // The pending timer fires before the next poll; activation needs no network.
  const callsBefore = fetch.calls.length;
  await harness.time.runNext();
  assert.equal(harness.time.now(), Date.parse("2026-10-12T03:00:00Z"));
  assert.equal(fetch.calls.length, callsBefore);
  diagnostics = harness.feed.diagnostics();
  assert.equal(diagnostics.counters.activatedPending, 1);
  assert.equal(diagnostics.pending, null);
  assert.equal(harness.feed.readContext().manifestVersion, 3);
  await harness.feed.close();

  // A second future manifest waits behind the held pending one.
  const waiting = await started(makeFeed({
    fetch: servingFetch(new Map([[LATEST_URL, env(pending4)]])),
    storage: heldStorage({ confirmed: env(M2), pending: env(pending3) }),
  }));
  await waiting.time.runNext();
  assert.equal(waiting.feed.diagnostics().counters.deferredBehindPending, 1);
  assert.equal(waiting.feed.diagnostics().pending.manifestVersion, 3);
  await waiting.feed.close();

  // Offline at the next load: a due pending slot is activated by ready().
  const offline = makeFeed({
    enabled: false,
    time: fakeTime(Date.parse("2026-10-12T05:00:00Z")),
    storage: heldStorage({ confirmed: env(M2), pending: env(pending3) }),
  });
  await offline.feed.ready();
  assert.equal(offline.feed.diagnostics().counters.activatedPending, 1);
  assert.equal(offline.feed.readContext().manifestVersion, 3);
  assert.equal(offline.fetch.calls.length, 0);
  await offline.feed.close();
});

// ---------------------------------------------------------------------------
// 11-12. Run pinning and commit
// ---------------------------------------------------------------------------

test("an attempt or activation due during an open run waits until run end", async () => {
  const fetch = servingFetch(new Map([[LATEST_URL, env(X3)]]));
  const harness = await started(makeFeed({
    fetch, extensions: true, storage: heldStorage({ confirmed: env(M2), candidate: env(X3) }),
  }));
  const run = await harness.feed.beginRun();
  assert.equal(run.context.manifestVersion, 3);
  assert.equal(run.readContext.manifestVersion, 2);
  assert.deepEqual(storedState(harness.storage).candidateRun, { digest: digestOf(X3), strikes: 0, open: true });
  await harness.time.runNext();
  assert.equal(fetch.calls.length, 0);
  assert.equal(harness.feed.diagnostics().counters.deferredDuringRun, 1);
  assert.equal(harness.feed.diagnostics().state, "waiting");
  await run.end({ outcome: "committed" });
  await settle();
  await harness.time.runNext();
  assert.equal(fetch.calls.length, 1);
  assert.equal(harness.feed.diagnostics().counters.unchanged, 1);
  await harness.feed.close();

  // A pending activation due during a run also waits for the run to end.
  const pending4 = fx.relabelledSuccessor(X3, { activateAt: "2026-10-12T01:00:00Z" });
  const activation = await started(makeFeed({
    enabled: true,
    fetch: servingFetch(new Map([[LATEST_URL, env(pending4)]])),
    extensions: true,
    storage: heldStorage({ confirmed: env(M2), candidate: env(X3), pending: env(pending4) }),
  }));
  const pinned = await activation.feed.beginRun();
  await activation.time.runNext(); // the startup poll: deferred
  await activation.time.runNext(); // the pending activation: deferred
  assert.equal(activation.feed.diagnostics().counters.deferredDuringRun, 2);
  assert.equal(activation.feed.diagnostics().pending.manifestVersion, 4);
  await pinned.end({ outcome: "deferred" });
  await settle();
  assert.equal(activation.feed.diagnostics().counters.activatedPending, 1);
  assert.equal(activation.feed.diagnostics().candidate.manifestVersion, 4);
  assert.equal(activation.feed.readContext().manifestVersion, 2);
  await activation.feed.close();
});

test("a run that opens while a poll is in flight defers the adoption, which the next attempt retries", async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const routes = new Map([[LATEST_URL, async () => {
    await gate;
    return okResponse(env(X4));
  }]]);
  const fetch = servingFetch(routes);
  const harness = await started(makeFeed({
    fetch, extensions: true, storage: heldStorage({ confirmed: env(M2), candidate: env(X3) }),
  }));
  const attempt = harness.time.fireNext();
  await settle();
  assert.equal(fetch.calls.length, 1);
  assert.equal(harness.feed.diagnostics().state, "checking");
  const run = await harness.feed.beginRun();
  release();
  await attempt;
  await settle();
  assert.equal(harness.feed.diagnostics().counters.deferredDuringRun, 1);
  assert.equal(harness.feed.diagnostics().counters.adoptedCandidate, 0);
  assert.deepEqual(harness.feed.diagnostics().candidate, { manifestVersion: 3, manifestDigest: digestOf(X3) });
  // The run commits its own candidate; the deferred attempt then adopts the newer manifest.
  assert.equal(run.observeCacheIdentity(fx.manifestCacheStamp(X3)), true);
  await run.end({ outcome: "committed" });
  await settle();
  routes.set(LATEST_URL, env(X4));
  await harness.time.runNext();
  assert.deepEqual(harness.feed.diagnostics().candidate, { manifestVersion: 4, manifestDigest: digestOf(X4) });
  assert.equal(harness.feed.readContext().manifestVersion, 3);
  await harness.feed.close();
});

test("a stale run (>6h) stops deferring and cannot commit a superseded candidate", async () => {
  const fetch = servingFetch(new Map([[LATEST_URL, env(X4)]]));
  const harness = await started(makeFeed({
    fetch, extensions: true, storage: heldStorage({ confirmed: env(M2), candidate: env(X3) }),
  }));
  const stale = await harness.feed.beginRun();
  harness.time.jump(CATALOG_FEED_TIMING.staleRunMs + MINUTE);
  await harness.time.runNext();
  assert.equal(fetch.calls.length, 1);
  assert.equal(harness.feed.diagnostics().counters.adoptedCandidate, 1);
  assert.equal(harness.feed.diagnostics().candidate.manifestVersion, 4);
  assert.equal(stale.observeCacheIdentity(fx.manifestCacheStamp(X3)), false);
  assert.equal(harness.feed.readContext().manifestVersion, 2);
  await stale.end({ outcome: "committed" });
  await harness.feed.close();
});

/**
 * After a successful poll exactly the next attempt is armed, on the normal
 * schedule (random() is 0: last success + 6h - 30m), and every one polls.
 */
function assertPollingContinues(harness, fetch, { polls = 3 } = {}) {
  return (async () => {
    for (let poll = 0; poll < polls; poll += 1) {
      const armed = harness.time.armed();
      const diagnostics = harness.feed.diagnostics();
      assert.equal(armed.length, 1, "exactly the next attempt is armed");
      assert.ok(armed[0] > harness.time.now(), "the next attempt is in the future");
      assert.equal(armed[0], Date.parse(diagnostics.lastSuccessAt)
        + CATALOG_FEED_TIMING.intervalMs - CATALOG_FEED_TIMING.intervalJitterMs, "the normal schedule, not a retry");
      assert.equal(diagnostics.state, "idle");
      assert.equal(diagnostics.nextAttemptAt, iso(armed[0]));
      const before = fetch.calls.length;
      await harness.time.runNext();
      assert.equal(fetch.calls.length, before + 1, "every scheduled attempt polls");
    }
  })();
}

test("an attempt deferred behind a run that never ends polls at the stale instant and then keeps its normal schedule", async () => {
  const routes = new Map([[LATEST_URL, env(X3)]]);
  const fetch = servingFetch(routes);
  const harness = await started(makeFeed({
    fetch, extensions: true, storage: heldStorage({ confirmed: env(M2), candidate: env(X3) }),
  }));
  const hung = await harness.feed.beginRun(); // never ends (a hung child or a lost promise)
  assert.equal(hung.context.manifestVersion, 3);
  await harness.time.runNext(); // the startup attempt is deferred behind the run
  assert.equal(fetch.calls.length, 0);
  assert.equal(harness.feed.diagnostics().state, "waiting");
  assert.deepEqual(harness.time.armed(), [START_MS + CATALOG_FEED_TIMING.staleRunMs]);
  routes.set(LATEST_URL, env(X4));
  await harness.time.runNext(); // the stale recheck: the run defers nothing any more
  assert.equal(harness.time.now(), START_MS + CATALOG_FEED_TIMING.staleRunMs);
  assert.equal(fetch.calls.length, 1);
  assert.deepEqual(harness.feed.diagnostics().candidate, { manifestVersion: 4, manifestDigest: digestOf(X4) });
  assert.equal(harness.feed.diagnostics().counters.deferredDuringRun, 1);
  await assertPollingContinues(harness, fetch);
  assert.equal(harness.feed.diagnostics().counters.deferredDuringRun, 1);
  await harness.feed.close();
});

test("a run that confirms through observeCacheIdentity and never ends does not stop polling, however many pinned runs follow", async () => {
  const routes = new Map([[LATEST_URL, env(X3)]]);
  const fetch = servingFetch(routes);
  const harness = await started(makeFeed({
    fetch, extensions: true, storage: heldStorage({ confirmed: env(M2), candidate: env(X3) }),
  }));
  const confirming = await harness.feed.beginRun();
  assert.equal(confirming.observeCacheIdentity(fx.manifestCacheStamp(X3)), true);
  await settle();
  assert.equal(harness.feed.diagnostics().candidate, null);
  assert.equal(harness.feed.readContext().manifestVersion, 3);
  await harness.time.runNext(); // deferred: the confirming run is still open
  assert.equal(fetch.calls.length, 0);
  assert.equal(harness.feed.diagnostics().state, "waiting");
  for (let index = 0; index < 20; index += 1) {
    const pinned = await harness.feed.beginRun();
    assert.equal(pinned.context.manifestVersion, 3);
    await pinned.end({ outcome: "not_attempted" });
  }
  routes.set(LATEST_URL, env(X4));
  await harness.time.runNext(); // the confirming run turned stale
  assert.equal(fetch.calls.length, 1);
  assert.deepEqual(harness.feed.diagnostics().candidate, { manifestVersion: 4, manifestDigest: digestOf(X4) });
  await assertPollingContinues(harness, fetch);
  await harness.feed.close();
});

test("a stale run beside a fresh run defers to the fresh run's stale instant, never in a zero-delay loop", async () => {
  const pending4 = fx.relabelledSuccessor(X3, { activateAt: "2026-10-12T08:00:00Z" });
  const fetch = servingFetch(new Map([[LATEST_URL, env(pending4)]]));
  const harness = await started(makeFeed({
    fetch,
    extensions: true,
    storage: heldStorage({ confirmed: env(M2), candidate: env(X3), pending: env(pending4) }),
  }));
  await harness.feed.beginRun(); // lost: never ends
  harness.time.jump(7 * HOUR); // the lost run is stale; the startup attempt is overdue
  const fresh = await harness.feed.beginRun();
  const freshStaleAt = harness.time.now() + CATALOG_FEED_TIMING.staleRunMs;
  const writesBefore = harness.storage.log.length;

  await harness.time.runNext(); // the overdue startup attempt: deferred behind the fresh run only
  assert.equal(harness.time.now(), START_MS + 7 * HOUR, "no fake time passed");
  assert.equal(fetch.calls.length, 0);
  assert.ok(harness.time.armed().every((at) => at > harness.time.now()), "nothing is armed at or before now");
  assert.ok(harness.time.armed().includes(freshStaleAt));
  await harness.time.runNext(); // the pending activation at 08:00: deferred behind the fresh run too
  assert.equal(harness.time.now(), Date.parse("2026-10-12T08:00:00Z"));
  assert.deepEqual(harness.time.armed(), [freshStaleAt, freshStaleAt]);
  assert.equal(harness.feed.diagnostics().counters.deferredDuringRun, 2);
  assert.equal(harness.feed.diagnostics().counters.activatedPending, 0);
  assert.equal(harness.feed.diagnostics().state, "waiting");
  assert.ok(harness.storage.log.length - writesBefore <= 2, "one state write per deferral, no write loop");

  await harness.time.runNext(); // the fresh run turned stale too: the attempt runs
  await harness.time.runNext(); // and the activation
  assert.equal(harness.time.now(), freshStaleAt);
  assert.equal(fetch.calls.length, 1);
  assert.equal(harness.feed.diagnostics().counters.unchanged, 1);
  assert.equal(harness.feed.diagnostics().counters.activatedPending, 1);
  assert.deepEqual(harness.feed.diagnostics().candidate, { manifestVersion: 4, manifestDigest: digestOf(pending4) });
  assert.equal(harness.feed.diagnostics().counters.deferredDuringRun, 2);
  await assertPollingContinues(harness, fetch);
  await fresh.end({ outcome: "committed" });
  await harness.feed.close();
});

test("an adoption that supersedes a deferred pending activation leaves nothing waiting", async () => {
  const pending4 = fx.relabelledSuccessor(X3, { activateAt: "2026-10-12T01:00:00Z" });
  const next5 = fx.relabelledSuccessor(pending4);
  const routes = new Map([[LATEST_URL, env(pending4)]]);
  const fetch = servingFetch(routes);
  const harness = await started(makeFeed({
    fetch,
    extensions: true,
    storage: heldStorage({ confirmed: env(M2), candidate: env(X3), pending: env(pending4) }),
  }));
  await harness.feed.beginRun(); // never ends
  await harness.time.runNext(); // the startup attempt: deferred
  await harness.time.runNext(); // the pending activation at 01:00: deferred
  assert.equal(harness.feed.diagnostics().counters.deferredDuringRun, 2);
  assert.equal(harness.feed.diagnostics().state, "waiting");
  routes.set(LATEST_URL, env(next5));
  await harness.time.runNext(); // the run turned stale: the attempt adopts 5, which supersedes pending 4
  assert.equal(harness.time.now(), START_MS + CATALOG_FEED_TIMING.staleRunMs);
  assert.deepEqual(harness.feed.diagnostics().candidate, { manifestVersion: 5, manifestDigest: digestOf(next5) });
  assert.equal(harness.feed.diagnostics().pending, null);
  assert.equal(harness.feed.diagnostics().counters.activatedPending, 0);
  await assertPollingContinues(harness, fetch);
  await harness.feed.close();
});

test("a pending activation queued behind a run that is opening defers until that run ends", async () => {
  const pending4 = fx.relabelledSuccessor(X3, { activateAt: "2026-10-12T01:00:00Z" });
  const storage = heldStorage({ confirmed: env(M2), candidate: env(X3), pending: env(pending4) });
  const harness = await started(makeFeed({
    fetch: servingFetch(new Map([[LATEST_URL, env(pending4)]])),
    extensions: true,
    storage,
  }));
  await harness.time.runNext(); // the startup attempt: unchanged
  assert.equal(harness.feed.diagnostics().counters.unchanged, 1);
  // Hold the run's breadcrumb write so the run registers only after the activation is queued.
  let release;
  let reached = false;
  const gate = new Promise((resolve) => { release = resolve; });
  const write = storage.writeSettingsText;
  storage.writeSettingsText = async (args) => {
    if (args.settingsFile === STATE_FILE && args.text.includes("\"open\":true")) {
      reached = true;
      await gate;
    }
    return write(args);
  };
  const opening = harness.feed.beginRun();
  await settleUntil(() => reached);
  const activation = harness.time.fireNext(); // the pending timer at 01:00
  assert.equal(harness.time.now(), Date.parse("2026-10-12T01:00:00Z"));
  release();
  const run = await opening;
  await activation;
  await settle();
  assert.equal(run.context.manifestVersion, 3);
  assert.equal(harness.feed.diagnostics().counters.activatedPending, 0);
  assert.equal(harness.feed.diagnostics().counters.deferredDuringRun, 1);
  assert.equal(harness.feed.diagnostics().state, "waiting");
  assert.ok(harness.time.armed().includes(harness.time.now() + CATALOG_FEED_TIMING.staleRunMs));
  await run.end({ outcome: "committed" });
  await settle();
  assert.equal(harness.feed.diagnostics().counters.activatedPending, 1);
  assert.equal(harness.feed.diagnostics().candidate.manifestVersion, 4);
  assert.equal(harness.feed.diagnostics().state, "idle");
  await harness.feed.close();
});

test("a stale recheck that fires while the deferring attempt is still in flight is re-armed when it settles", async () => {
  let releaseFetch;
  const fetchGate = new Promise((resolve) => { releaseFetch = resolve; });
  const routes = new Map([[LATEST_URL, async () => {
    await fetchGate;
    return okResponse(env(X4));
  }]]);
  const fetch = servingFetch(routes);
  const storage = heldStorage({ confirmed: env(M2), candidate: env(X3) });
  const harness = await started(makeFeed({ fetch, extensions: true, storage }));
  const attempt = harness.time.fireNext(); // the startup attempt: GET in flight
  await settle();
  assert.equal(fetch.calls.length, 1);
  const run = await harness.feed.beginRun(); // opens mid-flight and never ends
  // Hold the deferral's state write so the attempt is still in flight when the recheck fires.
  let releaseWrite;
  const writeGate = new Promise((resolve) => { releaseWrite = resolve; });
  const write = storage.writeSettingsText;
  let held = false;
  storage.writeSettingsText = async (args) => {
    if (!held && args.settingsFile === STATE_FILE && args.text.includes("\"deferredDuringRun\":1")) {
      held = true;
      await writeGate;
    }
    return write(args);
  };
  releaseFetch();
  await settleUntil(() => held);
  assert.equal(harness.feed.diagnostics().counters.deferredDuringRun, 1);
  await harness.time.runNext(); // the attempt deadline (the GET already finished)
  await harness.time.runNext(); // the stale recheck, skipped: the attempt is still in flight
  assert.equal(harness.time.now(), STARTUP_ATTEMPT_MS + CATALOG_FEED_TIMING.staleRunMs);
  assert.deepEqual(harness.time.armed(), []);
  releaseWrite();
  await attempt;
  await settle();
  assert.equal(harness.time.armed().length, 1, "the deferred attempt is re-armed");
  assert.equal(harness.feed.diagnostics().state, "idle");
  routes.set(LATEST_URL, env(X4));
  await harness.time.runNext();
  assert.equal(fetch.calls.length, 2);
  assert.deepEqual(harness.feed.diagnostics().candidate, { manifestVersion: 4, manifestDigest: digestOf(X4) });
  await assertPollingContinues(harness, fetch);
  assert.equal(run.observeCacheIdentity(fx.manifestCacheStamp(X3)), false);
  await harness.feed.close();
});

test("adoption stages a candidate; readContext is unchanged until observeCacheIdentity; a matching stamp confirms synchronously", async () => {
  let changes = 0;
  const fetch = servingFetch(new Map([[LATEST_URL, env(X3)]]));
  const harness = await started(makeFeed({
    fetch, extensions: true, storage: heldStorage({ confirmed: env(M2) }), onReadContextChange: () => { changes += 1; },
  }));
  const changesAfterLoad = changes;
  await harness.time.runNext();
  assert.equal(harness.feed.diagnostics().candidate.manifestVersion, 3);
  assert.equal(harness.feed.readContext().manifestVersion, 2);
  const run = await harness.feed.beginRun();
  assert.equal(run.context.equivalence, "manifest");
  assert.equal(run.observeCacheIdentity(fx.compiledCacheStamp()), false);
  assert.equal(run.observeCacheIdentity({ ...fx.manifestCacheStamp(X3), priceCatalogManifest: { version: 3, digest: "b".repeat(64) } }), false);
  assert.equal(harness.feed.readContext().manifestVersion, 2);
  assert.equal(run.observeCacheIdentity(fx.manifestCacheStamp(X3)), true);
  // Synchronous: reads moved before any await.
  assert.equal(harness.feed.readContext().manifestVersion, 3);
  assert.equal(harness.feed.readContext().identityKey, `manifest:3:${digestOf(X3)}`);
  assert.equal(changes, changesAfterLoad + 1);
  // Idempotent with the post-write hook.
  assert.equal(run.observeCacheIdentity(fx.manifestCacheStamp(X3)), true);
  assert.equal(changes, changesAfterLoad + 1);
  await run.end({ outcome: "committed" });
  await settle();
  assert.deepEqual(storedManifests(harness.storage), {
    confirmed: env(X3), candidate: null, pending: null,
  });
  assert.equal(storedState(harness.storage).candidateRun, null);
  assert.equal(harness.feed.diagnostics().counters.confirmed, 1);
  await harness.feed.close();
});

// ---------------------------------------------------------------------------
// 13-16. Equivalent fast path, self-heal, persistence, held re-verification
// ---------------------------------------------------------------------------

test("a compiled_equivalent candidate over compiled is confirmed without any run", async () => {
  const bundled = makeFeed({ enabled: false, bundled: [env(M2)] });
  await bundled.feed.ready();
  assert.equal(bundled.feed.readContext().manifestVersion, 2);
  assert.equal(bundled.feed.readContext().source, "bundled");
  assert.equal(bundled.feed.readContext().identityKey, COMPILED_LOCAL_CATALOG_CONTEXT.identityKey);
  assert.deepEqual(bundled.feed.readContext().equivalentManifestStamps, [{ version: 2, digest: fx.MANIFEST_2_DIGEST }]);
  assert.equal(bundled.feed.diagnostics().counters.confirmedEquivalent, 1);
  assert.equal(bundled.feed.diagnostics().candidate, null);
  assert.deepEqual(storedManifests(bundled.storage), { confirmed: env(M2), candidate: null, pending: null });
  await bundled.feed.close();
});

test("a crash after the cache write and before the state write is confirmed on load from the stored stamp", async () => {
  const crumb = { digest: digestOf(X3), strikes: 0, open: true };
  const healed = makeFeed({
    enabled: false,
    extensions: true,
    storage: heldStorage({ confirmed: env(M2), candidate: env(X3), state: { candidateRun: crumb } }),
    readStoredCacheIdentity: async () => fx.manifestCacheStamp(X3),
  });
  await healed.feed.ready();
  assert.equal(healed.feed.readContext().manifestVersion, 3);
  const counters = healed.feed.diagnostics().counters;
  assert.equal(counters.confirmedOnLoad, 1);
  assert.equal(counters.abnormalExit, 0);
  assert.deepEqual(storedManifests(healed.storage), { confirmed: env(X3), candidate: null, pending: null });
  assert.equal(storedState(healed.storage).candidateRun, null);
  await healed.feed.close();

  // A stored compiled cache does not confirm; the open breadcrumb is a strike.
  const struck = makeFeed({
    enabled: false,
    extensions: true,
    storage: heldStorage({ confirmed: env(M2), candidate: env(X3), state: { candidateRun: crumb } }),
    readStoredCacheIdentity: async () => fx.compiledCacheStamp(),
  });
  await struck.feed.ready();
  assert.equal(struck.feed.readContext().manifestVersion, 2);
  assert.equal(struck.feed.diagnostics().counters.abnormalExit, 1);
  assert.deepEqual(storedState(struck.storage).candidateRun, { digest: digestOf(X3), strikes: 1, open: false });
  await struck.feed.close();
});

test("order is manifests then state; storage that throws after the first write reloads consistently", async () => {
  const fetch = servingFetch(new Map([[LATEST_URL, env(X3)]]));
  const ordered = await started(makeFeed({ fetch, extensions: true, storage: heldStorage({ confirmed: env(M2) }) }));
  ordered.storage.log.length = 0;
  await ordered.time.runNext();
  // Floor write, then the adoption: manifests first, then state.
  assert.deepEqual(ordered.storage.log, [STATE_FILE, MANIFESTS_FILE, STATE_FILE]);
  await ordered.feed.close();

  const storage = heldStorage({ confirmed: env(M2) });
  let manifestsWritten = false;
  storage.failWritesWhen((file) => {
    if (file === MANIFESTS_FILE) {
      manifestsWritten = true;
      return false;
    }
    return manifestsWritten;
  });
  const failing = await started(makeFeed({ fetch, extensions: true, storage }));
  await failing.time.runNext();
  assert.ok(failing.feed.diagnostics().counters.persistFailed >= 1);
  await failing.feed.close();
  storage.failWritesWhen(null);
  const reloaded = makeFeed({ enabled: false, extensions: true, storage });
  await reloaded.feed.ready();
  assert.equal(reloaded.feed.diagnostics().candidate.manifestVersion, 3);
  assert.equal(reloaded.feed.readContext().manifestVersion, 2);
  await reloaded.feed.close();

  // A failed manifests write leaves the adoption out of memory too.
  const refusedStorage = heldStorage({ confirmed: env(M2) });
  refusedStorage.failWritesWhen((file) => file === MANIFESTS_FILE);
  const refused = await started(makeFeed({ fetch, extensions: true, storage: refusedStorage }));
  await refused.time.runNext();
  assert.equal(refused.feed.diagnostics().candidate, null);
  assert.equal(refused.feed.diagnostics().consecutiveFailures, 1);
  await refused.feed.close();
});

test("load re-verifies held envelopes; tampered or wrongly signed slots are dropped (heldInvalid)", async () => {
  const tampered = envelopeFromKey(canonicalCatalogPayloadText(M3), KEY_A, canonicalCatalogPayloadText(M4));
  const futureFormat = JSON.stringify({ ...JSON.parse(env(M4)), format: "catalog-envelope-v9" });
  const storage = heldStorage({ confirmed: env(M2), candidate: tampered, pending: futureFormat });
  const harness = makeFeed({ enabled: false, storage });
  await harness.feed.ready();
  assert.equal(harness.feed.diagnostics().counters.heldInvalid, 2);
  assert.equal(harness.feed.diagnostics().state, "disabled");
  assert.deepEqual(storedManifests(storage), { confirmed: env(M2), candidate: null, pending: null });
  assert.equal(harness.feed.readContext().manifestVersion, 2);
  await harness.feed.close();
});

// ---------------------------------------------------------------------------
// 17-18. Older binary meets newer state: read-only
// ---------------------------------------------------------------------------

test("held state that is newer makes the feed read_only: both files byte-identical, no fetch, no staging, beginRun pinned", async () => {
  const newerSchema = { ...fx.manifestTwo(), schemaVersion: "tibotattle-catalog-manifest-v3", version: 3 };
  const retracted = await fx.retractedCompiledCardSuccessor(M2);
  const cases = [
    ["unknown manifests-file schema", {
      [MANIFESTS_FILE]: manifestsText({ confirmed: env(M2), schemaVersion: "local-catalog-manifests-v3" }),
    }],
    ["newer payload schema", {
      [MANIFESTS_FILE]: manifestsText({ confirmed: env(M2), candidate: envelopeFromKey(canonicalCatalogPayloadText(newerSchema), KEY_A) }),
    }],
    ["unknown key", { [MANIFESTS_FILE]: manifestsText({ confirmed: env(M2), candidate: env(M3, KEY_B) }) }],
    ["extensions disabled", { [MANIFESTS_FILE]: manifestsText({ confirmed: env(X3) }) }],
    ["newer compiled_cards_changed", { [MANIFESTS_FILE]: manifestsText({ confirmed: env(M2), candidate: env(retracted) }) }],
  ];
  for (const [label, files] of cases) {
    files[STATE_FILE] = stateText({
      lastSuccessAt: iso(START_MS - 7 * HOUR),
      candidateRun: { digest: "c".repeat(64), strikes: 2, open: true },
    });
    const storage = memoryStorage(files);
    const before = new Map(storage.files);
    const fetch = servingFetch(new Map([[LATEST_URL, env(M4)]]));
    const harness = await started(makeFeed({ fetch, storage, bundled: [env(M2)] }));
    const diagnostics = harness.feed.diagnostics();
    assert.equal(diagnostics.state, "read_only", label);
    assert.equal(diagnostics.reason, "state_newer", label);
    assert.deepEqual(harness.time.armed(), [], label);
    const run = await harness.feed.beginRun();
    assert.equal(run.context, harness.feed.readContext(), label);
    assert.equal(run.observeCacheIdentity(fx.compiledCacheStamp()), false, label);
    await run.end({ outcome: "failed" });
    harness.time.jump(48 * HOUR);
    await settle();
    await harness.feed.close();
    assert.equal(fetch.calls.length, 0, label);
    assert.deepEqual(storage.log, [], label);
    assert.deepEqual(storage.files, before, label);
    // Reads use the confirmed slot when it is usable here, else the bundled baseline, else compiled.
    assert.equal(harness.feed.readContext().manifestVersion, 2, label);
  }
});

test("an unknown state-file schemaVersion is read_only; an unreadable file is read_only (state_unavailable)", async () => {
  const storage = memoryStorage({
    [MANIFESTS_FILE]: manifestsText({ confirmed: env(M2), candidate: env(M3) }),
    [STATE_FILE]: JSON.stringify({ schemaVersion: "local-catalog-feed-state-v2", anything: true }),
  });
  const before = new Map(storage.files);
  const fetch = servingFetch(new Map([[LATEST_URL, env(M4)]]));
  const harness = await started(makeFeed({ fetch, storage }));
  assert.equal(harness.feed.diagnostics().state, "read_only");
  assert.equal(harness.feed.diagnostics().reason, "state_newer");
  // The confirmed slot is still usable for reads; the candidate is never staged further.
  assert.equal(harness.feed.readContext().manifestVersion, 2);
  await harness.feed.close();
  assert.deepEqual(storage.files, before);
  assert.equal(fetch.calls.length, 0);

  const unreadable = memoryStorage({ [MANIFESTS_FILE]: manifestsText({ confirmed: env(M2) }) });
  unreadable.failReadsWhen((file) => file === STATE_FILE);
  const blocked = await started(makeFeed({ storage: unreadable }));
  assert.equal(blocked.feed.diagnostics().state, "read_only");
  assert.equal(blocked.feed.diagnostics().reason, "state_unavailable");
  await blocked.feed.close();
  assert.deepEqual(unreadable.log, []);

  // A malformed file with the known schema is treated as absent (and overwritten later).
  const malformed = memoryStorage({ [STATE_FILE]: JSON.stringify({ schemaVersion: CATALOG_FEED_STATE_SCHEMA_VERSION, counters: 7 }) });
  const fresh = await started(makeFeed({ storage: malformed, fetch: servingFetch(new Map([[LATEST_URL, env(M2)]])) }));
  assert.equal(fresh.feed.diagnostics().state, "idle");
  await fresh.time.runNext();
  assert.equal(storedState(malformed).counters.attempts, 1);
  await fresh.feed.close();
});

// ---------------------------------------------------------------------------
// 19. Bundled
// ---------------------------------------------------------------------------

test("a bundled envelope newer than confirmed is staged as candidate (reads unchanged); an equal-version digest conflict prefers bundled", async () => {
  const staged = makeFeed({
    enabled: false, extensions: true, bundled: [env(M2), env(X3)], storage: heldStorage({ confirmed: env(M2) }),
  });
  await staged.feed.ready();
  assert.equal(staged.feed.readContext().manifestVersion, 2);
  assert.deepEqual(staged.feed.diagnostics().candidate, { manifestVersion: 3, manifestDigest: digestOf(X3) });
  assert.deepEqual(storedManifests(staged.storage), { confirmed: env(M2), candidate: env(X3), pending: null });
  const run = await staged.feed.beginRun();
  assert.equal(run.context.source, "bundled");
  await run.end({ outcome: "not_attempted" });
  await staged.feed.close();

  const variantA = fx.relabelledSuccessor(M2, { label: "GPT-5.4 variant A" });
  const variantB = fx.relabelledSuccessor(M2, { label: "GPT-5.4 variant B" });
  const conflict = makeFeed({ enabled: false, bundled: [env(variantB)], storage: heldStorage({ confirmed: env(variantA) }) });
  await conflict.feed.ready();
  assert.equal(conflict.feed.diagnostics().counters.versionConflict, 1);
  assert.equal(conflict.feed.readContext().manifestDigest, digestOf(variantB));
  assert.equal(conflict.feed.readContext().source, "bundled");
  assert.deepEqual(storedManifests(conflict.storage), { confirmed: env(variantB), candidate: null, pending: null });
  await conflict.feed.close();

  // Bundled entries that fail verification or are out of order are not used.
  const invalid = makeFeed({ enabled: false, bundled: [env(M3), env(M2), env(M4, KEY_B)] });
  await invalid.feed.ready();
  assert.equal(invalid.feed.diagnostics().counters.bundledInvalid, 2);
  await invalid.feed.close();
});

// ---------------------------------------------------------------------------
// 20-21. Quarantine and clean exits
// ---------------------------------------------------------------------------

test("three strikes (open at load, failed runs) quarantine; reads stay confirmed; the digest is skipped on refetch; a newer version is still adopted", async () => {
  const storage = heldStorage({ confirmed: env(M2), candidate: env(X3) });
  const crashed = makeFeed({ enabled: false, extensions: true, storage });
  await crashed.feed.ready();
  await crashed.feed.beginRun(); // the process dies with the run open (no end, no close)

  const routes = new Map([
    [LATEST_URL, env(X3)],
    [`${ORIGIN}/catalog/v1/manifest-3.json`, env(X3)],
  ]);
  const fetch = servingFetch(routes);
  const harness = await started(makeFeed({ fetch, extensions: true, storage }));
  let counters = harness.feed.diagnostics().counters;
  assert.equal(counters.abnormalExit, 1);
  for (let strike = 2; strike <= 3; strike += 1) {
    const run = await harness.feed.beginRun();
    assert.equal(run.context.manifestVersion, 3);
    await run.end({ outcome: "failed" });
  }
  counters = harness.feed.diagnostics().counters;
  assert.equal(counters.runFailed, 2);
  assert.equal(counters.quarantined, 1);
  assert.equal(harness.feed.diagnostics().candidate, null);
  assert.equal(harness.feed.readContext().manifestVersion, 2);
  assert.deepEqual(storedState(storage).quarantined, [{ version: 3, digest: digestOf(X3) }]);
  const next = await harness.feed.beginRun();
  assert.equal(next.context.manifestVersion, 2, "the next run uses confirmed");
  await next.end({ outcome: "not_attempted" });

  await harness.time.runNext();
  assert.equal(harness.feed.diagnostics().counters.quarantinedSkip, 1);
  assert.equal(harness.feed.diagnostics().candidate, null);

  routes.set(LATEST_URL, env(X4));
  await harness.time.runNext();
  assert.deepEqual(fetch.calls.slice(-2).map(({ url }) => url.slice(ORIGIN.length)),
    ["/catalog/v1/latest.json", "/catalog/v1/manifest-3.json"]);
  assert.deepEqual(harness.feed.diagnostics().candidate, { manifestVersion: 4, manifestDigest: digestOf(X4) });
  await harness.feed.close();
});

test("deferred and aborted runs are not strikes", async () => {
  const storage = heldStorage({ confirmed: env(M2), candidate: env(X3) });
  const harness = makeFeed({ enabled: false, extensions: true, storage });
  await harness.feed.ready();
  for (const outcome of ["deferred", "aborted", "not_attempted", "committed"]) {
    const run = await harness.feed.beginRun();
    await run.end({ outcome });
  }
  await assert.rejects((await harness.feed.beginRun()).end({ outcome: "crashed" }), TypeError);
  await harness.feed.close();
  assert.deepEqual(storedState(storage).candidateRun, { digest: digestOf(X3), strikes: 0, open: false });
  assert.equal(harness.feed.diagnostics().counters.runFailed, 0);
  assert.equal(harness.feed.diagnostics().counters.quarantined, 0);
});

test("close and the watchdog beforeExit hook clear open without a strike", async () => {
  const storage = heldStorage({ confirmed: env(M2), candidate: env(X3) });
  const first = makeFeed({ enabled: false, extensions: true, storage });
  await first.feed.ready();
  const run = await first.feed.beginRun();
  assert.equal(storedState(storage).candidateRun.open, true);
  // The companion's parent-death hook calls exactly this close (apps/local/catalog-route.test.mjs).
  await first.feed.close();
  assert.deepEqual(storedState(storage).candidateRun, { digest: digestOf(X3), strikes: 0, open: false });
  // After close a late run end is a no-op and a new run is pinned.
  await run.end({ outcome: "failed" });
  assert.deepEqual(storedState(storage).candidateRun, { digest: digestOf(X3), strikes: 0, open: false });
  assert.equal((await first.feed.beginRun()).context.manifestVersion, 2);
  const second = makeFeed({ enabled: false, extensions: true, storage });
  await second.feed.ready();
  assert.equal(second.feed.diagnostics().counters.abnormalExit, 0);
  assert.equal(second.feed.diagnostics().candidate.manifestVersion, 3);
  await second.feed.close();
});

test("a clean close that lands during a run's breadcrumb write leaves no open breadcrumb and no strike", async () => {
  const storage = heldStorage({ confirmed: env(M2), candidate: env(X3) });
  const write = storage.writeSettingsText;
  for (let quit = 1; quit <= 3; quit += 1) {
    // The open breadcrumb reaches disk, but its write completes only after close() was requested.
    let release;
    let reached = false;
    const gate = new Promise((resolve) => { release = resolve; });
    storage.writeSettingsText = async (args) => {
      if (args.settingsFile === STATE_FILE && args.text.includes("\"open\":true")) {
        await write(args);
        reached = true;
        await gate;
        return;
      }
      return write(args);
    };
    const harness = makeFeed({ enabled: false, extensions: true, storage });
    await harness.feed.ready();
    assert.equal(harness.feed.diagnostics().counters.abnormalExit, 0, `no strike before quit ${quit}`);
    const opening = harness.feed.beginRun();
    await settleUntil(() => reached);
    assert.equal(storedState(storage).candidateRun.open, true);
    const closing = harness.feed.close();
    release();
    const run = await opening;
    await closing;
    assert.equal(run.context.manifestVersion, 2, "a run begun across close is pinned");
    assert.equal(run.observeCacheIdentity(fx.manifestCacheStamp(X3)), false);
    assert.deepEqual(storedState(storage).candidateRun, { digest: digestOf(X3), strikes: 0, open: false });
  }
  storage.writeSettingsText = write;
  const next = makeFeed({ enabled: false, extensions: true, storage });
  await next.feed.ready();
  assert.equal(next.feed.diagnostics().counters.abnormalExit, 0);
  assert.equal(next.feed.diagnostics().counters.quarantined, 0);
  assert.deepEqual(next.feed.diagnostics().candidate, { manifestVersion: 3, manifestDigest: digestOf(X3) });
  await next.feed.close();
});

// ---------------------------------------------------------------------------
// 22-23. Disabled, legacy, diagnostics
// ---------------------------------------------------------------------------

test("disabled or legacy configuration creates no timers and never calls fetch", async () => {
  const fetch = servingFetch(new Map([[LATEST_URL, env(M2)]]));
  const disabled = await started(makeFeed({ enabled: false, fetch }));
  disabled.time.jump(72 * HOUR);
  await settle();
  assert.deepEqual(disabled.time.armed(), []);
  assert.equal(disabled.feed.diagnostics().state, "disabled");
  assert.equal(disabled.feed.diagnostics().reason, "not_production_app");
  await disabled.feed.close();

  const storage = heldStorage({ confirmed: env(X3), candidate: env(X4) });
  const before = new Map(storage.files);
  const legacy = await started(makeFeed({ fetch, storage, extensions: true, pinCompiled: true }));
  legacy.time.jump(72 * HOUR);
  await settle();
  assert.deepEqual(legacy.time.armed(), []);
  assert.equal(legacy.feed.readContext(), COMPILED_LOCAL_CATALOG_CONTEXT);
  assert.equal(legacy.feed.diagnostics().state, "disabled");
  assert.equal(legacy.feed.diagnostics().reason, "legacy_accounting_mode");
  const run = await legacy.feed.beginRun();
  assert.equal(run.context, COMPILED_LOCAL_CATALOG_CONTEXT);
  await run.end({ outcome: "failed" });
  await legacy.feed.close();
  assert.deepEqual(storage.files, before);
  assert.deepEqual(storage.log, []);
  assert.equal(fetch.calls.length, 0);
});

test("diagnostics are closed and content-free", async () => {
  const routes = new Map([[LATEST_URL, env(M2, KEY_B)]]);
  const harness = await started(makeFeed({ fetch: servingFetch(routes), storage: heldStorage({ confirmed: env(M2) }) }));
  await harness.time.runNext();
  routes.set(LATEST_URL, "network");
  await harness.time.runNext();
  const diagnostics = harness.feed.diagnostics();
  assert.ok(Object.isFrozen(diagnostics));
  assert.deepEqual(Object.keys(diagnostics), [
    "state", "reason", "lastAttemptAt", "lastSuccessAt", "nextAttemptAt", "consecutiveFailures",
    "counters", "candidate", "pending",
  ]);
  assert.deepEqual(Object.keys(diagnostics.counters), [...CATALOG_FEED_COUNTER_KEYS]);
  assert.ok(CATALOG_FEED_STATES.includes(diagnostics.state));
  assert.ok(diagnostics.reason === null || CATALOG_FEED_REASONS.includes(diagnostics.reason));
  assert.equal(diagnostics.counters.keyUntrusted, 1);
  assert.equal(diagnostics.counters.networkError, 1);
  const text = JSON.stringify(diagnostics);
  for (const forbidden of ["https://", "catalog.test", "catalog-test-", "TypeError", "fetch failed", "latest.json", KEY_B.trust.publicKey]) {
    assert.equal(text.includes(forbidden), false, forbidden);
  }
  for (const stored of harness.storage.files.values()) {
    if (stored.includes("\"payload\"")) continue; // the manifests file holds the signed envelopes themselves
    for (const forbidden of ["https://", "catalog.test", "fetch failed", "latest.json"]) {
      assert.equal(stored.includes(forbidden), false, forbidden);
    }
  }
  await harness.feed.close();
});

test("the constructor validates every argument and misuse is a TypeError", async () => {
  const base = {
    feed: { status: "disabled", reason: "not_production_app" },
    trustedKeys: [KEY_A.trust],
    bundledEnvelopes: [],
    crypto: NODE_CATALOG_CRYPTO,
    createContext: createLocalCatalogContext,
    compiledContext: COMPILED_LOCAL_CATALOG_CONTEXT,
    storage: memoryStorage(),
    manifestsFile: MANIFESTS_FILE,
    stateFile: STATE_FILE,
  };
  assert.doesNotThrow(() => createCatalogManifestFeed(base));
  const manifestContext = await createLocalCatalogContext({
    verified: await (await import("@app-usagemonitor/telemetry-contract/catalog-manifest")).verifyCatalogEnvelope(env(X3),
      { trustedKeys: [KEY_A.trust], ...NODE_CATALOG_CRYPTO }),
    source: "fetched",
    extensionsEnabled: true,
  });
  for (const override of [
    { feed: { status: "enabled", channel: "production", origin: "http://catalog.test" } },
    { feed: { status: "enabled", channel: "production", origin: `${ORIGIN}/path` } },
    { feed: { status: "enabled", channel: "staging", origin: ORIGIN } },
    { feed: { status: "enabled", channel: "production", origin: ORIGIN }, fetch: null },
    { feed: { status: "disabled", reason: "because" } },
    { trustedKeys: "production" },
    { bundledEnvelopes: [JSON.stringify({})] },
    { crypto: null },
    { createContext: null },
    { compiledContext: manifestContext },
    { compiledContext: {} },
    { storage: { readSettingsText() {} } },
    { stateFile: MANIFESTS_FILE },
    { pinCompiled: "yes" },
    { now: 0 },
  ]) {
    assert.throws(() => createCatalogManifestFeed({ ...base, ...override }), TypeError, JSON.stringify(Object.keys(override)));
  }
});

// ---------------------------------------------------------------------------
// The stored accounting-cache identity (self-heal input)
// ---------------------------------------------------------------------------

test("the stored cache identity reader returns the stamp, never parses the cache in JavaScript and never throws", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "catalog-cache-identity-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await chmod(directory, 0o700);
  const stateFile = join(directory, "local-collector-state-v1.sqlite");
  assert.equal(await readLocalCollectorAccountingCacheIdentity({ stateFile }), null);
  const registry = {
    priceRegistryVersion: APP_PRICE_REGISTRY_MANIFEST.version,
    priceRegistryObservedAt: APP_PRICE_REGISTRY_MANIFEST.observedAt,
  };
  await writeLocalCollectorAccountingCache({ stateFile, cache: { schemaVersion: "synthetic", ...registry, periods: [] } });
  assert.deepEqual(await readLocalCollectorAccountingCacheIdentity({ stateFile }), { ...registry, priceCatalogManifest: null });
  const stamp = fx.manifestCacheStamp(X3);
  await writeLocalCollectorAccountingCache({ stateFile, cache: { ...stamp, schemaVersion: "synthetic" } });
  assert.deepEqual(await readLocalCollectorAccountingCacheIdentity({ stateFile }), stamp);
  await writeLocalCollectorAccountingCache({ stateFile, cache: { ...registry, priceCatalogManifest: null } });
  assert.deepEqual(await readLocalCollectorAccountingCacheIdentity({ stateFile }), { ...registry, priceCatalogManifest: null });
  for (const malformed of [
    { ...registry, priceCatalogManifest: { version: 0, digest: "a".repeat(64) } },
    { ...registry, priceCatalogManifest: { version: 3, digest: "A".repeat(64) } },
    { ...registry, priceCatalogManifest: { version: 3, digest: "a".repeat(64), extra: 1 } },
    { ...registry, priceCatalogManifest: "manifest:3" },
    { ...registry, priceRegistryVersion: 9 },
    { priceRegistryObservedAt: registry.priceRegistryObservedAt },
    { ...registry, priceRegistryObservedAt: "yesterday" },
  ]) {
    await writeLocalCollectorAccountingCache({ stateFile, cache: malformed });
    assert.equal(await readLocalCollectorAccountingCacheIdentity({ stateFile }), null, JSON.stringify(malformed));
  }
  const notADatabase = join(directory, "not-a-database.sqlite");
  await writeFile(notADatabase, "not sqlite", { mode: 0o600 });
  assert.equal(await readLocalCollectorAccountingCacheIdentity({ stateFile: notADatabase }), null);
  assert.equal(await readLocalCollectorAccountingCacheIdentity({ stateFile: "" }), null);
});

// ---------------------------------------------------------------------------
// KC-2 trust ratchet (PLAN §2.8 item 3)
// ---------------------------------------------------------------------------

/** Source text with block and line comments removed (documentation may name the pins). */
function withoutComments(text) {
  return text.replace(/\/\*[\s\S]*?\*\//gu, "").replace(/(^|[^:"'`\\])\/\/.*$/gmu, "$1");
}

function runtimeSourceFiles() {
  const files = [];
  const skip = new Set(["node_modules", "test", "tests", "__tests__", "fixtures", "dist", "out"]);
  const walk = (directory) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) {
        if (!skip.has(entry.name)) walk(path);
      } else if (entry.isFile() && /\.(?:c?js|mjs|ts)$/u.test(entry.name)
          && !/\.(?:test|spec|check)\./u.test(entry.name)) {
        files.push(path);
      }
    }
  };
  for (const entry of readdirSync(join(ROOT, "packages"), { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const packageRoot = join(ROOT, "packages", entry.name);
    const children = new Set(readdirSync(packageRoot));
    if (children.has("index.js")) files.push(join(packageRoot, "index.js"));
    if (children.has("src")) walk(join(packageRoot, "src"));
  }
  for (const directory of ["src", "apps/local", "apps/electron"]) walk(join(ROOT, directory));
  return files;
}

test("catalog trust ratchet: only the companion and read-only CLI name production pins", () => {
  const files = runtimeSourceFiles();
  assert.ok(files.length > 300, "the runtime scope scan found too few files");
  const definition = join(ROOT, "packages/telemetry-contract/src/catalog-manifest-keys.js");
  const callers = [];
  for (const path of files) {
    const text = readFileSync(path, "utf8");
    if (path !== definition && /\bcatalogTrustedKeys\s*\(/u.test(withoutComments(text))) callers.push(relative(ROOT, path));
    assert.doesNotMatch(text, /TRUSTED_KEYS_FILE/u, `${relative(ROOT, path)} reads catalog trust from a file`);
  }
  assert.deepEqual(callers.sort(), [
    join("apps", "local", "server.js"),
    join("src", "local-usage-catalog-reader.js"),
  ]);
  const cliReader = readFileSync(join(ROOT, "src/local-usage-catalog-reader.js"), "utf8");
  assert.deepEqual([...cliReader.matchAll(/\bcatalogTrustedKeys\s*\(([^)]*)\)/gu)].map((match) => match[1]),
    ['"production"']);
  assert.deepEqual([...cliReader.matchAll(/\btrustedKeys\s*:\s*([^,\n]+)/gu)].map((match) => match[1].trim()),
    ['catalogTrustedKeys("production")']);
  assert.doesNotMatch(cliReader, /process\.env|writeFile|writeSettingsText|fetch\s*\(|catalogTrustedKeys\s*\([^"']/u);
  const server = readFileSync(join(ROOT, "apps/local/server.js"), "utf8");
  assert.deepEqual([...server.matchAll(/\bcatalogTrustedKeys\s*\(([^)]*)\)/gu)].map((match) => match[1]), ["\"production\""]);
  assert.deepEqual([...server.matchAll(/\btrustedKeys\s*:\s*([^,\n]+)/gu)].map((match) => match[1].trim()),
    ["catalogTrustedKeys(\"production\")"]);
  for (const name of ["catalog-feed.js", "catalog-feed-composition.js", "catalog-bundled-envelopes.js"]) {
    const text = readFileSync(join(ROOT, "apps/local", name), "utf8");
    assert.doesNotMatch(text, /process\.env|node:fs|readFile|catalogTrustedKeys|CATALOG_PINNED_KEYS|import\s*\(/u, name);
  }
  // The feed's only trust input is its `trustedKeys` parameter.
  const feedSource = readFileSync(join(ROOT, "apps/local/catalog-feed.js"), "utf8");
  assert.match(feedSource, /trustedKeys: keys,/u);
});
