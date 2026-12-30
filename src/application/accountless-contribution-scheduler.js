const POLICY = "accountless-opt-out-v1";
const INTERVAL = 4 * 60 * 60 * 1000;
const RETRY = 60 * 1000;
const MAX_PASS = 5 * 60 * 1000;
const FINISH_RESERVE_MS = 30_000;
const MAX_RETRY_AFTER = 7 * 24 * 60 * 60 * 1000;
const GENERATION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const utcDay = (value) => typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/u.test(value)
  && Number.isFinite(Date.parse(value + "T00:00:00.000Z"))
  && new Date(value + "T00:00:00.000Z").toISOString().slice(0, 10) === value;

function isHistoryHold(result) {
  const count = (value) => Number.isSafeInteger(value) && value >= 0;
  return result?.status === "partial" && result.failure?.code === "history_conflict"
    && result.failure.retryable === true && result.failure.deviceUnavailable === false
    && result.failure.retryAfterMilliseconds === null
    && count(result.daysTotal) && count(result.daysSynced) && count(result.daysPending)
    && result.daysPending > 0 && result.daysSynced + result.daysPending === result.daysTotal
    && result.acknowledgedThroughDay === null
    && (result.domainGenerationId === null
      || (typeof result.domainGenerationId === "string" && GENERATION_ID.test(result.domainGenerationId)))
    && (result.daysSynced === 0 || result.domainGenerationId !== null);
}
function untilAborted(operation, signal) {
  return new Promise((resolve, reject) => {
    const stop = () => reject(Object.assign(new Error("Contribution interrupted"), { retryable: true }));
    Promise.resolve(operation).then(resolve, reject).finally(() => signal.removeEventListener("abort", stop));
    if (signal.aborted) stop();
    else signal.addEventListener("abort", stop, { once: true });
  });
}

