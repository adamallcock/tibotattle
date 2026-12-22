import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, createPrivateKey, createPublicKey, sign as signBytes } from "node:crypto";
import {
  copyFile,
  mkdtemp,
  mkdir,
  readdir,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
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
  assertCatalogPublicationScope,
  assertI18nCatalogScope,
  isAllowedWebReleasePath,
  verifyWebReleaseCatalogChange,
  verifyWebReleaseCatalogPublicationProof,
  verifyWebReleaseI18nProof,
  verifyWebReleaseReceipt,
  I18N_BROWSER_MIRROR_PATH,
  I18N_CANONICAL_PATH,
  MODEL_CATALOG_BROWSER_MIRROR_PATH,
  MODEL_CATALOG_CANONICAL_PATH,
  MODEL_CATALOG_GENERATED_PATH,
  TELEMETRY_SHARED_MIRROR_PATH,
  WEB_RELEASE_OUTPUT_DIRECTORY,
  writeWebReleaseReceipt,
} from "../scripts/web-release-lane.js";
import { buildI18nBrowserMirror } from "../scripts/generate-i18n-browser-mirror.js";
import {
  catalogSourceDigests, projectCatalogManifestFromSource, updateCatalogIdentities,
} from "../scripts/lib/catalog-source.mjs";
import {
  createCatalogPromotionReceipt,
  readPublishedCatalog,
  verifyPublishedCatalog,
  CATALOG_ANCHORED_PAYLOAD_DIGESTS,
  CATALOG_PUBLISHED_DIRECTORY,
  catalogPublishedFileName,
} from "../scripts/lib/catalog-published.mjs";
import {
  CATALOG_ENVELOPE_FORMAT,
  catalogSignedMessage,
  encodeBase64Url,
} from "../packages/telemetry-contract/src/catalog-manifest.js";
import { writeCatalogBaseline } from "./helpers/catalog-baseline.js";
import { CATALOG_RELEASE_PAYLOADS as CATALOG_PAYLOADS } from "./helpers/catalog-release-fixtures.js";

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

