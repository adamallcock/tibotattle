/**
 * Fingerprint the exact published cohorts and retained source evidence used
 * by a catalog review. Pin apply locks the source relations and repeats this
 * fingerprint before writing. The source reader's F identity includes
 * corrections, classification links and authorization decisions.
 */
import type { PostgresClient } from "../postgres-client";
import { canonicalJson } from "../canonical-json";
import { sha256Hex } from "../crypto";
import { ANALYTICS_V2_TABLES as T } from "./contract";
import { quotedSchema, listAnalyticsV2OwnersFromClient, readAnalyticsV2ExclusionsFromClient } from "./owners";
import { analyticsV2ExcludedOn } from "./exclusions";
import { MAX_ANALYTICS_V2_OCCURRENCE_DAYS, readOwnerDayFingerprintsFromClient } from "./occurrence-source";

const SOURCE_TABLES = Object.freeze([
  "accountless_enrollment_ledger", "accountless_upload_owners", "accountless_v12_device_authorizations",
  "community_aggregate_exclusions", "community_public_source_owners", "device_credentials", "participants",
  "storage_owner_erasure_receipts", "storage_owner_revisions", "storage_source_state", "storage_v11_event_sources", "storage_v11_owner_links",
  "storage_v12_event_sources", "telemetry_classification_correction_links", "telemetry_contributions",
  "telemetry_usage_correction_facts", "telemetry_usage_correction_history", "telemetry_usage_correction_runtime",
  "telemetry_v1_chunks", "telemetry_v11_chunks", "telemetry_v11_day_manifests", "telemetry_v11_domain_days",
  "telemetry_v11_domain_heads", "telemetry_v11_domains", "telemetry_v12_chunks", "telemetry_v12_day_manifests",
  "telemetry_v12_device_capabilities", "telemetry_v12_domain_days", "telemetry_v12_domain_heads", "telemetry_v12_domains",
  "telemetry_v12_runtime", "telemetry_v12_typed_attributions", "telemetry_v12_typed_quota",
  "telemetry_v12_typed_records", "telemetry_v12_typed_runtime", "telemetry_v12_typed_session_tools",
  "telemetry_v12_typed_usage", "typed_telemetry_attributions", "typed_telemetry_chunks",
  "typed_telemetry_devices", "typed_telemetry_dictionary", "typed_telemetry_identifiers",
  "typed_telemetry_manifests", "typed_telemetry_namespaces", "typed_telemetry_owner_memberships",
  "typed_telemetry_owner_occurrence", "typed_telemetry_quota", "typed_telemetry_quota_dimensions",
  "typed_telemetry_records", "typed_telemetry_session_tools", "typed_telemetry_usage", "typed_v11_admission_state",
  "typed_v11_chunk_allocations", "typed_v11_manifest_memberships", "typed_v11_record_proofs",
  "typed_v1_admission_state", "typed_v1_event_sources", "typed_v1_record_admissions",
]);
export const CATALOG_SHADOW_STATE_LIMITS = Object.freeze({ days: 4000, members: 100_000, milliseconds: 120_000 });
const SHA = /^[0-9a-f]{64}$/u;
const DAY = /^\d{4}-\d{2}-\d{2}$/u;
const fail = (): never => { throw new Error("ANALYTICS_V2_CATALOG_SHADOW_SOURCE_UNPROVEN"); };

/** The preview is a separately published rolling projection. Its identity and
 * bounded bytes participate in the review even when no daily heads exist. */
export async function readCatalogShadowPreview(client: PostgresClient, schema: string) {
  const s = quotedSchema(schema);
  const result = await client.query<Record<string, unknown>>(
    `SELECT run_id::text,kernel_id,manifest_version,computed_at::text,
       CASE WHEN octet_length(preview::text)<=262144 THEN preview::text ELSE NULL END AS text,
       preview IS NOT NULL AS available
     FROM ${s}.${T.preview} WHERE id=1`);
  if (result.rows.length > 1) return fail();
  const row = result.rows[0];
  if (row === undefined || row.available === false) return { identity: row ?? null, bandDays: 0, available: false };
  if (row.available !== true || typeof row.text !== "string") return fail();
  let preview: { days?: unknown; models?: unknown; schemaVersion?: unknown };
  try { preview = JSON.parse(row.text); } catch { return fail(); }
  if (!preview || typeof preview.schemaVersion !== "string" || !Array.isArray(preview.days)
    || preview.days.length > 100 || !preview.models || typeof preview.models !== "object") return fail();
  return { identity: row, bandDays: preview.days.length, available: true };
}

