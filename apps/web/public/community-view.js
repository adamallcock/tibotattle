import { allowanceModelPresentation, modelThemeIcon } from "./model-visuals.js";
export { allowanceModelPresentation, modelThemeIcon } from "./model-visuals.js";
// The community aggregate view. It needs no local companion, so the public
// website can show it honestly. The public site renders the day-partitioned
// daily series only: the legacy sealed weekly snapshot presentation was
// retired in favour of daily revisions, so no snapshot render path lives here
// any more.

import { chartedModelsWith, normalizeCommunityDailySeries, planWeeklyApiEquivalentUsd,
  COMMUNITY_ALLOWANCE_NORMALIZATION, COMMUNITY_ALLOWANCE_PRO10_NORMALIZATION,
  COMMUNITY_ALLOWANCE_PRO20_PROMAX_NORMALIZATION } from "./community-data.js";
import {
  compact,
  compactPrecise,
  createDomHelpers,
  dateTimeFormatter,
  formatAge,
  formatUtcCalendarDay,
  numberFormatter,
} from "./ui-format.js";
import { translate, translatePlural } from "./localization.js";

/**
 * Fixed copy for the day-partitioned series states. No degraded state may
 * leave an empty panel that reads like a loading spinner that never ends.
 */
export const COMMUNITY_DAILY_STATE_COPY = Object.freeze({
  service_unavailable:
    "Daily community activity is temporarily unavailable. This does not tell us whether any day has been published.",
  unsupported_schema:
    "The daily community series cannot be displayed safely with this version of TiboTattle.",
  none_published:
    "No daily community activity has been published for the year window yet.",
});

const COMMUNITY_DAILY_STATE_KEYS = Object.freeze({
  service_unavailable: "community.daily.state.serviceUnavailable",
  unsupported_schema: "community.daily.state.unsupportedSchema",
  none_published: "community.daily.state.nonePublished",
});

/**
 * Retained-evidence provenance, as the last-known-good store reports it.
 *
 * A view is handed this only when it is rendering a payload that genuinely
 * arrived earlier and could not be refreshed. It is validated here rather
 * than trusted, because an unusable age would turn a truthful "from two hours
 * ago" into a claim nobody checked. Anything unusable renders as live-state
 * copy for a live payload, never as an unlabelled stale one.
 */
function cachedEvidence(cache) {
  const ageMs = cache?.ageMs;
  return typeof cache?.fetchedAt === "string"
    && typeof ageMs === "number"
    && Number.isFinite(ageMs)
    && ageMs >= 0
    ? { fetchedAt: cache.fetchedAt, ageMs }
    : null;
}

function cachedEvidenceNotice(node, t, retained) {
  return node("p", "annotation", t("community.cached.notice", {
    age: formatAge(retained.ageMs / 1000),
  }));
}

const COMMUNITY_DAILY_COLUMN_KEYS = Object.freeze([
  "community.daily.day",
  "community.metric.usageEvents",
  "community.daily.quotaObservations",
  "community.daily.contributingDevices",
  "community.metric.allTokens",
]);
// Header indexes that carry numbers; they right-align with tabular digits so
// magnitudes line up down a column.
const COMMUNITY_DAILY_NUMERIC_COLUMNS = Object.freeze(new Set([1, 2, 3, 4]));
// Container-scoped interaction only: no response or point values are retained.
// Replacing an unavailable view drops its state rather than reviving old data.
const dailyDisclosureByContainer = new WeakMap();
const cacheRetentionDisclosureByContainer = new WeakMap();
const allowanceInspectionByContainer = new WeakMap();

/**
 * One unit for a whole column, chosen from the column maximum: mixing 44 and
 * 1.4K in the same column reads as a magnitude error, so every cell shares
 * the scale even when a single row would round to 0.0.
 */
export function communityDailyColumnFormatter(values) {
  const maximum = Math.max(0, ...values);
  if (maximum >= 1_000_000) {
    return (value) => value === null ? compact(null) : `${(value / 1_000_000).toFixed(1)}M`;
  }
  if (maximum >= 1_000) {
    return (value) => value === null ? compact(null) : `${(value / 1_000).toFixed(1)}K`;
  }
  return (value) => value === null ? compact(null) : String(value);
}

function sumSafeCounts(values) {
  let total = 0;
  for (const value of values) {
    if (!Number.isSafeInteger(value) || value < 0) return null;
    total += value;
    if (!Number.isSafeInteger(total)) return null;
  }
  return total;
}

// Input categories are disjoint; combined output already includes reasoning.
// Never add text/reasoning again or count cache reads twice.
function allTokens(totals) {
  return sumSafeCounts([
    totals.inputUncachedTokens,
    totals.inputCacheReadTokens,
    totals.inputCacheWriteTokens,
    totals.outputCombinedTokens,
  ]);
}

// The API verifies these two retained publications separately from signed
// catalog groups. A method alone never identifies a price table.
const HISTORICAL_SPEND_REGISTRIES = Object.freeze({
  "server-api-price-equivalent-v0.5": "48119389ecbcaced58837bc24fa852c3c4a99835289b417e69f34fb0166a63b9",
  "server-api-price-equivalent-v0.6": "eca860219a79a24a2cc1ba07471e2ecc321281508dc7e8d48412deef77609c77",
});

// Before the first pin, older responses omit an active descriptor.
const UNPINNED_V06_REGISTRIES = Object.freeze([
  "d57a7443bb43a756f1458872897dfcfcafdde0893433fc83b1036d58184de78d",
  "206544769b43e4b9645284258edd38f7c07a226022db10f5ec0181335df236ab",
  "831a2bceaec118f1d29a4e2c81d9c5b807598075860a50b3efe80541b36b5b3f",
]);

function publishedSpendPricingIdentity(spend, day, series) {
  const historical = HISTORICAL_SPEND_REGISTRIES[spend.pricingMethodVersion] === spend.registrySha256;
  if (Object.hasOwn(series, "catalogPricing") || Object.hasOwn(series, "compiledCatalogPricing")
      || Object.hasOwn(series, "publishedCatalogPricing")) {
    const matches = descriptor => descriptor !== null && descriptor !== undefined
      && spend.pricingMethodVersion === descriptor.pricingMethodVersion
      && spend.registrySha256 === descriptor.registrySha256;
    if (matches(series.catalogPricing) || matches(series.compiledCatalogPricing)) return "current";
    if (series.publishedCatalogPricing?.some(group => group.days.includes(day) && matches(group))) return "historical";
    if (historical && (series.catalogPricing || series.compiledCatalogPricing)) return "historical";
    return "unknown";
  }
  if (historical) return "historical";
  return spend.pricingMethodVersion === "server-api-price-equivalent-v0.6"
    && UNPINNED_V06_REGISTRIES.includes(spend.registrySha256) ? "current" : "unknown";
}

function communityDailySpendSummary(series) {
  let knownCostUsd = 0;
  let pricedDays = 0;
  let complete = true;
  const pricingIdentities = new Set();
  for (const day of series.days) {
    const spend = day.apiEquivalentSpend;
    complete &&= spend?.coverage === "complete";
    if (spend?.knownCostUsd === null || spend?.knownCostUsd === undefined) continue;
    pricingIdentities.add(publishedSpendPricingIdentity(spend, day.day, series));
    knownCostUsd += spend.knownCostUsd;
    if (!Number.isFinite(knownCostUsd)) {
      return { knownCostUsd: null, pricedDays: 0, coverage: "unavailable", pricing: "unavailable" };
    }
    pricedDays += 1;
  }
  return {
    knownCostUsd: pricedDays > 0 ? knownCostUsd : null,
    pricedDays,
    hasUnknownPricing: pricingIdentities.has("unknown"),
    pricing: pricedDays === 0 ? "unavailable"
      : pricingIdentities.has("historical")
        ? pricingIdentities.size === 1 ? "historical" : "mixed"
        : pricingIdentities.has("unknown") ? "unknown" : "current",
    coverage: pricedDays === 0 ? "unavailable" : complete ? "complete" : "partial",
  };
}

const MILLISECONDS_PER_DAY = 24 * 60 * 60 * 1000;
const SVG_NAMESPACE = "http://www.w3.org/2000/svg";

export const COMMUNITY_DAILY_CHART_WIDTH = 900;
export const COMMUNITY_DAILY_CHART_HEIGHT = 300;
// Beyond this span, per-day tick labels would repeat month names ambiguously,
// so ticks switch to month-plus-year labels.
const MONTH_TICK_SPAN_DAYS = 150;

function communityDayStartMs(day) {
  return Date.parse(`${day}T00:00:00.000Z`);
}

/**
 * A round tick step (1/2/2.5/5 × 10^n) that covers the value range with the
 * requested number of divisions. Same shape as the dashboard's chart axes so
 * public and in-app charts agree on what a readable axis is.
 */
function chartTickStep(span, target = 4) {
  if (!Number.isFinite(span) || span <= 0) return 1;
  const raw = span / Math.max(1, target);
  const magnitude = 10 ** Math.floor(Math.log10(raw));
  const normalized = raw / magnitude;
  const factor = normalized <= 1 ? 1
    : normalized <= 2 ? 2
      : normalized <= 2.5 ? 2.5
        : normalized <= 5 ? 5
          : 10;
  return factor * magnitude;
}

function valueAxis(maximum, plotTop, plotBottom, minimum = 0) {
  const top = Math.max(1, maximum);
  const step = chartTickStep(top);
  const axisTop = Math.ceil(top / step) * step;
  // A zero baseline wastes most of the panel when a band sits well above it:
  // plans on their own axes only read if each one fills its own panel.
  // The floor still snaps to a whole tick, so the gridlines stay round and the
  // axis never implies a precision the step does not have. Zero is kept when
  // the data actually reaches down toward it.
  const flooredBase = Math.max(0, Math.floor(minimum / step) * step - step);
  const axisBase = flooredBase > 0 && axisTop - flooredBase >= step * 2 ? flooredBase : 0;
  const y = (value) => plotBottom
    - ((value - axisBase) / (axisTop - axisBase)) * (plotBottom - plotTop);
  const ticks = [];
  for (let value = axisBase; value <= axisTop + step / 100; value += step) {
    ticks.push({ value, y: y(value) });
  }
  return { axisTop, axisBase, y, ticks };
}

