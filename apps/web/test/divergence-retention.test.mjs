import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { LOCAL_COMPANION_SCHEMA_VERSION, normalizeWindowBreakdown } from "../public/data-client.js";

const source = await readFile(new URL("../public/app.js", import.meta.url), "utf8");
const html = await readFile(new URL("../public/index.html", import.meta.url), "utf8");
const styles = await readFile(new URL("../public/styles.css", import.meta.url), "utf8");
const start = source.indexOf("let nextDivergenceBreakdownId = 0;");
const end = source.indexOf("\n/**\n * Whether a series draws its data points", start);
assert.ok(start >= 0 && end > start);

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}
const settle = () => new Promise((resolve) => setImmediate(resolve));
const period = (startMs = 100) => ({
  startMs, endMs: startMs + 100, startAt: "start", endAt: "end",
  durationMs: 100, direction: "under_costed", absPeakDriftPp: 2,
  peakDriftPp: 2, signedAucPpHours: 1,
  contributors: { costUsd: 2, totalTokens: 100, usageEvents: 1,
    unpricedEventShare: 0, unpricedEvents: 0 },
});
const snapshot = (generation = "1", planType = "pro", mode = "local") => ({
  mode, accounting: { generation }, allowancePlanSelection: { planType },
  timeline: { usage: [], planScoped: { planScope: {
    planType, cohortId: "synthetic", methodVersion: "plan-era-v1", basisFamilyId: "basis",
    sourceGeneration: generation, sourceGenerationFingerprint: `fingerprint-${generation}`,
  } } },
});
const result = (model = "gpt-6-astra") => ({
  status: "available", costUsd: 2, events: 1, unpricedEvents: 0,
  byModel: [{ model, costUsd: 2, events: 1, unpricedEvents: 0 }],
  bySpeed: {}, fastCostUsd: 0, unpricedShare: 0,
});

test("window prices distinguish unmatched, partial, real zero and absent coverage", async () => {
  const raw = { status: "available", events: 4, unpricedEvents: 2, costUsd: 2,
    byModel: [
      { model: "unmatched", events: 1, unpricedEvents: 1, costUsd: 0 },
      { model: "mixed", events: 2, unpricedEvents: 1, costUsd: 2 },
      { model: "zero", events: 1, unpricedEvents: 0, costUsd: 0 },
      { model: "missing", events: 1, costUsd: 0 },
      { model: "invalid", events: 1, unpricedEvents: 2, costUsd: 0 },
    ], bySpeed: { fast: { events: 1, unpricedEvents: 1, costUsd: 0 },
      standard: { events: 3, unpricedEvents: 1, costUsd: 2 } } };
  const normalized = normalizeWindowBreakdown({ schemaVersion: "local-companion-v1", breakdown: raw });
  const breakdown = normalizeWindowBreakdown({ schemaVersion: LOCAL_COMPANION_SCHEMA_VERSION, breakdown: raw });
  assert.equal(normalized.status, "unavailable");
  assert.equal(breakdown.status, "available");
  assert.deepEqual(breakdown.byModel.map(row => row.costUsd), [null, 2, 0, null, null]);
  assert.equal(breakdown.bySpeed.fast.costUsd, null);
  const h = harness(); h.render(snapshot(), [period()]); h.toggle().click();
  h.requests[0].resolve(breakdown); await settle();
  const text = h.panel().textContent.replace(/\s+/gu, " ");
  assert.match(text, /unmatched accounting\.pricing\.noMatch accounting\.model\.shareWithheld/);
  assert.match(text, /mixed accounting\.pricing\.partialAmount 2 accounting\.pricing\.partialAmount 100/);
  assert.match(text, /zero 0 accounting\.pricing\.partialAmount 0/);
  assert.match(text, /missing accounting\.model\.shareWithheld accounting\.model\.shareWithheld/);
  assert.match(text, /invalid accounting\.model\.shareWithheld accounting\.model\.shareWithheld/);
  assert.match(text, /divergence\.breakdown\.speedRow divergence\.speed\.fast\s+accounting\.pricing\.noMatch/);
  const zero = normalizeWindowBreakdown({ schemaVersion: LOCAL_COMPANION_SCHEMA_VERSION, breakdown: {
    status: "available", events: 1, unpricedEvents: 0, costUsd: 0,
    byModel: [{ model: "zero", events: 1, unpricedEvents: 0, costUsd: 0 }], bySpeed: {},
  } });
  const second = harness();
  second.render(snapshot(), [{ ...period(), contributors: { costUsd: 0, usageEvents: 1,
    totalTokens: 10, unpricedEvents: 1, unpricedEventShare: 1 } }]);
  second.toggle().click(); second.requests[0].resolve(zero); await settle();
  assert.match(second.panel().textContent, /zero 0\s+accounting\.model\.shareWithheld/);
  assert.match(second.panel().textContent, /divergence\.mix accounting\.pricing\.noMatch/);
});

