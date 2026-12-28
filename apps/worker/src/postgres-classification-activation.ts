// The classification proof that runs inside a domain activation transaction.
// It is kept apart from postgres-classification-links.ts on purpose: the
// analytics kernel's compute closure hashes every file the overlay readers
// import, so proof-only changes here no longer require a new kernel.
import { canonicalTelemetryV11Json, type TelemetryV11Record, type TelemetryV12Record } from "@app-usagemonitor/telemetry-contract";
import { sha256Hex } from "./crypto";
import { prepareAnalyticsReplayUsageCorrectionAssertion } from "./telemetry-usage-reconciliation";
import { quotePostgresIdentifier, type PostgresClient } from "./postgres-client";
import { decodeTypedTelemetryId, encodeTypedTelemetryId } from "./typed-telemetry-codec";
import { telemetryV11LegacyProjection } from "./telemetry-v11-compatibility";
import { telemetryV12AnalyticalProjection } from "./telemetry-v12-compatibility";
import {
  POSTGRES_CLASSIFICATION_CORRECTION_METHOD_V2, PostgresClassificationCorrectionError, preparePostgresClassificationCorrection,
  type PostgresClassificationCorrection, type PostgresClassificationFormat, type PostgresClassificationStream,
} from "./postgres-classification-correction";
import {
  readPostgresClassificationRecords, readPostgresClassificationHeaderProofs,
  type PostgresClassificationHeader, type PostgresClassificationRecord,
} from "./postgres-classification-records";
import { PAGE, HEX, fail, t, hex, number, readLinks, resolveLinks, type LinkRow } from "./postgres-classification-links";
// The occurrence reader's own retained v1.2 authorization scope. Importing it
// here leaves the kernel closure unchanged: no closure file imports this module.
import { v12RetainedAuthorizationScopeSql } from "./analytics-v2/owners";
import type { TelemetryActivationFailureStage } from "./telemetry-activation-observation";

const CLASSIFICATION_WORK_MEM = "64MB";
// The v1.1 and v1.2 storage contracts admit at most 200 records per chunk. One
// statement therefore copies at most 102,400 records, even for a single day.
const CHUNKS_PER_BATCH = 512;

export interface PostgresClassificationActivation {
  /** Owner reconciliation only. Refusal evidence for cross-day sessions,
   * never a candidate, accepted source, or basis for a correction link. */
  readonly deferredDays?: readonly { readonly day: string; readonly manifestId: string }[];
  readonly participantId: string; readonly deviceId: string; readonly format: 11 | 12;
  readonly previousGenerationId: string | null; readonly generationId: string;
  readonly predecessorTokenHash: string; readonly inputRevision: number;
  readonly manifestDigest: string;
  readonly days: readonly { readonly day: string; readonly manifestId: string; readonly manifestDigest?: string }[];
  readonly predecessorDays?: readonly { readonly day:string;readonly manifestId:string;readonly manifestDigest:string }[];
  /**
   * S-ORIGIN F4 intake: the Codex model ids (provider openai_codex) of the
   * pinned catalog manifest, read from the origin binding's snapshot by the
   * host. A classification-correction-v2 link is written only where v1
   * refuses, v2 proves, and the comparable after-model is "unknown" or in
   * this set. Absent or empty (compiled, faulted or unread binding) the
   * activation behaves exactly as v1 alone: every v1 refusal still refuses.
   */
  readonly catalogedCodexModelIds?: ReadonlySet<string>;
}

/**
 * The host adapter the v1.1 and v1.2 domains take (S-ORIGIN F4 intake). The
 * host (S12b) reads the origin catalog binding's snapshot: the bound pinned
 * manifest's Codex ids, otherwise an empty set. Two origin instances may
 * answer differently for one refresh interval; either answer is valid,
 * because a refusal is retried.
 */
export interface PostgresClassificationCatalog {
  catalogedCodexModelIds(): ReadonlySet<string>;
}

/** A domain factory's optional adapter, refused at composition when malformed. */
export function postgresClassificationCatalogOption(value: unknown): PostgresClassificationCatalog | undefined {
  if (value === undefined) return undefined;
  if (value === null || typeof value !== "object"
      || typeof (value as { catalogedCodexModelIds?: unknown }).catalogedCodexModelIds !== "function") {
    throw new TypeError("POSTGRES_CLASSIFICATION_CATALOG_INVALID");
  }
  return value as PostgresClassificationCatalog;
}

const NO_CATALOGED_CODEX_MODEL_IDS: ReadonlySet<string> = Object.freeze(new Set<string>());

/** The closed shape a host's catalog adapter must hand the activation. */
function catalogedCodexModelIds(input: PostgresClassificationActivation): ReadonlySet<string> {
  const value = input.catalogedCodexModelIds;
  if (value === undefined) return NO_CATALOGED_CODEX_MODEL_IDS;
  if (!(value instanceof Set) || [...value].some(id => typeof id !== "string")) {
    throw new TypeError("POSTGRES_CLASSIFICATION_CATALOG_INVALID");
  }
  return value;
}

/**
 * v1 first; where v1 refuses, v2 under the intake rule; otherwise the v1
 * refusal stands (409 at both domains, retried by the client). Readers
 * re-prove a stored link with its own method only (postgres-classification-links.ts).
 */
async function prepareAdmittedCorrection(input: {
  readonly beforeFormat: PostgresClassificationFormat; readonly afterFormat: PostgresClassificationFormat;
  readonly stream: PostgresClassificationStream; readonly beforeRecordJson: string; readonly afterRecordJson: string;
  readonly beforeParserVersion?: string | null; readonly afterParserVersion?: string | null;
}, cataloged: ReadonlySet<string>): Promise<PostgresClassificationCorrection | null> {
  try {
    return await preparePostgresClassificationCorrection(input);
  } catch (refusal) {
    if (!(refusal instanceof PostgresClassificationCorrectionError) || cataloged.size === 0) throw refusal;
    let proof: PostgresClassificationCorrection | null;
    try {
      proof = await preparePostgresClassificationCorrection({ ...input, method: POSTGRES_CLASSIFICATION_CORRECTION_METHOD_V2 });
    } catch (error) {
      if (error instanceof PostgresClassificationCorrectionError) throw refusal;
      throw error;
    }
    const modelId = proof?.comparableAfter.modelId ?? null;
    if (!proof || proof.methodVersion !== POSTGRES_CLASSIFICATION_CORRECTION_METHOD_V2
        || modelId === null || (modelId !== "unknown" && !cataloged.has(modelId))) throw refusal;
    return proof;
  }
}

/** Typed refusal boundaries translated by the owning activation domain. */
export type PostgresClassificationActivationRefusalPhase = "rekey" | "classification" | "session_closure";
export class PostgresClassificationActivationRefusalError extends PostgresClassificationCorrectionError {
  constructor(readonly phase: PostgresClassificationActivationRefusalPhase, readonly rekeyThroughDay?: string) { super(); }
}

/** A PostgreSQL date rendered for a v1.2 refusal must be a real UTC day. */
function rekeyDay(value: unknown): string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/u.test(value) || value.startsWith("0000-")) fail();
  const instant = Date.parse(`${value}T00:00:00.000Z`);
  if (!Number.isFinite(instant) || new Date(instant).toISOString().slice(0, 10) !== value) fail();
  return value;
}

type FailureStageContext = {
  readonly client: PostgresClient;
  run<T>(stage: TelemetryActivationFailureStage, operation: () => Promise<T>): Promise<T>;
};

/** Per-activation query-stage attribution. Only rejected SQL calls report a
 * stage; JavaScript refusals and successful queries cannot inherit one. */
function failureStageContext(client: PostgresClient,
  onFailureStage?: (stage: TelemetryActivationFailureStage) => void): FailureStageContext {
  let current: TelemetryActivationFailureStage | null = null;
  const trackedClient: PostgresClient = {
    query: async <Row extends object>(text: string, values?: unknown[]) => {
      try {
        return await client.query<Row>(text, values);
      } catch (error) {
        if (current !== null) {
          try { onFailureStage?.(current); } catch { /* diagnostics cannot change the query result */ }
        }
        throw error;
      }
    },
    release: (discard?: boolean) => client.release(discard),
  };
  return {
    client: trackedClient,
    async run<T>(stage: TelemetryActivationFailureStage, operation: () => Promise<T>): Promise<T> {
      const previous = current;
      current = stage;
      try { return await operation(); }
      finally { current = previous; }
    },
  };
}

/** Apply v1.1 membership once per chunk. A candidate names the submitting
 * device's READY days. Historical comparisons include every receipt-backed
 * generation on every device, even if several generations reuse a day.
 * A typed day needs both its manifest membership and an allocation per
 * chunk (0033/0060). Once the typed runtime is qualified, every chunk
 * must be counted even if both mappings are missing. Before qualification
 * either mapping still requires the full proof. */
