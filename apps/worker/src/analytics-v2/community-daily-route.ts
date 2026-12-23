/**
 * GET /api/v1/community/daily over the analytics_v2 tables (GCP fast path, A-4).
 *
 * An origin route module (IN-1 seam) that replaces the built-in PostgreSQL
 * test reader and reproduces the production Worker's handleCommunityDaily at
 * d43c8f92 (apps/worker/src/index.ts:3972-4110) in typed-storage mode, where
 * the daily read carries no allowance publication state:
 *
 * - GET only; only `from` and `to` are accepted, each a real calendar day in
 *   YYYY-MM-DD, spanning 1..366 days, else 400 BODY_INVALID;
 * - the publication collection control is asserted first through the AA-0
 *   PostgreSQL reader (503 PUBLICATION_DISABLED, or
 *   COLLECTION_CONTROL_UNAVAILABLE when the controls cannot be read), then
 *   the optional injected public-read limiter (d43c8f92 index.ts:3979, before
 *   the parameters are validated);
 * - published days come from analytics_v2_published_daily in one REPEATABLE
 *   READ READ ONLY snapshot; any failure of that read, a payload whose content
 *   digest differs from payload_sha256, or revision fields (aggregateId,
 *   revision, releasedAt, day) that disagree with the row, is 503
 *   BACKEND_STORAGE_UNAVAILABLE;
 * - each payload is served in production's canonical key order with
 *   capacityByPlanType removed, apiEquivalentSpend removed unless it is
 *   current-price evidence matching totals.usageEvents or the exact kernel-10
 *   historical publication contract described below, and allowance always
 *   removed (typed storage never has a current daily allowance publication);
 * - allowanceBreakdowns projects the stored preview under its declared basis:
 *   current v0.5 as community-allowance-breakdowns-v1.5 (the B' Pro
 *   20x-equivalent four-plan normalization: Pro 20x x1, Pro 5x x4, Pro Max
 *   25x x0.8, Plus x20), retained v0.4 as v1.4 (the frozen four-plan 10x
 *   normalization) and legacy v0.3 as v1.3 (the frozen three-plan 20x
 *   arithmetic), each with the same closed catalog model-metadata block.
 *   Historical values are never relabelled as a new basis.
 *   allowanceReadState is
 *   `temporarily_unavailable`
 *   whenever the preview is absent, unreadable, oversized or fails the
 *   declared-version cache validation, and allowanceState is `ready` exactly when the
 *   projection yields at least one closed published day;
 * - cacheRetention is composed at request time from analytics_v2_cache_bands
 *   (cache-windows-sql.ts), omitted when no window has evidence or the read
 *   fails, and withheld unless it is the full 4-window x 10-band shape;
 * - Cache-Control is `public, max-age=300`, or `no-store` when the allowance
 *   read is temporarily unavailable, when the catalog binding is degraded
 *   (compiled_fault or stale), or when a stored stamp is newer than the
 *   binding's snapshot; every error is production's envelope with `no-store`.
 *
 * Catalog binding (S-ORIGIN Phase A, origin-catalog.ts). One snapshot of the
 * pinned catalog is taken per request (the static compiled snapshot when no
 * binding is composed, which is exactly the behaviour above):
 * - spend is current only when its own registry is the pinned catalog's
 *   (strict, registry-keyed; the row's manifest stamp plays no part), and a
 *   completed equivalence is accepted only against the snapshot's identity:
 *   one serving-equivalence read per head batch for the bundled kernel and
 *   the snapshot's registry and method, under any manifest version of that
 *   kernel (S-ORIGIN Phase K, reprice-read.ts). Historical publication
 *   continuity for the reviewed 37 → 39 transition is checked separately
 *   under the original signed catalog and writer;
 * - the stored preview is served only under the stamp it was computed with
 *   (or as a stamp-1 preview under a compiled-equivalent pin), and the v1.5
 *   and v1.4 breakdowns name the pinned manifest's public roster (the
 *   compiled current roster otherwise; drift in that roster withholds the
 *   breakdowns, never the days, as the legacy handler does since d4bf32371);
 *   the v1.3 block stays the frozen catalog-baseline roster;
 * - a daily cell is public only when both its provider and its model are
 *   catalogued (compiled or pinned) or a sentinel, and cache retention ranks
 *   catalogued models only; a removed name sets the existing truncation flag.
 *
 * Interim frozen public read (OD-10, interim-public-read.ts). With no
 * published day anywhere in analytics_v2_published_daily and one frozen
 * Cloudflare export loaded in community_daily_frozen_export, the route serves
 * that export, validated again on every read and projected onto the requested
 * range, with its evidence date in response headers (the body stays inside the
 * closed contract). The first published day, of any date, ends it for good:
 * published days are never deleted, and the check shares the snapshot that
 * reads the requested days. With neither a publication nor a frozen export
 * the route answers exactly as above, and a frozen export that fails its
 * digest or the contract is 503, never an empty answer. A schema without the
 * frozen table (before its migration) is the same as no export. The frozen
 * body is Cloudflare's, served verbatim: its breakdowns keep the version the
 * export carried (v1.0 to v1.2) and are never wrapped as v1.3.
 *
 * Not ported, and why: the PUBLIC_ANALYTICS environment switch (mounting this
 * module is the GCP switch; the edge answers it), the public read limiter's
 * binding (injected by the composition root as assertPublicReadAllowed: the
 * Worker helper over a PostgreSQL limiter, or the edge's replayed outcome),
 * and production's per-row authority and containment fences plus preview
 * freshness columns (analytics-refresh writes every analytics_v2 family in one
 * transaction, and there are no withdrawals under the append-only decision).
 *
 * The clock defaults to Date.now. An injected clock is a test seam only: it is
 * accepted when the composition root reports the loopback `fastpath-test`
 * origin mode, and construction throws in every other mode.
 *
 * This module never logs, and its responses carry aggregates only.
 * Historical spend continuity preserves the published v0.5 amount, registry,
 * date and revision. Its manifest-1 kernel-10 head must reference a completed
 * matching run and the bundled exact kernel identity. The run's exclusion
 * digest must match the validated current exclusions in this same snapshot.
 * Unknown or unavailable proof withholds the old block; it never makes it
 * current pricing or changes the stored publication or membership.
 */
import { canonicalJson } from "../canonical-json";
import { sha256Hex } from "../crypto";
import { ApiError, errorResponse, jsonResponse } from "../errors";
import {
  quotePostgresIdentifier,
  withPostgresRead,
  type PostgresClient,
  type PostgresPool,
} from "../postgres-client";
import { assertPostgresCollectionControlFromPool } from "../postgres-collection-controls";
import {
  CACHE_RETENTION_METHOD,
  CACHE_RETENTION_PUBLIC_SCHEMA_VERSION,
  CACHE_RETENTION_WINDOWS,
  type PublicAllowanceBreakdownsCacheRow,
  type PublicCacheRetentionSeries,
} from "../../vendor/analytics-d43c8f92/entry";
import { PREVIEW_CACHE_JSON_LIMIT_BYTES } from "../admin-community-allowance";
import {
  ANALYTICS_V2_CACHE_RETENTION_BAND_IDS,
  composeAnalyticsV2CacheRetentionSeries,
  readAnalyticsV2CacheWindowRows,
  type AnalyticsV2CacheWindowRows,
} from "./cache-windows-sql";
import { compiledBaselineCatalogManifest } from "../postgres-catalog-store";
import { ANALYTICS_V2_SINGLETON_ID, ANALYTICS_V2_TABLES, type OriginRouteModule } from "./contract";
import { analyticsV2BaselineRunStamp, analyticsV2BundledKernelIdentity,
  analyticsV2KernelRegistry, resolveAnalyticsV2Kernel, type AnalyticsV2RunStamp } from "./kernel";
