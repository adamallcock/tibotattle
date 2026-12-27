/** Negotiated device sync. A recorded refusal can only restrict a proposal.
 * It never grants write authority, substitutes an occurrence or activates a day. */
import {
  canonicalTelemetryV12Json,
  MAX_TELEMETRY_V12_DOMAIN_DAYS,
} from "@app-usagemonitor/telemetry-contract";
import { sha256Hex } from "./crypto";
import { ApiError } from "./errors";
import { markTelemetryActivationRefusalPhase } from "./telemetry-activation-observation";
import { quotePostgresIdentifier, type PostgresClient } from "./postgres-client";
import type { PostgresTypedV12Principal } from "./postgres-typed-v12-admission";
import type { TelemetryV12DomainPredecessor } from "./telemetry-v12-domain";
import { currentDeviceDays, readV12OwnerPlan, sameDayReference, scopedV12Plan, type HistorySelection, type OwnerPlan } from "./postgres-v12-owner-plan";
import { isReconciliationDay } from "./v12-domain-recovery";

const REQUEST = "telemetry-sync-plan-request-v1.2";
const RESPONSE = "telemetry-sync-plan-v1.2";
const DIGEST = /^[0-9a-f]{64}$/u;
const GENERATION = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
const DAY = 86_400_000;

export interface SyncPlanRequest {
  readonly schemaVersion: typeof REQUEST;
  readonly previousGenerationId: string | null;
  readonly legacyFingerprint: string;
  readonly fromDay: string;
  readonly throughDay: string;
  readonly daysDigest: string;
}

type SyncPlanBase = { readonly schemaVersion: typeof RESPONSE; readonly daysDigest: string };
export type SyncPlanResponse = SyncPlanBase & (
  | { readonly state: "full"; readonly predecessor: TelemetryV12DomainPredecessor }
  | { readonly state: "held"; readonly heldThroughDay: string }
  | { readonly state: "scoped"; readonly heldThroughDay: string; readonly predecessor: TelemetryV12DomainPredecessor;
      readonly retainedDays: OwnerPlan["acceptedDays"] }
);

export interface SyncSelection {
  readonly history: HistorySelection;
  readonly heldThroughDay: string;
  readonly refusedManifestDigest: string;
  readonly plan: OwnerPlan;
}

export function parseSyncPlanRequest(input: unknown): SyncPlanRequest {
  const value = input as Partial<SyncPlanRequest>;
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).length !== 6
      || !["schemaVersion", "previousGenerationId", "legacyFingerprint", "fromDay", "throughDay", "daysDigest"]
        .every(key => Object.hasOwn(value, key))
      || value.schemaVersion !== REQUEST
      || !(value.previousGenerationId === null || (typeof value.previousGenerationId === "string"
        && GENERATION.test(value.previousGenerationId)))
      || typeof value.legacyFingerprint !== "string" || !DIGEST.test(value.legacyFingerprint)
      || typeof value.daysDigest !== "string" || !DIGEST.test(value.daysDigest)
      || !isReconciliationDay(value.fromDay) || !isReconciliationDay(value.throughDay)
      || value.throughDay < value.fromDay
      || Date.parse(value.throughDay) - Date.parse(value.fromDay) >= MAX_TELEMETRY_V12_DOMAIN_DAYS * DAY) {
    throw new ApiError(400, "BODY_INVALID");
  }
  return value as SyncPlanRequest;
}

function holds(schema: string): string {
  return schema + "." + quotePostgresIdentifier("telemetry_v12_activation_holds");
}

function conflict(): never {
  throw markTelemetryActivationRefusalPhase(new ApiError(409, "TELEMETRY_MANIFEST_CONFLICT"), "state");
}

/** Only a change to the refused prefix or an intervening foreign head
 * justifies retrying the full proof. Appending later dates and activating a
 * clean suffix must not trigger an expensive repeat of the old refusal. */
function evidenceDigest(throughDay: string, days: OwnerPlan["latestDays"],
  foreignHead: string | null): Promise<string> {
  return sha256Hex(canonicalTelemetryV12Json({ foreignHead, days: days.filter(day => day.day <= throughDay) }));
}

/** Roll back all proof writes before storing this one advisory row under
 * the participant serialization lock. Bind the full original prefix, even
 * after a second conflict in a negotiated suffix. */
