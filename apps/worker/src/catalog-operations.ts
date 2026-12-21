/**
 * The catalog operations facade: status, load and pin for the operator CLI.
 *
 * OPS-ONLY. Its only runtime importer is the operator entry
 * (cloud-run/catalog-manifest-ops.mjs), through one literal dynamic import
 * (RT2 in scripts/catalog-manifest.check.mjs). It is outside the analytics
 * compute closure. `trustedKeys` and `capabilities` parameters exist for
 * synthetic tests; the operator entry never passes them, so trust always
 * comes from the code-pinned keys of the target's channel and capabilities
 * from this image (src/catalog-binding-capabilities.ts).
 *
 * PLAN, THEN APPLY. Every write is planned first, read-only, and applied only
 * with the exact plan hash. A plan hashes the observed state (head, pin event,
 * effective D2 selection, pending activations) and the request, never the
 * clock: an unrelated pin event or load, or an activation crossing between
 * plan and apply, changes the hash and the apply refuses
 * CATALOG_OPS_PLAN_CHANGED without writing. An apply takes the refresh's
 * advisory key as a transaction lock (refusing CATALOG_OPS_REFRESH_RUNNING if
 * a refresh holds it), locks the four catalog tables in SHARE ROW EXCLUSIVE
 * mode in a fixed order, recomputes the plan, acts, and re-reads the effective
 * selection before commit. A failed commit is CATALOG_OPS_COMMIT_UNCERTAIN:
 * the operator runs `status`, never a blind re-plan.
 *
 * READ COMMITTED APPLY. The recomputed plan sees every pin event and load
 * committed before the table lock is granted only because each statement
 * after the grant takes a fresh snapshot. withPostgresTransaction's default
 * sends a plain BEGIN, which inherits the session's, role's or database's
 * `default_transaction_isolation` (node-pg honours PGOPTIONS). Under
 * REPEATABLE READ or SERIALIZABLE the snapshot would be fixed by the advisory
 * try-lock, before the table lock, so a pin made outside the facade and
 * committed during the wait would stay invisible and the apply would write
 * over it. The apply therefore issues `SET TRANSACTION ISOLATION LEVEL READ
 * COMMITTED` as its first statement, before any statement that takes a
 * snapshot (the bounded-transaction SETs before it take none). Were a
 * snapshot ever taken first under another isolation, PostgreSQL would refuse
 * the SET (SQLSTATE 25001) and the apply would write nothing. Plans stay
 * REPEATABLE READ, read-only: one consistent view.
 *
 * RULES (S-OPS §4.3).
 * - D2: loading or pinning version 1 never changes what analytics read; it
 *   means the compiled catalog.
 * - Production never selects `latest_verified` and never uses reason
 *   `staging`; a version >= 2 is loaded in production only under an explicit
 *   `pinned` or `frozen` event, so a load never activates itself there.
 * - Elsewhere, a load whose effective change is not `none` (now, or at the
 *   candidate's activation under latest_verified) needs an explicit allowance.
 * - Rule B: any version >= 2 that is or can become effective needs every
 *   capability and the composed pre-flight (catalogManifestBindable).
 * - The effective change of a pin (advance, rollback, none) is computed apart
 *   from its reason, and the reason must agree with it; `frozen` may only hold
 *   or roll back, and leaving `frozen` needs an explicit unfreeze.
 * - A production selection change needs a shadow independently reproduced
 *   against this image and the retained snapshot. `changes` also needs explicit
 *   acceptance. Apply rechecks the snapshot under source and publication locks.
 *
 * CONTENT-FREE. Plans, outcomes and errors carry versions, digests, key ids,
 * instants, counts and closed codes: never envelope text, payloads, file
 * paths, URLs or key material.
 */

import {
  CATALOG_BASELINE_DIGEST,
  assertHostedCatalogAnchor,
  CATALOG_MAX_ENVELOPE_BYTES,
  CatalogManifestError,
  assertCatalogCompiledAssertions,
  assertCatalogManifestSuccessor,
  verifyCatalogEnvelope,
  webCryptoSha256Hex,
  type CatalogManifest,
  type CatalogTrustedKey,
} from "./catalog-manifest";
import { catalogTrustedKeys, type CatalogKeyChannel } from "./catalog-manifest-keys";
import {
  CATALOG_BINDING_CAPABILITIES,
  catalogManifestBindable,
  validCatalogBindingCapabilities,
  type CatalogBindingCapabilities,
} from "./catalog-binding-capabilities";
import { CATALOG_SIGNED_ENVELOPES } from "./catalog-signed-envelopes";
import {
  CATALOG_SHADOW_BINDABLE_VERDICTS,
  CATALOG_SHADOW_VERDICTS,
  catalogShadowBindingSha256,
  type CatalogShadowBindableVerdict,
} from "./catalog-shadow-binding";
import {
  CATALOG_PIN_MODES,
  CATALOG_PIN_REASONS,
  CATALOG_STORE_LOCK_TIMEOUT_MILLISECONDS,
  CATALOG_STORE_STATEMENT_TIMEOUT_MILLISECONDS,
  CatalogStoreError,
  catalogKeyChannelForTarget,
  catalogStoreTables,
  readCatalogPendingActivations,
  readCatalogSelection,
  readCatalogSelectionIdentity,
  readCatalogStoreHead,
  readCatalogStoreInventory,
  readCatalogVersionSelection,
  type CatalogOpsTarget,
  type CatalogPin,
  type CatalogPinMode,
  type CatalogPinReason,
  type CatalogStoreHead,
  type CatalogStoreInventory,
} from "./catalog-store-read";
import {
  COMPILED_CATALOG_INPUTS,
  compiledBaselineCatalogManifest,
  loadCatalogManifestInTransaction,
  setCatalogPin,
} from "./postgres-catalog-store";
import { canonicalJson } from "./canonical-json";
import { sha256Hex } from "./crypto";
import {
  PostgresStorageError,
  withPostgresRead,
  withPostgresTransaction,
  type PostgresClient,
  type PostgresPool,
} from "./postgres-client";
import {
  AnalyticsV2KernelError,
  analyticsV2BundledKernelIdentity,
  resolveAnalyticsV2Kernel,
  validAnalyticsV2KernelEntry,
  type AnalyticsV2KernelEntry,
  type AnalyticsV2KernelIdentity,
} from "./analytics-v2/kernel";

export const CATALOG_OPS_PLAN_METHOD = "catalog-ops-plan-v2" as const;
/** Equal to ANALYTICS_V2_REFRESH_LOCK_KEY (scripts/catalog-manifest.check.mjs RT4). */
export const CATALOG_OPS_REFRESH_LOCK_KEY = "analytics_v2_refresh" as const;
/** The public release site serves immutable signed catalog envelopes. */
export const CATALOG_FEED_IMMUTABLE_ORIGINS: readonly string[] = Object.freeze(["https://tibotattle.com"]);
export const CATALOG_FEED_PATH = /^\/catalog\/v1\/manifest-([1-9][0-9]{0,9})\.json$/u;
export const CATALOG_FEED_TIMEOUT_MILLISECONDS = 15_000;
export const CATALOG_FEED_USER_AGENT = "TiboTattle-Catalog/1" as const;

