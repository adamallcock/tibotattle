// S-OPS §6.2 (V-1..V-9): the catalog shadow's report, pure
// (src/analytics-v2/catalog-shadow.ts, with the binding module's hashes from
// src/catalog-shadow-binding.ts). E1 builds the export-equivalent basis and
// reports an examined pair's passes unavailable; the verdict function, the
// completeness predicate and the paging, classification and spend helpers
// already carry the examined rules, so these specs drive them with crafted
// passes. No database, bundle, key or content: every value is synthetic.
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  ANALYTICS_CATALOG_SHADOW_LIMITS,
  ANALYTICS_CATALOG_SHADOW_RECEIPT_VERSION,
  ANALYTICS_CATALOG_SHADOW_REFUSALS,
  analyticsCatalogShadowBasis,
  analyticsCatalogShadowBindingIssued,
  analyticsCatalogShadowChangedDays,
  analyticsCatalogShadowCoverageUpgrade,
  analyticsCatalogShadowGroupClass,
  analyticsCatalogShadowHeadClass,
  analyticsCatalogShadowOutcome,
  analyticsCatalogShadowPage,
  analyticsCatalogShadowSkipsIdentical,
  analyticsCatalogShadowVerdict,
  computeAnalyticsCatalogShadow,
  largerSpendDeltaUsd,
  spendDeltaUsd,
  validAnalyticsCatalogShadowReportCore,
  type AnalyticsCatalogShadowPasses,
  type AnalyticsCatalogShadowReportCore,
  type AnalyticsCatalogShadowWindow,
} from "../src/analytics-v2/catalog-shadow";
import {
  CATALOG_SHADOW_BINDING_METHOD,
  CATALOG_SHADOW_REPORT_METHOD,
  catalogShadowBindingSha256,
  catalogShadowReportSha256,
} from "../src/catalog-shadow-binding";
import { canonicalJson } from "../src/canonical-json";
import { ANALYTICS_REPRICE_REFUSALS } from "../cloud-run/analytics-reprice.mjs";

const KERNEL = 19;
const DIGEST_2 = "4812245af93041031901f29dc17270d9e4be0f151f8dd9f2c637049bf89ae8b5";
const DIGEST_3 = "3".repeat(64);
const REGISTRY = "d".repeat(64);
const OTHER_REGISTRY = "e".repeat(64);
const COMPILED = Object.freeze({ manifestVersion: 1, manifestDigest: null });
const MANIFEST_2 = Object.freeze({ manifestVersion: 2, manifestDigest: DIGEST_2 });
const MANIFEST_3 = Object.freeze({ manifestVersion: 3, manifestDigest: DIGEST_3 });
const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
const invalid = { code: "ANALYTICS_V2_CATALOG_SHADOW_REPORT_INVALID" };

it("conserves exact usage across recognition in both directions while distinguishing other models", async () => {
  const { catalogShadowChangedModels, catalogShadowUsageShape } = await import("../src/analytics-v2/catalog-shadow-examine");
  const selection = (ids: string[]) => ({ source: "manifest", verified: {
    manifest: { models: ids.map((id) => ({ id, provider: "openai_codex" })) },
  } });
  const old = selection(["stable"]), next = selection(["stable", "new"]);
  const forward = catalogShadowChangedModels(old, next), reverse = catalogShadowChangedModels(next, old);
  expect([...forward]).toEqual(["new"]);
  expect([...reverse]).toEqual(["new"]);
  const cell = (provider: string, modelId: string, knownSum: string) => ({ provider, modelId, usageEvents: 1,
    tokens: { inputUncachedTokens: { knownSum, unavailable: 0 } } });
  const values = (cells: ReturnType<typeof cell>[]) => ({ day: "2026-09-01", counts: { usage: 2 },
    tokens: { inputUncachedTokens: { knownSum: "30", unavailable: 0 } }, omitted: { usageEvents: 0 }, cells } as unknown as
    Parameters<typeof catalogShadowUsageShape>[0]);
  const before = values([cell("unknown", "unknown", "10"), cell("openai_codex", "stable", "20")]);
  const after = values([cell("openai_codex", "new", "10"), cell("openai_codex", "stable", "20")]);
  expect(catalogShadowUsageShape(before, forward)).toBe(catalogShadowUsageShape(after, forward));
  expect(catalogShadowUsageShape(after, reverse)).toBe(catalogShadowUsageShape(before, reverse));
  const changedTokens = values([cell("openai_codex", "new", "11"), cell("openai_codex", "stable", "20")]);
  const changedStable = values([cell("openai_codex", "new", "10"), cell("openai_codex", "other", "20")]);
  expect(catalogShadowUsageShape(changedTokens, forward)).not.toBe(catalogShadowUsageShape(before, forward));
  expect(catalogShadowUsageShape(changedStable, forward)).not.toBe(catalogShadowUsageShape(before, forward));
});

