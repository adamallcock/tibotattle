/**
 * analytics_v2 store, saved owner sets (E-OWNERSET; engine v2 design section
 * 6.1-6.3, staged migration analytics_v2_owner_sets).
 *
 * Inside the run's write transaction (store.ts writeRunOutputs), after the
 * heads are published, each PUBLISHED candidate records its owner set, and
 * so does an UNCHANGED candidate whose day has no recorded set (an
 * unrecorded head, published by an image without saved owner sets: it is
 * adopted at its current revision, provenance 4):
 *
 *  1. the day's stored set and each member's current contribution are read
 *     FOR UPDATE, with the day's receipt. The fold must have used exactly
 *     that set: every stored member appears among the candidate's members (a
 *     set only grows), a retained or saved member names its current version,
 *     an excluded member is stored, a candidate names its first recording
 *     (`bootstrap`) exactly when the day has no receipt, and an adoption (4)
 *     exactly when the day had a head before this run. Anything else refuses
 *     the whole run with ANALYTICS_V2_OWNER_SET_CHANGED (nothing is written);
 *  2. a computed member not yet in the set is added (first_revision = the
 *     publication's revision; the first recording's provenance, or 1 when it
 *     joins a recorded set) with its contribution version 1;
 *  3. a computed member already in the set appends version n + 1 when its
 *     values or devices differ from version n, and nothing otherwise;
 *  4. a first recording writes the day's receipt (its provenance, size and,
 *     for 2 or 3, the frozen export's count, digest and window).
 * Any other unchanged day, and a blocked day, records nothing: the stored
 * contributions are always the ones its head was folded from.
 *
 * first_revision is the revision writeAnalyticsV2PublishedDaily assigned
 * through nextPublishedRevision, the single publication helper, or for an
 * adoption the head's own revision (no new revision is minted).
 *
 * Errors carry closed codes and a field path at most; never a value.
 */

import type { PostgresClient } from "../postgres-client";
import {
  ANALYTICS_V2_OWNER_SET_PROVENANCE,
  ANALYTICS_V2_TABLES,
  type AnalyticsV2Day,
  type AnalyticsV2OwnerSetSummary,
  type AnalyticsV2OwnerSetWriteSummary,
} from "./contract";
import type { AnalyticsV2RunStamp } from "./kernel";
import { analyticsV2ContributionDigests } from "./owner-sets";
import {
  fail,
  insertRecordset,
  relation,
  rowsOf,
  sortedDays,
  type PreparedDailyCandidate,
} from "./store-run";

interface StoredMemberRow {
  readonly day: unknown;
  readonly owner_digest: unknown;
  readonly version: unknown;
  readonly devices: unknown;
  readonly values_sha256: unknown;
}

interface StoredMember {
  readonly version: number;
  readonly devices: number;
  readonly valuesSha256: string;
}

function changed(field: string): never {
  return fail("ANALYTICS_V2_OWNER_SET_CHANGED", field);
}