export const CATALOG_OPS_ERROR_CODES = Object.freeze([
  "CATALOG_OPS_ARGUMENT_INVALID",
  "CATALOG_OPS_CONFIRMATION_REQUIRED",
  "CATALOG_OPS_PLAN_CHANGED",
  "CATALOG_OPS_SOURCE_INVALID",
  "CATALOG_OPS_ENVELOPE_FILE_FORBIDDEN",
  "CATALOG_OPS_ENVELOPE_UNREADABLE",
  "CATALOG_OPS_ENVELOPE_UNSAFE",
  "CATALOG_OPS_BUNDLED_ENVELOPE_ABSENT",
  "CATALOG_OPS_FEED_ORIGIN_UNASSIGNED",
  "CATALOG_OPS_FEED_URL_INVALID",
  "CATALOG_OPS_FEED_FETCH_FAILED",
  "CATALOG_OPS_FEED_TOO_LARGE",
  "CATALOG_OPS_VERSION_MISMATCH",
  "CATALOG_OPS_LOAD_WOULD_CHANGE_EFFECTIVE",
  "CATALOG_OPS_EXPLICIT_PIN_REQUIRED",
  "CATALOG_OPS_PIN_REASON_INCONSISTENT",
  "CATALOG_OPS_FREEZE_WOULD_ADVANCE",
  "CATALOG_OPS_PIN_FROZEN",
  "CATALOG_OPS_PIN_TARGET_NOT_ACTIVE",
  "CATALOG_OPS_LATEST_VERIFIED_FORBIDDEN",
  "CATALOG_OPS_STAGING_REASON_FORBIDDEN",
  "CATALOG_OPS_SHADOW_BINDING_REQUIRED",
  "CATALOG_OPS_SHADOW_BINDING_MISMATCH",
  "CATALOG_OPS_SHADOW_VERDICT_NOT_BINDABLE",
  "CATALOG_OPS_SHADOW_ACCEPTANCE_REQUIRED",
  "CATALOG_OPS_BINDING_UNSUPPORTED",
  "CATALOG_OPS_STORE_ABSENT",
  "CATALOG_OPS_REFRESH_RUNNING",
  "CATALOG_OPS_COMMIT_UNCERTAIN",
  "CATALOG_OPS_KERNEL_UNREGISTERED",
  "CATALOG_OPS_RECOMPUTE_INVALID",
] as const);
export type CatalogOpsErrorCode = (typeof CATALOG_OPS_ERROR_CODES)[number];

export class CatalogOpsError extends Error {
  readonly code: CatalogOpsErrorCode;
  /** A closed detail (a pre-flight detail), never a value. */
  readonly detail: string | null;

  constructor(code: CatalogOpsErrorCode, detail: string | null = null) {
    super(code);
    this.name = "CatalogOpsError";
    this.code = code;
    this.detail = detail;
  }
}

function opsError(code: CatalogOpsErrorCode, detail: string | null = null): never {
  throw new CatalogOpsError(code, detail);
}

// ---------------------------------------------------------------------------
// Shapes
// ---------------------------------------------------------------------------

/** A D2 selection as an operator sees it. */
export interface CatalogEffective {
  readonly source: "compiled" | "manifest";
  readonly manifestVersion: number;
  /** null iff manifestVersion === 1. */
  readonly manifestDigest: string | null;
}

/** The observed state every plan hashes. */
export interface CatalogOpsState {
  readonly tablesPresent: boolean;
  readonly head: CatalogStoreHead | null;
  readonly pinEventNo: number | null;
  readonly pin: Readonly<CatalogPin>;
  readonly effective: CatalogEffective;
  readonly pendingActivations: readonly { readonly version: number; readonly activateAt: string }[];
}

export interface CatalogShadowEvidence {
  readonly bindingSha256: string;
  readonly verdict: CatalogShadowBindableVerdict;
  readonly reportSha256: string;
}

export interface CatalogPinRequest {
  readonly mode: CatalogPinMode;
  readonly version: number | null;
  readonly reason: CatalogPinReason;
  readonly unfreeze: boolean;
  readonly shadow: CatalogShadowEvidence | null;
  readonly acceptVerdict: "changes" | null;
}

export type CatalogEffectiveChange = "advance" | "rollback" | "none";

export interface CatalogLoadPlan {
  readonly command: "load";
  readonly planSha256: string;
  readonly before: CatalogOpsState;
  readonly candidate: {
    readonly version: number;
    readonly digest: string;
    readonly keyId: string;
    readonly publishedAt: string;
    readonly activateAt: string;
    readonly activeNow: boolean;
    readonly cards: number;
    readonly retractions: number;
    readonly schemaVersion: string;
  };
  readonly predicted: {
    readonly result: "load" | "already_loaded";
    readonly effectiveNow: CatalogEffective;
    readonly effectiveAtActivation: CatalogEffective;
    readonly effectiveChange: "none" | "now" | "at_activation";
  };
  readonly allowEffectiveChange: boolean;
}

export interface CatalogPinPlan {
  readonly command: "pin";
  readonly planSha256: string;
  readonly before: CatalogOpsState;
  readonly request: CatalogPinRequest;
  readonly predicted: {
    readonly result: "pin" | "noop";
    readonly effective: CatalogEffective;
    readonly effectiveChange: CatalogEffectiveChange;
    readonly futureActivations: readonly { readonly version: number; readonly activateAt: string }[];
  };
  readonly requires: { readonly shadowBinding: boolean; readonly unfreeze: boolean };
  readonly shadowStateSha256: string | null;
  readonly historicalChanges: boolean;
  readonly recompute: { readonly days: number; readonly sha256: string };
}

export interface CatalogLoadOutcome {
  readonly planSha256: string;
  readonly before: CatalogOpsState;
  readonly after: CatalogOpsState;
  readonly result: {
    readonly status: "loaded" | "already_loaded";
    readonly cardsAdded: number;
    readonly retractionsAdded: number;
  };
}

export interface CatalogPinOutcome {
  readonly planSha256: string;
  readonly before: CatalogOpsState;
  readonly after: CatalogOpsState;
  readonly result: { readonly status: "pinned" | "noop"; readonly eventNo: number | null };
}

export type CatalogOpsStatus = CatalogStoreInventory & {
  /** The effective registry: the kernel's when compiled; the verified row's otherwise (null if it does not verify). */
  readonly effectiveRegistrySha256: string | null;
  /** Current pin's queue only. Null means no pin or queue migrations unavailable. */
  readonly recompute: { readonly days: number; readonly completed: number; readonly pending: number;
    readonly attemptedPending: number } | null;
};

