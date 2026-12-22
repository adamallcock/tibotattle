import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import {
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
} from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import process from "node:process";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  PUBLIC_RELEASE_MANIFEST_SCHEMA,
  PUBLIC_RELEASE_SOURCE_COMMIT_PATTERN,
  verifyPublicReleaseSourceProvenance,
} from "../../../scripts/public-release-provenance.js";
import {
  CATALOG_FEED_CHANNEL,
  CATALOG_FEED_LATEST_PATH,
  CATALOG_FEED_MANIFEST_SCHEMA,
  CATALOG_FEED_MINIMUM_VERSION,
  CATALOG_PUBLISHED_DIRECTORY,
  CATALOG_PUBLISHED_FILE_MAX_BYTES,
  PRODUCTION_CATALOG_TRUST,
  catalogFeedManifestPath,
  catalogPublishedFileName,
  verifyPublishedCatalog,
} from "../../../scripts/lib/catalog-published.mjs";
import {
  CATALOG_RELEASE_ANCHOR,
  assertCatalogManifestSuccessor,
  verifyCatalogEnvelope,
} from "../../../packages/telemetry-contract/src/catalog-manifest.js";
import { NODE_CATALOG_CRYPTO } from "../../../src/platform/catalog-manifest-crypto.js";
import { ADMIN_UI_SHARED_SOURCES } from "./generate-admin-ui-assets.mjs";

const SCRIPT_DIRECTORY = dirname(fileURLToPath(import.meta.url));
export const REPOSITORY_ROOT = resolve(SCRIPT_DIRECTORY, "../../..");
/**
 * Production staging consumes the output of build-public-release-site.js,
 * never the mutable browser source tree. The builder maps community.html to
 * index.html and removes local/admin files before this handoff.
 */
export const PRODUCTION_ASSET_SOURCE = join(
  REPOSITORY_ROOT,
  ".release-build",
  "public-release-site",
);
export const PRODUCTION_ASSET_DIRECTORY = join(
  REPOSITORY_ROOT,
  ".release-build",
  "worker-assets",
);

const RELEASE_MANIFEST_BASENAME = "release-site-manifest.json";
const FULL_GIT_COMMIT_PATTERN = /^[a-f0-9]{40}$/u;
const SHA256_PATTERN = /^[a-f0-9]{64}$/u;
const REQUIRED_SEO_ASSET_BASENAMES = Object.freeze([
  "robots.txt",
  "sitemap.xml",
]);
const PUBLIC_RELEASE_ASSET_BASENAMES = Object.freeze([
  "404.html",
  "allowance-tank-renderer.js",
  "allowance-tanks.js",
  "apple.svg",
  "cache-reuse-matrix.css",
  "cache-reuse-matrix.js",
  "codex-color.svg",
  "community-data.js",
  "community-refresh.js",
  "community-view.js",
  "community.html",
  "community.js",
  "dashboard-ui.js",
  "docs.html",
  "feature-allowance.jpg",
  "feature-allowance.mp4",
  "feature-insights.js",
  "feature-tour.css",
  "feature-tour.js",
  "feature-value.png",
  "feature-week.js",
  "github.svg",
  "i18n.generated.js",
  "index.html",
  "install-cta.js",
  "last-known-good.js",
  "localization.js",
  "model-catalog.generated.js",
  "model-performance.css",
  "model-performance.js",
  "model-visuals.js",
  "performance-calendar.js",
  "privacy.html",
  "robots.txt",
  "sitemap.xml",
  "social-preview.png",
  "styles.css",
  "tibotattle-icon.png",
  "trends-horizon.js",
  "ui-format.js",
  "x.svg",
]);
const PUBLIC_RELEASE_ASSET_SET = new Set(PUBLIC_RELEASE_ASSET_BASENAMES);
/**
 * The static catalog feed (K-MANIFEST KC-5b) is the only nested public path:
 * `catalog/v1/latest.json` and `catalog/v1/manifest-<N>.json`, N unpadded.
 * Each file is an owner-signed envelope, admitted only through a verified
 * `catalogFeed` block of the release manifest.
 */
