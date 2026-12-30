import {
  AdminResponseError,
  adminActionErrorMessage,
  adminResponseError,
  createAdminReadLane,
  isTransientAdminReadError,
  projectAdminAllowancePreview,
  projectAdminAction,
  projectAdminMetricsHistory,
  projectAdminOverview,
  projectAdminDatabaseHealth,
  projectAdminPerformanceIntake,
  projectAdminReconstructionProgress,
  ADMIN_PERFORMANCE_SLOT_KEYS,
  projectV11EvidenceAdoption,
  V11_ADOPTION_OUTCOMES,
} from "./admin-client.js";
import { formatNumber, formatReportingTime } from "./ui-format.js";
import { COMMUNITY_ALLOWANCE_NORMALIZATION, COMMUNITY_ALLOWANCE_PRO10_NORMALIZATION,
  planWeeklyApiEquivalentUsd } from "./community-data.js";
import { allowanceModelPresentation, modelThemeIcon } from "./community-view.js";

const state = {
  csrfToken: "",
  overview: null,
  databaseHealth: null,
  performanceIntake: null,
  performanceIntakeHealth: "loading",
  performanceIntakeFailure: null,
  loading: false,
  overviewUnavailable: true,
  sourceHealth: { history: "loading", allowance: "loading", progress: "loading", database: "loading" },
  controlsDirty: false,
  controlsRevision: null,
  actionPending: false,
  refreshTimer: null,
  refreshStatusTimer: null,
  nextRefreshAt: null,
  lastSuccessfulLoadAt: null,
  retryDelayMilliseconds: 30_000,
  allowancePreview: null,
  allowanceMode: "combined",
  allowancePlanFilter: null,
  allowanceModelFilter: "observed",
  allowanceModelFocus: null,
  allowanceRangeDays: 30,
  allowanceChartWidth: null,
  notificationPreferences: null,
  metricsHistory: undefined,
  reconstructionProgress: null,
  reconstructionProgressFailed: false,
  overviewReadSucceeded: false,
  auditRows: [],
  auditPage: 0,
  auditSignature: null,
  diagnosticLookup: null,
  diagnosticLookupGeneration: 0,
  loadGeneration: 0,
  v11AdoptionPreview: null,
  pipelineObservation: null,
};
const $ = (selector) => document.querySelector(selector);
const ADMIN_PAGE_CLASS = "admin-operator-page";
const AUTO_REFRESH_STORAGE_KEY = "tibotattle-admin-auto-refresh-minutes-v1";
const NOTIFICATION_STORAGE_KEY = "tibotattle-admin-notifications-v2";
const LEGACY_NOTIFICATION_STORAGE_KEY = "tibotattle-admin-notifications-v1";
const DEFAULT_AUTO_REFRESH_MINUTES = 5;
const AUTO_REFRESH_OPTIONS = new Set([0, 1, 5, 15]);
const NOTIFICATION_REPEAT_OPTIONS = new Set([0, 5, 15, 60]);
const NOTIFICATION_TOPICS = Object.freeze({
  collection: "Collection",
  maintenance: "Maintenance, storage & rebuilds",
  evidence: "Evidence sources",
  failures: "Sampled server failures",
});
const NOTIFICATION_TOPIC_IDS = Object.freeze(Object.keys(NOTIFICATION_TOPICS));
const AUDIT_PAGE_SIZE = 10;
const AUDIT_RESULT_LIMIT = 20;
const RETAINED_SERVICE_REQUEST_ID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
const LOCAL_DIAGNOSTIC_REFERENCE = /^TT-[0-9A-HJKMNP-TV-Z]{6}$/u;
const ADMIN_TITLE = "TiboTattle operations";
// Owner adoption of stranded v1.1 uploads pages 25 devices per request. The
// page bound only stops a runaway loop; it is far above the device population.
const V11_ADOPTION_PAGE_SIZE = 25;
const V11_ADOPTION_MAX_PAGES = 200;
// The service rechecks every device on activation; this only keeps the
// previewed count on the button from outliving the evidence behind it.
const V11_ADOPTION_PREVIEW_TTL_MILLISECONDS = 15 * 60 * 1_000;
const V11_ADOPTION_ROWS = Object.freeze([
  ["adopted", "Activated"],
  ["adoptable", "Eligible for activation checks"],
  ["unchanged", "Already current"],
  ["client_syncing", "Syncing now, left to the app"],
  ["successor_active", "On v1.2, left to the app"],
  ["authority_unavailable", "No current sharing authority"],
  ["unsupported_history", "History outside this recovery scope"],
  ["no_contiguous_days", "No complete consecutive days"],
  ["refused", "Refused by database checks"],
]);
const isAdminPage = document.body?.classList?.contains(ADMIN_PAGE_CLASS) === true;
let infoHintSequence = 0;

const INFO_HINTS = Object.freeze({
  "Ingestion journal": "Every accepted change (an upload that changes a contributor's evidence, an activation, an opt-out or an erasure) is recorded here in order. The value is the latest change's position in that order.",
  "Delivery into analytics": "The analytics Worker applies journal changes in order, one bounded step a minute. A device activation is folded in day by day, so a large backlog of activations takes hours. The movement line is what this page saw between two refreshes.",
  "Daily publication": "Days waiting to have their public daily figures rebuilt. A day republishes only after every public owner's latest change has been delivered, so a delivery backlog holds the whole queue.",
  "Allowance graph": "The allowance and model graph is rebuilt separately from daily figures. Its full breakdown is under Allowance diagnostics.",
  "Active contributor identities": "Active pseudonymous contributor identities, including accountless installations. These are not verified people or a device census and may include identities without accepted data.",
  "Identities with accepted data": "Distinct contributor identities with retained accepted uploads in the active storage mode. The exact value as of the displayed snapshot and recent history come from the scheduled aggregate cache, independently of the overview's bounded newest-row sample.",
  "Identities added last 24h": "Contributor identities created during the trailing 24 hours. The caption gives the corresponding trailing seven-day count.",
  "Current incremental chunks": "Selected source chunks from v1 and v1.1 analytical storage plus v1.2 active domain heads. The caption counts every retained accepted v1, v1.1 and v1.2 chunk, including staged or superseded rows.",
  "Accepted uploads last 24h": "Accepted whole contributions plus incremental chunks received during the trailing 24 hours. One account can send many uploads.",
  "Upload safety registrations": "Crash-safety markers created before uploaded objects are committed to the database. Recent markers are normal; older markers are reconciled.",
  "Recent registrations": "Upload safety markers still inside the one-hour grace period. They are expected and are not yet eligible for reconciliation.",
  "Due and referenced": "Markers older than the grace period whose uploaded objects are referenced by accepted database rows. The object is preserved and the temporary marker should clear.",
  "Due and unreferenced": "Markers older than the grace period with no accepted database row pointing to the object. These are orphan candidates scheduled for safe deletion.",
  "Pending registrations": "All upload safety markers currently waiting for their grace period or reconciliation pass.",
  "Oldest registration": "The earliest marker still waiting. Its age helps distinguish normal settling from a stalled reconciliation queue.",
  "Newest registration": "The most recently created upload safety marker.",
  "Next registration becomes due": "When the oldest recent marker will leave the grace period and become eligible for reconciliation.",
  "Eligible cutoff now": "Markers created at or before this time are old enough to be examined by reconciliation.",
  "Last reconciliation": "When the most recent upload-object reconciliation pass completed.",
  "Last pass cutoff": "The eligibility cutoff used by the most recent reconciliation pass.",
  "Registrations examined last pass": "How many eligible markers the most recent bounded reconciliation pass inspected.",
  "Referenced objects preserved": "Eligible objects confirmed as referenced by accepted data and therefore kept during the most recent pass.",
  "Orphan objects removed": "Eligible objects with no accepted-data reference that were safely deleted during the most recent pass.",
  "Reconciliation failure": "The last recorded reconciliation error code. A dash means no failure was recorded.",
  "Active-install proxy": "Distinct source IP addresses seen on first-party app update traffic in the trailing 24 hours. It is a rough activity proxy, not a count of people or devices.",
  "App preflight call-ins": "Requests to the app preflight endpoint. They show running copies checking compatibility, but retries and shared addresses prevent a user census.",
  "Sparkle update checks": "Requests for the Sparkle appcast used to discover updates. A single installation can check more than once.",
  "Electron update checks": "Requests for the OS-specific Electron update manifest. A single installation can check more than once.",
  "Sparkle artifact fetches": "Requests for update artifacts. Fetches can include retries or automated checks and do not prove a completed installation.",
  "Latest GitHub tag match": "Source addresses reporting the version of the latest stable GitHub release tag. Native and Electron feeds can have different current versions; this is not cross-platform update compliance.",
  "GitHub DMG downloads": "GitHub's cumulative download counter for every currently published DMG asset. It counts asset downloads, not launches, active users, or unique devices. This optional total does not affect the first-party activity estimates.",
  "GitHub DMG downloads since prior snapshot": "The non-negative change in current GitHub DMG counters since the last complete owner snapshot. It begins after the first successful sync and does not infer downloads before this dashboard started recording snapshots.",
  "Cloudflare analytics": "Whether first-party request analytics were available for this dashboard refresh.",
  "Evidence window": "The exact request-analytics time range used for the displayed activity estimates.",
  "Sampling": "Whether Cloudflare returned every matching row or a sampled estimate.",
  "Result bound": "Whether a query reached its safety row cap. A bounded result is a minimum rather than an exact total.",
  "GitHub releases": "Whether the most recent complete all-release snapshot was available. If this source is unavailable, the first-party app activity evidence above is still valid. A failed GitHub poll retains the last known good snapshot rather than showing zero downloads.",
  "GitHub snapshot": "When the most recent complete, all-release GitHub asset snapshot was recorded. GitHub exposes cumulative counters; this private dashboard stores snapshots to calculate future changes safely.",
  "GitHub sync": "The most recent owner or scheduled attempt to refresh GitHub release counters. A stale or failed source never erases the last known good totals.",
  "Counter regressions": "How many currently observed DMG assets reported a lower cumulative counter than their previous snapshot. This can happen when an asset is replaced or corrected; the dashboard never presents it as a negative download total.",
  "Latest release": "The latest stable GitHub release tag and its publication time. Download totals below include all listed releases, not only this tag.",
  "Raw source addresses stored": "Whether this dashboard persists the source addresses used for distinct-address estimates. It should always say no.",
  "Upload ingress budget": "Shared admission state that protects the service from too many simultaneous or rapidly starting uploads.",
  "Active leases": "Uploads currently holding a concurrency slot, compared with the maximum simultaneous allowance.",
  "Available start tokens": "Upload starts still available in the current rate-limit bucket, compared with the bucket's full burst size.",
  "Concurrency denials": "Upload starts refused because every simultaneous-upload slot was already occupied.",
  "Start-rate denials": "Upload starts refused because the per-minute start budget was exhausted.",
  "Last denied": "When either upload admission limit most recently refused a request.",
  "Retention lifecycle": "The latest deletion-retention maintenance state and whether quarantine retention completed.",
  "Restore replay": "Whether deletion protections were replayed completely after restoring stored data.",
  "Quarantine reconciliation": "The latest upload-object housekeeping state and whether its bounded pass cleared all eligible work.",
  "Latest accepted upload": "The newest accepted whole contribution or incremental chunk received by the service.",
  "Weekly rebuild queue": "Weekly community snapshots waiting to be rebuilt from accepted evidence.",
  "Historical model days": "Dated model-composition publications retained in the typed analytics store. This is recorded publication evidence, not a count of work remaining.",
  "Latest historical evidence": "The newest evidence day with a retained typed model-composition publication.",
  "Latest historical calculation": "The most recent calculation time across retained typed model-composition publications.",
  "Historical graph preview": "Whether the latest typed analytics preview is current with its captured inputs, stale, or not yet published.",
  "Daily rebuild queue": "Daily community aggregates waiting to be rebuilt from accepted evidence.",
  "Latest daily evidence": "The newest evidence day represented by a published daily community aggregate.",
  "Latest daily publication": "When a daily community aggregate was most recently published.",
  "Last retention completion": "When retention last completed successfully. Readiness requires a valid completion within the service’s two-hour freshness window.",
  "Last maintenance": "When the latest bounded retention, reconciliation, and publication maintenance pass ran.",
  "Failure code": "The latest lifecycle failure identifier. A dash means no failure was recorded.",
  "Contributor identities created": "Retained contributor identities created, including accountless installations. The total covers retained records; the chart shows recent UTC calendar days.",
  "Legacy web sign-ins": "Retained sessions from the legacy website sign-in flow. Accountless Electron sharing does not require a web sign-in; zero here does not indicate broken enrollment.",
  "Legacy device pairings": "Retained handshakes from legacy device pairing. Accountless Electron enrollment does not use this flow.",
  "Device credentials": "Retained upload credentials issued through legacy pairing or accountless enrollment. Revoked or expired credentials may still be retained; this is not a count of currently connected devices.",
  "Legacy upload consents": "Retained consent records from the legacy sharing flow. This is not coverage of the accountless Electron sharing policy.",
  "Chunks uploaded": "Accepted v1, v1.1 and v1.2 incremental chunks, including staged and later superseded chunks. This is a retained upload total, not a count of currently selected evidence.",
  "Records uploaded": "Records inside accepted v1, v1.1 and v1.2 chunks, summed per upload day. Overlapping source records can appear more than once here; the effective public series resolves them separately.",
  "Identities uploading": "Distinct pseudonymous contributor identities with accepted chunks. The headline covers retained evidence; daily points count identities active on each UTC day and must not be summed as unique people.",
  "DMG downloads": "Cumulative installer downloads across all GitHub releases, sampled by the distribution sync. The delta is movement since the prior day's last sample.",
  "Published band cohort": "People inside the published community allowance band (the site's “from N people”).",
  "Plan cohorts": "Distinct contributors on each Codex plan (each counted under their current plan only), and that plan's measured allowance-window value in API-price-equivalent dollars. Ratios are measured from real fits, never assumed from the nominal plan multipliers.",
});

const AUDIT_ACTIONS = Object.freeze({
  run_maintenance: Object.freeze({
    label: "Maintenance pass",
    explanation: "An owner-initiated pass that applies retention cleanup, reconciles upload objects, and rebuilds eligible community aggregates.",
  }),
  set_collection_controls: Object.freeze({
    label: "Collection controls",
    explanation: "A revision-checked change to enrollment, upload registration, processing, or publication switches.",
  }),
  sync_distribution: Object.freeze({
    label: "GitHub distribution sync",
    explanation: "A bounded, owner-initiated read of every published GitHub release that records an all-release asset snapshot.",
  }),
});

const AUDIT_FIELD_LABELS = Object.freeze({
  phase: "Phase",
  code: "Result code",
  expectedRevision: "Expected revision",
  revision: "Saved revision",
  state: "Collection state",
  reasonCode: "Reason",
  "flags.enrollment": "Enrollment",
  "flags.uploadRegistration": "Upload registration",
  "flags.processing": "Processing",
  "flags.publication": "Publication",
  lifecycleComplete: "Retention lifecycle complete",
  quarantineReconciliationComplete: "Upload reconciliation complete",
  expiredIdentityHandoffsPurged: "Expired sign-in handoffs removed",
  expiredIdentityHandoffPurgeComplete: "Sign-in handoff cleanup complete",
  expiredDeletionTombstonesPurged: "Expired deletion protections removed",
  deletionTombstonePurgeComplete: "Deletion-protection cleanup complete",
  expiredPrimaryIdentityReenrollmentCooldownsPurged: "Expired primary cooldowns removed",
  primaryIdentityReenrollmentCooldownPurgeComplete: "Primary cooldown cleanup complete",
  expiredIdentityReenrollmentCooldownsPurged: "Expired deletion-ledger cooldowns removed",
  identityReenrollmentCooldownPurgeComplete: "Deletion-ledger cooldown cleanup complete",
  aggregateRebuildComplete: "Community rebuild complete",
  publicationEnabled: "Publication enabled",
  observedAt: "Snapshot observed at",
});

const AUDIT_FIELD_HINTS = Object.freeze({
  phase: "The operation stage recorded when this audit entry was written.",
  code: "The machine-readable result from the operation. OK means every recorded check completed; MAINTENANCE_INCOMPLETE means the pass ran but bounded work remains.",
  expectedRevision: "The collection-control revision the dashboard expected before applying a change. This prevents overwriting a newer operator decision.",
  revision: "The collection-control revision saved after a successful change.",
  state: "The resulting overall collection posture derived from the four collection switches.",
  reasonCode: "The operator-selected reason stored with the collection-control change.",
  "flags.enrollment": "Whether new community accounts may be approved.",
  "flags.uploadRegistration": "Whether approved accounts may register ongoing upload capability.",
  "flags.processing": "Whether accepted uploads may be processed into usable evidence.",
  "flags.publication": "Whether eligible community aggregates may be published.",
  lifecycleComplete: "Whether the bounded retention and deletion lifecycle finished all work available in this pass.",
  quarantineReconciliationComplete: "Whether upload-object reconciliation cleared every eligible marker in this bounded pass.",
  expiredIdentityHandoffsPurged: "Number of expired temporary sign-in handoff records removed in this pass.",
  expiredIdentityHandoffPurgeComplete: "Whether no eligible expired sign-in handoffs remain after this pass.",
  expiredDeletionTombstonesPurged: "Number of expired deletion-protection records removed in this pass.",
  deletionTombstonePurgeComplete: "Whether no eligible expired deletion-protection records remain after this pass.",
  expiredPrimaryIdentityReenrollmentCooldownsPurged: "Number of expired identity re-enrollment cooldowns removed from the primary database.",
  primaryIdentityReenrollmentCooldownPurgeComplete: "Whether primary-database identity cooldown cleanup finished its eligible work.",
  expiredIdentityReenrollmentCooldownsPurged: "Number of expired identity re-enrollment cooldowns removed from the deletion ledger.",
  identityReenrollmentCooldownPurgeComplete: "Whether deletion-ledger identity cooldown cleanup finished its eligible work.",
  aggregateRebuildComplete: "Whether all queued daily and weekly community aggregate rebuilds completed in this pass.",
  publicationEnabled: "Whether community publication was enabled while this maintenance pass ran.",
  observedAt: "When the complete GitHub release snapshot was recorded.",
});

const MAINTENANCE_COMPLETION_FIELDS = Object.freeze([
  ["lifecycleComplete", "retention lifecycle"],
  ["quarantineReconciliationComplete", "upload-object reconciliation"],
  ["expiredIdentityHandoffPurgeComplete", "sign-in handoff cleanup"],
  ["deletionTombstonePurgeComplete", "deletion-protection cleanup"],
  ["primaryIdentityReenrollmentCooldownPurgeComplete", "primary identity cooldown cleanup"],
  ["identityReenrollmentCooldownPurgeComplete", "deletion-ledger cooldown cleanup"],
  ["aggregateRebuildComplete", "community aggregate rebuilds"],
]);

function text(value) {
  return value === null || value === undefined ? "—" : String(value);
}

function count(value, bounded = false) {
  return `${text(value)}${bounded ? "+" : ""}`;
}

function formatTime(value) {
  return value ? formatReportingTime(value) : "—";
}

function plainRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value
    : null;
}

function listPhrase(values) {
  if (values.length === 0) return "";
  if (values.length === 1) return values[0];
  if (values.length === 2) return `${values[0]} and ${values[1]}`;
  return `${values.slice(0, -1).join(", ")}, and ${values.at(-1)}`;
}

