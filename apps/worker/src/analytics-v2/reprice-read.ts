/**
 * Bounded metadata planning and private saved-contribution reads for
 * K-REPRICE, and the equivalence reads that let a published head keep its
 * non-current spend.
 *
 * S-PRICE (K-MANIFEST audit F2): the target is the stamp's price identity
 * (kernel_id, manifest_version). Version 1 targets the kernel's compiled
 * registry, which must be the one this process prices with. A manifest
 * version m >= 2 targets this process's registry (the cards S-BIND bound),
 * which must be stored manifest m's compat registry (read in SQL from its
 * envelope) and the registry recomputed from the cards' bytes
 * (price-identity.ts): a plan can never target a manifest this process does
 * not price with. The store binds each recorded equivalence's registry to its
 * identity in SQL (0079's triggers), and names the model catalog each
 * identity bound (0081's analytics_v2_price_identity_catalogs; S-DELTA §6.4),
 * so an equivalence is valid for (kernel, registry, pricing method, catalog
 * core): readAnalyticsV2ServingEquivalences serves on exactly that, while the
 * job keeps the exact-target readAnalyticsV2RepriceEquivalences.
 */
import type { PostgresClient } from "../postgres-client";
import { canonicalJson } from "../canonical-json";
import { sha256Hex } from "../crypto";
import { createV11DailyProjectionValues } from "../../vendor/analytics-d43c8f92/entry";
import { analyticsV2ProcessPriceRegistry } from "./price-identity";
import { quotedSchema } from "./owners";
import { analyticsV2ExclusionsSha256, analyticsV2ExcludedOn, type AnalyticsV2ExclusionRow } from "./exclusions";
import type { AnalyticsV2RunStamp } from "./kernel";
import { ANALYTICS_V2_TABLES as T } from "./contract";
import { ANALYTICS_V2_REPRICE_TABLES as R, ANALYTICS_V2_REPRICE_LIMITS,
  validAnalyticsV2RepriceBounds, repriceFail, type AnalyticsV2RepriceBounds,
  type AnalyticsV2RepriceHead, type AnalyticsV2RepriceMember } from "./reprice";

type Row = Record<string, unknown>;
const integer = (value: unknown): number => {
  const n = typeof value === "string" && /^\d+$/u.test(value) ? Number(value) : value;
  if (typeof n !== "number" || !Number.isSafeInteger(n) || n < 0) repriceFail("ANALYTICS_V2_REPRICE_INVALID");
  return n as number;
};
/** Stored completed receipts are closed, bounded and arithmetically consistent. */
export function validAnalyticsV2RepriceStoredReceipt(value: unknown, planSha256: unknown): boolean {
  if(!value || typeof value !== "object" || Array.isArray(value)) return false;
  const v = value as Record<string,unknown>;
  if(Object.keys(v).sort().join(",") !== "counts,planSha256,refusals,replayed,schema,status"
    || v.schema !== "analytics-v2-reprice-execution-v1" || v.status !== "complete" || v.replayed !== false
    || v.planSha256 !== planSha256 || typeof v.planSha256 !== "string" || !/^[0-9a-f]{64}$/u.test(v.planSha256)
    || !v.counts || typeof v.counts !== "object" || Array.isArray(v.counts)
    || !v.refusals || typeof v.refusals !== "object" || Array.isArray(v.refusals)) return false;
  const counts = v.counts as Record<string,unknown>,refusals = v.refusals as Record<string,unknown>;
  if(Object.keys(counts).sort().join(",") !== "changed,contributionVersions,equivalent,planned,refused,unchanged"
    || Object.keys(refusals).sort().join(",") !== "contribution_invalid,member_link_unavailable,owner_set_unavailable,price_input_association_unproven,price_inputs_corrupt,price_inputs_unavailable,reprice_membership_or_evidence_drift") return false;
  const bounded = (n: unknown,max: number) => typeof n === "number" && Number.isSafeInteger(n) && n >= 0 && n <= max;
  if(!Object.entries(counts).every(([key,n]) => bounded(n,key === "contributionVersions" ? 1000 : 32))
    || !Object.values(refusals).every((n) => bounded(n,32))) return false;
  return (counts.changed as number)+(counts.equivalent as number)+(counts.unchanged as number)+(counts.refused as number)
      === counts.planned && Object.values(refusals).reduce<number>((sum,n) => sum+(n as number),0) === counts.refused;
}
/**
 * The identity a reprice prices to: the stamp's kernel and manifest version
 * with the registry and pricing method this process's daily values declare.
 * Version 1 also requires that registry to be the kernel entry's (unchanged);
 * a manifest version m >= 2 carries the process registry, which the metadata
 * read binds to stored manifest m's compat registry.
 */
