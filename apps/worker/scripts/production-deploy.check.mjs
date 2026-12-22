// Re-pinned on 2026-08-07 to the migration-gated production deploy contract:
// the owner-written containment receipt is gone, deploys happen against the
// live enrollment-open service, and the gate is now the set of unapplied D1
// migrations the deploy carries.
// See docs/governance/2026-08-07-production-deploy-migration-gate.md.
import assert from "node:assert/strict";
import { createHash, createPrivateKey, createPublicKey, sign } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync } from "node:fs";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readlink,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { DEPLOYMENT_ENDPOINTS } from "../../../config/deployment-endpoints.js";
import {
  PRODUCTION_DEPLOY_CONFIRMATION,
  PRODUCTION_MIGRATION_LEDGER_SQL,
  createImmutableSourceSnapshot,
  createTypedProductionOperationPin,
  dependencyTreeDigest,
  determinePendingProductionMigrations,
  prepareTypedProductionDeployment,
  recheckProductionPublicReleaseManifest,
  revalidateTypedProductionDeployment,
  runProductionDeployment,
  reconcileProductionDeployment,
  reconcileTypedProductionDeployment,
  parseProductionDeploymentArgs,
  readProductionLiveCatalogFeed,
  recheckProductionCatalogFeed,
  recheckProductionHealth,
  recheckProductionPublicSurface,
  resolveProductionCandidateSite,
} from "./production-deploy.mjs";
import { openOperation, readOperation } from "../../../scripts/lib/release-operation.mjs";
import { stageProductionAssets } from "./stage-production-assets.mjs";
import { EXPECTED_STAGING_MIGRATIONS } from "./staging-readiness-lib.mjs";
import { workerDirectory as checkedInWorkerDirectory } from "./staging-test-fixtures.mjs";
import {
  createPublicReleaseSourceProvenance,
  PUBLIC_RELEASE_MANIFEST_SCHEMA,
} from "../../../scripts/public-release-provenance.js";
import {
  CATALOG_ANCHORED_PAYLOAD_DIGESTS, CATALOG_FEED_MANIFEST_SCHEMA, catalogFeedFiles, catalogFeedManifestBlock,
  readPublishedCatalog, verifyPublishedCatalog,
} from "../../../scripts/lib/catalog-published.mjs";
import { inspectWebReleaseScope, verifyWebReleaseReceipt, writeWebReleaseReceipt } from "../../../scripts/web-release-lane.js";
import { CATALOG_ENVELOPE_FORMAT, catalogSignedMessage, encodeBase64Url } from "@app-usagemonitor/telemetry-contract/catalog-manifest";
import { writeCatalogBaseline } from "../../../test/helpers/catalog-baseline.js";
import { CATALOG_RELEASE_PAYLOADS } from "../../../test/helpers/catalog-release-fixtures.js";

const HEALTH_URL = `${DEPLOYMENT_ENDPOINTS.public.origin}/api/health`;
const PUBLIC_ROOT_URL = `${DEPLOYMENT_ENDPOINTS.public.origin}/`;
const PUBLIC_ROBOTS_URL = `${DEPLOYMENT_ENDPOINTS.public.origin}/robots.txt`;
const PUBLIC_SITEMAP_URL = `${DEPLOYMENT_ENDPOINTS.public.origin}/sitemap.xml`;
const PUBLIC_WWW_ROOT_URL = `https://www.${new URL(
  DEPLOYMENT_ENDPOINTS.public.origin,
).hostname}/`;
const FIXTURE_PRIMARY_MIGRATION = "0001_fixture_schema.sql";
const FIXTURE_LEDGER_MIGRATION = "0001_fixture_ledger.sql";
// The fixed dependency-tree digest the mocked-snapshot options carry; the
// matching mocked dependencyDigestCheck returns the same value so the pre- and
// post-Wrangler reverification passes. Real-snapshot tests override the check
// with the real digest function instead.
const FIXTURE_DEPENDENCY_DIGEST = "f".repeat(64);
const FIXTURE_SOURCE_COMMIT = "c26823c" + "1".repeat(33);
const FIXTURE_PREVIOUS_COMMIT = "a".repeat(40);
const FIXTURE_OWNER = "b".repeat(40);
const operationDirectories = [];
after(async () => {
  for (const directory of operationDirectories) await rm(directory, { recursive: true, force: true });
});

function operationDirectory() {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), "production-operation-test-")));
  operationDirectories.push(directory);
  return directory;
}

function coordinationFixture() {
  let owner = null;
  const events = [];
  return {
    events,
    status: () => owner,
    createOwner: () => FIXTURE_OWNER,
    isAncestor: () => true,
    acquire(value) {
      assert.equal(owner, null);
      owner = value;
      events.push("acquire");
    },
    assertOwned(value) { assert.equal(value, owner); },
    release(value) {
      assert.equal(value, owner);
      owner = null;
      events.push("release");
    },
  };
}

function assertDeploymentFailure(actual, expected, evidence = {}) {
  assert.deepEqual(actual, {
    ...expected,
    outcome: "not_started",
    stage: "failed",
    coordination: "not_acquired",
    ...evidence,
  });
}

function git(root, arguments_) {
  return execFileSync("/usr/bin/git", ["-C", root, ...arguments_], {
    encoding: "utf8",
  });
}

async function immutableSnapshotFixture() {
  const root = await mkdtemp(join(tmpdir(), "usage-monitor-production-snapshot-"));
  const workerDirectory = join(root, "apps", "worker");
  const sourceDirectory = join(
    root,
    ".release-build",
    "public-release-site",
  );
  const publicSourceDirectory = join(root, "apps", "web", "public");
  await mkdir(join(workerDirectory, "node_modules"), { recursive: true });
  await mkdir(join(workerDirectory, "migrations"), { recursive: true });
  await mkdir(join(workerDirectory, "deletion-ledger-migrations"), {
    recursive: true,
  });
  await mkdir(sourceDirectory, { recursive: true });
  await mkdir(publicSourceDirectory, { recursive: true });
  await writeFile(
    join(root, ".gitignore"),
    ".release-build/\nnode_modules/\n",
  );
  await writeFile(join(workerDirectory, "wrangler.jsonc"), "{}\n");
  await writeFile(
    join(workerDirectory, "migrations", FIXTURE_PRIMARY_MIGRATION),
    "CREATE TABLE fixture_schema (id INTEGER PRIMARY KEY);\n",
  );
  await writeFile(
    join(
      workerDirectory,
      "deletion-ledger-migrations",
      FIXTURE_LEDGER_MIGRATION,
    ),
    "CREATE TABLE fixture_ledger (id INTEGER PRIMARY KEY);\n",
  );
  const publicSourceFiles = {
    "community.html": '<!doctype html><script type="module" src="./community.js"></script>\n',
    "community.js": "console.log('snapshot public source');\n",
  };
  for (const [path, contents] of Object.entries(publicSourceFiles)) {
    await writeFile(join(publicSourceDirectory, path), contents);
  }

  const generatedFiles = {
    "styles.css": "body { color: green; }\n",
    "ui-format.js": "export const format = true;\n",
    "localization.js": "export const localization = true;\n",
    "i18n.generated.js": "export const catalog = {};\n",
    "model-catalog.generated.js": "export const REVIEWED_MODEL_CATALOG = [];\n",
    "community-data.js": "export const data = true;\n",
    "model-visuals.js": "export const modelVisuals = true;\n",
    "community-view.js": "export const view = true;\n",
    "community.js": "console.log('snapshot community');\n",
    "index.html": '<script type="module" src="./community.js"></script>\n',
    "robots.txt": "User-agent: *\nAllow: /\nSitemap: https://example.test/sitemap.xml\n",
    "sitemap.xml": [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
      "  <url><loc>https://example.test/</loc></url>",
      "</urlset>",
      "",
    ].join("\n"),
  };
  const manifest = {
    schemaVersion: PUBLIC_RELEASE_MANIFEST_SCHEMA,
    files: [],
  };
  for (const [path, contents] of Object.entries(generatedFiles)) {
    await writeFile(join(sourceDirectory, path), contents);
    const bytes = Buffer.from(contents);
    manifest.files.push({
      path,
      bytes: bytes.length,
      sha256: createHash("sha256").update(bytes).digest("hex"),
    });
  }
  git(root, ["init", "--quiet"]);
  git(root, ["config", "user.email", "test@example.invalid"]);
  git(root, ["config", "user.name", "Production snapshot test"]);
  git(root, [
    "add",
    ".gitignore",
    "apps/worker/wrangler.jsonc",
    "apps/worker/migrations",
    "apps/worker/deletion-ledger-migrations",
    "apps/web/public",
  ]);
  git(root, ["commit", "--quiet", "-m", "fixture"]);
  const sourceCommit = git(root, ["rev-parse", "HEAD"]).trim();
  manifest.source = await createPublicReleaseSourceProvenance({
    repositoryRoot: root,
    sourceRoot: publicSourceDirectory,
    sourceFiles: Object.keys(publicSourceFiles).map((path) =>
      join(publicSourceDirectory, path)),
  });
  await writeFile(
    join(sourceDirectory, "release-site-manifest.json"),
    `${JSON.stringify(manifest, null, 2)}\n`,
  );
  return {
    root,
    workerDirectory,
    sourceDirectory,
    generatedFiles,
    sourceCommit,
  };
}

// Re-pin: the health body is a live, enrollment-open service. The old spec
// required a contained/disabled body; that assertion was removed with the
// containment receipt.
function liveOpenHealth() {
  return {
    status: "ok",
    deployment: { sourceCommit: FIXTURE_SOURCE_COMMIT },
    enrollmentMode: "open",
    collectionControls: { state: "operational" },
  };
}

function jsonHealthResponse(value = liveOpenHealth(), status = 200) {
  return {
    url: HEALTH_URL,
    status,
    headers: {
      get(name) {
        return {
          "content-type": "application/json; charset=utf-8",
          "cache-control": "no-store",
          "referrer-policy": "no-referrer",
          "x-content-type-options": "nosniff",
        }[name];
      },
    },
    text: async () => JSON.stringify(value),
  };
}

function textResponse(url, body, {
  status = 200,
  contentType = "text/html; charset=utf-8",
  location = null,
} = {}) {
  return {
    url,
    status,
    headers: {
      get(name) {
        if (name === "content-type") return contentType;
        if (name === "location") return location;
        return undefined;
      },
    },
    text: async () => body,
  };
}

function publicRootHtml(extra = "") {
  return [
    "<!doctype html>",
    `<link rel="canonical" href="${PUBLIC_ROOT_URL}">`,
    `<meta property="og:url" content="${PUBLIC_ROOT_URL}">`,
    extra,
  ].join("\n");
}

function publicRobots() {
  return `User-agent: *\nAllow: /\nSitemap: ${PUBLIC_SITEMAP_URL}\n`;
}

function publicSitemap() {
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
    `  <url><loc>${PUBLIC_ROOT_URL}</loc></url>`,
    "</urlset>",
    "",
  ].join("\n");
}

function options(overrides = {}) {
  let deployed = false;
  const lock = coordinationFixture();
  const sourceCommit = overrides.expectedSourceCommit ?? FIXTURE_SOURCE_COMMIT;
  const fetchImpl = overrides.fetchImpl ?? (async (url) => {
    assert.equal(String(url), HEALTH_URL);
    return jsonHealthResponse({ ...liveOpenHealth(), deployment: {
      sourceCommit: deployed ? sourceCommit : FIXTURE_PREVIOUS_COMMIT,
    } });
  });
  const spawn = overrides.spawn ?? (() => ({ status: 0, stdout: "", stderr: "" }));
  return {
    confirmation: PRODUCTION_DEPLOY_CONFIRMATION,
    wrangler: "/fake/wrangler",
    workerDirectory: "/worker",
    expectedSourceCommit: FIXTURE_SOURCE_COMMIT,
    expectedPreviousSourceCommit: FIXTURE_PREVIOUS_COMMIT,
    sourceCommitCheck: () => FIXTURE_SOURCE_COMMIT,
    operationDirectory: operationDirectory(),
    coordinationFactory: () => lock,
    sourceTreeCleanCheck: () => true,
    createSourceSnapshot: async () => ({
      repositoryRoot: "/immutable/repository",
      workerDirectory: "/immutable/repository/apps/worker",
      dependencyDigest: FIXTURE_DEPENDENCY_DIGEST,
      dependencyPath: "/immutable/repository/apps/worker/node_modules",
      cleanup: async () => {},
    }),
    dependencyDigestCheck: async () => FIXTURE_DEPENDENCY_DIGEST,
    releasePreflight: async () => ({
      state: "ready",
      blockers: [],
    }),
    migrationGateCheck: { ok: true, code: null, pending: [] },
    log: () => {},
    publicSurfaceRecheck: async () => ({ ok: true, code: null }),
    // The catalog-feed monotonicity gate has its own tests below; these
    // fixtures deploy a site whose feed state is not under test.
    catalogFeedRecheck: async () => ({ ok: true, code: null }),
    ...overrides,
    fetchImpl,
    spawn: (...args) => {
      if (args[1][0] === "deploy") deployed = true;
      return spawn(...args);
    },
  };
}

function readyOptions(overrides = {}) {
  return options({ checkWorkspacePackages: async () => {}, checkEndpoints: async () => {},
    stageAssets: async () => {}, ...overrides });
}

test("production coordination requires an explicit full predecessor before snapshot or remote operations", async () => {
  for (const predecessor of [undefined, null, "", "abc1234", "g".repeat(40)]) {
    const calls = [];
    const result = await runProductionDeployment(readyOptions({
      expectedPreviousSourceCommit: predecessor,
      createSourceSnapshot: async () => calls.push("snapshot"),
      coordinationFactory: () => calls.push("coordination"),
      spawn: () => calls.push("deploy"),
    }));
    assert.deepEqual(result, { ok: false, code: "PRODUCTION_PREVIOUS_SOURCE_REQUIRED" });
    assert.deepEqual(calls, []);
  }
});

test("nonancestor predecessor is refused before journal creation or lock acquisition", async () => {
  const lock = coordinationFixture();
  lock.isAncestor = (previous, source) => {
    assert.equal(previous, FIXTURE_PREVIOUS_COMMIT);
    assert.equal(source, FIXTURE_SOURCE_COMMIT);
    return false;
  };
  let calls = 0;
  const configured = readyOptions({ coordinationFactory: () => lock, spawn: () => { calls += 1; } });
  assert.deepEqual(await runProductionDeployment(configured), {
    ok: false, code: "PRODUCTION_PREVIOUS_SOURCE_NOT_ANCESTOR",
  });
  assert.equal(calls, 0);
  assert.deepEqual(lock.events, []);
  await assert.rejects(readFile(join(configured.operationDirectory, "operation.json")), { code: "ENOENT" });
});

test("stale or missing live predecessor provenance blocks Wrangler and releases the owned pre-mutation lock", async () => {
  for (const observed of ["d".repeat(40), null, undefined]) {
    let spawned = false;
    const lock = coordinationFixture();
    const configured = readyOptions({
      coordinationFactory: () => lock,
      healthRecheck: async () => ({ ok: true, code: null, sourceCommit: observed }),
      spawn: () => { spawned = true; return { status: 0 }; },
    });
    assertDeploymentFailure(await runProductionDeployment(configured), {
      ok: false, code: "PRODUCTION_PREVIOUS_SOURCE_MISMATCH",
    }, { coordination: "released" });
    assert.equal(spawned, false);
    assert.deepEqual(lock.events, ["acquire", "release"]);
    const record = await readOperation(configured.operationDirectory);
    assert.equal(record.state.outcome, "not_started");
    assert.equal(record.state.previousSourceCommit, FIXTURE_PREVIOUS_COMMIT);
    assert.equal(record.state.lock, "released");
  }
});

test("source or dependencies changing under the lock are proven pre-mutation failures", async () => {
  for (const changed of ["source", "dependencies"]) {
    const lock = coordinationFixture();
    let underLock = false;
    const acquire = lock.acquire.bind(lock);
    lock.acquire = (owner) => { acquire(owner); underLock = true; };
    let deployed = false;
    const configured = readyOptions({ coordinationFactory: () => lock,
      sourceCommitCheck: () => underLock && changed === "source" ? "d".repeat(40) : FIXTURE_SOURCE_COMMIT,
      dependencyDigestCheck: async () => underLock && changed === "dependencies" ? "d".repeat(64) : FIXTURE_DEPENDENCY_DIGEST,
      spawn: () => { deployed = true; return { status: 0 }; },
    });
    const result = await runProductionDeployment(configured);
    assert.equal(result.ok, false);
    assert.equal(result.outcome, "not_started");
    assert.equal(result.coordination, "released");
    assert.equal(deployed, false);
    assert.deepEqual(lock.events, ["acquire", "release"]);
    assert.equal((await readOperation(configured.operationDirectory)).state.outcome, "not_started");
  }
});

test("durable unknown intent precedes Wrangler and unsuccessful provider results retain ownership without replay", async () => {
  for (const providerResult of [{ status: 1, stderr: "private sentinel must not escape" }, { status: null, error: new Error("uncertain spawn") }]) {
    const lock = coordinationFixture();
    const directory = operationDirectory();
    let deploys = 0;
    const configured = readyOptions({
      operationDirectory: directory,
      coordinationFactory: () => lock,
      spawn: () => {
        deploys += 1;
        const record = JSON.parse(readFileSync(join(directory, "operation.json"), "utf8"));
        assert.equal(record.state.stage, "deploy");
        assert.equal(record.state.outcome, "outcome_unknown");
        assert.equal(record.state.lock, "held");
        assert.equal(lock.status(), record.state.owner);
        return providerResult;
      },
    });
    const result = await runProductionDeployment(configured);
    assertDeploymentFailure(result, { ok: false, code: "PRODUCTION_DEPLOY_FAILED" }, {
      outcome: "deployed_unverified", coordination: "held",
    });
    assert.equal(deploys, 1);
    assert.deepEqual(lock.events, ["acquire"]);
    assert.equal(JSON.stringify(result).includes("private sentinel"), false);
    const record = await readOperation(directory);
    assert.equal(record.state.outcome, "deployed_unverified");
    assert.equal(JSON.stringify(record).includes("private sentinel"), false);
    assert.equal((await runProductionDeployment(configured)).code, "RELEASE_OPERATION_EXISTS_USE_RESUME");
    assert.equal(deploys, 1, "ordinary retry cannot redeploy an uncertain operation");
  }
});

