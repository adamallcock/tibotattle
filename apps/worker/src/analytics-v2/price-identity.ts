/**
 * analytics-v2 price identities (S-PRICE; K-MANIFEST audit F2): what this
 * process prices with, named (kernel_id, manifest_version).
 *
 * - (k, 1) is kernel k with the catalog compiled with it: its vendored
 *   APP_OFFICIAL_PRICE_CARDS and price registry. Version 1 never names
 *   catalog_manifests version 1 (coordinator D2; S-PRICE D-S8).
 * - (k, m >= 2) is kernel k bound to catalog_manifests version m. The store
 *   reads that manifest's digest and compat registry from the stored envelope
 *   in SQL, and requires them to equal the bound digest and this process's
 *   registry below.
 * - Every identity a K_B or later image writes names the model catalog it
 *   bound (S-DELTA §6.4, primary 0081): its catalog version, its catalog
 *   core (catalog-core.ts: the derivation version, the catalog version and
 *   the six-field models) and its catalog delta, "none" when that core is
 *   the kernel's compiled one and "models" otherwise. (k, 1) always names the
 *   compiled catalog. An identity written by an image before K_B names no
 *   catalog: the store reads it as unknown (NULL), never as compiled.
 *
 * The process registry is RECOMPUTED from the card bytes the process prices
 * with (sha256 of JSON.stringify of the cards, exactly as the vendored
 * APP_PRICE_REGISTRY_SHA256 and the catalog manifest's compat.registrySha256
 * are made), never taken from a declaration alone: a declared registry that
 * the cards do not hash to is ANALYTICS_V2_PRICE_IDENTITY_MISMATCH. The
 * comparison is not circular: the loader validated the stored envelope's
 * compat SHA against that envelope's own cards (S-PRICE invariant 4).
 *
 * Compiled versus bound cards: analyticsV2KernelPriceCards
 * (price-attribution.ts) is what this process prices with (in an analytics
 * bundle, the catalog binding's substitutes); analyticsV2CompiledKernelPriceCards
 * is kernel k's compiled cards, the (k, 1) identity the store registers on
 * kernel k's first write whatever the manifest. It reads the vendored
 * APP_OFFICIAL_PRICE_CARDS through the binding's compiled-reference shim
 * (catalog-compiled-reference.js), whose vendored-path imports the binding
 * plugin never rebinds, so a bound process can never register its bound
 * cards as the compiled identity. Under a delta-none binding (the only one
 * this kernel admits) the two card sets are the same objects.
 *
 * The bound model catalog is read through the telemetry-contract barrel,
 * exactly as the bound cards are read through the vendored entry: in an
 * analytics bundle the binding plugin rebinds the barrel's model-catalog edge
 * to the catalog substitute (so this is the catalog the run bound, and the
 * substitute registers by evaluating), while unbundled runs and the origin's
 * service bundle read the compiled catalog. This module never imports the
 * binder: the origin reaches it (reprice-read.ts), and no service bundle may
 * contain the binder (S-BIND B4). The compiled catalog is read through the
 * compiled reference shim, which the plugin never rebinds.
 *
 * Not a pricer-pass input: no pricing function imports this module. Pure
 * apart from WebCrypto hashing; no I/O.
 */
import { REVIEWED_MODEL_CATALOG, REVIEWED_MODEL_CATALOG_VERSION } from "@app-usagemonitor/telemetry-contract";
import { sha256Hex } from "../crypto";
import {
  APP_OFFICIAL_PRICE_CARDS,
  APP_PRICE_REGISTRY_MANIFEST,
  createV11DailyProjectionValues,
} from "../../vendor/analytics-d43c8f92/entry";
import {
  ANALYTICS_V2_PROVIDER_DERIVATION_VERSION,
  AnalyticsV2CatalogCoreError,
  analyticsV2CatalogCoreSha256,
  type AnalyticsV2CatalogCoreModel,
} from "./catalog-core";
import { compiledModelCatalog, compiledPriceRegistry } from "./catalog-compiled-reference.js";
import { analyticsV2PriceCards, type AnalyticsV2KernelPriceCards } from "./price-attribution";

/**
 * The catalog deltas an identity may carry (0081's closed CHECK): "none"
 * (the bound catalog core is the kernel's compiled one) or "models" (models
 * appended, or a one-way C18 transition, S-DELTA §3.2).
 */
export const ANALYTICS_V2_CATALOG_DELTAS = Object.freeze(["none", "models"] as const);
export type AnalyticsV2CatalogDelta = (typeof ANALYTICS_V2_CATALOG_DELTAS)[number];
/** Kept as an alias of ANALYTICS_V2_CATALOG_DELTAS[0] (S-PRICE D-S5's one value). */
export const ANALYTICS_V2_CATALOG_DELTA_NONE = ANALYTICS_V2_CATALOG_DELTAS[0];

export type AnalyticsV2PriceIdentityErrorCode = "ANALYTICS_V2_PRICE_IDENTITY_MISMATCH";