const CATALOG_FEED_PATH_PATTERN =
  /^catalog\/v1\/(?:latest|manifest-[1-9][0-9]{0,9})\.json$/u;
const CATALOG_FEED_BLOCK_KEYS = Object.freeze([
  "schemaVersion",
  "channel",
  "latestVersion",
  "source",
  "files",
]);
const CATALOG_FEED_ROW_KEYS = Object.freeze([
  "path",
  "version",
  "sourcePath",
  "bytes",
  "sha256",
  "digest",
  "keyId",
]);
const STRICT_UTF8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const LOCAL_ONLY_BASENAMES = Object.freeze([
  "admin-client.js",
  "admin.css",
  "admin.html",
  "admin.js",
  "app.js",
  "community.html",
  "data-client.js",
  "navigation.js",
  "telemetry-shared.generated.js",
]);
const PUBLIC_ROUTE_MARKERS = Object.freeze([
  "./app.js",
  "/app.js",
  '"app.js"',
  "'app.js'",
  "./data-client.js",
  "/data-client.js",
  '"data-client.js"',
  "'data-client.js'",
  "./navigation.js",
  "/navigation.js",
  '"navigation.js"',
  "'navigation.js'",
  "./admin.js",
  "/admin.js",
  '"admin.js"',
  "'admin.js'",
  "./admin-client.js",
  "/admin-client.js",
  '"admin-client.js"',
  "'admin-client.js'",
  "./admin.css",
  "/admin.css",
  '"admin.css"',
  "'admin.css'",
  "./admin.html",
  "/admin.html",
  '"admin.html"',
  "'admin.html'",
  "./telemetry-shared.generated.js",
  "/telemetry-shared.generated.js",
  '"telemetry-shared.generated.js"',
  "'telemetry-shared.generated.js'",
  'id="refresh-button"',
  'id="connect-community"',
  'id="open-installed-app"',
  'id="contribution-form"',
  'id="identity-signin"',
  'id="identity-google-signin"',
  'id="identity-apple-signin"',
  'id="sign-in"',
  'id="signin"',
  'id="admin"',
  'id="app-open"',
  'id="contribution-',
  'id="identity-',
  'id="sign-in-',
  'id="admin-',
  'id="app-open-',
  'name="contribution',
  'href="#contribution',
  'href="#sign-in',
  'href="#signin',
  'href="#admin',
  'href="#app-open',
  "usage-monitor-semantic-open-target",
  "usagemonitor://",
  "/app-open",
  "/sign-in",
  "/signin",
  "/contribution",
  "/admin",
]);

function runGit(repositoryRoot, arguments_) {
  const result = spawnSync("/usr/bin/git", ["-C", repositoryRoot, ...arguments_], {
    encoding: "utf8",
    maxBuffer: 4 * 1024 * 1024,
  });
  if (result.error || result.status !== 0) {
    throw new Error("Unable to inspect the checked-out production assets.");
  }
  return result.stdout;
}

function runGitBytes(repositoryRoot, arguments_) {
  const result = spawnSync("/usr/bin/git", ["-C", repositoryRoot, ...arguments_], {
    encoding: null,
    maxBuffer: 4 * 1024 * 1024,
  });
  if (result.error || result.status !== 0 || !Buffer.isBuffer(result.stdout)) {
    throw new Error("Unable to inspect the pinned public release source.");
  }
  return result.stdout;
}

async function requireCleanReleaseTree(repositoryRoot, git) {
  if (git(repositoryRoot, ["status", "--porcelain=v1", "--untracked-files=all"])
      .trim() !== "") {
    throw new Error(
      "Production deployment requires a clean, committed release tree; stage or discard no files automatically.",
    );
  }
}

