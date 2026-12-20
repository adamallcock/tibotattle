---
title: Unified Local Index Schema
date: 2026-08-27
type: reference
status: maintained
---

# Unified local index schema

The unified local index is TiboTattle's canonical replay-safe projection of
Codex usage, quota, tool, lineage, source, and generation provenance. It is a
content-free SQLite database: its schema deliberately has no column for prompt,
response, reasoning, command, repository, filename, or arbitrary free text.
The only rollout-declared string a usage fact can reference is its model name,
and only inside the bounded v1.x wire grammar (`model_token`, see
[model tokens and pass-through day](#model-tokens-and-pass-through-day)).
`source_cursor.carry_model` keeps a source's last declared model for resume.

The current Electron macOS installation stores the index at
`~/Library/Application Support/TiboTattle/companion-state/local-unified-index-v1.sqlite`.
The retained native macOS surface uses
`~/Library/Application Support/Usage Monitor/local-unified-index-v1.sqlite`.
Readers that discover installed state prefer the Electron location, then the
native location, before legacy CLI state; explicit configuration remains
authoritative. The `v1` filename is a stable machine identifier and is **not**
the current SQLite schema version.

## Version identifiers

Four identifiers answer different questions and must not be substituted for
one another:

| Identifier | Current value | Meaning |
| --- | --- | --- |
| Stable filename | `local-unified-index-v1.sqlite` | Machine path continuity across app releases. |
| Schema-family metadata | `local-unified-index-v2` | Logical family stored in `meta.schema_version`. |
| SQLite `PRAGMA user_version` | `14` | Table/index/migration and interpretation compatibility generation. |
| Parser version | `unified-rollout-typed-v24` | Meaning and provenance of facts extracted from rollout sources, including guarded model names, exact guardian auto-review classification, reviewed model identities through GPT-6.3 Astra and Astra Healthcare, Standard/Fast/Ultrafast tier observations, structural record classification, paginated history boundaries, and exact selected input/output totals. |
| Source identity version | `codex-immutable-rollout-v1` | Rules for physical rollout identity/generation. |

The application id is a separate SQLite format guard. A file with the wrong
application id, family, or non-migratable `user_version` fails with
`local_unified_index_schema_invalid`; the reader must not relabel it to force an
open.

## Physical version history

| `user_version` | Added meaning | Compatibility behavior |
| ---: | --- | --- |
| 1 | Initial typed usage/quota dimensions and facts. | Legacy family; readable as partial evidence by compatible readers. |
| 2 | Incremental source cursors and lineage snapshots. | Additive migration; still-present sources can be rescanned. |
| 3 | Provider-issued session identity beside irreversible local join keys. | Additive; needed because a local HMAC cannot reconstruct an authorized raw transport identity. |
| 4 | Content-free turn/compaction boundaries and relations. | Parser rescan distinguishes a real absence from old unobserved state. |
| 5 | Exact content-free source order for timestamp ties. | Still-present sources are rescanned. |
| 6 | Interned source dimension plus compact source id/offset/ordinal on usage facts. | Additive columns; older rows without order are withheld from adjacency analysis. |
| 7 | Staged generation-bound usage/quota provenance and source attestation. | Incomplete legacy provenance triggers staged rebuild before becoming authoritative. |
| 8 | Source-scoped, generation-bound tool facts and wider closed diagnostic vocabulary. | Still-present sources rescan so current-looking empty tool projections are impossible. |
| 9 | Stable thread identity separated from immutable rollout identity; rollout-scoped keys and paginated history-base boundaries. | Primary-key semantics changed, so ingest performs a cold staged rebuild rather than mixing v8/v9 facts. |
| 10 | One opened physical source snapshot per scan; source dev/inode/time identity and quarantine of malformed accounting or unfinished tails. | Changed damaged sources retry from byte zero; unchanged quarantined sources terminate cheaply. |
| 11 | Required source- and quota-keyed usage indexes. | Schema 10 migrates additively on a staged copy; the indexes bound late source quarantine and orphan quota cleanup. |
| 12 | Forward-only compatibility fence for local auto-review allowance interpretation. | No physical columns or tables change. The transactional migration preserves existing rows and sets format, minimum reader, and minimum writer versions to 12 so older applications refuse the database. |
| 13 | Reserved development format. | Refuse it without changing the database. |
| 14 | Guarded model names use the append-only `model_token` table and the nullable `usage_event.model_token_id` column, plus the pass-through day in `meta`. | Additive on a staged copy; existing rows keep a NULL token. Format, minimum reader, and minimum writer become 14, because an older app would re-project pass-through days as `unknown` and write rows without tokens. |

The format layer can migrate versions 1 through 12 forward to 14.
Normal ingestion cold-rebuilds versions through 9 because their fact or source
identity semantics differ; schemas 10 through 12 take the additive staged
migration.
A newer version is not safe for an older reader. Migrations are transactional
and forward-only; there is no supported in-place downgrade.

Account/plan attribution does not require a new physical schema or relabeling
an existing database. Current writable opens also ensure compatible read
indexes for exact source/offset/time quota lookup and same-session counter
predecessors. Read-only inspection never adds indexes or mutates the file.
These indexes change query cost, not retained fact meanings or parser identity.

Parser v11 is independent of the physical v11 index layout. It withholds an
invalid provider quota window at record level while retaining unrelated valid
usage, tool, and quota facts from that source. It also treats a selected
paginated replacement with no `history_base` as a segment-start lineage reset,
so descendants do not inherit snapshots from the replaced physical branch.

Parser v13 recognizes the current `timestamp, ordinal, type` compaction header
alongside both legacy header orders. It validates the bounded unsigned ordinal
without decoding replacement history. The version change reparses present
sources so earlier missed compaction boundaries can be recovered safely.

Parser v14 introduced isolation of paginated settings from logical-parent state.
Before the v15 model-only fallback below, an independent reset started with
unknown model, effort and tier; an anchored continuation uses
only its exact physical history boundary, including unknown values at that
boundary. A parent's later final settings cannot fill those gaps. Resume keeps
the segment's own cursor observations; inherited tier provenance may be
reconstructed only from its immutable physical base, never the live parent's
final state. Inline descendants stop tier and replay-snapshot traversal at a
paginated ancestor's exact selected history; discarded logical-grandparent
snapshots cannot suppress new work. Logical-parent authority comes from the
explicit resolved head, independently of physical scan order. Retired physical
sources remain accounting evidence but cannot overwrite that head's settings;
ambiguous heads do not supply inherited state. Legacy noncanonical singleton
sources remain unambiguous. This interpretation change reparses present sources without
changing physical schema 11 or relabeling rotated-source facts.

Parser v15 adds the owner-approved model-only assumption for paginated forks
without an exact history base. It looks up reviewed parent declarations at or
before each usage timestamp, capped at the child's creation time. Copied history
can therefore use the parent's original model switches; a later parent switch
cannot rewrite new child work. Explicit child `turn_context.model` or applied
UI `thread_settings.model` overrides the inherited default. Sparse declarations
keep the default; custom/unreviewed selections block a previously reviewed model.
An exact history base, including an unknown model, retains its prior semantics.
Tier, effort, cumulative counters and replay admission are unchanged.

Parser v15 introduced the per-event `-parent-model` and
`-parent-model-partial` suffixes to record the inherited assumption;
other records use the base and `-partial` stamps. Parsers v16 through v24 retain these
suffixes with their own version prefixes. They do not reclassify legacy inline
inheritance. These are local provenance variants, not new physical schemas or
telemetry fields. Cursor/generation stamps use the base parser version so warm refresh does not
mistake an assumed-model row for an obsolete parser. Model lookup retains at
most 128 timelines of 4,096 transitions and traverses at most 128 ancestors.
Missing/ambiguous parents, invalid metadata, clock regression and exceeded
bounds leave the model unavailable. The resolver caches only reviewed identities
and timestamps during one physically guarded discovery pass.

Parser v16 adds the owner's explicit 2026-09-09 assumption that an omitted or
null cache-write count is zero when the selected usage has valid, nonnegative
integer input and cache-read counts, with cache reads no greater than input.
Malformed or contradictory counters remain unknown. Raw cumulative counters and
replay decisions remain unchanged. The per-event `-cache-write-zero` suffix is
appended after any parent-model/partial provenance; report `assumedEvents` counts
these records independently of remaining incomplete records. No physical schema
or telemetry field changes. Present sources reparse; unavailable historical
sources keep their original facts and parser stamps.

Parser v17 preserves the exact selected `input_tokens` and `output_tokens`
values in the existing `usage_event.total_input_context` and
`usage_event.tokens_out_combined` columns. These totals remain independent of
the additive cache and reasoning splits: an unavailable split stays `NULL`,
while a total whose known components contradict it is withheld as `NULL`.
The parser never reconstructs a total from a partial vector, treats an absent
cache-write TTL as zero, or changes replay identity, event order, boundaries,
or cache-retention calculations. This is an interpretation change only; the
physical schema remains SQLite user version 11. Present sources are reparsed so
the new totals can be recovered. Rotated sources retain their prior totals and
parser provenance.

Parser v18 classifies bounded records by their outer `type` and, for
`event_msg`, the immediate `payload.type`. Nested accounting-like strings in
unrelated records cannot make those records accounting evidence. The default
line cap is 512 KiB; oversized accounting records still quarantine their source
rather than authorizing publication of partial accounting facts.
Malformed or ambiguous accounting evidence remains unavailable. Present sources
reparse under the new stamp, including previously quarantined parent sources
and their dependent children; absent sources keep their existing facts and
provenance. The physical schema, source identities, replay rules, timing fields,
and hosted contribution contracts are unchanged. Reprocessing is required before
new facts acquire v18 provenance; changing a stored parser label is not recovery.

Parser v19 recognizes the reviewed GPT-6.1 Sol identity and explicit Standard, Fast and Ultrafast `turn_context.service_tier` evidence. Sparse omission preserves the preceding setting; explicit null clears it. Present sources reparse through the existing staged generation boundary without changing physical schema 11 or source identity. Absent sources retain their prior facts and parser provenance.

Parser v20 recognizes local `threadSource = auto_review` only when a retained
`session_meta` payload has both exact own data markers:
`thread_source === 'guardian_review'` and
`source.subagent.other === 'guardian'`. Inherited properties, accessors, near
strings and model names cannot establish this category. The classifier remains
date-independent and preserves the existing surface, agent-scope and lineage
calculations. The separate local allowance policy applies to event times from
`2026-10-06T00:00:00.000Z`; earlier events retain their former treatment.
Classification never deletes token or API-price-equivalent facts.

The existing `surface_class.thread_source` TEXT column stores the new closed
value. Physical columns do not change, but schema/minimum reader/minimum writer
version 12 prevents older applications from misinterpreting the retained
classification. Migration preserves every table and fact; present sources then
reparse through the staged generation boundary. Absent sources retain their
original classification and parser stamps, including all qualified v19 variants.
The legacy archive parser advances to `parallel-jsonl-accounting-v7`. Archive
format/schema version 6 adds per-source `parser_version` provenance. The
reviewed format/schema-5, parser-v6 predecessor migrates on a staged copy:
present sources reparse under v7, while absent sources retain their existing
facts, classification, source ordinals and v6 parser stamp. It never fabricates
new guardian evidence for a source that has disappeared. Unreviewed older
archive formats retain their existing rebuild behavior.

Passive collector checkpoints refresh only the newly reviewed classification
from one bounded, cancellable header read per tracked source and preserve
offsets, cumulative counters and replay state. Occurrence keys continue to use
the pre-auto-review taxonomy from that same header so a classification refresh
cannot turn replayed usage into a new event. Missing metadata cannot fabricate
an exemption. Safe exports continue to omit `threadSource`; no hosted telemetry
vocabulary is widened.

The opt-in local contribution reader `readDayWithV12Evidence(day)` derives
successor boundary masks and same-session/millisecond ranks from these existing
index facts; it adds no physical columns. It uses the same exact v15 through v24 boundary
parser qualification as local cache analysis. A completed event-key boundary
join can prove absence; an unavailable join cannot. Source generation/cursor
ambiguity withholds order. This reader supplies evidence to dormant preparation
and does not activate uploads or change the current cache method.

Parser v24 keeps the declared model name in `model_token` when it passes
`guardCatalogToken`. It checks the grammar before looking up the lowercase
name in the reviewed catalog. A Unicode character such as the Kelvin sign
cannot turn into a permitted letter through case folding. The `model`
dimension continues to hold a reviewed identity or `unknown`. Local accounting
uses that dimension. Only a source that can be read again supplies a new token
on upgrade. A missing source keeps its existing facts and parser stamps.

Parser v12 additionally preserves omitted or null usage counters as SQL NULL,
including the cumulative cursor carried across refreshes. Explicit zero remains
observed zero. A derived component requires all its input counters and consistent
totals; an incomplete cache vector cannot manufacture a measured cache miss.
This is an interpretation change, not a physical schema migration. The parser
stamp forces still-present older sources to rescan; rotated rows retain their
recorded parser provenance and are not silently relabeled as complete evidence.

### Codex response usage and effective effort boundaries

The supported offline accounting source remains legacy `event_msg.token_count`.
Codex [#41912](https://github.com/openai/codex/pull/41912) still emits that stream
and also persists top-level `token_usage_record` containing overlapping response,
turn and thread totals. Its `compacted.latest_token_usage_record` is a checkpoint
copy, not fresh consumption. Unified, provider, passive and export-checkpoint
readers deliberately do not add these records. A response-record-only source has
no supported measured usage, not an observed zero-token request. Adopting those
records requires a separate response identity, replay and overlap reconciliation
contract; this release does not claim record-only accounting support.

Parser v21 added exact GPT-6.1 Terra declarations. Parser v22 added exact
GPT-6.2 Astra, Sol, and Astra for Law declarations. Parser v23 added exact GPT-6.3
Astra and Astra Healthcare declarations through the same reviewed catalog.
The v24 rescan preserves occurrence identities, token counters and source
identity as it migrates a staged copy to format 14. Missing or rotated sources retain their original model evidence and
parser provenance. Retained v21 through v23 typed-tool evidence still qualifies
under v24, and recorded coverage gaps remain visible. Speed, timing, and billing
each require their own evidence.

The index's `reasoning_effort` remains the observed turn/request setting. The
upstream [#42328](https://github.com/openai/codex/pull/42328) marker
`metadata.harness_authored_configuration` proves that a durable
`configuration_update` was authored by the harness; it is not a backend
acknowledgement that the update applied. Such controls, including custom/unknown
efforts, do not overwrite the observed setting or create an inferred effective
effort. No effective-effort carry is inferred across compaction, fork or resume.
Actual application/eligible-mode and installed-client evidence remains a
qualification gate, separate from catalogue recognition.

The foreground companion treats verified published v10 through v23 to v24
parser upgrades as cold work even when the format version is already 14. The
target and predecessor set are deliberately closed; current, unknown, malformed
and future parser evidence cannot obtain a longer deadline. That run receives
the same bounded four-hour deadline as an absent or supported older-schema
index; subsequent current-parser refreshes retain the normal five-minute
deadline.
Only the published generation selects this budget. Older parser rows retained
for rotated sources do not keep extending ordinary refreshes. This metadata-only
decision does not replace the worker's full compatibility, integrity, or
publication checks.

Index and accounting validity are separate. After indexing, the authoritative
accounting cache reader may determine that no current generation-bound cache is
reusable (for example after a reviewed accounting-semantics version change).
Only when the runner actually enters that full rebuild does its exact,
count-free accounting marker extend the same run to the four-hour total bound.
A cache hit, malformed progress, or repeated marker cannot extend the ordinary
deadline or re-arm it indefinitely.

## Current table groups

| Group | Tables | Purpose |
| --- | --- | --- |
| Format and parser | `meta`, `parser_version`, `ingest_run` | Family, parser semantics, and run receipts. |
| Publication generation | `index_generation`, `generation_source`, `generation_issue`, `generation_issue_group` | Complete/partial staged generation, exact source coverage, and fixed issue vocabulary. |
| Dimensions | `model`, `model_token`, `tier_semantics`, `surface_class`, `account_scope`, `source_dimension` | Interned closed or pseudonymous dimensions; `model_token` holds guarded declared model names, never out-of-grammar text. |
| Quota | `quota_observation`, `quota_occurrence` | Sanitized provider quota evidence and deduplicated occurrences. |
| Usage | `usage_event`, `usage_event_boundary` | Typed token/cost/outcome facts and content-free boundaries/order. |
| Tools | `tool_class_count`, `tool_class_fact` | Closed tool-category counts/facts; no command or tool payload. |
| Incremental ingest | `source_cursor`, `source_boundary_state`, `lineage_snapshot`, `session_identity` | Exact source snapshot/cursor, boundary carry-forward, lineage, and authorized identity continuity. |
| Diagnostics | `source_diagnostic` | Closed counters/codes about parse and source quality. |

## Identity and privacy invariants

- `session_local` is HMAC(device salt, provider session identity) and remains on
  the machine.
- Upload pseudonyms are derived at send time from the export/contribution secret
  and local identity; they are not stored back into the index.
- `scope_local` uses the same local-only construction for account scope.
- Raw session identity is stored only where the authorized telemetry contract
  needs it; it is a validated provider UUID, never a rollout-path fallback.
- Source keys/filenames are represented by HMAC/interned identity and fixed
  provenance, not by private absolute paths.
- Closed enums append but do not reorder. Their ordinal is part of the on-disk
  format.
- Missing account/model/speed/coverage remains an explicit unavailable or
  unknown state.
- A declared model name is stored only when `guardCatalogToken` passes it (the
  v1.x wire grammar, case preserved). Any other declaration is recorded as
  `out_of_grammar` with empty text. Token rows are never updated or deleted.

## Model tokens and pass-through day

`model_token(id, disposition, token)` is a STRICT, append-only table whose rows
are never updated or deleted. `disposition` is `wire_token` or
`out_of_grammar`. A `wire_token` CHECK admits 1 to 64 bytes without NUL and
only grammar characters; it is defence in depth, a test proves it agrees with
the guard, and the guard decides. An `out_of_grammar` row has empty text, so the
index holds at most one. A NULL `usage_event.model_token_id` means a row written
before parser v24 or a missing declaration; both project from the `model`
dimension.

**Pass-through day.** `meta.model_token_passthrough_from_day` (`YYYY-MM-DD`)
is the first UTC day whose contributed usage may carry the stored name (see the
[contribution rule](./schema-contracts.md#contribution-of-model-names)).
It is minted once, when the first format-14 generation is published, as the UTC
day after the later of the current UTC day and the latest indexed usage or
quota day, so days an earlier client could already have shared fall before it
(barring clock skew). Every later published generation
carries it forward: staged clones inherit it and cold rebuilds stamp it. It is
never rewritten.

**Durable backup.** After that publication succeeds, the value is copied once
into `local-unified-index-model-token-epoch-v1`, an owner-only sibling of the
device salt. It holds exactly
`{"passThroughFromDay":"YYYY-MM-DD","schemaVersion":"local-unified-index-model-token-epoch-v1"}`
and a newline, at most 256 bytes. Creation writes and fsyncs an exclusive
owner-only temporary file and hard-links it into place, so a torn file cannot
appear; an existing file is never modified, and abandoned temporary files are
removed. Without hard-link support the file stays absent and meta is the only
copy. Inspection never follows a symlink and accepts only the canonical bytes
of an owner-only regular file; anything else is invalid.

**Plan.** Before publishing, ingest and rebuild read the live meta value, the
latest indexed day and the file, and decide without throwing:

- a valid meta value is always carried and never changed; a missing file is
  restored from it;
- a missing meta value is restored from a valid file;
- with neither, a new day is minted at publication, unless the latest indexed
  day could not be read;
- an invalid file, an invalid meta value, or a file that disagrees with meta is
  never repaired automatically.

These faults never stop ingest or publication. Only contribution fails closed:
a not-yet-recorded day is the retryable `index_unavailable`, while an invalid
file, invalid meta or a disagreeing file is `model_token_epoch_unavailable`
until an operator resolves it
([recovery](../runbooks/unified-index-recovery.md#model-name-pass-through-day)).
**Erase local data** removes the file with the rest of the state root.

## Generation and publication

Every rebuild or refresh writes a staged generation. A generation records exact
source counts/bytes, indexed/skipped sources, diagnostics completion, and
complete/partial status. Sources with ambiguous lineage, malformed accounting,
unfinished tails, or other closed source-level issues are quarantined rather
than guessed. A malformed quota observation is omitted with a closed diagnostic
without discarding other valid facts from that source.

Incremental refreshes keep an owner-only SQLite checkpoint beside the published
index. A SQLite write lock serializes checkpoint writers. Each changed lineage
group's facts, diagnostics, source cursors, and completion marker are saved
together. The first changed group commits immediately. Subsequent small groups
share transactions. The writer commits between groups when it reaches 64
changed groups, the configured write limit (10,000 by default), or 250 ms.
A cooperative cancellation saves completed groups and rolls
back the group in progress. A process exit can also replay completed groups in
the open transaction.

After an interruption, SQLite rolls back the unfinished transaction. A later
refresh checks the checkpoint against the published base, indexing versions,
scan settings, discovery quarantines, and each saved group's physical sources,
selected parent, and source ordinals. This preserves inherited model and speed
and the order of observations with identical timestamps. A changed input that
invalidates saved work causes a fresh incremental pass from the published
generation. Newly discovered or unfinished groups can be read independently
when their presence preserves the saved groups' inputs.

An authoritative whole-source rescan replaces that source's diagnostics. A
tail scan retains diagnostics for the already indexed prefix. The published
generation records the source count and bytes from the successful discovery
pass, including logs first seen on retry.

Finalization runs on a private copy of the completed checkpoint. The client
checks and syncs that candidate before publishing it by atomic rename. A
cancellation during finalization retains the checkpoint for retry. Filesystems
without copy-on-write support need temporary space for one additional index
copy during this step. An unchanged refresh skips the copy.

Historical usage plan attribution joins admitted `quota_occurrence` facts on
source, byte offset, ordinal and observation time inside the published
`generation_source` membership and scanned-byte boundary. The canonical
`quota_observation` winner is not account/plan provenance. A copied-forward fact
may retain an earlier row generation while belonging to the current publication.
Offsets record the end of a JSONL record, so the final complete record can be
exactly at `scanned_bytes`. Published source states `complete`, `rescanned`,
`resumed`, `touched` and `skipped` are eligible only with completed diagnostics;
unfinished or failed source state is not membership proof.

Plan-era discovery precedes fit/window filtering and includes short-window,
zero-token, tied and conflicting quota observations. Usage quantity intervals
start at the previous retained same-session counter, otherwise the previous
same-source counter; missing or contradictory order remains unresolved. This
does not retroactively attach today's logged-in account to historical events.

Contribution hydration and full-history calibration refuse an in-progress newer
generation or a physical fact/count/source-boundary mismatch. The multi-pass
calibration reader also fences SQLite `data_version` and publication identity
through completion, including same-count corrections. A refusal preserves the
previous usable cache and source history; it is not a repair-by-deletion request.

The low-level rebuild primitive creates a separate
`.building-<pid>-<timestamp>` database, performs integrity checks, fsyncs it,
and atomically renames it over the selected destination. A crash leaves either
the previous live database or the new one, not a torn mixture. The supported
recovery CLI wraps that primitive in a copy-first prepare/apply workflow,
creates a bound backup, and provides a non-writing `--dry-run`; follow the
maintained recovery runbook rather than invoking the primitive as a recovery
rehearsal.

## Reader and writer rules

- Read-only inspection may recognize a migratable legacy family as partial
  evidence.
- A writable open must finish a supported forward migration before use.
- Old or incomplete generation provenance is never silently promoted to
  current authority.
- An older reader must refuse a newer database rather than mutate it.
- Migration/schema failure preserves the original transaction state.
- A successful physical migration does not prove source coverage; generation
  completeness and parser provenance remain separate.

## Compressed Codex histories

Cold `.jsonl.zst` histories use read-only native streaming decompression. No
source is rewritten and no decoded transcript is persisted to a temporary file.
Canonical thread/rollout identity is independent of compression. Discovery keeps
the real physical path and filesystem identity; `physicalSize` is the compressed
file length while `size`, history-base cutoffs, event offsets, and persisted
cursors use uncompressed JSONL bytes. Byte-identical decoded plain/compressed
siblings collapse to one source, preferring the plain representation; divergent
representations quarantine the logical thread. A representation change forces a
safe source rescan, never an append into compressed bytes.

The shared adapter is used by direct provider scans, single/worker rebuilds,
incremental refresh, and supported checkpoint exports. The live passive collector
continues its plain-JSONL capture path; cold compressed history belongs to the
unified/scanner path. Compression alone does not delete or reset its previously
retained live cursors or usage. Checkpoint export accepts paginated resets with
an absent/null physical history base and an explicit valid start ordinal zero.
Logical parents do not imply copied inline history; physical generations have
distinct export occurrence identities while retaining logical session scope.
Creation freezes the discovered parent selection into the source-plan digest;
verification and resume validate those edges against frozen source metadata,
without retargeting them to a later selected head. Malformed bases fail closed.
Actual physical-base continuations remain explicitly unsupported because the
checkpoint state cannot represent an exact ordinal cutoff; direct scans and
the unified index do support that history. Scanner v9, metadata adapter v6 and
checkpoint scan v0.5 fence incompatible prior export workspaces before mutation.

Native support is capability-detected. Node's streaming Zstd APIs were introduced
in Node 22.15.0 and 23.8.0; the project's minimum Node 22.13.0 remains importable
but reports `codex_rollout_compression_unsupported` for compressed source groups.
The packaged Node 26.2.0 runtime exposes these APIs. This is source/runtime
compatibility, not installed-artifact qualification. [Node Zstd API](https://nodejs.org/api/zlib.html#zlibcreatezstddecompressoptions)

Each stream is bounded to 2 GiB compressed, 16 GiB decoded, a 128 MiB native
decoder window, and 120 seconds. Decoded expansion is further limited to the
larger of 64 MiB or 4,096 times the physical length; caller line/resource limits
and cancellation remain active. Discovery permits at most two decoders at once
and retains only a 1 MiB metadata-search prefix. These are refusal ceilings, not
performance targets or evidence that large histories were qualified.

The adapter validates frame/header/block boundaries independently of native EOF:
synthetic Node 26.2.0 probes showed that truncated native Zstd input can end with
empty output instead of an error. It also validates concatenated/skippable frames,
checksums through the decoder, and complete JSONL tails. Unsupported runtimes,
corrupt/truncated data, unsafe sources, and resource limits stay explicit and
content-free. The framing implementation follows the [Zstandard format](https://github.com/facebook/zstd/blob/dev/doc/zstd_compression_format.md).

## Change contract

A schema or parser change requires, in one change:

- a new parser version when extraction meaning changes, and a new
  `user_version` when the physical format changes or older readers/writers
  cannot safely interpret the new semantics;
- transactional migration and forward/older-reader failure tests;
- schema, writer, reader, projection, generated contract, and fixture updates;
- exact recovery implications in
  [`../runbooks/unified-index-recovery.md`](../runbooks/unified-index-recovery.md);
  and
- updates to privacy/API/architecture documentation if fields or sources cross
  those boundaries.

Do not revive the deleted dated v2-era design as current documentation. This
maintained reference is the authority and must move with the implementation.