test("post-deploy source mismatch retains shared lock and durable unverified outcome", async () => {
  let checks = 0;
  let deploys = 0;
  const lock = coordinationFixture();
  const configured = readyOptions({
    coordinationFactory: () => lock,
    healthRecheck: async () => ({ ok: true, code: null, sourceCommit: ++checks === 3 ? "d".repeat(40) : FIXTURE_PREVIOUS_COMMIT }),
    spawn: () => { deploys += 1; return { status: 0 }; },
  });
  assertDeploymentFailure(await runProductionDeployment(configured), {
    ok: false, code: "PRODUCTION_POST_DEPLOY_SOURCE_MISMATCH",
  }, { outcome: "deployed_unverified", coordination: "held" });
  assert.equal(deploys, 1);
  assert.deepEqual(lock.events, ["acquire"]);
  assert.equal((await readOperation(configured.operationDirectory)).state.outcome, "deployed_unverified");
});

test("uncertain acquisition never deploys or releases a potentially owned lock", async () => {
  const lock = coordinationFixture();
  const acquire = lock.acquire;
  lock.acquire = (owner) => {
    acquire(owner);
    throw Object.assign(new Error("opaque acquisition failure"), { code: "PRODUCTION_COORDINATION_ACQUIRE_UNCERTAIN" });
  };
  let deploys = 0;
  const configured = readyOptions({ coordinationFactory: () => lock, spawn: () => { deploys += 1; return { status: 0 }; } });
  assertDeploymentFailure(await runProductionDeployment(configured), {
    ok: false, code: "PRODUCTION_COORDINATION_ACQUIRE_UNCERTAIN",
  }, { coordination: "uncertain" });
  assert.equal(deploys, 0);
  assert.deepEqual(lock.events, ["acquire"]);
  assert.equal(lock.status(), FIXTURE_OWNER);
  assert.equal((await readOperation(configured.operationDirectory)).state.lock, "uncertain");
});

test("ownership loss after provider mutation remains outcome unknown instead of falsely reporting no deployment", async () => {
  const lock = coordinationFixture();
  const assertOwned = lock.assertOwned;
  let deployed = false;
  lock.assertOwned = (owner) => {
    if (deployed) throw Object.assign(new Error("ownership unavailable"), { code: "PRODUCTION_COORDINATION_NOT_OWNER" });
    assertOwned(owner);
  };
  const configured = readyOptions({ coordinationFactory: () => lock, spawn: () => { deployed = true; return { status: 0 }; } });
  assertDeploymentFailure(await runProductionDeployment(configured), {
    ok: false, code: "PRODUCTION_COORDINATION_NOT_OWNER",
  }, { outcome: "outcome_unknown", coordination: "held" });
  assert.equal(deployed, true);
  assert.deepEqual(lock.events, ["acquire"]);
  assert.equal((await readOperation(configured.operationDirectory)).state.outcome, "outcome_unknown");
});

test("reconciliation verifies exact candidate and public surface without invoking deployment", async () => {
  let deploys = 0;
  const lock = coordinationFixture();
  const configured = readyOptions({ coordinationFactory: () => lock, spawn: () => { deploys += 1; return { status: 1 }; } });
  await runProductionDeployment(configured);
  const reconcile = {
    operationDirectory: configured.operationDirectory, workerDirectory: configured.workerDirectory,
    confirmation: "RECONCILE_PRODUCTION_DEPLOYMENT", executorStopped: true,
    coordinationFactory: () => lock,
    healthRecheck: async () => ({ ok: true, code: null, sourceCommit: FIXTURE_SOURCE_COMMIT }),
    publicSurfaceRecheck: async () => ({ ok: true, code: null }),
  };
  assert.deepEqual(await reconcileProductionDeployment({ ...reconcile, executorStopped: false }), {
    ok: false, code: "RECONCILIATION_CONFIRMATION_REQUIRED",
  });
  assert.deepEqual(await reconcileProductionDeployment({ ...reconcile, healthRecheck: async () => ({ ok: true, sourceCommit: FIXTURE_PREVIOUS_COMMIT }) }), {
    ok: false, code: "PRODUCTION_RECONCILIATION_UNVERIFIED",
  });
  assert.deepEqual(await reconcileProductionDeployment({ ...reconcile, publicSurfaceRecheck: async () => ({ ok: false }) }), {
    ok: false, code: "PRODUCTION_RECONCILIATION_UNVERIFIED",
  });
  assert.deepEqual(lock.events, ["acquire"]);
  assert.deepEqual(await reconcileProductionDeployment(reconcile), {
    ok: true, code: "PRODUCTION_RECONCILED", outcome: "verified", coordination: "released",
  });
  assert.equal(deploys, 1, "reconciliation must never call provider deployment");
  assert.deepEqual(lock.events, ["acquire", "release"]);
  assert.equal((await readOperation(configured.operationDirectory)).state.outcome, "verified");
});

test("deployment CLI separates exact predecessor deployment from stopped-executor reconciliation", () => {
  // Every production deploy is typed: the untyped form would render the
  // checked-in env.production over a typed Worker or a live edge.
  for (const args of [
    ["--confirm", "DEPLOY_PRODUCTION", "--expected-previous-source", FIXTURE_PREVIOUS_COMMIT],
    ["--confirm", "DEPLOY_PRODUCTION", "--expected-previous-source", FIXTURE_PREVIOUS_COMMIT,
      "--confirm-migrations", "BINDING:0001_test.sql"],
    ["--confirm", "DEPLOY_PRODUCTION", "--expected-previous-source", FIXTURE_PREVIOUS_COMMIT,
      "--operation", "/private/operation"],
    ["--confirm", "DEPLOY_PRODUCTION", "--expected-previous-source", FIXTURE_PREVIOUS_COMMIT, "--edge-mode", "worker"],
  ]) {
    assert.throws(() => parseProductionDeploymentArgs(args), { code: "PRODUCTION_UNTYPED_DEPLOY_REFUSED" }, args.join(" "));
  }
  assert.deepEqual(parseProductionDeploymentArgs(["--confirm", "RECONCILE_PRODUCTION_DEPLOYMENT", "--operation", "/private/operation", "--executor-stopped"]), {
    confirmation: "RECONCILE_PRODUCTION_DEPLOYMENT", operationDirectory: "/private/operation", executorStopped: true,
  });
  assert.deepEqual(parseProductionDeploymentArgs([
    "--confirm", "RECONCILE_TYPED_PRODUCTION_DEPLOYMENT",
    "--operation", "/private/operation",
    "--executor-stopped",
    "--inventory", "/private/inventory.json",
    "--inventory-sha256", "1".repeat(64),
  ]), {
    confirmation: "RECONCILE_TYPED_PRODUCTION_DEPLOYMENT",
    operationDirectory: "/private/operation",
    executorStopped: true,
    inventoryPath: "/private/inventory.json",
    inventorySha256: "1".repeat(64),
  });
  for (const args of [[], ["--confirm", "DEPLOY_PRODUCTION"],
    ["--confirm", "DEPLOY_PRODUCTION", "--expected-previous-source", "abc1234"],
    ["--confirm", "DEPLOY_PRODUCTION", "--expected-previous-source", FIXTURE_PREVIOUS_COMMIT, "--executor-stopped"],
    ["--confirm", "RECONCILE_PRODUCTION_DEPLOYMENT", "--operation", "/private/operation"],
    ["--confirm", "RECONCILE_PRODUCTION_DEPLOYMENT", "--operation", "/private/operation", "--executor-stopped", "--confirm-migrations", "BINDING:0001_test.sql"],
    ["--confirm", "RECONCILE_TYPED_PRODUCTION_DEPLOYMENT", "--operation", "/private/operation", "--executor-stopped"],
    ["--confirm", "RECONCILE_TYPED_PRODUCTION_DEPLOYMENT", "--operation", "/private/operation", "--executor-stopped", "--inventory", "/private/inventory.json", "--inventory-sha256", "bad"],
    ["--confirm", "RECONCILE_TYPED_PRODUCTION_DEPLOYMENT", "--operation", "/private/operation", "--executor-stopped", "--inventory", "/private/inventory.json", "--inventory-sha256", "1".repeat(64), "--confirm-migrations", "BINDING:0001_test.sql"],
    ["--confirm", "DEPLOY_PRODUCTION", "--confirm", "DEPLOY_PRODUCTION", "--expected-previous-source", FIXTURE_PREVIOUS_COMMIT]]) {
    assert.throws(() => parseProductionDeploymentArgs(args), { code: "PRODUCTION_ARGUMENTS_INVALID" });
  }
  assert.deepEqual(parseProductionDeploymentArgs([
    "--confirm", "DEPLOY_PRODUCTION",
    "--expected-previous-source", FIXTURE_PREVIOUS_COMMIT,
    "--inventory", "/private/inventory.json",
    "--inventory-sha256", "1".repeat(64),
    "--retained-public-source", FIXTURE_PREVIOUS_COMMIT,
    "--expected-live-manifest-sha256", "2".repeat(64),
  ]), {
    confirmation: "DEPLOY_PRODUCTION",
    expectedPreviousSourceCommit: FIXTURE_PREVIOUS_COMMIT,
    inventoryPath: "/private/inventory.json",
    inventorySha256: "1".repeat(64),
    retainedPublicSourceCommit: FIXTURE_PREVIOUS_COMMIT,
    expectedLiveManifestSha256: "2".repeat(64),
  });
  for (const args of [
    ["--confirm", "DEPLOY_PRODUCTION", "--expected-previous-source", FIXTURE_PREVIOUS_COMMIT, "--inventory", "/private/inventory.json"],
    ["--confirm", "DEPLOY_PRODUCTION", "--expected-previous-source", FIXTURE_PREVIOUS_COMMIT, "--inventory", "/private/inventory.json", "--inventory-sha256", "1".repeat(64)],
    ["--confirm", "DEPLOY_PRODUCTION", "--expected-previous-source", FIXTURE_PREVIOUS_COMMIT, "--retained-public-source", FIXTURE_PREVIOUS_COMMIT],
  ]) {
    assert.throws(() => parseProductionDeploymentArgs(args), { code: "PRODUCTION_ARGUMENTS_INVALID" });
  }
});

test("the production:deploy command refuses an untyped deploy before anything runs", () => {
  // The finding's route: no inventory, so no live capture, and a plain
  // `wrangler deploy --env production` of the checked-in configuration.
  const result = spawnSync(process.execPath, [
    new URL("./production-deploy.mjs", import.meta.url).pathname,
    "--confirm", "DEPLOY_PRODUCTION",
    "--expected-previous-source", FIXTURE_PREVIOUS_COMMIT,
  ], { encoding: "utf8", env: { PATH: process.env.PATH } });
  assert.equal(result.status, 2);
  assert.equal(result.stdout, "");
  assert.equal(result.stderr.split("\n", 1)[0], "PRODUCTION_UNTYPED_DEPLOY_REFUSED");
});

test("the deploy captures the current clean candidate when no candidate override is supplied", async () => {
  const configured = readyOptions();
  delete configured.expectedSourceCommit;
  Object.assign(configured, {
    confirmation: "DEPLOY_PRODUCTION", expectedPreviousSourceCommit: FIXTURE_PREVIOUS_COMMIT,
  });
  const result = await runProductionDeployment(configured);
  assert.equal(result.ok, true);
  const journal = await readOperation(configured.operationDirectory);
  assert.equal(journal.state.sourceCommit, FIXTURE_SOURCE_COMMIT);
  assert.equal(journal.state.outcome, "verified");
});

test("dependency digest ignores only root Wrangler runtime state", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "usage-monitor-dependency-digest-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const installedPackage = join(root, "installed-package");
  await mkdir(installedPackage, { recursive: true });
  await writeFile(join(installedPackage, "index.js"), "export const value = 1;\n");

  const installedDigest = await dependencyTreeDigest(root);
  await mkdir(join(root, ".cache", "wrangler"), { recursive: true });
  await writeFile(
    join(root, ".cache", "wrangler", "wrangler-account.json"),
    '{"account":"first-run-cache"}\n',
  );
  await mkdir(join(root, ".mf"), { recursive: true });
  await writeFile(join(root, ".mf", "cf.json"), '{"runtime":"local"}\n');
  assert.equal(await dependencyTreeDigest(root), installedDigest);

  await writeFile(
    join(root, ".cache", "wrangler", "wrangler-account.json"),
    '{"account":"refreshed-cache"}\n',
  );
  assert.equal(await dependencyTreeDigest(root), installedDigest);

  // The exception is root-scoped. Package content, including a nested path
  // with the same name as a runtime cache, remains integrity-bound.
  await mkdir(join(installedPackage, ".cache"), { recursive: true });
  await writeFile(join(installedPackage, ".cache", "package-state"), "bound\n");
  const nestedCacheDigest = await dependencyTreeDigest(root);
  assert.notEqual(nestedCacheDigest, installedDigest);

  await writeFile(join(installedPackage, "index.js"), "export const value = 2;\n");
  assert.notEqual(await dependencyTreeDigest(root), nestedCacheDigest);
});

// Re-pin: this end-to-end path previously required an injected containment
// proof; it now exercises the real migration gate against the snapshot's
// committed migration directories with a fully applied remote ledger.
test("production deployment creates a real top-level Git snapshot and passes the migration gate with no unapplied migrations", async (t) => {
  const fixture = await immutableSnapshotFixture();
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const stageCalls = [];
  const stagedIndex = [];
  const healthTimeouts = [];
  const d1Queries = [];
  const deployArgs = [];
  let healthChecks = 0;
  const result = await runProductionDeployment(options({
    workerDirectory: fixture.workerDirectory,
    expectedSourceCommit: fixture.sourceCommit,
    sourceCommitCheck: (directory) => git(directory, ["rev-parse", "HEAD"]).trim(),
    sourceTreeCleanCheck: (directory) => git(
      directory,
      ["status", "--porcelain=v1", "--untracked-files=all"],
    ).trim() === "",
    migrationGateCheck: null,
    createSourceSnapshot: undefined,
    dependencyDigestCheck: undefined,
    stageAssets: async (value) => {
      stageCalls.push(value);
      const staged = await stageProductionAssets(value);
      stagedIndex.push(await readFile(
        join(value.destinationDirectory, "index.html"),
        "utf8",
      ));
      assert.equal(
        realpathSync(git(
          value.repositoryRoot,
          ["rev-parse", "--show-toplevel"],
        ).trim()),
        realpathSync(value.repositoryRoot),
      );
      return staged;
    },
    healthRecheck: async ({ timeoutMs }) => {
      healthChecks += 1;
      healthTimeouts.push(timeoutMs);
      return { ok: true, code: null, sourceCommit: healthChecks === 3 ? fixture.sourceCommit : FIXTURE_PREVIOUS_COMMIT };
    },
    checkWorkspacePackages: async () => {},
    checkEndpoints: async () => {},
    releasePreflight: async () => ({ state: "ready", blockers: [] }),
    spawn: (_command, args, spawnOptions) => {
      assert.match(spawnOptions.cwd, /\/repository\/apps\/worker$/u);
      if (args[0] === "d1") {
        d1Queries.push(args);
        const applied = args[2] === "USAGE_MONITOR_DB"
          ? FIXTURE_PRIMARY_MIGRATION
          : FIXTURE_LEDGER_MIGRATION;
        return {
          status: 0,
          stdout: JSON.stringify([{ results: [{ id: 1, name: applied }] }]),
          stderr: "",
        };
      }
      deployArgs.push(args);
      return { status: 0, stdout: "deployed", stderr: "" };
    },
  }));

  assert.equal(result.ok, true);
  assert.equal(result.code, "PRODUCTION_DEPLOYED");
  assert.equal(result.migrationGate, "no_unapplied_migrations");
  assert.deepEqual(result.pendingMigrations, []);
  assert.equal(healthChecks, 3);
  assert.deepEqual(healthTimeouts, [10_000, 10_000, 10_000]);
  assert.deepEqual(deployArgs, [[
    "deploy",
    "--env",
    "production",
    "--strict",
    "--var",
    `DEPLOYMENT_SOURCE_COMMIT:${fixture.sourceCommit}`,
  ]]);
  assert.equal(d1Queries.length, 2);
  assert.deepEqual(d1Queries.map((args) => args[2]), [
    "USAGE_MONITOR_DB",
    "DELETION_LEDGER",
  ]);
  for (const args of d1Queries) {
    assert.deepEqual(args.slice(3, 7), ["--remote", "--env", "production", "--command"]);
    assert.equal(args[7], PRODUCTION_MIGRATION_LEDGER_SQL);
    assert.equal(args[8], "--json");
  }
  assert.deepEqual(stageCalls[0].sourceDirectory, join(
    stageCalls[0].repositoryRoot,
    ".release-build",
    "public-release-site",
  ));
  assert.equal(stageCalls[0].expectedSourceCommit, fixture.sourceCommit);
  assert.notEqual(stageCalls[0].repositoryRoot, join(fixture.root, "apps"));
  assert.equal(stagedIndex[0], fixture.generatedFiles["index.html"]);
  await assert.rejects(
    readFile(join(stageCalls[0].sourceDirectory, "index.html")),
    { code: "ENOENT" },
  );
});

test("production deployment preserves verified outcome and refuses unsafe cleanup when the dependency link is repointed", async (t) => {
  const fixture = await immutableSnapshotFixture();
  t.after(async () => {
    await rm(fixture.root, { recursive: true, force: true });
  });
  const dependencyMarker = join(
    fixture.workerDirectory,
    "node_modules",
    "must-survive-cleanup.txt",
  );
  await writeFile(dependencyMarker, "external dependency remains\n");

  let snapshot;
  let dependencyLink;
  let expectedTarget;
  let healthChecks = 0;
  let spawned = false;
  let cleaned = false;
  try {
    const result = await runProductionDeployment(options({
      workerDirectory: fixture.workerDirectory,
      expectedSourceCommit: fixture.sourceCommit,
      sourceCommitCheck: (directory) => git(
        directory,
        ["rev-parse", "HEAD"],
      ).trim(),
      sourceTreeCleanCheck: (directory) => git(
        directory,
        ["status", "--porcelain=v1", "--untracked-files=all"],
      ).trim() === "",
      createSourceSnapshot: async (arguments_) => {
        snapshot = await createImmutableSourceSnapshot(arguments_);
        dependencyLink = join(snapshot.workerDirectory, "node_modules");
        expectedTarget = await readlink(dependencyLink);
        return snapshot;
      },
      // Use the real dependency digest so the pre-/post-Wrangler reverification
      // matches the real snapshot; the link is repointed only later, at cleanup.
      dependencyDigestCheck: undefined,
      releasePreflight: async () => ({ state: "ready", blockers: [] }),
      checkWorkspacePackages: async () => {},
      checkEndpoints: async () => {},
      stageAssets: async () => {},
      healthRecheck: async () => {
        healthChecks += 1;
        if (healthChecks === 3) {
          await rm(dependencyLink);
          await symlink(fixture.workerDirectory, dependencyLink, "dir");
        }
        return { ok: true, code: null, sourceCommit: healthChecks === 3 ? fixture.sourceCommit : FIXTURE_PREVIOUS_COMMIT };
      },
      spawn: () => {
        spawned = true;
        return { status: 0, stdout: "deployed", stderr: "" };
      },
    }));

    assert.equal(result.ok, true);
    assert.equal(result.code, "PRODUCTION_DEPLOYED");
    assert.equal(result.cleanup, "PRODUCTION_SOURCE_SNAPSHOT_CLEANUP_FAILED");
    assert.equal(result.outcome, "verified");
    assert.equal(result.coordination, "released");
    assert.equal(spawned, true);
    assert.equal(healthChecks, 3);
    assert.equal(
      await readFile(dependencyMarker, "utf8"),
      "external dependency remains\n",
    );
    assert.equal((await lstat(dependencyLink)).isSymbolicLink(), true);
    assert.equal(await readlink(dependencyLink), fixture.workerDirectory);
    assert.equal((await lstat(snapshot.repositoryRoot)).isDirectory(), true);
  } finally {
    if (snapshot && !cleaned) {
      try {
        await rm(dependencyLink);
        await symlink(expectedTarget, dependencyLink, "dir");
        await snapshot.cleanup();
        cleaned = true;
      } catch {
        // The test fixture cleanup below is the final bounded local cleanup.
      }
    }
  }
});

