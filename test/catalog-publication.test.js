import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { chmod, copyFile, link, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  CATALOG_ENVELOPE_FORMAT, CATALOG_MAX_PAYLOAD_BYTES,
  activeCatalogPriceCards, canonicalCatalogPayloadText, catalogSignedMessage, encodeBase64Url,
} from "@app-usagemonitor/telemetry-contract/catalog-manifest";
import { DEPLOYMENT_ENDPOINTS } from "../config/deployment-endpoints.js";
import { catalogPublicationReview, parseCatalogPublicationArgs, runCatalogPublication } from "../scripts/catalog-publication.mjs";
import { catalogSourceDigests, generateCatalog } from "../scripts/lib/catalog-source.mjs";
import {
  CatalogPublicationError, PRODUCTION_CATALOG_TRUST, assertCatalogFeedNotRegressed, catalogFeedFiles, catalogPublishedPath,
  createCatalogPromotionReceipt,
  readPublishedCatalog, readRegularText, verifyPublishedCatalog,
} from "../scripts/lib/catalog-published.mjs";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const sha = (text) => createHash("sha256").update(text).digest("hex");
const refuses = (code) => (error) => error instanceof CatalogPublicationError && error.code === code;

function testKey() {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const keyId = "catalog-test-publication";
  const publicBytes = publicKey.export({ type: "spki", format: "der" }).subarray(-32);
  return { privateKey, trust: { keyId, publicKey: publicBytes.toString("base64") } };
}

function signed(text, key) {
  const bytes = Buffer.from(text);
  return JSON.stringify({
    format: CATALOG_ENVELOPE_FORMAT, keyId: key.trust.keyId, payload: encodeBase64Url(bytes),
    signature: encodeBase64Url(sign(null, catalogSignedMessage(bytes), key.privateKey)),
  });
}

async function fixture({ withGenerated = false } = {}) {
  const temporary = await realpath(await mkdtemp(join(tmpdir(), "catalog-publication-test-")));
  const root = join(temporary, "repo");
  await mkdir(join(root, "config/catalog/published"), { recursive: true });
  for (const version of [1, 2, 3]) {
    const path = catalogPublishedPath(version, "payload");
    await copyFile(join(ROOT, path), join(root, path));
  }
  await copyFile(join(ROOT, "config/catalog/catalog.source.json"), join(root, "config/catalog/catalog.source.json"));
  if (withGenerated) {
    await copyFile(join(ROOT, "config/catalog/identities.json"), join(root, "config/catalog/identities.json"));
    for (const path of ["packages/accounting/src/price-registry.js", "packages/telemetry-contract/src/model-catalog.js"]) {
      await mkdir(join(root, path, ".."), { recursive: true });
      await copyFile(join(ROOT, path), join(root, path));
    }
  }
  const key = testKey();
  const baseline = await readFile(join(root, catalogPublishedPath(3, "payload")), "utf8");
  await writeFile(join(root, catalogPublishedPath(3, "envelope")), signed(baseline, key));
  const trust = { trustedKeys: [key.trust], anchors: PRODUCTION_CATALOG_TRUST.anchors };
  const context = { repositoryRoot: root, catalogTrust: trust, ...(!withGenerated && { checkGenerated: async () => {} }),
    now: () => Date.parse("2026-12-21T00:00:00Z") };
  return { temporary, root, key, trust, context, run: (argv, extra = {}) => runCatalogPublication(argv, { ...context, ...extra }) };
}

