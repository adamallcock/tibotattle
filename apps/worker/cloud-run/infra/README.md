# GCP infrastructure desired state

These files are the committed desired state of the Google Cloud estate that
OPS-2 (`scripts/gcp-infra.mjs`) renders, reads back, plans and applies, and
that OPS-10 (`scripts/gcp-production-rollout.mjs`) reads its rollout target
from. They are the only desired states an apply, an applying bucket birth or
a rollout reads.

| File | Plane |
|---|---|
| `staging.desired-state.json` | Staging, in the shared GCP test project `tibotattle` (`projectTenancy: "shared"`), with new, staging-marked resources only. It is the synthetic plane for the staging migrate-and-roll proof, the staging edge's origin (OWN-7b) and migrate and roll drills. Production data and production secrets never enter it. |
| `production.desired-state.json` | Production, in the dedicated project `tibotattle-prod` (number 874229235044, `us-east1`), filled by PROD-PREP under owner decisions round 13. The apply steps, their approvals and the round 15 answers that shape them are in `docs/runbooks/gcp-production-apply.md`. |
| `desired-state.schema.json` | JSON Schema for editors and review, including which secrets staging must name. `scripts/gcp-ops-infra-manifest.mjs` `validateDesiredState` is authoritative. |
| `monitoring.md` | The runbook that the OPS-5 alert policies link to, one anchor per policy. The policies are derived from these desired states by `scripts/gcp-ops-monitoring-policies.mjs`. |

The dress rehearsal (REH-1) runs on production data inside the production
project, on a disposable database that is deleted afterwards (OWN-11).
Production data and secrets never enter the staging plane or its project.
Neither file describes the disposable database. While a disposable Cloud SQL
instance exists in the production project, production readback reports
`CLOUD_SQL_SECOND_INSTANCE` and plans its delete, which apply refuses, so the
production estate reads unclean until that instance is deleted.

## Rules

- Non-secret identifiers only. A secret is named by its Secret Manager secret
  id and a pinned version number; the validator refuses any secret-valued key
  and any string that looks like a key, a token or a JWK.
- Each secret id has its plane's form (`SECRET_ID_FORM_INVALID` otherwise),
  so a pasted value is never taken for an id. In production it is the
  variable name EP-7's template uses, or a `tibotattle-` id of lowercase
  words. In staging it is a `tibotattle-staging-` id of lowercase words.
- An owner placeholder (`null` at `project`, `projectNumber`, `region` or
  `bucket.location`) is refused with `DESIRED_STATE_PLACEHOLDER_UNFILLED`.
- The secrets round 12 retired with Google and Apple sign-in
  (`RETIRED_PRODUCTION_SECRET_NAMES`: `GOOGLE_OIDC_CLIENT_SECRET`,
  `APPLE_PRIVATE_KEY`) are no CR-3 secret since ROUTES-R12: neither plane's
  file may name them (`SECRET_UNKNOWN:<name>`), no service template
  references them, and CR-3 refuses them in a deployment's environment
  (`<NAME>_RETIRED`). The staging plane's earlier inert containers stay in
  the test project, unreferenced, until the owner removes them.
- Production may omit `DISTRIBUTION_GITHUB_API_TOKEN`
  (`PRODUCTION_OMITTABLE_SECRET_NAMES`), and the committed file does. The
  public release inventory is readable without authentication. Maintenance
  now writes a complete GitHub snapshot when due; admin Sync forces a public
  read subject to its cooldown, and the overview reads only stored snapshots.
  If the owner later pins a token for rate-limit capacity, only the maintenance
  job mounts it. Production service renders omit it even when pinned. Staging
  retains its inert container and its maintenance profile never polls GitHub.
- Production never shares its project and never names a test-estate or
  staging resource. Staging names every plane resource with the `staging`
  token and never reuses a test-estate name.
- In a shared project, OPS-2 never plans co-tenant resources and never reads
  or changes the project-wide logging and Data Access audit settings.
