// The signed fixtures independently specify the expected wire bytes. Rebuild
// them with the author's source format, ledger, review and publication tools.
import assert from "node:assert/strict";
import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { runCatalogPublication } from "../../scripts/catalog-publication.mjs";
import {
  CATALOG_IDENTITIES_PATH, CATALOG_SOURCE_PATH, bundledCatalogSource, catalogIdentities, catalogSourceDigests,
  generateCatalog, readCatalogSource,
} from "../../scripts/lib/catalog-source.mjs";
import { CATALOG_PUBLISHED_DIRECTORY, catalogPublishedPath, readPublishedCatalog } from "../../scripts/lib/catalog-published.mjs";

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
  const source = await bundledCatalogSource(await readCatalogSource(), { repositoryRoot });
  const sourcePath = join(repositoryRoot, CATALOG_SOURCE_PATH);
  await writeFile(sourcePath, JSON.stringify(source));
  await writeFile(join(repositoryRoot, CATALOG_IDENTITIES_PATH), JSON.stringify(catalogIdentities(source)));
  const decisions = new Map();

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
  }
  return { repositoryRoot, publish };
}