export function createAccountlessContributionScheduler({
  origin, readPreference, runner, onStatus = () => {}, onDiagnostics = () => {}, now = Date.now,
  setTimer = setTimeout, clearTimer = clearTimeout,
  intervalMilliseconds = INTERVAL, retryMilliseconds = RETRY,
  maximumPassMilliseconds = MAX_PASS,
} = {}) {
  if (typeof origin !== "string" || typeof readPreference !== "function"
      || typeof runner !== "function" || typeof onStatus !== "function"
      || typeof onDiagnostics !== "function"
      || typeof now !== "function" || typeof setTimer !== "function"
      || typeof clearTimer !== "function"
      || [intervalMilliseconds, retryMilliseconds, maximumPassMilliseconds]
        .some((value) => !Number.isSafeInteger(value) || value < 1 || value > INTERVAL)) {
    throw new TypeError("Invalid accountless scheduler configuration");
  }
  let started = false;
  let stopped = false;
  let timer = null;
  let pending = null;
  let abort = null;
  let generation = 0;
  let failures = 0;
  let rerun = false;
  let publicationPending = false;
  let lastAttemptAt = null;
  let lastSuccessfulSyncAt = null;
  let lastFailureCode = null;
  let status = Object.freeze({ state: "off", lastAcceptedAt: null, nextAttemptAt: null });
  const inspectDiagnostics = () => Object.freeze({
    state: status.state, lastAttemptAt, lastSuccessfulSyncAt,
    lastAcceptedAt: status.lastAcceptedAt, nextAttemptAt: status.nextAttemptAt, lastFailureCode,
  });
  const publish = (state, nextAttemptAt = null, accepted = false) => {
    status = Object.freeze({ state, nextAttemptAt,
      lastAcceptedAt: accepted ? new Date(now()).toISOString() : status.lastAcceptedAt });
    try { onStatus(status); } catch { /* Presentation cannot authorize work. */ }
    try {
      Promise.resolve(onDiagnostics(inspectDiagnostics())).catch(() => {});
    } catch { /* Diagnostics cannot authorize work. */ }
  };
  const clear = () => { if (timer !== null) clearTimer(timer); timer = null; };
  const schedule = (milliseconds) => {
    if (!started || stopped) return;
    clear();
    timer = setTimer(() => { timer = null; void run(); }, milliseconds);
    timer?.unref?.();
  };
  const notifyIndexPublished = () => {
    if (!started || stopped) return false;
    // Never override authorization or a server/backoff deadline. A running
    // pass may have captured the previous index, so retain one bounded rerun.
    if (pending !== null && ["uploading", "up_to_date", "pending", "history_hold"].includes(status.state)) {
      publicationPending = true;
      return true;
    }
    if (pending !== null || !["up_to_date", "pending", "history_hold"].includes(status.state)) return false;
    const next = now() + retryMilliseconds;
    const scheduled = Date.parse(status.nextAttemptAt ?? "");
    if (timer !== null && Number.isFinite(scheduled) && scheduled <= next) {
      if (status.state === "up_to_date") publish("pending", status.nextAttemptAt);
      return true;
    }
    publish(status.state === "history_hold" ? "history_hold" : "pending", new Date(next).toISOString());
    schedule(retryMilliseconds);
    return true;
  };
  async function run() {
    if (!started || stopped) return status;
    if (pending !== null) return pending;
    clear();
    const epoch = generation;
    const controller = new AbortController();
    abort = controller;
    // The five-minute watchdog includes preference, device and index setup.
    // Leave room for a day already in progress and the final preference read.
    // This deadline stays in this process, never in the resumable journal.
    const reserve = Math.min(FINISH_RESERVE_MS, Math.floor(maximumPassMilliseconds / 10));
    const syncDeadlineMonotonicMs = performance.now() + maximumPassMilliseconds - reserve;
    const deadline = setTimer(() => controller.abort(), maximumPassMilliseconds);
    deadline?.unref?.();
    pending = Promise.resolve().then(async () => {
      try {
        const preference = await untilAborted(readPreference(), controller.signal);
        if (stopped || epoch !== generation || controller.signal.aborted) return status;
        if (preference?.available !== true || preference.current !== true
            || preference.policyVersion !== POLICY || preference.destinationOrigin !== origin) {
          publicationPending = false;
          lastFailureCode = "preference_unavailable";
          publish("unavailable");
          schedule(retryMilliseconds);
          return status;
        }
        if (preference.enabled !== true) {
          publicationPending = false;
          lastFailureCode = null;
          publish("off");
          // Evaluates the three-notice transition while the desktop is open.
          schedule(retryMilliseconds);
          return status;
        }
        lastAttemptAt = new Date(now()).toISOString();
        publish("uploading");
        const result = await untilAborted(runner({ signal: controller.signal, syncDeadlineMonotonicMs }), controller.signal);
        if (stopped || epoch !== generation) return status;
        if (!["complete", "partial", "failed"].includes(result?.status)
            || (result.chunksUploaded !== undefined && (!Number.isSafeInteger(result.chunksUploaded)
              || result.chunksUploaded < 0 || result.chunksUploaded > 2000))
            || (result.activationAccepted !== undefined && typeof result.activationAccepted !== "boolean")
            || (typeof result.activationAccepted === "boolean" && result.status === "complete"
              && (typeof result.domainGenerationId !== "string" || !GENERATION_ID.test(result.domainGenerationId)
                || !utcDay(result.acknowledgedThroughDay)))
            || (result.activationAccepted === true && (typeof result.domainGenerationId !== "string"
              || !GENERATION_ID.test(result.domainGenerationId)
              || (result.status !== "complete" && !isHistoryHold(result))))) {
          throw Object.assign(new Error("Contribution result unavailable"), { retryable: true });
        }
        if (result?.failure?.code === "credential_recovery_required") {
          publicationPending = false;
          lastFailureCode = "credential_recovery_required";
          publish("recovery_required");
          return status;
        }
        if (result?.failure?.deviceUnavailable === true
            || result?.failure?.retryable === false) {
          publicationPending = false;
          lastFailureCode = "terminal_failure";
          publish("paused");
          return status;
        }
        // A disputed historical prefix can coexist with a verified newer
        // generation. Keep the hold visible and retry on the regular interval
        // or after a new local publication. Repeated passes cannot resolve
        // unchanged history and must not create a rapid retry loop.
        if (!controller.signal.aborted && isHistoryHold(result)) {
          const firstUnacknowledgedConflict = result.domainGenerationId === null
            && lastFailureCode !== "history_conflict";
          const delay = firstUnacknowledgedConflict ? retryMilliseconds : intervalMilliseconds;
          failures = 0;
          lastFailureCode = "history_conflict";
          publish("history_hold", new Date(now() + delay).toISOString(), result.activationAccepted === true);
          schedule(delay);
          return status;
        }
        // Large histories span many device windows. A newly checkpointed
        // manifest justifies the normal continuation delay. Repeated refusals
        // with no progress still back off, and no admission counts as credit.
        if (!controller.signal.aborted && result.status === "partial" && result.admissionProgress === true
            && result.activationAccepted === false && result.daysSynced === 0
            && result.domainGenerationId === null && result.acknowledgedThroughDay === null
            && Number.isSafeInteger(result.stagedDays) && result.stagedDays > 0
            && result.failure?.code === "admission_exhausted" && result.failure.retryable === true
            && Number.isSafeInteger(result.failure.retryAfterMilliseconds)
            && result.failure.retryAfterMilliseconds > 0 && result.failure.retryAfterMilliseconds <= MAX_RETRY_AFTER) {
          failures = 0;
          publicationPending = false;
          lastFailureCode = null;
          const delay = Math.max(retryMilliseconds, result.failure.retryAfterMilliseconds);
          publish("retry_wait", new Date(now() + delay).toISOString());
          schedule(delay);
          return status;
        }
        if (controller.signal.aborted || result?.status === "failed" || result?.failure) {
          throw Object.assign(new Error("Contribution retry required"), {
            retryable: true, retryAfterMilliseconds: result?.failure?.retryAfterMilliseconds,
          });
        }
        failures = 0;
        // A partial v1.2 pass may only have staged chunks. A complete pass
        // includes a verified receipt, including an unchanged or replayed one.
        if (result.status === "complete" || result.activationAccepted === undefined) {
          lastSuccessfulSyncAt = new Date(now()).toISOString();
        }
        lastFailureCode = null;
        const more = result?.status === "partial" || result?.hasMore === true || publicationPending;
        publicationPending = false;
        const delay = more ? retryMilliseconds : intervalMilliseconds;
        publish(more ? "pending" : "up_to_date", new Date(now() + delay).toISOString(),
          result.activationAccepted === true
            || (result.activationAccepted === undefined && result.chunksUploaded > 0));
        schedule(delay);
      } catch (error) {
        if (stopped || epoch !== generation) return status;
        publicationPending = false;
        if (error?.retryable === false || /(?:device_unavailable|ownership_rejected|preference_ineligible)$/u.test(error?.code ?? "")) {
          lastFailureCode = "terminal_failure";
          publish("paused");
        } else {
          lastFailureCode = "transient_failure";
          const requestedDelay = Number.isSafeInteger(error?.retryAfterMilliseconds)
            && error.retryAfterMilliseconds >= 0 && error.retryAfterMilliseconds <= MAX_RETRY_AFTER
            ? error.retryAfterMilliseconds : 0;
          const delay = Math.max(requestedDelay,
            Math.min(intervalMilliseconds, retryMilliseconds * (2 ** Math.min(failures++, 8))));
          publish("retry_wait", new Date(now() + delay).toISOString());
          schedule(delay);
        }
      }
      return status;
    }).finally(() => {
      clearTimer(deadline);
      abort = null;
      pending = null;
      if (rerun && !stopped) { rerun = false; schedule(0); }
      else if (publicationPending) {
        publicationPending = false;
        notifyIndexPublished();
      }
    });
    return pending;
  }
  return Object.freeze({
    start() { if (!stopped) { started = true; schedule(0); } return status; },
    runNow: run,
    inspect: () => status,
    inspectDiagnostics,
    notifyIndexPublished,
    preferenceChanged() {
      generation += 1;
      abort?.abort();
      clear();
      failures = 0;
      publicationPending = false;
      lastFailureCode = null;
      publish("off");
      if (pending !== null) rerun = true;
      else schedule(0);
    },
    async stop() {
      stopped = true;
      publicationPending = false;
      generation += 1;
      clear();
      abort?.abort();
      publish("off");
      await pending;
    },
  });
}
