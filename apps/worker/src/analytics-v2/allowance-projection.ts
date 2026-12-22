import { ADMIN_MODEL_HISTORY_CATALOG_VERSION } from "@app-usagemonitor/telemetry-contract";
/** GCP cross-owner projection boundary.
 * Raw owner fits/composition remain the frozen vendored kernels. The authored
 * projection applies the current plan multipliers to those raw results: the
 * builder emits only the current B' preview (v0.5, Pro 20x-equivalent four
 * plans). Stored previews are dispatched on their exact schema, each checked
 * against its own frozen contract and keeping its own public meaning:
 *   v0.5 -> community-allowance-breakdowns-v1.5 (current),
 *   v0.4 -> v1.4 (retained Pro 10x, frozen literals),
 *   v0.3 -> v1.3 (legacy Pro 20x three plans, vendored d43c8f92 math).
 * The validators are mutually exclusive by schemaVersion; nothing is
 * relabelled or converted. No selector, storage read or migration occurs at
 * this pure boundary. */
import {
  validCachedAdminCommunityAllowancePreview,
  validBoundAdminCommunityAllowancePreview,
  ADMIN_COMMUNITY_ALLOWANCE_MODEL_CONFIG,
  ADMIN_COMMUNITY_ALLOWANCE_PREVIEW_SCHEMA_VERSION,
  type BoundAllowanceCatalog,
  validRetainedPro10AdminCommunityAllowancePreview,
} from "../admin-community-allowance";
import {
  projectPublicAllowanceGraph,
  projectBoundPublicAllowanceGraph,
  projectRetainedPro10PublicAllowanceGraph,
} from "../public-allowance-breakdowns";
import {
  validCachedAdminCommunityAllowancePreview as validLegacyPreview,
  projectPublicAllowanceGraph as projectLegacyGraph,
  type PublicAllowanceBreakdownsCacheRow,
} from "../../vendor/analytics-d43c8f92/entry";
import { wrapPublicAllowanceBreakdownsV13, type PublicModelMetadataEntry } from "./public-allowance-breakdowns-v13";
import { wrapPublicAllowanceBreakdownsV14 } from "./public-allowance-breakdowns-v14";
import { wrapPublicAllowanceBreakdownsV15 } from "./public-allowance-breakdowns-v15";

export {
  ADMIN_COMMUNITY_ALLOWANCE_MODEL_CONFIG,
  ADMIN_COMMUNITY_ALLOWANCE_MODELS_BASIS,
  ADMIN_COMMUNITY_ALLOWANCE_MODELS_GATE,
  buildAdminCommunityAllowancePreview,
  buildCommunityModelCompositionDay,
  validCachedAdminCommunityAllowancePreview,
  type AdminCommunityModelCompositionDay,
} from "../admin-community-allowance";

/** Current, retained and legacy schemas are each checked against their exact contract. */
export function validReadableAdminCommunityAllowancePreview(
  value: unknown, storedGeneratedAt: string, nowMs: number, catalog?: BoundAllowanceCatalog,
): boolean {
  if (catalog !== undefined) {
    if (validBoundAdminCommunityAllowancePreview(value, storedGeneratedAt, nowMs, catalog)) return true;
    // A current preview must pass the bound validator even when the signed
    // catalog happens to equal the compiled catalog. The compiled reader permits
    // historical label differences and would otherwise admit a changed label.
    if (value !== null && typeof value === "object"
      && (value as Record<string, unknown>).schemaVersion === ADMIN_COMMUNITY_ALLOWANCE_PREVIEW_SCHEMA_VERSION) return false;
    // Old preview schemas are meaningful only with their original compiled
    // roster. A changed catalog never relabels a retained preview.
    if (catalog.version !== ADMIN_MODEL_HISTORY_CATALOG_VERSION
      || JSON.stringify(catalog.models) !== JSON.stringify(ADMIN_COMMUNITY_ALLOWANCE_MODEL_CONFIG)) return false;
  }
  return validCachedAdminCommunityAllowancePreview(value, storedGeneratedAt, nowMs)
    || validRetainedPro10AdminCommunityAllowancePreview(value, storedGeneratedAt, nowMs)
    || validLegacyPreview(value, storedGeneratedAt, nowMs);
}

export function projectPublicAllowanceGraphForGcp(
  row: PublicAllowanceBreakdownsCacheRow | null,
  options: { publishedDays: readonly string[]; nowMs: number },
  metadata: readonly PublicModelMetadataEntry[],
  catalog?: BoundAllowanceCatalog,
) {
  const current = catalog === undefined ? projectPublicAllowanceGraph(row, options) : projectBoundPublicAllowanceGraph(row, options, catalog);
  if (current !== null) return { breakdowns: wrapPublicAllowanceBreakdownsV15(current.breakdowns, metadata) };
  const retained = projectRetainedPro10PublicAllowanceGraph(row, options);
  if (retained !== null) return { breakdowns: wrapPublicAllowanceBreakdownsV14(retained.breakdowns, metadata) };
  const legacy = projectLegacyGraph(row, options);
  return legacy === null ? null : { breakdowns: wrapPublicAllowanceBreakdownsV13(legacy.breakdowns, metadata) };
}