test("production deployment fails closed when the dependency tree digest changes before Wrangler", async () => {
  let spawned = false;
  const result = await runProductionDeployment(options({
    // The snapshot recorded FIXTURE_DEPENDENCY_DIGEST; the tree now digests to a
    // different value, modelling a post-snapshot compromise of the mutable
    // node_modules the deploy would otherwise execute from.
    dependencyDigestCheck: async () => "a".repeat(64),
    releasePreflight: async () => ({ state: "ready", blockers: [] }),
    checkWorkspacePackages: async () => {},
    checkEndpoints: async () => {},
    stageAssets: async () => {},
    healthRecheck: async () => ({ ok: true, code: null }),
    spawn: () => {
      spawned = true;
      return { status: 0, stdout: "deployed", stderr: "" };
    },
  }));
  assertDeploymentFailure(result, {
    ok: false,
    code: "PRODUCTION_DEPENDENCY_TREE_DIGEST_MISMATCH",
  });
  // The mismatch is caught before Wrangler runs: no deploy is executed.
  assert.equal(spawned, false);
});

test("production deployment fails closed when the dependency tree cannot be reverified", async () => {
  let spawned = false;
  const result = await runProductionDeployment(options({
    dependencyDigestCheck: async () => {
      throw new Error("dependency tree unreadable");
    },
    releasePreflight: async () => ({ state: "ready", blockers: [] }),
    checkWorkspacePackages: async () => {},
    checkEndpoints: async () => {},
    stageAssets: async () => {},
    healthRecheck: async () => ({ ok: true, code: null }),
    spawn: () => {
      spawned = true;
      return { status: 0 };
    },
  }));
  assertDeploymentFailure(result, {
    ok: false,
    code: "PRODUCTION_DEPENDENCY_TREE_VERIFICATION_FAILED",
  });
  assert.equal(spawned, false);
});

test("production deployment fails closed when generated release output is a symlink", async (t) => {
  const fixture = await immutableSnapshotFixture();
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const realSourceDirectory = join(fixture.root, "generated-source");
  await rename(fixture.sourceDirectory, realSourceDirectory);
  await symlink(realSourceDirectory, fixture.sourceDirectory, "dir");
  let spawned = false;
  const result = await runProductionDeployment(options({
    workerDirectory: fixture.workerDirectory,
    expectedSourceCommit: fixture.sourceCommit,
    sourceCommitCheck: (directory) => git(directory, ["rev-parse", "HEAD"]).trim(),
    sourceTreeCleanCheck: () => true,
    createSourceSnapshot: undefined,
    checkWorkspacePackages: async () => {},
    checkEndpoints: async () => {},
    releasePreflight: async () => ({ state: "ready", blockers: [] }),
    spawn: () => {
      spawned = true;
      return { status: 0 };
    },
  }));
  assertDeploymentFailure(result, {
    ok: false,
    code: "PRODUCTION_SOURCE_SNAPSHOT_UNAVAILABLE",
  });
  assert.equal(spawned, false);
});

// Re-pin: the second gate is no longer a receipt file; it is an explicit
// migration confirmation whenever the deploy carries unapplied migrations.
test("production deployment requires scoped confirmation and a migration confirmation before local gates or Wrangler", async () => {
  const calls = [];
  const gated = {
    releasePreflight: async () => {
      calls.push("preflight");
      return { state: "ready", blockers: [] };
    },
    checkWorkspacePackages: async () => calls.push("workspace"),
    checkEndpoints: async () => calls.push("endpoints"),
    stageAssets: async () => calls.push("assets"),
    spawn: () => calls.push("deploy"),
  };
  const result = await runProductionDeployment(options({
    confirmation: "DEPLOY_SOMETHING",
    ...gated,
  }));
  assert.deepEqual(result, { ok: false, code: "CONFIRMATION_REQUIRED" });
  assert.deepEqual(calls, []);

  const unconfirmed = await runProductionDeployment(options({
    migrationGateCheck: {
      ok: true,
      code: null,
      pending: ["USAGE_MONITOR_DB:0030_next.sql"],
    },
    ...gated,
  }));
  assertDeploymentFailure(unconfirmed, {
    ok: false,
    code: "PRODUCTION_MIGRATIONS_UNCONFIRMED",
    pendingMigrations: ["USAGE_MONITOR_DB:0030_next.sql"],
  });
  assert.deepEqual(calls, []);
});

test("production deployment fails closed when immutable source snapshot setup or cleanup fails", async () => {
  let spawned = false;
  const creationFailure = await runProductionDeployment(options({
    createSourceSnapshot: async () => {
      throw new Error("snapshot creation failed");
    },
    spawn: () => {
      spawned = true;
      return { status: 0 };
    },
  }));
  assertDeploymentFailure(creationFailure, {
    ok: false,
    code: "PRODUCTION_SOURCE_SNAPSHOT_UNAVAILABLE",
  });
  assert.equal(spawned, false);

  const cleanupFailure = await runProductionDeployment(options({
    migrationGateCheck: {
      ok: false,
      code: "PRODUCTION_MIGRATION_STATE_UNKNOWN",
    },
    createSourceSnapshot: async () => ({
      repositoryRoot: "/immutable/repository",
      workerDirectory: "/immutable/repository/apps/worker",
      dependencyDigest: FIXTURE_DEPENDENCY_DIGEST,
      dependencyPath: "/immutable/repository/apps/worker/node_modules",
      cleanup: async () => {
        throw new Error("snapshot cleanup failed");
      },
    }),
  }));
  assertDeploymentFailure(cleanupFailure, {
    ok: false,
    code: "PRODUCTION_MIGRATION_STATE_UNKNOWN",
    cleanup: "PRODUCTION_SOURCE_SNAPSHOT_CLEANUP_FAILED",
  });
});

// Re-pin: replaces the invalid/stale-receipt refusal tests. An undeterminable
// or drifted migration ledger, a mismatched confirmation, and a confirmation
// with nothing pending all fail closed before any local gate or Wrangler.
test("production deployment refuses an unknown, drifted, mismatched, or unexpected migration state before Wrangler", async () => {
  const calls = [];
  const gated = {
    releasePreflight: async () => {
      calls.push("preflight");
      return { state: "ready", blockers: [] };
    },
    checkWorkspacePackages: async () => calls.push("workspace"),
    checkEndpoints: async () => calls.push("endpoints"),
    stageAssets: async () => calls.push("assets"),
    spawn: () => calls.push("deploy"),
  };
  for (const code of [
    "PRODUCTION_MIGRATION_STATE_UNKNOWN",
    "PRODUCTION_MIGRATION_LEDGER_DRIFT",
  ]) {
    const result = await runProductionDeployment(options({
      migrationGateCheck: { ok: false, code },
      ...gated,
    }));
    assertDeploymentFailure(result, { ok: false, code });
  }

  const failedDiscovery = await runProductionDeployment(options({
    migrationGateCheck: null,
    determinePendingMigrations: async () => ({
      ok: false,
      code: "PRODUCTION_MIGRATION_STATE_UNKNOWN",
    }),
    ...gated,
  }));
  assertDeploymentFailure(failedDiscovery, {
    ok: false,
    code: "PRODUCTION_MIGRATION_STATE_UNKNOWN",
  });

  const pending = [
    "USAGE_MONITOR_DB:0030_next.sql",
    "DELETION_LEDGER:0003_next.sql",
  ];
  const mismatch = await runProductionDeployment(options({
    migrationGateCheck: { ok: true, code: null, pending },
    confirmedMigrations: "USAGE_MONITOR_DB:0031_other.sql",
    ...gated,
  }));
  assertDeploymentFailure(mismatch, {
    ok: false,
    code: "PRODUCTION_MIGRATIONS_CONFIRMATION_MISMATCH",
    pendingMigrations: pending,
  });

  const reordered = await runProductionDeployment(options({
    migrationGateCheck: { ok: true, code: null, pending },
    confirmedMigrations: [...pending].reverse().join(","),
    ...gated,
  }));
  assertDeploymentFailure(reordered, {
    ok: false,
    code: "PRODUCTION_MIGRATIONS_CONFIRMATION_MISMATCH",
    pendingMigrations: pending,
  });

  const unexpected = await runProductionDeployment(options({
    migrationGateCheck: { ok: true, code: null, pending: [] },
    confirmedMigrations: "USAGE_MONITOR_DB:0030_next.sql",
    ...gated,
  }));
  assertDeploymentFailure(unexpected, {
    ok: false,
    code: "PRODUCTION_MIGRATIONS_CONFIRMATION_UNEXPECTED",
    pendingMigrations: [],
  });
  assert.deepEqual(calls, []);
});

// Re-pin: replaces "valid production proof routes through local checks". A
// deploy with no unapplied migrations needs no receipt and no intake pause,
// and the live enrollment-open health body is accepted.
test("a no-unapplied-migration deployment routes through local checks and then the exact production Wrangler deploy", async () => {
  const calls = [];
  const healthCalls = [];
  const result = await runProductionDeployment(options({
    releasePreflight: async () => {
      calls.push("preflight");
      return { state: "ready", blockers: [] };
    },
    checkWorkspacePackages: async () => calls.push("workspace"),
    checkEndpoints: async () => calls.push("endpoints"),
    stageAssets: async () => calls.push("assets"),
    fetchImpl: async (url, request) => {
      healthCalls.push({ url: String(url), request });
      return jsonHealthResponse({ ...liveOpenHealth(), deployment: {
        sourceCommit: healthCalls.length === 3 ? FIXTURE_SOURCE_COMMIT : FIXTURE_PREVIOUS_COMMIT,
      } });
    },
    spawn: (_command, args) => {
      calls.push(args);
      return { status: 0, stdout: "deployed", stderr: "" };
    },
  }));
  assert.equal(result.ok, true);
  assert.equal(result.code, "PRODUCTION_DEPLOYED");
  assert.deepEqual(calls, [
    "preflight",
    "workspace",
    "endpoints",
    "assets",
    [
      "deploy",
      "--env",
      "production",
      "--strict",
      "--var",
      `DEPLOYMENT_SOURCE_COMMIT:${FIXTURE_SOURCE_COMMIT}`,
    ],
  ]);
  assert.equal(healthCalls.length, 3);
  assert.equal(healthCalls[0].url, HEALTH_URL);
  assert.equal(healthCalls[1].url, HEALTH_URL);
  assert.equal(healthCalls[0].request.method, "GET");
  assert.equal(healthCalls[0].request.credentials, "omit");
  assert.equal(healthCalls[0].request.redirect, "error");
  assert.equal(result.collectionAuthorized, false);
  assert.equal(result.migrationGate, "no_unapplied_migrations");
  assert.deepEqual(result.pendingMigrations, []);
  assert.equal(result.immediateHealthRecheck, "healthy");
  assert.equal(result.postDeployHealthRecheck, "healthy");
  assert.equal(result.postDeployPublicSurfaceRecheck, "public-only");
});

test("an explicitly confirmed migration deployment prints the exact pending set before Wrangler is spawned", async () => {
  const pending = [
    "USAGE_MONITOR_DB:0030_next.sql",
    "DELETION_LEDGER:0003_next.sql",
  ];
  const events = [];
  const result = await runProductionDeployment(options({
    migrationGateCheck: { ok: true, code: null, pending },
    confirmedMigrations: pending.join(","),
    log: (line) => events.push({ kind: "log", line }),
    releasePreflight: async () => ({ state: "ready", blockers: [] }),
    checkWorkspacePackages: async () => {},
    checkEndpoints: async () => {},
    stageAssets: async () => {},
    spawn: (_command, args) => {
      events.push({ kind: "deploy", args });
      return { status: 0, stdout: "deployed", stderr: "" };
    },
  }));
  assert.equal(result.ok, true);
  assert.equal(result.migrationGate, "unapplied_migrations_explicitly_confirmed");
  assert.deepEqual(result.pendingMigrations, pending);
  const logIndex = events.findIndex((event) => event.kind === "log");
  const deployIndex = events.findIndex((event) => event.kind === "deploy");
  assert.notEqual(logIndex, -1);
  assert.notEqual(deployIndex, -1);
  assert.equal(logIndex < deployIndex, true);
  for (const id of pending) {
    assert.equal(events[logIndex].line.includes(id), true);
  }
});

// Re-pin: "not-contained" became "unhealthy" — a post-deploy body that does
// not report status "ok" is still a failed deploy, but an enrollment-open
// body no longer is.
test("production deployment does not report success when the post-deploy health observation is ambiguous or unhealthy", async () => {
  for (const [name, postDeployFetch, expectedCode] of [
    [
      "unreachable",
      async () => {
        throw new Error("post-deploy network failure");
      },
      "PRODUCTION_POST_DEPLOY_HEALTH_RECHECK_UNREACHABLE",
    ],
    [
      "unhealthy",
      async () => jsonHealthResponse({
        ...liveOpenHealth(),
        status: "degraded",
      }),
      "PRODUCTION_POST_DEPLOY_HEALTH_RECHECK_UNHEALTHY",
    ],
  ]) {
    let fetchCount = 0;
    let spawned = false;
    const result = await runProductionDeployment(options({
      checkWorkspacePackages: async () => {},
      checkEndpoints: async () => {},
      stageAssets: async () => {},
      fetchImpl: async (url, request) => {
        fetchCount += 1;
        assert.equal(String(url), HEALTH_URL, name);
        assert.equal(request.method, "GET", name);
        return fetchCount <= 2
          ? jsonHealthResponse({ ...liveOpenHealth(), deployment: { sourceCommit: FIXTURE_PREVIOUS_COMMIT } })
          : postDeployFetch();
      },
      spawn: () => {
        spawned = true;
        return { status: 0, stdout: "deployed", stderr: "" };
      },
    }));
    assert.equal(spawned, true, name);
    assert.equal(fetchCount, 3, name);
    assertDeploymentFailure(result, { ok: false, code: expectedCode }, { outcome: "deployed_unverified", coordination: "held" });
  }
});

test("production deployment treats release preflight as a hard gate", async () => {
  const calls = [];
  const result = await runProductionDeployment(options({
    releasePreflight: async () => ({
      state: "blocked",
      blockers: ["LOCAL_SCHEMA_INCOMPLETE"],
    }),
    checkWorkspacePackages: async () => calls.push("workspace"),
    checkEndpoints: async () => calls.push("endpoints"),
    stageAssets: async () => calls.push("assets"),
    spawn: () => calls.push("deploy"),
  }));
  assertDeploymentFailure(result, {
    ok: false,
    code: "RELEASE_PREFLIGHT_BLOCKED",
    blockers: ["LOCAL_SCHEMA_INCOMPLETE"],
  });
  assert.deepEqual(calls, []);
});

// Re-pin: the enrollment-open body case was removed from this list — it is
// now a valid pre-deploy observation. The transport, redirect, header, and
// unhealthy-body refusals remain.
test("production deployment does not spawn Wrangler when immediate health recheck fails", async () => {
  for (const fetchImpl of [
    async () => {
      throw new Error("network");
    },
    async () => jsonHealthResponse({
      ...liveOpenHealth(),
      status: "degraded",
    }),
    async () => ({
      ...jsonHealthResponse(),
      url: "https://redirected.example.test/api/health",
    }),
    async () => ({
      ...jsonHealthResponse(),
      headers: {
        get(name) {
          return name === "cache-control" ? "public" : "nosniff";
        },
      },
    }),
  ]) {
    let spawned = false;
    const result = await runProductionDeployment(options({
      fetchImpl,
      checkWorkspacePackages: async () => {},
      checkEndpoints: async () => {},
      stageAssets: async () => {},
      spawn: () => {
        spawned = true;
        return { status: 0 };
      },
    }));
    assert.equal(spawned, false);
    assert.equal(result.ok, false);
    assert.match(result.code, /^PRODUCTION_HEALTH_RECHECK_/u);
  }
});

test("production deployment stops if the checked-out source revision changes before Wrangler", async () => {
  let spawned = false;
  const result = await runProductionDeployment(options({
    sourceCommitCheck: () => "deadbee",
    checkWorkspacePackages: async () => {},
    checkEndpoints: async () => {},
    stageAssets: async () => {},
    spawn: () => {
      spawned = true;
      return { status: 0 };
    },
  }));
  assert.deepEqual(result, {
    ok: false,
    code: "PRODUCTION_SOURCE_REVISION_CHANGED",
  });
  assert.equal(spawned, false);
});

test("production deployment rejects source revision movement across the Wrangler boundary", async () => {
  let spawned = false;
  let sourceMoved = false;
  const spawnCwds = [];
  const result = await runProductionDeployment(options({
    sourceCommitCheck: () => sourceMoved ? "deadbee" : FIXTURE_SOURCE_COMMIT,
    checkWorkspacePackages: async () => {},
    checkEndpoints: async () => {},
    stageAssets: async () => {},
    spawn: (_command, _args, spawnOptions) => {
      spawned = true;
      sourceMoved = true;
      spawnCwds.push(spawnOptions.cwd);
      return { status: 0, stdout: "deployed", stderr: "" };
    },
  }));
  assertDeploymentFailure(result, {
    ok: false,
    code: "PRODUCTION_SOURCE_REVISION_CHANGED",
  }, { outcome: "deployed_unverified", coordination: "held" });
  assert.equal(spawned, true);
  assert.deepEqual(spawnCwds, ["/immutable/repository/apps/worker"]);
});

