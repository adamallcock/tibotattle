import assert from "node:assert/strict";
import { test } from "node:test";
import { readFile } from "node:fs/promises";
import { publicAllowanceFixture } from "./fixtures/public-allowance.js";

import {
  COMMUNITY_DAILY_CACHE_SCHEMA_IDENTITY,
  COMMUNITY_DAILY_READ_SCHEMA_VERSION,
  COMMUNITY_DAILY_WINDOW_DAYS,
  COMMUNITY_MODEL_PERFORMANCE_PERIODS,
  COMMUNITY_MODEL_PERFORMANCE_SCHEMA_VERSION,
  COMMUNITY_MODEL_PERFORMANCE_SPEED_MODES,
  COMMUNITY_SNAPSHOT_SCHEMA_VERSION,
  PublicCommunityClient,
  communityDailyWindow,
  normalizeCommunityDailySeries,
  normalizeCommunityModelPerformance,
  projectCommunityDailyPayloadForCache,
  normalizeCommunitySnapshot,
} from "../public/community-data.js";
import {
  REVIEWED_MODEL_CATALOG,
  REVIEWED_MODEL_CATALOG_VERSION,
} from "../public/model-catalog.generated.js";
import {
  buildCommunityAllowanceChartModel,
  buildCommunityDailyChartModel,
  communityDailyColumnFormatter,
  renderCommunityAllowanceSection,
  renderCommunityDailySeries,
} from "../public/community-view.js";
import { SUPPORTED_LOCALES, translate } from "../public/localization.js";
import {
  HOMEBREW_INSTALL_COMMAND,
  copyInstallerChecksum,
  copyHomebrewInstallCommand,
  detectPublicPlatform,
  resolveInitialPublicPlatform,
  renderPublicInstallerJourney,
  wirePublicPlatformSelector,
  selectCommunityAllowancePayload,
} from "../public/community.js";
import {
  compactMacOSVersion,
  configuredInstallerRelease,
  formatInstallerSize,
  renderInstallerAssurance,
  renderInstallerJourney,
} from "../public/install-cta.js";
import { exampleModelSpeeds } from "../public/feature-insights.js";
import { mountModelPerformance } from "../public/model-performance.js";

const SITE_HTML = new URL("../public/community.html", import.meta.url);
const SITE_SOURCE = new URL("../public/community.js", import.meta.url);
const DOCS_HTML = new URL("../public/docs.html", import.meta.url);
const VERIFY_RELEASE = new URL("../../../docs/verify-release.md", import.meta.url);
const PRIVACY_HTML = new URL("../public/privacy.html", import.meta.url);
const APP_HTML = new URL("../public/index.html", import.meta.url);
const APP_SOURCE = new URL("../public/app.js", import.meta.url);
const COMMUNITY_DATA_SOURCE = new URL("../public/community-data.js", import.meta.url);

/**
 * The smallest element shape the two shared renderers actually use. Keeping it
 * this small makes it obvious that the renderers touch nothing else, and lets
 * these assertions exercise real rendering rather than matching source text.
 */
class FakeElement {
  constructor(tag) {
    this.tag = tag;
    this.children = [];
    this.attributes = new Map();
    this.dataset = {};
    this.className = "";
    this.textContent = "";
    this.hidden = false;
  }

  append(...nodes) {
    this.children.push(...nodes);
  }

  replaceChildren(...nodes) {
    this.children = nodes;
  }

  setAttribute(name, value) {
    this.attributes.set(name, value);
  }

  removeAttribute(name) {
    this.attributes.delete(name);
    if (name === "href") delete this.href;
  }

  get text() {
    return [this.textContent, ...this.children.map((child) => child.text)]
      .filter((value) => value !== "")
      .join(" ");
  }

  descendants() {
    return this.children.flatMap((child) => [child, ...child.descendants()]);
  }
}

function fakeDocument(metaContent = {}) {
  const byId = new Map();
  return {
    documentElement: { lang: "en-US" },
    createElement(tag) {
      return new FakeElement(tag);
    },
    createElementNS(namespace, tag) {
      return new FakeElement(tag);
    },
    querySelector(selector) {
      const meta = selector.match(/^meta\[name="([^"]+)"\]$/u);
      if (meta) {
        const content = metaContent[meta[1]];
        return content === undefined
          ? null
          : { getAttribute: () => content };
      }
      const id = selector.match(/^#([\w-]+)$/u);
      if (!id) throw new Error(`unexpected selector: ${selector}`);
      if (!byId.has(id[1])) byId.set(id[1], new FakeElement("div"));
      return byId.get(id[1]);
    },
    byId,
  };
}

function openingTagForId(html, id) {
  const match = html.match(new RegExp(`<[^>]+\\bid="${id}"[^>]*>`, "u"));
  assert.ok(match, `${id} has an opening tag`);
  return match[0];
}

class FakePlatformNode {
  constructor({ dataset = {}, hidden = false } = {}) {
    this.attributes = new Map();
    this.dataset = { ...dataset };
    this.hidden = hidden;
    this.focusCount = 0;
    this.listeners = new Map();
  }

  addEventListener(type, listener) {
    this.listeners.set(type, listener);
  }

  dispatch(type, event) {
    this.listeners.get(type)?.(event);
  }

  setAttribute(name, value) {
    this.attributes.set(name, value);
  }

  focus() {
    this.focusCount += 1;
  }

  closest(selector) {
    return selector === '[role="tab"][data-platform]' && this.dataset.platform
      ? this
      : null;
  }
}

function fakePlatformSelectorDocument({ missingPanel = null } = {}) {
  const platforms = ["macos", "macos-intel", "windows", "linux"];
  const tabs = new Map(platforms.map((platform) => [
    platform,
    new FakePlatformNode({ dataset: { platform } }),
  ]));
  const panels = new Map(platforms
    .filter((platform) => platform !== missingPanel)
    .map((platform) => [
      platform,
      new FakePlatformNode({
        dataset: { platformPanel: platform },
        hidden: platform !== "macos",
      }),
    ]));
  const selector = new FakePlatformNode({ hidden: true });
  selector.querySelectorAll = (query) => query === '[role="tab"][data-platform]'
    ? [...tabs.values()]
    : [];
  selector.contains = (candidate) => [...tabs.values()].includes(candidate);
  const documentRef = {
    documentElement: { dataset: {} },
    querySelector(query) {
      return query === "#platform-selector" ? selector : null;
    },
    querySelectorAll(query) {
      return query === "[data-platform-panel]" ? [...panels.values()] : [];
    },
  };
  return { documentRef, panels, selector, tabs };
}

function recordingStorage(initial = {}) {
  const values = new Map(Object.entries(initial));
  const reads = [];
  const writes = [];
  return {
    getItem(key) {
      reads.push(key);
      return values.get(key) ?? null;
    },
    reads,
    setItem(key, value) {
      writes.push([key, value]);
      values.set(key, value);
    },
    values,
    writes,
  };
}

function assertPlatformSelection(fixture, selectedPlatform) {
  assert.equal(
    fixture.documentRef.documentElement.dataset.downloadPlatform,
    selectedPlatform,
  );
  assert.equal(fixture.selector.hidden, false);
  for (const platform of ["macos", "macos-intel", "windows", "linux"]) {
    assert.equal(
      fixture.tabs.get(platform).attributes.get("aria-selected"),
      String(platform === selectedPlatform),
      `${platform} aria-selected`,
    );
    assert.equal(
      fixture.tabs.get(platform).attributes.get("tabindex"),
      platform === selectedPlatform ? "0" : "-1",
      `${platform} tabindex`,
    );
    assert.equal(
      fixture.panels.get(platform).hidden,
      platform !== selectedPlatform,
      `${platform} panel visibility`,
    );
  }
}

function publishedSnapshot(overrides = {}) {
  const releasedTokens = {
    status: "released",
    value: 100_000,
    unit: "tokens_rounded_down",
  };
  return {
    schemaVersion: COMMUNITY_SNAPSHOT_SCHEMA_VERSION,
    releaseStatus: "published",
    snapshotId: "community-week:2026-07-13",
    period: {
      startAt: "2026-07-13T00:00:00.000Z",
      endAt: "2026-07-20T00:00:00.000Z",
    },
    ingestionCutoffAt: "2026-07-22T00:00:00.000Z",
    releasedAt: "2026-07-22T00:00:00.000Z",
    immutable: true,
    nonOverlapping: true,
    cohortEligibility: "provider_account_gated_open_cohort",
    privacyPolicy: {
      version: "community-weekly-v0.1",
      minimumProviderAccountParticipants: 20,
      maturity: {
        appliesTo: "open_provider_account_cohort",
        maturityDays: 7,
        minimumAcceptedCollectionDays: 2,
        acceptedCollectionDayBasis: "telemetry_contribution_created_at_before_cutoff",
      },
    },
    cells: [{
      provider: "openai_codex",
      modelId: "gpt-5.6-sol",
      metrics: {
        usageEvents: {
          status: "released",
          value: 30,
          unit: "events_rounded_down",
        },
        inputUncachedTokens: releasedTokens,
        inputCacheReadTokens: releasedTokens,
        inputCacheWriteTokens: releasedTokens,
        outputTextTokens: releasedTokens,
        outputReasoningTokens: releasedTokens,
        outputCombinedTokens: releasedTokens,
        toolUnits: {
          status: "released",
          value: 10,
          unit: "tool_units_rounded_down",
        },
      },
    }],
    ...overrides,
  };
}

test("the public site presents only the install call to action and the community view", async () => {
  const html = await readFile(SITE_HTML, "utf8");
  const source = await readFile(SITE_SOURCE, "utf8");

  assert.match(html, /<script type="module" src="\.\/community\.js">/u);
  assert.match(html, /id="installer-link"/u);
  assert.match(html, /id="installer-unavailable-action"/u);
  assert.match(html, /id="installer-details"/u);
  assert.match(
    html,
    /id="installer-sha256-copy"[\s\S]*?aria-describedby="installer-sha256-copy-status"/u,
  );
  assert.match(html, /id="installer-sha256"[\s\S]*?data-i18n-skip[\s\S]*?hidden/u);
  assert.match(html, /id="download-assurance"[^>]*hidden/u);
  assert.match(html, /Developer ID signed and Apple notarized\./u);
  assert.match(html, /href="\.\/docs\.html#download-security"/u);
  assert.doesNotMatch(
    html,
    /How can I trust this download\?|Published SHA-256|integrity, not safety|installer-trust-/u,
  );
  assert.doesNotMatch(html, /installer-verification|role="tooltip"/u);
  assert.match(html, /id="installer-unavailable"/u);
  assert.match(html, /id="homebrew-install"[^>]*hidden/u);
  assert.match(html, /id="homebrew-copy-button"/u);
  assert.match(html, /id="intel-homebrew-install"[^>]*hidden/u);
  assert.match(html, /id="intel-homebrew-copy-button"/u);
  assert.doesNotMatch(html, /open-installed-app|usage-monitor-semantic-open-target|usagemonitor:\/\//u);
  assert.match(html, /id="community-daily-result"/u);
  assert.match(html, /id="community-daily-state"/u);
  assert.match(html, /id="community-daily-hero"/u);
  assert.match(
    html,
    /id="community-method-summary"[^>]*>Explore the contribution history<\/summary>/u,
  );
  assert.doesNotMatch(html, /community-daily-status|community-daily-panel-state/u);

  // The legacy sealed-snapshot presentation is retired: the page carries no
  // snapshot banner, no provenance expander, and no snapshot copy at all.
  for (
    const retiredSnapshotSurface of [
      'id="community-result"',
      'id="community-service-state"',
      'id="community-snapshot-status"',
      'id="community-snapshot-panel-state"',
      'id="community-snapshot-provenance"',
      'id="community-snapshot-service-detail"',
      "Published activity",
      "Snapshot and source details",
    ]
  ) {
    assert.equal(html.includes(retiredSnapshotSurface), false, retiredSnapshotSurface);
  }
  assert.doesNotMatch(html, /snapshot/iu);

  // Every control that cannot work without the local companion is absent from
  // the website. These are the dead controls the split exists to remove.
  for (
    const companionOnly of [
      'id="refresh-button"',
      'id="quota-cards"',
      'id="weekly-chart"',
      'id="timeline-chart"',
      'id="accounting-summary"',
      'id="contribution-form"',
      'id="contribution-file"',
      'id="prepare-contribution"',
      'id="connect-community"',
      'id="identity-signin"',
      'id="identity-google-signin"',
      'id="identity-apple-signin"',
      'id="delete-participant"',
      'id="sync-run-once"',
      'id="automatic-contribution-toggle"',
      'id="setup-card"',
      'id="share-card-canvas"',
      "data-requires-evidence",
    ]
  ) {
    assert.equal(html.includes(companionOnly), false, companionOnly);
  }
  for (
    const companionOnlyModule of [
      "./app.js",
      "./data-client.js",
      "./lib.js",
      "./navigation.js",
      "LocalCompanionClient",
      "createTelemetryEnvelope",
      "createGoogleSignInRequest",
      "registerUpload",
      "contributeSerialized",
    ]
  ) {
    assert.equal(source.includes(companionOnlyModule), false, companionOnlyModule);
  }

  // Accessibility: the site keeps a skip link, named landmarks, keyboard
  // focus rings, and a language control for the public surface.
  assert.match(html, /<a class="skip-link" href="#main">/u);
  assert.match(html, /<main id="main" tabindex="-1" data-i18n-legacy-root>/u);
  assert.match(html, /data-language-picker/u);
  assert.match(html, /data-language-picker-resolved/u);
  assert.match(html, /data-language-announcement[^>]*aria-live="polite"/u);
  assert.match(
    html,
    /<nav\s+class="primary-nav"\s+aria-label="Site sections"(?:\s[^>]*)?>/u,
  );
  assert.match(html, /aria-labelledby="install-title"/u);
  const tablist = openingTagForId(html, "platform-selector");
  assert.match(tablist, /\brole="tablist"/u);
  assert.match(tablist, /\baria-label="Choose your platform"/u);
  assert.match(tablist, /\bhidden(?:\s|>)/u);
  for (const platform of ["macos", "macos-intel", "windows", "linux"]) {
    const tab = openingTagForId(html, `platform-tab-${platform}`);
    assert.match(tab, /\brole="tab"/u);
    assert.match(tab, new RegExp(`\\baria-controls="platform-panel-${platform}"`, "u"));
    const panel = openingTagForId(html, `platform-panel-${platform}`);
    assert.match(panel, /\brole="tabpanel"/u);
    assert.match(panel, new RegExp(`\\baria-labelledby="platform-tab-${platform}"`, "u"));
    assert.match(panel, /\btabindex="0"/u);
  }
  assert.doesNotMatch(
    openingTagForId(html, "platform-panel-macos"),
    /\bhidden(?:\s|>)/u,
    "macOS remains the usable no-JavaScript fallback",
  );
  assert.match(html, /aria-labelledby="community-method-summary"/u);
  assert.match(
    await readFile(new URL("../public/styles.css", import.meta.url), "utf8"),
    /button:focus-visible, input:focus-visible, select:focus-visible, a:focus-visible, summary:focus-visible/u,
  );

  // Release packaging materializes the site index from this page, so every
  // injected slot must be present exactly once here.
  for (
    const name of [
      "usage-monitor-installer-url",
      "usage-monitor-installer-version",
      "usage-monitor-installer-sha256",
      "usage-monitor-installer-bytes",
      "usage-monitor-minimum-macos",
      "usage-monitor-architectures",
      "usage-monitor-release-notes-url",
      "usage-monitor-privacy-url",
      "usage-monitor-security-url",
      "usage-monitor-support-url",
    ]
  ) {
    assert.equal(
      html.split(`<meta name="${name}" content="">`).length - 1,
      1,
      name,
    );
  }
});

test("the public community client exposes only the read-only public requests", async () => {
  // The legacy weekly snapshot request left with the snapshot presentation:
  // the public site reads the day-partitioned series and the published
  // model-performance slots, and nothing else.
  assert.deepEqual(
    Object.getOwnPropertyNames(PublicCommunityClient.prototype).sort(),
    ["communityDaily", "communityModelPerformance", "constructor"],
  );

  const requestId = "12345678-1234-4123-8123-123456789abc";
  const failing = new PublicCommunityClient({
    fetchImpl: async () => ({
      ok: false,
      status: 503,
      json: async () => ({
        error: {
          code: "AGGREGATE_UNAVAILABLE",
          requestId,
          privateDetail: "must not escape",
        },
      }),
    }),
  });
  await assert.rejects(
    failing.communityDaily(),
    (error) => {
      assert.equal(error.message, "Request failed (503).");
      assert.equal(error.code, "AGGREGATE_UNAVAILABLE");
      assert.equal(error.requestId, requestId);
      assert.equal(Object.hasOwn(error, "privateDetail"), false);
      return true;
    },
  );
});

test("the first visit leads with the product, platform choice, and daily community view", async () => {
  const html = await readFile(SITE_HTML, "utf8");
  assert.match(html, /<h1 id="install-title">What the Codex allowance is really worth\.<\/h1>/u);
  assert.match(html, /turns your seven-day Codex allowance into an\s+API-price-equivalent estimate/u);
  assert.match(html, /calculates your personal dashboard locally on your computer\./u);
  assert.doesNotMatch(html, /calculates your personal dashboard on your Mac\./u);
  assert.match(html, /id="header-download-label"[^>]*>\s*Get the app\s*<\/span>/u);
  assert.doesNotMatch(html, /Get the Mac app/u);
  for (const [platform, label] of [
    ["macos", "macOS Apple silicon"],
    ["macos-intel", "macOS Intel"],
    ["windows", "Windows"],
    ["linux", "Linux"],
  ]) {
    const start = html.indexOf(`id="platform-tab-${platform}"`);
    const end = html.indexOf("</button>", start);
    assert.ok(start >= 0 && end > start, `${label} tab is complete`);
    assert.match(html.slice(start, end), new RegExp(`>${label}<\\/span>`, "u"));
    assert.doesNotMatch(
      html.slice(start, end),
      /<small\b/u,
      `${label} keeps availability detail in its panel instead of the selector`,
    );
  }
  assert.match(html, /Download for macOS/u);
  assert.equal(
    html.match(/Download for macOS/gu)?.length,
    3,
    "the ARM actions and optional Intel action retain their platform-specific labels",
  );
  assert.match(html, /Copy SHA-256/u);
  assert.match(
    html,
    /brew install --cask adamallcock\/tap\/tibotattle/u,
  );
  assert.match(html, /Latest community evidence/u);
  assert.match(html, /Explore the contribution history/u);
  assert.match(html, /Community activity over time/u);
  assert.match(
    html,
    /Delayed, aggregate daily totals from optional contributions\./u,
  );
  assert.doesNotMatch(html, /The community signal|Personal dashboards and contributions stay in the Mac app\./u);
  assert.doesNotMatch(html, /community-estimate-summary|community-daily-panel-state|community-daily-status/u);
  assert.match(html, /Install the desktop app/u);
  assert.doesNotMatch(html, /Install the Mac app/u);
  assert.match(html, /See your week/u);
  assert.match(html, /data-i18n="electron\.sharing\.publicFeatureTitle"/u);
  assert.match(html, /Control your sharing/u);
  assert.match(html, /<section class="product-hero"[^>]*id="install"/u);
  assert.match(html, /src="\.\/tibotattle-icon\.png"/u);
  assert.match(html, /src="\.\/apple\.svg"/u);
  assert.match(
    html,
    /<section class="community-window" id="allowance" tabindex="-1" aria-labelledby="community-allowance-heading">/u,
  );
  assert.match(html, /Community view/u);
  assert.match(html, /id="community-allowance-figure"/u);
  assert.doesNotMatch(
    html,
    /tibotattle-weekly-preview\.jpg|Demo data|Example only — not your usage or a bill\./u,
  );
  assert.match(html, /href="https:\/\/github\.com\/adamallcock\/tibotattle"/u);
  assert.match(html, /href="https:\/\/x\.com\/adamallcock"/u);
  assert.match(html, /footer-social-label">X<\/span>/u);
  assert.match(html, /href="\.\/docs\.html">Docs<\/a>/u);
  assert.match(html, /href="\.\/privacy\.html">Privacy<\/a>/u);
  assert.doesNotMatch(
    html,
    /github\.com\/adamallcock\/app-usagemonitor/u,
  );
  assert.match(html, /id="installer-link"/u);
  assert.ok(
    html.indexOf('id="installer-link"') < html.indexOf('id="community"'),
    "the primary installer action appears before the community activity section",
  );
  assert.ok(
    html.indexOf('id="community-allowance-figure"') < html.indexOf('id="how-it-works"'),
    "the live community allowance appears before the supporting feature strip",
  );
  assert.doesNotMatch(
    html,
    /After download|companion-steps|install-explainer|Illustrative demo|Illustrative fixture|Example local dashboard/u,
  );
  // Re-pinned 2026-08-10 (owner-directed): the community section now leads
  // with the fitted allowance estimate, so the old "no community estimate
  // surface" guard narrows to the copy that stays banned — hedge words and
  // unearned privacy claims.
  assert.doesNotMatch(
    html,
    /best guess|privacy[- ]reviewed|privacy and quality checks/u,
  );
});

test("platform tabs keep the live macOS release separate from honest unavailable panels", async () => {
  const html = await readFile(SITE_HTML, "utf8");
  const macosStart = html.indexOf('id="platform-panel-macos"');
  const intelStart = html.indexOf('id="platform-panel-macos-intel"');
  const windowsStart = html.indexOf('id="platform-panel-windows"');
  const linuxStart = html.indexOf('id="platform-panel-linux"');
  const panelsEnd = html.indexOf('class="community-inline"', linuxStart);

  assert.ok(macosStart >= 0, "macOS panel exists");
  assert.ok(intelStart > macosStart, "Intel panel follows Apple silicon");
  assert.ok(windowsStart > intelStart, "Windows panel follows macOS Intel");
  assert.ok(linuxStart > windowsStart, "Linux panel follows Windows");
  assert.ok(panelsEnd > linuxStart, "platform panels end before community activity");

  const macosPanel = html.slice(macosStart, intelStart);
  const intelPanel = html.slice(intelStart, windowsStart);
  const windowsPanel = html.slice(windowsStart, linuxStart);
  const linuxPanel = html.slice(linuxStart, panelsEnd);

  assert.match(macosPanel, /id="installer-link"/u);
  assert.match(macosPanel, /id="homebrew-install"/u);
  assert.match(macosPanel, /id="installer-sha256-copy"/u);
  assert.match(macosPanel, /Developer ID signed and Apple notarized\./u);
  assert.match(intelPanel, /id="intel-homebrew-install"/u);
  assert.match(intelPanel, /id="intel-homebrew-install-command"[^>]*>brew install --cask adamallcock\/tap\/tibotattle<\/code>/u);
  assert.match(intelPanel, /id="intel-homebrew-copy-button"[\s\S]*?aria-describedby="intel-homebrew-copy-status"/u);

  for (const [platform, panel] of [
    ["macOS Intel", intelPanel.slice(intelPanel.indexOf('id="intel-installer-unavailable"'))],
    ["Windows", windowsPanel],
    ["Linux", linuxPanel],
  ]) {
    assert.match(panel, new RegExp(`TiboTattle for ${platform} is not available yet\\.`, "u"));
    assert.match(panel, /Not yet available/u);
    assert.doesNotMatch(panel, /id="installer-|id="homebrew-|brew install/iu);
    assert.doesNotMatch(panel, /Download for|\.dmg\b|\.exe\b|\.msi\b|AppImage/iu);
    assert.doesNotMatch(panel, /SHA-256|Developer ID|notarized|Version 0\./iu);
    assert.doesNotMatch(panel, /<a\b[^>]*class="[^"]*\bbutton\b/iu);
    assert.doesNotMatch(panel, /<button\b[^>]*disabled/iu);
  }
  assert.match(intelPanel, /tibotattle\/issues\/93/u);
  assert.match(openingTagForId(html, "intel-installation"), /\bhidden(?:\s|>)/u);
  assert.match(openingTagForId(html, "intel-download-assurance"), /\bhidden(?:\s|>)/u);
  assert.match(windowsPanel, /tibotattle\/issues\/3/u);
  assert.match(linuxPanel, /tibotattle\/issues\/4/u);

  const macosTab = openingTagForId(html, "platform-tab-macos");
  assert.match(macosTab, /\baria-selected="true"/u);
  assert.match(macosTab, /\btabindex="0"/u);
  for (const platform of ["macos-intel", "windows", "linux"]) {
    const tab = openingTagForId(html, `platform-tab-${platform}`);
    assert.match(tab, /\baria-selected="false"/u);
    assert.match(tab, /\btabindex="-1"/u);
    assert.match(openingTagForId(html, `platform-panel-${platform}`), /\bhidden(?:\s|>)/u);
  }
});

test("platform detection is conservative and explicit choices take precedence", () => {
  assert.equal(
    detectPublicPlatform({
      userAgentDataPlatform: "Windows",
      userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)",
    }),
    "windows",
  );
  assert.equal(
    detectPublicPlatform({ userAgentDataPlatform: "macOS", userAgent: "" }),
    "macos",
  );
  assert.equal(
    detectPublicPlatform({
      userAgentDataPlatform: "MacIntel",
      userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)",
    }),
    "macos",
    "Intel browser tokens also occur on Apple silicon and cannot identify the chip",
  );
  assert.equal(
    detectPublicPlatform({ userAgentDataPlatform: "Linux", userAgent: "" }),
    "linux",
  );
  assert.equal(
    detectPublicPlatform({
      userAgentDataPlatform: "",
      userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64)",
    }),
    "windows",
  );
  assert.equal(
    detectPublicPlatform({
      userAgentDataPlatform: "",
      userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)",
    }),
    "macos",
  );
  assert.equal(
    detectPublicPlatform({
      userAgentDataPlatform: "",
      userAgent: "Mozilla/5.0 (X11; Linux x86_64)",
    }),
    "linux",
  );
  assert.equal(
    detectPublicPlatform({
      userAgentDataPlatform: "",
      userAgent: "Mozilla/5.0 (Linux; Android 15; Pixel 9)",
    }),
    null,
    "Android's Linux token must not imply Linux desktop availability",
  );
  assert.equal(
    detectPublicPlatform({ userAgentDataPlatform: "Chrome OS", userAgent: "" }),
    null,
  );
  assert.equal(
    detectPublicPlatform({
      userAgentDataPlatform: "macOS",
      userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)",
      maxTouchPoints: 5,
    }),
    null,
    "an iPad presenting a desktop Mac user agent must not select macOS",
  );
  assert.equal(
    detectPublicPlatform({
      userAgentDataPlatform: "Linux",
      userAgent: "Mozilla/5.0 (X11; CrOS x86_64 16093.68.0)",
    }),
    null,
    "a ChromeOS Linux token must not select a Linux desktop build",
  );

  assert.equal(
    resolveInitialPublicPlatform({
      urlPlatform: "macos-intel",
      savedPlatform: "windows",
      detectedPlatform: "macos",
    }),
    "macos-intel",
  );
  assert.equal(
    resolveInitialPublicPlatform({
      urlPlatform: "linux",
      savedPlatform: "windows",
      detectedPlatform: "macos",
    }),
    "linux",
  );
  assert.equal(
    resolveInitialPublicPlatform({
      urlPlatform: "not-a-platform",
      savedPlatform: "windows",
      detectedPlatform: "macos",
    }),
    "windows",
  );
  assert.equal(
    resolveInitialPublicPlatform({
      urlPlatform: null,
      savedPlatform: "invalid",
      detectedPlatform: "linux",
    }),
    "linux",
  );
  assert.equal(
    resolveInitialPublicPlatform({
      urlPlatform: null,
      savedPlatform: null,
      detectedPlatform: null,
    }),
    "macos",
    "macOS remains the truthful default when no desktop platform can be inferred",
  );
});