// ---------------------------------------------------------------------------
// Arguments
// ---------------------------------------------------------------------------

interface OpsContext {
  readonly schema: string;
  readonly target: CatalogOpsTarget;
  readonly channel: CatalogKeyChannel;
  readonly nowMs: number;
  readonly trustedKeys: readonly CatalogTrustedKey[];
  readonly capabilities: CatalogBindingCapabilities;
  readonly kernel: AnalyticsV2KernelEntry;
}

const SHA256 = /^[0-9a-f]{64}$/u;

function opsContext(o: {
  schema: string;
  target: CatalogOpsTarget;
  channel?: CatalogKeyChannel;
  nowMs: number;
  kernel: AnalyticsV2KernelEntry;
  trustedKeys?: readonly CatalogTrustedKey[];
  capabilities?: CatalogBindingCapabilities;
}): OpsContext {
  if (o === null || typeof o !== "object") opsError("CATALOG_OPS_ARGUMENT_INVALID");
  if (o.target !== null && o.target !== "production" && o.target !== "staging") opsError("CATALOG_OPS_ARGUMENT_INVALID");
  if (typeof o.nowMs !== "number" || !Number.isSafeInteger(o.nowMs) || o.nowMs < 0) opsError("CATALOG_OPS_ARGUMENT_INVALID");
  let channel: CatalogKeyChannel;
  let kernel: AnalyticsV2KernelEntry;
  let capabilities: CatalogBindingCapabilities;
  try {
    catalogStoreTables(o.schema);
    channel = catalogKeyChannelForTarget(o.target, o.channel);
    kernel = validAnalyticsV2KernelEntry(o.kernel);
    capabilities = validCatalogBindingCapabilities(o.capabilities ?? CATALOG_BINDING_CAPABILITIES);
  } catch {
    return opsError("CATALOG_OPS_ARGUMENT_INVALID");
  }
  const trustedKeys = o.trustedKeys ?? catalogTrustedKeys(channel);
  if (!Array.isArray(trustedKeys)) opsError("CATALOG_OPS_ARGUMENT_INVALID");
  return Object.freeze({ schema: o.schema, target: o.target, channel, nowMs: o.nowMs, trustedKeys, capabilities,
    kernel });
}

function validVersion(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1 && value <= 2_147_483_647;
}

function validPinRequest(value: unknown): CatalogPinRequest {
  const request = value as Record<string, unknown> | null;
  if (request === null || typeof request !== "object" || Array.isArray(request)
      || Object.keys(request).sort().join(",") !== "acceptVerdict,mode,reason,shadow,unfreeze,version"
      || !(CATALOG_PIN_MODES as readonly unknown[]).includes(request.mode)
      || !(CATALOG_PIN_REASONS as readonly unknown[]).includes(request.reason)
      || (request.version !== null && !validVersion(request.version))
      || (request.mode === "latest_verified") !== (request.version === null)
      || typeof request.unfreeze !== "boolean"
      || (request.acceptVerdict !== null && request.acceptVerdict !== "changes")) {
    return opsError("CATALOG_OPS_ARGUMENT_INVALID");
  }
  let shadow: CatalogShadowEvidence | null = null;
  if (request.shadow !== null) {
    const evidence = request.shadow as Record<string, unknown>;
    if (typeof evidence !== "object" || Array.isArray(evidence)
        || Object.keys(evidence).sort().join(",") !== "bindingSha256,reportSha256,verdict"
        || typeof evidence.bindingSha256 !== "string" || !SHA256.test(evidence.bindingSha256)
        || typeof evidence.reportSha256 !== "string" || !SHA256.test(evidence.reportSha256)
        || !(CATALOG_SHADOW_VERDICTS as readonly unknown[]).includes(evidence.verdict)) {
      return opsError("CATALOG_OPS_ARGUMENT_INVALID");
    }
    shadow = Object.freeze({ bindingSha256: evidence.bindingSha256, verdict: evidence.verdict as CatalogShadowBindableVerdict,
      reportSha256: evidence.reportSha256 });
  }
  if (request.acceptVerdict !== null && shadow === null) opsError("CATALOG_OPS_ARGUMENT_INVALID");
  return Object.freeze({
    mode: request.mode as CatalogPinMode,
    version: request.version as number | null,
    reason: request.reason as CatalogPinReason,
    unfreeze: request.unfreeze,
    shadow,
    acceptVerdict: request.acceptVerdict as "changes" | null,
  });
}

// ---------------------------------------------------------------------------
// State and rules
// ---------------------------------------------------------------------------

const COMPILED_EFFECTIVE: CatalogEffective = Object.freeze({ source: "compiled", manifestVersion: 1, manifestDigest: null });

function effectiveOf(version: number, digest: string | null): CatalogEffective {
  return version === 1 ? COMPILED_EFFECTIVE : Object.freeze({ source: "manifest", manifestVersion: version,
    manifestDigest: digest });
}

async function readOpsState(client: PostgresClient, schema: string, nowMs: number): Promise<CatalogOpsState> {
  const identity = await readCatalogSelectionIdentity({ client, schema, nowMs });
  const head = await readCatalogStoreHead({ client, schema });
  const pending = await readCatalogPendingActivations({ client, schema, nowMs });
  return Object.freeze({
    tablesPresent: identity.tablesPresent,
    head,
    pinEventNo: identity.pinEventNo,
    pin: identity.pin,
    effective: effectiveOf(identity.manifestVersion, identity.manifestDigest),
    pendingActivations: Object.freeze(pending.map((entry) => Object.freeze({ version: entry.version,
      activateAt: entry.activateAt }))),
  });
}

/** Rule B: a version >= 2 that is or can become effective must be bindable by this image. */
async function assertBindable(manifest: CatalogManifest, context: OpsContext): Promise<void> {
  const bindable = await catalogManifestBindable(manifest, { kernel: context.kernel, compiled: COMPILED_CATALOG_INPUTS,
    capabilities: context.capabilities });
  if (!bindable.ok) opsError("CATALOG_OPS_BINDING_UNSUPPORTED", bindable.detail);
}

/** The verified manifest of a stored version >= 2 (any fault propagates: tampered, untrusted, unsupported). */
async function storedManifest(client: PostgresClient, context: OpsContext, version: number): Promise<{
  manifest: CatalogManifest; digest: string; active: boolean;
}> {
  const selection = await readCatalogVersionSelection({ client, schema: context.schema,
    trustedKeys: context.trustedKeys, version, nowMs: context.nowMs });
  if (selection.verified === null) return opsError("CATALOG_OPS_ARGUMENT_INVALID");
  return { manifest: selection.verified.manifest, digest: selection.verified.digest, active: selection.active };
}

