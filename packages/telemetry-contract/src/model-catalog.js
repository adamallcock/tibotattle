// Generated catalog data from config/catalog/catalog.source.json. Run pnpm catalog:generate.
export const REVIEWED_MODEL_CATALOG_VERSION = "reviewed-model-catalog-2026-12-11.1";
export const REVIEWED_MODEL_CATALOG = Object.freeze([
  ["codex-auto-review","Codex Auto-review",{"pricingStatus":"assumed_alias","priceModelId":"gpt-5.4"}],
  ["gpt-4-turbo-2024-04-09","GPT-4 Turbo (2024-04-09)"],
  ["gpt-4.1","GPT-4.1"],
  ["gpt-4.1-mini","GPT-4.1 Mini"],
  ["gpt-4.1-nano","GPT-4.1 Nano"],
  ["gpt-4o","GPT-4o"],
  ["gpt-4o-2024-05-13","GPT-4o (2024-05-13)"],
  ["gpt-4o-mini","GPT-4o Mini"],
  ["gpt-5","GPT-5"],
  ["gpt-5-codex","GPT-5 Codex"],
  ["gpt-5-mini","GPT-5 Mini"],
  ["gpt-5-nano","GPT-5 Nano"],
  ["gpt-5-pro","GPT-5 Pro"],
  ["gpt-5.1","GPT-5.1"],
  ["gpt-5.1-codex","GPT-5.1 Codex"],
  ["gpt-5.1-codex-mini","GPT-5.1 Codex Mini"],
  ["gpt-5.2","GPT-5.2"],
  ["gpt-5.2-codex","GPT-5.2 Codex"],
  ["gpt-5.2-pro","GPT-5.2 Pro"],
  ["gpt-5.3-codex","GPT-5.3 Codex"],
  ["gpt-5.3-codex-spark","GPT-5.3 Codex Spark",{"allowanceTrack":"spark","pricingStatus":"unpriced","priceModelId":null}],
  ["gpt-5.4","GPT-5.4"],
  ["gpt-5.4-mini","GPT-5.4 Mini"],
  ["gpt-5.4-nano","GPT-5.4 Nano"],
  ["gpt-5.4-pro","GPT-5.4 Pro"],
  ["gpt-5.5","GPT-5.5"],
  ["gpt-5.5-codex","GPT-5.5 Codex",{"pricingStatus":"assumed_alias","priceModelId":"gpt-5.5"}],
  ["gpt-5.5-pro","GPT-5.5 Pro"],
  ["gpt-5.6-luna","GPT-5.6 Luna"],
  ["gpt-5.6-sol","GPT-5.6 Sol"],
  ["gpt-5.6-sol-wm","GPT-5.6 Sol Work Mode",{"pricingStatus":"assumed_alias","priceModelId":"gpt-5.6-sol"}],
  ["gpt-5.6-terra","GPT-5.6 Terra"],
  ["gpt-6-astra","GPT-6 Astra"],
  ["o1","o1"],
  ["o1-pro","o1 Pro"],
  ["o3","o3"],
  ["o3-mini","o3 Mini"],
  ["o3-pro","o3 Pro"],
  ["o4-mini","o4 Mini"],
  ["gpt-6-sol","GPT-6 Sol"],
  ["gpt-6-luna","GPT-6 Luna"],
  ["gpt-6.1-astra","GPT-6.1 Astra (forecast)",{"pricingStatus":"unpriced","priceModelId":null}],
  ["claude-fable-5","Claude Fable 5",{"provider":"anthropic_claude_code"}],
  ["claude-fable-5-1","Claude Fable 5.1",{"provider":"anthropic_claude_code"}],
  ["claude-haiku-4-5-20251001","Claude Haiku 4.5",{"provider":"anthropic_claude_code"}],
  ["claude-mythos-5-1","Claude Mythos 5.1",{"provider":"anthropic_claude_code"}],
  ["claude-opus-4-8","Claude Opus 4.8",{"provider":"anthropic_claude_code"}],
  ["claude-opus-5","Claude Opus 5",{"provider":"anthropic_claude_code"}],
  ["claude-opus-5-5","Claude Opus 5.5",{"provider":"anthropic_claude_code"}],
  ["claude-sonnet-4-6","Claude Sonnet 4.6",{"provider":"anthropic_claude_code"}],
  ["claude-sonnet-5","Claude Sonnet 5",{"provider":"anthropic_claude_code"}],
  ["gpt-6.1-sol","GPT-6.1 Sol"],
  ["gpt-6.1-terra","GPT-6.1 Terra"],
  ["gpt-6.2-astra","GPT-6.2 Astra"],
  ["gpt-6.2-sol","GPT-6.2 Sol"],
  ["gpt-6.2-astra-law","GPT-6.2 Astra for Law"],
  ["gpt-6.3-astra","GPT-6.3 Astra"],
  ["gpt-6.3-astra-healthcare","GPT-6.3 Astra Healthcare",{"pricingStatus":"unpriced","priceModelId":null}]
].map(
  ([id, label, options = {}]) => Object.freeze({
    id, label, provider: options.provider ?? "openai_codex",
    allowanceTrack: options.allowanceTrack ?? "primary",
    pricingStatus: options.pricingStatus ?? "published",
    priceModelId: Object.hasOwn(options, "priceModelId") ? options.priceModelId : id,
  }),
));
export const REVIEWED_CODEX_MODEL_IDS = Object.freeze(
  REVIEWED_MODEL_CATALOG.filter((entry) => entry.provider === "openai_codex").map((entry) => entry.id),
);
export const REVIEWED_CLAUDE_MODEL_IDS = Object.freeze(
  REVIEWED_MODEL_CATALOG.filter((entry) => entry.provider === "anthropic_claude_code").map((entry) => entry.id),
);

