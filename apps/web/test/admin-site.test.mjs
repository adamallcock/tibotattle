import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";

import { formatReportingTime } from "../public/ui-format.js";
import { ADMIN_MODEL_CONFIG } from "../public/telemetry-shared.generated.js";
import { COMMUNITY_ALLOWANCE_PRO20_PROMAX_NORMALIZATION } from "../public/community-data.js";
import { createAdminAllowancePreviewPayload, createAdminPro10AllowancePreviewPayload, createAdminPro20PromaxAllowancePreviewPayload, withSeptember29AdminHistory } from "./fixtures/admin-allowance.js";

const fixture = async (name) => JSON.parse(await readFile(
  new URL(`./fixtures/${name}`, import.meta.url),
  "utf8",
));
const ADMIN_READ_PATHS = [
  "/api/v1/admin/overview", "/api/v1/admin/community/allowance-preview",
  "/api/v1/admin/metrics/history", "/api/v1/admin/reconstruction-progress?detail=preparation&freshness=v1",
];

function metricsHistoryPayload() {
  return {
    schemaVersion: "admin-metrics-history-v0.3",
    generatedAt: "2026-09-07T12:00:00.000Z",
    events: Object.fromEntries([
      "participants", "webSessions", "devicePairings", "deviceCredentials", "deviceConsents",
      "uploadedChunks", "uploadedRecords", "uploadingParticipants", "acceptedUploads",
    ].map(name => [name, {
      total: 6, last24Hours: 3, previous24Hours: 2, byDayStartsAt: "2026-08-09",
      byDay: [{ day: "2026-09-05", count: 1 }, { day: "2026-09-06", count: 2 }, { day: "2026-09-07", count: 3 }],
    }])),
    downloads: { available: false, byDayStartsAt: "2026-08-09", byDay: [] },
    gauges: { snapshots: [] },
  };
}

class FakeNode {
  constructor(tag) {
    this.tag = tag;
    this.children = [];
    this.className = "";
    this.disabled = false;
    this.hidden = false;
    this.id = "";
    this.innerHTML = "";
    this.listeners = new Map();
    this.offsetHeight = 0;
    this.offsetWidth = 0;
    this.rect = { bottom: 0, left: 0, top: 0 };
    this.style = {};
    this.textContent = "";
    this.type = "";
    this.value = "";
    this.checked = false;
    this.attributes = new Map();
    this.dataset = {};
    this.parentNode = null;
    this.ownerDocument = null;
    this.classList = {
      contains: (name) => this.className.split(/\s+/u).includes(name),
      add: (...names) => { this.className = [...new Set([...this.className.split(/\s+/u).filter(Boolean), ...names])].join(" "); },
      remove: (...names) => { this.className = this.className.split(/\s+/u).filter((name) => !names.includes(name)).join(" "); },
      toggle: (name, force) => {
        const active = force ?? !this.classList.contains(name);
        this.classList[active ? "add" : "remove"](name);
        return active;
      },
    };
  }

  append(...nodes) {
    for (const node of nodes) node.parentNode = this;
    this.children.push(...nodes);
  }

  replaceChildren(...nodes) {
    for (const node of this.children) node.parentNode = null;
    this.children = [];
    this.append(...nodes);
  }

  addEventListener(type, listener) {
    this.listeners.set(type, listener);
  }

  setAttribute(name, value) {
    const copy = String(value);
    this.attributes.set(name, copy);
    if (name === "id") this.id = copy;
    if (name === "class") this.className = copy;
    if (name.startsWith("data-")) this.dataset[dataKey(name)] = copy;
  }

  getAttribute(name) {
    if (name === "class") return this.className;
    if (name.startsWith("data-")) return this.dataset[dataKey(name)] ?? null;
    return this.attributes.get(name) ?? null;
  }

  getBoundingClientRect() {
    return this.rect;
  }

  querySelectorAll(selector) {
    return this.children.flatMap(descendantNodes).filter((node) => matchesSelector(node, selector));
  }

  querySelector(selector) {
    return this.querySelectorAll(selector)[0] ?? null;
  }

  closest(selector) {
    for (let node = this; node; node = node.parentNode) {
      if (matchesSelector(node, selector)) return node;
    }
    return null;
  }

  focus() {
    if (this.disabled) return;
    this.ownerDocument.activeElement = this;
    this.listeners.get("focus")?.({ target: this });
  }
}

function dataKey(name) {
  return name.slice(5).replace(/-([a-z])/gu, (_, letter) => letter.toUpperCase());
}