/**
 * The stored version 1 as a successor's predecessor: the read checks its
 * digest column against the baseline (never parsing it), so its content is
 * the compiled baseline projection, byte for byte.
 */
async function baselineManifest(client: PostgresClient, context: OpsContext): Promise<{
  manifest: CatalogManifest; digest: string;
}> {
  const selection = await readCatalogVersionSelection({ client, schema: context.schema,
    trustedKeys: context.trustedKeys, version: 1, nowMs: context.nowMs });
  if (!selection.loaded) throw new CatalogStoreError("CATALOG_STORE_TAMPERED");
  return { manifest: compiledBaselineCatalogManifest(), digest: CATALOG_BASELINE_DIGEST };
}

function planHash(command: "load" | "pin", context: OpsContext, parts: readonly unknown[]): Promise<string> {
  return sha256Hex(canonicalJson([CATALOG_OPS_PLAN_METHOD, command, context.target, context.channel, context.schema,
    ...parts]));
}

// ---------------------------------------------------------------------------
// Load
// ---------------------------------------------------------------------------

interface LoadInputs {
  envelopeText: string;
  expectedVersion: number;
  allowEffectiveChange: boolean;
}

async function computeLoadPlan(client: PostgresClient, context: OpsContext, inputs: LoadInputs): Promise<CatalogLoadPlan> {
  if (typeof inputs.envelopeText !== "string" || !validVersion(inputs.expectedVersion)
      || typeof inputs.allowEffectiveChange !== "boolean") {
    opsError("CATALOG_OPS_ARGUMENT_INVALID");
  }
  // 1. The envelope, completely, against the channel's pins; then this build's compiled assertions.
  const candidate = await verifyCatalogEnvelope(inputs.envelopeText, { trustedKeys: context.trustedKeys });
  assertHostedCatalogAnchor(candidate);
  if (candidate.version !== inputs.expectedVersion) opsError("CATALOG_OPS_VERSION_MISMATCH");
  assertCatalogCompiledAssertions(candidate.manifest, COMPILED_CATALOG_INPUTS);
  // 2. The store.
  const before = await readOpsState(client, context.schema, context.nowMs);
  if (!before.tablesPresent) opsError("CATALOG_OPS_STORE_ABSENT");
  // 3. Continuity, exactly as the loader will check it under its lock.
  const version = candidate.version;
  let result: "load" | "already_loaded";
  if (before.head !== null && version <= before.head.version) {
    const stored = await readCatalogVersionSelection({ client, schema: context.schema,
      trustedKeys: context.trustedKeys, version, nowMs: context.nowMs });
    const storedDigest = version === 1 ? CATALOG_BASELINE_DIGEST : stored.manifestDigest;
    if (!stored.loaded) throw new CatalogStoreError("CATALOG_STORE_TAMPERED");
    if (storedDigest !== candidate.digest) throw new CatalogStoreError("CATALOG_VERSION_CONFLICT");
    result = "already_loaded";
  } else {
    if (before.head === null ? version !== 1 && version !== 3 : version !== before.head.version + 1) {
      throw new CatalogManifestError("CATALOG_VERSION_GAP", "version");
    }
    if (before.head === null) {
      if (version === 1 && candidate.digest !== CATALOG_BASELINE_DIGEST) throw new CatalogStoreError("CATALOG_BASELINE_MISMATCH");
    } else {
      const held = before.head.version === 1
        ? await baselineManifest(client, context)
        : await storedManifest(client, context, before.head.version);
      await assertCatalogManifestSuccessor({ held: held.manifest, heldDigest: held.digest, next: candidate.manifest,
        digest: webCryptoSha256Hex });
    }
    result = "load";
  }
  // 4. The effective change: version 1 never changes it (D2); a version >= 2
  //    under latest_verified becomes effective now, or at its activation.
  const activeNow = Date.parse(candidate.manifest.activateAt) <= context.nowMs;
  const candidateEffective = effectiveOf(version, candidate.digest);
  let effectiveChange: "none" | "now" | "at_activation" = "none";
  if (result === "load" && version >= 2 && before.pin.mode === "latest_verified") {
    effectiveChange = activeNow ? "now" : "at_activation";
  }
  // 5. Production: a version >= 2 is loaded only under an explicit pinned or frozen event.
  const safeBootstrap = before.head === null && version === 3 && before.pinEventNo === null
    && before.pin.mode === "pinned" && before.pin.version === 1;
  if (result === "load" && version >= 3 && !safeBootstrap
      && (before.pinEventNo === null || before.pin.mode === "latest_verified")) {
    opsError("CATALOG_OPS_EXPLICIT_PIN_REQUIRED");
  }
  if (context.target === "production" && result === "load" && version >= 2
      && !safeBootstrap && (before.pinEventNo === null || before.pin.mode === "latest_verified")) {
    opsError("CATALOG_OPS_EXPLICIT_PIN_REQUIRED");
  }
  // 6. Elsewhere: an effective change is explicit, and bindable here.
  if (effectiveChange !== "none") {
    if (!inputs.allowEffectiveChange) opsError("CATALOG_OPS_LOAD_WOULD_CHANGE_EFFECTIVE");
    await assertBindable(candidate.manifest, context);
  }
  const manifest = candidate.manifest;
  const plan = {
    command: "load" as const,
    before,
    candidate: Object.freeze({
      version,
      digest: candidate.digest,
      keyId: candidate.keyId,
      publishedAt: manifest.publishedAt,
      activateAt: manifest.activateAt,
      activeNow,
      cards: manifest.priceCards.length,
      retractions: manifest.retractions.length,
      schemaVersion: manifest.schemaVersion,
    }),
    predicted: Object.freeze({
      result,
      effectiveNow: effectiveChange === "now" ? candidateEffective : before.effective,
      effectiveAtActivation: effectiveChange === "none" ? before.effective : candidateEffective,
      effectiveChange,
    }),
    allowEffectiveChange: inputs.allowEffectiveChange,
  };
  const planSha256 = await planHash("load", context, [plan.before, plan.candidate, plan.predicted,
    plan.allowEffectiveChange]);
  return Object.freeze({ command: plan.command, planSha256, before: plan.before, candidate: plan.candidate,
    predicted: plan.predicted, allowEffectiveChange: plan.allowEffectiveChange });
}

// ---------------------------------------------------------------------------
// Pin
// ---------------------------------------------------------------------------

interface VerifiedShadow {
  readonly reportSha256: string;
  readonly verdict: CatalogShadowBindableVerdict;
  readonly stateSha256: string | null;
  readonly historicalChanges: boolean;
}

/** Carry unfinished work into every new pin. A changed selection also
 * schedules every retained published day, including days with only formerly
 * unknown models. Refuse oversized sets instead of silently truncating them.
 */
