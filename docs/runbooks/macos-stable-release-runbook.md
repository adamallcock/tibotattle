---
title: macOS Electron release and native upgrade feeds
date: 2026-09-28
type: runbook
status: maintained
---

# macOS release and incoming native upgrades

Electron owns new macOS application builds. The native AppKit source and its
builder have been retired. Existing native 0.1.18 installations still receive
Electron through their signed Sparkle feeds. This runbook covers the macOS
qualification boundary; follow [cross-platform publication](./2026-08-18-cross-platform-release-publication.md)
and [exact publication reconciliation](./release-publication-reconciliation.md)
for the complete release and its remote surfaces. Source checks, signed
artifacts, installed journeys and public readback are separate evidence.

Secrets and exact retrieval commands stay in the private release-machine
runbook. Never place credentials, private paths, signing logs or staging
journals in a public manifest or updater receipt.

## Separate Apple silicon and Intel candidates

Freeze one reviewed source and two architecture-specific signed Electron DMGs.
Each target needs its own artifact digest, trust inspection, installed evidence
and publication receipt. The ordinary GitHub installer name and the legacy
Sparkle enclosure alias can differ, but their bytes and digest must match.

| Target | Feed retained for native installations | Installed qualification |
| --- | --- | --- |
| Apple silicon (`arm64`) | `/appcast.xml` | Native 0.1.18 to signed Electron on Apple silicon |
| Intel (`x64`) | `/intel/appcast.xml` | Native 0.1.18 to signed Electron on Intel |

Both feeds retain their stable signing key and atomic publication guard. The
Electron app also has its separate outgoing updater feeds. Do not substitute an
Electron YAML feed for either native Sparkle feed. The signed Electron
`Info.plist` retains native 0.1.18's public `SUPublicEDKey` as a passive
compatibility value; it does not run a second updater.

## Native Sparkle to Electron transition

1. Prepare the signed, notarized and stapled Electron candidate and its updater
   ZIPs using the Electron release path. Verify its exact bundle version,
   architecture, ASAR digest, native handover helper, public key, code signature
   and outgoing updater configuration. The reviewed bundle allocation is in
   [the decision record](../decisions/2026-09-11-electron-macos-bundle-version-allocation.md).
2. Run `npm run product:macos:transition:test` for the retained source contracts.
   It prepares pinned Sparkle tools and checks historical predecessor manifests,
   key continuity, signed feeds, publisher rules and Electron transition logic.
   This is not installed-app evidence.
3. Generate isolated signed incoming appcasts with
   `scripts/generate-sparkle-appcast.js --electron-transition` and
   `--electron-transition-test-source` for the exact candidate. The test
   namespace is `electron/test/native-sparkle/<source>/<bundleVersion>/<dmgSha256>/`.
   The production publisher refuses that namespace.
4. Dispatch `electron-macos-sparkle-transition.yml` on both hosted Mac
   architectures, binding its closed release identity to the exact source,
   signed installer, ASAR and test feed hashes. Use the immutable signed native
   0.1.18 predecessor. Its real Check for Updates and Install controls must
   install Electron and preserve rows, settings, device salt and recorded
   opt-out across relaunch and restart. The workflow's test-feed override is
   confined to its disposable account. An ARM receipt does not qualify Intel.
   The runner retains separate initial and final cleanup diagnostics. They use a
   closed schema with fixed refusal/phase names and capped counts of owned or
   unresolved process categories, never process IDs, commands, paths or text.
   Missing inventory remains unavailable. A later successful cleanup cannot
   replace a failed first cleanup or qualify the unexecuted restart checks.
   Poll identity/inventory refusals retain their original code; only an exhausted
   deadline is `owned_processes_remaining`. The existing ten-second signal
   waits and 180-second relaunch limit remain unchanged.
5. Attach both passing, exact-byte receipts to the
   `tibotattle-electron-sparkle-transition-v1` publisher receipt. Revalidate
   the signed mounted DMGs, predecessor manifests, source tag and incoming key
   before preparing final appcasts. The signed native 0.1.18 DMG and its
   published manifest are predecessor inputs; rebuilding the retired app is
   neither possible nor necessary.
6. Coordinate the final GitHub release, Electron feeds, both guarded Sparkle
   feeds, Homebrew cask and website through the cross-platform runbook. After
   publication, read back each public surface and rerun the native journeys
   with `production_feed` and no test override. Separately run
   `electron-macos-production-update.yml` from the pinned released Electron
   predecessor. Keep test and production receipts distinct.

## Current Electron production-update acceptance

