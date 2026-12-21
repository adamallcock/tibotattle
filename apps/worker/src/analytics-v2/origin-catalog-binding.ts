/**
 * The origin's catalog binding (S-ORIGIN Phase A): a long-lived, in-memory
 * snapshot of the pinned catalog that the public community-daily route reads
 * once per request.
 *
 * READ. One bounded REPEATABLE READ, READ ONLY transaction per refresh: the
 * cheap selection identity (pin row and version columns, no envelope) and,
 * only when that identity changed, the full D2 selection, which re-verifies a
 * version >= 2 envelope against the code-pinned keys of the host's channel.
 * A pin that resolves to version 1, or to nothing active, is the compiled
 * catalog; the stored version-1 row is never parsed. Skipping re-verification
 * for an unchanged identity is sound: the stored digest is CHECK-bound to the
 * payload bytes, rows are append-only, and the trusted keys are code (a key
 * change is a new image, and a new image starts with a full read).
 *
 * STATE MACHINE (decision record 2026-10-11 origin catalog binding):
 * - start: compiled_fault / ORIGIN_CATALOG_NOT_READ, until the first read;
 * - a read: compiled or bound, never stale;
 * - a transient failure (any PostgresStorageError): the last view is kept
 *   and marked stale; after ORIGIN_CATALOG_MAX_STALE_MS of staleness it drops
 *   to compiled_fault / ORIGIN_CATALOG_STORE_UNAVAILABLE;
 * - an integrity failure (a closed store code, a contract or programming
 *   error): compiled_fault with its code, at once. Never a fallback to an
 *   older manifest.
 * Refreshes are single-flight, run every ORIGIN_CATALOG_REFRESH_INTERVAL_MS
 * (15 s, then 60 s, then the interval after a failure), on a request when the
 * interval has elapsed, and on a rate-limited kick from the route when it
 * meets a stamp newer than its snapshot. Timers never hold the process open.
 *
 * LOG. One line per transition (status, code, effective version, pin or
 * stale changed), closed codes and integers only: never a digest, a name, an
 * id list or SQL.
 */
import { CatalogStoreError, readCatalogSelection, readCatalogSelectionIdentity } from "../catalog-store-read";
import type { CatalogSelectionIdentity } from "../catalog-store-read";
import { CatalogManifestError, type CatalogTrustedKey } from "../catalog-manifest";
import { catalogTrustedKeys, type CatalogKeyChannel } from "../catalog-manifest-keys";
import { PostgresStorageError, quotePostgresIdentifier, withPostgresRead, type PostgresPool } from "../postgres-client";
import {
  OriginCatalogError,
  compiledFaultSnapshot,
  originCatalogSnapshot,
  type OriginCatalogCode,
  type OriginCatalogSnapshot,
  type OriginManifestSelection,
} from "./origin-catalog";

export const ORIGIN_CATALOG_REFRESH_INTERVAL_MS = 300_000;
export const ORIGIN_CATALOG_STARTUP_DEADLINE_MS = 10_000;
/** After a failure: the first retry, then the second; later retries wait the interval. */
export const ORIGIN_CATALOG_RETRY_MS: readonly number[] = Object.freeze([15_000, 60_000]);
export const ORIGIN_CATALOG_MAX_STALE_MS = 1_800_000;
export const ORIGIN_CATALOG_MIN_KICK_MS = 15_000;
export const ORIGIN_CATALOG_READ_OPERATION = "analytics_v2.origin_catalog.read" as const;
export const ORIGIN_CATALOG_READ_STATEMENT_TIMEOUT_MS = 5_000;
export const ORIGIN_CATALOG_READ_LOCK_TIMEOUT_MS = 1_000;
export const ORIGIN_CATALOG_TRANSITION_EVENT = "origin_catalog_binding" as const;

/** The selection identity fields a refresh compares (the store's cheap identity). */
export type OriginSelectionIdentity = Pick<CatalogSelectionIdentity,
  "tablesPresent" | "pinEventNo" | "pin" | "manifestVersion" | "manifestDigest">;

