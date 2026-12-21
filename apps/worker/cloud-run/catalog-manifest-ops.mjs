#!/usr/bin/env node

/**
 * catalog-manifest-ops: the operator command for the server catalog store
 * (S-OPS B, build entry "catalog-manifest-ops" -> dist/catalog-manifest-ops.mjs).
 *
 *   status  the stored versions, the pin and its history, the effective D2
 *           selection and its registry identity. Reads only.
 *   load    load one signed envelope (bundled in the image, a local file, or
 *           an assigned immutable feed URL).
 *   pin     append one explicit pin event (pinned or frozen).
 *
 * PLAN, THEN APPLY. `load` and `pin` run `--mode=plan` by default, which only
 * reads. `--mode=apply` needs the exact plan hash a plan printed and a
 * `--confirm-target` equal to the job's target (`test` when there is none):
 * the apply re-plans under the catalog table locks and writes nothing when
 * the store changed. Every rule (D2, the production rules, the binding rule,
 * reason consistency, freeze, the shadow gate) is the operations facade's;
 * this entry only parses, composes, and prints a content-free receipt.
 *
 * TARGETS. A dedicated operator job uses the refresh image and its closed
 * target rules, with a separate operator IAM identity and real clock
 * (readAnalyticsRefreshProductionTarget / resolveAnalyticsRefreshDatabase, as
 * the reprice job does). Under a production or staging target the schema,
 * the clock and the key channel come from the job; `--schema`, `--now` and
 * `--channel` are refused, and so is `--source=file`. Trust always comes from
 * the code-pinned keys of the channel, and capabilities from this image: this
 * entry never passes a trust list or a capability set.
 *
 * ONE LITERAL DYNAMIC IMPORT reaches the facade (loadCatalogOperationsModule);
 * esbuild bundles it into this entry. Nothing else in this file names it
 * (the facade ratchet in scripts/catalog-manifest.check.mjs counts mentions).
 *
 * CONTENT-FREE. Receipts carry versions, digests, key ids, instants, counts,
 * hashes and closed codes. Envelope text, payloads, file paths, URLs, key
 * material, SQL and driver messages are never printed. A failure is one line
 * on stderr: `{schemaVersion, status:"failed", code, phase, detail?}` with a
 * closed code; `detail` is only a structural manifest path or a closed
 * pre-flight detail. Exit 0 (ok), 2 (usage) or 1 (failure). No retries.
 */
import { constants as fsConstants } from "node:fs";
import { open } from "node:fs/promises";
import { basename, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Connector } from "@google-cloud/cloud-sql-connector";
import pg from "pg";
import { closeCloudSqlResources, createIamPool } from "./cloud-sql.mjs";
import {
  analyticsRefreshProductionTargetRequested, analyticsRefreshTestClockAllowed, resolveAnalyticsRefreshDatabase,
} from "./analytics-refresh.mjs";
import {
  ANALYTICS_CATALOG_SHADOW_USAGE, analyticsCatalogShadowFailureReceipt, runAnalyticsCatalogShadow,
} from "./analytics-catalog-shadow.mjs";

export const CATALOG_MANIFEST_OPS_ENTRY = "catalog-manifest-ops";
export const CATALOG_MANIFEST_OPS_RECEIPT_VERSION = "catalog-manifest-ops-receipt-v1";
/** One connection: the facade runs one transaction at a time. */
export const CATALOG_MANIFEST_OPS_POOL_MAX = 1;
export const CATALOG_MANIFEST_OPS_APPLICATION_NAME = "tibotattle-catalog-ops";
export const CATALOG_MANIFEST_OPS_HISTORY_DEFAULT = 20;
export const CATALOG_MANIFEST_OPS_HISTORY_MAX = 200;
/** Equal to the contract's CATALOG_MAX_ENVELOPE_BYTES (catalog-manifest-ops.check.mjs C6). */
export const CATALOG_MANIFEST_OPS_ENVELOPE_MAX_BYTES = 1_048_576;
export const CATALOG_MANIFEST_OPS_USAGE = `Usage: node catalog-manifest-ops.mjs <status|load|pin|shadow> [flags]

  status [--history=<1..200>] [--schema=<identifier>] [--channel=production|staging] [--now=<ISO instant>]

  load --version=<N> --source=bundled|file|url [--envelope-file=<path>] [--envelope-url=<https URL>]
       [--allow-effective-change] [--mode=plan|apply]
       [--expected-plan-sha256=<64 lowercase hex> --confirm-target=production|staging|test]
       [--schema=<identifier>] [--channel=production|staging] [--now=<ISO instant>]

  pin --pin-mode=pinned|frozen --version=<N>
      --reason=advance|rollback|staging|freeze|release [--unfreeze]
      [--shadow-binding-sha256=<hex> --shadow-verdict=no_change|equivalent_only|changes
       --shadow-report-sha256=<hex>] [--accept-verdict=changes] [--mode=plan|apply]
      [--expected-plan-sha256=<64 lowercase hex> --confirm-target=production|staging|test]
      [--schema=<identifier>] [--channel=production|staging] [--now=<ISO instant>]

  shadow --manifest=<N> [--accept-verdict=changes] [--max-published-days=<1..4000>]
         [--schema=<identifier>] [--now=<ISO instant>]

--mode defaults to plan, which only reads. --mode=apply writes only with the
exact plan hash and a --confirm-target equal to the job's target (test when
there is none). Pins name a version explicitly. The three --shadow-* flags
come together or not at all.
Under a production or staging target the schema, clock and key channel come
from the job, and --schema, --now, --channel and --source=file are refused.
Use the dedicated catalog-operations job for hosted commands. Its default
argument is status. --now needs the existing test-clock guard. Receipts are content-free.
--help must be used alone. No automatic execution or retries.
`;

