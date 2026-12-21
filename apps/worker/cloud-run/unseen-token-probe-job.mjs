#!/usr/bin/env node

/**
 * unseen-token-probe-job: K-DETECT against the PINNED catalog (S-OPS C), a
 * Cloud Run Job (build entry "unseen-token-probe-job" ->
 * dist/unseen-token-probe-job.mjs, service build group).
 *
 * One execution counts one UTC day's model, speed, tier and plan tokens in the
 * typed records (cloud-run/unseen-token-probe.mjs, the one read) and compares
 * them with the catalog the store's pin selects under D2:
 *
 *   - the pin resolves to nothing or to version 1: the catalog compiled with
 *     this build (bundledTokenCatalog, catalogManifestVersion 1);
 *   - the pin resolves to version >= 2: that manifest, re-verified against
 *     the code-pinned keys of this job's channel (manifestTokenCatalog,
 *     catalogManifestVersion = the manifest's version).
 *
 * The compare is exact, case preserved (owner round 7): its job is to name
 * the tokens the server's exact-matching pricer cannot price. Model and plan
 * compare against the selection's own ids; speed and tier keep the compiled
 * wire vocabulary and add the manifest's tokens.
 *
 * Flow: closed arguments; the job's own closed environment
 * (readOpsProbeEnvironment, job "unseen-token-probe": no HOST_MODE, no
 * K_SERVICE, no PG_TEST_* endpoint, no tunable, no credential-named
 * variable); the key channel of its target (production -> production,
 * staging -> staging); one IAM pool of one connection (application name
 * tibotattle-ops-probe, class "probe"); the store's D2 selection read with
 * the store's own bounds; the token read in one REPEATABLE READ READ ONLY
 * transaction bounded by SET LOCAL statement_timeout (the OPS definition's
 * 120000 ms, cut to what is left of the 240 s deadline) and lock_timeout
 * (500 ms). Every read is read-only; the job writes nothing.
 *
 * Output: one JSON line on stdout, the report (schema
 * tibotattle-unseen-token-probe-v1, with a verdict "clear" or "unseen"),
 * which OPS-5's log metric counts. Any failure writes one line on stderr,
 * {schema, status:"failed", code}, with a closed code and NO verdict: the
 * metric never counts it, so a probe that only fails goes silent and raises
 * unseen-tokens-silent after 26 h, by design. Catalog faults are named:
 * UNSEEN_TOKEN_PROBE_CATALOG_TAMPERED, _KEY_UNTRUSTED, _PIN_NOT_ACTIVE,
 * _SCHEMA_UNSUPPORTED and _UNAVAILABLE (any other store or connection fault
 * during the pin read); a selection whose manifest the probe cannot read is
 * _INVALID. A pin fault is never replaced by the compiled catalog.
 *
 * Trust comes only from the code pins of the channel (catalogTrustedKeys);
 * this entry takes no trust list from its arguments or environment. The
 * dependencies of runUnseenTokenProbeJob exist for local qualification
 * (synthetic pools, connector and selection read) and are never set by the
 * job's own main().
 *
 * Arguments (closed): none, --day=YYYY-MM-DD (a UTC day before today), or
 * --help alone. Exit 0 when the probe ran (whatever it found), 2 for a usage
 * refusal, 1 for any other failure. No retries. main() runs only when this
 * file, by its own basename, is the process entry.
 */

import { basename, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Connector } from "@google-cloud/cloud-sql-connector";
import {
  CatalogStoreError,
  catalogKeyChannelForTarget,
  readCatalogSelectionFromPool,
} from "../src/catalog-store-read.ts";
import { catalogTrustedKeys } from "../src/catalog-manifest-keys.ts";
import { closeCloudSqlResources, createIamPool } from "./cloud-sql.mjs";
import { OPS_PROBE_JOBS, OpsProbeError, readOpsProbeEnvironment } from "./ops-probe-contract.mjs";
import {
  UNSEEN_TOKEN_PROBE_SCHEMA,
  UnseenTokenProbeError,
  bundledTokenCatalog,
  manifestTokenCatalog,
  observedDay,
  previousUtcDay,
  runUnseenTokenProbe,
} from "./unseen-token-probe.mjs";

