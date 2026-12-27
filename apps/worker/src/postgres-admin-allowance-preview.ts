import {
  ADMIN_MODEL_CONFIG, ADMIN_MODEL_HISTORY_CATALOG_VERSION,
  NOVEMBER17_ADMIN_MODEL_CONFIG, NOVEMBER17_ADMIN_MODEL_HISTORY_CATALOG_VERSION,
  OCTOBER26_ADMIN_MODEL_CONFIG, OCTOBER26_ADMIN_MODEL_HISTORY_CATALOG_VERSION,
  SEPTEMBER29_ADMIN_MODEL_CONFIG, SEPTEMBER29_ADMIN_MODEL_HISTORY_CATALOG_VERSION,
} from "@app-usagemonitor/telemetry-contract";
/**
 * GET /api/v1/admin/community/allowance-preview over analytics_v2 (GCP,
 * C-ADMIN).
 *
 * d43c8f92 handleAdminCommunityAllowancePreview in typed storage mode serves
 * readPublishedStorageCommunityAdminPreview: the stored canonical preview
 * payload, JSON-parsed, when it is within PREVIEW_CACHE_JSON_LIMIT_BYTES and
 * passes validCachedAdminCommunityAllowancePreview at the request time; else
 * null, which the route answers 503 ADMIN_ALLOWANCE_STORAGE_UNAVAILABLE.
 *
 * On GCP the analytics-refresh job writes that same preview (built by the
 * current authored cross-owner buildAdminCommunityAllowancePreview) to the
 * analytics_v2_preview singleton, or NULL when a run could not build one.
 * This reader applies the same acceptance as the public community-daily
 * route's preview read (src/analytics-v2/community-daily-route.ts): canonical
 * JSON within the byte limit, the exact current (v0.5), retained Pro 10x (v0.4)
 * or frozen legacy (v0.3) validator at nowMs, and
 * the payload returned in canonical key order (production stores and serves
 * canonicalJson(preview); jsonb does not keep key order).
 *
 * Not ported: production's per-row authority, containment and freshness
 * columns. analytics-refresh writes every analytics_v2 family in one
 * transaction and the append-only decision has no withdrawals, the same
 * basis the public route documents.
 *
 * A read failure is 503 BACKEND_STORAGE_UNAVAILABLE; an absent, NULL,
 * oversized, unparseable or invalid preview is null (never a stale or
 * partial preview, never zeros).
 */
import { canonicalJson } from "./canonical-json";
import { ApiError } from "./errors";
import {
  quotePostgresIdentifier,
  withPostgresRead,
  type PostgresPool,
} from "./postgres-client";
import { validReadableAdminCommunityAllowancePreview } from "./analytics-v2/allowance-projection";
import {
  COMPILED_ORIGIN_CATALOG_SNAPSHOT,
  previewAdmission,
  type OriginCatalogSnapshot,
} from "./analytics-v2/origin-catalog";
// Not re-exported by the vendor facade; the same vendored module the
// validator and the public route read it from.
import { PREVIEW_CACHE_JSON_LIMIT_BYTES } from "./admin-community-allowance";
import type { BoundAllowanceCatalog } from "./admin-community-allowance";

const READ_TIMEOUT_MILLISECONDS = 5_000;

function storageUnavailable(): never {
  throw new ApiError(503, "BACKEND_STORAGE_UNAVAILABLE");
}

function previewSql(schema: string): string {
  return `SELECT CASE WHEN octet_length(preview::text) <= ${2 * PREVIEW_CACHE_JSON_LIMIT_BYTES}
    THEN preview::text ELSE NULL END AS preview_text, manifest_version::text AS manifest_version
  FROM ${quotePostgresIdentifier(schema)}."analytics_v2_preview"
 WHERE id = 1`;
}

/** Read the stored preview text: a string, or null when absent or NULL. */
async function readPreviewText(pool: PostgresPool, schema: string): Promise<{ text: string; stamp: number } | null> {
  let sql: string;
  try {
    sql = previewSql(schema);
  } catch {
    return storageUnavailable();
  }
  try {
    return await withPostgresRead(pool, async (client) => {
      const result = await client.query<{ preview_text: unknown; manifest_version: unknown }>(sql);
      if (!Array.isArray(result?.rows) || result.rows.length > 1) throw new Error("preview shape");
      const text = result.rows[0]?.preview_text ?? null;
      if (text !== null && typeof text !== "string") throw new Error("preview shape");
      if (text === null) return null;
      const stamp = result.rows[0]?.manifest_version;
      if (typeof stamp !== "string" || !/^[1-9][0-9]*$/u.test(stamp)
          || !Number.isSafeInteger(Number(stamp))) throw new Error("preview stamp");
      return { text, stamp: Number(stamp) };
    }, {
      operation: "admin_allowance_preview.read",
      statementTimeoutMilliseconds: READ_TIMEOUT_MILLISECONDS,
      lockTimeoutMilliseconds: READ_TIMEOUT_MILLISECONDS,
    });
  } catch {
    return storageUnavailable();
  }
}