async function catalogRecomputeDays(client: PostgresClient, schema: string, currentEvent: number | null,
  includePublished: boolean): Promise<string[]> {
  catalogStoreTables(schema); // Validate the identifier before interpolation.
  const s = `"${schema}"`;
  const result = await client.query<{ day: string }>(
    `SELECT day::text FROM (
      (SELECT d.day FROM ${s}.catalog_recompute_days d
       LEFT JOIN ${s}.catalog_recompute_completions c ON c.event_no=d.event_no AND c.day=d.day
       WHERE d.event_no=$2::bigint AND c.event_no IS NULL ORDER BY d.day LIMIT 4097)
      UNION
      (SELECT day FROM ${s}.analytics_v2_published_daily WHERE $1::boolean ORDER BY day LIMIT 4097)
    ) pending ORDER BY day LIMIT 4097`, [includePublished, currentEvent]);
  const days = result.rows.map((row) => row.day);
  if (days.length > 4096 || days.some((day) => !/^\d{4}-\d{2}-\d{2}$/u.test(day))
      || new Set(days).size !== days.length) return opsError("CATALOG_OPS_SHADOW_BINDING_MISMATCH");
  return days;
}

/** Read only the current pin's queue. Bound the scan even if a malformed
 * queue was inserted outside the operations facade. No dates leave this read. */
async function catalogRecomputeStatus(client: PostgresClient, schema: string, eventNo: number | null) {
  if (eventNo === null) return null;
  catalogStoreTables(schema);
  const s = `"${schema}"`;
  const presence = await client.query<{ present: boolean }>(`SELECT
    to_regclass($1) IS NOT NULL AND to_regclass($2) IS NOT NULL AND to_regclass($3) IS NOT NULL AS present`,
  [`${schema}.catalog_recompute_days`, `${schema}.catalog_recompute_completions`, `${schema}.catalog_recompute_attempts`]);
  if (presence.rows[0]?.present !== true) return null;
  const result = await client.query<{ days: number; completed: number; attempted_pending: number }>(`WITH queue AS (
    SELECT day FROM ${s}.catalog_recompute_days WHERE event_no=$1::bigint ORDER BY day LIMIT 4097
  ) SELECT count(*)::int AS days,
    count(*) FILTER (WHERE EXISTS (SELECT 1 FROM ${s}.catalog_recompute_completions c
      WHERE c.event_no=$1::bigint AND c.day=q.day))::int AS completed,
    count(*) FILTER (WHERE NOT EXISTS (SELECT 1 FROM ${s}.catalog_recompute_completions c
      WHERE c.event_no=$1::bigint AND c.day=q.day) AND EXISTS (SELECT 1 FROM ${s}.catalog_recompute_attempts a
      WHERE a.event_no=$1::bigint AND a.day=q.day))::int AS attempted_pending FROM queue q`, [eventNo]);
  const row = result.rows[0];
  if (!row || !Number.isSafeInteger(row.days) || row.days < 0 || row.days > 4096
      || !Number.isSafeInteger(row.completed) || row.completed < 0 || row.completed > row.days
      || !Number.isSafeInteger(row.attempted_pending) || row.attempted_pending < 0
      || row.attempted_pending > row.days - row.completed) return opsError("CATALOG_OPS_RECOMPUTE_INVALID");
  return Object.freeze({ days: row.days, completed: row.completed, pending: row.days - row.completed,
    attemptedPending: row.attempted_pending });
}

/** Reproduce the supplied report against a read-only snapshot with this
 * image's actual candidate binder. Hashes alone cannot prove an examination.
 */
async function verifyShadow(client: PostgresClient, pool: PostgresPool, context: OpsContext,
  effective: CatalogEffective): Promise<VerifiedShadow> {
  try {
    const from = await readCatalogSelection({ client, schema: context.schema, trustedKeys: context.trustedKeys,
      nowMs: context.nowMs });
    const candidate = await readCatalogVersionSelection({ client, schema: context.schema,
      trustedKeys: context.trustedKeys, nowMs: context.nowMs, version: effective.manifestVersion });
    if (candidate.manifestDigest !== effective.manifestDigest) return opsError("CATALOG_OPS_SHADOW_BINDING_MISMATCH");
    const request = await import("./analytics-v2/catalog-binding-request");
    const binder = request.createAnalyticsV2CatalogBinder("shadow", { capabilities: context.capabilities });
    const fromDelta = await request.analyticsV2CatalogDeltaForSelection(from);
    const bound = await binder.bindCatalog(candidate);
    const candidateDelta = bound.delta;
    const shadow = await import("./analytics-v2/catalog-shadow");
    let examination;
    if (fromDelta.length > 0 || candidateDelta.length > 0) {
      const examine = await import("./analytics-v2/catalog-shadow-examine");
      examination = await examine.examineAnalyticsCatalogShadow({ pool, client, schema: context.schema,
        nowMs: context.nowMs }, examine.catalogShadowChangedModels(from, candidate), shadow.ANALYTICS_CATALOG_SHADOW_LIMITS.publishedDays,
        examine.catalogShadowPreviewChanged(from, candidate));
    }
    const core = await shadow.computeAnalyticsCatalogShadow({ kernelId: context.kernel.kernelId,
      from, candidate, fromDelta, candidateDelta, maxPublishedDays: shadow.ANALYTICS_CATALOG_SHADOW_LIMITS.publishedDays,
      examination });
    if (!core.complete || !(CATALOG_SHADOW_BINDABLE_VERDICTS as readonly string[]).includes(core.verdict)) {
      return opsError("CATALOG_OPS_SHADOW_VERDICT_NOT_BINDABLE");
    }
    const reportSha256 = await import("./catalog-shadow-binding").then((m) => m.catalogShadowReportSha256(core));
    return Object.freeze({ reportSha256, verdict: core.verdict as CatalogShadowBindableVerdict,
      stateSha256: examination?.stateSha256 ?? null, historicalChanges: (examination?.changed ?? 0) > 0 });
  } catch (error) {
    if (error instanceof CatalogOpsError) throw error;
    return opsError("CATALOG_OPS_SHADOW_BINDING_MISMATCH");
  }
}