export const UNSEEN_TOKEN_PROBE_JOB = "unseen-token-probe";
const DEFINITION = OPS_PROBE_JOBS[UNSEEN_TOKEN_PROBE_JOB];
export const UNSEEN_TOKEN_PROBE_JOB_ENTRY = DEFINITION.entry;
const POOL_MAX = DEFINITION.pools.primary;
const APPLICATION_NAME = DEFINITION.applicationName;
const STATEMENT_TIMEOUT_MS = DEFINITION.statementTimeoutMilliseconds;
const LOCK_TIMEOUT_MS = DEFINITION.lockTimeoutMilliseconds;
const DEADLINE_MS = DEFINITION.deadlineSeconds * 1_000;
/** Below this much time left before the deadline the token read is not started. */
export const UNSEEN_TOKEN_PROBE_JOB_MIN_READ_MILLISECONDS = 1_000;
const DAY_MS = 86_400_000;

export const UNSEEN_TOKEN_PROBE_JOB_USAGE = `Usage: node unseen-token-probe-job.mjs [--day=YYYY-MM-DD]

K-DETECT: count one UTC day's model, speed, tier and plan tokens in the typed
records and compare them with the catalog the store's pin selects (the
catalog compiled with this build while the pin resolves to version 1). Write
one content-free JSON line (schema tibotattle-unseen-token-probe-v1) on
stdout. Cloud Run Jobs only, daily at 05:15 UTC. Exits 0 (the probe ran),
1 (configuration, connection, catalog or read failure) or 2 (usage).

  --day=YYYY-MM-DD  the UTC day to count, before today (default: the
                    previous UTC day)
  --help            print this text, alone
`;

/** Store refusals of the pin read, by store code, as the probe's closed catalog codes. */
export const UNSEEN_TOKEN_PROBE_CATALOG_CODES = Object.freeze({
  CATALOG_STORE_TAMPERED: "UNSEEN_TOKEN_PROBE_CATALOG_TAMPERED",
  CATALOG_STORE_KEY_UNTRUSTED: "UNSEEN_TOKEN_PROBE_CATALOG_KEY_UNTRUSTED",
  CATALOG_PIN_NOT_ACTIVE: "UNSEEN_TOKEN_PROBE_CATALOG_PIN_NOT_ACTIVE",
  CATALOG_STORE_SCHEMA_UNSUPPORTED: "UNSEEN_TOKEN_PROBE_CATALOG_SCHEMA_UNSUPPORTED",
});
/** Every other fault of the pin read: another store code, a database or connection fault. */
export const UNSEEN_TOKEN_PROBE_CATALOG_UNAVAILABLE = "UNSEEN_TOKEN_PROBE_CATALOG_UNAVAILABLE";

/** cloud-sql.mjs throws these constant messages without a `code`. */
const CLOUD_SQL_MESSAGES = new Set([
  "CLOUD_SQL_CONNECTOR_OPTIONS_FAILED",
  "CLOUD_SQL_CONNECTOR_CLOSE_FAILED",
  "POSTGRES_CONNECTION_FAILED",
  "POSTGRES_POOL_CLOSE_FAILED",
  "INSTANCE_CONNECTION_NAME_INVALID",
  "POSTGRES_DATABASE_INVALID",
  "POSTGRES_IAM_USER_MISSING",
  "POSTGRES_IAM_USER_INVALID",
]);
/** SQLSTATEs of a bounded read that ran out of time: statement_timeout, lock_timeout. */
const READ_TIMEOUT_SQLSTATES = new Set(["57014", "55P03"]);
const CODE = /^[A-Z][A-Z0-9_]{2,95}$/u;
const DAY_FLAG = /^--day=(.*)$/su;

function fail(code, options) {
  throw new UnseenTokenProbeError(code, options);
}

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Parse the closed argument list: none, --day=YYYY-MM-DD, or --help alone. */
export function parseUnseenTokenProbeJobArguments(argv) {
  if (!Array.isArray(argv) || argv.some((value) => typeof value !== "string")) {
    fail("UNSEEN_TOKEN_PROBE_ARGUMENT_INVALID", { usage: true });
  }
  if (argv.includes("--help")) {
    if (argv.length !== 1) fail("UNSEEN_TOKEN_PROBE_ARGUMENT_INVALID", { usage: true });
    return Object.freeze({ help: true, day: null });
  }
  if (argv.length === 0) return Object.freeze({ help: false, day: null });
  const match = argv.length === 1 ? DAY_FLAG.exec(argv[0]) : null;
  if (match === null) fail("UNSEEN_TOKEN_PROBE_ARGUMENT_INVALID", { usage: true });
  observedDay(match[1]);
  return Object.freeze({ help: false, day: match[1] });
}

