import { createHash, randomUUID } from "node:crypto";
import { lstat, open, realpath, rename, unlink } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join, resolve } from "node:path";
import {
  CATALOG_PUBLIC_ID_PATTERN, CATALOG_PUBLIC_LABEL_PATTERN, projectCatalogManifestV2,
} from "@app-usagemonitor/telemetry-contract/catalog-manifest";
import { CatalogPublicationError, readRegularText } from "./catalog-published.mjs";

export const CATALOG_SOURCE_PATH = "config/catalog/catalog.source.json";
export const CATALOG_IDENTITIES_PATH = "config/catalog/identities.json";
const root = fileURLToPath(new URL("../../", import.meta.url));
// The application bundle stays on its reviewed baseline when the feed advances.
const BUNDLED_MANIFEST_PATH = "config/catalog/published/manifest-0003.payload.json";
const BUNDLED_MANIFEST_SHA256 = "4deb6a24d3800f16a6b58ef0237fbed96a61f408e9f4bb92ff133fb31bbd365b";
const sha = (value) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const invariant = (condition, message) => { if (!condition) throw new Error(message); };
const token = (value) => typeof value === "string" && /^[a-z0-9][a-z0-9._:-]{0,63}$/u.test(value);
const exactKeys = (value, keys) => value !== null && typeof value === "object" && !Array.isArray(value)
  && Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));

// Reject symlinked ancestors as well as unsafe final files. The shared reader
// bounds the actual read and checks ownership, permissions and file identity.
async function readCatalogText(path, label, maxBytes) {
  const absolute = resolve(path);
  try {
    if (await realpath(absolute) !== absolute) throw new Error();
  } catch {
    throw new CatalogPublicationError("CATALOG_PUBLICATION_SOURCE_INVALID", label, { detail: "path" });
  }
  return readRegularText(absolute, { label, maxBytes, code: "CATALOG_PUBLICATION_SOURCE_INVALID" });
}

const [priceRuntime, modelRuntime] = await Promise.all([
  readCatalogText(fileURLToPath(new URL("./catalog-price-runtime.txt", import.meta.url)), "price runtime", 65_536),
  readCatalogText(fileURLToPath(new URL("./catalog-model-runtime.txt", import.meta.url)), "model runtime", 65_536),
]);

export async function readCatalogSource(path = resolve(root, CATALOG_SOURCE_PATH)) {
  return validateCatalogSource(JSON.parse(await readCatalogText(path, CATALOG_SOURCE_PATH, 4 * 1024 * 1024)));
}

export async function bundledCatalogSource(source, { repositoryRoot = root } = {}) {
  const text = await readCatalogText(resolve(repositoryRoot, BUNDLED_MANIFEST_PATH), BUNDLED_MANIFEST_PATH, 778_240);
  invariant(createHash("sha256").update(text).digest("hex") === BUNDLED_MANIFEST_SHA256,
    "Bundled catalog anchor differs");
  const manifest = JSON.parse(text);
  return validateCatalogSource({
    schemaVersion: source.schemaVersion,
    registry: {
      version: manifest.compat.registryVersion,
      sha256: manifest.compat.registrySha256,
      observedAt: manifest.compat.registryObservedAt,
      priceBasis: "official_api_price_not_subscription_allowance",
      historicalDefault: manifest.normalization.historicalDefault,
      sources: manifest.compat.registrySources,
    },
    modelCatalogVersion: manifest.compat.catalogVersion,
    models: manifest.models.map(({ hidden, ...model }) => model),
    priceCards: manifest.priceCards,
    retractions: manifest.retractions,
    reviewedEvidence: source.reviewedEvidence,
    display: manifest.display,
  });
}

export function activeCatalogCards(source) {
  const removed = new Set(source.retractions.map(({ cardId }) => cardId));
  return source.priceCards.filter(({ id }) => !removed.has(id));
}

