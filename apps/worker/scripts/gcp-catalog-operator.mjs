#!/usr/bin/env node
// Manual catalog job. Rendering is offline. The two execute gates are
// independent: --execute starts a job, --mode=apply confirms a reviewed write.
// Readback never resubmits an execution, even if the response was lost.
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { createServer } from "vite";
import { loadCommittedDesiredState, renderJob } from "./gcp-ops-infra-manifest.mjs";
import { jobView } from "./gcp-ops-infra-operations.mjs";
import { ROLLOUT_ARGV, spawnRunner } from "./gcp-production-rollout.mjs";
import { createEnvironmentDeploymentLock, deploymentLockRef } from "./production-deployment-lock.mjs";
import {
  CATALOG_MANIFEST_OPS_RECEIPT_VERSION, parseCatalogManifestOpsArguments, validateCatalogManifestOpsReceipt,
} from "../cloud-run/catalog-manifest-ops.mjs";
import {
  ANALYTICS_CATALOG_SHADOW_RECEIPT_VERSION, parseAnalyticsCatalogShadowArguments, validateAnalyticsCatalogShadowReceipt,
} from "../cloud-run/analytics-catalog-shadow.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const JOB = "catalog-operator";
const EXECUTION = "run.googleapis.com/execution_name";
const USAGE = "gcp-catalog-operator --environment=<staging|production> --digest=<image-sha256> " +
  "--commit=<source-commit> [--execute|--read-execution=<name>] -- <status|load|shadow|pin> [job flags]";
const kernelId = JSON.parse(readFileSync(resolve(ROOT, "src/analytics-v2/kernel-registry.json"), "utf8"))
  .kernels.at(-1).kernelId;

function requireValue(condition) {
  if (!condition) throw new Error("CATALOG_JOB_INVALID");
}

function executionName(value, job) {
  return typeof value === "string" && value.length <= 63 && value.startsWith(job + "-")
    && /^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(value);
}

function parseRequest(argv) {
  const split = argv.indexOf("--");
  requireValue(split >= 3 && split <= 4 && argv.length <= 24);
  const options = new Map();
  for (const flag of argv.slice(0, split)) {
    const match = /^--(environment|digest|commit|read-execution)=([a-z0-9-]+)$/u.exec(flag);
    const key = flag === "--execute" ? "execute" : match?.[1];
    requireValue(key && !options.has(key));
    options.set(key, match?.[2] ?? true);
  }
  const environment = options.get("environment");
  const sourceCommit = options.get("commit");
  const imageDigest = options.get("digest");
  requireValue(["production", "staging"].includes(environment)
    && /^[0-9a-f]{40}$/u.test(sourceCommit) && /^[0-9a-f]{64}$/u.test(imageDigest));
  const desired = loadCommittedDesiredState(environment);
  const job = desired.jobs[JOB].name;
  const read = options.get("read-execution");
  requireValue(read === undefined || executionName(read, job));
  const args = argv.slice(split + 1);
  // gcloud --args accepts a comma-separated list. Never pass delimiters,
  // an alternate list separator, response files or user-selected entrypoints.
  requireValue(args.length > 0 && args.every(arg => /^[a-zA-Z0-9.:/_=-]{1,512}$/u.test(arg)));
  const env = { ANALYTICS_REFRESH_TARGET: environment, PRIMARY_SCHEMA: desired.cloudSql.schema };
  const shadow = args[0] === "shadow";
  const parsed = shadow ? parseAnalyticsCatalogShadowArguments(args.slice(1), env)
    : parseCatalogManifestOpsArguments(args, env);
  requireValue(!parsed.help && (parsed.mode !== "apply" || parsed.confirmTarget === environment));
  if (parsed.command === "load") {
    requireValue(!parsed.allowEffectiveChange && (parsed.source === "bundled" || (parsed.source === "url"
      && parsed.envelopeUrl === "https://tibotattle.com/catalog/v1/manifest-" + parsed.version + ".json")));
  }
  const expected = jobView(renderJob(desired, JOB, { sourceCommit, imageDigest }));
  const scope = ["--project=" + desired.project, "--region=" + desired.region, "--format=json"];
  const summary = { environment, job, sourceCommit, imageDigest, command: args[0],
    mode: shadow ? "read" : parsed.mode, kernelId };
  return { summary, desired, expected, scope, args, parsed, shadow, read, execute: options.has("execute") };
}