async function lockCatalogTables(client: PostgresClient, schema: string, tables: readonly string[], required: readonly string[]): Promise<void> {
  const s = quotedSchema(schema);
  const names = [...new Set(tables)].sort();
  const existing = await client.query<{ name: string }>(
    `SELECT c.relname AS name FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname=$1 AND c.relname=ANY($2::text[]) AND c.relkind IN ('r','p') ORDER BY c.relname`, [schema, names]);
  const present = existing.rows.map((r) => r.name);
  if (present.length === 0 || !required.every((name) => present.includes(name))) fail();
  if (present.some((name) => !names.includes(name))) fail();
  await client.query(`LOCK TABLE ${present.map((name) => `${s}."${name}"`).join(",")} IN SHARE MODE`);
}

/** Lock retained source and authorization relations while a replay rechecks
 * source fingerprints. Historical tables absent from this schema are omitted. */
export async function lockCatalogRetainedSources(client: PostgresClient, schema: string): Promise<void> {
  // Participant deletion locks the participant and owner link before its
  // trigger creates the receipt. Match that order before locking the rest.
  const identity = ["participants", "storage_v11_owner_links"];
  await lockCatalogTables(client, schema, identity, identity);
  await lockCatalogTables(client, schema, SOURCE_TABLES.filter((name) => !identity.includes(name)),
    ["storage_owner_erasure_receipts"]);
}

/** Pin apply also locks the published cohort and rolling preview. */
export async function lockCatalogShadowSources(client: PostgresClient, schema: string): Promise<void> {
  await lockCatalogRetainedSources(client, schema);
  const published = [T.publishedDaily, T.dailyOwnerSets, T.dailyContributions, T.ownerSetBootstrap, T.preview];
  await lockCatalogTables(client, schema, published, published);
}

/** Re-read exact source fingerprints and published membership in the caller's
 * transaction. This also detects inserted occurrences for previously empty
 * days. A timeout or an incomplete read prevents the pin.
 */