const COMMANDS = Object.freeze(["status", "load", "pin"]);
const COMMON_FLAGS = Object.freeze(["schema", "channel", "now"]);
const APPLY_FLAGS = Object.freeze(["mode", "expected-plan-sha256", "confirm-target"]);
const COMMAND_FLAGS = Object.freeze({
  status: new Set(["history", ...COMMON_FLAGS]),
  load: new Set(["version", "source", "envelope-file", "envelope-url", "allow-effective-change", ...APPLY_FLAGS,
    ...COMMON_FLAGS]),
  pin: new Set(["pin-mode", "version", "reason", "unfreeze", "shadow-binding-sha256", "shadow-verdict",
    "shadow-report-sha256", "accept-verdict", ...APPLY_FLAGS, ...COMMON_FLAGS]),
});
const BOOLEAN_FLAGS = new Set(["allow-effective-change", "unfreeze"]);
const SHADOW_FLAGS = Object.freeze(["shadow-binding-sha256", "shadow-verdict", "shadow-report-sha256"]);
const MAX_FLAG_VALUE = 4_096;
const MAX_VERSION = 2_147_483_647;
const CHANNELS = Object.freeze(["production", "staging"]);
const CONFIRM_TARGETS = Object.freeze(["production", "staging", "test"]);
const SOURCES = Object.freeze(["bundled", "file", "url"]);
const MODES = Object.freeze(["plan", "apply"]);
/** The store's pin vocabulary (catalog-manifest-ops.check.mjs pins equality). */
export const CATALOG_MANIFEST_OPS_PIN_MODES = Object.freeze(["latest_verified", "pinned", "frozen"]);
export const CATALOG_MANIFEST_OPS_PIN_REASONS = Object.freeze(["advance", "rollback", "staging", "freeze", "release"]);
/** The shadow verdicts a pin may present (the bindable ones). */
export const CATALOG_MANIFEST_OPS_SHADOW_VERDICTS = Object.freeze(["no_change", "equivalent_only", "changes"]);
const SHA256 = /^[0-9a-f]{64}$/u;
const SCHEMA_IDENTIFIER = /^[a-z_][a-z0-9_]{0,62}$/u;
const POSITIVE_DECIMAL = /^[1-9][0-9]{0,9}$/u;
const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/u;
const STORED_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?Z$/u;
const KEY_ID = /^[a-z0-9][a-z0-9-]{0,47}$/u;
const MANIFEST_SCHEMA_VERSION = /^tibotattle-catalog-manifest-v[1-9][0-9]?$/u;
const MANIFEST_DETAIL = /^[A-Za-z0-9_.[\]]{1,120}$/u;
const MAX_LISTED = 1_000;

/** The operations facade's codes, in its order (checked against the facade when it loads). */
export const CATALOG_MANIFEST_OPS_FACADE_CODES = Object.freeze([
  "CATALOG_OPS_ARGUMENT_INVALID", "CATALOG_OPS_CONFIRMATION_REQUIRED", "CATALOG_OPS_PLAN_CHANGED",
  "CATALOG_OPS_SOURCE_INVALID", "CATALOG_OPS_ENVELOPE_FILE_FORBIDDEN", "CATALOG_OPS_ENVELOPE_UNREADABLE",
  "CATALOG_OPS_ENVELOPE_UNSAFE", "CATALOG_OPS_BUNDLED_ENVELOPE_ABSENT", "CATALOG_OPS_FEED_ORIGIN_UNASSIGNED",
  "CATALOG_OPS_FEED_URL_INVALID", "CATALOG_OPS_FEED_FETCH_FAILED", "CATALOG_OPS_FEED_TOO_LARGE",
  "CATALOG_OPS_VERSION_MISMATCH", "CATALOG_OPS_LOAD_WOULD_CHANGE_EFFECTIVE", "CATALOG_OPS_EXPLICIT_PIN_REQUIRED",
  "CATALOG_OPS_PIN_REASON_INCONSISTENT", "CATALOG_OPS_FREEZE_WOULD_ADVANCE", "CATALOG_OPS_PIN_FROZEN",
  "CATALOG_OPS_PIN_TARGET_NOT_ACTIVE", "CATALOG_OPS_LATEST_VERIFIED_FORBIDDEN", "CATALOG_OPS_STAGING_REASON_FORBIDDEN",
  "CATALOG_OPS_SHADOW_BINDING_REQUIRED", "CATALOG_OPS_SHADOW_BINDING_MISMATCH", "CATALOG_OPS_SHADOW_VERDICT_NOT_BINDABLE",
  "CATALOG_OPS_SHADOW_ACCEPTANCE_REQUIRED", "CATALOG_OPS_BINDING_UNSUPPORTED", "CATALOG_OPS_STORE_ABSENT",
  "CATALOG_OPS_REFRESH_RUNNING", "CATALOG_OPS_COMMIT_UNCERTAIN", "CATALOG_OPS_KERNEL_UNREGISTERED",
  "CATALOG_OPS_RECOMPUTE_INVALID",
]);
/** The catalog contract's codes (CATALOG_ERROR_CODES). */
export const CATALOG_MANIFEST_OPS_CONTRACT_CODES = Object.freeze([
  "CATALOG_ENVELOPE_TOO_LARGE", "CATALOG_ENVELOPE_INVALID", "CATALOG_KEY_UNTRUSTED", "CATALOG_SIGNATURE_INVALID",
  "CATALOG_PAYLOAD_TOO_LARGE", "CATALOG_PAYLOAD_NOT_CANONICAL", "CATALOG_SCHEMA_INVALID",
  "CATALOG_TOKEN_OUT_OF_GRAMMAR", "CATALOG_PRICE_CARDS_INVALID", "CATALOG_REGISTRY_SHA_MISMATCH",
  "CATALOG_VERSION_REGRESSION", "CATALOG_VERSION_GAP", "CATALOG_CHAIN_MISMATCH", "CATALOG_NOT_APPEND_ONLY",
  "CATALOG_TRUSTED_KEYS_INVALID", "CATALOG_SIGNING_KEY_INVALID", "CATALOG_SCHEMA_VERSION_UNSUPPORTED",
  "CATALOG_DISPLAY_INVALID", "CATALOG_COMPILED_NOT_COVERED",
]);
/** The catalog store's codes (CATALOG_STORE_ERROR_CODES). */
export const CATALOG_MANIFEST_OPS_STORE_CODES = Object.freeze([
  "CATALOG_STORE_ARGUMENT_INVALID", "CATALOG_STORE_UNAVAILABLE", "CATALOG_STORE_TAMPERED",
  "CATALOG_STORE_KEY_UNTRUSTED", "CATALOG_BASELINE_MISMATCH", "CATALOG_VERSION_CONFLICT",
  "CATALOG_PIN_VERSION_UNKNOWN", "CATALOG_PIN_NOT_ACTIVE", "CATALOG_FROZEN_PIN_MISMATCH",
  "CATALOG_STORE_SCHEMA_UNSUPPORTED", "CATALOG_STORE_VERSION_UNKNOWN",
]);
/** The refresh job's environment and target codes the reprice job admits, and the connection codes. */
const ENVIRONMENT_CODES = Object.freeze([
  "ANALYTICS_V2_REFRESH_ENV_FORBIDDEN", "ANALYTICS_V2_REFRESH_ENV_INVALID", "ANALYTICS_V2_REFRESH_ENV_MISSING",
  "ANALYTICS_V2_REFRESH_TARGET_INVALID", "ANALYTICS_V2_REFRESH_TARGET_FORBIDDEN",
  "ANALYTICS_V2_REFRESH_CONTEXT_INVALID", "ANALYTICS_V2_REFRESH_PLANE_MISMATCH",
  "ANALYTICS_V2_REFRESH_TEST_TARGET_FORBIDDEN", "ANALYTICS_V2_REFRESH_DATABASE_INVALID",
  "ANALYTICS_V2_REFRESH_DATABASE_UNCONFIGURED", "ANALYTICS_V2_TEST_CLOCK_FORBIDDEN",
  "CLOUD_SQL_CONNECTOR_OPTIONS_FAILED", "CLOUD_SQL_CONNECTOR_CLOSE_FAILED",
  "POSTGRES_CONNECTION_FAILED", "POSTGRES_POOL_CLOSE_FAILED",
]);
/** Anything else is CATALOG_OPS_FAILED. */
export const CATALOG_MANIFEST_OPS_FAILED = "CATALOG_OPS_FAILED";
export const CATALOG_MANIFEST_OPS_FAILURE_CODES = Object.freeze([...CATALOG_MANIFEST_OPS_FACADE_CODES,
  ...CATALOG_MANIFEST_OPS_CONTRACT_CODES, ...CATALOG_MANIFEST_OPS_STORE_CODES, ...ENVIRONMENT_CODES,
  CATALOG_MANIFEST_OPS_FAILED]);
