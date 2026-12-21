// Historical rehearsals always begin at the shipped v3 payload. The editable
// source and its identity history can already describe a later publication.
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  CATALOG_IDENTITIES_PATH, CATALOG_SOURCE_PATH, bundledCatalogSource, catalogIdentities, readCatalogSource,
} from "../../scripts/lib/catalog-source.mjs";

export async function writeCatalogBaseline(root) {
  const source = await bundledCatalogSource(await readCatalogSource());
  for (const [path, value] of [[CATALOG_SOURCE_PATH, source], [CATALOG_IDENTITIES_PATH, catalogIdentities(source)]]) {
    await writeFile(join(root, path), JSON.stringify(value, null, 2) + "\n", { flag: "wx" });
  }
  return source;
}
