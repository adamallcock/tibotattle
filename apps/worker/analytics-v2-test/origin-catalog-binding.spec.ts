// U1 (S-ORIGIN Phase A): the origin catalog binding's state machine with an
// injected read, clock and timers. Every manifest is the committed manifest 2
// or a synthetic in-memory variant of it; no database, network or key is used.
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { CatalogStoreError } from "../src/catalog-store-read";
import { CatalogManifestError, type CatalogManifest } from "../src/catalog-manifest";
import { PostgresStorageError } from "../src/postgres-client";
import {
  COMPILED_ORIGIN_PUBLIC_NAMES,
  COMPILED_SPEND_IDENTITY,
  OriginCatalogError,
  deriveOriginCatalogView,
  originCatalogSnapshot,
  type OriginCatalogSnapshot,
  type OriginManifestSelection,
} from "../src/analytics-v2/origin-catalog";
import {
  ORIGIN_CATALOG_MAX_STALE_MS,
  ORIGIN_CATALOG_MIN_KICK_MS,
  ORIGIN_CATALOG_REFRESH_INTERVAL_MS,
  ORIGIN_CATALOG_RETRY_MS,
  classifyOriginCatalogError,
  createOriginCatalogBinding,
  type OriginCatalogRead,
  type OriginCatalogReadResult,
  type OriginSelectionIdentity,
} from "../src/analytics-v2/origin-catalog-binding";
import { compiledCurrentPublicModelMetadataOrNull } from "../src/analytics-v2/public-model-metadata-current";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
// Use a synthetic version-2 copy of the current reviewed baseline for state-machine tests.
const BASE_MANIFEST: CatalogManifest = JSON.parse(readFileSync(resolve(ROOT, "../../config/catalog/published/manifest-0003.payload.json"), "utf8"));
BASE_MANIFEST.version = 2;
const BASE_DIGEST = "d".repeat(64);
const SYNTHETIC_REGISTRY = "e".repeat(64);
const SYNTHETIC_DIGEST = "d".repeat(64);
const ZETA = "gpt-origin-zeta";
const T0 = Date.parse("2026-10-11T00:00:00.000Z");

const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value));

function baselineSelection(): OriginManifestSelection {
  return { manifestVersion: 2, manifestDigest: BASE_DIGEST,
    registrySha256: BASE_MANIFEST.compat.registrySha256, manifest: clone(BASE_MANIFEST) };
}

/** A model-adding successor of manifest 2 (synthetic, never signed): a new registry, a new pinned model. */
function modelAddingSelection(version = 3): OriginManifestSelection {
  const manifest = clone(BASE_MANIFEST) as CatalogManifest & { display: { publicPins: { modelId: string; family: string }[] } };
  manifest.version = version;
  manifest.compat.registrySha256 = SYNTHETIC_REGISTRY;
  manifest.models.push({ id: ZETA, label: "GPT Origin Zeta", provider: "openai_codex", allowanceTrack: "primary",
    pricingStatus: "published", priceModelId: ZETA, hidden: false });
  manifest.display.publicPins.push({ modelId: ZETA, family: "zeta" });
  return { manifestVersion: version, manifestDigest: SYNTHETIC_DIGEST, registrySha256: SYNTHETIC_REGISTRY, manifest };
}

function identity(overrides: Partial<OriginSelectionIdentity> = {}): OriginSelectionIdentity {
  return { tablesPresent: true, pinEventNo: null, pin: { mode: "latest_verified", version: null },
    manifestVersion: 1, manifestDigest: null, ...overrides };
}

const pinned = (version: number, digest: string | null, eventNo: number) => identity({
  pinEventNo: eventNo, pin: { mode: "pinned", version }, manifestVersion: version, manifestDigest: digest });

function compiledResult(id = identity()): OriginCatalogReadResult {
  return { kind: "selection", identity: id, selection: null };
}

function manifestResult(selection: OriginManifestSelection, eventNo = 1): OriginCatalogReadResult {
  return { kind: "selection", identity: pinned(selection.manifestVersion, selection.manifestDigest, eventNo), selection };
}

interface FakeTimer { callback: () => void; ms: number; unrefed: boolean; cleared: boolean; fired: boolean; unref(): void }

