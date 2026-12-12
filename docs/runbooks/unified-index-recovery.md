---
title: Unified Index Preservation and Recovery
date: 2026-08-27
type: runbook
status: maintained
---

# Unified index preservation and recovery

Use this runbook for `local_unified_index_schema_invalid`, integrity failures,
an app that can no longer open its index, or a suspected interrupted migration.
It is preservation-first: recovery must never destroy the only copy of facts
whose rollout source may already have rotated away.

## Hard prohibitions

Do not:

- edit `PRAGMA user_version` or `meta.schema_version` to make a reader accept a
  file;
- delete, truncate, vacuum, or rebuild over the only index;
- wipe Application Support or use **Erase local data** as diagnosis;
- open a newer index with an older app/reader in writable mode;
- copy only the database while losing its device salt and surrounding
  provenance; or
- assume a visible 30-day chart is the retention horizon.

If an exact destructive replacement is eventually needed, it requires a
separate reviewed decision after the copy and candidate are verified.

## 1. Freeze the writer

Quit TiboTattle and confirm no companion or rebuild process still owns the
state root. Do not kill a process while it is publishing unless it is truly
stuck; the normal cancellation path preserves completed checkpoints.

For the current Electron app, the expected companion state root is:

```text
~/Library/Application Support/TiboTattle/companion-state
```

Older native installations used `~/Library/Application Support/Usage Monitor`.
Preserve both roots if a transition has left both present; use the failing
runtime's selected root, not whichever directory appears newer.

Standalone developer/CLI runs may use a configured root or the platform
`app-usagemonitor` default. Resolve the exact path from the failing runtime;
never guess between them.

## 2. Preserve the exact state

Create a new owner-only sibling recovery directory inside the live index/state
directory. Copy, without moving or modifying the originals:

- `local-unified-index-v1.sqlite`;
- `local-unified-index-device-salt-v1`;
- `local-collector-state-v1.sqlite`;
- relevant fixed-code diagnostics; and
- the app version, source commit (if a source checkout), state-root path, file
  sizes, mtimes, and SHA-256 digests.

If SQLite sidecars exist while every writer is stopped, preserve them too.
Keep private paths/digests in the local recovery record, not a public issue.

## 3. Inspect the copy only

Run SQLite checks against the copied database:

```sql
PRAGMA query_only = ON;
PRAGMA quick_check;
PRAGMA application_id;
PRAGMA user_version;
SELECT key, value FROM meta WHERE key IN (
  'schema_version', 'status', 'compatibility_format_user_version',
  'compatibility_minimum_reader_user_version',
  'compatibility_minimum_writer_user_version'
);
```

Record exact output. `quick_check = ok` proves page-level consistency, not
semantic compatibility or complete source coverage.

Compare the copy with the current constants in `src/local-unified-index.js`:

- schema family `local-unified-index-v2`;
- `user_version`, format, minimum reader and minimum writer versions 12;
- parser `unified-rollout-typed-v23`; and
- source identity `codex-immutable-rollout-v1`.

Version 12 is a forward-only interpretation fence: it changes no columns or
tables, but older applications must refuse the new semantics. Recognized
versions 10 and 11 migrate on a staged copy. Still-present older-parser sources
are rescanned under v23; facts whose sources have rotated away retain their
original classification and parser provenance. A matching format does not prove
a completed parser refresh.

Historical parser changes remain relevant when interpreting retained facts.
Parser v12 preserves missing counters
as unknown rather than zero, and v13 recognizes ordinal-bearing compaction
headers. Parser v14 prevents paginated resets or unknown physical-base settings
from inheriting a logical parent's later model, effort or speed. Parser v15
adds the reviewed model-only fallback for paginated forks without an exact
history base. Parser v16 records the explicit missing-cache-write-zero assumption
with per-row provenance. Parser v17 restores exact selected input/output totals in the
existing nullable total columns, while contradictory totals remain unknown and
missing cache-write TTL is never inferred. None of these changes reconstructs
missing splits or changes replay, order, boundary, or cache-retention
semantics. Only the explicit physical history boundary or the segment's own
observations/cursor can supply paginated carried settings. Missing evidence
remains unknown.
Descendants also stop tier and replay-snapshot inheritance at the selected
paginated history. A retired physical export remains counted but cannot replace
the explicitly resolved logical head, regardless of scan order. Ambiguous heads
do not supply inherited state.
Parser v15 restores a model-only assumption for a fork without an exact base:
use the parent's declaration at/before the usage and child-creation boundary,
then let explicit child selections override it. Per-row `-parent-model` parser
variants preserve this inferred provenance. It does not inherit tier, effort,
counters or replay state; the safeguards above still apply to those fields.