test("data-only price authoring checks the actual temporary bundle through promotion", async (t) => {
  const f = await fixture({ withGenerated: true });
  t.after(() => rm(f.temporary, { recursive: true, force: true }));
  const outputs = ["packages/accounting/src/price-registry.js", "packages/telemetry-contract/src/model-catalog.js"];
  const readOutputs = () => Promise.all(outputs.map((path) => readFile(join(f.root, path), "utf8")));
  const bundled = await readOutputs();
  await generateCatalog({ check: true, repositoryRoot: f.root });
  const path = join(f.root, "config/catalog/catalog.source.json");
  const source = JSON.parse(await readFile(path, "utf8"));
  const old = source.priceCards.find((card) => card.model === "gpt-5.4-nano" && card.service_tier === "standard"
    && !card.aliases && card.metadata.total_input_context_band === null && !Object.keys(card.effective).length);
  assert.ok(old);
  const replacement = structuredClone(old);
  replacement.id += ":test-correction";
  replacement.components[0].price.amount = "0.123";
  source.priceCards.push(replacement);
  source.retractions.push({ cardId: old.id, inVersion: 4, reason: "price_correction", supersededBy: [replacement.id] });
  source.registry.version = "app-official-api-prices-test-2";
  source.registry.observedAt = "2026-12-21T00:00:00Z";
  source.registry.sha256 = catalogSourceDigests(source).registry;
  await writeFile(path, JSON.stringify(source));
  await assert.rejects(generateCatalog({ check: true, repositoryRoot: f.root }), /Unrecorded/);
  await generateCatalog({ recordIdentities: true, repositoryRoot: f.root });
  await generateCatalog({ check: true, repositoryRoot: f.root });
  await generateCatalog({ repositoryRoot: f.root });
  assert.deepEqual(await readOutputs(), bundled);
  const prepared = await f.run(["prepare", "--version", "4"]);
  const review = await f.run(["review", "--version", "4"]);
  assert.equal(review.prices.length, 2);
  const payload = await readFile(join(f.root, catalogPublishedPath(4, "payload")), "utf8");
  assert.equal(prepared.digest, sha(payload));
  const envelope = join(f.temporary, "data-only-envelope.json");
  await writeFile(envelope, signed(payload, f.key));
  await f.run(["accept", "--version", "4", "--envelope", envelope, "--review-digest", review.reviewDigest]);
  const promoted = await f.run(["promote", "--version", "4", "--review-digest", review.reviewDigest]);
  assert.equal(promoted.latestVersion, 4);
  assert.equal((await f.run(["check"])).latestVersion, 4);
  assert.deepEqual(await readOutputs(), bundled);

  // The default publication check must inspect this checkout, including its bundle.
  await writeFile(join(f.root, outputs[0]), "tampered");
  await assert.rejects(f.run(["check"]), /Generated catalog differs/);
});

test("generation refuses unsafe or oversized inputs and outputs in its target checkout", async (t) => {
  const f = await fixture({ withGenerated: true });
  t.after(() => rm(f.temporary, { recursive: true, force: true }));
  const check = () => generateCatalog({ check: true, repositoryRoot: f.root });
  const unsafe = refuses("CATALOG_PUBLICATION_SOURCE_INVALID");
  await check();
  const alias = join(f.temporary, "checkout-alias");
  await symlink(f.root, alias);
  await assert.rejects(generateCatalog({ check: true, repositoryRoot: alias }), unsafe);
  for (const path of [
    "config/catalog/catalog.source.json", "config/catalog/identities.json",
    catalogPublishedPath(3, "payload"), "packages/accounting/src/price-registry.js",
    "packages/telemetry-contract/src/model-catalog.js",
  ]) {
    const target = join(f.root, path);
    const extra = join(f.temporary, "linked-input");
    await link(target, extra);
    await assert.rejects(check(), unsafe);
    await rm(extra);
    await chmod(target, 0o666);
    await assert.rejects(check(), unsafe);
    await chmod(target, 0o644);
  }
  const source = join(f.root, "config/catalog/catalog.source.json");
  await writeFile(source, Buffer.alloc(4 * 1024 * 1024 + 1));
  await assert.rejects(check(), unsafe);
});

