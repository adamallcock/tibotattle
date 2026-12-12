import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  copyFile,
  mkdtemp,
  mkdir,
  readdir,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import {
  createPublicReleaseSourceProvenance,
  PUBLIC_RELEASE_MANIFEST_SCHEMA,
} from "../scripts/public-release-provenance.js";
import {
  parsePrepareWebReleaseArgs,
  prepareWebRelease,
} from "../scripts/prepare-web-release.js";
import {
  deployWebRelease,
  parseDeployWebReleaseArgs,
} from "../scripts/deploy-web-release.js";
import {
  inspectWebReleaseScope,
  assertI18nCatalogScope,
  assertModelCatalogScope,
  isAllowedWebReleasePath,
  verifyWebReleaseI18nProof,
  verifyWebReleaseModelCatalogProof,
  verifyWebReleaseReceipt,
  I18N_BROWSER_MIRROR_PATH,
  I18N_CANONICAL_PATH,
  MODEL_CATALOG_BROWSER_MIRROR_PATH,
  MODEL_CATALOG_CANONICAL_PATH,
  TELEMETRY_SHARED_MIRROR_PATH,
  WEB_RELEASE_OUTPUT_DIRECTORY,
  writeWebReleaseReceipt,
} from "../scripts/web-release-lane.js";
import { buildI18nBrowserMirror } from "../scripts/generate-i18n-browser-mirror.js";
import {
  buildPublicModelCatalogMirror,
  buildTelemetryBrowserMirror,
} from "../scripts/generate-telemetry-browser-mirror.js";

function git(root, arguments_) {
  return execFileSync("/usr/bin/git", ["-C", root, ...arguments_], {
    encoding: "utf8",
  }).trim();
}

async function candidateFixture({
  includeUnsupportedChange = false,
  includeUnsupportedPackageChange = false,
} = {}) {
  const root = await mkdtemp(join(tmpdir(), "usage-monitor-web-release-lane-"));
  const publicSource = join(root, "apps", "web", "public");
  await mkdir(publicSource, { recursive: true });
  await writeFile(join(root, ".gitignore"), ".release-build/\n");
  await writeFile(join(root, "package.json"), `${JSON.stringify({
    name: "web-release-fixture",
    version: "1.0.0",
    scripts: { check: "node --check fixture.js" },
  }, null, 2)}\n`);
  await writeFile(
    join(publicSource, "community.html"),
    '<!doctype html><script type="module" src="./community.js"></script>\n',
  );
  await writeFile(join(publicSource, "community.js"), "export const version = 1;\n");
  git(root, ["init", "--quiet"]);
  git(root, ["config", "user.email", "test@example.invalid"]);
  git(root, ["config", "user.name", "Web release lane test"]);
  git(root, ["add", ".gitignore", "apps/web/public", "package.json"]);
  git(root, ["commit", "--quiet", "-m", "deployed base"]);
  const baseCommit = git(root, ["rev-parse", "HEAD"]);

  await writeFile(join(publicSource, "community.js"), "export const version = 2;\n");
  if (includeUnsupportedChange) {
    const clientPath = join(root, "apps", "macos", "Sources");
    await mkdir(clientPath, { recursive: true });
    await writeFile(join(clientPath, "UsageMonitorApp.swift"), "// client change\n");
    git(root, ["add", "apps/macos"]);
  }
  if (includeUnsupportedPackageChange) {
    await writeFile(join(root, "package.json"), `${JSON.stringify({
      name: "web-release-fixture",
      version: "2.0.0",
      scripts: { check: "node --check fixture.js" },
    }, null, 2)}\n`);
    git(root, ["add", "package.json"]);
  }
  git(root, ["add", "apps/web/public/community.js"]);
  git(root, ["commit", "--quiet", "-m", "candidate site change"]);

  return {
    baseCommit,
    output: join(root, WEB_RELEASE_OUTPUT_DIRECTORY),
    publicSource,
    root,
    sourceCommit: git(root, ["rev-parse", "HEAD"]),
  };
}

async function writeBoundManifest({ root, publicSource }) {
  const source = await createPublicReleaseSourceProvenance({
    repositoryRoot: root,
    sourceRoot: publicSource,
    sourceFiles: [
      join(publicSource, "community.html"),
      join(publicSource, "community.js"),
    ],
  });
  const output = join(root, WEB_RELEASE_OUTPUT_DIRECTORY);
  await mkdir(output, { recursive: true });
  const manifestPath = join(output, "release-site-manifest.json");
  await writeFile(manifestPath, `${JSON.stringify({
    schemaVersion: PUBLIC_RELEASE_MANIFEST_SCHEMA,
    source,
    files: [],
  }, null, 2)}\n`);
  return manifestPath;
}

test("web-only scope accepts only committed public source and release controls", async (t) => {
  const value = await candidateFixture();
  t.after(() => rm(value.root, { recursive: true, force: true }));

  const scope = inspectWebReleaseScope({
    repositoryRoot: value.root,
    baseCommit: value.baseCommit,
  });
  assert.equal(scope.baseCommit, value.baseCommit);
  assert.equal(scope.sourceCommit, value.sourceCommit);
  assert.deepEqual(scope.changes, [{
    path: "apps/web/public/community.js",
    status: "M",
  }]);
  assert.match(scope.sha256, /^[a-f0-9]{64}$/u);
  assert.equal(isAllowedWebReleasePath("apps/web/public/community.js"), true);
  assert.equal(isAllowedWebReleasePath("apps/web/public/community-refresh.js"), true);
  assert.equal(isAllowedWebReleasePath("apps/web/test/community-refresh.test.mjs"), true);
  assert.equal(isAllowedWebReleasePath("apps/web/test/fixtures/public-allowance.js"), true);
  assert.equal(isAllowedWebReleasePath("apps/web/test/public-allowance-views.test.mjs"), true);
  assert.equal(isAllowedWebReleasePath("apps/web/test/community-cache-retention.test.mjs"), true);
  assert.equal(isAllowedWebReleasePath("apps/web/public/feature-tour.js"), true);
  assert.equal(isAllowedWebReleasePath("apps/web/public/feature-tour.css"), true);
  for (const asset of [
    "cache-reuse-matrix.css", "cache-reuse-matrix.js",
    "model-performance.css", "model-performance.js",
  ]) assert.equal(isAllowedWebReleasePath(`apps/web/public/${asset}`), true);
  assert.equal(isAllowedWebReleasePath("apps/web/test/cache-reuse-matrix.test.mjs"), true);
  assert.equal(isAllowedWebReleasePath("apps/web/test/feature-insights.test.mjs"), true);
  assert.equal(isAllowedWebReleasePath("apps/web/test/model-performance.test.mjs"), true);
  assert.equal(isAllowedWebReleasePath("apps/web/test/feature-tour.test.mjs"), true);
  assert.equal(isAllowedWebReleasePath("apps/web/public/feature-tour-private.js"), false);
  // Still an exact allowlist, not a prefix: a sibling nobody named stays out.
  assert.equal(isAllowedWebReleasePath("apps/web/test/unlisted.test.mjs"), false);
  assert.equal(isAllowedWebReleasePath("apps/web/test/fixtures/unreviewed.js"), false);
  assert.equal(isAllowedWebReleasePath("apps/web/public/unreviewed.js"), false);
  assert.equal(isAllowedWebReleasePath("scripts/preview-public-release-site.js"), true);
  assert.equal(
    isAllowedWebReleasePath("docs/runbooks/2026-08-17-public-site-local-preview.md"),
    true,
  );
  assert.equal(isAllowedWebReleasePath("apps/macos/Sources/UsageMonitorApp.swift"), false);
});

