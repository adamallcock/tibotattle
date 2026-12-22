/**
 * Read-only comparison of retained source with every published cohort.
 * The caller binds the candidate before importing this module and owns the
 * snapshot. Missing evidence, incomplete membership and bounds refuse the
 * whole review. Only aggregates and a digest leave this module.
 */
import { canonicalJson } from "../canonical-json";
import { sha256Hex } from "../crypto";
import { ANALYTICS_V2_TABLES as T } from "./contract";
import { quotedSchema, readAnalyticsV2Exclusions, type AnalyticsV2SnapshotContext } from "./owners";
import { analyticsV2ExcludedOn } from "./exclusions";
import { previewAnalyticsV2CatalogOwnerDay } from "./catalog-source-preview";
import { analyticsV2DailyContentSha256 } from "./store-run";
import { analyticsV2RepriceNonSpend, analyticsV2RepriceStableContent } from "./reprice";
import { buildCommunityDailyPayload, publicInputs, type V11DailyProjectionValues } from "../../vendor/analytics-d43c8f92/entry";
import { compiledModelCatalog, compiledPriceRegistry } from "./catalog-compiled-reference.js";
import { readCatalogShadowPreview, readCatalogShadowState } from "./catalog-shadow-state";

export const CATALOG_SHADOW_EXAMINE_LIMITS = Object.freeze({ days: 4000, members: 100_000, candidatesPerMember: 250_000 });
const DAY = /^\d{4}-\d{2}-\d{2}$/u;
const SHA = /^[0-9a-f]{64}$/u;
const refuse = (): never => { throw new Error("ANALYTICS_V2_CATALOG_SHADOW_SOURCE_UNPROVEN"); };
const hash = (value: unknown) => sha256Hex(canonicalJson(value));

/** The prior recognition set, taken from the verified selection. */
export function catalogShadowPriorModels(selection: {
  readonly source: string; readonly verified: { readonly manifest: unknown } | null;
}): ReadonlySet<string> {
  if (selection.source === "compiled") return new Set(compiledModelCatalog.REVIEWED_CODEX_MODEL_IDS);
  const manifest = selection.verified?.manifest as { models?: unknown } | null;
  if (!manifest || !Array.isArray(manifest.models)) return refuse();
  const ids = new Set<string>();
  for (const model of manifest.models) {
    if (!model || typeof model.id !== "string" || typeof model.provider !== "string") return refuse();
    if (model.provider === "openai_codex") ids.add(model.id);
  }
  return ids;
}

/** Only recognition changes between the two selections may be folded into
 * unknown when comparing usage. This works in both advance and rollback. */
export function catalogShadowChangedModels(from: Parameters<typeof catalogShadowPriorModels>[0],
  candidate: Parameters<typeof catalogShadowPriorModels>[0]): ReadonlySet<string> {
  const before = catalogShadowPriorModels(from), after = catalogShadowPriorModels(candidate);
  return new Set([...before].filter((id) => !after.has(id)).concat([...after].filter((id) => !before.has(id))));
}

/** Preview fits and model compositions depend on prices and catalog identities.
 * A changed identity invalidates the existing rolling preview until refresh.
 * This conservative result does not assert a numeric change in a fit. */