/** Preserve genuine saved-version inputs before the caller replaces mutable owner-days. */
export async function preserveAnalyticsV2ContributionPriceInputs(client: PostgresClient, schema: string,
  computedOwners: readonly string[], ownerDayFromDay: AnalyticsV2Day, retainedDays: readonly AnalyticsV2Day[] = []): Promise<void> {
  if (computedOwners.length === 0) return;
  const tables = ANALYTICS_V2_TABLES;
  // A saved version can outlive the mutable owner-day without changing its
  // values. Preserve its original codec bytes and stamps before the cascade;
  // a later run with merely equal totals is never an association proof.
  const candidates = `SELECT c.day,c.owner_digest,c.version,c.values_sha256,
      p.projection_version,p.codec,p.inputs,p.inputs_sha256,p.inputs_sha256 AS source_inputs_sha256,
      p.input_events,c.run_id,c.price_kernel_id AS kernel_id
    FROM ${relation(schema, tables.ownerDay)} d
    JOIN ${relation(schema, tables.ownerDayPrice)} p ON p.day=d.day AND p.owner_digest=d.owner_digest
      AND p.run_id=d.run_id AND p.kernel_id=d.kernel_id AND p.manifest_version=d.manifest_version
    JOIN ${relation(schema, tables.dailyContributions)} c ON c.day=d.day AND c.owner_digest=d.owner_digest
      AND c.run_id=p.run_id AND c.price_kernel_id=p.kernel_id AND c.manifest_version=p.manifest_version
      AND c.daily_values=d.daily
    WHERE d.owner_digest=ANY($1::text[]) AND d.day >= $2::date AND d.day <> ALL($3::date[])`;
  const archive = relation(schema, tables.contributionPriceInputs);
  const scope = [computedOwners, ownerDayFromDay, retainedDays];
  await client.query(`INSERT INTO ${archive}
    (day,owner_digest,version,values_sha256,projection_version,codec,inputs,inputs_sha256,
     source_inputs_sha256,input_events,run_id,kernel_id)
    ${candidates}
    ON CONFLICT (day,owner_digest,version) DO NOTHING`, scope);
  // An existing archive is immutable. Accept an identical prior copy only;
  // a conflict aborts the caller's transaction before any derived deletion.
  const checked = rowsOf<{ conflict: unknown }>(await client.query(`SELECT EXISTS (
    SELECT 1 FROM (${candidates}) candidate
    LEFT JOIN ${archive} saved USING(day,owner_digest,version)
    WHERE (saved.values_sha256,saved.projection_version,saved.codec,saved.inputs,saved.inputs_sha256,
      saved.source_inputs_sha256,saved.input_events,saved.run_id,saved.kernel_id)
      IS DISTINCT FROM
      (candidate.values_sha256,candidate.projection_version,candidate.codec,candidate.inputs,candidate.inputs_sha256,
      candidate.source_inputs_sha256,candidate.input_events,candidate.run_id,candidate.kernel_id)
    ) AS conflict`, scope), "ANALYTICS_V2_WRITE_FAILED");
  if (checked.length !== 1 || checked[0]?.conflict !== false) {
    fail("ANALYTICS_V2_STATE_INVALID", "contributionPriceInputs");
  }
}

/**
 * Record the owner sets and contributions of the published candidates (see
 * the module comment); returns the run's owner-set write summary.
 */