test("retained coordinated catalog changes require the explicit coordinated release lane", async (t) => {
  const fixture = await candidateFixture();
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const descriptor = "config/public-model-catalog-release.json";
  const mirror = MODEL_CATALOG_BROWSER_MIRROR_PATH;
  await mkdir(dirname(join(fixture.root, descriptor)), { recursive: true });
  await writeFile(join(fixture.root, descriptor), "{}\n");
  await writeFile(join(fixture.root, mirror), "// old catalog\n");
  git(fixture.root, ["add", descriptor, mirror]);
  git(fixture.root, ["commit", "--quiet", "-m", "coordinated baseline"]);
  const baseCommit = git(fixture.root, ["rev-parse", "HEAD"]);
  await writeFile(join(fixture.root, descriptor), '{"version":"0.1.33"}\n');
  await writeFile(join(fixture.root, mirror), "// new catalog\n");
  git(fixture.root, ["add", descriptor, mirror]);
  git(fixture.root, ["commit", "--quiet", "-m", "coordinated candidate"]);
  assert.throws(() => inspectWebReleaseScope({ repositoryRoot: fixture.root, baseCommit }), /unsupported path/u);
  const scope = inspectWebReleaseScope({ repositoryRoot: fixture.root, baseCommit, coordinatedModelRelease: true });
  assert.equal(scope.changes.length, 2);
  await writeFile(join(fixture.root, descriptor), '{"version":"0.1.34"}\n');
  git(fixture.root, ["add", descriptor]);
  git(fixture.root, ["commit", "--quiet", "-m", "descriptor without mirror"]);
  assert.throws(() => inspectWebReleaseScope({ repositoryRoot: fixture.root, baseCommit: scope.sourceCommit,
    coordinatedModelRelease: true }), /requires its descriptor and public mirror/u);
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

  assert.throws(() => inspectWebReleaseScope({ repositoryRoot: value.root, baseCommit: value.baseCommit }),
    /changed i18n runtime code, not only catalogue copy/u);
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

for (const signedCatalog of [false, true]) test(
  `installer-only receipts regenerate complete bundles and repeat all publication and predecessor pins (${signedCatalog ? "signed catalog" : "legacy"})`, async t => {
  const { createHash } = await import("node:crypto");
  const { pathToFileURL } = await import("node:url");
  const repository = fileURLToPath(new URL("../", import.meta.url));
  const root = await mkdtemp(join(tmpdir(), "installer-web-proof-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const checkout = join(root, "checkout");
  execFileSync("/usr/bin/git", ["clone", "--quiet", "--no-hardlinks", repository, checkout]);
  git(checkout, ["config", "user.email", "test@example.invalid"]);
  git(checkout, ["config", "user.name", "Installer proof test"]);
  // The clone starts at HEAD. Install the current release tooling's new
  // imports before creating the synthetic predecessor.
  const dependencies = [
    "scripts/lib/catalog-published.mjs", "scripts/lib/catalog-source.mjs",
    "scripts/lib/catalog-price-runtime.txt", "scripts/lib/catalog-model-runtime.txt",
    "src/platform/catalog-manifest-crypto.js",
    "packages/telemetry-contract/src/catalog-manifest.js",
    "packages/telemetry-contract/src/catalog-manifest-keys.js",
  ];
  for (const path of dependencies) {
    await mkdir(dirname(join(checkout, path)), { recursive: true });
    await copyFile(join(repository, path), join(checkout, path));
  }
  // Pin this fixture to the historical v3 baseline, independently of HEAD's
  // current catalog version or whether its production envelope is present.
  git(checkout, ["rm", "--quiet", "-r", "config/catalog/published",
    "config/catalog/catalog.source.json", "config/catalog/identities.json"]);
  await mkdir(join(checkout, "config/catalog/published"), { recursive: true });
  await writeCatalogBaseline(checkout);
  for (const version of [1, 2, 3]) {
    await writeFile(join(checkout, "config/catalog/published", catalogPublishedFileName(version, "payload")), CATALOG_PAYLOADS[version]);
  }
  if (signedCatalog) {
    await writeFile(join(checkout, "config/catalog/published", catalogPublishedFileName(3, "envelope")),
      signedCatalogEnvelope(CATALOG_PAYLOADS[3]));
  }
  git(checkout, ["add", "config/catalog"]);
  git(checkout, ["add", ...dependencies]);
  if (git(checkout, ["diff", "--cached", "--name-only"])) {
    git(checkout, ["commit", "--quiet", "-m", "Synthetic catalog tooling baseline"]);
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
  const verifyInstaller = args => lane.verifyInstallerOnlyWebProof({ ...args, catalogTrust: GOLDEN_TRUST });
  const writeReceipt = args => lane.writeWebReleaseReceipt({ ...args, catalogTrust: GOLDEN_TRUST });
  const verifyReceipt = args => lane.verifyWebReleaseReceipt({ ...args, catalogTrust: GOLDEN_TRUST });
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
      electronPublishedBuildNumber: buildNumber }, { catalogTrust: GOLDEN_TRUST,
      verifyPublishedInstaller: async v => ({ bytes: v.expectedBytes, sha256: v.expectedSha256 }) });
    const path = join(output, "release-site-manifest.json"), bytes = await readFile(path);
    return { manifest: JSON.parse(bytes), manifestPath: path, manifestSha256: hash(bytes) };
  }
  const previous = await generated(join(root, "previous"), previousInstallerManifest, "2026092701");
  const current = await generated(join(checkout, WEB_RELEASE_OUTPUT_DIRECTORY), candidateInstallerManifest, "2026100901");
  assert.equal(Object.hasOwn(previous.manifest, "catalogFeed"), signedCatalog);
  assert.deepEqual(current.manifest.catalogFeed, previous.manifest.catalogFeed);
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
  await assert.rejects(writeReceipt({ repositoryRoot: checkout, scope, installerOnlyProof: proof }), /HTTP 404/u);
  assert.equal(fetchCalls, 1);
  await assert.rejects(readFile(join(checkout, ".release-build/web-release-receipt.json")), { code: "ENOENT" });
  fetchCalls = 0;
  globalThis.fetch = async url => {
    fetchCalls += 1;
    const bytes = Buffer.from(new URL(url).pathname.split("/").at(-1));
    return new Response(bytes, { status: 200, headers: { "content-length": String(bytes.length) } });
  };
  const verified = await verifyInstaller({ repositoryRoot: checkout, scope, proof, site: current });
  assert.match(verified.generatorInputsSha256, /^[a-f0-9]{64}$/u);
  const written = await writeReceipt({ repositoryRoot: checkout, scope, installerOnlyProof: proof });
  assert.equal(written.receipt.kind, "installer-only");
  assert.equal(fetchCalls, 8);
  assert.equal((await verifyReceipt({ repositoryRoot: checkout })).receipt.kind, "installer-only");
  assert.equal(fetchCalls, 12);
  globalThis.fetch = async () => new Response("wrong", { status: 200 });
  await assert.rejects(verifyReceipt({ repositoryRoot: checkout }), /signed byte length|digest/u);
  globalThis.fetch = async url => new Response(Buffer.from(new URL(url).pathname.split("/").at(-1)));
  await assert.rejects(verifyInstaller({ repositoryRoot: checkout,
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
  ]) await t.test(label, async () => assert.rejects(verifyInstaller({ repositoryRoot: checkout, scope,
    proof: alteredProof, site: alteredSite }), pattern));
  const { catalogFeed, ...withoutFeed } = current.manifest;
  for (const [label, manifest, pattern] of signedCatalog ? [
    ["missing feed", withoutFeed, /catalog feed changed/u],
    ["changed feed", { ...current.manifest, catalogFeed: { ...catalogFeed, latestVersion: 4 } }, /catalog feed changed/u],
  ] : [
    ["added feed", { ...current.manifest, catalogFeed: {} }, /catalog feed changed/u],
  ]) await t.test(label, async () => assert.rejects(verifyInstaller({
    repositoryRoot: checkout, scope, proof, site: { ...current, manifest },
  }), pattern));
  await t.test("unknown manifest field", async () => assert.rejects(verifyInstaller({
    repositoryRoot: checkout, scope, proof, site: { ...current, manifest: { ...current.manifest, extra: true } },
  }), /verified published/u));
  if (signedCatalog) {
    const path = join(dirname(current.manifestPath), catalogFeed.files[0].path);
    const bytes = await readFile(path);
    await writeFile(path, Buffer.alloc(bytes.length, 0));
    await assert.rejects(verifyInstaller({ repositoryRoot: checkout, scope, proof, site: current }), /pinned bytes/u);
    await writeFile(path, bytes);
    const previousBytes = await readFile(previous.manifestPath);
    const priorBytes = await readFile(priorPath);
    try {
      // Even when an altered predecessor receipt is consistently re-pinned,
      // removing the feed from both manifests must fail exact regeneration.
      const alteredPrevious = JSON.stringify({ ...previous.manifest, catalogFeed: undefined });
      await writeFile(previous.manifestPath, alteredPrevious);
      await writeFile(priorPath, JSON.stringify({ ...prior,
        site: { ...prior.site, manifestSha256: hash(alteredPrevious) } }));
      const alteredProof = { ...proof,
        previousReceipt: { path: priorPath, sha256: hash(await readFile(priorPath)) },
        previousSiteManifest: { path: previous.manifestPath, sha256: hash(alteredPrevious) } };
      await assert.rejects(verifyInstaller({ repositoryRoot: checkout, scope,
        proof: alteredProof, site: current }), /catalog feed changed/u);
      await assert.rejects(verifyInstaller({ repositoryRoot: checkout, scope,
        proof: alteredProof, site: { ...current, manifest: withoutFeed } }), /previous manifest differs from exact regeneration/u);
    } finally {
      await writeFile(previous.manifestPath, previousBytes);
      await writeFile(priorPath, priorBytes);
    }
  }
  await writeFile(join(dirname(current.manifestPath), "unexpected.txt"), "extra");
  await assert.rejects(verifyReceipt({ repositoryRoot: checkout }), /unexpected file set/u);
  await rm(join(dirname(current.manifestPath), "unexpected.txt"));
  await writeFile(join(dirname(current.manifestPath), "community-view.js"), "unrelated source");
  await assert.rejects(verifyReceipt({ repositoryRoot: checkout }), /pinned bytes/u);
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
  await assert.rejects(verifyInstaller({ repositoryRoot: checkout, scope, proof,
    site: { ...current, manifest: changedManifest } }), /candidate manifest differs from exact regeneration/u);
  await writeFile(indexPath, originalIndex); await writeFile(current.manifestPath, originalManifestBytes);
  prior.sourceCommit = "0".repeat(40); await writeFile(priorPath, JSON.stringify(prior));
  await assert.rejects(verifyReceipt({ repositoryRoot: checkout }), /pinned bytes/u);
  const badPriorProof = { ...proof, previousReceipt: { path: priorPath, sha256: hash(await readFile(priorPath)) } };
  await assert.rejects(verifyInstaller({ repositoryRoot: checkout, scope, proof: badPriorProof, site: current }), /predecessor receipt/u);
});

// ---------------------------------------------------------------------------
// Feed-only candidates (K-MANIFEST KC-5b). Payloads 1 and 2 are the committed
// published records; version 3 is synthetic (manifest 2 with only its release
// fields moved on). Every signature is made here with the golden test keys,
// re-derived from their public seed labels and never written to a file; trust
// in them is injected through the `catalogTrust` seam only.
// ---------------------------------------------------------------------------

const PKCS8_ED25519_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");

function derivedCatalogTestKey(label, keyId) {
  const seed = createHash("sha256").update(label, "utf8").digest();
  const privateKey = createPrivateKey({
    key: Buffer.concat([PKCS8_ED25519_PREFIX, seed]),
    format: "der",
    type: "pkcs8",
  });
  const publicKey = createPublicKey(privateKey).export({ format: "der", type: "spki" })
    .subarray(12).toString("base64");
  return Object.freeze({ keyId, privateKey, trust: Object.freeze({ keyId, publicKey }) });
}

const GOLDEN = derivedCatalogTestKey("tibotattle-catalog-golden-test-key-v1", "catalog-test-golden-a");
const GOLDEN_B = derivedCatalogTestKey("tibotattle-catalog-golden-test-key-b-v1", "catalog-test-golden-b");
const GOLDEN_TRUST = Object.freeze({
  trustedKeys: Object.freeze([GOLDEN.trust]),
  anchors: CATALOG_ANCHORED_PAYLOAD_DIGESTS,
});

function signedCatalogEnvelope(payloadText, key = GOLDEN) {
  const bytes = Buffer.from(payloadText, "utf8");
  return JSON.stringify({
    format: CATALOG_ENVELOPE_FORMAT,
    keyId: key.keyId,
    payload: encodeBase64Url(bytes),
    signature: encodeBase64Url(signBytes(null, catalogSignedMessage(bytes), key.privateKey)),
  });
}

const publishedPath = (version, kind) => `${CATALOG_PUBLISHED_DIRECTORY}/${catalogPublishedFileName(version, kind)}`;

async function writeRecord(root, version, kind, contents) {
  await writeFile(join(root, ...publishedPath(version, kind).split("/")), contents);
}

/**
 * A deployed base with historical payloads 1 and 2 and signed version 3.
 * The optional staged version 4 precedes the candidate prepared by `edit`.
 */
async function catalogCandidateFixture(edit, { staged = false } = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "usage-monitor-web-release-catalog-")));
  const publicSource = join(root, "apps", "web", "public");
  await mkdir(publicSource, { recursive: true });
  await mkdir(join(root, ...CATALOG_PUBLISHED_DIRECTORY.split("/")), { recursive: true });
  await writeCatalogBaseline(root);
  await writeFile(join(root, ".gitignore"), ".release-build/\n");
  await writeFile(join(publicSource, "community.html"),
    '<!doctype html><script type="module" src="./community.js"></script>\n');
  await writeFile(join(publicSource, "community.js"), "export const version = 1;\n");
  for (const version of [1, 2, 3]) {
    await writeRecord(root, version, "payload", CATALOG_PAYLOADS[version]);
    if (version >= 3) await writeRecord(root, version, "envelope", signedCatalogEnvelope(CATALOG_PAYLOADS[version]));
  }
  git(root, ["init", "--quiet"]);
  git(root, ["config", "user.email", "test@example.invalid"]);
  git(root, ["config", "user.name", "Web release lane test"]);
  git(root, ["add", ".gitignore", "apps", "config"]);
  git(root, ["commit", "--quiet", "-m", "deployed base"]);
  if (staged) {
    await addSignedVersionFour(root);
    git(root, ["commit", "--quiet", "-m", "staged signed version"]);
  }
  const baseCommit = git(root, ["rev-parse", "HEAD"]);
  await edit(root);
  git(root, ["commit", "--quiet", "--allow-empty", "-m", "candidate"]);
  return { root, publicSource, baseCommit, sourceCommit: git(root, ["rev-parse", "HEAD"]) };
}

