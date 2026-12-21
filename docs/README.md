# Documentation index

This index separates maintained truth from point-in-time evidence. Start with
the current authorities below. A dated filename does not make a document
current, and source, local runtime, native app, installed artifact, CI, release,
updater, and public deployment remain separate evidence gates.

When maintained behavior changes, update the affected authority in the same
change. Git-remove obsolete instructions, plans, reports, and handoffs once
they no longer have enduring audit, recovery, decision, or release value. Git
history is the default archive; do not keep wrong prose in the working tree as
an informal archive.

## Current authoritative documentation

| Area | Authority | Boundary |
|---|---|---|
| 0.1.19 patches | [Model attribution and labels](./plans/2026-09-06-v0.1.19-model-attribution-and-labels.md) | Prepared model-inheritance and display patches; private history conservation verified, release pending |
| Status | [Current product and release status](./current-status.md) | Commit- and date-stamped source, live-service, published-release, updater, and support snapshot; reverify before relying on it later |
| User help | [User guide](./user-guide.md) | Installation, first run, uncertainty, refresh/recovery, optional contribution, data, updates, and support |
| Architecture | [System architecture](./reference/system-architecture.md) | Current components, trust boundaries, stores, identities, and data flow |
| Privacy | [Local data, network, and privacy](./reference/local-data-and-privacy.md) | Exact source reads, local and hosted stores, Keychain, network, retention, deletion, and uninstall boundaries |
| Electron sharing policy | [Accountless sharing defaults](./decisions/2026-09-04-accountless-sharing-policy.md) | Accepted fresh-install default-on and three-notice existing-install transition; persistent opt-out, no sign-in, and distinct source/release gates |
| GCP contributions and erasure | [Append-only contributions on the Google Cloud service](./decisions/2026-09-26-append-only-contributions.md) | Accepted 2026-09-30 for the GCP target only, from an authorized cutover: revocation stops uploads without withdrawal, Variant B offline owner erasure, deferred database scaling, Cloudflare edge and release hosting; current Cloudflare behavior unchanged |
| v1.2 future-day bound | [Bound v1.2 usage days against server time](./decisions/2026-10-12-v12-future-day-bound.md) | Accepted 2026-10-12 for the GCP origin, no new client: v1.2 days after the server's UTC day plus one are refused with a paced 429, and the refresh defers days after today; source only, analytics kernel 20 (shared with community model speed; amended 2026-10-19) with its roll and reprice owner-run |
| Model and price updates | [Catalog publication and recovery](./runbooks/2026-12-20-catalog-publication.md) | Prepare, review, sign, verify and recover the data-only feed. Release candidate, pending owner signature and deployment. |
| Hosted catalog | [Hosted catalog review, activation and recovery](./runbooks/2026-12-21-hosted-catalog-activation.md) | Check the serving lineage, stage data, compare retained events, pin, replay and promote. Separate service and deployment checks apply. |
| Catalog vocabulary | [Catalog vocabulary passes as plain text within the wire grammar](./decisions/2026-10-02-catalog-vocabulary-plain-text.md) | Accepted 2026-10-02: model, provider, speed, tier and plan names are vocabulary, not account identifiers; plain text inside the v1.x wire grammar, otherwise `unrecognized`; server manifest guard implemented on the GCP line, client pass-through and privacy wording pending |
| Electron crash doctor | [Opt-in crash capture and support doctor](./decisions/2026-09-21-opt-in-crash-doctor.md) | Reviewed support projection, off-by-default local macOS Crashpad capture, and explicit owner-only private evidence export; no automatic upload or installed-release claim |
| Electron refresh resilience | [Observable self-healing refresh leases](./decisions/2026-09-21-electron-refresh-resilience.md) | Accepted renderer/preload/IPC lease, heartbeat, watchdog, live-freshness and content-free diagnostics contract; source and release evidence remain separate |
| Electron startup status | [Start-at-login status and refresh](./decisions/2026-09-21-electron-start-at-login-status.md) | Accepted source behavior for automatic status reads, error retry, and exact Linux XDG ownership; installed-platform qualification remains separate |
| Public contribution sources | [Shared public community sample](./decisions/2026-09-11-public-contribution-sources.md) | Accepted inclusion of durable accountless sources in current public calculations; source identity, withdrawal, suppression, and activation gates |
| Community model speed | [Community model speed publication](./decisions/2026-10-10-community-model-speed.md) | Accepted intake restoration, all-dictionary readers, v2 speed buckets, bounded publication mirroring the local view without contributor minimums; records the Google Cloud origin's intake, publication and admin source (primary 0079); amended 2026-10-12: no new client release, so data comes only from released clients 0.1.24–0.1.28 with v1 buckets; migration, deployment, activation and publication remain separate owner gates |
| Published graph continuity | [Published analytics remain visible during recalculation](./decisions/2026-09-16-published-analytics-continuity.md) | Accepted last-completed-result and atomic replacement contract; ordinary input changes queue work without withdrawing published days; implemented by analytics migration 0018 and the last-good publication readers, deployment tracked separately |
| Opt-out retention | [Opt-out stops future uploads](./decisions/2026-09-15-opt-out-stops-future-uploads.md) | Accepted separation of future upload permission from retained-history eligibility and published graph continuity; implementation and deployment tracked separately |
| Hosted erasure | [Self-service deletion retirement](./decisions/2026-08-30-self-service-deletion-retirement.md) | Accepted source contract: confirmed device disconnect, private owner erasure, and retained restore safeguards; not deployment evidence |
| Calibration semantics | [Composition-aware expected-line contract](./design/composition-aware-expected-line.md) | Maintained model-mix, saturation, reset, and lineage carry-forward interpretation; not a provider capacity claim |
| APIs | [API and integration surface](./reference/api-surface.md) | Stable entry point for the source-checked HTTP, native, process, package, schema, binding, and external-service inventory |
| Detailed API inventory | [Source-backed API surface reference](./reference/2026-08-26-api-surface-reference.md) | Complete inventory maintained with source-parity tests; implemented source is not deployment or release proof |
| Commands | [Command-line reference](./reference/cli-reference.md) | Source-checked `usage-monitor` command inventory and safety classes |
| Usage coaching | [Usage explainer agent protocol](./reference/usage-explainer-agent-protocol.md) | Maintained plan selection, pagination, evidence lookup, model-synthesis, and claim boundaries for agents |
| Codex plugin | [Codex plugin and installed agent interface](./reference/codex-plugin.md) | Self-contained skill, local MCP tools, installed Electron agent protocol, and confirmation-bound macOS installation |
| Schemas | [Schema and contract lifecycle](./reference/schema-contracts.md) | Canonical owners, mirrors, generators, versioning, and retirement |
| Local index | [Unified local index schema](./reference/unified-index-schema.md) | Current schema family, physical/parser versions, tables, generation, and migration rules; includes the accepted schema-11 cleanup indexes |
| Local recovery | [Unified index preservation and recovery](./runbooks/unified-index-recovery.md) | Preservation-first diagnosis and candidate rebuild; never relabel or destroy the only index |
| Sidebar recovery | [Collapsed dashboard sidebar rescue](./runbooks/sidebar-stranded-collapsed-rescue.md) | Current 0.1.16 recovery for persisted collapsed navigation; removes only exact window-geometry defaults |
| Platform support | [Platform support and qualification](./reference/platform-support.md) | Released Electron 0.1.24 across four targets, exact artifact assurances and owner-accepted unperformed qualification |
| Production | [Production service operations](./runbooks/production-operations.md) | Read-only observation, deploy/migration gates, private owner erasure, containment, rollback, and recovery boundaries |
| Production edge modes | [Production edge modes](./runbooks/production-edge-modes.md) | Maintained; not yet operational until P1, the first typed worker-mode edge deploy. Until then Production service operations governs Cloudflare. Follows the accepted edge-proxy decision; grants no deploy, fence or cutover authority |
| Telemetry activation | [Protected telemetry runtime activation](./runbooks/2026-09-22-telemetry-runtime-activation.md) | Migration, reconciliation, deploy, post-deploy verification, and owner-only independent usage/performance activation on the Worker; owner-only performance activation on the Google Cloud origin (source-verified, never run live) |
| Historical spend repricing | [Bounded historical spend repricing](./runbooks/2026-10-09-historical-spend-repricing.md) | Bounded saved-cohort repricing and explicit current-owner-day correction with new versions, provenance and same-operation replay; deployed legacy lane had association refusals; preservation and correction require their own migration, deployment and publication gates |
| Community diagnostics | [Community allowance-band diagnosis](./runbooks/2026-08-13-community-allowance-band-diagnosis.md) | Current fit-cache and aggregate diagnosis; production writes remain owner-run |
| Contribution diagnosis | [Contribution completion funnel](./runbooks/2026-09-22-contribution-completion-funnel.md) | Aggregate-only receipt, activation, projection and publication queries; schema-qualified, read-only plans |
| Retired hosted APIs | [Hosted API retirement data gates](./runbooks/2026-08-27-hosted-api-retirement-data-gates.md) | Owner-run read-only D1 checks required before any future deletion of data retained after source-route retirement |
| Release verification | [Verify a TiboTattle release](./verify-release.md) | User-facing checksum, native trust, manifest, and evidence verification |
| Release trust | [Cross-platform release trust](./decisions/2026-08-18-cross-platform-release-trust.md) | Common evidence decision and artifact-specific native trust requirements |
| Release publication | [Cross-platform release publication](./runbooks/2026-08-18-cross-platform-release-publication.md) | Activation-gated multi-platform evidence and immutable publication order; not a support claim |
| macOS release | [macOS stable release](./runbooks/macos-stable-release-runbook.md) | Canonical build, signing, notarization, Sparkle, Homebrew, website, and GitHub release sequence |
| Agent release tooling | [Agent release operations](./runbooks/agent-release-operations.md) | Read-only doctor/status, native phase resume, shared production ownership and explicit recovery; not publication authorization |
| Publication reconciliation | [Exact release publication](./runbooks/release-publication-reconciliation.md) | Manifest-driven GitHub, ARM/Intel feeds, tap and website reconciliation; writes require explicit authorization |
| Early release qualification | [Synthetic admission and evidence reuse](./runbooks/release-qualification-admission.md) | Reviewed local proof cache and owning test lanes; not R7 or installed-app qualification |
| Migration rehearsal | [Release migration rehearsal](./runbooks/release-migration-rehearsal.md) | Deployed-prefix observation, populated synthetic upgrades and separately gated disposable remote syntax checks |
| macOS credentials | [Silent native Keychain migration](./decisions/2026-08-31-silent-keychain-migration.md) | Accepted prompt-free automatic-operation and explicit fallback contract; source and synthetic qualification do not prove the installed release |
| macOS distribution | [Homebrew distribution and macOS support](./decisions/2026-08-15-homebrew-distribution-and-macos-support.md) | First-party tap, uninstall boundary, and supported macOS floor |
| Public-site preview | [Public site local preview](./runbooks/2026-08-17-public-site-local-preview.md) | Maintained local rendering/inspection path; not deployment proof |
| Web-only release | [Web-only release](./runbooks/2026-08-17-web-only-release.md) | Maintained website publication lane and its release boundaries |
| Windows readiness | [Windows portability environments](./runbooks/2026-08-17-windows-portability-environments.md) | Development/qualification environments only; current release support is defined by the platform authority |
| R7 evidence | [R7 release-evidence receipt maintenance](./runbooks/2026-08-19-r7-release-evidence-receipt-maintenance.md) | Staleness rule and protected dual-runtime regeneration; not a routine documentation check |