test("the platform selector applies URL state and persists only user interaction", () => {
  const storageKey = "tibotattle.download-platform.v1";
  const storage = recordingStorage({ [storageKey]: "windows" });
  const fixture = fakePlatformSelectorDocument();
  assert.equal(
    wirePublicPlatformSelector(fixture.documentRef, {
      navigatorRef: {
        userAgentData: { platform: "macOS" },
        userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)",
        maxTouchPoints: 0,
      },
      locationRef: { search: "?campaign=homepage&platform=linux" },
      storage,
    }),
    "linux",
  );
  assert.equal(fixture.selector.dataset.platformBound, "true");
  assert.deepEqual(storage.reads, [storageKey]);
  assert.deepEqual(storage.writes, [], "initial selection is never persisted");
  assertPlatformSelection(fixture, "linux");

  fixture.selector.dispatch("click", { target: fixture.tabs.get("windows") });
  assertPlatformSelection(fixture, "windows");
  assert.deepEqual(storage.writes, [[storageKey, "windows"]]);

  function press(platform, key, expectedPlatform) {
    let prevented = 0;
    fixture.selector.dispatch("keydown", {
      key,
      preventDefault() {
        prevented += 1;
      },
      target: fixture.tabs.get(platform),
    });
    assert.equal(prevented, 1, `${key} prevents native scrolling`);
    assertPlatformSelection(fixture, expectedPlatform);
    assert.ok(
      fixture.tabs.get(expectedPlatform).focusCount > 0,
      `${key} moves focus to ${expectedPlatform}`,
    );
  }

  press("windows", "ArrowRight", "linux");
  press("linux", "ArrowRight", "macos");
  press("macos", "ArrowRight", "macos-intel");
  press("macos-intel", "ArrowRight", "windows");
  press("windows", "ArrowLeft", "macos-intel");
  press("macos-intel", "ArrowLeft", "macos");
  press("macos", "ArrowLeft", "linux");
  press("linux", "Home", "macos");
  press("macos", "End", "linux");
  assert.deepEqual(
    storage.writes.map(([, value]) => value),
    ["windows", "linux", "macos", "macos-intel", "windows", "macos-intel", "macos", "linux", "macos", "linux"],
  );
});

test("explicit Intel selection hides the ARM panel and survives the next visit", () => {
  const storage = recordingStorage();
  const fixture = fakePlatformSelectorDocument();
  wirePublicPlatformSelector(fixture.documentRef, {
    navigatorRef: { userAgentData: { platform: "macOS" } },
    locationRef: { search: "" },
    storage,
  });
  fixture.selector.dispatch("click", { target: fixture.tabs.get("macos-intel") });
  assertPlatformSelection(fixture, "macos-intel");
  assert.equal(fixture.panels.get("macos").hidden, true);

  const nextVisit = fakePlatformSelectorDocument();
  assert.equal(wirePublicPlatformSelector(nextVisit.documentRef, {
    navigatorRef: { userAgentData: { platform: "macOS" } },
    locationRef: { search: "" },
    storage,
  }), "macos-intel");
  assertPlatformSelection(nextVisit, "macos-intel");
  assert.equal(storage.writes.length, 1, "only the deliberate selection is persisted");

  const linkedVisit = fakePlatformSelectorDocument();
  assert.equal(wirePublicPlatformSelector(linkedVisit.documentRef, {
    navigatorRef: { userAgentData: { platform: "Windows" } },
    locationRef: { search: "?platform=macos-intel" },
    storage: recordingStorage({ "tibotattle.download-platform.v1": "windows" }),
  }), "macos-intel");
  assertPlatformSelection(linkedVisit, "macos-intel");
});

test("platform inference reveals the selector without writing session state", () => {
  const storage = recordingStorage();
  const fixture = fakePlatformSelectorDocument();
  assert.equal(
    wirePublicPlatformSelector(fixture.documentRef, {
      navigatorRef: {
        userAgentData: { platform: "Windows" },
        userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64)",
      },
      locationRef: { search: "" },
      storage,
    }),
    "windows",
  );
  assertPlatformSelection(fixture, "windows");
  assert.deepEqual(storage.writes, []);
});

test("mobile Mac and ChromeOS hints fall back safely through the wired selector", () => {
  for (const [label, navigatorRef] of [
    ["iPad", {
      userAgentData: { platform: "macOS" },
      userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)",
      maxTouchPoints: 5,
    }],
    ["ChromeOS", {
      userAgentData: { platform: "Linux" },
      userAgent: "Mozilla/5.0 (X11; CrOS x86_64 16093.68.0)",
      maxTouchPoints: 0,
    }],
  ]) {
    const storage = recordingStorage();
    const fixture = fakePlatformSelectorDocument();
    assert.equal(
      wirePublicPlatformSelector(fixture.documentRef, {
        navigatorRef,
        locationRef: { search: "" },
        storage,
      }),
      "macos",
      label,
    );
    assertPlatformSelection(fixture, "macos");
    assert.deepEqual(storage.writes, [], label);
  }
});

test("the selector tolerates unavailable or throwing storage", () => {
  const throwingStorage = {
    getItem() {
      throw new Error("storage blocked");
    },
    setItem() {
      throw new Error("storage blocked");
    },
  };
  for (const [label, storage] of [
    ["unavailable", null],
    ["throwing", throwingStorage],
  ]) {
    const fixture = fakePlatformSelectorDocument();
    assert.equal(
      wirePublicPlatformSelector(fixture.documentRef, {
        navigatorRef: {
          userAgentData: { platform: "Windows" },
          userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64)",
        },
        locationRef: { search: "" },
        storage,
      }),
      "windows",
      label,
    );
    assertPlatformSelection(fixture, "windows");
    assert.doesNotThrow(() => fixture.selector.dispatch("click", {
      target: fixture.tabs.get("linux"),
    }));
    assertPlatformSelection(fixture, "linux");
  }
});

test("a malformed platform selector fails closed before binding", () => {
  const fixture = fakePlatformSelectorDocument({ missingPanel: "linux" });
  const storage = recordingStorage();
  assert.equal(
    wirePublicPlatformSelector(fixture.documentRef, {
      navigatorRef: { userAgentData: { platform: "Linux" } },
      locationRef: { search: "?platform=linux" },
      storage,
    }),
    null,
  );
  assert.equal(fixture.selector.hidden, true);
  assert.equal(fixture.selector.dataset.platformBound, undefined);
  assert.equal(fixture.documentRef.documentElement.dataset.downloadPlatform, undefined);
  assert.deepEqual(storage.reads, []);
  assert.deepEqual(storage.writes, []);
});

test("the Homebrew action copies only the fixed first-party tap command", async () => {
  const writes = [];
  assert.equal(
    await copyHomebrewInstallCommand({
      async writeText(value) {
        writes.push(value);
      },
    }),
    true,
  );
  assert.deepEqual(writes, [HOMEBREW_INSTALL_COMMAND]);
  assert.equal(
    HOMEBREW_INSTALL_COMMAND,
    "brew install --cask adamallcock/tap/tibotattle",
  );
  assert.equal(await copyHomebrewInstallCommand(null), false);
  assert.equal(
    await copyHomebrewInstallCommand({
      async writeText() {
        throw new Error("clipboard blocked");
      },
    }),
    false,
  );
});

test("the installer checksum action copies only a complete SHA-256 digest", async () => {
  const checksum = "a".repeat(64);
  const writes = [];
  assert.equal(
    await copyInstallerChecksum(checksum, {
      async writeText(value) {
        writes.push(value);
      },
    }),
    true,
  );
  assert.deepEqual(writes, [checksum]);
  assert.equal(await copyInstallerChecksum("a".repeat(63), null), false);
  assert.equal(await copyInstallerChecksum("A".repeat(64), null), false);
  assert.equal(
    await copyInstallerChecksum(checksum, {
      async writeText() {
        throw new Error("clipboard blocked");
      },
    }),
    false,
  );
});

