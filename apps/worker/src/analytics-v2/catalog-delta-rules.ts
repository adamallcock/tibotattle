/** Module-evaluation proofs for the bound registry. Compatibility and supersession are validated by the shared catalog contract. */
export type AnalyticsV2CatalogDeltaCard = Readonly<Record<string, unknown>>;

// ---------------------------------------------------------------------------
// The kernel's module-evaluation proofs (S-DELTA §9 L14): a port of the
// vendored subscription-speed.js derivations, line for line, so it throws
// exactly where the vendored module does. Casts only; no check is added.
// ---------------------------------------------------------------------------

/** The vendored subscription-speed.js API tier of each speed mode it derives from cards. */
const API_TIER_BY_SPEED_MODE = Object.freeze({ fast: "priority", ultrafast: "ultrafast" } as const);
type SpeedMode = keyof typeof API_TIER_BY_SPEED_MODE;

interface Rational { readonly digits: bigint; readonly scale: number }
interface RatioPair { readonly priority: Rational; readonly standard: Rational }
/** The fields subscription-speed.js reads from a component. */
interface SpeedComponent {
  readonly usage_component: string;
  readonly unit: unknown;
  readonly price: { readonly amount: unknown; readonly currency: unknown; readonly per: unknown };
  readonly conditions?: unknown;
}
/** The fields subscription-speed.js reads from a card. */
interface SpeedCard {
  readonly provider: unknown;
  readonly model: unknown;
  readonly aliases?: readonly unknown[] | null;
  readonly service_tier: unknown;
  readonly surface?: unknown;
  readonly region?: unknown;
  readonly pricing_period?: unknown;
  readonly effective?: { readonly from?: string; readonly to?: string } | null;
  readonly metadata?: { readonly total_input_context_band?: unknown } | null;
  readonly components: readonly SpeedComponent[];
  readonly id: unknown;
}

function decimalRational(amount: unknown): Rational | null {
  const match = /^(\d+)(?:\.(\d+))?$/u.exec(String(amount));
  if (!match) return null;
  const fraction = match[2] ?? "";
  return { digits: BigInt(match[1]! + fraction), scale: fraction.length };
}

function ratioPair(priorityAmount: unknown, standardAmount: unknown): RatioPair | null {
  const priority = decimalRational(priorityAmount);
  const standard = decimalRational(standardAmount);
  if (!priority || !standard || standard.digits === 0n) return null;
  return { priority, standard };
}

function sameRatio(left: RatioPair, right: RatioPair): boolean {
  return left.priority.digits * 10n ** BigInt(left.standard.scale)
    * right.standard.digits * 10n ** BigInt(right.priority.scale)
    === right.priority.digits * 10n ** BigInt(right.standard.scale)
    * left.standard.digits * 10n ** BigInt(left.priority.scale);
}

function ratioNumber({ priority, standard }: RatioPair): number {
  let numerator = priority.digits * 10n ** BigInt(standard.scale);
  let denominator = standard.digits * 10n ** BigInt(priority.scale);
  let left = numerator;
  let right = denominator;
  while (right !== 0n) [left, right] = [right, left % right];
  numerator /= left;
  denominator /= left;
  return Number(numerator) / Number(denominator);
}

function tokenComponents(card: SpeedCard): SpeedComponent[] {
  return card.components.filter((component) => component.usage_component.endsWith("_tokens"));
}

function matchingContext(left: SpeedCard, right: SpeedCard): boolean {
  return left.model === right.model
    && left.provider === right.provider
    && (left.surface ?? null) === (right.surface ?? null)
    && (left.region ?? null) === (right.region ?? null)
    && (left.pricing_period ?? null) === (right.pricing_period ?? null)
    && (left.metadata?.total_input_context_band ?? null) === (right.metadata?.total_input_context_band ?? null);
}

function effectiveRangesOverlap(left: SpeedCard, right: SpeedCard): boolean {
  const from = (card: SpeedCard) => card.effective?.from === undefined ? -Infinity : Date.parse(card.effective.from);
  const to = (card: SpeedCard) => card.effective?.to === undefined ? Infinity
    : Date.parse(card.effective.to) + (card.effective.to.length === 10 ? 86_399_999 : 0);
  return from(left) <= to(right) && from(right) <= to(left);
}

