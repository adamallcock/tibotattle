/**
 * analytics_v2 store, prices (K-PERCARD, engine v2 design section 5; S-PRICE,
 * K-MANIFEST audit F2): the price cards each price identity prices with, the
 * deduplicated price bases, each owner-day's price row, and the identity
 * transitions with the runs they proved and their stale owner-days (primary
 * migrations 0072_analytics_v2_price_cards.sql and
 * 0079_analytics_v2_manifest_prices.sql).
 *
 * A price identity is (kernel_id, manifest_version) (price-identity.ts):
 * (k, 1) is kernel k with the catalog compiled with it, registered in
 * analytics_v2_kernel_prices and _kernel_cards; (k, m >= 2) is kernel k bound
 * to catalog_manifests version m, registered in analytics_v2_manifest_prices
 * and _manifest_cards, bound in SQL to that stored manifest's digest and
 * compat registry. S-DELTA (primary 0081): every identity a K_B or later
 * image writes also names the model catalog it bound in
 * analytics_v2_price_identity_catalogs (its catalog version, catalog core,
 * catalog delta and derivation version; price-identity.ts): (k, 1) the
 * kernel's compiled catalog, (k, m) the bound one, 'none' when its core is
 * the compiled core and 'models' otherwise. An identity an earlier image
 * wrote names none; SQL reads its catalog as unknown (NULL).
 *
 * Inside every analytics write transaction (store.ts writeRunOutputs, and the
 * reprice execute in reprice-store.ts), after the kernel row is registered:
 *  1. assertAnalyticsV2WriteIdentity proves the identity the run writes under
 *     is this process's: the identity tables exist (G1), the catalog write
 *     guard of the catalog store's read module still resolves the pin to the
 *     bound version (its SHARE locks on the catalog tables are held to
 *     commit, so no pin or load lands before the write commits; S-PRICE
 *     D-S7), the registry recomputed from the cards this process prices
 *     with is the kernel's compiled one (version 1) or the stored manifest's
 *     compat registry with its exact digest (version >= 2), and the model
 *     catalog it bound is the compiled one (version 1) or carries the stored
 *     manifest's compat catalogVersion (version >= 2). The guard runs only
 *     inside a READ COMMITTED transaction and refuses any other.
 *  2. registerAnalyticsV2PriceIdentity registers kernel k's compiled cards
 *     (the (k, 1) identity and the FK parent) and its compiled catalog on its
 *     first write, and for a manifest identity the bound cards and the bound
 *     catalog under (k, m); a stored registration that differs is
 *     ANALYTICS_V2_KERNEL_PRICES_CONFLICT or
 *     ANALYTICS_V2_MANIFEST_PRICES_CONFLICT. A card is (card id, sha256 of
 *     its canonical JSON): a changed card is a new card_ref.
 *  3. recordAnalyticsV2PriceTransitions records one transition per other
 *     stored identity whose owner-days belong to runs no transition to the
 *     run's identity covers yet (analytics_v2_price_transitions), the runs it
 *     proved (analytics_v2_price_transition_runs) and its stale owner-days,
 *     from the proof proveAnalyticsV2PriceTransitions computed over the
 *     stored price inputs (the Job proves in its read snapshot; a direct
 *     store caller proves here). The proof's identities, run sets and counts
 *     are re-read first, and its cards must be the registered identity's;
 *     any difference is ANALYTICS_V2_PRICE_TRANSITION_STALE. This runs before
 *     the derived rows are replaced, so it sees the older rows. Coverage is by
 *     run (S-PRICE D-S3), so a manifest pin-back is legal: the runs written
 *     after it are covered by no earlier transition and are proved again.
 *  4. writeAnalyticsV2OwnerDayPrices, after the owner-day rows are written,
 *     inserts one price row per owner-day row with daily values (the
 *     owner-day delete cascades to the replaced price rows), mapping each
 *     row's card ids to the identity's card refs and a price basis.
 * The K-PERCARD v1 transition family (analytics_v2_kernel_transitions,
 * _transition_stale, _transition_proofs) is frozen history: written only by
 * kernels up to 15 and never by this code.
 *
 * W1E (primary migration 0074): a run whose bundle states a pricer
 * (kernel.ts analyticsV2BundledPricer) also registers its identity's PRICING
 * CLASS in step 2, and each proof in step 3 is established in one of two
 * ways, recorded on the transition row:
 *  - method 1, reprice: every stored event of the other identity is repriced
 *    under this bundle's identity (K-PERCARD's proof). It is used whenever
 *    either identity's pricing class is unknown (registered before W1E, or a
 *    bundle stating no pricer), the classes differ, the two identities
 *    price under different registries (S-PRICE D-S4: the class digests the
 *    card set, the registry also its order), or their catalog cores differ
 *    or either is unknown (S-DELTA D-Δ7: the core names the derivation that
 *    decides which provider an event is composed under): fail closed.
 *  - method 2, pricing-class identity: both identities are registered in the
 *    same pricing class (the same pricing code, method version, projection
 *    and cards) on one registry and one known catalog core, so every stored
 *    input prices exactly as stored and the proof holds by that identity.
 *    0081's trigger applies the same rule to every recorded transition. The
 *    proof still reads every owner-day's row metadata (the counts, the
 *    price-unknown stale owner-days
 *    and the stored identity and projection checks are the same as method
 *    1's), but reprices only a deterministic sample of about 1 in
 *    ANALYTICS_V2_PRICING_CLASS_SAMPLE_DIVISOR owner-days (keyed by the class,
 *    the two identities and the owner-day; the first priced owner-day
 *    always), never fetching the other owner-days' stored inputs. A sampled
 *    owner-day that does not price exactly as stored is a pricing class that
 *    under-covers its pricer: ANALYTICS_V2_PRICING_CLASS_SAMPLE_MISMATCH ends
 *    the run and nothing is written.
 * For well-formed stored state either method yields the same verdict, counts
 * and stale set; only the work and the recorded method differ. One class with
 * other cards is ANALYTICS_V2_PRICING_CLASS_STATE_INVALID.
 *
 * Method 2 narrows the stored inputs' integrity checks to its sample. On
 * every priced owner-day it still checks, from the row alone, what
 * decodeAnalyticsV2PriceInputs checks before it inflates (the projection,
 * the codec, the digest's form, the event count and its bound, non-empty
 * bytes), failing the run with the same ANALYTICS_V2_PRICE_INPUTS_CORRUPT as
 * method 1. The body (inflation, the canonical text's sha256, the closed
 * document and its event count against input_events) is checked only on the
 * sampled owner-days: a body corrupted under a sound header fails method 1
 * and passes method 2 unless sampled, and method 2 counts the stored
 * input_events. The integrity of an unsampled body is owed to whatever reads
 * it next (a reprice, or Wave 3b's reuse, which decodes it).
 *
 * Integer ids (card_ref, price_basis_id, transition_id) are assigned here as
 * the stored maximum plus a rank in a fixed order (card id and content,
 * basis digest, from-identity), under the refresh lock, so they are gap-free
 * and identical for identical histories; a rolled-back run assigns nothing.
 * They are local surrogates: the identities are the digests.
 *
 * Errors carry closed codes (store-run.ts AnalyticsV2StoreError, or the
 * price modules' own), never SQL text or a stored value.
 */

import { canonicalJson } from "../canonical-json";
import { assertCatalogPinAllowsWrite } from "../catalog-store-read";
import { sha256Hex } from "../crypto";
import type { PostgresClient } from "../postgres-client";
import { ANALYTICS_V2_TABLES, type AnalyticsV2OwnerDayPriceRow } from "./contract";
import {
  analyticsV2BundledPricer,
  analyticsV2PricingClass,
  type AnalyticsV2Pricer,
  type AnalyticsV2PricingClass,
  type AnalyticsV2RunStamp,
} from "./kernel";
import {
  ANALYTICS_V2_MAX_PRICE_INPUT_EVENTS,
  ANALYTICS_V2_PRICE_INPUTS_CODEC,
  ANALYTICS_V2_PRICE_PROJECTION_VERSION,
  AnalyticsV2PriceError,
  analyticsV2KernelPriceCards,
  analyticsV2PriceCardSetSha256,
  decodeAnalyticsV2PriceInputs,
  type AnalyticsV2KernelPriceCards,
  type AnalyticsV2PriceCard,
  type AnalyticsV2PriceInput,
  type AnalyticsV2PricedEvent,
} from "./price-attribution";
import {
  AnalyticsV2PriceIdentityError,
  analyticsV2CompiledCatalogIdentity,
  analyticsV2CompiledKernelPriceCards,
  analyticsV2ProcessCatalogIdentity,
  analyticsV2ProcessPriceRegistry,
  type AnalyticsV2CatalogIdentityFacts,
  type AnalyticsV2PriceIdentity,
  type AnalyticsV2ProcessPriceRegistry,
} from "./price-identity";
import {
  ANALYTICS_V2_STALE_CAUSE,
  type AnalyticsV2KernelCardDiff,
  analyticsV2PriceDirtyOwnerDays,
  analyticsV2PriceTransitionProof,
  diffAnalyticsV2KernelCards,
  proveAnalyticsV2DayPrices,
  repriceableAnalyticsV2Projection,
  type AnalyticsV2PriceDirtyOwnerDay,
  type AnalyticsV2StaleOwnerDay,
  type AnalyticsV2TransitionRun,
} from "./price-transition";
import {
  fail,
  insertRecordset,
  quoteSchema,
  rowsOf,
  relation,
  type AnalyticsV2CatalogGuard,
  type AnalyticsV2EstablishedPriceTransitionProof,
  type AnalyticsV2PriceTransitions,
  type AnalyticsV2PriceWriteSummary,
} from "./store-run";

const TABLES = ANALYTICS_V2_TABLES;
/** Stored owner-days read per page by the proof (each carries its deflated inputs). */
const PROOF_PAGE_ROWS = 100;
/** Stored owner-days read per page by a pricing-class identity proof (metadata only). */
const IDENTITY_PAGE_ROWS = 2_000;
const OWNER_DIGEST = /^[0-9a-f]{64}$/u;
const SHA256 = /^[0-9a-f]{64}$/u;
const RUN_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
/** A store relation prefix as quoteSchema writes it: a double-quoted plain identifier. */
const QUOTED_SCHEMA = /^"([a-z_][a-z0-9_]{0,62})"$/u;
/** The catalog write guard's refusals, passed through with their own codes; any other failure is UNAVAILABLE. */
const CATALOG_GUARD_REFUSALS: readonly string[] = Object.freeze(["ANALYTICS_V2_CATALOG_PIN_MOVED",
  "ANALYTICS_V2_CATALOG_STORE_TAMPERED"]);

/**
 * W1E's and S-PRICE's pricing-class tables (primary migrations 0074 and
 * 0079). They decide no stored value, so they stay out of contract.ts (the
 * compute closure).
 */