test("web-only scope admits the community model-performance closure and nothing beside it", () => {
  // The public reader, its view and their focused tests move as one site change.
  for (const path of [
    "apps/web/public/model-performance.js",
    "apps/web/public/model-performance.css",
    "apps/web/public/community-data.js",
    "apps/web/public/feature-insights.js",
    "apps/web/public/community.js",
    "apps/web/test/model-performance.test.mjs",
    "apps/web/test/feature-insights.test.mjs",
    "apps/web/test/community-site.test.mjs",
    "scripts/preview-public-release-site.js",
    "test/public-release-site-preview.test.js",
  ]) assert.equal(isAllowedWebReleasePath(path), true, path);
  // The contract, the desktop client and the Worker route stay outside the lane,
  // and no new web test, fixture or nested public module is admitted by proximity.
  for (const path of [
    "packages/telemetry-contract/src/telemetry-performance-v1.js",
    "packages/telemetry-contract/src/telemetry-v1.1.js",
    "packages/telemetry-contract/index.js",
    "packages/telemetry-contract/index.d.ts",
    "apps/electron/main.js",
    "apps/electron/desktop-copy.js",
    "apps/worker/src/index.ts",
    "apps/worker/src/route-registry.ts",
    "apps/worker/src/analytics-v2/community-model-performance-route.ts",
    "apps/worker/test/community-model-performance-endpoint.spec.ts",
    "apps/web/public/telemetry-shared.generated.js.map",
    "apps/web/public/dashboard-ui.js",
    "apps/web/public/model-performance/index.js",
    "apps/web/test/model-performance-community.test.mjs",
    "apps/web/test/fixtures/community-model-performance.json",
  ]) assert.equal(isAllowedWebReleasePath(path), false, path);
});

test("web-only scope rejects a client change even when a public site change is present", async (t) => {
  const value = await candidateFixture({ includeUnsupportedChange: true });
  t.after(() => rm(value.root, { recursive: true, force: true }));

  assert.throws(
    () => inspectWebReleaseScope({
      repositoryRoot: value.root,
      baseCommit: value.baseCommit,
    }),
    /changed an unsupported path: apps\/macos\/Sources\/UsageMonitorApp\.swift/u,
  );
});

test("web-only scope rejects a package version change", async (t) => {
  const value = await candidateFixture({ includeUnsupportedPackageChange: true });
  t.after(() => rm(value.root, { recursive: true, force: true }));

  assert.throws(
    () => inspectWebReleaseScope({
      repositoryRoot: value.root,
      baseCommit: value.baseCommit,
    }),
    /changed unsupported package metadata/u,
  );
});

test("web-only preparation records the committed source SHA in its receipt and catches changed output", async (t) => {
  const value = await candidateFixture();
  t.after(() => rm(value.root, { recursive: true, force: true }));
  const buildCalls = [];
  const result = await prepareWebRelease({
    repositoryRoot: value.root,
    baseCommit: value.baseCommit,
    rawBuildArgs: {
      output: value.output,
      replace: true,
      source: value.publicSource,
    },
    build: async (arguments_) => {
      buildCalls.push(arguments_);
      const manifestPath = await writeBoundManifest({
        root: value.root,
        publicSource: value.publicSource,
      });
      return { fileCount: 1, output: value.output, manifestPath };
    },
  });

  assert.equal(buildCalls.length, 1);
  assert.equal(Object.hasOwn(buildCalls[0], "sourceCommit"), false);
  assert.equal(result.scope.sourceCommit, value.sourceCommit);
  assert.equal(result.receipt.receipt.sourceCommit, value.sourceCommit);
  assert.equal(result.receipt.path, join(
    value.root,
    ".release-build",
    "web-release-receipt.json",
  ));
  const verification = await verifyWebReleaseReceipt({
    repositoryRoot: value.root,
    receiptPath: result.receipt.path,
  });
  assert.equal(verification.scope.sourceCommit, value.sourceCommit);

  const manifestPath = join(value.output, "release-site-manifest.json");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  manifest.source.repositoryCommit = "d".repeat(40);
  await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  await assert.rejects(
    verifyWebReleaseReceipt({
      repositoryRoot: value.root,
      receiptPath: result.receipt.path,
    }),
    /not bound to the selected public source closure/u,
  );
});

test("web-only prepare parsing reserves source selection for the guarded command", () => {
  assert.deepEqual(
    parsePrepareWebReleaseArgs([
      "--base",
      "abc123",
      "--replace-receipt",
      "--",
      "--output",
      "/tmp/release-site",
      "--replace",
    ]),
    {
      baseCommit: "abc123",
      build: ["--output", "/tmp/release-site", "--replace"],
      receipt: null,
      replaceReceipt: true,
    },
  );
  assert.throws(
    () => parsePrepareWebReleaseArgs([
      "--base",
      "abc123",
      "--",
      "--source",
      "/tmp/other-site",
    ]),
    /selects the checked-out public source/u,
  );
});

test("web-only deployment refuses the untyped form before reading the receipt", async () => {
  // Untyped, the guard would render the checked-in env.production: the JSON
  // layout without the edge entry, over typed production or a live edge.
  const receiptPath = "/tmp/web-release-candidate/.release-build/web-release-receipt.json";
  for (const typedProduction of [undefined, null, false]) {
    await assert.rejects(deployWebRelease({
      repositoryRoot: "/tmp/web-release-candidate",
      receiptPath,
      confirmation: "DEPLOY_PRODUCTION",
      ...(typedProduction === undefined ? {} : { typedProduction }),
      verifyReceipt: async () => assert.fail("an untyped deploy never reads the receipt"),
      runProduction: async () => assert.fail("an untyped deploy never reaches the production guard"),
    }), { code: "PRODUCTION_UNTYPED_DEPLOY_REFUSED" });
  }
  for (const argv of [
    ["--receipt", receiptPath, "--confirm", "DEPLOY_PRODUCTION"],
    ["--receipt", receiptPath, "--confirm", "DEPLOY_PRODUCTION", "--confirm-migrations", "USAGE_MONITOR_DB:0001_schema.sql"],
    ["--receipt", receiptPath, "--confirm", "DEPLOY_PRODUCTION", "--operation", "/tmp/web-release-candidate/fresh"],
  ]) {
    assert.throws(() => parseDeployWebReleaseArgs(argv), { code: "PRODUCTION_UNTYPED_DEPLOY_REFUSED" }, argv.join(" "));
  }
  assert.throws(
    () => parseDeployWebReleaseArgs(["--receipt", receiptPath]),
    /receipt and explicit confirmation/u,
  );
});

