---
title: Platform support and qualification
date: 2026-12-28
type: reference
status: maintained
---

# Platform support and qualification

[TiboTattle 0.1.36](https://github.com/adamallcock/tibotattle/releases/tag/v0.1.36)
ships Electron installers for macOS Apple silicon, macOS Intel, Windows x64 and
Linux x86_64. [Current status](../current-status.md) ·
[0.1.36 artifact hashes and assurances](https://github.com/adamallcock/tibotattle/releases/download/v0.1.36/release-manifest.json)

## Status matrix

### 0.1.36 artifact qualification

[Build 2026122801](https://github.com/adamallcock/tibotattle/tree/v0.1.36)
shipped with Mac bundle version `1044`. Both Mac disk images and apps passed
signature verification, notarization, ticket stapling and Gatekeeper checks.
Each clean Mac profile started offline, fetched signed catalog v3 with
sharing disabled and reopened offline with all 49 models.

| Platform | Release checks | Coverage and limits |
| --- | --- | --- |
| macOS 14+ Apple silicon | [Clean profile](https://github.com/adamallcock/tibotattle/actions/runs/52374019922), [credentials](https://github.com/adamallcock/tibotattle/actions/runs/52374026864) and [isolated native migration](https://github.com/adamallcock/tibotattle/actions/runs/52374034598) | A synthetic 0.1.20 profile covered Keychain continuity and refusal of invalid or locked credentials. |
| macOS 14+ Intel | [Clean profile](https://github.com/adamallcock/tibotattle/actions/runs/52375967465) and [isolated native migration](https://github.com/adamallcock/tibotattle/actions/runs/52375983348) | Existing Keychain credentials remain unqualified on Intel. |
| Windows x64 | [Signed installer and clean install](https://github.com/adamallcock/tibotattle/actions/runs/52371841815) and [installer replacement](https://github.com/adamallcock/tibotattle/actions/runs/52373629016) | The signed, timestamped installer replaced 0.1.34. Automatic replacement remains unqualified. |
| Linux x86_64 | [AppImage package](https://github.com/adamallcock/tibotattle/actions/runs/52371857554) and [upgrade from 0.1.34](https://github.com/adamallcock/tibotattle/actions/runs/52372540878) | The mounted AppImage rejected an invalid checksum and passed replacement and restart using FUSE and Xvfb on a disposable runner. Live-feed replacement on a physical desktop remains unqualified. |

#### Installed Mac updates through public feeds

| From | Apple silicon | Intel |
| --- | --- | --- |
| Electron 0.1.34 | [Plan](https://github.com/adamallcock/tibotattle/actions/runs/52387900234) · [Install](https://github.com/adamallcock/tibotattle/actions/runs/52388178920) | [Plan](https://github.com/adamallcock/tibotattle/actions/runs/52387920089) · [Install](https://github.com/adamallcock/tibotattle/actions/runs/52388236175) |
| Native 0.1.18 | [Sparkle transition](https://github.com/adamallcock/tibotattle/actions/runs/52390171497) | [Sparkle transition](https://github.com/adamallcock/tibotattle/actions/runs/52390183021) |

All four upgrades preserved retained rows, preferences, salt and opt-out.
A restart did not duplicate rows. These checks used disposable profiles.
[Update channels and Homebrew](../receipts/2026-12-28-v0-1-36-release-publication.md#update-channels)

### 0.1.34 artifact qualification

The four published installers use build `2026122101`. The checks below used
disposable runners and synthetic histories. Both Mac disk images use
bundle version `1042`.
[Installer and catalog checks](../receipts/2026-12-23-v0-1-34-release-publication.md#release-qualification)

| Platform | Prepublication checks | Coverage and limits |
| --- | --- | --- |
| macOS 14+ Apple silicon | [Clean profile](https://github.com/adamallcock/tibotattle/actions/runs/51136681347), [isolated native migration](https://github.com/adamallcock/tibotattle/actions/runs/51136699411) and [credential continuity](https://github.com/adamallcock/tibotattle/actions/runs/51136690033) | The credential checks used synthetic Keychain fixtures. |
| macOS 14+ Intel | [Clean profile](https://github.com/adamallcock/tibotattle/actions/runs/51137442974) and [isolated native migration](https://github.com/adamallcock/tibotattle/actions/runs/51137461383) | Existing Keychain credentials remain unqualified on Intel. |
| Windows x64 | [Signed installer and clean install](https://github.com/adamallcock/tibotattle/actions/runs/51131134526) and [installer replacement](https://github.com/adamallcock/tibotattle/actions/runs/51134387210) | The installer is Authenticode signed and timestamped. The upgrade used the installer directly. Automatic updater replacement remains unqualified. |
| Linux x86_64 | [AppImage package and extracted runtime](https://github.com/adamallcock/tibotattle/actions/runs/51131142661) and [installed lifecycle](https://github.com/adamallcock/tibotattle/actions/runs/51132139374) | The isolated upgrade ran with FUSE and Xvfb. Live-feed replacement on a physical desktop remains unqualified. |

Both Mac architectures passed the
[public update checks](../receipts/2026-12-23-v0-1-34-release-publication.md#installed-mac-updates)
from Electron 0.1.33 and native 0.1.18. Their installed catalog checks also
covered an offline start, receipt of signed v3 and a second offline start.
The Windows and Linux feed downloads matched the accepted release files.

### 0.1.33 artifact qualification

The four installers bind to source
`cf09da61432c54edae1a1a18afbc8e30f37d1d4c` and build `2026122001`.
Both Mac installers use bundle version `1041`. Developer ID signing,
hardened runtime, notarization, stapling and Gatekeeper checks passed on
both architectures.

| Target | Verified route | Scope and limitations |
| --- | --- | --- |
| macOS 14+ Apple silicon | [Clean install](https://github.com/adamallcock/tibotattle/actions/runs/50578612801), [isolated native Sparkle upgrade](https://github.com/adamallcock/tibotattle/actions/runs/50578616081) and [Keychain tests](https://github.com/adamallcock/tibotattle/actions/runs/50578619116) | The modern, invalid and locked credential fixtures passed. |
| macOS 14+ Intel | [Clean install](https://github.com/adamallcock/tibotattle/actions/runs/50578854748) and [isolated native Sparkle upgrade](https://github.com/adamallcock/tibotattle/actions/runs/50578857518) | Existing Keychain scenarios remain unqualified on Intel. |
| Windows x64 | [Authenticode, timestamp and clean install](https://github.com/adamallcock/tibotattle/actions/runs/50571905498) and [signed installer upgrade from 0.1.32](https://github.com/adamallcock/tibotattle/actions/runs/50573703508) | Replacement retained history, settings and the opt-out through restart. This run did not cover automatic updater replacement, credential continuity, hosted enrollment or notifications. |
| Linux x86_64 | [AppImage package and extracted runtime](https://github.com/adamallcock/tibotattle/actions/runs/50571902968) and [upgrade from 0.1.32](https://github.com/adamallcock/tibotattle/actions/runs/50574011762) | The disposable Ubuntu runner rejected a bad checksum and verified replacement, restart, retained credentials and settings, and cleanup. The test used an isolated feed and Xvfb with FUSE. Production-feed replacement on a physical desktop remains unqualified. |

The [release receipt](../receipts/2026-12-20-v0-1-33-release-publication.md#release-qualification)
also records the model recovery and repeat-scan checks with the signed Mac
archives.

Both Macs passed production updates from Electron 0.1.32
([Apple silicon](https://github.com/adamallcock/tibotattle/actions/runs/50587283731),
[Intel](https://github.com/adamallcock/tibotattle/actions/runs/50587285927)) and native Sparkle 0.1.18
([Apple silicon](https://github.com/adamallcock/tibotattle/actions/runs/50584625702),
[Intel](https://github.com/adamallcock/tibotattle/actions/runs/50584633025)).
The [installed update record](../receipts/2026-12-20-v0-1-33-release-publication.md#installed-mac-updates)
explains the first Electron runs and the corrected format 14 check.
The same installers passed with complete expected rows, including the new
nullable column. The fixtures verify the named update paths only.

### 0.1.32 artifact qualification

The four tested installers bind to application source
`fc25629cf72ad9a2cd2f0a87f31c94a8befff2f5` and packaging build `2026121101`.
Both Mac installers use bundle version `1040`.

| Platform | Tested distribution | Proven final-artifact boundary | Qualification limits |
|---|---|---|---|
| macOS 14+ arm64 | 0.1.32 Apple silicon DMG | Developer ID, hardened runtime, notarization, stapling and Gatekeeper verified. [Clean install](https://github.com/adamallcock/tibotattle/actions/runs/48907051509), [isolated native Sparkle upgrade](https://github.com/adamallcock/tibotattle/actions/runs/48907051424) and [named Keychain scenarios](https://github.com/adamallcock/tibotattle/actions/runs/48907051409) passed. | Credential continuity covers the named modern, invalid and locked fixtures on Apple silicon. |
| macOS 14+ x86_64 | 0.1.32 Intel DMG | Developer ID, hardened runtime, notarization, stapling and Gatekeeper verified. [Clean install](https://github.com/adamallcock/tibotattle/actions/runs/48907388617) and [isolated native Sparkle upgrade](https://github.com/adamallcock/tibotattle/actions/runs/48907388864) passed. | Existing Keychain scenarios remain unqualified on Intel. |
| Windows x64 | 0.1.32 NSIS installer | [Authenticode, timestamp and clean install](https://github.com/adamallcock/tibotattle/actions/runs/48905686901) passed. [Signed NSIS replacement from 0.1.31](https://github.com/adamallcock/tibotattle/actions/runs/48907152765) retained synthetic history, settings and opt-out through two successor launches. | Automatic updater replacement, credential continuity, hosted enrollment and notifications remain unqualified by this run. |
| Linux x86_64 | 0.1.32 AppImage | [AppImage package and extracted runtime](https://github.com/adamallcock/tibotattle/actions/runs/48905687184) and [native Xvfb/FUSE lifecycle](https://github.com/adamallcock/tibotattle/actions/runs/48906194654) passed. The lifecycle verified mismatched checksum refusal and exact 0.1.31 replacement through the AppImage updater, including restart, retained settings and credentials, and host cleanup. | The disposable Ubuntu runner used an isolated feed. Physical desktop behavior and production-feed installed replacement remain unqualified. |

The [publication receipt](../receipts/2026-12-12-v0-1-32-release-publication.md#release-qualification)
describes the separate synthetic replay using verified bytes from both signed
Mac ASARs.

Both production Sparkle updates from signed native 0.1.18 passed through the
retained feeds. The updater installed and relaunched the exact signed 0.1.32
app, migrated native state, and preserved retained rows, preferences,
device salt and opt-out through restart. Intel passed on a fresh run with
byte-identical inputs after the first run stopped at its process-identity check.
[Apple silicon production Sparkle update](https://github.com/adamallcock/tibotattle/actions/runs/48913559118) ·
[Initial Intel attempt](https://github.com/adamallcock/tibotattle/actions/runs/48913685336) ·
[Intel production Sparkle retry](https://github.com/adamallcock/tibotattle/actions/runs/48914201603)

Both production Electron updates from 0.1.31 passed through the stable feeds.
The updater relaunched the exact signed successor and preserved the retained
state through cold restart. The normal dashboard refresh indexed new
synthetic activity once, and a repeat refresh kept the generation without
duplicate usage or quota observations.
[Apple silicon production Electron update](https://github.com/adamallcock/tibotattle/actions/runs/48913166527) ·
[Intel production Electron update](https://github.com/adamallcock/tibotattle/actions/runs/48913196621)

### 0.1.31 artifact qualification

The tested installers bind to application source
`a8a650092ca371db9df54279b86c34b947636909` and packaging build `2026112701`.
Both Mac installers use bundle version `1039`.

| Platform | Tested distribution | Proven final-artifact boundary | Qualification limits |
|---|---|---|---|
| macOS 14+ arm64 | 0.1.31 Apple silicon DMG | Developer ID, hardened runtime, notarization, stapling and Gatekeeper verified. [Clean install](https://github.com/adamallcock/tibotattle/actions/runs/45924618074), [isolated native Sparkle upgrade](https://github.com/adamallcock/tibotattle/actions/runs/45924618061) and [named Keychain scenarios](https://github.com/adamallcock/tibotattle/actions/runs/45925115092) passed. | Credential evidence covers the named Apple silicon fixtures. The initial locked test and identical-input retry are recorded below. |
| macOS 14+ x86_64 | 0.1.31 Intel DMG | Developer ID, hardened runtime, notarization, stapling and Gatekeeper verified. [Clean install](https://github.com/adamallcock/tibotattle/actions/runs/45924871358) and [isolated native Sparkle upgrade](https://github.com/adamallcock/tibotattle/actions/runs/45924871972) passed. | Existing Keychain scenarios remain unqualified on Intel. |
| Windows x64 | 0.1.31 NSIS installer | [Authenticode, timestamp and clean install](https://github.com/adamallcock/tibotattle/actions/runs/45923617244) passed. [Signed 0.1.30 to 0.1.31 replacement](https://github.com/adamallcock/tibotattle/actions/runs/45924645340) retained synthetic history, projects, threads, settings and opt-out through cold restart. | The run covers direct NSIS replacement. Automatic updater replacement, credential persistence, hosted enrollment and notifications remain unqualified by this run. |
| Linux x86_64 | 0.1.31 AppImage | [AppImage package and extracted runtime](https://github.com/adamallcock/tibotattle/actions/runs/45923617306) and [native Xvfb/FUSE lifecycle](https://github.com/adamallcock/tibotattle/actions/runs/45924083368) passed. The lifecycle covered clean install, mismatched checksum refusal, isolated-feed 0.1.30 replacement, cold restart, retained state and host cleanup. | The disposable Ubuntu runner used an isolated feed. Physical desktop and production-feed installed replacement remain unqualified. |

The first Apple silicon credential run passed the modern and invalid
fixtures, then stopped at the process-group launch step of the locked
fixture. A second dispatch with byte-identical inputs passed all three.
Both archives were preserved and verified. These receipts cover the
disposable 0.1.20 predecessor and the named fixtures.
[Initial credential run](https://github.com/adamallcock/tibotattle/actions/runs/45924618257) ·
[Successful identical-input run](https://github.com/adamallcock/tibotattle/actions/runs/45925115092)

Both signed Mac ASARs also passed a synthetic companion recovery test. Host
Node 26.2.0 on Apple silicon executed digest-verified JavaScript from each
bundle, including the Intel ASAR. The isolated harness verified cancellation,
the unchanged published index, reuse of saved work after a companion restart,
and equality with uninterrupted totals. The installed GUI and updater evidence
comes from the separate platform runs.
[Release receipt](../receipts/2026-11-27-v0-1-31-release-publication.md)

Both production native Sparkle runs upgraded the signed 0.1.18 predecessor
to the exact 0.1.31 app through the retained feeds. The updater installed and
relaunched the candidate, migrated the native state, preserved the retained
rows, preferences, salt and opt-out, and verified restart without duplicates.
[Apple silicon production Sparkle upgrade](https://github.com/adamallcock/tibotattle/actions/runs/45927919205) ·
[Intel production Sparkle upgrade](https://github.com/adamallcock/tibotattle/actions/runs/45927985823)

The production Electron updater upgraded the exact published 0.1.30
predecessor on both architectures through the stable Electron feeds. After
cold restart, the normal dashboard refresh indexed new synthetic activity once.
A repeat refresh kept the published generation and added no duplicate usage
or quota observations. The installed runs verified retained state and used the
production feeds directly. The synthetic credential fixture remains a
separate test.
[Apple silicon production Electron update](https://github.com/adamallcock/tibotattle/actions/runs/45927636861) ·
[Intel production Electron update](https://github.com/adamallcock/tibotattle/actions/runs/45927662967)

### 0.1.30 artifact qualification

These runs qualified the exact 0.1.30 installers built from
`0bb1fa31932a56adeb54d8abbb17118d2e1d434f`. Both Mac installers used bundle
version `1038` and packaging build `2026112101`.

| Platform | Tested distribution | Proven final-artifact boundary | Qualification limits |
|---|---|---|---|
| macOS 14+ arm64 | 0.1.30 Apple silicon DMG | Developer ID signing, hardened runtime, notarization, stapling and Gatekeeper. [Clean install](https://github.com/adamallcock/tibotattle/actions/runs/44946175161), [existing Keychain fixture](https://github.com/adamallcock/tibotattle/actions/runs/44946174986) and [isolated native Sparkle upgrade](https://github.com/adamallcock/tibotattle/actions/runs/44946175344) passed. | Credential qualification covers the named Apple silicon fixtures. The prerelease Sparkle run used an isolated signed feed. |
| macOS 14+ x86_64 | 0.1.30 Intel DMG | Developer ID signing, hardened runtime, notarization, stapling and Gatekeeper. [Clean install](https://github.com/adamallcock/tibotattle/actions/runs/44946291329) and [isolated native Sparkle upgrade](https://github.com/adamallcock/tibotattle/actions/runs/44946291019) passed. | The prerelease Sparkle run used an isolated signed feed. Existing Keychain credential scenarios remain unqualified on Intel. |
| Windows x64 | 0.1.30 NSIS installer | [Authenticode signature, timestamp and clean install](https://github.com/adamallcock/tibotattle/actions/runs/44945169607) passed. [Signed 0.1.29 to 0.1.30 installer replacement](https://github.com/adamallcock/tibotattle/actions/runs/44946260235) retained synthetic history, projects, threads, settings and opt-out through cold restart. | The run used direct NSIS replacement. Automatic updater replacement, credential continuity, hosted enrollment and notifications remain unqualified by this run. |
| Linux x86_64 | 0.1.30 AppImage | [Final package and extracted runtime](https://github.com/adamallcock/tibotattle/actions/runs/44945169678) and [native Xvfb/FUSE lifecycle](https://github.com/adamallcock/tibotattle/actions/runs/44945652662) passed. The latter exercised clean install, isolated update from 0.1.29, cold restart, continuity and cleanup. | The lifecycle used a disposable Ubuntu runner and an isolated feed. Physical desktop behavior, production-feed installed updating and native signing remain outside this evidence. |

The installed production updater tests passed on both Mac architectures.
The native Sparkle path upgraded 0.1.18 to the published 0.1.30 app through the
retained native feeds on [Apple silicon](https://github.com/adamallcock/tibotattle/actions/runs/44948896128)
and [Intel](https://github.com/adamallcock/tibotattle/actions/runs/44948895989).
The Electron path upgraded the exact public 0.1.29 predecessor to 0.1.30 through
the stable Electron feeds on [Apple silicon](https://github.com/adamallcock/tibotattle/actions/runs/44948563976)
and [Intel](https://github.com/adamallcock/tibotattle/actions/runs/44948682354).
All four runs exercised the production feeds without a feed override.
[Public feed readback](../receipts/2026-11-21-v0-1-30-release-publication.md#stable-updater-feeds)

### October 9, 2026 qualification for 0.1.28

The following historical tests refer to the October 9 release and its exact
[0.1.28 artifacts](https://github.com/adamallcock/tibotattle/releases/download/v0.1.28/release-manifest.json).

| Platform | Tested distribution | Proven final-artifact boundary | Acceptance limits |
|---|---|---|---|
| macOS 14+ arm64 | Supported; 0.1.28 DMG | Developer ID signing, notarization, stapling, Gatekeeper, clean install, named existing-credential fixtures and production native Sparkle upgrade on the exact signed candidate; production Electron upgrade with discoverable Codex logs | See the retained-history limitation below; complete credential failure matrix remains unqualified |
| macOS 14+ x86_64 | Supported; separate 0.1.28 Intel DMG | Separate native trust, clean install and production native Sparkle upgrade; production Electron upgrade with discoverable Codex logs | See the retained-history limitation below; existing-credential upgrade was not exercised on Intel; full failure matrix remains unqualified |
| Windows x64 | Released; 0.1.28 signed installer | Authenticode signature, timestamp and fresh-VM installer replacement of 0.1.26, retaining synthetic history, settings and opt-out through cold restart | Automatic updater was not exercised; credential persistence, hosted enrollment and notification delivery are not qualified by this journey |
| Linux x86_64 | Released; 0.1.28 AppImage | Exact artifact integrity and native x64 Xvfb/FUSE clean install, isolated 0.1.26 update, sandbox, refresh, credentials, settings, opt-out, restart and cleanup | Physical desktop behavior and production-feed installed updating remain unqualified; no native-signing claim |

These receipts qualify the named final artifacts and bounded environments.
Windows ARM, Linux ARM64 and unlisted operating-system or package variants are
not covered. Shared application source does not make platform-specific trust,
credential or installed-lifecycle evidence interchangeable.

## Evidence ladder

Keep these boundaries separate for every release:

1. Source and automated contracts: selectors, schemas, bounded processing,
   filesystem and credential protection, and negative behavior.
2. Final artifact: exact source/build identity, architecture, checksum and the
   selected platform's trust policy.
3. Installed lifecycle: fresh launch, retained-data upgrade, local processing,
   preferences, opt-out and restart on the named operating system.
4. Updaters and desktop integration: replacement, relaunch, tray,
   notifications and login behavior where tested.
5. Publication: immutable installers, checksums, manifest, stable updater
   metadata, native transition feeds, website and distribution guidance agree.

An explicit owner acceptance identifies missing observations; it does not
convert source tests, a container run, metadata or a prior release into a
passed installed test. It never waives data preservation, credential protection
or updater integrity.

## macOS

Both 0.1.28 Mac installers used bundle version `1036` and build number
`2026100901`. The signed [Apple silicon clean-install](https://github.com/adamallcock/tibotattle/actions/runs/37881967388)
and [Intel clean-install](https://github.com/adamallcock/tibotattle/actions/runs/37882729563)
runs passed. The native Sparkle 0.1.18-to-0.1.28 upgrade passed through the
production feeds on [Apple silicon](https://github.com/adamallcock/tibotattle/actions/runs/37931481287)
and [Intel](https://github.com/adamallcock/tibotattle/actions/runs/37932090365).
These journeys exercised the updater, relaunch and migration; preserved rows,
preferences, salt and opt-out; and passed restart without duplicates while
leaving the native source untouched and stopping owned processes. Neither used
a feed override, a runner-copied candidate or an existing-credential fixture.

At publication, all four Electron stable feeds and both native Sparkle feeds
advertised 0.1.28 in public readback. Production Electron 0.1.26-to-0.1.28 updates passed
on [Apple silicon](https://github.com/adamallcock/tibotattle/actions/runs/37942774119)
and [Intel](https://github.com/adamallcock/tibotattle/actions/runs/37949180932),
using authentic predecessor fixtures with discoverable Codex logs. Both
installed and relaunched the exact released app automatically, observed the
predecessor exit naturally, preserved rows, preferences, salt and opt-out, and
passed restart without duplicates and cleanup. Neither used a feed override,
a runner-copied candidate or an existing-credential fixture.

Earlier failed attempts remain distinct evidence:

- The initial [Apple silicon](https://github.com/adamallcock/tibotattle/actions/runs/37931476122)
  and [Intel](https://github.com/adamallcock/tibotattle/actions/runs/37931485225)
  attempts stopped at the predecessor baseline before invoking an updater action.
- The R2 [Apple silicon](https://github.com/adamallcock/tibotattle/actions/runs/37935683930)
  and [Intel](https://github.com/adamallcock/tibotattle/actions/runs/37935688350)
  attempts installed and relaunched 0.1.28 but failed before continuity
  qualification; their exact cause remains unproven.
- The R4 [Apple silicon](https://github.com/adamallcock/tibotattle/actions/runs/37939063066)
  and [Intel](https://github.com/adamallcock/tibotattle/actions/runs/37939068480)
  runs verified automatic installation, exact released-app relaunch and cleanup,
  then failed at `successor_state_timeout` before continuity qualification.
- The [Intel R5 attempt](https://github.com/adamallcock/tibotattle/actions/runs/37942780042)
  stopped at `predecessor_process_identity`; the [Intel R6 attempt](https://github.com/adamallcock/tibotattle/actions/runs/37946253256)
  stopped after Install at `process_identity`. Both completed cleanup but did
  not qualify the successor or continuity. These observation failures do not
  establish an application-level upgrade failure.

The failed receipts do not identify lost rows or establish data loss; their
false continuity flags record incomplete qualification.

Released 0.1.28 also has a source-confirmed limitation when only a retained
0.1.26 format-11 index remains and no Codex rollout files survive. Ordinary
Refresh, startup refresh and automatic cadence do not trigger migration, and
the current reader rejects the old index. Its unified history projection is
therefore unavailable, although cached summaries may remain. No row deletion
has been proved. The passed journeys with discoverable logs do not close
this separate limitation.

The signed [Apple silicon existing-Keychain-credential run](https://github.com/adamallcock/tibotattle/actions/runs/37882400348)
passed 0.1.20-to-0.1.28 modern, invalid and locked fixtures, preserving items,
values and access controls. It also verified local synthetic historical Sol
repair through parser 20 with token and replay conservation. Intel existing
credentials and the complete credential failure matrix remain unqualified.
Unexpected automatic Keychain prompts remain a release blocker; do not weaken
credential protection to avoid them. Use the
[Mac release runbook](../runbooks/macos-stable-release-runbook.md) for the exact
migration and updater contracts.

The [Homebrew cask workflow](https://github.com/adamallcock/homebrew-tap/actions/runs/37930525017)
passed all four jobs. The cask readback resolved 0.1.28 with the published
arm64 and x64 DMG hashes. Cask resolution is separate from an installed upgrade.

## Windows

The 0.1.28 installer is signed and timestamped. Its
[fresh-VM installer-upgrade journey](https://github.com/adamallcock/tibotattle/actions/runs/37880387839)
installed the exact signed 0.1.26 predecessor, ran the exact 0.1.28 installer,
and preserved synthetic history, projects, threads, settings and durable opt-out
through the successor journey and cold restart. Uninstall and owned cleanup
passed. Automatic updater replacement was not exercised; this normal journey
does not requalify credential persistence, hosted enrollment or notification
delivery. Earlier unsigned or source-only Windows tests are not final-artifact
evidence.

## Linux

The released x86_64 AppImage has no native signing claim. The
[native x64 Xvfb/FUSE run](https://github.com/adamallcock/tibotattle/actions/runs/37879713389)
used the ordinary AppImage launcher and disposable Secret Service. It passed
clean install, local refresh, credential access, Chromium sandbox checks,
checksum-mismatch refusal, replacement of the exact public 0.1.26 predecessor,
automatic restart, settings and opt-out continuity, cold restart and owned cleanup.
The production feed URL was simulated locally with external networking disabled.
The [manifest](https://github.com/adamallcock/tibotattle/releases/download/v0.1.28/release-manifest.json)
records `cleanInstallSmokePassed: true`; the original receipt retains
`physicalDesktop: not_qualified`. Neither this bounded result nor public feed
readback establishes production-feed installed updating or physical desktop
integration.

## Maintenance rule

Update this declaration from exact release evidence and explicit acceptance.
Do not infer current support from an open pull request, development build,
screenshot or old receipt. A future release needs its own frozen source,
artifacts and qualification.
