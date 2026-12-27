import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import {
  MODEL_COMPOSITION_POLICY,
} from "../../../packages/quota-analysis/index.js";
import {
  COMPOSITION_MINIMUM_MODEL_COST_SHARE_PERCENT,
  LEGACY_TEXT_CATALOG,
  SUPPORTED_LOCALES,
  WEEKLY_CALIBRATION_MINIMUM_DISPLAYED_SPAN_PP,
  WEEKLY_CALIBRATION_MINIMUM_QUOTA_BOUNDARIES,
  translate,
  translateLegacyText,
} from "../public/localization.js";

test("every explicit dashboard translation key resolves through the browser catalog", async () => {
  const markup = await readFile(new URL("../public/index.html", import.meta.url), "utf8");
  const keys = new Set([...markup.matchAll(/data-i18n(?:-(?:aria-label|alt|title|placeholder))?="([^"]+)"/gu)]
    .map(match => match[1]));
  assert.ok(keys.size > 0);
  for (const key of keys) {
    for (const locale of SUPPORTED_LOCALES) {
      const copy = translate(key, {}, locale);
      assert.ok(copy.trim().length > 0, `${locale}: ${key}`);
      assert.notEqual(copy, key, `${locale}: ${key} must not leak into the rendered dashboard`);
    }
  }
});

test("published privacy disclosures match the static page and resolve in every locale", async () => {
  const html = await readFile(new URL("../public/privacy.html", import.meta.url), "utf8");
  const normalize = (value) => value.replaceAll("&amp;", "&").replace(/\s+/gu, " ").trim();
  const messages = new Map([...html.matchAll(/data-i18n="(privacy\.[^"]+)">([^<]*)</gu)]
    .map(([, key, content]) => [key, normalize(content)]));
  assert.match(messages.get("privacy.uninstall.zapRemoves"), /Electron profile and migration backups/u);
  assert.match(messages.get("privacy.localProcessing.stores"), /on your device/u);
  for (const [key, content] of messages) {
    assert.equal(normalize(translate(key, {}, "en-US")), content, key);
    for (const locale of SUPPORTED_LOCALES) {
      const copy = translate(key, {}, locale);
      assert.ok(copy.trim() && copy !== key, `${locale}: ${key}`);
    }
  }
});

test("unavailable fitted-rate copy follows the weekly calibration contract", async () => {
  const contractSource = await readFile(
    new URL("../../../src/reporting/weekly-calibration.js", import.meta.url),
    "utf8",
  );
  const pointMinimumMatch = contractSource.match(
    /if \(points\.length < (\d+)\)/u,
  );
  const spanMinimumMatch = contractSource.match(
    /if \(fullSpanPp < (\d+)\)/u,
  );
  assert.ok(pointMinimumMatch, "weekly calibration point minimum is present in the contract");
  assert.ok(spanMinimumMatch, "weekly calibration span minimum is present in the contract");
  const contractPointMinimum = Number(pointMinimumMatch[1]);
  const contractSpanMinimum = Number(spanMinimumMatch[1]);
  assert.equal(
    WEEKLY_CALIBRATION_MINIMUM_QUOTA_BOUNDARIES,
    contractPointMinimum,
  );
  assert.equal(
    WEEKLY_CALIBRATION_MINIMUM_DISPLAYED_SPAN_PP,
    contractSpanMinimum,
  );

  for (const locale of SUPPORTED_LOCALES) {
    const copy = translate("dashboard.calibration.noRate", {}, locale);
    assert.match(copy, new RegExp(String(contractPointMinimum), "u"), locale);
    assert.match(copy, new RegExp(String(contractSpanMinimum), "u"), locale);
  }

  const hostedCopy = translate("dashboard.unavailable.companionCopy");
  assert.match(hostedCopy, /Applications/u);
  assert.match(hostedCopy, /installer/u);

  const inAppCopy = translate("dashboard.unavailable.companionInAppCopy");
  assert.match(inAppCopy, /Refresh/u);
  assert.match(inAppCopy, /quit and reopen/u);
  assert.match(inAppCopy, /contact Support/u);
  assert.doesNotMatch(inAppCopy, /Applications|installer|install/u);
});

test("shared per-model rate copy states the kernel's own share floor", async () => {
  // The card tells the reader the exact share below which a model gets no rate
  // of its own. That number is the composition kernel's, mirrored into the
  // browser catalog because it cannot import the kernel; a silent drift would
  // print a threshold the fit does not use.
  assert.equal(
    COMPOSITION_MINIMUM_MODEL_COST_SHARE_PERCENT / 100,
    MODEL_COMPOSITION_POLICY.minimumModelCostShare,
  );

  for (const locale of SUPPORTED_LOCALES) {
    const copy = translate(
      "dashboard.calibration.perModelSharedExplainer",
      { threshold: `${COMPOSITION_MINIMUM_MODEL_COST_SHARE_PERCENT}%` },
      locale,
    );
    assert.match(
      copy,
      new RegExp(`${COMPOSITION_MINIMUM_MODEL_COST_SHARE_PERCENT}%`, "u"),
      locale,
    );
    assert.doesNotMatch(copy, /\{threshold\}/u, locale);
  }

  // A model the fit could not price is named with its share, never with a
  // borrowed figure.
  for (const locale of SUPPORTED_LOCALES) {
    for (const key of [
      "dashboard.calibration.perModelShared",
      "dashboard.calibration.perModelNoRate",
    ]) {
      const copy = translate(key, { share: "0.2%" }, locale);
      assert.match(copy, /0\.2%/u, `${key} ${locale}`);
      assert.doesNotMatch(copy, /\{share\}/u, `${key} ${locale}`);
    }
    assert.equal(
      translate("dashboard.calibration.perModelRateUnavailable", {}, locale)
        .trim().length > 0,
      true,
      locale,
    );
  }
});

