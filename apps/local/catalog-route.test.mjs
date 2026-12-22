// GET /api/local/catalog and the companion's catalog-feed composition
// (KC-2a), against a real loopback companion on isolated temporary state.
//
// Synthetic and content-free: the manifests are this binary's projection of
// manifest 2 and the fixture helper's synthetic extension successor, signed
// with per-run `catalog-test-` keys, and no test ever reaches a network beyond
// loopback.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { lstat, mkdir, mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { APP_PRICE_REGISTRY_MANIFEST } from "@app-usagemonitor/accounting";
import { REVIEWED_MODEL_CATALOG, REVIEWED_MODEL_CATALOG_VERSION } from "@app-usagemonitor/telemetry-contract";

import { CATALOG_FEED_COUNTER_KEYS, createCatalogManifestFeed } from "./catalog-feed.js";
import {
  CATALOG_FEED_ENVIRONMENT_KEY,
  CATALOG_FEED_PRODUCTION_MARKER,
  LOCAL_MODEL_CATALOG_SCHEMA_VERSION,
  selectCatalogFeedConfiguration,
} from "./catalog-feed-composition.js";
import { startLocalCompanionServer } from "./server.js";
import { LOCAL_COMPANION_SCHEMA_VERSION } from "../../src/local-companion-data.js";
import {
  COMPILED_LOCAL_CATALOG_CONTEXT,
  createLocalCatalogContext,
} from "../../src/local-catalog-context.js";
import { localCompanionStatePaths } from "../../src/local-installation-diagnostics.js";
import { readLocalUnifiedCompanionProjection } from "../../src/local-unified-companion-source.js";
import {
  NODE_CATALOG_CRYPTO,
  createOwnerOnlyAutomaticContributionStorageContext,
} from "../../src/platform/index.js";
import * as fx from "../../test/helpers/catalog-manifest-fixtures.js";

const DTO_KEYS = ["schemaVersion", "active", "candidate", "pending", "models", "feed"];
const ACTIVE_KEYS = ["source", "manifestVersion", "manifestDigest", "equivalence", "catalogVersion",
  "registryVersion", "registryObservedAt"];
const FEED_KEYS = ["state", "reason", "lastAttemptAt", "lastSuccessAt", "nextAttemptAt", "consecutiveFailures",
  "counters"];
const MODEL_KEYS = ["id", "label", "provider", "pricingStatus", "allowanceTrack", "hidden"];
const COMPILED_CODEX_IDS = REVIEWED_MODEL_CATALOG
  .filter((model) => model.provider === "openai_codex")
  .map((model) => model.id)
  .sort();

function fakeStore({ initialize = async () => {} } = {}) {
  return {
    initialize,
    async reload() {},
    getOverview() { return { schemaVersion: LOCAL_COMPANION_SCHEMA_VERSION }; },
    getGradient() { return {}; },
    getWeekly() { return {}; },
    getQuality() { return {}; },
    getReports() { return { reports: [] }; },
  };
}

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "companion-catalog-route-"));
  const resourceRoot = join(root, "resources");
  const stateRoot = join(root, "state");
  const staticRoot = join(resourceRoot, "public");
  const codexHome = join(root, "codex");
  const apps = [];
  t.after(async () => {
    await Promise.all(apps.map((app) => app.close()));
    await rm(root, { recursive: true, force: true });
  });
  await mkdir(staticRoot, { recursive: true });
  await mkdir(join(codexHome, "sessions"), { recursive: true, mode: 0o700 });
  await mkdir(stateRoot, { recursive: true, mode: 0o700 });
  return {
    root,
    resourceRoot,
    stateRoot,
    staticRoot,
    codexHome,
    async start(overrides = {}) {
      const app = await startLocalCompanionServer({
        resourceRoot,
        stateRoot,
        staticRoot,
        codexHome,
        environment: {},
        dataStore: fakeStore(),
        refreshRunner: async () => ({}),
        port: 0,
        ...overrides,
      });
      apps.push(app);
      return { ...app, base: `http://127.0.0.1:${app.port}` };
    },
    /** Stop one companion (the single-instance lock admits one per state root). */
    async stop(app) {
      const index = apps.findIndex((candidate) => candidate.server === app.server);
      if (index >= 0) apps.splice(index, 1);
      await app.close();
    },
  };
}

function throwingFetch() {
  const calls = [];
  const fetch = async (url) => {
    calls.push(url);
    throw new Error("the catalog route test has no network");
  };
  fetch.calls = calls;
  return fetch;
}

