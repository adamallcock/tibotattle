---
title: Catalog publication and recovery
date: 2026-12-20
type: runbook
status: current
---

# Catalog publication and recovery

This runbook covers offline preparation and verification of the reviewed
model and API-price catalog, followed by owner-controlled signing and release-site
publication. Versions 1 and 2 are historical payloads. Version 3 is the first
production-signed catalog. The checked-in envelope verifies its contents.
Use the live checks below to confirm what the website serves.
The production and staging signing trust sets are separate. This workflow
accepts only production signatures.

## Review the source

Edit `config/catalog/catalog.source.json`. Preserve every historical card and
retraction. To correct a price, append a replacement card with its reviewed
evidence and effective interval, then append a retraction naming the old card,
the new publication version, the reason and replacement IDs. A forward split uses `superseded` and preserves
the earlier rate in the first replacement. A historical correction uses
`price_correction`. Neither withdrawals nor in-place edits are accepted.
A day covers that entire UTC day and timestamps are inclusive UTC milliseconds.
To change at 12:00:00.500Z, end the preceding card at 12:00:00.499Z. Any
explicit gap between cards stays unpriced. Keep provider evidence, currency, units, context,
effective dates and historical validity explicit. Review model identities,
labels, pricing associations and public display pins separately. Remote changes
are limited to the reviewed primary Codex models and compatible global OpenAI
pricing. Claude, Spark, allowance, provider, plan and speed-rule changes require
a separately reviewed app release. The runtime checks reject incompatible
changes, including unsupported price units and inconsistent premium ratios.

Advance the registry identity when its content or metadata changes, and the
model catalog identity when its source models change. Registry observations
must advance. Obtain the calculated hashes and update the source registry SHA
before checking.

```sh
node scripts/generate-catalog.mjs --digests
node scripts/generate-catalog.mjs --record-identities
node scripts/generate-catalog.mjs --check
node scripts/catalog-publication.mjs check
```

The digest command calculates hashes without authorizing new content. The
generator check verifies the bundled baseline and the reviewed source
identities. Update the bundled snapshot only as part of a separately reviewed
app release. The publication check also verifies the full historical chain,
source projection, price-card additivity, identity reuse, display validity,
runtime compatibility and premium-speed price consistency. A check may report
unpublished changes while the last signed version remains valid.

The read-only release trust workflow runs `npm run catalog:check` against
the submitted source and ledger, then runs the source and publication
tests. The historical test cases start from the pinned version 3 snapshot
so they still exercise the original transition after later publications.
The serving website also checks each catalog change against its Git base.

## Prepare and review

Run `check` first. Preserve the accepted version 3 envelope and every later
signed record. Ensure the preceding version has an accepted production
envelope, then prepare exactly the next version. This example uses version 4.

```sh
node scripts/catalog-publication.mjs prepare --version 4
node scripts/catalog-publication.mjs review --version 4
node scripts/catalog-publication.mjs check
```

Optional `--projected-from-commit <40-hex>` records provenance only when the
commit is reachable from the local `origin/main` ref and its source file
matches the working source exactly. Refresh that ref through the normal
authorized Git workflow before relying on it. Optional `--activate-at
YYYY-MM-DDTHH:MM:SSZ` schedules activation no earlier than publication or
the previous activation and at most 30 days after publication. Preparation
records the current UTC publication instant. The observation may be at most
24 hours ahead of the operator clock. A pending payload is reproduced byte for
byte during checks.

Review the full `review` output, including each affected active price card's
model, tier, interval, components and amounts, retractions, model changes and
display changes. Its `reviewDigest` binds the review to the exact predecessor
and candidate payload digests. Record the approved digest in the release
review. Metadata-only version bumps cannot produce a new release.

For an unsigned projection outside the checkout, use an existing,
owner-controlled directory with a canonical absolute path.

```sh
node scripts/catalog-publication.mjs preview --out /absolute/owner-directory/catalog-preview.json
```

Preview writes a new file without overwriting an existing one. With a pending
payload it copies the exact prepared bytes. Without one it produces a
time-specific preview of the next candidate. Prepare and review the actual
payload before requesting a signature.

### Check the size before signing

`check` reports the newest prepared payload's `payloadLimitBytes` and
`remainingPayloadBytes`. `preview` reports the same figures for the exact
UTF-8 file it writes. Version 3 uses 564,390 of 778,240 bytes, leaving
213,850 bytes. This is a full snapshot including prior cards. The room
for another change depends on its sources, cards and retractions.
The signed envelope also has a separate 1,048,576-byte limit.

If the next reviewed change approaches either limit, plan a compatible
reader and format upgrade before exhausting the space. Preserve immutable
predecessors and pricing history. A higher version number cannot raise a
limit in an installed reader.

## Sign and accept

The authorized owner signs the exact prepared bytes using the existing
owner-run signer. The signer refuses CI and hosted-runner environments, checks
the reviewed digest against the pending payload, and verifies the key against
the selected channel and slot before writing an envelope. The secret helper
supplies the key for this one process from the owner’s approved secret store.
Use an existing owner-controlled directory outside the checkout for output.
Never put a private key in an argument, file, log or repository.

