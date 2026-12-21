/**
 * analytics_v2 store, publication (K-SPLIT): the served community daily heads
 * and the admin allowance preview.
 *
 * Inside the run's write transaction (store.ts writeRunOutputs) it publishes
 * each daily candidate whose content digest differs from the stored head:
 * revision = nextPublishedRevision(previous, the day's revision floor,
 * revisionSeed), that is max(head, floor, seed) + 1, and releasedAt = nowMs.
 * An unchanged digest keeps the row untouched, and a blocked day is never
 * written, so it keeps its prior row (or stays absent). The preview row is
 * upserted.
 *
 * Stamp-only publication rule (S-DELTA D-Δ9; owner decision B-5 reading
 * (i)): a candidate whose digest differs from its head ONLY in the two spend
 * identity stamps (apiEquivalentSpend.registrySha256 and
 * pricingMethodVersion: reprice.ts analyticsV2RepriceStableContent equal)
 * keeps the head untouched when the day's owner set is recorded (the
 * candidate names no first recording, E-OWNERSET): no revision, and so no
 * owner-set or contribution write for that day (store-owner-sets.ts records
 * only published or first-recorded days). Such a day is reported unchanged
 * and counted as stamp-only kept. Under a new registry a queued day without
 * any newly priced or derived event therefore keeps its published bytes;
 * the origin withholds its non-current spend until the reprice lane records
 * an equivalence for it (S-PRICE strict currency). A day without a recorded
 * set takes today's rule (its set is adopted at a new revision).
 *
 * The revision floor (REV-SEED, owner decisions rounds 12 and 14) is
 * Cloudflare's last published revision per day, loaded once by the cutover
 * import before the first publication and immutable after it. A day
 * Cloudflare published at rN continues at rN+1; a day it never published
 * starts at r1. nextPublishedRevision is the ONE place a published revision
 * is computed: every publishing path (this full-mode write, and any later
 * incremental, reprice or purge republish) must call it. Static checks
 * (analytics-v2-test/publication-revision.spec.ts) hold that no other
 * analytics_v2 or refresh-Job module computes a revision, and that no
 * non-test Worker source but this one writes the published heads. A table
 * name assembled at run time escapes them; the database refuses a head at
 * or below its floor regardless (analytics_v2_published_daily_above_floor).
 *
 * Every record of a publication's revision takes the value
 * nextPublishedRevision returns: the head here, and the owner-set rows and
 * contribution versions the same publication appends (store-owner-sets.ts,
 * first_revision, E-OWNERSET), so the floor and the seed reach all of them
 * at once.
 *
 * The community model performance heads (analytics_v2_published_performance,
 * primary 0079; writeAnalyticsV2PublishedPerformance below) follow the same
 * rules: this module is their only writer, and each changed slot publishes at
 * nextPublishedRevision({ head, floor: null, seed }). They have no
 * Cloudflare floor. An all-empty first publication is deferred (nothing is
 * written until a run has any included record); once any head exists every
 * run's candidates replace the heads they differ from, empty ones included,
 * which is how a purge or an exclusion reaches the published slots.
 */

import type { PostgresClient } from "../postgres-client";
import { PREVIEW_CACHE_JSON_LIMIT_BYTES } from "../admin-community-allowance";
import {
  ANALYTICS_V2_SINGLETON_ID,
  ANALYTICS_V2_TABLES,
  type AnalyticsV2Day,
} from "./contract";
import type { AnalyticsV2RunStamp } from "./kernel";
import { analyticsV2PerformanceCatalog } from "./performance-catalog-reader";
import {
  ANALYTICS_V2_MAX_PERFORMANCE_PAYLOAD_BYTES,
  ANALYTICS_V2_PERFORMANCE_PERIODS,
  ANALYTICS_V2_PERFORMANCE_SPEED_MODES,
  ANALYTICS_V2_PERFORMANCE_TABLES,
  analyticsV2PerformanceSlotKey,
  stampAnalyticsV2PerformancePayload,
  type AnalyticsV2PerformanceCandidate,
} from "./performance-publication-contract";
import { analyticsV2RepriceStableContent } from "./reprice";
import {
  ANALYTICS_V2_MAX_DAILY_PAYLOAD_BYTES,
  ANALYTICS_V2_MAX_REVISION_SEED,
  ANALYTICS_V2_REVISION_FLOOR_TABLES,
  fail,
  forEachRecordsetChunk,
  insertRecordset,
  relation,
  rowsOf,
  stampAnalyticsV2DailyPayload,
  type PreparedOutputs,
  type StoredHeadRow,
} from "./store-run";

