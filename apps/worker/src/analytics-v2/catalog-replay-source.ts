/**
 * Exact, bounded identity of the evidence used by a queued catalog replay.
 * The caller uses a repeatable-read snapshot for the first read and repeats
 * this read under retained-source locks in the publishing transaction.
 */
import type { PostgresClient } from "../postgres-client";
import { canonicalJson } from "../canonical-json";
import { sha256Hex } from "../crypto";
import { ANALYTICS_V2_TABLES as T } from "./contract";
import { analyticsV2Statement, quotedSchema, listAnalyticsV2OwnersFromClient, readAnalyticsV2ExclusionsFromClient } from "./owners";
import { analyticsV2ExcludedOn } from "./exclusions";
import { MAX_ANALYTICS_V2_OCCURRENCE_DAYS, readOwnerDayFingerprintsFromClient } from "./occurrence-source";
import { ANALYTICS_V2_CATALOG_RECOMPUTE_LIMIT } from "./catalog-recompute-store";
import { fail, isAnalyticsV2Day } from "./store-run";

const MAX_REPLAY_SOURCE_OWNERS = 100_000;
const MAX_REPLAY_SOURCE_MS = 120_000;
// Leave room for the identical scan during the locked publication recheck.
const MAX_REPLAY_MULTIDAY_READ_MS = 60_000;
const MAX_REPLAY_SOURCE_CANDIDATES = 250_000;

// Internal to the read phase. The job may retry a smaller fair prefix only
// for this error. Publication always uses the ordinary fail-closed code.
class CatalogReplayReadBudgetError extends Error {
  readonly code = "ANALYTICS_V2_CATALOG_REPLAY_READ_BUDGET";
  constructor() {
    super("ANALYTICS_V2_CATALOG_REPLAY_READ_BUDGET");
  }
}

interface ReplaySourceOptions {
  readonly schema: string; readonly nowMs: number; readonly days: readonly string[];
}

/** No source values or identifiers leave this function. Incomplete reads fail closed. */
export async function readAnalyticsV2CatalogReplaySource(client: PostgresClient, options: ReplaySourceOptions): Promise<string> {
  return (await scanCatalogReplaySource(client, options, false)).digest;
}

/** Recheck identity and exact effective, unexcluded owner-day coverage in
 * one bounded scan while the publisher holds the retained-source locks. */
export async function readAnalyticsV2CatalogReplayProof(client: PostgresClient, options: ReplaySourceOptions):
Promise<{ digest: string; evidenceOwners: ReadonlyMap<string, readonly string[]> }> {
  return scanCatalogReplaySource(client, options, true);
}

