import { describe, expect, it } from "vitest";
import {
  ADMIN_COMMUNITY_ALLOWANCE_MODEL_CONFIG,
  ADMIN_COMMUNITY_ALLOWANCE_MODELS_BASIS,
  ADMIN_COMMUNITY_ALLOWANCE_MODELS_GATE,
  buildAdminCommunityAllowancePreview,
  buildCommunityModelCompositionDayFromSummary,
  validBoundAdminCommunityAllowancePreview,
  validCachedAdminCommunityAllowancePreview,
  type BoundAllowanceCatalog,
} from "../src/admin-community-allowance";
import { projectBoundPublicAllowanceGraph } from "../src/public-allowance-breakdowns";

const now = Date.parse("2026-12-21T12:00:00.000Z");
const version = "reviewed-model-catalog-2026-12-21.1";
const newModel = { modelId: "gpt-test-zeta", label: "GPT Test Zeta", allowanceTrack: "primary", pricingStatus: "published" };
const catalog: BoundAllowanceCatalog = {
  version, models: [...ADMIN_COMMUNITY_ALLOWANCE_MODEL_CONFIG, newModel],
};

function fixture() {
  const day = buildCommunityModelCompositionDayFromSummary({
    mediansByModel: new Map(), fittedParticipantCount: 1, unstableParticipantCount: 0,
    staleParticipantCount: 0, refusedParticipantCount: 0, v1ParticipantCount: 1,
    unsupportedSourceParticipantCount: 0,
  }, "2026-12-20");
  const models = { modelConfig: catalog.models, basis: ADMIN_COMMUNITY_ALLOWANCE_MODELS_BASIS,
    gate: ADMIN_COMMUNITY_ALLOWANCE_MODELS_GATE,
    days: [{ ...day, catalogVersion: version, values: [[newModel.modelId, 12.5, 1]] }] };
  return buildAdminCommunityAllowancePreview([], now, [], models as never);
}

describe("pinned allowance catalog", () => {
  it("projects reviewed new model evidence without changing frozen compiled validation", () => {
    const preview = fixture();
    expect(validCachedAdminCommunityAllowancePreview(preview, preview.generatedAt, now)).toBe(false);
    expect(validBoundAdminCommunityAllowancePreview(preview, preview.generatedAt, now, catalog)).toBe(true);
    const row = { generated_at: preview.generatedAt, payload_json: JSON.stringify(preview) };
    const graph = projectBoundPublicAllowanceGraph(row, { publishedDays: ["2026-12-20"], nowMs: now }, catalog);
    expect(graph?.breakdowns.days[0]?.models).toEqual([[newModel.modelId, 12.5, 1]]);
  });

  it("rejects unreviewed identities, duplicate tuples, wrong counts, labels and versions", () => {
    const change = (edit: (preview: ReturnType<typeof fixture>) => void) => {
      const preview = structuredClone(fixture());
      edit(preview);
      return validBoundAdminCommunityAllowancePreview(preview, preview.generatedAt, now, catalog);
    };
    expect(change(p => { (p.models.days[0]!.values[0] as unknown as unknown[])[0] = "gpt-unreviewed"; })).toBe(false);
    expect(change(p => { (p.models.days[0]!.values as unknown as unknown[]).push([newModel.modelId, 12.5, 1]); })).toBe(false);
    expect(change(p => { (p.models.days[0]!.values[0] as unknown as unknown[])[2] = 2; })).toBe(false);
    expect(change(p => { (p.models.modelConfig[0] as { label: string }).label = "changed"; })).toBe(false);
    expect(change(p => { (p.models.days[0] as { catalogVersion: string }).catalogVersion = "unknown-version"; })).toBe(false);
  });
});
