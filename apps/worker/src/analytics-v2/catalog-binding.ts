/**
 * Bind one verified catalog before analytics modules evaluate. A bundle latches
 * the compiled catalog on first use or binds a verified payload once. The
 * worker transfer repeats all checks and proves the same identity.
 *
 * The shared contract validates immutable compiled history and supported
 * replacements. The binder also reproduces the active registry, validates the
 * kernel data and checks subscription-speed module evaluation before binding.
 * No network or database access occurs here.
 */
import { canonicalJson } from "../canonical-json";
import { sha256Hex } from "../crypto";
import { assertCatalogRuntimeCompatibility } from "@app-usagemonitor/telemetry-contract/catalog-manifest";
import {
  ANALYTICS_V2_CATALOG_PROJECTION_METHOD,
  AnalyticsV2CatalogProjectionRefusal,
  analyticsV2CatalogProjectionOfPayload,
  type AnalyticsV2CatalogProjection,
} from "./catalog-binding-projection";
import {
  assertReviewedModelCatalogCompleteness,
  compiledModelCatalog,
  compiledPriceRegistry,
} from "./catalog-compiled-reference.js";
import {
  analyticsV2CatalogSpeedRatios,
} from "./catalog-delta-rules";

export {
  ANALYTICS_V2_CATALOG_PROJECTION_METHOD,
  ANALYTICS_V2_CATALOG_PROJECTION_SCHEMA,
  type AnalyticsV2CatalogProjection,
} from "./catalog-binding-projection";
export const ANALYTICS_V2_CATALOG_BINDING_VERSION = "analytics-v2-catalog-binding-v2" as const;
export const ANALYTICS_V2_CATALOG_TRANSFER_SCHEMA = "analytics-v2-catalog-transfer-v2" as const;
/**
 * Which differences from the compiled catalog a binding may carry (S-DELTA
 * D-Δ1): both kinds, each under the closed restrictions of
 * catalog-delta-rules.ts. Each flip is a new kernel.
 */
export const ANALYTICS_V2_CATALOG_DELTA_ADMITTED: Readonly<{ registry: boolean; catalog: boolean }> =
  Object.freeze({ registry: true, catalog: true });
/** Tied at build time to the vendored subscription-speed.js FAST_MODE_ASSUMED_MULTIPLIER literal. */
export const ANALYTICS_V2_CATALOG_ASSERTED_FAST_MODE_MULTIPLIER = 2;
/** Bundle-time test admission (§5.8): production bundles define it as the literal null. */
declare const __ANALYTICS_V2_CATALOG_TEST_ADMIT__: { registry: boolean; catalog: boolean } | null | undefined;

/** Every code an AnalyticsV2CatalogError carries (the binder's and the plumbing request's). */
export const ANALYTICS_V2_CATALOG_ERROR_CODES = Object.freeze([
  "ANALYTICS_V2_CATALOG_BINDING_UNAVAILABLE",
  "ANALYTICS_V2_CATALOG_MANIFEST_INVALID",
  "ANALYTICS_V2_CATALOG_MANIFEST_UNSUPPORTED",
  "ANALYTICS_V2_CATALOG_LOGIC_UNSUPPORTED",
  "ANALYTICS_V2_CATALOG_BASELINE_NOT_CARRIED",
  "ANALYTICS_V2_CATALOG_KERNEL_REFUSED",
  "ANALYTICS_V2_CATALOG_DELTA_UNSUPPORTED",
  "ANALYTICS_V2_CATALOG_BIND_STATE",
  "ANALYTICS_V2_CATALOG_TRANSFER_INVALID",
  "ANALYTICS_V2_CATALOG_WORKER_MISMATCH",
  "ANALYTICS_V2_CATALOG_TEST_KEYS_FORBIDDEN",
] as const);
export type AnalyticsV2CatalogErrorCode = (typeof ANALYTICS_V2_CATALOG_ERROR_CODES)[number];
/** A detail is a closed structural token (a section, a delta kind, a state), never a value. */
const DETAIL_TOKEN = /^[A-Za-z][A-Za-z0-9-]{0,31}$/u;

export class AnalyticsV2CatalogError extends Error {
  readonly code: AnalyticsV2CatalogErrorCode;
  readonly detail: readonly string[];

  constructor(code: AnalyticsV2CatalogErrorCode, detail: readonly string[] = []) {
    if (!(ANALYTICS_V2_CATALOG_ERROR_CODES as readonly string[]).includes(code)
        || !Array.isArray(detail) || detail.some((token) => typeof token !== "string" || !DETAIL_TOKEN.test(token))) {
      throw new TypeError("ANALYTICS_V2_CATALOG_ERROR_INVALID");
    }
    super(code);
    this.name = "AnalyticsV2CatalogError";
    this.code = code;
    this.detail = Object.freeze([...detail]);
  }
}

function refuse(code: AnalyticsV2CatalogErrorCode, detail: readonly string[] = []): never {
  throw new AnalyticsV2CatalogError(code, detail);
}