function v11ChunkScope(s: string, candidate: boolean): string {
  const scope = candidate
    ? `SELECT day.manifest_id, $3::text AS device_id FROM candidate_days day
        JOIN ${t(s,"telemetry_v11_day_manifests")} manifest ON manifest.id=day.manifest_id
       WHERE manifest.participant_id=$2 AND manifest.device_id=$3
         AND manifest.state='ready' AND manifest.chunk_day=day.day`
    : `SELECT DISTINCT day.manifest_id, receipt.device_id
        FROM ${t(s,"telemetry_v11_domains")} generation
        JOIN ${t(s,"storage_v11_event_sources")} receipt ON receipt.generation_id=generation.id
        JOIN ${t(s,"telemetry_v11_domain_days")} day ON day.generation_id=generation.id
        JOIN ${t(s,"telemetry_v11_day_manifests")} manifest ON manifest.id=day.manifest_id
       WHERE generation.participant_id=$2 AND receipt.participant_id=$2 AND manifest.participant_id=$2
         AND manifest.device_id=receipt.device_id AND manifest.state='ready'`;
  return `WITH selected AS MATERIALIZED (${scope}), devices AS MATERIALIZED (
      SELECT device.id, ${t(s,"typed_legacy_admission_decode_id")}(device.original_id) AS device_id
        FROM ${t(s,"typed_telemetry_owner_memberships")} membership
        JOIN ${t(s,"typed_telemetry_devices")} device ON device.namespace_id=membership.namespace_id
         AND device.owner_id=membership.owner_id
       WHERE membership.source_format=11 AND membership.participant_id=$2)
    SELECT typed.id, member.typed_manifest_id AS manifest_id, device.device_id, chunk.record_count,
           allocation.first_source_row_id,
           (row_number() OVER (ORDER BY allocation.first_source_row_id,chunk.id) - 1) / ${CHUNKS_PER_BATCH} AS batch
      FROM selected
      JOIN ${t(s,"telemetry_v11_chunks")} chunk ON chunk.manifest_id=selected.manifest_id
      LEFT JOIN ${t(s,"typed_v11_chunk_allocations")} allocation ON allocation.chunk_id=chunk.id
      LEFT JOIN ${t(s,"typed_v11_manifest_memberships")} member ON member.manifest_id=chunk.manifest_id
      LEFT JOIN ${t(s,"typed_telemetry_chunks")} typed ON typed.namespace_id=allocation.namespace_id
       AND typed.format=11 AND typed.original_id=allocation.chunk_original
       AND typed.manifest_id=member.typed_manifest_id AND allocation.record_count=chunk.record_count
      LEFT JOIN devices device ON device.id=typed.device_id AND device.device_id=selected.device_id
       AND chunk.device_id=device.device_id AND chunk.participant_id=$2
     WHERE member.manifest_id IS NOT NULL OR allocation.chunk_id IS NOT NULL
        OR EXISTS (SELECT 1 FROM ${t(s,"typed_v11_admission_state")} state
                    WHERE state.id=1 AND state.runtime_contract_version=1)`;
}

/** Page the same proof -> chunk -> allocation -> membership relationship as
 * typed_v11_record_admissions. Use the chunk index before looking up payload
 * columns. The record foreign keys tie its owner and device to this chunk.
 * Keep only the id predicate inside the record lookup. Without statistics,
 * PostgreSQL can otherwise scan an entire manifest for every proof row. */
function v11BatchSql(s: string): string {
  return `SELECT record.id,record.stream,record.occurrence_id,record.observed_at_ms,record.observed_day,
      record.canonical_digest,record.provider_id,usage.model_id,session.value AS session_id,chunk.device_id AS source_device_id
    FROM ${work("v11_chunks")} chunk
    JOIN LATERAL (
      SELECT typed_record_id,manifest_key FROM ${t(s,"typed_v11_record_proofs")}
      WHERE chunk_key=chunk.id OFFSET 0
    ) proof ON proof.manifest_key=chunk.manifest_id
    JOIN LATERAL (
      SELECT id,stream,occurrence_id,observed_at_ms,observed_day,canonical_digest,provider_id,
             format,chunk_id,manifest_id,source_row_id
        FROM ${t(s,"typed_telemetry_records")}
       WHERE id=proof.typed_record_id OFFSET 0
    ) record ON record.format=11 AND record.chunk_id=chunk.id AND record.manifest_id=chunk.manifest_id
      AND record.source_row_id>=chunk.first_source_row_id
      AND record.source_row_id<chunk.first_source_row_id+chunk.record_count
    LEFT JOIN LATERAL (
      SELECT model_id,session_id FROM ${t(s,"typed_telemetry_usage")} WHERE record.stream=1 AND record_id=record.id OFFSET 0
    ) usage ON true
    LEFT JOIN LATERAL (
      SELECT value FROM ${t(s,"typed_telemetry_identifiers")} WHERE id=usage.session_id OFFSET 0
    ) session ON true
    WHERE chunk.batch=$1::bigint AND chunk.device_id IS NOT NULL`;
}

function v12HeadManifests(s: string, participant: "$2" | "$3"): string {
  return `SELECT day.manifest_id FROM ${t(s,"telemetry_v12_domain_heads")} head
    JOIN ${t(s,"telemetry_v12_domain_days")} day ON day.generation_id=head.generation_id
    WHERE head.participant_id=${participant}`;
}

/** There is one head per participant. The reader also sees older accepted
 * generations on retained devices, even after a different device publishes.
 * Include those, the submitting device's history and pinned predecessor.
 * Select each chunk once even when multiple generations reference it. */
function v12ChunkScope(s: string, candidate: boolean): string {
  if (candidate) return `SELECT chunk.id,chunk.device_id,chunk.manifest_id,chunk.record_count
    FROM ${t(s,"telemetry_v12_chunks")} chunk
    JOIN candidate_days day ON day.manifest_id=chunk.manifest_id
    JOIN ${t(s,"telemetry_v12_day_manifests")} manifest ON manifest.id=chunk.manifest_id
    WHERE chunk.participant_id=$2 AND chunk.device_id=$3
      AND manifest.state='ready' AND manifest.chunk_day=day.day`;
  return `WITH retained_manifests AS MATERIALIZED (
      ${v12HeadManifests(s,"$2")}
      UNION
      SELECT day.manifest_id FROM ${t(s,"telemetry_v12_domains")} prior
        JOIN ${t(s,"telemetry_v12_domain_days")} day ON day.generation_id=prior.id
       WHERE prior.participant_id=$2 AND (prior.device_id=$3 OR prior.device_id=ANY($4::text[])))
    SELECT chunk.id,chunk.device_id,chunk.manifest_id,chunk.record_count
    FROM ${t(s,"telemetry_v12_chunks")} chunk
    JOIN ${t(s,"telemetry_v12_day_manifests")} retained_manifest ON retained_manifest.id=chunk.manifest_id
    WHERE chunk.participant_id=$2 AND (
      chunk.manifest_id IN (SELECT manifest_id FROM retained_manifests)
      OR (chunk.device_id=$3 AND retained_manifest.participant_id=$2 AND retained_manifest.device_id=$3 AND retained_manifest.state='ready'
        AND (retained_manifest.id,retained_manifest.manifest_digest,retained_manifest.chunk_day)
          IN (SELECT manifest_id,manifest_digest,day FROM predecessor_days)))`;
}

/** Keep each batch on indexed chunk and usage lookups. Without the
 * lateral fences a hash join can rescan all retained history for each batch. */
function v12BatchSql(s: string): string {
  return `SELECT record.id,CASE record.stream WHEN 'usage' THEN 1 WHEN 'session' THEN 3 ELSE 2 END AS stream,
      record.occurrence_id,record.observed_at_ms,record.observed_day,record.canonical_digest,
      record.provider_id,usage.model_id,usage.session_id,chunk.device_id AS source_device_id,
      chunk.manifest_id AS source_manifest_id
    FROM ${work("v12_chunks")} chunk
    JOIN LATERAL (
      SELECT id,stream,occurrence_id,observed_at_ms,observed_day,canonical_digest,provider_id,manifest_id
      FROM ${t(s,"telemetry_v12_typed_records")} WHERE chunk_id=chunk.id OFFSET 0
    ) record ON record.manifest_id=chunk.manifest_id
    LEFT JOIN LATERAL (
      SELECT model_id,session_id FROM ${t(s,"telemetry_v12_typed_usage")}
      WHERE record.stream='usage' AND record_id=record.id OFFSET 0
    ) usage ON true
    WHERE chunk.batch=$1::bigint`;
}

/** All accepted v1 chunks across the participant's devices. */
function v1SourceSql(s: string): string {
  return `WITH decoded_devices AS MATERIALIZED (SELECT id,${t(s,"typed_legacy_admission_decode_id")}(original_id) AS source_device_id
      FROM ${t(s,"typed_telemetry_devices")})
    SELECT record.id,record.stream,record.occurrence_id,record.observed_at_ms,record.observed_day,
      record.canonical_digest,record.provider_id,usage.model_id,session.value AS session_id,device.source_device_id
    FROM ${t(s,"typed_telemetry_records")} record
    JOIN ${t(s,"typed_telemetry_owner_memberships")} membership ON membership.namespace_id=record.namespace_id
      AND membership.owner_id=record.owner_id AND membership.source_format=record.format AND membership.participant_id=$2
    JOIN decoded_devices device ON device.id=record.device_id
    LEFT JOIN ${t(s,"typed_telemetry_usage")} usage ON usage.record_id=record.id
    LEFT JOIN ${t(s,"typed_telemetry_identifiers")} session ON session.id=usage.session_id
    JOIN ${t(s,"typed_v1_record_admissions")} admission ON admission.typed_record_id=record.id
    JOIN ${t(s,"telemetry_v1_chunks")} retained_chunk ON retained_chunk.id=admission.chunk_id
      AND retained_chunk.participant_id=$2 AND retained_chunk.superseded_at IS NULL
      AND retained_chunk.accepted_record_count=retained_chunk.record_count
    WHERE record.format=10`;
}

function vector(input: PostgresClassificationActivation): string {
  return JSON.stringify({candidate:input.days.map(day=>({day:day.day,manifest_id:day.manifestId})),
    predecessor:(input.predecessorDays??[]).map(day=>({day:day.day,manifest_id:day.manifestId,manifest_digest:day.manifestDigest}))});
}
function predecessorCte():string{
  return `predecessor_days AS MATERIALIZED (SELECT day::date,manifest_id,manifest_digest
    FROM jsonb_to_recordset($1::jsonb->'predecessor') AS bound(day text,manifest_id text,manifest_digest text))`;
}

