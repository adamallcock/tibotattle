/**
 * Translate a reverified store selection into the analytics binding request.
 * Check the current kernel vocabulary and shared runtime compatibility before
 * passing the exact payload to the binder. Compiled selections do not read
 * manifest data. The binder independently checks the data it consumes.
 */
import {
  CATALOG_COMPILED_PROVIDERS,
  CATALOG_SERVER_PRICING_SPEEDS,
  CatalogManifestError,
  assertCatalogCompiledAssertions,
  assertCatalogRuntimeCompatibility,
  canonicalCatalogPayloadText,
  catalogManifestSchemaRank,
  decodeBase64,
  projectCatalogManifestV2,
  type CatalogManifest,
  type CatalogManifestV2,
  type CatalogTrustedKey,
  type CompiledCatalogInputsV2,
  type PriceCard,
} from "../catalog-manifest";
import {
  CATALOG_BINDING_CAPABILITIES,
  validCatalogBindingCapabilities,
  type CatalogBindingCapabilities,
} from "../catalog-binding-capabilities";
import { CATALOG_KEY_CHANNELS, catalogTrustedKeys } from "../catalog-manifest-keys";
import { sha256Hex } from "../crypto";
import {
  TELEMETRY_PLAN_DISPLAY_NAMES,
  TELEMETRY_PLAN_TYPES,
  compiledModelCatalog,
  compiledPriceRegistry,
} from "./catalog-compiled-reference.js";
import {
  ANALYTICS_V2_CATALOG_ASSERTED_FAST_MODE_MULTIPLIER,
  AnalyticsV2CatalogError,
  analyticsV2CatalogCompiledPriceCardSource,
  analyticsV2CatalogDeltaOfPayload,
  analyticsV2CatalogStampFacts,
  analyticsV2CatalogTransfer,
  bindAnalyticsV2Catalog,
  type AnalyticsV2CatalogBindRequest,
  type AnalyticsV2CatalogDeltaKind,
  type AnalyticsV2CatalogErrorCode,
  type AnalyticsV2CatalogIdentity,
  type AnalyticsV2CatalogStampFacts,
  type AnalyticsV2CatalogTransfer,
} from "./catalog-binding";

/**
 * A structural subset of the store's CatalogSelection (the S-OPS read API):
 * the store's selection is passed as is. `verified` is non-null iff the source
 * is a manifest: the re-verified envelope's validated payload object, its
 * exact signed payload text and that text's sha256.
 */
export interface AnalyticsV2CatalogSelectionInput {
  readonly source: "compiled" | "manifest";
  readonly manifestVersion: number;
  readonly manifestDigest: string | null;
  readonly verified: { readonly manifest: unknown; readonly payloadText: string; readonly digest: string } | null;
  readonly pinEventNo: number | null;
}

/** Which job binds: the shadow predicts the refresh, so it needs the refresh capability. */
export type AnalyticsV2CatalogProcess = "refresh" | "reprice" | "shadow";
export const ANALYTICS_V2_CATALOG_PROCESSES: readonly AnalyticsV2CatalogProcess[] =
  Object.freeze(["refresh", "reprice", "shadow"]);

/** What an entry binds through (the S-OPS bootstrap's `bindCatalog` seam, plus the binder's own reads). */
export interface AnalyticsV2CatalogBinder {
  bindCatalog(selection: AnalyticsV2CatalogSelectionInput): Promise<AnalyticsV2CatalogIdentity>;
  transfer(): AnalyticsV2CatalogTransfer;
  stampFacts(): AnalyticsV2CatalogStampFacts;
  compiledPriceCardSource(): readonly unknown[];
}

/** The catalog a writer bound, as S-PRICE's writers take it (store-run.ts AnalyticsV2CatalogGuard). */
export interface AnalyticsV2CatalogBoundGuard {
  readonly manifestVersion: number;
  /** null iff manifestVersion === 1. */
  readonly manifestDigest: string | null;
}

/**
 * The local child-process test-trust seam (S-BIND §6.6). NEVER in a production
 * or staging environment allowlist: the refresh's closed ANALYTICS_ namespace
 * refuses it under every target.
 */