export type AnalyticsV2CatalogMode = "compiled" | "manifest";
export type AnalyticsV2CatalogDeltaKind = "registry" | "catalog";
export type AnalyticsV2CatalogSubstitute = "price-registry" | "model-catalog";
/** The vendored price-registry.js export set (15 names); a substitute exports exactly these. */
export type AnalyticsV2CatalogPriceRegistryExports = typeof compiledPriceRegistry;
/** The vendored model-catalog.js export set (7 names); a substitute exports exactly these. */
export type AnalyticsV2CatalogModelCatalogExports = typeof compiledModelCatalog;
type AnalyticsV2CatalogModelEntry = AnalyticsV2CatalogModelCatalogExports["REVIEWED_MODEL_CATALOG"][number];
type AnalyticsV2CatalogPriceCard = AnalyticsV2CatalogPriceRegistryExports["APP_OFFICIAL_PRICE_CARDS"][number];

/** The names catalog-bound-price-registry.ts exports, in the vendored module's declaration order. */
export const ANALYTICS_V2_CATALOG_PRICE_REGISTRY_EXPORTS = Object.freeze([
  "APP_PRICE_REGISTRY_OBSERVED_AT",
  "OPENAI_PRICE_EVIDENCE_START_DATE",
  "APP_PRICE_REGISTRY_VERSION",
  "OFFICIAL_PRICE_SOURCE_URLS",
  "OPENAI_LONG_CONTEXT_SOURCE_URLS",
  "OPENAI_CODEX_MODEL_SOURCE_URLS",
  "NORMALIZED_PRICE_EVIDENCE_ROWS",
  "OPENAI_OFFICIAL_PRICE_CARDS",
  "ANTHROPIC_OFFICIAL_PRICE_CARDS",
  "PROVIDER_TOOL_PRICE_CARDS",
  "APP_OFFICIAL_PRICE_CARDS",
  "APP_PRICE_REGISTRY_SHA256",
  "APP_PRICE_REGISTRY_MANIFEST",
  "validateOfficialPriceRegistry",
  "priceCardEffectiveBoundary",
  "priceCardEffectiveRangesOverlap",
  "addOfficialPriceRegistry",
] as const satisfies readonly (keyof AnalyticsV2CatalogPriceRegistryExports)[]);
/** The names catalog-bound-model-catalog.ts exports, in the vendored module's declaration order. */
export const ANALYTICS_V2_CATALOG_MODEL_CATALOG_EXPORTS = Object.freeze([
  "REVIEWED_MODEL_CATALOG_VERSION",
  "REVIEWED_MODEL_CATALOG",
  "REVIEWED_CODEX_MODEL_IDS",
  "REVIEWED_CLAUDE_MODEL_IDS",
  "reviewedModelIdentity",
  "codexRequestReasoningEffort",
  "codexCacheReasoningConfiguration",
] as const satisfies readonly (keyof AnalyticsV2CatalogModelCatalogExports)[]);
/** Function exports delegate to compiled code and are never compared by the delta gate. */
const PRICE_REGISTRY_FUNCTIONS: ReadonlySet<string> = new Set(["validateOfficialPriceRegistry", "addOfficialPriceRegistry",
  "priceCardEffectiveBoundary", "priceCardEffectiveRangesOverlap"]);
const MODEL_CATALOG_FUNCTIONS: ReadonlySet<string> = new Set(["reviewedModelIdentity", "codexRequestReasoningEffort",
  "codexCacheReasoningConfiguration"]);
const SUBSTITUTES: readonly AnalyticsV2CatalogSubstitute[] = Object.freeze(["price-registry", "model-catalog"]);
const DELTA_KINDS: readonly AnalyticsV2CatalogDeltaKind[] = Object.freeze(["registry", "catalog"]);
const TOOL_CARD_KIND = "provider_billable_tool_units";

/**
 * What the binder binds: the compiled catalog, or a manifest by its verified
 * payload text (the canonical signed bytes, which the binder projects
 * itself). Closed keys.
 */
export type AnalyticsV2CatalogBindRequest =
  | { readonly mode: "compiled" }
  | {
    readonly mode: "manifest";
    readonly manifestVersion: number;
    readonly manifestDigest: string;
    readonly payloadText: string;
  };

/** What a compute Worker receives: structured-clone safe, closed keys. The Worker re-runs the same bind. */
export interface AnalyticsV2CatalogTransfer {
  readonly schema: typeof ANALYTICS_V2_CATALOG_TRANSFER_SCHEMA;
  readonly mode: AnalyticsV2CatalogMode;
  readonly manifestVersion: number;
  readonly manifestDigest: string | null;
  readonly payloadText: string | null;
  /** The main thread's identity key; the Worker must reproduce it. */
  readonly key: string;
}

/** Content-free description of the bound catalog. */
export interface AnalyticsV2CatalogIdentity {
  readonly mode: AnalyticsV2CatalogMode;
  readonly manifestVersion: number;
  readonly manifestDigest: string | null;
  /** sha256 of the closure projection's canonical JSON (manifest mode); null for compiled. */
  readonly projectionSha256: string | null;
  readonly registrySha256: string;
  readonly registryVersion: string;
  readonly catalogVersion: string;
  readonly explicit: boolean;
  readonly delta: readonly AnalyticsV2CatalogDeltaKind[];
  readonly substitutes: readonly AnalyticsV2CatalogSubstitute[];
}