## Pending decisions and in-progress plans

These entries are listed for discovery. They are not current authorities until
their status changes; current Cloudflare behavior follows the authorities above.

| Area | Document | Status | Boundary |
|---|---|---|---|
| Stranded telemetry recovery | [Recovery without a desktop release](./runbooks/2026-10-11-stranded-telemetry-recovery.md) | Source candidate | Guarded PostgreSQL v1.1 adoption and v1.2 owner recovery, with aggregate activation observations; qualify origin release, v1.1 admin assets, production preview, repair writes and publication separately |
| GCP fast path | [GCP fast path](./plans/2026-10-01-gcp-fastpath.md) | In progress | Analytics-refresh architecture, redesign register mapping, local synthetic parity rehearsal, sized cutover backlog and alignment with the OpenAI September 29 release; no production change |
| GCP replay parsing | [Internal analytics JSON replay](./decisions/2026-10-03-internal-analytics-json-replay.md) | Accepted internal last-value-wins decision; isolated source candidate | Native parsing is explicit at two GCP reconstruction callsites; raw ingress and default correction callers remain strict; integration and performance qualification pending |
| GCP edge proxy | [Thin Worker edge proxy](./decisions/2026-10-01-thin-worker-edge-proxy.md) | Accepted 2026-10-02; implementation and cutover pending | Production Worker as a thin edge (worker, fenced, gcp) in front of an IAM-private Cloud Run origin, from an owner-authorized cutover; current Cloudflare behavior unchanged; no readiness claim |
| GCP cutover window | [GCP cutover window](./runbooks/gcp-cutover-window.md) | Draft | Steps H.1 to H.8 with preconditions, attestations, abort path and tooling status; not operational and authorizes nothing |
| GCP origin rollout | [GCP origin rollout](./runbooks/gcp-rollout.md) | Draft | Preflight, build, migrate and roll with the accepted per-migration write outage and an explicit scheduler pause and resume; forward only; includes the migration 0079 community model speed order |
| GCP scheduler resume | [GCP scheduler resume](./runbooks/gcp-scheduler-resume.md) | Draft | Triggers created paused and resumed only explicitly; state model, pause and resume steps; pause and resume tooling not built |
| GCP ops probes | [GCP ops probes](./runbooks/gcp-ops-probes.md) | Draft | The content-free runtime liveness probe, the backup-audit probe and the log-redaction marker; line contract, unavailable reasons, open owner decisions; not registered or run in any project |
| GCP brake and incidents | [GCP brake and incidents](./runbooks/gcp-brake-and-incidents.md) | Draft | Brake to fenced only, then fix forward; incident classes; brake thresholds and escalation not recorded |
| GCP catalog signing | [GCP catalog manifest signing, key custody and rotation](./runbooks/gcp-catalog-manifest-signing.md) | Draft | Owner-run signing with the Keychain `secret` helper, never in CI or Secret Manager; pinned public keys and the limits of rotation and recovery |