export const ANALYTICS_V2_CATALOG_TEST_TRUSTED_KEYS_ENV = "ANALYTICS_V2_CATALOG_TEST_TRUSTED_KEYS_FILE" as const;
/** Bounds of the test-trust file (a handful of synthetic keys). */
const MAX_TEST_KEYS_FILE_BYTES = 65_536;
const MAX_TEST_KEYS = 16;
/** The envelope key-id grammar (catalog-manifest.ts KEY_ID). */
const KEY_ID = /^[a-z0-9][a-z0-9-]{0,47}$/u;

const HEX64 = /^[0-9a-f]{64}$/u;
const MAX_MANIFEST_VERSION = 2_147_483_647;
/** The logic sections the kernels apply as code, compared in this order (§6.1 step 5). */
const LOGIC_SECTIONS = Object.freeze(["providers", "speeds", "tiers", "normalization", "assertions"] as const);
/** The sections assertCatalogCompiledAssertions names in its detail path. */
const ASSERTED_SECTIONS: ReadonlySet<string> = new Set(["plans", "assertions", "speeds"]);
/** The coverage parts the shared contract names (`compiled.<part>[i]`), as detail tokens. */
const COVERAGE_PARTS: Readonly<Record<string, string>> = Object.freeze({
  priceCards: "priceCards",
  models: "models",
  plans: "plans",
  speeds: "speeds",
});

function refuse(code: AnalyticsV2CatalogErrorCode, detail: readonly string[] = []): never {
  throw new AnalyticsV2CatalogError(code, detail);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === null || Object.getPrototypeOf(prototype) === null;
}

function validProcess(process: unknown): AnalyticsV2CatalogProcess {
  if (!(ANALYTICS_V2_CATALOG_PROCESSES as readonly unknown[]).includes(process)) {
    throw new TypeError("ANALYTICS_V2_CATALOG_PROCESS_INVALID");
  }
  return process as AnalyticsV2CatalogProcess;
}

// ---------------------------------------------------------------------------
// The vendored compiled inputs (the comparison target: the kernels apply them)
// ---------------------------------------------------------------------------

let compiledInputs: CompiledCatalogInputsV2 | null = null;

/**
 * CONTRACT's CompiledCatalogInputsV2 built from the VENDORED compiled
 * reference (catalog-compiled-reference.js), never from the line package
 * copies: the kernels price with the vendored modules, so they are what a
 * manifest must state and cover. (The binding plugin requires the line
 * copies byte-equal to the vendored data modules.)
 */
export function analyticsV2CompiledCatalogInputsV2(): CompiledCatalogInputsV2 {
  compiledInputs ??= Object.freeze({
    priceCards: compiledPriceRegistry.APP_OFFICIAL_PRICE_CARDS as readonly PriceCard[],
    registryVersion: compiledPriceRegistry.APP_PRICE_REGISTRY_VERSION,
    registrySha256: compiledPriceRegistry.APP_PRICE_REGISTRY_SHA256,
    registryObservedAt: compiledPriceRegistry.APP_PRICE_REGISTRY_OBSERVED_AT,
    modelCatalog: compiledModelCatalog.REVIEWED_MODEL_CATALOG as CompiledCatalogInputsV2["modelCatalog"],
    modelCatalogVersion: compiledModelCatalog.REVIEWED_MODEL_CATALOG_VERSION,
    planTypes: TELEMETRY_PLAN_TYPES,
    planDisplayNames: TELEMETRY_PLAN_DISPLAY_NAMES,
    fastModeAssumedMultiplier: ANALYTICS_V2_CATALOG_ASSERTED_FAST_MODE_MULTIPLIER,
    registrySources: compiledPriceRegistry.APP_PRICE_REGISTRY_MANIFEST.sources as
      CompiledCatalogInputsV2["registrySources"],
    registryHistoricalDefault: compiledPriceRegistry.APP_PRICE_REGISTRY_MANIFEST.historicalDefault,
    providers: CATALOG_COMPILED_PROVIDERS,
    speeds: CATALOG_SERVER_PRICING_SPEEDS,
  });
  return compiledInputs;
}