// Re-pin: renamed from recheckProductionContainment. The transport gate is
// unchanged; the body gate now accepts a live enrollment-open service.
test("production health recheck requires the canonical URL and security headers and accepts an open live service", async () => {
  const calls = [];
  const result = await recheckProductionHealth({
    fetchImpl: async (url, request) => {
      calls.push({ url, request });
      return jsonHealthResponse();
    },
  });
  assert.deepEqual(result, { ok: true, code: null, sourceCommit: FIXTURE_SOURCE_COMMIT });
  assert.deepEqual(calls.map((call) => call.url), [HEALTH_URL]);
  assert.equal(calls[0].request.headers.accept, "application/json");

  const unhealthy = await recheckProductionHealth({
    fetchImpl: async () => jsonHealthResponse({ status: "degraded" }),
  });
  assert.deepEqual(unhealthy, {
    ok: false,
    code: "PRODUCTION_HEALTH_RECHECK_UNHEALTHY",
  });
});

async function migrationGateFixture() {
  const workerDirectory = await mkdtemp(
    join(tmpdir(), "usage-monitor-migration-gate-"),
  );
  await mkdir(join(workerDirectory, "migrations"), { recursive: true });
  await mkdir(join(workerDirectory, "deletion-ledger-migrations"), {
    recursive: true,
  });
  await writeFile(
    join(workerDirectory, "migrations", "0001_first.sql"),
    "CREATE TABLE first (id INTEGER PRIMARY KEY);\n",
  );
  await writeFile(
    join(workerDirectory, "migrations", "0002_second.sql"),
    "CREATE TABLE second (id INTEGER PRIMARY KEY);\n",
  );
  await writeFile(
    join(workerDirectory, "deletion-ledger-migrations", "0001_ledger.sql"),
    "CREATE TABLE ledger (id INTEGER PRIMARY KEY);\n",
  );
  return workerDirectory;
}

function ledgerSpawn(rowsByBinding, spawnedArgs = []) {
  return (command, args, spawnOptions) => {
    assert.equal(command, "/fake/wrangler");
    assert.equal(spawnOptions.stdio[0], "ignore");
    spawnedArgs.push(args);
    return {
      status: 0,
      stdout: JSON.stringify([{ results: rowsByBinding[args[2]] }]),
      stderr: "",
    };
  };
}

test("pending-migration discovery reads only the remote ledger and reports the exact unapplied set", async (t) => {
  const workerDirectory = await migrationGateFixture();
  t.after(() => rm(workerDirectory, { recursive: true, force: true }));

  const spawnedArgs = [];
  const upToDate = await determinePendingProductionMigrations({
    wrangler: "/fake/wrangler",
    workerDirectory,
    spawn: ledgerSpawn({
      USAGE_MONITOR_DB: [
        { id: 1, name: "0001_first.sql" },
        { id: 2, name: "0002_second.sql" },
      ],
      DELETION_LEDGER: [{ id: 1, name: "0001_ledger.sql" }],
    }, spawnedArgs),
  });
  assert.deepEqual(upToDate, { ok: true, code: null, pending: [] });
  assert.deepEqual(spawnedArgs, [
    [
      "d1",
      "execute",
      "USAGE_MONITOR_DB",
      "--remote",
      "--env",
      "production",
      "--command",
      PRODUCTION_MIGRATION_LEDGER_SQL,
      "--json",
    ],
    [
      "d1",
      "execute",
      "DELETION_LEDGER",
      "--remote",
      "--env",
      "production",
      "--command",
      PRODUCTION_MIGRATION_LEDGER_SQL,
      "--json",
    ],
  ]);

  const behind = await determinePendingProductionMigrations({
    wrangler: "/fake/wrangler",
    workerDirectory,
    spawn: ledgerSpawn({
      USAGE_MONITOR_DB: [{ id: 1, name: "0001_first.sql" }],
      DELETION_LEDGER: [{ id: 1, name: "0001_ledger.sql" }],
    }),
  });
  assert.deepEqual(behind, {
    ok: true,
    code: null,
    pending: ["USAGE_MONITOR_DB:0002_second.sql"],
  });
});

test("reconciled production ledger preserves the historical prefix and refuses alternate applied histories", async () => {
  const expected = EXPECTED_STAGING_MIGRATIONS;
  const incrementalPending = [
    "USAGE_MONITOR_DB:0050_preserve_authorized_graph_updates.sql",
    "USAGE_MONITOR_DB:0051_historical_window_dependencies.sql",
    "USAGE_MONITOR_DB:0052_prepared_source_days.sql",
    "USAGE_MONITOR_DB:0053_refresh_lane_watermarks.sql",
    "USAGE_MONITOR_DB:0054_current_analysis_queue.sql",
    "USAGE_MONITOR_DB:0055_captured_community_publication.sql",
    "USAGE_MONITOR_DB:0056_preparation_progress_counters.sql",
    "USAGE_MONITOR_DB:0057_accountless_enrollment_ledger.sql",
    "USAGE_MONITOR_DB:0058_accountless_upload_ownership.sql",
    "USAGE_MONITOR_DB:0059_accountless_upload_renewal.sql",
    "USAGE_MONITOR_DB:0060_public_contribution_sources.sql",
    "USAGE_MONITOR_DB:0061_accountless_history_retention.sql",
    "USAGE_MONITOR_DB:0062_v1_acquisition_vocabulary.sql",
  ];
  const ledgerRows = (names) => names.map((name, index) => ({ id: index + 1, name }));
  const historicalPrefix = expected.USAGE_MONITOR_DB.slice(0, 41);
  assert.equal(historicalPrefix.at(-1), "0041_community_model_composition_cache.sql");
  const calls = [];
  const inspect = (primary, spawnedArgs = []) => determinePendingProductionMigrations({
    wrangler: "/fake/wrangler",
    workerDirectory: checkedInWorkerDirectory,
    spawn: ledgerSpawn({
      USAGE_MONITOR_DB: ledgerRows(primary),
      DELETION_LEDGER: ledgerRows(expected.DELETION_LEDGER),
    }, spawnedArgs),
  });
  assert.deepEqual(await inspect(historicalPrefix, calls), {
    ok: true,
    code: null,
    pending: [
      "USAGE_MONITOR_DB:0042_community_model_composition.sql",
      "USAGE_MONITOR_DB:0043_analytical_input_fencing.sql",
      "USAGE_MONITOR_DB:0044_attribution_transport_staging.sql",
      "USAGE_MONITOR_DB:0045_attribution_domain_activation.sql",
      "USAGE_MONITOR_DB:0046_v1_quota_fit_projection.sql",
      "USAGE_MONITOR_DB:0047_community_analysis_work.sql",
      "USAGE_MONITOR_DB:0048_community_model_history.sql",
      "USAGE_MONITOR_DB:0049_preserve_published_graph.sql",
      ...incrementalPending,
    ],
  });
  const through45 = expected.USAGE_MONITOR_DB.slice(0, 45);
  assert.equal(through45.at(-1), "0045_attribution_domain_activation.sql");
  assert.deepEqual(await inspect(through45), {
    ok: true,
    code: null,
    pending: [
      "USAGE_MONITOR_DB:0046_v1_quota_fit_projection.sql",
      "USAGE_MONITOR_DB:0047_community_analysis_work.sql",
      "USAGE_MONITOR_DB:0048_community_model_history.sql",
      "USAGE_MONITOR_DB:0049_preserve_published_graph.sql",
      ...incrementalPending,
    ],
  });
  assert.deepEqual(await inspect(expected.USAGE_MONITOR_DB.slice(0, 46)), {
    ok: true,
    code: null,
    pending: [
      "USAGE_MONITOR_DB:0047_community_analysis_work.sql",
      "USAGE_MONITOR_DB:0048_community_model_history.sql",
      "USAGE_MONITOR_DB:0049_preserve_published_graph.sql",
      ...incrementalPending,
    ],
  });
  assert.deepEqual(await inspect(expected.USAGE_MONITOR_DB.slice(0, 47)), {
    ok: true,
    code: null,
    pending: [
      "USAGE_MONITOR_DB:0048_community_model_history.sql",
      "USAGE_MONITOR_DB:0049_preserve_published_graph.sql",
      ...incrementalPending,
    ],
  });
  assert.deepEqual(await inspect(expected.USAGE_MONITOR_DB.slice(0, 48)), {
    ok: true,
    code: null,
    pending: ["USAGE_MONITOR_DB:0049_preserve_published_graph.sql", ...incrementalPending],
  });
  for (const count of [49, 50, 51, 52, 53, 54, 55, 56, 57, 58, 59, 60, 61]) {
    assert.deepEqual(await inspect(expected.USAGE_MONITOR_DB.slice(0, count)), {
      ok: true, code: null, pending: incrementalPending.slice(count - 49),
    });
  }
  for (const applied of [
    [...through45, "0046_unreviewed_quota_index.sql"],
    [...through45, "0046_v1_quota_fit_cursor.sql"],
    [...through45.slice(0, 44), "0046_v1_quota_fit_projection.sql"],
    [...through45, "0046_v1_quota_fit_projection.sql", "0047_unreviewed_work.sql"],
    [...expected.USAGE_MONITOR_DB.slice(0, 47), "0048_unreviewed_model_history.sql"],
    [...expected.USAGE_MONITOR_DB.slice(0, 48), "0049_unreviewed_graph_preservation.sql"],
    ...[50, 51, 52, 53, 54, 55, 56, 57, 58, 59, 60, 61, 62].map(number => [...expected.USAGE_MONITOR_DB.slice(0, number - 1),
      `${String(number).padStart(4, "0")}_unreviewed.sql`]),
  ]) {
    const index = applied.findIndex((name, item) => name !== expected.USAGE_MONITOR_DB[item]);
    assert.deepEqual(await inspect(applied), {
      ok: false,
      code: "PRODUCTION_MIGRATION_LEDGER_DRIFT",
      detail: {
        binding: "USAGE_MONITOR_DB",
        appliedCount: applied.length,
        localCount: 62,
        firstMismatch: { index, applied: applied[index], local: expected.USAGE_MONITOR_DB[index] },
      },
    });
  }
  assert.deepEqual(await inspect(expected.USAGE_MONITOR_DB), { ok: true, code: null, pending: [] });
  for (const applied of [
    [...historicalPrefix.slice(0, 40), "0041_community_model_composition.sql"],
    [...historicalPrefix.slice(0, 40), "0041_community_model_composition.sql",
      "0042_analytical_input_fencing.sql", "0043_attribution_transport_staging.sql",
      "0044_attribution_domain_activation.sql"],
    [...historicalPrefix, "0041_community_model_composition.sql"],
  ]) {
    const result = await inspect(applied);
    const index = applied[40] === historicalPrefix[40] ? 41 : 40;
    assert.deepEqual(result, {
      ok: false,
      code: "PRODUCTION_MIGRATION_LEDGER_DRIFT",
      detail: {
        binding: "USAGE_MONITOR_DB",
        appliedCount: applied.length,
        localCount: 62,
        firstMismatch: { index, applied: applied[index], local: expected.USAGE_MONITOR_DB[index] },
      },
    });
  }
  assert.equal(calls.length, 2);
  assert.equal(calls.every((args) => args[0] === "d1" && args[1] === "execute"
    && args.includes(PRODUCTION_MIGRATION_LEDGER_SQL) && !args.includes("apply")), true);
});

test("pending-migration discovery fails closed on unreadable, drifted, or undeterminable state", async (t) => {
  const workerDirectory = await migrationGateFixture();
  t.after(() => rm(workerDirectory, { recursive: true, force: true }));

  const unknownRemote = await determinePendingProductionMigrations({
    wrangler: "/fake/wrangler",
    workerDirectory,
    spawn: ledgerSpawn({
      USAGE_MONITOR_DB: [{ id: 1, name: "9999_not_in_checkout.sql" }],
      DELETION_LEDGER: [{ id: 1, name: "0001_ledger.sql" }],
    }),
  });
  assert.deepEqual(unknownRemote, {
    ok: false,
    code: "PRODUCTION_MIGRATION_LEDGER_DRIFT",
    detail: {
      binding: "USAGE_MONITOR_DB",
      appliedCount: 1,
      localCount: 2,
      firstMismatch: {
        index: 0,
        applied: "9999_not_in_checkout.sql",
        local: "0001_first.sql",
      },
    },
  });

  const remoteAhead = await determinePendingProductionMigrations({
    wrangler: "/fake/wrangler",
    workerDirectory,
    spawn: ledgerSpawn({
      USAGE_MONITOR_DB: [
        { id: 1, name: "0001_first.sql" },
        { id: 2, name: "0002_second.sql" },
        { id: 3, name: "0003_unknown.sql" },
      ],
      DELETION_LEDGER: [{ id: 1, name: "0001_ledger.sql" }],
    }),
  });
  assert.deepEqual(remoteAhead, {
    ok: false,
    code: "PRODUCTION_MIGRATION_LEDGER_DRIFT",
    detail: {
      binding: "USAGE_MONITOR_DB",
      appliedCount: 3,
      localCount: 2,
      firstMismatch: {
        index: 2,
        applied: "0003_unknown.sql",
        local: null,
      },
    },
  });

  const queryFailure = await determinePendingProductionMigrations({
    wrangler: "/fake/wrangler",
    workerDirectory,
    spawn: () => ({ status: 1, stdout: "", stderr: "unauthorized" }),
  });
  assert.deepEqual(queryFailure, {
    ok: false,
    code: "PRODUCTION_MIGRATION_STATE_UNKNOWN",
    detail: {
      stage: "wrangler-exit",
      binding: "USAGE_MONITOR_DB",
      status: 1,
      stderr: "unauthorized",
    },
  });

  const malformedOutput = await determinePendingProductionMigrations({
    wrangler: "/fake/wrangler",
    workerDirectory,
    spawn: () => ({ status: 0, stdout: "not-json", stderr: "" }),
  });
  assert.deepEqual(malformedOutput, {
    ok: false,
    code: "PRODUCTION_MIGRATION_STATE_UNKNOWN",
    detail: {
      stage: "ledger-parse",
      binding: "USAGE_MONITOR_DB",
      stdout: "not-json",
      stderr: "",
    },
  });

  const nonSequentialLedger = await determinePendingProductionMigrations({
    wrangler: "/fake/wrangler",
    workerDirectory,
    spawn: ledgerSpawn({
      USAGE_MONITOR_DB: [{ id: 2, name: "0001_first.sql" }],
      DELETION_LEDGER: [{ id: 1, name: "0001_ledger.sql" }],
    }),
  });
  assert.deepEqual(nonSequentialLedger, {
    ok: false,
    code: "PRODUCTION_MIGRATION_STATE_UNKNOWN",
    detail: {
      stage: "ledger-sequence",
      binding: "USAGE_MONITOR_DB",
      rowCount: 1,
    },
  });

  await rm(join(workerDirectory, "deletion-ledger-migrations"), {
    recursive: true,
    force: true,
  });
  const missingDirectory = await determinePendingProductionMigrations({
    wrangler: "/fake/wrangler",
    workerDirectory,
    spawn: ledgerSpawn({
      USAGE_MONITOR_DB: [
        { id: 1, name: "0001_first.sql" },
        { id: 2, name: "0002_second.sql" },
      ],
    }),
  });
  assert.deepEqual(missingDirectory, {
    ok: false,
    code: "PRODUCTION_MIGRATION_STATE_UNKNOWN",
    detail: {
      stage: "local-migration-inventory",
      binding: "DELETION_LEDGER",
      migrationsDir: "deletion-ledger-migrations",
    },
  });
});

test("production public-surface recheck requires a public root and real 404s for private assets", async () => {
  const calls = [];
  const result = await recheckProductionPublicSurface({
    fetchImpl: async (url, request) => {
      calls.push({ url: String(url), request });
      if (String(url) === PUBLIC_ROOT_URL) {
        return textResponse(String(url), publicRootHtml());
      }
      if (String(url) === PUBLIC_ROBOTS_URL) {
        return textResponse(String(url), publicRobots(), {
          contentType: "text/plain; charset=utf-8",
        });
      }
      if (String(url) === PUBLIC_SITEMAP_URL) {
        return textResponse(String(url), publicSitemap(), {
          contentType: "application/xml; charset=utf-8",
        });
      }
      if (String(url) === PUBLIC_WWW_ROOT_URL) {
        return textResponse(String(url), "", {
          location: PUBLIC_ROOT_URL,
          status: 308,
        });
      }
      return textResponse(String(url), "not found", {
        status: 404,
        contentType: "text/plain; charset=utf-8",
      });
    },
  });
  assert.deepEqual(result, { ok: true, code: null });
  assert.equal(calls[0].url, PUBLIC_ROOT_URL);
  assert.equal(calls[0].request.headers.accept, "text/html");
  assert.equal(calls[1].url, PUBLIC_ROBOTS_URL);
  assert.equal(calls[2].url, PUBLIC_SITEMAP_URL);
  assert.equal(calls[3].url, PUBLIC_WWW_ROOT_URL);
  assert.equal(calls[3].request.redirect, "manual");
  assert.equal(calls.length, 17);
  assert.equal(calls.some(({ url }) => url === new URL(
    "/telemetry-shared.generated.js",
    PUBLIC_ROOT_URL,
  ).href), true);
  assert.equal(calls.some(({ url }) => url === new URL(
    "/api/v1/admin/community/allowance-preview",
    PUBLIC_ROOT_URL,
  ).href), true);
  assert.equal(calls.some(({ url }) => url === new URL(
    "/api/v1/admin/database-health",
    PUBLIC_ROOT_URL,
  ).href), true);
  assert.equal(calls.some(({ url }) => url === new URL(
    "/api/v1/admin/reconstruction-progress",
    PUBLIC_ROOT_URL,
  ).href), true);
  assert.equal(calls.some(({ url }) => url === new URL(
    "/api/v1/admin/performance-intake",
    PUBLIC_ROOT_URL,
  ).href), true);
});

test("production public-surface recheck rejects dashboard markers at the root", async () => {
  const result = await recheckProductionPublicSurface({
    fetchImpl: async (url) => textResponse(
      String(url),
      publicRootHtml(
        '<main id="share-panel"><script src="./app.js"></script></main>',
      ),
    ),
  });
  assert.deepEqual(result, {
    ok: false,
    code: "PRODUCTION_PUBLIC_SURFACE_PRIVATE_ROOT_EXPOSED",
  });
});

