// S-PRICE: what this process prices with (src/analytics-v2/price-identity.ts).
// The process registry is recomputed from the card bytes, never taken from a
// declaration alone, so a declaration the cards do not hash to is refused
// ANALYTICS_V2_PRICE_IDENTITY_MISMATCH (invariant 4 is not circular). In an
// unbound process (Vitest runs the sources unbundled) the compiled kernel
// cards are the bound cards. Synthetic, content-free inputs only; the cards
// are the vendored public price registry.
//
// S-DELTA §6.4: the model catalog an identity names (its catalog version, its
// catalog core over the derivation version and the six-field models, and its
// delta against the kernel's compiled core). In an unbound process the bound
// catalog is the compiled one, so the delta is "none".
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  APP_OFFICIAL_PRICE_CARDS,
  APP_PRICE_REGISTRY_MANIFEST,
  createV11DailyProjectionValues,
} from "../vendor/analytics-d43c8f92/entry";
import { REVIEWED_MODEL_CATALOG, REVIEWED_MODEL_CATALOG_VERSION } from "@app-usagemonitor/telemetry-contract";
import {
  ANALYTICS_V2_CATALOG_CORE_METHOD,
  ANALYTICS_V2_PROVIDER_DERIVATION_VERSION,
  AnalyticsV2CatalogCoreError,
  analyticsV2CatalogCoreSha256,
} from "../src/analytics-v2/catalog-core";
import { compiledModelCatalog } from "../src/analytics-v2/catalog-compiled-reference.js";
import { canonicalJson } from "../src/canonical-json";
import { analyticsV2KernelRegistry } from "../src/analytics-v2/kernel";
import { analyticsV2KernelPriceCards, analyticsV2PriceCards } from "../src/analytics-v2/price-attribution";
import {
  ANALYTICS_V2_CATALOG_DELTAS,
  ANALYTICS_V2_CATALOG_DELTA_NONE,
  AnalyticsV2PriceIdentityError,
  analyticsV2CatalogIdentityOf,
  analyticsV2CompiledCatalogIdentity,
  analyticsV2CompiledKernelPriceCards,
  analyticsV2ProcessCatalogIdentity,
  analyticsV2ProcessPriceRegistry,
  analyticsV2RegistryIdentityOf,
} from "../src/analytics-v2/price-identity";

const MISMATCH = "ANALYTICS_V2_PRICE_IDENTITY_MISMATCH";
/** The vendored v0.12 registry every kernel from 11 on prices with (kernel-registry.json). */
const REGISTRY_V012 = "831a2bceaec118f1d29a4e2c81d9c5b807598075860a50b3efe80541b36b5b3f";
const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
const DAY = "2026-09-20";
const cards = APP_OFFICIAL_PRICE_CARDS as readonly unknown[];
const declared = createV11DailyProjectionValues(DAY);
const manifest = { sha256: APP_PRICE_REGISTRY_MANIFEST.sha256, version: APP_PRICE_REGISTRY_MANIFEST.version };

/** The refusal, with its closed code and no content. */
async function refused(call: Promise<unknown>, field: string): Promise<void> {
  const error = await call.then(() => null, (thrown: unknown) => thrown);
  expect(error).toBeInstanceOf(AnalyticsV2PriceIdentityError);
  expect(error).toMatchObject({ code: MISMATCH, message: MISMATCH, field, sqlState: undefined });
}