test("publication prepares, reviews, accepts and verifies a signed successor offline", async (t) => {
  const f = await fixture();
  t.after(() => rm(f.temporary, { recursive: true, force: true }));
  const initial = await f.run(["check"]);
  assert.equal(initial.signedHighest, 3);
  assert.equal(initial.unpublishedChanges, false);
  await assert.rejects(f.run(["prepare", "--version", "4"]), refuses("CATALOG_PUBLICATION_NO_CHANGE"));

  const sourcePath = join(f.root, "config/catalog/catalog.source.json");
  const source = JSON.parse(await readFile(sourcePath, "utf8"));
  source.models[0].label = "Reviewed publication × test";
  await writeFile(sourcePath, JSON.stringify(source));
  await assert.rejects(f.run(["check"]), refuses("CATALOG_PUBLISHED_IDENTITY_CONFLICT"));
  source.modelCatalogVersion = "reviewed-model-catalog-test-1";
  await writeFile(sourcePath, JSON.stringify(source));
  const preview = join(f.temporary, "preview.json");
  const projected = await f.run(["preview", "--out", preview]);
  const projectedBytes = (await readFile(preview)).byteLength;
  assert.equal(projected.bytes, projectedBytes);
  assert.equal(projected.size, projectedBytes);
  assert.equal(projected.payloadLimitBytes, CATALOG_MAX_PAYLOAD_BYTES);
  assert.equal(projected.remainingPayloadBytes, CATALOG_MAX_PAYLOAD_BYTES - projectedBytes);
  await assert.rejects(f.run(["preview", "--out", preview]), refuses("CATALOG_PUBLICATION_EXISTS"));
  const prepared = await f.run(["prepare", "--version", "4"]);
  const payload = await readFile(join(f.root, catalogPublishedPath(4, "payload")), "utf8");
  assert.equal(prepared.digest, sha(payload));
  const checked = await f.run(["check"]);
  assert.equal(checked.pending[0], 4);
  for (const receipt of [prepared, checked]) {
    assert.equal(receipt.versions.at(-1).payloadBytes, Buffer.byteLength(payload));
    assert.equal(receipt.payloadLimitBytes, CATALOG_MAX_PAYLOAD_BYTES);
    assert.equal(receipt.remainingPayloadBytes, CATALOG_MAX_PAYLOAD_BYTES - Buffer.byteLength(payload));
  }
  await assert.rejects(f.run(["prepare", "--version", "5"]), refuses("CATALOG_PUBLICATION_PENDING"));
  const review = await f.run(["review", "--version", "4"]);
  assert.equal(review.models.length, 1);
  assert.equal(review.models[0].after.label, "Reviewed publication × test");
  assert.equal(review.prices.length, 0);
  assert.deepEqual(await f.run(["review", "--version", "4"]), review);

  const envelopePath = join(f.temporary, "envelope.json");
  await writeFile(envelopePath, signed(payload, f.key));
  const accept = ["accept", "--version", "4", "--envelope", envelopePath, "--review-digest", review.reviewDigest];
  await assert.rejects(f.run([...accept.slice(0, -1), "0".repeat(64)]), refuses("CATALOG_PUBLICATION_INPUT_INVALID"));
  await assert.rejects(f.run(accept, { catalogTrust: PRODUCTION_CATALOG_TRUST }), refuses("CATALOG_PUBLICATION_ENVELOPE_INVALID"));
  const accepted = await f.run(accept);
  assert.equal(accepted.signedHighest, 4);
  assert.equal(accepted.latestVersion, 3);
  assert.deepEqual(accepted.pending, []);
  let staged = await verifyPublishedCatalog(await readPublishedCatalog({ directory: join(f.root, "config/catalog/published") }),
    { catalogTrust: f.trust });
  assert.equal(staged.latestVersion, 3);
  assert.deepEqual(catalogFeedFiles(staged).map(({ path, version }) => [path, version]), [
    ["catalog/v1/manifest-3.json", 3], ["catalog/v1/manifest-4.json", 4], ["catalog/v1/latest.json", 3],
  ]);
  await assert.rejects(f.run(["promote", "--version", "4", "--review-digest", "0".repeat(64)]),
    refuses("CATALOG_PUBLICATION_INPUT_INVALID"));
  const promoted = await f.run(["promote", "--version", "4", "--review-digest", review.reviewDigest]);
  assert.equal(promoted.latestVersion, 4);
  await assert.rejects(f.run(["promote", "--version", "4", "--review-digest", review.reviewDigest]),
    refuses("CATALOG_PUBLICATION_VERSION_INVALID"));
  const published = await readPublishedCatalog({ directory: join(f.root, "config/catalog/published") });
  const verified = await verifyPublishedCatalog(published, { catalogTrust: f.trust });
  const files = catalogFeedFiles(verified);
  assert.deepEqual(files.map((file) => file.path), ["catalog/v1/manifest-3.json", "catalog/v1/manifest-4.json", "catalog/v1/latest.json"]);
  const block = {
    schemaVersion: "usage-monitor-release-site-catalog-feed-v1", channel: "production", latestVersion: 4,
    files: files.map(({ path, version, sourcePath, bytes, sha256, digest, keyId }) => ({ path, version, sourcePath, bytes, sha256, digest, keyId })),
  };
  const requests = [];
  const fetch = async (url, options) => {
    requests.push([url, options]);
    assert.ok(url.startsWith(DEPLOYMENT_ENDPOINTS.public.origin + "/"));
    assert.equal(options.redirect, "manual");
    assert.equal(options.credentials, "omit");
    if (options.headers["If-None-Match"]) return new Response(null, { status: 304 });
    const path = new URL(url).pathname.slice(1);
    const text = path === "release-site-manifest.json" ? JSON.stringify({ catalogFeed: block }) : files.find((f) => f.path === path)?.text;
    return new Response(text, { status: 200, headers: { "content-type": "application/json", etag: '"fixture"' } });
  };
  assert.equal((await f.run(["verify-live"], { fetch })).latestVersion, 4);
  assert.equal(requests.length, 5);
  await assert.rejects(f.run(["verify-live"], { fetch: async () => new Response(null, { status: 302 }) }), refuses("CATALOG_LIVE_REDIRECT"));
});