async function addPromotion(root) {
  const directory = join(root, CATALOG_PUBLISHED_DIRECTORY);
  const verified = await verifyPublishedCatalog(await readPublishedCatalog({ directory }), { catalogTrust: GOLDEN_TRUST });
  await writeRecord(root, 4, "promotion", createCatalogPromotionReceipt(verified, 4));
  git(root, ["add", "config/catalog/published"]);
}

async function addSignedVersionFour(root, key = GOLDEN, kind = "label") {
  const sourcePath = join(root, "config/catalog/catalog.source.json");
  const ledgerPath = join(root, "config/catalog/identities.json");
  const source = JSON.parse(await readFile(sourcePath, "utf8"));
  const ledger = JSON.parse(await readFile(ledgerPath, "utf8"));
  if (kind === "label") {
    source.models.find(({ id }) => id === "gpt-4.1").label = "GPT-4.1 Test";
    source.modelCatalogVersion = "reviewed-model-catalog-2026-12-20.2";
  } else if (kind === "model") {
    source.models.push({ id: "gpt-test-catalog-nova", label: "GPT Test Nova", provider: "openai_codex",
      allowanceTrack: "primary", pricingStatus: "unpriced", priceModelId: null });
    source.display.publicHidden.push("gpt-test-catalog-nova");
    source.modelCatalogVersion = "reviewed-model-catalog-2026-12-20.2";
  } else if (kind === "price") {
    const old = source.priceCards.find((card) => card.provider === "openai" && card.model === "gpt-5.4-nano"
      && card.service_tier === "standard" && !card.aliases
      && card.metadata.total_input_context_band === null && !Object.keys(card.effective).length);
    assert.ok(old);
    const correction = structuredClone(old);
    correction.id += ":synthetic-correction";
    correction.components[0].price.amount = "999";
    source.priceCards.push(correction);
    source.retractions.push({ cardId: old.id, inVersion: 4, reason: "price_correction", supersededBy: [correction.id] });
    source.registry.version = "app-official-api-prices-v0.13";
    source.registry.observedAt = "2026-12-21T00:00:00Z";
    source.registry.sha256 = catalogSourceDigests(source).registry;
  }
  const previousText = CATALOG_PAYLOADS[3];
  const previous = JSON.parse(previousText);
  const release = { version: 4, previousVersion: 3,
    previousDigest: createHash("sha256").update(previousText).digest("hex"),
    publishedAt: "2026-12-21T00:00:00Z", activateAt: "2026-12-21T00:00:00Z", projectedFromCommit: null };
  const payload = JSON.stringify(projectCatalogManifestFromSource(source, { release, previous, display: source.display }));
  const nextLedger = updateCatalogIdentities(ledger, source, { record: true });
  await writeFile(sourcePath, `${JSON.stringify(source, null, 2)}\n`);
  await writeFile(ledgerPath, `${JSON.stringify(nextLedger, null, 2)}\n`);
  await writeRecord(root, 4, "payload", payload);
  await writeRecord(root, 4, "envelope", signedCatalogEnvelope(payload, key));
  git(root, ["add", "config/catalog"]);
}