/**
 * The revision a changed day publishes at: one above the stored head, the
 * day's revision floor and the run's revision seed, whichever is largest.
 * `head` and `floor` are absent (undefined or null) when the day has none.
 * Pure: the same inputs always give the same revision.
 */
export function nextPublishedRevision(input: {
  readonly head?: number | null;
  readonly floor?: number | null;
  readonly seed: number;
}): number {
  const parts = [input.head ?? 0, input.floor ?? 0, input.seed];
  if (!parts.every((value) => Number.isSafeInteger(value) && value >= 0)) fail("ANALYTICS_V2_STATE_INVALID", "revision");
  return Math.max(...parts) + 1;
}

/**
 * Publish the changed daily candidates; returns the published and unchanged
 * days, in candidate order (stamp-only kept days are unchanged, and also
 * listed in `stampOnlyKept`), the revision each published day took, and the
 * revision of every candidate day's head before this run (row-locked here;
 * absent when the day had no head).
 */
export async function writeAnalyticsV2PublishedDaily(client: PostgresClient, schema: string,
  prepared: Pick<PreparedOutputs, "dailyCandidates" | "revisionSeed">, runId: string, releasedAt: string, stamp: AnalyticsV2RunStamp,
  options: { readonly publishStampOnly?: boolean; readonly changedOwners?: ReadonlyMap<string, ReadonlySet<string>> } = {}): Promise<{
    readonly published: AnalyticsV2Day[]; readonly unchanged: AnalyticsV2Day[];
    readonly stampOnlyKept: AnalyticsV2Day[];
    readonly revisions: ReadonlyMap<AnalyticsV2Day, number>;
    readonly priorRevisions: ReadonlyMap<AnalyticsV2Day, number>;
  }> {
  const tables = ANALYTICS_V2_TABLES;
  // A catalog replay can change individual owner evidence without changing
  // the public digest. Such days require a new revision and matching owner
  // versions; the deferred database guard verifies the evidence at commit.
  // Blocked days are never named here, so their prior rows stay untouched.
  const candidateDays = prepared.dailyCandidates.map((candidate) => candidate.day);
  const heads = new Map<string, StoredHeadRow>();
  if (candidateDays.length > 0) {
    for (const row of rowsOf<StoredHeadRow>(await client.query(
      `SELECT to_char(day, 'YYYY-MM-DD') AS day, revision, payload_sha256
         FROM ${relation(schema, tables.publishedDaily)}
        WHERE day = ANY($1::date[]) ORDER BY day FOR UPDATE`,
      [candidateDays],
    ), "ANALYTICS_V2_WRITE_FAILED")) {
      if (typeof row.day !== "string" || typeof row.revision !== "number"
          || !Number.isSafeInteger(row.revision) || row.revision < 1
          || typeof row.payload_sha256 !== "string") {
        fail("ANALYTICS_V2_STATE_INVALID", "publishedDaily");
      }
      heads.set(row.day, row);
    }
  }
  // The revision floor of the candidate days (REV-SEED). Immutable once any
  // day is published, so reading it here, in the write transaction, is exact.
  const floors = new Map<string, number>();
  if (candidateDays.length > 0) {
    for (const row of rowsOf<{ day: unknown; revision: unknown }>(await client.query(
      `SELECT to_char(day, 'YYYY-MM-DD') AS day, revision
         FROM ${relation(schema, ANALYTICS_V2_REVISION_FLOOR_TABLES.revisionFloor)}
        WHERE day = ANY($1::date[]) ORDER BY day`,
      [candidateDays],
    ), "ANALYTICS_V2_WRITE_FAILED")) {
      if (typeof row.day !== "string" || typeof row.revision !== "number"
          || !Number.isSafeInteger(row.revision) || row.revision < 1
          || row.revision > ANALYTICS_V2_MAX_REVISION_SEED) {
        fail("ANALYTICS_V2_STATE_INVALID", "revisionFloor");
      }
      floors.set(row.day, row.revision);
    }
  }
  // S-DELTA D-Δ9: the stored payloads of the heads a recorded-set candidate's
  // digest differs from (row-locked above), with whether the day's set receipt
  // is stored (E-OWNERSET), for the stamp-only rule. Only a day whose receipt
  // is stored is kept; any other takes today's rule, and the owner-set writer
  // then refuses a candidate whose recording claim the receipt contradicts.
  const stampOnlyHeads = new Map<string, Record<string, unknown>>();
  const differing = prepared.dailyCandidates.filter((candidate) => candidate.bootstrap === null
    && heads.has(candidate.day) && heads.get(candidate.day)!.payload_sha256 !== candidate.payloadSha256)
    .map((candidate) => candidate.day);
  if (differing.length > 0) {
    for (const row of rowsOf<{ day: unknown; payload: unknown }>(await client.query(
      `SELECT to_char(head.day, 'YYYY-MM-DD') AS day, head.payload
         FROM ${relation(schema, tables.publishedDaily)} head
        WHERE head.day = ANY($1::date[])
          AND EXISTS (SELECT 1 FROM ${relation(schema, tables.ownerSetBootstrap)} receipt WHERE receipt.day = head.day)
        ORDER BY head.day`,
      [differing],
    ), "ANALYTICS_V2_WRITE_FAILED")) {
      if (typeof row.day !== "string" || !differing.includes(row.day) || row.payload === null
          || typeof row.payload !== "object" || Array.isArray(row.payload)) {
        fail("ANALYTICS_V2_STATE_INVALID", "publishedDaily");
      }
      stampOnlyHeads.set(row.day, row.payload as Record<string, unknown>);
    }
  }
  const published: AnalyticsV2Day[] = [];
  const unchanged: AnalyticsV2Day[] = [];
  const stampOnlyKept: AnalyticsV2Day[] = [];
  const revisions = new Map<AnalyticsV2Day, number>();
  const publishRows: unknown[] = [];
  for (const candidate of prepared.dailyCandidates) {
    const head = heads.get(candidate.day);
    const changedOwners = (options.changedOwners?.get(candidate.day)?.size ?? 0) > 0;
    if (!changedOwners && head !== undefined && head.payload_sha256 === candidate.payloadSha256) {
      unchanged.push(candidate.day);
      continue;
    }
    const headPayload = stampOnlyHeads.get(candidate.day);
    if (!changedOwners && !options.publishStampOnly && headPayload !== undefined && analyticsV2RepriceStableContent(candidate.payload as Record<string, unknown>)
        === analyticsV2RepriceStableContent(headPayload)) {
      unchanged.push(candidate.day);
      stampOnlyKept.push(candidate.day);
      continue;
    }
    const revision = nextPublishedRevision({ head: head?.revision, floor: floors.get(candidate.day),
      seed: prepared.revisionSeed });
    revisions.set(candidate.day, revision);
    const payload = stampAnalyticsV2DailyPayload(candidate.payload, {
      day: candidate.day,
      revision,
      releasedAt,
    });
    published.push(candidate.day);
    publishRows.push({
      day: candidate.day,
      revision,
      released_at: releasedAt,
      payload,
      payload_sha256: candidate.payloadSha256,
      run_id: runId,
      kernel_id: stamp.kernel.kernelId,
      manifest_version: stamp.manifestVersion,
    });
  }
  // Size each payload exactly as 0059's CHECK does (its jsonb text form), so
  // an oversized day is refused with its own code rather than as 23514.
  await forEachRecordsetChunk(publishRows, async (chunk) => {
    const sizes = rowsOf<{ oversized: unknown }>(await client.query(
      `SELECT count(*)::integer AS oversized FROM jsonb_array_elements($1::jsonb) AS item
        WHERE octet_length((item -> 'payload')::text) > $2`,
      [chunk, ANALYTICS_V2_MAX_DAILY_PAYLOAD_BYTES],
    ), "ANALYTICS_V2_WRITE_FAILED");
    if (sizes[0]?.oversized !== 0) fail("ANALYTICS_V2_DAILY_PAYLOAD_TOO_LARGE", "dailyCandidates.payload");
  });
  // The heads are row-locked above. The upsert requires a strictly higher
  // revision. The database checks equal-digest updates against the run and
  // owner evidence at commit. Any shortfall refuses the whole run.
  await insertRecordset(client,
    `INSERT INTO ${relation(schema, tables.publishedDaily)} AS head
       (day, revision, released_at, payload, payload_sha256, run_id, kernel_id, manifest_version)
     SELECT day, revision, released_at, payload, payload_sha256, run_id, kernel_id, manifest_version
       FROM jsonb_to_recordset($1::jsonb)
         AS row(day date, revision integer, released_at timestamptz, payload jsonb,
                payload_sha256 text, run_id uuid, kernel_id smallint, manifest_version integer)
     ON CONFLICT (day) DO UPDATE SET
       revision = EXCLUDED.revision,
       released_at = EXCLUDED.released_at,
       payload = EXCLUDED.payload,
       payload_sha256 = EXCLUDED.payload_sha256,
       run_id = EXCLUDED.run_id,
       kernel_id = EXCLUDED.kernel_id,
       manifest_version = EXCLUDED.manifest_version
     WHERE head.revision < EXCLUDED.revision`,
    publishRows,
    "dailyCandidates",
    "ANALYTICS_V2_PUBLICATION_CONFLICT");
  const priorRevisions = new Map<AnalyticsV2Day, number>([...heads].map(([day, head]) => [day, head.revision]));
  return { published, unchanged, stampOnlyKept, revisions, priorRevisions };
}

