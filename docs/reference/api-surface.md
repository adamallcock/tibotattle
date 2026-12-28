---
title: API and Integration Surface
date: 2026-08-27
type: reference
status: maintained
last_verified_commit: 52399658
---

# API and integration surface

This is the maintained inventory of TiboTattle's callable boundaries. Route
method and authority metadata is checked against source by
`test/api-surface-reference.test.js`; descriptions explain the trust and
storage effects that the registry alone cannot express.

This document is an implementation reference, not permission to deploy, call
protected production endpoints, or use private data. Production writes,
migrations, appcast publication, and admin operations remain owner-authorized
actions.

## Authority vocabulary

| Authority | Meaning |
| --- | --- |
| Public | No participant credential; bounded admission and publication controls can still apply. |
| Enrollment | Same-origin enrollment plus the configured identity or invitation proof. |
| Accountless enrollment | Native installation enrollment proof with a bounded device-hash body and no ambient participant/session authority. |
| Accountless ownership | Device-secret proof against an active versioned installation enrollment; no session, social identity or pairing. |
| Handoff | Short-lived, state-bound hosted identity handoff; provider callbacks terminate at the Worker. |
| Session | Secure, HTTP-only participant session cookie and CSRF on mutations. |
| Device | Rotating device bearer stored by the native app in the platform credential store. |
| Upload | One-use upload authorization bound to a session or device. |
| Pairing code | Short-lived claim code created by an authenticated participant session. |
| Admin | Cloudflare Access assertion, configured owner identity, and revision/CSRF controls where applicable. |
| Operator | Separate owner-held release credential; never exposed to the public app. |
| Loopback read | Loopback peer, exact Host header, fixed path, and no arbitrary proxying. |
| Loopback mutation | Loopback read controls plus same-origin and route-specific token/review checks. |

## Hosted Worker route inventory

The source authority is `apps/worker/src/route-registry.ts`; the handlers in
`apps/worker/src/index.ts` enforce the declared methods and credentials. The
Worker rejects unknown `/api/` paths instead of falling through to the static
site.