test("web-only typed deployment pins the candidate manifest from the verified receipt", async () => {
  const sourceCommit = "a".repeat(40);
  const baseCommit = "b".repeat(40);
  const candidateManifest = "c".repeat(64);
  const liveManifest = "d".repeat(64);
  const typedProduction = { inventory: {}, provider: {} };
  let passed;
  await deployWebRelease({
    repositoryRoot: "/tmp/web-release-candidate",
    receiptPath: "/tmp/web-release-candidate/.release-build/web-release-receipt.json",
    confirmation: "DEPLOY_PRODUCTION",
    operationDirectory: "/tmp/web-release-candidate/.release-build/production-operations/fresh",
    typedProduction,
    retainedPublicSourceCommit: baseCommit,
    expectedLiveManifestSha256: liveManifest,
    verifyReceipt: async () => ({
      receipt: { site: { manifestSha256: candidateManifest } },
      scope: { sourceCommit, baseCommit },
    }),
    runProduction: async (options) => {
      passed = options;
      return { ok: true };
    },
  });
  assert.equal(passed.operationDirectory, "/tmp/web-release-candidate/.release-build/production-operations/fresh");
  assert.equal(passed.typedProduction, typedProduction);
  assert.equal(passed.retainedPublicSourceCommit, baseCommit);
  assert.equal(passed.expectedLiveManifestSha256, liveManifest);
  assert.equal(passed.candidatePublicManifestSha256, candidateManifest);
  assert.equal(passed.expectedSourceCommit, sourceCommit);
  assert.equal(passed.expectedPreviousSourceCommit, baseCommit);
  assert.equal(passed.confirmation, "DEPLOY_PRODUCTION");
  assert.equal(passed.confirmedMigrations, null);
  assert.equal(passed.workerDirectory, "/tmp/web-release-candidate/apps/worker");
  assert.equal(passed.wrangler, "/tmp/web-release-candidate/apps/worker/node_modules/.bin/wrangler");

  assert.deepEqual(parseDeployWebReleaseArgs([
    "--receipt", "/tmp/receipt.json",
    "--confirm", "DEPLOY_PRODUCTION",
    "--operation", "/tmp/web-release-candidate/.release-build/production-operations/fresh",
    "--inventory", "/tmp/inventory.json",
    "--inventory-sha256", "1".repeat(64),
    "--retained-public-source", baseCommit,
    "--expected-live-manifest-sha256", liveManifest,
  ]), {
    confirmation: "DEPLOY_PRODUCTION",
    confirmedMigrations: null,
    receiptPath: "/tmp/receipt.json",
    operationDirectory: "/tmp/web-release-candidate/.release-build/production-operations/fresh",
    inventoryPath: "/tmp/inventory.json",
    inventorySha256: "1".repeat(64),
    retainedPublicSourceCommit: baseCommit,
    expectedLiveManifestSha256: liveManifest,
  });
  for (const extra of [
    ["--operation", "relative/operation"],
    ["--operation", "/tmp/bad\noperation"],
    ["--inventory", "/tmp/inventory.json"],
    ["--inventory", "/tmp/inventory.json", "--inventory-sha256", "1".repeat(64),
      "--retained-public-source", baseCommit, "--expected-live-manifest-sha256", liveManifest,
      "--confirm-migrations", "USAGE_MONITOR_DB:0001_schema.sql"],
    ["--inventory", "/tmp/inventory.json", "--inventory-sha256", "not-a-digest",
      "--retained-public-source", baseCommit, "--expected-live-manifest-sha256", liveManifest],
  ]) {
    assert.throws(() => parseDeployWebReleaseArgs([
      "--receipt", "/tmp/receipt.json", "--confirm", "DEPLOY_PRODUCTION", ...extra,
    ]), TypeError);
  }
  await assert.rejects(deployWebRelease({
    repositoryRoot: "/tmp/web-release-candidate",
    receiptPath: "/tmp/web-release-candidate/.release-build/web-release-receipt.json",
    confirmation: "DEPLOY_PRODUCTION",
    typedProduction,
    retainedPublicSourceCommit: baseCommit,
    expectedLiveManifestSha256: liveManifest,
    verifyReceipt: async () => ({
      receipt: { site: { manifestSha256: "bad" } },
      scope: { sourceCommit, baseCommit },
    }),
    runProduction: async () => assert.fail("Invalid candidate must not deploy"),
  }), /verified candidate manifest/u);
});

test("web-only preparation refuses a receipt path redirected through a symlink", async (t) => {
  const value = await candidateFixture();
  t.after(() => rm(value.root, { recursive: true, force: true }));
  const scope = inspectWebReleaseScope({
    repositoryRoot: value.root,
    baseCommit: value.baseCommit,
  });
  await writeBoundManifest({ root: value.root, publicSource: value.publicSource });
  const receiptPath = join(value.root, ".release-build", "web-release-receipt.json");
  const redirectedPath = join(value.root, "redirected-receipt.json");
  await writeFile(redirectedPath, "do not replace\n");
  await symlink(redirectedPath, receiptPath);

  await assert.rejects(
    writeWebReleaseReceipt({
      repositoryRoot: value.root,
      scope,
      receiptPath,
      replace: true,
    }),
    /receipt path is not a safe regular file/u,
  );
  assert.equal(await readFile(redirectedPath, "utf8"), "do not replace\n");
});


test("web-only catalogue admission permits copy only and refuses runtime changes", () => {
  const before = 'export const CATALOG = Object.freeze({\n  "old.key": "old",\n});\nexport const runtime = 1;';
  const edited = before.replace('  "old.key"', '  "site.hero.title": "Know your usage",\n  "electron.site.download.linux": "Download Linux",\n  "old.key"');
  const check = after => assertI18nCatalogScope({ repositoryRoot: "/fixture", baseCommit: "before", sourceCommit: "after",
    git: (_root, args) => args[1].startsWith("before:") ? before : after });
  assert.doesNotThrow(() => check(edited));
  assert.doesNotThrow(() => check(edited.replace('"old"', '"changed"')));
  assert.throws(() => check(edited.replace('runtime = 1', 'runtime = 2')), /changed i18n runtime code/u);
  assert.throws(() => check(edited.replace('"Download Linux"', 'runCode()')), /changed i18n runtime code/u);
  assert.throws(() => check(`${edited}\nexport function weakenedValidator() {}`), /changed i18n runtime code/u);
  for (const path of ['scripts/lib/electron-public-site.mjs', 'test/electron-public-site.test.js',
    I18N_CANONICAL_PATH, I18N_BROWSER_MIRROR_PATH]) assert.equal(isAllowedWebReleasePath(path), true);
  for (const path of ['packages/i18n/other.js', 'packages/i18n/index.d.ts', 'packages/i18n/package.json',
    'packages/i18n/AGENTS.md', 'packages/accounting/index.js', 'packages/quota-analysis/index.js',
    'apps/worker/src/index.ts', 'config/electron-production-distribution.cjs']) assert.equal(isAllowedWebReleasePath(path), false);
});

test("web-only release receipt refuses an explicitly local Electron preview", async (t) => {
  const value = await candidateFixture();
  t.after(() => rm(value.root, { recursive: true, force: true }));
  await assert.rejects(prepareWebRelease({
    repositoryRoot: value.root, baseCommit: value.baseCommit,
    rawBuildArgs: { output: value.output, replace: true, source: value.publicSource },
    build: async () => {
      const manifestPath = await writeBoundManifest(value);
      const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
      manifest.electronRelease = { publishedInstallersVerified: false };
      await writeFile(manifestPath, JSON.stringify(manifest));
      return { fileCount: 1, output: value.output, manifestPath };
    },
  }), /not bound/u);
});


test("web-only release admits exact public evidence controls, never general config or product runtime", () => {
  for (const path of ['config/release-evidence.js', 'schemas/release-evidence-v1/manifest.schema.json',
    'scripts/release-evidence-descriptor.js', 'scripts/release-evidence-policy.js',
    'scripts/release-evidence-output.js', 'test/release-evidence.test.js']) assert.equal(isAllowedWebReleasePath(path), true);
  for (const path of ['config/deployment-endpoints.js', 'config/release-manifest.js',
    'apps/worker/src/index.ts', 'apps/worker/wrangler.jsonc', 'apps/electron/main.js',
    'schemas/unrelated.json']) assert.equal(isAllowedWebReleasePath(path), false);
});


const CATALOG_MARKERS = ["EN_US_CATALOG", "ZH_HANS_CATALOG", "ES_CATALOG"];
const FIXTURE_KEY = "site.releaseLaneFixture";
const FIXTURE_COPY = ["Fixture copy", "Fixture copy zh", "Fixture copy es"];

/**
 * Insert one literal catalogue entry into the locale catalogs of the real
 * canonical source. A `null` value deliberately skips that locale so a test can
 * prove an incomplete locale is refused.
 */
function withCatalogKey(source, key, values) {
  let result = source;
  for (const [index, marker] of CATALOG_MARKERS.entries()) {
    if (values[index] === null) continue;
    const start = result.indexOf(`export const ${marker} = Object.freeze({\n`);
    assert.notEqual(start, -1, `${marker} is present in the canonical source`);
    const end = result.indexOf("\n});\n", start);
    assert.notEqual(end, -1, `${marker} is closed in the canonical source`);
    result = `${result.slice(0, end)}\n  "${key}": "${values[index]}",${result.slice(end)}`;
  }
  return result;
}