/** The composed pre-flight's closed details (CATALOG_BINDABLE_DETAILS). */
export const CATALOG_MANIFEST_OPS_BINDABLE_DETAILS = Object.freeze(["refresh", "reprice", "origin", "schema",
  "coverage", "registry_delta", "catalog_delta", "speed", "origin_display", "origin_preview"]);
export const CATALOG_MANIFEST_OPS_PHASES = Object.freeze(["configuration", "kernel", "modules", "connection",
  "source", "plan", "apply", "receipt", "cleanup"]);
const FAILURE_CODES = new Set(CATALOG_MANIFEST_OPS_FAILURE_CODES);
const CONTRACT_CODES = new Set(CATALOG_MANIFEST_OPS_CONTRACT_CODES);
const BINDABLE_DETAILS = new Set(CATALOG_MANIFEST_OPS_BINDABLE_DETAILS);
const PHASES = new Set(CATALOG_MANIFEST_OPS_PHASES);
/** The facade functions this entry calls. */
const FACADE_FUNCTIONS = Object.freeze(["catalogOpsStatus", "planCatalogManifestLoad", "applyCatalogManifestLoad",
  "planCatalogPin", "applyCatalogPin", "resolveBundledCatalogKernel", "bundledSignedEnvelope",
  "fetchImmutableCatalogEnvelope"]);

function fail(code, { usage = false } = {}) {
  throw Object.assign(new Error(code), { code, usage });
}
const usage = (code) => fail(code, { usage: true });

function decimal(text, max) {
  if (typeof text !== "string" || !POSITIVE_DECIMAL.test(text) || Number(text) > max) {
    usage("CATALOG_OPS_ARGUMENT_INVALID");
  }
  return Number(text);
}

function oneOf(text, values) {
  if (!values.includes(text)) usage("CATALOG_OPS_ARGUMENT_INVALID");
  return text;
}

function sha256(text) {
  if (typeof text !== "string" || !SHA256.test(text)) usage("CATALOG_OPS_ARGUMENT_INVALID");
  return text;
}

/**
 * Parse argv against the closed grammar and the target rules. Never touches
 * the database, the network or the filesystem. Refusals are usage errors.
 */
