/** Route-only metadata for current v1.5 and retained v1.4 responses. No
 * fit/value/catalog mutation. */
import { ADMIN_MODEL_HISTORY_CATALOG_VERSION } from "@app-usagemonitor/telemetry-contract";
import { ADMIN_COMMUNITY_ALLOWANCE_MODEL_CONFIG } from "../admin-community-allowance";
import type { PublicAllowanceBreakdownDay } from "../public-allowance-breakdowns";
import { isPublicModelMetadataBlock, type PublicModelMetadataEntry } from "./public-allowance-breakdowns-v13";
import { PUBLIC_ALLOWANCE_BREAKDOWNS_V14_SCHEMA_VERSION } from "./public-allowance-breakdowns-v14";
import { PUBLIC_ALLOWANCE_BREAKDOWNS_V15_SCHEMA_VERSION } from "./public-allowance-breakdowns-v15";
import type { projectPublicAllowanceGraphForGcp } from "./allowance-projection";

/** The current catalog cannot name the current public roster. Content-free. */
export class CurrentPublicModelMetadataError extends Error {
  readonly code = "PUBLIC_MODEL_METADATA_CURRENT_INVALID";
  constructor() { super("PUBLIC_MODEL_METADATA_CURRENT_INVALID"); }
}

// Current presentation is independently bound to the current preview catalog.
// Manifest 1 and the retained v1.3 presentation remain immutable.
export const CURRENT_PUBLIC_MODEL_METADATA_CATALOG_VERSION = "reviewed-model-catalog-2026-12-11.1" as const;
const CURRENT_PUBLIC_MODELS = Object.freeze([
  ["gpt-6.2-astra", "astra"], ["gpt-6.2-sol", "sol"],
  ["gpt-6-astra", "astra"], ["gpt-6.1-sol", "sol"], ["gpt-6-sol", "sol"],
  ["gpt-6-luna", "luna"], ["gpt-6.1-terra", "terra"], ["gpt-5.6-terra", "terra"],
  ["gpt-5.6-sol", "sol"], ["gpt-5.6-luna", "luna"],
] as const);
const ASTRA_63_MODEL = ["gpt-6.3-astra", "astra"] as const;
const LAW_MODEL = ["gpt-6.2-astra-law", "astra"] as const;

/** Labels and primary/published identity come from the same catalog as the
 * v0.4 and v0.5 previews. Naming a model never synthesizes a tuple or
 * guarantees a fitted estimate. */
export function buildCurrentPublicModelMetadata(
  publishedDays: readonly PublicAllowanceBreakdownDay[] = [],
): readonly PublicModelMetadataEntry[] {
  if (String(ADMIN_MODEL_HISTORY_CATALOG_VERSION) !== CURRENT_PUBLIC_MODEL_METADATA_CATALOG_VERSION) {
    throw new CurrentPublicModelMetadataError();
  }
  const present = new Set(publishedDays.flatMap(({ models }) => models.map(([id]) => id)));
  const models = [
    ...(present.has(ASTRA_63_MODEL[0]) ? [ASTRA_63_MODEL] : []),
    ...CURRENT_PUBLIC_MODELS,
    ...(present.has(LAW_MODEL[0]) ? [LAW_MODEL] : []),
  ];
  const entries = models.map(([id, family], order) => {
    const matches = ADMIN_COMMUNITY_ALLOWANCE_MODEL_CONFIG.filter((model) => model.modelId === id);
    const model = matches[0];
    if (matches.length !== 1 || model?.allowanceTrack !== "primary" || model.pricingStatus !== "published") {
      throw new CurrentPublicModelMetadataError();
    }
    return Object.freeze({ id, label: model.label, family, order });
  });
  if (!isPublicModelMetadataBlock(entries)) throw new CurrentPublicModelMetadataError();
  return Object.freeze(entries);
}

/** The compiled current roster, or null when the compiled catalog drifted
 * from the one it was reviewed against (CurrentPublicModelMetadataError). Any
 * other failure still throws. */
export function compiledCurrentPublicModelMetadataOrNull(): readonly PublicModelMetadataEntry[] | null {
  try {
    return buildCurrentPublicModelMetadata([{ models: [["gpt-6.3-astra"], ["gpt-6.2-astra-law"]] }] as never);
  } catch (error) {
    if (error instanceof CurrentPublicModelMetadataError) return null;
    throw error;
  }
}

/** Only a validated current (v1.5) or retained Pro 10x (v1.4) projection
 * receives current presentation. The retained v1.3 object, an absent
 * projection, and every value stay unchanged. `roster` is the origin catalog
 * binding's current roster (the roster-from-data rule, decision record
 * 2026-10-11 origin catalog binding): undefined (the default) is the compiled
 * current roster above; an array is the pinned manifest's public roster
 * (catalogPublicRoster, already block-validated); null withholds a v1.4 or
 * v1.5 graph whole, never filling it with the compiled list. Drift in the
 * compiled current roster also withholds the graph (null) instead of failing
 * the whole daily response, the rule d4bf32371 set for the legacy handler. */
export function withCurrentPublicModelMetadata(graph: ReturnType<typeof projectPublicAllowanceGraphForGcp>,
  roster?: readonly PublicModelMetadataEntry[] | null) {
  if (graph === null || (graph.breakdowns.schemaVersion !== PUBLIC_ALLOWANCE_BREAKDOWNS_V14_SCHEMA_VERSION
    && graph.breakdowns.schemaVersion !== PUBLIC_ALLOWANCE_BREAKDOWNS_V15_SCHEMA_VERSION)) return graph;
  if (roster === null) return null;
  if (roster !== undefined && !isPublicModelMetadataBlock(roster)) throw new CurrentPublicModelMetadataError();
  let modelConfig = roster;
  if (modelConfig === undefined) {
    try { modelConfig = buildCurrentPublicModelMetadata(graph.breakdowns.days); }
    catch (error) { if (error instanceof CurrentPublicModelMetadataError) return null; throw error; }
  }
  if (modelConfig === null) return null;
  // A catalog may recognize primary models that are deliberately absent
  // from its public comparison. Keep their contribution to the independent
  // plan totals, while exposing only tuples named by the public roster.
  const publicIds = new Set(modelConfig.map(({ id }) => id));
  const days = graph.breakdowns.days.map((day) => ({
    ...day, models: day.models.filter(([id]) => publicIds.has(id)),
  }));
  return { breakdowns: { ...graph.breakdowns, days, modelConfig } };
}