/** Examined passes, every pass complete and empty: a no-change report a test then edits. */
function examined(edit: (passes: any) => void = () => {}): AnalyticsCatalogShadowPasses {
  const passes: any = {
    basis: "examined",
    kernelId: KERNEL,
    from: { ...MANIFEST_2, delta: [] },
    candidate: { ...MANIFEST_3, delta: ["registry", "catalog"] },
    ownerDays: { status: "complete", groups: [] },
    publishedDays: {
      status: "complete", examined: 10, skippedIdentical: 0, oversizedDays: 0,
      unexamined: { allowanceBlock: 0, refused: {} },
      attributable: { changed: 0, equivalent: 0, unchanged: 6 },
      backlog: { changed: 0, equivalent: 0, unchanged: 4 },
      largestAttributableDeltaUsd: null, coverageUpgrades: 0, changedDays: [], changedDaysTruncated: false,
    },
    preview: { status: "examined", staleOwners: 0, bandDays: 0 },
  };
  edit(passes);
  if (passes.basis === "examined" && passes.publishedDays.status === "complete") {
    const counts = passes.publishedDays;
    const changed = counts.attributable.changed + counts.backlog.changed;
    const equivalent = counts.attributable.equivalent + counts.backlog.equivalent;
    const unchanged = counts.attributable.unchanged + counts.backlog.unchanged;
    if (counts.examined === 10) counts.examined = changed + equivalent + unchanged;
    if (changed > 0 && counts.changedDays.length === 0) counts.changedDays = Array.from({ length: Math.min(changed, 400) },
      (_, index) => new Date(Date.UTC(2026, 9, 30) - index * 86_400_000).toISOString().slice(0, 10));
    passes.examination = { snapshotSha256: "a".repeat(64), stateSha256: "b".repeat(64),
      examined: counts.examined, changed, equivalent, unchanged,
      coverageUpgrades: counts.coverageUpgrades, largestDeltaUsd: counts.largestAttributableDeltaUsd,
      changedDays: counts.changedDays, changedDaysTruncated: counts.changedDaysTruncated,
      beforeKnownNanousd: "0", afterKnownNanousd: "0", beforeCoverage: [0, 0, 0], afterCoverage: [0, 0, 0],
      preview: { ...passes.preview } };
  }
  return passes as AnalyticsCatalogShadowPasses;
}

const group = (values: Record<string, unknown> = {}) => ({ fromKernel: KERNEL, fromManifest: 2, class: "attributable",
  ownerDays: 4, stale: 0, events: 12, violation: false, ...values });

const coreOf = (passes: AnalyticsCatalogShadowPasses): AnalyticsCatalogShadowReportCore =>
  ({ ...passes, ...analyticsCatalogShadowVerdict(passes) });