export function parseCatalogManifestOpsArguments(argv, env = {}) {
  if (!Array.isArray(argv) || argv.some((value) => typeof value !== "string")) usage("CATALOG_OPS_ARGUMENT_INVALID");
  if (argv.length === 1 && argv[0] === "--help") return Object.freeze({ help: true });
  const command = argv[0];
  if (!COMMANDS.includes(command)) usage("CATALOG_OPS_ARGUMENT_INVALID");
  const allowed = COMMAND_FLAGS[command];
  const flags = new Map();
  for (const argument of argv.slice(1)) {
    const match = /^--([a-z][a-z0-9-]*)(=(.*))?$/su.exec(argument);
    if (!match || !allowed.has(match[1]) || flags.has(match[1])) usage("CATALOG_OPS_ARGUMENT_INVALID");
    const [, name, assignment, value] = match;
    if (BOOLEAN_FLAGS.has(name) ? assignment !== undefined
      : assignment === undefined || value.length === 0 || value.length > MAX_FLAG_VALUE) {
      usage("CATALOG_OPS_ARGUMENT_INVALID");
    }
    flags.set(name, BOOLEAN_FLAGS.has(name) ? true : value);
  }
  // Under a production or staging target, the schema, clock and channel come from the job.
  const targeted = analyticsRefreshProductionTargetRequested(env);
  if (targeted && COMMON_FLAGS.some((name) => flags.has(name))) usage("CATALOG_OPS_ARGUMENT_INVALID");
  const schema = flags.get("schema") ?? env.PRIMARY_SCHEMA;
  if (typeof schema !== "string" || !SCHEMA_IDENTIFIER.test(schema) || schema.startsWith("pg_")
      || schema === "information_schema") {
    usage("CATALOG_OPS_ARGUMENT_INVALID");
  }
  const channel = flags.has("channel") ? oneOf(flags.get("channel"), CHANNELS) : null;
  let nowMs = null;
  if (flags.has("now")) {
    if (!analyticsRefreshTestClockAllowed(env)) usage("ANALYTICS_V2_TEST_CLOCK_FORBIDDEN");
    const text = flags.get("now");
    nowMs = Date.parse(text);
    if (!ISO_INSTANT.test(text) || !Number.isSafeInteger(nowMs) || nowMs < 0
        || new Date(nowMs).toISOString().slice(0, 19) !== text.slice(0, 19)) {
      usage("CATALOG_OPS_ARGUMENT_INVALID");
    }
  }
  const common = { help: false, command, schema, channel, nowMs };
  if (command === "status") {
    const history = flags.has("history") ? decimal(flags.get("history"), CATALOG_MANIFEST_OPS_HISTORY_MAX)
      : CATALOG_MANIFEST_OPS_HISTORY_DEFAULT;
    return Object.freeze({ ...common, mode: "read", history });
  }
  const mode = flags.has("mode") ? oneOf(flags.get("mode"), MODES) : "plan";
  let expectedPlanSha256 = null;
  let confirmTarget = null;
  if (mode === "plan") {
    if (flags.has("expected-plan-sha256") || flags.has("confirm-target")) usage("CATALOG_OPS_ARGUMENT_INVALID");
  } else {
    if (!flags.has("expected-plan-sha256") || !flags.has("confirm-target")) usage("CATALOG_OPS_CONFIRMATION_REQUIRED");
    expectedPlanSha256 = sha256(flags.get("expected-plan-sha256"));
    confirmTarget = oneOf(flags.get("confirm-target"), CONFIRM_TARGETS);
  }
  const applied = { ...common, mode, expectedPlanSha256, confirmTarget };
  if (command === "load") {
    if (!flags.has("version") || !flags.has("source")) usage("CATALOG_OPS_ARGUMENT_INVALID");
    const version = decimal(flags.get("version"), MAX_VERSION);
    const source = oneOf(flags.get("source"), SOURCES);
    if (flags.has("envelope-file") !== (source === "file") || flags.has("envelope-url") !== (source === "url")) {
      usage("CATALOG_OPS_ARGUMENT_INVALID");
    }
    if (targeted && source === "file") usage("CATALOG_OPS_ENVELOPE_FILE_FORBIDDEN");
    return Object.freeze({ ...applied, version, source,
      envelopeFile: flags.get("envelope-file") ?? null, envelopeUrl: flags.get("envelope-url") ?? null,
      allowEffectiveChange: flags.get("allow-effective-change") === true });
  }
  // pin
  if (!flags.has("pin-mode") || !flags.has("reason")) usage("CATALOG_OPS_ARGUMENT_INVALID");
  const pinMode = oneOf(flags.get("pin-mode"), CATALOG_MANIFEST_OPS_PIN_MODES);
  const reason = oneOf(flags.get("reason"), CATALOG_MANIFEST_OPS_PIN_REASONS);
  if (flags.has("version") === (pinMode === "latest_verified")) usage("CATALOG_OPS_ARGUMENT_INVALID");
  if (pinMode === "latest_verified") usage("CATALOG_OPS_LATEST_VERIFIED_FORBIDDEN");
  const version = flags.has("version") ? decimal(flags.get("version"), MAX_VERSION) : null;
  const shadowFlags = SHADOW_FLAGS.filter((name) => flags.has(name));
  if (shadowFlags.length !== 0 && shadowFlags.length !== SHADOW_FLAGS.length) usage("CATALOG_OPS_ARGUMENT_INVALID");
  const shadow = shadowFlags.length === 0 ? null : Object.freeze({
    bindingSha256: sha256(flags.get("shadow-binding-sha256")),
    verdict: oneOf(flags.get("shadow-verdict"), CATALOG_MANIFEST_OPS_SHADOW_VERDICTS),
    reportSha256: sha256(flags.get("shadow-report-sha256")),
  });
  const acceptVerdict = flags.has("accept-verdict") ? oneOf(flags.get("accept-verdict"), ["changes"]) : null;
  if (acceptVerdict !== null && shadow === null) usage("CATALOG_OPS_ARGUMENT_INVALID");
  return Object.freeze({ ...applied, request: Object.freeze({ mode: pinMode, version, reason,
    unfreeze: flags.get("unfreeze") === true, shadow, acceptVerdict }) });
}

/** Load the operations facade. The only reference to it in this file. */
export function loadCatalogOperationsModule() {
  return import("../src/catalog-operations.ts");
}

function sameList(left, right) {
  return Array.isArray(left) && left.length === right.length && left.every((value, index) => value === right[index]);
}

function assertOperationsModule(ops) {
  if (ops === null || typeof ops !== "object" || FACADE_FUNCTIONS.some((name) => typeof ops[name] !== "function")
      || !sameList(ops.CATALOG_OPS_ERROR_CODES, CATALOG_MANIFEST_OPS_FACADE_CODES)) {
    fail(CATALOG_MANIFEST_OPS_FAILED);
  }
  return ops;
}

/**
 * Read a local envelope file: a regular file reached without following a
 * final symlink, at most CATALOG_MANIFEST_OPS_ENVELOPE_MAX_BYTES, valid UTF-8
 * (a BOM is kept, so the contract refuses it as not canonical). The path is
 * never echoed.
 */