const addFixtureCopy = (values = FIXTURE_COPY) =>
  (source) => withCatalogKey(source, FIXTURE_KEY, values);

/**
 * A candidate carrying the real canonical catalogue and its real generated
 * mirror, so the lane's proof runs against reviewed code rather than a
 * simplified stand-in.
 */
async function i18nCandidateFixture({
  canonicalEdit = null,
  mirrorEdit = null,
  regenerateMirror = true,
  renameMirrorTo = null,
} = {}) {
  const baseCanonical = await readFile(
    fileURLToPath(new URL("../packages/i18n/index.js", import.meta.url)),
    "utf8",
  );
  const root = await mkdtemp(join(tmpdir(), "usage-monitor-web-release-i18n-lane-"));
  const publicSource = join(root, "apps", "web", "public");
  const canonicalPath = join(root, I18N_CANONICAL_PATH);
  const mirrorPath = join(root, I18N_BROWSER_MIRROR_PATH);
  await mkdir(publicSource, { recursive: true });
  await mkdir(dirname(canonicalPath), { recursive: true });
  await writeFile(join(root, ".gitignore"), ".release-build/\n");
  await writeFile(
    join(publicSource, "community.html"),
    '<!doctype html><script type="module" src="./community.js"></script>\n',
  );
  await writeFile(join(publicSource, "community.js"), "export const version = 1;\n");
  await writeFile(canonicalPath, baseCanonical);
  const baseMirror = await buildI18nBrowserMirror({ sourceFile: canonicalPath });
  await writeFile(mirrorPath, baseMirror);
  git(root, ["init", "--quiet"]);
  git(root, ["config", "user.email", "test@example.invalid"]);
  git(root, ["config", "user.name", "Web release lane test"]);
  git(root, ["add", ".gitignore", "apps/web/public", "packages"]);
  git(root, ["commit", "--quiet", "-m", "deployed base"]);
  const baseCommit = git(root, ["rev-parse", "HEAD"]);

  await writeFile(canonicalPath, canonicalEdit ? canonicalEdit(baseCanonical) : baseCanonical);
  let candidateMirror = regenerateMirror
    ? await buildI18nBrowserMirror({ sourceFile: canonicalPath })
    : baseMirror;
  if (mirrorEdit) candidateMirror = mirrorEdit(candidateMirror);
  await writeFile(mirrorPath, candidateMirror);
  if (renameMirrorTo) git(root, ["mv", I18N_BROWSER_MIRROR_PATH, renameMirrorTo]);
  git(root, ["add", "--all", "packages", "apps/web/public"]);
  git(root, ["commit", "--quiet", "-m", "candidate copy change"]);

  return {
    baseCommit,
    output: join(root, WEB_RELEASE_OUTPUT_DIRECTORY),
    publicSource,
    root,
    sourceCommit: git(root, ["rev-parse", "HEAD"]),
  };
}

test("web-only release admits a canonical copy change with its regenerated mirror", async (t) => {
  const value = await i18nCandidateFixture({ canonicalEdit: addFixtureCopy() });
  t.after(() => rm(value.root, { recursive: true, force: true }));

  const scope = inspectWebReleaseScope({
    repositoryRoot: value.root,
    baseCommit: value.baseCommit,
  });
  assert.deepEqual(
    scope.changes.map((change) => change.path),
    [I18N_BROWSER_MIRROR_PATH, I18N_CANONICAL_PATH],
  );
  const proof = await verifyWebReleaseI18nProof({
    repositoryRoot: value.root,
    scope,
  });
  assert.deepEqual(proof.locales, ["en-US", "zh-Hans", "es"]);
  assert.equal(proof.keyCount > 0, true);
  assert.match(proof.canonicalSha256, /^[a-f0-9]{64}$/u);
  assert.match(proof.mirrorSha256, /^[a-f0-9]{64}$/u);
});

test("web-only release refuses a canonical copy change without its regenerated mirror", async (t) => {
  const value = await i18nCandidateFixture({
    canonicalEdit: addFixtureCopy(),
    regenerateMirror: false,
  });
  t.after(() => rm(value.root, { recursive: true, force: true }));

  assert.throws(
    () => inspectWebReleaseScope({
      repositoryRoot: value.root,
      baseCommit: value.baseCommit,
    }),
    /changed packages\/i18n\/index\.js without its regenerated apps\/web\/public\/i18n\.generated\.js/u,
  );
});

test("web-only release refuses a hand-edited mirror with no canonical change", async (t) => {
  const value = await i18nCandidateFixture({
    mirrorEdit: (mirror) => mirror.replace('"app.name": "TiboTattle"', '"app.name": "Hand edit"'),
  });
  t.after(() => rm(value.root, { recursive: true, force: true }));

  assert.throws(
    () => inspectWebReleaseScope({
      repositoryRoot: value.root,
      baseCommit: value.baseCommit,
    }),
    /changed apps\/web\/public\/i18n\.generated\.js without a matching packages\/i18n\/index\.js change/u,
  );
});

test("web-only release refuses a mirror renamed away from the public site", async (t) => {
  const value = await i18nCandidateFixture({ renameMirrorTo: "apps/web/public/ui-format.js" });
  t.after(() => rm(value.root, { recursive: true, force: true }));

  assert.throws(
    () => inspectWebReleaseScope({
      repositoryRoot: value.root,
      baseCommit: value.baseCommit,
    }),
    /changed apps\/web\/public\/i18n\.generated\.js without a matching packages\/i18n\/index\.js change/u,
  );
});

test("web-only release refuses a mirror that was not regenerated from its canonical source", async (t) => {
  const value = await i18nCandidateFixture({
    canonicalEdit: addFixtureCopy(),
    mirrorEdit: (mirror) => mirror.replace(
      `  "${FIXTURE_KEY}": "${FIXTURE_COPY[0]}",`,
      `  "${FIXTURE_KEY}": "Hand edited copy",`,
    ),
  });
  t.after(() => rm(value.root, { recursive: true, force: true }));

  const scope = inspectWebReleaseScope({
    repositoryRoot: value.root,
    baseCommit: value.baseCommit,
  });
  await assert.rejects(
    verifyWebReleaseI18nProof({ repositoryRoot: value.root, scope }),
    /i18n\.generated\.js was not regenerated from packages\/i18n\/index\.js/u,
  );
  await writeBoundManifest({ root: value.root, publicSource: value.publicSource });
  await assert.rejects(
    writeWebReleaseReceipt({ repositoryRoot: value.root, scope, replace: true }),
    /was not regenerated from/u,
    "the receipt writer cannot be reached past the mirror proof",
  );
});

test("web-only release refuses copy that leaves a shipped locale incomplete", async (t) => {
  const value = await i18nCandidateFixture({
    canonicalEdit: addFixtureCopy([FIXTURE_COPY[0], FIXTURE_COPY[1], null]),
  });
  t.after(() => rm(value.root, { recursive: true, force: true }));

  const scope = inspectWebReleaseScope({
    repositoryRoot: value.root,
    baseCommit: value.baseCommit,
  });
  await assert.rejects(
    verifyWebReleaseI18nProof({ repositoryRoot: value.root, scope }),
    /locales are incomplete: The es catalog is missing 1 canonical key\(s\): site\.releaseLaneFixture/u,
  );
});

test("web-only release refuses runtime code smuggled beside a catalogue copy change", async (t) => {
  const value = await i18nCandidateFixture({
    canonicalEdit: (source) =>
      `${addFixtureCopy()(source)}\nexport const smuggledRuntime = () => 1;\n`,
  });
  t.after(() => rm(value.root, { recursive: true, force: true }));

  assert.throws(
    () => inspectWebReleaseScope({
      repositoryRoot: value.root,
      baseCommit: value.baseCommit,
    }),
    /changed i18n runtime code, not only catalogue copy/u,
  );
});


