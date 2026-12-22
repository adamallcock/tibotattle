import assert from "node:assert/strict";
import { createHash, createPrivateKey, createPublicKey, sign as signBytes } from "node:crypto";
import { execFileSync } from "node:child_process";
import {
  mkdtemp,
  mkdir,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  createPublicReleaseSourceProvenance,
  PUBLIC_RELEASE_MANIFEST_SCHEMA,
  verifyPublicReleaseSourceProvenance,
} from "../../../scripts/public-release-provenance.js";
import {
  CATALOG_ANCHORED_PAYLOAD_DIGESTS,
  CATALOG_PUBLISHED_DIRECTORY,
  catalogFeedFiles,
  catalogFeedManifestBlock,
  catalogPublishedFileName,
  createCatalogPromotionReceipt,
  readPublishedCatalog,
  verifyPublishedCatalog,
} from "../../../scripts/lib/catalog-published.mjs";
import {
  CATALOG_ENVELOPE_FORMAT,
  catalogSignedMessage,
  encodeBase64Url,
} from "../../../packages/telemetry-contract/src/catalog-manifest.js";
import { NODE_CATALOG_CRYPTO } from "../../../src/platform/catalog-manifest-crypto.js";
import { CATALOG_RELEASE_PAYLOADS } from "../../../test/helpers/catalog-release-fixtures.js";
import {
  stageProductionAssets,
  verifyPinnedPublicReleaseManifestSource,
} from "./stage-production-assets.mjs";

function git(root, arguments_) {
  return execFileSync("/usr/bin/git", ["-C", root, ...arguments_], {
    encoding: "utf8",
  });
}

async function fixture() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "usage-monitor-worker-assets-")));
  const source = join(root, ".release-build", "public-release-site");
  const publicSource = join(root, "apps", "web", "public");
  await mkdir(source, { recursive: true });
  await mkdir(publicSource, { recursive: true });
  await writeFile(join(root, ".gitignore"), ".release-build/\n");
  const publicSourceFiles = {
    "community.html": '<!doctype html><script type="module" src="./community.js"></script>\n',
    "community.js": 'import "./model-performance.js";\nconsole.log("community source");\n',
    "model-performance.js": 'import { performanceCalendarDay } from "./performance-calendar.js";\nexport const modelPerformance = performanceCalendarDay;\n',
    "performance-calendar.js": 'export const performanceCalendarDay = () => "2026-10-25";\n',
  };
  for (const [path, contents] of Object.entries(publicSourceFiles)) {
    await writeFile(join(publicSource, path), contents);
  }
  const generatedFiles = {
    "404.html": "<!doctype html><title>public fallback</title>\n",
    "apple.svg": "<svg></svg>\n",
    "community-data.js": "export const communityData = true;\n",
    "community-refresh.js": "export const communityRefresh = true;\n",
    "model-visuals.js": "export const modelVisuals = true;\n",
    "community-view.js": "export const communityView = true;\n",
    "community.html": '<!doctype html><script type="module" src="./community.js"></script>\n',
    "community.js": 'import "./install-cta.js";\nimport "./model-performance.js";\nconsole.log("community");\n',
    "dashboard-ui.js": "export const dashboardUi = true;\n",
    "docs.html": "<!doctype html><title>public docs</title>\n",
    "github.svg": "<svg></svg>\n",
    "i18n.generated.js": "export const messages = {};\n",
    "index.html": '<!doctype html><script type="module" src="./community.js"></script>\n',
    "install-cta.js": "export const installCta = true;\n",
    "last-known-good.js": "export const retainedPublicCache = true;\n",
    "localization.js": "export const localization = true;\n",
    "model-catalog.generated.js": "export const REVIEWED_MODEL_CATALOG = [];\n",
    "privacy.html": "<!doctype html><title>public privacy</title>\n",
    "robots.txt": "User-agent: *\nAllow: /\nSitemap: https://usagemonitor.app/sitemap.xml\n",
    "sitemap.xml": [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
      "  <url><loc>https://usagemonitor.app/</loc></url>",
      "</urlset>",
      "",
    ].join("\n"),
    "social-preview.png": "reviewed social preview\n",
    "styles.css": "body { color: green; }\n",
    "tibotattle-icon.png": Buffer.from("reviewed public brand asset\n"),
    "allowance-tank-renderer.js": "export const allowanceTankRenderer = true;\n",
    "allowance-tanks.js": "export const allowanceTanks = true;\n",
    "cache-reuse-matrix.css": ".cache-reuse-matrix { color: green; }\n",
    "cache-reuse-matrix.js": "export const cacheReuseMatrix = true;\n",
    "codex-color.svg": "<svg></svg>\n",
    "feature-allowance.jpg": Buffer.from("reviewed feature poster\n"),
    "feature-allowance.mp4": Buffer.from("reviewed feature recording\n"),
    "feature-insights.js": "export const featureInsights = true;\n",
    "feature-tour.css": ".feature-tour { color: green; }\n",
    "feature-tour.js": "export const featureTour = true;\n",
    "feature-value.png": Buffer.from("reviewed feature still\n"),
    "feature-week.js": "export const featureWeek = true;\n",
    "model-performance.css": ".performance-card { color: green; }\n",
    "model-performance.js": publicSourceFiles["model-performance.js"],
    "performance-calendar.js": publicSourceFiles["performance-calendar.js"],
    "trends-horizon.js": "export const trendsHorizon = true;\n",
    "ui-format.js": "export const uiFormat = true;\n",
    "x.svg": "<svg></svg>\n",
  };
  const manifest = {
    schemaVersion: PUBLIC_RELEASE_MANIFEST_SCHEMA,
    files: [],
  };
  for (const [path, contents] of Object.entries(generatedFiles)) {
    await writeFile(join(source, path), contents);
    const bytes = Buffer.from(contents);
    manifest.files.push({
      path,
      bytes: bytes.length,
      sha256: createHash("sha256").update(bytes).digest("hex"),
    });
  }
  git(root, ["init", "--quiet"]);
  git(root, ["config", "user.email", "test@example.invalid"]);
  git(root, ["config", "user.name", "Worker asset test"]);
  git(root, ["add", ".gitignore", "apps"]);
  git(root, ["commit", "--quiet", "-m", "fixture"]);
  manifest.source = await createPublicReleaseSourceProvenance({
    repositoryRoot: root,
    sourceRoot: publicSource,
    sourceFiles: Object.keys(publicSourceFiles).map((path) => join(publicSource, path)),
  });
  await writeFile(
    join(source, "release-site-manifest.json"),
    `${JSON.stringify(manifest, null, 2)}\n`,
  );
  return {
    root,
    source,
    publicSource,
    destination: join(root, ".release-build", "worker-assets"),
    generatedFiles,
    sourceCommit: git(root, ["rev-parse", "HEAD"]).trim(),
  };
}

