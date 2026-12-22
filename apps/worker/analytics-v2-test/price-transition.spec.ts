// K-PERCARD and S-PRICE: price-identity transitions and per-card price
// staleness (src/analytics-v2/price-transition.ts). A price identity is
// (kernel, manifest version). A transition is compatible only when both
// compute classes are known and equal AND every stored event the older
// identity fully priced with unchanged cards prices exactly as before; the
// manifests never enter that verdict. The stale set (a removed or changed
// card, a repriced event, an unknown price) is recorded either way. A
// transition records the runs it proved, and the derived regime classifies
// each stored owner-day by the one transition that covers its run:
// recompute what is unproven, incompatible or stale, and restamp the
// daily-valued rows a compatible transition across a price-registry change
// leaves behind. The frozen K-PERCARD v1 functions keep their exact rules.
// S-DELTA (primary 0081) adds stale cause 4, catalog_changed, to the identity
// family only, with the precedence 1 > 4 > 2 (3 stays its own path); the
// frozen family still knows causes 1..3.
// Synthetic, content-free inputs only.
import { describe, expect, it } from "vitest";
import {
  APP_PRICE_REGISTRY_MANIFEST,
  createV11DailyProjectionValues,
  validateV11DailyProjectionValues,
} from "../vendor/analytics-d43c8f92/entry";
import {
  ANALYTICS_V2_PRICE_STATUS,
  analyticsV2KernelPriceCards,
  analyticsV2PriceInput,
  priceAnalyticsV2Input,
  type AnalyticsV2PriceCard,
  type AnalyticsV2PriceInput,
  type AnalyticsV2PriceInputEvent,
  type AnalyticsV2PricedEvent,
} from "../src/analytics-v2/price-attribution";
import {
  ANALYTICS_V2_FROZEN_STALE_CAUSES,
  ANALYTICS_V2_IDENTITY_STALE_CAUSES,
  ANALYTICS_V2_STALE_CAUSE,
  analyticsV2StaleCauseOf,
  analyticsV2KernelDirtyOwnerDays,
  analyticsV2KernelTransitionProof,
  analyticsV2PriceDirtyOwnerDays,
  analyticsV2PriceTransitionProof,
  analyticsV2WindowPriceBasisSha256,
  diffAnalyticsV2KernelCards,
  proveAnalyticsV2DayPrices,
  type AnalyticsV2KernelCardDiff,
  type AnalyticsV2StaleOwnerDay,
} from "../src/analytics-v2/price-transition";