function humanizeToken(value) {
  const normalized = String(value ?? "")
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[_-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return normalized
    ? `${normalized.charAt(0).toUpperCase()}${normalized.slice(1)}`
    : "Unknown";
}

function positionInfoHint(trigger, tooltip) {
  const anchor = trigger.getBoundingClientRect();
  const viewportPadding = 12;
  const gap = 8;
  const width = tooltip.offsetWidth;
  const height = tooltip.offsetHeight;
  const left = Math.min(
    Math.max(viewportPadding, anchor.left),
    Math.max(viewportPadding, window.innerWidth - width - viewportPadding),
  );
  const below = anchor.bottom + gap;
  const top = below + height <= window.innerHeight - viewportPadding
    ? below
    : Math.max(viewportPadding, anchor.top - height - gap);
  tooltip.style.left = `${Math.round(left)}px`;
  tooltip.style.top = `${Math.round(top)}px`;
}

function infoHint(label, explanation = INFO_HINTS[label]) {
  if (!explanation) return null;
  const hint = document.createElement("span");
  hint.className = "admin-info";
  const trigger = document.createElement("button");
  trigger.className = "admin-info-trigger";
  trigger.type = "button";
  trigger.textContent = "i";
  trigger.setAttribute("aria-label", `Explain ${label}`);
  const tooltip = document.createElement("span");
  tooltip.className = "admin-info-tooltip";
  tooltip.id = `admin-info-${++infoHintSequence}`;
  tooltip.setAttribute("role", "tooltip");
  tooltip.textContent = explanation;
  trigger.setAttribute("aria-describedby", tooltip.id);
  trigger.addEventListener("mouseenter", () => positionInfoHint(trigger, tooltip));
  trigger.addEventListener("focus", () => positionInfoHint(trigger, tooltip));
  hint.append(trigger, tooltip);
  return hint;
}

function labelWithInfo(label, explanation = INFO_HINTS[label]) {
  const wrapper = document.createElement("span");
  wrapper.className = "admin-label-with-info";
  const copy = document.createElement("span");
  copy.className = "admin-label-text";
  copy.textContent = label;
  wrapper.append(copy);
  const hint = infoHint(label, explanation);
  if (hint) wrapper.append(hint);
  return wrapper;
}

function auditFieldLabel(key) {
  return AUDIT_FIELD_LABELS[key] ?? humanizeToken(key.split(".").at(-1));
}

function auditFieldHint(key) {
  return AUDIT_FIELD_HINTS[key]
    ?? "An additional value retained in the audit record for troubleshooting.";
}

function formatAuditValue(key, value) {
  if (value === null || value === undefined) return "—";
  if (typeof value === "boolean") {
    if (key.startsWith("flags.")) return value ? "On" : "Off";
    if (key.endsWith("Complete")) return value ? "Complete" : "Pending";
    if (key.endsWith("Enabled")) return value ? "Enabled" : "Disabled";
    return value ? "Yes" : "No";
  }
  if (typeof value === "number") {
    return Number.isFinite(value) ? formatNumber(value) : String(value);
  }
  if (typeof value === "string") {
    if (["phase", "state"].includes(key)) return humanizeToken(value);
    if (key === "reasonCode") {
      const readable = humanizeToken(value);
      return readable.toLowerCase() === value.toLowerCase()
        ? value
        : `${readable} (${value})`;
    }
    return value;
  }
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function flattenAuditDetails(details, limit = 40) {
  const record = plainRecord(details);
  if (!record) return [];
  const fields = [];
  let truncated = false;

  function visit(value, key, depth) {
    if (fields.length >= limit) {
      truncated = true;
      return;
    }
    const nested = plainRecord(value);
    if (nested && depth < 2) {
      const entries = Object.entries(nested);
      if (entries.length === 0) {
        fields.push({ key, value: "{}" });
        return;
      }
      for (const [childKey, childValue] of entries) {
        visit(childValue, key ? `${key}.${childKey}` : childKey, depth + 1);
      }
      return;
    }
    fields.push({ key, value: formatAuditValue(key, value) });
  }

  for (const [key, value] of Object.entries(record)) visit(value, key, 0);
  if (truncated) {
    fields.push({
      key: "additionalFields",
      label: "Additional fields",
      hint: "This audit entry contains more technical values than the compact dashboard displays.",
      value: `More than ${limit} fields were recorded`,
    });
  }
  return fields;
}

function auditResult(label, tone, explanation) {
  return { label, tone, explanation };
}

const V11_ADOPTION_AUDIT_ACTION = Object.freeze({
  label: "Stranded upload activation",
  explanation: "An owner-run pass over stranded v1.1 uploads. A preview changes nothing; an activation makes each device's complete, consecutive days public through the normal database checks.",
});

function auditCount(value) {
  return Number.isSafeInteger(value) && value >= 0 ? formatNumber(value) : "unknown";
}

function v11AdoptionAuditPresentation(outcome, details) {
  if (outcome === "started") {
    return {
      result: auditResult("In progress", "warning", "The request was recorded, but this entry does not contain a final result yet."),
      summary: "A stranded-upload pass was requested; no final outcome has been recorded.",
    };
  }
  if (outcome === "failure") {
    return {
      result: auditResult("Failed", "failure", "The pass failed. Devices it had already activated stay activated; running it again is safe."),
      summary: details?.code ? `The pass failed with result code ${details.code}.` : "The pass failed before it produced a usable result.",
    };
  }
  const outcomes = plainRecord(details?.outcomes) ?? {};
  if (details?.dryRun === true) {
    return {
      result: auditResult("Previewed", "success", "A preview. Nothing was changed."),
      summary: `Previewed ${auditCount(details.examined)} examined devices; ${auditCount(outcomes.adoptable)} could be activated.`,
    };
  }
  return {
    result: auditResult("Completed", "success", "Activation finished for this page of devices."),
    summary: `Activated ${auditCount(outcomes.adopted)} of ${auditCount(details?.examined)} examined devices, adding ${auditCount(details?.newDays)} new days.`,
  };
}

const PERFORMANCE_ACTIVATION_AUDIT_ACTION = Object.freeze({
  label: "Model performance activation",
  explanation: "The owner-only maintenance task that moves the model performance intake from staged to active. It runs from the production operations runbook; this page has no control for it.",
});
const PERFORMANCE_ACTIVATION_FIELD_LABELS = Object.freeze({
  state: "Runtime state",
  expectedRevision: "Expected policy revision",
});

/**
 * Whether an audit row records a model-performance runtime activation. The
 * maintenance task name is shared with the usage_v12 and usage_correction
 * activations, so the target must say "performance"; rows for other targets
 * keep the generic maintenance presentation.
 */
function isPerformanceActivationAudit(item) {
  const details = plainRecord(item?.details);
  return item?.action === "run_maintenance"
    && details?.task === "telemetry_runtime_activation"
    && details?.target === "performance";
}

function performanceActivationAuditPresentation(outcome, details) {
  if (outcome === "started") {
    return {
      result: auditResult("Started, no result", "warning", "The activation was recorded as started without a final result."),
      summary: "An activation started without a recorded result. While the runtime stays staged, retrying this key answers TELEMETRY_RUNTIME_ACTIVATION_RECONCILE_REQUIRED; follow the runbook with a new idempotency key.",
    };
  }
  if (outcome === "failure") {
    return {
      result: auditResult("Failed", "failure", "The activation did not change the runtime."),
      summary: details?.code
        ? `The activation failed with result code ${details.code}.`
        : "The activation failed before it produced a usable result.",
    };
  }
  if (outcome === "success") {
    return {
      result: auditResult("Activated", "success", "The model performance runtime is active."),
      summary: `Model performance intake activated: policy revision ${auditCount(details?.fromRevision)} to ${auditCount(details?.toRevision)}${details?.reconciled === true ? ", finished by reconciliation" : ""}.`,
    };
  }
  return {
    result: auditResult(humanizeToken(outcome), "warning", "This is the outcome stored by the service for the activation."),
    summary: `The service recorded a ${humanizeToken(outcome).toLowerCase()} activation outcome.`,
  };
}

function maintenancePresentation(outcome, details) {
  const code = details?.code;
  if (outcome === "started") {
    return {
      result: auditResult(
        "In progress",
        "warning",
        "The maintenance request was recorded, but this entry does not contain a final result yet.",
      ),
      summary: "A maintenance pass was requested; no final outcome has been recorded.",
    };
  }
  if (outcome === "failure") {
    return {
      result: auditResult(
        "Failed",
        "failure",
        "The maintenance request failed and may require investigation before it is retried.",
      ),
      summary: code
        ? `The maintenance request failed with result code ${code}.`
        : "The maintenance request failed before it produced a usable result.",
    };
  }
  if (outcome === "success" && code === "MAINTENANCE_IN_PROGRESS") {
    return {
      result: auditResult("Already running", "warning", "An existing maintenance lease is active; this request did not finish a new pass."),
      summary: "Another maintenance pass is already running. Wait for the next refresh and inspect its audit result.",
    };
  }
  if (outcome === "success" && code === "MAINTENANCE_INCOMPLETE") {
    const remaining = MAINTENANCE_COMPLETION_FIELDS
      .filter(([key]) => details?.[key] === false)
      .map(([, label]) => label);
    return {
      result: auditResult(
        "Follow-up needed",
        "warning",
        "The request succeeded, but one or more bounded maintenance stages still had eligible work when this pass ended.",
      ),
      summary: remaining.length > 0
        ? `The pass ran, but ${listPhrase(remaining)} ${remaining.length === 1 ? "still has" : "still have"} eligible work remaining. Another bounded pass may finish it.`
        : "The pass ran, but some bounded maintenance work remained. Another pass may finish it.",
    };
  }
  if (outcome === "success" && code && code !== "OK") {
    return {
      result: auditResult("Review result", "warning", "The service returned a result that needs review before assuming completion."),
      summary: `Maintenance returned ${code}. Review readiness and the audit record.`,
    };
  }
  if (outcome === "success") {
    return {
      result: auditResult(
        "Completed",
        "success",
        "The maintenance request finished and its recorded result does not require another bounded pass.",
      ),
      summary: code && code !== "OK"
        ? `The maintenance pass completed with result code ${code}.`
        : "The maintenance pass completed all recorded retention, reconciliation, cleanup, and publication checks.",
    };
  }
  return {
    result: auditResult(
      humanizeToken(outcome),
      "warning",
      "This is the outcome stored by the service for the maintenance request.",
    ),
    summary: `The service recorded a ${humanizeToken(outcome).toLowerCase()} maintenance outcome.`,
  };
}

function collectionControlSummary(details) {
  const parts = [];
  if (details?.revision !== undefined) {
    parts.push(`Collection controls were saved at revision ${details.revision}`);
  } else {
    parts.push("Collection controls were saved");
  }
  if (details?.state) parts.push(`the service is now ${humanizeToken(details.state).toLowerCase()}`);
  const flags = plainRecord(details?.flags);
  if (flags) {
    const flagLabels = {
      enrollment: "enrollment",
      uploadRegistration: "upload registration",
      processing: "processing",
      publication: "publication",
    };
    const enabled = Object.entries(flagLabels)
      .filter(([key]) => flags[key] === true)
      .map(([, label]) => label);
    const disabled = Object.entries(flagLabels)
      .filter(([key]) => flags[key] === false)
      .map(([, label]) => label);
    if (enabled.length > 0) parts.push(`${listPhrase(enabled)} ${enabled.length === 1 ? "is" : "are"} on`);
    if (disabled.length > 0) parts.push(`${listPhrase(disabled)} ${disabled.length === 1 ? "is" : "are"} off`);
  }
  const summary = `${parts.join("; ")}.`;
  return details?.reasonCode
    ? `${summary} Reason: ${humanizeToken(details.reasonCode)}.`
    : summary;
}

function collectionControlPresentation(outcome, details) {
  if (outcome === "started") {
    return {
      result: auditResult(
        "In progress",
        "warning",
        "The controls change was recorded, but this entry does not contain a final result yet.",
      ),
      summary: "A collection-control change was requested; no final outcome has been recorded.",
    };
  }
  if (outcome === "failure") {
    const conflict = details?.code === "ADMIN_ACTION_CONFLICT";
    return {
      result: auditResult(
        "Failed",
        "failure",
        conflict
          ? "The service rejected a stale edit so it could not overwrite a newer operator decision."
          : "The collection-control change was not applied.",
      ),
      summary: conflict
        ? "The change was not applied because the dashboard used an older control revision. Refresh the page before trying again."
        : details?.code
          ? `The collection-control change failed with result code ${details.code}.`
          : "The collection-control change failed before it produced a usable result.",
    };
  }
  if (outcome === "success") {
    return {
      result: auditResult(
        "Applied",
        "success",
        "The revision-checked collection-control change was saved successfully.",
      ),
      summary: collectionControlSummary(details),
    };
  }
  return {
    result: auditResult(
      humanizeToken(outcome),
      "warning",
      "This is the outcome stored by the service for the collection-control change.",
    ),
    summary: `The service recorded a ${humanizeToken(outcome).toLowerCase()} collection-control outcome.`,
  };
}

function auditPresentation(item) {
  const details = plainRecord(item.details);
  const adoption = item.action === "run_maintenance" && details?.task === "v11_evidence_adoption";
  const activation = isPerformanceActivationAudit(item);
  const action = adoption ? V11_ADOPTION_AUDIT_ACTION : activation ? PERFORMANCE_ACTIVATION_AUDIT_ACTION
    : AUDIT_ACTIONS[item.action] ?? {
      label: humanizeToken(item.action),
      explanation: "An owner control action recorded by the service.",
    };
  const presentation = adoption
    ? v11AdoptionAuditPresentation(item.outcome, details)
    : activation
    ? performanceActivationAuditPresentation(item.outcome, details)
    : item.action === "run_maintenance"
    ? maintenancePresentation(item.outcome, details)
    : item.action === "set_collection_controls"
      ? collectionControlPresentation(item.outcome, details)
      : {
          result: auditResult(
            humanizeToken(item.outcome),
            item.outcome === "failure" ? "failure" : item.outcome === "success" ? "success" : "warning",
            "This is the outcome stored by the service for this owner action.",
          ),
          summary: `${action.label} recorded a ${humanizeToken(item.outcome).toLowerCase()} outcome.`,
        };
  const fields = [
    {
      key: "storedAction",
      label: "Stored action",
      hint: "The exact machine-readable action name retained in the audit record.",
      value: text(item.action),
    },
    {
      key: "storedOutcome",
      label: "Stored outcome",
      hint: "The exact machine-readable outcome retained in the audit record.",
      value: text(item.outcome),
    },
    ...flattenAuditDetails(item.details).map(field => activation && PERFORMANCE_ACTIVATION_FIELD_LABELS[field.key]
      ? { ...field, label: PERFORMANCE_ACTIVATION_FIELD_LABELS[field.key] } : field),
  ];
  return { action, fields, ...presentation };
}

function auditDetailsNode(fields) {
  const details = document.createElement("details");
  details.className = "admin-audit-details";
  const summary = document.createElement("summary");
  summary.textContent = `Technical fields (${fields.length})`;
  const values = document.createElement("dl");
  values.className = "admin-audit-fields";
  for (const field of fields) {
    const name = document.createElement("dt");
    const label = field.label ?? auditFieldLabel(field.key);
    name.append(labelWithInfo(label, field.hint ?? auditFieldHint(field.key)));
    const value = document.createElement("dd");
    value.textContent = field.value;
    values.append(name, value);
  }
  details.append(summary, values);
  return details;
}

function auditRow(item) {
  const presentation = auditPresentation(item);
  const row = document.createElement("tr");

  const action = document.createElement("td");
  action.className = "admin-audit-action";
  action.setAttribute("data-label", "Action");
  action.append(labelWithInfo(
    presentation.action.label,
    presentation.action.explanation,
  ));

  const result = document.createElement("td");
  result.className = "admin-audit-result";
  result.setAttribute("data-label", "Result");
  const resultContent = document.createElement("span");
  resultContent.className = "admin-audit-result-content";
  const badge = document.createElement("span");
  badge.className = `admin-audit-badge admin-audit-badge-${presentation.result.tone}`;
  badge.textContent = presentation.result.label;
  resultContent.append(
    badge,
    infoHint(presentation.result.label, presentation.result.explanation),
  );
  result.append(resultContent);

  const happened = document.createElement("td");
  happened.setAttribute("data-label", "What happened");
  const summary = document.createElement("p");
  summary.className = "admin-audit-summary";
  summary.textContent = presentation.summary;
  happened.append(summary, auditDetailsNode(presentation.fields));

  const timestamp = document.createElement("td");
  timestamp.setAttribute("data-label", "Time");
  const time = document.createElement("time");
  time.className = "admin-audit-time";
  if (item.createdAt) time.setAttribute("datetime", item.createdAt);
  time.textContent = formatTime(item.createdAt);
  timestamp.append(time);

  row.append(action, result, happened, timestamp);
  return row;
}

function tableRow(values) {
  const row = document.createElement("tr");
  for (const value of values) {
    const cell = document.createElement("td");
    cell.textContent = text(value);
    row.append(cell);
  }
  return row;
}

function showNotice(message, kind = "warning") {
  const notice = $("#notice");
  notice.className = `notice notice-${kind}`;
  notice.textContent = message;
  notice.hidden = false;
}

// The opt-in response remains compatible with older origins and Workers.
async function readAdminReconstructionProgress(signal) {
  let body;
  try {
    body = await request("/api/v1/admin/reconstruction-progress?detail=preparation&freshness=v1", { signal });
  } catch (error) {
    if (error?.httpStatus !== 400 || error.code !== "BODY_INVALID") throw error;
    body = await request("/api/v1/admin/reconstruction-progress?detail=preparation", { signal });
  }
  return projectAdminReconstructionProgress(body);
}

async function request(path, init = {}) {
  const response = await fetch(path, {
    credentials: "same-origin",
    ...init,
    headers: {
      ...(init.headers || {}),
      // Session-independent admin CSRF: this custom header forces a CORS
      // preflight the admin host never answers, so a cross-origin caller cannot
      // reach the API. Always sent on the same-origin admin page (no preflight).
      "x-usage-monitor-admin": "1",
    },
  }).catch(() => {
    // Retain only a fixed transport classification, never browser error text.
    throw new AdminResponseError("ADMIN_NETWORK_ERROR");
  });
  const body = await response.json().catch(() => null);
  if (!response.ok) {
    throw adminResponseError(response.status, body);
  }
  if (body === null) throw new AdminResponseError("ADMIN_RESPONSE_INVALID");
  return body;
}

function metricDescriptor(metric) {
  if (Array.isArray(metric)) {
    const [label, value, detail, points] = metric;
    return { label, value, detail, points };
  }
  return metric;
}

function renderMetricCards(selector, metrics) {
  $(selector).replaceChildren(...metrics.map((metric) => {
    const {
      label,
      value,
      detail,
      points,
      valueFormatter,
      historyUnavailable,
    } = metricDescriptor(metric);
    const card = document.createElement("div");
    card.className = "admin-card admin-metric";
    const name = labelWithInfo(label);
    const number = document.createElement("strong");
    number.textContent = text(value);
    const caption = document.createElement("small");
    caption.textContent = detail;
    card.append(
      name,
      number,
      caption,
    );
    if (!(selector === "#distribution-counts" && historyUnavailable)) {
      card.append(recentHistory(points, label, valueFormatter, historyUnavailable));
    }
    return card;
  }));
}

const SVG_NAMESPACE = "http://www.w3.org/2000/svg";
const GROWTH_SCHEMA_VERSION = "admin-metrics-history-v0.3";

/**
 * A day-by-day count series with calendar gaps filled: event tables have no
 * row for a quiet day, but a sparkline that skips quiet days overstates the
 * slope. `fill` is 0 for per-day counts and "carry" for cumulative counters.
 * Exported for functional tests.
 */
export function calendarSeries(byDay, throughDay, fill) {
  return calendarPoints(byDay, throughDay, fill).map((point) => point.value);
}

export function calendarPoints(byDay, throughDay, fill) {
  if (!Array.isArray(byDay) || byDay.length === 0) return [];
  const counts = new Map(byDay.map((row) => [row.day, row.count]));
  const points = [];
  let cursor = byDay[0].day;
  let previous = 0;
  // Calendar walk in UTC, bounded to ~2 years of points as a corruption guard.
  for (let step = 0; step < 800 && cursor <= throughDay; step += 1) {
    const present = counts.get(cursor);
    const value = present === undefined
      ? (fill === "carry" ? previous : 0)
      : present;
    points.push({ at: cursor, value });
    previous = value;
    const next = new Date(`${cursor}T00:00:00.000Z`);
    next.setUTCDate(next.getUTCDate() + 1);
    cursor = next.toISOString().slice(0, 10);
  }
  return points;
}

/**
 * Pure sparkline geometry over a 120×28 viewBox: min-max normalized, flat
 * series drawn mid-band rather than dividing by zero. Fewer than two points
 * yields no geometry — a single sample is a number, not a shape. Exported for
 * functional tests.
 */
export function sparklineGeometry(values) {
  if (!Array.isArray(values) || values.length < 2) return null;
  const normalized = values.map((point, index) => (
    typeof point === "number"
      ? { at: index, value: point }
      : { at: Date.parse(point.at), value: point.value }
  ));
  if (normalized.some((point) => !Number.isFinite(point.at)
      || !Number.isFinite(point.value))) return null;
  const pad = 2;
  const max = Math.max(...normalized.map((point) => point.value));
  const min = Math.min(...normalized.map((point) => point.value));
  const span = max - min || 1;
  const firstAt = normalized[0].at;
  const timeSpan = normalized.at(-1).at - firstAt || 1;
  const coordinates = normalized.map((point) => {
    const x = pad + ((point.at - firstAt) / timeSpan) * (120 - pad * 2);
    const y = 28 - pad - ((point.value - min) / span) * (28 - pad * 2);
    return { x, y };
  });
  const end = coordinates.at(-1);
  return {
    points: coordinates.map(({ x, y }) => `${x.toFixed(1)},${y.toFixed(1)}`).join(" "),
    endX: end.x.toFixed(1),
    endY: end.y.toFixed(1),
    coordinates: Object.freeze(coordinates),
  };
}

function sparkDate(value) {
  const options = value.length === 10
    ? { timeZone: "UTC", month: "short", day: "numeric", year: "numeric" }
    : {
      timeZone: "UTC",
      month: "short",
      day: "numeric",
      year: "numeric",
      hour: "numeric",
      minute: "2-digit",
    };
  return new Intl.DateTimeFormat(undefined, options).format(
    new Date(value.length === 10 ? `${value}T00:00:00.000Z` : value),
  );
}

export function historyGapLabel(
  historyState,
  points,
  explicitlyUnavailable = false,
) {
  if (explicitlyUnavailable
      || (historyState === null && !Array.isArray(points))) {
    return "Recent history unavailable";
  }
  if (historyState === undefined && !Array.isArray(points)) {
    return "Recent history loading…";
  }
  if (!Array.isArray(points) || points.length < 2) {
    return points?.length === 1
      ? "1 snapshot · history starts here"
      : "Recent history not yet recorded";
  }
  return null;
}

function recentHistory(
  points,
  description,
  valueFormatter = count,
  explicitlyUnavailable = false,
) {
  const shell = document.createElement("div");
  shell.className = "admin-sparkline-shell";
  const gapLabel = historyGapLabel(
    state.metricsHistory,
    points,
    explicitlyUnavailable,
  );
  if (gapLabel !== null) {
    shell.classList?.add?.("admin-sparkline-gap");
    shell.textContent = gapLabel;
    return shell;
  }
  return sparkline(points, description, valueFormatter);
}

export function sparkline(points, description, valueFormatter = count) {
  const shell = document.createElement("div");
  shell.className = "admin-sparkline-shell admin-sparkline-interactive";
  shell.tabIndex = 0;
  shell.setAttribute("role", "figure");
  shell.setAttribute("aria-label", `${description} recent history. Use left and right arrows to inspect dates.`);
  const svg = document.createElementNS(SVG_NAMESPACE, "svg");
  svg.setAttribute("class", "admin-sparkline");
  svg.setAttribute("viewBox", "0 0 120 28");
  svg.setAttribute("aria-hidden", "true");
  const geometry = sparklineGeometry(points);
  if (geometry === null) return shell;
  const line = document.createElementNS(SVG_NAMESPACE, "polyline");
  line.setAttribute("class", "admin-sparkline-line");
  line.setAttribute("points", geometry.points);
  line.setAttribute("fill", "none");
  const marker = document.createElementNS(SVG_NAMESPACE, "circle");
  marker.setAttribute("class", "admin-sparkline-endpoint admin-sparkline-marker");
  marker.setAttribute("r", "2.6");
  const tooltip = document.createElement("span");
  tooltip.className = "admin-sparkline-tooltip";
  tooltip.id = `admin-sparkline-tooltip-${++infoHintSequence}`;
  tooltip.setAttribute("role", "status");
  tooltip.hidden = true;
  shell.setAttribute("aria-describedby", tooltip.id);
  let selectedIndex = points.length - 1;
  const select = (index, visible = true) => {
    selectedIndex = Math.max(0, Math.min(points.length - 1, index));
    const point = points[selectedIndex];
    const coordinate = geometry.coordinates[selectedIndex];
    marker.setAttribute("cx", coordinate.x.toFixed(1));
    marker.setAttribute("cy", coordinate.y.toFixed(1));
    tooltip.textContent = `${sparkDate(point.at)} · ${valueFormatter(point.value)}`;
    tooltip.hidden = !visible;
    shell.setAttribute("aria-label", `${description}: ${tooltip.textContent}. Use left and right arrows to inspect dates.`);
  };
  const selectFromPointer = (event) => {
    const touch = event.touches?.[0];
    const clientX = touch?.clientX ?? event.clientX;
    const rect = svg.getBoundingClientRect?.();
    if (!rect || !Number.isFinite(clientX) || rect.width <= 0) return;
    const viewX = Math.max(0, Math.min(120, ((clientX - rect.left) / rect.width) * 120));
    let nearest = 0;
    for (let index = 1; index < geometry.coordinates.length; index += 1) {
      if (Math.abs(geometry.coordinates[index].x - viewX)
          < Math.abs(geometry.coordinates[nearest].x - viewX)) nearest = index;
    }
    select(nearest);
  };
  shell.addEventListener("pointermove", selectFromPointer);
  shell.addEventListener("pointerenter", selectFromPointer);
  shell.addEventListener("pointerleave", () => { tooltip.hidden = true; });
  shell.addEventListener("touchstart", selectFromPointer, { passive: true });
  shell.addEventListener("focus", () => select(selectedIndex));
  shell.addEventListener("blur", () => { tooltip.hidden = true; });
  shell.addEventListener("keydown", (event) => {
    if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
    event.preventDefault();
    if (event.key === "Home") select(0);
    else if (event.key === "End") select(points.length - 1);
    else select(selectedIndex + (event.key === "ArrowRight" ? 1 : -1));
  });
  select(selectedIndex, false);
  svg.append(line, marker);
  shell.append(svg, tooltip);
  return shell;
}

function deltaChip(delta, caption, windowLabel = "last 24h") {
  const chip = document.createElement("span");
  chip.className = `admin-delta ${delta > 0 ? "admin-delta-up" : "admin-delta-flat"}`;
  chip.textContent = delta === null ? "Comparison unavailable" : `${delta > 0 ? "+" : ""}${count(delta)} ${windowLabel}`;
  if (caption) chip.title = caption;
  return chip;
}

function growthCard({ label, value, delta, deltaCaption, deltaWindow, points, seriesLabel, valueCaption }) {
  const card = document.createElement("div");
  card.className = "admin-card admin-metric admin-growth-card";
  const name = labelWithInfo(label);
  const number = document.createElement("strong");
  number.textContent = text(value);
  const caption = document.createElement("small");
  caption.replaceChildren(deltaChip(delta, deltaCaption, deltaWindow));
  const basis = document.createElement("small");
  basis.textContent = valueCaption ?? "Latest recorded value";
  card.append(name, number, basis, caption, recentHistory(points, seriesLabel));
  return card;
}

function eventGrowthCard(label, series, throughDay) {
  const points = calendarPoints(series.byDay, throughDay, 0).slice(-30);
  return growthCard({
    label,
    value: count(series.total),
    valueCaption: "Retained total · not limited to chart range",
    delta: series.last24Hours,
    deltaCaption: `${count(series.previous24Hours)} in the prior 24h`,
    points,
    seriesLabel: `${label}, daily over the most recent ${points.length} calendar days`,
  });
}

function recentTimestampPoints(points, generatedAt, days = 30) {
  const through = Date.parse(generatedAt);
  const since = through - days * 24 * 60 * 60 * 1_000;
  return points.filter((point) => {
    const epoch = Date.parse(point.at);
    return Number.isFinite(epoch) && epoch >= since && epoch <= through;
  });
}

function gaugePoints(snapshots, key) {
  const points = (snapshots ?? []).flatMap((snapshot) => (
    typeof snapshot.metrics[key] === "number"
      ? [{ at: snapshot.capturedAt, value: snapshot.metrics[key] }]
      : []
  ));
  const generatedAt = state.metricsHistory?.generatedAt ?? points.at(-1)?.at;
  return generatedAt ? recentTimestampPoints(points, generatedAt) : points;
}

function eventHistoryPoints(name) {
  const history = state.metricsHistory;
  const series = history?.events?.[name];
  if (!history || !series) return null;
  return calendarPoints(series.byDay, history.generatedAt.slice(0, 10), 0).slice(-30);
}

function metricGaugePoints(key) {
  return state.metricsHistory
    ? gaugePoints(state.metricsHistory.gauges.snapshots, key)
    : null;
}

export function gaugeHistoryIsBounded(snapshots, boundedKey) {
  return (snapshots ?? []).some(
    (snapshot) => snapshot?.metrics?.[boundedKey] === 1,
  );
}

function metricGaugeEvidence(key, boundedKey, currentlyBounded = false) {
  const snapshots = state.metricsHistory?.gauges?.snapshots ?? [];
  return {
    points: metricGaugePoints(key),
    unavailable: currentlyBounded
      || gaugeHistoryIsBounded(snapshots, boundedKey),
  };
}

/**
 * Prefer the scheduled exact contributor gauges over the overview's bounded
 * newest-row sample. Browser refreshes still perform only the singleton cache
 * read; the overview remains a truthful fallback while that cache is loading
 * or when an older cached snapshot lacks the additive gauge.
 */
export function contributingAccountsCardEvidence(contributors, snapshots) {
  const latestMetrics = snapshots?.at?.(-1)?.metrics ?? {};
  const cachedTotal = latestMetrics.contributingAccountsTotal;
  const cachedBounded = latestMetrics.contributingAccountsTotalBounded === 1;
  const exactTotal = Number.isSafeInteger(cachedTotal)
    && cachedTotal >= 0
    && !cachedBounded;
  return Object.freeze({
    total: exactTotal ? cachedTotal : contributors.total,
    totalBounded: exactTotal ? false : contributors.bounded,
    exact: exactTotal,
  });
}
function renderGrowth(history) {
  const container = $("#growth-cards");
  const badge = $("#growth-status");
  if (!container || !badge) return;
  if (history === null) {
    badge.className = "admin-source-badge admin-source-partial";
    badge.textContent = "History unavailable";
    const unavailable = document.createElement("p");
    unavailable.className = "admin-empty";
    unavailable.textContent = "Recent metric history could not be loaded. Current service values remain above.";
    container.replaceChildren(unavailable);
    return;
  }
  const throughDay = history.generatedAt.slice(0, 10);
  const events = history.events;
  const cards = [
    eventGrowthCard("Contributor identities created", events.participants, throughDay),
    eventGrowthCard("Legacy web sign-ins", events.webSessions, throughDay),
    eventGrowthCard("Legacy device pairings", events.devicePairings, throughDay),
    eventGrowthCard("Device credentials", events.deviceCredentials, throughDay),
    eventGrowthCard("Legacy upload consents", events.deviceConsents, throughDay),
    eventGrowthCard("Chunks uploaded", events.uploadedChunks, throughDay),
    eventGrowthCard("Records uploaded", events.uploadedRecords, throughDay),
    eventGrowthCard("Identities uploading", events.uploadingParticipants, throughDay),
  ];
  if (history.downloads.available && history.downloads.byDay.length > 0) {
    const byDay = history.downloads.byDay.map((row) => ({
      day: row.day,
      count: row.cumulativeDmgDownloads,
    }));
    const points = byDay.slice(-30).map(row => ({ at: row.day, value: row.count }));
    const latest = points.at(-1).value;
    const prior = points.at(-2)?.value;
    cards.push(growthCard({
      label: "DMG downloads",
      value: count(latest),
      delta: prior === undefined ? null : latest - prior,
      deltaWindow: "since prior sampled day",
      deltaCaption: "Difference between recorded day-end snapshots; gaps are not filled as new observations.",
      valueCaption: `Cumulative DMG counter · ${points.at(-1).at}`,
      points,
      seriesLabel: `Cumulative DMG downloads since ${byDay[0].day}`,
    }));
  }
  const bandCard = growthBandCard(history.gauges.snapshots);
  if (bandCard) cards.push(bandCard);
  const cohortCard = growthPlanCohortCard(history.gauges.snapshots);
  if (cohortCard) cards.push(cohortCard);
  container.replaceChildren(...cards);
  badge.className = "admin-source-badge admin-source-available";
  badge.textContent = `History through ${formatTime(history.generatedAt)}`;
}

function growthBandCard(snapshots) {
  if (!Array.isArray(snapshots) || snapshots.length === 0) return null;
  const latest = snapshots[snapshots.length - 1];
  const published = latest.metrics.bandParticipantCount;
  if (typeof published !== "number") return null;
  const dayAgoEpoch = Date.parse(latest.capturedAt) - 24 * 60 * 60 * 1_000;
  const reference = [...snapshots].reverse().find(
    (snapshot) => Date.parse(snapshot.capturedAt) <= dayAgoEpoch,
  );
  const referenceCount = reference?.metrics.bandParticipantCount;
  return growthCard({
    label: "Published band cohort",
    value: count(published),
    delta: typeof referenceCount === "number" ? published - referenceCount : null,
    deltaWindow: "since comparison snapshot",
    valueCaption: `Observed ${formatTime(latest.capturedAt)}`,
    deltaCaption: typeof referenceCount === "number"
      ? `${count(referenceCount)} at ${formatTime(reference.capturedAt)}`
      : "history starts after the first hourly snapshot",
    points: gaugePoints(snapshots, "bandParticipantCount"),
    seriesLabel: "Published band participant count by snapshot",
  });
}

/**
 * A dedicated per-plan card. One account legitimately spans several plan labels
 * (plan changes over time, plus records that never carried a plan stamp), so
 * each person is counted under their current plan only — never once per label.
 * Median capacity pools every fit by its own label, so a plan's window size is
 * shown even for a plan nobody is currently on. Capacity is the API-price-
 * equivalent value of one 7-day allowance window; the ratios between plans are
 * measured here, never assumed from the nominal multipliers.
 */
function growthPlanCohortCard(snapshots) {
  if (!Array.isArray(snapshots) || snapshots.length === 0) return null;
  const latest = snapshots[snapshots.length - 1].metrics;
  const plans = new Set();
  for (const key of Object.keys(latest)) {
    if (key.startsWith("cohortParticipants_")) {
      plans.add(key.slice("cohortParticipants_".length));
    }
    if (key.startsWith("cohortMedianUsd_")) {
      plans.add(key.slice("cohortMedianUsd_".length));
    }
  }
  if (plans.size === 0) return null;
  const rows = [...plans]
    .map((plan) => ({
      plan,
      people: typeof latest[`cohortParticipants_${plan}`] === "number"
        ? latest[`cohortParticipants_${plan}`]
        : 0,
      median: typeof latest[`cohortMedianUsd_${plan}`] === "number"
        ? latest[`cohortMedianUsd_${plan}`]
        : null,
    }))
    .sort((a, b) => (b.median ?? 0) - (a.median ?? 0));
  const totalPeople = rows.reduce((sum, row) => sum + row.people, 0);

  const card = document.createElement("div");
  card.className = "admin-card admin-metric admin-growth-card";
  card.append(labelWithInfo("Plan cohorts"));
  const number = document.createElement("strong");
  number.textContent = text(count(totalPeople));
  const caption = document.createElement("small");
  caption.textContent =
    `${rows.length} plan${rows.length === 1 ? "" : "s"} seen · $ = API-price-equivalent per 7-day window`;
  card.append(number, caption);

  const allCohortPoints = snapshots.flatMap((snapshot) => {
    const counts = Object.entries(snapshot.metrics)
      .filter(([key, value]) => key.startsWith("cohortParticipants_")
        && typeof value === "number")
      .map(([, value]) => value);
    return counts.length === 0
      ? []
      : [{ at: snapshot.capturedAt, value: counts.reduce((sum, value) => sum + value, 0) }];
  });
  const generatedAt = state.metricsHistory?.generatedAt
    ?? snapshots.at(-1)?.capturedAt;
  const cohortPoints = generatedAt
    ? recentTimestampPoints(allCohortPoints, generatedAt)
    : allCohortPoints;
  card.append(recentHistory(cohortPoints, "Plan cohort participants by snapshot"));
  const list = document.createElement("ul");
  list.className = "admin-plan-cohorts";
  for (const row of rows) {
    const item = document.createElement("li");
    const name = document.createElement("span");
    name.className = "admin-plan-name";
    name.textContent = row.plan;
    const stat = document.createElement("span");
    stat.className = "admin-plan-stat";
    const people = `${count(row.people)} on plan`;
    stat.textContent = row.median !== null
      ? `${people} · ~$${count(row.median)}/window`
      : people;
    item.append(name, stat);
    list.append(item);
  }
  card.append(list);
  return card;
}

async function loadGrowthHistory() {
  if (!isAdminPage) return;
  return adminReadLanes.history.run();
}

function renderHistoryBackedSections() {
  renderGrowth(state.metricsHistory ?? null);
  if (!state.overview) return;
  renderCounts(state.overview);
  renderQuarantine(state.overview);
  renderDistribution(state.overview.distribution);
}

export function isCurrentLoadGeneration(requestGeneration, currentGeneration) {
  return requestGeneration === currentGeneration;
}
function renderCounts(overview) {
  const counts = overview.counts;
  const contributors = counts.contributions.contributingAccounts;
  const contributorEvidence = contributingAccountsCardEvidence(
    contributors,
    state.metricsHistory?.gauges?.snapshots ?? [],
  );
  const quarantine = overview.quarantine;
  const quarantineDue = quarantine.dueReferenced + quarantine.dueUnreferenced;
  const contributorHistory = metricGaugeEvidence(
    "contributingAccountsTotal",
    "contributingAccountsTotalBounded",
    contributorEvidence.totalBounded,
  );
  const pendingHistory = metricGaugeEvidence(
    "quarantinePendingObjects",
    "quarantinePendingObjectsBounded",
    quarantine.pendingObjectsBounded,
  );
  const metrics = [
    ["Active contributor identities", count(counts.participants.active, counts.participants.bounded), `${count(counts.participants.total, counts.participants.bounded)} total identities`, metricGaugePoints("participantsActive")],
    {
      label: "Identities with accepted data",
      value: count(contributorEvidence.total, contributorEvidence.totalBounded),
      detail: contributorEvidence.exact
        ? `Exact scheduled aggregate · ${formatTime(state.metricsHistory.generatedAt)}`
        : `${count(contributors.acceptedLast30Days, contributors.bounded)} sent data in the last 30 days`,
      points: contributorHistory.points,
      historyUnavailable: contributorHistory.unavailable,
    },
    ["Identities added last 24h", count(counts.participants.enrolledLast24Hours), `${count(counts.participants.enrolledLast7Days)} in the last 7 days`, eventHistoryPoints("participants")],
    ["Current incremental chunks", count(counts.contributions.incrementalChunks.current, counts.contributions.incrementalChunks.bounded), `${count(counts.contributions.incrementalChunks.total, counts.contributions.incrementalChunks.bounded)} journal rows`, metricGaugePoints("corpusCurrentChunks")],
    ["Accepted uploads last 24h", count(counts.contributions.acceptedLast24Hours), `${count(counts.contributions.acceptedLast7Days)} in the last 7 days`, eventHistoryPoints("acceptedUploads")],
    {
      label: "Upload safety registrations",
      value: count(quarantine.pendingObjects, quarantine.pendingObjectsBounded),
      detail: `${quarantine.withinGrace} recent · ${quarantineDue} due`,
      points: pendingHistory.points,
      historyUnavailable: pendingHistory.unavailable,
    },
  ];
  renderMetricCards("#counts", metrics);
}

function addAttentionItem(items, id, topic, level, title, detail, target, linkLabel) {
  items.push({ id, topic, level, title, detail, target, linkLabel });
}

function attentionRow({ id, topic, level, title, detail, target, linkLabel }) {
  const row = document.createElement("div");
  row.className = `admin-attention-item admin-attention-item-${level}`;
  if (id) row.setAttribute("data-alert-id", id);
  if (topic) row.setAttribute("data-alert-topic", topic);
  const dot = document.createElement("span");
  dot.className = "admin-attention-dot";
  dot.setAttribute?.("aria-hidden", "true");
  const copy = document.createElement("div");
  copy.className = "admin-attention-copy";
  const heading = document.createElement("strong");
  heading.textContent = title;
  const caption = document.createElement("small");
  caption.textContent = detail;
  copy.append(heading, caption);
  row.append(dot, copy);
  if (target) {
    const link = document.createElement("a");
    link.className = "admin-attention-link";
    link.href = target;
    link.textContent = linkLabel;
    row.append(link);
  }
  return row;
}

function updateSourceHealth(name, health) {
  state.sourceHealth[name] = health;
  renderSourceHealth();
  refreshAttention();
}

function renderSourceHealth() {
  if (!isAdminPage) return;
  if (state.sourceHealth.history === "stale" && state.metricsHistory) {
    const badge = $("#growth-status");
    badge.className = "admin-source-badge admin-source-partial";
    badge.textContent = `Refresh failed · history through ${formatTime(state.metricsHistory.generatedAt)}`;
  } else if (state.sourceHealth.history === "available" && state.metricsHistory) {
    $("#growth-status").className = "admin-source-badge admin-source-available";
    $("#growth-status").textContent = `History through ${formatTime(state.metricsHistory.generatedAt)}`;
  }
  const preview = state.allowancePreview;
  const stale = state.sourceHealth.allowance === "stale";
  if (preview) {
    $("#admin-community-status").className = `admin-source-badge ${stale ? "admin-source-partial" : "admin-source-available"}`;
    $("#admin-community-status").textContent = stale ? "Refresh failed · previous preview" : "Admin preview available";
  }
  $("#admin-community-freshness").textContent = preview
    ? `Calculated ${formatTime(preview.generatedAt)}${stale ? ". Refresh failed; these are the previous dated results." : "."}`
    : "No usable allowance preview loaded.";
}

function renderDatabaseHealth() {
  if (!isAdminPage) return;
  const snapshot = state.databaseHealth;
  const health = state.sourceHealth.database;
  const badge = $("#database-health-status");
  badge.className = `admin-source-badge ${health === "available" && snapshot?.status === "available" ? "admin-source-available" : "admin-source-partial"}`;
  badge.textContent = health === "stale" ? "Refresh failed · previous checks"
    : snapshot ? snapshot.status === "available" ? "All required API databases readable" : "Database checks need attention"
    : health === "loading" ? "Waiting for database checks" : "Database checks unavailable";
  $("#database-health-freshness").textContent = snapshot
    ? `Checked ${formatTime(snapshot.observedAt)} · ${snapshot.databases.length} API database roles · Storage mode: ${snapshot.storageMode}.${health === "stale" ? " These are previous results, not current health." : ""}`
    : "No usable database check loaded. Refresh to retry; older deployments may not provide this endpoint.";
  const labels = { primary: "Primary service and telemetry", deletion_ledger: "Deletion ledger", analytics: "Separate analytics" };
  const statuses = { reachable: "Readable", unavailable: "Read failed", timeout: "Timed out (5 seconds)", not_configured: "Binding unavailable", not_applicable: "Not used in JSON mode" };
  // The removed ledger (admin-database-health-v0.2) is not a JSON-mode role.
  const statusLabel = row => row.role === "deletion_ledger" && row.status === "not_applicable"
    ? "Removed (append-only)" : statuses[row.status];
  const measurement = (row, value) => row.status === "not_applicable" ? "Not applicable"
    : value === null ? "Unavailable" : value;
  $("#database-health-rows").replaceChildren(...(snapshot?.databases ?? []).map(row => tableRow([
    labels[row.role], statusLabel(row),
    measurement(row, row.responseMs === null ? null : `${formatNumber(row.responseMs)} ms`),
    measurement(row, row.databaseBytes === null ? null : `${formatNumber(row.databaseBytes / (1024 * 1024), { maximumFractionDigits: 2 })} MiB`),
  ])));
}

// Model performance intake (admin-performance-intake-v0.1). Read-only: this
// page has no activation control (gate answer 23). Activation is the
// owner-only runtime activation maintenance task, run from the
// production operations runbook. Every count names its unit and UTC basis,
// and a block the host does not supply reads as unavailable, never as 0.
const PERFORMANCE_DICTIONARY_PREFIX = "telemetry-performance-registry-";
const PERFORMANCE_SPEED_MODE_LABELS = Object.freeze({
  standard: "Standard", fast: "Fast", ultrafast: "Ultrafast",
  unknown: "Unknown (never published)", mixed: "Mixed (never published)", other: "Other (never published)",
});
const PERFORMANCE_PERIOD_LABELS = Object.freeze({ 1: "1 day", 7: "7 days", 30: "30 days", all: "All time" });
const PERFORMANCE_ROUTE_LABELS = Object.freeze({
  accountless_telemetry_performance_authorization: "Grant",
  telemetry_performance_capabilities: "Capabilities",
  telemetry_performance_reports: "Reports",
});
const PERFORMANCE_BASIS_LABELS = Object.freeze({
  v12_parser_inference: "inferred from the v1.2 parser",
  default_no_manifest: "default, no v1.2 manifest",
  client_declared: "declared by the client",
});
const PERFORMANCE_WITHHELD_LABELS = Object.freeze({
  ANALYTICS_V2_PERFORMANCE_CAPACITY: "the publication would exceed its capacity",
  ANALYTICS_V2_PERFORMANCE_RECORD_INVALID: "an included record failed validation",
  ANALYTICS_V2_PERFORMANCE_MODELS_EXCEEDED: "too many models for one slot",
  ANALYTICS_V2_PERFORMANCE_POINTS_EXCEEDED: "too many points for one slot",
});
// A 409 the report parser refused for its dictionary, or a 403 on reports
// while the runtime is active: the origin answers a report whose dictionary
// differs from the device's capability 403 TELEMETRY_TRANSPORT_BLOCKED, the
// same closed code as any other fence refusal, so that row is "possible".
const PERFORMANCE_DICTIONARY_REFUSAL_CODES = new Set([
  "TELEMETRY_RECORD_INVALID_DICTIONARY_UNACCEPTED", "TELEMETRY_RECORD_INVALID_SCHEME_MISMATCH",
]);
// Owner-access refusals clear every private section. Any other 403 on this
// read (for example a route this host does not serve) is unavailable here.
const ADMIN_ACCESS_REFUSAL_CODES = new Set(["ACCESS_REQUIRED", "ADMIN_REQUIRED", "ADMIN_DENIED", "CSRF_INVALID", "HTTP_403"]);
const PERFORMANCE_NO_REPORT_ATTENTION_MILLISECONDS = 48 * 60 * 60 * 1_000;
const PERFORMANCE_UNAVAILABLE = "Unavailable on this host";
const PERFORMANCE_FAILURE_TEXT = Object.freeze({
  404: "This host does not serve the performance intake view (404).",
  403: "This host refused the performance intake view (403); owner access itself is unaffected.",
  503: "The origin could not read the performance intake (503).",
});

function isOwnerAccessRefusal(error) {
  if ([401, 410].includes(error?.httpStatus)) return true;
  return error?.httpStatus === 403 && ADMIN_ACCESS_REFUSAL_CODES.has(error.code);
}

function performanceBlock(snapshot, name) {
  const value = snapshot?.[name];
  return value && !Array.isArray(value) && value.status === "unavailable" ? null : value ?? null;
}

function performanceCount(value, unit) {
  return value === null || value === undefined ? PERFORMANCE_UNAVAILABLE : `${formatNumber(value)} ${unit}`;
}

function performanceDictionaryLabel(version) {
  return version.startsWith(PERFORMANCE_DICTIONARY_PREFIX) ? version.slice(PERFORMANCE_DICTIONARY_PREFIX.length) : version;
}

function performanceSlotLabel(key) {
  const [period, speedMode] = key.split(":");
  return `${PERFORMANCE_PERIOD_LABELS[period] ?? period} · ${PERFORMANCE_SPEED_MODE_LABELS[speedMode] ?? speedMode}`;
}

function performanceArrivals(reports, fromDay) {
  const rows = reports.byArrivalDay.filter(row => row.day >= fromDay);
  return {
    accepted: rows.reduce((total, row) => total + row.accepted, 0),
    replaced: rows.reduce((total, row) => total + row.replaced, 0),
  };
}

function performanceCard(label, value, detail, explanation) {
  const card = document.createElement("div");
  card.className = "admin-card admin-metric";
  const number = document.createElement("strong");
  number.textContent = value;
  const caption = document.createElement("small");
  caption.textContent = detail;
  card.append(labelWithInfo(label, explanation), number, caption);
  return card;
}

function performanceTable(rowsId, emptyId, rows, emptyText) {
  $(`#${rowsId}`).replaceChildren(...rows.map(tableRow));
  const empty = $(`#${emptyId}`);
  empty.hidden = rows.length > 0;
  empty.textContent = emptyText;
}

/** The newest model-performance activation audit row in the overview, if any. */
function latestPerformanceActivationAudit() {
  const rows = (state.overview?.audit ?? []).filter(isPerformanceActivationAudit);
  return rows.reduce((latest, item) => latest === null
    || Date.parse(item.createdAt) > Date.parse(latest.createdAt) ? item : latest, null);
}

/** A started activation with no result while the runtime is still staged. */
export function performanceActivationNeedsReconcile(runtime, audit) {
  return runtime?.state === "staged" && audit?.outcome === "started";
}

function renderPerformanceIntake() {
  if (!isAdminPage) return;
  const snapshot = state.performanceIntake;
  const health = state.performanceIntakeHealth;
  const runtime = performanceBlock(snapshot, "runtime");
  const dictionaries = performanceBlock(snapshot, "dictionaries");
  const grants = performanceBlock(snapshot, "grants");
  const capabilities = performanceBlock(snapshot, "capabilities");
  const reports = performanceBlock(snapshot, "reports");
  const cohorts = performanceBlock(snapshot, "cohorts");
  const refusals = performanceBlock(snapshot, "refusals");
  const publication = performanceBlock(snapshot, "publication");
  const badge = $("#performance-intake-status");
  badge.className = `admin-source-badge ${health === "available" && snapshot ? "admin-source-available" : "admin-source-partial"}`;
  badge.textContent = health === "stale" ? "Refresh failed · previous intake view"
    : snapshot ? runtime === null ? "Runtime state unavailable on this host"
      : runtime.state === "active" ? "Intake active · accepting reports" : "Intake staged · not accepting reports"
    : health === "loading" ? "Waiting for the performance intake view" : "Performance intake unavailable on this host";
  $("#performance-intake-freshness").textContent = snapshot
    ? `Observed ${formatTime(snapshot.generatedAt)}. Per-day tables cover the ${formatNumber(snapshot.windows.days)} UTC days ${snapshot.windows.from} to ${snapshot.windows.through}; rolling counts end at the observation.${health === "stale" ? " These are previous results, not the current intake." : ""}`
    : state.performanceIntakeFailure ?? "No usable intake view loaded. Refresh to retry.";
  const audit = latestPerformanceActivationAudit();
  const reconcile = $("#performance-intake-reconcile");
  reconcile.hidden = !performanceActivationNeedsReconcile(runtime, audit);
  reconcile.textContent = reconcile.hidden ? "" : `Activation needs reconciliation: an activation started ${formatTime(audit.createdAt)} has no recorded result and the runtime is still staged. Retrying that idempotency key answers TELEMETRY_RUNTIME_ACTIVATION_RECONCILE_REQUIRED; follow the runbook and use a new key.`;

  if (!snapshot) {
    for (const id of [
      "performance-intake-cards", "performance-intake-runtime", "performance-intake-last-run",
      "performance-evidence-rows", "performance-arrival-rows", "performance-dictionary-rows",
      "performance-cohort-rows", "performance-refusal-rows", "performance-slot-rows",
    ]) $(`#${id}`).replaceChildren();
    for (const id of [
      "performance-evidence-empty", "performance-arrival-empty", "performance-dictionary-empty",
      "performance-cohort-empty", "performance-refusal-empty", "performance-slot-empty",
    ]) {
      $(`#${id}`).hidden = false;
      $(`#${id}`).textContent = "No intake view loaded.";
    }
    $("#performance-intake-window").textContent = "";
    return;
  }

  const last24 = reports ? performanceArrivals(reports, snapshot.windows.last24HoursFrom.slice(0, 10)) : null;
  const last7 = reports ? performanceArrivals(reports, snapshot.windows.last7DaysFrom.slice(0, 10)) : null;
  $("#performance-intake-cards").replaceChildren(
    performanceCard("Runtime", runtime === null ? PERFORMANCE_UNAVAILABLE : runtime.state === "active" ? "Active" : "Staged",
      runtime === null ? "Not supplied by this host." : `Policy revision ${formatNumber(runtime.policyRevision)} · updated ${formatTime(runtime.updatedAt)}`),
    performanceCard("Active grants", performanceCount(grants?.active, "grant rows"),
      grants === null ? "Not supplied by this host." : `${formatNumber(grants.expired)} expired · ${formatNumber(grants.revoked)} revoked · ${formatNumber(grants.authorizedLast24Hours)} grant rows authorized in the last 24 h, ${formatNumber(grants.authorizedLast7Days)} in 7 days`,
      "The newest grant row per enrollment that is active and unexpired. Counted by row: a grant behind a revoked enrollment still counts, so this is not the number of devices able to report."),
    performanceCard("Active capabilities", performanceCount(capabilities?.active, "device capabilities"),
      capabilities === null ? "Not supplied by this host." : `${formatNumber(capabilities.expired)} expired · ${formatNumber(capabilities.revoked)} revoked (newest capability per device)`),
    performanceCard("Reports received, last 24 h", last24 === null ? PERFORMANCE_UNAVAILABLE : `${formatNumber(last24.accepted + last24.replaced)} reports`,
      last24 === null ? "Not supplied by this host." : `${formatNumber(last24.accepted)} accepted + ${formatNumber(last24.replaced)} replacements, by arrival · whole UTC days, so up to about 48 h`,
      "Admitted reports by the UTC day they arrived. The day rows are whole UTC days overlapping the last 24 hours, so this is an upper bound. Idempotent replays are not counted."),
    performanceCard("Reports received, last 7 days", last7 === null ? PERFORMANCE_UNAVAILABLE : `${formatNumber(last7.accepted + last7.replaced)} reports`,
      last7 === null ? "Not supplied by this host." : `${formatNumber(last7.accepted)} accepted + ${formatNumber(last7.replaced)} replacements, by arrival · whole UTC days, so up to 8 days`),
    performanceCard("Latest evidence day", reports === null ? PERFORMANCE_UNAVAILABLE : reports.latestReportDay ?? "None yet",
      reports === null ? "Not supplied by this host." : `Newest current report day (UTC)${reports.latestReportDay !== null && reports.latestReportDay > snapshot.windows.through ? ", after the observation day" : ""} · latest acceptance ${reports.latestAcceptedAt === null ? "none recorded" : formatTime(reports.latestAcceptedAt)}`),
    performanceCard("Refusals, last 24 h", performanceCount(refusals?.last24Hours, "refused requests"),
      refusals === null ? "Not supplied by this host." : "After device authentication · whole UTC-day counters, an upper bound covering up to about 48 h",
      "Every refusal after a device authenticated adds to a per-day counter by route, status and closed code. The 24-hour figure sums the whole UTC days it overlaps, so it can cover up to about 48 hours. While the runtime is staged, every capability poll is refused 403."),
  );

  const routeLine = snapshot.routes.length === 0 ? "None reported"
    : snapshot.routes.map(route => `${route.routeId} (${route.routeClass})`).join(", ");
  $("#performance-intake-runtime").replaceChildren(
    statusLine("Runtime state", runtime === null ? PERFORMANCE_UNAVAILABLE : runtime.state === "active" ? "Active" : "Staged"),
    statusLine("Policy revision", runtime === null ? PERFORMANCE_UNAVAILABLE : formatNumber(runtime.policyRevision)),
    statusLine("Method", runtime === null ? PERFORMANCE_UNAVAILABLE : `${runtime.methodVersion} · ${runtime.schemaVersion}`),
    statusLine("Deployed source commit", snapshot.deployment.sourceCommit ?? "Not recorded by this deployment"),
    statusLine("Migration history digest", snapshot.deployment.historySha256),
    statusLine("Origin route classes", routeLine),
  );

  const lastRun = publication?.lastRun ?? null;
  $("#performance-intake-last-run").replaceChildren(...(publication === null
    ? [statusLine("Last publication run", PERFORMANCE_UNAVAILABLE)]
    : lastRun === null
      ? [statusLine("Last publication run", "No completed run has carried a performance block")]
      : [
          statusLine("Last publication run", formatTime(lastRun.finishedAt)),
          statusLine("Published", lastRun.published.length === 0 ? "No slot" : lastRun.published.map(performanceSlotLabel).join(", ")),
          statusLine("Unchanged", lastRun.unchanged.length === 0 ? "No slot" : lastRun.unchanged.map(performanceSlotLabel).join(", ")),
          statusLine("Withheld", lastRun.withheld === null ? "No"
            : `Yes: ${PERFORMANCE_WITHHELD_LABELS[lastRun.withheld]} (${lastRun.withheld})`),
          statusLine("Deferred while empty", lastRun.deferredEmpty
            ? "Yes: nothing publishes until a run includes a record" : "No"),
        ]));

  const unavailableRows = (rowsId, emptyId) => performanceTable(rowsId, emptyId, [], PERFORMANCE_UNAVAILABLE);
  if (reports === null) {
    unavailableRows("performance-evidence-rows", "performance-evidence-empty");
    unavailableRows("performance-arrival-rows", "performance-arrival-empty");
  } else {
    performanceTable("performance-evidence-rows", "performance-evidence-empty", reports.byEvidenceDay.slice().reverse().map(row => [
      row.day, formatNumber(row.current), formatNumber(row.superseded), formatNumber(row.records),
    ]), "No report has an evidence day inside the window.");
    performanceTable("performance-arrival-rows", "performance-arrival-empty", reports.byArrivalDay.slice().reverse().map(row => [
      row.day, formatNumber(row.accepted), formatNumber(row.replaced),
    ]), "No report arrived inside the window.");
  }
  if (dictionaries === null) unavailableRows("performance-dictionary-rows", "performance-dictionary-empty");
  else {
    performanceTable("performance-dictionary-rows", "performance-dictionary-empty", dictionaries.map(row => {
      const bases = grants?.activeByDictionary.filter(entry => entry.fieldDictionaryVersion === row.fieldDictionaryVersion) ?? null;
      const reportRow = reports?.byDictionary.find(entry => entry.fieldDictionaryVersion === row.fieldDictionaryVersion) ?? null;
      return [
        performanceDictionaryLabel(row.fieldDictionaryVersion), row.bucketSchemeVersion, humanizeToken(row.contractState),
        bases === null ? PERFORMANCE_UNAVAILABLE : bases.length === 0 ? "None"
          : bases.map(entry => `${formatNumber(entry.devices)} ${PERFORMANCE_BASIS_LABELS[entry.dictionaryBasis]}`).join("; "),
        reports === null ? PERFORMANCE_UNAVAILABLE : formatNumber(reportRow?.current ?? 0),
        reports === null ? PERFORMANCE_UNAVAILABLE : formatNumber(reportRow?.superseded ?? 0),
        reports === null ? PERFORMANCE_UNAVAILABLE : formatNumber(reportRow?.records ?? 0),
      ];
    }), "The origin's dictionary registry is empty.");
  }
  if (cohorts === null) unavailableRows("performance-cohort-rows", "performance-cohort-empty");
  else {
    performanceTable("performance-cohort-rows", "performance-cohort-empty", cohorts.byModel.map(row => [
      row.provider, row.modelId, PERFORMANCE_SPEED_MODE_LABELS[row.speedMode],
      formatNumber(row.cohorts), formatNumber(row.turns),
    ]), "No current report inside the window has a cohort.");
  }
  if (refusals === null) unavailableRows("performance-refusal-rows", "performance-refusal-empty");
  else {
    performanceTable("performance-refusal-rows", "performance-refusal-empty", refusals.byDay.slice().reverse().map(row => [
      row.day, PERFORMANCE_ROUTE_LABELS[row.routeId], String(row.status), row.code, formatNumber(row.refusals),
    ]), "No refusal was counted inside the window.");
  }
  if (publication === null) unavailableRows("performance-slot-rows", "performance-slot-empty");
  else {
    const stored = new Map(publication.slots.map(slot => [`${slot.period}:${slot.speedMode}`, slot]));
    performanceTable("performance-slot-rows", "performance-slot-empty", ADMIN_PERFORMANCE_SLOT_KEYS.map(key => {
      const slot = stored.get(key);
      const [period, speedMode] = key.split(":");
      return slot === undefined
        ? [PERFORMANCE_PERIOD_LABELS[period], PERFORMANCE_SPEED_MODE_LABELS[speedMode], "Not published", "—", "—", "—", "—"]
        : [PERFORMANCE_PERIOD_LABELS[period], PERFORMANCE_SPEED_MODE_LABELS[speedMode], "Published",
            formatNumber(slot.revision), formatTime(slot.releasedAt), slot.end, formatNumber(slot.kernelId)];
    }), "");
  }

  const notes = [];
  if (reports !== null) {
    const outside = reports.outsideWindow;
    notes.push(`Reports by evidence day outside the window: ${formatNumber(outside.evidenceBefore)} before, ${formatNumber(outside.evidenceAfter)} after (future-dated). Arrivals outside: ${formatNumber(outside.arrivalBefore)} before, ${formatNumber(outside.arrivalAfter)} after.`);
    notes.push(`All time: ${formatNumber(reports.current)} current and ${formatNumber(reports.superseded)} superseded reports from ${formatNumber(reports.contributors)} contributors on ${formatNumber(reports.devices)} devices.`);
  }
  if (refusals !== null) {
    notes.push(`Refusals outside the window: ${formatNumber(refusals.outsideWindow.before)} before, ${formatNumber(refusals.outsideWindow.after)} after.`);
  }
  if (cohorts !== null) {
    notes.push(`${formatNumber(cohorts.excludedFromPublicationTurns)} turns inside the window have an unknown, mixed or other speed mode and are never published.`);
  }
  $("#performance-intake-window").textContent = notes.join(" ");
}

function collectPerformanceAttention(items) {
  const snapshot = state.performanceIntake;
  if (!isAdminPage || !snapshot) return;
  const runtime = performanceBlock(snapshot, "runtime");
  const reports = performanceBlock(snapshot, "reports");
  const refusals = performanceBlock(snapshot, "refusals");
  const publication = performanceBlock(snapshot, "publication");
  const target = "#performance-intake-title";
  const observed = `Observed ${formatTime(snapshot.generatedAt)}.`;
  if (runtime?.state === "active" && reports !== null && (reports.latestAcceptedAt === null
      || Date.parse(snapshot.generatedAt) - Date.parse(reports.latestAcceptedAt) > PERFORMANCE_NO_REPORT_ATTENTION_MILLISECONDS)) {
    addAttentionItem(items, "performance-no-reports", "evidence", "warning",
      "Model performance intake is active but accepted no report in 48 hours",
      `${observed} Latest acceptance: ${reports.latestAcceptedAt === null ? "none recorded" : formatTime(reports.latestAcceptedAt)}. Check refusals and client grants; clients re-grant on restart.`,
      target, "Review intake");
  }
  if (refusals !== null && refusals.last24Hours > 0) {
    addAttentionItem(items, "performance-refusals", "collection", "warning",
      "Model performance intake refused requests in the last 24 hours",
      `${formatNumber(refusals.last24Hours)} refused requests (whole UTC-day counters, so an upper bound covering up to about 48 h). ${runtime?.state === "staged" ? "The runtime is staged, so capability polls are refused 403 until activation." : "Review the refusal codes by route."}`,
      target, "Review refusals");
  }
  if (refusals !== null) {
    const fromDay = snapshot.windows.last7DaysFrom.slice(0, 10);
    const rows = refusals.byDay.filter(row => row.day >= fromDay);
    const definite = rows.filter(row => PERFORMANCE_DICTIONARY_REFUSAL_CODES.has(row.code))
      .reduce((total, row) => total + row.refusals, 0);
    const possible = runtime?.state === "active" ? rows.filter(row => row.routeId === "telemetry_performance_reports"
      && row.status === 403 && row.code === "TELEMETRY_TRANSPORT_BLOCKED").reduce((total, row) => total + row.refusals, 0) : 0;
    if (definite + possible > 0) {
      addAttentionItem(items, "performance-dictionary-refusals", "collection", "warning",
        "Model performance reports were refused for their field dictionary",
        `In the UTC days overlapping the last 7 days: ${formatNumber(definite)} reports refused for an unaccepted dictionary or bucket scheme, and ${formatNumber(possible)} report refusals 403 that can be a dictionary differing from the device's capability (the same code covers other fence refusals).`,
        target, "Review refusals");
    }
  }
  if (publication?.lastRun?.withheld) {
    addAttentionItem(items, "performance-withheld", "evidence", "warning",
      "The last community model performance publication was withheld",
      `Run finished ${formatTime(publication.lastRun.finishedAt)}: ${PERFORMANCE_WITHHELD_LABELS[publication.lastRun.withheld]} (${publication.lastRun.withheld}). Review the refresh receipt before the next scheduled run.`,
      target, "Review publication");
  }
  const audit = latestPerformanceActivationAudit();
  if (performanceActivationNeedsReconcile(runtime, audit)) {
    addAttentionItem(items, "performance-activation-reconcile", "maintenance", "warning",
      "Model performance activation needs reconciliation",
      `An activation started ${formatTime(audit.createdAt)} has no recorded result while the runtime is still staged. Follow the runbook with a new idempotency key.`,
      target, "Review intake");
  }
}

function performanceFailureText(error) {
  if (error?.code === "ADMIN_PERFORMANCE_INTAKE_INVALID") {
    return "The performance intake response was malformed and is not shown (ADMIN_PERFORMANCE_INTAKE_INVALID). The rest of this page is unaffected.";
  }
  return PERFORMANCE_FAILURE_TEXT[error?.httpStatus]
    ?? `The performance intake view could not be read (${error?.code ?? "UNEXPECTED_ERROR"}). Refresh to retry.`;
}

function refreshAttention() {
  if (!state.overview || state.overviewUnavailable) return;
  notifyAttention(renderAttention(state.overview));
}

function collectAttentionItems(overview) {
  const items = [];
  if (isAdminPage) {
    for (const [name, label, target] of [
      ["history", "Growth history", "#growth-title"],
      ["allowance", "Allowance preview", "#admin-community-title"],
      ["progress", "Graph reconstruction progress", "#admin-reconstruction-title"],
      ["database", "Database checks", "#database-health-title"],
    ]) {
      const health = state.sourceHealth[name];
      const snapshot = name === "history" ? state.metricsHistory : name === "allowance" ? state.allowancePreview : name === "database" ? state.databaseHealth : state.reconstructionProgress;
      const observedAt = name === "database" ? snapshot?.observedAt : snapshot?.generatedAt;
      const evidenceAge = Date.parse(overview.generatedAt) - Date.parse(observedAt);
      if (health === "available" && evidenceAge > 24 * 60 * 60 * 1_000) {
        addAttentionItem(items, `source-age-${name}`, "evidence", "warning", `${label}: older than 24 hours`,
          `Observed ${formatTime(observedAt)}. The read succeeded, but the evidence is more than a day behind the service snapshot. Check scheduled refresh progress; retained evidence remains visible.`, target, "Review freshness");
      }
      if (health !== "available") addAttentionItem(items, `source-${name}`, "evidence", "warning",
        `${label}: ${health === "loading" ? "waiting for evidence" : health === "stale" ? "refresh failed" : "unavailable"}`,
        health === "stale" ? "Previous dated evidence remains visible. Refresh to check for recovery."
          : "This source has not supplied usable current evidence. Check the section and refresh.", target, "Review source");
    }
  }
  if (state.sourceHealth.database === "available" && state.databaseHealth?.status === "degraded") {
    addAttentionItem(items, "database-health", "evidence", "warning", "Database checks need attention",
      "At least one required database could not be read, or the storage configuration is invalid. Review each role and check Cloudflare D1 before retrying.",
      "#database-health-title", "Review databases");
  }
  collectPerformanceAttention(items);
  if ([4, 5].includes(state.reconstructionProgress?.schemaVersion) && state.reconstructionProgress.work.lastRun?.state === "failed") {
    addAttentionItem(items, "full-refresh-failed", "maintenance", "warning", "Last recorded analytics refresh failed",
      "Published evidence remains visible. Current execution and unrecorded failures are unavailable.",
      "#admin-reconstruction-title", "Review refresh");
  }
  const collection = overview.collection;
  const lifecycle = overview.lifecycle;
  const reconciliation = overview.reconciliation;
  const quarantine = overview.quarantine;
  const daily = overview.dailyPublication;
  const disabledControls = [
    ["enrollment", "enrollment"],
    ["uploadRegistration", "upload registration"],
    ["processing", "processing"],
    ["publication", "publication"],
  ].filter(([name]) => !collection[name]).map(([, label]) => label);

  if (collection.state !== "operational") {
    addAttentionItem(
      items,
      "collection-state",
      "collection",
      collection.state === "contained" ? "alert" : "warning",
      `Collection is ${collection.state}`,
      `${disabledControls.join(", ")} ${disabledControls.length === 1 ? "is" : "are"} disabled.`,
      "#controls-title",
      "Review controls",
    );
  }

  const maintenanceFailures = [];
  if (lifecycle.state === "failed") {
    maintenanceFailures.push(lifecycle.failureCode ?? "retention lifecycle failed");
  }
  if (reconciliation.state === "failed") {
    maintenanceFailures.push(
      reconciliation.failureCode ?? "object reconciliation failed",
    );
  }
  if (maintenanceFailures.length > 0) {
    addAttentionItem(
      items,
      "maintenance-failure",
      "maintenance",
      "alert",
      "Maintenance failure recorded",
      maintenanceFailures.join(" · "),
      "#maintenance-title",
      "Open maintenance",
    );
  }

  const maintenanceAge = Date.parse(overview.generatedAt) - Date.parse(lifecycle.lastCompletedAt);
  if (!Number.isFinite(maintenanceAge) || maintenanceAge < 0 || maintenanceAge > 2 * 60 * 60 * 1_000) {
    addAttentionItem(items, "maintenance-freshness", "maintenance", "warning",
      "Maintenance observation needs a refresh",
      `Last completed retention pass: ${formatTime(lifecycle.lastCompletedAt)}. No valid completion within two hours of this snapshot; check scheduled maintenance.`,
      "#readiness-title", "Review maintenance");
  }
  if (lifecycle.state !== "failed" && (lifecycle.state !== "completed"
      || !lifecycle.quarantineRetentionComplete || !lifecycle.restoreReplayComplete
      || !reconciliation.reconciliationComplete
      || reconciliation.maintenanceRunAt !== lifecycle.maintenanceRunAt)) {
    addAttentionItem(items, "maintenance-incomplete", "maintenance", "warning",
      "Maintenance readiness is incomplete",
      "Retention, restore replay and reconciliation must finish in the same maintenance cycle. Review the recorded states before assuming readiness.",
      "#readiness-title", "Review readiness");
  }
  const ingress = overview.ingress;
  if (ingress && (ingress.activeLeases >= ingress.maximumConcurrent || ingress.availableStartTokens < 1)) {
    addAttentionItem(items, "ingress-pressure", "collection", "warning", "Upload admission is at capacity",
      `${ingress.activeLeases}/${ingress.maximumConcurrent} slots in use; ${ingress.availableStartTokens} start tokens. This is a snapshot, not sustained-load evidence.`,
      "#ingress-title", "Review ingress");
  }
  const dueObjects = quarantine.dueReferenced + quarantine.dueUnreferenced;
  if (dueObjects > 0) {
    addAttentionItem(
      items,
      "storage-reconciliation-due",
      "maintenance",
      "warning",
      `${dueObjects} upload safety ${dueObjects === 1 ? "registration is" : "registrations are"} due`,
      `${quarantine.dueReferenced} referenced · ${quarantine.dueUnreferenced} unreferenced.`,
      "#storage-safety-title",
      "Review storage",
    );
  }

  const queuedRebuilds = (overview.pendingHistoricalRebuilds ?? 0)
    + daily.pendingRebuilds;
  if (queuedRebuilds > 0) {
    addAttentionItem(
      items,
      "rebuild-queue",
      "maintenance",
      "warning",
      `${count(queuedRebuilds, daily.pendingRebuildsBounded || overview.pendingHistoricalRebuildsBounded)} publication ${queuedRebuilds === 1 ? "rebuild is" : "rebuilds are"} queued`,
      overview.pendingHistoricalRebuilds === null
        ? `${count(daily.pendingRebuilds, daily.pendingRebuildsBounded)} daily. Typed historical work is measured by completed publication evidence.`
        : `${count(overview.pendingHistoricalRebuilds, overview.pendingHistoricalRebuildsBounded)} weekly · ${count(daily.pendingRebuilds, daily.pendingRebuildsBounded)} daily.`,
      "#readiness-title",
      "Review queues",
    );
  }

  const ingressUnavailable = overview.ingress === null;
  const activityEvidenceUnavailable =
    overview.distribution.cloudflare.status !== "available";
  if (ingressUnavailable || activityEvidenceUnavailable) {
    let title = "Operational evidence is incomplete";
    let detail = "Upload protection status and first-party app activity analytics could not be refreshed.";
    if (ingressUnavailable && !activityEvidenceUnavailable) {
      title = "Upload protection status is unavailable";
      detail = "The dashboard could not read the current upload admission budget.";
    } else if (!ingressUnavailable && activityEvidenceUnavailable) {
      title = "App activity evidence is unavailable";
      detail = "First-party preflight, native and Electron update activity could not be refreshed.";
    }
    addAttentionItem(
      items,
      "evidence-availability",
      "evidence",
      "warning",
      title,
      detail,
      ingressUnavailable && !activityEvidenceUnavailable ? "#ingress-title" : "#distribution-title",
      "Review evidence",
    );
  }

  const analytics = overview.distribution.cloudflare;
  if (analytics.sampled || analytics.bounded || analytics.observedVersionsBounded) {
    addAttentionItem(items, "activity-coverage", "evidence", "warning", "App activity evidence has coverage limits",
      "Sampling or a result cap limits the activity counts or version list. Inspect the source details before comparing adoption.",
      "#distribution-title", "Review coverage");
  }
  const github = overview.distribution.github;
  if (github.status !== "available") {
    addAttentionItem(
      items,
      "github-availability",
      "evidence",
      "warning",
      "GitHub release evidence is unavailable",
      github.reasonCode === "GITHUB_SNAPSHOT_PENDING"
        ? "The first complete all-release snapshot has not been recorded yet."
        : `The dashboard retained no complete GitHub release snapshot (${github.reasonCode}).`,
      "#distribution-title",
      "Review distribution",
    );
  } else if (github.sync.stale || github.sync.lastFailureCode !== null) {
    addAttentionItem(
      items,
      "github-refresh",
      "evidence",
      "warning",
      "GitHub release evidence needs a refresh",
      github.sync.lastFailureCode !== null
        ? `Latest GitHub sync failed (${github.sync.lastFailureCode}); last good totals remain visible.`
        : "The last complete GitHub release snapshot is older than the normal refresh window.",
      "#distribution-title",
      "Sync releases",
    );
  }
  if (github.history.counterRegressions > 0) {
    addAttentionItem(
      items,
      "github-counter-regression",
      "evidence",
      "warning",
      `${github.history.counterRegressions} GitHub DMG ${github.history.counterRegressions === 1 ? "counter decreased" : "counters decreased"}`,
      "The affected asset may have been replaced or corrected; no negative download total is shown.",
      "#distribution-title",
      "Review releases",
    );
  }

  const generatedAt = Date.parse(overview.generatedAt);
  const recentServerFailures = overview.errors.groups.filter((event) => {
    const occurredAt = Date.parse(event.latestAt);
    const age = generatedAt - occurredAt;
    return event.status >= 500
      && Number.isFinite(age)
      && age >= 0
      && age <= 24 * 60 * 60 * 1_000;
  });
  if (recentServerFailures.length > 0) {
    const latest = recentServerFailures
      .map((event) => event.latestAt)
      .sort()
      .at(-1);
    addAttentionItem(
      items,
      "sampled-server-failure",
      "failures",
      "warning",
      `Sampled server failures recorded in the last 24 hours`,
      `${recentServerFailures.length} error groups have recent events. Latest: ${formatTime(latest)}. This is a bounded sample, not a full error rate.`,
      "#errors-title",
      "Review diagnostics",
    );
  }

  return items;
}

function renderAttention(overview) {
  const items = collectAttentionItems(overview);
  const badge = $("#operator-attention-badge");
  if (items.length === 0) {
    badge.className = "admin-source-badge admin-source-available";
    badge.textContent = "No action indicated";
    $("#operator-attention").replaceChildren(attentionRow({
      level: "ok",
      title: "No current action is indicated by this snapshot",
      detail: "Collection is operational, no reconciliation or rebuild work is due, first-party activity evidence is available, and no sampled 5xx group has a retained event in the last 24 hours. This is not an uptime or end-to-end readiness check.",
      target: null,
      linkLabel: null,
    }));
    return [];
  }

  const alerts = items.filter((item) => item.level === "alert");
  badge.className = `admin-source-badge ${
    alerts.length > 0 ? "admin-source-alert" : "admin-source-partial"
  }`;
  badge.textContent = alerts.length > 0
    ? `Action required · ${items.length}`
    : `Review · ${items.length}`;
  items.sort((left, right) => Number(right.level === "alert")
    - Number(left.level === "alert"));
  $("#operator-attention").replaceChildren(...items.map(attentionRow));
  return items;
}

function renderQuarantine(overview) {
  const quarantine = overview.quarantine;
  const reconciliation = overview.reconciliation;
  const badge = $("#quarantine-status-badge");
  if (reconciliation.state === "failed") {
    badge.className = "admin-source-badge admin-source-alert";
    badge.textContent = "Action required";
  } else if (quarantine.dueUnreferenced > 0) {
    badge.className = "admin-source-badge admin-source-partial";
    badge.textContent = "Cleanup due";
  } else if (quarantine.dueReferenced > 0
      || !reconciliation.reconciliationComplete) {
    badge.className = "admin-source-badge admin-source-partial";
    badge.textContent = "Reconciliation due";
  } else {
    badge.className = "admin-source-badge admin-source-available";
    badge.textContent = quarantine.withinGrace > 0 ? "Healthy · settling" : "Clear";
  }

  const historyUnavailable = metricGaugeEvidence(
    "quarantinePendingObjects",
    "quarantinePendingObjectsBounded",
    quarantine.pendingObjectsBounded,
  ).unavailable;

  renderMetricCards("#quarantine-counts", [
    {
      label: "Recent registrations",
      value: count(quarantine.withinGrace, quarantine.pendingObjectsBounded),
      detail: `normal ${quarantine.gracePeriodMinutes}-minute safety window`,
      points: metricGaugePoints("quarantineWithinGrace"),
      historyUnavailable,
    },
    {
      label: "Due and referenced",
      value: count(quarantine.dueReferenced, quarantine.pendingObjectsBounded),
      detail: "valid objects; temporary markers should clear",
      points: metricGaugePoints("quarantineDueReferenced"),
      historyUnavailable,
    },
    {
      label: "Due and unreferenced",
      value: count(quarantine.dueUnreferenced, quarantine.pendingObjectsBounded),
      detail: "orphan candidates scheduled for safe deletion",
      points: metricGaugePoints("quarantineDueUnreferenced"),
      historyUnavailable,
    },
  ]);

  $("#quarantine-status").replaceChildren(
    statusLine(
      "Pending registrations",
      count(quarantine.pendingObjects, quarantine.pendingObjectsBounded),
    ),
    statusLine("Oldest registration", formatTime(quarantine.oldestRegisteredAt)),
    statusLine("Newest registration", formatTime(quarantine.newestRegisteredAt)),
    statusLine("Next registration becomes due", formatTime(quarantine.nextEligibleAt)),
    statusLine("Eligible cutoff now", formatTime(quarantine.cutoffAt)),
    statusLine("Last reconciliation", formatTime(reconciliation.lastCompletedAt)),
    statusLine("Last pass cutoff", formatTime(reconciliation.cutoffAt)),
    statusLine("Registrations examined last pass", text(reconciliation.registrationsExamined)),
    statusLine("Referenced objects preserved", text(reconciliation.referencedObjectsPreserved)),
    statusLine("Orphan objects removed", text(reconciliation.orphanObjectsDeleted)),
    statusLine("Reconciliation failure", text(reconciliation.failureCode)),
  );
}

function distributionCount(value, cloudflare) {
  if (value === null || value === undefined) return "—";
  return `${cloudflare.sampled ? "≈" : ""}${value}${cloudflare.bounded ? "+" : ""}`;
}

function percentage(value, total) {
  if (!Number.isFinite(value) || !Number.isFinite(total) || total <= 0) {
    return "—";
  }
  return `${Math.round((value / total) * 100)}%`;
}

function distributionSegmentPoints(cloudflare, key) {
  if (!Array.isArray(cloudflare.bySegment) || cloudflare.bySegment.length === 0) {
    return null;
  }
  const points = cloudflare.bySegment.flatMap((segment) => (
    typeof segment[key] === "number"
      ? [{ at: segment.endsAt, value: segment[key] }]
      : []
  ));
  return points.length > 0 ? points : null;
}

function downloadHistoryPoints({ delta = false } = {}) {
  const history = state.metricsHistory;
  if (!history?.downloads.available) return null;
  const points = history.downloads.byDay.map((row) => ({
    at: row.day,
    value: row.cumulativeDmgDownloads,
  })).slice(-30);
  if (!delta) return points;
  return points.slice(1).map((point, index) => ({
    at: point.at,
    value: Math.max(0, point.value - points[index].value),
  }));
}

function renderDistribution(distribution) {
  const cloudflare = distribution.cloudflare;
  const github = distribution.github;
  const cloudflareAvailable = cloudflare.status === "available";
  const cloudflareHistoryUnavailable = !cloudflareAvailable
    || cloudflare.sampled === true
    || cloudflare.bounded === true;
  const githubAvailable = github.status === "available";
  const sourcesQualified = cloudflareAvailable && githubAvailable && !cloudflare.sampled && !cloudflare.bounded
    && !cloudflare.observedVersionsBounded && !github.sync.stale && github.sync.lastFailureCode === null;
  const badge = $("#distribution-status");
  badge.className = `admin-source-badge ${
    sourcesQualified
      ? "admin-source-available"
      : "admin-source-partial"
  }`;
  badge.textContent = cloudflareAvailable && githubAvailable
    ? sourcesQualified ? "Sources available" : "Available · review source limits"
    : cloudflareAvailable
      ? "Activity available · GitHub unavailable"
      : cloudflare.status === "not_configured" && github.status === "not_configured"
        ? "Setup required"
        : "Activity evidence unavailable";

  const active = cloudflare.activeSourceAddresses;
  const preflight = cloudflare.preflight;
  const checks = cloudflare.sparkleChecks;
  const electronChecks = cloudflare.electronChecks;
  const downloads = cloudflare.sparkleDownloads;
  const current = cloudflare.currentVersionSourceAddresses;
  const release = github.release;
  const summary = github.summary;
  const history = github.history;
  renderMetricCards("#distribution-counts", [
    {
      label: "Active-install proxy",
      value: distributionCount(active?.last24Hours, cloudflare),
      detail: `Last 24h above · ${distributionCount(active?.last7Days, cloudflare)} distinct source addresses/7d`,
      points: distributionSegmentPoints(cloudflare, "activeSourceAddresses"),
      historyUnavailable: cloudflareHistoryUnavailable,
    },
    {
      label: "App preflight call-ins",
      value: distributionCount(preflight?.requests.last24Hours, cloudflare),
      detail: `Last 24h above · ${distributionCount(preflight?.sourceAddresses.last24Hours, cloudflare)} addresses · ${distributionCount(preflight?.requests.last7Days, cloudflare)} requests/7d`,
      points: distributionSegmentPoints(cloudflare, "preflightRequests"),
      historyUnavailable: cloudflareHistoryUnavailable,
    },
    {
      label: "Sparkle update checks",
      value: distributionCount(checks?.requests.last24Hours, cloudflare),
      detail: `Last 24h above · ${distributionCount(checks?.sourceAddresses.last24Hours, cloudflare)} addresses · ${distributionCount(checks?.requests.last7Days, cloudflare)} checks/7d`,
      points: distributionSegmentPoints(cloudflare, "sparkleCheckRequests"),
      historyUnavailable: cloudflareHistoryUnavailable,
    },
    {
      label: "Electron update checks",
      value: distributionCount(electronChecks?.requests.last24Hours, cloudflare),
      detail: `Last 24h above · ${distributionCount(electronChecks?.sourceAddresses.last24Hours, cloudflare)} addresses · ${distributionCount(electronChecks?.requests.last7Days, cloudflare)} checks/7d`,
      points: distributionSegmentPoints(cloudflare, "electronCheckRequests"),
      historyUnavailable: cloudflareHistoryUnavailable,
    },
    {
      label: "Sparkle artifact fetches",
      value: distributionCount(downloads?.requests.last24Hours, cloudflare),
      detail: `Last 24h above · ${distributionCount(downloads?.sourceAddresses.last24Hours, cloudflare)} addresses · ${distributionCount(downloads?.requests.last7Days, cloudflare)} fetches/7d`,
      points: distributionSegmentPoints(cloudflare, "sparkleDownloadRequests"),
      historyUnavailable: cloudflareHistoryUnavailable,
    },
    {
      label: "Latest GitHub tag match",
      value: distributionCount(current?.last24Hours, cloudflare),
      detail: cloudflare.currentVersion
        ? `v${cloudflare.currentVersion} · last 24h above · ${distributionCount(current?.last7Days, cloudflare)} addresses/7d`
        : "current release could not be matched to traffic",
      points: distributionSegmentPoints(
        cloudflare,
        "currentVersionSourceAddresses",
      ),
      historyUnavailable: cloudflareHistoryUnavailable
        || cloudflare.currentVersion === null,
    },
    [
      "GitHub DMG downloads",
      summary ? count(summary.dmgDownloads) : "—",
      summary
        ? `${summary.releaseCount} releases · ${summary.dmgAssetCount} DMG assets · all time`
        : "unavailable from GitHub; activity counts are unaffected",
      downloadHistoryPoints(),
    ],
    [
      "GitHub DMG downloads since prior snapshot",
      history.dmgDownloadsSincePrevious === null
        ? "—"
        : count(history.dmgDownloadsSincePrevious),
      history.previousObservedAt
        ? `${formatTime(history.previousObservedAt)} → ${formatTime(history.latestObservedAt)}`
        : "available after a second complete snapshot",
      downloadHistoryPoints({ delta: true }),
    ],
  ]);

  if (isAdminPage) {
    $("#distribution-estimate-note").textContent = !cloudflareAvailable
      ? "Update traffic is unavailable. GitHub download counts are a separate source."
      : `${cloudflare.sampled ? "≈ marks sampled Cloudflare traffic: requests are estimates and distinct addresses cover only the returned sample. " : "Cloudflare returned unsampled traffic for this window. "}${cloudflare.bounded ? "+ marks a query row cap: more traffic may be missing. " : ""}${cloudflareHistoryUnavailable ? "Traffic trends are hidden while coverage is incomplete. " : ""}GitHub download counters are not sampled.`;
    const syncStatus = github.sync.lastFailureCode
      ? `GitHub sync failed (${github.sync.lastFailureCode}); check the source details and retry sync.`
      : github.sync.stale
        ? "GitHub snapshot is stale; sync releases to refresh it."
        : githubAvailable ? "GitHub release data is current." : "GitHub release data is unavailable.";
    $("#distribution-source-summary").textContent = `${cloudflareAvailable
      ? cloudflare.sampled || cloudflare.bounded
        ? "Traffic has coverage limits; use it as an activity signal, not an installation count."
        : "Traffic is available without sampling or a query row cap."
      : "Traffic analytics are unavailable; activity cannot be assessed."} ${syncStatus}${history.counterRegressions > 0 ? ` ${history.counterRegressions} download counters decreased; comparisons need review.` : ""}`;
  }

  const versions = cloudflare.observedVersions;
  const activeAddresses = active?.last7Days ?? 0;
  $("#distribution-version-rows").replaceChildren(
    ...versions.map((version) => tableRow([
      version.client === "native" ? "Native" : "Electron",
      version.operatingSystem === "macos"
        ? version.architecture === "arm64" ? "macOS · Apple silicon" : "macOS · Intel"
        : version.operatingSystem === "windows" ? "Windows" : "Linux",
      version.version ?? "Unknown",
      percentage(version.sourceAddressesLast7Days, activeAddresses),
      distributionCount(version.sourceAddressesLast7Days, cloudflare),
      distributionCount(version.requestsLast7Days, cloudflare),
    ])),
  );
  if (isAdminPage) {
    const totals = cloudflare.observedTotals;
    const platformName = os => ({ macos: "macOS", windows: "Windows", linux: "Linux" })[os];
    $("#distribution-total-rows").replaceChildren(...(totals ? [
      ...(totals.macosArchitectures ?? []).map(row => tableRow([
        "Architecture total",
        row.architecture === "arm64" ? "macOS · Apple silicon" : "macOS · Intel",
        "All versions",
        percentage(row.sourceAddressesLast7Days, activeAddresses),
        distributionCount(row.sourceAddressesLast7Days, cloudflare),
        distributionCount(row.requestsLast7Days, cloudflare),
      ])),
      ...totals.platforms.map(row => tableRow([
        row.operatingSystem === "macos" ? "macOS subtotal" : "Platform total",
        platformName(row.operatingSystem), "All versions",
        percentage(row.sourceAddressesLast7Days, activeAddresses),
        distributionCount(row.sourceAddressesLast7Days, cloudflare),
        distributionCount(row.requestsLast7Days, cloudflare),
      ])),
      tableRow(["Overall total", "All OS", "All versions",
        percentage(totals.overall.sourceAddressesLast7Days, activeAddresses),
        distributionCount(totals.overall.sourceAddressesLast7Days, cloudflare),
        distributionCount(totals.overall.requestsLast7Days, cloudflare)]),
    ] : []));
  }
  $("#distribution-version-empty").hidden = versions.length !== 0;
  $("#distribution-version-empty").textContent = cloudflareAvailable
    ? "No recognized app-version traffic was observed in this window."
    : "App-version evidence is unavailable; this does not mean there are no active apps.";
  if (isAdminPage) $("#distribution-version-coverage").textContent =
    `${cloudflare.observedVersionsBounded ? "Version list capped; additional rows are omitted. " : ""}macOS architecture comes from the update-feed path. The macOS subtotal counts each address once across Apple silicon and Intel; architecture rows can overlap. Address reach uses all observed active addresses as its denominator. One address can occur in several app, OS, architecture or version rows, so percentages need not sum to 100%. Each total counts an address once across all included apps and versions; platform totals can overlap. ${cloudflare.observedTotals ? "" : "Totals are unavailable from this snapshot. "}Unknown means no usable TiboTattle app version was present in the updater request; it cannot be recovered from the OS or update feed.`;

  const releases = github.releases;
  $("#github-release-rows").replaceChildren(
    ...releases.map((githubRelease) => {
      const installers = githubRelease.installerDownloads;
      const values = [
        installers.macArm64, installers.macX64,
        installers.windowsX64, installers.linuxX64,
      ];
      const total = values.some(value => value !== null)
        ? count(values.reduce((sum, value) => sum + (value ?? 0), 0))
        : "—";
      return tableRow([
        githubRelease.tag,
        githubRelease.prerelease ? "Prerelease" : "Stable",
        ...values.map(value => value === null ? "—" : count(value)),
        total,
        formatTime(githubRelease.publishedAt),
      ]);
    }),
  );
  const installerKeys = ["macArm64", "macX64", "windowsX64", "linuxX64"];
  const installerTotals = installerKeys.map(key => {
    const published = releases.some(release => release.installerDownloads[key] !== null);
    return published
      ? releases.reduce((sum, release) => sum + (release.installerDownloads[key] ?? 0), 0)
      : null;
  });
  $("#github-release-total-rows").replaceChildren(...(releases.length ? [tableRow([
    `Grand total · all ${releases.length} releases`,
    "All versions",
    ...installerTotals.map(value => value === null ? "—" : count(value)),
    installerTotals.some(value => value !== null)
      ? count(installerTotals.reduce((sum, value) => sum + (value ?? 0), 0))
      : "—",
    "All time",
  ])] : []));
  $("#github-release-empty").hidden = releases.length !== 0;

  $("#distribution-source-status").replaceChildren(
    statusLine(
      "Cloudflare analytics",
      `${cloudflare.status === "not_configured" ? "not configured" : cloudflare.status}${cloudflare.reasonCode ? ` · ${cloudflare.reasonCode}` : ""}`,
    ),
    statusLine(
      "Evidence window",
      cloudflare.window
        ? `${formatTime(cloudflare.window.startsAt)} → ${formatTime(cloudflare.window.endsAt)}`
        : "—",
    ),
    statusLine(
      "Sampling",
      cloudflare.sampled === null
        ? "—"
        : cloudflare.sampled
          ? "Cloudflare returned sampled estimates"
          : "unsampled (sample interval 1)",
    ),
    statusLine(
      "Result bound",
      cloudflare.bounded === null
        ? "—"
        : cloudflare.bounded
          ? "one or more 10,000-row caps reached"
          : "no query row cap reached",
    ),
    statusLine(
      "GitHub releases",
      github.status === "not_configured" ? "not configured" : github.status,
    ),
    statusLine(
      "Latest release",
      release ? `${release.tag} · ${formatTime(release.publishedAt)}` : "—",
    ),
    statusLine(
      "GitHub snapshot",
      history.latestObservedAt ? formatTime(history.latestObservedAt) : "—",
    ),
    statusLine(
      "GitHub sync",
      github.sync.lastFailureCode
        ? `failed · ${github.sync.lastFailureCode}`
        : github.sync.stale
          ? "stale"
          : github.sync.lastSuccessAt
            ? `healthy · ${formatTime(github.sync.lastSuccessAt)}`
            : "pending",
    ),
    statusLine("Counter regressions", text(history.counterRegressions)),
    statusLine("Raw source addresses stored", "no"),
  );
}

function renderControls(controls) {
  if (state.controlsDirty) {
    renderControlStatus();
    return;
  }
  state.controlsRevision = controls.revision;
  for (const name of ["enrollment", "uploadRegistration", "processing", "publication"]) {
    $(`input[name="${name}"]`).checked = controls[name] === true;
  }
  renderControlStatus();
}

function renderControlStatus() {
  if (!isAdminPage) return;
  $("#controls-fields").disabled = state.overviewUnavailable || state.actionPending;
  $("#save-controls").disabled = state.overviewUnavailable || state.actionPending || !state.controlsDirty || state.controlsRevision !== state.overview?.collection.revision;
  $("#discard-controls").disabled = state.actionPending || !state.controlsDirty || state.overviewUnavailable;
  $("#run-maintenance").disabled = state.overviewUnavailable || state.actionPending;
  $("#sync-distribution").disabled = state.overviewUnavailable || state.actionPending;
  $("#preview-v11-adoption").disabled = state.overviewUnavailable || state.actionPending;
  $("#apply-v11-adoption").disabled = state.overviewUnavailable || state.actionPending
    || !(state.v11AdoptionPreview?.adoptable > 0);
  $("#controls-status").textContent = state.overviewUnavailable
    ? "Load a current service snapshot before changing controls."
    : state.controlsDirty
      ? state.controlsRevision !== state.overview.collection.revision
        ? "Service controls changed since you started editing. Discard your draft and review the current revision before saving."
        : `Unsaved changes based on revision ${state.controlsRevision}. Refresh keeps this draft.`
      : `Current revision ${state.controlsRevision}. Checked means enabled.`;
}

function beginAdminAction() {
  if (!state.overview || state.overviewUnavailable || state.actionPending) return false;
  state.actionPending = true;
  renderControlStatus();
  return true;
}

function endAdminAction() {
  state.actionPending = false;
  renderControlStatus();
}

function statusLine(label, value) {
  const line = document.createElement("p");
  line.className = "admin-status-line";
  const name = document.createElement("strong");
  name.append(labelWithInfo(label), document.createTextNode(": "));
  line.append(name, document.createTextNode(value));
  return line;
}

function renderIngress(ingress) {
  const card = $("#ingress-status");
  if (ingress === null) {
    card.replaceChildren(statusLine(
      "Upload ingress budget",
      "unavailable — the budget binding is not configured or unreachable",
    ));
    return;
  }
  card.replaceChildren(
    statusLine("Active leases", `${ingress.activeLeases} of ${ingress.maximumConcurrent}`),
    statusLine("Available start tokens", `${ingress.availableStartTokens} of ${ingress.burst}`),
    statusLine("Concurrency denials", text(ingress.concurrencyDenials)),
    statusLine("Start-rate denials", text(ingress.startRateDenials)),
    statusLine("Last denied", formatTime(ingress.lastDeniedAt)),
  );
}

function renderErrors(errors) {
  const body = $("#error-groups");
  body.replaceChildren(...errors.groups.map((group) => tableRow([
    group.routeClass,
    group.errorCode,
    group.status,
    `${group.occurrences} (${group.ratePerDay}/day)`,
    formatTime(group.latestAt),
  ])));
  $("#error-empty").hidden = errors.groups.length !== 0;
  $("#recent-diagnostic-rows").replaceChildren(
    ...errors.recentDiagnostics.map((diagnostic) => tableRow([
      diagnostic.requestId,
      diagnostic.routeClass,
      diagnostic.errorCode,
      diagnostic.status,
      formatTime(diagnostic.occurredAt),
    ])),
  );
  $("#recent-diagnostic-empty").hidden = errors.recentDiagnostics.length !== 0;
  const summary = $("#diagnostic-retention-summary");
  if (summary) {
    summary.textContent = `${errors.sampled ? "A bounded sample" : "Retained events"} of service 5xx failures is kept for ${errors.retentionDays} days, capped at ${count(errors.capacity)} events. Retained service request IDs are UUIDs; TT-… references stay only in the reporting device’s local diagnostics log.`;
  }
  renderDiagnosticLookup();
}

function renderDiagnosticLookup() {
  const lookup = $("#diagnostic-lookup");
  const result = state.diagnosticLookup;
  if (result?.event) {
    lookup.textContent = `${result.event.requestId}: HTTP ${result.event.status} · ${result.event.errorCode} on ${result.event.routeClass} at ${formatTime(result.event.occurredAt)}`;
    lookup.hidden = false;
  } else if (result?.message) {
    lookup.textContent = result.message;
    lookup.hidden = false;
  } else {
    lookup.hidden = true;
  }
}

async function lookupDiagnosticReference() {
  const lookupGeneration = ++state.diagnosticLookupGeneration;
  const reference = $("#diagnostic-reference").value.trim();
  const kind = diagnosticReferenceKind(reference);
  if (kind === "local") {
    state.diagnosticLookup = {
      message: "TT-… references are local to the reporting device and are not uploaded here. Ask for the local diagnostics log or export from that device.",
    };
    renderDiagnosticLookup();
    return;
  }
  if (kind === "invalid-local") {
    state.diagnosticLookup = {
      message: "That TT reference is incomplete or malformed. A local reference looks like TT-7QF3K2 and can be checked only in the reporting device’s diagnostics log.",
    };
    renderDiagnosticLookup();
    return;
  }
  if (kind !== "retained") {
    state.diagnosticLookup = {
      message: "Enter the UUID service request ID shown with the 5xx response (xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx).",
    };
    renderDiagnosticLookup();
    return;
  }
  state.diagnosticLookup = { message: "Looking up that exact retained service request ID…" };
  renderDiagnosticLookup();
  try {
    const overview = projectAdminOverview(await request(
      `/api/v1/admin/overview?diagnosticReference=${encodeURIComponent(reference)}`,
    ));
    if (!isCurrentLoadGeneration(
      lookupGeneration,
      state.diagnosticLookupGeneration,
    )) return;
    state.diagnosticLookup = overview.errors.lookup
      ? { event: overview.errors.lookup }
      : { message: `No retained sampled service failure matched ${reference}.` };
  } catch (error) {
    if (!isCurrentLoadGeneration(
      lookupGeneration,
      state.diagnosticLookupGeneration,
    )) return;
    if (refuseAdminAccess(error)) return;
    state.diagnosticLookup = { message: `Lookup unavailable: ${error.message}.` };
  }
  renderDiagnosticLookup();
}

export function diagnosticReferenceKind(reference) {
  const normalized = typeof reference === "string" ? reference.trim() : "";
  if (LOCAL_DIAGNOSTIC_REFERENCE.test(normalized)) return "local";
  if (/^TT-/iu.test(normalized)) return "invalid-local";
  return RETAINED_SERVICE_REQUEST_ID.test(normalized) ? "retained" : "invalid";
}

function renderOperational(overview) {
  const lifecycle = overview.lifecycle;
  const reconciliation = overview.reconciliation;
  const daily = overview.dailyPublication;
  const historical = overview.historicalPublication;
  const historicalUnavailable = historical?.status === "unavailable";
  const publicationRows = historicalUnavailable
    ? [["Historical model publication", "unavailable on this host (no source yet)"]]
    : historical
    ? [
      ["Historical model days", count(
        historical.publishedDays,
        historical.publishedDaysBounded,
      )],
      ["Latest historical evidence", text(historical.latestEvidenceDay)],
      ["Latest historical calculation", formatTime(historical.latestComputedAt)],
      ["Historical graph preview", historical.previewState === "not_published"
        ? "not published"
        : `${historical.previewState} · ${formatTime(historical.previewGeneratedAt)}`],
    ]
    : [["Weekly rebuild queue", count(overview.pendingHistoricalRebuilds, overview.pendingHistoricalRebuildsBounded)]];
  $("#lifecycle-status").replaceChildren(
    ...[
      ["Retention lifecycle", `${lifecycle.state} · ${lifecycle.quarantineRetentionComplete ? "complete" : "incomplete"}`],
      ["Restore replay", lifecycle.restoreReplayComplete ? "complete" : "incomplete"],
      ["Quarantine reconciliation", `${reconciliation.state} · ${reconciliation.reconciliationComplete ? "complete" : "incomplete"}`],
      ["Latest accepted upload", formatTime(overview.counts.contributions.latestAcceptedAt)],
      ...publicationRows,
      ["Daily rebuild queue", count(daily.pendingRebuilds, daily.pendingRebuildsBounded)],
      ["Latest daily evidence", text(daily.latestEvidenceDay)],
      ["Latest daily publication", formatTime(daily.latestReleasedAt)],
      ["Last maintenance", formatTime(lifecycle.maintenanceRunAt)],
      ["Last retention completion", formatTime(lifecycle.lastCompletedAt)],
      ["Failure code", text(lifecycle.failureCode)],
    ].map(([label, value]) => statusLine(label, value)),
  );
  const rows = overview.snapshots || [];
  $("#snapshot-rows").replaceChildren(...rows.map((snapshot) => tableRow([
    snapshot.snapshotId,
    `${snapshot.weekStart.slice(0, 10)} → ${snapshot.weekEnd.slice(0, 10)}`,
    snapshot.releaseState,
    formatTime(snapshot.releasedAt),
  ])));
  $("#snapshot-empty").textContent = historical
    ? "Typed analytics publishes dated model history instead of legacy weekly snapshots."
    : "No immutable snapshot has been sealed.";
  $("#snapshot-empty").hidden = rows.length !== 0;
}

export function auditPageWindow(rows, page, pageSize = AUDIT_PAGE_SIZE) {
  const pageCount = Math.max(1, Math.ceil(rows.length / pageSize));
  const safePage = Math.max(0, Math.min(pageCount - 1, page));
  const start = safePage * pageSize;
  return Object.freeze({
    page: safePage,
    pageCount,
    start,
    end: Math.min(rows.length, start + pageSize),
    rows: rows.slice(start, start + pageSize),
  });
}

function auditRowsSignature(rows) {
  return rows.map((row) => (
    `${row.createdAt}:${row.action}:${row.outcome}:${JSON.stringify(row.details)}`
  )).join("|");
}

export function nextAuditPaginationState(previous, rows) {
  const signature = auditRowsSignature(rows);
  return Object.freeze({
    signature,
    page: previous.signature !== null && previous.signature !== signature
      ? 0
      : previous.page,
  });
}

function renderAuditPage() {
  const window = auditPageWindow(state.auditRows, state.auditPage);
  state.auditPage = window.page;
  $("#audit-rows").replaceChildren(...window.rows.map(auditRow));
  $("#audit-empty").hidden = state.auditRows.length !== 0;
  const pagination = $("#audit-pagination");
  if (!pagination) return;
  pagination.hidden = state.auditRows.length <= AUDIT_PAGE_SIZE;
  $("#audit-previous").disabled = window.page === 0;
  $("#audit-next").disabled = window.page >= window.pageCount - 1;
  $("#audit-page-status").textContent = state.auditRows.length === 0
    ? "No recent actions"
    : `Showing ${window.start + 1}–${window.end} of ${
      state.auditRows.length === AUDIT_RESULT_LIMIT
        ? `the latest ${AUDIT_RESULT_LIMIT}`
        : state.auditRows.length
    } recent actions`;
}

function renderAudit(rows) {
  const next = nextAuditPaginationState({
    signature: state.auditSignature,
    page: state.auditPage,
  }, rows);
  state.auditPage = next.page;
  state.auditSignature = next.signature;
  state.auditRows = rows;
  renderAuditPage();
}

function storageRead(key, fallback) {
  try {
    const raw = globalThis.localStorage?.getItem(key);
    if (raw === null || raw === undefined) return fallback;
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function storageWrite(key, value) {
  try {
    globalThis.localStorage?.setItem(key, JSON.stringify(value));
  } catch {
    // Private mode or restrictive browser settings should never break the
    // owner dashboard. The preference simply remains session-local.
  }
}

function selectedAutoRefreshMinutes() {
  const saved = Number(storageRead(AUTO_REFRESH_STORAGE_KEY, DEFAULT_AUTO_REFRESH_MINUTES));
  return AUTO_REFRESH_OPTIONS.has(saved) ? saved : DEFAULT_AUTO_REFRESH_MINUTES;
}

function notificationDefaults() {
  return {
    enabled: false,
    repeatMinutes: 0,
    topics: [...NOTIFICATION_TOPIC_IDS],
    lastFingerprint: null,
    lastSentAt: null,
  };
}

export function projectNotificationPreferences(saved) {
  const repeatMinutes = Number(saved?.repeatMinutes);
  const topics = Array.isArray(saved?.topics)
    ? NOTIFICATION_TOPIC_IDS.filter((topic) => saved.topics.includes(topic))
    : [...NOTIFICATION_TOPIC_IDS];
  return {
    enabled: saved?.enabled === true,
    repeatMinutes: NOTIFICATION_REPEAT_OPTIONS.has(repeatMinutes)
      ? repeatMinutes
      : 0,
    topics,
    lastFingerprint: typeof saved?.lastFingerprint === "string"
      ? saved.lastFingerprint
      : null,
    lastSentAt: Number.isFinite(saved?.lastSentAt) ? saved.lastSentAt : null,
  };
}

export function resetNotificationRecurrence(preferences, changes = {}) {
  return {
    ...preferences,
    ...changes,
    lastFingerprint: null,
    lastSentAt: null,
  };
}

export function notificationPermissionStatus({
  supported,
  permission,
  enabled,
  topicCount,
  repeatMinutes,
}) {
  if (!supported) {
    return "Native notifications are unavailable in this browser. The on-page attention list still works.";
  }
  if (permission === "denied") {
    return "Blocked for this site. Allow notifications in your browser site settings, then return to this tab.";
  }
  if (enabled && topicCount === 0) return "On, but no alert topics are selected.";
  if (enabled && repeatMinutes === 0) {
    return `On for ${topicCount} selected topics · once per changed state.`;
  }
  if (enabled) return `Enabled: unresolved alerts repeat every ${repeatMinutes} minutes.`;
  return "Off.";
}

function readNotificationPreferences() {
  const current = storageRead(NOTIFICATION_STORAGE_KEY, null);
  const legacy = current === null
    ? storageRead(LEGACY_NOTIFICATION_STORAGE_KEY, notificationDefaults())
    : null;
  const saved = current ?? legacy;
  const projected = projectNotificationPreferences(saved);
  if (current === null) storageWrite(NOTIFICATION_STORAGE_KEY, projected);
  return projected;
}

function saveNotificationPreferences(preferences) {
  state.notificationPreferences = preferences;
  storageWrite(NOTIFICATION_STORAGE_KEY, preferences);
}

function notificationApi() {
  return typeof globalThis.Notification === "function"
    ? globalThis.Notification
    : null;
}

function setNotificationStatus(message) {
  const node = $("#notification-status");
  if (node) node.textContent = message;
}

function updateNotificationControls() {
  if (!isAdminPage) return;
  const preferences = state.notificationPreferences ?? readNotificationPreferences();
  state.notificationPreferences = preferences;
  const enabled = $("#browser-notifications");
  const repeat = $("#notification-repeat-minutes");
  const test = $("#notification-test");
  const api = notificationApi();
  for (const topic of document.querySelectorAll?.('input[name="notification-topic"]') ?? []) {
    topic.checked = preferences.topics.includes(topic.value);
  }
  if (!api) {
    enabled.checked = false;
    enabled.disabled = true;
    repeat.disabled = true;
    test.disabled = true;
    setNotificationStatus(notificationPermissionStatus({ supported: false }));
    return;
  }
  enabled.checked = preferences.enabled && api.permission === "granted";
  enabled.disabled = api.permission === "denied";
  repeat.value = String(preferences.repeatMinutes);
  const hasTopics = preferences.topics.length > 0;
  repeat.disabled = !enabled.checked || !hasTopics;
  test.disabled = !enabled.checked || !hasTopics;
  setNotificationStatus(notificationPermissionStatus({
    supported: true,
    permission: api.permission,
    enabled: enabled.checked,
    topicCount: preferences.topics.length,
    repeatMinutes: preferences.repeatMinutes,
  }));
}

function notificationFingerprint(items) {
  return items
    .filter((item) => item.level !== "ok")
    .map((item) => `${item.id}:${item.topic}:${item.level}:${item.title}:${item.detail}`)
    .sort()
    .join("|");
}

export function selectedNotificationAlerts(items, topics) {
  const selectedTopics = new Set(topics);
  return items.filter((item) => item.level !== "ok" && selectedTopics.has(item.topic));
}

export function notificationPreferencesAfterResolution(preferences, alerts) {
  if (alerts.length !== 0
      || (preferences.lastFingerprint === null && preferences.lastSentAt === null)) {
    return preferences;
  }
  return resetNotificationRecurrence(preferences);
}

function notifyAttention(items) {
  if (!isAdminPage) return;
  const allAlerts = items.filter((item) => item.level !== "ok");
  document.title = allAlerts.length > 0 ? `• ${ADMIN_TITLE}` : ADMIN_TITLE;
  // Initial independent reads are not incidents. Wait until each lane settles
  // before emitting desktop alerts or clearing prior notification recurrence.
  if (Object.values(state.sourceHealth).includes("loading")) return;
  const preferences = state.notificationPreferences ?? readNotificationPreferences();
  const alerts = selectedNotificationAlerts(allAlerts, preferences.topics);
  if (alerts.length === 0) {
    const resolved = notificationPreferencesAfterResolution(preferences, alerts);
    if (resolved !== preferences) saveNotificationPreferences(resolved);
    return;
  }
  if (!preferences.enabled) return;
  const api = notificationApi();
  if (!api || api.permission !== "granted") return;
  const fingerprint = notificationFingerprint(alerts);
  const now = Date.now();
  const repeatAfter = preferences.repeatMinutes * 60 * 1_000;
  const shouldRepeat = preferences.lastFingerprint === fingerprint
    && repeatAfter > 0
    && preferences.lastSentAt !== null
    && now - preferences.lastSentAt >= repeatAfter;
  if (preferences.lastFingerprint === fingerprint && !shouldRepeat) return;
  const titles = alerts.slice(0, 2).map((item) => item.title);
  try {
    new api(
      alerts.some((item) => item.level === "alert")
        ? "TiboTattle admin: action required"
        : "TiboTattle admin: attention needed",
      {
        body: titles.join(" · "),
        tag: "tibotattle-admin-attention",
        renotify: shouldRepeat,
      },
    );
    saveNotificationPreferences({
      ...preferences,
      lastFingerprint: fingerprint,
      lastSentAt: now,
    });
  } catch {
    setNotificationStatus("The browser could not show the configured alert.");
  }
}

function refreshStatusText() {
  if (!isAdminPage) return;
  const node = $("#auto-refresh-status");
  if (!node) return;
  const minutes = Number($("#auto-refresh-minutes").value);
  if (minutes === 0) {
    node.textContent = "Automatic refresh is off.";
    return;
  }
  if (navigator.onLine === false) {
    node.textContent = "Paused while offline.";
    return;
  }
  if (document.visibilityState === "hidden") {
    node.textContent = "Paused while this tab is hidden.";
    return;
  }
  if (state.loading) {
    node.textContent = "Refreshing…";
    return;
  }
  if (state.nextRefreshAt === null) {
    node.textContent = `Every ${minutes} minute${minutes === 1 ? "" : "s"}.`;
    return;
  }
  const seconds = Math.max(0, Math.ceil((state.nextRefreshAt - Date.now()) / 1_000));
  const minutesRemaining = Math.floor(seconds / 60);
  const secondsRemaining = seconds % 60;
  node.textContent = `Next refresh in ${minutesRemaining}:${String(secondsRemaining).padStart(2, "0")}.`;
}

function clearRefreshSchedule() {
  if (state.refreshTimer !== null) clearTimeout(state.refreshTimer);
  state.refreshTimer = null;
  state.nextRefreshAt = null;
}

function scheduleRefresh({ retry = false } = {}) {
  if (!isAdminPage) return;
  clearRefreshSchedule();
  const minutes = Number($("#auto-refresh-minutes").value);
  if (!AUTO_REFRESH_OPTIONS.has(minutes) || minutes === 0) {
    refreshStatusText();
    return;
  }
  if (navigator.onLine === false || document.visibilityState === "hidden") {
    refreshStatusText();
    return;
  }
  const interval = retry
    ? Math.min(state.retryDelayMilliseconds, minutes * 60 * 1_000)
    : minutes * 60 * 1_000;
  state.nextRefreshAt = Date.now() + interval;
  state.refreshTimer = setTimeout(() => {
    state.refreshTimer = null;
    state.nextRefreshAt = null;
    if (document.visibilityState === "hidden" || navigator.onLine === false) {
      refreshStatusText();
      return;
    }
    void load({ automatic: true });
  }, interval);
  refreshStatusText();
}

const ADMIN_ALLOWANCE_DAY_MILLISECONDS = 24 * 60 * 60 * 1_000;
const ADMIN_ALLOWANCE_CHART_WIDTH = 960;
const ADMIN_ALLOWANCE_CHART_HEIGHT = 300;
const ADMIN_ALLOWANCE_PLAN_STYLES = Object.freeze({
  pro: Object.freeze({ className: "allowance-series-0" }),
  prolite: Object.freeze({ className: "allowance-series-1" }),
  plus: Object.freeze({ className: "allowance-series-2" }),
  promax: Object.freeze({ className: "allowance-series-3" }),
});

// The public v1.5 normalization, spelled here rather than imported: this module
// ships in the Worker's admin bundle while community-data.js is a separately
// deployed public asset. A community-data.js that predates v1.5 then only
// omits the Pro 20x-with-Pro-Max own-week line; the module still links.
const ADMIN_ALLOWANCE_PRO20_PROMAX_NORMALIZATION = "pro_x1_prolite_x4_promax_x0_8_plus_x20";

// Each validated preview basis names its reference unit and the public
// normalization whose inverse gives a plan's own week. Exhaustive over the
// bases projectAdminAllowancePreview accepts.
const ADMIN_ALLOWANCE_REFERENCES = new Map([
  ["seven_day_codex_pro20x_equivalent_personal_plans_trailing_30d_preview",
    Object.freeze({ label: "Pro 20×", normalization: COMMUNITY_ALLOWANCE_NORMALIZATION })],
  ["seven_day_codex_pro10x_equivalent_personal_plans_trailing_30d_promax25_preview",
    Object.freeze({ label: "Pro 10×", normalization: COMMUNITY_ALLOWANCE_PRO10_NORMALIZATION })],
  ["seven_day_codex_pro20x_equivalent_personal_plans_trailing_30d_promax25_preview",
    Object.freeze({ label: "Pro 20×", normalization: ADMIN_ALLOWANCE_PRO20_PROMAX_NORMALIZATION })],
]);

function adminAllowanceReference(preview) {
  return ADMIN_ALLOWANCE_REFERENCES.get(preview.basis)?.label ?? "Pro 20×";
}

function adminAllowancePlanLabel(plan) {
  return plan.label.replace(/x$/u, "×");
}

function adminAllowanceTickStep(span, target = 4) {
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

function adminAllowanceSegments(points) {
  const segments = [];
  let segment = [];
  for (const point of points) {
    const prior = segment[segment.length - 1];
    if (prior && Math.round(
      (Date.parse(`${point.day}T00:00:00.000Z`)
        - Date.parse(`${prior.day}T00:00:00.000Z`))
        / ADMIN_ALLOWANCE_DAY_MILLISECONDS,
    ) > 1) {
      segments.push(segment);
      segment = [];
    }
    segment.push(point);
  }
  if (segment.length > 0) segments.push(segment);
  return segments;
}

/**
 * Pure geometry for the admin-only merge preview. Every line shares the same
 * UTC date and declared reference-equivalent dollar axes, so switching views changes the
 * evidence shown rather than the meaning of the scale.
 */
export function adminAllowanceChartModel(preview, {
  mode = "combined",
  planFilter = null,
  modelFilter = "all",
  modelFocus = null,
  rangeDays = 30,
  width = ADMIN_ALLOWANCE_CHART_WIDTH,
  height = ADMIN_ALLOWANCE_CHART_HEIGHT,
} = {}) {
  if (!preview || !Array.isArray(preview.days) || preview.days.length === 0
      || (mode !== "combined" && mode !== "plans" && mode !== "models")) {
    return null;
  }
  const anchor = preview.days.at(-1).day;
  const cutoffMs = rangeDays === null
    ? Number.NEGATIVE_INFINITY
    : Date.parse(`${anchor}T00:00:00.000Z`)
      - (rangeDays - 1) * ADMIN_ALLOWANCE_DAY_MILLISECONDS;
  const rangeDaysWithEvidence = preview.days.filter((day) => (
    Date.parse(`${day.day}T00:00:00.000Z`) >= cutoffMs
  ));
  if (rangeDaysWithEvidence.length === 0) return null;
  const planSeries = preview.plans.map((plan) => ({
    key: plan.planType,
    label: adminAllowancePlanLabel(plan),
    ...ADMIN_ALLOWANCE_PLAN_STYLES[plan.planType],
  }));
  const modelDayByDay = new Map(
    (preview.models?.days ?? []).map((day) => [day.day, day]),
  );
  const modelSeries = (preview.models?.modelConfig ?? []).map((model, index) => ({
    key: model.modelId,
    label: model.label,
    hasEvidence: rangeDaysWithEvidence.some(day => modelDayByDay.get(day.day)?.byModel?.[model.modelId]?.capacityUsd != null),
    ...allowanceModelPresentation(model.modelId, index),
  })).sort((left, right) => left.order - right.order);
  const activePlanFilter = mode === "plans"
    && planSeries.some((plan) => plan.key === planFilter)
    ? planFilter
    : null;
  const legendSeries = mode === "combined"
    ? [{ key: "combined", label: "Combined", className: "combined" }]
    : mode === "models"
      ? modelSeries.filter((model) => modelFilter === "all"
        || (modelFilter === "observed" ? model.hasEvidence : model.key === modelFilter))
      : planSeries;
  const activeModelFocus = mode === "models"
    && legendSeries.some((model) => model.key === modelFocus && model.hasEvidence)
    ? modelFocus : null;
  const activeSeriesKey = activePlanFilter ?? activeModelFocus;
  const series = activeSeriesKey === null ? legendSeries
    : legendSeries.filter((definition) => definition.key === activeSeriesKey);
  const summaryFor = (day, key) => {
    if (mode === "models") {
      const modelDay = modelDayByDay.get(day.day);
      const summary = modelDay?.byModel?.[key];
      if (!summary || summary.capacityUsd === null) return null;
      // Adapted to the plan-summary shape the point builder reads. The
      // composition basis has no q10-q90 band; the dot radius scales on the
      // day's identification-passing participant count.
      return {
        centralUsd: summary.capacityUsd,
        // Both counts are this model's own supporting accounts, so the dot
        // radius and its label describe the series they sit on, not the
        // day-global cohort.
        fitCount: summary.participantCount,
        participantCount: summary.participantCount,
        band80Usd: null,
      };
    }
    return key === "combined" ? day.combined : day.byPlanType[key];
  };
  // Trim empty edges in All, but not interior gaps. Focusing a legend never
  // moves the date axis; all series in the selected view share its bounds.
  let days = rangeDaysWithEvidence;
  if (rangeDays === null) {
    const hasEstimate = day => legendSeries.some(definition => summaryFor(day, definition.key)?.centralUsd != null);
    const first = days.findIndex(hasEstimate);
    if (first < 0) return null;
    days = days.slice(first, days.findLastIndex(hasEstimate) + 1);
  }
  let visibleValueCount = 0;
  const valueCandidates = [];
  for (const day of rangeDaysWithEvidence) {
    for (const definition of series) {
      const summary = summaryFor(day, definition.key);
      if (summary?.centralUsd !== null && summary?.centralUsd !== undefined) {
        visibleValueCount += 1;
      }
    }
    // Keep the numerical y-axis fixed while the operator switches between
    // Combined and By plan. Otherwise the same vertical movement could appear
    // larger merely because a different series changed the automatic scale.
    if (day.combined.centralUsd !== null) {
      valueCandidates.push(day.combined.centralUsd);
      if (day.combined.band80Usd !== null) {
        valueCandidates.push(day.combined.band80Usd.lowerUsd);
        valueCandidates.push(day.combined.band80Usd.upperUsd);
      }
    }
    for (const plan of preview.plans) {
      const summary = day.byPlanType[plan.planType];
      const central = summary?.centralUsd;
      if (central !== null && central !== undefined) valueCandidates.push(central);
      if (summary?.band80Usd !== null && summary?.band80Usd !== undefined) {
        valueCandidates.push(
          summary.band80Usd.lowerUsd,
          summary.band80Usd.upperUsd,
        );
      }
    }
    // Per-model capacities join the shared axis pool for the same reason the
    // plan values always do: the y-scale must not move when the operator
    // switches views.
    const modelDay = modelDayByDay.get(day.day);
    if (modelDay) {
      for (const definition of modelSeries) {
        const capacity = modelDay.byModel?.[definition.key]?.capacityUsd;
        if (capacity !== null && capacity !== undefined) {
          valueCandidates.push(capacity);
        }
      }
    }
  }
  if (visibleValueCount === 0 || valueCandidates.length === 0) return null;
  const margin = { top: 16, right: 24, bottom: 34, left: 64 };
  const plot = {
    top: margin.top,
    right: width - margin.right,
    bottom: height - margin.bottom,
    left: margin.left,
  };
  const startMs = Date.parse(`${days[0].day}T00:00:00.000Z`);
  const endMs = Date.parse(`${days.at(-1).day}T00:00:00.000Z`);
  const x = (day) => {
    const atMs = Date.parse(`${day}T00:00:00.000Z`);
    return startMs === endMs
      ? plot.left + (plot.right - plot.left) / 2
      : plot.left + ((atMs - startMs) / (endMs - startMs))
        * (plot.right - plot.left);
  };
  const step = adminAllowanceTickStep(Math.max(...valueCandidates));
  const axisTop = Math.max(step, Math.ceil(Math.max(...valueCandidates) / step) * step);
  const y = (value) => plot.bottom
    - (value / axisTop) * (plot.bottom - plot.top);
  const dollarTicks = [];
  for (let value = 0; value <= axisTop + step / 100; value += step) {
    dollarTicks.push({ value, y: y(value) });
  }
  const daySpacing = (plot.right - plot.left) / Math.max(1, (endMs - startMs) / ADMIN_ALLOWANCE_DAY_MILLISECONDS);
  const modeledSeries = series.map((definition) => {
    const points = days.flatMap((day) => {
      const summary = summaryFor(day, definition.key);
      if (!summary || summary.centralUsd === null) return [];
      return [{
        day: day.day,
        value: summary.centralUsd,
        fitCount: summary.fitCount,
        participantCount: summary.participantCount,
        radius: Math.min(5, Math.max(1.6, daySpacing * .3), 2.6 + Math.sqrt(summary.fitCount)),
        x: x(day.day),
        y: y(summary.centralUsd),
      }];
    });
    const segments = adminAllowanceSegments(points);
    return {
      ...definition,
      points,
      segments,
      markerPoints: daySpacing < 14
        ? segments.flatMap(segment => segment.length === 1 ? segment : [segment[0], segment.at(-1)]) : points,
      latest: points.at(-1) ?? null,
    };
  });
  const bandSeries = series.flatMap((definition) => {
    const points = days.flatMap((day) => {
      const band = summaryFor(day, definition.key)?.band80Usd;
      return band === null || band === undefined ? [] : [{
        day: day.day,
        x: x(day.day),
        upperY: y(band.upperUsd),
        lowerY: y(band.lowerUsd),
      }];
    });
    const segments = adminAllowanceSegments(points);
    return segments.length === 0 ? [] : [{ ...definition, segments }];
  });
  const maximumTicks = width < 480 ? 4 : 6;
  const dayTicks = Array.from({ length: maximumTicks }, (_, index) => {
    const atMs = startMs + Math.round(
      ((endMs - startMs) * index) / (maximumTicks - 1)
      / ADMIN_ALLOWANCE_DAY_MILLISECONDS,
    ) * ADMIN_ALLOWANCE_DAY_MILLISECONDS;
    const day = new Date(atMs).toISOString().slice(0, 10);
    return { day, x: x(day) };
  }).filter((tick, index, ticks) => index === 0 || tick.day !== ticks[index - 1].day);
  return {
    width,
    height,
    plot,
    dollarTicks,
    dayTicks,
    tickLabelStyle: endMs - startMs > 150 * ADMIN_ALLOWANCE_DAY_MILLISECONDS ? "month" : "day",
    mode,
    activePlanFilter,
    activeModelFocus,
    activeSeriesKey,
    legendSeries,
    series: modeledSeries,
    bandSeries,
    bandSegments: bandSeries.flatMap((band) => band.segments),
  };
}

export function toggleAdminAllowancePlanFilter(
  currentPlanType,
  selectedPlanType,
  plans,
) {
  if (!plans.some((plan) => plan.planType === selectedPlanType)) return null;
  return currentPlanType === selectedPlanType ? null : selectedPlanType;
}
function adminAllowanceSvg(tag, className = "", attributes = {}) {
  const element = document.createElementNS(SVG_NAMESPACE, tag);
  if (className) element.setAttribute("class", className);
  for (const [name, value] of Object.entries(attributes)) {
    element.setAttribute(name, String(value));
  }
  return element;
}

function latestAllowanceSummary(preview, key) {
  for (const day of [...preview.days].reverse()) {
    const summary = key === "combined" ? day.combined : day.byPlanType[key];
    if (summary.centralUsd !== null) return { day: day.day, summary };
  }
  return null;
}

function allowanceUsd(value) {
  return new Intl.NumberFormat(undefined, {
    style: "currency",
    currency: "USD",
    maximumFractionDigits: 0,
  }).format(value);
}

function allowanceCountLabel(value, singular) {
  return `${value} ${singular}${value === 1 ? "" : "s"}`;
}

function appendAdminAllowanceLegend(figure, model) {
  const legend = document.createElement("div");
  legend.className = "admin-allowance-legend";
  const interactive = model.mode !== "combined";
  if (interactive) {
    legend.classList.add("admin-allowance-legend-interactive");
    if (model.activeSeriesKey !== null) {
      legend.classList.add("admin-allowance-legend-filtered");
    }
    legend.setAttribute("role", "group");
    legend.setAttribute("aria-label", `Focus allowance chart by ${model.mode === "plans" ? "plan" : "model"}`);
  }
  for (const series of model.legendSeries) {
    const item = document.createElement(interactive ? "button" : "span");
    if (interactive) {
      const selected = model.activeSeriesKey === series.key;
      item.type = "button";
      item.className = "admin-allowance-legend-button";
      if (model.mode === "plans") item.dataset.allowancePlan = series.key;
      else item.dataset.allowanceModelFocus = series.key;
      item.setAttribute("aria-pressed", String(selected));
      item.setAttribute(
        "aria-label",
        selected ? `Show all ${model.mode}` : `Show only ${series.label}`,
      );
      item.title = selected
        ? `Show all ${model.mode}`
        : `Focus chart on ${series.label}`;
      if (series.hasEvidence === false) {
        item.disabled = true;
        item.title = "No qualifying fits in this range";
      }
    }
    const swatch = document.createElement("span");
    swatch.className = model.mode === "plans"
      ? `admin-allowance-plan-key ${series.className}`
      : `admin-allowance-swatch ${series.className}`;
    swatch.setAttribute("aria-hidden", "true");
    const label = document.createElement("span");
    label.textContent = series.label;
    item.append(swatch, label);
    legend.append(item);
  }
  if (model.mode === "combined" && model.bandSegments.length > 0) {
    const item = document.createElement("span");
    const swatch = document.createElement("span");
    swatch.className = "admin-allowance-swatch admin-allowance-swatch-band";
    swatch.setAttribute("aria-hidden", "true");
    const label = document.createElement("span");
    label.textContent = "Middle 80% of fitted windows";
    item.append(swatch, label);
    legend.append(item);
  }
  figure.append(legend);
  if (interactive) {
    const hint = document.createElement("p");
    hint.className = "allowance-legend-hint";
    hint.textContent = "Select a legend to focus; select it again to show all.";
    figure.append(hint);
  }
}

function appendAdminAllowanceChart(container, preview) {
  const availableWidth = container.getBoundingClientRect?.().width;
  // Size the coordinate system to the actual chart surface so phone layouts
  // retain readable axes instead of shrinking a desktop-wide SVG to a strip.
  const width = Number.isFinite(availableWidth) && availableWidth > 0
    ? Math.max(280, Math.min(ADMIN_ALLOWANCE_CHART_WIDTH, availableWidth - 30))
    : ADMIN_ALLOWANCE_CHART_WIDTH;
  state.allowanceChartWidth = availableWidth;
  const model = adminAllowanceChartModel(preview, {
    mode: state.allowanceMode,
    planFilter: state.allowancePlanFilter,
    modelFilter: state.allowanceModelFilter,
    modelFocus: state.allowanceModelFocus,
    rangeDays: state.allowanceRangeDays,
    width,
  });
  if (model === null) {
    const empty = document.createElement("p");
    empty.className = "admin-allowance-empty";
    empty.textContent = "No qualifying fits in this range.";
    container.append(empty);
    return;
  }
  const reference = adminAllowanceReference(preview);
  const figure = document.createElement("div");
  figure.className = "community-daily-chart community-allowance-chart";
  if (model.activeSeriesKey !== null) {
    figure.classList.add("community-allowance-chart-filtered");
  }
  appendAdminAllowanceLegend(figure, model);
  const svg = adminAllowanceSvg("svg", "", {
    viewBox: `0 0 ${model.width} ${model.height}`,
    role: "img",
    tabindex: 0,
    "aria-description": `Weekly API-equivalent USD on a ${reference} basis. Hover, tap or use arrow keys to inspect each day's estimate. Missing days stay gaps.`,
    "aria-label": state.allowanceMode === "combined"
      ? `Combined ${reference}-equivalent community allowance by day`
      : state.allowanceMode === "models"
        ? `${reference}-equivalent per-model allowance by day`
        : model.activePlanFilter === null
          ? `${reference}-equivalent community allowance by plan and day`
          : `${model.series[0].label} ${reference}-equivalent community allowance by day`,
  });
  for (const tick of model.dollarTicks) {
    svg.append(adminAllowanceSvg("line", "chart-grid", {
      x1: model.plot.left,
      x2: model.plot.right,
      y1: tick.y,
      y2: tick.y,
    }));
    const label = adminAllowanceSvg("text", "chart-axis-label", {
      x: model.plot.left - 8,
      y: tick.y + 3,
      "text-anchor": "end",
    });
    label.textContent = allowanceUsd(tick.value);
    svg.append(label);
  }
  const tickFormatter = new Intl.DateTimeFormat(undefined, model.tickLabelStyle === "month"
    ? { timeZone: "UTC", month: "short", year: "numeric" }
    : { timeZone: "UTC", month: "short", day: "numeric" });
  for (const tick of model.dayTicks) {
    const label = adminAllowanceSvg("text", "chart-axis-label", {
      x: tick.x,
      y: model.height - 10,
      "text-anchor": "middle",
    });
    label.textContent = tickFormatter.format(new Date(`${tick.day}T00:00:00.000Z`));
    svg.append(label);
  }
  for (const bandSeries of model.bandSeries) {
    for (const band of bandSeries.segments) {
      if (band.length >= 2) {
        const forward = band.map((point) => (
          `${point.x.toFixed(1)},${point.upperY.toFixed(1)}`
        ));
        const backward = [...band].reverse().map((point) => (
          `${point.x.toFixed(1)},${point.lowerY.toFixed(1)}`
        ));
        svg.append(adminAllowanceSvg(
          "path",
          `admin-allowance-band-area ${bandSeries.className}`,
          { d: `M${[...forward, ...backward].join(" L")} Z` },
        ));
      } else {
        svg.append(adminAllowanceSvg(
          "line",
          `admin-allowance-band-mark ${bandSeries.className}`,
          {
            x1: band[0].x,
            x2: band[0].x,
            y1: band[0].upperY,
            y2: band[0].lowerY,
          },
        ));
      }
    }
  }
  const inspection = document.createElement("p");
  inspection.className = "admin-allowance-inspection";
  inspection.setAttribute("aria-live", "polite");
  inspection.textContent = "Hover, tap or use arrow keys to inspect a day.";
  const inspectionPoints = [];
  for (const series of model.series) {
    for (const segment of series.segments) {
      if (segment.length >= 2) {
        svg.append(adminAllowanceSvg(
          "polyline",
          `admin-allowance-line ${series.className}`,
          { points: segment.map((point) => (
            `${point.x.toFixed(1)},${point.y.toFixed(1)}`
          )).join(" ") },
        ));
      }
    }
    const markers = new Set(series.markerPoints);
    for (const point of series.points) {
      const detail = `${series.label} · ${point.day} · ${allowanceUsd(point.value)}/${reference} week at API prices`
        + ` · ${allowanceCountLabel(point.participantCount, "account")}`
        + (model.mode === "models" ? "" : ` · ${allowanceCountLabel(point.fitCount, "fit")}`);
      const dot = adminAllowanceSvg(
        "circle",
        `admin-allowance-dot ${series.className}`,
        {
          cx: point.x,
          cy: point.y,
          r: point.radius,
          tabindex: -1,
          "data-permanent-marker": String(markers.has(point)),
          "aria-label": detail,
        },
      );
      const title = adminAllowanceSvg("title");
      title.textContent = detail;
      dot.append(title);
      const inspect = () => { inspection.textContent = detail; };
      dot.addEventListener("pointerenter", inspect);
      dot.addEventListener("click", inspect);
      dot.addEventListener("focus", inspect);
      inspectionPoints.push({ day: point.day, dot });
      svg.append(dot);
    }
  }
  // One tab stop for the chart, chronological arrow-key access to every point
  // (including markers hidden to keep dense lines legible).
  inspectionPoints.sort((left, right) => left.day.localeCompare(right.day));
  let inspectionIndex = -1;
  svg.addEventListener("keydown", event => {
    if (!["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End"].includes(event.key)) return;
    event.preventDefault();
    const focused = inspectionPoints.findIndex(point => point.dot === event.target);
    if (focused >= 0) inspectionIndex = focused;
    if (event.key === "Home") inspectionIndex = 0;
    else if (event.key === "End") inspectionIndex = inspectionPoints.length - 1;
    else inspectionIndex = Math.max(0, Math.min(inspectionPoints.length - 1,
      inspectionIndex + (["ArrowLeft", "ArrowUp"].includes(event.key) ? -1 : 1)));
    inspectionPoints[inspectionIndex]?.dot.focus();
  });
  figure.append(svg, inspection);
  container.append(figure);
  if (model.mode === "plans") {
    const method = document.createElement("p");
    method.className = "admin-allowance-meta";
    method.textContent = `Chart scaled to ${reference}: ${preview.plans.map(plan => `${adminAllowancePlanLabel(plan)} ×${plan.multiplier}`).join(", ")}.`
      + " Smaller card values show each plan’s own week at API prices."
      + " Shading: middle 80% of qualifying reset fits. Missing days stay gaps.";
    container.append(method);
  }
}

function appendCombinedAllowanceSummary(container, preview) {
  const latest = latestAllowanceSummary(preview, "combined");
  if (latest === null) return;
  const summary = document.createElement("div");
  summary.className = "admin-allowance-summary";
  const value = document.createElement("p");
  value.className = "admin-allowance-value";
  value.textContent = allowanceUsd(latest.summary.centralUsd);
  const unit = document.createElement("span");
  unit.className = "admin-allowance-unit";
  unit.textContent = `API-equivalent USD / ${adminAllowanceReference(preview)} week`;
  const meta = document.createElement("p");
  meta.className = "admin-allowance-meta";
  const evidence = document.createElement("span");
  const accounts = document.createElement("strong");
  accounts.textContent = String(latest.summary.participantCount);
  const fits = document.createElement("strong");
  fits.textContent = String(latest.summary.fitCount);
  evidence.append(
    accounts,
    document.createTextNode(` ${latest.summary.participantCount === 1 ? "account" : "accounts"} · `),
    fits,
    document.createTextNode(` ${latest.summary.fitCount === 1 ? "fit" : "fits"}`),
  );
  const date = document.createElement("span");
  date.textContent = latest.day;
  meta.append(evidence, date);
  if (latest.summary.band80Usd !== null) {
    const range = document.createElement("span");
    range.textContent = `${allowanceUsd(latest.summary.band80Usd.lowerUsd)}–${allowanceUsd(latest.summary.band80Usd.upperUsd)} range`;
    meta.append(range);
  }
  summary.append(value, unit, meta);
  container.append(summary);
}

function appendPlanAllowanceSummaries(container, preview) {
  appendAllowanceCardsCaption(container, preview);
  const list = document.createElement("div");
  list.className = "admin-allowance-plan-summaries allowance-summary-cards";
  for (const plan of preview.plans) {
    const latest = latestAllowanceSummary(preview, plan.planType);
    const style = ADMIN_ALLOWANCE_PLAN_STYLES[plan.planType];
    const item = document.createElement("div");
    item.className = `admin-allowance-plan-summary allowance-summary-card ${style.className}`;
    if (state.allowancePlanFilter === plan.planType) {
      item.classList.add("admin-allowance-plan-summary-selected");
    }
    const label = document.createElement("h3");
    label.textContent = adminAllowancePlanLabel(plan);
    const value = document.createElement("strong");
    value.className = "allowance-summary-value";
    value.textContent = latest === null ? "—" : allowanceUsd(latest.summary.centralUsd);
    const meta = document.createElement("p");
    meta.textContent = latest === null
      ? "No qualifying fits"
      : `${latest.day} · ${allowanceCountLabel(latest.summary.participantCount, "account")} · ${allowanceCountLabel(latest.summary.fitCount, "fit")}`;
    const range = document.createElement("p");
    range.className = "admin-allowance-plan-range";
    range.textContent = latest?.summary.band80Usd
      ? `Middle 80% ${allowanceUsd(latest.summary.band80Usd.lowerUsd)}–${allowanceUsd(latest.summary.band80Usd.upperUsd)}`
      : "Middle 80% unavailable";
    item.append(label, value);
    const planUsd = planWeeklyApiEquivalentUsd(latest?.summary.centralUsd, plan.planType,
      ADMIN_ALLOWANCE_REFERENCES.get(preview.basis)?.normalization ?? null);
    if (planUsd !== null) {
      const actual = document.createElement("p");
      actual.className = "allowance-plan-value";
      actual.textContent = `This plan: ${allowanceUsd(planUsd)}/week at API prices`;
      item.append(actual);
    }
    item.append(meta, range);
    list.append(item);
  }
  container.append(list);
}

function appendAllowanceCardsCaption(container, preview) {
  const caption = document.createElement("p");
  caption.className = "allowance-summary-caption";
  caption.textContent = `API-equivalent USD / ${adminAllowanceReference(preview)} week`;
  container.append(caption);
}

function appendAllowanceCoverage(container, coverage) {
  const panel = document.createElement("div");
  panel.className = "admin-allowance-coverage";
  if (coverage === null) {
    panel.textContent = "Coverage summary is not available in this cached preview.";
    container.append(panel);
    return;
  }
  const funnel = document.createElement("p");
  funnel.className = "admin-allowance-coverage-funnel";
  funnel.textContent = `${count(coverage.uploadingParticipantCount)} uploading · ${count(coverage.cachedParticipantCount)} cached · ${count(coverage.recentFittedParticipantCount)} recent fitted · ${count(coverage.mergeEligibleParticipantCount)} merged`;
  const reasons = [
    [coverage.noQualifyingFitParticipantCount, "no qualifying fit yet"],
    [coverage.noRecentFitParticipantCount, "no recent fit"],
    [coverage.unsupportedPlanParticipantCount, "unknown or unsupported plan"],
  ].filter(([value]) => value > 0);
  const detail = document.createElement("p");
  detail.className = "admin-allowance-coverage-gaps";
  detail.textContent = reasons.length > 0
    ? reasons.map(([value, label]) => `${count(value)} ${label}`).join(" · ")
    : "Every uploading account contributes to the merged estimate.";
  panel.append(funnel, detail);
  container.append(panel);
}
function renderAdminAllowanceControls() {
  const modeControls = $("#admin-community-mode-controls");
  for (const button of modeControls?.querySelectorAll("button[data-allowance-mode]") ?? []) {
    const selected = button.dataset.allowanceMode === state.allowanceMode;
    button.classList.toggle("active", selected);
    button.setAttribute("aria-pressed", String(selected));
  }
  const rangeControls = $("#admin-community-range-controls");
  for (const button of rangeControls?.querySelectorAll("button[data-range-days]") ?? []) {
    const selected = button.dataset.rangeDays === "all"
      ? state.allowanceRangeDays === null
      : Number(button.dataset.rangeDays) === state.allowanceRangeDays;
    button.classList.toggle("active", selected);
    button.setAttribute("aria-pressed", String(selected));
  }
}

function appendModelAllowanceSummaries(container, preview) {
  const models = preview.models;
  const modelConfig = models.modelConfig.map((model, index) => ({
    ...model, ...allowanceModelPresentation(model.modelId, index),
  })).sort((left, right) => left.order - right.order);
  const filterLabel = document.createElement("label");
  filterLabel.className = "admin-allowance-model-filter";
  filterLabel.textContent = "Model view ";
  const filter = document.createElement("select");
  filter.setAttribute("aria-label", "Model view");
  for (const [value, text] of [
    ["observed", "Models with identified fits"],
    ["all", "All reviewed models"],
    ...modelConfig.map((model) => [model.modelId, model.label]),
  ]) {
    const option = document.createElement("option");
    option.value = value;
    option.textContent = text;
    filter.append(option);
  }
  filter.value = state.allowanceModelFilter;
  filter.addEventListener("change", () => {
    state.allowanceModelFilter = filter.value;
    state.allowanceModelFocus = null;
    renderAdminCommunityAllowance(preview);
    $(".admin-allowance-model-filter select")?.focus();
  });
  filterLabel.append(filter);
  container.append(filterLabel);
  const latest = models.days.at(-1) ?? null;
  if (latest === null) {
    const empty = document.createElement("p");
    empty.className = "admin-allowance-empty";
    empty.textContent = "No identification-passing per-model fits are available yet."
      + " Qualified historical points fill in as background calculations complete.";
    container.append(empty);
  }
  appendAllowanceCardsCaption(container, preview);
  const grid = document.createElement("div");
  grid.className = "admin-allowance-plan-summaries allowance-summary-cards";
  for (const model of modelConfig) {
    const summary = latest?.byModel[model.modelId];
    if (state.allowanceModelFilter === "observed"
        ? summary?.capacityUsd == null
        : state.allowanceModelFilter !== "all"
          && state.allowanceModelFilter !== model.modelId) continue;
    const tile = document.createElement("div");
    tile.className = `admin-allowance-plan-summary allowance-summary-card ${model.className}`;
    const heading = document.createElement("div");
    heading.className = "allowance-summary-heading";
    const label = document.createElement("h3");
    label.textContent = model.label;
    heading.append(label);
    const icon = modelThemeIcon(document, model.theme);
    if (icon) heading.append(icon);
    const value = document.createElement("strong");
    value.className = "allowance-summary-value";
    value.textContent = summary?.capacityUsd == null
      ? "—"
      : allowanceUsd(summary.capacityUsd);
    const meta = document.createElement("p");
    meta.className = "allowance-headline-caveat";
    meta.textContent = model.allowanceTrack === "spark"
      ? "Separate Spark allowance; no comparable API value"
      : summary?.participantCount == null
        ? "Not covered by this retained day’s model roster"
        : summary.capacityUsd === null
          ? "No identification-passing fit carries this model"
      : `${latest.day} · ${allowanceCountLabel(summary.participantCount, "account")}`;
    if (model.pricingStatus === "assumed_alias") {
      meta.textContent += " · Price alias assumption; identity kept separate";
    }
    tile.append(heading, value, meta);
    grid.append(tile);
  }
  container.append(grid);
  const note = document.createElement("p");
  note.className = "admin-allowance-meta admin-allowance-models-note";
  note.textContent = "Per-model capacities come from the shared NNLS"
    + " composition kernel and display only when its identification gate"
    + " (split-half stability, adjusted-R2 improvement) passes"
    + (latest === null ? "." : ` — ${latest.fittedParticipantCount} of ${latest.v1ParticipantCount}`
      + ` contributing accounts pass on ${latest.day}.`)
    + " Catalog visibility does not imply Codex availability or an allowance estimate.";
  container.append(note);
  const historyNote = document.createElement("p");
  historyNote.className = "admin-allowance-meta admin-allowance-history-note";
  historyNote.textContent = "Missing historical days are reconstructed from retained evidence,"
    + " using the same 100-day lookback and only observations through each UTC day."
    + " These are retrospective estimates, not a record of what was displayed then."
    + " Unstable or unsupported periods remain gaps; later model usage is not carried backward.";
  container.append(historyNote);
}

function renderAdminCommunityAllowance(preview) {
  if (!isAdminPage) return;
  const container = $("#admin-community-allowance-result");
  const badge = $("#admin-community-status");
  if (!container || !badge) return;
  container.replaceChildren();
  const heading = $("#admin-community-basis-heading");
  if (heading) heading.textContent = preview === null
    ? "Allowance estimates" : `${adminAllowanceReference(preview)}-equivalent allowance`;
  if (preview === null) {
    badge.className = "admin-source-badge admin-source-partial";
    badge.textContent = "Preview unavailable";
    const empty = document.createElement("p");
    empty.className = "admin-allowance-empty";
    empty.textContent = "The allowance preview could not be loaded.";
    container.append(empty);
    renderAdminAllowanceControls();
    renderSourceHealth();
    return;
  }
  badge.className = "admin-source-badge admin-source-available";
  badge.textContent = "Admin preview available";
  if (!preview.plans.some((plan) => plan.planType === state.allowancePlanFilter)) {
    state.allowancePlanFilter = null;
  }
  if (state.allowanceMode === "combined") {
    appendCombinedAllowanceSummary(container, preview);
  } else if (state.allowanceMode === "models") {
    appendModelAllowanceSummaries(container, preview);
  } else {
    appendPlanAllowanceSummaries(container, preview);
  }
  appendAllowanceCoverage(container, preview.coverage);
  appendAdminAllowanceChart(container, preview);
  renderAdminAllowanceControls();
  renderSourceHealth();
}

async function loadAdminCommunityAllowance() {
  if (!isAdminPage) return;
  return adminReadLanes.allowance.run();
}

function renderReconstructionProgress(progress, { stale = false } = {}) {
  if (!isAdminPage) return;
  const panel = $("#admin-reconstruction-progress");
  const badge = $("#admin-reconstruction-status");
  const details = $("#admin-reconstruction-details");
  if (!panel || !badge || !details) return;
  panel.className = `admin-reconstruction${stale ? " admin-reconstruction-stale" : ""}`;
  const heading = $("#admin-reconstruction-title");
  if (heading) heading.textContent = "Graph reconstruction";
  details.replaceChildren();
  const paragraph = (parent, text, className = "") => {
    const node = document.createElement("p");
    node.className = className;
    node.textContent = text;
    parent.append(node);
    return node;
  };
  const modeLabel = {
    resumable: "Resumable calculation",
    synchronous: "Synchronous calculation",
    paused: "Paused",
    unknown: "Mode unknown",
  }[progress?.mode];
  const available = progress?.status === "available";
  badge.className = `admin-source-badge admin-source-${!available || stale || progress.mode === "paused" ? "partial" : "available"}`;
  badge.textContent = stale && available
    ? "Stale · last known progress"
    : !available
      ? `${progress?.mode === "paused" ? "Paused · " : ""}Progress unavailable`
      : modeLabel;
  if (!available) {
    paragraph(details, "Reconstruction progress is unavailable. Missing progress does not mean there is no work remaining.");
  } else {
    const { lookup, calculations, maintenance, publication } = progress;
    const explanation = paragraph(details,
      "Daily publication waits for account calculations. Acquired checkpoints are saved calculation inputs, not ready allowance estimates.");
    explanation.id = "admin-reconstruction-explanation";
    const grid = document.createElement("dl");
    grid.className = "admin-reconstruction-grid";
    const metric = (label, value) => {
      const group = document.createElement("div");
      const term = document.createElement("dt");
      term.textContent = label;
      const description = document.createElement("dd");
      description.textContent = value;
      group.append(term, description);
      grid.append(group);
      return group;
    };
    const lookupGroup = metric("Record lookup", lookup.complete ? "Complete" : "In progress");
    if (!lookup.complete) paragraph(lookupGroup,
      `Lookup position: ${formatNumber(lookup.lastRecordId)} / ${formatNumber(lookup.throughRecordId)}. Positions may have gaps; not a processed-record count.`);
    const accountCount = `${formatNumber(calculations.completedAccounts)} of ${formatNumber(calculations.trackedAccounts)} ${calculations.bounded ? "shown " : ""}tracked accounts`;
    const accountGroup = metric("Account checkpoint acquisition",
      accountCount);
    if (calculations.trackedAccounts > 0) {
      const meter = document.createElement("progress");
      meter.setAttribute("max", calculations.trackedAccounts);
      meter.setAttribute("value", calculations.completedAccounts);
      meter.setAttribute("aria-label", "Account checkpoint acquisition");
      meter.setAttribute("aria-valuetext", `${accountCount} have acquired checkpoints`);
      meter.setAttribute("aria-describedby", "admin-reconstruction-explanation");
      meter.textContent = accountCount;
      accountGroup.append(meter);
    }
    paragraph(accountGroup, `Preparing ${formatNumber(calculations.preparingAccounts)} · scanning ${formatNumber(calculations.scanningAccounts)} · finalizing ${formatNumber(calculations.finalizingAccounts)} · source, window or method changed ${formatNumber(calculations.sourceChangedAccounts)}`);
    paragraph(accountGroup, `${formatNumber(calculations.checkpointsWritten)} checkpoint steps saved in current runs`);
    paragraph(accountGroup, `Latest cached result: ${calculations.newestResultAt === null ? "not recorded" : `${formatTime(calculations.newestResultAt)} (may be outdated)`}`);
    if (calculations.bounded) paragraph(accountGroup, `At least ${formatNumber(calculations.trackedAccounts)} tracked accounts; the meter covers only those shown, not overall completion.`);
    const publicationGroup = metric("Daily publication", {
      updating: "Updating",
      ready: "Ready",
      unknown: "State unknown",
    }[publication.state]);
    paragraph(publicationGroup, `${publication.pendingDaysBounded ? "At least " : ""}${formatNumber(publication.pendingDays)} pending days across all history`);
    paragraph(publicationGroup, `Last 366 days: ${formatNumber(publication.publishedDays)} published · ${formatNumber(publication.pricedDays)} with price data (may be partial)`);
    details.append(grid);
    paragraph(details, `${modeLabel} · maintenance ${maintenance.running ? "lock held" : "idle"} · last run ${maintenance.lastRunAt === null ? "not recorded" : formatTime(maintenance.lastRunAt)} · latest publication ${publication.latestPublishedAt === null ? "not recorded" : formatTime(publication.latestPublishedAt)}`);
  }
  paragraph(details,
    `${stale ? "Refresh failed; showing the last available observation. " : ""}${progress ? `Observed ${formatTime(progress.observedAt)}. ` : ""}Updates with the dashboard refresh; no time estimate is available.`,
    "admin-reconstruction-freshness");
}

// Closed refusal codes carry no owner identity and no raw error. An unmapped
// code renders verbatim so a newly coded upstream reason stays visible as
// itself rather than vanishing from the refusal totals.
const GRAPH_REFUSAL_LABELS = Object.freeze({
  multi_plan_window_unsupported: "window spans more than one plan",
  supported_quota_track_unavailable: "no supported quota track",
  downsampled_quota_limit_exceeded: "too many quota observations",
  windowed_usage_limit_exceeded: "too many usage events",
  plan_attribution_limit_exceeded: "plan attribution limit",
  multi_provider_window_unsupported: "window spans more than one provider",
  multi_account_window_unsupported: "window spans more than one account",
  multi_era_window_unsupported: "window spans more than one era",
  continuity_track_limit_exceeded: "continuity track limit",
  usage_cost_limit_exceeded: "usage cost limit",
  other: "other reason",
});
const GRAPH_DAY_STATE_LABELS = Object.freeze({
  published: "Published",
  complete: "Complete, awaiting publication",
  partial: "Some results",
  none: "No results yet",
});

function graphDayState(day) {
  if (day.published) return "published";
  if (day.missing === 0) return "complete";
  return day.ready + day.refused + day.unsupported > 0 ? "partial" : "none";
}

/** A day's publication clock is stated in UTC, the basis the rebuild records,
 * rather than re-expressed in the reader's zone where it would imply a
 * precision the stored stamp does not carry. */
function graphUtcClock(value) {
  const epoch = value === null ? Number.NaN : Date.parse(value);
  return Number.isFinite(epoch)
    ? `${new Date(epoch).toISOString().slice(11, 16)} UTC`
    : "time not recorded";
}

function graphDayTitle(day) {
  const state = graphDayState(day);
  const outcome = {
    published: `published ${graphUtcClock(day.publishedAt)}`,
    complete: "complete, awaiting publication",
    partial: "in progress",
    none: "no results yet",
  }[state];
  return `${day.day} · ${formatNumber(day.ready)} ready · ${formatNumber(day.refused)} refused`
    + ` · ${formatNumber(day.unsupported)} unsupported · ${formatNumber(day.missing)} missing · ${outcome}`;
}

function graphCheckpointSize(bytes) {
  if (bytes < 1024) return `${formatNumber(bytes)} bytes`;
  if (bytes < 1_048_576) return `${formatNumber(Math.round(bytes / 1024))} KiB`;
  return `${formatNumber(Math.round(bytes / 1_048_576))} MiB`;
}

/** Lease remaining is measured against the read instant, not the page clock, so
 * a stale panel keeps stating what was true when the payload was observed
 * rather than counting a lease down against time it never saw. */
function graphLeaseText(expiresAt, observedAt) {
  const epoch = expiresAt === null ? Number.NaN : Date.parse(expiresAt);
  const observed = Date.parse(observedAt);
  if (!Number.isFinite(epoch) || !Number.isFinite(observed)) return "no lease recorded";
  const remaining = epoch - observed;
  return remaining <= 0
    ? "lease expired at last read"
    : `lease ${formatNumber(Math.ceil(remaining / 60_000))} min at last read`;
}

function renderGraphRebuild(progress, panel, badge, details) {
  const { graph, work } = progress;
  const { window, owners, currentFits, days, refusals, throughput, retirement } = graph;
  const { selections, checkpoints } = graph.work;
  panel.className = "admin-reconstruction admin-reconstruction-graph";
  const heading = $("#admin-reconstruction-title");
  if (heading) heading.textContent = "Graph rebuild";
  badge.className = `admin-source-badge admin-source-${graph.work.state === "idle" ? "available" : "partial"}`;
  badge.textContent = {
    building: "Rebuilding", queued: "Waiting for a pass", idle: "Up to date",
  }[graph.work.state];
  const paragraph = (text, className) => {
    const node = document.createElement("p");
    node.textContent = text;
    if (className) node.className = className;
    return node;
  };
  const publishedDays = days.filter(day => day.published).length;
  const completeDays = days.filter(day => !day.published && day.missing === 0).length;
  const subtitle = paragraph(
    `${formatNumber(publishedDays)} of ${formatNumber(window.days)} days published`
    + ` · ${formatNumber(completeDays)} complete, awaiting publication`,
    "admin-graph-subtitle",
  );
  const strip = document.createElement("div");
  strip.className = "admin-graph-strip";
  strip.setAttribute("role", "img");
  const readout = document.createElement("ul");
  readout.className = "admin-graph-readout sr-only";
  const stateCounts = { published: 0, complete: 0, partial: 0, none: 0 };
  // Oldest on the left, newest on the right; the contract orders days newest
  // first, so the strip reverses the projected list rather than the source.
  for (const day of [...days].reverse()) {
    const dayState = graphDayState(day);
    stateCounts[dayState] += 1;
    const title = graphDayTitle(day);
    const cell = document.createElement("span");
    cell.className = `admin-graph-day admin-graph-day-${dayState}`;
    cell.setAttribute("title", title);
    cell.setAttribute("aria-hidden", "true");
    strip.append(cell);
    const item = document.createElement("li");
    item.textContent = title;
    readout.append(item);
  }
  strip.setAttribute("aria-label",
    `${formatNumber(window.days)} days from ${window.from} to ${window.to}:`
    + ` ${formatNumber(stateCounts.published)} published,`
    + ` ${formatNumber(stateCounts.complete)} complete awaiting publication,`
    + ` ${formatNumber(stateCounts.partial)} with some results,`
    + ` ${formatNumber(stateCounts.none)} with no results yet`);
  const legend = document.createElement("ul");
  legend.className = "admin-graph-legend";
  for (const [dayState, label] of Object.entries(GRAPH_DAY_STATE_LABELS)) {
    const item = document.createElement("li");
    const key = document.createElement("span");
    key.className = `admin-graph-key admin-graph-day-${dayState}`;
    key.setAttribute("aria-hidden", "true");
    const text = document.createElement("span");
    text.textContent = `${label} · ${formatNumber(stateCounts[dayState])}`;
    item.append(key, text);
    legend.append(item);
  }
  const grid = document.createElement("dl");
  grid.className = "admin-reconstruction-grid admin-graph-grid";
  const metric = (label, text) => {
    const group = document.createElement("div");
    const term = document.createElement("dt");
    term.textContent = label;
    const description = document.createElement("dd");
    description.textContent = text;
    group.append(term, description);
    grid.append(group);
    return group;
  };
  const fitsGroup = metric("Today's fits",
    `${formatNumber(currentFits.ready)} ready · ${formatNumber(currentFits.noFit)} without a usable fit`
    + ` · ${formatNumber(currentFits.missing)} missing of ${formatNumber(owners.active)} owners`);
  fitsGroup.append(paragraph(`Current fits for ${currentFits.day}.`));
  if (currentFits.missing > 0) {
    fitsGroup.append(paragraph("A graph preview needs a result for every owner"));
  }
  const ownersGroup = metric("Owners", `${formatNumber(owners.active)} active`);
  if (refusals.length === 0) {
    ownersGroup.append(paragraph("No refusals recorded."));
  } else {
    const list = document.createElement("ul");
    list.className = "admin-graph-refusals";
    for (const refusal of refusals) {
      const item = document.createElement("li");
      item.textContent = "Model graph"
        + ` · ${GRAPH_REFUSAL_LABELS[refusal.reason] ?? refusal.reason}`
        + ` · ${formatNumber(refusal.owners)} ${refusal.owners === 1 ? "owner" : "owners"}`;
      item.setAttribute("title", refusal.reason);
      list.append(item);
    }
    ownersGroup.append(list);
  }
  const activity = graph.work.activeMetric === null
    ? "Nothing claimed"
    : graph.work.activeMetric === "fits"
      ? "current fits"
      : graph.work.activeDay === null
        ? "model day not recorded"
        : `model day ${graph.work.activeDay}`;
  const activeGroup = metric("In progress", activity);
  activeGroup.append(paragraph(`${graphLeaseText(graph.work.leaseExpiresAt, progress.generatedAt)}`
    + ` · ${formatNumber(selections.pending)} selections pending`
    + ` · ${formatNumber(selections.claimed)} claimed`));
  activeGroup.append(paragraph(checkpoints === null
    ? "checkpoints not counted"
    : `${formatNumber(checkpoints.stages)} stages`
      + ` · ${formatNumber(checkpoints.parts)} parts · ${graphCheckpointSize(checkpoints.bytes)}`));
  if (checkpoints !== null && checkpoints.phases.length > 0) {
    activeGroup.append(paragraph(`Checkpoint phases: ${checkpoints.phases
      .map(phase => `${phase.phase} ${formatNumber(phase.stages)} stages, ${formatNumber(phase.parts)} parts`)
      .join(" · ")}`));
  }
  const throughputGroup = metric("Throughput",
    `${throughput.resultsLastHour === null
      ? "results in the last hour not counted"
      : `${formatNumber(throughput.resultsLastHour)} results in the last hour`}`
    + ` · ${throughput.resultsLast6Hours === null
      ? "6-hour total not counted"
      : `${formatNumber(throughput.resultsLast6Hours)} in 6 h`}`);
  throughputGroup.append(paragraph(`${formatNumber(throughput.remainingResults)} results remaining`));
  throughputGroup.append(paragraph(throughput.estimatedHoursRemaining === null
    ? "No recent-rate comparison yet."
    : `At the last 6-hour rate, about ${formatNumber(throughput.estimatedHoursRemaining, { maximumFractionDigits: 1 })} h for the remaining result slots. This is not a completion forecast; staged work may finish unevenly.`));
  const freshness = paragraph(`${state.reconstructionProgressFailed ? "Progress refresh unavailable. " : ""}Observed ${formatTime(progress.generatedAt)}${work.updatedAt === null ? "" : ` · work updated ${formatTime(work.updatedAt)}`}. Window ${window.from} to ${window.to}.`, "admin-reconstruction-freshness");
  details.replaceChildren(subtitle, strip, readout, legend, grid,
    ...(retirement.staleResults === null
      ? [paragraph("retirement backlog not counted", "admin-graph-retirement")]
      : retirement.staleResults > 0
        ? [paragraph(`${formatNumber(retirement.staleResults)} retained intermediate results from an earlier calculation, not a published graph`,
          "admin-graph-retirement")]
        : []),
    freshness);
}

// Two progress reads closer together than this say too little to show as movement.
const PIPELINE_OBSERVATION_MIN_MILLISECONDS = 20_000;
const PIPELINE_DAY = new Intl.DateTimeFormat(undefined, { timeZone: "UTC", month: "short", day: "numeric" });

function pipelineDay(day) {
  return PIPELINE_DAY.format(new Date(`${day}T00:00:00.000Z`));
}

function pipelineAge(instant, nowMs) {
  const minutes = Math.max(0, Math.round((nowMs - Date.parse(instant)) / 60_000));
  if (minutes < 1) return "just now";
  if (minutes < 90) return `${formatNumber(minutes)} min ago`;
  const hours = Math.round(minutes / 60);
  return hours < 48 ? `${formatNumber(hours)} h ago` : `${formatNumber(Math.round(hours / 24))} days ago`;
}

function pipelineCard(label, value, lines, tone, explanation = INFO_HINTS[label]) {
  const card = document.createElement("div");
  card.className = `admin-card admin-metric admin-pipeline-stage admin-pipeline-${tone}`;
  const number = document.createElement("strong");
  number.textContent = value;
  card.append(labelWithInfo(label, explanation), number, ...lines.filter(Boolean).map((line) => {
    const caption = document.createElement("small");
    caption.textContent = line;
    return caption;
  }));
  return card;
}

/** Four stages from one progress read. Movement is only what this page saw
 * between two reads of the same service, measured on the service's clock. */
function renderPipeline(progress, { stale = false } = {}) {
  if (!isAdminPage) return;
  const stages = $("#pipeline-stages");
  const badge = $("#pipeline-badge");
  if (!stages || !badge) return;
  const description = $("#pipeline-description");
  if (description) {
    description.dataset.incrementalCopy ??= description.textContent;
    description.textContent = [4, 5].includes(progress?.schemaVersion)
      ? "Accepted changes are recorded in the ingestion journal. One full analytics refresh consumes the journal cursor and rebuilds daily publication and the graph. The cards show recorded source counts and journaled rebuilds. Current execution and incremental progress are unavailable."
      : description.dataset.incrementalCopy;
  }
  if ([4, 5].includes(progress?.schemaVersion)) {
    renderFullRefreshPipeline(progress, stages, badge, stale);
    return;
  }
  const pipeline = progress?.schemaVersion === 3 ? progress.pipeline : undefined;
  if (!pipeline) {
    stages.replaceChildren();
    state.pipelineObservation = null;
    badge.textContent = progress && pipeline === null ? "Unavailable · the pipeline read failed"
      : progress ? "Not reported by this service" : "Unavailable";
    return;
  }
  const { ingestion, delivery, daily } = pipeline;
  const nowMs = Date.parse(progress.generatedAt);
  const current = delivery.current;
  const currentKey = current ? `${current.fromDay}/${current.throughDay}` : null;
  const previous = state.pipelineObservation;
  let movement = null;
  if (!stale && previous && nowMs - previous.atMs >= PIPELINE_OBSERVATION_MIN_MILLISECONDS
      && delivery.appliedSequence >= previous.appliedSequence) {
    const changes = delivery.appliedSequence - previous.appliedSequence;
    const days = current && previous.currentKey === currentKey ? current.daysDone - previous.daysDone : null;
    movement = `Since the read ${pipelineAge(new Date(previous.atMs).toISOString(), nowMs)}: +${countWith(changes, "change")}`
      + (days !== null && days >= 0 ? `, +${countWith(days, "day")} folded` : "") + ".";
  }
  const waiting = daily.queuedDays > 0 && delivery.pendingChanges > 0 && daily.releasedLastHour === 0;
  const cards = [
    pipelineCard("Ingestion journal", formatNumber(ingestion.journalHead), [
      "changes recorded",
      ingestion.latestRecordedAt
        ? `Latest ${formatReportingTime(ingestion.latestRecordedAt)} (${pipelineAge(ingestion.latestRecordedAt, nowMs)})`
        : "No change recorded yet",
    ], "clear"),
    pipelineCard("Delivery into analytics",
      delivery.pendingChanges === 0 ? "Caught up" : formatNumber(delivery.pendingChanges), [
        delivery.pendingChanges === 0 ? `Applied through change ${formatNumber(delivery.appliedSequence)}`
          : `${delivery.pendingChanges === 1 ? "change" : "changes"} behind · `
            + `${countWith(delivery.pendingActivations, "device activation")}`,
        current ? `Current device: ${formatNumber(current.daysDone)} of ${countWith(current.daysTotal, "day")} folded`
          + ` (${pipelineDay(current.fromDay)} – ${pipelineDay(current.throughDay)})` : null,
        movement,
      ], delivery.pendingChanges === 0 ? "clear" : "busy"),
    pipelineCard("Daily publication",
      daily.queuedDays === 0 ? "Up to date" : formatNumber(daily.queuedDays), [
        daily.queuedDays > 0 ? `${daily.queuedDays === 1 ? "day" : "days"} queued · `
          + `${pipelineDay(daily.oldestQueuedDay)} – ${pipelineDay(daily.newestQueuedDay)}` : null,
        daily.lastReleasedAt
          ? `Last published ${formatReportingTime(daily.lastReleasedAt)} (${pipelineAge(daily.lastReleasedAt, nowMs)})`
            + ` · ${formatNumber(daily.releasedLastHour)} in the last hour`
          : "Nothing published yet",
        waiting ? "Waiting for delivery: each day waits until every public owner's latest change is delivered." : null,
      ], waiting ? "waiting" : daily.queuedDays === 0 ? "clear" : "busy"),
  ];
  const throughput = progress.graph?.throughput;
  if (throughput) {
    const count = (value) => value === null ? "not counted" : formatNumber(value);
    cards.push(pipelineCard("Allowance graph",
      throughput.remainingResults === 0 ? "Up to date" : formatNumber(throughput.remainingResults), [
        `${throughput.remainingResults === 1 ? "result" : "results"} remaining · `
          + `${count(throughput.resultsLastHour)} in the last hour · ${count(throughput.resultsLast6Hours)} in 6 h`,
        "Full breakdown under Allowance diagnostics",
      ], throughput.remainingResults === 0 ? "clear" : "busy"));
  }
  stages.replaceChildren(...cards);
  badge.textContent = stale ? "Stale · the latest refresh failed"
    : delivery.pendingChanges > 0 ? `Delivering · ${countWith(delivery.pendingChanges, "change")} behind`
      : daily.queuedDays > 0 ? `Publishing · ${countWith(daily.queuedDays, "day")} queued` : "Caught up";
  if (!stale) {
    state.pipelineObservation = { atMs: nowMs, appliedSequence: delivery.appliedSequence, currentKey,
      daysDone: current ? current.daysDone : 0 };
  }
}

function renderFullRefreshPipeline(progress, stages, badge, stale) {
  const { ingestion, delivery, daily } = progress.pipeline;
  // Daily releases are stamped with the run's snapshot. A later refresh
  // can finish without publishing a day, so show the two clocks separately.
  const run = progress.work.lastRun;
  const number = value => value === null ? "Unavailable" : formatNumber(value);
  state.pipelineObservation = null;
  stages.replaceChildren(
    pipelineCard("Ingestion journal", ingestion.journalHead === null ? "Not recorded" : number(ingestion.journalHead), [
      "Latest recorded change sequence",
      ingestion.latestRecordedAt === null ? "No journal head recorded" : `Latest ${formatReportingTime(ingestion.latestRecordedAt)}`,
      `${number(ingestion.v12Heads)} v1.2 heads · ${number(ingestion.v12Days)} stored source days`,
      ingestion.pendingActivations === null ? "Activation authorization count unavailable"
        : countWith(ingestion.pendingActivations, "unconsumed activation authorization"),
    ], "clear"),
    pipelineCard("Delivery into analytics", number(delivery.pendingChanges), [
      "journal changes after the refresh cursor",
      delivery.appliedSequence === null ? "Delivery cursor unavailable" : `Applied through change ${formatNumber(delivery.appliedSequence)}`,
      delivery.pendingOwnerActivations === null ? "Journaled owner activation count unavailable"
        : `${countWith(delivery.pendingOwnerActivations, "journaled owner activation")} pending`,
      "Incremental delivery position unavailable on this service.",
    ], delivery.pendingChanges === null ? "waiting" : delivery.pendingChanges === 0 ? "clear" : "busy",
    "Journal changes after the last full refresh's recorded cursor. The full refresh consumes this backlog; incremental delivery and active execution are unavailable."),
    pipelineCard("Daily publication", number(daily.queuedDays), [
      daily.queuedDays === null ? "Queued days unavailable: cursor unknown or read bound reached"
        : `${countWith(daily.queuedDays, "publication rebuild")} queued`,
      daily.oldestQueuedDay === null ? null : daily.oldestQueuedDay === daily.newestQueuedDay
        ? `${daily.oldestQueuedDay} UTC`
        : `${daily.oldestQueuedDay} – ${daily.newestQueuedDay} UTC`,
      progress.publication.latestEvidenceDay === null ? "No published day recorded"
        : `Latest published day ${progress.publication.latestEvidenceDay} UTC`,
      daily.lastReleasedAt === null ? "No snapshot recorded" : `Latest snapshot ${formatReportingTime(daily.lastReleasedAt)}`,
      `${countWith(daily.releasedLastHour, "daily result")} with a snapshot in the last hour`,
      run === null ? "No refresh recorded"
        : `${run.state === "complete" ? "Refresh finished" : "Refresh failed"} ${formatReportingTime(run.finishedAt)}`,
    ], daily.queuedDays === null ? "waiting" : daily.queuedDays === 0 ? "clear" : "busy",
    "A full refresh rebuilds distinct days from journal changes, including replacements. The snapshot time marks the data used for a result. The refresh can finish hours later. The queue count is unavailable if the cursor is unknown or the read limit is exceeded."),
  );
  badge.textContent = stale ? "Stale · the latest read failed"
    : delivery.appliedSequence === null ? "Snapshot available · cursor unavailable" : "Snapshot available";
}

function renderFullRefreshReconstruction(progress, panel, badge, details) {
  const { work, publication, pipeline } = progress;
  const run = work.lastRun;
  const accepted = state.overview?.counts.contributions.latestAcceptedAt ?? null;
  const acceptedMs = typeof accepted === "string" && /^\d{4}-\d{2}-\d{2}T/u.test(accepted)
    ? Date.parse(accepted) : NaN;
  const hasAcceptedTime = Number.isFinite(acceptedMs);
  const acceptedLabel = !state.overview ? "Unavailable"
    : accepted === null ? "None recorded"
      : !hasAcceptedTime ? "Unavailable"
        : `${state.overviewUnavailable ? "Last known · " : ""}${formatReportingTime(accepted)}`;
  panel.className = "admin-reconstruction";
  const heading = $("#admin-reconstruction-title");
  if (heading) heading.textContent = "Graph reconstruction";
  badge.className = `admin-source-badge admin-source-${run?.state === "complete" ? "available" : "partial"}`;
  badge.textContent = run === null ? "No refresh recorded" : run.state === "complete" ? "Last recorded refresh complete" : "Last recorded refresh failed";
  const grid = document.createElement("dl");
  grid.className = "admin-reconstruction-grid";
  const metric = (label, text) => {
    const group = document.createElement("div");
    const term = document.createElement("dt");
    term.textContent = label;
    const description = document.createElement("dd");
    description.textContent = text;
    group.append(term, description);
    grid.append(group);
  };
  metric("Latest accepted upload", acceptedLabel);
  metric("Latest journal change", pipeline.ingestion.latestRecordedAt === null ? "None recorded"
    : formatReportingTime(pipeline.ingestion.latestRecordedAt));
  const v12Freshness = progress.v12Freshness;
  metric("Latest stored v1.2 head update", !v12Freshness || v12Freshness.state === "unavailable" ? "Unavailable"
    : v12Freshness.latestHeadUpdatedAt === null ? "None recorded" : formatReportingTime(v12Freshness.latestHeadUpdatedAt));
  metric("Latest recorded v1.2 activation", !v12Freshness || v12Freshness.state === "unavailable" ? "Unavailable"
    : v12Freshness.latestActivationRecordedAt === null ? "None recorded" : formatReportingTime(v12Freshness.latestActivationRecordedAt));
  metric("Newest activated v1.2 range through", !v12Freshness || v12Freshness.state === "unavailable" ? "Unavailable"
    : v12Freshness.latestActivatedThroughDay ?? "None recorded");
  metric("Latest published evidence day", publication.latestEvidenceDay ?? "None recorded");
  metric("Refresh finished", run === null ? "Not recorded" : formatReportingTime(run.finishedAt));
  metric("Refresh started", run === null ? "Not recorded" : formatReportingTime(run.startedAt));
  metric("Refresh kernel", run?.kernelId == null ? "Unavailable" : formatNumber(run.kernelId));
  metric("Recorded owners / owner-days", run === null ? "Unavailable" : `${formatNumber(run.owners)} / ${formatNumber(run.ownerDays)}`);
  metric("Published daily heads", formatNumber(publication.publishedDays));
  metric("Unconsumed activation authorizations", pipeline.ingestion.pendingActivations === null
    ? "Unavailable" : formatNumber(pipeline.ingestion.pendingActivations));
  const preview = publication.preview;
  metric("Graph preview", preview.state === "recorded" ? `Recorded · computed ${formatReportingTime(preview.computedAt)}`
    : preview.state === "not_recorded" ? "Not recorded" : `Unavailable · computed ${formatReportingTime(preview.computedAt)}`);
  metric("Current execution", "Unavailable · active runs and unrecorded failures have no database source");
  metric("Next nominal refresh slot", `${formatReportingTime(work.nextScheduledAt)} · daily at 03:00 UTC; scheduler state unavailable`);
  metric("Incremental graph / history counters", "Unavailable · this service records full refreshes");
  const freshness = document.createElement("p");
  freshness.className = "admin-reconstruction-freshness";
  freshness.textContent = `${state.reconstructionProgressFailed ? "Progress read unavailable. " : ""}Observed ${formatTime(progress.generatedAt)}. Last recorded work does not establish current execution. No time estimate is available.`;
  const note = document.createElement("p");
  note.textContent = "Activation time is the bridge receipt for a currently active v1.2 head. The newest range can belong to a different head and can include empty days. Journal changes can include other events. An accepted upload does not establish which evidence days were published.";
  const warnings = [];
  if (!state.overviewUnavailable && !state.reconstructionProgressFailed && hasAcceptedTime) {
    if (pipeline.ingestion.latestRecordedAt !== null && acceptedMs > Date.parse(pipeline.ingestion.latestRecordedAt)) {
      warnings.push("The latest accepted upload is newer than the latest journal change.");
    } else if (pipeline.ingestion.latestRecordedAt === null) {
      warnings.push("No ingestion journal change is recorded.");
    }
    if (publication.latestEvidenceDay !== null && new Date(acceptedMs).toISOString().slice(0, 10) > publication.latestEvidenceDay) {
      warnings.push("The latest accepted upload is newer than the latest published evidence day.");
    }
    if (run !== null && acceptedMs > Date.parse(run.finishedAt)) {
      warnings.push("The latest accepted upload arrived after the last recorded refresh finished.");
    }
  }
  if (!state.reconstructionProgressFailed && pipeline.ingestion.pendingActivations > 0) {
    warnings.push("Activation authorizations remain unconsumed.");
  }
  const warning = document.createElement("p");
  warning.className = "admin-reconstruction-warning";
  warning.textContent = warnings.join(" ");
  details.replaceChildren(grid, ...(warnings.length ? [warning] : []), note, freshness);
}

function renderCurrentReconstructionProgress() {
  const progress = state.reconstructionProgress;
  if (progress === null) {
    renderReconstructionProgress(state.overview?.reconstruction);
    return;
  }
  const panel = $("#admin-reconstruction-progress");
  const badge = $("#admin-reconstruction-status");
  const details = $("#admin-reconstruction-details");
  if (!panel || !badge || !details) return;
  if ([4, 5].includes(progress.schemaVersion)) {
    renderFullRefreshReconstruction(progress, panel, badge, details);
    return;
  }
  if (progress.schemaVersion === 3 && progress.graph) {
    renderGraphRebuild(progress, panel, badge, details);
    return;
  }
  const { publication, work, history } = progress;
  panel.className = "admin-reconstruction";
  const heading = $("#admin-reconstruction-title");
  if (heading) heading.textContent = "Graph reconstruction";
  badge.className = `admin-source-badge admin-source-${work.state === "unavailable" || work.state === "paused" ? "partial" : "available"}`;
  const workLabel = {
    idle: "Up to date", queued: "Update queued", building: "Updating",
    paused: "Updates paused", unavailable: "Work state unavailable",
  }[work.state];
  badge.textContent = publication.state === "ready"
    ? `Graph available · ${workLabel.toLowerCase()}` : workLabel;
  const paragraph = text => {
    const node = document.createElement("p");
    node.textContent = text;
    return node;
  };
  const grid = document.createElement("dl");
  grid.className = "admin-reconstruction-grid";
  const metric = (label, text) => {
    const group = document.createElement("div");
    const term = document.createElement("dt");
    term.textContent = label;
    const description = document.createElement("dd");
    description.textContent = text;
    group.append(term, description);
    grid.append(group);
    return group;
  };
  const historyText = `${formatNumber(history.resolvedDays)} of ${formatNumber(history.requiredDays)} days resolved`;
  const historyGroup = metric("Historical model days", historyText);
  if (history.requiredDays > 0) {
    const meter = document.createElement("progress");
    meter.setAttribute("max", history.requiredDays);
    meter.setAttribute("value", history.resolvedDays);
    meter.setAttribute("aria-label", "Historical model days resolved");
    meter.setAttribute("aria-valuetext", historyText);
    meter.textContent = historyText;
    historyGroup.append(meter);
  }
  historyGroup.append(paragraph("Resolved days include completed calculations with insufficient evidence; a missing estimate is never zero."));
  const phaseLabel = {
    current: "Current account calculations", history: "Historical day calculations",
    daily: "Daily activity and spend", publication: "Preparing graph publication",
  }[work.phase] ?? "Not recorded";
  const phaseGroup = metric("Calculation phase", phaseLabel);
  if (history.activeDay !== null) phaseGroup.append(paragraph(`Active history day: ${history.activeDay}`));
  const accountText = history.completeAccounts === null || history.requiredAccounts === null
    ? "Account progress not recorded"
    : `${formatNumber(history.completeAccounts)} of ${formatNumber(history.requiredAccounts)} account calculations complete`;
  phaseGroup.append(paragraph(accountText));
  if (progress.schemaVersion === 2) {
    const { preparation } = progress;
    const preparationGroup = metric("Reusable source preparation", preparation === null
      ? "Preparation counters unavailable"
      : `${formatNumber(preparation.completeDays)} of ${formatNumber(preparation.trackedDays)} tracked source days complete`);
    if (preparation === null) {
      preparationGroup.append(paragraph("Preparation counters are unavailable or exceed the display limit; they are not zero."));
    } else {
      preparationGroup.append(paragraph(`${formatNumber(preparation.buildingDays)} building · ${formatNumber(preparation.retiringDays)} retiring`));
      preparationGroup.append(paragraph(`${formatNumber(preparation.checkpointSteps)} saved checkpoint steps · ${formatNumber(preparation.quotaObservations)} quota observations processed · ${formatNumber(preparation.usageEvents)} usage events processed`));
      preparationGroup.append(paragraph("Source days span retained work, not the remaining historical window. Preparation can advance before account completion. Counts can change when work is replaced or retired."));
    }
  }
  const generation = value => value === null ? "not recorded" : formatNumber(value);
  const publicationGroup = metric("Graph publication", {
    ready: "Available", empty: "Awaiting publication", invalidated: "Invalidated",
  }[publication.state]);
  publicationGroup.append(paragraph(`Requested generation: ${generation(publication.requestedGeneration)} · prepared: ${generation(publication.preparedGeneration)} · published: ${generation(publication.publishedGeneration)}`));
  publicationGroup.append(paragraph(`Published: ${publication.publishedAt === null ? "not recorded" : formatTime(publication.publishedAt)}`));
  const trigger = {
    contribution: "New contribution", correction: "Contribution correction",
    day_boundary: "New calendar day", method_change: "Calculation method changed",
    reconciliation: "Scheduled reconciliation", privacy: "Privacy or publication change",
  }[work.trigger] ?? "Not recorded";
  const restart = {
    input_changed: "Inputs changed", lease_expired: "Work lease expired",
    method_changed: "Calculation method changed", retry: "Retry",
  }[work.restartReason] ?? "Not recorded";
  const triggerGroup = metric("Update trigger", trigger);
  triggerGroup.append(paragraph(`Restart reason: ${restart}`));
  const freshness = paragraph(`${state.reconstructionProgressFailed ? "Progress refresh unavailable. " : ""}Observed ${formatTime(progress.generatedAt)}${work.updatedAt === null ? "" : ` · work updated ${formatTime(work.updatedAt)}`}. No time estimate is available.`);
  freshness.className = "admin-reconstruction-freshness";
  details.replaceChildren(grid, freshness);
}

function render(overview) {
  state.overview = overview;
  state.overviewUnavailable = false;
  const attention = renderAttention(overview);
  renderCounts(overview);
  renderQuarantine(overview);
  renderDistribution(overview.distribution);
  renderControls(overview.collection);
  renderOperational(overview);
  renderIngress(overview.ingress);
  renderErrors(overview.errors);
  renderAudit(overview.audit);
  renderCurrentReconstructionProgress();
  renderPerformanceIntake();
  $("#last-refresh").textContent = formatTime(overview.generatedAt);
  $("#service-state").textContent = `${overview.service.environment} · ${overview.collection.state}`;
  notifyAttention(attention);
}

function renderOverviewUnavailable() {
  state.overviewUnavailable = true;
  renderControlStatus();
  const hasPreviousData = state.overview !== null;
  if (isAdminPage && hasPreviousData) {
    const summary = $("#distribution-source-summary");
    const stalePrefix = "Refresh failed — previous dated evidence. ";
    if (!summary.textContent.startsWith(stalePrefix)) summary.textContent = stalePrefix + summary.textContent;
  }
  if (state.reconstructionProgress === null) {
    renderReconstructionProgress(state.overview?.reconstruction, { stale: hasPreviousData });
  } else if ([4, 5].includes(state.reconstructionProgress.schemaVersion)) {
    renderCurrentReconstructionProgress();
  }
  const serviceState = $("#service-state");
  if (serviceState) {
    serviceState.textContent = hasPreviousData
      ? "Refresh unavailable · showing last successful data"
      : "Refresh unavailable · no successful data loaded";
  }
  const badge = $("#operator-attention-badge");
  if (badge) {
    badge.className = "admin-source-badge admin-source-partial";
    badge.textContent = hasPreviousData
      ? "Stale · refresh unavailable"
      : "Unavailable · not loaded";
  }
  if (isAdminPage) document.title = `• ${ADMIN_TITLE}`;
}

function refuseAdminAccess(error) {
  if (![401, 403, 410].includes(error?.httpStatus)) return false;
  // A refusal on any owner route invalidates every independent lane. A late
  // successful response from before the refusal cannot restore private data.
  for (const lane of Object.values(adminReadLanes)) lane.invalidate();
  state.overview = null;
  state.databaseHealth = null;
  state.controlsDirty = false;
  state.controlsRevision = null;
  state.sourceHealth = { history: "unavailable", allowance: "unavailable", progress: "unavailable", database: "unavailable" };
  renderDatabaseHealth();
  state.performanceIntake = null;
  state.performanceIntakeHealth = "unavailable";
  state.performanceIntakeFailure = "Owner access is unavailable. Sign in again, then refresh.";
  renderPerformanceIntake();
  state.overviewReadSucceeded = false;
  state.metricsHistory = null;
  state.allowancePreview = null;
  state.reconstructionProgress = null;
  state.diagnosticLookup = null;
  state.diagnosticLookupGeneration += 1;
  state.auditRows = [];
  if (isAdminPage) {
    resetV11Adoption("Owner access is unavailable. Sign in again before previewing.");
    renderPipeline(null);
  }
  for (const id of [
    "counts", "quarantine-counts", "quarantine-status", "distribution-counts",
    "distribution-version-rows", "distribution-total-rows", "distribution-source-status",
    "distribution-source-summary", "distribution-estimate-note", "github-release-rows",
    "ingress-status", "lifecycle-status", "snapshot-rows", "error-groups",
    "recent-diagnostic-rows", "diagnostic-lookup", "audit-rows", "operator-attention",
  ]) $(`#${id}`)?.replaceChildren();
  if (isAdminPage) {
    renderGrowth(null);
    renderAdminCommunityAllowance(null);
    renderReconstructionProgress(null);
  }
  $("#last-refresh").textContent = "Not loaded";
  renderOverviewUnavailable();
  showNotice("Owner access is unavailable. Sign in again, then refresh.");
  return true;
}

const adminReadLanes = {
  database: createAdminReadLane({
    read: async ({ signal }) => projectAdminDatabaseHealth(await request("/api/v1/admin/database-health", { signal })),
    publish: snapshot => {
      state.databaseHealth = snapshot;
      updateSourceHealth("database", "available");
      renderDatabaseHealth();
    },
    failed: error => {
      if (refuseAdminAccess(error)) return;
      const retained = isTransientAdminReadError(error) && state.databaseHealth !== null;
      if (!retained) state.databaseHealth = null;
      updateSourceHealth("database", retained ? "stale" : "unavailable");
      renderDatabaseHealth();
    },
  }),
  performance: createAdminReadLane({
    read: async ({ signal }) => projectAdminPerformanceIntake(
      await request("/api/v1/admin/performance-intake", { signal })),
    publish: snapshot => {
      state.performanceIntake = snapshot;
      state.performanceIntakeHealth = "available";
      state.performanceIntakeFailure = null;
      renderPerformanceIntake();
      refreshAttention();
    },
    failed: error => {
      // Only an owner-access refusal clears the page; 404, any other 403 and
      // 503 (ADMIN_PERFORMANCE_INTAKE_UNAVAILABLE) mean this host has no view.
      if (isOwnerAccessRefusal(error) && refuseAdminAccess(error)) return;
      const retained = isTransientAdminReadError(error) && state.performanceIntake !== null;
      if (!retained) state.performanceIntake = null;
      state.performanceIntakeHealth = retained ? "stale" : "unavailable";
      state.performanceIntakeFailure = performanceFailureText(error);
      renderPerformanceIntake();
      refreshAttention();
    },
  }),
  overview: createAdminReadLane({
    read: async ({ signal }) => projectAdminOverview(await request("/api/v1/admin/overview", { signal })),
    publish: overview => {
      render(overview);
      $("#notice").hidden = true;
      state.lastSuccessfulLoadAt = Date.now();
      state.retryDelayMilliseconds = 30_000;
      state.overviewReadSucceeded = true;
    },
    failed: error => {
      if (refuseAdminAccess(error)) return;
      renderOverviewUnavailable();
      showNotice(`Operations view unavailable: ${error.message}.`);
      state.retryDelayMilliseconds = Math.min(state.retryDelayMilliseconds * 2, 5 * 60 * 1_000);
    },
  }),
  history: createAdminReadLane({
    read: async ({ signal }) => projectAdminMetricsHistory(await request("/api/v1/admin/metrics/history", { signal })),
    publish: history => {
      const changed = JSON.stringify(history) !== JSON.stringify(state.metricsHistory);
      state.metricsHistory = history;
      if (changed) renderHistoryBackedSections();
      updateSourceHealth("history", "available");
    },
    failed: error => {
      if (refuseAdminAccess(error)) return;
      if (isTransientAdminReadError(error) && state.metricsHistory) {
        updateSourceHealth("history", "stale");
        return;
      }
      state.metricsHistory = null;
      renderHistoryBackedSections();
      updateSourceHealth("history", "unavailable");
    },
  }),
  allowance: createAdminReadLane({
    read: async ({ signal }) => projectAdminAllowancePreview(await request("/api/v1/admin/community/allowance-preview", { signal })),
    publish: preview => {
      const changed = JSON.stringify(preview) !== JSON.stringify(state.allowancePreview);
      state.allowancePreview = preview;
      if (changed) renderAdminCommunityAllowance(preview);
      updateSourceHealth("allowance", "available");
    },
    failed: error => {
      if (refuseAdminAccess(error)) return;
      if (isTransientAdminReadError(error) && state.allowancePreview !== null) {
        updateSourceHealth("allowance", "stale");
        return;
      }
      state.allowancePreview = null;
      renderAdminCommunityAllowance(null);
      updateSourceHealth("allowance", "unavailable");
    },
  }),
  progress: createAdminReadLane({
    read: async ({ signal }) => readAdminReconstructionProgress(signal),
    publish: progress => {
      state.reconstructionProgress = progress;
      state.reconstructionProgressFailed = false;
      updateSourceHealth("progress", "available");
      if (progress.publication.state === "invalidated") {
        // A confirmed hard-invalidation floor failure, not ordinary queued
        // work. Fence an older in-flight preview before removing it.
        adminReadLanes.allowance.invalidate();
        state.allowancePreview = null;
        renderAdminCommunityAllowance(null);
        updateSourceHealth("allowance", "unavailable");
      }
      renderCurrentReconstructionProgress();
      renderPipeline(progress);
    },
    failed: error => {
      if (refuseAdminAccess(error)) return;
      state.reconstructionProgressFailed = true;
      updateSourceHealth("progress", state.reconstructionProgress ? "stale" : "unavailable");
      // A failed progress read is not authority to remove a graph. Retain its
      // recorded timestamp; old Workers can still supply overview progress.
      if (state.reconstructionProgress !== null) renderCurrentReconstructionProgress();
      renderPipeline(state.reconstructionProgress, { stale: true });
    },
  }),
};

async function load() {
  if (state.loading) return;
  state.loadGeneration += 1;
  state.loading = true;
  state.overviewReadSucceeded = false;
  $("#refresh").disabled = true;
  refreshStatusText();
  // Each resource is owner-authenticated independently. A slow or unavailable
  // overview cannot block graph/progress refresh, and repeated refreshes join
  // each resource's existing bounded request rather than overlapping it.
  const overviewRead = adminReadLanes.overview.run();
  void loadAdminCommunityAllowance();
  void loadGrowthHistory();
  if (isAdminPage) {
    void adminReadLanes.progress.run();
    void adminReadLanes.database.run();
    void adminReadLanes.performance.run();
  }
  try {
    // No app session on the admin host: authentication is Cloudflare Access and
    // the owner-email pin, and CSRF is the always-sent x-usage-monitor-admin
    // header. The old /api/v1/session pre-fetch 401'd here and was the dead
    // console symptom.
    await overviewRead;
  } finally {
    state.loading = false;
    $("#refresh").disabled = false;
    if (isAdminPage) scheduleRefresh({ retry: !state.overviewReadSucceeded });
  }
}

$("#refresh").addEventListener("click", () => load());
$("#diagnostic-form").addEventListener("submit", (event) => {
  event.preventDefault();
  void lookupDiagnosticReference();
});
$("#controls-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  if (!state.controlsDirty || !state.overview || state.overviewUnavailable || state.actionPending
      || state.controlsRevision !== state.overview.collection.revision) return;
  const form = new FormData(event.currentTarget);
  if (!beginAdminAction()) return;
  try {
    projectAdminAction(await request("/api/v1/admin/action", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        action: "set_collection_controls",
        expectedRevision: state.controlsRevision,
        enrollment: form.get("enrollment") === "on",
        uploadRegistration: form.get("uploadRegistration") === "on",
        processing: form.get("processing") === "on",
        publication: form.get("publication") === "on",
        reasonCode: form.get("reasonCode"),
      }),
    }), "set_collection_controls");
    state.controlsDirty = false;
    await load();
    if (!state.overviewUnavailable) showNotice("Collection state saved and audited.", "info");
  } catch (error) {
    if (!refuseAdminAccess(error)) showNotice(`Collection-state save could not be confirmed: ${adminActionErrorMessage(error)}`);
  } finally {
    endAdminAction();
  }
});
function countWith(value, singular, plural = `${singular}s`) {
  return `${formatNumber(value)} ${value === 1 ? singular : plural}`;
}