test("production public-surface recheck rejects any publicly served private asset", async () => {
  const result = await recheckProductionPublicSurface({
    fetchImpl: async (url) => {
      if (String(url) === PUBLIC_ROOT_URL) {
        return textResponse(String(url), publicRootHtml());
      }
      if (String(url) === PUBLIC_ROBOTS_URL) {
        return textResponse(String(url), publicRobots(), {
          contentType: "text/plain; charset=utf-8",
        });
      }
      if (String(url) === PUBLIC_SITEMAP_URL) {
        return textResponse(String(url), publicSitemap(), {
          contentType: "application/xml; charset=utf-8",
        });
      }
      if (String(url) === PUBLIC_WWW_ROOT_URL) {
        return textResponse(String(url), "", {
          location: PUBLIC_ROOT_URL,
          status: 308,
        });
      }
      return textResponse(String(url), "private source", {
        status: 200,
        contentType: "text/javascript; charset=utf-8",
      });
    },
  });
  assert.deepEqual(result, {
    ok: false,
    code: "PRODUCTION_PUBLIC_SURFACE_PRIVATE_ASSET_EXPOSED",
  });
});

test("typed deployment preparation binds the pinned predecessor, candidate config, and read-only schema gate", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "production-typed-candidate-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, "wrangler.jsonc"), "{}\n");
  const previous = FIXTURE_PREVIOUS_COMMIT;
  const source = FIXTURE_SOURCE_COMMIT;
  const baseline = {
    schema: "production-live-config-v1",
    sourceCommit: previous,
    versionId: "11111111-1111-4111-8111-111111111111",
    fingerprint: "f".repeat(64),
  };
  const inventory = { snapshot: baseline };
  let captures = 0;
  const provider = {
    capture: async () => {
      captures += 1;
      return { snapshot: { ...baseline } };
    },
    query: async () => ({ success: true, results: [] }),
  };
  const candidate = {
    env: {
      production: {
        vars: {
          TELEMETRY_STORAGE_MODE: "typed",
          TELEMETRY_STORAGE_NAMESPACE: "synthetic-namespace",
        },
      },
    },
  };
  const configTools = {
    createSnapshot: (value) => value.snapshot,
    render: ({ sourceCommit }) => ({
      ...candidate,
      env: {
        production: {
          vars: {
            ...candidate.env.production.vars,
            DEPLOYMENT_SOURCE_COMMIT: sourceCommit,
          },
        },
      },
    }),
    verify: () => ({ ok: true, code: null }),
  };
  const prepared = await prepareTypedProductionDeployment({
    inventory,
    provider,
    workerDirectory: root,
    sourceCommit: source,
    expectedPreviousSourceCommit: previous,
    configTools,
    buildSchemas: async () => ({ expectedSchemas: { primary: {}, analytics: {}, ledger: {} } }),
    inspectTyped: async ({ config }) => {
      assert.equal(config.mode, "typed");
      assert.equal(config.sourceNamespace, "synthetic-namespace");
      return { ok: true, code: "TYPED_PRODUCTION_PREFLIGHT_PASSED" };
    },
  });
  assert.equal(prepared.ok, true);
  assert.equal(captures, 1);
  assert.equal(prepared.configSha256.length, 64);
  assert.equal(prepared.baseline.sourceCommit, previous);
});

test("typed operation identity pins live config, schema inputs, and retained public release", async () => {
  const previous = FIXTURE_PREVIOUS_COMMIT;
  const result = await createTypedProductionOperationPin({
    inventory: { snapshot: {
      sourceCommit: previous,
      fingerprint: "f".repeat(64),
    } },
    workerDirectory: "/synthetic/worker",
    expectedPreviousSourceCommit: previous,
    retainedPublicSourceCommit: "d".repeat(40),
    expectedLiveManifestSha256: "e".repeat(64),
    configTools: { createSnapshot: (value) => value.snapshot },
    buildSchemas: async () => ({
      schema: "production-typed-schema-v1",
      inputSha256: {
        primary: "1".repeat(64),
        analytics: "2".repeat(64),
        ledger: "3".repeat(64),
      },
      expectedSchemas: {
        primary: { schemaSha256: "4".repeat(64) },
        analytics: { schemaSha256: "5".repeat(64) },
        ledger: { schemaSha256: "6".repeat(64) },
      },
      operatorSchemaSourceSha256: "7".repeat(64),
    }),
  });
  assert.deepEqual(result, {
    ok: true,
    pin: {
      schema: "production-typed-operation-v1",
      liveConfigurationFingerprint: "f".repeat(64),
      predecessorSourceCommit: previous,
      retainedPublicSourceCommit: "d".repeat(40),
      expectedLiveManifestSha256: "e".repeat(64),
      expectedSchemaIdentity: {
        schema: "production-typed-schema-v1",
        inputSha256: {
          primary: "1".repeat(64),
          analytics: "2".repeat(64),
          ledger: "3".repeat(64),
        },
        schemaSha256: {
          primary: "4".repeat(64),
          analytics: "5".repeat(64),
          ledger: "6".repeat(64),
        },
        operatorSchemaSourceSha256: "7".repeat(64),
      },
    },
  });
});

test("typed deployment revalidation allows only the intended source movement after Wrangler", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "production-typed-revalidate-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const configPath = join(root, "wrangler.jsonc");
  const configBytes = Buffer.from('{"env":{"production":{"vars":{"TELEMETRY_STORAGE_MODE":"typed","TELEMETRY_STORAGE_NAMESPACE":"synthetic"}}}}\n');
  await writeFile(configPath, configBytes);
  await chmod(configPath, 0o600);
  const previous = FIXTURE_PREVIOUS_COMMIT;
  const source = FIXTURE_SOURCE_COMMIT;
  const baseline = {
    sourceCommit: previous,
    versionId: "11111111-1111-4111-8111-111111111111",
    fingerprint: "f".repeat(64),
  };
  const after = {
    sourceCommit: source,
    versionId: "22222222-2222-4222-8222-222222222222",
    fingerprint: baseline.fingerprint,
  };
  let current = { ...baseline, versionId: "33333333-3333-4333-8333-333333333333" };
  const provider = {
    capture: async () => ({ snapshot: current }),
    query: async () => ({ success: true, results: [] }),
  };
  const typedDeployment = {
    baseline,
    currentInventory: { snapshot: baseline },
    configSha256: createHash("sha256").update(configBytes).digest("hex"),
    expectedSchemas: { primary: {}, analytics: {}, ledger: {} },
    provider,
    inspectTyped: async () => ({ ok: true, code: "TYPED_PRODUCTION_PREFLIGHT_PASSED" }),
    configTools: {
      createSnapshot: (value) => value.snapshot,
      verify: () => ({ ok: true, code: null }),
    },
  };
  assert.deepEqual(await revalidateTypedProductionDeployment({
    typedDeployment,
    configPath,
    sourceCommit: source,
    expectedPreviousSourceCommit: previous,
    phase: "before",
  }), { ok: false, code: "PRODUCTION_TYPED_LIVE_CHANGED" });
  current = after;
  assert.deepEqual(await revalidateTypedProductionDeployment({
    typedDeployment,
    configPath,
    sourceCommit: source,
    expectedPreviousSourceCommit: previous,
    phase: "after",
  }), { ok: true, code: null, phase: "after" });
  current = { ...after, fingerprint: "e".repeat(64) };
  assert.deepEqual(await revalidateTypedProductionDeployment({
    typedDeployment,
    configPath,
    sourceCommit: source,
    expectedPreviousSourceCommit: previous,
    phase: "after",
  }), { ok: false, code: "PRODUCTION_TYPED_POST_DEPLOY_LIVE_MISMATCH" });
});

test("typed pre-deploy revalidation refuses live drift during schema queries", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "production-typed-revalidate-drift-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const configPath = join(root, "wrangler.jsonc");
  const configBytes = Buffer.from(
    '{"env":{"production":{"vars":{"TELEMETRY_STORAGE_MODE":"typed","TELEMETRY_STORAGE_NAMESPACE":"synthetic"}}}}\n',
  );
  await writeFile(configPath, configBytes);
  await chmod(configPath, 0o600);
  const previous = FIXTURE_PREVIOUS_COMMIT;
  const baseline = {
    sourceCommit: previous,
    versionId: "11111111-1111-4111-8111-111111111111",
    fingerprint: "f".repeat(64),
  };
  const drifted = { ...baseline, fingerprint: "e".repeat(64) };
  let current = baseline;
  let captures = 0;
  let queries = 0;
  const provider = {
    capture: async () => {
      captures += 1;
      return { snapshot: current };
    },
    query: async () => {
      queries += 1;
      current = drifted;
      return { success: true, results: [] };
    },
  };
  const typedDeployment = {
    baseline,
    currentInventory: { snapshot: baseline },
    configSha256: createHash("sha256").update(configBytes).digest("hex"),
    expectedSchemas: { primary: {}, analytics: {}, ledger: {} },
    provider,
    inspectTyped: async ({ runQuery }) => {
      await runQuery("USAGE_MONITOR_DB", "fixed-schema-query");
      return { ok: true, code: "TYPED_PRODUCTION_PREFLIGHT_PASSED" };
    },
    configTools: {
      createSnapshot: (value) => value.snapshot,
      verify: () => ({ ok: true, code: null }),
    },
  };
  assert.deepEqual(await revalidateTypedProductionDeployment({
    typedDeployment,
    configPath,
    sourceCommit: FIXTURE_SOURCE_COMMIT,
    expectedPreviousSourceCommit: previous,
    phase: "before",
  }), { ok: false, code: "PRODUCTION_TYPED_LIVE_CHANGED" });
  assert.equal(captures, 2);
  assert.equal(queries, 1);
});

test("typed deployment refuses an unqualified inventory before Wrangler", async () => {
  const calls = [];
  const result = await runProductionDeployment(readyOptions({
    typedProduction: {
      inventory: {},
      provider: { capture: async () => {}, query: async () => {} },
    },
    retainedPublicSourceCommit: FIXTURE_PREVIOUS_COMMIT,
    expectedLiveManifestSha256: "1".repeat(64),
    migrationGateCheck: { ok: true, code: null, pending: ["USAGE_MONITOR_DB:0001_schema.sql"] },
    stageAssets: async () => calls.push("assets"),
    spawn: () => calls.push("deploy"),
  }));
  assert.equal(result.ok, false);
  assert.equal(result.code, "PRODUCTION_LIVE_CONFIG_INVENTORY_INVALID");
  assert.deepEqual(calls, []);
});

test("legacy deployment refuses typed public asset pins before snapshot", async () => {
  for (const pins of [
    { candidatePublicManifestSha256: "2".repeat(64) },
    { retainedPublicSourceCommit: FIXTURE_PREVIOUS_COMMIT },
    { expectedLiveManifestSha256: "1".repeat(64) },
    {
      retainedPublicSourceCommit: FIXTURE_PREVIOUS_COMMIT,
      expectedLiveManifestSha256: "1".repeat(64),
    },
  ]) {
    const calls = [];
    const result = await runProductionDeployment(readyOptions({
      ...pins,
      createSourceSnapshot: async () => {
        calls.push("snapshot");
        throw new Error("snapshot must not run");
      },
      stageAssets: async () => calls.push("assets"),
      spawn: () => calls.push("deploy"),
    }));
    assert.deepEqual(result, { ok: false, code: "PRODUCTION_TYPED_INPUT_INVALID" });
    assert.deepEqual(calls, []);
  }
});

test("typed deployment refuses a caller-supplied manifest gate bypass", async () => {
  const calls = [];
  const baseline = {
    sourceCommit: FIXTURE_PREVIOUS_COMMIT,
    fingerprint: "f".repeat(64),
  };
  const result = await runProductionDeployment(readyOptions({
    typedProduction: {
      inventory: { snapshot: baseline },
      provider: { capture: async () => {}, query: async () => {} },
      configTools: { createSnapshot: (value) => value.snapshot },
      buildSchemas: async () => ({
        schema: "production-typed-schema-v1",
        inputSha256: {
          primary: "1".repeat(64),
          analytics: "2".repeat(64),
          ledger: "3".repeat(64),
        },
        expectedSchemas: {
          primary: { schemaSha256: "4".repeat(64) },
          analytics: { schemaSha256: "5".repeat(64) },
          ledger: { schemaSha256: "6".repeat(64) },
        },
        operatorSchemaSourceSha256: "7".repeat(64),
      }),
    },
    retainedPublicSourceCommit: FIXTURE_PREVIOUS_COMMIT,
    expectedLiveManifestSha256: "1".repeat(64),
    publicReleaseManifestRecheck: null,
    stageAssets: async () => calls.push("assets"),
    spawn: () => calls.push("deploy"),
  }));
  assert.deepEqual(result, { ok: false, code: "PRODUCTION_TYPED_INPUT_INVALID" });
  assert.deepEqual(calls, []);
});

test("typed deployment rejects a contradictory nested predecessor before pinning", async () => {
  const calls = [];
  const result = await runProductionDeployment(readyOptions({
    typedProduction: {
      expectedPreviousSourceCommit: FIXTURE_SOURCE_COMMIT,
      inventory: {},
      provider: { capture: async () => {}, query: async () => {} },
    },
    retainedPublicSourceCommit: FIXTURE_PREVIOUS_COMMIT,
    expectedLiveManifestSha256: "1".repeat(64),
    createSourceSnapshot: async () => calls.push("snapshot"),
    coordinationFactory: () => calls.push("coordination"),
  }));
  assert.deepEqual(result, {
    ok: false,
    code: "PRODUCTION_TYPED_PREDECESSOR_MISMATCH",
  });
  assert.deepEqual(calls, []);
});

const FIXTURE_ROLLBACK_SITE_COMMIT = "d".repeat(40);
for (const mode of ["retained", "candidate", "rollback", "rollback-off-line", "replaced-off-line", "replaced-unproven",
  "bad-preimage", "bad-postimage", "mutated-options"]) test(`typed deployment preserves immutable config and manifest transition: ${mode}`, async (t) => {
  const candidate = mode === "retained" ? null : "2".repeat(64);
  const rollbackSource = mode.startsWith("rollback") ? FIXTURE_ROLLBACK_SITE_COMMIT : null;
  const manifestChecks = [];
  const replacedChecks = [];
  const fixture = await immutableSnapshotFixture();
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const baseline = {
    sourceCommit: FIXTURE_PREVIOUS_COMMIT,
    versionId: "11111111-1111-4111-8111-111111111111",
    fingerprint: "f".repeat(64),
  };
  const source = {
    sourceCommit: fixture.sourceCommit,
    versionId: "22222222-2222-4222-8222-222222222222",
    fingerprint: baseline.fingerprint,
  };
  let deployed = false;
  let captures = 0;
  const provider = {
    capture: async () => ({
      snapshot: (++captures >= 3 && deployed) ? source : baseline,
    }),
    query: async () => ({ success: true, results: [] }),
  };
  const configTools = {
    createSnapshot: (value) => value.snapshot,
    render: ({ sourceCommit }) => ({
      env: {
        production: {
          vars: {
            DEPLOYMENT_SOURCE_COMMIT: sourceCommit,
            TELEMETRY_STORAGE_MODE: "typed",
            TELEMETRY_STORAGE_NAMESPACE: "synthetic-namespace",
          },
        },
      },
    }),
    verify: () => ({ ok: true, code: null }),
  };
  const healthRecheck = async () => ({
    ok: true,
    code: null,
    sourceCommit: deployed ? fixture.sourceCommit : FIXTURE_PREVIOUS_COMMIT,
  });
  const configured = options({
    workerDirectory: fixture.workerDirectory,
    expectedSourceCommit: fixture.sourceCommit,
    sourceCommitCheck: (directory) => git(directory, ["rev-parse", "HEAD"]).trim(),
    sourceTreeCleanCheck: (directory) => git(
      directory,
      ["status", "--porcelain=v1", "--untracked-files=all"],
    ).trim() === "",
    createSourceSnapshot: (arguments_) => {
      if (mode === "mutated-options") configured.candidatePublicManifestSha256 = "3".repeat(64);
      return createImmutableSourceSnapshot(arguments_);
    },
    dependencyDigestCheck: undefined,
    typedProduction: {
      inventory: { snapshot: baseline },
      provider,
      configTools,
      buildSchemas: async () => ({
        schema: "production-typed-schema-v1",
        inputSha256: {
          primary: "1".repeat(64),
          analytics: "2".repeat(64),
          ledger: "3".repeat(64),
        },
        expectedSchemas: {
          primary: { schemaSha256: "4".repeat(64) },
          analytics: { schemaSha256: "5".repeat(64) },
          ledger: { schemaSha256: "6".repeat(64) },
        },
        operatorSchemaSourceSha256: "7".repeat(64),
      }),
      inspectTyped: async ({ config }) => {
        assert.equal(config.mode, "typed");
        return { ok: true, code: "TYPED_PRODUCTION_PREFLIGHT_PASSED" };
      },
    },
    retainedPublicSourceCommit: FIXTURE_PREVIOUS_COMMIT,
    expectedLiveManifestSha256: "1".repeat(64),
    candidatePublicManifestSha256: candidate,
    ...(rollbackSource === null ? {} : { candidatePublicSourceCommit: rollbackSource }),
    ...(mode === "rollback-off-line"
      ? { coordinationFactory: () => ({ ...coordinationFixture(), isAncestor: (previous) => previous !== rollbackSource }) }
      : {}),
    // The replaced site's source must be on the live line: (replaced, live).
    ...(mode === "replaced-off-line"
      ? { coordinationFactory: () => ({ ...coordinationFixture(),
        isAncestor: (previous, later) => !(previous === FIXTURE_PREVIOUS_COMMIT && later === FIXTURE_PREVIOUS_COMMIT) }) }
      : {}),
    migrationGateCheck: null,
    determinePendingMigrations: async () => assert.fail("Qualified typed roles must not query the legacy migration ledger"),
    releasePreflight: async () => ({ state: "ready", blockers: [] }),
    checkWorkspacePackages: async () => {},
    checkEndpoints: async () => {},
    stageAssets: async ({ repositoryRoot, expectedSourceCommit, retainedPublicSourceCommit, expectedLiveManifestSha256 }) => {
      assert.equal(expectedSourceCommit, fixture.sourceCommit);
      assert.equal(retainedPublicSourceCommit, candidate === null
        ? FIXTURE_PREVIOUS_COMMIT
        : rollbackSource ?? fixture.sourceCommit);
      assert.equal(expectedLiveManifestSha256, candidate ?? "1".repeat(64));
      assert.equal(realpathSync(repositoryRoot), repositoryRoot);
      const configMetadata = await lstat(
        join(repositoryRoot, "apps", "worker", "wrangler.jsonc"),
      );
      assert.equal(configMetadata.mode & 0o777, 0o600);
    },
    publicReleaseManifestRecheck: async ({ expectedSha256, includeBytes }) => {
      manifestChecks.push(expectedSha256);
      assert.equal(expectedSha256, deployed ? candidate ?? "1".repeat(64) : "1".repeat(64));
      // Only the pre-upload check of a changed site needs the live bytes.
      assert.equal(includeBytes, deployed ? undefined : candidate !== null);
      return {
        ok: !(mode === "bad-preimage" && !deployed) && !(mode === "bad-postimage" && deployed),
        code: null,
        ...(includeBytes ? { bytes: Buffer.from("synthetic live manifest bytes") } : {}),
      };
    },
    replacedPublicSourceCheck: async ({ repositoryRoot, sourceCommit, manifestBytes }) => {
      replacedChecks.push(sourceCommit);
      assert.equal(realpathSync(repositoryRoot), repositoryRoot);
      assert.notEqual(repositoryRoot, fixture.root);
      assert.equal(manifestBytes.toString("utf8"), "synthetic live manifest bytes");
      if (mode === "replaced-unproven") throw new Error("provenance does not match");
      return { publicSourceCommit: sourceCommit };
    },
    publicSurfaceRecheck: async () => ({ ok: true, code: null }),
    healthRecheck,
    spawn: () => {
      deployed = true;
      return { status: 0, stdout: "deployed", stderr: "" };
    },
  });
  const result = await runProductionDeployment(configured);
  if (mode === "rollback-off-line" || mode === "replaced-off-line") {
    // The rollback site's commit must be in the deploy source, and the
    // replaced site's on the live line: refused before the journal, the lock
    // or Wrangler.
    assert.deepEqual(result, { ok: false, code: mode === "rollback-off-line"
      ? "PRODUCTION_CANDIDATE_PUBLIC_SOURCE_NOT_ANCESTOR"
      : "PRODUCTION_REPLACED_PUBLIC_SOURCE_NOT_ON_LIVE_LINE" });
    assert.equal(deployed, false);
    assert.deepEqual(manifestChecks, []);
    return;
  }
  if (mode === "replaced-unproven") {
    // The live manifest matched its sha256 but not the named source commit:
    // nothing is uploaded and the lock was never taken.
    assert.equal(result.code, "PRODUCTION_REPLACED_PUBLIC_SOURCE_UNPROVEN");
    assert.equal(result.outcome, "not_started");
    assert.equal(result.coordination, "not_acquired");
    assert.equal(deployed, false);
    assert.deepEqual(manifestChecks, ["1".repeat(64)]);
    assert.deepEqual(replacedChecks, [FIXTURE_PREVIOUS_COMMIT]);
    return;
  }
  if (["bad-preimage", "bad-postimage"].includes(mode)) {
    assert.equal(result.ok, false);
    assert.equal(deployed, mode === "bad-postimage");
    assert.equal(result.outcome, mode === "bad-postimage" ? "deployed_unverified" : "not_started");
    assert.equal(result.coordination, mode === "bad-postimage" ? "held" : "not_acquired");
    assert.equal(result.code, "PRODUCTION_TYPED_PUBLIC_RELEASE_MANIFEST_INVALID");
    return;
  }
  assert.deepEqual(manifestChecks, ["1".repeat(64), candidate ?? "1".repeat(64)]);
  assert.deepEqual(replacedChecks, candidate === null ? [] : [FIXTURE_PREVIOUS_COMMIT]);
  assert.equal(result.ok, true);
  assert.equal(result.code, "PRODUCTION_DEPLOYED");
  assert.equal(captures, 4);
  const record = await readOperation(configured.operationDirectory);
  assert.equal(record.state.typed.candidatePublicManifestSha256 ?? null, candidate);
  assert.equal(record.state.typed.candidatePublicSourceCommit ?? null, rollbackSource);
  assert.equal(record.state.typed.schema, "production-typed-operation-v1");
  assert.equal(record.state.typed.liveConfigurationFingerprint, baseline.fingerprint);
  assert.equal(record.state.typed.retainedPublicSourceCommit, FIXTURE_PREVIOUS_COMMIT);
  assert.equal(record.state.typed.expectedLiveManifestSha256, "1".repeat(64));
  assert.equal(record.state.typed.expectedSchemaIdentity.schema, "production-typed-schema-v1");
  assert.deepEqual(await reconcileProductionDeployment({
    operationDirectory: configured.operationDirectory,
    workerDirectory: fixture.workerDirectory,
    confirmation: "RECONCILE_PRODUCTION_DEPLOYMENT",
    executorStopped: true,
  }), {
    ok: false,
    code: "PRODUCTION_TYPED_RECONCILIATION_UNSUPPORTED",
  });
});