| Method | Path | Caller | Authority | Storage or network effect | Owner |
| --- | --- | --- | --- | --- | --- |
| all | `/.well-known/apple-developer-domain-association.txt` | Legacy crawler | None | Always returns 404 so the SPA cannot masquerade as configuration. | Worker |
| `GET` | `/api/health` | App and operator probes | Public | Reads D1, deletion ledger, R2, controls and contract configuration; ingress-budget probing persists its lease housekeeping. A source-bound temporary migration fence serves storage-free liveness with `storageQualified: false`. | Worker operations |
| `GET` | `/api/ready` | Deployment probes | Public | Reads lifecycle, retention, reconciliation, and rebuild readiness; no mutation. | Worker operations |
| `POST` | `/api/v1/enroll` | Website or loopback relay | Enrollment | Validates identity/consent, creates or reattaches a D1 participant, and may bootstrap a device pairing. | Identity and contribution |
| `POST` | `/api/v1/accountless/enrollment` | Native installation | Accountless enrollment | When the separately configured accountless enrollment gate is enabled, atomically records one versioned enrollment-only ledger row keyed by device ID and a 256-bit device-secret hash. It creates no participant, session, pairing, device credential, upload authority, identity link, or community eligibility. | Accountless enrollment pilot |
| `POST` | `/api/v1/accountless/ownership` | Native installation | Accountless ownership | With accountless ownership enabled, proves the enrolled device secret and atomically creates one installation owner, credential and versioned v1.1 upload authorization, or returns the same existing receipt. Rejects ambient sessions and revoked/expired enrollment; creates no social consent or public-fit eligibility. | Accountless contribution |
| `POST` | `/api/v1/accountless/renewal` | Native installation | Accountless ownership | Proves the same installation secret and renews only its active, policy-matched owner graph near or after lease expiry. Preserves identity and upload receipts; rejects revoked, erased or inconsistent state. | Accountless contribution |
| `POST` | `/api/v1/internal/release/appcast` | Release publisher | Operator | Authenticated conditional appcast write to R2 with nonce/replay state in D1. | Release operations |
| `POST` | `/api/v1/identity/google/start` | Website or loopback relay | Handoff | Creates a short-lived D1 handoff and returns the Google authorization URL. | Hosted identity |
| `GET` | `/api/v1/identity/google/callback` | Google | Handoff | Exchanges the provider code, verifies identity, and completes the bounded D1 handoff. | Hosted identity |
| `POST` | `/api/v1/identity/google/result` | Initiating client | Handoff | Reads/delivers the state-and-verifier-bound result; proof is later consumed by enrollment. | Hosted identity |
| `POST` | `/api/v1/identity/apple/start` | Website or loopback relay | Handoff | Creates a nonce-bound D1 handoff and returns the Apple authorization URL. | Hosted identity |
| `POST` | `/api/v1/identity/apple/callback` | Apple form post | Handoff | Exchanges and verifies the provider response, then completes the bounded D1 handoff. | Hosted identity |
| `POST` | `/api/v1/identity/apple/result` | Initiating client | Handoff | Reads/delivers the state-and-verifier-bound result. | Hosted identity |
| `GET` | `/api/v1/session` | Website or loopback relay | Session | Reads the current participant session and CSRF projection. | Participant account |
| `POST` | `/api/v1/logout` | Website or loopback relay | Session | Revokes/clears the current web session. | Participant account |
| `GET` | `/api/v1/admin/overview` | Admin application | Admin | Reads bounded operational, distribution, lifecycle, sampled error evidence, and optional failure-isolated reconstruction progress. Refresh never advances calculation. | Operations |
| `GET` | `/api/v1/admin/metrics/history` | Admin application | Admin | Reads bounded operational history. | Operations |
| `GET` | `/api/v1/admin/database-health` | Admin application | Admin | Checks each API-bound D1 role with one constant read; partial failures, latency and size metadata only. | Operations |
| `GET` | `/api/v1/admin/reconstruction-progress` | Admin application | Admin | Reads bounded refresh-generation and historical-completion metadata; never advances calculation. | Operations |
| `GET` | `/api/v1/admin/community/allowance-preview` | Admin application | Admin | Reads unpublished allowance-fit previews; does not publish. | Operations |
| `POST` | `/api/v1/admin/action` | Owner/admin application | Admin | Collection controls, maintenance, and distribution actions; explicit participant erasure uses the existing maintenance action with auditable D1/R2 effects. | Operations |
| `GET` | `/api/v1/admin/performance-intake` | Admin application | Admin | Read-only, content-free performance-intake view (`admin-performance-intake-v0.1`): runtime state, grants, reports, dictionary mix, refusals and publication status; no activation control. The D1 Worker answers `503 ADMIN_PERFORMANCE_INTAKE_UNAVAILABLE`. | Operations |
| `POST` | `/api/v1/me/security-reset` | Participant browser | Session | Rotates session/recovery state and invalidates affected credentials. | Participant account |
| `POST` | `/api/v1/me/device-pairings` | Participant browser | Session | Creates a bounded device-pairing claim in D1. | Device lifecycle |
| `POST` | `/api/v1/device-pairings/claim` | Native app | Pairing code | Claims the pairing and returns the device credential once. | Device lifecycle |
| `POST` | `/api/v1/device/upload-authorizations` | Native app | Device | Creates a one-use upload authorization for a paired device. | Contribution |
| `POST` | `/api/v1/device/disconnect` | Native app | Device | Revokes the current device and stops its hosted upload authority. | Device lifecycle |
| `POST` | `/api/v1/device/credential/renew` | Native app | Device | Rotates the same device credential without creating a new device slot. | Device lifecycle |
| `GET` | `/api/v1/device/sync/state` | Native app | Device | Reads the device's v1 incremental cursor/admission state. | Contribution sync |
| `GET` | `/api/v1/device/sync/manifest` | Native app | Device | Reads a bounded date-range manifest of accepted incremental chunks. | Contribution sync |
| `GET` | `/api/v1/device/sync-capabilities` | Native app | Device | Reads accepted formats, exact v1.1 grant, write floor/revision and authenticated enrollment/destination binding; never creates consent. | Contribution sync |
| `GET` | `/api/v1/device/sync-capabilities-v1.2` | Contribution client | Device | Read independent successor lifecycle, exact consent and server-issued activation instant; never grant authority. | Contribution telemetry |
| `POST` | `/api/v1/me/device-telemetry-v12-consents` | Contribution client | Session | Grant the exact v1.2 contract for one reviewed device. | Contribution telemetry |
| `GET`, `POST` | `/api/v1/device/telemetry/v1.2/day-manifests` | Contribution client | Device | Read or register bounded immutable successor manifests and staged chunk receipts. On the GCP origin a day later than the server's UTC day plus one is `429 TELEMETRY_DAY_NOT_YET_ADMISSIBLE` with `retry-after`, as is its chunk on `/api/v1/contributions`. | Contribution telemetry |
| `POST` | `/api/v1/me/telemetry-v12/domain-predecessor` | Contribution client | Device | Pin a complete predecessor. A compatible origin advertises `x-tibotattle-sync-plan: v1` and accepts an authenticated plan request bound to the complete device vector. A full plan binds the discovery fingerprint and ordered day digest. The origin rechecks the device’s registrations under lock before committing. | Contribution telemetry |
| `POST` | `/api/v1/me/telemetry-v12/domain-activate` | Contribution client | Device | Prove and activate exactly the requested domain under its pinned predecessor. A negotiated `409` with `x-tibotattle-sync-hold: rekey` leaves the proposed history unacknowledged. | Contribution telemetry |
| `POST` | `/api/v1/accountless/telemetry-v1.2-authorization` | Contribution client | Device | Record the independent accountless successor policy for the current enrollment and device. | Contribution telemetry |
| `POST` | `/api/v1/accountless/telemetry-performance-authorization` | Contribution client | Device | Record the independent accountless performance policy for the current enrollment and device. | Contribution telemetry |
| `GET` | `/api/v1/device/telemetry/performance/capabilities` | Contribution client | Device | Read the separate daily-performance capability and authorization. | Contribution telemetry |
| `POST` | `/api/v1/me/device-telemetry-performance-consents` | Contribution client | Session | Grant separate performance consent to a reviewed device. | Contribution telemetry |
| `GET`, `POST` | `/api/v1/device/telemetry/performance/reports` | Contribution client | Device | Read bounded report revisions or admit an encrypted daily histogram report; preserve ordinary replay and replacement semantics. | Contribution telemetry |
| `POST` | `/api/v1/me/device-telemetry-consents` | Participant browser | Session | Records explicit current v1.1 consent for the selected device and raises the persisted participant write floor. | Contribution consent |
| `GET`, `POST` | `/api/v1/device/telemetry/v1.1/day-manifests` | Native app | Device | Reads a bounded date-range candidate inventory, or registers/replays one immutable day manifest and reports exact staged chunks; no analytical activation. | Contribution sync |
| `POST` | `/api/v1/me/telemetry-v11/domain-predecessor` | Native app | Device | Issues a bounded source-pinned bootstrap/successor token, with null predecessor for first cutover. | Contribution sync |
| `POST` | `/api/v1/me/telemetry-v11/domain-activate` | Native app | Device | Proves complete predecessor coverage and atomically switches the whole analytical domain; incomplete transfers remain staged. | Contribution sync |
| `GET` | `/api/v1/me/devices` | Participant browser | Session | Lists participant device projections without credentials. | Device lifecycle |
| `POST` | `/api/v1/me/devices/revoke` | Participant browser | Session | Revokes a selected device. | Device lifecycle |
| `GET` | `/api/v1/envelope-key` | Native or web client | Public | Returns the public wrapping key; never returns private key material. | Contribution crypto |
| `POST` | `/api/v1/contributions` | Prepared uploader | Upload | Validates and deduplicates an encrypted contribution, writes D1 state and quarantined R2 object data, and schedules aggregation. | Contribution ingestion |
| `GET` | `/api/v1/me/export` | Participant browser | Session | Returns a bounded export of the participant's hosted data. | Participant data |
| `GET` | `/api/v1/community/daily` | Website | Public | Reads a bounded published daily range; omits unavailable allowance evidence and stale or invalid optional API-equivalent spend. | Community publication |
| `GET` | `/api/v1/community/model-performance` | Website | Public | Reads one published `community-model-performance-v1` slot (`period` × `speedMode`); no write. Before the first publication, and always on the D1 Worker, a valid slot is `404 COMMUNITY_MODEL_PERFORMANCE_UNPUBLISHED`. | Community publication |