async function regularFile(path, label) {
  let metadata;
  try {
    metadata = await lstat(path);
  } catch {
    throw new Error(`${label} is missing or cannot be inspected.`);
  }
  if (!metadata.isFile() || metadata.isSymbolicLink()) {
    throw new Error(`${label} must be a regular file.`);
  }
  return metadata;
}

async function fileManifest(root) {
  const rows = [];
  async function visit(directory) {
    const entries = await readdir(directory, { withFileTypes: true });
    entries.sort((left, right) => left.name.localeCompare(right.name));
    for (const entry of entries) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) {
        await visit(path);
        continue;
      }
      if (!entry.isFile()) {
        throw new Error("Generated public output contains an unsafe filesystem entry.");
      }
      const bytes = await readFile(path);
      rows.push({
        path: relative(root, path).split(sep).join("/"),
        bytes: bytes.length,
        sha256: createHash("sha256").update(bytes).digest("hex"),
      });
    }
  }
  await visit(root);
  return rows;
}

function safeManifestPath(path) {
  return typeof path === "string"
    && path.length > 0
    && !path.includes("\\")
    && !path.startsWith("/")
    && !path.split("/").some((part) => part === "" || part === "." || part === "..");
}

function isCatalogFeedPath(path) {
  return typeof path === "string" && CATALOG_FEED_PATH_PATTERN.test(path);
}

function hasExactKeys(value, keys) {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    && Object.keys(value).length === keys.length
    && keys.every((key) => Object.hasOwn(value, key));
}

function catalogFeedFailure(detail) {
  return new Error(`Generated public catalog feed is invalid: ${detail}.`);
}

/**
 * Verify the static catalog feed of an already byte-verified generated site.
 * A catalog file requires a `catalogFeed` block and a block requires its
 * files; the block names exactly `manifest-<N>.json` for N from 3 (historical
 * versions are never served) to the highest signed version, then `latest.json`, whose bytes are
 * those of `manifest-<latestVersion>.json`; every row matches the served
 * bytes, and every file is an envelope that verifies under `catalogTrust`
 * (the production pins unless a test injects trust) as the row's version,
 * payload digest and key. Returns the block, or null for a site without one.
 */