async function computePinPlan(client: PostgresClient, context: OpsContext, value: unknown, pool: PostgresPool,
  verifiedShadow?: VerifiedShadow): Promise<CatalogPinPlan> {
  const request = validPinRequest(value);
  const production = context.target === "production";
  // 1. The store.
  const before = await readOpsState(client, context.schema, context.nowMs);
  if (!before.tablesPresent) opsError("CATALOG_OPS_STORE_ABSENT");
  // 2. Production never selects latest_verified and never uses reason staging.
  if (request.mode === "latest_verified") opsError("CATALOG_OPS_LATEST_VERIFIED_FORBIDDEN");
  if (production && request.reason === "staging") opsError("CATALOG_OPS_STAGING_REASON_FORBIDDEN");
  // 3 and 4. The target and the predicted effective selection at now (D2).
  let effective: CatalogEffective;
  let effectiveManifest: CatalogManifest | null = null;
  if (request.version !== null) {
    let selection;
    try {
      selection = await readCatalogVersionSelection({ client, schema: context.schema, trustedKeys: context.trustedKeys,
        version: request.version, nowMs: context.nowMs });
    } catch (error) {
      if (error instanceof CatalogStoreError && error.code === "CATALOG_STORE_VERSION_UNKNOWN") {
        throw new CatalogStoreError("CATALOG_PIN_VERSION_UNKNOWN");
      }
      throw error;
    }
    if (!selection.loaded) throw new CatalogStoreError("CATALOG_PIN_VERSION_UNKNOWN");
    if (!selection.active) opsError("CATALOG_OPS_PIN_TARGET_NOT_ACTIVE");
    effective = effectiveOf(request.version, selection.manifestDigest);
    effectiveManifest = selection.verified?.manifest ?? null;
  } else {
    // latest_verified: the highest active version. Loads are contiguous and
    // activation is monotone, so it is the head minus the pending versions.
    const highestActive = (before.head?.version ?? 0) - before.pendingActivations.length;
    if (highestActive >= 2) {
      const stored = await storedManifest(client, context, highestActive);
      effective = effectiveOf(highestActive, stored.digest);
      effectiveManifest = stored.manifest;
    } else {
      if (highestActive === 1) await baselineManifest(client, context);
      effective = COMPILED_EFFECTIVE;
    }
  }
  const from = before.effective.manifestVersion;
  const effectiveChange: CatalogEffectiveChange = effective.manifestVersion > from ? "advance"
    : effective.manifestVersion < from ? "rollback" : "none";
  // 5. Check the selected version. Explicit pins never activate pending releases.
  const futureActivations = Object.freeze([]);
  if (effectiveManifest !== null) await assertBindable(effectiveManifest, context);
  // 7. The reason must agree with the effective change, whatever the mode.
  if ((request.reason === "freeze") !== (request.mode === "frozen")) opsError("CATALOG_OPS_PIN_REASON_INCONSISTENT");
  if (request.mode === "frozen") {
    if (effectiveChange === "advance") opsError("CATALOG_OPS_FREEZE_WOULD_ADVANCE");
  } else if (request.reason !== "staging") {
    const expected: Record<CatalogEffectiveChange, CatalogPinReason> = { advance: "advance", rollback: "rollback",
      none: "release" };
    if (request.reason !== expected[effectiveChange]) opsError("CATALOG_OPS_PIN_REASON_INCONSISTENT");
  }
  // 8. Leaving a frozen pin is explicit.
  const currentFrozen = before.pinEventNo !== null && before.pin.mode === "frozen";
  const same = before.pinEventNo !== null && before.pin.mode === request.mode && before.pin.version === request.version;
  if (request.unfreeze && !currentFrozen) opsError("CATALOG_OPS_ARGUMENT_INVALID");
  const unfreeze = currentFrozen && !same;
  if (unfreeze && !request.unfreeze) opsError("CATALOG_OPS_PIN_FROZEN");
  // 9. The shadow gate: every production advance; a supplied shadow must always match.
  const shadowBinding = production && effectiveChange !== "none";
  if (shadowBinding && request.shadow === null) opsError("CATALOG_OPS_SHADOW_BINDING_REQUIRED");
  if (request.shadow !== null) {
    const { verdict, reportSha256, bindingSha256 } = request.shadow;
    if (!(CATALOG_SHADOW_BINDABLE_VERDICTS as readonly string[]).includes(verdict)) {
      opsError("CATALOG_OPS_SHADOW_VERDICT_NOT_BINDABLE");
    }
    if (verdict === "changes" && request.acceptVerdict !== "changes") opsError("CATALOG_OPS_SHADOW_ACCEPTANCE_REQUIRED");
    const expected = await catalogShadowBindingSha256({ schema: context.schema, kernelId: context.kernel.kernelId,
      from: before.effective, candidate: effective, verdict, reportSha256 });
    if (bindingSha256 !== expected) opsError("CATALOG_OPS_SHADOW_BINDING_MISMATCH");
    verifiedShadow ??= await verifyShadow(client, pool, context, effective);
    if (verifiedShadow.reportSha256 !== reportSha256 || verifiedShadow.verdict !== verdict) {
      opsError("CATALOG_OPS_SHADOW_BINDING_MISMATCH");
    }
  }
  // 10. The same (mode, version) under an explicit event writes nothing.
  const predicted = Object.freeze({
    result: same ? "noop" as const : "pin" as const,
    effective,
    effectiveChange,
    futureActivations,
  });
  const shadowStateSha256 = verifiedShadow?.stateSha256 ?? null;
  const historicalChanges = verifiedShadow?.historicalChanges ?? false;
  const days = same ? [] : await catalogRecomputeDays(client, context.schema, before.pinEventNo, effectiveChange !== "none");
  const recompute = Object.freeze({ days: days.length, sha256: await sha256Hex(canonicalJson(days)) });
  const planSha256 = await planHash("pin", context, [before, request, predicted, shadowStateSha256, historicalChanges, recompute]);
  return Object.freeze({ command: "pin", planSha256, before, request, predicted,
    requires: Object.freeze({ shadowBinding, unfreeze }), shadowStateSha256, historicalChanges, recompute });
}

// ---------------------------------------------------------------------------
// Transactions
// ---------------------------------------------------------------------------

function preserveOpsError(error: unknown): Error | null {
  return error instanceof CatalogOpsError || error instanceof CatalogStoreError
    || error instanceof CatalogManifestError ? error : null;
}

function readTransaction<T>(pool: PostgresPool, operation: string, work: (client: PostgresClient) => Promise<T>) {
  return withPostgresRead(pool, work, {
    operation,
    statementTimeoutMilliseconds: CATALOG_STORE_STATEMENT_TIMEOUT_MILLISECONDS,
    lockTimeoutMilliseconds: CATALOG_STORE_LOCK_TIMEOUT_MILLISECONDS,
    preserveSafeError: preserveOpsError,
  });
}

/**
 * The apply transaction: READ COMMITTED whatever the session default (see
 * READ COMMITTED APPLY in the module header), the refresh's advisory key
 * (never waited for), the four catalog tables in SHARE ROW EXCLUSIVE mode in
 * a fixed order, then the caller's work. A failed commit is
 * CATALOG_OPS_COMMIT_UNCERTAIN.
 */