import { analyticsV2RepriceTarget, readAnalyticsV2RepriceMetadata, readAnalyticsV2ServingEquivalences, validAnalyticsV2RepriceStoredReceipt } from "./reprice-read";
import { ANALYTICS_V2_REPRICE_LIMITS, ANALYTICS_V2_REPRICE_TABLES } from "./reprice";
import { readAnalyticsV2ExclusionsFromClient } from "./owners";
import {
  isHistoricalPublishedDailyPayload, isHistoricalPublishedSpend, isKernel10PublishedDailyPayload, isKernel28PublishedDailyPayload,
  KERNEL28_SPEND_IDENTITY, type HistoricalSpendIdentity,
} from "./published-spend-compatibility";
import {
  INTERIM_PUBLIC_READ_ROW_ID,
  INTERIM_PUBLIC_READ_TABLE,
  interimPublicReadHeaders,
  projectInterimPublicRead,
  verifyInterimPublicReadRow,
} from "./interim-public-read";
import {
  buildPublicModelMetadata,
  type PublicModelMetadataEntry,
} from "./public-allowance-breakdowns-v13";
import { projectPublicAllowanceGraphForGcp, validReadableAdminCommunityAllowancePreview } from "./allowance-projection";
import { withCurrentPublicModelMetadata } from "./public-model-metadata-current";
import {
  COMPILED_ORIGIN_CATALOG_SNAPSHOT,
  isCurrentSpendFor,
  originServedNoStore,
  originUnseenStamp,
  previewAdmission,
  sameSpendIdentity,
  type OriginCatalogSnapshot,
  type OriginCatalogView,
  type OriginCatalogPricing,
  type OriginPublicNames,
  type SpendIdentity,
} from "./origin-catalog";
import { readPriorPreviewCatalog, readPriorPublishedCatalogPricing } from "./origin-published-catalog-pricing";
import { readRetainedCatalogPricing } from "./origin-retained-catalog-pricing";
import { catalogTrustedKeys, CATALOG_KEY_CHANNELS, type CatalogKeyChannel } from "../catalog-manifest-keys";
import { originCellIsPublic } from "./origin-catalog-rules";
import { ANALYTICS_V2_CATALOG_RECOMPUTE_LIMIT, readAnalyticsV2CatalogPublicDisclosures,
  type AnalyticsV2CatalogPublicDisclosure } from "./catalog-recompute-store";

export const ANALYTICS_V2_COMMUNITY_DAILY_PATH = "/api/v1/community/daily" as const;
export const ANALYTICS_V2_COMMUNITY_DAILY_SCHEMA_VERSION = "community-daily-read-v1.0" as const;
export const ANALYTICS_V2_COMMUNITY_DAILY_MAX_RANGE_DAYS = 366;
export const ANALYTICS_V2_COMMUNITY_DAILY_PUBLIC_CACHE_CONTROL = "public, max-age=300" as const;

/**
 * Origin modes (POSTGRES_TEST_HTTP_MODE as the composition root parsed it) in
 * which an injected clock is accepted: the local loopback fast-path test
 * origin only. The deployed IAM test service and production use Date.now.
 */
export const ANALYTICS_V2_TEST_CLOCK_ORIGIN_MODES: readonly string[] = Object.freeze(["fastpath-test"]);

/**
 * Payload fields analytics-refresh assigns at publication (A-3 store.ts):
 * payload_sha256 digests the canonical payload without them, and each must
 * agree with its row (aggregateId is community-daily:<day>:r<revision>).
 */
export const ANALYTICS_V2_DAILY_REVISION_FIELDS: readonly string[] = Object.freeze([
  "aggregateId",
  "revision",
  "releasedAt",
]);

const DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/u;
/** The root request context's id form (cloud-run/postgres-request-context.mjs). */
const ROOT_REQUEST_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const SHA256_PATTERN = /^[0-9a-f]{64}$/u;
const DECIMAL_REVISION = /^[1-9][0-9]{0,15}$/u;
const DAY_MS = 24 * 60 * 60 * 1000;
const READ_TIMEOUT_MILLISECONDS = 5_000;
const OPTION_KEYS: ReadonlySet<string> = new Set([
  "pool", "schema", "clock", "originMode", "assertPublicReadAllowed", "catalogBinding", "catalogKeyChannel",
]);
const CATALOG_STATUSES: ReadonlySet<string> = new Set(["compiled", "bound", "compiled_fault"]);

/** The route's view of the origin catalog binding (origin-catalog-binding.ts). */
export interface AnalyticsV2CommunityDailyCatalogBinding {
  snapshot(): OriginCatalogSnapshot;
  requestRefresh(): void;
}

export interface AnalyticsV2CommunityDailyRouteOptions {
  readonly pool: PostgresPool;
  /** The primary runtime schema holding analytics_v2_* and collection_controls. */
  readonly schema: string;
  /** Test seam; accepted only in ANALYTICS_V2_TEST_CLOCK_ORIGIN_MODES. */
  readonly clock?: () => number;
  /** The origin's POSTGRES_TEST_HTTP_MODE, or null/undefined outside test hosting. */
  readonly originMode?: string | null;
  /**
   * The Worker's public-read limiter for this request (admission.ts
   * assertPublicAggregateReadAllowed over the composition's binding). Its
   * ApiError (429 or 503 with retry-after) is the route's answer. Absent, the
   * route reads exactly as before.
   */
  readonly assertPublicReadAllowed?: (request: Request) => Promise<void>;
  /**
   * The origin's catalog binding. Absent, every request reads under the
   * static compiled snapshot, which is the pre-binding behaviour exactly
   * (fast-path, IAM test and test compositions).
   */
  readonly catalogBinding?: AnalyticsV2CommunityDailyCatalogBinding;
  /** The host's pinned signing-key channel, used to reverify prior published heads. */
  readonly catalogKeyChannel?: CatalogKeyChannel;
}

/** The IN-1 route-module shape; the composition root wraps it with defineOriginRouteModule(). */
export interface AnalyticsV2CommunityDailyRoute extends OriginRouteModule {
  readonly method: "GET";
  readonly pathname: typeof ANALYTICS_V2_COMMUNITY_DAILY_PATH;
  readonly overridesBuiltIn: true;
}

interface StoredDailyRow {
  readonly day: unknown;
  readonly revision: unknown;
  readonly released_at: unknown;
  readonly payload_text: unknown;
  readonly payload_sha256: unknown;
  readonly manifest_version: unknown;
}

interface StoredPreview { readonly text: string | null; readonly manifestVersion: number; }

type SpendProofHead = { readonly day: string; readonly revision: number; readonly payloadSha256: string };
type SpendProofTarget = ReturnType<typeof analyticsV2RepriceTarget>;

