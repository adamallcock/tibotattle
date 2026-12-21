import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { analyticsCatalogBindingPlugin, catalogBindingProductionDefines } from "../cloud-run/analytics-catalog-binding.mjs";
import { catalogE2eSequence } from "./catalog-e2e-fixtures.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
async function checkBundle(payloadText, expectedPrices = null) {
  const manifest = JSON.parse(payloadText);
  const manifestDigest = createHash("sha256").update(payloadText).digest("hex");
  const result = await build({
    stdin: {
      resolveDir: root, sourcefile: "binding-check.mjs",
      contents: `
        import assert from "node:assert/strict";
        const binder = await import("./src/analytics-v2/catalog-binding.ts");
        const identity = await binder.bindAnalyticsV2Catalog(${JSON.stringify({
          mode: "manifest", manifestVersion: manifest.version, manifestDigest, payloadText,
        })});
        const registry = await import("./vendor/analytics-d43c8f92/packages/accounting/index.js");
        const models = await import("./vendor/analytics-d43c8f92/packages/telemetry-contract/index.js");
        assert.equal(identity.manifestDigest, ${JSON.stringify(manifestDigest)});
        assert.equal(registry.APP_PRICE_REGISTRY_MANIFEST.sha256, ${JSON.stringify(manifest.compat.registrySha256)});
        assert.equal(models.REVIEWED_MODEL_CATALOG.length, ${manifest.models.length});
        assert.equal(registry.APP_OFFICIAL_PRICE_CARDS, binder.analyticsV2CatalogPriceRegistryExports().APP_OFFICIAL_PRICE_CARDS);
        const unknown = registry.priceUsageEvent({
          provider: "openai", model: "gpt-unseen-test", apiTier: "standard",
          pricedAt: "2026-12-15T00:00:00.000Z", components: { inputUncachedTokens: 0, outputTextTokens: 0 },
        }, { priceCards: registry.APP_OFFICIAL_PRICE_CARDS,
          pricingContext: { priceEpochBasis: "event_time_when_registry_has_effective_evidence" } });
        assert.equal(unknown.coverageStatus, "unpriced");
        const expectedPrices = ${JSON.stringify(expectedPrices)};
        if (expectedPrices) {
          for (const [pricedAt, total] of expectedPrices) {
            const priced = registry.priceUsageEvent({
              provider: "openai", model: "gpt-5.4-nano", apiTier: "standard", pricedAt,
              components: { inputUncachedTokens: 1000000, outputTextTokens: 0 },
            }, { priceCards: registry.APP_OFFICIAL_PRICE_CARDS,
              pricingContext: { priceEpochBasis: "event_time_when_registry_has_effective_evidence" } });
            assert.equal(priced.totalUsd, total);
          }
        }
      `,
    },
    bundle: true, platform: "node", format: "esm", write: false, mainFields: ["module", "main"],
    banner: { js: 'import { createRequire as __createRequire } from "node:module"; const require = __createRequire(import.meta.url);' },
    plugins: [analyticsCatalogBindingPlugin(root)], define: catalogBindingProductionDefines(),
  });
  const child = spawnSync(process.execPath, ["--input-type=module"], {
    input: result.outputFiles[0].text, encoding: "utf8", maxBuffer: 1024 * 1024,
  });
  assert.equal(child.status, 0, child.stderr || child.error?.message);
}

test("a production binding bundle exposes the pinned registry and catalog", async () => {
  await checkBundle(await readFile(resolve(root, "../../config/catalog/published/manifest-0003.payload.json"), "utf8"));
});

test("a production bundle binds dated compiled-card replacements", async () => {
  const { envelopes } = await catalogE2eSequence();
  const envelope = JSON.parse(envelopes.find(({ version }) => version === 8).envelopeText);
  await checkBundle(Buffer.from(envelope.payload, "base64url").toString("utf8"), [
    ["2026-12-21T12:00:00.499Z", "0.2"], ["2026-12-21T12:00:00.500Z", "0.4"],
  ]);
});
