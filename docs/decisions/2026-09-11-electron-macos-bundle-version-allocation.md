---
title: Electron macOS bundle version allocation
date: 2026-09-11
type: decision-record
status: accepted-source-contract
---

# Electron macOS bundle version allocation

Stable Electron 0.1.21 uses the explicit signed Mac allocation `1028` in
`config/macos-bundle-version-plan.cjs`. Both Mac architectures share it.
`CFBundleShortVersionString` remains `0.1.21`; the timestamp `buildNumber`
continues to identify the exact source candidate and artifact receipts.
The allocation itself is not signing, installation, or update evidence.

The native 0.1.18 predecessor uses `1026`, so Sparkle can order the new
bundle above it without relaxing Apple's version grammar or the Worker
validator. The held timestamp-based 0.1.21 installers must be rebuilt after
source integration. Previously frozen 0.1.19/0.1.20 artifacts and named private
rehearsal receipts retain explicit compatibility handling; they are not
allocations for future stable Mac releases. An unallocated future stable
release fails packaging.

## Two update entry points

Electron 0.1.20 has a larger timestamp `CFBundleVersion`, but its installed
updater selects releases by marketing semantic version. The locally pinned
`electron-updater` 6.8.9 `AppUpdater.isUpdateAvailable` compares `app.version`
with feed `version`; the regression executes this method for 0.1.20→0.1.21.
Its `MacUpdater` serves a URL-only loopback response to the default native
updater mode after choosing the candidate.