async function applyTransaction<T>(pool: PostgresPool, operation: string, schema: string,
  work: (client: PostgresClient) => Promise<T>): Promise<T> {
  const sql = catalogStoreTables(schema);
  try {
    return await withPostgresTransaction(pool, async (client) => {
      // First, before any snapshot-taking statement: a plain BEGIN inherits default_transaction_isolation.
      await client.query("SET TRANSACTION ISOLATION LEVEL READ COMMITTED");
      const lock = await client.query<{ acquired: boolean }>(
        "SELECT pg_try_advisory_xact_lock(hashtext($1)) AS acquired", [CATALOG_OPS_REFRESH_LOCK_KEY]);
      if (lock.rows[0]?.acquired !== true) opsError("CATALOG_OPS_REFRESH_RUNNING");
      const present = await client.query<{ present: boolean }>(
        "SELECT pg_catalog.to_regclass($1) IS NOT NULL AS present", [sql.regclass]);
      if (present.rows[0]?.present !== true) opsError("CATALOG_OPS_STORE_ABSENT");
      await client.query(`LOCK TABLE ${sql.manifests}, ${sql.cards}, ${sql.retractions}, ${sql.pinEvents}
        IN SHARE ROW EXCLUSIVE MODE`);
      return work(client);
    }, {
      operation,
      statementTimeoutMilliseconds: CATALOG_STORE_STATEMENT_TIMEOUT_MILLISECONDS,
      lockTimeoutMilliseconds: CATALOG_STORE_LOCK_TIMEOUT_MILLISECONDS,
      preserveSafeError: preserveOpsError,
    });
  } catch (error) {
    if (error instanceof PostgresStorageError && error.operation === `${operation}.commit`) {
      return opsError("CATALOG_OPS_COMMIT_UNCERTAIN");
    }
    throw error;
  }
}

function sameEffective(left: CatalogEffective, right: CatalogEffective): boolean {
  return canonicalJson(left) === canonicalJson(right);
}

function validPlanHash(value: unknown): string {
  if (typeof value !== "string" || !SHA256.test(value)) return opsError("CATALOG_OPS_ARGUMENT_INVALID");
  return value;
}

// ---------------------------------------------------------------------------
// Public entry points
// ---------------------------------------------------------------------------

/** The store inventory and the effective registry identity (compiled -> the kernel's). Read-only. */
export function catalogOpsStatus(pool: PostgresPool, o: {
  schema: string;
  channel: CatalogKeyChannel;
  nowMs: number;
  historyLimit: number;
  kernel: AnalyticsV2KernelEntry;
  trustedKeys?: readonly CatalogTrustedKey[];
}): Promise<CatalogOpsStatus> {
  const context = opsContext({ ...o, target: null });
  return readTransaction(pool, "catalog_ops.status", async (client) => {
    const inventory = await readCatalogStoreInventory({ client, schema: context.schema,
      trustedKeys: context.trustedKeys, nowMs: context.nowMs, historyLimit: o.historyLimit });
    const effective = inventory.effective;
    const effectiveRegistrySha256 = effective.compiledReason !== null ? context.kernel.priceRegistrySha256
      : inventory.versions.find((entry) => entry.version === effective.manifestVersion)?.registrySha256 ?? null;
    const recompute = await catalogRecomputeStatus(client, context.schema, inventory.pinEventNo);
    return Object.freeze({ ...inventory, effectiveRegistrySha256, recompute });
  });
}

type LoadOptions = LoadInputs & {
  schema: string;
  target: CatalogOpsTarget;
  channel?: CatalogKeyChannel;
  nowMs: number;
  kernel: AnalyticsV2KernelEntry;
  trustedKeys?: readonly CatalogTrustedKey[];
  capabilities?: CatalogBindingCapabilities;
};

/** Plan a load (read-only). */
export function planCatalogManifestLoad(pool: PostgresPool, o: LoadOptions): Promise<CatalogLoadPlan> {
  const context = opsContext(o);
  return readTransaction(pool, "catalog_ops.plan_load", (client) => computeLoadPlan(client, context, o));
}

/** Apply a load planned with exactly `expectedPlanSha256`. */
export function applyCatalogManifestLoad(pool: PostgresPool,
  o: LoadOptions & { expectedPlanSha256: string }): Promise<CatalogLoadOutcome> {
  const context = opsContext(o);
  const expected = validPlanHash(o.expectedPlanSha256);
  return applyTransaction(pool, "catalog_ops.apply_load", context.schema, async (client) => {
    const plan = await computeLoadPlan(client, context, o);
    if (plan.planSha256 !== expected) opsError("CATALOG_OPS_PLAN_CHANGED");
    let cardsAdded = 0;
    let retractionsAdded = 0;
    if (plan.predicted.result === "load") {
      const receipt = await loadCatalogManifestInTransaction({ client, schema: context.schema,
        envelopeText: o.envelopeText, trustedKeys: context.trustedKeys });
      if (receipt.status !== "loaded") opsError("CATALOG_OPS_PLAN_CHANGED");
      cardsAdded = receipt.cardsAdded;
      retractionsAdded = receipt.retractionsAdded;
    }
    const after = await readOpsState(client, context.schema, context.nowMs);
    if (!sameEffective(after.effective, plan.predicted.effectiveNow)) opsError("CATALOG_OPS_PLAN_CHANGED");
    return Object.freeze({ planSha256: plan.planSha256, before: plan.before, after,
      result: Object.freeze({ status: plan.predicted.result === "load" ? "loaded" as const : "already_loaded" as const,
        cardsAdded, retractionsAdded }) });
  });
}

type PinOptions = {
  schema: string;
  target: CatalogOpsTarget;
  channel?: CatalogKeyChannel;
  nowMs: number;
  request: CatalogPinRequest;
  kernel: AnalyticsV2KernelEntry;
  trustedKeys?: readonly CatalogTrustedKey[];
  capabilities?: CatalogBindingCapabilities;
};

/** Plan a pin (read-only). */
export function planCatalogPin(pool: PostgresPool, o: PinOptions): Promise<CatalogPinPlan> {
  const context = opsContext(o);
  return readTransaction(pool, "catalog_ops.plan_pin", (client) => computePinPlan(client, context, o.request, pool));
}