export function catalogShadowPreviewChanged(from: { readonly source: string; readonly verified: { readonly manifest: unknown } | null },
  candidate: { readonly source: string; readonly verified: { readonly manifest: unknown } | null }): boolean {
  const identity = (selection: typeof from) => {
    if (selection.source === "compiled") return [compiledPriceRegistry.APP_PRICE_REGISTRY_SHA256,
      compiledModelCatalog.REVIEWED_MODEL_CATALOG_VERSION, compiledModelCatalog.REVIEWED_MODEL_CATALOG
        .filter((model) => model.provider === "openai_codex")
        .map(({ id, label, allowanceTrack, pricingStatus }) => [id, label, allowanceTrack, pricingStatus])];
    const manifest = selection.verified?.manifest as { compat?: { registrySha256?: unknown; catalogVersion?: unknown };
      models?: Array<{ id: string; label: string; provider: string; allowanceTrack: string; pricingStatus: string }> } | undefined;
    if (!manifest?.compat || typeof manifest.compat.registrySha256 !== "string"
      || typeof manifest.compat.catalogVersion !== "string" || !Array.isArray(manifest.models)) return refuse();
    return [manifest.compat.registrySha256, manifest.compat.catalogVersion, manifest.models
      .filter((model) => model.provider === "openai_codex")
      .map(({ id, label, allowanceTrack, pricingStatus }) => [id, label, allowanceTrack, pricingStatus])];
  };
  return canonicalJson(identity(from)) !== canonicalJson(identity(candidate));
}

/** Compare exact usage, folding changed recognition into unknown on both
 * sides. Pricing is intentionally absent.
 * Truncated cells cannot establish this proof.
 */
export function catalogShadowUsageShape(values: V11DailyProjectionValues, changedModels?: ReadonlySet<string>): string {
  if (!values || !Array.isArray(values.cells) || values.omitted?.usageEvents !== 0) return refuse();
  const cells = new Map<string, { usageEvents: number; tokens: Record<string, { knownSum: string; unavailable: number }> }>();
  for (const cell of values.cells) {
    const recognitionChanged = cell.provider === "openai_codex" && changedModels?.has(cell.modelId) === true;
    const key = canonicalJson(recognitionChanged ? ["unknown", "unknown"] : [cell.provider, cell.modelId]);
    let target = cells.get(key);
    if (target === undefined) { target = { usageEvents: 0, tokens: {} }; cells.set(key, target); }
    target.usageEvents += cell.usageEvents;
    for (const [name, token] of Object.entries(cell.tokens)) {
      const prev = target.tokens[name] ?? { knownSum: "0", unavailable: 0 };
      target.tokens[name] = { knownSum: (BigInt(prev.knownSum) + BigInt(token.knownSum)).toString(),
        unavailable: prev.unavailable + token.unavailable };
    }
  }
  return canonicalJson([values.day, values.counts, values.tokens, [...cells].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)]);
}

export interface CatalogShadowExamination {
  readonly snapshotSha256: string;
  readonly stateSha256: string;
  readonly examined: number;
  readonly changed: number;
  readonly equivalent: number;
  readonly unchanged: number;
  readonly coverageUpgrades: number;
  readonly largestDeltaUsd: string | null;
  readonly changedDays: readonly string[];
  readonly changedDaysTruncated: boolean;
  readonly beforeKnownNanousd: string;
  readonly afterKnownNanousd: string;
  readonly beforeCoverage: readonly [number, number, number];
  readonly afterCoverage: readonly [number, number, number];
  readonly preview: { readonly status: "absent" | "examined" | "invalidated"; readonly staleOwners: number; readonly bandDays: number };
}

/** Every retained published day is examined, including previously unknown
 * observations. The per-member source digest and old publication identity bind
 * the review to the snapshot without exposing source rows.
 */