test("typed reconciliation rechecks journal pins and all live gates before releasing ownership", async () => {
  const directory = operationDirectory();
  const lock = coordinationFixture();
  const schemaInput = {
    analytics: "1".repeat(64),
    ledger: "2".repeat(64),
    primary: "3".repeat(64),
  };
  const schemaSha = {
    analytics: "4".repeat(64),
    ledger: "5".repeat(64),
    primary: "6".repeat(64),
  };
  const expected = {
    schema: "production-typed-schema-v1",
    inputSha256: schemaInput,
    expectedSchemas: Object.fromEntries(Object.entries(schemaSha).map(([role, sha]) => [role, { schemaSha256: sha }])),
    operatorSchemaSourceSha256: "7".repeat(64),
  };
  const pin = {
    schema: "production-typed-operation-v1",
    liveConfigurationFingerprint: "8".repeat(64),
    predecessorSourceCommit: FIXTURE_PREVIOUS_COMMIT,
    retainedPublicSourceCommit: FIXTURE_PREVIOUS_COMMIT,
    expectedLiveManifestSha256: "9".repeat(64),
    expectedSchemaIdentity: {
      schema: "production-typed-schema-v1",
      inputSha256: schemaInput,
      schemaSha256: schemaSha,
      operatorSchemaSourceSha256: "7".repeat(64),
    },
  };
  const binding = {
    sourceCommit: FIXTURE_SOURCE_COMMIT,
    previousSourceCommit: FIXTURE_PREVIOUS_COMMIT,
    confirmedMigrations: null,
    typed: pin,
  };
  const operation = await openOperation({ directory, kind: "production", binding });
  await operation.save({
    ...binding,
    owner: FIXTURE_OWNER,
    stage: "failed",
    outcome: "deployed_unverified",
    code: "PRODUCTION_POST_DEPLOY_SOURCE_MISMATCH",
    lock: "held",
  });
  operation.close();
  lock.acquire(FIXTURE_OWNER);
  const live = {
    sourceCommit: FIXTURE_SOURCE_COMMIT,
    versionId: "22222222-2222-4222-8222-222222222222",
    fingerprint: pin.liveConfigurationFingerprint,
  };
  let actual = live;
  let manifestOk = true;
  let preflightOk = true;
  let healthSource = FIXTURE_SOURCE_COMMIT;
  let schema = expected;
  let captures = 0;
  const reconcile = {
    confirmation: "RECONCILE_TYPED_PRODUCTION_DEPLOYMENT",
    executorStopped: true,
    operationDirectory: directory,
    workerDirectory: checkedInWorkerDirectory,
    typedProduction: {
      inventory: { snapshot: live },
      provider: {
        capture: async () => { captures += 1; return { snapshot: actual }; },
        query: async () => ({ success: true, results: [] }),
      },
    },
    coordinationFactory: () => lock,
    buildSchemas: async () => schema,
    inspectTyped: async () => ({ ok: preflightOk }),
    configTools: {
      createSnapshot: (value) => value.snapshot,
      render: ({ sourceCommit }) => ({ env: { production: { vars: {
        DEPLOYMENT_SOURCE_COMMIT: sourceCommit,
        TELEMETRY_STORAGE_MODE: "typed",
        TELEMETRY_STORAGE_NAMESPACE: "synthetic-namespace",
      } } } }),
      verify: () => ({ ok: true }),
    },
    healthRecheck: async () => ({ ok: true, sourceCommit: healthSource }),
    publicSurfaceRecheck: async () => ({ ok: true }),
    publicReleaseManifestRecheck: async ({ expectedSha256 }) => {
      assert.equal(expectedSha256, pin.expectedLiveManifestSha256);
      return { ok: manifestOk };
    },
  };
  assert.equal((await reconcileTypedProductionDeployment({ ...reconcile, executorStopped: false })).code,
    "RECONCILIATION_CONFIRMATION_REQUIRED");
  assert.equal(captures, 0);
  actual = { ...live, fingerprint: "0".repeat(64) };
  assert.equal((await reconcileTypedProductionDeployment(reconcile)).code,
    "PRODUCTION_TYPED_RECONCILIATION_LIVE_MISMATCH");
  actual = live;
  schema = { ...expected, operatorSchemaSourceSha256: "0".repeat(64) };
  assert.equal((await reconcileTypedProductionDeployment(reconcile)).code,
    "PRODUCTION_TYPED_RECONCILIATION_SCHEMA_MISMATCH");
  schema = expected;
  preflightOk = false;
  assert.equal((await reconcileTypedProductionDeployment(reconcile)).code,
    "PRODUCTION_TYPED_RECONCILIATION_PREFLIGHT_BLOCKED");
  preflightOk = true;
  manifestOk = false;
  assert.equal((await reconcileTypedProductionDeployment(reconcile)).code,
    "PRODUCTION_TYPED_RECONCILIATION_PUBLIC_MISMATCH");
  manifestOk = true;
  healthSource = FIXTURE_PREVIOUS_COMMIT;
  assert.equal((await reconcileTypedProductionDeployment(reconcile)).code,
    "PRODUCTION_TYPED_RECONCILIATION_UNVERIFIED");
  healthSource = FIXTURE_SOURCE_COMMIT;
  assert.deepEqual(lock.events, ["acquire"]);
  assert.deepEqual(await reconcileTypedProductionDeployment(reconcile), {
    ok: true,
    code: "PRODUCTION_TYPED_RECONCILED",
    outcome: "verified",
    coordination: "released",
  });
  assert.deepEqual(lock.events, ["acquire", "release"]);
  assert.equal((await readOperation(directory)).state.outcome, "verified");
  assert.equal((await readOperation(directory)).state.lock, "released");
});

test("public release manifest recheck is bounded and exact", async () => {
  const bytes = Buffer.from('{"schemaVersion":"synthetic"}\n');
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const response = {
    url: `${DEPLOYMENT_ENDPOINTS.public.origin}/release-site-manifest.json`,
    status: 200,
    headers: { get: (name) => name === "content-type" ? "application/json" : null },
    arrayBuffer: async () => bytes,
  };
  assert.deepEqual(await recheckProductionPublicReleaseManifest({
    expectedSha256: sha256,
    fetchImpl: async () => response,
  }), { ok: true, code: null, sha256 });
  assert.deepEqual(await recheckProductionPublicReleaseManifest({
    expectedSha256: "0".repeat(64),
    fetchImpl: async () => response,
  }), { ok: false, code: "PRODUCTION_PUBLIC_RELEASE_MANIFEST_MISMATCH" });
  // A changed-site deploy asks for the verified bytes; a mismatch returns none.
  assert.deepEqual(await recheckProductionPublicReleaseManifest({
    expectedSha256: sha256,
    fetchImpl: async () => response,
    includeBytes: true,
  }), { ok: true, code: null, sha256, bytes });
  assert.deepEqual(await recheckProductionPublicReleaseManifest({
    expectedSha256: "0".repeat(64),
    fetchImpl: async () => response,
    includeBytes: true,
  }), { ok: false, code: "PRODUCTION_PUBLIC_RELEASE_MANIFEST_MISMATCH" });
});

test("typed candidate manifest rejects malformed values before provider or snapshot work", async () => {
 for (const candidatePublicManifestSha256 of ["", "no", 42, {}, "A".repeat(64)]) {
  const result=await runProductionDeployment(readyOptions({candidatePublicManifestSha256,
   retainedPublicSourceCommit:FIXTURE_PREVIOUS_COMMIT,expectedLiveManifestSha256:"1".repeat(64),
   typedProduction:{inventory:{},provider:{capture:()=>assert.fail("provider must not run")}},
   createSourceSnapshot:()=>assert.fail("snapshot must not run")}));
  assert.deepEqual(result,{ok:false,code:"PRODUCTION_TYPED_INPUT_INVALID"});
 }
});

// ---------------------------------------------------------------------------
// Candidate-site CLI: shipping a changed public site through the typed path

const CANDIDATE_MANIFEST = "2".repeat(64);
const REPLACED_MANIFEST = "1".repeat(64);
const RECEIPT_PATH = "/synthetic/checkout/.release-build/web-release-receipt.json";
const RELEASE_OPERATION_PATH = "/private/release-operation";

function candidateSiteArgs({ receiptFlag = "--web-release-receipt", edge = ["--edge-mode", "worker"], extra = [] } = {}) {
  return [
    "--confirm", "DEPLOY_PRODUCTION",
    "--expected-previous-source", FIXTURE_PREVIOUS_COMMIT,
    "--inventory", "/private/inventory.json",
    "--inventory-sha256", "1".repeat(64),
    "--candidate-public-manifest-sha256", CANDIDATE_MANIFEST,
    receiptFlag, RECEIPT_PATH,
    ...(receiptFlag === "--rollback-web-release-receipt"
      ? ["--rollback-release-operation", RELEASE_OPERATION_PATH]
      : []),
    "--replaced-public-source", FIXTURE_PREVIOUS_COMMIT,
    "--replaced-live-manifest-sha256", REPLACED_MANIFEST,
    ...edge,
    ...extra,
  ];
}

/**
 * A real operation journal (scripts/lib/release-operation.mjs) of a typed
 * production deploy, as runProductionDeployment leaves it. `shape` is what the
 * deploy did with the site: "candidate" shipped a forward release built from
 * its deploy source, "rollback" restored the site of `siteSource`, and
 * "retained" kept the site of `siteSource`. `state` overrides the saved state
 * after the binding digest is fixed, as a hand edit would.
 */
async function releaseJournal({ shape = "candidate", manifest = CANDIDATE_MANIFEST, siteSource = "e".repeat(40),
  deploySource = shape === "candidate" ? siteSource : "6".repeat(40), replacedManifest = "8".repeat(64),
  outcome = "verified", state = {} } = {}) {
  const directory = operationDirectory();
  const typed = {
    schema: "production-typed-operation-v1",
    liveConfigurationFingerprint: "f".repeat(64),
    predecessorSourceCommit: "9".repeat(40),
    retainedPublicSourceCommit: shape === "retained" ? siteSource : "9".repeat(40),
    expectedLiveManifestSha256: shape === "retained" ? manifest : replacedManifest,
    ...(shape === "retained" ? {} : { candidatePublicManifestSha256: manifest }),
    ...(shape === "rollback" ? { candidatePublicSourceCommit: siteSource } : {}),
    expectedSchemaIdentity: { schema: "production-typed-schema-v1" },
  };
  const binding = { sourceCommit: deploySource, previousSourceCommit: "9".repeat(40), confirmedMigrations: null, typed };
  const operation = await openOperation({ directory, kind: "production", binding });
  try {
    await operation.save({
      owner: FIXTURE_OWNER,
      ...binding,
      stage: outcome === "verified" ? "verified" : "failed",
      outcome,
      code: outcome === "verified" ? "PRODUCTION_DEPLOYED" : "PRODUCTION_POST_DEPLOY_SOURCE_MISMATCH",
      lock: outcome === "verified" ? "released" : "held",
      ...state,
    });
  } finally {
    operation.close();
  }
  return directory;
}

function withoutArgument(argv, name) {
  const index = argv.indexOf(name);
  assert.notEqual(index, -1, name);
  return [...argv.slice(0, index), ...argv.slice(index + 2)];
}