For the version 4 example, first obtain approval for the review digest. The staging and
production channels use separate keys. To exercise staging signing, the owner
can run

```sh
node scripts/catalog-publication.mjs review --version 4
secret run tibotattle-catalog-staging-2026a --env TIBOTATTLE_CATALOG_SIGNING_KEY -- \
  node apps/worker/scripts/catalog-manifest.mjs sign \
  --payload config/catalog/published/manifest-0004.payload.json \
  --channel staging --out /absolute/owner-directory/staging-4.envelope.json \
  --review-digest <approved-review-digest>
node apps/worker/scripts/catalog-manifest.mjs verify \
  --envelope /absolute/owner-directory/staging-4.envelope.json --channel staging
```

A staging envelope stays outside the production publication directory. For
production, the owner separately signs using the production key and accepts
the resulting envelope

```sh
secret run tibotattle-catalog-prod-2026a --env TIBOTATTLE_CATALOG_SIGNING_KEY -- \
  node apps/worker/scripts/catalog-manifest.mjs sign \
  --payload config/catalog/published/manifest-0004.payload.json \
  --channel production --out /absolute/owner-directory/manifest-4.envelope.json \
  --review-digest <approved-review-digest>
node scripts/catalog-publication.mjs accept --version 4 \
  --envelope /absolute/owner-directory/manifest-4.envelope.json \
  --review-digest <approved-review-digest>
node scripts/catalog-publication.mjs check
```

Use the corresponding version, key slot and digest for subsequent releases. The
acceptance command verifies the production pin, signature, exact payload
bytes, review digest, chain and clock bounds. It writes a new envelope
without overwriting existing files. The historical 1/2 payloads remain
unsigned and are never served. Do not edit a signed payload or envelope.
Review and merge the source, identity ledger, prepared payload and accepted
production envelope together through the normal repository process. The
signed web-only release candidate must include these files and the verified
feed. Use the release lane’s existing provenance and deployment gates.

For a first installation on the serving edge, follow the two deployments in
the [signed catalog procedure](2026-08-17-web-only-release.md#signed-catalog-changes).
Install the code while retaining the verified live website. Then add the
accepted version 3 envelope in a web-only child of the installed Worker.
The previous site's source and manifest still identify the bytes being
replaced. Check these pins independently of the Worker and origin revisions.

For later updates base the website candidate on the live Worker revision.
For staging carry only changed reviewed
`catalog.source.json`, `identities.json` and the new payload and envelope
under `config/catalog/`. For promotion carry only the new promotion receipt.
Keep prior immutable files, bundled modules, browser mirrors and the approved
installer projection unchanged. Verify that the edge release manifest and the
API's [hosted review](2026-12-21-hosted-catalog-activation.md) use the same
version and digest as the authoring checkout.

Version 3 is the bootstrap and becomes latest when its production envelope
is accepted. For every later version, acceptance stages the signed immutable
`manifest-N.json` while `latest.json` remains at the previously promoted
version. Deploy that signed web-only candidate through the authorized release
lane, then run `verify-live` and review the hosted immutable version. The
versioned file is publicly readable during this stage.

After hosted review, promote the highest signed version with the exact
approved review digest. This writes a canonical, immutable promotion receipt
without accessing a signing key. For example

```sh
node scripts/catalog-publication.mjs review --version 4
node scripts/catalog-publication.mjs promote --version 4 \
  --review-digest <approved-review-digest>
node scripts/catalog-publication.mjs check
```

Review and merge the promotion receipt, then deploy a second signed web-only
candidate through the authorized release lane. Run `verify-live` again to
confirm `latest.json` now selects the promoted version. Deployment guards
require the promoted version to have been present among the previously live
immutable files. A correction may stage further signed versions before
promotion. Only the highest signed version can be promoted, and its receipt
binds the previous promoted version, signed envelope and review digest.

## Release site and live verification

The release-site builder includes only verified signed envelopes at
`catalog/v1/manifest-3.json` and subsequent versioned paths, plus
`catalog/v1/latest.json` for the promoted version. An unsigned pending version
is never served. Promotion receipts are verified as source evidence and are
never served as feed files.
Build and deploy through the separately authorized release-site workflow.
Deployments must retain the previously served immutable versioned files and
must not regress the latest version. The client validates signatures and
chain links before activating a catalog. The local bundled catalog remains
available offline.

After an authorized deployment, verify the public origin with

```sh
node scripts/catalog-publication.mjs verify-live
```

This read-only command checks exact envelope bytes, signatures, the release-site
manifest's feed block and conditional revalidation of `latest.json`. It
contacts the fixed reviewed public origin without credentials and refuses
redirects. A successful local check alone establishes no live deployment.

## Recovery

If source changes after preparation, the pending payload check fails.
Preserve signed history. For an unsigned, unaccepted candidate, inspect the
exact file and Git diff, then remove only that reviewed pending file through
the normal source-control workflow and prepare again. Never replace a signed
version or reuse a version for different bytes. A bad published price requires
a new version with additive correction or retraction. A lost signing key
requires the separately reviewed production key rotation procedure. If live
verification fails, compare the signed checkout, deployed site manifest and
versioned objects before any separately authorized recovery deployment.