export const ANALYTICS_V2_PRICING_CLASS_TABLES = Object.freeze({
  pricingClasses: "analytics_v2_pricing_classes",
  kernelPricingClasses: "analytics_v2_kernel_pricing_classes",
  transitionProofs: "analytics_v2_transition_proofs",
  manifestPricingClasses: "analytics_v2_manifest_pricing_classes",
} as const);
export const ANALYTICS_V2_PRICING_CLASS_COLUMNS = Object.freeze({
  pricingClasses: Object.freeze(["pricing_class_id", "class_sha256", "pricer_sha256", "pricing_method_version",
    "projection_version", "cards_sha256", "first_kernel_id", "registered_at"] as const),
  kernelPricingClasses: Object.freeze(["kernel_id", "pricing_class_id", "registered_at"] as const),
  transitionProofs: Object.freeze(["transition_id", "method", "pricing_class_id", "sample_divisor",
    "repriced_owner_days", "repriced_events"] as const),
  manifestPricingClasses: Object.freeze(["kernel_id", "manifest_version", "pricing_class_id", "registered_at"] as const),
} as const);
export const ANALYTICS_V2_PRICING_CLASS_PRIMARY_KEYS = Object.freeze({
  pricingClasses: Object.freeze(["pricing_class_id"] as const),
  kernelPricingClasses: Object.freeze(["kernel_id"] as const),
  transitionProofs: Object.freeze(["transition_id"] as const),
  manifestPricingClasses: Object.freeze(["kernel_id", "manifest_version"] as const),
} as const);
const CLASS_TABLES = ANALYTICS_V2_PRICING_CLASS_TABLES;

/** How a transition's proof was established (analytics_v2_price_transitions.proof_method). */
export const ANALYTICS_V2_TRANSITION_PROOF_METHOD = Object.freeze({ reprice: 1, pricingClass: 2 } as const);
/** A pricing-class identity proof reprices about one owner-day in this many. */
export const ANALYTICS_V2_PRICING_CLASS_SAMPLE_DIVISOR = 100;
/** The sample key's method (analyticsV2PricingClassSampled). */
export const ANALYTICS_V2_PRICING_CLASS_SAMPLE_METHOD = "analytics-v2-pricing-class-sample-v1" as const;

export type AnalyticsV2PricingClassErrorCode =
  | "ANALYTICS_V2_PRICING_CLASS_CONFLICT"
  | "ANALYTICS_V2_PRICING_CLASS_SAMPLE_MISMATCH"
  | "ANALYTICS_V2_PRICING_CLASS_STATE_INVALID";

/** A closed, content-free pricing-class failure: the run ends, nothing is written. */
export class AnalyticsV2PricingClassError extends Error {
  constructor(readonly code: AnalyticsV2PricingClassErrorCode) {
    super(code);
    this.name = "AnalyticsV2PricingClassError";
  }
}

const classFail = (code: AnalyticsV2PricingClassErrorCode): never => { throw new AnalyticsV2PricingClassError(code); };

/** How one transition's proof was established. */
export interface AnalyticsV2TransitionEstablishment {
  readonly method: (typeof ANALYTICS_V2_TRANSITION_PROOF_METHOD)[keyof typeof ANALYTICS_V2_TRANSITION_PROOF_METHOD];
  /** The shared class (method 2), else null. */
  readonly pricingClassId: number | null;
  readonly sampleDivisor: number | null;
  /** Method 1: every owner-day and event the transition covers; method 2: the sampled ones. */
  readonly repricedOwnerDays: number;
  readonly repricedEvents: number;
}

/** A proven identity transition with how its proof was established (absent when the bundle states no pricer). */
export type AnalyticsV2EstablishedTransitionProof = AnalyticsV2EstablishedPriceTransitionProof;

/** One price identity's key. */
export interface AnalyticsV2PriceIdentityKey {
  readonly kernelId: number;
  readonly manifestVersion: number;
}

/**
 * Whether a pricing-class identity proof reprices this owner-day: about one
 * in ANALYTICS_V2_PRICING_CLASS_SAMPLE_DIVISOR, keyed by the class, the two
 * identities and the owner-day, so each transition samples its own owner-days
 * and a rerun samples the same ones.
 */
export async function analyticsV2PricingClassSampled(input: {
  readonly classSha256: string; readonly fromKernel: number; readonly fromManifest: number;
  readonly toKernel: number; readonly toManifest: number;
  readonly ownerDigest: string; readonly day: string;
}): Promise<boolean> {
  const key = await sha256Hex(canonicalJson([ANALYTICS_V2_PRICING_CLASS_SAMPLE_METHOD, input.classSha256,
    input.fromKernel, input.fromManifest, input.toKernel, input.toManifest, input.ownerDigest, input.day]));
  return Number.parseInt(key.slice(0, 12), 16) % ANALYTICS_V2_PRICING_CLASS_SAMPLE_DIVISOR === 0;
}

/** A registered card: its ref and content. */
export interface AnalyticsV2KernelCardRef {
  readonly cardRef: number;
  readonly contentSha256: string;
}

type RegisteredCard = AnalyticsV2PriceCard & AnalyticsV2KernelCardRef;

const countOf = (value: unknown, field: string): number => {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) fail("ANALYTICS_V2_PRICE_STATE_INVALID", field);
  return value as number;
};

function registeredCards(rows: readonly Record<string, unknown>[], field: string): readonly RegisteredCard[] {
  return Object.freeze(rows.map((card) => {
    if (typeof card.card_id !== "string" || typeof card.content_sha256 !== "string" || !SHA256.test(card.content_sha256)) {
      fail("ANALYTICS_V2_PRICE_STATE_INVALID", field);
    }
    return Object.freeze({ cardId: card.card_id as string, contentSha256: card.content_sha256 as string,
      cardRef: countOf(card.card_ref, `${field}.cardRef`) });
  }));
}

/** Whether `stored` is exactly `cards`, in card-id order. */
function sameCards(stored: readonly RegisteredCard[], cards: AnalyticsV2KernelPriceCards): boolean {
  return stored.length === cards.cards.length && stored.every((card, index) => card.cardId === cards.cards[index]!.cardId
    && card.contentSha256 === cards.cards[index]!.contentSha256);
}

/** The stored cards of one kernel's compiled identity, or null when it never registered any (a kernel before K-PERCARD). */
async function readKernelPrices(client: PostgresClient, schema: string, kernelId: number): Promise<{
  readonly computeSha256: string | null; readonly cardsSha256: string; readonly cards: number; readonly projectionVersion: string;
  readonly registered: readonly RegisteredCard[];
} | null> {
  const prices = rowsOf<Record<string, unknown>>(await client.query(
    `SELECT compute_sha256, cards_sha256, cards, projection_version FROM ${relation(schema, TABLES.kernelPrices)}
      WHERE kernel_id = $1::smallint`, [kernelId]), "ANALYTICS_V2_READ_FAILED");
  if (prices.length === 0) return null;
  const row = prices[0]!;
  const cards = rowsOf<Record<string, unknown>>(await client.query(
    `SELECT kc.card_id, kc.card_ref, pc.content_sha256
       FROM ${relation(schema, TABLES.kernelCards)} kc
       JOIN ${relation(schema, TABLES.priceCards)} pc ON pc.card_ref = kc.card_ref AND pc.card_id = kc.card_id
      WHERE kc.kernel_id = $1::smallint
      ORDER BY kc.card_id COLLATE "C"`, [kernelId]), "ANALYTICS_V2_READ_FAILED");
  if ((row.compute_sha256 !== null && (typeof row.compute_sha256 !== "string" || !SHA256.test(row.compute_sha256)))
      || typeof row.cards_sha256 !== "string" || typeof row.projection_version !== "string") {
    fail("ANALYTICS_V2_PRICE_STATE_INVALID", "kernelPrices");
  }
  return Object.freeze({ computeSha256: row.compute_sha256 as string | null, cardsSha256: row.cards_sha256 as string,
    cards: countOf(row.cards, "kernelPrices.cards"), projectionVersion: row.projection_version as string,
    registered: registeredCards(cards, "kernelCards") });
}

/**
 * Insert every card of `cards` not registered yet (card id and content) with
 * the stored maximum ref plus its rank, first registered by `firstKernelId`.
 * Returns how many it added.
 */
async function insertMissingPriceCards(client: PostgresClient, schema: string, cards: AnalyticsV2KernelPriceCards,
  firstKernelId: number): Promise<number> {
  const incoming = JSON.stringify(cards.cards.map((card) => ({ card_id: card.cardId, content_sha256: card.contentSha256 })));
  return rowsOf(await client.query(
    `WITH incoming AS (
       SELECT card_id, content_sha256 FROM jsonb_to_recordset($1::jsonb) AS c(card_id text, content_sha256 text)
     ), missing AS (
       SELECT i.card_id, i.content_sha256 FROM incoming i
        WHERE NOT EXISTS (SELECT 1 FROM ${relation(schema, TABLES.priceCards)} p
                           WHERE p.card_id = i.card_id AND p.content_sha256 = i.content_sha256)
     ), top AS (SELECT coalesce(max(card_ref), 0) AS top FROM ${relation(schema, TABLES.priceCards)})
     INSERT INTO ${relation(schema, TABLES.priceCards)} (card_ref, card_id, content_sha256, first_kernel_id)
     SELECT top.top + row_number() OVER (ORDER BY m.card_id COLLATE "C", m.content_sha256)::integer,
            m.card_id, m.content_sha256, $2::smallint
       FROM missing m CROSS JOIN top
     RETURNING card_ref`,
    [incoming, firstKernelId]), "ANALYTICS_V2_WRITE_FAILED").length;
}

/**
 * Register kernel k's compiled identity (k, 1): its compute class and cards on
 * its first write, verified on every later one, and return the cards' refs.
 * `cards` are the kernel's COMPILED cards (price-identity.ts
 * analyticsV2CompiledKernelPriceCards) whatever manifest the run is bound to:
 * this row is the FK parent of every identity of kernel k.
 */