test("candidate-site CLI arguments are closed, need an edge mode and never mix with the retained pair", () => {
  assert.deepEqual(parseProductionDeploymentArgs(candidateSiteArgs()), {
    confirmation: "DEPLOY_PRODUCTION",
    expectedPreviousSourceCommit: FIXTURE_PREVIOUS_COMMIT,
    inventoryPath: "/private/inventory.json",
    inventorySha256: "1".repeat(64),
    candidatePublicManifestSha256: CANDIDATE_MANIFEST,
    webReleaseReceiptPath: RECEIPT_PATH,
    replacedPublicSourceCommit: FIXTURE_PREVIOUS_COMMIT,
    replacedLiveManifestSha256: REPLACED_MANIFEST,
    edgeMode: "worker",
  });
  const rollbackParsed = parseProductionDeploymentArgs(candidateSiteArgs({ receiptFlag: "--rollback-web-release-receipt" }));
  assert.equal(rollbackParsed.rollbackWebReleaseReceiptPath, RECEIPT_PATH);
  assert.equal(rollbackParsed.rollbackReleaseOperationDirectory, RELEASE_OPERATION_PATH);
  assert.equal(parseProductionDeploymentArgs(candidateSiteArgs({
    edge: ["--edge-mode=gcp", "--edge-plan=/private/plan.json", `--origin-commit=${"d".repeat(40)}`,
      "--origin-verifier-account=verifier@synthetic-project.iam.gserviceaccount.com"],
  })).edgeMode, "gcp");

  const refusals = [
    // The flag without --edge-mode: the privacy-page rule would not run.
    [candidateSiteArgs({ edge: [] }), "PRODUCTION_CANDIDATE_SITE_EDGE_MODE_REQUIRED"],
    [candidateSiteArgs({ edge: [], extra: ["--expected-live-manifest-sha256", REPLACED_MANIFEST] }),
      "PRODUCTION_CANDIDATE_SITE_EDGE_MODE_REQUIRED"],
    // A site change while fenced.
    [candidateSiteArgs({ edge: ["--edge-mode", "fenced"] }), "PRODUCTION_CANDIDATE_SITE_FENCED"],
    // Both manifest flags together, or any part of the retained pair.
    [candidateSiteArgs({ extra: ["--expected-live-manifest-sha256", REPLACED_MANIFEST] }),
      "PRODUCTION_CANDIDATE_SITE_RETAINED_PIN_CONFLICT"],
    [candidateSiteArgs({ extra: ["--retained-public-source", FIXTURE_PREVIOUS_COMMIT] }),
      "PRODUCTION_CANDIDATE_SITE_RETAINED_PIN_CONFLICT"],
    [candidateSiteArgs({ extra: ["--retained-public-source", FIXTURE_PREVIOUS_COMMIT,
      "--expected-live-manifest-sha256", REPLACED_MANIFEST] }), "PRODUCTION_CANDIDATE_SITE_RETAINED_PIN_CONFLICT"],
    // A candidate equal to the live manifest it replaces is a no-op: refused.
    [[...withoutArgument(candidateSiteArgs(), "--replaced-live-manifest-sha256"),
      "--replaced-live-manifest-sha256", CANDIDATE_MANIFEST], "PRODUCTION_CANDIDATE_SITE_UNCHANGED"],
    // Incomplete or malformed.
    [withoutArgument(candidateSiteArgs(), "--web-release-receipt"), "PRODUCTION_ARGUMENTS_INVALID"],
    [candidateSiteArgs({ extra: ["--rollback-web-release-receipt", RECEIPT_PATH] }), "PRODUCTION_ARGUMENTS_INVALID"],
    // A rollback names the journal of the release it restores; a release does not.
    [withoutArgument(candidateSiteArgs({ receiptFlag: "--rollback-web-release-receipt" }), "--rollback-release-operation"),
      "PRODUCTION_ARGUMENTS_INVALID"],
    [[...withoutArgument(candidateSiteArgs({ receiptFlag: "--rollback-web-release-receipt" }), "--rollback-release-operation"),
      "--rollback-release-operation", "relative/operation"], "PRODUCTION_ARGUMENTS_INVALID"],
    [candidateSiteArgs({ extra: ["--rollback-release-operation", RELEASE_OPERATION_PATH] }), "PRODUCTION_ARGUMENTS_INVALID"],
    [[...withoutArgument(candidateSiteArgs(), "--web-release-receipt"), "--web-release-receipt", "relative/receipt.json"],
      "PRODUCTION_ARGUMENTS_INVALID"],
    [withoutArgument(candidateSiteArgs(), "--replaced-public-source"), "PRODUCTION_ARGUMENTS_INVALID"],
    [withoutArgument(candidateSiteArgs(), "--replaced-live-manifest-sha256"), "PRODUCTION_ARGUMENTS_INVALID"],
    [withoutArgument(withoutArgument(candidateSiteArgs(), "--inventory"), "--inventory-sha256"), "PRODUCTION_ARGUMENTS_INVALID"],
    [candidateSiteArgs({ extra: ["--confirm-migrations", "BINDING:0001_test.sql"] }), "PRODUCTION_ARGUMENTS_INVALID"],
    [[...withoutArgument(candidateSiteArgs(), "--candidate-public-manifest-sha256"),
      "--candidate-public-manifest-sha256", "A".repeat(64)], "PRODUCTION_ARGUMENTS_INVALID"],
    [withoutArgument(candidateSiteArgs(), "--candidate-public-manifest-sha256"), "PRODUCTION_ARGUMENTS_INVALID"],
    [candidateSiteArgs({ extra: ["--candidate-public-manifest-sha256", CANDIDATE_MANIFEST] }), "PRODUCTION_ARGUMENTS_INVALID"],
    [candidateSiteArgs({ edge: ["--edge-mode", "proxy"] }), "PRODUCTION_ARGUMENTS_INVALID"],
    [["--confirm", "RECONCILE_TYPED_PRODUCTION_DEPLOYMENT", "--operation", "/private/operation", "--executor-stopped",
      "--inventory", "/private/inventory.json", "--inventory-sha256", "1".repeat(64),
      "--candidate-public-manifest-sha256", CANDIDATE_MANIFEST], "PRODUCTION_ARGUMENTS_INVALID"],
  ];
  for (const [argv, code] of refusals) {
    assert.throws(() => parseProductionDeploymentArgs(argv), { code }, argv.join(" "));
  }
});

function receiptVerifier({ sourceCommit = FIXTURE_SOURCE_COMMIT, baseCommit = FIXTURE_PREVIOUS_COMMIT,
  manifestSha256 = CANDIDATE_MANIFEST, calls = [] } = {}) {
  return async (input) => {
    calls.push(input);
    return { receipt: { sourceCommit, baseCommit, site: { manifestSha256 } } };
  };
}

async function resolveCandidate(argv, overrides = {}) {
  return resolveProductionCandidateSite({
    options: parseProductionDeploymentArgs(argv),
    workerDirectory: "/synthetic/checkout/apps/worker",
    headCommit: () => FIXTURE_SOURCE_COMMIT,
    isAncestor: async () => assert.fail("a forward release never walks the live line"),
    ...overrides,
  });
}

test("a forward candidate site needs a fresh, matching web-release receipt and pins the replaced live site", async () => {
  const calls = [];
  const resolved = await resolveCandidate(candidateSiteArgs(), { verifyReceipt: receiptVerifier({ calls }) });
  assert.deepEqual(resolved, {
    ok: true,
    code: null,
    options: {
      confirmation: "DEPLOY_PRODUCTION",
      expectedPreviousSourceCommit: FIXTURE_PREVIOUS_COMMIT,
      inventoryPath: "/private/inventory.json",
      inventorySha256: "1".repeat(64),
      edgeMode: "worker",
      // The receipt's source becomes the exact deploy source.
      expectedSourceCommit: FIXTURE_SOURCE_COMMIT,
      // The replaced pair is the live preimage, rechecked before the upload.
      retainedPublicSourceCommit: FIXTURE_PREVIOUS_COMMIT,
      expectedLiveManifestSha256: REPLACED_MANIFEST,
      candidatePublicManifestSha256: CANDIDATE_MANIFEST,
    },
  });
  assert.deepEqual(calls, [{ repositoryRoot: "/synthetic/checkout", receiptPath: RECEIPT_PATH }]);

  // A mismatched receipt: it was prepared for another site.
  assert.deepEqual(await resolveCandidate(candidateSiteArgs(), {
    verifyReceipt: receiptVerifier({ manifestSha256: "3".repeat(64) }),
  }), { ok: false, code: "PRODUCTION_CANDIDATE_RECEIPT_MISMATCH" });
  // A stale receipt: prepared for another checkout, or against a base that is no longer live.
  assert.deepEqual(await resolveCandidate(candidateSiteArgs(), {
    verifyReceipt: receiptVerifier({ sourceCommit: "e".repeat(40) }),
  }), { ok: false, code: "PRODUCTION_CANDIDATE_RECEIPT_STALE" });
  assert.deepEqual(await resolveCandidate(candidateSiteArgs(), {
    verifyReceipt: receiptVerifier({ baseCommit: "e".repeat(40) }),
  }), { ok: false, code: "PRODUCTION_CANDIDATE_RECEIPT_STALE" });
  // A receipt the lane no longer accepts (changed scope, regenerated site, bad shape).
  assert.deepEqual(await resolveCandidate(candidateSiteArgs(), {
    verifyReceipt: async () => { throw new Error("Web-only release receipt no longer matches the generated site."); },
  }), { ok: false, code: "PRODUCTION_CANDIDATE_RECEIPT_INVALID" });
  assert.deepEqual(await resolveCandidate(candidateSiteArgs(), {
    verifyReceipt: async () => ({ receipt: { sourceCommit: "short" } }),
  }), { ok: false, code: "PRODUCTION_CANDIDATE_RECEIPT_INVALID" });
  assert.deepEqual(await resolveCandidate(candidateSiteArgs(), {
    verifyReceipt: receiptVerifier(),
    headCommit: () => null,
  }), { ok: false, code: "PRODUCTION_SOURCE_REVISION_UNAVAILABLE" });
});

test("the candidate-site resolver uses the real web-release lane and refuses a missing receipt", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "production-candidate-receipt-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "apps", "worker"), { recursive: true });
  const argv = [...withoutArgument(candidateSiteArgs(), "--web-release-receipt"),
    "--web-release-receipt", join(root, ".release-build", "web-release-receipt.json")];
  assert.deepEqual(await resolveProductionCandidateSite({
    options: parseProductionDeploymentArgs(argv),
    workerDirectory: join(root, "apps", "worker"),
    headCommit: () => assert.fail("no source read before the receipt verifies"),
  }), { ok: false, code: "PRODUCTION_CANDIDATE_RECEIPT_INVALID" });
  await mkdir(join(root, ".release-build"), { recursive: true });
  await writeFile(join(root, ".release-build", "web-release-receipt.json"), "{}\n");
  assert.deepEqual(await resolveProductionCandidateSite({
    options: parseProductionDeploymentArgs(argv),
    workerDirectory: join(root, "apps", "worker"),
    headCommit: () => assert.fail("no source read before the receipt verifies"),
  }), { ok: false, code: "PRODUCTION_CANDIDATE_RECEIPT_INVALID" });
});

test("a rollback re-deploys a previously released site by its receipt from the live line", async () => {
  const released = "e".repeat(40);
  const ancestry = [];
  const rollbackArgs = candidateSiteArgs({ receiptFlag: "--rollback-web-release-receipt" });
  const journal = await releaseJournal({ siteSource: released });
  const resolved = await resolveCandidate(rollbackArgs, {
    verifyReceipt: receiptVerifier({ sourceCommit: released, baseCommit: "9".repeat(40) }),
    isAncestor: async (previous, candidate) => {
      ancestry.push([previous, candidate]);
      return true;
    },
    readReleaseOperation: async (directory) => {
      assert.equal(directory, RELEASE_OPERATION_PATH);
      return readOperation(journal);
    },
  });
  assert.equal(resolved.ok, true, resolved.code);
  // The receipt's source and the release's deploy source are both on the live line.
  assert.deepEqual(ancestry, [[released, FIXTURE_PREVIOUS_COMMIT], [released, FIXTURE_PREVIOUS_COMMIT]]);
  assert.equal(resolved.options.expectedSourceCommit, FIXTURE_SOURCE_COMMIT);
  assert.equal(resolved.options.candidatePublicSourceCommit, released);
  assert.equal(resolved.options.candidatePublicManifestSha256, CANDIDATE_MANIFEST);
  assert.equal(resolved.options.expectedLiveManifestSha256, REPLACED_MANIFEST);
  assert.equal(resolved.options.rollbackWebReleaseReceiptPath, undefined);
  assert.equal(resolved.options.rollbackReleaseOperationDirectory, undefined);

  assert.deepEqual(await resolveCandidate(rollbackArgs, {
    verifyReceipt: receiptVerifier({ sourceCommit: released }),
    isAncestor: async () => false,
    readReleaseOperation: async () => assert.fail("an off-line receipt never reads the journal"),
  }), { ok: false, code: "PRODUCTION_ROLLBACK_RECEIPT_NOT_ON_LIVE_LINE" });
  assert.deepEqual(await resolveCandidate(rollbackArgs, {
    verifyReceipt: receiptVerifier({ sourceCommit: released }),
    isAncestor: async () => { throw new Error("git unavailable"); },
  }), { ok: false, code: "PRODUCTION_ROLLBACK_RECEIPT_NOT_ON_LIVE_LINE" });
  assert.deepEqual(await resolveCandidate(rollbackArgs, {
    verifyReceipt: receiptVerifier({ sourceCommit: released, manifestSha256: "3".repeat(64) }),
  }), { ok: false, code: "PRODUCTION_CANDIDATE_RECEIPT_MISMATCH" });
});

test("a rollback ships only a site a verified production deploy left live", async () => {
  const released = "e".repeat(40);
  const rollbackArgs = candidateSiteArgs({ receiptFlag: "--rollback-web-release-receipt" });
  const offLine = "5".repeat(40);
  const rollback = (journal, overrides = {}) => resolveCandidate(rollbackArgs, {
    verifyReceipt: receiptVerifier({ sourceCommit: released, baseCommit: "9".repeat(40) }),
    isAncestor: async (previous) => previous !== offLine,
    readReleaseOperation: async () => readOperation(journal),
    ...overrides,
  });

  // The kept site of an admin-only or P1 deploy, and the site a rollback restored, are released too.
  for (const shape of ["retained", "rollback"]) {
    const resolved = await rollback(await releaseJournal({ shape, siteSource: released }));
    assert.equal(resolved.ok, true, `${shape}: ${resolved.code}`);
    assert.equal(resolved.options.candidatePublicSourceCommit, released);
  }
  // A receipt prepared after the fact for a site no deploy shipped: another
  // release's journal names another manifest or another source commit.
  for (const journal of [
    await releaseJournal({ siteSource: released, manifest: "3".repeat(64) }),
    await releaseJournal({ siteSource: "4".repeat(40) }),
    await releaseJournal({ shape: "retained", siteSource: "4".repeat(40) }),
    // The site a release replaced is not a site it left live.
    await releaseJournal({ siteSource: released, manifest: "3".repeat(64), replacedManifest: CANDIDATE_MANIFEST }),
  ]) {
    assert.deepEqual(await rollback(journal), { ok: false, code: "PRODUCTION_ROLLBACK_SITE_NOT_RELEASED" });
  }
  // A release on another line.
  assert.deepEqual(await rollback(await releaseJournal({ shape: "rollback", siteSource: released, deploySource: offLine })),
    { ok: false, code: "PRODUCTION_ROLLBACK_SITE_NOT_RELEASED" });
  // Not evidence of a release: an unverified or failed deploy, a hand-edited
  // state that no longer matches its binding digest, another kind of
  // operation, an unreadable or missing journal.
  for (const journal of [
    await releaseJournal({ siteSource: released, outcome: "deployed_unverified" }),
    await releaseJournal({ siteSource: released, outcome: "outcome_unknown" }),
    await releaseJournal({ siteSource: "4".repeat(40), state: { sourceCommit: released } }),
    await releaseJournal({ siteSource: released, state: { typed: undefined } }),
    await releaseJournal({ siteSource: released, state: { confirmedMigrations: "BINDING:0001_test.sql" } }),
  ]) {
    assert.deepEqual(await rollback(journal), { ok: false, code: "PRODUCTION_ROLLBACK_OPERATION_INVALID" });
  }
  const tampered = await releaseJournal({ siteSource: released, manifest: "3".repeat(64) });
  const record = await readOperation(tampered);
  assert.deepEqual(await rollback(tampered, {
    readReleaseOperation: async () => ({
      ...record,
      state: { ...record.state, typed: { ...record.state.typed, candidatePublicManifestSha256: CANDIDATE_MANIFEST } },
    }),
  }), { ok: false, code: "PRODUCTION_ROLLBACK_OPERATION_INVALID" });
  assert.deepEqual(await rollback(null, {
    readReleaseOperation: async () => ({ ...record, kind: "maintenance" }),
  }), { ok: false, code: "PRODUCTION_ROLLBACK_OPERATION_INVALID" });
  const missing = join(operationDirectory(), "absent");
  assert.deepEqual(await rollback(null, { readReleaseOperation: () => readOperation(missing) }),
    { ok: false, code: "PRODUCTION_ROLLBACK_OPERATION_INVALID" });
  // The default reader is the journal reader: a real directory works without a seam.
  const direct = await resolveProductionCandidateSite({
    options: {
      ...parseProductionDeploymentArgs(rollbackArgs),
      rollbackReleaseOperationDirectory: await releaseJournal({ siteSource: released }),
    },
    workerDirectory: "/synthetic/checkout/apps/worker",
    headCommit: () => FIXTURE_SOURCE_COMMIT,
    isAncestor: async () => true,
    verifyReceipt: receiptVerifier({ sourceCommit: released }),
  });
  assert.equal(direct.ok, true, direct.code);
});

function withoutRollbackOperation(options) {
  const { rollbackReleaseOperationDirectory: _omitted, ...rest } = options;
  return rest;
}

test("the candidate-site resolver passes other deploys through and re-closes its inputs for programmatic callers", async () => {
  const plain = parseProductionDeploymentArgs(["--confirm", "DEPLOY_PRODUCTION", "--expected-previous-source", FIXTURE_PREVIOUS_COMMIT,
    "--inventory", "/private/inventory.json", "--inventory-sha256", "1".repeat(64),
    "--retained-public-source", FIXTURE_PREVIOUS_COMMIT, "--expected-live-manifest-sha256", REPLACED_MANIFEST]);
  assert.deepEqual(await resolveProductionCandidateSite({ options: plain, workerDirectory: "/synthetic/apps/worker" }),
    { ok: true, code: null, options: plain });
  const verifyReceipt = async () => assert.fail("invalid inputs never reach the receipt");
  const valid = parseProductionDeploymentArgs(candidateSiteArgs());
  for (const options of [
    { ...plain, webReleaseReceiptPath: RECEIPT_PATH },
    { ...valid, edgeMode: undefined },
    { ...valid, edgeMode: "fenced" },
    { ...valid, expectedLiveManifestSha256: REPLACED_MANIFEST },
    { ...valid, rollbackWebReleaseReceiptPath: RECEIPT_PATH },
    { ...valid, rollbackReleaseOperationDirectory: RELEASE_OPERATION_PATH },
    { ...plain, rollbackReleaseOperationDirectory: RELEASE_OPERATION_PATH },
    { ...withoutRollbackOperation(parseProductionDeploymentArgs(candidateSiteArgs({ receiptFlag: "--rollback-web-release-receipt" }))) },
    { ...parseProductionDeploymentArgs(candidateSiteArgs({ receiptFlag: "--rollback-web-release-receipt" })),
      rollbackReleaseOperationDirectory: "relative/operation" },
    { ...valid, webReleaseReceiptPath: "relative.json" },
    { ...valid, replacedLiveManifestSha256: CANDIDATE_MANIFEST },
  ]) {
    assert.deepEqual(await resolveProductionCandidateSite({ options, workerDirectory: "/synthetic/apps/worker", verifyReceipt }),
      { ok: false, code: "PRODUCTION_ARGUMENTS_INVALID" });
  }
});

test("a rollback source commit needs a candidate manifest and a full commit", async () => {
  const base = {
    inventory: { snapshot: { sourceCommit: FIXTURE_PREVIOUS_COMMIT, fingerprint: "f".repeat(64) } },
    workerDirectory: "/synthetic/worker",
    expectedPreviousSourceCommit: FIXTURE_PREVIOUS_COMMIT,
    retainedPublicSourceCommit: FIXTURE_PREVIOUS_COMMIT,
    expectedLiveManifestSha256: REPLACED_MANIFEST,
    configTools: { createSnapshot: (value) => value.snapshot },
    buildSchemas: async () => assert.fail("refused before the schema identity"),
  };
  for (const extra of [
    { candidatePublicSourceCommit: "d".repeat(40) },
    { candidatePublicManifestSha256: CANDIDATE_MANIFEST, candidatePublicSourceCommit: "short" },
  ]) {
    assert.deepEqual(await createTypedProductionOperationPin({ ...base, ...extra }),
      { ok: false, code: "PRODUCTION_TYPED_INPUT_INVALID" });
  }
  const legacy = await runProductionDeployment(readyOptions({
    candidatePublicSourceCommit: "d".repeat(40),
    createSourceSnapshot: () => assert.fail("snapshot must not run"),
  }));
  assert.deepEqual(legacy, { ok: false, code: "PRODUCTION_TYPED_INPUT_INVALID" });
});

