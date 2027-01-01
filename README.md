# TiboTattle

Local-first monitoring for coding-agent usage. TiboTattle
processes local Codex usage metadata and provider-reported quota evidence to
show where your allowance stands, what observed work would have cost at
standard API prices, and where the available evidence does not support a
confident answer.

Personal analysis runs locally and works without an account. Raw source logs do
not leave your machine, and prompts, responses, file paths, and raw account
identifiers do not enter TiboTattle's derived artifacts. Electron implements
[accountless optional sharing](docs/decisions/2026-09-04-accountless-sharing-policy.md):
fresh installs default on, existing installations without a recorded choice
receive three notices, and a persistent opt-out is available without sign-in.
Uploads honor the recorded preference and negotiated hosted capabilities.
Local analysis remains available independently of hosted service availability.
Native Mac version 0.1.18 retains its default-off, review-and-send behavior.


> **The name:** TiboTattle is named with affection for the Codex community and
> its patron saint of quota resets. It is not affiliated with or endorsed by
> OpenAI or Thibault Sottiaux, and we will happily rename it if asked. Your
> personal analysis stays local, and sharing follows the applicable versioned
> policy and your saved preference.

## What it shows

- **Allowance tracks** — observed 7-day (and secondary) quota remaining, with
  reset times, reconstructed from local observations.
- **API-price-equivalent usage** — replay-safe totals split into cached input,
  uncached input, reasoning output, and output text, priced from a pinned
  public price registry.
- **Measured versus calculated** — how far observed quota movement diverges
  from cost-implied movement, with a fitted dollars-per-quota-point rate and an
  explicit uncertainty band.
- **Timelines** — hourly/daily/weekly usage against allowance, entirely from
  local evidence.
- **Speed-mode pricing** — reports distinguish observed Standard, Fast and
  Ultrafast usage. API-equivalent prices use the model, input size and event
  date. For GPT-6.2 Astra and Sol, the Ultrafast API promotion and the included
  Codex allowance rate have different multipliers. Unsupported combinations
  show an unknown price.
  Codex records the speed mode only when it is applied or
  changed, so turns before the first change in a session are attributed to
  Standard as a visible assumption unless a timestamped configuration reading
  covers them. [GPT-6.2 prices and speed modes](release-notes/0.1.30.md)
- **A menu bar item** — where the allowance stands without opening the app,
  including a Check for Updates entry in builds that ship the updater.

## Install (macOS, Apple silicon or Intel)