export function analyticsV2RepriceTarget(stamp: AnalyticsV2RunStamp) {
  const identity = createV11DailyProjectionValues("2026-01-01");
  if (stamp.manifestVersion === 1 && stamp.kernel.priceRegistrySha256 !== identity.registrySha256) {
    repriceFail("ANALYTICS_V2_REPRICE_INVALID");
  }
  return { kernelId: stamp.kernel.kernelId, manifestVersion: stamp.manifestVersion,
    registrySha256: identity.registrySha256, pricingMethodVersion: identity.pricingMethodVersion };
}
/** A reprice target as the metadata read uses it (the kernel and manifest only name it). */
interface RepriceTarget {
  readonly kernelId: number; readonly manifestVersion: number;
  readonly registrySha256: string; readonly pricingMethodVersion: string;
}
export interface AnalyticsV2RepriceMetadata {
  readonly headRows: readonly Row[]; readonly memberRows: readonly Row[];
  readonly exclusionsSha256: string; readonly sourceSha256: ReadonlyMap<string, string>;
  readonly counts: { readonly heads: number; readonly members: number; readonly inputBytes: number };
  readonly caps: { readonly heads: boolean; readonly members: boolean; readonly inputBytes: boolean };
  readonly planSha256: string;
}
/**
 * The reprice tables, for a manifest target (version >= 2) S-PRICE's identity
 * table too, and for the serving read (`catalog`) 0081's identity catalog
 * function.
 */
async function schemaPresent(client: PostgresClient, s: string, manifestVersion = 1, catalog = false): Promise<void> {
  const result = await client.query<{ present: boolean }>(`SELECT to_regclass($1) IS NOT NULL
    AND to_regclass($2) IS NOT NULL AND ($3::text IS NULL OR to_regclass($3) IS NOT NULL)
    AND ($4::text IS NULL OR to_regprocedure($4) IS NOT NULL) AS present`,
  [`${s}.${R.runs}`, `${s}.${R.equivalences}`, manifestVersion === 1 ? null : `${s}.${T.manifestPrices}`,
    catalog ? `${s}.analytics_v2_price_identity_catalog(smallint,integer)` : null]);
  if (result.rows.length !== 1 || result.rows[0]?.present !== true) repriceFail("ANALYTICS_V2_REPRICE_SCHEMA_UNAVAILABLE");
}
/**
 * A manifest target (version >= 2) is this process's registry, recomputed from
 * the cards' bytes, and stored manifest m's compat registry and version;
 * anything else is ANALYTICS_V2_REPRICE_INVALID.
 */