/** One activation's record and pair sets. Each is built once from the
 * selected chunks or legacy rows, then paged by index.
 * Session-private: dropped once the proof passes, and discarded with the
 * caller's rollback on any refusal or error (ON COMMIT DROP otherwise). */
type RecordSet = "candidate" | "deferred" | `source_${PostgresClassificationFormat}`;
type WorkSet = RecordSet | "v11_chunks" | "v12_chunks" | "rekey_twins" | "rekey_accepted"
  | `${"foreign" | "exact"}_${PostgresClassificationFormat}`;
function work(name: WorkSet): string { return `pg_temp.${quotePostgresIdentifier(`classification_${name}`)}`; }
const WORK_SETS: readonly WorkSet[] = ["candidate", "deferred", "rekey_twins", "rekey_accepted", "source_10", "source_11", "source_12",
  "foreign_10", "foreign_11", "foreign_12", "exact_10", "exact_11", "exact_12"];
// Typed stream codes (STREAM_CODES of the effective readers) whose v1
// occurrence ids each successor format keeps. The clients' v1.1 records reuse
// the v1 usage eventId and session sessionUuid, and v1.2 projects the v1.1
// records unchanged; a v1 quota id ('q:<ms>:<limit>:<slot>') is replaced by
// design with a 'quota-occurrence:v1:' id that admission maps only through
// typed_v11_record_admissions.legacy_occurrence_id (assertTypedV1Transition).
const V1_STABLE_STREAMS = "1,3";
// All set statements bind the same first three values. The unused scope CTE
// types them so v1SourceSql may leave $3 unreferenced. Only source_12 also
// binds the retained other devices in $4.
function workPrelude(): string {
  return `WITH candidate_days AS MATERIALIZED (SELECT day::date,manifest_id
    FROM jsonb_to_recordset($1::jsonb->'candidate') AS input(day text,manifest_id text)),${predecessorCte()},
    activation_scope AS (SELECT $2::text AS participant_id,$3::text AS device_id)`;
}