export async function rememberRekey(client: PostgresClient, schema: string,
  principal: PostgresTypedV12Principal, generationId: string | null, throughDay: string, digest: string,
  submitted: OwnerPlan["latestDays"]): Promise<void> {
  if (!isReconciliationDay(throughDay) || !DIGEST.test(digest)
      || !submitted.some(day => day.day === throughDay)) conflict();
  const accepted = generationId ? await currentDeviceDays(client, schema, principal, generationId, "complete") : [];
  const evidence = await evidenceDigest(throughDay, submitted, accepted.length ? null : generationId);
  const receipt = await client.query(
    `INSERT INTO ${holds(schema)} AS h
       (participant_id, device_id, held_through_day, refused_manifest_digest, refused_evidence_digest, updated_at)
     VALUES ($1, $2, $3::date, $4, $5, clock_timestamp())
     ON CONFLICT (participant_id, device_id) DO UPDATE
       SET held_through_day = EXCLUDED.held_through_day,
           refused_manifest_digest = EXCLUDED.refused_manifest_digest,
           refused_evidence_digest = EXCLUDED.refused_evidence_digest,
           updated_at = EXCLUDED.updated_at
       WHERE h.held_through_day BETWEEN $6::date AND $7::date`,
    [principal.participantId, principal.deviceId, throughDay, digest, evidence,
      submitted[0]!.day, submitted.at(-1)!.day],
  );
  if (receipt.rowCount !== 1) conflict();
}

/** A new prefix can still omit an occurrence from its earliest READY
 * version. Only refresh the evidence fingerprint of an existing re-key
 * hold over that day. A failed closure cannot create or extend a hold. */
export async function recheckExistingHold(client: PostgresClient, schema: string,
  principal: PostgresTypedV12Principal, generationId: string | null, failedDay: string,
  submitted: OwnerPlan["latestDays"]): Promise<boolean> {
  const existing = (await client.query<{ held: string }>(
    `SELECT to_char(held_through_day,'YYYY-MM-DD') AS held FROM ${holds(schema)}
      WHERE participant_id=$1 AND device_id=$2 AND held_through_day BETWEEN $3::date AND $4::date`,
    [principal.participantId, principal.deviceId, failedDay, submitted.at(-1)!.day],
  )).rows[0];
  if (!existing) return false;
  const accepted = generationId ? await currentDeviceDays(client, schema, principal, generationId, "complete") : [];
  const evidence = await evidenceDigest(existing.held, submitted, accepted.length ? null : generationId);
  const result = await client.query(
    `UPDATE ${holds(schema)} SET refused_evidence_digest=$3, updated_at=clock_timestamp()
      WHERE participant_id=$1 AND device_id=$2 AND held_through_day=$4::date`,
    [principal.participantId, principal.deviceId, evidence, existing.held],
  );
  return result.rowCount === 1;
}

export async function clearCoveredRekey(client: PostgresClient, schema: string,
  principal: PostgresTypedV12Principal, fromDay: string, throughDay: string): Promise<void> {
  await client.query(
    `DELETE FROM ${holds(schema)} WHERE participant_id=$1 AND device_id=$2
        AND held_through_day BETWEEN $3::date AND $4::date`,
    [principal.participantId, principal.deviceId, fromDay, throughDay],
  );
}

/** A duplicate registration returns an existing immutable manifest. Its
 * creation time cannot tell us which version this device just registered.
 * The participant lock covers this read and the ordinary READY inventory.
 * The owner maintenance path always keeps its own creation-order policy. */
async function registeredDays(client: PostgresClient, schema: string, principal: PostgresTypedV12Principal,
  created: OwnerPlan["latestDays"]): Promise<OwnerPlan["latestDays"]> {
  const rows = (await client.query<{ day: string; id: string | null; digest: string }>(
    `SELECT to_char(r.chunk_day,'YYYY-MM-DD') AS day, m.id, r.manifest_digest AS digest
       FROM ${schema}.${quotePostgresIdentifier("telemetry_v12_day_registrations")} r
       LEFT JOIN ${schema}.${quotePostgresIdentifier("telemetry_v12_day_manifests")} m
         ON m.participant_id=r.participant_id AND m.device_id=r.device_id
        AND m.chunk_day=r.chunk_day AND m.manifest_digest=r.manifest_digest AND m.state='ready'
      WHERE r.participant_id=$1 AND r.device_id=$2 ORDER BY r.chunk_day LIMIT $3`,
    [principal.participantId, principal.deviceId, MAX_TELEMETRY_V12_DOMAIN_DAYS + 1],
  )).rows;
  if (!rows.length) return created;
  if (rows.length > created.length) conflict();
  const byDay = new Map(rows.map(row => [row.day, row]));
  if (byDay.size !== rows.length) conflict();
  const result = created.map(day => {
    const selected = byDay.get(day.day);
    if (!selected) return day;
    if (!selected.id || !GENERATION.test(selected.id) || !DIGEST.test(selected.digest)) conflict();
    byDay.delete(day.day);
    return { day: day.day, manifestId: selected.id, manifestDigest: selected.digest };
  });
  if (byDay.size) conflict();
  return result;
}

