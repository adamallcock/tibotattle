---
title: TiboTattle 0.1.36 release publication receipt
date: 2026-12-28
type: receipt
status: verified
---

# TiboTattle 0.1.36 release publication receipt

This December 28, 2026 UTC record separates publication of the app,
updater availability and hosted service changes from the first subsequent
contribution and publication of new community data.
[Release notes](../../release-notes/0.1.36.md) ·
[Platform checks](../reference/platform-support.md#0136-artifact-qualification)

## Immutable GitHub release

[GitHub release 501429145](https://github.com/adamallcock/tibotattle/releases/tag/v0.1.36)
became public at 20:53:56 UTC. Three independent GitHub lookups matched the
immutable latest release. The [annotated tag](https://github.com/adamallcock/tibotattle/tree/v0.1.36)
has object `bd861df70b8e56556bfeb9057b7932afd2d9fe4f` and resolves to
[source 35de035ec](https://github.com/adamallcock/tibotattle/commit/35de035ecf32eb98ed72db00599efc9c599d5e16).
That tree matches the merge of [#357](https://github.com/adamallcock/tibotattle/pull/357).
It includes timing parser v24 from [#356](https://github.com/adamallcock/tibotattle/pull/356).
The preceding public build was 0.1.34. The tagged 0.1.35 candidate stayed
unpublished after a staging check exposed a retry loop at the request limit.

All 20 public files matched the approved lengths and SHA-256 digests.
The release attestation covered the annotated tag and all 20 files.
Each freshly downloaded file also passed individual attestation verification.
The [installer manifest](https://github.com/adamallcock/tibotattle/releases/download/v0.1.36/release-manifest.json)
has SHA-256 `653ddd3716923fdbbbafd7aa4cfb3f4fec09aaa7f08cfb7c898256a5a13458cd`.
Per-installer SBOM and provenance fields are null.
[All release checksums](https://github.com/adamallcock/tibotattle/releases/download/v0.1.36/SHA256SUMS-ALL-RELEASE-FILES) ·
[Changes since 0.1.34](https://github.com/adamallcock/tibotattle/compare/v0.1.34...v0.1.36)

## Release qualification

The four installers use build `2026122801` and the Mac apps use bundle
version `1044`. All nine accepted workflow archives matched their GitHub
digests. The [platform matrix](../reference/platform-support.md#0136-artifact-qualification)
links each run and describes the remaining limits. A separate Windows
portability check revealed a test that compared module paths using native
directory separators. [PR #360](https://github.com/adamallcock/tibotattle/pull/360)
corrected the assertion. Both Windows environments passed on that change.
The signing and installer runs passed on the frozen tag itself.

All ten R7 receipts were regenerated and checked. The decisions on
[Node 24.14.0](https://github.com/adamallcock/tibotattle/blob/v0.1.36/generated/r7-release-decision-node24.14.0-v0.1.json)
and [Node 26.2.0](https://github.com/adamallcock/tibotattle/blob/v0.1.36/generated/r7-release-decision-node26.2.0-v0.1.json)
remain `release_open`. The same 19 resource limits remain unresolved.

Both installed Mac builds started offline with sharing off, loaded the
signed v3 catalog online and reopened offline with a verified copy.
Readers extracted from all four installers agreed on the catalog and
rejected altered payloads and signatures. The production timer in a separate
Node exercise made one request after 131 seconds. It restored all 49 models
on offline restart. With identical synthetic usage, Astra 6.3 was unpriced
on December 10, 2026 and priced on December 11.

## Update channels

Four Electron feeds point to the ten verified download files. The two
native Mac appcasts point to the signed installers. Both publication locks
were released. An independent download matched the SHA-256 digests and
lengths for all six feeds, all ten Electron files, both native Mac
installers and both native release manifests.

| Public feed | SHA-256 | Verified downloads |
| --- | --- | --- |
| [Electron for Apple silicon](https://updates.tibotattle.com/electron/stable/darwin-arm64/latest-mac.yml) | `3ceba264f635448abfe0a50eae262f750a7f254c52a9c8cb7694e3ff8d32a1e5` | 4 |
| [Electron for Intel Mac](https://updates.tibotattle.com/electron/stable/darwin-x64/latest-mac.yml) | `bdcdd82536924d5344636d431c92bd4b23ab445d80da198a0431fdef2ffd836e` | 4 |
| [Electron for Linux x64](https://updates.tibotattle.com/electron/stable/linux-x64/latest-linux.yml) | `d77c0798eacf4e3138ea4e50269a2a0c7a47f0c20cce0779f481d236b04e9c4d` | 1 |
| [Electron for Windows x64](https://updates.tibotattle.com/electron/stable/win32-x64/latest.yml) | `3aaab4ba72609d0c9934dce6bd0cb05519b612c2e1954c2e33b380c35b232ec3` | 1 |
| [Sparkle for Apple silicon](https://updates.tibotattle.com/appcast.xml) | `76b3f10a1b2dffc9787e014090b70f5de25620cda2f7793c09337012bb6430ee` | Installer and manifest |
| [Sparkle for Intel Mac](https://updates.tibotattle.com/intel/appcast.xml) | `d837c5c99a2c690c902f39cd55e22c27d7f6e86e681c2c70249957e4f4e56aac` | Installer and manifest |

## Installed Mac updates

Disposable Macs used the public feeds to install and reopen 0.1.36.
Each upgrade preserved retained rows, preferences, salt and sharing opt-out.
Restarting the app produced no duplicate rows. Both Electron upgrades also
indexed new activity after restarting. The runners used synthetic profiles.

| Starting app | Apple silicon | Intel |
| --- | --- | --- |
| Electron 0.1.34 | [Plan](https://github.com/adamallcock/tibotattle/actions/runs/52387900234) · [Install](https://github.com/adamallcock/tibotattle/actions/runs/52388178920) | [Plan](https://github.com/adamallcock/tibotattle/actions/runs/52387920089) · [Install](https://github.com/adamallcock/tibotattle/actions/runs/52388236175) |
| Native 0.1.18 | [Sparkle transition](https://github.com/adamallcock/tibotattle/actions/runs/52390171497) | [Sparkle transition](https://github.com/adamallcock/tibotattle/actions/runs/52390183021) |

## Homebrew

The [Homebrew cask](https://github.com/adamallcock/homebrew-tap/commit/6aebe742200348400a9c0d944b507372dc7d848b)
passed [audit, installation and removal](https://github.com/adamallcock/homebrew-tap/actions/runs/52390142681)
on both Mac architectures. A separate read of the tap's main branch matched
the candidate cask and the SHA-256 digests of both public disk images.

## Website downloads

The [public website](https://tibotattle.com/) served
[revision a21707884](https://github.com/adamallcock/tibotattle/commit/a2170788436b6cfc7845cbffd602fc3e164dce31)
from [PR 361](https://github.com/adamallcock/tibotattle/pull/361).
The site manifest SHA-256 was `e1ae688b1ab1cbeeddaa7bca43ae8b1f8ed5136c604664c9c3cb51a516c4121e`.
The deployment record and website archive passed a second read.

During propagation, one crawler request and the first mobile browser
returned links to 0.1.34. Subsequent ordinary and cache-busted requests
matched 0.1.36. All 40 deployed files matched the website manifest.
The same deployment remained in place.

Separate desktop and mobile browsers verified all four download panels
and the [verification guide](https://tibotattle.com/docs). The four links,
lengths and checksums matched the public release. Cache-busted requests
verified the social metadata and the 1200 × 630 PNG. The site allowed
crawler access. Both catalog URLs still served identical signed v3 bytes.

## Hosted service

A proposed replacement with a different occurrence ID can conflict
with a previously accepted event. Similar timestamps and quantities alone
cannot distinguish a moved event from two real observations. Existing
duplicate checks still reject that replacement. When both sides support it,
a device can request a plan that holds older evidence and checks a
contiguous later range. An upload receipt alone grants no activation.
The app checks the committed result before advancing its sync status.

The hosted staging exercise refused a conflicting full proposal and
accepted the eligible later day. It then accepted an additional day.
Replaying each request returned the original generation, digest and
range. Staging access was closed after testing. A separate synthetic
exercise with the tagged desktop code recovered all five rate-limited
requests. A slow activation completed after the proxy timed out. The client
verified the result without sending additional chunks. There was one journal
change across the successful activation and its retries.

The [compatible edge](https://github.com/adamallcock/tibotattle/pull/359)
deployed first with the existing website. A verified on-demand backup
completed at 20:46:07 UTC before migrations 0081 and 0082.
The [API](https://github.com/adamallcock/tibotattle/pull/358) served
[d33b8c2ae](https://github.com/adamallcock/tibotattle/commit/d33b8c2aeef442d00687eb4a75bcb3ea57a36062)
at 100% of traffic by 20:48:06 UTC. The service and five jobs used the
same approved image. The maintenance check passed and both schedules
were enabled again by 20:49:17 UTC.

The public comparison matched all 456 existing days and 7,202,722 usage
events. It found no differences in per-day quantities, price data, allowance
evidence or revisions. The last published evidence was December 18, 2026.
The authenticated allowance preview loaded for the combined, plan and model
views using signed catalog v3. The dashboard now distinguishes receipt of
an upload, activation of its date range, analytics processing and publication.
Later daily evidence depends on a successful activation and a subsequent
refresh. No manual historical correction was applied during publication.

## Catalog and historical prices

At 21:37 UTC on December 28, the production status check confirmed
kernel 39, manifest 3 and pin event 1. Of 456 dates queued for replay,
134 had completed and 322 awaited a first attempt.

At 21:40 UTC the website and desktop readers agreed on all 456 published
days. The current pricing method and table applied to 149 days. Another
307 carried a verified earlier table. Individual events could still lack
a price. A date can already carry current prices before its turn in the
replay queue, so these counts answer different questions.

All 12 public model performance views used manifest 3. Their reporting
windows ended on December 27. An empty comparison can still have a current
reporting window. The last day of accepted usage is reported separately.