Requires **macOS 14 or later**, on either Apple silicon or Intel. With
[Homebrew](https://brew.sh/) installed, one command selects the correct signed,
notarized app for your Mac:

```bash
brew install --cask adamallcock/tap/tibotattle
```

The app includes its runtime. You do **not** need Node.js, pnpm, or Xcode to
install or use the published app.

Alternatively, choose the **macOS Apple silicon** or **macOS Intel** DMG from
[tibotattle.com](https://tibotattle.com) or the
[TiboTattle releases page](https://github.com/adamallcock/tibotattle/releases).
If you are unsure, **Apple menu → About This Mac** shows either an Apple chip or
an Intel processor. Open the DMG, drag TiboTattle to Applications, and launch it.
When both refer to the same published version, those channels point to the same
architecture-specific Developer ID artifact. In Electron, check for updates in
Settings → About. Native Mac version 0.1.18 uses its retained Sparkle feed to
transition to Electron. A missing website slot is not a release claim—use the
GitHub release page for the exact version and digest. A v1 release manifest may explicitly
leave SBOM or provenance fields `null`; source-to-binary provenance is claimed
only when a trusted hosted workflow generated/finalized and cryptographically
verified the exact final bytes for that specific release. This repository is
the source of truth for the public app and its releases. See the
[user guide](docs/user-guide.md#install-and-first-launch) for first launch,
or the developer section below to build from source.
See [Verify a TiboTattle release](docs/verify-release.md) to check the downloaded
bytes, Apple signature and notarization, and any non-null release-specific
GitHub provenance evidence yourself.

For Windows x64 or Linux x86_64, download the matching signed Windows installer
or Linux AppImage from the [latest release](https://github.com/adamallcock/tibotattle/releases/latest).
See [platform qualification](docs/reference/platform-support.md) for the tested
installation and upgrade paths and their remaining limits.

## Build from source (developers)

These requirements are for development, not installation of the released app.
Repository tooling requires Node.js ≥ 22.13 and
[pnpm](https://pnpm.io) 11. macOS Electron packaging also requires the
supported macOS build host and Xcode command-line tools; the production
candidate procedure is in the [macOS release runbook](docs/runbooks/macos-stable-release-runbook.md).

Install the desktop workspace from the repository root.

```bash
pnpm install --frozen-lockfile
```

To build an unsigned development package, use **Node.js 26.2.0** and a clean
Git checkout. The first command previews the target and output directory.
The second builds and verifies the package.

```bash
npm run package:electron:development -- --dry-run
npm run package:electron:development
```

The build does not launch the app. Follow `DEVELOPMENT-TESTING.txt` in the
reported output directory. For hosted-service or full repository checks,
follow the [additional setup instructions](CONTRIBUTING.md#developer-setup).

For development only, run the local dashboard in an external browser without
building the app:

```bash
npm run product:local
```

then open <http://127.0.0.1:8787>. Electron is the main app and uses this same
dashboard for local collection, Settings and accountless community sharing. A
useful headline usually appears within seconds; the first deep pass over a
large history is bounded, cancellable, and resumable.

## Uninstall

The ordinary Homebrew uninstall removes the app and preserves local state:

```bash
brew uninstall --cask tibotattle
```

The [Homebrew cask](https://github.com/adamallcock/homebrew-tap/blob/main/Casks/tibotattle.rb)
also supports `brew uninstall --cask --zap tibotattle`. This removes the
listed legacy native Mac data and preferences. It leaves the Electron
profile, migration backups, `~/.codex`, Keychain credentials and hosted
history in place. See [local data and uninstall](docs/user-guide.md#privacy-local-data-and-uninstall)
before choosing this option.

## Languages

TiboTattle ships English, Simplified Chinese, and Spanish for its native shell,
local dashboard, and public community/install surface. New users follow a safe
system-language match with English fallback; General settings and the web
header both provide a persisted override. Language choice does not change
regional number/date formatting, event times, or quota/pricing semantics. See
[the localization decision record](docs/decisions/2026-08-03-localization-system.md)
for the provenance and future-locale policy.

## Privacy model

- Local analysis works fully offline. On a new macOS install, the first-run
  disclosure visibly preselects **Start TiboTattle at login**, but TiboTattle
  registers the native Login Item only after the person selects **Continue**
  with that option checked. Settings re-reads the macOS state after a request
  or return from System Settings, and can remove a pending request as well as
  an enabled item. This starts the normal app at login; it does not install a
  daemon, LaunchAgent, privileged helper, or separate background worker.
- Optional macOS allowance notifications are **off by default** and local-only.
  If enabled in **Settings → Notifications**, they are evaluated only after the
  existing foreground refresh receives fresh direct provider quota evidence.
  Stale, inferred, mixed-source, unknown, unobserved, forecast, and
  log-derived state never notifies; turning the same switch off immediately
  stops future alerts and clears only their local pending/dedupe state.
  The current provider receipt supplies a reset schedule but no reset identity,
  so reset alerts are visibly unavailable rather than inferred from time or a
  percentage change.
- The dashboard binds to loopback only. The packaged app's network behavior is
  audited at build time (zero JavaScript and zero native network attempts in
  offline mode).
- **Update local usage** refreshes quota and detailed accounting together,
  reusing a valid generation-bound cache. Startup and frequent automatic quota checks
  stay lightweight; automatic detailed attempts are limited to once per hour.
  Detailed refresh reads more than the selected session folders. It processes
  metadata from the selected Codex `sessions` and `archived_sessions` folders;
  reads `state_5.sqlite` for rollout lineage and `config.toml` for service-tier
  settings; invokes the installed Codex binary's local `app-server` methods
  `account/read`, `account/rateLimits/read`, and `account/usage/read`. Source
  records are processed locally; prompt and response text is not retained in
  derived state.
- Electron's optional community sharing is accountless, pseudonymous and
  content-free. The [accepted sharing policy](docs/decisions/2026-09-04-accountless-sharing-policy.md)
  enables it for identified fresh installations and preserves saved opt-outs.
  Existing installations without a choice receive the policy's visible notices
  before activation. Community and Settings expose the same saved choice.
- The shared dashboard contains no Google/Apple sign-in or legacy social
  controls. Legacy enrollment and **Disconnect this Mac** backend contracts
  remain compatible with their existing consumers. Hosted erasure is a separate
  private owner operation, not an app control; local-only use needs no account.
- Derived artifacts (reports, exports, telemetry) are schema-validated to
  exclude prompts, responses, commands, paths, URLs, and raw identifiers.

The [2026-08-30 deletion-retirement decision](docs/decisions/2026-08-30-self-service-deletion-retirement.md)
is a source contract, not a deployed-service or installed-release claim. It
does not change retention or settle privacy-request obligations; see the
[privacy inventory](docs/reference/local-data-and-privacy.md).

### Private local report artifacts

Historical technical-report artifacts are kept only in
`.usage-monitor/legacy-reports/`, which is ignored by Git and never used as a
public web asset. `npm run migrate:legacy-reports` previews a one-time,
no-overwrite move from the former repository-root layout; add `-- --apply` only
after reviewing its SHA-256 manifest. Existing root files remain a read-only
compatibility fallback until they are explicitly migrated.

## Repository layout

| Path | Contents |
| --- | --- |
| `apps/electron`, `apps/local`, `apps/web` | Desktop app shell, loopback companion server, and browser dashboard |
| [`apps/worker`](apps/worker/README.md) | Cloudflare edge, Worker and Google Cloud origin for the optional hosted service |
| `packages/` | Workspace packages: accounting, quota analysis, telemetry contract, identity core, and i18n |
| `src/` | Product source: `application/`, `platform/`, `export/`, `contribution/`, `reporting/`, `providers/` owners plus compatibility roots |
| `docs/` | Maintained references and runbooks plus retained dated decisions and evidence |
| `local-review/` | Reproducible standalone review artifact tooling |

Despite the name, `local-review/` is committed developer tooling that builds a
reproducible standalone review artifact — no local user data is tracked there.

The hosted community-aggregate service at
[tibotattle.com](https://tibotattle.com) is operated by the maintainer. See the
[current status](docs/current-status.md) and
[production operations](docs/runbooks/production-operations.md) for the observed
deployment and its operating boundaries. Forks must provision their own hosted
resources; the local app never requires the hosted service.

For the complete engineering map of loopback and hosted HTTP routes, native
bridges, child-process protocols, Cloudflare bindings, workspace package APIs,
schemas, and third-party services, see the maintained
[TiboTattle API surface reference](docs/reference/api-surface.md).
Its source-parity check is `npm run docs:api:check`.

## Development

```bash
npm test
```

The selected cross-platform core has an explicit portability lane and a pinned,
network-isolated Linux container:

```bash
pnpm test:portable
pnpm container:portable:build
pnpm container:portable:test
```

These commands are preparation evidence only. The released desktop app has
macOS Apple silicon, macOS Intel, Windows x64 and Linux x64 installers. See the
[current status matrix](docs/current-status.md) for the separate source, native,
installed, release, updater and platform qualification.

For the full product checks, complete the [Worker setup](apps/worker/README.md#validation)
first. Then run the following from the repository root.

```bash
npm run product:check
```

For iteration, run the preflight and the retained native-upgrade transition
contract gate:

```bash
npm run test:preflight
npm run product:macos:transition:test
```

The transition gate prepares the pinned Sparkle tools and tests historical
signed-artifact validation, both incoming appcast paths, and Electron handover
contracts. It does not build the retired native app or qualify an installed
upgrade. Use `npm run test:changed -- --base <revision>` to select known changed
paths; unfamiliar or shared changes run the complete `npm run check` gate.
Both-architecture installed upgrade qualification remains a separate release
gate in the [macOS release runbook](docs/runbooks/macos-stable-release-runbook.md).

`npm run architecture:check` enforces ownership boundaries. Maintained current
references are deliberately split by authority:

- [system architecture](docs/reference/system-architecture.md);
- [local data and privacy](docs/reference/local-data-and-privacy.md);
- [API surface](docs/reference/api-surface.md);
- [CLI commands](docs/reference/cli-reference.md); and
- [production operations](docs/runbooks/production-operations.md).

Contributions are welcome—see [CONTRIBUTING.md](CONTRIBUTING.md) for the
workflow and gates. For help, start with [SUPPORT.md](SUPPORT.md); report
vulnerabilities privately as described in [SECURITY.md](SECURITY.md).

## Status

TiboTattle publishes desktop installers for macOS, Windows x64 and Linux x64,
with an operational optional hosted service. The current published version and
user-facing history are listed in the [changelog](CHANGELOG.md) and on the
[GitHub Releases page](https://github.com/adamallcock/tibotattle/releases).
[Version 0.1.36](release-notes/0.1.36.md) lets later days sync when an
older contribution needs review. It also restores eligible first-turn speed
measurements on a detailed refresh. It preserves your sharing choice.

Signed model and price updates began in [0.1.34](release-notes/0.1.34.md).
Compatible catalog changes arrive without another app upgrade. The app counts
usage even when the price is unknown. When a price arrives, TiboTattle applies
the rate in effect at the time of each event.

If a model name is missing, choose **Update local usage** on the device
that recorded the usage. TiboTattle can recover the name from retained
Codex logs. It cannot infer a name from `unknown` alone.
[Local index upgrade and sharing of model names](release-notes/0.1.33.md)

The stable app checks for updates to the catalog after startup and about
every six hours, even with sharing off. Offline, it uses the last catalog
it verified or the built-in one.
[What the request sends](docs/reference/local-data-and-privacy.md#model-and-price-checks) ·
[Catalog publication](docs/runbooks/2026-12-20-catalog-publication.md) ·
[Hosted review](docs/runbooks/2026-12-21-hosted-catalog-activation.md)

TiboTattle is not a provider-authoritative billing dashboard: quota estimates
carry explicit uncertainty, and unknown models or tiers remain explicit rather
than silently defaulted. The maintained [current status matrix](docs/current-status.md)
records source, live-service, installed-artifact, public-release, updater, and
platform qualification separately.

## License

[MIT](LICENSE)