describe("V-1: classification by stored identity and registry", () => {
  it("an owner-day group is attributable only for (this kernel, the current version); every other identity is backlog", () => {
    expect(analyticsCatalogShadowGroupClass({ fromKernel: 19, fromManifest: 2 }, { kernelId: 19, manifestVersion: 2 }))
      .toBe("attributable");
    for (const stored of [{ fromKernel: 18, fromManifest: 2 }, { fromKernel: 19, fromManifest: 1 }, { fromKernel: 16, fromManifest: 1 }]) {
      expect(analyticsCatalogShadowGroupClass(stored, { kernelId: 19, manifestVersion: 2 })).toBe("backlog");
    }
    expect(() => analyticsCatalogShadowGroupClass({ fromKernel: 0, fromManifest: 2 }, { kernelId: 19, manifestVersion: 2 }))
      .toThrow(expect.objectContaining(invalid));
  });

  it("a published head is attributable only when its stored spend registry is the current selection's", () => {
    expect(analyticsCatalogShadowHeadClass(REGISTRY, REGISTRY)).toBe("attributable");
    for (const stored of [OTHER_REGISTRY, null, undefined, REGISTRY.toUpperCase()]) {
      expect(analyticsCatalogShadowHeadClass(stored, REGISTRY)).toBe("backlog");
    }
    expect(() => analyticsCatalogShadowHeadClass(REGISTRY, "not-a-sha")).toThrow(expect.objectContaining(invalid));
  });

  it("a head is skipped as identical only on the candidate's registry and method, and never under a catalog delta", () => {
    const head = { registrySha256: REGISTRY, pricingMethodVersion: "server-api-price-equivalent-v1.4" };
    const candidate = { registrySha256: REGISTRY, pricingMethodVersion: "server-api-price-equivalent-v1.4", delta: [] };
    expect(analyticsCatalogShadowSkipsIdentical(head, candidate)).toBe(true);
    expect(analyticsCatalogShadowSkipsIdentical(head, { ...candidate, delta: ["registry"] })).toBe(true);
    expect(analyticsCatalogShadowSkipsIdentical(head, { ...candidate, delta: ["catalog"] })).toBe(false);
    expect(analyticsCatalogShadowSkipsIdentical(head, { ...candidate, delta: ["registry", "catalog"] })).toBe(false);
    expect(analyticsCatalogShadowSkipsIdentical({ ...head, registrySha256: OTHER_REGISTRY }, candidate)).toBe(false);
    expect(analyticsCatalogShadowSkipsIdentical({ ...head, pricingMethodVersion: "server-api-price-equivalent-v1.3" },
      candidate)).toBe(false);
    expect(() => analyticsCatalogShadowSkipsIdentical(head, { ...candidate, delta: ["catalog", "registry"] }))
      .toThrow(expect.objectContaining(invalid));
  });

  it("the basis is export-equivalent only when neither side has a delta", () => {
    expect(analyticsCatalogShadowBasis([], [])).toBe("export_equivalent");
    expect(analyticsCatalogShadowBasis(["registry"], [])).toBe("examined");
    expect(analyticsCatalogShadowBasis([], ["catalog"])).toBe("examined");
    for (const bad of [["catalog", "registry"], ["registry", "registry"], ["models"], "registry", null]) {
      expect(() => analyticsCatalogShadowBasis(bad, [])).toThrow(expect.objectContaining(invalid));
    }
  });
});

describe("V-2: the verdict precedence (violation > unproven > changes > equivalent_only > no_change)", () => {
  it("each rung wins over every rung below it", () => {
    const rows: [string, (passes: any) => void][] = [
      ["no_change", () => {}],
      ["equivalent_only", (p) => { p.publishedDays.attributable.equivalent = 2; }],
      ["equivalent_only", (p) => { p.publishedDays.backlog.equivalent = 1; }],
      ["changes", (p) => { p.publishedDays.attributable.changed = 1; p.publishedDays.attributable.equivalent = 3; }],
      // Backlog counts too: a run that finds exclusions changed republishes every published day.
      ["changes", (p) => { p.publishedDays.backlog.changed = 1; }],
      ["changes", (p) => { p.ownerDays.groups = [group({ class: "backlog", fromKernel: 16, fromManifest: 1, stale: 1 })]; }],
      ["changes", (p) => { p.ownerDays.groups = [group({ stale: 2 })]; }],
      ["changes", (p) => { p.preview.staleOwners = 1; p.preview.bandDays = 3; }],
      ["unproven", (p) => { p.publishedDays.attributable.changed = 4; p.publishedDays.status = "capped"; }],
      ["unproven", (p) => { p.ownerDays.status = "unavailable"; p.publishedDays.backlog.changed = 2; }],
      ["violation", (p) => { p.ownerDays.groups = [group({ violation: true })]; p.publishedDays.status = "capped"; }],
      ["violation", (p) => { p.ownerDays.groups = [group({ violation: true, stale: 1 })]; }],
    ];
    for (const [verdict, edit] of rows) expect(analyticsCatalogShadowVerdict(examined(edit)).verdict, String(edit)).toBe(verdict);
  });

  it("disclosure is required for a changed published day or a stale preview owner", () => {
    expect(analyticsCatalogShadowVerdict(examined()).disclosureRequired).toBe(false);
    expect(analyticsCatalogShadowVerdict(examined((p) => { p.publishedDays.attributable.changed = 3; })).disclosureRequired)
      .toBe(true);
    const stale = analyticsCatalogShadowVerdict(examined((p) => { p.preview.staleOwners = 2; p.preview.bandDays = 9; }));
    expect([stale.verdict, stale.disclosureRequired]).toEqual(["changes", true]);
    const invalidated = analyticsCatalogShadowVerdict(examined((p) => {
      p.preview = { status: "invalidated", staleOwners: 0, bandDays: 70 };
    }));
    expect([invalidated.complete, invalidated.verdict, invalidated.disclosureRequired]).toEqual([true, "changes", true]);
  });

  it("rejects a report whose examination disagrees with the published or preview passes", () => {
    for (const edit of [(p: any) => { p.examination.changed = 1; },
      (p: any) => { p.examination.preview.bandDays = 99; },
      (p: any) => { p.examination.stateSha256 = "invalid"; },
      (p: any) => { p.examination.beforeCoverage = [1, -1, 0]; }]) {
      const passes = clone(examined());
      edit(passes);
      expect(() => analyticsCatalogShadowVerdict(passes)).toThrow(expect.objectContaining(invalid));
    }
  });

  it("the export-equivalent basis is complete and no_change, and examines nothing", () => {
    const passes = examined((p) => {
      p.basis = "export_equivalent";
      p.candidate = { ...MANIFEST_2, delta: [] };
      p.from = { ...COMPILED, delta: [] };
      p.ownerDays.status = "not_required";
      p.publishedDays = { ...p.publishedDays, status: "not_required", examined: 0,
        attributable: { changed: 0, equivalent: 0, unchanged: 0 }, backlog: { changed: 0, equivalent: 0, unchanged: 0 } };
      p.preview.status = "not_required";
    });
    expect(analyticsCatalogShadowVerdict(passes)).toEqual({ complete: true, verdict: "no_change", disclosureRequired: false });
    // The basis must agree with the deltas, and an export-equivalent report runs no pass.
    for (const edit of [(p: any) => { p.basis = "examined"; }, (p: any) => { p.candidate.delta = ["registry"]; },
      (p: any) => { p.ownerDays.status = "complete"; }, (p: any) => { p.preview.status = "absent"; }]) {
      const wrong = clone(passes) as any;
      edit(wrong);
      expect(() => analyticsCatalogShadowVerdict(wrong)).toThrow(expect.objectContaining(invalid));
    }
  });
});