## Lifecycle evidence

The [API lifecycle review](./reviews/2026-08-26-api-lifecycle-review.md) records
the source-level removals merged in PR #78. It is an implementation record, not
an assertion that an installed release or deployed service has already adopted
those removals.

That review's preserved self-service deletion route is historical. The
[2026-08-30 decision](./decisions/2026-08-30-self-service-deletion-retirement.md)
subsequently retires it in source; it does not remove retention/restore
obligations or establish that the service or installed app has changed.

Documents not listed as authorities are records or supporting context, not
current operational instructions:

- **Decisions** remain only when the accepted contract still explains or
  constrains the current system.
- **Receipts and QA** prove only the exact checkout, command, environment,
  artifact, and date they name. Retain them only for an enduring release,
  recovery, compliance, or regression purpose.
- **Audits, reviews, investigations, research, and reports** remain only when
  their findings still have audit or recovery value.
- **Plans and goals** describe intended work, never implementation or release
  state. Delete completed, abandoned, or superseded plans after durable results
  are incorporated into code, tests, decisions, and maintained authorities.
- **Design records** remain only for durable product rationale; current
  implementation status comes from source and the authorities above.

Every retained dated Markdown record requires `title`, `date`, `type`, and
`status` frontmatter. Status `current`, `canonical`, `maintained`, or
`operational` is valid only for a document listed in this index.

## Maintenance workflow

1. Search every tracked file for affected document paths and basenames, including
   current authorities, READMEs, public docs, disclosures, templates, scripts,
   comments, fixtures, ignore files, and security allowlists.
2. Update code-derived documentation tests and generated mirrors with the
   source change.
3. Delete superseded prose and repair every inbound link; do not add an
   `archive` folder merely to avoid deletion.
4. Run `npm run docs:check` and `npm run test:preflight`, then the owning
   contract or release gate.
5. Re-read rendered Markdown and distinguish source, runtime, artifact, release,
   updater, and deployment claims before reporting completion.

The repository root [README.md](../README.md),
[CONTRIBUTING.md](../CONTRIBUTING.md), [SUPPORT.md](../SUPPORT.md), and
[SECURITY.md](../SECURITY.md) are the maintained public/developer entry points.