Production admin API and UI paths are served only on the configured admin host.
Public-host requests to those paths are deliberately 404. Static site assets
are not part of the API registry.

### Community model performance and the PostgreSQL origin

The owner decisions of 2026-10-10
([community model speed](../decisions/2026-10-10-community-model-speed.md))
add two routes to the 51 of the `d43c8f92` parity basis, so the registry
holds 53. The PostgreSQL origin's route table
(`apps/worker/cloud-run/postgres-production-registry.mjs`) classifies them, and
its parity basis records both as owner-decided:

- `GET /api/v1/community/model-performance` is in the origin's `performance`
  class, beside the three restored accountless performance intake routes. All
  four are ported in every origin mode. The query is exactly one `period`
  (`1`, `7`, `30` or `all`) and one `speedMode` (`standard`, `fast` or
  `ultrafast`), in any order; a missing, repeated or unknown key, or any other
  value, is `400 BODY_INVALID`. The order matches `community/daily`: method,
  then the `PUBLIC_ANALYTICS_MODE` switch (`503 PUBLICATION_DISABLED`, answered
  at the edge without a limiter), then the publication collection control, then
  the per-client public-read limiter, then the query. It spends the same
  `public_aggregate_read` budget as `community/daily` (120 per 60 s per client);
  it adds no admission purpose or edge header. The origin reads the slot's one
  head row, verifies its digest and stamps, and answers `200` with
  `Cache-Control: public, max-age=300`. Every other answer, the unpublished
  `404` included, is `no-store`. The D1 Worker holds no performance
  publication, so it always answers `404 COMMUNITY_MODEL_PERFORMANCE_UNPUBLISHED`
  for a valid slot.
- `GET /api/v1/admin/performance-intake` is in the origin's `admin` class, the
  seventh admin route. Like the other admin routes it is served only on the
  admin host, after the Access chokepoint, and it answers `400 BODY_INVALID`
  for any query. Its source is read-only over the primary database. It has no
  activation control; activation stays the owner-only `run_maintenance` task.
  A source failure is `503 ADMIN_PERFORMANCE_INTAKE_UNAVAILABLE`, an expected
  unavailable state that writes no diagnostic row.

The origin also serves the three restored performance intake routes (owner
decision 1 of 2026-10-10), which round 12 had retired:
`POST /api/v1/accountless/telemetry-performance-authorization`,
`GET /api/v1/device/telemetry/performance/capabilities` and
`GET`/`POST /api/v1/device/telemetry/performance/reports`. They follow the
Worker's authentication and admission order. Until the owner activates the
performance runtime, an authenticated request answers
`403 TELEMETRY_TRANSPORT_BLOCKED`, never the unported 503. The signed-in
`POST /api/v1/me/device-telemetry-performance-consents` stays retired at the
origin (`503 POSTGRES_ROUTE_NOT_PORTED`). These are source contracts; they do
not claim a deployment or an activation.

### Public allowance breakdowns

`GET /api/v1/community/daily` may add `allowanceBreakdowns` with schema
`community-allowance-breakdowns-v1.1`. Its only fields are schema version,
aggregate basis, reference plan, normalization, model basis/gate, generation
timestamp and up to 70 date rows. Each row contains the day, the combined
summary, the three reviewed
personal-plan summaries and reviewed model tuples `[modelId, usd, accountCount]`.
Combined and plan summaries contain only median dollars, account/fit counts and an optional
middle-80%-of-fits band. Model estimates have no band or reset-fit count.

The GCP origin serves `community-allowance-breakdowns-v1.3` instead (owner
decision 2026-10-02, round 7): the same v1.1 block, with the same values and
key order, relabelled, and with one trailing `modelConfig` array of
`{ id, label, family, order }`, at most 128 entries. A tolerant reader charts
every model the array names, so the array names only models the public page
charts. For the catalog baseline (manifest version 1) that is exactly the six
models the d43c8f92 page charts: GPT-6 Astra, GPT-6 Sol, GPT-6 Luna,
GPT-5.6 Terra, GPT-5.6 Sol and GPT-5.6 Luna, at orders 0 to 5 in that card
order, each with its page theme as family. The other 35 primary Codex models,
GPT-5.5 among them, are the owner's selected comparison's hidden models
(2026-09-28) and are never named. Each id and label is the manifest's. A model
tuple keeps its place in `days` whether or not it is named: a reader that knows
the id keeps it uncharted, and one that does not leaves it out and says so. The
parity check treats the relabel and the block as the one unconditional
declared difference from the d43c8f92 oracle. Two more apply only under
production state the parity corpora do not hold: an owner with an active
community aggregate exclusion is left out of the daily figures and allowance
preview of each day the exclusion covers (round 5), and an eligible
participant with typed evidence but no active owner link withholds only the
days its active exclusions do not cover, where d43c8f92 withholds every day
(round 19). The frozen interim export, served before GCP's first
publication, keeps the breakdown version Cloudflare published.