/** deriveSpeedModeApiRatiosFromRegistry(mode, cards): the model -> ratio map, or a throw. */
function speedModeApiRatios(mode: SpeedMode, cards: readonly SpeedCard[]): Readonly<Record<string, number>> {
  const serviceTier = API_TIER_BY_SPEED_MODE[mode];
  const ratios: Record<string, number> = {};
  const openAiCards = cards.filter((card) => card.provider === "openai");
  const priorityModels = [...new Set(openAiCards.filter((card) => card.service_tier === serviceTier)
    .map((card) => card.model))].sort();
  for (const model of priorityModels) {
    const priorityCards = openAiCards.filter((card) => card.model === model && card.service_tier === serviceTier);
    const modelRatios = new Map<SpeedCard, number>();
    for (const priorityCard of priorityCards) {
      let reference: RatioPair | null = null;
      const priorityComponents = tokenComponents(priorityCard);
      if (new Set(priorityComponents.map((component) => component.usage_component)).size !== priorityComponents.length) {
        throw new TypeError("speed-duplicate-component");
      }
      const standardCards = openAiCards.filter((card) => card.service_tier === "standard"
        && matchingContext(card, priorityCard) && effectiveRangesOverlap(card, priorityCard));
      if (standardCards.length === 0) throw new TypeError("speed-no-standard");
      for (const standardCard of standardCards) {
        const standardTokenComponents = tokenComponents(standardCard);
        const standardComponents = new Map(standardTokenComponents.map((component) => [component.usage_component, component]));
        if (standardComponents.size !== standardTokenComponents.length) throw new TypeError("speed-duplicate-component");
        if (standardComponents.size === 0 || priorityComponents.length !== standardComponents.size) {
          throw new TypeError("speed-coverage");
        }
        for (const component of priorityComponents) {
          const standardComponent = standardComponents.get(component.usage_component);
          if (standardComponent === undefined) throw new TypeError("speed-coverage");
          if (component.unit !== standardComponent.unit
              || component.unit !== "token"
              || component.price.currency !== "USD"
              || standardComponent.price.currency !== "USD"
              || component.price.per !== standardComponent.price.per
              || (decimalRational(component.price.per)?.digits ?? 0n) <= 0n
              || JSON.stringify(component.conditions ?? {}) !== JSON.stringify(standardComponent.conditions ?? {})) {
            throw new TypeError("speed-units");
          }
          const pair = ratioPair(component.price.amount, standardComponent.price.amount);
          if (pair === null) throw new TypeError("speed-amounts");
          if (reference === null) reference = pair;
          else if (!sameRatio(reference, pair)) throw new TypeError("speed-ratio");
        }
      }
      if (reference === null) throw new TypeError("speed-empty");
      modelRatios.set(priorityCard, ratioNumber(reference));
    }
    for (const [card, ratio] of modelRatios) {
      for (const [other, otherRatio] of modelRatios) {
        if (ratio !== otherRatio && (mode === "fast" || effectiveRangesOverlap(card, other))) {
          throw new TypeError("speed-ratio");
        }
      }
    }
    const dated = new Set(modelRatios.values()).size > 1;
    for (const ratio of modelRatios.values()) ratios[dated ? `${String(model)}:${ratio}x` : String(model)] = ratio;
  }
  return Object.freeze(ratios);
}

/** The registered speed model names subscription-speed.js builds at evaluation (an ambiguous name throws). */
function registerSpeedModelNames(cards: readonly SpeedCard[]): void {
  const names = new Map<unknown, unknown>();
  for (const card of cards) {
    for (const name of [card.model, ...(card.aliases ?? [])]) {
      const prior = names.get(name);
      if (prior !== undefined && prior !== card.model) throw new TypeError("speed-ambiguous-name");
      names.set(name, card.model);
    }
  }
}

/** What subscription-speed.js derives from the bound OpenAI cards when it evaluates. */
export interface AnalyticsV2CatalogSpeedRatios {
  /** FAST_MODE_QUOTA_MULTIPLIERS: model -> Priority/Standard API ratio. */
  readonly fast: Readonly<Record<string, number>>;
  /** SPEED_MODE_API_MULTIPLIERS.ultrafast: model -> Ultrafast/Standard API ratio. */
  readonly ultrafast: Readonly<Record<string, number>>;
}

/**
 * The kernel's module-evaluation proofs over the bound OPENAI_OFFICIAL_PRICE_CARDS:
 * the Fast and Ultrafast API ratios subscription-speed.js derives when it
 * evaluates, or null when its evaluation would throw (a Priority or
 * Ultrafast card without an overlapping Standard card of its exact context,
 * differing token components, units, divisors or conditions, an unusable
 * amount, a ratio that is not uniform across a model's components, cards and
 * epochs, or an ambiguous registered model name).
 */
export function analyticsV2CatalogSpeedRatios(openAiCards: readonly AnalyticsV2CatalogDeltaCard[]):
  AnalyticsV2CatalogSpeedRatios | null {
  const cards = openAiCards as unknown as readonly SpeedCard[];
  try {
    const fast = speedModeApiRatios("fast", cards);
    const ultrafast = speedModeApiRatios("ultrafast", cards);
    registerSpeedModelNames(cards);
    return Object.freeze({ fast, ultrafast });
  } catch {
    return null;
  }
}
