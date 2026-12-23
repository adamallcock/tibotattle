/**
 * analytics_v2 store: the one write path of the analytics-refresh Job (A-3).
 *
 * writeRunOutputs persists one computeAnalyticsV2 result (contract.ts
 * AnalyticsV2RunOutputs) in ONE transaction on a dedicated client:
 *
 *  1. it re-takes the refresh advisory lock at transaction scope (re-entrant
 *     for the Job's session that already holds it; any other session is
 *     refused) and re-reads the journal cursor FOR UPDATE, refusing a cursor
 *     that moved since the Job's read snapshot;
 *  1a. it proves the run writes under this process's price identity
 *     (S-PRICE, store-price.ts assertAnalyticsV2WriteIdentity): the identity
 *     tables exist, the catalog write guard still resolves the pin to the
 *     version the process bound (catalogGuard; its SHARE locks on the catalog
 *     tables are held to commit, so a pin or load waits for this write), and
 *     the cards it prices with are the kernel's compiled ones (version 1) or
 *     the stored manifest's (version >= 2). The transaction is a plain BEGIN,
 *     READ COMMITTED: the guard refuses any other isolation;
 *  1b. it registers the identity's price cards and records the identity
 *     transitions from every other stored identity whose runs no transition
 *     covers yet, with the runs they proved and their stale owner-days
 *     (K-PERCARD and S-PRICE, store-price.ts);
 *  2. it replaces the owner-scoped families (owner_day with its price rows, cache_bands,
 *     owner_fits, owner_model_dates) of the owners this run computed (source
 *     'effective'), and only inside the run's horizon: owner_day rows from
 *     horizon.ownerDayFromDay and cache_bands rows from
 *     horizon.cacheBandsFromDay. Rows of owners the run did not compute
 *     (opted out, disconnected, expired, unlinked or not ported) and rows
 *     older than the horizon are retained, never retired: a roster change
 *     stops future contributions only, and a display window is not a
 *     retention policy. The manual offline erasure runbook is the only path
 *     that deletes an owner's rows;
 *  3. it publishes each daily candidate whose content digest differs from the
 *     stored head: revision = max(previous, the day's revision floor,
 *     revisionSeed) + 1 (store-publication.ts nextPublishedRevision; REV-SEED)
 *     and releasedAt = nowMs. An unchanged digest keeps the row untouched, and a
 *     blocked day is never written, so it keeps its prior row (or stays
 *     absent). A recorded-set day whose candidate differs from its head only
 *     in the two spend identity stamps also keeps it (S-DELTA D-Δ9), counted
 *     in the publication summary as stampOnlyKept. Each published day records its saved owner set and member
 *     contributions at that revision (store-owner-sets.ts, E-OWNERSET), after
 *     checking that the set the fold used is still the stored one; an
 *     unchanged head whose set was never recorded is adopted at its own
 *     revision;
 *  4. it upserts the preview; when the run carries performance outputs that
 *     the fold did not withhold, it publishes the changed community model
 *     performance heads (store-publication.ts
 *     writeAnalyticsV2PublishedPerformance: a deferred all-empty first
 *     publication, then digest-guarded revisions); it advances the journal
 *     cursor (never backwards), and inserts the run row with the refusal
 *     list, the publication summary (plus a content-free performance block
 *     {published, unchanged, withheld, deferredEmpty} only when the run
 *     carried performance outputs), the kernel stamp and the digest of the
 *     community aggregate exclusions the run applied (N-EXCL). A withheld
 *     performance publication leaves every performance head untouched; a run
 *     without performance outputs writes nothing of it, so stub pipelines and
 *     goldens are unchanged. The performance candidates are charged to the
 *     run's output account here, once (the fold runs without one), and the
 *     run row's timings.account records accountBytes with them included.
 *
 * Any failure rolls the whole transaction back: no analytics_v2 row changes.
 *
 * Determinism (the zero-diff parity gate): a published payload is the
 * candidate payload with its three revision-bound fields (aggregateId,
 * revision, releasedAt) replaced by the values this store assigns, and
 * payload_sha256 digests the payload WITHOUT those fields. Given the same
 * prior state, revision floor, nowMs and revisionSeed, the stored rows are
 * byte-identical.
 * The candidate's payloadSha256 must equal analyticsV2DailyContentSha256 of
 * its payload; a disagreement is refused rather than silently re-derived.
 *
 * Errors carry closed codes, a field path at most and a SQLSTATE; never a
 * driver message, SQL text, bind value or kernel value.
 *
 * Layout (K-SPLIT): this module is the transaction and the public facade;
 * store-run.ts holds the output validation, the lock and cursor, the run row
 * and the prior-state read; store-derived.ts the owner-scoped families;
 * store-publication.ts the published heads and the preview;
 * store-owner-sets.ts the saved owner sets and contributions.
 */