const TELEMETRY_CANONICAL_SOURCE = "packages/telemetry-contract/src";
const FIXTURE_MODEL_ID = "gpt-4.1";
const FIXTURE_MODEL_LABEL = "GPT-4.1 Site Label";

/** Rename one reviewed identity's site-visible label in the real canonical module. */
const relabelModel = (id = FIXTURE_MODEL_ID, label = FIXTURE_MODEL_LABEL) => (source) => {
  const result = source.replace(
    new RegExp(`^ {2}\\["${id}", "[^"]*"\\],$`, "mu"),
    `  ["${id}", "${label}"],`,
  );
  assert.notEqual(result, source, `${id} is a reviewed identity row in the canonical module`);
  return result;
};

/**
 * A candidate carrying the real canonical model catalogue and both really
 * generated mirrors, so the lane's proof runs against the reviewed generator
 * rather than a simplified stand-in.
 */
async function modelCatalogCandidateFixture({
  canonicalEdit = null,
  browserMirrorEdit = null,
  sharedMirrorEdit = null,
  regenerateBrowserMirror = true,
  regenerateSharedMirror = true,
  renameBrowserMirrorTo = null,
} = {}) {
  const root = await mkdtemp(join(tmpdir(), "usage-monitor-web-release-model-catalog-lane-"));
  const publicSource = join(root, "apps", "web", "public");
  const sourceDirectory = join(root, TELEMETRY_CANONICAL_SOURCE);
  const canonicalPath = join(root, MODEL_CATALOG_CANONICAL_PATH);
  const browserMirrorPath = join(root, MODEL_CATALOG_BROWSER_MIRROR_PATH);
  const sharedMirrorPath = join(root, TELEMETRY_SHARED_MIRROR_PATH);
  await mkdir(publicSource, { recursive: true });
  await mkdir(sourceDirectory, { recursive: true });
  await writeFile(join(root, ".gitignore"), ".release-build/\n");
  await writeFile(
    join(publicSource, "community.html"),
    '<!doctype html><script type="module" src="./community.js"></script>\n',
  );
  await writeFile(join(publicSource, "community.js"), "export const version = 1;\n");
  const reviewedSource = fileURLToPath(
    new URL(`../${TELEMETRY_CANONICAL_SOURCE}`, import.meta.url),
  );
  for (const basename of await readdir(reviewedSource)) {
    await copyFile(join(reviewedSource, basename), join(sourceDirectory, basename));
  }
  const baseCanonical = await readFile(canonicalPath, "utf8");
  const baseBrowserMirror = await buildPublicModelCatalogMirror({ sourceDirectory });
  const baseSharedMirror = await buildTelemetryBrowserMirror({ sourceDirectory });
  await writeFile(browserMirrorPath, baseBrowserMirror);
  await writeFile(sharedMirrorPath, baseSharedMirror);
  git(root, ["init", "--quiet"]);
  git(root, ["config", "user.email", "test@example.invalid"]);
  git(root, ["config", "user.name", "Web release lane test"]);
  git(root, ["add", ".gitignore", "apps/web/public", "packages"]);
  git(root, ["commit", "--quiet", "-m", "deployed base"]);
  const baseCommit = git(root, ["rev-parse", "HEAD"]);

  await writeFile(canonicalPath, canonicalEdit ? canonicalEdit(baseCanonical) : baseCanonical);
  let candidateBrowserMirror = regenerateBrowserMirror
    ? await buildPublicModelCatalogMirror({ sourceDirectory })
    : baseBrowserMirror;
  if (browserMirrorEdit) candidateBrowserMirror = browserMirrorEdit(candidateBrowserMirror);
  await writeFile(browserMirrorPath, candidateBrowserMirror);
  let candidateSharedMirror = regenerateSharedMirror
    ? await buildTelemetryBrowserMirror({ sourceDirectory })
    : baseSharedMirror;
  if (sharedMirrorEdit) candidateSharedMirror = sharedMirrorEdit(candidateSharedMirror);
  await writeFile(sharedMirrorPath, candidateSharedMirror);
  if (renameBrowserMirrorTo) {
    git(root, ["mv", MODEL_CATALOG_BROWSER_MIRROR_PATH, renameBrowserMirrorTo]);
  }
  git(root, ["add", "--all", "packages", "apps/web/public"]);
  git(root, ["commit", "--quiet", "-m", "candidate model vocabulary change"]);

  return {
    baseCommit,
    output: join(root, WEB_RELEASE_OUTPUT_DIRECTORY),
    publicSource,
    root,
    sourceCommit: git(root, ["rev-parse", "HEAD"]),
  };
}

test("web-only model catalogue admission permits reviewed rows only and refuses contract changes", () => {
  const before = [
    'export const REVIEWED_MODEL_CATALOG_VERSION = "reviewed-model-catalog-2026-09-03.1";',
    "const reviewedOpenAiModelRows = [",
    '  ["gpt-5.5", "GPT-5.5"],',
    "];",
    'export const track = (id) => id === "gpt-5.3-codex-spark" ? "spark" : "primary";',
  ].join("\n");
  const edited = before.replace(
    '  ["gpt-5.5", "GPT-5.5"],',
    '  ["gpt-5.5", "GPT-5.5"],\n  ["gpt-6-nova", "GPT-6 Nova", "unpriced", null],',
  );
  const check = (after) => assertModelCatalogScope({
    repositoryRoot: "/fixture",
    baseCommit: "before",
    sourceCommit: "after",
    git: (_root, args) => (args[1].startsWith("before:") ? before : after),
  });
  assert.doesNotThrow(() => check(edited));
  assert.doesNotThrow(() => check(before.replace('"GPT-5.5"]', '"GPT-5.5 Renamed"]')));
  assert.throws(
    () => check(edited.replace("2026-09-03.1", "2026-09-19.1")),
    /model catalogue contract code/u,
  );
  assert.throws(
    () => check(edited.replace('"spark" : "primary"', '"primary" : "primary"')),
    /model catalogue contract code/u,
  );
  assert.throws(
    () => check(edited.replace('"unpriced", null]', '"unpriced", null, runCode()]')),
    /model catalogue contract code/u,
  );
  assert.throws(
    () => check(`${edited}\nexport function weakenedIdentity() {}`),
    /model catalogue contract code/u,
  );
  for (const path of [MODEL_CATALOG_CANONICAL_PATH, MODEL_CATALOG_BROWSER_MIRROR_PATH,
    TELEMETRY_SHARED_MIRROR_PATH]) assert.equal(isAllowedWebReleasePath(path), true);
  for (const path of ["packages/telemetry-contract/src/constants.js",
    "packages/telemetry-contract/src/telemetry-v1.1.js", "packages/telemetry-contract/index.js",
    "packages/telemetry-contract/index.d.ts", "packages/telemetry-contract/package.json",
    "packages/telemetry-contract/AGENTS.md",
    "packages/telemetry-contract/schemas/v0.2/usage-event.schema.json",
  ]) assert.equal(isAllowedWebReleasePath(path), false);
});

test("web-only release admits a reviewed model relabel with both regenerated mirrors", async (t) => {
  const value = await modelCatalogCandidateFixture({ canonicalEdit: relabelModel() });
  t.after(() => rm(value.root, { recursive: true, force: true }));

  const scope = inspectWebReleaseScope({
    repositoryRoot: value.root,
    baseCommit: value.baseCommit,
  });
  assert.deepEqual(
    scope.changes.map((change) => change.path),
    [
      MODEL_CATALOG_BROWSER_MIRROR_PATH,
      TELEMETRY_SHARED_MIRROR_PATH,
      MODEL_CATALOG_CANONICAL_PATH,
    ],
  );
  const proof = await verifyWebReleaseModelCatalogProof({
    repositoryRoot: value.root,
    scope,
  });
  for (const digest of [proof.canonicalSha256, proof.browserMirrorSha256,
    proof.sharedMirrorSha256]) assert.match(digest, /^[a-f0-9]{64}$/u);
  assert.equal(proof.browserMirrorBytes > 0, true);
  assert.equal(proof.sharedMirrorBytes > proof.browserMirrorBytes, true);

  await writeBoundManifest({ root: value.root, publicSource: value.publicSource });
  const written = await writeWebReleaseReceipt({
    repositoryRoot: value.root,
    scope,
    replace: true,
  });
  assert.equal(written.receipt.sourceCommit, value.sourceCommit);
  const verified = await verifyWebReleaseReceipt({ repositoryRoot: value.root });
  assert.equal(verified.scope.sha256, scope.sha256);
});

