/**
 * The origin's view of the pinned catalog (S-ORIGIN Phase A): the spend
 * identity a published day must carry to be served as current, the public
 * roster the v1.5 and v1.4 breakdowns name, the names public JSON may carry,
 * and which stored previews may be served under the pin.
 *
 * ORIGIN ONLY. This module runs only in the origin process (the public
 * community-daily route and its catalog binding). No analytics kernel module
 * and no job entry imports it, and it reads nothing from the catalog store:
 * its selection type is structural, filled by the binding.
 *
 * Invariants (decision record 2026-10-11 origin catalog binding):
 * - the origin never computes an amount. It serves or withholds stored
 *   amounts, and swaps only the two spend identity stamps, and only through a
 *   completed equivalence proof under the snapshot's own identity (O2);
 * - spend is current only when its own `registrySha256` is the pinned
 *   catalog's registry and every other vendored clause passes (O1). The row's
 *   manifest stamp plays no part in spend;
 * - a stored preview is served only under the stamp it was computed with, or
 *   as a stamp-1 preview under a pinned catalog that is compiled-equivalent
 *   (O3);
 * - a name reaches public JSON only when the compiled catalog or the pinned
 *   manifest names it, or it is a sentinel (O4);
 * - a stored spend equivalence is served only for the catalog core of the
 *   snapshot's catalog (S-DELTA D-Δ8): the compiled catalog's, or the pinned
 *   manifest's compat.catalogVersion and six-field models (catalog-core.ts),
 *   which equals the analytics process core under the matching binding.
 */
import { REVIEWED_MODEL_CATALOG, REVIEWED_MODEL_CATALOG_VERSION } from "@app-usagemonitor/telemetry-contract";
import { createV11DailyProjectionValues, isCurrentCommunityDailySpend } from "../../vendor/analytics-d43c8f92/entry";
import { ADMIN_COMMUNITY_ALLOWANCE_MODEL_CONFIG, type BoundAllowanceCatalog } from "../admin-community-allowance";
import { CATALOG_COMPILED_PROVIDERS, catalogPublicRoster, type CatalogManifest } from "../catalog-manifest";
import { analyticsV2CatalogCoreSha256, type AnalyticsV2CatalogCoreModel } from "./catalog-core";
import { isPublicModelMetadataBlock, type PublicModelMetadataEntry } from "./public-allowance-breakdowns-v13";
import { compiledCurrentPublicModelMetadataOrNull } from "./public-model-metadata-current";
import {
  ORIGIN_COMPILED_CATALOG_VERSION,
  ORIGIN_PREVIEW_VALIDATION,
  originPublicNameLists,
} from "./origin-catalog-rules";

const SHA256_PATTERN = /^[0-9a-f]{64}$/u;
const CODEX_PROVIDER = "openai_codex";

export interface SpendIdentity {
  readonly registrySha256: string;
  readonly pricingMethodVersion: string;
}

/** Public identity of a verified catalog. Amounts remain in the published day. */
export interface OriginCatalogPricing extends SpendIdentity {
  readonly manifestVersion: number;
  readonly manifestDigest: string;
  readonly publishedAt: string;
  readonly catalogVersion: string;
}

export function originCatalogPricing(selection: OriginManifestSelection): OriginCatalogPricing {
  return Object.freeze({
    manifestVersion: selection.manifestVersion,
    manifestDigest: selection.manifestDigest,
    publishedAt: selection.manifest.publishedAt,
    catalogVersion: selection.manifest.compat.catalogVersion,
    registrySha256: selection.registrySha256,
    pricingMethodVersion: COMPILED_SPEND_IDENTITY.pricingMethodVersion,
  });
}

const COMPILED_DAY_VALUES = createV11DailyProjectionValues("2026-01-01");

/** The identity the vendored kernels stamp: the compiled registry and the compiled pricer's method. */
export const COMPILED_SPEND_IDENTITY: SpendIdentity = Object.freeze({
  registrySha256: COMPILED_DAY_VALUES.registrySha256,
  pricingMethodVersion: COMPILED_DAY_VALUES.pricingMethodVersion,
});