async function assertManifestTarget(client: PostgresClient, s: string, target: RepriceTarget): Promise<void> {
  let own;
  try {
    own = await analyticsV2ProcessPriceRegistry();
  } catch {
    return repriceFail("ANALYTICS_V2_REPRICE_INVALID");
  }
  if (own.registrySha256 !== target.registrySha256) repriceFail("ANALYTICS_V2_REPRICE_INVALID");
  const compat = await client.query<Row>(`SELECT registry_sha256,registry_version
    FROM ${s}.analytics_v2_catalog_manifest_compat($1::integer)`, [target.manifestVersion]);
  if (compat.rows.length !== 1 || compat.rows[0]!.registry_sha256 !== target.registrySha256
    || compat.rows[0]!.registry_version !== own.registryVersion) repriceFail("ANALYTICS_V2_REPRICE_INVALID");
}
/** No compressed inputs or daily documents are fetched by metadata planning. */
export async function readAnalyticsV2RepriceMetadata(client: PostgresClient, options: {
  readonly schema: string; readonly bounds: AnalyticsV2RepriceBounds; readonly stamp: AnalyticsV2RunStamp;
  readonly headDays?: readonly string[];
}): Promise<AnalyticsV2RepriceMetadata> {
  validAnalyticsV2RepriceBounds(options.bounds);
  const target = analyticsV2RepriceTarget(options.stamp);
  return readRepriceMetadata(client, { ...options, target, planStamp: options.stamp });
}
/**
 * The metadata read for `target` (planning, execution and both equivalence
 * reads). `planStamp` enters the plan digest; the serving read has none and
 * never uses its digest.
 */