async function writeCatalogBoundManifest(value, catalogFeed) {
  const manifestPath = await writeBoundManifest(value);
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  if (catalogFeed !== null) manifest.catalogFeed = catalogFeed;
  await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
}

test("web-only release admits published catalog records only by their canonical names", () => {
  for (const path of [
    publishedPath(1, "payload"), publishedPath(3, "envelope"), publishedPath(12345, "payload"),
    "config/catalog/catalog.source.json", "config/catalog/identities.json",
  ]) assert.equal(isAllowedWebReleasePath(path), true, path);
  for (const path of [
    "config/catalog/published/manifest-1.payload.json",
    "config/catalog/published/manifest-00003.envelope.json",
    "config/catalog/published/manifest-0000.payload.json",
    "config/catalog/published/manifest-0003.signature.json",
    "config/catalog/published/nested/manifest-0003.envelope.json",
    "config/catalog/published/README.md",
    "config/catalog/README.md",
    "apps/local/catalog-bundled-envelopes.js",
    "scripts/lib/catalog-published.mjs",
    "scripts/catalog-publication.mjs",
    "packages/telemetry-contract/src/catalog-manifest-keys.js",
  ]) assert.equal(isAllowedWebReleasePath(path), false, path);
});

test("web-only release admits an added envelope and payload and proves the feed they serve", async (t) => {
  const value = await catalogCandidateFixture((root) => addSignedVersionFour(root));
  t.after(() => rm(value.root, { recursive: true, force: true }));
  const scope = inspectWebReleaseScope({ repositoryRoot: value.root, baseCommit: value.baseCommit });
  assert.deepEqual(scope.changes, [
    { path: "config/catalog/catalog.source.json", status: "M" },
    { path: "config/catalog/identities.json", status: "M" },
    { path: publishedPath(4, "envelope"), status: "A" },
    { path: publishedPath(4, "payload"), status: "A" },
  ]);
  const proof = await verifyWebReleaseCatalogPublicationProof({
    repositoryRoot: value.root, scope, catalogTrust: GOLDEN_TRUST,
  });
  const envelope = (version) => version === 3 ? signedCatalogEnvelope(CATALOG_PAYLOADS[3])
    : null;
  const sha = (text) => createHash("sha256").update(text).digest("hex");
  const fourth = await readFile(join(value.root, publishedPath(4, "envelope")), "utf8");
  assert.deepEqual(proof, {
    signedHighest: 4,
    latestVersion: 3,
    feed: [
      { path: "catalog/v1/manifest-3.json", version: 3, sha256: sha(envelope(3)) },
      { path: "catalog/v1/manifest-4.json", version: 4, sha256: sha(fourth) },
      { path: "catalog/v1/latest.json", version: 3, sha256: sha(envelope(3)) },
    ],
  });
  // The production pins never trust the golden key.
  await assert.rejects(
    verifyWebReleaseCatalogPublicationProof({ repositoryRoot: value.root, scope }),
    /published catalog records do not verify \(CATALOG_PUBLICATION_ENVELOPE_INVALID at config\/catalog\/published\/manifest-0003\.envelope\.json: CATALOG_KEY_UNTRUSTED\)/u,
  );
  // A candidate that adds no published record carries no catalog proof.
  assert.equal(await verifyWebReleaseCatalogPublicationProof({
    repositoryRoot: value.root,
    scope: { ...scope, changes: [{ path: "apps/web/public/community.js", status: "M" }] },
  }), null);

  // The receipt binds the generated site to exactly the proven feed.
  const block = {
    latestVersion: 3,
    files: proof.feed.map((row) => ({ ...row, sourcePath: catalogPublishedFileName(row.version, "envelope") })),
  };
  await writeCatalogBoundManifest(value, block);
  const receipt = await writeWebReleaseReceipt({ repositoryRoot: value.root, scope, catalogTrust: GOLDEN_TRUST });
  await verifyWebReleaseReceipt({
    repositoryRoot: value.root, receiptPath: receipt.path, catalogTrust: GOLDEN_TRUST,
  });
  await assert.rejects(verifyWebReleaseReceipt({ repositoryRoot: value.root, receiptPath: receipt.path }),
    /CATALOG_KEY_UNTRUSTED/u);
  for (const [name, catalogFeed] of [
    ["no feed", null],
    ["a dropped manifest", { ...block, files: block.files.filter((row) => row.version !== 3) }],
    ["an unpromoted latest", { ...block, latestVersion: 4 }],
    ["other bytes", { ...block, files: block.files.map((row) => ({ ...row, sha256: "0".repeat(64) })) }],
  ]) {
    await writeCatalogBoundManifest(value, catalogFeed);
    await assert.rejects(
      writeWebReleaseReceipt({ repositoryRoot: value.root, scope, catalogTrust: GOLDEN_TRUST, replace: true }),
      /does not serve the candidate's verified catalog feed/u,
      name,
    );
  }
});

