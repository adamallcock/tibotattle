import type { PostgresClient } from "../postgres-client";
import { ANALYTICS_V2_OUTPUT_LIMITS, fail, isAnalyticsV2Day, quoteSchema } from "./store-run";

export const ANALYTICS_V2_CATALOG_RECOMPUTE_LIMIT = 64;

// An initial work estimate only. A 68k-event replay used almost the entire
// locked recheck budget. Leave room for other evidence and new source rows.
// Only the exact same-snapshot fingerprint and locked recheck authorize a write.
const REPLAY_USAGE_HINT = 40_000;

export interface AnalyticsV2CatalogRecomputeDays {
  readonly eventNo: string;
  readonly days: readonly string[];
}

export interface AnalyticsV2CatalogReplayEquivalence {
  readonly day: string; readonly revision: number; readonly payloadSha256: string;
  readonly sourceSha256: string; readonly exclusionsSha256: string;
  readonly registrySha256: string; readonly pricingMethodVersion: string;
}

function validEventNo(value: unknown): value is string {
  return typeof value === "string" && /^[1-9][0-9]{0,18}$/u.test(value)
    && BigInt(value) <= 9223372036854775807n;
}

function validDay(value: unknown): value is string {
  return isAnalyticsV2Day(value) && value >= "2000-01-01";
}

/** Read a bounded, fair batch. Previously blocked days rotate behind unattempted days. */
export async function readAnalyticsV2CatalogRecomputeDays(client: PostgresClient, options: {
  readonly schema: string; readonly eventNo: string; readonly limit: number;
}): Promise<readonly string[]> {
  const s = quoteSchema(options.schema);
  if (!validEventNo(options.eventNo) || !Number.isSafeInteger(options.limit)
      || options.limit < 1 || options.limit > ANALYTICS_V2_CATALOG_RECOMPUTE_LIMIT) {
    return fail("ANALYTICS_V2_RUN_INVALID", "catalogRecomputeDays");
  }
  const result = await client.query<{ day: string; usage: string | null }>(`SELECT q.day::text,
      p.payload #>> '{totals,usageEvents}' AS usage
    FROM ${s}.catalog_recompute_days q
    LEFT JOIN ${s}.analytics_v2_published_daily p ON p.day=q.day
    LEFT JOIN LATERAL (SELECT max(a.attempted_at) AS attempted_at
      FROM ${s}.catalog_recompute_attempts a WHERE a.event_no=q.event_no AND a.day=q.day) a ON true
    WHERE q.event_no=$1::bigint AND NOT EXISTS (SELECT 1 FROM ${s}.catalog_recompute_completions c
      WHERE c.event_no=q.event_no AND c.day=q.day)
    ORDER BY a.attempted_at NULLS FIRST,q.day LIMIT $2::integer`, [options.eventNo, options.limit]);
  const days = result.rows.map(({ day }) => {
    if (!validDay(day)) return fail("ANALYTICS_V2_RUN_INVALID", "catalogRecomputeDays");
    return day;
  });
  // F reads every date between the endpoints. Stop before a gap, including
  // when previously attempted dates rotate behind the unattempted queue.
  // Keep the first day even if it alone exceeds the hint. Missing historical
  // counts contribute no estimate and still require the same proof.
  let first = 0, last = 0, knownUsage = 0;
  for (const [index, { day, usage }] of result.rows.entries()) {
    const ordinal = Date.parse(day) / 86_400_000;
    if (index === 0) first = last = ordinal;
    if (usage !== null && /^\d+$/u.test(usage)) knownUsage += Number(usage);
    if (index > 0 && (ordinal < first - 1 || ordinal > last + 1 || knownUsage > REPLAY_USAGE_HINT)) {
      return Object.freeze(days.slice(0, index));
    }
    first = Math.min(first, ordinal);
    last = Math.max(last, ordinal);
  }
  return Object.freeze(days);
}

/**
 * An attempt can be carried by the ordinary blocked-day queue while a later
 * catalog batch is running. An ordinary candidate is not a successful replay.
 * Retain prior attempts until this pin completes them or they are selected
 * for a new proof. The caller holds the catalog write guard.
 */
export async function readPendingCatalogAttempts(client: PostgresClient, schema: string,
  request: AnalyticsV2CatalogRecomputeDays): Promise<Set<string>> {
  if (!validEventNo(request?.eventNo) || !Array.isArray(request.days)
      || request.days.length > ANALYTICS_V2_CATALOG_RECOMPUTE_LIMIT || !request.days.every(validDay)) {
    return fail("ANALYTICS_V2_RUN_INVALID", "catalogRecomputeDays");
  }
  const s = quoteSchema(schema);
  const result = await client.query<{ day: string }>(`SELECT q.day::text
    FROM ${s}.catalog_recompute_days q
    WHERE q.event_no=$1::bigint AND q.day <> ALL($2::date[])
      AND EXISTS (SELECT 1 FROM ${s}.catalog_recompute_attempts a WHERE a.event_no=q.event_no AND a.day=q.day)
      AND NOT EXISTS (SELECT 1 FROM ${s}.catalog_recompute_completions c WHERE c.event_no=q.event_no AND c.day=q.day)
    ORDER BY q.day LIMIT $3`, [request.eventNo, request.days, ANALYTICS_V2_OUTPUT_LIMITS.days + 1]);
  if (result.rows.length > ANALYTICS_V2_OUTPUT_LIMITS.days || result.rows.some((row) => !validDay(row.day))) {
    return fail("ANALYTICS_V2_STATE_INVALID", "catalogRecomputeDays");
  }
  return new Set(result.rows.map((row) => row.day));
}