export async function readCatalogEnvelopeFile(path) {
  if (typeof path !== "string" || path.length === 0 || path.includes("\0")) fail("CATALOG_OPS_ARGUMENT_INVALID");
  let handle;
  try {
    handle = await open(path, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | (fsConstants.O_NONBLOCK ?? 0));
  } catch (error) {
    return fail(error?.code === "ELOOP" || error?.code === "EMLINK" || error?.code === "EFTYPE"
      ? "CATALOG_OPS_ENVELOPE_UNSAFE" : "CATALOG_OPS_ENVELOPE_UNREADABLE");
  }
  try {
    let stats;
    try {
      stats = await handle.stat();
    } catch {
      return fail("CATALOG_OPS_ENVELOPE_UNREADABLE");
    }
    if (!stats.isFile()) fail("CATALOG_OPS_ENVELOPE_UNSAFE");
    if (stats.size > CATALOG_MANIFEST_OPS_ENVELOPE_MAX_BYTES) fail("CATALOG_ENVELOPE_TOO_LARGE");
    const buffer = Buffer.alloc(CATALOG_MANIFEST_OPS_ENVELOPE_MAX_BYTES + 1);
    let total = 0;
    try {
      for (;;) {
        const { bytesRead } = await handle.read(buffer, total, buffer.length - total, null);
        if (bytesRead === 0) break;
        total += bytesRead;
        if (total > CATALOG_MANIFEST_OPS_ENVELOPE_MAX_BYTES) break;
      }
    } catch {
      return fail("CATALOG_OPS_ENVELOPE_UNREADABLE");
    }
    if (total > CATALOG_MANIFEST_OPS_ENVELOPE_MAX_BYTES) fail("CATALOG_ENVELOPE_TOO_LARGE");
    try {
      return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(buffer.subarray(0, total));
    } catch {
      return fail("CATALOG_OPS_ENVELOPE_UNREADABLE");
    }
  } finally {
    await handle.close().catch(() => undefined);
  }
}

async function readEnvelope(parsed, { ops, channel, fetch }) {
  switch (parsed.source) {
    case "bundled": return ops.bundledSignedEnvelope(channel, parsed.version);
    case "file": return readCatalogEnvelopeFile(parsed.envelopeFile);
    case "url": return ops.fetchImmutableCatalogEnvelope(parsed.envelopeUrl, parsed.version,
      fetch === undefined ? {} : { fetch });
    default: return fail("CATALOG_OPS_SOURCE_INVALID");
  }
}

// ---------------------------------------------------------------------------
// Receipts: every facade output is checked against its closed shape and
// copied, never printed wholesale.
// ---------------------------------------------------------------------------

function closed(value, keys) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const actual = Object.keys(value);
  return actual.length === keys.length && actual.every((key) => keys.includes(key));
}
const count = (value) => Number.isSafeInteger(value) && value >= 0;
const version = (value) => Number.isSafeInteger(value) && value >= 1 && value <= MAX_VERSION;
const instant = (value, pattern = STORED_INSTANT) => typeof value === "string" && pattern.test(value)
  && Number.isFinite(Date.parse(value));
const digest = (value) => typeof value === "string" && SHA256.test(value);
const listOf = (value, valid) => Array.isArray(value) && value.length <= MAX_LISTED && value.every(valid);

function validEffective(value) {
  return closed(value, ["source", "manifestVersion", "manifestDigest"]) && version(value.manifestVersion)
    && (value.manifestVersion === 1 ? value.source === "compiled" && value.manifestDigest === null
      : value.source === "manifest" && digest(value.manifestDigest));
}
function validPin(value) {
  return closed(value, ["mode", "version"]) && CATALOG_MANIFEST_OPS_PIN_MODES.includes(value.mode)
    && (value.mode === "latest_verified" ? value.version === null : version(value.version));
}
function validHead(value) {
  return value === null || (closed(value, ["version", "digest", "keyId"]) && version(value.version)
    && digest(value.digest) && typeof value.keyId === "string" && KEY_ID.test(value.keyId));
}
const validActivation = (value) => closed(value, ["version", "activateAt"]) && version(value.version)
  && instant(value.activateAt);
function validState(value) {
  return closed(value, ["tablesPresent", "head", "pinEventNo", "pin", "effective", "pendingActivations"])
    && typeof value.tablesPresent === "boolean" && validHead(value.head)
    && (value.pinEventNo === null || version(value.pinEventNo)) && validPin(value.pin)
    && validEffective(value.effective) && listOf(value.pendingActivations, validActivation);
}
function sameShadow(value, expected) {
  return expected === null ? value === null : closed(value, ["bindingSha256", "verdict", "reportSha256"])
    && value.bindingSha256 === expected.bindingSha256 && value.verdict === expected.verdict
    && value.reportSha256 === expected.reportSha256;
}
function sameRequest(value, expected) {
  return closed(value, ["mode", "version", "reason", "unfreeze", "shadow", "acceptVerdict"])
    && value.mode === expected.mode && value.version === expected.version && value.reason === expected.reason
    && value.unfreeze === expected.unfreeze && sameShadow(value.shadow, expected.shadow)
    && value.acceptVerdict === expected.acceptVerdict;
}

function receiptInvalid() {
  return fail(CATALOG_MANIFEST_OPS_FAILED);
}

/** The load plan's fields, for exactly this request. */
export function validateCatalogLoadPlan(plan, parsed) {
  const { candidate, predicted } = plan ?? {};
  const valid = closed(plan, ["command", "planSha256", "before", "candidate", "predicted", "allowEffectiveChange"])
    && plan.command === "load" && digest(plan.planSha256) && validState(plan.before)
    && closed(candidate, ["version", "digest", "keyId", "publishedAt", "activateAt", "activeNow", "cards",
      "retractions", "schemaVersion"])
    && candidate.version === parsed.version && digest(candidate.digest) && typeof candidate.keyId === "string"
    && KEY_ID.test(candidate.keyId) && instant(candidate.publishedAt) && instant(candidate.activateAt)
    && typeof candidate.activeNow === "boolean" && count(candidate.cards) && count(candidate.retractions)
    && typeof candidate.schemaVersion === "string" && MANIFEST_SCHEMA_VERSION.test(candidate.schemaVersion)
    && closed(predicted, ["result", "effectiveNow", "effectiveAtActivation", "effectiveChange"])
    && ["load", "already_loaded"].includes(predicted.result) && validEffective(predicted.effectiveNow)
    && validEffective(predicted.effectiveAtActivation)
    && ["none", "now", "at_activation"].includes(predicted.effectiveChange)
    && plan.allowEffectiveChange === parsed.allowEffectiveChange;
  if (!valid) receiptInvalid();
  return structuredClone({ planSha256: plan.planSha256, before: plan.before, candidate, predicted,
    allowEffectiveChange: plan.allowEffectiveChange });
}

