---
title: Current product and release status
date: 2026-12-30
type: status
status: current
source_commit: 35de035ecf32eb98ed72db00599efc9c599d5e16
observation_date: 2026-12-30
---

# Current product and release status

TiboTattle [0.1.36](https://github.com/adamallcock/tibotattle/releases/tag/v0.1.36)
was published on December 28, 2026 at **20:53:56 UTC**. GitHub reported it
as immutable and latest. The direct upgrade is from 0.1.34. The 0.1.35
candidate stayed unpublished.
[Release notes](../release-notes/0.1.36.md) ·
[Platform qualification](./reference/platform-support.md#0136-artifact-qualification) ·
[Publication receipt](./receipts/2026-12-28-v0-1-36-release-publication.md)

## 0.1.36 release record

All four Electron feeds, both native Mac appcasts and the Homebrew cask
serve 0.1.36. The [download site](https://tibotattle.com/) links to the
same four installers. On Apple silicon and Intel, the public feeds upgraded
Electron 0.1.34 and native 0.1.18 to 0.1.36.
[Installed update checks](./receipts/2026-12-28-v0-1-36-release-publication.md#installed-mac-updates)

A detailed refresh now shows progress during discovery and rechecks what it
can reuse after an interruption. The updated timing parser recovers eligible
first-turn Standard, Fast and Ultrafast measurements from retained logs.

If an old contribution cannot be matched safely, a compatible client and
the service can agree on a later range. The service keeps the original
records intact. The app shows the hold in Community and Settings and
reports only the dates the service confirms. Sharing preferences stay
in place. [Sharing and sync status](./user-guide.md#optional-community-contribution)

The dashboard separates the last upload, activation, journal change,
refresh and published evidence day. At the December 28 deployment the public graph
still ended on December 18, 2026. All 456 previously published days
matched the pre-deployment comparison. The signed catalog stayed at v3.
At 21:37 UTC on December 28 the service had completed 134 of 456 dates
in the historical catalog replay. Earlier verified prices remain labelled.
[Hosted verification](./receipts/2026-12-28-v0-1-36-release-publication.md#hosted-service)

### Community data on December 30, 2026

At 11:14 UTC the [public daily series](https://tibotattle.com/api/v1/community/daily?from=2026-12-01&to=2026-12-30)
reached December 30. The scheduled refresh added December 19–30 and
revised 75 earlier days. All 456 previously published dates remained
available. The full series had 468 dates and 7,720,652 usage events.
May 23, 2026 was still missing.

December 30 was a partial day. Public allowance estimates for the combined,
plan and model views ran through December 29, the last complete UTC day.
Of 76,967 events on the 12 new dates, 76,439 were fully priced and 528
remained unpriced. The public counts do not give a reason per event.
Earlier verified prices remain labelled while historical replay continues.

### Where to start after this release

Check the current revision and branch before making changes.

| Work | Branch | Verified source |
| --- | --- | --- |
| App, companion and shared packages | [main](https://github.com/adamallcock/tibotattle/tree/main) | [v0.1.36](https://github.com/adamallcock/tibotattle/tree/v0.1.36), same tree as [#357](https://github.com/adamallcock/tibotattle/pull/357) |
| Production API, PostgreSQL and analytics | [codex/remote-model-catalog-api](https://github.com/adamallcock/tibotattle/tree/codex/remote-model-catalog-api) | [d33b8c2ae](https://github.com/adamallcock/tibotattle/commit/d33b8c2aeef442d00687eb4a75bcb3ea57a36062) |
| Website and Cloudflare edge | [codex/remote-model-catalog-edge](https://github.com/adamallcock/tibotattle/tree/codex/remote-model-catalog-edge) | [a21707884](https://github.com/adamallcock/tibotattle/commit/a2170788436b6cfc7845cbffd602fc3e164dce31) |

Use the [publication runbook](./runbooks/2026-12-20-catalog-publication.md)
and the [hosted activation runbook](./runbooks/2026-12-21-hosted-catalog-activation.md)
before promoting a new catalog. The deployed service and main have distinct
analytics and migration histories.

## 0.1.34 release record

[Version 0.1.34](../release-notes/0.1.34.md) introduced signed model
and price updates. Stable builds
check after startup and about every six hours, including when sharing is
off. Offline analysis uses the last verified catalog or the built-in one.
Estimates follow the price that applied on the event date. Missing prices
leave usage visible and the estimate unavailable.
[What a catalog check sends](./reference/local-data-and-privacy.md#model-and-price-checks)

The four installers, six stable updater feeds, Homebrew cask and website
were independently verified. Both Mac architectures passed upgrades from
Electron 0.1.33 and native 0.1.18. Windows automatic replacement and
physical Linux desktop updates remain unqualified.
[Installed update evidence](./receipts/2026-12-23-v0-1-34-release-publication.md#installed-mac-updates)

The production API selected signed catalog v3. At 16:15 UTC on
December 23, the hosted replay had completed 75 of 456 dates. The daily
job had 381 dates pending at that check. Usage totals, estimated amounts and
coverage matched the pre-activation baseline. All 12 performance views
used v3. Earlier prices were labelled. May 23, 2026
remained withheld.
[Hosted replay and remaining work](./receipts/2026-12-23-v0-1-34-release-publication.md#production-verification-after-the-replay-repair)

## 0.1.33 release record

Choose **Update local usage** on the device that recorded the usage.
Parser v24 checks retained logs and keeps eligible model names for later
catalog updates. The one-way index upgrade uses format 14. A record that
contains only `unknown` needs its original source to recover a name.

Optional sharing can include new model names in plain text, including
custom deployment names. This starts on the first UTC day after both
the upgrade day and the latest day already indexed. Public chart labels
still require a reviewed name. The server can accept matching historical
GPT-6.3 Astra corrections that restore Persistent effort, with no change
to the original event identity or token counts.
[Model recovery and sharing](../release-notes/0.1.33.md) ·
[Hosted checks](./receipts/2026-12-20-v0-1-33-release-publication.md#hosted-corrections)

The immutable release binds all four installers to application source
`cf09da61432c54edae1a1a18afbc8e30f37d1d4c` and packaging build `2026122001`.
Independent readback matched all 20 files. The manifest SHA-256 is
`cf52ccefbc10945cd31aa4d328cbbca361c4ec30107aa46f30e4c87523dff7a2`.
[Publication receipt](./receipts/2026-12-20-v0-1-33-release-publication.md) ·
[Versioned manifest](https://github.com/adamallcock/tibotattle/releases/download/v0.1.33/release-manifest.json)

The [four Electron and two Sparkle feeds](./receipts/2026-12-20-v0-1-33-release-publication.md#stable-updater-feeds),
[Homebrew cask](./receipts/2026-12-20-v0-1-33-release-publication.md#homebrew)
and [download website](./receipts/2026-12-20-v0-1-33-release-publication.md#website-downloads)
all served 0.1.33 at readback.
[Installed Mac updates](./receipts/2026-12-20-v0-1-33-release-publication.md#installed-mac-updates)
passed from both Electron 0.1.32 and native 0.1.18 on both architectures.
Windows and Linux qualification used the routes in the
[platform matrix](./reference/platform-support.md#0133-artifact-qualification).

## 0.1.32 release record

Version 0.1.32 recognizes GPT-6.3 Astra and GPT-6.3 Astra Healthcare in local
Codex usage, Model performance and exports. It adds event-date API-equivalent
pricing and a Standard/Fast included-allowance comparison for GPT-6.3 Astra.
**Update local usage** can recover both model identities from retained logs.
[Release notes](../release-notes/0.1.32.md)

The immutable release binds the four installers to application source
`fc25629cf72ad9a2cd2f0a87f31c94a8befff2f5` and packaging build `2026121101`.
Independent public verification matched all 20 assets. The manifest SHA-256
is `7253c882b48cb35d9ddf840dfd9800f09adeaf930332b998f53681ff2683efb1`.
[Publication receipt](./receipts/2026-12-12-v0-1-32-release-publication.md) ·
[Versioned release manifest](https://github.com/adamallcock/tibotattle/releases/download/v0.1.32/release-manifest.json)

All four stable Electron feeds and both native Sparkle appcasts matched their
published assets. Homebrew audit, install and uninstall passed natively on
both Mac architectures, and the public cask hashes matched both published DMGs.
[Stable updater feed receipt](./receipts/2026-12-12-v0-1-32-release-publication.md#stable-updater-feeds) ·
[Homebrew receipt](./receipts/2026-12-12-v0-1-32-release-publication.md#homebrew)

Both Mac architectures passed production native Sparkle upgrades from 0.1.18
and Electron upgrades from 0.1.31. The normal dashboard refresh after the
Electron upgrade and cold restart indexed new synthetic activity. A repeat
refresh kept the same generation and added no duplicate observations.
[Installed Mac update evidence](./receipts/2026-12-12-v0-1-32-release-publication.md#installed-mac-updates)

The website served 0.1.32 at 100% of edge traffic. Readback verified the
38-file inventory and four exact installer downloads. Desktop and mobile
Chrome checks covered all platform tabs and the versioned verification
guide. Production routing and the healthy GCP origin were preserved.
[Website release receipt](./receipts/2026-12-12-v0-1-32-release-publication.md#website-downloads) ·
[Website source review](https://github.com/adamallcock/tibotattle/pull/330)

The separate GCP origin rollout enabled kernel 31 and pricing registry v0.12
on December 11. Fresh public reads matched the existing 442 daily payloads
and retained allowance values.
[Hosted pricing rollout](./receipts/2026-12-12-v0-1-32-release-publication.md#hosted-pricing-kernel)

## 0.1.31 release record

After an interrupted incremental local history refresh, **Update local usage**
can reuse saved work when its inputs still match. The dashboard shows the
last completed history until the refresh succeeds.
[Recovery guidance](./runbooks/unified-index-recovery.md) ·
[Contribution from nexus382](https://github.com/adamallcock/tibotattle/pull/323)

The immutable release binds the four installers to application source
`a8a650092ca371db9df54279b86c34b947636909` and packaging build `2026112701`.
Independent public verification matched all 20 assets. The manifest SHA-256
is `b3cbec0c09dcb1920022f801dfb27d5d0b24f163489666433f844a983a6ee402`.
[Versioned release manifest](https://github.com/adamallcock/tibotattle/releases/download/v0.1.31/release-manifest.json)

All four stable Electron feeds and both native Sparkle appcasts passed public
readback, including exact download objects and signed native enclosures.
Homebrew audit, install and uninstall passed natively on both Mac
architectures. The live cask hashes match both published DMGs.
[Publication and feed readbacks](./receipts/2026-11-27-v0-1-31-release-publication.md#stable-updater-feeds) ·
[Homebrew workflow](https://github.com/adamallcock/homebrew-tap/actions/runs/45926966311)

Both Mac architectures passed production native Sparkle upgrades from 0.1.18
and Electron upgrades from 0.1.30. In both Electron runs, the normal dashboard
refresh after cold restart indexed new synthetic activity. Replay preserved
the generation without duplicating observations.
[Installed production updater checks](./reference/platform-support.md#0131-artifact-qualification)

The download website served 0.1.31 at 100% of edge traffic. Independent
readback matched the live manifest, all 38 generated files and all four
installer downloads. Desktop and mobile Chrome checks verified all four
platform tabs and the versioned guide. Production routing and the healthy
GCP origin were preserved. The site was built from
`91b819f5c3dc514d7a11f02b9b3d37e5eeca2af9`.
[Website release receipt](./receipts/2026-11-27-v0-1-31-release-publication.md#website-downloads) ·
[Website source review](https://github.com/adamallcock/tibotattle/pull/326)

## 0.1.30 release record

The immutable GitHub release binds all four installers to application source
`0bb1fa31932a56adeb54d8abbb17118d2e1d434f` and packaging build `2026112101`.
Public verification matched all 20 assets. The release manifest has SHA-256
`55e976ef04b8193530d6a33580b16ae0cf1f35ac12bb643054dfbbe9965d6cfe`.
[Versioned release manifest](https://github.com/adamallcock/tibotattle/releases/download/v0.1.30/release-manifest.json)

All four stable Electron feeds and both native Sparkle feeds passed public
readback at **20:57:35 UTC**, including the exact downloadable objects. Both
Mac architectures passed production native Sparkle upgrades from 0.1.18 and
production Electron updates from 0.1.29.
[Publication and six feed readbacks](./receipts/2026-11-21-v0-1-30-release-publication.md) ·
[Installed Mac updater runs](./reference/platform-support.md#0130-artifact-qualification)

The Homebrew cask readback matched both published Mac DMG hashes. Native
cask audit, install and uninstall passed on both architectures.
[Homebrew workflow](https://github.com/adamallcock/homebrew-tap/actions/runs/44948865676) ·
[Verified cask revision](https://github.com/adamallcock/homebrew-tap/blob/6e490e8129ff2ec396d329f0eccdd864a45f50c2/Casks/tibotattle.rb)

The public website deployed from `523621293197eedf931e3495df9c80d9eef75209`.
Readback at **21:05:55 UTC** verified the live manifest, the 38 generated site
files and all four 0.1.30 installer links. Desktop, 360 px mobile and Spanish
rendering were checked. The release left the sampled public spend rows
unchanged, with the published-data refresh deferred.
[Website](https://tibotattle.com/) ·
[Website deployment review](https://github.com/adamallcock/tibotattle/pull/319) ·
[Website readback](./receipts/2026-11-21-v0-1-30-release-publication.md#website-downloads)

## October 9 release record for 0.1.28

[TiboTattle 0.1.28](https://github.com/adamallcock/tibotattle/releases/tag/v0.1.28)
was published for macOS Apple silicon, macOS Intel, Windows x64 and Linux x64.
The installers, all six stable updater feeds,
Homebrew cask and website downloads were published and verified that day. Both native
Sparkle production upgrades passed. Electron 0.1.26-to-0.1.28 production
updates also passed on both Mac architectures with discoverable Codex logs.
Qualification is platform-specific; the
[platform authority](./reference/platform-support.md) names the limits.

The release includes GPT-6.1 Sol, Ultrafast, Pro 10× and Pro Max 25× support,
explicit auto-review allowance separation, sharing-startup retry and build
dependency remediation. Auto-review classification applies to explicitly
identified usage from October 6, 2026 UTC; token and API-price evidence remain.
The optional Codex dashboard reader is deferred. Version 0.1.27 was tagged and
signed but never published; 0.1.28 carries its client changes forward from the
last public 0.1.26 release. See the [release notes](../release-notes/0.1.28.md).

### Signed release

The immutable GitHub release was published on **2026-10-09 at 12:19:26 UTC**.
Its 20 assets and [canonical release manifest](https://github.com/adamallcock/tibotattle/releases/download/v0.1.28/release-manifest.json)
were read back and hash-verified. GitHub latest resolved to 0.1.28 on October 9.
The manifest SHA-256 is
`459b89538461b4249dc38e9bbcb5f7c6eb8f49b202856f3cc4f1db8a57650f89`;
all four installers bind to tagged source
`bf84bc6c04372bb2cee64ef4a4f29981432fc3eb`, merged to main in
[PR #281](https://github.com/adamallcock/tibotattle/pull/281).
The Mac bundle version is `1036`, distinct from build number `2026100901`.
The manifest leaves SBOM and provenance fields null.

| Published target | Exact final-artifact evidence | Remaining boundary |
|---|---|---|
| macOS 14+ Apple silicon | Developer ID signed, hardened, notarized, stapled and Gatekeeper-verified DMG; [clean install](https://github.com/adamallcock/tibotattle/actions/runs/37881967388), [credential upgrade](https://github.com/adamallcock/tibotattle/actions/runs/37882400348) and [production Sparkle upgrade](https://github.com/adamallcock/tibotattle/actions/runs/37931481287) passed; [production Electron upgrade with discoverable Codex logs](https://github.com/adamallcock/tibotattle/actions/runs/37942774119) passed | See the retained-history limitation below; full credential-failure matrix is not qualified |
| macOS 14+ Intel | Separate signed, notarized and stapled DMG; [clean install](https://github.com/adamallcock/tibotattle/actions/runs/37882729563) and [production Sparkle upgrade](https://github.com/adamallcock/tibotattle/actions/runs/37932090365) passed; [production Electron upgrade with discoverable Codex logs](https://github.com/adamallcock/tibotattle/actions/runs/37949180932) passed | See the retained-history limitation below; existing-credential upgrade was not exercised on Intel; full failure matrix is not qualified |
| Windows x64 | Authenticode signed and timestamped installer; [fresh-VM installer upgrade from 0.1.26](https://github.com/adamallcock/tibotattle/actions/runs/37880387839) passed | Automatic updater was not exercised; this journey does not requalify credential persistence, hosted enrollment or notification delivery |
| Linux x64 AppImage | Exact artifact integrity and [native x64 Xvfb/FUSE lifecycle](https://github.com/adamallcock/tibotattle/actions/runs/37879713389) passed, including clean install and isolated update from 0.1.26 | Physical desktop behavior and production-feed installed updating remain unqualified; no native-signing claim |

The signed Apple silicon existing-Keychain-credential run qualified its
0.1.20-to-0.1.28 modern, invalid and locked fixtures. It preserved credential
items, values and access controls, and verified synthetic historical Sol repair
from parser 18 to 20 without changing tokens or duplicating replayed usage.
This is local installed evidence, not a hosted historical correction result or
the complete credential-failure matrix.

All four stable Electron feeds advertised 0.1.28 on October 9. Their fourteen immutable and feed objects passed public readback at **12:26:55 UTC**. Both native Sparkle
feeds and their DMGs passed public readback by **12:29:31 UTC**. The native
Sparkle 0.1.18-to-0.1.28 journeys then passed through both production feeds,
including update, relaunch, migration, retained rows, preferences, salt, opt-out
and restart without duplicates. Neither used a feed override or a runner-copied
candidate; these journeys did not include an existing-credential fixture.

The production Electron 0.1.26-to-0.1.28 updates passed on
[Apple silicon](https://github.com/adamallcock/tibotattle/actions/runs/37942774119)
and [Intel](https://github.com/adamallcock/tibotattle/actions/runs/37949180932),
using authentic predecessor fixtures with discoverable Codex logs. Both
installed and relaunched the exact released app automatically, observed the
predecessor exit naturally, preserved rows, preferences, salt and opt-out, and
passed restart without duplicates and cleanup. Neither used a feed override,
a runner-copied candidate or an existing-credential fixture.

The [earlier failed attempts](./reference/platform-support.md#macos) remain
separate evidence. Baseline and process-observation failures left continuity
unqualified; other runs timed out after installation and relaunch. The earlier
R2 failures' exact cause remains unproven. Those failed receipts do not establish
data loss.

Source review of released 0.1.28 identifies a separate retained-history
limitation. When a 0.1.26 format-11 index remains but no Codex rollout files
survive, ordinary Refresh, startup refresh and automatic cadence do not start
its migration. The current reader rejects that old index, leaving its unified
history projection unavailable; cached summaries may remain. This is not proof
of deleted rows. The passed journeys with discoverable logs do not resolve
this case.

The [Homebrew update](https://github.com/adamallcock/homebrew-tap/actions/runs/37930525017)
passed all four jobs. The exact 0.1.28 cask readback matched the published Mac
DMG hashes. Feed metadata, installed updater runs and cask resolution remain
distinct evidence.

### Hosted and website observations on October 9

The owner-installed 0.1.28 app completed its local refresh and displayed Sol 6.1
and separate auto-review allowance correctly. Ordinary sharing received accepted
upload chunks. These observations do not establish completion of the retained
backlog, full hosted activation, public graph recalculation, or a complete
unknown-to-Sol historical correction transition.

The [public website](https://tibotattle.com/) deployment completed at
**2026-10-09 12:42:44 UTC** from source
`24411d5c318e593bfe4c0f8b2066cb6a9a313002`. Its
[site manifest](https://tibotattle.com/release-site-manifest.json) has SHA-256
`f92d441537ad52365dcf4dbe3e0ea271b331a19f4c50f26de61cecefd2d2c86c`,
independently read back at 12:47:23 UTC. All four download targets resolve to
0.1.28. Desktop and Spanish 390 px rendering were inspected, the Windows selector
was verified, and Open Graph and Twitter use the same crawler-accessible
1200×630 PNG with successful image readback.

The website update changed installer discovery only. The verified GCP origin was at
source `dec6d4f3f3f29921eefec3b2d44da525411141d5`, image SHA-256
`1b5ddeebe8fa4bd4adcfefa4c204728619fd0a016a5132411ed279835c2359d3`.
The public readback showed October 5 and the older Pro 20×-equivalent
reference, with repricing pending at that observation. Full historical activation, repricing and
public-reference migration remain separately owned server work. The client
release does not establish deployment of every cross-surface product change.

Local analysis remains independent of hosted availability. Sharing and public
source eligibility follow the maintained
[sharing policy](./decisions/2026-09-04-accountless-sharing-policy.md) and
[public-source decision](./decisions/2026-09-11-public-contribution-sources.md).
An installation or provider-account source is not a verified person. A healthy
service or an accepted upload chunk is not proof of complete public calculations.

## Maintaining this snapshot

Update this authority from exact source, final manifests, installed receipts
and live readback. Do not turn an accepted missing test, an updater feed or a
source merge into a stronger claim. Use the
[platform authority](./reference/platform-support.md),
[artifact verification guide](./verify-release.md) and
[publication runbook](./runbooks/2026-08-18-cross-platform-release-publication.md)
for the continuing boundaries.