/**
 * Called inside the publishing transaction after the catalog write guard has
 * locked the pin table. A changed pin or a day outside the reviewed queue
 * aborts the entire run. A blocked day receives an attempt and remains queued.
 */
export async function recordAnalyticsV2CatalogRecompute(client: PostgresClient, schema: string,
  request: AnalyticsV2CatalogRecomputeDays, runId: string, completed: readonly string[],
  equivalences: readonly AnalyticsV2CatalogReplayEquivalence[] = []): Promise<void> {
  if (request === null || typeof request !== "object" || Object.keys(request).sort().join(",") !== "days,eventNo"
      || !validEventNo(request.eventNo) || !Array.isArray(request.days)
      || request.days.length > ANALYTICS_V2_CATALOG_RECOMPUTE_LIMIT
      || request.days.some((day, index) => !validDay(day) || (index > 0 && day <= request.days[index - 1]!))
      || completed.some((day) => !request.days.includes(day))
      || equivalences.some((proof) => !completed.includes(proof.day))) {
    return fail("ANALYTICS_V2_RUN_INVALID", "catalogRecomputeDays");
  }
  const s = quoteSchema(schema);
  // Qualify the bigint in ORDER BY. Ordering the text output alias would
  // incorrectly place event 9 ahead of event 10.
  const pin = await client.query<{ event_no: string }>(`SELECT p.event_no::text FROM ${s}.catalog_pin_events p
    ORDER BY p.event_no DESC LIMIT 1`);
  if (pin.rows[0]?.event_no !== request.eventNo) return fail("ANALYTICS_V2_CATALOG_PIN_MOVED");
  const attempts = await client.query<{ day: string }>(`INSERT INTO ${s}.catalog_recompute_attempts(event_no,day,run_id)
    SELECT $1::bigint,q.day,$3::uuid FROM ${s}.catalog_recompute_days q
    WHERE q.event_no=$1::bigint AND q.day=ANY($2::date[])
      AND NOT EXISTS (SELECT 1 FROM ${s}.catalog_recompute_completions c
        WHERE c.event_no=q.event_no AND c.day=q.day) RETURNING day::text`,
  [request.eventNo, request.days, runId]);
  if (attempts.rows.length !== request.days.length) return fail("ANALYTICS_V2_CATALOG_PIN_MOVED");
  if (completed.length) {
    const receipts = await client.query<{ day: string }>(`INSERT INTO ${s}.catalog_recompute_completions(event_no,day,run_id)
      SELECT $1::bigint,day,$3::uuid FROM unnest($2::date[]) AS q(day) RETURNING day::text`,
    [request.eventNo, completed, runId]);
    if (receipts.rows.length !== completed.length) return fail("ANALYTICS_V2_RUN_INVALID", "catalogRecomputeDays");
  }
  if (equivalences.length) {
    await client.query(`INSERT INTO ${s}.catalog_recompute_equivalences
      (event_no,day,revision,payload_sha256,source_sha256,exclusions_sha256,registry_sha256,pricing_method_version,run_id)
      SELECT $1::bigint,p.day,p.revision,p."payloadSha256",p."sourceSha256",p."exclusionsSha256",
        p."registrySha256",p."pricingMethodVersion",$3::uuid
      FROM jsonb_to_recordset($2::jsonb) AS p(day date,revision integer,"payloadSha256" text,
        "sourceSha256" text,"exclusionsSha256" text,"registrySha256" text,"pricingMethodVersion" text)`,
    [request.eventNo, JSON.stringify(equivalences), runId]);
  }
}

export interface AnalyticsV2CatalogPublicDisclosure {
  readonly day: string; readonly manifestVersion: number; readonly reportSha256: string;
  readonly kind: "historical_catalog_correction"; readonly recordedAt: string;
}

/** Only disclose a correction once that day's replacement was completed. */
export async function readAnalyticsV2CatalogPublicDisclosures(client: PostgresClient, options: {
  readonly schema: string; readonly days: readonly string[];
}): Promise<readonly AnalyticsV2CatalogPublicDisclosure[]> {
  const s = quoteSchema(options.schema);
  if (!Array.isArray(options.days) || options.days.length > ANALYTICS_V2_CATALOG_RECOMPUTE_LIMIT
      || options.days.some((day) => !validDay(day))) return fail("ANALYTICS_V2_RUN_INVALID", "catalogDisclosures");
  const result = await client.query<{ day: string; manifest_version: number; report_sha256: string;
    kind: "historical_catalog_correction"; recorded_at: string }>(`SELECT DISTINCT ON (c.day) c.day::text,d.manifest_version,
      d.report_sha256,d.kind,to_char(d.recorded_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS recorded_at
    FROM ${s}.catalog_public_disclosures d
    JOIN ${s}.catalog_recompute_completions c ON c.event_no=d.event_no
    JOIN ${s}.analytics_v2_published_daily p ON p.day=c.day AND p.manifest_version=d.manifest_version
    WHERE c.day=ANY($1::date[]) ORDER BY c.day,d.event_no DESC`, [options.days]);
  return Object.freeze(result.rows.map((row) => Object.freeze({ day: row.day, manifestVersion: row.manifest_version,
    reportSha256: row.report_sha256, kind: row.kind, recordedAt: row.recorded_at })));
}