async function verifiedCatalogFeed({ sourceDirectory, manifest, expectedFiles, catalogTrust }) {
  const servedPaths = [...expectedFiles.keys()].filter(isCatalogFeedPath);
  if (!Object.hasOwn(manifest, "catalogFeed")) {
    if (servedPaths.length > 0) throw catalogFeedFailure("catalog files without a catalogFeed block");
    return null;
  }
  const block = manifest.catalogFeed;
  if (!hasExactKeys(block, CATALOG_FEED_BLOCK_KEYS)
      || block.schemaVersion !== CATALOG_FEED_MANIFEST_SCHEMA
      || block.channel !== CATALOG_FEED_CHANNEL
      || !Number.isSafeInteger(block.latestVersion)
      || block.latestVersion < CATALOG_FEED_MINIMUM_VERSION
      || block.source === null || typeof block.source !== "object"
      || !Array.isArray(block.files)
      || block.files.length < 2 || block.files.length > 4096
      || block.latestVersion > CATALOG_FEED_MINIMUM_VERSION + block.files.length - 2
      || servedPaths.length !== block.files.length) {
    throw catalogFeedFailure("unsupported block shape");
  }
  const rows = [];
  const signedHighest = CATALOG_FEED_MINIMUM_VERSION + block.files.length - 2;
  for (let version = CATALOG_FEED_MINIMUM_VERSION; version <= signedHighest; version += 1) {
    rows.push({ path: catalogFeedManifestPath(version), version });
  }
  rows.push({ path: CATALOG_FEED_LATEST_PATH, version: block.latestVersion });
  if (block.files.length !== rows.length || servedPaths.length !== rows.length) {
    throw catalogFeedFailure("versions are not exactly 3 to signedHighest and latest");
  }
  const texts = new Map();
  let previous = null;
  for (const [index, row] of block.files.entries()) {
    const expected = rows[index];
    const file = expectedFiles.get(row?.path);
    if (!hasExactKeys(row, CATALOG_FEED_ROW_KEYS)
        || row.path !== expected.path
        || row.version !== expected.version
        || row.sourcePath !== catalogPublishedFileName(expected.version, "envelope")
        || !Number.isSafeInteger(row.bytes)
        || row.bytes < 1
        || row.bytes > CATALOG_PUBLISHED_FILE_MAX_BYTES
        || !SHA256_PATTERN.test(row.sha256)
        || !SHA256_PATTERN.test(row.digest)
        || typeof row.keyId !== "string"
        || file === undefined
        || file.bytes !== row.bytes
        || file.sha256 !== row.sha256) {
      throw catalogFeedFailure(`row ${index}`);
    }
    let text;
    try {
      text = STRICT_UTF8.decode(await readFile(join(sourceDirectory, ...row.path.split("/"))));
    } catch {
      throw catalogFeedFailure(`row ${index} is not UTF-8`);
    }
    let verified;
    try {
      verified = await verifyCatalogEnvelope(text, {
        trustedKeys: catalogTrust.trustedKeys,
        digest: NODE_CATALOG_CRYPTO.digest,
        verifySignature: NODE_CATALOG_CRYPTO.verifySignature,
      });
    } catch (error) {
      throw catalogFeedFailure(`row ${index} does not verify (${
        typeof error?.code === "string" ? error.code : "CATALOG_ENVELOPE_INVALID"})`);
    }
    if (verified.version !== row.version || verified.digest !== row.digest || verified.keyId !== row.keyId) {
      throw catalogFeedFailure(`row ${index} does not carry its signed version`);
    }
    if (row.version === CATALOG_RELEASE_ANCHOR.version && verified.digest !== CATALOG_RELEASE_ANCHOR.digest) {
      throw catalogFeedFailure(`row ${index} does not match the catalog anchor`);
    }
    if (previous !== null && row.path !== CATALOG_FEED_LATEST_PATH) {
      try {
        await assertCatalogManifestSuccessor({ held: previous.manifest, heldDigest: previous.digest,
          next: verified.manifest, digest: NODE_CATALOG_CRYPTO.digest });
      } catch {
        throw catalogFeedFailure(`row ${index} breaks the signed chain`);
      }
    }
    previous = verified;
    texts.set(row.path, text);
  }
  if (texts.get(CATALOG_FEED_LATEST_PATH) !== texts.get(catalogFeedManifestPath(block.latestVersion))) {
    throw catalogFeedFailure("latest.json is not the latest manifest");
  }
  return block;
}

/**
 * Prove the feed's source provenance at the public source commit, exactly as
 * the site's own source closure is proven: every served file is a committed
 * envelope under `config/catalog/published`, with equal bytes and sha256, and
 * the provenance names nothing else.
 */