function resetV11Adoption(message) {
  state.v11AdoptionPreview = null;
  $("#apply-v11-adoption").textContent = "Activate previewed devices";
  $("#v11-adoption-rows").replaceChildren();
  $("#v11-adoption-summary").hidden = true;
  $("#v11-adoption-status").textContent = message;
}

function renderV11AdoptionSummary(total) {
  const headline = total.dryRun ? "adoptable" : "adopted";
  const rows = [["Devices examined", total.examined]];
  for (const [key, label] of V11_ADOPTION_ROWS) {
    if (key === headline || total.outcomes[key] > 0) rows.push([label, total.outcomes[key]]);
  }
  for (const [code, value] of Object.entries(total.refusals)) rows.push([`Refusal ${code}`, value]);
  rows.push(["Days covered", total.daysCovered], ["New days", total.newDays],
    ["Accepted days kept", total.keptAcceptedDays]);
  $("#v11-adoption-rows").replaceChildren(...rows.map(([label, value]) => {
    const row = document.createElement("tr");
    const name = document.createElement("th");
    name.setAttribute("scope", "row");
    name.textContent = label;
    const cell = document.createElement("td");
    cell.textContent = formatNumber(value);
    row.append(name, cell);
    return row;
  }));
  $("#v11-adoption-summary").hidden = false;
}

