import { resolve } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { exerciseCatalogDelivery } from "./helpers/catalog-delivery.js";

// Local release rehearsal can name two other trusted Git checkouts explicitly.
// CI always exercises this checkout. No test paths are selected by the feed.
const { values: { api, edge } } = parseArgs({ options: { api: { type: "string" }, edge: { type: "string" } } });
if ((api !== undefined || edge !== undefined) && (!api || !edge)) {
  throw new Error("Supply both --api and --edge checkout directories");
}

test("publication to offline companion keeps quantities and frozen uploads while exact dated prices change", async (t) => {
  await exerciseCatalogDelivery(t);
});

test("one signed chain reaches PostgreSQL, the public reader and the desktop in promotion order", {
  skip: !api && process.env.CATALOG_E2E_BUNDLED !== "1" ? "requires the built jobs and disposable PostgreSQL 17" : false,
  timeout: 1_800_000,
}, async (t) => {
  const { createCatalogAssetSite } = await import("./helpers/catalog-edge-assets.js");
  const { runCatalogE2eReplay } = api
    ? await import(pathToFileURL(resolve(api, "apps/worker/scripts/catalog-e2e.mjs")))
    : await import("../apps/worker/scripts/catalog-e2e.mjs");
  const { normalizeCommunityDailySeries, projectCommunityDailyPayloadForCache } = edge
    ? await import(pathToFileURL(resolve(edge, "apps/web/public/community-data.js")))
    : await import("../apps/web/public/community-data.js");
  await exerciseCatalogDelivery(t, {
    runCatalogE2eReplay, normalizeCommunityDailySeries, projectCommunityDailyPayloadForCache,
    createAssetSite: (keys) => createCatalogAssetSite(t, edge, keys),
  });
});