// Allowance estimates occupy a narrow positive range. Derive a rounded floor
// from the visible estimates and uncertainty bands instead of spending most of
// the chart on empty space below them. Activity counts keep their zero axes.
function allowanceValueAxis(minimum, maximum, plotTop, plotBottom) {
  const spread = Math.max(maximum - minimum, maximum * 0.1, 1);
  const padding = spread * 0.12;
  const step = chartTickStep(spread + padding * 2);
  const roundedBase = Math.floor(Math.max(minimum - padding, minimum * 0.5) / step) * step;
  const axisBase = roundedBase > 0 ? roundedBase : chartTickStep(minimum * 0.5, 1);
  const axisTop = axisBase + Math.ceil((maximum + padding - axisBase) / step) * step;
  const y = value => plotBottom - (value - axisBase) / (axisTop - axisBase) * (plotBottom - plotTop);
  const ticks = [];
  for (let value = axisBase; value <= axisTop + step / 100; value += step) {
    ticks.push({ value, y: y(value) });
  }
  return { axisBase, axisTop, y, ticks };
}

/**
 * Pure geometry for the public daily-series chart: usage events as bars on
 * the left axis and all input/output tokens as a line on the right axis.
 *
 * The mapping is honest about the series' shape:
 * - the x scale covers the published days only, positioned by real date, so a
 *   day that was never published is a gap, not a zero;
 * - the token line breaks at any gap wider than one day instead of bridging
 *   days that do not exist;
 * - one or two published days mark the series as `sparse`, which the renderer
 *   turns into visible dots plus a still-filling note;
 * - a year of days thins the date ticks to a handful of month labels instead
 *   of stacking hundreds of unreadable ones.
 *
 * Returns null for every non-published state. The model carries no formatted
 * strings: days stay ISO day strings and values stay numbers, so locale
 * changes never invalidate it.
 */
export function buildCommunityDailyChartModel(series, {
  width = COMMUNITY_DAILY_CHART_WIDTH,
  height = COMMUNITY_DAILY_CHART_HEIGHT,
  maximumDayTicks = 6,
} = {}) {
  if (!series || series.state !== "published" || series.days.length === 0) {
    return null;
  }
  const margin = { top: 16, right: 64, bottom: 32, left: 56 };
  const plotTop = margin.top;
  const plotBottom = height - margin.bottom;
  const days = series.days.map((day) => ({
    day: day.day,
    atMs: communityDayStartMs(day.day),
    usageEvents: day.totals.usageEvents,
    allTokens: allTokens(day.totals),
  }));
  const startMs = days[0].atMs;
  const endMs = days[days.length - 1].atMs;
  const spanDays = Math.round((endMs - startMs) / MILLISECONDS_PER_DAY) + 1;
  const plotWidth = width - margin.left - margin.right;
  const slotWidth = plotWidth / spanDays;
  const barWidth = Math.max(1.5, Math.min(22, slotWidth * 0.62));
  const usableWidth = Math.max(1, plotWidth - barWidth);
  const x = (atMs) => (spanDays === 1
    ? margin.left + plotWidth / 2
    : margin.left + barWidth / 2 + ((atMs - startMs) / (endMs - startMs)) * usableWidth);

  const events = valueAxis(
    Math.max(...days.map((day) => day.usageEvents)),
    plotTop,
    plotBottom,
  );
  const tokens = valueAxis(
    Math.max(0, ...days.map((day) => day.allTokens ?? 0)),
    plotTop,
    plotBottom,
  );

  const bars = days.map((day) => {
    const center = x(day.atMs);
    const top = events.y(day.usageEvents);
    return {
      day: day.day,
      usageEvents: day.usageEvents,
      x: center - barWidth / 2,
      y: top,
      width: barWidth,
      height: plotBottom - top,
    };
  });

  const tokenPoints = days.filter((day) => day.allTokens !== null).map((day) => ({
    day: day.day,
    allTokens: day.allTokens,
    x: x(day.atMs),
    y: tokens.y(day.allTokens),
  }));
  // Split the line at unpublished days: consecutive points stay connected only
  // when their days are adjacent on the calendar.
  const tokenSegments = [];
  let segment = [];
  for (const point of tokenPoints) {
    const previous = segment[segment.length - 1];
    const gapDays = previous ? Math.round(
      (communityDayStartMs(point.day) - communityDayStartMs(previous.day))
        / MILLISECONDS_PER_DAY,
    ) : 0;
    if (gapDays > 1) {
      tokenSegments.push(segment);
      segment = [];
    }
    segment.push(point);
  }
  if (segment.length > 0) tokenSegments.push(segment);

  // Date ticks: every published day while they fit, then evenly spaced
  // calendar positions across the span, labelled by month once the span makes
  // repeated day labels ambiguous.
  const tickLabelStyle = spanDays > MONTH_TICK_SPAN_DAYS ? "month" : "day";
  let dayTicks;
  if (days.length <= maximumDayTicks) {
    dayTicks = days.map((day) => ({ day: day.day, x: x(day.atMs) }));
  } else {
    const count = Math.max(2, maximumDayTicks);
    dayTicks = [];
    for (let index = 0; index < count; index += 1) {
      const atMs = startMs
        + Math.round(((endMs - startMs) * index) / (count - 1) / MILLISECONDS_PER_DAY)
          * MILLISECONDS_PER_DAY;
      const day = new Date(atMs).toISOString().slice(0, 10);
      if (dayTicks.length === 0 || dayTicks[dayTicks.length - 1].day !== day) {
        dayTicks.push({ day, x: x(atMs) });
      }
    }
  }

  return {
    width,
    height,
    margin,
    plot: {
      top: plotTop,
      bottom: plotBottom,
      left: margin.left,
      right: width - margin.right,
    },
    spanDays,
    barWidth,
    sparse: days.length <= 2,
    bars,
    tokenPoints,
    tokenSegments,
    eventsTicks: events.ticks,
    tokenTicks: tokens.ticks,
    dayTicks,
    tickLabelStyle,
  };
}

export const COMMUNITY_ALLOWANCE_CHART_WIDTH = 900;
export const COMMUNITY_ALLOWANCE_CHART_HEIGHT = 320;

/**
 * Pure geometry for the community allowance chart: the fitted seven-day
 * allowance in API-price-equivalent dollars, one point per published day that
 * carries at least one qualifying reset fit.
 *
 * Honesty rules, matching the daily-activity model's idiom:
 * - only days whose allowance block has a central estimate become points; a
 *   published day with `fitCount: 0` (or an old revision without the block)
 *   is a gap, never a zero-dollar reading;
 * - the central line breaks at calendar gaps wider than one day;
 * - the plausible-range band renders only where the day published one (three
 *   or more fits), split at the same gaps, so the band never bridges days
 *   that did not earn it;
 * - each point carries its fit count, and the dot radius grows with it, so a
 *   one-fit day visibly claims less than a twelve-fit day;
 * - `rangeDays` slices by calendar day, anchored at the latest published day
 *   in the series (not the viewer's clock), and `null` means the whole
 *   published series.
 *
 * Returns null when the series is not published or no day in the selected
 * range carries an estimate; the caller distinguishes those two states from
 * the series itself.
 */
// A chart follows the source of the selected values. A v1.0 aggregate uses
// daily blocks; later envelopes own their combined estimate. The historical
// normalized shape has no extra basis fields and retains its exact Pro 20x meaning.
function allowanceNormalization(series, view = "aggregate") {
  if (series?.breakdowns && (view !== "aggregate" || series.breakdowns.hasCombined)) {
    return series.breakdowns.normalization ?? COMMUNITY_ALLOWANCE_NORMALIZATION;
  }
  return series?.days?.findLast(day => day.allowance != null)?.allowance.normalization
    ?? COMMUNITY_ALLOWANCE_NORMALIZATION;
}
// Presentation per validated normalization: the reference unit's label, the
// plan cards in display order ([key, label, colour]), whether a declared plan
// keeps its card without an estimate, and the copy keys that differ from the
// historical Pro 20x catalog. `current` marks the declared four-plan contracts
// whose metadata block is the served catalog's public roster.
const PRO10_COPY_KEYS = new Set(["heading", "heroCopy", "chartDescription",
  "modelChartDescription", "modelMethod", "cardsCaption", "referenceEquivalent", "methodNote"]);
const ALLOWANCE_PRESENTATION = new Map([
  [COMMUNITY_ALLOWANCE_NORMALIZATION, Object.freeze({ reference: "Pro 20×", current: false,
    plans: [["plus", "Plus", 2], ["prolite", "Pro 5×", 1], ["pro", "Pro 20×", 0]],
    copyPrefix: null, copyKeys: new Set() })],
  [COMMUNITY_ALLOWANCE_PRO10_NORMALIZATION, Object.freeze({ reference: "Pro 10×", current: true,
    plans: [["plus", "Plus", 2], ["prolite", "Pro 5×", 1], ["promax", "Pro 25×", 3], ["pro", "Pro 10×", 0]],
    copyPrefix: "community.allowance.pro10.", copyKeys: PRO10_COPY_KEYS })],
  // Option B: the Pro 20x unit with Pro Max at x0.8. It reuses the historical
  // Pro 20x copy except the method note (four plans, Pro Max x0.8, 25-point
  // floor) and adds a neutral note that every Pro account is counted at 20x.
  [COMMUNITY_ALLOWANCE_PRO20_PROMAX_NORMALIZATION, Object.freeze({ reference: "Pro 20×", current: true,
    plans: [["plus", "Plus", 2], ["prolite", "Pro 5×", 1], ["promax", "Pro 25×", 3], ["pro", "Pro 20×", 0]],
    copyPrefix: "community.allowance.pro20Promax.", copyKeys: new Set(["methodNote"]),
    planNoteKey: "community.allowance.pro20Promax.planCohortNote" })],
]);
const allowancePresentation = normalization => ALLOWANCE_PRESENTATION.get(normalization)
  ?? ALLOWANCE_PRESENTATION.get(COMMUNITY_ALLOWANCE_NORMALIZATION);
function sameAllowanceBasis(allowance, normalization) {
  return allowance != null && (allowance.normalization ?? COMMUNITY_ALLOWANCE_NORMALIZATION) === normalization;
}