async function updateManifestRow(source, path) {
  const manifestPath = join(source, "release-site-manifest.json");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  const contents = await readFile(join(source, path));
  const row = manifest.files.find((entry) => entry.path === path);
  row.bytes = contents.length;
  row.sha256 = createHash("sha256").update(contents).digest("hex");
  await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
}

test("stages the reviewed performance calendar import while refusing unreviewed assets and local-only imports", async (t) => {
  const value = await fixture();
  t.after(() => rm(value.root, { recursive: true, force: true }));
  const stage = () => stageProductionAssets({
    repositoryRoot: value.root,
    sourceDirectory: value.source,
    destinationDirectory: value.destination,
  });
  await stage();
  for (const path of ["model-performance.js", "performance-calendar.js"]) {
    assert.deepEqual(await readFile(join(value.destination, path)), await readFile(join(value.publicSource, path)),
      `${path} stages the exact committed source bytes`);
  }
  assert.match(await readFile(join(value.destination, "model-performance.js"), "utf8"),
    /import \{ performanceCalendarDay \} from "\.\/performance-calendar\.js";/u);

  const manifestPath = join(value.source, "release-site-manifest.json");
  const originalManifest = await readFile(manifestPath, "utf8");
  const manifest = JSON.parse(originalManifest);
  const unreviewed = "performance-calendar-extra.js";
  const bytes = Buffer.from("export const unreviewed = true;\n");
  await writeFile(join(value.source, unreviewed), bytes);
  manifest.files.push({ path: unreviewed, bytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") });
  await writeFile(manifestPath, JSON.stringify(manifest));
  await assert.rejects(stage(), /unsafe or unsupported file entry/u);
  await rm(join(value.source, unreviewed));
  await writeFile(manifestPath, originalManifest);

  await writeFile(join(value.source, "performance-calendar.js"), 'import "./data-client.js";\n');
  await updateManifestRow(value.source, "performance-calendar.js");
  await assert.rejects(stage(), /local-only route or control/u);
});

test("stages only verified generated public assets and maps the community entry to the site index", async (t) => {
  const value = await fixture();
  t.after(() => rm(value.root, { recursive: true, force: true }));

  await writeFile(join(value.source, "admin.js"), "must not deploy\n");
  await assert.rejects(
    stageProductionAssets({
      repositoryRoot: value.root,
      sourceDirectory: value.source,
      destinationDirectory: value.destination,
    }),
    /local-only asset/u,
  );
  await rm(join(value.source, "admin.js"));

  await writeFile(join(value.source, "data-client.js"), "local client surface\n");
  await assert.rejects(
    stageProductionAssets({
      repositoryRoot: value.root,
      sourceDirectory: value.source,
      destinationDirectory: value.destination,
    }),
    /local-only asset/u,
  );
  await rm(join(value.source, "data-client.js"));

  const manifestPath = join(value.source, "release-site-manifest.json");
  const originalManifest = await readFile(manifestPath, "utf8");
  const missingSitemapManifest = JSON.parse(originalManifest);
  missingSitemapManifest.files = missingSitemapManifest.files.filter((entry) =>
    entry.path !== "sitemap.xml");
  await writeFile(
    manifestPath,
    `${JSON.stringify(missingSitemapManifest, null, 2)}\n`,
  );
  await rm(join(value.source, "sitemap.xml"));
  await assert.rejects(
    stageProductionAssets({
      repositoryRoot: value.root,
      sourceDirectory: value.source,
      destinationDirectory: value.destination,
    }),
    /must contain sitemap\.xml/u,
  );
  await writeFile(manifestPath, originalManifest);
  await writeFile(
    join(value.source, "sitemap.xml"),
    value.generatedFiles["sitemap.xml"],
  );

  const indexPath = join(value.source, "index.html");
  const originalIndex = await readFile(indexPath, "utf8");
  await writeFile(indexPath, `${originalIndex}\n${[
    "/app.js",
    "/data-client.js",
    "/navigation.js",
    "/admin/",
    "/app-open/",
    "/sign-in/",
    "/contribution/",
    'id="contribution-submit"',
  ].join("\n")}\n`);
  await updateManifestRow(value.source, "index.html");
  await assert.rejects(
    stageProductionAssets({
      repositoryRoot: value.root,
      sourceDirectory: value.source,
      destinationDirectory: value.destination,
    }),
    /local-only route or control/u,
  );
  await writeFile(indexPath, originalIndex);
  await updateManifestRow(value.source, "index.html");

  await writeFile(join(value.root, "working-change.txt"), "must block staging\n");
  await assert.rejects(
    stageProductionAssets({
      repositoryRoot: value.root,
      sourceDirectory: value.source,
      destinationDirectory: value.destination,
    }),
    /clean, committed release tree/u,
  );
  await rm(join(value.root, "working-change.txt"));

  const result = await stageProductionAssets({
    repositoryRoot: value.root,
    sourceDirectory: value.source,
    destinationDirectory: value.destination,
  });
  assert.equal(result.files, Object.keys(value.generatedFiles).length + 1);
  assert.equal(
    await readFile(join(value.destination, "community-refresh.js"), "utf8"),
    value.generatedFiles["community-refresh.js"],
  );
  assert.equal(
    await readFile(join(value.destination, "index.html"), "utf8"),
    value.generatedFiles["index.html"],
  );
  assert.equal(
    await readFile(join(value.destination, "release-site-manifest.json"), "utf8"),
    await readFile(join(value.source, "release-site-manifest.json"), "utf8"),
  );
  assert.deepEqual(
    await readFile(join(value.destination, "tibotattle-icon.png")),
    value.generatedFiles["tibotattle-icon.png"],
  );
  for (const media of ["feature-allowance.mp4", "feature-allowance.jpg", "feature-value.png"]) {
    assert.deepEqual(
      await readFile(join(value.destination, media)),
      value.generatedFiles[media],
      media,
    );
  }
  for (const publicRoute of [
    "404.html",
    "community.html",
    "docs.html",
    "index.html",
    "privacy.html",
  ]) {
    assert.equal(
      await readFile(join(value.destination, publicRoute), "utf8"),
      value.generatedFiles[publicRoute],
      publicRoute,
    );
  }
  for (const withheld of [
    "admin.js",
    "app.js",
    "data-client.js",
    "navigation.js",
    "telemetry-shared.generated.js",
  ]) {
    await assert.rejects(
      readFile(join(value.destination, withheld), "utf8"),
      { code: "ENOENT" },
      withheld,
    );
  }

  await writeFile(
    join(value.publicSource, "community.js"),
    "console.log('changed after site preparation');\n",
  );
  git(value.root, ["add", "apps/web/public/community.js"]);
  git(value.root, ["commit", "--quiet", "-m", "changed candidate source"]);
  await assert.rejects(
    stageProductionAssets({
      repositoryRoot: value.root,
      sourceDirectory: value.source,
      destinationDirectory: value.destination,
    }),
    /does not match the source snapshot/u,
  );

  const manifestSha256 = createHash("sha256")
    .update(await readFile(join(value.source, "release-site-manifest.json")))
    .digest("hex");
  const retained = await stageProductionAssets({
    repositoryRoot: value.root,
    sourceDirectory: value.source,
    destinationDirectory: value.destination,
    retainedPublicSourceCommit: value.sourceCommit,
    expectedLiveManifestSha256: manifestSha256,
  });
  assert.equal(retained.sourceCommit, git(value.root, ["rev-parse", "HEAD"]).trim());
  assert.equal(retained.publicSourceCommit, value.sourceCommit);
  assert.equal(retained.manifestSha256, manifestSha256);

  await assert.rejects(
    stageProductionAssets({
      repositoryRoot: value.root,
      sourceDirectory: value.source,
      destinationDirectory: value.destination,
      retainedPublicSourceCommit: value.sourceCommit,
      expectedLiveManifestSha256: "0".repeat(64),
    }),
    /does not match the expected live manifest/u,
  );
  await assert.rejects(
    stageProductionAssets({
      repositoryRoot: value.root,
      sourceDirectory: value.source,
      destinationDirectory: value.destination,
      retainedPublicSourceCommit: value.sourceCommit.slice(0, 7),
      expectedLiveManifestSha256: manifestSha256,
    }),
    /40-character lowercase Git commit/u,
  );
  await assert.rejects(
    stageProductionAssets({
      repositoryRoot: value.root,
      sourceDirectory: value.source,
      destinationDirectory: value.destination,
      retainedPublicSourceCommit: value.sourceCommit,
    }),
    /must be supplied together/u,
  );

  await rm(join(value.publicSource, "community.js"));
  await symlink("community.html", join(value.publicSource, "community.js"));
  git(value.root, ["add", "-A", "apps/web/public/community.js"]);
  git(value.root, ["commit", "--quiet", "-m", "symlink source candidate"]);
  const symlinkCommit = git(value.root, ["rev-parse", "HEAD"]).trim();
  await assert.rejects(
    stageProductionAssets({
      repositoryRoot: value.root,
      sourceDirectory: value.source,
      destinationDirectory: value.destination,
      retainedPublicSourceCommit: symlinkCommit,
      expectedLiveManifestSha256: manifestSha256,
    }),
    /not a regular file/u,
  );
});

test("staging refuses a missing shared admin dependency and never publishes the private telemetry mirror", async (t) => {
  const value = await fixture();
  t.after(() => rm(value.root, { recursive: true, force: true }));
  const manifestPath = join(value.source, "release-site-manifest.json");
  const originalManifest = await readFile(manifestPath, "utf8");
  const stage = () => stageProductionAssets({
    repositoryRoot: value.root,
    sourceDirectory: value.source,
    destinationDirectory: value.destination,
  });
  for (const path of [
    "styles.css", "ui-format.js", "localization.js", "i18n.generated.js",
    "community-data.js", "community-view.js", "model-visuals.js", "model-catalog.generated.js",
  ]) {
    const manifest = JSON.parse(originalManifest);
    manifest.files = manifest.files.filter((entry) => entry.path !== path);
    await writeFile(manifestPath, JSON.stringify(manifest));
    await rm(join(value.source, path));
    await assert.rejects(stage(), /missing a shared admin dependency/u);
    await writeFile(join(value.source, path), value.generatedFiles[path]);
  }
  await writeFile(manifestPath, originalManifest);
  await writeFile(join(value.source, "telemetry-shared.generated.js"), "export const privateModule = true;");
  await assert.rejects(stage(), /local-only asset: telemetry-shared\.generated\.js/u);
  await rm(join(value.source, "telemetry-shared.generated.js"));
  await writeFile(join(value.source, "community.js"), 'import "./telemetry-shared.generated.js";');
  await updateManifestRow(value.source, "community.js");
  await assert.rejects(stage(), /local-only route or control/u);
});

test("a candidate site stages only as exactly its manifest, built from the commit it is pinned to", async (t) => {
  // production:deploy --candidate-public-manifest-sha256 stages with the
  // candidate as the expected manifest, pinned to the deploy source (forward)
  // or to the released commit named by a rollback receipt.
  const value = await fixture();
  t.after(() => rm(value.root, { recursive: true, force: true }));
  const released = value.sourceCommit;
  const releasedManifest = createHash("sha256")
    .update(await readFile(join(value.source, "release-site-manifest.json")))
    .digest("hex");
  await writeFile(join(value.publicSource, "community.js"), "console.log('next release');\n");
  git(value.root, ["add", "apps/web/public/community.js"]);
  git(value.root, ["commit", "--quiet", "-m", "next release"]);
  const head = git(value.root, ["rev-parse", "HEAD"]).trim();
  const stage = (pins) => stageProductionAssets({
    repositoryRoot: value.root,
    sourceDirectory: value.source,
    destinationDirectory: value.destination,
    expectedSourceCommit: head,
    ...pins,
  });

  // The released site restored for a rollback stages against its own commit.
  const rollback = await stage({ retainedPublicSourceCommit: released, expectedLiveManifestSha256: releasedManifest });
  assert.equal(rollback.sourceCommit, head);
  assert.equal(rollback.publicSourceCommit, released);
  assert.equal(rollback.manifestSha256, releasedManifest);
  // The same bytes are not a forward candidate of HEAD: they were built from another commit.
  await assert.rejects(stage({ retainedPublicSourceCommit: head, expectedLiveManifestSha256: releasedManifest }),
    /does not match the source snapshot/u);
  // A candidate manifest the staged site does not produce.
  await assert.rejects(stage({ retainedPublicSourceCommit: released, expectedLiveManifestSha256: "0".repeat(64) }),
    /does not match the expected live manifest/u);
});

test("a served manifest proves only the commit whose public source produced it", async (t) => {
  // production:deploy proves the replaced site's source this way, on the live
  // manifest bytes it has just matched to --replaced-live-manifest-sha256.
  const value = await fixture();
  t.after(() => rm(value.root, { recursive: true, force: true }));
  const released = value.sourceCommit;
  const manifestBytes = await readFile(join(value.source, "release-site-manifest.json"));
  const verify = (sourceCommit, bytes = manifestBytes) => verifyPinnedPublicReleaseManifestSource({
    repositoryRoot: value.root,
    sourceCommit,
    manifestBytes: bytes,
  });
  assert.deepEqual(await verify(released), { publicSourceCommit: released });
  // A later commit that left the public source alone has the same closure.
  await writeFile(join(value.root, "unrelated.txt"), "not public source\n");
  git(value.root, ["add", "unrelated.txt"]);
  git(value.root, ["commit", "--quiet", "-m", "unrelated"]);
  const unrelated = git(value.root, ["rev-parse", "HEAD"]).trim();
  assert.deepEqual(await verify(unrelated), { publicSourceCommit: unrelated });
  // A later commit that changed the public source did not produce these bytes.
  await writeFile(join(value.publicSource, "community.js"), "console.log('next release');\n");
  git(value.root, ["add", "apps/web/public/community.js"]);
  git(value.root, ["commit", "--quiet", "-m", "next release"]);
  const head = git(value.root, ["rev-parse", "HEAD"]).trim();
  await assert.rejects(verify(head), /does not match the source snapshot/u);
  // A nonexistent or malformed commit, and bytes that are not a release manifest.
  await assert.rejects(verify("f".repeat(40)), /cannot be resolved/u);
  await assert.rejects(verify("short"), /40-character/u);
  await assert.rejects(verify(released, Buffer.from("not json")), /not valid JSON/u);
  await assert.rejects(verify(released, Buffer.from('{"schemaVersion":"other"}')), /unsupported shape/u);
  await assert.rejects(verify(released, Buffer.alloc(0)), /unavailable/u);
  await assert.rejects(verify(released, "{}"), /unavailable/u);
});

// ---------------------------------------------------------------------------
// The static catalog feed (K-MANIFEST KC-5b). Payloads 1 and 2 are the
// committed published records; version 3 is synthetic (manifest 2 with only
// its release fields moved on). Every signature is made here with the golden
// test keys, re-derived from their public seed labels and never written to a
// file; trust in them is injected through `catalogTrust` only, and the
// production pins refuse them.
// ---------------------------------------------------------------------------

const PAYLOAD_1 = CATALOG_RELEASE_PAYLOADS[1];
const PAYLOAD_2 = CATALOG_RELEASE_PAYLOADS[2];
const PAYLOAD_3 = CATALOG_RELEASE_PAYLOADS[3];
const PAYLOAD_4 = CATALOG_RELEASE_PAYLOADS[4];
const PAYLOADS = Object.freeze({ 1: PAYLOAD_1, 2: PAYLOAD_2, 3: PAYLOAD_3, 4: PAYLOAD_4 });
const PKCS8_ED25519_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");

function derivedTestKey(label, keyId) {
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

const GOLDEN = derivedTestKey("tibotattle-catalog-golden-test-key-v1", "catalog-test-golden-a");
const GOLDEN_B = derivedTestKey("tibotattle-catalog-golden-test-key-b-v1", "catalog-test-golden-b");
const GOLDEN_TRUST = Object.freeze({
  trustedKeys: Object.freeze([GOLDEN.trust]),
  anchors: CATALOG_ANCHORED_PAYLOAD_DIGESTS,
});
const BOTH_GOLDEN_TRUST = Object.freeze({
  trustedKeys: Object.freeze([GOLDEN.trust, GOLDEN_B.trust]),
  anchors: CATALOG_ANCHORED_PAYLOAD_DIGESTS,
});

function signedEnvelope(payloadText, key = GOLDEN) {
  const bytes = Buffer.from(payloadText, "utf8");
  return JSON.stringify({
    format: CATALOG_ENVELOPE_FORMAT,
    keyId: key.keyId,
    payload: encodeBase64Url(bytes),
    signature: encodeBase64Url(signBytes(null, catalogSignedMessage(bytes), key.privateKey)),
  });
}

function fileRow(path, contents) {
  const bytes = Buffer.from(contents);
  return { path, bytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") };
}

async function readManifest(value) {
  return JSON.parse(await readFile(join(value.source, "release-site-manifest.json"), "utf8"));
}

async function writeManifest(value, manifest) {
  await writeFile(join(value.source, "release-site-manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
}

/** Serve one generated-site file and record it in the release manifest. */
async function serveSiteFile(value, path, contents) {
  await mkdir(join(value.source, ...path.split("/").slice(0, -1)), { recursive: true });
  await writeFile(join(value.source, ...path.split("/")), contents);
  const manifest = await readManifest(value);
  manifest.files = manifest.files.filter((row) => row.path !== path);
  manifest.files.push(fileRow(path, contents));
  await writeManifest(value, manifest);
}

/**
 * Commit published records (payloads 1-3, envelopes 1-`signed`) to the
 * fixture repository and serve the feed exactly as the release-site builder
 * derives it: the library's verified feed files, the provenance of the served
 * envelopes under `config/catalog/published`, and its `catalogFeed` block.
 */
async function catalogFeedFixture({ signed = 4, promoted = signed } = {}) {
  const value = await fixture();
  const publishedDirectory = join(value.root, ...CATALOG_PUBLISHED_DIRECTORY.split("/"));
  await mkdir(publishedDirectory, { recursive: true });
  for (const version of [1, 2, 3, 4]) {
    await writeFile(join(publishedDirectory, catalogPublishedFileName(version, "payload")), PAYLOADS[version]);
    if (version >= 3 && version <= signed) {
      await writeFile(join(publishedDirectory, catalogPublishedFileName(version, "envelope")),
        signedEnvelope(PAYLOADS[version]));
    }
  }
  git(value.root, ["add", "config"]);
  git(value.root, ["commit", "--quiet", "-m", "published catalog records"]);
  if (promoted >= 4) {
    const staged = await verifyPublishedCatalog(await readPublishedCatalog({ directory: publishedDirectory }),
      { catalogTrust: GOLDEN_TRUST });
    await writeFile(join(publishedDirectory, catalogPublishedFileName(promoted, "promotion")),
      createCatalogPromotionReceipt(staged, promoted));
    git(value.root, ["add", "config"]);
    git(value.root, ["commit", "--quiet", "-m", "promote signed version"]);
  }
  const verified = await verifyPublishedCatalog(
    await readPublishedCatalog({ directory: publishedDirectory }),
    { catalogTrust: GOLDEN_TRUST, publishedOnly: true },
  );
  const feed = catalogFeedFiles(verified);
  const provenance = await createPublicReleaseSourceProvenance({
    repositoryRoot: value.root,
    sourceRoot: publishedDirectory,
    sourceFiles: [...new Set([...feed, ...verified.promotions].map(({ sourcePath }) => join(publishedDirectory, sourcePath)))],
  });
  const block = JSON.parse(JSON.stringify(catalogFeedManifestBlock(verified, provenance)));
  for (const file of feed) await serveSiteFile(value, file.path, file.text);
  const manifest = await readManifest(value);
  manifest.catalogFeed = block;
  await writeManifest(value, manifest);
  return {
    ...value,
    block,
    feed,
    publishedDirectory,
    catalogCommit: git(value.root, ["rev-parse", "HEAD"]).trim(),
  };
}

function stageOptions(value, overrides = {}) {
  return {
    repositoryRoot: value.root,
    sourceDirectory: value.source,
    destinationDirectory: value.destination,
    catalogTrust: GOLDEN_TRUST,
    ...overrides,
  };
}

/** Replace one served feed file and keep its manifest and block rows equal to the new bytes. */
async function replaceFeedFile(value, path, contents, { version = null, keyId = null } = {}) {
  await serveSiteFile(value, path, contents);
  const manifest = await readManifest(value);
  const row = manifest.catalogFeed.files.find((entry) => entry.path === path);
  Object.assign(row, fileRow(path, contents));
  if (version !== null) row.version = version;
  if (keyId !== null) row.keyId = keyId;
  await writeManifest(value, manifest);
}

test("stages a verified catalog feed with its source provenance and returns the block", async (t) => {
  const value = await catalogFeedFixture();
  t.after(() => rm(value.root, { recursive: true, force: true }));
  assert.deepEqual(value.feed.map(({ path }) => path),
    ["catalog/v1/manifest-3.json", "catalog/v1/manifest-4.json", "catalog/v1/latest.json"]);
  assert.deepEqual(value.block.source.files.map(({ path }) => path),
    ["manifest-0003.envelope.json", "manifest-0004.envelope.json", "manifest-0004.promotion.json"]);

  const result = await stageProductionAssets(stageOptions(value));
  assert.deepEqual(result.catalogFeed, value.block);
  assert.equal(result.files, Object.keys(value.generatedFiles).length + value.feed.length + 1);
  for (const file of value.feed) {
    assert.equal(await readFile(join(value.destination, ...file.path.split("/")), "utf8"), file.text, file.path);
  }
  await assert.rejects(readFile(join(value.destination, "catalog", "v1", "manifest-1.json")), { code: "ENOENT" });

  const manifestSha256 = createHash("sha256")
    .update(await readFile(join(value.source, "release-site-manifest.json")))
    .digest("hex");
  const retained = await stageProductionAssets(stageOptions(value, {
    retainedPublicSourceCommit: value.catalogCommit,
    expectedLiveManifestSha256: manifestSha256,
  }));
  assert.deepEqual(retained.catalogFeed, value.block);

  // The production pins never trust the golden test key.
  await assert.rejects(
    stageProductionAssets(stageOptions(value, { catalogTrust: undefined })),
    /catalog feed is invalid: row 0 does not verify \(CATALOG_KEY_UNTRUSTED\)/u,
  );
});

test("a site without a feed stages unchanged and reports no feed", async (t) => {
  const value = await fixture();
  t.after(() => rm(value.root, { recursive: true, force: true }));
  const result = await stageProductionAssets({
    repositoryRoot: value.root,
    sourceDirectory: value.source,
    destinationDirectory: value.destination,
  });
  assert.equal(result.catalogFeed, null);
  assert.equal(result.files, Object.keys(value.generatedFiles).length + 1);
});

test("a staged signed version is immutable but cannot become latest without a proven promotion", async (t) => {
  const value = await catalogFeedFixture({ promoted: 3 });
  t.after(() => rm(value.root, { recursive: true, force: true }));
  assert.equal(value.block.latestVersion, 3);
  assert.deepEqual(value.feed.map(({ version }) => version), [3, 4, 3]);
  await stageProductionAssets(stageOptions(value));
  await replaceFeedFile(value, "catalog/v1/latest.json", signedEnvelope(PAYLOAD_4), { version: 4 });
  const manifest = await readManifest(value);
  manifest.catalogFeed.latestVersion = 4;
  const latest = manifest.catalogFeed.files.at(-1);
  for (const key of ["sourcePath", "digest", "keyId"]) latest[key] = manifest.catalogFeed.files[1][key];
  await writeManifest(value, manifest);
  await assert.rejects(stageProductionAssets(stageOptions(value)), /latest does not match the proven promotion history/u);
});

test("a promotion receipt with valid Git provenance must match the signed history", async (t) => {
  const value = await catalogFeedFixture();
  t.after(() => rm(value.root, { recursive: true, force: true }));
  await writeFile(join(value.publishedDirectory, catalogPublishedFileName(4, "promotion")), "{}");
  git(value.root, ["add", "config"]);
  git(value.root, ["commit", "--quiet", "-m", "corrupt promotion receipt"]);
  const manifest = await readManifest(value);
  manifest.catalogFeed.source = await createPublicReleaseSourceProvenance({
    repositoryRoot: value.root,
    sourceRoot: value.publishedDirectory,
    sourceFiles: [catalogPublishedFileName(3, "envelope"), catalogPublishedFileName(4, "envelope"),
      catalogPublishedFileName(4, "promotion")].map((path) => join(value.publishedDirectory, path)),
  });
  await writeManifest(value, manifest);
  await assert.rejects(stageProductionAssets(stageOptions(value)), /published promotion history does not verify/u);
});

test("catalog paths outside the feed grammar or the block are refused", async (t) => {
  const value = await catalogFeedFixture();
  t.after(() => rm(value.root, { recursive: true, force: true }));
  const originalManifest = await readManifest(value);
  const envelope = value.feed[0].text;
  for (const path of [
    "catalog/v1/manifest-0.json",
    "catalog/v1/manifest-02.json",
    "catalog/v1/manifest-3.json.bak",
    "catalog/v1/nested/manifest-3.json",
    "catalog/v2/latest.json",
    "catalog/v1/index.json",
    "catalog/latest.json",
  ]) {
    await serveSiteFile(value, path, envelope);
    await assert.rejects(stageProductionAssets(stageOptions(value)),
      /unsafe or unsupported file entry/u, path);
    await rm(join(value.source, ...path.split("/")));
    await writeManifest(value, originalManifest);
  }

  // Version 1 is never served, even as a well-formed feed path.
  await serveSiteFile(value, "catalog/v1/manifest-1.json", signedEnvelope(PAYLOAD_1));
  await assert.rejects(stageProductionAssets(stageOptions(value)),
    /unsupported block shape/u);
  const manifest = await readManifest(value);
  manifest.catalogFeed.files.unshift({
    ...fileRow("catalog/v1/manifest-1.json", signedEnvelope(PAYLOAD_1)),
    version: 1,
    sourcePath: "manifest-0001.envelope.json",
    digest: NODE_CATALOG_CRYPTO.digest(PAYLOAD_1),
    keyId: GOLDEN.keyId,
  });
  await writeManifest(value, manifest);
  await assert.rejects(stageProductionAssets(stageOptions(value)),
    /row 0/u);
});

test("a tampered envelope, a latest mismatch, a version gap and a missing block or file are refused", async (t) => {
  const value = await catalogFeedFixture();
  t.after(() => rm(value.root, { recursive: true, force: true }));
  const original = await readManifest(value);
  const texts = new Map(value.feed.map((file) => [file.path, file.text]));
  const restore = async () => {
    for (const [path, text] of texts) await serveSiteFile(value, path, text);
    await writeManifest(value, original);
  };

  // A changed payload character under the original signature.
  const parsed = JSON.parse(texts.get("catalog/v1/manifest-4.json"));
  const at = parsed.payload.indexOf("A", 200);
  const tampered = JSON.stringify({ ...parsed, payload: `${parsed.payload.slice(0, at)}B${parsed.payload.slice(at + 1)}` });
  await replaceFeedFile(value, "catalog/v1/manifest-4.json", tampered);
  await assert.rejects(stageProductionAssets(stageOptions(value)), /row 1 does not verify \(CATALOG_SIGNATURE_INVALID\)/u);
  await restore();

  // latest.json holding an older signed version, then another signed copy of the latest version.
  await replaceFeedFile(value, "catalog/v1/latest.json", texts.get("catalog/v1/manifest-3.json"));
  await assert.rejects(stageProductionAssets(stageOptions(value)), /row 2 does not carry its signed version/u);
  await restore();
  await replaceFeedFile(value, "catalog/v1/latest.json", signedEnvelope(PAYLOAD_4, GOLDEN_B), { keyId: GOLDEN_B.keyId });
  await assert.rejects(stageProductionAssets(stageOptions(value, { catalogTrust: BOTH_GOLDEN_TRUST })),
    /latest\.json is not the latest manifest/u);
  await restore();

  // A version gap: manifest-2 dropped from the block and the site.
  {
    const manifest = await readManifest(value);
    manifest.catalogFeed.files = manifest.catalogFeed.files.filter((row) => row.version !== 2);
    manifest.files = manifest.files.filter((row) => row.path !== "catalog/v1/manifest-3.json");
    await writeManifest(value, manifest);
    await rm(join(value.source, "catalog", "v1", "manifest-3.json"));
    await assert.rejects(stageProductionAssets(stageOptions(value)),
      /unsupported block shape/u);
    await restore();
  }

  // Feed files without a block, and a block whose file is missing or differs.
  {
    const manifest = await readManifest(value);
    delete manifest.catalogFeed;
    await writeManifest(value, manifest);
    await assert.rejects(stageProductionAssets(stageOptions(value)),
      /catalog files without a catalogFeed block/u);
    await restore();
  }
  {
    const manifest = await readManifest(value);
    manifest.files = manifest.files.filter((row) => row.path !== "catalog/v1/manifest-4.json");
    await writeManifest(value, manifest);
    await rm(join(value.source, "catalog", "v1", "manifest-4.json"));
    await assert.rejects(stageProductionAssets(stageOptions(value)),
      /unsupported block shape/u);
    await restore();
  }
  {
    const manifest = await readManifest(value);
    manifest.catalogFeed.files[0].sha256 = "0".repeat(64);
    await writeManifest(value, manifest);
    await assert.rejects(stageProductionAssets(stageOptions(value)), /catalog feed is invalid: row 0\./u);
    await restore();
  }
  for (const mutate of [
    (block) => { block.latestVersion = 1; },
    (block) => { block.latestVersion = Number.MAX_SAFE_INTEGER; },
    (block) => { block.channel = "staging"; },
    (block) => { block.schemaVersion = "usage-monitor-release-site-catalog-feed-v2"; },
    (block) => { block.extra = true; },
  ]) {
    const manifest = await readManifest(value);
    mutate(manifest.catalogFeed);
    await writeManifest(value, manifest);
    await assert.rejects(stageProductionAssets(stageOptions(value)), /unsupported block shape/u);
    await restore();
  }
  await stageProductionAssets(stageOptions(value));
});

test("a separately signed baseline cannot replace the catalog anchor", async (t) => {
  const value = await catalogFeedFixture();
  t.after(() => rm(value.root, { recursive: true, force: true }));
  const fork = JSON.parse(PAYLOAD_3);
  fork.models[0].label = "Synthetic label";
  const payload = JSON.stringify(fork);
  await replaceFeedFile(value, "catalog/v1/manifest-3.json", signedEnvelope(payload));
  const manifest = await readManifest(value);
  manifest.catalogFeed.files[0].digest = NODE_CATALOG_CRYPTO.digest(payload);
  await writeManifest(value, manifest);
  await assert.rejects(stageProductionAssets(stageOptions(value)), /does not match the catalog anchor/u);
});

test("a separately signed fork cannot replace a successor in the staged feed", async (t) => {
  const value = await catalogFeedFixture();
  t.after(() => rm(value.root, { recursive: true, force: true }));
  const fork = JSON.stringify({ ...JSON.parse(PAYLOAD_4), previousDigest: "0".repeat(64) });
  await replaceFeedFile(value, "catalog/v1/manifest-4.json", signedEnvelope(fork));
  const manifest = await readManifest(value);
  manifest.catalogFeed.files[1].digest = NODE_CATALOG_CRYPTO.digest(fork);
  await writeManifest(value, manifest);
  await assert.rejects(stageProductionAssets(stageOptions(value)), /row 1 breaks the signed chain/u);
});

test("the feed's source provenance is proven at the public source commit, pinned or checked out", async (t) => {
  const value = await catalogFeedFixture();
  t.after(() => rm(value.root, { recursive: true, force: true }));
  const original = await readManifest(value);
  const manifestSha256 = async () => createHash("sha256")
    .update(await readFile(join(value.source, "release-site-manifest.json")))
    .digest("hex");
  // Captured while the working tree still holds the records of the pinned commit.
  const withVersionOne = await createPublicReleaseSourceProvenance({
    repositoryRoot: value.root,
    sourceRoot: value.publishedDirectory,
    sourceFiles: [
      join(value.publishedDirectory, catalogPublishedFileName(1, "payload")),
      ...[3, 4].map((version) =>
        join(value.publishedDirectory, catalogPublishedFileName(version, "envelope"))),
      join(value.publishedDirectory, catalogPublishedFileName(4, "promotion")),
    ],
  });

  // A committed record that no longer matches the served bytes.
  await writeFile(join(value.publishedDirectory, "manifest-0003.envelope.json"),
    signedEnvelope(PAYLOAD_3, GOLDEN_B));
  git(value.root, ["add", "config"]);
  git(value.root, ["commit", "--quiet", "-m", "changed published record"]);
  await assert.rejects(stageProductionAssets(stageOptions(value)),
    /does not match the source snapshot: manifest-0003\.envelope\.json/u);

  // Pinned to the commit that carried the served records, it stages; pinned
  // to the commit before them, the records are missing.
  await stageProductionAssets(stageOptions(value, {
    retainedPublicSourceCommit: value.catalogCommit,
    expectedLiveManifestSha256: await manifestSha256(),
  }));
  const beforeRecords = git(value.root, ["rev-parse", `${value.catalogCommit}~1`]).trim();
  await assert.rejects(stageProductionAssets(stageOptions(value, {
    retainedPublicSourceCommit: beforeRecords,
    expectedLiveManifestSha256: await manifestSha256(),
  })), /Pinned public release source is (?:missing|not a regular file): manifest-0004\.promotion\.json/u);

  // The provenance must name exactly the served envelopes, under config/catalog/published.
  const manifest = structuredClone(original);
  manifest.catalogFeed.source = withVersionOne;
  await writeManifest(value, manifest);
  await assert.rejects(stageProductionAssets(stageOptions(value, {
    retainedPublicSourceCommit: value.catalogCommit,
    expectedLiveManifestSha256: await manifestSha256(),
  })), /unexpected promotion source record/u);
  manifest.catalogFeed.source = { ...original.catalogFeed.source, root: "apps/web/public" };
  await writeManifest(value, manifest);
  await assert.rejects(stageProductionAssets(stageOptions(value, {
    retainedPublicSourceCommit: value.catalogCommit,
    expectedLiveManifestSha256: await manifestSha256(),
  })), /does not match the source snapshot/u);
});

test("the site's source provenance must name the community entry; another root names its own files", async (t) => {
  const value = await fixture();
  t.after(() => rm(value.root, { recursive: true, force: true }));
  const manifest = await readManifest(value);
  const partial = await createPublicReleaseSourceProvenance({
    repositoryRoot: value.root,
    sourceRoot: value.publicSource,
    sourceFiles: [join(value.publicSource, "community.html")],
  });
  await writeManifest(value, { ...manifest, source: partial });
  await assert.rejects(stageProductionAssets({
    repositoryRoot: value.root,
    sourceDirectory: value.source,
    destinationDirectory: value.destination,
  }), /Generated public release provenance is incomplete/u);
  const verify = (requiredFiles) => verifyPublicReleaseSourceProvenance({
    repositoryRoot: value.root,
    expectedSourceCommit: value.sourceCommit,
    provenance: partial,
    requiredFiles,
  });
  await verify(["community.html"]);
  await verify([]);
  await assert.rejects(verify(["community.js"]), /provenance is incomplete/u);
  for (const invalid of [["../community.html"], ["/community.html"], "community.html", [""]]) {
    await assert.rejects(verify(invalid), /required files are invalid/u);
  }
});