[Electron 43.2.0's dependency lock](https://github.com/electron/electron/blob/v43.2.0/DEPS)
pins Squirrel.Mac commit `0e5d146ba13101a1302d59ea6e6e0b3cace4ae38`.
[Electron's native adapter](https://github.com/electron/electron/blob/v43.2.0/shell/browser/auto_updater_mac.mm)
selects its default release-server mode for this call.
That mode's [download preparation](https://github.com/Squirrel/Squirrel.Mac/blob/0e5d146ba13101a1302d59ea6e6e0b3cace4ae38/Squirrel/SQRLUpdater.m)
and [installer verification](https://github.com/Squirrel/Squirrel.Mac/blob/0e5d146ba13101a1302d59ea6e6e0b3cace4ae38/Squirrel/SQRLInstaller.m)
verify the signed replacement without ordering `CFBundleVersion`.
Electron's applied [optional downgrade guard](https://github.com/electron/electron/blob/v43.2.0/patches/squirrel.mac/feat_add_ability_to_prevent_version_downgrades.patch)
uses `CFBundleShortVersionString`, not the build number. The other pinned
Squirrel patches introduce no build-number comparison.

This supports the source-level expectation that Electron 0.1.20→0.1.21
accepts the corrected allocation. Actual signed replacement remains required,
as does native 0.1.18→Electron through its real Sparkle Check for Updates flow.

## Verification contract

Signed artifact and installed-app inspectors call
`assertProductionElectronMacOSBundleMetadata` with actual plist values and
independently bound target, semantic version, and provenance build number.
The validator rejects a missing value, stale marketing version, wrong
allocation, or timestamp substituted for `1028`. Final updater metadata must
still bind the exact final signed ZIP/DMG bytes; this change does not weaken
that separate check or publish any artifact.


## 0.1.22 allocation

The combined desktop follow-up reserves stable `0.1.22` → `1029` for both Mac
architectures. It strictly follows the released `0.1.21` → `1028` allocation;
all earlier allocations remain unchanged. The semantic version is `0.1.22`,
while the independently selected provenance build number continues to bind
source candidates and artifact receipts. Allocation is not evidence of a build,
signature, installed update, or publication.


## 0.1.23 and 0.1.24 allocations

The published 0.1.23 Mac artifacts use allocation `1030`. Release preparation
reserves `0.1.24` → `1031` for both Mac architectures, preserving every earlier
allocation. The independently selected provenance build remains separate.
This allocation permits candidate preparation and does not establish signing,
installed qualification, update delivery, or publication.

## 2026-09-26 amendment: published 0.1.24 allocation

The `1031` candidate above was superseded before publication after its
native-upgrade qualification exposed startup diagnostics occupying the migration
target. The released 0.1.24 allocation is `1032` for both Mac architectures, as
recorded in `config/macos-bundle-version-plan.cjs`. A successor stable version
requires a new reviewed allocation; neither `1031` nor an inferred next number
is available for it. Allocation alone remains separate from signed-artifact and
installed-update evidence.

## 2026-09-26 amendment: 0.1.25 candidate allocation

For the 0.1.25 successor, allocate stable Mac bundle version `1033` to both
architectures. This follows the released 0.1.24 allocation `1032`; the
superseded unpublished `1031` candidate is not reused. The provenance build
number remains independent. This allocation enables candidate packaging and
does not claim signing, notarization, installed qualification, or publication.

## 2026-09-27 amendment: 0.1.26 successor allocation

The owner selected 0.1.26 after holding the signed but unpublished 0.1.25
candidate. Allocate stable Mac bundle version `1034` to both architectures,
following 0.1.25's `1033` without reusing or altering its tag or artifacts.
The independently selected provenance build number still binds each new
artifact. This allocation does not claim a signed build, installed credential
qualification, updater delivery, or publication.

## 2026-10-03 amendment: 0.1.27 successor allocation

For the successor to the published 0.1.26 release, allocate stable Mac bundle
version `1035` to both architectures. This follows `1034` and preserves every
earlier allocation. Read-only GitHub checks on 2026-10-03 found no `v0.1.27`
tag or release, and the source allocation plan contained no `1035` reservation.
The independently selected provenance build number is `2026100301`, based on
the 2026-10-03 client date in America/New_York. It identifies the exact candidate
and its receipts; it must not substitute for the Apple bundle version.
Allocation enables candidate preparation and does not establish a signed or
notarized artifact, installed qualification, updater delivery, or publication.

## 2026-10-26 amendment: 0.1.29 Terra successor allocation

Allocate stable `0.1.29` → `1037` for both Mac architectures, following published
`0.1.28` → `1036` and preserving every earlier allocation. The independent
provenance build is `2026102601`, selected for the 2026-10-26 client date in
America/New_York. It identifies the source candidate and artifact receipts;
it never substitutes for the Apple bundle version. Allocation is source
preparation only, not signed-artifact, installed-update, or publication proof.

## 2026-11-21 amendment for the 0.1.30 candidate

Allocate stable macOS bundle version `1038` to both 0.1.30 architectures.
This follows published 0.1.29 bundle `1037` and preserves the existing
allocations. The candidate's independent provenance build is `2026112101`,
selected for November 21, 2026 in America/New_York. Read-only checks on that
date found no GitHub `v0.1.30` tag or release and no earlier `1038` entry
in the source allocation plan. Signing, installed qualification, and
publication each require evidence for the exact new artifacts.

## 2026-11-26 amendment for the 0.1.31 candidate

Allocate stable macOS bundle version `1039` to both 0.1.31 architectures,
following published 0.1.30 bundle `1038`. The separate provenance build is
`2026112701`. On November 26, 2026, the public GitHub repository had no
`v0.1.31` tag and the source plan had no earlier `1039` entry. The signed,
installed, updater and published artifacts each require their own evidence.

## 2026-12-11 amendment for the 0.1.32 candidate

Allocate stable macOS bundle version `1040` to both 0.1.32 architectures,
following the published 0.1.31 bundle `1039`. The separate candidate provenance
build is `2026121101`. On December 11, 2026, read-only checks found no GitHub
`v0.1.32` tag or public release and no previous allocation of `1040`.
The allocation enables packaging. Signing, installed qualification, updater
delivery and publication each require evidence for the exact candidate bytes.

## 2026-12-19 amendment for the 0.1.33 candidate

Both macOS architectures use bundle version `1041` after the published
0.1.32 bundle `1040`. The independent provenance build is `2026122001`.
Before allocation the repository had no v0.1.33 release, tag or earlier
allocation of this bundle number. Packaging, signing, installation and update
delivery each require separate evidence for the candidate.

## 2026-12-21 amendment for the 0.1.34 candidate

Both macOS architectures use bundle version `1042` after the published
0.1.33 bundle `1041`. The independent provenance build is `2026122101`.
The allocation enables candidate preparation. Signing, notarization, installed
qualification, updater delivery and publication each require separate evidence
for the exact candidate bytes.

## 2026-12-27 amendment for the 0.1.35 candidate

Reserve bundle version `1043` for both macOS architectures after the
published 0.1.34 bundle `1042`. The independent provenance build is
`2026122701`. Verify signatures, notarization, installed behavior and
updater delivery against the final bytes before claiming each result.

## 2026-12-28 amendment for the 0.1.36 candidate

Allocate bundle version `1044` to both macOS architectures with provenance
build `2026122801`. The published predecessor is 0.1.34 with bundle `1042`.
The unshipped 0.1.35 source candidate retains bundle `1043`, build
`2026122701` and its source tag. The 0.1.36 updater qualification therefore
uses the direct 0.1.34 to 0.1.36 route. Signing, notarization, installed
qualification, updater delivery and publication require separate evidence for
the exact 0.1.36 bytes.

## 2026-12-30 amendment for the 0.1.37 candidate

Allocate bundle version `1045` to both macOS architectures for provenance
build `2026123001`. The published predecessor is 0.1.36 with bundle `1044`
and build `2026122801`. Verify each direct upgrade independently against
its published installer, update archive and application digest. Signing,
notarization and live delivery require separate evidence.
