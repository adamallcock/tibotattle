---
title: TiboTattle 0.1.34 release publication receipt
date: 2026-12-23
type: receipt
status: verified
---

# TiboTattle 0.1.34 release publication receipt

This December 23, 2026 UTC snapshot covers the desktop release, updater
channels, website and initial signed catalog activation. It records the
completed replay batches and outstanding work separately from release
availability.
[Release notes](../../release-notes/0.1.34.md) ·
[Platform qualification](../reference/platform-support.md#0134-artifact-qualification)

## Immutable GitHub release

[GitHub published 0.1.34](https://github.com/adamallcock/tibotattle/releases/tag/v0.1.34)
at 05:02:20 UTC. Release `494033764` was immutable and latest at readback.
The [annotated tag](https://github.com/adamallcock/tibotattle/tree/v0.1.34)
has object `4f842b4bb70b613414fbca1a9708d5964c2e5f17` and resolves to
[source 9ca2c1f9d](https://github.com/adamallcock/tibotattle/commit/9ca2c1f9dece0bdf1331142ea352fb2ea57d6986).
That tree matches [#344](https://github.com/adamallcock/tibotattle/pull/344).
The date on the frozen source preceded public availability by one UTC day.

GitHub's release attestation bound the tag and the SHA-256 digests of all
20 files. Fresh downloads matched the frozen sizes and digests.
The [installer manifest](https://github.com/adamallcock/tibotattle/releases/download/v0.1.34/release-manifest.json)
has SHA-256 `2b68322b113719c8a1cd36d7a9f53c0cceecc36990939a75fd04220d8380b96b`.
Per-installer SBOM and provenance fields are null.
[All release file checksums](https://github.com/adamallcock/tibotattle/releases/download/v0.1.34/SHA256SUMS-ALL-RELEASE-FILES) ·
[Changes since 0.1.33](https://github.com/adamallcock/tibotattle/compare/v0.1.33...v0.1.34)

## Release qualification

All four installers use build `2026122101`. The nine accepted workflow
archives matched their GitHub digests. Both Mac apps and disk images
passed signing, notarization, ticket stapling and Gatekeeper checks
with bundle version `1042`. The
[platform matrix](../reference/platform-support.md#0134-artifact-qualification)
links to the prepublication runs and records their limits.

The ten regenerated R7 receipts passed validation. The decisions for
[Node 24.14.0](https://github.com/adamallcock/tibotattle/blob/v0.1.34/generated/r7-release-decision-node24.14.0-v0.1.json)
and [Node 26.2.0](https://github.com/adamallcock/tibotattle/blob/v0.1.34/generated/r7-release-decision-node26.2.0-v0.1.json)
retained the `release_open` outcome. The 19 resource bounds remained
unresolved and their configured limits stayed the same as in 0.1.33.

The installed Mac catalog checks on
[Apple silicon](https://github.com/adamallcock/tibotattle/actions/runs/51146089207)
and [Intel](https://github.com/adamallcock/tibotattle/actions/runs/51146096135)
started offline, accepted the published v3 file and reopened offline
with the verified cache. They used the installed artifacts and the
[test harness from #346](https://github.com/adamallcock/tibotattle/pull/346).
A separate check used the catalog readers extracted from all four
installers. It covered valid and altered signatures, cached delivery,
offline fallback and event-date pricing.

A separate Node exercise used the common code extracted from the
installers and the normal production timer. It made one catalog request
after 143 seconds, accepted v3 and restored all 49 model rows on an
offline restart. With identical synthetic quantities, Astra 6.3 usage
remained unpriced on December 10, 2026 and used the new rate on December 11.
This exercise covered the packaged reader. The installed Mac checks above
covered the application runtime.

## Stable updater feeds

The independent check began at 06:23 UTC. It downloaded all six feeds,
ten Electron download objects and both native Mac installers and manifests.
Their sizes and SHA-256 digests matched the accepted release files.
The updater operations finished with both locks released. At 08:50 UTC
a repeat check matched all six feed digests, the 20 GitHub asset digests
and both installer checksums in the Homebrew cask.

| Public feed | SHA-256 | Verified downloads |
| --- | --- | --- |
| [Electron for Apple silicon](https://updates.tibotattle.com/electron/stable/darwin-arm64/latest-mac.yml) | `4d89add5f71475567f1e48aa95d8f7d71851f95825741dd3ac706f34e287397b` | 4 |
| [Electron for Intel Mac](https://updates.tibotattle.com/electron/stable/darwin-x64/latest-mac.yml) | `6eafb375775174619a5c297545e6864e3468531eb9eae5f1dd378c0038c82fd5` | 4 |
| [Electron for Linux x64](https://updates.tibotattle.com/electron/stable/linux-x64/latest-linux.yml) | `1552c9f359cf3b6d3fe4feed9c53a14460a5124d30841bb8064528d80930ac07` | 1 |
| [Electron for Windows x64](https://updates.tibotattle.com/electron/stable/win32-x64/latest.yml) | `689d7e2c4844e3b3a7cf0eaf0015e3e26aeaaf56e8a6c5f88d6d88ba9989e71d` | 1 |
| [Sparkle for Apple silicon](https://updates.tibotattle.com/appcast.xml) | `db429ca2b00d241911b58970c5690472d9c12950337921eb90249cb4df2834fa` | Installer and manifest |
| [Sparkle for Intel Mac](https://updates.tibotattle.com/intel/appcast.xml) | `6043368a8b7799a5c46e914cd84ac9065c120592edb845462786949731bb9e84` | Installer and manifest |

The first Intel Sparkle attempt stopped before the feed write. The edge
could not process an installer of this size within its memory budget.
After [the streaming verifier fix](https://github.com/adamallcock/tibotattle/pull/348),
the release operator verified the unchanged public and origin files and
resumed the same approved update. The completed Apple silicon feed stayed
in place throughout recovery.

## Installed Mac updates

Disposable hosted Macs started with an older app, followed the public
feed and reopened the installed 0.1.34 app. Each link leads to the
corresponding workflow evidence.

| Starting app | Apple silicon | Intel |
| --- | --- | --- |
| Electron 0.1.33 | [Plan](https://github.com/adamallcock/tibotattle/actions/runs/51253486363) · [Install](https://github.com/adamallcock/tibotattle/actions/runs/51253807418) | [Plan](https://github.com/adamallcock/tibotattle/actions/runs/51253492621) · [Install](https://github.com/adamallcock/tibotattle/actions/runs/51253812311) |
| Native 0.1.18 | [Sparkle transition](https://github.com/adamallcock/tibotattle/actions/runs/51265271874) | [Sparkle transition](https://github.com/adamallcock/tibotattle/actions/runs/51265278596) |

## Homebrew

The [updated cask](https://github.com/adamallcock/homebrew-tap/commit/c8ef171caa8b8cc6d4776b8c30209d93f3875bf2)
passed its [native audit on both architectures](https://github.com/adamallcock/homebrew-tap/actions/runs/51258870164).
The independent check matched the cask file on the tap's main branch to
the approved release input.

## Website downloads

The [public site](https://tibotattle.com/) served
[revision c3334e9ac](https://github.com/adamallcock/tibotattle/commit/c3334e9aca7a5f6605cdeac8baf38d819d7486a0).
The site manifest SHA-256 was
`de4280d4708eb4ec77457d442faea79c75210fa260419e747b04c98651552e37`.
The initial read returned a different manifest digest. The release
operator kept the deployment locked. Ordinary and cache-busted reads
then returned the expected bytes. The reconciler verified the active
revision and configuration and released the original operation at
06:30 UTC. No second deployment was needed.

Independent checks covered 24 public requests and all four installer
downloads. At 1280 and 390 CSS pixels, the browser verified the platform
tabs, checksums, help pages, sharing guidance and published performance
charts. Retained estimates with earlier pricing were labelled separately.
Twitter and Open Graph crawler requests returned the expected page metadata,
robots policy and 1200 × 630 PNG with the correct image content type.

## Signed catalog and hosted replay

The [v3 envelope](https://tibotattle.com/catalog/v1/manifest-3.json)
matched the [public latest pointer](https://tibotattle.com/catalog/v1/latest.json)
and the production signature check. The exact envelope SHA-256 was
`12eca38cc369b452a297484052ad3bb7bf6f0e7b4f720aa1a002b77a29b4f883`.
Its signed payload digest was
`4deb6a24d3800f16a6b58ef0237fbed96a61f408e9f4bb92ff133fb31bbd365b`.
The production registration contained 226 cards. The initial signed
catalog was equivalent to the compiled one for the reviewed inputs.

The [initial API revision](https://github.com/adamallcock/tibotattle/commit/7f3ff20b89c45aeab8174a65a635dd08de435bbb)
selected v3 on kernel 37 after the compiled baseline completed. The
first signed full refresh finished at 04:52 UTC on December 23. It completed
64 of the 456 queued days. Of those 64 days, 63 received only the new
catalog stamp. September 18, 2025 moved from pricing method 0.5 to 0.6.
All 456 public days retained their usage totals, estimated amounts and
coverage. Of these, 412 had numeric estimates and 44 remained unavailable.
The allowance preview was available and all 12 published performance views
identified v3. Daily scheduling resumed and passed its health checks.

At that checkpoint 392 days still awaited replay. None of the attempted
days remained pending. May 23, 2026 had no published day before activation
and remained withheld. The snapshot makes no claim about its cause, a
recovery of missing model names or the completion of the remaining queue.

### Rehearsal after a failed refresh

The second full run stopped during the source read at 04:59 UTC with
`ANALYTICS_V2_CATALOG_REPLAY_SOURCE_UNAVAILABLE`. The error did not
identify which source guard had fired. The execution ended after 142
seconds. The queue stayed at 64 completed dates. An independent check
at 07:15 UTC matched every daily payload and all 12 performance views
from before the failure.

[The replay repair](https://github.com/adamallcock/tibotattle/pull/349)
uses prior usage counts to size the next batch. Publication still requires
evidence from the source snapshot and a second check under lock. A date
that fails verification stays pending. Its earlier results are retained.

In isolated staging, the service advanced from kernel 37 to 39 with v3
selected. It then rolled back to compiled pricing and returned to v3.
Each change queued the same synthetic day once. Independent database
checks found all three queue entries complete, including the original
activation. Both replays retained the one existing daily aggregate.
The owner-day, price and preview records used kernel 39 and v3. The
temporary verification job was removed.

### Retaining historical pricing evidence

At 08:12 UTC the [first kernel 39 deployment](https://github.com/adamallcock/tibotattle/commit/986335b2a67b6a6ea85949ee68adf2bdbcc0e022)
reached production. Before resuming scheduled analytics, we compared all
456 public days with the last successful replay. The 63 days from
September 19 through November 20, 2025 showed their older catalog labels
again. Their amounts, usage, coverage, revisions and publication times
were unchanged. The completion ledger still counted all 64 days.

[The reader correction](https://github.com/adamallcock/tibotattle/pull/350)
lets kernel 39 verify the existing kernel 37 evidence for this signed v3
catalog. It checks the active pin, the original run, the pricing rules,
the current published revision, its saved inputs and the exclusions.
It cannot mark a date complete. A new pin or a different kernel needs
its own evidence.

In private staging, another full refresh processed one synthetic owner-day
without refusals. No dates were queued. A database readback found one
additional completed run, the same stored day, all three existing replay
entries complete and the same signed selection.

At 09:18 UTC [the updated reader](https://github.com/adamallcock/tibotattle/commit/313817df47028d6f5d5b19d5999c2516f1e9687f)
reached production. The same 63 days still showed the older labels.
A read-only count confirmed that every one of those days had two valid
records against the same published revision. The reader had selected an
earlier kernel 28 repricing before checking the signed kernel 37 result.

[The ordering change](https://github.com/adamallcock/tibotattle/pull/351)
checks current evidence first, then the compatible signed result, then
the older repricing. A PostgreSQL regression test reproduced the overlap
on the deployed code. It also checked how the reader handles a changed
source, a missing proof, rollback and a new pin. The change leaves the
price calculation, the stored evidence and the refresh job unchanged.

The staging revision passed the access and readiness checks. Its full
refresh processed the same synthetic owner-day with no blocked dates or
refusals. A second database check found only the expected new run. The
three existing replay entries remained complete and the saved aggregate
was unchanged.

All 14 pull request checks passed. In the [post-merge run](https://github.com/adamallcock/tibotattle/actions/runs/51302777402),
a separate test of a census with 1,025 contributors exceeded its 30-second
timeout. The complete test file passed three times locally. The same
[CI partition](https://github.com/adamallcock/tibotattle/actions/runs/51302777402/job/158499267558)
passed all 1,642 tests on the second attempt, with the original limit.
The contributor test took 12.6 seconds. All 14 post-merge checks passed.

At 10:47:54 UTC [the corrected API reader](https://github.com/adamallcock/tibotattle/commit/8a6f2b972bd3d203a91629b3ad570c38635ba550)
reached all production traffic. Its five jobs used the same image. The
website revision, migration manifest and refresh settings were unchanged.
Maintenance resumed and completed a scheduled run.

The signed v3 selection still had 64 completed dates and 392 pending.
Every one of the 456 daily payloads matched the last good baseline from
the first signed refresh. Four additional requests with different date
ranges missed the edge cache and independently matched the same records.
Relative to the preceding reader, the 63 dates regained the signed
catalog label without a change to usage, amounts, coverage, pricing
method, release time or revision. All 12 performance views reported v3.
The allowance preview covered 66 dates.

The daily refresh schedule resumed at its previous 03:00 UTC setting.
The first full refresh on the repaired service started at 10:50 UTC
with the same four workers and no configuration overrides.

### Production verification after the replay repair

The full refresh finished at 16:15:52 UTC after 5 hours 25 minutes.
It completed November 21 through December 1, 2025. All 11 days received
the signed catalog label. None needed a new daily revision. The original
64 completions remained valid. The aggregate database check, signed
operator status and independent public reads agreed.

| Check on December 23 | Verified result |
| --- | --- |
| Signed selection | v3, event 1, kernel 39, 226 price cards |
| Replay | 75 of 456 dates complete, 381 pending, no attempted dates still pending |
| Public history | 412 numeric estimates and 44 unavailable, with no dates added or lost |
| Compared with the pre-activation baseline | Unchanged usage totals, amounts and coverage on all 456 dates |
| Performance | All 12 published views used v3 |
| Allowance preview | 65 dates from October 15 through December 18, 2026 |

The 70-day preview window advanced by one day. October 14 left the
preview and remained in daily history. The cached client showed the
same 65 dates as the live response. May 23, 2026 remained the only
withheld date in this run. The nine refusals had the same breakdown
as before the repair. The evidence does not identify which refusal
explains that date.

The registry check confirmed that the new full run used kernel 39
and v3. The saved-input repricing ledger was unchanged. The temporary
verification job was removed. A final check matched the 20 release
asset digests, all six updater feeds, the Homebrew cask and the public
website, including the social previews.

### Remaining replay work

Count completions from the operator status. Ninety public dates carried
the active price registry, including 15 that already had that identity
before activation. The ledger established completion for 75 dates.

Applying the [batch selector](https://github.com/adamallcock/tibotattle/blob/8a6f2b972bd3d203a91629b3ad570c38635ba550/apps/worker/src/analytics-v2/catalog-recompute-store.ts)
to the remaining public usage counts gave **151 batches**, including
96 single-day batches. Sixty-two dates individually exceeded the
40,000-event planning threshold. This estimate assumes an unchanged
calendar, no smaller retries and no deferrals. The selector initially
suggested 22 dates for the run above and only 11 completed. With one
scheduled run per day, allow months for the backlog and check progress
after each run. Individual dates can still exceed the source check limit.

Keep the signed selection in place. Before another price promotion or
saved-input repricing, verify zero pending dates and a successful full
refresh. Check the original inputs separately before attempting any
recovery of missing model names.

[Catalog publication](../runbooks/2026-12-20-catalog-publication.md) ·
[Hosted activation and recovery](../runbooks/2026-12-21-hosted-catalog-activation.md)
