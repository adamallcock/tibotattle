import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { NOVEMBER17_ADMIN_MODEL_CONFIG, NOVEMBER17_ADMIN_MODEL_HISTORY_CATALOG_VERSION } from "@app-usagemonitor/telemetry-contract";
import {
  assertCatalogManifestSuccessor, canonicalCatalogPayloadText, signCatalogPayload,
  verifyCatalogEnvelope, webCryptoSha256Hex, type CatalogManifest,
} from "../src/catalog-manifest";
import {
  ADMIN_COMMUNITY_ALLOWANCE_MODELS_BASIS, ADMIN_COMMUNITY_ALLOWANCE_MODELS_GATE,
  buildAdminCommunityAllowancePreview, buildCommunityModelCompositionDayFromSummary,
} from "../src/admin-community-allowance";
import { originCatalogSnapshot } from "../src/analytics-v2/origin-catalog";
import { readPostgresAdminAllowancePreview } from "../src/postgres-admin-allowance-preview";
import type { PostgresPool } from "../src/postgres-client";

const NOW = Date.parse("2027-01-05T12:00:00.000Z");
const BASE: CatalogManifest = JSON.parse(readFileSync(
  new URL("../../../config/catalog/published/manifest-0003.payload.json", import.meta.url), "utf8",
));

async function signedSnapshot() {
  const next = structuredClone(BASE);
  next.version = BASE.version + 1;
  next.previousVersion = BASE.version;
  next.previousDigest = await webCryptoSha256Hex(canonicalCatalogPayloadText(BASE));
  next.projectedFromCommit = null;
  next.compat.catalogVersion = "reviewed-model-catalog-2027-01-04.1";
  next.models[0]!.label = "Synthetic updated label";
  next.models.push({ id: "gpt-synthetic-next", label: "Synthetic Next", provider: "openai_codex",
    allowanceTrack: "primary", pricingStatus: "unpriced", priceModelId: null, hidden: true });
  const pair = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]) as CryptoKeyPair;
  const privateKeyPkcs8 = new Uint8Array(await crypto.subtle.exportKey("pkcs8", pair.privateKey) as ArrayBuffer);
  const raw = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey) as ArrayBuffer);
  const keyId = "synthetic-catalog-test";
  const signed = await signCatalogPayload({ payloadText: canonicalCatalogPayloadText(next), keyId, privateKeyPkcs8 });
  const verified = await verifyCatalogEnvelope(signed.envelopeText, {
    trustedKeys: [{ keyId, publicKey: btoa(String.fromCharCode(...raw)) }],
  });
  await assertCatalogManifestSuccessor({ held: BASE, heldDigest: next.previousDigest!,
    next: verified.manifest, digest: webCryptoSha256Hex });
  return originCatalogSnapshot({ identity: { pin: { mode: "pinned", version: next.version },
    manifestVersion: next.version }, selection: { manifestVersion: next.version,
    manifestDigest: verified.digest, registrySha256: next.compat.registrySha256, manifest: verified.manifest },
    readStartedAtMs: NOW });
}

function previewFor(catalog: NonNullable<Awaited<ReturnType<typeof signedSnapshot>>["current"]>["allowanceCatalog"]) {
  const day = buildCommunityModelCompositionDayFromSummary({
    mediansByModel: new Map([["gpt-6.3-astra", { median: 123, participantCount: 1 }]]),
    fittedParticipantCount: 1, unstableParticipantCount: 0, staleParticipantCount: 0,
    refusedParticipantCount: 0, v1ParticipantCount: 1, unsupportedSourceParticipantCount: 0,
  }, "2027-01-04");
  return buildAdminCommunityAllowancePreview([], NOW, [], {
    modelConfig: catalog.models, basis: ADMIN_COMMUNITY_ALLOWANCE_MODELS_BASIS,
    gate: ADMIN_COMMUNITY_ALLOWANCE_MODELS_GATE, days: [
      { ...day, day: "2027-01-03", catalogVersion: NOVEMBER17_ADMIN_MODEL_HISTORY_CATALOG_VERSION, values: [] },
      { ...day, catalogVersion: catalog.version },
    ],
  } as never);
}

function poolFor(preview: unknown, stamp = "4"): PostgresPool {
  return { connect: async () => ({
    query: async (sql: string) => ({ rows: sql.includes('FROM "synthetic_schema"."analytics_v2_preview"')
      ? [{ preview_text: JSON.stringify(preview), manifest_version: stamp }] : [], rowCount: null }),
    release: () => {},
  }) } as PostgresPool;
}

describe("authenticated admin allowance catalog binding", () => {
  it("binds only a validated signed catalog and preserves the stored DTO for other readers", async () => {
    const snapshot = await signedSnapshot();
    const catalog = snapshot.current!.allowanceCatalog;
    const preview = previewFor(catalog);
    const pool = poolFor(preview);
    const read = (options = {}) => readPostgresAdminAllowancePreview(pool, "synthetic_schema", NOW, snapshot, options);
    const raw = await read();
    expect(raw).not.toHaveProperty("catalogBinding");
    const bound = await read({ includeCatalogBinding: true });
    expect(bound).toMatchObject({ catalogBinding: {
      schemaVersion: "admin-allowance-catalog-binding-v0.1", catalogVersion: catalog.version, models: catalog.models,
      historicalCatalogs: [{ catalogVersion: NOVEMBER17_ADMIN_MODEL_HISTORY_CATALOG_VERSION, models: NOVEMBER17_ADMIN_MODEL_CONFIG }],
    } });
    const { catalogBinding: _binding, ...stored } = bound!;
    expect(stored).toEqual(raw);
    expect(catalog.models.at(-1)?.modelId).toBe("gpt-synthetic-next");
  });

  it("refuses mismatched labels, unknown day versions, tuples and unserved stamps", async () => {
    const snapshot = await signedSnapshot();
    const preview = previewFor(snapshot.current!.allowanceCatalog);
    for (const edit of [
      (p: typeof preview) => { (p.models.modelConfig[0] as { label: string }).label = "unbound"; },
      (p: typeof preview) => { (p.models.days[1] as { catalogVersion: string }).catalogVersion = "unknown"; },
      (p: typeof preview) => { (p.models.days[1]!.values as unknown as unknown[]).push(["unknown", 2, 1]); },
    ]) {
      const changed = structuredClone(preview);
      edit(changed);
      expect(await readPostgresAdminAllowancePreview(poolFor(changed), "synthetic_schema", NOW, snapshot,
        { includeCatalogBinding: true })).toBeNull();
    }
    expect(await readPostgresAdminAllowancePreview(poolFor(preview, "5"), "synthetic_schema", NOW, snapshot,
      { includeCatalogBinding: true })).toBeNull();
  });
});