export function validateCatalogSource(source) {
  invariant(exactKeys(source, ["schemaVersion", "registry", "modelCatalogVersion", "models", "priceCards",
    "retractions", "reviewedEvidence", "display"])
    && source.schemaVersion === "tibotattle-catalog-source-v1", "Unsupported catalog source");
  invariant(exactKeys(source.registry, ["version", "sha256", "observedAt", "priceBasis", "historicalDefault", "sources"]),
    "Invalid registry");
  invariant(Array.isArray(source.models) && source.models.length > 0 && source.models.length <= 4096, "Invalid models");
  invariant(Array.isArray(source.priceCards) && source.priceCards.length <= 4096
    && Array.isArray(source.retractions), "Invalid cards");
  const ids = new Set();
  for (const model of source.models) {
    invariant(exactKeys(model, ["id", "label", "provider", "allowanceTrack", "pricingStatus", "priceModelId"])
      && token(model.id) && !ids.has(model.id), "Duplicate or invalid model");
    ids.add(model.id);
    invariant(["openai_codex", "anthropic_claude_code"].includes(model.provider)
      && ["primary", "spark"].includes(model.allowanceTrack)
      && ["published", "assumed_alias", "unpriced"].includes(model.pricingStatus)
      && typeof model.label === "string" && /^[^\p{C}]{1,80}$/u.test(model.label), "Invalid model row");
    if (model.provider === "openai_codex" && model.allowanceTrack === "primary") {
      invariant(CATALOG_PUBLIC_ID_PATTERN.test(model.id) && CATALOG_PUBLIC_LABEL_PATTERN.test(model.label),
        "Invalid public model identity");
    }
  }
  for (const model of source.models) {
    invariant(model.pricingStatus === "unpriced" ? model.priceModelId === null
      : ids.has(model.priceModelId), "Invalid model price identity");
    if (model.priceModelId !== null) {
      const priced = source.models.find((candidate) => candidate.id === model.priceModelId);
      invariant(priced.provider === model.provider, "Cross-provider model price identity");
    }
  }
  const display = source.display;
  invariant(exactKeys(display, ["publicPins", "publicHidden"])
    && Array.isArray(display.publicPins) && Array.isArray(display.publicHidden), "Missing reviewed display");
  const visible = new Set();
  for (const pin of display.publicPins) {
    const model = source.models.find((candidate) => candidate.id === pin.modelId);
    invariant(exactKeys(pin, ["modelId", "family"]) && model?.provider === "openai_codex" && model.allowanceTrack === "primary"
      && model.pricingStatus === "published" && !model.hidden && !visible.has(model.id)
      && CATALOG_PUBLIC_LABEL_PATTERN.test(model.label)
      && typeof pin.family === "string" && /^[a-z][a-z0-9-]{0,23}$/u.test(pin.family), "Invalid public pin");
    visible.add(model.id);
  }
  invariant(visible.size > 0, "Empty public roster");
  for (const id of display.publicHidden) {
    const model = source.models.find((candidate) => candidate.id === id);
    invariant(model?.provider === "openai_codex" && model.allowanceTrack === "primary"
      && !visible.has(id), "Invalid hidden public model");
    visible.add(id);
  }
  invariant(source.models.every((model) => model.provider !== "openai_codex"
    || model.allowanceTrack !== "primary" || model.hidden || visible.has(model.id)), "Incomplete public roster");
  const cards = new Set();
  for (const card of source.priceCards) {
    invariant(typeof card.id === "string" && !cards.has(card.id), "Duplicate or invalid card");
    cards.add(card.id);
  }
  const removed = new Set();
  for (const r of source.retractions) {
    invariant(cards.has(r.cardId) && !removed.has(r.cardId)
      && ["price_correction", "withdrawn", "superseded"].includes(r.reason)
      && Number.isSafeInteger(r.inVersion) && r.inVersion >= 2
      && Array.isArray(r.supersededBy) && r.supersededBy.every((id) => cards.has(id) && id !== r.cardId),
    "Invalid retraction");
    removed.add(r.cardId);
  }
  invariant(source.registry?.sha256 === sha(activeCatalogCards(source)), "Registry digest does not match active cards");
  invariant(typeof source.registry.version === "string" && typeof source.modelCatalogVersion === "string"
    && Array.isArray(source.registry.sources), "Invalid catalog identity");
  const sources = new Map(source.registry.sources.map((entry) => [entry.evidenceVersion, entry]));
  invariant(sources.size === source.registry.sources.length, "Duplicate evidence version");
  for (const card of activeCatalogCards(source)) {
    const evidence = sources.get(card.metadata?.provenance?.evidence_version);
    invariant(evidence && evidence.provider === card.provider && evidence.url === card.source?.url
      && evidence.observedAt === card.source?.retrieved_at
      && evidence.evidenceVersion === card.source?.version
      && evidence.evidenceSha256 === card.metadata.provenance.evidence_sha256
      && JSON.stringify(evidence.evidenceUrls) === JSON.stringify(card.metadata.provenance.evidence_urls), "Missing card evidence");
  }
  return source;
}

export function catalogCompiledInputs(source) {
  validateCatalogSource(source);
  return {
    priceCards: activeCatalogCards(source),
    registryVersion: source.registry.version,
    registrySha256: source.registry.sha256,
    registryObservedAt: source.registry.observedAt,
    registrySources: source.registry.sources,
    registryHistoricalDefault: source.registry.historicalDefault,
    modelCatalog: source.models,
    modelCatalogVersion: source.modelCatalogVersion,
  };
}