/** Manual timers and clock: nothing fires unless a test fires it. */
function harness(reads: (OriginCatalogReadResult | Error | (() => Promise<OriginCatalogReadResult>))[]) {
  let now = T0;
  const timers: FakeTimer[] = [];
  const calls: { nowMs: number; previous: OriginSelectionIdentity | null }[] = [];
  const lines: string[] = [];
  const read: OriginCatalogRead = async (input) => {
    calls.push(input);
    const next = reads.shift();
    if (next === undefined) throw new Error("unexpected read");
    if (next instanceof Error) throw next;
    if (typeof next === "function") return next();
    return next;
  };
  const binding = createOriginCatalogBinding({
    read,
    clock: () => now,
    setTimer: (callback, ms) => {
      const timer: FakeTimer = { callback, ms, unrefed: false, cleared: false, fired: false,
        unref() { timer.unrefed = true; } };
      timers.push(timer);
      return timer;
    },
    clearTimer: (handle) => { (handle as FakeTimer).cleared = true; },
    onTransition: (line) => lines.push(line),
  });
  return {
    binding, calls, lines, timers, reads,
    advance(ms: number) { now += ms; },
    now: () => now,
    live: () => timers.filter((timer) => !timer.cleared && !timer.fired),
    async fire(timer: FakeTimer) { timer.fired = true; timer.callback(); await flush(); },
  };
}

/** Let every pending promise reaction run (setImmediate runs after the microtask queue drains). */
async function flush(): Promise<void> {
  await new Promise<void>((resolveFlush) => setImmediate(resolveFlush));
}

function deferred<T>() {
  let resolveValue!: (value: T) => void;
  const promise = new Promise<T>((resolvePromise) => { resolveValue = resolvePromise; });
  return { promise, resolve: resolveValue };
}

/** Every value reachable from a snapshot, Sets included. */
function walk(value: unknown, visit: (key: string, value: unknown) => void, seen = new Set<unknown>()): void {
  if (value === null || typeof value !== "object" || seen.has(value)) return;
  seen.add(value);
  if (value instanceof Set) { for (const entry of value) walk(entry, visit, seen); return; }
  for (const [key, entry] of Object.entries(value)) { visit(key, entry); walk(entry, visit, seen); }
}