test("web-only release refuses a hand-edited app-only telemetry mirror", async (t) => {
  const value = await modelCatalogCandidateFixture({
    sharedMirrorEdit: (mirror) => mirror.replace('"GPT-4.1"]', '"Hand edited"]'),
  });
  t.after(() => rm(value.root, { recursive: true, force: true }));

  assert.throws(
    () => inspectWebReleaseScope({
      repositoryRoot: value.root,
      baseCommit: value.baseCommit,
    }),
    /changed apps\/web\/public\/telemetry-shared\.generated\.js without a matching packages\/telemetry-contract\/src\/model-catalog\.js change/u,
  );
});

test("web-only release refuses a catalogue change without its regenerated public mirror", async (t) => {
  const value = await modelCatalogCandidateFixture({
    canonicalEdit: relabelModel(),
    regenerateBrowserMirror: false,
  });
  t.after(() => rm(value.root, { recursive: true, force: true }));

  assert.throws(
    () => inspectWebReleaseScope({
      repositoryRoot: value.root,
      baseCommit: value.baseCommit,
    }),
    /changed packages\/telemetry-contract\/src\/model-catalog\.js without its regenerated apps\/web\/public\/model-catalog\.generated\.js/u,
  );
});

test("web-only release refuses a catalogue change that leaves the shared mirror stale", async (t) => {
  const value = await modelCatalogCandidateFixture({
    canonicalEdit: relabelModel(),
    regenerateSharedMirror: false,
  });
  t.after(() => rm(value.root, { recursive: true, force: true }));

  assert.throws(
    () => inspectWebReleaseScope({
      repositoryRoot: value.root,
      baseCommit: value.baseCommit,
    }),
    /changed packages\/telemetry-contract\/src\/model-catalog\.js without its regenerated apps\/web\/public\/telemetry-shared\.generated\.js/u,
  );
});

test("web-only release refuses a hand-edited model mirror with no canonical change", async (t) => {
  const value = await modelCatalogCandidateFixture({
    browserMirrorEdit: (mirror) => mirror.replace('"GPT-4.1"]', '"Hand edited"]'),
  });
  t.after(() => rm(value.root, { recursive: true, force: true }));

  assert.throws(
    () => inspectWebReleaseScope({
      repositoryRoot: value.root,
      baseCommit: value.baseCommit,
    }),
    /changed apps\/web\/public\/model-catalog\.generated\.js without a matching packages\/telemetry-contract\/src\/model-catalog\.js change/u,
  );
});

test("web-only release refuses a model mirror renamed away from the public site", async (t) => {
  const value = await modelCatalogCandidateFixture({
    renameBrowserMirrorTo: "apps/web/public/ui-format.js",
  });
  t.after(() => rm(value.root, { recursive: true, force: true }));

  assert.throws(
    () => inspectWebReleaseScope({
      repositoryRoot: value.root,
      baseCommit: value.baseCommit,
    }),
    /changed apps\/web\/public\/model-catalog\.generated\.js without a matching packages\/telemetry-contract\/src\/model-catalog\.js change/u,
  );
});

test("web-only release refuses a model mirror that was not regenerated from its canonical source", async (t) => {
  const value = await modelCatalogCandidateFixture({
    canonicalEdit: relabelModel(),
    browserMirrorEdit: (mirror) =>
      mirror.replace(`"${FIXTURE_MODEL_LABEL}"]`, '"Hand edited label"]'),
  });
  t.after(() => rm(value.root, { recursive: true, force: true }));

  const scope = inspectWebReleaseScope({
    repositoryRoot: value.root,
    baseCommit: value.baseCommit,
  });
  await assert.rejects(
    verifyWebReleaseModelCatalogProof({ repositoryRoot: value.root, scope }),
    /model-catalog\.generated\.js was not regenerated from packages\/telemetry-contract\/src\/model-catalog\.js/u,
  );
  await writeBoundManifest({ root: value.root, publicSource: value.publicSource });
  await assert.rejects(
    writeWebReleaseReceipt({ repositoryRoot: value.root, scope, replace: true }),
    /was not regenerated from/u,
    "the receipt writer cannot be reached past the mirror proof",
  );
});

test("web-only release refuses contract code smuggled beside a reviewed model row", async (t) => {
  const value = await modelCatalogCandidateFixture({
    canonicalEdit: (source) =>
      `${relabelModel()(source)}\nexport const smuggledIdentity = () => 1;\n`,
  });
  t.after(() => rm(value.root, { recursive: true, force: true }));

  assert.throws(
    () => inspectWebReleaseScope({
      repositoryRoot: value.root,
      baseCommit: value.baseCommit,
    }),
    /changed model catalogue contract code, not only reviewed identity rows/u,
  );
});

/** Append a new reviewed identity: legal row shape, but a vocabulary change. */
const addModelIdentity = (source) => {
  const result = source.replace(
    '  ["gpt-4.1", "GPT-4.1"],',
    '  ["gpt-4.1", "GPT-4.1"],\n  ["gpt-6-nova", "GPT-6 Nova"],',
  );
  assert.notEqual(result, source, "the reviewed catalogue carries the anchor row");
  return result;
};

/** Drop an explicit alias's pricing columns: legal row shape, different vocabulary. */
const repriceModelIdentity = (source) => {
  const result = source.replace(
    '  ["gpt-5.5-codex", "GPT-5.5 Codex", "assumed_alias", "gpt-5.5"],',
    '  ["gpt-5.5-codex", "GPT-5.5 Codex"],',
  );
  assert.notEqual(result, source, "the reviewed catalogue carries the alias row");
  return result;
};

/** Move a row into the other provider's array: legal row shape, different provider. */
const moveModelBetweenProviders = (id) => (source) => {
  const row = source.match(new RegExp(`^ {2}\\["${id}", "[^"]*"\\],$`, "mu"));
  assert.notEqual(row, null, `${id} is a reviewed identity row`);
  const result = source
    .replace(`${row[0]}\n`, "")
    .replace(
      "const reviewedOpenAiModelRows = [\n",
      `const reviewedOpenAiModelRows = [\n${row[0]}\n`,
    );
  assert.notEqual(result, source, "the reviewed catalogue carries both provider arrays");
  return result;
};

for (const [name, canonicalEdit] of [
  ["adds a reviewed identity", addModelIdentity],
  ["reprices an explicit alias", repriceModelIdentity],
  ["moves an identity between providers", moveModelBetweenProviders("claude-sonnet-5")],
]) {
  test(`web-only release refuses a candidate that ${name}`, async (t) => {
    const value = await modelCatalogCandidateFixture({ canonicalEdit });
    t.after(() => rm(value.root, { recursive: true, force: true }));

    // The row shape and both regenerated mirrors are genuinely correct here;
    // only the package's own vocabulary contract catches the change.
    const scope = inspectWebReleaseScope({
      repositoryRoot: value.root,
      baseCommit: value.baseCommit,
    });
    await assert.rejects(
      verifyWebReleaseModelCatalogProof({ repositoryRoot: value.root, scope }),
      /changed the reviewed model identity vocabulary, not only its site-visible labels/u,
    );
    await writeBoundManifest({ root: value.root, publicSource: value.publicSource });
    await assert.rejects(
      writeWebReleaseReceipt({ repositoryRoot: value.root, scope, replace: true }),
      /reviewed model identity vocabulary/u,
      "the receipt writer cannot be reached past the vocabulary proof",
    );
  });
}