async function verifyCatalogFeedSourceProvenance({
  repositoryRoot,
  publicSourceCommit,
  catalogFeed,
  catalogTrust,
  pinned,
}) {
  await verifyPublicReleaseSourceProvenance({
    repositoryRoot,
    expectedSourceCommit: publicSourceCommit,
    provenance: catalogFeed.source,
    requiredRoot: CATALOG_PUBLISHED_DIRECTORY,
    requiredFiles: [],
    ...(pinned
      ? {
        sourceReader: ({ path }) => pinnedSourceDigest({
          repositoryRoot,
          sourceCommit: publicSourceCommit,
          path,
          root: CATALOG_PUBLISHED_DIRECTORY,
        }),
      }
      : {}),
  });
  const proven = new Map(catalogFeed.source.files.map((row) => [row.path, row]));
  const servedSources = new Set(catalogFeed.files.map((row) => row.sourcePath));
  if (catalogFeed.files.some((row) => proven.get(row.sourcePath)?.bytes !== row.bytes
        || proven.get(row.sourcePath)?.sha256 !== row.sha256)) {
    throw catalogFeedFailure("served files do not match their proven source records");
  }
  // Promotion receipts are private source records. Reconstruct the published
  // chain at the pinned commit so a forged latest pointer cannot pass merely
  // by naming a valid signed immutable envelope.
  const signedHighest = Math.max(...catalogFeed.files.map(({ version }) => version));
  const payloads = new Map();
  const envelopes = new Map();
  const promotions = new Map();
  const readRecord = (name) => {
    try {
      return STRICT_UTF8.decode(runGitBytes(repositoryRoot, ["show",
        `${publicSourceCommit}:${CATALOG_PUBLISHED_DIRECTORY}/${name}`]));
    } catch {
      throw catalogFeedFailure("published source record is missing or unreadable");
    }
  };
  for (let version = 1; version <= signedHighest; version += 1) {
    payloads.set(version, readRecord(catalogPublishedFileName(version, "payload")));
    if (version < CATALOG_FEED_MINIMUM_VERSION) continue;
    const name = catalogPublishedFileName(version, "envelope");
    envelopes.set(version, readRecord(name));
  }
  for (const [path] of proven) {
    if (servedSources.has(path)) continue;
    const match = /^manifest-([0-9]{4,10})\.promotion\.json$/u.exec(path);
    const version = match === null ? 0 : Number(match[1]);
    if (version < 4 || version > signedHighest || path !== catalogPublishedFileName(version, "promotion")) {
      throw catalogFeedFailure("unexpected promotion source record");
    }
    promotions.set(version, readRecord(path));
  }
  let verified;
  try {
    verified = await verifyPublishedCatalog({ payloads, envelopes, promotions }, { catalogTrust });
  } catch {
    throw catalogFeedFailure("published promotion history does not verify");
  }
  if (verified.latestVersion !== catalogFeed.latestVersion || verified.signedHighest !== signedHighest
      || proven.size !== servedSources.size + verified.promotions.length
      || catalogFeed.files.some((row) => {
        const entry = verified.versions[row.version - 1];
        return entry?.digest !== row.digest || entry?.keyId !== row.keyId
          || entry?.envelopeBytes !== row.bytes || entry?.envelopeSha256 !== row.sha256;
      })
      || verified.promotions.some(({ sourcePath, bytes, sha256 }) =>
        proven.get(sourcePath)?.bytes !== bytes || proven.get(sourcePath)?.sha256 !== sha256)) {
    throw catalogFeedFailure("latest does not match the proven promotion history");
  }
}

