import { spawnSync } from "node:child_process";
import { constants } from "node:fs";
import { buildPublicReleaseSite, verifyPublishedInstallerRemote } from "./build-public-release-site.js";
import { createHash } from "node:crypto";
import { readPublishedElectronSiteRelease } from "./lib/electron-public-site.mjs";
import { lstat, mkdir, mkdtemp, open, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { checkI18nBrowserMirror } from "./generate-i18n-browser-mirror.js";
import {
  COORDINATED_PUBLIC_CATALOG_PATH,
  readCoordinatedPublicCatalogProjection,
} from "./generate-telemetry-browser-mirror.js";
import {
  PUBLIC_RELEASE_MANIFEST_SCHEMA,
  PUBLIC_RELEASE_SOURCE_COMMIT_PATTERN,
} from "./public-release-provenance.js";
import {
  CATALOG_SOURCE_PATH,
  CATALOG_IDENTITIES_PATH,
  catalogIdentities,
  projectCatalogManifestFromSource,
  updateCatalogIdentities,
  validateCatalogSource,
} from "./lib/catalog-source.mjs";
import {
  CATALOG_PUBLISHED_DIRECTORY,
  CATALOG_PUBLISHED_FILE_MAX_BYTES,
  CatalogPublicationError,
  PRODUCTION_CATALOG_TRUST,
  catalogFeedFiles,
  catalogPublishedFileName,
  verifyPublishedCatalog,
} from "./lib/catalog-published.mjs";

export const WEB_RELEASE_RECEIPT_SCHEMA =
  "usage-monitor-web-release-receipt-v0.1";
export const WEB_RELEASE_OUTPUT_DIRECTORY =
  ".release-build/public-release-site";
export const WEB_RELEASE_MANIFEST_PATH =
  `${WEB_RELEASE_OUTPUT_DIRECTORY}/release-site-manifest.json`;

/**
 * The public site renders its copy through the canonical catalogue, so a copy
 * change lands there and the browser catalogue is regenerated from it. These
 * are the only two catalogue paths the lane admits; no other `packages/` file
 * becomes permissible.
 */
export const I18N_CANONICAL_PATH = "packages/i18n/index.js";
export const I18N_BROWSER_MIRROR_PATH = "apps/web/public/i18n.generated.js";

/** A literal top-level catalogue entry: `  "some.key": "some value",`. */
const I18N_CATALOG_ENTRY_PATTERN =
  /^ {2}"[A-Za-z][A-Za-z0-9._-]*": "(?:[^"\\]|\\.)*",$/u;

// Catalog source and its identity ledger may move only with an owner-signed
// publication. Compiled modules and their mirrors remain unchanged in this lane.
export const MODEL_CATALOG_CANONICAL_PATH = CATALOG_SOURCE_PATH;
export const MODEL_CATALOG_GENERATED_PATH = "packages/telemetry-contract/src/model-catalog.js";
export const MODEL_CATALOG_BROWSER_MIRROR_PATH = "apps/web/public/model-catalog.generated.js";
export const TELEMETRY_SHARED_MIRROR_PATH = "apps/web/public/telemetry-shared.generated.js";

const COORDINATED_PUBLIC_CATALOG_CONTROL_PATHS = new Set([
  COORDINATED_PUBLIC_CATALOG_PATH,
  "apps/web/test/telemetry-shared-parity.test.mjs",
  "scripts/generate-telemetry-browser-mirror.js",
  MODEL_CATALOG_BROWSER_MIRROR_PATH,
]);

const CATALOG_PUBLISHED_RECORD_PATTERN = /^config\/catalog\/published\/manifest-([0-9]{4,10})\.(payload|envelope|promotion)\.json$/u;
const MAXIMUM_CATALOG_PUBLISHED_ENTRIES = 8192;
const STRICT_UTF8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
function catalogPublishedRecord(path) {
  const match = typeof path === "string" ? CATALOG_PUBLISHED_RECORD_PATTERN.exec(path) : null;
  if (match === null) return null;
  const version = Number(match[1]);
  try {
    return path === `${CATALOG_PUBLISHED_DIRECTORY}/${catalogPublishedFileName(version, match[2])}`
      ? Object.freeze({ version, kind: match[2] }) : null;
  } catch {
    return null;
  }
}

const PUBLIC_RELEASE_SOURCE_BASENAMES = new Set([
  "apple.svg",
  "cache-reuse-matrix.css",
  "cache-reuse-matrix.js",
  "community-data.js",
  "community-refresh.js",
  "last-known-good.js",
  "community-view.js",
  "model-visuals.js",
  "community.html",
  "community.js",
  "docs.html",
  "feature-insights.js",
  "feature-value.jpg",
  "feature-value.png",
  "feature-tour.css",
  "feature-tour.js",
  "github.svg",
  "i18n.generated.js",
  "install-cta.js",
  "localization.js",
  "model-performance.css",
  "model-performance.js",
  "model-catalog.generated.js",
  "privacy.html",
  "styles.css",
  "tibotattle-icon.png",
  "tibotattle-weekly-preview.jpg",
  "ui-format.js",
  "x.svg",
]);

const WEB_RELEASE_TOOLING_PATHS = new Set([
  "package.json",
  "scripts/build-public-release-site.js",
  "scripts/lib/electron-public-site.mjs",
  "test/electron-public-site.test.js",
  "packages/i18n/index.js",
  MODEL_CATALOG_CANONICAL_PATH,
  CATALOG_IDENTITIES_PATH,
  "tools/tool-inventory.json",
  "config/release-evidence.js",
  "schemas/release-evidence-v1/manifest.schema.json",
  "scripts/release-evidence-descriptor.js",
  "scripts/release-evidence-policy.js",
  "scripts/release-evidence-output.js",
  "test/release-evidence.test.js",
  "scripts/deploy-web-release.js",
  "scripts/prepare-web-release.js",
  "scripts/preview-public-release-site.js",
  "scripts/public-release-provenance.js",
  "scripts/web-release-lane.js",
  "apps/worker/scripts/production-deploy.check.mjs",
  "apps/worker/scripts/production-deploy.mjs",
  "apps/worker/scripts/production-deployment-lock.mjs",
  "apps/worker/scripts/production-deployment-lock.check.mjs",
  "scripts/lib/release-operation.mjs",
  "test/release-operation.test.js",
  "apps/worker/scripts/stage-production-assets.check.mjs",
  "apps/worker/scripts/stage-production-assets.mjs",
  "apps/web/test/community-site.test.mjs",
  "apps/web/test/feature-tour.test.mjs",
  "apps/web/test/community-refresh.test.mjs",
  "apps/web/test/fixtures/public-allowance.js",
  "apps/web/test/public-allowance-views.test.mjs",
  "apps/web/test/community-cache-retention.test.mjs",
  "apps/web/test/cache-reuse-matrix.test.mjs",
  "apps/web/test/feature-insights.test.mjs",
  "apps/web/test/model-performance.test.mjs",
  "docs/runbooks/2026-08-17-web-only-release.md",
  "docs/runbooks/2026-08-17-public-site-local-preview.md",
  "docs/runbooks/macos-stable-release-runbook.md",
  "test/localization-system.test.js",
  "test/public-release-site-preview.test.js",
  "test/public-release-site.test.js",
  "test/web-release-lane.test.js",
]);
const WEB_RELEASE_PACKAGE_SCRIPTS = Object.freeze({
  "product:release-site:test":
    "node --test test/public-release-site.test.js test/public-release-site-preview.test.js test/web-release-lane.test.js test/electron-public-site.test.js",
  "product:release-site:preview": "node ./scripts/preview-public-release-site.js",
  "product:web-release:prepare": "node ./scripts/prepare-web-release.js",
  "product:web-release:deploy": "node ./scripts/deploy-web-release.js",
  "product:web-release:test": "node --test test/web-release-lane.test.js",
});

