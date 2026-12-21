/** Prove the real analytics bundle reads a signed addition without opening the upload wire. */
import assert from "node:assert/strict";
import { createHash, createPublicKey, verify } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";
import { test } from "node:test";
import { build } from "esbuild";
import { verifyCatalogEnvelope } from "@app-usagemonitor/telemetry-contract/catalog-manifest";
import { analyticsCatalogBindingPlugin, catalogBindingProductionDefines } from "../cloud-run/analytics-catalog-binding.mjs";
import { catalogE2eSequence, CATALOG_E2E_MODEL } from "./catalog-e2e-fixtures.mjs";
import { syntheticPerformanceRecord, PERFORMANCE_DICTIONARY_2026_09_29 } from "../postgres-test/fixtures/performance-telemetry.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

test("bound performance fold accepts signed identities while upload validation stays compiled", async () => {
  const sequence = await catalogE2eSequence();
  const verified = await verifyCatalogEnvelope(sequence.envelopes[2].envelopeText, { trustedKeys: sequence.trustedKeys,
    digest: async (value) => createHash("sha256").update(value).digest("hex"),
    verifySignature: async ({ publicKey, message, signature }) => verify(null, message,
      createPublicKey({ key: Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), publicKey]),
        format: "der", type: "spki" }), signature) });
  const request = { mode: "manifest", manifestVersion: verified.version, manifestDigest: verified.digest,
    payloadText: verified.payloadText };
  const result = await build({
    absWorkingDir: root, stdin: { resolveDir: root, sourcefile: "performance-binding-test.ts", loader: "ts",
      contents: `export async function run(request, record, version) {
        const binder = await import("./src/analytics-v2/catalog-binding");
        await binder.bindAnalyticsV2Catalog(request);
        const { computeAnalyticsV2Performance } = await import("./src/analytics-v2/compute-performance");
        const { adaptTelemetryPerformanceRecord, REVIEWED_MODEL_CATALOG, createTelemetryPerformanceCatalogReader } = await import("@app-usagemonitor/telemetry-contract");
        let wireRejected = false;
        try { adaptTelemetryPerformanceRecord(record, version); } catch { wireRejected = true; }
        const bound = binder.analyticsV2CatalogModelCatalogExports().REVIEWED_MODEL_CATALOG.some(x => x.id === record.modelId);
        const exported = REVIEWED_MODEL_CATALOG.some(x => x.id === record.modelId);
        let readerError = null;
        try { createTelemetryPerformanceCatalogReader(REVIEWED_MODEL_CATALOG).adaptRecord(record, version); }
        catch (e) { readerError = String(e) + ":" + e.detail; }
        const output = await computeAnalyticsV2Performance({ nowMs: Date.parse("2026-12-22T12:00:00Z"),
          excludedOn: () => false, records: [{ participantKey: "p", deviceKey: "d", reportKey: "r",
            reportDay: record.day, fieldDictionaryVersion: version, record }] });
        return { wireRejected, bound, exported, readerError, output };
      }` },
    bundle: true, write: false, platform: "node", format: "esm", target: "node22", external: ["jsonc-parser"],
    plugins: [analyticsCatalogBindingPlugin(root)], define: catalogBindingProductionDefines(),
    banner: { js: 'import { createRequire as __createRequire } from "node:module"; const require = __createRequire(import.meta.url);' },
  });
  const directory = await mkdtemp(resolve(root, ".performance-catalog-test-"));
  try {
    const file = resolve(directory, "bundle.mjs");
    await writeFile(file, result.outputFiles[0].contents);
    const { run } = await import(pathToFileURL(file).href);
    const record = syntheticPerformanceRecord({ day: "2026-12-21", modelId: CATALOG_E2E_MODEL });
    const { wireRejected, bound, exported, readerError, output } = await run(request, record, PERFORMANCE_DICTIONARY_2026_09_29);
    assert.equal(wireRejected, true);
    assert.equal(bound, true);
    assert.equal(exported, true);
    assert.equal(readerError, null);
    assert.equal(output.withheld, null, JSON.stringify({ bound, exported, readerError, summary: output.summary }));
    assert.equal(output.candidates.find(({ period, speedMode }) => period === "1" && speedMode === "standard")
      .payload.models[0].modelId, CATALOG_E2E_MODEL);
    const wrong = syntheticPerformanceRecord({ day: "2026-12-21", modelId: CATALOG_E2E_MODEL.toUpperCase() });
    const { createTelemetryPerformanceCatalogReader } = await import("@app-usagemonitor/telemetry-contract");
    assert.throws(() => createTelemetryPerformanceCatalogReader([{ provider: "openai_codex", id: CATALOG_E2E_MODEL }])
      .adaptRecord(wrong, PERFORMANCE_DICTIONARY_2026_09_29));
  } finally { await rm(directory, { recursive: true, force: true }); }
});