import type { PostgresClient } from "../postgres-client";
import { ANALYTICS_V2_SHA256_PATTERN, type AnalyticsV2RunOutputs } from "./contract";
import type { AnalyticsV2PerformancePublicationSummary } from "./performance-publication-contract";
import { analyticsV2CompatibilitySha256 } from "./kernel";
import { writeAnalyticsV2DerivedFamilies } from "./store-derived";
import { AnalyticsV2PriceError, analyticsV2KernelPriceCards } from "./price-attribution";
import { AnalyticsV2TransitionError } from "./price-transition";
import {
  AnalyticsV2PricingClassError,
  assertAnalyticsV2WriteIdentity,
  proveAnalyticsV2PriceTransitions,
  recordAnalyticsV2PriceTransitions,
  registerAnalyticsV2PriceIdentity,
  writeAnalyticsV2OwnerDayPrices,
} from "./store-price";
import { writeAnalyticsV2OwnerSets } from "./store-owner-sets";
import { readAnalyticsV2CatalogReplayMemberChanges } from "./catalog-replay-members";
import { writeAnalyticsV2Preview, writeAnalyticsV2PublishedDaily, writeAnalyticsV2PublishedPerformance } from "./store-publication";
import { readAnalyticsV2CatalogRecomputeDays, readPendingCatalogAttempts,
  recordAnalyticsV2CatalogRecompute, type AnalyticsV2CatalogReplayEquivalence } from "./catalog-recompute-store";
import { readAnalyticsV2CatalogReplayProof } from "./catalog-replay-source";
import { lockCatalogShadowSources } from "./catalog-shadow-state";
export { readAnalyticsV2CatalogReplaySource } from "./catalog-replay-source";
import { analyticsV2RepriceTarget, readAnalyticsV2RepriceMetadata } from "./reprice-read";
import { ANALYTICS_V2_REPRICE_LIMITS } from "./reprice";
export { ANALYTICS_V2_CATALOG_RECOMPUTE_LIMIT, readAnalyticsV2CatalogRecomputeDays,
  readAnalyticsV2CatalogPublicDisclosures } from "./catalog-recompute-store";
export type { AnalyticsV2CatalogRecomputeDays, AnalyticsV2CatalogPublicDisclosure } from "./catalog-recompute-store";
// REV-SEED: the one published-revision computation, for every publishing path.
export { nextPublishedRevision } from "./store-publication";
import {
  AnalyticsV2StoreError,
  ANALYTICS_V2_OUTPUT_LIMITS,
  UUID,
  DECIMAL,
  advanceAnalyticsV2Cursor,
  isAnalyticsV2Day,
  fail,
  insertAnalyticsV2RunRow,
  lockAnalyticsV2Run,
  registerAnalyticsV2RunKernel,
  validCatalogGuard,
  validRunStamp,
  prepareOutputs,
  quoteSchema,
  sortedDays,
  sqlStateOf,
  validHorizon,
  validTimings,
  WRITE_LOCK_TIMEOUT_MILLISECONDS,
  WRITE_STATEMENT_TIMEOUT_MILLISECONDS,
  type AnalyticsV2RunPublicationSummary,
  type AnalyticsV2WriteReceipt,
  type WriteAnalyticsV2RunOptions,
} from "./store-run";