After the exact 0.1.37 GitHub artifacts and ordinary Electron stable feeds are
published, run `electron-macos-production-update.yml` in `plan` then `execute`
mode for both `darwin-arm64` and `darwin-x64`. Use
`tibotattle-production-electron-update-intake-v12` in `identity_json` together
with the unchanged candidate `sourceCandidate` receipt. The closed fields are
`schemaVersion`, `target`, `sourceRevision`, `buildNumber`, `version`,
`bundleVersion`, `dmgSha256`, `asarSha256`, `zipSha256`, `feedSha256`, and
`predecessorAsarSha256`. The workflow supplies `directory` and uses the
fixed predecessor and feed URLs. V12 admits only 0.1.36 → 0.1.37 (bundle 1044 → 1045)
with successor provenance build `2026123001`. The unchanged source receipt
independently binds the successor source and build. The 0.1.35 source candidate
remains tagged with build `2026122701` and bundle `1043`. Execute requires
`RUN_DISPOSABLE_PRODUCTION_ELECTRON_UPDATE`. Historical routes retain their
original pairs, including v2 0.1.26 → 0.1.27, v3 0.1.26 → 0.1.28,
v4 0.1.28 → 0.1.29, v5 0.1.29 → 0.1.30, v6 0.1.30 → 0.1.31,
v7 0.1.31 → 0.1.32, v8 0.1.32 → 0.1.33, v9 0.1.33 → 0.1.34 and
v10 0.1.34 → the unshipped 0.1.35 candidate, and v11 0.1.34 → 0.1.36.

