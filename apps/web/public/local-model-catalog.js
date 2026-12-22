// Closed, local-only display contract. The companion verifies signed manifests.
// A malformed or unavailable response never authorizes a new model identity.
import { REVIEWED_CODEX_MODEL_IDS } from "./telemetry-shared.generated.js";

const compiled = new Set([...REVIEWED_CODEX_MODEL_IDS, "unknown"]);
const keys = (value, expected) => value !== null && typeof value === "object" && !Array.isArray(value)
  && Object.keys(value).length === expected.length && expected.every(key => Object.hasOwn(value, key));
const version = value => Number.isSafeInteger(value) && value >= 1 && value <= 2 ** 31 - 1;
const digest = value => typeof value === "string" && /^[0-9a-f]{64}$/u.test(value);
const instant = value => typeof value === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/u.test(value)
  && Number.isFinite(Date.parse(value));
const identifier = value => typeof value === "string" && /^[A-Za-z0-9._:-]{1,128}$/u.test(value);
const modelId = value => typeof value === "string" && /^[a-z0-9][a-z0-9._:-]{0,63}$/u.test(value)
  && !["unknown", "unrecognized", "missing", "other", "constructor", "prototype"].includes(value);
const modelLabel = value => typeof value === "string" && /^[\p{L}\p{N}][\p{L}\p{N} .+_()×·/:-]{0,79}$/u.test(value);
const counterKeys = Object.freeze([
  "attempts", "unchanged", "adoptedCandidate", "adoptedPending", "activatedPending",
  "confirmed", "confirmedEquivalent", "confirmedOnLoad", "quarantined", "quarantinedSkip",
  "deferredBehindPending", "deferredDuringRun", "runFailed", "abnormalExit",
  "networkError", "timeout", "httpStatus", "redirectRefused", "tooLarge", "bodyInvalid",
  "envelopeInvalid", "keyUntrusted", "signatureInvalid", "payloadInvalid", "schemaInvalid",
  "schemaUnsupported", "displayInvalid", "registryShaMismatch",
  "notAppendOnly", "versionRegression", "versionConflict", "chainTooLong", "chainLinkMismatch",
  "schemaNotUsable", "assertionMismatch", "notCoveringCompiled", "compiledCardsChanged",
  "compatInconsistent", "compatAmbiguous", "extensionsDisabled", "modelIdCollision",
  "heldInvalid", "heldForward", "bundledInvalid", "persistFailed", "verificationError",
]);
const feedReasons = new Set([null, "not_production_app", "marker_invalid", "state_newer",
  "state_unavailable", "legacy_accounting_mode", "trusted_keys_invalid"]);

export function normalizeLocalModelCatalog(value) {
  if (!keys(value, ["schemaVersion", "active", "candidate", "pending", "models", "feed"])
      || value.schemaVersion !== "local-model-catalog-v1") return null;
  const a = value.active, f = value.feed;
  if (!keys(a, ["source", "manifestVersion", "manifestDigest", "equivalence", "catalogVersion", "registryVersion", "registryObservedAt"])
      || !["compiled", "bundled", "fetched"].includes(a.source)
      || !["compiled", "compiled_equivalent", "recognition_extension", "manifest"].includes(a.equivalence)
      || !identifier(a.catalogVersion) || !identifier(a.registryVersion) || !instant(a.registryObservedAt)
      || (a.source === "compiled" ? a.manifestVersion !== null || a.manifestDigest !== null || a.equivalence !== "compiled"
        : !version(a.manifestVersion) || !digest(a.manifestDigest) || a.equivalence === "compiled")
      || !(value.candidate === null || keys(value.candidate, ["manifestVersion", "manifestDigest"])
        && version(value.candidate.manifestVersion) && digest(value.candidate.manifestDigest))
      || !(value.pending === null || keys(value.pending, ["manifestVersion", "activateAt"])
        && version(value.pending.manifestVersion) && instant(value.pending.activateAt))
      || !keys(f, ["state", "reason", "lastAttemptAt", "lastSuccessAt", "nextAttemptAt", "consecutiveFailures", "counters"])
      || !["disabled", "read_only", "idle", "waiting", "checking"].includes(f.state)
      || !feedReasons.has(f.reason)
      || ![f.lastAttemptAt, f.lastSuccessAt, f.nextAttemptAt].every(t => t === null || instant(t))
      || !Number.isSafeInteger(f.consecutiveFailures) || f.consecutiveFailures < 0 || f.consecutiveFailures > 2 ** 31 - 1
      || !keys(f.counters, counterKeys)
      || !counterKeys.every(k => Number.isSafeInteger(f.counters[k]) && f.counters[k] >= 0 && f.counters[k] <= 2 ** 31 - 1)
      || !Array.isArray(value.models) || value.models.length === 0 || value.models.length > 512) return null;
  const seen = new Set();
  for (const m of value.models) {
    if (!keys(m, ["id", "label", "provider", "pricingStatus", "allowanceTrack", "hidden"])
        || !modelId(m.id) || !modelLabel(m.label) || m.provider !== "openai_codex"
        || !["priced", "known_unpriced"].includes(m.pricingStatus)
        || !["primary", "spark"].includes(m.allowanceTrack) || typeof m.hidden !== "boolean" || seen.has(m.id)) return null;
    seen.add(m.id);
  }
  return value;
}

let active = null;
let models = new Map();
export function installedLocalModelCatalog() { return active; }
export function installLocalModelCatalog(catalog) {
  // Only accept the validated route, even when called outside the client.
  active = normalizeLocalModelCatalog(catalog);
  models = new Map((active?.models ?? []).map(model => [model.id, Object.freeze({ ...model })]));
  return active;
}
export function isLocalModel(id) { return id === "unknown" || (active ? models.has(id) : compiled.has(id)); }
export function localModelCount() { return active ? models.size + 1 : compiled.size; }
export function localCatalogIdentity(catalog) {
  // Presentation can change while the price registry remains compiled-
  // equivalent. Include labels and recognition, excluding feed diagnostics.
  return catalog ? JSON.stringify([catalog.active, catalog.models]) : null;
}

// A completed poll can reject a response. Only the active catalog describes
// accepted data. Never infer adoption from the transport schedule.
export function localCatalogFeedMessage(feed) {
  if (feed.state === "disabled") return "disabled";
  if (feed.state === "read_only") return feed.reason === "state_newer" ? "newer" : "unavailable";
  if (feed.state === "checking") return "checking";
  if (feed.consecutiveFailures > 0) return feed.lastAttemptAt ? "failedAt" : "failed";
  return feed.lastSuccessAt ? "checked" : "enabled";
}

export function matchesLocalCatalogAccountingStamp(catalog, overview) {
  const pricing = (overview?.overview ?? overview)?.pricing
    ?? (overview?.overview ?? overview)?.live?.pricing;
  if (!catalog || !pricing || typeof pricing !== "object") return false;
  const active = catalog.active;
  if (pricing.registryVersion !== active.registryVersion
      || pricing.registryObservedAt !== active.registryObservedAt) return false;
  const stamp = pricing.catalogManifest;
  // Compiled-equivalent manifests reuse the compiled accounting identity,
  // including when their display labels have changed.
  if (["compiled", "compiled_equivalent"].includes(active.equivalence)) {
    return stamp === undefined || stamp === null;
  }
  return keys(stamp, ["version", "digest"])
    && stamp.version === active.manifestVersion && stamp.digest === active.manifestDigest;
}
