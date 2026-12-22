---
title: Web-only production release lane
date: 2026-08-17
type: runbook
status: maintained
---

# Web-only production release lane

Use this lane for a generated public-site change that must not carry a macOS
client, Worker-runtime, migration, dependency, or configuration change. It
reuses the already-published signed installer and does not create a client
version bump. A separately published Electron client can update only the
website download metadata through the installer-only admission below.

The lane is intentionally commit-bound. `product:web-release:prepare` refuses
a dirty candidate, requires the exact deployed source commit as its base, and
rejects a diff outside the approved public-site closure and release controls.
It generates the site through the normal generator, writes an ignored local
receipt, and does not push or deploy.

The public `release-site-manifest.json` carries hashes of the selected public
source closure but never a private Git SHA. The receipt at
`.release-build/web-release-receipt.json` records the candidate SHA locally;
the deploy command rechecks both before it delegates to the existing immutable
source-snapshot production guard.

## 1. Establish the source boundary

Identify the current Worker source commit from the verified deployment
record. Separately identify the public site's source from its release
receipt and compare its manifest digest with the live site. A code deploy
can retain an older site. Use full 40-character Git commits. If either
identity is uncertain, reconstruct the deployment evidence before proceeding.

Create a clean, isolated candidate worktree from the live Worker commit.
Use that commit as `--base` when preparing the receipt. Apply only the
reviewed public-site changes, run the focused checks, and commit them. Do not
include a macOS app bump, Worker runtime change, migration, lockfile,
dependency update, or Wrangler configuration change.

`scripts/web-release-lane.js` permits these candidate paths only:

- Explicit public files under `apps/web/public/` that the release-site generator
  can serve.
- The generator, provenance/staging/deployment guards, their focused tests, and
  the release-lane runbooks.
- The named focused public-site tests, for example
  `apps/web/test/community-site.test.mjs`,
  `apps/web/test/feature-insights.test.mjs` and
  `apps/web/test/model-performance.test.mjs`, which cover the public
  community model-performance reader and view. The test list is exact: a new
  test or fixture file under `apps/web/test/` is refused until the lane names it.
- The canonical message catalogue `packages/i18n/index.js`, paired with its
  regenerated browser mirror `apps/web/public/i18n.generated.js`.
- The reviewed catalog source and identity ledger, accompanied by an added
  owner-signed publication or a separately reviewed promotion receipt. Published records are append-only.

It rejects every other path, including `apps/electron/`, `apps/macos/`, Worker source/runtime
code, migrations, package-lock files, and deployment configuration. No other
file under `packages/` is admitted: not `packages/i18n/index.d.ts`, not
`packages/telemetry-contract/index.js`, its typings, package manifest, JSON
schemas or any other module under `packages/telemetry-contract/src/`, and no
other workspace package. If `package.json` appears in the candidate, the guard
also requires every package field and unrelated script to remain semantically
unchanged; only the exact release-lane script entries are allowed.

### Site copy changes

Site copy lives in the canonical catalogue, so a copy change edits
`packages/i18n/index.js` first, updates every shipped locale, and then
regenerates the mirror with `npm run i18n:browser:generate`. Never hand-edit
`apps/web/public/i18n.generated.js`: the generator overwrites it and the lane
refuses it. Commit both files in the same candidate.

The lane proves that pairing rather than trusting it. It refuses a candidate
that:

- changes `packages/i18n/index.js` without its regenerated mirror, or the mirror
  without a matching canonical change;
- ships a mirror that does not match the canonical source, checked by running
  the generator's own `--check` comparison against both blobs at the candidate
  commit, not by a restatement of it;
- leaves a shipped locale incomplete, checked with the i18n package's own
  exported `assertCatalogCompleteness` contract: every locale carries the exact
  canonical key set, non-blank values, and the same placeholder names;
- changes anything in `packages/i18n/index.js` other than literal top-level
  catalogue entries. Negotiation, formatting, interpolation and the completeness
  contract itself must stay byte-identical to the deployed base, so runtime code
  cannot ride along with copy.

These proofs run at both ends of the receipt: preparation cannot write a receipt
without them, and `product:web-release:deploy` repeats them before it delegates
to the production guard. A change to i18n runtime code, the package typings, or
any other workspace package is not a web-only release; take it through the
normal review and release path.

### Signed catalog changes