test("catalog CI compares actual Git inputs and only bootstraps at the pinned baseline", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "catalog-git-change-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  git(root, ["init", "--quiet"]);
  git(root, ["config", "user.email", "test@example.invalid"]);
  git(root, ["config", "user.name", "Catalog comparison"]);
  const commit = (message) => {
    git(root, ["add", "."]);
    git(root, ["commit", "--quiet", "--allow-empty", "-m", message]);
    return git(root, ["rev-parse", "HEAD"]);
  };
  const check = (baseCommit, catalogTrust) => verifyWebReleaseCatalogChange({ repositoryRoot: root, baseCommit, catalogTrust });
  const empty = commit("before catalog support");
  await assert.rejects(check("HEAD"), /full base commit/u);
  await assert.rejects(check("0".repeat(40)), /ancestor/u);
  await mkdir(join(root, CATALOG_PUBLISHED_DIRECTORY), { recursive: true });
  await writeCatalogBaseline(root);
  for (const v of [1, 2, 3]) await writeRecord(root, v, "payload", CATALOG_PAYLOADS[v]);
  const baseline = commit("initial baseline");
  assert.equal((await check(empty)).signedHighest, 0);
  assert.equal(await check(baseline), null);
  await writeRecord(root, 3, "envelope", signedCatalogEnvelope(CATALOG_PAYLOADS[3]));
  const signed = commit("bootstrap envelope");
  await assert.rejects(check(baseline), /CATALOG_KEY_UNTRUSTED/u);
  assert.equal((await check(baseline, GOLDEN_TRUST)).latestVersion, 3);
  assert.equal((await check(empty, GOLDEN_TRUST)).latestVersion, 3);
  await addSignedVersionFour(root);
  const staged = commit("one immutable addition");
  const proof = await check(signed, GOLDEN_TRUST);
  assert.equal(proof.signedHighest, 4);
  assert.equal(proof.latestVersion, 3);
  await assert.rejects(check(empty, GOLDEN_TRUST), /initial catalog/iu);
  await addPromotion(root);
  const promoted = commit("promote");
  assert.equal((await check(staged, GOLDEN_TRUST)).latestVersion, 4);
  await assert.rejects(check(signed, GOLDEN_TRUST), /already staged signed version/u);
  await writeRecord(root, 5, "payload", "{}");
  commit("unsigned candidate");
  await assert.rejects(check(promoted, GOLDEN_TRUST), /without its signed envelope/u);
});