/** Upsert the preview singleton (null when the run withheld it). */
export async function writeAnalyticsV2Preview(client: PostgresClient, schema: string, preview: unknown,
  computedAt: string, runId: string, stamp: AnalyticsV2RunStamp): Promise<void> {
  const encoded = preview === null ? null : JSON.stringify(preview);
  const bounded = typeof encoded === "string" && new TextEncoder().encode(encoded).byteLength <= PREVIEW_CACHE_JSON_LIMIT_BYTES
    ? encoded : null;
  await client.query(
    `INSERT INTO ${relation(schema, ANALYTICS_V2_TABLES.preview)}
       (id, preview, computed_at, run_id, kernel_id, manifest_version)
     VALUES ($1, $2::jsonb, $3::timestamptz, $4::uuid, $5::smallint, $6::integer)
     ON CONFLICT (id) DO UPDATE SET
       preview = EXCLUDED.preview, computed_at = EXCLUDED.computed_at, run_id = EXCLUDED.run_id,
       kernel_id = EXCLUDED.kernel_id, manifest_version = EXCLUDED.manifest_version`,
    [
      ANALYTICS_V2_SINGLETON_ID,
      bounded,
      computedAt,
      runId,
      stamp.kernel.kernelId,
      stamp.manifestVersion,
    ],
  );
}