// ---------------------------------------------------------------------------
// Static catalog feed deploy monotonicity (K-MANIFEST KC-5b). The blocks are
// synthetic: digests are placeholder hex and no envelope is involved, because
// this gate compares the staged (already verified) block with the live one.
// ---------------------------------------------------------------------------

const LIVE_MANIFEST_URL = `${DEPLOYMENT_ENDPOINTS.public.origin}/release-site-manifest.json`;

function syntheticFeedSha(version, salt = "a") {
  return createHash("sha256").update(`synthetic feed ${salt} ${version}`).digest("hex");
}

function syntheticFeedBlock(latestVersion, { highest = latestVersion, sha = syntheticFeedSha, omit = [] } = {}) {
  const row = (path, version) => ({
    path,
    version,
    sourcePath: `manifest-${String(version).padStart(4, "0")}.envelope.json`,
    bytes: 100 + version,
    sha256: sha(version),
    digest: syntheticFeedSha(version, "digest"),
    keyId: "catalog-prod-2026a",
  });
  const files = [];
  for (let version = 3; version <= highest; version += 1) {
    if (!omit.includes(version)) files.push(row(`catalog/v1/manifest-${version}.json`, version));
  }
  files.push(row("catalog/v1/latest.json", latestVersion));
  return {
    schemaVersion: CATALOG_FEED_MANIFEST_SCHEMA,
    channel: "production",
    latestVersion,
    source: { root: "config/catalog/published", files: [] },
    files,
  };
}

function liveManifestResponse(manifest, overrides = {}) {
  const bytes = Buffer.from(typeof manifest === "string" ? manifest : JSON.stringify(manifest));
  const response = new Response(bytes, { status: overrides.status ?? 200,
    headers: overrides.headers ? undefined : { "content-type": "application/json; charset=utf-8" } });
  Object.defineProperty(response, "url", { value: overrides.url ?? LIVE_MANIFEST_URL });
  if (overrides.headers) Object.defineProperty(response, "headers", { value: overrides.headers });
  return response;
}

function liveSiteManifest(catalogFeed) {
  return {
    schemaVersion: PUBLIC_RELEASE_MANIFEST_SCHEMA,
    source: { root: "apps/web/public" },
    ...(catalogFeed === null ? {} : { catalogFeed }),
    files: [],
  };
}

test("a candidate feed that lowers latestVersion or drops or changes a live manifest is refused", async () => {
  const recheck = (live, candidate) => recheckProductionCatalogFeed({
    candidate,
    fetchImpl: async () => liveManifestResponse(liveSiteManifest(live)),
  });
  const REGRESSION = { ok: false, code: "PRODUCTION_CATALOG_FEED_REGRESSION" };
  const live = syntheticFeedBlock(3, { highest: 4 });
  for (const [name, candidate] of [
    ["no feed", null],
    ["lower latestVersion", syntheticFeedBlock(2)],
    ["changed live manifest", syntheticFeedBlock(4, {
      sha: (version) => syntheticFeedSha(version, version === 3 ? "changed" : "a"),
    })],
    ["promotion beyond live immutable versions", syntheticFeedBlock(5)],
    ["dropped staged immutable version", syntheticFeedBlock(3)],
    ["dropped live manifest", syntheticFeedBlock(4, { omit: [3] })],
    ["malformed candidate", { ...syntheticFeedBlock(4), latestVersion: "4" }],
  ]) {
    assert.deepEqual(await recheck(live, candidate), REGRESSION, name);
  }
  assert.deepEqual(await recheck({ ...live, latestVersion: 1 }, syntheticFeedBlock(4)), REGRESSION,
    "a malformed live block is never read as no feed");
  for (const [name, candidate] of [
    ["same feed", syntheticFeedBlock(3, { highest: 4 })],
    ["one more version", syntheticFeedBlock(4)],
    ["new staged version", syntheticFeedBlock(3, { highest: 5 })],
  ]) {
    assert.deepEqual(await recheck(live, candidate), { ok: true, code: null }, name);
  }
});

test("first catalog installation retains the old site while installing code, then releases the signed v3 child", async (t) => {
  const fixture = await immutableSnapshotFixture();
  const { root, workerDirectory, sourceDirectory } = fixture;
  t.after(() => rm(root, { recursive: true, force: true }));
  const catalogDirectory = join(root, "config/catalog/published");
  await mkdir(catalogDirectory, { recursive: true });
  await writeCatalogBaseline(root);
  for (const version of [1, 2, 3]) {
    await writeFile(join(catalogDirectory, `manifest-000${version}.payload.json`), CATALOG_RELEASE_PAYLOADS[version]);
  }
  git(root, ["add", "config/catalog"]);
  git(root, ["commit", "--quiet", "-m", "public baseline"]);
  const publicSource = git(root, ["rev-parse", "HEAD"]).trim();
  const manifestPath = join(sourceDirectory, "release-site-manifest.json");
  const retainedManifest = await readFile(manifestPath);
  const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
  const retainedDigest = digest(retainedManifest);

  await writeFile(join(workerDirectory, "wrangler.jsonc"), '{"bootstrap":true}\n');
  git(root, ["add", "apps/worker/wrangler.jsonc"]);
  git(root, ["commit", "--quiet", "-m", "install worker code"]);
  const installed = git(root, ["rev-parse", "HEAD"]).trim();
  assert.throws(() => inspectWebReleaseScope({ repositoryRoot: root, baseCommit: publicSource }),
    /changed an unsupported path: apps\/worker\/wrangler\.jsonc/u);
  const destinationDirectory = join(root, ".release-build/worker-assets");
  const stage = (options) => stageProductionAssets({ repositoryRoot: root, sourceDirectory, destinationDirectory, ...options });
  const retained = { expectedSourceCommit: installed, retainedPublicSourceCommit: publicSource,
    expectedLiveManifestSha256: retainedDigest };
  const staged = await stage(retained);
  assert.equal(staged.sourceCommit, installed);
  assert.equal(staged.publicSourceCommit, publicSource);
  assert.equal(staged.manifestSha256, retainedDigest);
  assert.equal(staged.catalogFeed, null);
  await assert.rejects(stage({ ...retained, expectedLiveManifestSha256: "0".repeat(64) }),
    /does not match the expected live manifest/u);

  // The same deterministic test key used by the web lane fixtures never enters production trust.
  const seed = createHash("sha256").update("tibotattle-catalog-golden-test-key-v1").digest();
  const privateKey = createPrivateKey({ key: Buffer.concat([
    Buffer.from("302e020100300506032b657004220420", "hex"), seed,
  ]), format: "der", type: "pkcs8" });
  const publicKey = createPublicKey(privateKey).export({ format: "der", type: "spki" }).subarray(12).toString("base64");
  const keyId = "catalog-test-golden-a";
  const catalogTrust = { trustedKeys: [{ keyId, publicKey }], anchors: CATALOG_ANCHORED_PAYLOAD_DIGESTS };
  const payload = Buffer.from(CATALOG_RELEASE_PAYLOADS[3]);
  const envelopePath = join(catalogDirectory, "manifest-0003.envelope.json");
  await writeFile(envelopePath, JSON.stringify({ format: CATALOG_ENVELOPE_FORMAT, keyId,
    payload: encodeBase64Url(payload), signature: encodeBase64Url(sign(null, catalogSignedMessage(payload), privateKey)) }));
  git(root, ["add", "config/catalog/published/manifest-0003.envelope.json"]);
  git(root, ["commit", "--quiet", "-m", "publish signed v3 envelope"]);
  const scope = inspectWebReleaseScope({ repositoryRoot: root, baseCommit: installed });
  assert.deepEqual(scope.changes, [{ path: "config/catalog/published/manifest-0003.envelope.json", status: "A" }]);
  const verified = await verifyPublishedCatalog(await readPublishedCatalog({ directory: realpathSync(catalogDirectory) }), { catalogTrust });
  const provenance = await createPublicReleaseSourceProvenance({ repositoryRoot: realpathSync(root),
    sourceRoot: realpathSync(catalogDirectory), sourceFiles: [realpathSync(envelopePath)] });
  const catalogFeed = catalogFeedManifestBlock(verified, provenance);
  assert.equal(catalogFeed.latestVersion, 3);
  const manifest = JSON.parse(retainedManifest);
  manifest.catalogFeed = catalogFeed;
  for (const { path, text, bytes, sha256 } of catalogFeedFiles(verified)) {
    const target = join(sourceDirectory, path);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, text);
    manifest.files.push({ path, bytes, sha256 });
  }
  const candidateManifest = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`);
  await writeFile(manifestPath, candidateManifest);
  const receipt = await writeWebReleaseReceipt({ repositoryRoot: root, scope, catalogTrust });
  const options = parseProductionDeploymentArgs([
    "--confirm", "DEPLOY_PRODUCTION", "--expected-previous-source", installed,
    "--inventory", "/private/inventory.json", "--inventory-sha256", "1".repeat(64),
    "--candidate-public-manifest-sha256", digest(candidateManifest), "--web-release-receipt", receipt.path,
    "--replaced-public-source", publicSource, "--replaced-live-manifest-sha256", retainedDigest,
    "--edge-mode", "gcp", "--edge-plan", "/private/plan.json", "--origin-commit", "d".repeat(40),
    "--origin-verifier-account", "verifier@synthetic-project.iam.gserviceaccount.com",
  ]);
  const resolveSite = (overrides = {}) => resolveProductionCandidateSite({ options, workerDirectory,
    verifyReceipt: (args) => verifyWebReleaseReceipt({ ...args, catalogTrust }), ...overrides });
  const resolved = await resolveSite();
  assert.equal(resolved.ok, true, resolved.code);
  assert.equal(resolved.options.expectedSourceCommit, scope.sourceCommit);
  assert.equal(resolved.options.expectedPreviousSourceCommit, installed);
  assert.equal(resolved.options.retainedPublicSourceCommit, publicSource);
  assert.equal(resolved.options.expectedLiveManifestSha256, retainedDigest);
  assert.equal(resolved.options.originCommit, "d".repeat(40));
  assert.deepEqual(await resolveSite({ options: { ...options, expectedPreviousSourceCommit: publicSource } }),
    { ok: false, code: "PRODUCTION_CANDIDATE_RECEIPT_STALE" });
  const recheck = (candidate) => recheckProductionCatalogFeed({ candidate,
    fetchImpl: async () => liveManifestResponse(liveSiteManifest(null)) });
  const candidate = await stage({ expectedSourceCommit: resolved.options.expectedSourceCommit, catalogTrust });
  assert.equal(candidate.manifestSha256, resolved.options.candidatePublicManifestSha256);
  for (const { path } of catalogFeed.files) {
    assert.deepEqual(await readFile(join(destinationDirectory, path)), await readFile(envelopePath));
  }
  assert.deepEqual(await recheck(candidate.catalogFeed), { ok: true, code: null });
  assert.deepEqual(await recheck(syntheticFeedBlock(4)), { ok: false, code: "PRODUCTION_CATALOG_FEED_REGRESSION" });
});

test("a live site without a feed admits no feed or a v3 latest with staged versions", async () => {
  for (const candidate of [null, syntheticFeedBlock(3), syntheticFeedBlock(3, { highest: 7 })]) {
    const requests = [];
    const result = await recheckProductionCatalogFeed({
      candidate,
      fetchImpl: async (url, request) => {
        requests.push({ url: String(url), request });
        return liveManifestResponse(liveSiteManifest(null));
      },
    });
    assert.deepEqual(result, { ok: true, code: null });
    assert.equal(requests.length, 1);
    assert.equal(requests[0].url, LIVE_MANIFEST_URL);
    assert.equal(requests[0].request.method, "GET");
    assert.equal(requests[0].request.credentials, "omit");
    assert.equal(requests[0].request.redirect, "error");
    assert.deepEqual(requests[0].request.headers, { accept: "application/json", "cache-control": "no-cache" });
    assert.equal(requests[0].request.cache, "no-store");
    assert.ok(requests[0].request.signal instanceof AbortSignal);
  }
  assert.deepEqual(await recheckProductionCatalogFeed({
    candidate: syntheticFeedBlock(4),
    fetchImpl: async () => liveManifestResponse(liveSiteManifest(null)),
  }), { ok: false, code: "PRODUCTION_CATALOG_FEED_REGRESSION" });
});

test("the live feed read fails closed and an unknown staged feed is refused before any read", async () => {
  const candidate = syntheticFeedBlock(3);
  for (const [name, fetchImpl, code] of [
    ["unreachable", async () => { throw new Error("offline"); }, "PRODUCTION_CATALOG_FEED_LIVE_UNREACHABLE"],
    ["not found", async () => liveManifestResponse("{}", { status: 404 }), "PRODUCTION_CATALOG_FEED_LIVE_INVALID"],
    ["redirected", async () => liveManifestResponse("{}", { url: `${DEPLOYMENT_ENDPOINTS.public.origin}/elsewhere` }),
      "PRODUCTION_CATALOG_FEED_LIVE_INVALID"],
    ["wrong type", async () => liveManifestResponse("{}", {
      headers: { get: (header) => header === "content-type" ? "text/html" : null },
    }), "PRODUCTION_CATALOG_FEED_LIVE_INVALID"],
    ["not JSON", async () => liveManifestResponse("not json"), "PRODUCTION_CATALOG_FEED_LIVE_INVALID"],
    ["unknown schema", async () => liveManifestResponse("{}"), "PRODUCTION_CATALOG_FEED_LIVE_INVALID"],
    ["an array", async () => liveManifestResponse("[]"), "PRODUCTION_CATALOG_FEED_LIVE_INVALID"],
    ["empty", async () => liveManifestResponse(""), "PRODUCTION_CATALOG_FEED_LIVE_INVALID"],
    ["oversize", async () => liveManifestResponse(JSON.stringify({ pad: "x".repeat(512 * 1024) })),
      "PRODUCTION_CATALOG_FEED_LIVE_INVALID"],
  ]) {
    assert.deepEqual(await recheckProductionCatalogFeed({ candidate, fetchImpl }), { ok: false, code }, name);
    assert.deepEqual(await readProductionLiveCatalogFeed({ fetchImpl }), { ok: false, code }, name);
  }
  for (const unknown of [undefined, [], "feed", 3]) {
    assert.deepEqual(await recheckProductionCatalogFeed({
      candidate: unknown,
      fetchImpl: async () => assert.fail("the live site must not be read for an unknown staged feed"),
    }), { ok: false, code: "PRODUCTION_CATALOG_FEED_CANDIDATE_UNKNOWN" });
  }
  assert.deepEqual(await recheckProductionCatalogFeed({
    candidate,
    readLiveCatalogFeed: async () => ({ ok: false, code: "UNRELATED_CODE" }),
  }), { ok: false, code: "PRODUCTION_CATALOG_FEED_LIVE_INVALID" });
});

test("production deployment refuses a feed regression before the lock, health gate or Wrangler", async () => {
  const live = syntheticFeedBlock(3);
  for (const [name, candidate, expectedCode] of [
    ["regressed", syntheticFeedBlock(2), "PRODUCTION_CATALOG_FEED_REGRESSION"],
    ["unknown", undefined, "PRODUCTION_CATALOG_FEED_CANDIDATE_UNKNOWN"],
  ]) {
    const requested = [];
    const lock = coordinationFixture();
    const result = await runProductionDeployment(readyOptions({
      coordinationFactory: () => lock,
      catalogFeedRecheck: recheckProductionCatalogFeed,
      stageAssets: async () => (candidate === undefined ? {} : { catalogFeed: candidate }),
      fetchImpl: async (url) => {
        requested.push(String(url));
        if (String(url) === LIVE_MANIFEST_URL) return liveManifestResponse(liveSiteManifest(live));
        return assert.fail(`${name}: only the live release manifest may be read`);
      },
      spawn: () => assert.fail(`${name}: Wrangler must not run`),
    }));
    assertDeploymentFailure(result, { ok: false, code: expectedCode });
    assert.deepEqual(lock.events, [], name);
    assert.deepEqual(requested, candidate === undefined ? [] : [LIVE_MANIFEST_URL], name);
  }
});

test("production deployment reads the live feed and deploys a monotone candidate", async () => {
  let deployed = false;
  const requested = [];
  const result = await runProductionDeployment(readyOptions({
    catalogFeedRecheck: recheckProductionCatalogFeed,
    stageAssets: async () => ({ catalogFeed: syntheticFeedBlock(4) }),
    fetchImpl: async (url) => {
      requested.push(String(url));
      if (String(url) === LIVE_MANIFEST_URL) return liveManifestResponse(liveSiteManifest(syntheticFeedBlock(3, { highest: 4 })));
      assert.equal(String(url), HEALTH_URL);
      return jsonHealthResponse({ ...liveOpenHealth(), deployment: {
        sourceCommit: deployed ? FIXTURE_SOURCE_COMMIT : FIXTURE_PREVIOUS_COMMIT,
      } });
    },
    spawn: (_command, args) => {
      if (args[0] === "deploy") deployed = true;
      return { status: 0, stdout: "deployed", stderr: "" };
    },
  }));
  assert.equal(result.ok, true);
  assert.equal(result.code, "PRODUCTION_DEPLOYED");
  assert.equal(requested[0], LIVE_MANIFEST_URL, "the feed is compared before the health gate");
  assert.equal(requested.filter((url) => url === LIVE_MANIFEST_URL).length, 2);
});

test("production rechecks the catalog under the deployment lock before Wrangler", async () => {
  const lock = coordinationFixture();
  let checks = 0;
  const result = await runProductionDeployment(readyOptions({
    coordinationFactory: () => lock,
    catalogFeedRecheck: async () => {
      checks += 1;
      if (checks === 1) return { ok: true, code: null };
      assert.deepEqual(lock.events, ["acquire"]);
      return { ok: false, code: "PRODUCTION_CATALOG_FEED_REGRESSION" };
    },
    spawn: () => assert.fail("Wrangler must not run after a locked feed regression"),
  }));
  assertDeploymentFailure(result, { ok: false, code: "PRODUCTION_CATALOG_FEED_REGRESSION" },
    { coordination: "released" });
  assert.equal(checks, 2);
  assert.deepEqual(lock.events, ["acquire", "release"]);
});