function rawRequest({ port, path, method = "GET", headers = {} }) {
  return new Promise((resolve, reject) => {
    const request = httpRequest({ host: "127.0.0.1", port, path, method, headers }, (response) => {
      const chunks = [];
      response.on("data", (chunk) => chunks.push(chunk));
      response.on("end", () => resolve({ status: response.statusCode, body: Buffer.concat(chunks).toString("utf8") }));
    });
    request.on("error", reject);
    request.end();
  });
}

function assertClosedDto(dto) {
  assert.deepEqual(Object.keys(dto), DTO_KEYS);
  assert.equal(dto.schemaVersion, LOCAL_MODEL_CATALOG_SCHEMA_VERSION);
  assert.deepEqual(Object.keys(dto.active), ACTIVE_KEYS);
  assert.deepEqual(Object.keys(dto.feed), FEED_KEYS);
  assert.deepEqual(Object.keys(dto.feed.counters), [...CATALOG_FEED_COUNTER_KEYS]);
  assert.ok(dto.models.length <= 512);
  for (const row of dto.models) {
    assert.deepEqual(Object.keys(row), MODEL_KEYS);
    assert.equal(row.provider, "openai_codex");
  }
  const ids = dto.models.map((row) => row.id);
  assert.deepEqual(ids, [...ids].sort());
  const text = JSON.stringify(dto);
  for (const forbidden of ["https://", "http://", "catalog-test-", "\"payload\"", "\"signature\"", "TypeError", "Error:", "keyId"]) {
    assert.equal(text.includes(forbidden), false, forbidden);
  }
}

async function getCatalog(base) {
  const response = await fetch(`${base}/api/local/catalog`);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.match(response.headers.get("content-type"), /^application\/json/u);
  return response.json();
}

test("GET /api/local/catalog serves compiled with the feed disabled and never calls fetch", async (t) => {
  const files = await fixture(t);
  const catalogFetch = throwingFetch();
  const app = await files.start({ catalogFetch });
  await app.snapshotReady;
  const dto = await getCatalog(app.base);
  assertClosedDto(dto);
  assert.deepEqual(dto.active, {
    source: "compiled",
    manifestVersion: null,
    manifestDigest: null,
    equivalence: "compiled",
    catalogVersion: REVIEWED_MODEL_CATALOG_VERSION,
    registryVersion: APP_PRICE_REGISTRY_MANIFEST.version,
    registryObservedAt: APP_PRICE_REGISTRY_MANIFEST.observedAt,
  });
  assert.equal(dto.candidate, null);
  assert.equal(dto.pending, null);
  assert.deepEqual(dto.models.map((row) => row.id), COMPILED_CODEX_IDS);
  assert.deepEqual(dto.feed, {
    state: "disabled",
    reason: "not_production_app",
    lastAttemptAt: null,
    lastSuccessAt: null,
    nextAttemptAt: null,
    consecutiveFailures: 0,
    counters: Object.fromEntries(CATALOG_FEED_COUNTER_KEYS.map((key) => [key, 0])),
  });
  assert.equal(catalogFetch.calls.length, 0);
  // Nothing changed, so nothing was written.
  const paths = localCompanionStatePaths(files.stateRoot);
  assert.equal(existsSync(paths.catalogManifestsFile), false);
  assert.equal(existsSync(paths.catalogFeedStateFile), false);
  await files.stop(app);

  // Only the exact production marker enables polling; the feed then waits for its startup delay.
  const marked = await files.start({ catalogFetch, environment: { [CATALOG_FEED_ENVIRONMENT_KEY]: CATALOG_FEED_PRODUCTION_MARKER } });
  await marked.snapshotReady;
  const enabled = await getCatalog(marked.base);
  assert.equal(enabled.feed.state, "idle");
  assert.equal(enabled.feed.reason, null);
  assert.ok(Date.parse(enabled.feed.nextAttemptAt) > Date.now());
  await files.stop(marked);
  const invalid = await files.start({ catalogFetch, environment: { [CATALOG_FEED_ENVIRONMENT_KEY]: "production-v2" } });
  await invalid.snapshotReady;
  assert.equal((await getCatalog(invalid.base)).feed.reason, "marker_invalid");
  assert.equal(catalogFetch.calls.length, 0);
  assert.deepEqual(selectCatalogFeedConfiguration({ environment: {} }), { status: "disabled", reason: "not_production_app" });
  assert.deepEqual(selectCatalogFeedConfiguration({ environment: { [CATALOG_FEED_ENVIRONMENT_KEY]: "production-v1" } }),
    { status: "enabled", channel: "production", origin: "https://tibotattle.com" });
  for (const origin of ["http://tibotattle.com", "https://tibotattle.com/", "https://tibotattle.com/catalog", "https://user@tibotattle.com"]) {
    assert.throws(() => selectCatalogFeedConfiguration({ environment: {}, origin }), TypeError, origin);
  }
});