async function scanCatalogReplaySource(client: PostgresClient, options: ReplaySourceOptions, collectOwners: boolean):
Promise<{ digest: string; evidenceOwners: ReadonlyMap<string, readonly string[]> }> {
  const { schema, nowMs, days } = options;
  if (!Array.isArray(days) || days.length < 1 || days.length > ANALYTICS_V2_CATALOG_RECOMPUTE_LIMIT
    || days.some((day, i) => !isAnalyticsV2Day(day) || (i > 0 && day <= days[i - 1]!))
    || !Number.isSafeInteger(nowMs) || nowMs < 0) return fail("ANALYTICS_V2_RUN_INVALID", "catalogReplaySource");
  const started = Date.now(), s = quotedSchema(schema);
  const check = () => {
    const elapsed = Date.now() - started;
    if (!collectOwners && elapsed > (days.length > 1 ? MAX_REPLAY_MULTIDAY_READ_MS : MAX_REPLAY_SOURCE_MS))
      throw new CatalogReplayReadBudgetError();
    if (elapsed > MAX_REPLAY_SOURCE_MS) fail("ANALYTICS_V2_CATALOG_REPLAY_SOURCE_UNAVAILABLE");
  };
  // Check between ordinary fingerprint queries. Never interrupt a savepoint
  // group or transaction-local setting restoration. If a query fails, let the
  // fingerprint reader finish its existing recovery and propagate its error.
  const openGroup = analyticsV2Statement("snapshot.control", "SAVEPOINT analytics_v2_expansion");
  const closeGroup = analyticsV2Statement("snapshot.control", "RELEASE SAVEPOINT analytics_v2_expansion");
  let inSavepoint = false;
  const fingerprintClient: PostgresClient = {
    query: async <Row extends object>(statement: string, values?: unknown[]) => {
      // Consecutive groups can account for most of a dense owner's work.
      // Check before each new group, never inside one or during cleanup.
      const control = typeof statement === "string" && statement.startsWith("/* analytics_v2:snapshot.");
      if ((!control || statement === openGroup) && !inSavepoint) check();
      const result = await client.query<Row>(statement, values);
      if (statement === openGroup) inSavepoint = true;
      // A recovered group must resume budget checks after its release.
      if (statement === closeGroup) inSavepoint = false;
      return result;
    },
    release: (discard?: boolean) => client.release(discard),
  };
  const listing = await listAnalyticsV2OwnersFromClient(client, schema, nowMs);
  if (listing.owners.length > MAX_REPLAY_SOURCE_OWNERS) return fail("ANALYTICS_V2_CATALOG_REPLAY_SOURCE_UNAVAILABLE");
  // A terminal receipt for a currently eligible digest is inconsistent.
  // Restrict the lookup to this roster so an erased historical identity never
  // blocks an independently enrolled owner with a fresh digest.
  if (listing.owners.length > 0) {
    const receipts = await client.query(`SELECT 1 FROM ${s}.storage_owner_erasure_receipts
      WHERE owner_digest=ANY($1::text[]) LIMIT 1`, [listing.owners.map(owner => owner.ownerDigest)]);
    if (receipts.rows.length > 0) return fail("ANALYTICS_V2_CATALOG_REPLAY_SOURCE_UNAVAILABLE");
  }
  const exclusions = await readAnalyticsV2ExclusionsFromClient(client, schema);
  const heads = await client.query(`SELECT p.day::text,p.revision,p.payload_sha256::text,p.run_id::text,p.kernel_id,
      p.manifest_version,EXISTS(SELECT 1 FROM ${s}.${T.ownerSetBootstrap} b WHERE b.day=p.day) AS recorded
    FROM ${s}.${T.publishedDaily} p WHERE p.day=ANY($1::date[]) ORDER BY p.day`, [days]);
  const members = await client.query(`SELECT m.day::text,m.owner_digest,c.version,c.devices,c.values_sha256::text,
      c.run_id::text,c.kernel_id,c.manifest_version
    FROM ${s}.${T.dailyOwnerSets} m
    LEFT JOIN LATERAL (SELECT version,devices,values_sha256,run_id,kernel_id,manifest_version
      FROM ${s}.${T.dailyContributions} c WHERE c.day=m.day AND c.owner_digest=m.owner_digest
      ORDER BY version DESC LIMIT 1) c ON true
    WHERE m.day=ANY($1::date[]) ORDER BY m.day,m.owner_digest COLLATE "C" LIMIT 100001`, [days]);
  if (members.rows.length > 100_000) return fail("ANALYTICS_V2_CATALOG_REPLAY_SOURCE_UNAVAILABLE");
  const owners = [...listing.owners].sort((a, b) => a.ownerDigest < b.ownerDigest ? -1 : a.ownerDigest > b.ownerDigest ? 1 : 0);
  let digest = await sha256Hex(canonicalJson(["catalog-replay-source-v1", nowMs, days, heads.rows, members.rows,
    exclusions.sha256, listing.correctionRuntimeActive, listing.unlinked]));
  // Split distant dates to the occurrence reader's supported range. Every
  // active owner participates, including owners absent from the prior head.
  const ranges: string[][] = [];
  for (const day of days) {
    const range = ranges.at(-1);
    if (!range || (Date.parse(day) - Date.parse(range[0]!)) / 86_400_000 >= MAX_ANALYTICS_V2_OCCURRENCE_DAYS) {
      ranges.push([day]);
    } else range.push(day);
  }
  const evidenceOwners = new Map(days.map(day => [day, [] as string[]]));
  let evidenceOwnerDays = 0;
  for (const owner of owners) {
    check();
    inSavepoint = false;
    const selected: [string, string | null][] = [];
    for (const range of ranges) {
      const fingerprints = await readOwnerDayFingerprintsFromClient(fingerprintClient, schema, nowMs, {
        ownerDigest: owner.ownerDigest, fromDay: range[0]!, throughDay: range.at(-1)!,
        maxCandidates: MAX_REPLAY_SOURCE_CANDIDATES,
      });
      for (const day of range) {
        const fingerprint = fingerprints.get(day) ?? null;
        selected.push([day, fingerprint]);
        if (collectOwners && owner.source === "effective" && fingerprint !== null
          && !analyticsV2ExcludedOn(exclusions.activeByParticipant.get(owner.participantId), day)) {
          if (++evidenceOwnerDays > 100_000) return fail("ANALYTICS_V2_CATALOG_REPLAY_SOURCE_UNAVAILABLE");
          evidenceOwners.get(day)!.push(owner.ownerDigest);
        }
      }
    }
    digest = await sha256Hex(canonicalJson([digest, owner, selected]));
  }
  check();
  return { digest, evidenceOwners };
}
