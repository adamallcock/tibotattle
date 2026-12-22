---
title: GCP catalog manifest signing, key custody and rotation
date: 2026-10-02
type: runbook
status: draft
---

# GCP catalog manifest signing, key custody and rotation

> **Owner-run custody notes.** The current signing and review commands are
> in [catalog publication](2026-12-20-catalog-publication.md). Follow
> [hosted activation](2026-12-21-hosted-catalog-activation.md) for staging,
> shadow review, pinning and recovery. This document records the original
> custody arrangement and does not assert current Keychain or deployed state.

## What is pinned

The public halves are pinned in code, never in configuration or the
database, in `packages/telemetry-contract/src/catalog-manifest-keys.js`.
The Worker re-exports the same pins in `apps/worker/src/catalog-manifest-keys.ts`. Each pin carries the
key id, the standard base64 of the raw 32-byte Ed25519 public key, and the
SHA-256 fingerprint of those 32 bytes. `scripts/catalog-manifest.check.mjs`
proves every fingerprint and that no key or key id is shared between
channels.

| Channel | Slot | Key id | SHA-256 fingerprint (prefix) |
|---|---|---|---|
| production | current | `catalog-prod-2026a` | `a50e9d93…` |
| production | next | `catalog-prod-2026b` | `c6c5a025…` |
| staging | current | `catalog-staging-2026a` | `c2481329…` |
| staging | next | `catalog-staging-2026b` | `14d24304…` |

The default selection is compiled version 1. An operator can stage the
pinned version 3 anchor and later signed successors. The store checks
continuity and the selected catalog is reverified before use. The import
checks in `apps/worker/scripts/catalog-manifest.check.mjs` restrict store
access to the reviewed operator, analytics and serving paths.

The cutover manifest retains its original canonical payload bytes. For
successor data, a date-only price-card bound covers the entire UTC day and a
bound with milliseconds denotes one inclusive UTC instant. Preserve the exact
strings from the compiled registry in both the card and its provenance. The
GPT-6.2 Ultrafast launch card ends at `2027-03-01T07:59:59.999Z` and the
list-price card starts at `2027-03-01T08:00:00.000Z`.

The GPT-6.3 Astra compiled registry is `app-official-api-prices-v0.12` with
SHA-256 `831a2bceaec118f1d29a4e2c81d9c5b807598075860a50b3efe80541b36b5b3f`.
Its Global cards begin on December 11, 2026 UTC and cover Standard, Fast
(Priority) and Batch. The lower context band includes 272,000 input tokens.
The higher band begins at 272,001. GPT-6.3 Astra Healthcare has a distinct
reviewed identity and no price card. The prior GPT-6.2 launch-window boundaries
and the version-1 canonical bytes are preserved.

## Custody

The original owner procedure kept the private keys in the macOS login
Keychain under `codex-secret-tibotattle-<keyId>`. Confirm the current and
next slots locally with the owner. The `secret` helper supplies one key to
one signing process through `TIBOTATTLE_CATALOG_SIGNING_KEY`. Keep keys
out of CI, hosted services, source, command arguments, logs and receipts.

The signer refuses hosted runners. For version 3 and later it requires the
canonical prepared payload from the checkout, its exact approved review
digest and a new output path outside the repository. It checks that the
key matches the channel and slot and verifies the result before writing.
Never put a staging envelope in the production publication directory.

## Rotate

Use the already pinned next slot to sign a successor with `--slot next`.
Verify both the held and new envelopes on supported clients, the publisher,
site builder, database operator and server readers. Retain the old public
pin while any required history, held state or active version depends on it.
A replacement slot requires a reviewed trust update on every consumer.
Rehearse catch-up from the oldest supported version before changing pins.
Simple replacement of the old public key can make historical signatures
unverifiable and block new publications.

## Compromise or loss

If a private key is lost but remains confidential, use the other pinned slot
of that channel and retain the old public key for verification. If a key is
compromised, suspend publication and automated activation, preserve the
audit trail and review revocation, replacement trust and recovery of affected
history across all consumers. A corrective price release alone cannot revoke
a signing key. There is no automatic bypass for a revoked chain or store head.