function buildCommunityAllowanceSingleChartModel(series, {
  rangeDays = null,
  width = COMMUNITY_ALLOWANCE_CHART_WIDTH,
  height = COMMUNITY_ALLOWANCE_CHART_HEIGHT,
  maximumDayTicks = 6,
} = {}) {
  if (!series || series.state !== "published" || series.days.length === 0) {
    return null;
  }
  const normalization = allowanceNormalization(series);
  let candidates = series.days.filter((day) => (
    sameAllowanceBasis(day.allowance, normalization)
    && day.allowance !== null
    && day.allowance !== undefined
    && day.allowance.centralUsd !== null
  ));
  if (Number.isFinite(rangeDays) && rangeDays >= 1) {
    const anchor = series.days[series.days.length - 1].day;
    const cutoffMs = communityDayStartMs(anchor)
      - (rangeDays - 1) * MILLISECONDS_PER_DAY;
    candidates = candidates.filter((day) => (
      communityDayStartMs(day.day) >= cutoffMs
    ));
  }
  if (candidates.length === 0) return null;

  const margin = { top: 16, right: 24, bottom: 32, left: 64 };
  const plotTop = margin.top;
  const plotBottom = height - margin.bottom;
  const points = candidates.map((day) => ({
    day: day.day,
    atMs: communityDayStartMs(day.day),
    centralUsd: day.allowance.centralUsd,
    band80Usd: day.allowance.band80Usd,
    fitCount: day.allowance.fitCount,
    participantCount: day.allowance.participantCount,
  }));
  const startMs = points[0].atMs;
  const endMs = points[points.length - 1].atMs;
  const spanDays = Math.round((endMs - startMs) / MILLISECONDS_PER_DAY) + 1;
  const plotWidth = width - margin.left - margin.right;
  const x = (atMs) => (spanDays === 1
    ? margin.left + plotWidth / 2
    : margin.left + ((atMs - startMs) / (endMs - startMs)) * plotWidth);

  const dollars = allowanceValueAxis(
    Math.min(...points.map(point => point.band80Usd?.lowerUsd ?? point.centralUsd)),
    Math.max(...points.map(point => point.band80Usd?.upperUsd ?? point.centralUsd)),
    plotTop, plotBottom,
  );

  const dots = points.map((point) => ({
    day: point.day,
    centralUsd: point.centralUsd,
    band80Usd: point.band80Usd,
    fitCount: point.fitCount,
    participantCount: point.participantCount,
    x: x(point.atMs),
    y: dollars.y(point.centralUsd),
    // One fit reads as a small mark; the radius grows sublinearly so a busy
    // day emphasizes without swallowing the line.
    radius: Math.min(7, 2.6 + Math.sqrt(point.fitCount)),
  }));

  // Split both the central line and the band at unpublished or estimate-free
  // days: connected only across calendar-adjacent points.
  const centralSegments = [];
  let central = [dots[0]];
  for (let index = 1; index < points.length; index += 1) {
    const gapDays = Math.round(
      (points[index].atMs - points[index - 1].atMs) / MILLISECONDS_PER_DAY,
    );
    if (gapDays > 1) {
      centralSegments.push(central);
      central = [];
    }
    central.push(dots[index]);
  }
  centralSegments.push(central);

  const bandSegments = [];
  for (const segment of centralSegments) {
    let band = [];
    for (const dot of segment) {
      if (dot.band80Usd === null) {
        if (band.length > 0) bandSegments.push(band);
        band = [];
        continue;
      }
      band.push({
        day: dot.day,
        x: dot.x,
        upperY: dollars.y(dot.band80Usd.upperUsd),
        lowerY: dollars.y(dot.band80Usd.lowerUsd),
      });
    }
    if (band.length > 0) bandSegments.push(band);
  }

  const tickLabelStyle = spanDays > MONTH_TICK_SPAN_DAYS ? "month" : "day";
  let dayTicks;
  if (points.length <= maximumDayTicks) {
    dayTicks = points.map((point) => ({ day: point.day, x: x(point.atMs) }));
  } else {
    const count = Math.max(2, maximumDayTicks);
    dayTicks = [];
    for (let index = 0; index < count; index += 1) {
      const atMs = startMs
        + Math.round(((endMs - startMs) * index) / (count - 1) / MILLISECONDS_PER_DAY)
          * MILLISECONDS_PER_DAY;
      const day = new Date(atMs).toISOString().slice(0, 10);
      if (dayTicks.length === 0 || dayTicks[dayTicks.length - 1].day !== day) {
        dayTicks.push({ day, x: x(atMs) });
      }
    }
  }

  return {
    width,
    height,
    margin,
    plot: {
      top: plotTop,
      bottom: plotBottom,
      left: margin.left,
      right: width - margin.right,
    },
    spanDays,
    sparse: points.length <= 2,
    dots,
    centralSegments,
    bandSegments,
    dollarTicks: dollars.ticks,
    dayTicks,
    tickLabelStyle,
    latest: dots[dots.length - 1],
  };
}

/**
 * Current four-plan metadata defines the complete comparison. Earlier
 * publications extend the built-in list. Only members of the reviewed
 * built-in roster keep an empty card once published. A restricted or new
 * identity also needs an estimate, even when its label is available.
 */
function modelDefinitions(modelConfig, currentMetadata = false) {
  const published = modelConfig.filter(entry => Number.isSafeInteger(entry.order));
  const compiledAndPublished = chartedModelsWith(published);
  // The current publication controls membership. Retain the compiled page's
  // pinned-card policy for named models, without adding unlisted models.
  const pinnedById = new Map(compiledAndPublished.map(entry => [entry.modelId, entry.pinned]));
  const models = currentMetadata
    ? published.map(entry => ({ ...entry, pinned: pinnedById.get(entry.modelId) }))
    : compiledAndPublished;
  return models
    .map(({ modelId, label, family, order, pinned }, index) => {
      const published = Number.isSafeInteger(order);
      return { tier: published ? 0 : 1, definition: {
        key: modelId, label, view: "models", ...allowanceModelPresentation(modelId, index, family),
        order: published ? order : index, pinned: pinned === true
          || (currentMetadata && published && pinned === false),
      } };
    }).sort((left, right) => left.tier - right.tier || left.definition.order - right.definition.order)
    .map(({ definition }) => definition);
}

/** Presentation only: validated public series in, shared dollar axes and gap-aware
 * geometry out. No owner data access, pricing, fitting, or inferred history. */
