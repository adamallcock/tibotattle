#!/usr/bin/env node

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  open,
  readFile,
  rename,
  unlink,
} from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { syncDirectory } from "../src/platform/owner-only-filesystem.js";

const SCRIPT_FILE = fileURLToPath(import.meta.url);
const REPO_ROOT = resolve(dirname(SCRIPT_FILE), "..");
const TELEMETRY_SOURCE_DIRECTORY = join(
  REPO_ROOT,
  "packages",
  "telemetry-contract",
  "src",
);

export const TELEMETRY_BROWSER_MIRROR_FILE = join(
  REPO_ROOT,
  "apps",
  "web",
  "public",
  "telemetry-shared.generated.js",
);
// Public identity vocabulary only; the full telemetry/admin mirror remains
// forbidden in public release assets.
export const PUBLIC_MODEL_BROWSER_MIRROR_FILE = join(
  REPO_ROOT, "apps", "web", "public", "model-catalog.generated.js",
);
export const COORDINATED_PUBLIC_CATALOG_PATH = "config/public-model-catalog-release.json";

const CANONICAL_MODULES = Object.freeze([
  Object.freeze({
    basename: "model-catalog.js",
    expectedImports: Object.freeze([]),
  }),
  // Ordered after the catalog it validates and after the public slice, so the
  // public model mirror carries the vocabulary alone.
  Object.freeze({
    basename: "model-catalog-contract.js",
    expectedImports: Object.freeze(["./model-catalog.js"]),
  }),
  Object.freeze({
    basename: "admin-model-history.js",
    expectedImports: Object.freeze(["./model-catalog.js"]),
    privateExports: Object.freeze([
      "PREVIOUS_ADMIN_MODEL_HISTORY_CATALOG_VERSION",
      "OLDER_ADMIN_MODEL_HISTORY_CATALOG_VERSION",
    ]),
  }),
  Object.freeze({
    basename: "constants.js",
    expectedImports: Object.freeze(["./model-catalog.js"]),
  }),
  Object.freeze({
    basename: "errors.js",
    expectedImports: Object.freeze([]),
    privateExports: Object.freeze(["telemetryContractFailure"]),
  }),
  Object.freeze({
    basename: "primitives.js",
    expectedImports: Object.freeze([
      "./constants.js",
      "./errors.js",
    ]),
    stripAllExports: true,
  }),
  Object.freeze({
    basename: "telemetry-v0.1.js",
    expectedImports: Object.freeze([
      "./model-catalog.js",
      "./constants.js",
      "./errors.js",
      "./primitives.js",
    ]),
  }),
  Object.freeze({
    basename: "telemetry-v0.2.js",
    expectedImports: Object.freeze([
      "./constants.js",
      "./errors.js",
      "./primitives.js",
      "./telemetry-v0.1.js",
    ]),
  }),
  Object.freeze({
    basename: "envelope.js",
    expectedImports: Object.freeze([
      "./constants.js",
      "./errors.js",
      "./primitives.js",
    ]),
  }),
  Object.freeze({
    basename: "upload.js",
    expectedImports: Object.freeze([
      "./constants.js",
      "./telemetry-v0.1.js",
      "./telemetry-v0.2.js",
    ]),
  }),
  Object.freeze({
    basename: "telemetry-v1.1.js",
    expectedImports: Object.freeze([
      "./constants.js", "./errors.js", "./primitives.js",
    ]),
  }),
  Object.freeze({
    basename: "telemetry-v1.1-domain.js",
    expectedImports: Object.freeze([
      "./errors.js", "./primitives.js", "./telemetry-v1.1.js",
    ]),
  }),
  Object.freeze({
    basename: "telemetry-v1.2.js",
    expectedImports: Object.freeze([
      "./constants.js", "./errors.js", "./primitives.js",
    ]),
  }),
  Object.freeze({
    basename: "telemetry-v1.2-domain.js",
    expectedImports: Object.freeze([
      "./errors.js", "./primitives.js", "./telemetry-v1.2.js",
    ]),
  }),
  Object.freeze({
    basename: "performance-histogram.js",
    expectedImports: Object.freeze([
      "./primitives.js", "./errors.js",
    ]),
  }),
  Object.freeze({
    basename: "telemetry-performance-v1.js",
    expectedImports: Object.freeze([
      "./errors.js", "./model-catalog.js", "./performance-histogram.js", "./primitives.js",
    ]),
  }),
]);

