---
title: Local Data, Network, and Privacy Inventory
date: 2026-08-27
type: reference
status: maintained
last_verified_commit: 52399658
---

# Local data, network, and privacy inventory

This is the maintained technical inventory behind TiboTattle's first-run and
public privacy disclosures. It describes what the implemented app can read, what
it derives and stores, which operations use the network, and which removal
actions are intentionally separate. The baseline review commit above predates the
[2026-08-30 self-service retirement](../decisions/2026-08-30-self-service-deletion-retirement.md)
and [local cache-drop thread links](../decisions/2026-08-30-local-cache-drop-thread-links.md)
documented here. Source changes do not prove that an installed or published
artifact already contains them, or that the hosted service has been deployed.

The central rule is structural: prompts, responses, reasoning, raw commands,
credentials, private paths/filenames, emails, account names, and other free
text have no allowed destination in contribution schemas, diagnostics, or
public aggregates. Unknown fields are omitted; an input that cannot be safely
projected is refused or shown as unavailable.

## Electron sharing transition

The [accepted accountless policy](../decisions/2026-09-04-accountless-sharing-policy.md)
applies to the unified Electron workstream. Fresh installations default to
sharing; existing installations with no prior choice receive three visible
notices before activation. A persistent Settings choice enables sharing now or
keeps it off, cancelling all remaining reminders. Known off, paused and
disconnected states remain off. Uncertain or unreadable state does not enable
sharing. No social sign-in is required by this new mode.

Electron stores the policy version, destination, basis and notice timestamps
in the protected `desktop-settings/accountless-sharing-v1.json` profile record.
It distinguishes automatic activation from affirmative choice and never invents
an explicit-consent event. Classification reads metadata for a fixed set of
managed files, not their contents or provider histories. Removing every app
state marker can make a reinstall indistinguishable from a fresh installation;
an upgrade or ordinary reinstall preserving the profile preserves the choice.

The integration source connects preferences, notices, protected installation
credentials and while-open scheduling to the encrypted v1.1 upload transport.
Enrollment alone grants no upload permission: the server separately binds an
accountless owner and current versioned authorization to that installation.
Usage and quota records retain the same owner, provider/account track and
domain-generation boundaries. The accepted
[upload-only opt-out policy](../decisions/2026-09-15-opt-out-stops-future-uploads.md)
requires ordinary opt-out and device disconnect to stop future admission while
retaining accepted evidence in public calculations. They do not erase history
or restart historical work. Upload expiry has the same retention boundary.
Security containment and explicit private owner erasure are separate operations.
The [shared public sample](../decisions/2026-09-11-public-contribution-sources.md)
admits device-bound accountless v1.1 sources alongside signed-in sources. The
opt-out decision records implementation and deployment evidence; the policy
statement alone does not establish that a deployed service has been corrected.
Public counts describe contribution sources, not unique people or verified
provider accounts; separate installations can supply overlapping history.
Sealed legacy weekly snapshots retain their original cohort rules.

Only a validated production distribution manifest enables the hosted client;
development/QA packages keep it disabled. The server's separate ownership flag
also defaults to disabled. Local synthetic end-to-end tests do not establish a
deployed service or released client. The native and standalone review/consent
path described below remains compatible. Production privacy disclosures must
match the new policy before a build that sends automatically is distributed.

## Normal refresh sources

| Provider | Exact source | What is read | What is retained by TiboTattle | Network boundary | Removal/reset |
| --- | --- | --- | --- | --- | --- |
| Codex rollout metadata | Selected Codex home, normally `~/.codex/sessions` and `~/.codex/archived_sessions` | Bounded record headers and allowlisted metadata from `turn_context`, `token_count`, `thread_settings_applied`, quota/accounting, tool-outcome, lineage, and compaction-boundary records. | Typed usage/quota/tool facts, timestamps, reviewed model ids plus each usage row's declared model name when it fits the v1.x wire grammar (`[A-Za-z0-9._:-]`, 1–64 characters, case preserved; an out-of-grammar name is recorded only as out of grammar, without its text), speed/reasoning/outcome enums, local HMAC join keys, source cursors, coverage and diagnostic codes. | Local filesystem only. | TiboTattle keeps its projection separate from the Codex source files. |
| Codex configuration | `~/.codex/config.toml` | Only the top-level `service_tier` baseline used when a rollout has not yet recorded an observed speed. | Timestamped declared speed-baseline windows. An observed rollout value always wins. | Local filesystem only. | Local erase removes the derived baseline ledger; it never edits Codex config. |
| Codex selected-rollout store | `~/.codex/state_5.sqlite` | Read-only `threads.id` and `threads.rollout_path`, after owner/file/path validation, to select the physical head of a logical thread. | Only the validated selected rollout filename mapping needed during ingest. | Local filesystem only. | Local erase removes derived selection state; it never edits Codex SQLite. |
| Codex account/quota service | Local `codex app-server` subprocess using `account/read`, `account/rateLimits/read`, `account/usage/read`, and bounded update notifications | Current plan/account scope, quota windows, resets, credits-presence flags, and provider usage projection. | Sanitized quota/account observations and Keychain-HMAC account scope. No Codex authentication token is copied. | TiboTattle talks to a local subprocess. If Codex itself cannot refresh its account evidence offline, TiboTattle records the source as unavailable/stale rather than inventing continuity. | The legacy Mac app had separate controls for local erase and Keychain identity reset. |
The normal installed refresh does **not** read Claude Desktop quota history,
Claude prompt transcripts, Claude project files, or Gemini artifacts. Claude
prototype and benchmark readers remain in the source tree for development
evaluation, but the installed companion exposes no setting, route, UI, or
upload surface that enables them.

