---
title: Remote model and price updates in TiboTattle
date: 2026-12-20
type: review
status: assessed
---

# Remote model and price updates in TiboTattle

For the subsequent implementation and local acceptance evidence, see the
[implementation record](../plans/2026-12-20-remote-model-catalog.md).

**Recommendation on 2026-12-20 — recover selected code and tests on current source.**
The October project proved in a local test that the desktop companion could
learn a model and price it offline after a signed update. Its rules excluded
changing rates for a model already priced by the app. The latest [0.1.33 release](https://github.com/adamallcock/tibotattle/releases/tag/v0.1.33)
preserves the names needed for later recognition, but has no catalog downloader.
**One enabling desktop release is necessary.** The hosted service and website
also need changes before the same publication can update community results.

This is a point-in-time source review, public service check and local synthetic
rehearsal. It does not establish an installed-app result, private production
database state or release approval. The [event-time pricing decision](../decisions/2026-08-03-event-time-pricing-decision.md),
[catalog vocabulary decision](../decisions/2026-10-02-catalog-vocabulary-plain-text.md)
and [publication continuity decision](../decisions/2026-09-16-published-analytics-continuity.md)
remain the applicable rules. The recovery sequence below is a proposal.

## What the project was trying to solve

The October 2 design started with a time gap. A provider launches a model,
people use it, and TiboTattle learns its name and rates later. Saving only
`unknown` loses the evidence needed to recover that usage. Pricing everything
at the latest rate would corrupt historical comparisons.

The intended workflow was to retain eligible names, keep unfamiliar usage
unpriced, review vendor evidence once, then publish a signed data file. Clients
would check anonymously every few hours and continue working offline. The
service would independently approve the **same data** for a specific analytics
engine. Public charts would show only reviewed names. A correction would
preserve the prior published result, disclose the revision and leave unaffected
amounts intact, including historical Pro estimates.

The scope narrowed during implementation. This explains why finishing the old
checklist alone would still miss part of the goal.

| Change | October 2 design | October implementation boundary |
|---|---|---|
| New model using existing rules | OpenAI or Anthropic via data | Local recognition covered Codex. The server's integrated build refused any changed model or price set. |
| First price for an unpriced model | Reviewed data | The local transition passed a two-step replay. No complete hosted demonstration. |
| Dated rate for an already priced model | Reviewed data | Explicitly excluded on desktop. The later server prototype also rejected new cards naming an already priced model or alias. |
| New calculation, provider, parser, tier semantics, plan or wire field | Code or contract change | Still requires implementation and qualification. API-equivalent dollars do not establish subscription usage or entitlements. |

The original local evidence is in `new-model-resilience-2026-10-02.md`,
`owner-decisions-2026-10-02-answers.md` (rounds 3, 5, 7, 11 and 12) and
`catalog-manifest-design-2026-10-02.md`. Read the October 11 implementation
`PLAN.md` with its three addenda. Defaults D-15 and D-19 deferred the
dashboard and reserved compiled price changes for app releases. These were
planning defaults. Revisit both explicitly. See `specs/C-KC2-KC4.md`
§§0 and 3, `specs/S-DELTA.md` §§3.2 and 5, and the recorded B-5 and B-6
decisions in `catalog-build-wave.js`. These materials and some receipts are
outside tracked Git history.

## Where the work stopped

`tibotattle-catalog-wp` holds worktrees for individual packages. There are
56 local branches under `claude/catalog*` and `claude/model-catalog*`.
The useful integration checkout is its sibling `tibotattle-catalog-unified-20261013`.
I found no matching catalog or pricing branch on the remote and no delivery
of the planned two-PR stack.

| Local revision | What to recover | What remains open |
|---|---|---|
| `claude/catalog-unified-20261013` · `99fb20659` · October 19 | Client `0ccef4a4d` and server `9bc316d0c` integrated. Canonical generator, verification, publication checks, local cache adoption, database operations, shadow comparison and stage-one rehearsal. | Only a catalog equivalent to the compiled data can be activated on the server. |
| `claude/catalog-aud-sb-fix-20261011` · `5eb6364bb` | Journal test fix and separation of client verification code from the server computation fingerprint. | Registration and pin changes were left as separate patches. |
| `claude/catalog-kb-20261019` · `e59794a1e` | Data identities and preserving a published result when only its version stamp changes. | Forked separately. It lacks the final integrated rehearsal. |
| `claude/catalog-s22a-20261011` · `9898365ba` | Restricted new-model admission and negative tests. | Operator controls still refuse the change. The build lacks a registered computation fingerprint. |
| `claude/catalog-s23-20261011` · `e59794a1e` plus local edits | Origin and admin preview validation. | **17 modified and two untracked files.** Preserve these separately before any cleanup. A branch pointer alone will lose them. |

The October 29 handoff, `PLAN-ADDENDUM-3.md`, called for integrating
`c4b5d5e24`, generating a real third manifest including Terra, moving the
synthetic example to version 4, then auditing two stacked changes. I found no
real manifest 3 or completed second rehearsal. Outstanding work included
provider attribution, finding and replaying affected days, reviewing the
actual differences before activation, enabling operations, rollback proof
and measuring refresh cost. The evidence establishes where work stopped,
without explaining why.

**A wholesale merge is risky.** From common ancestor `7f521836f` (0.1.28 era),
main `cec142203` has 96 exclusive commits and the integrated branch 150.
The latter changes 316 files including large fixtures. Isolated Git merge
simulations found 60 conflicting paths against main, 85 against the serving
API source and 58 against the edge branch. More importantly, the old local
index/parser pair is 13/v21 against 14/v24, the API has taken migration
numbers 0079 and 0080, and the proposed engine IDs 23 and 24 are occupied.
The inspected registries end at 35 on main and 34 on the API branch.
Allocate identifiers against the actual landing targets.

## What works today

The [0.1.33 publication receipt](../receipts/2026-12-20-v0-1-33-release-publication.md)
identifies `cf09da614`. Its application, package and domain source matches
main `cec142203`. The live service has moved since that receipt. Public
checks were repeated at 23:18 UTC on December 20.

| Surface | Verified on December 20 | Consequence |
|---|---|---|
| Desktop | [PR 338](https://github.com/adamallcock/tibotattle/pull/338) carried forward model-name preservation. The [release notes](../../release-notes/0.1.33.md) specify the sharing cutoff and one-way migration. There are 58 reviewed models and 226 price cards in registry v0.12. | Reuse the current guarded name evidence. [Accounting](../../src/local-unified-accounting-source.js) still reads the compiled model ID. The [dashboard](../../apps/web/public/data-client.js) filters through a fixed model set. An old literal `unknown` with no surviving name or source log cannot be recovered. |
| Hosted API | [Health](https://tibotattle.com/api/health) reported `2272e70e7` after [PR 343](https://github.com/adamallcock/tibotattle/pull/343). The [store and verifier](https://github.com/adamallcock/tibotattle/blob/2272e70e7aaef0b4d07e0a6515ad928a45e2ace7/docs/runbooks/gcp-catalog-manifest-signing.md) exist. [Analytics](https://github.com/adamallcock/tibotattle/blob/2272e70e7aaef0b4d07e0a6515ad928a45e2ace7/apps/worker/src/analytics-v2/kernel.ts#L271-L280) stamps its compiled baseline as manifest 1. | That stamp denotes the engine's built-in data. The inspected API and desktop have identical v0.12 cards and model rows. The API source verifier accepts the first production envelope and rejects the second at schema validation. |
| Public website | Both [latest](https://tibotattle.com/catalog/v1/latest.json) and [version 2](https://tibotattle.com/catalog/v1/manifest-2.json) returned HTTP 404. The [site manifest](https://tibotattle.com/release-site-manifest.json) had no catalog feed. The live [model asset](https://tibotattle.com/model-catalog.generated.js) and [community reader](https://tibotattle.com/community-data.js) matched edge `3358cc6fb`. | The [release pin](https://github.com/adamallcock/tibotattle/blob/3358cc6fbb6ece844fbf10c42ef091f6f0f68602/config/public-model-catalog-release.json) is 0.1.32, whose model data also matches 0.1.33. The allowance reader accepts reviewed server metadata. [Performance](https://github.com/adamallcock/tibotattle/blob/2272e70e7aaef0b4d07e0a6515ad928a45e2ace7/apps/worker/src/analytics-v2/compute-performance.ts#L449-L456) still has its own compiled index. |

On 0.1.33 the [local index](../../src/local-unified-index-build.js) can retain
eligible names even if sharing is off. When enabled, [optional sharing](../../src/contribution/telemetry-v1-chunks.js)
starts passing those names on the first UTC day after both the upgrade day
and the latest day already indexed. Earlier days keep their historical
projection. Giving the app a new catalog should never by itself change those
uploads or infer a provider from a similar-looking name.

The integrated branch had explicit stops. Its Electron launcher does
not set `USAGE_MONITOR_CATALOG_FEED`, bundled envelopes are empty,
`LOCAL_CATALOG_EXTENSIONS_ENABLED` is false and the dashboard does not use
`/api/local/catalog`. Server `registryDelta` and `catalogDelta` are false,
the bundled map and allowed remote sources are empty, and the publication
check reports both payloads pending. Its release-site builder and deployment
checks did implement static feed publication and protection against moving
backwards. Those changes are missing from the live website's source line.

**Signing got further than the checked-in files suggest.** I verified all
four separate October envelopes for production and staging against their
pinned public keys. Each failed verification on the opposite channel. The
payloads matched both source copies and the predecessor chain. Versions 1
and 2 carry registries v0.8 and v0.9. Version 2 fails coverage against
0.1.33. Preserve these as history. Publishing them as current would fail.

## Testing the design against real releases

I used 0.1.28 to reproduce version 2 and ran the integrated projector against
each later tagged registry as an independent successor. I held the display
policy fixed and hid new rows to isolate data compatibility. These were
unsigned, in-memory data tests.
The separate signature checks above used the actual archived envelopes.

| Tagged source | Models / cards / plans | Result in the October implementation |
|---|---:|---|
| 0.1.28 · v0.9 | 52 / 188 / 18 | Reproduced all 465,328 bytes of payload 2. |
| 0.1.29 · v0.10 | 53 / 196 / 20 | Terra passed with local extensions explicitly enabled. Default settings refused it. |
| 0.1.30 and 0.1.31 · v0.11 | 56 / 220 / 20 | Date-only validation failed on the first precise Ultrafast end time. |
| 0.1.32 · v0.12 | 58 / 226 / 20 | Same failure. The engine also needs the new 12-hour cache-write component. |
| 0.1.33 · v0.12 | 58 / 226 / 23 | Same failure, plus incompatible plan assertions between desktop and API. |

All 188 original cards survived unchanged. Six new models and 38 additions
to the card list were enough to expose four independent problems.

1. **An existing model gained a tier.** Adding just the two GPT-6.1 Sol
   Ultrafast cards from 0.1.30 to 0.1.29 passed schema and predecessor
   checks. Local adoption returned `compiled_cards_changed` and the later
   server rules returned `card-token`. Substituting the API's precise date
   validation in a disposable copy let the full 0.1.33 payload validate,
   but hit the same local refusal.
2. **The old engine can confidently calculate the wrong amount.** I passed
   today's cards directly to both engines to isolate calculation. For 100,000
   uncached GPT-6.2 Astra Ultrafast input tokens, both returned $2.40 at
   `2027-03-01T07:59:59.999Z`. At `08:00:00.000Z` the old engine still
   reported $2.40 as fully priced. The [released calculation](../../packages/accounting/src/cost-ledger.js)
   returned $4.80. The normal prototype refuses the data earlier. This test
   shows why relaxing its validator alone would be unsafe.
3. **Passing an array to today's engine also misses a safeguard.** With
   all observed quantities zero, the shipped registry correctly marked
   unpriced Healthcare, unsupported Flex and pre-launch Astra as unpriced.
   An identical cloned array returned fully priced for all three. The check
   depends on object identity. Carry verified registry status explicitly
   through the pricer and test zero-quantity coverage.
4. **Plan validation can block unrelated prices.** The API rejects the
   desktop's additional `hc_consumption`, `law` and `finserv` entries.
   The old desktop coverage check against today's data rejects the API's
   shorter list. Keep plan and wire compatibility separate from price data.

**Terra worked.** The October extension path
matched both 0.1.29 and 0.1.33 on total USD and coverage in 60 of 60 cases.
Of those, 32 changed from the unextended baseline. The cases crossed five
tiers, 272,000 versus 272,001 input tokens, one millisecond before, at and
after launch, and known versus missing cache-write evidence. A second test
introduced Terra as known but unpriced, then supplied its first price.
The same retained event became fully priced and matched 0.1.33.

**A future rate change can reuse the existing data structure.** I split one
open-ended Standard card at UTC midnight into two synthetic replacement
cards, preserving the original in the history with a supersession record.
The unmodified October schema and chain checks passed. The 0.1.33 pricer
selected the correct rate one millisecond before and exactly at the split.
Both activation policies refused the replacement. This isolates a policy
gap even for dates the older engine understands.

### Other verification

I used isolated copies, synthetic inputs, Node 26.2.0, Node 22.16.0 for
the rehearsal jobs and a disposable PostgreSQL 17.11 cluster.

- The integrated generator and publication checks passed for the old baseline.
  All 234 selected client tests passed across runs, including a Git trace
  test rerun outside the sandbox. Seven local route tests passed. In
  `test/catalog-e2e.test.js` the synthetic client adopted a model after
  refresh, survived offline restart, rejected invalid updates and preserved
  contribution bytes with extensions injected.
- The integrated server passed 64 focused checks, 90 PostgreSQL tests and
  12 tests in `apps/worker/scripts/catalog-e2e.check.mjs` including 31
  rehearsal gates. **Refusing a real data change was a passing condition.**
  These results do not prove stage two.
- The later admission branch passed 38 of 39 focused tests. Its operator
  capability still disagreed with the binder. Both that branch and the audit
  fix failed the build check with `CLOUD_RUN_BUILD_KERNEL_UNREGISTERED`.
  All 45 focused tests passed on an isolated copy of the unfinished preview.
- Current source passed 337 focused pricing, index, recovery and contribution
  tests. The edge allowance suite passed 55. No private usage, production
  writes, new signing, release qualification or deployment were involved.

## Recommended delivery order

1. **Start with a data-only comparison on current source.** Preserve the
   worktrees, untracked preview, local receipts and signed history. Port
   `config/catalog/catalog.source.json`, the identity ledger, fixtures and
   `scripts/generate-catalog.mjs` from `99fb20659`. Require exact
   reproduction of the current registry, model list, exports and public
   metadata before changing a reader. Retain today's pricing engine, index,
   contribution cutoff, privacy checks and correction rules.
2. **Define the allowed updates before shipping a reader.** Support a reviewed
   Codex model, a known model with no published rate, its first price, and a
   later rate for an existing model using supported components. Use immutable
   card IDs with explicit supersession. Split an open interval at the agreed
   UTC instant, preserve the earlier rate, reject ambiguous overlaps and leave
   gaps unpriced. Keep source evidence, effective time, publication time and
   activation time distinct. Qualify Claude separately. Keep new calculation
   rules, credit multipliers and entitlement changes in code.
3. **Prove a current signed baseline.** Check the real publication history
   and service pins first. If version 2 is still the last signed predecessor,
   prepare a genuine version 3. Version the schema independently and test
   compatibility with both readers. Reuse canonical JSON, separate production
   and staging keys, signature verification and the digest chain. Adapt
   `scripts/catalog-publication.mjs` and its release-site checks. Publish
   immutable files and an atomically updated latest file under a protected
   path that survives ordinary site releases. Serve data only. Verify that
   a later website deployment cannot remove or regress the feed.
4. **Ship the desktop capability independently.** Bundle an offline baseline.
   Port `apps/local/catalog-feed.js` and `src/local-catalog-context.js` for
   anonymous six-hour polling with jitter, bounded reads, re-verification,
   quarantine and recovery. Resolve stored names at read time, pin
   one catalog per refresh and switch the catalog and corresponding accounting
   cache together. Update dashboard filters, labels, totals and supported
   exports together. Show freshness and missing coverage. Leave frozen exports
   and optional contribution bytes unchanged by adoption. Make polling
   independent of usage sharing and document the network behavior. Qualify
   the packaged app and rendered UI with the current release gates. This is
   the first useful delivery if community updates take longer.
5. **Activate hosted updates separately.** Port to the actual serving source.
   [PR 336](https://github.com/adamallcock/tibotattle/pull/336) already
   reconciles duplicates, then [maps reviewed names or masks them](https://github.com/adamallcock/tibotattle/blob/2272e70e7aaef0b4d07e0a6515ad928a45e2ace7/apps/worker/src/analytics-v2/occurrence-source.ts#L1492-L1511).
   Bind the reviewed list there. Preserve existing case handling for compiled
   names and test exact matching for new entries. Find affected days from
   retained source evidence, including formerly unknown events. A scan of
   previously priced cards alone misses them. Pin the same digest for
   recognition, calculation and display, compare proposed results privately,
   then recheck the pin and input state at commit. Retain the previous public
   result until its replacement is complete. Require review and disclosure
   for historical changes. Verify allowance and performance separately.

For routine operation, use the existing [unseen-name probe](https://github.com/adamallcock/tibotattle/blob/2272e70e7aaef0b4d07e0a6515ad928a45e2ace7/apps/worker/cloud-run/unseen-token-probe.mjs)
as a review signal, comparing against the active catalog. Its live schedule
was not verified. A user-supplied model name is never sufficient authority
to publish a name or price. A reviewer verifies the vendor evidence and the
before/after report. The owner signs the approved bytes. Stage the immutable
file, compare hosted results, then advance the service pin and public latest
file in a controlled sequence. Record the digest on each surface and tolerate
offline clients being behind. Correct an error with a new signed successor
that restores the intended rates while preserving the audit trail.

**Acceptance test for the first release.** Hold the desktop binary and
server code fixed. Publish a previously unknown model, add its first price,
then change an already priced model at a precise boundary. Verify recognition,
historical totals, charts and exports for each step. Confirm identical usage
quantities, unchanged unaffected amounts, no disclosure of unreviewed names
and no upload changes. Repeat offline, across restart and interrupted refresh,
with invalid signatures, stale and out-of-order versions, key rotation and
a forward correction. Test a client more than 32 versions behind. The old
poller stops there and needs resumable verification or a signed checkpoint.
The illustrative current payload already uses 564,462 of 778,240 bytes.
Measure growth and test bounded catch-up before committing to this format.