describe("V-3: completeness", () => {
  it("an examined report is complete only with complete passes, nothing oversized, blocked or refused, and the preview read", () => {
    expect(analyticsCatalogShadowVerdict(examined()).complete).toBe(true);
    expect(analyticsCatalogShadowVerdict(examined((p) => { p.preview = { status: "absent", staleOwners: 0, bandDays: 0 }; }))
      .complete).toBe(true);
    const incomplete: ((passes: any) => void)[] = [
      (p) => { p.ownerDays.status = "unavailable"; },
      (p) => { p.publishedDays.status = "capped"; },
      (p) => { p.publishedDays.status = "unavailable"; },
      (p) => { p.publishedDays.oversizedDays = 1; },
      (p) => { p.publishedDays.unexamined.allowanceBlock = 1; },
      (p) => { p.publishedDays.unexamined.refused = { reprice_membership_or_evidence_drift: 1 }; },
      (p) => { p.preview.status = "unavailable"; },
    ];
    for (const edit of incomplete) {
      const judged = analyticsCatalogShadowVerdict(examined(edit));
      expect([judged.complete, judged.verdict], String(edit)).toEqual([false, "unproven"]);
    }
  });

  it("an examined pass may not be 'not_required', counts are closed, and refusals are the reprice lane's tokens", () => {
    for (const edit of [
      (p: any) => { p.ownerDays.status = "not_required"; },
      (p: any) => { p.publishedDays.unexamined.refused = { synthetic_reason: 1 }; },
      (p: any) => { p.publishedDays.unexamined.refused = { contribution_invalid: 0 }; },
      (p: any) => { p.publishedDays.examined = -1; },
      (p: any) => { p.publishedDays.extra = 1; },
      (p: any) => { p.ownerDays.groups = [group({ stale: 5, ownerDays: 4 })]; },
      (p: any) => { p.ownerDays.status = "unavailable"; p.ownerDays.groups = [group()]; },
      (p: any) => { p.preview = { status: "absent", staleOwners: 1, bandDays: 0 }; },
      (p: any) => { p.publishedDays.largestAttributableDeltaUsd = "1.5"; },
      (p: any) => { p.from.manifestDigest = null; },
      (p: any) => { p.kernelId = 0; },
    ]) {
      expect(() => analyticsCatalogShadowVerdict(examined(edit)), String(edit)).toThrow(expect.objectContaining(invalid));
    }
    // The closed refusal vocabulary is exactly the reprice Job's.
    expect([...ANALYTICS_CATALOG_SHADOW_REFUSALS].sort()).toEqual([...ANALYTICS_REPRICE_REFUSALS].sort());
  });

  it("E1: an examined pair reports its passes unavailable, so it is unproven and never binds", async () => {
    const core = await computeAnalyticsCatalogShadow({ kernelId: KERNEL, from: MANIFEST_3, candidate: COMPILED,
      fromDelta: ["registry", "catalog"], candidateDelta: [], maxPublishedDays: 4000 });
    expect([core.basis, core.ownerDays.status, core.publishedDays.status, core.preview.status])
      .toEqual(["examined", "unavailable", "unavailable", "unavailable"]);
    expect([core.complete, core.verdict, core.disclosureRequired]).toEqual([false, "unproven", false]);
    expect(analyticsCatalogShadowBindingIssued(core, "changes")).toBe(false);
  });
});

