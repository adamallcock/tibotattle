// Exercise the same signed sequence as the PostgreSQL rehearsal. Only the
// anonymous feed origin, keys, clock and collector input are synthetic. The
// publisher, HTTP, private files, SQLite, accounting child and app run here.
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { CATALOG_RELEASE_ANCHOR } from "@app-usagemonitor/telemetry-contract/catalog-manifest";
import { createCatalogManifestFeed } from "../../apps/local/catalog-feed.js";
import { startLocalCompanionServer } from "../../apps/local/server.js";
import { LocalCompanionClient } from "../../apps/web/public/data-client.js";
import { eventPriceForDisplay, localModelDisplayLabel } from "../../apps/web/public/ui-format.js";
import {
  CATALOG_E2E_BOUNDARY, CATALOG_E2E_COMPILED_MODEL as NANO, CATALOG_E2E_MODEL as NOVA,
  CATALOG_RETAINED_BOUNDARY, catalogE2eSequence, retainedCatalogSequence,
} from "../../apps/worker/scripts/catalog-e2e-fixtures.mjs";
import {
  PRODUCTION_CATALOG_TRUST, catalogFeedFiles, createCatalogPromotionReceipt, readPublishedCatalog, verifyPublishedCatalog,
} from "../../scripts/lib/catalog-published.mjs";
import { COMPILED_LOCAL_CATALOG_CONTEXT, createLocalCatalogContext } from "../../src/local-catalog-context.js";
import { readLocalCollectorAccountingCacheIdentity } from "../../src/local-collector-state.js";
import { createLocalCollectorRefreshRunner } from "../../src/local-companion-refresh.js";
import { localCompanionStatePaths } from "../../src/local-installation-diagnostics.js";
import { openLocalUnifiedIndex, readUnifiedIndexGenerationDescriptor } from "../../src/local-unified-index.js";
import { createLocalUsageExplainer } from "../../src/local-usage-explainer.js";
import { USAGE_EXPLAINER_SCHEMA_VERSION, WORK_USAGE_SCHEMA } from "../../src/reporting/index.js";
import { readConfirmedUsageCatalog } from "../../src/local-usage-catalog-reader.js";
import { NODE_CATALOG_CRYPTO, createOwnerOnlyAutomaticContributionStorageContext } from "../../src/platform/index.js";
import { readReplaySafeAccountingCache, refreshReplaySafeAccountingCache } from "../../src/replay-safe-accounting-cache.js";
import {
  FIXTURE_UNNAMED, TEST_FEED_ORIGIN, manualCatalogTime, uploadBytes, writeCatalogTokenIndex,
} from "./catalog-local-index-fixture.js";

const STABLE = "gpt-5.6-sol";
const WRONG_CASE = "GPT-Test-Catalog-Nova";
const compiled = new Set([STABLE, NANO]);

function tokenRows(boundary, day) {
  return [NOVA, NANO, STABLE, WRONG_CASE, FIXTURE_UNNAMED].flatMap((id) =>
    (id === NOVA || id === NANO ? [-1, 0, 1] : [1]).map((offset) => ({
      name: id + String(offset), offsetMs: boundary - day + offset, scale: 0, uncached: 1_000_000,
      token: ["wire_token", id], model: compiled.has(id) ? id : "unknown",
      recognition: compiled.has(id) ? "recognized" : "unrecognized",
    })));
}

async function until(condition, message) {
  const deadline = Date.now() + 45_000;
  while (!condition()) {
    assert.ok(Date.now() < deadline, message);
    await delay(10);
  }
}