const hex = (digit: string) => digit.repeat(64);
const card = (cardId: string, content: string): AnalyticsV2PriceCard => ({ cardId, contentSha256: hex(content) });
const OWNER = hex("1");
const OTHER = hex("2");
/** A synthetic lowercase run id. */
const run = (n: number) => `00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;
const refused = "ANALYTICS_V2_PRICE_TRANSITION_INVALID";

/** One synthetic stored event: a projection and the result an older identity stored for it. */
function stored(modelId: string, priced: AnalyticsV2PricedEvent): AnalyticsV2PriceInputEvent {
  const input = analyticsV2PriceInput({ provider: "openai_codex", modelId, billingSurface: "chatgpt_subscription",
    speedMode: "standard", apiServiceTier: "default", reasoningEffort: "high", eventTime: "2026-09-20T12:00:00.000Z",
    totalInputContextTokens: 1000, components: { inputUncachedTokens: 100, inputCacheReadTokens: 900,
      inputCacheWriteTokens: 0, outputTextTokens: 50, outputReasoningTokens: 25, outputCombinedTokens: null } });
  return { input, priced };
}
const full = (cost: number, ...cardIds: string[]): AnalyticsV2PricedEvent =>
  ({ costNanousd: cost, status: ANALYTICS_V2_PRICE_STATUS.fullyPriced, cardIds });
const unpriced: AnalyticsV2PricedEvent = { costNanousd: 0, status: ANALYTICS_V2_PRICE_STATUS.unpriced, cardIds: [] };
/** A stand-in for a newer identity's pricer: a fixed result per model. */
const pricer = (byModel: Record<string, AnalyticsV2PricedEvent>) =>
  (input: AnalyticsV2PriceInput): AnalyticsV2PricedEvent => byModel[input.modelId!] ?? unpriced;

/** The verdict fields of an identity proof, without its identity and run coverage. */
function verdictOf(proof: ReturnType<typeof analyticsV2PriceTransitionProof>) {
  const { fromManifest: _fromManifest, toManifest: _toManifest, runs: _runs, ...verdict } = proof;
  return verdict;
}

describe("kernel card diff", () => {
  it("separates added, removed, changed and unchanged cards by id and content", () => {
    const diff = diffAnalyticsV2KernelCards([card("a", "1"), card("b", "2"), card("c", "3")],
      [card("a", "1"), card("b", "9"), card("d", "4")]);
    expect([diff.added, diff.removed, diff.changed, [...diff.unchanged]]).toEqual([["d"], ["c"], ["b"], ["a"]]);
    expect(() => diffAnalyticsV2KernelCards([card("a", "1"), card("a", "2")], []))
      .toThrow(refused);
  });
});

describe("the proof over one stored owner-day", () => {
  const same = diffAnalyticsV2KernelCards([card("a", "1"), card("b", "2")], [card("a", "1"), card("b", "2")]);

  it("an owner-day that prices exactly as stored is not stale", () => {
    const events = [stored("m1", full(10, "a")), stored("m2", unpriced)];
    expect(proveAnalyticsV2DayPrices(events, same, pricer({ m1: full(10, "a") })))
      .toEqual({ cause: null, violation: false, events: 2 });
  });

  it("a removed or changed card in the basis makes the owner-day stale (cause 1)", () => {
    const events = [stored("m1", full(10, "a")), stored("m2", full(20, "b"))];
    const changed = diffAnalyticsV2KernelCards([card("a", "1"), card("b", "2")], [card("a", "1"), card("b", "7")]);
    // Even when the new card happens to price it the same.
    expect(proveAnalyticsV2DayPrices(events, changed, pricer({ m1: full(10, "a"), m2: full(20, "b") })))
      .toEqual({ cause: ANALYTICS_V2_STALE_CAUSE.cardChanged, violation: false, events: 2 });
    const removed = diffAnalyticsV2KernelCards([card("a", "1"), card("b", "2")], [card("a", "1")]);
    expect(proveAnalyticsV2DayPrices(events, removed, pricer({ m1: full(10, "a") })))
      .toEqual({ cause: ANALYTICS_V2_STALE_CAUSE.cardChanged, violation: false, events: 2 });
  });

  it("an unpriced or partial event a new card now prices makes the owner-day stale (cause 2), compatibly", () => {
    const added = diffAnalyticsV2KernelCards([card("a", "1")], [card("a", "1"), card("n", "5")]);
    const events = [stored("m1", full(10, "a")), stored("new-model", unpriced)];
    expect(proveAnalyticsV2DayPrices(events, added, pricer({ m1: full(10, "a"), "new-model": full(7, "n") })))
      .toEqual({ cause: ANALYTICS_V2_STALE_CAUSE.repriced, violation: false, events: 2 });
    const partial: AnalyticsV2PricedEvent = { costNanousd: 3, status: ANALYTICS_V2_PRICE_STATUS.partiallyPriced,
      cardIds: ["a"] };
    expect(proveAnalyticsV2DayPrices([stored("m1", partial)], added, pricer({ m1: full(9, "a", "n") })))
      .toEqual({ cause: ANALYTICS_V2_STALE_CAUSE.repriced, violation: false, events: 1 });
  });

  it("a fully priced event on unchanged cards that prices differently is a proof violation", () => {
    for (const now of [full(11, "a"), full(10, "a", "n"), unpriced,
      { costNanousd: 10, status: ANALYTICS_V2_PRICE_STATUS.partiallyPriced, cardIds: ["a"] }]) {
      expect(proveAnalyticsV2DayPrices([stored("m1", full(10, "a"))], same, pricer({ m1: now as AnalyticsV2PricedEvent })))
        .toEqual({ cause: ANALYTICS_V2_STALE_CAUSE.repriced, violation: true, events: 1 });
    }
  });

  it("repricing with this bundle's own kernel reproduces what it stored", () => {
    const cards = new Set<string>();
    const events = ["gpt-5.6-sol", "gpt-5.5", "synthetic-unpriced-model"].map((modelId) => {
      const input = stored(modelId, unpriced).input;
      const priced = priceAnalyticsV2Input(input);
      for (const cardId of priced.cardIds) cards.add(cardId);
      return { input, priced };
    });
    const own = [...cards].map((cardId) => card(cardId, "c"));
    expect(proveAnalyticsV2DayPrices(events, diffAnalyticsV2KernelCards(own, own)))
      .toEqual({ cause: null, violation: false, events: 3 });
  });
});

describe("the transition verdict", () => {
  const diff = diffAnalyticsV2KernelCards([card("a", "1")], [card("a", "1"), card("n", "2")]);
  /** The K-PERCARD case: kernel 3 to kernel 4, both on their compiled catalogs. */
  const kernelCase = { fromKernel: 3, toKernel: 4, fromComputeSha256: hex("c"), toComputeSha256: hex("c"), diff,
    ownerDays: 3, events: 9, violation: false, stale: [] as AnalyticsV2StaleOwnerDay[] };
  const base = { ...kernelCase, fromManifest: 1, toManifest: 1, runs: [{ runId: run(1), ownerDays: 3 }] };

  it("is compatible only when both compute classes are known and equal and the proof holds", () => {
    expect(analyticsV2PriceTransitionProof(base)).toMatchObject({ computeEqual: true, proofHolds: true, compatible: true,
      cardsAdded: 1, cardsRemoved: 0, cardsChanged: 0 });
    expect(analyticsV2PriceTransitionProof({ ...base, violation: true }))
      .toMatchObject({ computeEqual: true, proofHolds: false, compatible: false });
    expect(analyticsV2PriceTransitionProof({ ...base, toComputeSha256: hex("d") }))
      .toMatchObject({ computeEqual: false, compatible: false });
    // An unknown compute class is no claim: never compatible, even against another unknown.
    for (const [from, to] of [[null, hex("c")], [hex("c"), null], [null, null]] as const) {
      expect(analyticsV2PriceTransitionProof({ ...base, fromComputeSha256: from, toComputeSha256: to }).compatible).toBe(false);
    }
    // Unknown cards: no diff counts.
    expect(analyticsV2PriceTransitionProof({ ...base, fromComputeSha256: null, diff: null }))
      .toMatchObject({ cardsAdded: null, cardsRemoved: null, cardsChanged: null, compatible: false });
  });

  it("sorts its stale set and refuses an inconsistent one", () => {
    const proof = analyticsV2PriceTransitionProof({ ...base, stale: [
      { ownerDigest: OTHER, day: "2026-09-01", cause: ANALYTICS_V2_STALE_CAUSE.priceUnknown },
      { ownerDigest: OWNER, day: "2026-09-02", cause: ANALYTICS_V2_STALE_CAUSE.repriced },
      { ownerDigest: OWNER, day: "2026-09-01", cause: ANALYTICS_V2_STALE_CAUSE.cardChanged }] });
    expect(proof.stale.map((entry) => [entry.ownerDigest[0], entry.day])).toEqual([["1", "2026-09-01"],
      ["1", "2026-09-02"], ["2", "2026-09-01"]]);
    const entry = { ownerDigest: OWNER, day: "2026-09-01", cause: ANALYTICS_V2_STALE_CAUSE.repriced };
    const other = { ...entry, day: "2026-09-02" };
    expect(() => analyticsV2PriceTransitionProof({ ...base, stale: [entry, entry] })).toThrow(refused);
    // More stale owner-days than the proof covered.
    expect(() => analyticsV2PriceTransitionProof({ ...base, ownerDays: 1, runs: [{ runId: run(1), ownerDays: 1 }],
      stale: [entry, other] })).toThrow(refused);
    expect(() => analyticsV2PriceTransitionProof({ ...base, ownerDays: 0, stale: [entry] })).toThrow(refused);
    // 0081's closed cause set is 1..4: cause 4 (catalog_changed) is an identity cause, 0 and 5 are none.
    expect(analyticsV2PriceTransitionProof({ ...base, stale: [{ ...entry, cause: ANALYTICS_V2_STALE_CAUSE.catalogChanged }] })
      .stale).toEqual([{ ...entry, cause: 4 }]);
    for (const cause of [0, 5, 1.5, "4"]) {
      expect(() => analyticsV2PriceTransitionProof({ ...base, stale: [{ ...entry, cause: cause as 1 }] })).toThrow(refused);
    }
    expect(() => analyticsV2PriceTransitionProof({ ...base, fromKernel: 4 })).toThrow(refused);
    expect(() => analyticsV2PriceTransitionProof({ ...base, fromComputeSha256: "C".repeat(64) })).toThrow(refused);
  });

  it("identity transitions accept a same-kernel manifest change in either direction and refuse a self transition or a newer from-kernel", () => {
    const at = (fromKernel: number, fromManifest: number, toKernel: number, toManifest: number) =>
      ({ ...base, fromKernel, fromManifest, toKernel, toManifest });
    for (const [fromKernel, fromManifest, toKernel, toManifest] of [
      [16, 2, 16, 3], [16, 3, 16, 2], [16, 1, 16, 2], [16, 2, 16, 1], [15, 1, 16, 1], [15, 1, 16, 2], [15, 4, 16, 1],
    ] as const) {
      expect(analyticsV2PriceTransitionProof(at(fromKernel, fromManifest, toKernel, toManifest)))
        .toMatchObject({ fromKernel, fromManifest, toKernel, toManifest });
    }
    for (const [fromKernel, fromManifest, toKernel, toManifest] of [
      // A self transition, on either manifest.
      [16, 2, 16, 2], [16, 1, 16, 1],
      // A newer from-kernel, whatever the manifests.
      [17, 1, 16, 1], [17, 1, 16, 2], [16, 1, 15, 3],
      // Malformed identities.
      [0, 1, 1, 1], [1, 0, 2, 1], [1, 1, 2, 0], [1, 1.5, 2, 1], [1, 1, 2, 2 ** 31], [1, -1, 1, 2],
    ] as const) {
      expect(() => analyticsV2PriceTransitionProof(at(fromKernel, fromManifest, toKernel, toManifest))).toThrow(refused);
    }
    for (const missing of ["fromManifest", "toManifest"] as const) {
      const { [missing]: _absent, ...rest } = base;
      expect(() => analyticsV2PriceTransitionProof(rest as typeof base)).toThrow(refused);
    }
    // The frozen K-PERCARD v1 verdict still knows kernels only: a same-kernel change is no transition there.
    expect(() => analyticsV2KernelTransitionProof({ ...kernelCase, fromKernel: 16, toKernel: 16 })).toThrow(refused);
  });

  it("the verdict stays compute-equal AND proof-holds; manifests do not enter it", () => {
    const sameKernel = { ...base, fromKernel: 16, toKernel: 16, fromManifest: 2, toManifest: 3 };
    for (const variant of [{}, { violation: true }, { toComputeSha256: hex("d") }, { fromComputeSha256: null },
      { stale: [{ ownerDigest: OWNER, day: "2026-09-01", cause: ANALYTICS_V2_STALE_CAUSE.repriced }] }]) {
      const reference = verdictOf(analyticsV2PriceTransitionProof({ ...base, ...variant }));
      for (const [fromManifest, toManifest] of [[2, 3], [3, 2], [1, 2], [7, 1]] as const) {
        const proof = analyticsV2PriceTransitionProof({ ...sameKernel, ...variant, fromManifest, toManifest });
        expect({ ...verdictOf(proof), fromKernel: 3, toKernel: 4 }).toEqual(reference);
        expect(proof.compatible).toBe(proof.computeEqual && proof.proofHolds);
      }
    }
    expect(analyticsV2PriceTransitionProof(sameKernel)).toMatchObject({ computeEqual: true, proofHolds: true, compatible: true });
  });

  it("proofs carry their covered runs, sorted, unique, summing to the owner-days", () => {
    const runs = [{ runId: run(0xc), ownerDays: 2 }, { runId: run(0xa), ownerDays: 4 }, { runId: run(0xb), ownerDays: 1 }];
    const proof = analyticsV2PriceTransitionProof({ ...base, ownerDays: 7, runs });
    expect(proof.runs).toEqual([{ runId: run(0xa), ownerDays: 4 }, { runId: run(0xb), ownerDays: 1 },
      { runId: run(0xc), ownerDays: 2 }]);
    expect(Object.isFrozen(proof.runs) && proof.runs.every((entry) => Object.isFrozen(entry))).toBe(true);
    // Only the run id and its count are kept.
    expect(analyticsV2PriceTransitionProof({ ...base, runs: [{ runId: run(1), ownerDays: 3, extra: "x" } as never] }).runs)
      .toEqual([{ runId: run(1), ownerDays: 3 }]);
    for (const bad of [
      [],
      [{ runId: run(1), ownerDays: 2 }],
      [{ runId: run(1), ownerDays: 2 }, { runId: run(1), ownerDays: 1 }],
      [{ runId: run(1), ownerDays: 2 }, { runId: run(2), ownerDays: 2 }],
      [{ runId: run(1), ownerDays: 3 }, { runId: run(2), ownerDays: 0 }],
      [{ runId: run(1), ownerDays: 2.5 }, { runId: run(2), ownerDays: 0.5 }],
      [{ runId: run(0xab).toUpperCase(), ownerDays: 3 }],
      [{ runId: "run-1", ownerDays: 3 }],
      [{ runId: 1, ownerDays: 3 }],
      [null],
    ]) {
      expect(() => analyticsV2PriceTransitionProof({ ...base, runs: bad as never })).toThrow(refused);
    }
    expect(() => analyticsV2PriceTransitionProof({ ...base, runs: undefined as never })).toThrow(refused);
  });

  it("the K-PERCARD cases are byte-identical", () => {
    // Every case above, on the compiled catalogs (manifest 1 to manifest 1)
    // with one covering run, gives the frozen K-PERCARD v1 verdict byte for
    // byte; both refuse the same inputs.
    const entry = { ownerDigest: OWNER, day: "2026-09-01", cause: ANALYTICS_V2_STALE_CAUSE.repriced };
    const accepted = [kernelCase, { ...kernelCase, violation: true }, { ...kernelCase, toComputeSha256: hex("d") },
      { ...kernelCase, fromComputeSha256: null }, { ...kernelCase, toComputeSha256: null },
      { ...kernelCase, fromComputeSha256: null, toComputeSha256: null }, { ...kernelCase, fromComputeSha256: null, diff: null },
      { ...kernelCase, stale: [{ ownerDigest: OTHER, day: "2026-09-01", cause: ANALYTICS_V2_STALE_CAUSE.priceUnknown },
        { ownerDigest: OWNER, day: "2026-09-02", cause: ANALYTICS_V2_STALE_CAUSE.repriced },
        { ownerDigest: OWNER, day: "2026-09-01", cause: ANALYTICS_V2_STALE_CAUSE.cardChanged }] }];
    for (const legacy of accepted) {
      const proof = analyticsV2PriceTransitionProof({ ...legacy, fromManifest: 1, toManifest: 1,
        runs: [{ runId: run(1), ownerDays: legacy.ownerDays }] });
      expect(JSON.stringify(verdictOf(proof))).toBe(JSON.stringify(analyticsV2KernelTransitionProof(legacy)));
      expect([proof.fromManifest, proof.toManifest, proof.runs]).toEqual([1, 1, [{ runId: run(1), ownerDays: 3 }]]);
    }
    for (const legacy of [{ ...kernelCase, stale: [entry, entry] }, { ...kernelCase, ownerDays: 0, stale: [entry] },
      { ...kernelCase, stale: [{ ...entry, cause: 5 as 1 }] }, { ...kernelCase, fromKernel: 4 },
      { ...kernelCase, fromComputeSha256: "C".repeat(64) }]) {
      expect(() => analyticsV2KernelTransitionProof(legacy)).toThrow(refused);
      expect(() => analyticsV2PriceTransitionProof({ ...legacy, fromManifest: 1, toManifest: 1,
        runs: [{ runId: run(1), ownerDays: Math.max(legacy.ownerDays, 1) }] })).toThrow(refused);
    }
    // S-DELTA: cause 4 exists only in the identity family; the frozen family never recorded it and refuses it.
    const catalogChanged = { ...kernelCase, stale: [{ ...entry, cause: ANALYTICS_V2_STALE_CAUSE.catalogChanged }] };
    expect(() => analyticsV2KernelTransitionProof(catalogChanged)).toThrow(refused);
    expect(analyticsV2PriceTransitionProof({ ...catalogChanged, fromManifest: 1, toManifest: 1,
      runs: [{ runId: run(1), ownerDays: 3 }] }).stale).toEqual([{ ...entry, cause: 4 }]);
  });

  it("S-DELTA §6.2: the cause constants, the two families' closed sets and the precedence 1 > 4 > 2", () => {
    expect(ANALYTICS_V2_STALE_CAUSE).toEqual({ cardChanged: 1, repriced: 2, priceUnknown: 3, catalogChanged: 4 });
    expect(ANALYTICS_V2_IDENTITY_STALE_CAUSES).toEqual([1, 2, 3, 4]);
    expect(ANALYTICS_V2_FROZEN_STALE_CAUSES).toEqual([1, 2, 3]);
    expect(Object.isFrozen(ANALYTICS_V2_IDENTITY_STALE_CAUSES) && Object.isFrozen(ANALYTICS_V2_FROZEN_STALE_CAUSES)).toBe(true);
    for (const cardChanged of [false, true]) {
      for (const catalogChanged of [false, true]) {
        for (const repriced of [false, true]) {
          const cause = analyticsV2StaleCauseOf({ cardChanged, catalogChanged, repriced });
          expect(cause).toBe(cardChanged ? 1 : catalogChanged ? 4 : repriced ? 2 : null);
        }
      }
    }
  });
});

describe("derived-regime dirtiness", () => {
  /** Runs by the kernel whose rows they wrote (manifest 1): kernel 3 is current. */
  const RUN_OF = { 1: run(0xa1), 2: run(0xa2), 3: run(0xa3) } as const;
  const UNSTAMPED = run(0xa0);
  const transitions = [
    { transitionId: 1, fromKernel: 1, fromManifest: 1, toKernel: 3, toManifest: 1, compatible: false, registryEqual: true },
    { transitionId: 2, fromKernel: 2, fromManifest: 1, toKernel: 3, toManifest: 1, compatible: true, registryEqual: true },
    // A transition to another identity says nothing about this one.
    { transitionId: 3, fromKernel: 1, fromManifest: 1, toKernel: 2, toManifest: 1, compatible: true, registryEqual: true },
  ];
  const coverage = [{ transitionId: 1, runId: RUN_OF[1] }, { transitionId: 2, runId: RUN_OF[2] }];
  const stale = [{ transitionId: 2, ownerDigest: OWNER, day: "2026-09-02" },
    { transitionId: 3, ownerDigest: OWNER, day: "2026-09-04" }];
  const row = (ownerDigest: string, day: string, kernelId: 1 | 2 | 3 | null, hasDaily = true) =>
    ({ ownerDigest, day, kernelId, manifestVersion: 1, runId: kernelId === null ? UNSTAMPED : RUN_OF[kernelId], hasDaily });
  const current = (kernelId: number, manifestVersion = 1) => ({ kernelId, manifestVersion });

  /** The same state as the frozen K-PERCARD v1 reader sees it (no manifests, no run coverage). */
  function kernelFamily(input: Parameters<typeof analyticsV2PriceDirtyOwnerDays>[0]) {
    return {
      currentKernelId: input.current.kernelId,
      transitions: input.transitions.map(({ fromManifest: _f, toManifest: _t, ...entry }) => entry),
      stale: input.stale,
      rows: input.rows.map(({ manifestVersion: _m, runId: _r, ...entry }) => entry),
    };
  }

  it("recomputes exactly the owner-days a transition leaves unproven, incompatible or stale", () => {
    const rows = [
      row(OWNER, "2026-09-01", 3),
      row(OWNER, "2026-09-02", 2),
      row(OWNER, "2026-09-03", 2),
      row(OWNER, "2026-09-04", 1),
      row(OTHER, "2026-09-01", null),
    ];
    expect(analyticsV2PriceDirtyOwnerDays({ current: current(3), transitions, coverage, stale, rows })).toEqual([
      { ownerDigest: OWNER, day: "2026-09-02", cause: "stale" },
      { ownerDigest: OWNER, day: "2026-09-04", cause: "incompatible" },
      { ownerDigest: OTHER, day: "2026-09-01", cause: "unattributed" },
    ]);
    // No recorded transition to the current identity: nothing proves the row, so it is dirty.
    expect(analyticsV2PriceDirtyOwnerDays({ current: current(4), transitions, coverage: [], stale,
      rows: [row(OWNER, "2026-09-03", 2)] }))
      .toEqual([{ ownerDigest: OWNER, day: "2026-09-03", cause: "unproven" }]);
  });

  it("a compatible transition across a price-registry change leaves every daily-valued row at least to restamp", () => {
    // Kernel 2 to 3 is compatible and lists 09-02 stale, but kernel 3 prices
    // under another registry: the other daily-valued rows of kernel 2 carry
    // the old registry identity in their daily values.
    const crossing = transitions.map((entry) => entry.transitionId === 2 ? { ...entry, registryEqual: false } : entry);
    const rows = [
      row(OWNER, "2026-09-02", 2),
      row(OWNER, "2026-09-03", 2),
      // A refused owner-day has no daily values, so nothing to restamp.
      row(OWNER, "2026-09-05", 2, false),
      row(OWNER, "2026-09-06", 3),
    ];
    expect(analyticsV2PriceDirtyOwnerDays({ current: current(3), transitions: crossing, coverage, stale, rows })).toEqual([
      { ownerDigest: OWNER, day: "2026-09-02", cause: "stale" },
      { ownerDigest: OWNER, day: "2026-09-03", cause: "registry" },
    ]);
    // With the registry unchanged the same rows are clean.
    expect(analyticsV2PriceDirtyOwnerDays({ current: current(3), transitions, coverage, stale, rows }))
      .toEqual([{ ownerDigest: OWNER, day: "2026-09-02", cause: "stale" }]);
  });

  it("the stored daily values of another registry fail the current kernel's validator until restamped", () => {
    // Why "registry" is dirty: the kernel's validator (and so its merge and
    // fold) refuses daily values that carry another registry identity.
    const daily = createV11DailyProjectionValues("2026-09-03");
    expect(daily.registrySha256).toBe(APP_PRICE_REGISTRY_MANIFEST.sha256);
    const older = { ...daily, registrySha256: hex("e") };
    expect(() => validateV11DailyProjectionValues(older)).toThrow("V11_DAILY_PROJECTION_VALUES_INVALID");
    expect(() => validateV11DailyProjectionValues({ ...older, registrySha256: APP_PRICE_REGISTRY_MANIFEST.sha256 }))
      .not.toThrow();
  });

  it("refuses a row from a newer kernel, a duplicated transition and an unstated registry or daily flag", () => {
    expect(() => analyticsV2PriceDirtyOwnerDays({ current: current(2), transitions: [], coverage: [], stale: [],
      rows: [row(OWNER, "2026-09-01", 3)] })).toThrow(refused);
    expect(() => analyticsV2PriceDirtyOwnerDays({ current: current(3), transitions: [transitions[0]!, transitions[0]!],
      coverage: [], stale: [], rows: [] })).toThrow(refused);
    expect(() => analyticsV2PriceDirtyOwnerDays({ current: current(3), coverage: [], stale: [], rows: [],
      transitions: [{ ...transitions[1]!, registryEqual: undefined as unknown as boolean }] })).toThrow(refused);
    expect(() => analyticsV2PriceDirtyOwnerDays({ current: current(3), transitions, coverage, stale: [],
      rows: [{ ...row(OWNER, "2026-09-03", 2), hasDaily: null as unknown as boolean }] })).toThrow(refused);
  });

  it("the K-PERCARD cases are byte-identical", () => {
    // Manifest 1 everywhere and one transition per older kernel covering
    // that kernel's run: the identity rules give the frozen v1 answer.
    const crossing = transitions.map((entry) => entry.transitionId === 2 ? { ...entry, registryEqual: false } : entry);
    const rows = [row(OWNER, "2026-09-01", 3), row(OWNER, "2026-09-02", 2), row(OWNER, "2026-09-03", 2),
      row(OWNER, "2026-09-04", 1), row(OWNER, "2026-09-05", 2, false), row(OTHER, "2026-09-01", null)];
    for (const input of [
      { current: current(3), transitions, coverage, stale, rows },
      { current: current(3), transitions: crossing, coverage, stale, rows },
      { current: current(4), transitions, coverage: [], stale, rows },
      { current: current(3), transitions, coverage, stale: [], rows: [] },
    ]) {
      expect(JSON.stringify(analyticsV2PriceDirtyOwnerDays(input)))
        .toBe(JSON.stringify(analyticsV2KernelDirtyOwnerDays(kernelFamily(input))));
    }
    // And both refuse the same corrupt inputs.
    for (const input of [
      { current: current(2), transitions: [], coverage: [], stale: [], rows: [row(OWNER, "2026-09-01", 3)] },
      { current: current(3), coverage: [], stale: [], rows: [],
        transitions: [{ ...transitions[1]!, registryEqual: undefined as unknown as boolean }] },
      { current: current(3), transitions, coverage, stale: [],
        rows: [{ ...row(OWNER, "2026-09-03", 2), hasDaily: null as unknown as boolean }] },
    ]) {
      expect(() => analyticsV2PriceDirtyOwnerDays(input)).toThrow(refused);
      expect(() => analyticsV2KernelDirtyOwnerDays(kernelFamily(input))).toThrow(refused);
    }
    // v1 knew one transition per kernel pair; a second from kernel 2 is refused there.
    expect(() => analyticsV2KernelDirtyOwnerDays({ currentKernelId: 3, stale: [], rows: [],
      transitions: [kernelFamily({ current: current(3), transitions, coverage, stale, rows }).transitions[1]!,
        { ...kernelFamily({ current: current(3), transitions, coverage, stale, rows }).transitions[1]!, transitionId: 9 }] }))
      .toThrow(refused);
  });

  it("dirtiness uses the transition that covers the row's run", () => {
    // Two transitions from (2, 1) to (3, 1): each proved other runs.
    const twice = [
      { transitionId: 1, fromKernel: 2, fromManifest: 1, toKernel: 3, toManifest: 1, compatible: true, registryEqual: true },
      { transitionId: 2, fromKernel: 2, fromManifest: 1, toKernel: 3, toManifest: 1, compatible: false, registryEqual: true },
    ];
    const runA = run(0xa1), runB = run(0xb1);
    const rows = [
      { ownerDigest: OWNER, day: "2026-09-01", kernelId: 2, manifestVersion: 1, runId: runA, hasDaily: true },
      { ownerDigest: OWNER, day: "2026-09-02", kernelId: 2, manifestVersion: 1, runId: runB, hasDaily: true },
      { ownerDigest: OWNER, day: "2026-09-03", kernelId: 2, manifestVersion: 1, runId: runA, hasDaily: true },
    ];
    const coverageAB = [{ transitionId: 1, runId: runA }, { transitionId: 2, runId: runB }];
    // Transition 1 lists 09-03 stale; transition 2's stale entry for 09-01 does not reach run A's row.
    const staleAB = [{ transitionId: 1, ownerDigest: OWNER, day: "2026-09-03" },
      { transitionId: 2, ownerDigest: OWNER, day: "2026-09-01" }];
    expect(analyticsV2PriceDirtyOwnerDays({ current: current(3), transitions: twice, coverage: coverageAB, stale: staleAB,
      rows })).toEqual([
      { ownerDigest: OWNER, day: "2026-09-02", cause: "incompatible" },
      { ownerDigest: OWNER, day: "2026-09-03", cause: "stale" },
    ]);
    // Swap which transition covers which run: the verdicts follow the runs.
    expect(analyticsV2PriceDirtyOwnerDays({ current: current(3), transitions: twice, stale: staleAB, rows,
      coverage: [{ transitionId: 2, runId: runA }, { transitionId: 1, runId: runB }] })).toEqual([
      { ownerDigest: OWNER, day: "2026-09-01", cause: "incompatible" },
      { ownerDigest: OWNER, day: "2026-09-03", cause: "incompatible" },
    ]);
  });

  it("after a pin-back revisit, rows of the revisit run are unproven until a new transition covers them; older covered rows keep their verdict", () => {
    // Kernel 16. Run 1 wrote (16, 2); the advance to manifest 3 proved it
    // (transition 1, listing 09-02 stale). The pin went back to 2 (transition
    // 2 proved the (16, 3) run 3) and run 4 wrote (16, 2) again; the pin is
    // on 3 once more and run 5 wrote (16, 3).
    const run1 = run(0x161), run3 = run(0x163), run4 = run(0x164), run5 = run(0x165);
    const history = [
      { transitionId: 1, fromKernel: 16, fromManifest: 2, toKernel: 16, toManifest: 3, compatible: true, registryEqual: true },
      { transitionId: 2, fromKernel: 16, fromManifest: 3, toKernel: 16, toManifest: 2, compatible: true, registryEqual: true },
    ];
    const at = (day: string, manifestVersion: number, runId: string) =>
      ({ ownerDigest: OWNER, day, kernelId: 16, manifestVersion, runId, hasDaily: true });
    const rows = [at("2026-09-01", 2, run1), at("2026-09-02", 2, run1), at("2026-09-05", 2, run4),
      at("2026-09-06", 3, run5)];
    const staleHistory = [{ transitionId: 1, ownerDigest: OWNER, day: "2026-09-02" },
      { transitionId: 2, ownerDigest: OWNER, day: "2026-09-05" }];
    // Transition 2 goes to (16, 2), not the current (16, 3): its coverage of run 3 is not read for (16, 3).
    const before = analyticsV2PriceDirtyOwnerDays({ current: current(16, 3), transitions: history,
      coverage: [{ transitionId: 1, runId: run1 }], stale: staleHistory, rows });
    expect(before).toEqual([
      { ownerDigest: OWNER, day: "2026-09-02", cause: "stale" },
      { ownerDigest: OWNER, day: "2026-09-05", cause: "unproven" },
    ]);
    // The re-advance records transition 3 from (16, 2) to (16, 3) covering only the revisit run 4.
    for (const [compatible, revisit] of [[true, []], [false, [{ ownerDigest: OWNER, day: "2026-09-05", cause: "incompatible" }]]] as const) {
      const advanced = [...history,
        { transitionId: 3, fromKernel: 16, fromManifest: 2, toKernel: 16, toManifest: 3, compatible, registryEqual: true }];
      expect(analyticsV2PriceDirtyOwnerDays({ current: current(16, 3), transitions: advanced, stale: staleHistory, rows,
        coverage: [{ transitionId: 1, runId: run1 }, { transitionId: 3, runId: run4 }] }))
        .toEqual([{ ownerDigest: OWNER, day: "2026-09-02", cause: "stale" }, ...revisit]);
    }
    // Pinned back at (16, 2), transition 2 decides run 3's rows, and run 4's rows are current.
    expect(analyticsV2PriceDirtyOwnerDays({ current: current(16, 2), transitions: history, stale: staleHistory,
      coverage: [{ transitionId: 2, runId: run3 }],
      rows: [at("2026-09-03", 3, run3), at("2026-09-05", 2, run4), at("2026-09-06", 3, run5)] })).toEqual([
      { ownerDigest: OWNER, day: "2026-09-06", cause: "unproven" },
    ]);
  });

  it("a display-only manifest change (equal cards and registry) leaves no row dirty", async () => {
    const { cards } = await analyticsV2KernelPriceCards();
    const diff = diffAnalyticsV2KernelCards(cards, cards);
    const events = ["gpt-5.6-sol", "gpt-5.5", "synthetic-unpriced-model"].map((modelId) => {
      const input = stored(modelId, unpriced).input;
      return { input, priced: priceAnalyticsV2Input(input) };
    });
    const day = proveAnalyticsV2DayPrices(events, diff);
    expect(day).toEqual({ cause: null, violation: false, events: 3 });
    const proof = analyticsV2PriceTransitionProof({ fromKernel: 16, fromManifest: 1, toKernel: 16, toManifest: 2,
      fromComputeSha256: hex("c"), toComputeSha256: hex("c"), diff, ownerDays: 2, events: 6, violation: day.violation,
      stale: [], runs: [{ runId: run(0x21), ownerDays: 2 }] });
    expect(proof).toMatchObject({ compatible: true, cardsAdded: 0, cardsRemoved: 0, cardsChanged: 0, stale: [] });
    const rows = [
      { ownerDigest: OWNER, day: "2026-09-01", kernelId: 16, manifestVersion: 1, runId: run(0x21), hasDaily: true },
      { ownerDigest: OTHER, day: "2026-09-01", kernelId: 16, manifestVersion: 1, runId: run(0x21), hasDaily: false },
      { ownerDigest: OWNER, day: "2026-09-02", kernelId: 16, manifestVersion: 2, runId: run(0x22), hasDaily: true },
    ];
    expect(analyticsV2PriceDirtyOwnerDays({ current: current(16, 2), stale: [], rows,
      transitions: [{ transitionId: 1, fromKernel: 16, fromManifest: 1, toKernel: 16, toManifest: 2,
        compatible: proof.compatible, registryEqual: true }],
      coverage: proof.runs.map((entry) => ({ transitionId: 1, runId: entry.runId })) })).toEqual([]);
  });

  it("an added card under a new registry stales only owner-days with newly priced events; every other daily-valued row restamps", () => {
    // (16, 2) priced without card n; (16, 3) adds it under another registry.
    const added: AnalyticsV2KernelCardDiff = diffAnalyticsV2KernelCards([card("a", "1")], [card("a", "1"), card("n", "5")]);
    const newer = pricer({ m1: full(10, "a"), "new-model": full(7, "n") });
    const days = {
      "2026-09-01": [stored("m1", full(10, "a")), stored("m2", unpriced)],
      "2026-09-02": [stored("m1", full(10, "a")), stored("new-model", unpriced)],
      "2026-09-04": [stored("m2", unpriced)],
    };
    const proven = Object.entries(days).map(([day, events]) => ({ day, ...proveAnalyticsV2DayPrices(events, added, newer) }));
    expect(proven.map((entry) => [entry.day, entry.cause, entry.violation])).toEqual([
      ["2026-09-01", null, false], ["2026-09-02", ANALYTICS_V2_STALE_CAUSE.repriced, false], ["2026-09-04", null, false]]);
    const runId = run(0x162);
    const proof = analyticsV2PriceTransitionProof({ fromKernel: 16, fromManifest: 2, toKernel: 16, toManifest: 3,
      fromComputeSha256: hex("c"), toComputeSha256: hex("c"), diff: added, ownerDays: 4, events: 5, violation: false,
      runs: [{ runId, ownerDays: 4 }],
      stale: proven.filter((entry) => entry.cause !== null)
        .map((entry) => ({ ownerDigest: OWNER, day: entry.day, cause: entry.cause! })) });
    expect(proof).toMatchObject({ compatible: true, cardsAdded: 1, cardsRemoved: 0, cardsChanged: 0,
      stale: [{ ownerDigest: OWNER, day: "2026-09-02", cause: ANALYTICS_V2_STALE_CAUSE.repriced }] });
    const rows = [...Object.keys(days), "2026-09-03"].sort().map((day) =>
      // 09-03 was refused: no daily values, no price inputs.
      ({ ownerDigest: OWNER, day, kernelId: 16, manifestVersion: 2, runId, hasDaily: day !== "2026-09-03" }));
    expect(analyticsV2PriceDirtyOwnerDays({ current: current(16, 3), rows,
      transitions: [{ transitionId: 4, fromKernel: 16, fromManifest: 2, toKernel: 16, toManifest: 3,
        compatible: proof.compatible, registryEqual: false }],
      coverage: proof.runs.map((entry) => ({ transitionId: 4, runId: entry.runId })),
      stale: proof.stale.map((entry) => ({ transitionId: 4, ownerDigest: entry.ownerDigest, day: entry.day })) }))
      .toEqual([
        { ownerDigest: OWNER, day: "2026-09-01", cause: "registry" },
        { ownerDigest: OWNER, day: "2026-09-02", cause: "stale" },
        { ownerDigest: OWNER, day: "2026-09-04", cause: "registry" },
      ]);
  });

  it("refuses a run covered twice for one identity, coverage of a transition to another identity, and a row from a newer kernel", () => {
    const rows = [row(OWNER, "2026-09-02", 2)];
    const twice = [...transitions,
      { transitionId: 4, fromKernel: 2, fromManifest: 1, toKernel: 3, toManifest: 1, compatible: true, registryEqual: true }];
    const valid = { current: current(3), transitions: twice, coverage, stale, rows };
    expect(analyticsV2PriceDirtyOwnerDays(valid)).toEqual([{ ownerDigest: OWNER, day: "2026-09-02", cause: "stale" }]);
    for (const input of [
      // One run covered twice: by one transition, or by two to the same identity.
      { ...valid, coverage: [...coverage, coverage[1]!] },
      { ...valid, coverage: [...coverage, { transitionId: 4, runId: RUN_OF[2] }] },
      // Coverage by a transition to another identity, or by none.
      { ...valid, coverage: [...coverage, { transitionId: 3, runId: RUN_OF[1] }] },
      { ...valid, coverage: [...coverage, { transitionId: 9, runId: run(0x99) }] },
      // A row from a newer kernel, or a newer kernel on another manifest.
      { ...valid, rows: [{ ...row(OWNER, "2026-09-02", 2), kernelId: 4, runId: run(0x14) }] },
      { ...valid, rows: [{ ...row(OWNER, "2026-09-02", 2), kernelId: 4, manifestVersion: 2, runId: run(0x14) }] },
      // A covered run whose rows are another identity than its transition proved (or the current one).
      { ...valid, rows: [{ ...row(OWNER, "2026-09-02", 2), manifestVersion: 2 }] },
      { ...valid, rows: [{ ...row(OWNER, "2026-09-02", 2), kernelId: 1 }] },
      { ...valid, rows: [{ ...row(OWNER, "2026-09-02", 3), runId: RUN_OF[2] }] },
      { ...valid, rows: [{ ...row(OTHER, "2026-09-02", null), runId: RUN_OF[2] }] },
      // Malformed identities, transitions, coverage, stale entries and rows.
      { ...valid, current: current(3, 0) },
      { ...valid, current: null as unknown as { kernelId: number; manifestVersion: number } },
      { ...valid, transitions: [{ ...twice[1]!, transitionId: 0 }] },
      { ...valid, transitions: [{ ...twice[1]!, fromManifest: 2, toManifest: 2, fromKernel: 3 }] },
      { ...valid, transitions: [twice[0]!, { ...twice[1]!, transitionId: 1 }] },
      { ...valid, coverage: [{ transitionId: 2, runId: RUN_OF[2].toUpperCase() }] },
      { ...valid, stale: [{ transitionId: 2, ownerDigest: OWNER, day: "2026-9-2" }] },
      { ...valid, stale: [{ transitionId: 2, ownerDigest: hex("a").toUpperCase(), day: "2026-09-02" }] },
      { ...valid, rows: [{ ...row(OWNER, "2026-09-02", 2), runId: "run-2" }] },
      { ...valid, rows: [{ ...row(OWNER, "2026-09-02", 2), manifestVersion: 0 }] },
      { ...valid, coverage: undefined as unknown as typeof coverage },
    ]) {
      expect(() => analyticsV2PriceDirtyOwnerDays(input)).toThrow(refused);
    }
  });

  it("a window's price-basis digest moves with exactly the days whose basis changed", async () => {
    const days = [{ day: "2026-09-01", basisSha256: hex("a") }, { day: "2026-09-02", basisSha256: null },
      { day: "2026-09-03", basisSha256: hex("b") }];
    const digest = await analyticsV2WindowPriceBasisSha256(days);
    expect(await analyticsV2WindowPriceBasisSha256([...days].reverse())).toBe(digest);
    expect(await analyticsV2WindowPriceBasisSha256([days[0]!, days[1]!, { ...days[2]!, basisSha256: hex("c") }]))
      .not.toBe(digest);
    // No price row is not an empty basis.
    expect(await analyticsV2WindowPriceBasisSha256([days[0]!, { ...days[1]!, basisSha256: hex("e") }, days[2]!]))
      .not.toBe(digest);
    await expect(analyticsV2WindowPriceBasisSha256([days[0]!, days[0]!])).rejects.toThrow(refused);
  });

  it("the bundle's own cards diff to nothing", async () => {
    const { cards } = await analyticsV2KernelPriceCards();
    const diff = diffAnalyticsV2KernelCards(cards, cards);
    expect([diff.added.length, diff.removed.length, diff.changed.length, diff.unchanged.size]).toEqual([0, 0, 0, cards.length]);
  });
});
