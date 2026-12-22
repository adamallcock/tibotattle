import {
  FAST_MODE_QUOTA_MULTIPLIERS,
  fastModeModelFamilyKey,
} from "@app-usagemonitor/accounting";
import {
  KNOWN_SPEEDS,
  safeSpeed,
  usageProjection,
} from "./local-companion-usage-model.js";
import {
  openLocalUnifiedIndex,
  unifiedModelEvidenceColumns,
} from "./local-unified-index.js";
import { createAccountingPricer } from "./replay-safe-accounting-cache.js";

// Windowed per-model / per-speed repricing over the unified local index.
//
// This is the same accounting path the "All indexed local history" projection
// uses — every event is repriced through `usageProjection`, which prices at the
// public API-equivalent Standard rate effective on the event's own day — but
// scoped to an explicit [from, to] millisecond window and grouped by model and
// by observed speed. It exists so a detected Trends divergence period can be
// explained with its OWN cost mix (which model, which speed, how much is
// unpriced) instead of the whole-selected-range context that was all the
// timeline payload could carry.
//
// It is content-free by construction: it reads only typed token counts and the
// already-privacy-minimized model/tier names, and returns only aggregate
// dollars, token totals and event counts. No prompt, reply, path or identifier
// is read or returned.

export const LOCAL_WINDOW_BREAKDOWN_SCHEMA_VERSION = "local-window-breakdown-v0.1";

// The window bound exists to reject a non-finite or inverted range, never to
// shrink an honest span: it is deliberately over a year so it can never become
// a convenience-sized cap. The index holds far less than this in practice, so
// any real divergence period fits with room to spare.
export const MAX_WINDOW_BREAKDOWN_SPAN_MS = 400 * 24 * 60 * 60 * 1_000;

function roundUsd(value) {
  return Number((Number.isFinite(value) ? value : 0).toFixed(6));
}

function speedBucket(codexSpeedMode) {
  const speed = safeSpeed(codexSpeedMode);
  return KNOWN_SPEEDS.has(speed) ? speed : "unknown";
}

function recordFromRow(row) {
  return {
    observedAt: new Date(Number(row.observed_at_ms)).toISOString(),
    // Recognition and pricing read the KC-3 model evidence; a row from an
    // index without it (or a caller's row shape) evidences its stored id.
    model: row.model_evidence ?? row.model_id,
    totalInputContextTokens: nullableTokenCount(row.total_input_context),
    components: {
      input_uncached_tokens: nullableTokenCount(row.tokens_in_uncached),
      input_cache_read_tokens: nullableTokenCount(row.tokens_in_cache_read),
      input_cache_write_tokens: nullableTokenCount(row.tokens_in_cache_write),
      output_text_tokens: nullableTokenCount(row.tokens_out_text),
      output_reasoning_tokens: nullableTokenCount(row.tokens_out_reasoning),
      output_combined_tokens: nullableTokenCount(row.tokens_out_combined),
    },
    tierSemantics: {
      codexSpeedMode: row.codex_speed_mode,
      apiServiceTier: row.api_service_tier,
    },
    surfaceClassification: { threadSource: row.thread_source },
    // Rollout logs carry no account identity; the projection treats that as
    // unattributed, which is exactly what a repricing figure needs.
    accountScope: { status: "unavailable" },
  };
}