test("promotion may skip staged versions and receipts bind the signed chain and prior promotion", async (t) => {
  const f = await fixture();
  t.after(() => rm(f.temporary, { recursive: true, force: true }));
  const path = join(f.root, "config/catalog/catalog.source.json");
  const source = JSON.parse(await readFile(path, "utf8"));
  const reviews = new Map();
  for (const version of [4, 5]) {
    source.models[0].label = `Reviewed label ${version}`;
    source.modelCatalogVersion = `reviewed-model-catalog-test-${version}`;
    await writeFile(path, JSON.stringify(source));
    await f.run(["prepare", "--version", String(version)]);
    const review = await f.run(["review", "--version", String(version)]);
    reviews.set(version, review.reviewDigest);
    const payload = await readFile(join(f.root, catalogPublishedPath(version, "payload")), "utf8");
    const envelope = join(f.temporary, `envelope-${version}.json`);
    await writeFile(envelope, signed(payload, f.key));
    const result = await f.run(["accept", "--version", String(version), "--envelope", envelope,
      "--review-digest", review.reviewDigest]);
    assert.equal(result.latestVersion, 3);
  }
  await assert.rejects(f.run(["promote", "--version", "4", "--review-digest", reviews.get(4)]),
    refuses("CATALOG_PUBLICATION_VERSION_INVALID"));
  await f.run(["promote", "--version", "5", "--review-digest", reviews.get(5)]);
  const directory = join(f.root, "config/catalog/published");
  const published = await readPublishedCatalog({ directory });
  const verified = await verifyPublishedCatalog(published, { catalogTrust: f.trust });
  assert.equal(verified.latestVersion, 5);
  assert.deepEqual(verified.promotions.map(({ version, previousVersion }) => [version, previousVersion]), [[5, 3]]);
  assert.throws(() => createCatalogPromotionReceipt(verified, 5), refuses("CATALOG_PUBLICATION_VERSION_INVALID"));
  const receipt = published.promotions.get(5);
  published.promotions.set(5, receipt.replace(reviews.get(5), "0".repeat(64)));
  await assert.rejects(verifyPublishedCatalog(published, { catalogTrust: f.trust }),
    refuses("CATALOG_PUBLICATION_PROMOTION_INVALID"));
  published.promotions.set(5, receipt + "\n");
  await assert.rejects(verifyPublishedCatalog(published, { catalogTrust: f.trust }),
    refuses("CATALOG_PUBLICATION_PROMOTION_INVALID"));
});

