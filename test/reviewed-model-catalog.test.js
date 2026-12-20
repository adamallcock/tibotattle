import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import Ajv from "ajv";
import { APP_OFFICIAL_PRICE_CARDS } from "@app-usagemonitor/accounting";
import {
  REVIEWED_MODEL_CATALOG, REVIEWED_CODEX_MODEL_IDS, TELEMETRY_MODEL_IDS,
  REVIEWED_MODEL_CATALOG_VERSION, assertReviewedModelCatalogCompleteness,
  reviewedModelIdentity, codexRequestReasoningEffort, parseTelemetryContribution,
  codexCacheReasoningConfiguration, guardCatalogToken,
} from "@app-usagemonitor/telemetry-contract";
import * as browser from "../apps/web/public/telemetry-shared.generated.js";
import * as publicCatalog from "../apps/web/public/model-catalog.generated.js";
import {
  ANTHROPIC_CLAUDE_MODEL_IDS, OPENAI_CODEX_MODEL_IDS, exportModelProvider, recognizedExportModelId,
  recognizedCodexModelId, codexModelPricingStatus, codexModelAllowanceTrack,
} from "../src/export/registries.js";
import { projectTelemetryModelIdentity } from "../src/contribution/telemetry-v1-chunks.js";
import { telemetryV01Golden } from "./fixtures/telemetry-contract-vectors.mjs";
import { sha256Json } from "./helpers/pricing-hash.js";

test("reviewed identity catalog covers priced OpenAI models and explicit aliases, never provider tools", () => {
  const models = REVIEWED_MODEL_CATALOG.filter((entry) => entry.provider === "openai_codex");
  const priced = new Set(APP_OFFICIAL_PRICE_CARDS.filter((card) => card.provider === "openai"
    && card.model !== "openai-provider-tools").flatMap((card) => [card.model, ...(card.aliases ?? [])]));
  assert.deepEqual(models.filter((entry) => entry.pricingStatus !== "unpriced").map((entry) => entry.id).sort(), [...priced].sort());
  assert.deepEqual(models.filter((entry) => entry.pricingStatus === "unpriced").map((entry) => entry.id), ["gpt-5.3-codex-spark", "gpt-6.1-astra", "gpt-6.3-astra-healthcare"]);
  assert.equal(models.length, 49);
  assert.equal(reviewedModelIdentity("gpt-6.3-astra-healthcare").priceModelId, null);
  for (const id of ["gpt-6.3-astra", "gpt-6.2-astra", "gpt-6.2-sol", "gpt-6.2-astra-law", "gpt-6.1-terra", "gpt-6.1-sol", "gpt-6-sol", "gpt-6-luna"]) {
    assert.equal(reviewedModelIdentity(id).priceModelId, id);
    assert.equal(reviewedModelIdentity(id).pricingStatus, "published");
  }
  assert.equal(TELEMETRY_MODEL_IDS.length, new Set(TELEMETRY_MODEL_IDS).size);
  for (const entry of models) {
    assert.equal(Object.isFrozen(entry), true);
    assert.equal(recognizedCodexModelId(entry.id.toUpperCase()), entry.id);
    assert.equal(codexModelPricingStatus(entry.id), entry.pricingStatus === "unpriced" ? "known_unpriced" : "priced");
    assert.equal(codexModelAllowanceTrack(entry.id), entry.allowanceTrack);
    assert.equal(reviewedModelIdentity(entry.id), entry);
  }
  assert.notEqual(reviewedModelIdentity("gpt-5.5-codex"), reviewedModelIdentity("gpt-5.5"));
  assert.equal(reviewedModelIdentity("gpt-5.5-codex").pricingStatus, "assumed_alias");
  assert.equal(reviewedModelIdentity("gpt-5.3-codex-spark").priceModelId, null);
  for (const [id, label] of [
    ["gpt-6.2-astra", "GPT-6.2 Astra"], ["gpt-6.2-sol", "GPT-6.2 Sol"],
    ["gpt-6.2-astra-law", "GPT-6.2 Astra for Law"],
    ["gpt-6.3-astra", "GPT-6.3 Astra"],
    ["gpt-6.3-astra-healthcare", "GPT-6.3 Astra Healthcare"],
  ]) {
    assert.equal(reviewedModelIdentity(id).label, label);
    assert.equal(publicCatalog.reviewedModelIdentity(id).label, label);
  }
  for (const value of ["gpt-6t", "gpt-6-astra-private", "gpt-6.1-sol-private", "gpt-6.1-terra-private", "gpt-6.1-terra-wm", "gpt-6-sol-private", "gpt-6-luna-wm", "gpt-6.2", "gpt-6.2-astra-preview", "gpt-6.2-sol-2026-11-17", "gpt-6.2-astra-law-preview", "gpt-6.3-astra-2026-12-11", "gpt-6.3-astra-preview", "gpt-6.3-astra-healthcare-preview", "openai-provider-tools", "gpt-5.6-sol/sensitive", null, {}]) {
    assert.equal(reviewedModelIdentity(value), null);
    assert.equal(recognizedCodexModelId(value), null);
  }
});