class ClassificationWork {
  private readonly built = new Set<WorkSet>();
  private sessionIndexed = false;
  private retainedOthers?: readonly string[];
  constructor(private readonly client: PostgresClient, private readonly s: string,
    private readonly input: PostgresClassificationActivation, private readonly stages: FailureStageContext) {}
  // Resolve the reader's authority once for both chunk selection and the
  // re-key proof under the existing participant lock.
  private async otherDevices(): Promise<readonly string[]> {
    return this.retainedOthers ??= (await this.stages.run("rekey_scope", () => this.client.query<{device_id:string}>(`SELECT DISTINCT retained.device_id
        FROM (${v12RetainedAuthorizationScopeSql(this.s, "now()", "reader")}) retained
       WHERE retained.participant_id=$1 AND retained.device_id<>$2 ORDER BY retained.device_id`,
      [this.input.participantId, this.input.deviceId]))).rows.map(row => String(row.device_id));
  }
  private v12Selection(name: RecordSet): string {
    // A legacy READY manifest can contain raw records only. Its chunks
    // still count toward the expected total. Never treat a missing typed
    // row as an empty day in either a new proposal or retained evidence.
    return `SELECT chunk.*, (row_number() OVER (ORDER BY first_record.id) - 1) / ${CHUNKS_PER_BATCH} AS batch
      FROM (${v12ChunkScope(this.s, name !== "source_12")}) chunk
      LEFT JOIN LATERAL (
        SELECT id FROM ${t(this.s,"telemetry_v12_typed_records")}
        WHERE chunk_id=chunk.id ORDER BY record_index LIMIT 1
      ) first_record ON true`;
  }
  private async chunkRecords(name: Exclude<RecordSet, "source_10">, values: unknown[]): Promise<number> {
    const v11 = name === "source_11" || (name === "candidate" && this.input.format === 11);
    const chunks = work(v11 ? "v11_chunks" : "v12_chunks");
    const selection = v11 ? v11ChunkScope(this.s, name === "candidate") : this.v12Selection(name);
    const selected = await this.client.query(`CREATE TEMP TABLE ${chunks} ON COMMIT DROP AS ${workPrelude()}
      SELECT * FROM (${selection}) eligible`, values);
    if (selected.rowCount === null) fail();
    const chunksSelected = number(selected.rowCount);
    // Even an empty set needs a relation for later joins and closure checks.
    const batches = Math.max(1, Math.ceil(chunksSelected / CHUNKS_PER_BATCH));
    if (batches > 1) await this.client.query(`CREATE INDEX ON ${chunks}(batch)`);
    const sql = v11 ? v11BatchSql(this.s) : v12BatchSql(this.s);
    let copied = 0;
    for (let batch = 0; batch < batches; batch++) {
      const action = batch === 0 ? `CREATE TEMP TABLE ${work(name)} ON COMMIT DROP AS` : `INSERT INTO ${work(name)}`;
      const result = await this.client.query(`${action} ${sql}`, [batch]);
      if (result.rowCount === null) fail();
      copied = number(copied + number(result.rowCount));
    }
    // A READY typed chunk is immutable and complete. Refuse a short read
    // across statements before any re-key, pair or session proof can run.
    const mismatch = await this.client.query(`SELECT 1 FROM ${chunks}
      HAVING count(*)<>$1::bigint OR coalesce(sum(record_count),0)<>$2::bigint`, [chunksSelected, copied]);
    if (mismatch.rows.length) fail();
    await this.stages.run("work_cleanup", () => this.client.query(`DROP TABLE ${chunks}`));
    return copied;
  }
  private async records(operation: RecordSet): Promise<number> {
    const ctasStage: TelemetryActivationFailureStage = operation === "candidate" ? "candidate_ctas"
      : operation === "source_10" ? "source_10_ctas"
        : operation === "source_11" ? "source_11_ctas" : "source_12_ctas";
    const analyzeStage: TelemetryActivationFailureStage = operation === "candidate" ? "candidate_analyze"
      : operation === "source_10" ? "source_10_analyze"
        : operation === "source_11" ? "source_11_analyze" : "source_12_analyze";
    const scope = operation === "deferred" ? { ...this.input, days: this.input.deferredDays ?? [] } : this.input;
    const values: unknown[] = [vector(scope), this.input.participantId, this.input.deviceId];
    if (operation === "source_12") values.push(await this.otherDevices());
    const count = await this.stages.run(ctasStage, async () => {
      if (operation !== "source_10") return this.chunkRecords(operation, values);
      const sql = v1SourceSql(this.s);
      const created = await this.client.query(`CREATE TEMP TABLE ${work(operation)} ON COMMIT DROP AS ${workPrelude()}
        SELECT * FROM (${sql}) records`, values);
      return number(created.rowCount);
    });
    this.built.add(operation);
    // Temporary tables have no autovacuum statistics; the pair joins need them.
    await this.stages.run(analyzeStage, () => this.client.query(`ANALYZE ${work(operation)}`));
    return count;
  }
  candidate(): Promise<number> { return this.records("candidate"); }
  private async deferred(): Promise<string> {
    if (!this.built.has("deferred")) await this.records("deferred");
    return work("deferred");
  }
  async source(format: PostgresClassificationFormat): Promise<string> {
    if (!this.built.has(`source_${format}`)) await this.records(`source_${format}`);
    return work(`source_${format}`);
  }
  private async setting(name: string, stage: TelemetryActivationFailureStage): Promise<string> {
    const value = (await this.stages.run(stage, () => this.client.query<{setting:string}>("SELECT current_setting($1) AS setting", [name]))).rows[0]?.setting;
    if (!value) fail();
    return value;
  }
  /** Whether activating would introduce a re-keyed twin of the participant's
   * accepted history. Compare v1.1 against v1 and v1.2 against v1, v1.1
   * and retained v1.2. The readers union candidates per observed
   * day by occurrence id, so an event re-emitted under a new id counts twice.
   * Client ids are positional, so a rewritten rollout re-emits an event at the
   * same instant under a new id but keeps what the event is. A twin is a
   * candidate record that
   *  - shares (stream, day, instant) with a legacy record whose (stream,
   *    occurrence) the candidate lacks on that day, and is the same event:
   *    usage in the same session (null-safe), whatever its token quantities:
   *    a re-parse may change them (owner decision 2026-10-11, guard v5:
   *    production held 2,154 same-session, same-instant v1.1-to-v1.2 re-keys
   *    whose quantities differ), so a distinct event of a same-instant tie
   *    group replacing a dropped one is an accepted false positive; quota with
   *    the same limit and slot (an observation id hashes source position,
   *    limit and slot); a session record, whose id is its session, linked by a
   *    usage occurrence kept under its own id that names the dropped session
   *    in legacy and the twin in the candidate (the client's only session
   *    re-key is its stand-in to raw identity switch, which keeps every event
   *    id),
   *  - matches no legacy record by (stream, occurrence): a same-instant
   *    sibling kept under its own id is not a twin (nor is a re-keyed copy
   *    kept beside its original id, which has the same shape),
   *  - is not already in accepted history of the activating format that the
   *    readers read, so a twin an earlier proof accepted neither wedges a
   *    device nor counts as newly introduced. For v1.2 that is every accepted
   *    generation of this device and of the participant's other devices in
   *    the occurrence reader's retained authorization scope (the reader reads
   *    each of those generations whole), so a re-paired machine is not wedged
   *    by its old device's accepted twin. For v1.1 it is the participant's
   *    accepted v1.1 set, which the legacy reader reads for every device.
   *    Pinned predecessor days are not that history: they are each day's
   *    earliest READY manifest, which a refused activation leaves pinned.
   * Usage and session legacy is every device of the participant: a machine
   * re-paired under a new device id keeps its device salt, so its event and
   * session ids persist. Event ids are salted and a session id is the
   * machine's own (a random Codex session id or a salted stand-in), so a twin
   * across device ids is the same machine's. For v1.2 include the usage and
   * session records of every accepted generation on the submitting device
   * and every other device in the reader's retained authorization scope.
   * An unaccepted READY version never supplies re-key evidence.
   * Quota legacy is limited to this
   * device's v1.1 and accepted v1.2: another device's observation at the
   * same instant, limit and slot is no evidence of the same one. v1 quota
   * is excluded (V1_STABLE_STREAMS): its id change is designed.
   *
   * The working sets have no indexes, so the statements over them (the twin
   * statement, the session link and the v1.1 history probe) run with nested
   * loops disabled transaction-locally, restored before returning: the
   * earlier single-statement v1-only form planned a nested-loop semi-join
   * that rescans the candidate per unmatched legacy row and exceeded the
   * 60 s budget (synthetic 2.75M candidate, 1M v1 rows). The quota detail
   * lookup and the v1.2 history probe look rows up by key in indexed tables
   * (the probe's accepted manifests in a keyed temporary table) and keep the
   * planner default. */
  async rekeyed(): Promise<false | { readonly throughDay?: string }> {
    // Built here under the planner defaults: each is the v1.1 baseline or
    // legacy history the pair work reads next for either activation format
    // (source_12 is the v1.2 pair work's history).
    const v1 = await this.source(10), v11 = await this.source(11);
    const v12 = this.input.format === 12, columns = "id,stream,occurrence_id,observed_at_ms,observed_day,session_id";
    const others = v12 ? await this.otherDevices() : [];
    const legacy = [`SELECT ${columns},10 AS source_format,false AS probe_history FROM ${v1} WHERE stream IN (${V1_STABLE_STREAMS})`];
    // source_12 also contains the earliest READY predecessor used by the
    // closure proof. Only manifests from accepted generations can establish
    // a same-device re-key hold.
    const acceptedDeviceManifests = (device: string, participant: string) => `
      SELECT day.manifest_id
        FROM ${t(this.s,"telemetry_v12_domains")} generation
        JOIN ${t(this.s,"telemetry_v12_domain_days")} day ON day.generation_id=generation.id
        JOIN ${t(this.s,"telemetry_v12_day_manifests")} manifest ON manifest.id=day.manifest_id
         AND manifest.participant_id=generation.participant_id AND manifest.device_id=generation.device_id
         AND manifest.chunk_day=day.observed_day AND manifest.manifest_digest=day.manifest_digest
         AND manifest.state='ready'
       WHERE generation.participant_id=${participant} AND generation.device_id=${device}`;
    if (v12) {
      const v12Source = await this.source(12);
      legacy.push(`SELECT ${columns},11 AS source_format,false AS probe_history FROM ${v11} WHERE stream IN (${V1_STABLE_STREAMS}) OR source_device_id=$1`,
        `SELECT ${columns},12 AS source_format,
            (source_device_id=$1 OR source_manifest_id NOT IN (${v12HeadManifests(this.s,"$3")})) AS probe_history
          FROM ${v12Source}
          WHERE (stream IN (1,3) AND source_device_id=ANY($2::text[]))
             OR (source_device_id=$1 AND source_manifest_id IN (${acceptedDeviceManifests("$1","$3")}))`);
    }
    const candidate = work("candidate"), pairs = work("rekey_twins");
    const nestloop = await this.setting("enable_nestloop", "rekey_planner_read");
    const planner = (value: string) => this.client.query("SELECT set_config('enable_nestloop',$1,true)", [value]);
    await this.stages.run("rekey_planner_disable", () => planner("off"));
    // Provisional twin pairs: same stream, day, instant and (for usage) session.
    // A usage row always has a session; a missing one compares as the empty
    // id, which no session id is (2 to 257 bytes), so the key stays hashable.
    // Quota pairs carry the dropped legacy record, session pairs its session.
    // A usage pair is final here: its token quantities are not compared.
    // A v1.2 match on another device's current head can be recognized
    // directly. Older references also establish a dropped occurrence, but
    // keep their exemptions on the accepted-history probe. That probe checks
    // the actual accepted day and manifest before exempting an existing ID.
    let remaining = number((await this.stages.run("rekey_pairs_ctas", () => this.client.query(`CREATE TEMP TABLE ${pairs} ON COMMIT DROP AS
      WITH rekeyed_legacy AS NOT MATERIALIZED (${legacy.join(" UNION ALL ")}),
      dropped AS MATERIALIZED (SELECT DISTINCT legacy.stream,legacy.observed_day,legacy.observed_at_ms,
          COALESCE(legacy.session_id,''::bytea) AS session_key,CASE legacy.stream WHEN 2 THEN legacy.id END AS legacy_id,
          CASE legacy.stream WHEN 2 THEN legacy.source_format END AS legacy_format,
          CASE legacy.stream WHEN 3 THEN legacy.occurrence_id END AS legacy_session
        FROM rekeyed_legacy legacy WHERE NOT EXISTS (SELECT 1 FROM ${candidate} kept WHERE kept.stream=legacy.stream
          AND kept.observed_day=legacy.observed_day AND kept.occurrence_id=legacy.occurrence_id))
      SELECT twin.id,twin.stream,twin.observed_day,twin.observed_at_ms,twin.occurrence_id,dropped.legacy_id,dropped.legacy_format,dropped.legacy_session
        FROM ${candidate} twin JOIN dropped ON dropped.stream=twin.stream AND dropped.observed_day=twin.observed_day
         AND dropped.observed_at_ms=twin.observed_at_ms AND dropped.session_key=COALESCE(twin.session_id,''::bytea)
       WHERE NOT EXISTS (SELECT 1 FROM rekeyed_legacy matched WHERE NOT matched.probe_history AND matched.stream=twin.stream
           AND matched.occurrence_id=twin.occurrence_id)`, v12 ? [this.input.deviceId, others, this.input.participantId] : []))).rowCount);
    this.built.add("rekey_twins");
    let introduced = 0;
    let throughDay: string | undefined;
    if (remaining > 0) {
      await this.stages.run("rekey_pairs_analyze", () => this.client.query(`ANALYZE ${pairs}`));
      const pairKinds = (await this.stages.run("rekey_streams", () => this.client.query<{stream:number;legacy_format:number|null}>(
        `SELECT DISTINCT stream,legacy_format FROM ${pairs}`))).rows;
      const streams = new Set(pairKinds.map(row => Number(row.stream)));
      if (streams.has(3)) {
        // A retained occurrence on an earlier, deferred day may be the
        // only evidence linking a session to its new ID. Load it only for
        // a provisional twin, using the usual indexed chunk batches.
        let incoming = candidate;
        if (this.input.deferredDays?.length) {
          await this.stages.run("rekey_nestloop_restore", () => planner(nestloop));
          const deferred = await this.deferred();
          await this.stages.run("rekey_planner_disable", () => planner("off"));
          incoming = `(SELECT stream,occurrence_id,session_id FROM ${candidate}
            UNION ALL SELECT stream,occurrence_id,session_id FROM ${deferred})`;
        }
        // Only usage rows of the provisional sessions join, by occurrence id.
        const usage = [`SELECT occurrence_id,session_id FROM ${v1} WHERE stream=1`];
        if (v12) {
          usage.push(`SELECT occurrence_id,session_id FROM ${v11} WHERE stream=1`,
            `SELECT occurrence_id,session_id FROM ${work("source_12")} WHERE stream=1
              AND (source_device_id=ANY($1::text[]) OR (source_device_id=$2
                AND source_manifest_id IN (${acceptedDeviceManifests("$2","$3")})))`);
        }
        remaining -= number((await this.stages.run("rekey_session_links", () => this.client.query(`WITH linked AS MATERIALIZED (
            SELECT DISTINCT old_usage.session_id AS legacy_session,new_usage.session_id AS twin_session
              FROM (${usage.join(" UNION ALL ")}) old_usage
              JOIN ${incoming} new_usage ON new_usage.stream=1 AND new_usage.occurrence_id=old_usage.occurrence_id
             WHERE old_usage.session_id IN (SELECT legacy_session FROM ${pairs} WHERE stream=3)
               AND new_usage.session_id IN (SELECT occurrence_id FROM ${pairs} WHERE stream=3))
          DELETE FROM ${pairs} pair WHERE pair.stream=3 AND NOT EXISTS (SELECT 1 FROM linked
            WHERE linked.legacy_session=pair.legacy_session AND linked.twin_session=pair.occurrence_id)`,
        v12 ? [others, this.input.deviceId, this.input.participantId] : []))).rowCount);
      }
      // The quota lookup and the v1.2 history probe probe primary keys: the
      // planner default from here. The v1.1 probe keeps nested loops off.
      if (v12) await this.stages.run("rekey_nestloop_restore", () => planner(nestloop));
      if (streams.has(2)) {
        // A pair is dropped only when both detail rows exist and differ.
        // The source format selects the detail table because the two
        // physical record ID sequences are independent.
        for (const format of [11, 12] as const) {
          if (!pairKinds.some(pair => pair.stream === 2 && pair.legacy_format === format)) continue;
          const legacyQuota = t(this.s, format === 11 ? "typed_telemetry_quota" : "telemetry_v12_typed_quota");
          remaining -= number((await this.stages.run("rekey_quota_filter", () => this.client.query(`DELETE FROM ${pairs} pair
            USING ${legacyQuota} legacy_quota,${t(this.s,"telemetry_v12_typed_quota")} twin_quota
            WHERE pair.stream=2 AND pair.legacy_format=${format} AND legacy_quota.record_id=pair.legacy_id AND twin_quota.record_id=pair.id
              AND (legacy_quota.limit_id<>twin_quota.limit_id OR legacy_quota.slot_id<>twin_quota.slot_id)`))).rowCount);
        }
      }
    }
    if (remaining > 0) {
      if (!v12) {
        // A hash anti-join over the participant's accepted v1.1 set.
        introduced = number((await this.stages.run("rekey_v11_acceptance", () => this.client.query<{introduced:string}>(`SELECT count(*)::text AS introduced
          FROM ${pairs} twin WHERE NOT EXISTS (SELECT 1 FROM ${v11} accepted
            WHERE accepted.stream=twin.stream AND accepted.observed_day=twin.observed_day
              AND accepted.occurrence_id=twin.occurrence_id)`))).rows[0]?.introduced);
      } else {
        // The accepted manifests of the twins' days of this device and of the
        // other retained devices, keyed, so the anti-joins below look each one
        // up rather than rescanning a set.
        const accepted = work("rekey_accepted"), v12Records = t(this.s,"telemetry_v12_typed_records");
        await this.stages.run("rekey_v12_acceptance_ctas", () => this.client.query(`CREATE TEMP TABLE ${accepted} ON COMMIT DROP AS
          SELECT DISTINCT (day.observed_day-DATE '1970-01-01')::integer AS observed_day,day.manifest_id
            FROM ${t(this.s,"telemetry_v12_domains")} generation
            JOIN ${t(this.s,"telemetry_v12_domain_days")} day ON day.generation_id=generation.id
            JOIN ${t(this.s,"telemetry_v12_day_manifests")} manifest ON manifest.id=day.manifest_id
             AND manifest.participant_id=generation.participant_id AND manifest.device_id=generation.device_id
             AND manifest.chunk_day=day.observed_day AND manifest.manifest_digest=day.manifest_digest AND manifest.state='ready'
            WHERE generation.participant_id=$1 AND generation.device_id=ANY($2::text[])
              AND (day.observed_day-DATE '1970-01-01')::integer IN (SELECT observed_day FROM ${pairs})`,
        [this.input.participantId, [this.input.deviceId, ...others]]));
        this.built.add("rekey_accepted");
        await this.stages.run("rekey_v12_acceptance_index", () => this.client.query(`CREATE UNIQUE INDEX ON ${accepted} (observed_day,manifest_id)`));
        await this.stages.run("rekey_v12_acceptance_analyze", () => this.client.query(`ANALYZE ${accepted}`));
        // Each NOT EXISTS correlates only in its WHERE clause, so it plans as
        // an anti-join (a per-twin index probe or one hashed inner set), never
        // a subplan rescanning the accepted set per twin. Usage and quota ids
        // encode their instant, so the (observed_day, stream, observed_at_ms,
        // occurrence_id) index finds every manifest holding a twin in one
        // probe. A session's first-event instant can move, so a session twin
        // (few per day) is looked up in each accepted manifest of its day by
        // the (manifest_id, stream, occurrence_id) unique key.
        const result = (await this.stages.run("rekey_v12_acceptance_count", () => this.client.query<{
          introduced:string; rekey_through_day:string|null;
        }>(`WITH twins AS MATERIALIZED (
            SELECT DISTINCT twin.stream,twin.observed_day,twin.observed_at_ms,twin.occurrence_id FROM ${pairs} twin)
          SELECT count(*)::text AS introduced,
            to_char(DATE '1970-01-01' + max(observed_day), 'YYYY-MM-DD') AS rekey_through_day FROM (
            SELECT twin.observed_day FROM twins twin WHERE twin.stream<>3 AND NOT EXISTS (SELECT 1 FROM ${v12Records} record
              JOIN ${accepted} accepted ON accepted.observed_day=record.observed_day AND accepted.manifest_id=record.manifest_id
             WHERE record.observed_day=twin.observed_day AND record.stream=CASE twin.stream WHEN 1 THEN 'usage' ELSE 'quota' END
               AND record.observed_at_ms=twin.observed_at_ms AND record.occurrence_id=twin.occurrence_id)
            UNION ALL SELECT twin.observed_day FROM twins twin WHERE twin.stream=3 AND NOT EXISTS (SELECT 1 FROM ${accepted} accepted
              JOIN ${v12Records} record ON record.manifest_id=accepted.manifest_id
             WHERE accepted.observed_day=twin.observed_day AND record.stream='session'
               AND record.occurrence_id=twin.occurrence_id)) introduced`))).rows;
        if (result.length !== 1) fail();
        if (typeof result[0]!.introduced !== "string" || !/^\d+$/u.test(result[0]!.introduced)) fail();
        introduced = number(result[0]!.introduced);
        if (introduced > 0) {
          throughDay = rekeyDay(result[0]!.rekey_through_day);
          if (!this.input.days.some(day => day.day === throughDay)) fail();
        } else if (result[0]!.rekey_through_day !== null) fail();
      }
    }
    await this.stages.run("rekey_nestloop_restore", () => planner(nestloop));
    return introduced > 0 ? { throughDay } : false;
  }
  /** The exact pair multiset each original per-page statement joined. */
  async pairs(kind: "foreign" | "exact", format: PostgresClassificationFormat): Promise<void> {
    const old = await this.source(format);
    const join = kind === "foreign"
      ? `SELECT old_source.id AS before_id,candidate.id AS after_id
          FROM ${old} old_source JOIN ${work("candidate")} candidate
            ON candidate.stream=old_source.stream AND candidate.occurrence_id=old_source.occurrence_id
         WHERE old_source.source_device_id<>$1 AND old_source.stream IN (1,3)`
      // The original exact statement read only this device's history.
      : `SELECT old_source.id AS before_id,candidate.id AS after_id,old_source.stream
          FROM ${old} old_source JOIN ${work("candidate")} candidate
            ON candidate.stream=old_source.stream AND candidate.occurrence_id=old_source.occurrence_id
           AND candidate.observed_at_ms=old_source.observed_at_ms AND candidate.observed_day=old_source.observed_day
         WHERE old_source.source_device_id=$1 AND old_source.stream IN (1,3)
           AND (old_source.provider_id IS DISTINCT FROM candidate.provider_id
             OR (old_source.stream=1 AND old_source.model_id IS DISTINCT FROM candidate.model_id))`;
    const createStage = `pair_${kind}_${format}_ctas` as TelemetryActivationFailureStage;
    const indexStage = `pair_${kind}_${format}_index` as TelemetryActivationFailureStage;
    await this.stages.run(createStage, () => this.client.query(`CREATE TEMP TABLE ${work(`${kind}_${format}`)} ON COMMIT DROP AS ${join}`, [this.input.deviceId]));
    this.built.add(`${kind}_${format}`);
    await this.stages.run(indexStage, () => this.client.query(`CREATE INDEX ON ${work(`${kind}_${format}`)} (before_id,after_id)`));
  }
  /** Same keyset, order and 201-row page the per-page statements returned. */
  async page<T extends object>(kind: "foreign" | "exact", format: PostgresClassificationFormat, oldCursor: string,
    newCursor: string): Promise<readonly T[]> {
    // Qualified: a bare ORDER BY name would sort the text output columns.
    const stage = `pair_${kind}_page` as TelemetryActivationFailureStage;
    return (await this.stages.run(stage, () => this.client.query<T>(`SELECT pair.before_id::text AS before_id,pair.after_id::text AS after_id
      ${kind === "exact" ? ",pair.stream" : ""} FROM ${work(`${kind}_${format}`)} pair
      WHERE (pair.before_id,pair.after_id)>($1::bigint,$2::bigint) ORDER BY pair.before_id,pair.after_id LIMIT 201`,
    [oldCursor, newCursor]))).rows;
  }
  /** The session closure's original-or-candidate usage rows for one session,
   * in numeric (format,id) order: the cursor compares bigint ids, so a bare
   * `ORDER BY id` over the text output column would skip rows past page one. */
  async session(sessionId: Uint8Array, formatCursor: number,
    recordCursor: string): Promise<readonly {format:PostgresClassificationFormat;id:string}[]> {
    const sources = [await this.source(10), await this.source(11), await this.source(12)];
    if (!this.sessionIndexed) {
      if (this.input.deferredDays?.length) await this.deferred();
      for (const name of ["candidate", "source_10", "source_11", "source_12", "deferred"] as const) {
        if (!this.built.has(name)) continue;
        await this.stages.run("session_closure_usage_index", () => this.client.query(`CREATE INDEX ON ${work(name)} (session_id) WHERE stream=1`));
      }
      this.sessionIndexed = true;
    }
    // A session whose provider would depend on a deferred day must wait
    // for that day. Its pending usage cannot supply positive evidence.
    if (formatCursor === 0 && this.built.has("deferred")) {
      const pending = await this.stages.run("session_closure_usage_page", () => this.client.query(
        `SELECT 1 FROM ${work("deferred")} WHERE stream=1 AND session_id=$1 LIMIT 1`, [sessionId]));
      if (pending.rows.length) fail();
    }
    return (await this.stages.run("session_closure_usage_page", () => this.client.query<{format:PostgresClassificationFormat;id:string}>(`WITH
      original AS (
        SELECT 10 AS format,id,stream,session_id FROM ${sources[0]}
        UNION ALL SELECT 11,id,stream,session_id FROM ${sources[1]}
        UNION ALL SELECT 12,id,stream,session_id FROM ${sources[2]}),
      selected AS (SELECT format,id FROM original WHERE stream=1 AND session_id=$1
        UNION SELECT $2::integer,id FROM ${work("candidate")} WHERE stream=1 AND session_id=$1)
      SELECT selected.format,selected.id::text AS id FROM selected
       WHERE (selected.format,selected.id)>($3::integer,$4::bigint) ORDER BY selected.format,selected.id LIMIT 201`,
    [sessionId, this.input.format, formatCursor, recordCursor]))).rows;
  }
  async drop(): Promise<void> {
    const names = WORK_SETS.filter(name => this.built.has(name));
    if (names.length) await this.stages.run("work_cleanup", () => this.client.query(`DROP TABLE ${names.map(work).join(",")}`));
    this.built.clear();
  }
}