// Only the validated receipt may leave the launcher. The runtime validates
// shadow cores before printing them. Reproduce that check and both hashes on
// the actual bytes read back from Logging, using the same reviewed code.
async function checkedReceipt(receipt, request) {
  const { parsed, shadow, summary: { environment } } = request;
  if (!shadow) {
    requireValue(receipt?.kernelId === kernelId);
    return validateCatalogManifestOpsReceipt(receipt, parsed, environment);
  }
  validateAnalyticsCatalogShadowReceipt(receipt);
  const { from, candidate } = receipt;
  requireValue(receipt.target === environment && receipt.clock === "wall" && receipt.kernel.kernelId === kernelId
    && receipt.acceptVerdict === parsed.acceptVerdict && receipt.maxPublishedDays === parsed.maxPublishedDays
    && candidate.manifestVersion === parsed.manifestVersion
    && [from, candidate].every(s => s.source === (s.manifestVersion === 1 ? "compiled" : "manifest"))
    && (from.pin.eventNo === null || (Number.isSafeInteger(from.pin.eventNo) && from.pin.eventNo > 0))
    && (from.pin.mode === "latest_verified" ? from.pin.version === null
      : ["pinned", "frozen"].includes(from.pin.mode) && Number.isSafeInteger(from.pin.version) && from.pin.version > 0));
  const vite = await createServer({ root: ROOT, configFile: false, envFile: false, appType: "custom",
    server: { middlewareMode: true, hmr: false, watch: null }, logLevel: "silent" });
  try {
    const verifier = await vite.ssrLoadModule("/src/analytics-v2/catalog-shadow.ts");
    const outcome = await verifier.analyticsCatalogShadowOutcome(receipt.report, {
      schema: parsed.schema, acceptVerdict: parsed.acceptVerdict,
    });
    requireValue(outcome.reportSha256 === receipt.reportSha256
      && outcome.shadowBindingSha256 === receipt.shadowBindingSha256);
  } finally { await vite.close(); }
  return receipt;
}

function readJson(run, argv) {
  const result = run(argv);
  requireValue(result?.status === 0 && typeof result.stdout === "string" && result.stdout.length <= 2_097_152);
  return JSON.parse(result.stdout);
}

async function readReceipt(run, pause, request, execution, { startTime, completionTime }) {
  const { shadow, summary: { job }, desired } = request;
  const version = shadow ? ANALYTICS_CATALOG_SHADOW_RECEIPT_VERSION : CATALOG_MANIFEST_OPS_RECEIPT_VERSION;
  const start = Date.parse(startTime), end = Date.parse(completionTime);
  requireValue(start <= end);
  const filter = 'resource.type="cloud_run_job" AND resource.labels.job_name="' + job +
    '" AND resource.labels.location="' + desired.region +
    '" AND labels."' + EXECUTION + '"="' + execution + '" AND jsonPayload.schemaVersion="' + version + '"';
  for (const ms of [0, 1000, 2000, 4000, 8000, 16000]) {
    if (ms) await pause(ms);
    const rows = readJson(run, ["gcloud", "logging", "read", filter, "--project=" + desired.project,
      "--format=json", "--limit=2", "--freshness=1d"]);
    requireValue(Array.isArray(rows));
    if (!rows.length) continue;
    const [row] = rows;
    requireValue(rows.length === 1 && row?.labels?.[EXECUTION] === execution
      && row.resource?.type === "cloud_run_job" && row.resource.labels?.job_name === job
      && row.resource.labels?.project_id === desired.project && row.resource.labels?.location === desired.region);
    const now = Date.parse(row.jsonPayload?.now);
    requireValue(now >= start - 5000 && now <= end + 5000 && new Date(now).toISOString() === row.jsonPayload.now);
    return checkedReceipt(row.jsonPayload, request);
  }
  throw new Error("CATALOG_JOB_RECEIPT_MISSING");
}

function verifyTemplate(spec, expected) {
  const task = spec?.template?.spec;
  const container = task?.containers?.[0];
  requireValue((task?.volumes ?? []).length === 0 && (container?.volumeMounts ?? []).length === 0
    && !container?.workingDir && (container?.envFrom ?? []).length === 0
    && container?.env?.every(variable => !variable.valueFrom)
    && isDeepStrictEqual(jobView({ metadata: { name: expected.name }, spec: { template: { spec } } }), expected));
}