test("successive promotion receipts prevent removal of an earlier promotion", async (t) => {
  const f = await fixture();
  t.after(() => rm(f.temporary, { recursive: true, force: true }));
  const sourcePath = join(f.root, "config/catalog/catalog.source.json");
  const source = JSON.parse(await readFile(sourcePath, "utf8"));
  for (const version of [4, 5]) {
    source.models[0].label = `Promoted label ${version}`;
    source.modelCatalogVersion = `reviewed-model-catalog-promoted-${version}`;
    await writeFile(sourcePath, JSON.stringify(source));
    await f.run(["prepare", "--version", String(version)]);
    const { reviewDigest } = await f.run(["review", "--version", String(version)]);
    const payload = await readFile(join(f.root, catalogPublishedPath(version, "payload")), "utf8");
    const envelope = join(f.temporary, `promote-envelope-${version}.json`);
    await writeFile(envelope, signed(payload, f.key));
    await f.run(["accept", "--version", String(version), "--envelope", envelope, "--review-digest", reviewDigest]);
    await f.run(["promote", "--version", String(version), "--review-digest", reviewDigest]);
  }
  const published = await readPublishedCatalog({ directory: join(f.root, "config/catalog/published") });
  const verified = await verifyPublishedCatalog(published, { catalogTrust: f.trust });
  assert.equal(verified.latestVersion, 5);
  assert.deepEqual(verified.promotions.map(({ version, previousVersion }) => [version, previousVersion]), [[4, 3], [5, 4]]);
  published.promotions.delete(4);
  await assert.rejects(verifyPublishedCatalog(published, { catalogTrust: f.trust }),
    refuses("CATALOG_PUBLICATION_PROMOTION_INVALID"));
});

test("publication refuses stale source, tampered predecessors and unsafe filesystem paths", async (t) => {
  const f = await fixture();
  t.after(() => rm(f.temporary, { recursive: true, force: true }));
  const sourcePath = join(f.root, "config/catalog/catalog.source.json");
  const source = JSON.parse(await readFile(sourcePath, "utf8"));
  source.models[0].label = "First reviewed label";
  source.modelCatalogVersion = "reviewed-model-catalog-test-1";
  await writeFile(sourcePath, JSON.stringify(source));
  await f.run(["prepare", "--version", "4"]);
  source.models[0].label = "Changed after preparation";
  await writeFile(sourcePath, JSON.stringify(source));
  await assert.rejects(f.run(["check"]), refuses("CATALOG_PENDING_PAYLOAD_STALE"));
  await assert.rejects(f.run(["preview", "--out", join(f.root, "preview.json")]), refuses("CATALOG_PENDING_PAYLOAD_STALE"));
  const payload3 = join(f.root, catalogPublishedPath(3, "payload"));
  const text3 = await readFile(payload3, "utf8");
  await writeFile(payload3, text3.replace("GPT", "BAD"));
  await assert.rejects(f.run(["check", "--published-only"]), refuses("CATALOG_PUBLICATION_ANCHOR_MISMATCH"));
  await writeFile(payload3, text3);
  source.models[0].label = "First reviewed label";
  source.modelCatalogVersion = "reviewed-model-catalog-test-1";
  await writeFile(sourcePath, JSON.stringify(source));
  const link = join(f.temporary, "alias");
  await symlink(f.root, link);
  await assert.rejects(f.run(["preview", "--out", join(link, "out.json")]), refuses("CATALOG_PUBLICATION_DIRECTORY_INVALID"));
});