test("an event with only some components priced qualifies the amount, share and speeds", async () => {
  const partial = { events: 1, unpricedEvents: 0, partiallyPricedEvents: 1, costUsd: 2 };
  const normalize = row => normalizeWindowBreakdown({ schemaVersion: LOCAL_COMPANION_SCHEMA_VERSION,
    breakdown: { status: "available", ...row,
      byModel: [{ model: "partial", ...row }], bySpeed: { fast: row, ultrafast: row },
      fastCostUsd: 2, ultrafastCostUsd: 2,
    },
  });
  const result = normalize(partial);
  for (const row of [result, result.byModel[0], result.bySpeed.fast, result.bySpeed.ultrafast]) {
    assert.equal(row.unpricedEvents, 0);
    assert.equal(row.partiallyPricedEvents, 1);
    assert.equal(row.unpricedShare, 0);
  }
  const h = harness();
  h.render(snapshot(), [{ ...period(), contributors: { ...partial, totalTokens: 10,
    usageEvents: 1, unpricedEventShare: 0 } }]);
  h.toggle().click();
  h.requests[0].resolve(result); await settle();
  const text = h.panel().textContent.replace(/\s+/gu, " ");
  assert.match(text, /divergence\.mix accounting\.pricing\.partialAmount 2/);
  assert.match(text, /partial accounting\.pricing\.partialAmount 2 accounting\.pricing\.partialAmount 100/);
  for (const speed of ["fast", "ultrafast"]) {
    assert.ok(text.includes("divergence.speed." + speed + " accounting.pricing.partialAmount 2"));
    assert.ok(text.includes("divergence.breakdown." + speed + "Cost accounting.pricing.partialAmount 2"));
  }
  for (const count of [1.5, -1, 2, "1", null]) {
    const invalid = normalize({ ...partial, partiallyPricedEvents: count });
    for (const row of [invalid, invalid.byModel[0], invalid.bySpeed.fast]) {
      assert.equal(row.costUsd, null);
      assert.equal(row.unpricedEvents, null);
      assert.equal(row.partiallyPricedEvents, null);
    }
  }
  assert.equal(normalize({ ...partial, unpricedEvents: 1 }).costUsd, null);
  assert.equal(normalize({ ...partial, partiallyPricedEvents: undefined }).partiallyPricedEvents, null);
});

