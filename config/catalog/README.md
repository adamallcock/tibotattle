# Catalog authoring

`catalog.source.json` is the reviewed, non-executable input for the next
publication. The published payloads are immutable chain records. The application
bundle is pinned to manifest 0003 and remains usable offline as the feed advances.
The generator reconstructs that bundle from the pinned payload and the preserved
legacy `reviewedEvidence` fields. The two runtime templates under
`scripts/lib/` contain the code surrounding the generated data.

## Review a change

1. Review the provider's primary pricing and model documentation. Record the
   evidence URLs, observation instant, evidence version and SHA-256 of the
   normalized reviewed evidence. Preserve the distinction between official
   prices, assumed aliases and unpriced models.
2. Append reviewed primary Codex model rows for new identities. An existing
   unpriced primary Codex model may transition to `published` with its own
   `priceModelId`. Keep existing provider and allowance identities unchanged.
   New aliases, Claude models and Spark models require a runtime change.
3. Append OpenAI global price cards with unique IDs and exact decimal amounts.
   New cards need `effective.from`, no aliases, and token components supported
   by the runtime. Include uncached input and output, and use the supported
   per-million-token units. A banded price needs matching short and long
   boundaries. Preserve every previous card verbatim. For a correction, append
   a `price_correction` retraction naming the old card, its replacement and
   the next manifest version. A `superseded` retraction needs at least two
   replacement cards that cover the old effective window. Replacement cards
   retain the original context, component shapes, tool prices and aliases.
   Retain all earlier retractions. Withdrawals are unsupported. Registry
   sources must describe exactly the evidence used by active cards.
4. Review `display.publicPins` in desired public order. Add every remaining
   primary Codex model to `display.publicHidden`. Only published primary Codex
   models can be pinned. Keep the provider, speed and plan contracts within the
   supported vocabulary. The runtime checks the full candidate against its
   compiled baseline before publication.
5. Advance `registry.version` and `registry.observedAt` when registry
   contents or evidence change. Advance `modelCatalogVersion` when model
   rows change. Compute the active-card digest with
   `pnpm catalog:digests` and set `registry.sha256` to its `registry` value.
   Record the identities with `pnpm catalog:record-identities`. This appends
   data to the identity ledger and is safe to repeat for identical contents.
   A previously recorded version cannot be reused with different contents.
6. Run `pnpm catalog:check` and
   `node --test test/catalog-source.test.js`. Review the source and identity
   ledger diff. The publication tool checks the candidate against the previous
   manifest and enforces the full manifest and runtime contracts. No generated
   application files need to change for a feed update.

The `reviewedEvidence` block preserves legacy compiled exports. Leave it
unchanged for feed updates. The generated application files stay pinned during
ordinary publication changes. Use `pnpm catalog:generate` to reproduce the
bundled files. Updating the bundled baseline is a separate application change
that requires an explicit reviewed change to the generator's pinned manifest
and its tests.

## Publication

Use the commands and signing procedure in the
[catalog publication runbook](../../docs/runbooks/2026-12-20-catalog-publication.md).
Prepare and review the exact candidate before signing. The publication tool
verifies the signed envelope against the pinned production keys before
acceptance. Publication and deployment require the corresponding owner
authorization. A pending unsigned payload is not served to clients.