function stripCanonicalImports(source, {
  basename,
  expectedImports,
  privateExports = [],
  stripAllExports = false,
}) {
  assert.doesNotMatch(
    source,
    /[\r\u2028\u2029]/u,
    `${basename} contains a raw CR, U+2028 or U+2029`,
  );
  let body = source;
  const imports = [];
  while (body.startsWith("import ")) {
    const match = body.match(
      /^import\s+\{[\s\S]*?\}\s+from\s+"([^"]+)";\n*/u,
    );
    assert.ok(
      match,
      `${basename} must use only named static imports at the start of the file`,
    );
    imports.push(match[1]);
    body = body.slice(match[0].length);
  }
  assert.deepEqual(
    imports,
    expectedImports,
    `${basename} imports changed; review the browser mirror boundary`,
  );
  assert.doesNotMatch(
    body,
    /^\s*import\s/mu,
    `${basename} contains an unsupported nested import`,
  );
  if (stripAllExports) {
    body = body.replace(/^export\s+/gmu, "");
  } else {
    for (const name of privateExports) {
      const pattern = new RegExp(
        `^export (function|class|const|let|var) ${name}\\b`,
        "mu",
      );
      assert.match(
        body,
        pattern,
        `${basename} no longer exports expected private helper ${name}`,
      );
      body = body.replace(pattern, `$1 ${name}`);
    }
  }
  return body.trimEnd();
}

export async function buildTelemetryBrowserMirror({
  sourceDirectory = TELEMETRY_SOURCE_DIRECTORY,
  publicCatalogOnly = false,
} = {}) {
  const modules = publicCatalogOnly ? CANONICAL_MODULES.slice(0, 1) : CANONICAL_MODULES;
  const sources = await Promise.all(modules.map(
    async (descriptor) => Object.freeze({
      descriptor,
      source: await readFile(
        join(sourceDirectory, descriptor.basename),
        "utf8",
      ),
    }),
  ));
  return renderTelemetryBrowserMirror(sources);
}

function renderTelemetryBrowserMirror(sources) {
  const digest = createHash("sha256");
  for (const { descriptor, source } of sources) {
    digest.update(descriptor.basename, "utf8");
    digest.update("\0", "utf8");
    digest.update(source, "utf8");
    digest.update("\0", "utf8");
  }
  const sections = sources.map(({ descriptor, source }) => (
    `// ---- canonical: packages/telemetry-contract/src/${descriptor.basename} ----\n`
    + stripCanonicalImports(source, descriptor)
  ));
  return [
    "// @generated by scripts/generate-telemetry-browser-mirror.js",
    "// Do not edit this browser-served mirror directly.",
    `// Canonical SHA-256: ${digest.digest("hex")}`,
    "",
    ...sections,
    "",
  ].join("\n");
}

export function buildPublicModelCatalogMirror(options = {}) {
  return buildTelemetryBrowserMirror({ ...options, publicCatalogOnly: true });
}

/** The edge site can retain a public projection from a separately released product tree. */
export function readCoordinatedPublicCatalogProjection({
  repositoryRoot,
  descriptorText,
  git = (root, args) => execFileSync("/usr/bin/git", ["-C", root, ...args], {
    encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 512 * 1024,
  }),
}) {
  const descriptor = JSON.parse(descriptorText);
  const { version, sourceCommit, releaseManifestSha256 } = descriptor ?? {};
  assert.ok(Object.keys(descriptor ?? {}).length === 3
    && [version, sourceCommit, releaseManifestSha256].every(value => typeof value === "string")
    && /^\d{1,4}\.\d{1,4}\.\d{1,4}$/u.test(version ?? "")
    && /^[0-9a-f]{40}$/u.test(sourceCommit ?? "")
    && /^[0-9a-f]{64}$/u.test(releaseManifestSha256 ?? ""),
  "Invalid coordinated public model catalog descriptor");
  const tag = `v${version}`;
  let taggedCommit;
  try {
    taggedCommit = git(repositoryRoot, ["rev-parse", "--verify", `refs/tags/${tag}^{commit}`]).trim();
  } catch {
    throw new Error(`Missing product release tag ${tag}. Fetch the exact immutable tag before building the public catalog.`);
  }
  assert.equal(taggedCommit, sourceCommit, "Coordinated public model catalog release tag differs from its pinned source");
  const canonical = git(repositoryRoot, [
    "show", `${sourceCommit}:packages/telemetry-contract/src/model-catalog.js`,
  ]);
  const sourceText = renderTelemetryBrowserMirror([{ descriptor: CANONICAL_MODULES[0], source: canonical }]);
  assert.equal(sourceText, git(repositoryRoot, [
    "show", `${sourceCommit}:apps/web/public/model-catalog.generated.js`,
  ]), "Tagged product public model catalog is stale");
  return { version, tag, sourceCommit, releaseManifestSha256, ...immutableVerifiedMirrorRecord(sourceText) };
}