export function buildCommunityAllowanceChartModel(series, options = {}) {
  const { view = "aggregate", rangeDays = null, seriesKeys = null,
    width = COMMUNITY_ALLOWANCE_CHART_WIDTH,
    height = view === "models" || view === "aggregate"
      ? COMMUNITY_ALLOWANCE_CHART_HEIGHT * 1.5 : COMMUNITY_ALLOWANCE_CHART_HEIGHT } = options;
  if (!["aggregate", "plans", "models"].includes(view)) return null;
  if (!series?.breakdowns) {
    return view === "aggregate" ? buildCommunityAllowanceSingleChartModel(series, { ...options, height }) : null;
  }
  if (series.state !== "published" || series.days.length === 0) return null;
  const anchor = series.breakdowns.hasCombined
    ? series.breakdowns.days.at(-1)?.day ?? series.days.at(-1).day : series.days.at(-1).day;
  const cutoff = Number.isFinite(rangeDays) && rangeDays >= 1
    ? communityDayStartMs(anchor) - (rangeDays - 1) * MILLISECONDS_PER_DAY : -Infinity;
  const rangeDaysWithActivity = series.days.filter(day => day.day <= anchor && communityDayStartMs(day.day) >= cutoff);
  if (rangeDaysWithActivity.length === 0) return null;
  const normalization = allowanceNormalization(series, view);
  const presentation = allowancePresentation(normalization);
  const breakdownDays = new Map(series.breakdowns.days.map(day => [day.day, day]));
  const definitions = [
    { key: "aggregate", view: "aggregate", label: null, className: "" },
    ...presentation.plans.map(([key, label, color]) => ({
      // A declared (v1.4/v1.5) plan roster is closed, so each declared plan
      // keeps its card and panel with the empty-estimate state rather than
      // silently vanishing (Pro 25× has no published fit yet). Legacy rosters
      // keep their gate.
      key, label, view: "plans", className: `allowance-series-${color}`, pinned: presentation.current,
    })),
    // Current v1.4/v1.5 metadata can name held-back roster models before a fit
    // is published.
    // Keep their cards honest with the existing empty-estimate state; legacy
    // metadata and models without current catalog authority retain their gate.
    ...modelDefinitions(series.breakdowns.modelConfig,
      presentation.current && series.breakdowns.modelMetadata === "applied"),
  ];
  const summaryFor = (day, definition) => {
    const breakdown = breakdownDays.get(day.day);
    if (definition.view === "aggregate") return series.breakdowns.hasCombined ? breakdown?.combined
      : sameAllowanceBasis(day.allowance, normalization) ? day.allowance : null;
    if (definition.view === "plans") return breakdown?.byPlanType[definition.key];
    const value = breakdown?.models.find(([id]) => id === definition.key);
    return value ? { centralUsd: value[1], participantCount: value[2], fitCount: null, band80Usd: null } : null;
  };
  const viewDefinitions = definitions.filter(definition => definition.view === view
    && (seriesKeys === null || seriesKeys.includes(definition.key)));
  // "All" means all estimates for this view, not the unrelated activity year.
  // Keep real dates and interior gaps; never stretch each series independently.
  let days = rangeDaysWithActivity;
  if (cutoff === -Infinity) {
    const hasEstimate = day => viewDefinitions.some(definition => summaryFor(day, definition)?.centralUsd != null);
    const first = days.findIndex(hasEstimate);
    if (first < 0) return null;
    const last = days.findLastIndex(hasEstimate);
    days = days.slice(first, last + 1);
  }
  // A plan series is plotted at ITS OWN week at API prices, matching the value
  // its card leads with. `centralUsd` is in the declared reference basis, so the inverse
  // of the published normalization is applied per series; every other view is
  // already in reference terms and passes through unchanged.
  // Applied only when a single series is requested — the small-multiples path.
  // The whole-view model still carries reference-normalized values, because the
  // summary cards derive the plan's own week from them themselves; scaling here
  // too would divide twice and scale an already converted plan week again.
  const seriesScale = (value, definition) => {
    if (value == null) return null;
    if (seriesKeys === null || definition.view !== "plans") return value;
    const own = planWeeklyApiEquivalentUsd(value, definition.key, normalization);
    return own === null ? value : own;
  };
  // Each view gets a scale from its own visible series. A plan small multiple
  // narrows that further to one plan's own weekly value.
  const axisDefinitions = viewDefinitions;
  let maximum = 0;
  let minimum = Infinity;
  for (const day of rangeDaysWithActivity) for (const definition of axisDefinitions) {
    const summary = summaryFor(day, definition);
    if (summary?.centralUsd == null) continue;
    const central = seriesScale(summary.centralUsd, definition);
    const upper = seriesScale(summary.band80Usd?.upperUsd ?? summary.centralUsd, definition);
    const lower = seriesScale(summary.band80Usd?.lowerUsd ?? summary.centralUsd, definition);
    maximum = Math.max(maximum, central, upper);
    minimum = Math.min(minimum, central, lower);
  }
  if (maximum <= 0) return null;
  if (!Number.isFinite(minimum)) minimum = 0;
  const margin = { top: 16, right: 24, bottom: 32, left: 64 };
  const plot = { top: margin.top, bottom: height - margin.bottom,
    left: margin.left, right: width - margin.right };
  const startMs = communityDayStartMs(days[0].day);
  const endMs = communityDayStartMs(days.at(-1).day);
  const x = day => startMs === endMs ? (plot.left + plot.right) / 2
    : plot.left + (communityDayStartMs(day) - startMs) / (endMs - startMs) * (plot.right - plot.left);
  const dollars = allowanceValueAxis(minimum, maximum, plot.top, plot.bottom);
  const split = points => {
    const segments = [];
    for (const point of points) {
      const last = segments.at(-1);
      if (!last || communityDayStartMs(point.day) - communityDayStartMs(last.at(-1).day) > MILLISECONDS_PER_DAY) {
        segments.push([point]);
      } else last.push(point);
    }
    return segments;
  };
  const daySpacing = (plot.right - plot.left) / Math.max(1, (endMs - startMs) / MILLISECONDS_PER_DAY);
  const visible = viewDefinitions.map((definition, seriesOrder) => {
    const dots = days.flatMap(day => {
      const summary = summaryFor(day, definition);
      if (summary?.centralUsd == null) return [];
      const central = seriesScale(summary.centralUsd, definition);
      return [{ ...summary, day: day.day, x: x(day.day),
        centralUsd: central,
        band80Usd: summary.band80Usd == null ? null : {
          ...summary.band80Usd,
          lowerUsd: seriesScale(summary.band80Usd.lowerUsd, definition),
          upperUsd: seriesScale(summary.band80Usd.upperUsd, definition),
        },
        y: dollars.y(central),
        radius: Math.min(5, Math.max(1.6, daySpacing * .3), 2.6 + Math.sqrt(summary.fitCount ?? summary.participantCount)),
        seriesKey: definition.key, seriesLabel: definition.label, seriesClass: definition.className,
        seriesTheme: definition.theme ?? null, seriesOrder }];
    });
    const band = dots.filter(dot => dot.band80Usd !== null).map(dot => ({
      day: dot.day, x: dot.x, upperY: dollars.y(dot.band80Usd.upperUsd),
      lowerY: dollars.y(dot.band80Usd.lowerUsd), seriesClass: dot.seriesClass, seriesKey: dot.seriesKey,
    }));
    const centralSegments = split(dots);
    // Dense lines retain every observation for hover/keyboard inspection, but
    // only segment endpoints need permanent markers to avoid a solid dot mass.
    const markerDots = daySpacing < 14
      ? centralSegments.flatMap(segment => segment.length === 1 ? segment : [segment[0], segment.at(-1)]) : dots;
    return { ...definition, dots, markerDots, centralSegments, bandSegments: split(band), latest: dots.at(-1) ?? null };
  }).filter(definition => definition.dots.length > 0);
  if (visible.length === 0) return null;
  const visibleByKey = new Map(visible.map(definition => [definition.key, definition]));
  // The page's pinned roster keeps a card (and a legend entry) while it has no
  // estimate; every other model, however it became known, is drawn only once it
  // has one. A catalog of dozens of models must not become dozens of empty cards.
  const cardSeries = view === "models" || view === "plans"
    ? viewDefinitions.filter(definition => definition.pinned || visibleByKey.has(definition.key))
      .map(definition => visibleByKey.get(definition.key) ?? { ...definition, latest: null }) : visible;
  const dots = visible.flatMap(definition => definition.dots)
    .sort((a, b) => a.day.localeCompare(b.day) || a.seriesOrder - b.seriesOrder);
  const dayTicks = Array.from({ length: 6 }, (_, index) => {
    const day = new Date(startMs + Math.round((endMs - startMs) * index / 5 / MILLISECONDS_PER_DAY)
      * MILLISECONDS_PER_DAY).toISOString().slice(0, 10);
    return { day, x: x(day) };
  }).filter((tick, index, ticks) => index === 0 || tick.day !== ticks[index - 1].day);
  return { width, height, margin, plot, dots, view,
    markerDots: visible.flatMap(definition => definition.markerDots),
    latest: dots.at(-1), legendSeries: view === "aggregate" ? null : visible,
    cardSeries,
    latestSummaries: visible.map(definition => definition.latest),
    spanDays: 1 + Math.round((endMs - startMs) / MILLISECONDS_PER_DAY),
    sparse: new Set(dots.map(dot => dot.day)).size <= 2,
    centralSegments: visible.flatMap(definition => definition.centralSegments),
    bandSegments: visible.flatMap(definition => definition.bandSegments),
    dollarTicks: dollars.ticks, dayTicks,
    tickLabelStyle: endMs - startMs > MONTH_TICK_SPAN_DAYS * MILLISECONDS_PER_DAY ? "month" : "day" };
}

function svgNode(documentRef, tag, className = "", attributes = {}) {
  const element = documentRef.createElementNS(SVG_NAMESPACE, tag);
  // SVG elements take their class through setAttribute: assigning
  // `.className` writes to an SVGAnimatedString and is silently ignored.
  if (className) element.setAttribute("class", className);
  for (const [name, value] of Object.entries(attributes)) {
    element.setAttribute(name, String(value));
  }
  return element;
}

function tickLabelFormatter(style) {
  // Published days are UTC calendar days. Formatting them in the viewer's
  // zone would shift "2026-08-07" to Aug 6 west of Greenwich, so the labels
  // pin UTC while still following the selected formatting locale.
  return dateTimeFormatter(style === "month"
    ? { timeZone: "UTC", month: "short", year: "numeric" }
    : { timeZone: "UTC", month: "short", day: "numeric" });
}

/**
 * Renders the inline SVG daily chart. The site is CSP-strict and
 * dependency-free, so this is plain SVG construction: bars for usage events
 * on the left axis, a line for all input/output tokens on the right axis, and
 * dots plus a note while the series is still one or two days long.
 */
function appendCommunityDailyChart({ documentRef, container, series, t }) {
  const model = buildCommunityDailyChartModel(series);
  if (model === null) return;
  const { node } = createDomHelpers(documentRef);

  const figure = node("div", "community-daily-chart");
  const legend = node("p", "community-daily-legend");
  for (const [swatchClass, labelKey] of [
    ["daily-legend-swatch events", "community.metric.usageEvents"],
    ["daily-legend-swatch output", "community.metric.allTokens"],
  ]) {
    const item = node("span");
    const swatch = node("span", swatchClass);
    swatch.setAttribute("aria-hidden", "true");
    item.append(swatch, node("span", "", t(labelKey)));
    legend.append(item);
  }
  figure.append(legend);

  const svg = svgNode(documentRef, "svg", "", {
    viewBox: `0 0 ${model.width} ${model.height}`,
    role: "img",
    "aria-label": t("community.daily.chartLabel"),
    "aria-description": t("community.daily.chartDescription"),
  });
  svg.setAttribute("data-i18n-skip", "");

  for (const tick of model.eventsTicks) {
    svg.append(svgNode(documentRef, "line", "chart-grid", {
      x1: model.plot.left,
      x2: model.plot.right,
      y1: tick.y,
      y2: tick.y,
    }));
    const label = svgNode(documentRef, "text", "chart-axis-label daily-axis-events", {
      x: model.plot.left - 8,
      y: tick.y + 3,
      "text-anchor": "end",
    });
    label.textContent = compact(tick.value);
    svg.append(label);
  }
  for (const tick of model.tokenTicks) {
    const label = svgNode(documentRef, "text", "chart-axis-label daily-axis-output", {
      x: model.plot.right + 8,
      y: tick.y + 3,
      "text-anchor": "start",
    });
    label.textContent = compact(tick.value);
    svg.append(label);
  }
  const formatTick = tickLabelFormatter(model.tickLabelStyle);
  for (const tick of model.dayTicks) {
    const label = svgNode(documentRef, "text", "chart-axis-label", {
      x: tick.x,
      y: model.height - 10,
      "text-anchor": "middle",
    });
    label.textContent = formatTick.format(new Date(communityDayStartMs(tick.day)));
    svg.append(label);
  }

  for (const bar of model.bars) {
    svg.append(svgNode(documentRef, "rect", "daily-events-bar", {
      x: bar.x,
      y: bar.y,
      width: bar.width,
      height: Math.max(0, bar.height),
    }));
  }

  for (const segment of model.tokenSegments) {
    if (segment.length >= 2) {
      svg.append(svgNode(documentRef, "polyline", "daily-output-line", {
        points: segment
          .map((point) => `${point.x.toFixed(1)},${point.y.toFixed(1)}`)
          .join(" "),
      }));
    }
    // An isolated day has no line to sit on, and a one-or-two-day series is
    // easier to read as marked points; both get explicit dots.
    if (segment.length === 1 || model.sparse) {
      for (const point of segment) {
        svg.append(svgNode(documentRef, "circle", "daily-output-dot", {
          cx: point.x,
          cy: point.y,
          r: 3.4,
        }));
      }
    }
  }

  figure.append(svg);
  if (model.sparse) {
    figure.append(node("p", "annotation", t("community.daily.seriesFilling")));
  }
  container.append(figure);
}

// The cache-retention lane. Band identifiers are contract values, never copy,
// so every published band maps to its own translated label.
const COMMUNITY_CACHE_RETENTION_BAND_KEYS = Object.freeze({
  under_one_minute: "community.cacheRetention.band.underOneMinute",
  one_to_two_minutes: "community.cacheRetention.band.oneToTwoMinutes",
  two_to_five_minutes: "community.cacheRetention.band.twoToFiveMinutes",
  five_to_ten_minutes: "community.cacheRetention.band.fiveToTenMinutes",
  ten_to_thirty_minutes: "community.cacheRetention.band.tenToThirtyMinutes",
  thirty_minutes_to_one_hour: "community.cacheRetention.band.thirtyMinutesToOneHour",
  one_to_two_hours: "community.cacheRetention.band.oneToTwoHours",
  two_to_six_hours: "community.cacheRetention.band.twoToSixHours",
  six_to_twenty_four_hours: "community.cacheRetention.band.sixToTwentyFourHours",
  over_twenty_four_hours: "community.cacheRetention.band.overTwentyFourHours",
});

