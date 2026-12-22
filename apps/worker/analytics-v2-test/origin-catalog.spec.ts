// U2 (S-ORIGIN Phase A): registry-keyed strict spend currency, the public day
// payload under a catalog snapshot (byte-identical to the pre-binding route
// with the compiled identity), preview admission and unseen-stamp detection.
// S-DELTA §6.4: the catalog core a served spend equivalence must name (the
// snapshot's catalog), equal to the analytics process core under the
// matching binding. Synthetic, content-free fixtures only.
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { finalizeCommunityDailySpend, isCurrentCommunityDailySpend } from "../vendor/analytics-d43c8f92/entry";
import { type CatalogManifest } from "../src/catalog-manifest";
import { analyticsV2CatalogCoreSha256 } from "../src/analytics-v2/catalog-core";
import { analyticsV2CompiledCatalogIdentity, analyticsV2ProcessCatalogIdentity } from "../src/analytics-v2/price-identity";
import {
  COMPILED_ORIGIN_CATALOG_CORE_SHA256,
  COMPILED_ORIGIN_CATALOG_SNAPSHOT,
  COMPILED_ORIGIN_PUBLIC_NAMES,
  COMPILED_SPEND_IDENTITY,
  compiledFaultSnapshot,
  isCurrentSpendFor,
  originCatalogSnapshot,
  originServedNoStore,
  originUnseenStamp,
  previewAdmission,
  type OriginCatalogSnapshot,
  type OriginManifestSelection,
  type SpendIdentity,
} from "../src/analytics-v2/origin-catalog";
import { analyticsV2PublicDayPayload } from "../src/analytics-v2/community-daily-route";
import {
  KERNEL10_SPEND_METHOD,
  KERNEL10_SPEND_REGISTRY,
  isKernel10PublishedDailyPayload,
} from "../src/analytics-v2/published-spend-compatibility";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
// Use a synthetic version-2 copy of the current reviewed baseline for state-machine tests.
const BASE_MANIFEST: CatalogManifest = JSON.parse(readFileSync(resolve(ROOT, "../../config/catalog/published/manifest-0003.payload.json"), "utf8"));
BASE_MANIFEST.version = 2;
const BASE_DIGEST = "d".repeat(64);
const DAY = "2026-09-28";
const R3 = "3".repeat(64);
const R4 = "4".repeat(64);
const READ_AT = Date.parse("2026-10-11T00:00:00.000Z");
const clone = <T>(value: T): T => (value === undefined ? value : JSON.parse(JSON.stringify(value)));
const identityOf = (registrySha256: string): SpendIdentity =>
  ({ registrySha256, pricingMethodVersion: COMPILED_SPEND_IDENTITY.pricingMethodVersion });

function selection(version: number, edit: (manifest: CatalogManifest) => void = () => {},
  registrySha256 = BASE_MANIFEST.compat.registrySha256): OriginManifestSelection {
  const manifest = clone(BASE_MANIFEST);
  manifest.version = version;
  manifest.compat.registrySha256 = registrySha256;
  edit(manifest);
  return { manifestVersion: version, manifestDigest: version === 2 ? BASE_DIGEST : "d".repeat(64),
    registrySha256, manifest };
}

function bound(version: number, edit?: (manifest: CatalogManifest) => void, registry?: string): OriginCatalogSnapshot {
  return originCatalogSnapshot({ identity: { pin: { mode: "pinned", version }, manifestVersion: version },
    selection: selection(version, edit, registry), readStartedAtMs: READ_AT });
}

const current = (usageEvents = 12) => finalizeCommunityDailySpend({ usageEvents, knownNanousd: 123_456_789n,
  fullyPricedUsageEvents: usageEvents - 2, partiallyPricedUsageEvents: 1, unpricedUsageEvents: 1 });