function nullableTokenCount(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

/**
 * Reprice an iterable of unified-index usage rows and group the priced result
 * by model and by observed speed. Pure over its input: the same rows always
 * produce the same breakdown. Separate-allowance usage is excluded from the
 * primary-pool breakdown exactly as it is in the main projection, retaining
 * its API price in the existing separate-allowance carrier.
 *
 * @param {Iterable} rows  Rows shaped like the unified-index usage SELECT
 *   (`observed_at_ms`, `model_id`, the optional `model_evidence`,
 *   `codex_speed_mode`, `api_service_tier`, and the six `tokens_*` columns).
 * @param {Object} [options]
 * @param {Function|null} [options.pricer]  A memoized accounting pricer (it
 *   carries the catalog the rows are recognised under); when null the full
 *   compiled pricer is used per event.
 */
export function summarizeWindowBreakdownRows(rows, { pricer = null } = {}) {
  const byModel = new Map();
  const bySpeed = new Map();
  let events = 0;
  let mainEvents = 0;
  let unpricedEvents = 0;
  let partiallyPricedEvents = 0;
  let costUsd = 0;
  let tokens = 0;
  let fastCostUsd = 0;
  let fastEvents = 0;
  let ultrafastEvents = 0;
  let ultrafastCostUsd = 0;
  let separateAllowanceEvents = 0;
  let separateAllowanceCostUsd = 0;

  for (const row of rows) {
    const record = recordFromRow(row);
    const projection = usageProjection(record, "unknown", pricer);
    if (projection === null) continue;
    events += 1;
    if (projection.isSeparateAllowance) {
      separateAllowanceEvents += 1;
      separateAllowanceCostUsd += projection.apiPriceEquivalentUsd;
      continue;
    }
    mainEvents += 1;
    const cost = projection.apiPriceEquivalentUsd;
    const unpriced = projection.pricingCoverageStatus === "unpriced";
    const partial = projection.pricingCoverageStatus === "partially_priced";
    const speed = speedBucket(record.tierSemantics.codexSpeedMode);
    costUsd += cost;
    tokens += projection.totalTokens;
    if (unpriced) unpricedEvents += 1;
    if (partial) partiallyPricedEvents += 1;
    if (speed === "fast") {
      fastCostUsd += cost;
      fastEvents += 1;
    }

    if (speed === "ultrafast") { ultrafastCostUsd += cost; ultrafastEvents += 1; }
    const model = projection.model;
    const fastModeFamily = fastModeModelFamilyKey(model, {
      eventTime: record.observedAt,
      standardPriceCardIds: projection.priceCardIds,
    });
    const modelRow = byModel.get(model) ?? {
      model,
      costUsd: 0,
      tokens: 0,
      events: 0,
      unpricedEvents: 0,
      partiallyPricedEvents: 0,
      fastModeFamily,
      fastModeMultiplier: FAST_MODE_QUOTA_MULTIPLIERS[fastModeFamily] ?? null,
    };
    // A model aggregate cannot claim one published card basis if any of its
    // events lacked a matching Priority context or date.
    if (modelRow.fastModeFamily !== fastModeFamily) {
      modelRow.fastModeFamily = "unsupported";
      modelRow.fastModeMultiplier = null;
    }
    modelRow.costUsd += cost;
    modelRow.tokens += projection.totalTokens;
    modelRow.events += 1;
    if (unpriced) modelRow.unpricedEvents += 1;
    if (partial) modelRow.partiallyPricedEvents += 1;
    byModel.set(model, modelRow);

    const speedRow = bySpeed.get(speed) ?? {
      speed,
      costUsd: 0,
      tokens: 0,
      events: 0,
      unpricedEvents: 0,
      partiallyPricedEvents: 0,
    };
    speedRow.costUsd += cost;
    speedRow.tokens += projection.totalTokens;
    speedRow.events += 1;
    if (unpriced) speedRow.unpricedEvents += 1;
    if (partial) speedRow.partiallyPricedEvents += 1;
    bySpeed.set(speed, speedRow);
  }

  const finalizeUsage = (rowValue) => ({
    costUsd: roundUsd(rowValue.costUsd),
    tokens: rowValue.tokens,
    events: rowValue.events,
    unpricedEvents: rowValue.unpricedEvents,
    partiallyPricedEvents: rowValue.partiallyPricedEvents,
    unpricedShare: rowValue.events > 0
      ? Number((rowValue.unpricedEvents / rowValue.events).toFixed(6))
      : 0,
  });
  const finalizeModel = (rowValue) => ({
    model: rowValue.model,
    ...finalizeUsage(rowValue),
    fastModeFamily: rowValue.fastModeFamily,
    fastModeMultiplier: rowValue.fastModeMultiplier,
  });
  const finalizeSpeed = (rowValue) => ({
    speed: rowValue.speed,
    ...finalizeUsage(rowValue),
  });

  return {
    events: mainEvents,
    unpricedEvents,
    partiallyPricedEvents,
    unpricedShare: mainEvents > 0
      ? Number((unpricedEvents / mainEvents).toFixed(6))
      : 0,
    costUsd: roundUsd(costUsd),
    tokens,
    fastCostUsd: roundUsd(fastCostUsd),
    fastEvents,
    ultrafastEvents,
    ultrafastCostUsd: roundUsd(ultrafastCostUsd),
    byModel: [...byModel.values()]
      .map(finalizeModel)
      .sort((left, right) => right.costUsd - left.costUsd
        || left.model.localeCompare(right.model)),
    bySpeed: Object.fromEntries(
      [...bySpeed.values()]
        .map(finalizeSpeed)
        .sort((left, right) => right.costUsd - left.costUsd)
        .map((rowValue) => [rowValue.speed, rowValue]),
    ),
    spark: {
      events: separateAllowanceEvents,
      costUsd: roundUsd(separateAllowanceCostUsd),
    },
  };
}

function invalidRange(fromMs, toMs) {
  if (!Number.isSafeInteger(fromMs) || !Number.isSafeInteger(toMs)) return true;
  if (toMs <= fromMs) return true;
  if (toMs - fromMs > MAX_WINDOW_BREAKDOWN_SPAN_MS) return true;
  return false;
}

const usageWindowSelect = (evidence) => `
  SELECT u.observed_at_ms AS observed_at_ms,
         m.model_id AS model_id,
         ${evidence.select},
         t.codex_speed_mode AS codex_speed_mode,
         t.api_service_tier AS api_service_tier,
         s.thread_source AS thread_source,
         u.total_input_context AS total_input_context,
         u.tokens_in_uncached AS tokens_in_uncached,
         u.tokens_in_cache_read AS tokens_in_cache_read,
         u.tokens_in_cache_write AS tokens_in_cache_write,
         u.tokens_out_text AS tokens_out_text,
         u.tokens_out_reasoning AS tokens_out_reasoning,
         u.tokens_out_combined AS tokens_out_combined
  FROM usage_event u
  JOIN model m ON m.id = u.model_id
  JOIN tier_semantics t ON t.id = u.tier_id
  JOIN surface_class s ON s.id = u.surface_id
  ${evidence.join}
  WHERE u.observed_at_ms >= ? AND u.observed_at_ms <= ?`;

/**
 * Read and reprice the usage events in [fromMs, toMs] from the unified local
 * index, grouped by model and by observed speed. Strictly read-only; a missing
 * or unreadable index degrades to a typed unavailable status rather than
 * throwing, exactly like the whole-history projection.
 */
export async function readLocalUnifiedWindowBreakdown({
  indexFile,
  fromMs,
  toMs,
  pricer = createAccountingPricer(),
} = {}) {
  if (typeof indexFile !== "string" || indexFile.length < 1) {
    throw new TypeError("indexFile must be a non-empty string");
  }
  if (invalidRange(fromMs, toMs)) {
    const error = new TypeError("window range is invalid");
    error.code = "window_range_invalid";
    throw error;
  }
  let database;
  try {
    database = openLocalUnifiedIndex(indexFile, { readOnly: true });
  } catch (error) {
    return {
      status: "unavailable",
      errorCode: error?.code ?? "local_unified_index_unavailable",
      schemaVersion: LOCAL_WINDOW_BREAKDOWN_SCHEMA_VERSION,
      from: fromMs,
      to: toMs,
    };
  }
  try {
    const statement = database.prepare(
      usageWindowSelect(unifiedModelEvidenceColumns(database)),
    );
    const summary = summarizeWindowBreakdownRows(
      statement.iterate(fromMs, toMs),
      { pricer },
    );
    return {
      status: "available",
      errorCode: null,
      schemaVersion: LOCAL_WINDOW_BREAKDOWN_SCHEMA_VERSION,
      from: fromMs,
      to: toMs,
      ...summary,
    };
  } catch (error) {
    return {
      status: "unavailable",
      errorCode: error?.code?.startsWith?.("local_unified_index_")
        ? error.code
        : "local_unified_index_unavailable",
      schemaVersion: LOCAL_WINDOW_BREAKDOWN_SCHEMA_VERSION,
      from: fromMs,
      to: toMs,
    };
  } finally {
    database.close();
  }
}