For authenticated v0.5 allowance preview responses, the GCP origin attaches
`admin-allowance-catalog-binding-v0.1` to the verified projection. The binding
identifies the model roster used by the computation and the historical rosters
referenced by its days. The browser checks the version, exact configuration
and every historical reference before rendering. An older response without a
binding must match a known roster. A stored preview can still be unavailable
if validation fails. The public daily contract remains separate.

The current GCP projection serves `community-allowance-breakdowns-v1.5` from
a newly computed `admin-community-allowance-preview-v0.5` (owner option B',
2026-10-10). It reports every personal plan in Pro 20x-week units. Its exact
basis is
`seven_day_codex_pro20x_equivalent_personal_plans_trailing_30d_promax25`,
normalization is `pro_x1_prolite_x4_promax_x0_8_plus_x20`, and model basis is
`seven_day_codex_pro20x_equivalent_per_model_composition_promax25`; the preview
basis is the public basis with a `_preview` suffix. Its four reviewed plans, in
this order, normalize raw fits and model capacities as Pro 20x ×1, Pro 5x ×4,
Pro Max 25x ×0.8 and Plus ×20 before cohort summaries are computed; the
reference plan stays `pro` and the model gate is unchanged. Every account whose
plan type is `pro` counts at ×1 against the Pro 20x week; accounts on the newer
10× Pro allowance are not separated.
The Pro Max multiplier is a normalization assumption against the common
personal plan baseline, not a provider-authoritative entitlement claim. Pro Max
is always present in `byPlanType`, with an explicit empty summary when it has
no fit. The v1.5 base envelope is never served without its closed `modelConfig`
block, which is the same block v1.4 carries. With the same factors, the Pro,
Pro 5x and Plus values and, without Pro Max fits, the combined value equal
the retained v1.3 values exactly; against v1.4 a plan's own-week value can
differ only by rounding below one cent. In the per-model view, Pro Max
participants now enter at ×0.8, where v1.3 counted them unstable and v1.4
used ×0.4.

Stored previews keep their own contract and meaning. Retained v0.4 previews
validate against the frozen Pro 10x contract and project as v1.4 with
unchanged bytes: basis
`seven_day_codex_pro10x_equivalent_personal_plans_trailing_30d_promax25`,
normalization `pro_x1_prolite_x2_promax_x0_4_plus_x10`, model basis
`seven_day_codex_pro10x_equivalent_per_model_composition`, and plans Pro 10x
×1, Pro 5x ×2, Pro Max 25x ×0.4 and Plus ×10 over a v1.2 canonical base (v1.2
remains reserved for the separate, never-deployed main release). Retained v0.3
previews continue to validate against their frozen contract and project as
v1.3, with the original Pro 20x ×1, Pro 5x ×4 and Plus ×20 values. The three
validators are mutually exclusive by schema version. Neither schema
relabelling nor dividing an old combined median converts a stored preview to
another meaning. Raw `pro` fits and history remain continuous; normalization
joins the derived projection identity, while the raw fit identity is
unchanged. Analytics kernel 16 and a completed preview recomputation are
required before v1.5 values can be served; the public reader and admin client
must accept v1.5 and v0.5 first, then the origin, then the Jobs. This source
contract does not claim a production rollout.
Unknown plans and separate-track Spark estimates remain excluded. Model values require the existing composition identification gate;
historical values are never carried backward from today's fit.

The daily range/state and cached preview are read in one two-statement
transaction. The optional cache is limited to 256 KiB, must match the current
method and fall between the last hard-invalidation epoch and current input
epoch, and is projected into a new closed
object. Only requested, actually published days before both the current and
generation UTC dates are included. A validated v1 append or same-device chunk
correction preserves the published graph while changed accounts and affected
days are processed. Corrections require a one-use capability created and consumed
inside the same accepted-upload transaction. Source-device changes, withdrawal,
policy changes and unknown mutations hard-invalidate it. Missing/invalidated/invalid
cache or an unavailable optional cache schema omits the breakdown, preserving
the independent daily activity response. No public request invokes analysis,
writes state, accepts cohort filters or exposes the private admin response.