/** Pages through every candidate device. The service's cursor stays in this
 * closure and is never rendered, stored or logged. What completed is returned
 * even when a later page fails, so a partial activation is reported honestly. */
async function runV11Adoption(dryRun, onProgress) {
  const total = {
    dryRun, pages: 0, examined: 0, truncated: false,
    outcomes: Object.fromEntries(V11_ADOPTION_OUTCOMES.map((key) => [key, 0])),
    refusals: {}, daysCovered: 0, newDays: 0, keptAcceptedDays: 0,
  };
  let after = null;
  const seenCursors = new Set();
  try {
    do {
      const page = projectV11EvidenceAdoption(await request("/api/v1/admin/action", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          action: "run_maintenance",
          v11EvidenceAdoption: { dryRun, maxDevices: V11_ADOPTION_PAGE_SIZE, afterParticipantId: after },
        }),
      }), dryRun);
      total.pages += 1;
      total.examined += page.examined;
      for (const key of V11_ADOPTION_OUTCOMES) total.outcomes[key] += page.outcomes[key];
      for (const [code, value] of Object.entries(page.refusals)) {
        total.refusals[code] = (total.refusals[code] ?? 0) + value;
      }
      total.daysCovered += page.daysCovered;
      total.newDays += page.newDays;
      total.keptAcceptedDays += page.keptAcceptedDays;
      // PostgreSQL cursors are opaque capabilities, so ciphertext has no
      // lexical ordering. Retain the D1 ordering guard and reject repetitions
      // in both modes; the existing page cap also bounds any cursor cycle.
      if (page.nextAfterParticipantId !== null) {
        if (seenCursors.has(page.nextAfterParticipantId)
            || (after !== null && !page.nextAfterParticipantId.startsWith("pg1.")
              && page.nextAfterParticipantId <= after)) throw new AdminResponseError("ADMIN_ACTION_INVALID");
        seenCursors.add(page.nextAfterParticipantId);
      }
      after = page.nextAfterParticipantId;
      onProgress(total);
      if (after !== null && total.pages >= V11_ADOPTION_MAX_PAGES) total.truncated = true;
    } while (after !== null && !total.truncated);
    return { total, error: null };
  } catch (error) {
    return { total, error };
  }
}