export async function registerAnalyticsV2KernelPrices(client: PostgresClient, schema: string,
  stamp: AnalyticsV2RunStamp, registeredAt: string,
  cards: AnalyticsV2KernelPriceCards,
  pricer: AnalyticsV2Pricer | null = analyticsV2BundledPricer()): Promise<{
    readonly refs: ReadonlyMap<string, AnalyticsV2KernelCardRef>;
    readonly cardsRegistered: number;
    /** W1E: the kernel's pricing class, or null when the bundle stated no pricer (unknown). */
    readonly pricingClass: { readonly pricingClassId: number; readonly classSha256: string } | null }> {
  const kernelId = stamp.kernel.kernelId;
  const computeSha256 = stamp.computeSha256 ?? null;
  const inserted = rowsOf(await client.query(
    `INSERT INTO ${relation(schema, TABLES.kernelPrices)}
       (kernel_id, compute_sha256, cards_sha256, cards, projection_version, registered_at)
     VALUES ($1::smallint, $2, $3, $4::integer, $5, $6::timestamptz)
     ON CONFLICT (kernel_id) DO NOTHING
     RETURNING kernel_id`,
    [kernelId, computeSha256, cards.cardsSha256, cards.cards.length, ANALYTICS_V2_PRICE_PROJECTION_VERSION, registeredAt],
  ), "ANALYTICS_V2_WRITE_FAILED").length === 1;
  let cardsRegistered = 0;
  if (inserted) {
    cardsRegistered = await insertMissingPriceCards(client, schema, cards, kernelId);
    const linked = await client.query(
      `INSERT INTO ${relation(schema, TABLES.kernelCards)} (kernel_id, card_ref, card_id)
       SELECT $2::smallint, p.card_ref, p.card_id
         FROM jsonb_to_recordset($1::jsonb) AS c(card_id text, content_sha256 text)
         JOIN ${relation(schema, TABLES.priceCards)} p ON p.card_id = c.card_id AND p.content_sha256 = c.content_sha256`,
      [JSON.stringify(cards.cards.map((card) => ({ card_id: card.cardId, content_sha256: card.contentSha256 }))), kernelId]);
    if ((linked as { rowCount?: unknown } | null)?.rowCount !== cards.cards.length) fail("ANALYTICS_V2_WRITE_FAILED", "kernelCards");
  }
  const stored = await readKernelPrices(client, schema, kernelId);
  if (stored === null || stored.computeSha256 !== computeSha256 || stored.cardsSha256 !== cards.cardsSha256
      || stored.cards !== cards.cards.length || stored.projectionVersion !== ANALYTICS_V2_PRICE_PROJECTION_VERSION
      || !sameCards(stored.registered, cards)) {
    fail("ANALYTICS_V2_KERNEL_PRICES_CONFLICT");
  }
  const pricingClass = pricer === null ? null : await registerAnalyticsV2PricingClass(client, schema,
    { kernelId, manifestVersion: 1 }, await analyticsV2PricingClass({ pricer,
      projectionVersion: ANALYTICS_V2_PRICE_PROJECTION_VERSION, cardsSha256: cards.cardsSha256 }), registeredAt);
  return Object.freeze({
    refs: new Map(stored!.registered.map((card) => [card.cardId, Object.freeze({ cardRef: card.cardRef,
      contentSha256: card.contentSha256 })])),
    cardsRegistered,
    pricingClass,
  });
}

/** The stored pricing class of `identity`, or null when it has none (unknown). */
async function readIdentityPricingClass(client: PostgresClient, schema: string,
  identity: AnalyticsV2PriceIdentityKey): Promise<{ readonly pricingClassId: number; readonly classSha256: string } | null> {
  const manifest = identity.manifestVersion !== 1;
  const rows = rowsOf<Record<string, unknown>>(await client.query(manifest
    ? `SELECT k.pricing_class_id, c.class_sha256
         FROM ${relation(schema, CLASS_TABLES.manifestPricingClasses)} k
         JOIN ${relation(schema, CLASS_TABLES.pricingClasses)} c ON c.pricing_class_id = k.pricing_class_id
        WHERE k.kernel_id = $1::smallint AND k.manifest_version = $2::integer`
    : `SELECT k.pricing_class_id, c.class_sha256
         FROM ${relation(schema, CLASS_TABLES.kernelPricingClasses)} k
         JOIN ${relation(schema, CLASS_TABLES.pricingClasses)} c ON c.pricing_class_id = k.pricing_class_id
        WHERE k.kernel_id = $1::smallint`,
  manifest ? [identity.kernelId, identity.manifestVersion] : [identity.kernelId]), "ANALYTICS_V2_READ_FAILED");
  if (rows.length === 0) return null;
  const row = rows[0]!;
  if (typeof row.class_sha256 !== "string" || !SHA256.test(row.class_sha256)) classFail("ANALYTICS_V2_PRICING_CLASS_STATE_INVALID");
  return Object.freeze({ pricingClassId: countOf(row.pricing_class_id, "pricingClasses.id"),
    classSha256: row.class_sha256 as string });
}

/**
 * Register `pricingClass` (once, with the stored maximum id plus one) and
 * link `identity` to it (once): kernel_pricing_classes for (k, 1),
 * manifest_pricing_classes for (k, m >= 2); a stored class or link that
 * differs is ANALYTICS_V2_PRICING_CLASS_CONFLICT. Runs inside the write
 * transaction, after the identity's cards (the migrations' triggers hold the
 * class to them).
 */
async function registerAnalyticsV2PricingClass(client: PostgresClient, schema: string,
  identity: AnalyticsV2PriceIdentityKey, pricingClass: AnalyticsV2PricingClass, registeredAt: string): Promise<{
    readonly pricingClassId: number; readonly classSha256: string }> {
  await client.query(
    `INSERT INTO ${relation(schema, CLASS_TABLES.pricingClasses)}
       (pricing_class_id, class_sha256, pricer_sha256, pricing_method_version, projection_version, cards_sha256,
        first_kernel_id, registered_at)
     SELECT coalesce(max(pricing_class_id), 0) + 1, $1, $2, $3, $4, $5, $6::smallint, $7::timestamptz
       FROM ${relation(schema, CLASS_TABLES.pricingClasses)}
     ON CONFLICT (class_sha256) DO NOTHING`,
    [pricingClass.classSha256, pricingClass.pricerSha256, pricingClass.pricingMethodVersion,
      pricingClass.projectionVersion, pricingClass.cardsSha256, identity.kernelId, registeredAt]);
  const stored = rowsOf<Record<string, unknown>>(await client.query(
    `SELECT pricing_class_id, pricer_sha256, pricing_method_version, projection_version, cards_sha256
       FROM ${relation(schema, CLASS_TABLES.pricingClasses)} WHERE class_sha256 = $1`, [pricingClass.classSha256]),
  "ANALYTICS_V2_WRITE_FAILED");
  if (stored.length !== 1 || stored[0]!.pricer_sha256 !== pricingClass.pricerSha256
      || stored[0]!.pricing_method_version !== pricingClass.pricingMethodVersion
      || stored[0]!.projection_version !== pricingClass.projectionVersion
      || stored[0]!.cards_sha256 !== pricingClass.cardsSha256) {
    classFail("ANALYTICS_V2_PRICING_CLASS_CONFLICT");
  }
  const pricingClassId = countOf(stored[0]!.pricing_class_id, "pricingClasses.id");
  if (identity.manifestVersion === 1) {
    await client.query(
      `INSERT INTO ${relation(schema, CLASS_TABLES.kernelPricingClasses)} (kernel_id, pricing_class_id, registered_at)
       VALUES ($1::smallint, $2::integer, $3::timestamptz)
       ON CONFLICT (kernel_id) DO NOTHING`, [identity.kernelId, pricingClassId, registeredAt]);
  } else {
    await client.query(
      `INSERT INTO ${relation(schema, CLASS_TABLES.manifestPricingClasses)}
         (kernel_id, manifest_version, pricing_class_id, registered_at)
       VALUES ($1::smallint, $2::integer, $3::integer, $4::timestamptz)
       ON CONFLICT (kernel_id, manifest_version) DO NOTHING`,
      [identity.kernelId, identity.manifestVersion, pricingClassId, registeredAt]);
  }
  const linked = await readIdentityPricingClass(client, schema, identity);
  if (linked === null || linked.pricingClassId !== pricingClassId || linked.classSha256 !== pricingClass.classSha256) {
    classFail("ANALYTICS_V2_PRICING_CLASS_CONFLICT");
  }
  return Object.freeze({ pricingClassId, classSha256: pricingClass.classSha256 });
}

// ---------------------------------------------------------------------------
// The write identity (S-PRICE sections 5.4-5.5)
// ---------------------------------------------------------------------------

/** The identity tables 0079 and 0081 create. */
const IDENTITY_TABLES = Object.freeze([TABLES.manifestPrices, TABLES.manifestCards,
  CLASS_TABLES.manifestPricingClasses, TABLES.priceTransitions, TABLES.priceTransitionRuns,
  TABLES.priceTransitionStale, TABLES.priceIdentityCatalogs]);
/** The identity functions the store calls: 0079's compat and 0081's catalog version and catalog core. */
const IDENTITY_FUNCTIONS = Object.freeze(["analytics_v2_catalog_manifest_compat(integer)",
  "analytics_v2_catalog_manifest_catalog_version(integer)", "analytics_v2_price_identity_catalog(smallint,integer)"]);

/**
 * Refuse ANALYTICS_V2_PRICE_IDENTITY_SCHEMA_UNAVAILABLE before any work on a
 * schema without 0079's and 0081's identity tables and functions (S-PRICE
 * G1, S-DELTA G1-B: an image that records identity catalogs never writes
 * before 0081).
 */
export async function assertAnalyticsV2PriceIdentitySchema(client: PostgresClient, schema: string): Promise<void> {
  const tables = IDENTITY_TABLES.map((table) => relation(schema, table));
  const present = rowsOf<{ present: unknown }>(await client.query(
    `SELECT (SELECT bool_and(pg_catalog.to_regclass(name) IS NOT NULL) FROM unnest($1::text[]) AS t(name))
        AND (SELECT bool_and(pg_catalog.to_regprocedure(name) IS NOT NULL) FROM unnest($2::text[]) AS f(name))
        AS present`,
    [tables, IDENTITY_FUNCTIONS.map((name) => `${schema}.${name}`)]), "ANALYTICS_V2_READ_FAILED");
  if (present.length !== 1 || present[0]!.present !== true) fail("ANALYTICS_V2_PRICE_IDENTITY_SCHEMA_UNAVAILABLE");
}

/** The plain schema name of a store relation prefix (the catalog guard quotes its own). */
function plainSchema(schema: string): string {
  const match = QUOTED_SCHEMA.exec(schema);
  if (match === null) fail("ANALYTICS_V2_SCHEMA_INVALID");
  return match![1]!;
}

/** This process's registry; a declaration its cards do not hash to is ANALYTICS_V2_PRICE_IDENTITY_MISMATCH. */
async function processRegistry(): Promise<AnalyticsV2ProcessPriceRegistry> {
  try {
    return await analyticsV2ProcessPriceRegistry();
  } catch (error) {
    if (error instanceof AnalyticsV2PriceIdentityError) fail("ANALYTICS_V2_PRICE_IDENTITY_MISMATCH", error.field);
    throw error;
  }
}

/**
 * This process's model catalog and its kernel's compiled one (S-DELTA §6.4);
 * one that cannot be read is ANALYTICS_V2_PRICE_IDENTITY_MISMATCH.
 */
async function catalogIdentities(): Promise<{
  readonly own: AnalyticsV2CatalogIdentityFacts; readonly compiled: AnalyticsV2CatalogIdentityFacts }> {
  try {
    return { own: await analyticsV2ProcessCatalogIdentity(), compiled: await analyticsV2CompiledCatalogIdentity() };
  } catch (error) {
    if (error instanceof AnalyticsV2PriceIdentityError) fail("ANALYTICS_V2_PRICE_IDENTITY_MISMATCH", error.field);
    throw error;
  }
}