/** Closed; used in the snapshot and the transition log only, never in a response. */
export const ORIGIN_CATALOG_CODES = Object.freeze([
  "ORIGIN_CATALOG_NOT_READ",
  "ORIGIN_CATALOG_STORE_UNAVAILABLE",
  "ORIGIN_CATALOG_READ_FAILED",
  "CATALOG_STORE_TAMPERED",
  "CATALOG_STORE_KEY_UNTRUSTED",
  "CATALOG_PIN_NOT_ACTIVE",
  "CATALOG_STORE_ARGUMENT_INVALID",
  "CATALOG_STORE_VERSION_UNKNOWN",
  "CATALOG_STORE_SCHEMA_UNSUPPORTED",
] as const);
export type OriginCatalogCode = (typeof ORIGIN_CATALOG_CODES)[number];

export class OriginCatalogError extends Error {
  readonly code: OriginCatalogCode;

  constructor(code: OriginCatalogCode) {
    super(code);
    this.name = "OriginCatalogError";
    this.code = code;
  }
}

function readFailed(): never {
  throw new OriginCatalogError("ORIGIN_CATALOG_READ_FAILED");
}

/** The structural subset of a store selection of a verified manifest (version >= 2). */
export interface OriginManifestSelection {
  readonly manifestVersion: number;
  readonly manifestDigest: string;
  readonly registrySha256: string;
  readonly manifest: CatalogManifest;
}

export interface OriginPublicNames {
  readonly models: ReadonlySet<string>;
  readonly providers: ReadonlySet<string>;
}

const SEALED_NAME_SETS = new WeakSet<object>();

/** A Set that refuses every mutation once constructed, so a frozen snapshot is immutable all the way down. */
class SealedNameSet extends Set<string> {
  constructor(values: Iterable<string>) {
    super(values);
    SEALED_NAME_SETS.add(this);
    Object.freeze(this);
  }

  override add(value: string): this {
    if (SEALED_NAME_SETS.has(this)) throw new TypeError("ORIGIN_CATALOG_NAMES_SEALED");
    return super.add(value);
  }

  override delete(_value: string): boolean {
    throw new TypeError("ORIGIN_CATALOG_NAMES_SEALED");
  }

  override clear(): void {
    throw new TypeError("ORIGIN_CATALOG_NAMES_SEALED");
  }
}

function publicNamesOf(models: readonly { readonly id: string; readonly provider: string }[],
  providerIds: readonly string[]): OriginPublicNames {
  const lists = originPublicNameLists({ models, providerIds });
  return Object.freeze({ models: new SealedNameSet(lists.models), providers: new SealedNameSet(lists.providers) });
}

function compiledModels(): { id: string; provider: string }[] {
  return REVIEWED_MODEL_CATALOG.map((model) => ({ id: model.id, provider: model.provider }));
}

/** The compiled catalog's public names: the package catalog, the compiled providers and the sentinels. */
export const COMPILED_ORIGIN_PUBLIC_NAMES: OriginPublicNames = publicNamesOf(compiledModels(),
  CATALOG_COMPILED_PROVIDERS.map((provider) => provider.id));

/**
 * The catalog core digest (catalog-core.ts, S-DELTA §6.4) of one catalog's
 * version and six-field models, started when the catalog is read: the
 * snapshot is synchronous, the digest is not, and no model array is retained
 * (the promise holds only its result). It never rejects: inputs that make no
 * core give null, and the spend equivalence read then withholds.
 */
function catalogCoreSha256Of(catalogVersion: unknown,
  models: readonly AnalyticsV2CatalogCoreModel[]): Promise<string | null> {
  return analyticsV2CatalogCoreSha256(catalogVersion as string, models).catch(() => null);
}

/** The compiled catalog's core digest: the package catalog (byte-equal to the vendored kernels' compiled one). */
export const COMPILED_ORIGIN_CATALOG_CORE_SHA256: Promise<string | null> = catalogCoreSha256Of(
  REVIEWED_MODEL_CATALOG_VERSION, REVIEWED_MODEL_CATALOG);