describe("V-4: spendDeltaUsd and coverage", () => {
  it("the absolute known-cost delta to six decimals, or null when either side states no known cost", () => {
    const spend = (knownCostUsd: unknown, coverage = "complete") => ({ knownCostUsd, coverage });
    expect(spendDeltaUsd(spend(12.5), spend(10))).toBe("2.500000");
    expect(spendDeltaUsd(spend(10), spend(12.5))).toBe("2.500000");
    expect(spendDeltaUsd(spend(0.1), spend(0.3))).toBe("0.200000");
    expect(spendDeltaUsd(spend(7), spend(7))).toBe("0.000000");
    for (const [before, after] of [[spend(null, "unavailable"), spend(3)], [spend(3), spend(null, "unavailable")],
      [null, spend(1)], [spend(1), undefined], [spend(-1), spend(1)], [spend(Number.NaN), spend(1)], [spend("1"), spend(1)]]) {
      expect(spendDeltaUsd(before, after)).toBeNull();
    }
    expect(largerSpendDeltaUsd(null, "0.100000")).toBe("0.100000");
    expect(largerSpendDeltaUsd("2.500000", "0.100000")).toBe("2.500000");
    expect(largerSpendDeltaUsd("0.100000", "10.000000")).toBe("10.000000");
    expect(largerSpendDeltaUsd(null, null)).toBeNull();
    expect(() => largerSpendDeltaUsd("1.5", null)).toThrow(expect.objectContaining(invalid));
  });

  it("a coverage upgrade is a move up unavailable < partial < complete", () => {
    const at = (coverage: unknown) => ({ coverage });
    expect(analyticsCatalogShadowCoverageUpgrade(at("unavailable"), at("partial"))).toBe(true);
    expect(analyticsCatalogShadowCoverageUpgrade(at("partial"), at("complete"))).toBe(true);
    expect(analyticsCatalogShadowCoverageUpgrade(at("unavailable"), at("complete"))).toBe(true);
    for (const [before, after] of [["complete", "complete"], ["complete", "partial"], ["partial", "unavailable"],
      ["unknown", "complete"], [null, "complete"]]) {
      expect(analyticsCatalogShadowCoverageUpgrade(at(before), at(after))).toBe(false);
    }
  });
});

/** A recording examiner: `overCap` days refuse any window that contains them unless the window is that day alone. */
function examiner({ overCap = [], published = () => 1 }: { overCap?: string[];
  published?: (window: AnalyticsCatalogShadowWindow) => number } = {}) {
  const calls: AnalyticsCatalogShadowWindow[] = [];
  return {
    calls,
    async examine(window: AnalyticsCatalogShadowWindow) {
      calls.push(window);
      if (overCap.some((day) => day >= window.fromDay && day <= window.throughDay && window.fromDay !== window.throughDay)) {
        return { status: "over_cap" as const };
      }
      if (overCap.includes(window.fromDay) && window.fromDay === window.throughDay) return { status: "over_cap" as const };
      return { status: "examined" as const, days: published(window) };
    },
  };
}