// The store's public surface (K-SPLIT): one import path for the Job, the
// route and the specs, whichever module now holds a name.
// The kernel stamp (K-STAMP): the Job resolves its bundle's kernel here.
export {
  ANALYTICS_V2_MANIFEST_BASELINE_VERSION,
  ANALYTICS_V2_METHOD_VERSION,
  analyticsV2BaselineRunStamp,
  analyticsV2RunStamp,
  analyticsV2BundledKernelIdentity,
  analyticsV2BundledPricer,
  analyticsV2PricingClass,
  analyticsV2KernelRegistry,
  resolveAnalyticsV2Kernel,
} from "./kernel";
export type { AnalyticsV2KernelEntry, AnalyticsV2KernelIdentity, AnalyticsV2RunStamp, AnalyticsV2Pricer, AnalyticsV2PricingClass } from "./kernel";
// K-PERCARD and S-PRICE: the transition proof the Job runs in its read
// snapshot (scope "all" for the shadow), the identity schema check, and the
// derived-regime dirtiness an incremental planner reads.
export { ANALYTICS_V2_PRICING_CLASS_TABLES, ANALYTICS_V2_PRICING_CLASS_COLUMNS,
  ANALYTICS_V2_PRICING_CLASS_PRIMARY_KEYS, AnalyticsV2PricingClassError, analyticsV2PricingClassSampled,
  assertAnalyticsV2PriceIdentitySchema, proveAnalyticsV2PriceTransitions,
  readAnalyticsV2PriceDirtyOwnerDays, readAnalyticsV2UncoveredPriceIdentities } from "./store-price";
export type { AnalyticsV2UncoveredPriceIdentity } from "./store-price";
export type { AnalyticsV2CatalogGuard, AnalyticsV2PriceTransitions, AnalyticsV2PriceWriteSummary } from "./store-run";
// S-PRICE: the price identity this process writes under; S-DELTA: the model catalog it names.
export { analyticsV2CompiledCatalogIdentity, analyticsV2ProcessCatalogIdentity,
  analyticsV2ProcessPriceRegistry } from "./price-identity";
// E-OWNERSET: the contribution digests (the published revision is nextPublishedRevision above).
export { analyticsV2ContributionDigests } from "./owner-sets";
export { ANALYTICS_V2_REPRICE_AUDIT_TABLES,ANALYTICS_V2_REPRICE_AUDIT_COLUMNS,
  ANALYTICS_V2_REPRICE_AUDIT_PRIMARY_KEYS } from "./reprice";
export {
  ANALYTICS_V2_CACHE_BANDS,
  ANALYTICS_V2_DAILY_REVISION_FIELDS,
  ANALYTICS_V2_MAX_DAILY_PAYLOAD_BYTES,
  ANALYTICS_V2_MAX_REVISION_SEED,
  ANALYTICS_V2_OUTPUT_LIMITS,
  ANALYTICS_V2_REVISION_FLOOR_COLUMNS,
  ANALYTICS_V2_REVISION_FLOOR_PRIMARY_KEYS,
  ANALYTICS_V2_REVISION_FLOOR_TABLES,
  ANALYTICS_V2_WRITE_IDENTITY_CODES,
  AnalyticsV2StoreError,
  analyticsV2DailyContentSha256,
  analyticsV2UtcDay,
  assertAnalyticsV2RunOutputs,
  isAnalyticsV2Day,
  readAnalyticsV2RefreshState,
  stampAnalyticsV2DailyPayload,
} from "./store-run";
export {
  ANALYTICS_V2_MAX_PERFORMANCE_PAYLOAD_BYTES,
  ANALYTICS_V2_PERFORMANCE_COLUMNS,
  ANALYTICS_V2_PERFORMANCE_PERIODS,
  ANALYTICS_V2_PERFORMANCE_PRIMARY_KEYS,
  ANALYTICS_V2_PERFORMANCE_REVISION_FIELDS,
  ANALYTICS_V2_PERFORMANCE_SLOTS,
  ANALYTICS_V2_PERFORMANCE_SPEED_MODES,
  ANALYTICS_V2_PERFORMANCE_STORE_ERROR_CODES,
  ANALYTICS_V2_PERFORMANCE_TABLES,
  ANALYTICS_V2_PERFORMANCE_WITHHELD_CODES,
  analyticsV2PerformanceContentSha256,
} from "./performance-publication-contract";
export type {
  AnalyticsV2PerformanceCandidate,
  AnalyticsV2PerformanceOutputs,
  AnalyticsV2PerformancePublicationSummary,
  AnalyticsV2PerformanceSummary,
  AnalyticsV2PerformanceWithheld,
} from "./performance-publication-contract";
export type {
  AnalyticsV2RefreshState,
  AnalyticsV2RunPublicationSummary,
  AnalyticsV2RevisionFloorSummary,
  AnalyticsV2RunHorizon,
  AnalyticsV2StoreErrorCode,
  AnalyticsV2WriteReceipt,
  WriteAnalyticsV2RunOptions,
} from "./store-run";

