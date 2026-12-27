import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";

import {
  mountSettingsPage,
  normalizeElectronSharingPreference,
} from "../public/electron-settings.js";

import { translate } from "../public/i18n.generated.js";

const APP_SOURCE_URL = new URL("../public/app.js", import.meta.url);

function extractFunction(source, name) {
  const start = source.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `production source defines ${name}`);
  const opening = source.indexOf("{", start);
  let depth = 0;
  for (let index = opening; index < source.length; index += 1) {
    if (source[index] === "{") depth += 1;
    if (source[index] !== "}") continue;
    depth -= 1;
    if (depth === 0) return source.slice(start, index + 1);
  }
  assert.fail(`production source closes ${name}`);
}

function validProjection(overrides = {}) {
  return {
    available: true,
    current: true,
    enabled: false,
    state: "pending_notices",
    basis: "default_off",
    noticeCount: 0,
    nextNoticeIndex: 1,
    noticeDue: true,
    nextNoticeAt: "2026-09-04T00:00:00.000Z",
    earliestActivationAt: "2026-09-11T00:00:00.000Z",
    transportStatus: "unavailable",
    ...overrides,
  };
}

test("Electron sharing projection is bounded and fail-closed", () => {
  const pending = normalizeElectronSharingPreference(validProjection());
  assert.deepEqual(Object.keys(pending), [
    "available", "current", "enabled", "state", "basis", "noticeCount",
    "nextNoticeIndex", "noticeDue", "nextNoticeAt", "earliestActivationAt",
    "transportStatus",
  ]);
  assert.equal(pending.enabled, false);
  assert.equal(pending.transportStatus, "unavailable");

  const enabled = normalizeElectronSharingPreference(validProjection({
    enabled: true,
    state: "enabled",
    basis: "default_on",
    noticeDue: false,
    nextNoticeIndex: null,
    nextNoticeAt: null,
    earliestActivationAt: null,
  }));
  assert.equal(enabled.enabled, true);
  assert.equal(enabled.transportStatus, "unavailable");
  assert.equal(
    normalizeElectronSharingPreference(validProjection({
      enabled: true,
      state: "enabled",
      basis: "user_choice",
      noticeDue: false,
      nextNoticeIndex: null,
      nextNoticeAt: null,
      earliestActivationAt: null,
      transportStatus: "recovery_required",
    })).transportStatus,
    "recovery_required",
  );
  assert.equal(
    normalizeElectronSharingPreference(validProjection({ nextNoticeAt: "not-a-date" })),
    null,
  );
  assert.equal(
    normalizeElectronSharingPreference(validProjection({ earliestActivationAt: "not-a-date" })),
    null,
  );
  assert.equal(
    normalizeElectronSharingPreference(validProjection({
      available: false,
      current: false,
      enabled: true,
      transportStatus: "unexpected",
    })).enabled,
    false,
  );
});

