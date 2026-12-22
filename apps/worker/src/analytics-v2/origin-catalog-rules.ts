/**
 * The origin's pure catalog rules (S-ORIGIN): which names may appear
 * in public JSON, which catalog a preview may be validated against, and
 * whether a manifest is servable by this origin at all.
 *
 * NO IMPORTS. The Node-run operator tool (scripts/catalog-manifest.mjs
 * `public-names`) and the catalog binding pre-flight load this module before
 * any manifest is bound, so it must reach nothing: no workspace package, no
 * vendored kernel, no other source file.
 *
 * Public names (owner decision round 5; the catalog-vocabulary decision of
 * 2026-10-02): model and provider names are stored and counted, but a name
 * reaches public JSON only once a catalog names it. The two sentinels a
 * client sends for a model or provider it cannot name are always public.
 */

/** Always public in both dimensions: the wire's own words for "not named". */
export const ORIGIN_PUBLIC_NAME_SENTINELS = Object.freeze(["unknown", "unrecognized"] as const);

/**
 * The catalog of the compiled preview validators. A test ties it to
 * ADMIN_MODEL_HISTORY_CATALOG_VERSION and CURRENT_PUBLIC_MODEL_METADATA_CATALOG_VERSION.
 */
export const ORIGIN_COMPILED_CATALOG_VERSION = "reviewed-model-catalog-2026-12-11.1" as const;

/**
 * Per-catalog validation checks the stored preview against its verified
 * roster. The compiled-only mode remains available for the earlier contract.
 */
export const ORIGIN_PREVIEW_VALIDATION: "compiled_equivalent_only" | "per_catalog" = "per_catalog";

export interface OriginPublicNameLists {
  /** Sorted (UTF-16 code unit order), unique. */
  readonly models: readonly string[];
  /** Sorted (UTF-16 code unit order), unique. */
  readonly providers: readonly string[];
}

function sortedUnique(values: Iterable<string>): readonly string[] {
  return Object.freeze([...new Set(values)].sort());
}

function nameOf(value: unknown): string {
  if (typeof value !== "string" || value.length === 0) throw new TypeError("ORIGIN_PUBLIC_NAME_INVALID");
  return value;
}

/**
 * The public name lists of one catalog: models = every model id plus the
 * sentinels; providers = every provider id, every model's provider and the
 * sentinels. Throws TypeError on a name that is not a non-empty string.
 */
export function originPublicNameLists(input: {
  readonly models: readonly { readonly id: string; readonly provider: string }[];
  readonly providerIds: readonly string[];
}): OriginPublicNameLists {
  if (input === null || typeof input !== "object" || !Array.isArray(input.models) || !Array.isArray(input.providerIds)) {
    throw new TypeError("ORIGIN_PUBLIC_NAME_INVALID");
  }
  const models: string[] = [...ORIGIN_PUBLIC_NAME_SENTINELS];
  const providers: string[] = [...ORIGIN_PUBLIC_NAME_SENTINELS];
  for (const model of input.models) {
    if (model === null || typeof model !== "object") throw new TypeError("ORIGIN_PUBLIC_NAME_INVALID");
    models.push(nameOf(model.id));
    providers.push(nameOf(model.provider));
  }
  for (const provider of input.providerIds) providers.push(nameOf(provider));
  return Object.freeze({ models: sortedUnique(models), providers: sortedUnique(providers) });
}

/**
 * True iff `cell` is a plain object whose own string `provider` is a public
 * provider and whose own string `modelId` is a public model.
 */
export function originCellIsPublic(cell: unknown, names: {
  readonly models: ReadonlySet<string>;
  readonly providers: ReadonlySet<string>;
}): boolean {
  if (cell === null || typeof cell !== "object" || Array.isArray(cell)) return false;
  const record = cell as Record<string, unknown>;
  return Object.hasOwn(record, "provider") && Object.hasOwn(record, "modelId")
    && typeof record.provider === "string" && typeof record.modelId === "string"
    && names.providers.has(record.provider) && names.models.has(record.modelId);
}

export type OriginServability =
  | { readonly ok: true }
  | { readonly ok: false; readonly code: "ORIGIN_CATALOG_DISPLAY_MISSING" | "ORIGIN_PREVIEW_VALIDATOR_UNAVAILABLE" };

/**
 * A pin-time convenience for the binding pre-flight: a manifest without a
 * public roster (a version-1 schema) cannot name the v1.5 or v1.4
 * breakdowns. The serve-time checks (origin-catalog.ts) stay authoritative.
 */
export function originCatalogServable(input: {
  readonly rosterPresent: boolean;
  readonly catalogVersion: string;
}): OriginServability {
  if (input?.rosterPresent !== true) return Object.freeze({ ok: false, code: "ORIGIN_CATALOG_DISPLAY_MISSING" });
  if (ORIGIN_PREVIEW_VALIDATION === "compiled_equivalent_only"
      && input.catalogVersion !== ORIGIN_COMPILED_CATALOG_VERSION) {
    return Object.freeze({ ok: false, code: "ORIGIN_PREVIEW_VALIDATOR_UNAVAILABLE" });
  }
  return Object.freeze({ ok: true });
}