async function readRepriceMetadata(client: PostgresClient, options: {
  readonly schema: string; readonly bounds: AnalyticsV2RepriceBounds; readonly target: RepriceTarget;
  readonly planStamp: AnalyticsV2RunStamp | null; readonly headDays?: readonly string[];
}): Promise<AnalyticsV2RepriceMetadata> {
  const bounds = validAnalyticsV2RepriceBounds(options.bounds), s = quotedSchema(options.schema);
  const target = options.target;
  await schemaPresent(client, s, target.manifestVersion);
  if (target.manifestVersion !== 1) await assertManifestTarget(client, s, target);
  const heads = await client.query<Row>(`SELECT day::text,revision,payload_sha256::text,run_id::text,
    kernel_id::integer,manifest_version,
    EXISTS(SELECT 1 FROM ${s}.${T.ownerSetBootstrap} b WHERE b.day=p.day) AS recorded
    FROM ${s}.${T.publishedDaily} p WHERE day BETWEEN $1::date AND $2::date
      AND ($6::date[] IS NULL OR day=ANY($6::date[]))
      AND ($6::date[] IS NOT NULL
        OR payload #>> '{apiEquivalentSpend,registrySha256}' IS DISTINCT FROM $3
        OR payload #>> '{apiEquivalentSpend,pricingMethodVersion}' IS DISTINCT FROM $4)
    ORDER BY day LIMIT $5`, [bounds.fromDay, bounds.throughDay, target.registrySha256,
    target.pricingMethodVersion, bounds.maxDays + 1, options.headDays ?? null]);
  const headCap = heads.rows.length > bounds.maxDays;
  const headRows = heads.rows.slice(0, bounds.maxDays);
  const days = headRows.map((row) => String(row.day));
  const members = await client.query<Row>(`SELECT m.day::text,m.owner_digest,c.version,c.devices,
    c.values_sha256::text,c.run_id::text,c.price_kernel_id::integer,
    octet_length(c.daily_values::text) AS values_bytes,l.participant_id,
    coalesce(a.run_id,p.run_id)::text AS price_run_id,coalesce(a.kernel_id,p.kernel_id)::integer AS input_kernel_id,
    coalesce(a.inputs_sha256,p.inputs_sha256)::text AS inputs_sha256,
    coalesce(a.projection_version,p.projection_version) AS projection_version,coalesce(a.codec,p.codec) AS codec,
    coalesce(a.input_events,p.input_events) AS input_events,
    octet_length(coalesce(a.inputs,p.inputs)) AS input_bytes,
    a.values_sha256::text AS input_values_sha256
    FROM ${s}.${T.dailyOwnerSets} m
    LEFT JOIN LATERAL (SELECT * FROM ${s}.${T.dailyContributions} c
      WHERE c.day=m.day AND c.owner_digest=m.owner_digest ORDER BY version DESC LIMIT 1) c ON true
    LEFT JOIN ${s}.storage_v11_owner_links l ON l.owner_digest=m.owner_digest
    LEFT JOIN ${s}.${T.ownerDayPrice} p ON p.owner_digest=m.owner_digest AND p.day=m.day
    LEFT JOIN ${s}.${R.contributionPriceInputs} a ON a.day=m.day AND a.owner_digest=m.owner_digest AND a.version=c.version
    WHERE m.day=ANY($1::date[]) ORDER BY m.day,m.owner_digest COLLATE "C" LIMIT $2`, [days, bounds.maxMembers + 1]);
  const memberCap = members.rows.length > bounds.maxMembers;
  const memberRows = members.rows.slice(0, bounds.maxMembers).map((row) => ({ ...row }));
  // The same whole-table identity as full refresh and the public historical reader.
  const exclusions = await client.query<Row>(`SELECT exclusion_id,participant_id,scope,state,
    (extract(epoch FROM effective_at)*1000000)::bigint::text AS effective_at_us,
    (extract(epoch FROM expires_at)*1000000)::bigint::text AS expires_at_us
    FROM ${s}.community_aggregate_exclusions ORDER BY exclusion_id COLLATE "C" LIMIT 10001`);
  if (exclusions.rows.length > 10000) repriceFail("ANALYTICS_V2_REPRICE_LIMIT");
  const exclusionRows: AnalyticsV2ExclusionRow[] = exclusions.rows.map((row) => ({ exclusionId: String(row.exclusion_id),
    participantId: String(row.participant_id), scope: String(row.scope), state: String(row.state),
    effectiveAtUs: integer(row.effective_at_us), expiresAtUs: row.expires_at_us === null ? null : integer(row.expires_at_us) }));
  const exclusionsSha256 = await analyticsV2ExclusionsSha256(exclusionRows);
  let inputBytes = 0, valuesBytes = 0, events = 0;
  for (const row of memberRows) {
    if (row.input_values_sha256 !== null && row.input_values_sha256 !== row.values_sha256) {
      repriceFail("ANALYTICS_V2_REPRICE_INVALID");
    }
    row.excluded = analyticsV2ExcludedOn(exclusionRows.filter((x) => x.participantId === row.participant_id
      && x.scope === "community_weekly" && x.state === "active"), String(row.day));
    inputBytes += row.input_bytes === null ? 0 : integer(row.input_bytes);
    valuesBytes += row.values_bytes === null ? 0 : integer(row.values_bytes);
    events += row.input_events === null ? 0 : integer(row.input_events);
  }
  const byteCap = inputBytes > bounds.maxInputBytes || valuesBytes > bounds.maxInputBytes
    || events > ANALYTICS_V2_REPRICE_LIMITS.events;
  const sourceSha256 = new Map<string, string>();
  for (const head of headRows) {
    const source = memberRows.filter((m) => m.day === head.day).map((m) => [m.owner_digest,m.version,m.devices,
      m.values_sha256,m.run_id,m.price_kernel_id,m.participant_id,m.excluded,
      m.inputs_sha256,m.projection_version,m.codec,m.input_events]);
    // Once a body was proved at creation, identical codec document digest
    // survives harmless replacement run IDs. First association stays strict.
    sourceSha256.set(String(head.day), await sha256Hex(canonicalJson([head.recorded,source])));
  }
  const caps = { heads: headCap, members: memberCap, inputBytes: byteCap };
  const counts = { heads: headRows.length, members: memberRows.length, inputBytes: Math.min(inputBytes,bounds.maxInputBytes) };
  const planSha256 = await sha256Hex(canonicalJson(["analytics-v2-reprice-plan-v1",bounds,target,options.planStamp,exclusionsSha256,
    headRows.map((h) => [h.day,h.revision,h.payload_sha256,h.run_id,h.kernel_id,h.manifest_version,
      sourceSha256.get(String(h.day))]),caps,counts]));
  return { headRows, memberRows, exclusionsSha256, sourceSha256, counts, caps, planSha256 };
}
/** Load only the documents whose combined metadata fits the agreed cap. */
export async function loadAnalyticsV2RepriceHeads(client: PostgresClient, schema: string,
  metadata: AnalyticsV2RepriceMetadata): Promise<AnalyticsV2RepriceHead[]> {
  if (Object.values(metadata.caps).some(Boolean)) repriceFail("ANALYTICS_V2_REPRICE_LIMIT");
  const s = quotedSchema(schema);
  const days = metadata.headRows.map((h) => String(h.day));
  const payloads = await client.query<Row>(`SELECT day::text,payload FROM ${s}.${T.publishedDaily}
    WHERE day=ANY($1::date[]) ORDER BY day`, [days]);
  const documents = await client.query<Row>(`SELECT m.day::text,m.owner_digest,c.daily_values,coalesce(a.inputs,p.inputs) AS inputs
    FROM ${s}.${T.dailyOwnerSets} m
    JOIN LATERAL(SELECT daily_values,version FROM ${s}.${T.dailyContributions} c
      WHERE c.day=m.day AND c.owner_digest=m.owner_digest ORDER BY version DESC LIMIT 1)c ON true
    LEFT JOIN ${s}.${T.ownerDayPrice} p ON p.day=m.day AND p.owner_digest=m.owner_digest
    LEFT JOIN ${s}.${R.contributionPriceInputs} a ON a.day=m.day AND a.owner_digest=m.owner_digest AND a.version=c.version
    WHERE m.day=ANY($1::date[]) ORDER BY m.day,m.owner_digest COLLATE "C"`, [days]);
  if (documents.rows.length !== metadata.memberRows.length || payloads.rows.length !== days.length) {
    repriceFail("ANALYTICS_V2_REPRICE_PLAN_CHANGED");
  }
  return metadata.headRows.map((head) => {
    const payload = payloads.rows.find((p) => p.day === head.day)?.payload;
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) repriceFail("ANALYTICS_V2_REPRICE_INVALID");
    const members: AnalyticsV2RepriceMember[] = metadata.memberRows.filter((m) => m.day === head.day).map((m) => {
      const doc = documents.rows.find((d) => d.day === m.day && d.owner_digest === m.owner_digest);
      const bytes = doc?.inputs;
      return { ownerDigest: String(m.owner_digest), version: integer(m.version), devices: integer(m.devices),
        values: doc?.daily_values, valuesSha256: String(m.values_sha256), runId: String(m.run_id),
        priceKernelId: integer(m.price_kernel_id), participantLinked: m.participant_id !== null,
        excluded: m.excluded === true, priceRunId: m.price_run_id === null ? null : String(m.price_run_id),
        inputKernelId: m.input_kernel_id === null ? null : integer(m.input_kernel_id),
        inputs: bytes instanceof Uint8Array ? { bytes, projectionVersion: String(m.projection_version),
          codec: String(m.codec), sha256: String(m.inputs_sha256), events: integer(m.input_events) } : null };
    });
    return { day: String(head.day), revision: integer(head.revision), payload: payload as Record<string, unknown>,
      payloadSha256: String(head.payload_sha256), recorded: head.recorded === true, members };
  });
}
/** Optional route proof: inspect source metadata ONLY for actual equivalence candidates. */
export async function readAnalyticsV2RepriceEquivalences(client: PostgresClient, options: {
  readonly schema: string; readonly heads: readonly { day: string; revision: number; payloadSha256: string }[];
  readonly stamp: AnalyticsV2RunStamp;
}): Promise<Map<string, { registrySha256: string; pricingMethodVersion: string }>> {
  if (options.heads.length === 0) return new Map();
  if (options.heads.length > ANALYTICS_V2_REPRICE_LIMITS.days) repriceFail("ANALYTICS_V2_REPRICE_LIMIT");
  return readEquivalences(client, { schema: options.schema, heads: options.heads,
    target: analyticsV2RepriceTarget(options.stamp), exactManifest: true, planStamp: options.stamp, catalogCoreSha256: null });
}
const PRICING_METHOD_VERSION = /^[A-Za-z0-9._:-]{1,64}$/u;
/**
 * The serving read (S-PRICE section 6 row E; S-ORIGIN reads it once per head
 * batch): the equivalences recorded for `kernelId`, `registrySha256`,
 * `pricingMethodVersion` and `catalogCoreSha256` under ANY manifest version
 * of that kernel, with the same receipt, head, source and exclusion checks as
 * the job's exact read. Sound because 0079 binds each equivalence's registry
 * to its identity's and 0081 names the catalog core its identity bound
 * (S-DELTA D-Δ8): pricing and composition of a stored input are then a
 * function of the kernel code, the registry's cards and the catalog core
 * (which also names the provider derivation). An equivalence whose identity
 * names no catalog (written by an image before K_B) never matches. The
 * registry and core are the caller's (the origin's); an equivalence under
 * another kernel, registry, method or catalog core is never returned. Each
 * served day carries exactly the requested registry and method.
 */