/**
 * The write-time identity check, run inside every analytics write
 * transaction (refresh and reprice execute), for every manifest version. In
 * order:
 *  1. assertAnalyticsV2PriceIdentitySchema (G1).
 *  2. The catalog write guard (S-PRICE D-S7): it refuses a transaction that is
 *     not READ COMMITTED, takes SHARE locks on catalog_manifests and
 *     catalog_pin_events held to commit, and re-resolves the pin at `nowMs`.
 *     Its refusals ANALYTICS_V2_CATALOG_PIN_MOVED and
 *     ANALYTICS_V2_CATALOG_STORE_TAMPERED are re-thrown with their codes;
 *     every other failure (arguments, isolation, database) becomes
 *     ANALYTICS_V2_CATALOG_STORE_UNAVAILABLE.
 *  3. The process registry, recomputed from the cards this process prices
 *     with, and the process model catalog (price-identity.ts).
 *  4. Version 1: refuse ANALYTICS_V2_PRICE_IDENTITY_MISMATCH unless that
 *     registry is the kernel entry's, the cards are the kernel's compiled
 *     ones and the catalog is the compiled one. Version m >= 2: unless the
 *     stored manifest m's compat (read from its envelope in SQL) names
 *     exactly the bound digest, that registry and its version, and its
 *     catalogVersion is the bound catalog's (S-DELTA §6.4).
 * Returns the identity. Reads only, apart from the guard's locks.
 */
export async function assertAnalyticsV2WriteIdentity(client: PostgresClient, schema: string, input: {
  readonly stamp: AnalyticsV2RunStamp; readonly guard: AnalyticsV2CatalogGuard; readonly nowMs: number;
}): Promise<AnalyticsV2PriceIdentity> {
  const { stamp, guard, nowMs } = input;
  if (guard === null || typeof guard !== "object" || guard.manifestVersion !== stamp.manifestVersion) {
    fail("ANALYTICS_V2_RUN_INVALID", "catalogGuard");
  }
  await assertAnalyticsV2PriceIdentitySchema(client, schema);
  try {
    await assertCatalogPinAllowsWrite(client, plainSchema(schema), guard, nowMs);
  } catch (error) {
    const code = (error as { code?: unknown } | null)?.code;
    if (typeof code === "string" && CATALOG_GUARD_REFUSALS.includes(code)) {
      fail(code as "ANALYTICS_V2_CATALOG_PIN_MOVED" | "ANALYTICS_V2_CATALOG_STORE_TAMPERED");
    }
    fail("ANALYTICS_V2_CATALOG_STORE_UNAVAILABLE");
  }
  const own = await processRegistry();
  const catalog = await catalogIdentities();
  if (stamp.manifestVersion === 1) {
    if (own.registrySha256 !== stamp.kernel.priceRegistrySha256) {
      fail("ANALYTICS_V2_PRICE_IDENTITY_MISMATCH", "registrySha256");
    }
    if ((await analyticsV2KernelPriceCards()).cardsSha256 !== (await analyticsV2CompiledKernelPriceCards()).cardsSha256) {
      fail("ANALYTICS_V2_PRICE_IDENTITY_MISMATCH", "cards");
    }
    if (catalog.own.catalogCoreSha256 !== catalog.compiled.catalogCoreSha256
        || catalog.own.catalogVersion !== catalog.compiled.catalogVersion) {
      fail("ANALYTICS_V2_PRICE_IDENTITY_MISMATCH", "catalog");
    }
  } else {
    const compat = rowsOf<Record<string, unknown>>(await client.query(
      `SELECT c.manifest_digest, c.registry_sha256, c.registry_version,
              ${schema}.analytics_v2_catalog_manifest_catalog_version($1::integer) AS catalog_version
         FROM ${schema}.analytics_v2_catalog_manifest_compat($1::integer) c`, [stamp.manifestVersion]),
    "ANALYTICS_V2_READ_FAILED");
    if (compat.length !== 1 || compat[0]!.manifest_digest !== guard.manifestDigest
        || compat[0]!.registry_sha256 !== own.registrySha256
        || compat[0]!.registry_version !== own.registryVersion) {
      fail("ANALYTICS_V2_PRICE_IDENTITY_MISMATCH", "manifest");
    }
    if (compat[0]!.catalog_version !== catalog.own.catalogVersion) fail("ANALYTICS_V2_PRICE_IDENTITY_MISMATCH", "catalog");
  }
  return Object.freeze({ kernelId: stamp.kernel.kernelId, manifestVersion: stamp.manifestVersion,
    manifestDigest: stamp.manifestVersion === 1 ? null : guard.manifestDigest,
    registrySha256: own.registrySha256, registryVersion: own.registryVersion });
}

/** One stored manifest identity's cards, in card-id order. */
async function readManifestCards(client: PostgresClient, schema: string,
  identity: AnalyticsV2PriceIdentityKey): Promise<readonly RegisteredCard[]> {
  return registeredCards(rowsOf<Record<string, unknown>>(await client.query(
    `SELECT mc.card_id, mc.card_ref, pc.content_sha256
       FROM ${relation(schema, TABLES.manifestCards)} mc
       JOIN ${relation(schema, TABLES.priceCards)} pc ON pc.card_ref = mc.card_ref AND pc.card_id = mc.card_id
      WHERE mc.kernel_id = $1::smallint AND mc.manifest_version = $2::integer
      ORDER BY mc.card_id COLLATE "C"`, [identity.kernelId, identity.manifestVersion]), "ANALYTICS_V2_READ_FAILED"),
  "manifestCards");
}

/**
 * Write one identity's catalog row (S-DELTA §6.4) once and read it back; a
 * stored row that differs in any column but registered_at is
 * ANALYTICS_V2_MANIFEST_PRICES_CONFLICT. 0081's triggers bind a manifest
 * identity's row to its manifest-prices row (same delta), to the stored
 * envelope's compat catalogVersion and to the kernel's compiled row.
 */
async function registerAnalyticsV2IdentityCatalog(client: PostgresClient, schema: string,
  identity: AnalyticsV2PriceIdentityKey, catalog: AnalyticsV2CatalogIdentityFacts, registeredAt: string): Promise<void> {
  const expected = { catalog_delta: catalog.catalogDelta, catalog_version: catalog.catalogVersion,
    catalog_core_sha256: catalog.catalogCoreSha256, derivation_version: catalog.derivationVersion };
  await client.query(
    `INSERT INTO ${relation(schema, TABLES.priceIdentityCatalogs)} (kernel_id, manifest_version, catalog_delta,
       catalog_version, catalog_core_sha256, derivation_version, registered_at)
     VALUES ($1::smallint, $2::integer, $3, $4, $5, $6, $7::timestamptz)
     ON CONFLICT (kernel_id, manifest_version) DO NOTHING`,
    [identity.kernelId, identity.manifestVersion, expected.catalog_delta, expected.catalog_version,
      expected.catalog_core_sha256, expected.derivation_version, registeredAt]);
  const stored = rowsOf<Record<string, unknown>>(await client.query(
    `SELECT catalog_delta, catalog_version, catalog_core_sha256::text AS catalog_core_sha256, derivation_version
       FROM ${relation(schema, TABLES.priceIdentityCatalogs)} WHERE kernel_id = $1::smallint AND manifest_version = $2::integer`,
    [identity.kernelId, identity.manifestVersion]), "ANALYTICS_V2_WRITE_FAILED");
  if (stored.length !== 1 || Object.entries(expected).some(([column, value]) => stored[0]![column] !== value)) {
    fail("ANALYTICS_V2_MANIFEST_PRICES_CONFLICT", "priceIdentityCatalogs");
  }
}

/**
 * Register the identity the run writes under (refresh and reprice: every
 * manifest version), after assertAnalyticsV2WriteIdentity:
 *  1. registerAnalyticsV2KernelPrices with kernel k's COMPILED cards: the
 *     (k, 1) identity and the FK parent.
 *  2. The (k, 1) catalog row: kernel k's compiled catalog, delta 'none'
 *     (S-DELTA §6.4), before any manifest identity of kernel k.
 *  3. Version 1: its refs, counts and class.
 *  4. Version m >= 2, with the bound cards (analyticsV2KernelPriceCards): the
 *     analytics_v2_manifest_prices row with the bound catalog's delta (read
 *     back, every column but registered_at compared;
 *     ANALYTICS_V2_MANIFEST_PRICES_CONFLICT), the (k, m) catalog row (0081's
 *     deferred trigger requires it by commit for a 'models' identity), any
 *     missing card, the analytics_v2_manifest_cards links (read back and
 *     compared with the bound cards exactly), and, when a pricer is stated,
 *     the class of (pricer, projection, bound cards) linked to (k, m).
 * Returns the BOUND cards' refs, which owner-day price rows map to.
 */
export async function registerAnalyticsV2PriceIdentity(client: PostgresClient, schema: string, input: {
  readonly stamp: AnalyticsV2RunStamp; readonly identity: AnalyticsV2PriceIdentity;
  readonly registeredAt: string; readonly pricer?: AnalyticsV2Pricer | null;
}): Promise<{
  readonly refs: ReadonlyMap<string, AnalyticsV2KernelCardRef>; readonly cardsSha256: string;
  readonly cardsRegistered: number; readonly manifestCards: number;
  readonly pricingClass: { readonly pricingClassId: number; readonly classSha256: string } | null }> {
  const { stamp, identity, registeredAt } = input;
  const pricer = input.pricer === undefined ? analyticsV2BundledPricer() : input.pricer;
  if (identity.kernelId !== stamp.kernel.kernelId || identity.manifestVersion !== stamp.manifestVersion) {
    fail("ANALYTICS_V2_PRICE_IDENTITY_MISMATCH", "identity");
  }
  const compiled = await analyticsV2CompiledKernelPriceCards();
  const kernel = await registerAnalyticsV2KernelPrices(client, schema, stamp, registeredAt, compiled, pricer);
  const catalog = await catalogIdentities();
  await registerAnalyticsV2IdentityCatalog(client, schema, { kernelId: identity.kernelId, manifestVersion: 1 },
    catalog.compiled, registeredAt);
  if (identity.manifestVersion === 1) {
    return Object.freeze({ refs: kernel.refs, cardsSha256: compiled.cardsSha256,
      cardsRegistered: kernel.cardsRegistered, manifestCards: 0, pricingClass: kernel.pricingClass });
  }
  const bound = await analyticsV2KernelPriceCards();
  const key = { kernelId: identity.kernelId, manifestVersion: identity.manifestVersion };
  const expected = {
    kernel_id: identity.kernelId, manifest_version: identity.manifestVersion, manifest_digest: identity.manifestDigest,
    registry_sha256: identity.registrySha256, registry_version: identity.registryVersion,
    cards_sha256: bound.cardsSha256, cards: bound.cards.length, projection_version: ANALYTICS_V2_PRICE_PROJECTION_VERSION,
    catalog_delta: catalog.own.catalogDelta,
  };
  await client.query(
    `INSERT INTO ${relation(schema, TABLES.manifestPrices)} (kernel_id, manifest_version, manifest_digest,
       registry_sha256, registry_version, cards_sha256, cards, projection_version, catalog_delta, registered_at)
     VALUES ($1::smallint, $2::integer, $3, $4, $5, $6, $7::integer, $8, $9, $10::timestamptz)
     ON CONFLICT (kernel_id, manifest_version) DO NOTHING`,
    [expected.kernel_id, expected.manifest_version, expected.manifest_digest, expected.registry_sha256,
      expected.registry_version, expected.cards_sha256, expected.cards, expected.projection_version,
      expected.catalog_delta, registeredAt]);
  const stored = rowsOf<Record<string, unknown>>(await client.query(
    `SELECT kernel_id::integer AS kernel_id, manifest_version, manifest_digest::text AS manifest_digest,
            registry_sha256::text AS registry_sha256, registry_version, cards_sha256::text AS cards_sha256, cards,
            projection_version, catalog_delta
       FROM ${relation(schema, TABLES.manifestPrices)} WHERE kernel_id = $1::smallint AND manifest_version = $2::integer`,
    [key.kernelId, key.manifestVersion]), "ANALYTICS_V2_WRITE_FAILED");
  if (stored.length !== 1 || Object.entries(expected).some(([column, value]) => stored[0]![column] !== value)) {
    fail("ANALYTICS_V2_MANIFEST_PRICES_CONFLICT");
  }
  await registerAnalyticsV2IdentityCatalog(client, schema, key, catalog.own, registeredAt);
  const cardsRegistered = kernel.cardsRegistered + await insertMissingPriceCards(client, schema, bound, identity.kernelId);
  const linked = await client.query(
    `INSERT INTO ${relation(schema, TABLES.manifestCards)} (kernel_id, manifest_version, card_ref, card_id)
     SELECT $2::smallint, $3::integer, p.card_ref, p.card_id
       FROM jsonb_to_recordset($1::jsonb) AS c(card_id text, content_sha256 text)
       JOIN ${relation(schema, TABLES.priceCards)} p ON p.card_id = c.card_id AND p.content_sha256 = c.content_sha256
     ON CONFLICT DO NOTHING`,
    [JSON.stringify(bound.cards.map((card) => ({ card_id: card.cardId, content_sha256: card.contentSha256 }))),
      key.kernelId, key.manifestVersion]);
  const manifestCards = (linked as { rowCount?: unknown } | null)?.rowCount;
  if (typeof manifestCards !== "number") fail("ANALYTICS_V2_WRITE_FAILED", "manifestCards");
  const registered = await readManifestCards(client, schema, key);
  if (!sameCards(registered, bound)) fail("ANALYTICS_V2_MANIFEST_PRICES_CONFLICT");
  const pricingClass = pricer === null ? null : await registerAnalyticsV2PricingClass(client, schema, key,
    await analyticsV2PricingClass({ pricer, projectionVersion: ANALYTICS_V2_PRICE_PROJECTION_VERSION,
      cardsSha256: bound.cardsSha256 }), registeredAt);
  return Object.freeze({
    refs: new Map(registered.map((card) => [card.cardId, Object.freeze({ cardRef: card.cardRef,
      contentSha256: card.contentSha256 })])),
    cardsSha256: bound.cardsSha256, cardsRegistered, manifestCards: manifestCards as number, pricingClass,
  });
}