// Only the tag/class/data selectors used by the real admin allowance renderer
// and these interaction checks; this is not a general browser replacement.
function matchesSimpleSelector(node, selector) {
  const attributes = [...selector.matchAll(/\[([\w-]+)(?:="([^"]*)")?\]/gu)];
  const bare = selector.replace(/\[[^\]]*\]/gu, "");
  const tag = bare.match(/^[\w-]+/u)?.[0];
  if (tag && node.tag !== tag) return false;
  for (const [, className] of bare.matchAll(/\.([\w-]+)/gu)) {
    if (!node.classList.contains(className)) return false;
  }
  for (const [, name, value] of attributes) {
    const actual = node.getAttribute(name);
    if (actual === null || (value !== undefined && value !== actual)) return false;
  }
  return true;
}

function matchesSelector(node, selector) {
  return selector.split(",").some((choice) => {
    const parts = choice.trim().split(/\s+(?![^\[]*\])/u);
    if (!matchesSimpleSelector(node, parts.pop())) return false;
    let ancestor = node.parentNode;
    while (parts.length > 0) {
      const part = parts.pop();
      while (ancestor && !matchesSimpleSelector(ancestor, part)) ancestor = ancestor.parentNode;
      if (!ancestor) return false;
      ancestor = ancestor.parentNode;
    }
    return true;
  });
}

function fakeDocument() {
  const byId = new Map([
    "notice",
    "operator-attention-badge",
    "operator-attention",
    "counts",
    "quarantine-status-badge",
    "quarantine-counts",
    "quarantine-status",
    "distribution-status",
    "distribution-counts",
    "distribution-version-rows",
    "distribution-version-empty",
    "distribution-source-status",
    "github-release-rows",
    "github-release-total-rows",
    "github-release-empty",
    "service-state",
    "ingress-status",
    "lifecycle-status",
    "snapshot-rows",
    "snapshot-empty",
    "error-groups",
    "error-empty",
    "recent-diagnostic-rows",
    "recent-diagnostic-empty",
    "diagnostic-lookup",
    "diagnostic-reference",
    "diagnostic-retention-summary",
    "audit-rows",
    "audit-empty",
    "audit-pagination",
    "audit-previous",
    "audit-next",
    "audit-page-status",
    "last-refresh",
    "refresh",
    "diagnostic-form",
    "controls-form",
    "run-maintenance",
    "maintenance-result",
    "pipeline-description",
  ].map((id) => [id, new FakeNode("div")]));
  byId.get("diagnostic-reference").value = "";
  byId.get("last-refresh").textContent = "Not loaded";
  const controls = new Map([
    "enrollment",
    "uploadRegistration",
    "processing",
    "publication",
  ].map((name) => [name, new FakeNode("input")]));

  const documentRef = {
    byId,
    activeElement: null,
    createElement(tag) {
      const node = new FakeNode(tag);
      node.ownerDocument = documentRef;
      return node;
    },
    createElementNS(_namespace, tag) {
      return this.createElement(tag);
    },
    createTextNode(value) {
      const node = this.createElement("#text");
      node.textContent = value;
      return node;
    },
    querySelector(selector) {
      const control = selector.match(/^input\[name="([^"]+)"\]$/u);
      if (control) return controls.get(control[1]);
      if (!selector.startsWith("#")) {
        return [...byId.values()].flatMap(descendantNodes)
          .find((node) => matchesSelector(node, selector)) ?? null;
      }
      assert.match(selector, /^#[\w-]+$/u);
      const node = byId.get(selector.slice(1));
      assert.ok(node, `unexpected selector: ${selector}`);
      return node;
    },
  };
  for (const node of [...byId.values(), ...controls.values()]) node.ownerDocument = documentRef;
  return documentRef;
}

function response(body) {
  return {
    ok: true,
    status: 200,
    async json() {
      return body;
    },
  };
}

function tableTexts(documentRef, id) {
  return documentRef.byId.get(id).children.map((row) =>
    row.children.map((cell) => cell.textContent));
}

function descendantNodes(node) {
  return [node, ...node.children.flatMap(descendantNodes)];
}

function reconstructionText(documentRef) {
  return descendantNodes(documentRef.byId.get("admin-reconstruction-details"))
    .map((node) => node.textContent).filter(Boolean).join(" ");
}

// Attribute values and text together, so a check for leaked digests or paths
// covers titles and labels as well as visible copy.
function reconstructionMarkup(documentRef) {
  const serialize = (node) => [
    node.tag, node.className,
    [...node.attributes].map(([name, value]) => `${name}="${value}"`).join(" "),
    node.textContent, ...node.children.map(serialize),
  ].join(" ");
  return serialize(documentRef.byId.get("admin-reconstruction-details"));
}

function metricTexts(documentRef, id) {
  return documentRef.byId.get(id).children.map((card) => [
    card.children[0].children[0].textContent,
    card.children[1].textContent,
    card.children[2].textContent,
  ]);
}

function statusTexts(documentRef, id) {
  return documentRef.byId.get(id).children.map((line) => [
    `${line.children[0].children[0].children[0].textContent}: `,
    line.children[1].textContent,
  ]);
}

function assertInfoHint(labelNode, label) {
  assert.equal(labelNode.children[0].textContent, label);
  const hint = labelNode.children[1];
  assert.equal(hint.className, "admin-info");
  const [trigger, tooltip] = hint.children;
  assert.equal(trigger.tag, "button");
  assert.equal(trigger.type, "button");
  assert.equal(trigger.textContent, "i");
  assert.equal(trigger.getAttribute("aria-label"), `Explain ${label}`);
  assert.equal(trigger.getAttribute("aria-describedby"), tooltip.id);
  assert.equal(trigger.listeners.has("mouseenter"), true);
  assert.equal(trigger.listeners.has("focus"), true);
  assert.equal(tooltip.getAttribute("role"), "tooltip");
  assert.notEqual(tooltip.textContent.trim(), "");
}

async function waitFor(predicate) {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.fail("timed out waiting for the admin view to render");
}

// The performance intake has its own route; hosts that predate it answer 404,
// which is the default here so the other tests see that host.
const PERFORMANCE_INTAKE_PATH = "/api/v1/admin/performance-intake";
function notFoundResponse() {
  return { ok: false, status: 404, async json() { return { error: { code: "NOT_FOUND" } }; } };
}

async function withAdminPage(fetchResponse, check, preferences = {}, databaseResponse = null, performanceResponse = null) {
  const databaseFixture = await fixture("admin-database-health-valid.json");
  const documentRef = fakeDocument();
  const html = await readFile(new URL("../public/admin.html", import.meta.url), "utf8");
  for (const [, id] of html.matchAll(/\bid="([\w-]+)"/gu)) {
    if (!documentRef.byId.has(id)) documentRef.byId.set(id, documentRef.createElement("div"));
  }
  for (const [, attributes, kind, label] of html.matchAll(/<button\b([^>]*data-(allowance-mode|range-days)[^>]*)>([^<]*)<\/button>/gu)) {
    const button = documentRef.createElement("button");
    for (const [, name, value] of attributes.matchAll(/([\w-]+)="([^"]*)"/gu)) button.setAttribute(name, value);
    button.textContent = label;
    documentRef.byId.get(kind === "allowance-mode" ? "admin-community-mode-controls" : "admin-community-range-controls").append(button);
  }
  documentRef.body = { classList: { contains: (name) => name === "admin-operator-page" } };
  documentRef.addEventListener = () => {};
  documentRef.querySelectorAll = () => [];
  documentRef.byId.get("notice").hidden = true;
  documentRef.byId.get("service-state").textContent = "Checking session…";
  const storedPreferences = new Map([
    ["tibotattle-admin-auto-refresh-minutes-v1", "0"],
  ]);
  for (const [key, value] of Object.entries(preferences)) storedPreferences.set(key, value);
  const windowListeners = new Map();
  const replacements = {
    document: documentRef,
    fetch: async (path, options) => path === "/api/v1/admin/database-health"
      ? databaseResponse ? databaseResponse(options) : response(databaseFixture)
      : path === PERFORMANCE_INTAKE_PATH
        ? performanceResponse ? performanceResponse(options) : notFoundResponse()
        : fetchResponse(path, options),
    window: { innerHeight: 844, innerWidth: 390, addEventListener(name, listener) { windowListeners.set(name, listener); } },
    localStorage: {
      getItem: (key) => storedPreferences.get(key) ?? null,
      setItem: (key, value) => storedPreferences.set(key, value),
    },
    // Keep actual load/refresh execution while preventing background timers
    // from outliving the isolated page and touching a later test's globals.
    setInterval: () => 0,
  };
  const descriptors = new Map(Object.keys(replacements).map((key) => [
    key, Object.getOwnPropertyDescriptor(globalThis, key),
  ]));
  for (const [key, value] of Object.entries(replacements)) {
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  }
  try {
    const moduleUrl = new URL("../public/admin.js", import.meta.url);
    moduleUrl.search = `?admin-refresh-test=${process.hrtime.bigint()}`;
    await import(moduleUrl.href);
    await new Promise(resolve => setImmediate(resolve));
    await check(documentRef, storedPreferences);
  } finally {
    windowListeners.get("pagehide")?.();
    await new Promise(resolve => setImmediate(resolve));
    for (const [key, descriptor] of descriptors) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
  }
}

function unavailableResponse() {
  return {
    ok: false,
    status: 500,
    async json() {
      return { error: { code: "INTERNAL_ERROR" } };
    },
  };
}

test("graphs and generation progress render independently while the overview is stalled", async () => {
  const progress = await fixture("admin-reconstruction-progress-valid.json");
  let finishOverview;
  const requests = [];
  await withAdminPage(async path => {
    requests.push(path);
    if (path === ADMIN_READ_PATHS[0]) return new Promise(resolve => { finishOverview = resolve; });
    if (path === ADMIN_READ_PATHS[1]) return response(createAdminAllowancePreviewPayload());
    if (path === ADMIN_READ_PATHS[2]) return response(metricsHistoryPayload());
    assert.equal(path, ADMIN_READ_PATHS[3]);
    return response(progress);
  }, async documentRef => {
    await waitFor(() => documentRef.byId.get("admin-community-status").textContent === "Admin preview available");
    assert.equal(documentRef.byId.get("growth-cards").querySelectorAll("svg.admin-sparkline").length, 8);
    assert.equal(documentRef.byId.get("admin-reconstruction-status").textContent, "Graph available · updating");
    const text = reconstructionText(documentRef);
    assert.match(text, /51 of 69 days resolved/u);
    assert.match(text, /8 of 15 account calculations complete/u);
    assert.match(text, /Active history day: 2026-09-02/u);
    assert.match(text, /Requested generation: 42 · prepared: not recorded · published: 40/u);
    assert.match(text, /Update trigger Contribution correction/u);
    assert.match(text, /Restart reason: Inputs changed/u);
    assert.doesNotMatch(text, /last good|\d+%|ETA/u);
    const meter = documentRef.byId.get("admin-reconstruction-details").querySelector("progress");
    assert.equal(meter.getAttribute("max"), "69");
    assert.equal(meter.getAttribute("value"), "51");
    await documentRef.byId.get("refresh").listeners.get("click")();
    assert.deepEqual(requests, ADMIN_READ_PATHS, "manual refresh joins the pending pass instead of overlapping it");
    finishOverview(unavailableResponse());
    await waitFor(() => !documentRef.byId.get("refresh").disabled);
    assert.equal(documentRef.byId.get("admin-community-status").textContent, "Admin preview available");
    assert.equal(documentRef.byId.get("admin-reconstruction-status").textContent, "Graph available · updating");
  });
});

test("ordinary overview reload and temporary history failures preserve the exact dated growth graphs", async () => {
  const overview = await fixture("admin-overview-valid.json");
  const history = metricsHistoryPayload();
  let historyResponse = () => response(history);
  await withAdminPage(async path => {
    if (path === ADMIN_READ_PATHS[0]) return response(overview);
    if (path === ADMIN_READ_PATHS[2]) return historyResponse();
    return unavailableResponse();
  }, async documentRef => {
    const container = documentRef.byId.get("growth-cards");
    const initial = [...container.children];
    assert.equal(initial.length, 8);
    assert.match(documentRef.byId.get("growth-status").textContent, /History through/u);
    assert.ok(documentRef.byId.get("growth-status").textContent.includes(formatReportingTime(history.generatedAt)));
    for (const next of [
      () => response(history),
      () => unavailableResponse(),
      () => ({ ok: false, status: 503, json: async () => ({ error: { code: "ADMIN_METRICS_HISTORY_STORAGE_UNAVAILABLE" } }) }),
      () => { throw new Error("synthetic network failure"); },
    ]) {
      historyResponse = next;
      await documentRef.byId.get("refresh").listeners.get("click")();
      assert.deepEqual(container.children, initial);
      assert.equal(container.querySelectorAll("svg.admin-sparkline").length, 8);
    }
    historyResponse = () => ({ ok: false, status: 503, json: async () => ({ error: { code: "ADMIN_METRICS_HISTORY_CACHE_UNAVAILABLE" } }) });
    await documentRef.byId.get("refresh").listeners.get("click")();
    assert.equal(documentRef.byId.get("growth-status").textContent, "History unavailable");
    assert.equal(container.querySelectorAll("svg.admin-sparkline").length, 0);
  });
});

test("progress refreshes remain independent, retain observed work on errors, and never invent unknown counters", async () => {
  const progress = await fixture("admin-reconstruction-progress-valid.json");
  progress.history.completeAccounts = null;
  progress.history.requiredAccounts = null;
  progress.work.restartReason = null;
  let progressReply = () => response(progress);
  await withAdminPage(async path => path === ADMIN_READ_PATHS[3] ? progressReply() : unavailableResponse(), async documentRef => {
    assert.match(reconstructionText(documentRef), /Account progress not recorded/u);
    assert.match(reconstructionText(documentRef), /Restart reason: Not recorded/u);
    assert.doesNotMatch(reconstructionText(documentRef), /0 of 0 account/u);
    progressReply = () => unavailableResponse();
    await documentRef.byId.get("refresh").listeners.get("click")();
    assert.match(reconstructionText(documentRef), /Progress refresh unavailable/u);
    assert.match(reconstructionText(documentRef), /51 of 69 days resolved/u);
    assert.ok(reconstructionText(documentRef).includes(formatReportingTime(progress.generatedAt)));
    progress.history.resolvedDays = 52;
    progress.publication.preparedGeneration = 42;
    progressReply = () => response(progress);
    await documentRef.byId.get("refresh").listeners.get("click")();
    assert.match(reconstructionText(documentRef), /52 of 69 days resolved/u);
    assert.match(reconstructionText(documentRef), /prepared: 42/u);
    assert.doesNotMatch(reconstructionText(documentRef), /Progress refresh unavailable/u);
  });
});

test("reusable source preparation advances before account completion without changing the selected refresh cadence", async () => {
  const progress = await fixture("admin-reconstruction-preparation-valid.json");
  const overview = await fixture("admin-overview-valid.json");
  const preview = createAdminAllowancePreviewPayload();
  await withAdminPage(async path => {
    if (path === ADMIN_READ_PATHS[0]) return response(overview);
    if (path === ADMIN_READ_PATHS[1]) return response(preview);
    if (path === ADMIN_READ_PATHS[3]) return response(structuredClone(progress));
    return unavailableResponse();
  }, async (documentRef, preferences) => {
    const graph = documentRef.byId.get("admin-community-allowance-result").querySelector('svg[role="img"]');
    assert.ok(graph);
    const refresh = documentRef.byId.get("auto-refresh-minutes");
    refresh.value = "5";
    refresh.listeners.get("change")();
    const text = reconstructionText(documentRef);
    assert.match(text, /Reusable source preparation 12 of 16 tracked source days complete/u);
    assert.match(text, /3 building · 1 retiring/u);
    assert.match(text, /432 saved checkpoint steps · 72,040 quota observations processed · 31,980 usage events processed/u);
    assert.match(text, /Source days span retained work, not the remaining historical window/u);
    assert.match(text, /Preparation can advance before account completion/u);
    assert.match(text, /Counts can change when work is replaced or retired/u);
    progress.preparation.completeDays = 13;
    progress.preparation.buildingDays = 2;
    progress.preparation.checkpointSteps = 512;
    progress.preparation.quotaObservations = 75104;
    progress.preparation.usageEvents = 32300;
    await documentRef.byId.get("refresh").listeners.get("click")();
    const updated = reconstructionText(documentRef);
    assert.match(updated, /13 of 16 tracked source days complete/u);
    assert.match(updated, /512 saved checkpoint steps · 75,104 quota observations processed · 32,300 usage events processed/u);
    assert.match(updated, /51 of 69 days resolved/u);
    assert.match(updated, /8 of 15 account calculations complete/u);
    assert.doesNotMatch(updated, /ETA|\d+%|15 seconds/u);
    assert.equal(refresh.value, "5");
    assert.equal(preferences.get("tibotattle-admin-auto-refresh-minutes-v1"), "5");
    assert.equal(documentRef.byId.get("admin-community-allowance-result").querySelector('svg[role="img"]'), graph);
  });
});

test("failed or malformed preparation reads retain observed progress and the published graph", async () => {
  const progress = await fixture("admin-reconstruction-preparation-valid.json");
  const overview = await fixture("admin-overview-valid.json");
  const preview = createAdminAllowancePreviewPayload();
  let progressReply = () => response(progress);
  await withAdminPage(async path => {
    if (path === ADMIN_READ_PATHS[0]) return response(overview);
    if (path === ADMIN_READ_PATHS[1]) return response(preview);
    if (path === ADMIN_READ_PATHS[3]) return progressReply();
    return unavailableResponse();
  }, async documentRef => {
    const graph = documentRef.byId.get("admin-community-allowance-result").querySelector('svg[role="img"]');
    const malformed = structuredClone(progress);
    malformed.preparation.retiringDays = -1;
    for (const next of [() => unavailableResponse(), () => response(malformed)]) {
      progressReply = next;
      await documentRef.byId.get("refresh").listeners.get("click")();
      assert.match(reconstructionText(documentRef), /Progress refresh unavailable/u);
      assert.match(reconstructionText(documentRef), /12 of 16 tracked source days complete/u);
      assert.match(reconstructionText(documentRef), /432 saved checkpoint steps/u);
      assert.ok(reconstructionText(documentRef).includes(formatReportingTime(progress.generatedAt)));
      assert.equal(documentRef.byId.get("admin-community-allowance-result").querySelector('svg[role="img"]'), graph);
    }
    progressReply = () => response(progress);
    await documentRef.byId.get("refresh").listeners.get("click")();
    assert.doesNotMatch(reconstructionText(documentRef), /Progress refresh unavailable/u);
  });
});

test("bounded or unavailable preparation counts stay unknown and legacy progress needs no preparation section", async () => {
  const progress = await fixture("admin-reconstruction-preparation-valid.json");
  progress.preparation = null;
  let progressReply = () => response(progress);
  await withAdminPage(async path => path === ADMIN_READ_PATHS[3] ? progressReply() : unavailableResponse(), async documentRef => {
    assert.match(reconstructionText(documentRef), /Reusable source preparation Preparation counters unavailable/u);
    assert.match(reconstructionText(documentRef), /unavailable or exceed the display limit; they are not zero/u);
    assert.doesNotMatch(reconstructionText(documentRef), /tracked source days complete|saved checkpoint steps|0 of 0/u);
    const legacy = await fixture("admin-reconstruction-progress-valid.json");
    progressReply = () => response(legacy);
    await documentRef.byId.get("refresh").listeners.get("click")();
    assert.match(reconstructionText(documentRef), /51 of 69 days resolved/u);
    assert.doesNotMatch(reconstructionText(documentRef), /Reusable source preparation|Preparation counters/u);
  });
});

test("the graph rebuild window renders every day, refusal and lease without inventing a result", async () => {
  const progress = await fixture("admin-reconstruction-graph-valid.json");
  let progressReply = () => response(structuredClone(progress));
  await withAdminPage(async path => path === ADMIN_READ_PATHS[3] ? progressReply() : unavailableResponse(), async documentRef => {
    const details = documentRef.byId.get("admin-reconstruction-details");
    assert.equal(documentRef.byId.get("admin-reconstruction-title").textContent, "Graph rebuild");
    assert.equal(documentRef.byId.get("admin-reconstruction-status").textContent, "Rebuilding");
    assert.equal(details.querySelectorAll(".admin-graph-day").length, 69);
    assert.deepEqual([
      details.querySelectorAll(".admin-graph-day.admin-graph-day-published").length,
      details.querySelectorAll(".admin-graph-day.admin-graph-day-complete").length,
      details.querySelectorAll(".admin-graph-day.admin-graph-day-partial").length,
      details.querySelectorAll(".admin-graph-day.admin-graph-day-none").length,
    ], [6, 2, 12, 49]);
    const cells = details.querySelectorAll(".admin-graph-day");
    assert.equal(cells[0].getAttribute("title"), "2026-07-10 · 0 ready · 0 refused · 0 unsupported · 19 missing · no results yet");
    assert.equal(cells.at(-1).getAttribute("title"), "2026-09-16 · 10 ready · 8 refused · 1 unsupported · 0 missing · published 09:41 UTC");
    assert.equal(details.querySelector(".admin-graph-strip").getAttribute("aria-label"),
      "69 days from 2026-07-10 to 2026-09-16: 6 published, 2 complete awaiting publication, 12 with some results, 49 with no results yet");
    assert.equal(details.querySelectorAll(".admin-graph-readout li").length, 69);
    assert.deepEqual(details.querySelectorAll(".admin-graph-refusals li").map(node => node.getAttribute("title")), [
      "multi_plan_window_unsupported", "supported_quota_track_unavailable",
      "downsampled_quota_limit_exceeded", "newly_coded_upstream_reason",
    ]);
    const text = reconstructionText(documentRef);
    assert.match(text, /6 of 69 days published · 2 complete, awaiting publication/u);
    assert.match(text, /Published · 6 Complete, awaiting publication · 2 Some results · 12 No results yet · 49/u);
    assert.match(text, /2026-09-11 · 10 ready · 8 refused · 1 unsupported · 0 missing · published 09:41 UTC/u);
    assert.match(text, /Today's fits 7 ready · 9 without a usable fit · 3 missing of 19 owners/u);
    assert.match(text, /A graph preview needs a result for every owner/u);
    assert.match(text, /Owners 19 active/u);
    assert.match(text, /Model graph · window spans more than one plan · 8 owners/u);
    assert.match(text, /Model graph · no supported quota track · 1 owner\b/u);
    assert.match(text, /Model graph · too many quota observations · 4 owners/u);
    assert.match(text, /Model graph · newly_coded_upstream_reason · 2 owners/u);
    assert.doesNotMatch(text, /Current fits · window spans|refused of 19 owners/u);
    assert.match(text, /In progress model day 2026-09-04/u);
    assert.match(text, /lease 4 min at last read · 3 selections pending · 1 claimed/u);
    assert.match(text, /30 stages · 598 parts · 70 MiB/u);
    assert.match(text, /Checkpoint phases: usage 12 stages, 240 parts · endpoints 10 stages, 210 parts · plan 8 stages, 148 parts/u);
    assert.match(text, /Throughput 23 results in the last hour · 208 in 6 h/u);
    assert.match(text, /1,042 results remaining/u);
    assert.match(text, /At the last 6-hour rate, about 30.1 h for the remaining result slots. This is not a completion forecast; staged work may finish unevenly/u);
    assert.match(text, /216 retained intermediate results from an earlier calculation, not a published graph/u);
    assert.doesNotMatch(text, /Account progress not recorded|Preparation counters unavailable|Update trigger|not counted/u);
    assert.doesNotMatch(reconstructionMarkup(documentRef), /[0-9a-f]{64}/iu, "no digest-like value reaches the markup");
    // A stale pass keeps the rendered window and marks the failure explicitly.
    progressReply = () => unavailableResponse();
    await documentRef.byId.get("refresh").listeners.get("click")();
    assert.match(reconstructionText(documentRef), /Progress refresh unavailable/u);
    assert.equal(details.querySelectorAll(".admin-graph-day").length, 69);
    assert.ok(reconstructionText(documentRef).includes(formatReportingTime(progress.generatedAt)));
    // The lease is measured against the read instant, never the page clock.
    progress.graph.work.leaseExpiresAt = "2026-09-17T11:50:00.000Z";
    progressReply = () => response(structuredClone(progress));
    await documentRef.byId.get("refresh").listeners.get("click")();
    assert.match(reconstructionText(documentRef), /lease expired at last read · 3 selections pending/u);
    assert.doesNotMatch(reconstructionText(documentRef), /Progress refresh unavailable/u);
  });
});

test("capped rebuild counters read as not counted rather than as zero", async () => {
  const progress = await fixture("admin-reconstruction-graph-capped.json");
  await withAdminPage(async path => path === ADMIN_READ_PATHS[3] ? response(structuredClone(progress)) : unavailableResponse(), async documentRef => {
    const details = documentRef.byId.get("admin-reconstruction-details");
    assert.equal(details.querySelectorAll(".admin-graph-day").length, 69);
    const text = reconstructionText(documentRef);
    assert.match(text, /checkpoints not counted/u);
    assert.match(text, /Throughput results in the last hour not counted · 6-hour total not counted/u);
    assert.match(text, /1,042 results remaining/u);
    assert.match(text, /No recent-rate comparison yet/u);
    assert.match(text, /retirement backlog not counted/u);
    assert.doesNotMatch(text, /0 stages|0 results in the last hour|0 in 6 h|Checkpoint phases|0 results from a previous build/u);
  });
});

test("a graph rebuild with no projection and no gap states that plainly instead of showing zeroes", async () => {
  const progress = await fixture("admin-reconstruction-graph-valid.json");
  progress.graph.throughput.estimatedHoursRemaining = null;
  progress.graph.work = {
    ...progress.graph.work, state: "queued", activeDay: null, activeMetric: null, leaseExpiresAt: null,
  };
  progress.graph.currentFits = { day: "2026-09-17", ready: 19, noFit: 0, missing: 0 };
  progress.graph.refusals = [];
  progress.graph.retirement.staleResults = 0;
  let progressReply = () => response(structuredClone(progress));
  await withAdminPage(async path => path === ADMIN_READ_PATHS[3] ? progressReply() : unavailableResponse(), async documentRef => {
    assert.equal(documentRef.byId.get("admin-reconstruction-status").textContent, "Waiting for a pass");
    const text = reconstructionText(documentRef);
    assert.match(text, /No recent-rate comparison yet/u);
    assert.match(text, /In progress Nothing claimed/u);
    assert.match(text, /no lease recorded/u);
    assert.match(text, /No refusals recorded/u);
    assert.match(text, /19 ready · 0 without a usable fit · 0 missing of 19 owners/u);
    assert.doesNotMatch(text, /A graph preview needs a result for every owner/u);
    assert.doesNotMatch(text, /awaiting retirement|retirement backlog not counted/u);
    assert.doesNotMatch(text, /h remaining at the 6-hour rate|lease 0 min|about 0 h/u);
    progress.graph.work.state = "idle";
    progressReply = () => response(structuredClone(progress));
    await documentRef.byId.get("refresh").listeners.get("click")();
    assert.equal(documentRef.byId.get("admin-reconstruction-status").textContent, "Up to date");
  });
});

test("legacy reconstruction payloads keep their own panel beside the graph rebuild view", async () => {
  const graph = await fixture("admin-reconstruction-graph-valid.json");
  const legacy = await fixture("admin-reconstruction-progress-valid.json");
  const preparation = await fixture("admin-reconstruction-preparation-valid.json");
  let progressReply = () => response(structuredClone(graph));
  await withAdminPage(async path => path === ADMIN_READ_PATHS[3] ? progressReply() : unavailableResponse(), async documentRef => {
    const details = documentRef.byId.get("admin-reconstruction-details");
    assert.equal(documentRef.byId.get("admin-reconstruction-title").textContent, "Graph rebuild");
    for (const [payload, label] of [[legacy, "v1"], [preparation, "v2"]]) {
      progressReply = () => response(structuredClone(payload));
      await documentRef.byId.get("refresh").listeners.get("click")();
      const text = reconstructionText(documentRef);
      assert.equal(documentRef.byId.get("admin-reconstruction-title").textContent, "Graph reconstruction", label);
      assert.equal(documentRef.byId.get("admin-reconstruction-status").textContent, "Graph available · updating", label);
      assert.equal(details.querySelectorAll(".admin-graph-day").length, 0, label);
      assert.match(text, /51 of 69 days resolved/u, label);
      assert.match(text, /8 of 15 account calculations complete/u, label);
      assert.match(text, /Update trigger Contribution correction/u, label);
      assert.match(text, /Restart reason: Inputs changed/u, label);
      assert.match(text, /No time estimate is available/u, label);
    }
    assert.match(reconstructionText(documentRef), /Reusable source preparation 12 of 16 tracked source days complete/u);
    progressReply = () => response(structuredClone(graph));
    await documentRef.byId.get("refresh").listeners.get("click")();
    assert.equal(documentRef.byId.get("admin-reconstruction-title").textContent, "Graph rebuild");
    assert.equal(details.querySelectorAll(".admin-graph-day").length, 69);
  });
});

test("only confirmed progress invalidation clears the graph and fences an older preview response", async () => {
  const overview = await fixture("admin-overview-valid.json");
  const progress = await fixture("admin-reconstruction-progress-valid.json");
  const preview = createAdminAllowancePreviewPayload();
  let nextPreview = () => response(preview);
  let resolveOlderPreview;
  await withAdminPage(async path => {
    if (path === ADMIN_READ_PATHS[0]) return response(overview);
    if (path === ADMIN_READ_PATHS[1]) return nextPreview();
    if (path === ADMIN_READ_PATHS[3]) return response(structuredClone(progress));
    return unavailableResponse();
  }, async documentRef => {
    const container = documentRef.byId.get("admin-community-allowance-result");
    const badge = documentRef.byId.get("admin-community-status");
    const graph = container.querySelector('svg[role="img"]');
    assert.ok(graph);
    for (const publicationState of ["ready", "empty"]) {
      progress.publication.state = publicationState;
      progress.work.state = "queued";
      nextPreview = () => ({ ok: false, status: 503, json: async () => ({ error: { code: "ADMIN_ALLOWANCE_STORAGE_UNAVAILABLE" } }) });
      await documentRef.byId.get("refresh").listeners.get("click")();
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(container.querySelector('svg[role="img"]'), graph, publicationState);
    }
    nextPreview = () => new Promise(resolve => { resolveOlderPreview = resolve; });
    await documentRef.byId.get("refresh").listeners.get("click")();
    await waitFor(() => typeof resolveOlderPreview === "function");
    progress.publication.state = "invalidated";
    progress.publication.publishedGeneration = null;
    progress.publication.publishedAt = null;
    await documentRef.byId.get("refresh").listeners.get("click")();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(badge.textContent, "Preview unavailable");
    assert.equal(container.querySelectorAll('svg[role="img"]').length, 0);
    resolveOlderPreview(response(preview));
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(container.querySelectorAll('svg[role="img"]').length, 0, "pre-invalidation read cannot restore withdrawn data");
    progress.publication.state = "ready";
    progress.publication.publishedGeneration = 42;
    progress.publication.publishedAt = progress.generatedAt;
    nextPreview = () => response(preview);
    await documentRef.byId.get("refresh").listeners.get("click")();
    await waitFor(() => badge.textContent === "Admin preview available");
    assert.equal(container.querySelectorAll('svg[role="img"]').length, 1, "a new post-invalidation confirmed read can restore the graph");
  });
});

test("an initial overview failure marks operations unavailable without inventing a successful snapshot", async () => {
  const requests = [];
  await withAdminPage(async (path) => {
    requests.push(path);
    return unavailableResponse();
  }, async (documentRef) => {
    await waitFor(() => !documentRef.byId.get("notice").hidden && !documentRef.byId.get("refresh").disabled);
    assert.deepEqual(requests, ADMIN_READ_PATHS);
    assert.equal(documentRef.byId.get("last-refresh").textContent, "Not loaded");
    assert.equal(documentRef.byId.get("service-state").textContent,
      "Refresh unavailable · no successful data loaded");
    assert.equal(documentRef.byId.get("operator-attention-badge").textContent,
      "Unavailable · not loaded");
    assert.equal(documentRef.byId.get("operator-attention-badge").className,
      "admin-source-badge admin-source-partial");
    assert.equal(documentRef.byId.get("counts").children.length, 0);
    assert.equal(documentRef.byId.get("refresh").disabled, false);
    assert.equal(documentRef.title, "• TiboTattle operations");
    assert.equal(documentRef.byId.get("notice").textContent,
      "Operations view unavailable: INTERNAL_ERROR.");
  });
});

test("overview success, failed refresh, and recovery preserve then replace the last successful data", async () => {
  const overview = await fixture("admin-overview-valid.json");
  overview.reconstruction = await fixture("admin-reconstruction-valid.json");
  const recovered = structuredClone(overview);
  recovered.generatedAt = "2026-08-18T12:00:00.000Z";
  recovered.lifecycle.lastCompletedAt = recovered.generatedAt;
  recovered.counts.contributions.acceptedLast24Hours += 1;
  recovered.reconstruction.observedAt = "2026-09-06T12:05:00.000Z";
  recovered.reconstruction.calculations.completedAccounts += 1;
  recovered.reconstruction.calculations.scanningAccounts -= 1;
  recovered.reconstruction.calculations.checkpointsWritten = 21;
  const overviewResponses = [response(overview), unavailableResponse(), response(recovered)];
  let overviewRequests = 0;
  await withAdminPage(async (path) => path === "/api/v1/admin/overview"
    ? overviewResponses[overviewRequests++]
    : unavailableResponse(), async (documentRef, storedPreferences) => {
    await waitFor(() => documentRef.byId.get("admin-community-status").textContent === "Preview unavailable"
      && documentRef.byId.get("growth-status").textContent === "History unavailable");
    const counts = metricTexts(documentRef, "counts");
    const lastRefresh = documentRef.byId.get("last-refresh").textContent;
    const preferences = [...storedPreferences];
    assert.equal(documentRef.byId.get("service-state").textContent, "production · operational");
    assert.equal(documentRef.byId.get("operator-attention-badge").textContent, "Review · 3");
    assert.match(reconstructionText(documentRef), /3 of 8 tracked accounts/u);

    await documentRef.byId.get("refresh").listeners.get("click")();
    assert.equal(overviewRequests, 2);
    assert.equal(documentRef.byId.get("service-state").textContent,
      "Refresh unavailable · showing last successful data");
    assert.equal(documentRef.byId.get("operator-attention-badge").textContent,
      "Stale · refresh unavailable");
    assert.equal(documentRef.byId.get("operator-attention-badge").className,
      "admin-source-badge admin-source-partial");
    assert.equal(documentRef.byId.get("last-refresh").textContent, lastRefresh);
    assert.deepEqual(metricTexts(documentRef, "counts"), counts);
    assert.deepEqual([...storedPreferences], preferences);
    assert.equal(documentRef.byId.get("notice").hidden, false);
    assert.equal(documentRef.byId.get("admin-reconstruction-status").textContent, "Stale · last known progress");
    assert.match(documentRef.byId.get("admin-reconstruction-progress").className, /admin-reconstruction-stale/u);
    assert.match(reconstructionText(documentRef), /3 of 8 tracked accounts/u);
    assert.match(reconstructionText(documentRef), /Refresh failed; showing the last available observation/u);
    assert.ok(reconstructionText(documentRef).includes(formatReportingTime(overview.reconstruction.observedAt)));

    await documentRef.byId.get("refresh").listeners.get("click")();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(overviewRequests, 3);
    assert.equal(documentRef.byId.get("service-state").textContent, "production · operational");
    assert.equal(documentRef.byId.get("operator-attention-badge").textContent, "Review · 3");
    assert.equal(documentRef.byId.get("operator-attention-badge").className,
      "admin-source-badge admin-source-partial");
    assert.equal(documentRef.byId.get("last-refresh").textContent, formatReportingTime(recovered.generatedAt));
    assert.notEqual(documentRef.byId.get("last-refresh").textContent, lastRefresh);
    assert.deepEqual(metricTexts(documentRef, "counts").find(([label]) => label === "Accepted uploads last 24h"),
      ["Accepted uploads last 24h", "6", "14 in the last 7 days"]);
    assert.equal(documentRef.byId.get("notice").hidden, true);
    assert.equal(documentRef.title, "• TiboTattle operations");
    assert.equal(documentRef.byId.get("admin-reconstruction-status").textContent, "Resumable calculation");
    assert.doesNotMatch(documentRef.byId.get("admin-reconstruction-progress").className, /stale/u);
    assert.match(reconstructionText(documentRef), /4 of 8 tracked accounts/u);
    assert.match(reconstructionText(documentRef), /21 checkpoint steps saved in current runs/u);
    assert.doesNotMatch(reconstructionText(documentRef), /42 checkpoint steps/u);
    assert.doesNotMatch(reconstructionText(documentRef), /Refresh failed/u);
    assert.ok(reconstructionText(documentRef).includes(formatReportingTime(recovered.reconstruction.observedAt)));
  });
});

test("an independent allowance-preview failure does not mark a successful overview stale", async () => {
  const overview = await fixture("admin-overview-valid.json");
  overview.reconstruction = await fixture("admin-reconstruction-valid.json");
  const requests = [];
  await withAdminPage(async (path) => {
    requests.push(path);
    return path === "/api/v1/admin/overview" ? response(overview) : unavailableResponse();
  }, async (documentRef) => {
    await waitFor(() => documentRef.byId.get("admin-community-status").textContent === "Preview unavailable"
      && documentRef.byId.get("growth-status").textContent === "History unavailable");
    assert.deepEqual(requests, ADMIN_READ_PATHS);
    assert.equal(documentRef.byId.get("service-state").textContent, "production · operational");
    assert.equal(documentRef.byId.get("operator-attention-badge").textContent, "Review · 3");
    assert.equal(documentRef.byId.get("operator-attention-badge").className,
      "admin-source-badge admin-source-partial");
    assert.equal(documentRef.byId.get("notice").hidden, true);
    assert.equal(documentRef.byId.get("last-refresh").textContent, formatReportingTime(overview.generatedAt));
    assert.equal(documentRef.title, "• TiboTattle operations");
    assert.equal(documentRef.byId.get("admin-reconstruction-status").textContent, "Resumable calculation");
    assert.match(reconstructionText(documentRef), /3 of 8 tracked accounts/u);
    assert.equal(documentRef.byId.get("admin-reconstruction-progress").hidden, false);
  });
});

test("reconstruction shows checkpoint acquisition separately from daily publication without new requests", async () => {
  const overview = await fixture("admin-overview-valid.json");
  overview.reconstruction = await fixture("admin-reconstruction-valid.json");
  const requests = [];
  await withAdminPage(async (path) => {
    requests.push(path);
    return path === "/api/v1/admin/overview" ? response(overview) : unavailableResponse();
  }, async (documentRef) => {
    await waitFor(() => documentRef.byId.get("growth-status").textContent === "History unavailable");
    const text = reconstructionText(documentRef);
    assert.match(text, /Daily publication waits for account calculations/u);
    assert.match(text, /Acquired checkpoints are saved calculation inputs, not ready allowance estimates/u);
    assert.match(text, /Record lookup Complete/u);
    assert.match(text, /3 of 8 tracked accounts/u);
    assert.match(text, /Preparing 1 · scanning 2 · finalizing 1 · source, window or method changed 1/u);
    assert.match(text, /42 checkpoint steps saved in current runs/u);
    assert.ok(text.includes(`Latest cached result: ${formatReportingTime(overview.reconstruction.calculations.newestResultAt)} (may be outdated)`));
    assert.doesNotMatch(text, /Lookup position/u);
    assert.match(text, /Daily publication Updating/u);
    assert.match(text, /5 pending days across all history/u);
    assert.match(text, /Last 366 days: 10 published · 7 with price data \(may be partial\)/u);
    assert.match(text, /maintenance lock held/u);
    assert.doesNotMatch(text, /maintenance running/u);
    assert.match(text, /no time estimate is available/u);
    assert.doesNotMatch(text, /\d+%|ETA/u);
    const meters = descendantNodes(documentRef.byId.get("admin-reconstruction-details"))
      .filter((node) => node.tag === "progress");
    assert.equal(meters.length, 1);
    assert.equal(meters[0].getAttribute("max"), "8");
    assert.equal(meters[0].getAttribute("value"), "3");
    assert.equal(meters[0].getAttribute("aria-label"), "Account checkpoint acquisition");
    assert.equal(meters[0].getAttribute("aria-valuetext"), "3 of 8 tracked accounts have acquired checkpoints");
    assert.equal(meters[0].getAttribute("aria-describedby"), "admin-reconstruction-explanation");
    assert.deepEqual(requests, ADMIN_READ_PATHS);
  });
});

test("unavailable, legacy missing and malformed reconstruction stay isolated from a valid overview", async () => {
  for (const kind of ["unavailable", "missing", "malformed"]) {
    const overview = await fixture("admin-overview-valid.json");
    if (kind === "unavailable") overview.reconstruction = {
      schemaVersion: "admin-reconstruction-progress-v0.1", status: "unavailable",
      observedAt: "2026-09-06T12:00:00.000Z", mode: "unknown",
    };
    if (kind === "malformed") {
      overview.reconstruction = await fixture("admin-reconstruction-valid.json");
      overview.reconstruction.calculations.completedAccounts = 100;
    }
    await withAdminPage(async (path) => path === "/api/v1/admin/overview"
      ? response(overview) : unavailableResponse(), async (documentRef) => {
      await waitFor(() => documentRef.byId.get("growth-status").textContent === "History unavailable");
      assert.equal(documentRef.byId.get("service-state").textContent, "production · operational", kind);
      assert.equal(documentRef.byId.get("notice").hidden, true, kind);
      assert.equal(documentRef.byId.get("admin-reconstruction-status").textContent, "Progress unavailable", kind);
      assert.match(reconstructionText(documentRef), /Missing progress does not mean there is no work remaining/u, kind);
      assert.doesNotMatch(reconstructionText(documentRef), /0 tracked|0 pending|0 published/u, kind);
      assert.equal(descendantNodes(documentRef.byId.get("admin-reconstruction-details"))
        .some((node) => node.tag === "progress"), false, kind);
    });
  }
});

test("paused and bounded reconstruction qualifies account and daily counts", async () => {
  const overview = await fixture("admin-overview-valid.json");
  overview.reconstruction = await fixture("admin-reconstruction-valid.json");
  overview.reconstruction.mode = "paused";
  overview.reconstruction.lookup.complete = false;
  overview.reconstruction.lookup.lastRecordId = 600;
  overview.reconstruction.calculations.bounded = true;
  overview.reconstruction.maintenance.running = false;
  overview.reconstruction.publication.pendingDaysBounded = true;
  await withAdminPage(async (path) => path === "/api/v1/admin/overview"
    ? response(overview) : unavailableResponse(), async (documentRef) => {
    await waitFor(() => documentRef.byId.get("growth-status").textContent === "History unavailable");
    assert.equal(documentRef.byId.get("admin-reconstruction-status").textContent, "Paused");
    assert.match(reconstructionText(documentRef), /Record lookup In progress/u);
    assert.match(reconstructionText(documentRef), /Lookup position: 600 \/ 1,200\. Positions may have gaps; not a processed-record count/u);
    assert.match(reconstructionText(documentRef), /3 of 8 shown tracked accounts/u);
    assert.match(reconstructionText(documentRef), /At least 8 tracked accounts; the meter covers only those shown, not overall completion/u);
    assert.match(reconstructionText(documentRef), /At least 5 pending days/u);
    assert.match(reconstructionText(documentRef), /Paused · maintenance idle/u);
  });
});

test("zero tracked reconstruction accounts show recorded zeros without an indeterminate completion meter", async () => {
  const overview = await fixture("admin-overview-valid.json");
  overview.reconstruction = await fixture("admin-reconstruction-valid.json");
  for (const key of ["trackedAccounts", "completedAccounts", "preparingAccounts", "scanningAccounts", "finalizingAccounts", "sourceChangedAccounts", "checkpointsWritten"]) {
    overview.reconstruction.calculations[key] = 0;
  }
  overview.reconstruction.calculations.newestResultAt = null;
  overview.reconstruction.maintenance = { running: false, lastRunAt: null, leaseExpiresAt: null };
  overview.reconstruction.publication = {
    state: "unknown", pendingDays: 0, pendingDaysBounded: false, publishedDays: 0,
    pricedDays: 0, latestPublishedAt: null,
  };
  await withAdminPage(async (path) => path === "/api/v1/admin/overview"
    ? response(overview) : unavailableResponse(), async (documentRef) => {
    await waitFor(() => documentRef.byId.get("growth-status").textContent === "History unavailable");
    assert.match(reconstructionText(documentRef), /0 of 0 tracked accounts/u);
    assert.match(reconstructionText(documentRef), /0 pending days across all history/u);
    assert.match(reconstructionText(documentRef), /Last 366 days: 0 published/u);
    assert.match(reconstructionText(documentRef), /State unknown/u);
    assert.match(reconstructionText(documentRef), /Latest cached result: not recorded/u);
    assert.match(reconstructionText(documentRef), /last run not recorded · latest publication not recorded/u);
    assert.equal(descendantNodes(documentRef.byId.get("admin-reconstruction-details"))
      .some((node) => node.tag === "progress"), false);
  });
});

test("admin tables preserve row order, text rendering, and empty states", async () => {
  const overview = await fixture("admin-overview-valid.json");
  overview.errors.groups[0].routeClass = "<route-class>";
  overview.audit.push({
    action: "set_collection_controls",
    outcome: "failure",
    details: {
      code: "ADMIN_ACTION_CONFLICT",
      expectedRevision: 6,
      revision: 7,
    },
    createdAt: "2026-08-02T11:30:00.000Z",
  });
  overview.audit.push({
    action: "set_collection_controls",
    outcome: "failure",
    createdAt: "2026-08-02T11:15:00.000Z",
  });
  overview.audit[0].details = {
    code: "MAINTENANCE_INCOMPLETE",
    lifecycleComplete: true,
    quarantineReconciliationComplete: false,
    expiredIdentityHandoffsPurged: 0,
    expiredIdentityHandoffPurgeComplete: true,
    aggregateRebuildComplete: true,
    publicationEnabled: true,
    message: "<details>",
  };
  const emptyOverview = {
    ...overview,
    snapshots: [],
    ingress: null,
    distribution: {
      ...overview.distribution,
      cloudflare: {
        status: "unavailable",
        reasonCode: "ANALYTICS_UNAVAILABLE",
        sampled: null,
        bounded: null,
        window: null,
        activeSourceAddresses: null,
        preflight: null,
        sparkleChecks: null,
        electronChecks: null,
        sparkleDownloads: null,
        currentVersion: null,
        currentVersionSourceAddresses: null,
        observedVersions: [],
        observedVersionsBounded: false,
      },
      github: {
        ...overview.distribution.github,
        status: "unavailable",
        reasonCode: "GITHUB_UNAVAILABLE",
        release: null,
        summary: null,
        releases: [],
        releasesBounded: false,
        history: {
          firstObservedAt: null,
          previousObservedAt: null,
          latestObservedAt: null,
          dmgDownloadsSincePrevious: null,
          counterRegressions: 0,
        },
      },
    },
    errors: { ...overview.errors, groups: [], recentDiagnostics: [] },
    audit: [],
  };
  const githubUnavailableOverview = {
    ...overview,
    distribution: {
      ...overview.distribution,
      github: {
        ...overview.distribution.github,
        status: "unavailable",
        reasonCode: "GITHUB_UNAVAILABLE",
        release: null,
        summary: null,
        releases: [],
        releasesBounded: false,
        history: {
          firstObservedAt: null,
          previousObservedAt: null,
          latestObservedAt: null,
          dmgDownloadsSincePrevious: null,
          counterRegressions: 0,
        },
      },
    },
  };
  const alertOverview = {
    ...overview,
    collection: {
      state: "contained",
      revision: overview.collection.revision + 1,
      enrollment: false,
      uploadRegistration: false,
      processing: false,
      publication: false,
    },
  };
  const typedOverview = structuredClone(overview);
  typedOverview.schemaVersion = "admin-overview-v0.5";
  typedOverview.service.telemetryStorageMode = "typed";
  typedOverview.snapshots = [];
  typedOverview.pendingHistoricalRebuilds = null;
  typedOverview.pendingHistoricalRebuildsBounded = null;
  typedOverview.historicalPublication = {
    publishedDays: 69,
    publishedDaysBounded: false,
    latestEvidenceDay: "2026-08-16",
    latestComputedAt: "2026-08-17T11:55:00.000Z",
    previewState: "current",
    previewGeneratedAt: "2026-08-17T11:56:00.000Z",
  };
  // The admin host authenticates from the Cloudflare Access JWT and sends the
  // x-usage-monitor-admin CSRF header, so load() no longer pre-fetches a session
  // token — each load is a single /api/v1/admin/overview request.
  const responses = [
    overview,
    githubUnavailableOverview,
    emptyOverview,
    alertOverview,
    typedOverview,
  ];
  let fetchCount = 0;
  const documentRef = fakeDocument();
  const previousDocument = globalThis.document;
  const previousFetch = globalThis.fetch;
  const previousWindow = globalThis.window;
  globalThis.document = documentRef;
  globalThis.fetch = async () => response(responses[fetchCount++]);
  globalThis.window = { innerHeight: 844, innerWidth: 390 };

  try {
    const moduleUrl = new URL("../public/admin.js", import.meta.url);
    moduleUrl.search = `?admin-site-test=${Date.now()}`;
    await import(moduleUrl.href);
    await waitFor(() => documentRef.byId.get("last-refresh").textContent !== "Not loaded");

    const errorGroup = overview.errors.groups[0];
    assert.deepEqual(tableTexts(documentRef, "error-groups"), [[
      "<route-class>",
      errorGroup.errorCode,
      String(errorGroup.status),
      `${errorGroup.occurrences} (${errorGroup.ratePerDay}/day)`,
      formatReportingTime(errorGroup.latestAt),
    ]]);
    assert.equal(documentRef.byId.get("error-groups").children[0].children[0].innerHTML, "");

    const snapshot = overview.snapshots[0];
    assert.deepEqual(tableTexts(documentRef, "snapshot-rows"), [[
      snapshot.snapshotId,
      `${snapshot.weekStart.slice(0, 10)} → ${snapshot.weekEnd.slice(0, 10)}`,
      snapshot.releaseState,
      formatReportingTime(snapshot.releasedAt),
    ]]);

    assert.deepEqual(tableTexts(documentRef, "distribution-version-rows"), [
      ["Native", "macOS · Apple silicon", "0.1.12", "66%", "19", "64"],
      ["Electron", "macOS · Intel", "0.1.23", "24%", "7", "12"],
      ["Native", "macOS · Apple silicon", "0.1.11", "17%", "5", "9"],
      ["Electron", "Windows", "0.1.23", "14%", "4", "8"],
      ["Electron", "Linux", "Unknown", "7%", "2", "3"],
    ]);
    assert.deepEqual(
      metricTexts(documentRef, "distribution-counts"),
      [
        ["Active-install proxy", "19", "Last 24h above · 29 distinct source addresses/7d"],
        ["App preflight call-ins", "22", "Last 24h above · 16 addresses · 78 requests/7d"],
        ["Sparkle update checks", "14", "Last 24h above · 13 addresses · 40 checks/7d"],
        ["Electron update checks", "11", "Last 24h above · 9 addresses · 23 checks/7d"],
        ["Sparkle artifact fetches", "3", "Last 24h above · 3 addresses · 3 fetches/7d"],
        ["Latest GitHub tag match", "18", "v0.1.12 · last 24h above · 19 addresses/7d"],
        ["GitHub DMG downloads", "110", "2 releases · 3 DMG assets · all time"],
        ["GitHub DMG downloads since prior snapshot", "6", `${formatReportingTime("2026-08-16T12:00:00.000Z")} → ${formatReportingTime("2026-08-17T12:00:00.000Z")}`],
      ],
    );
    assert.deepEqual(tableTexts(documentRef, "github-release-rows"), [
      ["v0.1.12", "Stable", "88", "0", "7", "6", "101", formatReportingTime("2026-08-15T18:00:00.000Z")],
      ["v0.1.11", "Stable", "22", "—", "—", "—", "22", formatReportingTime("2026-08-01T18:00:00.000Z")],
    ]);
    assert.deepEqual(tableTexts(documentRef, "github-release-total-rows"), [
      ["Grand total · all 2 releases", "All versions", "110", "0", "7", "6", "123", "All time"],
    ]);

    assert.deepEqual(
      metricTexts(documentRef, "counts").at(-1),
      ["Upload safety registrations", "110", "110 recent · 0 due"],
    );
    for (const id of ["counts", "quarantine-counts", "distribution-counts"]) {
      for (const card of documentRef.byId.get(id).children) {
        assertInfoHint(card.children[0], card.children[0].children[0].textContent);
        assert.equal(card.children.length, 4, `${id} card is missing recent history`);
        assert.match(card.children[3].className, /admin-sparkline-shell/u);
      }
    }
    const narrowHint = documentRef.byId.get("counts").children[0].children[0]
      .children[1];
    const [narrowTrigger, narrowTooltip] = narrowHint.children;
    narrowTrigger.rect = { bottom: 418, left: 370, top: 400 };
    narrowTooltip.offsetHeight = 100;
    narrowTooltip.offsetWidth = 260;
    narrowTrigger.listeners.get("focus")();
    assert.deepEqual(narrowTooltip.style, { left: "118px", top: "426px" });
    assert.equal(
      documentRef.byId.get("operator-attention-badge").textContent,
      "No action indicated",
    );
    assert.deepEqual(
      documentRef.byId.get("operator-attention").children[0].children[1].children
        .map((node) => node.textContent),
      [
        "No current action is indicated by this snapshot",
        "Collection is operational, no reconciliation or rebuild work is due, first-party activity evidence is available, and no sampled 5xx group has a retained event in the last 24 hours. This is not an uptime or end-to-end readiness check.",
      ],
    );
    assert.equal(
      documentRef.byId.get("quarantine-status-badge").textContent,
      "Healthy · settling",
    );
    assert.deepEqual(
      metricTexts(documentRef, "quarantine-counts"),
      [
        ["Recent registrations", "110", "normal 60-minute safety window"],
        ["Due and referenced", "0", "valid objects; temporary markers should clear"],
        ["Due and unreferenced", "0", "orphan candidates scheduled for safe deletion"],
      ],
    );
    assert.deepEqual(
      statusTexts(documentRef, "quarantine-status").slice(0, 7),
      [
        ["Pending registrations: ", "110"],
        ["Oldest registration: ", formatReportingTime(overview.quarantine.oldestRegisteredAt)],
        ["Newest registration: ", formatReportingTime(overview.quarantine.newestRegisteredAt)],
        ["Next registration becomes due: ", formatReportingTime(overview.quarantine.nextEligibleAt)],
        ["Eligible cutoff now: ", formatReportingTime(overview.quarantine.cutoffAt)],
        ["Last reconciliation: ", formatReportingTime(overview.reconciliation.lastCompletedAt)],
        ["Last pass cutoff: ", formatReportingTime(overview.reconciliation.cutoffAt)],
      ],
    );
    for (const line of documentRef.byId.get("quarantine-status").children) {
      const labelNode = line.children[0].children[0];
      assertInfoHint(labelNode, labelNode.children[0].textContent);
    }
    for (const id of ["distribution-source-status", "ingress-status", "lifecycle-status"]) {
      for (const line of documentRef.byId.get(id).children) {
        const labelNode = line.children[0].children[0];
        assertInfoHint(labelNode, labelNode.children[0].textContent);
      }
    }

    const diagnostic = overview.errors.recentDiagnostics[0];
    assert.deepEqual(tableTexts(documentRef, "recent-diagnostic-rows"), [[
      diagnostic.requestId,
      diagnostic.routeClass,
      diagnostic.errorCode,
      String(diagnostic.status),
      formatReportingTime(diagnostic.occurredAt),
    ]]);

    const ingress = overview.ingress;
    assert.deepEqual(
      statusTexts(documentRef, "ingress-status"),
      [
        ["Active leases: ", `${ingress.activeLeases} of ${ingress.maximumConcurrent}`],
        ["Available start tokens: ", `${ingress.availableStartTokens} of ${ingress.burst}`],
        ["Concurrency denials: ", String(ingress.concurrencyDenials)],
        ["Start-rate denials: ", String(ingress.startRateDenials)],
        ["Last denied: ", formatReportingTime(ingress.lastDeniedAt)],
      ],
    );
    assert.deepEqual(
      statusTexts(documentRef, "lifecycle-status").slice(3, 8),
      [
        ["Latest accepted upload: ", formatReportingTime(overview.counts.contributions.latestAcceptedAt)],
        ["Weekly rebuild queue: ", String(overview.pendingHistoricalRebuilds)],
        ["Daily rebuild queue: ", String(overview.dailyPublication.pendingRebuilds)],
        ["Latest daily evidence: ", overview.dailyPublication.latestEvidenceDay],
        ["Latest daily publication: ", formatReportingTime(overview.dailyPublication.latestReleasedAt)],
      ],
    );

    const auditRows = documentRef.byId.get("audit-rows").children;
    assert.equal(auditRows.length, 3);
    const maintenanceRow = auditRows[0];
    assertInfoHint(maintenanceRow.children[0].children[0], "Maintenance pass");
    assert.equal(maintenanceRow.children[0].getAttribute("data-label"), "Action");
    assert.equal(maintenanceRow.children[1].children[0].children[0].textContent, "Follow-up needed");
    assert.equal(maintenanceRow.children[1].getAttribute("data-label"), "Result");
    assert.equal(maintenanceRow.children[1].children[0].children[1].children[1].textContent.includes("bounded maintenance"), true);
    assert.equal(
      maintenanceRow.children[2].children[0].textContent,
      "The pass ran, but upload-object reconciliation still has eligible work remaining. Another bounded pass may finish it.",
    );
    assert.equal(maintenanceRow.children[2].children[0].textContent.includes("{"), false);
    assert.equal(maintenanceRow.children[2].getAttribute("data-label"), "What happened");
    const maintenanceDetails = maintenanceRow.children[2].children[1];
    assert.equal(maintenanceDetails.tag, "details");
    assert.equal(maintenanceDetails.children[0].textContent, "Technical fields (10)");
    const detailList = maintenanceDetails.children[1];
    const detailValues = detailList.children.filter((node) => node.tag === "dd");
    assert.equal(detailValues.at(-1).textContent, "<details>");
    assert.equal(detailValues.at(-1).innerHTML, "");
    const detailLabels = detailList.children.filter((node) => node.tag === "dt");
    for (const label of detailLabels) {
      assertInfoHint(label.children[0], label.children[0].children[0].textContent);
    }
    assert.equal(
      maintenanceRow.children[3].children[0].textContent,
      formatReportingTime(overview.audit[0].createdAt),
    );
    assert.equal(
      maintenanceRow.children[3].children[0].getAttribute("datetime"),
      overview.audit[0].createdAt,
    );

    const controlsRow = auditRows[1];
    assertInfoHint(controlsRow.children[0].children[0], "Collection controls");
    assert.equal(controlsRow.children[1].children[0].children[0].textContent, "Failed");
    assert.equal(
      controlsRow.children[2].children[0].textContent,
      "The change was not applied because the dashboard used an older control revision. Refresh the page before trying again.",
    );
    assert.equal(
      controlsRow.children[2].children[1].children[0].textContent,
      "Technical fields (5)",
    );
    const noDetailsRow = auditRows[2];
    assert.equal(noDetailsRow.children[1].children[0].children[0].textContent, "Failed");
    assert.equal(
      noDetailsRow.children[2].children[0].textContent,
      "The collection-control change failed before it produced a usable result.",
    );
    assert.equal(documentRef.byId.get("snapshot-empty").hidden, true);
    assert.equal(documentRef.byId.get("error-empty").hidden, true);
    assert.equal(documentRef.byId.get("recent-diagnostic-empty").hidden, true);
    assert.equal(documentRef.byId.get("audit-empty").hidden, true);

    await documentRef.byId.get("refresh").listeners.get("click")();
    assert.equal(fetchCount, 2);
    assert.equal(
      documentRef.byId.get("distribution-status").textContent,
      "Activity available · GitHub unavailable",
    );
    assert.deepEqual(
      metricTexts(documentRef, "distribution-counts").at(-2),
      [
        "GitHub DMG downloads",
        "—",
        "unavailable from GitHub; activity counts are unaffected",
      ],
    );
    assert.equal(
      documentRef.byId.get("operator-attention-badge").textContent,
      "Review · 1",
    );
    assert.equal(
      statusTexts(documentRef, "distribution-source-status").some((line) =>
        line[0] === "GitHub releases: " && line[1] === "unavailable"),
      true,
    );

    await documentRef.byId.get("refresh").listeners.get("click")();
    assert.equal(fetchCount, 3);
    assert.deepEqual(tableTexts(documentRef, "error-groups"), []);
    assert.deepEqual(tableTexts(documentRef, "snapshot-rows"), []);
    assert.deepEqual(tableTexts(documentRef, "audit-rows"), []);
    assert.deepEqual(tableTexts(documentRef, "recent-diagnostic-rows"), []);
    assert.deepEqual(tableTexts(documentRef, "distribution-version-rows"), []);
    assert.equal(documentRef.byId.get("snapshot-empty").hidden, false);
    assert.equal(documentRef.byId.get("error-empty").hidden, false);
    assert.equal(documentRef.byId.get("recent-diagnostic-empty").hidden, false);
    assert.equal(documentRef.byId.get("distribution-version-empty").hidden, false);
    assert.equal(documentRef.byId.get("audit-empty").hidden, false);
    assert.equal(
      documentRef.byId.get("distribution-status").textContent,
      "Activity evidence unavailable",
    );
    assert.equal(
      documentRef.byId.get("operator-attention-badge").textContent,
      "Review · 2",
    );
    assert.deepEqual(
      documentRef.byId.get("operator-attention").children[0].children[1].children
        .map((node) => node.textContent),
      [
        "Operational evidence is incomplete",
        "Upload protection status and first-party app activity analytics could not be refreshed.",
      ],
    );
    assert.deepEqual(
      statusTexts(documentRef, "ingress-status"),
      [[
        "Upload ingress budget: ",
        "unavailable — the budget binding is not configured or unreachable",
      ]],
    );

    await documentRef.byId.get("refresh").listeners.get("click")();
    assert.equal(fetchCount, 4);
    assert.equal(
      documentRef.byId.get("operator-attention-badge").textContent,
      "Action required · 1",
    );
    assert.deepEqual(
      documentRef.byId.get("operator-attention").children[0].children[1].children
        .map((node) => node.textContent),
      [
        "Collection is contained",
        "enrollment, upload registration, processing, publication are disabled.",
      ],
    );

    await documentRef.byId.get("refresh").listeners.get("click")();
    assert.equal(fetchCount, 5);
    assert.deepEqual(
      statusTexts(documentRef, "lifecycle-status").slice(3, 10),
      [
        ["Latest accepted upload: ", formatReportingTime(typedOverview.counts.contributions.latestAcceptedAt)],
        ["Historical model days: ", "69"],
        ["Latest historical evidence: ", "2026-08-16"],
        ["Latest historical calculation: ", formatReportingTime("2026-08-17T11:55:00.000Z")],
        ["Historical graph preview: ", `current · ${formatReportingTime("2026-08-17T11:56:00.000Z")}`],
        ["Daily rebuild queue: ", String(typedOverview.dailyPublication.pendingRebuilds)],
        ["Latest daily evidence: ", typedOverview.dailyPublication.latestEvidenceDay],
      ],
    );
    assert.equal(
      documentRef.byId.get("snapshot-empty").textContent,
      "Typed analytics publishes dated model history instead of legacy weekly snapshots.",
    );
  } finally {
    if (previousDocument === undefined) delete globalThis.document;
    else globalThis.document = previousDocument;
    if (previousFetch === undefined) delete globalThis.fetch;
    else globalThis.fetch = previousFetch;
    if (previousWindow === undefined) delete globalThis.window;
    else globalThis.window = previousWindow;
  }
});

test("the owner dashboard keeps the merge trial private and separate from the public graph", async () => {
  const [source, html] = await Promise.all([
    readFile(new URL("../public/admin.js", import.meta.url), "utf8"),
    readFile(new URL("../public/admin.html", import.meta.url), "utf8"),
  ]);
  assert.match(
    source,
    /request\("\/api\/v1\/admin\/community\/allowance-preview", \{ signal \}\)/u,
  );
  assert.match(source, /projectAdminAllowancePreview/u);
  assert.doesNotMatch(source, /PublicCommunityClient/u);
  assert.doesNotMatch(source, /renderCommunityAllowanceSection/u);
  assert.match(html, /data-allowance-mode="combined"[^>]*>Combined</u);
  assert.match(html, /data-allowance-mode="plans"[^>]*>By plan</u);
  assert.match(html, /data-allowance-mode="models"[^>]*>By model</u);
  assert.match(html, /class="community-allowance">[\s\S]*id="admin-reconstruction-progress"[\s\S]*id="admin-community-allowance-result"/u);
  assert.match(html, /id="admin-reconstruction-progress" aria-labelledby="admin-reconstruction-title"/u);
  assert.match(html, /id="admin-reconstruction-status" role="status"/u);
  assert.doesNotMatch(html, /same published community graph/u);
});

async function withAllowancePage(preview, check) {
  const overview = await fixture("admin-overview-valid.json");
  const requests = [];
  await withAdminPage(async (path, options) => {
    assert.equal(options?.method ?? "GET", "GET", "allowance UI interactions must remain read-only");
    requests.push(path);
    if (path === "/api/v1/admin/overview") return response(overview);
    if (path === "/api/v1/admin/community/allowance-preview") return response(preview);
    assert.ok(ADMIN_READ_PATHS.slice(2).includes(path), "never call a public or unapproved endpoint");
    return unavailableResponse();
  }, async (documentRef) => {
    await waitFor(() => documentRef.byId.get("admin-community-status").textContent === "Admin preview available"
      && documentRef.byId.get("growth-status").textContent === "History unavailable");
    await check(documentRef);
    assert.deepEqual(requests, ADMIN_READ_PATHS);
  });
}

function selectAllowanceControl(documentRef, id, selector) {
  const group = documentRef.byId.get(id);
  const button = group.querySelector(selector);
  assert.ok(button, `control exists: ${selector}`);
  group.listeners.get("click")({ target: button });
  return button;
}

function allowanceNodes(documentRef, selector) {
  return documentRef.byId.get("admin-community-allowance-result").querySelectorAll(selector);
}

test("admin refresh preserves the exact allowance DOM on transport failures and replaces it on recovery", async () => {
  const overview = await fixture("admin-overview-valid.json");
  const preview = createAdminAllowancePreviewPayload();
  let nextPreview = async () => response(preview);
  let previewRequests = 0;
  await withAdminPage(async (path, options) => {
    assert.equal(options.method ?? "GET", "GET");
    if (path === "/api/v1/admin/overview") return response(overview);
    if (path === "/api/v1/admin/community/allowance-preview") {
      previewRequests += 1;
      return nextPreview();
    }
    assert.ok(ADMIN_READ_PATHS.slice(2).includes(path));
    return unavailableResponse();
  }, async documentRef => {
    const badge = documentRef.byId.get("admin-community-status");
    await waitFor(() => badge.textContent === "Admin preview available");
    selectAllowanceControl(documentRef, "admin-community-mode-controls", 'button[data-allowance-mode="plans"]');
    const container = documentRef.byId.get("admin-community-allowance-result");
    const plan = container.querySelector('button[data-allowance-plan="prolite"]');
    container.listeners.get("click")({ target: plan });
    const focused = documentRef.activeElement;
    const graph = container.querySelector('svg[role="img"]');
    const children = [...container.children];
    const text = descendantNodes(container).map(node => node.textContent).join(" ");
    let expectedRequests = 1;
    for (const failure of [
      async () => { throw new TypeError("fixture-private-transport-detail"); },
      async () => unavailableResponse(),
      async () => ({ ok: false, status: 503, json: async () => ({ error: { code: "BACKEND_STORAGE_UNAVAILABLE" } }) }),
      async () => ({ ok: false, status: 503, json: async () => ({ error: { code: "ADMIN_ALLOWANCE_STORAGE_UNAVAILABLE" } }) }),
      async () => ({ ok: true, status: 200, json: async () => { throw new SyntaxError("fixture-malformed-payload"); } }),
      async () => ({ ok: false, status: 502, json: async () => { throw new SyntaxError("fixture-proxy-html"); } }),
      async () => ({ ok: false, status: 504, json: async () => null }),
    ]) {
      nextPreview = failure;
      await documentRef.byId.get("refresh").listeners.get("click")();
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(previewRequests, ++expectedRequests);
      assert.equal(badge.textContent, "Refresh failed · previous preview");
      assert.match(documentRef.byId.get("admin-community-freshness").textContent, /Refresh failed/u);
      assert.equal(container.querySelector('svg[role="img"]'), graph);
      assert.deepEqual(container.children, children);
      assert.equal(documentRef.activeElement, focused);
      assert.equal(focused.getAttribute("aria-pressed"), "true");
      assert.equal(descendantNodes(container).map(node => node.textContent).join(" "), text);
      assert.doesNotMatch(text, /last good|updating|fixture-private-transport-detail|fixture-proxy-html/iu);
    }
    const recovered = structuredClone(preview);
    recovered.days.at(-1).byPlanType.pro.centralUsd += 10;
    nextPreview = async () => response(recovered);
    await documentRef.byId.get("refresh").listeners.get("click")();
    await waitFor(() => container.querySelector('svg[role="img"]') !== graph);
    assert.equal(badge.textContent, "Admin preview available");
    assert.equal(container.querySelector('button[data-allowance-plan="prolite"]').getAttribute("aria-pressed"), "true");
    assert.equal(container.querySelector(".allowance-summary-value").textContent, "$2,129");
  });
});

test("admin refresh removes allowance graphs on authoritative refusals, unavailable states and malformed payloads", async () => {
  const overview = await fixture("admin-overview-valid.json");
  const preview = createAdminAllowancePreviewPayload();
  let nextPreview = async () => response(preview);
  await withAdminPage(async path => {
    if (path === "/api/v1/admin/overview") return response(overview);
    if (path === "/api/v1/admin/community/allowance-preview") return nextPreview();
    assert.ok(ADMIN_READ_PATHS.slice(2).includes(path));
    return unavailableResponse();
  }, async documentRef => {
    const badge = documentRef.byId.get("admin-community-status");
    const container = documentRef.byId.get("admin-community-allowance-result");
    const refresh = async () => {
      await documentRef.byId.get("refresh").listeners.get("click")();
      await new Promise(resolve => setImmediate(resolve));
    };
    await waitFor(() => badge.textContent === "Admin preview available");
    const errorResponse = (status, code) => async () => ({
      ok: false, status, json: async () => ({ error: { code, httpStatus: 503 } }),
    });
    for (const refusal of [
      errorResponse(401, "AUTH_REQUIRED"),
      errorResponse(403, "INTERNAL_ERROR"),
      errorResponse(404, "NOT_FOUND"),
      errorResponse(503, "ADMIN_ALLOWANCE_CACHE_UNAVAILABLE"),
      errorResponse(503, "PUBLICATION_DISABLED"),
      errorResponse(503, "ADMIN_NOT_CONFIGURED"),
      errorResponse(503, "UNREVIEWED_SERVER_REFUSAL"),
      async () => response({ status: "updating" }),
      async () => response({ status: "unavailable" }),
      async () => response({ ...preview, days: "malformed" }),
    ]) {
      assert.equal(badge.textContent, "Admin preview available");
      assert.equal(container.querySelectorAll('svg[role="img"]').length, 1);
      nextPreview = refusal;
      await refresh();
      assert.equal(badge.textContent, "Preview unavailable");
      assert.equal(container.querySelectorAll('svg[role="img"]').length, 0);
      nextPreview = async () => unavailableResponse();
      await refresh();
      assert.equal(badge.textContent, "Preview unavailable", "a later transport failure cannot resurrect invalidated data");
      nextPreview = async () => response(preview);
      await refresh();
    }
  });
});

test("overview access refusal clears the allowance graph and a delayed older preview cannot restore it", async () => {
  const overview = await fixture("admin-overview-valid.json");
  const preview = createAdminAllowancePreviewPayload();
  let nextOverview = async () => response(overview);
  let nextPreview = async () => response(preview);
  let resolveOlderPreview;
  await withAdminPage(async path => {
    if (path === "/api/v1/admin/overview") return nextOverview();
    if (path === "/api/v1/admin/community/allowance-preview") return nextPreview();
    assert.ok(ADMIN_READ_PATHS.slice(2).includes(path));
    return unavailableResponse();
  }, async documentRef => {
    const badge = documentRef.byId.get("admin-community-status");
    const container = documentRef.byId.get("admin-community-allowance-result");
    await waitFor(() => badge.textContent === "Admin preview available");
    const graph = container.querySelector('svg[role="img"]');
    nextOverview = async () => unavailableResponse();
    await documentRef.byId.get("refresh").listeners.get("click")();
    assert.equal(container.querySelector('svg[role="img"]'), graph, "temporary overview failures preserve the graph too");
    nextOverview = async () => response(overview);
    nextPreview = () => new Promise(resolve => { resolveOlderPreview = resolve; });
    await documentRef.byId.get("refresh").listeners.get("click")();
    await waitFor(() => typeof resolveOlderPreview === "function");
    nextOverview = async () => ({ ok: false, status: 403, json: async () => ({ error: { code: "ADMIN_REQUIRED" } }) });
    await documentRef.byId.get("refresh").listeners.get("click")();
    assert.equal(badge.textContent, "Preview unavailable");
    assert.equal(container.querySelectorAll('svg[role="img"]').length, 0);
    resolveOlderPreview(response(preview));
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(badge.textContent, "Preview unavailable");
    assert.equal(container.querySelectorAll('svg[role="img"]').length, 0);
  });
});

test("rendered plan cards keep normalized headlines and show correctly rounded actual-plan weeks", async () => {
  await withAllowancePage(createAdminAllowancePreviewPayload(), async (documentRef) => {
    selectAllowanceControl(documentRef, "admin-community-mode-controls", 'button[data-allowance-mode="plans"]');
    const cards = allowanceNodes(documentRef, ".admin-allowance-plan-summary");
    assert.equal(cards.length, 3);
    assert.deepEqual(cards.map((card) => card.querySelector("h3").textContent), ["Pro 20×", "Pro 5×", "Plus"]);
    assert.deepEqual(cards.map((card) => card.querySelector(".allowance-summary-value").textContent), ["$2,119", "$1,918", "$1,900"]);
    assert.deepEqual(cards.map((card) => card.querySelector(".allowance-plan-value").textContent), [
      "This plan: $2,119/week at API prices",
      "This plan: $479/week at API prices",
      "This plan: $95/week at API prices",
    ]);
    assert.equal(allowanceNodes(documentRef, ".allowance-summary-caption")[0].textContent,
      "API-equivalent USD / Pro 20× week");
    assert.match(descendantNodes(cards[1]).map((node) => node.textContent).join(" "), /1 account · 2 fits/u);

    const container = documentRef.byId.get("admin-community-allowance-result");
    const legend = container.querySelector('button[data-allowance-plan="prolite"]');
    container.listeners.get("click")({ target: legend.children[1] });
    const focused = container.querySelector('button[data-allowance-plan="prolite"]');
    assert.equal(focused.getAttribute("aria-pressed"), "true");
    assert.equal(documentRef.activeElement, focused);
    assert.equal(allowanceNodes(documentRef, ".allowance-plan-value").length, 3);
  });
});

test("a plan without qualifying evidence retains its unavailable card and has no fabricated actual value", async () => {
  const preview = createAdminAllowancePreviewPayload();
  for (const day of preview.days) {
    day.byPlanType.plus = { fitCount: 0, participantCount: 0, centralUsd: null, band80Usd: null };
  }
  await withAllowancePage(preview, async (documentRef) => {
    selectAllowanceControl(documentRef, "admin-community-mode-controls", 'button[data-allowance-mode="plans"]');
    const plus = allowanceNodes(documentRef, ".admin-allowance-plan-summary").at(-1);
    assert.equal(plus.querySelector("h3").textContent, "Plus");
    assert.equal(plus.querySelector(".allowance-summary-value").textContent, "—");
    assert.equal(plus.querySelector(".allowance-plan-value"), null);
    const text = descendantNodes(plus).map((node) => node.textContent).join(" ");
    assert.match(text, /No qualifying fits/u);
    assert.doesNotMatch(text, /This plan:|\$0/u);
  });
});

test("rendered model cards, icons and native legend buttons share order and preserve focus and dropdown state", async () => {
  await withAllowancePage(createAdminAllowancePreviewPayload(), async (documentRef) => {
    selectAllowanceControl(documentRef, "admin-community-mode-controls", 'button[data-allowance-mode="models"]');
    selectAllowanceControl(documentRef, "admin-community-range-controls", 'button[data-range-days="all"]');
    const ids = ["gpt-6-astra", "gpt-5.6-sol", "gpt-5.6-terra", "gpt-5.6-luna", "gpt-5.5"];
    const themes = ["astra", "sol", "terra", "luna", "classic"];
    const cards = allowanceNodes(documentRef, ".admin-allowance-plan-summary");
    assert.deepEqual(cards.map((card) => card.querySelector("h3").textContent), [
      "GPT-6 Astra", "GPT-5.6 Sol", "GPT-5.6 Terra", "GPT-5.6 Luna", "GPT-5.5",
    ]);
    cards.forEach((card, index) => {
      assert.equal(card.classList.contains(`allowance-model-${themes[index]}`), true);
      assert.equal(card.querySelector(".allowance-model-icon").getAttribute("aria-hidden"), "true");
      assert.equal(card.querySelector(".admin-allowance-value"), null, "cards do not inherit the large combined headline");
    });
    const container = documentRef.byId.get("admin-community-allowance-result");
    const buttons = container.querySelectorAll("button[data-allowance-model-focus]");
    assert.deepEqual(buttons.map((button) => button.dataset.allowanceModelFocus), ids);
    assert.ok(buttons.every((button) => button.type === "button" && button.getAttribute("aria-pressed") === "false" && !button.disabled));
    buttons.forEach((button, index) => {
      assert.equal(button.children[0].classList.contains(`allowance-model-${themes[index]}`), true);
    });
    const axes = container.querySelectorAll(".chart-axis-label").map((node) => [node.textContent, node.getAttribute("x"), node.getAttribute("y")]);
    container.listeners.get("click")({ target: buttons[0].children[1] });
    let focused = container.querySelector('button[data-allowance-model-focus="gpt-6-astra"]');
    assert.equal(focused.getAttribute("aria-pressed"), "true");
    assert.equal(documentRef.activeElement, focused);
    assert.equal(container.querySelector(".admin-allowance-model-filter select").value, "observed");
    assert.deepEqual(container.querySelectorAll(".chart-axis-label").map((node) => [node.textContent, node.getAttribute("x"), node.getAttribute("y")]), axes);
    assert.equal(container.querySelectorAll(".admin-allowance-dot").length, 10);
    assert.equal(container.querySelectorAll(".admin-allowance-plan-summary").length, 5);
    container.listeners.get("click")({ target: focused });
    focused = container.querySelector('button[data-allowance-model-focus="gpt-6-astra"]');
    assert.equal(focused.getAttribute("aria-pressed"), "false");
    assert.equal(documentRef.activeElement, focused);
    assert.equal(container.querySelectorAll(".admin-allowance-dot").length, 290);

    const dropdown = container.querySelector(".admin-allowance-model-filter select");
    dropdown.value = "all";
    dropdown.listeners.get("change")();
    assert.equal(container.querySelector(".admin-allowance-model-filter select").value, "all");
    assert.equal(documentRef.activeElement, container.querySelector(".admin-allowance-model-filter select"));
    const unavailable = container.querySelector('button[data-allowance-model-focus="gpt-5.4-mini"]');
    assert.equal(unavailable.disabled, true);
    assert.equal(unavailable.getAttribute("aria-pressed"), "false");
    assert.equal(unavailable.title, "No qualifying fits in this range");
    assert.equal(container.querySelectorAll(".admin-allowance-plan-summary").length, ADMIN_MODEL_CONFIG.length);
    for (const id of ["gpt-6-sol", "gpt-6-luna"]) {
      const newModel = container.querySelector(`button[data-allowance-model-focus="${id}"]`);
      assert.equal(newModel.disabled, true, "new models do not invent qualifying fits");
    }
    const specific = container.querySelector(".admin-allowance-model-filter select");
    specific.value = "gpt-5.4-mini";
    specific.listeners.get("change")();
    assert.equal(container.querySelectorAll(".admin-allowance-dot").length, 0);
    assert.equal(container.querySelectorAll(".admin-allowance-plan-summary").length, 1);
    assert.match(descendantNodes(container).map((node) => node.textContent).join(" "), /No qualifying fits in this range/u);
  });
});

test("the chart has one tab stop and keyboard inspection reaches every point hidden by dense marker thinning", async () => {
  const preview = createAdminAllowancePreviewPayload();
  await withAllowancePage(preview, async (documentRef) => {
    selectAllowanceControl(documentRef, "admin-community-range-controls", 'button[data-range-days="all"]');
    const svg = allowanceNodes(documentRef, 'svg[role="img"]')[0];
    const dots = svg.querySelectorAll(".admin-allowance-dot");
    const inspection = allowanceNodes(documentRef, ".admin-allowance-inspection")[0];
    assert.equal(svg.getAttribute("tabindex"), "0");
    assert.equal(dots.length, 70);
    assert.ok(dots.every((dot) => dot.getAttribute("tabindex") === "-1"));
    assert.equal(dots.filter((dot) => dot.getAttribute("data-permanent-marker") === "true").length, 2);
    assert.equal(inspection.getAttribute("aria-live"), "polite");
    let prevented = 0;
    const key = (value) => svg.listeners.get("keydown")({
      key: value, target: documentRef.activeElement ?? svg, preventDefault: () => { prevented += 1; },
    });
    key("Home");
    for (const [index, dot] of dots.entries()) {
      if (index > 0) key("ArrowRight");
      assert.equal(documentRef.activeElement, dot, `day ${index + 1} remains inspectable`);
      assert.equal(inspection.textContent, dot.getAttribute("aria-label"));
      assert.ok(inspection.textContent.includes(preview.days[index].day));
    }
    assert.equal(prevented, 70);
    key("ArrowDown");
    assert.equal(documentRef.activeElement, dots.at(-1), "inspection clamps at the last fitted point");
    key("Home");
    key("ArrowUp");
    assert.equal(documentRef.activeElement, dots[0], "inspection clamps at the first fitted point");
    key("End");
    key("ArrowLeft");
    assert.equal(documentRef.activeElement, dots.at(-2));
    assert.equal(dots.at(-2).getAttribute("data-permanent-marker"), "false");
    const priorPrevented = prevented;
    key("PageDown");
    assert.equal(prevented, priorPrevented, "unrelated keyboard controls keep their default behavior");
    dots[1].listeners.get("pointerenter")();
    assert.equal(inspection.textContent, dots[1].getAttribute("aria-label"));
    dots[2].listeners.get("click")();
    assert.equal(inspection.textContent, dots[2].getAttribute("aria-label"));
  });
});

test("rendered admin charts size their coordinate system to the container instead of shrinking desktop labels", async () => {
  await withAllowancePage(createAdminAllowancePreviewPayload(), async (documentRef) => {
    const container = documentRef.byId.get("admin-community-allowance-result");
    for (const [availableWidth, expectedWidth, mode] of [[350, 320, "plans"], [250, 280, "models"], [1_400, 960, "combined"]]) {
      container.rect.width = availableWidth;
      selectAllowanceControl(documentRef, "admin-community-mode-controls", `button[data-allowance-mode="${mode}"]`);
      assert.equal(container.querySelector('svg[role="img"]').getAttribute("viewBox"), `0 0 ${expectedWidth} 300`);
      assert.ok(container.querySelectorAll(".chart-axis-label").length > 0);
    }
  });
});

function allText(node) {
  return descendantNodes(node).map(item => item.textContent).filter(Boolean).join(" ");
}

// Finish fixture I/O before a view starts polling for its responses.
// Each simulated request still gets an independent copy of the payload.
const healthyProgressFixture = await fixture("admin-reconstruction-progress-valid.json");

async function healthyAdminRead(path, overview) {
  if (path === ADMIN_READ_PATHS[0]) return response(overview);
  if (path === ADMIN_READ_PATHS[1]) return response(createAdminAllowancePreviewPayload());
  if (path === ADMIN_READ_PATHS[2]) return response(metricsHistoryPayload());
  assert.equal(path, ADMIN_READ_PATHS[3]);
  return response(structuredClone(healthyProgressFixture));
}

test("attention cannot give all-clear until independent sources recover", async () => {
  const overview = await fixture("admin-overview-valid.json");
  let failed = true;
  await withAdminPage(async path => failed && path !== ADMIN_READ_PATHS[0]
    ? unavailableResponse() : healthyAdminRead(path, overview), async documentRef => {
    await waitFor(() => documentRef.byId.get("operator-attention-badge").textContent === "Review · 3");
    const attention = allText(documentRef.byId.get("operator-attention"));
    assert.match(attention, /Growth history: unavailable/u);
    assert.match(attention, /Allowance preview: unavailable/u);
    assert.match(attention, /Graph reconstruction progress: unavailable/u);
    failed = false;
    await documentRef.byId.get("refresh").listeners.get("click")();
    await waitFor(() => documentRef.byId.get("operator-attention-badge").textContent === "No action indicated");
    assert.match(documentRef.byId.get("admin-community-freshness").textContent, /Calculated/u);
  });
});

test("maintenance freshness, restore replay, ingress saturation and sampled error groups reach attention", async () => {
  const overview = await fixture("admin-overview-valid.json");
  overview.lifecycle.lastCompletedAt = "2026-08-17T09:00:00.000Z";
  overview.lifecycle.restoreReplayComplete = false;
  overview.ingress.availableStartTokens = 0;
  overview.errors.recentDiagnostics = [];
  overview.errors.groups[0].latestAt = "2026-08-17T11:30:00.000Z";
  overview.distribution.cloudflare.bounded = true;
  overview.distribution.cloudflare.observedVersionsBounded = true;
  await withAdminPage(async path => healthyAdminRead(path, overview), async documentRef => {
    await waitFor(() => allText(documentRef.byId.get("operator-attention")).includes("Sampled server failures recorded"));
    const attention = allText(documentRef.byId.get("operator-attention"));
    for (const text of ["Maintenance observation needs a refresh", "Maintenance readiness is incomplete",
      "Upload admission is at capacity", "App activity evidence has coverage limits",
      "Sampled server failures recorded in the last 24 hours"]) assert.ok(attention.includes(text), text);
    assert.match(attention, /bounded sample, not a full error rate/u);
    assert.equal(documentRef.byId.get("distribution-status").textContent, "Available · review source limits");
    assert.match(documentRef.byId.get("distribution-version-coverage").textContent, /Version list capped/u);
  });
});

test("collection drafts survive refresh and a conflicting revision requires discard", async () => {
  let overview = await fixture("admin-overview-valid.json");
  await withAdminPage(async path => healthyAdminRead(path, overview), async documentRef => {
    await waitFor(() => !documentRef.byId.get("controls-fields").disabled);
    const processing = documentRef.querySelector('input[name="processing"]');
    processing.checked = false;
    documentRef.byId.get("controls-form").listeners.get("change")();
    await documentRef.byId.get("refresh").listeners.get("click")();
    assert.equal(processing.checked, false);
    assert.equal(documentRef.byId.get("save-controls").disabled, false);
    assert.match(documentRef.byId.get("controls-status").textContent, /Unsaved changes based on revision 7/u);
    overview = structuredClone(overview);
    overview.collection.revision = 8;
    await documentRef.byId.get("refresh").listeners.get("click")();
    assert.equal(processing.checked, false);
    assert.equal(documentRef.byId.get("save-controls").disabled, true);
    assert.match(documentRef.byId.get("controls-status").textContent, /Service controls changed/u);
    documentRef.byId.get("discard-controls").listeners.get("click")();
    assert.equal(processing.checked, true);
    assert.match(documentRef.byId.get("controls-status").textContent, /Current revision 8/u);
  });
});

test("saving captures enabled form fields before disabling controls and preserves the draft revision", async () => {
  let overview = await fixture("admin-overview-valid.json");
  let posted;
  await withAdminPage(async (path, init) => {
    if (init.method === "POST") {
      posted = JSON.parse(init.body);
      overview = structuredClone(overview);
      overview.collection = { ...overview.collection, revision: 8, processing: false, state: "degraded" };
      return response({ schemaVersion: "admin-action-v0.1", action: "set_collection_controls", collection: overview.collection });
    }
    return healthyAdminRead(path, overview);
  }, async documentRef => {
    const original = globalThis.FormData;
    globalThis.FormData = class {
      constructor() { assert.equal(documentRef.byId.get("controls-fields").disabled, false); }
      get(name) { return name === "reasonCode" ? "maintenance" : documentRef.querySelector(`input[name="${name}"]`).checked ? "on" : null; }
    };
    try {
      documentRef.querySelector('input[name="processing"]').checked = false;
      documentRef.byId.get("controls-form").listeners.get("change")();
      await documentRef.byId.get("controls-form").listeners.get("submit")({ preventDefault() {}, currentTarget: documentRef.byId.get("controls-form") });
      assert.deepEqual(posted, { action: "set_collection_controls", expectedRevision: 7, enrollment: true, uploadRegistration: true, processing: false, publication: true, reasonCode: "maintenance" });
      assert.equal(documentRef.byId.get("notice").textContent, "Collection state saved and audited.");
      assert.equal(documentRef.byId.get("save-controls").disabled, true);
    } finally { globalThis.FormData = original; }
  });
});

test("maintenance incomplete and already-running responses do not claim completion", async () => {
  const overview = await fixture("admin-overview-valid.json");
  let code = "MAINTENANCE_INCOMPLETE";
  await withAdminPage(async (path, init) => init.method === "POST"
    ? response({ schemaVersion: "admin-action-v0.1", action: "run_maintenance", result: { code } })
    : healthyAdminRead(path, overview), async documentRef => {
    const run = documentRef.byId.get("run-maintenance").listeners.get("click");
    await run();
    assert.match(documentRef.byId.get("maintenance-result").textContent, /^Follow-up needed:/u);
    code = "MAINTENANCE_IN_PROGRESS";
    await run();
    assert.match(documentRef.byId.get("maintenance-result").textContent, /^Already running:/u);
    code = "OK";
    await run();
    assert.match(documentRef.byId.get("maintenance-result").textContent, /^Completed:/u);
  });
});

function adoptionPage(dryRun, outcomes, nextAfterParticipantId = null, extra = {}) {
  return {
    schemaVersion: "admin-action-v0.1",
    action: "run_maintenance",
    result: {
      task: "v11_evidence_adoption",
      method: "v11-uploaded-evidence-adoption-1",
      dryRun,
      examined: Object.values(outcomes).reduce((sum, value) => sum + value, 0),
      outcomes: {
        adopted: 0, adoptable: 0, unchanged: 0, authority_unavailable: 0, client_syncing: 0,
        successor_active: 0, unsupported_history: 0, no_contiguous_days: 0, refused: 0, ...outcomes,
      },
      refusals: {},
      daysCovered: 0,
      newDays: 0,
      keptAcceptedDays: 0,
      nextAfterParticipantId,
      operationId: "00000000-0000-4000-8000-000000000000",
      ...extra,
    },
  };
}

function pageMentions(documentRef, value) {
  return [...documentRef.byId.values()].flatMap(descendantNodes).some((node) =>
    node.textContent.includes(value) || [...node.attributes.values()].some((attribute) => attribute.includes(value)));
}

test("stranded upload preview pages every device, keeps the cursor off the page and gates activation", async () => {
  const overview = await fixture("admin-overview-valid.json");
  const cursor = "participant:00000000-0000-4000-8000-00000000000a";
  const bodies = [];
  await withAdminPage(async (path, init) => {
    if (init.method !== "POST") return healthyAdminRead(path, overview);
    assert.equal(path, "/api/v1/admin/action");
    const body = JSON.parse(init.body);
    bodies.push(body);
    const { dryRun, afterParticipantId } = body.v11EvidenceAdoption;
    return response(afterParticipantId === null
      ? adoptionPage(dryRun, { [dryRun ? "adoptable" : "adopted"]: 2, client_syncing: 1 }, cursor, { daysCovered: 6, newDays: 5 })
      : adoptionPage(dryRun, { [dryRun ? "adoptable" : "adopted"]: 1, successor_active: 1 }, null,
        { daysCovered: 2, newDays: 2, keptAcceptedDays: 1 }));
  }, async documentRef => {
    await waitFor(() => documentRef.byId.get("preview-v11-adoption").disabled === false);
    const apply = documentRef.byId.get("apply-v11-adoption");
    assert.equal(apply.disabled, true);
    await apply.listeners.get("click")();
    assert.deepEqual(bodies, []);

    await documentRef.byId.get("preview-v11-adoption").listeners.get("click")();
    assert.deepEqual(bodies.map((body) => body.v11EvidenceAdoption), [
      { dryRun: true, maxDevices: 25, afterParticipantId: null },
      { dryRun: true, maxDevices: 25, afterParticipantId: cursor },
    ]);
    assert.deepEqual(bodies.map((body) => body.action), ["run_maintenance", "run_maintenance"]);
    assert.equal(documentRef.byId.get("v11-adoption-status").textContent,
      "Preview: 3 devices eligible for activation checks, with 7 new days. Nothing was changed.");
    assert.deepEqual(tableTexts(documentRef, "v11-adoption-rows"), [
      ["Devices examined", "5"], ["Eligible for activation checks", "3"], ["Syncing now, left to the app", "1"],
      ["On v1.2, left to the app", "1"], ["Days covered", "8"], ["New days", "7"], ["Accepted days kept", "1"],
    ]);
    assert.equal(documentRef.byId.get("v11-adoption-summary").hidden, false);
    assert.equal(apply.disabled, false);
    assert.equal(apply.textContent, "Activate 3 devices");
    assert.equal(pageMentions(documentRef, cursor), false);

    await apply.listeners.get("click")();
    assert.deepEqual(bodies.slice(2).map((body) => body.v11EvidenceAdoption), [
      { dryRun: false, maxDevices: 25, afterParticipantId: null },
      { dryRun: false, maxDevices: 25, afterParticipantId: cursor },
    ]);
    assert.equal(documentRef.byId.get("v11-adoption-status").textContent,
      "Activated 3 devices, adding 7 new days. 2 examined devices left unchanged; see the table.");
    assert.deepEqual(tableTexts(documentRef, "v11-adoption-rows").slice(0, 2), [["Devices examined", "5"], ["Activated", "3"]]);
    assert.equal(apply.disabled, true);
    assert.equal(apply.textContent, "Activate previewed devices");
    assert.equal(pageMentions(documentRef, cursor), false);
    // One preview authorizes one activation.
    await apply.listeners.get("click")();
    assert.equal(bodies.length, 4);
  });
});

test("a failed stranded-upload activation reports what completed and needs a new preview", async () => {
  const overview = await fixture("admin-overview-valid.json");
  let refuse = false;
  await withAdminPage(async (path, init) => {
    if (init.method !== "POST") return healthyAdminRead(path, overview);
    if (refuse) return { ok: false, status: 403, async json() { return { error: { code: "ADMIN_FORBIDDEN" } }; } };
    const { dryRun, afterParticipantId } = JSON.parse(init.body).v11EvidenceAdoption;
    if (dryRun) return response(adoptionPage(true, { adoptable: 4 }, null, { newDays: 4, daysCovered: 4 }));
    return afterParticipantId === null
      ? response(adoptionPage(false, { adopted: 2 }, "participant:00000000-0000-4000-8000-00000000000b", { newDays: 2, daysCovered: 2 }))
      : unavailableResponse();
  }, async documentRef => {
    await waitFor(() => documentRef.byId.get("preview-v11-adoption").disabled === false);
    const status = documentRef.byId.get("v11-adoption-status");
    const apply = documentRef.byId.get("apply-v11-adoption");
    await documentRef.byId.get("preview-v11-adoption").listeners.get("click")();
    assert.equal(apply.textContent, "Activate 4 devices");
    await apply.listeners.get("click")();
    assert.equal(status.textContent,
      "Activation stopped after 1 page: INTERNAL_ERROR. Activated 2 devices, adding 2 new days. Running it again is safe.");
    assert.deepEqual(tableTexts(documentRef, "v11-adoption-rows").slice(0, 2), [["Devices examined", "2"], ["Activated", "2"]]);
    assert.equal(apply.disabled, true);

    refuse = true;
    await documentRef.byId.get("preview-v11-adoption").listeners.get("click")();
    assert.equal(status.textContent, "Owner access is unavailable. Sign in again before previewing.");
    assert.equal(documentRef.byId.get("v11-adoption-summary").hidden, true);
    assert.deepEqual(tableTexts(documentRef, "v11-adoption-rows"), []);
    assert.equal(documentRef.byId.get("preview-v11-adoption").disabled, true);
  });
});

test("opaque adoption cursors allow decreasing ciphertext and stop repeated cursors without displaying them", async () => {
  const overview = await fixture("admin-overview-valid.json");
  const cursors = ["pg1.zzzzzzzzzzzzzzzz.zzz", "pg1.aaaaaaaaaaaaaaaa.aaa"];
  for (const repeated of [false, true]) {
    let pages = 0;
    await withAdminPage(async (path, init) => {
      if (init.method !== "POST") return healthyAdminRead(path, overview);
      pages += 1;
      return response(adoptionPage(true, { adoptable: 1 },
        pages === 1 ? cursors[0] : pages === 2 ? cursors[repeated ? 0 : 1] : null,
        { daysCovered: 2, newDays: 1, keptAcceptedDays: 1 }));
    }, async documentRef => {
      await waitFor(() => documentRef.byId.get("preview-v11-adoption").disabled === false);
      await documentRef.byId.get("preview-v11-adoption").listeners.get("click")();
      assert.equal(pages, repeated ? 2 : 3);
      assert.equal(documentRef.byId.get("apply-v11-adoption").disabled, repeated);
      assert.equal(documentRef.byId.get("v11-adoption-status").textContent.includes("Preview stopped"), repeated);
      for (const cursor of cursors) assert.equal(pageMentions(documentRef, cursor), false);
    });
  }
});

test("a stranded-upload preview older than fifteen minutes cannot authorize activation", async () => {
  const overview = await fixture("admin-overview-valid.json");
  const writes = [];
  const realNow = Date.now;
  let now = realNow();
  Date.now = () => now;
  try {
    await withAdminPage(async (path, init) => {
      if (init.method !== "POST") return healthyAdminRead(path, overview);
      const { dryRun } = JSON.parse(init.body).v11EvidenceAdoption;
      writes.push(dryRun);
      return response(adoptionPage(dryRun, { [dryRun ? "adoptable" : "adopted"]: 1 }));
    }, async documentRef => {
      await waitFor(() => documentRef.byId.get("preview-v11-adoption").disabled === false);
      await documentRef.byId.get("preview-v11-adoption").listeners.get("click")();
      const apply = documentRef.byId.get("apply-v11-adoption");
      assert.equal(apply.disabled, false);
      now += 15 * 60 * 1_000 + 1;
      await apply.listeners.get("click")();
      assert.deepEqual(writes, [true]);
      assert.equal(documentRef.byId.get("v11-adoption-status").textContent,
        "The preview is more than 15 minutes old. Preview again before activating.");
      assert.equal(apply.disabled, true);
      assert.equal(documentRef.byId.get("v11-adoption-summary").hidden, true);
    });
  } finally {
    Date.now = realNow;
  }
});

test("stranded-upload audit entries say what ran instead of a maintenance pass", async () => {
  const overview = await fixture("admin-overview-valid.json");
  const details = (dryRun, outcomes) => ({
    task: "v11_evidence_adoption", method: "v11-uploaded-evidence-adoption-1", dryRun, maxDevices: 25, examined: 4,
    outcomes: { ...adoptionPage(dryRun, outcomes).result.outcomes }, refusals: {}, daysCovered: 9, newDays: 7, keptAcceptedDays: 1,
  });
  overview.audit = [
    { action: "run_maintenance", outcome: "success", details: details(false, { adopted: 3, unchanged: 1 }), createdAt: "2026-08-02T11:02:00.000Z" },
    { action: "run_maintenance", outcome: "success", details: details(true, { adoptable: 3, unchanged: 1 }), createdAt: "2026-08-02T11:01:00.000Z" },
    { action: "run_maintenance", outcome: "failure", details: { task: "v11_evidence_adoption", code: "BACKEND_STORAGE_UNAVAILABLE" }, createdAt: "2026-08-02T11:00:00.000Z" },
  ];
  await withAdminPage(async (path) => healthyAdminRead(path, overview), async documentRef => {
    await waitFor(() => documentRef.byId.get("audit-rows").children.length === 3);
    const rows = documentRef.byId.get("audit-rows").children;
    assertInfoHint(rows[0].children[0].children[0], "Stranded upload activation");
    assert.deepEqual(rows.map((row) => [
      row.children[1].children[0].children[0].textContent, row.children[2].children[0].textContent,
    ]), [
      ["Completed", "Activated 3 of 4 examined devices, adding 7 new days."],
      ["Previewed", "Previewed 4 examined devices; 3 could be activated."],
      ["Failed", "The pass failed with result code BACKEND_STORAGE_UNAVAILABLE."],
    ]);
  });
});

test("the processing pipeline shows every stage, observed movement and a publication waiting on delivery", async () => {
  const overview = await fixture("admin-overview-valid.json");
  const graph = await fixture("admin-reconstruction-graph-valid.json");
  const read = (generatedAt, appliedSequence, daysDone) => ({
    ...graph, generatedAt,
    pipeline: {
      ingestion: { journalHead: 27650, latestRecordedAt: "2026-09-17T11:55:00.000Z" },
      delivery: { appliedSequence, pendingChanges: 27650 - appliedSequence, pendingActivations: 27650 - appliedSequence - 1,
        current: { fromDay: "2026-05-27", throughDay: "2026-08-28", nextDay: "2026-06-09", daysDone, daysTotal: 94 } },
      daily: { queuedDays: 229, oldestQueuedDay: "2026-05-04", newestQueuedDay: "2026-09-16",
        lastReleasedAt: "2026-09-17T07:00:00.000Z", releasedLastHour: 0 },
    },
  });
  const reads = [read("2026-09-17T12:00:00.000Z", 27636, 13), read("2026-09-17T12:05:00.000Z", 27636, 20)];
  let progressReads = 0, failProgress = false;
  await withAdminPage(async (path, init) => {
    if (path === ADMIN_READ_PATHS[3] && init?.method !== "POST") {
      if (failProgress) return unavailableResponse();
      return response(reads[Math.min(progressReads++, reads.length - 1)]);
    }
    return healthyAdminRead(path, overview);
  }, async documentRef => {
    const stages = documentRef.byId.get("pipeline-stages");
    const badge = documentRef.byId.get("pipeline-badge");
    await waitFor(() => stages.children.length === 4);
    const texts = () => stages.children.map((card) => allText(card));
    assert.equal(badge.textContent, "Delivering · 14 changes behind");
    const [ingestion, delivery, daily, allowance] = texts();
    assert.match(ingestion, /Ingestion journal .*27,650 changes recorded Latest .*\(5 min ago\)/u);
    assert.match(delivery, /Delivery into analytics .*14 changes behind · 13 device activations Current device: 13 of 94 days folded \(May 27 – Aug 28\)$/u);
    assert.match(daily, /229 days queued · May 4 – Sep 16 Last published .*\(5 h ago\) · 0 in the last hour Waiting for delivery/u);
    assert.match(allowance, /1,042 results remaining · 23 in the last hour · 208 in 6 h/u);
    assert.deepEqual(stages.children.map((card) => card.className.split(" ").at(-1)),
      ["admin-pipeline-clear", "admin-pipeline-busy", "admin-pipeline-waiting", "admin-pipeline-busy"]);

    await documentRef.byId.get("refresh").listeners.get("click")();
    await waitFor(() => texts()[1].includes("Since the read"));
    assert.match(texts()[1], /Current device: 20 of 94 days folded .* Since the read 5 min ago: \+0 changes, \+7 days folded\.$/u);

    failProgress = true;
    await documentRef.byId.get("refresh").listeners.get("click")();
    await waitFor(() => badge.textContent === "Stale · the latest refresh failed");
    assert.equal(stages.children.length, 4);
    assert.equal(texts()[1].includes("Since the read"), false);
  });
});

test("unavailable overview prevents actions and transient history failures are visibly stale", async () => {
  const overview = await fixture("admin-overview-valid.json");
  let unavailable = false;
  const writes = [];
  await withAdminPage(async (path, init) => {
    if (init.method === "POST") writes.push(path);
    return unavailable ? unavailableResponse() : healthyAdminRead(path, overview);
  }, async documentRef => {
    await waitFor(() => documentRef.byId.get("operator-attention-badge").textContent === "No action indicated");
    const graph = documentRef.byId.get("growth-cards").children[0];
    unavailable = true;
    await documentRef.byId.get("refresh").listeners.get("click")();
    assert.equal(documentRef.byId.get("growth-cards").children[0], graph);
    assert.match(documentRef.byId.get("growth-status").textContent, /Refresh failed · history through/u);
    for (const id of ["controls-fields", "save-controls", "run-maintenance", "sync-distribution", "preview-v11-adoption", "apply-v11-adoption"]) assert.equal(documentRef.byId.get(id).disabled, true, id);
    await documentRef.byId.get("run-maintenance").listeners.get("click")();
    assert.deepEqual(writes, []);
    assert.equal(documentRef.byId.get("operator-attention-badge").textContent, "Stale · refresh unavailable");
  });
});

test("full-refresh panels render real recorded evidence without incremental graph claims", async () => {
  const overview = await fixture("admin-overview-valid.json");
  const progress = await fixture("admin-reconstruction-full-refresh-valid.json");
  overview.dailyPublication.pendingRebuilds = 2;
  await withAdminPage(async path => path === ADMIN_READ_PATHS[3] ? response(progress) : healthyAdminRead(path, overview), async documentRef => {
    const stages = documentRef.byId.get("pipeline-stages");
    await waitFor(() => stages.children.length === 3);
    assert.equal(documentRef.byId.get("pipeline-badge").textContent, "Snapshot available");
    assert.match(documentRef.byId.get("pipeline-description").textContent, /One full analytics refresh consumes the journal cursor/u);
    assert.match(allText(stages.children[0]), /Ingestion journal .*12 Latest recorded change sequence/u);
    assert.match(allText(stages.children[1]), /Delivery into analytics .*2 journal changes after the refresh cursor/u);
    assert.match(allText(stages.children[2]), /2 publication rebuilds queued/u);
    assert.match(allText(stages.children[2]), /2026-10-09 – 2026-10-10 UTC/u);
    assert.equal(documentRef.byId.get("admin-reconstruction-status").textContent, "Last recorded refresh complete");
    const text = reconstructionText(documentRef);
    assert.match(text, /Refresh kernel 16/u);
    assert.match(text, /Recorded owners \/ owner-days 2 \/ 4/u);
    assert.match(text, /Published daily heads 3/u);
    assert.match(text, /Current execution Unavailable/u);
    assert.match(text, /scheduler state unavailable/u);
    assert.match(text, /Incremental graph \/ history counters Unavailable/u);
    assert.doesNotMatch(text, /Up to date|0 of 0|results remaining|Updating/u);
    assert.doesNotMatch(allText(documentRef.byId.get("operator-attention")), /Graph reconstruction progress: unavailable/u);
  });
});

test("full-refresh daily publication distinguishes evidence days from snapshot times", async () => {
  const overview = await fixture("admin-overview-valid.json");
  const progress = await fixture("admin-reconstruction-full-refresh-valid.json");
  progress.generatedAt = "2026-11-24T11:16:00.000Z";
  Object.assign(progress.work.lastRun, {
    startedAt: "2026-11-24T03:00:00.000Z", finishedAt: "2026-11-24T11:09:00.000Z",
  });
  progress.work.nextScheduledAt = "2026-11-25T03:00:00.000Z";
  Object.assign(progress.publication, { publishedDays: 37, latestEvidenceDay: "2026-11-24" });
  Object.assign(progress.pipeline.daily, { queuedDays: 1, oldestQueuedDay: "2026-11-24", newestQueuedDay: "2026-11-24",
    lastReleasedAt: "2026-11-24T03:00:35.000Z", releasedLastHour: 0 });
  await withAdminPage(async path => path === ADMIN_READ_PATHS[3] ? response(progress) : healthyAdminRead(path, overview), async documentRef => {
    const stages = documentRef.byId.get("pipeline-stages");
    await waitFor(() => stages.children.length === 3);
    const daily = allText(stages.children[2]);
    assert.ok(daily.includes("1 publication rebuild queued 2026-11-24 UTC Latest published day 2026-11-24 UTC"));
    assert.ok(daily.includes(`Latest snapshot ${formatReportingTime(progress.pipeline.daily.lastReleasedAt)}`));
    assert.ok(daily.includes("0 daily results with a snapshot in the last hour"));
    assert.ok(daily.includes(`Refresh finished ${formatReportingTime(progress.work.lastRun.finishedAt)}`));
    assert.doesNotMatch(daily, /Last published|released in the last hour/u);
    assert.ok(reconstructionText(documentRef).includes(`Refresh finished ${formatReportingTime(progress.work.lastRun.finishedAt)}`));
  });
});

test("full-refresh daily publication shows missing snapshots and singular counts truthfully", async () => {
  const overview = await fixture("admin-overview-valid.json");
  const progress = await fixture("admin-reconstruction-full-refresh-valid.json");
  Object.assign(progress.publication, { publishedDays: 0, latestEvidenceDay: null });
  Object.assign(progress.pipeline.daily, { lastReleasedAt: null, releasedLastHour: 0 });
  let current = progress;
  await withAdminPage(async path => path === ADMIN_READ_PATHS[3] ? response(current) : healthyAdminRead(path, overview), async documentRef => {
    const stages = documentRef.byId.get("pipeline-stages");
    await waitFor(() => stages.children.length === 3);
    const daily = () => allText(stages.children[2]);
    assert.match(daily(), /No published day recorded/u);
    assert.match(daily(), /No snapshot recorded/u);
    assert.match(daily(), /0 daily results with a snapshot in the last hour/u);
    assert.doesNotMatch(daily(), /Last published|released in the last hour/u);
    current = structuredClone(progress);
    Object.assign(current.publication, { publishedDays: 1, latestEvidenceDay: "2026-10-10" });
    Object.assign(current.pipeline.daily, { lastReleasedAt: "2026-10-11T07:00:00.000Z", releasedLastHour: 1 });
    await documentRef.byId.get("refresh").listeners.get("click")();
    await waitFor(() => daily().includes("1 daily result with a snapshot in the last hour"));
    assert.match(daily(), /Latest published day 2026-10-10/u);
    assert.ok(daily().includes(`Latest snapshot ${formatReportingTime(current.pipeline.daily.lastReleasedAt)}`));
  });
});

test("full-refresh freshness distinguishes accepted uploads, journal changes, evidence days and runs", async () => {
  const overview = await fixture("admin-overview-valid.json");
  const progress = await fixture("admin-reconstruction-full-refresh-valid.json");
  overview.counts.contributions.latestAcceptedAt = "2026-10-11T07:25:00.000Z";
  await withAdminPage(async path => path === ADMIN_READ_PATHS[3] ? response(progress) : healthyAdminRead(path, overview), async documentRef => {
    await waitFor(() => reconstructionText(documentRef).includes("latest accepted upload"));
    const text = reconstructionText(documentRef);
    assert.ok(text.includes(`Latest accepted upload ${formatReportingTime(overview.counts.contributions.latestAcceptedAt)}`));
    assert.ok(text.includes(`Latest journal change ${formatReportingTime(progress.pipeline.ingestion.latestRecordedAt)}`));
    assert.match(text, /Latest published evidence day 2026-10-10/u);
    assert.ok(text.includes(`Refresh finished ${formatReportingTime(progress.work.lastRun.finishedAt)}`));
    assert.match(text, /newer than the latest journal change/u);
    assert.match(text, /newer than the latest published evidence day/u);
    assert.match(text, /after the last recorded refresh finished/u);
    assert.match(text, /Journal changes can include other events/u);
    assert.match(text, /Activation authorizations remain unconsumed/u);
  });
});

test("full-refresh freshness preserves missing timestamps and stale overview evidence", async () => {
  const overview = await fixture("admin-overview-valid.json");
  const progress = await fixture("admin-reconstruction-full-refresh-valid.json");
  overview.counts.contributions.latestAcceptedAt = null;
  progress.pipeline.ingestion.pendingActivations = null;
  let fail = false;
  await withAdminPage(async path => path === ADMIN_READ_PATHS[3] ? response(progress)
    : path === ADMIN_READ_PATHS[0] && fail ? unavailableResponse() : healthyAdminRead(path, overview), async documentRef => {
    await waitFor(() => reconstructionText(documentRef).includes("Latest accepted upload None recorded"));
    assert.match(reconstructionText(documentRef), /Unconsumed activation authorizations Unavailable/u);
    assert.doesNotMatch(reconstructionText(documentRef), /latest accepted upload is newer|Activation authorizations remain unconsumed/u);
    fail = true;
    await documentRef.byId.get("refresh").listeners.get("click")();
    await waitFor(() => documentRef.byId.get("service-state").textContent.includes("Refresh unavailable"));
    assert.doesNotMatch(reconstructionText(documentRef), /latest accepted upload is newer/u);
  });
});

test("full-refresh freshness marks the retained upload when the overview read fails", async () => {
  const overview = await fixture("admin-overview-valid.json");
  const progress = await fixture("admin-reconstruction-full-refresh-valid.json");
  overview.counts.contributions.latestAcceptedAt = "2026-10-11T07:25:00.000Z";
  let fail = false;
  await withAdminPage(async path => path === ADMIN_READ_PATHS[3] ? response(progress)
    : path === ADMIN_READ_PATHS[0] && fail ? unavailableResponse() : healthyAdminRead(path, overview), async documentRef => {
    await waitFor(() => reconstructionText(documentRef).includes("after the last recorded refresh finished"));
    fail = true;
    await documentRef.byId.get("refresh").listeners.get("click")();
    await waitFor(() => reconstructionText(documentRef).includes("Latest accepted upload Last known"));
    assert.doesNotMatch(reconstructionText(documentRef), /latest accepted upload is newer|after the last recorded refresh finished/u);
  });
});

test("full-refresh unknown cursor, missing runs and failed reads never become zeros or idle", async () => {
  const overview = await fixture("admin-overview-valid.json");
  const progress = await fixture("admin-reconstruction-full-refresh-valid.json");
  Object.assign(progress.pipeline.delivery, { appliedSequence: null, pendingChanges: null, pendingOwnerActivations: null });
  Object.assign(progress.pipeline.daily, { queuedDays: null, oldestQueuedDay: null, newestQueuedDay: null });
  progress.work.lastRun = null;
  let fail = false;
  await withAdminPage(async path => path === ADMIN_READ_PATHS[3]
    ? fail ? unavailableResponse() : response(progress) : healthyAdminRead(path, overview), async documentRef => {
    const stages = documentRef.byId.get("pipeline-stages");
    await waitFor(() => stages.children.length === 3);
    assert.match(allText(stages.children[1]), /Delivery into analytics .*Unavailable/u);
    assert.match(allText(stages.children[2]), /Daily publication .*Unavailable/u);
    assert.equal(documentRef.byId.get("admin-reconstruction-status").textContent, "No refresh recorded");
    assert.match(allText(stages.children[2]), /No refresh recorded/u);
    assert.doesNotMatch(reconstructionText(documentRef), /Up to date|0 \/ 0|Updating/u);
    const before = allText(stages);
    fail = true;
    documentRef.byId.get("refresh").listeners.get("click")();
    await waitFor(() => documentRef.byId.get("pipeline-badge").textContent === "Stale · the latest read failed");
    assert.equal(allText(stages), before);
    assert.match(reconstructionText(documentRef), /Progress read unavailable/u);
  });
});

test("a failed recorded full refresh is visible in its panel and operator attention", async () => {
  const overview = await fixture("admin-overview-valid.json");
  const progress = await fixture("admin-reconstruction-full-refresh-valid.json");
  progress.work.lastRun.state = "failed";
  await withAdminPage(async path => path === ADMIN_READ_PATHS[3] ? response(progress) : healthyAdminRead(path, overview), async documentRef => {
    await waitFor(() => documentRef.byId.get("admin-reconstruction-status").textContent === "Last recorded refresh failed");
    assert.match(allText(documentRef.byId.get("operator-attention")), /Last recorded analytics refresh failed/u);
    const daily = allText(documentRef.byId.get("pipeline-stages").children[2]);
    assert.ok(daily.includes(`Refresh failed ${formatReportingTime(progress.work.lastRun.finishedAt)}`));
    assert.doesNotMatch(daily, /Refresh finished/u);
    assert.match(reconstructionText(documentRef), /Graph preview Recorded/u);
  });
});

test("healthy initial loading does not send desktop notifications before independent reads settle", async () => {
  const overview = await fixture("admin-overview-valid.json");
  const progress = await fixture("admin-reconstruction-progress-valid.json");
  const delivered = [];
  const original = Object.getOwnPropertyDescriptor(globalThis, "Notification");
  class TestNotification { static permission = "granted"; constructor(title) { delivered.push(title); } }
  Object.defineProperty(globalThis, "Notification", { configurable: true, value: TestNotification });
  let finishProgress;
  try {
    await withAdminPage(async path => path === ADMIN_READ_PATHS[3]
      ? new Promise(resolve => { finishProgress = resolve; })
      : healthyAdminRead(path, overview), async documentRef => {
      assert.match(allText(documentRef.byId.get("operator-attention")), /waiting for evidence/u);
      assert.deepEqual(delivered, []);
      finishProgress(response(progress));
      await waitFor(() => documentRef.byId.get("operator-attention-badge").textContent === "No action indicated");
      assert.deepEqual(delivered, []);
    }, { "tibotattle-admin-notifications-v2": JSON.stringify({ enabled: true, topics: ["collection", "maintenance", "evidence", "failures"], repeatMinutes: 0 }) });
  } finally {
    if (original) Object.defineProperty(globalThis, "Notification", original);
    else delete globalThis.Notification;
  }
});

test("weekly queue bounds and old successful evidence stay explicit", async () => {
  const overview = await fixture("admin-overview-valid.json");
  overview.generatedAt = "2026-09-21T12:00:00.000Z";
  overview.lifecycle.lastCompletedAt = overview.generatedAt;
  overview.pendingHistoricalRebuilds = 10000;
  overview.pendingHistoricalRebuildsBounded = true;
  await withAdminPage(path => healthyAdminRead(path, overview), async documentRef => {
    await waitFor(() => allText(documentRef.byId.get("operator-attention")).includes("Growth history: older than 24 hours"));
    assert.match(allText(documentRef.byId.get("operator-attention")), /10000\+ publication rebuilds are queued/u);
    assert.ok(statusTexts(documentRef, "lifecycle-status").some(([label, value]) => label === "Weekly rebuild queue: " && value === "10000+"));
    assert.equal(documentRef.byId.get("growth-cards").children.length, 8);
  });
});

test("owner refusal clears the allowance timestamp as well as the graph", async () => {
  const overview = await fixture("admin-overview-valid.json");
  let refused = false;
  await withAdminPage(async path => refused
    ? { ok: false, status: 403, json: async () => ({ error: { code: "FORBIDDEN" } }) }
    : healthyAdminRead(path, overview), async documentRef => {
    assert.match(documentRef.byId.get("admin-community-freshness").textContent, /Calculated/u);
    refused = true;
    await documentRef.byId.get("refresh").listeners.get("click")();
    assert.equal(documentRef.byId.get("admin-community-freshness").textContent, "No usable allowance preview loaded.");
    assert.equal(documentRef.byId.get("run-maintenance").disabled, true);
  });
});

test("plan-switch cohorts retain known totals and first snapshots have no comparison", async () => {
  const overview = await fixture("admin-overview-valid.json");
  const history = metricsHistoryPayload();
  history.gauges.snapshots = [{ capturedAt: history.generatedAt, metrics: { bandParticipantCount: 3, cohortParticipants_pro: 3, cohortMedianUsd_plus: 250 } }];
  history.downloads = { available: true, byDayStartsAt: "2026-08-09", byDay: [{ day: "2026-09-07", cumulativeDmgDownloads: 10, deltaDmgDownloads: 0 }] };
  await withAdminPage(async path => path === ADMIN_READ_PATHS[2] ? response(history) : healthyAdminRead(path, overview), async documentRef => {
    const cards = documentRef.byId.get("growth-cards").children;
    const cohort = cards.find(card => allText(card).includes("Plan cohorts"));
    assert.equal(cohort.children[1].textContent, "3");
    assert.match(allText(cohort), /0 on plan · ~\$250\/window/u);
    assert.match(allText(cohort), /3 on plan/u);
    for (const label of ["DMG downloads", "Published band cohort"]) {
      const card = cards.find(item => item.children[0].children[0].textContent === label);
      assert.match(allText(card), /Comparison unavailable/u);
      assert.doesNotMatch(allText(card), /0 last 24h/u);
    }
  });
});


test("database checks remain independent, label stale data and recover", async () => {
  const healthy = await fixture("admin-database-health-valid.json");
  let reply = () => response(healthy);
  await withAdminPage(async () => unavailableResponse(), async documentRef => {
    const status = documentRef.byId.get("database-health-status");
    await waitFor(() => status.textContent === "All required API databases readable");
    assert.deepEqual(tableTexts(documentRef, "database-health-rows")[0],
      ["Primary service and telemetry", "Readable", "12 ms", "100 MiB"]);
    assert.equal(tableTexts(documentRef, "database-health-rows")[2][3], "Unavailable");
    reply = () => unavailableResponse();
    await documentRef.byId.get("refresh").listeners.get("click")();
    await waitFor(() => status.textContent === "Refresh failed · previous checks");
    assert.match(documentRef.byId.get("database-health-freshness").textContent, /not current health/u);
    assert.equal(tableTexts(documentRef, "database-health-rows").length, 3);
    const degraded = structuredClone(healthy);
    degraded.status = "degraded";
    Object.assign(degraded.databases[1], { status: "timeout", responseMs: null, databaseBytes: null });
    reply = () => response(degraded);
    await documentRef.byId.get("refresh").listeners.get("click")();
    await waitFor(() => status.textContent === "Database checks need attention");
    assert.equal(tableTexts(documentRef, "database-health-rows")[1][1], "Timed out (5 seconds)");
    reply = () => response(healthy);
    await documentRef.byId.get("refresh").listeners.get("click")();
    await waitFor(() => status.textContent === "All required API databases readable");
    reply = () => ({ ok: false, status: 403, json: async () => ({ error: { code: "ADMIN_DENIED" } }) });
    await documentRef.byId.get("refresh").listeners.get("click")();
    await waitFor(() => tableTexts(documentRef, "database-health-rows").length === 0);
  }, {}, () => reply());
});

test("round 12: the Google Cloud origin's v0.2 health shows the removed ledger, and v0.6 an unavailable history", async () => {
  const overview = await fixture("admin-overview-valid.json");
  overview.schemaVersion = "admin-overview-v0.6";
  overview.service.telemetryStorageMode = "typed";
  overview.snapshots = [];
  overview.pendingHistoricalRebuilds = null;
  overview.pendingHistoricalRebuildsBounded = null;
  overview.historicalPublication = { status: "unavailable" };
  overview.deletionLedger = { status: "unavailable" };
  overview.counts.contributions.synthetic = { status: "unavailable" };
  const health = await fixture("admin-database-health-valid.json");
  health.schemaVersion = "admin-database-health-v0.2";
  health.databases[1] = { role: "deletion_ledger", status: "not_applicable", responseMs: null, databaseBytes: null };
  await withAdminPage(async path => path === ADMIN_READ_PATHS[0] ? response(overview) : unavailableResponse(),
    async documentRef => {
      const status = documentRef.byId.get("database-health-status");
      await waitFor(() => status.textContent === "All required API databases readable");
      assert.deepEqual(tableTexts(documentRef, "database-health-rows")[1],
        ["Deletion ledger", "Removed (append-only)", "Not applicable", "Not applicable"]);
      await waitFor(() => /Historical model publication/u.test(allText(documentRef.byId.get("lifecycle-status"))));
      const lifecycle = allText(documentRef.byId.get("lifecycle-status"));
      assert.match(lifecycle, /unavailable on this host/u);
      assert.doesNotMatch(lifecycle, /Historical model days/u, "no invented count");
      assert.ok(documentRef.byId.get("counts").children.length > 0, "the rest of the overview renders");
    }, {}, () => response(health));
});

test("round 12: the edge Worker's v0.5 overview and v0.1 health still render the measured ledger and history", async () => {
  const overview = await fixture("admin-overview-valid.json");
  assert.equal(overview.schemaVersion, "admin-overview-v0.5");
  overview.service.telemetryStorageMode = "typed";
  overview.snapshots = [];
  overview.pendingHistoricalRebuilds = null;
  overview.pendingHistoricalRebuildsBounded = null;
  overview.historicalPublication = {
    publishedDays: 69,
    publishedDaysBounded: false,
    latestEvidenceDay: "2026-08-16",
    latestComputedAt: "2026-08-17T11:55:00.000Z",
    previewState: "current",
    previewGeneratedAt: "2026-08-17T11:56:00.000Z",
  };
  const health = await fixture("admin-database-health-valid.json");
  assert.equal(health.schemaVersion, "admin-database-health-v0.1");
  await withAdminPage(async path => path === ADMIN_READ_PATHS[0] ? response(overview) : unavailableResponse(),
    async documentRef => {
      const status = documentRef.byId.get("database-health-status");
      await waitFor(() => status.textContent === "All required API databases readable");
      assert.deepEqual(tableTexts(documentRef, "database-health-rows")[1],
        ["Deletion ledger", "Readable", "5 ms", "1 MiB"]);
      await waitFor(() => /Historical model days/u.test(allText(documentRef.byId.get("lifecycle-status"))));
      assert.deepEqual(statusTexts(documentRef, "lifecycle-status")
        .filter(([label]) => /^Historical model/u.test(label)), [["Historical model days: ", "69"]]);
      assert.doesNotMatch(allText(documentRef.byId.get("lifecycle-status")), /unavailable on this host/u);
    }, {}, () => response(health));
});

test("database failures reach attention and older Workers show unavailable without losing overview", async () => {
  const overview = await fixture("admin-overview-valid.json");
  const degraded = await fixture("admin-database-health-valid.json");
  degraded.status = "degraded";
  Object.assign(degraded.databases[0], { status: "unavailable", responseMs: null, databaseBytes: null });
  let reply = () => response(degraded);
  await withAdminPage(async path => path === ADMIN_READ_PATHS[0] ? response(overview) : unavailableResponse(), async documentRef => {
    await waitFor(() => documentRef.byId.get("database-health-status").textContent === "Database checks need attention");
    assert.match(descendantNodes(documentRef.byId.get("operator-attention")).map(node => node.textContent).join(" "), /Database checks need attention/u);
    reply = () => ({ ok: false, status: 404, json: async () => ({ error: { code: "NOT_FOUND" } }) });
    await documentRef.byId.get("refresh").listeners.get("click")();
    await waitFor(() => documentRef.byId.get("database-health-status").textContent === "Database checks unavailable");
    assert.equal(tableTexts(documentRef, "database-health-rows").length, 0);
    assert.match(documentRef.byId.get("database-health-freshness").textContent, /older deployments/u);
    assert.ok(documentRef.byId.get("counts").children.length > 0);
  }, {}, () => reply());
});


test("platform and overall totals use the API union and clear on access refusal", async () => {
  const overview = await fixture("admin-overview-valid.json");
  overview.distribution.cloudflare.observedTotals = {
    macosArchitectures: [
      { architecture: "arm64", requestsLast7Days: 60, sourceAddressesLast7Days: 20 },
      { architecture: "x64", requestsLast7Days: 25, sourceAddressesLast7Days: 10 },
    ],
    platforms: [
      { operatingSystem: "macos", requestsLast7Days: 85, sourceAddressesLast7Days: 25 },
      { operatingSystem: "windows", requestsLast7Days: 8, sourceAddressesLast7Days: 4 },
      { operatingSystem: "linux", requestsLast7Days: 3, sourceAddressesLast7Days: 2 },
    ], overall: { requestsLast7Days: 96, sourceAddressesLast7Days: 29 },
  };
  let refused = false;
  await withAdminPage(async path => refused
    ? { ok: false, status: 403, json: async () => ({ error: { code: "ADMIN_DENIED" } }) }
    : healthyAdminRead(path, overview), async documentRef => {
    assert.deepEqual(tableTexts(documentRef, "distribution-total-rows"), [
      ["Architecture total", "macOS · Apple silicon", "All versions", "69%", "20", "60"],
      ["Architecture total", "macOS · Intel", "All versions", "34%", "10", "25"],
      ["macOS subtotal", "macOS", "All versions", "86%", "25", "85"],
      ["Platform total", "Windows", "All versions", "14%", "4", "8"],
      ["Platform total", "Linux", "All versions", "7%", "2", "3"],
      ["Overall total", "All OS", "All versions", "100%", "29", "96"],
    ]);
    refused = true;
    await documentRef.byId.get("refresh").listeners.get("click")();
    await waitFor(() => tableTexts(documentRef, "distribution-total-rows").length === 0);
    assert.equal(documentRef.byId.get("distribution-source-summary").children.length, 0);
  });
});

test("sampled traffic explains approximations once and keeps source failures visible", async () => {
  const overview = await fixture("admin-overview-valid.json");
  overview.distribution.cloudflare.sampled = true;
  overview.distribution.github.sync.lastFailureCode = "GITHUB_UNAVAILABLE";
  await withAdminPage(async path => healthyAdminRead(path, overview), async documentRef => {
    assert.match(documentRef.byId.get("distribution-estimate-note").textContent, /≈ marks sampled Cloudflare traffic/u);
    assert.match(documentRef.byId.get("distribution-estimate-note").textContent, /only the returned sample/u);
    assert.match(documentRef.byId.get("distribution-source-summary").textContent, /GitHub sync failed/u);
    const cards = documentRef.byId.get("distribution-counts").children.slice(0, 6);
    assert.ok(cards.every(card => !allText(card).includes("Recent history unavailable")));
    assert.ok(cards[0].children[1].textContent.startsWith("≈"));
    assert.match(documentRef.byId.get("distribution-version-coverage").textContent, /Totals are unavailable/u);
  });
});


test("distribution quality summary labels retained evidence after a failed refresh", async () => {
  const overview = await fixture("admin-overview-valid.json");
  let failed = false;
  await withAdminPage(async path => failed ? unavailableResponse() : healthyAdminRead(path, overview), async documentRef => {
    failed = true;
    await documentRef.byId.get("refresh").listeners.get("click")();
    await waitFor(() => documentRef.byId.get("distribution-source-summary").textContent.startsWith("Refresh failed"));
    failed = false;
    await documentRef.byId.get("refresh").listeners.get("click")();
    await waitFor(() => !documentRef.byId.get("distribution-source-summary").textContent.startsWith("Refresh failed"));
  });
});

// Model performance intake (admin-performance-intake-v0.1): its own read lane,
// read-only, with every count labelled and no activation control.
const PERFORMANCE_CARD_LABELS = [
  "Runtime", "Active grants", "Active capabilities", "Reports received, last 24 h",
  "Reports received, last 7 days", "Latest evidence day", "Refusals, last 24 h",
];
const PERFORMANCE_TABLES = [
  "performance-evidence-rows", "performance-arrival-rows", "performance-dictionary-rows",
  "performance-cohort-rows", "performance-refusal-rows", "performance-slot-rows",
];

function performanceStatus(documentRef) {
  return documentRef.byId.get("performance-intake-status").textContent;
}

function performanceSectionText(documentRef) {
  return ["performance-intake-cards", "performance-intake-runtime", "performance-intake-last-run",
    ...PERFORMANCE_TABLES, "performance-intake-window"].map(id => allText(documentRef.byId.get(id))).join(" ");
}

function performanceSparse(base) {
  const sparse = structuredClone(base);
  Object.assign(sparse.runtime, { state: "staged", policyRevision: 1 });
  sparse.grants = {
    active: 0, expired: 0, revoked: 0, total: 0, authorizedLast24Hours: 0, authorizedLast7Days: 0,
    activeByDictionary: [],
  };
  sparse.capabilities = { active: 0, expired: 0, revoked: 0 };
  sparse.reports = {
    current: 0, superseded: 0, contributors: 0, devices: 0, latestReportDay: null, latestAcceptedAt: null,
    byEvidenceDay: [], byArrivalDay: [], byDictionary: [],
    outsideWindow: { evidenceBefore: 0, evidenceAfter: 0, arrivalBefore: 0, arrivalAfter: 0 },
  };
  sparse.cohorts = { bySpeedMode: [], byModel: [], excludedFromPublicationTurns: 0 };
  sparse.refusals = { last24Hours: 0, byDay: [], outsideWindow: { before: 0, after: 0 } };
  sparse.publication = { slots: [], lastRun: null };
  return sparse;
}

function errorResponse(status, code) {
  return { ok: false, status, async json() { return { error: { code } }; } };
}

test("the performance intake section renders every card, table and slot from the origin's fixture", async () => {
  const overview = await fixture("admin-overview-valid.json");
  const intake = await fixture("admin-performance-intake-v01.json");
  const methods = [];
  await withAdminPage(async path => healthyAdminRead(path, overview), async documentRef => {
    await waitFor(() => performanceStatus(documentRef) === "Intake active · accepting reports");
    assert.match(documentRef.byId.get("performance-intake-freshness").textContent,
      /400 UTC days 2034-05-12 to 2035-06-15/u);
    const cards = metricTexts(documentRef, "performance-intake-cards");
    assert.deepEqual(cards.map(([label]) => label), PERFORMANCE_CARD_LABELS);
    assert.deepEqual(cards.map(([, value]) => value), [
      "Active", "2 grant rows", "2 device capabilities", "7 reports", "8 reports", "2035-06-16", "9 refused requests",
    ]);
    assert.match(cards[0][2], /Policy revision 2/u);
    assert.equal(cards[1][2], "2 expired · 1 revoked · 2 grant rows authorized in the last 24 h, 4 in 7 days");
    assert.match(cards[3][2], /^6 accepted \+ 1 replacements, by arrival · whole UTC days, so up to about 48 h$/u);
    assert.match(cards[5][2], /after the observation day/u);
    assert.match(cards[6][2], /upper bound covering up to about 48 h/u);
    const cardNodes = documentRef.byId.get("performance-intake-cards").children;
    assertInfoHint(cardNodes[1].children[0], "Active grants");
    assert.match(cardNodes[1].children[0].children[1].children[1].textContent, /not the number of devices able to report/u);
    assertInfoHint(cardNodes[6].children[0], "Refusals, last 24 h");
    assert.deepEqual(statusTexts(documentRef, "performance-intake-runtime").slice(0, 5), [
      ["Runtime state: ", "Active"],
      ["Policy revision: ", "2"],
      ["Method: ", "performance-daily-histogram-v1 · model-performance-daily-v1"],
      ["Deployed source commit: ", intake.deployment.sourceCommit],
      ["Migration history digest: ", intake.deployment.historySha256],
    ]);
    assert.deepEqual(statusTexts(documentRef, "performance-intake-last-run"), [
      ["Last publication run: ", formatReportingTime(intake.publication.lastRun.finishedAt)],
      ["Published: ", "7 days · Fast"],
      ["Unchanged: ", "1 day · Standard"],
      ["Withheld: ", "No"],
      ["Deferred while empty: ", "No"],
    ]);
    const evidence = tableTexts(documentRef, "performance-evidence-rows");
    assert.equal(evidence.length, 6);
    assert.deepEqual(evidence[0], ["2035-06-15", "2", "0", "3"], "newest evidence day first");
    assert.deepEqual(evidence.at(-1), ["2034-05-12", "1", "0", "1"]);
    assert.deepEqual(tableTexts(documentRef, "performance-arrival-rows")[0], ["2035-06-15", "5", "1"]);
    assert.deepEqual(tableTexts(documentRef, "performance-dictionary-rows"), [
      ["2026-09-21.1", "performance-histogram-v1", "Accepted", "1 inferred from the v1.2 parser", "5", "0", "4"],
      ["2026-09-29.1", "performance-histogram-v1", "Accepted", "None", "2", "1", "2"],
      ["2026-10-10.1", "performance-histogram-v2", "Accepted", "1 declared by the client", "2", "0", "5"],
    ]);
    const cohorts = tableTexts(documentRef, "performance-cohort-rows");
    assert.equal(cohorts.length, 7);
    assert.deepEqual(cohorts[0], ["openai_codex", "gpt-5.5", "Fast", "1", "5"]);
    assert.deepEqual(cohorts[1], ["openai_codex", "gpt-5.5", "Mixed (never published)", "1", "6"]);
    assert.deepEqual(tableTexts(documentRef, "performance-refusal-rows")[0],
      ["2035-06-15", "Capabilities", "403", "TELEMETRY_TRANSPORT_BLOCKED", "7"]);
    const slots = tableTexts(documentRef, "performance-slot-rows");
    assert.equal(slots.length, 12, "every slot has a row; unpublished ones say so");
    assert.deepEqual(slots[0], ["1 day", "Standard", "Published", "2",
      formatReportingTime("2035-06-13T12:00:00.000Z"), "2035-06-13", "1"]);
    assert.deepEqual(slots[1], ["1 day", "Fast", "Not published", "—", "—", "—", "—"]);
    assert.equal(slots[4][2], "Published");
    for (const id of ["performance-evidence-empty", "performance-slot-empty", "performance-cohort-empty"]) {
      assert.equal(documentRef.byId.get(id).hidden, true, id);
    }
    const window = documentRef.byId.get("performance-intake-window").textContent;
    assert.match(window, /outside the window: 1 before, 1 after \(future-dated\)/u);
    assert.match(window, /Refusals outside the window: 4 before, 3 after/u);
    assert.match(window, /15 turns inside the window have an unknown, mixed or other speed mode/u);
    assert.equal(documentRef.byId.get("performance-intake-reconcile").hidden, true);
    assert.doesNotMatch(performanceSectionText(documentRef), /Unavailable on this host/u);
    await waitFor(() => documentRef.byId.get("operator-attention-badge").textContent === "Review · 1");
    assert.match(allText(documentRef.byId.get("operator-attention")),
      /Model performance intake refused requests in the last 24 hours.*9 refused requests/u);
  }, {}, null, options => {
    methods.push(options?.method ?? "GET");
    return response(structuredClone(intake));
  });
  assert.deepEqual(methods, ["GET"], "one read, never a write");
});

test("the performance intake section is read-only: no activation control or write path", async () => {
  const html = await readFile(new URL("../public/admin.html", import.meta.url), "utf8");
  const section = html.match(/<section[^>]*aria-labelledby="performance-intake-title"[\s\S]*?<\/section>/u)?.[0];
  assert.ok(section, "the section exists");
  assert.doesNotMatch(section, /<(button|form|input|select|textarea)\b/u);
  assert.match(section, /no activation control/u);
  const script = await readFile(new URL("../public/admin.js", import.meta.url), "utf8");
  assert.doesNotMatch(script, /telemetryRuntimeActivation|activate_telemetry_performance_runtime/u);
  assert.equal([...script.matchAll(/performance-intake"/gu)].length, 1, "one GET route reference");
});

test("a sparse staged intake and unavailable blocks never read as zero", async () => {
  const overview = await fixture("admin-overview-valid.json");
  const intake = await fixture("admin-performance-intake-v01.json");
  let reply = performanceSparse(intake);
  await withAdminPage(async path => healthyAdminRead(path, overview), async documentRef => {
    await waitFor(() => performanceStatus(documentRef) === "Intake staged · not accepting reports");
    const cards = metricTexts(documentRef, "performance-intake-cards");
    assert.deepEqual(cards.map(([, value]) => value), [
      "Staged", "0 grant rows", "0 device capabilities", "0 reports", "0 reports", "None yet", "0 refused requests",
    ], "a recorded zero is shown as a zero with its unit");
    assert.match(cards[5][2], /latest acceptance none recorded/u);
    assert.equal(tableTexts(documentRef, "performance-evidence-rows").length, 0);
    assert.equal(documentRef.byId.get("performance-evidence-empty").hidden, false);
    assert.match(documentRef.byId.get("performance-evidence-empty").textContent, /No report has an evidence day/u);
    assert.ok(tableTexts(documentRef, "performance-slot-rows").every(row => row[2] === "Not published"));
    assert.deepEqual(statusTexts(documentRef, "performance-intake-last-run"),
      [["Last publication run: ", "No completed run has carried a performance block"]]);
    await waitFor(() => documentRef.byId.get("operator-attention-badge").textContent === "No action indicated");

    reply = structuredClone(intake);
    for (const name of ["grants", "reports", "refusals", "publication"]) reply[name] = { status: "unavailable" };
    await documentRef.byId.get("refresh").listeners.get("click")();
    await waitFor(() => metricTexts(documentRef, "performance-intake-cards")[1][1] === "Unavailable on this host");
    const partial = metricTexts(documentRef, "performance-intake-cards");
    assert.deepEqual(partial.map(([, value]) => value), [
      "Active", "Unavailable on this host", "2 device capabilities", "Unavailable on this host",
      "Unavailable on this host", "Unavailable on this host", "Unavailable on this host",
    ]);
    assert.ok(partial.every(([, value]) => !/^0\b/u.test(value)), "no missing value reads as 0");
    assert.equal(documentRef.byId.get("performance-evidence-empty").textContent, "Unavailable on this host");
    assert.equal(tableTexts(documentRef, "performance-dictionary-rows")[0][3], "Unavailable on this host");
    assert.equal(tableTexts(documentRef, "performance-dictionary-rows")[0][4], "Unavailable on this host");
    assert.equal(documentRef.byId.get("performance-slot-empty").textContent, "Unavailable on this host");
    assert.deepEqual(statusTexts(documentRef, "performance-intake-last-run"),
      [["Last publication run: ", "Unavailable on this host"]]);
    assert.equal(tableTexts(documentRef, "performance-cohort-rows").length, 7, "available blocks still render");
  }, {}, null, () => response(structuredClone(reply)));
});

test("404, other 403s, 503 and malformed intake views are unavailable without touching the overview", async () => {
  const overview = await fixture("admin-overview-valid.json");
  const intake = await fixture("admin-performance-intake-v01.json");
  const malformed = structuredClone(intake);
  malformed.grants.total = 99;
  const cases = [
    [() => errorResponse(404, "NOT_FOUND"), /does not serve the performance intake view \(404\)/u],
    [() => errorResponse(403, "TELEMETRY_TRANSPORT_BLOCKED"), /refused the performance intake view \(403\)/u],
    [() => errorResponse(503, "ADMIN_PERFORMANCE_INTAKE_UNAVAILABLE"), /could not read the performance intake \(503\)/u],
    [() => response(malformed), /malformed and is not shown \(ADMIN_PERFORMANCE_INTAKE_INVALID\)/u],
  ];
  let reply = () => response(structuredClone(intake));
  await withAdminPage(async path => healthyAdminRead(path, overview), async documentRef => {
    await waitFor(() => performanceStatus(documentRef) === "Intake active · accepting reports");
    for (const [next, explanation] of cases) {
      reply = next;
      await documentRef.byId.get("refresh").listeners.get("click")();
      await waitFor(() => performanceStatus(documentRef) === "Performance intake unavailable on this host");
      assert.match(documentRef.byId.get("performance-intake-freshness").textContent, explanation);
      for (const id of PERFORMANCE_TABLES) assert.equal(tableTexts(documentRef, id).length, 0, id);
      assert.equal(documentRef.byId.get("performance-intake-cards").children.length, 0);
      assert.ok(documentRef.byId.get("counts").children.length > 0, "the overview stays rendered");
      assert.equal(documentRef.byId.get("notice").hidden, true, "no owner-access notice");
      assert.doesNotMatch(allText(documentRef.byId.get("operator-attention")), /performance/iu,
        "an absent view is not an attention item");
      reply = () => response(structuredClone(intake));
      await documentRef.byId.get("refresh").listeners.get("click")();
      await waitFor(() => performanceStatus(documentRef) === "Intake active · accepting reports");
    }
  }, {}, null, options => reply(options));
});

test("a transient intake failure keeps the previous dated view labelled stale", async () => {
  const overview = await fixture("admin-overview-valid.json");
  const intake = await fixture("admin-performance-intake-v01.json");
  let fail = false;
  await withAdminPage(async path => healthyAdminRead(path, overview), async documentRef => {
    await waitFor(() => performanceStatus(documentRef) === "Intake active · accepting reports");
    fail = true;
    await documentRef.byId.get("refresh").listeners.get("click")();
    await waitFor(() => performanceStatus(documentRef) === "Refresh failed · previous intake view");
    assert.match(documentRef.byId.get("performance-intake-freshness").textContent,
      /These are previous results, not the current intake/u);
    assert.equal(tableTexts(documentRef, "performance-evidence-rows").length, 6);
    assert.equal(metricTexts(documentRef, "performance-intake-cards")[1][1], "2 grant rows");
    fail = false;
    await documentRef.byId.get("refresh").listeners.get("click")();
    await waitFor(() => performanceStatus(documentRef) === "Intake active · accepting reports");
  }, {}, null, () => {
    if (fail) throw new TypeError("network down");
    return response(structuredClone(intake));
  });
});

test("an owner-access refusal on the intake read or the overview clears the section", async () => {
  const overview = await fixture("admin-overview-valid.json");
  const intake = await fixture("admin-performance-intake-v01.json");
  let refuse = false;
  await withAdminPage(async path => healthyAdminRead(path, overview), async documentRef => {
    await waitFor(() => performanceStatus(documentRef) === "Intake active · accepting reports");
    refuse = true;
    await documentRef.byId.get("refresh").listeners.get("click")();
    await waitFor(() => performanceStatus(documentRef) === "Performance intake unavailable on this host");
    for (const id of PERFORMANCE_TABLES) assert.equal(tableTexts(documentRef, id).length, 0, id);
    assert.equal(documentRef.byId.get("performance-intake-cards").children.length, 0);
    assert.equal(documentRef.byId.get("performance-intake-runtime").children.length, 0);
    assert.match(documentRef.byId.get("notice").textContent, /Owner access is unavailable/u);
    assert.equal(documentRef.byId.get("counts").children.length, 0, "every private section is cleared");
  }, {}, null, () => refuse ? errorResponse(403, "ACCESS_REQUIRED") : response(structuredClone(intake)));

  let overviewRefused = false;
  await withAdminPage(async path => overviewRefused && path === ADMIN_READ_PATHS[0]
    ? errorResponse(401, "AUTH_REQUIRED") : healthyAdminRead(path, overview), async documentRef => {
    await waitFor(() => performanceStatus(documentRef) === "Intake active · accepting reports");
    overviewRefused = true;
    await documentRef.byId.get("refresh").listeners.get("click")();
    await waitFor(() => documentRef.byId.get("performance-intake-cards").children.length === 0);
    assert.equal(performanceStatus(documentRef), "Performance intake unavailable on this host");
    assert.equal(tableTexts(documentRef, "performance-slot-rows").length, 0);
  }, {}, null, () => response(structuredClone(intake)));
});

test("a started activation while staged shows the reconcile-required state; the audit names the result", async () => {
  const overview = await fixture("admin-overview-valid.json");
  const intake = await fixture("admin-performance-intake-v01.json");
  const staged = performanceSparse(intake);
  const details = {
    schemaVersion: "postgres-telemetry-runtime-activation-v1", task: "telemetry_runtime_activation",
    target: "performance", idempotencyKey: "synthetic-activation-key-0001", expectedRevision: 1,
    deployment: { historySha256: intake.deployment.historySha256, sourceCommit: intake.deployment.sourceCommit },
  };
  overview.audit = [
    { action: "run_maintenance", outcome: "started", details, createdAt: "2026-08-17T11:00:00.000Z" },
    { action: "run_maintenance", outcome: "success",
      details: { ...details, fromRevision: 1, toRevision: 2, state: "active", reconciled: true },
      createdAt: "2026-08-16T11:00:00.000Z" },
    { action: "run_maintenance", outcome: "failure",
      details: { task: "telemetry_runtime_activation", target: "performance", code: "ADMIN_ACTION_CONFLICT" },
      createdAt: "2026-08-15T11:00:00.000Z" },
  ];
  let intakeReply = staged;
  await withAdminPage(async path => healthyAdminRead(path, overview), async documentRef => {
    const reconcile = documentRef.byId.get("performance-intake-reconcile");
    await waitFor(() => reconcile.hidden === false);
    assert.match(reconcile.textContent, /Activation needs reconciliation/u);
    assert.match(reconcile.textContent, /TELEMETRY_RUNTIME_ACTIVATION_RECONCILE_REQUIRED/u);
    assert.doesNotMatch(reconcile.textContent, /synthetic-activation-key/u, "the key stays in the audit details");
    await waitFor(() => /needs reconciliation/u.test(allText(documentRef.byId.get("operator-attention"))));
    const rows = documentRef.byId.get("audit-rows").children;
    assertInfoHint(rows[0].children[0].children[0], "Model performance activation");
    assert.deepEqual(rows.map(row => [
      row.children[1].children[0].children[0].textContent, row.children[2].children[0].textContent,
    ]), [
      ["Started, no result", "An activation started without a recorded result. While the runtime stays staged, retrying this key answers TELEMETRY_RUNTIME_ACTIVATION_RECONCILE_REQUIRED; follow the runbook with a new idempotency key."],
      ["Activated", "Model performance intake activated: policy revision 1 to 2, finished by reconciliation."],
      ["Failed", "The activation failed with result code ADMIN_ACTION_CONFLICT."],
    ]);
    assert.match(allText(rows[1]), /Runtime state/u);
    assert.doesNotMatch(allText(rows[1]), /Collection state/u);
    // Once the runtime reads active, the started row is history, not a reconcile state.
    intakeReply = structuredClone(intake);
    await documentRef.byId.get("refresh").listeners.get("click")();
    await waitFor(() => performanceStatus(documentRef) === "Intake active · accepting reports");
    assert.equal(reconcile.hidden, true);
    assert.doesNotMatch(allText(documentRef.byId.get("operator-attention")), /needs reconciliation/u);
  }, {}, null, () => response(structuredClone(intakeReply)));
});

test("usage_v12 and usage_correction activation rows are not model performance activations", async () => {
  const overview = await fixture("admin-overview-valid.json");
  const intake = await fixture("admin-performance-intake-v01.json");
  const staged = performanceSparse(intake);
  const usageDetails = target => ({
    schemaVersion: "telemetry-runtime-activation-v1", task: "telemetry_runtime_activation",
    target, idempotencyKey: `synthetic-${target}-key-0001`, expectedRevision: 1,
  });
  overview.audit = [
    { action: "run_maintenance", outcome: "started", details: usageDetails("usage_v12"),
      createdAt: "2026-08-17T11:00:00.000Z" },
    { action: "run_maintenance", outcome: "started", details: usageDetails("usage_correction"),
      createdAt: "2026-08-16T11:00:00.000Z" },
    { action: "run_maintenance", outcome: "success",
      details: { ...usageDetails("usage_v12"), fromRevision: 1, toRevision: 2, state: "active" },
      createdAt: "2026-08-15T11:00:00.000Z" },
  ];
  await withAdminPage(async path => healthyAdminRead(path, overview), async documentRef => {
    await waitFor(() => documentRef.byId.get("audit-rows").children.length === 3);
    await waitFor(() => documentRef.byId.get("performance-intake-cards").children.length > 0);
    assert.equal(documentRef.byId.get("performance-intake-reconcile").hidden, true,
      "a started usage activation is not a performance reconcile state");
    assert.doesNotMatch(allText(documentRef.byId.get("operator-attention")), /needs reconciliation/u);
    const rows = documentRef.byId.get("audit-rows").children;
    for (const row of rows) {
      assertInfoHint(row.children[0].children[0], "Maintenance pass");
      assert.doesNotMatch(allText(row), /Model performance/u);
      assert.doesNotMatch(allText(row), /Runtime state/u);
    }
    const results = rows.map(row => row.children[1].children[0].children[0].textContent);
    assert.deepEqual(results.slice(0, 2), ["In progress", "In progress"]);
    assert.notEqual(results[2], "Activated");
    assert.doesNotMatch(allText(rows[2]), /policy revision 1 to 2/u);
  }, {}, null, () => response(structuredClone(staged)));
});

test("silence, dictionary refusals and a withheld publication reach attention", async () => {
  const overview = await fixture("admin-overview-valid.json");
  const intake = await fixture("admin-performance-intake-v01.json");
  intake.reports.latestAcceptedAt = "2035-06-12T11:59:59.999Z";
  intake.refusals.byDay.splice(2, 0,
    { day: "2035-06-13", routeId: "telemetry_performance_reports", code: "TELEMETRY_RECORD_INVALID_DICTIONARY_UNACCEPTED", status: 409, refusals: 3 },
    { day: "2035-06-13", routeId: "telemetry_performance_reports", code: "TELEMETRY_TRANSPORT_BLOCKED", status: 403, refusals: 2 });
  intake.publication.lastRun.withheld = "ANALYTICS_V2_PERFORMANCE_POINTS_EXCEEDED";
  await withAdminPage(async path => healthyAdminRead(path, overview), async documentRef => {
    await waitFor(() => documentRef.byId.get("operator-attention-badge").textContent === "Review · 4");
    const attention = allText(documentRef.byId.get("operator-attention"));
    assert.match(attention, /Model performance intake is active but accepted no report in 48 hours/u);
    assert.match(attention, /Model performance reports were refused for their field dictionary/u);
    assert.match(attention, /3 reports refused for an unaccepted dictionary or bucket scheme, and 2 report refusals 403/u);
    assert.match(attention, /The last community model performance publication was withheld/u);
    assert.match(attention, /ANALYTICS_V2_PERFORMANCE_POINTS_EXCEEDED/u);
    assert.match(statusTexts(documentRef, "performance-intake-last-run")[3][1], /^Yes: too many points for one slot/u);
  }, {}, null, () => response(structuredClone(intake)));
});

test("admin v0.4 renders declared Pro10 reference values and correct own-plan values without changing old v0.3", async () => {
  for (const [preview, reference, labels, ownValues] of [
    [createAdminAllowancePreviewPayload(), "Pro 20×", ["Pro 20×", "Pro 5×", "Plus"], ["$2,119", "$479", "$95"]],
    [createAdminPro10AllowancePreviewPayload(), "Pro 10×", ["Pro 10×", "Pro 5×", "Pro Max 25×", "Plus"], ["$2,119", "$959", "$5,298", "$190"]],
  ]) {
    await withAllowancePage(preview, async documentRef => {
      assert.equal(documentRef.byId.get("admin-community-basis-heading").textContent, `${reference}-equivalent allowance`);
      assert.equal(allowanceNodes(documentRef, ".admin-allowance-unit")[0].textContent, `API-equivalent USD / ${reference} week`);
      assert.equal(allowanceNodes(documentRef, ".admin-allowance-value")[0].textContent, "$2,169");
      for (const mode of ["plans", "models"]) {
        selectAllowanceControl(documentRef, "admin-community-mode-controls", `button[data-allowance-mode="${mode}"]`);
        const svg = allowanceNodes(documentRef, 'svg[role="img"]')[0];
        assert.match(svg.getAttribute("aria-description"), new RegExp(`${reference} basis`, "u"));
        assert.ok(svg.getAttribute("aria-label").includes(`${reference}-equivalent`));
        assert.equal(allowanceNodes(documentRef, ".allowance-summary-caption")[0].textContent, `API-equivalent USD / ${reference} week`);
        assert.ok(allowanceNodes(documentRef, ".admin-allowance-dot").every(dot => dot.getAttribute("aria-label").includes(`/${reference} week`)));
        if (mode === "models") {
          const cards = allowanceNodes(documentRef, ".admin-allowance-plan-summary");
          assert.equal(cards.find(card => card.querySelector("h3").textContent === "GPT-5.6 Sol").querySelector(".allowance-summary-value").textContent, "$2,469");
          continue;
        }
        const cards = allowanceNodes(documentRef, ".admin-allowance-plan-summary");
        assert.deepEqual(cards.map(card => card.querySelector("h3").textContent), labels);
        assert.deepEqual(cards.map(card => card.querySelector(".allowance-plan-value").textContent), ownValues.map(value => `This plan: ${value}/week at API prices`));
        assert.deepEqual(cards.map(card => card.querySelector(".allowance-summary-value").textContent),
          preview.plans.map(plan => new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 0 }).format(preview.days.at(-1).byPlanType[plan.planType].centralUsd)));
        const text = descendantNodes(documentRef.byId.get("admin-community-allowance-result")).map(node => node.textContent).join(" ");
        assert.ok(text.includes(`Chart scaled to ${reference}`));
        if (preview.schemaVersion.endsWith("v0.4")) {
          assert.ok(cards[2].classList.contains("allowance-series-3"), "Pro Max has an existing distinct reviewed color");
          assert.match(text, /Pro 5× ×2, Pro Max 25× ×0.4, Plus ×10/u);
          assert.doesNotMatch(text, /Pro 20[×x]/u);
          const container = documentRef.byId.get("admin-community-allowance-result");
          const legend = container.querySelector('button[data-allowance-plan="promax"]');
          container.listeners.get("click")({ target: legend });
          assert.equal(container.querySelector('button[data-allowance-plan="promax"]').getAttribute("aria-pressed"), "true");
          assert.equal(container.querySelectorAll(".admin-allowance-dot").length, 30);
          assert.equal(container.querySelector(".admin-allowance-dot").getAttribute("aria-label").includes("Pro Max 25×"), true);
          assert.ok(container.querySelectorAll(".admin-allowance-dot").at(-1).getAttribute("aria-label").includes("$2,119/Pro 10× week"), "chart retains the published reference amount, separate from the $5,298 own-plan card value");
        }
      }
    });
  }
});


test("admin v0.4 and v0.5 leave unavailable Pro Max evidence explicit without an invented own-plan value", async () => {
  for (const build of [createAdminPro10AllowancePreviewPayload, createAdminPro20PromaxAllowancePreviewPayload]) {
    const preview = build();
    for (const day of preview.days) day.byPlanType.promax = {
      fitCount: 0, participantCount: 0, centralUsd: null, band80Usd: null,
    };
    await withAllowancePage(preview, async documentRef => {
      selectAllowanceControl(documentRef, "admin-community-mode-controls", 'button[data-allowance-mode="plans"]');
      const card = allowanceNodes(documentRef, ".admin-allowance-plan-summary")[2];
      assert.equal(card.querySelector("h3").textContent, "Pro Max 25×");
      assert.equal(card.querySelector(".allowance-summary-value").textContent, "—");
      assert.equal(card.querySelector(".allowance-plan-value"), null);
      assert.match(descendantNodes(card).map(node => node.textContent).join(" "), /No qualifying fits/u);
      assert.equal(allowanceNodes(documentRef, ".admin-allowance-dot").some(dot => dot.classList.contains("allowance-series-3")), false);
    });
  }
});

test("live-shaped 43-model admin previews render every basis and keep the added model's exact value", async () => {
  for (const [build, reference] of [[createAdminAllowancePreviewPayload, "Pro 20×"],
    [createAdminPro10AllowancePreviewPayload, "Pro 10×"], [createAdminPro20PromaxAllowancePreviewPayload, "Pro 20×"]]) {
    await withAllowancePage(withSeptember29AdminHistory(build()), async documentRef => {
      assert.equal(documentRef.byId.get("admin-community-basis-heading").textContent, `${reference}-equivalent allowance`);
      selectAllowanceControl(documentRef, "admin-community-mode-controls", 'button[data-allowance-mode="models"]');
      const cards = allowanceNodes(documentRef, ".admin-allowance-plan-summary");
      const added = cards.find(card => card.querySelector("h3").textContent === "GPT-6.1 Sol");
      assert.ok(added, "known live model is displayed rather than discarded");
      assert.equal(added.querySelector(".allowance-summary-value").textContent, "$1,235");
      const container = documentRef.byId.get("admin-community-allowance-result");
      const legend = container.querySelector('button[data-allowance-model-focus="gpt-6.1-sol"]');
      assert.ok(legend);
      container.listeners.get("click")({ target: legend });
      assert.ok(container.querySelectorAll(".admin-allowance-dot").some(dot =>
        dot.getAttribute("aria-label").includes(`$1,235/${reference} week`)));
    });
  }
});


test("admin v0.5 renders the Pro 20× unit with Pro Max ×0.8 and every plan's own week, Pro Max included", async () => {
  const preview = createAdminPro20PromaxAllowancePreviewPayload();
  await withAllowancePage(preview, async documentRef => {
    assert.equal(documentRef.byId.get("admin-community-basis-heading").textContent, "Pro 20×-equivalent allowance");
    assert.equal(allowanceNodes(documentRef, ".admin-allowance-unit")[0].textContent, "API-equivalent USD / Pro 20× week");
    selectAllowanceControl(documentRef, "admin-community-mode-controls", 'button[data-allowance-mode="plans"]');
    const cards = allowanceNodes(documentRef, ".admin-allowance-plan-summary");
    assert.deepEqual(cards.map(card => card.querySelector("h3").textContent), ["Pro 20×", "Pro 5×", "Pro Max 25×", "Plus"]);
    const money = value => new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 0 }).format(value);
    const latest = preview.days.at(-1).byPlanType;
    assert.deepEqual(cards.map(card => card.querySelector(".allowance-plan-value")?.textContent),
      preview.plans.map(plan => `This plan: ${money(latest[plan.planType].centralUsd / plan.multiplier)}/week at API prices`),
      "Pro Max keeps its own-plan line under the declared x0.8, not the three-plan default");
    assert.deepEqual(cards.map(card => card.querySelector(".allowance-plan-value")?.textContent),
      ["$2,119", "$479", "$2,649", "$95"].map(value => `This plan: ${value}/week at API prices`));
    assert.deepEqual(cards.map(card => card.querySelector(".allowance-summary-value").textContent),
      preview.plans.map(plan => money(latest[plan.planType].centralUsd)), "cards keep the published reference amount");
    assert.ok(cards[2].classList.contains("allowance-series-3"), "Pro Max keeps its reviewed series color");
    const text = descendantNodes(documentRef.byId.get("admin-community-allowance-result")).map(node => node.textContent).join(" ");
    assert.match(text, /Chart scaled to Pro 20×: Pro 20× ×1, Pro 5× ×4, Pro Max 25× ×0.8, Plus ×20/u);
    assert.doesNotMatch(text, /Pro 10[×x]/u);
  });
});


test("admin.js links against a public reader that predates v1.5 and spells the v1.5 normalization exactly", async () => {
  // admin.js ships in the Worker bundle; community-data.js is a separately
  // deployed public asset. Importing only names the v1.4 reader already
  // exports keeps the console linkable whichever side deploys first.
  const source = await readFile(new URL("../public/admin.js", import.meta.url), "utf8");
  const imports = [...source.matchAll(/import\s*\{([^}]*)\}\s*from\s*"\.\/community-data\.js"/gu)];
  assert.equal(imports.length, 1);
  assert.deepEqual(imports[0][1].split(",").map(name => name.trim()).filter(Boolean).sort(),
    ["COMMUNITY_ALLOWANCE_NORMALIZATION", "COMMUNITY_ALLOWANCE_PRO10_NORMALIZATION", "planWeeklyApiEquivalentUsd"]);
  assert.ok(source.includes(`"${COMMUNITY_ALLOWANCE_PRO20_PROMAX_NORMALIZATION}"`),
    "the admin's spelled-out v1.5 normalization matches the public reader's");
});

test("v5 reconstruction shows activation separately from upload and published days", async () => {
  const overview = await fixture("admin-overview-valid.json");
  const progress = await fixture("admin-reconstruction-full-refresh-valid.json");
  progress.schemaVersion = 5;
  progress.v12Freshness = { state: "available", latestHeadUpdatedAt: "2026-10-11T07:10:00.000Z",
    latestActivationRecordedAt: "2026-10-11T07:11:00.000Z", latestActivatedThroughDay: "2026-10-09" };
  await withAdminPage(async path => path === ADMIN_READ_PATHS[3] ? response(progress) : healthyAdminRead(path, overview), async documentRef => {
    await waitFor(() => reconstructionText(documentRef).includes("Newest activated v1.2 range through 2026-10-09"));
    const text = reconstructionText(documentRef);
    assert.ok(text.includes(`Latest stored v1.2 head update ${formatReportingTime(progress.v12Freshness.latestHeadUpdatedAt)}`));
    assert.ok(text.includes(`Latest recorded v1.2 activation ${formatReportingTime(progress.v12Freshness.latestActivationRecordedAt)}`));
    assert.match(text, /Latest published evidence day 2026-10-10/u);
    assert.match(text, /can include empty days/u);
  });
});

test("an old origin rejects the opt-in and falls back to v4 without inventing activation", async () => {
  const overview = await fixture("admin-overview-valid.json");
  const progress = await fixture("admin-reconstruction-full-refresh-valid.json");
  const oldPath = "/api/v1/admin/reconstruction-progress?detail=preparation";
  let fellBack = false;
  await withAdminPage(async path => {
    if (path === ADMIN_READ_PATHS[3]) return { ok: false, status: 400, async json() { return { error: { code: "BODY_INVALID" } }; } };
    if (path === oldPath) { fellBack = true; return response(progress); }
    return healthyAdminRead(path, overview);
  }, async documentRef => {
    await waitFor(() => reconstructionText(documentRef).includes("Latest recorded v1.2 activation Unavailable"));
    assert.equal(fellBack, true);
    assert.match(reconstructionText(documentRef), /Newest activated v1.2 range through Unavailable/u);
  });
});
