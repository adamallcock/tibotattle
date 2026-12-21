export const LOCAL_COMPANION_STATIC_FILES = Object.freeze({
  "/allowance-trends.js": Object.freeze({ file: "allowance-trends.js", type: "text/javascript; charset=utf-8" }),
  "/cache-reuse-matrix.js": Object.freeze({ file: "cache-reuse-matrix.js", type: "text/javascript; charset=utf-8" }),
  "/cache-reuse-matrix.css": Object.freeze({ file: "cache-reuse-matrix.css", type: "text/css; charset=utf-8" }),
  "/cache-reuse-metrics.js": Object.freeze({ file: "cache-reuse-metrics.js", type: "text/javascript; charset=utf-8" }),
  "/trends-horizon.js": Object.freeze({ file: "trends-horizon.js", type: "text/javascript; charset=utf-8" }),
  "/allowance-tanks.js": Object.freeze({ file: "allowance-tanks.js", type: "text/javascript; charset=utf-8" }),
  "/allowance-tank-renderer.js": Object.freeze({ file: "allowance-tank-renderer.js", type: "text/javascript; charset=utf-8" }),
  "/codex-color.svg": Object.freeze({ file: "codex-color.svg", type: "image/svg+xml" }),
  "/": Object.freeze({
    file: "index.html",
    type: "text/html; charset=utf-8",
  }),
  "/index.html": Object.freeze({
    file: "index.html",
    type: "text/html; charset=utf-8",
  }),
  "/reporting-period.js": Object.freeze({ file: "reporting-period.js", type: "text/javascript; charset=utf-8" }),
  "/dashboard-ui.js": Object.freeze({ file: "dashboard-ui.js", type: "text/javascript; charset=utf-8" }),
  "/work-usage-view.js": Object.freeze({ file: "work-usage-view.js", type: "text/javascript; charset=utf-8" }),
  "/dashboard-report-preload.js": Object.freeze({
    file: "dashboard-report-preload.js",
    type: "text/javascript; charset=utf-8",
  }),
  "/app.js": Object.freeze({
    file: "app.js",
    type: "text/javascript; charset=utf-8",
  }),
  "/community-data.js": Object.freeze({
    file: "community-data.js",
    type: "text/javascript; charset=utf-8",
  }),
  "/data-client.js": Object.freeze({
    file: "data-client.js",
    type: "text/javascript; charset=utf-8",
  }),
  "/desktop-appearance.js": Object.freeze({
    file: "desktop-appearance.js",
    type: "text/javascript; charset=utf-8",
  }),
  "/desktop-shell.js": Object.freeze({
    file: "desktop-shell.js",
    type: "text/javascript; charset=utf-8",
  }),
  "/electron-refresh-lifecycle.js": Object.freeze({
    file: "electron-refresh-lifecycle.js",
    type: "text/javascript; charset=utf-8",
  }),
  "/electron-tray-popup.html": Object.freeze({
    file: "electron-tray-popup.html",
    type: "text/html; charset=utf-8",
  }),
  "/electron-tray-popup.js": Object.freeze({
    file: "electron-tray-popup.js",
    type: "text/javascript; charset=utf-8",
  }),
  "/electron-tray-popup.css": Object.freeze({
    file: "electron-tray-popup.css",
    type: "text/css; charset=utf-8",
  }),
  "/electron-settings.html": Object.freeze({
    file: "electron-settings.html",
    type: "text/html; charset=utf-8",
  }),
  "/electron-settings.js": Object.freeze({
    file: "electron-settings.js",
    type: "text/javascript; charset=utf-8",
  }),
  "/electron-tray-settings.js": Object.freeze({
    file: "electron-tray-settings.js",
    type: "text/javascript; charset=utf-8",
  }),
  "/electron-tray-preferences.js": Object.freeze({
    file: "electron-tray-preferences.js",
    type: "text/javascript; charset=utf-8",
  }),
  "/electron-settings.css": Object.freeze({
    file: "electron-settings.css",
    type: "text/css; charset=utf-8",
  }),
  "/icon-panel-left.svg": Object.freeze({
    file: "icon-panel-left.svg",
    type: "image/svg+xml",
  }),
  "/icon-refresh-cw.svg": Object.freeze({
    file: "icon-refresh-cw.svg",
    type: "image/svg+xml",
  }),
  "/icon-settings.svg": Object.freeze({
    file: "icon-settings.svg",
    type: "image/svg+xml",
  }),
  "/i18n.generated.js": Object.freeze({
    file: "i18n.generated.js",
    type: "text/javascript; charset=utf-8",
  }),
  "/install-cta.js": Object.freeze({
    file: "install-cta.js",
    type: "text/javascript; charset=utf-8",
  }),
  "/lib.js": Object.freeze({
    file: "lib.js",
    type: "text/javascript; charset=utf-8",
  }),
  "/localization.js": Object.freeze({
    file: "localization.js",
    type: "text/javascript; charset=utf-8",
  }),
  "/local-model-catalog.js": Object.freeze({
    file: "local-model-catalog.js",
    type: "text/javascript; charset=utf-8",
  }),
  "/model-visuals.js": Object.freeze({
    file: "model-visuals.js",
    type: "text/javascript; charset=utf-8",
  }),
  "/model-catalog.generated.js": Object.freeze({
    file: "model-catalog.generated.js",
    type: "text/javascript; charset=utf-8",
  }),
  "/model-performance.js": Object.freeze({
    file: "model-performance.js",
    type: "text/javascript; charset=utf-8",
  }),
  "/performance-calendar.js": Object.freeze({
    file: "performance-calendar.js",
    type: "text/javascript; charset=utf-8",
  }),
  "/model-performance.css": Object.freeze({
    file: "model-performance.css",
    type: "text/css; charset=utf-8",
  }),
  "/navigation.js": Object.freeze({
    file: "navigation.js",
    type: "text/javascript; charset=utf-8",
  }),
  "/telemetry-shared.generated.js": Object.freeze({
    file: "telemetry-shared.generated.js",
    type: "text/javascript; charset=utf-8",
  }),
  "/telemetry-envelope.js": Object.freeze({
    file: "telemetry-envelope.js",
    type: "text/javascript; charset=utf-8",
  }),
  "/ui-format.js": Object.freeze({
    file: "ui-format.js",
    type: "text/javascript; charset=utf-8",
  }),
  "/styles.css": Object.freeze({
    file: "styles.css",
    type: "text/css; charset=utf-8",
  }),
  "/tibotattle-icon.png": Object.freeze({
    file: "tibotattle-icon.png",
    type: "image/png",
  }),
});

export function createLocalCompanionReportRoutes(reportFiles) {
  return Object.freeze(
    Object.fromEntries(
      Object.entries(reportFiles).map(([route, file]) => [
        route,
        Object.freeze({
          file,
          type: "text/html; charset=utf-8",
        }),
      ]),
    ),
  );
}