const COMMUNITY_CACHE_RETENTION_COLUMN_KEYS = Object.freeze([
  "community.cacheRetention.column.pause",
  "community.cacheRetention.column.reusedMoreThanHalf",
  "community.cacheRetention.column.matchedOrExceeded",
  "community.cacheRetention.column.adjacencies",
  "community.cacheRetention.column.sessions",
  "community.cacheRetention.column.contributors",
  "community.cacheRetention.column.topContributorShare",
]);

/**
 * A rate the lane declined to publish stays the shared em-dash, exactly as the
 * neighbouring cards render an unavailable number. A measured zero formats as
 * `0%` and must never collapse into the same glyph.
 */
function retentionRate(value) {
  return value === null
    ? compact(null)
    : numberFormatter({ style: "percent", maximumFractionDigits: 1 }).format(value);
}

/**
 * Renders the community cache-retention bands. A band with no measured gap is
 * still listed, with its counts at zero and its rates as the unavailable
 * em-dash: dropping thin or empty bands would turn missing evidence into an
 * apparent floor, and rendering their rates as 0% would turn it into an
 * apparent absence of reuse.
 */
function appendCommunityCacheRetention({ documentRef, container, retention, t, wasOpen }) {
  const { node } = createDomHelpers(documentRef);
  const disclosure = node("details", "journey-disclosure snapshot-breakdown");
  disclosure.open = wasOpen;
  const summary = node("summary");
  summary.append(node("span", "", t("community.cacheRetention.summary")));
  disclosure.append(summary);
  // The measurement caveats travel with the numbers rather than sitting
  // outside the disclosure, so a reader cannot reach a rate without them.
  disclosure.append(
    node("p", "snapshot-disclosure", t("community.cacheRetention.measuresCopy")),
    node("p", "snapshot-disclosure", t("community.cacheRetention.gapBasisCaveat")),
  );

  const wrap = node("div", "table-wrap snapshot-table");
  const table = documentRef.createElement("table");
  table.append(node("caption", "sr-only", t("community.cacheRetention.caption")));
  const thead = documentRef.createElement("thead");
  const header = documentRef.createElement("tr");
  COMMUNITY_CACHE_RETENTION_COLUMN_KEYS.forEach((key, index) => {
    const th = documentRef.createElement("th");
    th.scope = "col";
    if (index > 0) th.className = "numeric";
    th.textContent = t(key);
    header.append(th);
  });
  thead.append(header);
  const tbody = documentRef.createElement("tbody");
  for (const band of retention.bands) {
    const row = documentRef.createElement("tr");
    const identity = documentRef.createElement("th");
    identity.scope = "row";
    identity.textContent = t(COMMUNITY_CACHE_RETENTION_BAND_KEYS[band.band]);
    row.append(identity);
    const cells = [
      retentionRate(band.reusedMoreThanHalfRate),
      retentionRate(band.matchedOrExceededRate),
      compact(band.adjacencies),
      compact(band.sessions),
      compact(band.contributors),
      retentionRate(band.topContributorShare),
    ];
    cells.forEach((value, index) => {
      const cell = documentRef.createElement("td");
      cell.className = "numeric";
      // Narrow layouts stack each row into a labelled card; the label is the
      // translated column header carried on the cell itself.
      cell.setAttribute(
        "data-label",
        t(COMMUNITY_CACHE_RETENTION_COLUMN_KEYS[index + 1] ?? ""),
      );
      cell.textContent = value;
      row.append(cell);
    });
    tbody.append(row);
  }
  table.append(thead, tbody);
  wrap.append(table);
  disclosure.append(wrap);

  if (retention.bands.some((band) => band.adjacencies === 0)) {
    disclosure.append(node("p", "annotation", t("community.cacheRetention.noEvidenceNote")));
  }
  // What the two rate columns are a fraction OF. Without this a reader has to
  // guess the referent, and the likeliest guess -- the whole prompt prefix --
  // is the wrong one.
  disclosure.append(node("p", "annotation", t("community.cacheRetention.columnNote")));
  disclosure.append(node("p", "annotation", t("community.cacheRetention.concentrationNote")));
  const excluded = retention.bands.reduce((total, band) => total
    + band.excludedInsufficientEvidence
    + band.excludedContextContracted
    + band.unorderedTies, 0);
  if (excluded > 0) {
    disclosure.append(node("p", "annotation", t("community.cacheRetention.excludedNote", {
      insufficient: compact(retention.bands.reduce((total, band) => total + band.excludedInsufficientEvidence, 0)),
      contracted: compact(retention.bands.reduce((total, band) => total + band.excludedContextContracted, 0)),
      ties: compact(retention.bands.reduce((total, band) => total + band.unorderedTies, 0)),
    })));
  }
  container.append(disclosure);
  return disclosure;
}

/**
 * Renders the day-partitioned community series. Publication revisions remain
 * part of the read contract, but the reader-facing summary describes the
 * activity itself: its latest day, API-equivalent spend, turns and all tokens.
 * Late contributions still replace a day's published aggregate behind the
 * scenes, which the concise disclosure below explains without exposing
 * operational revision metadata as a headline metric.
 */
export function renderCommunityDailySeries({
  documentRef,
  container,
  stateNode = null,
  payload,
  cache = null,
  /** Where the four headline figures go, when they belong somewhere other than
   * at the top of `container`.
   *
   * They are the community's contribution totals and read as social proof, so
   * the page may want them in the hero while the chart and tables stay in the
   * band below. Absent, they stay exactly where they were. The node is
   * emptied before the grid is placed, so a re-render replaces rather than
   * accumulates -- `container` is rebuilt each time and this one is not. */
  summaryContainer = null,
}) {
  const { clear, node } = createDomHelpers(documentRef);
  const locale = documentRef?.documentElement?.lang ?? "en-US";
  const t = (key, values = {}) => translate(key, values, locale);
  const wasOpen = dailyDisclosureByContainer.get(container)?.open === true;
  const retentionWasOpen =
    cacheRetentionDisclosureByContainer.get(container)?.open === true;
  dailyDisclosureByContainer.delete(container);
  cacheRetentionDisclosureByContainer.delete(container);
  clear(container);
  const series = normalizeCommunityDailySeries(payload);
  const retained = cachedEvidence(cache);
  if (stateNode) {
    stateNode.textContent = retained !== null
      ? t("community.cached.chip")
      : series.state === "published"
        ? t("community.daily.seriesAvailable")
        : t("community.daily.seriesUnavailable");
    // Retained figures never take the live chip. The neutral chip and the
    // notice below carry the same claim, so neither a glance nor a read can
    // mistake them for current evidence.
    stateNode.className = series.state === "published" && retained === null
      ? "evidence-chip"
      : "evidence-chip neutral";
  }
  if (retained !== null) container.append(cachedEvidenceNotice(node, t, retained));
  if (series.state !== "published") {
    summaryContainer?.replaceChildren();
    container.append(node("p", "", t(COMMUNITY_DAILY_STATE_KEYS[series.state])));
    return series.state;
  }

  const corrections = series.catalogDisclosures;
  const correction = corrections.length === 1
    ? t("community.daily.catalogCorrectionDay", { date: formatUtcCalendarDay(corrections[0].day) })
    : corrections.length > 1
      ? t("community.daily.catalogCorrection", { days: new Intl.NumberFormat(locale).format(corrections.length) })
      : null;

  const latest = series.days[series.days.length - 1];
  const usageEvents = sumSafeCounts(series.days.map((day) => day.totals.usageEvents));
  const tokens = sumSafeCounts(series.days.map((day) => allTokens(day.totals)));
  const spend = communityDailySpendSummary(series);
  const historyDays = compact(series.days.length);
  // A prior price does not establish that a reprice is pending. Show both
  // notices if the series also contains unrecognized prices.
  const earlierPrices = ["historical", "mixed"].includes(spend.pricing)
    ? t(`community.daily.catalogPricing.${spend.pricing}`) : null;
  const unknownPrices = spend.hasUnknownPricing ? t("community.daily.publishedPricing.unknown") : null;
  const catalogNote = [earlierPrices, unknownPrices, correction].filter(Boolean).join(" ");
  const quality = node("dl", "snapshot-quality-grid");
  for (const [term, value, detail] of [
    [
      t("community.daily.activityThrough"),
      formatUtcCalendarDay(latest.day),
      t("community.daily.activityThroughDetail"),
    ],
    [
      t(spend.pricing === "current" || spend.pricing === "unavailable"
        ? "community.daily.apiEquivalentSpend"
        : "community.daily.publishedApiEquivalentEstimates"),
      spend.knownCostUsd === null ? compact(null) : usdFormatter(2).format(spend.knownCostUsd),
      t(`community.daily.apiEquivalentSpendDetail.${spend.coverage}`, {
        days: historyDays,
        pricedDays: compact(spend.pricedDays),
      }),
    ],
    [
      t("community.daily.turnsCounted"),
      compactPrecise(usageEvents),
      t("community.daily.turnsCountedDetail", { days: historyDays }),
    ],
    [
      t("community.daily.allTokensCounted"),
      compactPrecise(tokens),
      t("community.daily.allTokensCountedDetail", { days: historyDays }),
    ],
  ]) {
    const item = node("div");
    item.append(
      node("dt", "", term),
      node("dd", "", value),
      node("small", "", detail),
    );
    quality.append(item);
  }
  // A separate host is emptied first: `container` is rebuilt on every render
  // but a hero node outside it is not, so appending blindly would stack a
  // second copy of the figures under the first on the next refresh.
  if (summaryContainer) {
    if (catalogNote) {
      summaryContainer.replaceChildren(quality, node("p", "catalog-pricing-note", catalogNote));
    } else {
      summaryContainer.replaceChildren(quality);
    }
  } else {
    container.append(quality);
    if (catalogNote) container.append(node("p", "catalog-pricing-note", catalogNote));
  }

  appendCommunityDailyChart({ documentRef, container, series, t });

  const breakdown = node("details", "journey-disclosure snapshot-breakdown");
  breakdown.open = wasOpen;
  const summary = node("summary");
  summary.append(node(
    "span",
    "",
    t("community.daily.detailedDays", { count: compact(series.days.length) }),
  ));
  breakdown.append(summary);
  const wrap = node("div", "table-wrap snapshot-table");
  wrap.setAttribute("role", "region");
  wrap.setAttribute("aria-label", t("community.daily.metricsCaption"));
  wrap.setAttribute("tabindex", "0");
  const table = documentRef.createElement("table");
  const caption = node("caption", "sr-only", t("community.daily.metricsCaption"));
  const thead = documentRef.createElement("thead");
  const header = documentRef.createElement("tr");
  COMMUNITY_DAILY_COLUMN_KEYS.forEach((key, index) => {
    const th = documentRef.createElement("th");
    th.scope = "col";
    if (COMMUNITY_DAILY_NUMERIC_COLUMNS.has(index)) {
      th.className = "numeric";
    }
    th.textContent = t(key);
    header.append(th);
  });
  thead.append(header);
  const tbody = documentRef.createElement("tbody");
  const formatColumn = (values) => communityDailyColumnFormatter(values);
  const formatUsageEvents = formatColumn(
    series.days.map((day) => day.totals.usageEvents),
  );
  const formatQuotaObservations = formatColumn(
    series.days.map((day) => day.totals.quotaObservations),
  );
  const formatContributingDevices = formatColumn(
    series.days.map((day) => day.totals.contributingDevices),
  );
  const formatAllTokens = formatColumn(
    series.days.map((day) => allTokens(day.totals)),
  );
  // Most recent day first: freshness is what a reader scans for.
  for (const day of [...series.days].reverse()) {
    const row = documentRef.createElement("tr");
    const identity = documentRef.createElement("th");
    identity.scope = "row";
    identity.setAttribute("data-i18n-skip", "");
    identity.textContent = day.day;
    row.append(identity);
    const cells = [
      formatUsageEvents(day.totals.usageEvents),
      formatQuotaObservations(day.totals.quotaObservations),
      formatContributingDevices(day.totals.contributingDevices),
      formatAllTokens(allTokens(day.totals)),
    ];
    cells.forEach((value, index) => {
      const td = documentRef.createElement("td");
      if (COMMUNITY_DAILY_NUMERIC_COLUMNS.has(index + 1)) {
        td.className = "numeric";
      }
      // Narrow layouts stack each row into a labelled card; the label is the
      // translated column header carried on the cell itself.
      td.setAttribute(
        "data-label",
        t(COMMUNITY_DAILY_COLUMN_KEYS[index + 1] ?? ""),
      );
      td.textContent = value;
      row.append(td);
    });
    tbody.append(row);
  }
  table.append(caption, thead, tbody);
  wrap.append(table);
  breakdown.append(wrap);
  container.append(breakdown);
  // After the table, not before the chart. It is a footnote about the sample,
  // and the day-detail disclosure above is the one whose open state is carried
  // across refreshes — leading with a second `details` would shadow it.
  container.append(sourceDisclosureDetails(node, t, ["community.daily.recomputeNote"]));
  dailyDisclosureByContainer.set(container, breakdown);

  // Optional and community-wide: absent until the lane publishes, and an
  // absent lane leaves the rest of the day series untouched.
  if (series.cacheRetention !== null) {
    cacheRetentionDisclosureByContainer.set(container, appendCommunityCacheRetention({
      documentRef,
      container,
      retention: series.cacheRetention,
      t,
      wasOpen: retentionWasOpen,
    }));
  }
  return series.state;
}