/** The participant cannot choose the boundary or substitute another
 * unregistered variant. Rebuild the same vector under the lock at activation.
 * A fully held plan has no predecessor token and never calls activation. */
export async function selectSyncPlan(client: PostgresClient, schema: string,
  principal: PostgresTypedV12Principal, generationId: string | null, request?: SyncPlanRequest):
  Promise<SyncSelection | Extract<SyncPlanResponse, { state: "held" }> | null> {
  const hold = (await client.query<{ held: string; refused: string; evidence: string }>(
    `SELECT to_char(held_through_day,'YYYY-MM-DD') AS held, refused_manifest_digest AS refused,
            refused_evidence_digest AS evidence
       FROM ${holds(schema)} WHERE participant_id=$1 AND device_id=$2`,
    [principal.participantId, principal.deviceId],
  )).rows[0];
  if (hold && (!isReconciliationDay(hold.held) || !DIGEST.test(hold.refused) || !DIGEST.test(hold.evidence))) conflict();
  if (request && hold && (hold.held < request.fromDay || hold.held > request.throughDay)) conflict();
  if (!request && !hold) conflict();
  const { latestDays: created, earliestDays } = await readV12OwnerPlan(client, schema, principal);
  const latestDays = await registeredDays(client, schema, principal, created);
  if (request && (latestDays.length !== (Date.parse(request.throughDay) - Date.parse(request.fromDay)) / DAY + 1
      || request.fromDay !== latestDays[0]?.day || request.throughDay !== latestDays.at(-1)?.day
      || request.daysDigest !== await sha256Hex(canonicalTelemetryV12Json(latestDays)))) conflict();
  if (!hold) return null;
  const accepted = generationId ? await currentDeviceDays(client, schema, principal, generationId, "complete") : [];
  const foreignHead = accepted.length ? null : generationId;
  if (hold.evidence !== await evidenceDigest(hold.held, latestDays, foreignHead)) {
    if (!request) conflict();
    return null;
  }
  const retained = accepted.filter(day => day.day <= hold.held);
  const pending = latestDays.filter(day => day.day <= hold.held);
  if (pending.length === retained.length && pending.every((day, index) => sameDayReference(retained[index], day))) {
    if (!request) conflict();
    return null;
  }
  // No domain can span a gap or substitute another device's manifests. Keep
  // the whole request pending when no safe contiguous vector is available.
  if (foreignHead || hold.held === latestDays.at(-1)?.day || (retained.length && retained.at(-1)!.day !== hold.held)) {
    if (!request) conflict();
    return { schemaVersion: RESPONSE, state: "held", daysDigest: request.daysDigest, heldThroughDay: request.throughDay };
  }
  const history = { reconcileFromDay: new Date(Date.parse(hold.held) + DAY).toISOString().slice(0, 10), generationId };
  const plan = await scopedV12Plan(client, schema, principal, latestDays, earliestDays, accepted, history);
  return { history, heldThroughDay: hold.held, refusedManifestDigest: hold.refused, plan };
}

export function syncPlanReceipt(request: SyncPlanRequest, predecessor: TelemetryV12DomainPredecessor,
  selection?: SyncSelection): SyncPlanResponse {
  const base = { schemaVersion: RESPONSE, daysDigest: request.daysDigest, predecessor } as const;
  if (!selection) return { ...base, state: "full" };
  return { ...base, state: "scoped", heldThroughDay: selection.heldThroughDay,
    retainedDays: selection.plan.acceptedDays.filter(day => day.day <= selection.heldThroughDay) };
}
