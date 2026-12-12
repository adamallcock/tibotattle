---
title: TiboTattle 0.1.32 release publication receipt
date: 2026-12-12
type: receipt
status: verified
---

# TiboTattle 0.1.32 release publication receipt

This December 12, 2026 UTC snapshot records the four published installers,
stable updater feeds, Homebrew cask and download website. The installed
lifecycle records name the tested target, predecessor and scope.
[Platform qualification](../reference/platform-support.md#0132-artifact-qualification)

## Immutable GitHub release

GitHub release `479036686` was published at **01:01:18 UTC**. Independent
readback at **01:01:44 UTC** confirmed that it was immutable and GitHub Latest
resolved to `v0.1.32`. Annotated tag object
`61b9b4cea22cfedacbc835081eb775edcee2c21d` resolves to application source
`fc25629cf72ad9a2cd2f0a87f31c94a8befff2f5`. Release source PR #329 merged at
`45ce553c9e2569c382be7df2e31efe8c55028aa4` with the same Git tree,
`1def33c8d2d60ddeb652596bffe4abfdd9fbcfe6`, after all 15 checks passed.
[Release source review](https://github.com/adamallcock/tibotattle/pull/329) ·
[Source tag](https://github.com/adamallcock/tibotattle/tree/v0.1.32)

Fresh downloads matched all 20 published assets, including independent
download and digest checks of both Mac installers. The GitHub release and
per-asset attestations verified. The manifest SHA-256 is
`7253c882b48cb35d9ddf840dfd9800f09adeaf930332b998f53681ff2683efb1`.
The admitted asset inventory SHA-256 is
`f9fefbdf648fe88fcdc276b49d5b0f15e246b9d2c7b9bb7b1564222c62940e5f`.
The per-installer SBOM and artifact provenance fields are null.
[Published release](https://github.com/adamallcock/tibotattle/releases/tag/v0.1.32) ·
[Manifest](https://github.com/adamallcock/tibotattle/releases/download/v0.1.32/release-manifest.json) ·
[All-file checksums](https://github.com/adamallcock/tibotattle/releases/download/v0.1.32/SHA256SUMS-ALL-RELEASE-FILES)

## Release qualification

The four installers bind to packaging build `2026121101`. Both Mac installers
use bundle version `1040`. All nine prepublication native workflow archives
matched the reviewed release inputs.
[Four-target source build](https://github.com/adamallcock/tibotattle/actions/runs/48905703722) ·
[Installed platform evidence and limits](../reference/platform-support.md#0132-artifact-qualification)

The broad root suite passed 6,349 tests with 44 conditional skips. The
companion passed 410 tests, macOS transition 127, browser 1,096, release site
81, release trust 88, and synthetic admission 197. Preflight, documentation
and architecture checks passed. The frozen source revalidated the ten
regenerated R7 receipts across Node 24.14.0 and 26.2.0. Each R7 decision
remains `release_open` with 19 unresolved resource bounds.
[Node 24 release decision](../../generated/r7-release-decision-node24.14.0-v0.1.json) ·
[Node 26 release decision](../../generated/r7-release-decision-node26.2.0-v0.1.json)

An isolated Node harness exercised ingestion and read projections using
digest-verified ASAR bytes from the signed 0.1.31 and 0.1.32 apps for both
Mac architectures. Source replay preserved three synthetic observation IDs
and 66,000 tokens. It recovered both Astra model identities from retained
logs, priced regular Astra at $0.16 API-equivalent at Standard, kept
Healthcare unpriced, and retained the unknown identity of the event whose
log was absent. The repeated refresh kept the same generation. Installed
GUI and updater journeys have separate evidence.
[Release notes](../../release-notes/0.1.32.md) ·
[Platform qualification](../reference/platform-support.md#0132-artifact-qualification)

## Stable updater feeds

Independent public readback at **01:28:28 UTC** matched the four stable
Electron metadata files. The final Electron verification matched all 14
objects, including the ten immutable download objects. Independent public
readback at **01:34:22 UTC** matched both native Sparkle appcasts. Their
Ed25519 signatures and exact published DMG enclosures verified for Mac
bundle `1040`. Both publication operations released their locks.
The final independent channel check began at **01:35:48 UTC** and matched
the Electron inventory, both appcasts and their signed DMGs and release
manifests, and the audited cask.

| Stable feed | Observed SHA-256 | Verified payload scope |
| --- | --- | --- |
| [Electron macOS Apple silicon](https://updates.tibotattle.com/electron/stable/darwin-arm64/latest-mac.yml) | `a0ab8720281f6c974f3c8687b34a5cb78fc3cb8979dd3268b072cb85cc28e985` | 4 exact download objects |
| [Electron macOS Intel](https://updates.tibotattle.com/electron/stable/darwin-x64/latest-mac.yml) | `c3f75bcb29c03cb8a082f0c423f86e2319707748024a92bd611d12459e3dc030` | 4 exact download objects |
| [Electron Windows x64](https://updates.tibotattle.com/electron/stable/win32-x64/latest.yml) | `f261dcf5e5131aa0c800875c69eafc952931c81a95019d74c8a6b16da32bc42c` | 1 exact download object |
| [Electron Linux x86_64](https://updates.tibotattle.com/electron/stable/linux-x64/latest-linux.yml) | `8adb21f1813f7b90968ba030ed1f7eb16e455f2e406283d3c79d2a28b10ef9c3` | 1 exact download object |
| [Native Sparkle Apple silicon](https://updates.tibotattle.com/appcast.xml) | `3addfa66e482cf321286632f18d437a9cbe5008eaca374c99e9fc140fb32e901` | Signed DMG enclosure and exact released bytes |
| [Native Sparkle Intel](https://updates.tibotattle.com/intel/appcast.xml) | `1984523d010dea10053952b9b53ab0fd6e5bd1e92c8473228bb1d2757b1a9f2d` | Signed DMG enclosure and exact released bytes |

## Installed Mac updates

Production Electron upgrades from the exact published 0.1.31 app passed on
both architectures. The updater installed and relaunched the signed
successor through the stable feed and preserved rows, preferences, device
salt and opt-out. A normal dashboard refresh after cold restart indexed
new synthetic activity. Replay kept the generation and added no duplicate
usage or quota observations.
[Electron on Apple silicon](https://github.com/adamallcock/tibotattle/actions/runs/48913166527) ·
[Electron on Intel](https://github.com/adamallcock/tibotattle/actions/runs/48913196621)

Production Sparkle upgraded the signed 0.1.18 native app to the exact signed
0.1.32 successor through both retained feeds. Both accepted runs verified
relaunch, migration and retained state through restart.
[Native Sparkle on Apple silicon](https://github.com/adamallcock/tibotattle/actions/runs/48913559118) ·
[Native Sparkle on Intel](https://github.com/adamallcock/tibotattle/actions/runs/48914201603)

The first Intel production Sparkle run reached **Install Update**, then
failed its bounded process-identity check before it could verify relaunch or
migration. The runner's owned cleanup passed. A fresh run with byte-identical
dispatch inputs passed the complete journey. Both results remain part of the
release evidence.
[Initial Intel Sparkle run](https://github.com/adamallcock/tibotattle/actions/runs/48913685336) ·
[Exact-input Intel retry](https://github.com/adamallcock/tibotattle/actions/runs/48914201603)

## Homebrew

The tap workflow passed cask audit, install and uninstall natively on Apple
silicon and Intel. Independent readback at **01:09:00 UTC** verified the
0.1.32 cask at tap commit `a544140c1dcbe363c5ac85ac1e358656714f0460`, blob
`c33eb138620a0dfe4b41d538f69f1cb9208b388b` and SHA-256
`5715c7971692c3dd40cb2eec57918fc29081e02d71bf0fe6e9848531efc911d1`.
Both cask DMG hashes matched the published Mac installers.
[Tap workflow](https://github.com/adamallcock/homebrew-tap/actions/runs/48910242840) ·
[Verified cask](https://github.com/adamallcock/homebrew-tap/blob/a544140c1dcbe363c5ac85ac1e358656714f0460/Casks/tibotattle.rb)

## Website downloads

The typed deployment used reviewed source
`3d1c5133722b652c833a96e0c826e27f0c758471`, merged in PR #330 with the same
Git tree. Ingress readback at **01:36:10 UTC** verified 100% of traffic on
edge version `d657249a-48ef-4ea2-9b4e-41ddbefa2e6b`. The typed release
receipt SHA-256 is
`f631ae2be0406a3028de8babf84c163a5b790fc905643ba86cc5b23d4b0d05af`.
The deployment journal verified the release and its lock was released.
[Website source review](https://github.com/adamallcock/tibotattle/pull/330)

Public readback at **01:36:42 UTC** verified the 38-file inventory and
matched byte lengths and SHA-256 digests for all four installer downloads.
Both reads of the live release site manifest matched SHA-256
`d0cc004f1229f0597ce61604907ef03e871a42e229cf9f28a1a051f224152505`.
The decoded Brotli response matched the 41,341-byte staged HTML. An alternate
41,708-byte representation differed only by Cloudflare's 367-byte Web
Analytics script before the closing body tag.
Cache-busted crawler checks verified Open Graph and Twitter metadata,
a 1200×630 PNG social image, `summary_large_image`, crawler access and the
`www` HTTP 308 redirect.
[Public site manifest](https://tibotattle.com/release-site-manifest.json) ·
[Download website](https://tibotattle.com/)

Chrome at 1280 px and 390 px verified all four platform tabs and the versioned
guide. The sampled public Standard performance view had no eligible 6.3 row
at readback. The published catalog included the 6.3 model names, and a
separate synthetic browser check exercised 6.3 allowance and performance
at both widths.
[Versioned verification guide](https://github.com/adamallcock/tibotattle/blob/v0.1.32/docs/verify-release.md)

The typed deployment preserved production routing and configuration.
Readiness and public health passed against the retained GCP origin.
An independent read at **01:37:49 UTC** confirmed the public site and
manifest, download links, social image, crawler access, GCP health and
readiness, all six feeds and the tap cask.
[Public health](https://tibotattle.com/api/health)

## Hosted pricing kernel

The GCP origin at source `a6b251d9d029380bb4734c1842c53c25a355b9ae` served
kernel 31 and pricing registry `app-official-api-prices-v0.12` at 100% of origin
traffic at **23:26:18 UTC** on December 11, 2026. The release checks verified
health, the four job templates and restoration of both schedules. Public
readback matched every one of the 442 previously published daily payloads
exactly, including 412 with reported dollar values. The existing allowance
values also matched. Subsequent calculations follow the ordinary schedule.
[Serving source review](https://github.com/adamallcock/tibotattle/pull/331) ·
[Public health](https://tibotattle.com/api/health)
