// U3 (S-ORIGIN Phase A): the current public roster (v1.5 and the retained
// v1.4) comes from the pinned manifest's display (CONTRACT
// catalogPublicRoster), the v1.3 block stays frozen, compiled equivalence, the
// origin servability conjunct of the binding pre-flight, and compiled-roster
// drift withholds rather than fails (d4bf32371's rule). Manifests are the
// committed manifest 2, the CONTRACT golden chain and synthetic in-memory
// variants; nothing is signed. Drift is simulated by a module mock of the
// package's catalog version, inert unless a case turns it on.
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ADMIN_MODEL_HISTORY_CATALOG_VERSION } from "@app-usagemonitor/telemetry-contract";
import { catalogPublicRoster, type CatalogManifest } from "../src/catalog-manifest";
import { COMPILED_CATALOG_INPUTS } from "../src/postgres-catalog-store";
import {
  CATALOG_BINDING_CAPABILITIES,
  catalogManifestBindable,
} from "../src/catalog-binding-capabilities";
import {
  COMPILED_SPEND_IDENTITY,
  deriveOriginCatalogView,
  originCatalogSnapshot,
  previewAdmission,
  type OriginManifestSelection,
} from "../src/analytics-v2/origin-catalog";
import {
  ORIGIN_COMPILED_CATALOG_VERSION,
  ORIGIN_PREVIEW_VALIDATION,
  originCatalogServable,
} from "../src/analytics-v2/origin-catalog-rules";
import {
  CURRENT_PUBLIC_MODEL_METADATA_CATALOG_VERSION,
  CurrentPublicModelMetadataError,
  buildCurrentPublicModelMetadata,
  compiledCurrentPublicModelMetadataOrNull,
  withCurrentPublicModelMetadata,
} from "../src/analytics-v2/public-model-metadata-current";
import { isPublicModelMetadataBlock } from "../src/analytics-v2/public-allowance-breakdowns-v13";
import { PUBLIC_ALLOWANCE_BREAKDOWNS_V14_SCHEMA_VERSION } from "../src/analytics-v2/public-allowance-breakdowns-v14";
import { PUBLIC_ALLOWANCE_BREAKDOWNS_V15_SCHEMA_VERSION } from "../src/analytics-v2/public-allowance-breakdowns-v15";
import { analyticsV2PublicModelMetadata } from "../src/analytics-v2/community-daily-route";

// Simulated drift of the compiled catalog the current roster was reviewed
// against: "drift" names another catalog version, "throw" makes reading it
// fail with an unrelated error. Off, the package is exactly itself.
const packageDrift = vi.hoisted(() => ({ mode: "off" as "off" | "drift" | "throw" }));
vi.mock("@app-usagemonitor/telemetry-contract", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@app-usagemonitor/telemetry-contract")>();
  return {
    ...actual,
    get ADMIN_MODEL_HISTORY_CATALOG_VERSION() {
      if (packageDrift.mode === "throw") throw new TypeError("SYNTHETIC_UNRELATED_FAILURE");
      return packageDrift.mode === "drift" ? "reviewed-model-catalog-2099-01-01.1" : actual.ADMIN_MODEL_HISTORY_CATALOG_VERSION;
    },
  };
});

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
// Use a synthetic version-2 copy of the current reviewed baseline for state-machine tests.
const BASE_MANIFEST: CatalogManifest = JSON.parse(readFileSync(resolve(ROOT, "../../config/catalog/published/manifest-0003.payload.json"), "utf8"));
BASE_MANIFEST.version = 2;
const BASE_DIGEST = "d".repeat(64);
const GOLDEN = JSON.parse(readFileSync(resolve(ROOT, "../../test/fixtures/catalog-golden-vectors-v1.json"), "utf8"));
const KERNEL = JSON.parse(readFileSync(resolve(ROOT, "src/analytics-v2/kernel-registry.json"), "utf8")).kernels.at(-1);
const CAPABLE = Object.freeze({ refresh: true, reprice: true, origin: true, registryDelta: true, catalogDelta: true });
const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value));

type Editable = CatalogManifest & { display: { publicPins: { modelId: string; family: string }[]; publicHidden: string[] } };