describe("V-5: window halving and oversized days", () => {
  it("a window over a cap is halved, newer half first, down to one day; a single over-cap day is counted and passed", async () => {
    const recorder = examiner({ overCap: ["2026-10-05"] });
    const result = await analyticsCatalogShadowPage({ fromDay: "2026-10-01", throughDay: "2026-10-08", windowDays: 8,
      maxDays: 4000, examine: recorder.examine });
    expect(recorder.calls.map((w) => `${w.fromDay}..${w.throughDay}`)).toEqual([
      "2026-10-01..2026-10-08",
      "2026-10-05..2026-10-08", "2026-10-07..2026-10-08", "2026-10-05..2026-10-06", "2026-10-06..2026-10-06",
      "2026-10-05..2026-10-05", "2026-10-01..2026-10-04",
    ]);
    expect(result).toEqual({ status: "complete", examinedDays: 3, coveredDays: 8, oversizedDays: 1, windows: 7 });
  });

  it("an examiner that reports more days than its window, or nothing closed, is refused", async () => {
    for (const examine of [async () => ({ status: "examined", days: 3 }), async () => ({ status: "examined", days: -1 }),
      async () => ({ status: "skipped" }), async () => null]) {
      await expect(analyticsCatalogShadowPage({ fromDay: "2026-10-01", throughDay: "2026-10-02", windowDays: 2,
        maxDays: 10, examine: examine as never })).rejects.toMatchObject(invalid);
    }
  });
});

describe("V-6: newest-first paging", () => {
  it("windows of at most 32 days run newest first down to the oldest day, each day once", async () => {
    const recorder = examiner({ published: (w) => (Date.parse(w.throughDay) - Date.parse(w.fromDay)) / 86_400_000 + 1 });
    const result = await analyticsCatalogShadowPage({ fromDay: "2026-01-01", throughDay: "2026-03-31", maxDays: 4000,
      examine: recorder.examine });
    expect(recorder.calls.map((w) => `${w.fromDay}..${w.throughDay}`)).toEqual([
      "2026-02-28..2026-03-31", "2026-01-27..2026-02-27", "2026-01-01..2026-01-26",
    ]);
    expect(result).toEqual({ status: "complete", examinedDays: 90, coveredDays: 90, oversizedDays: 0, windows: 3 });
    // Over a year boundary and a leap day.
    const leap = examiner();
    await analyticsCatalogShadowPage({ fromDay: "2023-12-30", throughDay: "2024-03-01", windowDays: 31, maxDays: 4000,
      examine: leap.examine });
    expect(leap.calls.map((w) => `${w.fromDay}..${w.throughDay}`)).toEqual([
      "2024-01-31..2024-03-01", "2023-12-31..2024-01-30", "2023-12-30..2023-12-30",
    ]);
  });

  it("the pass covers at most maxDays days and is capped when older days remain", async () => {
    const recorder = examiner();
    const capped = await analyticsCatalogShadowPage({ fromDay: "2026-01-01", throughDay: "2026-03-31", maxDays: 40,
      examine: recorder.examine });
    expect(recorder.calls.map((w) => `${w.fromDay}..${w.throughDay}`)).toEqual([
      "2026-02-28..2026-03-31", "2026-02-20..2026-02-27",
    ]);
    expect(capped).toMatchObject({ status: "capped", coveredDays: 40 });
    const exact = await analyticsCatalogShadowPage({ fromDay: "2026-03-01", throughDay: "2026-03-31", maxDays: 31,
      examine: examiner().examine });
    expect(exact).toMatchObject({ status: "complete", coveredDays: 31 });
    for (const bad of [{ maxDays: 0 }, { maxDays: 4001 }, { windowDays: 33 }, { fromDay: "2026-04-01" },
      { throughDay: "2026-02-30" }]) {
      await expect(analyticsCatalogShadowPage({ fromDay: "2026-01-01", throughDay: "2026-03-31", maxDays: 10,
        examine: examiner().examine, ...bad })).rejects.toMatchObject(invalid);
    }
  });
});

describe("V-7: list bounds", () => {
  it("changed days are unique, newest first, at most 400, and the truncation is stated", () => {
    expect(analyticsCatalogShadowChangedDays(["2026-10-02", "2026-10-09", "2026-10-02", "2025-12-31"])).toEqual({
      changedDays: ["2026-10-09", "2026-10-02", "2025-12-31"], changedDaysTruncated: false });
    const days = Array.from({ length: 401 }, (_, index) => new Date(Date.UTC(2025, 0, 1) + index * 86_400_000)
      .toISOString().slice(0, 10));
    const listed = analyticsCatalogShadowChangedDays(days);
    expect(listed.changedDays).toHaveLength(ANALYTICS_CATALOG_SHADOW_LIMITS.listedDays);
    expect([listed.changedDays[0], listed.changedDays.at(-1), listed.changedDaysTruncated])
      .toEqual([days.at(-1), days[1], true]);
    expect(analyticsCatalogShadowChangedDays(days.slice(0, 400)).changedDaysTruncated).toBe(false);
    expect(analyticsCatalogShadowChangedDays(days, 2)).toEqual({ changedDays: [days[400], days[399]], changedDaysTruncated: true });
    for (const bad of [["2026-02-30"], ["2026-1-01"], [20261001]]) {
      expect(() => analyticsCatalogShadowChangedDays(bad as never)).toThrow(expect.objectContaining(invalid));
    }
    // A report lists at most 400 days, newest first.
    const tooMany = examined((p) => { p.publishedDays.changedDays = [...days].reverse(); p.publishedDays.attributable.changed = 401; });
    expect(() => analyticsCatalogShadowVerdict(tooMany)).toThrow(expect.objectContaining(invalid));
    const oldestFirst = examined((p) => { p.publishedDays.changedDays = ["2026-10-01", "2026-10-02"]; });
    expect(() => analyticsCatalogShadowVerdict(oldestFirst)).toThrow(expect.objectContaining(invalid));
  });
});

