/**
 * Composition of the signed model-catalog feed for the local companion
 * (K-MANIFEST KC-2a): which build may poll, and the closed route DTO.
 *
 * Only the stable production desktop app sets the environment marker (the
 * same builds that run the production updater). Development, unpackaged, QA
 * and rehearsal launches never poll. The feed URL is derived from the
 * reviewed public origin plus the fixed feed path; there is no separate
 * endpoint key.
 *
 * `GET /api/local/catalog` serves `projectLocalModelCatalog`: the active
 * catalog's identity, its Codex model rows and content-free feed diagnostics.
 * It never carries a URL, header, error text, key material or an
 * unrecognised token.
 */
import { DEPLOYMENT_ENDPOINTS } from "../../config/deployment-endpoints.js";
import {
  CATALOG_FEED_COUNTER_KEYS,
  CATALOG_FEED_PATH_PREFIX,
  CATALOG_FEED_REASONS,
  CATALOG_FEED_STATES,
} from "./catalog-feed.js";

export { CATALOG_FEED_PATH_PREFIX };
export const CATALOG_FEED_ENVIRONMENT_KEY = "USAGE_MONITOR_CATALOG_FEED";
export const CATALOG_FEED_PRODUCTION_MARKER = "production-v1";
export const LOCAL_MODEL_CATALOG_SCHEMA_VERSION = "local-model-catalog-v1";
export const LOCAL_MODEL_CATALOG_MAX_MODELS = 512;

const CONTEXT_SOURCES = new Set(["compiled", "bundled", "fetched"]);
const EQUIVALENCES = new Set(["compiled", "compiled_equivalent", "recognition_extension", "manifest"]);
const PRICING_STATUSES = new Set(["priced", "known_unpriced"]);
const ALLOWANCE_TRACKS = new Set(["primary", "spark"]);
const FEED_STATES = new Set(CATALOG_FEED_STATES);
const FEED_REASONS = new Set(CATALOG_FEED_REASONS);
const MODEL_ID = /^[a-z0-9._:-]{1,64}$/u;
const MODEL_LABEL = /^[^\p{C}]{1,80}$/u;
const TEXT_IDENTIFIER = /^[A-Za-z0-9._:-]{1,128}$/u;
const HEX64 = /^[0-9a-f]{64}$/u;
const INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/u;
const MAX_MANIFEST_VERSION = 2 ** 31 - 1;
const COUNTER_MAX = 2 ** 31 - 1;

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function canonicalHttpsOrigin(value) {
  if (typeof value !== "string" || value.length === 0 || value.length > 256) return false;
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    return false;
  }
  return parsed.protocol === "https:"
    && parsed.hostname !== ""
    && parsed.username === ""
    && parsed.password === ""
    && parsed.pathname === "/"
    && parsed.search === ""
    && parsed.hash === ""
    && parsed.origin === value;
}

/**
 * The feed configuration for this process. Absent marker: disabled
 * (`not_production_app`); any other value than the production marker:
 * disabled (`marker_invalid`); otherwise enabled against the reviewed public
 * origin, re-checked as a canonical HTTPS origin.
 */
export function selectCatalogFeedConfiguration({
  environment,
  origin = DEPLOYMENT_ENDPOINTS.public.origin,
} = {}) {
  if (!isObject(environment)) throw new TypeError("environment must be an object");
  if (!canonicalHttpsOrigin(origin)) throw new TypeError("origin must be a canonical HTTPS origin");
  const marker = environment[CATALOG_FEED_ENVIRONMENT_KEY];
  if (marker === undefined) return Object.freeze({ status: "disabled", reason: "not_production_app" });
  if (marker !== CATALOG_FEED_PRODUCTION_MARKER) return Object.freeze({ status: "disabled", reason: "marker_invalid" });
  return Object.freeze({ status: "enabled", channel: "production", origin });
}

function nullableManifestVersion(value) {
  return value === null || (Number.isSafeInteger(value) && value >= 1 && value <= MAX_MANIFEST_VERSION);
}

function nullableDigest(value) {
  return value === null || (typeof value === "string" && HEX64.test(value));
}

function nullableInstant(value) {
  return value === null || (typeof value === "string" && INSTANT.test(value) && Number.isFinite(Date.parse(value)));
}