export async function checkTelemetryBrowserMirror({
  outputFile = TELEMETRY_BROWSER_MIRROR_FILE,
  sourceDirectory = TELEMETRY_SOURCE_DIRECTORY,
} = {}) {
  await readVerifiedTelemetryBrowserMirror({
    outputFile,
    sourceDirectory,
  });
  return true;
}

function immutableVerifiedMirrorRecord(sourceText) {
  assert.equal(typeof sourceText, "string", "Telemetry browser mirror must be text");
  return Object.freeze({
    sourceText,
    sha256: createHash("sha256").update(sourceText, "utf8").digest("hex"),
    byteLength: Buffer.byteLength(sourceText, "utf8"),
  });
}

/**
 * Verify one already-captured mirror string against the canonical source tree.
 *
 * The returned record deliberately contains a string rather than a Buffer: build
 * callers can retain and stage exactly these immutable bytes without retaining a
 * mutable view that a dependency could change after verification.
 */
export async function verifyTelemetryBrowserMirrorSource(sourceText, {
  sourceDirectory = TELEMETRY_SOURCE_DIRECTORY,
  buildMirror = buildTelemetryBrowserMirror,
} = {}) {
  assert.equal(typeof buildMirror, "function", "buildMirror must be a function");
  const expected = await buildMirror({ sourceDirectory });
  if (sourceText !== expected) {
    const error = new Error(
      "Telemetry browser mirror is stale; regenerate it without --check",
    );
    error.code = "TELEMETRY_BROWSER_MIRROR_STALE";
    throw error;
  }
  return immutableVerifiedMirrorRecord(sourceText);
}

/**
 * Read, verify, and capture the mirror exactly once for a shipping operation.
 */
export async function readVerifiedTelemetryBrowserMirror({
  outputFile = TELEMETRY_BROWSER_MIRROR_FILE,
  sourceDirectory = TELEMETRY_SOURCE_DIRECTORY,
  readSource = readFile,
  buildMirror = buildTelemetryBrowserMirror,
} = {}) {
  assert.equal(typeof readSource, "function", "readSource must be a function");
  const sourceText = await readSource(outputFile, "utf8");
  try {
    return await verifyTelemetryBrowserMirrorSource(sourceText, {
      sourceDirectory,
      buildMirror,
    });
  } catch (error) {
    if (error?.code === "TELEMETRY_BROWSER_MIRROR_STALE") {
      error.message = `${outputFile} is stale; regenerate it without --check`;
    }
    throw error;
  }
}

export async function writeTelemetryBrowserMirror({
  outputFile = TELEMETRY_BROWSER_MIRROR_FILE,
  sourceDirectory = TELEMETRY_SOURCE_DIRECTORY,
  buildMirror = buildTelemetryBrowserMirror,
} = {}) {
  const temporaryFile =
    `${outputFile}.${process.pid}.${randomUUID()}.tmp`;
  let handle = null;
  try {
    handle = await open(temporaryFile, "wx", 0o644);
    await handle.writeFile(
      await buildMirror({ sourceDirectory }),
      "utf8",
    );
    await handle.sync();
    await handle.close();
    handle = null;
    await rename(temporaryFile, outputFile);
    await syncDirectory(dirname(outputFile));
  } finally {
    if (handle !== null) {
      await handle.close().catch(() => {});
    }
    await unlink(temporaryFile).catch((error) => {
      if (error.code !== "ENOENT") throw error;
    });
  }
}

async function main() {
  const arguments_ = process.argv.slice(2);
  const check = arguments_.includes("--check");
  const unexpected = arguments_.filter((argument) => argument !== "--check");
  assert.deepEqual(unexpected, [], `unexpected arguments: ${unexpected.join(" ")}`);
  const descriptorText = await readFile(join(REPO_ROOT, COORDINATED_PUBLIC_CATALOG_PATH), "utf8")
    .catch(error => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
  const buildPublicMirror = descriptorText === null ? buildPublicModelCatalogMirror : () =>
    readCoordinatedPublicCatalogProjection({ repositoryRoot: REPO_ROOT, descriptorText }).sourceText;
  if (check) {
    await checkTelemetryBrowserMirror();
    await readVerifiedTelemetryBrowserMirror({
      outputFile: PUBLIC_MODEL_BROWSER_MIRROR_FILE,
      buildMirror: buildPublicMirror,
    });
    return;
  }
  await writeTelemetryBrowserMirror();
  await writeTelemetryBrowserMirror({
    outputFile: PUBLIC_MODEL_BROWSER_MIRROR_FILE,
    buildMirror: buildPublicMirror,
  });
}

if (process.argv[1] && resolve(process.argv[1]) === SCRIPT_FILE) {
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}