let referenceManifest: CatalogManifestV2 | null = null;

/** Manifest 2's projection of the vendored inputs; release and display do not affect the compared sections. */
function analyticsV2CatalogReferenceManifest(): CatalogManifestV2 {
  referenceManifest ??= projectCatalogManifestV2(analyticsV2CompiledCatalogInputsV2(), {
    version: 2, previousVersion: 1, previousDigest: "0".repeat(64),
    publishedAt: "2026-01-01T00:00:00Z", activateAt: "2026-01-01T00:00:00Z", projectedFromCommit: "0".repeat(40),
  }, { publicPins: [], publicHidden: [] });
  return referenceManifest;
}

// ---------------------------------------------------------------------------
// Selection, checks and request
// ---------------------------------------------------------------------------

type ReadSelection =
  | { readonly mode: "compiled" }
  | { readonly mode: "manifest"; readonly manifestVersion: number; readonly manifestDigest: string;
    readonly manifest: unknown; readonly payloadText: string; readonly verifiedDigest: string };

/**
 * The selection's closed shape: compiled is exactly version 1 with no digest;
 * a manifest is >= 2 with its verified payload (object, text and digest).
 */
function readSelection(selection: unknown): ReadSelection {
  if (!isPlainRecord(selection)) refuse("ANALYTICS_V2_CATALOG_MANIFEST_INVALID", ["selection"]);
  if (selection.source === "compiled") {
    if (selection.manifestVersion !== 1 || selection.manifestDigest !== null) {
      refuse("ANALYTICS_V2_CATALOG_MANIFEST_INVALID", ["selection"]);
    }
    return Object.freeze({ mode: "compiled" });
  }
  const version = selection.manifestVersion;
  const verified = selection.verified;
  const payload = typeof verified === "object" && verified !== null
    ? verified as { manifest?: unknown; payloadText?: unknown; digest?: unknown } : null;
  if (selection.source !== "manifest" || typeof version !== "number" || !Number.isSafeInteger(version)
      || version < 2 || version > MAX_MANIFEST_VERSION
      || typeof selection.manifestDigest !== "string" || !HEX64.test(selection.manifestDigest)
      || payload === null || !isPlainRecord(payload.manifest) || typeof payload.payloadText !== "string"
      || typeof payload.digest !== "string" || !HEX64.test(payload.digest)) {
    refuse("ANALYTICS_V2_CATALOG_MANIFEST_INVALID", ["selection"]);
  }
  return Object.freeze({ mode: "manifest", manifestVersion: version, manifestDigest: selection.manifestDigest,
    manifest: payload.manifest, payloadText: payload.payloadText as string, verifiedDigest: payload.digest as string });
}

function capabilityOf(process: AnalyticsV2CatalogProcess): "refresh" | "reprice" {
  return process === "reprice" ? "reprice" : "refresh";
}

/** The leading section name of a CONTRACT detail path (`speeds[3].rule` -> `speeds`). */
function sectionOf(detail: string | null): string | null {
  return detail === null ? null : /^[A-Za-z]+/u.exec(detail)?.[0] ?? null;
}