test("accounting period history labels preserve three-locale parity", () => {
  const labels = [
    [
      "accounting.period.indexedHistory",
      ["Indexed history", "已索引历史", "Historial indexado"],
    ],
    [
      "accounting.period.indexedHistorySoFar",
      ["Indexed history so far", "目前已索引的历史", "Historial indexado hasta ahora"],
    ],
  ];

  for (const [key, expected] of labels) {
    assert.deepEqual(
      SUPPORTED_LOCALES.map((locale) => translate(key, {}, locale)),
      expected,
      key,
    );
  }
});

test("sharing notices disclose plain-text model labels in every locale", async () => {
  // Model labels pass as plain text, as Codex reports them, including models
  // not yet reviewed (docs/decisions/2026-10-02-catalog-vocabulary-plain-text.md).
  // The notice and the Settings description must say so in every shipped
  // locale without losing the counter placeholder or the privacy boundary.
  const expectations = {
    "en-US": {
      asReported: /as Codex reports them/u,
      unreviewed: /not (?:yet )?reviewed/u,
      staysLocal: /raw account identifiers stay on this device/u,
    },
    "zh-Hans": {
      asReported: /按 Codex 报告的?原样/u,
      unreviewed: /尚未审核/u,
      staysLocal: /原始账户标识符会留在此设备上/u,
    },
    es: {
      asReported: /tal como las informa Codex/u,
      unreviewed: /aún no (?:ha )?revisad/u,
      staysLocal: /identificadores de cuenta sin procesar permanecen en este dispositivo/u,
    },
  };
  assert.deepEqual(Object.keys(expectations), [...SUPPORTED_LOCALES]);

  for (const key of [
    "electron.sharing.notice.copy",
    "electron.settings.sharing.description",
  ]) {
    const rendered = SUPPORTED_LOCALES.map((locale) => translate(key, { index: 2 }, locale));
    assert.equal(new Set(rendered).size, SUPPORTED_LOCALES.length, `${key} is translated in every locale`);
    for (const [position, locale] of SUPPORTED_LOCALES.entries()) {
      const copy = rendered[position];
      const expected = expectations[locale];
      assert.match(copy, expected.asReported, `${key} ${locale} says labels are shared as reported`);
      assert.match(copy, expected.unreviewed, `${key} ${locale} names unreviewed models`);
      assert.match(copy, expected.staysLocal, `${key} ${locale} keeps the privacy boundary`);
      assert.doesNotMatch(copy, /\{[A-Za-z][A-Za-z0-9_.-]*\}/u, `${key} ${locale} leaves no placeholder`);
    }
  }

  for (const locale of SUPPORTED_LOCALES) {
    const raw = translate("electron.sharing.notice.copy", {}, locale);
    assert.deepEqual(raw.match(/\{[A-Za-z][A-Za-z0-9_.-]*\}/gu), ["{index}"], `${locale} notice keeps {index}`);
    assert.match(translate("electron.sharing.notice.copy", { index: 2 }, locale), /2/u, locale);
  }

  // The dashboard shell shows its static fallback before hydration, so the
  // disclosure must already be there in en-US rather than appear only after
  // the catalog loads.
  const markup = await readFile(new URL("../public/index.html", import.meta.url), "utf8");
  for (const [id, key] of [
    ["electron-sharing-notice-copy", "electron.sharing.notice.copy"],
    ["electron-accountless-sharing-description", "electron.settings.sharing.description"],
  ]) {
    const fallback = markup.match(new RegExp(`<p id="${id}"[^>]*\\sdata-i18n="${key.replaceAll(".", "\\.")}"[^>]*>([^<]*)</p>`, "u"));
    assert.ok(fallback, `index.html keeps #${id} bound to ${key}`);
    assert.equal(fallback[1], translate(key, {}, "en-US"), `#${id} fallback equals the en-US catalog copy`);
  }
});

test("dashboard and translation copy never recommends blanket Keychain approval", async () => {
  const appSource = await readFile(new URL("../public/app.js", import.meta.url), "utf8");
  const html = await readFile(new URL("../public/index.html", import.meta.url), "utf8");
  const blanketApproval = /Always Allow|Permitir siempre|始终允许/iu;
  assert.doesNotMatch(appSource, blanketApproval);
  assert.doesNotMatch(html, blanketApproval);
  for (const [english, translations] of Object.entries(LEGACY_TEXT_CATALOG)) {
    for (const copy of [english, ...translations]) assert.doesNotMatch(copy, blanketApproval);
  }
});