describe("V-8: the report core carries no owner digest, timing or clock", () => {
  it("the export-equivalent core is exactly the closed shape: versions, digests, deltas and counts", async () => {
    const core = await computeAnalyticsCatalogShadow({ kernelId: KERNEL, from: COMPILED, candidate: MANIFEST_2,
      fromDelta: [], candidateDelta: [], maxPublishedDays: 4000 });
    expect(core).toEqual({
      basis: "export_equivalent", kernelId: KERNEL,
      from: { manifestVersion: 1, manifestDigest: null, delta: [] },
      candidate: { manifestVersion: 2, manifestDigest: DIGEST_2, delta: [] },
      ownerDays: { status: "not_required", groups: [] },
      publishedDays: { status: "not_required", examined: 0, skippedIdentical: 0, oversizedDays: 0,
        unexamined: { allowanceBlock: 0, refused: {} }, attributable: { changed: 0, equivalent: 0, unchanged: 0 },
        backlog: { changed: 0, equivalent: 0, unchanged: 0 }, largestAttributableDeltaUsd: null, coverageUpgrades: 0,
        changedDays: [], changedDaysTruncated: false },
      preview: { status: "not_required", staleOwners: 0, bandDays: 0 },
      complete: true, verdict: "no_change", disclosureRequired: false,
    });
    const keys: string[] = [];
    const walk = (value: unknown, path: string) => {
      if (value !== null && typeof value === "object") {
        for (const [key, child] of Object.entries(value)) { keys.push(key); walk(child, `${path}.${key}`); }
      } else if (typeof value === "string" && /^[0-9a-f]{64}$/u.test(value)) {
        // The only 64-hex strings are the two sides' manifest digests (never an owner digest).
        expect([`.from.manifestDigest`, `.candidate.manifestDigest`]).toContain(path);
      }
    };
    walk(core, "");
    // Every key is a shape key: counts, statuses, versions and digests; none names a clock, a timing or an owner.
    expect([...new Set(keys)].sort()).toEqual(["allowanceBlock", "attributable", "backlog", "bandDays", "basis", "candidate",
      "changed", "changedDays", "changedDaysTruncated", "complete", "coverageUpgrades", "delta", "disclosureRequired",
      "equivalent", "examined", "from", "groups", "kernelId", "largestAttributableDeltaUsd", "manifestDigest",
      "manifestVersion", "oversizedDays", "ownerDays", "preview", "publishedDays", "refused", "skippedIdentical",
      "staleOwners", "status", "unchanged", "unexamined", "verdict"]);
    // An extra key, a timing or an owner digest anywhere is refused by the closed shape.
    for (const edit of [(c: any) => { c.now = "2026-10-11T00:00:00.000Z"; }, (c: any) => { c.timings = { totalMs: 1 }; },
      (c: any) => { c.ownerDays.groups = [{ ...group(), ownerDigest: "a".repeat(64) }]; },
      (c: any) => { c.publishedDays.changedDays = ["2026-10-01T00:00:00Z"]; }]) {
      const doctored = clone(core) as any;
      edit(doctored);
      expect(() => validAnalyticsCatalogShadowReportCore(doctored)).toThrow(expect.objectContaining(invalid));
    }
    // A judgement that is not the verdict function's is refused too.
    expect(() => validAnalyticsCatalogShadowReportCore({ ...clone(core), verdict: "changes" }))
      .toThrow(expect.objectContaining(invalid));
    expect(ANALYTICS_CATALOG_SHADOW_RECEIPT_VERSION).toBe("analytics-catalog-shadow-receipt-v1");
  });

  it("the pair's sides are D2 selections: version 1 has no digest, a manifest has one", async () => {
    const bad = [{ from: { manifestVersion: 1, manifestDigest: DIGEST_2 } }, { candidate: { manifestVersion: 2, manifestDigest: null } },
      { candidate: { manifestVersion: 0, manifestDigest: null } }, { maxPublishedDays: 0 }, { maxPublishedDays: 4001 },
      { candidateDelta: ["catalog", "registry"] }, { kernelId: 0 }];
    for (const edit of bad) {
      await expect(computeAnalyticsCatalogShadow({ kernelId: KERNEL, from: COMPILED, candidate: MANIFEST_2, fromDelta: [],
        candidateDelta: [], maxPublishedDays: 4000, ...edit } as never)).rejects.toMatchObject(invalid);
    }
  });
});