/** The pin plan's fields, for exactly this request. */
export function validateCatalogPinPlan(plan, parsed) {
  const { predicted, requires } = plan ?? {};
  const valid = closed(plan, ["command", "planSha256", "before", "request", "predicted", "requires", "shadowStateSha256", "historicalChanges", "recompute"])
    && plan.command === "pin" && digest(plan.planSha256) && validState(plan.before)
    && sameRequest(plan.request, parsed.request)
    && closed(predicted, ["result", "effective", "effectiveChange", "futureActivations"])
    && ["pin", "noop"].includes(predicted.result) && validEffective(predicted.effective)
    && ["advance", "rollback", "none"].includes(predicted.effectiveChange)
    && listOf(predicted.futureActivations, validActivation)
    && closed(requires, ["shadowBinding", "unfreeze"]) && typeof requires.shadowBinding === "boolean"
    && typeof requires.unfreeze === "boolean" && (plan.shadowStateSha256 === null || digest(plan.shadowStateSha256))
    && typeof plan.historicalChanges === "boolean" && (!plan.historicalChanges || plan.shadowStateSha256 !== null)
    && closed(plan.recompute, ["days", "sha256"]) && count(plan.recompute.days) && plan.recompute.days <= 4096
    && digest(plan.recompute.sha256);
  if (!valid) receiptInvalid();
  return structuredClone({ planSha256: plan.planSha256, before: plan.before, request: plan.request, predicted,
    requires, shadowStateSha256: plan.shadowStateSha256, historicalChanges: plan.historicalChanges, recompute: plan.recompute });
}

/** An apply outcome of exactly the plan that was confirmed. */
export function validateCatalogOutcome(outcome, command, expectedPlanSha256) {
  const result = outcome?.result;
  const valid = closed(outcome, ["planSha256", "before", "after", "result"])
    && outcome.planSha256 === expectedPlanSha256 && validState(outcome.before) && validState(outcome.after)
    && (command === "load"
      ? closed(result, ["status", "cardsAdded", "retractionsAdded"]) && ["loaded", "already_loaded"].includes(result.status)
        && count(result.cardsAdded) && count(result.retractionsAdded)
      : closed(result, ["status", "eventNo"]) && ["pinned", "noop"].includes(result.status)
        && (result.eventNo === null || version(result.eventNo)));
  if (!valid) receiptInvalid();
  return structuredClone({ result, after: outcome.after });
}

const COMPILED_REASONS = Object.freeze(["no_store", "no_active_manifest", "manifest_1"]);
const VERIFICATIONS = Object.freeze(["verified", "tampered", "key_untrusted", "schema_unsupported", "baseline_digest"]);

const validVersionEntry = (entry) => closed(entry, ["version", "digest", "keyId", "publishedAt", "activateAt", "loadedAt",
  "active", "verification", "registrySha256"]) && version(entry.version) && digest(entry.digest)
  && typeof entry.keyId === "string" && KEY_ID.test(entry.keyId) && instant(entry.publishedAt)
  && instant(entry.activateAt) && instant(entry.loadedAt) && typeof entry.active === "boolean"
  && VERIFICATIONS.includes(entry.verification) && (entry.registrySha256 === null || digest(entry.registrySha256));
const validHistoryEntry = (entry) => closed(entry, ["eventNo", "mode", "version", "reason", "setAt"])
  && version(entry.eventNo) && validPin({ mode: entry.mode, version: entry.version })
  && CATALOG_MANIFEST_OPS_PIN_REASONS.includes(entry.reason) && instant(entry.setAt);
function validRecompute(value, eventNo) {
  return value === null || (eventNo !== null && closed(value, ["days", "completed", "pending", "attemptedPending"])
    && [value.days, value.completed, value.pending, value.attemptedPending].every(count)
    && value.days <= 4096 && value.completed + value.pending === value.days && value.attemptedPending <= value.pending);
}

/** The status receipt's store, pin, effective selection and current queue. */
export function validateCatalogStatus(inventory, historyLimit) {
  const effective = inventory?.effective;
  const valid = closed(inventory, ["tablesPresent", "versions", "head", "cards", "retractions", "pin", "pinEventNo",
    "pinHistory", "effective", "pendingActivations", "effectiveRegistrySha256", "recompute"])
    && typeof inventory.tablesPresent === "boolean" && listOf(inventory.versions, validVersionEntry)
    && validHead(inventory.head) && count(inventory.cards) && count(inventory.retractions)
    && validPin(inventory.pin) && (inventory.pinEventNo === null || version(inventory.pinEventNo))
    && listOf(inventory.pinHistory, validHistoryEntry) && inventory.pinHistory.length <= historyLimit
    && listOf(inventory.pendingActivations, validActivation)
    && (inventory.effectiveRegistrySha256 === null || digest(inventory.effectiveRegistrySha256))
    && validRecompute(inventory.recompute, inventory.pinEventNo)
    && closed(effective, ["tablesPresent", "pinEventNo", "pin", "resolvedVersion", "manifestVersion",
      "manifestDigest", "compiledReason"])
    && (effective.resolvedVersion === null || version(effective.resolvedVersion))
    && validEffective({ source: effective.compiledReason === null ? "manifest" : "compiled",
      manifestVersion: effective.manifestVersion, manifestDigest: effective.manifestDigest })
    && (effective.compiledReason === null || COMPILED_REASONS.includes(effective.compiledReason));
  if (!valid) receiptInvalid();
  return structuredClone({
    store: { tablesPresent: inventory.tablesPresent, versions: inventory.versions, cards: inventory.cards,
      retractions: inventory.retractions, pendingActivations: inventory.pendingActivations },
    pin: { eventNo: inventory.pinEventNo, mode: inventory.pin.mode, version: inventory.pin.version },
    effective: { source: effective.compiledReason === null ? "manifest" : "compiled",
      manifestVersion: effective.manifestVersion, manifestDigest: effective.manifestDigest,
      registrySha256: inventory.effectiveRegistrySha256 },
    pinHistory: inventory.pinHistory, recompute: inventory.recompute,
  });
}

/**
 * Validate the complete stdout receipt returned by a hosted job against the
 * exact parsed request. The launcher separately verifies the immutable URL
 * used by a load. Local test clocks and target overrides are never admitted.
 */
