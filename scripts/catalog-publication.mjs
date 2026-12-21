#!/usr/bin/env node
// Offline publication preparation and verification. Signing and deployment
// are separate owner operations. Production trust is pinned in code.
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { link, lstat, open, realpath, unlink } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

import { DEPLOYMENT_ENDPOINTS } from "../config/deployment-endpoints.js";
import {
  CATALOG_MAX_PAYLOAD_BYTES, CATALOG_MAX_VERSION, canonicalCatalogPayloadText, verifyCatalogEnvelope,
} from "@app-usagemonitor/telemetry-contract/catalog-manifest";
import { NODE_CATALOG_CRYPTO } from "../src/platform/catalog-manifest-crypto.js";
import { syncDirectory } from "../src/platform/owner-only-filesystem.js";
import { CATALOG_SOURCE_PATH, generateCatalog, projectCatalogManifestFromSource, validateCatalogSource } from "./lib/catalog-source.mjs";
import {
  CATALOG_FEED_CHANNEL, CATALOG_FEED_LATEST_PATH, CATALOG_FEED_MANIFEST_SCHEMA,
  CATALOG_PUBLISHED_DIRECTORY, CATALOG_PUBLISHED_FILE_MAX_BYTES,
  CatalogPublicationError, PRODUCTION_CATALOG_TRUST, catalogHasMeaningfulChange,
  catalogFeedFiles, catalogInstantPastBound, catalogNextRelease, catalogPublishedPath,
  catalogPublicationReview, createCatalogPromotionReceipt,
  catalogReleaseFields, readPublishedCatalog, readRegularText, verifyPublishedCatalog,
} from "./lib/catalog-published.mjs";

export { catalogPublicationReview };

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const SOURCE_MAX_BYTES = 4 * 1024 * 1024;
const LIVE_SITE = "release-site-manifest.json";
const LIVE_SITE_MAX_BYTES = 5 * 1024 * 1024;
const LIVE_TIMEOUT_MS = 15_000;
const UTF8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const SHA = /^[0-9a-f]{64}$/u;
const COMMIT = /^[0-9a-f]{40}$/u;
const INSTANT = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/u;
const FLAGS = Object.freeze({
  check: ["--published-only"], prepare: ["--version", "--projected-from-commit", "--activate-at"],
  review: ["--version"], accept: ["--version", "--envelope", "--review-digest"],
  promote: ["--version", "--review-digest"],
  preview: ["--out"], "verify-live": [],
});
const REQUIRED = Object.freeze({
  prepare: ["--version"], review: ["--version"],
  accept: ["--version", "--envelope", "--review-digest"], promote: ["--version", "--review-digest"], preview: ["--out"],
});
export const CATALOG_PUBLICATION_SYNOPSIS = "check [--published-only] | prepare --version N [--projected-from-commit HEX] [--activate-at UTC] | review --version N | accept --version N --envelope ABSOLUTE_PATH --review-digest SHA256 | promote --version N --review-digest SHA256 | preview --out ABSOLUTE_PATH | verify-live";

function fail(code, path, options) { throw new CatalogPublicationError(code, path, options); }
function usage(path) { return fail("CATALOG_PUBLICATION_USAGE", path); }
function validInstant(text) {
  return INSTANT.test(text) && Number.isFinite(Date.parse(text)) && new Date(text).toISOString().replace(".000Z", "Z") === text;
}
function sha(text) { return createHash("sha256").update(text, "utf8").digest("hex"); }