const COMMUNITY_ALLOWANCE_STATE_KEYS = Object.freeze({
  service_unavailable: "community.allowance.state.serviceUnavailable",
  unsupported_schema: "community.allowance.state.unsupportedSchema",
  none_published: "community.allowance.state.nonePublished",
});

function usdFormatter(maximumFractionDigits = 0) {
  return numberFormatter({
    style: "currency",
    currency: "USD",
    minimumFractionDigits: 0,
    maximumFractionDigits,
  });
}

/**
 * Renders the inline SVG allowance chart: the shaded plausible-range band
 * where days published one, the central line, and per-day dots sized by fit
 * count. Same CSP-strict plain-SVG construction as the daily chart.
 */
/** The source qualifiers, collapsed into one line.
 *
 * These are a privacy disclosure, not decoration: a reader must be able to
 * learn that a "source" is an installation/account track rather than a verified
 * person, and that separate installations may overlap. A guard test asserts
 * both sentences render in every public language, in the allowance section and
 * in the daily series.
 *
 * They were several lines of prose above each figure, which pushed the chart
 * itself below the fold. A closed `details` still renders its text, so the
 * disclosure costs one line until a reader opens it and the contract is
 * unchanged. Built with `node` so it matches the sibling disclosure in the
 * daily view rather than introducing a second construction style. `node` is a
 * per-render closure over the document, so it is passed in rather than
 * reached for. */
function sourceDisclosureDetails(node, t, extraKeys = []) {
  const details = node("details", "snapshot-disclosure-details");
  const summary = node("summary");
  summary.append(node("span", "", t("community.sample.sourcesSummary")));
  details.append(summary);
  details.append(node("p", "snapshot-disclosure", t("community.sample.sourcesDisclosure")));
  for (const key of extraKeys) details.append(node("p", "snapshot-disclosure", t(key)));
  return details;
}

