import assert from "node:assert/strict";
import { dirname, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";
import { runCatalogJob } from "./gcp-catalog-operator.mjs";
import { loadCommittedDesiredState, renderJob } from "./gcp-ops-infra-manifest.mjs";
import { deploymentLockRef } from "./production-deployment-lock.mjs";
import { CATALOG_MANIFEST_OPS_RECEIPT_VERSION } from "../cloud-run/catalog-manifest-ops.mjs";
import { ANALYTICS_CATALOG_SHADOW_RECEIPT_VERSION } from "../cloud-run/analytics-catalog-shadow.mjs";

const imageDigest = "a".repeat(64), sourceCommit = "b".repeat(40);
const planHash = "c".repeat(64);
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const fixed = "2026-12-21T12:00:00.000Z";
const compiled = { source: "compiled", manifestVersion: 1, manifestDigest: null };
const header = target => ["--environment=" + target, "--digest=" + imageDigest, "--commit=" + sourceCommit];
const load = ["load", "--version=3", "--source=url", "--envelope-url=https://tibotattle.com/catalog/v1/manifest-3.json"];
const apply = ["--mode=apply", "--confirm-target=production", "--expected-plan-sha256=" + planHash];
const pin = ["pin", "--version=3", "--reason=advance", "--pin-mode=pinned"];

async function fixture({ target = "production", args = ["status"], miss = 0 } = {}) {
  const desired = loadCommittedDesiredState(target);
  const dry = await runCatalogJob([...header(target), "--", ...args], { run: assert.fail, lockFactory: assert.fail });
  assert.equal(dry.status, "dry_run");
  const job = structuredClone(renderJob(desired, "catalog-operator", { imageDigest, sourceCommit }));
  const name = job.metadata.name;
  const id = name + "-abc12";
  job.metadata.generation = 7;
  job.status = { observedGeneration: 7, conditions: [{ type: "Ready", status: "True" }] };
  const spec = structuredClone(job.spec.template.spec);
  spec.template.spec.containers[0].args = [...args];
  const execution = {
    metadata: { name: id, namespace: desired.projectNumber,
      labels: { "run.googleapis.com/job": name, "cloud.googleapis.com/location": desired.region } }, spec,
    status: { succeededCount: 1, conditions: [{ type: "Completed", status: "True" }],
      startTime: fixed, completionTime: "2026-12-21T12:00:41.000Z" },
  };
  const { kernelId } = dry;
  const receipt = {
    schemaVersion: CATALOG_MANIFEST_OPS_RECEIPT_VERSION, status: "ok", command: "status", mode: "read",
    now: fixed, clock: "wall", target, channel: target, kernelId,
    store: { tablesPresent: true, versions: [], cards: 0, retractions: 0, pendingActivations: [] },
    pin: { eventNo: null, mode: "pinned", version: 1 },
    effective: { ...compiled, registrySha256: null }, pinHistory: [],
    recompute: null,
  };
  const row = {
    resource: { type: "cloud_run_job", labels: { project_id: desired.project, location: desired.region, job_name: name } },
    labels: { "run.googleapis.com/execution_name": id }, jsonPayload: receipt,
  };
  const calls = [];
  const locks = [];
  const f = { job, desired, execution, row, policy: { etag: "fixture" }, calls, locks, id, name, kernelId };
  const lockFactory = ({ ref, environment }) => {
    assert.equal(environment, target);
    assert.equal(ref, deploymentLockRef(target));
    return {
      ref, createOwner({ sourceCommit: commit }) { assert.equal(commit, sourceCommit); return "owner"; },
      acquire(owner) { assert.equal(owner, "owner"); locks.push("acquire"); if (f.busy) throw Error(); },
      assertOwned(owner) { assert.equal(owner, "owner"); locks.push("verify"); if (f.drift) throw Error(); },
      release(owner) { assert.equal(owner, "owner"); locks.push("release"); if (f.stuck) throw Error(); },
    };
  };
  const run = argv => {
    calls.push(argv);
    assert.ok(argv.includes("--project=" + desired.project));
    const json = value => ({ status: 0, stdout: JSON.stringify(value) });
    if (argv[1] === "logging") {
      assert.ok(argv[3].includes(id) && argv[3].includes(name));
      return json(miss-- > 0 ? [] : f.rows ?? [row]);
    }
    assert.ok(argv.includes("--region=" + desired.region));
    if (argv[3] === "describe" && argv[4] === name) return json(job);
    if (argv[3] === "get-iam-policy" && argv[4] === name) return json(f.policy);
    if (argv[3] === "execute" && argv[4] === name) {
      assert.ok(argv.includes("--args=" + args.join(",")) && argv.includes("--wait") && argv.includes("--quiet"));
      assert.ok(!argv.some(v => v.startsWith("--update-env")));
      return f.lost ? { status: 1, stdout: "unreviewed" } : json(execution);
    }
    if (argv[3] === "executions" && argv[4] === "describe" && argv[5] === id) return json(execution);
    assert.fail();
  };
  f.call = (flag = "--execute") => runCatalogJob([...header(target), flag, "--", ...args],
    { run, lockFactory, pause: async () => {} });
  return f;
}

test("a closed offline plan never runs a command, including plans for a reviewed write", async () => {
  let calls = 0;
  const run = () => { calls++; throw new Error(); };
  const execute = async argv => runCatalogJob(argv, { run, lockFactory: run });
  for (const args of [["status"], load, [...load, ...apply], ["shadow", "--manifest=3"], pin, [...pin, ...apply]]) {
    const result = await execute([...header("production"), "--", ...args]);
    assert.equal(result.status, "dry_run");
    assert.deepEqual(result.args, args);
  }
  for (const args of [
    [], ["--help"], ["--eval=other"], ["status", "--now=" + fixed], ["status", "--channel=production"],
    ["shadow", "--manifest=1,--env=leak"], ["shadow", "--schema=other", "--manifest=3"],
    ["load", "--source=file", "--version=3", "--envelope-file=a"], [...load, "--allow-effective-change"],
    [...load.slice(0, -1), "--envelope-url=https://other.invalid/catalog/v1/manifest-3.json"],
    [...load.slice(0, -1), "--envelope-url=https://tibotattle.com/catalog/v1/manifest-4.json"],
    [...pin, "--mode=apply"], ["pin", "--pin-mode=latest_verified", "--reason=advance"],
    ["status", "--history=201"], ["shadow", "--help"], ["status", "--", "load"],
  ]) assert.equal((await execute([...header("production"), "--execute", "--", ...args])).status, "failed");
  for (const options of [["--execute", "--execute"], ["--execute", "--read-execution=bad"], ["--read-execution=other"],
    ["--project=other"], ["--environment=production"]]) {
    assert.equal((await execute([...header("production"), ...options, "--", "status"])).status, "failed");
  }
  assert.equal((await execute([...header("staging"), "--execute", "--", ...load, ...apply])).status, "failed");
  assert.equal(calls, 0);
});

test("manual job readback binds the plane, operator identity, fixed entry, exact execution and one validated receipt", async () => {
  for (const target of ["production", "staging"]) {
    const f = await fixture({ target, miss: 2 });
    const result = await f.call();
    assert.equal(result.status, "verified", result.code);
    assert.deepEqual(result.receipt, f.row.jsonPayload);
    assert.equal(f.calls.filter(argv => argv[3] === "execute").length, 1);
    assert.equal(f.calls.filter(argv => argv[1] === "logging").length, 3);
    assert.deepEqual(f.locks, ["acquire", "verify", "release"]);
    f.locks.length = 0;
    f.calls.length = 0;
    assert.equal((await f.call("--read-execution=" + f.id)).status, "verified");
    assert.equal(f.calls.length, 2);
    assert.deepEqual(f.locks, []);
    assert.ok(!f.calls.some(argv => argv[3] === "execute"));
  }
});

test("a busy rollout, lost lock or uncertain release never causes a second execution", async () => {
  for (const [failure, code, events] of [
    ["busy", "CATALOG_JOB_LOCK_FAILED", ["acquire"]],
    ["drift", "CATALOG_JOB_PREFLIGHT_FAILED", ["acquire", "verify", "release"]],
    ["stuck", "CATALOG_JOB_LOCK_RELEASE_FAILED", ["acquire", "verify", "release"]],
  ]) {
    const f = await fixture();
    f[failure] = true;
    assert.equal((await f.call()).code, code);
    assert.deepEqual(f.locks, events);
    assert.equal(f.calls.filter(argv => argv[3] === "execute").length, failure === "stuck" ? 1 : 0);
  }
});

test("load and pin return only the requested plan or an application of its exact reviewed hash", async () => {
  const digest = "d".repeat(64), keyId = "synthetic";
  const head = { version: 3, digest, keyId };
  const before = { tablesPresent: true, head: null, pinEventNo: null, pin: { mode: "pinned", version: 1 },
    effective: compiled, pendingActivations: [] };
  const loaded = { ...before, head };
  const effective = { source: "manifest", manifestVersion: 3, manifestDigest: digest };
  const pinned = { ...loaded, effective, pinEventNo: 1, pin: { mode: "pinned", version: 3 } };
  for (const [args, fields, outcome] of [
    [load, {
      source: "url", before, candidate: { ...head, publishedAt: fixed, activateAt: fixed, activeNow: true,
        cards: 226, retractions: 0, schemaVersion: "tibotattle-catalog-manifest-v3" },
      allowEffectiveChange: false,
      predicted: { result: "load", effectiveNow: compiled, effectiveAtActivation: compiled, effectiveChange: "none" },
    }, { result: { status: "loaded", cardsAdded: 226, retractionsAdded: 0 }, after: loaded }],
    [pin, {
      before: loaded, request: { ...pinned.pin, reason: "advance", unfreeze: false, shadow: null, acceptVerdict: null },
      predicted: { result: "pin", effective, effectiveChange: "advance", futureActivations: [] },
      requires: { shadowBinding: false, unfreeze: false }, shadowStateSha256: null, historicalChanges: false,
      recompute: { days: 0, sha256: "e".repeat(64) },
    }, { result: { status: "pinned", eventNo: 1 }, after: pinned }],
  ]) {
    for (const mode of ["plan", "apply"]) {
      const f = await fixture({ args: mode === "plan" ? args : [...args, ...apply] });
      const receipt = {
        schemaVersion: CATALOG_MANIFEST_OPS_RECEIPT_VERSION, status: "ok", command: args[0], mode,
        now: fixed, clock: "wall", channel: "production", target: "production", kernelId: f.kernelId,
        planSha256: planHash, ...fields, ...(mode === "apply" ? outcome : {}),
      };
      f.row.jsonPayload = receipt;
      assert.equal((await f.call()).status, "verified");
      f.row.jsonPayload = structuredClone(receipt);
      if (args === load) f.row.jsonPayload.candidate.version++;
      else f.row.jsonPayload.request.reason = "rollback";
      assert.equal((await f.call("--read-execution=" + f.id)).code, "CATALOG_JOB_READBACK_FAILED");
      if (mode === "apply") {
        f.row.jsonPayload = { ...receipt, planSha256: "f".repeat(64) };
        assert.equal((await f.call("--read-execution=" + f.id)).code, "CATALOG_JOB_READBACK_FAILED");
      }
      assert.equal(f.calls.filter(argv => argv[3] === "execute").length, 1);
    }
  }
});

test("template or job IAM drift refuses before a single job start", async () => {
  for (const change of [
    f => { f.job.spec.template.spec.template.spec.serviceAccountName = f.desired.serviceAccounts.runtime.email; },
    f => { f.job.spec.template.spec.template.spec.containers[0].image += ".other"; },
    f => { f.job.spec.template.spec.template.spec.containers[0].command = ["node"]; },
    f => { f.job.spec.template.spec.template.spec.containers[0].env.push({ name: "UNEXPECTED", value: "unreviewed" }); },
    f => { f.job.spec.template.spec.taskCount = 2; },
    f => { f.job.spec.template.spec.template.spec.maxRetries = 1; },
    f => { f.job.spec.template.spec.template.spec.volumes = [{ name: "unexpected" }]; },
    f => { f.job.spec.template.spec.template.spec.containers[0].workingDir = "/other"; },
    f => { f.job.status.observedGeneration--; }, f => { f.policy.etag = ""; },
    f => { f.job.metadata.namespace = "other"; }, f => { f.job.status.conditions[0].status = "False"; },
    f => { f.policy.bindings = [{ role: "roles/run.invoker", members: ["allUsers"] }]; },
  ]) {
    const f = await fixture();
    change(f);
    assert.deepEqual(await f.call(), { status: "failed", code: "CATALOG_JOB_PREFLIGHT_FAILED" });
    assert.ok(!f.calls.some(argv => argv[3] === "execute"));
  }
});

test("unknown apply outcome, missing logs and mismatched receipts never trigger a retry or leak an unreviewed response", async () => {
  const lost = await fixture({ args: [...pin, ...apply] });
  lost.lost = true;
  assert.deepEqual(await lost.call(), { status: "failed", code: "CATALOG_JOB_OUTCOME_UNKNOWN" });
  assert.equal(lost.calls.filter(argv => argv[3] === "execute").length, 1);
  assert.deepEqual(lost.locks, ["acquire", "verify", "release"]);
  for (const change of [
    f => { f.execution.spec.template.spec.containers[0].args = ["pin"]; },
    f => { f.execution.status.succeededCount = 0; },
    f => { f.execution.status.retriedCount = 1; },
    f => { f.execution.metadata.namespace = "other"; },
    f => { f.execution.status.startTime = "2026-12-21T12:00:06.000Z"; },
    f => { f.row.jsonPayload.now = "2026-12-21T12:00:47.000Z"; },
    f => { delete f.execution.status.completionTime; },
    f => { f.row.jsonPayload.clock = "test"; }, f => { f.row.jsonPayload.kernelId++; },
    f => { f.row.jsonPayload.extra = "unreviewed"; }, f => { f.row.jsonPayload.store.versions = [{ unexpected: true }]; },
    f => { f.row.resource.labels.project_id = "other"; }, f => { f.row.labels["run.googleapis.com/execution_name"] = "other"; },
    f => { f.rows = [f.row, f.row]; }, f => { f.rows = []; },
  ]) {
    const f = await fixture();
    change(f);
    assert.deepEqual(await f.call(), { status: "failed", code: "CATALOG_JOB_READBACK_FAILED", execution: f.id });
    assert.equal(f.calls.filter(argv => argv[3] === "execute").length, 1);
  }
});

test("readback revalidates the shadow core, binding, operation and candidate using the hosted verifier", async () => {
  const f = await fixture({ args: ["shadow", "--manifest=3"] });
  const from = { manifestVersion: 1, manifestDigest: null };
  const candidate = { manifestVersion: 3, manifestDigest: "d".repeat(64) };
  const vite = await createServer({ root, configFile: false, envFile: false, appType: "custom",
    server: { middlewareMode: true, hmr: false, watch: null }, logLevel: "silent" });
  try {
    const shadow = await vite.ssrLoadModule("/src/analytics-v2/catalog-shadow.ts");
    const report = await shadow.computeAnalyticsCatalogShadow({
      kernelId: f.kernelId, from, candidate, fromDelta: [], candidateDelta: [], maxPublishedDays: 4000,
    });
    f.row.jsonPayload = {
      schemaVersion: ANALYTICS_CATALOG_SHADOW_RECEIPT_VERSION, status: "ok", state: "SHADOW",
      target: "production", now: fixed, clock: "wall", kernel: { kernelId: f.kernelId },
      from: { ...compiled, pin: { eventNo: 1, mode: "pinned", version: 1 } },
      candidate: { ...candidate, source: "manifest", active: true }, maxPublishedDays: 4000, report,
      acceptVerdict: null, timings: { bindMs: 8, snapshotMs: 10, totalMs: 21 },
      ...await shadow.analyticsCatalogShadowOutcome(report, { schema: f.desired.cloudSql.schema, acceptVerdict: null }),
    };
  } finally { await vite.close(); }
  assert.equal((await f.call()).status, "verified");
  const original = f.row.jsonPayload;
  for (const change of [
    r => { r.reportSha256 = "1".repeat(64); }, r => { r.shadowBindingSha256 = "2".repeat(64); },
    r => { r.report.unapproved = "unreviewed"; }, r => { r.from.pin.mode = "unreviewed"; },
    r => { r.candidate.manifestVersion = 4; }, r => { r.acceptVerdict = "changes"; },
  ]) {
    f.row.jsonPayload = structuredClone(original);
    change(f.row.jsonPayload);
    assert.equal((await f.call()).code, "CATALOG_JOB_READBACK_FAILED");
  }
});