/**
 * The catalog core `identity` bound (0081's analytics_v2_price_identity_catalog),
 * or null when it names none (an identity an image before K_B wrote).
 */
async function readIdentityCatalogCore(client: PostgresClient, schema: string,
  identity: AnalyticsV2PriceIdentityKey): Promise<string | null> {
  const rows = rowsOf<{ core: unknown }>(await client.query(
    `SELECT ${schema}.analytics_v2_price_identity_catalog($1::smallint, $2::integer) AS core`,
    [identity.kernelId, identity.manifestVersion]), "ANALYTICS_V2_READ_FAILED");
  const core = rows.length === 1 ? rows[0]!.core : undefined;
  if (core === null) return null;
  if (typeof core !== "string" || !SHA256.test(core)) fail("ANALYTICS_V2_PRICE_STATE_INVALID", "priceIdentityCatalogs");
  return core as string;
}

/** A stored identity's cards and registry, or null when it never registered cards (a kernel before K-PERCARD). */
async function readIdentityPrices(client: PostgresClient, schema: string, identity: AnalyticsV2PriceIdentityKey): Promise<{
  readonly computeSha256: string | null; readonly cardsSha256: string; readonly cards: number;
  readonly projectionVersion: string; readonly registrySha256: string;
  readonly registered: readonly RegisteredCard[];
} | null> {
  const kernel = await readKernelPrices(client, schema, identity.kernelId);
  if (kernel === null) return null;
  if (identity.manifestVersion === 1) {
    const registry = rowsOf<Record<string, unknown>>(await client.query(
      `SELECT price_registry_sha256::text AS registry_sha256 FROM ${relation(schema, TABLES.kernels)}
        WHERE kernel_id = $1::smallint`, [identity.kernelId]), "ANALYTICS_V2_READ_FAILED");
    if (registry.length !== 1 || typeof registry[0]!.registry_sha256 !== "string") {
      fail("ANALYTICS_V2_PRICE_STATE_INVALID", "kernels");
    }
    return Object.freeze({ ...kernel, registrySha256: registry[0]!.registry_sha256 as string });
  }
  const rows = rowsOf<Record<string, unknown>>(await client.query(
    `SELECT cards_sha256::text AS cards_sha256, cards, projection_version, registry_sha256::text AS registry_sha256
       FROM ${relation(schema, TABLES.manifestPrices)} WHERE kernel_id = $1::smallint AND manifest_version = $2::integer`,
    [identity.kernelId, identity.manifestVersion]), "ANALYTICS_V2_READ_FAILED");
  // Every stored row of a manifest identity names a registered one (0079's triggers).
  if (rows.length !== 1 || typeof rows[0]!.cards_sha256 !== "string" || typeof rows[0]!.projection_version !== "string"
      || typeof rows[0]!.registry_sha256 !== "string") {
    fail("ANALYTICS_V2_PRICE_STATE_INVALID", "manifestPrices");
  }
  return Object.freeze({ computeSha256: kernel.computeSha256, cardsSha256: rows[0]!.cards_sha256 as string,
    cards: countOf(rows[0]!.cards, "manifestPrices.cards"), projectionVersion: rows[0]!.projection_version as string,
    registrySha256: rows[0]!.registry_sha256 as string, registered: await readManifestCards(client, schema, identity) });
}

// ---------------------------------------------------------------------------
// Identity transitions
// ---------------------------------------------------------------------------

/** One other stored identity a transition to the run's identity is pending from, with the runs it covers. */
interface PendingTransition {
  readonly fromKernel: number;
  readonly fromManifest: number;
  readonly ownerDays: number;
  readonly runs: readonly AnalyticsV2TransitionRun[];
}

/**
 * The stored owner-days of identities other than `to` (kernel <= to's),
 * grouped by identity and run: with scope "uncovered" only runs no transition
 * to `to` covers (what a write records), with "all" every run (the shadow's
 * proof, never recorded). Identities in (kernel, manifest) order; runs by id.
 */
async function pendingPriceTransitions(client: PostgresClient, schema: string, to: AnalyticsV2PriceIdentityKey,
  scope: "uncovered" | "all"): Promise<readonly PendingTransition[]> {
  const rows = rowsOf<Record<string, unknown>>(await client.query(
    `SELECT d.kernel_id::integer AS from_kernel, d.manifest_version AS from_manifest, d.run_id::text AS run_id,
            count(*)::integer AS owner_days
       FROM ${relation(schema, TABLES.ownerDay)} d
      WHERE d.kernel_id IS NOT NULL AND d.kernel_id <= $1::smallint
        AND NOT (d.kernel_id = $1::smallint AND d.manifest_version = $2::integer)
        AND ($3::text = 'all' OR NOT EXISTS (SELECT 1 FROM ${relation(schema, TABLES.priceTransitionRuns)} c
                                             WHERE c.to_kernel = $1::smallint AND c.to_manifest = $2::integer
                                               AND c.run_id = d.run_id))
      GROUP BY 1, 2, 3
      ORDER BY 1, 2, (d.run_id::text) COLLATE "C"`, [to.kernelId, to.manifestVersion, scope]), "ANALYTICS_V2_READ_FAILED");
  const pending: { fromKernel: number; fromManifest: number; ownerDays: number; runs: AnalyticsV2TransitionRun[] }[] = [];
  for (const row of rows) {
    const fromKernel = countOf(row.from_kernel, "transitions.fromKernel");
    const fromManifest = countOf(row.from_manifest, "transitions.fromManifest");
    if (typeof row.run_id !== "string" || !RUN_ID.test(row.run_id)) fail("ANALYTICS_V2_PRICE_STATE_INVALID", "ownerDay.runId");
    const ownerDays = countOf(row.owner_days, "transitions.ownerDays");
    let group = pending.at(-1);
    if (group === undefined || group.fromKernel !== fromKernel || group.fromManifest !== fromManifest) {
      group = { fromKernel, fromManifest, ownerDays: 0, runs: [] };
      pending.push(group);
    }
    group.ownerDays += ownerDays;
    group.runs.push(Object.freeze({ runId: row.run_id as string, ownerDays }));
  }
  return Object.freeze(pending.map((group) => Object.freeze({ ...group, runs: Object.freeze(group.runs) })));
}

/**
 * Prove every pending transition to the stamp's identity over the stored
 * price inputs (price-transition.ts), by a full reprice or, when both
 * identities are in the same pricing class on one registry and one known
 * catalog core (S-DELTA §6.3, the code mirror of 0081's trigger), by that
 * identity with a sampled reprice (see the module comment). Reads only; the Job runs it
 * in its read snapshot. The to-identity is this process's (the bound cards,
 * the process registry and pricer); it need not be registered, which is what
 * the catalog shadow relies on (scope "all", never recorded). `cards`, `price`
 * and `pricer` default to this bundle's (a spec may state others; a null
 * `pricer` is an unknown pricing class).
 */