The [published 0.1.36 manifest](https://github.com/adamallcock/tibotattle/releases/download/v0.1.36/release-manifest.json)
pins source `35de035ecf32eb98ed72db00599efc9c599d5e16` and the DMG digests.
Its SHA-256 is `653ddd3716923fdbbbafd7aa4cfb3f4fec09aaa7f08cfb7c898256a5a13458cd`.
The [pinned test fixture](../../test/fixtures/releases/v0.1.36/release-manifest.json)
records the same manifest. Verify each ASAR in the published updater ZIP
against its architecture-specific digest.

| Architecture | DMG SHA-256 | ASAR SHA-256 |
| --- | --- | --- |
| Apple silicon | `32582f217b3aedd1299de7398c32cbb477ce190d4cdd31afd92ace72e1c37657` | `773de794d11286ab07b3ae5510fbadff1f93f568b021432d56cf74fdba9291b8` |
| Intel | `7156d979f2e4b8a9c7a1db3963925331d0dc15410585c72e7c9050de290ba903` | `fdbf7e80795c84e0a426236d80569e3c4e0707cff9504455d1ff5200cef8df01` |

The v12 journey requires fresh receipts on both architectures. The published
predecessor has provenance build `2026122801` and bundle `1044`.

### Historical v11 predecessor identity

The [published 0.1.34 manifest](https://github.com/adamallcock/tibotattle/releases/download/v0.1.34/release-manifest.json)
pins source `9ca2c1f9dece0bdf1331142ea352fb2ea57d6986` and the DMG digests.
Its SHA-256 is `2b68322b113719c8a1cd36d7a9f53c0cceecc36990939a75fd04220d8380b96b`.
Verify the ASAR in each published updater ZIP against its own pinned digest.

| Architecture | DMG SHA-256 | ASAR SHA-256 |
| --- | --- | --- |
| Apple silicon | `ac74fa089ace84bb4592f581f19d0ed1f653aa4c8f948bb2d203fdc2055e4be6` | `16c7c6fad5450dcb2d3fd88bf77c9d79eb5c7f9a4bf956e644092b70093a99de` |
| Intel | `cfa06c41281ec8fd0fc585bd5f35de037633a4888a84c4c3339481ce867e4fa2` | `cfeb3a3b1d2bc652f16a09b1096f7a48dd28a39cff370c233d171f9545547e4c` |

The v11 route used predecessor build `2026122101` and bundle `1042`.

### Historical v9 predecessor identity

The [published 0.1.33 manifest](https://github.com/adamallcock/tibotattle/releases/download/v0.1.33/release-manifest.json)
binds source `cf09da61432c54edae1a1a18afbc8e30f37d1d4c` and the DMG digests.
Its SHA-256 is `cf52ccefbc10945cd31aa4d328cbbca361c4ec30107aa46f30e4c87523dff7a2`.
The ASAR digests are pinned to the published updater ZIP contents.

| Architecture | DMG SHA-256 | ASAR SHA-256 |
| --- | --- | --- |
| Apple silicon | `29751b5c907e431f6e4d745895c1e88f9dca2b94dfa2a67d4d287028be509f21` | `ea434e463bd460d8bf685504c75f5024683a8521bd6a101729ce470a3b4498f3` |
| Intel | `b88e2b1425751b385bcb7f4cf713ec75397120261f8439547849e6d0348fdf43` | `c0407eddf2bcde26671a8f759f8f50eda0d16d4f041727a67775e8e8dbe2492b` |

The v9 predecessor has provenance build `2026122001` and bundle `1041`.
Use the original receipts only for that route.

### Historical v8 predecessor identity

The published 0.1.32 manifest binds source
`fc25629cf72ad9a2cd2f0a87f31c94a8befff2f5` and the DMG digests. Its SHA-256 is
`7253c882b48cb35d9ddf840dfd9800f09adeaf930332b998f53681ff2683efb1`. The
installed 0.1.32 production-update receipts bind the ASAR hashes to those
DMGs. [Published manifest](https://github.com/adamallcock/tibotattle/releases/download/v0.1.32/release-manifest.json) ·
[Apple silicon run](https://github.com/adamallcock/tibotattle/actions/runs/48913166527) ·
[Intel run](https://github.com/adamallcock/tibotattle/actions/runs/48913196621)

| Architecture | DMG SHA-256 | ASAR SHA-256 |
| --- | --- | --- |
| Apple silicon | `b5cb0e9853c6f577baa0e761f3dbd708ec338250482dc9cfc7f6007f2022ac88` | `f46d49186bfeb5db976e0cd915ff3dd369e0a0ef62bfd4e2d6809ab56e2f40f5` |
| Intel | `fea1e72a6599e1a0e69b0fefa17742c5f4f72254de3b01e6ec8c556add9149fc` | `84e424d46d8ec8fa9b103c6c08d46fa845c5adda4c3ae7ff8da7ba969c8396cc` |

V8 admission requires the pinned predecessor ASAR hash for the selected
architecture. Execute verifies the downloaded DMG, installed ASAR, signed
bundle, architecture, 0.1.32 package and source, provenance build
`2026121101`, and bundle version `1040` before launching the predecessor.

Before launching the predecessor, the runner snapshots that verified archive
into private scratch and uses its public local-index API to create synthetic
retained state and read the baseline. V4 through v8 seed from their respective
published format-12 predecessors. V9 through v12 each seed a published format-14
predecessor.
Historical v3 keeps 0.1.26 at format 11 until
the installed successor performs its real forward migration to format 12.
Post-update continuity reads use the current API; neither database version labels nor the
signed application are modified to make the predecessor accept newer state.
The scratch snapshot is removed after baseline inspection, including on failure.

For v3 through v12, the verified predecessor's normal ingestion API builds the retained
index from a synthetic usage source. The fixture then retires only that owned
source and keeps a separate metadata-only rollout discoverable. This makes
ordinary startup refresh eligible without adding usage or quota observations.
The retained v3 artifact regression checks repeated predecessor and successor
refreshes, including retained rows and the explicit partial-provenance state. This journey
qualifies an upgrade with a discoverable source; profiles with no surviving
source files require separate qualification.

For v8 the signed 0.1.32 installation seeds an intact format-12 index.
The runner waits for the updater-created 0.1.33 process to publish format 14.
It checks the earlier reader's exact refusal and the new reader's ability to
read the same history. No intermediate format or altered metadata qualifies.
Each poll binds the same process and the same readiness deadline.

The v8 continuity check first verifies the complete format-12 rows against
the seed. It derives the expected format-14 usage rows by appending
`model_token_id: null` to each retained row. The retired synthetic source
cannot supply a model token. The runner compares every column returned by
the successor, including the new field. An absent field, a non-null token,
an unexpected column or any change to the prior values fails the check.
Earlier routes retain their original comparisons.

V9 through v12 use format 14 on both sides. The runner requires intact format-14
compatibility metadata and compares the complete retained rows against the
predecessor seed. Existing non-null `model_token_id` values remain part of
the digest, as do null values and all other columns. No format migration or
null substitution is expected. The post-restart activity and repeat checks
still apply.

Historical v4 through v7 require intact format-12 metadata and read-only continuity reads, checking
the same updater-created process identity before and after each read. It does
not accept another format or a current-format integrity failure. The same fixed
readiness deadline and owned cleanup rules apply.

For historical v3, the runner passively waits for the updater-created successor to publish
format 12 before checking first-launch continuity. An intact format-11 baseline
can remain visible while ordinary refresh migrates a staging copy. Each poll
checks the same successor process identity; current-format read failures, an
invalid predecessor index, a changed process or an expired deadline fail the
check. The runner never migrates the database, forces refresh, or restarts the
app to manufacture first-launch readiness.

The ordinary Settings check/download/install/restart path must replace the
app with the exact published candidate and preserve rows, settings, salt and
recorded opt-out. V2 through v12 require every captured predecessor process identity,
including an orphaned companion, to exit before accepting the updater-created
successor; later cleanup cannot satisfy that observation. Capture binds each
process command and start time from one bounded inventory sample. The complete
predecessor snapshot must validate before Install is invoked; an unresolved
live identity fails closed and cannot overwrite a previously verified identity.
After Install, unresolved process observations stay pending within the existing
fixed deadline. Newly unresolved descendants remain pending through orphaning
until absence or proven ownership; uncertainty cannot establish exit or admit
a successor. Malformed inventory remains fatal. Cleanup requires a proven
identity at initial capture and immediately before every signal. Only during
the existing ten-second post-signal poll may an observed unresolved identity
remain pending for reobservation; it never grants signal authority or counts
as absence. Unresolved descendants remain pending through orphaning and PID
reuse. Cleanup succeeds only after a fresh inventory proves absence and the
final application/helper absence checks pass. Persistent uncertainty at the
deadline, unavailable inventory, and initial or pre-signal identity failures
remain fatal.
V6 through v12 check retained history on the updater-created launch and after a
controlled restart. The runner waits for startup refresh to finish before
adding one synthetic usage and quota observation to the disposable Codex home.
For each of two ordinary **Update local usage** actions,
the runner binds the accepted POST from the dashboard click to its terminal
refresh ID. The first refresh must index the observation once. The replay must
report zero inserts and the same generation, with three usage events and three
source-scoped quota occurrences. Read-only SQLite checks bind the counts and
digests of the original and added usage, canonical quota and source-scoped
quota occurrence rows. This installed journey covers continuity
and repeated refresh. Checkpoint interruption and recovery have their own
[source tests](../../test/local-unified-index-checkpoint-batches.test.js).

Retain the separate `tibotattle-signed-macos-production-update-v12` receipt for
each architecture. In an executed pass, both `postRestartActivityIndexed`
and `postRestartRefreshNoDuplicates` must be true.
The receipt records `existingCredentialFixture: false` because the signed
credential fixture runs separately. Earlier v1 through v11 routes remain
bound to their original predecessors and artifacts.

This is post-activation acceptance of the real production feed. It does not
create a prepublication updater lane, rewrite signed apps, change feed URLs,
or substitute plan/source tests for installed evidence. The workflow runner
revision must descend from the frozen application source at the same package
version; the app source and original candidate receipt are never rewritten.

## Native Keychain migration gate

The [handover runbook](./2026-09-07-macos-native-to-electron-handover.md) owns
state recovery, helper behavior and preserved sharing choice. The
[synthetic credential fixture](../../test/fixtures/macos-keychain-migration/README.md)
and `electron-macos-credentials.yml` exercise existing credentials on a signed
installed Electron replacement. A passing synthetic journey does not prove all
failure paths or every user Keychain state. Unexpected Keychain prompts block
release. Keep the existing key access and owner approval requirements. The
0.1.33 credential lane uses its established disposable 0.1.20 predecessor and
requires a new receipt for the exact replacement bytes. The runner enables the
additional historical GPT-6.1 Sol fixture only for 0.1.27 and 0.1.28. Any
retained historical repair receipt applies to its own build and parser.
Signing-key access on the release machine is a separate owner provisioning
step; it does not authorize routine app Keychain prompts.

## Current-candidate admission

The Mac qualification workflows admit an exact source candidate before
installing verification dependencies or downloading artifacts. Supply the
unchanged `production-source-candidate.json` receipt as the `sourceCandidate`
member of the workflow identity. The shared
[`electron-macos-qualification-identity.mjs`](../../scripts/lib/electron-macos-qualification-identity.mjs)
checks source, runner, package version, bundle allocation and provenance build
against the selected target. It does not allocate a version or mark an
installed test as passed. Keep predecessor pins unchanged unless their separate
compatibility contract is reviewed.

Run `node --test test/electron-macos-qualification-identity.test.mjs` for admission
regressions. The two installed transition receipts, clean-profile receipts,
existing-credential result and Electron-to-Electron updater receipts remain
separate gates, each bound to signed candidate bytes.

## Publication and readback

The final appcasts use the pinned official Sparkle `generate_appcast` and
`sign_update` tools. `scripts/publish-sparkle-update.js` validates the
transition receipt, exact predecessor manifest, signed feed, enclosure,
source provenance and stable key. Publish only after the corresponding
protected release and exact candidate have qualified. The publisher uses
architecture-specific immutable R2 keys and an authenticated atomic appcast
guard. The public appcast must be re-fetched and verified after a write.

`scripts/reconcile-release-publication.mjs` compares the canonical manifest,
GitHub assets, both native appcasts, Electron feeds, tap and website. Its default
mode is read-only; remote writes remain separate protected operations. A
successful source test, prepared plan or saved operation journal is not proof
that those surfaces are live or synchronized.