test("package, browser and closed upload schemas preserve all reviewed models and provider boundaries", async () => {
  assert.deepEqual(browser.REVIEWED_MODEL_CATALOG, REVIEWED_MODEL_CATALOG);
  assert.deepEqual(browser.TELEMETRY_MODEL_IDS, TELEMETRY_MODEL_IDS);
  // Existing enum positions remain stable; newly reviewed identities append.
  assert.deepEqual(TELEMETRY_MODEL_IDS.slice(0, 15), [
    "unknown", "gpt-4.1", "gpt-5", "gpt-5.4", "gpt-5.4-mini", "gpt-5.5",
    "gpt-5.5-codex", "gpt-5.6-luna", "gpt-5.6-sol", "gpt-5.6-terra",
    "claude-fable-5", "claude-haiku-4-5-20251001", "claude-opus-4-8",
    "claude-sonnet-4-6", "claude-sonnet-5",
  ]);
  assert.deepEqual(TELEMETRY_MODEL_IDS.slice(-13), [
    "gpt-6-luna",
    "gpt-6.1-astra", "claude-fable-5-1", "claude-mythos-5-1",
    "claude-opus-5", "claude-opus-5-5", "gpt-6.1-sol", "gpt-6.1-terra", "gpt-6.2-astra", "gpt-6.2-sol", "gpt-6.2-astra-law",
    "gpt-6.3-astra", "gpt-6.3-astra-healthcare",
  ]);
  assert.equal(sha256Json(TELEMETRY_MODEL_IDS.slice(0, -5)),
    "c2aba9916b92e2d79620ba9a745615b4cef9cdcf1df444c2c715c1a4d66b7898");
  const schema = JSON.parse(await readFile(new URL("../packages/telemetry-contract/schemas/v0.2/usage-event.schema.json", import.meta.url), "utf8"));
  assert.deepEqual([...schema.properties.modelId.enum].sort(), [...TELEMETRY_MODEL_IDS].sort());
  const validateId = new Ajv().compile(schema.properties.modelId);
  for (const modelId of REVIEWED_CODEX_MODEL_IDS) {
    const record = telemetryV01Golden();
    record.usageEvents[0].modelId = modelId;
    assert.equal(validateId(modelId), true);
    assert.equal(parseTelemetryContribution(record), record);
    assert.equal(browser.parseTelemetryContribution(record), record);
    record.usageEvents[0].provider = "anthropic_claude_code";
    assert.throws(() => parseTelemetryContribution(record));
  }
  for (const modelId of ["gpt-6t", "o3-private", "unknown-model-content", "gpt-6.3-astra-2026-12-11", "gpt-6.3-astra-healthcare-preview"]) assert.equal(validateId(modelId), false);
});