test("web-only release promotes an already staged signed version without changing source", async (t) => {
  const value = await catalogCandidateFixture(addPromotion, { staged: true });
  t.after(() => rm(value.root, { recursive: true, force: true }));
  const scope = inspectWebReleaseScope({ repositoryRoot: value.root, baseCommit: value.baseCommit });
  assert.deepEqual(scope.changes, [{ path: publishedPath(4, "promotion"), status: "A" }]);
  const proof = await verifyWebReleaseCatalogPublicationProof({ repositoryRoot: value.root, scope, catalogTrust: GOLDEN_TRUST });
  assert.equal(proof.signedHighest, 4);
  assert.equal(proof.latestVersion, 4);
  assert.equal(proof.feed.at(-1).version, 4);
  await writeCatalogBoundManifest(value, { latestVersion: 4,
    files: proof.feed.map((row) => ({ ...row, sourcePath: catalogPublishedFileName(row.version, "envelope") })) });
  await writeWebReleaseReceipt({ repositoryRoot: value.root, scope, catalogTrust: GOLDEN_TRUST });
  await verifyWebReleaseReceipt({ repositoryRoot: value.root, catalogTrust: GOLDEN_TRUST });
});

test("web-only release refuses unproven or simultaneous promotion", async (t) => {
  const simultaneous = await catalogCandidateFixture(async (root) => {
    await addSignedVersionFour(root);
    await addPromotion(root);
  });
  t.after(() => rm(simultaneous.root, { recursive: true, force: true }));
  assert.throws(() => inspectWebReleaseScope({ repositoryRoot: simultaneous.root, baseCommit: simultaneous.baseCommit }),
    /must promote an already staged signed version/u);
  const corrupt = await catalogCandidateFixture(async (root) => {
    await addPromotion(root);
    await writeRecord(root, 4, "promotion", "{}\n");
    git(root, ["add", CATALOG_PUBLISHED_DIRECTORY]);
  }, { staged: true });
  t.after(() => rm(corrupt.root, { recursive: true, force: true }));
  const scope = inspectWebReleaseScope({ repositoryRoot: corrupt.root, baseCommit: corrupt.baseCommit });
  await assert.rejects(verifyWebReleaseCatalogPublicationProof({ repositoryRoot: corrupt.root, scope, catalogTrust: GOLDEN_TRUST }),
    /CATALOG_PUBLICATION_PROMOTION_INVALID/u);
});