test("the public hero keeps equal top-aligned columns and a bounded stacked preview", async () => {
  const styles = await readFile(new URL("../public/styles.css", import.meta.url), "utf8");
  assert.match(
    styles,
    /grid-template-columns: repeat\(2, minmax\(0, 1fr\)\);/u,
  );
  assert.match(
    styles,
    /\.community-site \.product-hero \{[\s\S]*?align-items: start;/u,
    "OS panel height changes must not vertically recenter the community graph",
  );
  assert.match(styles, /@media \(max-width: 1120px\)/u);
  assert.match(styles, /width: min\(100%, 620px\);/u);
  assert.match(styles, /justify-self: center;/u);
  assert.match(
    styles,
    /\.community-site \.community-window-content \{\s*padding: 22px;/u,
  );
  assert.doesNotMatch(styles, /font-size: clamp\(3\.15rem, 16vw, 5\.2rem\);/u);
});

test("the Homebrew command stays bounded and readable at narrow widths", async () => {
  const styles = await readFile(new URL("../public/styles.css", import.meta.url), "utf8");
  assert.match(
    styles,
    /\.community-site \.hero-copy \{[\s\S]*?min-width: 0;/u,
  );
  assert.match(
    styles,
    /@media \(max-width: 420px\) \{[\s\S]*?\.community-site \.install-actions \{\s*flex-direction: column;/u,
  );
  assert.match(
    styles,
    /@media \(max-width: 420px\) \{[\s\S]*?\.community-site \.homebrew-install code \{\s*overflow-x: visible;\s*white-space: normal;/u,
  );
  assert.match(
    styles,
    /\.community-site \.homebrew-install code \{[\s\S]*?font-size: \.6rem;/u,
    "the long fixed command uses the deliberately smaller desktop type size",
  );
});

test("the platform selector stays compact and wraps full architecture labels at narrow widths", async () => {
  const styles = await readFile(new URL("../public/styles.css", import.meta.url), "utf8");
  const selectorRule = styles.match(/\.community-site \.platform-selector \{([^}]*)\}/u)?.[1] ?? "";
  const tabRule = styles.match(/\.community-site \.platform-tab \{([^}]*)\}/u)?.[1] ?? "";
  const selectedRule = styles.match(/\.community-site \.platform-tab\[aria-selected="true"\] \{([^}]*)\}/u)?.[1] ?? "";

  assert.match(selectorRule, /display: inline-flex;/u);
  assert.match(selectorRule, /flex-wrap: wrap;/u);
  assert.match(selectorRule, /width: auto;/u);
  assert.match(selectorRule, /border: 0;/u);
  assert.match(selectorRule, /background: transparent;/u);
  assert.match(selectorRule, /box-shadow: none;/u);
  assert.match(tabRule, /min-height: 32px;/u);
  assert.match(
    styles,
    /\.community-site \.platform-tab \+ \.platform-tab \{\s*border-inline-start: 1px solid/u,
  );
  assert.match(selectedRule, /border-bottom-color: var\(--site-green-bright\);/u);
  assert.match(selectedRule, /font-weight: var\(--weight-bold\);/u);
  assert.match(selectedRule, /background: transparent;/u);
  assert.match(selectedRule, /box-shadow: none;/u);
});

test("the public header and footer stay compact on narrow screens", async () => {
  const html = await readFile(SITE_HTML, "utf8");
  const styles = await readFile(new URL("../public/styles.css", import.meta.url), "utf8");
  assert.match(
    styles,
    /\.community-site \.topbar \{[\s\S]*?min-height: 64px;/u,
  );
  assert.match(
    styles,
    /\.community-site \.primary-nav a \{[\s\S]*?width: auto;[\s\S]*?white-space: nowrap;/u,
  );
  assert.match(
    styles,
    /\.community-site \.primary-nav \{[\s\S]*?flex-wrap: nowrap;/u,
  );
  assert.match(
    styles,
    /\.community-site \.topbar \.primary-nav \{\s*justify-self: stretch;/u,
  );
  assert.match(
    styles,
    /\.community-site \.language-picker select \{[\s\S]*?min-width: 5\.2rem;[\s\S]*?background: rgba\(255, 253, 247, \.07\);/u,
  );
  assert.match(
    styles,
    /@media \(max-width: 700px\) \{[\s\S]*?\.community-site \.topbar \{\s*min-height: 0;/u,
  );
  assert.match(
    styles,
    /@media \(max-width: 700px\) \{[\s\S]*?\.community-site \.primary-nav \{\s*display: flex;/u,
  );
  assert.match(
    styles,
    /@media \(max-width: 700px\) \{[\s\S]*?\.community-site \.brand \{\s*gap: \.45rem;[\s\S]*?\.community-site \.header-download \{\s*justify-content: center;\s*width: 36px;/u,
  );
  assert.match(
    styles,
    /@media \(max-width: 700px\) \{[\s\S]*?\.community-site \.brand > span \{\s*min-width: 0;[\s\S]*?max-width: clamp\(4\.4rem, 15vw, 7\.2rem\);[\s\S]*?text-overflow: ellipsis;[\s\S]*?white-space: nowrap;/u,
  );
  assert.match(
    styles,
    /@media \(max-width: 700px\) \{[\s\S]*?\.community-site \.header-download-label \{\s*position: absolute;/u,
  );
  assert.match(styles, /\.community-site \.brand \{\s*min-width: 0;/u);
  assert.doesNotMatch(
    styles,
    /@media \(max-width: 700px\) \{[\s\S]*?\.community-site \.primary-nav \{\s*display: none;/u,
  );
  assert.doesNotMatch(styles, /grid-template-areas:|navigation navigation/u);
  assert.ok(
    html.indexOf('class="language-picker"')
      < html.indexOf('class="brand"')
      && html.indexOf('class="brand"') < html.indexOf('class="primary-nav"')
      && html.indexOf('class="primary-nav"') < html.indexOf('class="header-download"'),
    "the narrow header keeps language, brand, navigation, and download in one source order",
  );
  assert.match(
    styles,
    /@media \(max-width: 700px\) \{[\s\S]*?\.community-site footer \{\s*display: grid;\s*grid-template-columns: minmax\(0, 1fr\) auto;/u,
  );
  assert.doesNotMatch(
    styles,
    /@media \(max-width: 420px\) \{[\s\S]*?\.community-site footer \{[\s\S]*?flex-direction: column;/u,
  );
  assert.match(
    styles,
    /@media \(max-width: 420px\) \{[\s\S]*?\.community-site \.topbar \{\s*column-gap: 3px;\s*padding-inline: 8px;[\s\S]*?\.community-site \.brand-icon \{\s*width: 26px;/u,
  );
});

test("unavailable community activity uses the compact public state", async () => {
  const html = await readFile(SITE_HTML, "utf8");
  const source = await readFile(SITE_SOURCE, "utf8");
  const styles = await readFile(new URL("../public/styles.css", import.meta.url), "utf8");
  assert.match(html, /data-community-state="checking"/u);
  assert.match(
    html,
    /class="community-proof community-proof-compact"[\s\S]*?aria-labelledby="community-method-summary"/u,
  );
  assert.match(
    html,
    /<summary id="community-method-summary"[^>]*>Explore the contribution history<\/summary>/u,
  );
  assert.match(html, /Community activity over time/u);
  assert.match(
    html,
    /This public view includes no prompts, responses, or account details\./u,
  );
  assert.doesNotMatch(
    html,
    /community-proof-heading|The community signal|The community view pools delayed, anonymous contributions|Personal dashboards and contributions stay in the Mac app\./u,
  );
  assert.doesNotMatch(
    html,
    /privacy[- ]reviewed|privacy and quality checks|best guess/u,
  );
  assert.doesNotMatch(
    source,
    /renderCommunityEstimate|estimateContainer|estimateHero|estimateStates|id="community-estimate/u,
  );
  assert.match(source, /\.dataset\.communityState = state;/u);
  assert.match(styles, /\.community-site \.community-proof-compact \{\s*padding: clamp\(24px, 3vw, 36px\) 0 0;/u);
  assert.doesNotMatch(styles, /installer-verification|text-decoration-style:\s*wavy/u);
});

test("the public guidance pages are useful stubs without app-only controls", async () => {
  const docs = await readFile(DOCS_HTML, "utf8");
  const verifyRelease = await readFile(VERIFY_RELEASE, "utf8");
  const privacy = await readFile(PRIVACY_HTML, "utf8");
  assert.match(docs, /<title>TiboTattle Docs<\/title>/u);
  assert.match(docs, /macOS 14 or later on Apple silicon and Intel/u);
  assert.match(docs, /<code data-i18n-skip>brew install --cask adamallcock\/tap\/tibotattle<\/code>/u);
  assert.match(docs, /installing it does not require Node\.js, pnpm, or Xcode/u);
  assert.match(
    docs,
    /Estimated API-equivalent value of the observed seven-day allowance\./u,
  );
  assert.match(docs, /Activity totals alone are never presented as an allowance\./u);
  assert.match(docs, /id="download-security"/u);
  assert.match(docs, /A download you can check/u);
  assert.match(docs, /Signed for the platform/u);
  assert.match(docs, /release-manifest\.json/u);
  assert.match(docs, /fields not published are explicitly null/u);
  assert.match(docs, /complete non-null evidence set/u);
  assert.match(docs, /independent verifier can check against the artifact/u);
  assert.doesNotMatch(docs, /verified provenance bundles/u);
  assert.match(docs, /website\s+exposes availability and digest/u);
  assert.match(docs, /Read the full verification guide on GitHub/u);
  assert.doesNotMatch(docs, /gh attestation verify|Get-AuthenticodeSignature|sha256sum|verification-command/u);
  assert.match(verifyRelease, /# Verify a TiboTattle release/u);
  assert.match(verifyRelease, /gh release verify-asset/u);
  assert.match(verifyRelease, /gh release download "\$VERSION" --repo "\$REPO"/u);
  assert.match(verifyRelease, /npm run release:evidence:validate --/u);
  assert.match(verifyRelease, /### Important: v0\.1\.12 is a legacy release/u);
  assert.ok(
    verifyRelease.indexOf("### Important: v0.1.12 is a legacy release")
      < verifyRelease.indexOf('gh release verify "$VERSION"'),
    "the legacy release caveat appears before release-level verification commands",
  );
  assert.match(verifyRelease, /--bundle "\$PROVENANCE_BUNDLE"/u);
  assert.match(verifyRelease, /--bundle "\$SBOM_BUNDLE"/u);
  assert.match(verifyRelease, /https:\/\/spdx\.dev\/Document\/v2\.3/u);
  assert.match(verifyRelease, /--source-ref "refs\/tags\/\$VERSION"/u);
  assert.match(verifyRelease, /--source-digest "\$COMMIT"/u);
  assert.match(verifyRelease, /--signer-workflow/u);
  assert.match(verifyRelease, /### macOS direct DMG/u);
  assert.match(verifyRelease, /### Windows direct installer or MSIX/u);
  assert.match(verifyRelease, /### Linux AppImage/u);
  assert.match(verifyRelease, /Mac App Store/u);
  assert.match(verifyRelease, /does not prove safety/u);
  assert.match(privacy, /<title data-i18n="privacy.page.title">TiboTattle Privacy Overview<\/title>/u);
  assert.match(privacy, /This website cannot read local Codex files\./u);
  assert.match(privacy, /fresh installations enable sharing\s+automatically/u);
  assert.match(privacy, /No social sign-in is required/u);
  assert.match(privacy, /three\s+visible notices/u);
  assert.match(privacy, /at least seven days from the transition's start/u);
  assert.match(privacy, /at least one day after the final notice/u);
  assert.match(privacy, /Known off, paused, or\s+disconnected installations stay off/u);
  assert.match(privacy, /Unreadable or uncertain preference state does not\s+enable sharing/u);
  assert.match(privacy, /does not prove a unique person/u);
  assert.match(privacy, /Eligible contributions from signed-in or accountless installations can enter the public community sample/u);
  assert.match(privacy, /Separate installations may submit overlapping history/u);
  assert.match(privacy, /Previously released sealed weekly snapshots retain their original eligibility rules/u);
  assert.doesNotMatch(privacy, /Accountless contributions are currently excluded/u);
  assert.doesNotMatch(privacy, /Nothing is contributed unless|one-person account boundary/u);
  assert.doesNotMatch(docs, /Contribution stays off until|one pseudonymous person|delete the complete hosted participation/u);
  for (const page of [docs, privacy]) {
    assert.match(page, /href="\.\/community\.html#download"/u);
    assert.match(
      page,
      /<span class="header-download-label"(?: data-i18n="privacy.page.download")?>Download<\/span>/u,
      "resource-page download labels must collapse without clipping on narrow headers",
    );
    assert.match(page, /href="\.\/docs\.html"/u);
    assert.match(page, /href="\.\/privacy\.html"/u);
    assert.doesNotMatch(
      page,
      /<script|id="contribution-form"|id="identity-signin"|id="quota-cards"|\/api\/local/u,
    );
  }
});

test("the dashboard keeps contribution review local while the public site owns delayed evidence", async () => {
  const siteSource = await readFile(SITE_SOURCE, "utf8");
  const appSource = await readFile(APP_SOURCE, "utf8");
  assert.match(siteSource, /from "\.\/community-view\.js"/u);
  assert.match(siteSource, /from "\.\/install-cta\.js"/u);
  assert.match(appSource, /from "\.\/install-cta\.js"/u);
  assert.doesNotMatch(appSource, /from "\.\/community-view\.js"/u);
  // The dashboard is a single local review/send destination; delayed public
  // evidence remains rendered by the public website entry point.
  assert.doesNotMatch(appSource, /COMMUNITY_METRIC_LABELS|renderSharedCommunitySnapshot/u);
  assert.doesNotMatch(appSource, /function configuredInstallerRelease\(/u);
  assert.doesNotMatch(appSource, /function formatInstallerSize\(/u);
  const appHtml = await readFile(APP_HTML, "utf8");
  assert.match(appHtml, /id="community"/u);
  assert.match(appHtml, /https:\/\/tibotattle\.com\/#community/u);
  for (const retiredControl of [
    'id="central-state"',
    'id="backend"',
    'id="contribution-file"',
    'id="selected-contribution-inspection"',
    'id="automatic-contribution-toggle"',
    'id="download-participant"',
    'id="community-result"',
  ]) {
    assert.doesNotMatch(appHtml, new RegExp(retiredControl, "u"), retiredControl);
  }
  // Re-pinned 2026-08-08 (owner-directed, second round): the connect-consent
  // checkbox left with the connect card — the merged surface's explicit
  // Review-and-approve action is the consent.
  assert.doesNotMatch(appHtml, /id="community-connect-consent"/u);
  // Earlier same-day re-pin: the legacy prepare-and-review flow
  // is removed outright. The approve-once surface is the only contribution
  // flow, so the dashboard's local destination is now the consent card.
  assert.doesNotMatch(appHtml, /id="prepare-contribution"/u);
  assert.doesNotMatch(appHtml, /id="sync-run-once"/u);
  assert.match(appHtml, /id="incremental-consent"/u);
  assert.match(appHtml, /id="incremental-consent-approve"/u);
});

test("the retained weekly snapshot normalizer still guards the app's closed contract", () => {
  // The public site no longer renders the sealed weekly snapshot, but the Mac
  // app's data-client.js still imports this normalizer, so its state machine
  // keeps behavioural cover here beside the contract fixture.
  for (
    const [payload, expectedState] of [
      [null, "service_unavailable"],
      [publishedSnapshot(), "published"],
      [publishedSnapshot({ releaseStatus: "not_yet_published" }), "not_yet_published"],
      [publishedSnapshot({ releaseStatus: "withdrawn" }), "withdrawn"],
      [publishedSnapshot({ releaseStatus: "suppressed" }), "suppressed"],
      [{ schemaVersion: "community-weekly-v0.0" }, "unsupported_schema"],
      [
        { publicationStatus: "development_diagnostic_not_publication_safe" },
        "development_unsafe",
      ],
    ]
  ) {
    assert.equal(normalizeCommunitySnapshot(payload).state, expectedState);
  }
  const published = normalizeCommunitySnapshot(publishedSnapshot());
  assert.equal(published.participantCohort, "provider_account");
  assert.equal(published.minimumParticipants, 20);
  assert.equal(published.cells.length, 1);
  assert.equal(published.cells[0].metrics.usageEvents.value, 30);
});

// The real community allowance is the hero visual. It must remain a live,
// honestly-labelled aggregate rather than turning back into a static dashboard
// mockup, while the compact daily-activity disclosure stays immediately above
// the supporting feature strip.
test("the community allowance surface leads the product hero with honest labeling", async () => {
  const html = await readFile(SITE_HTML, "utf8");
  const source = await readFile(SITE_SOURCE, "utf8");
  const styles = await readFile(new URL("../public/styles.css", import.meta.url), "utf8");

  assert.match(html, /id="community-allowance-figure"/u);
  assert.match(html, /id="community-allowance-result"/u);
  assert.match(html, /id="community-allowance-state"/u);
  assert.match(html, /id="community-allowance-range-controls"/u);
  // Community evidence remains in the original hero; app features follow.
  const heroIndex = html.indexOf('class="product-hero"');
  const featureIndex = html.indexOf('id="how-it-works"');
  const communityIndex = html.indexOf('id="community"');
  const allowanceIndex = html.indexOf('id="community-allowance-figure"');
  const dailyIndex = html.indexOf('class="community-method"');
  assert.ok(heroIndex >= 0 && allowanceIndex > heroIndex);
  assert.ok(allowanceIndex < featureIndex);
  assert.ok(
    allowanceIndex < communityIndex && communityIndex < dailyIndex && dailyIndex < featureIndex,
    "the daily-activity disclosure renders above the supporting feature strip",
  );
  // The honest recomputation horizon is 70 days, so 90d would duplicate All.
  for (const control of ['data-range-days="30"', 'data-range-days=""']) {
    assert.match(html, new RegExp(control, "u"), control);
  }
  assert.doesNotMatch(html, /data-range-days="90"/u);
  assert.match(
    html,
    /data-range-days="30" class="active" aria-pressed="true"/u,
  );
  assert.match(html, /Pro 20x-equivalent allowance/u);
  assert.match(html, /class="allowance-intro-copy" role="paragraph"[\s\S]*?id="community-allowance-source-summary"/u);
  assert.match(html, /class="allowance-picker-row"[\s\S]*?data-allowance-view-controls[\s\S]*?id="community-allowance-range-controls"/u);
  assert.match(html, /API-price value of a Pro 20x-equivalent week: overall, by plan or by model/u);
  for (const view of ["aggregate", "plans", "models"]) {
    assert.equal(html.match(new RegExp(`data-allowance-view="${view}"`, "gu"))?.length, 2);
  }
  assert.equal(html.match(/data-allowance-view-controls/gu)?.length, 2);
  assert.match(html, /role="group" aria-label="Allowance graph view"/u);
  assert.doesNotMatch(source, /admin-client|admin\.js|\/admin\/community/u,
    "public controls must never call or import the private admin surface");

  // The larger chart is a standard native-dialog lightbox. The launcher is
  // hidden until a published chart is actually renderable, then exposes the
  // dialog relationship to assistive technology without invoking browser
  // fullscreen mode.
  const launcherIndex = html.indexOf('id="community-allowance-expand"');
  assert.ok(launcherIndex >= 0, "the allowance chart has an expand launcher");
  const launcherMarkup = html.slice(
    html.lastIndexOf("<button", launcherIndex),
    html.indexOf("</button>", launcherIndex) + "</button>".length,
  );
  assert.match(launcherMarkup, /aria-haspopup="dialog"/u);
  assert.match(launcherMarkup, /aria-controls="community-allowance-dialog"/u);
  assert.match(launcherMarkup, /aria-label="Expand community allowance chart"/u);
  assert.match(launcherMarkup, /\shidden(?:\s|>)/u);

  assert.match(
    html,
    /<dialog[\s\S]*?id="community-allowance-dialog"[\s\S]*?aria-labelledby="community-allowance-dialog-title"[\s\S]*?aria-describedby="community-allowance-dialog-copy"/u,
  );
  assert.match(
    html,
    /<h2 id="community-allowance-dialog-title"[^>]*>Community allowance history<\/h2>/u,
  );
  assert.match(
    html,
    /id="community-allowance-dialog-close"[\s\S]*?type="button"[\s\S]*?aria-label="Close expanded community allowance chart"/u,
  );
  assert.match(html, /id="community-allowance-dialog-range-controls"/u);
  assert.equal(
    html.match(/data-allowance-range-controls/g)?.length,
    2,
    "inline and expanded views expose the same synchronized range contract",
  );

  assert.match(source, /renderCommunityAllowanceSection/u);
  assert.match(source, /syncAllowanceRangeControls/u);
  assert.match(source, /launcher\.hidden = !available;/u);
  assert.match(source, /dialog\.showModal\(\);/u);
  assert.match(source, /closeButton\.focus\(\);/u);
  assert.match(source, /dialog\.addEventListener\("close"/u);
  assert.match(source, /allowanceDialogReturnFocus\?\.focus\?\.\(\);/u);
  assert.match(styles, /\.community-site \.community-chart-dialog::backdrop/u);
  assert.match(
    styles,
    /\.community-site \.community-chart-dialog \{\s*width: min\(1180px, calc\(100vw - 32px\)\);/u,
  );

  const publicCopy = `${html}\n${source}`;
  assert.doesNotMatch(
    publicCopy,
    /The community signal|The community view pools delayed, anonymous contributions|Personal dashboards and contributions stay in the Mac app\./u,
  );
  assert.doesNotMatch(publicCopy, /Demo data|Example only — not your usage or a bill\./u);
  assert.doesNotMatch(
    publicCopy,
    /best guess|privacy[- ]reviewed|privacy and quality checks/u,
  );
  assert.doesNotMatch(publicCopy, /id="community-estimate|renderCommunityEstimate/u);
});

test("the generated daily community state follows the active UI language", () => {
  const documentRef = fakeDocument();
  documentRef.documentElement.lang = "zh-Hans";
  const container = documentRef.createElement("div");
  const stateNode = documentRef.createElement("span");

  assert.equal(
    renderCommunityDailySeries({ documentRef, container, stateNode, payload: null }),
    "service_unavailable",
  );
  assert.match(container.text, /每日社区活动暂时不可用/u);
  assert.equal(stateNode.textContent, "每日序列不可用");
});

function publishedDailyDay(day, revision, overrides = {}) {
  return {
    day,
    revision,
    releasedAt: "2026-08-08T01:00:00.000Z",
    payload: {
      schemaVersion: "community-daily-aggregate-v1.0",
      aggregateId: `community-daily:${day}:r${revision}`,
      day,
      revision,
      releasedAt: "2026-08-08T01:00:00.000Z",
      immutableRevision: true,
      recomputesOnLateData: true,
      policyVersion: "community-daily-v1.0",
      suppression: "none_daily_grain_by_owner_decision",
      totals: {
        contributingParticipants: 3,
        contributingDevices: 4,
        usageEvents: 120,
        quotaObservations: 6,
        sessionDimensions: 2,
        inputUncachedTokens: 1000,
        inputCacheReadTokens: 0,
        inputCacheWriteTokens: 0,
        outputTextTokens: 400,
        outputReasoningTokens: 100,
        outputCombinedTokens: 500,
      },
      cellsTruncated: false,
      cells: [],
      ...overrides.payload,
    },
    ...Object.fromEntries(
      Object.entries(overrides).filter(([key]) => key !== "payload"),
    ),
  };
}

function publishedDailySeries(overrides = {}) {
  return {
    schemaVersion: COMMUNITY_DAILY_READ_SCHEMA_VERSION,
    from: "2025-08-08",
    to: "2026-08-08",
    allowanceState: "ready",
    days: [
      publishedDailyDay("2026-08-06", 1),
      publishedDailyDay("2026-08-07", 2),
    ],
    ...overrides,
  };
}

test("an activity-only storage fallback preserves only the confirmed allowance observation", () => {
  const previous = publishedDailySeries();
  const temporary = publishedDailySeries({
    allowanceState: "updating", allowanceReadState: "temporarily_unavailable",
    days: [publishedDailyDay("2026-08-07", 3)],
  });
  assert.equal(selectCommunityAllowancePayload(previous, temporary), previous);
  assert.equal(normalizeCommunityDailySeries(temporary).days[0].revision, 3,
    "the new daily activity remains independently renderable");
  assert.equal(selectCommunityAllowancePayload(null, temporary), null,
    "a temporary response cannot invent a first graph");
  const withdrawn = publishedDailySeries({ allowanceState: "updating", allowanceReadState: "confirmed", days: [] });
  assert.equal(selectCommunityAllowancePayload(previous, withdrawn), withdrawn);
  assert.equal(selectCommunityAllowancePayload(withdrawn, temporary), withdrawn,
    "later read failures cannot resurrect a withdrawn graph");
  assert.equal(selectCommunityAllowancePayload(previous, null), null);
  const malformed = { ...temporary, days: "malformed" };
  assert.equal(selectCommunityAllowancePayload(previous, malformed), malformed,
    "an invalid payload cannot use a fallback marker as authority");
  assert.equal(normalizeCommunityDailySeries({ ...temporary, allowanceReadState: "unreviewed" }).state, "unsupported_schema");
});

test("the public daily client requests exactly the inclusive year window", async () => {
  const calls = [];
  const payload = publishedDailySeries();
  const client = new PublicCommunityClient({
    fetchImpl: async (...args) => {
      calls.push(args);
      return { ok: true, status: 200, json: async () => payload };
    },
  });
  const nowMs = Date.parse("2026-08-08T12:00:00.000Z");
  assert.equal(await client.communityDaily({ nowMs }), payload);
  const { from, to } = communityDailyWindow(nowMs);
  assert.equal(to, "2026-08-08");
  assert.equal(
    (Date.parse(`${to}T00:00:00.000Z`) - Date.parse(`${from}T00:00:00.000Z`))
      / 86_400_000
      + 1,
    COMMUNITY_DAILY_WINDOW_DAYS,
    "the requested window is the endpoint's full inclusive bound, never a convenience size",
  );
  assert.deepEqual(calls, [[
    `/api/v1/community/daily?from=${from}&to=${to}`,
    { headers: { Accept: "application/json" }, cache: "no-cache" },
  ]]);
});

test("the daily series normalizer accepts only the closed published contract", () => {
  assert.equal(
    normalizeCommunityDailySeries(null).state,
    "service_unavailable",
  );
  assert.equal(
    normalizeCommunityDailySeries({ schemaVersion: "community-daily-read-v0.9" })
      .state,
    "unsupported_schema",
  );
  assert.equal(
    normalizeCommunityDailySeries(publishedDailySeries({ days: [] })).state,
    "none_published",
  );

  const published = normalizeCommunityDailySeries(publishedDailySeries());
  assert.equal(published.state, "published");
  assert.deepEqual(
    published.days.map(({ day, revision }) => ({ day, revision })),
    [
      { day: "2026-08-06", revision: 1 },
      { day: "2026-08-07", revision: 2 },
    ],
  );
  assert.equal(published.days[1].totals.usageEvents, 120);

  for (const [label, hostile] of [
    [
      "out-of-order days",
      publishedDailySeries({
        days: [
          publishedDailyDay("2026-08-07", 2),
          publishedDailyDay("2026-08-06", 1),
        ],
      }),
    ],
    [
      "wrapper and payload revision disagreement",
      publishedDailySeries({
        days: [publishedDailyDay("2026-08-06", 2, { payload: { revision: 1 } })],
      }),
    ],
    [
      "mutable revision claim",
      publishedDailySeries({
        days: [
          publishedDailyDay("2026-08-06", 1, {
            payload: { immutableRevision: false },
          }),
        ],
      }),
    ],
    [
      "negative total",
      publishedDailySeries({
        days: [
          publishedDailyDay("2026-08-06", 1, {
            payload: {
              totals: {
                ...publishedDailyDay("2026-08-06", 1).payload.totals,
                usageEvents: -1,
              },
            },
          }),
        ],
      }),
    ],
    [
      "day outside the requested range",
      publishedDailySeries({ days: [publishedDailyDay("2027-01-01", 1)] }),
    ],
  ]) {
    assert.equal(
      normalizeCommunityDailySeries(hostile).state,
      "unsupported_schema",
      label,
    );
  }
});

test("a published daily series renders friendly cumulative activity, latest-first", () => {
  const documentRef = fakeDocument();
  const container = documentRef.createElement("div");
  const stateNode = documentRef.createElement("span");
  const state = renderCommunityDailySeries({
    documentRef,
    container,
    stateNode,
    payload: publishedDailySeries(),
    now: Date.parse("2026-08-08T03:00:00.000Z"),
  });
  assert.equal(state, "published");
  assert.equal(stateNode.textContent, "Daily series available");
  const quality = container.descendants().find(
    (element) => element.className === "snapshot-quality-grid",
  );
  assert.ok(quality, "the reader-facing activity summary is present");
  const terms = quality.descendants()
    .filter(({ tag }) => tag === "dt")
    .map(({ textContent }) => textContent);
  const values = quality.descendants()
    .filter(({ tag }) => tag === "dd")
    .map(({ textContent }) => textContent);
  const details = quality.descendants()
    .filter(({ tag }) => tag === "small")
    .map(({ textContent }) => textContent);
  assert.deepEqual(terms, [
    "Activity through",
    "Total API-equivalent spend",
    "Turns counted",
    "All tokens counted",
  ]);
  // "240" and "3.0K" rather than "240" and "3K": the headline stat cards carry
  // at least two significant figures, so a million-odd turns cannot render as
  // a bare "1M" that reads like a placeholder and hides a two-to-one range.
  assert.deepEqual(values, ["Aug 7, 2026", "—", "240", "3.0K"]);
  assert.deepEqual(details, [
    "Most recent community day",
    "API-equivalent spend unavailable; not an actual bill",
    "Usage events across 2 shared days",
    "Input and output across 2 shared days",
  ]);
  for (const retiredOperationalLabel of [
    "Latest published day",
    "Revision",
    "Revision age",
    "Released",
    "Published days in window",
    "Contributors that day",
  ]) {
    assert.equal(quality.text.includes(retiredOperationalLabel), false, retiredOperationalLabel);
  }
  assert.match(
    container.text,
    /Late contributions can update a day; this view always shows the newest published totals\./u,
  );

  // The chart precedes the table: bars for usage events, a line series for
  // all input/output tokens, and — while the series is one or two days long — dots
  // plus the still-filling note.
  const svg = container.descendants().find(({ tag }) => tag === "svg");
  assert.ok(svg, "a published daily series renders its inline SVG chart");
  const chartIndex = container.children.findIndex((child) =>
    child.descendants().some(({ tag }) => tag === "svg")
    || child.tag === "svg");
  const tableIndex = container.children.findIndex((child) =>
    child.descendants().some(({ tag }) => tag === "table"));
  assert.ok(chartIndex >= 0 && chartIndex < tableIndex, "the chart renders above the table");
  assert.equal(svg.attributes.get("role"), "img");
  assert.equal(svg.attributes.get("aria-label"), "Daily community activity chart");
  const bars = svg.descendants().filter(({ tag }) => tag === "rect")
    .filter((element) => element.attributes.get("class") === "daily-events-bar");
  assert.equal(bars.length, 2);
  const dots = svg.descendants().filter(({ tag }) => tag === "circle");
  assert.equal(dots.length, 2, "a sparse series marks every token point with a dot");
  assert.match(container.text, /still filling/u);
  assert.match(container.text, /Usage events/u);
  assert.match(container.text, /All tokens/u);

  const table = container.descendants().find(({ tag }) => tag === "table");
  assert.ok(table, "a published daily series renders its table");
  const tableRegion = container.descendants().find(element => element.className === "table-wrap snapshot-table");
  assert.equal(tableRegion.attributes.get("role"), "region");
  assert.equal(tableRegion.attributes.get("tabindex"), "0");
  assert.equal(tableRegion.attributes.get("aria-label"), "Delayed daily community activity totals");
  const columnLabels = table
    .descendants()
    .filter((element) => element.tag === "th")
    .map(({ textContent }) => textContent);
  for (const label of [
    "Day",
    "Usage events",
    "Quota observations",
    "Contributing devices",
    "All tokens",
  ]) {
    assert.equal(columnLabels.includes(label), true, label);
  }
  // Operational publication metadata does not compete with the reader-facing
  // activity itself in either the summary or detailed table.
  assert.equal(columnLabels.includes("Revision"), false);
  assert.equal(columnLabels.includes("Released"), false);
  const bodyRows = table
    .descendants()
    .filter((element) => element.tag === "tr")
    .slice(1);
  assert.equal(bodyRows.length, 2);
  assert.equal(bodyRows[0].children[0].textContent, "2026-08-07");
  assert.equal(bodyRows[1].children[0].textContent, "2026-08-06");
  assert.doesNotMatch(bodyRows[0].text, /\br2\b/u);
  // Numeric cells right-align via the shared class and keep one unit per
  // column (these fixtures stay below 1K, so plain integers).
  const numericCells = bodyRows[0].children
    .filter((cell) => cell.className === "numeric");
  assert.equal(numericCells.length, 4);
});

test("daily detail disclosure keeps its open state across publication refreshes without reviving unavailable content", () => {
  const documentRef = fakeDocument(), container = documentRef.createElement("div");
  const render = (payload = publishedDailySeries()) => renderCommunityDailySeries({ documentRef, container, payload });
  const disclosure = () => container.descendants().find(element => element.tag === "details");
  render(); const first = disclosure();
  assert.equal(first.open, false); first.open = true;
  render(); assert.notEqual(disclosure(), first); assert.equal(disclosure().open, true);
  disclosure().open = false; render(); assert.equal(disclosure().open, false);
  disclosure().open = true;
  const separate = documentRef.createElement("div");
  renderCommunityDailySeries({ documentRef, container: separate, payload: publishedDailySeries() });
  assert.equal(separate.descendants().find(element => element.tag === "details").open, false);
  assert.equal(render(null), "service_unavailable"); assert.equal(disclosure(), undefined);
  render(); assert.equal(disclosure().open, false);
});

test("community spend card sums only reported equivalents and qualifies incomplete history", () => {
  function spendBlock(knownCostUsd, overrides = {}) {
    return {
      basis: "reported_usage_event_time_api_price_equivalent_v1",
      currency: "USD", knownCostUsd, coverage: "complete", usageEvents: 120,
      fullyPricedUsageEvents: 120, partiallyPricedUsageEvents: 0, unpricedUsageEvents: 0,
      pricingMethodVersion: "server-api-price-equivalent-v0.6",
      registrySha256: "d57a7443bb43a756f1458872897dfcfcafdde0893433fc83b1036d58184de78d",
      ...overrides,
    };
  }
  const completeDay = (day, value) => publishedDailyDay(day, 1, {
    payload: { apiEquivalentSpend: spendBlock(value), allowance: allowanceBlock({ centralUsd: 9999 }) },
  });
  const partialDay = publishedDailyDay("2026-08-07", 1, {
    payload: { apiEquivalentSpend: spendBlock(2.5, {
      coverage: "partial", fullyPricedUsageEvents: 100, unpricedUsageEvents: 20,
    }) },
  });
  const unpricedDay = publishedDailyDay("2026-08-07", 1, {
    payload: { apiEquivalentSpend: spendBlock(null, {
      coverage: "unavailable", fullyPricedUsageEvents: 0, unpricedUsageEvents: 120,
    }) },
  });
  const zeroDay = publishedDailyDay("2026-08-07", 1);
  zeroDay.payload.totals.usageEvents = 0;
  zeroDay.payload.apiEquivalentSpend = spendBlock(0, { usageEvents: 0, fullyPricedUsageEvents: 0 });
  for (const [label, days, value, detail] of [
    ["complete", [completeDay("2026-08-06", 1.25), completeDay("2026-08-07", 2.5)], "$3.75",
      "Across 2 shared days in USD; not an actual bill"],
    ["partial pricing", [completeDay("2026-08-06", 1.25), partialDay], "$3.75",
      "Priced portion across 2 of 2 shared days in USD; not an actual bill"],
    ["old day missing spend", [completeDay("2026-08-06", 1.25), publishedDailyDay("2026-08-07", 1)], "$1.25",
      "Priced portion across 1 of 2 shared days in USD; not an actual bill"],
    ["unpriced day", [completeDay("2026-08-06", 1.25), unpricedDay], "$1.25",
      "Priced portion across 1 of 2 shared days in USD; not an actual bill"],
    ["all unpriced", [unpricedDay], "—", "API-equivalent spend unavailable; not an actual bill"],
    ["genuine zero", [zeroDay], "$0", "Across 1 shared days in USD; not an actual bill"],
    ["overflow", [completeDay("2026-08-06", Number.MAX_VALUE), completeDay("2026-08-07", Number.MAX_VALUE)], "—",
      "API-equivalent spend unavailable; not an actual bill"],
  ]) {
    const documentRef = fakeDocument();
    const container = documentRef.createElement("div");
    renderCommunityDailySeries({ documentRef, container, payload: publishedDailySeries({ days }) });
    const cards = container.descendants().find((element) => element.className === "snapshot-quality-grid").children;
    assert.equal(cards[1].children[0].textContent, "Total API-equivalent spend", label);
    assert.equal(cards[1].children[1].textContent, value, label);
    assert.equal(cards[1].children[2].textContent, detail, label);
    assert.doesNotMatch(container.text, /Contributors that day|9,999/u, label);
  }
});

test("published spend pricing provenance preserves original totals, dates and versions", () => {
  const historical = {
    basis: "reported_usage_event_time_api_price_equivalent_v1", currency: "USD",
    knownCostUsd: 1.25, coverage: "complete", usageEvents: 120,
    fullyPricedUsageEvents: 120, partiallyPricedUsageEvents: 0, unpricedUsageEvents: 0,
    pricingMethodVersion: "server-api-price-equivalent-v0.5",
    registrySha256: "48119389ecbcaced58837bc24fa852c3c4a99835289b417e69f34fb0166a63b9",
  };
  const current = {
    ...historical, knownCostUsd: 2.5,
    pricingMethodVersion: "server-api-price-equivalent-v0.6",
    registrySha256: "d57a7443bb43a756f1458872897dfcfcafdde0893433fc83b1036d58184de78d",
  };
  const terraRegistry = {
    ...current,
    // Canonical accounting registry app-official-api-prices-v0.10, reviewed
    // with the server's unchanged v0.6 pricing method.
    registrySha256: "206544769b43e4b9645284258edd38f7c07a226022db10f5ec0181335df236ab",
  };
  const unknown = { ...current, registrySha256: historical.registrySha256 };
  const unavailable = {
    ...historical, knownCostUsd: null, coverage: "unavailable",
    fullyPricedUsageEvents: 0, unpricedUsageEvents: 120,
  };
  const day = (date, spend) => publishedDailyDay(date, 2, {
    payload: { apiEquivalentSpend: spend, allowance: allowanceBlock({ centralUsd: 9999 }) },
  });
  for (const [label, days, value, title, notice] of [
    ["historical", [day("2026-08-06", historical)], "$1.25", "Total published API-equivalent estimates",
      "Published estimates use earlier pricing."],
    ["current", [day("2026-08-06", current)], "$2.5", "Total API-equivalent spend", ""],
    ["current Terra registry", [day("2026-08-06", terraRegistry)], "$2.5", "Total API-equivalent spend", ""],
    ["both recognized v0.6 registries", [day("2026-08-06", current), day("2026-08-07", terraRegistry)], "$5",
      "Total API-equivalent spend", ""],
    ["historical and Terra registry", [day("2026-08-06", historical), day("2026-08-07", terraRegistry)], "$3.75",
      "Total published API-equivalent estimates", "Some published estimates use earlier pricing."],
    ["Terra registry with historical method", [day("2026-08-06", { ...terraRegistry, pricingMethodVersion: historical.pricingMethodVersion })],
      "$2.5", "Total published API-equivalent estimates", "Published estimates include an unrecognized pricing version."],
    ["earlier v0.6 registry with historical method", [day("2026-08-06", { ...current, pricingMethodVersion: historical.pricingMethodVersion })],
      "$2.5", "Total published API-equivalent estimates", "Published estimates include an unrecognized pricing version."],
    ["Terra registry with unknown method", [day("2026-08-06", { ...terraRegistry, pricingMethodVersion: "server-api-price-equivalent-v0.7" })],
      "$2.5", "Total published API-equivalent estimates", "Published estimates include an unrecognized pricing version."],
    ["unknown registry", [day("2026-08-06", { ...current, registrySha256: "a".repeat(64) })],
      "$2.5", "Total published API-equivalent estimates", "Published estimates include an unrecognized pricing version."],
    ["mixed", [day("2026-08-06", historical), day("2026-08-07", current)], "$3.75",
      "Total published API-equivalent estimates", "Some published estimates use earlier pricing."],
    ["historical and absent", [day("2026-08-06", historical), publishedDailyDay("2026-08-07", 1)], "$1.25",
      "Total published API-equivalent estimates", "Published estimates use earlier pricing."],
    ["unknown pair", [day("2026-08-06", unknown)], "$2.5", "Total published API-equivalent estimates",
      "Published estimates include an unrecognized pricing version."],
    ["historical and unknown", [day("2026-08-06", historical), day("2026-08-07", unknown)], "$3.75",
      "Total published API-equivalent estimates", "Some published estimates use earlier pricing. Published estimates include an unrecognized pricing version."],
    ["all unavailable", [day("2026-08-06", unavailable)], "—", "Total API-equivalent spend", ""],
  ]) {
    const payload = publishedDailySeries({ days });
    const documentRef = fakeDocument(), container = documentRef.createElement("div");
    renderCommunityDailySeries({ documentRef, container, payload,
      cache: { fetchedAt: "2026-08-08T02:00:00.000Z", ageMs: 3600000 } });
    const card = container.descendants().find(element => element.className === "snapshot-quality-grid").children[1];
    assert.equal(card.children[0].textContent, title, label);
    assert.equal(card.children[1].textContent, value, label);
    const notices = () => container.descendants().filter(element => element.className === "catalog-pricing-note")
      .map(element => element.text);
    assert.deepEqual(notices(), notice ? [notice] : [], label);
    assert.doesNotMatch(container.text, /Repricing pending/u, label);
    assert.equal(container.text.includes("unrecognized pricing version"),
      notice.includes("unrecognized pricing version"), label);
    assert.match(card.children[2].textContent, /not an actual bill/u, label);
    assert.doesNotMatch(container.text, /9,999/u, label);
    const normalized = normalizeCommunityDailySeries(payload);
    assert.equal(normalized.days[0].day, "2026-08-06", label);
    assert.equal(normalized.days[0].revision, 2, label);
    assert.equal(normalized.days[0].releasedAt, days[0].releasedAt, label);
    assert.deepEqual(normalized.days[0].apiEquivalentSpend, days[0].payload.apiEquivalentSpend, label);
    assert.deepEqual(payload.days, days, "rendering must never reprice or restamp the publication");
    const cached = JSON.parse(JSON.stringify(projectCommunityDailyPayloadForCache(payload)));
    renderCommunityDailySeries({ documentRef, container, payload: cached,
      cache: { fetchedAt: "2026-08-08T02:00:00.000Z", ageMs: 3600000 } });
    const restoredCard = container.descendants().find(element => element.className === "snapshot-quality-grid").children[1];
    assert.equal(restoredCard.text, card.text, `${label}: cache reload retains the original estimate and pricing notice`);
    assert.deepEqual(notices(), notice ? [notice] : [], label);
    const restored = normalizeCommunityDailySeries(cached).days[0];
    assert.deepEqual(restored.apiEquivalentSpend, normalized.days[0].apiEquivalentSpend, label);
    assert.equal(restored.releasedAt, normalized.days[0].releasedAt, label);
    assert.equal(restored.revision, normalized.days[0].revision, label);
  }
  for (const [label, overrides] of [
    ["malformed registry", { registrySha256: `${terraRegistry.registrySha256} ` }],
    ["non-string registry", { registrySha256: null }],
    ["malformed method", { pricingMethodVersion: "server-api-price-equivalent-v0.6 " }],
  ]) {
    const malformed = publishedDailySeries({ days: [day("2026-08-06", { ...terraRegistry, ...overrides })] });
    const before = structuredClone(malformed);
    const documentRef = fakeDocument(), container = documentRef.createElement("div");
    renderCommunityDailySeries({ documentRef, container, payload: malformed });
    const card = container.descendants().find(element => element.className === "snapshot-quality-grid").children[1];
    assert.equal(card.children[1].textContent, "—", label);
    assert.equal(card.children[2].textContent, "API-equivalent spend unavailable; not an actual bill", label);
    assert.equal(normalizeCommunityDailySeries(malformed).days[0].apiEquivalentSpend, null, label);
    assert.deepEqual(malformed, before, label);
  }
  const invalid = { ...historical, fullyPricedUsageEvents: 119 };
  const payload = publishedDailySeries({ days: [day("2026-08-06", invalid)] });
  const documentRef = fakeDocument(), container = documentRef.createElement("div");
  renderCommunityDailySeries({ documentRef, container, payload });
  const card = container.descendants().find(element => element.className === "snapshot-quality-grid").children[1];
  assert.equal(card.children[1].textContent, "—", "invalid conservation cannot become a published estimate");
  assert.equal(card.children[2].textContent, "API-equivalent spend unavailable; not an actual bill");
});

test("retained kernel prices keep their provenance before a pin, with a signed catalog and after rollback", () => {
  const kernel10 = {
    pricingMethodVersion: "server-api-price-equivalent-v0.5",
    registrySha256: "48119389ecbcaced58837bc24fa852c3c4a99835289b417e69f34fb0166a63b9",
  };
  const kernel28 = {
    pricingMethodVersion: "server-api-price-equivalent-v0.6",
    registrySha256: "eca860219a79a24a2cc1ba07471e2ecc321281508dc7e8d48412deef77609c77",
  };
  const compiled = {
    pricingMethodVersion: kernel28.pricingMethodVersion,
    registrySha256: "831a2bceaec118f1d29a4e2c81d9c5b807598075860a50b3efe80541b36b5b3f",
  };
  const signed = { ...compiled, manifestVersion: 3, manifestDigest: "c".repeat(64),
    catalogVersion: "reviewed-3", publishedAt: "2026-08-01T00:00:00Z" };
  const check = (fields, identities, notice) => {
    const days = identities.map((identity, index) => publishedDailyDay(`2026-08-0${index + 5}`, 2, {
      payload: { apiEquivalentSpend: {
        basis: "reported_usage_event_time_api_price_equivalent_v1", currency: "USD", knownCostUsd: 2,
        coverage: "complete", usageEvents: 120, fullyPricedUsageEvents: 120, partiallyPricedUsageEvents: 0,
        unpricedUsageEvents: 0, ...identity,
      } },
    }));
    const payload = publishedDailySeries({ ...fields, days });
    const original = structuredClone(payload);
    const persisted = JSON.parse(JSON.stringify(projectCommunityDailyPayloadForCache(payload)));
    assert.deepEqual(normalizeCommunityDailySeries(persisted, { retained: true }), normalizeCommunityDailySeries(payload));
    for (const input of [payload, persisted]) {
      const documentRef = fakeDocument(), container = documentRef.createElement("div");
      renderCommunityDailySeries({ documentRef, container, payload: input });
      const card = container.descendants().find(element => element.className === "snapshot-quality-grid").children[1];
      assert.equal(card.children[1].textContent, `$${2 * days.length}`);
      assert.equal(card.children[0].textContent, notice ? "Total published API-equivalent estimates" : "Total API-equivalent spend");
      const notes = container.descendants().filter(element => element.className === "catalog-pricing-note");
      assert.deepEqual(notes.map(element => element.text), notice ? [notice] : []);
      assert.equal(container.text.includes("unrecognized pricing version"), notice.includes("unrecognized pricing version"));
      assert.equal(container.text.includes("earlier pricing"), notice.includes("earlier pricing"));
      assert.doesNotMatch(container.text, /Repricing pending/u);
    }
    assert.deepEqual(payload, original);
  };
  const earlier = "Published estimates use earlier pricing.";
  const mixed = "Some published estimates use earlier pricing.";
  const unknown = "Published estimates include an unrecognized pricing version.";
  for (const fields of [{}, { catalogPricing: signed }, { compiledCatalogPricing: compiled }]) {
    check(fields, [kernel10], earlier);
    check(fields, [kernel28], earlier);
    check(fields, [kernel10, kernel28, compiled], mixed);
    check(fields, [compiled], "");
    check(fields, [{ ...kernel28, pricingMethodVersion: kernel10.pricingMethodVersion }], unknown);
    check(fields, [kernel28, { ...compiled, registrySha256: "a".repeat(64) }], `${mixed} ${unknown}`);
  }
  // Active and malformed descriptors must never fall back to a static claim of current pricing.
  check({ catalogPricing: { ...signed, registrySha256: "a".repeat(64) } }, [compiled], unknown);
  check({ catalogPricing: { ...signed, manifestDigest: "malformed" } }, [compiled], unknown);
  check({ compiledCatalogPricing: { ...compiled, registrySha256: null } }, [kernel28], unknown);
  check({ catalogPricing: { ...signed, ...kernel28 } }, [kernel28], "");
});

test("published pricing notices retain their meaning in every shipped language", () => {
  for (const locale of SUPPORTED_LOCALES) {
    for (const identity of ["historical", "mixed", "unknown"]) {
      const key = identity === "unknown" ? "community.daily.publishedPricing.unknown" : `community.daily.catalogPricing.${identity}`;
      const notice = translate(key, {}, locale);
      assert.notEqual(notice, key, `${locale}: ${identity}`);
      assert.ok(notice.length > 0);
    }
  }
});

test("community spend coverage wording is translated in every shipped language", () => {
  for (const [locale, label, detail] of [
    ["en-US", "Total API-equivalent spend", "API-equivalent spend unavailable; not an actual bill"],
    ["zh-Hans", "API 等值总支出", "API 等值支出不可用；非实际账单"],
    ["es", "Gasto total equivalente de API", "Gasto equivalente de API no disponible; no es una factura real"],
  ]) {
    const documentRef = fakeDocument();
    documentRef.documentElement.lang = locale;
    const container = documentRef.createElement("div");
    renderCommunityDailySeries({ documentRef, container, payload: publishedDailySeries() });
    assert.ok(container.text.includes(label), locale);
    assert.ok(container.text.includes(detail), locale);
  }
});

test("daily table columns share one unit chosen from the column maximum", () => {
  const format = communityDailyColumnFormatter([44, 986, 1_700]);
  assert.deepEqual(
    [44, 986, 1_700].map(format),
    ["0.0K", "1.0K", "1.7K"],
  );
  const plain = communityDailyColumnFormatter([1, 44, 986]);
  assert.deepEqual([1, 44, 986].map(plain), ["1", "44", "986"]);
  const millions = communityDailyColumnFormatter([950_000, 2_400_000]);
  assert.deepEqual(
    [950_000, 2_400_000].map(millions),
    ["0.9M", "2.4M"],
  );
});

test("the daily series degrades honestly without a service or published days", () => {
  for (const [payload, expectedState, marker] of [
    [null, "service_unavailable", /temporarily unavailable/u],
    [{ schemaVersion: "wrong" }, "unsupported_schema", /cannot be displayed safely/u],
    [publishedDailySeries({ days: [] }), "none_published", /No daily community activity/u],
  ]) {
    const documentRef = fakeDocument();
    const container = documentRef.createElement("div");
    const stateNode = documentRef.createElement("span");
    const state = renderCommunityDailySeries({
      documentRef,
      container,
      stateNode,
      payload,
    });
    assert.equal(state, expectedState);
    assert.equal(stateNode.textContent, "Daily series unavailable");
    assert.equal(stateNode.className, "evidence-chip neutral");
    assert.match(container.text, marker, expectedState);
    for (const absent of ["table", "svg"]) {
      assert.equal(
        container.descendants().some(({ tag }) => tag === absent),
        false,
        `${expectedState}: ${absent}`,
      );
    }
  }
});

test("the public site hosts the daily series containers", async () => {
  const html = await readFile(SITE_HTML, "utf8");
  assert.match(html, /id="community-daily-result"/u);
  assert.match(html, /id="community-daily-state"/u);
  assert.match(html, /Community activity over time/u);
  assert.match(html, /Delayed, aggregate daily totals from optional contributions\./u);
  assert.doesNotMatch(html, /latest published revision/u);
  const source = await readFile(SITE_SOURCE, "utf8");
  assert.match(source, /renderCommunityDailySeries/u);
  assert.match(source, /communityDaily\(options\)/u);
  assert.match(source, /createCommunityRefresh/u);
  assert.doesNotMatch(source, /communityStats|renderCommunitySnapshot/u);
});

test("the daily chart model maps published days honestly", () => {
  // Non-published states produce no chart at all.
  for (const payload of [
    null,
    { schemaVersion: "wrong" },
    publishedDailySeries({ days: [] }),
  ]) {
    assert.equal(
      buildCommunityDailyChartModel(normalizeCommunityDailySeries(payload)),
      null,
    );
  }

  // A two-day series is sparse: both days chart, and the line stays one
  // connected segment because the days are calendar-adjacent.
  const sparse = buildCommunityDailyChartModel(
    normalizeCommunityDailySeries(publishedDailySeries()),
  );
  assert.equal(sparse.sparse, true);
  assert.deepEqual(sparse.bars.map(({ day }) => day), ["2026-08-06", "2026-08-07"]);
  assert.equal(sparse.tokenSegments.length, 1);
  assert.equal(sparse.tokenSegments[0].length, 2);
  assert.deepEqual(sparse.dayTicks.map(({ day }) => day), ["2026-08-06", "2026-08-07"]);
  assert.equal(sparse.tickLabelStyle, "day");
  assert.ok(sparse.bars[0].x < sparse.bars[1].x, "bars advance with the calendar");

  // Events scale from zero on the left axis; all tokens scale on the right.
  assert.equal(sparse.eventsTicks[0].value, 0);
  assert.equal(sparse.eventsTicks[0].y, sparse.plot.bottom);
  assert.ok(
    sparse.eventsTicks[sparse.eventsTicks.length - 1].value >= 120,
    "the events axis covers the maximum usage-event total",
  );
  assert.ok(
    sparse.tokenTicks[sparse.tokenTicks.length - 1].value >= 1500,
    "the token axis covers the maximum all-token total",
  );
});

test("the daily chart model renders unpublished days as gaps, not zeros", () => {
  const series = normalizeCommunityDailySeries(publishedDailySeries({
    days: [
      publishedDailyDay("2026-08-01", 1),
      publishedDailyDay("2026-08-02", 1),
      publishedDailyDay("2026-08-05", 2),
    ],
  }));
  const model = buildCommunityDailyChartModel(series);
  assert.equal(model.sparse, false);
  assert.equal(model.bars.length, 3, "only published days draw a bar");
  // The token line breaks at the two-day publication gap: one connected
  // segment for the adjacent days, then an isolated single-point segment.
  assert.deepEqual(
    model.tokenSegments.map((segment) => segment.map(({ day }) => day)),
    [["2026-08-01", "2026-08-02"], ["2026-08-05"]],
  );
  const positions = model.bars.map(({ x }) => x);
  assert.ok(positions[0] < positions[1] && positions[1] < positions[2]);
  // The gap is proportional on the date axis: three days of silence spread
  // the last bar further from the second than the second from the first.
  assert.ok(
    positions[2] - positions[1] > (positions[1] - positions[0]) * 2,
    "missing days occupy axis space instead of collapsing",
  );
});

test("the daily chart model thins ticks and bars for a year of days", () => {
  const days = [];
  const start = Date.parse("2025-08-10T00:00:00.000Z");
  for (let offset = 0; offset < 366; offset += 3) {
    const day = new Date(start + offset * 86_400_000).toISOString().slice(0, 10);
    days.push(publishedDailyDay(day, 1));
  }
  const series = normalizeCommunityDailySeries(publishedDailySeries({
    from: "2025-08-10",
    to: "2026-08-10",
    days,
  }));
  assert.equal(series.state, "published");
  const model = buildCommunityDailyChartModel(series);
  assert.equal(model.sparse, false);
  assert.equal(model.bars.length, days.length);
  assert.ok(model.dayTicks.length <= 6, "a year keeps a handful of date ticks");
  assert.equal(model.tickLabelStyle, "month", "long spans label ticks by month");
  assert.ok(model.barWidth >= 1, "bars stay visible");
  const slotWidth = (model.plot.right - model.plot.left) / model.spanDays;
  assert.ok(model.barWidth <= slotWidth, "bars never overlap their neighbours");
  for (const tick of model.dayTicks) {
    assert.match(tick.day, /^\d{4}-\d{2}-\d{2}$/u);
    assert.ok(tick.x >= model.plot.left && tick.x <= model.plot.right);
  }
});

test("all-token totals count disjoint inputs and combined output exactly once", () => {
  const day = publishedDailyDay("2026-08-06", 1);
  Object.assign(day.payload.totals, {
    inputUncachedTokens: 100,
    inputCacheReadTokens: 200,
    inputCacheWriteTokens: 300,
    outputTextTokens: 40,
    outputReasoningTokens: 60,
    outputCombinedTokens: 100,
  });
  const payload = publishedDailySeries({ days: [day] });
  const model = buildCommunityDailyChartModel(normalizeCommunityDailySeries(payload));
  assert.equal(model.tokenPoints[0].allTokens, 700);
  const documentRef = fakeDocument();
  const container = documentRef.createElement("div");
  renderCommunityDailySeries({ documentRef, container, payload });
  const summaryValues = container.descendants()
    .filter(({ tag }) => tag === "dd").map(({ textContent }) => textContent);
  assert.equal(summaryValues[3], "700");
  const tableRow = container.descendants().filter(({ tag }) => tag === "tr")[1];
  assert.equal(tableRow.children[4].textContent, "700");
  assert.doesNotMatch(container.text, /Output tokens/u);
});

test("unsafe all-token sums stay unavailable and break the token line", () => {
  const invalidDay = publishedDailyDay("2026-08-07", 1);
  invalidDay.payload.totals.inputUncachedTokens = Number.MAX_SAFE_INTEGER;
  const payload = publishedDailySeries({ days: [
    publishedDailyDay("2026-08-06", 1), invalidDay,
    publishedDailyDay("2026-08-08", 1),
  ] });
  const model = buildCommunityDailyChartModel(normalizeCommunityDailySeries(payload));
  assert.equal(model.bars.length, 3, "valid event totals still render");
  assert.deepEqual(model.tokenSegments.map((segment) => segment.map(({ day }) => day)),
    [["2026-08-06"], ["2026-08-08"]]);
  const documentRef = fakeDocument();
  const container = documentRef.createElement("div");
  renderCommunityDailySeries({ documentRef, container, payload });
  const summaryValues = container.descendants()
    .filter(({ tag }) => tag === "dd").map(({ textContent }) => textContent);
  assert.equal(summaryValues[3], "—");
  const invalidRow = container.descendants().filter(({ tag }) => tag === "tr")[2];
  assert.equal(invalidRow.children[4].textContent, "—");
});

test("all-token activity labels preserve their meaning in every shipped language", () => {
  for (const [locale, label, detail] of [
    ["en-US", "All tokens counted", "Input and output across 2 shared days"],
    ["zh-Hans", "已计入的全部 token", "跨 2 个共享日期的输入与输出"],
    ["es", "Todos los tokens contabilizados", "Entrada y salida en 2 días compartidos"],
  ]) {
    const documentRef = fakeDocument();
    documentRef.documentElement.lang = locale;
    const container = documentRef.createElement("div");
    renderCommunityDailySeries({ documentRef, container, payload: publishedDailySeries() });
    assert.ok(container.text.includes(label), locale);
    assert.ok(container.text.includes(detail), locale);
  }
});

test("the daily chart keeps an all-zero token series on the baseline", () => {
  // A genuine series of zeros must stay on the baseline, not invent activity.
  const series = normalizeCommunityDailySeries(publishedDailySeries({
    days: [
      publishedDailyDay("2026-08-06", 1, {
        payload: {
          totals: {
            ...publishedDailyDay("2026-08-06", 1).payload.totals,
            inputUncachedTokens: 0,
            outputCombinedTokens: 0,
          },
        },
      }),
      publishedDailyDay("2026-08-07", 1, {
        payload: {
          totals: {
            ...publishedDailyDay("2026-08-07", 1).payload.totals,
            inputUncachedTokens: 0,
            outputCombinedTokens: 0,
          },
        },
      }),
    ],
  }));
  const model = buildCommunityDailyChartModel(series);
  for (const point of model.tokenPoints) {
    assert.equal(point.y, model.plot.bottom);
  }
});

function allowanceBlock(overrides = {}) {
  return {
    basis: "seven_day_codex_pro20x_equivalent_personal_plans_trailing_30d",
    limitId: "codex",
    referencePlanType: "pro",
    normalization: "pro_x1_prolite_x4_plus_x20",
    windowDurationMinutes: 10_080,
    trailingDays: 30,
    qualification: "shared_reset_fit_gates_25pp_span_floor",
    spanFloorPp: 25,
    fitCount: 5,
    participantCount: 1,
    centralUsd: 1879,
    band80Usd: { lowerUsd: 1500, upperUsd: 2300 },
    ...overrides,
  };
}

function allowanceDay(day, allowance, revision = 1) {
  return publishedDailyDay(day, revision, { payload: { allowance } });
}

test("the daily normalizer treats the allowance block as additive and per-day", () => {
  // Old revisions without the block stay renderable: allowance is null, the
  // day itself survives.
  const withoutBlock = normalizeCommunityDailySeries(publishedDailySeries());
  assert.equal(withoutBlock.state, "published");
  assert.equal(withoutBlock.days[0].allowance, null);

  const published = normalizeCommunityDailySeries(publishedDailySeries({
    days: [allowanceDay("2026-08-06", allowanceBlock())],
  }));
  assert.equal(published.state, "published");
  assert.deepEqual(published.days[0].allowance, {
    fitCount: 5,
    participantCount: 1,
    centralUsd: 1879,
    band80Usd: { lowerUsd: 1500, upperUsd: 2300 },
  });

  // The honest zero-estimate day: block present, no claim.
  const empty = normalizeCommunityDailySeries(publishedDailySeries({
    days: [allowanceDay("2026-08-06", allowanceBlock({
      fitCount: 0,
      participantCount: 0,
      centralUsd: null,
      band80Usd: null,
    }))],
  }));
  assert.deepEqual(empty.days[0].allowance, {
    fitCount: 0,
    participantCount: 0,
    centralUsd: null,
    band80Usd: null,
  });

  // Invalid blocks collapse to per-day-absent, never to unsupported_schema:
  // the activity series must keep rendering even if the allowance claim is
  // malformed.
  for (const [label, hostile] of [
    ["unknown basis", allowanceBlock({ basis: "five_hour_trailing_7d" })],
    ["wrong reference plan", allowanceBlock({ referencePlanType: "prolite" })],
    ["altered normalization", allowanceBlock({
      normalization: "pro_x1_prolite_x5_plus_x20",
    })],
    ["missing normalization", allowanceBlock({ normalization: undefined })],
    ["negative fit count", allowanceBlock({ fitCount: -1 })],
    ["missing central with fits", allowanceBlock({ centralUsd: null })],
    ["zero-dollar central", allowanceBlock({ centralUsd: 0 })],
    ["inverted band", allowanceBlock({ band80Usd: { lowerUsd: 9, upperUsd: 3 } })],
    ["participants without fits", allowanceBlock({ participantCount: 0 })],
    [
      "estimate on a zero-fit day",
      allowanceBlock({ fitCount: 0, participantCount: 0, band80Usd: null }),
    ],
  ]) {
    const series = normalizeCommunityDailySeries(publishedDailySeries({
      days: [allowanceDay("2026-08-06", hostile)],
    }));
    assert.equal(series.state, "published", label);
    assert.equal(series.days[0].allowance, null, label);
  }

  // A missing band is legitimate below the fit minimum.
  const bandless = normalizeCommunityDailySeries(publishedDailySeries({
    days: [allowanceDay("2026-08-06", allowanceBlock({
      fitCount: 2,
      band80Usd: null,
    }))],
  }));
  assert.deepEqual(bandless.days[0].allowance, {
    fitCount: 2,
    participantCount: 1,
    centralUsd: 1879,
    band80Usd: null,
  });
});

test("the allowance chart model maps estimates honestly and slices ranges", () => {
  // No allowance-bearing day anywhere: no model.
  assert.equal(
    buildCommunityAllowanceChartModel(
      normalizeCommunityDailySeries(publishedDailySeries()),
    ),
    null,
  );

  const series = normalizeCommunityDailySeries(publishedDailySeries({
    from: "2025-08-10",
    to: "2026-08-10",
    days: [
      allowanceDay("2026-04-01", allowanceBlock({
        fitCount: 1,
        band80Usd: null,
        centralUsd: 900,
      })),
      allowanceDay("2026-08-01", allowanceBlock({ centralUsd: 1700 })),
      allowanceDay("2026-08-02", allowanceBlock({ centralUsd: 1800 })),
      // A published day whose estimate has not accrued: a gap, not a zero.
      allowanceDay("2026-08-03", allowanceBlock({
        fitCount: 0,
        participantCount: 0,
        centralUsd: null,
        band80Usd: null,
      })),
      allowanceDay("2026-08-05", allowanceBlock({
        fitCount: 12,
        centralUsd: 1879,
      })),
    ],
  }));
  assert.equal(series.state, "published");

  const all = buildCommunityAllowanceChartModel(series);
  assert.equal(all.dots.length, 4, "only estimate-bearing days become points");
  // The central line breaks at the April-to-August gap, at the estimate-free
  // Aug 3, and around the isolated Aug 5 point.
  assert.deepEqual(
    all.centralSegments.map((segment) => segment.map(({ day }) => day)),
    [["2026-04-01"], ["2026-08-01", "2026-08-02"], ["2026-08-05"]],
  );
  // The band renders only where days published one: April's one-fit day has
  // no band, so band segments cover the banded August days only.
  assert.deepEqual(
    all.bandSegments.map((segment) => segment.map(({ day }) => day)),
    [["2026-08-01", "2026-08-02"], ["2026-08-05"]],
  );
  // Dot radius grows with fit count: the 12-fit day out-weighs the 1-fit day.
  const radiusByDay = new Map(all.dots.map(({ day, radius }) => [day, radius]));
  assert.ok(radiusByDay.get("2026-08-05") > radiusByDay.get("2026-04-01"));
  // The dollar axis covers the largest published claim (the band top).
  assert.ok(all.dollarTicks[all.dollarTicks.length - 1].value >= 2300);
  assert.ok(all.dollarTicks[0].value > 0, "allowance history uses a data-derived positive floor");
  // The latest point carries the honest counts the headline renders.
  assert.equal(all.latest.day, "2026-08-05");
  assert.equal(all.latest.fitCount, 12);
  assert.equal(all.latest.participantCount, 1);
  assert.equal(all.sparse, false);

  // Range slicing anchors at the latest published day (2026-08-05): a 30-day
  // range keeps the August points and drops April.
  const thirty = buildCommunityAllowanceChartModel(series, { rangeDays: 30 });
  assert.deepEqual(thirty.dots.map(({ day }) => day), [
    "2026-08-01",
    "2026-08-02",
    "2026-08-05",
  ]);

  // A range with estimates outside it produces no model — the renderer's
  // "none in this range" state, distinct from "still accumulating".
  const twoDays = buildCommunityAllowanceChartModel(series, { rangeDays: 1 });
  assert.equal(twoDays.dots.length, 1);
  assert.equal(twoDays.sparse, true);
});

test("the allowance section renders the estimate with its visible caveat", () => {
  const documentRef = fakeDocument();
  const container = documentRef.createElement("div");
  const stateNode = documentRef.createElement("span");
  const state = renderCommunityAllowanceSection({
    documentRef,
    container,
    stateNode,
    payload: publishedDailySeries({
      days: [
        allowanceDay("2026-08-06", allowanceBlock({
          fitCount: 4,
          centralUsd: 1700,
        })),
        allowanceDay("2026-08-07", allowanceBlock({
          fitCount: 5,
          centralUsd: 1879,
        })),
      ],
    }),
  });
  assert.equal(state, "published");
  assert.equal(stateNode.textContent, "Allowance estimates available");
  assert.equal(stateNode.className, "evidence-chip");
  // The headline claim, in dollars, with the per-window qualification.
  assert.match(container.text, /\$1,879/u);
  assert.match(container.text, /per 7 days, API-price equivalent/u);
  // The plausible range is spelled out beside the central number.
  assert.match(container.text, /\$1,500/u);
  assert.match(container.text, /\$2,300/u);
  // The source count is visible copy, not a tooltip; it does not imply a
  // unique person or verified provider account.
  assert.match(container.text, /from 1 contribution source\b/u);
  assert.match(container.text, /5 qualifying reset fits in the trailing 30 days/u);
  assert.match(container.text, /Latest published estimate \(Aug 7, 2026\)/u);
  assert.doesNotMatch(container.text, /Latest published estimate \(Aug 6, 2026\)/u);
  // The methodology stays available inside the source disclosure, without a
  // second visible paragraph below the aggregate chart.
  const methodDetails = container.descendants().find(element => element.className === "snapshot-disclosure-details");
  assert.ok(methodDetails);
  assert.match(methodDetails.text, /Pro ×1, Pro 5x ×4, Plus ×20/u);
  assert.match(methodDetails.text, /40-point observed-span floor/u);
  assert.equal(container.children.at(-1).className, "community-daily-chart community-allowance-chart");
  // Chart present with band, line, and fit dots; sparse two-point series
  // carries the still-filling note.
  const svg = container.descendants().find(({ tag }) => tag === "svg");
  assert.ok(svg, "the allowance section renders its inline SVG chart");
  assert.ok(svg.descendants().some((element) => (
    element.attributes.get("class") === "allowance-central-line"
  )));
  assert.ok(svg.descendants().some((element) => (
    element.attributes.get("class") === "allowance-band-area"
  )));
  assert.equal(
    svg.descendants().filter((element) => (
      element.attributes.get("class") === "allowance-fit-dot"
    )).length,
    2,
  );
  assert.match(container.text, /still filling/u);
});

test("the allowance section degrades honestly through every state", () => {
  // Not published at all: fixed state copy, neutral chip.
  for (const [payload, expectedState, marker] of [
    [null, "service_unavailable", /temporarily unavailable/u],
    [{ schemaVersion: "wrong" }, "unsupported_schema", /cannot be displayed safely/u],
    [publishedDailySeries({ days: [] }), "none_published", /No community days/u],
  ]) {
    const documentRef = fakeDocument();
    const container = documentRef.createElement("div");
    const stateNode = documentRef.createElement("span");
    const state = renderCommunityAllowanceSection({
      documentRef,
      container,
      stateNode,
      payload,
    });
    assert.equal(state, expectedState);
    assert.equal(stateNode.textContent, "Allowance estimates unavailable");
    assert.equal(stateNode.className, "evidence-chip neutral");
    assert.match(container.text, marker, expectedState);
  }

  // A basis cutover never renders a partly rebuilt merged history.
  {
    const documentRef = fakeDocument();
    const container = documentRef.createElement("div");
    const stateNode = documentRef.createElement("span");
    const state = renderCommunityAllowanceSection({
      documentRef,
      container,
      stateNode,
      payload: publishedDailySeries({ allowanceState: "updating" }),
    });
    assert.equal(state, "allowance_updating");
    assert.equal(stateNode.textContent, "Merged history updating");
    assert.match(container.text, /Daily activity remains available/u);
  }

  // Published days exist but no estimate has accrued anywhere.
  {
    const documentRef = fakeDocument();
    const container = documentRef.createElement("div");
    const stateNode = documentRef.createElement("span");
    const state = renderCommunityAllowanceSection({
      documentRef,
      container,
      stateNode,
      payload: publishedDailySeries(),
    });
    assert.equal(state, "estimates_accumulating");
    assert.equal(stateNode.textContent, "Estimates still accumulating");
    assert.match(container.text, /still accumulating/u);
    assert.equal(
      container.descendants().some(({ tag }) => tag === "svg"),
      false,
    );
  }

  // Estimates exist, but the selected range excludes all of them.
  {
    const documentRef = fakeDocument();
    const container = documentRef.createElement("div");
    const stateNode = documentRef.createElement("span");
    const state = renderCommunityAllowanceSection({
      documentRef,
      container,
      stateNode,
      payload: publishedDailySeries({
        from: "2025-08-10",
        to: "2026-08-10",
        days: [
          allowanceDay("2026-04-01", allowanceBlock()),
          publishedDailyDay("2026-08-07", 1),
        ],
      }),
      rangeDays: 30,
    });
    assert.equal(state, "no_estimates_in_range");
    assert.match(container.text, /No allowance estimates fall inside this range/u);
  }
});

test("the allowance section follows the active UI language", () => {
  const documentRef = fakeDocument();
  documentRef.documentElement.lang = "zh-Hans";
  const container = documentRef.createElement("div");
  const stateNode = documentRef.createElement("span");
  renderCommunityAllowanceSection({
    documentRef,
    container,
    stateNode,
    payload: publishedDailySeries({
      days: [allowanceDay("2026-08-07", allowanceBlock())],
    }),
  });
  assert.equal(stateNode.textContent, "额度估计可用");
  assert.match(container.text, /来自 1 个贡献来源/u);
});

test("source-count labels and overlap disclosure render in every public language", () => {
  for (const [locale, sourceLabel, pluralLabel, identity, overlap] of [
    ["en-US", "contribution source", "contribution sources", "not a unique person or verified OpenAI account", "overlapping history"],
    ["zh-Hans", "个贡献来源", "个贡献来源", "不代表唯一用户或经验证的 OpenAI 账户", "重叠历史"],
    ["es", "fuente de contribución", "fuentes de contribución", "no una persona única ni una cuenta de OpenAI verificada", "historial solapado"],
  ]) {
    for (const count of [1, 3]) {
      const documentRef = fakeDocument();
      documentRef.documentElement.lang = locale;
      const container = documentRef.createElement("div");
      const payload = publishedDailySeries({ days: [allowanceDay("2026-08-07", allowanceBlock({ participantCount: count }))] });
      const before = structuredClone(payload);
      assert.equal(renderCommunityAllowanceSection({ documentRef, container, payload }), "published");
      assert.ok(container.text.includes(`${count} ${count === 1 ? sourceLabel : pluralLabel}`), locale);
      assert.ok(container.text.includes(identity), locale);
      assert.ok(container.text.includes(overlap), locale);
      assert.deepEqual(payload, before, "presentation must not change sample counts or estimates");
      const daily = documentRef.createElement("div");
      renderCommunityDailySeries({ documentRef, container: daily, payload });
      assert.ok(daily.text.includes(identity), locale);
      assert.ok(daily.text.includes(overlap), locale);
    }
  }
});

test("the catalog network disclosure names its destination, sharing independence and offline use in every locale", async () => {
  const privacy = await readFile(PRIVACY_HTML, "utf8");
  const key = "privacy.network.catalog";
  assert.ok(privacy.includes(`data-i18n="${key}">${translate(key, {}, "en-US")}</p>`));
  for (const [locale, sharing, offline] of [
    ["en-US", "even with sharing off", "works offline"],
    ["zh-Hans", "即使已关闭共享", "可离线使用"],
    ["es", "desactivado el envío", "sin conexión"],
  ]) {
    const copy = translate(key, {}, locale);
    for (const term of ["tibotattle.com", "IP", sharing, offline]) assert.ok(copy.includes(term), locale);
  }
});

test("public sample privacy paragraphs have explicit translations and retain the legacy snapshot boundary", async () => {
  const privacy = await readFile(PRIVACY_HTML, "utf8");
  for (const key of ["community.privacy.heading", "community.privacy.sample", "community.privacy.smallSample", "community.privacy.publicationRules"]) {
    assert.ok(privacy.includes(`data-i18n="${key}"`));
    for (const locale of ["en-US", "es", "zh-Hans"]) {
      const copy = translate(key, {}, locale);
      assert.notEqual(copy, key);
      assert.ok(copy.length > (key === "community.privacy.heading" ? 2 : 30));
      if (locale !== "en-US") assert.notEqual(copy, translate(key, {}, "en-US"));
    }
  }
});

test("Intel download rendering stays independent and refuses partial or ARM metadata", () => {
  const metadata = {
    "usage-monitor-installer-url": "https://downloads.example.org/TiboTattle-1.2.3-macOS-arm64.dmg",
    "usage-monitor-installer-version": "1.2.3",
    "usage-monitor-installer-sha256": "a".repeat(64),
    "usage-monitor-installer-bytes": "12000000",
    "usage-monitor-minimum-macos": "13.0",
    "usage-monitor-architectures": "arm64",
    "usage-monitor-release-notes-url": "https://example.org/releases/1.2.3",
    "usage-monitor-privacy-url": "https://example.org/privacy",
    "usage-monitor-security-url": "https://example.org/security",
    "usage-monitor-support-url": "https://example.org/support",
  };
  const intel = {
    "usage-monitor-intel-installer-url": "https://downloads.example.org/TiboTattle-1.2.3-macOS-x64.dmg",
    "usage-monitor-intel-installer-version": "1.2.3",
    "usage-monitor-intel-installer-sha256": "b".repeat(64),
    "usage-monitor-intel-installer-bytes": "13000000",
    "usage-monitor-intel-minimum-macos": "14.0",
    "usage-monitor-intel-architectures": "x64",
  };
  const documentRef = fakeDocument({ ...metadata, ...intel });
  renderPublicInstallerJourney(documentRef);
  assert.equal(documentRef.byId.get("installer-link").href, metadata["usage-monitor-installer-url"]);
  assert.equal(documentRef.byId.get("intel-installer-link").href, intel["usage-monitor-intel-installer-url"]);
  assert.equal(documentRef.byId.get("intel-installation").hidden, false);
  assert.equal(documentRef.byId.get("intel-installer-unavailable").hidden, true);
  assert.equal(documentRef.byId.get("intel-download-assurance").hidden, false);
  assert.equal(documentRef.byId.get("intel-installer-sha256-copy").dataset.checksum, "b".repeat(64));
  assert.equal(documentRef.byId.get("installer-sha256-copy").dataset.checksum, "a".repeat(64));
  assert.equal(documentRef.byId.get("intel-installer-version").textContent, "Version 1.2.3");
  assert.equal(documentRef.byId.get("intel-installer-compatibility").textContent, "macOS 14 or later · Intel");
  assert.equal(documentRef.byId.get("homebrew-install").hidden, false);
  assert.equal(documentRef.byId.get("intel-homebrew-install").hidden, false);

  // The existing release contract requires a verified, same-version pair.
  const missingPrimary = fakeDocument({ ...metadata, "usage-monitor-installer-url": "", ...intel });
  renderPublicInstallerJourney(missingPrimary);
  assert.equal(missingPrimary.byId.get("homebrew-install").hidden, true);
  assert.equal(missingPrimary.byId.get("intel-homebrew-install").hidden, true);

  for (const invalid of [
    {},
    ...Object.keys(intel).map((key) => ({ ...intel, [key]: "" })),
    { ...intel, "usage-monitor-intel-architectures": "arm64" },
    { ...intel, "usage-monitor-intel-installer-url": metadata["usage-monitor-installer-url"] },
  ]) {
    const unavailable = fakeDocument({ ...metadata, ...invalid });
    renderPublicInstallerJourney(unavailable);
    assert.equal(unavailable.byId.get("installer-link").hidden, false);
    assert.equal(unavailable.byId.get("homebrew-install").hidden, false);
    assert.equal(unavailable.byId.get("intel-homebrew-install").hidden, true);
    assert.equal(unavailable.byId.get("intel-installation").hidden, true);
    assert.equal(unavailable.byId.get("intel-installer-link").hidden, true);
    assert.equal(Object.hasOwn(unavailable.byId.get("intel-installer-link"), "href"), false);
    assert.equal(unavailable.byId.get("intel-download-assurance").hidden, true);
    assert.equal(unavailable.byId.get("intel-installer-unavailable").hidden, false);
    assert.equal(unavailable.byId.get("intel-installer-sha256-copy").dataset.checksum, undefined);
  }
});

test("the install card refuses a partially injected release", () => {
  const complete = {
    "usage-monitor-installer-url":
      "https://downloads.example.org/TiboTattle.dmg",
    "usage-monitor-installer-version": "1.2.3",
    "usage-monitor-installer-sha256": "a".repeat(64),
    "usage-monitor-installer-bytes": "12582912",
    "usage-monitor-minimum-macos": "13.0",
    "usage-monitor-architectures": "arm64",
    "usage-monitor-release-notes-url": "https://example.org/releases/1.2.3",
    "usage-monitor-privacy-url": "https://example.org/privacy",
    "usage-monitor-security-url": "https://example.org/security",
    "usage-monitor-support-url": "https://example.org/support",
  };
  const ready = fakeDocument(complete);
  const release = configuredInstallerRelease(ready);
  assert.equal(release.version, "1.2.3");
  assert.equal(formatInstallerSize(12_582_912), "12 MiB download");
  assert.equal(compactMacOSVersion("14.0"), "14");
  assert.equal(compactMacOSVersion("14.0.0"), "14");
  assert.equal(compactMacOSVersion("14.1"), "14.1");
  assert.equal(renderInstallerJourney(ready)?.version, "1.2.3");
  assert.equal(ready.byId.get("installer-link").hidden, false);
  assert.equal(ready.byId.get("installer-unavailable-action").hidden, true);
  assert.equal(
    ready.byId.get("installer-link").attributes.has("aria-disabled"),
    false,
  );
  assert.equal(ready.byId.get("installer-unavailable").hidden, true);
  assert.match(
    ready.byId.get("installer-compatibility").textContent,
    /Requires macOS 13\.0 or later · Apple silicon/u,
  );

  const compact = fakeDocument(complete);
  assert.equal(
    renderInstallerJourney(compact, {
      compactDetails: true,
      showReleaseLinks: false,
    })?.version,
    "1.2.3",
  );
  assert.equal(
    compact.byId.get("installer-compatibility").textContent,
    "macOS 13 or later · Apple silicon",
  );
  assert.equal(compact.byId.get("installer-links").hidden, true);
  for (const id of [
    "release-notes-link",
    "privacy-link",
    "security-link",
    "support-link",
  ]) {
    assert.equal(compact.byId.get(id).hidden, true, id);
    assert.equal(Object.hasOwn(compact.byId.get(id), "href"), false, id);
  }

  const assurance = fakeDocument(complete);
  const assuranceRelease = configuredInstallerRelease(assurance);
  assert.equal(renderInstallerAssurance(assurance, assuranceRelease), assuranceRelease);
  assert.equal(assurance.byId.get("download-assurance").hidden, false);
  assert.equal(renderInstallerAssurance(assurance, undefined), null);
  assert.equal(assurance.byId.get("download-assurance").hidden, true);

  for (
    const [name, hostile] of [
      ["usage-monitor-installer-url", "http://downloads.example.org/x.dmg"],
      ["usage-monitor-installer-url", "https://downloads.example.org/x.zip"],
      ["usage-monitor-installer-sha256", "not-a-digest"],
      ["usage-monitor-installer-bytes", "0"],
      ["usage-monitor-minimum-macos", "thirteen"],
      ["usage-monitor-privacy-url", "http://example.org/privacy"],
    ]
  ) {
    const documentRef = fakeDocument({ ...complete, [name]: hostile });
    assert.equal(configuredInstallerRelease(documentRef), null, `${name}=${hostile}`);
    assert.equal(renderInstallerJourney(documentRef), null);
    assert.equal(renderInstallerAssurance(documentRef, null), null);
    assert.equal(documentRef.byId.get("download-assurance").hidden, true);
    assert.equal(documentRef.byId.get("installer-link").hidden, true);
    assert.equal(documentRef.byId.get("installer-unavailable-action").hidden, true);
    assert.equal(documentRef.byId.get("installer-unavailable").hidden, false);
    assert.equal(
      Object.hasOwn(documentRef.byId.get("installer-link"), "href"),
      false,
    );

    const publicDocument = fakeDocument({ ...complete, [name]: hostile });
    assert.equal(
      renderInstallerJourney(publicDocument, { showUnavailableAction: true }),
      null,
    );
    assert.equal(publicDocument.byId.get("installer-link").hidden, true);
    assert.equal(
      publicDocument.byId.get("installer-unavailable-action").hidden,
      false,
    );
    assert.equal(
      Object.hasOwn(publicDocument.byId.get("installer-link"), "href"),
      false,
    );
  }
});

// Every interactive panel in the feature tour is fed synthetic input. The
// labels that say so are the only thing separating a demonstration from an
// implied measurement, so they are pinned in both the served markup and the
// catalog entry the markup points at.
test("the feature tour labels every demonstration as synthetic in markup and catalog", async () => {
  const html = await readFile(SITE_HTML, "utf8");
  for (const [label, key] of [
    ["Synthetic demonstration", "site.features.insightExample"],
    ["not measured results", "site.features.insightExample"],
    ["The app’s interactive tank · illustrative allowance, not live account data.", "site.features.example"],
    ["Synthetic example week", "site.features.weekExample"],
  ]) {
    assert.ok(html.includes(label), `served markup states "${label}"`);
    assert.ok(
      translate(key, {}, "en-US").includes(label),
      `${key} states "${label}"`,
    );
    assert.ok(
      html.includes(`data-i18n="${key}"`),
      `${key} is wired for translation`,
    );
  }
  // The pace demonstration ships pre-rendered in its "way over pace" state:
  // the badge, the verdict copy and the pressed control must agree before any
  // script runs, and none of them may be untranslated literals.
  assert.match(html, /data-pace-demo data-pace="way"/u);
  assert.match(html, /data-demo-verdict data-i18n="site\.features\.wayCopy"/u);
  assert.match(html, /data-forecast-badge data-i18n="site\.features\.way"/u);
  assert.match(
    html,
    /data-demo-pace="way" aria-pressed="true"/u,
  );
  assert.match(
    html,
    /id="week-demo"[^>]*data-i18n-aria-label="site\.features\.weekLabel"/u,
  );
});

/**
 * Reports whether `index` in `html` falls inside a `<details>` element that
 * ships without the `open` attribute. A link that scrolls to content a
 * closed disclosure is hiding is worse than no link, so every published
 * anchor is checked against this rather than against a rendered page.
 */
function insideClosedDetails(html, index) {
  const tags = /<details\b([^>]*)>|<\/details>/gu;
  const open = [];
  for (let match = tags.exec(html); match !== null; match = tags.exec(html)) {
    if (match.index >= index) break;
    if (match[0].startsWith("</")) open.pop();
    else open.push(/\bopen\b/u.test(match[1]));
  }
  // A closing tag before `index` pops its frame, so anything still on the
  // stack encloses the position.
  return open.some((isOpen) => isOpen === false);
}

test("every figure on the page carries a legible TiboTattle credit", async () => {
  const styles = await readFile(new URL("../public/styles.css", import.meta.url), "utf8");
  const matrix = await readFile(
    new URL("../public/cache-reuse-matrix.css", import.meta.url),
    "utf8",
  );
  const html = await readFile(SITE_HTML, "utf8");

  // One treatment, shared by every figure that carries it.
  const shared = styles.match(
    /\.community-site \.cache-matrix-view::after,\n\.community-site \.performance-plot::after,\n\.community-site #usage-timeline-chart::after,\n\.community-site \.community-daily-chart::after \{([\s\S]*?)\n\}/u,
  );
  assert.ok(shared, "the page's figures share one credit treatment");
  const credit = shared[1];
  // The empty alternative text is what keeps generated content out of the
  // accessible tree; plain `content: "TiboTattle"` would be announced, and it
  // only repeats the wordmark the header and footer already state.
  assert.match(credit, /content:\s*"TiboTattle"\s*\/\s*"";/u);
  // It sits on top of the plot, so it must not take the chart's own hits.
  assert.match(credit, /pointer-events:\s*none;/u);
  assert.match(credit, /user-select:\s*none;/u);
  assert.match(credit, /position:\s*absolute;/u);
  assert.match(credit, /z-index:\s*2;/u);
  // Icon and wordmark, not a wash: the shipped mark at a real size, in the
  // page's display face, with no transparency dialled into it.
  assert.match(credit, /background:\s*url\("\.\/tibotattle-icon\.png"\)[^;]*13px 13px;/u);
  assert.match(credit, /font-family:\s*var\(--serif\);/u);
  assert.match(credit, /font-size:\s*11px;/u);
  assert.doesNotMatch(credit, /opacity|filter|rgb\([^)]*\/\s*\d?\d%\)/u);
  assert.ok(
    html.includes('src="./tibotattle-icon.png"'),
    "the mark the credit draws is already shipped with the page",
  );

  // Each figure is positioned against its own empty region. Identical offsets
  // across four differently shaped charts would mean none of them was placed.
  const position = (selector, expected = 1) => {
    const sheet = selector.startsWith(".cache-matrix") ? matrix : styles;
    // The shared treatment ends with one of these selectors too, so take the
    // block that actually places the credit rather than the first match.
    // `#` is not an escapable character in a unicode-mode pattern.
    const pattern = new RegExp(
      `${selector.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}::after \\{([\\s\\S]*?)\\n\\}`,
      "gu",
    );
    const bodies = [...sheet.matchAll(pattern)]
      .map((match) => match[1].replace(/\s+/gu, " ").trim())
      .filter((body) => /inset-/u.test(body) && !body.includes("content:"));
    assert.equal(
      bodies.length,
      expected,
      `${selector} states where its credit sits, once per layout it has`,
    );
    return bodies[0];
  };
  const positions = [
    // Two: the wide plot and the stacked one, switched by container width.
    position(".cache-matrix-view", 2),
    position(".community-site .performance-plot"),
    position(".community-site #usage-timeline-chart"),
    position(".community-site .community-daily-chart"),
  ];
  for (const rule of positions) {
    assert.match(rule, /inset-(block|inline)-(start|end):/u);
  }
  assert.ok(
    new Set(positions).size > 1,
    "the four figures do not all take the same corner",
  );
  // The two charts that are not positioned containers of their own have to
  // become one, or the credit escapes to the nearest ancestor that is.
  assert.match(styles, /\.community-site \.community-daily-chart \{ position: relative; \}/u);
  assert.match(
    styles,
    /\.community-site #usage-timeline-chart \{ position: relative; container-type: inline-size; \}/u,
  );
  // That lane holds a 900:150 ratio, so on a phone it is barely seventy
  // pixels tall and its series reaches every corner. The credit withdraws on
  // the lane's own width rather than covering the data it is crediting.
  assert.match(
    styles,
    /@container \(max-width: 399px\) \{[\s\S]*?\.community-site #usage-timeline-chart::after \{ content: none; \}/u,
  );

  // The cache plot switches layout on its own measured width, so its credit
  // follows the same measurement rather than a viewport breakpoint that only
  // happens to line up on one page.
  const renderer = await readFile(
    new URL("../public/cache-reuse-matrix.js", import.meta.url),
    "utf8",
  );
  const narrowAt = renderer.match(/const narrow = w < (\d+);/u);
  assert.ok(narrowAt, "the renderer states the width at which it stacks rows");
  assert.match(matrix, /\.cache-matrix-view \{[^}]*container-type: inline-size;/u);
  assert.match(
    matrix,
    new RegExp(
      `@container \\(max-width: ${Number(narrowAt[1]) - 1}px\\) \\{\\s*\\.cache-matrix-view::after \\{[^}]*inset-block-start: 3px;`,
      "u",
    ),
    "the stacked layout moves the credit at the renderer's own threshold",
  );
  const viewportBlock = matrix.match(/@media \(max-width: 540px\) \{([\s\S]*?)\n\}/u);
  assert.ok(viewportBlock, "the instrument keeps its narrow viewport rules");
  assert.doesNotMatch(
    viewportBlock[1],
    /cache-matrix-view::after/u,
    "the credit does not also answer to a viewport breakpoint",
  );

  // The hero window states the wordmark in its own title bar, so the chart
  // inside it does not state it twice.
  assert.match(
    styles,
    /\.community-site \.hero-community-allowance \.community-daily-chart::after \{\s*content: none;/u,
  );
  assert.match(html, /class="community-window-brand">\s*<img src="\.\/tibotattle-icon\.png"/u);
  // Forced palettes repaint it as solid text over the plot, so it withdraws.
  assert.match(
    matrix,
    /@media \(forced-colors: active\) \{[\s\S]*?\.cache-matrix-view::after \{ content: none; \}/u,
  );
  assert.match(
    styles,
    /@media \(forced-colors: active\) \{[\s\S]*?\.community-site \.community-daily-chart::after \{\s*content: none;/u,
  );
});

test("contribution history starts collapsed while headline figures stay in the hero", async () => {
  const html = await readFile(SITE_HTML, "utf8");
  const styles = await readFile(new URL("../public/styles.css", import.meta.url), "utf8");
  // Headline evidence stays in the hero; the volume history is supporting detail.
  assert.match(html, /<details class="community-method">/u);
  assert.match(
    html,
    /<summary id="community-method-summary"[^>]*>Explore the contribution history<\/summary>/u,
  );
  assert.equal(
    insideClosedDetails(html, html.indexOf('id="community-daily-result"')),
    true,
    "daily details remain inside the contribution history disclosure",
  );
  // The figures now lead the hero instead, so the band opens on its chart and
  // must not keep a gap where they used to sit.
  assert.match(
    styles,
    /\.community-site \.community-proof \.community-daily-chart:first-child \{\s*margin-top: 0;/u,
  );
  // When opened, the summary and heading share a single dividing rule.
  assert.match(
    styles,
    /\.community-site \.community-method\[open\] > summary \{[^}]*border-bottom: 1px solid var\(--line\);/u,
  );
  assert.match(
    styles,
    /\.community-site \.community-method\[open\] \.activity-heading \{[^}]*border-top: 0;/u,
  );
});

test("the page's major sections carry stable, reachable anchors", async () => {
  const html = await readFile(SITE_HTML, "utf8");
  const styles = await readFile(new URL("../public/styles.css", import.meta.url), "utf8");
  const anchors = [
    "install",
    "allowance",
    "community",
    "features",
    "pace",
    "usage-history",
    "cache-continuity",
    "model-speeds",
    "allowance-value",
    "how-it-works",
  ];
  for (const anchor of anchors) {
    const index = html.indexOf(`id="${anchor}"`);
    assert.ok(index >= 0, `#${anchor} is published`);
    assert.equal(
      html.indexOf(`id="${anchor}"`, index + 1),
      -1,
      `#${anchor} is defined once`,
    );
    assert.equal(
      insideClosedDetails(html, index),
      false,
      `#${anchor} is not inside a disclosure that starts closed`,
    );
  }
  // The sticky header is cleared by the root scroll padding, once, for every
  // target. A per-anchor scroll margin would stack on top of it and drop each
  // destination about a header's height too low.
  assert.match(styles, /html \{ scroll-behavior: smooth; scroll-padding-top: 95px; \}/u);
  assert.doesNotMatch(styles, /\.community-site #[a-z-]+,\s*\n/u);
  // A pasted link must move the keyboard as well as the viewport.
  for (const anchor of ["allowance", "pace", "usage-history", "cache-continuity", "model-speeds", "allowance-value"]) {
    assert.match(
      html,
      new RegExp(`id="${anchor}" tabindex="-1"`, "u"),
      `#${anchor} takes programmatic focus`,
    );
  }
  // The established destinations keep their names: the app and the header
  // already link to them.
  assert.match(html, /<a href="#how-it-works">/u);
  assert.match(html, /<a href="#community">/u);
});

test("the two closing tour cards are one component pair", async () => {
  const html = await readFile(SITE_HTML, "utf8");
  const styles = await readFile(new URL("../public/feature-tour.css", import.meta.url), "utf8");
  const section = html.slice(
    html.indexOf('<div class="tour-bottom">'),
    html.indexOf('<section class="tour-cta">'),
  );
  assert.ok(section.includes("Follow the tokens to the work."));
  assert.ok(section.includes("Personal by design."));
  // Identical header structure: both cards lead with the same head row.
  assert.equal(
    section.match(/<div class="tour-bottom-head">/gu)?.length,
    2,
    "both cards open with the same header row",
  );
  // The device mark rides inside that row instead of floating out of flow.
  assert.match(
    section,
    /<div class="tour-bottom-head">\s*<p class="tour-eyebrow" data-i18n="site\.features\.local">On your device<\/p>\s*<span class="tour-local" aria-hidden="true">◎<\/span>\s*<\/div>/u,
  );
  assert.doesNotMatch(section, /<div class="tour-local"/u);
  // Copy is unchanged: this was a layout repair, not a rewrite.
  assert.match(section, /data-i18n="site\.features\.cost">Tokens → Models → Projects → Threads<\/p>/u);
  assert.match(section, /data-i18n="site\.features\.projectsCopy">Drill into projects and threads\./u);
  assert.match(section, /data-i18n="site\.features\.privacyCopy">Your personal analysis runs locally\./u);
  // A shared row grid is what lines the titles and bodies up across columns.
  assert.match(styles, /\.tour-bottom \{[^}]*grid-template-rows: auto auto auto;[^}]*gap: 0 28px;/u);
  assert.match(styles, /\.tour-bottom article \{[^}]*grid-row: span 3;[^}]*grid-template-rows: subgrid;/u);
  // Stacked, there is nothing to align with, so the shared grid withdraws and
  // the gap between the two cards comes back.
  assert.match(
    styles,
    /@media \(max-width: 560px\) \{[\s\S]*?\.tour-bottom \{ grid-template-columns: 1fr; grid-template-rows: none; row-gap: 28px; \}[\s\S]*?\.tour-bottom article \{ grid-row: auto; display: block; \}/u,
  );
  // The header row, the title and the body keep one rhythm in both cards.
  assert.match(styles, /\.tour-bottom-head \{[^}]*min-height: 44px;[^}]*margin-bottom: 18px;/u);
  assert.match(styles, /\.tour-bottom article h3 \{ margin: 0 0 16px; \}/u);
  // The half-width card gets a title sized to itself, so neither heading has
  // to wrap while the other sits on one line.
  assert.match(
    styles,
    /\.community-site \.tour-bottom article h3 \{[^}]*font-size: clamp\(22px, 2\.2vw, 30px\);/u,
  );
  assert.doesNotMatch(styles, /\.tour-local \{[^}]*float:/u);
});

test("the community's contribution figures sit in the hero, below the download", async () => {
  const html = await readFile(SITE_HTML, "utf8");
  const styles = await readFile(new URL("../public/styles.css", import.meta.url), "utf8");
  const source = await readFile(SITE_SOURCE, "utf8");
  const view = await readFile(new URL("../public/community-view.js", import.meta.url), "utf8");

  // The host is in the hero's copy column, below the whole download cluster:
  // that ordering is the whole point, so it is asserted, not the mere
  // presence of the id. Nothing the figures do may push the download down.
  const heroStart = html.indexOf('class="product-hero"');
  const ledeIndex = html.indexOf('class="hero-lede"');
  const hostIndex = html.indexOf('id="community-contribution-summary"');
  const downloadIndex = html.indexOf('id="download"');
  const lastPanelIndex = html.indexOf('id="platform-panel-linux"');
  const heroColumnEnd = html.indexOf('class="community-window"');
  const bandIndex = html.indexOf('id="community-daily-result"');
  assert.ok(hostIndex >= 0, "the hero carries the contribution host");
  assert.ok(heroStart >= 0 && ledeIndex > heroStart);
  assert.ok(downloadIndex > ledeIndex, "the download still follows the hero lede");
  assert.ok(lastPanelIndex > downloadIndex, "the platform panels are the download cluster");
  assert.ok(hostIndex > lastPanelIndex, "the figures come after the whole download cluster");
  assert.ok(hostIndex < heroColumnEnd, "the figures stay in the hero's copy column");
  assert.ok(heroColumnEnd < bandIndex, "the activity band still follows the hero");
  // The published-platform contract slices between the last platform panel
  // and the community link and asserts what each panel does and does not
  // contain. Keeping the host after that link is what keeps it out of the
  // Linux panel's slice; before it, this markup would be read as part of it.
  const communityLinkIndex = html.indexOf('class="community-inline"');
  assert.ok(communityLinkIndex > lastPanelIndex);
  assert.ok(
    hostIndex > communityLinkIndex,
    "the figures stay outside the slice the platform contract reads",
  );
  assert.equal(
    insideClosedDetails(html, hostIndex),
    false,
    "the hero figures are not behind a disclosure that starts closed",
  );

  // The page and the renderer have to agree on the host, or the figures
  // silently stay in the band.
  assert.match(source, /summaryContainer: \$\("#community-contribution-summary"\)/u);
  // A hero host outside the rebuilt container must be replaced, never
  // appended to, or every refresh stacks another copy of the figures.
  assert.match(view, /summaryContainer\.replaceChildren\(quality\);/u);
  assert.doesNotMatch(view, /summaryContainer\.append\(/u);

  // Unlabelled in the hero, four totals read as the reader's own usage. The
  // frame is translated copy, not a literal.
  assert.match(
    html,
    /<h2\s+id="hero-contribution-heading"\s+data-i18n="community\.contribution\.heroHeading"\s*>Contributed by the community so far<\/h2>/u,
  );
  assert.match(html, /aria-labelledby="hero-contribution-heading"/u);
  const headings = SUPPORTED_LOCALES.map(
    (locale) => translate("community.contribution.heroHeading", {}, locale),
  );
  assert.equal(headings.length, 3);
  for (const heading of headings) {
    assert.notEqual(heading, "community.contribution.heroHeading");
    assert.doesNotMatch(heading, /\{/u, "the frame takes no placeholders");
  }
  assert.equal(new Set(headings).size, 3, "each locale states it in its own words");

  // Hidden unless the page holds current evidence. The renderer leaves the
  // host untouched on an unavailable or retained answer, so without this the
  // hero would keep claiming figures the page can no longer stand behind.
  assert.match(styles, /\.community-site \.hero-contribution \{ display: none; \}/u);
  assert.match(
    styles,
    /\.community-site:has\(\.community-inline\[data-live="true"\]\) \.hero-contribution \{\s*display: block;/u,
  );

  // The renderer hands over the same `dl` it writes into the band, so the
  // hero styles that markup rather than expecting different DOM.
  const cell = styles.match(
    /\.community-site \.hero-contribution \.snapshot-quality-grid > div \{([\s\S]*?)\n\}/u,
  );
  assert.ok(cell, "the hero styles the renderer's own cells");
  assert.match(cell[1], /grid-template-rows: subgrid;/u);
  assert.match(cell[1], /grid-row: span 3;/u);
  const figure = styles.match(
    /\.community-site \.hero-contribution \.snapshot-quality-grid dd \{([\s\S]*?)\n\}/u,
  );
  assert.ok(figure, "the hero figures carry their own type scale");
  assert.match(figure[1], /font-family:\s*var\(--serif\);/u);
  assert.match(figure[1], /font-variant-numeric:\s*tabular-nums;/u);
  // Each figure keeps its qualifier: a spend total that does not say it is
  // not a bill, or a count with no stated window, overstates the evidence.
  const detail = styles.match(
    /\.community-site \.hero-contribution \.snapshot-quality-grid small \{([\s\S]*?)\n\}/u,
  );
  assert.ok(detail, "the hero keeps the qualifier under each figure");
  assert.match(detail[1], /display: block;/u);
  assert.doesNotMatch(detail[1], /display: none|visibility: hidden|content-visibility/u);
});

test("the cache chart's unit noun is the same measurement in every locale", async () => {
  // The chart counts requests that followed a previous one, not user turns.
  // Two locales said "turn" while English said "follow-up", which described a
  // different measurement to a reader who could not check the English.
  const { EN_US_CATALOG, ZH_HANS_CATALOG, ES_CATALOG } = await import(
    "../public/i18n.generated.js"
  );
  const family = Object.keys(EN_US_CATALOG)
    .filter((key) => key.startsWith("accounting.cacheContinuity.matrix."));
  assert.ok(family.length > 20, "the matrix family is present in the mirror");

  const counted = family.filter((key) => /follow-up/u.test(EN_US_CATALOG[key]));
  assert.ok(counted.length >= 5, "several keys name what the chart counts");
  for (const key of counted) {
    assert.doesNotMatch(ZH_HANS_CATALOG[key], /轮次/u, `${key} (zh-Hans) says turn`);
    assert.match(ZH_HANS_CATALOG[key], /后续请求/u, `${key} (zh-Hans) names the request`);
    assert.doesNotMatch(ES_CATALOG[key], /turnos?\b/u, `${key} (es) says turn`);
    // Singular and plural both, so `unitOne` cannot drift from `unit`.
    assert.match(
      ES_CATALOG[key],
      /solicitud(?:es)? posterior(?:es)?/u,
      `${key} (es) names the request`,
    );
  }
  // No key in the family may reintroduce it anywhere else either.
  for (const key of family) {
    assert.doesNotMatch(ZH_HANS_CATALOG[key], /轮次/u, `${key} (zh-Hans)`);
    assert.doesNotMatch(ES_CATALOG[key], /turnos?\b/u, `${key} (es)`);
    assert.doesNotMatch(EN_US_CATALOG[key], /\bturns?\b/u, `${key} (en-US)`);
  }
});

test("the measured cache section styles its period control without the ties caveat", async () => {
  const styles = await readFile(new URL("../public/feature-tour.css", import.meta.url), "utf8");
  const source = await readFile(
    new URL("../public/feature-insights.js", import.meta.url),
    "utf8",
  );
  // The period picker is inserted above the plot once measured evidence arrives.
  assert.match(source, /className='insight-demo-periods'/u);
  assert.doesNotMatch(source, /className='insight-demo-ties'/u);
  assert.match(source, /className='insight-demo-period-note'/u);

  // The period control reads as interactive: a pressed state, a hover, a
  // focus ring, and a target tall enough to hit.
  const button = styles.match(/\.insight-demo-periods button \{([^}]*)\}/u);
  assert.ok(button, "the period buttons are styled as controls");
  assert.match(button[1], /cursor:pointer/u);
  const minHeight = Number(button[1].match(/min-height:(\d+)px/u)?.[1]);
  assert.ok(minHeight >= 24, `period buttons meet the 24px target (got ${minHeight})`);
  assert.match(styles, /\.insight-demo-periods button\[aria-pressed="true"\] \{[^}]*background:#1d4b3e;/u);
  assert.match(styles, /\.insight-demo-periods button:hover \{/u);
  assert.match(styles, /\.insight-demo-periods button:focus-visible \{[^}]*outline:/u);

  assert.doesNotMatch(styles, /\.insight-demo-ties/u);
  // An empty period still reports the absence of evidence.
  const note = styles.match(/\.insight-demo-period-note \{([^}]*)\}/u);
  assert.ok(note, "an empty period states itself");
  assert.match(note[1], /color:var\(--amber/u);
});


test("community findings precede app examples and closing steps lead to the download", async () => {
  const html = await readFile(SITE_HTML, "utf8");
  const positions = ["community-allowance-figure", "community-findings-title", "cache-continuity", "community-method-summary", "feature-tour-title"]
    .map(id => html.indexOf(`id="${id}"`));
  assert.ok(positions.every((position, index) => position >= 0 && (index === 0 || position > positions[index - 1])));
  assert.match(html, /class="model-performance" data-speeds-demo/u);
  assert.ok(html.indexOf('id="how-it-works"') < html.indexOf('<section class="tour-cta">'));
  assert.match(html, /src="\.\/feature-value\.png" width="988" height="1007"/u);
});

// A contract-built community-model-performance-v1 slot (synthetic samples).
// The client-line parity suite proves these point shapes against the telemetry
// contract; the copied parity fixtures below hold this reader to the same answers.
function publishedModelPerformance() {
  const sparse = {
    day: "2026-10-10", n: 2, unresolved: 1,
    p10: null, p25: null,
    median: { estimate: 83.25, lower: 80.5, upper: 86 },
    p75: null, p90: null,
  };
  const banded = {
    day: "2026-10-08", n: 5, unresolved: 0,
    p10: { estimate: 878.2, lower: 830, upper: 926.4 },
    p25: { estimate: 940, lower: 875, upper: 1005 },
    median: { estimate: 940, lower: 875, upper: 1005 },
    p75: { estimate: 1081, lower: 1006, upper: 1156 },
    p90: { estimate: 1139.5, lower: 1096.6, upper: 1182.4 },
  };
  const otherProviderSpeed = {
    day: "2026-10-09", n: 3, unresolved: 0,
    p10: null, p25: null,
    median: { estimate: 31, lower: 30, upper: 32 },
    p75: null, p90: null,
  };
  return {
    schemaVersion: "community-model-performance-v1",
    methodVersion: "performance-histogram-pool-type7-bounds-v1",
    population: "reported_samples",
    approximate: true,
    revision: 2,
    generatedAt: "2026-10-11T03:00:00.000Z",
    period: "7",
    interval: "day",
    start: "2026-10-04",
    end: "2026-10-10",
    speedMode: "fast",
    excludedUnknownTurns: 1,
    contributors: 2,
    devices: 2,
    reports: 5,
    models: [
      {
        provider: "openai_codex", modelId: "gpt-5.6-luna",
        turns: 6, speedTurns: 2, ttftTurns: 5, timedResponses: 5, toolFreeTurns: 0,
        contributors: 2, devices: 2,
        speed: { unit: "tokens_per_second", points: [sparse] },
        ttft: { unit: "milliseconds", points: [banded] },
      },
      {
        provider: "anthropic_claude_code", modelId: "claude-fable-5",
        turns: 4, speedTurns: 3, ttftTurns: 0, timedResponses: 3, toolFreeTurns: 1,
        contributors: 1, devices: 1,
        speed: { unit: "tokens_per_second", points: [otherProviderSpeed] },
        ttft: { unit: "milliseconds", points: [] },
      },
    ],
  };
}

const PERFORMANCE_SLOT = { period: "7", speedMode: "fast" };

// From 960px the public site lays the selected model's panel out as a grid.
// Only the metric cards may share a row: any other direct child left unplaced
// takes a cell of its own and pushes the cards onto a diagonal. The helpers
// below take the panel's ancestry from the page markup and the rendered DOM,
// read every stylesheet the page links, and resolve the cascade by importance,
// specificity and order in each environment the matching rules distinguish.
// A later or stronger rule, a selector scoped by any page ancestor, or a child
// the renderer adds later is checked without anyone listing it here. Syntax
// the helpers do not model fails the test loudly instead of counting as a miss.

/** Mounts one model performance view in a minimal DOM and returns its panel. */
async function renderedPerformancePanel(options) {
  const documentRef = {
    activeElement: null, hidden: false, addEventListener() {}, removeEventListener() {},
  };
  class Node {
    constructor(tagName) {
      Object.assign(this, {
        tagName, ownerDocument: documentRef, children: [], dataset: {}, attributes: {},
        listeners: {}, className: "", style: { setProperty() {} }, classList: { contains: () => false },
      });
    }
    append(...children) {
      for (const child of children) child.testParent = this;
      this.children.push(...children);
    }
    all() { return this.children.flatMap((child) => [child, ...child.all()]); }
    replaceChildren() { this.children = []; }
    querySelectorAll() { return this.all().filter((node) => node.dataset.performanceFocus); }
    setAttribute(key, value) { this.attributes[key] = value; if (key === "class") this.className = value; }
    getBoundingClientRect() { return { left: 0, top: 0, width: 800, height: 256 }; }
    contains(node) { return node === this || this.all().includes(node); }
    addEventListener(type, listener) { this.listeners[type] = listener; }
    focus() { documentRef.activeElement = this; }
  }
  documentRef.createElement = (tag) => new Node(tag);
  documentRef.createElementNS = (namespace, tag) => new Node(tag);
  const root = new Node("div");
  const windowRef = {
    localStorage: { getItem: () => null, setItem() {} },
    setTimeout: () => 0, clearTimeout() {},
    MutationObserver: class { observe() {} disconnect() {} },
  };
  const controller = mountModelPerformance({
    ...options, root, windowRef, t: (key, values) => translate(key, values, "en-US"),
  });
  try {
    await controller.refresh();
    const panel = root.all().find((node) => node.id === "performance-model-panel");
    assert.ok(panel, "the view renders its model panel");
    return panel;
  } finally {
    controller.destroy();
  }
}

/** Index of the first top-level character of `stops` from `from`, skipping strings and brackets. */
function cssScan(text, from, stops) {
  let depth = 0;
  for (let index = from; index < text.length; index += 1) {
    const char = text[index];
    if (char === "\\") index += 1;
    else if (char === "\"" || char === "'") {
      for (index += 1; text[index] !== char; index += text[index] === "\\" ? 2 : 1)
        assert.ok(index < text.length, "every CSS string closes");
    } else if (depth === 0 && stops.includes(char)) return index;
    else if (char === "(" || char === "[") depth += 1;
    else if (char === ")" || char === "]") depth -= 1;
  }
  return -1;
}

/** The non-empty top-level pieces of `text` between `separator` characters. */
function cssSplit(text, separator) {
  const parts = [];
  for (let start = 0, end; start <= text.length; start = end + 1) {
    end = cssScan(text, start, separator);
    if (end === -1) end = text.length;
    parts.push(text.slice(start, end).trim());
  }
  return parts.filter(Boolean);
}

/** A media, supports or container condition as alternatives of parts. */
function cssCondition(kind, query) {
  if (kind !== "media") return [[{ toggle: `@${kind} ${query.replace(/\s+/gu, "")}` }]];
  return cssSplit(query, ",").map((alternative) => alternative.split(/\s+and\s+/iu).map((part) => {
    const width = part.match(/^\(\s*(min|max)-width\s*:\s*(\d+(?:\.\d+)?)px\s*\)$/u);
    if (width) return { bound: width[1], px: Number(width[2]) };
    if (/^(?:only\s+)?(?:screen|all)$/iu.test(part)) return { holds: true };
    if (/^(?:only\s+)?print$/iu.test(part)) return { holds: false };
    assert.ok(/^\([\w-]+\s*:\s*[\w-]+\)$/u.test(part) && !/width/u.test(part),
      `media condition the layout check does not model: ${query}`);
    return { toggle: part.replace(/\s+/gu, "") };
  }));
}

/** Every style rule in one stylesheet, in source order, with its enclosing conditions. */
function cssRules(css, sheet, name) {
  const text = css.replace(/\/\*[\s\S]*?\*\//gu, "");
  const rules = [];
  let index = 0;
  const skipBlock = () => {
    for (let depth = 1; depth > 0; index += 1) {
      index = cssScan(text, index, "{}");
      assert.ok(index !== -1, `${name}: every block closes`);
      depth += text[index] === "{" ? 1 : -1;
    }
  };
  const block = (conditions) => {
    for (;;) {
      const stop = cssScan(text, index, "{;}");
      const prelude = text.slice(index, stop === -1 ? text.length : stop).trim();
      index = stop + 1;
      if (stop === -1 || text[stop] === "}") {
        assert.equal(prelude, "", `${name}: no stray text before a block closes`);
        assert.equal(stop === -1, conditions.length === 0, `${name}: blocks close where they open`);
        return;
      }
      if (text[stop] === ";") {
        assert.ok(prelude === "" || /^@charset\b/u.test(prelude), `${name}: at-statement the layout check does not model: ${prelude}`);
        continue;
      }
      const at = prelude.match(/^@([\w-]+)\s*([\s\S]*)$/u);
      if (at && ["media", "supports", "container"].includes(at[1])) {
        block([...conditions, cssCondition(at[1], at[2])]);
      } else if (at) {
        assert.match(at[1], /^(?:-webkit-)?keyframes$|^font-face$|^property$/u, `${name}: at-rule the layout check does not model: @${at[1]}`);
        skipBlock();
      } else {
        const end = cssScan(text, index, "{}");
        assert.equal(text[end], "}", `${name}: nested style rules are not modelled: ${prelude}`);
        const declarations = cssSplit(text.slice(index, end), ";").map((declaration, position) => {
          const colon = declaration.indexOf(":");
          assert.ok(colon > 0, `${name}: declaration the layout check does not model: ${declaration}`);
          const value = declaration.slice(colon + 1).trim();
          return {
            property: declaration.slice(0, colon).trim().toLowerCase(), position,
            value: value.replace(/\s*!\s*important$/iu, ""), important: /!\s*important$/iu.test(value),
          };
        });
        rules.push({ name, sheet, order: rules.length, conditions, declarations,
          selectors: cssSplit(prelude, ",").map((selector) => selector.replace(/\s+/gu, " ")) });
        index = end + 1;
      }
    }
  };
  block([]);
  return rules;
}

/** The element carrying `attribute` in `html`, linked to its parsed ancestors. */
function htmlElementCarrying(html, attribute) {
  const VOID = new Set(["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "source", "track", "wbr"]);
  const source = html.replace(/<!--[\s\S]*?-->/gu, "").replace(/<(script|template)\b[^>]*>[\s\S]*?<\/\1>/giu, "");
  const open = [];
  for (const [, closing, name, attributes] of source.matchAll(/<(\/?)([a-zA-Z][\w-]*)((?:[^>"']|"[^"]*"|'[^']*')*)>/gu)) {
    const tag = name.toLowerCase();
    if (closing) {
      assert.equal(open.at(-1)?.tag, tag, `community.html closes <${tag}> explicitly and in order`);
      open.pop();
      continue;
    }
    const attrs = new Map([...attributes.matchAll(/([^\s"'=/]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/gu)]
      .map(([, key, double, single, bare]) => [key.toLowerCase(), double ?? single ?? bare ?? ""]));
    const element = { tag, attrs, unknown: new Set(), parent: open.at(-1) ?? null };
    if (attrs.has(attribute)) return element;
    if (!VOID.has(tag) && !attributes.trimEnd().endsWith("/")) open.push(element);
  }
  return assert.fail(`community.html has an element carrying ${attribute}`);
}

/** A rendered node as the selector matcher sees it. */
function renderedElement(node, parent) {
  const attrs = new Map(Object.entries(node.attributes).map(([key, value]) => [key.toLowerCase(), String(value)]));
  for (const [key, value] of Object.entries(node.dataset))
    attrs.set(`data-${key.replace(/[A-Z]/gu, (letter) => `-${letter.toLowerCase()}`)}`, String(value));
  if (node.className) attrs.set("class", node.className);
  if (node.id) attrs.set("id", node.id);
  // Visitors open and close the methodology disclosure, so `[open]` is undecided.
  return { tag: node.tagName.toLowerCase(), attrs, unknown: new Set(["open"]), parent };
}

const parsedSelectors = new Map();
/** A selector as compounds of simple selectors joined by combinators. */
function parseSelector(selector) {
  if (parsedSelectors.has(selector)) return parsedSelectors.get(selector);
  const steps = [{ combinator: null, parts: [] }];
  for (let index = 0, match; index < selector.length; index += match[0].length) {
    const rest = selector.slice(index), parts = steps.at(-1).parts;
    if ((match = rest.match(/^\s*([>+~])\s*|^\s+/u))) steps.push({ combinator: match[1] ?? " ", parts: [] });
    else if (!parts.length && (match = rest.match(/^(?:\*|[a-zA-Z][\w-]*)/u))) parts.push({ kind: "type", name: match[0].toLowerCase() });
    else if ((match = rest.match(/^\.(-?[_a-zA-Z][\w-]*)/u))) parts.push({ kind: "class", name: match[1] });
    else if ((match = rest.match(/^#(-?[_a-zA-Z][\w-]*)/u))) parts.push({ kind: "id", name: match[1] });
    else if ((match = rest.match(/^\[\s*([\w-]+)\s*(?:([~|^$*]?=)\s*(?:"([^"]*)"|'([^']*)'|([^\]\s]+))\s*)?\]/u)))
      parts.push({ kind: "attribute", name: match[1].toLowerCase(), operator: match[2], value: match[3] ?? match[4] ?? match[5] });
    else if ((match = rest.match(/^(::?)([\w-]+)/u))) {
      const name = match[2].toLowerCase();
      let args = null;
      if (rest[match[0].length] === "(") {
        const close = cssScan(rest, match[0].length + 1, ")");
        assert.ok(close !== -1, `balanced selector in ${selector}`);
        args = rest.slice(match[0].length + 1, close);
        match = [rest.slice(0, close + 1)];
      }
      const element = match[0].startsWith("::") || ["before", "after", "first-line", "first-letter"].includes(name);
      parts.push({ kind: element ? "pseudo-element" : "pseudo-class", name, args });
    } else assert.fail(`selector syntax the layout check does not model: ${selector}`);
  }
  parsedSelectors.set(selector, steps);
  return steps;
}

const compareSpecificity = (left, right) => left[0] - right[0] || left[1] - right[1] || left[2] - right[2];

function specificity(steps) {
  const total = [0, 0, 0];
  for (const { kind, name, args } of steps.flatMap(({ parts }) => parts)) {
    let add = kind === "id" ? [1, 0, 0] : kind === "type" && name === "*" ? [0, 0, 0]
      : kind === "type" || kind === "pseudo-element" ? [0, 0, 1] : [0, 1, 0];
    if (kind === "pseudo-class" && name === "where") add = [0, 0, 0];
    else if (kind === "pseudo-class" && ["not", "is", "matches"].includes(name))
      add = cssSplit(args, ",").map((selector) => specificity(parseSelector(selector))).sort(compareSpecificity).at(-1);
    for (let index = 0; index < 3; index += 1) total[index] += add[index];
  }
  return total;
}

// Three-valued matching: true, false, or null when the page state cannot decide.
const kleeneAnd = (left, right) => (left === false || right === false ? false : left === null || right === null ? null : true);
const kleeneAny = (values) => (values.includes(true) ? true : values.includes(null) ? null : false);

function matchPart(part, node) {
  switch (part.kind) {
    case "type": return part.name === "*" || node.tag === part.name;
    case "class": return (node.attrs.get("class") ?? "").split(/\s+/u).includes(part.name);
    case "id": return node.attrs.get("id") === part.name;
    case "pseudo-element": return false;
    case "attribute": {
      const value = node.attrs.get(part.name);
      if (node.unknown.has(part.name)) return null;
      if (value === undefined || !part.operator) return value !== undefined;
      return { "=": value === part.value, "~=": value.split(/\s+/u).includes(part.value),
        "^=": value.startsWith(part.value), "$=": value.endsWith(part.value), "*=": value.includes(part.value),
        "|=": value === part.value || value.startsWith(`${part.value}-`) }[part.operator];
    }
    default: {
      if (part.name === "root") return node.tag === "html" && !node.parent;
      if (!["not", "is", "where", "matches"].includes(part.name)) return null;
      const any = kleeneAny(cssSplit(part.args, ",").map((selector) => matchSelector(parseSelector(selector), node)));
      return part.name !== "not" ? any : any === null ? null : !any;
    }
  }
}

function matchSelector(steps, node, index = steps.length - 1) {
  if (!node) return false;
  const own = steps[index].parts.reduce((result, part) => kleeneAnd(result, matchPart(part, node)), true);
  if (own === false || index === 0) return own;
  const { combinator } = steps[index];
  if (combinator === ">") return kleeneAnd(own, matchSelector(steps, node.parent, index - 1));
  if (combinator !== " ") return kleeneAnd(own, null); // Siblings are not modelled.
  const ancestors = [];
  for (let ancestor = node.parent; ancestor; ancestor = ancestor.parent) ancestors.push(matchSelector(steps, ancestor, index - 1));
  return kleeneAnd(own, kleeneAny(ancestors));
}

/** Declarations of `properties` from every rule whose selector matches `node`, in source order. */
function matchingDeclarations(rules, node, properties, label) {
  const found = [];
  for (const rule of rules) {
    const declarations = rule.declarations.filter(({ property }) => properties.includes(property));
    if (!declarations.length) continue;
    let strongest = null;
    for (const selector of rule.selectors) {
      const steps = parseSelector(selector), matched = matchSelector(steps, node);
      assert.notEqual(matched, null, `${rule.name}: the layout check cannot decide whether "${selector}" matches ${label}`);
      if (matched && (!strongest || compareSpecificity(specificity(steps), strongest) > 0)) strongest = specificity(steps);
    }
    if (strongest) for (const declaration of declarations) found.push({ ...declaration, rule, specificity: strongest });
  }
  return found;
}

const conditionHolds = (condition, { width, toggles }) => condition.some((alternative) => alternative.every((part) =>
  part.bound ? (part.bound === "min" ? width >= part.px : width <= part.px) : part.toggle ? toggles.has(part.toggle) : part.holds));

/** The cascaded value of `property` in `environment`, or null when no declaration applies. */
function cascadedValue(declarations, property, environment) {
  let winner = null;
  for (const declaration of declarations) {
    if (declaration.property !== property || !declaration.rule.conditions.every((condition) => conditionHolds(condition, environment))) continue;
    // Source order breaks ties, so a later declaration of equal rank wins.
    if (!winner || declaration.important > winner.important
      || (declaration.important === winner.important && compareSpecificity(declaration.specificity, winner.specificity) >= 0)) winner = declaration;
  }
  return winner?.value ?? null;
}

/** Every viewport width interval and on/off combination the declarations' conditions distinguish. */
function layoutEnvironments(declarations) {
  const widths = new Set([320, 960, 3840]), toggles = new Set();
  for (const part of declarations.flatMap(({ rule }) => rule.conditions.flat(2))) {
    if (part.bound) for (const width of [part.px - 1, part.px, part.px + 1]) widths.add(width);
    if (part.toggle) toggles.add(part.toggle);
  }
  const keys = [...toggles];
  assert.ok(keys.length <= 10, "few enough conditional groups to try every combination");
  return [...widths].flatMap((width) => Array.from({ length: 2 ** keys.length }, (_, mask) =>
    ({ width, toggles: new Set(keys.filter((key, bit) => mask & (1 << bit))) })));
}

test("the wide public model panel keeps the metric cards on one row and spans every other child", async () => {
  const html = await readFile(SITE_HTML, "utf8");
  assert.doesNotMatch(html, /<style\b/u, "the page carries no inline stylesheet the check would miss");
  const links = [...html.matchAll(/<link\b[^>]*\brel="stylesheet"[^>]*>/gu)].map(([tag]) =>
    tag.match(/^<link rel="stylesheet" href="\.\/([\w.-]+\.css)">$/u)?.[1]);
  assert.ok(links.length > 0 && links.every(Boolean), "every page stylesheet is a plain, unconditional local link");
  const rules = [];
  for (const [sheet, name] of links.entries())
    rules.push(...cssRules(await readFile(new URL(`../public/${name}`, import.meta.url), "utf8"), sheet, name));
  // Both views mount into this host, under the page's real ancestors.
  const host = htmlElementCarrying(html, "data-speeds-demo");

  const views = [
    // The measured community publication that replaces the demonstration.
    ["community", await renderedPerformancePanel({
      source: "community", ...PERFORMANCE_SLOT,
      client: { modelPerformance: async (period, { speedMode } = {}) =>
        normalizeCommunityModelPerformance(publishedModelPerformance(), { period, speedMode }) },
    })],
    // The synthetic demonstration the page mounts first.
    ["synthetic", await renderedPerformancePanel({
      client: { modelPerformance: async (period, { speedMode } = {}) => exampleModelSpeeds(period, speedMode) },
    })],
  ];
  for (const [view, panel] of views) {
    const rendered = [];
    for (let node = panel; node.testParent; node = node.testParent) rendered.unshift(node);
    const mount = rendered[0].testParent;
    let panelNode = { ...host, attrs: new Map([...host.attrs, ...renderedElement(mount, null).attrs]) };
    for (const node of rendered) panelNode = renderedElement(node, panelNode);

    const panelDeclarations = matchingDeclarations(rules, panelNode,
      ["display", "grid-template-columns", "grid-template", "grid"], `the ${view} panel`);
    const children = panel.children.map((child) => ({ child, declarations: matchingDeclarations(rules,
      renderedElement(child, panelNode), ["grid-column", "grid-column-start", "grid-column-end", "grid-area"],
      `${view} "${child.className}"`) }));
    for (const { property, rule } of [...panelDeclarations, ...children.flatMap(({ declarations }) => declarations)])
      assert.ok(["display", "grid-template-columns", "grid-column"].includes(property),
        `${rule.name}: the layout check does not model ${property} on the ${view} panel`);
    assert.equal(cascadedValue(panelDeclarations, "display", { width: 960, toggles: new Set() }), "grid",
      `${view}: from 960px the panel is one grid`);
    const cards = panel.children.filter((child) => child.className.split(/\s+/u).includes("performance-card"));
    assert.ok(panel.children.length > cards.length, `${view}: the panel has children beside its cards`);

    const environments = layoutEnvironments([...panelDeclarations, ...children.flatMap(({ declarations }) => declarations)]);
    for (const environment of environments) {
      if (!/^(?:inline-)?grid$/u.test(cascadedValue(panelDeclarations, "display", environment) ?? "")) continue;
      const at = `${view} at ${environment.width}px${[...environment.toggles].map((toggle) => ` + ${toggle}`).join("")}`;
      const columns = Number(cascadedValue(panelDeclarations, "grid-template-columns", environment)?.match(/^repeat\((\d+),/u)?.[1]);
      assert.equal(cards.length, columns, `${at}: the metric cards fill exactly one ${columns}-column row`);
      for (const { child, declarations } of children) {
        const column = cascadedValue(declarations, "grid-column", environment) ?? "auto";
        if (cards.includes(child)) {
          assert.equal(column, "auto", `${at}: each metric card keeps a single cell`);
        } else {
          assert.match(column, /^1\s*\/\s*-1$/u,
            `${at}: "${child.className}" must span the grid; unplaced, it takes a cell and pushes the cards onto a diagonal`);
        }
      }
    }
  }
});

test("the model performance client requests exactly one closed, same-origin slot", async () => {
  const calls = [];
  const payload = publishedModelPerformance();
  const client = new PublicCommunityClient({
    fetchImpl: async (...args) => {
      calls.push(args);
      return { ok: true, status: 200, json: async () => payload };
    },
  });
  assert.equal(await client.communityModelPerformance(PERFORMANCE_SLOT), payload);
  assert.deepEqual(calls, [[
    "/api/v1/community/model-performance?period=7&speedMode=fast&format=2",
    { headers: { Accept: "application/json" }, cache: "no-cache" },
  ]]);

  // Every slot is one of twelve fixed relative paths.
  calls.length = 0;
  for (const period of COMMUNITY_MODEL_PERFORMANCE_PERIODS) {
    for (const speedMode of COMMUNITY_MODEL_PERFORMANCE_SPEED_MODES) {
      await client.communityModelPerformance({ period, speedMode });
    }
  }
  assert.deepEqual(COMMUNITY_MODEL_PERFORMANCE_PERIODS, ["1", "7", "30", "all"]);
  assert.deepEqual(COMMUNITY_MODEL_PERFORMANCE_SPEED_MODES, ["standard", "fast", "ultrafast"]);
  assert.equal(calls.length, 12);
  for (const [path] of calls) {
    assert.match(path, /^\/api\/v1\/community\/model-performance\?period=(?:1|7|30|all)&speedMode=(?:standard|fast|ultrafast)&format=2$/u);
  }

  // The request is abortable: the caller's signal reaches fetch unchanged.
  calls.length = 0;
  const controller = new AbortController();
  await client.communityModelPerformance({ ...PERFORMANCE_SLOT, signal: controller.signal });
  assert.equal(calls[0][1].signal, controller.signal);
  const aborting = new PublicCommunityClient({
    fetchImpl: async (_path, { signal }) => {
      signal.throwIfAborted();
      throw new Error("unreachable");
    },
  });
  controller.abort();
  await assert.rejects(
    aborting.communityModelPerformance({ ...PERFORMANCE_SLOT, signal: controller.signal }),
    error => error?.name === "AbortError",
  );
});

test("the model performance client refuses anything but the enum parameters", async () => {
  let fetched = 0;
  const client = new PublicCommunityClient({
    fetchImpl: async () => {
      fetched += 1;
      return { ok: true, status: 200, json: async () => ({}) };
    },
  });
  for (const slot of [
    undefined,
    {},
    { period: "90", speedMode: "fast" },
    { period: 7, speedMode: "fast" },
    { period: "7&speedMode=fast", speedMode: "fast" },
    { period: "7", speedMode: "Fast" },
    { period: "7", speedMode: "fast&debug=1" },
    { period: "7", speedMode: "unknown" },
    { period: "../daily", speedMode: "fast" },
  ]) {
    await assert.rejects(client.communityModelPerformance(slot), RangeError, JSON.stringify(slot));
  }
  assert.equal(fetched, 0, "no request leaves for a refused slot");
});

test("model performance failures map to honest states without leaking error bodies", async () => {
  const requestId = "12345678-1234-4123-8123-123456789abc";
  const failureFor = async (status, body) => {
    const client = new PublicCommunityClient({
      fetchImpl: async () => ({ ok: false, status, json: async () => body }),
    });
    try {
      await client.communityModelPerformance(PERFORMANCE_SLOT);
    } catch (error) {
      return error;
    }
    throw new Error("expected a failure");
  };

  const unpublished = await failureFor(404, {
    error: { code: "COMMUNITY_MODEL_PERFORMANCE_UNPUBLISHED", requestId, privateDetail: "must not escape" },
  });
  assert.equal(unpublished.code, "COMMUNITY_MODEL_PERFORMANCE_UNPUBLISHED");
  assert.equal(unpublished.requestId, requestId);
  assert.equal(Object.hasOwn(unpublished, "privateDetail"), false);
  assert.deepEqual(
    normalizeCommunityModelPerformance(null, { ...PERFORMANCE_SLOT, failure: unpublished }),
    { state: "none_published", period: "7", speedMode: "fast", models: [], omittedModels: null },
  );
  // A route that is not deployed yet reads as nothing published, not an outage.
  const unknownRoute = await failureFor(404, { error: { code: "NOT_FOUND", requestId } });
  assert.equal(
    normalizeCommunityModelPerformance(null, { ...PERFORMANCE_SLOT, failure: unknownRoute }).state,
    "none_published",
  );
  for (const [status, body] of [
    [404, { error: { code: "DEVICE_NOT_FOUND" } }],
    [404, null],
    [503, { error: { code: "COMMUNITY_MODEL_PERFORMANCE_UNPUBLISHED" } }],
    [429, { error: { code: "RATE_LIMITED" } }],
    [500, { error: { code: "not a safe code" } }],
  ]) {
    const failure = await failureFor(status, body);
    assert.equal(
      normalizeCommunityModelPerformance(null, { ...PERFORMANCE_SLOT, failure }).state,
      "service_unavailable",
      `${status} ${JSON.stringify(body)}`,
    );
  }
  assert.equal(
    normalizeCommunityModelPerformance(null, { ...PERFORMANCE_SLOT, failure: new TypeError("offline") }).state,
    "service_unavailable",
  );
  assert.equal(normalizeCommunityModelPerformance(null, PERFORMANCE_SLOT).state, "service_unavailable");
  assert.equal(normalizeCommunityModelPerformance(undefined, PERFORMANCE_SLOT).state, "service_unavailable");
});

test("the model performance normalizer rebuilds a closed shape and counts omitted models", () => {
  const payload = publishedModelPerformance();
  const result = normalizeCommunityModelPerformance(payload, PERFORMANCE_SLOT);
  assert.equal(result.state, "published");
  assert.deepEqual(Object.keys(result).sort(), [
    "approximate", "contributors", "devices", "end", "excludedUnknownTurns", "generatedAt",
    "interval", "methodVersion", "models", "omittedModels", "period", "population", "reports",
    "revision", "schemaVersion", "speedMode", "start", "state",
  ]);
  // The other provider's model is validated, then dropped and counted.
  assert.deepEqual(result.omittedModels, { models: 1, turns: 4 });
  assert.deepEqual(result.models.map(model => [model.provider, model.modelId, model.label]), [
    ["openai_codex", "gpt-5.6-luna", "GPT-5.6 Luna"],
  ]);
  const [model] = result.models;
  assert.deepEqual(Object.keys(model).sort(), [
    "contributors", "devices", "label", "modelId", "provider", "speed", "speedTurns",
    "timedResponses", "toolFreeTurns", "ttft", "ttftTurns", "turns",
  ]);
  // The under-five rule survives: a sparse point keeps only its median.
  assert.deepEqual(model.speed.points[0], payload.models[0].speed.points[0]);
  assert.equal(model.speed.points[0].p10, null);
  assert.equal(model.ttft.points[0].p90.upper, 1182.4);

  // A fresh rebuild: later changes to the response cannot reach the result.
  assert.notEqual(model, payload.models[0]);
  assert.notEqual(model.ttft.points[0], payload.models[0].ttft.points[0]);
  payload.models[0].ttft.points[0].p90.upper = 1e9;
  payload.models[0].speed.points[0].diagnostic = "late";
  assert.equal(model.ttft.points[0].p90.upper, 1182.4);
  assert.equal(Object.hasOwn(model.speed.points[0], "diagnostic"), false);

  // Every model omitted is still a publication, with the count explicit.
  const onlyOther = publishedModelPerformance();
  onlyOther.models.shift();
  onlyOther.contributors = 1;
  onlyOther.devices = 1;
  const allOmitted = normalizeCommunityModelPerformance(onlyOther, PERFORMANCE_SLOT);
  assert.equal(allOmitted.state, "published");
  assert.deepEqual(allOmitted.models, []);
  assert.deepEqual(allOmitted.omittedModels, { models: 1, turns: 4 });
});

test("unknown fields refuse the model performance slot instead of reaching the page", () => {
  const additions = [
    value => { value.diagnostics = { tracing: true }; },
    value => { value.models[0].contributorIds = ["a"]; },
    value => { value.models[0].speed.points[0].devices = 1; },
    value => { value.models[0].ttft.points[0].median.source = "x"; },
    value => { value.models[1].note = "x"; },
  ];
  for (const add of additions) {
    const payload = publishedModelPerformance();
    add(payload);
    assert.deepEqual(normalizeCommunityModelPerformance(payload, PERFORMANCE_SLOT), {
      state: "unsupported_schema", period: "7", speedMode: "fast", models: [], omittedModels: null,
    }, add.toString());
  }
});

test("the model performance privacy canary refuses identifiers and local content", () => {
  const leaks = [
    value => { value.models[1].modelId = "participant:01234567-89ab-cdef-0123-456789abcdef"; },
    value => { value.models[1].modelId = "um_session_7"; },
    value => { value.models[0].modelId = "accountScopeId"; },
    value => { value.generatedAt = "/Users/someone/Desktop"; },
    value => { value.start = "file://private"; },
    value => { value.models[0].speed.unit = "https://example.invalid"; },
    value => { value.models[0].provider = "C:\\private"; },
    value => { value.population = "someone@example.com"; },
  ];
  for (const leak of leaks) {
    const payload = publishedModelPerformance();
    leak(payload);
    assert.equal(
      normalizeCommunityModelPerformance(payload, PERFORMANCE_SLOT).state,
      "unsupported_schema",
      leak.toString(),
    );
  }
});

test("model performance stays outside the app-only mirror and the daily cache identity", async () => {
  const source = await readFile(COMMUNITY_DATA_SOURCE, "utf8");
  assert.equal(source.includes("telemetry-shared"), false, "the public reader never names the app-only mirror");
  const imports = [...source.matchAll(/^import\s[^;]*?from\s+"([^"]+)";/gmu)].map(match => match[1]);
  assert.deepEqual(imports, ["./model-catalog.generated.js"]);
  assert.equal(COMMUNITY_DAILY_CACHE_SCHEMA_IDENTITY.includes("model-performance"), false);
  assert.equal(COMMUNITY_DAILY_CACHE_SCHEMA_IDENTITY.includes("performance"), false);
});

// ---------------------------------------------------------------------------
// Copied accept/reject fixtures for community-model-performance-v1.
//
// This site line has no community contract to compare against, so the
// fixtures below are verbatim JSON copies of the client line's parity suite
// (apps/web/test/community-model-performance-contract.test.mjs), where the
// telemetry contract's own builders and parser prove every literal and every
// accept/reject answer. Keep them byte-identical to that suite: this reader
// must give the same answer for each case. The two bounds are the contract's
// MAX_COMMUNITY_MODEL_PERFORMANCE_POINTS and _BYTES, copied as literals.
const MAX_COMMUNITY_MODEL_PERFORMANCE_POINTS = 600;
const MAX_COMMUNITY_MODEL_PERFORMANCE_BYTES = 16 * 1024 * 1024;

const POINTS = {
  dailySpeedBanded: {
    day: "2026-10-08", n: 6, unresolved: 0,
    p10: { estimate: 42, lower: 41, upper: 43 },
    p25: { estimate: 43.5, lower: 42.5, upper: 44.5 },
    median: { estimate: 46, lower: 45, upper: 47 },
    p75: { estimate: 48.5, lower: 47.5, upper: 49.5 },
    p90: { estimate: 49.5, lower: 49, upper: 50 },
  },
  dailySpeedSparseUnresolved: {
    day: "2026-10-10", n: 2, unresolved: 1,
    p10: null, p25: null,
    median: { estimate: 83.25, lower: 80.5, upper: 86 },
    p75: null, p90: null,
  },
  dailyTtftBanded: {
    day: "2026-10-08", n: 5, unresolved: 0,
    p10: { estimate: 878.2, lower: 830, upper: 926.4 },
    p25: { estimate: 940, lower: 875, upper: 1005 },
    median: { estimate: 940, lower: 875, upper: 1005 },
    p75: { estimate: 1081, lower: 1006, upper: 1156 },
    p90: { estimate: 1139.5, lower: 1096.6, upper: 1182.4 },
  },
  dailyTtftSparse: {
    day: "2026-10-09", n: 1, unresolved: 0,
    p10: null, p25: null,
    median: { estimate: 700, lower: 700, upper: 700 },
    p75: null, p90: null,
  },
  sparkSpeedMixed: {
    day: "2026-10-09", n: 5, unresolved: 0,
    p10: { estimate: 104.9, lower: 104.2, upper: 105.6 },
    p25: { estimate: 119, lower: 118, upper: 120 },
    median: { estimate: 255, lower: 250, upper: 260 },
    p75: { estimate: 370.875, lower: 345, upper: 396.75 },
    p90: { estimate: 390.375, lower: 376.05, upper: 404.7 },
  },
  fableSpeed: {
    day: "2026-10-09", n: 3, unresolved: 0,
    p10: null, p25: null,
    median: { estimate: 31, lower: 30, upper: 32 },
    p75: null, p90: null,
  },
  fableTtft: {
    day: "2026-10-09", n: 2, unresolved: 0,
    p10: null, p25: null,
    median: { estimate: 1539.75, lower: 1515, upper: 1564.5 },
    p75: null, p90: null,
  },
  weekSpeedStraddle: {
    day: "2026-01-05", n: 6, unresolved: 1,
    p10: { estimate: 54, lower: 53, upper: 55 },
    p25: { estimate: 56.5, lower: 55.5, upper: 57.5 },
    median: { estimate: 63, lower: 62, upper: 64 },
    p75: { estimate: 69.5, lower: 68.5, upper: 70.5 },
    p90: { estimate: 95.75, lower: 95, upper: 96.5 },
  },
  weekSpeedLate: {
    day: "2026-10-05", n: 1, unresolved: 0,
    p10: null, p25: null,
    median: { estimate: 44, lower: 44, upper: 44 },
    p75: null, p90: null,
  },
  weekTtft: {
    day: "2026-10-05", n: 5, unresolved: 0,
    p10: { estimate: 630.5, lower: 600, upper: 661 },
    p25: { estimate: 630.5, lower: 600, upper: 661 },
    median: { estimate: 940, lower: 875, upper: 1005 },
    p75: { estimate: 940, lower: 875, upper: 1005 },
    p90: { estimate: 1113.1, lower: 1044.2, upper: 1182 },
  },
  oneSpeed: {
    day: "2026-10-10", n: 6, unresolved: 0,
    p10: { estimate: 190, lower: 185, upper: 195 },
    p25: { estimate: 197.5, lower: 192.5, upper: 202.5 },
    median: { estimate: 210, lower: 205, upper: 215 },
    p75: { estimate: 222.5, lower: 217.5, upper: 227.5 },
    p90: { estimate: 227.5, lower: 225, upper: 230 },
  },
  oneTtft: {
    day: "2026-10-10", n: 3, unresolved: 0,
    p10: null, p25: null,
    median: { estimate: 440, lower: 400, upper: 480 },
    p75: null, p90: null,
  },
};

const HEADER = {
  schemaVersion: "community-model-performance-v1",
  methodVersion: "performance-histogram-pool-type7-bounds-v1",
  population: "reported_samples",
  approximate: true,
  revision: 3,
  generatedAt: "2026-10-11T01:00:00.000Z",
};

// Seven days, Standard, daily. Two nameable Codex models (one with an empty
// latency series) and one reviewed model of another provider, which the
// browser omits and counts.
const DAILY = {
  ...HEADER,
  period: "7", interval: "day", start: "2026-10-04", end: "2026-10-10", speedMode: "standard",
  excludedUnknownTurns: 4, contributors: 3, devices: 4, reports: 9,
  models: [
    {
      provider: "openai_codex", modelId: "gpt-5.6-luna",
      turns: 9, speedTurns: 8, ttftTurns: 6, timedResponses: 7, toolFreeTurns: 1,
      contributors: 2, devices: 2,
      speed: { unit: "tokens_per_second", points: [POINTS.dailySpeedBanded, POINTS.dailySpeedSparseUnresolved] },
      ttft: { unit: "milliseconds", points: [POINTS.dailyTtftBanded, POINTS.dailyTtftSparse] },
    },
    {
      provider: "openai_codex", modelId: "gpt-5.3-codex-spark",
      turns: 5, speedTurns: 5, ttftTurns: 0, timedResponses: 5, toolFreeTurns: 5,
      contributors: 1, devices: 1,
      speed: { unit: "tokens_per_second", points: [POINTS.sparkSpeedMixed] },
      ttft: { unit: "milliseconds", points: [] },
    },
    {
      provider: "anthropic_claude_code", modelId: "claude-fable-5",
      turns: 4, speedTurns: 3, ttftTurns: 2, timedResponses: 3, toolFreeTurns: 0,
      contributors: 1, devices: 1,
      speed: { unit: "tokens_per_second", points: [POINTS.fableSpeed] },
      ttft: { unit: "milliseconds", points: [POINTS.fableTtft] },
    },
  ],
};

// All time, Fast, weekly. The first bin's Monday precedes the window start.
const WEEK = {
  ...HEADER,
  period: "all", interval: "week", start: "2026-01-07", end: "2026-10-10", speedMode: "fast",
  excludedUnknownTurns: 0, contributors: 1, devices: 2, reports: 3,
  models: [{
    provider: "openai_codex", modelId: "gpt-6-sol",
    turns: 8, speedTurns: 7, ttftTurns: 5, timedResponses: 6, toolFreeTurns: 2,
    contributors: 1, devices: 2,
    speed: { unit: "tokens_per_second", points: [POINTS.weekSpeedStraddle, POINTS.weekSpeedLate] },
    ttft: { unit: "milliseconds", points: [POINTS.weekTtft] },
  }],
};

// One day, Ultrafast, resolved above 120 tokens/second by v2 buckets.
const ONE_DAY = {
  ...HEADER,
  period: "1", interval: "day", start: "2026-10-10", end: "2026-10-10", speedMode: "ultrafast",
  excludedUnknownTurns: 1, contributors: 1, devices: 1, reports: 2,
  models: [{
    provider: "openai_codex", modelId: "gpt-5.3-codex-spark",
    turns: 6, speedTurns: 6, ttftTurns: 3, timedResponses: 6, toolFreeTurns: 0,
    contributors: 1, devices: 1,
    speed: { unit: "tokens_per_second", points: [POINTS.oneSpeed] },
    ttft: { unit: "milliseconds", points: [POINTS.oneTtft] },
  }],
};

// Thirty days, Standard, an empty slot that replaced a stale head.
const EMPTY = {
  ...HEADER,
  period: "30", interval: "day", start: "2026-09-11", end: "2026-10-10", speedMode: "standard",
  excludedUnknownTurns: 0, contributors: 0, devices: 0, reports: 0, models: [],
};

const BASES = { DAILY, WEEK, ONE_DAY, EMPTY };

// Declarative mutations: ["set", path, value], ["delete", path] (splices an
// array element),
// ["copy", fromPath, toPath], ["reverse", path], ["fill", path, count, fromPath].
function getAt(value, path) {
  return path.reduce((current, key) => current[key], value);
}

function applyOps(base, ops) {
  const value = JSON.parse(JSON.stringify(base));
  for (const [op, path, ...rest] of ops) {
    const parent = getAt(value, path.slice(0, -1));
    const key = path.at(-1);
    if (op === "set") parent[key] = rest[0];
    else if (op === "delete") {
      if (Array.isArray(parent)) parent.splice(key, 1);
      else delete parent[key];
    }
    else if (op === "copy") {
      const [toPath] = rest;
      getAt(value, toPath.slice(0, -1))[toPath.at(-1)] = structuredClone(getAt(value, path));
    } else if (op === "reverse") parent[key].reverse();
    else if (op === "fill") {
      const [count, fromPath] = rest;
      const source = getAt(value, fromPath);
      parent[key] = Array.from({ length: count }, () => structuredClone(source));
    } else throw new Error(`unknown op ${op}`);
  }
  return value;
}

const M0 = ["models", 0];
const M1 = ["models", 1];
const M2 = ["models", 2];
const SPEED0 = [...M0, "speed", "points"];
const TTFT0 = [...M0, "ttft", "points"];

const VALID_VARIANTS = [
  ["DAILY", "as published", []],
  ["WEEK", "as published", []],
  ["ONE_DAY", "as published", []],
  ["EMPTY", "as published", []],
  ["DAILY", "all-time daily window", [["set", ["period"], "all"], ["set", ["start"], "2026-10-01"]]],
  ["DAILY", "fast mode", [["set", ["speedMode"], "fast"]]],
  ["DAILY", "a later revision", [["set", ["revision"], 41]]],
  ["DAILY", "turns above timed counts", [["set", [...M0, "turns"], 12]]],
  ["WEEK", "single-day all-time window", [["set", ["start"], "2026-10-10"], ["delete", [...M0, "speed", "points", 0]],
    ["set", [...M0, "speedTurns"], 1], ["set", [...M0, "toolFreeTurns"], 1]]],
  ["DAILY", "only the omitted provider", [["delete", M1], ["delete", M0]]],
];

const INVALID_MUTATIONS = [
  // Publication header.
  ["DAILY", "extra top-level key", [["set", ["extra"], 1]]],
  ["DAILY", "missing top-level key", [["delete", ["excludedUnknownTurns"]]]],
  ["DAILY", "future schema version", [["set", ["schemaVersion"], "community-model-performance-v2"]]],
  ["DAILY", "different method", [["set", ["methodVersion"], "performance-histogram-pool-type7-bounds-v2"]]],
  ["DAILY", "claims exact values", [["set", ["approximate"], false]]],
  ["DAILY", "approximate as text", [["set", ["approximate"], "true"]]],
  ["DAILY", "different population", [["set", ["population"], "unique_turns"]]],
  ["DAILY", "zero revision", [["set", ["revision"], 0]]],
  ["DAILY", "fractional revision", [["set", ["revision"], 1.5]]],
  ["DAILY", "revision as text", [["set", ["revision"], "3"]]],
  ["DAILY", "non-canonical generatedAt", [["set", ["generatedAt"], "2026-10-11T01:00:00Z"]]],
  ["DAILY", "generatedAt not an instant", [["set", ["generatedAt"], "yesterday"]]],
  ["DAILY", "unknown period", [["set", ["period"], "90"]]],
  ["DAILY", "numeric period", [["set", ["period"], 7]]],
  ["DAILY", "unknown interval", [["set", ["interval"], "month"]]],
  ["DAILY", "weekly bins outside all-time", [["set", ["interval"], "week"]]],
  ["DAILY", "window one day too long", [["set", ["start"], "2026-10-03"]]],
  ["DAILY", "impossible start day", [["set", ["start"], "2026-02-30"]]],
  ["DAILY", "unknown speed mode", [["set", ["speedMode"], "unknown"]]],
  ["DAILY", "negative excluded turns", [["set", ["excludedUnknownTurns"], -1]]],
  ["DAILY", "contributors as text", [["set", ["contributors"], "3"]]],
  ["DAILY", "devices below contributors", [["set", ["devices"], 2]]],
  ["DAILY", "reports below devices", [["set", ["reports"], 3]]],
  ["DAILY", "models not an array", [["set", ["models"], {}]]],
  ["DAILY", "models null", [["set", ["models"], null]]],
  ["WEEK", "start after end", [["set", ["start"], "2026-10-11"]]],
  ["ONE_DAY", "one-day window spans two days", [["set", ["start"], "2026-10-09"]]],
  ["EMPTY", "empty slot with devices below contributors", [["set", ["contributors"], 1]]],
  // Models.
  ["DAILY", "provider not a token", [["set", [...M0, "provider"], "openai codex"]]],
  ["DAILY", "model id longer than a token", [["set", [...M0, "modelId"], "g".repeat(65)]]],
  ["DAILY", "extra model key", [["set", [...M0, "label"], "GPT"]]],
  ["DAILY", "missing model key", [["delete", [...M0, "toolFreeTurns"]]]],
  ["DAILY", "zero turns", [["set", [...M1, "turns"], 0]]],
  ["DAILY", "speed turns above turns", [["set", [...M0, "turns"], 7]]],
  ["DAILY", "latency turns above turns", [["set", [...M1, "ttftTurns"], 6]]],
  ["DAILY", "tool-free above speed turns", [["set", [...M0, "toolFreeTurns"], 9]]],
  ["DAILY", "model without contributors", [["set", [...M0, "contributors"], 0]]],
  ["DAILY", "model devices below contributors", [["set", [...M0, "devices"], 1]]],
  ["DAILY", "duplicate model", [["copy", M0, ["models", 3]]]],
  ["DAILY", "model above publication totals", [["set", [...M0, "contributors"], 4], ["set", [...M0, "devices"], 4]]],
  ["DAILY", "speed sample count mismatch", [["set", [...M0, "speedTurns"], 7]]],
  ["DAILY", "latency sample count mismatch", [["set", [...M0, "ttftTurns"], 5]]],
  ["DAILY", "wrong latency unit", [["set", [...M0, "ttft", "unit"], "seconds"]]],
  ["DAILY", "wrong speed unit", [["set", [...M0, "speed", "unit"], "tokens_per_minute"]]],
  ["DAILY", "extra series key", [["set", [...M0, "speed", "extra"], 1]]],
  ["DAILY", "points not an array", [["set", SPEED0, {}]]],
  ["DAILY", "omitted model is still validated", [["set", [...M2, "speedTurns"], 2]]],
  // Points and the under-five rule.
  ["DAILY", "sparse point carries a band", [["set", [...SPEED0, 1, "p10"], { estimate: 1, lower: 1, upper: 1 }]]],
  ["DAILY", "banded point misses a band", [["set", [...SPEED0, 0, "p90"], null]]],
  ["DAILY", "sparse point misses its median", [["set", [...SPEED0, 1, "median"], null]]],
  ["DAILY", "estimate outside bounds", [["set", [...SPEED0, 0, "median", "estimate"], 1e6]]],
  ["DAILY", "upper below estimate", [["set", [...SPEED0, 0, "p25", "upper"], 43]]],
  ["DAILY", "negative bound", [["set", [...SPEED0, 0, "p10", "lower"], -1]]],
  ["DAILY", "bounds descend across percentiles", [["set", [...SPEED0, 0, "p90"], { estimate: 1, lower: 1, upper: 1 }]]],
  ["DAILY", "lower bounds descend", [["set", [...SPEED0, 0, "p75", "lower"], 44]]],
  ["DAILY", "extra quantile key", [["set", [...SPEED0, 0, "median", "extra"], 1]]],
  ["DAILY", "estimate as text", [["set", [...SPEED0, 0, "median", "estimate"], "46"]]],
  ["DAILY", "unresolved latency", [["set", [...TTFT0, 0, "unresolved"], 1]]],
  ["DAILY", "unresolved above n", [["set", [...SPEED0, 1, "unresolved"], 3]]],
  ["DAILY", "negative unresolved", [["set", [...SPEED0, 0, "unresolved"], -1]]],
  ["DAILY", "unordered days", [["reverse", SPEED0]]],
  ["DAILY", "duplicate day", [["set", [...SPEED0, 1, "day"], "2026-10-08"]]],
  ["DAILY", "day before the window", [["set", [...SPEED0, 0, "day"], "2026-10-01"]]],
  ["DAILY", "day after the window", [["set", [...SPEED0, 1, "day"], "2026-10-11"]]],
  ["DAILY", "malformed day", [["set", [...SPEED0, 0, "day"], "2026-10-8"]]],
  ["DAILY", "zero-sample point", [["set", [...TTFT0, 1, "n"], 0]]],
  ["DAILY", "fractional n", [["set", [...TTFT0, 0, "n"], 5.5]]],
  ["DAILY", "extra point key", [["set", [...SPEED0, 0, "contributor"], "a"]]],
  ["WEEK", "weekly bin not on a Monday", [["set", [...SPEED0, 0, "day"], "2026-01-06"]]],
  ["WEEK", "weekly bin ends before the window", [["set", [...SPEED0, 0, "day"], "2025-12-29"]]],
  ["WEEK", "weekly bin after the window", [["set", [...SPEED0, 1, "day"], "2026-10-12"]]],
  // Privacy canary and bounds.
  ["DAILY", "local path in a string", [["set", ["generatedAt"], "/Users/someone/private"]]],
  ["DAILY", "participant identifier as an omitted model id",
    [["set", [...M2, "modelId"], "participant:01234567-89ab-cdef-0123-456789abcdef"]]],
  ["DAILY", "session marker as a model id", [["set", [...M1, "modelId"], "um_session_1"]]],
  ["DAILY", "too many points", [["fill", SPEED0, MAX_COMMUNITY_MODEL_PERFORMANCE_POINTS + 1, [...SPEED0, 1]]]],
  ["DAILY", "too many models", [["fill", ["models"], 65, M0]]],
];

// The one documented difference: the contract refuses a model the reviewed
// catalog cannot name, while the browser drops and counts it.
const OMIT_AND_COUNT = [
  ["DAILY", "unreviewed Codex model id", [["set", [...M0, "modelId"], "gpt-private-preview"]],
    { kept: ["gpt-5.3-codex-spark"], omitted: { models: 2, turns: 13 } }],
  ["DAILY", "Codex id under another provider", [["set", [...M1, "provider"], "anthropic_claude_code"]],
    { kept: ["gpt-5.6-luna"], omitted: { models: 2, turns: 9 } }],
];

function browserState(value) {
  return normalizeCommunityModelPerformance(value, { period: value?.period, speedMode: value?.speedMode });
}

test("the copied performance fixtures are plain JSON in the shapes the contract builds", () => {
  assert.equal(HEADER.schemaVersion, COMMUNITY_MODEL_PERFORMANCE_SCHEMA_VERSION);
  for (const [name, base] of Object.entries(BASES)) {
    assert.deepEqual(JSON.parse(JSON.stringify(base)), base, `${name} is JSON-serialisable`);
  }
  // The fixtures cover the cases the parity claim depends on.
  const points = Object.values(POINTS);
  assert.ok(points.some(point => point.n < 5), "a sparse point");
  assert.ok(points.some(point => point.n >= 5), "a banded point");
  assert.ok(points.some(point => point.unresolved > 0), "unresolved speed mass");
  assert.equal(WEEK.interval, "week");
  assert.equal(VALID_VARIANTS.length, 10);
  assert.equal(INVALID_MUTATIONS.length, 76);
  assert.equal(OMIT_AND_COUNT.length, 2);
  // Every Codex model the fixtures keep is one this site's catalog can name.
  const named = new Set(REVIEWED_MODEL_CATALOG
    .filter(model => model.provider === "openai_codex")
    .map(model => model.id));
  for (const base of Object.values(BASES)) {
    for (const model of base.models) {
      if (model.provider === "openai_codex") assert.ok(named.has(model.modelId), model.modelId);
    }
  }
});

test("every copied valid publication is accepted and rebuilt field for field", () => {
  for (const [baseName, label, ops] of VALID_VARIANTS) {
    const value = applyOps(BASES[baseName], ops);
    const name = `${baseName}: ${label}`;
    const result = browserState(value);
    assert.equal(result.state, "published", `browser accepts ${name}`);
    const nameable = value.models.filter(model => model.provider === "openai_codex");
    const omitted = value.models.filter(model => model.provider !== "openai_codex");
    assert.deepEqual(result.models.map(({ label: modelLabel, ...model }) => {
      assert.equal(typeof modelLabel, "string", name);
      assert.ok(modelLabel.length > 0, name);
      return model;
    }), nameable, `${name}: kept models are rebuilt field for field`);
    assert.deepEqual(result.omittedModels, {
      models: omitted.length,
      turns: omitted.reduce((sum, model) => sum + model.turns, 0),
    }, `${name}: omitted models are counted`);
    for (const key of ["revision", "generatedAt", "period", "interval", "start", "end", "speedMode",
      "excludedUnknownTurns", "contributors", "devices", "reports"]) {
      assert.equal(result[key], value[key], `${name}: ${key}`);
    }
    assert.equal(result.schemaVersion, "community-model-performance-v1");
    assert.equal(result.methodVersion, "performance-histogram-pool-type7-bounds-v1");
    assert.equal(result.population, "reported_samples");
    assert.equal(result.approximate, true);
  }
});

test("every copied invalid mutation refuses the whole slot", () => {
  const labels = new Set();
  for (const [baseName, label, ops] of INVALID_MUTATIONS) {
    const name = `${baseName}: ${label}`;
    assert.equal(labels.has(name), false, `unique label ${name}`);
    labels.add(name);
    const value = applyOps(BASES[baseName], ops);
    const result = browserState(value);
    assert.equal(result.state, "unsupported_schema", `browser refuses ${name}`);
    assert.deepEqual(result.models, [], name);
    assert.equal(result.omittedModels, null, name);
    assert.equal(Object.hasOwn(result, "contributors"), false, name);
  }
});

test("models this site cannot name are omitted and counted, never fatal", () => {
  // The only documented divergence from the contract, which refuses these.
  for (const [baseName, label, ops, expected] of OMIT_AND_COUNT) {
    const value = applyOps(BASES[baseName], ops);
    const result = browserState(value);
    assert.equal(result.state, "published", `browser keeps ${label}`);
    assert.deepEqual(result.models.map(model => model.modelId), expected.kept, label);
    assert.deepEqual(result.omittedModels, expected.omitted, label);
  }

  // A newer Codex model the client line names but this site's catalog slice may
  // not (reviewed-model-catalog-2026-09-23.1 has no gpt-6.1-sol). Its reported
  // samples count toward omittedModels instead of refusing the slot.
  const sitesNamesSol = REVIEWED_MODEL_CATALOG
    .some(model => model.provider === "openai_codex" && model.id === "gpt-6.1-sol");
  if (REVIEWED_MODEL_CATALOG_VERSION === "reviewed-model-catalog-2026-09-23.1") {
    assert.equal(sitesNamesSol, false, "the 2026-09-23.1 slice cannot name gpt-6.1-sol");
  }
  const sol = applyOps(DAILY, [["set", [...M0, "modelId"], "gpt-6.1-sol"]]);
  const solResult = browserState(sol);
  assert.equal(solResult.state, "published");
  if (sitesNamesSol) {
    assert.deepEqual(solResult.models.map(model => model.modelId), ["gpt-6.1-sol", "gpt-5.3-codex-spark"]);
    assert.deepEqual(solResult.omittedModels, { models: 1, turns: 4 });
  } else {
    assert.deepEqual(solResult.models.map(model => model.modelId), ["gpt-5.3-codex-spark"]);
    assert.deepEqual(solResult.omittedModels, { models: 2, turns: 13 });
  }

  // Omission never relaxes validation: an unnameable model is checked first.
  const brokenSol = applyOps(sol, [["set", [...M0, "speedTurns"], 7]]);
  assert.equal(browserState(brokenSol).state, "unsupported_schema");
});

test("shared object references refuse the performance slot", () => {
  // JSON never shares objects, but a caller could. Equal values, one object.
  const value = applyOps(DAILY, [["set", [...M1, "speed", "points", 0, "p10"], { estimate: 119, lower: 118, upper: 120 }]]);
  assert.equal(browserState(value).state, "published");
  value.models[1].speed.points[0].p10 = value.models[1].speed.points[0].p25;
  assert.equal(browserState(value).state, "unsupported_schema");
});

test("the serialized performance byte bound is enforced", () => {
  const days = Array.from({ length: MAX_COMMUNITY_MODEL_PERFORMANCE_POINTS }, (_, index) => (
    new Date(Date.UTC(2024, 0, 1 + index)).toISOString().slice(0, 10)
  ));
  const build = (count) => {
    const models = REVIEWED_MODEL_CATALOG.map(({ provider, id }) => ({
      provider,
      modelId: id,
      turns: count * 5,
      speedTurns: count * 5,
      ttftTurns: count * 5,
      timedResponses: count * 5,
      toolFreeTurns: 0,
      contributors: 1,
      devices: 1,
      speed: { unit: "tokens_per_second", points: days.slice(0, count).map(day => ({ ...POINTS.sparkSpeedMixed, day })) },
      ttft: { unit: "milliseconds", points: days.slice(0, count).map(day => ({ ...POINTS.dailyTtftBanded, day })) },
    }));
    return JSON.parse(JSON.stringify({
      ...HEADER, period: "all", interval: "day", start: days[0], end: days.at(-1), speedMode: "standard",
      excludedUnknownTurns: 0, contributors: 1, devices: 1, reports: 1, models,
    }));
  };
  const oversized = build(MAX_COMMUNITY_MODEL_PERFORMANCE_POINTS);
  assert.ok(new TextEncoder().encode(JSON.stringify(oversized)).byteLength > MAX_COMMUNITY_MODEL_PERFORMANCE_BYTES);
  assert.equal(browserState(oversized).state, "unsupported_schema");
  const within = build(400);
  assert.ok(new TextEncoder().encode(JSON.stringify(within)).byteLength < MAX_COMMUNITY_MODEL_PERFORMANCE_BYTES);
  const result = browserState(within);
  assert.equal(result.state, "published");
  const otherProviders = REVIEWED_MODEL_CATALOG.filter(model => model.provider !== "openai_codex").length;
  assert.equal(result.models.length, REVIEWED_MODEL_CATALOG.length - otherProviders);
  assert.deepEqual(result.omittedModels, { models: otherProviders, turns: otherProviders * 2000 });
});

test("the requested performance slot binds the payload", () => {
  assert.equal(normalizeCommunityModelPerformance(DAILY, { period: "7", speedMode: "standard" }).state, "published");
  for (const slot of [
    { period: "30", speedMode: "standard" },
    { period: "7", speedMode: "fast" },
    { period: "all", speedMode: "standard" },
  ]) {
    const result = normalizeCommunityModelPerformance(DAILY, slot);
    assert.equal(result.state, "unsupported_schema", JSON.stringify(slot));
    assert.equal(result.period, slot.period);
    assert.equal(result.speedMode, slot.speedMode);
  }
  for (const slot of [{}, { period: 7, speedMode: "standard" }, { period: "7", speedMode: "Standard" }]) {
    assert.deepEqual(normalizeCommunityModelPerformance(DAILY, slot), {
      state: "unsupported_schema", period: null, speedMode: null, models: [], omittedModels: null,
    });
  }
});

test("versioned performance uses only a complete closed public roster", () => {
  const performance = publishedModelPerformance();
  performance.models.pop();
  performance.models[0].modelId = "gpt-future-codex";
  const catalog = { manifestVersion: 4, manifestDigest: "a".repeat(64),
    modelConfig: [{ id: "gpt-future-codex", label: "Future Codex", family: "future", order: 0 }] };
  const payload = { schemaVersion: "community-model-performance-v2", performance, catalog };
  const result = normalizeCommunityModelPerformance(payload, PERFORMANCE_SLOT);
  assert.equal(result.state, "published");
  assert.equal(result.models[0].label, "Future Codex");
  assert.deepEqual(result.omittedModels, { models: 0, turns: 0 });
  for (const mutate of [
    p => { p.catalog.manifestDigest = null; },
    p => { p.catalog.manifestVersion = 1; },
    p => { p.catalog.modelConfig[0].label = "https://private.example"; },
    p => { p.catalog.modelConfig.push({ id: "gpt-other", label: "Other", family: "other", order: 0 }); },
    p => { p.catalog.modelConfig[0].order = 2; },
    p => { p.catalog.modelConfig[0].id = "different-model"; },
    p => { p.catalog.extra = true; },
    p => { p.performance.models[0].provider = "anthropic_claude_code"; },
  ]) {
    const bad = structuredClone(payload);
    mutate(bad);
    assert.equal(normalizeCommunityModelPerformance(bad, PERFORMANCE_SLOT).state, "unsupported_schema", mutate.toString());
  }
});

test("performance client falls back to the frozen v1 request when an old origin rejects format", async () => {
  const paths = [];
  const payload = publishedModelPerformance();
  const client = new PublicCommunityClient({ fetchImpl: async path => {
    paths.push(path);
    return paths.length === 1
      ? { ok: false, status: 400, json: async () => ({}) }
      : { ok: true, status: 200, json: async () => payload };
  } });
  assert.equal(await client.communityModelPerformance(PERFORMANCE_SLOT), payload);
  assert.deepEqual(paths, [
    "/api/v1/community/model-performance?period=7&speedMode=fast&format=2",
    "/api/v1/community/model-performance?period=7&speedMode=fast",
  ]);
});

test("verified catalog pricing and correction disclosures survive cache without repricing", () => {
  const current = { manifestVersion: 5, manifestDigest: "a".repeat(64), publishedAt: "2026-08-01T00:00:00Z",
    catalogVersion: "reviewed-5", registrySha256: "b".repeat(64), pricingMethodVersion: "server-api-price-equivalent-v0.6" };
  const prior = { ...current, manifestVersion: 4, manifestDigest: "c".repeat(64),
    catalogVersion: "reviewed-4", registrySha256: "d".repeat(64) };
  const spend = descriptor => ({
    basis: "reported_usage_event_time_api_price_equivalent_v1", currency: "USD", knownCostUsd: 2,
    coverage: "complete", usageEvents: 120, fullyPricedUsageEvents: 120, partiallyPricedUsageEvents: 0,
    unpricedUsageEvents: 0, pricingMethodVersion: descriptor.pricingMethodVersion,
    registrySha256: descriptor.registrySha256,
  });
  const payload = publishedDailySeries({ catalogPricing: current,
    publishedCatalogPricing: [{ ...prior, days: ["2026-08-06"] }],
    catalogDisclosures: [{ day: "2026-08-07", manifestVersion: 5, reportSha256: "e".repeat(64),
      kind: "historical_catalog_correction", recordedAt: "2026-08-08T01:00:00.000Z" }],
    days: [publishedDailyDay("2026-08-06", 1, { payload: { apiEquivalentSpend: spend(prior) } }),
      publishedDailyDay("2026-08-07", 2, { payload: { apiEquivalentSpend: spend(current) } })],
  });
  const normalized = normalizeCommunityDailySeries(payload);
  assert.deepEqual(normalized.catalogPricing, current);
  assert.deepEqual(normalized.publishedCatalogPricing, payload.publishedCatalogPricing);
  const documentRef = fakeDocument(), container = documentRef.createElement("div");
  renderCommunityDailySeries({ documentRef, container, payload });
  assert.match(container.text, /A catalog review corrected the estimate for Aug 7, 2026/u);
  assert.doesNotMatch(container.text, /Repricing pending/u);
  assert.match(container.text, /Some published estimates use earlier pricing/u);
  assert.match(container.text, /\$4/u);
  const cached = projectCommunityDailyPayloadForCache(payload);
  assert.deepEqual(normalizeCommunityDailySeries(cached, { retained: true }), normalized);
  assert.deepEqual(payload.days[0].payload.apiEquivalentSpend, spend(prior));
  for (const mutate of [
    p => { p.catalogPricing.manifestDigest = "invalid"; },
    p => { p.catalogPricing.manifestVersion = 1; },
    p => { p.catalogPricing.publishedAt = "2026-02-30T00:00:00Z"; },
    p => { p.publishedCatalogPricing[0].manifestVersion = 1; },
    p => { p.publishedCatalogPricing[0].manifestVersion = p.catalogPricing.manifestVersion; },
    p => { p.publishedCatalogPricing[0].days = ["2026-08-07"]; },
    p => { p.publishedCatalogPricing[0].days.push("2026-08-06"); },
  ]) {
    const bad = structuredClone(payload); mutate(bad);
    const normalizedBad = normalizeCommunityDailySeries(bad);
    assert.ok(normalizedBad.catalogPricing === null || normalizedBad.publishedCatalogPricing === null);
    const stored = projectCommunityDailyPayloadForCache(bad);
    assert.deepEqual(normalizeCommunityDailySeries(stored, { retained: true }), normalizedBad);
  }
});

test("a compiled rollback keeps its price identity alongside signed historical heads", () => {
  const compiled = { registrySha256: "b".repeat(64), pricingMethodVersion: "server-api-price-equivalent-v0.6" };
  const prior = { manifestVersion: 4, manifestDigest: "a".repeat(64), publishedAt: "2026-08-01T00:00:00Z",
    catalogVersion: "reviewed-4", registrySha256: "d".repeat(64), pricingMethodVersion: compiled.pricingMethodVersion };
  const spend = descriptor => ({ basis: "reported_usage_event_time_api_price_equivalent_v1", currency: "USD",
    knownCostUsd: 2, coverage: "complete", usageEvents: 120, fullyPricedUsageEvents: 120,
    partiallyPricedUsageEvents: 0, unpricedUsageEvents: 0, pricingMethodVersion: descriptor.pricingMethodVersion,
    registrySha256: descriptor.registrySha256 });
  const payload = publishedDailySeries({ compiledCatalogPricing: compiled,
    publishedCatalogPricing: [{ ...prior, days: ["2026-08-06"] }],
    days: [publishedDailyDay("2026-08-06", 1, { payload: { apiEquivalentSpend: spend(prior) } }),
      publishedDailyDay("2026-08-07", 2, { payload: { apiEquivalentSpend: spend(compiled) } })] });
  const normalized = normalizeCommunityDailySeries(payload);
  assert.deepEqual(normalized.compiledCatalogPricing, compiled);
  assert.deepEqual(normalizeCommunityDailySeries(projectCommunityDailyPayloadForCache(payload), { retained: true }), normalized);
  const documentRef = fakeDocument(), container = documentRef.createElement("div");
  renderCommunityDailySeries({ documentRef, container, payload });
  assert.match(container.text, /Some published estimates use earlier pricing/u);
  assert.match(container.text, /\$4/u);
  const complete = publishedDailySeries({ compiledCatalogPricing: compiled,
    days: payload.days.slice(1) });
  for (const response of [complete, projectCommunityDailyPayloadForCache(complete)]) {
    const done = documentRef.createElement("div");
    renderCommunityDailySeries({ documentRef, container: done, payload: response });
    assert.match(done.text, /\$2/u);
    assert.doesNotMatch(done.text, /earlier pricing|unrecognized pricing|Repricing pending/u);
  }
  // Re-advancing has the inverse mix: compiled heads stay historical
  // until replay publishes their replacements under the signed catalog.
  const compiledGroup = { manifestVersion: 1, ...compiled, days: ["2026-08-07"] };
  const resumed = { ...payload, catalogPricing: prior, publishedCatalogPricing: [compiledGroup] };
  delete resumed.compiledCatalogPricing;
  const conflicting = { ...resumed, compiledCatalogPricing: compiled };
  assert.equal(normalizeCommunityDailySeries(conflicting).state, "unsupported_schema");
  assert.equal(projectCommunityDailyPayloadForCache(conflicting), null);
  const active = normalizeCommunityDailySeries(resumed);
  assert.deepEqual(active.publishedCatalogPricing, [compiledGroup]);
  assert.deepEqual(normalizeCommunityDailySeries(projectCommunityDailyPayloadForCache(resumed), { retained: true }), active);
  const nextView = documentRef.createElement("div");
  renderCommunityDailySeries({ documentRef, container: nextView, payload: resumed });
  assert.match(nextView.text, /Some published estimates use earlier pricing/u);
  assert.match(nextView.text, /\$4/u);
  for (const bad of [
    { ...resumed, catalogPricing: null },
    { ...resumed, publishedCatalogPricing: [{ ...compiledGroup, manifestDigest: "b".repeat(64) }] },
    { ...resumed, publishedCatalogPricing: [{ ...compiledGroup, days: ["2026-08-06"] }] },
    { ...resumed, publishedCatalogPricing: [compiledGroup, compiledGroup] },
    { ...resumed, publishedCatalogPricing: [{ ...compiledGroup, manifestVersion: 2 }] },
  ]) {
    assert.equal(normalizeCommunityDailySeries(bad).publishedCatalogPricing, null);
    assert.equal(normalizeCommunityDailySeries(projectCommunityDailyPayloadForCache(bad), { retained: true }).publishedCatalogPricing, null);
  }
  for (const invalid of [{ ...compiled, registrySha256: "invalid" }, { ...compiled, extra: true }, null]) {
    const bad = { ...payload, compiledCatalogPricing: invalid };
    assert.equal(normalizeCommunityDailySeries(bad).compiledCatalogPricing, null);
    assert.equal(normalizeCommunityDailySeries(projectCommunityDailyPayloadForCache(bad), { retained: true }).compiledCatalogPricing, null);
  }
});


test("compiled rollback corrections are disclosed, cached, and bounded to the published contract", () => {
  const disclosure = { day: "2026-08-07", manifestVersion: 1, reportSha256: "e".repeat(64),
    kind: "historical_catalog_correction", recordedAt: "2026-08-08T01:00:00.000Z" };
  const payload = publishedDailySeries({ catalogDisclosures: [disclosure] });
  const normalized = normalizeCommunityDailySeries(payload);
  assert.deepEqual(normalized.catalogDisclosures, [disclosure]);
  const cached = projectCommunityDailyPayloadForCache(payload);
  assert.deepEqual(normalizeCommunityDailySeries(cached, { retained: true }), normalized);
  const documentRef = fakeDocument(), container = documentRef.createElement("div");
  renderCommunityDailySeries({ documentRef, container, payload });
  assert.match(container.text, /A catalog review corrected/u);
  renderCommunityDailySeries({ documentRef, container, payload: cached });
  assert.match(container.text, /A catalog review corrected/u);
  const hero = documentRef.createElement("div");
  renderCommunityDailySeries({ documentRef, container, payload, summaryContainer: hero });
  assert.match(hero.text, /A catalog review corrected the estimate for Aug 7, 2026/u);
  const multiple = { ...payload,
    catalogDisclosures: [{ ...disclosure, day: "2026-08-06" }, disclosure],
  };
  renderCommunityDailySeries({ documentRef, container, payload: multiple, summaryContainer: hero });
  assert.match(hero.text, /A catalog review corrected estimates for 2 days/u);
  assert.doesNotMatch(hero.text, /the estimate for Aug 7/u);
  assert.deepEqual(hero.children.map(child => child.className), ["snapshot-quality-grid", "catalog-pricing-note"]);
  renderCommunityDailySeries({ documentRef, container, payload: publishedDailySeries(), summaryContainer: hero });
  assert.deepEqual(hero.children.map(child => child.className), ["snapshot-quality-grid"]);
  renderCommunityDailySeries({ documentRef, container, payload: null, summaryContainer: hero });
  assert.equal(hero.text, "", "do not leave a previous price or correction visible without a valid series");
  assert.ok(COMMUNITY_DAILY_CACHE_SCHEMA_IDENTITY.split("|").includes("catalog-pricing-and-corrections-v2"));
  for (const disclosures of [
    null, {}, [{ ...disclosure, manifestVersion: 0 }], [{ ...disclosure, manifestVersion: 2147483648 }],
    [{ ...disclosure, manifestVersion: 1.5 }], [{ ...disclosure, reportSha256: "bad" }],
    [{ ...disclosure, kind: "other" }], [{ ...disclosure, extra: true }],
    [{ ...disclosure, day: "2026-08-05" }], [disclosure, disclosure],
    [{ ...disclosure, recordedAt: "2026-02-30T01:00:00.000Z" }],
    [{ ...disclosure, recordedAt: "2026-08-08" }],
  ]) {
    const invalid = { ...payload, catalogDisclosures: disclosures };
    assert.deepEqual(normalizeCommunityDailySeries(invalid), { state: "unsupported_schema", days: [] });
    assert.deepEqual(normalizeCommunityDailySeries(invalid, { retained: true }), { state: "unsupported_schema", days: [] });
    assert.equal(projectCommunityDailyPayloadForCache(invalid), null);
    renderCommunityDailySeries({ documentRef, container, payload: invalid });
    assert.doesNotMatch(container.text, /A catalog review corrected/u);
  }
});

test("current public roster replaces the compiled roster and preserves pinned and fitted cards", () => {
  const nowMs = Date.parse("2026-09-07T12:00:00.000Z");
  const payload = publicAllowanceFixture(nowMs);
  const breakdown = payload.allowanceBreakdowns;
  Object.assign(breakdown, {
    schemaVersion: "community-allowance-breakdowns-v1.5",
    basis: "seven_day_codex_pro20x_equivalent_personal_plans_trailing_30d_promax25",
    normalization: "pro_x1_prolite_x4_promax_x0_8_plus_x20",
    modelBasis: "seven_day_codex_pro20x_equivalent_per_model_composition_promax25",
    modelConfig: [
      { id: "gpt-6-sol", label: "GPT-6 Sol", family: "sol", order: 0 },
      { id: "gpt-6.1-sol", label: "GPT-6.1 Sol", family: "sol", order: 1 },
      { id: "gpt-future-codex", label: "Future Codex", family: "future", order: 2 },
      { id: "gpt-future-no-fit", label: "Future without a fit", family: "future", order: 3 },
    ],
  });
  breakdown.days.at(-1).models.push(["gpt-future-codex", 1234, 2]);
  for (const [index, day] of breakdown.days.entries()) {
    const { centralUsd, participantCount, fitCount, band80Usd } = payload.days[index].payload.allowance;
    day.combined = { centralUsd, participantCount, fitCount, band80Usd };
    day.byPlanType.promax = structuredClone(day.byPlanType.pro);
  }
  const normalized = normalizeCommunityDailySeries(payload, { nowMs });
  assert.equal(normalized.breakdowns.modelMetadata, "applied");
  const chart = buildCommunityAllowanceChartModel(normalized, { view: "models" });
  assert.deepEqual(chart.cardSeries.map(card => card.key), ["gpt-6-sol", "gpt-6.1-sol", "gpt-future-codex"]);
  assert.equal(chart.cardSeries[1].latest, null);
  assert.deepEqual(chart.legendSeries.map(item => item.key), ["gpt-6-sol", "gpt-future-codex"]);
  const cached = projectCommunityDailyPayloadForCache(payload, { nowMs });
  const restored = normalizeCommunityDailySeries(cached, { nowMs, retained: true });
  assert.deepEqual(buildCommunityAllowanceChartModel(restored, { view: "models" }).cardSeries, chart.cardSeries);
  const documentRef = fakeDocument(), container = documentRef.createElement("div");
  assert.equal(renderCommunityAllowanceSection({ documentRef, container, payload, view: "models", nowMs }), "published");
  assert.match(container.text, /Future Codex/u);
  assert.doesNotMatch(container.text, /GPT-6 Astra|GPT-5\.6 Luna|Future without a fit/u);
});