/** Prepare links within the caller's existing activation transaction. Nothing
 * can become visible if any later closure, head CAS or journal write refuses. */
export async function preparePostgresClassificationActivation(client: PostgresClient, s: string,
  input: PostgresClassificationActivation,
  onFailureStage?: (stage: TelemetryActivationFailureStage) => void): Promise<void> {
  const stages = failureStageContext(client, onFailureStage);
  client = stages.client;
  const cataloged=catalogedCodexModelIds(input);
  // A READY predecessor is an additional bound source, never a substitute
  // for corrupt accepted-head evidence. Recheck that head in this same CAS tx.
  for(const format of [11,12] as const){
    const prefix=format===11?"telemetry_v11":"telemetry_v12";
    // The two bridge backfills skip locked domain heads. Hold both in
    // format order before reading the owner journal in a later statement,
    // so even a backfill that was already committing is visible there.
    await stages.run(format===11?"manifest_integrity_11":"manifest_integrity_12", () => client.query(
      `SELECT 1 FROM ${t(s,`${prefix}_domain_heads`)} WHERE participant_id=$1 FOR UPDATE`,
      [input.participantId]));
    const expected=format===11
      ? `bound_days AS MATERIALIZED (SELECT domain.id AS generation_id,entry.day,entry."manifestId",entry."manifestDigest"
          FROM ${t(s,`${prefix}_domain_heads`)} head JOIN ${t(s,`${prefix}_domains`)} domain ON domain.id=head.generation_id
          CROSS JOIN LATERAL jsonb_to_recordset(domain.days_json::jsonb) AS entry(day date,"manifestId" text,"manifestDigest" text)
          WHERE head.participant_id=$1)`
      : `bound_days AS MATERIALIZED (SELECT day.generation_id,day.observed_day AS day,day.manifest_id AS "manifestId",day.manifest_digest AS "manifestDigest"
          FROM ${t(s,`${prefix}_domain_heads`)} head JOIN ${t(s,`${prefix}_domain_days`)} day ON day.generation_id=head.generation_id
          WHERE head.participant_id=$1)`;
    const corrupt=(await stages.run(format===11?"manifest_integrity_11":"manifest_integrity_12", () => client.query(`WITH ${expected}
      SELECT 1 FROM ${t(s,`${prefix}_domain_heads`)} head
      JOIN ${t(s,`${prefix}_domains`)} domain ON domain.id=head.generation_id
      JOIN ${t(s,`${prefix}_domain_days`)} day ON day.generation_id=head.generation_id
      LEFT JOIN bound_days bound ON bound.generation_id=head.generation_id AND bound.day=day.observed_day AND bound."manifestId"=day.manifest_id
      LEFT JOIN ${t(s,`${prefix}_day_manifests`)} manifest ON manifest.id=day.manifest_id
      WHERE head.participant_id=$1 AND (manifest.id IS NULL OR manifest.state<>'ready'
        OR manifest.participant_id<>head.participant_id OR manifest.device_id<>domain.device_id
        OR manifest.manifest_digest IS DISTINCT FROM bound."manifestDigest" OR manifest.chunk_day<>day.observed_day) LIMIT 1`,
      [input.participantId]))).rows;
    if(corrupt.length) fail();
  }
  // The PostgreSQL owner journal records every live bridge, including
  // owners first enrolled after transfer. Bind a correction to the active
  // head before this activation publishes its own journal event.
  const ownership=(await stages.run("activation_ownership", () => client.query<{owner_digest:string;revision:string;authority_epoch:string}>(
    `SELECT link.owner_digest,owner.revision::text,owner.authority_epoch::text
       FROM ${t(s,"storage_v11_owner_links")} link
       JOIN ${t(s,"storage_source_state")} state ON state.singleton=1
       JOIN ${t(s,"participants")} participant ON participant.id=link.participant_id AND participant.state='active'
       JOIN ${t(s,"storage_owner_revisions")} owner ON owner.source_id=state.source_id AND owner.owner_digest=link.owner_digest
      WHERE link.participant_id=$1 AND link.state='active' AND owner.state='active'`,[input.participantId]))).rows;
  // An ordinary owner without a journal bridge may still take the exact path.
  // A differing classification can never invent an owner link.
  const owner=ownership.length===1?ownership[0]!:null;
  if(ownership.length>1) fail();
  // Multi-million-row sets otherwise hash in 4 MB batches (2026-10-11
  // production: 63 s of spill in one statement). Transaction-local, restored
  // once the proof passes; any refusal rolls the whole transaction back.
  const workMem=(await stages.run("work_mem_read", () => client.query<{setting:string}>("SELECT current_setting('work_mem') AS setting"))).rows[0]?.setting;
  if(!workMem) fail();
  await stages.run("work_mem_apply", () => client.query("SELECT set_config('work_mem',$1,true)",[CLASSIFICATION_WORK_MEM]));
  const sets=new ClassificationWork(client,s,input,stages);
  // Every pair joins a candidate row, so an empty candidate proves both pair
  // sets empty without reading history, as the per-page joins did. A
  // cross-format re-key refuses before any pair work, so it fails fast. The
  // guard never reads the catalog and runs before the v2 intake rule sees a
  // pair, so a pinned catalog cannot admit a re-key as a relabel; a relabel
  // keeps its occurrence and is no twin.
  if(await sets.candidate()>0){
    const rekey = await sets.rekeyed();
    if (rekey) throw new PostgresClassificationActivationRefusalError("rekey", rekey.throughDay);
    try {
      await prepareClassificationPairs(client,s,input,owner,sets,stages,cataloged);
    } catch(error) {
      if(error instanceof PostgresClassificationCorrectionError) {
        throw new PostgresClassificationActivationRefusalError("classification");
      }
      throw error;
    }
  }
  try {
    await assertSessionClassificationClosure(client,s,input,sets,stages);
  } catch(error) {
    if(error instanceof PostgresClassificationCorrectionError) {
      throw new PostgresClassificationActivationRefusalError("session_closure");
    }
    throw error;
  }
  await sets.drop();
  await stages.run("work_mem_restore", () => client.query("SELECT set_config('work_mem',$1,true)",[workMem]));
}

