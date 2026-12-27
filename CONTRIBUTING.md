# Contributing to TiboTattle

Thanks for your interest in improving TiboTattle. This repository is the
source of truth for the shared desktop app, the browser dashboard, and the
optional hosted contribution service. Contributions are welcome, but the
project's privacy boundaries and verification gates are non-negotiable, so
please read this page before opening an issue or pull request.

## Developer prerequisites

Just installing the app? Use the [installation instructions](README.md#install-macos-apple-silicon-or-intel)
for Apple silicon or Intel Macs, or the [platform guide](docs/reference/platform-support.md)
for Windows x64 and Linux x64. The published app bundles its runtime and does
not require the development tools below.

- **Node.js ≥ 22.13** for root tooling. Use **26.2.0** to match CI and
  package Electron. Some Worker checks import TypeScript directly and
  [need type stripping enabled by default](docs/runbooks/production-operations.md#local-validation-before-an-owner-deploy).
- **pnpm 11** (the repository sets `packageManager: pnpm@11.9.0`).
- **macOS and Xcode command-line tools** for Mac packaging or installed-app
  qualification. Follow the pinned release host requirements in the
  [macOS release runbook](docs/runbooks/macos-stable-release-runbook.md).

## Developer setup

From the repository root, install the pnpm workspace. For the hosted service
or full checks, also install the Worker and Cloud Run packages from their
independent npm lockfiles.

```bash
pnpm install --frozen-lockfile
npm --prefix apps/worker ci
npm --prefix apps/worker/cloud-run ci
```

For a quick local Worker check, run `npm --prefix apps/worker run test:scale`.
It uses synthetic contributors in local D1. The [full Worker check](apps/worker/README.md#validation)
also needs a disposable PostgreSQL 17 instance and generated site assets.

## Verification gates

The authoritative complete repository gate is `npm run check`. It composes
root tests with architecture, Codex-contract, tool-inventory, documentation,
schema-mirror, UI, release-site, local companion, Worker, incoming
Sparkle transition, and local-review runtime checks. Installed-app qualification
requires separate macOS hosts and signed artifacts;
report an environment-blocked lane explicitly.

Use focused gates while iterating, then run the broadest applicable set before
sending a pull request:

```bash
npm test                       # core suite (serial by design)
npm run codex:contract:check   # checked-in Codex plan/name contract parity
npm run docs:check             # documented scripts, links, status and current authority
npm run product:worker:check   # hosted-service worker checks
npm run product:macos:transition:test  # incoming Sparkle-to-Electron contracts
npm run architecture:check     # ownership/boundary enforcement
```

Report any unavailable installed-artifact or hardware gate separately from
the source and contract checks.

## Generated artifacts are never hand-edited

`generated/` and the contract artifacts under `contracts/` are produced by
generators and revalidated by tests. Do not edit them by hand or gitignore
them. For a telemetry change, regenerate and verify the contract artifacts.

```bash
npm run telemetry:generate
npm run telemetry:check
```

Check retained R7 evidence with `node --test test/r7-generated-release-evidence.test.js`.
Regeneration uses private history and pinned runtimes. It requires explicit
owner authorization and the [R7 maintenance procedure](docs/runbooks/2026-08-19-r7-release-evidence-receipt-maintenance.md).

## The hosted service and forks

The hosted community-aggregate service at [tibotattle.com](https://tibotattle.com)
is operated by the maintainer. Its Cloudflare edge and Google Cloud origin
have [separate release histories](docs/current-status.md#where-to-start-after-this-release).
Forks need their own infrastructure and configuration. Local analysis works
fully offline. Use the [disposable local lab](docs/runbooks/production-operations.md#disposable-local-http-acceptance)
to exercise the D1-backed Worker without a hosted account.

Remote deployments and migrations require independent owner authorization.
**Deploying Worker code does not apply D1 migrations.** Follow the
[operations runbook](docs/runbooks/production-operations.md) for the
selected environment and storage backend.

Worker-side D1 query and deployment diagnostics are documented in the
[community allowance diagnosis runbook](docs/runbooks/2026-08-13-community-allowance-band-diagnosis.md).

## No session content in issues or pull requests

TiboTattle exists to keep coding-agent session content private. Keep it out
of this repository's issue tracker too: **never include prompts, model
responses, or real file paths from Codex sessions** in an issue, pull
request, commit message, or test fixture. Use the built-in diagnostics
(`npm run diagnose:dashboard`) and redacted or synthetic examples instead.

## Repository hygiene

The tracked root layout is an explicit allowlist enforced by
`scripts/check-root-workspace-hygiene.mjs` (run inside `npm test`). Adding a
new root-level file or directory is an intentional project-layout decision
and must update `ROOT_WORKSPACE_POLICY` in the same commit.

## Keep maintained documentation current

Undated READMEs and the maintained entries in `docs/README.md` are current
contracts, not historical notes. A behavior, interface, data-access, privacy,
route, command, storage, setting, platform, release, operations, or support
change must update or delete every affected root, component, public, and
maintained document in the same pull request.

Use `git rm` for obsolete instructions instead of leaving contradictory prose.
Retain a dated evidence document only when it has an enduring audit, recovery,
decision, or release reason and accurate title, date, type, and lifecycle
status. Update the source-derived documentation tests with the same change.