/** The coverage part a CATALOG_COMPILED_NOT_COVERED detail names (`compiled.priceCards[3]` -> `priceCards`). */
function coveragePartOf(detail: string | null): string | null {
  const part = detail === null ? null : /^(?:compiled\.)?([A-Za-z]+)\[/u.exec(detail)?.[1] ?? null;
  return part !== null && Object.hasOwn(COVERAGE_PARTS, part) ? COVERAGE_PARTS[part]! : null;
}

/** Steps 3-6 over a manifest selection; returns the verified v2 manifest. */
async function checkedManifest(selection: Extract<ReadSelection, { mode: "manifest" }>): Promise<CatalogManifestV2> {
  const manifest = selection.manifest as CatalogManifest;
  try {
    // 3. The text the binder projects, and the object checked here, are the signed payload the selection names.
    if (selection.verifiedDigest !== selection.manifestDigest
        || await sha256Hex(selection.payloadText) !== selection.manifestDigest
        || await sha256Hex(canonicalCatalogPayloadText(manifest)) !== selection.manifestDigest) {
      refuse("ANALYTICS_V2_CATALOG_MANIFEST_INVALID", ["digest"]);
    }
    if (manifest.version !== selection.manifestVersion) refuse("ANALYTICS_V2_CATALOG_MANIFEST_INVALID", ["selection"]);
    // 4. Schema v2 only: a v1 shape lacks the exact registry identity; a newer schema is not this image's.
    if (catalogManifestSchemaRank(manifest.schemaVersion) !== 1) {
      refuse("ANALYTICS_V2_CATALOG_MANIFEST_UNSUPPORTED", ["schemaVersion"]);
    }
    const v2 = manifest as CatalogManifestV2;
    // 5. Logic: the manifest states exactly what the kernels apply.
    try {
      assertCatalogCompiledAssertions(v2, { planTypes: TELEMETRY_PLAN_TYPES,
        fastModeAssumedMultiplier: ANALYTICS_V2_CATALOG_ASSERTED_FAST_MODE_MULTIPLIER, speeds: CATALOG_SERVER_PRICING_SPEEDS });
    } catch (error) {
      const section = error instanceof CatalogManifestError && error.code === "CATALOG_SCHEMA_INVALID"
        ? sectionOf(error.detail) : null;
      if (section !== null && ASSERTED_SECTIONS.has(section)) refuse("ANALYTICS_V2_CATALOG_LOGIC_UNSUPPORTED", [section]);
      throw error;
    }
    const reference = analyticsV2CatalogReferenceManifest();
    for (const section of LOGIC_SECTIONS) {
      if (JSON.stringify(v2[section]) !== JSON.stringify(reference[section])) {
        refuse("ANALYTICS_V2_CATALOG_LOGIC_UNSUPPORTED", [section]);
      }
    }
    // 6. Coverage of this kernel's vendored compiled inputs (CONTRACT CS-1).
    const compiled = analyticsV2CompiledCatalogInputsV2();
    try {
      assertCatalogRuntimeCompatibility(v2, { priceCards: compiled.priceCards, modelCatalog: compiled.modelCatalog });
    } catch (error) {
      const part = error instanceof CatalogManifestError && error.code === "CATALOG_COMPILED_NOT_COVERED"
        ? coveragePartOf(error.detail) : null;
      if (part !== null) refuse("ANALYTICS_V2_CATALOG_BASELINE_NOT_CARRIED", [part]);
      if (!(error instanceof CatalogManifestError)) refuse("ANALYTICS_V2_CATALOG_DELTA_UNSUPPORTED", ["compiled-card"]);
      throw error;
    }
    return v2;
  } catch (error) {
    if (error instanceof CatalogManifestError) refuse("ANALYTICS_V2_CATALOG_MANIFEST_INVALID", ["manifest"]);
    throw error;
  }
}

/**
 * The binding request for `selection` (§6.1, steps 1-7, in order). Compiled
 * selections give `{ mode: "compiled" }`; a manifest selection gives the
 * payload request the binder projects and verifies again before it commits.
 */
export async function prepareAnalyticsV2CatalogBinding(selection: AnalyticsV2CatalogSelectionInput,
  options: { readonly process: AnalyticsV2CatalogProcess; readonly capabilities?: CatalogBindingCapabilities },
): Promise<AnalyticsV2CatalogBindRequest> {
  const process = validProcess(options?.process);
  const capabilities = validCatalogBindingCapabilities(options.capabilities ?? CATALOG_BINDING_CAPABILITIES);
  const read = readSelection(selection);
  // 1. Version 1 means this consumer's compiled catalog (R-V1).
  if (read.mode === "compiled") return Object.freeze({ mode: "compiled" });
  // 2. Until this image can bind a manifest for this job, it binds compiled only.
  if (!capabilities[capabilityOf(process)]) refuse("ANALYTICS_V2_CATALOG_BINDING_UNAVAILABLE", [capabilityOf(process)]);
  await checkedManifest(read);
  // 7. The verified payload text; the binder projects it (S-DELTA §4.2).
  return Object.freeze({
    mode: "manifest",
    manifestVersion: read.manifestVersion,
    manifestDigest: read.manifestDigest,
    payloadText: read.payloadText,
  });
}

/**
 * The delta (S-BIND §5.4 step 5) the binder would compute for `selection`,
 * without binding: [] for a compiled selection; for a manifest, steps 3-6,
 * then the binder's own projection of the payload, registry reproduction,
 * kernel validators and export comparison (analyticsV2CatalogDeltaOfPayload).
 * No capability gate (it binds nothing and leaves this process's binder state
 * untouched), and no admission or restriction rule: it reports the delta,
 * the bind decides whether it is admitted. A manifest this kernel could never
 * project or validate refuses with the request's or the binder's codes.
 */
export async function analyticsV2CatalogDeltaForSelection(
  selection: AnalyticsV2CatalogSelectionInput,
): Promise<AnalyticsV2CatalogDeltaKind[]> {
  const read = readSelection(selection);
  if (read.mode === "compiled") return [];
  await checkedManifest(read);
  return analyticsV2CatalogDeltaOfPayload({ manifestVersion: read.manifestVersion, manifestDigest: read.manifestDigest,
    payloadText: read.payloadText });
}

/**
 * The binder an analytics entry injects into the S-OPS bootstrap for
 * `process`: bindCatalog prepares the request and binds it; the rest delegate
 * to the binder module. `capabilities` defaults to this image's flags (tests
 * inject them, as the operations facade's tests do).
 */
export function createAnalyticsV2CatalogBinder(process: AnalyticsV2CatalogProcess,
  options: { readonly capabilities?: CatalogBindingCapabilities } = {}): AnalyticsV2CatalogBinder {
  const bound = validProcess(process);
  const capabilities = validCatalogBindingCapabilities(options.capabilities ?? CATALOG_BINDING_CAPABILITIES);
  return Object.freeze({
    bindCatalog: async (selection: AnalyticsV2CatalogSelectionInput) =>
      bindAnalyticsV2Catalog(await prepareAnalyticsV2CatalogBinding(selection, { process: bound, capabilities })),
    transfer: () => analyticsV2CatalogTransfer(),
    stampFacts: () => analyticsV2CatalogStampFacts(),
    compiledPriceCardSource: () => analyticsV2CatalogCompiledPriceCardSource(),
  });
}

/**
 * The write's catalog guard for `selection` (PLAN §2.2, A-BIND-2): version 1
 * with no digest for a compiled selection; for a manifest, the binder's stamp
 * facts must name exactly the selection's (version, digest), else
 * BIND_STATE ["selection"] (a binder that cannot state facts refuses with its
 * own code). The stamp itself is S-PRICE's analyticsV2RunStamp(kernel,
 * { manifestVersion: guard.manifestVersion }, computeSha256).
 */
export function analyticsV2CatalogGuardForSelection(selection: AnalyticsV2CatalogSelectionInput,
  binder: Pick<AnalyticsV2CatalogBinder, "stampFacts">): AnalyticsV2CatalogBoundGuard {
  const read = readSelection(selection);
  if (read.mode === "compiled") return Object.freeze({ manifestVersion: 1, manifestDigest: null });
  const facts = binder.stampFacts();
  if (facts.manifestVersion !== read.manifestVersion || facts.manifestDigest !== read.manifestDigest) {
    refuse("ANALYTICS_V2_CATALOG_BIND_STATE", ["selection"]);
  }
  return Object.freeze({ manifestVersion: facts.manifestVersion, manifestDigest: facts.manifestDigest });
}

// ---------------------------------------------------------------------------
// The scoped test-trust seam (local child-process harnesses only)
// ---------------------------------------------------------------------------

async function readTextFile(path: string): Promise<string> {
  const { readFile } = await import("node:fs/promises");
  return readFile(path, "utf8");
}

/**
 * The synthetic trusted keys a LOCAL harness hands a bundled refresh, reprice
 * or shadow child through ANALYTICS_V2_CATALOG_TEST_TRUSTED_KEYS_FILE (a JSON
 * array of `{ keyId, publicKey }`), or null when the variable is absent.
 * Refused ANALYTICS_V2_CATALOG_TEST_KEYS_FORBIDDEN with a closed token:
 * `target` under any production or staging target, `database` for anything
 * but a local database, `file` for an unreadable, oversized or malformed
 * file, `pinned` when any key id or public key equals a code-pinned key of
 * either channel or one of `pinnedKeys`. The path and the file never appear
 * in an error. Production and staging trust is code pins only
 * (catalogTrustedKeys), so these keys can never verify a production envelope.
 */
export async function readAnalyticsV2CatalogTestTrustedKeys(input: {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly databaseKind: "cloud-sql" | "local";
  readonly target: "production" | "staging" | null;
  readonly pinnedKeys: readonly CatalogTrustedKey[];
  readonly readFile?: (path: string) => Promise<string>;
}): Promise<CatalogTrustedKey[] | null> {
  const env = input?.env;
  if (typeof env !== "object" || env === null) throw new TypeError("ANALYTICS_V2_CATALOG_TEST_KEYS_INPUT_INVALID");
  const path = env[ANALYTICS_V2_CATALOG_TEST_TRUSTED_KEYS_ENV];
  if (path === undefined) return null;
  if (input.target !== null) refuse("ANALYTICS_V2_CATALOG_TEST_KEYS_FORBIDDEN", ["target"]);
  if (input.databaseKind !== "local") refuse("ANALYTICS_V2_CATALOG_TEST_KEYS_FORBIDDEN", ["database"]);
  if (!Array.isArray(input.pinnedKeys)) throw new TypeError("ANALYTICS_V2_CATALOG_TEST_KEYS_INPUT_INVALID");
  if (typeof path !== "string" || path.length === 0) refuse("ANALYTICS_V2_CATALOG_TEST_KEYS_FORBIDDEN", ["file"]);
  let text: string;
  try {
    text = await (input.readFile ?? readTextFile)(path);
  } catch {
    return refuse("ANALYTICS_V2_CATALOG_TEST_KEYS_FORBIDDEN", ["file"]);
  }
  if (typeof text !== "string" || text.length > MAX_TEST_KEYS_FILE_BYTES
      || new TextEncoder().encode(text).byteLength > MAX_TEST_KEYS_FILE_BYTES) {
    refuse("ANALYTICS_V2_CATALOG_TEST_KEYS_FORBIDDEN", ["file"]);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return refuse("ANALYTICS_V2_CATALOG_TEST_KEYS_FORBIDDEN", ["file"]);
  }
  if (!Array.isArray(parsed) || parsed.length === 0 || parsed.length > MAX_TEST_KEYS) {
    refuse("ANALYTICS_V2_CATALOG_TEST_KEYS_FORBIDDEN", ["file"]);
  }
  const ids = new Set<string>();
  const keys: CatalogTrustedKey[] = [];
  for (const entry of parsed) {
    if (!isPlainRecord(entry) || Object.keys(entry).sort().join(",") !== "keyId,publicKey"
        || typeof entry.keyId !== "string" || !KEY_ID.test(entry.keyId) || ids.has(entry.keyId)
        || typeof entry.publicKey !== "string" || decodeBase64(entry.publicKey)?.byteLength !== 32) {
      refuse("ANALYTICS_V2_CATALOG_TEST_KEYS_FORBIDDEN", ["file"]);
    }
    ids.add(entry.keyId);
    keys.push(Object.freeze({ keyId: entry.keyId, publicKey: entry.publicKey }));
  }
  // Disjoint from every code-pinned key (both channels) and the caller's pins, by id and by key.
  const pinned = [...CATALOG_KEY_CHANNELS.flatMap((channel) => catalogTrustedKeys(channel)), ...input.pinnedKeys];
  const pinnedIds = new Set(pinned.map((key) => key?.keyId));
  const pinnedPublicKeys = new Set(pinned.map((key) => key?.publicKey));
  if (keys.some((key) => pinnedIds.has(key.keyId) || pinnedPublicKeys.has(key.publicKey))) {
    refuse("ANALYTICS_V2_CATALOG_TEST_KEYS_FORBIDDEN", ["pinned"]);
  }
  return Object.freeze(keys) as CatalogTrustedKey[];
}