test("requested effort mapping is model-specific and does not assert cache or effective update state", () => {
  for (const [model, effort, expected] of [
    ["gpt-6-astra", "ultra", "xhigh"], ["gpt-6-astra", "max", "max"],
    ["gpt-6-astra", "xhigh", "xhigh"], ["gpt-5.6-sol", "ultra", "max"],
    ["gpt-6t", "ultra", "ultra"], ["claude-sonnet-5", "ultra", "ultra"],
    ["gpt-6-astra", "custom-private", null],
    ["gpt-6.1-terra", "ultra", "ultra"], ["gpt-6.1-terra", "max", "max"],
  ]) {
    assert.equal(codexRequestReasoningEffort(model, effort), expected);
    assert.equal(browser.codexRequestReasoningEffort(model, effort), expected);
  }
  assert.equal(codexCacheReasoningConfiguration("gpt-6-astra", "ultra"), "ultra");
  assert.equal(codexCacheReasoningConfiguration("gpt-6-astra", "xhigh"), "xhigh");
  assert.equal(codexCacheReasoningConfiguration("gpt-6-astra", "max"), "max");
  assert.equal(codexCacheReasoningConfiguration("gpt-5.6-sol", "ultra"), "max");
  assert.equal(codexCacheReasoningConfiguration("gpt-6t", "ultra"), "ultra");
  assert.equal(codexCacheReasoningConfiguration("gpt-6.1-terra", "ultra"), "ultra");
  assert.equal(codexCacheReasoningConfiguration("gpt-6-astra", "unreviewed"), null);
  assert.equal(browser.codexCacheReasoningConfiguration("gpt-6-astra", "ultra"), "ultra");
});

test("GPT-6.2 retains every Codex thinking level and distinguishes Ultra from xhigh cache configuration", () => {
  for (const api of [
    { codexRequestReasoningEffort, codexCacheReasoningConfiguration }, browser, publicCatalog,
  ]) {
    for (const model of ["gpt-6.2-astra", "gpt-6.2-sol"]) {
      for (const effort of ["low", "medium", "high", "xhigh", "max", "ultra"]) {
        assert.equal(api.codexRequestReasoningEffort(model, effort), effort === "ultra" ? "xhigh" : effort);
        assert.equal(api.codexCacheReasoningConfiguration(model, effort), effort);
      }
      assert.equal(api.codexRequestReasoningEffort(`${model}-preview`, "ultra"), "ultra");
      assert.equal(api.codexRequestReasoningEffort(model, "private-custom-effort"), null);
    }
    assert.equal(api.codexRequestReasoningEffort("gpt-6.2-astra-law", "ultra"), "ultra");
    assert.equal(api.codexCacheReasoningConfiguration("gpt-6.2-astra-law", "ultra"), "ultra");
  }
});

test("GPT-6.3 Astra keeps the observed Codex Persistent configuration separate from fixed request effort", () => {
  for (const api of [
    { codexRequestReasoningEffort, codexCacheReasoningConfiguration }, browser, publicCatalog,
  ]) {
    const base = "gpt-6.3-astra";
    const healthcare = "gpt-6.3-astra-healthcare";
    for (const effort of ["low", "medium", "high", "xhigh", "max"]) {
      assert.equal(api.codexRequestReasoningEffort(base, effort), effort);
      assert.equal(api.codexCacheReasoningConfiguration(base, effort), effort);
    }
    assert.equal(api.codexRequestReasoningEffort(base, "ultra"), "xhigh");
    assert.equal(api.codexCacheReasoningConfiguration(base, "ultra"), "ultra");
    assert.equal(api.codexRequestReasoningEffort(base, "persistent"), null);
    assert.equal(api.codexCacheReasoningConfiguration(base, "persistent"), "persistent");
    assert.equal(api.codexRequestReasoningEffort(healthcare, "ultra"), "ultra");
    assert.equal(api.codexCacheReasoningConfiguration(healthcare, "persistent"), null);
    assert.equal(api.codexCacheReasoningConfiguration(`${base}-preview`, "persistent"), null);
  }
});