export async function readAnalyticsV2ServingEquivalences(client: PostgresClient, options: {
  readonly schema: string; readonly heads: readonly { day: string; revision: number; payloadSha256: string }[];
  readonly kernelId: number; readonly registrySha256: string; readonly pricingMethodVersion: string;
  readonly catalogCoreSha256: string;
}): Promise<Map<string, { registrySha256: string; pricingMethodVersion: string }>> {
  const { kernelId, registrySha256, pricingMethodVersion, catalogCoreSha256 } = options;
  if (!Number.isSafeInteger(kernelId) || kernelId < 1 || kernelId > 32767 || typeof registrySha256 !== "string"
    || !/^[0-9a-f]{64}$/u.test(registrySha256) || typeof pricingMethodVersion !== "string"
    || !PRICING_METHOD_VERSION.test(pricingMethodVersion) || typeof catalogCoreSha256 !== "string"
    || !/^[0-9a-f]{64}$/u.test(catalogCoreSha256) || !Array.isArray(options.heads)) {
    repriceFail("ANALYTICS_V2_REPRICE_INVALID");
  }
  if (options.heads.length === 0) return new Map();
  return readEquivalences(client, { schema: options.schema, heads: options.heads,
    target: { kernelId, manifestVersion: 1, registrySha256, pricingMethodVersion }, exactManifest: false, planStamp: null,
    catalogCoreSha256 });
}
/**
 * The equivalence proof for `heads` under `target`: the job's exact read also
 * matches the target's manifest version; the serving read matches any, and
 * the identity's catalog core (`catalogCoreSha256`).
 */