function selectionOf(manifest: CatalogManifest, registrySha256 = manifest.compat.registrySha256): OriginManifestSelection {
  return { manifestVersion: manifest.version, manifestDigest: "d".repeat(64), registrySha256,
    manifest: { ...manifest, compat: { ...manifest.compat, registrySha256 } } };
}

function edited(edit: (manifest: Editable) => void): CatalogManifest {
  const manifest = clone(BASE_MANIFEST) as Editable;
  edit(manifest);
  return manifest;
}

const graphOf = (schemaVersion: string) => ({ breakdowns: { schemaVersion, days: [] } }) as never;
const CURRENT_VERSIONS = [PUBLIC_ALLOWANCE_BREAKDOWNS_V15_SCHEMA_VERSION, PUBLIC_ALLOWANCE_BREAKDOWNS_V14_SCHEMA_VERSION];

afterEach(() => { packageDrift.mode = "off"; });

describe("U3 public model roster", () => {
  it("1: catalogPublicRoster(manifest 2) is byte-identical to buildCurrentPublicModelMetadata and passes the block check", () => {
    const roster = catalogPublicRoster(BASE_MANIFEST);
    expect(JSON.stringify(roster)).toBe(JSON.stringify(compiledCurrentPublicModelMetadataOrNull()));
    expect(isPublicModelMetadataBlock(roster)).toBe(true);
    const view = deriveOriginCatalogView({ manifestVersion: 2, manifestDigest: BASE_DIGEST,
      registrySha256: BASE_MANIFEST.compat.registrySha256, manifest: BASE_MANIFEST });
    expect(JSON.stringify(view.roster)).toBe(JSON.stringify(roster));
  });

  it("2: golden g2 and g3 rosters follow pin order, and g3's display change changes the roster", () => {
    const g2 = JSON.parse(GOLDEN.manifests.g2.payloadText) as Editable;
    const g3 = JSON.parse(GOLDEN.manifests.g3.payloadText) as Editable;
    const r2 = catalogPublicRoster(g2)!;
    const r3 = catalogPublicRoster(g3)!;
    expect(r2.map((entry) => entry.id)).toEqual(g2.display.publicPins.map((pin) => pin.modelId));
    expect(r3.map((entry) => entry.id)).toEqual(g3.display.publicPins.map((pin) => pin.modelId));
    expect(r2.map((entry) => entry.order)).toEqual(r2.map((_, index) => index));
    expect(JSON.stringify(r3)).not.toBe(JSON.stringify(r2));
    // The golden fixture's own expectation agrees.
    expect(r2).toEqual(GOLDEN.accept.find((vector: { name: string }) => vector.name === "g2").expect.publicRoster);
    const g1 = JSON.parse(GOLDEN.manifests.g1.payloadText);
    expect(catalogPublicRoster(g1)).toBeNull();
  });

  it("3: a v1-schema manifest at version 2 or higher has no roster, and its v1.5 and v1.4 breakdowns are withheld, never filled", () => {
    const v1Schema = edited((manifest) => {
      (manifest as unknown as Record<string, unknown>).schemaVersion = "tibotattle-catalog-manifest-v1";
    });
    const view = deriveOriginCatalogView(selectionOf(v1Schema));
    expect([view.roster, view.rosterCode]).toEqual([null, "ORIGIN_CATALOG_DISPLAY_MISSING"]);
    const snapshot = originCatalogSnapshot({ identity: { pin: { mode: "pinned", version: 2 }, manifestVersion: 2 },
      selection: selectionOf(v1Schema), readStartedAtMs: 0 });
    expect(previewAdmission(snapshot, 2)).toEqual({ ok: false, code: "ORIGIN_CATALOG_DISPLAY_MISSING" });
    for (const version of CURRENT_VERSIONS) expect(withCurrentPublicModelMetadata(graphOf(version), null)).toBeNull();
    // An invalid display block is withheld defensively (CONTRACT already refuses it at load).
    const invalid = edited((manifest) => { manifest.display.publicPins[0]!.family = "Not A Family"; });
    expect(deriveOriginCatalogView(selectionOf(invalid)).rosterCode).toBe("ORIGIN_CATALOG_DISPLAY_INVALID");
    for (const version of CURRENT_VERSIONS) {
      expect(() => withCurrentPublicModelMetadata(graphOf(version),
        [{ id: "x", label: "X", family: "Bad Family", order: 0 }])).toThrow(CurrentPublicModelMetadataError);
    }
  });

  it("4: withCurrentPublicModelMetadata with one argument equals today for v1.5 and v1.4; v1.3 and null graphs are untouched", () => {
    const roster = catalogPublicRoster(BASE_MANIFEST)!;
    for (const version of CURRENT_VERSIONS) {
      const current = graphOf(version);
      expect(withCurrentPublicModelMetadata(current)).toEqual({ breakdowns: { schemaVersion: version, days: [],
        modelConfig: buildCurrentPublicModelMetadata() } });
      expect(withCurrentPublicModelMetadata(current, undefined)).toEqual(withCurrentPublicModelMetadata(current));
      expect(withCurrentPublicModelMetadata(current, roster)).toEqual({ breakdowns: { schemaVersion: version, days: [], modelConfig: roster } });
    }
    const v13 = graphOf("community-allowance-breakdowns-v1.3");
    for (const argument of [undefined, null, roster]) {
      expect(withCurrentPublicModelMetadata(v13, argument as never)).toBe(v13);
      expect(withCurrentPublicModelMetadata(null, argument as never)).toBeNull();
    }
    // The v1.3 block is the frozen catalog-baseline roster, six models, in every binding state.
    expect(JSON.stringify(analyticsV2PublicModelMetadata())).toBe(JSON.stringify(JSON.parse(readFileSync(
      resolve(ROOT, "analytics-v2-test/fixtures/breakdowns-v13-declared-model-metadata.json"), "utf8"))));
    expect(analyticsV2PublicModelMetadata()).toHaveLength(6);
  });

  it("admits priced primary tuples independently of chart pins and excludes undisplayable identities", () => {
    const view = (manifest: CatalogManifest) => deriveOriginCatalogView(selectionOf(manifest));
    const { allowanceCatalog, roster } = view(BASE_MANIFEST);
    expect(Object.isFrozen(allowanceCatalog.tupleModelIds)).toBe(true);
    expect(allowanceCatalog.tupleModelIds).toContain("gpt-5.5");
    expect(allowanceCatalog.tupleModelIds).toContain("gpt-5.5-codex");
    expect(roster!.map(({ id }) => id)).not.toContain("gpt-5.5");
    expect(allowanceCatalog.tupleModelIds).not.toContain("gpt-6.3-astra-healthcare");
    const priced = edited((manifest) => {
      const healthcare = manifest.models.find(({ id }) => id === "gpt-6.3-astra-healthcare")!;
      healthcare.pricingStatus = "published";
      healthcare.priceModelId = healthcare.id;
    }) as Editable;
    expect(view(priced).allowanceCatalog.tupleModelIds).not.toContain("gpt-6.3-astra-healthcare");
    priced.display.publicHidden = priced.display.publicHidden.filter(id => id !== "gpt-6.3-astra-healthcare");
    priced.display.publicPins.push({ modelId: "gpt-6.3-astra-healthcare", family: "astra" });
    expect(view(priced).allowanceCatalog.tupleModelIds).toContain("gpt-6.3-astra-healthcare");
    const hidden = edited((manifest) => { manifest.models.find(({ id }) => id === "gpt-5.5")!.hidden = true; });
    expect(view(hidden).allowanceCatalog.tupleModelIds).not.toContain("gpt-5.5");
  });

  it("5: compiledPreviewEquivalent is true for manifest 2 and false for an added model, a changed label, track or status, or another catalog version", () => {
    const equivalent = (manifest: CatalogManifest) => deriveOriginCatalogView(selectionOf(manifest)).compiledPreviewEquivalent;
    expect(equivalent(BASE_MANIFEST)).toBe(true);
    const codex = BASE_MANIFEST.models.findIndex((model) => model.provider === "openai_codex");
    expect(equivalent(edited((manifest) => {
      manifest.models.push({ id: "gpt-origin-zeta", label: "GPT Origin Zeta", provider: "openai_codex",
        allowanceTrack: "primary", pricingStatus: "published", priceModelId: "gpt-origin-zeta", hidden: false });
    }))).toBe(false);
    expect(equivalent(edited((manifest) => { manifest.models[codex]!.label = "Relabelled"; }))).toBe(false);
    expect(equivalent(edited((manifest) => { manifest.models[codex]!.allowanceTrack = "spark"; }))).toBe(false);
    expect(equivalent(edited((manifest) => { manifest.models[codex]!.pricingStatus = "unpriced"; }))).toBe(false);
    expect(equivalent(edited((manifest) => { manifest.compat.catalogVersion = "reviewed-model-catalog-2026-10-11.1"; })))
      .toBe(false);
    // A Claude model's change is outside the preview validator's inputs.
    const claude = BASE_MANIFEST.models.findIndex((model) => model.provider === "anthropic_claude_code");
    expect(equivalent(edited((manifest) => { manifest.models[claude]!.label = "Relabelled Claude"; }))).toBe(true);
  });

  it("6: compiledEquivalent requires the compiled registry, preview equivalence and the roster bytes", () => {
    const view = (manifest: CatalogManifest, registry?: string) => deriveOriginCatalogView(selectionOf(manifest, registry));
    expect(view(BASE_MANIFEST).compiledEquivalent).toBe(true);
    expect(view(BASE_MANIFEST).spendIdentity).toEqual(COMPILED_SPEND_IDENTITY);
    expect(view(BASE_MANIFEST, "e".repeat(64)).compiledEquivalent).toBe(false);
    const reordered = edited((manifest) => { manifest.display.publicPins.reverse(); });
    expect([view(reordered).compiledPreviewEquivalent, view(reordered).compiledEquivalent]).toEqual([true, false]);
    const relabelled = edited((manifest) => {
      manifest.models[manifest.models.findIndex((model) => model.id === "gpt-6-astra")]!.label = "Relabelled";
    });
    expect(view(relabelled).compiledEquivalent).toBe(false);
  });

  it("7: the originCatalogServable matrix, the pinned catalog versions, and the pre-flight's origin conjunct", async () => {
    expect(ORIGIN_PREVIEW_VALIDATION).toBe("per_catalog");
    expect(ORIGIN_COMPILED_CATALOG_VERSION).toBe(ADMIN_MODEL_HISTORY_CATALOG_VERSION);
    expect(ORIGIN_COMPILED_CATALOG_VERSION).toBe(CURRENT_PUBLIC_MODEL_METADATA_CATALOG_VERSION);
    expect(originCatalogServable({ rosterPresent: true, catalogVersion: ORIGIN_COMPILED_CATALOG_VERSION })).toEqual({ ok: true });
    expect(originCatalogServable({ rosterPresent: false, catalogVersion: ORIGIN_COMPILED_CATALOG_VERSION }))
      .toEqual({ ok: false, code: "ORIGIN_CATALOG_DISPLAY_MISSING" });
    expect(originCatalogServable({ rosterPresent: true, catalogVersion: "reviewed-model-catalog-2026-10-11.1" }))
      .toEqual({ ok: true });
    expect(originCatalogServable({ rosterPresent: false, catalogVersion: "other" }))
      .toEqual({ ok: false, code: "ORIGIN_CATALOG_DISPLAY_MISSING" });
    // The origin capability shipped with Phase A; refresh and reprice with the kernel-binding integration (S15).
    expect(CATALOG_BINDING_CAPABILITIES).toEqual({ refresh: true, reprice: true, origin: true,
      registryDelta: true, catalogDelta: true });
    const bindable = (manifest: CatalogManifest, capabilities: typeof CAPABLE = CAPABLE) =>
      catalogManifestBindable(manifest, { kernel: KERNEL, compiled: COMPILED_CATALOG_INPUTS, capabilities });
    expect(await bindable(BASE_MANIFEST)).toEqual({ ok: true, delta: [] });
    expect(await catalogManifestBindable(BASE_MANIFEST, { kernel: KERNEL, compiled: COMPILED_CATALOG_INPUTS }))
      .toEqual({ ok: true, delta: [] });
    // The origin conjunct still holds without the jobs' flags: an image without refresh is refused first.
    expect(await bindable(BASE_MANIFEST, { ...CAPABLE, refresh: false })).toEqual({ ok: false, detail: "refresh" });
    expect(await bindable(BASE_MANIFEST, { ...CAPABLE, origin: false })).toEqual({ ok: false, detail: "origin" });
    // A catalog the origin cannot validate a preview for is refused after every earlier clause.
    const otherCatalog = edited((manifest) => { manifest.compat.catalogVersion = "reviewed-model-catalog-2026-10-11.1"; });
    expect(await bindable(otherCatalog, { ...CAPABLE, catalogDelta: false })).toEqual({ ok: false, detail: "catalog_delta" });
    expect(await bindable(otherCatalog, { ...CAPABLE, catalogDelta: true })).toEqual({ ok: true, delta: ["catalog"] });
  });

  it("8: compiled-roster drift withholds the current breakdowns and is never compiled-equivalent; it never fails a read; a pinned roster still serves", () => {
    const roster = catalogPublicRoster(BASE_MANIFEST)!;
    const manifest2 = { manifestVersion: 2, manifestDigest: BASE_DIGEST,
      registrySha256: BASE_MANIFEST.compat.registrySha256, manifest: BASE_MANIFEST };
    const bound = (stamp: number) => previewAdmission(originCatalogSnapshot({
      identity: { pin: { mode: "pinned", version: 2 }, manifestVersion: 2 }, selection: manifest2, readStartedAtMs: 0 }),
    stamp);
    expect(deriveOriginCatalogView(manifest2).compiledEquivalent).toBe(true);
    expect(bound(1)).toEqual({ ok: true, roster: undefined });
    packageDrift.mode = "drift";
    // The builder still refuses with its own content-free error, which the legacy D1 handler catches (d4bf32371).
    expect(() => buildCurrentPublicModelMetadata()).toThrow(CurrentPublicModelMetadataError);
    expect(compiledCurrentPublicModelMetadataOrNull()).toBeNull();
    for (const version of CURRENT_VERSIONS) {
      // The compiled roster withholds the graph (the route then serves the days without breakdowns) ...
      expect(withCurrentPublicModelMetadata(graphOf(version))).toBeNull();
      // ... while the pinned display still names the current breakdowns (roster from data).
      expect(withCurrentPublicModelMetadata(graphOf(version), roster)).toEqual({ breakdowns: { schemaVersion: version,
        days: [], modelConfig: roster } });
    }
    const v13 = graphOf("community-allowance-breakdowns-v1.3");
    expect(withCurrentPublicModelMetadata(v13)).toBe(v13);
    const view = deriveOriginCatalogView(manifest2);
    expect([view.compiledPreviewEquivalent, view.compiledEquivalent]).toEqual([true, false]);
    expect(JSON.stringify(view.roster)).toBe(JSON.stringify(roster));
    // A stamp-1 preview is no longer aliasable under manifest 2; a stamp-2 preview keeps the pinned roster.
    expect(bound(1)).toEqual({ ok: false, code: "ORIGIN_PREVIEW_STAMP_UNSERVED" });
    expect(bound(2)).toEqual({ ok: true, roster: view.roster, catalog: view.allowanceCatalog });
    // An unrelated failure is not drift: it still throws, and a read fails closed.
    packageDrift.mode = "throw";
    expect(() => compiledCurrentPublicModelMetadataOrNull()).toThrow(TypeError);
    expect(() => withCurrentPublicModelMetadata(graphOf(PUBLIC_ALLOWANCE_BREAKDOWNS_V15_SCHEMA_VERSION))).toThrow(TypeError);
    expect(() => deriveOriginCatalogView(manifest2)).toThrow(expect.objectContaining({ code: "ORIGIN_CATALOG_READ_FAILED" }));
    packageDrift.mode = "off";
    expect(compiledCurrentPublicModelMetadataOrNull()).toEqual(roster);
    expect(deriveOriginCatalogView(manifest2).compiledEquivalent).toBe(true);
  });
});