export function validateCatalogManifestOpsReceipt(receipt, parsed, target) {
  const head = ["schemaVersion", "status", "command", "mode", "target", "channel", "now", "clock", "kernelId"];
  const validHeadFields = CHANNELS.includes(target) && parsed?.help === false
    && parsed.nowMs === null && parsed.channel === null && ["status", "load", "pin"].includes(parsed.command)
    && receipt?.schemaVersion === CATALOG_MANIFEST_OPS_RECEIPT_VERSION && receipt.status === "ok"
    && receipt.command === parsed.command && receipt.mode === parsed.mode && receipt.target === target
    && receipt.channel === target && receipt.clock === "wall" && version(receipt.kernelId)
    && instant(receipt.now, ISO_INSTANT) && new Date(receipt.now).toISOString() === receipt.now
    && (parsed.mode !== "apply" || (parsed.confirmTarget === target && digest(parsed.expectedPlanSha256)));
  if (!validHeadFields) return receiptInvalid();
  if (parsed.command === "status") {
    const { store, pin, effective, pinHistory, recompute } = receipt;
    const valid = parsed.mode === "read" && version(parsed.history) && parsed.history <= CATALOG_MANIFEST_OPS_HISTORY_MAX
      && closed(receipt, [...head, "store", "pin", "effective", "pinHistory", "recompute"])
      && closed(store, ["tablesPresent", "versions", "cards", "retractions", "pendingActivations"])
      && typeof store.tablesPresent === "boolean" && listOf(store.versions, validVersionEntry)
      && count(store.cards) && count(store.retractions) && listOf(store.pendingActivations, validActivation)
      && closed(pin, ["eventNo", "mode", "version"]) && (pin.eventNo === null || version(pin.eventNo))
      && validPin({ mode: pin.mode, version: pin.version })
      && closed(effective, ["source", "manifestVersion", "manifestDigest", "registrySha256"])
      && validEffective({ source: effective.source, manifestVersion: effective.manifestVersion,
        manifestDigest: effective.manifestDigest }) && (effective.registrySha256 === null || digest(effective.registrySha256))
      && listOf(pinHistory, validHistoryEntry) && pinHistory.length <= parsed.history
      && validRecompute(recompute, pin.eventNo);
    if (!valid) return receiptInvalid();
    return receipt;
  }
  if (!MODES.includes(parsed.mode)) return receiptInvalid();
  const applyFields = parsed.mode === "apply" ? ["result", "after"] : [];
  const planFields = parsed.command === "load"
    ? ["planSha256", "before", "candidate", "predicted", "allowEffectiveChange"]
    : ["planSha256", "before", "request", "predicted", "requires", "shadowStateSha256", "historicalChanges", "recompute"];
  if (!closed(receipt, [...head, ...planFields, ...applyFields, ...(parsed.command === "load" ? ["source"] : [])])
      || (parsed.command === "load" && (!["bundled", "url"].includes(parsed.source) || receipt.source !== parsed.source))) {
    return receiptInvalid();
  }
  const plan = Object.fromEntries(["command", ...planFields].map((key) => [key, receipt[key]]));
  if (parsed.command === "load") validateCatalogLoadPlan(plan, parsed);
  else validateCatalogPinPlan(plan, parsed);
  if (parsed.mode === "apply") {
    if (receipt.planSha256 !== parsed.expectedPlanSha256) return receiptInvalid();
    validateCatalogOutcome({ planSha256: receipt.planSha256, before: receipt.before, after: receipt.after,
      result: receipt.result }, parsed.command, parsed.expectedPlanSha256);
    const expectedStatus = parsed.command === "load"
      ? (receipt.predicted.result === "load" ? "loaded" : "already_loaded")
      : (receipt.predicted.result === "pin" ? "pinned" : "noop");
    if (receipt.result.status !== expectedStatus
        || (parsed.command === "pin" && receipt.result.eventNo !== receipt.after.pinEventNo)) return receiptInvalid();
    const effective = parsed.command === "load" ? receipt.predicted.effectiveNow : receipt.predicted.effective;
    if (receipt.after.effective.source !== effective.source
        || receipt.after.effective.manifestVersion !== effective.manifestVersion
        || receipt.after.effective.manifestDigest !== effective.manifestDigest) return receiptInvalid();
  }
  return receipt;
}

// ---------------------------------------------------------------------------
// Failure receipts
// ---------------------------------------------------------------------------

function safeCode(error) {
  try {
    if (FAILURE_CODES.has(error?.code)) return error.code;
    if (FAILURE_CODES.has(error?.message)) return error.message;
  } catch { /* closed below */ }
  return CATALOG_MANIFEST_OPS_FAILED;
}

function safeDetail(code, error) {
  try {
    const detail = error?.detail;
    if (typeof detail !== "string") return null;
    if (CONTRACT_CODES.has(code) && MANIFEST_DETAIL.test(detail)) return detail;
    if (code === "CATALOG_OPS_BINDING_UNSUPPORTED" && BINDABLE_DETAILS.has(detail)) return detail;
  } catch { /* closed below */ }
  return null;
}

/** The content-free failure line: closed code, phase, and a detail only when it is structural. */
export function catalogManifestOpsFailureReceipt(error) {
  const code = safeCode(error);
  const detail = safeDetail(code, error);
  let phase = "configuration";
  try {
    if (PHASES.has(error?.phase)) phase = error.phase;
  } catch { /* configuration */ }
  return { schemaVersion: CATALOG_MANIFEST_OPS_RECEIPT_VERSION, status: "failed", code, phase,
    ...(detail === null ? {} : { detail }) };
}

function failure(error, phase) {
  const code = safeCode(error);
  return Object.assign(new Error(code), { code, phase, detail: safeDetail(code, error),
    usage: error?.usage === true });
}

// ---------------------------------------------------------------------------
// Run
// ---------------------------------------------------------------------------

async function defaultCreatePool(database, { connector }) {
  if (database.kind === "cloud-sql") return createIamPool({ connector,
    instanceConnectionName: database.instanceConnectionName, database: database.database, user: database.iamUser,
    max: CATALOG_MANIFEST_OPS_POOL_MAX, applicationName: CATALOG_MANIFEST_OPS_APPLICATION_NAME });
  const pool = new pg.Pool({ host: database.host, port: database.port, user: database.user, database: database.database,
    ...(database.password === undefined ? {} : { password: database.password }), max: CATALOG_MANIFEST_OPS_POOL_MAX,
    connectionTimeoutMillis: 10_000, idleTimeoutMillis: 30_000,
    application_name: CATALOG_MANIFEST_OPS_APPLICATION_NAME });
  pool.on("error", () => {});
  return pool;
}