/** Group already-verified links by the same decoded identity used by
 * resolveLinks. Each call site supplies a single stream. Keep all variants
 * and devices so duplicate and chain checks still see every matching link. */
function byOccurrence(links: readonly LinkRow[]): Map<string, LinkRow[]> {
  const groups = new Map<string, LinkRow[]>();
  for (const link of links) {
    const id = decodeTypedTelemetryId(link.occurrence_id);
    const group = groups.get(id);
    if (group) group.push(link);
    else groups.set(id, [link]);
  }
  return groups;
}

/** An append can still pair every corrected occurrence with its earliest
 * READY original. Read that proof once per bounded page. A repeated key can
 * depend on a link written earlier in the same page, so leave those keys on
 * the ordered single-pair path. Never carry this result across pages. */
async function v12PairEvidence(
  client: PostgresClient, s: string, input: PostgresClassificationActivation, stages: FailureStageContext,
  page: readonly { before_id: string }[], before: ReadonlyMap<string, PostgresClassificationRecord>,
  headers: Map<string, PostgresClassificationHeader>,
): Promise<Map<string, PostgresClassificationRecord>> {
  const proven = new Map<string, PostgresClassificationRecord>();
  const redirected = new Map<string, string>();
  for (const stream of ["usage", "session"] as const) {
    const unique = new Map<string, PostgresClassificationRecord | null>();
    for (const pair of page) {
      const original = before.get(pair.before_id);
      if (!original || original.stream !== stream) continue;
      unique.set(original.occurrenceId, unique.has(original.occurrenceId) ? null : original);
    }
    const ids = [...unique].filter(([, record]) => record !== null).map(([id]) => id);
    if (ids.length < 2) continue;
    // A single occurrence can have many variants. Bound the combined
    // fan-out before hydrating it, without imposing a new acceptance limit.
    const dense = await stages.run("pair_link_evidence", () => client.query(`SELECT 1
      FROM ${t(s, "telemetry_classification_correction_links")}
      WHERE participant_id=$1 AND stream=$2 AND occurrence_id=ANY($3::bytea[])
      LIMIT 1 OFFSET ${PAGE}`, [input.participantId, stream, ids.map(encodeTypedTelemetryId)]));
    if (dense.rows.length) continue;
    const links = byOccurrence(await stages.run("pair_link_evidence",
      () => readLinks(client, s, input.participantId, stream, ids, input.generationId)));
    for (const id of ids) {
      const original = unique.get(id)!;
      const terminal = resolveLinks(original, links.get(id) ?? []);
      if (terminal.format !== 12) continue;
      if (terminal.recordId === original.recordId) proven.set(original.recordId, original);
      else redirected.set(original.recordId, terminal.recordId);
    }
  }
  if (redirected.size) {
    const terminal = await stages.run("pair_record_evidence",
      () => readPostgresClassificationRecords(client, s, 12, [...redirected.values()]));
    const proofs = await stages.run("pair_header_evidence",
      () => readPostgresClassificationHeaderProofs(client, s, [...terminal.values()], input.participantId, input.deviceId));
    for (const [key, value] of proofs) headers.set(key, value);
    for (const [originalId, terminalId] of redirected) {
      const record = terminal.get(terminalId);
      if (!record) fail();
      proven.set(originalId, record);
    }
  }
  return proven;
}

// Each link has two canonical records capped at 16 KiB apiece. Bound the
// payload to 1 MiB of record JSON per insert, even on a full 200-pair page.
const LINKS_PER_INSERT = 32;
type PendingLink = { values: unknown[]; key: unknown[]; digest: string };
const LINK_VALUE_ROW = `($1,$2,$3,$4,decode($5,'hex'),$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,
  decode($25,'hex'),decode($26,'hex'),decode($27,'hex'),decode($28,'hex'),$29,$30,$31,$32,$33,$34,$35,clock_timestamp())`;