export function parseCatalogPublicationArgs(argv) {
  if (!Array.isArray(argv) || !Object.hasOwn(FLAGS, argv[0])) usage("argv");
  const mode = argv[0];
  const values = new Map();
  for (let i = 1; i < argv.length; i++) {
    const flag = argv[i];
    if (!FLAGS[mode].includes(flag) || values.has(flag)) usage("argv");
    if (flag === "--published-only") { values.set(flag, true); continue; }
    const value = argv[++i];
    if (typeof value !== "string" || !value || value.startsWith("--") || value.includes("\0")) usage(flag);
    values.set(flag, value);
  }
  for (const flag of REQUIRED[mode] ?? []) if (!values.has(flag)) usage(flag);
  const args = { mode, publishedOnly: values.has("--published-only") };
  if (values.has("--version")) {
    const text = values.get("--version");
    const version = /^[1-9][0-9]{0,9}$/u.test(text) ? Number(text) : 0;
    if (version < 3 || version > CATALOG_MAX_VERSION) usage("--version");
    args.version = version;
  }
  for (const [flag, key] of [["--envelope", "envelope"], ["--out", "out"]]) {
    if (!values.has(flag)) continue;
    const value = values.get(flag);
    if (!isAbsolute(value) || resolve(value) !== value) usage(flag);
    args[key] = value;
  }
  if (values.has("--projected-from-commit")) {
    if (!COMMIT.test(values.get("--projected-from-commit"))) usage("--projected-from-commit");
    args.projectedFromCommit = values.get("--projected-from-commit");
  }
  if (values.has("--activate-at")) {
    if (!validInstant(values.get("--activate-at"))) usage("--activate-at");
    args.activateAt = values.get("--activate-at");
  }
  if (values.has("--review-digest")) {
    if (!SHA.test(values.get("--review-digest"))) usage("--review-digest");
    args.reviewDigest = values.get("--review-digest");
  }
  return Object.freeze(args);
}

function within(parent, child) {
  const rel = relative(parent, child);
  return rel === "" || (!rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel));
}

// Refuse symlinked ancestors, including a substituted repository or output
// directory. Inputs/outputs outside the checkout must have existing parents.
async function assertRealDirectory(path, label) {
  try {
    const meta = await lstat(path);
    if (!meta.isDirectory() || (meta.mode & 0o022) !== 0 || await realpath(path) !== path
        || (typeof process.getuid === "function" && meta.uid !== process.getuid())) {
      fail("CATALOG_PUBLICATION_DIRECTORY_INVALID", label);
    }
  } catch (error) {
    if (error instanceof CatalogPublicationError) throw error;
    fail("CATALOG_PUBLICATION_DIRECTORY_INVALID", label);
  }
}

async function externalPath(path, root, label) {
  await assertRealDirectory(dirname(path), label);
  const rootReal = await realpath(root);
  if (within(rootReal, path)) fail("CATALOG_PUBLICATION_INPUT_INVALID", label, { detail: "outside-repository-required" });
}

async function writeNew(path, text, label) {
  const dir = dirname(path);
  await assertRealDirectory(dir, label);
  const tmp = join(dir, `.catalog-publication-${randomUUID()}.tmp`);
  let handle;
  let created = false;
  let linked = false;
  let original;
  try {
    handle = await open(tmp, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | (fsConstants.O_NOFOLLOW ?? 0), 0o644);
    created = true;
    await handle.writeFile(text, "utf8");
    await handle.sync();
    original = await handle.stat();
    await handle.close();
    handle = null;
    try { await link(tmp, path); linked = true; }
    catch (error) {
      if (error?.code === "EEXIST") fail("CATALOG_PUBLICATION_EXISTS", label);
      throw error;
    }
  } finally {
    if (handle) await handle.close().catch(() => {});
    if (created) await unlink(tmp).catch((error) => { if (error?.code !== "ENOENT") throw error; });
  }
  try {
    const target = await lstat(path);
    if (!linked || !target.isFile() || target.nlink !== 1 || target.dev !== original.dev || target.ino !== original.ino) {
      fail("CATALOG_PUBLICATION_INPUT_INVALID", label, { detail: "changed" });
    }
    await syncDirectory(dir);
    return original;
  } catch (error) {
    if (linked) await rollbackWritten(path, original);
    throw error;
  }
}

async function loadSource(root) {
  await assertRealDirectory(join(root, "config/catalog"), CATALOG_SOURCE_PATH);
  const text = await readRegularText(join(root, CATALOG_SOURCE_PATH), {
    label: CATALOG_SOURCE_PATH, maxBytes: SOURCE_MAX_BYTES, code: "CATALOG_PUBLICATION_SOURCE_INVALID",
  });
  try { return validateCatalogSource(JSON.parse(text)); }
  catch { return fail("CATALOG_PUBLICATION_SOURCE_INVALID", CATALOG_SOURCE_PATH); }
}

function project(source, release, previous) {
  return projectCatalogManifestFromSource(source, { release, previous, display: source.display });
}