export async function proveAnalyticsV2PriceTransitions(client: PostgresClient, options: {
  readonly schema: string;
  readonly stamp: AnalyticsV2RunStamp;
  readonly scope?: "uncovered" | "all";
  readonly cards?: AnalyticsV2KernelPriceCards;
  readonly price?: (input: AnalyticsV2PriceInput) => AnalyticsV2PricedEvent;
  readonly pricer?: AnalyticsV2Pricer | null;
}): Promise<AnalyticsV2PriceTransitions> {
  const { schema, stamp } = options;
  const scope = options.scope ?? "uncovered";
  if (scope !== "uncovered" && scope !== "all") fail("ANALYTICS_V2_RUN_INVALID", "scope");
  await assertAnalyticsV2PriceIdentitySchema(client, schema);
  const to = { kernelId: stamp.kernel.kernelId, manifestVersion: stamp.manifestVersion };
  const cards = options.cards ?? await analyticsV2KernelPriceCards();
  const registry = await processRegistry();
  const pricer = options.pricer === undefined ? analyticsV2BundledPricer() : options.pricer;
  // W1E: this bundle's pricing class; null (unknown) proves every transition by a full reprice.
  const toClass = pricer === null ? null : await analyticsV2PricingClass({ pricer,
    projectionVersion: ANALYTICS_V2_PRICE_PROJECTION_VERSION, cardsSha256: cards.cardsSha256 });
  // S-DELTA D-Δ7: the catalog core this process binds; method 2 also needs it on the from-identity.
  const toCatalog = toClass === null ? null : (await catalogIdentities()).own.catalogCoreSha256;
  const transitions: AnalyticsV2EstablishedTransitionProof[] = [];
  for (const pending of await pendingPriceTransitions(client, schema, to, scope)) {
    const fromIdentity = { kernelId: pending.fromKernel, manifestVersion: pending.fromManifest };
    const from = await readIdentityPrices(client, schema, fromIdentity);
    const diff = from === null ? null : diffAnalyticsV2KernelCards(from.registered, cards.cards);
    const fromClass = toClass === null ? null : await readIdentityPricingClass(client, schema, fromIdentity);
    const sameClass = toClass !== null && fromClass !== null && fromClass.classSha256 === toClass.classSha256
      ? fromClass : null;
    if (sameClass !== null && (from === null || diff === null || diff.added.length + diff.removed.length
        + diff.changed.length !== 0 || from.cardsSha256 !== cards.cardsSha256
        || from.projectionVersion !== ANALYTICS_V2_PRICE_PROJECTION_VERSION)) {
      // One class, other cards or projection: the stored class does not describe the stored identity.
      classFail("ANALYTICS_V2_PRICING_CLASS_STATE_INVALID");
    }
    // D-S4: one class on one registry is method 2; one class on another registry falls through to method 1.
    // D-Δ7: so does one class on one registry whose from-identity names another catalog core, or none.
    const fromCatalog = sameClass === null ? null : await readIdentityCatalogCore(client, schema, fromIdentity);
    const shared = sameClass !== null && from!.registrySha256 === registry.registrySha256
      && fromCatalog !== null && fromCatalog === toCatalog ? sameClass : null;
    const runIds = pending.runs.map((run) => run.runId);
    const proven = shared === null
      ? await proveByReprice(client, schema, { from: fromIdentity, runIds, diff, price: options.price })
      : await proveByPricingClass(client, schema, { from: fromIdentity, to, runIds, diff: diff!, price: options.price,
        classSha256: shared.classSha256 });
    if (proven.ownerDays !== pending.ownerDays) fail("ANALYTICS_V2_PRICE_TRANSITION_STALE");
    const proof = analyticsV2PriceTransitionProof({ fromKernel: pending.fromKernel, fromManifest: pending.fromManifest,
      toKernel: to.kernelId, toManifest: to.manifestVersion, fromComputeSha256: from?.computeSha256 ?? null,
      toComputeSha256: stamp.computeSha256 ?? null, diff, ownerDays: proven.ownerDays, events: proven.events,
      violation: proven.violation, stale: proven.stale, runs: pending.runs });
    transitions.push(toClass === null ? proof : Object.freeze({ ...proof, establishment: Object.freeze({
      method: shared === null ? ANALYTICS_V2_TRANSITION_PROOF_METHOD.reprice : ANALYTICS_V2_TRANSITION_PROOF_METHOD.pricingClass,
      pricingClassId: shared === null ? null : shared.pricingClassId,
      sampleDivisor: shared === null ? null : ANALYTICS_V2_PRICING_CLASS_SAMPLE_DIVISOR,
      repricedOwnerDays: proven.repricedOwnerDays,
      repricedEvents: proven.repricedEvents,
    }) }));
  }
  return Object.freeze({ toKernel: to.kernelId, toManifest: to.manifestVersion, toCardsSha256: cards.cardsSha256, scope,
    transitions: Object.freeze(transitions) });
}

/** One stored identity of another kernel whose owner-days still await a transition to a given identity. */
export interface AnalyticsV2UncoveredPriceIdentity {
  readonly kernelId: number;
  readonly manifestVersion: number;
  /** Its stored owner-days that no transition to the given identity covers yet. */
  readonly ownerDays: number;
}

/**
 * The stored identity groups of a kernel other than `to`'s whose owner-days
 * no transition to `to` covers yet: pendingPriceTransitions' "uncovered"
 * query, groups only, in (kernel, manifest) order (S-DELTA §6.4). The
 * examined shadow's basis rule reads it (§8.3): while any group of another
 * kernel is listed, a roll to `to`'s kernel is not export-equivalent. `schema`
 * is a plain schema name or one quoted as the store quotes it. Reads only.
 */
export async function readAnalyticsV2UncoveredPriceIdentities(client: PostgresClient, options: {
  readonly schema: string; readonly to: AnalyticsV2PriceIdentityKey;
}): Promise<readonly AnalyticsV2UncoveredPriceIdentity[]> {
  const to = options?.to;
  if (to === null || typeof to !== "object" || !Number.isSafeInteger(to.kernelId) || to.kernelId < 1
      || to.kernelId > 32_767 || !Number.isSafeInteger(to.manifestVersion) || to.manifestVersion < 1
      || to.manifestVersion > 2_147_483_647 || typeof options.schema !== "string") {
    fail("ANALYTICS_V2_RUN_INVALID", "uncoveredIdentities");
  }
  const schema = QUOTED_SCHEMA.test(options.schema) ? options.schema : quoteSchema(options.schema);
  await assertAnalyticsV2PriceIdentitySchema(client, schema);
  return Object.freeze((await pendingPriceTransitions(client, schema, to, "uncovered"))
    .filter((group) => group.fromKernel !== to.kernelId)
    .map((group) => Object.freeze({ kernelId: group.fromKernel, manifestVersion: group.fromManifest,
      ownerDays: group.ownerDays })));
}

/** What one other identity's stored owner-days proved. */
interface ProvenOwnerDays {
  readonly ownerDays: number;
  readonly events: number;
  readonly violation: boolean;
  readonly stale: readonly AnalyticsV2StaleOwnerDay[];
  readonly repricedOwnerDays: number;
  readonly repricedEvents: number;
}

/**
 * One stored owner-day row's checks before any reprice, shared by both
 * methods: a refused owner-day is skipped, a missing or other-projection
 * price row is price-unknown, and a price row of another identity (or of an
 * identity without cards) is invalid state. Returns whether it reprices.
 */
function priceRowStatus(row: Record<string, unknown>, from: AnalyticsV2PriceIdentityKey,
  diff: AnalyticsV2KernelCardDiff | null): "skip" | "unknown" | "reprice" {
  if (row.has_daily !== true) return "skip";
  if (row.price_kernel === null) return "unknown";
  // A price row is written with its owner-day row by the same identity, after that identity's cards.
  if (row.price_kernel !== from.kernelId || row.price_manifest !== from.manifestVersion || diff === null) {
    fail("ANALYTICS_V2_PRICE_STATE_INVALID", "ownerDayPrice");
  }
  return repriceableAnalyticsV2Projection(row.projection_version) ? "reprice" : "unknown";
}

function ownerDayKey(row: Record<string, unknown>): { ownerDigest: string; day: string } {
  if (typeof row.owner_digest !== "string" || !OWNER_DIGEST.test(row.owner_digest) || typeof row.day !== "string") {
    fail("ANALYTICS_V2_PRICE_STATE_INVALID", "ownerDay");
  }
  return { ownerDigest: row.owner_digest as string, day: row.day as string };
}

/** Decode one stored owner-day's inputs (the codec checks digest and event count) and prove them. */
async function proveStoredDay(row: Record<string, unknown>, diff: AnalyticsV2KernelCardDiff,
  price: ((input: AnalyticsV2PriceInput) => AnalyticsV2PricedEvent) | undefined) {
  const decoded = await decodeAnalyticsV2PriceInputs({ projectionVersion: row.projection_version as string,
    codec: row.codec as string, sha256: row.inputs_sha256 as string, events: row.input_events as number,
    bytes: row.inputs as Uint8Array });
  return proveAnalyticsV2DayPrices(decoded.events, diff, price);
}

/**
 * What decodeAnalyticsV2PriceInputs checks of a stored owner-day's inputs
 * before it inflates them, from the row alone (method 2's per-row integrity
 * check; see the module comment): anything else is the same
 * ANALYTICS_V2_PRICE_INPUTS_CORRUPT. `has_inputs` is the row's non-empty bytes.
 */
function soundStoredInputsHeader(row: Record<string, unknown>): void {
  const events = row.input_events;
  if (row.projection_version !== ANALYTICS_V2_PRICE_PROJECTION_VERSION || row.codec !== ANALYTICS_V2_PRICE_INPUTS_CODEC
      || typeof row.inputs_sha256 !== "string" || !SHA256.test(row.inputs_sha256)
      || typeof events !== "number" || !Number.isSafeInteger(events) || events < 0
      || events > ANALYTICS_V2_MAX_PRICE_INPUT_EVENTS || row.has_inputs !== true) {
    throw new AnalyticsV2PriceError("ANALYTICS_V2_PRICE_INPUTS_CORRUPT");
  }
}

/** One page of a pending identity's owner-days (its covered runs only), with their price rows. */
async function ownerDayPage(client: PostgresClient, schema: string, input: {
  readonly from: AnalyticsV2PriceIdentityKey; readonly runIds: readonly string[];
  readonly after: { ownerDigest: string; day: string } | null; readonly limit: number; readonly bodies: boolean;
}): Promise<Record<string, unknown>[]> {
  return rowsOf<Record<string, unknown>>(await client.query(
    `SELECT d.owner_digest, d.day::text AS day, (d.daily IS NOT NULL) AS has_daily,
            p.kernel_id::integer AS price_kernel, p.manifest_version AS price_manifest, p.projection_version, p.codec,
            ${input.bodies ? "p.inputs" : "(octet_length(p.inputs) > 0) AS has_inputs"}, p.inputs_sha256, p.input_events
       FROM ${relation(schema, TABLES.ownerDay)} d
       LEFT JOIN ${relation(schema, TABLES.ownerDayPrice)} p ON p.owner_digest = d.owner_digest AND p.day = d.day
      WHERE d.kernel_id = $1::smallint AND d.manifest_version = $2::integer AND d.run_id = ANY($3::uuid[])
        AND ($4::text IS NULL OR (d.owner_digest, d.day) > ($4::text, $5::date))
      ORDER BY d.owner_digest, d.day
      LIMIT $6::integer`,
    [input.from.kernelId, input.from.manifestVersion, input.runIds, input.after?.ownerDigest ?? null,
      input.after?.day ?? null, input.limit]), "ANALYTICS_V2_READ_FAILED");
}

/** Method 1 (K-PERCARD): reprice every stored event of the pending identity's covered runs. */
async function proveByReprice(client: PostgresClient, schema: string, input: {
  readonly from: AnalyticsV2PriceIdentityKey; readonly runIds: readonly string[];
  readonly diff: AnalyticsV2KernelCardDiff | null;
  readonly price: ((input: AnalyticsV2PriceInput) => AnalyticsV2PricedEvent) | undefined;
}): Promise<ProvenOwnerDays> {
  const { from, diff } = input;
  const stale: AnalyticsV2StaleOwnerDay[] = [];
  let ownerDays = 0, events = 0, violation = false;
  let after: { ownerDigest: string; day: string } | null = null;
  for (;;) {
    const page = await ownerDayPage(client, schema, { from, runIds: input.runIds, after, limit: PROOF_PAGE_ROWS,
      bodies: true });
    for (const row of page) {
      const key = ownerDayKey(row);
      ownerDays += 1;
      after = key;
      const status = priceRowStatus(row, from, diff);
      if (status === "skip") continue;
      if (status === "unknown") {
        stale.push({ ...key, cause: ANALYTICS_V2_STALE_CAUSE.priceUnknown });
        continue;
      }
      const proof = await proveStoredDay(row, diff!, input.price);
      events += proof.events;
      violation ||= proof.violation;
      if (proof.cause !== null) stale.push({ ...key, cause: proof.cause });
    }
    if (page.length < PROOF_PAGE_ROWS) break;
  }
  // Method 1 examines every covered owner-day and reprices every stored event.
  return { ownerDays, events, violation, stale, repricedOwnerDays: ownerDays, repricedEvents: events };
}