test("web-only release refuses a candidate whose model vocabulary is itself incomplete", async (t) => {
  const value = await modelCatalogCandidateFixture({
    canonicalEdit: (source) => {
      const result = source.replace(
        '  ["gpt-4.1", "GPT-4.1"],',
        '  ["gpt-4.1", "GPT-4.1"],\n  ["gpt-4.1", "GPT-4.1 Duplicate"],',
      );
      assert.notEqual(result, source, "the reviewed catalogue carries the anchor row");
      return result;
    },
  });
  t.after(() => rm(value.root, { recursive: true, force: true }));

  const scope = inspectWebReleaseScope({
    repositoryRoot: value.root,
    baseCommit: value.baseCommit,
  });
  await assert.rejects(
    verifyWebReleaseModelCatalogProof({ repositoryRoot: value.root, scope }),
    /candidate model vocabulary is incomplete: .*is listed more than once/u,
  );
});

test("installer-only scope preserves the ordinary nonempty gate and refuses public source changes", async t => {
  const fixture = await candidateFixture(); t.after(() => rm(fixture.root, { recursive: true, force: true }));
  assert.throws(() => inspectWebReleaseScope({ repositoryRoot: fixture.root, baseCommit: fixture.baseCommit,
    installerOnly: true }), /outside its release controls/u);
  assert.throws(() => inspectWebReleaseScope({ repositoryRoot: fixture.root, baseCommit: fixture.sourceCommit }), /no committed changes/u);
  const scope = inspectWebReleaseScope({ repositoryRoot: fixture.root, baseCommit: fixture.sourceCommit, installerOnly: true });
  assert.deepEqual(scope.changes, []);
  assert.throws(() => parsePrepareWebReleaseArgs(["--base", fixture.sourceCommit,
    "--installer-only-proof", "/tmp/proof.json", "--", "--output", fixture.output]), /exact SHA-256/u);
  await assert.rejects(prepareWebRelease({ repositoryRoot: fixture.root, baseCommit: fixture.sourceCommit,
    installerOnlyProof: {}, rawBuildArgs: {}, build: async () => {} }), /maintained builder/u);
});

