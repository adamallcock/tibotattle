import { basename, dirname, join } from "node:path";
import {
  CATALOG_MAX_ENVELOPE_BYTES,
  CATALOG_RELEASE_ANCHOR,
  verifyCatalogEnvelope,
} from "@app-usagemonitor/telemetry-contract/catalog-manifest";
import { catalogTrustedKeys } from "@app-usagemonitor/telemetry-contract/catalog-manifest-keys";
import {
  COMPILED_LOCAL_CATALOG_CONTEXT,
  cacheMatchesCatalogContext,
  createLocalCatalogContext,
} from "./local-catalog-context.js";
import { readLocalCollectorAccountingCacheIdentity } from "./local-collector-state.js";
import {
  NODE_CATALOG_CRYPTO,
  createOwnerOnlyAutomaticContributionStorageContext,
} from "./platform/index.js";

// Three held envelopes plus the non-adoptable checkpoint envelope and metadata.
const MANIFESTS_FILE_MAX_BYTES = 4 * CATALOG_MAX_ENVELOPE_BYTES + 8192;

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isHeldManifestsFile(file) {
  if (!isRecord(file)) return false;
  const checkpoint = file.schemaVersion === "local-catalog-manifests-v2";
  if (!checkpoint && file.schemaVersion !== "local-catalog-manifests-v1") return false;
  const keys = ["schemaVersion", "confirmed", "candidate", "pending", ...(checkpoint ? ["checkpoint"] : [])];
  return Object.keys(file).length === keys.length && keys.every((key) => Object.hasOwn(file, key))
    && isRecord(file.confirmed)
    && [file.candidate, file.pending].every((slot) => slot === null || isRecord(slot));
}

/**
 * Read the companion's confirmed catalog for a single CLI query. Only the
 * canonical companion index has an associated catalog. No feed is started and
 * no candidate is adopted. A missing or inconsistent receipt uses the
 * compiled catalog.
 */
export async function readLocalUsageCatalog({ indexFile } = {}) {
  if (typeof indexFile !== "string" || basename(indexFile) !== "local-unified-index-v1.sqlite") {
    return COMPILED_LOCAL_CATALOG_CONTEXT;
  }
  const root = dirname(indexFile);
  const storage = createOwnerOnlyAutomaticContributionStorageContext({
    createError: (code) => Object.assign(new Error(code), { code }),
  });
  return readConfirmedUsageCatalog({
    manifestsFile: join(root, "private", "catalog-manifests-v1.json"),
    collectorStateFile: join(root, "local-collector-state-v1.sqlite"),
    storage,
    readIdentity: readLocalCollectorAccountingCacheIdentity,
    trustedKeys: catalogTrustedKeys("production"),
    crypto: NODE_CATALOG_CRYPTO,
    now: Date.now,
  });
}

/** Verify a confirmed envelope and its committed accounting stamp, read only. */
export async function readConfirmedUsageCatalog({
  manifestsFile, collectorStateFile, storage, readIdentity, trustedKeys, crypto, now,
}) {
  try {
    const text = await storage.readSettingsText({
      settingsFile: manifestsFile,
      maximumBytes: MANIFESTS_FILE_MAX_BYTES,
    });
    if (typeof text !== "string" || Buffer.byteLength(text, "utf8") > MANIFESTS_FILE_MAX_BYTES) {
      return COMPILED_LOCAL_CATALOG_CONTEXT;
    }
    const file = JSON.parse(text);
    if (!isHeldManifestsFile(file)) return COMPILED_LOCAL_CATALOG_CONTEXT;
    // Checkpoints, candidates and pending slots cannot authorize a read.
    const verified = await verifyCatalogEnvelope(JSON.stringify(file.confirmed), { trustedKeys, ...crypto });
    if (verified.version < CATALOG_RELEASE_ANCHOR.version
      || (verified.version === CATALOG_RELEASE_ANCHOR.version && verified.digest !== CATALOG_RELEASE_ANCHOR.digest)
      || (verified.version === CATALOG_RELEASE_ANCHOR.version + 1
        && (verified.manifest.previousVersion !== CATALOG_RELEASE_ANCHOR.version
          || verified.manifest.previousDigest !== CATALOG_RELEASE_ANCHOR.digest))
      || Date.parse(verified.manifest.activateAt) > now()) return COMPILED_LOCAL_CATALOG_CONTEXT;
    const context = await createLocalCatalogContext({ verified, source: "fetched" });
    const stamp = await readIdentity({ stateFile: collectorStateFile });
    if (!cacheMatchesCatalogContext(stamp, context)) return COMPILED_LOCAL_CATALOG_CONTEXT;
    return context;
  } catch {
    return COMPILED_LOCAL_CATALOG_CONTEXT;
  }
}
