/**
 * Retain an already published v3 price identity across the reviewed 37 → 39
 * rollout. Only the archive write filter changed in the compute closure.
 * Never infer a new computation, complete a queue entry or reuse a reprice
 * receipt. The current-kernel reader takes priority. No other pair inherits
 * this exception, even if its registry, pricing method or class matches.
 */
import { quotePostgresIdentifier, type PostgresClient } from "../postgres-client";
import { ANALYTICS_V2_TABLES as T } from "./contract";
import {
  analyticsV2BundledPricer, analyticsV2KernelRegistry, analyticsV2PricingClass,
  analyticsV2RunStamp, type AnalyticsV2KernelEntry,
} from "./kernel";
import { type OriginCatalogSnapshot } from "./origin-catalog";
import { ANALYTICS_V2_PRICE_PROJECTION_VERSION } from "./price-attribution";
import type { HistoricalSpendIdentity } from "./published-spend-compatibility";
import { ANALYTICS_V2_REPRICE_LIMITS as LIMITS } from "./reprice";
import { readAnalyticsV2RepriceMetadata } from "./reprice-read";

const WRITER = "dc3e1d408ba6349eb4c37c33ccaa9fbab4f4604014c8f6078b8f837b69c757fb";
const READER = "a785c2c70b817bf8c1e07d877b80ffd908bab8f0b3495a3ab0cef05bf049a028";
const PRICER = "8d70421ce11f15f5464c97c4cb46ac8890f2634f65323d20ecbd45ea30f7eb6f";
const SIGNED_V3 = "4deb6a24d3800f16a6b58ef0237fbed96a61f408e9f4bb92ff133fb31bbd365b";

interface Proof {
  day: string;
  revision: number;
  payload_sha256: string;
  source_sha256: string;
  exclusions_sha256: string;
  cards_sha256: string;
  class_sha256: string;
}