/** Only independent, ordered proofs share a statement. Bind every value.
 * A conflict still requires the exact stored digest for that owner and key. */
async function insertLinks(client: PostgresClient, s: string, stages: FailureStageContext, links: PendingLink[]): Promise<void> {
  if (!links.length) return;
  if (links.length > LINKS_PER_INSERT) fail();
  const parameters: unknown[] = [];
  const rows = links.map(link => {
    const offset = parameters.length;
    parameters.push(...link.values);
    return LINK_VALUE_ROW.replace(/\$(\d+)/gu, (_, position) => "$" + (offset + Number(position)));
  });
  const inserted = await stages.run("pair_link_insert", () => client.query<{link_digest: Uint8Array}>(`INSERT INTO ${t(s,"telemetry_classification_correction_links")} (
      method_version,kind,participant_id,device_id,owner_digest,owner_revision,authority_epoch,stream,occurrence_id,observed_at_ms,
      before_format,after_format,before_record_id,after_record_id,before_namespace,after_namespace,before_chunk_id,after_chunk_id,
      before_manifest_id,after_manifest_id,before_chunk_digest,after_chunk_digest,before_manifest_digest,after_manifest_digest,
      before_digest,after_digest,invariant_digest,link_digest,before_record_json,after_record_json,
      predecessor_token_hash,previous_generation_id,input_revision,generation_id,activation_manifest_digest,created_at)
      VALUES ${rows.join(",")}
      ON CONFLICT (participant_id,device_id,stream,occurrence_id,before_format,before_namespace,before_digest) DO NOTHING RETURNING link_digest`, parameters));
  if (inserted.rows.length === links.length) return;
  // RETURNING omits conflicted rows. Reconcile by key, never by the
  // position of the remaining results.
  for (const link of links) {
    const prior = (await stages.run("pair_link_reconcile", () => client.query<{link_digest:Uint8Array}>(`SELECT link_digest FROM ${t(s,"telemetry_classification_correction_links")}
        WHERE participant_id=$1 AND device_id=$2 AND stream=$3 AND occurrence_id=$4 AND before_format=$5
        AND before_namespace=$6 AND before_digest=decode($7,'hex')`, link.key))).rows;
    if (prior.length !== 1 || hex(prior[0]!.link_digest) !== link.digest) fail();
  }
}

async function prepareClassificationPairs(client: PostgresClient, s: string, input: PostgresClassificationActivation,
  owner: {owner_digest:string;revision:string;authority_epoch:string}|null, sets: ClassificationWork,
  stages: FailureStageContext, cataloged: ReadonlySet<string>): Promise<void> {
  for(const beforeFormat of [10,11,12] as const){
    if(beforeFormat>input.format) continue;
    let foreignOldCursor="0",foreignNewCursor="0";
    await sets.pairs("foreign",beforeFormat);
    for(;;){
      const foreign=await sets.page<{before_id:string;after_id:string}>("foreign",beforeFormat,foreignOldCursor,foreignNewCursor);
      const page=foreign.slice(0,PAGE);if(!page.length) break;
      const before=await stages.run("pair_record_evidence", () => readPostgresClassificationRecords(client,s,beforeFormat,page.map(row=>row.before_id)));
      const after=await stages.run("pair_record_evidence", () => readPostgresClassificationRecords(client,s,input.format,page.map(row=>row.after_id)));
      const links:LinkRow[]=[];
      for(const stream of ["usage","session"] as const){
        const ids=[...new Set([...before.values()].filter(record=>record.stream===stream).map(record=>record.occurrenceId))];
        if(ids.length) links.push(...await stages.run("pair_link_evidence", () => readLinks(client,s,input.participantId,stream,ids,input.generationId)));
      }
      for(const pair of page){
        const original=before.get(pair.before_id),candidate=after.get(pair.after_id);if(!original||!candidate) fail();
        const effective=JSON.parse(resolveLinks(original,links).recordJson) as {provider:unknown;modelId?:unknown};
        if(effective.provider!==candidate.record.provider
          ||(original.stream==="usage"&&effective.modelId!==candidate.record.modelId)) fail();
      }
      foreignOldCursor=page.at(-1)!.before_id;foreignNewCursor=page.at(-1)!.after_id;if(foreign.length<=PAGE) break;
    }
    let oldCursor="0",newCursor="0";
    await sets.pairs("exact",beforeFormat);
    for(;;){
      const rows=await sets.page<{before_id:string;after_id:string;stream:number}>("exact",beforeFormat,oldCursor,newCursor);
      const page=rows.slice(0,PAGE); if(!page.length) break;
      if(!owner || !HEX.test(owner.owner_digest)) fail();
      const before=await stages.run("pair_record_evidence", () => readPostgresClassificationRecords(client,s,beforeFormat,page.map(row=>row.before_id)));
      const after=await stages.run("pair_record_evidence", () => readPostgresClassificationRecords(client,s,input.format,page.map(row=>row.after_id)));

      // A historical replay may correct thousands of events. Fetch both header sets once per bounded page.
      const priorProofByRecord=await stages.run("pair_header_evidence", () => readPostgresClassificationHeaderProofs(client,s,[...before.values()],input.participantId,input.deviceId));
      const afterHeaders=await stages.run("pair_header_evidence", () => readPostgresClassificationHeaderProofs(client,s,[...after.values()],input.participantId,input.deviceId));
      const resolved = beforeFormat === 12
        ? await v12PairEvidence(client, s, input, stages, page, before, priorProofByRecord)
        : null;
      const prepareLink = async (row: typeof page[number]): Promise<PendingLink | null> => {
        let oldRecord=before.get(row.before_id);const newRecord=after.get(row.after_id);
        if(!oldRecord||!newRecord||oldRecord.deviceId!==input.deviceId||newRecord.deviceId!==input.deviceId
          ||oldRecord.stream!==newRecord.stream||oldRecord.occurrenceId!==newRecord.occurrenceId
          ||oldRecord.observedAtMs!==newRecord.observedAtMs||oldRecord.stream==="quota") fail();
        const proven = resolved?.get(row.before_id);
        if (proven) oldRecord = proven;
        else {
          const beforeStream=oldRecord.stream,beforeOccurrence=oldRecord.occurrenceId;
          const links=await stages.run("pair_link_evidence", () => readLinks(client,s,input.participantId,beforeStream,[beforeOccurrence],input.generationId));
          const terminal=resolveLinks(oldRecord,links);
          if(terminal.recordId!==oldRecord.recordId||terminal.format!==oldRecord.format){
            oldRecord=(await stages.run("pair_record_evidence", () => readPostgresClassificationRecords(client,s,terminal.format,[terminal.recordId]))).get(terminal.recordId)!;
            if(!oldRecord) fail();
          }
        }
        if(oldRecord.stream==="quota") fail();
        const actualBeforeFormat=oldRecord.format;
        if (proven && !priorProofByRecord.has(`${actualBeforeFormat}:${oldRecord.recordId}`)) fail();
        const oldHeader=priorProofByRecord.get(`${actualBeforeFormat}:${oldRecord.recordId}`)
          ?? (await stages.run("pair_header_evidence", () => readPostgresClassificationHeaderProofs(client,s,[oldRecord],input.participantId,input.deviceId))).get(`${actualBeforeFormat}:${oldRecord.recordId}`)!;
        const newHeader=afterHeaders.get(`${input.format}:${newRecord.recordId}`)!;
        const proof=await prepareAdmittedCorrection({beforeFormat:actualBeforeFormat,afterFormat:input.format,stream:oldRecord.stream,
          beforeParserVersion:oldHeader.parserVersion,afterParserVersion:newHeader.parserVersion,
          beforeRecordJson:oldRecord.recordJson,afterRecordJson:newRecord.recordJson},cataloged);
        if(!proof){
          let candidateJson=newRecord.recordJson;
          if(actualBeforeFormat<12&&input.format===12) candidateJson=telemetryV12AnalyticalProjection(oldRecord.stream,JSON.parse(candidateJson) as TelemetryV12Record);
          if(actualBeforeFormat===10&&input.format>10){const projection=telemetryV11LegacyProjection(oldRecord.stream,JSON.parse(candidateJson) as TelemetryV11Record);if(!projection) fail();candidateJson=projection.canonicalRecord;}
          if(candidateJson!==oldRecord.recordJson) fail();
          return null;
        }
        const tuple=[proof.methodVersion,proof.kind,input.participantId,input.deviceId,owner.owner_digest,
          oldRecord.stream,oldRecord.occurrenceId,oldRecord.observedAtMs,actualBeforeFormat,input.format,
          oldRecord.sourceNamespace,newRecord.sourceNamespace,oldRecord.chunkId,newRecord.chunkId,
          oldRecord.manifestId,newRecord.manifestId,oldHeader.chunkDigest,newHeader.chunkDigest,oldHeader.manifestDigest,newHeader.manifestDigest,
          proof.beforeDigest,proof.afterDigest,proof.invariantDigest,number(owner.revision),number(owner.authority_epoch),
          input.predecessorTokenHash,input.previousGenerationId,input.inputRevision,input.generationId,input.manifestDigest];
        const linkDigest=await sha256Hex(canonicalTelemetryV11Json(tuple));
        return {
          digest: linkDigest,
          key: [input.participantId,input.deviceId,oldRecord.stream,
            encodeTypedTelemetryId(oldRecord.occurrenceId),actualBeforeFormat,oldRecord.sourceNamespace,proof.beforeDigest],
          values: [proof.methodVersion,proof.kind,input.participantId,input.deviceId,owner.owner_digest,
            owner.revision,owner.authority_epoch,oldRecord.stream,encodeTypedTelemetryId(oldRecord.occurrenceId),oldRecord.observedAtMs,
            actualBeforeFormat,input.format,oldRecord.recordId,newRecord.recordId,oldRecord.sourceNamespace,newRecord.sourceNamespace,
            oldRecord.chunkId,newRecord.chunkId,oldRecord.manifestId,newRecord.manifestId,oldHeader.chunkDigest,newHeader.chunkDigest,
            oldHeader.manifestDigest,newHeader.manifestDigest,proof.beforeDigest,proof.afterDigest,proof.invariantDigest,linkDigest,
            proof.beforeRecordJson,proof.afterRecordJson,input.predecessorTokenHash,input.previousGenerationId,input.inputRevision,
            input.generationId,input.manifestDigest],
        };
      };

      // Only prefetched, independent v1.2 pairs have no further reads.
      // Repeated occurrences must see the preceding write before resolving.
      for (let start = 0; start < page.length;) {
        let end = start + 1;
        if (resolved?.has(page[start]!.before_id)) {
          while (end < page.length && end - start < LINKS_PER_INSERT && resolved.has(page[end]!.before_id)) end++;
        }
        const outcomes = await Promise.allSettled(page.slice(start, end).map(prepareLink));
        const links: PendingLink[] = [];
        for (const outcome of outcomes) {
          if (outcome.status === "rejected") {
            // Preserve the original proof order, including the valid prefix
            // on a later refusal. The caller rolls the whole transaction back.
            if (outcome.reason instanceof PostgresClassificationCorrectionError) await insertLinks(client, s, stages, links);
            throw outcome.reason;
          }
          if (outcome.value) links.push(outcome.value);
        }
        await insertLinks(client, s, stages, links);
        start = end;
      }
      oldCursor=page.at(-1)!.before_id;newCursor=page.at(-1)!.after_id;
      if(rows.length<=PAGE) break;
    }
  }
}