- `buildSource.bucket` is the project's default Cloud Build bucket,
  `<project>_cloudbuild`, and nothing else (`BUILD_SOURCE_BUCKET_NAME_INVALID`;
  see [Build-source bucket](#build-source-bucket-build-source)). It is the one
  bucket a plane names that is not plane-named: it belongs to the project.

The production SQL desired tier is `db-custom-2-12288` (2 vCPU, 12 GiB RAM);
staging keeps its existing tier. This desired change does not alter storage,
backup/PITR policy, origin or Job resource profiles, images or source bindings.
Provider application and resulting availability are separate operational gates. A schedule-only
change preserves the observed trigger state and all runtime image/source pins;
origin and Jobs may deliberately differ. Both production scheduler states are
committed `ENABLED`, matching the live schedules recorded before the
2026-10-13 origin hotfix rollout. New triggers still follow the bootstrap
pause policy. Use a reviewed narrow scheduler update for an existing live
trigger rather than a whole-estate apply that can reconcile unrelated drift.

## Catalog operator

The manual job runs as the dedicated `catalogOperator` service account.
It uses the fixed `node dist/catalog-manifest-ops.mjs` entrypoint with
`status` as its default argument. Authorized execution overrides may select
the supported catalog commands. The job has no scheduler or secret mounts.
Its Cloud SQL identity is derived from the service account email and must
receive the separate database grants described in the
[hosted catalog runbook](../../../../docs/runbooks/2026-12-21-hosted-catalog-activation.md).
The connection budget includes the larger of the operator and shadow pools
as read from their source contracts. Limit concurrent executions when
planning a review and pin.

## Maintenance job and its trigger (D-OPS4)

The desired state names five Cloud Run Jobs, and two have a Cloud Scheduler
trigger:

| Job | Trigger |
|---|---|
| `production-migrate` (OPS-10, manual) | none |
| `catalog-operator` (manual) | none; see [Catalog operator](#catalog-operator) |
| `analytics-refresh` | `scheduler.analytics-refresh`: **03:00 UTC, `0 3 * * *`**, committed |
| `maintenance` | `scheduler.maintenance`: **every minute, `* * * * *`**, pinned |
| `analytics-reprice` (OPS-REPRICE, manual) | none; see [Reprice job](#reprice-job-ops-reprice) |

The maintenance job runs C-MAINT's MP-2-lite lifecycle pass
(`dist/postgres-maintenance-job.mjs --profile=maintenance-job`, built by the
same image) as the runtime account, with one primary pool of 2
(`jobs.maintenance.maxConnections`, at least the job's own
`POSTGRES_MAINTENANCE_JOB_POOL_MAX`). Each execution reconciles at most 100
due quarantine registrations, the d43c8f92 Worker's batch. GCP runs this bounded
pass every minute, as the Worker cron (examination capacity 6,000
registrations/hour). A due backlog above the fixed page leaves `/api/ready`
not_ready until later passes drain it.
The lifecycle freshness limit remains two hours; auth expiry and both 24-hour
orphan safety windows remain unchanged. The validator pins the cadence to the
job's contract constant
(`cloud-run/postgres-maintenance-job-contract.mjs`) and refuses any other
schedule, and `null`, as `SCHEDULER_CADENCE_MISMATCH:maintenance`.

After a complete or partial production lifecycle pass, the job independently
syncs GitHub distribution evidence when its last success is more than 15 minutes
old. Fetches have an eight-second request timeout and a 20-second whole-inventory
deadline, including body reads. PostgreSQL writes use five-second statement and
500-ms lock timeouts. Network reads hold no database connection or lock. The
singleton lease lasts two minutes; publication checks ownership and expiry and
commits all rows, the completion manifest and success state in one transaction.
Incomplete or failed reads record a closed failed attempt and retain the last
good snapshot. Sync failure never changes lifecycle outcome or exit status. The
`postgres-maintenance-job-v2` receipt adds `githubDistributionSync`, null when
the pass skipped, refused or failed, or the plane is staging.

- **Same trigger rules as the refresh trigger.** Apply creates the trigger and
  pauses it in the same apply, grants the scheduler account
  `roles/run.jobsExecutor` on the job only after that pause, and never resumes
  it. The committed `state` stays `PAUSED` until the owner resumes the trigger
  (OPS-3) and commits `ENABLED`. While paused, origin readiness goes stale 2
  hours after the last completed pass (`docs/runbooks/gcp-scheduler-resume.md`).
- **Job contract.** `MAINTENANCE_JOB_CONTRACT` in the manifest lists the
  closed env the render carries, built from the job's own contract leaf:
  the plane variables, `TELEMETRY_STORAGE_NAMESPACE`, the quarantine bucket's
  birth proof as `GCS_QUARANTINE_BUCKET_HISTORY_PROOF` (the closed record the
  service renders), `POSTGRES_SCHEDULED_MAINTENANCE_ENABLED=enabled` and
  `DEPLOYMENT_SOURCE_COMMIT`. It also lists the profile's secrets by Secret
  Manager reference at a pinned version: `IDENTITY_LINK_SECRET`, and
  `DISTRIBUTION_GITHUB_API_TOKEN` when a version is pinned. A render never
  carries `HOST_MODE`, `K_SERVICE`, a `PG_TEST_` variable or a
  `POSTGRES_MAINTENANCE_JOB_` tunable, which the job refuses, and Cloud Run
  supplies `CLOUD_RUN_JOB`. The manifest check feeds the render to CR-3's
  `maintenance-job` profile reader.
- **Waits for its inputs.** Like the service, the job is deferred, and its
  trigger is not created, until `service.telemetryStorageNamespace` is
  assigned, `bucket.proof` is pinned, and the required secret has a pinned,
  enabled version (`TELEMETRY_STORAGE_NAMESPACE_UNASSIGNED`,
  `BUCKET_PROOF_UNPINNED`, `SECRET_VERSION_UNPINNED:<name>`,
  `SECRET_VERSION_UNAVAILABLE:<name>`). None of these is a clean deferral.
- **Staging reads its own plane values.** On the staging plane the job runs
  the `staging-maintenance-job` profile (`STAGING_JOB_DEFINITIONS`). It also
  reads the plane's own origins and identity values, rendered from the
  `stagingOrigin` block and the inert identity-provider identifiers exactly
  as the staging service renders them, and only `IDENTITY_LINK_SECRET` (the
  staging profile refuses the GitHub token). Until the block and its Access
  AUD are committed, the job and its trigger wait with the service's codes
  (`STAGING_ORIGIN_UNASSIGNED`,
  `STAGING_ORIGIN_UNASSIGNED:stagingOrigin.accessAud`).
  `JOB_ENVIRONMENT_UNAVAILABLE` is empty.
- **The rollout moves it.** Both targets list the maintenance job,
  so OPS-10's roll updates its image and `DEPLOYMENT_SOURCE_COMMIT` with the
  other jobs, and its quiescence readback lists its executions.

The OPS-4 probe jobs (`cloud-run/ops-runtime-probe-job.mjs` and
`cloud-run/ops-backup-audit-job.mjs`, with their line contract
`cloud-run/ops-probe-contract.mjs`) are not in the desired state: the backup
audit needs a Google Cloud account of its own (`opsBackupAudit`, with exactly
`cloudsql.instances.get` and `cloudsql.backupRuns.list`), and the session
signals need a role decision, both for the owner. `OPS_PROBE_JOBS` is the job
contract a registration would render.

## Reprice job (OPS-REPRICE)

`jobs.analytics-reprice` is the production carrier for the bounded
saved-cohort reprice CLI (`cloud-run/analytics-reprice.mjs`, bundled as
`dist/analytics-reprice.mjs`; runbook
`docs/runbooks/2026-10-09-historical-spend-repricing.md`). Every analytics
kernel change needs a reprice after the roll, or the previous kernel's
equivalences stay hidden (`docs/runbooks/gcp-rollout.md`, step 10). The
contract is `ANALYTICS_REPRICE_JOB_CONTRACT` in the manifest:

- **Identity and database role: the runtime account and the runtime IAM
  database user, exactly as the refresh job.** The CLI reads the refresh
  job's production target, so the render carries the refresh job's closed
  environment byte for byte (`ANALYTICS_V2_MEMORY_BUDGET_MIB` is validated
  there and unused by reprice). The reprice writes ordinary rows (new
  contribution versions, input archives, equivalence proofs, the run ledger,
  and published-daily updates whose former head a trigger archives), takes
  `LOCK TABLE ... IN SHARE MODE` (needs UPDATE or DELETE on those tables) and
  the PUBLIC advisory refresh lock. The runtime grant policy
  (`cloud-run/postgres-runtime-grants.mjs`: schema USAGE, table DML, sequence
  use) covers all of it. The PostgreSQL test "the runtime grant policy alone
  plans, executes and replays" in `postgres-test/analytics-v2-reprice.spec.mjs`
  proves that locally. The migrator role is not used, and no new account,
  project role or database grant is added.
- **No secret.** The CLI reads none, and the render mounts none.
- **No default mode.** The job's own args are the entry alone, so an execution
  without explicit arguments fails closed
  (`ANALYTICS_V2_REPRICE_ARGUMENT_INVALID`, exit 2) before any configuration
  or connection. The typed operator verb passes the mode and every bound per
  execution (`gcloud run jobs execute --args`); the production target refuses
  `--schema` and `--now`.
- **Resources.** 2 vCPU, 4 GiB, one task, no retries and a 3,600 s task
  timeout. These are reviewed bounds for one capped plan or execution (at most
  32 heads, 1,000 members and 16 MiB of inputs, with 15 s and 30 s statement
  timeouts), not a measured profile. A failed task commits nothing.
- **No trigger and no executor grant.** The job is not in
  `SCHEDULED_JOB_NAMES`. The scheduler account is never bound on it, and a
  `scheduler.analytics-reprice` entry is refused (`SCHEDULER_JOBS_MISMATCH`).
  Only the operator verb runs it, with the owner's credentials:
  `npm run gcp:analytics:reprice` (`scripts/gcp-analytics-reprice.mjs`).
- **Connection budget.** `maxConnections` must be at least the CLI's own pool
  (`ANALYTICS_REPRICE_POOL_MAX`, 2, read from its source;
  `JOB_POOL_MAX_UNDERDECLARED:analytics-reprice`). The pool connects before
  the reprice takes the refresh lock, so it is budgeted beside the scheduled
  jobs: (4 + 4) x 8 + (4 + 2) + 1 + 2 + 3 + 10 = 86 of 100 on both planes.
- **The rollout moves it.** It is one of `rolloutTarget().jobNames`, so
  OPS-10's roll moves its image and `DEPLOYMENT_SOURCE_COMMIT` with the other
  jobs, and a reprice always runs the rolled kernel. The verb refuses a job
  whose commit is not the one it was given.

**Adding it to an estate that already exists (owner-only).** The next OPS-2
plan creates the job. It is deferred with `BOOTSTRAP_IMAGE_REQUIRED` until
plan and apply get `--bootstrap-image-digest` and
`--bootstrap-source-commit`. Use an image that contains
`dist/analytics-reprice.mjs` and whose database holds migration 0077, for
example the digest built for the next roll. Apply it as the last write
before the preflight that gates that rollout's `migrate`, because
`readback --require-clean` reads the missing job as unclean. Once the job
exists, a line whose desired state does not declare it reads the estate as
unclean too: its plan holds a delete that apply refuses. Every rollout from
that line is then blocked until this rollout migrates or the owner deletes
the job by hand. The order and the back-out are in
`docs/runbooks/gcp-rollout.md` (Migration 0079, "Reprice Job: apply window
and back-out"). Applying infrastructure and executing the job are separate
owner operations. Neither is part of a dry run or of the offline checks.

## Build-source bucket (BUILD-SOURCE)

Owner decision round 19 (2026-10-03), "grant on default bucket". OPS-10's
`build` uploads the source archive with the operator's credentials and the
build runs as the plane's builder account, which must read it. The builder
holds only `roles/logging.logWriter` on the project, so a submit staged in
the default bucket failed with a 403 on `storage.objects.get` (staging,
2026-10-03). The shared definition is `scripts/gcp-build-source-bucket.mjs`.

- `buildSource.bucket` is `tibotattle_cloudbuild` (staging) and
  `tibotattle-prod_cloudbuild` (production). The validator holds it to
  `<project>_cloudbuild`; the JSON Schema holds its form.
- OPS-2 manages one binding on that bucket's own policy:
  `roles/storage.objectViewer` for the plane's builder account. It is
  bucket-level only; the builder never gets a project storage role.
- Readback lists the bucket and keeps its policy's builder, reader-role and
  public bindings. Its `drift` names `READER_BINDING_MISSING` (the plan binds
  it), `BUILDER_ROLE_BROADER` (any other role for the builder),
  `READER_BINDING_CONDITIONAL` and `READER_EXTRA_MEMBER` (any other member on
  the reader role). The last three are the finding
  `BUILD_SOURCE_BUCKET_IAM_DRIFT` and a refused delete, so apply refuses the
  plan until the owner removes them. A public member is the finding and blocker
  `BUILD_SOURCE_BUCKET_POLICY_PUBLIC_MEMBER`. Cloud Storage's project
  convenience members (`projectOwner:`, `projectEditor:`, `projectViewer:`)
  on the legacy roles are not drift.
- Drift is scoped to the managed binding: the builder's roles and the
  members of `roles/storage.objectViewer`. Another member who can read the
  source archives through a different role on the bucket (for example
  `roles/storage.legacyObjectReader` or `roles/storage.admin`) is not
  reported. That is the round-19 reading of "an extra member"; widening it
  to every read-capable role is an owner decision.
- A listed bucket with another project number is `BUILD_SOURCE_BUCKET_FOREIGN`,
  and nothing binds on it. That check is defensive only: `gcloud storage
  buckets list --project` returns only the project's own buckets, so OPS-2
  cannot see a `<project>_cloudbuild` name that another project holds. It
  reads back as `BUILD_SOURCE_BUCKET_ABSENT`, the plan creates it, and the
  create fails at apply (a 409 from Cloud Storage), so apply stops with
  `APPLY_OPERATION_FAILED` at `build-source-bucket:create`. Every operation
  planned after it in that pass is not run, and every rerun plans the same
  create. Stop and escalate to the owner: the round-19 design names no other
  bucket. OPS-10's `build` precheck is the check that can see such a bucket
  (`ROLLOUT_BUILD_SOURCE_BUCKET_FOREIGN` when it is readable,
  `ROLLOUT_BUILD_SOURCE_BUCKET_UNAVAILABLE` when it is not).
- When the bucket is absent (the production project before its first
  submit), readback reports `BUILD_SOURCE_BUCKET_ABSENT` and the plan:
  - creates the bucket with `gcloud storage buckets create
    gs://<project>_cloudbuild --location=<region>
    --uniform-bucket-level-access --public-access-prevention`
    (`buildSourceBucketCreateArgs`);
  - defers the binding with the same code.

  The next plan reads the bucket back as the project's own and binds. The
  guard admits that create and that binding only in apply, and only for
  `gs://<project>_cloudbuild`. Any other bucket mutation refuses
  (`GCLOUD_COMMAND_FORBIDDEN`, `PLAN_BUCKET_MUTATION_UNSCOPED`). An existing
  bucket's metadata is reported, never changed.
- OPS-10's `build` passes
  `--gcs-source-staging-dir=gs://<project>_cloudbuild/source`, so the bucket
  it stages into is the bucket granted. With an explicit staging directory,
  gcloud skips its check that the bucket belongs to the project, and it
  creates an absent bucket with its own defaults (Google Cloud SDK 569.0.0,
  `submit_util.py`). So before the lock, `build` reads the bucket and its
  policy. It refuses with `ROLLOUT_BUILD_SOURCE_BUCKET_UNAVAILABLE` (absent),
  `ROLLOUT_BUILD_SOURCE_BUCKET_FOREIGN` (another project number) or
  `ROLLOUT_BUILD_SOURCE_BUCKET_UNQUALIFIED` (no unconditional builder read,
  or a public member). It qualifies the build's storage source against that
  bucket and the `source/` prefix. Plan and apply OPS-2, then retry, for
  `UNAVAILABLE` and for `UNQUALIFIED` from a missing binding. `FOREIGN`, and
  `UNQUALIFIED` from a public member, need the owner: OPS-2 binds nothing on
  a foreign bucket and blocks on a public member.

Why OPS-2 creates an absent bucket instead of using a first-submit sequence:

- A first submit would create the bucket with gcloud's defaults: the `US`
  multi-region, no public access prevention, and uniform access left to
  organization policy. The build would then fail on the missing grant, and
  OPS-2 would have to bind on a bucket it never chose.
- Creating it in apply puts the create under the plan digest and the command
  guard. Uniform bucket-level access makes bucket IAM the only access path,
  so no object ACL can widen the builder's read or add a reader. Public
  access prevention means no public member can ever be bound. The plane's
  region keeps source archives beside the plane.
- The binding is still deferred to the next pass, so it binds only on a
  bucket that readback has shown to be in the project.

In the shared test project the bucket also holds the test estate's source
archives, so the staging builder can read those too. The owner accepted this
in round 19.

## Values that wait for the owner

Each of these is `null` until the owner supplies it, except where the next
sections say Claude filled a production or staging value. While a value is `null`, the
estate does not read clean, or the resource that depends on it is not
created.

| Setting | Effect while `null` |
|---|---|
| `serviceAccounts.verifier.tokenCreators` | The operator's `roles/iam.serviceAccountTokenCreator` grant on the verifier (OD-CR-7) is deferred, and OPS-10 refuses the rollout target |
| `secrets.*.version` | The service is not rendered (`SECRET_VERSION_UNPINNED`) |
| `bucket.proof` | Apply refuses until the bucket-birth receipt's proof is committed; the staging service is not rendered (`SERVICE_RENDER_BUCKET_PROOF_UNPINNED`) |
| `service.telemetryStorageNamespace` | The service is not rendered; it must equal the namespace the imported data carries. Staging's value was chosen by Claude (see below) |
| `scheduler.analytics-refresh.schedule` | The trigger is not created (decision D3: no default cadence), and the scheduler account's executor grant on the job waits with it. Production stays `null` until the owner decides the cadence after the production-scale measurement (round 15, C3); pass 1 then defers the create as `SCHEDULER_CADENCE_UNSET` and plans no pause. `readback --require-clean` accepts that for the rollout; `--require-cadence` (the cutover gate) refuses it |
| `stagingOrigin.accessAud` (staging only) | The staging service and maintenance job are not rendered (`STAGING_ORIGIN_UNASSIGNED:stagingOrigin.accessAud`). Committed 2026-10-03: the owner's Access application on `admin.staging.tibotattle.com` |

### Production values PROD-PREP filled (owner decisions round 13)

| Setting | Committed value | Source |
|---|---|---|
| `project`, `projectNumber`, `region`, `bucket.location` | `tibotattle-prod`, `874229235044`, `us-east1`, `US-EAST1` | OWN-5 and round 13; the project number was read back by the main session |
| `serviceAccounts.verifier.tokenCreators` | the owner's Google account | Claude's proposal, mirroring staging, approved by the owner as a production grant in round 15 (C2; round 9 had approved it on the staging verifier only) |
| `secrets` | the four required CR-3 secrets, named by their variable names | Retired sign-in secrets are absent. Public GitHub sync needs no credential, so the optional `DISTRIBUTION_GITHUB_API_TOKEN` is omitted; a future pinned token mounts only on maintenance. `IDENTITY_LINK_SECRET` stays for the edge-admission replay, session and renewal boundaries and the imported identity-link pin; `scripts/gcp-identity-link-pin-check.mjs` checks that pin before PROD-3 |

`scheduler.analytics-refresh.schedule` stays `null` (round 15, C3): the owner
decides the refresh cadence after the production-scale measurement, so pass 1
defers the trigger create (`SCHEDULER_CADENCE_UNSET`) and plans no pause. When
the cadence is committed, a later plan creates the trigger and pauses it at
once. The task timeout is 86,400 s (24 h, owner decisions round 17): the
prior production-shaped synthetic inline measurement took about 4.2 h;
the loaded recovery comparator took 5.42 h. The prior inline Cloud Run
projection was 10 to 13 h, not a measured runtime
(`docs/receipts/2026-10-03-gcp-kpar-mem.md` has the compute-Worker figures).
The advisory lock refuses an overlapping run, so a daily trigger and a run
longer than a day never double the work.

`service.telemetryStorageNamespace` stays `null`. Continuity requires the
production Worker's own `TELEMETRY_STORAGE_NAMESPACE` (legacy and v1.1
admission refuse a namespace that differs from the imported pinned state),
and that value is a live plain var no tracked file records. The main session
reads it back from the live Worker and pins it (the runbook's namespace step).
The secret versions and the bucket proof are pinned after the apply, as for
staging.

### Staging values Claude filled, confirmed by the owner

Stream STG-PREP (Claude, not the owner) committed these staging values so
that the staging service can render once the owner values above arrive. The
owner confirmed all six as committed on 2026-10-02 (owner decisions, round 9,
"Staging values"). The Access AUD is the owner's own value, committed on
2026-10-03.

| Setting | Committed value | Source |
|---|---|---|
| `service.telemetryStorageNamespace` | `tibotattle-staging-synthetic` | Claude's choice. Staging imports no data, so the rule that it equals the imported data's namespace holds trivially |
| `stagingOrigin.publicOrigin` | `https://staging.tibotattle.com` | Staging edge plan proposal D-S1 |
| `stagingOrigin.accessTeamDomain` | `tibotattle.cloudflareaccess.com` | Production's Access team (CR-3's production values); the staging edge plan (D-S3) proposes reusing it |
| `stagingOrigin.accessAdminEmail` | the owner's admin email | Production's Access admin email (CR-3's production values) |
| `stagingOrigin.identityLinkSecretVersion` | `staging-gcp-v1` | Claude's label for the staging identity-link secret; CR-3 refuses a production label |
| `stagingOrigin.admissionMode` | `closed` | CR-3's fail-closed staging mode; the other mode, `synthetic-rehearsal`, opens accountless admission |
| `stagingOrigin.accessAud` | `b000414465233b6feb03671fa4ec60cfc505d8bc10e435fd77e8fb78656474ad` | The owner (2026-10-03): the AUD tag of the Access application on `admin.staging.tibotattle.com` (Google IdP, an allow policy for the owner's email only). Not a secret |

## The staging service

Staging renders from its own template,
`../staging-service.template.yaml` (STG-PREP): EP-7's service with
`HOST_MODE=staging` (OD-CR-8), scale to zero and at most
`service.maxInstances`, the OD-2 quarantine bucket proof
(`GCS_QUARANTINE_BUCKET_HISTORY_PROOF`, from the pinned `bucket.proof`) and
inert synthetic Google and Apple identifiers. Its own non-secret settings
are the `stagingOrigin` block, which production must hold as `null`: the
staging edge's public origin (its admin origin is derived), the Access team
domain, AUD and admin email, the staging identity-link label and the
staging admission mode (`closed` or `synthetic-rehearsal`, as CR-3 defines
them).

D-CRB composes `HOST_MODE=staging` in `cloud-run/server.mjs`, so OPS-2 no
longer holds the service for its composition: the `STAGING_HOST_COMPOSITION_PENDING`
gate was removed, with its check, when D-CRB and STG-PREP met on the
fast-path final line. The owner's Access AUD is committed (2026-10-03), so
the staging service renders, and the staging maintenance job (D-OPS4)
renders the `staging-maintenance-job` profile from the same `stagingOrigin`
block (STAGING-MAINT-RENDER).

The staging secrets, bucket birth and apply follow
`docs/runbooks/gcp-staging-apply.md`, with
`scripts/gcp-staging-secrets.mjs` (synthetic values, piped to Secret Manager
on stdin) and `scripts/gcp-staging-bucket-birth.mjs` (birth, the committed
receipt `staging.bucket-birth.receipt.json` and its pinned proof).

## Scheduler trigger

Apply creates the analytics-refresh trigger and pauses it in the same apply,
and only then grants the scheduler account `roles/run.jobsExecutor` on the
job. Apply never resumes a trigger; OPS-3 does, and the owner then sets the
committed `state` to `ENABLED`.

That order keeps a trigger whose pause failed from starting the job only if
the account holds no grant when the create runs. So while the committed
`schedule` is `null`, apply withholds the grant too (deferred as
`SCHEDULER_CADENCE_UNSET`, with the trigger), and the plan that follows a
committed cadence creates the trigger, pauses it, and then grants. A grant
that is already live when a create is planned (a trigger removed by hand, or
an estate bound before its trigger existed) blocks the plan as
`SCHEDULER_CREATE_EXECUTOR_BOUND:<job>`; apply never removes a grant, so the
owner removes it first, with exact targets, and re-plans.

An unset cadence is a clean deferral for `readback --require-clean`, which is
the rollout's preflight: the production-scale measurement that decides the
cadence needs the rolled image. The cutover's scheduler gate is
`readback --require-clean --require-cadence`, which refuses it.

OPS-3 is `gcp-infra.mjs pause-all` and `resume-all`. Both are dry runs
unless run with `--apply --authorize=<planDigest>` from the committed desired
state.

- **pause-all** pauses every trigger in the plane: in a dedicated project,
  every trigger in the region; in a shared project, the plane's own triggers
  and any trigger that runs one of the plane's jobs. That satisfies OPS-10's
  `ROLLOUT_JOBS_NOT_PAUSED` gate, and both use the same classifier,
  `scripts/gcp-scheduler-run-target.mjs`. The plan names any co-tenant
  trigger that keeps that gate shut; pause-all never touches it. The receipt
  (`--receipt-out`, written even when a pause fails) records which triggers
  this run paused and which were already paused. It also records each plane
  trigger's `userUpdateTime` and `lastAttemptTime`, read back after the
  pauses.
- **resume-all** resumes a managed trigger only when its committed `state`
  is `ENABLED`, it is live `PAUSED`, and one of these holds:
  - the operator names it with `--only`;
  - the pause-all receipt (`--pause-receipt`) records it as paused by that
    run, the receipt is at most 24 hours old, and the trigger's live
    `userUpdateTime` and `lastAttemptTime` still equal the recorded ones.

  An older receipt is refused (`PAUSE_ALL_RECEIPT_STALE`). A trigger resumed
  and paused again, updated, or run since pause-all is skipped
  (`CHANGED_AFTER_PAUSE_ALL`), so a trigger someone paused on purpose stays
  paused. A trigger with no read-back in the receipt is skipped
  (`PAUSE_ALL_READBACK_MISSING`). In either case the operator may still
  name it with `--only`.

`node scripts/gcp-infra.mjs scheduler-probe --environment=<env>` is the
paused-too-long signal. It exits 2 when a trigger whose committed state is
`ENABLED` has been `PAUSED` for 6 hours or more, with no user change or
attempt in that time. OPS-5 renders the matching alert (`scheduler-quiet` in
`monitoring.md`): no Cloud Scheduler attempt within max(6 h, cadence plus
slack). That is about 25 hours for a daily trigger, so it is a proxy, not
the 6-hour signal. The owner accepted the 6-hour value in round 9 and, in
round 11, the proxy's delay for a daily trigger, with no scheduled probe
job (see `monitoring.md`). The alert is
not applied yet and waits for the cadence and the owner's notification
channel (OWN-5c). The probe also assumes that pausing a trigger updates its
`userUpdateTime`. The first owner-run readback against the test project has
to confirm that after a pause. resume-all does not rely on that assumption
alone: it also compares `lastAttemptTime`, and the receipt's age is bounded.