export async function writeAnalyticsV2OwnerSets(client: PostgresClient, schema: string,
  candidates: readonly PreparedDailyCandidate[], publication: {
    readonly revisions: ReadonlyMap<AnalyticsV2Day, number>;
    readonly priorRevisions: ReadonlyMap<AnalyticsV2Day, number>;
  }, fold: AnalyticsV2OwnerSetSummary, runId: string, stamp: AnalyticsV2RunStamp,
  changedOwners?: ReadonlyMap<string, ReadonlySet<string>>): Promise<AnalyticsV2OwnerSetWriteSummary> {
  const tables = ANALYTICS_V2_TABLES;
  const { revisions, priorRevisions } = publication;
  // Published days, and unchanged days whose set is first recorded (adopted).
  const recording = candidates.filter((candidate) => revisions.has(candidate.day) || candidate.bootstrap !== null);
  const days = recording.map((candidate) => candidate.day);
  const stored = new Map<AnalyticsV2Day, Map<string, StoredMember>>(days.map((day) => [day, new Map()]));
  const bootstrapped = new Set<AnalyticsV2Day>();
  if (days.length > 0) {
    for (const row of rowsOf<StoredMemberRow>(await client.query(
      `SELECT to_char(member.day, 'YYYY-MM-DD') AS day, member.owner_digest,
              current.version, current.devices, current.values_sha256::text AS values_sha256
         FROM ${relation(schema, tables.dailyOwnerSets)} member
         LEFT JOIN LATERAL (
           SELECT contribution.version, contribution.devices, contribution.values_sha256
             FROM ${relation(schema, tables.dailyContributions)} contribution
            WHERE contribution.day = member.day AND contribution.owner_digest = member.owner_digest
            ORDER BY contribution.version DESC LIMIT 1) current ON true
        WHERE member.day = ANY($1::date[])
        ORDER BY member.day, member.owner_digest
        FOR UPDATE OF member`,
      [days],
    ), "ANALYTICS_V2_WRITE_FAILED")) {
      const members = typeof row.day === "string" ? stored.get(row.day) : undefined;
      if (members === undefined || typeof row.owner_digest !== "string" || members.has(row.owner_digest)
          || typeof row.version !== "number" || !Number.isSafeInteger(row.version) || row.version < 1
          || typeof row.devices !== "number" || !Number.isSafeInteger(row.devices) || row.devices < 1
          || typeof row.values_sha256 !== "string") {
        fail("ANALYTICS_V2_STATE_INVALID", "dailyOwnerSets");
      }
      members.set(row.owner_digest, { version: row.version, devices: row.devices, valuesSha256: row.values_sha256 });
    }
    for (const row of rowsOf<{ day: unknown }>(await client.query(
      `SELECT to_char(day, 'YYYY-MM-DD') AS day FROM ${relation(schema, tables.ownerSetBootstrap)}
        WHERE day = ANY($1::date[]) ORDER BY day FOR UPDATE`,
      [days],
    ), "ANALYTICS_V2_WRITE_FAILED")) {
      if (typeof row.day !== "string" || !stored.has(row.day)) fail("ANALYTICS_V2_STATE_INVALID", "ownerSetBootstrap");
      bootstrapped.add(row.day);
    }
  }

  const kernelId = stamp.kernel.kernelId;
  const manifestVersion = stamp.manifestVersion;
  const setRows: unknown[] = [];
  const contributionRows: unknown[] = [];
  const bootstrapRows: unknown[] = [];
  const verifiedDays: AnalyticsV2Day[] = [];
  const disclosedDays: AnalyticsV2Day[] = [];
  const adoptedDays: AnalyticsV2Day[] = [];
  for (const candidate of recording) {
    const day = candidate.day;
    // An adoption keeps the head's revision; a publication takes its new one.
    const revision = revisions.get(day) ?? priorRevisions.get(day);
    if (revision === undefined) changed("dailyCandidates.bootstrap");
    const members = stored.get(day)!;
    const named = new Set(candidate.members.map((member) => member.ownerDigest));
    // A set only grows: the fold must have read every stored member.
    for (const ownerDigest of members.keys()) if (!named.has(ownerDigest)) changed("dailyCandidates.members");
    // A first recording exactly when the day has no receipt (then it has no
    // member either), and an adoption exactly when it had a head.
    if ((candidate.bootstrap !== null) === (members.size > 0 || bootstrapped.has(day))
        || (candidate.bootstrap !== null && (candidate.bootstrap.provenance === ANALYTICS_V2_OWNER_SET_PROVENANCE.adopted)
          !== priorRevisions.has(day))) {
      changed("dailyCandidates.bootstrap");
    }
    const provenance = candidate.bootstrap?.provenance ?? ANALYTICS_V2_OWNER_SET_PROVENANCE.published;
    for (const member of candidate.members) {
      const current = members.get(member.ownerDigest);
      if (member.origin !== "computed") {
        if (current === undefined) changed("dailyCandidates.members");
        if (member.origin !== "excluded" && member.savedVersion !== current!.version) {
          changed("dailyCandidates.members.savedVersion");
        }
        continue;
      }
      const digests = await analyticsV2ContributionDigests(member.values);
      const sourceChanged = changedOwners?.get(day)?.has(member.ownerDigest) === true;
      if (sourceChanged && !revisions.has(day)) changed("dailyCandidates.revision");
      if (!sourceChanged && current !== undefined && current.valuesSha256 === digests.valuesSha256 && current.devices === member.devices) {
        continue;
      }
      if (current === undefined) {
        setRows.push({ day, owner_digest: member.ownerDigest, first_revision: revision, provenance, run_id: runId,
          kernel_id: kernelId, manifest_version: manifestVersion });
      }
      const values = member.values as Record<string, unknown>;
      contributionRows.push({
        day,
        owner_digest: member.ownerDigest,
        version: (current?.version ?? 0) + 1,
        evidence_fp: null,
        daily_values: values,
        values_schema: values.schemaVersion,
        values_sha256: digests.valuesSha256,
        stable_values_sha256: digests.stableValuesSha256,
        devices: member.devices,
        price_basis_id: null,
        price_kernel_id: kernelId,
        first_revision: revision,
        run_id: runId,
        kernel_id: kernelId,
        manifest_version: manifestVersion,
      });
    }
    if (candidate.bootstrap !== null) {
      const bootstrap = candidate.bootstrap;
      bootstrapRows.push({ day, provenance: bootstrap.provenance, set_size: candidate.members.length,
        frozen_participants: bootstrap.frozenParticipants, frozen_export_sha256: bootstrap.frozenExportSha256,
        frozen_from_day: bootstrap.frozenFromDay, frozen_through_day: bootstrap.frozenThroughDay,
        first_revision: revision, run_id: runId, kernel_id: kernelId, manifest_version: manifestVersion });
      if (bootstrap.provenance === ANALYTICS_V2_OWNER_SET_PROVENANCE.cutoverVerified) verifiedDays.push(day);
      else if (bootstrap.provenance === ANALYTICS_V2_OWNER_SET_PROVENANCE.cutoverDisclosed) disclosedDays.push(day);
      else if (bootstrap.provenance === ANALYTICS_V2_OWNER_SET_PROVENANCE.adopted) adoptedDays.push(day);
    }
  }

  // The receipts first: a set row's day must have one (checked at commit).
  await insertRecordset(client,
    `INSERT INTO ${relation(schema, tables.ownerSetBootstrap)}
       (day, provenance, set_size, frozen_participants, frozen_export_sha256, frozen_from_day, frozen_through_day,
        first_revision, run_id, kernel_id, manifest_version)
     SELECT day, provenance, set_size, frozen_participants, frozen_export_sha256, frozen_from_day, frozen_through_day,
            first_revision, run_id, kernel_id, manifest_version
       FROM jsonb_to_recordset($1::jsonb)
         AS row(day date, provenance smallint, set_size integer, frozen_participants integer,
                frozen_export_sha256 text, frozen_from_day date, frozen_through_day date, first_revision integer,
                run_id uuid, kernel_id smallint, manifest_version integer)`,
    bootstrapRows, "ownerSetBootstrap");
  await insertRecordset(client,
    `INSERT INTO ${relation(schema, tables.dailyOwnerSets)}
       (day, owner_digest, first_revision, provenance, run_id, kernel_id, manifest_version)
     SELECT day, owner_digest, first_revision, provenance, run_id, kernel_id, manifest_version
       FROM jsonb_to_recordset($1::jsonb)
         AS row(day date, owner_digest text, first_revision integer, provenance smallint, run_id uuid,
                kernel_id smallint, manifest_version integer)`,
    setRows, "dailyOwnerSets");
  await insertRecordset(client,
    `INSERT INTO ${relation(schema, tables.dailyContributions)}
       (day, owner_digest, version, evidence_fp, daily_values, values_schema, values_sha256, stable_values_sha256,
        devices, price_basis_id, price_kernel_id, first_revision, run_id, kernel_id, manifest_version)
     SELECT day, owner_digest, version, evidence_fp, daily_values, values_schema, values_sha256, stable_values_sha256,
            devices, price_basis_id, price_kernel_id, first_revision, run_id, kernel_id, manifest_version
       FROM jsonb_to_recordset($1::jsonb)
         AS row(day date, owner_digest text, version integer, evidence_fp text, daily_values jsonb,
                values_schema text, values_sha256 text, stable_values_sha256 text, devices integer,
                price_basis_id integer, price_kernel_id smallint, first_revision integer, run_id uuid,
                kernel_id smallint, manifest_version integer)`,
    contributionRows, "dailyContributions");
  // Preserve only genuine same-run/kernel input associations when this
  // publication appends a version. A legacy caller without a price row
  // cannot invent one from daily sums; later repricing explicitly refuses it.
  if (contributionRows.length > 0) {
    await client.query(`INSERT INTO ${relation(schema, "analytics_v2_contribution_price_inputs")}
      (day,owner_digest,version,values_sha256,projection_version,codec,inputs,inputs_sha256,
       source_inputs_sha256,input_events,run_id,kernel_id)
      SELECT c.day,c.owner_digest,c.version,c.values_sha256,p.projection_version,p.codec,p.inputs,p.inputs_sha256,
        p.inputs_sha256,p.input_events,c.run_id,c.price_kernel_id
      FROM ${relation(schema,tables.dailyContributions)} c
      JOIN ${relation(schema,tables.ownerDayPrice)} p ON p.day=c.day AND p.owner_digest=c.owner_digest
        AND p.run_id=c.run_id AND p.kernel_id=c.price_kernel_id
      WHERE c.run_id=$1::uuid
        AND EXISTS(SELECT 1 FROM jsonb_to_recordset($2::jsonb) AS key(day date,owner_digest text,version integer)
          WHERE key.day=c.day AND key.owner_digest=c.owner_digest AND key.version=c.version)
      ON CONFLICT DO NOTHING`, [runId,JSON.stringify(contributionRows.map((raw) => {
        const row = raw as { day: string; owner_digest: string; version: number };
        return { day: row.day,owner_digest: row.owner_digest,version: row.version };
      }))]);
  }
  return Object.freeze({
    ...fold,
    membersAdded: setRows.length,
    contributionVersions: contributionRows.length,
    daysRecorded: bootstrapRows.length,
    bootstrapVerifiedDays: Object.freeze(sortedDays(verifiedDays)),
    bootstrapDisclosedDays: Object.freeze(sortedDays(disclosedDays)),
    bootstrapAdoptedDays: Object.freeze(sortedDays(adoptedDays)),
  });
}