// Keep the wire vocabulary and pricing rules anchored to the predecessor.
// A catalog publication cannot authorize new providers, plans or speed rules.
export function projectCatalogManifestFromSource(source, { release, previous, display = source.display }) {
  invariant(previous && display, "A predecessor and reviewed display are required");
  const compiled = catalogCompiledInputs(source);
  const manifest = projectCatalogManifestV2({
    ...compiled,
    providers: previous.providers,
    speeds: previous.speeds,
    planTypes: previous.plans.map((plan) => plan.id),
    planDisplayNames: Object.fromEntries(previous.plans.map((plan) => [plan.id, plan.label])),
    fastModeAssumedMultiplier: Number(previous.assertions.fastModeAssumedMultiplier),
  }, release, display);
  manifest.priceCards = structuredClone(source.priceCards);
  manifest.retractions = structuredClone(source.retractions);
  const heldTiers = new Set(previous.tiers.map(({ priceProvider, token }) => `${priceProvider}\0${token}`));
  manifest.tiers = [...structuredClone(previous.tiers), ...manifest.tiers.filter(({ priceProvider, token }) =>
    !heldTiers.has(`${priceProvider}\0${token}`))];
  return manifest;
}

export function catalogSourceDigests(source) {
  return { registry: sha(activeCatalogCards(source)), catalog: sha(source.models) };
}

export function catalogIdentities(source) {
  validateCatalogSource(source);
  const digests = catalogSourceDigests(source);
  return {
    schemaVersion: "tibotattle-catalog-identities-v1",
    registry: [{ version: source.registry.version, observedAt: source.registry.observedAt,
      sha256: digests.registry, identitySha256: sha(source.registry) }],
    catalog: [{ version: source.modelCatalogVersion, sha256: digests.catalog }],
  };
}

export function updateCatalogIdentities(ledger, source, { record = false } = {}) {
  const current = catalogIdentities(source);
  invariant(ledger?.schemaVersion === current.schemaVersion, "Invalid identity ledger");
  const result = structuredClone(ledger);
  for (const section of ["registry", "catalog"]) {
    invariant(Array.isArray(result[section]), "Invalid identity ledger");
    const seen = new Set();
    for (const entry of result[section]) {
      invariant(typeof entry.version === "string" && !seen.has(entry.version)
        && /^[a-f0-9]{64}$/u.test(entry.sha256), "Invalid identity ledger entry");
      seen.add(entry.version);
    }
    const next = current[section][0];
    const last = result[section].at(-1);
    if (last?.version === next.version) {
      invariant(JSON.stringify(last) === JSON.stringify(next), `Reused ${section} identity`);
    } else {
      invariant(record && !seen.has(next.version), `Unrecorded or reused ${section} identity`);
      if (section === "registry" && last) {
        invariant(next.observedAt > last.observedAt, "Registry observation must advance");
      }
      result[section].push(next);
    }
  }
  return result;
}

const escapeSeparators = (value) => value.replace(/[\u2028\u2029]/gu,
  (character) => character === "\u2028" ? "\\u2028" : "\\u2029");