async function repository(context, publishedOnly = false) {
  const dir = join(context.root, CATALOG_PUBLISHED_DIRECTORY);
  await assertRealDirectory(dir, CATALOG_PUBLISHED_DIRECTORY);
  const published = await readPublishedCatalog({ directory: dir });
  if (!publishedOnly) await context.checkGenerated();
  const source = publishedOnly ? null : await loadSource(context.root);
  const verified = await verifyPublishedCatalog(published, {
    catalogTrust: context.trust,
    projectNext: source ? (release, previous) => project(source, release, previous) : null,
  });
  if (verified.versions.length < 3) fail("CATALOG_PUBLICATION_NOT_CONTIGUOUS", CATALOG_PUBLISHED_DIRECTORY);
  return { published, verified, source };
}

function payloadCapacity(bytes) {
  return { payloadLimitBytes: CATALOG_MAX_PAYLOAD_BYTES, remainingPayloadBytes: CATALOG_MAX_PAYLOAD_BYTES - bytes };
}

function receipt(mode, verified, extra = {}) {
  return {
    status: "ok", mode, ...extra, signedHighest: verified.signedHighest, latestVersion: verified.latestVersion,
    pending: [...verified.pending], unpublishedChanges: verified.unpublishedChanges,
    ...payloadCapacity(verified.versions.at(-1).payloadBytes),
    versions: verified.versions.map(({ version, digest, payloadBytes, keyId }) => ({ version, digest, payloadBytes, keyId })),
  };
}

function assertClock(release, now) {
  const reference = now();
  if (!Number.isFinite(reference) || Date.parse(release.publishedAt) > reference) {
    fail("CATALOG_PUBLICATION_PAYLOAD_INVALID", "release", { detail: "publishedAt" });
  }
  const bound = catalogInstantPastBound({
    registryObservedAt: release.compat.registryObservedAt, activateAt: release.activateAt,
  }, reference);
  if (bound) fail("CATALOG_PUBLICATION_PAYLOAD_INVALID", "release", { detail: bound });
}

async function rollbackWritten(path, original) {
  // Never remove a replacement or a file another process linked to.
  const current = await lstat(path).catch(() => null);
  if (current?.isFile() && current.nlink === 1 && current.dev === original.dev && current.ino === original.ino) {
    await unlink(path);
    await syncDirectory(dirname(path));
  }
}

async function writePublished(context, path, text) {
  const target = join(context.root, path);
  const original = await writeNew(target, text, path);
  try { return await repository(context); }
  catch (error) { await rollbackWritten(target, original); throw error; }
}

async function assertCommitProvenance(root, commit) {
  if (!commit) return;
  const options = { cwd: root, encoding: "utf8", timeout: 10_000, maxBuffer: SOURCE_MAX_BYTES + 1024,
    stdio: ["ignore", "pipe", "pipe"] };
  const git = (...args) => execFileSync("git", args, options);
  try {
    if (git("rev-parse", "--verify", `${commit}^{commit}`).trim() !== commit) throw new Error();
    git("merge-base", "--is-ancestor", commit, "refs/remotes/origin/main");
    const committed = git("show", `${commit}:${CATALOG_SOURCE_PATH}`);
    const working = await readRegularText(join(root, CATALOG_SOURCE_PATH), {
      label: CATALOG_SOURCE_PATH, maxBytes: SOURCE_MAX_BYTES, code: "CATALOG_PUBLICATION_SOURCE_INVALID",
    });
    if (committed !== working) throw new Error();
  } catch { fail("CATALOG_PUBLICATION_COMMIT_INVALID", "--projected-from-commit"); }
}

