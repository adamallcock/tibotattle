---
title: Hosted catalog review, activation and recovery
date: 2026-12-21
type: runbook
status: current
---

# Hosted catalog review, activation and recovery

Use this procedure to update the hosted catalog. Start with the
[release and service revisions](../current-status.md#where-to-start-after-this-release)
and confirm the live state before planning a change. Deployment, database
changes, owner signing and changes to production data each need separate
authorization.
The examples use the reviewed job launcher. Never attach a test clock,
a test key, synthetic rows or a local database override to a hosted job.

## Choose the correct source

The desktop, API and website have separate release histories. Match origin
health, the deployed edge revision, migration receipts and job image digests
to the reviewed sources. The table records the original integration bases.
Start new work from the verified heads for each surface.

| Surface | Integration base | What to check before the first update |
| --- | --- | --- |
| Desktop and main | `cec142203` | Ship a compatible app with the pinned v3 digest. Released 0.1.33 retains eligible names and does not poll. |
| Serving API | `2272e70e7` | Use the API integration with the existing correction and performance paths. Verify analytics kernel 39 for the replay repair and the 80 primary plus seven catalog migrations. |
| Website and edge | `3358cc6fb` | Use the edge integration, including the typed GCP proxy, new comparison readers and monotonic feed checks. Preserve the coordinated installer descriptor. |

### Catalog first, then the optional refresh change

1. Keep the history correction from [PR 343](https://github.com/adamallcock/tibotattle/pull/343).
   Reconcile duplicate occurrences before looking up a reviewed model.
   A name or a new price cannot fill in missing effort or add an event.
2. Compare every stored kernel and digest with the serving registry before
   rollout. The service first used kernel 37 for the signed catalog. The
   replay repair retains the exact catalog-first rehearsal entry 38 from
   `c0846357c` and runs kernel 39. A database can advance directly from
   37 to 39. Registering the earlier identity does not enable the optional
   refresh code. The changed archive selection in `store-owner-sets.ts`
   requires a new identity even though the pricing method is unchanged.
   Check both refresh and reprice writers against the highest stored run.
   Apply matching migrations and grants and verify the origin, jobs and
   readers together. Complete baseline replay before a new price change.
3. Integrate any scoped historical recovery after the catalog service.
   The rehearsal with `e69af3dc2` predates the repair. Rebuild on the
   repaired service and retain the owner's preview, confirmation and
   retry checks. Regenerate the preview under the active catalog and
   verify the exact affected days. Catalog rollout authorizes no recovery.
4. Keep the refresh optimization separate until its performance and parity
   checks pass on the repaired source. Preserve the catalog-first registry
   through 39 and the main entry 40. Append a new identity for a changed
   combined build. The original experiment at `fdc4287c2` and the reverse
   rehearsal at `4ac10aabb` diverge at 36. Never mix those histories.

If a source or stored digest differs, stop and rebuild on the actual
history. Append any new identity and repeat the upgrade, replay and stale
writer checks. Once a newer kernel has written a run, an older image may
no longer write. Recover with compatible forward code. A catalog rollback
selects earlier signed data or built-in pricing through the current code.

The main-only rehearsal advances from kernel 36 to 40 and retains
78 primary migrations and six catalog migrations. The API's extra catalog migration covers performance
stamps. The two database histories are distinct. The production migration
job verifies and applies the primary series first, then the catalog series,
and verifies their separate histories and grants. Use the reviewed image
for the matching lineage. Never renumber existing migrations, substitute
the other branch's image, edit a recorded migration or downgrade a schema.

Before a pin can change, verify that the origin, refresh workers, reprice
job, probe, operator image and public readers all understand the contract.
Deploy the feed guards with the website code before relying on data-only
releases. The current serving lane is the typed `production:deploy` command
with `--edge-mode gcp`, an edge plan, verified origin revision, verifier
account and exact site pins. Follow the [web-only release runbook](2026-08-17-web-only-release.md)
in the edge checkout. The legacy reconciler does not supply this contract.

### Preserve existing corrections during the upgrade

The last catalog migration, `0007_classification_correction_v2.sql` on
the serving API and `0006_classification_correction_v2.sql` on main,
extends the method check installed by primary migration 0076. It keeps
existing v1 evidence and accepts v1 and v2 links. Check the backup, stop
writers and rehearse on a populated copy first. The change takes an
`ACCESS EXCLUSIVE` lock and checks the existing rows. Keep the migration
runner's lock and statement timeouts. A missing or different v1 check
fails with `P1005`. Investigate the history before retrying.

Before activating any new name, verify that every reader can recheck
both link methods. Confirm that ordinary intake and owner maintenance
use the same bound catalog. A staged file alone must leave a correction
to a new model blocked. Allow for each origin's refresh interval. After
pinning, verify a matching correction and an idempotent retry. After a
rollback, the old evidence must still verify, the withdrawn name must be
hidden from public results and a new correction to it must be refused.
Never revert the constraint or run a v1-only reader against v2 evidence.

Include a newly enrolled owner whose first upload has reached the
PostgreSQL journal. Verify that the correction records the active
`storage_owner_revisions` revision and epoch for the current source and
owner immediately before activation. Check for one head advance, one
proof and one occurrence after retry. A delayed or stale
`analytics_owner_state` row has no bearing on this decision. If the
journal head or owner link is missing, check the owner bridge and its
pending backfill. Never insert a synthetic analytics row to authorize a
correction. A withdrawn or erased owner must remain blocked.

Activation holds the participant's v1.1 and v1.2 domain heads in that order
before reading the journal. Pending bridge backfills skip locked heads.
Allow the normal bounded maintenance pass to retry any remaining work
after activation commits.

### Preserve verified catalog prices across the kernel change

Capture the public results for **all** previously completed dates before
changing the serving image. Include older dates outside the dashboard
window. A day can keep its original revision when replay proves that
quantities, coverage and cost are unchanged. Its displayed registry then
depends on the proof. Counting completed days or comparing costs alone
will miss a lost proof.

The kernel 39 reader can retain the original kernel 37 proof for the
reviewed signed v3 payload only. The two builds have the same pricing
code and composition inputs. The only changed input in the 242-file
compute closure filters archival writes for deferred dates. The replay
and publication controls also changed outside that closure. This finding
does not establish equivalence of the two jobs.

The reader verifies the live pin event, signed payload, catalog core,
kernel, pricing class, cards, completed run, head revision and digest,
saved sources and exclusions in one snapshot. Check dates with overlapping
proofs in both a single-day request and a wider window. A current proof
takes priority. Next comes the verified kernel 37 replay for the active
signed v3 catalog. An older kernel 28 reprice can still establish its own
historical price when neither newer proof applies.
Rollback, a new pin event, missing evidence or an unreviewed pair cannot
inherit the retained result. An independently verified historical estimate
can still be displayed under its own identity. This read never rewrites a
daily row, records a new completion or authorizes a writer.

Before resuming analytics, compare each date's registry, method, payload,
revision, release time, quantities, estimated amounts and coverage. Check
both the full interval and smaller ranges. Verify preview availability,
performance groups, pin history and pending counts separately. A new full
refresh skips completed queue entries. Saved-input repricing is blocked
while the current queue has pending dates. If any proof is lost, keep
maintenance running and investigate the reader. Do not switch pins or
rewrite queue records to manufacture a retry. Recheck this transition
before any later kernel rollout, including the optional refresh work.

## Rehearse locally

Use an isolated PostgreSQL 17 test cluster and the repository's local
`PG_TEST_SOCKET` test environment. The complete transfer tests use cluster-wide
roles, so give each concurrent checkout its own cluster. Use a Node 22
executable for bundled jobs via `GCP_FASTPATH_NODE22`. From the repository
root with dependencies installed, run

```sh
npm run catalog:check
npm --prefix apps/worker run workspace-packages:guard
npm --prefix apps/worker run catalog:manifest:check
npm --prefix apps/worker run gcp:production-tooling:local-check
npm --prefix apps/worker run catalog:e2e:check
npm --prefix apps/worker/cloud-run run build
npm --prefix apps/worker run catalog:e2e:bundled:check
```

The rehearsals use disposable schemas, synthetic evidence and two per-run
signing keys. Version 6 starts using the second key. Both public keys stay
trusted to verify previously signed history. Run the desktop check with
`node --test test/catalog-e2e.test.js`. With the bundles and database ready,
run the joined check on that branch. The desktop branch runs it on the
`edge-e2e` CI shard. The separate API branch runs the bundled service
rehearsal on that shard. Both use the Node 22 executable named above.

```sh
CATALOG_E2E_BUNDLED=1 node --test test/catalog-e2e.test.js
```

Before a coordinated rollout, also test the three reviewed checkouts together.
Use a built API checkout and the serving website checkout. The command
executes local test code from both paths. From the desktop checkout run

```sh
node test/catalog-e2e.test.js --api ../tibotattle-api --edge ../tibotattle-edge
```

The joined check starts from the bundled baseline in a temporary checkout.
It records new identities, prepares each successor from the editable source
format and checks the bytes against the independent signed fixture. It
reviews and accepts each version, then reuses the same review digest for
promotion after the service replay. Each stage and promotion is a separate
commit in a temporary Git repository. The website's release checks verify
the changed paths, records and feed digests. The bundled app files stay fixed.

The check builds a release site for every stage and promotion. It loads
the website checkout's edge bundle and generated assets in local
workerd, with outbound requests blocked. The publication verifier checks
the release manifest, exact signed files and conditional requests. Missing
versions must return 404 and a promoted head must invalidate the old ETag.
The loopback server then relays those verified bytes to both consumers.

The same signed files pass through privileged and runtime database roles,
the bundled jobs, the public route and browser cache, and the running
companion. Check prices and coverage against the published
days while replay is pending, after refresh, through rollback to the built-in
catalog and on reactivation. The desktop verifies that promotion changes
accounting after refresh and leaves frozen upload bytes unchanged. These
checks use a local test origin and do not establish deployment or installed
application behavior.

For each signed version and both recovery transitions, the rehearsal repeats
the inline calculation with four workers. It checks the selected version and
digest, confirms that the job dispatched work, and compares each published
day’s payload, hash, revision and catalog version. All four must remain
unchanged. The first price split also exercises workers that calculate
separate groups of models under the same signed catalog.

## Separate service and operator access

Plan and review the [infrastructure changes](../../apps/worker/cloud-run/infra/README.md#catalog-operator)
before the [first rollout](gcp-rollout.md#manual-catalog-operator). Verify
the separate `catalogOperator` service account, its Cloud SQL IAM user and
the manual `catalog-operator` job. The committed target renders its
`POSTGRES_IAM_USER`, schema, network settings, resource limits and fixed
`node dist/catalog-manifest-ops.mjs` command. The default argument is
`status`. Rollout verifies the image and quiescence without running the job.
There must be no scheduler, trigger grant, job-level IAM binding or mounted
secret. Never give this identity to the origin, a scheduled refresh, the
probe or the migration job.

### First deployment into an existing service

Rollout preflight requires the job to exist. The infrastructure planner
defers creating it until a bootstrap image is supplied. Use the **serving
API checkout** for every command below. The desktop checkout has a
different migration history.

1. Run the backup audit and the read-only inventory from `apps/worker`.
   For an otherwise current installation without the operator, expect
   `readback --require-clean` to exit 2. Check each reason. The only new
   resources should be the operator service account, its
   `roles/cloudsql.client` and `roles/cloudsql.instanceUser` bindings,
   its Cloud SQL IAM user and the deferred manual job. Investigate
   unrelated changes before proceeding.
2. Before any infrastructure change, obtain the authorized build of the
   exact API commit, verify its provenance and confirm that it includes
   `dist/catalog-manifest-ops.mjs`. The build step can run independently
   of migration preflight. Never substitute an older service image or a
   placeholder digest. Follow the rollout runbook for scheduling, draining
   jobs and the maintenance window. Coordinate with other deployers since
   infrastructure apply and rollout are separate operations.
3. With the build's 64-digit hex digest and full source commit, review the
   plan. The same five changes should now be executable on a first install.
   If a previous attempt stopped part way, verify the completed resources
   and review only the remainder. Paused triggers can have deferred resume
   entries. Refuse unrelated changes, removals, blockers or findings.

```sh
node scripts/gcp-infra.mjs readback --require-clean --environment=production
node scripts/gcp-infra.mjs plan --environment=production \
  --bootstrap-image-digest="$IMAGE_DIGEST" --bootstrap-source-commit="$SOURCE_COMMIT"
```

4. Obtain approval for the reviewed plan before applying it. Recheck the
   inventory, which must now be clean, and repeat rollout preflight before
   migration. Older deployment tools may refuse the new job. Keep the job
   idle until both migration histories, the grants below, the image and
   service readback are verified. Do not undo a partial rollout by dropping
   identities or rewriting migration history.

### Verify privileges and grants

Review project and inherited permissions as well as the job policy.
Restrict [execution with overrides](https://docs.cloud.google.com/run/docs/execute/jobs)
and log access to authorized operators. The launcher uses
[argument overrides](https://docs.cloud.google.com/sdk/gcloud/reference/run/jobs/execute)
only. It never changes the deployed template.

The migration job checks ordinary runtime grants. The runtime reads the
six catalog control tables and cannot add versions, change pins or issue
disclosures. It can record replay progress. PostgreSQL 17
[table locking permissions](https://www.postgresql.org/docs/17/sql-lock.html)
allow the required shared locks with `MAINTAIN` on manifests and pins.
The operator can append to the six control tables, read replay status and
read and lock the evidence needed to reproduce a comparison. Authorization
reads are limited to the required columns. No credential material is needed.

After the migrations and runtime grants, review the existing roles and
the exact primary database, schema and schema owner. With separate grant
approval, use the following transaction from the repository root over the
approved connection as that owner. Supply exact database role names in
the local shell variables. Do not add these variables to the job.
The script neither creates roles nor removes excess access. An error
rolls back the transaction. Investigate the reported condition before retrying.

```sh
psql -X --set=ON_ERROR_STOP=1 --dbname="$PRIMARY_DATABASE" \
  --set=target_db="$PRIMARY_DATABASE" --set=target_schema="$PRIMARY_SCHEMA" \
  --set=runtime_role="$POSTGRES_RUNTIME_IAM_USER" \
  --set=operator_role="$POSTGRES_CATALOG_OPERATOR_IAM_USER" <<'SQL'
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';
SET LOCAL search_path = pg_catalog;
SET LOCAL tibotattle.catalog_database = :'target_db';
SET LOCAL tibotattle.catalog_schema = :'target_schema';
SET LOCAL tibotattle.catalog_runtime = :'runtime_role';
SET LOCAL tibotattle.catalog_operator = :'operator_role';
\i apps/worker/postgres/catalog-operator-grants.sql
COMMIT;
SQL
```

Confirm that the service still reads the selected catalog and that the
operator can read status and run a comparison. Repeat the grant review
after schema or identity changes.

## Stage and inspect

1. Follow [catalog publication](2026-12-20-catalog-publication.md). Keep the
   production and staging key sets separate. The public origin serves only
   production envelopes. An empty store may start directly at the exact
   signed version 3, whose predecessor is the immutable historical version 2.
   A nonempty store must advance one version at a time. Stop if its digest or
   lineage differs. Never synthesize a missing signature.
2. The version 3 baseline matches the desktop's built-in rates. Every later
   release first publishes an immutable versioned file while `latest.json`
   stays on the last promoted version. Verify the live immutable bytes and
   the unchanged latest file before loading the candidate. For the initial
   rollout, complete the entire load, shadow, explicit pin and full refresh
   cycle with version 3. Verify the published days and preview before loading
   version 4. Version 3 already serves as latest and needs no second promotion.
3. In the matching API checkout, set `SOURCE_COMMIT` to the full reviewed
   40-character revision and `IMAGE_DIGEST` to the 64 lowercase hexadecimal
   digits of the deployed image digest. These are mandatory. Render the
   exact request offline first. For example, from the repository root

```sh
run_catalog_operator() {
  node apps/worker/scripts/gcp-catalog-operator.mjs \
    --environment=production --commit="$SOURCE_COMMIT" --digest="$IMAGE_DIGEST" "$@"
}
run_catalog_operator -- status --history=20
```

Without `--execute` or `--read-execution`, the launcher checks arguments and
renders the request locally. It neither contacts the cloud nor computes a
database plan. Each `--execute` invocation creates and releases the reviewed
environment's Git deployment lock, verifies the job and identity, runs once,
and verifies the [execution](https://docs.cloud.google.com/run/docs/reference/rest/v1/namespaces.executions)
and a single structured log receipt. Authorize these operations first. A
status read, shadow comparison and the default load and pin plans leave the
database unchanged. After verifying version 3 on an empty store, the next
candidate might be version 4. Substitute the actual reviewed version in
both arguments.

```sh
run_catalog_operator --execute -- status --history=20
run_catalog_operator --execute -- load --version=4 --source=url \
  --envelope-url=https://tibotattle.com/catalog/v1/manifest-4.json
```

Inspect the channel, kernel, head, effective catalog, pin event, verification
results, candidate digest, activation time and predicted selection. An empty
store starts on compiled version 1. Loading the v3 anchor alone must leave
it there. For a legacy `latest_verified` installation, first record an
explicit pin to the reviewed active version. Use `--reason=release` for
the same selection. An unsupported legacy selection requires a separate
recovery review. The operator refuses new automatic pins. Only the exact
versioned HTTPS path is accepted. Production rejects file imports, schema,
clock and channel overrides. The bundled map starts empty.

Check that no full analytics refresh is running before applying either a
load or a pin. Both writes try to acquire the refresh lock before writing
catalog data. A read or a successful plan can still run while that lock is
held. Allow time between the last refresh and the next scheduled run for
the load, comparison and pin.

For an authorized write, repeat the reviewed command with
`--mode=apply --expected-plan-sha256=<planSha256> --confirm-target=production`
using the exact plan hash for that action. The target must match the job.
If the outcome is uncertain, do not resubmit. Check the coordination lock
and the job's execution list. Within one day, replace `--execute` with
`--read-execution=<exact-execution-name>` and keep every other argument,
including the original apply flags. This only reads execution metadata and
logs. It does not start a job or acquire a lock. Missing, stale, duplicate
or inconsistent receipts cannot qualify the operation. Resolve any uncertain
lock release, then read status, verify the head and selection, and re-plan
against the observed state. Do not infer that a missing receipt means a
write failed.

For example, the launcher can report `CATALOG_JOB_OUTCOME_UNKNOWN` for a
failed execution. Check the exact execution and its structured error.
`CATALOG_OPS_REFRESH_RUNNING` means the apply transaction refused the lock
before writing. Confirm that the deployment lock was released, verify the
store, selection and queue through a new status read, then wait for the
refresh to finish and review a new plan. A commit error or a missing log
does not establish the same outcome.

## Review and pin

Compare the candidate against the current selection in a private read-only
snapshot. The earliest effective time for a pin is the signed activation time.

```sh
run_catalog_operator --execute -- shadow --manifest=4
```

Review the affected days, priced and unpriced evidence, movement of amounts,
recognition, and whether the public allowance preview needs refreshing.
The comparison uses retained events after reconciliation, including names
previously masked as unknown. It cannot recover discarded names. The preview
flag reports invalidation. Its future values come from a fresh bounded replay.
The report lists at most 400 affected dates. The proof is bounded to 4,000
published days, 100,000 memberships and 120 seconds. Missing owner links,
incomplete source evidence, a cap or an incomplete report block approval.

A complete `no_change` or `equivalent_only` report can issue a binding.
For `changes`, obtain explicit review of the historical impact, rerun the
shadow with `--accept-verdict=changes` and compare the resulting report again.
Use its exact values to plan the pin. For a change verdict the command is

```sh
run_catalog_operator --execute -- pin --pin-mode=pinned --version=4 \
  --reason=advance --shadow-binding-sha256="$BINDING" \
  --shadow-verdict=changes --shadow-report-sha256="$REPORT" \
  --accept-verdict=changes
```

Use the actual reported verdict and omit the acceptance flag for the other
two verdicts. Check the plan's recomputation count, historical change flag,
predicted selection and hash. Apply only the separately approved pin plan
using the three apply flags above. The operator reproduces the shadow and
rechecks the selection and source fingerprint under lock. A mismatch requires
a new comparison. The transaction records the pin and outstanding work
together. A successful pin does not establish completed replay.

## Verify replay and promote

Run the normal full refresh with the reviewed image and job settings.
Keep runs serial and check `run_catalog_operator --execute -- status`
between runs. Verify the kernel, selected version and completed full run
in the terminal receipt. A successful process exit with `LOCK_HELD`
means the job did no work.

A refresh attempts at most 64 queued dates. Forecast progress from the
observed time per run, the number of dates actually completed and the
remaining workload. Dividing the queue by 64 gives only a lower bound
on the number of runs. Take unattempted dates first, followed
by the least recently attempted. The refresh stops the initial batch before
a calendar gap or when another day would take the published usage estimate
above 40,000 events. Even a larger first day gets its own check. Earlier
public counts only estimate work. Missing counts do not remove a date
from consideration.

If a multi-day source check takes more than 60 seconds, the refresh
halves the batch in queue order and checks that prefix again in the same
snapshot. A single date and the locked recheck retain their 120-second
limit. The reader checks elapsed time between queries and expansion
groups. If even one day exceeds the initial read budget, the full refresh
can publish other eligible work. It lists that date as blocked and keeps
the prior head, contributions, owner data, archived price inputs and
cache entries for that date intact. Under pin protection it verifies that the date
still leads the queue and records only an attempt. Untried dates proceed
first. On subsequent runs, an ordinary candidate for a previously attempted
date cannot replace its data while that replay remains pending outside
the selected batch. Each blocked date still needs a verified replay.

The refresh compares the exact selected evidence under lock. Only the
publication transaction records attempts and completions. A locked
timeout, source error, conflicting erasure, database failure or changed
evidence still stops publication. A failed read can leave all attempt
counts unchanged. Inspect the failure phase and queue before retrying.

`recompute.days` equals `completed` plus `pending`.
`attemptedPending` counts pending days already tried. A missing
summary is not completion evidence. Investigate persistent pending work
before promotion. A missing source, exclusion change or erasure must never
be replaced with a zero. Preserve earlier published amounts and their
verified identity while replacements are pending. A retained day may name
a prior signed manifest or the exact compiled price registry and method.
The latter carries the built-in version 1 and has no signature or fabricated
publication date. Confirm that the website labels these amounts as historical.
After a rollback to version 1, verify that `compiledCatalogPricing` still
names the active method and registry once no historical groups remain.
Website code can have a different built-in registry from the service.
Each daily request checks at most eight prior signed price versions,
starting with the highest versions represented in that window. The compiled
table is separate. Without matching pricing evidence or a verified
equivalence, the service withholds the amount and keeps the usage.
Check the oldest affected dates as well as recent dates before advancing
again. A verified correction can legitimately leave amounts unchanged.

A signed preview stays tied to its own verified roster until replaced. An
incompatible built-in preview or an unverifiable prior roster remains
unavailable until refresh. A chart pin selects a public comparison. Older
priced primary models can still have values in the response without a chart.
New and previously unpriced models require a reviewed public pin and pricing
before their estimates can appear. Separate plan totals remain independent.

The separate saved-input repricing job cannot recover a name already masked
in its inputs. Both its plan and execution must wait for source replay.
Treat `ANALYTICS_V2_REPRICE_PLAN_CHANGED` as a reason to check the queue
before re-planning. On the serving API, a signed repricing plan also binds
the expected manifest digest and the effective registry. An older plan for
a different catalog cannot authorize a write.

Confirm the selected version, digest and registry, zero pending days, and a
successful refresh. Check daily totals, coverage, prior-price attribution,
historical correction disclosures, the bounded allowance preview and the
API performance view separately. Count numeric estimates separately from
the presence of a spend record. A null cost remains unavailable. A retained
historical estimate alone does not tell you whether replay is pending.
An oversized preview is withheld. Only reviewed public labels with the
required evidence may appear. Performance upload rules are unchanged.
The unseen-name probe compares against the selected catalog and is a
review signal only.

Version 3 is already the latest public catalog. For version 4 and later,
promote the reviewed version and deploy the second signed website change
as described in [catalog publication](2026-12-20-catalog-publication.md).
Verify both immutable paths and the changed latest file. Offline clients
may lag. Record version, digests, release revisions, aggregate counts and
readback results without credentials, participant details or raw evidence.

## Recovery

Freeze the current selection with `--pin-mode=frozen --reason=freeze` and
its explicit version to prevent advancement. A deliberate change away from
a frozen selection requires `--unfreeze`. For a hosted rollback, shadow the
older supported target, request `--pin-mode=pinned --reason=rollback` and
follow the same review, apply, refresh and verification steps. Version 1
selects the running kernel's compiled rates even if the store started at
version 3. Preserve the existing public files and receipts. Correct a
published client price with a higher signed version and new card IDs.
See [signing key custody and rotation](gcp-catalog-manifest-signing.md) for
a lost or compromised key.