function pathWithin(parent, child) {
  const value = relative(parent, child);
  return value === "" || (value !== ".." && !value.startsWith(`..${sep}`)
    && !isAbsolute(value));
}

function safeRelativePath(path) {
  return typeof path === "string"
    && path.length > 0
    && !path.includes("\\")
    && !path.startsWith("/")
    && !path.split("/").some((part) =>
      part === "" || part === "." || part === "..",
    );
}

function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

export function runGit(repositoryRoot, arguments_) {
  const result = spawnSync("/usr/bin/git", ["-C", repositoryRoot, ...arguments_], {
    encoding: "utf8",
    maxBuffer: 4 * 1024 * 1024,
  });
  if (result.error || result.status !== 0) {
    throw new Error("Unable to inspect the web-release candidate Git state.");
  }
  return result.stdout;
}

function resolveGitCommit(repositoryRoot, value, label, git) {
  if (typeof value !== "string" || value.length === 0 || value.startsWith("-")) {
    throw new TypeError(`${label} must name a Git commit`);
  }
  let commit;
  try {
    commit = git(repositoryRoot, ["rev-parse", "--verify", `${value}^{commit}`])
      .trim();
  } catch {
    throw new TypeError(`${label} does not resolve to a Git commit`);
  }
  if (!PUBLIC_RELEASE_SOURCE_COMMIT_PATTERN.test(commit)) {
    throw new TypeError(`${label} did not resolve to a full Git object id`);
  }
  return commit;
}

function ensureCleanCandidate(repositoryRoot, git) {
  if (git(repositoryRoot, ["status", "--porcelain=v1", "--untracked-files=all"])
    .trim() !== "") {
    throw new Error(
      "Web-only release preparation requires a clean, committed candidate tree.",
    );
  }
}

function assertBaseIsAncestor(repositoryRoot, baseCommit, sourceCommit) {
  const result = spawnSync(
    "/usr/bin/git",
    ["-C", repositoryRoot, "merge-base", "--is-ancestor", baseCommit, sourceCommit],
    { encoding: "utf8" },
  );
  if (result.error || result.status !== 0) {
    throw new Error(
      "Web-only release base must be an ancestor of the candidate commit.",
    );
  }
}

function parseNameStatus(raw) {
  const tokens = raw.split("\0");
  const changes = [];
  let index = 0;
  while (index < tokens.length) {
    const status = tokens[index++];
    if (!status) break;
    if (/^[RC]/u.test(status)) {
      const from = tokens[index++];
      const path = tokens[index++];
      if (!safeRelativePath(from) || !safeRelativePath(path)) {
        throw new Error("Web-only release diff contains an unsafe path.");
      }
      changes.push({ status, from, path });
      continue;
    }
    const path = tokens[index++];
    if (!safeRelativePath(path)) {
      throw new Error("Web-only release diff contains an unsafe path.");
    }
    changes.push({ status, path });
  }
  return changes.sort((left, right) =>
    `${left.path}\0${left.status}\0${left.from ?? ""}`.localeCompare(
      `${right.path}\0${right.status}\0${right.from ?? ""}`,
    ));
}

export function isAllowedWebReleasePath(path) {
  if (!safeRelativePath(path)) return false;
  if (WEB_RELEASE_TOOLING_PATHS.has(path)) return true;
  // Admissible only as an addition; `assertCatalogPublicationScope` refuses
  // every other status, and the catalog publication proof verifies them.
  if (catalogPublishedRecord(path) !== null) return true;
  // Compiled catalog artifacts cannot change in this lane.
  if (path === MODEL_CATALOG_GENERATED_PATH || path === TELEMETRY_SHARED_MIRROR_PATH
      || path === MODEL_CATALOG_BROWSER_MIRROR_PATH) return false;
  const prefix = "apps/web/public/";
  if (!path.startsWith(prefix)) return false;
  const basename = path.slice(prefix.length);
  return !basename.includes("/") && PUBLIC_RELEASE_SOURCE_BASENAMES.has(basename);
}

function packageJsonAtCommit(repositoryRoot, commit, git) {
  let value;
  try {
    value = JSON.parse(git(repositoryRoot, ["show", `${commit}:package.json`]));
  } catch {
    throw new Error("Web-only release package metadata is not valid JSON.");
  }
  if (value === null || typeof value !== "object" || Array.isArray(value)
      || value.scripts === null || typeof value.scripts !== "object"
      || Array.isArray(value.scripts)) {
    throw new Error("Web-only release package metadata has an unsupported shape.");
  }
  return value;
}

function assertPackageJsonScope({ repositoryRoot, baseCommit, sourceCommit, git }) {
  const before = packageJsonAtCommit(repositoryRoot, baseCommit, git);
  const after = packageJsonAtCommit(repositoryRoot, sourceCommit, git);
  const beforeWithoutScripts = Object.fromEntries(
    Object.entries(before).filter(([name]) => name !== "scripts"),
  );
  const afterWithoutScripts = Object.fromEntries(
    Object.entries(after).filter(([name]) => name !== "scripts"),
  );
  if (JSON.stringify(beforeWithoutScripts) !== JSON.stringify(afterWithoutScripts)) {
    throw new Error("Web-only release candidate changed unsupported package metadata.");
  }
  const names = new Set([
    ...Object.keys(before.scripts),
    ...Object.keys(after.scripts),
  ]);
  for (const name of names) {
    const beforeValue = before.scripts[name];
    const afterValue = after.scripts[name];
    if (Object.hasOwn(WEB_RELEASE_PACKAGE_SCRIPTS, name)) {
      if (afterValue !== WEB_RELEASE_PACKAGE_SCRIPTS[name]) {
        throw new Error(`Web-only release candidate changed unsupported package script: ${name}`);
      }
      continue;
    }
    if (beforeValue !== afterValue) {
      throw new Error(`Web-only release candidate changed unsupported package script: ${name}`);
    }
  }
}

/**
 * Only literal catalogue entries may change in the shared canonical i18n file:
 * runtime code, negotiation, formatting and the exported completeness contract
 * must stay byte-identical to the reviewed deployed base.
 */
export function assertI18nCatalogScope({ repositoryRoot, baseCommit, sourceCommit, git }) {
  const strip = (value) => value.split("\n")
    .filter((line) => !I18N_CATALOG_ENTRY_PATTERN.test(line))
    .join("\n");
  const before = git(repositoryRoot, ["show", `${baseCommit}:${I18N_CANONICAL_PATH}`]);
  const after = git(repositoryRoot, ["show", `${sourceCommit}:${I18N_CANONICAL_PATH}`]);
  if (strip(before) !== strip(after)) {
    throw new Error("Web-only release changed i18n runtime code, not only catalogue copy.");
  }
}

/** A canonical source and every mirror generated from it only ever move together. */
function assertCanonicalMirrorPairing(changedPaths, canonicalPath, mirrorPaths) {
  const canonical = changedPaths.has(canonicalPath);
  for (const mirrorPath of mirrorPaths) {
    const mirror = changedPaths.has(mirrorPath);
    if (canonical && !mirror) {
      throw new Error(
        `Web-only release changed ${canonicalPath} without its regenerated ${mirrorPath}.`,
      );
    }
    if (mirror && !canonical) {
      throw new Error(
        `Web-only release changed ${mirrorPath} without a matching ${canonicalPath} change.`,
      );
    }
  }
}

function blobAtCommit(repositoryRoot, commit, path, git) {
  try {
    return git(repositoryRoot, ["show", `${commit}:${path}`]);
  } catch {
    throw new Error(`Web-only release candidate does not carry ${path}.`);
  }
}

