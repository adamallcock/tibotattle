import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { activeCatalogPriceCards, catalogRegistryManifest } from "../src/catalog-manifest";
import { analyticsV2CatalogProjectionOfPayload } from "../src/analytics-v2/catalog-binding-projection";

const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const anchor = JSON.parse(await readFile(new URL("../../../config/catalog/published/manifest-0003.payload.json", import.meta.url), "utf8"));
const text = JSON.stringify(anchor);
const request = { manifestVersion: anchor.version as number, manifestDigest: sha(text), payloadText: text };

describe("catalog binding projection", () => {
  it("projects the current signed baseline using the same active cards and registry as the contract", async () => {
    const projection = await analyticsV2CatalogProjectionOfPayload(request);
    expect(projection.priceCards).toEqual(activeCatalogPriceCards(anchor));
    expect(projection.registry).toEqual(catalogRegistryManifest(anchor));
    expect(projection.models.map(({ id }) => id)).toEqual(anchor.models.map(({ id }: { id: string }) => id));
  });

  it("rejects wrong digests, versions, whitespace and unexpected schema", async () => {
    await expect(analyticsV2CatalogProjectionOfPayload({ ...request, manifestDigest: "0".repeat(64) })).rejects.toThrow();
    await expect(analyticsV2CatalogProjectionOfPayload({ ...request, manifestVersion: 4 })).rejects.toThrow();
    const spaced = JSON.stringify(anchor, null, 2);
    await expect(analyticsV2CatalogProjectionOfPayload({ ...request, payloadText: spaced, manifestDigest: sha(spaced) })).rejects.toThrow();
    const other = JSON.stringify({ ...anchor, schemaVersion: "unsupported" });
    await expect(analyticsV2CatalogProjectionOfPayload({ ...request, payloadText: other, manifestDigest: sha(other) })).rejects.toThrow();
  });
});