for (const kind of ["label", "model", "price"]) {
  test(`a signed ${kind} change ships from v3 without changing compiled outputs`, async (t) => {
    const value = await catalogCandidateFixture((root) => addSignedVersionFour(root, GOLDEN, kind));
    t.after(() => rm(value.root, { recursive: true, force: true }));
    const scope = inspectWebReleaseScope({ repositoryRoot: value.root, baseCommit: value.baseCommit });
    assert.equal(scope.changes.some(({ path }) => path.startsWith("packages/") || path.startsWith("apps/")), false);
    const proof = await verifyWebReleaseCatalogPublicationProof({
      repositoryRoot: value.root, scope, catalogTrust: GOLDEN_TRUST,
    });
    assert.equal(proof.signedHighest, 4);
    assert.deepEqual(proof.feed.map(({ path }) => path), [
      "catalog/v1/manifest-3.json", "catalog/v1/manifest-4.json", "catalog/v1/latest.json",
    ]);
    await writeCatalogBoundManifest(value, { latestVersion: 3,
      files: proof.feed.map((row) => ({ ...row, sourcePath: catalogPublishedFileName(row.version, "envelope") })) });
    await writeWebReleaseReceipt({ repositoryRoot: value.root, scope, catalogTrust: GOLDEN_TRUST });
    await verifyWebReleaseReceipt({ repositoryRoot: value.root, catalogTrust: GOLDEN_TRUST });
  });
}

test("catalog state requires a signed publication and an exact append-only ledger", async (t) => {
  for (const [name, path] of [
    ["source", "config/catalog/catalog.source.json"], ["ledger", "config/catalog/identities.json"],
  ]) {
    const value = await catalogCandidateFixture(async (root) => {
      const file = join(root, path);
      const json = JSON.parse(await readFile(file, "utf8"));
      if (name === "source") json.models[0].label = "Synthetic changed label";
      else json.catalog[0].sha256 = "0".repeat(64);
      await writeFile(file, `${JSON.stringify(json, null, 2)}\n`);
      git(root, ["add", path]);
    });
    t.after(() => rm(value.root, { recursive: true, force: true }));
    assert.throws(() => inspectWebReleaseScope({ repositoryRoot: value.root, baseCommit: value.baseCommit }),
      /without an added signed envelope/u);
  }
  const tampered = await catalogCandidateFixture(async (root) => {
    await addSignedVersionFour(root);
    const path = "config/catalog/identities.json";
    const ledger = JSON.parse(await readFile(join(root, path), "utf8"));
    ledger.catalog[0].sha256 = "0".repeat(64);
    await writeFile(join(root, path), `${JSON.stringify(ledger, null, 2)}\n`);
    git(root, ["add", path]);
  });
  t.after(() => rm(tampered.root, { recursive: true, force: true }));
  const scope = inspectWebReleaseScope({ repositoryRoot: tampered.root, baseCommit: tampered.baseCommit });
  await assert.rejects(verifyWebReleaseCatalogPublicationProof({
    repositoryRoot: tampered.root, scope, catalogTrust: GOLDEN_TRUST,
  }), /identity ledger/u);
  await assert.rejects(verifyWebReleaseCatalogChange({
    repositoryRoot: tampered.root, baseCommit: tampered.baseCommit, catalogTrust: GOLDEN_TRUST,
  }), /identity ledger/u);
});

test("web-only release refuses compiled catalog outputs even beside a signed change", async (t) => {
  for (const path of [MODEL_CATALOG_GENERATED_PATH, MODEL_CATALOG_BROWSER_MIRROR_PATH, TELEMETRY_SHARED_MIRROR_PATH]) {
    const value = await catalogCandidateFixture(async (root) => {
      await addSignedVersionFour(root);
      await mkdir(dirname(join(root, path)), { recursive: true });
      await writeFile(join(root, path), "// synthetic compiled output change\n");
      git(root, ["add", path]);
    });
    t.after(() => rm(value.root, { recursive: true, force: true }));
    assert.throws(() => inspectWebReleaseScope({ repositoryRoot: value.root, baseCommit: value.baseCommit }),
      /changed an unsupported path/u, path);
  }
});