export interface OriginCatalogView {
  /** >= 2 */
  readonly version: number;
  readonly digest: string;
  /** { the selection's registry, the compiled method } */
  readonly spendIdentity: SpendIdentity;
  readonly pricing: OriginCatalogPricing;
  /** The compiled preview validator's catalog inputs are this catalog's. */
  readonly compiledPreviewEquivalent: boolean;
  readonly allowanceCatalog: BoundAllowanceCatalog & {
    /** Priced primary identities eligible for a public fit, independently of chart order. */
    readonly tupleModelIds: readonly string[];
  };
  /** Compiled registry, compiled preview inputs and the compiled roster's bytes. */
  readonly compiledEquivalent: boolean;
  readonly roster: readonly PublicModelMetadataEntry[] | null;
  readonly rosterCode: "ORIGIN_CATALOG_DISPLAY_MISSING" | "ORIGIN_CATALOG_DISPLAY_INVALID" | null;
  /** compiled ∪ this manifest ∪ the sentinels */
  readonly publicNames: OriginPublicNames;
  /** This manifest's Codex model ids (the correction intake rule reads them). */
  readonly codexModelIds: ReadonlySet<string>;
  /** This manifest's catalog core digest (compat.catalogVersion and the six-field models); null when none. */
  readonly catalogCoreSha256: Promise<string | null>;
}

export type OriginCatalogStatus = "compiled" | "bound" | "compiled_fault";

export interface OriginCatalogPin {
  readonly mode: string;
  readonly version: number | null;
}

export interface OriginCatalogSnapshot {
  readonly status: OriginCatalogStatus;
  /** null unless compiled_fault, or stale (the last transient code). */
  readonly code: OriginCatalogCode | null;
  readonly pin: OriginCatalogPin | null;
  /** Null for the implicit compiled pin and static snapshots. */
  readonly pinEventNo: number | null;
  /** current.version when bound, else 1. */
  readonly effectiveVersion: number;
  /** Non-null iff bound. */
  readonly current: OriginCatalogView | null;
  readonly spendIdentity: SpendIdentity;
  /**
   * The catalog core a spend equivalence must name to be served (S-DELTA
   * D-Δ8): the compiled one unless bound; null when the catalog makes none.
   */
  readonly catalogCoreSha256: Promise<string | null>;
  readonly publicNames: OriginPublicNames;
  readonly stale: boolean;
  readonly staleSinceMs: number | null;
  /** The start of the read that produced it; null for the static snapshot and every fault. */
  readonly readStartedAtMs: number | null;
}

/** The snapshot of an origin with no catalog binding: today's compiled behaviour, exactly. */
export const COMPILED_ORIGIN_CATALOG_SNAPSHOT: OriginCatalogSnapshot = Object.freeze({
  status: "compiled",
  code: null,
  pin: null,
  pinEventNo: null,
  effectiveVersion: 1,
  current: null,
  spendIdentity: COMPILED_SPEND_IDENTITY,
  catalogCoreSha256: COMPILED_ORIGIN_CATALOG_CORE_SHA256,
  publicNames: COMPILED_ORIGIN_PUBLIC_NAMES,
  stale: false,
  staleSinceMs: null,
  readStartedAtMs: null,
});

export function sameSpendIdentity(left: SpendIdentity, right: SpendIdentity): boolean {
  return left !== null && typeof left === "object" && right !== null && typeof right === "object"
    && typeof left.registrySha256 === "string" && typeof left.pricingMethodVersion === "string"
    && left.registrySha256 === right.registrySha256 && left.pricingMethodVersion === right.pricingMethodVersion;
}

/** The compiled preview validator's catalog inputs (admin-community-allowance.ts), in its key order. */
function previewModelConfigJson(models: readonly {
  modelId: string; label: string; allowanceTrack: string; pricingStatus: string;
}[]): string {
  return JSON.stringify(models.map(({ modelId, label, allowanceTrack, pricingStatus }) =>
    ({ modelId, label, allowanceTrack, pricingStatus })));
}

/**
 * Whether `roster` is byte-equal to the compiled current roster. Drift in the
 * compiled roster makes the catalog not compiled-equivalent (a stamp-1
 * preview is then withheld under it); it never fails the read.
 */
function equalsCompiledCurrentRoster(roster: readonly PublicModelMetadataEntry[]): boolean {
  const compiled = compiledCurrentPublicModelMetadataOrNull();
  return compiled !== null && JSON.stringify(roster) === JSON.stringify(compiled);
}

