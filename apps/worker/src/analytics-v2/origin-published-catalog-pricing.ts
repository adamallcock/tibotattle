import type { CatalogTrustedKey } from "../catalog-manifest";
import { CatalogStoreError, readCatalogVersionSelection } from "../catalog-store-read";
import { quotePostgresIdentifier, type PostgresClient } from "../postgres-client";
import { deriveOriginCatalogView, type OriginCatalogView } from "./origin-catalog";
import { isHistoricalPublishedDailyPayload } from "./published-spend-compatibility";

/** Limit signature verification and catalog reads on a public request. */
export const MAX_PRIOR_PUBLISHED_CATALOGS = 8;

/** A higher-version head can survive an explicit rollback. Verify that the
 * current pin still selects the snapshot and that this catalog was previously
 * pinned before the head was released. A staged manifest alone is insufficient.
 */
async function previouslyPinned(client: PostgresClient, options: {
  schema: string; effectiveVersion: number; version: number; rollbackPinEventNo?: number | null;
}): Promise<number | null> {
  if (!Number.isSafeInteger(options.rollbackPinEventNo) || options.rollbackPinEventNo! < 1) return null;
  const schema = quotePostgresIdentifier(options.schema);
  const result = await client.query<{ pinned_ms: string | null }>(`WITH current_pin AS (
      SELECT event_no,mode,version FROM ${schema}.catalog_pin_events ORDER BY event_no DESC LIMIT 1
    ) SELECT (extract(epoch FROM min(prior.set_at))*1000)::text AS pinned_ms
      FROM ${schema}.catalog_pin_events prior, current_pin current
      WHERE current.mode IN ('pinned','frozen') AND current.version=$1 AND current.event_no=$3::bigint
        AND prior.event_no < current.event_no
        AND ((prior.mode IN ('pinned','frozen') AND prior.version=$2)
          OR ($2=2 AND prior.mode='latest_verified'))`, [options.effectiveVersion, options.version, options.rollbackPinEventNo]);
  const value = result.rows[0]?.pinned_ms;
  return typeof value === "string" && Number.isFinite(Number(value)) ? Number(value) : null;
}

/** A retained preview must be validated against the exact signed catalog it
 * names. A newer pin cannot relabel it. An explicit rollback can retain a
 * previously pinned catalog. The caller validates the preview against this view.
 */
export async function readPriorPreviewCatalog(client: PostgresClient, options: {
  readonly schema: string;
  readonly version: number;
  readonly effectiveVersion: number;
  readonly generatedAtMs: number | null;
  readonly nowMs: number;
  readonly trustedKeys: readonly CatalogTrustedKey[];
  readonly rollbackPinEventNo?: number | null;
}): Promise<OriginCatalogView | null> {
  if (!Number.isSafeInteger(options.version) || options.version < 2 || options.version === options.effectiveVersion
    || options.generatedAtMs === null || !Number.isFinite(options.generatedAtMs)) return null;
  if (options.version > options.effectiveVersion) {
    const pinnedMs = await previouslyPinned(client, options);
    if (pinnedMs === null || pinnedMs > options.generatedAtMs) return null;
  }
  let selection: Awaited<ReturnType<typeof readCatalogVersionSelection>>;
  try {
    selection = await readCatalogVersionSelection({ client, schema: options.schema, trustedKeys: options.trustedKeys,
      version: options.version, nowMs: options.nowMs });
  } catch (error) {
    if (error instanceof CatalogStoreError) return null;
    throw error;
  }
  if (!selection.active || selection.verified === null || selection.registrySha256 === null
    || options.generatedAtMs < Date.parse(selection.verified.manifest.activateAt)) return null;
  const view = deriveOriginCatalogView({ manifestVersion: options.version, manifestDigest: selection.verified.digest,
    registrySha256: selection.registrySha256, manifest: selection.verified.manifest });
  return view.roster === null ? null : view;
}

interface PublishedCatalogHead {
  readonly day: unknown;
  readonly manifest_version: unknown;
  readonly payload_text: unknown;
  readonly released_at: unknown;
}

/** Reverify the signed catalog of each retained head in the caller's snapshot.
 * The caller also verifies each head's content digest before exposing it.
 * Unverifiable, future, or over-budget versions are withheld.
 */
export async function readPriorPublishedCatalogPricing(client: PostgresClient, options: {
  readonly schema: string;
  readonly rows: readonly PublishedCatalogHead[];
  readonly effectiveVersion: number;
  readonly nowMs: number;
  readonly trustedKeys: readonly CatalogTrustedKey[];
  readonly rollbackPinEventNo?: number | null;
}): Promise<Map<string, OriginCatalogView>> {
  const candidates = options.rows.flatMap((row) => {
    if (typeof row.day !== "string" || typeof row.manifest_version !== "string"
      || !/^[1-9][0-9]{0,15}$/u.test(row.manifest_version) || typeof row.payload_text !== "string"
      || typeof row.released_at !== "string") return [];
    const version = Number(row.manifest_version);
    if (!Number.isSafeInteger(version) || version < 2 || version === options.effectiveVersion
      || (version > options.effectiveVersion && !options.rollbackPinEventNo)) return [];
    try {
      const payload = JSON.parse(row.payload_text) as Record<string, unknown>;
      return [{ day: row.day, version, payload, releasedAt: Date.parse(row.released_at) }];
    } catch { return []; }
  });
  const versions = [...new Set(candidates.map((row) => row.version))]
    .sort((a, b) => b - a).slice(0, MAX_PRIOR_PUBLISHED_CATALOGS);
  const result = new Map<string, OriginCatalogView>();
  for (const version of versions) {
    const matching = candidates.filter(row => row.version === version && Number.isFinite(row.releasedAt));
    const pinnedMs = version > options.effectiveVersion ? await previouslyPinned(client, {
      schema: options.schema, effectiveVersion: options.effectiveVersion, version, rollbackPinEventNo: options.rollbackPinEventNo,
    }) : 0;
    const eligible = pinnedMs === null ? [] : matching.filter(row => row.releasedAt >= pinnedMs);
    if (eligible.length === 0) continue;
    let selection: Awaited<ReturnType<typeof readCatalogVersionSelection>>;
    try {
      selection = await readCatalogVersionSelection({ client, schema: options.schema,
        trustedKeys: options.trustedKeys, version, nowMs: options.nowMs });
    } catch (error) {
      if (error instanceof CatalogStoreError) continue;
      throw error;
    }
    if (!selection.active || selection.verified === null || selection.registrySha256 === null) continue;
    const { manifest, digest } = selection.verified;
    const view = deriveOriginCatalogView({ manifestVersion: version, manifestDigest: digest,
      registrySha256: selection.registrySha256, manifest });
    const activatedAt = Date.parse(manifest.activateAt);
    for (const row of eligible) {
      if (row.releasedAt >= activatedAt && (!row.payload.apiEquivalentSpend
        || isHistoricalPublishedDailyPayload(row.payload, view.pricing))) result.set(row.day, view);
    }
  }
  return result;
}