test("the route is GET-only, query-free, snapshot-independent and host-validated", async (t) => {
  const files = await fixture(t);
  let releaseSnapshot;
  const snapshotGate = new Promise((resolve) => { releaseSnapshot = resolve; });
  const app = await files.start({
    catalogFetch: throwingFetch(),
    dataStore: fakeStore({ initialize: () => snapshotGate }),
  });
  try {
    // The snapshot is still building: the catalog answers anyway.
    assert.equal(app.snapshotStatus().status, "building");
    assertClosedDto(await getCatalog(app.base));
    for (const method of ["POST", "PUT", "DELETE"]) {
      const response = await fetch(`${app.base}/api/local/catalog`, { method });
      assert.equal(response.status, 405, method);
      assert.equal((await response.json()).error.code, "method_not_allowed");
    }
    assert.equal((await fetch(`${app.base}/api/local/catalog?version=3`)).status, 400);
    assert.equal((await fetch(`${app.base}/api/local/catalog#fragment`)).status, 200);
    assert.equal((await rawRequest({ port: app.port, path: "/api/local/catalog", headers: { Host: "evil.example" } })).status, 403);
    assert.equal((await fetch(`${app.base}/api/local/catalog/`)).status, 404);
  } finally {
    releaseSnapshot();
    await app.snapshotReady;
  }
});

test("an injected bundled synthetic envelope that is compiled_equivalent becomes active without a refresh; the DTO is closed", async (t) => {
  const files = await fixture(t);
  const key = fx.catalogTestKey("catalog-test-route-a");
  const paths = localCompanionStatePaths(files.stateRoot);
  const catalogFeed = createCatalogManifestFeed({
    feed: { status: "disabled", reason: "not_production_app" },
    trustedKeys: [key.trust],
    bundledEnvelopes: [JSON.parse(fx.signedEnvelope(fx.manifestTwo(), key))],
    crypto: NODE_CATALOG_CRYPTO,
    createContext: createLocalCatalogContext,
    compiledContext: COMPILED_LOCAL_CATALOG_CONTEXT,
    storage: createOwnerOnlyAutomaticContributionStorageContext({
      createError: (code) => Object.assign(new Error(code), { code }),
    }),
    manifestsFile: paths.catalogManifestsFile,
    stateFile: paths.catalogFeedStateFile,
  });
  let refreshes = 0;
  const app = await files.start({ catalogFeed, refreshRunner: async () => { refreshes += 1; return {}; } });
  await app.snapshotReady;
  const dto = await getCatalog(app.base);
  assertClosedDto(dto);
  assert.equal(refreshes, 0);
  assert.deepEqual(dto.active, {
    source: "bundled",
    manifestVersion: 2,
    manifestDigest: fx.MANIFEST_2_DIGEST,
    equivalence: "compiled_equivalent",
    catalogVersion: REVIEWED_MODEL_CATALOG_VERSION,
    registryVersion: APP_PRICE_REGISTRY_MANIFEST.version,
    registryObservedAt: APP_PRICE_REGISTRY_MANIFEST.observedAt,
  });
  assert.equal(dto.candidate, null);
  assert.equal(dto.feed.counters.confirmedEquivalent, 1);
  assert.deepEqual(dto.models.map((row) => row.id), COMPILED_CODEX_IDS);
  // The held state is owner-only and lives under private/.
  for (const file of [paths.catalogManifestsFile, paths.catalogFeedStateFile]) {
    const metadata = await lstat(file);
    assert.equal(metadata.isFile(), true);
    if (process.platform !== "win32") assert.equal(metadata.mode & 0o777, 0o600);
  }
  assert.deepEqual((await readdir(join(files.stateRoot, "private"))).filter((name) => name.startsWith("catalog-")).sort(),
    ["catalog-feed-state-v1.json", "catalog-manifests-v1.json"]);
});