/**
 * The view of one verified manifest of version >= 2. Throws
 * OriginCatalogError ORIGIN_CATALOG_READ_FAILED when the selection disagrees
 * with its manifest or the manifest cannot be read as a catalog. The
 * manifest object is not retained.
 */
export function deriveOriginCatalogView(selection: OriginManifestSelection): OriginCatalogView {
  try {
    const manifest = selection?.manifest;
    if (selection === null || typeof selection !== "object" || manifest === null || typeof manifest !== "object"
        || !Number.isSafeInteger(selection.manifestVersion) || selection.manifestVersion < 2
        || manifest.version !== selection.manifestVersion
        || typeof selection.manifestDigest !== "string" || !SHA256_PATTERN.test(selection.manifestDigest)
        || typeof selection.registrySha256 !== "string" || !SHA256_PATTERN.test(selection.registrySha256)
        || manifest.compat?.registrySha256 !== selection.registrySha256
        || !Array.isArray(manifest.models) || !Array.isArray(manifest.providers)) {
      return readFailed();
    }
    const rosterValue = catalogPublicRoster(manifest);
    let roster: readonly PublicModelMetadataEntry[] | null = null;
    let rosterCode: OriginCatalogView["rosterCode"] = null;
    if (rosterValue === null) rosterCode = "ORIGIN_CATALOG_DISPLAY_MISSING";
    else if (!isPublicModelMetadataBlock(rosterValue)) rosterCode = "ORIGIN_CATALOG_DISPLAY_INVALID";
    else roster = rosterValue;
    // Keep historic, priced primary tuples even if the comparison does
    // not chart them. New and formerly unpriced identities require an
    // explicit public pin before the reader can interpret their fits.
    const tupleIds = new Set<string>(ADMIN_COMMUNITY_ALLOWANCE_MODEL_CONFIG
      .filter(({ allowanceTrack, pricingStatus }) => allowanceTrack === "primary" && pricingStatus !== "unpriced")
      .map(({ modelId }) => modelId));
    for (const { id } of roster ?? []) tupleIds.add(id);
    const codexModels = manifest.models.filter((model) => model.provider === CODEX_PROVIDER);
    const compiledPreviewEquivalent = manifest.compat.catalogVersion === ORIGIN_COMPILED_CATALOG_VERSION
      && previewModelConfigJson(codexModels.map((model) => ({ modelId: model.id, label: model.label,
        allowanceTrack: model.allowanceTrack, pricingStatus: model.pricingStatus })))
        === previewModelConfigJson(ADMIN_COMMUNITY_ALLOWANCE_MODEL_CONFIG);
    const spendIdentity: SpendIdentity = Object.freeze({
      registrySha256: selection.registrySha256,
      pricingMethodVersion: COMPILED_SPEND_IDENTITY.pricingMethodVersion,
    });
    const compiledEquivalent = sameSpendIdentity(spendIdentity, COMPILED_SPEND_IDENTITY)
      && compiledPreviewEquivalent && roster !== null && equalsCompiledCurrentRoster(roster);
    const publicNames = publicNamesOf(
      [...compiledModels(), ...manifest.models.map((model) => ({ id: model.id, provider: model.provider }))],
      [...CATALOG_COMPILED_PROVIDERS.map((provider) => provider.id), ...manifest.providers.map((provider) => provider.id)],
    );
    return Object.freeze({
      version: selection.manifestVersion,
      digest: selection.manifestDigest,
      spendIdentity,
      pricing: originCatalogPricing(selection),
      compiledPreviewEquivalent,
      allowanceCatalog: Object.freeze({ version: manifest.compat.catalogVersion,
        tupleModelIds: Object.freeze(codexModels.filter((model) => tupleIds.has(model.id) && model.allowanceTrack === "primary"
          && model.hidden === false && (model.pricingStatus === "published" || model.pricingStatus === "assumed_alias"))
          .map((model) => model.id)),
        models: Object.freeze(codexModels.map((model) => Object.freeze({ modelId: model.id, label: model.label,
          allowanceTrack: model.allowanceTrack, pricingStatus: model.pricingStatus }))) }),
      compiledEquivalent,
      roster,
      rosterCode,
      publicNames,
      codexModelIds: new SealedNameSet(codexModels.map((model) => model.id)),
      catalogCoreSha256: catalogCoreSha256Of(manifest.compat.catalogVersion,
        manifest.models as readonly AnalyticsV2CatalogCoreModel[]),
    });
  } catch (error) {
    if (error instanceof OriginCatalogError) throw error;
    return readFailed();
  }
}