test("installer-only receipts regenerate complete bundles and repeat all publication and predecessor pins", async t => {
  const { createHash } = await import("node:crypto");
  const { pathToFileURL } = await import("node:url");
  const repository = fileURLToPath(new URL("../", import.meta.url));
  const root = await mkdtemp(join(tmpdir(), "installer-web-proof-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const checkout = join(root, "checkout");
  execFileSync("/usr/bin/git", ["clone", "--quiet", "--no-hardlinks", repository, checkout]);
  git(checkout, ["config", "user.email", "test@example.invalid"]);
  git(checkout, ["config", "user.name", "Installer proof test"]);
  // Snapshot the matching generator before making the predecessor. The
  // installer-only candidate changes only the release controls copied below.
  const generator = "scripts/generate-telemetry-browser-mirror.js";
  await copyFile(join(repository, generator), join(checkout, generator));
  git(checkout, ["add", generator]);
  if (git(checkout, ["diff", "--cached", "--name-only"])) {
    git(checkout, ["commit", "--quiet", "-m", "Synthetic deployed generator"]);
  }
  // The receipt predecessor is a synthetic web-only change. The repository's
  // current HEAD may be an integration, desktop or backend commit and must not
  // decide whether this isolated installer-only proof fixture is admissible.
  const predecessorPage = join(checkout, "apps/web/public/community.html");
  await writeFile(predecessorPage, `${await readFile(predecessorPage, "utf8")}\n<!-- synthetic predecessor -->\n`);
  git(checkout, ["add", "apps/web/public/community.html"]);
  git(checkout, ["commit", "--quiet", "-m", "Synthetic web-only predecessor"]);
  const baseCommit = git(checkout, ["rev-parse", "HEAD"]);
  const controls = ["scripts/web-release-lane.js", "scripts/prepare-web-release.js", "test/web-release-lane.test.js",
    "docs/runbooks/2026-08-17-web-only-release.md"];
  for (const path of controls) await copyFile(join(repository, path), join(checkout, path));
  git(checkout, ["add", ...controls]);
  // The test may run after the controls have already been committed.
  if (git(checkout, ["diff", "--cached", "--name-only"])) git(checkout, ["commit", "--quiet", "-m", "installer release controls"]);
  await mkdir(join(checkout, "node_modules"));
  for (const entry of await readdir(join(repository, "node_modules"))) {
    await symlink(join(repository, "node_modules", entry), join(checkout, "node_modules", entry));
  }
  const lane = await import(pathToFileURL(join(checkout, "scripts/web-release-lane.js")));
  const { buildPublicReleaseSite } = await import(pathToFileURL(join(checkout, "scripts/build-public-release-site.js")));
  const hash = value => createHash("sha256").update(value).digest("hex");
  async function canonical(version) {
    const commit = "1".repeat(40), repository = "https://github.com/adamallcock/tibotattle", tag = `v${version}`;
    const source = { version, tag, commit, repository };
    const specs = [["macos", "arm64", "dmg", "mac-arm64.dmg"], ["macos", "x64", "dmg", "mac-x64.dmg"],
      ["windows", "x64", "exe", "Windows-x64.exe"], ["linux", "x64", "appimage", "linux-x86_64.AppImage"]];
    const artifacts = specs.sort((a, b) => a[0].localeCompare(b[0]) || a[1].localeCompare(b[1])).map(([platform, architecture, format, suffix]) => {
      const fileName = `TiboTattle-${version}-${suffix}`, bytes = Buffer.byteLength(fileName), sha256 = hash(fileName);
      return { platform, architecture, format, fileName, bytes, sha256, version, source,
        channel: "direct", distribution: "github-release", downloadUrl: `${repository}/releases/download/${tag}/${fileName}`,
        store: null, sbom: null, provenance: null,
        build: { sourceManifestSha256: "2".repeat(64), unsignedPayloadSha256: "3".repeat(64) },
        nativeTrust: platform === "macos" ? { signerIdentity: "Test", teamId: "ABCDE12345" }
          : platform === "windows" ? { publisher: "Test", certificateSha256: "4".repeat(64) } : { scheme: "none" },
        assurances: platform === "macos" ? { cleanInstallSmokePassed: true, developerIdSigned: true,
          gatekeeperAssessmentPassed: true, hardenedRuntime: true, notarizationAccepted: true, ticketStapled: true }
          : platform === "windows" ? { authenticodeSigned: true, cleanInstallSmokePassed: true, timestamped: true }
            : { artifactIntegrityVerified: true, cleanInstallSmokePassed: true },
        updater: { enabled: false, mechanism: "none", metadata: null } };
    });
    const bytes = Buffer.from(JSON.stringify({ schemaVersion: "usage-monitor-release-evidence-v1",
      product: { name: "TiboTattle" }, version, tag, commit, repository, artifacts }));
    const path = join(root, `release-${version}.json`); await writeFile(path, bytes);
    return { path, sha256: hash(bytes) };
  }
  const previousInstallerManifest = await canonical("0.1.26"), candidateInstallerManifest = await canonical("0.1.28");
  const social = join(root, "social.png"); await copyFile(join(checkout, "apps/web/public/tibotattle-icon.png"), social);
  async function generated(output, spec, buildNumber) {
    await buildPublicReleaseSite({ output, siteUrl: "https://tibotattle.com/", releaseNotesUrl: "https://tibotattle.com/docs.html",
      privacyUrl: "https://tibotattle.com/privacy.html", securityUrl: "https://tibotattle.com/docs.html", supportUrl: "https://tibotattle.com/docs.html",
      socialImage: social, electronPublishedManifest: spec.path, electronPublishedManifestSha256: spec.sha256,
      electronPublishedBuildNumber: buildNumber }, { verifyPublishedInstaller: async v => ({ bytes: v.expectedBytes, sha256: v.expectedSha256 }) });
    const path = join(output, "release-site-manifest.json"), bytes = await readFile(path);
    return { manifest: JSON.parse(bytes), manifestPath: path, manifestSha256: hash(bytes) };
  }
  const previous = await generated(join(root, "previous"), previousInstallerManifest, "2026092701");
  const current = await generated(join(checkout, WEB_RELEASE_OUTPUT_DIRECTORY), candidateInstallerManifest, "2026100901");
  const priorBase = git(checkout, ["rev-parse", `${baseCommit}^`]);
  const priorScope = lane.inspectWebReleaseScope({ repositoryRoot: checkout, baseCommit: priorBase, sourceCommit: baseCommit });
  const prior = { schemaVersion: "usage-monitor-web-release-receipt-v0.1", kind: "web-only", baseCommit: priorBase,
    sourceCommit: baseCommit, sourceDiff: { changes: priorScope.changes, sha256: priorScope.sha256 },
    site: { manifestPath: ".release-build/public-release-site/release-site-manifest.json",
      manifestSha256: previous.manifestSha256, source: previous.manifest.source } };
  const priorPath = join(root, "previous-receipt.json"); await writeFile(priorPath, JSON.stringify(prior));
  const proof = { previousReceipt: { path: priorPath, sha256: hash(await readFile(priorPath)) },
    previousSiteManifest: { path: previous.manifestPath, sha256: previous.manifestSha256 }, previousInstallerManifest, candidateInstallerManifest };
  const scope = lane.inspectWebReleaseScope({ repositoryRoot: checkout, baseCommit, installerOnly: true });
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  let fetchCalls = 0;
  globalThis.fetch = async () => { fetchCalls += 1; return new Response("unpublished", { status: 404 }); };
  // Exact exported-API bypass: injected offline regeneration must not mint a
  // production receipt, even when its generated manifest asserts publication.
  await assert.rejects(lane.writeWebReleaseReceipt({ repositoryRoot: checkout, scope, installerOnlyProof: proof }), /HTTP 404/u);
  assert.equal(fetchCalls, 1);
  await assert.rejects(readFile(join(checkout, ".release-build/web-release-receipt.json")), { code: "ENOENT" });
  fetchCalls = 0;
  globalThis.fetch = async url => {
    fetchCalls += 1;
    const bytes = Buffer.from(new URL(url).pathname.split("/").at(-1));
    return new Response(bytes, { status: 200, headers: { "content-length": String(bytes.length) } });
  };
  const verified = await lane.verifyInstallerOnlyWebProof({ repositoryRoot: checkout, scope, proof, site: current });
  assert.match(verified.generatorInputsSha256, /^[a-f0-9]{64}$/u);
  const written = await lane.writeWebReleaseReceipt({ repositoryRoot: checkout, scope, installerOnlyProof: proof });
  assert.equal(written.receipt.kind, "installer-only");
  assert.equal(fetchCalls, 8);
  assert.equal((await lane.verifyWebReleaseReceipt({ repositoryRoot: checkout })).receipt.kind, "installer-only");
  assert.equal(fetchCalls, 12);
  globalThis.fetch = async () => new Response("wrong", { status: 200 });
  await assert.rejects(lane.verifyWebReleaseReceipt({ repositoryRoot: checkout }), /signed byte length|digest/u);
  globalThis.fetch = async url => new Response(Buffer.from(new URL(url).pathname.split("/").at(-1)));
  await assert.rejects(lane.verifyInstallerOnlyWebProof({ repositoryRoot: checkout,
    scope: { ...scope, sha256: "0".repeat(64) }, proof, site: current }), /committed candidate/u);
  for (const [label, alteredProof, alteredSite, pattern] of [
    ["input digest", { ...proof, candidateInstallerManifest: { ...candidateInstallerManifest, sha256: "0".repeat(64) } }, current, /pinned bytes/u],
    ["input closure", { ...verified, generatorInputsSha256: "0".repeat(64) }, current, /input pin/u],
    ["unknown proof field", { ...proof, extra: true }, current, /unsupported fields/u],
    ["missing publication", proof, { ...current, manifest: { ...current.manifest, electronRelease: { ...current.manifest.electronRelease, publishedInstallersVerified: false } } }, /verified published/u],
    ["downgrade", proof, { ...current, manifest: { ...current.manifest, electronRelease: { ...current.manifest.electronRelease, version: "0.1.25" } } }, /newer version/u],
    ["old build", proof, { ...current, manifest: { ...current.manifest, electronRelease: { ...current.manifest.electronRelease, buildNumber: "2026092701" } } }, /newer version/u],
    ["social metadata", proof, { ...current, manifest: { ...current.manifest, site: { ...current.manifest.site, socialPreview: { ...current.manifest.site.socialPreview, sha256: "0".repeat(64) } } } }, /social metadata/u],
    ["unrelated source", proof, { ...current, manifest: { ...current.manifest, source: { ...current.manifest.source, sha256: "0".repeat(64) } } }, /source, site/u],
  ]) await t.test(label, async () => assert.rejects(lane.verifyInstallerOnlyWebProof({ repositoryRoot: checkout, scope,
    proof: alteredProof, site: alteredSite }), pattern));
  await writeFile(join(dirname(current.manifestPath), "unexpected.txt"), "extra");
  await assert.rejects(lane.verifyWebReleaseReceipt({ repositoryRoot: checkout }), /unexpected file set/u);
  await rm(join(dirname(current.manifestPath), "unexpected.txt"));
  await writeFile(join(dirname(current.manifestPath), "community-view.js"), "unrelated source");
  await assert.rejects(lane.verifyWebReleaseReceipt({ repositoryRoot: checkout }), /pinned bytes/u);
  // Restore the exact generated asset; a mutated predecessor remains blocked.
  await copyFile(join(dirname(previous.manifestPath), "community-view.js"), join(dirname(current.manifestPath), "community-view.js"));
  // Rehashing an altered asset and manifest cannot turn it into a maintained
  // generator substitution. Full counterfactual byte equality rejects it.
  const originalManifestBytes = await readFile(current.manifestPath);
  const changedManifest = JSON.parse(originalManifestBytes);
  const indexPath = join(dirname(current.manifestPath), "index.html");
  const originalIndex = await readFile(indexPath);
  const changedIndex = Buffer.concat([originalIndex, Buffer.from("<!-- unrelated copy -->")]);
  await writeFile(indexPath, changedIndex);
  Object.assign(changedManifest.files.find(file => file.path === "index.html"), { bytes: changedIndex.length, sha256: hash(changedIndex) });
  await writeFile(current.manifestPath, `${JSON.stringify(changedManifest, null, 2)}\n`);
  await assert.rejects(lane.verifyInstallerOnlyWebProof({ repositoryRoot: checkout, scope, proof,
    site: { ...current, manifest: changedManifest } }), /candidate manifest differs from exact regeneration/u);
  await writeFile(indexPath, originalIndex); await writeFile(current.manifestPath, originalManifestBytes);
  prior.sourceCommit = "0".repeat(40); await writeFile(priorPath, JSON.stringify(prior));
  await assert.rejects(lane.verifyWebReleaseReceipt({ repositoryRoot: checkout }), /pinned bytes/u);
  const badPriorProof = { ...proof, previousReceipt: { path: priorPath, sha256: hash(await readFile(priorPath)) } };
  await assert.rejects(lane.verifyInstallerOnlyWebProof({ repositoryRoot: checkout, scope, proof: badPriorProof, site: current }), /predecessor receipt/u);
});