async function publication(t, { trustedKeys, envelopes }, createAssetSite) {
  const render = createAssetSite && await createAssetSite(trustedKeys);
  const { payloads: retained } = await readPublishedCatalog({
    directory: fileURLToPath(new URL("../../config/catalog/published", import.meta.url)),
  });
  const payloads = new Map([1, 2, 3].map((version) => [version, retained.get(version)]));
  const files = new Map();
  const signed = new Map();
  const promotions = new Map();
  const requests = [];
  let unavailable = false;
  const server = createServer((request, response) => {
    requests.push({ path: request.url, method: request.method, headers: request.headers });
    const text = files.get(request.url);
    response.writeHead(unavailable ? 503 : text ? 200 : 404, { "content-type": "application/json" });
    response.end(unavailable ? "" : text);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const verify = () => verifyPublishedCatalog({ payloads, envelopes: signed, promotions }, {
    catalogTrust: { ...PRODUCTION_CATALOG_TRUST, trustedKeys },
  });
  async function deploy(verified) {
    const served = render && await render({ payloads, envelopes: signed, promotions, verified });
    for (const { path, text } of catalogFeedFiles(verified)) {
      const location = "/" + path;
      if (files.has(location) && !location.endsWith("/latest.json")) {
        assert.equal(files.get(location), text, "immutable publication");
      }
      const observed = served ? served.get(path) : text;
      assert.equal(observed, text, "the edge serves the exact signed bytes");
      files.set(location, observed);
    }
    assert.equal(files.get("/catalog/v1/latest.json"), signed.get(verified.latestVersion));
  }
  return {
    trustedKeys, requests,
    async stage(version) {
      const row = envelopes.find((entry) => entry.version === version);
      const payloadText = Buffer.from(JSON.parse(row.envelopeText).payload, "base64url").toString("utf8");
      if (version === 3) assert.equal(payloadText, payloads.get(3));
      payloads.set(version, payloadText);
      signed.set(version, row.envelopeText);
      const verified = await verify();
      assert.equal(verified.signedHighest, version);
      assert.equal(verified.latestVersion, version === 3 ? 3 : version - 1);
      await deploy(verified);
      assert.equal(files.get("/catalog/v1/manifest-" + version + ".json"), row.envelopeText);
      return row.digest;
    },
    async promote(version) {
      promotions.set(version, createCatalogPromotionReceipt(await verify(), version));
      const verified = await verify();
      assert.equal(verified.latestVersion, version);
      await deploy(verified);
    },
    async withInvalidHead(head, check) {
      const path = "/catalog/v1/latest.json";
      const saved = files.get(path);
      const wrong = JSON.parse(saved);
      wrong.signature = JSON.parse(signed.get(3)).signature;
      files.set(path, head === "old" ? signed.get(3) : JSON.stringify(wrong));
      try { await check(); } finally { files.set(path, saved); }
    },
    offline() { unavailable = true; },
    fetch(url, options) {
      const target = new URL(url);
      assert.equal(target.origin, TEST_FEED_ORIGIN);
      assert.match(target.pathname, /^\/catalog\/v1\/(?:latest|manifest-\d+)\.json$/u);
      assert.equal(url, TEST_FEED_ORIGIN + target.pathname);
      assert.equal(options.credentials, "omit");
      return fetch("http://127.0.0.1:" + server.address().port + target.pathname, options);
    },
  };
}

async function installation(t, site, historical) {
  const boundary = Date.parse(historical ? CATALOG_RETAINED_BOUNDARY : CATALOG_E2E_BOUNDARY);
  const day = Math.floor(boundary / 86_400_000) * 86_400_000;
  const rowShapes = tokenRows(boundary, day);
  const root = await mkdtemp(join(tmpdir(), "catalog-e2e-"));
  const resourceRoot = join(root, "resources");
  const staticRoot = join(resourceRoot, "public");
  const stateRoot = join(root, "state");
  const codexHome = join(root, "codex");
  const paths = localCompanionStatePaths(stateRoot);
  const apps = new Set();
  t.after(async () => {
    for (const app of apps) await app.close();
    await rm(root, { recursive: true, force: true });
  });
  for (const path of [staticRoot, stateRoot, codexHome]) await mkdir(path, { recursive: true, mode: 0o700 });
  await writeFile(paths.unifiedIndexSecretFile, Buffer.alloc(32, 7), { mode: 0o600 });
  const { indexFile, usageRows } = await writeCatalogTokenIndex(paths.unifiedIndexFile, {
    days: 1, rowShapes, firstDayMs: day,
  });
  assert.equal(usageRows, rowShapes.length);
  const database = openLocalUnifiedIndex(indexFile, { readOnly: true });
  let generation;
  try { generation = readUnifiedIndexGenerationDescriptor(database); } finally { database.close(); }
  const time = manualCatalogTime(Date.parse("2026-12-21T18:00:00Z"));
  const storage = createOwnerOnlyAutomaticContributionStorageContext({
    createError: (code) => Object.assign(new Error(code), { code }),
  });
  const stateFile = paths.collectorStateFile;
  const trust = { crypto: NODE_CATALOG_CRYPTO, trustedKeys: site.trustedKeys, storage, now: time.now,
    manifestsFile: paths.catalogManifestsFile };
  const contribution = () => [null, new Date(day).toISOString().slice(0, 10)].map((cutoff) => uploadBytes(indexFile, cutoff));
  const frozen = contribution();
  assert.equal(frozen[0].length, 1);
  assert.notEqual(frozen[0][0], frozen[1][0], "both frozen and pass-through days exercised");
  let refreshes = 0;
  return async () => {
    const feed = createCatalogManifestFeed({
      ...trust, feed: { status: "enabled", origin: TEST_FEED_ORIGIN, channel: "production" },
      releaseAnchor: CATALOG_RELEASE_ANCHOR, bundledEnvelopes: [],
      createContext: createLocalCatalogContext, compiledContext: COMPILED_LOCAL_CATALOG_CONTEXT,
      stateFile: paths.catalogFeedStateFile, readStoredCacheIdentity: () => readLocalCollectorAccountingCacheIdentity({ stateFile }),
      fetch: site.fetch, setTimer: time.setTimer, clearTimer: time.clearTimer, random: () => 0,
    });
    const environment = { HOME: root };
    const refreshRunner = createLocalCollectorRefreshRunner({
      stateFile, codexHome, environment, accountingSourceMode: "unified", unifiedIndexFile: indexFile,
      unifiedIndexSecretFile: paths.unifiedIndexSecretFile, clock: time.now,
      selectAccountObservationSecret: () => ({ loadAccountObservationSecret: null }),
      runCollector: async () => ({ rolloutRecordsWritten: refreshes++ === 0 ? 1 : 0, filesDiscovered: 1,
        refresh: { attempted: false, recordWritten: false, errorCode: null } }),
      refreshUnifiedIndex: async () => ({ status: "ingested", generation }),
      refreshAccounting: refreshReplaySafeAccountingCache,
      beginAccountingCatalogRun: () => feed.beginRun(),
    });
    let centralRequests = 0;
    const app = await startLocalCompanionServer({
      port: 0, resourceRoot, stateRoot, staticRoot, environment, homeDirectory: root, codexHome, clock: time.now,
      accountingSourceMode: "unified", catalogFeed: feed, refreshRunner,
      codexSpeedBaseline: { readWindows: async () => [], record: async () => ({ windows: [] }) },
      centralFetch: async () => { centralRequests += 1; throw new Error("unexpected central request"); },
    });
    apps.add(app);
    await app.snapshotReady;
    await until(() => feed.diagnostics().nextAttemptAt !== null, "catalog poll armed");
    const client = new LocalCompanionClient({
      fetchImpl: (url, options) => fetch("http://127.0.0.1:" + app.port + url, options),
    });
    const get = async (endpoint, options) => {
      const response = await fetch("http://127.0.0.1:" + app.port + "/api/local/" + endpoint, options);
      const body = await response.text();
      assert.equal(response.status, 200, endpoint + " " + response.status);
      assert.ok(!body.includes(FIXTURE_UNNAMED) && !body.includes(WRONG_CASE));
      return JSON.parse(body);
    };
    const report = async () => {
      const query = (snapshotId) => get("work-usage/query", {
        method: "POST", headers: { "content-type": "application/json", "x-usage-monitor-local": "1" },
        body: JSON.stringify({ schemaVersion: WORK_USAGE_SCHEMA, period: "all", grouping: "project",
          sort: "tokens", snapshotId }),
      });
      let result = await query();
      const deadline = Date.now() + 30_000;
      while (result.status === "preparing" || result.refreshing) {
        assert.ok(Date.now() < deadline);
        await delay(10);
        result = await query(result.refreshSnapshotId ?? result.snapshotId);
      }
      assert.equal(result.status, "available");
      return result;
    };
    return {
      get,
      async poll() {
        const before = site.requests.length;
        await time.advance(Date.parse(feed.diagnostics().nextAttemptAt) - time.now());
        await until(() => feed.diagnostics().state === "idle" && feed.diagnostics().nextAttemptAt !== null,
          "catalog request settled");
        assert.ok(site.requests.length > before);
      },
      async refresh() {
        assert.equal(app.refresh.start({ mode: "detailed" }), true);
        await until(() => !app.refresh.isRunning(), "accounting refresh settled");
        assert.equal(app.refresh.getStatus().status, "succeeded", app.refresh.getStatus().errorCode ?? "");
      },
      async check(version, digest) {
        const catalog = await get("catalog");
        assert.equal(catalog.active.manifestVersion, version);
        assert.equal(catalog.active.manifestDigest, digest);
        const confirmed = await readConfirmedUsageCatalog({
          ...trust, collectorStateFile: stateFile, readIdentity: readLocalCollectorAccountingCacheIdentity,
        });
        assert.equal(confirmed.manifestDigest, digest, "read-only usage explanation");
        const read = await readReplaySafeAccountingCache({ stateFile, catalogContext: confirmed });
        assert.equal(read.status, "available");
        assert.equal(centralRequests, 0);
        assert.deepEqual(contribution(), frozen, "unchanged v1.0, v1.1 and v1.2 contribution");
        if (version && process.platform !== "win32") {
          for (const path of [paths.catalogManifestsFile, paths.catalogFeedStateFile]) {
            assert.equal((await stat(path)).mode & 0o077, 0);
          }
        }
        const overview = await get("overview");
        const all = overview.usage.find((period) => period.id === "all");
        assert.equal(all.events, usageRows);
        assert.equal(overview.pricing.registryVersion, catalog.active.registryVersion);
        const dashboard = await client.load();
        assert.deepEqual(dashboard.localModelCatalog.active, catalog.active);
        const display = dashboard.accounting.periods.find(period => period.periodId === "all");
        assert.equal(display.events, all.events);
        assert.equal(display.totalTokens, all.totalTokens);
        assert.equal(display.apiPriceEquivalentUsd, all.apiPriceEquivalentUsd);
        assert.equal(display.pricingCoverage.unpricedEvents, all.pricingCoverage.unpricedEvents);
        if (version >= 4) {
          assert.equal(localModelDisplayLabel(NOVA), catalog.models.find(entry => entry.id === NOVA).label);
        }
        const visible = JSON.stringify(dashboard);
        assert.ok(!visible.includes(FIXTURE_UNNAMED) && !visible.includes(WRONG_CASE));
        const breakdown = async (from, to) =>
          (await get("timeline/window-breakdown?from=" + from + "&to=" + to)).breakdown;
        const window = await breakdown(boundary - 1, boundary + 1);
        assert.equal(window.tokens, usageRows * 1_000_000);
        assert.equal(window.events, usageRows);
        const find = (period, id) => period.byModel.find((entry) => entry.model === id);
        assert.equal(find(all, "unknown").events, version >= 4 ? 2 : 5);
        assert.equal(catalog.models.find((entry) => entry.id === NOVA)?.pricingStatus,
          version < 4 ? undefined : version === 4 ? "known_unpriced" : "priced");
        const novaPrice = version < 5 ? 0 : version === 5 ? 2 : version === 6 ? 4 : 3;
        const nanoPrice = version < 8 ? 0.2 : version === 8 ? 0.4 : 0.3;
        assert.equal(window.unpricedEvents, version < 5 ? 5 : 2);
        assert.equal(all.pricingCoverage.unpricedEvents, window.unpricedEvents);
        const cache = read.cache.periods.find((period) => period.id === "all");
        for (const [model, amount] of [[NANO, 0.2 + nanoPrice * 2], [NOVA, version < 5 ? 0 : 2 + novaPrice * 2]]) {
          for (const period of [all, cache, window, display]) {
            const row = find(period, model);
            if (model === NOVA && version < 4) { assert.equal(row, undefined); continue; }
            assert.equal(row.events, 3);
            assert.equal(row.apiPriceEquivalentUsd ?? row.costUsd, Number(amount.toFixed(6)), model);
            const missing = model === NOVA && version === 4 ? 3 : 0;
            if (period === window) {
              assert.equal(row.unpricedEvents, missing);
            } else {
              assert.equal(row.pricingCoverage.unpricedEvents, missing);
              assert.equal(eventPriceForDisplay(row.apiPriceEquivalentUsd, row.pricingCoverage),
                missing ? null : Number(amount.toFixed(6)));
            }
          }
        }
        const before = await breakdown(boundary - 2, boundary - 1);
        const at = await breakdown(boundary, boundary + 1);
        assert.equal(find(before, NANO).costUsd, 0.2);
        assert.equal(find(at, NANO).costUsd, nanoPrice * 2);
        if (version >= 5) {
          assert.equal(find(before, NOVA).costUsd, 2);
          assert.equal(find(at, NOVA).costUsd, novaPrice * 2);
        }
        const work = await report();
        assert.equal(work.models.includes(NOVA), version >= 4);
        assert.equal(work.totals.unpricedEvents, window.unpricedEvents);
        assert.equal(Number(work.totals.costUsdExact), window.costUsd);
        const explainer = createLocalUsageExplainer({
          indexFile, secretFile: paths.unifiedIndexSecretFile, codexHome, clock: time.now,
          readCatalog: async () => confirmed,
        });
        const result = await explainer.query({
          schemaVersion: USAGE_EXPLAINER_SCHEMA_VERSION, plan: "pricing_coverage", period: historical ? "all" : "7d", limit: 10,
        });
        assert.equal(result.status, "available", result.errorCode);
        assert.equal(result.facts.events, window.events);
        assert.equal(result.facts.unpricedEvents, window.unpricedEvents);
        assert.equal(result.facts.costUsdExact, work.totals.costUsdExact);
        const text = JSON.stringify(result);
        assert.equal(text.includes(NOVA), version >= 4);
        assert.ok(!text.includes(FIXTURE_UNNAMED) && !text.includes(WRONG_CASE));
        return find(all, STABLE);
      },
      async close() { await app.close(); apps.delete(app); },
    };
  };
}

export async function exerciseCatalogDelivery(t, hosted = null) {
  const sequence = await (hosted ? retainedCatalogSequence() : catalogE2eSequence({ includeDisplayOnly: true }));
  const site = await publication(t, sequence, hosted?.createAssetSite);
  const start = await installation(t, site, hosted !== null);
  let companion = await start();
  await companion.refresh();
  const stable = await companion.check(null, null);
  assert.ok(stable.apiPriceEquivalentUsd > 0);
  assert.equal(site.requests.length, 0);
  let digest;
  const publish = async (version, nextDigest) => {
    if (version > 3) {
      await companion.poll();
      const held = await companion.get("catalog");
      assert.equal(held.active.manifestDigest, digest, "staging alone cannot move the desktop");
      assert.equal(held.candidate, null);
      await site.promote(version);
    }
    digest = nextDigest;
    if (version === 6 || version === 8) {
      const [head, counter] = version === 6 ? ["invalid", "signatureInvalid"] : ["old", "versionRegression"];
      await site.withInvalidHead(head, async () => {
        await companion.poll();
        const held = await companion.get("catalog");
        assert.equal(held.active.manifestVersion, version - 1);
        assert.equal(held.candidate, null);
        assert.equal(held.feed.counters[counter], 1);
      });
    }
    await companion.poll();
    if (version > 3) {
      const staged = await companion.get("catalog");
      assert.equal(staged.active.manifestVersion, version - 1);
      assert.equal(staged.candidate?.manifestDigest, digest);
    }
    await companion.refresh();
    assert.deepEqual(await companion.check(version, digest), stable);
  };
  if (hosted) {
    // Stage first. The server must verify the immutable file and finish
    // replay before the desktop sees the successor as latest.
    let next = 3;
    const served = new Set();
    let compiledRollback = false;
    let compiledHistory = false;
    const result = await hosted.runCatalogE2eReplay({
      sequence,
      async fetchImmutable(url, options) {
        const path = "/catalog/v1/manifest-" + next + ".json";
        assert.equal(url, "https://tibotattle.com" + path);
        assert.equal(options.redirect, "error");
        await site.stage(next);
        return site.fetch(TEST_FEED_ORIGIN + path, options);
      },
      observeDaily({ version, publicDaily, nowMs }) {
        const { normalizeCommunityDailySeries, projectCommunityDailyPayloadForCache } = hosted;
        const series = normalizeCommunityDailySeries(publicDaily, { nowMs });
        assert.equal(series.state, "published");
        assert.equal(series.days.length, publicDaily.days.length);
        for (const [index, day] of series.days.entries()) {
          const published = publicDaily.days[index];
          assert.equal(day.day, published.day);
          assert.equal(day.revision, published.revision);
          const spend = day.apiEquivalentSpend;
          assert.ok(spend, "the public reader retains each published spend block");
          for (const field of ["knownCostUsd", "coverage", "usageEvents", "fullyPricedUsageEvents",
            "partiallyPricedUsageEvents", "unpricedUsageEvents", "registrySha256", "pricingMethodVersion"]) {
            assert.equal(spend[field], published.payload.apiEquivalentSpend[field], field);
          }
        }
        if (version === 1) {
          assert.equal(series.catalogPricing, undefined);
          assert.ok(series.compiledCatalogPricing, "compiled pricing survives pending and completed rollback");
          compiledRollback ||= series.catalogDisclosures.some(item => item.manifestVersion === 1);
        } else {
          const signed = sequence.envelopes.find(item => item.version === version);
          assert.equal(series.catalogPricing?.manifestDigest, signed.digest);
          assert.equal(series.catalogPricing.manifestVersion, version);
          if (series.publishedCatalogPricing?.some(group => group.manifestVersion === 1)) compiledHistory = true;
        }
        served.add(version);
        assert.deepEqual(series.publishedCatalogPricing, publicDaily.publishedCatalogPricing);
        assert.deepEqual(series.compiledCatalogPricing, publicDaily.compiledCatalogPricing);
        assert.deepEqual(series.catalogDisclosures, publicDaily.catalogDisclosures ?? []);
        const cached = projectCommunityDailyPayloadForCache(publicDaily, { nowMs });
        const restored = normalizeCommunityDailySeries(cached, { nowMs, retained: true });
        assert.equal(restored.state, "published");
        assert.deepEqual(restored.catalogPricing, series.catalogPricing);
        assert.deepEqual(restored.publishedCatalogPricing, series.publishedCatalogPricing);
        assert.deepEqual(restored.compiledCatalogPricing, series.compiledCatalogPricing);
        assert.deepEqual(restored.catalogDisclosures, series.catalogDisclosures);
        assert.deepEqual(restored.days.map(day => day.apiEquivalentSpend), series.days.map(day => day.apiEquivalentSpend));
      },
      async afterReplay({ version, digest }) {
        assert.equal(version, next);
        assert.ok(served.has(version));
        await publish(version, digest);
        next += 1;
      },
    });
    assert.equal(next, 11);
    assert.ok(compiledRollback, "the public reader discloses the compiled rollback");
    assert.ok(compiledHistory, "previously compiled estimates survive re-advancement");
    assert.deepEqual(result.runs.map(row => row.version), [3, 4, 5, 6, 7, 8, 9, 10]);
  } else {
    for (const { version } of sequence.envelopes) await publish(version, await site.stage(version));
  }
  await companion.close();
  site.offline();
  companion = await start();
  await companion.poll();
  assert.deepEqual(await companion.check(10, digest), stable);
  const immutable = site.requests.filter(({ path }) => path !== "/catalog/v1/latest.json");
  assert.deepEqual(immutable.map(row => row.path), hosted
    ? sequence.envelopes.map(row => "/catalog/v1/manifest-" + row.version + ".json") : []);
  assert.equal(site.requests.length - immutable.length, 18);
  for (const { method, headers } of site.requests) {
    assert.equal(method, "GET");
    for (const key of ["authorization", "cookie", "referer", "if-none-match", "if-modified-since"]) {
      assert.equal(headers[key], undefined);
    }
  }
}
