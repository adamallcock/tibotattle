---
title: Signed model catalog implementation and acceptance
date: 2026-12-20
type: plan
status: implemented
---

# Signed model catalog implementation and acceptance

Implemented from main `cec142203` on `codex/remote-model-catalog`. The
[December review](../reviews/2026-12-20-remote-model-catalog.md) records
the original branch map, baseline observations and known counterexamples.
This change is local. Production signing, deployment and changes to live
databases remain separate operations.

## Work and acceptance

1. Recover reviewed data authoring, canonical projection, history and signed
   distribution. Reproduce all 58 models and 226 price cards of 0.1.33
   exactly, including source order, UTC instants and registry identity.
   Keep trust channel, executable code and plan authority out of remote data.
2. Support reviewed Codex models, unknown to known-unpriced to priced,
   and explicit effective-dated replacements for existing models. Test gaps,
   overlapping cards, zero usage, cache components, fast tiers and provenance.
   Preserve today's event-time calculation and frozen upload contracts.
3. Transfer a verified catalog to a running desktop companion. Check offline
   startup, periodic fetch, bounds, signatures, predecessor continuity, durable
   adoption, interrupted refresh, cache identity, restore and rollback by
   forward correction. Inspect the dashboard's verified names, coverage,
   exports and freshness. Keep unreviewed names private.
4. Pin reviewed data across hosted recognition, pricing, historical replay
   and public display. Reconcile retained events before recognition. Compare
   impacts privately before commit, preserve published history and guard
   concurrent updates. Rehearse on disposable PostgreSQL, keeping source
   results distinct from the deployed API and edge branches.

## Decisions and evidence

- Keep the desktop and current main changes on the requested fresh branch.
  The serving API and edge have different source histories. Exercise the same
  contracts separately on `codex/remote-model-catalog-api` from `2272e70e7`
  and `codex/remote-model-catalog-edge` from `3358cc6fb`. Recheck the deployed
  revisions before any rollout. Do not replace either service with main.
- The separate `codex/catalog-refresh-rehearsal` branch tested the case where
  the refresh work at `fdc4287c2` ships before the API change. The two
  candidates allocate overlapping analytics registry entries after 35.
  The rehearsal preserves the refresh entries through 38 and records the
  combined inputs at 39. The agreed catalog-first order below supersedes this
  experiment. Keep its registry out of the release candidates.
- Prepared version 3 preserves the compiled 58 models and 226 price cards.
  Its canonical payload occupies 564,390 of 778,240 bytes. Verification starts
  at its pinned digest following the historical version 2. All rehearsal
  signatures use ephemeral local keys. See the
  [publication runbook](../runbooks/2026-12-20-catalog-publication.md).
- The fixed-code loopback test uses the real publisher, HTTP polling, private
  state, SQLite, an accounting child and the companion routes. Versions 3–10
  exercise unknown, known without prices, first price, a split and a correction
  for both new and existing models. Three one-million-token inputs cost
  $6, $10 and $8 across the first series, and $0.60, $1 and $0.80 across the
  second. A final display-only change preserves amounts. Boundary assertions
  caught a per-day memoization error. Overview,
  timeline, work reports, saved totals and the usage reader now agree.
  Bad signatures and regressions leave the held version intact. Offline
  restart restores the last good version. Frozen uploads stay byte-identical.
- Hosted activation uses a private review followed by an explicit pin. Local
  PostgreSQL 17 checks exercise both migration histories, input changes under
  identical published totals, and stale review rejection. Compiled collection
  and consent rules still govern what may be uploaded. A reviewed name alone
  cannot make a previously discarded event available for historic replay.

## Local acceptance on 2026-12-21