function appendCommunityAllowanceChart({ documentRef, container, model, t, inspection = null }) {
  const { node } = createDomHelpers(documentRef);
  const dollars = usdFormatter();

  const figure = node("div", "community-daily-chart community-allowance-chart");
  const legend = node("div", "community-daily-legend allowance-series-legend");
  const legendButtons = [];
  const legendItems = model.legendSeries?.map(series => [
    `daily-legend-swatch allowance-central ${series.className}`, series.label, series.key, true,
  ]) ?? [
    ["daily-legend-swatch allowance-central", "community.allowance.legendCentral"],
    ["daily-legend-swatch allowance-band", "community.allowance.legendBand"],
    ["daily-legend-swatch allowance-dot", "community.allowance.legendDots"],
  ].map(([className, key]) => [className, t(key)]);
  if (model.view === "models") {
    legendItems.splice(0, legendItems.length, ...model.cardSeries.map(series => [
      `daily-legend-swatch allowance-central ${series.className}`,
      series.label, series.key, series.latest !== null,
    ]));
  }
  for (const [swatchClass, label, seriesKey, hasEstimate] of legendItems) {
    const item = node(seriesKey && hasEstimate ? "button" : "span",
      seriesKey ? `allowance-legend-button${hasEstimate ? "" : " unavailable"}` : "");
    if (seriesKey) {
      if (hasEstimate) {
        item.setAttribute("type", "button");
        item.setAttribute("aria-pressed", "false");
        legendButtons.push({ item, seriesKey });
      } else {
        item.setAttribute("role", "note");
        item.setAttribute("aria-label", `${label}: ${t("community.allowance.noModelEstimate")}`);
      }
    }
    const swatch = node("span", swatchClass);
    swatch.setAttribute("aria-hidden", "true");
    item.append(swatch, node("span", "", label));
    legend.append(item);
  }
  figure.append(legend);

  const svg = svgNode(documentRef, "svg", "", {
    viewBox: `0 0 ${model.width} ${model.height}`,
    role: "img",
    "aria-label": t(model.view === "models" ? "community.allowance.modelChartLabel"
      : model.view === "plans" ? "community.allowance.planChartLabel" : "community.allowance.chartLabel"),
    "aria-description": t(model.view === "models" ? "community.allowance.modelChartDescription"
      : model.view === "plans" ? "community.allowance.planOwnWeekChartDescription" : "community.allowance.chartDescription"),
  });
  svg.setAttribute("data-i18n-skip", "");
  const seriesMarks = [];
  const appendSeriesMark = (mark, seriesKey) => {
    seriesMarks.push({ mark, seriesKey });
    svg.append(mark);
  };

  for (const tick of model.dollarTicks) {
    svg.append(svgNode(documentRef, "line", "chart-grid", {
      x1: model.plot.left,
      x2: model.plot.right,
      y1: tick.y,
      y2: tick.y,
    }));
    const label = svgNode(documentRef, "text", "chart-axis-label", {
      x: model.plot.left - 8,
      y: tick.y + 3,
      "text-anchor": "end",
    });
    label.textContent = dollars.format(tick.value);
    svg.append(label);
  }
  const formatTick = tickLabelFormatter(model.tickLabelStyle);
  for (const tick of model.dayTicks) {
    const label = svgNode(documentRef, "text", "chart-axis-label", {
      x: tick.x,
      y: model.height - 10,
      "text-anchor": "middle",
    });
    label.textContent = formatTick.format(new Date(communityDayStartMs(tick.day)));
    svg.append(label);
  }

  // The band renders under the central line. A single banded day has no area
  // to shade, so it degrades to a vertical range mark at that day.
  for (const band of model.bandSegments) {
    if (band.length >= 2) {
      const forward = band
        .map((point) => `${point.x.toFixed(1)},${point.upperY.toFixed(1)}`);
      const backward = [...band].reverse()
        .map((point) => `${point.x.toFixed(1)},${point.lowerY.toFixed(1)}`);
      appendSeriesMark(svgNode(documentRef, "path", `allowance-band-area ${band[0].seriesClass ?? ""}`.trim(), {
        d: `M${[...forward, ...backward].join(" L")} Z`,
      }), band[0].seriesKey);
    } else {
      appendSeriesMark(svgNode(documentRef, "line", `allowance-band-mark ${band[0].seriesClass ?? ""}`.trim(), {
        x1: band[0].x,
        x2: band[0].x,
        y1: band[0].upperY,
        y2: band[0].lowerY,
      }), band[0].seriesKey);
    }
  }

  for (const segment of model.centralSegments) {
    if (segment.length >= 2) {
      appendSeriesMark(svgNode(documentRef, "polyline", `allowance-central-line ${segment[0].seriesClass ?? ""}`.trim(), {
        points: segment
          .map((point) => `${point.x.toFixed(1)},${point.y.toFixed(1)}`)
          .join(" "),
      }), segment[0].seriesKey);
    }
  }

  const locale = documentRef?.documentElement?.lang ?? "en-US";
  const plural = (key, count) => translatePlural(key, count, {}, locale);
  const pointEvidence = dot => dot.fitCount === null
    ? plural("community.allowance.accountCount", dot.participantCount)
    : `${plural("community.allowance.fitCount", dot.fitCount)} · ${plural("community.allowance.accountCount", dot.participantCount)}`;

  // Data dots. Each keeps a native <title> so the accessibility tree and any
  // no-JS fallback still name the point; the richer visual tooltip below layers
  // on top for pointer and keyboard users.
  for (const dot of model.markerDots ?? model.dots) {
    const circle = svgNode(documentRef, "circle", `allowance-fit-dot ${dot.seriesClass ?? ""}`.trim(), {
      cx: dot.x,
      cy: dot.y,
      r: dot.radius,
    });
    const title = svgNode(documentRef, "title");
    title.textContent = `${dot.seriesLabel ? `${dot.seriesLabel} · ` : ""}${dot.day}: ${dollars.format(dot.centralUsd)} — ${pointEvidence(dot)}`;
    circle.append(title);
    appendSeriesMark(circle, dot.seriesKey);
  }

  // Hover furniture, painted above the dots but under a transparent capture
  // rect: a vertical crosshair and a ring marking the active day. Both start
  // hidden (CSS keys off data-visible) and only move once a pointer or focus
  // event fires — neither happens in the server-side fake DOM.
  const crosshair = svgNode(documentRef, "line", "allowance-crosshair", {
    x1: 0, x2: 0, y1: model.plot.top, y2: model.plot.bottom,
    "data-visible": "false",
  });
  const highlight = svgNode(documentRef, "circle", "allowance-hover-dot", {
    cx: 0, cy: 0, r: 0, "data-visible": "false",
  });
  const capture = svgNode(documentRef, "rect", "allowance-hover-capture", {
    x: model.plot.left,
    y: model.plot.top,
    width: Math.max(0, model.plot.right - model.plot.left),
    height: Math.max(0, model.plot.bottom - model.plot.top),
    fill: "transparent",
    "pointer-events": "all",
  });
  svg.append(crosshair, highlight, capture);

  figure.append(svg);

  // The visual tooltip is an HTML element positioned over the figure and filled
  // on demand. It stays empty at build time so the server-rendered text carries
  // no stray tooltip copy.
  const tooltip = node("div", "allowance-tooltip");
  tooltip.setAttribute("data-visible", "false");
  tooltip.setAttribute("role", "status");
  tooltip.setAttribute("aria-live", "polite");
  figure.append(tooltip);

  if (model.sparse) {
    figure.append(node("p", "annotation", t("community.allowance.sparseNote")));
  }
  container.append(figure);

  // Interactivity is browser-only: the fake DOM the render tests use has no
  // addEventListener/getBoundingClientRect, so guard every runtime API and fall
  // back to the static chart (dots + <title>) when they are absent.
  const interactive = typeof svg.addEventListener === "function"
    && typeof svg.getBoundingClientRect === "function"
    && model.dots.length > 0;
  if (!interactive) return;

  let activeSeriesKey = legendButtons.some(button => button.seriesKey === inspection?.activeSeriesKey)
    ? inspection.activeSeriesKey : null;
  let inspectionDots = activeSeriesKey === null ? model.dots
    : model.dots.filter(dot => dot.seriesKey === activeSeriesKey);
  const restoredIndex = inspectionDots.findIndex(dot => dot.day === inspection?.day
    && dot.seriesKey === inspection?.seriesKey);
  let selected = restoredIndex >= 0 ? restoredIndex : inspectionDots.length - 1;
  let tooltipVisible = false;
  let restoringFocus = false;

  const formatTipDate = dateTimeFormatter({
    timeZone: "UTC", year: "numeric", month: "short", day: "numeric",
  });

  const fillTooltip = (dot) => {
    tooltip.replaceChildren();
    if (dot.seriesLabel) tooltip.append(node("strong", "", dot.seriesLabel));
    tooltip.append(node(
      "div",
      "allowance-tooltip-date",
      formatTipDate.format(new Date(communityDayStartMs(dot.day))),
    ));
    const valueRow = node("div", "allowance-tooltip-value");
    valueRow.append(
      node("strong", "", dollars.format(dot.centralUsd)),
      node(
        "span",
        "allowance-tooltip-caption",
        t("community.allowance.tooltipCentralCaption"),
      ),
    );
    tooltip.append(valueRow);
    if (dot.band80Usd !== null) {
      tooltip.append(node(
        "div",
        "allowance-tooltip-range",
        t("community.allowance.tooltipRange", {
          lower: dollars.format(dot.band80Usd.lowerUsd),
          upper: dollars.format(dot.band80Usd.upperUsd),
        }),
      ));
    }
    tooltip.append(node(
      "div",
      "allowance-tooltip-meta",
      pointEvidence(dot),
    ));
  };

  const positionTooltip = (dot) => {
    const svgRect = svg.getBoundingClientRect();
    const figRect = figure.getBoundingClientRect();
    if (!svgRect || !figRect || svgRect.width === 0 || svgRect.height === 0) {
      return;
    }
    const scaleX = svgRect.width / model.width;
    const scaleY = svgRect.height / model.height;
    const anchorX = (svgRect.left - figRect.left) + dot.x * scaleX;
    const anchorY = (svgRect.top - figRect.top) + dot.y * scaleY;
    // Clamp horizontally so the box never spills past the figure edges.
    const halfWidth = (tooltip.offsetWidth || 0) / 2;
    const clampedX = Math.min(
      Math.max(anchorX, halfWidth + 6),
      Math.max(halfWidth + 6, figRect.width - halfWidth - 6),
    );
    // Flip below the point when there is not enough headroom above it.
    const below = anchorY - (tooltip.offsetHeight || 0) - 16 < 0;
    tooltip.style.left = `${clampedX}px`;
    tooltip.style.top = `${anchorY}px`;
    tooltip.setAttribute("data-placement", below ? "below" : "above");
    // Keep the caret pointing at the dot even after the box is clamped to an
    // edge, but never let it slide off the tooltip's own rounded corners.
    const caretShift = Math.max(
      -(halfWidth - 10),
      Math.min(halfWidth - 10, anchorX - clampedX),
    );
    tooltip.style.setProperty("--caret-left", `calc(50% + ${caretShift}px)`);
  };

  const showDot = (dot) => {
    selected = inspectionDots.indexOf(dot);
    tooltipVisible = true;
    crosshair.setAttribute("x1", dot.x);
    crosshair.setAttribute("x2", dot.x);
    crosshair.setAttribute("data-visible", "true");
    highlight.setAttribute("cx", dot.x);
    highlight.setAttribute("cy", dot.y);
    highlight.setAttribute("r", (dot.radius + 3).toFixed(1));
    highlight.setAttribute("data-visible", "true");
    fillTooltip(dot);
    tooltip.setAttribute("data-visible", "true");
    positionTooltip(dot);
  };

  const hide = () => {
    tooltipVisible = false;
    crosshair.setAttribute("data-visible", "false");
    highlight.setAttribute("data-visible", "false");
    tooltip.setAttribute("data-visible", "false");
  };

  const updateSeriesSelection = () => {
    for (const button of legendButtons) {
      button.item.setAttribute("aria-pressed", String(button.seriesKey === activeSeriesKey));
    }
    for (const { mark, seriesKey: key } of seriesMarks) {
      mark.setAttribute("data-muted", String(activeSeriesKey !== null && key !== activeSeriesKey));
    }
  };
  updateSeriesSelection();
  for (const { item, seriesKey } of legendButtons) {
    item.addEventListener("click", () => {
      activeSeriesKey = activeSeriesKey === seriesKey ? null : seriesKey;
      inspectionDots = activeSeriesKey === null ? model.dots
        : model.dots.filter(dot => dot.seriesKey === activeSeriesKey);
      selected = inspectionDots.length - 1;
      updateSeriesSelection();
      hide();
    });
  }

  const nearestDot = (clientX, clientY) => {
    const rect = svg.getBoundingClientRect();
    if (!rect || rect.width === 0) return inspectionDots[0];
    const viewX = ((clientX - rect.left) / rect.width) * model.width;
    const viewY = ((clientY - rect.top) / rect.height) * model.height;
    let best = inspectionDots[0];
    let bestDistance = Infinity;
    let bestVerticalDistance = Infinity;
    for (const dot of inspectionDots) {
      const distance = Math.abs(dot.x - viewX);
      const vertical = Math.abs(dot.y - viewY);
      if (distance < bestDistance || (distance === bestDistance && vertical < bestVerticalDistance)) {
        bestDistance = distance;
        bestVerticalDistance = vertical;
        best = dot;
      }
    }
    return best;
  };

  capture.addEventListener("pointermove", (event) => showDot(nearestDot(event.clientX, event.clientY)));
  capture.addEventListener("pointerdown", (event) => showDot(nearestDot(event.clientX, event.clientY)));
  // A touch tap fires pointerleave the instant the finger lifts, which would
  // hide the tooltip before it could be read; keep it up for touch (the next
  // tap moves it) and only auto-dismiss for a mouse leaving the plot.
  capture.addEventListener("pointerleave", (event) => {
    if (event.pointerType === "touch") return;
    hide();
  });

  // Keyboard access: the chart is a single focus stop, so arrows walk the days,
  // Home/End jump to the ends, and Escape dismisses. This is driven by keydown
  // (reliably delivered to the focused element) rather than per-dot focus
  // events, which SVG graphics elements dispatch inconsistently across engines.
  // The tooltip is an aria-live region, so each step is announced.
  svg.setAttribute("tabindex", "0");
  svg.addEventListener("keydown", (event) => {
    if (event.key === "Escape") {
      hide();
      return;
    }
    let moved = true;
    if (event.key === "ArrowRight") {
      selected = Math.min(inspectionDots.length - 1, selected + 1);
    } else if (event.key === "ArrowLeft") {
      selected = Math.max(0, selected - 1);
    } else if (event.key === "Home") {
      selected = 0;
    } else if (event.key === "End") {
      selected = inspectionDots.length - 1;
    } else {
      moved = false;
    }
    if (!moved) return;
    event.preventDefault();
    showDot(inspectionDots[selected]);
  });
  // Best effort: some engines do fire focus/blur on the SVG root even when they
  // skip its graphics children. When they do, the chart shows/hides on tab.
  svg.addEventListener("focus", () => { if (!restoringFocus) showDot(inspectionDots[selected]); });
  svg.addEventListener("blur", hide);

  allowanceInspectionByContainer.set(container, () => ({
    view: model.view ?? "aggregate", activeSeriesKey,
    day: inspectionDots[selected]?.day, seriesKey: inspectionDots[selected]?.seriesKey,
    visible: tooltipVisible,
    focusChart: documentRef.activeElement === svg || Boolean(svg.contains?.(documentRef.activeElement)),
    focusedLegendKey: legendButtons.find(button => button.item === documentRef.activeElement)?.seriesKey,
  }));
  // Only reattach focus that the replaced chart owned, without scrolling a
  // reader back from another control. Missing points never reuse old values.
  if (inspection) {
    const focusedLegend = legendButtons.find(button => button.seriesKey === inspection.focusedLegendKey)?.item;
    const focusTarget = inspection.focusChart ? svg
      : focusedLegend ?? (inspection.focusedLegendKey ? svg : null);
    restoringFocus = true;
    focusTarget?.focus?.({ preventScroll: true });
    restoringFocus = false;
    if (inspection.visible && restoredIndex >= 0) showDot(inspectionDots[selected]);
  }
}

