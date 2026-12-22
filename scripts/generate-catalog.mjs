import { readFile } from "node:fs/promises";
import { CATALOG_SOURCE_PATH, catalogSourceDigests, generateCatalog } from "./lib/catalog-source.mjs";
const args = process.argv.slice(2);
if (args.length > 1 || (args.length && !["--check", "--record-identities", "--digests"].includes(args[0]))) {
  throw new Error("Use --check, --record-identities, --digests or no arguments");
}
if (args[0] === "--digests") {
  const source = JSON.parse(await readFile(new URL(`../${CATALOG_SOURCE_PATH}`, import.meta.url), "utf8"));
  process.stdout.write(`${JSON.stringify(catalogSourceDigests(source), null, 2)}\n`);
} else {
  await generateCatalog({ check: args[0] === "--check", recordIdentities: args[0] === "--record-identities" });
}