function harness() {
  const document = { activeElement: null };
  class Element {
    constructor(tag, className = "", text = "") {
      this.tag = tag; this.className = className; this.text = text;
      this.children = []; this.attributes = new Map(); this.listeners = new Map();
    }
    append(...items) { this.children.push(...items); }
    setAttribute(key, value) { this.attributes.set(key, String(value)); }
    getAttribute(key) { return this.attributes.get(key); }
    addEventListener(key, listener) { this.listeners.set(key, listener); }
    click() { this.listeners.get("click")(); }
    focus() { document.activeElement = this; }
    get textContent() { return this.text + this.children.map((child) => child.textContent).join(""); }
  }
  const elements = new Map([
    "list", "empty", "summary", "caveat", "pagination", "page-status",
    "page-prev", "page-next",
  ]
    .map((key) => [`#divergence-${key}`, new Element("div")]));
  const requests = [];
  const focusedPeriods = [];
  const node = (...args) => new Element(...args);
  const translate = (key, values = {}) => `${key} ${Object.values(values).join(" ")}`;
  const dependencies = {
    document, node, rawNode: node,
    localizedNode: (tag, cls, key, values) => node(tag, cls, translate(key, values)),
    setLocalizedText: (element, key, values) => { element.text = translate(key, values); },
    setLocalizedPluralText: () => {},
    clear: (element) => { element.children = []; element.text = ""; },
    $: (id) => elements.get(id), t: translate,
    detectDeviationPeriods: (periods) => ({ periods, totalFound: periods.length }),
    accountingPeriod: () => null,
    focusTrendsPeriod: period => focusedPeriods.push(period),
    localClient: { windowBreakdown(from, to) {
      const request = { from, to, ...deferred() }; requests.push(request); return request.promise;
    } },
  };
  for (const name of ["formatChartTimestamp", "formatSpanLength", "formatPp",
    "formatSignedPp", "formatSignedPpHours", "formatApiMoney", "compact",
    "formatPercent", "formatNumber", "formatModelName"]) dependencies[name] = String;
  const api = Function(...Object.keys(dependencies), `${source.slice(start, end)}
    return {
      render: renderDivergencePeriods,
      state: divergenceDetails,
      next() { divergenceTablePage += 1; renderDivergencePeriodPage(); },
      previous() { divergenceTablePage -= 1; renderDivergencePeriodPage(); },
    };`
  )(...Object.values(dependencies));
  return { ...api, requests, document, focusedPeriods,
    element: (id) => elements.get(id),
    card: () => elements.get("#divergence-list").children[0],
    toggle: () => elements.get("#divergence-list").children[0].children.at(-2),
    panel: () => elements.get("#divergence-list").children[0].children.at(-1),
  };
}

test("divergence cards lead with the signed peak gap and focus the exact period without fetching details", () => {
  for (const direction of ["under_costed", "over_costed"]) {
    const h = harness(), selected = { ...period(), direction, peakDriftPp: direction === "under_costed" ? 2 : -2 };
    h.render(snapshot(), [selected]);
    const card = h.card();
    assert.equal(card.children[1].children[0].textContent, String(selected.peakDriftPp));
    assert.match(card.children[1].getAttribute("title"), /trends.gapExplanation/);
    assert.match(card.children[2].textContent, direction === "under_costed" ? /trends.faster/ : /trends.slower/);
    card.children.find(child => child.className.includes("divergence-focus")).click();
    assert.deepEqual(h.focusedPeriods, [selected]);
    assert.equal(h.requests.length, 0);
    assert.equal(h.panel().hidden, true);
  }
});

test("expanded details and keyboard focus survive unchanged snapshots without another request", async () => {
  const h = harness();
  h.render(snapshot(), [period()]);
  h.toggle().click(); h.toggle().focus();
  h.requests[0].resolve(result()); await settle();
  assert.match(h.panel().textContent, /gpt-6-astra/);
  h.render(snapshot(), [period()]);
  assert.equal(h.toggle().getAttribute("aria-expanded"), "true");
  assert.equal(h.document.activeElement, h.toggle());
  assert.equal(h.panel().hidden, false);
  assert.match(h.panel().textContent, /gpt-6-astra/);
  assert.equal(h.requests.length, 1);
});

test("period breakdowns use the keyed speed contract and explain their purpose", async () => {
  const h = harness(); h.render(snapshot(), [period()]); h.toggle().click();
  h.requests[0].resolve({ ...result(), bySpeed: {
    standard: { costUsd: 1, events: 2 }, fast: { costUsd: .8, events: 1 }, unknown: { costUsd: .2, events: 1 },
  } });
  await settle();
  assert.match(h.panel().textContent, /trends.mixPurpose/);
  assert.match(h.panel().textContent, /divergence.speed.standard/);
  assert.match(h.panel().textContent, /divergence.speed.fast/);
  assert.equal(h.panel().textContent.match(/divergence.speed.unknown/g).length, 1);
  assert.equal(h.panel().children.some(child => child.className.includes("divergence-retry")), false);
});