test("publication file reads refuse links, writable permissions and oversize input", async (t) => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "catalog-file-test-")));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "input.json");
  const opts = { label: "input", maxBytes: 4, code: "CATALOG_PUBLICATION_INPUT_INVALID" };
  await writeFile(path, "1234");
  assert.equal(await readRegularText(path, opts), "1234");
  await link(path, join(dir, "hardlink"));
  await assert.rejects(readRegularText(path, opts), refuses("CATALOG_PUBLICATION_INPUT_INVALID"));
  await rm(join(dir, "hardlink"));
  await symlink(path, join(dir, "symlink"));
  await assert.rejects(readRegularText(join(dir, "symlink"), opts), refuses("CATALOG_PUBLICATION_INPUT_INVALID"));
  await chmod(path, 0o666);
  await assert.rejects(readRegularText(path, opts), refuses("CATALOG_PUBLICATION_INPUT_INVALID"));
  await chmod(path, 0o644);
  await writeFile(path, "12345");
  await assert.rejects(readRegularText(path, opts), refuses("CATALOG_PUBLICATION_INPUT_INVALID"));
});

test("publication rejects metadata-only releases and changes unsupported by the bundled runtime", async (t) => {
  const f = await fixture();
  t.after(() => rm(f.temporary, { recursive: true, force: true }));
  const path = join(f.root, "config/catalog/catalog.source.json");
  const source = JSON.parse(await readFile(path, "utf8"));
  source.modelCatalogVersion = "reviewed-model-catalog-test-metadata-only";
  await writeFile(path, JSON.stringify(source));
  await assert.rejects(f.run(["prepare", "--version", "4"]), refuses("CATALOG_PUBLICATION_NO_CHANGE"));
  const model = source.models.find((entry) => entry.provider === "anthropic_claude_code");
  model.label = "Unsupported label change";
  await writeFile(path, JSON.stringify(source));
  await assert.rejects(f.run(["prepare", "--version", "4"]), refuses("CATALOG_PUBLICATION_PAYLOAD_INVALID"));
});

test("feed deployment rejects missing, malformed and changed immutable entries", () => {
  const row = { path: "catalog/v1/manifest-3.json", version: 3, sourcePath: "manifest-0003.envelope.json",
    bytes: 123, sha256: "a".repeat(64), digest: "b".repeat(64), keyId: "catalog-test-publication" };
  const live = { schemaVersion: "usage-monitor-release-site-catalog-feed-v1", channel: "production",
    latestVersion: 3, files: [row, { ...row, path: "catalog/v1/latest.json" }] };
  assert.doesNotThrow(() => assertCatalogFeedNotRegressed({ live, candidate: live }));
  for (const bad of [{ ...live, files: [] }, { ...live, channel: "staging" },
    { ...live, files: [row, { ...row, path: "catalog/v1/latest.json", sha256: "c".repeat(64) }] }]) {
    assert.throws(() => assertCatalogFeedNotRegressed({ live: bad, candidate: live }), refuses("CATALOG_PUBLICATION_FEED_REGRESSION"));
  }
  const changed = structuredClone(live);
  changed.files.forEach((entry) => { entry.sha256 = "c".repeat(64); });
  assert.throws(() => assertCatalogFeedNotRegressed({ live, candidate: changed }), refuses("CATALOG_PUBLICATION_FEED_REGRESSION"));
  assert.throws(() => assertCatalogFeedNotRegressed({ live, candidate: null }), refuses("CATALOG_PUBLICATION_FEED_REGRESSION"));
  const row4 = { ...row, path: "catalog/v1/manifest-4.json", version: 4, sourcePath: "manifest-0004.envelope.json",
    sha256: "d".repeat(64), digest: "e".repeat(64) };
  const staged = { ...live, files: [row, row4, { ...row, path: "catalog/v1/latest.json" }] };
  const promoted = { ...live, latestVersion: 4, files: [row, row4, { ...row4, path: "catalog/v1/latest.json" }] };
  assert.throws(() => assertCatalogFeedNotRegressed({ live, candidate: promoted }), refuses("CATALOG_PUBLICATION_FEED_REGRESSION"));
  assert.throws(() => assertCatalogFeedNotRegressed({ candidate: promoted }), refuses("CATALOG_PUBLICATION_FEED_REGRESSION"));
  assert.doesNotThrow(() => assertCatalogFeedNotRegressed({ live, candidate: staged }));
  assert.doesNotThrow(() => assertCatalogFeedNotRegressed({ live: staged, candidate: promoted }));
  assert.throws(() => assertCatalogFeedNotRegressed({ live: promoted, candidate: staged }), refuses("CATALOG_PUBLICATION_FEED_REGRESSION"));
});