const literal = (value) => escapeSeparators(JSON.stringify(value, null, 2));
const rowsLiteral = (rows) => `[\n${rows.map((row) => `  ${escapeSeparators(JSON.stringify(row))}`).join(",\n")}\n]`;
function compactModelRows(models) {
  return models.map(({ id, label, provider, allowanceTrack, pricingStatus, priceModelId }) => {
    const options = {};
    if (provider !== "openai_codex") options.provider = provider;
    if (allowanceTrack !== "primary") options.allowanceTrack = allowanceTrack;
    if (pricingStatus !== "published") options.pricingStatus = pricingStatus;
    if (priceModelId !== id) options.priceModelId = priceModelId;
    return Object.keys(options).length ? [id, label, options] : [id, label];
  });
}
export function renderCatalogOutputs(source) {
  validateCatalogSource(source);
  const e = source.reviewedEvidence;
  invariant(e && typeof e === "object", "Missing compiled evidence");
  const definitions = source.registry.sources.map((s) => ({
    name: e.sourceNames[s.evidenceVersion], provider: s.provider, url: s.url, observedAt: s.observedAt,
    evidenceVersion: s.evidenceVersion, evidenceUrls: s.evidenceUrls,
  }));
  const price = `// Generated from config/catalog/catalog.source.json. Run pnpm catalog:generate.
function deepFreeze(value) {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}
export const APP_PRICE_REGISTRY_OBSERVED_AT = ${literal(source.registry.observedAt)};
export const APP_PRICE_REGISTRY_VERSION = ${literal(source.registry.version)};
export const APP_PRICE_REGISTRY_SHA256 = ${literal(source.registry.sha256)};
export const OPENAI_PRICE_EVIDENCE_START_DATE = ${literal(e.firstObservedDate)};
export const OFFICIAL_PRICE_SOURCE_URLS = deepFreeze(${literal(e.sourceUrls)});
export const OPENAI_LONG_CONTEXT_SOURCE_URLS = deepFreeze(${literal(e.longContextUrls)});
export const OPENAI_CODEX_MODEL_SOURCE_URLS = deepFreeze(${literal(e.codexModelUrls)});
export const NORMALIZED_PRICE_EVIDENCE_ROWS = deepFreeze(${literal(e.normalizedRows)});
const SOURCE_DEFINITIONS = deepFreeze(${literal(definitions)});
export const APP_OFFICIAL_PRICE_CARDS = deepFreeze(${rowsLiteral(activeCatalogCards(source))});
const isToolCard = (card) => card.metadata?.price_card_kind === "provider_billable_tool_units";
export const OPENAI_OFFICIAL_PRICE_CARDS = Object.freeze(APP_OFFICIAL_PRICE_CARDS.filter((card) => card.provider === "openai" && !isToolCard(card)));
export const ANTHROPIC_OFFICIAL_PRICE_CARDS = Object.freeze(APP_OFFICIAL_PRICE_CARDS.filter((card) => card.provider === "anthropic" && !isToolCard(card)));
export const PROVIDER_TOOL_PRICE_CARDS = Object.freeze(APP_OFFICIAL_PRICE_CARDS.filter(isToolCard));
export const APP_PRICE_REGISTRY_MANIFEST = deepFreeze(${literal(source.registry)});
`;
  const model = `// Generated catalog data from config/catalog/catalog.source.json. Run pnpm catalog:generate.
export const REVIEWED_MODEL_CATALOG_VERSION = ${literal(source.modelCatalogVersion)};
export const REVIEWED_MODEL_CATALOG = Object.freeze(${rowsLiteral(compactModelRows(source.models))}.map(
  ([id, label, options = {}]) => Object.freeze({
    id, label, provider: options.provider ?? "openai_codex",
    allowanceTrack: options.allowanceTrack ?? "primary",
    pricingStatus: options.pricingStatus ?? "published",
    priceModelId: Object.hasOwn(options, "priceModelId") ? options.priceModelId : id,
  }),
));
${modelRuntime}`;
  return { "packages/accounting/src/price-registry.js": price + priceRuntime,
    "packages/telemetry-contract/src/model-catalog.js": model };
}

async function writeOwnedFile(path, content) {
  const stat = await lstat(path);
  invariant(stat.isFile() && stat.nlink === 1 && await realpath(path) === path
    && (stat.mode & 0o022) === 0
    && (typeof process.getuid !== "function" || stat.uid === process.getuid()),
  "Generated target must be an owned regular file");
  const temporary = join(dirname(path), `.catalog-${randomUUID()}.tmp`);
  const handle = await open(temporary, "wx", stat.mode & 0o777);
  try {
    await handle.writeFile(content, "utf8");
    await handle.sync();
    await handle.close();
    await rename(temporary, path);
  } finally {
    await handle.close().catch(() => {});
    await unlink(temporary).catch(() => {});
  }
}

export async function generateCatalog({ check = false, recordIdentities = false, repositoryRoot = root } = {}) {
  const targetRoot = resolve(repositoryRoot);
  const source = await readCatalogSource(resolve(targetRoot, CATALOG_SOURCE_PATH));
  const ledgerPath = resolve(targetRoot, CATALOG_IDENTITIES_PATH);
  const ledger = JSON.parse(await readCatalogText(ledgerPath, CATALOG_IDENTITIES_PATH, 1_048_576));
  const updated = updateCatalogIdentities(ledger, source, { record: recordIdentities });
  if (recordIdentities) {
    await writeOwnedFile(ledgerPath, `${JSON.stringify(updated, null, 2)}\n`);
    return;
  }
  const bundled = await bundledCatalogSource(source, { repositoryRoot: targetRoot });
  const bundledIdentities = catalogIdentities(bundled);
  for (const section of ["registry", "catalog"]) {
    invariant(ledger[section].some((entry) => JSON.stringify(entry) === JSON.stringify(bundledIdentities[section][0])),
      `Missing bundled ${section} identity`);
  }
  const files = ["packages/accounting/src/price-registry.js", "packages/telemetry-contract/src/model-catalog.js"];
  const originals = await Promise.all(files.map((file) => readCatalogText(resolve(targetRoot, file), file, 4 * 1024 * 1024)));
  const rendered = renderCatalogOutputs(bundled);
  const writes = [];
  for (const [file, content] of Object.entries(rendered)) {
    const original = originals[files.indexOf(file)];
    if (check) invariant(original === content, `Generated catalog differs: ${file}`);
    else if (original !== content) writes.push([resolve(targetRoot, file), content]);
  }
  for (const [path, content] of writes) await writeOwnedFile(path, content);
}