async function runPrepare(context, args) {
  const { verified, source } = await repository(context);
  if (verified.pending.length) fail("CATALOG_PUBLICATION_PENDING", CATALOG_PUBLISHED_DIRECTORY);
  const previous = verified.versions.at(-1);
  if (args.version !== previous.version + 1 || args.version < 4) fail("CATALOG_PUBLICATION_VERSION_INVALID", "--version");
  await assertCommitProvenance(context.root, args.projectedFromCommit);
  let release;
  try {
    release = catalogNextRelease({ previous: previous.manifest, previousDigest: previous.digest,
      registryObservedAt: source.registry.observedAt,
      publishedAt: new Date(context.now()).toISOString().replace(/\.\d{3}Z$/u, "Z"),
      activateAt: args.activateAt ?? null,
      projectedFromCommit: args.projectedFromCommit ?? null });
  } catch { return fail("CATALOG_PUBLICATION_PAYLOAD_INVALID", "release"); }
  const candidate = project(source, release, previous.manifest);
  assertClock(candidate, context.now);
  if (!catalogHasMeaningfulChange(previous.manifest, candidate)) fail("CATALOG_PUBLICATION_NO_CHANGE", "--version");
  const text = canonicalCatalogPayloadText(candidate);
  const snapshot = await readPublishedCatalog({ directory: join(context.root, CATALOG_PUBLISHED_DIRECTORY) });
  snapshot.payloads.set(args.version, text);
  await verifyPublishedCatalog(snapshot, { catalogTrust: context.trust, projectNext: (r, p) => project(source, r, p) });
  const path = catalogPublishedPath(args.version, "payload");
  const result = await writePublished(context, path, text);
  return receipt("prepare", result.verified, { preparedVersion: args.version, digest: sha(text) });
}

function pendingPair(verified, version) {
  if (verified.pending.length !== 1 || verified.pending[0] !== version) fail("CATALOG_PUBLICATION_VERSION_INVALID", "--version");
  return [verified.versions[version - 2], verified.versions[version - 1]];
}
async function runReview(context, args) {
  const { verified } = await repository(context);
  const candidate = verified.versions[args.version - 1];
  const previous = verified.versions[args.version - 2];
  if (!candidate || !previous) fail("CATALOG_PUBLICATION_VERSION_INVALID", "--version");
  return { status: "ok", mode: "review", ...catalogPublicationReview(previous.manifest, candidate.manifest, previous.digest, candidate.digest) };
}
async function runAccept(context, args) {
  const { verified } = await repository(context);
  const [previous, candidate] = pendingPair(verified, args.version);
  assertClock(candidate.manifest, context.now);
  const review = catalogPublicationReview(previous.manifest, candidate.manifest, previous.digest, candidate.digest);
  if (review.reviewDigest !== args.reviewDigest) fail("CATALOG_PUBLICATION_INPUT_INVALID", "--review-digest");
  await externalPath(args.envelope, context.root, "--envelope");
  const text = await readRegularText(args.envelope, {
    label: "--envelope", maxBytes: CATALOG_PUBLISHED_FILE_MAX_BYTES, code: "CATALOG_PUBLICATION_ENVELOPE_INVALID",
  });
  try {
    const envelope = await verifyCatalogEnvelope(text, { trustedKeys: context.trust.trustedKeys, ...NODE_CATALOG_CRYPTO });
    if (envelope.version !== args.version || envelope.payloadText !== candidate.payloadText) {
      fail("CATALOG_PUBLICATION_ENVELOPE_INVALID", "--envelope", { detail: "payload" });
    }
  } catch (error) {
    if (error instanceof CatalogPublicationError) throw error;
    fail("CATALOG_PUBLICATION_ENVELOPE_INVALID", "--envelope");
  }
  const path = catalogPublishedPath(args.version, "envelope");
  const result = await writePublished(context, path, text);
  return receipt("accept", result.verified, { acceptedVersion: args.version });
}
async function runPromote(context, args) {
  const { verified } = await repository(context);
  const text = createCatalogPromotionReceipt(verified, args.version);
  if (JSON.parse(text).reviewDigest !== args.reviewDigest) fail("CATALOG_PUBLICATION_INPUT_INVALID", "--review-digest");
  const path = catalogPublishedPath(args.version, "promotion");
  const result = await writePublished(context, path, text);
  return receipt("promote", result.verified, { promotedVersion: args.version });
}

function observedHeader(headers, name) {
  const value = headers.get(name);
  return typeof value === "string" && value.length > 0 && value.length <= 256 && /^[\x20-\x7e]+$/u.test(value)
    ? value
    : null;
}

async function readCappedBody(response, path, maxBytes) {
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) {
    await response.body?.cancel().catch(() => {});
    fail("CATALOG_LIVE_TOO_LARGE", path);
  }
  if (response.body === null) return new Uint8Array(0);
  const reader = response.body.getReader();
  const chunks = [];
  let length = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > maxBytes) {
        await reader.cancel().catch(() => {});
        fail("CATALOG_LIVE_TOO_LARGE", path);
      }
      chunks.push(value);
    }
  } catch (error) {
    if (error instanceof CatalogPublicationError) throw error;
    fail("CATALOG_LIVE_REQUEST_FAILED", path, { detail: "body" });
  }
  return Buffer.concat(chunks, length);
}