The [joined rehearsal](../../test/catalog-e2e.test.js) passed with main on
all surfaces and with the desktop using the separate API and edge checkouts.
The [hosted runbook](../runbooks/2026-12-21-hosted-catalog-activation.md#rehearse-locally)
lists both invocations. The operator tools reproduced all seven successors
from the editable source while the application stayed fixed. The same
synthetic signatures and bytes went through
immutable staging, the PostgreSQL operator, the refresh job, the public API
and browser cache, promotion and the running companion. Each rehearsal
built 15 release sites from separate test commits and served them through
the website Worker locally. Main and the website agreed on every feed digest.
Checks covered exact signed JSON, the release manifest, revalidation after
promotion and missing files. No upstream request was needed.

Twenty API reads per replay covered pending and settled days, rollback to
the built-in table and re-activation. The web reader retains the service's
registry identity even after the last signed day has been replaced. The
initial four PostgreSQL 17 CI groups passed locally with no skips on both
source lines, with 763 tests on main and 948 on the API branch. The replay
now also checks that four refresh workers produce the same results as an
inline repeat without publishing another revision.

The separate [sharing test](../../test/contribution-accountless-client-local-worker.e2e.test.js)
uses a disposable local Worker. The base migrations alone left the history
retention triggers missing, so a disconnect after a successful replay
returned HTTP 503 even on unchanged main. The fixture now installs the
same journal and retention bridges as the Worker ownership test. Disconnect
revoked all upload authority, preserved the exact accepted head and all five
records, and a subsequent opted-out sync made no request. To repeat locally
with the Worker dependencies installed, run

```sh
TIBOTATTLE_RUN_LOCAL_WORKER_E2E=1 node --test --test-concurrency=1 test/contribution-accountless-client-local-worker.e2e.test.js
```

Browser checks on the synthetic nine-million-token fixture showed $8.60 with
the new name unpriced, $14.60 with the first price and $16.80 after both
corrections. Unpriced events decreased from five to two. Usage quantities
stayed constant, including offline. The public site showed correction dates,
mixed pricing and rollback state in English, Spanish and Simplified Chinese.
Concurrent startup exposed a pre-existing race in the collector database.
The new database is now private before the first SQL statement. The affected
account-switch test passed 25 consecutive runs after the fix.

The main product gate passed. A development macOS arm64 package opened
and quit cleanly. The extracted application files also passed the joined
rehearsal under Electron's Node runtime using a separate test harness.
The development channel keeps automatic catalog checks disabled.

## Release qualification on 2026-12-21

The [0.1.34 candidate](../../release-notes/0.1.34.md) keeps the format-14
index introduced in 0.1.33. The four published predecessor installers
matched the release manifest. Both Mac images also matched their updater
archives at the application archive level. With synthetic history created
by each predecessor's own JavaScript, the new reader preserved the model
token IDs, quota history and opt-out state. New activity added one event
and repeating the scan added none. These were archive checks on a Mac.

Use the [catalog-first order](../runbooks/2026-12-21-hosted-catalog-activation.md#catalog-first-then-the-optional-refresh-change).
The first local PostgreSQL 17 rehearsal used the service from `2272e70e7`,
the initial catalog service from `264b3369d` and the initial combined
refresh from `6a76342c9`, in that order. Replaying the same version 5 after changing
the calculation left the public days, contribution versions and archived
inputs unchanged. Both prior writers refused to regress. A rollback after
version 10 kept the unchanged built-in day distinct from the two days
priced by signed catalogs. Re-activation restored the expected costs.
The optional refresh still needs independent performance qualification.

The owner-authorized [R7 replay](../runbooks/2026-08-19-r7-release-evidence-receipt-maintenance.md)
regenerated all ten receipts locally on Node 24.14.0 and 26.2.0. Both
runtime checks passed against the candidate source. Repeated projections
matched within each workload and runtime. The decision on each runtime
remains `release_open` with 19 unresolved bounds, as in
[0.1.33](../receipts/2026-12-20-v0-1-33-release-publication.md).
Fresh receipts do not resolve those resource decisions. Recheck freshness
on the exact release commit and regenerate if the workload changes.

## Correction compatibility on 2026-12-22

The first rehearsal missed a constraint in primary migration 0076. The
old database admitted only v1 classification links. Owner maintenance
also lacked the signed selection available to ordinary intake. Use the
[forward migration and compatibility checks](../runbooks/2026-12-21-hosted-catalog-activation.md#preserve-existing-corrections-during-the-upgrade)
in the revised serving API `34e7d7a38`. The main and serving histories
each append the migration at their own next catalog number. Both keep
the existing checksums, analytics identifiers and compiled v1 proofs.

A shipped client then exposed a second problem. Fresh PostgreSQL owners
can have no analytics delivery row, and that row can lag for existing
owners. Both routes now bind the proof to the active journal head for
the current source. Activation locks both domain heads in format order
so that a pending maintenance backfill cannot change the proof's owner
revision during the transaction. The serving API's edge suite checks
both new social and accountless owners with local trust keys and a
production-mode origin. The separate reconciliation tests cover both
owner cohorts, changed identifiers and changed quantities.

The December 22 handoff adds two test changes and three runbook updates
to each earlier checkpoint. Runtime files and migration histories stayed
unchanged. Pair the service with edge `8c6926fa8`. Qualify the catalog
first, then use the path corresponding to the actual rollout. The two
refresh candidates are alternatives. Verify the deployed ancestry and
the exact release evidence before proceeding.

| Earlier checkpoint | Handoff | Kernel | Scope |
| --- | --- | --- | --- |
| `34e7d7a38` | `c21d6e1af` | 37 | Catalog on the production API source from PR 343 |
| `0b052d4fc` | `d84ac306f` | 37 | Catalog followed by scoped history reconciliation from `e69af3dc2` |
| `52b8012a0` | `e7f0f7374` | 38 | Optional refresh after catalog alone |
| `a7ea2d9e7` | `f902fba8c` | 38 | Optional refresh after catalog and scoped history |

The scoped PostgreSQL test on both history branches held an earlier
disputed day unchanged. One later event became eligible after activation.
The owner watermark changed once. Rollback and replay preserved the
proof and added no journal entry. These checks use synthetic history.
Applying a recovery to actual participants is a separate owner decision.

## Desktop price coverage on 2026-12-22

A model can be recognized today while an earlier event has no matching
rate. In the Linux ARM64 development app at `fd5e6411b`, a synthetic
100,000-token Astra 6.3 input on December 10 showed “No matching price”.
The same input on December 11 showed $0.80. The combined period kept
200,000 tokens and showed the $0.80 subtotal with 50% coverage. These
checks used the bundled rates and local fixtures.

The [display tests](../../apps/web/test/price-coverage-client.test.mjs)
distinguish an actual zero rate from missing prices and partially priced
usage. When only a previous version's Standard-rate subtotal is available,
the app labels the missing coverage and withholds component detail. The
catalog and price calculation are unchanged.

## Remaining release work

Version 3 is an unsigned candidate. Check the deployed versions, actual
catalog store and owner-held signing history before first publication.
The first production inventory check on December 21 found four existing
jobs on the origin image. The manual catalog job, its service account,
two project grants and the Cloud SQL user still needed provisioning.
Signed and installed app qualification, service and website deployment,
database changes and live readback remain outside this local rehearsal.
Existing 0.1.33 installations need an enabling app update before they can
use the feed. The API and edge commits are for their respective services.
