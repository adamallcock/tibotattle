# GCP origin monitoring and alerting

This is the runbook that every alert policy links to. Each policy's
documentation links to `#<policy id>` here. The policies are code in
`scripts/gcp-ops-monitoring-policies.mjs` (OPS-5, E-OPS5).
`scripts/gcp-monitoring.mjs` renders them, reads them back and plans them,
and can apply eligible creates/updates under an exact approved plan digest.
The email channel remains a separate creation command.

**Source status:** render, readback, plan and protected apply have offline
synthetic validation. This source evidence does not establish provider
installation, metric ingestion, probe behavior or notification delivery.
The PromQL names of log-based metrics and the shape of
Cloud Scheduler's attempt log are assumptions until the first readback
against the test project. Until a notification channel is passed to render
and plan (OWN-5c), every alert policy is deferred with
`NOTIFICATION_CHANNEL_UNASSIGNED`. The owner chose email (round 11): the
staging channel is created in the test project at staging roll time, and
the production channel is a PROD-1 step.

## Commands

```sh
node scripts/gcp-monitoring.mjs render --environment=staging [--notification-channel=projects/<p>/notificationChannels/<n>]
node scripts/gcp-monitoring.mjs readback --environment=staging
node scripts/gcp-monitoring.mjs plan --environment=staging [--notification-channel=...]
node scripts/gcp-monitoring.mjs apply --environment=staging [--notification-channel=...]
# Separately approved, freshly recomputed digest; committed desired state only:
node scripts/gcp-monitoring.mjs apply --environment=staging [--notification-channel=...] --execute=true --authorize=<planDigest>
node scripts/gcp-monitoring.mjs origin-lock-probe --environment=staging
node scripts/gcp-monitoring.mjs notification-channel --environment=staging --email-file=<abs path> [--authorize=<planDigest>]
```

- **render** makes no call.
- **readback** and **plan** issue three list calls only: logging metrics,
  uptime checks and alert policies.
- **origin-lock-probe** sends one unauthenticated request. The CLI never
  prints the channel's value.
- **notification-channel** creates only the email channel, under its own
  `--authorize` digest. Monitoring apply never creates or modifies channels.
- **apply** is dry unless both protected flags are present. Its initial
  readback recomputes the approved plan; an old supplied JSON plan is never
  execution authority.

## Protected monitoring apply

Render, plan and dry apply may inspect a reviewed `--desired-state` draft.
Protected execution requires the committed environment input; any override
refuses before a provider call. Commit the operational desired-state change,
then re-plan with the exact actual channel name before seeking approval.
Readback/plan schema v2 binds the canonical desired-state digest, complete
render digest, fresh managed readback including resource IDs and raw object
digests, and each desired body digest. Older v1 plan digests are not reusable.
The channel is printed only as assigned/unassigned; addresses and tokens
never enter monitoring summaries or receipts.

The executor accepts only its recomputed rendered metric/check/policy
create/update rows. It refuses deletes, duplicate/foreign IDs, unmanaged
collisions and any refused row before the first write. Resource ownership
requires the rendered name plus the maintained metric description, explicit
uptime management/environment labels and host/project binding, or policy
management/environment labels respectively. Legacy unmarked uptime collisions
are refused; the executor never silently adopts them. Successful read calls
must return explicit JSON arrays: empty/truncated output is not absence.
It skips deferred and unchanged rows; cadence, PAUSED-trigger condition
omissions and the absent unseen-token producer remain source-owned.
Policy enabled state and auto-close/documentation fields participate in
readback comparison; updates preserve server-assigned surviving condition IDs.
An assigned channel must exist, be enabled, have the plane's email display
name/type and be unambiguous. Recipient approval remains the separate channel
workflow; this check does not prove delivery.