const kernel10 = (usageEvents = 12) => ({ basis: "reported_usage_event_time_api_price_equivalent_v1", currency: "USD",
  knownCostUsd: 1.2345, coverage: "complete", usageEvents, fullyPricedUsageEvents: usageEvents,
  partiallyPricedUsageEvents: 0, unpricedUsageEvents: 0, pricingMethodVersion: KERNEL10_SPEND_METHOD,
  registrySha256: KERNEL10_SPEND_REGISTRY });

function payload(spend: unknown, totalEvents = 12): Record<string, unknown> {
  const value: Record<string, unknown> = {
    aggregateId: `community-daily:${DAY}:r1`, allowance: { centralUsd: 1 }, capacityByPlanType: { pro: {} },
    cells: [{ provider: "openai_codex", modelId: "gpt-6-sol", usageEvents: totalEvents }],
    cellsTruncated: false, day: DAY, immutableRevision: true, policyVersion: "community-daily-v1.0",
    recomputesOnLateData: true, releasedAt: "2026-09-29T00:05:00.000Z", revision: 1,
    schemaVersion: "community-daily-aggregate-v1.0", totals: { usageEvents: totalEvents },
  };
  if (spend !== undefined) value.apiEquivalentSpend = spend;
  return value;
}

/** The pre-binding route's publicDayPayload, verbatim (the byte-identity oracle). */
function todayPublicDayPayload(day: { day: string; payload: unknown }, historicalSpendDays: ReadonlySet<string>,
  spendEquivalences: ReadonlyMap<string, SpendIdentity>): void {
  if (typeof day.payload !== "object" || day.payload === null || Array.isArray(day.payload)) return;
  const publicPayload = { ...day.payload as Record<string, unknown> };
  delete publicPayload.capacityByPlanType;
  let spend = publicPayload.apiEquivalentSpend;
  const totals = publicPayload.totals;
  const equivalent = spendEquivalences.get(day.day);
  if (equivalent && spend && typeof spend === "object" && !Array.isArray(spend)) {
    const candidate: Record<string, unknown> = { ...spend as Record<string, unknown>, ...equivalent };
    if (isCurrentCommunityDailySpend(candidate) && totals && typeof totals === "object"
      && !Array.isArray(totals) && (totals as Record<string, unknown>).usageEvents === candidate.usageEvents) {
      spend = candidate;
      publicPayload.apiEquivalentSpend = candidate;
    }
  }
  if (!isCurrentCommunityDailySpend(spend) || !totals || typeof totals !== "object"
      || Array.isArray(totals) || (totals as Record<string, unknown>).usageEvents !== spend.usageEvents) {
    if (!historicalSpendDays.has(day.day) || !isKernel10PublishedDailyPayload(day.payload)) {
      delete publicPayload.apiEquivalentSpend;
    }
  }
  delete publicPayload.allowance;
  day.payload = publicPayload;
}

function served(spend: unknown, { totals = 12, equivalence, identity = COMPILED_SPEND_IDENTITY, historical = false,
  manifestVersion = 1, names = COMPILED_ORIGIN_PUBLIC_NAMES }: { totals?: number; equivalence?: SpendIdentity;
  identity?: SpendIdentity; historical?: boolean; manifestVersion?: number;
  names?: typeof COMPILED_ORIGIN_PUBLIC_NAMES } = {}): string {
  const day = { day: DAY, manifestVersion, payload: payload(clone(spend), totals) };
  analyticsV2PublicDayPayload(day, new Set(historical ? [DAY] : []),
    new Map(equivalence === undefined ? [] : [[DAY, equivalence]]), identity, names);
  return JSON.stringify(day.payload);
}