/**
 * Persist one run's outputs atomically (see the module comment). Throws an
 * AnalyticsV2StoreError and leaves every analytics_v2 table unchanged on any
 * failure.
 */
export async function writeRunOutputs(
  client: PostgresClient,
  outputs: AnalyticsV2RunOutputs,
  options: WriteAnalyticsV2RunOptions,
): Promise<AnalyticsV2WriteReceipt> {
  if (client === null || typeof client !== "object" || typeof client.query !== "function"
      || options === null || typeof options !== "object") {
    fail("ANALYTICS_V2_RUN_INVALID");
  }
  const schema = quoteSchema(options.schema);
  if (typeof options.runId !== "string" || !UUID.test(options.runId)) fail("ANALYTICS_V2_RUN_INVALID", "runId");
  if (typeof options.startedAtMs !== "number" || !Number.isSafeInteger(options.startedAtMs)
      || options.startedAtMs < 0) {
    fail("ANALYTICS_V2_RUN_INVALID", "startedAtMs");
  }
  if (options.expectedCursor !== null
      && (typeof options.expectedCursor !== "string" || !DECIMAL.test(options.expectedCursor))) {
    fail("ANALYTICS_V2_RUN_INVALID", "expectedCursor");
  }
  if (typeof options.exclusionsSha256 !== "string" || !ANALYTICS_V2_SHA256_PATTERN.test(options.exclusionsSha256)) {
    fail("ANALYTICS_V2_RUN_INVALID", "exclusionsSha256");
  }
  const callerTimings = options.timings === undefined ? {} : validTimings(options.timings, "options.timings");
  const horizon = validHorizon(options.horizon);
  const stamp = validRunStamp(options.stamp);
  const catalogGuard = validCatalogGuard(options.catalogGuard, stamp);
  const wallClock = options.wallClock ?? Date.now;
  const prepared = await prepareOutputs(outputs, horizon);
  const priceCards = await analyticsV2KernelPriceCards();
  // The run's compatibility class; unknown (null) for a run without a resource record.
  const compatibilitySha256 = prepared.resources === null ? null
    : await analyticsV2CompatibilitySha256(stamp.kernel, prepared.resources.configuration);
  const writeStartedMs = wallClock();
  const runId = options.runId;
  const ownerDigests = prepared.ownerDigests;
  const releasedAt = new Date(prepared.nowMs).toISOString();

  let transactionStarted = false;
  try {
    await client.query("BEGIN");
    transactionStarted = true;
    await client.query(`SET LOCAL statement_timeout='${WRITE_STATEMENT_TIMEOUT_MILLISECONDS}ms'`);
    await client.query(`SET LOCAL lock_timeout='${WRITE_LOCK_TIMEOUT_MILLISECONDS}ms'`);

    const storedCursor = await lockAnalyticsV2Run(client, schema, options.expectedCursor, prepared.lastSequence);
    await registerAnalyticsV2RunKernel(client, schema, stamp, releasedAt);
    // S-PRICE: the write identity (catalog guard included, at the run's clock),
    // the identity's cards, then the transitions from every other stored
    // identity (over their rows, before the derived rows are replaced).
    const identity = await assertAnalyticsV2WriteIdentity(client, schema, { stamp, guard: catalogGuard,
      nowMs: prepared.nowMs });
    const budgetBlockedDay = options.catalogReplayBudgetBlockedDay;
    if (budgetBlockedDay !== undefined) {
      const request = options.catalogRecomputeDays;
      if (!isAnalyticsV2Day(budgetBlockedDay) || budgetBlockedDay < "2000-01-01"
          || request === undefined || !Array.isArray(request.days) || request.days.length !== 0
          || Object.keys(request).sort().join(",") !== "days,eventNo"
          || options.catalogReplaySourceSha256 !== undefined) {
        fail("ANALYTICS_V2_RUN_INVALID", "catalogReplayBudgetBlockedDay");
      }
      // The identity guard holds the catalog pin locks through commit.
      // A deferred day must still be the first pending day in the fair queue.
      const first = await readAnalyticsV2CatalogRecomputeDays(client, { schema: options.schema, eventNo: request.eventNo, limit: 1 });
      if (first[0] !== budgetBlockedDay) fail("ANALYTICS_V2_CATALOG_PIN_MOVED");
    }
    let replayEvidenceOwners: ReadonlyMap<string, readonly string[]> = new Map();
    if (options.catalogRecomputeDays !== undefined && options.catalogRecomputeDays.days.length > 0) {
      if (typeof options.catalogReplaySourceSha256 !== "string"
        || !/^[0-9a-f]{64}$/u.test(options.catalogReplaySourceSha256)) {
        fail("ANALYTICS_V2_RUN_INVALID", "catalogReplaySource");
      }
      // Pin operations take the same advisory lock, then catalog locks,
      // retained-source locks and publication locks in that order.
      await lockCatalogShadowSources(client, options.schema);
      const current = await readAnalyticsV2CatalogReplayProof(client, {
        schema: options.schema, nowMs: prepared.nowMs, days: options.catalogRecomputeDays.days,
      });
      if (current.digest !== options.catalogReplaySourceSha256) fail("ANALYTICS_V2_CATALOG_REPLAY_SOURCE_CHANGED");
      replayEvidenceOwners = current.evidenceOwners;
    }
    const identityPrices = await registerAnalyticsV2PriceIdentity(client, schema, { stamp, identity,
      registeredAt: releasedAt });
    const transitions = await recordAnalyticsV2PriceTransitions(client, schema,
      options.priceTransitions ?? await proveAnalyticsV2PriceTransitions(client, { schema, stamp, cards: priceCards }),
      identity, identityPrices.cardsSha256, runId, releasedAt);
    // Compare before mutable owner-day inputs are replaced. A public aggregate
    // can stay identical while individual owners' contributions or inputs change.
    const replayMembers = options.catalogRecomputeDays === undefined || options.catalogRecomputeDays.days.length === 0
      ? { blockedDays: new Set<string>(), changedOwners: new Map<string, ReadonlySet<string>>() }
      : await readAnalyticsV2CatalogReplayMemberChanges(client, { schema: options.schema, days: options.catalogRecomputeDays.days,
        candidates: prepared.dailyCandidates, prices: outputs.ownerDayPrices, evidenceOwners: replayEvidenceOwners });
    const heldDays = options.catalogRecomputeDays === undefined ? new Set<string>()
      : await readPendingCatalogAttempts(client, options.schema, options.catalogRecomputeDays);
    if (budgetBlockedDay !== undefined) heldDays.add(budgetBlockedDay);
    // A stable source can still lack the member or price evidence needed
    // to replace an owner's rows. Keep those dates intact on the first try.
    for (const day of replayMembers.blockedDays) heldDays.add(day);
    const replayCandidates = prepared.dailyCandidates.filter((candidate) => !heldDays.has(candidate.day));
    const blocked = sortedDays([...prepared.blockedDays, ...heldDays]);
    if (blocked.length > ANALYTICS_V2_OUTPUT_LIMITS.days) fail("ANALYTICS_V2_OUTPUTS_CAPACITY_EXCEEDED", "blockedDays");
    // Keep the ordinary full-refresh path allocation-free. A deferred day
    // may overlap the normal horizon even though it was removed from replay.
    // Exclude it from every day-keyed replacement and the written counts.
    const derived = heldDays.size === 0 ? outputs : {
      ...outputs,
      ownerDays: outputs.ownerDays.filter((row) => !heldDays.has(row.day)),
      ownerDayPrices: outputs.ownerDayPrices.filter((row) => !heldDays.has(row.day)),
      cacheBands: outputs.cacheBands.filter((row) => !heldDays.has(row.day)),
      ownerModelDates: outputs.ownerModelDates.filter((row) => !heldDays.has(row.day)),
    };
    const retainedOwners = await writeAnalyticsV2DerivedFamilies(client, schema, derived,
      prepared.computedOwnerDigests, horizon, runId, stamp, heldDays);
    const basesRegistered = await writeAnalyticsV2OwnerDayPrices(client, schema, derived.ownerDayPrices,
      identityPrices.refs, runId, stamp);
    const { published, unchanged, stampOnlyKept, revisions, priorRevisions } = await writeAnalyticsV2PublishedDaily(client,
      schema, { ...prepared, dailyCandidates: replayCandidates }, runId, releasedAt, stamp,
      { changedOwners: replayMembers.changedOwners });
    const ownerSets = await writeAnalyticsV2OwnerSets(client, schema, replayCandidates,
      { revisions, priorRevisions }, prepared.ownerSets, runId, stamp, replayMembers.changedOwners);
    await writeAnalyticsV2Preview(client, schema, outputs.preview, releasedAt, runId, stamp);
    // The performance heads (after the preview, before the cursor): only
    // when the run carries performance outputs, and only when the fold did
    // not withhold them; a withheld run keeps every head as it was.
    let performance: AnalyticsV2PerformancePublicationSummary | undefined;
    if (prepared.performance !== null) {
      const written = prepared.performance.withheld !== null
        ? { published: [], unchanged: [], deferredEmpty: false }
        : await writeAnalyticsV2PublishedPerformance(client, { schema, candidates: prepared.performance.candidates,
          releasedAt, seed: prepared.revisionSeed, kernelId: stamp.kernel.kernelId,
          manifestVersion: stamp.manifestVersion, runId });
      performance = Object.freeze({ published: Object.freeze([...written.published]),
        unchanged: Object.freeze([...written.unchanged]), withheld: prepared.performance.withheld,
        deferredEmpty: written.deferredEmpty });
    }
    const cursor = await advanceAnalyticsV2Cursor(client, schema, storedCursor, prepared.lastSequence, runId);

    const publication: AnalyticsV2RunPublicationSummary = {
      published: sortedDays(published),
      unchanged: sortedDays(unchanged),
      stampOnlyKept: stampOnlyKept.length,
      blocked,
      ownerSets,
      ...(performance === undefined ? {} : { performance }),
    };
    const clockMs = wallClock();
    if (!Number.isSafeInteger(clockMs) || !Number.isSafeInteger(writeStartedMs)) {
      fail("ANALYTICS_V2_RUN_INVALID", "wallClock");
    }
    // Operational metadata only: a wall clock stepped backwards must not fail
    // a run, so finished_at is clamped to started_at.
    const finishedAtMs = Math.max(clockMs, options.startedAtMs);
    const timings = {
      ...prepared.timings,
      ...callerTimings,
      write: Math.max(0, clockMs - writeStartedMs),
    };
    // The run row's timings also carry the resource record (bounds applied,
    // and each effective owner's evidence size, estimate and sampled heap).
    const recorded = prepared.resources === null ? timings
      : { ...timings, resources: prepared.resources.configuration, owners: prepared.resources.owners,
        account: prepared.resources.account };
    await insertAnalyticsV2RunRow(client, schema, { runId, startedAtMs: options.startedAtMs, finishedAtMs,
      mode: prepared.mode, owners: ownerDigests.length, ownerDays: derived.ownerDays.length,
      refusals: prepared.refusals, publication, timings: recorded, stamp, compatibilitySha256,
      exclusionsSha256: options.exclusionsSha256 });
    if (options.catalogRecomputeDays !== undefined) {
      const requested = new Set(options.catalogRecomputeDays.days);
      const completed = published.filter((day) => requested.has(day));
      const proofs: AnalyticsV2CatalogReplayEquivalence[] = [];
      const target = analyticsV2RepriceTarget(stamp);
      // An unchanged public head is retained only with a proof bound to its
      // revision, current saved sources and this run's target identity.
      const prove = async (days: readonly string[]): Promise<void> => {
        if (days.length === 0) return;
        if (days.length > ANALYTICS_V2_REPRICE_LIMITS.days) {
          await prove(days.slice(0, ANALYTICS_V2_REPRICE_LIMITS.days));
          await prove(days.slice(ANALYTICS_V2_REPRICE_LIMITS.days));
          return;
        }
        const metadata = await readAnalyticsV2RepriceMetadata(client, { schema: options.schema, stamp,
          headDays: days, bounds: { fromDay: days[0]!, throughDay: days[days.length - 1]!, maxDays: days.length,
            maxMembers: ANALYTICS_V2_REPRICE_LIMITS.members, maxInputBytes: ANALYTICS_V2_REPRICE_LIMITS.inputBytes } });
        if (Object.values(metadata.caps).some(Boolean)) {
          if (days.length > 1) {
            const middle = Math.floor(days.length / 2);
            await prove(days.slice(0, middle));
            await prove(days.slice(middle));
          }
          return;
        }
        for (const head of metadata.headRows) {
          const day = String(head.day), sourceSha256 = metadata.sourceSha256.get(day);
          if (head.recorded !== true || !sourceSha256) continue;
          proofs.push({ day, revision: Number(head.revision), payloadSha256: String(head.payload_sha256),
            sourceSha256, exclusionsSha256: metadata.exclusionsSha256, registrySha256: target.registrySha256,
            pricingMethodVersion: target.pricingMethodVersion });
          completed.push(day);
        }
      };
      await prove(unchanged.filter((day) => requested.has(day)).sort());
      const attempted = budgetBlockedDay === undefined ? options.catalogRecomputeDays
        : { eventNo: options.catalogRecomputeDays.eventNo, days: [budgetBlockedDay] };
      await recordAnalyticsV2CatalogRecompute(client, options.schema, attempted, runId, completed, proofs);
    }
    await client.query("COMMIT");
    transactionStarted = false;
    return Object.freeze({
      runId,
      state: "complete",
      mode: prepared.mode,
      owners: ownerDigests.length,
      ownerDays: derived.ownerDays.length,
      retainedOwners,
      refusals: prepared.refusals.length,
      publication,
      cursor,
      timings,
      prices: Object.freeze({ kernelCards: priceCards.cards.length, cardsRegistered: identityPrices.cardsRegistered,
        basesRegistered, ownerDays: derived.ownerDayPrices.length, manifestCards: identityPrices.manifestCards,
        transitions }),
    });
  } catch (error) {
    if (transactionStarted) {
      try {
        await client.query("ROLLBACK");
      } catch {
        // The caller discards the connection; the transaction cannot commit.
      }
    }
    if (error instanceof AnalyticsV2StoreError) throw error;
    // K-PERCARD's closed, content-free codes (corrupt stored inputs, an invalid transition) pass through, and
    // W1E's (a kernel stating another pricing class than it registered, a failed sample, an invalid class state).
    if (error instanceof AnalyticsV2PriceError || error instanceof AnalyticsV2TransitionError
        || error instanceof AnalyticsV2PricingClassError) throw error;
    const sqlState = sqlStateOf(error);
    throw new AnalyticsV2StoreError("ANALYTICS_V2_WRITE_FAILED", sqlState === undefined ? {} : { sqlState });
  }
}