export async function readCatalogShadowState(client: PostgresClient, schema: string, nowMs: number,
  maxDays: number = CATALOG_SHADOW_STATE_LIMITS.days): Promise<string> {
  if (!Number.isSafeInteger(maxDays) || maxDays < 1 || maxDays > CATALOG_SHADOW_STATE_LIMITS.days) return fail();
  const started = Date.now(), s = quotedSchema(schema);
  const heads = await client.query<Record<string, unknown>>(
    `SELECT day::text,revision,payload_sha256::text,run_id::text,kernel_id,manifest_version,
      EXISTS(SELECT 1 FROM ${s}.${T.ownerSetBootstrap} b WHERE b.day=p.day) AS recorded
      FROM ${s}.${T.publishedDaily} p ORDER BY day DESC LIMIT $1`, [maxDays + 1]);
  if (heads.rows.length > maxDays) return fail();
  const members = await client.query<Record<string, unknown>>(
    `SELECT m.day::text,m.owner_digest,l.participant_id,c.version,c.devices,c.values_sha256::text
      FROM ${s}.${T.dailyOwnerSets} m JOIN ${s}.${T.publishedDaily} p ON p.day=m.day
      LEFT JOIN ${s}.storage_v11_owner_links l ON l.owner_digest=m.owner_digest
      LEFT JOIN LATERAL (SELECT version,devices,values_sha256 FROM ${s}.${T.dailyContributions} c
        WHERE c.day=m.day AND c.owner_digest=m.owner_digest ORDER BY version DESC LIMIT 1)c ON true
      ORDER BY m.day DESC,m.owner_digest COLLATE "C" LIMIT $1`, [CATALOG_SHADOW_STATE_LIMITS.members + 1]);
  if (members.rows.length > CATALOG_SHADOW_STATE_LIMITS.members) return fail();
  const evidence: unknown[] = [];
  const recorded = new Set<string>();
  for (const member of members.rows) {
    if (Date.now() - started > CATALOG_SHADOW_STATE_LIMITS.milliseconds) return fail();
    if (typeof member.day !== "string" || !DAY.test(member.day)
      || typeof member.owner_digest !== "string" || !SHA.test(member.owner_digest)
      || typeof member.participant_id !== "string" || typeof member.values_sha256 !== "string"
      || !SHA.test(member.values_sha256)) return fail();
    const source = await readOwnerDayFingerprintsFromClient(client, schema, nowMs, {
      ownerDigest: member.owner_digest, fromDay: member.day, throughDay: member.day, maxCandidates: 250_000,
    });
    evidence.push([member, source.get(member.day) ?? null]);
    recorded.add(`${member.day}:${member.owner_digest}`);
  }
  // A new source owner absent from the old publication cannot be safely
  // folded into that publication's recorded cohort. Check the complete current
  // roster as well as saved members, including previously masked observations.
  // Unlinked typed participants block each day their exclusions do not cover,
  // following the ordinary refresh lane's EXCL-UNLINKED rule.
  const roster = await listAnalyticsV2OwnersFromClient(client, schema, nowMs);
  const exclusions = await readAnalyticsV2ExclusionsFromClient(client, schema);
  const days = heads.rows.map((head) => {
    if (typeof head.day !== "string" || !DAY.test(head.day)) return fail();
    return head.day;
  }).sort();
  const daySet = new Set(days);
  const ranges: string[][] = [];
  for (const day of days) {
    const range = ranges.at(-1);
    if (!range || (Date.parse(day) - Date.parse(range[0]!)) / 86_400_000 >= MAX_ANALYTICS_V2_OCCURRENCE_DAYS) {
      ranges.push([day]);
    } else range.push(day);
  }
  if (roster.owners.length * ranges.length > 100_000 || roster.unlinked.length * days.length > 10_000_000) return fail();
  for (const owner of roster.unlinked) {
    if (Date.now() - started > CATALOG_SHADOW_STATE_LIMITS.milliseconds) return fail();
    if (!(owner.hasV1 || owner.hasV11 || owner.hasV12)) continue;
    const intervals = exclusions.activeByParticipant.get(owner.participantId);
    if (days.some((day) => !analyticsV2ExcludedOn(intervals, day))) return fail();
  }
  let rosterDigest = await sha256Hex(canonicalJson(["catalog-shadow-roster-v1", roster, exclusions.sha256]));
  for (const owner of roster.owners) {
    if (Date.now() - started > CATALOG_SHADOW_STATE_LIMITS.milliseconds) return fail();
    // Ordinary refresh ignores owners with only legacy v0.2 evidence.
    if (!(owner.hasV1 || owner.hasV11 || owner.hasV12)) continue;
    const intervals = exclusions.activeByParticipant.get(owner.participantId);
    for (const range of ranges) {
      const fingerprints = await readOwnerDayFingerprintsFromClient(client, schema, nowMs, {
        ownerDigest: owner.ownerDigest, fromDay: range[0]!, throughDay: range.at(-1)!, maxCandidates: 250_000,
      });
      const selected: [string, string][] = [];
      for (const [day, fingerprint] of fingerprints) {
        if (!daySet.has(day)) continue;
        if (!analyticsV2ExcludedOn(intervals, day) && !recorded.has(`${day}:${owner.ownerDigest}`)) return fail();
        selected.push([day, fingerprint]);
      }
      rosterDigest = await sha256Hex(canonicalJson([rosterDigest, owner.ownerDigest, selected]));
    }
  }
  const preview = await readCatalogShadowPreview(client, schema);
  return sha256Hex(canonicalJson(["catalog-shadow-state-v1", heads.rows, evidence, rosterDigest, preview.identity]));
}