Before each serial mutation it reloads committed desired state and checks
fresh readback against the expected prior state. Writes use exact rendered
JSON through [Logging create/update](https://docs.cloud.google.com/logging/docs/reference/v2/rest/v2/projects.metrics/update)
and Monitoring [uptime patches](https://docs.cloud.google.com/monitoring/api/ref_v3/rest/v3/projects.uptimeCheckConfigs/patch)
and [policy patches](https://docs.cloud.google.com/monitoring/api/ref_v3/rest/v3/projects.alertPolicies/patch),
with explicit field masks for patches. Update masks preserve unmanaged fields;
raw digests detect their intervening changes. Monitoring names and condition
IDs are explicit readback bindings rather than desired API body values.
Logging PUT is an API upsert; Google exposes no resource-version precondition
in these operations. The final read/write race remains: fresh prechecks are
not a transaction or a provider compare-and-swap guarantee.

Each gcloud read/token call has a 30-second forced-kill timeout. REST writes
have a 30-second abort signal, a 2 MiB response cap, no redirects/retries,
and redacted errors. The access token is obtained only after protected
admission, kept in memory and never passed as an argv value. Read/token/channel
calls disable gcloud file and HTTP logging. Managed readback excludes raw
provider bodies and channel/address values.

A completed row requires a valid same-project response and matching fresh
post-write readback; unrelated concurrent changes stop the pass. A partial
receipt contains confirmed IDs, one failed/unconfirmed ID and its stage,
unattempted IDs and a fresh readback digest/plan when available. `applied`
means at least one confirmed row; a failed write can still have changed the
provider. There is no implicit rollback, delete or retry. Preserve the receipt,
inspect/re-plan fresh state and approve a new digest before continuing.
Provider installation, live thresholds, probes, logs and delivery require
separate operational evidence after the exact authorized apply.

## Email notification channel (OWN-5c)

Each plane has exactly one email channel, display name
`tibotattle-alerts-email` (production) or `tibotattle-staging-alerts-email`
(staging), in that plane's project. `notification-channel` finds it or
creates it.

- **The address is supplied at run time only,** through `--email-file`: an
  absolute path to a regular file outside the repository, not a symlink,
  owned by the operator, mode `0600` or `0400`, holding one address and an
  optional newline. There is no address argument, so it never reaches shell
  history. The tool never writes it to a tracked file, stdout, stderr, the
  plan digest or a receipt. It passes it to `gcloud` once, as the create's
  `--channel-labels=email_address=...`.
- **No gcloud log file.** `gcloud` writes every command's arguments to its
  own log files (`~/.config/gcloud/logs`), and a channel list response
  carries the address too. Every `notification-channel` call therefore runs
  with `CLOUDSDK_CORE_DISABLE_FILE_LOGGING=true` and
  `CLOUDSDK_CORE_LOG_HTTP=false`, which override the operator's gcloud
  configuration. gcloud's stdout and stderr are never echoed.
- **Where the address still goes.** These follow from creating the channel
  at all, and are stated rather than hidden. The gcloud process's argument
  list (visible to `ps` on the operator's machine) holds it while the create
  runs. Cloud Monitoring stores it in the channel. The project's Admin
  Activity audit log records the create request, which may include the
  channel's labels.
- **Dry run first.** Without `--authorize`, the command lists the project's
  channels (`gcloud beta monitoring channels list`) and prints either
  `action: "found"` with the channel's resource name, or `action: "create"`
  with a `planDigest`.
- **Create under the digest.** Rerun with `--authorize=<planDigest>`. It
  creates the channel (`gcloud beta monitoring channels create`, type
  `email`, user labels `managed-by=tibotattle-ops-5` and the environment),
  reads it back, and prints `action: "created"` with the resource name. A
  rerun prints `found` and creates nothing.
- **Refusals, never changes.** More than one channel of that name, a
  different address, a non-email type, a disabled channel, or a name in
  another project is refused with a closed code. Fix those by hand in the
  console; the tool never updates or deletes a channel.
- **Use it.** Pass the printed resource name to `render` and `plan` as
  `--notification-channel=projects/<project>/notificationChannels/<id>`.
  Receipts record that name only.
- The `beta monitoring channels` command shapes are assumptions until the
  first run against the test project, like the readback's.

## Privacy contract

Log-based metric filters, label extractors and value extractors may read
only the closed fields in `ALLOWED_LOG_FIELDS`:

- the resource type, service name, job name and scheduler job id;
- the origin request line's `event`, `routeClass`, `status` and `code`;
- the analytics-refresh receipt's `schemaVersion`, `state`, `status` and
  `code`, and two numbers from a completed receipt: `memory.accountMiB` and
  `memory.effectiveOutputBudgetMiB` (value extractors only, never labels);
- the K-DETECT probe's `schema` and `verdict`;
- Cloud Scheduler's entry type.

`scanMonitoringPrivacy` refuses every other field. It names the forbidden
ones explicitly: request ids, methods, URLs and paths, queries, addresses,
`httpRequest`, `textPayload`, `protoPayload` and trace fields. PromQL queries
may match only `ALLOWED_QUERY_LABELS`.

## Deferrals

A policy is rendered but deferred, with one closed reason, until its signal
exists:

| Deferral | Meaning |
|---|---|
| `NOTIFICATION_CHANNEL_UNASSIGNED` | OWN-5c: no notification channel was passed (create or find it with `notification-channel`) |
| `SCHEDULER_CADENCE_UNSET` | The trigger has no committed cadence (decision D3) |
| `SCHEDULER_CADENCE_UNSUPPORTED` | The cadence fires fewer than twice in 400 days, so no absence window fits |
| `TRIGGER_COMMITTED_PAUSED` | The trigger is committed `PAUSED`, so no attempts or runs are expected |
| `PRODUCER_NOT_IN_MANIFEST:<job>` | No manifest job emits the signal yet (D-OPS4 adds the jobs and probes) |
| `PUBLIC_ORIGIN_UNASSIGNED` | A staging plane has no staging edge (`stagingOrigin`) yet, so edge-health has no public host to probe |

The scheduler-quiet policy defers per trigger. Its single PromQL condition
combines the eligible triggers' absence expressions with `or`, retaining each
trigger's labels and cadence window. A trigger with no usable cadence, or one
committed `PAUSED`, drops only its own expression, and the policy lists it in
`deferredConditions` (the plan repeats that list). The policy waits as a
whole only when every trigger is deferred.

## origin-5xx-ratio

**Page.** For 10 minutes, Cloud Run's 5xx responses exceed 2 % of all
requests, and the 10-minute window holds at least 5 of them. Both counts are
taken net of the origin's deliberate unported answers first. The rendered
query is `((errors / requests) > 0.02) and on() (errors >= 5)`, over
`increase(...[10m])`.

- **Minimum error count (5), not a request floor.** One error never pages.
  `increase()` extrapolates a count to the window's edges: about 1.1 times
  with 60-second samples, and more for a sparse series. So one error can
  read as about 1.1, and 45 requests as about 50. Five leaves a wide margin
  over that. Below 250 requests in a window (5 / 0.02), the count binds: a
  window whose requests all fail pages once it holds 5 of them, whatever
  its volume. From 250 requests, the 2 % share binds. A window with fewer
  than 5 failing requests never pages. For a dead origin, edge-health covers
  that case, and in gcp mode its own probes add failing requests here too.
  Five is a starting value, like round 9's: tune it after a week of real
  traffic.
- **Volume context, not evidence for a threshold.** Production's Worker
  answered 132,945 requests in 30 days on the 16 routes queried (12 had
  rows; OWN-2-GQL, 2026-10-02). That is a mean of about 31 per 10-minute
  window, and only a lower bound for the origin. `WORKER_ROUTE_POLICY` had
  51 paths then and has 53 now (the two routes of 2026-10-10 below), and
  routes such as health, readiness, sync state, manifests and sessions were
  not queried. No per-window distribution was read. On those
  16 routes the Worker's 5xx share was 1.33 % (community/daily 3.55 %,
  accountless enrollment 3.47 %).
- **Extrapolation is an assumption.** How Cloud Monitoring's PromQL
  extrapolates `increase()` over these DELTA metrics is to be confirmed at
  the first readback, with the metric names.
- **Exclusions (`ORIGIN_5XX_EXCLUSIONS`).** Each one is an exact route path
  plus its status and code, never a code alone. Today every one is
  `503 POSTGRES_ROUTE_NOT_PORTED`:
  - round 12 retirements, which are permanent (the registry refuses to port
    them, `PRODUCTION_ROUTE_PORT_RETIRED`): the native social chain (Google
    start, callback and result; Apple start, callback and result; the
    legacy `/api/v1/enroll`), `/api/v1/me/security-reset`, and the
    signed-in performance consent route,
    `/api/v1/me/device-telemetry-performance-consents`;
  - OD-CR-2: `/api/v1/me/export` (participant export is retired);
  - C-ADMIN: `/api/v1/admin/action`, whose unported admin tasks answer this
    code.
- **Never excluded.** `originFiveXxExclusions` refuses these paths:
  `/api/v1/contributions`, `/api/v1/device/upload-authorizations`, the
  three restored performance intake routes
  (`/api/v1/accountless/telemetry-performance-authorization`,
  `/api/v1/device/telemetry/performance/capabilities` and
  `/api/v1/device/telemetry/performance/reports`; owner decision
  2026-10-10, decision 1: served by the performance family, which answers
  an authenticated request `403 TELEMETRY_TRANSPORT_BLOCKED` until the
  owner activates the runtime, never a 5xx; any 5xx they give is the
  Worker's own configuration, containment, storage or admission answer and
  counts like any live route's), the two routes of 2026-10-10 below
  (`/api/v1/community/model-performance` and
  `/api/v1/admin/performance-intake`, pinned 2026-10-12), and the renew and
  disconnect routes round 12 keeps. It also refuses any path that is not an exact
  `WORKER_ROUTE_POLICY` pathname, any
  code other than `POSTGRES_ROUTE_NOT_PORTED`, and two codes by name, as a
  guard only:
  - `POSTGRES_TEST_ROUTE_UNSUPPORTED` counts as a 5xx if a deployed origin
    ever answers it;
  - `EDGE_ORIGIN_UNAVAILABLE` is made at the Cloudflare edge and never
    reaches Cloud Run, so it is outside this alert's inputs altogether. A
    total edge-to-origin outage leaves Cloud Run with fewer requests or
    none, and this alert stays silent. edge-health covers that path.
- **The two routes of 2026-10-10 count like any live route.** The owner's
  community model speed decisions add two served paths, and
  `ORIGIN_5XX_EXCLUSIONS` holds neither:
  - `/api/v1/community/model-performance` (route class
    `community_model_performance`): the public read of the twelve
    community model-performance slots. It shares community/daily's
    per-client public-read budget, so its 429 is the same limiter's. Its
    expected refusals are 4xx: `404 COMMUNITY_MODEL_PERFORMANCE_UNPUBLISHED`
    for a slot with no head (every slot until the first refresh with an
    included report), `400 BODY_INVALID` for a bad query, 405 and 429.
    Its 5xx are `503 BACKEND_STORAGE_UNAVAILABLE` (a head that fails
    verification, or a failed read) and `503 PUBLICATION_DISABLED`, as for
    community/daily; in gcp mode the edge answers the publication pre-gate
    itself, so the origin's comes only when its own control disagrees with
    the edge's mode.
  - `/api/v1/admin/performance-intake` (route class
    `admin_performance_intake`): the read-only owner view on the admin host.
    A request without the owner's identity is `403 ADMIN_REQUIRED`; a view
    the origin cannot read is `503 ADMIN_PERFORMANCE_INTAKE_UNAVAILABLE`,
    which counts.

  Neither ever answers `POSTGRES_ROUTE_NOT_PORTED`, the only code an
  exclusion may name, so no exclusion can apply to them. Since 2026-10-12
  both are also in `ORIGIN_5XX_NEVER_EXCLUDED_PATHS`, so a later exclusion
  naming either is refused (`MONITORING_5XX_EXCLUSION_PATH_FORBIDDEN`)
  whatever its code. The monitoring check pins the full never-excluded list,
  the exact excluded route classes, and that no performance-class or
  performance-intake route is excluded. The pin changes no rendered policy:
  it only narrows which exclusions the table may hold.
- **v0.x uploads answer a 4xx.** Round 12 retires v0.x uploads at the
  switch, and round 19 (2026-10-03) answers them with `d43c8f92`'s definite
  `403 TELEMETRY_TRANSPORT_BLOCKED`, not the unported 503: a v0.1 or v0.2
  envelope on `/api/v1/contributions` and a v0.1 or v0.2 format on
  `/api/v1/device/upload-authorizations` (`origin-intake-composition.mjs`,
  `upload-authorization-formats.mjs` `RETIRED_FORMAT_ANSWER`). This alert
  counts only 5xx, so the retirement's answer never enters it. The two paths stay never
  excluded all the same: every live v1 upload shares them, and an exclusion
  can key only on `routeClass`, status and code, never on the schema
  version, so excluding either would hide a live upload's 5xx. This
  resolves round 12's open question about counting v0.x 503s.
- **The scanner holds the whole query.** `scanMonitoringPrivacy` refuses a
  rendered policy that excludes by code alone, by route alone or beyond the
  table, names either guarded code, or differs in any other part from
  `originFiveXxConditions` for the service the origin request metric reads:
  operators, threshold, minimum error count, window, duration, or an extra
  or missing condition.
- **What the origin logs.** Cloud Run's request log carries the status but
  not the body's code. Its URL (`httpRequest`) is outside the privacy
  contract. The origin's own request line (CR-6, `postgres-host-dispatch.mjs`)
  carries `routeClass`, `status` and `code`, but no path. `routeClass` is the
  route id, which `matchWorkerRoute` binds one-to-one to an exact pathname.
  So each excluded path renders as its `routeClass` together with its code.
  Until CR-6's handler is on the deployed line, no such line exists. The
  exclusion then subtracts zero: those answers count as errors, so the alert
  over-pages rather than going silent.

1. Read the request log line's `routeClass` and `code` labels to find which
   route class fails.
2. A platform 5xx has no origin line. This is a cold start, an exhausted
   instance limit or a timeout: check the revision and its instance count.
3. Brake to fenced if the edge is in gcp mode and the cause is not quickly
   understood (OWN-10).

## refresh-lock-held

**Ticket.** An analytics-refresh run exited 0 with `LOCK_HELD`, so another
run held the refresh lock and this one wrote nothing. Repeated runs mean
either overlapping executions or a lock that was never released. Check for
an execution that is still running before changing the cadence.

## refresh-not-completed

**Page.** No analytics-refresh receipt with `state: complete` arrived within
the trigger's longest cadence gap plus 60 minutes. A run that lost the lock
also exits 0, so a succeeded execution does not count as a run. Check the
trigger first (scheduler-quiet), then the job's failure line (`code`), then
`LOCK_HELD`.

The production job runs four compute Workers (K-PAR-MEM) with a 24 h task
timeout. Their failure codes are closed and content-free:
`ANALYTICS_V2_REFRESH_WORKER_OUT_OF_MEMORY` (an owner outgrew even the
Workers' whole pool, after its one retry alone),
`ANALYTICS_V2_REFRESH_WORKER_HEAP_LIMIT_UNAPPLIED` or
`ANALYTICS_V2_REFRESH_WORKER_HEAP_FLAG_FORBIDDEN` (a V8 heap flag reached
the job, which would override the Workers' heap limits: check the rendered
args and `NODE_OPTIONS`), and `ANALYTICS_V2_REFRESH_WORKER_POOL_INSUFFICIENT`
(the main heap left the Workers less than the budget). A completed receipt's
`memory.workerPool` reports the pool, how many owners were retried alone
(`retriedAlone`, normally 0), the most Workers and loads at once and the
largest observed GC-callback heap sample against its limit
(`largestGcCallbackHeapPercentOfLimit`); a rising `retriedAlone` or a share near
100 % means the Workers' heap model needs recalibrating before it fails a
run.

## refresh-output-headroom

**Ticket.** One policy with one PromQL condition combines these two expressions
with `or`, read from what the refresh already logs (C-REFRESH,
`cloud-run/analytics-refresh.mjs`). Google requires a
[single condition in a PromQL alerting policy](https://docs.cloud.google.com/monitoring/promql/create-promql-alerts).
The union preserves either expression's alerting result, including when the
other has no series; thresholds, windows and the 60-second evaluation interval
remain unchanged:

- **Near budget.** Over the trigger's longest cadence gap plus 60 minutes,
  the completed receipts' output account (`memory.accountMiB`) exceeds 80 %
  of their effective output budget (`memory.effectiveOutputBudgetMiB`, the
  budget after the per-owner reclaim). Two distribution log metrics carry
  the two numbers from receipts with `status: "ok"`; the condition divides
  their sums. With one run per window this is that run's share. 80 % is a
  starting value, like round 9's resource alerts; tune it after a week of
  real runs.
- **Exceeded.** A failure line with `code: ANALYTICS_V2_OUTPUT_BUDGET_EXCEEDED`
  in the last hour. That run refused mid-run and wrote nothing, so
  refresh-not-completed also pages once its window passes. The failure line
  carries `outputAccount` (`accountMiB`, `outputBudgetMiB`).

The policy waits with the refresh trigger: it is deferred whenever
refresh-not-completed is (no cadence, or committed `PAUSED`).

What to do: read the receipt's `memory` block (`accountMiB`,
`effectiveOutputBudgetMiB`, `largestOwnerOutputMiB`, `heldInputMiB`) and
`ownersComputed`. The output budget partitions the declared old space plus
up to the historical 48 MiB young-generation allowance, less the per-owner
budget (inline only) and reserves. The inferred young generation
(`memory.youngGenerationMiB`) is 192 MiB for the inline job's
`--max-semi-space-size=64`; only its growth above 48 MiB is excluded (R19
SEMI). The Workers profile does not receive that flag. Its main heap excludes
no per-owner budget, and task-footprint sizing uses the complete heap limit.
Growth with history or roster is expected: the C-REFRESH
receipt projects the dense profile's budget to hold its planning roster for
about 641 days. The remedies are incremental refresh (decision D3, revised)
or a larger task memory profile (OWN-5), not a smaller history.

## scheduler-quiet

**Ticket.** This is the paused-too-long signal. A trigger committed `ENABLED`
made no attempt within the larger of 6 hours (the manifest's
`SCHEDULER_PAUSE_ALERT_THRESHOLD_HOURS`) and its cadence plus slack. Cloud
Scheduler has no paused-state metric, but a paused trigger makes no
attempts. Confirm with
`node scripts/gcp-infra.mjs scheduler-probe --environment=<env>` (exit 2 when
paused too long). If OPS-3 `pause-all` paused it for a rollout, finish the
rollout and run `resume-all` with that pause-all receipt.

**Decided (owner, round 11, 2026-10-02): about 25 hours for a daily
trigger.** Round 9 accepted "scheduler paused > 6 h" as a starting value.
This policy is a log-absence proxy: it fires only after the larger of
6 hours and the cadence plus 60 minutes, which is about 25 hours for a
daily trigger. The 6-hour floor binds only for a trigger that fires at
least every 5 hours. The owner accepted that delay for a daily trigger and
chose no scheduled probe job. The exact 6-hour check stays the operator's
`gcp-infra.mjs scheduler-probe` (`SCHEDULER_TRIGGER_PAUSED_TOO_LONG`), run
by hand, for example after a rollout.

## origin-lock

**Page.** An unauthenticated GET of the service's `run.app` `/api/health`
did not get exactly Google's front-end 403. The uptime check accepts only
status 403 with Google's body text. Any 2xx, a 403 from the application
(JSON with the origin marker) or any other status fails the check. This
means the service may be publicly invokable. Read its IAM policy
(`gcp-infra.mjs readback`) and remove any `allUsers` or
`allAuthenticatedUsers` member by hand. OPS-2 refuses to plan that
deletion. Then rerun `gcp-monitoring.mjs origin-lock-probe`.

## edge-health

**Page.** An unauthenticated GET of the plane's public `/api/health`,
through the Cloudflare edge, did not get exactly 200 with `"status":"ok"` in
the body. The host is production's public origin (`tibotattle.com`) or the
staging edge's (`stagingOrigin.publicOrigin`). A staging plane with no
staging edge yet renders no check, and this policy waits with
`PUBLIC_ORIGIN_UNASSIGNED`.

- **Why it exists.** In gcp mode the edge forwards public health to the
  Cloud Run origin. When the edge cannot reach the origin, it answers
  `503 EDGE_ORIGIN_UNAVAILABLE` itself, and nothing reaches Cloud Run.
  origin-5xx-ratio and origin-lock cannot see that; this check can.
- **In other modes.** The Worker answers health in worker mode, and barrier
  health answers it in fenced mode, both with 200 and status `ok`. The check
  passes there without exercising the origin. `503 EDGE_NOT_CONFIGURED`
  fails it in any mode.
- **Its own traffic.** In gcp mode each probe is a forwarded request, so the
  probes add requests to origin-5xx-ratio's counts: successes while the
  origin is healthy, and failures when the origin itself fails. The number
  per window depends on how many checker locations Cloud Monitoring uses
  (the API default, every region). Confirm it at the first readback.
- **Assumptions to confirm at the first apply.** Cloudflare's bot and rate
  rules must let Google's uptime checkers through. If they do not, the check
  fails, which is a false page, never silence.

What to do:

1. Read the public `/api/health` answer and the edge's log line:
   `edge_upstream_unavailable` with `EDGE_TOKEN_UNAVAILABLE`,
   `EDGE_UPSTREAM_TIMEOUT`, `EDGE_UPSTREAM_NETWORK` or
   `EDGE_UPSTREAM_UNMARKED`.
   [Reading edge failures](../../../../docs/runbooks/production-edge-modes.md#reading-edge-failures)
   maps each one to a cause.
2. Follow the matching row in
   [GCP brake and incidents](../../../../docs/runbooks/gcp-brake-and-incidents.md#incidents).

## sql-cpu

**Ticket.** Cloud SQL CPU utilisation has been above 80 % for 10 minutes.
Check the analytics refresh and the maintenance pass before the request
path.

## sql-memory

**Ticket.** Cloud SQL memory utilisation has been above 90 % for 10 minutes.

## sql-disk

**Ticket.** Cloud SQL disk utilisation has been above 80 % for 10 minutes.
Storage auto-resize is on (`CLOUD_SQL_POSTURE`), and a resize can never be
reverted. Find what is growing before raising `storageSizeGb` in the desired
state.

## sql-connections

**Ticket.** PostgreSQL backends have been above 80 % of the committed
`max_connections` for 10 minutes. Compare them with the desired state's
connection budget, which covers service, job and rollout overlap.

## unseen-tokens

**Ticket.** The daily K-DETECT probe (`cloud-run/unseen-token-probe.mjs`)
found model, speed, tier or plan tokens that the bundled catalog does not
name. This feeds the add-model scaffold (K-SCAFFOLD) and the catalog
manifest.

- A token that fits the v1.x wire grammar (`[A-Za-z0-9._:-]`, 1 to 64
  characters; owner decision, round 7) is **unseen**.
- Any other token is **unrecognized**: for example an ARN with `/`, an email
  address, or a name over 64 characters. It is counted and never printed.
- **The probe line lists in-grammar unseen names** (`UNSEEN_TOKEN_LISTING`
  is `plain`; owner decision, round 11). Per dimension it lists at most 50
  unseen tokens (`UNSEEN_TOKEN_LIST_LIMIT`), most records first, each with
  its record count, and counts the rest in `unseenOverflow`. It also
  carries the number of distinct unseen tokens and their records, and the
  number of unrecognized ones. Out-of-grammar strings are only counted,
  never listed. Read the probe's own log line for the names: the log metric
  extracts only the verdict.
- These names are vocabulary, not account IDs (root `AGENTS.md`;
  [decision record](../../../../docs/decisions/2026-10-02-catalog-vocabulary-plain-text.md)).
  The source job compares against the verified catalog pin, or the compiled
  catalog when the pin selects the compiled baseline. Plans, speeds and tiers
  retain the compiled wire vocabulary. A failed pin read emits a closed error
  and no verdict. The local CLI compares against the compiled catalog.
- The job definition specifies a proposed daily cadence. Deployment and
  scheduling require separate authorization. Check the deployed job and
  trigger before treating this policy as operational.

## unseen-tokens-silent

**Ticket.** The K-DETECT probe has completed no report (verdict `clear` or
`unseen`) for 26 hours. The log metric counts only lines that carry a
verdict. A failed run writes a line with `status: "failed"` and a closed
`code`, but no verdict, so a probe that fails every day shows up here as
silence. Check the job's failure lines (`code`) first, then its trigger.