test("legacy accounting mode pins compiled and reports legacy_accounting_mode", async (t) => {
  const files = await fixture(t);
  const catalogFetch = throwingFetch();
  const app = await files.start({
    catalogFetch,
    accountingSourceMode: "legacy",
    environment: { [CATALOG_FEED_ENVIRONMENT_KEY]: CATALOG_FEED_PRODUCTION_MARKER },
  });
  await app.snapshotReady;
  const dto = await getCatalog(app.base);
  assertClosedDto(dto);
  assert.equal(dto.active.source, "compiled");
  assert.equal(dto.active.equivalence, "compiled");
  assert.equal(dto.feed.state, "disabled");
  assert.equal(dto.feed.reason, "legacy_accounting_mode");
  assert.equal(dto.feed.nextAttemptAt, null);
  assert.equal(catalogFetch.calls.length, 0);
  const run = await app.catalogFeed.beginRun();
  assert.equal(run.context, COMPILED_LOCAL_CATALOG_CONTEXT);
  await run.end({ outcome: "committed" });
});

function controlledFeed({ identities }) {
  let releaseReady;
  const gate = new Promise((resolve) => { releaseReady = resolve; });
  const events = [];
  let released = false;
  let reads = 0;
  return {
    events,
    release() {
      released = true;
      releaseReady();
    },
    feed: {
      ready: () => gate,
      start() {},
      async close() {},
      readContext() {
        const identityKey = identities[Math.min(reads, identities.length - 1)];
        reads += 1;
        events.push(["readContext", released, identityKey]);
        return { ...COMPILED_LOCAL_CATALOG_CONTEXT, identityKey };
      },
      diagnostics() { throw new Error("unused"); },
      async beginRun() { throw new Error("unused"); },
    },
  };
}