/**
 * Method 2 (W1E): both identities are in the same pricing class on one
 * registry, so every stored input prices as stored. Every owner-day's
 * metadata is read and checked as method 1 checks it, with its stored
 * inputs' header (soundStoredInputsHeader), its event count is the stored one
 * (the codec holds input_events to the document whenever it is decoded), and
 * only the sampled owner-days' inputs are fetched, decoded and repriced; any
 * of them that does not price exactly as stored is
 * ANALYTICS_V2_PRICING_CLASS_SAMPLE_MISMATCH.
 */
async function proveByPricingClass(client: PostgresClient, schema: string, input: {
  readonly from: AnalyticsV2PriceIdentityKey; readonly to: AnalyticsV2PriceIdentityKey;
  readonly runIds: readonly string[]; readonly diff: AnalyticsV2KernelCardDiff; readonly classSha256: string;
  readonly price: ((input: AnalyticsV2PriceInput) => AnalyticsV2PricedEvent) | undefined;
}): Promise<ProvenOwnerDays> {
  const { from, to, diff, classSha256 } = input;
  const stale: AnalyticsV2StaleOwnerDay[] = [];
  let ownerDays = 0, events = 0, repricedOwnerDays = 0, repricedEvents = 0, priced = 0;
  let after: { ownerDigest: string; day: string } | null = null;
  for (;;) {
    const page = await ownerDayPage(client, schema, { from, runIds: input.runIds, after, limit: IDENTITY_PAGE_ROWS,
      bodies: false });
    const sampled: { ownerDigest: string; day: string }[] = [];
    for (const row of page) {
      const key = ownerDayKey(row);
      ownerDays += 1;
      after = key;
      const status = priceRowStatus(row, from, diff);
      if (status === "skip") continue;
      if (status === "unknown") {
        stale.push({ ...key, cause: ANALYTICS_V2_STALE_CAUSE.priceUnknown });
        continue;
      }
      soundStoredInputsHeader(row);
      events += row.input_events as number;
      // The first priced owner-day is always sampled, so a non-empty transition is never proven by identity alone.
      if (priced++ === 0 || await analyticsV2PricingClassSampled({ classSha256, fromKernel: from.kernelId,
        fromManifest: from.manifestVersion, toKernel: to.kernelId, toManifest: to.manifestVersion, ...key })) {
        sampled.push(key);
      }
    }
    if (sampled.length > 0) {
      const rows = rowsOf<Record<string, unknown>>(await client.query(
        `SELECT p.owner_digest, p.day::text AS day, p.projection_version, p.codec, p.inputs, p.inputs_sha256,
                p.input_events
           FROM unnest($3::text[], $4::date[]) AS s(owner_digest, day)
           JOIN ${relation(schema, TABLES.ownerDayPrice)} p ON p.owner_digest = s.owner_digest AND p.day = s.day
          WHERE p.kernel_id = $1::smallint AND p.manifest_version = $2::integer
          ORDER BY p.owner_digest, p.day`,
        [from.kernelId, from.manifestVersion, sampled.map((key) => key.ownerDigest), sampled.map((key) => key.day)]),
      "ANALYTICS_V2_READ_FAILED");
      if (rows.length !== sampled.length) fail("ANALYTICS_V2_PRICE_TRANSITION_STALE");
      for (const row of rows) {
        const proof = await proveStoredDay(row, diff, input.price);
        repricedOwnerDays += 1;
        repricedEvents += proof.events;
        if (proof.cause !== null || proof.violation) classFail("ANALYTICS_V2_PRICING_CLASS_SAMPLE_MISMATCH");
      }
    }
    if (page.length < IDENTITY_PAGE_ROWS) break;
  }
  return { ownerDays, events, violation: false, stale, repricedOwnerDays, repricedEvents };
}

/**
 * How one transition's proof was established, checked: method 1 examined
 * every owner-day, repriced every event and names no class; method 2 names a
 * class, the sample divisor and a proof that holds. A bundle that states no
 * pricer establishes nothing, which is method 1. The class itself is checked
 * against both identities' stored classes and registries by 0079's trigger.
 */
function validEstablishment(transition: AnalyticsV2EstablishedTransitionProof): AnalyticsV2TransitionEstablishment {
  const establishment = transition.establishment;
  if (establishment === undefined) {
    return Object.freeze({ method: ANALYTICS_V2_TRANSITION_PROOF_METHOD.reprice, pricingClassId: null, sampleDivisor: null,
      repricedOwnerDays: transition.ownerDays, repricedEvents: transition.events });
  }
  if (establishment === null || typeof establishment !== "object") classFail("ANALYTICS_V2_PRICING_CLASS_STATE_INVALID");
  const { method, pricingClassId, sampleDivisor, repricedOwnerDays, repricedEvents } = establishment;
  const identity = method === ANALYTICS_V2_TRANSITION_PROOF_METHOD.pricingClass;
  if ((method !== ANALYTICS_V2_TRANSITION_PROOF_METHOD.reprice && !identity)
      || !Number.isSafeInteger(repricedOwnerDays) || repricedOwnerDays < 0 || repricedOwnerDays > transition.ownerDays
      || !Number.isSafeInteger(repricedEvents) || repricedEvents < 0 || repricedEvents > transition.events
      || (identity ? !Number.isSafeInteger(pricingClassId) || (pricingClassId as number) < 1
        || sampleDivisor !== ANALYTICS_V2_PRICING_CLASS_SAMPLE_DIVISOR || !transition.proofHolds
        : pricingClassId !== null || sampleDivisor !== null || repricedOwnerDays !== transition.ownerDays
          || repricedEvents !== transition.events)) {
    classFail("ANALYTICS_V2_PRICING_CLASS_STATE_INVALID");
  }
  return Object.freeze({ method, pricingClassId, sampleDivisor, repricedOwnerDays, repricedEvents });
}

/**
 * Record the proven transitions to `identity` (see the module comment): one
 * transition row each (transition_id = the stored maximum plus one, under the
 * refresh lock), the runs it covers, then its stale owner-days. Refuses
 * ANALYTICS_V2_PRICE_TRANSITION_STALE unless the proof is to `identity`,
 * scope "uncovered", made with the registered identity's cards
 * (`cardsSha256`), and its identities, run sets and owner-day counts are
 * exactly the pending ones re-read here. Nothing is written to the frozen
 * K-PERCARD v1 family.
 */
export async function recordAnalyticsV2PriceTransitions(client: PostgresClient, schema: string,
  proof: AnalyticsV2PriceTransitions, identity: AnalyticsV2PriceIdentityKey, cardsSha256: string, runId: string,
  recordedAt: string): Promise<AnalyticsV2PriceWriteSummary["transitions"]> {
  if (proof === null || typeof proof !== "object" || proof.toKernel !== identity.kernelId
      || proof.toManifest !== identity.manifestVersion || proof.scope !== "uncovered"
      || proof.toCardsSha256 !== cardsSha256 || !Array.isArray(proof.transitions as unknown)) {
    fail("ANALYTICS_V2_PRICE_TRANSITION_STALE");
  }
  const pending = await pendingPriceTransitions(client, schema, identity, "uncovered");
  if (pending.length !== proof.transitions.length || pending.some((entry, index) => {
    const proven = proof.transitions[index]!;
    return proven === null || typeof proven !== "object" || proven.fromKernel !== entry.fromKernel
      || proven.fromManifest !== entry.fromManifest || proven.toKernel !== identity.kernelId
      || proven.toManifest !== identity.manifestVersion || proven.ownerDays !== entry.ownerDays
      || !Array.isArray(proven.runs as unknown) || proven.runs.length !== entry.runs.length
      || proven.runs.some((run, position) => run?.runId !== entry.runs[position]!.runId
        || run?.ownerDays !== entry.runs[position]!.ownerDays);
  })) {
    fail("ANALYTICS_V2_PRICE_TRANSITION_STALE");
  }
  // W1E: every establishment is checked before any row is written.
  const establishments = proof.transitions.map((transition) => validEstablishment(transition));
  const summary = [];
  for (const [index, transition] of proof.transitions.entries()) {
    const establishment = establishments[index]!;
    const inserted = rowsOf<{ transition_id: unknown }>(await client.query(
      `INSERT INTO ${relation(schema, TABLES.priceTransitions)}
         (transition_id, from_kernel, from_manifest, to_kernel, to_manifest, compute_equal, proof_holds, compatible,
          cards_added, cards_removed, cards_changed, owner_days, events, stale_owner_days, proof_method,
          pricing_class_id, sample_divisor, repriced_owner_days, repriced_events, proof_run, recorded_at)
       SELECT coalesce(max(transition_id), 0) + 1, $1::smallint, $2::integer, $3::smallint, $4::integer, $5, $6, $7,
              $8::integer, $9::integer, $10::integer, $11::integer, $12::bigint, $13::integer, $14::smallint,
              $15::integer, $16::integer, $17::integer, $18::bigint, $19::uuid, $20::timestamptz
         FROM ${relation(schema, TABLES.priceTransitions)}
       RETURNING transition_id`,
      [transition.fromKernel, transition.fromManifest, transition.toKernel, transition.toManifest,
        transition.computeEqual, transition.proofHolds, transition.compatible, transition.cardsAdded,
        transition.cardsRemoved, transition.cardsChanged, transition.ownerDays, transition.events,
        transition.stale.length, establishment.method, establishment.pricingClassId, establishment.sampleDivisor,
        establishment.repricedOwnerDays, establishment.repricedEvents, runId, recordedAt]), "ANALYTICS_V2_WRITE_FAILED");
    if (inserted.length !== 1) fail("ANALYTICS_V2_WRITE_FAILED", "priceTransitions");
    const transitionId = countOf(inserted[0]!.transition_id, "priceTransitions.id");
    await insertRecordset(client,
      `INSERT INTO ${relation(schema, TABLES.priceTransitionRuns)} (transition_id, run_id, to_kernel, to_manifest, owner_days)
       SELECT transition_id, run_id, to_kernel, to_manifest, owner_days
         FROM jsonb_to_recordset($1::jsonb)
           AS row(transition_id integer, run_id uuid, to_kernel smallint, to_manifest integer, owner_days integer)`,
      transition.runs.map((run) => ({ transition_id: transitionId, run_id: run.runId, to_kernel: transition.toKernel,
        to_manifest: transition.toManifest, owner_days: run.ownerDays })),
      "priceTransitionRuns");
    await insertRecordset(client,
      `INSERT INTO ${relation(schema, TABLES.priceTransitionStale)} (transition_id, owner_digest, day, cause)
       SELECT transition_id, owner_digest, day, cause
         FROM jsonb_to_recordset($1::jsonb) AS row(transition_id integer, owner_digest text, day date, cause smallint)`,
      transition.stale.map((entry: AnalyticsV2StaleOwnerDay) => ({ transition_id: transitionId,
        owner_digest: entry.ownerDigest, day: entry.day, cause: entry.cause })),
      "priceTransitionStale");
    summary.push(Object.freeze({ fromKernel: transition.fromKernel, fromManifest: transition.fromManifest,
      toKernel: transition.toKernel, toManifest: transition.toManifest, compatible: transition.compatible,
      ownerDays: transition.ownerDays, staleOwnerDays: transition.stale.length }));
  }
  return Object.freeze(summary);
}