export async function examineAnalyticsCatalogShadow(context: AnalyticsV2SnapshotContext,
  changedModels: ReadonlySet<string>, maxDays: number, previewChanged: boolean): Promise<CatalogShadowExamination> {
  if (!context.client || !Number.isSafeInteger(maxDays) || maxDays < 1 || maxDays > CATALOG_SHADOW_EXAMINE_LIMITS.days) return refuse();
  const client = context.client;
  if (typeof previewChanged !== "boolean") return refuse();
  const started = Date.now();
  const s = quotedSchema(context.schema);
  const heads = await client.query<Record<string, unknown>>(
    `SELECT day::text,revision,payload,payload_sha256::text,run_id::text,kernel_id,manifest_version,
       EXISTS(SELECT 1 FROM ${s}.${T.ownerSetBootstrap} b WHERE b.day=p.day) AS recorded
      FROM ${s}.${T.publishedDaily} p ORDER BY day DESC LIMIT $1`, [maxDays + 1]);
  if (heads.rows.length > maxDays) return refuse();
  const exclusions = await readAnalyticsV2Exclusions(context);
  const identities: unknown[] = [exclusions.sha256];
  let examined = 0, changed = 0, equivalent = 0, unchanged = 0, coverageUpgrades = 0, members = 0;
  let beforeKnown = 0n, afterKnown = 0n;
  const beforeCoverage: [number, number, number] = [0, 0, 0], afterCoverage: [number, number, number] = [0, 0, 0];
  let largestDelta: string | null = null;
  const changedDays: string[] = [];
  for (const head of heads.rows) {
    if (Date.now() - started > 120_000) return refuse();
    const day = head.day;
    if (typeof day !== "string" || !DAY.test(day) || head.recorded !== true || !Number.isSafeInteger(head.revision)
      || typeof head.payload_sha256 !== "string" || !SHA.test(head.payload_sha256)
      || !head.payload || typeof head.payload !== "object" || Array.isArray(head.payload)
      || await analyticsV2DailyContentSha256(head.payload) !== head.payload_sha256) return refuse();
    const rows = await client.query<Record<string, unknown>>(
      `SELECT m.owner_digest,l.participant_id,c.version,c.devices,c.daily_values,c.values_sha256::text
       FROM ${s}.${T.dailyOwnerSets} m
       LEFT JOIN ${s}.storage_v11_owner_links l ON l.owner_digest=m.owner_digest
       LEFT JOIN LATERAL (SELECT version,devices,daily_values,values_sha256 FROM ${s}.${T.dailyContributions} c
         WHERE c.day=m.day AND c.owner_digest=m.owner_digest ORDER BY version DESC LIMIT 1) c ON true
       WHERE m.day=$1::date ORDER BY m.owner_digest COLLATE "C" LIMIT $2`, [day, CATALOG_SHADOW_EXAMINE_LIMITS.members - members + 1]);
    members += rows.rows.length;
    if (members > CATALOG_SHADOW_EXAMINE_LIMITS.members) return refuse();
    const oldValues: V11DailyProjectionValues[] = [], newValues: V11DailyProjectionValues[] = [], devices: number[] = [];
    const memberProofs: unknown[] = [];
    for (const row of rows.rows) {
      if (Date.now() - started > 120_000) return refuse();
      const ownerDigest = row.owner_digest, participantId = row.participant_id;
      if (typeof ownerDigest !== "string" || !SHA.test(ownerDigest) || typeof participantId !== "string"
        || participantId.length === 0 || !Number.isSafeInteger(row.version) || !Number.isSafeInteger(row.devices)
        || Number(row.devices) < 1 || typeof row.values_sha256 !== "string" || !SHA.test(row.values_sha256)
        || await hash(row.daily_values) !== row.values_sha256) return refuse();
      const excluded = analyticsV2ExcludedOn(exclusions.activeByParticipant.get(participantId), day);
      if (excluded) { memberProofs.push([ownerDigest, row.version, row.values_sha256, true]); continue; }
      const old = row.daily_values as V11DailyProjectionValues;
      const result = await previewAnalyticsV2CatalogOwnerDay(context, {
        owner: { ownerDigest, participantId }, day, maxCandidates: CATALOG_SHADOW_EXAMINE_LIMITS.candidatesPerMember,
      });
      if (catalogShadowUsageShape(old, changedModels) !== catalogShadowUsageShape(result.daily, changedModels)) return refuse();
      // The vendor reducer validates its own current pricing identity. The old
      // values' original digest was checked above before normalizing that stamp.
      oldValues.push({ ...old, registrySha256: result.daily.registrySha256, pricingMethodVersion: result.daily.pricingMethodVersion });
      newValues.push(result.daily); devices.push(Number(row.devices));
      memberProofs.push([ownerDigest, row.version, row.values_sha256, false, result.evidenceSha256]);
    }
    const before = publicInputs(oldValues, devices), after = publicInputs(newValues, devices);
    for (const value of oldValues) {
      beforeKnown += BigInt(value.pricing.knownNanousd);
      beforeCoverage[0] += value.pricing.fullyPriced; beforeCoverage[1] += value.pricing.partiallyPriced;
      beforeCoverage[2] += value.pricing.unpriced;
    }
    for (const value of newValues) {
      afterKnown += BigInt(value.pricing.knownNanousd);
      afterCoverage[0] += value.pricing.fullyPriced; afterCoverage[1] += value.pricing.partiallyPriced;
      afterCoverage[2] += value.pricing.unpriced;
    }
    const payload = head.payload as Record<string, unknown>;
    const folded = (inputs: ReturnType<typeof publicInputs>) => buildCommunityDailyPayload({
      day, revision: Number(head.revision), releasedAt: String(payload.releasedAt), ...inputs,
    }) as unknown as Record<string, unknown>;
    const beforePayload = folded(before), afterPayload = folded(after);
    // Allowance is independent of catalog pricing and is retained unchanged.
    if (Object.hasOwn(payload, "allowance")) { beforePayload.allowance = payload.allowance; afterPayload.allowance = payload.allowance; }
    if (analyticsV2RepriceNonSpend(beforePayload) !== analyticsV2RepriceNonSpend(payload)
      || canonicalJson(afterPayload.totals) !== canonicalJson(payload.totals)
      || analyticsV2RepriceStableContent(beforePayload) !== analyticsV2RepriceStableContent(payload)) return refuse();
    const candidatePayload = { ...payload, cells: afterPayload.cells, cellsTruncated: afterPayload.cellsTruncated,
      apiEquivalentSpend: afterPayload.apiEquivalentSpend };
    if (await analyticsV2DailyContentSha256(candidatePayload) === head.payload_sha256) unchanged++;
    else if (analyticsV2RepriceStableContent(candidatePayload) === analyticsV2RepriceStableContent(payload)) equivalent++;
    else {
      changed++; changedDays.push(day);
      const left = before.spend, right = after.spend;
      if (left.coverage === "unavailable" && right.coverage !== "unavailable"
        || left.coverage === "partial" && right.coverage === "complete") coverageUpgrades++;
      if (typeof left.knownCostUsd === "number" && typeof right.knownCostUsd === "number") {
        const delta = Math.abs(right.knownCostUsd - left.knownCostUsd).toFixed(6);
        if (largestDelta === null || Number(delta) > Number(largestDelta)) largestDelta = delta;
      }
    }
    examined++;
    identities.push([day, head.revision, head.payload_sha256, head.run_id, head.kernel_id, head.manifest_version, memberProofs]);
  }
  const stateSha256 = await readCatalogShadowState(client, context.schema, context.nowMs, maxDays);
  const preview = await readCatalogShadowPreview(client, context.schema);
  return Object.freeze({ snapshotSha256: await hash(["catalog-shadow-source-v1", identities]), stateSha256, examined, changed,
    equivalent, unchanged, coverageUpgrades, largestDeltaUsd: largestDelta,
    changedDays: Object.freeze(changedDays.slice(0, 400)), changedDaysTruncated: changedDays.length > 400,
    beforeKnownNanousd: beforeKnown.toString(), afterKnownNanousd: afterKnown.toString(),
    beforeCoverage: Object.freeze(beforeCoverage), afterCoverage: Object.freeze(afterCoverage),
    preview: Object.freeze({ status: !preview.available ? "absent" : previewChanged ? "invalidated" : "examined",
      staleOwners: 0, bandDays: preview.bandDays }) });
}