test("web-only release refuses a modified, deleted or renamed published record", async (t) => {
  for (const [name, edit] of [
    ["modified", async (root) => {
      await writeRecord(root, 3, "envelope", signedCatalogEnvelope(CATALOG_PAYLOADS[3], GOLDEN_B));
      git(root, ["add", CATALOG_PUBLISHED_DIRECTORY]);
    }],
    ["deleted", async (root) => {
      git(root, ["rm", "--quiet", publishedPath(3, "envelope")]);
    }],
    ["renamed", async (root) => {
      git(root, ["mv", publishedPath(3, "envelope"), publishedPath(4, "envelope")]);
    }],
  ]) {
    const value = await catalogCandidateFixture(edit);
    t.after(() => rm(value.root, { recursive: true, force: true }));
    assert.throws(
      () => inspectWebReleaseScope({ repositoryRoot: value.root, baseCommit: value.baseCommit }),
      /Web-only release may only add published catalog records; it changed config\/catalog\/published\/manifest-000[34]\.envelope\.json\./u,
      name,
    );
  }
  for (const status of ["M", "D", "T", "R100", "C100"]) {
    assert.throws(() => assertCatalogPublicationScope([{ status, path: publishedPath(3, "envelope") }]),
      /may only add published catalog records/u, status);
  }
  assert.throws(() => assertCatalogPublicationScope([
    { status: "R100", from: publishedPath(3, "envelope"), path: "apps/web/public/community.js" },
  ]), /may only add published catalog records/u);
});

test("web-only release refuses an added payload without its envelope and an envelope that does not verify", async (t) => {
  const pending = await catalogCandidateFixture(async (root) => {
    await writeRecord(root, 4, "payload", CATALOG_PAYLOADS[4]);
    git(root, ["add", CATALOG_PUBLISHED_DIRECTORY]);
  });
  t.after(() => rm(pending.root, { recursive: true, force: true }));
  assert.throws(
    () => inspectWebReleaseScope({ repositoryRoot: pending.root, baseCommit: pending.baseCommit }),
    /added config\/catalog\/published\/manifest-0004\.payload\.json without its signed envelope/u,
  );

  const untrusted = await catalogCandidateFixture((root) => addSignedVersionFour(root, GOLDEN_B));
  t.after(() => rm(untrusted.root, { recursive: true, force: true }));
  const scope = inspectWebReleaseScope({ repositoryRoot: untrusted.root, baseCommit: untrusted.baseCommit });
  await assert.rejects(
    verifyWebReleaseCatalogPublicationProof({ repositoryRoot: untrusted.root, scope, catalogTrust: GOLDEN_TRUST }),
    /\(CATALOG_PUBLICATION_ENVELOPE_INVALID at config\/catalog\/published\/manifest-0004\.envelope\.json: CATALOG_KEY_UNTRUSTED\)/u,
  );

  // A published directory that grew an unknown entry fails closed without naming it.
  const unknown = await catalogCandidateFixture(async (root) => {
    await addSignedVersionFour(root);
    await writeFile(join(root, ...CATALOG_PUBLISHED_DIRECTORY.split("/"), "notes.txt"), "not a record\n");
    git(root, ["add", CATALOG_PUBLISHED_DIRECTORY]);
  });
  t.after(() => rm(unknown.root, { recursive: true, force: true }));
  assert.throws(
    () => inspectWebReleaseScope({ repositoryRoot: unknown.root, baseCommit: unknown.baseCommit }),
    /changed an unsupported path: config\/catalog\/published\/notes\.txt/u,
  );
  await assert.rejects(
    verifyWebReleaseCatalogPublicationProof({
      repositoryRoot: unknown.root,
      scope: {
        baseCommit: unknown.baseCommit,
        sourceCommit: unknown.sourceCommit,
        changes: [{ path: publishedPath(4, "envelope"), status: "A" }, { path: publishedPath(4, "payload"), status: "A" }],
      },
      catalogTrust: GOLDEN_TRUST,
    }),
    /^Error: Web-only release candidate has an unsupported published catalog entry\.$/u,
  );
});

test("web-only release refuses a feed candidate that also changes the bundled list, other config or tooling", async (t) => {
  for (const path of [
    "apps/local/catalog-bundled-envelopes.js",
    "config/catalog/README.md",
    "scripts/lib/catalog-published.mjs",
  ]) {
    const value = await catalogCandidateFixture(async (root) => {
      await addSignedVersionFour(root);
      await mkdir(join(root, ...path.split("/").slice(0, -1)), { recursive: true });
      await writeFile(join(root, ...path.split("/")), "// synthetic change\n");
      git(root, ["add", path]);
    });
    t.after(() => rm(value.root, { recursive: true, force: true }));
    assert.throws(
      () => inspectWebReleaseScope({ repositoryRoot: value.root, baseCommit: value.baseCommit }),
      new RegExp(`changed an unsupported path: ${path.replaceAll(".", "\\.")}`, "u"),
      path,
    );
  }
});
