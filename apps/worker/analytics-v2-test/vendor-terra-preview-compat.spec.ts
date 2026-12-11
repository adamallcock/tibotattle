import { describe, expect, it } from "vitest";
import {
  ADMIN_MODEL_CONFIG,
  ADMIN_MODEL_HISTORY_CATALOG_VERSION,
  NOVEMBER17_ADMIN_MODEL_CONFIG,
  NOVEMBER17_ADMIN_MODEL_HISTORY_CATALOG_VERSION,
  OCTOBER26_ADMIN_MODEL_CONFIG,
  OCTOBER26_ADMIN_MODEL_HISTORY_CATALOG_VERSION,
  SEPTEMBER29_ADMIN_MODEL_CONFIG,
  SEPTEMBER29_ADMIN_MODEL_HISTORY_CATALOG_VERSION,
  expandAdminModelHistoryDay,
  projectAdminModelHistoryDay,
} from "../vendor/analytics-d43c8f92/packages/telemetry-contract/index.js";
import {
  buildAdminCommunityAllowancePreview,
  readCachedAdminCommunityAllowancePreview,
  validCachedAdminCommunityAllowancePreview,
} from "../vendor/analytics-d43c8f92/apps/worker/src/admin-community-allowance";

const DAY = "2026-11-17";
const NOW = Date.parse("2026-11-18T12:00:00.000Z");
const SEPTEMBER23 = "reviewed-model-catalog-2026-09-23.1";

function modelDay(catalogVersion: string, modelId = "gpt-6.1-sol") {
  const value = projectAdminModelHistoryDay({
    day: DAY, catalogVersion, values: [[modelId, 500, 1]],
    fittedParticipantCount: 1, unstableParticipantCount: 0,
    staleParticipantCount: 0, refusedParticipantCount: 0,
    v1ParticipantCount: 1, unsupportedSourceParticipantCount: 0,
  });
  if (value === null) throw new Error("SYNTHETIC_MODEL_DAY_INVALID");
  return value;
}

function preview(length: 42 | 43 | 44 | 47 | 49) {
  const built = buildAdminCommunityAllowancePreview([], NOW);
  const config = length === 49 ? ADMIN_MODEL_CONFIG : length === 47 ? NOVEMBER17_ADMIN_MODEL_CONFIG
    : length === 44 ? OCTOBER26_ADMIN_MODEL_CONFIG : SEPTEMBER29_ADMIN_MODEL_CONFIG.slice(0, length);
  const catalog = length === 42 ? SEPTEMBER23
    : length === 43 ? SEPTEMBER29_ADMIN_MODEL_HISTORY_CATALOG_VERSION
    : length === 44 ? OCTOBER26_ADMIN_MODEL_HISTORY_CATALOG_VERSION
    : length === 47 ? NOVEMBER17_ADMIN_MODEL_HISTORY_CATALOG_VERSION : ADMIN_MODEL_HISTORY_CATALOG_VERSION;
  return { ...structuredClone(built), models: { ...structuredClone(built.models),
    modelConfig: config.map(model => ({ ...model })),
    days: [modelDay(catalog, length === 42 ? "gpt-6-astra" : "gpt-6.1-sol")],
  } };
}

function read(value: ReturnType<typeof preview>) {
  const db = { prepare: () => ({ bind: () => ({ first: async () => ({
    generated_at: value.generatedAt, payload_json: JSON.stringify(value),
  }) }) }) } as unknown as D1Database;
  return readCachedAdminCommunityAllowancePreview(db, NOW);
}