describe("U2 origin catalog view", () => {
  it("1: isCurrentSpendFor with the compiled identity is the vendored check on the whole corpus", () => {
    // The vendored resource-refusal shape (13 keys), current method and registry.
    const limited = { basis: "reported_usage_event_time_api_price_equivalent_v1", currency: "USD", knownCostUsd: null,
      coverage: "unavailable", usageEvents: 200_001, fullyPricedUsageEvents: 0, partiallyPricedUsageEvents: 0,
      unpricedUsageEvents: 0, pricingMethodVersion: COMPILED_SPEND_IDENTITY.pricingMethodVersion,
      registrySha256: COMPILED_SPEND_IDENTITY.registrySha256, unprocessedUsageEvents: 200_001,
      unavailableReason: "processing_capacity_exceeded",
      processingPolicyVersion: "daily-spend-capacity-2048-chunks-200000-events" };
    expect(isCurrentCommunityDailySpend(limited)).toBe(true);
    const zero = finalizeCommunityDailySpend({ usageEvents: 0, knownNanousd: 0n, fullyPricedUsageEvents: 0,
      partiallyPricedUsageEvents: 0, unpricedUsageEvents: 0 });
    const corpus: unknown[] = [current(), zero, limited, kernel10(), { ...current(), registrySha256: R3 },
      { ...current(), extra: 1 }, { ...current(), knownCostUsd: -1 }, { ...current(), coverage: "complete" },
      { ...current(), pricingMethodVersion: KERNEL10_SPEND_METHOD }, null, [], "spend", 1, undefined, {}];
    for (const value of corpus) {
      expect(isCurrentSpendFor(value, COMPILED_SPEND_IDENTITY), JSON.stringify(value) ?? "undefined")
        .toBe(isCurrentCommunityDailySpend(value));
    }
    expect(isCurrentSpendFor(current(), COMPILED_SPEND_IDENTITY)).toBe(true);
  });

  it("2: a manifest identity accepts exactly when its own registry key matches and every other vendored clause passes", () => {
    const r3 = identityOf(R3);
    expect(isCurrentSpendFor({ ...current(), registrySha256: R3 }, r3)).toBe(true);
    // The compiled registry is not current under another pinned registry (strict).
    expect(isCurrentSpendFor(current(), r3)).toBe(false);
    // Every other clause still applies.
    expect(isCurrentSpendFor({ ...current(), registrySha256: R3, coverage: "complete" }, r3)).toBe(false);
    expect(isCurrentSpendFor({ ...current(), registrySha256: R3, extra: 1 }, r3)).toBe(false);
    // A missing or inherited key, or another method, is never accepted.
    const { registrySha256: _registry, ...missing } = current();
    expect(isCurrentSpendFor(missing, r3)).toBe(false);
    expect(isCurrentSpendFor(Object.assign(Object.create({ registrySha256: R3 }), missing), r3)).toBe(false);
    expect(isCurrentSpendFor({ ...current(), registrySha256: R3, pricingMethodVersion: KERNEL10_SPEND_METHOD }, r3))
      .toBe(false);
    expect(isCurrentSpendFor({ ...current(), registrySha256: R3 }, { registrySha256: R3,
      pricingMethodVersion: KERNEL10_SPEND_METHOD })).toBe(false);
    expect(isCurrentSpendFor(current(), null as never)).toBe(false);
  });

  it("3: publicDayPayload with the compiled identity equals the pre-binding truth table (F3 byte identity)", () => {
    const spends = { current: current(), stale: { ...current(), registrySha256: "0".repeat(64) }, kernel10: kernel10(),
      malformed: { ...current(), extra: 1 }, absent: undefined, array: [] as unknown[] };
    const equivalences: (SpendIdentity | undefined)[] = [undefined, COMPILED_SPEND_IDENTITY, identityOf(R3)];
    let cases = 0;
    for (const [name, spend] of Object.entries(spends)) {
      for (const equivalence of equivalences) {
        for (const historical of [false, true]) {
          for (const totals of [12, 13]) {
            const day = { day: DAY, payload: payload(clone(spend), totals) };
            todayPublicDayPayload(day, new Set(historical ? [DAY] : []),
              new Map(equivalence === undefined ? [] : [[DAY, equivalence]]));
            expect(served(spend, { totals, equivalence, historical }), `${name} ${JSON.stringify(equivalence)} ${historical} ${totals}`)
              .toBe(JSON.stringify(day.payload));
            cases += 1;
          }
        }
      }
    }
    expect(cases).toBe(72);
    // The table covers every branch: served, restored by equivalence, historical continuity, withheld.
    expect(JSON.parse(served(spends.current)).apiEquivalentSpend).toEqual(spends.current);
    expect(JSON.parse(served(spends.stale, { equivalence: COMPILED_SPEND_IDENTITY })).apiEquivalentSpend)
      .toEqual({ ...spends.stale, ...COMPILED_SPEND_IDENTITY });
    expect(JSON.parse(served(spends.kernel10, { historical: true })).apiEquivalentSpend).toEqual(spends.kernel10);
    expect("apiEquivalentSpend" in JSON.parse(served(spends.kernel10))).toBe(false);
    expect("apiEquivalentSpend" in JSON.parse(served(spends.current, { totals: 13 }))).toBe(false);
  });

  it("4: an equivalence is accepted only against the snapshot identity, never its own", () => {
    const stale = { ...current(), registrySha256: "0".repeat(64) };
    // Under a manifest identity R3, a compiled-identity equivalence is not R3's: withheld.
    expect("apiEquivalentSpend" in JSON.parse(served(stale, { identity: identityOf(R3),
      equivalence: COMPILED_SPEND_IDENTITY }))).toBe(false);
    // An R3 equivalence under R3 is served, stamps swapped only.
    expect(JSON.parse(served(stale, { identity: identityOf(R3), equivalence: identityOf(R3) })).apiEquivalentSpend)
      .toEqual({ ...stale, registrySha256: R3 });
    // An R3 equivalence under the compiled identity is withheld.
    expect("apiEquivalentSpend" in JSON.parse(served(stale, { equivalence: identityOf(R3) }))).toBe(false);
  });

  it("5: strict currency across pins 2 -> 3 -> 4 (all additive)", () => {
    const head = current(); // registry R2 = the compiled registry (manifest 2)
    const pin2 = bound(2).spendIdentity;
    const pin3 = bound(3, undefined, R3).spendIdentity;
    const pin4 = bound(4, undefined, R4).spendIdentity;
    expect(pin2).toEqual(COMPILED_SPEND_IDENTITY);
    expect(JSON.parse(served(head, { identity: pin2 })).apiEquivalentSpend).toEqual(head);
    expect("apiEquivalentSpend" in JSON.parse(served(head, { identity: pin3 }))).toBe(false);
    expect(JSON.parse(served(head, { identity: pin3, equivalence: identityOf(R3) })).apiEquivalentSpend)
      .toEqual({ ...head, registrySha256: R3 });
    expect("apiEquivalentSpend" in JSON.parse(served(head, { identity: pin4 }))).toBe(false);
    expect("apiEquivalentSpend" in JSON.parse(served(head, { identity: pin4, equivalence: identityOf(R3) }))).toBe(false);
    expect(JSON.parse(served(head, { identity: pin4, equivalence: identityOf(R4) })).apiEquivalentSpend)
      .toEqual({ ...head, registrySha256: R4 });
    // The row's manifest stamp plays no part in spend.
    for (const identity of [pin2, pin3, pin4]) {
      const answers = [1, 2, 3].map((manifestVersion) => served(head, { identity, manifestVersion }));
      expect(new Set(answers).size).toBe(1);
    }
  });

  it("6: the preview admission table", () => {
    const compiled = COMPILED_ORIGIN_CATALOG_SNAPSHOT;
    const fault = compiledFaultSnapshot("CATALOG_STORE_TAMPERED", { mode: "pinned", version: 2 });
    const m2 = bound(2);
    const added = bound(3, (manifest) => {
      manifest.models.push({ id: "gpt-origin-zeta", label: "GPT Origin Zeta", provider: "openai_codex",
        allowanceTrack: "primary", pricingStatus: "published", priceModelId: "gpt-origin-zeta", hidden: false });
    }, R3);
    const otherRegistry = bound(2, undefined, R3);
    const v1Schema = bound(2, (manifest) => {
      (manifest as unknown as Record<string, unknown>).schemaVersion = "tibotattle-catalog-manifest-v1";
    });
    const ok = (roster: unknown, catalog?: unknown) => ({ ok: true, roster, ...(catalog === undefined ? {} : { catalog }) });
    const unserved = { ok: false, code: "ORIGIN_PREVIEW_STAMP_UNSERVED" };
    expect(previewAdmission(fault, 1)).toEqual(ok(undefined));
    expect(previewAdmission(fault, 2)).toEqual(unserved);
    expect(previewAdmission(compiled, 1)).toEqual(ok(undefined));
    expect(previewAdmission(compiled, 2)).toEqual(unserved);
    expect(previewAdmission(m2, 2)).toEqual(ok(m2.current!.roster, m2.current!.allowanceCatalog));
    expect(previewAdmission(m2, 1)).toEqual(ok(undefined)); // S = 1 under a compiled-equivalent E
    expect(previewAdmission(m2, 3)).toEqual(unserved); // S > E: rollback or unseen
    expect(previewAdmission(added, 3)).toEqual(ok(added.current!.roster, added.current!.allowanceCatalog));
    expect(previewAdmission(added, 1)).toEqual(unserved); // not compiled-equivalent
    expect(previewAdmission(added, 2)).toEqual(unserved); // S < E, not aliasable
    expect(previewAdmission(otherRegistry, 2)).toEqual(ok(otherRegistry.current!.roster, otherRegistry.current!.allowanceCatalog));
    expect(previewAdmission(otherRegistry, 1)).toEqual(unserved); // another registry is not compiled-equivalent
    expect(previewAdmission(v1Schema, 2)).toEqual({ ok: false, code: "ORIGIN_CATALOG_DISPLAY_MISSING" });
    for (const stamp of [0, -1, 1.5, Number.NaN]) expect(previewAdmission(m2, stamp)).toEqual(unserved);
    // A stale snapshot admits as its view does; the route adds no-store.
    const stale = Object.freeze({ ...m2, stale: true, staleSinceMs: READ_AT, code: "ORIGIN_CATALOG_STORE_UNAVAILABLE" as const });
    expect(previewAdmission(stale, 2)).toEqual(ok(m2.current!.roster, m2.current!.allowanceCatalog));
    expect([originServedNoStore(compiled), originServedNoStore(m2), originServedNoStore(stale),
      originServedNoStore(fault)]).toEqual([false, false, true, true]);
  });

  it("7: unseen-stamp detection needs a newer stamp and a write at or after the read start; never the static snapshot", () => {
    const compiledRead = originCatalogSnapshot({ identity: { pin: null, manifestVersion: 1 }, selection: null,
      readStartedAtMs: READ_AT });
    expect(originUnseenStamp(compiledRead, 2, READ_AT)).toBe(true);
    expect(originUnseenStamp(compiledRead, 2, READ_AT + 1)).toBe(true);
    expect(originUnseenStamp(compiledRead, 2, READ_AT - 1)).toBe(false);
    expect(originUnseenStamp(compiledRead, 1, READ_AT + 1)).toBe(false);
    expect(originUnseenStamp(compiledRead, 2, null)).toBe(false);
    expect(originUnseenStamp(compiledRead, 2, Number.NaN)).toBe(false);
    expect(originUnseenStamp(bound(2), 2, READ_AT + 1)).toBe(false);
    expect(originUnseenStamp(bound(2), 3, READ_AT + 1)).toBe(true);
    expect(originUnseenStamp(COMPILED_ORIGIN_CATALOG_SNAPSHOT, 9, Number.MAX_SAFE_INTEGER)).toBe(false);
    expect(originUnseenStamp(compiledFaultSnapshot("ORIGIN_CATALOG_NOT_READ", null), 2, READ_AT)).toBe(false);
  });
});