test("failed initial and retained breakdowns offer a bounded retry without closing the panel", async () => {
  const h = harness(); h.render(snapshot(), [period()]); h.toggle().click();
  h.requests[0].resolve(null); await settle();
  let retry = h.panel().children.find(child => child.className.includes("divergence-retry"));
  assert.ok(retry);
  retry.click(); retry.click();
  assert.equal(h.requests.length, 2, "pending retries cannot duplicate a request");
  assert.equal(h.document.activeElement, h.toggle(), "loading must not discard keyboard focus with the retry button");
  assert.equal(h.panel().hidden, false);
  h.requests[1].resolve(result()); await settle();
  assert.match(h.panel().textContent, /gpt-6-astra/);
  h.render(snapshot("2"), [period()]);
  h.requests[2].resolve(null); await settle();
  assert.match(h.panel().textContent, /gpt-6-astra/);
  assert.match(h.panel().textContent, /trends.mixRetained/);
  retry = h.panel().children.find(child => child.className.includes("divergence-retry"));
  retry.click(); h.requests[3].resolve(result("updated")); await settle();
  assert.match(h.panel().textContent, /updated/);
  assert.doesNotMatch(h.panel().textContent, /trends.mixRetained/);
});

test("new revisions refresh behind retained details and failed refreshes can retry", async () => {
  const h = harness(); h.render(snapshot(), [period()]); h.toggle().click();
  h.requests[0].resolve(result()); await settle();
  h.render(snapshot("2"), [period()]);
  assert.match(h.panel().textContent, /gpt-6-astra/);
  h.requests[1].resolve({ status: "unavailable" }); await settle();
  assert.match(h.panel().textContent, /gpt-6-astra/);
  h.toggle().click(); h.toggle().click();
  assert.equal(h.requests.length, 3);
  h.requests[2].resolve(result("gpt-5.6-sol")); await settle();
  assert.match(h.panel().textContent, /gpt-5.6-sol/);
});

test("initial failure retries and a superseded response cannot replace the current revision", async () => {
  const h = harness(); h.render(snapshot(), [period()]); h.toggle().click();
  h.requests[0].resolve(null); await settle();
  assert.match(h.panel().textContent, /unavailablePlain/);
  h.toggle().click(); h.toggle().click();
  h.render(snapshot("2"), [period()]);
  assert.equal(h.requests.length, 2, "one pending request per window");
  h.requests[1].resolve(result("old")); await settle();
  assert.equal(h.requests.length, 3);
  assert.doesNotMatch(h.panel().textContent, /old/);
  h.requests[2].resolve(result("current")); await settle();
  assert.match(h.panel().textContent, /current/);
});

test("different windows, evidence, plan cohorts and demo do not inherit pending or successful details", async () => {
  for (const change of [
    { data: snapshot(), periods: [period(200)] },
    { data: snapshot(), periods: [{ ...period(), contributors: { ...period().contributors, costUsd: 3 } }] },
    { data: snapshot("1", "plus"), periods: [period()] },
    { data: { ...snapshot(), timeline: { planScoped: { planScope: { ...snapshot().timeline.planScoped.planScope, cohortId: "another" } } } }, periods: [period()] },
    { data: snapshot("1", "pro", "demo"), periods: [period()] },
  ]) {
    const h = harness(); h.render(snapshot(), [period()]); h.toggle().click();
    h.render(change.data, change.periods);
    h.requests[0].resolve(result("old")); await settle();
    assert.equal(h.toggle().getAttribute("aria-expanded"), "false");
    assert.doesNotMatch(h.panel().textContent, /old/);
    if (change.data.mode === "demo") {
      h.toggle().click(); assert.equal(h.requests.length, 1);
    }
  }
});

test("detail retention covers every pageable window and clears with the result set", () => {
  const h = harness();
  h.render(snapshot(), Array.from({ length: 25 }, (_, i) => period(100 * i)));
  assert.equal(h.state.size, 25);
  h.render(snapshot(), [period(999)]);
  assert.equal(h.state.size, 1);
  h.render(snapshot(), []);
  assert.equal(h.state.size, 0);
});