test("publication refuses inconsistent premium price ratios with a closed error", async () => {
  const payloads = new Map();
  for (const version of [1, 2, 3]) {
    payloads.set(version, await readFile(join(ROOT, catalogPublishedPath(version, "payload")), "utf8"));
  }
  const candidate = JSON.parse(payloads.get(3));
  const previous = new Set(JSON.parse(payloads.get(2)).priceCards.map((card) => card.id));
  const priority = candidate.priceCards.find((card) => !previous.has(card.id) && card.provider === "openai" && card.service_tier === "priority");
  priority.components[0].price.amount = String(Number(priority.components[0].price.amount) + 1);
  candidate.compat.registrySha256 = sha(JSON.stringify(activeCatalogPriceCards(candidate)));
  const text = canonicalCatalogPayloadText(candidate);
  payloads.set(3, text);
  const trust = { trustedKeys: [], anchors: { ...PRODUCTION_CATALOG_TRUST.anchors, 3: sha(text) } };
  await assert.rejects(verifyPublishedCatalog({ payloads, envelopes: new Map() }, { catalogTrust: trust }),
    (error) => refuses("CATALOG_PUBLICATION_PAYLOAD_INVALID")(error) && error.detail === "speed-ratios");
});

test("review includes effective price components and binds changes to its digest", () => {
  const card = { id: "test-card", provider: "openai", model: "test", service_tier: "standard", region: "global",
    effective: { from: "2026-12-20" }, components: [{ usage_component: "input", unit: "token", price: { amount: "1" } }] };
  const previous = { version: 3, priceCards: [card], retractions: [], models: [], display: {},
    compat: { registryVersion: "r1", catalogVersion: "c1" } };
  const next = structuredClone(previous);
  next.version = 4;
  next.retractions.push({ cardId: "test-card", inVersion: 4, reason: "withdrawn", supersededBy: [] });
  const review = catalogPublicationReview(previous, next, "a".repeat(64), "b".repeat(64));
  assert.equal(review.prices[0].before.components[0].price.amount, "1");
  assert.equal(review.prices[0].after, null);
  next.retractions[0].reason = "price_correction";
  assert.notEqual(catalogPublicationReview(previous, next, "a".repeat(64), "b".repeat(64)).reviewDigest, review.reviewDigest);
});

test("argument parsing rejects unknown flags, relative paths, invalid dates and trust overrides", () => {
  for (const args of [[], ["check", "--catalog-trust", "x"], ["verify-live", "--origin", "https://example.com"],
    ["prepare", "--version", "3", "--activate-at", "2026-02-31T00:00:00Z"],
    ["accept", "--version", "4", "--envelope", "relative", "--review-digest", "a".repeat(64)],
    ["check", "--published-only", "--published-only"]]) {
    assert.throws(() => parseCatalogPublicationArgs(args), refuses("CATALOG_PUBLICATION_USAGE"));
  }
});
