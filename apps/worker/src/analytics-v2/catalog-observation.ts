import { canonicalTelemetryV11Json } from "@app-usagemonitor/telemetry-contract";

/**
 * Resolve a reconciled v1.2 analytical record against the reviewed catalog.
 * Unknown spellings are masked before any derived output. Existing compiled
 * names retain their historical case handling, while additions match exactly.
 */
export function catalogPublicUsageRecord(json: string, compiled: ReadonlySet<string>, reviewed: ReadonlySet<string>): string {
  if (!json.includes('"provider":"unknown"') && !json.includes('"provider":"openai_codex"')) return json;
  const record = JSON.parse(json) as Record<string, unknown>;
  if ((record.provider !== "unknown" && record.provider !== "openai_codex") || record.modelId === "unknown") return json;
  const observed = typeof record.modelId === "string" ? record.modelId : "";
  const folded = observed.toLowerCase();
  const model = compiled.has(folded) ? folded : observed;
  if (reviewed.has(model)) {
    record.provider = "openai_codex";
    record.modelId = model;
  } else {
    record.provider = "unknown";
    record.modelId = "unknown";
  }
  return canonicalTelemetryV11Json(record);
}