describe("vendored GPT-6.3 catalog preserves retained v0.3 publications", () => {
  it("keeps the October and November rosters and appends both December identities", () => {
    expect(ADMIN_MODEL_CONFIG).toHaveLength(49);
    expect(ADMIN_MODEL_CONFIG.slice(0, 47)).toEqual(NOVEMBER17_ADMIN_MODEL_CONFIG);
    expect(ADMIN_MODEL_CONFIG.slice(0, 43)).toEqual(SEPTEMBER29_ADMIN_MODEL_CONFIG);
    expect(ADMIN_MODEL_CONFIG.slice(0, 44)).toEqual(OCTOBER26_ADMIN_MODEL_CONFIG);
    expect(ADMIN_MODEL_CONFIG[42]?.modelId).toBe("gpt-6.1-sol");
    expect(ADMIN_MODEL_CONFIG[43]?.modelId).toBe("gpt-6.1-terra");
    expect(ADMIN_MODEL_CONFIG.slice(44, 47).map(({ modelId }) => modelId))
      .toEqual(["gpt-6.2-astra", "gpt-6.2-sol", "gpt-6.2-astra-law"]);
    expect(ADMIN_MODEL_CONFIG.slice(47).map(({ modelId, pricingStatus }) => [modelId, pricingStatus]))
      .toEqual([["gpt-6.3-astra", "published"], ["gpt-6.3-astra-healthcare", "unpriced"]]);
  });

  it.each([42, 43, 44, 47, 49] as const)("reads the exact %i-row contract without changing values, dates or units", async length => {
    const value = preview(length);
    const bytes = JSON.stringify(value);
    expect(value.schemaVersion).toBe("admin-community-allowance-preview-v0.3");
    expect(validCachedAdminCommunityAllowancePreview(value, value.generatedAt, NOW)).toBe(true);
    expect(await read(value)).toEqual(value);
    expect(JSON.stringify(value)).toBe(bytes);
    if (length === 42) {
      expect(expandAdminModelHistoryDay(value.models.days[0])?.byModel["gpt-6.1-terra"])
        .toEqual({ capacityUsd: null, participantCount: null });
    } else if (length === 43) {
      const expanded = expandAdminModelHistoryDay(value.models.days[0]);
      expect(Object.keys(expanded!.byModel)).toEqual(SEPTEMBER29_ADMIN_MODEL_CONFIG.map(model => model.modelId));
      expect(expanded!.byModel).not.toHaveProperty("gpt-6.1-terra");
    } else if (length === 44) {
      const expanded = expandAdminModelHistoryDay(value.models.days[0]);
      expect(Object.keys(expanded!.byModel)).toEqual(OCTOBER26_ADMIN_MODEL_CONFIG.map(model => model.modelId));
      expect(expanded!.byModel).not.toHaveProperty("gpt-6.2-astra");
    }
  });

  it("preserves bounded September29 stored labels while returning reviewed display copy", async () => {
    const value = preview(43);
    value.models.modelConfig[0]!.label = "Retained display copy";
    expect(validCachedAdminCommunityAllowancePreview(value, value.generatedAt, NOW)).toBe(true);
    expect(await read(value)).toEqual({ ...value, models: { ...value.models,
      modelConfig: SEPTEMBER29_ADMIN_MODEL_CONFIG,
    } });
    const september23 = preview(42);
    september23.models.modelConfig[0]!.label = "Retained display copy";
    expect(validCachedAdminCommunityAllowancePreview(september23, september23.generatedAt, NOW)).toBe(false);
  });

  it("refuses newer sparse evidence beneath each retained header", () => {
    for (const length of [42, 43, 44, 47] as const) {
      const value = preview(length);
      value.models.days = [modelDay(ADMIN_MODEL_HISTORY_CATALOG_VERSION, "gpt-6-astra")];
      expect(validCachedAdminCommunityAllowancePreview(value, value.generatedAt, NOW)).toBe(false);
    }
    const september23 = preview(42);
    september23.models.days = [modelDay(SEPTEMBER29_ADMIN_MODEL_HISTORY_CATALOG_VERSION, "gpt-6-astra")];
    expect(validCachedAdminCommunityAllowancePreview(september23, september23.generatedAt, NOW)).toBe(false);
    for (const length of [42, 43] as const) {
      const value = preview(length);
      value.models.days = [modelDay(OCTOBER26_ADMIN_MODEL_HISTORY_CATALOG_VERSION, "gpt-6-astra")];
      expect(validCachedAdminCommunityAllowancePreview(value, value.generatedAt, NOW)).toBe(false);
    }
  });

  it("refuses arbitrary roster prefixes, duplicates, order changes, and invalid retained labels", () => {
    const changes: ((value: ReturnType<typeof preview>) => void)[] = [
      value => { value.models.modelConfig.pop(); value.models.modelConfig.pop(); },
      value => { value.models.modelConfig.reverse(); },
      value => { value.models.modelConfig[1] = { ...value.models.modelConfig[0]! }; },
      value => { value.models.modelConfig[0]!.modelId = "gpt-6.1-terra"; },
      value => { value.models.modelConfig[0]!.label = ""; },
      value => { value.models.modelConfig[0]!.label = "x".repeat(81); },
    ];
    for (const change of changes) {
      const value = preview(43);
      change(value);
      expect(validCachedAdminCommunityAllowancePreview(value, value.generatedAt, NOW)).toBe(false);
    }
  });

  it("retains actual Terra values with the October day catalog and header", () => {
    const value = preview(44);
    value.models.days = [modelDay(OCTOBER26_ADMIN_MODEL_HISTORY_CATALOG_VERSION, "gpt-6.1-terra")];
    expect(validCachedAdminCommunityAllowancePreview(value, value.generatedAt, NOW)).toBe(true);
    expect(value.models.days[0]!.values).toEqual([["gpt-6.1-terra", 500, 1]]);
    const retained = preview(43);
    retained.models.days[0] = { ...retained.models.days[0]!, values: [["gpt-6.1-terra", 500, 1]] };
    expect(validCachedAdminCommunityAllowancePreview(retained, retained.generatedAt, NOW)).toBe(false);
  });

  it("reads actual GPT-6.2 values in the retained November day catalog and header", () => {
    for (const modelId of ["gpt-6.2-astra", "gpt-6.2-sol", "gpt-6.2-astra-law"]) {
      const value = preview(47);
      value.models.days = [modelDay(NOVEMBER17_ADMIN_MODEL_HISTORY_CATALOG_VERSION, modelId)];
      expect(validCachedAdminCommunityAllowancePreview(value, value.generatedAt, NOW)).toBe(true);
      expect(value.models.days[0]!.values).toEqual([[modelId, 500, 1]]);
      const october = preview(44);
      october.models.days[0] = { ...october.models.days[0]!, values: [[modelId, 500, 1]] };
      expect(validCachedAdminCommunityAllowancePreview(october, october.generatedAt, NOW)).toBe(false);
    }
  });

  it("admits the Astra 6.3 model only in its reviewed December day catalog and header", () => {
    const current = preview(49);
    current.models.days = [modelDay(ADMIN_MODEL_HISTORY_CATALOG_VERSION, "gpt-6.3-astra")];
    expect(validCachedAdminCommunityAllowancePreview(current, current.generatedAt, NOW)).toBe(true);
    const retained = preview(47);
    retained.models.days = current.models.days;
    expect(validCachedAdminCommunityAllowancePreview(retained, retained.generatedAt, NOW)).toBe(false);
  });
});