/**
 * Insert one price row per owner-day row with daily values (the owner-day
 * rows are already written), with its price basis. Returns how many new
 * bases were registered.
 */
export async function writeAnalyticsV2OwnerDayPrices(client: PostgresClient, schema: string,
  rows: readonly AnalyticsV2OwnerDayPriceRow[], refs: ReadonlyMap<string, AnalyticsV2KernelCardRef>, runId: string,
  stamp: AnalyticsV2RunStamp): Promise<number> {
  // Each distinct card list once: its sorted refs and its environment-independent digest.
  const bases = new Map<string, { readonly basisSha256: string; readonly cardRefs: readonly number[] }>();
  for (const row of rows) {
    const key = row.cardIds.join("\n");
    if (bases.has(key)) continue;
    const cards = row.cardIds.map((cardId) => {
      const ref = refs.get(cardId);
      if (ref === undefined) fail("ANALYTICS_V2_PRICE_CARD_UNREGISTERED", "ownerDayPrices.cardIds");
      return { cardId, ...ref! };
    });
    bases.set(key, Object.freeze({ basisSha256: await analyticsV2PriceCardSetSha256(cards),
      cardRefs: Object.freeze(cards.map((card) => card.cardRef).sort((left, right) => left - right)) }));
  }
  let basesRegistered = 0;
  const basisIds = new Map<string, number>();
  if (bases.size > 0) {
    const incoming = JSON.stringify([...bases.values()].map((basis) => ({ basis_sha256: basis.basisSha256,
      card_refs: basis.cardRefs })));
    basesRegistered = rowsOf(await client.query(
      `WITH incoming AS (
         SELECT basis_sha256, card_refs FROM jsonb_to_recordset($1::jsonb) AS b(basis_sha256 text, card_refs integer[])
       ), missing AS (
         SELECT i.basis_sha256, i.card_refs FROM incoming i
          WHERE NOT EXISTS (SELECT 1 FROM ${relation(schema, TABLES.priceBases)} p WHERE p.basis_sha256 = i.basis_sha256)
       ), top AS (SELECT coalesce(max(price_basis_id), 0) AS top FROM ${relation(schema, TABLES.priceBases)})
       INSERT INTO ${relation(schema, TABLES.priceBases)} (price_basis_id, basis_sha256, card_refs)
       SELECT top.top + row_number() OVER (ORDER BY m.basis_sha256 COLLATE "C")::integer, m.basis_sha256, m.card_refs
         FROM missing m CROSS JOIN top
       RETURNING price_basis_id`, [incoming]), "ANALYTICS_V2_WRITE_FAILED").length;
    const stored = rowsOf<Record<string, unknown>>(await client.query(
      `SELECT price_basis_id, basis_sha256, card_refs FROM ${relation(schema, TABLES.priceBases)}
        WHERE basis_sha256 = ANY($1::text[])`, [[...bases.values()].map((basis) => basis.basisSha256)]),
    "ANALYTICS_V2_WRITE_FAILED");
    const bySha = new Map([...bases.values()].map((basis) => [basis.basisSha256, basis]));
    for (const row of stored) {
      const basis = bySha.get(row.basis_sha256 as string);
      const refsStored = row.card_refs;
      if (basis === undefined || !Array.isArray(refsStored) || refsStored.length !== basis.cardRefs.length
          || refsStored.some((ref, index) => ref !== basis.cardRefs[index])) {
        fail("ANALYTICS_V2_PRICE_BASIS_CONFLICT");
      }
      basisIds.set(row.basis_sha256 as string, countOf(row.price_basis_id, "priceBases.id"));
    }
    if (basisIds.size !== bases.size) fail("ANALYTICS_V2_PRICE_BASIS_CONFLICT");
  }
  const kernelId = stamp.kernel.kernelId;
  await insertRecordset(client,
    `INSERT INTO ${relation(schema, TABLES.ownerDayPrice)}
       (owner_digest, day, price_basis_id, usage_events, unpriced_events, partially_priced_events, projection_version,
        codec, inputs, inputs_sha256, input_events, run_id, kernel_id, manifest_version)
     SELECT owner_digest, day, price_basis_id, usage_events, unpriced_events, partially_priced_events, projection_version,
            codec, decode(inputs, 'base64'), inputs_sha256, input_events, run_id, kernel_id, manifest_version
       FROM jsonb_to_recordset($1::jsonb)
         AS row(owner_digest text, day date, price_basis_id integer, usage_events integer, unpriced_events integer,
                partially_priced_events integer, projection_version text, codec text, inputs text, inputs_sha256 text,
                input_events integer, run_id uuid, kernel_id smallint, manifest_version integer)`,
    (function* () {
      for (const row of rows) {
        yield {
          owner_digest: row.ownerDigest,
          day: row.day,
          price_basis_id: basisIds.get(bases.get(row.cardIds.join("\n"))!.basisSha256),
          usage_events: row.usageEvents,
          unpriced_events: row.unpricedEvents,
          partially_priced_events: row.partiallyPricedEvents,
          projection_version: row.inputs.projectionVersion,
          codec: row.inputs.codec,
          inputs: row.inputs.data,
          inputs_sha256: row.inputs.sha256,
          input_events: row.inputs.events,
          run_id: runId,
          kernel_id: kernelId,
          manifest_version: stamp.manifestVersion,
        };
      }
    })(),
    "ownerDayPrices");
  return basesRegistered;
}

/**
 * The derived-regime dirtiness (engine v2 section 5.3; S-PRICE row J) of the
 * stored owner-days of `ownerDigests` under the current price identity
 * `identity`: the rows an identity transition makes the incremental planner
 * recompute, or at least restamp (price-transition.ts
 * analyticsV2PriceDirtyOwnerDays). Only the identity family is read, and each
 * row follows the transition to `identity` that covers its run; a row no such
 * transition covers is "unproven" (a reader of the frozen K-PERCARD family
 * would see the same, fail closed). Whether a transition crosses a
 * price-registry change is read from the two identities' immutable registry
 * (0079's analytics_v2_price_identity_registry). Reads only.
 */
export async function readAnalyticsV2PriceDirtyOwnerDays(client: PostgresClient, options: {
  readonly schema: string; readonly identity: AnalyticsV2PriceIdentityKey; readonly ownerDigests: readonly string[];
}): Promise<readonly AnalyticsV2PriceDirtyOwnerDay[]> {
  const { schema, identity, ownerDigests } = options;
  if (identity === null || typeof identity !== "object" || !Number.isSafeInteger(identity.kernelId)
      || identity.kernelId < 1 || !Number.isSafeInteger(identity.manifestVersion) || identity.manifestVersion < 1
      || identity.manifestVersion > 2_147_483_647 || !Array.isArray(ownerDigests)
      || ownerDigests.some((digest) => typeof digest !== "string" || !OWNER_DIGEST.test(digest))) {
    fail("ANALYTICS_V2_RUN_INVALID", "priceDirtiness");
  }
  const transitions = rowsOf<Record<string, unknown>>(await client.query(
    `SELECT t.transition_id, t.from_kernel::integer AS from_kernel, t.from_manifest, t.to_kernel::integer AS to_kernel,
            t.to_manifest, t.compatible,
            coalesce(${schema}.analytics_v2_price_identity_registry(t.from_kernel, t.from_manifest)
              = ${schema}.analytics_v2_price_identity_registry(t.to_kernel, t.to_manifest), false) AS registry_equal
       FROM ${relation(schema, TABLES.priceTransitions)} t
      WHERE t.to_kernel = $1::smallint AND t.to_manifest = $2::integer ORDER BY t.transition_id`,
    [identity.kernelId, identity.manifestVersion]), "ANALYTICS_V2_READ_FAILED");
  const coverage = rowsOf<Record<string, unknown>>(await client.query(
    `SELECT c.transition_id, c.run_id::text AS run_id
       FROM ${relation(schema, TABLES.priceTransitionRuns)} c
      WHERE c.to_kernel = $1::smallint AND c.to_manifest = $2::integer
        AND c.run_id IN (SELECT d.run_id FROM ${relation(schema, TABLES.ownerDay)} d WHERE d.owner_digest = ANY($3::text[]))
      ORDER BY c.run_id`, [identity.kernelId, identity.manifestVersion, ownerDigests]), "ANALYTICS_V2_READ_FAILED");
  const stale = rowsOf<Record<string, unknown>>(await client.query(
    `SELECT s.transition_id, s.owner_digest, s.day::text AS day
       FROM ${relation(schema, TABLES.priceTransitionStale)} s
       JOIN ${relation(schema, TABLES.priceTransitions)} t ON t.transition_id = s.transition_id
      WHERE t.to_kernel = $1::smallint AND t.to_manifest = $2::integer AND s.owner_digest = ANY($3::text[])`,
    [identity.kernelId, identity.manifestVersion, ownerDigests]), "ANALYTICS_V2_READ_FAILED");
  const rows = rowsOf<Record<string, unknown>>(await client.query(
    `SELECT owner_digest, day::text AS day, kernel_id::integer AS kernel_id, manifest_version, run_id::text AS run_id,
            (daily IS NOT NULL) AS has_daily
       FROM ${relation(schema, TABLES.ownerDay)} WHERE owner_digest = ANY($1::text[])
      ORDER BY owner_digest, day`, [ownerDigests]), "ANALYTICS_V2_READ_FAILED");
  const flag = (value: unknown, field: string): boolean => {
    if (typeof value !== "boolean") fail("ANALYTICS_V2_PRICE_STATE_INVALID", field);
    return value as boolean;
  };
  return analyticsV2PriceDirtyOwnerDays({
    current: { kernelId: identity.kernelId, manifestVersion: identity.manifestVersion },
    transitions: transitions.map((row) => ({ transitionId: countOf(row.transition_id, "transitions.id"),
      fromKernel: countOf(row.from_kernel, "transitions.from"), fromManifest: countOf(row.from_manifest, "transitions.fromManifest"),
      toKernel: countOf(row.to_kernel, "transitions.to"), toManifest: countOf(row.to_manifest, "transitions.toManifest"),
      compatible: flag(row.compatible, "transitions.compatible"),
      registryEqual: flag(row.registry_equal, "transitions.registryEqual") })),
    coverage: coverage.map((row) => ({ transitionId: countOf(row.transition_id, "coverage.id"), runId: row.run_id as string })),
    stale: stale.map((row) => ({ transitionId: countOf(row.transition_id, "stale.id"), ownerDigest: row.owner_digest as string,
      day: row.day as string })),
    rows: rows.map((row) => ({ ownerDigest: row.owner_digest as string, day: row.day as string,
      kernelId: row.kernel_id === null ? null : countOf(row.kernel_id, "ownerDay.kernelId"),
      manifestVersion: countOf(row.manifest_version, "ownerDay.manifestVersion"), runId: row.run_id as string,
      hasDaily: flag(row.has_daily, "ownerDay.hasDaily") })),
  });
}