test("the exported vocabulary contract accepts the shipped catalog and refuses broken identities", () => {
  const complete = assertReviewedModelCatalogCompleteness();
  assert.equal(complete.version, REVIEWED_MODEL_CATALOG_VERSION);
  assert.equal(complete.identityCount, REVIEWED_MODEL_CATALOG.length);
  assert.deepEqual(complete.modelIds, REVIEWED_MODEL_CATALOG.map((entry) => entry.id));
  assert.equal(Object.isFrozen(complete.identities), true);
  // A label is site-visible copy, deliberately outside the compared vocabulary.
  assert.equal(Object.hasOwn(complete.identities[0], "label"), false);
  assert.deepEqual(complete.identities[0], {
    id: REVIEWED_MODEL_CATALOG[0].id,
    provider: REVIEWED_MODEL_CATALOG[0].provider,
    allowanceTrack: REVIEWED_MODEL_CATALOG[0].allowanceTrack,
    pricingStatus: REVIEWED_MODEL_CATALOG[0].pricingStatus,
    priceModelId: REVIEWED_MODEL_CATALOG[0].priceModelId,
  });

  const entry = (overrides = {}) => Object.freeze({
    id: "gpt-x", label: "GPT X", provider: "openai_codex",
    allowanceTrack: "primary", pricingStatus: "published", priceModelId: "gpt-x",
    ...overrides,
  });
  const refuses = (catalog, pattern) =>
    assert.throws(() => assertReviewedModelCatalogCompleteness({ catalog }), pattern);
  assert.doesNotThrow(() => assertReviewedModelCatalogCompleteness({ catalog: [entry()] }));
  assert.doesNotThrow(() => assertReviewedModelCatalogCompleteness({
    catalog: [entry(), entry({ id: "gpt-x-mini", priceModelId: "gpt-x" })],
  }));
  refuses([], /non-empty array/u);
  refuses("not-a-catalog", /non-empty array/u);
  refuses([null], /must be an object/u);
  refuses([entry(), entry()], /is listed more than once/u);
  refuses([entry({ id: "GPT-X" })], /bounded lowercase identity/u);
  refuses([entry({ id: `gpt-${"x".repeat(90)}` })], /bounded lowercase identity/u);
  refuses([entry({ label: "" })], /bounded single-line label/u);
  refuses([entry({ label: "  padded  " })], /bounded single-line label/u);
  refuses([entry({ label: "line\nbreak" })], /bounded single-line label/u);
  refuses([entry({ provider: "openai" })], /unreviewed provider/u);
  refuses([entry({ allowanceTrack: "bonus" })], /unreviewed allowance track/u);
  refuses([entry({ pricingStatus: "free" })], /unreviewed pricing status/u);
  refuses([entry({ pricingStatus: "unpriced" })], /pricing status with a price identity/u);
  refuses([entry({ priceModelId: "gpt-absent" })], /prices against an unreviewed/u);
  refuses([{ ...entry() }], /is not frozen/u);
  refuses([Object.freeze({ ...entry(), extra: 1 })], /does not carry exactly/u);
});

