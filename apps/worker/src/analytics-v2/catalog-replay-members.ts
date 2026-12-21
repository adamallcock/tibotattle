/** Compare catalog replay output with the exact saved per-owner evidence. */
import type { PostgresClient } from "../postgres-client";
import type { AnalyticsV2OwnerDayPriceRow } from "./contract";
import { ANALYTICS_V2_TABLES as T } from "./contract";
import { analyticsV2ContributionDigests } from "./owner-sets";
import { fail, quoteSchema, type PreparedDailyCandidate } from "./store-run";

export interface CatalogReplayMemberChanges {
  readonly blockedDays: ReadonlySet<string>;
  readonly changedOwners: ReadonlyMap<string, ReadonlySet<string>>;
}

export async function readAnalyticsV2CatalogReplayMemberChanges(client: PostgresClient, options: {
  readonly schema: string;
  readonly days: readonly string[];
  readonly candidates: readonly PreparedDailyCandidate[];
  readonly prices: readonly AnalyticsV2OwnerDayPriceRow[];
  readonly evidenceOwners: ReadonlyMap<string, readonly string[]>;
}): Promise<CatalogReplayMemberChanges> {
  const requested = new Set(options.days);
  const blockedDays = new Set<string>();
  const changedOwners = new Map<string, Set<string>>();
  const candidates = options.candidates.filter((candidate) => requested.has(candidate.day));
  const byDay = new Map(candidates.map((candidate) => [candidate.day, candidate]));
  for (const day of requested) {
    const candidate = byDay.get(day), owners = options.evidenceOwners.get(day);
    if (!candidate || !owners) { blockedDays.add(day); continue; }
    const computed = new Set(candidate.members.filter((member) => member.origin === "computed")
      .map((member) => member.ownerDigest));
    const evidence = new Set(owners);
    if (owners.some((owner) => !computed.has(owner)) || [...computed].some((owner) => !evidence.has(owner))) {
      blockedDays.add(day);
    }
  }
  for (const candidate of candidates) {
    // A retained contribution has no new catalog-bound source projection.
    // Its old aggregate cannot prove the new provider derivation.
    if (candidate.members.some((member) => member.origin === "saved" || member.origin === "retained")) {
      blockedDays.add(candidate.day);
    }
  }
  const incoming = candidates.filter((candidate) => !blockedDays.has(candidate.day)).flatMap((candidate) =>
    candidate.members.filter((member) => member.origin === "computed").map((member) => ({
      day: candidate.day, owner: member.ownerDigest, values: member.values, devices: member.devices,
    })));
  if (incoming.length > 100_000) return fail("ANALYTICS_V2_CATALOG_REPLAY_SOURCE_UNAVAILABLE");
  if (!incoming.length) return { blockedDays, changedOwners };
  const s = quoteSchema(options.schema);
  const result = await client.query<{ day: string; owner_digest: string; version: number | null;
    devices: number | null; stable_values_sha256: string | null; inputs_sha256: string | null }>(
    `SELECT k.day::text,k.owner_digest,c.version,c.devices,c.stable_values_sha256::text,
       coalesce(a.inputs_sha256,p.inputs_sha256)::text AS inputs_sha256
     FROM jsonb_to_recordset($1::jsonb) AS k(day date,owner_digest text)
     LEFT JOIN LATERAL (SELECT * FROM ${s}.${T.dailyContributions} c
       WHERE c.day=k.day AND c.owner_digest=k.owner_digest ORDER BY version DESC LIMIT 1) c ON true
     LEFT JOIN ${s}.${T.contributionPriceInputs} a
       ON a.day=k.day AND a.owner_digest=k.owner_digest AND a.version=c.version
       AND a.values_sha256=c.values_sha256 AND a.run_id=c.run_id AND a.kernel_id=c.price_kernel_id
     LEFT JOIN ${s}.${T.ownerDay} d ON d.day=k.day AND d.owner_digest=k.owner_digest
       AND d.run_id=c.run_id AND d.kernel_id=c.price_kernel_id AND d.manifest_version=c.manifest_version
       AND d.daily=c.daily_values
     LEFT JOIN ${s}.${T.ownerDayPrice} p ON p.day=d.day AND p.owner_digest=d.owner_digest
       AND p.run_id=d.run_id AND p.kernel_id=d.kernel_id AND p.manifest_version=d.manifest_version
     ORDER BY k.day,k.owner_digest`,
    [JSON.stringify(incoming.map(({ day, owner }) => ({ day, owner_digest: owner })))]);
  if (result.rows.length !== incoming.length) return fail("ANALYTICS_V2_STATE_INVALID", "catalogReplayMembers");
  const rows = new Map(result.rows.map((row) => [`${row.day}\0${row.owner_digest}`, row]));
  const prices = new Map<string, string>();
  for (const price of options.prices) if (requested.has(price.day)) {
    prices.set(`${price.day}\0${price.ownerDigest}`, price.inputs.sha256);
  }
  for (const member of incoming) {
    const key = `${member.day}\0${member.owner}`;
    const prior = rows.get(key);
    if (!prior) return fail("ANALYTICS_V2_STATE_INVALID", "catalogReplayMembers");
    const digest = await analyticsV2ContributionDigests(member.values);
    const values = member.values as Record<string, unknown> | null;
    const counts = values?.counts as Record<string, unknown> | undefined;
    const incomingPrice = prices.get(key) ?? null;
    if (typeof counts?.usage === "number" && counts.usage > 0 && incomingPrice === null) {
      blockedDays.add(member.day);
      continue;
    }
    if (prior.stable_values_sha256 !== digest.stableValuesSha256 || prior.devices !== member.devices
        || prior.inputs_sha256 !== incomingPrice) {
      const owners = changedOwners.get(member.day) ?? new Set<string>();
      owners.add(member.owner);
      changedOwners.set(member.day, owners);
    }
  }
  for (const day of blockedDays) changedOwners.delete(day);
  return { blockedDays, changedOwners };
}