function validPin(pin: unknown): OriginCatalogPin | null {
  if (pin === null || pin === undefined) return null;
  const record = pin as Record<string, unknown>;
  if (typeof pin !== "object" || typeof record.mode !== "string"
      || !(record.version === null || (Number.isSafeInteger(record.version) && (record.version as number) >= 1))) {
    return readFailed();
  }
  return Object.freeze({ mode: record.mode, version: record.version as number | null });
}

/**
 * The snapshot of one successful read: compiled when the selection is null
 * (the store resolved the compiled catalog), bound to the derived view
 * otherwise. Throws OriginCatalogError ORIGIN_CATALOG_READ_FAILED when the
 * identity and the selection disagree.
 */
export function originCatalogSnapshot(input: {
  readonly identity: { readonly pin: OriginCatalogPin | null; readonly manifestVersion: number; readonly pinEventNo?: number | null };
  readonly selection: OriginManifestSelection | null;
  readonly readStartedAtMs: number;
}): OriginCatalogSnapshot {
  if (input === null || typeof input !== "object") return readFailed();
  const { identity, selection, readStartedAtMs } = input;
  if (identity === null || typeof identity !== "object" || !Number.isSafeInteger(readStartedAtMs)
      || readStartedAtMs < 0) {
    return readFailed();
  }
  const pin = validPin(identity.pin);
  const pinEventNo = identity.pinEventNo ?? null;
  if (pinEventNo !== null && (!Number.isSafeInteger(pinEventNo) || pinEventNo < 1)) return readFailed();
  if (selection === null) {
    if (identity.manifestVersion !== 1) return readFailed();
    return Object.freeze({ ...COMPILED_ORIGIN_CATALOG_SNAPSHOT, pin, pinEventNo, readStartedAtMs });
  }
  if (identity.manifestVersion !== selection?.manifestVersion) return readFailed();
  const current = deriveOriginCatalogView(selection);
  return Object.freeze({
    status: "bound",
    code: null,
    pin,
    pinEventNo,
    effectiveVersion: current.version,
    current,
    spendIdentity: current.spendIdentity,
    catalogCoreSha256: current.catalogCoreSha256,
    publicNames: current.publicNames,
    stale: false,
    staleSinceMs: null,
    readStartedAtMs,
  });
}

/** compiled_fault: compiled spend identity and names, stamps >= 2 withheld, every answer no-store. */
export function compiledFaultSnapshot(code: OriginCatalogCode, pin: OriginCatalogPin | null): OriginCatalogSnapshot {
  if (!ORIGIN_CATALOG_CODES.includes(code)) throw new TypeError("ORIGIN_CATALOG_CODE_INVALID");
  let safePin: OriginCatalogPin | null = null;
  try { safePin = validPin(pin); } catch { safePin = null; }
  return Object.freeze({ ...COMPILED_ORIGIN_CATALOG_SNAPSHOT, status: "compiled_fault", code, pin: safePin });
}

/**
 * Whether a stored `apiEquivalentSpend` is current under `identity`. With the
 * compiled identity this is exactly the vendored check. Under any other
 * identity the value's OWN `registrySha256` must equal the identity's, the
 * method must be the compiled pricer's, and every other vendored clause must
 * pass unchanged (the registry key is swapped for the check only; key count
 * and order are preserved).
 */
export function isCurrentSpendFor(value: unknown, identity: SpendIdentity): value is Readonly<Record<string, unknown>> {
  if (identity === null || typeof identity !== "object" || typeof identity.registrySha256 !== "string"
      || typeof identity.pricingMethodVersion !== "string") return false;
  if (sameSpendIdentity(identity, COMPILED_SPEND_IDENTITY)) return isCurrentCommunityDailySpend(value);
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const spend = value as Record<string, unknown>;
  if (!Object.hasOwn(spend, "registrySha256") || spend.registrySha256 !== identity.registrySha256
      || identity.pricingMethodVersion !== COMPILED_SPEND_IDENTITY.pricingMethodVersion) return false;
  return isCurrentCommunityDailySpend({ ...spend, registrySha256: COMPILED_SPEND_IDENTITY.registrySha256 });
}