test("read closures await ready(): a snapshot built during startup never mixes compiled and manifest contexts", async (t) => {
  for (const [identities, expectedBuilds] of [
    [["compiled:a", "compiled:a"], 1],
    // A commit lands mid-build. Check that the second build also completes
    // under its starting identity before allowing publication.
    [["compiled:a", "manifest:3:synthetic", "manifest:3:synthetic"], 2],
  ]) {
    const files = await fixture(t);
    const controlled = controlledFeed({ identities });
    const projections = [];
    const app = await files.start({
      dataStore: undefined,
      accountingSourceMode: "unified",
      codexSpeedBaseline: { readWindows: async () => [], record: async () => ({ windows: [] }) },
      catalogFeed: controlled.feed,
      unifiedProjectionReader: async (options) => {
        projections.push(controlled.events.length);
        return readLocalUnifiedCompanionProjection(options);
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(projections.length, 0, "no read runs before the feed's held state loaded");
    assert.equal(app.snapshotStatus().status, "building");
    controlled.release();
    await app.snapshotReady;
    assert.equal(app.snapshotStatus().status, "ready");
    assert.equal(projections.length, expectedBuilds);
    assert.ok(controlled.events.every(([, released]) => released), "every context read happened after ready()");
    assert.deepEqual(controlled.events.map(([, , identityKey]) => identityKey), identities);
    await files.stop(app);
  }
});


// A companion child that holds a real signed catalog feed (the synthetic
// extension candidate, trusted under a per-run `catalog-test-` key) with its
// run breadcrumb open on disk, so a feed close has real work to finish: it
// rewrites the state file with `open: false`. Once the breadcrumb is open,
// every state write takes CATALOG_ROUTE_WRITE_DELAY_MS before it lands, so
// the cleared breadcrumb reaches disk only when the exit path awaits the
// close. A close that is merely started (the server's own `close` listener)
// loses that race against `process.exit`, and the next start would count the
// still-open breadcrumb as a strike against the candidate.
const CLOSE_COMPANION_SCRIPT = `
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const at = (path) => new URL(path, process.env.CATALOG_ROUTE_REPOSITORY_URL).href;
const { startLocalCompanionServer } = await import(at("apps/local/server.js"));
const { CATALOG_MANIFESTS_SCHEMA_VERSION, createCatalogManifestFeed } = await import(at("apps/local/catalog-feed.js"));
const { COMPILED_LOCAL_CATALOG_CONTEXT, createLocalCatalogContext } = await import(at("src/local-catalog-context.js"));
const { NODE_CATALOG_CRYPTO } = await import(at("src/platform/index.js"));
const fx = await import(at("test/helpers/catalog-manifest-fixtures.js"));
const directory = process.env.CATALOG_ROUTE_FEED_DIRECTORY;
const manifestsFile = join(directory, "catalog-manifests-v1.json");
const stateFile = join(directory, "catalog-feed-state-v1.json");
const writeDelayMs = Number(process.env.CATALOG_ROUTE_WRITE_DELAY_MS);
const key = fx.catalogTestKey("catalog-test-route-close");
const confirmed = fx.manifestTwo();
const candidate = await fx.extensionSuccessor(confirmed);
writeFileSync(manifestsFile, JSON.stringify({
  schemaVersion: CATALOG_MANIFESTS_SCHEMA_VERSION,
  confirmed: JSON.parse(fx.signedEnvelope(confirmed, key)),
  candidate: JSON.parse(fx.signedEnvelope(candidate, key)),
  pending: null,
}), { mode: 0o600 });
let slowWrites = false;
const storage = {
  async readSettingsText({ settingsFile, maximumBytes }) {
    let text;
    try {
      text = readFileSync(settingsFile, "utf8");
    } catch (error) {
      if (error?.code === "ENOENT") return null;
      throw error;
    }
    if (Buffer.byteLength(text, "utf8") > maximumBytes) throw Object.assign(new Error("settings_unavailable"), { code: "settings_unavailable" });
    return text;
  },
  async writeSettingsText({ settingsFile, text }) {
    if (slowWrites) await new Promise((resolve) => setTimeout(resolve, writeDelayMs));
    writeFileSync(settingsFile + ".tmp", text, { mode: 0o600 });
    renameSync(settingsFile + ".tmp", settingsFile);
  },
};
const catalogFeed = createCatalogManifestFeed({
  feed: { status: "disabled", reason: "not_production_app" },
  trustedKeys: [key.trust],
  bundledEnvelopes: [],
  crypto: NODE_CATALOG_CRYPTO,
  createContext: (options) => createLocalCatalogContext({ ...options, extensionsEnabled: true }),
  compiledContext: COMPILED_LOCAL_CATALOG_CONTEXT,
  storage,
  manifestsFile,
  stateFile,
});
const store = {
  async initialize() {}, async reload() {},
  getOverview() { return {}; }, getGradient() { return {}; }, getWeekly() { return {}; },
  getQuality() { return {}; }, getReports() { return { reports: [] }; },
};
const parentDeath = process.env.CATALOG_ROUTE_CLOSE_MODE === "parent-death";
const app = await startLocalCompanionServer({
  port: 0,
  terminateProcessOnParentDeath: parentDeath,
  resourceRoot: process.env.CATALOG_ROUTE_RESOURCE_ROOT,
  stateRoot: process.env.CATALOG_ROUTE_STATE_ROOT,
  staticRoot: process.env.CATALOG_ROUTE_STATIC_ROOT,
  codexHome: process.env.CATALOG_ROUTE_CODEX_HOME,
  catalogFeed,
  dataStore: store,
  refreshRunner: async () => ({}),
});
await app.snapshotReady;
await catalogFeed.beginRun();
const held = JSON.parse(readFileSync(stateFile, "utf8")).candidateRun;
if (held?.open !== true || held.digest !== fx.payloadDigest(candidate)) throw new Error("the run breadcrumb did not open");
slowWrites = true;
if (!parentDeath) {
  // The module entrypoint's shutdown (apps/local/server.js): close every
  // connection, await app.close(), then exit.
  process.once("SIGTERM", () => {
    app.server.closeAllConnections?.();
    void app.close().then(() => process.exit(0), () => process.exit(1));
  });
}
process.stdout.write("CATALOG_ROUTE_CHILD_READY\\n");
`;

const WATCHDOG_PARENT_SCRIPT = `
const { spawn } = require("node:child_process");
const { writeSync } = require("node:fs");
const child = spawn(process.execPath, ["--input-type=module", "-e", process.env.CATALOG_ROUTE_CHILD_SCRIPT], {
  env: { ...process.env, USAGE_MONITOR_PARENT_PID: String(process.pid) },
  stdio: ["ignore", "pipe", "pipe"],
});
writeSync(1, \`CATALOG_ROUTE_CHILD_PID=\${child.pid}\\n\`);
let output = "";
child.stdout.on("data", (chunk) => {
  output += chunk.toString("utf8");
  if (output.includes("CATALOG_ROUTE_CHILD_READY")) setTimeout(() => process.exit(0), 25);
});
child.stderr.on("data", (chunk) => writeSync(2, chunk));
child.once("exit", () => process.exit(2));
setTimeout(() => process.exit(3), 15_000);
`;

function processIsRunning(processId) {
  try {
    process.kill(processId, 0);
    return true;
  } catch (error) {
    return error?.code !== "ESRCH";
  }
}

async function closeFixture(t, { mode, writeDelayMs }) {
  const files = await fixture(t);
  const feedDirectory = join(files.root, "catalog-feed");
  await mkdir(feedDirectory, { recursive: true, mode: 0o700 });
  const environment = {
    ...process.env,
    CATALOG_ROUTE_REPOSITORY_URL: new URL("../../", import.meta.url).href,
    CATALOG_ROUTE_FEED_DIRECTORY: feedDirectory,
    CATALOG_ROUTE_CLOSE_MODE: mode,
    CATALOG_ROUTE_WRITE_DELAY_MS: String(writeDelayMs),
    CATALOG_ROUTE_RESOURCE_ROOT: files.resourceRoot,
    CATALOG_ROUTE_STATE_ROOT: files.stateRoot,
    CATALOG_ROUTE_STATIC_ROOT: files.staticRoot,
    CATALOG_ROUTE_CODEX_HOME: files.codexHome,
    CATALOG_ROUTE_CHILD_SCRIPT: CLOSE_COMPANION_SCRIPT,
  };
  delete environment.USAGE_MONITOR_PARENT_PID;
  delete environment.USAGE_MONITOR_CENTRAL_ORIGIN;
  delete environment[CATALOG_FEED_ENVIRONMENT_KEY];
  const candidateDigest = fx.payloadDigest(await fx.extensionSuccessor(fx.manifestTwo()));
  return {
    files,
    environment,
    async closedBreadcrumb() {
      const state = JSON.parse(await readFile(join(feedDirectory, "catalog-feed-state-v1.json"), "utf8"));
      return state.candidateRun;
    },
    expected: { digest: candidateDigest, strikes: 0, open: false },
  };
}

test("the parent-death watchdog awaits the catalog feed's close before the companion exits", async (t) => {
  // The write delay stays well inside PARENT_WATCHDOG_EXIT_GRACE_MS (1 s), so
  // only an unawaited close can lose it.
  const close = await closeFixture(t, { mode: "parent-death", writeDelayMs: 300 });
  const parent = spawn(process.execPath, ["--input-type=commonjs", "-e", WATCHDOG_PARENT_SCRIPT], {
    cwd: close.files.root,
    env: close.environment,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  let errors = "";
  parent.stdout.on("data", (chunk) => { output += chunk.toString("utf8"); });
  parent.stderr.on("data", (chunk) => { errors += chunk.toString("utf8"); });
  let childPid = null;
  try {
    const [code] = await once(parent, "exit");
    assert.equal(code, 0, errors);
    childPid = Number(output.match(/CATALOG_ROUTE_CHILD_PID=([1-9][0-9]*)/u)?.[1]);
    assert.ok(Number.isSafeInteger(childPid));
    const started = Date.now();
    while (processIsRunning(childPid) && Date.now() - started < 5_000) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.equal(processIsRunning(childPid), false, "the orphaned companion exited");
    assert.deepEqual(await close.closedBreadcrumb(), close.expected,
      "the watchdog's beforeExit hook awaited the feed close: the breadcrumb cleared without a strike");
  } finally {
    if (parent.exitCode === null && parent.signalCode === null) parent.kill("SIGKILL");
    if (Number.isSafeInteger(childPid) && processIsRunning(childPid)) process.kill(childPid, "SIGKILL");
  }
});

test("a clean SIGTERM quit awaits the catalog feed's close in app.close() before the companion exits", async (t) => {
  const close = await closeFixture(t, { mode: "sigterm", writeDelayMs: 700 });
  const child = spawn(process.execPath, ["--input-type=module", "-e", CLOSE_COMPANION_SCRIPT], {
    cwd: close.files.root,
    env: close.environment,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  let errors = "";
  child.stdout.on("data", (chunk) => { output += chunk.toString("utf8"); });
  child.stderr.on("data", (chunk) => { errors += chunk.toString("utf8"); });
  const exited = once(child, "exit");
  try {
    const started = Date.now();
    while (!output.includes("CATALOG_ROUTE_CHILD_READY") && child.exitCode === null && Date.now() - started < 15_000) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.ok(output.includes("CATALOG_ROUTE_CHILD_READY"), errors);
    child.kill("SIGTERM");
    const [code, signal] = await exited;
    assert.equal(signal, null, errors);
    assert.equal(code, 0, errors);
    assert.deepEqual(await close.closedBreadcrumb(), close.expected,
      "app.close() awaited the feed close: the breadcrumb cleared without a strike");
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
      await exited;
    }
  }
});