$("#run-maintenance").addEventListener("click", async () => {
  if (!beginAdminAction()) return;
  $("#run-maintenance").disabled = true;
  $("#maintenance-result").textContent = "Running bounded maintenance…";
  try {
    const result = projectAdminAction(await request("/api/v1/admin/action", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "run_maintenance" }),
    }), "run_maintenance");
    const presentation = maintenancePresentation("success", result.result);
    $("#maintenance-result").textContent = `${presentation.result.label}: ${presentation.summary}`;
    await load();
  } catch (error) {
    if (!refuseAdminAccess(error)) $("#maintenance-result").textContent = `Maintenance failed: ${adminActionErrorMessage(error)}`;
  } finally {
    endAdminAction();
  }
});

if (isAdminPage) {
  $("#controls-form").addEventListener("change", () => {
    state.controlsDirty = true;
    renderControlStatus();
  });
  $("#discard-controls").addEventListener("click", () => {
    state.controlsDirty = false;
    if (state.overview) renderControls(state.overview.collection);
  });
  $("#audit-previous").addEventListener("click", () => {
    state.auditPage -= 1;
    renderAuditPage();
  });
  $("#audit-next").addEventListener("click", () => {
    state.auditPage += 1;
    renderAuditPage();
  });
  const autoRefresh = $("#auto-refresh-minutes");
  autoRefresh.value = String(selectedAutoRefreshMinutes());
  autoRefresh.addEventListener("change", () => {
    const minutes = Number(autoRefresh.value);
    const safeMinutes = AUTO_REFRESH_OPTIONS.has(minutes)
      ? minutes
      : DEFAULT_AUTO_REFRESH_MINUTES;
    autoRefresh.value = String(safeMinutes);
    storageWrite(AUTO_REFRESH_STORAGE_KEY, safeMinutes);
    scheduleRefresh();
  });
  state.refreshStatusTimer = setInterval(refreshStatusText, 1_000);

  state.notificationPreferences = readNotificationPreferences();
  updateNotificationControls();
  $("#browser-notifications").addEventListener("change", async (event) => {
    const control = event.currentTarget;
    const preferences = state.notificationPreferences ?? readNotificationPreferences();
    const api = notificationApi();
    if (!control.checked) {
      saveNotificationPreferences(resetNotificationRecurrence(preferences, {
        enabled: false,
      }));
      updateNotificationControls();
      return;
    }
    if (!api) {
      control.checked = false;
      setNotificationStatus("Native notifications are unavailable in this browser.");
      return;
    }
    const permission = api.permission === "default"
      ? await api.requestPermission()
      : api.permission;
    if (permission !== "granted") {
      control.checked = false;
      saveNotificationPreferences({ ...preferences, enabled: false });
      updateNotificationControls();
      return;
    }
    saveNotificationPreferences(resetNotificationRecurrence(preferences, {
      enabled: true,
    }));
    updateNotificationControls();
    if (state.overview) notifyAttention(collectAttentionItems(state.overview));
  });
  $("#notification-repeat-minutes").addEventListener("change", (event) => {
    const repeatMinutes = Number(event.currentTarget.value);
    const preferences = state.notificationPreferences ?? readNotificationPreferences();
    saveNotificationPreferences(resetNotificationRecurrence(preferences, {
      repeatMinutes: NOTIFICATION_REPEAT_OPTIONS.has(repeatMinutes)
        ? repeatMinutes
        : 0,
    }));
    updateNotificationControls();
  });
  for (const topic of document.querySelectorAll('input[name="notification-topic"]')) {
    topic.addEventListener("change", () => {
      const preferences = state.notificationPreferences ?? readNotificationPreferences();
      const topics = [...document.querySelectorAll('input[name="notification-topic"]')]
        .filter((input) => input.checked)
        .map((input) => input.value)
        .filter((value) => NOTIFICATION_TOPIC_IDS.includes(value));
      saveNotificationPreferences(resetNotificationRecurrence(preferences, {
        topics,
      }));
      updateNotificationControls();
    });
  }
  $("#notification-test").addEventListener("click", () => {
    const api = notificationApi();
    if (!api || api.permission !== "granted") {
      setNotificationStatus("Enable browser alerts before sending a test.");
      return;
    }
    try {
      const preferences = state.notificationPreferences ?? readNotificationPreferences();
      const labels = preferences.topics.map((topic) => NOTIFICATION_TOPICS[topic]);
      new api("TiboTattle admin notification test", {
        body: `Test only — no incident detected. Selected topics: ${labels.join(", ")}.`,
        tag: "tibotattle-admin-test",
        renotify: true,
      });
      setNotificationStatus("Test notification requested. Delivery is controlled by your browser and operating system.");
    } catch {
      setNotificationStatus("The browser could not show a test alert.");
    }
  });
  window.addEventListener("focus", updateNotificationControls);
  let allowanceResizePending = false;
  window.addEventListener("resize", () => {
    if (allowanceResizePending || state.allowancePreview === null) return;
    allowanceResizePending = true;
    window.requestAnimationFrame(() => {
      allowanceResizePending = false;
      const width = $("#admin-community-allowance-result")?.getBoundingClientRect().width;
      if (width !== state.allowanceChartWidth) renderAdminCommunityAllowance(state.allowancePreview);
    });
  });
  $("#admin-community-mode-controls").addEventListener("click", (event) => {
    const button = event.target.closest("button[data-allowance-mode]");
    if (!button) return;
    state.allowanceMode = button.dataset.allowanceMode;
    renderAdminCommunityAllowance(state.allowancePreview);
  });
  $("#admin-community-range-controls").addEventListener("click", (event) => {
    const button = event.target.closest("button[data-range-days]");
    if (!button) return;
    state.allowanceRangeDays = button.dataset.rangeDays === "all"
      ? null
      : Number(button.dataset.rangeDays);
    renderAdminCommunityAllowance(state.allowancePreview);
  });
  $("#admin-community-allowance-result").addEventListener("click", (event) => {
    const button = event.target.closest("button[data-allowance-plan], button[data-allowance-model-focus]");
    if (!button || state.allowancePreview === null) return;
    const modelId = button.dataset.allowanceModelFocus;
    if (modelId !== undefined) {
      if (!state.allowancePreview.models.modelConfig.some(model => model.modelId === modelId)) return;
      state.allowanceModelFocus = state.allowanceModelFocus === modelId ? null : modelId;
    } else {
      state.allowancePlanFilter = toggleAdminAllowancePlanFilter(
        state.allowancePlanFilter,
        button.dataset.allowancePlan,
        state.allowancePreview.plans,
      );
    }
    renderAdminCommunityAllowance(state.allowancePreview);
    const selector = modelId !== undefined
      ? `button[data-allowance-model-focus="${modelId}"]`
      : `button[data-allowance-plan="${button.dataset.allowancePlan}"]`;
    $(selector)?.focus();
  });
  $("#sync-distribution").addEventListener("click", async () => {
    if (!beginAdminAction()) return;
    const button = $("#sync-distribution");
    button.disabled = true;
    try {
      const result = projectAdminAction(await request("/api/v1/admin/action", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "sync_distribution" }),
      }), "sync_distribution");
      showNotice(
        result.result.code === "GITHUB_SYNCED"
          ? "GitHub release snapshot completed and was written to the owner history."
          : `GitHub release sync: ${result.result.code}.`,
        "info",
      );
      await load();
    } catch (error) {
      if (!refuseAdminAccess(error)) showNotice(`GitHub release sync did not complete: ${adminActionErrorMessage(error)}`);
    } finally {
      endAdminAction();
    }
  });
  $("#preview-v11-adoption").addEventListener("click", async () => {
    if (!beginAdminAction()) return;
    resetV11Adoption("Previewing…");
    try {
      const { total, error } = await runV11Adoption(true, (progress) => {
        $("#v11-adoption-status").textContent = `Previewing… ${countWith(progress.examined, "device")} examined.`;
      });
      if (error) {
        if (!refuseAdminAccess(error)) {
          resetV11Adoption(`Preview stopped: ${adminActionErrorMessage(error)}. Nothing was changed.`);
        }
        return;
      }
      const adoptable = total.outcomes.adoptable;
      renderV11AdoptionSummary(total);
      state.v11AdoptionPreview = { adoptable, at: Date.now() };
      if (adoptable > 0) $("#apply-v11-adoption").textContent = `Activate ${countWith(adoptable, "device")}`;
      $("#v11-adoption-status").textContent = [
        adoptable > 0
          ? `Preview: ${countWith(adoptable, "device")} eligible for activation checks, with ${countWith(total.newDays, "new day")}.`
          : "Preview: nothing to activate.",
        total.truncated ? `The preview stopped after ${countWith(total.pages, "page")}.` : "",
        "Nothing was changed.",
      ].filter(Boolean).join(" ");
    } finally {
      endAdminAction();
    }
  });
  $("#apply-v11-adoption").addEventListener("click", async () => {
    if (!(state.v11AdoptionPreview?.adoptable > 0)) return;
    if (Date.now() - state.v11AdoptionPreview.at > V11_ADOPTION_PREVIEW_TTL_MILLISECONDS) {
      resetV11Adoption("The preview is more than 15 minutes old. Preview again before activating.");
      renderControlStatus();
      return;
    }
    if (!beginAdminAction()) return;
    // One preview authorizes one activation; the service rechecks every device.
    state.v11AdoptionPreview = null;
    $("#apply-v11-adoption").textContent = "Activate previewed devices";
    $("#v11-adoption-status").textContent = "Activating…";
    try {
      const { total, error } = await runV11Adoption(false, (progress) => {
        $("#v11-adoption-status").textContent = `Activating… ${countWith(progress.outcomes.adopted, "device")} activated so far.`;
      });
      if (error && refuseAdminAccess(error)) return;
      if (total.pages > 0) renderV11AdoptionSummary(total);
      else $("#v11-adoption-summary").hidden = true;
      const adopted = total.outcomes.adopted;
      const refused = total.outcomes.refused;
      const leftAlone = total.examined - adopted - refused;
      $("#v11-adoption-status").textContent = [
        error ? `Activation stopped after ${countWith(total.pages, "page")}: ${adminActionErrorMessage(error)}.` : "",
        `Activated ${countWith(adopted, "device")}, adding ${countWith(total.newDays, "new day")}.`,
        refused > 0 ? `${countWith(refused, "device")} refused by database checks.` : "",
        leftAlone > 0 ? `${countWith(leftAlone, "examined device")} left unchanged; see the table.` : "",
        error || total.truncated ? "Running it again is safe." : "",
      ].filter(Boolean).join(" ");
      await load();
    } finally {
      endAdminAction();
    }
  });
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") {
      const minutes = Number($("#auto-refresh-minutes").value);
      const stale = state.lastSuccessfulLoadAt === null
        || Date.now() - state.lastSuccessfulLoadAt >= minutes * 60 * 1_000;
      if (minutes > 0 && stale && navigator.onLine !== false) {
        void load({ automatic: true });
      } else {
        scheduleRefresh();
      }
    } else {
      clearRefreshSchedule();
      refreshStatusText();
    }
  });
  window.addEventListener("online", () => {
    const minutes = Number($("#auto-refresh-minutes").value);
    const stale = state.lastSuccessfulLoadAt === null
      || Date.now() - state.lastSuccessfulLoadAt >= minutes * 60 * 1_000;
    if (minutes > 0 && stale && document.visibilityState !== "hidden") {
      void load({ automatic: true });
    } else {
      scheduleRefresh();
    }
  });
  window.addEventListener("offline", () => {
    clearRefreshSchedule();
    refreshStatusText();
  });
  window.addEventListener("pagehide", () => {
    clearRefreshSchedule();
    for (const lane of Object.values(adminReadLanes)) lane.invalidate();
  });
  window.addEventListener("pageshow", () => { void load(); });
}

void load();
