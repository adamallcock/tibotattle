// U4 (S-ORIGIN Phase A, F8): a raw name reaches public JSON only once a
// catalog names it. Daily cells are gated on provider and model; cache
// retention ranks catalogued models only. Synthetic counts and owner digests,
// catalogued or deliberately uncatalogued synthetic names only.
import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { REVIEWED_MODEL_CATALOG } from "@app-usagemonitor/telemetry-contract";
import {
  CACHE_RETENTION_METHOD,
  CACHE_RETENTION_METRIC_ID,
  CACHE_RETENTION_PUBLIC_SCHEMA_VERSION,
  CACHE_RETENTION_WINDOWS,
  mergeCacheRetentionBands,
  publicCacheRetentionWindow,
  type CacheRetentionBandRow,
} from "../vendor/analytics-d43c8f92/entry";
import { CATALOG_COMPILED_PROVIDERS, type CatalogManifest } from "../src/catalog-manifest";
import {
  COMPILED_ORIGIN_CATALOG_SNAPSHOT,
  COMPILED_ORIGIN_PUBLIC_NAMES,
  COMPILED_SPEND_IDENTITY,
  originCatalogSnapshot,
} from "../src/analytics-v2/origin-catalog";
import {
  ORIGIN_PUBLIC_NAME_SENTINELS,
  originCellIsPublic,
  originPublicNameLists,
} from "../src/analytics-v2/origin-catalog-rules";
import {
  composeAnalyticsV2CacheRetentionSeries,
  type AnalyticsV2CacheWindowRows,
} from "../src/analytics-v2/cache-windows-sql";
import { analyticsV2PublicDayPayload } from "../src/analytics-v2/community-daily-route";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
// Use a synthetic version-2 copy of the current reviewed baseline for state-machine tests.
const BASE_MANIFEST: CatalogManifest = JSON.parse(readFileSync(resolve(ROOT, "../../config/catalog/published/manifest-0003.payload.json"), "utf8"));
BASE_MANIFEST.version = 2;
const BASE_DIGEST = "d".repeat(64);
const OWNER_A = "a".repeat(64);
const OWNER_B = "b".repeat(64);
const UNCATALOGUED = "synthetic-uncatalogued-model";
const ZETA = "gpt-origin-zeta";
const DAY = "2026-09-28";
const run = promisify(execFile);
const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value));

function cell(provider: string, modelId: string, usageEvents = 1) {
  return { provider, modelId, usageEvents, inputUncachedTokens: 1, inputCacheReadTokens: 0, inputCacheWriteTokens: 0,
    outputTextTokens: 0, outputReasoningTokens: 0, outputCombinedTokens: 0 };
}

function day(cells: unknown[], extra: Record<string, unknown> = {}) {
  return { day: DAY, payload: { cells, cellsTruncated: false, day: DAY, totals: { usageEvents: 3 }, ...extra } as unknown };
}

function gated(cells: unknown[], names = COMPILED_ORIGIN_PUBLIC_NAMES, extra?: Record<string, unknown>) {
  const value = day(clone(cells), extra);
  analyticsV2PublicDayPayload(value, new Set(), new Map(), COMPILED_SPEND_IDENTITY, names);
  return value.payload as Record<string, unknown>;
}

function row(owner: string, model: string, adjacencies: number, band = "under_one_minute"): CacheRetentionBandRow {
  return { ownerDigest: owner, band: band as CacheRetentionBandRow["band"], adjacencies,
    reusedMoreThanHalf: 0, matchedOrExceeded: 0, unorderedTies: 0, excludedInsufficientEvidence: 0,
    excludedContextContracted: 0, sessions: adjacencies > 0 ? 1 : 0, model };
}

function windowsOf(modelRows: CacheRetentionBandRow[]): AnalyticsV2CacheWindowRows[] {
  return CACHE_RETENTION_WINDOWS.map((span) => ({
    window: span.id, days: span.days, fromDay: null,
    pooled: modelRows.map(({ model: _model, ...pooled }) => pooled) as CacheRetentionBandRow[],
    modelRows,
  }));
}

/** The pre-gate composition (the vendored cut over every row), the byte-identity oracle. */
function ungated(windows: AnalyticsV2CacheWindowRows[]) {
  return {
    schemaVersion: CACHE_RETENTION_PUBLIC_SCHEMA_VERSION, metric: CACHE_RETENTION_METRIC_ID,
    methodVersion: CACHE_RETENTION_METHOD.version, measures: "consecutive_requests",
    gapBasis: "response_end_to_response_end",
    windows: windows.map((rows) => publicCacheRetentionWindow({ window: rows.window, days: rows.days,
      pooled: mergeCacheRetentionBands(rows.pooled), modelRows: rows.modelRows })),
  };
}