Codex history discovery also recognizes cold `.jsonl.zst` representations. On
native-Zstd-capable runtimes, bounded streaming decompression feeds the same
allowlisted metadata projection. It creates no decoded transcript files and
never edits the source tree. The physical filename remains private; durable
cursors refer to logical uncompressed byte offsets. Unsupported runtimes or
damaged histories produce explicit partial coverage. See the
[compressed-history contract](./unified-index-schema.md#compressed-codex-histories)
for runtime and resource limits.

## Model and price checks

The stable desktop companion checks the public `/catalog/v1/latest.json`
after startup and about every six hours with jitter. To verify missing
predecessors it also reads `/catalog/v1/manifest-<version>.json` on the
same HTTPS origin. These GETs send no login credentials, cookies, usage,
device identifiers, conditional cache validators or user-specific headers.
As with any HTTPS request, the serving infrastructure can see network
metadata including the source IP, request time and requested version.
Checks are independent of optional usage and performance sharing. Failures
leave the last verified catalog or the built-in data available offline.

Before activation the companion verifies the release signature, continuity,
data bounds and supported pricing rules. It uses retained eligible names to
resolve reviewed models and applies dated rates to local history. Missing
evidence stays unavailable. The catalog cannot change consent, plans,
allowances or the fields or bytes of a contribution. The loopback
`GET /api/local/catalog` exposes the active reviewed model list, coverage
and check status. See [catalog publication](../runbooks/2026-12-20-catalog-publication.md).

## Optional local integrations

| Integration | Activation | Data boundary | Persistence |
| --- | --- | --- | --- |
| Managed Claude status-line callback | Explicit standalone CLI install/repair lifecycle | Bounded JSON status input through the managed local broker; projected status/usage fields only. | Managed callback state plus provider-isolated pseudonym capability. This is not an installed-app feature. |
| Custom Codex home | User chooses a directory in Settings | It replaces the default Codex home anchor; the same fixed subpaths and allowlists apply. | Owner-only launcher setting. |
| Local cache-drop thread links | Local interactive dashboard, for recent displayed drops only | Read-only bounded `session_index.jsonl` (`id`, `thread_name`, `updated_at`) and `state_5.sqlite` (`id`, explicit `name`, worker nickname, and allowlisted source ancestry). For a `guardian_review` row only, the first bounded `session_meta` header in its selected owner-controlled session may supply its matching explicit parent UUID after source and path validation. Never uses prompt-bearing `threads.title`, first messages, or transcripts. | Names and IDs exist only in a separate `no-store`, same-origin local response and transient UI memory, reused for unchanged displayed event pairs during refresh. No snapshot/cache/report/share-card/diagnostic/contribution persistence. Clicking hands only the canonical thread UUID to the local Codex URL handler. |
| Export workspace | Explicit CLI or review flow | Only allowlisted metadata for the selected time range and sources. | Journaled workspace, chunks, manifest, and verification/deletion receipts at explicit paths. |
| Contribution preparation | Explicit review/consent flow | Closed telemetry schema; exact payload is locally reviewable before first approval. | Prepared spool/review archive and replay-safe sync state under the app state root. |

## Model performance timing in development source

Opening **Model performance** (`#performance`) or running a separately authorized
daily-performance delivery enables an independent worker
for the selected Codex home's plain `.jsonl` session and archived-session files.
This diagnostic population spans accounts on this device. It reads timestamps,
allowlisted model and speed-mode metadata, token counters, and response/turn boundaries to
reconstruct timing; raw content and raw IDs are never persisted or returned.
Compressed-only histories and missing timing remain unavailable.

Speed classification uses recorded declarations. Current preferences cannot
fill historical gaps. A per-turn tier recorded at the task boundary takes
precedence. It survives a restart before the first thread settings when the
saved context still matches the turn and its start time.

An initial same-thread settings declaration may follow `task_started` while
the only active turn is still waiting for its first output.
The declaration must identify the thread and any supplied turn ID must match.
An earlier tier, an explicit clear or output before the declaration prevents
initialization. The recorded first token must be at or after the declaration.

- A developer `additional_tools` record counts as setup when its tool list is
  well formed and any supplied thread and turn IDs agree.
- Agent messages and tool results with matching turn metadata establish output
  order without extending the measured response.
- The first usage-bearing `token_count` may confirm a single earlier receipt.
  Both the cumulative and last output and reasoning counts must match that
  receipt. Quota-only snapshots cannot erase evidence of earlier usage.

For this late declaration, conflicting IDs, concurrent turns, unreadable or
oversized records, ambiguous output, missing first-token evidence and real mode
changes leave the affected turn unknown or mixed. Independent timing
measurements and later clean turns remain usable.

Timing parser v24 replays available sources without changing
stable turn identities or timing values. Unavailable sources retain their
previous measurements with incomplete parser provenance. The same classification
determines speed groups in eligible daily performance reports. Their UTC
calendar and sharing authorization remain unchanged.

Page reads and daily-report requests renew a 60-second lease. Discovery is capped at 50,000 entries;
scan passes target at most 32 MiB or 750 ms, checking between chunks of at most
4 MiB of reads per source divided among the active timing stores. It
pauses 250 ms during history collection and five seconds after catching up.
The worker checkpoints each store independently, finishes an explicitly
requested history pass, and then stops after the idle lease expires.
The supplement observes only allowlisted activity kinds and scalar counters;
unknown activity, tools, steering, ambiguous tokens, or incomplete evidence
excludes a turn. Full-turn duration includes initial waiting; TTFT is never
subtracted. Output speed uses response timing when available, otherwise an eligible
supplemental full-turn estimate. Each turn is counted once; the display discloses
the fallback count and its inclusion of initial waiting. It does not feed accounting.
Only the separately authorized performance scheduler can project and send its
content-free daily histograms; opening the page does not grant sharing consent.
Its owner-only retry files carry report days, closed outcomes and pacing
metadata, scoped to the authorized device and destination. Deleting the
private companion state also removes those files. A device replacement
cannot inherit the prior device's retry days.
Failures preserve saved evidence with its stale or unavailable state.
On Windows, access requires the protected-state adapter. See the
[platform qualification record](platform-support.md#windows) for installed evidence.

## Installed local state

Electron keeps analysis data in `companion-state` and preferences in
`desktop-settings` under its private user data directory. On macOS the
[installed index](../runbooks/unified-index-recovery.md#1-freeze-the-writer)
is under `~/Library/Application Support/TiboTattle/companion-state`.
`~/Library/Application Support/Usage Monitor` belongs to the older native
Mac app. Preserve both locations and migration backups during recovery.

| State | Purpose | Retention behavior |
| --- | --- | --- |
| `local-unified-index-v1.sqlite` plus device salt and `local-unified-index-model-token-epoch-v1` | Canonical replay-safe Codex usage/quota/tool projection and source provenance. The owner-only epoch file beside the salt holds only this installation's model-name pass-through day, the first day whose contributed usage may carry unreviewed model names as plain text. | Accumulates locally; the 30-day UI horizon is not retention. The epoch file is created once from the published index value and never rewritten; keep it with the salt. |
| `private/catalog-manifests-v1.json`, `private/catalog-feed-state-v1.json` | Signed active, candidate and scheduled catalogs, one optional signed checkpoint for a long update, retry and quarantine state, timestamps and counters. | Owner-only bounded files. Every restart rechecks held signatures. Unknown state versions remain untouched. |
| `inference-timing-v2/source-<Codex-home digest>/catalog-local-v1/` | Separate local timing rows for newly reviewed identities, with version and digest. Never used to prepare shared performance reports. | Bounded replay from retained logs, keeping the existing performance stores and reporting formats intact. |
| `inference-timing-v2/model-performance-snapshot.json` | At most twelve default UTC period/mode and twelve requested calendar/window completed timing projections, fixed model IDs, a validated IANA time zone, and numeric bins; 4 MiB owner-only, schema/digest-checked v6 envelope bound to the configured Codex source. Cache keys include period, speed mode, calendar and any exact end instant. | Uses the same atomic snapshot transport as Overview. Earlier receipts, including UTC-only v5 projections, are preserved and refused until reconstruction from retained timing rows produces a v6 replacement; they are never relabeled as local-calendar data. Unknown and mixed-mode turns are excluded from all selectable modes. Restored measurements keep their observation date while background scanning runs or fails; incomplete scans cannot replace them. First result saves immediately, then hourly, with latest completed results flushed on clean shutdown. |
| `inference-timing-v2/source-<Codex-home digest>/timing-experiment.sqlite` (development source) | Separate owner-only timing sidecar: one row per completed turn, counts/durations/coverage, local HMAC keys, source cursors and bounded pending state. No raw content or IDs. | Maximum 256 MiB per selected source; parser method 2 and SQLite user version 6. The forward migration retains existing TPS/TTFT, adds nullable completion/mode fields and source revision counters, and fences older writers. The legacy unscoped sidecar is preserved without reading or migrating its unknown source provenance; first use rebuilds measurements from retained source logs. Incompatible stores, including version 1, are preserved and refused. Display periods do not delete evidence or migrate the accounting index. |
| `inference-timing-v2/source-<Codex-home digest>/tool-free-v1/timing-experiment.sqlite` (development source) | Independent supplement for reconciled single-response turns without tools, plus its own source cursors and bounded scalar pending state. Shares the original private timing correlation key for local joins only. | Maximum 256 MiB; parser method 3 and SQLite user version 7. Its forward migration preserves previous supplement measurements and fences older writers; the original primary store remains separate. An incompatible or unavailable supplement does not hide original measurements. |
| `local-collector-state-v1.sqlite` | App-server quota observations, checkpoints, dedupe, locks, and replay-safe collector state. | Accumulates until explicit local erase or a reviewed migration/retention workflow. |
| `private/` settings/handoff state | Automatic/incremental contribution settings, bounded OAuth restart handle, fast-mode preference, and speed baselines. | Settings persist; the OAuth handle expires and is bounded. |
| Prepared contribution/review directories and queue | Exact local review, delivery, retry, and audit state. | Retained for replay-safe completion, explicit cleanup, or local erase. |
| Diagnostics log | Fixed error/status codes and opaque support references. | Bounded, content-free local diagnostics only. |
| Electron crash capture (macOS opt-in) | Native Crashpad dumps under Electron's user-data directory, separate from the content-free doctor report. Dumps may contain process memory and private data. | Off by default; stored locally only after an explicit preference change and subsequent launch. TiboTattle does not upload or automatically erase dumps. |
| Offline private crash-evidence export (explicit CLI action) | Bounded copies of matching Apple crash reports and local companion diagnostic log generations; Crashpad dumps only with a second explicit flag. Originals can contain private paths, text, and process memory. | New owner-only directory chosen by the user, outside the source checkout. No automatic upload, issue attachment, or deletion of originals; a private handoff requires a separate owner decision. |
| Legacy native Mac WebKit website data | Loopback dashboard session/local storage and short-lived hosted web session state. | Cleared by **Erase local data**; provider pages use the system browser. |

The derived accounting cache inside collector state uses compact JSON with a
128 MiB publication and child-result transport ceiling. Existing pretty-printed
caches remain readable without migration; observation values, source records,
checkpoint hashes and export serialization are unchanged. The selected-plan
comparison retains its separate 100,000-row and 4 MiB limits, the retained
dashboard snapshot retains its 16 MiB limit, and rebuild RSS limits remain
independent. These resource bounds do not authorize history deletion.

The standalone CLI/developer default uses the platform-specific
`app-usagemonitor` state directory. Check the selected runtime and state
root before using a source command to diagnose an installed app.

## Keychain and credential state

TiboTattle keeps separate credential capabilities for:

- export/contribution pseudonym identity;
- current account observation pseudonymity;
- the paired contribution-device credential.

The optional managed Claude callback has its own standalone CLI/local-review
pseudonym capability. It is not exposed by the native app.

These installed-app capabilities are served to the companion through the signed
native Keychain broker. A content-free binding/renewal record lives under Application
Support; it is not the credential. Keys are intentionally separate so one
identity namespace cannot be joined to another by accident.

The [silent native migration decision](../decisions/2026-08-31-silent-keychain-migration.md)
records the retired AppKit shell's compatibility helper for existing legacy
keys. That helper authenticated its native parent, accepted fixed capabilities,
and passed the unchanged value over a private descriptor for app-owned storage
and exact readback. The legacy recovery copy was retained during migration.
Automatic attempts could not open a Keychain prompt; the older shell's separate,
explained approval could allow an interactive read. Its explicit credential
reset and synthetic qualification are historical native evidence, not current
Electron recovery controls or installed-upgrade proof.

Current Electron has no credential migration approval entrypoint. Its
noninteractive adapter preserves a legacy credential and blocks the affected
path when migration is required. A required startup credential blocks before
Settings and reports `SECURE_STORAGE_MIGRATION_REQUIRED`; quit and contact
support with that code. Preserve the legacy credential and app data; do not
delete or reset credentials or app data. Retry only repeats the silent readiness
check, and reinstalling this release does not perform a credential migration.

The Electron macOS production source serves the four legacy broker capabilities
through its signed main process and the inherited FD4 channel. A fifth,
separate installation credential supports accountless sharing. Its native
capability cannot be selected through FD4: the main process exposes only the
closed accountless operations over the owned companion's private FD3 channel.
Secret bytes never enter renderer IPC, local HTTP responses or diagnostics.

That accountless credential uses the noninteractive native Keychain adapter,
with create-if-missing and exact-value deletion as its only mutations. Existing
encrypted Electron credential files are inspected without decryption. A present
legacy ciphertext requires explicit recovery and is preserved; an unreadable
store never becomes permission to create a replacement identity. The sharing
page reports recovery while local analysis remains available. These are source
and synthetic-test contracts; signed installation continuity and prompt-free
first use still require qualification on the actual candidate.

The older native Mac app offered **Reset identity and device** separately
from local erase. Electron has neither recovery button. If Keychain access
fails, [preserve state and diagnose access](../../SUPPORT.md#safe-recovery-boundary).
A locked Keychain alone does not indicate a corrupt credential.

## Optional hosted contribution

In the released native and standalone flow, contribution is off until the
person completes the review, identity, consent,
and pairing flow. A contribution can include closed-schema derived fields such
as:

- opaque participant/session/event pseudonyms and schema versions;
- provider/plan/model families and observed speed/reasoning categories;
- timestamps, token counts, standard API-price-equivalent cost, quota windows,
  resets, coverage, and fixed diagnostic/outcome codes; and
- source/provenance versions needed for replay, deduplication, and correction.

Model names are vocabulary, not account identifiers
([decision](../decisions/2026-10-02-catalog-vocabulary-plain-text.md)). For
usage on or after an installation's recorded model-name pass-through day, the
v1.x usage records carry each model label as plain text, exactly as Codex
reported it, when it fits the wire grammar (`[A-Za-z0-9._:-]`, 1–64
characters). This includes models TiboTattle has not reviewed and names chosen
for a custom provider or deployment. A name outside that grammar, or one that
trips the contract's privacy canary or a v1.0 forbidden transport value, is
shared only as `unrecognized`. Only an exact compiled catalog id is shared
with a reviewed provider; other names carry provider `unknown`. Usage before
the pass-through day keeps its earlier reviewed id or `unknown`. On the production v1.2 path, analytics check
the stored name against the reviewed catalog after resolving duplicates.
An unreviewed name is withheld from the public model breakdown. A literal
`unknown` has no name to look up. Recovering it needs new evidence from the
original device and a successful correction.

It excludes prompts, responses, reasoning text, commands, repository/file
paths, URLs, credentials, emails, account names, raw local account identifiers,
and arbitrary metadata. Canonical schemas and mirror ownership are listed in
[`schema-contracts.md`](./schema-contracts.md).

The [hosted service](https://tibotattle.com/privacy#hosting) uses Cloudflare
for the edge, site and updates. The Google Cloud origin stores accepted
contributions and derived results in Cloud SQL for PostgreSQL and encrypted
objects in Cloud Storage. The former D1 and R2 contribution stores are frozen.
The D1-backed Worker still has its own local tests and recovery procedures.

Public daily
activity totals and allowance estimates have no minimum account count or
per-account cap. The owner explicitly approved plan/model dollar estimates
and supporting account/fit counts even for one account. Such small samples can
reveal a contributor's estimated capacity despite omitting identifiers; they
are not anonymous. Plan/model comparisons use closed UTC dates, complete
source-authorized caches and qualified evidence; missing or unstable estimates
remain gaps. Only the older sealed weekly snapshot contract applies its own
delay, minimum-account threshold, caps and rounding. Its guarantees are not
weakened or attributed to the daily view.

The D1-backed calculator also keeps a per-participant dirty-work queue,
one restartable captured publication generation, its selected fit/model cache
payloads, and one preparation-counter row (migrations 0054–0056). These add no
uploaded fields or raw session content. Participant deletion cascades captured
membership and queued work; consent, erasure and source-policy invalidations
immediately fence reading and promotion. Ordinary uploads can leave an
authorized saved graph visible while the successor is prepared. Completed
captures are retired in bounded pages when superseded; their generation date
does not represent the latest live input revision. Preparation counters contain
only aggregate derived ledger counts, not participant identifiers.

Stable pseudonyms and identity reattachment permit longitudinal linkage.
Content-free, pseudonymous contribution is not anonymous data.

### Account/plan attribution successor (staged)

The source includes a closed v1.1 successor, disabled for new writes by default
until a separately authorized hosted cutover. Its additional fields are account
basis, a purpose-separated account pseudonym or null, plan basis/type, and an
opaque plan-era pseudonym or null. The exact field inventory and derived sample
must be reviewed; an explicit hosted-session consent grant and local approval
bind the new schema, field dictionary, privacy contract and destination. Existing
consent, pairing or an app update alone does not authorize these fields.

The derivation reuses a leased existing account-observation root. It binds to
the canonical destination and authenticated enrollment namespace, never creates
a missing root during export, and makes no cross-device identity claim. Missing
root/history proof leaves attribution unknown without dropping raw local usage.
Current quota capture is bracketed by compatible account reads; logout, read
failure and disagreement clear provisional markers. Markers cannot tag history
before capture and are not upgraded to exact source proof.

Day chunks remain staged until one complete replacement domain passes source,
occurrence and base-accounting compatibility checks. Old accepted data remains
stored; a partial replacement cannot become a hybrid primary. Immutable consent
grants, enrollment bindings, staged chunks and active domains participate in the
existing owner-erasure/restore boundaries. Device disconnect retains accepted
history; format rollback changes upload admission only, not the selected data.
No account/era pseudonyms or finer account cells are added to public aggregates.

An owner-only progress file beside the local index preserves interrupted
replacement uploads. Its closed, at-most-1-MiB payload contains day/manifest
digests and control fingerprints, never credentials, root bytes, account
markers or raw provider identifiers. Loss of this file can require revalidation
and retry, but it does not erase local evidence or accepted hosted history.

Accepted v0.2 history keeps its existing analytical source. Until a compatible
replacement adapter exists, this history blocks the stronger-format upgrade
before consent or admission-floor changes; disjoint dates do not make it safe
to hide the old source. No local or hosted history is deleted by this refusal.

### Continuity successor and daily performance (source implementation)

V1.2 adds nullable turn-start/preceding-compaction bits, ordering among events
with the same session and timestamp, and reported five-minute/one-hour cache
write subdivisions. Unknown evidence stays null. The subdivisions reconcile to
the existing cache-write total and never add usage. Continuity before the
server-issued activation instant remains unreported. Current cache calculations
remain unchanged. Social sharing requires an exact new field review, hosted
grant and local approval; accountless sharing negotiates a distinct policy grant
while respecting the existing durable opt-out. Legacy clients retain their own
closed contracts. Installing the source does not activate the hosted runtime.

The separately authorized performance stream contains daily distributions and
counts by provider, model, reasoning effort, measurement method, event-time
speed mode/evidence source and API tier. It covers eligible TPS, first-token
time and complete-turn duration, including tool waits where qualified. Missing
measurements remain unavailable. It sends fixed histogram counts and bounded
integer summaries, not turn identifiers, prompts, responses or timestamps for
individual turns. Compatible reports are pooled as reported samples: ordinary
retry/revision deduplication does not remove copied history across devices.

Usage and performance have separate capabilities, consent/policy tuples,
progress, retry and storage state. Usage authorization never grants performance
permission. Performance delivery and application composition are still qualified
independently in the [implementation plan](../plans/2026-09-20-turn-boundary-telemetry-plan.md).
The source includes owner erasure for both streams and a typed restore role that
preserves grants, report revisions and correction history. Populated synthetic
restore/erasure checks do not establish a production migration or deletion-ledger
reconciliation. Opt-out stops future uploads and retains accepted history.

## Network destinations

| Destination | When used | Data sent |
| --- | --- | --- |
| `https://tibotattle.com` | Public community reads, hosted identity/session, optional contribution, participant export, device disconnect, app compatibility/preflight. | Route-specific closed requests; contribution requires consent and one-use/device authority. No self-service hosted deletion. |
| `https://admin.tibotattle.com` | Owner operations only, including explicitly targeted participant erasure. | Cloudflare Access owner assertion and bounded admin reads/actions with CSRF on mutations. The app is not an admin client. |
| `https://updates.tibotattle.com/appcast.xml` | Sparkle update checks. | Standard update request metadata; the signed appcast declares the artifact. |
| Legacy Google or Apple identity endpoints | A legacy client starts hosted sign-in in the system browser; the shared dashboard has no sign-in controls. | Provider-controlled sign-in. The provider callback goes to TiboTattle's Worker, not loopback. |
| Artifact URL from the verified appcast | User/automatic updater downloads an update. | Standard artifact request; signature, length, and digest/provenance gates remain separate. |

The loopback companion is not a general proxy. It forwards only fixed routes
and bounded headers listed in [`api-surface.md`](./api-surface.md).

## Hosted lifetimes and deletion behavior

For the Google Cloud service, see the [hosted retention notice](https://tibotattle.com/privacy#retention-deletion)
and [offline owner erasure decision](../decisions/2026-09-26-append-only-contributions.md).
Disabling sharing stops future uploads and preserves previously accepted data.

The following lifetimes, export capabilities and erasure procedure apply to
**the D1-backed Worker**. They describe its source contracts only.

| Data/control | Current lifetime |
| --- | --- |
| Web session | 30 minutes |
| One-use upload authorization | 5 minutes |
| Device pairing claim | 10 minutes |
| Paired social device credential | 30 days, silently renewable by the same valid device |
| Accountless enrollment and derived upload authority | 30-day lease. Same-secret authenticated renewal extends the same active installation graph within seven days of expiry or after an offline period. Revoked or erased authority cannot renew; no replacement identity is created. |
| Hosted identity authorization handoff | 10 minutes |
| Completed identity-result delivery window | 5 minutes |
| Sign-in admission rows | 24 hours |
| Identity re-enrollment cooldown | 30 days |
| Deletion tombstone | 400 days in source, to suppress erased participant data after restore replay; not a verified production backup/retention guarantee |
| Sampled admin diagnostics | 30 days |
| Contribution quarantine age deletion | Disabled in current source; private owner erasure and orphan reconciliation remain separate operations |

There is no blanket short time-based retention promise for accepted
contribution/aggregate evidence in current source. Participant capabilities
retain hosted export and device revoke/disconnect, but neither whole-account
nor individual-contribution self-service deletion is available. Disconnecting
does not shorten retention or remove previously accepted data.

Private owner erasure fences uploads, withdraws affected aggregates, records an
independently verified deletion tombstone and identity cooldown, removes owned
R2 objects, and completes participant database removal. Immutable aggregate
revisions may remain withdrawn; replacement publication must exclude the erased
participant. A tombstone, cooldown, or content-free operational audit is not
removed merely because the participant's data has been erased. Local history,
provider-side sign-in records, and provider source files are separate.

The deletion ledger must still suppress erased data after backup restore.
For tombstoned participants, restore replay claims only active rows or
interrupted restores with a null deletion fence; it must not take over
non-null owner/legacy erasures. A busy restore is finished/retried by
maintenance, not a concurrent owner erasure; final removal must still match
the restore or owner fence.
The actual production backup/restore horizon and infrastructure log/object
policies require independent verification; the constants above do not
establish them.
This retirement adds no migration, retention change, or tombstone removal.
See [production operations](../runbooks/production-operations.md#private-owner-participant-erasure)
for the protected procedure and [SUPPORT.md](../../SUPPORT.md#hosted-history-and-privacy-requests)
for the privacy-request intake boundary. Retiring a control is not a conclusion
about applicable privacy rights or how a particular request should be resolved.

## Separate deletion actions

| Action | Removes | Does not remove |
| --- | --- | --- |
| **Erase local data** (legacy native Mac app) | Moves the native app's Application Support state root to Trash and clears TiboTattle WebKit data. | Provider source files, Keychain capabilities, or hosted data. |
| **Reset identity and device** (legacy native Mac app) | Reviewed TiboTattle Keychain capabilities plus their associated local binding/app state. | General local analysis state unless the reset contract explicitly reports it; hosted contribution records. |
| **Disconnect this Mac** (legacy backend contract) | Hosted authority for this device plus its local device credential/binding; pauses delivery. | Other devices, hosted participant data, or local analysis. |
| Private owner participant erasure (D1-backed Worker) | Hosted participant/account, contribution, session, and device state through the protected pipeline; affected aggregates are withdrawn/rebuilt. | Local analysis, provider source files, retained safeguards/audit, or immutable withdrawn aggregate revisions. |
| Ordinary app/Homebrew uninstall | Application binaries. | By design, local state and Keychain survive ordinary uninstall. |
| Homebrew `--zap` | [Listed native Mac app data and preferences](../decisions/2026-08-15-homebrew-distribution-and-macos-support.md#uninstall-and-data-boundary). | Electron profile, migration backups, `~/.codex`, Keychain identities and hosted data. |

To stop accountless delivery in Electron, [turn off sharing](../user-guide.md#stop-sharing-on-this-device).
The shared dashboard has no legacy disconnect or hosted erasure controls.
Do not manually delete the only local index as a repair technique; follow
[`../runbooks/unified-index-recovery.md`](../runbooks/unified-index-recovery.md).

## Coverage and uncertainty

- Missing, inaccessible, stale, partial, or unattributed evidence is shown as
  such; it is not converted to zero.
- A provider quota snapshot is provider-reported status, not proof of billing
  semantics or a guaranteed future allowance.
- Standard API prices are a comparison normalization, not subscription billing.
- A 30-day chart is a display window, not proof that older local data was
  deleted.
- Public aggregates do not prove a specific person's contribution, account,
  device, plan, or activity.

## Updating this inventory

Any shipping source reader, subprocess RPC, local store, Keychain item, network
destination, contribution field, retention constant, or erase/uninstall
behavior must update this file, the public privacy page, localized first-run
and refresh disclosure, and source-backed privacy tests in the same change.
Obsolete privacy documents should be deleted once this maintained inventory
supersedes them; retaining contradictory consent boundaries is a product bug.

## Projects and threads local display

Owner-approved on 2026-09-08. The local reporting API can read canonical typed
usage identities/counts and explicit `cwd` from `session_meta`, `turn_context`
and `thread_settings_applied.thread_settings` through the existing
bounded source reader. The same reader can qualify status-only quota records
against canonical all-null rows; it never adds token usage. Reads stop at the
indexed prefix, including when the stable reader accepts append-only growth.
The initial session directory applies until a later explicit directory update.
Sparse settings preserve the observed directory; malformed changes invalidate it.
Later observations never backfill earlier usage.
The owner approved Codex title fallbacks for this local view on 2026-09-08.
Explicit session-index names and saved names take precedence. Titles are bounded
to 512 characters inside SQLite before reaching JavaScript; whitespace is
normalized and control-containing values are rejected. Titles can include opening
message text, but are never exported, uploaded or persisted by this feature.
No transcript or response bodies are read. The cache-drop tables and ancestry
reader retain their title-free contract. A bounded local Git lookup groups worktrees
and clones with the same normalized origin. An owner-controlled, read-only SQLite
snapshot may read up to 25,000 rows of `cwd` and `git_origin_url`, each bounded to
4,096 characters and UTF-8 bytes. Credentials, query strings and fragments are
removed from recognized network origins. Unambiguous retained origins recover
repository identity only for missing folders; existing non-Git folders override
stale hints. Conflicting hints stay unresolved. Raw origins remain transient and
never reach the browser, index, export or telemetry. Folders without identifiable
repositories share Non-project tasks; missing source context stays Unassigned.
Display labels and
basenames are transient display decoration. No raw path, name or project handle
is written to the index, exports, diagnostics, contributions or browser storage.
Explicit collaboration parent links are read in a bounded local metadata pass
to group subworkers into primary-thread families. Cycles and unresolved ancestry
remain separate; names and title policy are independent of this grouping.
Name search is submitted only to the loopback query route in a bounded POST
body, never a URL. It may read up to 25,000 selected task identities through the
same approved name/title reader; ordinary visible-row enrichment remains capped
at 160. A lazily built search lookup stores normalized names only in private
memory, limited to 75,000 project/task entries and 16 MiB of normalized text per
report. It expires or is evicted with the report. Search matches are applied
before pagination and family/project summation, preserving global share
denominators. Neither search text nor the lookup is serialized, exported or
uploaded. Refreshing creates a new lookup when names need to be reread.
Interactive attribution reports are immutable and expire after five minutes without
a query or lease renewal, with at most two addressable reports per process. Two
additional last-completed reports may remain in memory for reload continuity;
search indices are not retained with them. A separate `work-usage-snapshot.json`
stores at most four completed period/scope projections in a 16 MiB owner-only,
digest-checked envelope. Project/worktree/thread handles are replaced by anonymous
snapshot-local aliases before writing; names, raw UUIDs, paths, display metadata
and search text are absent. Requests match a hashed period/scope key and configured
source binding; an explicit `endAt` additionally requires the exact saved window. Restored figures retain their original interval and observation
time and stay read-only while a separate refresh job runs. On companion restart,
labels explicitly remain anonymous until live enrichment completes. When the
shared reporting end advances within the same period, the view can keep the dated
previous figures visible while fetching the exact new window; those figures
never become the new query's source, cursor or cache entry. Failed,
cancelled or partial builds preserve the last completed result; an authoritative
empty result replaces it. The visible Projects &
threads page renews its lease every minute through a closed, content-free
`touch` request containing only the schema, action and snapshot handle. This
performs no aggregation, enrichment or source scan, stops when the page is hidden
or destroyed, and does not extend the separate worker cache lifetime. Returning
to an expired report automatically obtains a new snapshot. A serial local projection worker
may reuse extracted workspace observations and quota-status offsets in private
memory across refreshes, under a 32 MiB estimated payload budget and a 25,000-source
limit. It holds no database connection between jobs. The cache is scoped to one
index/home/secret configuration and disappears on abort, worker failure, shutdown or
five minutes of worker inactivity. Changed indexed prefixes are reread; absent
or rejected sources are evicted. Each hit still verifies the retained source,
and Git mappings and ancestry are resolved afresh. This cache is not serialized,
exported or returned to the browser. Retained-source loss yields Unassigned because there is no usage-bound directory
to associate with a current or retained repository identity. This is independent of token-count
and event-time API-price coverage. See the
[implementation plan](../plans/2026-09-08-thread-project-usage-implementation.md)
for the preview's bounds and qualification status.