Follow the [catalog guide](../../config/catalog/README.md). Run
`scripts/catalog-publication.mjs` in the main application checkout to
prepare, review and accept the owner-signed envelope. Keep the production
signing key with its owner. Use the serving edge checkout for both releases
below. Each production deploy requires explicit authorization.

**First installation on the GCP edge**

1. Install the Worker code and feed checks while keeping the exact live site.
   The full code change is outside web-only scope. Restore the verified
   site archive to `.release-build/public-release-site` and verify its
   original web-release receipt against that tree. Use the
   [typed GCP deploy](#once-production-runs-the-edge-entry) with the current
   Worker as `--expected-previous-source`, the reviewed inventory and edge
   plan, and the independently verified origin revision and verifier account.
   For this step use only the retained site pins, `--retained-public-source`
   and `--expected-live-manifest-sha256`. Verify the new Worker revision and
   the unchanged live manifest, then [archive the operation](#5-archive-the-release).
2. Check that the installed source contains exactly the reviewed ledger,
   catalog source and version 3 payload. From that Worker commit create a
   child containing only `config/catalog/published/manifest-0003.envelope.json`.
   Prepare its web-only receipt with the **installed Worker** as `--base`,
   preserving the approved installer and social assets. Refresh the inventory
   and edge evidence. Use the changed-site command below with that same base as
   `--expected-previous-source` and the **retained website** as
   `--replaced-public-source` and `--replaced-live-manifest-sha256`.
   Verify that `latest.json` and `manifest-3.json` match the approved
   envelope. A site without a feed can start only at version 3.

**Subsequent releases**

To ship a reviewed label, model or price change through this lane, carry
`config/catalog/catalog.source.json`, `config/catalog/identities.json`, and
the new `config/catalog/published/manifest-NNNN.payload.json` and
`manifest-NNNN.envelope.json` from the reviewed candidate into the isolated
web-only candidate. If the payload was already in the deployed base, only the
new envelope is needed. Commit the files together when they differ from the
base. This publishes `manifest-N.json` without changing `latest.json`. The
compiled price and model modules and both browser mirrors must remain
byte-identical to the deployed base. The source checkout used for normal app
development still runs the catalog generator and its checks.

The read-only release trust job checks catalog pull requests against their
Git base. It verifies the initial version 3 baseline or runs the publication
proof on the submitted changes. It also runs the release-site tests, including
the web-only lane. Use a clean, committed checkout with the full tag history,
the root pnpm install and the Worker runtime dependencies from its own lockfile.
The CI job uses `npm --prefix apps/worker ci --omit=dev --ignore-scripts --no-audit --no-fund`.
To repeat the comparison, export `CATALOG_BASE_COMMIT` as the full SHA of the
pull request base and run

```sh
node --input-type=module <<'JS'
import { verifyWebReleaseCatalogChange } from "./scripts/web-release-lane.js";
await verifyWebReleaseCatalogChange({ repositoryRoot: process.cwd(), baseCommit: process.env.CATALOG_BASE_COMMIT });
JS
npm run product:release-site:test
```

Continue to prepare the actual release against the deployed source. The Git
comparison alone cannot establish which version the website serves.

After the staged version is live, prepare the promotion receipt using the
catalog publication tool and commit only the new
`config/catalog/published/manifest-NNNN.promotion.json` in a separate web-only
candidate. The receipt binds the prior promoted payload, the signed version and
the reviewed price impact. Promotion changes `latest.json` to the already
served immutable bytes. The receipt is included in source provenance and is
never served as a public asset. A candidate cannot promote a version that the
live site has yet to serve at its immutable URL.

The lane verifies the entire signed chain using the pinned production keys,
reprojects the reviewed source against the signed publication, and checks the
identity ledger against the append-only update of the deployed base. It refuses
unsigned source or ledger changes, edits or removals of published records,
untrusted signatures, stale projections and changes to compiled catalog
outputs. Pending payloads are never served. The site build serves only signed
envelopes and the deployment guard prevents removal or replacement of any
previously served version. The generated app modules and the bundled envelope
list change through the normal app release process.

### Coordinated product catalog on the production edge line

After the full product release qualifies and publishes a reviewed model
catalog, the edge line can serve the exact tagged product projection at
`model-catalog.generated.js`. The edge's telemetry package and shared app
mirror keep their own canonical source.

Verify the immutable GitHub release and its assets with `gh release verify`,
verify `release-manifest.json`, and fetch the corresponding versioned tag into
the edge checkout. Commit `config/public-model-catalog-release.json` with the
published `version`, the manifest's full `sourceCommit`, and the exact
`releaseManifestSha256`. Run `npm run telemetry:browser:generate` and commit the
resulting public mirror with the descriptor. The generator compares the
projection to the checked-in mirror at the tag and refuses a missing or moved
tag. Keep the Git source pin in the descriptor and the release receipt. The
served manifest still contains only public source file hashes. Keep the
allowance reader's publication gates aligned with the tagged model release.
Use the existing public allowance view and its tests when those gates
change. The coordinated scope also admits
`apps/web/test/telemetry-shared-parity.test.mjs` to check the served vocabulary
against the tagged product catalog and the shared app mirror against the
edge line's telemetry package.

Prepare from the exact deployed edge commit with
`product:web-release:prepare -- --coordinated-model-release --base <edge-source> --`
followed by the normal site arguments and the three published Electron manifest
flags described below. The ordinary builder validates and streams the four
installers. The coordinated receipt separately binds the published canonical
manifest, the tagged product source, the generated public model file and the
download tuples. The typed deploy rechecks that evidence. Rollback and archive
verification require the same product tag locally.

Subsequent ordinary releases preserve the committed descriptor and the exact
generated mirror. Fetch the pinned product tag before checking or releasing
those sites. Changes to the retained projection use the coordinated release
procedure again.

## 2. Reuse the existing installer evidence

The site builder still verifies the live HTTPS installer bytes against the
signed release manifest. Supply the already-published DMG and its matching
`.release.json` from the release archive; do not rebuild, sign, upload, tag, or
bump the macOS app. The social image must be an approved, absolute-path
1200×630 PNG outside `.release-build/public-release-site`.

```bash
DEPLOYED_SOURCE_COMMIT="<full live Worker source SHA>"
RELEASED_DMG_PATH="/absolute/path/to/TiboTattle-X.Y.Z-macOS-arm64.dmg"
RELEASED_RELEASE_MANIFEST_PATH="${RELEASED_DMG_PATH}.release.json"
SOCIAL_IMAGE_PATH="/absolute/path/to/approved-1200x630.png"

npm run product:web-release:prepare -- \
  --base "$DEPLOYED_SOURCE_COMMIT" \
  --receipt "$PWD/.release-build/web-release-receipt.json" \
  --replace-receipt -- \
  --output "$PWD/.release-build/public-release-site" --replace \
  --site-url "https://tibotattle.com/" \
  --installer-path "$RELEASED_DMG_PATH" \
  --installer-release-manifest "$RELEASED_RELEASE_MANIFEST_PATH" \
  --installer-url "https://github.com/adamallcock/tibotattle/releases/download/vX.Y.Z/TiboTattle-X.Y.Z-macOS-arm64.dmg" \
  --installer-version X.Y.Z \
  --installer-sha256 "<SHA-256 recorded in the signed release manifest>" \
  --minimum-macos 14.0 --architectures arm64 \
  --release-notes-url "https://tibotattle.com/docs.html" \
  --privacy-url "https://tibotattle.com/privacy.html" \
  --security-url "https://tibotattle.com/docs.html" \
  --support-url "https://tibotattle.com/docs.html" \
  --social-image "$SOCIAL_IMAGE_PATH"
```

The command writes the generated site and local receipt but makes no network
mutation. Keep both in place until the deploy is verified and
[archived](#5-archive-the-release) with its operation journal: that archive
entry is this release's rollback point. The receipt carries private Git SHAs.
The candidate must remain clean and at the same commit between preparation and
deployment.

## 3. Validate before asking for deployment authority

Run the focused checks from the candidate worktree:

```bash
npm run product:release-site:test
npm run product:web-release:test
npm run i18n:browser:check
npm run telemetry:browser:check
node apps/worker/scripts/stage-production-assets.mjs
git diff --check
git status --porcelain=v1 --untracked-files=all
```

`i18n:browser:check` and `telemetry:browser:check` cover the checked-out mirrors
whether or not this candidate touched them; the lane's own proofs are scoped to
the candidate diff.

The final `git status` must print nothing; generated `.release-build` output is
ignored. Inspect the generated page with the normal local preview workflow and
confirm the installer version, download URL, canonical/social metadata, and
the changed public interaction. For a model-performance change, use the
preview's `--offline` mode to review the view against its labelled synthetic
slot. The default mode only shows what the public origin answers on
`/api/v1/community/model-performance`; a `404` there means the route or slot is
not live, not that the candidate is broken. Admitting the route's site files to
this lane deploys no origin or edge route. Do not treat a generated manifest from another
checkout or a previously built directory as evidence for this candidate.

## 4. Deploy only after explicit production authorization

Before P1 this is the only web-only deploy entry point. It validates the
receipt, repeat checks the candidate scope, and invokes the typed production
immutable-snapshot safeguards. It is still a Worker deployment, so it requires
the normal production credentials and explicit authorization.

The receipt's exact `baseCommit` is forwarded as the reviewed production
predecessor. Under the shared deployment lock, live health must still name that
base before Wrangler starts. A newer deployment makes this receipt stale: merge
the intended changes onto the new base and requalify, never auto-adopt live
source or bypass the guard. Interrupted outcomes use the production operation
journal and [explicit recovery procedure](production-operations.md#guarded-deployment-wrapper).
A proven pre-mutation refusal with no retained lock may use the same valid
receipt and a fresh, absolute private `--operation` directory after its cause
is fixed. Preserve the first journal. An uncertain or attempted deployment
must be reconciled, never retried with a fresh directory.

Production uses typed storage, so the entry point accepts only its typed form,
with an owner-private live inventory. Without the inventory and live-site pins
it is refused before the receipt is read
(`PRODUCTION_UNTYPED_DEPLOY_REFUSED`): on this line the untyped form would
render the checked-in `env.production`, the JSON storage layout without the
edge entry. First run the read-only `production:reconcile`
procedure in [Production operations](production-operations.md#guarded-deployment-wrapper)
against this clean candidate and require all database roles to qualify. Pin the
current public manifest bytes and the full deployed source commit that produced
them. The receipt supplies the candidate manifest SHA-256; the command verifies
the live preimage and candidate postimage separately and preserves the live
bindings, schedules, ingress, and secrets. Before the upload it also proves the
pinned public source: it must be the live commit or one of its ancestors
(`PRODUCTION_REPLACED_PUBLIC_SOURCE_NOT_ON_LIVE_LINE`), and the live
manifest's source provenance must match its public source files
(`PRODUCTION_REPLACED_PUBLIC_SOURCE_UNPROVEN`). Typed website publication never
accepts `--confirm-migrations` and never applies a database migration.

```bash
npm run product:web-release:deploy -- \
  --receipt "$PWD/.release-build/web-release-receipt.json" \
  --confirm DEPLOY_PRODUCTION \
  --inventory /absolute/private/live-inventory.json \
  --inventory-sha256 <reviewed-inventory-sha256> \
  --retained-public-source <full-deployed-public-source-sha> \
  --expected-live-manifest-sha256 <reviewed-live-manifest-sha256>
```

If the candidate source changes after preparation, prepare a new receipt before
deployment. A source whose typed schema differs from production cannot use this
website-only lane; build a clean candidate from the live source and carry only
the reviewed public-site closure.

Never substitute a raw `wrangler deploy` command: it would bypass the
web-only receipt and source-scope checks. Record the successful source commit,
receipt digest, deploy time, and live smoke-check result as the next deployed
baseline, then [archive the release](#5-archive-the-release).

### Once production runs the edge entry

From the first typed worker-mode edge deploy (P1 in
[Production edge modes](production-edge-modes.md)), `product:web-release:deploy`
with its typed pins is refused (`EDGE_MODE_REQUIRED_FOR_EDGE_LIVE`): it has no
edge mode, and a typed deploy without one would replace the edge entry.
Without the pins it is always refused (`PRODUCTION_UNTYPED_DEPLOY_REFUSED`).
Preparation is unchanged. Deploy the same fresh receipt through the typed
production command, from `apps/worker` on the candidate commit, with the live
mode (the owner's 2026-10-02 decision for releases after the switch):

```bash
npm run production:deploy -- --confirm DEPLOY_PRODUCTION \
  --expected-previous-source "$DEPLOYED_SOURCE_COMMIT" \
  --inventory /absolute/private/live-inventory.json \
  --inventory-sha256 <reviewed-inventory-sha256> \
  --candidate-public-manifest-sha256 <the receipt's site.manifestSha256> \
  --web-release-receipt /absolute/candidate-checkout/.release-build/web-release-receipt.json \
  --replaced-public-source <full-deployed-public-source-sha> \
  --replaced-live-manifest-sha256 <reviewed-live-manifest-sha256> \
  --edge-mode gcp --edge-plan <private gcp plan> \
  --origin-commit <live origin commit> --origin-verifier-account <verifier account>
```

Before the fence use `--edge-mode worker` with no gcp flags; while the edge is
fenced, web-only releases pause. The command re-verifies the receipt with this
lane's checks and requires it to be fresh: its source must be the checked-out
commit and its base the live commit. It refuses the retained pair
(`--retained-public-source`, `--expected-live-manifest-sha256`) alongside a
candidate, a candidate equal to the live manifest, and a candidate without an
edge mode; [Production edge modes](production-edge-modes.md#changing-the-public-site)
lists every refusal. Once it is verified,
[archive the release](#5-archive-the-release).

## 5. Archive the release

Every production deploy is typed, so a verified deploy leaves an operation
journal, and a website rollback needs that journal together with the
release's receipt and generated site. Archive the three after every verified
typed production deploy that ships a site: each web-only release in either
form above, the gcp switch, and each website rollback. Do it right after the
deploy reports `verified`, before the checkout is cleaned or reused. From
`apps/worker` on the checkout that deployed:

```bash
npm run production:release-archive -- \
  --operation <absolute operation directory of the deploy> \
  --web-release-receipt <absolute path of that checkout's .release-build/web-release-receipt.json> \
  --archive /absolute/owner-private/release-archive
```

The operation directory is the deploy's `--operation`, or by default
`.release-build/production-operations/<deploy commit>` in the checkout. The
archive directory belongs to the owner, outside every Git checkout: it must be
`0700`, owned by the caller and named by its real path, with no `.git` in it or
any parent, and it must not be inside the operation directory or contain it
(`PRODUCTION_RELEASE_ARCHIVE_ARGUMENTS_INVALID`). A missing last component is
created `0700`, but only after the journal, receipt and site have verified:
a refused run writes nothing. The script:

- archives only a verified typed production deploy whose state still matches
  its binding digest, the rollback's own rule
  (`PRODUCTION_RELEASE_ARCHIVE_OPERATION_NOT_VERIFIED`), and refuses a journal
  whose lock a running process holds (`PRODUCTION_RELEASE_ARCHIVE_OPERATION_BUSY`).
  It probes that SQLite lock read-only, so a `mutex.sqlite-journal` left by a
  run that was killed is not busy: it is never removed, and is archived as
  found;
- re-verifies the receipt with this lane's checks against the checkout's
  generated site, requires its manifest and source commit to be the site the
  journal left live (`PRODUCTION_RELEASE_ARCHIVE_RECEIPT_MISMATCH`), archives
  only bytes that parse to exactly the receipt the lane verified, and
  requires the generated site to be exactly its manifest
  (`PRODUCTION_RELEASE_ARCHIVE_SITE_INVALID`);
- assembles a private staging copy, proves it (the journal did not move, the
  copied journal is the same verified release, the copied receipt is still the
  verified receipt, the copied site passes the same site check), and renames
  it to `<archive>/<journal identityDigest>/`:
  `journal/` (private, as the deploy left it), `web-release-receipt.json`,
  `public-release-site/` and a content-free `index.json` holding only the
  manifest sha256, the site's source commit, the deploy commit, the journal
  identityDigest and the receipt's sha256;
- never overwrites. A rerun for the same release prints
  `PRODUCTION_RELEASE_ALREADY_ARCHIVED`; a different entry under that digest
  is refused (`PRODUCTION_RELEASE_ARCHIVE_CONFLICT`) and left as it is.

It prints codes, commits and digests only, never deploys, and does not change
its inputs. Record the printed `journalIdentityDigest` with the deployed
baseline. An archive failure does not undo the deploy: keep the journal,
receipt and site in place, fix the cause and rerun until it prints
`PRODUCTION_RELEASE_ARCHIVED` or `PRODUCTION_RELEASE_ALREADY_ARCHIVED`. A
`.staging-*` directory an interrupted run leaves in the archive is not an
entry. Never edit an entry: a rollback reads its journal as archived.

**A deploy that kept the site** (the retained pair, as at P1 or PROD-5 in
[Production edge modes](production-edge-modes.md#website-rollback)) left the
retained site live, so its archive needs that site's web-release receipt: its
`sourceCommit` is the retained source, its `site.manifestSha256` is the live
manifest, and this line's lane still accepts it in the deploy checkout (base
an ancestor of the source, a non-empty diff of allowed paths only, its
catalogue proofs, and the restored generated site). One exists when that
site was itself prepared through this lane and its receipt was kept; one
prepared later must rebuild the live manifest byte for byte. Find it before
the deploy. If there is none, or the archive refuses it
(`PRODUCTION_RELEASE_ARCHIVE_RECEIPT_INVALID` or
`PRODUCTION_RELEASE_ARCHIVE_RECEIPT_MISMATCH`), rerunning cannot help: the
kept site is not a rollback target. Keep the journal as it is, record that
with the deployed baseline, and if that site is ever needed again restore it
with a revert commit ([Rollback](#rollback)). The deploy does not depend on
the archive.

## Rollback

Do not deploy an old checkout directly: the scope gate deliberately requires
the candidate to descend from the current deployed base.

**Once production runs the edge entry,** roll back by re-deploying a
previously released site from its [archive entry](#5-archive-the-release). Its
receipt and site were prepared on the edge-port line (a receipt or site
prepared on the fast-path line can fail here):

1. Pick the entry whose `index.json` names the site to restore (its
   `manifestSha256` and `sourceCommit`). In a clean checkout of the live
   commit (or a descendant of it) with no `.release-build/public-release-site`,
   restore the entry's site and receipt:

   ```bash
   ENTRY=/absolute/owner-private/release-archive/<journal identityDigest>
   mkdir -p .release-build
   cp -R "$ENTRY/public-release-site" .release-build/public-release-site
   cp "$ENTRY/web-release-receipt.json" .release-build/web-release-receipt.json
   ```

2. Run the typed command above with
   `--rollback-web-release-receipt <absolute restored receipt>` in place of
   `--web-release-receipt`, plus
   `--rollback-release-operation "$ENTRY/journal"`, the archived journal used
   in place (never copied out or edited), the index's `manifestSha256` as the
   candidate, and the live site as the replaced pair. On a checkout of the
   live commit itself, add a fresh, absolute private `--operation` directory;
   the default one for that commit holds the earlier deploy's journal.
3. Once the rollback is verified, archive it like any release: its journal,
   the restored receipt and site become the rollback point for this site.

The receipt's source must be the live commit or one of its ancestors, the
restored site must still match the receipt byte for byte, and the staged site
is pinned to the receipt's source commit. The journal must be a verified typed
production deploy, on the live line, that left exactly this site live from
the receipt's source commit (`PRODUCTION_ROLLBACK_OPERATION_INVALID`,
`PRODUCTION_ROLLBACK_SITE_NOT_RELEASED`): a receipt alone never proves that a
site was released. After the switch the restored site must carry the privacy
marker, so the site cannot roll back past the switch.

**Before the edge entry,** or when no archive entry of the earlier site
exists (a kept site with no receipt, or an entry that was lost), make a new,
clean revert commit on top of the current deployed web-only source that
changes only allowed public files. Prepare and authorize it through the same
lane, reusing the same released installer evidence unless an approved client
release also changes it.

This makes each web release and rollback a short, independently reviewable
commit. Other agents can prepare their own candidates in separate worktrees;
release one candidate at a time against the latest recorded deployed base.

## Reviewed Electron stable downloads

### Reuse an already-published release without its private build plan

For a website-only update after the release worktree has been retired, use the
canonical `release-manifest.json` asset from the existing GitHub release. First
run `gh release verify vX.Y.Z --repo adamallcock/tibotattle` and confirm the
release assets pass attestation verification. Download that exact manifest,
record its SHA-256, and check its version, source commit, repository, and four
direct installer records. Retain the digest with the local publication receipt.
This is a recovery intake for an already-published release, not a way to create
new installer trust claims or reconstruct a missing private plan.

Pass `--electron-published-manifest`, `--electron-published-manifest-sha256`,
and `--electron-published-build-number` to `product:web-release:prepare` after
the `--` separator. The build number must be taken from the currently live
`release-site-manifest.json` for that same installer version. The generator
validates the canonical release schema, exact four installer targets and
platform assurances and release tag; it streams and hashes each public
GitHub installer before writing a production-qualified site manifest. The
web-only receipt and deploy guards remain unchanged. Never claim that the
local digest check itself verifies a release attestation; `gh release verify`
is the separate cryptographic gate.

Do not pass the private-plan flags or native installer flags with this mode.
Keep the release manifest outside the public source and generated output.

### Admit an installer-only website update

Use this mode only after the new stable Electron release has passed its client
publication gates. The ordinary web-only mode still requires a nonempty source
diff. Installer-only mode admits an unchanged public source or modifications to
these four release controls only: `scripts/web-release-lane.js`,
`scripts/prepare-web-release.js`, `test/web-release-lane.test.js`, and this
runbook. It rejects additions, deletions, renames and every other tracked change,
including package versions, locales, Worker code, configuration and generators.
Do not manufacture a copy change to satisfy the ordinary gate.

An installer-only release must preserve the signed catalog. Both site
manifests must omit the feed or include the same feed metadata and file
digests. The verifier rebuilds both sites and checks the exact catalog bytes.
Use a separate signed catalog release to introduce, change or promote a feed.

Retain the exact currently deployed receipt and its complete generated site,
together with the old and new canonical installer manifests. Verify release
attestations separately and take the new build number from the reviewed client
release evidence. The predecessor receipt must use this lane's schema and kind,
name the exact deployed base as its source, and match its actual committed diff
and the retained site manifest. Each input is a bounded regular file with no
symlink or hardlink. Create a private JSON proof outside the deployable output
with exactly these four fields, replacing every placeholder with an absolute
path and the raw file SHA-256:

```json
{
  "previousReceipt": { "path": "/absolute/previous/web-release-receipt.json", "sha256": "<sha256>" },
  "previousSiteManifest": { "path": "/absolute/previous/public-release-site/release-site-manifest.json", "sha256": "<sha256>" },
  "previousInstallerManifest": { "path": "/absolute/previous/release-manifest.json", "sha256": "<sha256>" },
  "candidateInstallerManifest": { "path": "/absolute/candidate/release-manifest.json", "sha256": "<sha256>" }
}
```

Hash the proof itself and add these controls before the normal preparation
command's `--` separator:

```bash
--installer-only-proof /absolute/private/installer-only-proof.json \
--installer-only-proof-sha256 <raw-proof-sha256>
```

After the separator, select that same candidate canonical manifest and digest
with `--electron-published-manifest`, `--electron-published-manifest-sha256`
and the exact reviewed `--electron-published-build-number`. Keep the predecessor
site URLs and exact social-image bytes. This mode does not accept a private
publication plan. It does not bump tracked package or client metadata.

Before the build, the guard checks the four input hashes, predecessor receipt,
complete retained site, and tracked source closure. It pins every tracked Git
blob and file mode except the four release controls, preserving the full
recursive generator dependency closure. After the normal build, it regenerates
both releases through that unchanged maintained generator with their respective
canonical manifests. Both complete file sets, all asset bytes and both manifest
bytes must match their regenerations exactly. The two sites must retain identical
public source, social and site metadata. Only the generator's exact download and
version substitutions in `index.html`, `community.html`, `404.html`, `docs.html`
and the generated release manifest may differ; all other assets stay identical.
The new installer version and build must both advance.

Counterfactual regeneration uses an offline comparison callback and supplies no
publication proof. The ordinary builder verifies all four new HTTPS installer
bytes. The exported installer-only proof boundary also performs those same four
real checks before issuing an `installer-only` receipt; receipt verification,
typed deployment and archive verification repeat them. There is no injected
publication verifier in that boundary. An unavailable, truncated or mismatched
installer refuses issuance or verification, even if an offline-generated
manifest asserts `publishedInstallersVerified: true`. Keep both canonical inputs,
the predecessor site and receipt available at every later verification. Verify and archive an
installer-only receipt from its exact candidate checkout. Later reuse requires
that exact source checkout and its retained inputs; this mode does not widen
ancestor-receipt admission. Rollback to an earlier ordinary web-only receipt
continues through the unchanged ordinary rollback path.

An offline preview remains visibly `publishedInstallersVerified: false`, cannot
produce this receipt and cannot authorize activation. After a verified prepare,
use the existing typed production and archive commands above with the exact
live predecessor and origin pins. Client publication, website preparation,
website deployment and live qualification remain separate gates.

### Reuse a retained reviewed publication plan

For a four-target normal Electron release, use the same public-site generator
with `--electron-publication-plan`, `--electron-publication-root`, and
`--electron-approved-plan-sha256`. These inputs exclude every native installer
argument. The digest is the maintained `identityDigest(plan)` of the separately
reviewed final stable publication plan; it is not the raw JSON file digest.
The artifact root contains the plan's relative local paths. Do not put either
input under the public source or inside the generated output.

The site intake consumes that approved plan independently of the website
checkout's package version. It verifies the stable origin, four targets, exact
installer names, and every bound local artifact/feed byte, then verifies each
public installer over HTTPS. It does not package, sign, notarize, publish feeds,
or reperform the separate native-trust/source review. The public site manifest
records only download metadata and verification scope, never the private plan
or its local paths. Native 0.1.18 generation remains unchanged.

Publish the exact canonical GitHub release assets before generating a production
site. Every manual download button uses the exact GitHub release URL, and the
site generator independently verifies its HTTPS bytes against the reviewed
plan digest and size. The updates.tibotattle.com origin is reserved for app
updater transport; never use its object URLs for manual website downloads.

The download section uses compact platform buttons, requirements, a discreet
checksum-copy control and accurate platform trust descriptions. It shows no
file size or migration procedure. Docs explains normal Mac replacement and
automatic retained-state transfer for 0.1.20 or later. The 0.1.21 docs also
describe native 0.1.18 Check for Updates; publish those instructions only after
the signed native journey passes and its stable Sparkle feeds are activated.
Keep the Homebrew shortcut absent until the tap points
to a qualified automatic-replacement release, rather than the older native app.

A test-injected verifier may explicitly return `published: false` for a local
preview using the frozen local bytes. Such output displays a preview warning
and records `publishedInstallersVerified: false`; it is not a production
publication receipt. The ordinary CLI always uses real HTTPS verification.

The web-only scope admits the explicit Electron intake helper/test. The
`electron.site.*` download strings are ordinary catalogue copy and follow the
canonical-then-regenerate rule above, with the same paired mirror and
completeness proofs; runtime code in that shared file still fails admission. A
local-preview manifest is refused by the web-release receipt writer.

Refresh the social share card before an Electron-mode build. It is the
og:image/twitter:image for every link preview of the site, and its headline
figure is a published estimate that moves daily, so it goes stale on its own
between releases:

```bash
npm run product:social-preview -- \
  --output "$PWD/.release-build/social-preview/social-preview.png" --replace
```

It renders the live homepage with local headless Chrome and refuses to write a
card whose allowance figure had not loaded, or whose page still advertises the
download as unavailable. Pass its absolute output path as `--social-image`.

`--social-image` accepts exactly two reviewed shapes, chosen by the PNG's own
dimensions. A 1200×630 render keeps the `summary_large_image` Twitter card, the
1200×630 Open Graph dimensions and the source-owned alt text; this is the shape
X/Twitter renders as a full-width card and is the expected input. A 1024×1024
image is the fallback for a publication with no fresh render: the generator
verifies those bytes against `tibotattle-icon.png` and emits square Open Graph
dimensions, logo alt text and a summary Twitter card, which previews only as a
small thumbnail. Every other size, a non-PNG, or an oversize file is refused, so
an older native-version screenshot still cannot reach the site. Either file must
sit outside the source and output roots. Native generation is unchanged and
always requires the 1200×630 card.

Retained-state admission uses the app's schema compatibility check;
users do not need an intermediate native version or a preserved predecessor
executable. The 0.1.19 release cannot use these automatic-upgrade instructions.


The exact public evidence controls `config/release-evidence.js`,
`schemas/release-evidence-v1/manifest.schema.json`, the descriptor/policy/output
modules under `scripts/release-evidence-*.js`, and their owning test are admitted
for release evidence compatibility. These are tooling inputs, with no app,
Worker or package-runtime imports. This does not admit deployment configuration,
app/runtime source, other configuration files or unrelated schemas.