/** Apply a pin planned with exactly `expectedPlanSha256`; a noop writes nothing. */
export async function applyCatalogPin(pool: PostgresPool,
  o: PinOptions & { expectedPlanSha256: string }): Promise<CatalogPinOutcome> {
  const context = opsContext(o);
  const expected = validPlanHash(o.expectedPlanSha256);
  // The expensive source reconstruction runs in a read-only snapshot before
  // acquiring write locks. The exact source fingerprint is checked under
  // locks below, so a changed input cannot reuse the reviewed result.
  const reviewed = await planCatalogPin(pool, o);
  if (reviewed.planSha256 !== expected) opsError("CATALOG_OPS_PLAN_CHANGED");
  return applyTransaction(pool, "catalog_ops.apply_pin", context.schema, async (client) => {
    if (reviewed.shadowStateSha256 !== null) {
      const state = await import("./analytics-v2/catalog-shadow-state");
      await state.lockCatalogShadowSources(client, context.schema);
      if (await state.readCatalogShadowState(client, context.schema, context.nowMs) !== reviewed.shadowStateSha256) {
        opsError("CATALOG_OPS_PLAN_CHANGED");
      }
    }
    const verifiedShadow = reviewed.request.shadow === null ? undefined : {
      reportSha256: reviewed.request.shadow.reportSha256, verdict: reviewed.request.shadow.verdict,
      stateSha256: reviewed.shadowStateSha256, historicalChanges: reviewed.historicalChanges,
    };
    const plan = await computePinPlan(client, context, o.request, pool, verifiedShadow);
    if (plan.planSha256 !== expected) opsError("CATALOG_OPS_PLAN_CHANGED");
    if (plan.predicted.result === "pin") {
      await setCatalogPin({ client, schema: context.schema, mode: plan.request.mode, version: plan.request.version,
        reason: plan.request.reason });
    }
    const after = await readOpsState(client, context.schema, context.nowMs);
    if (!sameEffective(after.effective, plan.predicted.effective)
        || (plan.predicted.result === "noop") !== (after.pinEventNo === plan.before.pinEventNo)) {
      opsError("CATALOG_OPS_PLAN_CHANGED");
    }
    if (plan.predicted.result === "pin") {
      if (after.pinEventNo === null) opsError("CATALOG_OPS_PLAN_CHANGED");
      const days = await catalogRecomputeDays(client, context.schema, plan.before.pinEventNo, plan.predicted.effectiveChange !== "none");
      if (days.length !== plan.recompute.days || await sha256Hex(canonicalJson(days)) !== plan.recompute.sha256) {
        opsError("CATALOG_OPS_PLAN_CHANGED");
      }
      const s = `"${context.schema}"`;
      if (days.length > 0) await client.query(
        `INSERT INTO ${s}.catalog_recompute_days(event_no,day) SELECT $1::bigint, day FROM unnest($2::date[]) AS day`,
        [after.pinEventNo, days]);
      if (plan.historicalChanges && plan.request.shadow?.verdict === "changes" && plan.request.acceptVerdict === "changes") {
        await client.query(`INSERT INTO ${s}.catalog_public_disclosures(event_no,manifest_version,report_sha256,kind)
          VALUES($1,$2,$3,'historical_catalog_correction')`,
        [after.pinEventNo, after.effective.manifestVersion, plan.request.shadow.reportSha256]);
      }
    }
    return Object.freeze({ planSha256: plan.planSha256, before: plan.before, after,
      result: Object.freeze({ status: plan.predicted.result === "pin" ? "pinned" as const : "noop" as const,
        eventNo: after.pinEventNo }) });
  });
}

/** The registry entry naming this bundle's kernel; CATALOG_OPS_KERNEL_UNREGISTERED otherwise. */
export function resolveBundledCatalogKernel(
  identity: AnalyticsV2KernelIdentity | null = analyticsV2BundledKernelIdentity(),
): AnalyticsV2KernelEntry {
  try {
    return resolveAnalyticsV2Kernel(identity);
  } catch (error) {
    if (error instanceof AnalyticsV2KernelError) return opsError("CATALOG_OPS_KERNEL_UNREGISTERED");
    throw error;
  }
}

/** The owner-signed envelope this image carries for (channel, version); CATALOG_OPS_BUNDLED_ENVELOPE_ABSENT otherwise. */
export function bundledSignedEnvelope(channel: CatalogKeyChannel, version: number): string {
  if ((channel !== "production" && channel !== "staging") || !validVersion(version)) {
    opsError("CATALOG_OPS_ARGUMENT_INVALID");
  }
  const envelope = CATALOG_SIGNED_ENVELOPES[channel][version];
  if (typeof envelope !== "string") opsError("CATALOG_OPS_BUNDLED_ENVELOPE_ABSENT");
  return envelope;
}

/**
 * Fetch version `expectedVersion` from an assigned immutable feed origin:
 * `https:` only, no credentials, query or fragment, path
 * `/catalog/v1/manifest-<N>.json` with N = expectedVersion; then no redirect,
 * no credentials, one User-Agent header, a 15 s abort and a streamed 1 MiB
 * cap. Every refusal before the request is made without calling `fetch`. The
 * text is untrusted: the load verifies it against the pinned keys.
 */
export async function fetchImmutableCatalogEnvelope(url: string, expectedVersion: number, {
  fetch: fetchImplementation = globalThis.fetch,
  timeoutMs = CATALOG_FEED_TIMEOUT_MILLISECONDS,
  origins = CATALOG_FEED_IMMUTABLE_ORIGINS,
}: {
  fetch?: typeof fetch;
  timeoutMs?: number;
  origins?: readonly string[];
} = {}): Promise<string> {
  if (!validVersion(expectedVersion) || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 60_000
      || !Array.isArray(origins) || typeof fetchImplementation !== "function") {
    opsError("CATALOG_OPS_ARGUMENT_INVALID");
  }
  let parsed: URL;
  try {
    if (typeof url !== "string" || url.includes("?") || url.includes("#")) throw new TypeError("invalid");
    parsed = new URL(url);
  } catch {
    return opsError("CATALOG_OPS_FEED_URL_INVALID");
  }
  const path = CATALOG_FEED_PATH.exec(parsed.pathname);
  if (parsed.protocol !== "https:" || parsed.username !== "" || parsed.password !== "" || parsed.search !== ""
      || parsed.hash !== "" || path === null || Number(path[1]) !== expectedVersion) {
    opsError("CATALOG_OPS_FEED_URL_INVALID");
  }
  if (origins.length === 0) opsError("CATALOG_OPS_FEED_ORIGIN_UNASSIGNED");
  if (!origins.includes(parsed.origin)) opsError("CATALOG_OPS_FEED_URL_INVALID");
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    // `credentials` is a Node (undici) fetch option the Worker typings do not declare.
    const init = { method: "GET", redirect: "error", credentials: "omit",
      headers: { "User-Agent": CATALOG_FEED_USER_AGENT }, signal: controller.signal };
    let response: Response;
    try {
      response = await fetchImplementation(parsed.href, init as RequestInit);
    } catch {
      return opsError("CATALOG_OPS_FEED_FETCH_FAILED");
    }
    if (!response.ok || response.body === null) opsError("CATALOG_OPS_FEED_FETCH_FAILED");
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > CATALOG_MAX_ENVELOPE_BYTES) {
          await reader.cancel().catch(() => undefined);
          opsError("CATALOG_OPS_FEED_TOO_LARGE");
        }
        chunks.push(value);
      }
    } catch (error) {
      if (error instanceof CatalogOpsError) throw error;
      return opsError("CATALOG_OPS_FEED_FETCH_FAILED");
    }
    const bytes = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    try {
      return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    } catch {
      return opsError("CATALOG_OPS_FEED_FETCH_FAILED");
    }
  } finally {
    clearTimeout(timer);
  }
}