/**
 * One content-free GET: no credentials, cookies or Authorization, a constant
 * User-Agent, redirects refused, a 15 s timeout and a byte cap. With
 * `ifNoneMatch` the only accepted answer is 304.
 */
async function liveGet(fetchImpl, origin, path, { maxBytes, ifNoneMatch = null }) {
  const headers = { "User-Agent": "TiboTattle-Catalog-Verifier/1" };
  if (ifNoneMatch !== null) headers["If-None-Match"] = ifNoneMatch;
  let response;
  try {
    response = await fetchImpl(new URL(path, `${origin}/`).href, {
      method: "GET",
      headers,
      credentials: "omit",
      redirect: "manual",
      signal: AbortSignal.timeout(LIVE_TIMEOUT_MS),
    });
  } catch {
    return fail("CATALOG_LIVE_REQUEST_FAILED", path);
  }
  if (ifNoneMatch !== null) {
    await response.body?.cancel().catch(() => {});
    if (response.status !== 304) fail("CATALOG_LIVE_NOT_REVALIDATED", path, { detail: String(response.status) });
    return null;
  }
  if (response.type === "opaqueredirect" || response.status === 0 || (response.status >= 300 && response.status < 400)) {
    await response.body?.cancel().catch(() => {});
    fail("CATALOG_LIVE_REDIRECT", path, { detail: String(response.status) });
  }
  if (response.status !== 200) {
    await response.body?.cancel().catch(() => {});
    fail("CATALOG_LIVE_STATUS", path, { detail: String(response.status) });
  }
  if ((response.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase() !== "application/json") {
    await response.body?.cancel().catch(() => {});
    fail("CATALOG_LIVE_CONTENT_TYPE", path);
  }
  const bytes = await readCappedBody(response, path, maxBytes);
  let text;
  try {
    text = UTF8.decode(bytes);
  } catch {
    return fail("CATALOG_LIVE_BYTES_MISMATCH", path, { detail: "utf8" });
  }
  return {
    text,
    cacheControl: observedHeader(response.headers, "cache-control"),
    etag: observedHeader(response.headers, "etag"),
  };
}

function feedRow(file) {
  return {
    path: file.path,
    version: file.version,
    sourcePath: file.sourcePath,
    bytes: file.bytes,
    sha256: file.sha256,
    digest: file.digest,
    keyId: file.keyId,
  };
}

async function runPreview(context, args) {
  const { verified, source } = await repository(context);
  await externalPath(args.out, context.root, "--out");
  let text;
  if (verified.pending.length) {
    text = verified.versions.at(-1).payloadText;
  } else {
    const previous = verified.versions.at(-1);
    const release = catalogNextRelease({
      previous: previous.manifest, previousDigest: previous.digest,
      registryObservedAt: source.registry.observedAt,
      publishedAt: new Date(context.now()).toISOString().replace(/\.\d{3}Z$/u, "Z"),
    });
    const candidate = project(source, release, previous.manifest);
    if (!catalogHasMeaningfulChange(previous.manifest, candidate)) {
      fail("CATALOG_PUBLICATION_NO_CHANGE", "preview");
    }
    assertClock(candidate, context.now);
    text = canonicalCatalogPayloadText(candidate);
    const snapshot = await readPublishedCatalog({ directory: join(context.root, CATALOG_PUBLISHED_DIRECTORY) });
    snapshot.payloads.set(candidate.version, text);
    await verifyPublishedCatalog(snapshot, { catalogTrust: context.trust, projectNext: (r, p) => project(source, r, p) });
  }
  const result = await writeNew(args.out, text, "--out");
  return { status: "ok", mode: "preview", digest: sha(text), bytes: Buffer.byteLength(text), size: result.size,
    ...payloadCapacity(result.size) };
}

async function runVerifyLive(context) {
  const { verified } = await repository(context, true);
  const files = catalogFeedFiles(verified);
  if (!files.length) fail("CATALOG_LIVE_NOTHING_SIGNED", CATALOG_PUBLISHED_DIRECTORY);
  const origin = DEPLOYMENT_ENDPOINTS.public.origin;
  let latest;
  for (const file of files) {
    const observed = await liveGet(context.fetch, origin, file.path, { maxBytes: CATALOG_PUBLISHED_FILE_MAX_BYTES });
    if (observed.text !== file.text) {
      fail(file.path === CATALOG_FEED_LATEST_PATH ? "CATALOG_LIVE_LATEST_MISMATCH" : "CATALOG_LIVE_BYTES_MISMATCH", file.path);
    }
    try {
      const envelope = await verifyCatalogEnvelope(observed.text, { trustedKeys: context.trust.trustedKeys, ...NODE_CATALOG_CRYPTO });
      if (envelope.version !== file.version) fail("CATALOG_LIVE_NOT_VERIFIED", file.path);
    } catch { fail("CATALOG_LIVE_NOT_VERIFIED", file.path); }
    if (file.path === CATALOG_FEED_LATEST_PATH) latest = observed;
  }
  const site = await liveGet(context.fetch, origin, LIVE_SITE, { maxBytes: LIVE_SITE_MAX_BYTES });
  let block;
  try { block = JSON.parse(site.text)?.catalogFeed; } catch { /* rejected below */ }
  const expected = {
    schemaVersion: CATALOG_FEED_MANIFEST_SCHEMA, channel: CATALOG_FEED_CHANNEL,
    latestVersion: verified.latestVersion, files: files.map(feedRow),
  };
  const observed = block && {
    schemaVersion: block.schemaVersion, channel: block.channel, latestVersion: block.latestVersion,
    files: Array.isArray(block.files) && block.files.every((row) => row && typeof row === "object") ? block.files.map(feedRow) : null,
  };
  if (JSON.stringify(observed) !== JSON.stringify(expected)) fail("CATALOG_LIVE_FEED_BLOCK_MISMATCH", LIVE_SITE);
  if (!latest?.etag) fail("CATALOG_LIVE_NOT_REVALIDATED", CATALOG_FEED_LATEST_PATH);
  await liveGet(context.fetch, origin, CATALOG_FEED_LATEST_PATH, { maxBytes: 0, ifNoneMatch: latest.etag });
  return { status: "ok", mode: "verify-live", origin, latestVersion: verified.latestVersion, files: files.length };
}

export async function runCatalogPublication(argv, {
  repositoryRoot = ROOT, catalogTrust = PRODUCTION_CATALOG_TRUST,
  fetch = globalThis.fetch, now = Date.now, checkGenerated,
} = {}) {
  const args = parseCatalogPublicationArgs(argv);
  const root = resolve(repositoryRoot);
  const context = { root, trust: catalogTrust, fetch, now,
    checkGenerated: checkGenerated ?? (() => generateCatalog({ check: true, repositoryRoot: root })) };
  if (args.mode === "check") {
    const { verified } = await repository(context, args.publishedOnly);
    return receipt("check", verified);
  }
  if (args.mode === "prepare") return runPrepare(context, args);
  if (args.mode === "review") return runReview(context, args);
  if (args.mode === "accept") return runAccept(context, args);
  if (args.mode === "promote") return runPromote(context, args);
  if (args.mode === "preview") return runPreview(context, args);
  return runVerifyLive(context);
}

function errorLine(error) {
  if (error instanceof CatalogPublicationError) {
    return {
      status: "error", code: error.code, path: error.path,
      ...(error.cause == null ? {} : { cause: error.cause }),
      ...(error.detail == null ? {} : { detail: error.detail }),
      ...(error.code === "CATALOG_PUBLICATION_USAGE" ? { usage: CATALOG_PUBLICATION_SYNOPSIS } : {}),
    };
  }
  return { status: "error", code: "CATALOG_PUBLICATION_INTERNAL", path: "internal" };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { process.stdout.write(`${JSON.stringify(await runCatalogPublication(process.argv.slice(2)))}\n`); }
  catch (error) {
    const line = errorLine(error);
    process.stderr.write(`${JSON.stringify(line)}\n`);
    process.exitCode = line.code === "CATALOG_PUBLICATION_USAGE" ? 2 : 1;
  }
}