/**
 * Prove the candidate's browser catalogue was actually regenerated from its
 * canonical source, and that every shipped locale is still complete. The mirror
 * comparison is the generator's own `--check`, not a restatement of it, and the
 * completeness contract is the i18n package's own exported validator taken from
 * the candidate itself - whose runtime `assertI18nCatalogScope` has already
 * proven identical to the reviewed base.
 */
export async function verifyWebReleaseI18nProof({
  repositoryRoot,
  scope,
  git = runGit,
}) {
  const changedPaths = new Set((scope?.changes ?? []).map((change) => change.path));
  if (!changedPaths.has(I18N_CANONICAL_PATH) && !changedPaths.has(I18N_BROWSER_MIRROR_PATH)) {
    return null;
  }
  const root = resolve(repositoryRoot);
  const canonical = blobAtCommit(root, scope.sourceCommit, I18N_CANONICAL_PATH, git);
  const mirror = blobAtCommit(root, scope.sourceCommit, I18N_BROWSER_MIRROR_PATH, git);
  const directory = await mkdtemp(join(tmpdir(), "usage-monitor-web-release-i18n-"));
  try {
    const sourceFile = join(directory, "canonical.mjs");
    const outputFile = join(directory, "mirror.mjs");
    await writeFile(sourceFile, canonical, { encoding: "utf8", mode: 0o600 });
    await writeFile(outputFile, mirror, { encoding: "utf8", mode: 0o600 });
    try {
      await checkI18nBrowserMirror({ outputFile, sourceFile });
    } catch {
      throw new Error(
        `Web-only release candidate ${I18N_BROWSER_MIRROR_PATH} was not regenerated from ${I18N_CANONICAL_PATH}.`,
      );
    }
    const catalogue = await import(pathToFileURL(sourceFile).href);
    if (typeof catalogue.assertCatalogCompleteness !== "function") {
      throw new Error(
        `Web-only release candidate ${I18N_CANONICAL_PATH} does not export the catalogue completeness contract.`,
      );
    }
    let completeness;
    try {
      completeness = catalogue.assertCatalogCompleteness();
    } catch (error) {
      throw new Error(
        `Web-only release candidate i18n locales are incomplete: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
    return Object.freeze({
      canonicalSha256: sha256(canonical),
      mirrorSha256: sha256(mirror),
      locales: completeness.locales,
      keyCount: completeness.keyCount,
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

/**
 * Published catalog records only ever arrive: every change touching one is a
 * plain addition (never a modification, deletion, type change, rename or
 * copy), and every added payload of version 3 or later comes with its added
 * envelope. A pending payload from 3 on is a main-branch `prepare` change whose
 * content freeze is proven against the data file there, which this lane does
 * not re-prove; versions 1 and 2 are fixed by their anchors.
 */
export function assertCatalogPublicationScope(changes) {
  const added = new Map();
  for (const change of changes) {
    const paths = change.from === undefined ? [change.path] : [change.path, change.from];
    for (const path of paths) {
      const record = catalogPublishedRecord(path);
      if (record === null) continue;
      if (change.status !== "A" || change.from !== undefined) {
        throw new Error(
          `Web-only release may only add published catalog records; it changed ${path}.`,
        );
      }
      added.set(path, record);
    }
  }
  for (const [path, record] of added) {
    const envelope = `${CATALOG_PUBLISHED_DIRECTORY}/${catalogPublishedFileName(record.version, "envelope")}`;
    if (record.kind === "payload" && record.version >= 3 && !added.has(envelope)) {
      throw new Error(`Web-only release added ${path} without its signed envelope.`);
    }
    if (record.kind === "promotion" && (record.version < 4 || added.has(envelope))) {
      throw new Error(`Web-only release must promote an already staged signed version: ${path}.`);
    }
  }
  return added;
}

function runGitBytes(repositoryRoot, arguments_, maximumBytes) {
  const result = spawnSync("/usr/bin/git", ["-C", repositoryRoot, ...arguments_], {
    encoding: null,
    maxBuffer: maximumBytes + 1,
  });
  if (result.error || result.status !== 0 || !Buffer.isBuffer(result.stdout)) {
    throw new Error("Unable to read the web-release candidate's published catalog records.");
  }
  return result.stdout;
}

/**
 * The candidate commit's published directory, read from Git with the same
 * rules as the checkout reader: only canonical record names, regular blobs of
 * at most 1 MiB, strict UTF-8 (a BOM is kept, so the canonical-JSON check
 * refuses it). Returns payload, envelope and promotion maps keyed by version.
 */
function publishedCatalogAtCommit({ repositoryRoot, commit, git }) {
  const listing = git(repositoryRoot, [
    "ls-tree", "-z", "-l", "--full-tree", commit, "--", `${CATALOG_PUBLISHED_DIRECTORY}/`,
  ]).split("\0").filter((entry) => entry !== "");
  if (listing.length > MAXIMUM_CATALOG_PUBLISHED_ENTRIES) {
    throw new Error("Web-only release candidate has too many published catalog records.");
  }
  const payloads = new Map();
  const envelopes = new Map();
  const promotions = new Map();
  for (const entry of listing) {
    const tab = entry.indexOf("\t");
    const [mode, type, object, size] = entry.slice(0, tab).trim().split(/\s+/u);
    const path = entry.slice(tab + 1);
    const record = catalogPublishedRecord(path);
    const bytes = Number(size);
    if (tab < 0 || record === null || type !== "blob" || !["100644", "100755"].includes(mode)
        || !/^[a-f0-9]{40,64}$/u.test(object ?? "")
        || !Number.isSafeInteger(bytes) || bytes > CATALOG_PUBLISHED_FILE_MAX_BYTES) {
      // Never echo an unknown entry's name.
      throw new Error("Web-only release candidate has an unsupported published catalog entry.");
    }
    const contents = runGitBytes(repositoryRoot, ["cat-file", "blob", object], CATALOG_PUBLISHED_FILE_MAX_BYTES);
    let text;
    try {
      if (contents.length !== bytes) throw new Error("size");
      text = STRICT_UTF8.decode(contents);
    } catch {
      throw new Error(`Web-only release candidate published catalog record is unreadable: ${path}.`);
    }
    ({ payload: payloads, envelope: envelopes, promotion: promotions })[record.kind].set(record.version, text);
  }
  const ascending = (map) => new Map([...map.entries()].sort(([left], [right]) => left - right));
  return Object.freeze({ payloads: ascending(payloads), envelopes: ascending(envelopes), promotions: ascending(promotions) });
}

/**
 * Prove a feed-only candidate: when the candidate adds published catalog
 * records, its whole published directory at the candidate commit must verify
 * with the publication library's own rules (closed names, anchors,
 * contiguity, the CONTRACT validators and successor rule, every envelope under
 * `catalogTrust` - the production pins unless a test injects trust - and one
 * registry SHA per registry pair), and every added record must be in that
 * verified set. Returns the verified feed the site must serve, or null for a
 * candidate that adds no record.
 */
export async function verifyWebReleaseCatalogPublicationProof({
  repositoryRoot,
  scope,
  git = runGit,
  catalogTrust = PRODUCTION_CATALOG_TRUST,
}) {
  const added = assertCatalogPublicationScope(scope?.changes ?? []);
  const stateChanged = (scope?.changes ?? []).some(({ path, from }) =>
    [CATALOG_SOURCE_PATH, CATALOG_IDENTITIES_PATH].includes(path)
      || [CATALOG_SOURCE_PATH, CATALOG_IDENTITIES_PATH].includes(from));
  if (added.size === 0) {
    if (stateChanged) throw new Error("Web-only release changed catalog state without an added signed envelope.");
    return null;
  }
  const root = resolve(repositoryRoot);
  const published = publishedCatalogAtCommit({ repositoryRoot: root, commit: scope.sourceCommit, git });
  let verified;
  try {
    const source = JSON.parse(git(root, ["show", `${scope.sourceCommit}:${CATALOG_SOURCE_PATH}`]));
    const baseSource = JSON.parse(git(root, ["show", `${scope.baseCommit}:${CATALOG_SOURCE_PATH}`]));
    const baseLedger = JSON.parse(git(root, ["show", `${scope.baseCommit}:${CATALOG_IDENTITIES_PATH}`]));
    const candidateLedger = JSON.parse(git(root, ["show", `${scope.sourceCommit}:${CATALOG_IDENTITIES_PATH}`]));
    validateCatalogSource(baseSource);
    validateCatalogSource(source);
    updateCatalogIdentities(baseLedger, baseSource);
    const expectedLedger = updateCatalogIdentities(baseLedger, source, { record: true });
    if (JSON.stringify(candidateLedger) !== JSON.stringify(expectedLedger)) {
      throw new Error("Web-only release catalog identity ledger is not the append-only source update.");
    }
    verified = await verifyPublishedCatalog(published, {
      catalogTrust,
      projectNext: (release, previous) => projectCatalogManifestFromSource(source, {
        release, previous, display: source.display,
      }),
    });
    if (verified.pending.length !== 0 || verified.unpublishedChanges !== false
        || verified.signedHighest < 3) {
      throw new Error("Web-only release catalog source does not match its signed publication.");
    }
  } catch (error) {
    if (error instanceof CatalogPublicationError) {
      throw new Error(
        `Web-only release candidate published catalog records do not verify (${error.code} at ${error.path}${
          error.cause === null ? "" : `: ${error.cause}`}).`,
      );
    }
    throw error;
  }
  for (const [path, record] of added) {
    const row = verified.versions[record.version - 1];
    if (row === undefined || row.version !== record.version || (record.kind === "envelope" && !row.signed)
        || (record.kind === "promotion" && !verified.promotions.some(({ version }) => version === record.version))) {
      throw new Error(`Web-only release added ${path}, which is not in the verified published catalog.`);
    }
  }
  return catalogPublicationProof(verified);
}

function catalogPublicationProof(verified) {
  return Object.freeze({
    signedHighest: verified.signedHighest,
    latestVersion: verified.latestVersion,
    feed: Object.freeze(catalogFeedFiles(verified).map(({ path, version, sha256 }) =>
      Object.freeze({ path, version, sha256 }))),
  });
}

/**
 * Read-only PR check. A pull request is checked out at its merge commit.
 * Keep the release proof bound to the actual Git base and candidate. A
 * successful comparison says nothing about the deployment currently live.
 */
export async function verifyWebReleaseCatalogChange({
  repositoryRoot,
  baseCommit,
  catalogTrust = PRODUCTION_CATALOG_TRUST,
}) {
  if (typeof baseCommit !== "string" || !/^[a-f0-9]{40}$/u.test(baseCommit)) {
    throw new Error("Catalog comparison requires a full base commit.");
  }
  const root = resolve(repositoryRoot);
  const sourceCommit = resolveGitCommit(root, "HEAD", "Catalog candidate", runGit);
  assertBaseIsAncestor(root, baseCommit, sourceCommit);
  const inputs = [CATALOG_SOURCE_PATH, CATALOG_IDENTITIES_PATH, CATALOG_PUBLISHED_DIRECTORY];
  const changed = runGit(root, ["diff", "--name-only", "-z", "--no-renames", baseCommit, sourceCommit, "--", ...inputs]);
  if (!changed) return null;
  if (runGit(root, ["ls-tree", "-z", baseCommit, "--", ...inputs])) {
    const scope = inspectWebReleaseScope({ repositoryRoot: root, baseCommit, sourceCommit });
    const proof = await verifyWebReleaseCatalogPublicationProof({ repositoryRoot: root, scope, catalogTrust });
    if (proof === null) throw new Error("Changed catalog files must prove a signed release.");
    return proof;
  }

  // A full code change installs the verifier on a branch without a
  // publication history. Anchor it to v3, with or without its signature.
  const read = (path) => JSON.parse(runGit(root, ["show", sourceCommit + ":" + path]));
  const source = read(CATALOG_SOURCE_PATH);
  const ledger = read(CATALOG_IDENTITIES_PATH);
  if (JSON.stringify(catalogIdentities(source)) !== JSON.stringify(ledger)) {
    throw new Error("Initial catalog identity ledger differs from the baseline.");
  }
  const published = publishedCatalogAtCommit({ repositoryRoot: root, commit: sourceCommit, git: runGit });
  const verified = await verifyPublishedCatalog(published, {
    catalogTrust,
    projectNext: (release, previous) => projectCatalogManifestFromSource(source, { release, previous }),
  });
  if (verified.versions.length !== 3 || verified.unpublishedChanges !== false) {
    throw new Error("Initial catalog differs from the pinned version 3 baseline.");
  }
  return catalogPublicationProof(verified);
}

/**
 * A feed-only candidate's generated site must serve exactly the feed its
 * commit verifies: the same files, versions and bytes, and no block when the
 * feed is still empty. The staging guard proves the block's provenance.
 */
function assertSiteServesCatalogFeed(site, catalogProof) {
  if (catalogProof === null) return;
  const block = Object.hasOwn(site.manifest, "catalogFeed") ? site.manifest.catalogFeed : null;
  const served = block === null
    ? []
    : Array.isArray(block?.files)
      ? block.files.map((row) => ({ path: row?.path, version: row?.version, sha256: row?.sha256 }))
      : null;
  if (JSON.stringify(served) !== JSON.stringify(catalogProof.feed)
      || (block !== null && block.latestVersion !== catalogProof.latestVersion)) {
    throw new Error(
      "Generated web-release site does not serve the candidate's verified catalog feed.",
    );
  }
}

/**
 * Proves the committed candidate differs from its declared deployed base only
 * in the public-site closure or the release controls that protect that closure.
 */
export function inspectWebReleaseScope({
  repositoryRoot,
  baseCommit: baseRef,
  sourceCommit: sourceRef = "HEAD",
  git = runGit,
  installerOnly = false,
  coordinatedModelRelease = false,
}) {
  const root = resolve(repositoryRoot);
  ensureCleanCandidate(root, git);
  const baseCommit = resolveGitCommit(root, baseRef, "Web-only release base", git);
  const sourceCommit = resolveGitCommit(
    root,
    sourceRef,
    "Web-only release candidate",
    git,
  );
  assertBaseIsAncestor(root, baseCommit, sourceCommit);
  try {
    git(root, ["diff", "--check", `${baseCommit}..${sourceCommit}`]);
  } catch {
    throw new Error("Web-only release candidate has whitespace errors.");
  }
  const changes = parseNameStatus(git(
    root,
    ["diff", "--name-status", "-z", `${baseCommit}..${sourceCommit}`],
  ));
  if (changes.length === 0 && !installerOnly) {
    throw new Error("Web-only release candidate has no committed changes.");
  }
  if (installerOnly && coordinatedModelRelease) {
    throw new Error("Installer-only and coordinated model releases are mutually exclusive.");
  }
  if (installerOnly && changes.some(change => change.status !== "M"
      || !INSTALLER_ONLY_CONTROL_PATHS.has(change.path))) {
    throw new Error("Installer-only release changed source outside its release controls.");
  }
  const allowed = path => isAllowedWebReleasePath(path)
    || (coordinatedModelRelease && COORDINATED_PUBLIC_CATALOG_CONTROL_PATHS.has(path));
  const unsupported = changes.find((change) =>
    !allowed(change.path)
      || (change.from !== undefined && !allowed(change.from)),
  );
  if (unsupported) {
    throw new Error(
      `Web-only release candidate changed an unsupported path: ${unsupported.path}`,
    );
  }
  assertCatalogPublicationScope(changes);
  // A rename away from any paired path is still a change to it, so the pairing
  // checks read both sides of every change.
  const touchedPaths = new Set(changes.flatMap((change) =>
    change.from === undefined ? [change.path] : [change.path, change.from],
  ));
  assertCanonicalMirrorPairing(touchedPaths, I18N_CANONICAL_PATH, [I18N_BROWSER_MIRROR_PATH]);
  if (touchedPaths.has(I18N_CANONICAL_PATH)) {
    assertI18nCatalogScope({ repositoryRoot: root, baseCommit, sourceCommit, git });
  }
  if (coordinatedModelRelease) {
    if (!changes.some(change => change.path === COORDINATED_PUBLIC_CATALOG_PATH && ["A", "M"].includes(change.status))
        || !changes.some(change => change.path === MODEL_CATALOG_BROWSER_MIRROR_PATH && change.status === "M")
        || [MODEL_CATALOG_CANONICAL_PATH, MODEL_CATALOG_GENERATED_PATH, CATALOG_IDENTITIES_PATH,
          TELEMETRY_SHARED_MIRROR_PATH].some(path => touchedPaths.has(path))) {
      throw new Error("A coordinated model release requires its descriptor and public mirror only for the catalog change.");
    }
  } else if (touchedPaths.has(MODEL_CATALOG_BROWSER_MIRROR_PATH)
      || touchedPaths.has(COORDINATED_PUBLIC_CATALOG_PATH)) {
    throw new Error("A retained coordinated public model catalog can advance only with another coordinated release.");
  }
  const catalogStateChanged = touchedPaths.has(CATALOG_SOURCE_PATH) || touchedPaths.has(CATALOG_IDENTITIES_PATH);
  if (catalogStateChanged && !changes.some((change) => change.status === "A"
      && catalogPublishedRecord(change.path)?.kind === "envelope")) {
    throw new Error("Web-only release changed catalog source or identities without an added signed envelope.");
  }
  if (changes.some((change) => change.path === "package.json")) {
    assertPackageJsonScope({
      repositoryRoot: root,
      baseCommit,
      sourceCommit,
      git,
    });
  }
  return Object.freeze({
    baseCommit,
    sourceCommit,
    changes,
    sha256: sha256(JSON.stringify(changes)),
  });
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

function expectedOutputDirectory(repositoryRoot) {
  return resolve(repositoryRoot, WEB_RELEASE_OUTPUT_DIRECTORY);
}

function expectedManifestPath(repositoryRoot) {
  return join(expectedOutputDirectory(repositoryRoot), "release-site-manifest.json");
}

function expectedReceiptPath(repositoryRoot) {
  return resolve(repositoryRoot, ".release-build", "web-release-receipt.json");
}

function assertReceiptPath(repositoryRoot, receiptPath) {
  if (!isAbsolute(receiptPath)) {
    throw new TypeError("Web-only release receipt path must be absolute.");
  }
  const releaseBuild = resolve(repositoryRoot, ".release-build");
  const receipt = resolve(receiptPath);
  const output = expectedOutputDirectory(repositoryRoot);
  if (!pathWithin(releaseBuild, receipt) || pathWithin(output, receipt)) {
    throw new TypeError(
      "Web-only release receipt must live under .release-build but outside the deployable asset directory.",
    );
  }
  return receipt;
}

function validSourceProvenance(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    && value.repositoryCommit === null
    && value.root === "apps/web/public"
    && Array.isArray(value.files)
    && value.files.length > 0
    && /^[a-f0-9]{64}$/u.test(value.sha256);
}

// Installer-only admission preserves the entire tracked generator dependency
// closure, not only its entrypoint. The four controls below are not imported by
// the generator; every other tracked blob and mode remains bound to the base.
const INSTALLER_ONLY_CONTROL_PATHS = new Set([
  "scripts/web-release-lane.js", "scripts/prepare-web-release.js",
  "test/web-release-lane.test.js", "docs/runbooks/2026-08-17-web-only-release.md",
]);
const INSTALLER_ONLY_INPUT_KEYS = ["previousReceipt", "previousSiteManifest",
  "previousInstallerManifest", "candidateInstallerManifest"];
const INSTALLER_ONLY_HTML_PATHS = new Set(["index.html", "community.html", "404.html", "docs.html"]);

function exactKeys(value, keys) {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

function hasCoordinatedModelCatalog(repositoryRoot, commit, git) {
  return git(repositoryRoot, ["ls-tree", "--name-only", commit, "--", COORDINATED_PUBLIC_CATALOG_PATH]).trim()
    === COORDINATED_PUBLIC_CATALOG_PATH;
}

function verifiedCoordinatedCatalog({ repositoryRoot, sourceCommit, git }) {
  if (!hasCoordinatedModelCatalog(repositoryRoot, sourceCommit, git)) return null;
  const projected = readCoordinatedPublicCatalogProjection({
    repositoryRoot,
    descriptorText: blobAtCommit(repositoryRoot, sourceCommit, COORDINATED_PUBLIC_CATALOG_PATH, git),
    git,
  });
  if (projected.sourceText !== blobAtCommit(repositoryRoot, sourceCommit, MODEL_CATALOG_BROWSER_MIRROR_PATH, git)) {
    throw new Error("Coordinated public model catalog differs from the tagged product projection.");
  }
  return projected;
}

async function pinnedBytes(spec, maximumBytes = 512 * 1024) {
  if (!exactKeys(spec, ["path", "sha256"]) || !isAbsolute(spec.path ?? "")
      || !/^[a-f0-9]{64}$/u.test(spec.sha256 ?? "")) {
    throw new Error("Installer-only input requires an absolute path and exact SHA-256.");
  }
  const before = await regularFile(spec.path, "Installer-only input");
  if (before.nlink !== 1 || before.size < 1 || before.size > maximumBytes) {
    throw new Error("Installer-only input has unsupported links or size.");
  }
  const handle = await open(spec.path, constants.O_RDONLY | constants.O_NOFOLLOW);
  let bytes;
  try {
    const opened = await handle.stat();
    if (opened.ino !== before.ino || opened.dev !== before.dev) throw new Error("Installer-only input changed.");
    const chunks = []; let length = 0;
    for await (const chunk of handle.createReadStream({ autoClose: false })) {
      length += chunk.length;
      if (length > before.size) throw new Error("Installer-only input grew.");
      chunks.push(chunk);
    }
    bytes = Buffer.concat(chunks);
    const after = await handle.stat(); const named = await lstat(spec.path);
    if (named.ino !== before.ino || named.dev !== before.dev || named.isSymbolicLink()
        || after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs
        || bytes.length !== before.size || sha256(bytes) !== spec.sha256) {
      throw new Error("Installer-only input does not match its pinned bytes.");
    }
  } finally { await handle.close(); }
  return bytes;
}

export async function readInstallerOnlyWebProof(path, digest) {
  const value = JSON.parse((await pinnedBytes({ path, sha256: digest })).toString("utf8"));
  if (!exactKeys(value, INSTALLER_ONLY_INPUT_KEYS)) throw new Error("Installer-only proof has unsupported fields.");
  return value;
}

export async function readCoordinatedModelReleaseManifest(path, digest) {
  return (await pinnedBytes({ path, sha256: digest }, 128 * 1024)).toString("utf8");
}

/**
 * Match the public mirror to the released product commit and the website's
 * four verified downloads to that same release's canonical GitHub manifest.
 * Receipt replay streams only the small manifest. The site builder streams
 * each installer, and the typed asset stager independently pins all site bytes.
 */
export async function verifyWebReleaseCoordinatedModelCatalogProof({
  repositoryRoot,
  scope,
  site,
  releaseManifestText,
  git = runGit,
  verifyPublishedManifest = verifyPublishedInstallerRemote,
}) {
  const projection = verifiedCoordinatedCatalog({ repositoryRoot, sourceCommit: scope.sourceCommit, git });
  const release = site.manifest.electronRelease;
  const publicCatalogPath = MODEL_CATALOG_BROWSER_MIRROR_PATH.split("/").at(-1);
  const sourceFile = site.manifest.source.files.find(({ path }) => path === publicCatalogPath);
  const generatedFile = site.manifest.files?.find(({ path }) => path === publicCatalogPath);
  if (projection === null || typeof releaseManifestText !== "string"
      || Buffer.byteLength(releaseManifestText) > 128 * 1024
      || sha256(releaseManifestText) !== projection.releaseManifestSha256
      || release?.version !== projection.version || release?.publishedInstallersVerified !== true
      || ![sourceFile, generatedFile].every(file => file?.sha256 === projection.sha256
        && file.bytes === projection.byteLength)) {
    throw new Error("Coordinated model release differs from its pinned catalog or publication evidence.");
  }
  const directory = await mkdtemp(join(tmpdir(), "web-coordinated-model-release-"));
  try {
    const manifestPath = join(directory, "release-manifest.json");
    await writeFile(manifestPath, releaseManifestText, { flag: "wx", mode: 0o600 });
    // Reconstruct the exact expected site metadata from the canonical asset.
    // Publication evidence comes from the normal builder and the HTTPS read
    // below, not this local metadata comparison.
    const expected = await readPublishedElectronSiteRelease({
      manifestPath,
      approvedManifestSha256: projection.releaseManifestSha256,
      buildNumber: release.buildNumber,
      verifyPublishedInstaller: async ({ expectedBytes, expectedSha256 }) =>
        ({ bytes: expectedBytes, sha256: expectedSha256 }),
    });
    if (expected.sourceRevision !== projection.sourceCommit
        || ["version", "buildNumber", "publishedInstallersVerified", "verificationScope", "downloads"]
          .some(key => JSON.stringify(expected[key]) !== JSON.stringify(release[key]))) {
      throw new Error("Coordinated public catalog and site downloads refer to different product releases.");
    }
    const result = await verifyPublishedManifest({
      installerUrl: `https://github.com/adamallcock/tibotattle/releases/download/${projection.tag}/release-manifest.json`,
      expectedBytes: Buffer.byteLength(releaseManifestText),
      expectedSha256: projection.releaseManifestSha256,
    });
    if (result.bytes !== Buffer.byteLength(releaseManifestText) || result.sha256 !== projection.releaseManifestSha256) {
      throw new Error("Coordinated model release manifest does not match the public GitHub asset.");
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
  return Object.freeze({ sourceCommit: projection.sourceCommit, version: projection.version, sha256: projection.sha256 });
}

async function boundSiteBytes(directory, manifest) {
  if (!Array.isArray(manifest.files) || manifest.files.length < 1 || manifest.files.length > 500) {
    throw new Error("Installer-only site file set is invalid.");
  }
  const result = new Map();
  for (const file of manifest.files) {
    if (!exactKeys(file, ["path", "bytes", "sha256"]) || !safeRelativePath(file.path)
        || result.has(file.path) || !Number.isSafeInteger(file.bytes) || file.bytes < 1
        || file.bytes > 16 * 1024 * 1024) throw new Error("Installer-only site file is invalid.");
    const bytes = await pinnedBytes({ path: resolve(directory, file.path), sha256: file.sha256 }, 16 * 1024 * 1024);
    if (bytes.length !== file.bytes) throw new Error("Installer-only site byte count differs.");
    result.set(file.path, bytes);
  }
  // The directory must contain precisely the listed assets and its manifest.
  const { readdir } = await import("node:fs/promises");
  const actual = [];
  async function visit(path, prefix = "") {
    for (const entry of await readdir(path, { withFileTypes: true })) {
      const name = `${prefix}${entry.name}`;
      if (entry.isDirectory()) await visit(join(path, entry.name), `${name}/`);
      else if (entry.isFile()) actual.push(name);
      else throw new Error("Installer-only site contains a non-regular entry.");
    }
  }
  await visit(directory);
  if (JSON.stringify(actual.sort()) !== JSON.stringify([...result.keys(), "release-site-manifest.json"].sort())) {
    throw new Error("Installer-only site contains an unexpected file set.");
  }
  return result;
}

export async function preflightInstallerOnlyWebProof({ repositoryRoot, scope, proof, git = runGit }) {
  const actualScope = inspectWebReleaseScope({ repositoryRoot, baseCommit: scope.baseCommit, installerOnly: true, git });
  if (scope.sourceCommit !== actualScope.sourceCommit || scope.sha256 !== actualScope.sha256
      || JSON.stringify(scope.changes) !== JSON.stringify(actualScope.changes)) {
    throw new Error("Installer-only scope does not match the committed candidate.");
  }
  const proofKeys = Object.keys(proof ?? {}).filter(key => key !== "generatorInputsSha256");
  if (!exactKeys(Object.fromEntries(proofKeys.map(key => [key, proof[key]])), INSTALLER_ONLY_INPUT_KEYS)
      || (Object.hasOwn(proof, "generatorInputsSha256") && !/^[a-f0-9]{64}$/u.test(proof.generatorInputsSha256))) {
    throw new Error("Installer-only proof has unsupported fields.");
  }
  if (scope.changes.some(change => change.status !== "M" || !INSTALLER_ONLY_CONTROL_PATHS.has(change.path))) {
    throw new Error("Installer-only release changed source outside its release controls.");
  }
  const trackedInputs = commit => git(repositoryRoot, ["ls-tree", "-r", commit]).split("\n")
    .filter(row => row && !INSTALLER_ONLY_CONTROL_PATHS.has(row.split("\t")[1])).join("\n");
  const inputs = trackedInputs(scope.baseCommit);
  if (inputs !== trackedInputs(scope.sourceCommit)) throw new Error("Installer-only generator input closure changed.");
  const generatorInputsSha256 = sha256(inputs);
  if (proof.generatorInputsSha256 !== undefined && proof.generatorInputsSha256 !== generatorInputsSha256) {
    throw new Error("Installer-only generator input pin differs.");
  }
  const raw = {};
  for (const key of INSTALLER_ONLY_INPUT_KEYS) raw[key] = await pinnedBytes(proof[key]);
  const prior = JSON.parse(raw.previousReceipt.toString("utf8"));
  const previous = JSON.parse(raw.previousSiteManifest.toString("utf8"));
  if (prior.schemaVersion !== WEB_RELEASE_RECEIPT_SCHEMA || !["web-only", "installer-only"].includes(prior.kind)
      || prior.sourceCommit !== scope.baseCommit || !PUBLIC_RELEASE_SOURCE_COMMIT_PATTERN.test(prior.baseCommit ?? "")
      || !Array.isArray(prior.sourceDiff?.changes) || !/^[a-f0-9]{64}$/u.test(prior.sourceDiff?.sha256 ?? "")
      || prior.site?.manifestPath !== WEB_RELEASE_MANIFEST_PATH
      || prior.site?.manifestSha256 !== proof.previousSiteManifest.sha256
      || JSON.stringify(prior.site.source) !== JSON.stringify(previous.source)) {
    throw new Error("Installer-only predecessor receipt does not match the deployed base and site.");
  }
  if (!validSourceProvenance(previous.source)
      || previous.electronRelease?.publishedInstallersVerified !== true
      || JSON.stringify(previous.electronRelease.verificationScope) !== '["pinned-release-manifest","published-installer-bytes"]') {
    throw new Error("Installer-only predecessor lacks verified published installer evidence.");
  }
  const priorScope = inspectWebReleaseScope({ repositoryRoot, baseCommit: prior.baseCommit,
    sourceCommit: prior.sourceCommit, installerOnly: prior.kind === "installer-only", git });
  if (priorScope.sha256 !== prior.sourceDiff.sha256
      || JSON.stringify(priorScope.changes) !== JSON.stringify(prior.sourceDiff.changes)) {
    throw new Error("Installer-only predecessor receipt does not match its committed source diff.");
  }
  await boundSiteBytes(dirname(proof.previousSiteManifest.path), previous);
  return { raw, previous, generatorInputsSha256 };
}

export async function verifyInstallerOnlyWebProof({
  repositoryRoot, scope, proof, site, git = runGit, catalogTrust = PRODUCTION_CATALOG_TRUST,
}) {
  const { raw, previous, generatorInputsSha256 } = await preflightInstallerOnlyWebProof({ repositoryRoot, scope, proof, git });
  const candidate = site.manifest;
  for (const manifest of [previous, candidate]) {
    const keys = ["schemaVersion", "electronRelease", "source", "site", "files"];
    if (manifest && Object.hasOwn(manifest, "catalogFeed")) keys.push("catalogFeed");
    if (!exactKeys(manifest, keys)
        || manifest.schemaVersion !== PUBLIC_RELEASE_MANIFEST_SCHEMA
        || manifest.electronRelease?.publishedInstallersVerified !== true
        || JSON.stringify(manifest.electronRelease.verificationScope) !== '["pinned-release-manifest","published-installer-bytes"]') {
      throw new Error("Installer-only release requires verified published installer evidence.");
    }
  }
  // Installer updates must retain the exact catalog, including its provenance
  // and file digests. The regenerated manifests and bound site bytes below
  // independently verify the feed against the published catalog.
  if (Object.hasOwn(previous, "catalogFeed") !== Object.hasOwn(candidate, "catalogFeed")
      || (Object.hasOwn(previous, "catalogFeed")
        && (previous.catalogFeed === null || typeof previous.catalogFeed !== "object"
          || Array.isArray(previous.catalogFeed)
          || JSON.stringify(previous.catalogFeed) !== JSON.stringify(candidate.catalogFeed)))) {
    throw new Error("Installer-only catalog feed changed.");
  }
  if (JSON.stringify(candidate.source) !== JSON.stringify(previous.source)
      || JSON.stringify(candidate.site) !== JSON.stringify(previous.site)) {
    throw new Error("Installer-only public source, site or social metadata changed.");
  }
  const version = value => /^\d+\.\d+\.\d+$/u.test(value ?? "") ? value.split(".").map(Number) : null;
  const oldVersion = version(previous.electronRelease.version), newVersion = version(candidate.electronRelease.version);
  const newer = oldVersion && newVersion && newVersion.some((value, index) =>
    value > oldVersion[index] && newVersion.slice(0, index).every((prefix, offset) => prefix === oldVersion[offset]));
  if (!newer || !/^\d{10}$/u.test(previous.electronRelease.buildNumber ?? "")
      || !/^\d{10}$/u.test(candidate.electronRelease.buildNumber ?? "")
      || candidate.electronRelease.buildNumber <= previous.electronRelease.buildNumber) {
    throw new Error("Installer-only release requires a newer version and build.");
  }
  const previousDirectory = dirname(proof.previousSiteManifest.path);
  const currentDirectory = dirname(site.manifestPath);
  const previousFiles = await boundSiteBytes(previousDirectory, previous);
  const currentFiles = await boundSiteBytes(currentDirectory, candidate);
  if (JSON.stringify([...previousFiles.keys()].sort()) !== JSON.stringify([...currentFiles.keys()].sort())) {
    throw new Error("Installer-only release changed its generated file set.");
  }
  const temporary = await mkdtemp(join(tmpdir(), "web-installer-proof-"));
  try {
    for (const [label, manifest, spec, files, original] of [
      ["previous", previous, proof.previousInstallerManifest, previousFiles, raw.previousSiteManifest],
      ["candidate", candidate, proof.candidateInstallerManifest, currentFiles, await readFile(site.manifestPath)],
    ]) {
      const output = join(temporary, label);
      await buildPublicReleaseSite({ output, source: await realpath(join(repositoryRoot, "apps/web/public")),
        siteUrl: manifest.site.canonicalUrl, releaseNotesUrl: manifest.site.releaseNotesUrl,
        privacyUrl: manifest.site.privacyUrl, securityUrl: manifest.site.securityUrl, supportUrl: manifest.site.supportUrl,
        socialImage: join(previousDirectory, manifest.site.socialPreview.path),
        electronPublishedManifest: spec.path, electronPublishedManifestSha256: spec.sha256,
        electronPublishedBuildNumber: manifest.electronRelease.buildNumber,
      }, { catalogTrust, verifyPublishedInstaller: async value => ({ bytes: value.expectedBytes, sha256: value.expectedSha256 }) });
      // Counterfactual regeneration is deterministic comparison, never evidence
      // of a network read. Mandatory HTTPS proof follows the comparison.
      const rebuilt = await readFile(join(output, "release-site-manifest.json"));
      if (!rebuilt.equals(original)) throw new Error(`Installer-only ${label} manifest differs from exact regeneration.`);
      const rebuiltFiles = await boundSiteBytes(output, JSON.parse(rebuilt));
      for (const [path, bytes] of files) {
        if (!rebuiltFiles.get(path)?.equals(bytes)) throw new Error(`Installer-only ${label} asset differs from exact regeneration.`);
      }
    }
    for (const [path, bytes] of previousFiles) {
      if (!bytes.equals(currentFiles.get(path)) && !INSTALLER_ONLY_HTML_PATHS.has(path)) {
        throw new Error("Installer-only release changed an asset outside generated download HTML.");
      }
    }
  } finally { await rm(temporary, { recursive: true, force: true }); }
  // This public boundary is also called by receipt issuance and deployment.
  // Never accept an asserted manifest flag or the offline comparison callback
  // as publication evidence: stream all four candidate HTTPS assets again.
  const published = await readPublishedElectronSiteRelease({
    manifestPath: proof.candidateInstallerManifest.path,
    approvedManifestSha256: proof.candidateInstallerManifest.sha256,
    buildNumber: candidate.electronRelease.buildNumber,
    verifyPublishedInstaller: verifyPublishedInstallerRemote,
  });
  for (const key of ["version", "buildNumber", "publishedInstallersVerified", "verificationScope", "downloads"]) {
    if (JSON.stringify(published[key]) !== JSON.stringify(candidate.electronRelease[key])) {
      throw new Error("Installer-only publication bytes do not match the generated release.");
    }
  }
  return { ...Object.fromEntries(INSTALLER_ONLY_INPUT_KEYS.map(key => [key, proof[key]])), generatorInputsSha256 };
}

async function releaseManifestForCandidate({ repositoryRoot }) {
  const manifestPath = expectedManifestPath(repositoryRoot);
  await regularFile(manifestPath, "Generated web-release manifest");
  const manifestBytes = await readFile(manifestPath);
  let manifest;
  try {
    manifest = JSON.parse(manifestBytes.toString("utf8"));
  } catch {
    throw new Error("Generated web-release manifest is not valid JSON.");
  }
  if (manifest?.schemaVersion !== PUBLIC_RELEASE_MANIFEST_SCHEMA
      || !validSourceProvenance(manifest.source)
      || (manifest.electronRelease && manifest.electronRelease.publishedInstallersVerified !== true)) {
    throw new Error(
      "Generated web-release manifest is not bound to the selected public source closure.",
    );
  }
  return {
    manifest,
    manifestPath,
    manifestSha256: sha256(manifestBytes),
  };
}

export async function writeWebReleaseReceipt({
  repositoryRoot,
  scope,
  receiptPath = expectedReceiptPath(repositoryRoot),
  replace = false,
  preparedAt = new Date().toISOString(),
  installerOnlyProof = null,
  coordinatedModelManifest = null,
  git = runGit,
  catalogTrust = PRODUCTION_CATALOG_TRUST,
}) {
  if (scope === null || typeof scope !== "object"
      || !PUBLIC_RELEASE_SOURCE_COMMIT_PATTERN.test(scope.baseCommit ?? "")
      || !PUBLIC_RELEASE_SOURCE_COMMIT_PATTERN.test(scope.sourceCommit ?? "")
      || !Array.isArray(scope.changes)
      || !/^[a-f0-9]{64}$/u.test(scope.sha256 ?? "")) {
    throw new TypeError("Web-only release receipt requires a verified candidate scope.");
  }
  const repository = resolve(repositoryRoot);
  if (installerOnlyProof !== null && coordinatedModelManifest !== null) {
    throw new Error("Installer-only and coordinated model releases are mutually exclusive.");
  }
  const target = assertReceiptPath(repository, receiptPath);
  await verifyWebReleaseI18nProof({ repositoryRoot: repository, scope, git });
  const catalogProof = await verifyWebReleaseCatalogPublicationProof({
    repositoryRoot: repository,
    scope,
    git,
    catalogTrust,
  });
  if (coordinatedModelManifest === null) {
    verifiedCoordinatedCatalog({ repositoryRoot: repository, sourceCommit: scope.sourceCommit, git });
  }
  let existing = null;
  try {
    existing = await lstat(target);
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
  if (existing && (!existing.isFile() || existing.isSymbolicLink())) {
    throw new Error("Web-only release receipt path is not a safe regular file.");
  }
  if (existing && !replace) {
    throw new Error("Web-only release receipt already exists; pass --replace-receipt to replace it.");
  }
  const site = await releaseManifestForCandidate({
    repositoryRoot: repository,
  });
  if (installerOnlyProof !== null && scope.sourceCommit !== resolveGitCommit(repository, "HEAD", "Installer-only candidate", git)) {
    throw new Error("Installer-only receipt issuance requires the checked-out candidate commit.");
  }
  const installerOnly = installerOnlyProof === null ? null
    : await verifyInstallerOnlyWebProof({ repositoryRoot: repository, scope, proof: installerOnlyProof, site, git, catalogTrust });
  if (coordinatedModelManifest !== null) {
    const actual = inspectWebReleaseScope({ repositoryRoot: repository, baseCommit: scope.baseCommit,
      sourceCommit: scope.sourceCommit, coordinatedModelRelease: true, git });
    if (actual.sha256 !== scope.sha256 || scope.sourceCommit !== resolveGitCommit(repository, "HEAD", "Coordinated model candidate", git)) {
      throw new Error("Coordinated model release requires the exact checked-out candidate scope.");
    }
    await verifyWebReleaseCoordinatedModelCatalogProof({
      repositoryRoot: repository, scope, site, releaseManifestText: coordinatedModelManifest, git,
    });
  }
  assertSiteServesCatalogFeed(site, catalogProof);
  const receipt = {
    schemaVersion: WEB_RELEASE_RECEIPT_SCHEMA,
    kind: coordinatedModelManifest !== null ? "coordinated-model-release"
      : installerOnly === null ? "web-only" : "installer-only",
    ...(coordinatedModelManifest === null ? {} : { coordinatedModelManifest }),
    ...(installerOnly === null ? {} : { installerOnly }),
    preparedAt,
    baseCommit: scope.baseCommit,
    sourceCommit: scope.sourceCommit,
    sourceDiff: {
      sha256: scope.sha256,
      changes: scope.changes,
    },
    site: {
      manifestPath: WEB_RELEASE_MANIFEST_PATH,
      manifestSha256: site.manifestSha256,
      source: site.manifest.source,
      ...(site.manifest.installer
        ? {
          installer: {
            url: site.manifest.installer.url,
            version: site.manifest.installer.version,
            sha256: site.manifest.installer.sha256,
          },
        }
        : {}),
    },
  };
  await mkdir(dirname(target), { recursive: true, mode: 0o755 });
  await writeFile(target, `${JSON.stringify(receipt, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o644,
  });
  return Object.freeze({ path: target, receipt });
}

async function readReceipt(receiptPath) {
  await regularFile(receiptPath, "Web-only release receipt");
  try {
    return JSON.parse(await readFile(receiptPath, "utf8"));
  } catch {
    throw new Error("Web-only release receipt is not valid JSON.");
  }
}

/**
 * Re-check the receipt at deployment time. This intentionally repeats the
 * Git-scope check: a receipt is evidence, not permission to deploy a later
 * branch tip that happens to reuse its generated files.
 */
export async function verifyWebReleaseReceipt({
  repositoryRoot,
  receiptPath = expectedReceiptPath(repositoryRoot),
  git = runGit,
  catalogTrust = PRODUCTION_CATALOG_TRUST,
}) {
  const repository = resolve(repositoryRoot);
  const target = assertReceiptPath(repository, receiptPath);
  const receipt = await readReceipt(target);
  const coordinated = receipt?.kind === "coordinated-model-release";
  if (receipt?.schemaVersion !== WEB_RELEASE_RECEIPT_SCHEMA
      || !["web-only", "installer-only", "coordinated-model-release"].includes(receipt.kind)
      || coordinated !== (typeof receipt.coordinatedModelManifest === "string")
      || (!coordinated && receipt.coordinatedModelManifest !== undefined)
      || !PUBLIC_RELEASE_SOURCE_COMMIT_PATTERN.test(receipt.baseCommit ?? "")
      || !PUBLIC_RELEASE_SOURCE_COMMIT_PATTERN.test(receipt.sourceCommit ?? "")
      || !Array.isArray(receipt?.sourceDiff?.changes)
      || !/^[a-f0-9]{64}$/u.test(receipt?.sourceDiff?.sha256 ?? "")
      || receipt?.site?.manifestPath !== WEB_RELEASE_MANIFEST_PATH
      || !/^[a-f0-9]{64}$/u.test(receipt?.site?.manifestSha256 ?? "")
      || !validSourceProvenance(receipt?.site?.source)) {
    throw new Error("Web-only release receipt has an unsupported shape.");
  }
  const scope = inspectWebReleaseScope({
    repositoryRoot: repository,
    baseCommit: receipt.baseCommit,
    sourceCommit: receipt.sourceCommit,
    installerOnly: receipt.kind === "installer-only",
    coordinatedModelRelease: coordinated,
    git,
  });
  if (scope.sha256 !== receipt.sourceDiff.sha256
      || JSON.stringify(scope.changes) !== JSON.stringify(receipt.sourceDiff.changes)) {
    throw new Error("Web-only release receipt no longer matches the candidate diff.");
  }
  await verifyWebReleaseI18nProof({ repositoryRoot: repository, scope, git });
  if (!coordinated) {
    verifiedCoordinatedCatalog({ repositoryRoot: repository, sourceCommit: scope.sourceCommit, git });
  }
  const catalogProof = await verifyWebReleaseCatalogPublicationProof({
    repositoryRoot: repository,
    scope,
    git,
    catalogTrust,
  });
  const site = await releaseManifestForCandidate({
    repositoryRoot: repository,
  });
  assertSiteServesCatalogFeed(site, catalogProof);
  if (site.manifestSha256 !== receipt.site.manifestSha256
      || JSON.stringify(site.manifest.source) !== JSON.stringify(receipt.site.source)) {
    throw new Error("Web-only release receipt no longer matches the generated site.");
  }
  if (receipt.kind === "installer-only") {
    if (!receipt.installerOnly?.generatorInputsSha256) throw new Error("Installer-only receipt is missing its proof.");
    await verifyInstallerOnlyWebProof({ repositoryRoot: repository, scope, proof: receipt.installerOnly, site, git, catalogTrust });
  } else if (receipt.installerOnly !== undefined) throw new Error("Ordinary web release cannot carry installer-only proof.");
  if (coordinated) {
    await verifyWebReleaseCoordinatedModelCatalogProof({
      repositoryRoot: repository, scope, site, releaseManifestText: receipt.coordinatedModelManifest, git,
    });
  }
  return Object.freeze({ receipt, scope, site });
}