Model identity is tolerant on the public reader in one way: a model tuple whose
id the page has never heard of is skipped and counted. Its dollars and account
count must still be valid, its id must be shaped like a model id (at most 128
characters from `A-Za-z0-9._:/+-`, starting with a letter or digit), and an id
appears at most once per day, known or not; nothing of it is retained, stored or
rendered, but it no longer invalidates every breakdown. An id the catalog
reviewed and kept off the primary comparison (a separate allowance track or
another provider's model) is not newer than the page: it is a producer fault and
refuses the block, as does any id that fails the grammar or repeats. The model
view states that estimates for newer models are left out, and the browser's
retained copy of the answer keeps that statement as two content-free integers
(`retainedUnrecognizedModels: { tuples, models }`, accepted only from the
browser's own store, never from the wire), so a cached render says what the live
one said. `allowanceBreakdowns` may also
carry an optional `modelConfig` array of `{ id, label, family, order }` that
names and orders models the page's catalog does not know: at most 128 entries;
an id of at most 128 characters from `A-Za-z0-9._:/+-`; a label of at most 80
letters, digits, spaces and `.+_()×·/:-`; a lowercase family token of at most 24
characters; an integer order from 0 to 9999. The block is all-or-nothing, a
malformed one is ignored whole, and it cannot promote a separate-track or other
provider's model onto the primary comparison. A model the page's catalog does not
know is drawn only once the block names it; an id neither names stays unrendered.

The public reader accepts `community-allowance-breakdowns-v1.3` as well as
v1.0 and v1.1. v1.3 is v1.1's meaning (the Pro 20x basis, `combined`, and the
three personal plans `pro`, `prolite` and `plus`) with the `modelConfig` block
appended, so it is read on v1.1's basis. Any other version, v1.4 included, is
refused whole until the reader is changed to understand it, and the page then
shows breakdowns as unavailable while the daily activity still renders.

All three graph views use the same published snapshot; immutable daily rows
are not rewritten or relabelled to achieve this. Generation/evidence dates are
preserved, with no additional "last good" label or age-only expiration. New
publications use complete cached inputs from one immutable captured generation,
with its hard authorization epoch checked at promotion. Ordinary uploads queue
the next generation without requiring a quiet interval across every account;
capture start is not presented as a latest-live source revision. Daily
activity/spend retains separate exact source guards.
The browser continues to understand v1.0 breakdowns, refreshes visible pages
once a minute with non-overlapping, timed requests, and backs off on failures.
Transient failures preserve the displayed result; authoritative invalidation or
publication-disabled responses clear it. No hidden-tab polling or client-side
analytical reconstruction occurs. Refresh preserves the open daily disclosure,
selected legend and keyboard inspection position without retaining old values.
The owner page likewise keeps its graph through classified network/storage
failures, but clears it for access/policy refusals, invalid payloads or an
authoritative unavailable-cache response.

The additive `allowanceReadState` distinguishes `confirmed` from
`temporarily_unavailable`. An optional storage-read failure keeps independent
daily activity available, uses `no-store`, and does not clear an already displayed
graph. It is not permission to retain a graph after a confirmed invalidation.

The owner-only `GET /api/v1/admin/reconstruction-progress` returns the closed
metadata contract (`schemaVersion: 1`): requested, prepared and
published generations; current phase/trigger; and resolved/required historical
days. The exact optional query `detail=preparation` negotiates schema version 2
with retained source-day counts, saved preparation steps and prepared quota/usage
counts. With migration 0056 its single metadata query reads one maintained
aggregate row, independent of contributor/day count. Missing schema, inexact,
unsafe or unavailable counts return null, not an invented total. These are
retained reusable inputs, not a remaining-work denominator. All other query
fields and repeated selectors are rejected. Both versions are read-only and
return no account IDs or raw evidence. The owner UI uses independent,
non-overlapping reads with a 15-second timeout; automatic polling respects the
existing user-selected cadence and pauses while hidden/offline. A slow graph
read cannot conceal progress. Access loss clears private state.

Typed Cloudflare storage returns version 3 with the incremental graph census
and an optional `pipeline` block (null when that block's read failed). The GCP
origin returns the closed full-refresh version 4: journal head, bounded v1.2
source counts and unconsumed activation authorizations; refresh cursor and
pending journal changes; distinct queued days; daily publication heads and
preview presence; and the last recorded run's start, finish, kernel and
aggregate owner/owner-day counts. Both original query shapes still return v4
on GCP.

The exact query `detail=preparation&freshness=v1` requests v5 on GCP. It adds
`v12Freshness` with the most recent head update, the latest activation receipt
for a currently active head and the latest through-day of such a range. They
can refer to different heads. The range can include empty days. Only
`publication.latestEvidenceDay` describes the latest published evidence.
The reader reports availability separately and refuses to infer freshness
from uploads or job completion. Its head scan is capped at 100,000 plus one
overflow check. The edge retries the v4 query only when an older origin
explicitly rejects the selector with HTTP 400 `BODY_INVALID`.
The PostgreSQL reader uses one REPEATABLE READ READ ONLY snapshot, 2-second
statement and 500-millisecond lock timeouts, at most 100,001 pending journal
events and 10,001 queued days. Counts exceeding their limits are unavailable,
never truncated totals; an absent, unsafe or ahead-of-journal cursor leaves
delivery and queue counts unknown. Queued days follow the overview's journal
semantics, including replaced source days and terminal events adding no day.

GCP has no incremental lanes, checkpoints or per-owner progress source, so v4
marks graph/history counters and incremental delivery position unavailable.
`analytics_v2_runs` becomes visible with the full refresh commit; active runs
and failures that leave no row remain unobservable. A complete last recorded
run is never rendered as idle, caught up or currently running. The next nominal
03:00 UTC slot follows the owner-declared cadence; scheduler enablement remains
unavailable and the slot is not an ETA. Responses contain no owner, event or
run identifiers and remain `no-store` behind the existing owner chokepoint.

The admin UI is served by the edge Worker's `admin-ui.ts` from generated,
embedded assets even in GCP mode. Deploy the compatible edge reader before
enabling the new origin response. Verify both the authenticated preview and
the freshness panel after rollout. Regenerating the assets or rebuilding the
Cloud Run bundle does not publish either surface.

The owner explicitly approved dollar estimates and sample counts even when
based on one account. This can reveal that contributor's estimated capacity;
omitting identifiers is not an anonymity guarantee. The visible small-sample
disclosure applies to all three views. Older sealed weekly snapshot thresholds
are unchanged; contribution consent and v1.1 activation are unchanged.

### Self-service retirement and private owner erasure

Under the [2026-08-30 source decision](../decisions/2026-08-30-self-service-deletion-retirement.md),
`DELETE /api/v1/me` is not a registered route: it returns the existing unknown
API `404 NOT_FOUND` without D1 access or participant mutation.
`POST /api/v1/me/contributions/delete` remains retired. Health reports
`participantDeletion: false` and retains `deletionSafeRestoreReplay: true`;
neither field is deployment or erasure-completion evidence.

Private erasure uses the existing `POST /api/v1/admin/action` and
`action: "run_maintenance"`, with the closed `participantErasure` object:
`participantId` is the exact opaque `participant:<UUID>` string, and
`confirmation` is `"erase_hosted_participant"`. It requires the configured
admin host, Access-pinned owner identity, exact-origin CSRF, and
`x-usage-monitor-admin: 1`. Without `participantErasure`, ordinary maintenance
must not initiate participant erasure. No new route, action enum, or migration
is introduced.

Success has `schemaVersion: "admin-action-v0.1"`, `action: "run_maintenance"`,
and `result` containing `task: "participant_erasure"`, `operationId` (UUID),
`deleted: true`, `alreadyDeleted`, and `contributionsDeleted`:

| Completion evidence | `alreadyDeleted` | `contributionsDeleted` |
| --- | --- | --- |
| The operation completed participant erasure | `false` | Number of contributions removed |
| Participant absent and an unexpired independent tombstone proves prior erasure | `true` | `null` (historical count unknown, not zero) |

Absence without an unexpired tombstone returns `404 NOT_FOUND`, not success.
An interrupted `deleting` participant with a non-null deletion fence can resume
through the owner boundary without its former web session. A fresh started
owner attempt returns `409 PARTICIPANT_DELETING`; wait/recheck rather than
erase concurrently. Owner takeover is limited to a non-null legacy fence
without a matching audit, a failed attempt, or a started attempt older than
five minutes. The new audited operation
UUID fences final removal against stale attempts. A null `deletion_session_id`
on a deleting participant belongs to restore replay: owner erasure returns the
same busy response while maintenance finishes or retries that restore. Cron
does not resume non-null owner/legacy deletions. Audit action remains
`run_maintenance`; its details identify `task: "participant_erasure"`, a
purpose-separated participant digest, and bounded outcome/code/count, never
raw identifiers. The
[production owner procedure](../runbooks/production-operations.md#private-owner-participant-erasure)
defines the exact audit domain and preserved pipeline/restore requirements.

## Local route inventory

The local companion binds to loopback and checks the peer address and exact
Host header. Unknown API paths are 404. Mutations also require a same-origin
request and their route-specific authorization; contribution upload delivery
is never an arbitrary local proxy.

| Method | Path | Caller | Authority | Storage or network effect | Owner |
| --- | --- | --- | --- | --- | --- |
| `GET` | `/api/local/health` | Dashboard/native shell | Loopback read | Reports companion/snapshot readiness and enabled local capabilities. | Local companion |
| `GET` | `/api/local/desktop-status` | Electron shell | Loopback read | Projects closed lifecycle, schema-v2 current display lanes with observation/reset times from bounded published-overview metadata, and receipt-only strict v2 notification evidence; no account identifiers or filesystem paths. Available before the first snapshot. | Local companion |
| `GET` | `/api/local/diagnostics/contribution` | Dashboard/native shell | Loopback read | Reads a content-free local support projection. | Diagnostics |
| `POST` | `/api/local/diagnostics/note` | Native shell | Loopback mutation | Records a bounded, fixed-vocabulary diagnostic reference; no prompt or path content. | Diagnostics |
| `GET`, `POST` | `/api/local/identity/hosted-signin-handoff` | Dashboard/native shell | Loopback mutation | Inspects, stores, or clears the bounded local OAuth restart handle. | Hosted identity |
| `GET` | `/api/local/onboarding` | Dashboard | Loopback read | Projects source readiness without exposing filesystem paths. | Local companion |
| `GET` | `/api/local/overview` | Dashboard | Loopback read | Reads the current derived overview snapshot. | Local companion |
| `GET` | `/api/local/cache-drop-thread-links` | Local dashboard only | Same-origin custom-header read | Ephemeral, generation-bound names and Codex thread IDs for recent cache-drop rows; no query parameters, persistence, or export. | Local companion |
| `POST` | `/api/local/work-usage/query` | Local dashboard only | Same-origin custom-header read; closed 4 KiB JSON | Cancellable, read-only project/worktree/thread reports over a pinned index; optional canonical ISO `endAt` pins the selected period and rejects older snapshot substitution; bounded process-local snapshots with closed `touch` lease renewal, per-thread model/component breakdowns and transient display metadata; optional `search` (at most 100 characters) finds project/task names before pagination while preserving global share denominators; optional `sourceSnapshotId` anchors related period/scope queries to an available report and its canonical generation; no export. During revalidation an available saved reply has `retained`, `refreshing`, `namesAvailable` and a separate `refreshSnapshotId`; saved figures retain their original bounds and have no paging cursor. Names survive document reload only in process memory; durable snapshots contain anonymous usage figures. | Local reporting |
| `GET` | `/api/local/model-performance` | Model performance page | Loopback read | Requires one `period` value: `1`, `7`, `30`, or `all`; optional canonical ISO `endAt` pins exact rolling bounds (never a future instant); optional `speedMode=standard|fast` (default `standard`) filters before aggregation; returns schema-5/method-5 bounded local timing aggregates, with the selected `speedMode` and period-scoped `excludedUnknownTurns`, including tool-free fallback estimates in Output speed with one sample per turn, restores validated saved measurements before starting work, and renews an independent background scan lease. No accounting or network effect. | Local timing |
| `GET` | `/api/local/gradient` | Dashboard | Loopback read | Reads the derived cost/quota gradient. | Local analysis |
| `GET` | `/api/local/weekly` | Dashboard | Loopback read | Reads derived weekly capacity and pace evidence. | Local analysis |
| `GET` | `/api/local/weekly-pace-outlook` | Native shell | Loopback read | Reads the bounded account-scoped weekly pace presentation projection. | Local analysis |
| `GET` | `/api/local/quality` | Dashboard | Loopback read | Reads monitoring-quality evidence. | Local analysis |
| `GET` | `/api/local/timeline/window-breakdown` | Dashboard | Loopback read | Reads a bounded `from`/`to` timeline window. | Local analysis |
| `GET`, `POST` | `/api/local/refresh` | Dashboard/native shell | Loopback mutation | GET reads refresh state, closed `mode` (`null`, `quick`, `detailed`) and actual `startedAt`; POST explicitly advances retained history and recalculates generation-bound detailed accounting before full publication. A 409 returns the in-flight receipt. | Refresh controller |
| `POST` | `/api/local/refresh/quick` | Dashboard/native shell | Loopback mutation | Refreshes current quota/headline evidence without advancing the unified index or rebuilding detailed accounting; the last authoritative detailed projection remains available with current freshness truth fields. | Refresh controller |
| `POST` | `/api/local/refresh/cancel` | Dashboard/native shell | Loopback mutation | Requests cancellation; published prior state remains intact. | Refresh controller |
| `POST` | `/api/local/contribution/prepare` | Dashboard | Loopback mutation | Materializes a reviewed, bounded prepared contribution set locally. | Contribution |
| `GET` | `/api/local/contribution/sync-status` | Dashboard | Loopback read | Reads the legacy prepared-set queue state. | Contribution sync |
| `POST` | `/api/local/contribution/sync-next` | Dashboard | Loopback mutation | Builds the next bounded local review projection; does not upload. | Contribution sync |
| `POST` | `/api/local/contribution/device-pair` | Dashboard | Loopback mutation | Claims a hosted pairing and stores the device credential in the platform credential store. | Device lifecycle |
| `POST` | `/api/local/contribution/device-disconnect` | Dashboard | Loopback mutation | Persists `device_disconnected` pause intent, revokes hosted device authority, and removes local binding/credential state; preserves history. | Device lifecycle |
| `POST` | `/api/local/contribution/device-credential-reset` | Dashboard | Loopback mutation | Removes unusable local device credential/binding state; does not delete hosted data. | Device lifecycle |
| `POST` | `/api/local/contribution/sync-inspect-exact` | Dashboard | Loopback mutation | Verifies the exact next payload and issues a short-lived, single-use local review token. | Contribution sync |
| `GET` | `/api/local/contribution/incremental-status` | Dashboard | Loopback read | Reads v1 incremental consent/cursor/retry state. | Contribution sync |
| `POST` | `/api/local/contribution/incremental-review-v11` | Dashboard | Loopback mutation | Capability-gated v1.1 field/sample review with a one-use token bound to the published index, consent triple and destination. Does not upload or grant hosted consent. | Contribution consent |
| `POST` | `/api/local/contribution/incremental-review-v12` | Dashboard | Loopback mutation | Capability-gated v1.2 field/sample review with a one-use token bound to the published index, consent triple and destination. Does not upload or grant hosted consent. | Contribution consent |
| `GET` | `/api/local/performance/status` | Dashboard | Loopback read | Independent daily-performance consent and synchronization status. | Performance consent |
| `POST` | `/api/local/performance/review` | Dashboard | Loopback mutation | Review the independent histogram stream and bind a one-use token to the device, destination, dictionary and measurement methods. | Performance consent |
| `POST` | `/api/local/performance/approve` | Dashboard | Loopback mutation | Verify the explicit review token and fresh hosted grant before enabling daily-performance delivery. | Performance consent |
| `POST` | `/api/local/contribution/incremental-approve` | Dashboard | Loopback mutation | Records current consent after exact local review and schedules the first due pass. | Contribution sync |
| `POST` | `/api/local/contribution/incremental-run` | Dashboard | Loopback mutation | Resets bounded retry backoff and asks the consent-gated controller to run now. | Contribution sync |

The overview includes `accounting.trayCacheSummary` (schema version 1): exactly
one `7d` and one `30d` entry with availability, comparable follow-up count,
follow-ups reusing more than half, reuse percentage and coverage status. It is a
bounded projection of the existing cache-continuity calculation. A zero
comparable count has a null percentage; unavailable evidence has null counts.
Consumers retain the parent accounting scope and freshness. This adds no
collection, transcript access or independent retention authority.

The development source exposes **Model performance** at `#performance` in the
web and native navigation. Its timing route remains usable without a completed
accounting snapshot and returns explicit loading, unavailable, or stale state.
The diagnostic population covers this device's selected Codex sources across
accounts; it is not an account-scoped billing measure.

## Fixed report pages

These are GET-only, fixed-path HTML resources. They resolve only to files under
the configured local resource root and have a stricter report CSP.

| Method | Path | File family |
| --- | --- | --- |
| `GET` | `/reports/gradient` | Cost-versus-quota gradient |
| `GET` | `/reports/weekly` | Seven-day calibration |
| `GET` | `/reports/quality` | Monitoring quality |
| `GET` | `/reports/multi-surface` | Multi-surface account usage |

## Public central relay

The loopback companion can relay only this exact public GET route to the
configured central origin. It does not forward cookies, credentials, arbitrary
headers, arbitrary methods, or arbitrary paths.

| Method | Path | Upstream authority |
| --- | --- | --- |
| `GET` | `/api/health` | Public |

## Participant relay

The participant relay forwards only the exact method/path pairs in
`apps/local/transport/participant-relay-routes.js`. It preserves the bounded
session/CSRF/upload headers required by those routes, never chooses an upstream
from request data, and keeps provider callbacks off loopback.

| Method | Path |
| --- | --- |
| `POST` | `/api/v1/enroll` |
| `POST` | `/api/v1/identity/google/start` |
| `POST` | `/api/v1/identity/google/result` |
| `POST` | `/api/v1/identity/apple/start` |
| `POST` | `/api/v1/identity/apple/result` |
| `GET` | `/api/v1/session` |
| `POST` | `/api/v1/logout` |
| `POST` | `/api/v1/me/device-pairings` |
| `POST` | `/api/v1/me/device-telemetry-consents` |
| `POST` | `/api/v1/me/device-telemetry-v12-consents` |
| `POST` | `/api/v1/me/device-telemetry-performance-consents` |

## Native bridge

The embedded WKWebView admits only the current loopback companion, `about:`,
and bounded blob downloads. Provider sign-in opens in the system browser.

| Direction | Name | Payload boundary |
| --- | --- | --- |
| Web to native | `tibotattleLocalization` | Closed language-preference enum. |
| Web to native | `tibotattleDownloads` | Fixed `reveal-latest-download` action; no path crosses the bridge. |
| Web to native | `tibotattleHostedSignIn` | One boolean indicating whether a handoff is in flight. |
| Native to web | `tibotattle:hosted-sign-in-return` | Payload-free wake-up event. |
| Native to web | `tibotattle:local-evidence-updated` | Payload-free refresh-complete event. |
| Native to web | `tibotattle:locale-override` | Closed language preference plus locale table metadata. |
| Native to web | `tibotattle:appearance-override` | Closed appearance preference and resolved theme. |

The sandboxed Electron preload exposes the same fixed `v1` bridge version and
one fixed IPC channel. Its refresh subset is dashboard-frame-only:

| Direction | Action | Payload boundary |
| --- | --- | --- |
| Renderer to main | `getRefreshStatus` | No arguments; returns the content-free timer/watchdog projection without a lease value. |
| Renderer to main | `refreshStarted` | Exact `{ mode }`, where mode is `quick` or `detailed`; returns one positive integer lease. |
| Renderer to main | `refreshHeartbeat` | Exact `{ lease }` with one positive safe integer; renews only the matching missing-heartbeat watchdog. |
| Renderer to main | `refreshSettled` | Exact `{ lease }` with one positive safe integer; matching terminal settlement is idempotent. |

## Process and provider protocols

| Boundary | Caller | Contract |
| --- | --- | --- |
| Codex plugin MCP | Codex host | Bounded newline-delimited JSON-RPC over local stdio exposes six closed tools. Analysis/status are read-only; install planning and confirmed installation are separate tools. |
| Installed Electron agent protocol v1 | TiboTattle plugin | Runs the packaged companion through Electron's retained Node mode with four closed commands and one bounded JSON result. No arbitrary path, SQL, command, refresh, setting or upload input. |
| Codex app-server | Local collector | Spawns the local `codex app-server` binary and uses bounded JSON-RPC for account, rate-limit, and usage evidence. No provider credential is copied into documentation or telemetry. |
| Claude status line | Explicit standalone callback hook to local broker | Bounded JSON input through the managed callback/socket boundary; content-free status projection only. It is not an installed-app API. |
| Model performance worker | Local controller leased by page reads or separately authorized daily-report requests | Independent, bounded Codex timing scan, local snapshots and content-free performance histograms; no accounting input. Completes its requested history pass, then stops after the 60-second idle lease. |
| R7 benchmark worker | Protected release-evidence generator | Bounded JSON request on stdin and one stable JSON result on stdout. It is not a routine documentation gate and may read private local corpus evidence. |
| Local companion ready line | Native launcher | One `USAGE_MONITOR_READY` line containing the loopback URL after bind; stdout is not a general API. |

## Package and contract boundaries

Runtime-neutral package APIs are exported only through each package root:

- `@app-usagemonitor/accounting`
- `@app-usagemonitor/i18n`
- `@app-usagemonitor/identity-core`
- `@app-usagemonitor/quota-analysis`
- `@app-usagemonitor/telemetry-contract`

Closed JSON Schema contracts live under `schemas/`; telemetry v0.2 mirrors are
generated from `packages/telemetry-contract/schemas/v0.2/`. Canonical/mirror
ownership and compatibility rules are documented in
[`schema-contracts.md`](./schema-contracts.md). Storage-version recovery is
documented separately in [`unified-index-schema.md`](./unified-index-schema.md)
and [`../runbooks/unified-index-recovery.md`](../runbooks/unified-index-recovery.md).

## Compatibility and retirement

- Compatibility aliases are explicit registry entries, not wildcard routes.
- Retire a route's callers, registry entry, handler, and active promises
  together; retain negative tests proving refusal without side effects.
  Migrations, retained-data obligations, erasure/restore safeguards, and
  historical evidence do not disappear with an HTTP route. Their removal
  requires a separate reviewed and authorized lifecycle decision.
- A deprecated route remains documented until the shipping compatibility window
  ends. An obsolete document is deleted once it no longer describes a retained
  contract or supplies enduring audit/recovery evidence.