export async function readRetainedCatalogPricing(client: PostgresClient, options: {
  readonly schema: string;
  readonly reader: AnalyticsV2KernelEntry;
  readonly catalog: OriginCatalogSnapshot;
  readonly heads: readonly { day: string; revision: number; payloadSha256: string }[];
}): Promise<ReadonlyMap<string, HistoricalSpendIdentity>> {
  const { reader, catalog, heads } = options;
  const result = new Map<string, HistoricalSpendIdentity>();
  if (!heads.length || heads.length > 366 || reader.kernelId !== 39 || reader.computeClosureSha256 !== READER
      || catalog.status !== "bound" || catalog.stale || catalog.code !== null
      || catalog.pin?.mode !== "pinned" || catalog.pin.version !== 3 || catalog.pinEventNo === null
      || catalog.effectiveVersion !== 3 || catalog.current?.version !== 3 || catalog.current.digest !== SIGNED_V3) {
    return result;
  }
  const writer = analyticsV2KernelRegistry()[36];
  const pricer = analyticsV2BundledPricer();
  const identity = catalog.spendIdentity;
  if (writer?.kernelId !== 37 || writer.computeClosureSha256 !== WRITER
      || writer.vendorManifestSha256 !== reader.vendorManifestSha256 || writer.methodVersion !== reader.methodVersion
      || writer.priceRegistrySha256 !== reader.priceRegistrySha256 || writer.priceRegistrySha256 !== identity.registrySha256
      || writer.priceRegistryVersion !== reader.priceRegistryVersion || pricer?.pricerSha256 !== PRICER
      || pricer.pricingMethodVersion !== identity.pricingMethodVersion) return result;
  const core = await catalog.catalogCoreSha256;
  if (!core || core !== await catalog.current.catalogCoreSha256) return result;

  // The route owns one repeatable-read snapshot. Check the pin in it too:
  // a rollback or re-pin can precede the next origin binding poll.
  const s = quotePostgresIdentifier(options.schema);
  const { rows } = await client.query<Proof>(`SELECT e.day::text,e.revision,e.payload_sha256,
      e.source_sha256,e.exclusions_sha256,mp.cards_sha256,pc.class_sha256
    FROM ${s}.catalog_recompute_equivalences e
    JOIN ${s}.catalog_recompute_completions c USING (event_no,day,run_id)
    JOIN ${s}.catalog_recompute_attempts a USING (event_no,day,run_id)
    JOIN ${s}.catalog_pin_events pin ON pin.event_no=e.event_no
    JOIN ${s}.${T.runs} r ON r.run_id=e.run_id AND r.manifest_version=pin.version
    JOIN ${s}.${T.kernels} k ON k.kernel_id=r.kernel_id
    JOIN ${s}.${T.priceIdentityCatalogs} ic ON ic.kernel_id=r.kernel_id AND ic.manifest_version=r.manifest_version
    JOIN ${s}.${T.manifestPrices} mp ON mp.kernel_id=r.kernel_id AND mp.manifest_version=r.manifest_version
    JOIN ${s}.${T.kernelPrices} kp ON kp.kernel_id=r.kernel_id
    JOIN ${s}.analytics_v2_manifest_pricing_classes mc ON mc.kernel_id=r.kernel_id AND mc.manifest_version=r.manifest_version
    JOIN ${s}.analytics_v2_pricing_classes pc ON pc.pricing_class_id=mc.pricing_class_id
    WHERE e.day=ANY($1::date[]) AND pin.event_no=$2 AND pin.mode='pinned' AND pin.version=3
      AND pin.event_no=(SELECT max(event_no) FROM ${s}.catalog_pin_events)
      AND r.state='complete' AND r.mode='full' AND (r.publication->'unchanged') ? e.day::text
      AND k.kernel_id=37 AND k.compute_closure_sha256=$3 AND k.vendor_manifest_sha256=$4
      AND k.production_commit=$5 AND k.method_version=$6 AND k.price_registry_sha256=$7
      AND e.registry_sha256=$7 AND mp.registry_sha256=$7 AND mp.manifest_digest=$8
      AND k.price_registry_version=$9 AND mp.registry_version=$9 AND ic.catalog_core_sha256=$10
      AND e.pricing_method_version=$11 AND pc.pricing_method_version=$11 AND pc.pricer_sha256=$12
      AND mp.cards_sha256=kp.cards_sha256 AND pc.cards_sha256=mp.cards_sha256
      AND mp.projection_version=$13 AND pc.projection_version=$13 AND kp.projection_version=$13
    ORDER BY e.day LIMIT $14`, [heads.map(h => h.day),catalog.pinEventNo,WRITER,writer.vendorManifestSha256,
    writer.productionCommit,writer.methodVersion,identity.registrySha256,SIGNED_V3,writer.priceRegistryVersion,
    core,pricer.pricingMethodVersion,PRICER,ANALYTICS_V2_PRICE_PROJECTION_VERSION,heads.length + 1]);
  if (!rows.length || rows.length > heads.length || new Set(rows.map(p => p.day)).size !== rows.length) return result;
  const pricing = await analyticsV2PricingClass({ pricer, projectionVersion: ANALYTICS_V2_PRICE_PROJECTION_VERSION,
    cardsSha256: rows[0]!.cards_sha256 });
  const byDay = new Map(heads.map(h => [h.day, h]));
  const candidates = rows.filter(p => {
    const head = byDay.get(p.day);
    return head && p.revision === head.revision && p.payload_sha256 === head.payloadSha256
      && p.class_sha256 === pricing.classSha256 && p.cards_sha256 === pricing.cardsSha256;
  });

  // Re-read saved inputs as bounded metadata only. A proof cannot outlive
  // the exact head, saved contributions or exclusions it was checked against.
  const stamp = analyticsV2RunStamp(writer, { manifestVersion: 3 });
  for (let start = 0; start < candidates.length; start += LIMITS.days) {
    const batch = candidates.slice(start, start + LIMITS.days);
    const days = batch.map(p => p.day);
    const meta = await readAnalyticsV2RepriceMetadata(client, { schema: options.schema, stamp, headDays: days,
      bounds: { fromDay: days[0]!, throughDay: days.at(-1)!, maxDays: days.length,
        maxMembers: LIMITS.members, maxInputBytes: LIMITS.inputBytes } });
    if (Object.values(meta.caps).some(Boolean)) continue;
    for (const proof of batch) {
      const head = meta.headRows.find(row => row.day === proof.day);
      if (head?.recorded === true && String(head.revision) === String(proof.revision)
          && head.payload_sha256 === proof.payload_sha256 && meta.sourceSha256.get(proof.day) === proof.source_sha256
          && meta.exclusionsSha256 === proof.exclusions_sha256) result.set(proof.day, identity);
    }
  }
  return result;
}