/**
 * A refused price identity. Shaped like AnalyticsV2StoreError (code, field,
 * sqlState) so the store passes it through with its closed, content-free code.
 */
export class AnalyticsV2PriceIdentityError extends Error {
  readonly code: AnalyticsV2PriceIdentityErrorCode;
  readonly field: string | undefined;
  readonly sqlState: string | undefined = undefined;

  constructor(code: AnalyticsV2PriceIdentityErrorCode, field?: string) {
    super(code);
    this.name = "AnalyticsV2PriceIdentityError";
    this.code = code;
    this.field = field;
  }
}

const fail = (field: string): never => {
  throw new AnalyticsV2PriceIdentityError("ANALYTICS_V2_PRICE_IDENTITY_MISMATCH", field);
};

const SHA256 = /^[0-9a-f]{64}$/u;
/** analytics_v2_manifest_prices.registry_version (migration 0079's CHECK). */
const REGISTRY_VERSION = /^[A-Za-z0-9._:-]{1,128}$/u;
/** A pricing method version token (kernel.ts). */
const PRICING_METHOD_VERSION = /^[A-Za-z0-9._:-]{1,64}$/u;
/**
 * The day the daily-values declaration is read for. Any valid day: the
 * registry and pricing method a bundle's daily values carry are constants of
 * the bundle, not of the day.
 */
const DECLARATION_DAY = "2026-01-01";

export interface AnalyticsV2ProcessPriceRegistry {
  /** sha256(JSON.stringify(APP_OFFICIAL_PRICE_CARDS)), recomputed from the bound card bytes. */
  readonly registrySha256: string;
  /** APP_PRICE_REGISTRY_MANIFEST.version (S-BIND binds compat.registryVersion). */
  readonly registryVersion: string;
  /** createV11DailyProjectionValues(day).pricingMethodVersion. */
  readonly pricingMethodVersion: string;
}

/** One price identity (see the module comment). */
export interface AnalyticsV2PriceIdentity {
  readonly kernelId: number;
  readonly manifestVersion: number;
  /** null iff manifestVersion === 1. */
  readonly manifestDigest: string | null;
  readonly registrySha256: string;
  readonly registryVersion: string;
}

/**
 * The registry identity of `cards` (pure core of
 * analyticsV2ProcessPriceRegistry, exported for specs). Recomputes
 * sha256(JSON.stringify(cards)) and refuses
 * ANALYTICS_V2_PRICE_IDENTITY_MISMATCH unless it equals both the declared
 * registry manifest's sha256 and `declaredSha256` (the registry the daily
 * values declare), the manifest's version is a well-formed registry version
 * and `pricingMethodVersion` a well-formed method version. A registry version
 * cannot be recomputed from the cards: it is carried, and the store binds it
 * to the stored manifest's compat registryVersion in SQL.
 */
export async function analyticsV2RegistryIdentityOf(cards: readonly unknown[],
  manifest: { readonly sha256: unknown; readonly version: unknown }, declaredSha256: unknown,
  pricingMethodVersion: unknown): Promise<AnalyticsV2ProcessPriceRegistry> {
  if (!Array.isArray(cards) || cards.length === 0) fail("cards");
  if (manifest === null || typeof manifest !== "object") fail("registryManifest");
  let text: string;
  try {
    text = JSON.stringify(cards);
  } catch {
    return fail("cards");
  }
  const registrySha256 = await sha256Hex(text);
  if (typeof manifest.sha256 !== "string" || !SHA256.test(manifest.sha256) || manifest.sha256 !== registrySha256) {
    fail("registrySha256");
  }
  if (declaredSha256 !== registrySha256) fail("declaredRegistrySha256");
  if (typeof manifest.version !== "string" || !REGISTRY_VERSION.test(manifest.version)) fail("registryVersion");
  if (typeof pricingMethodVersion !== "string" || !PRICING_METHOD_VERSION.test(pricingMethodVersion)) {
    fail("pricingMethodVersion");
  }
  return Object.freeze({ registrySha256, registryVersion: manifest.version as string,
    pricingMethodVersion: pricingMethodVersion as string });
}

let processRegistry: Promise<AnalyticsV2ProcessPriceRegistry> | null = null;

/**
 * What this process prices with (the vendored modules, or S-BIND's
 * substitutes), computed once. Refuses ANALYTICS_V2_PRICE_IDENTITY_MISMATCH
 * unless the SHA recomputed from APP_OFFICIAL_PRICE_CARDS equals both
 * APP_PRICE_REGISTRY_MANIFEST.sha256 and the registry the kernel's daily
 * values declare (createV11DailyProjectionValues(day).registrySha256).
 */