/**
 * The token catalog of a D2 selection: compiled -> the bundled catalog
 * (manifest version 1); a verified manifest >= 2 -> its own catalog. Any
 * other shape is UNSEEN_TOKEN_PROBE_CATALOG_INVALID.
 */
export function unseenTokenCatalogForSelection(selection) {
  if (!isRecord(selection)) fail("UNSEEN_TOKEN_PROBE_CATALOG_INVALID");
  if (selection.source === "compiled") {
    if (selection.manifestVersion !== 1 || selection.verified !== null) fail("UNSEEN_TOKEN_PROBE_CATALOG_INVALID");
    return bundledTokenCatalog();
  }
  if (selection.source !== "manifest" || !Number.isSafeInteger(selection.manifestVersion)
      || selection.manifestVersion < 2 || !isRecord(selection.verified)
      || selection.verified.version !== selection.manifestVersion) {
    fail("UNSEEN_TOKEN_PROBE_CATALOG_INVALID");
  }
  const catalog = manifestTokenCatalog(selection.verified.manifest);
  if (catalog.manifestVersion !== selection.manifestVersion) fail("UNSEEN_TOKEN_PROBE_CATALOG_INVALID");
  return catalog;
}

/** A pin-read fault as the probe's closed catalog code; never a fallback to the compiled catalog. */
export function unseenTokenProbeCatalogFailure(error) {
  const code = error instanceof CatalogStoreError && Object.hasOwn(UNSEEN_TOKEN_PROBE_CATALOG_CODES, error.code)
    ? UNSEEN_TOKEN_PROBE_CATALOG_CODES[error.code] : UNSEEN_TOKEN_PROBE_CATALOG_UNAVAILABLE;
  return new UnseenTokenProbeError(code);
}

function connectionFailure(error) {
  if (error instanceof Error && CLOUD_SQL_MESSAGES.has(error.message)) return error;
  return new UnseenTokenProbeError("UNSEEN_TOKEN_PROBE_CONNECTION_FAILED");
}

function readFailure(error) {
  if (error instanceof UnseenTokenProbeError) return error;
  return new UnseenTokenProbeError(READ_TIMEOUT_SQLSTATES.has(error?.code)
    ? "UNSEEN_TOKEN_PROBE_READ_TIMEOUT" : "UNSEEN_TOKEN_PROBE_READ_FAILED");
}

/** The closed code a failure line carries: a coded refusal of this job, a cloud-sql.mjs constant, or a generic one. */
export function safeUnseenTokenProbeJobCode(error) {
  if ((error instanceof UnseenTokenProbeError || error instanceof OpsProbeError)
      && typeof error.code === "string" && CODE.test(error.code)) {
    return error.code;
  }
  if (error instanceof Error && CLOUD_SQL_MESSAGES.has(error.message)) return error.message;
  return "UNSEEN_TOKEN_PROBE_FAILED";
}

/** The one failure line: closed keys, a closed code, and no verdict. */
export function unseenTokenProbeJobFailureLine(error) {
  return Object.freeze({ schema: UNSEEN_TOKEN_PROBE_SCHEMA, status: "failed", code: safeUnseenTokenProbeJobCode(error) });
}

/**
 * Run the job. Dependencies are injectable for local qualification only:
 * createConnector(), createIamPool(options), readCatalogSelectionFromPool(options)
 * (the store's D2 selection read; the job always hands it the code-pinned
 * keys of its channel) and closeResources({pools, connector}). `now` is the
 * clock. Returns { status: "help" } or { report, exitCode: 0 }; every refusal
 * throws a coded Error (`usage: true` for a usage refusal).
 */
