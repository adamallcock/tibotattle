---
title: Remove the legacy build downloader dependency chains
date: 2026-10-09
type: decision-record
status: implemented
---

## Scope and source contract

Root build tooling retains `electron-builder` and `app-builder-lib` **26.15.7**.
A scoped pnpm override selects **@electron/get 5.1.0**, with its optional proxy
dependency pinned to **undici 7.30.1**. The existing builder patch retains the
Windows signing ledger and Linux sandbox changes and adds only the downloader
adaptation. This changes source tooling; it does not qualify or publish a new
client artifact and does not deploy the Worker.

The old `got`, `cacheable-request`, `http-cache-semantics`, `global-agent`,
`roarr` and `sprintf-js` packages are absent from both recursive root lock
sections and the isolated installed dependency inventory. Consequently the
root HTTP-cache patch, OSV exception and expiring guard are retired in this
source. The [earlier exception decision](2026-10-03-v0-1-27-http-cache-advisory-exception.md)
remains historical evidence for its exact earlier source and artifacts; its
scope and exclusive October 10 expiry are not extended to replacement builds.

This is dependency removal, not a finding that stock HTTP-cache 4.3.0 is fixed.
The [published 4.3.0 source](https://registry.npmjs.org/http-cache-semantics/4.3.0)
still contains the reviewed max-stale path, and the
[advisory](https://github.com/advisories/GHSA-ch52-4w7c-c8xp) did not identify a
patched version when this change was prepared.

## Downloader compatibility

The fetch deadline, proxy and retry adaptation follows the published
[builder 27.0.0-alpha.10 source](https://registry.npmjs.org/app-builder-lib/27.0.0-alpha.10)
without adopting that alpha builder or its unrelated dependencies. The reviewed
`dist/util/electronGet.js` SHA-256 is
`bfe282556ef6333b60c828c52a094e2f384512355a5b974c78af7fd12fbb72fd`.

Both stable builder download entrypoints use the adapter. Artifact naming,
mirrors, archive locks, cache modes and checksum verification remain owned by
the existing builder and get. Each retry receives a fresh request deadline;
caller cancellation is retained. The adapter handles fetch error status and
nested network error codes and closes only dispatchers it creates. Proxy
selection honors HTTP_PROXY, HTTPS_PROXY and NO_PROXY and their lowercase
forms. Missing proxy support fails rather than silently downloading directly.

Legacy request deadlines and explicit HTTPS trust options are translated.
Default TLS certificate verification stays enabled. A caller-supplied fetch
dispatcher remains caller-owned. Arbitrary legacy Got options, phase-specific
Got deadlines, and conflicting dispatcher/HTTPS options are explicitly refused;
they must not be silently ignored by fetch. A caller-provided downloader retains
its own option contract. No repository packaging configuration currently uses
an unsupported custom Got option.

## December 11 build dependency updates

The December 11 lock selected cross-spawn **7.1.2**, minimatch **11.0.12** on the
existing builder and universal overrides, glob **14.0.9**, and tar **8.1.7**.
It retained builder **26.15.7** and its transport patch. The published
advisory ranges for glob and tar require newer major versions of those
packages. [Glob advisory](https://osv.dev/vulnerability/GHSA-c6wh-w8c3-cv3g)
and [tar advisory](https://osv.dev/vulnerability/GHSA-7c32-79xj-j3jp).

- ASAR **3.4.1** keeps its CommonJS and archive interfaces. Its filesystem
  crawl uses glob's promise API with upstream's Windows separator handling and
  a deterministic sort. [ASAR upstream crawl](https://github.com/electron/asar/blob/v4.3.4/src/crawlfs.ts)
- The Windows Squirrel dependency `temp` **0.9.4** cleans up tracked literal
  paths with Node's `fs.rm` and `fs.rmSync`, which removes the old `rimraf`
  and glob dependency chain while retaining recursive cleanup and retries.
- node-gyp **12.4.0** uses tar 8's explicit stream input via the upstream
  header-download adapter. It drains the download after extraction so the
  SHA-256 validation includes every byte. The pinned node-gyp and tar support
  the workspace Node **22.13.0** floor. [Published node-gyp 13.2.0 source](https://registry.npmjs.org/node-gyp/13.2.0)

Qualify these patches from a fresh checkout-local `node_modules`. An
incremental pnpm install over the earlier tree resolved the patched node-gyp
snapshot but retained its previous source file. The fresh frozen install and
loopback header test exercise the actual applied patch.

## December 30 dependency refresh

The existing builder, Electron Universal and glob overrides now select
[minimatch 11.0.25](https://github.com/advisories/GHSA-p9q2-3w37-w9wr).
The builder and node-gyp use [tar 8.2.3](https://github.com/isaacs/node-tar/releases/tag/v8.2.3).
It includes the fixes for [extraction](https://github.com/advisories/GHSA-4fq2-59rh-c7cw),
[Windows paths](https://github.com/advisories/GHSA-q375-c72j-q2hj) and the
[follow-up affecting 8.2.0 and 8.2.1](https://github.com/advisories/GHSA-h4px-73qx-fmc4).
Keep the header checksum adapter and test it after a fresh frozen install.

The Cloud Run and database test packages have their own npm locks. Each
uses the same scoped glob override and resolves
[@grpc/grpc-js 1.14.7](https://github.com/advisories/GHSA-f596-whhp-79r4)
within the existing connector and Google API client ranges. Recheck both
with clean npm installs when changing these versions.

## December 31 dependency refresh

The ASAR crawler and the two Google Cloud package locks use glob **15.0.20**
with minimatch **11.0.31**. Keep the existing ASAR adapter and its sorted
output when testing the new major version. The update covers the upstream
[child matching](https://github.com/advisories/GHSA-ph72-6qx5-m2gq) and
[ignore handling](https://github.com/advisories/GHSA-w4g8-mp59-hhc3) fixes.

The root lock selects [js-yaml **4.3.3**](https://github.com/advisories/GHSA-2xrw-5p2q-h55j).
The packaged Electron updater includes this library. Verify the installed
files against the registry archive and update the reviewed runtime digest
together with the lock.

The separate Worker development lock uses ws **8.23.4** for
[frame parsing](https://github.com/advisories/GHSA-25qv-j4h4-x525),
[decompression](https://github.com/advisories/GHSA-8862-65x6-997w),
[buffer retention](https://github.com/advisories/GHSA-rx28-c24h-x234)
and [frame parser exceptions](https://github.com/advisories/GHSA-w7p6-25gg-jppr).

## Permanent validation boundary

`scripts/check-build-download-dependencies.mjs` checks the exact scoped pins,
the four reviewed patch paths and digests, all recursive root lock package
records and the isolated
installed package inventory. It refuses reintroduced legacy packages, another
root lock or a root OSV suppression file. Its negative tests cover changed
pins, missing inventories, changed patch bytes and each removed package.

`test/electron-build-downloader.test.js` uses content-free loopback fixtures to
exercise actual downloads, the stable builder entrypoint, progress callbacks,
transient retries, fresh deadlines, cancellation, checksum rejection, corrupt
cache recovery, explicit disk-cache reuse, HTTP-response non-reuse, proxies and
TLS trust. It also verifies builder tar.gz extraction and streamed node-gyp
headers, including rejection of a partial digest. The dependency guard tests
exercise Squirrel's temporary-directory cleanup and the archive verifier tests
exercise ASAR creation and reading.

The OSV workflow runs these checks and retains the Windows signing-patch tests
and executable scanner-shell failure tests. It still scans all committed locks
recursively using the same checksum-pinned scanner, without suppression or
continue-on-error. The independent Worker lock remains separately owned.

Root dependency/source tests do not establish a clean future advisory scan,
native platform behavior or release trust for new binaries. A replacement
candidate requires an exact-source scan, the maintained source and release
gates, and fresh four-platform artifact qualification under the release
runbook. Production candidate preparation uses Node **26.2.0** and pnpm
**11.9.0**.