/** Archived method1 variants remain independent evidence. Consume only an
 * exact physical canonical variant; missing or differing source evidence is
 * incomplete for a session-provider amendment, never silently known. */
async function assertArchivedSessionProviders(client:PostgresClient,s:string,input:PostgresClassificationActivation,
 sessionId:string,providers:Set<string>,stages:FailureStageContext):Promise<void>{
  const runtime=(await stages.run("session_closure_runtime", () => client.query<{state:string;source_state:string}>(`SELECT state,source_state
    FROM ${t(s,"telemetry_usage_correction_runtime")} WHERE id=1`))).rows;
  if(runtime.length!==1||runtime[0]!.state!=="staged"||!["staged","active"].includes(runtime[0]!.source_state)) fail();
  if(runtime[0]!.source_state!=="active") return;
  const columns=[
    ["source_format","format"],["namespace_id","namespace_id"],["owner_id","owner_id"],["device_id","device_id"],
    ["chunk_id","chunk_id"],["manifest_id","manifest_id"],["source_row_id","source_row_id"],
    ["occurrence_id","occurrence_id"],["event_time_ms","observed_at_ms"],["provider_id","provider_id"],
  ].map(([archive,record])=>[`h.${archive}`,`record.${record}`]);
  const usageColumns=["session_id","model_id","speed_mode_id","api_service_tier_id","surface_id","billing_surface_id",
    "reasoning_effort_id","agent_scope_id","outcome_id","attribution_id","total_input_context_tokens","input_uncached_tokens",
    "input_cache_read_tokens","input_cache_write_tokens","output_text_tokens","output_reasoning_tokens","output_combined_tokens"];
  for(const name of usageColumns) columns.push([`h.${name}`,`usage.${name}`]);
  let cursor="0";
  for(;;){
    const rows=(await stages.run("session_closure_archive_page", () => client.query<{id:string;source_storage_row_id:string;record_digest:Uint8Array;base_digest:Uint8Array;
      source_chunk_digest:Uint8Array;exact:boolean}>(`SELECT h.id::text,h.source_storage_row_id::text,
      h.record_digest,h.base_digest,h.source_chunk_digest,
      (record.id IS NOT NULL AND record.stream=1 AND record.canonical_digest=h.record_digest
        AND ROW(${columns.map(pair=>pair[0]).join(",")}) IS NOT DISTINCT FROM ROW(${columns.map(pair=>pair[1]).join(",")})
        AND EXISTS (SELECT 1 FROM ${t(s,"typed_telemetry_owner_memberships")} membership
          WHERE membership.namespace_id=record.namespace_id AND membership.owner_id=record.owner_id
           AND membership.source_format=record.format AND membership.participant_id=h.participant_id)) AS exact
      FROM ${t(s,"telemetry_usage_correction_history")} h
      JOIN ${t(s,"telemetry_usage_correction_facts")} fact ON fact.history_id=h.id AND fact.method_version=1
      JOIN ${t(s,"typed_telemetry_identifiers")} session ON session.id=h.session_id
      LEFT JOIN ${t(s,"typed_telemetry_records")} record ON record.id=h.source_storage_row_id AND record.format=h.source_format
      LEFT JOIN ${t(s,"typed_telemetry_usage")} usage ON usage.record_id=record.id
      WHERE h.participant_id=$1 AND h.owner_digest=(SELECT decode(owner.owner_digest,'hex')
        FROM ${t(s,"storage_v11_owner_links")} owner WHERE owner.participant_id=$1 AND owner.state='active')
        AND session.value=$2 AND h.id>$3::bigint ORDER BY h.id LIMIT 201`,
      [input.participantId,encodeTypedTelemetryId(sessionId),cursor]))).rows;
    const page=rows.slice(0,PAGE);if(!page.length) break;
    if(page.some(row=>row.exact!==true)) fail();
    const records=await stages.run("session_closure_archive_records", () => readPostgresClassificationRecords(client,s,10,page.map(row=>row.source_storage_row_id)));
    const links=await stages.run("session_closure_archive_links", () => readLinks(client,s,input.participantId,"usage",[...new Set([...records.values()].map(record=>record.occurrenceId))],input.generationId));
    const headers=new Map<string,{readonly chunkDigest:string;readonly manifestDigest:string|null}>();
    for(const device of new Set([...records.values()].map(record=>record.deviceId))){
      for(const [key,value] of await stages.run("session_closure_archive_headers", () => readPostgresClassificationHeaderProofs(client,s,[...records.values()].filter(record=>record.deviceId===device),input.participantId,device))) headers.set(key,value);
    }
    for(const row of page){
      const record=records.get(row.source_storage_row_id);if(!record||record.stream!=="usage") fail();
      let assertion:Awaited<ReturnType<typeof prepareAnalyticsReplayUsageCorrectionAssertion>>;
      try{assertion=await prepareAnalyticsReplayUsageCorrectionAssertion({format:"v1",recordJson:record.recordJson});}catch{return fail();}
      if(assertion.recordDigest!==hex(row.record_digest)||assertion.baseDigest!==hex(row.base_digest)
        ||headers.get(`10:${record.recordId}`)?.chunkDigest!==hex(row.source_chunk_digest)) fail();
      const provider=(JSON.parse(resolveLinks(record,links).recordJson) as {provider?:unknown}).provider;
      if(provider!=="openai_codex") fail();providers.add(provider);
    }
    cursor=page.at(-1)!.id;if(rows.length<=PAGE) break;
  }
}

/** Unknown sessions stay pending. An attempted known session must prove the
 * complete current/candidate usage set across every day at final activation. */
async function assertSessionClassificationClosure(client: PostgresClient,s:string,input:PostgresClassificationActivation,
 sets:ClassificationWork,stages:FailureStageContext):Promise<void>{
  let sessionCursor="0";
  for(;;){
    const sessions=(await stages.run("session_closure_link_page", () => client.query<{id:string}>(`SELECT DISTINCT after_record_id AS id
      FROM ${t(s,"telemetry_classification_correction_links")}
      WHERE participant_id=$1 AND device_id=$2 AND generation_id=$3 AND stream='session'
        AND after_record_id>$4::bigint ORDER BY id LIMIT 201`,
      [input.participantId,input.deviceId,input.generationId,sessionCursor]))).rows;
    const sessionPage=sessions.slice(0,PAGE);if(!sessionPage.length) break;
    const after=await stages.run("session_closure_records", () => readPostgresClassificationRecords(client,s,input.format,sessionPage.map(row=>row.id)));
    for(const session of after.values()){
      let formatCursor=0,recordCursor="0";const providers=new Set<string>();
      for(;;){
        const rows=await sets.session(encodeTypedTelemetryId(session.occurrenceId),formatCursor,recordCursor);
        const page=rows.slice(0,PAGE);if(!page.length) break;
        for(const format of [10,11,12] as const){
          const ids=page.filter(row=>row.format===format).map(row=>row.id);if(!ids.length) continue;
          const records=await stages.run("session_closure_usage_records", () => readPostgresClassificationRecords(client,s,format,ids));
          const links=byOccurrence(await stages.run("session_closure_links", () => readLinks(client,s,input.participantId,"usage",[...new Set([...records.values()].map(row=>row.occurrenceId))],input.generationId)));
          for(const record of records.values()){
            const effective=resolveLinks(record,links.get(record.occurrenceId) ?? []);
            const provider=(JSON.parse(effective.recordJson) as {provider?:unknown}).provider;
            if(typeof provider!=="string") fail();providers.add(provider);
            if(provider!=="openai_codex"||providers.size>1) fail();
          }
        }
        formatCursor=page.at(-1)!.format;recordCursor=page.at(-1)!.id;if(rows.length<=PAGE) break;
      }
      await assertArchivedSessionProviders(client,s,input,session.occurrenceId,providers,stages);
      if(providers.size!==1) fail();
    }
    sessionCursor=sessionPage.at(-1)!.id;if(sessions.length<=PAGE) break;
  }
}