async function readEquivalences(client: PostgresClient, options: {
  readonly schema: string; readonly heads: readonly { day: string; revision: number; payloadSha256: string }[];
  readonly target: RepriceTarget; readonly exactManifest: boolean; readonly planStamp: AnalyticsV2RunStamp | null;
  readonly catalogCoreSha256: string | null;
}): Promise<Map<string, { registrySha256: string; pricingMethodVersion: string }>> {
  const output = new Map<string, { registrySha256: string; pricingMethodVersion: string }>();
  if (options.heads.length > ANALYTICS_V2_REPRICE_LIMITS.days) repriceFail("ANALYTICS_V2_REPRICE_LIMIT");
  const s = quotedSchema(options.schema), target = options.target;
  const catalog = options.catalogCoreSha256;
  await schemaPresent(client, s, options.exactManifest ? target.manifestVersion : 1, catalog !== null);
  // S-DELTA D-Δ8: the serving read also matches the catalog core the equivalence's identity names.
  const catalogPredicate = catalog === null ? ""
    : ` AND ${s}.analytics_v2_price_identity_catalog(e.kernel_id,e.manifest_version)=$7`;
  const proof = await client.query<Row>(`SELECT e.day::text,e.revision,e.payload_sha256::text,e.source_sha256::text,
    e.exclusions_sha256::text,r.receipt,r.plan_sha256::text FROM ${s}.${R.equivalences} e JOIN ${s}.${R.runs} r ON r.run_id=e.run_id
    WHERE e.day=ANY($1::date[]) AND e.kernel_id=$2 AND ($6::boolean IS NOT TRUE OR e.manifest_version=$3)
      AND e.registry_sha256=$4 AND e.pricing_method_version=$5${catalogPredicate}
      AND r.kernel_id=e.kernel_id AND ($6::boolean IS NOT TRUE OR r.manifest_version=e.manifest_version)
      AND r.registry_sha256=e.registry_sha256 AND r.pricing_method_version=e.pricing_method_version
      AND r.receipt ->> 'status'='complete' ORDER BY e.day,e.revision LIMIT 1001`, [options.heads.map((h) => h.day),target.kernelId,
      target.manifestVersion,target.registrySha256,target.pricingMethodVersion,options.exactManifest,
      ...(catalog === null ? [] : [catalog])]);
  if (proof.rows.length > 1000) return output;
  const validProofs = proof.rows.filter((p) => validAnalyticsV2RepriceStoredReceipt(p.receipt,p.plan_sha256)
    && ((p.receipt as { counts: { equivalent: number } }).counts.equivalent > 0));
  // Source replay may prove an unchanged head under a new catalog without
  // appending a public revision. The run names the target identity; the proof
  // is still checked against the head and saved-source fingerprint below.
  const replay = await client.query<Row>(`SELECT e.day::text,e.revision,e.payload_sha256,
    e.source_sha256,e.exclusions_sha256 FROM ${s}.catalog_recompute_equivalences e
    JOIN ${s}.${T.runs} r ON r.run_id=e.run_id
    JOIN ${s}.${T.priceIdentityCatalogs} c ON c.kernel_id=r.kernel_id AND c.manifest_version=r.manifest_version
    WHERE e.day=ANY($1::date[]) AND r.kernel_id=$2
      AND ($6::boolean IS NOT TRUE OR r.manifest_version=$3)
      AND e.registry_sha256=$4 AND e.pricing_method_version=$5
      AND ($7::text IS NULL OR c.catalog_core_sha256=$7)
    ORDER BY e.day,e.revision LIMIT 1001`, [options.heads.map((h) => h.day),target.kernelId,
    target.manifestVersion,target.registrySha256,target.pricingMethodVersion,options.exactManifest,catalog]);
  if (replay.rows.length > 1000) return output;
  validProofs.push(...replay.rows);
  const candidates = options.heads.filter((h) => validProofs.some((p) => p.day === h.day && integer(p.revision) === h.revision
    && p.payload_sha256 === h.payloadSha256));
  if (candidates.length === 0) return output;
  const days = candidates.map((h) => h.day).sort();
  const metadata = await readRepriceMetadata(client, { schema: options.schema, target, planStamp: options.planStamp,
    bounds: { fromDay: days[0]!, throughDay: days.at(-1)!, maxDays: ANALYTICS_V2_REPRICE_LIMITS.days,
      maxMembers: ANALYTICS_V2_REPRICE_LIMITS.members,maxInputBytes: ANALYTICS_V2_REPRICE_LIMITS.inputBytes }, headDays: days });
  if (Object.values(metadata.caps).some(Boolean)) return output;
  for (const head of candidates) {
    const stored = metadata.headRows.find((row) => row.day === head.day);
    if (stored && integer(stored.revision) === head.revision && stored.payload_sha256 === head.payloadSha256
      && validProofs.some((p) => p.day === head.day && integer(p.revision) === head.revision && p.payload_sha256 === head.payloadSha256
      && p.source_sha256 === metadata.sourceSha256.get(head.day) && p.exclusions_sha256 === metadata.exclusionsSha256)) {
      output.set(head.day,{ registrySha256: target.registrySha256,pricingMethodVersion: target.pricingMethodVersion });
    }
  }
  return output;
}