export type OriginCatalogReadResult =
  | { readonly kind: "unchanged"; readonly identity: OriginSelectionIdentity }
  /** `selection` null: the store resolved the compiled catalog. */
  | { readonly kind: "selection"; readonly identity: OriginSelectionIdentity;
      readonly selection: OriginManifestSelection | null };

export type OriginCatalogRead = (input: {
  readonly nowMs: number;
  readonly previous: OriginSelectionIdentity | null;
}) => Promise<OriginCatalogReadResult>;

export function sameSelectionIdentity(left: OriginSelectionIdentity, right: OriginSelectionIdentity): boolean {
  return left.tablesPresent === right.tablesPresent && left.pinEventNo === right.pinEventNo
    && left.pin.mode === right.pin.mode && left.pin.version === right.pin.version
    && left.manifestVersion === right.manifestVersion && left.manifestDigest === right.manifestDigest;
}

const INTEGRITY_STORE_CODES: readonly OriginCatalogCode[] = Object.freeze([
  "CATALOG_STORE_TAMPERED",
  "CATALOG_STORE_KEY_UNTRUSTED",
  "CATALOG_PIN_NOT_ACTIVE",
  "CATALOG_STORE_ARGUMENT_INVALID",
  "CATALOG_STORE_VERSION_UNKNOWN",
  "CATALOG_STORE_SCHEMA_UNSUPPORTED",
]);

/**
 * By class, never by an assumed code: a database fault is transient; a closed
 * store refusal is an integrity fault with its own code; anything else (a
 * contract error, an inconsistency, a programming error) is an integrity
 * fault ORIGIN_CATALOG_READ_FAILED.
 */
export function classifyOriginCatalogError(error: unknown): { readonly transient: boolean; readonly code: OriginCatalogCode } {
  if (error instanceof PostgresStorageError) return { transient: true, code: "ORIGIN_CATALOG_STORE_UNAVAILABLE" };
  if (error instanceof CatalogStoreError) {
    if (error.code === "CATALOG_STORE_UNAVAILABLE") return { transient: true, code: "ORIGIN_CATALOG_STORE_UNAVAILABLE" };
    const code = INTEGRITY_STORE_CODES.find((candidate) => candidate === error.code);
    return { transient: false, code: code ?? "ORIGIN_CATALOG_READ_FAILED" };
  }
  if (error instanceof OriginCatalogError) return { transient: false, code: error.code };
  return { transient: false, code: "ORIGIN_CATALOG_READ_FAILED" };
}

export interface OriginCatalogBinding {
  /** Non-blocking; kicks a single-flight refresh once the interval has elapsed. */
  snapshot(): OriginCatalogSnapshot;
  /** Non-blocking kick, at most once per ORIGIN_CATALOG_MIN_KICK_MS. */
  requestRefresh(): void;
  /** Never rejects. */
  refresh(): Promise<OriginCatalogSnapshot>;
  /** Kicks the first read and waits for it or the deadline; never throws. */
  start(options?: { readonly deadlineMs?: number }): Promise<OriginCatalogSnapshot>;
  close(): void;
}

type TimerHandle = unknown;

function unrefTimer(handle: TimerHandle): void {
  const unref = (handle as { unref?: unknown } | null)?.unref;
  if (typeof unref === "function") unref.call(handle);
}

/** The closed transition line: codes and integers only. */
export function originCatalogTransitionLine(snapshot: OriginCatalogSnapshot): string {
  return JSON.stringify({
    event: ORIGIN_CATALOG_TRANSITION_EVENT,
    status: snapshot.status,
    code: snapshot.code,
    pinMode: snapshot.pin?.mode ?? null,
    pinVersion: snapshot.pin?.version ?? null,
    version: snapshot.effectiveVersion,
    stale: snapshot.stale,
  });
}