describe("U1 origin catalog binding", () => {
  it("1: no tables or a compiled selection binds the compiled snapshot", async () => {
    for (const id of [identity({ tablesPresent: false }), identity()]) {
      const h = harness([compiledResult(id)]);
      const snapshot = await h.binding.start();
      expect(snapshot.status).toBe("compiled");
      expect(snapshot.effectiveVersion).toBe(1);
      expect(snapshot.current).toBeNull();
      expect(snapshot.spendIdentity).toEqual(COMPILED_SPEND_IDENTITY);
      expect(snapshot.publicNames).toBe(COMPILED_ORIGIN_PUBLIC_NAMES);
      expect(snapshot.pin).toEqual({ mode: "latest_verified", version: null });
      expect([snapshot.code, snapshot.stale, snapshot.readStartedAtMs]).toEqual([null, false, T0]);
      h.binding.close();
    }
  });

  it("2: a pin resolving to version 1 is compiled and no manifest is ever derived (D2)", async () => {
    const h = harness([compiledResult(pinned(1, null, 3))]);
    const snapshot = await h.binding.start();
    expect([snapshot.status, snapshot.effectiveVersion, snapshot.current]).toEqual(["compiled", 1, null]);
    expect(snapshot.pin).toEqual({ mode: "pinned", version: 1 });
    // Version 1 is never a manifest: neither the snapshot nor the view derives one.
    const v1 = { ...baselineSelection(), manifestVersion: 1, manifest: { ...clone(BASE_MANIFEST), version: 1 } };
    expect(() => deriveOriginCatalogView(v1)).toThrow(OriginCatalogError);
    expect(() => originCatalogSnapshot({ identity: { pin: null, manifestVersion: 1 }, selection: baselineSelection(),
      readStartedAtMs: T0 })).toThrow(/ORIGIN_CATALOG_READ_FAILED/u);
    expect(() => originCatalogSnapshot({ identity: { pin: null, manifestVersion: 2 }, selection: null,
      readStartedAtMs: T0 })).toThrow(/ORIGIN_CATALOG_READ_FAILED/u);
    h.binding.close();
  });

  it("3: a manifest-2 selection binds with the compiled registry, a byte-equal roster and compiledEquivalent", async () => {
    const h = harness([manifestResult(baselineSelection())]);
    const snapshot = await h.binding.start();
    expect([snapshot.status, snapshot.effectiveVersion]).toEqual(["bound", 2]);
    expect(snapshot.spendIdentity).toEqual(COMPILED_SPEND_IDENTITY);
    const view = snapshot.current!;
    expect(view.digest).toBe(BASE_DIGEST);
    expect(JSON.stringify(view.roster)).toBe(JSON.stringify(compiledCurrentPublicModelMetadataOrNull()));
    expect([view.compiledPreviewEquivalent, view.compiledEquivalent, view.rosterCode]).toEqual([true, true, null]);
    expect([...view.publicNames.models]).toEqual([...COMPILED_ORIGIN_PUBLIC_NAMES.models]);
    expect([...view.publicNames.providers]).toEqual([...COMPILED_ORIGIN_PUBLIC_NAMES.providers]);
    expect(view.codexModelIds.size).toBe(BASE_MANIFEST.models.filter((model) => model.provider === "openai_codex").length);
    h.binding.close();
  });

  it("4: a model-adding manifest binds with a new registry, adds public names and Codex ids, and is not compiled-equivalent", async () => {
    const h = harness([manifestResult(modelAddingSelection())]);
    const snapshot = await h.binding.start();
    expect([snapshot.status, snapshot.effectiveVersion]).toEqual(["bound", 3]);
    expect(snapshot.spendIdentity).toEqual({ registrySha256: SYNTHETIC_REGISTRY,
      pricingMethodVersion: COMPILED_SPEND_IDENTITY.pricingMethodVersion });
    const view = snapshot.current!;
    expect(view.publicNames.models.has(ZETA)).toBe(true);
    expect(COMPILED_ORIGIN_PUBLIC_NAMES.models.has(ZETA)).toBe(false);
    expect(view.codexModelIds.has(ZETA)).toBe(true);
    expect([view.compiledPreviewEquivalent, view.compiledEquivalent]).toEqual([false, false]);
    expect(view.roster!.at(-1)).toEqual({ id: ZETA, label: "GPT Origin Zeta", family: "zeta", order: 12 });
    h.binding.close();
  });

  it("5: integrity faults drop to compiled_fault immediately with their closed code", async () => {
    const cases: [Error, string][] = [
      ...(["CATALOG_STORE_TAMPERED", "CATALOG_STORE_KEY_UNTRUSTED", "CATALOG_PIN_NOT_ACTIVE",
        "CATALOG_STORE_ARGUMENT_INVALID", "CATALOG_STORE_VERSION_UNKNOWN", "CATALOG_STORE_SCHEMA_UNSUPPORTED"] as const)
        .map((code): [Error, string] => [new CatalogStoreError(code), code]),
      [new CatalogStoreError("CATALOG_BASELINE_MISMATCH"), "ORIGIN_CATALOG_READ_FAILED"],
      [new CatalogManifestError("CATALOG_SIGNATURE_INVALID"), "ORIGIN_CATALOG_READ_FAILED"],
      [new TypeError("synthetic programming error"), "ORIGIN_CATALOG_READ_FAILED"],
      [new OriginCatalogError("ORIGIN_CATALOG_READ_FAILED"), "ORIGIN_CATALOG_READ_FAILED"],
    ];
    for (const [error, code] of cases) {
      expect(classifyOriginCatalogError(error)).toEqual({ transient: false, code });
      const h = harness([manifestResult(baselineSelection()), error]);
      await h.binding.start();
      const fault = await h.binding.refresh();
      expect([fault.status, fault.code, fault.stale, fault.current, fault.effectiveVersion])
        .toEqual(["compiled_fault", code, false, null, 1]);
      expect(fault.publicNames).toBe(COMPILED_ORIGIN_PUBLIC_NAMES);
      expect(fault.readStartedAtMs).toBeNull();
      h.binding.close();
    }
    // A store code that is never thrown today is still classified, as transient.
    expect(classifyOriginCatalogError(new CatalogStoreError("CATALOG_STORE_UNAVAILABLE")))
      .toEqual({ transient: true, code: "ORIGIN_CATALOG_STORE_UNAVAILABLE" });
  });

  it("6: a real PostgresStorageError keeps the last snapshot as stale, logs once, and faults after the stale cap", async () => {
    for (const code of ["unavailable", "timeout", "conflict", "invalid"] as const) {
      const error = new PostgresStorageError(code, "analytics_v2.origin_catalog.read");
      expect(classifyOriginCatalogError(error)).toEqual({ transient: true, code: "ORIGIN_CATALOG_STORE_UNAVAILABLE" });
      const h = harness([manifestResult(baselineSelection()), error, error, error, manifestResult(baselineSelection())]);
      const bound = await h.binding.start();
      const linesBefore = h.lines.length;
      h.advance(1_000);
      const stale = await h.binding.refresh();
      expect([stale.status, stale.stale, stale.staleSinceMs, stale.code]).toEqual(["bound", true, T0 + 1_000,
        "ORIGIN_CATALOG_STORE_UNAVAILABLE"]);
      expect(stale.current).toBe(bound.current);
      expect(h.lines.length).toBe(linesBefore + 1);
      h.advance(ORIGIN_CATALOG_MAX_STALE_MS - 1);
      const stillStale = await h.binding.refresh();
      expect([stillStale.status, stillStale.stale, stillStale.staleSinceMs]).toEqual(["bound", true, T0 + 1_000]);
      expect(h.lines.length).toBe(linesBefore + 1);
      h.advance(1);
      const fault = await h.binding.refresh();
      expect([fault.status, fault.code, fault.stale]).toEqual(["compiled_fault", "ORIGIN_CATALOG_STORE_UNAVAILABLE", false]);
      // After a fault the next read is a full read (no previous identity), and recovery clears it.
      const recovered = await h.binding.refresh();
      expect(h.calls.at(-1)!.previous).toBeNull();
      expect([recovered.status, recovered.stale, recovered.code]).toEqual(["bound", false, null]);
      h.binding.close();
    }
    // Recovery from stale without a fault clears stale too.
    const h = harness([compiledResult(), new PostgresStorageError("timeout", "x"),
      { kind: "unchanged", identity: identity() }]);
    await h.binding.start();
    expect((await h.binding.refresh()).stale).toBe(true);
    const clear = await h.binding.refresh();
    expect([clear.status, clear.stale, clear.staleSinceMs, clear.code]).toEqual(["compiled", false, null, null]);
    h.binding.close();
  });

  it("7: a startup failure starts in compiled_fault, start never throws, and the next refresh recovers", async () => {
    const h = harness([new PostgresStorageError("unavailable", "x"), compiledResult()]);
    expect(h.binding.snapshot().status).toBe("compiled_fault");
    expect(h.binding.snapshot().code).toBe("ORIGIN_CATALOG_NOT_READ");
    const failed = await h.binding.start();
    expect([failed.status, failed.code]).toEqual(["compiled_fault", "ORIGIN_CATALOG_STORE_UNAVAILABLE"]);
    expect((await h.binding.refresh()).status).toBe("compiled");
    h.binding.close();
    // A read that outlives the startup deadline: start returns at the deadline and the read swaps in later.
    const slow = deferred<OriginCatalogReadResult>();
    const late = harness([() => slow.promise]);
    const started = late.binding.start({ deadlineMs: 50 });
    await flush();
    const deadline = late.live().find((timer) => timer.ms === 50)!;
    expect(deadline.unrefed).toBe(true);
    await late.fire(deadline);
    const atDeadline = await started;
    expect([atDeadline.status, atDeadline.code]).toEqual(["compiled_fault", "ORIGIN_CATALOG_NOT_READ"]);
    slow.resolve(compiledResult());
    await flush();
    expect(late.binding.snapshot().status).toBe("compiled");
    late.binding.close();
    // A read that throws synchronously inside the promise chain still never rejects start.
    const broken = createOriginCatalogBinding({ read: () => { throw new Error("synchronous"); },
      setTimer: () => null, clearTimer: () => {} });
    await expect(broken.start()).resolves.toMatchObject({ status: "compiled_fault", code: "ORIGIN_CATALOG_READ_FAILED" });
    broken.close();
  });

  it("8: an unchanged identity skips selection and derivation", async () => {
    const first = manifestResult(baselineSelection(), 4);
    const h = harness([first, { kind: "unchanged", identity: first.identity }]);
    const bound = await h.binding.start();
    expect(h.calls[0]!.previous).toBeNull();
    h.advance(5_000);
    const again = await h.binding.refresh();
    expect(h.calls[1]!.previous).toEqual(first.identity);
    expect(again.current).toBe(bound.current);
    expect(again.readStartedAtMs).toBe(T0 + 5_000);
    // An unchanged answer for a different identity than the one held is a read fault.
    const odd = harness([first, { kind: "unchanged", identity: pinned(2, SYNTHETIC_DIGEST, 9) }]);
    await odd.binding.start();
    expect((await odd.binding.refresh()).code).toBe("ORIGIN_CATALOG_READ_FAILED");
    h.binding.close();
    odd.binding.close();
  });

  it("9: refreshes are single-flight; snapshot and requestRefresh kicks are rate-limited; close discards late results; timers are unref'd", async () => {
    const gate = deferred<OriginCatalogReadResult>();
    const h = harness([() => gate.promise, compiledResult(), compiledResult(), compiledResult(), compiledResult()]);
    const one = h.binding.refresh();
    const two = h.binding.refresh();
    expect(two).toBe(one);
    h.binding.requestRefresh();
    expect(h.binding.snapshot().code).toBe("ORIGIN_CATALOG_NOT_READ");
    expect(h.calls).toHaveLength(1);
    gate.resolve(compiledResult());
    await one;
    expect(h.calls).toHaveLength(1);
    // The next refresh is scheduled at the interval, unref'd.
    let scheduled = h.live();
    expect(scheduled.map((timer) => [timer.ms, timer.unrefed])).toEqual([[ORIGIN_CATALOG_REFRESH_INTERVAL_MS, true]]);
    // snapshot() kicks only once the interval has elapsed since the last attempt.
    h.advance(ORIGIN_CATALOG_REFRESH_INTERVAL_MS - 1);
    h.binding.snapshot();
    await flush();
    expect(h.calls).toHaveLength(1);
    h.advance(1);
    h.binding.snapshot();
    await flush();
    expect(h.calls).toHaveLength(2);
    // requestRefresh: at most once per ORIGIN_CATALOG_MIN_KICK_MS.
    h.binding.requestRefresh();
    await flush();
    h.binding.requestRefresh();
    await flush();
    expect(h.calls).toHaveLength(3);
    h.advance(ORIGIN_CATALOG_MIN_KICK_MS);
    h.binding.requestRefresh();
    await flush();
    expect(h.calls).toHaveLength(4);
    // The scheduled timer fires a refresh.
    scheduled = h.live();
    expect(scheduled).toHaveLength(1);
    await h.fire(scheduled[0]!);
    expect(h.calls).toHaveLength(5);
    // A result arriving after close is discarded, and nothing is rescheduled.
    const late = deferred<OriginCatalogReadResult>();
    const closing = harness([() => late.promise]);
    const pending = closing.binding.refresh();
    closing.binding.close();
    late.resolve(manifestResult(baselineSelection()));
    await pending;
    expect(closing.binding.snapshot().status).toBe("compiled_fault");
    expect(closing.live()).toEqual([]);
    expect(closing.lines).toEqual([]);
    h.binding.close();
    expect(h.live()).toEqual([]);
  });

  it("9b: after a failure the retries wait 15 s, then 60 s, then the interval; a success resets them", async () => {
    const error = new PostgresStorageError("unavailable", "x");
    const h = harness([error, error, error, compiledResult()]);
    await h.binding.start();
    const delays: number[] = [];
    for (let index = 0; index < 3; index += 1) {
      const [timer] = h.live();
      delays.push(timer!.ms);
      await h.fire(timer!);
    }
    expect(delays).toEqual([...ORIGIN_CATALOG_RETRY_MS, ORIGIN_CATALOG_REFRESH_INTERVAL_MS]);
    expect(h.binding.snapshot().status).toBe("compiled");
    expect(h.live().map((timer) => timer.ms)).toEqual([ORIGIN_CATALOG_REFRESH_INTERVAL_MS]);
    h.binding.close();
  });

  it("10: snapshots are frozen and swapped atomically; at most one view is held and no manifest, card or model array is retained", async () => {
    const h = harness([manifestResult(baselineSelection()), manifestResult(modelAddingSelection(), 2)]);
    const first = await h.binding.start();
    const second = await h.binding.refresh();
    expect(first).not.toBe(second);
    expect(first.current!.version).toBe(2);
    expect(second.current!.version).toBe(3);
    for (const snapshot of [first, second]) {
      expect(Object.isFrozen(snapshot)).toBe(true);
      expect(Object.isFrozen(snapshot.current)).toBe(true);
      expect(Object.isFrozen(snapshot.current!.roster)).toBe(true);
      expect(Object.isFrozen(snapshot.current!.spendIdentity)).toBe(true);
      expect(Object.isFrozen(snapshot.publicNames)).toBe(true);
      const keys = new Set<string>();
      walk(snapshot, (key) => keys.add(key));
      // Model rows carry allowanceTrack/priceModelId and cards components; names are plain Set strings.
      for (const forbidden of ["manifest", "priceCards", "retractions", "display", "compat", "verified",
        "payloadText", "envelopeText", "priceModelId", "components"]) {
        expect(keys.has(forbidden), forbidden).toBe(false);
      }
      expect(Object.isFrozen(snapshot.current!.allowanceCatalog.models)).toBe(true);
      expect(snapshot.current!.allowanceCatalog.models.every(Object.isFrozen)).toBe(true);
      for (const names of [snapshot.publicNames.models, snapshot.publicNames.providers, snapshot.current!.codexModelIds]) {
        expect(() => (names as Set<string>).add("synthetic-added")).toThrow(/ORIGIN_CATALOG_NAMES_SEALED/u);
        expect(() => (names as Set<string>).delete("unknown")).toThrow(/ORIGIN_CATALOG_NAMES_SEALED/u);
        expect(() => (names as Set<string>).clear()).toThrow(/ORIGIN_CATALOG_NAMES_SEALED/u);
      }
    }
    expect(h.binding.snapshot()).toBe(second);
    h.binding.close();
  });

  it("11: log lines appear only on transitions and contain closed codes and integers only", async () => {
    const error = new PostgresStorageError("unavailable", "x");
    const first = manifestResult(baselineSelection(), 2);
    const h = harness([first, { kind: "unchanged", identity: first.identity }, error, error,
      manifestResult(modelAddingSelection(), 3), new CatalogStoreError("CATALOG_STORE_TAMPERED"), compiledResult()]);
    await h.binding.start();
    for (let index = 0; index < 6; index += 1) await h.binding.refresh();
    const parsed = h.lines.map((line) => JSON.parse(line));
    expect(parsed.map((line) => [line.status, line.code, line.version, line.stale])).toEqual([
      ["bound", null, 2, false],
      ["bound", "ORIGIN_CATALOG_STORE_UNAVAILABLE", 2, true],
      ["bound", null, 3, false],
      ["compiled_fault", "CATALOG_STORE_TAMPERED", 1, false],
      ["compiled", null, 1, false],
    ]);
    const ids = [...BASE_MANIFEST.models.map((model) => model.id), ZETA];
    for (const line of h.lines) {
      expect(Object.keys(JSON.parse(line))).toEqual(["event", "status", "code", "pinMode", "pinVersion", "version", "stale"]);
      expect(JSON.parse(line).event).toBe("origin_catalog_binding");
      expect(/[0-9a-f]{64}/u.test(line)).toBe(false);
      for (const id of ids) expect(line.includes(id), id).toBe(false);
    }
    // A throwing log sink never changes the binding.
    const throwing = createOriginCatalogBinding({ read: async () => compiledResult(), setTimer: () => null,
      clearTimer: () => {}, onTransition: () => { throw new Error("sink down"); } });
    expect((await throwing.start()).status).toBe("compiled");
    throwing.close();
  });

  it("options are validated at construction", () => {
    for (const options of [null, {}, { read: 1 }, { read: async () => compiledResult(), clock: 1 },
      { read: async () => compiledResult(), intervalMs: 0 }, { read: async () => compiledResult(), onTransition: "x" }]) {
      expect(() => createOriginCatalogBinding(options as never)).toThrow(/ORIGIN_CATALOG_BINDING_OPTIONS_INVALID/u);
    }
    const binding = createOriginCatalogBinding({ read: async () => compiledResult(),
      setTimer: () => null, clearTimer: () => {} });
    const snapshot: OriginCatalogSnapshot = binding.snapshot();
    expect([snapshot.status, snapshot.code]).toEqual(["compiled_fault", "ORIGIN_CATALOG_NOT_READ"]);
    binding.close();
  });
});