async function verifiedGeneratedSite(sourceDirectory, { catalogTrust }) {
  const manifestPath = join(sourceDirectory, RELEASE_MANIFEST_BASENAME);
  await regularFile(
    manifestPath,
    "Generated public release manifest",
  );
  let manifest;
  const manifestBytes = await readFile(manifestPath);
  try {
    manifest = JSON.parse(manifestBytes.toString("utf8"));
  } catch {
    throw new Error("Generated public release manifest is not valid JSON.");
  }
  if (manifest?.schemaVersion !== PUBLIC_RELEASE_MANIFEST_SCHEMA
      || !Array.isArray(manifest.files)) {
    throw new Error("Generated public release manifest has an unsupported shape.");
  }

  const expectedFiles = new Map();
  for (const row of manifest.files) {
    if (!safeManifestPath(row?.path)
        || (!PUBLIC_RELEASE_ASSET_SET.has(row.path) && !isCatalogFeedPath(row.path))
        || expectedFiles.has(row.path)
        || !Number.isSafeInteger(row.bytes)
        || row.bytes < 1
        || !/^[a-f0-9]{64}$/u.test(row.sha256)) {
      throw new Error(
        "Generated public release manifest contains an unsafe or unsupported file entry.",
      );
    }
    expectedFiles.set(row.path, row);
  }
  if (!expectedFiles.has("index.html")) {
    throw new Error("Generated public release output must contain index.html.");
  }
  for (const basename of REQUIRED_SEO_ASSET_BASENAMES) {
    if (!expectedFiles.has(basename)) {
      throw new Error(
        `Generated public release output must contain ${basename}.`,
      );
    }
  }
  for (const basename of ADMIN_UI_SHARED_SOURCES) {
    if (!expectedFiles.has(basename)) {
      throw new Error(`Generated public release output is missing a shared admin dependency: ${basename}.`);
    }
  }

  const actualFiles = await fileManifest(sourceDirectory);
  const expectedNames = new Set([
    ...expectedFiles.keys(),
    RELEASE_MANIFEST_BASENAME,
  ]);
  if (actualFiles.length !== expectedNames.size
      || actualFiles.some(({ path }) => !expectedNames.has(path))) {
    const unexpected = actualFiles
      .map(({ path }) => path)
      .filter((path) => !expectedNames.has(path));
    const localName = unexpected.find((path) =>
      LOCAL_ONLY_BASENAMES.includes(path));
    throw new Error(
      localName
        ? `Generated public output contains local-only asset: ${localName}`
        : "Generated public output does not match its release manifest.",
    );
  }

  for (const row of actualFiles) {
    if (row.path === RELEASE_MANIFEST_BASENAME) continue;
    const expected = expectedFiles.get(row.path);
    if (expected.bytes !== row.bytes || expected.sha256 !== row.sha256) {
      throw new Error(`Generated public asset changed after release build: ${row.path}`);
    }
  }

  const indexHtml = await readFile(join(sourceDirectory, "index.html"), "utf8");
  if (!indexHtml.includes('<script type="module" src="./community.js">')) {
    throw new Error("Generated public index does not load the community entry.");
  }
  const textAssetNames = actualFiles
    .map(({ path }) => path)
    .filter((path) => path !== RELEASE_MANIFEST_BASENAME)
    .filter((path) => /\.(?:css|html|js|json|txt)$/u.test(path));
  for (const name of textAssetNames) {
    const contents = await readFile(join(sourceDirectory, name), "utf8");
    for (const marker of PUBLIC_ROUTE_MARKERS) {
      if (contents.includes(marker)) {
        throw new Error(
          `Generated public asset contains a local-only route or control: ${name} (${marker})`,
        );
      }
    }
  }
  const catalogFeed = await verifiedCatalogFeed({
    sourceDirectory,
    manifest,
    expectedFiles,
    catalogTrust,
  });
  return Object.freeze({
    files: actualFiles,
    manifest,
    catalogFeed,
    manifestSha256: createHash("sha256").update(manifestBytes).digest("hex"),
  });
}

export async function verifyGeneratedCommunityAssetTree(
  sourceDirectory = PRODUCTION_ASSET_SOURCE,
  { catalogTrust = PRODUCTION_CATALOG_TRUST } = {},
) {
  return (await verifiedGeneratedSite(resolve(sourceDirectory), { catalogTrust })).files;
}

function checkedOutSourceCommit(repositoryRoot, git) {
  let value;
  try {
    value = git(repositoryRoot, ["rev-parse", "HEAD"]).trim();
  } catch {
    value = "";
  }
  if (!PUBLIC_RELEASE_SOURCE_COMMIT_PATTERN.test(value)) {
    throw new Error("Production source revision is unavailable for public asset staging.");
  }
  return value;
}

function pinnedSourceCommit(repositoryRoot, value, git) {
  if (typeof value !== "string" || !FULL_GIT_COMMIT_PATTERN.test(value)) {
    throw new Error(
      "Pinned public release source commit must be a 40-character lowercase Git commit.",
    );
  }
  let resolved;
  try {
    resolved = git(repositoryRoot, ["rev-parse", "--verify", `${value}^{commit}`])
      .trim();
  } catch {
    throw new Error("Pinned public release source commit cannot be resolved.");
  }
  if (resolved !== value) {
    throw new Error("Pinned public release source commit cannot be resolved exactly.");
  }
  return value;
}