Parser v18 fixes false quarantine caused by accounting markers nested inside
unrelated oversized records and raises the default line cap to 512 KiB. It
classifies the outer record envelope instead of searching arbitrary nested
content. Genuine malformed or ambiguous accounting remains unavailable.
Rehearse against an owner-only copy first: refresh must reprocess unchanged
quarantined parents and reconsider dependent children, publish only completed
replacement results, and preserve totals across restart and repeat refresh.
Present source fingerprints must actually be processed before receiving v18
provenance; absent historical sources keep their existing stamps. Do not edit
parser metadata to force recovery, reset accepted hosted facts, or rewrite timing
stores. A successful local rehearsal is not proof of an installed app update.

Parser v19 adds the reviewed GPT-6.1 Sol identity and explicit Standard, Fast
and Ultrafast tier evidence. Parser v20 adds auto-review classification only
from the paired retained guardian metadata. Its local allowance rule uses each
event's timestamp, inclusive from `2026-10-06T00:00:00.000Z`; that UTC boundary
is a product convention. Tokens and API-price evidence remain retained. Missing
source metadata cannot retroactively prove separate-allowance eligibility.

Parser v21 added exact GPT-6.1 Terra declarations. Parser v22 added exact
GPT-6.2 Astra, Sol, and Astra for Law declarations. Parser v23 adds exact GPT-6.3
Astra and Astra Healthcare declarations from sources that are still present.
Reprocessing preserves occurrence identities and token totals. Rotated or absent
sources keep their original model evidence and parser stamps. Physical format 12
and the source-identity contract still apply. Speed and timing depend on their
own source evidence.

These parser changes preserve the `codex-immutable-rollout-v1` source-identity
contract. The separate format-12 fence prevents older readers from silently
reinterpreting auto-review; never relabel retained facts to the new parser.

The companion grants the bounded four-hour cold-refresh deadline only to the
reviewed published v10 through v22 to v23 parser transitions. The target is
pinned to v23; a future parser must review its predecessor set explicitly. Physical
schema, reader/writer compatibility, source identity, and telemetry contracts
must match, and the published generation must be complete or one of the
already supported quarantine/tool-provenance partial states. Only the current
publication selects the budget: rotated sources' older parser rows do not
extend an ordinary refresh. Current, unknown, malformed, future, and otherwise
uncertain parser evidence retains the five-minute deadline.

An absent index or a proven supported older physical schema also qualifies
for the bounded four-hour cold-refresh deadline. This replaces the former
parser-only v10-to-v11 deadline exception, not the historical physical-schema
migration rules. Missing, unknown, or inconsistent provenance must not be
relabelled to obtain that budget. If a rescan cannot finish inside its actual
bound, preserve state and resolve the qualification gap instead of repeatedly
restarting it.

A current-parser index can also require a full accounting rebuild after the
current cache fails its authoritative schema, generation, context, or reuse
check. The runner emits the fixed accounting-work marker only immediately before
that rebuild; the controller then applies the same four-hour total deadline.
Do not infer this state from displayed retained figures, edit cache metadata, or
retry a five-minute failure in a loop: accounting has no durable mid-build
checkpoint, so an interrupted rebuild restarts from its retained source state.

Index publication and accounting completion are separate stages. If a refresh
times out after publishing, inspect its published generation and accounting
receipt separately: valid indexed tokens do not establish that the new
accounting projection finished. Preserve the index and allow the old run to
settle before requesting a normal incremental refresh. A low processed-file
count can mean most sources were reused, not that the whole corpus is being
rescanned. Once indexing returns, the UI reports accounting calculation without
retaining the scan's file counter; only the terminal refresh receipt establishes
success.

After an interrupted incremental refresh, use **Update local usage** again.
The client validates its private SQLite checkpoint and reuses completed groups
whose files, selected parent, and source order still match. A new log can be
processed on retry. If it changes a completed group's ordering or lineage,
the client starts a fresh incremental pass from the last published index.
The dashboard continues to serve that generation until publication succeeds.
If finalization runs out of disk space, free space and retry. The completed
checkpoint is retained. On a filesystem without copy-on-write support, allow
space for a publication copy the size of the checkpoint.

If the client reports that a newer writer is required, preserve the checkpoint
alongside the live index and resume with a compatible client. A temporary
file-access failure also leaves the checkpoint available for a later attempt.