interface StoredPerformanceHeadRow {
  readonly period: unknown;
  readonly speed_mode: unknown;
  readonly revision: unknown;
  readonly payload_sha256: unknown;
  readonly manifest_version: unknown;
}

/**
 * Publish a run's performance candidates (store-run.ts validated them: the
 * twelve slots in slot order). Inside the run's write transaction, it reads
 * every head FOR UPDATE, then:
 *  - defers an all-empty first publication: with no head stored and no
 *    candidate naming a model, it writes nothing (deferredEmpty). Under the
 *    fold this is GATE-Q 12's measure ("nothing until the first run with
 *    any included record", summary.includedRecords > 0): a model appears in
 *    a candidate exactly when an included record names it, so "no candidate
 *    names a model" equals "no included record". The refresh Job refuses a
 *    fold result where the two disagree (cloud-run/analytics-refresh-read.mjs)
 *    and the model-performance Job spec proves the equivalence;
 *  - otherwise keeps each slot whose digest and manifest version are unchanged,
 *    and writes changed slots at nextPublishedRevision({ head, floor: null, seed }), with
 *    generatedAt = releasedAt, re-validated as community-model-performance-v1,
 *    size-checked as 0079's CHECK measures it, and upserted only over a head
 *    with another digest or manifest version and a lower revision (any shortfall refuses the run);
 *    an empty candidate replaces a non-empty head.
 * `schema` is the quoted schema (store-run.ts quoteSchema). Returns the
 * published and unchanged slots (`period:speedMode`, slot order).
 */