describe("the process price registry", () => {
  it("the process registry is recomputed from the card bytes and equals the declared registry (831a2bce…)", async () => {
    const recomputed = sha256(JSON.stringify(cards));
    expect(recomputed).toBe(REGISTRY_V012);
    const process = await analyticsV2ProcessPriceRegistry();
    expect(process).toEqual({ registrySha256: recomputed, registryVersion: APP_PRICE_REGISTRY_MANIFEST.version,
      pricingMethodVersion: declared.pricingMethodVersion });
    expect(Object.isFrozen(process)).toBe(true);
    // Every declaration agrees with the bytes: the vendored manifest, the
    // registry the kernel's daily values carry, and the bundled kernel entry.
    expect([APP_PRICE_REGISTRY_MANIFEST.sha256, declared.registrySha256]).toEqual([recomputed, recomputed]);
    const bundled = analyticsV2KernelRegistry().at(-1)!;
    expect([bundled.priceRegistrySha256, bundled.priceRegistryVersion])
      .toEqual([process.registrySha256, process.registryVersion]);
    // Computed once.
    expect(analyticsV2ProcessPriceRegistry()).toBe(analyticsV2ProcessPriceRegistry());
    // The pure core gives the same identity for the same inputs.
    expect(await analyticsV2RegistryIdentityOf(cards, manifest, declared.registrySha256, declared.pricingMethodVersion))
      .toEqual(process);
    expect(ANALYTICS_V2_CATALOG_DELTA_NONE).toBe("none");
  });

  it("a declared registry that differs from the card bytes is refused ANALYTICS_V2_PRICE_IDENTITY_MISMATCH", async () => {
    const identityOf = (list: readonly unknown[], declaredManifest: { sha256: unknown; version: unknown } = manifest,
      declaredSha256: unknown = declared.registrySha256, method: unknown = declared.pricingMethodVersion) =>
      analyticsV2RegistryIdentityOf(list, declaredManifest, declaredSha256, method);
    // One byte changed in one card: the bytes no longer hash to the declaration.
    const text = JSON.stringify(cards[0]);
    const flipped = text.replace(/"amount":"(\d)/u, (_match, digit: string) => `"amount":"${(Number(digit) + 1) % 10}`);
    expect(flipped).not.toBe(text);
    expect(flipped.length).toBe(text.length);
    await refused(identityOf([JSON.parse(flipped), ...cards.slice(1)]), "registrySha256");
    // The same cards in another order: the registry digests the order too.
    await refused(identityOf([cards[1], cards[0], ...cards.slice(2)]), "registrySha256");
    // A dropped card, and an added synthetic one.
    await refused(identityOf(cards.slice(1)), "registrySha256");
    await refused(identityOf([...cards, { id: "synthetic:card" }]), "registrySha256");
    // A declaration of a different registry version (kernel 1's v0.8 registry) over the v0.12 bytes:
    // in the registry manifest, or in the registry the daily values declare.
    const v08 = analyticsV2KernelRegistry()[0]!;
    expect(v08.priceRegistrySha256).not.toBe(REGISTRY_V012);
    await refused(identityOf(cards, { sha256: v08.priceRegistrySha256, version: v08.priceRegistryVersion }), "registrySha256");
    await refused(identityOf(cards, manifest, v08.priceRegistrySha256), "declaredRegistrySha256");
    // Malformed declarations: not a digest, no version, no pricing method.
    for (const bad of [manifest.sha256.toUpperCase(), manifest.sha256.slice(1), null, undefined]) {
      await refused(identityOf(cards, { ...manifest, sha256: bad }), "registrySha256");
    }
    await refused(identityOf(cards, manifest, null), "declaredRegistrySha256");
    for (const bad of ["", "app official v0.12", "v".repeat(129), null, 9]) {
      await refused(identityOf(cards, { ...manifest, version: bad }), "registryVersion");
    }
    for (const bad of ["", "method version", "m".repeat(65), null]) {
      await refused(identityOf(cards, manifest, declared.registrySha256, bad), "pricingMethodVersion");
    }
    // No cards, or no manifest.
    for (const bad of [[], null, "cards"]) await refused(identityOf(bad as unknown[]), "cards");
    await refused(analyticsV2RegistryIdentityOf(cards, null as never, declared.registrySha256,
      declared.pricingMethodVersion), "registryManifest");
    // The version cannot be recomputed from the cards: a well-formed one is carried as declared, and
    // the store binds it to the kernel entry (version 1) or the stored manifest's compat (version >= 2).
    expect(await identityOf(cards, { ...manifest, version: "app-official-api-prices-v0.12-synthetic" }))
      .toMatchObject({ registrySha256: REGISTRY_V012, registryVersion: "app-official-api-prices-v0.12-synthetic" });
  });

  it("compiled kernel cards equal the bound cards in an unbound process", async () => {
    const compiled = await analyticsV2CompiledKernelPriceCards();
    const bound = await analyticsV2KernelPriceCards();
    expect(compiled).toEqual(bound);
    expect(compiled.cardsSha256).toBe(bound.cardsSha256);
    // Both are the vendored registry's cards, every one of them.
    expect(compiled).toEqual(await analyticsV2PriceCards(cards));
    expect(compiled.cards.map((card) => card.cardId))
      .toEqual(cards.map((card) => (card as { id: string }).id).sort((left, right) => (left < right ? -1 : left > right ? 1 : 0)));
  });
});

describe("the identity catalog (S-DELTA §6.4)", () => {
  const sixFields = (models: readonly Record<string, unknown>[]) => models.map((model) => [model.id, model.label,
    model.provider, model.allowanceTrack, model.pricingStatus, model.priceModelId]);

  it("the catalog core digests the method, the derivation version, the catalog version and the six-field models", async () => {
    expect(ANALYTICS_V2_CATALOG_CORE_METHOD).toBe("analytics-v2-catalog-core-v1");
    expect(ANALYTICS_V2_PROVIDER_DERIVATION_VERSION).toBe("analytics-v2-provider-derivation-v1");
    const models = compiledModelCatalog.REVIEWED_MODEL_CATALOG;
    const expected = sha256(canonicalJson([ANALYTICS_V2_CATALOG_CORE_METHOD, ANALYTICS_V2_PROVIDER_DERIVATION_VERSION,
      compiledModelCatalog.REVIEWED_MODEL_CATALOG_VERSION, sixFields(models as never)]));
    const core = await analyticsV2CatalogCoreSha256(compiledModelCatalog.REVIEWED_MODEL_CATALOG_VERSION, models);
    expect(core).toBe(expected);
    // Extra fields are not core fields; every core field, the version and the model order are.
    expect(await analyticsV2CatalogCoreSha256(compiledModelCatalog.REVIEWED_MODEL_CATALOG_VERSION,
      models.map((model) => ({ ...model, hidden: true, aliases: ["synthetic-alias"] })))).toBe(core);
    for (const field of ["id", "label", "provider", "allowanceTrack", "pricingStatus"] as const) {
      const changed = models.map((model, index) => (index === 0 ? { ...model, [field]: `${model[field]}-x` } : model));
      expect(await analyticsV2CatalogCoreSha256(compiledModelCatalog.REVIEWED_MODEL_CATALOG_VERSION, changed)).not.toBe(core);
    }
    const priceModel = models.map((model, index) => (index === 0 ? { ...model, priceModelId: "synthetic-price-model" } : model));
    expect(await analyticsV2CatalogCoreSha256(compiledModelCatalog.REVIEWED_MODEL_CATALOG_VERSION, priceModel)).not.toBe(core);
    expect(await analyticsV2CatalogCoreSha256("synthetic-catalog-v2", models)).not.toBe(core);
    expect(await analyticsV2CatalogCoreSha256(compiledModelCatalog.REVIEWED_MODEL_CATALOG_VERSION,
      [models[1]!, models[0]!, ...models.slice(2)])).not.toBe(core);
    // An appended model is another core (a "models" delta).
    expect(await analyticsV2CatalogCoreSha256(compiledModelCatalog.REVIEWED_MODEL_CATALOG_VERSION, [...models,
      { id: "gpt-synthetic-zeta", label: "Synthetic Zeta", provider: "openai_codex", allowanceTrack: "gpt-synthetic-zeta",
        pricingStatus: "published", priceModelId: "gpt-synthetic-zeta" }])).not.toBe(core);
    // Inputs outside 0081's CHECK or without the six fields make no core.
    for (const version of ["", "catalog version", "v".repeat(129), null]) {
      await expect(analyticsV2CatalogCoreSha256(version as never, models)).rejects.toBeInstanceOf(AnalyticsV2CatalogCoreError);
    }
    for (const bad of [[], null, [{ ...models[0], label: "" }], [{ ...models[0], priceModelId: undefined }],
      [{ ...models[0], priceModelId: "" }], ["model"]]) {
      await expect(analyticsV2CatalogCoreSha256(compiledModelCatalog.REVIEWED_MODEL_CATALOG_VERSION, bad as never))
        .rejects.toMatchObject({ code: "ANALYTICS_V2_CATALOG_CORE_INVALID", field: "models" });
    }
  });

  it("the compiled and the unbound process catalogs are the compiled core with delta none, computed once", async () => {
    const compiled = await analyticsV2CompiledCatalogIdentity();
    expect(compiled).toEqual({ catalogVersion: compiledModelCatalog.REVIEWED_MODEL_CATALOG_VERSION,
      catalogCoreSha256: await analyticsV2CatalogCoreSha256(compiledModelCatalog.REVIEWED_MODEL_CATALOG_VERSION,
        compiledModelCatalog.REVIEWED_MODEL_CATALOG), catalogDelta: "none",
      derivationVersion: ANALYTICS_V2_PROVIDER_DERIVATION_VERSION });
    expect(Object.isFrozen(compiled)).toBe(true);
    // Unbundled, the process reads the barrel's catalog: byte-equal to the compiled reference.
    expect(REVIEWED_MODEL_CATALOG_VERSION).toBe(compiledModelCatalog.REVIEWED_MODEL_CATALOG_VERSION);
    expect(JSON.stringify(REVIEWED_MODEL_CATALOG)).toBe(JSON.stringify(compiledModelCatalog.REVIEWED_MODEL_CATALOG));
    expect(await analyticsV2ProcessCatalogIdentity()).toEqual(compiled);
    expect(analyticsV2ProcessCatalogIdentity()).toBe(analyticsV2ProcessCatalogIdentity());
    expect(analyticsV2CompiledCatalogIdentity()).toBe(analyticsV2CompiledCatalogIdentity());
    expect(ANALYTICS_V2_CATALOG_DELTAS).toEqual(["none", "models"]);
    expect(ANALYTICS_V2_CATALOG_DELTA_NONE).toBe(ANALYTICS_V2_CATALOG_DELTAS[0]);
  });

  it("a catalog whose core differs from the compiled core is a models delta; an unreadable one is refused", async () => {
    const compiled = await analyticsV2CompiledCatalogIdentity();
    const appended = [...compiledModelCatalog.REVIEWED_MODEL_CATALOG, { id: "gpt-synthetic-zeta", label: "Synthetic Zeta",
      provider: "openai_codex", allowanceTrack: "gpt-synthetic-zeta", pricingStatus: "published",
      priceModelId: "gpt-synthetic-zeta" }];
    const bound = await analyticsV2CatalogIdentityOf({ version: compiled.catalogVersion, models: appended },
      compiled.catalogCoreSha256);
    expect(bound).toMatchObject({ catalogVersion: compiled.catalogVersion, catalogDelta: "models",
      derivationVersion: ANALYTICS_V2_PROVIDER_DERIVATION_VERSION });
    expect(bound.catalogCoreSha256).not.toBe(compiled.catalogCoreSha256);
    // The same models under the compiled core are delta none.
    expect(await analyticsV2CatalogIdentityOf({ version: compiled.catalogVersion,
      models: compiledModelCatalog.REVIEWED_MODEL_CATALOG }, compiled.catalogCoreSha256)).toEqual(compiled);
    await refused(analyticsV2CatalogIdentityOf({ version: "bad version", models: appended }, compiled.catalogCoreSha256),
      "catalog");
    await refused(analyticsV2CatalogIdentityOf({ version: compiled.catalogVersion, models: [] }, compiled.catalogCoreSha256),
      "catalog");
    await refused(analyticsV2CatalogIdentityOf({ version: compiled.catalogVersion, models: appended }, "not-a-digest"),
      "catalog");
  });
});
