/** A recovery plan only selects immutable manifest references. It never
 * synthesizes a day, aliases a record, or confers authority to publish. */
import {
  canonicalTelemetryV12Json,
  MAX_TELEMETRY_V12_DOMAIN_DAYS,
  parseTelemetryV12DomainManifest,
  type TelemetryV12DomainManifest,
} from "@app-usagemonitor/telemetry-contract";
import { ApiError } from "./errors";
import { quotePostgresIdentifier, type PostgresClient } from "./postgres-client";
import type { PostgresTypedV12Principal } from "./postgres-typed-v12-admission";
import { isReconciliationDay } from "./v12-domain-recovery";

type Day = Readonly<TelemetryV12DomainManifest["days"][number]>;

interface ReadyManifestPairRow {
  chunk_day: string;
  earliest_id: string;
  earliest_digest: string;
  latest_id: string;
  latest_digest: string;
}

interface HeadRow {
  readonly generation_id: string;
  readonly device_id: string;
  readonly from_day: string;
  readonly through_day: string;
  readonly days_json: string;
}

export interface HistorySelection {
  readonly reconcileFromDay: string;
  readonly generationId: string | null;
}

export interface OwnerPlan {
  readonly latestDays: readonly Day[];
  readonly candidateDays: readonly Day[];
  readonly predecessorDays: readonly Day[];
  readonly acceptedDays: readonly Day[];
  readonly earliestDays: readonly Day[];
  readonly deferredDays: readonly Day[];
  readonly deferredEvidence: readonly Day[];
  readonly daysCovered: number;
  readonly changes: number;
}

function table(schema: string, name: string): string {
  return `${schema}.${quotePostgresIdentifier(name)}`;
}

function incomplete(): never {
  throw new ApiError(409, "TELEMETRY_MANIFEST_INCOMPLETE");
}

function validateVector(days: readonly Day[]): void {
  if (!days.length) incomplete();
  if (days.length > MAX_TELEMETRY_V12_DOMAIN_DAYS) throw new ApiError(400, "SYNC_RANGE_TOO_LARGE");
  try {
    parseTelemetryV12DomainManifest({
      schemaVersion: "telemetry-domain-manifest-v1.2",
      fromDay: days[0]!.day, throughDay: days.at(-1)!.day, days,
      predecessor: { token: "00000000-0000-4000-8000-000000000000",
        previousGenerationId: null, legacyFingerprint: "0".repeat(64) },
      manifestDigest: "0".repeat(64),
    });
  } catch {
    incomplete();
  }
}

/** A head is participant-wide. A scoped repair cannot carry another device's
 * head. A full submission keeps the ordinary multi-device policy and proves
 * closure over the submitting device's own accepted references only. */
export async function currentDeviceDays(client: PostgresClient, schema: string, principal: PostgresTypedV12Principal,
  generationId: string | null, mode: "scoped" | "complete"): Promise<readonly Day[]> {
  const head = (await client.query<HeadRow>(
    `SELECT h.generation_id, d.device_id, d.days_json,
            to_char(d.from_day, 'YYYY-MM-DD') AS from_day, to_char(d.through_day, 'YYYY-MM-DD') AS through_day
       FROM ${table(schema, "telemetry_v12_domain_heads")} h
       LEFT JOIN ${table(schema, "telemetry_v12_domains")} d
         ON d.id=h.generation_id AND d.participant_id=h.participant_id
      WHERE h.participant_id=$1`, [principal.participantId],
  )).rows[0];
  if ((head?.generation_id ?? null) !== generationId) throw new ApiError(409, "TELEMETRY_MANIFEST_CONFLICT");
  if (!head) return [];
  if (typeof head.device_id !== "string" || !head.device_id) incomplete();
  if (head.device_id !== principal.deviceId) {
    if (mode === "complete") return [];
    throw new ApiError(409, "TELEMETRY_MANIFEST_CONFLICT");
  }
  const rows = (await client.query<Day>(
    `SELECT to_char(d.observed_day, 'YYYY-MM-DD') AS day,
            d.manifest_id AS "manifestId", d.manifest_digest AS "manifestDigest"
       FROM ${table(schema, "telemetry_v12_domain_days")} d
       JOIN ${table(schema, "telemetry_v12_day_manifests")} m ON m.id=d.manifest_id
        AND m.participant_id=$1 AND m.device_id=$2 AND m.state='ready'
        AND m.chunk_day=d.observed_day AND m.manifest_digest=d.manifest_digest
      WHERE d.generation_id=$3 ORDER BY d.observed_day LIMIT $4`,
    [principal.participantId, principal.deviceId, generationId, MAX_TELEMETRY_V12_DOMAIN_DAYS + 1],
  )).rows;
  validateVector(rows);
  if (head.from_day !== rows[0]!.day || head.through_day !== rows.at(-1)!.day
      || head.days_json !== canonicalTelemetryV12Json(rows)) incomplete();
  return rows;
}

export function sameDayReference(left: Day | undefined, right: Day): boolean {
  return left?.day === right.day && left.manifestId === right.manifestId && left.manifestDigest === right.manifestDigest;
}

/** Capture earliest and latest in the same statement. A scoped recovery
 * carries previously accepted days before the boundary verbatim. Never fall
 * back to an arbitrary older READY variant, even if the latest is refused. */