/**
 * The served preview for nowMs, or null when there is none to serve. The
 * returned object is a fresh parse of the canonical payload.
 */
export async function readPostgresAdminAllowancePreview(
  pool: PostgresPool,
  schema: string,
  nowMs: number,
  catalog: OriginCatalogSnapshot = COMPILED_ORIGIN_CATALOG_SNAPSHOT,
  options: { readonly includeCatalogBinding?: boolean } = {},
): Promise<Record<string, unknown> | null> {
  if (pool === null || typeof pool !== "object" || typeof pool.connect !== "function"
      || !Number.isSafeInteger(nowMs) || nowMs < 0) {
    return storageUnavailable();
  }
  const row = await readPreviewText(pool, schema);
  if (row === null) return null;
  const admission = previewAdmission(catalog, row.stamp);
  if (!admission.ok) return null;
  let preview: unknown;
  try {
    preview = JSON.parse(row.text);
  } catch {
    return null;
  }
  if (preview === null || typeof preview !== "object" || Array.isArray(preview)) return null;
  const generatedAt = (preview as Record<string, unknown>).generatedAt;
  if (typeof generatedAt !== "string") return null;
  const payloadJson = canonicalJson(preview);
  if (new TextEncoder().encode(payloadJson).byteLength > PREVIEW_CACHE_JSON_LIMIT_BYTES) return null;
  const served: unknown = JSON.parse(payloadJson);
  if (!validReadableAdminCommunityAllowancePreview(served, generatedAt, nowMs, admission.catalog)) return null;
  const result = JSON.parse(payloadJson) as Record<string, unknown>;
  if (!options.includeCatalogBinding) return result;
  if (admission.catalog !== undefined) return bindAdminAllowancePreviewForBrowser(result, admission.catalog);
  // An unbound stamp uses the compiled catalog. Only attach its roster when
  // the stored model metadata is an exact match; older compatible previews
  // continue to use the frozen browser reader.
  return bindAdminAllowancePreviewForBrowser(result, {
    version: ADMIN_MODEL_HISTORY_CATALOG_VERSION, models: ADMIN_MODEL_CONFIG,
  }) ?? result;
}

/**
 * Attach the origin's verified catalog inputs to the browser response. The
 * stored preview remains unchanged. Only the snapshot admitted by the reader
 * can supply this binding; retained schemas keep their original contract.
 */
function bindAdminAllowancePreviewForBrowser(
  preview: Record<string, unknown>, catalog: BoundAllowanceCatalog,
): Record<string, unknown> | null {
  if (preview.schemaVersion !== "admin-community-allowance-preview-v0.5") return preview;
  const models = preview.models;
  if (models === null || typeof models !== "object" || Array.isArray(models)) return null;
  const { modelConfig: config, days } = models as Record<string, unknown>;
  if (!Array.isArray(config) || !Array.isArray(days) || config.length !== catalog.models.length
      || !catalog.models.every((expected, index) => {
        const actual: unknown = config[index];
        return actual !== null && typeof actual === "object" && !Array.isArray(actual)
          && Object.entries(expected).every(([key, value]) =>
            (actual as Record<string, unknown>)[key] === value);
      })) return null;

  // A browser may predate these retained catalogs. Carry only the exact frozen
  // rosters referenced by the already validated preview; never infer coverage
  // from a tuple or from the length of the current roster.
  const frozen = new Map<string, BoundAllowanceCatalog["models"]>([
    [ADMIN_MODEL_HISTORY_CATALOG_VERSION, ADMIN_MODEL_CONFIG],
    [NOVEMBER17_ADMIN_MODEL_HISTORY_CATALOG_VERSION, NOVEMBER17_ADMIN_MODEL_CONFIG],
    [OCTOBER26_ADMIN_MODEL_HISTORY_CATALOG_VERSION, OCTOBER26_ADMIN_MODEL_CONFIG],
    [SEPTEMBER29_ADMIN_MODEL_HISTORY_CATALOG_VERSION, SEPTEMBER29_ADMIN_MODEL_CONFIG],
    ["reviewed-model-catalog-2026-09-23.1", SEPTEMBER29_ADMIN_MODEL_CONFIG.slice(0, 42)],
  ]);
  const history = new Map<string, BoundAllowanceCatalog["models"]>();
  for (const day of days) {
    const version: unknown = day?.catalogVersion;
    if (version === catalog.version) continue;
    if (typeof version !== "string") return null;
    const roster = frozen.get(version);
    if (roster === undefined) return null;
    history.set(version, roster);
  }
  return { ...preview, catalogBinding: {
    schemaVersion: "admin-allowance-catalog-binding-v0.1",
    catalogVersion: catalog.version,
    models: catalog.models,
    historicalCatalogs: [...history].map(([catalogVersion, models]) => ({ catalogVersion, models })),
  } };
}