describe("S-DELTA §6.4 origin catalog core", () => {
  it("the compiled snapshot's core is the analytics compiled core, and every compiled or faulted snapshot names it", async () => {
    const compiled = await analyticsV2CompiledCatalogIdentity();
    expect(await COMPILED_ORIGIN_CATALOG_SNAPSHOT.catalogCoreSha256).toBe(compiled.catalogCoreSha256);
    // Unbundled, the analytics process binds the compiled catalog: one core on both sides.
    expect((await analyticsV2ProcessCatalogIdentity()).catalogCoreSha256).toBe(compiled.catalogCoreSha256);
    expect(COMPILED_ORIGIN_CATALOG_SNAPSHOT.catalogCoreSha256).toBe(COMPILED_ORIGIN_CATALOG_CORE_SHA256);
    expect(compiledFaultSnapshot("ORIGIN_CATALOG_NOT_READ", null).catalogCoreSha256).toBe(COMPILED_ORIGIN_CATALOG_CORE_SHA256);
    const read = originCatalogSnapshot({ identity: { pin: { mode: "pinned", version: 1 }, manifestVersion: 1 },
      selection: null, readStartedAtMs: READ_AT });
    expect(read.catalogCoreSha256).toBe(COMPILED_ORIGIN_CATALOG_CORE_SHA256);
  });

  it("a pinned manifest's core is its compat.catalogVersion and six-field models: manifest 2 (delta none) is the compiled core", async () => {
    const compiled = await analyticsV2CompiledCatalogIdentity();
    const two = bound(2);
    expect(two.status).toBe("bound");
    expect(two.catalogCoreSha256).toBe(two.current!.catalogCoreSha256);
    expect(await two.catalogCoreSha256).toBe(compiled.catalogCoreSha256);
    expect(await two.catalogCoreSha256).toBe(await analyticsV2CatalogCoreSha256(BASE_MANIFEST.compat.catalogVersion,
      BASE_MANIFEST.models as never));
    // A change outside the six core fields keeps the core; an appended model, a changed core field or another
    // catalog version is another core.
    const hidden = bound(3, (manifest) => { (manifest.models[0] as unknown as { hidden: boolean }).hidden = true; });
    expect(await hidden.catalogCoreSha256).toBe(compiled.catalogCoreSha256);
    const appended = bound(3, (manifest) => {
      manifest.models.push({ ...clone(manifest.models.find((model) => model.provider === "openai_codex")!),
        id: "gpt-origin-core-zeta", label: "Origin Core Zeta" } as never);
    });
    const label = bound(3, (manifest) => { manifest.models[0]!.label = `${manifest.models[0]!.label} (renamed)`; });
    const version = bound(3, (manifest) => { manifest.compat.catalogVersion = "reviewed-model-catalog-2099-01-01.1"; });
    const cores = await Promise.all([appended, label, version].map((snapshot) => snapshot.catalogCoreSha256));
    expect(new Set([compiled.catalogCoreSha256, ...cores]).size).toBe(4);
  });

  it("a catalog whose inputs make no core gives null (never a rejection), so the route's equivalence read withholds", async () => {
    const noVersion = bound(3, (manifest) => { delete (manifest.compat as { catalogVersion?: string }).catalogVersion; });
    expect(noVersion.status).toBe("bound");
    expect(await noVersion.catalogCoreSha256).toBe(null);
    const noModelFields = bound(3, (manifest) => { delete (manifest.models[0] as { priceModelId?: unknown }).priceModelId; });
    expect(await noModelFields.catalogCoreSha256).toBe(null);
  });
});