export async function readV12OwnerPlan(client: PostgresClient, schema: string,
  principal: PostgresTypedV12Principal, history?: HistorySelection): Promise<OwnerPlan> {
  const paired = await client.query<ReadyManifestPairRow>(
    `SELECT to_char(chunk_day, 'YYYY-MM-DD') AS chunk_day,
            max(id) FILTER (WHERE earliest_version = 1) AS earliest_id,
            max(manifest_digest) FILTER (WHERE earliest_version = 1) AS earliest_digest,
            max(id) FILTER (WHERE latest_version = 1) AS latest_id,
            max(manifest_digest) FILTER (WHERE latest_version = 1) AS latest_digest
       FROM (
         SELECT id, chunk_day, manifest_digest,
                row_number() OVER (
                  PARTITION BY chunk_day ORDER BY created_at, id COLLATE "C"
                ) AS earliest_version,
                row_number() OVER (
                  PARTITION BY chunk_day ORDER BY created_at DESC, id COLLATE "C" DESC
                ) AS latest_version
           FROM ${table(schema, "telemetry_v12_day_manifests")}
          WHERE participant_id = $1 AND device_id = $2 AND state = 'ready'
       ) ranked
      GROUP BY chunk_day
      ORDER BY chunk_day LIMIT $3`,
    [principal.participantId, principal.deviceId, MAX_TELEMETRY_V12_DOMAIN_DAYS + 1],
  );
  if (paired.rows.length > MAX_TELEMETRY_V12_DOMAIN_DAYS) throw new ApiError(400, "SYNC_RANGE_TOO_LARGE");
  const earliestDays: Day[] = [], latest: Day[] = [];
  for (const row of paired.rows) {
    if (!isReconciliationDay(row.chunk_day) || (latest.length && latest.at(-1)!.day >= row.chunk_day)
        || typeof row.earliest_id !== "string" || typeof row.latest_id !== "string"
        || !/^[0-9a-f]{64}$/u.test(row.earliest_digest) || !/^[0-9a-f]{64}$/u.test(row.latest_digest)) {
      throw new ApiError(503, "BACKEND_STORAGE_UNAVAILABLE");
    }
    earliestDays.push({ day: row.chunk_day, manifestId: row.earliest_id, manifestDigest: row.earliest_digest });
    latest.push({ day: row.chunk_day, manifestId: row.latest_id, manifestDigest: row.latest_digest });
  }
  if (!history) {
    validateVector(latest);
    return { latestDays: latest, candidateDays: latest, predecessorDays: earliestDays, acceptedDays: [], earliestDays,
      deferredDays: [], deferredEvidence: [], daysCovered: latest.length, changes: latest.length };
  }

  const acceptedDays = await currentDeviceDays(client, schema, principal, history.generationId, "scoped");
  return scopedV12Plan(client, schema, principal, latest, earliestDays, acceptedDays, history);
}

/** Called with the locked device's own accepted days. The caller determines
 * which boundary (privileged preview or recorded device refusal) is legal. */
export async function scopedV12Plan(client: PostgresClient, schema: string, principal: PostgresTypedV12Principal,
  latest: readonly Day[], earliestDays: readonly Day[], acceptedDays: readonly Day[],
  history: HistorySelection): Promise<OwnerPlan> {
  const start = latest.findIndex(day => day.day === history.reconcileFromDay);
  if (start < 0) incomplete();
  const active = new Map(acceptedDays.map(day => [day.day, day]));
  const pending = (day: Day) => !sameDayReference(active.get(day.day), day);
  const deferredDays = latest.slice(0, start).filter(pending);
  if (!deferredDays.length) throw new ApiError(409, "TELEMETRY_MANIFEST_CONFLICT");
  const retained = acceptedDays.filter(day => day.day < history.reconcileFromDay);
  const newer = latest.slice(start);
  const candidateDays = [...retained, ...newer];
  const predecessorDays = [...retained, ...earliestDays.slice(start)];
  validateVector(candidateDays);
  validateVector(predecessorDays);
  const covered = new Set(candidateDays.map(day => day.day));
  if (acceptedDays.some(day => !covered.has(day.day))) incomplete();
  // A READY variant between the earliest and latest may be the only
  // evidence linking a later session to an older one. Read *all* pending
  // variants on deferred days for negative checks only. Keep the original
  // maximum footprint (two full vectors) and refuse rather than truncate.
  // The accepted manifest is already part of the retained candidate.
  const maxEvidence = 2 * MAX_TELEMETRY_V12_DOMAIN_DAYS;
  const variants = await client.query<{ day: string; id: string; digest: string }>(
    `SELECT to_char(m.chunk_day,'YYYY-MM-DD') AS day, m.id, m.manifest_digest AS digest
       FROM ${table(schema, "telemetry_v12_day_manifests")} m
      WHERE m.participant_id=$1 AND m.device_id=$2 AND m.state='ready'
        AND m.chunk_day=ANY($3::date[]) AND NOT (m.id=ANY($4::text[]))
      ORDER BY m.chunk_day, m.id COLLATE "C" LIMIT $5`,
    [principal.participantId, principal.deviceId, deferredDays.map(day => day.day),
      retained.map(day => day.manifestId), maxEvidence + 1],
  );
  if (variants.rows.length > maxEvidence) incomplete();
  const required = new Map(deferredDays.map(day => [day.manifestId, day]));
  const deferredEvidence = variants.rows.map(({ day, id, digest }) => {
    if (!isReconciliationDay(day) || typeof id !== "string" || !/^[0-9a-f]{64}$/u.test(digest)) incomplete();
    const reference = { day, manifestId: id, manifestDigest: digest };
    if (sameDayReference(required.get(id), reference)) required.delete(id);
    return reference;
  });
  if (required.size) incomplete();
  return { latestDays: latest, candidateDays, predecessorDays, acceptedDays, earliestDays, deferredDays, deferredEvidence,
    daysCovered: newer.length, changes: newer.filter(pending).length };
}