export interface AnalyticsV2CatalogStampFacts {
  readonly manifestVersion: number;
  readonly manifestDigest: string;
  readonly registrySha256: string;
  readonly registryVersion: string;
}

/** Both data modules' export sets, as the delta gate compares them. */
export interface AnalyticsV2CatalogExports {
  readonly priceRegistry: AnalyticsV2CatalogPriceRegistryExports;
  readonly modelCatalog: AnalyticsV2CatalogModelCatalogExports;
}

const COMPILED_EXPORTS: AnalyticsV2CatalogExports = Object.freeze({
  priceRegistry: compiledPriceRegistry,
  modelCatalog: compiledModelCatalog,
});

// ---------------------------------------------------------------------------
// Shape checks (closed keys; no value ever reaches an error)
// ---------------------------------------------------------------------------

const HEX64 = /^[0-9a-f]{64}$/u;
const MAX_MANIFEST_VERSION = 2_147_483_647;
const MANIFEST_REQUEST_KEYS = Object.freeze(["mode", "manifestVersion", "manifestDigest", "payloadText"]);
const TRANSFER_KEYS = Object.freeze(["schema", "mode", "manifestVersion", "manifestDigest", "payloadText", "key"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === null || Object.getPrototypeOf(prototype) === null;
}

/** Exactly these keys, any order (structured-clone and object-literal inputs). */
function hasKeySet(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  if (!isRecord(value)) return false;
  const actual = Object.keys(value);
  return actual.length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}

function isManifestVersion(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 2 && value <= MAX_MANIFEST_VERSION;
}

function isHex64(value: unknown): value is string {
  return typeof value === "string" && HEX64.test(value);
}

type ManifestRequest = Extract<AnalyticsV2CatalogBindRequest, { mode: "manifest" }>;

function readBindRequest(request: unknown, invalid: AnalyticsV2CatalogErrorCode): AnalyticsV2CatalogBindRequest {
  if (hasKeySet(request, ["mode"]) && request.mode === "compiled") return COMPILED_REQUEST;
  if (!hasKeySet(request, MANIFEST_REQUEST_KEYS) || request.mode !== "manifest"
      || !isManifestVersion(request.manifestVersion) || !isHex64(request.manifestDigest)
      || typeof request.payloadText !== "string") {
    refuse(invalid, ["request"]);
  }
  return {
    mode: "manifest",
    manifestVersion: request.manifestVersion,
    manifestDigest: request.manifestDigest,
    payloadText: request.payloadText,
  };
}

/**
 * S-DELTA §4.2 steps 1-2: the kernel's projection of the payload (a payload
 * that is not this digest's canonical v2 text at this version is `invalid`
 * ["payload"]; another schema MANIFEST_UNSUPPORTED ["schemaVersion"]), whose
 * cards reproduce its registry SHA (MANIFEST_INVALID ["registry"]).
 */
async function verifiedProjection(request: ManifestRequest,
  invalid: AnalyticsV2CatalogErrorCode): Promise<AnalyticsV2CatalogProjection> {
  let projection: AnalyticsV2CatalogProjection;
  try {
    projection = await analyticsV2CatalogProjectionOfPayload(request);
  } catch (error) {
    if (!(error instanceof AnalyticsV2CatalogProjectionRefusal)) throw error;
    return error.reason === "schemaVersion" ? refuse("ANALYTICS_V2_CATALOG_MANIFEST_UNSUPPORTED", ["schemaVersion"])
      : refuse(invalid, ["payload"]);
  }
  if (await sha256Hex(JSON.stringify(projection.priceCards)) !== projection.registry.sha256) {
    refuse("ANALYTICS_V2_CATALOG_MANIFEST_INVALID", ["registry"]);
  }
  // The closure independently checks the historical cards and model identities.
  // The manifest retains compiled cards even when an explicit supersession
  // removes them from the active projection.
  try {
    assertCatalogRuntimeCompatibility(JSON.parse(request.payloadText), {
      priceCards: compiledPriceRegistry.APP_OFFICIAL_PRICE_CARDS,
      modelCatalog: compiledModelCatalog.REVIEWED_MODEL_CATALOG,
    } as Parameters<typeof assertCatalogRuntimeCompatibility>[1]);
  } catch {
    refuse("ANALYTICS_V2_CATALOG_DELTA_UNSUPPORTED", ["compiled-card"]);
  }
  return projection;
}

// ---------------------------------------------------------------------------
// Derivations (§5.5)
// ---------------------------------------------------------------------------

function deepFrozen<T>(value: T): T {
  if (typeof value === "object" && value !== null) {
    for (const entry of Object.values(value)) deepFrozen(entry);
    Object.freeze(value);
  }
  return value;
}

/** A deep-frozen clone of plain JSON data: no object is shared with the input. */
function frozenClone<T>(value: T): T {
  return deepFrozen(JSON.parse(JSON.stringify(value)) as T);
}

function cardKind(card: Readonly<Record<string, unknown>>): unknown {
  const metadata = card.metadata;
  return isRecord(metadata) ? metadata.price_card_kind : undefined;
}

/**
 * The full price-registry.js export set derived from a projection: the cards
 * in manifest order, the kernel's own partitions of them
 * (price-registry.js OPENAI/ANTHROPIC/PROVIDER_TOOL), the registry identity
 * and manifest from the projection's registry (sources are never re-derived
 * from cards), the evidence-only exports as the compiled objects, and the two
 * functions delegating to compiled code over the derived cards.
 */
export function deriveAnalyticsV2CatalogPriceRegistry(projection: AnalyticsV2CatalogProjection,
  compiled: AnalyticsV2CatalogPriceRegistryExports = compiledPriceRegistry): AnalyticsV2CatalogPriceRegistryExports {
  const cards = frozenClone(projection.priceCards) as readonly AnalyticsV2CatalogPriceCard[];
  const registry = frozenClone({
    version: projection.registry.version,
    sha256: projection.registry.sha256,
    observedAt: projection.registry.observedAt,
    priceBasis: projection.registry.priceBasis,
    historicalDefault: projection.registry.historicalDefault,
    sources: projection.registry.sources.map((source) => ({
      provider: source.provider,
      url: source.url,
      observedAt: source.observedAt,
      evidenceVersion: source.evidenceVersion,
      evidenceUrls: [...source.evidenceUrls],
      evidenceSha256: source.evidenceSha256,
    })),
  });
  const partition = (keep: (card: AnalyticsV2CatalogPriceCard) => boolean) => Object.freeze(cards.filter(keep));
  return Object.freeze({
    APP_PRICE_REGISTRY_OBSERVED_AT: registry.observedAt,
    OPENAI_PRICE_EVIDENCE_START_DATE: compiled.OPENAI_PRICE_EVIDENCE_START_DATE,
    APP_PRICE_REGISTRY_VERSION: registry.version,
    OFFICIAL_PRICE_SOURCE_URLS: compiled.OFFICIAL_PRICE_SOURCE_URLS,
    OPENAI_LONG_CONTEXT_SOURCE_URLS: compiled.OPENAI_LONG_CONTEXT_SOURCE_URLS,
    OPENAI_CODEX_MODEL_SOURCE_URLS: compiled.OPENAI_CODEX_MODEL_SOURCE_URLS,
    NORMALIZED_PRICE_EVIDENCE_ROWS: compiled.NORMALIZED_PRICE_EVIDENCE_ROWS,
    OPENAI_OFFICIAL_PRICE_CARDS: partition((card) => card.provider === "openai" && cardKind(card) !== TOOL_CARD_KIND),
    ANTHROPIC_OFFICIAL_PRICE_CARDS: partition((card) => card.provider === "anthropic"
      && cardKind(card) !== TOOL_CARD_KIND),
    PROVIDER_TOOL_PRICE_CARDS: partition((card) => cardKind(card) === TOOL_CARD_KIND),
    APP_OFFICIAL_PRICE_CARDS: cards,
    APP_PRICE_REGISTRY_SHA256: registry.sha256,
    APP_PRICE_REGISTRY_MANIFEST: registry,
    validateOfficialPriceRegistry: (priceCards: readonly AnalyticsV2CatalogPriceCard[] = cards) =>
      compiled.validateOfficialPriceRegistry(priceCards),
    priceCardEffectiveBoundary: compiled.priceCardEffectiveBoundary,
    priceCardEffectiveRangesOverlap: compiled.priceCardEffectiveRangesOverlap,
    addOfficialPriceRegistry: (resolution: unknown, priceCards: readonly AnalyticsV2CatalogPriceCard[] = cards) =>
      compiled.addOfficialPriceRegistry(resolution, priceCards),
  });
}

/**
 * The full model-catalog.js export set derived from a projection: the
 * catalog in manifest order (frozen entries, the reviewed key order), the
 * per-provider id lists, the reviewed lookup by the compiled algorithm over
 * the derived catalog (null for a non-string or a value longer than 80
 * characters; ASCII lowercase lookup), and the compiled reasoning-effort
 * functions (the Ultra mapping is code, not data).
 */
export function deriveAnalyticsV2CatalogModelCatalog(projection: AnalyticsV2CatalogProjection,
  compiled: AnalyticsV2CatalogModelCatalogExports = compiledModelCatalog): AnalyticsV2CatalogModelCatalogExports {
  const catalog: readonly AnalyticsV2CatalogModelEntry[] = Object.freeze(projection.models.map((model) => Object.freeze({
    id: model.id,
    label: model.label,
    provider: model.provider,
    allowanceTrack: model.allowanceTrack,
    pricingStatus: model.pricingStatus,
    priceModelId: model.priceModelId,
  })));
  const byId = new Map(catalog.map((entry) => [entry.id, entry]));
  const idsOf = (provider: string) => Object.freeze(catalog.filter((entry) => entry.provider === provider)
    .map((entry) => entry.id));
  return Object.freeze({
    REVIEWED_MODEL_CATALOG_VERSION: projection.catalogVersion,
    REVIEWED_MODEL_CATALOG: catalog,
    REVIEWED_CODEX_MODEL_IDS: idsOf("openai_codex"),
    REVIEWED_CLAUDE_MODEL_IDS: idsOf("anthropic_claude_code"),
    reviewedModelIdentity: (value: unknown) => {
      if (typeof value !== "string" || value.length > 80) return null;
      const folded = value.toLowerCase();
      const existing = compiled.REVIEWED_MODEL_CATALOG.some((entry) => entry.id === folded);
      return byId.get(existing ? folded : value) ?? null;
    },
    codexRequestReasoningEffort: compiled.codexRequestReasoningEffort,
    codexCacheReasoningConfiguration: compiled.codexCacheReasoningConfiguration,
  });
}

/**
 * The delta gate (§5.4 step 5): every VALUE export of the derived sets
 * compared with the compiled export by JSON.stringify byte equality. Any
 * registry difference marks "registry", any catalog difference "catalog".
 * Function exports delegate to compiled code and are not compared.
 */
export function analyticsV2CatalogBindingDelta(derived: AnalyticsV2CatalogExports,
  compiled: AnalyticsV2CatalogExports = COMPILED_EXPORTS): readonly AnalyticsV2CatalogDeltaKind[] {
  const differs = (left: Readonly<Record<string, unknown>>, right: Readonly<Record<string, unknown>>,
    names: readonly string[], functions: ReadonlySet<string>) => names.some((name) => !functions.has(name)
    && JSON.stringify(left[name]) !== JSON.stringify(right[name]));
  const delta: AnalyticsV2CatalogDeltaKind[] = [];
  if (differs(derived.priceRegistry, compiled.priceRegistry, ANALYTICS_V2_CATALOG_PRICE_REGISTRY_EXPORTS,
    PRICE_REGISTRY_FUNCTIONS)) {
    delta.push("registry");
  }
  if (differs(derived.modelCatalog, compiled.modelCatalog, ANALYTICS_V2_CATALOG_MODEL_CATALOG_EXPORTS,
    MODEL_CATALOG_FUNCTIONS)) {
    delta.push("catalog");
  }
  return Object.freeze(delta);
}

/**
 * The admitted delta kinds: ANALYTICS_V2_CATALOG_DELTA_ADMITTED, OR-ed with
 * the bundle-time test define only when that define is a non-null object.
 * Production bundles define it as the literal null, so no global can widen
 * it; unbundled runs see an undefined identifier and read it as null.
 */
export function analyticsV2CatalogAdmittedDelta(): Readonly<{ registry: boolean; catalog: boolean }> {
  const test = typeof __ANALYTICS_V2_CATALOG_TEST_ADMIT__ === "object" && __ANALYTICS_V2_CATALOG_TEST_ADMIT__ !== null
    ? __ANALYTICS_V2_CATALOG_TEST_ADMIT__ : null;
  if (test === null) return ANALYTICS_V2_CATALOG_DELTA_ADMITTED;
  return Object.freeze({
    registry: ANALYTICS_V2_CATALOG_DELTA_ADMITTED.registry || test.registry === true,
    catalog: ANALYTICS_V2_CATALOG_DELTA_ADMITTED.catalog || test.catalog === true,
  });
}

/** A projected, reproduced and validated manifest: its derived exports and their delta from the compiled ones. */
interface DerivedCatalog {
  readonly projection: AnalyticsV2CatalogProjection;
  readonly derived: AnalyticsV2CatalogExports;
  readonly delta: readonly AnalyticsV2CatalogDeltaKind[];
}

/**
 * S-DELTA §4.2 steps 1-4 (no state is read or written): the projection, the
 * registry reproduction, the derived exports, the kernel's own validators
 * over them (KERNEL_REFUSED), and the delta kinds.
 */
async function derivedCatalogOf(request: ManifestRequest, invalid: AnalyticsV2CatalogErrorCode): Promise<DerivedCatalog> {
  const projection = await verifiedProjection(request, invalid);
  const derived: AnalyticsV2CatalogExports = Object.freeze({
    priceRegistry: deriveAnalyticsV2CatalogPriceRegistry(projection),
    modelCatalog: deriveAnalyticsV2CatalogModelCatalog(projection),
  });
  try {
    compiledPriceRegistry.validateOfficialPriceRegistry(derived.priceRegistry.APP_OFFICIAL_PRICE_CARDS);
  } catch {
    refuse("ANALYTICS_V2_CATALOG_KERNEL_REFUSED", ["price-registry"]);
  }
  try {
    assertReviewedModelCatalogCompleteness({ catalog: derived.modelCatalog.REVIEWED_MODEL_CATALOG });
  } catch {
    refuse("ANALYTICS_V2_CATALOG_KERNEL_REFUSED", ["model-catalog"]);
  }
  const delta = analyticsV2CatalogBindingDelta(derived);
  if (delta.length > 0 && analyticsV2CatalogSpeedRatios(derived.priceRegistry.OPENAI_OFFICIAL_PRICE_CARDS) === null) {
    refuse("ANALYTICS_V2_CATALOG_KERNEL_REFUSED", ["price-registry"]);
  }
  return Object.freeze({ projection, derived, delta });
}

/**
 * The delta the binder computes for a manifest payload, without binding and
 * without the admission and restriction rules (the shadow's `fromDelta`, by
 * way of the binding request): the same projection, registry reproduction,
 * derivation and kernel validators as a bind, and their refusals.
 */
export async function analyticsV2CatalogDeltaOfPayload(request: {
  readonly manifestVersion: number;
  readonly manifestDigest: string;
  readonly payloadText: string;
}): Promise<AnalyticsV2CatalogDeltaKind[]> {
  const parsed = readBindRequest({ mode: "manifest", manifestVersion: request?.manifestVersion,
    manifestDigest: request?.manifestDigest, payloadText: request?.payloadText }, "ANALYTICS_V2_CATALOG_MANIFEST_INVALID");
  if (parsed.mode !== "manifest") return refuse("ANALYTICS_V2_CATALOG_MANIFEST_INVALID", ["request"]);
  return [...(await derivedCatalogOf(parsed, "ANALYTICS_V2_CATALOG_MANIFEST_INVALID")).delta];
}

// ---------------------------------------------------------------------------
// The state machine (§5.2)
// ---------------------------------------------------------------------------

interface ManifestBinding {
  readonly kind: "explicit";
  readonly mode: "manifest";
  readonly key: string;
  readonly manifestVersion: number;
  readonly manifestDigest: string;
  readonly payloadText: string;
  readonly projectionSha256: string;
  readonly registrySha256: string;
  readonly registryVersion: string;
  readonly catalogVersion: string;
  readonly delta: readonly AnalyticsV2CatalogDeltaKind[];
  readonly exports: AnalyticsV2CatalogExports;
}

type Binding =
  | { readonly kind: "unbound" }
  | { readonly kind: "implicit-compiled" }
  | { readonly kind: "explicit"; readonly mode: "compiled" }
  | ManifestBinding;

const UNBOUND: Binding = Object.freeze({ kind: "unbound" });
const IMPLICIT_COMPILED: Binding = Object.freeze({ kind: "implicit-compiled" });
const EXPLICIT_COMPILED: Binding = Object.freeze({ kind: "explicit", mode: "compiled" });
const COMPILED_REQUEST: AnalyticsV2CatalogBindRequest = Object.freeze({ mode: "compiled" });
const NO_DELTA: readonly AnalyticsV2CatalogDeltaKind[] = Object.freeze([]);

let binding: Binding = UNBOUND;
/** The substitutes that have taken their exports from this binder (each registers on first consumption). */
const registered = new Set<AnalyticsV2CatalogSubstitute>();
/** Binding requests run one at a time: a request's checks are asynchronous (hashing). */
let bindQueue: Promise<unknown> = Promise.resolve();

/**
 * canonicalJson([binding version, mode, manifestVersion, manifestDigest,
 * projection method]); compiled: [..., "compiled", 1, null, null]. The
 * payload digest and the kernel's projection method decide the projection.
 */
function identityKeyOf(mode: AnalyticsV2CatalogMode, manifestVersion: number, manifestDigest: string | null): string {
  return canonicalJson([ANALYTICS_V2_CATALOG_BINDING_VERSION, mode, manifestVersion, manifestDigest,
    mode === "manifest" ? ANALYTICS_V2_CATALOG_PROJECTION_METHOD : null]);
}

const COMPILED_KEY = identityKeyOf("compiled", 1, null);

/** The state as it is now (read through a call so an await in between is never narrowed away). */
function currentBinding(): Binding {
  return binding;
}

function isManifestBinding(current: Binding): current is ManifestBinding {
  return current.kind === "explicit" && current.mode === "manifest";
}

function stateToken(current: Binding): string {
  return current.kind === "unbound" ? "unbound" : current.kind === "implicit-compiled" ? "not-explicit" : "compiled";
}

function registeredSubstitutes(): readonly AnalyticsV2CatalogSubstitute[] {
  return Object.freeze(SUBSTITUTES.filter((name) => registered.has(name)));
}

/** The current identity; refuses BIND_STATE while unbound. */
export function analyticsV2CatalogIdentity(): AnalyticsV2CatalogIdentity {
  const current = binding;
  if (current.kind === "unbound") refuse("ANALYTICS_V2_CATALOG_BIND_STATE", ["unbound"]);
  if (isManifestBinding(current)) {
    return Object.freeze({
      mode: "manifest",
      manifestVersion: current.manifestVersion,
      manifestDigest: current.manifestDigest,
      projectionSha256: current.projectionSha256,
      registrySha256: current.registrySha256,
      registryVersion: current.registryVersion,
      catalogVersion: current.catalogVersion,
      explicit: true,
      delta: current.delta,
      substitutes: registeredSubstitutes(),
    });
  }
  return Object.freeze({
    mode: "compiled",
    manifestVersion: 1,
    manifestDigest: null,
    projectionSha256: null,
    registrySha256: compiledPriceRegistry.APP_PRICE_REGISTRY_SHA256,
    registryVersion: compiledPriceRegistry.APP_PRICE_REGISTRY_VERSION,
    catalogVersion: compiledModelCatalog.REVIEWED_MODEL_CATALOG_VERSION,
    explicit: current.kind === "explicit",
    delta: NO_DELTA,
    substitutes: registeredSubstitutes(),
  });
}

/** The identity key (identityKeyOf) of an identity (default: the current one). */
export function analyticsV2CatalogIdentityKey(identity: AnalyticsV2CatalogIdentity = analyticsV2CatalogIdentity()): string {
  return identityKeyOf(identity.mode, identity.manifestVersion, identity.manifestDigest);
}

async function bindNow(request: unknown, invalid: AnalyticsV2CatalogErrorCode): Promise<AnalyticsV2CatalogIdentity> {
  const parsed = readBindRequest(request, invalid);
  if (parsed.mode === "compiled") {
    if (isManifestBinding(binding)) refuse("ANALYTICS_V2_CATALOG_BIND_STATE", ["rebind"]);
    // unbound -> explicit compiled; implicit-compiled upgrades (same objects); explicit compiled is a no-op.
    binding = EXPLICIT_COMPILED;
    return analyticsV2CatalogIdentity();
  }
  const key = identityKeyOf("manifest", parsed.manifestVersion, parsed.manifestDigest);
  const before = binding;
  if (before.kind === "implicit-compiled") refuse("ANALYTICS_V2_CATALOG_BIND_STATE", ["bind-after-use"]);
  if (before.kind === "explicit") {
    if (isManifestBinding(before) && before.key === key) return analyticsV2CatalogIdentity();
    refuse("ANALYTICS_V2_CATALOG_BIND_STATE", ["rebind"]);
  }
  const { projection, derived, delta } = await derivedCatalogOf(parsed, invalid);
  const admitted = analyticsV2CatalogAdmittedDelta();
  const unsupported = DELTA_KINDS.filter((kind) => delta.includes(kind) && !admitted[kind]);
  if (unsupported.length > 0) refuse("ANALYTICS_V2_CATALOG_DELTA_UNSUPPORTED", unsupported);
  if (delta.length > 0) {
    // The projection has already checked immutable compiled history and the
    // supported delta policy. Active cards may include dated successors.
    // S-DELTA §9 L14: the kernel's module-evaluation proofs over the cards the substitutes will export.
    // subscription-speed.js derives its Fast and Ultrafast API ratios from them when it evaluates and throws on
    // cards it cannot prove, which would fail every kernel import after the bind. Refused before anything
    // commits. After R1-R6, so a manifest that also changes a compiled card (N8) names its restriction.
    if (analyticsV2CatalogSpeedRatios(derived.priceRegistry.OPENAI_OFFICIAL_PRICE_CARDS) === null) {
      refuse("ANALYTICS_V2_CATALOG_KERNEL_REFUSED", ["price-registry"]);
    }
  }
  const projectionSha256 = await sha256Hex(JSON.stringify(projection));
  // A substitute may have evaluated while this request was hashing: the latch wins.
  const after = currentBinding();
  if (after.kind !== "unbound") {
    refuse("ANALYTICS_V2_CATALOG_BIND_STATE", [after.kind === "implicit-compiled" ? "bind-after-use" : "rebind"]);
  }
  binding = Object.freeze({
    kind: "explicit",
    mode: "manifest",
    key,
    manifestVersion: parsed.manifestVersion,
    manifestDigest: parsed.manifestDigest,
    payloadText: parsed.payloadText,
    projectionSha256,
    registrySha256: projection.registry.sha256,
    registryVersion: projection.registry.version,
    catalogVersion: projection.catalogVersion,
    delta,
    // Delta none: the compiled objects themselves, so manifest mode cannot change a value.
    exports: delta.length === 0 ? COMPILED_EXPORTS : derived,
  });
  return analyticsV2CatalogIdentity();
}

function enqueue<T>(work: () => Promise<T>): Promise<T> {
  const result = bindQueue.then(work);
  bindQueue = result.then(() => undefined, () => undefined);
  return result;
}

/**
 * Bind this process's catalog (§5.2, §5.4; S-DELTA §4.2). Compiled always
 * binds unless a manifest is already bound; a manifest binds only from the
 * unbound state, after the checks, with no unadmitted delta kind, no
 * violated delta restriction and cards the kernel's module evaluation takes.
 */
export function bindAnalyticsV2Catalog(request: AnalyticsV2CatalogBindRequest): Promise<AnalyticsV2CatalogIdentity> {
  return enqueue(() => bindNow(request, "ANALYTICS_V2_CATALOG_MANIFEST_INVALID"));
}

/**
 * A compute Worker's binding (§7.2): the main thread's transfer, re-bound
 * here from its payload text with every check of a bind (a malformed
 * transfer or payload is TRANSFER_INVALID), then the Worker's own identity
 * key must equal the main thread's (WORKER_MISMATCH).
 */
export function bindAnalyticsV2CatalogFromTransfer(transfer: unknown): Promise<AnalyticsV2CatalogIdentity> {
  return enqueue(async () => {
    if (!hasKeySet(transfer, TRANSFER_KEYS) || transfer.schema !== ANALYTICS_V2_CATALOG_TRANSFER_SCHEMA
        || typeof transfer.key !== "string" || transfer.key.length === 0) {
      refuse("ANALYTICS_V2_CATALOG_TRANSFER_INVALID", ["transfer"]);
    }
    let request: unknown;
    if (transfer.mode === "compiled") {
      if (transfer.manifestVersion !== 1 || transfer.manifestDigest !== null || transfer.payloadText !== null) {
        refuse("ANALYTICS_V2_CATALOG_TRANSFER_INVALID", ["transfer"]);
      }
      request = COMPILED_REQUEST;
    } else if (transfer.mode === "manifest") {
      request = {
        mode: "manifest",
        manifestVersion: transfer.manifestVersion,
        manifestDigest: transfer.manifestDigest,
        payloadText: transfer.payloadText,
      };
    } else {
      refuse("ANALYTICS_V2_CATALOG_TRANSFER_INVALID", ["transfer"]);
    }
    const identity = await bindNow(request, "ANALYTICS_V2_CATALOG_TRANSFER_INVALID");
    if (analyticsV2CatalogIdentityKey(identity) !== transfer.key) {
      refuse("ANALYTICS_V2_CATALOG_WORKER_MISMATCH", ["key"]);
    }
    return identity;
  });
}

/** What the main thread hands each compute Worker; explicit bindings only. */
export function analyticsV2CatalogTransfer(): AnalyticsV2CatalogTransfer {
  const current = binding;
  if (current.kind !== "explicit") refuse("ANALYTICS_V2_CATALOG_BIND_STATE", [stateToken(current)]);
  if (isManifestBinding(current)) {
    return Object.freeze({
      schema: ANALYTICS_V2_CATALOG_TRANSFER_SCHEMA,
      mode: "manifest",
      manifestVersion: current.manifestVersion,
      manifestDigest: current.manifestDigest,
      payloadText: current.payloadText,
      key: current.key,
    });
  }
  return Object.freeze({
    schema: ANALYTICS_V2_CATALOG_TRANSFER_SCHEMA,
    mode: "compiled",
    manifestVersion: 1,
    manifestDigest: null,
    payloadText: null,
    key: COMPILED_KEY,
  });
}

/**
 * The proof that the bundled substitutes are the modules the kernels
 * evaluated: a manifest binding needs both substitutes registered
 * (BIND_STATE otherwise); a compiled binding needs nothing.
 */
export function assertAnalyticsV2CatalogApplied(): void {
  const current = binding;
  if (current.kind === "unbound") refuse("ANALYTICS_V2_CATALOG_BIND_STATE", ["unbound"]);
  if (isManifestBinding(current) && registeredSubstitutes().length !== SUBSTITUTES.length) {
    refuse("ANALYTICS_V2_CATALOG_BIND_STATE", ["substitutes"]);
  }
}

/**
 * The facts a manifest run stamp names: an explicit manifest binding whose
 * two substitutes both registered, else BIND_STATE (so an unbundled run can
 * never stamp a manifest).
 */
export function analyticsV2CatalogStampFacts(): AnalyticsV2CatalogStampFacts {
  const current = binding;
  if (!isManifestBinding(current)) refuse("ANALYTICS_V2_CATALOG_BIND_STATE", [stateToken(current)]);
  if (registeredSubstitutes().length !== SUBSTITUTES.length) {
    refuse("ANALYTICS_V2_CATALOG_BIND_STATE", ["substitutes"]);
  }
  return Object.freeze({
    manifestVersion: current.manifestVersion,
    manifestDigest: current.manifestDigest,
    registrySha256: current.registrySha256,
    registryVersion: current.registryVersion,
  });
}

/** The vendored APP_OFFICIAL_PRICE_CARDS (===), whatever is bound: the compiled price identity's cards. */
export function analyticsV2CatalogCompiledPriceCardSource(): AnalyticsV2CatalogPriceRegistryExports["APP_OFFICIAL_PRICE_CARDS"] {
  return compiledPriceRegistry.APP_OFFICIAL_PRICE_CARDS;
}

function consume(name: AnalyticsV2CatalogSubstitute): AnalyticsV2CatalogExports {
  if (binding.kind === "unbound") binding = IMPLICIT_COMPILED;
  registered.add(name);
  const current = binding;
  return isManifestBinding(current) ? current.exports : COMPILED_EXPORTS;
}

/** The price-registry substitute's exports. Registers it; a first call while unbound latches implicit-compiled. */
export function analyticsV2CatalogPriceRegistryExports(): AnalyticsV2CatalogPriceRegistryExports {
  return consume("price-registry").priceRegistry;
}

/** The model-catalog substitute's exports. Registers it; a first call while unbound latches implicit-compiled. */
export function analyticsV2CatalogModelCatalogExports(): AnalyticsV2CatalogModelCatalogExports {
  return consume("model-catalog").modelCatalog;
}