describe("V-9: the report and binding hashes", () => {
  it("are deterministic, follow their documented preimages, and change with every input", async () => {
    const core = await computeAnalyticsCatalogShadow({ kernelId: KERNEL, from: COMPILED, candidate: MANIFEST_2,
      fromDelta: [], candidateDelta: [], maxPublishedDays: 4000 });
    const reportSha256 = await catalogShadowReportSha256(core);
    expect(reportSha256).toBe(sha256(canonicalJson([CATALOG_SHADOW_REPORT_METHOD, core])));
    expect(await catalogShadowReportSha256(clone(core))).toBe(reportSha256);
    const another = await computeAnalyticsCatalogShadow({ kernelId: KERNEL, from: COMPILED, candidate: MANIFEST_3,
      fromDelta: [], candidateDelta: [], maxPublishedDays: 4000 });
    expect(await catalogShadowReportSha256(another)).not.toBe(reportSha256);
    // The outcome: the report hash and, for a bindable verdict, the binding the pin plan re-derives.
    const outcome = await analyticsCatalogShadowOutcome(core, { schema: "synthetic_shadow", acceptVerdict: null });
    const input = { schema: "synthetic_shadow", kernelId: KERNEL, from: COMPILED, candidate: MANIFEST_2,
      verdict: "no_change" as const, reportSha256 };
    expect(outcome).toEqual({ reportSha256, shadowBindingSha256: await catalogShadowBindingSha256(input) });
    expect(outcome.shadowBindingSha256).toBe(sha256(canonicalJson([CATALOG_SHADOW_BINDING_METHOD, "synthetic_shadow", KERNEL,
      1, null, 2, DIGEST_2, "no_change", reportSha256])));
    for (const changed of [{ schema: "other_schema" }, { kernelId: 18 }, { from: MANIFEST_2 }, { candidate: MANIFEST_3 },
      { verdict: "equivalent_only" as const }, { reportSha256: "f".repeat(64) }]) {
      expect(await catalogShadowBindingSha256({ ...input, ...changed }), JSON.stringify(changed))
        .not.toBe(outcome.shadowBindingSha256);
    }
    const otherSchema = await analyticsCatalogShadowOutcome(core, { schema: "other_schema", acceptVerdict: null });
    expect([otherSchema.reportSha256 === reportSha256, otherSchema.shadowBindingSha256 === outcome.shadowBindingSha256])
      .toEqual([true, false]);
  });

  it("a binding is issued only for a complete report with a bindable verdict; changes needs acceptance", async () => {
    const changes = coreOf(examined((p) => { p.publishedDays.attributable.changed = 1;
      p.publishedDays.changedDays = ["2026-10-02"]; }));
    const verdicts: [AnalyticsCatalogShadowReportCore, "changes" | null, boolean][] = [
      [coreOf(examined()), null, true],
      [coreOf(examined((p) => { p.publishedDays.backlog.equivalent = 2; })), null, true],
      [changes, null, false],
      [changes, "changes", true],
      [coreOf(examined((p) => { p.ownerDays.status = "unavailable"; })), "changes", false],
      [coreOf(examined((p) => { p.ownerDays.groups = [group({ violation: true })]; })), "changes", false],
    ];
    for (const [core, acceptVerdict, issued] of verdicts) {
      expect([core.verdict, analyticsCatalogShadowBindingIssued(core, acceptVerdict)], core.verdict).toEqual([core.verdict, issued]);
      const outcome = await analyticsCatalogShadowOutcome(core, { schema: "synthetic_shadow", acceptVerdict });
      expect(outcome.shadowBindingSha256 === null).toBe(!issued);
    }
    expect(() => analyticsCatalogShadowBindingIssued(coreOf(examined()), "no_change" as never))
      .toThrow(expect.objectContaining(invalid));
  });
});