test("all divergence periods are reachable ten rows at a time", () => {
  const h = harness();
  h.render(snapshot(), Array.from({ length: 25 }, (_, i) => period(100 * i)));

  assert.equal(h.element("#divergence-list").children.length, 10);
  assert.equal(h.element("#divergence-pagination").hidden, false);
  assert.equal(h.element("#divergence-page-prev").disabled, true);
  assert.equal(h.element("#divergence-page-next").disabled, false);
  assert.match(h.element("#divergence-page-status").textContent, /1 10 25/u);

  h.next();
  assert.equal(h.element("#divergence-list").children.length, 10);
  assert.equal(h.element("#divergence-page-prev").disabled, false);
  assert.equal(h.element("#divergence-page-next").disabled, false);
  assert.match(h.element("#divergence-page-status").textContent, /11 20 25/u);

  h.next();
  assert.equal(h.element("#divergence-list").children.length, 5);
  assert.equal(h.element("#divergence-page-prev").disabled, false);
  assert.equal(h.element("#divergence-page-next").disabled, true);
  assert.match(h.element("#divergence-page-status").textContent, /21 25 25/u);

  h.next();
  assert.equal(h.element("#divergence-list").children.length, 5);
  h.previous();
  assert.equal(h.element("#divergence-list").children.length, 10);
});

test("a changed divergence population returns to the first page", () => {
  const h = harness();
  h.render(snapshot(), Array.from({ length: 25 }, (_, i) => period(100 * i)));
  h.next();
  assert.match(h.element("#divergence-page-status").textContent, /11 20 25/u);

  h.render(snapshot(), Array.from({ length: 12 }, (_, i) => period(1_000 + 100 * i)));
  assert.equal(h.element("#divergence-list").children.length, 10);
  assert.equal(h.element("#divergence-page-prev").disabled, true);
  assert.match(h.element("#divergence-page-status").textContent, /1 10 12/u);
});

test("paging away and back preserves an expanded loaded breakdown", async () => {
  const h = harness();
  h.render(snapshot(), Array.from({ length: 25 }, (_, i) => period(100 * i)));
  h.toggle().click();
  h.requests[0].resolve(result());
  await settle();

  h.next();
  h.previous();
  assert.equal(h.toggle().getAttribute("aria-expanded"), "true");
  assert.equal(h.panel().hidden, false);
  assert.match(h.panel().textContent, /gpt-6-astra/u);
  assert.equal(h.requests.length, 1);
});

test("single-page divergence results hide the pager", () => {
  const h = harness();
  h.render(snapshot(), Array.from({ length: 10 }, (_, i) => period(100 * i)));
  assert.equal(h.element("#divergence-list").children.length, 10);
  assert.equal(h.element("#divergence-pagination").hidden, true);
});

test("the Trends page ships accessible divergence pager controls", () => {
  assert.match(html, /id="divergence-pagination"[^>]*hidden/u);
  assert.match(
    html,
    /id="divergence-page-prev"[^>]*aria-controls="divergence-list"/u,
  );
  assert.match(html, /id="divergence-page-status"[^>]*role="status"/u);
  assert.match(
    html,
    /id="divergence-page-next"[^>]*aria-controls="divergence-list"/u,
  );
  assert.match(
    styles,
    /@media \(max-width: 520px\)[\s\S]*?\.divergence-panel \.table-pagination-status \{[\s\S]*?grid-column: 1 \/ -1;/u,
  );
});


test("installed companion real-local mode loads details and changed accounting fingerprint refreshes", async () => {
  const h = harness();
  const data = snapshot("1", "pro", "real_local_evidence");
  data.accounting.generationFingerprint = "first";
  h.render(data, [period()]); h.toggle().click();
  assert.equal(h.requests.length, 1);
  h.requests[0].resolve(result("original")); await settle();
  h.render({ ...data, accounting: { ...data.accounting, generationFingerprint: "second" } }, [period()]);
  assert.equal(h.requests.length, 2);
  assert.match(h.panel().textContent, /original/);
  h.requests[1].resolve(result("updated")); await settle();
  assert.match(h.panel().textContent, /updated/);
});

test("collapsing a pending superseded revision keeps the reopened window retryable", async () => {
  const h = harness(); h.render(snapshot(), [period()]); h.toggle().click();
  h.render(snapshot("2"), [period()]);
  h.toggle().click();
  h.requests[0].resolve(result("superseded")); await settle();
  assert.equal(h.requests.length, 1);
  h.toggle().click();
  assert.equal(h.requests.length, 2);
  assert.doesNotMatch(h.panel().textContent, /superseded/);
  h.requests[1].resolve(result("current")); await settle();
  assert.match(h.panel().textContent, /current/);
});