export type OriginPreviewAdmission =
  /** `roster` undefined means the compiled roster (buildCurrentPublicModelMetadata, built only for a v1.4 or v1.5 graph). */
  | { readonly ok: true; readonly roster: readonly PublicModelMetadataEntry[] | undefined; readonly catalog?: OriginCatalogView["allowanceCatalog"] }
  | { readonly ok: false; readonly code: "ORIGIN_PREVIEW_STAMP_UNSERVED" | "ORIGIN_PREVIEW_VALIDATOR_UNAVAILABLE"
      | "ORIGIN_CATALOG_DISPLAY_MISSING" | "ORIGIN_CATALOG_DISPLAY_INVALID" };

const COMPILED_ROSTER_ADMISSION: OriginPreviewAdmission = Object.freeze({ ok: true, roster: undefined });
const STAMP_UNSERVED: OriginPreviewAdmission = Object.freeze({ ok: false, code: "ORIGIN_PREVIEW_STAMP_UNSERVED" });

/**
 * Whether a stored preview stamped `previewStamp` (S) may be served under the
 * snapshot (E = effectiveVersion), and with which roster:
 * - compiled_fault: S = 1 with the compiled roster, nothing else;
 * - S = E = 1: the compiled roster;
 * - S = E >= 2: the pinned roster, withheld when the manifest has none or (in
 *   Phase A) its catalog is not the compiled validator's;
 * - S = 1 under a compiled-equivalent E >= 2: the compiled roster (byte-equal);
 * - anything else (S > E: a rollback or an unseen pin; S < E): withheld.
 */
export function previewAdmission(snapshot: OriginCatalogSnapshot, previewStamp: number): OriginPreviewAdmission {
  if (!Number.isSafeInteger(previewStamp) || previewStamp < 1) return STAMP_UNSERVED;
  if (snapshot.status === "compiled_fault") return previewStamp === 1 ? COMPILED_ROSTER_ADMISSION : STAMP_UNSERVED;
  const effective = snapshot.effectiveVersion;
  if (previewStamp === effective) {
    if (effective === 1) return COMPILED_ROSTER_ADMISSION;
    const current = snapshot.current;
    if (current === null) return STAMP_UNSERVED;
    if (current.roster === null) {
      return Object.freeze({ ok: false, code: current.rosterCode ?? "ORIGIN_CATALOG_DISPLAY_MISSING" });
    }
    if (ORIGIN_PREVIEW_VALIDATION === "compiled_equivalent_only" && !current.compiledPreviewEquivalent) {
      return Object.freeze({ ok: false, code: "ORIGIN_PREVIEW_VALIDATOR_UNAVAILABLE" });
    }
    return Object.freeze({ ok: true, roster: current.roster, catalog: current.allowanceCatalog });
  }
  if (previewStamp === 1 && effective >= 2 && snapshot.current?.compiledEquivalent === true) {
    return COMPILED_ROSTER_ADMISSION;
  }
  return STAMP_UNSERVED;
}

/** Degraded states are never cached by an edge. */
export function originServedNoStore(snapshot: OriginCatalogSnapshot): boolean {
  return snapshot.status === "compiled_fault" || snapshot.stale === true;
}

/**
 * A stamp newer than the snapshot's, written at or after the snapshot's read
 * started: a writer saw a pin this origin has not read yet. The static
 * snapshot and every fault never raise it (readStartedAtMs is null).
 */
export function originUnseenStamp(snapshot: OriginCatalogSnapshot, stamp: number, writtenAtMs: number | null): boolean {
  return Number.isSafeInteger(stamp) && stamp > snapshot.effectiveVersion
    && snapshot.readStartedAtMs !== null && typeof writtenAtMs === "number" && Number.isFinite(writtenAtMs)
    && writtenAtMs >= snapshot.readStartedAtMs;
}