test("Electron sharing UI uses the accountless bridge and visible receipt gate", async () => {
  const [appSource, indexHtml, settingsHtml, settingsSource, settingsCss] = await Promise.all([
    readFile(APP_SOURCE_URL, "utf8"),
    readFile(new URL("../public/index.html", import.meta.url), "utf8"),
    readFile(new URL("../public/electron-settings.html", import.meta.url), "utf8"),
    readFile(new URL("../public/electron-settings.js", import.meta.url), "utf8"),
    readFile(new URL("../public/electron-settings.css", import.meta.url), "utf8"),
  ]);
  assert.match(appSource, /getSharingPreference\(\)/u);
  assert.match(appSource, /setSharingEnabled\(enabled\)/u);
  assert.match(appSource, /sharingNoticePresented\(index\)/u);
  assert.match(appSource, /case "recovery_required":/u);
  assert.match(appSource, /document\.visibilityState !== "visible"/u);
  assert.match(appSource, /getBoundingClientRect\(\)/u);
  assert.match(appSource, /innerWidth/u);
  assert.match(appSource, /listen\(globalThis\.window, "scroll", retry\)/u);
  assert.match(appSource, /listen\(globalThis\.window, "resize", retry\)/u);
  assert.match(appSource, /electronSharingNoticeReceiptIndex = index/u);
  assert.match(appSource, /preference\.noticeCount === receiptIndex/u);
  assert.match(indexHtml, /id="electron-sharing-notice"/u);
  assert.match(indexHtml, /id="electron-sharing-share-now"/u);
  assert.match(indexHtml, /id="electron-sharing-keep-off"/u);
  assert.doesNotMatch(settingsHtml, /id="settings-sharing-enabled"/u);
  assert.match(settingsHtml, /id="settings-manage-sharing"/u);
  assert.match(indexHtml, /id="electron-accountless-sharing-enabled"/u);
  assert.match(indexHtml, /id="electron-accountless-sharing-description"/u);
  assert.doesNotMatch(indexHtml, /id="electron-accountless-open-settings"/u);
  assert.match(settingsSource, /settingsSharingBridge\.getSharingPreference\(\)/u);
  assert.match(settingsSource, /case "recovery_required":/u);
  assert.doesNotMatch(settingsSource, /settingsSharingBridge\.setSharingEnabled/u);
  assert.match(settingsSource, /function setOperationStatus\(documentRef, value, \{ error = false \} = \{\}\)/u);
  assert.match(settingsSource, /"is-success", hasMessage && !error/u);
  assert.match(settingsSource, /"is-error", hasMessage && error/u);
  assert.match(settingsCss, /\.settings-operation-status\.is-success\s*\{\s*color: var\(--green\);/u);
  assert.match(settingsCss, /\.settings-operation-status\.is-error\s*\{\s*color: var\(--rust\);/u);
  assert.match(settingsHtml, /id="settings-download-update"[^>]*hidden[^>]*disabled/u);
  assert.match(settingsHtml, /id="settings-install-update"[^>]*hidden[^>]*disabled/u);
  assert.match(settingsSource, /"downloadUpdate",\s*"installUpdateAndRestart",\s*"setAutomaticDownload"/u);
  assert.match(settingsSource, /void invoke\("downloadUpdate"\)/u);
  assert.match(settingsSource, /void invoke\("installUpdateAndRestart"\)/u);
  assert.match(settingsSource, /void invoke\("setAutomaticDownload", event\.target\.checked === true\)/u);
});

test("paused and history-held sharing render distinctly in Community and Settings in every locale", async () => {
  const [appSource, settingsSource] = await Promise.all([
    readFile(APP_SOURCE_URL, "utf8"),
    readFile(new URL("../public/electron-settings.js", import.meta.url), "utf8"),
  ]);
  for (const [locale, state, expected] of [
    ["en-US", "paused", "Sharing is paused. Local analysis remains available."],
    ["zh-Hans", "paused", "共享已暂停。本地分析仍可使用。"],
    ["es", "paused", "La compartición está en pausa. El análisis local sigue disponible."],
    ["en-US", "history_hold", "Some earlier activity is held for review. Eligible newer days can still be shared while the app is open."],
    ["zh-Hans", "history_hold", "部分较早的活动暂缓共享，等待审核。应用打开时仍可共享符合条件的较新日期。"],
    ["es", "history_hold", "Parte de la actividad anterior está pendiente de revisión. Se pueden seguir compartiendo días recientes aptos mientras la aplicación esté abierta."],
  ]) {
    const preference = normalizeElectronSharingPreference(validProjection({
      enabled: true, state: "enabled", basis: "user_choice", transportStatus: state,
    }));
    assert.equal(Object.hasOwn(preference, "pausedReason"), false);
    const communityElements = new Map([
      "#electron-accountless-community", "#electron-accountless-community-state",
      "#electron-accountless-community-transport", "#electron-accountless-sharing-enabled",
      "#electron-accountless-sharing-error",
    ].map((key) => [key, { hidden: false, checked: false, disabled: false, textContent: "" }]));
    const renderCommunity = new Function(
      "$", "electronSharingPreference", "setLocalizedText",
      `const electronSharingBridge = () => ({});
       const electronSharingBusy = false;
       const electronSharingNoticeAckError = false;
       ${extractFunction(appSource, "electronSharingStateMessageKey")}
       ${extractFunction(appSource, "electronSharingTransportMessageKey")}
       ${extractFunction(appSource, "renderElectronAccountlessCommunity")}
       return renderElectronAccountlessCommunity;`,
    )(
      (key) => communityElements.get(key),
      preference,
      (element, key) => { element.textContent = translate(key, {}, { locale }); },
    );
    renderCommunity();
    assert.equal(communityElements.get("#electron-accountless-community-transport").textContent, expected);
    assert.equal(communityElements.get("#electron-accountless-sharing-enabled").checked, true);
    assert.equal(communityElements.get("#electron-accountless-sharing-enabled").disabled, false);

    const settingsElements = new Map([
      "#settings-sharing-state", "#settings-sharing-transport",
    ].map((key) => [key, { textContent: "" }]));
    const renderSettings = new Function(
      "translateSettingsMessage",
      `${extractFunction(settingsSource, "sharingStateMessageKey")}
       ${extractFunction(settingsSource, "sharingTransportMessageKey")}
       ${extractFunction(settingsSource, "renderSharingPreference")}
       return renderSharingPreference;`,
    )((localizer, key, values = {}) => localizer.t(key, values));
    renderSettings(
      { querySelector: (key) => settingsElements.get(key) },
      preference,
      true,
      { t: (key, values) => translate(key, values, { locale }) },
    );
    assert.equal(settingsElements.get("#settings-sharing-transport").textContent, expected);
  }
});

test("Community sharing confirms saved state and restores it after a rejected change", async () => {
  const source = await readFile(APP_SOURCE_URL, "utf8");
  const elements = new Map([
    "#electron-accountless-community", "#electron-accountless-community-state",
    "#electron-accountless-community-transport", "#electron-accountless-sharing-enabled",
    "#electron-accountless-sharing-error",
  ].map((key) => [key, { hidden: false, checked: false, disabled: true, textContent: "" }]));
  let resolveSave;
  let rejectSave;
  const calls = [];
  const bridge = { setSharingEnabled(enabled) {
    calls.push(enabled);
    return new Promise((resolve, reject) => { resolveSave = resolve; rejectSave = reject; });
  } };
  const fixture = new Function(
    "$", "electronSharingBridge", "normalizeElectronSharingPreference", "initialPreference",
    `let electronSharingPreference = initialPreference;
     let electronSharingBusy = false;
     let electronSharingNoticeAckError = false;
     const electronSharingStateMessageKey = value => value.enabled ? "enabled" : "off";
     const electronSharingTransportMessageKey = value => value.transportStatus;
     const setLocalizedText = (element, key) => { element.textContent = key; };
     const renderElectronSharingNotice = () => {};
     ${extractFunction(source, "renderElectronAccountlessCommunity")}
     async ${extractFunction(source, "setElectronSharingEnabled")}
     return { render: renderElectronAccountlessCommunity, set: setElectronSharingEnabled };`,
  )((key) => elements.get(key), () => bridge, normalizeElectronSharingPreference, validProjection());
  const control = elements.get("#electron-accountless-sharing-enabled");
  const error = elements.get("#electron-accountless-sharing-error");
  fixture.render();
  assert.equal(control.disabled, false);
  const saving = fixture.set(true);
  assert.equal(control.disabled, true, "prevent a competing change while saving");
  assert.equal(await fixture.set(false), false);
  assert.deepEqual(calls, [true]);
  resolveSave(validProjection({ enabled: true, state: "enabled", basis: "user_choice",
    noticeDue: false, nextNoticeIndex: null, nextNoticeAt: null, earliestActivationAt: null }));
  assert.equal(await saving, true);
  assert.equal(control.checked, true);
  assert.equal(control.disabled, false);
  assert.equal(error.hidden, true);
  assert.equal(elements.get("#electron-accountless-community-transport").textContent, "unavailable");

  control.checked = false;
  const failedSave = fixture.set(false);
  rejectSave(new Error("synthetic unavailable store"));
  assert.equal(await failedSave, false);
  assert.equal(control.checked, true, "restore the last confirmed choice after a failed save");
  assert.equal(control.disabled, false);
  assert.equal(error.hidden, false);
});

test("Electron settings expose one analyzed Codex folder and retain extras without actions", async () => {
  const [settingsHtml, settingsSource] = await Promise.all([
    readFile(new URL("../public/electron-settings.html", import.meta.url), "utf8"),
    readFile(new URL("../public/electron-settings.js", import.meta.url), "utf8"),
  ]);
  const renderer = extractFunction(settingsSource, "renderCodexRoots");
  assert.match(settingsHtml, /TiboTattle analyzes the selected Codex folder/u);
  assert.match(settingsHtml, /retained for future multi-folder support and are not analyzed/u);
  assert.match(settingsHtml, /id="settings-add-codex-root"[^>]*hidden[^>]*disabled/u);
  assert.match(settingsHtml, /id="settings-use-default-codex-folder"[^>]*disabled/u);
  assert.match(renderer, /add\.hidden = true;[\s\S]*?add\.disabled = true;/u);
  assert.match(renderer, /useDefault\.hidden = false;[\s\S]*?useDefault\.disabled = !bridgeAvailable/u);
  assert.match(renderer, /electron\.settings\.codexRoots\.retained/u);
  assert.match(renderer, /if \(isPrimary && detailsAvailable && \(root\.kind === "custom" \|\| roots\.length === 1\)\)/u);
  assert.doesNotMatch(renderer, /addCodexHome|removeCodexHome|setPrimaryCodexHome|reorderCodexHomes/u);
  assert.match(
    settingsSource,
    /if \(roots\.length === 1\) \{\s*void invoke\("useDefaultCodexHome"\);/u,
  );
  assert.match(
    settingsSource,
    /void invoke\("setPrimaryCodexHome", \{ rootId: defaultRoot\.rootId \}\);/u,
  );

  const configureRootAction = extractFunction(settingsSource, "configureRootAction");
  const renderCodexRoots = new Function(
    "queryRequired",
    "translateSettingsMessage",
    "createSettingsElement",
    "configureRootAction",
    `${renderer}\nreturn renderCodexRoots;`,
  )(
    (documentRef, selector) => documentRef.elements.get(selector),
    (_localizer, key, values = {}) => `${key}${values.position === undefined ? "" : `:${values.position}`}`,
    (documentRef, tagName, className = "") => documentRef.createElement(tagName, className),
    new Function(`${configureRootAction}\nreturn configureRootAction;`)(),
  );
  const element = (tagName = "div", className = "") => ({
    tagName,
    className,
    childNodes: [],
    dataset: {},
    attributes: new Map(),
    textContent: "",
    hidden: false,
    disabled: false,
    append(...children) { this.childNodes.push(...children); },
    replaceChildren(...children) { this.childNodes = children; },
    setAttribute(name, value) { this.attributes.set(name, value); },
    addEventListener() {},
  });
  const documentRef = {
    elements: new Map(),
    createElement(tagName, className) { return element(tagName, className); },
  };
  const list = element();
  const status = element();
  const add = element("button");
  const useDefault = element("button");
  documentRef.elements.set("#settings-codex-roots", list);
  documentRef.elements.set("#settings-codex-roots-status", status);
  documentRef.elements.set("#settings-add-codex-root", add);
  documentRef.elements.set("#settings-use-default-codex-folder", useDefault);
  renderCodexRoots(documentRef, {
    codexHomesForSettings: {
      primaryRootId: "11111111-1111-4111-8111-111111111111",
      activityRoots: [
        {
          rootId: "11111111-1111-4111-8111-111111111111",
          kind: "custom",
          path: "/synthetic/primary",
        },
        {
          rootId: "22222222-2222-4222-8222-222222222222",
          kind: "custom",
          path: "/synthetic/retained",
        },
      ],
    },
    codexHomes: { activityRoots: [], primaryRootId: "" },
  }, true, null, () => assert.fail("retained roots must not dispatch an action"));
  const descendants = (node) => [node, ...node.childNodes.flatMap(descendants)];
  assert.equal(add.hidden, true);
  assert.equal(add.disabled, true);
  assert.equal(useDefault.hidden, false);
  assert.equal(useDefault.disabled, true);
  assert.equal(list.childNodes.length, 2);
  const [primary, retained] = list.childNodes;
  assert.equal(primary.dataset.primary, "true");
  assert.equal(retained.dataset.primary, "false");
  assert.equal(primary.dataset.analysisScope, "primary");
  assert.equal(retained.dataset.analysisScope, "retained");
  assert.ok(descendants(primary).some((node) => (
    node.textContent === "electron.settings.codexRoots.primaryHelp"
  )));
  assert.ok(descendants(primary).some((node) => node.tagName === "button"));
  assert.ok(descendants(retained).some((node) => (
    node.textContent === "electron.settings.codexRoots.retained"
  )));
  assert.equal(descendants(retained).some((node) => node.tagName === "button"), false);

  const defaultList = element();
  const defaultStatus = element();
  const defaultAdd = element("button");
  const defaultUse = element("button");
  documentRef.elements.set("#settings-codex-roots", defaultList);
  documentRef.elements.set("#settings-codex-roots-status", defaultStatus);
  documentRef.elements.set("#settings-add-codex-root", defaultAdd);
  documentRef.elements.set("#settings-use-default-codex-folder", defaultUse);
  renderCodexRoots(documentRef, {
    codexHomesForSettings: {
      primaryRootId: "00000000-0000-4000-8000-000000000001",
      activityRoots: [{
        rootId: "00000000-0000-4000-8000-000000000001",
        kind: "default",
        path: null,
      }],
    },
    codexHomes: { activityRoots: [], primaryRootId: "" },
  }, true, null, () => assert.fail("rendering must not dispatch an action"));
  const defaultButton = descendants(defaultList).find((node) => node.tagName === "button");
  assert.equal(defaultButton?.dataset.rootAction, "chooseCodexHome");
  assert.equal(defaultUse.disabled, true, "the current default root needs no reset");

  const customList = element();
  const customStatus = element();
  const customAdd = element("button");
  const customUse = element("button");
  documentRef.elements.set("#settings-codex-roots", customList);
  documentRef.elements.set("#settings-codex-roots-status", customStatus);
  documentRef.elements.set("#settings-add-codex-root", customAdd);
  documentRef.elements.set("#settings-use-default-codex-folder", customUse);
  renderCodexRoots(documentRef, {
    codexHomesForSettings: {
      primaryRootId: "11111111-1111-4111-8111-111111111111",
      activityRoots: [{
        rootId: "11111111-1111-4111-8111-111111111111",
        kind: "custom",
        path: "/synthetic/only-root",
      }],
    },
    codexHomes: { activityRoots: [], primaryRootId: "" },
  }, true, null, () => assert.fail("rendering must not dispatch an action"));
  assert.equal(customUse.disabled, false, "a single selected custom folder can return to default");
});

test("the singleton default chooser refreshes the rendered folder card after selection", async () => {
  const listeners = new Map();
  const element = (tagName = "div", className = "") => ({
    tagName,
    className,
    childNodes: [],
    dataset: {},
    attributes: new Map(),
    textContent: "",
    value: "",
    checked: false,
    disabled: false,
    hidden: false,
    classList: { toggle() {} },
    append(...children) { this.childNodes.push(...children); },
    replaceChildren(...children) { this.childNodes = children; },
    setAttribute(name, value) { this.attributes.set(name, value); },
    getAttribute(name) { return this.attributes.get(name) ?? null; },
    removeAttribute(name) { this.attributes.delete(name); },
    addEventListener(type, handler) { this.listeners ??= new Map(); this.listeners.set(type, handler); },
    removeEventListener(type, handler) { if (this.listeners?.get(type) === handler) this.listeners.delete(type); },
    click() { this.listeners?.get("click")?.({ preventDefault() {} }); },
  });
  const selectors = [
    "#settings-bridge-status", "#settings-language", "#settings-appearance",
    "#settings-codex-folder-status", "#settings-codex-roots",
    "#settings-codex-roots-status", "#settings-add-codex-root",
    "#settings-use-default-codex-folder", "#settings-refresh-interval",
    "#settings-start-at-login", "#settings-start-at-login-summary",
    "#settings-open-login-items", "#settings-refresh-login-status",
    "#settings-notifications-enabled", "#settings-notifications-detail",
    "#settings-notification-status", "#settings-open-notification-settings",
    "#settings-automatic-updates", "#settings-check-for-updates",
    "#settings-download-update", "#settings-install-update",
    "#settings-open-dashboard-browser", "#settings-show-diagnostics",
    "#settings-reveal-local-data", "#settings-version", "#settings-build",
    "#settings-updates-status", "#settings-operation-status",
  ];
  const elements = new Map(selectors.map((selector) => [selector, element()]));
  const documentRef = {
    documentElement: { dataset: {}, classList: { toggle() {} } },
    createElement: element,
    querySelector(selector) { return elements.get(selector) ?? null; },
    querySelectorAll() { return []; },
  };
  const defaultRootId = "00000000-0000-4000-8000-000000000001";
  const customRootId = "11111111-1111-4111-8111-111111111111";
  let roots = {
    activityRoots: [{ rootId: defaultRootId, kind: "default", path: null, enabled: true }],
    primaryRootId: defaultRootId,
  };
  const bridge = {
    version: "v1",
    getSettings: async () => ({
      settings: {
        language: "en", appearance: "system", refreshIntervalSeconds: 300,
        codexHomes: roots,
        codexFolder: { kind: roots.activityRoots[0].kind },
        startAtLogin: { status: "disabled", canSet: false },
        notifications: { enabled: false, threshold: "off", canSet: false },
      },
      about: { version: "0.1.18", build: "test", update: {}, automaticUpdates: {} },
    }),
    getCodexHomesForSettings: async () => roots,
    chooseCodexHome: async () => {
      roots = {
        activityRoots: [{
          rootId: customRootId,
          kind: "custom",
          path: "/synthetic/chosen-codex",
          enabled: true,
        }],
        primaryRootId: customRootId,
      };
      return { settings: { codexHomes: roots, codexFolder: { kind: "custom" } } };
    },
  };
  const mounted = await mountSettingsPage({
    documentRef,
    windowRef: { tibotattleDesktop: bridge, location: { hash: "#general" } },
    bridge,
  });
  const list = elements.get("#settings-codex-roots");
  const beforeButton = list.childNodes[0].childNodes
    .flatMap((node) => node.childNodes)
    .find((node) => node.tagName === "button");
  assert.equal(beforeButton?.dataset.rootAction, "chooseCodexHome");
  beforeButton.click();
  await new Promise((resolve) => setImmediate(resolve));
  const card = list.childNodes[0];
  assert.equal(card.dataset.primary, "true");
  assert.equal(card.dataset.analysisScope, "primary");
  assert.equal(card.getAttribute("aria-labelledby"), `settings-codex-root-${customRootId}`);
  const text = [card, ...card.childNodes, ...card.childNodes.flatMap((node) => node.childNodes)]
    .map((node) => node.textContent)
    .join(" ");
  assert.match(text, /\/synthetic\/chosen-codex/u);
  mounted.teardown();
});

test("Settings coalesces trusted updater status refreshes and renders a later download", async () => {
  const element = (tagName = "div", className = "") => ({
    tagName,
    className,
    childNodes: [],
    dataset: {},
    attributes: new Map(),
    textContent: "",
    value: "",
    checked: false,
    disabled: false,
    hidden: false,
    classList: { toggle() {} },
    append(...children) { this.childNodes.push(...children); },
    replaceChildren(...children) { this.childNodes = children; },
    setAttribute(name, value) { this.attributes.set(name, value); },
    getAttribute(name) { return this.attributes.get(name) ?? null; },
    removeAttribute(name) { this.attributes.delete(name); },
    addEventListener(type, handler) { this.listeners ??= new Map(); this.listeners.set(type, handler); },
    removeEventListener(type, handler) { if (this.listeners?.get(type) === handler) this.listeners.delete(type); },
  });
  const selectors = [
    "#settings-bridge-status", "#settings-language", "#settings-appearance",
    "#settings-codex-folder-status", "#settings-codex-roots",
    "#settings-codex-roots-status", "#settings-add-codex-root",
    "#settings-use-default-codex-folder", "#settings-refresh-interval",
    "#settings-start-at-login", "#settings-start-at-login-summary",
    "#settings-open-login-items", "#settings-refresh-login-status",
    "#settings-notifications-enabled", "#settings-notifications-detail",
    "#settings-notification-status", "#settings-open-notification-settings",
    "#settings-automatic-updates", "#settings-check-for-updates",
    "#settings-download-update", "#settings-install-update",
    "#settings-open-dashboard-browser", "#settings-show-diagnostics",
    "#settings-reveal-local-data", "#settings-version", "#settings-build",
    "#settings-updates-status", "#settings-operation-status",
  ];
  const elements = new Map(selectors.map((selector) => [selector, element()]));
  const documentRef = {
    documentElement: { dataset: {}, classList: { toggle() {} } },
    createElement: element,
    querySelector(selector) { return elements.get(selector) ?? null; },
    querySelectorAll() { return []; },
  };
  const rootId = "00000000-0000-4000-8000-000000000001";
  let downloaded = false;
  let failRead = false;
  let loginStatus = "disabled";
  let canOpenLoginSettings = true;
  const windowListeners = new Map();
  let refreshCommand = null;
  let reads = 0;
  let failNextRead = false;
  let activeReads = 0;
  let maximumActiveReads = 0;
  let resolveStaleRefresh = null;
  const snapshot = () => ({
    settings: {
      language: "en", appearance: "system", refreshIntervalSeconds: 300,
      codexHomes: { activityRoots: [{ rootId, kind: "default", path: null, enabled: true }], primaryRootId: rootId },
      codexFolder: { kind: "default" },
      startAtLogin: {
        status: loginStatus,
        canSet: true,
        canOpenSettings: canOpenLoginSettings,
      },
      notifications: { enabled: false, threshold: "off", canSet: false },
    },
    about: {
      version: "0.1.18", build: "test",
      update: downloaded
        ? { status: "downloaded", canCheck: false, canDownload: false, canInstall: true, error: "none" }
        : { status: "available", canCheck: false, canDownload: true, canInstall: false, error: "none" },
      automaticUpdates: { enabled: true, available: true, canSet: true },
    },
  });
  const bridge = {
    version: "v1",
    onCommand(listener) {
      refreshCommand = listener;
      return () => { refreshCommand = null; };
    },
    getSettings: async () => {
      reads += 1;
      if (failRead) throw new Error("synthetic settings read failure");
      if (failNextRead) {
        failNextRead = false;
        throw new Error("synthetic bridge read failure");
      }
      activeReads += 1;
      maximumActiveReads = Math.max(maximumActiveReads, activeReads);
      const response = snapshot();
      if (reads === 2) {
        return await new Promise((resolve) => {
          resolveStaleRefresh = () => { activeReads -= 1; resolve(response); };
        });
      }
      activeReads -= 1;
      return response;
    },
  };
  const mounted = await mountSettingsPage({
    documentRef,
    windowRef: {
      tibotattleDesktop: bridge,
      location: { hash: "#about" },
      addEventListener(type, handler) { windowListeners.set(type, handler); },
      removeEventListener(type) { windowListeners.delete(type); },
    },
    bridge,
  });
  assert.equal(elements.get("#settings-bridge-status").hidden, true);
  assert.equal(elements.get("#settings-bridge-status").textContent, "");
  const install = elements.get("#settings-install-update");
  assert.equal(install.hidden, true);
  assert.equal(install.disabled, true);
  refreshCommand({ command: "refresh" });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(reads, 2);
  assert.equal(activeReads, 1);
  downloaded = true;
  refreshCommand({ command: "refresh" });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(reads, 2, "a later status is retained instead of starting a concurrent read");
  assert.equal(maximumActiveReads, 1);
  resolveStaleRefresh();
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(reads, 3, "the trailing refresh re-reads current main-process status");
  assert.equal(install.hidden, false);
  assert.equal(install.disabled, false);
  failRead = true;
  refreshCommand({ command: "refresh" });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(elements.get("#settings-bridge-status").hidden, false);
  assert.match(elements.get("#settings-bridge-status").textContent, /could not be read/u);
  failRead = false;
  refreshCommand({ command: "refresh" });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(elements.get("#settings-bridge-status").hidden, true);
  const loginSwitch = elements.get("#settings-start-at-login");
  const openLoginSettings = elements.get("#settings-open-login-items");
  const retryLoginStatus = elements.get("#settings-refresh-login-status");
  assert.equal(loginSwitch.checked, false);
  assert.equal(retryLoginStatus.hidden, true);
  loginStatus = "enabled";
  windowListeners.get("focus")();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(loginSwitch.checked, true, "returning from OS settings re-reads login status");
  loginStatus = "error";
  windowListeners.get("focus")();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(retryLoginStatus.hidden, false, "retry is only offered for a failed status read");
  loginStatus = "disabled";
  canOpenLoginSettings = false;
  windowListeners.get("focus")();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(retryLoginStatus.hidden, true);
  assert.equal(openLoginSettings.hidden, true, "Linux has no single system startup page");
  failNextRead = true;
  windowListeners.get("focus")();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(retryLoginStatus.hidden, false, "failed bridge reads offer a retry");
  windowListeners.get("focus")();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(retryLoginStatus.hidden, true, "a successful read clears the retry");
  mounted.teardown();
});

test("Settings restores its saved language when the language bridge rejects", async () => {
  const element = (tagName = "div", className = "") => ({
    tagName,
    className,
    childNodes: [],
    dataset: {},
    attributes: new Map(),
    textContent: "",
    value: "",
    checked: false,
    disabled: false,
    hidden: false,
    classList: { toggle() {} },
    append(...children) { this.childNodes.push(...children); },
    replaceChildren(...children) { this.childNodes = children; },
    setAttribute(name, value) { this.attributes.set(name, value); },
    getAttribute(name) { return this.attributes.get(name) ?? null; },
    removeAttribute(name) { this.attributes.delete(name); },
    addEventListener(type, handler) { this.listeners ??= new Map(); this.listeners.set(type, handler); },
    removeEventListener(type, handler) { if (this.listeners?.get(type) === handler) this.listeners.delete(type); },
    dispatchChange() { this.listeners?.get("change")?.({ target: this }); },
  });
  const selectors = [
    "#settings-bridge-status", "#settings-language", "#settings-appearance",
    "#settings-codex-folder-status", "#settings-codex-roots",
    "#settings-codex-roots-status", "#settings-add-codex-root",
    "#settings-use-default-codex-folder", "#settings-refresh-interval",
    "#settings-start-at-login", "#settings-start-at-login-summary",
    "#settings-open-login-items", "#settings-refresh-login-status",
    "#settings-notifications-enabled", "#settings-notifications-detail",
    "#settings-notification-status", "#settings-open-notification-settings",
    "#settings-automatic-updates", "#settings-check-for-updates",
    "#settings-download-update", "#settings-install-update",
    "#settings-open-dashboard-browser", "#settings-show-diagnostics",
    "#settings-reveal-local-data", "#settings-version", "#settings-build",
    "#settings-updates-status", "#settings-operation-status",
  ];
  const elements = new Map(selectors.map((selector) => [selector, element()]));
  const documentRef = {
    documentElement: { dataset: {}, classList: { toggle() {} } },
    createElement: element,
    querySelector(selector) { return elements.get(selector) ?? null; },
    querySelectorAll() { return []; },
  };
  const languagePreferences = [];
  const localizer = {
    t(key) { return key; },
    setLanguagePreference(value, options) { languagePreferences.push({ value, options }); },
  };
  const bridge = {
    version: "v1",
    getSettings: async () => ({
      settings: {
        language: "en", appearance: "system", refreshIntervalSeconds: 300,
        codexHomes: {
          activityRoots: [{
            rootId: "00000000-0000-4000-8000-000000000001",
            kind: "default",
            path: null,
            enabled: true,
          }],
          primaryRootId: "00000000-0000-4000-8000-000000000001",
        },
        codexFolder: { kind: "default" },
        startAtLogin: { status: "disabled", canSet: false },
        notifications: { enabled: false, threshold: "off", canSet: false },
      },
      about: { version: "0.1.18", build: "test", update: {}, automaticUpdates: {} },
    }),
    setLanguage: async () => { throw new Error("synthetic persistence failure"); },
  };
  const mounted = await mountSettingsPage({
    documentRef,
    windowRef: { tibotattleDesktop: bridge, location: { hash: "#general" } },
    bridge,
    localizer,
  });
  const language = elements.get("#settings-language");
  assert.equal(language.value, "en");
  language.value = "es";
  language.dispatchChange();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(language.value, "en", "restore the persisted select value after a rejected save");
  assert.deepEqual(
    languagePreferences.map(({ value }) => value),
    ["en-US", "es", "en-US"],
    "restore the persisted document locale after a rejected save",
  );
  mounted.teardown();
});

test("Settings asks Electron for notification permission before opening system settings", async () => {
  const element = () => ({
    childNodes: [],
    dataset: {},
    attributes: new Map(),
    textContent: "",
    value: "",
    checked: false,
    disabled: false,
    hidden: false,
    classList: { toggle() {} },
    append(...children) { this.childNodes.push(...children); },
    replaceChildren(...children) { this.childNodes = children; },
    setAttribute(name, value) { this.attributes.set(name, value); },
    getAttribute(name) { return this.attributes.get(name) ?? null; },
    addEventListener(type, handler) { this.listeners ??= new Map(); this.listeners.set(type, handler); },
    removeEventListener(type, handler) { if (this.listeners?.get(type) === handler) this.listeners.delete(type); },
    click() { this.listeners?.get("click")?.({ preventDefault() {} }); },
  });
  const selectors = [
    "#settings-bridge-status", "#settings-language", "#settings-appearance",
    "#settings-codex-folder-status", "#settings-codex-roots",
    "#settings-codex-roots-status", "#settings-add-codex-root",
    "#settings-use-default-codex-folder", "#settings-refresh-interval",
    "#settings-start-at-login", "#settings-start-at-login-summary",
    "#settings-open-login-items", "#settings-refresh-login-status",
    "#settings-notifications-enabled", "#settings-notifications-detail",
    "#settings-notification-status", "#settings-open-notification-settings",
    "#settings-test-notification", "#settings-notification-test-status",
    "#settings-automatic-updates", "#settings-check-for-updates",
    "#settings-download-update", "#settings-install-update",
    "#settings-open-dashboard-browser", "#settings-show-diagnostics",
    "#settings-reveal-local-data", "#settings-version", "#settings-build",
    "#settings-updates-status", "#settings-operation-status",
  ];
  const elements = new Map(selectors.map((selector) => [selector, element()]));
  const documentRef = {
    documentElement: { dataset: {}, classList: { toggle() {} } },
    createElement: element,
    querySelector(selector) { return elements.get(selector) ?? null; },
    querySelectorAll() { return []; },
  };
  const opened = [];
  let testCalls = 0;
  let testFails = false;
  const bridge = {
    version: "v1",
    getSettings: async () => ({
      settings: {
        language: "en", appearance: "system", refreshIntervalSeconds: 300,
        codexHomes: { activityRoots: [], primaryRootId: "" },
        codexFolder: { kind: "default" },
        startAtLogin: { status: "disabled", canSet: false },
        notifications: {
          enabled: false,
          threshold: "off",
          canSet: true,
          state: "ready",
          delivery: "ready",
          permission: "unknown",
        },
      },
      about: { version: "0.1.18", build: "test", update: {}, automaticUpdates: {} },
    }),
    openSystemSettings: async (target) => opened.push(target),
    sendTestNotification: async () => {
      testCalls++;
      if (testFails) throw new Error("unavailable");
      return { status: "requested" };
    },
  };
  let permission = "default";
  let requests = 0;
  const windowRef = {
    tibotattleDesktop: bridge,
    location: { hash: "#notifications" },
    Notification: {
      get permission() { return permission; },
      async requestPermission() {
        requests += 1;
        permission = "denied";
        return permission;
      },
    },
  };
  const mounted = await mountSettingsPage({ documentRef, windowRef, bridge });
  const testButton = elements.get("#settings-test-notification");
  assert.equal(testButton.disabled, false);
  testButton.click();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(testCalls, 1);
  assert.equal(elements.get("#settings-notifications-enabled").checked, false);
  assert.match(elements.get("#settings-notification-test-status").textContent, /Test requested/u);
  testFails = true;
  testButton.click();
  await new Promise((resolve) => setImmediate(resolve));
  assert.match(elements.get("#settings-notification-test-status").textContent, /could not be sent/u);
  const permissionButton = elements.get("#settings-open-notification-settings");
  assert.equal(permissionButton.textContent, "Allow Notifications");
  permissionButton.click();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(requests, 1);
  assert.deepEqual(opened, []);
  assert.equal(permissionButton.textContent, "Open Notification Settings");
  permissionButton.click();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(opened, ["notifications"]);
  mounted.teardown();
});

test("Settings only shows its page focus ring for keyboard-visible focus", async () => {
  const css = await readFile(new URL("../public/electron-settings.css", import.meta.url), "utf8");
  assert.match(css, /#settings-content:focus-visible\s*\{[\s\S]*?outline: 3px solid var\(--blue\)/u);
  assert.doesNotMatch(css, /#settings-content:focus\s*\{/u);
});

test("a successful visible notice receipt keeps its current banner actionable", async () => {
  const source = await readFile(APP_SOURCE_URL, "utf8");
  const functions = [
    "validSharingTimestamp",
    "normalizeElectronSharingPreference",
    "electronSharingBridge",
    "electronSharingTransportMessageKey",
    "clearElectronSharingNoticeAckSchedule",
    "electronSharingSurfaceIsVisible",
    "scheduleElectronSharingNoticeAck",
    "renderElectronSharingNotice",
  ].map((name) => extractFunction(source, name));
  const factory = new Function("bridge", "initialPreference", "initialVisibility", "initialRect", `
    const ELECTRON_SHARING_API_VERSION = "v1";
    const ELECTRON_SHARING_BASES = new Set([
      "default_on", "default_off", "migration_default_on", "user_choice", "legacy_preserved",
    ]);
    const ELECTRON_SHARING_STATES = new Set([
      "pending_notices", "enabled", "disabled", "legacy_preserved",
    ]);
    const ELECTRON_SHARING_TRANSPORT_STATUSES = new Set(["unavailable", "off"]);
    const frames = [];
    const documentListeners = new Map();
    const windowListeners = new Map();
    const elements = new Map();
    const rectangle = initialRect ?? {
      left: 0,
      top: 0,
      right: 100,
      bottom: 40,
      width: 100,
      height: 40,
    };
    const makeElement = () => ({
      hidden: true,
      disabled: false,
      isConnected: true,
      dataset: {},
      textContent: "",
      getBoundingClientRect() { return { ...rectangle }; },
      removeAttribute() {},
      classList: { toggle() {} },
    });
    const selectors = [
      "#electron-sharing-notice",
      "#electron-sharing-notice-copy",
      "#electron-sharing-notice-earliest",
      "#electron-sharing-notice-transport",
      "#electron-sharing-share-now",
      "#electron-sharing-keep-off",
      "#electron-sharing-notice-status",
    ];
    for (const selector of selectors) elements.set(selector, makeElement());
    const $ = (selector) => elements.get(selector) ?? null;
    const document = {
      visibilityState: initialVisibility,
      documentElement: { dataset: { localDashboardReady: "true" } },
      addEventListener(type, listener) {
        const values = documentListeners.get(type) ?? [];
        values.push(listener);
        documentListeners.set(type, values);
      },
      removeEventListener(type, listener) {
        documentListeners.set(type, (documentListeners.get(type) ?? []).filter((value) => value !== listener));
      },
    };
    const window = {
      tibotattleDesktop: bridge,
      innerWidth: 100,
      innerHeight: 100,
      requestAnimationFrame(callback) { frames.push(callback); },
      addEventListener(type, listener) {
        const values = windowListeners.get(type) ?? [];
        values.push(listener);
        windowListeners.set(type, values);
      },
      removeEventListener(type, listener) {
        windowListeners.set(type, (windowListeners.get(type) ?? []).filter((value) => value !== listener));
      },
    };
    const globalThis = { window, setTimeout(callback) { frames.push(callback); } };
    let electronSharingPreference = initialPreference;
    let electronSharingBusy = false;
    const electronSharingNoticeAcked = new Set();
    let electronSharingNoticeReceiptIndex = null;
    let electronSharingNoticeAckScheduled = null;
    let electronSharingNoticeAckCleanup = null;
    let electronSharingNoticeAckError = false;
    const dashboard = { marker: "synthetic" };
    const formatLocal = (value) => value.slice(0, 10);
    const setLocalizedText = (element, key, values = {}) => {
      if (element) element.textContent = key + JSON.stringify(values);
    };
    ${functions.join("\n")}
    return {
      renderElectronSharingNotice,
      notice: $("#electron-sharing-notice"),
      async drainFrames() {
        while (frames.length > 0) {
          const frame = frames.shift();
          await frame();
          await Promise.resolve();
        }
      },
      preference: () => electronSharingPreference,
      receiptIndex: () => electronSharingNoticeReceiptIndex,
      show() {
        document.visibilityState = "visible";
        for (const listener of documentListeners.get("visibilitychange") ?? []) listener();
      },
      setRect(nextRect) {
        Object.assign(rectangle, nextRect);
      },
      emit(type) {
        for (const listener of documentListeners.get(type) ?? []) listener();
        for (const listener of windowListeners.get(type) ?? []) listener();
      },
    };
  `);
  const initial = validProjection();
  const calls = [];
  const bridge = {
    version: "v1",
    getSharingPreference: async () => initial,
    setSharingEnabled: async () => initial,
    sharingNoticePresented: async (index) => {
      calls.push(index);
      return validProjection({
        noticeCount: 1,
        nextNoticeIndex: 2,
        noticeDue: false,
        nextNoticeAt: "2026-09-07T00:00:00.000Z",
      });
    },
  };
  const harness = factory(bridge, initial, "hidden");
  harness.renderElectronSharingNotice();
  await harness.drainFrames();
  assert.deepEqual(calls, [], "hidden renderer execution does not count a notice");
  assert.equal(harness.receiptIndex(), null);
  harness.show();
  await harness.drainFrames();
  assert.deepEqual(calls, [1]);
  assert.equal(harness.receiptIndex(), 1);
  assert.equal(harness.preference().noticeCount, 1);
  assert.equal(harness.notice.hidden, false);
  assert.equal(harness.notice.dataset.noticeIndex, "1");
});

test("offscreen or zero-area notices wait for a visible scroll or resize", async () => {
  const source = await readFile(APP_SOURCE_URL, "utf8");
  const functions = [
    "validSharingTimestamp",
    "normalizeElectronSharingPreference",
    "electronSharingBridge",
    "electronSharingTransportMessageKey",
    "clearElectronSharingNoticeAckSchedule",
    "electronSharingSurfaceIsVisible",
    "scheduleElectronSharingNoticeAck",
    "renderElectronSharingNotice",
  ].map((name) => extractFunction(source, name));
  const factory = new Function("bridge", "initialPreference", "initialVisibility", "initialRect", `
    const ELECTRON_SHARING_API_VERSION = "v1";
    const ELECTRON_SHARING_BASES = new Set([
      "default_on", "default_off", "migration_default_on", "user_choice", "legacy_preserved",
    ]);
    const ELECTRON_SHARING_STATES = new Set([
      "pending_notices", "enabled", "disabled", "legacy_preserved",
    ]);
    const ELECTRON_SHARING_TRANSPORT_STATUSES = new Set(["unavailable", "off"]);
    const frames = [];
    const documentListeners = new Map();
    const windowListeners = new Map();
    const elements = new Map();
    const rectangle = initialRect ?? {
      left: 0,
      top: 0,
      right: 100,
      bottom: 40,
      width: 100,
      height: 40,
    };
    const makeElement = () => ({
      hidden: true,
      disabled: false,
      isConnected: true,
      dataset: {},
      textContent: "",
      getBoundingClientRect() { return { ...rectangle }; },
      removeAttribute() {},
      classList: { toggle() {} },
    });
    const selectors = [
      "#electron-sharing-notice",
      "#electron-sharing-notice-copy",
      "#electron-sharing-notice-earliest",
      "#electron-sharing-notice-transport",
      "#electron-sharing-share-now",
      "#electron-sharing-keep-off",
      "#electron-sharing-notice-status",
    ];
    for (const selector of selectors) elements.set(selector, makeElement());
    const $ = (selector) => elements.get(selector) ?? null;
    const document = {
      visibilityState: initialVisibility,
      documentElement: { dataset: { localDashboardReady: "true" } },
      addEventListener(type, listener) {
        const values = documentListeners.get(type) ?? [];
        values.push(listener);
        documentListeners.set(type, values);
      },
      removeEventListener(type, listener) {
        documentListeners.set(type, (documentListeners.get(type) ?? []).filter((value) => value !== listener));
      },
    };
    const window = {
      tibotattleDesktop: bridge,
      innerWidth: 100,
      innerHeight: 100,
      requestAnimationFrame(callback) { frames.push(callback); },
      addEventListener(type, listener) {
        const values = windowListeners.get(type) ?? [];
        values.push(listener);
        windowListeners.set(type, values);
      },
      removeEventListener(type, listener) {
        windowListeners.set(type, (windowListeners.get(type) ?? []).filter((value) => value !== listener));
      },
    };
    const globalThis = { window, setTimeout(callback) { frames.push(callback); } };
    let electronSharingPreference = initialPreference;
    let electronSharingBusy = false;
    const electronSharingNoticeAcked = new Set();
    let electronSharingNoticeReceiptIndex = null;
    let electronSharingNoticeAckScheduled = null;
    let electronSharingNoticeAckCleanup = null;
    let electronSharingNoticeAckError = false;
    const dashboard = { marker: "synthetic" };
    const formatLocal = (value) => value.slice(0, 10);
    const setLocalizedText = (element, key, values = {}) => {
      if (element) element.textContent = key + JSON.stringify(values);
    };
    ${functions.join("\n")}
    return {
      renderElectronSharingNotice,
      notice: $("#electron-sharing-notice"),
      async drainFrames() {
        while (frames.length > 0) {
          const frame = frames.shift();
          await frame();
          await Promise.resolve();
        }
      },
      setRect(nextRect) {
        Object.assign(rectangle, nextRect);
      },
      emit(type) {
        for (const listener of documentListeners.get(type) ?? []) listener();
        for (const listener of windowListeners.get(type) ?? []) listener();
      },
    };
  `);
  const initial = validProjection();
  const calls = [];
  const bridge = {
    version: "v1",
    getSharingPreference: async () => initial,
    setSharingEnabled: async () => initial,
    sharingNoticePresented: async (index) => {
      calls.push(index);
      return validProjection({
        noticeCount: 1,
        nextNoticeIndex: 2,
        noticeDue: false,
        nextNoticeAt: "2026-09-07T00:00:00.000Z",
      });
    },
  };
  const harness = factory(bridge, initial, "visible", {
    left: 0,
    top: 120,
    right: 100,
    bottom: 160,
    width: 100,
    height: 40,
  });
  harness.renderElectronSharingNotice();
  await harness.drainFrames();
  assert.deepEqual(calls, [], "an offscreen banner does not count as displayed");
  harness.setRect({ left: 0, top: 0, right: 0, bottom: 40, width: 0, height: 40 });
  harness.emit("resize");
  await harness.drainFrames();
  assert.deepEqual(calls, [], "a zero-area banner does not count as displayed");
  harness.setRect({ left: 0, top: 0, right: 100, bottom: 40, width: 100, height: 40 });
  harness.emit("scroll");
  await harness.drainFrames();
  assert.deepEqual(calls, [1], "scrolling the banner into view permits one receipt");
  harness.emit("scroll");
  await harness.drainFrames();
  assert.deepEqual(calls, [1], "a retained banner cannot be receipted twice");
});