const reviewedModelById = new Map(REVIEWED_MODEL_CATALOG.map((entry) => [entry.id, entry]));

// Never pass a custom/raw identity through to telemetry or presentation.
export function reviewedModelIdentity(value) {
  if (typeof value !== "string" || value.length > 80) return null;
  return reviewedModelById.get(value.toLowerCase()) ?? null;
}

// Codex Ultra enables delegation and requests each model's configured
// multi_agent_reasoning_effort. Keep the configured effort separate from
// request and effective effort. These mappings are reviewed for exact IDs.
// Upstream model catalogs: openai/codex 5cc1c94b8e3226c5a343b2f4fe77bf0585234f50
// rust-v0.170.0 and 219674a394f68f29af6b2a10225c5bd176c9b74c,
// codex-rs/models-manager/models.json.
const codexUltraXhighModelIds = new Set(["gpt-6-astra", "gpt-6.2-astra", "gpt-6.2-sol", "gpt-6.3-astra"]);
const codexUnreviewedUltraModelIds = new Set([
  "gpt-6.1-astra", "gpt-6.1-terra", "gpt-6.2-astra-law", "gpt-6.3-astra-healthcare",
]);

export function codexRequestReasoningEffort(modelId, effort) {
  if (!["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra", "unknown"].includes(effort)) return null;
  if (effort !== "ultra") return effort;
  const model = reviewedModelIdentity(modelId);
  if (model?.provider !== "openai_codex") return effort;
  if (codexUnreviewedUltraModelIds.has(model.id)) return effort;
  return codexUltraXhighModelIds.has(model.id) ? "xhigh" : "max";
}

// A matching API effort alone does not imply matching cache configuration.
// For the reviewed xhigh mappings, preserve Ultra's delegation configuration
// for continuity comparisons.
export function codexCacheReasoningConfiguration(modelId, effort) {
  // Persistent is a Codex setting. The Responses API omits fixed effort for
  // persistent reasoning, so this has no matching request effort.
  if (effort === "persistent" && reviewedModelIdentity(modelId)?.id === "gpt-6.3-astra") {
    return "persistent";
  }
  const requested = codexRequestReasoningEffort(modelId, effort);
  return requested !== null && effort === "ultra"
      && codexUltraXhighModelIds.has(reviewedModelIdentity(modelId)?.id)
    ? "ultra" : requested;
}