/**
 * Renders the community allowance section: the headline dollar estimate, the
 * visible participant-and-fit caveat (never a tooltip), the chart, and the
 * method note. Range selection is a pure re-render over the already fetched
 * year window.
 *
 * Honest states, in order of specificity:
 * - a non-published series shows the fixed allowance state copy;
 * - a published series with no allowance-bearing day anywhere shows
 *   "estimates still accumulating" (the daily activity below proves data is
 *   arriving even while no fit qualifies yet);
 * - estimates that exist but all fall outside the selected range say so
 *   rather than showing an empty chart.
 */
export function renderCommunityAllowanceSection({
  documentRef,
  container,
  sourceContainer = null,
  headingNode = null,
  heroNode = null,
  stateNode = null,
  payload,
  rangeDays = null,
  view = "aggregate",
  cache = null,
}) {
  const { clear, node } = createDomHelpers(documentRef);
  const locale = documentRef?.documentElement?.lang ?? "en-US";
  const series = normalizeCommunityDailySeries(payload, { retained: cache !== null && cache !== undefined });
  const normalization = allowanceNormalization(series, view);
  const presentation = allowancePresentation(normalization);
  const basisKey = key => presentation.copyPrefix !== null
    && presentation.copyKeys.has(key.replace("community.allowance.", ""))
    ? key.replace("community.allowance.", presentation.copyPrefix) : key;
  const t = (key, values = {}) => translate(basisKey(key), values, locale);
  for (const [element, key] of [[headingNode, "community.allowance.heading"], [heroNode, "community.allowance.heroCopy"]]) {
    if (element === null) continue;
    element.textContent = t(key);
    element.setAttribute?.("data-i18n", basisKey(key));
  }
  const plural = (key, count) => translatePlural(key, count, {}, locale);
  const previousInspection = allowanceInspectionByContainer.get(container)?.();
  const inspection = previousInspection?.view === view ? previousInspection : null;
  allowanceInspectionByContainer.delete(container);
  clear(container);
  sourceContainer?.replaceChildren();
  const retained = cachedEvidence(cache);
  const setChip = (labelKey, published) => {
    if (!stateNode) return;
    stateNode.textContent = t(retained === null ? labelKey : "community.cached.chip");
    stateNode.className = published && retained === null
      ? "evidence-chip"
      : "evidence-chip neutral";
  };
  if (retained !== null) container.append(cachedEvidenceNotice(node, t, retained));
  if (series.state !== "published") {
    setChip("community.allowance.unavailable", false);
    container.append(
      node("p", "", t(COMMUNITY_ALLOWANCE_STATE_KEYS[series.state])),
    );
    return series.state;
  }

  if (series.allowanceState === "updating") {
    setChip("community.allowance.updating", false);
    container.append(node(
      "p",
      "",
      t("community.allowance.updatingCopy"),
    ));
    return "allowance_updating";
  }

  if (view !== "aggregate" && !series.breakdowns) {
    setChip("community.allowance.unavailable", false);
    container.append(node("p", "", t("community.allowance.breakdownsUnavailable")));
    return "breakdowns_unavailable";
  }

  // Estimates the server published for a model this page cannot name are left
  // out of the model view. Say so there, so the gap is stated and not silent.
  // Plan and aggregate figures never depended on them.
  const unrecognizedModelNotice = () => view === "models"
    && (series.breakdowns?.unrecognizedModelTuples ?? 0) > 0
    ? [node("p", "snapshot-disclosure", t("community.allowance.unrecognizedModels"))] : [];
  if (view === "aggregate" && !series.breakdowns?.hasCombined
      && series.days.some(day => day.allowance != null && !sameAllowanceBasis(day.allowance, normalization))) {
    container.append(node("p", "snapshot-disclosure", t("community.allowance.basisTransition", {
      basis: presentation.reference,
    })));
  }
  const model = buildCommunityAllowanceChartModel(series, { rangeDays, view });
  if (model === null) {
    const anyEstimate = buildCommunityAllowanceChartModel(series, { view }) !== null;
    setChip("community.allowance.accumulating", false);
    container.append(node(
      "p",
      "",
      t(anyEstimate
        ? "community.allowance.noneInRange"
        : view === "models" ? "community.allowance.modelsAccumulating"
        : "community.allowance.stillAccumulating"),
    ), ...unrecognizedModelNotice());
    return anyEstimate ? "no_estimates_in_range" : "estimates_accumulating";
  }

  setChip("community.allowance.available", true);
  const dollars = usdFormatter();
  const sourceDisclosure = sourceDisclosureDetails(node, t,
    view === "aggregate"
      ? ["community.allowance.smallSampleDisclosure", "community.allowance.methodNote"]
      : ["community.allowance.smallSampleDisclosure"]);
  (sourceContainer ?? container).append(sourceDisclosure);
  if (view !== "aggregate") {
    container.append(node("p", "allowance-summary-caption", t(view === "plans"
      ? "community.allowance.planOwnWeekCaption" : "community.allowance.cardsCaption")));
    const cards = node("div", "allowance-summary-cards");
    for (const seriesCard of model.cardSeries) {
      const latest = seriesCard.latest;
      const card = node("article", `allowance-summary-card ${seriesCard.className}`.trim());
      const heading = node("div", "allowance-summary-heading");
      heading.append(node("h3", "", seriesCard.label));
      const icon = modelThemeIcon(documentRef, seriesCard.theme);
      if (icon) heading.append(icon);
      // A plan cohort leads with ITS OWN week at API prices, because that is
      // the number a reader on that plan is asking about. The declared
      // reference equivalent stays underneath as the comparable figure.
      const planUsd = view === "plans" && latest !== null
        ? planWeeklyApiEquivalentUsd(latest.centralUsd, latest.seriesKey, normalization) : null;
      card.append(heading,
        node("strong", "allowance-summary-value",
          latest === null ? "—" : dollars.format(planUsd === null ? latest.centralUsd : planUsd)));
      if (planUsd !== null) {
        card.append(node("p", "allowance-plan-value",
          t("community.allowance.referenceEquivalent", { value: dollars.format(latest.centralUsd) })));
      }
      card.append(node("p", "allowance-headline-caveat", latest === null
        ? t("community.allowance.noModelEstimate")
        : plural("community.allowance.shortAccountCount", latest.participantCount)));
      cards.append(card);
    }
    container.append(cards);
    if (view === "plans") {
      // Small multiples. Plans whose own weeks span a wide range
      // cannot share a linear axis — the smallest is pinned to the baseline and
      // its band becomes a sliver. One panel per plan gives each its own value
      // axis and full vertical resolution, and it removes the need to explain a
      // scaling factor, because nothing is scaled any more. Cross-plan
      // comparison becomes deliberate rather than automatic, which is the
      // honest trade now that the cards lead with each plan's own week.
      const panels = node("div", "allowance-small-multiples");
      for (const seriesCard of model.cardSeries) {
        const latest = seriesCard.latest;
        const panelModel = latest === null ? null : buildCommunityAllowanceChartModel(series,
          { rangeDays, view, seriesKeys: [latest.seriesKey] });
        if (panelModel === null && latest !== null) continue;
        const panel = node("div", `allowance-panel${panelModel === null ? " allowance-panel-empty" : ""} ${seriesCard.className}`.trim());
        panel.append(node("h4", "allowance-panel-title", seriesCard.label));
        if (panelModel === null) {
          // A pinned plan with no estimate is named, never drawn at zero.
          panel.append(node("p", "allowance-panel-empty-note", t("community.allowance.noModelEstimate")));
        } else {
          appendCommunityAllowanceChart({ documentRef, container: panel, model: panelModel, t, inspection });
        }
        panels.append(panel);
      }
      container.append(panels);
    } else {
      appendCommunityAllowanceChart({ documentRef, container, model, t, inspection });
    }
    container.append(node("p", "snapshot-disclosure", t(view === "models"
      ? "community.allowance.modelMethod" : "community.allowance.planMethod")),
    ...(view === "plans" && presentation.planNoteKey
      ? [node("p", "snapshot-disclosure", t(presentation.planNoteKey))] : []),
    ...unrecognizedModelNotice());
    return "published";
  }
  const headline = node("div", "allowance-headline");
  const value = node("p", "allowance-headline-value");
  value.append(
    node("strong", "", dollars.format(model.latest.centralUsd)),
    node("span", "", t("community.allowance.perWindow")),
  );
  headline.append(value);
  if (model.latest.band80Usd !== null) {
    headline.append(node(
      "p",
      "allowance-headline-band",
      t("community.allowance.bandSentence", {
        lower: dollars.format(model.latest.band80Usd.lowerUsd),
        upper: dollars.format(model.latest.band80Usd.upperUsd),
      }),
    ));
  }
  // The participant count is a visible claim beside the number, never a
  // tooltip: "from 1 contribution source" is part of the estimate.
  headline.append(node(
    "p",
    "allowance-headline-caveat",
    t("community.allowance.caveatSentence", {
      latest: t("community.allowance.latestLabel", {
        day: formatUtcCalendarDay(model.latest.day),
      }),
      accounts: plural(
        "community.allowance.accountCount",
        model.latest.participantCount,
      ),
      fits: plural("community.allowance.fitCount", model.latest.fitCount),
    }),
  ));
  container.append(headline);

  appendCommunityAllowanceChart({ documentRef, container, model, t, inspection });

  return "published";
}