interface StoredRead {
  readonly priorPreviewCatalog: OriginCatalogView | null;
  readonly rows: readonly StoredDailyRow[];
  readonly historicalSpendDays: ReadonlySet<string>;
  readonly spendEquivalences: ReadonlyMap<string, HistoricalSpendIdentity>;
  readonly retainedCatalogPricing: ReadonlyMap<string, HistoricalSpendIdentity>;
  readonly priorCatalogPricing: ReadonlyMap<string, OriginCatalogView>;
  /** The preview's jsonb text, null when absent, or undefined when its read failed. */
  readonly preview: StoredPreview | null | undefined;
  /** The cache windows, or null when their read failed. */
  readonly cacheWindows: readonly AnalyticsV2CacheWindowRows[] | null;
  readonly catalogDisclosures: readonly AnalyticsV2CatalogPublicDisclosure[];
  /**
   * The frozen export's stored row, only when no day is published anywhere
   * and the export exists; null in every other state.
   */
  readonly interim: unknown;
}

// The compiled baseline has no signed document or publication timestamp.
// Keep that identity distinct from signed descriptors on the public wire.
const COMPILED_PUBLICATION = Object.freeze({
  pricing: Object.freeze({ manifestVersion: 1 as const, ...COMPILED_ORIGIN_CATALOG_SNAPSHOT.spendIdentity }),
  publicNames: COMPILED_ORIGIN_CATALOG_SNAPSHOT.publicNames,
});
type PublishedPricing = OriginCatalogPricing | typeof COMPILED_PUBLICATION.pricing;

/** A served day: exactly these keys reach the response. */
interface PublishedDay {
  readonly day: string;
  readonly revision: number;
  readonly releasedAt: string;
  payload: unknown;
}

/** A verified day and its stored manifest stamp for provenance and freshness checks. */
interface VerifiedDay {
  readonly day: PublishedDay;
  readonly manifestVersion: number;
}

function configurationError(code: string): never {
  throw new Error(code);
}

function bodyInvalid(): never {
  throw new ApiError(400, "BODY_INVALID");
}

function storageUnavailable(): never {
  throw new ApiError(503, "BACKEND_STORAGE_UNAVAILABLE");
}

/** Byte-for-byte production communityDailyRangeDay. */
function rangeDay(value: string | null): string {
  if (value === null || !DAY_PATTERN.test(value)) bodyInvalid();
  const epoch = Date.parse(`${value}T00:00:00.000Z`);
  // The round-trip comparison rejects calendar-impossible dates such as
  // 2026-02-31 that Date.parse silently normalizes.
  if (!Number.isFinite(epoch) || new Date(epoch).toISOString().slice(0, 10) !== value) {
    bodyInvalid();
  }
  return value;
}