## 4. Classify before acting

| Observation | Classification | Next action |
| --- | --- | --- |
| Integrity passes; version is newer than this reader | Reader downgrade/mismatch | Install or build the newer compatible reader. Do not change the database. |
| Integrity passes; version 1–11, family and compatibility header are recognized | Supported forward migration | Rehearse the current reader against a second copy; versions through 9 need the staged cold rebuild, while 10 and 11 migrate additively. Inspect generation/coverage before considering live recovery. |
| Integrity passes; version/family/application id is unexpected | Wrong file, unsupported format, or metadata corruption | Preserve and escalate. Do not relabel. |
| Integrity fails | Physical corruption | Preserve original and all sidecars; attempt extraction or rebuild only into separate candidates. |
| Schema opens but generation is partial/incomplete | Source/provenance problem | Inspect generation issues and retained last-good facts; do not equate it with database corruption. |
| App opens an older copy but current live file fails | Likely forward incompatibility or publication/migration issue | Keep both; compare versions and generation descriptors without overwriting either. |

## 5. Dry-run the copy-first recovery paths

The maintained recovery command is a prepare/apply workflow. Choose a new
owner-only recovery directory directly inside the live index directory; it must
not already exist. Start with the non-writing path check:

```bash
npm run index:rebuild -- \
  --index "/absolute/path/to/selected-companion-state/local-unified-index-v1.sqlite" \
  --recovery-dir "/absolute/path/to/selected-companion-state/recovery-YYYYMMDD-HHMMSS" \
  --codex-home "/absolute/path/to/the/selected/codex-home" \
  --workers 1 \
  --dry-run
```

Dry-run validates exact path topology and arguments without creating the
recovery directory. Review every printed path and the generated apply-command
shape. Unknown, duplicate, missing, and mode-incompatible options fail before
source or destination access.

## 6. Prepare and inspect a separate candidate

Run the same command without `--dry-run`. Preparation does not replace or open
the live index writable. It refuses WAL or live SQLite sidecars, validates the
existing device salt without repairing it, creates a consistent backup and
private salt copy, rebuilds a separate candidate, and verifies schema,
compatibility, generation, counts, `quick_check`, and foreign keys.

The immutable owner-only `receipt.json` binds the live source, backup, salt,
candidate, generation, counts, paths, sizes, and SHA-256 identities. A rebuild
can reconstruct only sources that still exist, so compare candidate and backup
for earliest/latest usage and quota timestamps, usage/quota/tool counts,
source coverage, skipped reasons, and any facts whose rollout has rotated away.
Do not apply a candidate with an unexplained loss or quarantine.

## 7. Apply only the reviewed receipt

Replacement is a separate explicit operation. Keep the app stopped and use the
exact `applyCommand` emitted by preparation:

```bash
npm run index:rebuild -- --apply \
  --index "/absolute/path/to/selected-companion-state/local-unified-index-v1.sqlite" \
  --candidate "/absolute/path/to/selected-companion-state/recovery-YYYYMMDD-HHMMSS/candidate.sqlite" \
  --receipt "/absolute/path/to/selected-companion-state/recovery-YYYYMMDD-HHMMSS/receipt.json" \
  --confirm-index "/absolute/path/to/selected-companion-state/local-unified-index-v1.sqlite" \
  --confirm-app-stopped
```

Apply revalidates every receipt-bound identity, creates and validates an exact
`pre-publish-live.sqlite` rollback copy, acquires the recovery and SQLite writer
locks, then atomically replaces the live index. It never auto-removes an
existing recovery lock. If it reports
`local_unified_index_recovery_publication_state_uncertain`, keep the app stopped
and preserve the live file, sidecars exactly as found, receipt, backup, and
pre-publish copy; do not retry or delete anything.

## 8. Validate and close with a private receipt

Relaunch the compatible app, run an explicit refresh, and verify generation,
usage, quota, tools, timeline, weekly, and accounting coverage against the
reviewed receipt. Missing evidence must remain unavailable rather than zero.
Retain both rollback copies, the private salt copy, and `receipt.json` through
an agreed observation period; cleanup or rollback requires separate explicit
authorization.

Record the failure code, versions, integrity result, preserved digests, actions,
candidate receipt, comparison, post-restart result, and remaining gaps. Redact
usernames, home paths, account identities, and private evidence from public
issues. If the cause was a schema or runbook mismatch, update
[`../reference/unified-index-schema.md`](../reference/unified-index-schema.md),
the relevant tests, and this runbook together.