function pinnedSourceDigest({ repositoryRoot, sourceCommit, path, root = "apps/web/public" }) {
  const sourcePath = `${root}/${path}`;
  const spec = `${sourceCommit}:${sourcePath}`;
  let treeEntry;
  try {
    treeEntry = runGit(repositoryRoot, [
      "--literal-pathspecs",
      "ls-tree",
      "-z",
      "--full-tree",
      sourceCommit,
      "--",
      sourcePath,
    ]);
  } catch {
    throw new Error(`Pinned public release source is missing: ${path}`);
  }
  const entries = treeEntry.split("\0").filter(Boolean);
  const [header, selectedPath] = entries.length === 1
    ? entries[0].split("\t", 2)
    : [];
  const [mode, type] = typeof header === "string"
    ? header.split(/\s+/u, 3)
    : [];
  if (!selectedPath || selectedPath !== sourcePath
      || type !== "blob"
      || !["100644", "100755"].includes(mode)) {
    throw new Error(`Pinned public release source is not a regular file: ${path}`);
  }
  const bytes = runGitBytes(repositoryRoot, ["show", spec]);
  return Object.freeze({
    bytes: bytes.length,
    sha256: createHash("sha256").update(bytes).digest("hex"),
  });
}

/**
 * Prove that a pinned commit produced a served release manifest: the bytes
 * must be a release manifest whose source provenance matches that commit's
 * public source files, read from Git. A changed-site production deploy uses
 * it for the live site it replaces, on the bytes it has just fetched and
 * matched to their pinned sha256. Throws on an unresolvable commit, malformed
 * bytes or any provenance mismatch.
 */
export async function verifyPinnedPublicReleaseManifestSource({
  repositoryRoot = REPOSITORY_ROOT,
  sourceCommit,
  manifestBytes,
  git = runGit,
} = {}) {
  const publicSourceCommit = pinnedSourceCommit(repositoryRoot, sourceCommit, git);
  if (!Buffer.isBuffer(manifestBytes) || manifestBytes.length < 1) {
    throw new Error("The served public release manifest bytes are unavailable.");
  }
  let manifest;
  try {
    manifest = JSON.parse(manifestBytes.toString("utf8"));
  } catch {
    throw new Error("The served public release manifest is not valid JSON.");
  }
  if (manifest === null || typeof manifest !== "object" || Array.isArray(manifest)
      || manifest.schemaVersion !== PUBLIC_RELEASE_MANIFEST_SCHEMA) {
    throw new Error("The served public release manifest has an unsupported shape.");
  }
  await verifyPublicReleaseSourceProvenance({
    repositoryRoot,
    expectedSourceCommit: publicSourceCommit,
    provenance: manifest.source,
    sourceReader: ({ path }) => pinnedSourceDigest({
      repositoryRoot,
      sourceCommit: publicSourceCommit,
      path,
    }),
  });
  return Object.freeze({ publicSourceCommit });
}