function verifyLocation(metadata, desired) {
  requireValue(metadata?.labels?.["cloud.googleapis.com/location"] === desired.region
    && [desired.project, desired.projectNumber].includes(metadata.namespace));
}

export async function runCatalogJob(argv, {
  run = spawnRunner, pause = delay, lockFactory = createEnvironmentDeploymentLock,
} = {}) {
  let code = "CATALOG_JOB_ARGUMENT_INVALID";
  let execution, release;
  try {
    const request = parseRequest(argv);
    const { summary, expected, args, scope, desired, read, execute } = request;
    const { job } = summary;
    const ref = deploymentLockRef(summary.environment);
    if (!read && !execute) return { status: "dry_run", ...summary, lockRef: ref, args };
    if (execute) {
      // Use the exact rollout coordination ref. A rollout may otherwise
      // replace the job between checking its identity and starting it.
      code = "CATALOG_JOB_LOCK_FAILED";
      const lock = lockFactory({ environment: summary.environment, ref, repositoryRoot: resolve(ROOT, "../..") });
      requireValue(lock?.ref === ref);
      const owner = await lock.createOwner({ id: randomUUID(), sourceCommit: summary.sourceCommit,
        previousSourceCommit: summary.sourceCommit });
      await lock.acquire(owner);
      release = () => lock.release(owner);
      code = "CATALOG_JOB_PREFLIGHT_FAILED";
      const actual = readJson(run, ROLLOUT_ARGV.jobDescribe(desired, job));
      verifyLocation(actual.metadata, desired);
      verifyTemplate(actual.spec?.template?.spec, expected);
      requireValue(actual.metadata.name === job && !actual.metadata.deletionTimestamp
        && Number.isSafeInteger(actual.metadata.generation) && actual.metadata.generation > 0
        && actual.metadata.generation === actual.status?.observedGeneration
        && actual.status?.conditions?.some(item => item.type === "Ready" && item.status === "True"));
      const access = readJson(run, ["gcloud", "run", "jobs", "get-iam-policy", job, ...scope]);
      requireValue(typeof access === "object" && access !== null && typeof access.etag === "string" && access.etag.length
        && (access.bindings === undefined || (Array.isArray(access.bindings) && !access.bindings.length)));
      await lock.assertOwned(owner);
      code = "CATALOG_JOB_OUTCOME_UNKNOWN";
      const started = readJson(run, ["gcloud", "run", "jobs", "execute", job,
        "--args=" + args.join(","), "--wait", "--quiet", ...scope]);
      requireValue(executionName(started?.metadata?.name, job));
      execution = started.metadata.name;
    } else {
      execution = read;
    }
    code = "CATALOG_JOB_READBACK_FAILED";
    const completed = readJson(run, ["gcloud", "run", "jobs", "executions", "describe", execution, ...scope]);
    verifyLocation(completed?.metadata, desired);
    verifyTemplate(completed?.spec, { ...expected, args });
    requireValue(completed?.metadata?.name === execution && completed.metadata.labels?.["run.googleapis.com/job"] === job
      && completed.status?.succeededCount === 1 && (completed.status.failedCount ?? 0) === 0
      && (completed.status.retriedCount ?? 0) === 0
      && completed.status.conditions?.some(item => item.type === "Completed" && item.status === "True"));
    const receipt = await readReceipt(run, pause, request, execution, completed.status);
    return { status: "verified", ...summary, execution, receipt };
  } catch {
    return { status: "failed", code, ...(execution ? { execution } : {}) };
  } finally {
    if (release) {
      try { await release(); }
      catch { return { status: "failed", code: "CATALOG_JOB_LOCK_RELEASE_FAILED", ...(execution ? { execution } : {}) }; }
    }
  }
}

if (resolve(process.argv[1] ?? "") === fileURLToPath(import.meta.url)) {
  const argv = process.argv.slice(2);
  if (argv.length === 1 && argv[0] === "--help") process.stdout.write(USAGE + "\n");
  else {
    const result = await runCatalogJob(argv);
    process.stdout.write(JSON.stringify(result) + "\n");
    if (result.status === "failed") process.exitCode = 1;
  }
}