export function analyticsV2ProcessPriceRegistry(): Promise<AnalyticsV2ProcessPriceRegistry> {
  processRegistry ??= (async () => {
    const declared = createV11DailyProjectionValues(DECLARATION_DAY);
    return analyticsV2RegistryIdentityOf(APP_OFFICIAL_PRICE_CARDS as readonly unknown[], APP_PRICE_REGISTRY_MANIFEST,
      declared.registrySha256, declared.pricingMethodVersion);
  })();
  return processRegistry;
}

/** The model catalog one price identity bound (S-DELTA §6.4; analytics_v2_price_identity_catalogs). */
export interface AnalyticsV2CatalogIdentityFacts {
  readonly catalogVersion: string;
  /** catalog-core.ts analyticsV2CatalogCoreSha256 of the version and the six-field models. */
  readonly catalogCoreSha256: string;
  /** "none" iff the core is the kernel's compiled core. */
  readonly catalogDelta: AnalyticsV2CatalogDelta;
  readonly derivationVersion: typeof ANALYTICS_V2_PROVIDER_DERIVATION_VERSION;
}

/**
 * The catalog identity of `catalog` against the compiled core (pure core of
 * analyticsV2ProcessCatalogIdentity, exported for specs). Refuses
 * ANALYTICS_V2_PRICE_IDENTITY_MISMATCH (field "catalog") when the core cannot
 * be computed, or when `compiledCoreSha256` is not a digest.
 */
export async function analyticsV2CatalogIdentityOf(catalog: {
  readonly version: unknown; readonly models: readonly AnalyticsV2CatalogCoreModel[];
}, compiledCoreSha256: string): Promise<AnalyticsV2CatalogIdentityFacts> {
  if (typeof compiledCoreSha256 !== "string" || !SHA256.test(compiledCoreSha256)) fail("catalog");
  let catalogCoreSha256: string;
  try {
    catalogCoreSha256 = await analyticsV2CatalogCoreSha256(catalog.version as string, catalog.models);
  } catch (error) {
    if (error instanceof AnalyticsV2CatalogCoreError) return fail("catalog");
    throw error;
  }
  return Object.freeze({ catalogVersion: catalog.version as string, catalogCoreSha256,
    catalogDelta: catalogCoreSha256 === compiledCoreSha256 ? ANALYTICS_V2_CATALOG_DELTAS[0] : ANALYTICS_V2_CATALOG_DELTAS[1],
    derivationVersion: ANALYTICS_V2_PROVIDER_DERIVATION_VERSION });
}

let compiledCatalog: Promise<AnalyticsV2CatalogIdentityFacts> | null = null;

/**
 * Kernel k's compiled model catalog: the (k, 1) identity's catalog row, and
 * the reference a manifest identity's delta is decided against. The compiled
 * reference shim's catalog, whatever this process bound; computed once.
 */
export function analyticsV2CompiledCatalogIdentity(): Promise<AnalyticsV2CatalogIdentityFacts> {
  compiledCatalog ??= (async () => {
    const compiled = { version: compiledModelCatalog.REVIEWED_MODEL_CATALOG_VERSION,
      models: compiledModelCatalog.REVIEWED_MODEL_CATALOG };
    let core: string;
    try {
      core = await analyticsV2CatalogCoreSha256(compiled.version, compiled.models);
    } catch (error) {
      if (error instanceof AnalyticsV2CatalogCoreError) return fail("catalog");
      throw error;
    }
    return analyticsV2CatalogIdentityOf(compiled, core);
  })();
  return compiledCatalog;
}

let processCatalog: Promise<AnalyticsV2CatalogIdentityFacts> | null = null;

/**
 * The model catalog this process prices and composes with (the bound one in
 * an analytics bundle, the compiled one otherwise; see the module comment),
 * computed once, after the bind: the store asks for it only when it proves or
 * writes. Its delta is "none" exactly when its core is the compiled core.
 */
export function analyticsV2ProcessCatalogIdentity(): Promise<AnalyticsV2CatalogIdentityFacts> {
  processCatalog ??= (async () => {
    const compiled = await analyticsV2CompiledCatalogIdentity();
    return analyticsV2CatalogIdentityOf({ version: REVIEWED_MODEL_CATALOG_VERSION,
      models: REVIEWED_MODEL_CATALOG as readonly AnalyticsV2CatalogCoreModel[] }, compiled.catalogCoreSha256);
  })();
  return processCatalog;
}

let compiledKernelCards: Promise<AnalyticsV2KernelPriceCards> | null = null;

/**
 * Kernel k's compiled cards: the (k, 1) identity and the FK parent of every
 * (k, m) identity. The vendored APP_OFFICIAL_PRICE_CARDS of the compiled
 * reference shim, whatever catalog this process bound (S-PRICE row C,
 * A-BIND-6), computed once.
 */
export function analyticsV2CompiledKernelPriceCards(): Promise<AnalyticsV2KernelPriceCards> {
  compiledKernelCards ??= analyticsV2PriceCards(compiledPriceRegistry.APP_OFFICIAL_PRICE_CARDS as readonly unknown[]);
  return compiledKernelCards;
}