// Pass-through days (KC-3) ship each declared model name verbatim, and the
// projection names its provider only when the name is byte-equal to a
// compiled catalog id. A compiled id that is removed, re-cased or moved to
// another provider flips already-uploaded pass-through days from
// `openai_codex` to `unknown` (or between providers), which the server's
// frozen correction proof refuses forever: the device's domain wedges.
// Adding an id flips `unknown` to `openai_codex`; that needs the id on the
// deployed server's correction allowlist (F4) until correction v2 is live,
// and it stalls the domain for at most one marker bracket because the
// attribution delta of a provider promotion (D-ATTR) is not built (PLAN D-12).
// Snapshot of 0.1.32's compiled `[...OPENAI_CODEX_MODEL_IDS,
// ...ANTHROPIC_CLAUDE_MODEL_IDS]`. Append to it in the same change that adds
// a compiled id; never edit or remove a row.
const COMPILED_MODEL_IDENTITY_FLOOR = Object.freeze([
  ["codex-auto-review", "openai_codex"],
  ["gpt-4-turbo-2024-04-09", "openai_codex"],
  ["gpt-4.1", "openai_codex"],
  ["gpt-4.1-mini", "openai_codex"],
  ["gpt-4.1-nano", "openai_codex"],
  ["gpt-4o", "openai_codex"],
  ["gpt-4o-2024-05-13", "openai_codex"],
  ["gpt-4o-mini", "openai_codex"],
  ["gpt-5", "openai_codex"],
  ["gpt-5-codex", "openai_codex"],
  ["gpt-5-mini", "openai_codex"],
  ["gpt-5-nano", "openai_codex"],
  ["gpt-5-pro", "openai_codex"],
  ["gpt-5.1", "openai_codex"],
  ["gpt-5.1-codex", "openai_codex"],
  ["gpt-5.1-codex-mini", "openai_codex"],
  ["gpt-5.2", "openai_codex"],
  ["gpt-5.2-codex", "openai_codex"],
  ["gpt-5.2-pro", "openai_codex"],
  ["gpt-5.3-codex", "openai_codex"],
  ["gpt-5.3-codex-spark", "openai_codex"],
  ["gpt-5.4", "openai_codex"],
  ["gpt-5.4-mini", "openai_codex"],
  ["gpt-5.4-nano", "openai_codex"],
  ["gpt-5.4-pro", "openai_codex"],
  ["gpt-5.5", "openai_codex"],
  ["gpt-5.5-codex", "openai_codex"],
  ["gpt-5.5-pro", "openai_codex"],
  ["gpt-5.6-luna", "openai_codex"],
  ["gpt-5.6-sol", "openai_codex"],
  ["gpt-5.6-sol-wm", "openai_codex"],
  ["gpt-5.6-terra", "openai_codex"],
  ["gpt-6-astra", "openai_codex"],
  ["o1", "openai_codex"],
  ["o1-pro", "openai_codex"],
  ["o3", "openai_codex"],
  ["o3-mini", "openai_codex"],
  ["o3-pro", "openai_codex"],
  ["o4-mini", "openai_codex"],
  ["gpt-6-sol", "openai_codex"],
  ["gpt-6-luna", "openai_codex"],
  ["gpt-6.1-astra", "openai_codex"],
  ["gpt-6.1-sol", "openai_codex"],
  ["gpt-6.1-terra", "openai_codex"],
  ["gpt-6.2-astra", "openai_codex"],
  ["gpt-6.2-astra-law", "openai_codex"],
  ["gpt-6.2-sol", "openai_codex"],
  ["gpt-6.3-astra", "openai_codex"],
  ["gpt-6.3-astra-healthcare", "openai_codex"],
  ["claude-fable-5", "anthropic_claude_code"],
  ["claude-fable-5-1", "anthropic_claude_code"],
  ["claude-haiku-4-5-20251001", "anthropic_claude_code"],
  ["claude-mythos-5-1", "anthropic_claude_code"],
  ["claude-opus-4-8", "anthropic_claude_code"],
  ["claude-opus-5", "anthropic_claude_code"],
  ["claude-opus-5-5", "anthropic_claude_code"],
  ["claude-sonnet-4-6", "anthropic_claude_code"],
  ["claude-sonnet-5", "anthropic_claude_code"],
]);

test("compiled model identities are append-only for pass-through projection", () => {
  const wedge = "compiled model ids are append-only, lowercase and provider-stable: "
    + "a change wedges pass-through days (see COMPILED_MODEL_IDENTITY_FLOOR)";
  const compiled = [
    ...OPENAI_CODEX_MODEL_IDS.map((id) => [id, "openai_codex"]),
    ...ANTHROPIC_CLAUDE_MODEL_IDS.map((id) => [id, "anthropic_claude_code"]),
  ];
  for (const [id, provider] of COMPILED_MODEL_IDENTITY_FLOOR) {
    assert.equal(recognizedExportModelId(id), id, `${id}: ${wedge}`);
    assert.equal(exportModelProvider(id), provider, `${id}: ${wedge}`);
    assert.deepEqual(projectTelemetryModelIdentity({
      model_id: "unknown", model_token_disposition: "wire_token", model_token: id,
    }, { passThrough: true }), { modelId: id, provider }, `${id}: ${wedge}`);
  }
  for (const [id, provider] of compiled) {
    assert.equal(id, id.toLowerCase(), `${id}: ${wedge}`);
    assert.deepEqual(guardCatalogToken(id), { status: "token", token: id }, `${id}: ${wedge}`);
    assert.equal(REVIEWED_MODEL_CATALOG.find((entry) => entry.id === id)?.provider, provider);
  }
  assert.equal(new Set(compiled.map(([id]) => id)).size, compiled.length);
  assert.deepEqual(
    compiled.map((pair) => pair.join("\0")).sort(),
    COMPILED_MODEL_IDENTITY_FLOOR.map((pair) => pair.join("\0")).sort(),
    "a newly compiled id extends COMPILED_MODEL_IDENTITY_FLOOR in the same change (F4, D-ATTR)",
  );
});
