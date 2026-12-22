import { describe, expect, it } from "vitest";
import { catalogPublicUsageRecord } from "../src/analytics-v2/catalog-observation";

const compiled = new Set(["known-model"]);
const reviewed = new Set([...compiled, "new-model"]);
const project = (provider: string, modelId: string) => JSON.parse(catalogPublicUsageRecord(
  JSON.stringify({ provider, modelId, count: 7 }), compiled, reviewed));

describe("reviewed catalog observation after reconciliation", () => {
  it("retains historical case folding for compiled identities", () => {
    expect(project("unknown", "KNOWN-MODEL")).toEqual({ provider: "openai_codex", modelId: "known-model", count: 7 });
  });
  it("recognizes exact reviewed additions and masks other spellings", () => {
    expect(project("unknown", "new-model")).toEqual({ provider: "openai_codex", modelId: "new-model", count: 7 });
    for (const token of ["NEW-MODEL", "new-model-private", "unreviewed"]) {
      expect(project("unknown", token)).toEqual({ provider: "unknown", modelId: "unknown", count: 7 });
    }
  });
  it("masks unreviewed Codex tokens even when the sender supplied the provider", () => {
    expect(project("openai_codex", "private-model")).toEqual({ provider: "unknown", modelId: "unknown", count: 7 });
    expect(project("openai_codex", "new-model")).toEqual({ provider: "openai_codex", modelId: "new-model", count: 7 });
  });
  it("leaves already attributed records and unknown sentinels unchanged", () => {
    expect(project("anthropic_claude_code", "new-model").provider).toBe("anthropic_claude_code");
    expect(project("unknown", "unknown").modelId).toBe("unknown");
  });
});