function noStore(response: Response): Response {
  const headers = new Headers(response.headers);
  headers.set("cache-control", "no-store");
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function table(schema: string, name: string): string {
  return `${quotePostgresIdentifier(schema)}.${quotePostgresIdentifier(name)}`;
}

/** A public read validates saved metadata for completed proofs without loading their inputs. */
async function readDailySpendEquivalences(client: PostgresClient, schema: string, stamp: AnalyticsV2RunStamp,
  target: SpendProofTarget, heads: readonly SpendProofHead[]): Promise<ReadonlyMap<string, HistoricalSpendIdentity>> {
  const output = new Map<string, HistoricalSpendIdentity>();
  const { rows: proofs } = await client.query<{
    day: string; revision: number; payload_sha256: string; source_sha256: string;
    exclusions_sha256: string; receipt: unknown; plan_sha256: string;
  }>(`SELECT e.day::text,e.revision,e.payload_sha256::text,e.source_sha256::text,
    e.exclusions_sha256::text,r.receipt,r.plan_sha256::text
    FROM ${table(schema, ANALYTICS_V2_REPRICE_TABLES.equivalences)} e
    JOIN ${table(schema, ANALYTICS_V2_REPRICE_TABLES.runs)} r ON r.run_id=e.run_id
    WHERE e.day=ANY($1::date[]) AND e.kernel_id=$2 AND e.manifest_version=$3
      AND e.registry_sha256=$4 AND e.pricing_method_version=$5
      AND r.kernel_id=e.kernel_id AND r.manifest_version=e.manifest_version
      AND r.registry_sha256=e.registry_sha256 AND r.pricing_method_version=e.pricing_method_version
      AND r.receipt ->> 'status'='complete' ORDER BY e.day,e.revision LIMIT 1001`,
  [heads.map((h) => h.day), target.kernelId, target.manifestVersion, target.registrySha256, target.pricingMethodVersion]);
  if (proofs.length > 1000) return output;
  const validProofs = proofs.filter((proof) => validAnalyticsV2RepriceStoredReceipt(proof.receipt, proof.plan_sha256)
    && (proof.receipt as { counts: { equivalent: number } }).counts.equivalent > 0);
  const matchesHead = (row: Readonly<Record<string, unknown>>, head: SpendProofHead) =>
    row.day === head.day && row.payload_sha256 === head.payloadSha256
      && (row.revision === head.revision || row.revision === String(head.revision));
  const candidates = heads.filter((head) => validProofs.some((proof) => matchesHead(proof, head)));
  if (candidates.length === 0) return output;

  const days = candidates.map((head) => head.day).sort();
  const limits = ANALYTICS_V2_REPRICE_LIMITS;
  const metadata = await readAnalyticsV2RepriceMetadata(client, {
    schema, stamp, headDays: days,
    bounds: { fromDay: days[0]!, throughDay: days.at(-1)!, maxDays: limits.days,
      maxMembers: limits.members, maxInputBytes: limits.inputBytes },
  });
  if (metadata.caps.heads || metadata.caps.members) return output;

  // Planning caps are cumulative because execution loads all selected inputs.
  // For the public reader, complete bounded metadata is sufficient to check
  // the same three limits independently for each previously proved day.
  const sizes = new Map<string, { inputBytes: number; valuesBytes: number; events: number }>();
  if (metadata.caps.inputBytes) {
    for (const row of metadata.memberRows) {
      const day = String(row.day);
      const size = sizes.get(day) ?? { inputBytes: 0, valuesBytes: 0, events: 0 };
      // The shared metadata reader validates non-null lengths and event counts.
      size.inputBytes += Number(row.input_bytes ?? 0);
      size.valuesBytes += Number(row.values_bytes ?? 0);
      size.events += Number(row.input_events ?? 0);
      sizes.set(day, size);
    }
  }
  for (const head of candidates) {
    const size = sizes.get(head.day);
    if (size && (size.inputBytes > limits.inputBytes || size.valuesBytes > limits.inputBytes || size.events > limits.events)) {
      continue;
    }
    if (metadata.headRows.some((stored) => matchesHead(stored, head))
      && validProofs.some((proof) => matchesHead(proof, head)
        && proof.source_sha256 === metadata.sourceSha256.get(head.day)
        && proof.exclusions_sha256 === metadata.exclusionsSha256)) {
      output.set(head.day, { registrySha256: target.registrySha256, pricingMethodVersion: target.pricingMethodVersion });
    }
  }
  return output;
}

async function readHistoricalSpendDays(
  client: PostgresClient, schema: string, daily: readonly StoredDailyRow[],
): Promise<ReadonlySet<string>> {
  const matchingDays = new Map<number, string[]>();
  for (const row of daily) {
    if (typeof row.day !== "string" || typeof row.payload_text !== "string") continue;
    let payload: unknown;
    try { payload = JSON.parse(row.payload_text); } catch { continue; }
    const kernelId = isKernel10PublishedDailyPayload(payload) ? 10
      : isKernel28PublishedDailyPayload(payload) ? 28 : null;
    if (kernelId === null) continue;
    const days = matchingDays.get(kernelId) ?? [];
    days.push(row.day);
    matchingDays.set(kernelId, days);
  }
  const output = new Set<string>();
  if (matchingDays.size === 0) return output;
  const exclusions = await readAnalyticsV2ExclusionsFromClient(client, schema);
  const registry = analyticsV2KernelRegistry();
  for (const [kernelId, days] of matchingDays) {
    const kernel = registry[kernelId - 1];
    if (!kernel || kernel.kernelId !== kernelId
      || (kernelId === 28 && kernel.priceRegistrySha256 !== KERNEL28_SPEND_IDENTITY.registrySha256)) continue;
    const heads = await client.query<{ day: string; exclusions_sha256: unknown }>(
      `SELECT to_char(p.day, 'YYYY-MM-DD') AS day, r.exclusions_sha256::text AS exclusions_sha256
         FROM ${table(schema, ANALYTICS_V2_TABLES.publishedDaily)} p
         JOIN ${table(schema, ANALYTICS_V2_TABLES.runs)} r ON r.run_id = p.run_id
         JOIN ${table(schema, ANALYTICS_V2_TABLES.kernels)} k ON k.kernel_id = p.kernel_id
        WHERE p.day = ANY($1::date[]) AND p.kernel_id = $2 AND p.manifest_version = 1
          AND r.state = 'complete' AND r.kernel_id = p.kernel_id AND r.manifest_version = p.manifest_version
          AND k.production_commit = $3 AND k.vendor_manifest_sha256 = $4
          AND k.compute_closure_sha256 = $5 AND k.price_registry_sha256 = $6
          AND k.price_registry_version = $7 AND k.method_version = $8
        ORDER BY p.day LIMIT $9`,
      [days, kernelId, kernel.productionCommit, kernel.vendorManifestSha256, kernel.computeClosureSha256,
        kernel.priceRegistrySha256, kernel.priceRegistryVersion, kernel.methodVersion,
        ANALYTICS_V2_COMMUNITY_DAILY_MAX_RANGE_DAYS + 1]);
    if (heads.rows.length > ANALYTICS_V2_COMMUNITY_DAILY_MAX_RANGE_DAYS) throw new Error("historical spend shape");
    for (const row of heads.rows) {
      if (row.exclusions_sha256 === exclusions.sha256) output.add(row.day);
    }
  }
  return output;
}

// `day` and `released_at` are cast so the statement serves the same strings
// whether the columns are date/timestamptz or ISO text; jsonb is read as text
// and canonicalized here rather than trusting the driver's type parsers.
function dailySql(schema: string): string {
  return `SELECT to_char(p.day::date, 'YYYY-MM-DD') AS day,
       p.revision::text AS revision,
       to_char(p.released_at::timestamptz AT TIME ZONE 'UTC',
         'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS released_at,
       p.payload::text AS payload_text,
       p.payload_sha256::text AS payload_sha256,
       p.manifest_version::text AS manifest_version
  FROM ${table(schema, ANALYTICS_V2_TABLES.publishedDaily)} p
 WHERE p.day::date BETWEEN $1::date AND $2::date
 ORDER BY p.day::date`;
}

// One statement, one snapshot: whether any day has ever been published (the
// whole table, not the requested range) and whether the frozen table exists.
// to_regclass answers NULL for a missing relation, so a schema that predates
// the frozen table never raises inside the snapshot.
function interimStateSql(schema: string): string {
  return `SELECT EXISTS (SELECT 1 FROM ${table(schema, ANALYTICS_V2_TABLES.publishedDaily)}) AS published,
       to_regclass($1) IS NOT NULL AS frozen_table`;
}

function interimRowSql(schema: string): string {
  return `SELECT f.payload_text::text AS payload_text,
       f.payload_sha256::text AS payload_sha256,
       to_char(f.captured_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS captured_at,
       f.source_commit::text AS source_commit,
       to_char(f.evidence_date, 'YYYY-MM-DD') AS evidence_date
  FROM ${table(schema, INTERIM_PUBLIC_READ_TABLE)} f
 WHERE f.id = ${INTERIM_PUBLIC_READ_ROW_ID}`;
}

/**
 * The frozen export's row when it is the answer: nothing has been published
 * and the export exists. Any malformed result is a failure of the whole read
 * (503), never "no export": an unreadable frozen row must not turn into an
 * empty public answer.
 */
async function readInterim(client: PostgresClient, schema: string): Promise<unknown> {
  const state = await client.query<{ published: unknown; frozen_table: unknown }>(
    interimStateSql(schema),
    [`${quotePostgresIdentifier(schema)}.${quotePostgresIdentifier(INTERIM_PUBLIC_READ_TABLE)}`],
  );
  const row = state?.rows?.length === 1 ? state.rows[0] : undefined;
  if (row === undefined || typeof row.published !== "boolean" || typeof row.frozen_table !== "boolean") {
    storageUnavailable();
  }
  if (row.published || !row.frozen_table) return null;
  const frozen = await client.query<Record<string, unknown>>(interimRowSql(schema));
  if (!Array.isArray(frozen?.rows) || frozen.rows.length > 1) storageUnavailable();
  return frozen.rows[0] ?? null;
}

function previewSql(schema: string): string {
  return `SELECT CASE WHEN octet_length(v.preview::text) <= ${2 * PREVIEW_CACHE_JSON_LIMIT_BYTES}
    THEN v.preview::text ELSE NULL END AS preview_text,
       v.manifest_version::text AS manifest_version
  FROM ${table(schema, ANALYTICS_V2_TABLES.preview)} v
 WHERE v.id = ${ANALYTICS_V2_SINGLETON_ID}`;
}

/**
 * Run one optional read under a savepoint so its failure degrades exactly as
 * production's optional graph and cache reads do, without aborting the
 * snapshot that already holds the required daily rows.
 */
async function optionalRead<T>(
  client: PostgresClient,
  savepoint: string,
  read: () => Promise<T>,
): Promise<T | undefined> {
  await client.query(`SAVEPOINT ${savepoint}`);
  try {
    const value = await read();
    await client.query(`RELEASE SAVEPOINT ${savepoint}`);
    return value;
  } catch {
    // A failure of the rollback itself propagates: the connection is unusable
    // and the whole read is then storage-unavailable.
    await client.query(`ROLLBACK TO SAVEPOINT ${savepoint}`);
    await client.query(`RELEASE SAVEPOINT ${savepoint}`);
    return undefined;
  }
}

async function readStored(
  pool: PostgresPool,
  schema: string,
  from: string,
  to: string,
  nowMs: number,
  spendIdentity: SpendIdentity,
  catalog: OriginCatalogSnapshot,
  catalogKeyChannel?: CatalogKeyChannel,
): Promise<StoredRead> {
  return withPostgresRead(pool, async (client) => {
    const daily = await client.query<StoredDailyRow>(dailySql(schema), [from, to]);
    if (!Array.isArray(daily?.rows)) storageUnavailable();
    // A day in range proves a publication exists; otherwise ask the whole table.
    const interim = daily.rows.length === 0 ? await readInterim(client, schema) : null;
    if (interim !== null) {
      // The frozen answer is the export alone: this line's own preview and
      // cache bands are not mixed into it.
      return { rows: daily.rows, historicalSpendDays: new Set<string>(), spendEquivalences: new Map(),
        retainedCatalogPricing: new Map(),
        priorCatalogPricing: new Map(), priorPreviewCatalog: null, preview: null, cacheWindows: null, catalogDisclosures: [], interim };
    }
    const preview = await optionalRead(client, "analytics_v2_preview_read", async (): Promise<StoredPreview | null> => {
      const result = await client.query<{ preview_text: unknown; manifest_version: unknown }>(previewSql(schema));
      if (!Array.isArray(result?.rows) || result.rows.length > 1) throw new Error("preview shape");
      const row = result.rows[0];
      if (row === undefined) return null;
      const text = row.preview_text ?? null;
      if (text !== null && typeof text !== "string") throw new Error("preview shape");
      // The column is NOT NULL with CHECK >= 1; anything else is an unreadable preview.
      if (typeof row.manifest_version !== "string" || !DECIMAL_REVISION.test(row.manifest_version)
        || !Number.isSafeInteger(Number(row.manifest_version))) throw new Error("preview shape");
      return { text, manifestVersion: Number(row.manifest_version) };
    });
    const rollbackPinEventNo = (catalog.pin?.mode === "pinned" || catalog.pin?.mode === "frozen")
      && catalog.pin.version === catalog.effectiveVersion ? catalog.pinEventNo : null;
    const priorPreviewCatalog = preview && catalogKeyChannel !== undefined && preview.manifestVersion !== catalog.effectiveVersion
      ? await optionalRead(client, "analytics_v2_prior_preview_catalog", () => readPriorPreviewCatalog(client, {
        schema, version: preview.manifestVersion, effectiveVersion: catalog.effectiveVersion,
        generatedAtMs: previewGeneratedAtMs(preview.text), nowMs, trustedKeys: catalogTrustedKeys(catalogKeyChannel),
        rollbackPinEventNo,
      })) : null;
    const cacheWindows = await optionalRead(client, "analytics_v2_cache_read",
      () => readAnalyticsV2CacheWindowRows(client, schema, nowMs));
    const historicalSpendDays = await optionalRead(client, "analytics_v2_historical_spend",
      () => readHistoricalSpendDays(client, schema, daily.rows));
    // A previously published head keeps its original amount while a newer
    // catalog is being replayed. Reverify the exact signed manifest named by
    // each head, with a bounded number of distinct versions per request.
    const priorCatalogPricing = catalogKeyChannel === undefined || (catalog.effectiveVersion < 2 && rollbackPinEventNo === null)
      ? new Map<string, OriginCatalogView>()
      : await optionalRead(client, "analytics_v2_prior_catalogs", () => readPriorPublishedCatalogPricing(client, {
        schema, rows: daily.rows, effectiveVersion: catalog.effectiveVersion, nowMs,
        trustedKeys: catalogTrustedKeys(catalogKeyChannel), rollbackPinEventNo,
      }));
    // Check current proofs first, then retained signed replay and finally
    // kernel 28 repricing. None of these reads can change stored data.
    const proofs = await optionalRead(client, "analytics_v2_spend_equivalence", async () => {
      const output = new Map<string, HistoricalSpendIdentity>();
      const identity = analyticsV2BundledKernelIdentity();
      if (identity === null) return undefined;
      const catalogCoreSha256 = await catalog.catalogCoreSha256;
      const stamp = analyticsV2BaselineRunStamp(resolveAnalyticsV2Kernel(identity), identity.computeSha256 ?? null);
      const target = analyticsV2RepriceTarget(stamp);
      const retainedKernel = analyticsV2KernelRegistry()[27];
      const retainedTarget = target.kernelId > 28 && retainedKernel?.priceRegistrySha256 === KERNEL28_SPEND_IDENTITY.registrySha256
        ? { kernelId: 28, manifestVersion: 1, ...KERNEL28_SPEND_IDENTITY } : null;
      const heads = daily.rows.flatMap(row => {
        if (typeof row.day !== "string" || typeof row.revision !== "string"
          || !DECIMAL_REVISION.test(row.revision) || !Number.isSafeInteger(Number(row.revision))
          || typeof row.payload_sha256 !== "string" || !SHA256_PATTERN.test(row.payload_sha256)
          || typeof row.payload_text !== "string") return [];
        try {
          const payload = JSON.parse(row.payload_text);
          if (!payload || typeof payload !== "object" || Array.isArray(payload)
            || !payload.apiEquivalentSpend || isCurrentSpendFor(payload.apiEquivalentSpend, spendIdentity)) return [];
          return [{ day: row.day, revision: Number(row.revision), payloadSha256: row.payload_sha256 }];
        } catch { return []; }
      });
      for (let start = 0; start < heads.length; start += ANALYTICS_V2_REPRICE_LIMITS.days) {
        const batch = heads.slice(start, start + ANALYTICS_V2_REPRICE_LIMITS.days);
        if (catalog.effectiveVersion >= 2 && typeof catalogCoreSha256 === "string") {
          const boundProof = await readAnalyticsV2ServingEquivalences(client, { schema, kernelId: target.kernelId,
            registrySha256: spendIdentity.registrySha256, pricingMethodVersion: spendIdentity.pricingMethodVersion,
            catalogCoreSha256, heads: batch });
          for (const [day, equivalent] of boundProof) output.set(day, equivalent);
        }
        // Historical proof identities are valid only under the compiled price identity.
        if (!sameSpendIdentity(spendIdentity, COMPILED_ORIGIN_CATALOG_SNAPSHOT.spendIdentity)) continue;
        const remainingBatch = batch.filter(({ day }) => !output.has(day));
        if (remainingBatch.length === 0) continue;
        const proof = await readDailySpendEquivalences(client, schema, stamp, target, remainingBatch);
        for (const [day, equivalent] of proof) output.set(day, equivalent);
      }
      // A missing historical relation cannot discard an independent current proof.
      const retained = target.kernelId === 39 && catalog.effectiveVersion === 3 && heads.length > output.size
        ? await optionalRead(client, "analytics_v2_retained_catalog", () =>
            readRetainedCatalogPricing(client, { schema, reader: stamp.kernel, catalog,
              heads: heads.filter(({ day }) => !output.has(day)) }))
        : undefined;
      // An older head can have both a kernel 28 reprice proof and a later
      // signed replay receipt. Only use the older identity as a last resort.
      if (retainedTarget && sameSpendIdentity(spendIdentity, COMPILED_ORIGIN_CATALOG_SNAPSHOT.spendIdentity)) {
        for (let start = 0; start < heads.length; start += ANALYTICS_V2_REPRICE_LIMITS.days) {
          const remaining = heads.slice(start, start + ANALYTICS_V2_REPRICE_LIMITS.days)
            .filter(({ day }) => !output.has(day) && !retained?.has(day) && !historicalSpendDays?.has(day));
          if (remaining.length === 0) continue;
          const prior = await readDailySpendEquivalences(client, schema, stamp, retainedTarget, remaining);
          for (const [day, equivalent] of prior) output.set(day, equivalent);
        }
      }
      return { current: output, retained };
    });
    // A completed historical correction is disclosed alongside the exact
    // published manifest stamp. Read in bounded batches in this same snapshot.
    const catalogDisclosures: AnalyticsV2CatalogPublicDisclosure[] = [];
    if (catalog.effectiveVersion >= 2 || rollbackPinEventNo !== null) {
      const days = daily.rows.flatMap((row) => typeof row.day === "string" ? [row.day] : []);
      for (let i = 0; i < days.length; i += ANALYTICS_V2_CATALOG_RECOMPUTE_LIMIT) {
        catalogDisclosures.push(...await readAnalyticsV2CatalogPublicDisclosures(client, {
          schema, days: days.slice(i, i + ANALYTICS_V2_CATALOG_RECOMPUTE_LIMIT),
        }));
      }
    }
    return {
      rows: daily.rows,
      catalogDisclosures,
      historicalSpendDays: historicalSpendDays ?? new Set<string>(),
      spendEquivalences: proofs?.current ?? new Map(),
      retainedCatalogPricing: proofs?.retained ?? new Map(),
      priorCatalogPricing: priorCatalogPricing ?? new Map(),
      priorPreviewCatalog: priorPreviewCatalog ?? null,
      preview,
      cacheWindows: cacheWindows ?? null,
      interim: null,
    };
  }, {
    operation: "analytics_v2.community_daily.read",
    statementTimeoutMilliseconds: READ_TIMEOUT_MILLISECONDS,
    lockTimeoutMilliseconds: READ_TIMEOUT_MILLISECONDS,
  });
}

/** Verify one stored row and return it in production's served order and key order, with its stamp. */
async function publishedDay(row: StoredDailyRow, from: string, to: string): Promise<VerifiedDay> {
  if (row === null || typeof row !== "object"
      || typeof row.day !== "string" || !DAY_PATTERN.test(row.day) || row.day < from || row.day > to
      || typeof row.revision !== "string" || !DECIMAL_REVISION.test(row.revision)
      || typeof row.released_at !== "string" || !Number.isFinite(Date.parse(row.released_at))
      || typeof row.payload_text !== "string"
      || typeof row.payload_sha256 !== "string" || !SHA256_PATTERN.test(row.payload_sha256)
      || typeof row.manifest_version !== "string" || !DECIMAL_REVISION.test(row.manifest_version)) {
    storageUnavailable();
  }
  const revision = Number(row.revision);
  const manifestVersion = Number(row.manifest_version);
  if (!Number.isSafeInteger(revision) || !Number.isSafeInteger(manifestVersion)) storageUnavailable();
  let stored: unknown;
  try {
    stored = JSON.parse(row.payload_text);
  } catch {
    storageUnavailable();
  }
  if (stored === null || typeof stored !== "object" || Array.isArray(stored)) storageUnavailable();
  // Production verifies sha256(payload_json) over the whole canonical payload.
  // analytics_v2 digests the content without the store-assigned revision
  // fields, so the same guarantee is the content digest plus those fields
  // agreeing exactly with the row. Anything else is storage corruption, not a
  // client error.
  const fields = stored as Record<string, unknown>;
  const content = Object.fromEntries(Object.entries(fields)
    .filter(([key]) => !ANALYTICS_V2_DAILY_REVISION_FIELDS.includes(key)));
  if (fields.day !== row.day || fields.revision !== revision
      || fields.aggregateId !== `community-daily:${row.day}:r${revision}`
      || fields.releasedAt !== row.released_at
      || await sha256Hex(canonicalJson(content)) !== row.payload_sha256) {
    storageUnavailable();
  }
  let payload: unknown;
  try {
    // Production serves JSON.parse(canonicalJson(payload)): canonical key order.
    payload = JSON.parse(canonicalJson(stored));
  } catch {
    // Published rows are digest-stamped and immutable; production answers an
    // unparseable payload with 500 INTERNAL_ERROR.
    throw new ApiError(500, "INTERNAL_ERROR");
  }
  return { day: { day: row.day, revision, releasedAt: row.released_at, payload }, manifestVersion };
}

/**
 * The stored preview as production's typed-storage graph read returns it: a
 * cache row only when the canonical payload is within the byte limit and
 * passes its own version's cache validation at nowMs, else null.
 */
function previewCacheRow(previewText: string | null | undefined, nowMs: number,
  catalog?: import("../admin-community-allowance").BoundAllowanceCatalog): PublicAllowanceBreakdownsCacheRow | null {
  if (typeof previewText !== "string") return null;
  let preview: unknown;
  try {
    preview = JSON.parse(previewText);
  } catch {
    return null;
  }
  if (preview === null || typeof preview !== "object" || Array.isArray(preview)) return null;
  const generatedAt = (preview as Record<string, unknown>).generatedAt;
  if (typeof generatedAt !== "string") return null;
  const payloadJson = canonicalJson(preview);
  if (new TextEncoder().encode(payloadJson).byteLength > PREVIEW_CACHE_JSON_LIMIT_BYTES) return null;
  if (!validReadableAdminCommunityAllowancePreview(JSON.parse(payloadJson), generatedAt, nowMs, catalog)) return null;
  return { payload_json: payloadJson, generated_at: generatedAt };
}

/**
 * Production's boundary gate on the cache-retention series: the current
 * public schema and method, all four windows, and the whole band vocabulary in
 * every window and every model inside it. Anything else is withheld whole.
 */
export function publishableAnalyticsV2CacheRetentionSeries(
  series: PublicCacheRetentionSeries | null,
): PublicCacheRetentionSeries | null {
  return series !== null
    && series.schemaVersion === CACHE_RETENTION_PUBLIC_SCHEMA_VERSION
    && series.methodVersion === CACHE_RETENTION_METHOD.version
    && series.windows.length === CACHE_RETENTION_WINDOWS.length
    && series.windows.every((window) => window.bands.length === ANALYTICS_V2_CACHE_RETENTION_BAND_IDS.length
      && window.byModel.every((model) => model.bands.length === ANALYTICS_V2_CACHE_RETENTION_BAND_IDS.length))
    ? series : null;
}

function composedCacheRetention(windows: readonly AnalyticsV2CacheWindowRows[] | null,
  publicModels: ReadonlySet<string>): PublicCacheRetentionSeries | null {
  if (windows === null) return null;
  try {
    // Absence is reported as absence, and a row the vendored validation
    // refuses withholds the series, exactly as production's read does.
    return composeAnalyticsV2CacheRetentionSeries(windows, publicModels);
  } catch {
    return null;
  }
}

/** Remove private fields; retain current spend or independently proven historical spend. */
export function analyticsV2PublicDayPayload(day: PublishedDay, historicalSpendDays: ReadonlySet<string>,
  spendEquivalences: ReadonlyMap<string, HistoricalSpendIdentity>, identity: SpendIdentity, publicNames: OriginPublicNames,
  priorCatalogPricing?: PublishedPricing, retainedCatalogPrice?: HistoricalSpendIdentity): void {
  if (typeof day.payload !== "object" || day.payload === null || Array.isArray(day.payload)) return;
  const publicPayload = { ...day.payload as Record<string, unknown> };
  // The old diagnostic shape remains private. Only the separate validated
  // allowanceBreakdowns contract exposes plan/model dollar estimates.
  delete publicPayload.capacityByPlanType;
  let spend = publicPayload.apiEquivalentSpend;
  const totals = publicPayload.totals;
  const usageEvents = totals && typeof totals === "object" && !Array.isArray(totals)
    ? (totals as Record<string, unknown>).usageEvents : undefined;
  let provenHistorical = false;
  const equivalent = spendEquivalences.get(day.day);
  if (equivalent && spend && typeof spend === "object" && !Array.isArray(spend)) {
    const candidate: Record<string, unknown> = { ...spend as Record<string, unknown>, ...equivalent };
    if (isCurrentSpendFor(candidate, identity) && usageEvents === candidate.usageEvents) {
      spend = candidate;
      publicPayload.apiEquivalentSpend = candidate;
    } else if (sameSpendIdentity(identity, COMPILED_ORIGIN_CATALOG_SNAPSHOT.spendIdentity)
      && sameSpendIdentity(equivalent, KERNEL28_SPEND_IDENTITY)
      && isHistoricalPublishedSpend(candidate, usageEvents, equivalent)) {
      publicPayload.apiEquivalentSpend = candidate;
      spend = candidate;
      provenHistorical = true;
    }
  }
  if (!equivalent && retainedCatalogPrice && sameSpendIdentity(retainedCatalogPrice, identity)
      && spend && typeof spend === "object" && !Array.isArray(spend)) {
    const candidate = { ...spend as Record<string, unknown>, ...retainedCatalogPrice };
    if (isHistoricalPublishedSpend(candidate, usageEvents, retainedCatalogPrice)) {
      publicPayload.apiEquivalentSpend = candidate;
      provenHistorical = true;
    }
  }
  if (!provenHistorical && (!isCurrentSpendFor(spend, identity) || usageEvents !== spend.usageEvents)
      && !(historicalSpendDays.has(day.day)
        && (isKernel10PublishedDailyPayload(day.payload) || isKernel28PublishedDailyPayload(day.payload)))
      && !(priorCatalogPricing !== undefined && isHistoricalPublishedDailyPayload(day.payload, priorCatalogPricing))) {
    delete publicPayload.apiEquivalentSpend;
  }
  // Typed storage carries no current daily allowance publication, so the
  // per-day allowance block is never public (production dailyAllowanceReady
  // is false for every storage-mode read).
  delete publicPayload.allowance;
  // F8: a raw name never reaches public JSON before a catalog names it. The
  // stored totals and spend are untouched; a removed cell is declared through
  // the existing truncation flag (assignment keeps the key order).
  const cells = publicPayload.cells;
  if (Array.isArray(cells)) {
    const kept = cells.filter((cell) => originCellIsPublic(cell, publicNames));
    if (kept.length !== cells.length) {
      publicPayload.cells = kept;
      if (Object.hasOwn(publicPayload, "cellsTruncated")) publicPayload.cellsTruncated = true;
    }
  }
  day.payload = publicPayload;
}

/** The stored preview's own generation instant, or null when it has none. */
function previewGeneratedAtMs(text: string | null): number | null {
  if (typeof text !== "string") return null;
  try {
    const generatedAt = (JSON.parse(text) as Record<string, unknown> | null)?.generatedAt;
    const parsed = typeof generatedAt === "string" ? Date.parse(generatedAt) : Number.NaN;
    return Number.isFinite(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * The model-metadata block served with every v1.3 breakdown: the catalog
 * baseline's public roster (manifest_version 1, the compiled d43c8f92
 * projection; owner decision round 7 keeps the compiled registry at cutover),
 * which is exactly the six models the d43c8f92 public page charts and never a
 * model the owner's selected comparison hides. v1.3 serves only retained
 * legacy previews, so this block stays frozen in every catalog binding state
 * (decision record 2026-10-11 origin catalog binding). Current v1.5 and
 * retained v1.4 response metadata is the pinned manifest's public roster, or
 * the compiled current roster, bound separately after the validated
 * projection.
 */
export function analyticsV2PublicModelMetadata(): readonly PublicModelMetadataEntry[] {
  return buildPublicModelMetadata(compiledBaselineCatalogManifest());
}

/**
 * Build the community/daily route module. Throws at construction on an
 * invalid pool or schema, unknown options, an injected clock outside the
 * loopback fast-path test mode, or a catalog baseline that cannot be published
 * as model metadata.
 */
export function createAnalyticsV2CommunityDailyRoute(
  options: AnalyticsV2CommunityDailyRouteOptions,
): AnalyticsV2CommunityDailyRoute {
  if (options === null || typeof options !== "object" || Array.isArray(options)
      || Object.keys(options).some((key) => !OPTION_KEYS.has(key))) {
    configurationError("ANALYTICS_V2_COMMUNITY_DAILY_CONFIGURATION_INVALID");
  }
  const { pool, schema, clock, originMode, assertPublicReadAllowed, catalogBinding, catalogKeyChannel } = options;
  if (pool === null || typeof pool !== "object" || typeof pool.connect !== "function") {
    configurationError("ANALYTICS_V2_COMMUNITY_DAILY_CONFIGURATION_INVALID");
  }
  try {
    quotePostgresIdentifier(schema);
  } catch {
    configurationError("ANALYTICS_V2_COMMUNITY_DAILY_CONFIGURATION_INVALID");
  }
  if (originMode !== undefined && originMode !== null && typeof originMode !== "string") {
    configurationError("ANALYTICS_V2_COMMUNITY_DAILY_CONFIGURATION_INVALID");
  }
  if (assertPublicReadAllowed !== undefined && typeof assertPublicReadAllowed !== "function") {
    configurationError("ANALYTICS_V2_COMMUNITY_DAILY_CONFIGURATION_INVALID");
  }
  if (catalogBinding !== undefined && (catalogBinding === null || typeof catalogBinding !== "object"
      || typeof catalogBinding.snapshot !== "function" || typeof catalogBinding.requestRefresh !== "function")) {
    configurationError("ANALYTICS_V2_COMMUNITY_DAILY_CONFIGURATION_INVALID");
  }
  if (catalogKeyChannel !== undefined && !CATALOG_KEY_CHANNELS.includes(catalogKeyChannel)) {
    configurationError("ANALYTICS_V2_COMMUNITY_DAILY_CONFIGURATION_INVALID");
  }
  let now: () => number = Date.now;
  if (clock !== undefined) {
    if (typeof originMode !== "string" || !ANALYTICS_V2_TEST_CLOCK_ORIGIN_MODES.includes(originMode)) {
      configurationError("ANALYTICS_V2_COMMUNITY_DAILY_TEST_CLOCK_REFUSED");
    }
    if (typeof clock !== "function") {
      configurationError("ANALYTICS_V2_COMMUNITY_DAILY_CONFIGURATION_INVALID");
    }
    now = clock;
  }
  const modelMetadata = analyticsV2PublicModelMetadata();

  /**
   * The frozen export for the requested range, labelled in headers. A row that
   * fails its digest or the contract is storage corruption: 503, as for a
   * corrupt published row.
   */
  async function serveInterim(row: unknown, from: string, to: string): Promise<Response> {
    let verified: Awaited<ReturnType<typeof verifyInterimPublicReadRow>>;
    try {
      verified = await verifyInterimPublicReadRow(row);
    } catch {
      return storageUnavailable();
    }
    const body = projectInterimPublicRead(verified.frozen, from, to);
    return jsonResponse(body, 200, {
      ...interimPublicReadHeaders(verified.record),
      "cache-control": verified.frozen.allowanceReadState === "temporarily_unavailable"
        ? "no-store" : ANALYTICS_V2_COMMUNITY_DAILY_PUBLIC_CACHE_CONTROL,
    });
  }

  async function serve(request: Request): Promise<Response> {
    if (request.method !== "GET") {
      throw new ApiError(405, "METHOD_NOT_ALLOWED", { responseHeaders: { allow: "GET" } });
    }
    await assertPostgresCollectionControlFromPool(pool, schema, "publication");
    // d43c8f92 index.ts:3979: the public-read limiter runs after the
    // publication control and before from/to are validated.
    if (assertPublicReadAllowed !== undefined) await assertPublicReadAllowed(request);
    // One catalog snapshot per request, for every decision below.
    const catalog = catalogBinding === undefined ? COMPILED_ORIGIN_CATALOG_SNAPSHOT : catalogBinding.snapshot();
    if (catalog === null || typeof catalog !== "object" || !CATALOG_STATUSES.has(catalog.status)) {
      throw new ApiError(500, "INTERNAL_ERROR");
    }
    const parameters = new URL(request.url).searchParams;
    for (const name of parameters.keys()) {
      if (name !== "from" && name !== "to") bodyInvalid();
    }
    const from = rangeDay(parameters.get("from"));
    const to = rangeDay(parameters.get("to"));
    const rangeDays = 1 + Math.round(
      (Date.parse(`${to}T00:00:00.000Z`) - Date.parse(`${from}T00:00:00.000Z`)) / DAY_MS,
    );
    if (rangeDays < 1 || rangeDays > ANALYTICS_V2_COMMUNITY_DAILY_MAX_RANGE_DAYS) bodyInvalid();
    const nowMs = now();
    if (!Number.isSafeInteger(nowMs) || nowMs < 0) throw new ApiError(500, "INTERNAL_ERROR");

    let read: StoredRead;
    try {
      read = await readStored(pool, schema, from, to, nowMs, catalog.spendIdentity, catalog, catalogKeyChannel);
    } catch {
      storageUnavailable();
    }
    if (read.interim !== null) return await serveInterim(read.interim, from, to);
    if (read.rows.length > ANALYTICS_V2_COMMUNITY_DAILY_MAX_RANGE_DAYS) storageUnavailable();
    const days: PublishedDay[] = [];
    const stamps: number[] = [];
    for (const row of read.rows) {
      const verified = await publishedDay(row, from, to);
      days.push(verified.day);
      stamps.push(verified.manifestVersion);
    }
    if (days.some((day, index) => index > 0 && days[index - 1]!.day >= day.day)) storageUnavailable();

    // A retained preview is validated with its own reverified catalog and
    // retains that catalog's labels until the next preview is committed.
    const preview = read.preview ?? null;
    const admission = read.priorPreviewCatalog !== null
      ? { ok: true as const, roster: read.priorPreviewCatalog.roster!, catalog: read.priorPreviewCatalog.allowanceCatalog }
      : preview === null ? null : previewAdmission(catalog, preview.manifestVersion);
    const cache = preview !== null && admission !== null && admission.ok ? previewCacheRow(preview.text, nowMs, admission.catalog) : null;
    const allowanceReadState = cache === null ? "temporarily_unavailable" : "confirmed";
    const previewCatalog = admission?.ok ? admission.catalog : undefined;
    const graph = withCurrentPublicModelMetadata(projectPublicAllowanceGraphForGcp(cache, {
      publishedDays: days.map((day) => day.day), nowMs,
    }, modelMetadata, previewCatalog), admission?.ok ? admission.roster : null, previewCatalog?.tupleModelIds);
    const allowanceState = graph !== null ? "ready" : "updating";
    const allowanceBreakdowns = graph?.breakdowns ?? null;
    const publishedCatalogPricing = new Map<number, PublishedPricing & { days: string[] }>();
    for (const [index, day] of days.entries()) {
      // On first activation or re-advance after a rollback, a head may still
      // have the compiled stamp. Only a verified day with the exact compiled
      // registry and method can retain that price under the new selection.
      const prior = stamps[index] === 1 && catalogKeyChannel !== undefined && catalog.current !== null
        && catalog.pinEventNo !== null && isHistoricalPublishedDailyPayload(day.payload, COMPILED_PUBLICATION.pricing)
        ? COMPILED_PUBLICATION : read.priorCatalogPricing.get(day.day);
      analyticsV2PublicDayPayload(day, read.historicalSpendDays, read.spendEquivalences,
        catalog.spendIdentity, prior?.publicNames ?? catalog.publicNames, prior?.pricing,
        read.retainedCatalogPricing.get(day.day));
      const payload = day.payload as Record<string, unknown> | null;
      if (prior === undefined || payload === null || isCurrentSpendFor(payload.apiEquivalentSpend, catalog.spendIdentity)
        || !isHistoricalPublishedDailyPayload(payload, prior.pricing)) continue;
      const group = publishedCatalogPricing.get(prior.pricing.manifestVersion) ?? { ...prior.pricing, days: [] };
      group.days.push(day.day);
      publishedCatalogPricing.set(prior.pricing.manifestVersion, group);
    }
    const cacheRetention = publishableAnalyticsV2CacheRetentionSeries(
      composedCacheRetention(read.cacheWindows, catalog.publicNames.models),
    );
    // A stamp newer than the snapshot, written after its read started: a
    // writer saw a pin this origin has not read yet. Never cached; one kick.
    const unseen = days.some((day, index) => originUnseenStamp(catalog, stamps[index]!, Date.parse(day.releasedAt)))
      || (preview !== null && originUnseenStamp(catalog, preview.manifestVersion, previewGeneratedAtMs(preview.text)));
    if (unseen && catalogBinding !== undefined) {
      try {
        catalogBinding.requestRefresh();
      } catch {
        // A kick is advisory; the snapshot's own interval still refreshes it.
      }
    }
    return jsonResponse(
      {
        schemaVersion: ANALYTICS_V2_COMMUNITY_DAILY_SCHEMA_VERSION,
        from,
        to,
        allowanceState,
        allowanceReadState,
        ...(allowanceBreakdowns === null ? {} : { allowanceBreakdowns }),
        ...(cacheRetention === null ? {} : { cacheRetention }),
        ...(catalog.current === null ? {} : { catalogPricing: catalog.current.pricing }),
        // The edge may ship a different compiled table. After rollback it
        // still needs the active method and registry once replay has replaced
        // the last retained signed head. An unbound or failed read has no pin.
        ...(catalog.status === "compiled" && catalog.pinEventNo !== null
          ? { compiledCatalogPricing: catalog.spendIdentity } : {}),
        ...(publishedCatalogPricing.size === 0 ? {} : { publishedCatalogPricing: [...publishedCatalogPricing.values()] }),
        ...(read.catalogDisclosures.length === 0 ? {} : { catalogDisclosures: read.catalogDisclosures }),
        days,
      },
      200,
      {
        "cache-control": allowanceReadState === "temporarily_unavailable" || originServedNoStore(catalog) || unseen
          ? "no-store" : ANALYTICS_V2_COMMUNITY_DAILY_PUBLIC_CACHE_CONTROL,
      },
    );
  }

  async function handler(request: Request, context?: unknown): Promise<Response> {
    // OD-CR-6 (i): the root's request id (the route-module context carries
    // it per request), so the error body matches the origin's log line.
    const rootRequestId: unknown = context !== null && typeof context === "object"
      ? Reflect.get(context, "requestId") : undefined;
    const requestId = typeof rootRequestId === "string" && ROOT_REQUEST_ID.test(rootRequestId)
      ? rootRequestId : crypto.randomUUID();
    try {
      return await serve(request);
    } catch (error) {
      const apiError = error instanceof ApiError ? error : new ApiError(500, "INTERNAL_ERROR");
      return noStore(errorResponse(apiError, requestId));
    }
  }

  return Object.freeze({
    method: "GET",
    pathname: ANALYTICS_V2_COMMUNITY_DAILY_PATH,
    overridesBuiltIn: true,
    handler,
  });
}
