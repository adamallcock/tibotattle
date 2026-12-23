// Serve generated releases with the real edge bundle and static asset router.
// Only the public origin is simulated. No credentials or upstream are needed.
import assert from "node:assert/strict";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { buildEdgeBundle, EDGE_E2E_WORKER_ROOT } from "../../apps/worker/scripts/edge-e2e/edge-bundle.mjs";
import { runCatalogPublication } from "../../scripts/catalog-publication.mjs";
import {
  CATALOG_FEED_LATEST_PATH, CATALOG_PUBLISHED_DIRECTORY, PRODUCTION_CATALOG_TRUST, catalogFeedFiles,
} from "../../scripts/lib/catalog-published.mjs";
import { createCatalogPublisher } from "./catalog-authoring.js";
import { grayscalePng } from "./social-preview-png.js";

// Use the Worker workspace's own pinned development dependencies.
const require = createRequire(join(EDGE_E2E_WORKER_ROOT, "package.json"));
const { parse } = require("jsonc-parser");
const { Miniflare, Log, LogLevel } = require("miniflare");

export async function createCatalogAssetSite(t, edge, trustedKeys) {
  const checkout = edge ? resolve(edge) : resolve(EDGE_E2E_WORKER_ROOT, "../..");
  const worker = join(checkout, "apps/worker");
  const { buildPublicReleaseSite } = await import(pathToFileURL(join(checkout, "scripts/build-public-release-site.js")));
  const lane = await import(pathToFileURL(join(checkout, "scripts/web-release-lane.js")));
  const { verifyGeneratedCommunityAssetTree } = await import(pathToFileURL(join(worker, "scripts/stage-production-assets.mjs")));
  const config = parse(await readFile(join(worker, "wrangler.jsonc"), "utf8"));
  const { assets, vars } = config.env.production;
  const origin = vars.PUBLIC_ORIGIN;
  const catalogTrust = { ...PRODUCTION_CATALOG_TRUST, trustedKeys };
  const bundle = await buildEdgeBundle({ edgeTree: worker });
  t.after(bundle.cleanup);
  const root = await mkdtemp(join(await realpath(tmpdir()), "catalog-assets-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { repositoryRoot, publish } = await createCatalogPublisher(root, catalogTrust);
  const catalogPublishedDirectory = join(repositoryRoot, CATALOG_PUBLISHED_DIRECTORY);
  const socialImage = join(root, "social.png");
  await writeFile(socialImage, grayscalePng(1200, 630));
  let priorTag;
  let priorVersion;

  return async (release) => {
    const baseCommit = await publish(release);
    const { verified } = release;
    const scope = lane.inspectWebReleaseScope({ repositoryRoot, baseCommit });
    const proof = await lane.verifyWebReleaseCatalogPublicationProof({ repositoryRoot, scope, catalogTrust });
    assert.equal(proof.signedHighest, verified.signedHighest);
    assert.equal(proof.latestVersion, verified.latestVersion);
    assert.deepEqual(proof.feed, catalogFeedFiles(verified).map(({ path, version, sha256 }) => ({ path, version, sha256 })));
    const output = join(root, "site-" + verified.signedHighest + "-" + verified.latestVersion);
    await buildPublicReleaseSite({
      output, source: join(checkout, "apps/web/public"), siteUrl: origin + "/", socialImage, replace: false,
      releaseNotesUrl: origin + "/docs.html", privacyUrl: origin + "/privacy.html",
      securityUrl: origin + "/docs.html", supportUrl: origin + "/docs.html",
    }, { catalogPublishedDirectory, catalogTrust });
    await verifyGeneratedCommunityAssetTree(output, { catalogTrust });
    let outbound = 0;
    const mf = new Miniflare({
      ip: "127.0.0.1", port: 0, modules: true, scriptPath: bundle.modulePath, modulesRoot: bundle.directory,
      modulesRules: bundle.wasmModules.map((name) => ({ type: "CompiledWasm", include: [name] })),
      log: new Log(LogLevel.ERROR), cf: false,
      compatibilityDate: config.compatibility_date, compatibilityFlags: config.compatibility_flags,
      bindings: {
        ENVIRONMENT: "production", EDGE_UPSTREAM_MODE: "gcp", PUBLIC_ORIGIN: origin,
        PUBLIC_ANALYTICS_MODE: "enabled", DEPLOYMENT_SOURCE_COMMIT: "0".repeat(40),
      },
      assets: {
        directory: output, binding: assets.binding,
        routerConfig: { has_user_worker: true, invoke_user_worker_ahead_of_assets: assets.run_worker_first },
        assetConfig: { not_found_handling: assets.not_found_handling },
      },
      outboundService() { outbound += 1; return new Response(null, { status: 502 }); },
    });
    try {
      await mf.ready;
      const served = new Map();
      let currentTag;
      const get = async (url, options) => {
        const target = new URL(url);
        assert.equal(target.origin, origin);
        assert.equal(options.method, "GET");
        assert.equal(options.credentials, "omit");
        assert.equal(options.redirect, "manual");
        const response = await mf.dispatchFetch(url, options);
        assert.equal(response.headers.get("x-content-type-options"), "nosniff");
        const path = target.pathname.slice(1);
        if (response.status === 200 && path.startsWith("catalog/")) {
          served.set(path, await response.clone().text());
          if (path === CATALOG_FEED_LATEST_PATH) {
            currentTag = response.headers.get("etag");
            assert.match(response.headers.get("cache-control"), /(?:^|,)\s*(?:max-age=0|no-cache|no-store)\s*(?:,|$)/iu);
          }
        }
        return response;
      };
      const report = await runCatalogPublication(["verify-live"], { fetch: get, repositoryRoot, catalogTrust });
      assert.equal(report.latestVersion, verified.latestVersion);
      assert.equal(report.files, served.size);
      assert.ok(currentTag);
      // An unchanged head can receive a new tag after a site rebuild. A
      // promotion must never tell a client with the previous tag to reuse it.
      if (priorTag) {
        const latest = await mf.dispatchFetch(origin + "/" + CATALOG_FEED_LATEST_PATH, {
          headers: { "If-None-Match": priorTag }, redirect: "manual",
        });
        assert.equal(latest.status, currentTag === priorTag ? 304 : 200);
        if (verified.latestVersion !== priorVersion) assert.equal(latest.status, 200);
        if (latest.status === 200) assert.equal(await latest.text(), served.get(CATALOG_FEED_LATEST_PATH));
      }
      priorTag = currentTag;
      priorVersion = verified.latestVersion;
      // Read the full response before disposing the Worker. A missing
      // version must serve the site's 404 page without any catalog bytes.
      const notFound = await readFile(join(output, "404.html"));
      for (const missing of [2, verified.signedHighest + 1]) {
        const response = await mf.dispatchFetch(origin + "/catalog/v1/manifest-" + missing + ".json", { redirect: "manual" });
        assert.equal(response.status, 404);
        assert.equal(response.headers.get("x-content-type-options"), "nosniff");
        assert.match(response.headers.get("content-type"), /^text\/html(?:;|$)/iu);
        assert.ok(notFound.equals(Buffer.from(await response.arrayBuffer())), "expected the generated 404 page");
      }
      assert.equal(outbound, 0, "the feed must be served from static assets");
      return served;
    } finally {
      await mf.dispose();
    }
  };
}
