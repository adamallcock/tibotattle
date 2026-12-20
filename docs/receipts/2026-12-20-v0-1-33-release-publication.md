---
title: TiboTattle 0.1.33 release publication receipt
date: 2026-12-20
type: receipt
status: verified
---

# TiboTattle 0.1.33 release publication receipt

This December 20, 2026 UTC snapshot records the published installers,
updater feeds, Homebrew cask and download website. It separates the
installed tests on each target from the local recovery checks and the
production service rollout.
[Platform qualification](../reference/platform-support.md#0133-artifact-qualification)

## Immutable GitHub release

GitHub published [release 489698931](https://github.com/adamallcock/tibotattle/releases/tag/v0.1.33)
at **04:58:19 UTC**. Public readback at **04:59:24 UTC** confirmed that the
release was immutable and GitHub Latest resolved to `v0.1.33`.
Fresh downloads from the draft and the public release matched all 20
local files. At **05:01:50 UTC**, a second check verified the tag and
all 20 named SHA-256 digests in each asset attestation. The published
notes matched the tagged copy, and all three changelog links resolved.

The [manifest](https://github.com/adamallcock/tibotattle/releases/download/v0.1.33/release-manifest.json)
has SHA-256
`cf52ccefbc10945cd31aa4d328cbbca361c4ec30107aa46f30e4c87523dff7a2`.
The admitted asset inventory has SHA-256
`d82e7ef9956ae5e786b6e6a05cdd86dbe8282ee9ce6adb5af4fa4a2a0bf0fbf0`.
The per-installer SBOM and provenance fields are null.
[Checksums for all release files](https://github.com/adamallcock/tibotattle/releases/download/v0.1.33/SHA256SUMS-ALL-RELEASE-FILES) ·
[Changes from 0.1.32](https://github.com/adamallcock/tibotattle/compare/v0.1.32...v0.1.33)

## Source and replay checks

The [annotated tag](https://github.com/adamallcock/tibotattle/tree/v0.1.33) has object
`d99b61acd7562133dfca4a43a257d72baefb51e9`. It resolves to source
`cf09da61432c54edae1a1a18afbc8e30f37d1d4c`. [PR #338](https://github.com/adamallcock/tibotattle/pull/338) passed
all 15 checks and merged at `b9d141eae5d4cfbdb205a9695889b0eba57778f0`.
The tag and merge have the same tree,
`29a301472aa2d70c6ef7236e8398a98ff29f8cca`.
[Tagged source checks](https://github.com/adamallcock/tibotattle/actions/runs/50570775326) ·
[Four-target source build](https://github.com/adamallcock/tibotattle/actions/runs/50570788695)

The application code in `74393ac49720a50e6a96ded70f0299a17a3c522f`
passed 6,411 root tests with 44 conditional skips, 411 local companion
tests, 1,097 browser tests, 81 release site tests and 127 Mac transition
tests. Only the changelog changed between that commit and the tag.
The tagged source revalidated all ten regenerated R7 receipts on Node
24.14.0 and 26.2.0. Each decision retained the earlier `release_open`
outcome with 19 unresolved resource bounds.
[Node 24 decision](../../generated/r7-release-decision-node24.14.0-v0.1.json) ·
[Node 26 decision](../../generated/r7-release-decision-node26.2.0-v0.1.json)

The [release notes](../../release-notes/0.1.33.md) explain the one-way
local index upgrade and the date boundary for optional sharing of model
names, including custom names. Recovery requires evidence from the same
event. A record that only says `unknown` cannot supply a name by itself.

## Release qualification

The four installers use build `2026122001`. Both notarized Mac installers
use bundle `1041`. The nine accepted prepublication workflow archives
matched their GitHub digests. The tests used disposable runners and
synthetic histories.
[Installed platform tests and limits](../reference/platform-support.md#0133-artifact-qualification)

An offline Node replay verified the packaged application archives from
the signed 0.1.32 and 0.1.33 Mac apps on both architectures. It exercised
the one-way local index change, missing and retained source logs, older
reader refusal and the first eligible day for sharing model names.
The projected records passed the deployed server contract. Earlier
shared rows stayed byte-identical in this fixture. Repeating the scan
left the results unchanged. Installed updater journeys are recorded
separately below.

## Stable updater feeds

At **05:08:43 UTC** the independent Electron readback matched four
metadata files and ten download objects. Both signed Sparkle feeds
verified against the published installers by **05:10:45 UTC**. Both
operations released their deployment locks. A further live check
started at **05:15:59 UTC** and matched all six feeds, the Electron
downloads, the native Mac installers and release manifests, and the cask.

| Feed | Public SHA-256 | Verified downloads |
| --- | --- | --- |
| [Electron for Apple silicon](https://updates.tibotattle.com/electron/stable/darwin-arm64/latest-mac.yml) | `af180e81ddb6eb1f024197bd605658738b80d664609aedd645642cd42e618292` | 4 files |
| [Electron for Intel Mac](https://updates.tibotattle.com/electron/stable/darwin-x64/latest-mac.yml) | `74b5dfd69b6866bfd8ed38c73d7cb7b1edfde6be411889e32e9bfaa8136bc26e` | 4 files |
| [Electron for Linux x86_64](https://updates.tibotattle.com/electron/stable/linux-x64/latest-linux.yml) | `232df6b351169da5f5605093b88c3bdb543411f3be223ab597f287a68ad37e25` | 1 file |
| [Electron for Windows x64](https://updates.tibotattle.com/electron/stable/win32-x64/latest.yml) | `e78dffd4d85004effc59f1538f3e668bef89dff1478f32b530d2a5367d61185d` | 1 file |
| [Sparkle for Apple silicon](https://updates.tibotattle.com/appcast.xml) | `50dd8f867e00f835e1449a6c5632acb24498f7da1e1ce43156a7ffece40fcf78` | Signed DMG and manifest |
| [Sparkle for Intel Mac](https://updates.tibotattle.com/intel/appcast.xml) | `65bc06fe2f6803f3909867fa0c657274e3253e56f786244154147781e379c452` | Signed DMG and manifest |

## Installed Mac updates

The live Sparkle upgrades from native 0.1.18 to Electron 0.1.33 passed
on [Apple silicon](https://github.com/adamallcock/tibotattle/actions/runs/50584625702) and
[Intel](https://github.com/adamallcock/tibotattle/actions/runs/50584633025). The separate production Electron checks
upgraded 0.1.32 to 0.1.33 through the public stable feeds.

The first Electron runs on [Apple silicon](https://github.com/adamallcock/tibotattle/actions/runs/50584731691) and
[Intel](https://github.com/adamallcock/tibotattle/actions/runs/50584853231) installed
and relaunched the successor. Both stopped when the test compared the
old and new database rows. Index format 14 adds a nullable
`model_token_id` column. A comparison of complete rows against the
format 12 layout therefore failed even when all the old values agreed.

[PR #341](https://github.com/adamallcock/tibotattle/pull/341) corrected the test. The runner at
[`8557dfcd8`](https://github.com/adamallcock/tibotattle/commit/8557dfcd8077a8fefd564685a2a0a1be1f336f19) first verifies every original
row against the seeded history. It then expects the extra column to be
present and null for the fixture with a retired source. The comparison
still rejects any other change. The runner used the original published
files and the same source and release identities.

- Corrected plans passed on [Apple silicon](https://github.com/adamallcock/tibotattle/actions/runs/50587183086) and
[Intel](https://github.com/adamallcock/tibotattle/actions/runs/50587185452).
- Installed updates passed on [Apple silicon](https://github.com/adamallcock/tibotattle/actions/runs/50587283731) and
[Intel](https://github.com/adamallcock/tibotattle/actions/runs/50587285927). The checks
  preserved history, preferences, local identity and the sharing
  opt-out. New activity appeared once and stayed unchanged on replay.

The exact runner tree merged into `main` at
[`206d27c1b`](https://github.com/adamallcock/tibotattle/commit/206d27c1b975dc81a432461ebb627f5c9c3cb082) after all 14 pull request checks
passed. This follow-up changed the verification scripts, their tests and
the runbook. The 0.1.33 tag and installers stayed unchanged.

These checks used synthetic profiles. They do not measure adoption or
establish the extent of recovery on contributors’ devices.

## Homebrew

[Homebrew commit `ea122ebdd`](https://github.com/adamallcock/homebrew-tap/commit/ea122ebddea8b232672b5b01bc2df7e12b00d65e)
published cask blob `91c2b02e6e3d3fdfe72d88eedaee55bf53e16316`.
The [native audit](https://github.com/adamallcock/homebrew-tap/actions/runs/50584611212)
verified both installers, audited the cask and exercised install and
uninstall on Apple silicon and Intel. The cask read back at **05:15:57 UTC**
matched the two approved installer digests.

## Website downloads

The [website change](https://github.com/adamallcock/tibotattle/pull/339) merged at
`3358cc6fbb6ece844fbf10c42ef091f6f0f68602`. The deployed source
`67f1e008fcf8945741dd3ca51a06fea4ee9938b3` has the same tree.
The release journal recorded verification and lock release at **05:13:21 UTC**.
The rollback archive was retained. Production readback at **05:14:27 UTC**
confirmed the new website, preserved GCP routing and the same healthy origin.

Two reads of the [live manifest](https://tibotattle.com/release-site-manifest.json)
matched SHA-256
`347ab322c420f2d71f2ef048f65b19cb3bfe98cd7da93a9c81d6ebb0d8c6d2de`.
Independent checks verified all 38 site files and the sizes and digests of all
four published installers. Cache-busted checks covered Open Graph and Twitter
metadata, the 1200×630 PNG, `summary_large_image`, crawler access and the
`www` HTTP 308 redirect.
[Download page](https://tibotattle.com/) ·
[Versioned verification guide](https://github.com/adamallcock/tibotattle/blob/v0.1.33/docs/verify-release.md)

Chrome at 1280 px and 390 px verified the four platform tabs, the release
guide, the [model recovery guidance](https://tibotattle.com/docs#unknown-model)
and the [plain-text sharing notice](https://tibotattle.com/privacy).
The public Standard performance panel included GPT-6.3 Astra. Performance
samples and priced subscription usage are separate measurements.

## Hosted corrections

The production server received the
[model correction check](https://github.com/adamallcock/tibotattle/pull/336) and
[concurrent grant fix](https://github.com/adamallcock/tibotattle/pull/340) in separate deployments.
The second rollout switched traffic to
`02ea779488e4d57e446c845f903e02d80ef04cdd` on December 20.
Readback confirmed the serving revision, four jobs and two resumed
schedules. No database migration or manual reclassification was required.
[Origin health](https://tibotattle.com/api/health) ·
[Edge compatibility review](https://github.com/adamallcock/tibotattle/pull/337)

The server accepts the narrow GPT-6.3 Astra correction to Persistent
effort when an older record lacked the model and the original event,
session, time and token totals still match. A contributor must sync
a complete eligible history before the next analytics refresh can
reflect the correction. This receipt makes no claim about how many
community records have been recovered.