async function replaceGeneratedDirectory(destination, temporaryDirectory) {
  let existing;
  try {
    existing = await lstat(destination);
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
  if (existing) {
    if (!existing.isDirectory() || existing.isSymbolicLink()) {
      throw new Error("The generated production asset directory is not a safe directory.");
    }
    await rm(destination, { recursive: true, force: false });
  }
  await rename(temporaryDirectory, destination);
}

/**
 * Stage the exact, manifest-verified public release tree used by the
 * production Worker. Root, direct index requests, and SPA fallback therefore
 * all resolve to the generated community landing page.
 */
export async function stageProductionAssets({
  repositoryRoot = REPOSITORY_ROOT,
  sourceDirectory = PRODUCTION_ASSET_SOURCE,
  destinationDirectory = PRODUCTION_ASSET_DIRECTORY,
  expectedSourceCommit = null,
  retainedPublicSourceCommit = null,
  expectedLiveManifestSha256 = null,
  git = runGit,
  catalogTrust = PRODUCTION_CATALOG_TRUST,
} = {}) {
  await requireCleanReleaseTree(repositoryRoot, git);
  const hasRetainedSourceCommit = retainedPublicSourceCommit !== null;
  const hasExpectedLiveManifest = expectedLiveManifestSha256 !== null;
  if (hasRetainedSourceCommit !== hasExpectedLiveManifest) {
    throw new Error(
      "Pinned public release source commit and expected live manifest SHA-256 must be supplied together.",
    );
  }
  const sourceCommit = checkedOutSourceCommit(repositoryRoot, git);
  if (expectedSourceCommit !== null && expectedSourceCommit !== sourceCommit) {
    throw new Error("Production source revision changed before public asset staging.");
  }
  if (expectedLiveManifestSha256 !== null
      && (typeof expectedLiveManifestSha256 !== "string"
        || !SHA256_PATTERN.test(expectedLiveManifestSha256))) {
    throw new Error("Expected live public release manifest SHA-256 is invalid.");
  }
  const generated = await verifiedGeneratedSite(sourceDirectory, { catalogTrust });
  if (expectedLiveManifestSha256 !== null
      && generated.manifestSha256 !== expectedLiveManifestSha256) {
    throw new Error("Generated public release manifest does not match the expected live manifest.");
  }
  const publicSourceCommit = retainedPublicSourceCommit === null
    ? sourceCommit
    : pinnedSourceCommit(repositoryRoot, retainedPublicSourceCommit, git);
  await verifyPublicReleaseSourceProvenance({
    repositoryRoot,
    expectedSourceCommit: publicSourceCommit,
    provenance: generated.manifest.source,
    ...(retainedPublicSourceCommit === null
      ? {}
      : {
        sourceReader: ({ path }) => pinnedSourceDigest({
          repositoryRoot,
          sourceCommit: publicSourceCommit,
          path,
        }),
      }),
  });
  if (generated.catalogFeed !== null) {
    await verifyCatalogFeedSourceProvenance({
      repositoryRoot,
      publicSourceCommit,
      catalogFeed: generated.catalogFeed,
      catalogTrust,
      pinned: retainedPublicSourceCommit !== null,
    });
  }
  const sourceFiles = generated.files;
  const destinationParent = dirname(destinationDirectory);
  await mkdir(destinationParent, { recursive: true, mode: 0o755 });
  const temporaryDirectory = await mkdtemp(join(destinationParent, ".worker-assets-"));
  try {
    for (const { path } of sourceFiles) {
      const sourcePath = join(sourceDirectory, path);
      const targetPath = resolve(temporaryDirectory, path);
      if (!targetPath.startsWith(`${temporaryDirectory}${sep}`)) {
        throw new Error("Generated public asset path escaped the staging directory.");
      }
      await regularFile(sourcePath, `Generated public asset ${path}`);
      await mkdir(dirname(targetPath), { recursive: true, mode: 0o755 });
      await copyFile(sourcePath, targetPath);
    }
    await replaceGeneratedDirectory(destinationDirectory, temporaryDirectory);
  } catch (error) {
    await rm(temporaryDirectory, { recursive: true, force: true });
    throw error;
  }
  return Object.freeze({
    directory: destinationDirectory,
    files: sourceFiles.length,
    sourceCommit,
    publicSourceCommit,
    manifestSha256: generated.manifestSha256,
    // The staged, verified feed block (null without a feed): the production
    // deploy compares it with the live site's before any mutation.
    catalogFeed: generated.catalogFeed,
  });
}

async function main() {
  const result = await stageProductionAssets();
  process.stdout.write(`${JSON.stringify(result)}\n`);
}

if (process.argv[1]
    && pathToFileURL(process.argv[1]).href === import.meta.url) {
  await main();
}