const codexIds = REVIEWED_MODEL_CATALOG.filter((model) => model.provider === "openai_codex").map((model) => model.id);

describe("U4 public-name gate", () => {
  it("0: for inputs whose names are all public, gated cells and the gated cache composition equal the ungated output byte for byte", () => {
    const providers = ["openai_codex", "anthropic_claude_code", "unknown", "unrecognized"];
    const ids = [...REVIEWED_MODEL_CATALOG.map((model) => model.id), ...ORIGIN_PUBLIC_NAME_SENTINELS];
    for (let offset = 0; offset < ids.length; offset += 7) {
      const cells = ids.slice(offset, offset + 7).map((id, index) => cell(providers[index % providers.length]!, id));
      const original = day(clone(cells));
      const served = gated(cells);
      expect(JSON.stringify(served.cells)).toBe(JSON.stringify((original.payload as Record<string, unknown>).cells));
      expect(served.cellsTruncated).toBe(false);
    }
    // Twelve public models (more than the limit of 8), varied adjacencies, a zero, two owners.
    const rows = codexIds.slice(0, 12).flatMap((id, index) => [row(OWNER_A, id, (index * 7) % 11),
      row(OWNER_B, id, index % 3, "one_to_two_minutes")]);
    const windows = windowsOf(rows);
    expect(JSON.stringify(composeAnalyticsV2CacheRetentionSeries(windows))).toBe(JSON.stringify(ungated(windows)));
    expect(JSON.stringify(composeAnalyticsV2CacheRetentionSeries(windows, COMPILED_ORIGIN_PUBLIC_NAMES.models)))
      .toBe(JSON.stringify(ungated(windows)));
  });

  it("1: sentinel cells pass in both dimensions", () => {
    const cells = [cell("unknown", "unknown"), cell("unrecognized", "unrecognized"), cell("openai_codex", "unknown"),
      cell("unknown", "gpt-6-sol")];
    const served = gated(cells);
    expect(served.cells).toEqual(cells);
    expect(served.cellsTruncated).toBe(false);
  });

  it("2: an uncatalogued model is removed, cellsTruncated becomes true, key order is kept, and totals and spend are untouched", () => {
    const spend = { usageEvents: 3, registrySha256: "0".repeat(64) };
    const cells = [cell("openai_codex", "gpt-6-sol", 1), cell("openai_codex", UNCATALOGUED, 1),
      cell("openai_codex", "gpt-6-astra", 1)];
    const before = day(clone(cells), { apiEquivalentSpend: spend });
    const keys = Object.keys(before.payload as object);
    const served = gated(cells, COMPILED_ORIGIN_PUBLIC_NAMES, { apiEquivalentSpend: spend });
    expect(served.cells).toEqual([cells[0], cells[2]]);
    expect(served.cellsTruncated).toBe(true);
    expect(served.totals).toEqual({ usageEvents: 3 });
    // The spend block is judged on its own (here: stale, so withheld as before), never recomputed.
    expect("apiEquivalentSpend" in served).toBe(false);
    expect(Object.keys(served)).toEqual(keys.filter((key) => key !== "apiEquivalentSpend"));
    // No cellsTruncated key: none is added.
    const without = day(clone(cells));
    delete (without.payload as Record<string, unknown>).cellsTruncated;
    analyticsV2PublicDayPayload(without, new Set(), new Map(), COMPILED_SPEND_IDENTITY, COMPILED_ORIGIN_PUBLIC_NAMES);
    expect("cellsTruncated" in (without.payload as object)).toBe(false);
    expect(JSON.stringify(without).includes(UNCATALOGUED)).toBe(false);
  });

  it("3: an out-of-set provider with a catalogued model is removed, and malformed cells never pass", () => {
    const served = gated([cell("openai", "gpt-6-sol"), cell("synthetic-custom-provider", "gpt-6-sol"),
      cell("openai_codex", "gpt-6-sol")]);
    expect(served.cells).toEqual([cell("openai_codex", "gpt-6-sol")]);
    expect(served.cellsTruncated).toBe(true);
    const names = COMPILED_ORIGIN_PUBLIC_NAMES;
    for (const bad of [null, [], "gpt-6-sol", { provider: "openai_codex" }, { modelId: "gpt-6-sol" },
      { provider: 1, modelId: "gpt-6-sol" }, Object.assign(Object.create({ provider: "openai_codex" }), { modelId: "gpt-6-sol" })]) {
      expect(originCellIsPublic(bad, names)).toBe(false);
    }
  });

  it("4: cache retention ranks public models only; excluded adjacency sets modelsTruncated; pooled bands are unchanged; free slots fill with public models", () => {
    // Eight public models plus one uncatalogued model that would rank first.
    const publicRows = codexIds.slice(0, 8).map((id, index) => row(OWNER_A, id, 8 - index));
    const rows = [row(OWNER_B, UNCATALOGUED, 50), ...publicRows];
    const windows = windowsOf(rows);
    const series = composeAnalyticsV2CacheRetentionSeries(windows)!;
    const reference = ungated(windows);
    for (const [index, window] of series.windows.entries()) {
      expect(window.byModel.map((entry) => entry.model)).toEqual(codexIds.slice(0, 8));
      expect(window.modelsTruncated).toBe(true);
      expect(window.bands).toEqual(reference.windows[index]!.bands);
      expect(Object.keys(window)).toEqual(Object.keys(reference.windows[index]!));
    }
    // Ungated, the raw name would have ranked first and pushed a public model out.
    expect(reference.windows[0]!.byModel[0]!.model).toBe(UNCATALOGUED);
    expect(JSON.stringify(series).includes(UNCATALOGUED)).toBe(false);
    // An excluded model with no adjacency is not evidence: nothing is declared truncated.
    const quiet = composeAnalyticsV2CacheRetentionSeries(windowsOf([row(OWNER_B, UNCATALOGUED, 0), ...publicRows.slice(0, 3)]))!;
    expect(quiet.windows.every((window) => window.modelsTruncated === false)).toBe(true);
  });

  it("5: a model added by the bound manifest becomes public, and compiled fallback removes it again", () => {
    const manifest = clone(BASE_MANIFEST);
    manifest.version = 3;
    manifest.compat.registrySha256 = "e".repeat(64);
    manifest.models.push({ id: ZETA, label: "GPT Origin Zeta", provider: "openai_codex", allowanceTrack: "primary",
      pricingStatus: "published", priceModelId: ZETA, hidden: false });
    const bound = originCatalogSnapshot({ identity: { pin: { mode: "pinned", version: 3 }, manifestVersion: 3 },
      selection: { manifestVersion: 3, manifestDigest: "d".repeat(64), registrySha256: "e".repeat(64), manifest },
      readStartedAtMs: 0 });
    const cells = [cell("openai_codex", ZETA), cell("openai_codex", "gpt-6-sol")];
    expect(gated(cells, bound.publicNames).cells).toEqual(cells);
    expect(gated(cells, COMPILED_ORIGIN_CATALOG_SNAPSHOT.publicNames).cells).toEqual([cells[1]]);
    const windows = windowsOf([row(OWNER_A, ZETA, 5), row(OWNER_A, "gpt-6-sol", 4)]);
    expect(composeAnalyticsV2CacheRetentionSeries(windows, bound.publicNames.models)!.windows[0]!.byModel
      .map((entry) => entry.model)).toEqual([ZETA, "gpt-6-sol"]);
    expect(composeAnalyticsV2CacheRetentionSeries(windows)!.windows[0]!.byModel.map((entry) => entry.model))
      .toEqual(["gpt-6-sol"]);
  });

  it("6: the compiled snapshot's names equal originPublicNameLists over the package catalog and the compiled providers, and the shared policy's", async () => {
    const lists = originPublicNameLists({ models: REVIEWED_MODEL_CATALOG.map(({ id, provider }) => ({ id, provider })),
      providerIds: CATALOG_COMPILED_PROVIDERS.map(({ id }) => id) });
    expect([...COMPILED_ORIGIN_PUBLIC_NAMES.models]).toEqual(lists.models);
    expect([...COMPILED_ORIGIN_PUBLIC_NAMES.providers]).toEqual(lists.providers);
    expect(lists.providers).toEqual(["anthropic_claude_code", "openai_codex", "unknown", "unrecognized"]);
    for (const sentinel of ORIGIN_PUBLIC_NAME_SENTINELS) expect(lists.models).toContain(sentinel);
    expect(lists.models).toEqual([...new Set(lists.models)].sort());
    // Public name policy is shared directly by the origin and the operator's preflight.
    expect(originPublicNameLists({ models: REVIEWED_MODEL_CATALOG, providerIds: CATALOG_COMPILED_PROVIDERS.map(({ id }) => id) }))
      .toEqual(lists);
  });
});