/**
 * One operator command. `dependencies` exists for synthetic checks: `modules`
 * (the facade), `kernelIdentity`, `fetch`, `wallClock`, `createConnector`,
 * `createPool` and `closeResources`. None of them carries trust or
 * capabilities.
 */
export async function runCatalogManifestOps({ argv = process.argv.slice(2), env = process.env, dependencies = {} } = {}) {
  const parsed = parseCatalogManifestOpsArguments(argv, env);
  if (parsed.help) return { status: "help" };
  let phase = "configuration";
  let pool;
  let connector;
  let thrown;
  let receipt;
  try {
    const database = await resolveAnalyticsRefreshDatabase(env, { schema: parsed.schema });
    const target = database.target ?? null;
    if (parsed.mode === "apply" && parsed.confirmTarget !== (target ?? "test")) usage("CATALOG_OPS_CONFIRMATION_REQUIRED");
    const channel = target ?? parsed.channel ?? "staging";
    const nowMs = parsed.nowMs ?? (dependencies.wallClock ?? Date.now)();
    if (!Number.isSafeInteger(nowMs) || nowMs < 0 || !Number.isFinite(new Date(nowMs).getTime())) {
      fail("CATALOG_OPS_ARGUMENT_INVALID");
    }
    phase = "modules";
    const ops = assertOperationsModule(dependencies.modules ?? await loadCatalogOperationsModule());
    phase = "kernel";
    const kernel = Object.hasOwn(dependencies, "kernelIdentity")
      ? ops.resolveBundledCatalogKernel(dependencies.kernelIdentity) : ops.resolveBundledCatalogKernel();
    if (kernel === null || typeof kernel !== "object" || !version(kernel.kernelId)) fail("CATALOG_OPS_KERNEL_UNREGISTERED");
    let envelopeText = null;
    if (parsed.command === "load") {
      phase = "source";
      envelopeText = await readEnvelope(parsed, { ops, channel, fetch: dependencies.fetch });
      if (typeof envelopeText !== "string") fail("CATALOG_OPS_ENVELOPE_UNREADABLE");
    }
    phase = "connection";
    if (database.kind === "cloud-sql") connector = (dependencies.createConnector ?? (() => new Connector()))();
    pool = await (dependencies.createPool ?? defaultCreatePool)(database, { connector });
    phase = "plan";
    const head = { schemaVersion: CATALOG_MANIFEST_OPS_RECEIPT_VERSION, status: "ok", command: parsed.command,
      mode: parsed.mode, target, channel, now: new Date(nowMs).toISOString(),
      clock: parsed.nowMs === null ? "wall" : "test", kernelId: kernel.kernelId };
    if (parsed.command === "status") {
      const inventory = await ops.catalogOpsStatus(pool, { schema: parsed.schema, channel, nowMs,
        historyLimit: parsed.history, kernel });
      phase = "receipt";
      receipt = { ...head, ...validateCatalogStatus(inventory, parsed.history) };
    } else {
      const options = parsed.command === "load"
        ? { schema: parsed.schema, target, channel, nowMs, kernel, envelopeText, expectedVersion: parsed.version,
          allowEffectiveChange: parsed.allowEffectiveChange }
        : { schema: parsed.schema, target, channel, nowMs, kernel, request: parsed.request };
      const planned = parsed.command === "load" ? await ops.planCatalogManifestLoad(pool, options)
        : await ops.planCatalogPin(pool, options);
      phase = "receipt";
      const plan = parsed.command === "load" ? validateCatalogLoadPlan(planned, parsed)
        : validateCatalogPinPlan(planned, parsed);
      let applied = {};
      if (parsed.mode === "apply") {
        phase = "plan";
        if (plan.planSha256 !== parsed.expectedPlanSha256) fail("CATALOG_OPS_PLAN_CHANGED");
        phase = "apply";
        const outcome = parsed.command === "load"
          ? await ops.applyCatalogManifestLoad(pool, { ...options, expectedPlanSha256: parsed.expectedPlanSha256 })
          : await ops.applyCatalogPin(pool, { ...options, expectedPlanSha256: parsed.expectedPlanSha256 });
        phase = "receipt";
        applied = validateCatalogOutcome(outcome, parsed.command, parsed.expectedPlanSha256);
      }
      phase = "receipt";
      receipt = { ...head, ...(parsed.command === "load" ? { source: parsed.source } : {}), ...plan, ...applied };
    }
  } catch (error) {
    thrown = failure(error, phase);
  }
  try {
    await (dependencies.closeResources ?? closeCloudSqlResources)({ pools: pool === undefined ? [] : [pool], connector });
  } catch (error) {
    thrown ??= failure(error, "cleanup");
  }
  if (thrown) throw thrown;
  return receipt;
}

async function main() {
  const shadow = process.argv[2] === "shadow";
  try {
    const receipt = shadow ? await runAnalyticsCatalogShadow({ argv: process.argv.slice(3) }) : await runCatalogManifestOps();
    const usageText = shadow
      ? ANALYTICS_CATALOG_SHADOW_USAGE.replace("Usage: node analytics-catalog-shadow.mjs", "Usage: node catalog-manifest-ops.mjs shadow")
      : CATALOG_MANIFEST_OPS_USAGE;
    process.stdout.write(receipt.status === "help" ? usageText : `${JSON.stringify(receipt)}\n`);
  } catch (error) {
    const receipt = shadow ? analyticsCatalogShadowFailureReceipt(error) : catalogManifestOpsFailureReceipt(error);
    process.stderr.write(`${JSON.stringify(receipt)}\n`);
    process.exitCode = error?.usage === true ? 2 : 1;
  }
}

// An imported entry is bundled at the importing entry's URL: only this
// entry's own file runs its CLI.
if (basename(fileURLToPath(import.meta.url)) === `${CATALOG_MANIFEST_OPS_ENTRY}.mjs`
    && resolve(process.argv[1] ?? "") === fileURLToPath(import.meta.url)) await main();
