// The signed fixtures independently specify the expected wire bytes. Rebuild
// them with the author's source format, ledger, review and publication tools.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { runCatalogPublication } from "../../scripts/catalog-publication.mjs";
import {
  CATALOG_SOURCE_PATH, catalogSourceDigests, generateCatalog,
} from "../../scripts/lib/catalog-source.mjs";
import { CATALOG_PUBLISHED_DIRECTORY, catalogPublishedPath, readPublishedCatalog } from "../../scripts/lib/catalog-published.mjs";
import { writeCatalogBaseline } from "./catalog-baseline.js";

// Keep every stage and promotion in a separate commit so the serving site's
// release checks see the same diffs they would receive from the operator.
function publicationHistory(root, home) {
  const git = (...args) => execFileSync("/usr/bin/git", ["-C", root, ...args], {
    env: { HOME: home, PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
    encoding: "utf8",
  }).trim();
  git("init", "--quiet");
  git("config", "user.email", "catalog@example.invalid");
  git("config", "user.name", "Catalog rehearsal");
  const commit = (message, paths) => {
    assert.ok(git("status", "--porcelain", "--untracked-files=all"));
    git("add", "--", ...paths);
    git("diff", "--cached", "--check");
    git("commit", "--quiet", "-m", message);
    return git("rev-parse", "HEAD");
  };
  let head = commit("Bundled baseline", ["config/catalog", "packages"]);
  return (message) => {
    const baseCommit = head;
    head = commit(message, ["config/catalog"]);
    return baseCommit;
  };
}

export async function createCatalogPublisher(directory, catalogTrust) {
  const repositoryRoot = join(directory, "publisher");
  // Always start at the original application baseline, even once the real
  // publication directory includes newer releases and production signatures.
  for (const path of [
    ...[1, 2, 3].map(version => catalogPublishedPath(version, "payload")),
    "packages/accounting/src/price-registry.js", "packages/telemetry-contract/src/model-catalog.js",
  ]) {
    const output = join(repositoryRoot, path);
    await mkdir(dirname(output), { recursive: true });
    await copyFile(new URL("../../" + path, import.meta.url), output);
  }
  const source = await writeCatalogBaseline(repositoryRoot);
  const sourcePath = join(repositoryRoot, CATALOG_SOURCE_PATH);
  const decisions = new Map();
  const commit = publicationHistory(repositoryRoot, directory);

  async function publish({ payloads, envelopes, promotions, verified }) {
    const version = verified.signedHighest;
    const expected = payloads.get(version);
    const { publishedAt, compat, models, priceCards, retractions, display } = JSON.parse(expected);
    const run = (...args) => runCatalogPublication(args, {
      repositoryRoot, catalogTrust, now: () => Date.parse(publishedAt),
    });
    const selection = ["--version", String(version)];
    if (promotions.has(version)) {
      await run("promote", ...selection, "--review-digest", decisions.get(version));
    } else {
      if (version > 3) {
        Object.assign(source, {
          models: models.map(({ hidden, ...row }) => row), priceCards, retractions, display,
          modelCatalogVersion: compat.catalogVersion,
        });
        Object.assign(source.registry, {
          version: compat.registryVersion, observedAt: compat.registryObservedAt,
          sources: compat.registrySources, sha256: catalogSourceDigests(source).registry,
        });
        await writeFile(sourcePath, JSON.stringify(source));
        await generateCatalog({ repositoryRoot, recordIdentities: true });
        await run("prepare", ...selection);
      }
      const prepared = await readFile(join(repositoryRoot, catalogPublishedPath(version, "payload")), "utf8");
      assert.equal(prepared, expected, "reviewed data must reproduce the signed bytes with the original bundled code");
      const review = await run("review", ...selection);
      decisions.set(version, review.reviewDigest);
      const envelope = join(directory, "envelope-" + version + ".json");
      await writeFile(envelope, envelopes.get(version), { flag: "wx" });
      await run("accept", ...selection, "--review-digest", review.reviewDigest, "--envelope", envelope);
    }
    const checked = await run("check");
    assert.equal(checked.signedHighest, version);
    assert.equal(checked.latestVersion, verified.latestVersion);
    assert.deepEqual(checked.pending, []);
    assert.equal(checked.unpublishedChanges, false);
    const published = await readPublishedCatalog({ directory: join(repositoryRoot, CATALOG_PUBLISHED_DIRECTORY) });
    assert.deepEqual(published, { payloads, envelopes, promotions }, "all publication records must match byte for byte");
    return commit((promotions.has(version) ? "Promote " : "Stage ") + version);
  }
  return { repositoryRoot, publish };
}
