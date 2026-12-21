/**
 * Read-only catalog preview for a single recorded owner-day. The caller owns
 * the repeatable-read snapshot, recorded membership and exclusion decisions.
 * Reconciliation precedes catalog recognition in readOwnerOccurrences.
 */
import { type AnalyticsV2Day, type AnalyticsV2Owner } from "./contract";
import type { V11DailyProjectionValues } from "../../vendor/analytics-d43c8f92/entry";
import { type AnalyticsV2DayOccurrences, EMPTY_DAY_OCCURRENCES } from "./pin";
import { canonicalJson } from "../canonical-json";
import { sha256Hex } from "../crypto";
import { readOwnerOccurrences, MAX_ANALYTICS_V2_CANDIDATES } from "./occurrence-source";
import { prepareSpan } from "./units";
import { ANALYTICS_V2_DEFAULT_RESOURCES, type AnalyticsV2Resources } from "./resources";
import { withAnalyticsV2ReadSnapshot, type AnalyticsV2SnapshotContext } from "./owners";

class CatalogPreviewError extends Error {}

/**
 * Rebuild a saved member from retained evidence, including previously masked
 * observations. A missing source, conflicting occurrence, refused preparation,
 * or a candidate bound violation prevents a preview. No persistence occurs.
 * The evidence digest is private and must only be included in a review hash.
 */
export async function previewAnalyticsV2CatalogOwnerDay(context: AnalyticsV2SnapshotContext, options: {
  readonly owner: Pick<AnalyticsV2Owner, "participantId" | "ownerDigest">;
  readonly day: AnalyticsV2Day;
  readonly maxCandidates: number;
  readonly resources?: AnalyticsV2Resources;
}): Promise<Readonly<{ daily: V11DailyProjectionValues; evidenceSha256: string; candidates: number }>> {
  // All streams must come from the same snapshot, even for a standalone
  // caller. A supplied client is checked by readOwnerOccurrences.
  if (context.client === undefined) {
    const result = await withAnalyticsV2ReadSnapshot(context, async (snapshot) => {
      try { return { value: await previewAnalyticsV2CatalogOwnerDay(snapshot, options) }; }
      catch (error) {
        if (error instanceof CatalogPreviewError) return { error };
        throw error;
      }
    });
    if ("error" in result) throw result.error;
    return result.value;
  }
  const { owner, day, maxCandidates } = options;
  if (!Number.isSafeInteger(maxCandidates) || maxCandidates < 1 || maxCandidates > MAX_ANALYTICS_V2_CANDIDATES) {
    throw new CatalogPreviewError("ANALYTICS_V2_CATALOG_PREVIEW_LIMIT");
  }
  const streams = ["usage", "quota", "session"] as const;
  const rows: Record<typeof streams[number], AnalyticsV2DayOccurrences[typeof streams[number]]> = {
    usage: EMPTY_DAY_OCCURRENCES.usage, quota: EMPTY_DAY_OCCURRENCES.quota, session: EMPTY_DAY_OCCURRENCES.session,
  };
  let remaining = maxCandidates;
  for (const stream of streams) {
    // One additional candidate detects overflow when the previous streams
    // exhausted the budget. Empty streams remain admissible at that boundary.
    const result = await readOwnerOccurrences(context, { ownerDigest: owner.ownerDigest, stream,
      fromDay: day, throughDay: day, maxCandidates: Math.max(1, remaining) });
    const occurrences = result.get(day) ?? [];
    if (occurrences.some((row) => row.status !== "compatible") || occurrences.length > remaining) {
      throw new CatalogPreviewError("ANALYTICS_V2_CATALOG_PREVIEW_SOURCE_UNAVAILABLE");
    }
    rows[stream] = occurrences;
    remaining -= occurrences.length;
  }
  if (remaining === maxCandidates) throw new CatalogPreviewError("ANALYTICS_V2_CATALOG_PREVIEW_SOURCE_UNAVAILABLE");
  const occurrences: AnalyticsV2DayOccurrences = Object.freeze(rows);
  // Include the retained source coordinates and formats as well as the
  // effective records. Only the digest crosses this private boundary.
  const evidenceSha256 = await sha256Hex(canonicalJson(["catalog-source-preview-v1", day, occurrences]));
  const prepared = await prepareSpan({ owner, span: [[day, occurrences]], lookbackCacheTail: new Map(),
    analysisFrom: day, today: day, cacheFromDay: day, queued: new Set([day]),
    resources: options.resources ?? ANALYTICS_V2_DEFAULT_RESOURCES, includeCache: false });
  const daily = prepared.dailyValues.get(day);
  if (prepared.terminalError !== null || prepared.blockedDays.length !== 0 || daily === undefined) {
    throw new CatalogPreviewError("ANALYTICS_V2_CATALOG_PREVIEW_SOURCE_UNAVAILABLE");
  }
  return Object.freeze({ daily, evidenceSha256, candidates: maxCandidates - remaining });
}