export async function runUnseenTokenProbeJob({
  argv = process.argv.slice(2),
  env = process.env,
  dependencies = {},
  now = Date.now,
} = {}) {
  const args = parseUnseenTokenProbeJobArguments(argv);
  if (args.help) return Object.freeze({ status: "help" });
  const configuration = readOpsProbeEnvironment(env, UNSEEN_TOKEN_PROBE_JOB);
  const channel = catalogKeyChannelForTarget(configuration.target);
  const startedAt = now();
  if (!Number.isSafeInteger(startedAt) || startedAt < 0) fail("UNSEEN_TOKEN_PROBE_CLOCK_INVALID");
  const day = args.day ?? previousUtcDay(startedAt);
  // Today, or a later day, is not complete: its counts would read as a false "clear".
  if (observedDay(day) >= Math.floor(startedAt / DAY_MS)) fail("UNSEEN_TOKEN_PROBE_DAY_INVALID", { usage: true });
  const elapsed = () => now() - startedAt;
  const readSelection = dependencies.readCatalogSelectionFromPool ?? readCatalogSelectionFromPool;
  const connector = typeof dependencies.createConnector === "function" ? dependencies.createConnector() : new Connector();
  const pools = [];
  let client = null;
  let discard = false;
  let thrown = null;
  let result = null;
  try {
    let pool;
    try {
      pool = await (dependencies.createIamPool ?? createIamPool)({
        connector,
        instanceConnectionName: configuration.instanceConnectionName,
        database: configuration.database,
        user: configuration.iamUser,
        max: POOL_MAX,
        applicationName: APPLICATION_NAME,
      });
    } catch (error) {
      throw connectionFailure(error);
    }
    pools.push(pool);
    if (elapsed() >= DEADLINE_MS) fail("UNSEEN_TOKEN_PROBE_DEADLINE_EXCEEDED");
    let selection;
    try {
      selection = await readSelection({ pool, schema: configuration.schema, trustedKeys: catalogTrustedKeys(channel),
        nowMs: startedAt });
    } catch (error) {
      throw unseenTokenProbeCatalogFailure(error);
    }
    const catalog = unseenTokenCatalogForSelection(selection);
    const budget = DEADLINE_MS - elapsed();
    if (!(budget >= UNSEEN_TOKEN_PROBE_JOB_MIN_READ_MILLISECONDS)) fail("UNSEEN_TOKEN_PROBE_DEADLINE_EXCEEDED");
    try {
      client = await pool.connect();
    } catch {
      fail("UNSEEN_TOKEN_PROBE_CONNECTION_FAILED");
    }
    let report;
    try {
      report = await runUnseenTokenProbe(client, {
        schema: configuration.schema,
        day,
        catalog,
        statementTimeoutMilliseconds: Math.min(STATEMENT_TIMEOUT_MS, Math.floor(budget)),
        lockTimeoutMilliseconds: LOCK_TIMEOUT_MS,
      });
    } catch (error) {
      discard = !(error instanceof UnseenTokenProbeError);
      throw readFailure(error);
    }
    result = Object.freeze({ report, exitCode: 0 });
  } catch (error) {
    thrown = error;
  }
  try { client?.release(discard); } catch { /* the pool closes below */ }
  try {
    await (dependencies.closeResources ?? closeCloudSqlResources)({ pools, connector });
  } catch (error) {
    thrown ??= error;
  }
  if (thrown !== null) throw thrown;
  return result;
}

async function main() {
  try {
    const result = await runUnseenTokenProbeJob();
    if (result.status === "help") {
      process.stdout.write(UNSEEN_TOKEN_PROBE_JOB_USAGE);
      return;
    }
    process.stdout.write(`${JSON.stringify(result.report)}\n`);
    process.exitCode = result.exitCode;
  } catch (error) {
    process.stderr.write(`${JSON.stringify(unseenTokenProbeJobFailureLine(error))}\n`);
    process.exitCode = error?.usage === true ? 2 : 1;
  }
}

// An imported entry is bundled at the importing entry's URL: only this
// entry's own file runs its CLI.
if (basename(fileURLToPath(import.meta.url)) === `${UNSEEN_TOKEN_PROBE_JOB_ENTRY}.mjs`
    && resolve(process.argv[1] ?? "") === fileURLToPath(import.meta.url)) await main();