function projectModels(models) {
  if (!Array.isArray(models)) throw new TypeError("readContext.models must be a list");
  const rows = models.map((row) => {
    if (!isObject(row)
        || typeof row.id !== "string" || !MODEL_ID.test(row.id)
        || typeof row.label !== "string" || !MODEL_LABEL.test(row.label)
        || row.provider !== "openai_codex"
        || !PRICING_STATUSES.has(row.pricingStatus)
        || !ALLOWANCE_TRACKS.has(row.allowanceTrack)
        || typeof row.hidden !== "boolean") {
      throw new TypeError("readContext.models must hold closed Codex model rows");
    }
    return {
      id: row.id,
      label: row.label,
      provider: "openai_codex",
      pricingStatus: row.pricingStatus,
      allowanceTrack: row.allowanceTrack,
      hidden: row.hidden,
    };
  });
  rows.sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0));
  return rows.slice(0, LOCAL_MODEL_CATALOG_MAX_MODELS);
}

function projectActive(readContext) {
  const identity = readContext.cacheIdentity;
  if (!CONTEXT_SOURCES.has(readContext.source)
      || !EQUIVALENCES.has(readContext.equivalence)
      || !nullableManifestVersion(readContext.manifestVersion)
      || !nullableDigest(readContext.manifestDigest)
      || typeof readContext.catalogVersion !== "string" || !TEXT_IDENTIFIER.test(readContext.catalogVersion)
      || !isObject(identity)
      || typeof identity.priceRegistryVersion !== "string" || !TEXT_IDENTIFIER.test(identity.priceRegistryVersion)
      || !nullableInstant(identity.priceRegistryObservedAt) || identity.priceRegistryObservedAt === null) {
    throw new TypeError("readContext must be a local catalog context");
  }
  return {
    source: readContext.source,
    manifestVersion: readContext.manifestVersion,
    manifestDigest: readContext.manifestDigest,
    equivalence: readContext.equivalence,
    catalogVersion: readContext.catalogVersion,
    registryVersion: identity.priceRegistryVersion,
    registryObservedAt: identity.priceRegistryObservedAt,
  };
}

function projectFeed(diagnostics) {
  const counters = diagnostics.counters;
  if (!FEED_STATES.has(diagnostics.state)
      || (diagnostics.reason !== null && !FEED_REASONS.has(diagnostics.reason))
      || !nullableInstant(diagnostics.lastAttemptAt)
      || !nullableInstant(diagnostics.lastSuccessAt)
      || !nullableInstant(diagnostics.nextAttemptAt)
      || !Number.isSafeInteger(diagnostics.consecutiveFailures)
      || diagnostics.consecutiveFailures < 0 || diagnostics.consecutiveFailures > COUNTER_MAX
      || !isObject(counters)
      || !CATALOG_FEED_COUNTER_KEYS.every((key) => Number.isSafeInteger(counters[key])
        && counters[key] >= 0 && counters[key] <= COUNTER_MAX)) {
    throw new TypeError("diagnostics must be catalog feed diagnostics");
  }
  return {
    state: diagnostics.state,
    reason: diagnostics.reason,
    lastAttemptAt: diagnostics.lastAttemptAt,
    lastSuccessAt: diagnostics.lastSuccessAt,
    nextAttemptAt: diagnostics.nextAttemptAt,
    consecutiveFailures: diagnostics.consecutiveFailures,
    counters: Object.fromEntries(CATALOG_FEED_COUNTER_KEYS.map((key) => [key, counters[key]])),
  };
}

function projectCandidate(candidate) {
  if (candidate === null) return null;
  if (!isObject(candidate) || !nullableManifestVersion(candidate.manifestVersion) || candidate.manifestVersion === null
      || !nullableDigest(candidate.manifestDigest) || candidate.manifestDigest === null) {
    throw new TypeError("diagnostics.candidate must be { manifestVersion, manifestDigest }");
  }
  return { manifestVersion: candidate.manifestVersion, manifestDigest: candidate.manifestDigest };
}

function projectPending(pending) {
  if (pending === null) return null;
  if (!isObject(pending) || !nullableManifestVersion(pending.manifestVersion) || pending.manifestVersion === null
      || !nullableInstant(pending.activateAt) || pending.activateAt === null) {
    throw new TypeError("diagnostics.pending must be { manifestVersion, activateAt }");
  }
  return { manifestVersion: pending.manifestVersion, activateAt: pending.activateAt };
}

/**
 * The closed `local-model-catalog-v1` route DTO. Every value is re-checked
 * against its closed shape; nothing else from the context or the feed is
 * copied.
 */
export function projectLocalModelCatalog({ readContext, diagnostics } = {}) {
  if (!isObject(readContext)) throw new TypeError("readContext must be a local catalog context");
  if (!isObject(diagnostics)) throw new TypeError("diagnostics must be catalog feed diagnostics");
  return {
    schemaVersion: LOCAL_MODEL_CATALOG_SCHEMA_VERSION,
    active: projectActive(readContext),
    candidate: projectCandidate(diagnostics.candidate ?? null),
    pending: projectPending(diagnostics.pending ?? null),
    models: projectModels(readContext.models),
    feed: projectFeed(diagnostics),
  };
}