function transitionKey(snapshot: OriginCatalogSnapshot): string {
  return originCatalogTransitionLine(snapshot);
}

function nonNegativeInteger(value: unknown, fallback: number): number {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || (value as number) < 0) throw new TypeError("ORIGIN_CATALOG_BINDING_OPTIONS_INVALID");
  return value as number;
}

export function createOriginCatalogBinding(options: {
  readonly read: OriginCatalogRead;
  readonly clock?: () => number;
  readonly intervalMs?: number;
  readonly setTimer?: (callback: () => void, milliseconds: number) => TimerHandle;
  readonly clearTimer?: (handle: TimerHandle) => void;
  readonly onTransition?: (line: string) => void;
}): OriginCatalogBinding {
  if (options === null || typeof options !== "object" || typeof options.read !== "function"
      || (options.clock !== undefined && typeof options.clock !== "function")
      || (options.setTimer !== undefined && typeof options.setTimer !== "function")
      || (options.clearTimer !== undefined && typeof options.clearTimer !== "function")
      || (options.onTransition !== undefined && typeof options.onTransition !== "function")) {
    throw new TypeError("ORIGIN_CATALOG_BINDING_OPTIONS_INVALID");
  }
  const read = options.read;
  const clock = options.clock ?? Date.now;
  const intervalMs = nonNegativeInteger(options.intervalMs, ORIGIN_CATALOG_REFRESH_INTERVAL_MS);
  if (intervalMs < 1) throw new TypeError("ORIGIN_CATALOG_BINDING_OPTIONS_INVALID");
  const setTimer = options.setTimer ?? ((callback: () => void, milliseconds: number) => setTimeout(callback, milliseconds));
  const clearTimer = options.clearTimer ?? ((handle: TimerHandle) => clearTimeout(handle as Parameters<typeof clearTimeout>[0]));
  const onTransition = options.onTransition;

  let current: OriginCatalogSnapshot = compiledFaultSnapshot("ORIGIN_CATALOG_NOT_READ", null);
  let loggedKey = transitionKey(current);
  // The identity of the last successful read; null whenever the snapshot is a fault.
  let lastIdentity: OriginSelectionIdentity | null = null;
  let inFlight: Promise<OriginCatalogSnapshot> | null = null;
  let lastAttemptStartedAt: number | null = null;
  let lastKickAt: number | null = null;
  let consecutiveFailures = 0;
  let timer: TimerHandle | null = null;
  let closed = false;

  function now(): number {
    const value = clock();
    return Number.isSafeInteger(value) ? value : Date.now();
  }

  function swap(next: OriginCatalogSnapshot): void {
    current = next;
    const key = transitionKey(next);
    if (key === loggedKey) return;
    loggedKey = key;
    if (onTransition === undefined) return;
    try {
      onTransition(key);
    } catch {
      // A failing log sink never changes the binding.
    }
  }

  function cancelTimer(): void {
    if (timer === null) return;
    try { clearTimer(timer); } catch { /* the timer is dropped either way */ }
    timer = null;
  }

  function schedule(): void {
    cancelTimer();
    if (closed) return;
    const delay = consecutiveFailures === 0
      ? intervalMs
      : (ORIGIN_CATALOG_RETRY_MS[consecutiveFailures - 1] ?? intervalMs);
    try {
      const handle = setTimer(() => {
        timer = null;
        void refresh();
      }, delay);
      unrefTimer(handle);
      timer = handle;
    } catch {
      timer = null;
    }
  }

  function failed(error: unknown): OriginCatalogSnapshot {
    const { transient, code } = classifyOriginCatalogError(error);
    if (!transient) {
      lastIdentity = null;
      return compiledFaultSnapshot(code, current.pin);
    }
    if (current.status === "compiled_fault") {
      return current.code === code ? current : compiledFaultSnapshot(code, current.pin);
    }
    const at = now();
    if (!current.stale || current.staleSinceMs === null) {
      return Object.freeze({ ...current, stale: true, staleSinceMs: at, code });
    }
    if (at - current.staleSinceMs >= ORIGIN_CATALOG_MAX_STALE_MS) {
      lastIdentity = null;
      return compiledFaultSnapshot("ORIGIN_CATALOG_STORE_UNAVAILABLE", current.pin);
    }
    return current.code === code ? current : Object.freeze({ ...current, code });
  }

  function succeeded(result: OriginCatalogReadResult, startedAt: number): OriginCatalogSnapshot {
    if (result === null || typeof result !== "object" || result.identity === null
        || typeof result.identity !== "object") {
      throw new OriginCatalogError("ORIGIN_CATALOG_READ_FAILED");
    }
    if (result.kind === "unchanged") {
      if (lastIdentity === null || current.status === "compiled_fault" || !sameSelectionIdentity(result.identity, lastIdentity)) {
        throw new OriginCatalogError("ORIGIN_CATALOG_READ_FAILED");
      }
      return Object.freeze({ ...current, stale: false, staleSinceMs: null, code: null, readStartedAtMs: startedAt });
    }
    if (result.kind !== "selection") throw new OriginCatalogError("ORIGIN_CATALOG_READ_FAILED");
    const next = originCatalogSnapshot({
      identity: { pin: result.identity.pin, pinEventNo: result.identity.pinEventNo, manifestVersion: result.identity.manifestVersion },
      selection: result.selection,
      readStartedAtMs: startedAt,
    });
    lastIdentity = Object.freeze({
      tablesPresent: result.identity.tablesPresent,
      pinEventNo: result.identity.pinEventNo,
      pin: Object.freeze({ mode: result.identity.pin.mode, version: result.identity.pin.version }),
      manifestVersion: result.identity.manifestVersion,
      manifestDigest: result.identity.manifestDigest,
    });
    return next;
  }

  async function attempt(): Promise<OriginCatalogSnapshot> {
    const startedAt = now();
    lastAttemptStartedAt = startedAt;
    cancelTimer();
    let next: OriginCatalogSnapshot;
    let ok = false;
    try {
      const previous = current.status === "compiled" || current.status === "bound" ? lastIdentity : null;
      const result = await read({ nowMs: startedAt, previous });
      if (closed) return current;
      next = succeeded(result, startedAt);
      ok = true;
    } catch (error) {
      if (closed) return current;
      next = failed(error);
    }
    consecutiveFailures = ok ? 0 : consecutiveFailures + 1;
    swap(next);
    return current;
  }

  function refresh(): Promise<OriginCatalogSnapshot> {
    if (closed) return Promise.resolve(current);
    if (inFlight !== null) return inFlight;
    const running = attempt().catch(() => current).finally(() => {
      if (inFlight === running) inFlight = null;
      schedule();
    });
    inFlight = running;
    return running;
  }

  return Object.freeze({
    snapshot(): OriginCatalogSnapshot {
      if (!closed && inFlight === null
          && (lastAttemptStartedAt === null || now() - lastAttemptStartedAt >= intervalMs)) {
        void refresh();
      }
      return current;
    },
    requestRefresh(): void {
      if (closed) return;
      const at = now();
      if (lastKickAt !== null && at - lastKickAt < ORIGIN_CATALOG_MIN_KICK_MS) return;
      lastKickAt = at;
      void refresh();
    },
    refresh,
    async start(startOptions?: { readonly deadlineMs?: number }): Promise<OriginCatalogSnapshot> {
      let deadlineMs = ORIGIN_CATALOG_STARTUP_DEADLINE_MS;
      try {
        deadlineMs = nonNegativeInteger(startOptions?.deadlineMs, ORIGIN_CATALOG_STARTUP_DEADLINE_MS);
      } catch {
        deadlineMs = ORIGIN_CATALOG_STARTUP_DEADLINE_MS;
      }
      const pending = refresh();
      let deadline: TimerHandle | null = null;
      try {
        await Promise.race([pending, new Promise<void>((resolve) => {
          try {
            deadline = setTimer(resolve, deadlineMs);
            unrefTimer(deadline);
          } catch {
            resolve();
          }
        })]);
      } catch {
        // refresh never rejects; a failing timer only ends the wait.
      } finally {
        if (deadline !== null) {
          try { clearTimer(deadline); } catch { /* the deadline is dropped either way */ }
        }
      }
      return current;
    },
    close(): void {
      closed = true;
      cancelTimer();
    },
  });
}