export async function writeAnalyticsV2PublishedPerformance(client: PostgresClient, options: {
  readonly schema: string;
  readonly candidates: readonly AnalyticsV2PerformanceCandidate[];
  readonly releasedAt: string;
  readonly seed: number;
  readonly kernelId: number;
  readonly manifestVersion: number;
  readonly runId: string;
}): Promise<{ readonly published: string[]; readonly unchanged: string[]; readonly deferredEmpty: boolean }> {
  const { schema, candidates, releasedAt, seed, kernelId, manifestVersion, runId } = options;
  const performanceTables = ANALYTICS_V2_PERFORMANCE_TABLES;
  const heads = new Map<string, { readonly revision: number; readonly payloadSha256: string; readonly manifestVersion: number }>();
  for (const row of rowsOf<StoredPerformanceHeadRow>(await client.query(
    `SELECT period, speed_mode, revision, payload_sha256, manifest_version
       FROM ${relation(schema, performanceTables.publishedPerformance)}
      ORDER BY period, speed_mode FOR UPDATE`,
  ), "ANALYTICS_V2_WRITE_FAILED")) {
    if (!(ANALYTICS_V2_PERFORMANCE_PERIODS as readonly unknown[]).includes(row.period)
        || !(ANALYTICS_V2_PERFORMANCE_SPEED_MODES as readonly unknown[]).includes(row.speed_mode)
        || typeof row.revision !== "number" || !Number.isSafeInteger(row.revision) || row.revision < 1
        || typeof row.payload_sha256 !== "string" || typeof row.manifest_version !== "number"
        || !Number.isSafeInteger(row.manifest_version) || row.manifest_version < 1) {
      fail("ANALYTICS_V2_PERFORMANCE_STATE_INVALID", "publishedPerformance");
    }
    heads.set(`${row.period}:${row.speed_mode}`, { revision: row.revision, payloadSha256: row.payload_sha256,
      manifestVersion: row.manifest_version });
  }
  if (heads.size === 0 && candidates.every((candidate) => Array.isArray(candidate.payload.models)
      && candidate.payload.models.length === 0)) {
    return { published: [], unchanged: [], deferredEmpty: true };
  }
  const published: string[] = [];
  const unchanged: string[] = [];
  const publishRows: unknown[] = [];
  for (const candidate of candidates) {
    const slot = analyticsV2PerformanceSlotKey(candidate);
    const head = heads.get(slot);
    if (head !== undefined && head.payloadSha256 === candidate.payloadSha256 && head.manifestVersion === manifestVersion) {
      unchanged.push(slot);
      continue;
    }
    const revision = nextPublishedRevision({ head: head?.revision, floor: null, seed });
    const payload = stampAnalyticsV2PerformancePayload(candidate.payload, { revision, generatedAt: releasedAt });
    try {
      analyticsV2PerformanceCatalog().reader.parsePublication(payload);
    } catch {
      fail("ANALYTICS_V2_PERFORMANCE_PAYLOAD_INVALID", "performance.candidates.payload");
    }
    published.push(slot);
    publishRows.push({
      period: candidate.period,
      speed_mode: candidate.speedMode,
      revision,
      released_at: releasedAt,
      payload,
      payload_sha256: candidate.payloadSha256,
      run_id: runId,
      kernel_id: kernelId,
      manifest_version: manifestVersion,
    });
  }
  // Size each payload exactly as 0079's CHECK does (its jsonb text form), so
  // an oversized slot is refused with its own code rather than as 23514.
  await forEachRecordsetChunk(publishRows, async (chunk) => {
    const sizes = rowsOf<{ oversized: unknown }>(await client.query(
      `SELECT count(*)::integer AS oversized FROM jsonb_array_elements($1::jsonb) AS item
        WHERE octet_length((item -> 'payload')::text) > $2`,
      [chunk, ANALYTICS_V2_MAX_PERFORMANCE_PAYLOAD_BYTES],
    ), "ANALYTICS_V2_WRITE_FAILED");
    if (sizes[0]?.oversized !== 0) fail("ANALYTICS_V2_PERFORMANCE_PAYLOAD_TOO_LARGE", "performance.candidates.payload");
  });
  // A catalog-only change updates the snapshot used for public labels even
  // when the measured content is unchanged. Both changes require a new revision.
  await insertRecordset(client,
    `INSERT INTO ${relation(schema, performanceTables.publishedPerformance)} AS head
       (period, speed_mode, revision, released_at, payload, payload_sha256, run_id, kernel_id, manifest_version)
     SELECT period, speed_mode, revision, released_at, payload, payload_sha256, run_id, kernel_id, manifest_version
       FROM jsonb_to_recordset($1::jsonb)
         AS row(period text, speed_mode text, revision integer, released_at timestamptz, payload jsonb,
                payload_sha256 text, run_id uuid, kernel_id smallint, manifest_version integer)
     ON CONFLICT (period, speed_mode) DO UPDATE SET
       revision = EXCLUDED.revision,
       released_at = EXCLUDED.released_at,
       payload = EXCLUDED.payload,
       payload_sha256 = EXCLUDED.payload_sha256,
       run_id = EXCLUDED.run_id,
       kernel_id = EXCLUDED.kernel_id,
       manifest_version = EXCLUDED.manifest_version
     WHERE (head.payload_sha256 <> EXCLUDED.payload_sha256 OR head.manifest_version <> EXCLUDED.manifest_version)
       AND head.revision < EXCLUDED.revision`,
    publishRows,
    "performance.candidates",
    "ANALYTICS_V2_PERFORMANCE_PUBLICATION_CONFLICT");
  return { published, unchanged, deferredEmpty: false };
}
