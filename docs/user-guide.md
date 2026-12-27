---
title: User guide
date: 2026-10-09
type: guide
status: maintained
---

# TiboTattle user guide

TiboTattle is a local-first desktop application for understanding AI-tool usage,
cost, quota windows, and trends. Local analysis works without an account and
keeps session content on your device. Optional community contribution is a separate,
content-free, consented feature.

See [platform support](./reference/platform-support.md) for the current macOS,
Windows x64 and Linux x86_64 distribution matrix and its qualification limits.
Choose the artifact for your platform from the published release manifest.
The Mac installation steps below apply to macOS 14 or later on Apple silicon
and Intel.

## Install and first launch

With [Homebrew](https://brew.sh/) installed, use the same command on either Mac
architecture; the cask selects the matching signed, notarized installer:

```bash
brew install --cask adamallcock/tap/tibotattle
```

Alternatively, choose the Apple silicon or Intel download at
[tibotattle.com](https://tibotattle.com/#download) or the
[latest GitHub release](https://github.com/adamallcock/tibotattle/releases/latest).
**Apple menu → About This Mac** shows whether your Mac has an Apple chip or an
Intel processor. Open the matching DMG and drag TiboTattle to Applications.
For checksum and artifact checks, follow [verify-release.md](./verify-release.md).

Launch TiboTattle from Applications. The app bundles its runtime; Node.js, pnpm,
and Xcode are needed only for development, not for installing or using the app.

On first launch, the app explains which local sources it may inspect. Those are
the selected OpenAI Codex session and archived-session directories, the Codex
state database, display-name index and local configuration, and content-free account, quota, and
usage projections from the installed Codex app-server. The shipping refresh
does not read Claude or Gemini sources. TiboTattle derives usage/accounting
metadata; it does not upload prompts, responses, commands, filenames,
credentials, or raw session content.

The first index can take time on a large history. Keep the app open until the
foreground progress completes. Loading, unavailable, stale, or unattributed
states are meaningful; TiboTattle does not replace missing evidence with zero.

## Reading the dashboard

Overview shows one glass fuel tank for each observed allowance. Five-hour vessels
are visually narrower (40% of standard width); this styling is not a measured
capacity ratio. GPT-5.3 Codex Spark uses its shared model name and icon.
Liquid motion is illustrative: the level stays at the observed percentage. Only
a matching fresh forecast drives the outlet; greater pace produces more flow,
with amber or red overflow for excessive pace. Overflow is a pace cue, not wasted
quota. A discreet pause icon in the forecast header stops both tank and forecast-bar
motion. The control is hidden when all tanks are stale, empty or unavailable.
The system reduced-motion preference is respected silently and hides the motion control.
The forecast bar has a subtle moving sheen; its extent and time markers do not
move with the animation. Offscreen tanks stop animating. Unavailable capacity retains its text
state and stale observations have no animated flow. The fill
and percentage both represent remaining capacity. A single current Codex weekly
forecast appears beneath the tanks when usable pacing evidence exists. Otherwise,
a waiting panel explains that fresh or sufficient allowance evidence is needed;
it does not display a guessed rate or run-out time. Choosing a historical plan
on the Allowance Value page does not change that current forecast.

The forecast names its pace assessment, estimated run-out, reset countdown and
any time without allowance. Its timeline represents time until reset, not quota
percentage. Countdown labels use days and hours (less than an hour stays explicit).
Hover, focus or tap an underlined time for the exact timestamp and time zone.
Expand **Forecast basis and assumptions** for observation coverage, overall and
active rates, and the uninterrupted-use estimate. Unknown amounts have no fill;
stale or earlier observations retain their evidence qualifiers.


- **Overview and trends** summarize locally derived activity and quota evidence.
- **Usage and costs** use the repository’s accounting/pricing contracts. A cost
  estimate is not a provider bill.
- **Quota or allowance views** use provider-reported observations where
  available. Unknown plan, reset, or coverage stays explicit.
- **Source coverage** tells you which local inputs were available. A missing
  source is not “no usage.”

Display windows do not delete older local history. The dashboard may show a
shorter horizon while the local index retains the evidence needed for replay,
corrections, and longer-term views.

Historical model identification and pricing updates require a completed main
**Refresh**. Desktop startup requests this refresh once local analysis is
allowed. Retained session and archived-session logs let the app identify
GPT-6.2 Astra and GPT-6.2 Sol in records first read by 0.1.29, preserving
their token totals. The same recovery applies to earlier models. An exact stored
model identity can also be repriced from sufficient preserved token, context
and time evidence. If a record's model became `unknown` and its original log is
gone, the app cannot safely reconstruct that identity; missing evidence and
unsupported historical prices remain explicit. These are local analysis
updates. A repaired model identity does not automatically replace an already
accepted hosted contribution; hosted synchronization requires a compatible
correction contract. Choose **Update local usage** to look again for model
names in logs that still exist. When an old record says only `unknown` and its
log has gone, the app has no name to recover.

The app now keeps model names of up to 64 letters (A–Z or a–z), digits,
periods, underscores, colons and hyphens. With sharing enabled, usage from
the first eligible UTC day includes these names in plain text, even for
custom deployments and models awaiting review. That day normally starts at
the next UTC midnight after upgrade, and always follows the latest usage or
quota day already indexed. Earlier usage keeps reviewed labels or `unknown`.
Names outside the allowed format or blocked by privacy checks are shared
as `unrecognized`. Only reviewed names appear in public model breakdowns.

### Model catalog and pricing

After you install a version with catalog updates, the desktop app can learn
new Codex names and API prices without another download of the app. It checks
for signed data after startup and about every six hours, even with sharing
off. The [network details](reference/local-data-and-privacy.md#model-and-price-checks)
explain what the service sees. Offline, the app keeps using the last verified
catalog or its built-in copy.

Look for **Model catalog and pricing** on the usage dashboard to see the
source, the last check and any missing price coverage. A model can have a
reviewed name before it has a price. A later price or correction can change
historical API estimates for events in its effective window. The app keeps
your token counts and sharing choices unchanged. Subscription allowances
and provider bills are separate from these estimates.

For GPT-6.2 Astra and GPT-6.2 Sol, the API-equivalent Ultrafast price uses
the date of the activity. It is 3× Standard through February 28, 2027,
Pacific time, and 6× beginning March 1. Included Codex allowance uses 6×
for Ultrafast in both periods. Choose **Ultrafast** in Model performance to
see that speed. A turn marked **Ultra** describes its reasoning effort and
can occur at a different speed. [API prices](https://developers.openai.com/api/docs/pricing) ·
[Codex speed multipliers](https://learn.chatgpt.com/docs/pricing#speed-multipliers)

Explicitly identified auto-review usage from October 6, 2026 (UTC) appears
separately from the main Codex allowance after a completed detailed refresh.
Its `$0.00*` value describes the main-allowance charge; recorded tokens and
API-price evidence remain available. Earlier usage keeps its previous
treatment, missing metadata remains unknown, and Spark retains its own
measured allowance and timeline.

When local history contains more than one plan, **Allowance** separates the
plans instead of averaging Plus and Pro reset estimates together. The plan
selector keeps the headline, history, range, pace and share card on the same
selected population. The newest observed plan is selected even if it does not
yet have enough usable evidence; older-plan estimates remain selectable rather
than being presented as the current plan's allowance.

The allowance history automatically draws a **Robust LOWESS** trend alongside
its all-data median reference, raw dots and slope-agreement ranges. It uses only
the selected plan and visible, filtered reset estimates. The social share graph
uses exactly the same fitted values, gaps, axes and date range; saving or copying
the image needs no separate trend setting. The headline remains the all-data
median. LOWESS is not a confidence interval or proof that the
provider changed a limit.

LOWESS requires six distinct reset timestamps spanning 14 days. Gaps longer
than 28 days interrupt fitting, and ambiguous duplicate timestamps are excluded
from the fit. Above 250 visible resets, select a shorter range to enable fitting.
Both graphs explicitly label insufficient evidence and preserve raw estimates
instead of extrapolating through unsupported history.
The Allowance window control defaults to **7-day** whenever seven-day evidence
is available. Choose **5-hour** to replace the headline, history graph and reset
table with the selected plan's five-hour capacity history. Pace forecasts and
share cards remain seven-day-only. A grey five-hour choice is an evidence state,
not a timer: run **Update local usage** so the detailed refresh can rebuild the
local accounting cache. The choice becomes available only when that retained
history contains a plan-specific five-hour reset with enough observed quota
movement to fit; missing evidence is never presented as zero.

**Save image** exports the share card as a PNG named with the local save time,
such as `2026-09-28-19-15-tibotattle-results.png`. Desktop builds confirm the
completed save in Downloads and offer **Open image** in the default app. A
second save within the same minute receives a numeric suffix. In a browser,
the destination follows that browser's download settings.

These historical estimates are conditional on the locally observed plan, not
proof of which provider account generated every token. Known plan switches and
ambiguous boundary quantities are excluded narrowly; coherent older history is
still useful. **Usage and costs** continues to retain all-plan accounting totals.
The current client/source contract uses a Pro 10x-equivalent weekly basis for
the Aggregate and By model community views. The deployed public website still
uses the older Pro 20x-equivalent reference as of October 9, 2026; its migration
is separate from this client release. See [current status](./current-status.md)
for the observed publication boundary. By plan charts each plan's own weekly
API-price value on its own scale;
the card shows that value first and the Pro 10x equivalent underneath. The
plan value is the reference estimate divided by 1 for Pro 10x, 2 for Pro 5x,
0.4 for Pro Max 25x, or 10 for Plus. The Pro Max 25x factor assumes the
same Plus baseline as the existing tiers and awaits provider confirmation.
The Pro 10x rename retains the existing Pro history; it does not start a new
account or discard earlier evidence.
This is an estimated API value, not the subscription price, and does not authorize
mixing personal Plus and Pro allowance histories.

Switching and cache-drop overheads estimate the API-equivalent premium in
observed comparisons, not a proven cause or a bill. A labelled covered subtotal
includes only comparisons with usable ordering and prices. Sessions whose
request order cannot be proven, and comparisons without prices, remain excluded
and disclosed; that subtotal is not the whole-period total or a percentage of
your allowance. A subtotal with no priceable comparisons stays unavailable,
not a zero-valued placeholder.

The **Did the cache carry over?** memory matrix compares follow-up turns with
unchanged model and settings across nine time gaps, ending at **24h+**. The
percentage above each column is the share that reused more than half of the
previous cached input; **n** is the number of checked follow-ups. Light counts
use one shared count scale, with partly filled lights for remainders. Hover,
tap, or use the arrow keys to inspect percentages, counts, lost reuse and
Standard API-equivalent estimates. The model picker filters complete comparison
aggregates and retains your choice when the reporting period changes. Missing
model breakdowns and periods without eligible follow-ups remain explicit;
zero eligible follow-ups does not mean a 0% cache reuse rate.

The **Thread name** column in both recent cache-drop tables opens the associated
Codex thread. A worker row shows a parent-name link and a separate bracketed
subworker link. Hover a link for the local event time; keyboard users receive
the same time in its accessible description. If a name is missing, the link
uses a shortened thread ID. If attribution cannot be proven, it stays unlinked.
Names are looked up locally and are not included in reports, share cards,
diagnostics, or community contributions.

## Shared reporting period

The app header's **Reporting period** control offers **24hr**, **7d**,
**30d**, and **All**. Your selection persists across pages and restarts.
Hover over or open the adjacent information control to see the exact dates.
The start and end dates come from the selected accounting
snapshot and apply to historical charts, usage totals, model performance, and
Projects & threads. If matching accounting evidence is unavailable, the page says
so instead of choosing a different period. All available history describes the
evidence retained locally; coverage and indexing notices still qualify it.

Current allowance readings and Community sharing preferences are unaffected.
The Allowance headline remains the median of its full qualifying plan population;
the reporting period filters its history chart. Plan, allowance-window, model,
grouping, chart zoom, and minimum-span controls remain beside the data they affect.
Updating local usage can advance the displayed reporting dates when a new
accounting snapshot becomes available.

## Model performance

Open **Model performance** from the dashboard sidebar, then choose a model
and use the shared **Reporting period** above the page. The 0.1.24 desktop
release includes this page, including on Windows x64. Local timing analysis is
separate from activation of optional hosted performance telemetry.

Daily and weekly performance bins default to the **System time zone**. Use the
**System time zone / UTC** control to switch the calendar used for grouping and
chart labels; the selected zone is shown beside the median caption. This
preference is saved locally and is independent of interface language. Switching
zones recalculates bins from individual measurements, not from daily medians.
The shared rolling reporting window remains unchanged, so its first and last
calendar bins can be partial. In Asia/Shanghai, a local day begins at midnight;
in UTC mode it begins at 08:00 Beijing time. Community daily aggregates retain
their UTC calendar.

The page starts in **Standard** mode. Use the **Standard / Fast / Ultrafast** controls to show
only the selected mode; counts, medians, bands and both charts use that same
population. The choice lasts while the page is mounted, including period/model
changes and refreshes. Fast and Ultrafast can have few or no observations. Hollow points
have fewer than five measured turns, and those bins have no percentile bands.
Unknown or mixed modes are excluded from all three views, with their excluded turn
count shown. Older saved measurements without mode evidence stay unclassified.
Classification applies to each completed turn, not an entire conversation:
changing model or speed between turns does not exclude the other turns.
The excluded count covers all recognized models in the selected reporting
window. An initial speed declaration recorded after a turn starts can still
classify that turn when same-thread evidence establishes that it preceded the
first output. Earlier, unreadable or unattributed output prevents that inference,
even when a later timing record looks valid. A genuine mid-turn change or missing
evidence remains excluded. Replaying retained history can correct an earlier speed
classification while preserving the turn's independently measured timing.

After the initial dashboard loads, the app prepares all four shared reporting
periods in Standard, Fast and Ultrafast in the background. Once ready, opening the
page or switching either control displays its cached result immediately while
checking for updates. A first history scan may still show progress until its
measurements are ready. Browser results stay in memory only; restarting the app
starts a fresh page cache. Speculative requests pause while the app document is
hidden.

Accountless performance sharing rechecks its protected sharing preference and
current hosted grant when the desktop restarts or that preference changes. A
current grant can resume an earlier authorization or response-version rejection
while preserving acknowledged upload progress. Ordinary polling does not retry
a terminal rejection. Recorded opt-outs and invalid measurements remain
protected; local Model performance analysis is independent of hosted sharing.

**Output speed** includes response-timed measurements plus eligible tool-free
turn estimates from older logs. Each turn contributes once: covered response
windows take precedence; otherwise a completed, single-response turn without
tools may use reconciled output tokens divided by its full duration. These
fallback estimates include initial waiting and can be lower than response-timed
speed. The chart identifies how many measurements use each method; its medians
and bands summarize the combined population. Reasoning tokens are included once.
**First-token latency** uses independently available turn timing, so its sample
count can be larger. Missing evidence remains unavailable, never zero.

The plots show daily or weekly medians and percentile bands where enough
observations exist.

Sweep horizontally anywhere in a chart to inspect the same date across the charts.
Use arrow keys after focusing a chart point, or Escape to dismiss the tooltip.
Empty dates explicitly show no measurements. Expand **About these measurements**
for interpretation and coverage.

These diagnostics cover Codex files on this device across accounts. Tool waits
are excluded from matched output windows, but the estimate is not a provider
benchmark or a billing measure. All reasoning efforts remain included. Opening
the page collects timing in bounded background passes; saved data can appear
before collection finishes. An explicitly requested history pass finishes even after leaving the page;
once complete, the worker stops after its idle lease expires. Later visits resume
from saved checkpoints. Timing failures do not block usage accounting.

## Customize the menu bar and popup

The 0.1.24 desktop release includes tray customization.
Open **Customize menu bar…** from the native popup's More menu or General
Settings. Electron's Settings includes the corresponding **Menu bar** or
**Tray** controls and the popup opens the same page.

Choose 5-hour remaining, 7-day remaining, both, or icon only. The `5h` and `7d`
labels keep the windows distinguishable. Single-window meters follow that
window; both and icon-only modes let you choose the meter's window. A plain
app icon and a two-meter option are also available. With two meters, the top
is 5-hour and the bottom is 7-day. Unknown evidence is outlined, not zero.

For one window, you can show remaining allowance, reset time, or both. Reset
format is shared with the popup: countdown or local clock time. Both-window
mode keeps just the two remaining percentages to limit width. Windows and
Linux use their supported icon, tooltip and popup surfaces rather than macOS
text beside the icon; this does not change their platform qualification status.

Show, hide and reorder Allowances, Weekly pace, Local usage and Cache reuse.
Select a 7-day or 30-day popup history range, comfortable or compact spacing,
and which totals to display: tokens, API-equivalent cost and usage changes.
You can hide the usage chart; keep either a chart or a total when Local usage
is enabled. The header, status and essential actions always remain available.

Cache reuse uses the dashboard's comparable-follow-up denominator: the share
that reused more than half of the previous cached input. It is not the share
of all tokens that were cached. No comparable follow-ups produces an explicit
empty state. Incomplete coverage and retained historical data remain labeled.
API-equivalent cost is a reference estimate, not a subscription charge.

**Emphasize low allowance** is an optional visual cue, off by default. It starts
at 10% remaining, clears after recovery to 12%, and never sends a notification
or changes the selected metric. Stale or reset evidence clears that cue.

Changes apply immediately and survive relaunch. The preview uses labeled
example data, including missing and stale states. **Undo** reverses the last
customization; **Restore defaults** resets only tray preferences. Existing
users retain their prior primary-window behavior until they choose a preset.
New installations default to 7-day remaining with a 7-day meter.

Refreshing preserves valid values while they remain current. An unavailable
window shows a dash in its own slot and never borrows the other window's value.
Changing presentation does not change collection, notifications, contribution,
or dashboard filters. A save failure leaves the previous selection in use;
settings written by a newer app are preserved rather than overwritten.

## Projects and threads (development build)

The development branch includes **Projects & threads** in the dashboard sidebar.
Expand a repository to see named tasks and their grouped subworkers, then expand
a task for model and contributor details. Worktrees share a repository group;
folders with no identifiable repository appear under **Non-project tasks**.
Missing source context remains **Unassigned**.

Open **Projects & threads** in the dashboard sidebar, or choose
**View → Projects and Threads** in the Electron desktop app.

Search by project or task name, including subworker names, or paste a complete
thread ID or Codex link. Name search covers the full report before pagination.
A matching subworker brings back its task family; a matching project includes
all its tasks. Search result rows show matching work, while summary totals,
token mix and share denominators retain the selected period/model scope.
Results update as you type after two characters and a short pause (300 ms).
Deleting the text or shortening it below two characters restores the project
list automatically. Names and search terms stay local.

Small bars beside token and cost shares show their relative size. Token mix uses
two rows: input tokens split into cached, uncached and any recorded cache writes;
output tokens split into output text and reasoning. Output text excludes reasoning.
Each row shows its recorded total, with percentages calculated within that row.
Combined output stays separate when no split was recorded, and rows without
positive recorded counts are omitted. Numeric labels remain available alongside
the graphics. Model rows reuse the app's decorative icons.

Choose a period and model to compare token and API-equivalent shares. These are
estimates of recorded usage, not subscription charges or quota shares. Omitted
cache-write counts use the explicitly approved zero assumption when the remaining
input counters support it; **Includes assumed counts** distinguishes them from
observed values. Other missing counts remain labelled partial.

**Refresh report** updates this view from the existing local index. Use the app's
main **Refresh** to collect new usage first. Each report displays its as-of time
and the shared reporting bounds. Opening another section preserves the selection.
A period switch with the same accounting end bound displays its prepared figures
while validating the report lease. An expired lease or a new accounting bound
requires a new report for those exact dates.
While Projects & threads is visible, a lightweight keep-alive preserves its
cached report without recalculating usage. Reports may be released after five
minutes away from the page; returning automatically rebuilds an expired report.
A fresh refresh can still require accounting work when the underlying cache
is no longer valid.

The app prepares this page and its standard periods after the initial dashboard
loads, using the same accounting snapshot. A warmed report displays immediately
on the first visit or a period switch; drill-down controls wait for
its report to be validated. Changing filters or refreshing the report discards
incompatible warmed results. Preloading does not collect logs or repeat the
underlying accounting calculation.

Projects & threads is included in the 0.1.24 desktop release. See
[platform support](./reference/platform-support.md) for installed qualification
and its remaining limits.

## Refresh, progress, and recovery

Use **Refresh** to update quota, retained history,
and detailed Usage-and-costs and Trends evidence together. A valid
generation-bound accounting cache is reused; a changed generation is
recalculated. There is no separate detailed-accounting button. The app keeps
verified prior figures visible, with their current freshness state, while work
is in progress. If another refresh is already running, the shared controller
keeps that single operation authoritative. Desktop controls follow its progress;
the browser shows an informational notice without starting a second operation.

Startup and frequent automatic quota checks stay light. While the app remains
open it may make one automatic detailed attempt after an hour. Failed,
cancelled, and interrupted detailed attempts count toward that hour so they do
not become a retry loop. After an already-running quick quota check finishes,
you can choose Refresh again to request detailed work.

In the Electron app, the shell pauses its one-shot schedule only after the
dashboard's local request has been accepted. The dashboard then sends a
content-free heartbeat while that exact quick or detailed pass is active. A
missing heartbeat recovers quickly; an independent 243-minute limit releases
even a continuously renewed pass after the dashboard's 241-minute polling
window. Replacing the dashboard also releases the reservation. Recovery rearms
one timer from the latest saved interval and never starts a second companion
operation while the first remains authoritative.

The Overview timestamp and the menu-bar popup calculate observation age from
the same recorded timestamp and current clock. An open window therefore changes
to stale, qualifies its allowance values, and removes the current pacing claim
without waiting for another response. If a completed dashboard operation still
has an Electron reservation, the freshness card says automatic refresh is
waiting for safety recovery. **Show diagnostics** runs a content-free doctor
with app state, settings categories, timer/watchdog state, and local crash-capture
status. It never includes the lease value, paths, accounts, credentials, session
content, or a native crash dump. You can review and copy the report or prepare
an editable GitHub support issue. On macOS, local crash capture is a separate
off-by-default choice that takes effect after restart. See [support](../SUPPORT.md)
before sharing a native report. If the app will not open, the source checkout's
independent macOS crash doctor can inspect Apple reports without launching it;
the support page gives the exact command, a more detailed `--verbose` mode, and
an explicitly requested local export for private evidence review.

Trends shows three linked views: **Allowance and activity**, the **three-hour
observed versus calculated comparison**, and **Cumulative drift**. The first
view keeps remaining percentage separate from API-price-equivalent activity.
Warm and cool fills in the comparison show movement above and below the
estimate; the signed difference has its own strip. Cycle drift uses the existing
cycle anchor calculation, not a sum of overlapping three-hour windows.

Hover or tap a chart, or use the history slider, to inspect a shared time across
all views. **Play history** advances that cursor; **Latest** returns to the end
of the displayed range. The bright daytime and moonlit nighttime Horizon follows
local clock time, not astronomical sunrise or sunset. Replay stops when the page
is hidden and is omitted when reduced motion is enabled. The slider and exact
sample timestamps remain available. Range and zoom controls move the views
together; detailed comparison assumptions and exact evidence remain expandable.

The Horizon readouts show allowance remaining at the selected time and a
three-hour moving average of recorded API-equivalent usage per hour. The spending
rate uses completed usage buckets, independently of whether allowance observations
can be compared. It updates at fifteen-minute boundaries for the selected plan.
The caption names the actual averaging window, which shortens after a coverage
break. Quiet time within known coverage lowers the average, reaching $0 after
three hours without recorded activity. Missing pricing or coverage displays a
dash; the rate does not extend beyond the recorded usage history. Allowance
readings also become unavailable when stale. These amounts are API equivalents,
not subscription charges.

Reset markers distinguish scheduled resets, banked resets, unknown types,
and account-level credit grants or expiry when that evidence is available.
Select a marker to inspect it; nearby events share a numbered marker with every
event listed. Interval observations show both interval ends; scheduled and
provider timestamps retain their precision. Markers use the companion’s existing
reset classifications: schedule updates and comparison recovery points do not
add extra resets. Credit grants and expiries have a separate count; a mixed group
uses an ellipsis instead of a combined reset count. An unknown type means the
evidence does not establish the reset mechanism.
Plan-incompatible allowance events stay excluded.

**When usage and allowance disagree** lists sustained divergence periods as compact
rows ranked by their largest signed percentage-point gap. The gap accumulates from the cycle comparison
anchor, not just within the listed period. **View on charts** focuses all views
on that period. **Models & speeds** shows the recorded activity behind the period;
it helps investigate a mismatch but cannot establish its cause. Failed lookups
have a **Retry breakdown** action, and a failed update preserves and labels the
previous successful result.

The exact-window table names the measured span and explains each comparison.
**Comparable** means measured and estimated values cover the same allowance cycle,
not that the values agree. Missing or stale readings, reset or allowance changes,
unavailable pricing, backwards readings and exhausted allowance each have a
specific explanation. Unknown quality stays unknown. Differences are percentage
points of allowance: falling from 60% to 50% remaining is 10 pp used.

Trends compares the selected plan's compatible usage and quota history. Earlier
history on another plan does not disable a usable current-plan fit, and it is
not borrowed into that fit. Ambiguous intervals and plan transitions remain
gaps. Unresolved speed uses the labelled Standard scenario, without pretending
that Standard speed was observed. During refresh, its last compatible plan-specific
history stays visible with the retained calibration. Expanded model/speed details
for unchanged periods stay open and keep their last successful result while
updated details load; temporary lookup failures do not erase that result.

Do not repeatedly relaunch during a detailed pass; that can make progress appear
to restart even when source data is intact.

During an explicit or hourly detailed pass, **Calculating accounting…** means
the app is calculating and preparing the updated dashboard. It replaces the
file counter: a small number of changed files does not mean all the unchanged
files are being read again. Only the terminal refresh status establishes
completion.

If the dashboard stays blank or reports a schema/index error:

1. Record the exact message and app version.
2. Quit and reopen once, then allow a complete refresh.
3. Do not delete Application Support, the unified index, source histories, or
   Keychain items as a troubleshooting shortcut.
4. Follow [SUPPORT.md](../SUPPORT.md) and share only sanitized diagnostics.

If the report is visible but the Overview, Usage, Trends, and Community sidebar
has disappeared, use the narrowly scoped
[collapsed-sidebar rescue](./runbooks/sidebar-stranded-collapsed-rescue.md).
That procedure resets only the persisted window geometry for published 0.1.16
and earlier builds; it does not remove usage history, credentials, or settings.

Maintainers use the preservation-first
[unified-index recovery runbook](./runbooks/unified-index-recovery.md). Recovery
is performed against a copy before replacing durable state.

### Secure upgrade

If Electron cannot read a preserved legacy credential, startup can stop with
**Unable to prepare secure storage** and support code
`SECURE_STORAGE_MIGRATION_REQUIRED`. The credential remains preserved. Choose
**Quit** and follow [SUPPORT.md](../SUPPORT.md) with the support code. Do not
delete or reset Keychain items or TiboTattle data.

The current Electron app has no self-service credential migration or approval
control. **Retry** repeats the silent readiness check; it does not migrate the
credential. The [native migration decision](./decisions/2026-08-31-silent-keychain-migration.md)
records the older AppKit app's approval flow, not a Settings control available
in the current Electron app.

## Optional community contribution

Electron uses accountless, content-free sharing under the
[accepted sharing policy](./decisions/2026-09-04-accountless-sharing-policy.md).
Identified fresh installations default on. Existing saved choices are preserved;
existing installations without a choice receive three visible notices before
activation. Community and Settings display the same persisted sharing choice
and current upload status. Contributions are pseudonymous and omit session
content; pseudonymous does not mean anonymous. Local analysis remains available
when sharing is off or uploads are unavailable.

The shared dashboard no longer presents Google/Apple sign-in, legacy field
review, consent, pairing or device-disconnect controls. Their backend contracts
remain available to legacy clients. Successful collection, upload and aggregate
publication are separate states. A history hold can occur when older evidence
cannot be safely matched. A compatible service and app can continue with
verified later days while the earlier history remains held. The sharing status
shows how many days are pending. While the app is open, it checks once
promptly after a new conflict and checks again on the ordinary schedule or
after indexing new usage. If the service asks the app to wait, it waits
before trying again. A lost reply can leave the status pending while the
app checks whether the service accepted the days. Keep the displayed
status or sanitized error if support is needed.

### Stop sharing from this Mac

Turn off **Share usage measurements** in Community to stop future accountless
uploads and save your choice across restart. You can also reach Community through
**Settings… → Data & privacy → Community sharing → Manage sharing**. This
preserves accepted hosted history, local analysis and the existing enrollment.

Older clients may offer **Disconnect this Mac** with a confirmation. It revokes
this Mac's hosted contribution authority, clears its local device credential
and binding, and pauses delivery. It preserves previously contributed hosted
history, other devices, and local analysis. Signing out only ends the browser
session; it is not device disconnect.

Self-service hosted deletion is retired under the
[2026-08-30 source decision](./decisions/2026-08-30-self-service-deletion-retirement.md).
Private hosted erasure is a separate maintainer operation, not a dashboard
control. See [support and privacy-request boundaries](../SUPPORT.md#hosted-history-and-privacy-requests).
This documents the source change, not a deployed-service or installed-release
update; an older app may still show an old deletion control. A failed request
is not evidence that any history was erased.

## Privacy, local data, and uninstall

The exact maintained inventory of local reads, local stores, Keychain use,
network destinations, hosted retention, deletion, and uninstall residue is in
[local-data-and-privacy.md](./reference/local-data-and-privacy.md). The public
privacy notice is at `https://tibotattle.com/privacy.html`.

Uninstalling the app bundle does not imply that accumulated local indexes,
preferences, logs, or Keychain items were erased. That separation prevents an
ordinary application replacement from destroying history. Use documented
local erase, identity-reset, sharing and legacy device-disconnect controls only for their
separate effects. None erases hosted history; private owner erasure is separate.
Follow the support guide for intentional cleanup and never remove broad
Application Support or Keychain locations blindly.

## Updates and help

In Electron, check for updates in **Settings → About**. An installed native Mac
0.1.18 app can use **Check for Updates** on its retained signed Sparkle feed to
transition to Electron on Apple silicon or Intel.
A temporary network failure should leave the installed app usable; it does not
prove an update exists or failed to
publish. Verify the current release independently if an update looks stale.

A known 0.1.28 upgrade limitation affects 0.1.26 installations with saved
history but no remaining Codex logs: the history view can be unavailable because
the stored index is not migrated. Keep the existing app data when reporting
this. See the [macOS qualification details](./reference/platform-support.md#macos).

For bugs, diagnostics, privacy questions, and security reporting, start at
[SUPPORT.md](../SUPPORT.md). Security-sensitive reports follow
[SECURITY.md](../SECURITY.md). Do not attach raw session files, databases,
credentials, account identifiers, or private screenshots to a public issue.