/**
 * The pool read of the binding (section READ above) under an explicit trust
 * list. Production composes it only through createOriginCatalogBindingForPool,
 * which passes the code pins of the host's channel; tests inject synthetic
 * trust here, never through configuration.
 */
export function originCatalogPoolRead(options: {
  readonly pool: PostgresPool;
  readonly schema: string;
  readonly trustedKeys: readonly CatalogTrustedKey[];
}): OriginCatalogRead {
  if (options === null || typeof options !== "object" || options.pool === null || typeof options.pool !== "object"
      || typeof options.pool.connect !== "function" || !Array.isArray(options.trustedKeys)) {
    throw new TypeError("ORIGIN_CATALOG_BINDING_OPTIONS_INVALID");
  }
  const { pool, schema, trustedKeys } = options;
  quotePostgresIdentifier(schema);
  return ({ nowMs, previous }) => withPostgresRead(pool, async (client) => {
    const identity = await readCatalogSelectionIdentity({ client, schema, nowMs });
    if (previous !== null && sameSelectionIdentity(identity, previous)) {
      return { kind: "unchanged", identity } as const;
    }
    const selection = await readCatalogSelection({ client, schema, trustedKeys, nowMs });
    if (!sameSelectionIdentity(selection, identity)) throw new OriginCatalogError("ORIGIN_CATALOG_READ_FAILED");
    if (selection.source === "compiled") return { kind: "selection", identity, selection: null } as const;
    if (selection.verified === null || selection.manifestDigest === null || selection.registrySha256 === null) {
      throw new OriginCatalogError("ORIGIN_CATALOG_READ_FAILED");
    }
    return {
      kind: "selection",
      identity,
      selection: {
        manifestVersion: selection.manifestVersion,
        manifestDigest: selection.manifestDigest,
        registrySha256: selection.registrySha256,
        manifest: selection.verified.manifest,
      },
    } as const;
  }, {
    operation: ORIGIN_CATALOG_READ_OPERATION,
    statementTimeoutMilliseconds: ORIGIN_CATALOG_READ_STATEMENT_TIMEOUT_MS,
    lockTimeoutMilliseconds: ORIGIN_CATALOG_READ_LOCK_TIMEOUT_MS,
    preserveSafeError: (error) => (error instanceof CatalogStoreError || error instanceof CatalogManifestError
      || error instanceof OriginCatalogError ? error : null),
  });
}

/**
 * The production composition: the binding over the host's data pool, reading
 * the host's primary schema, trusting only the code pins of the host's key
 * channel (production or staging).
 */
export function createOriginCatalogBindingForPool(options: {
  readonly pool: PostgresPool;
  readonly schema: string;
  readonly channel: CatalogKeyChannel;
  readonly clock?: () => number;
  readonly onTransition?: (line: string) => void;
}): OriginCatalogBinding {
  if (options === null || typeof options !== "object") throw new TypeError("ORIGIN_CATALOG_BINDING_OPTIONS_INVALID");
  const read = originCatalogPoolRead({ pool: options.pool, schema: options.schema,
    trustedKeys: catalogTrustedKeys(options.channel) });
  return createOriginCatalogBinding({
    read,
    ...(options.clock === undefined ? {} : { clock: options.clock }),
    ...(options.onTransition === undefined ? {} : { onTransition: options.onTransition }),
  });
}
