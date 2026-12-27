import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { test } from "node:test";

const ROOT = new URL("../", import.meta.url);

async function text(path) {
  return readFile(new URL(path, ROOT), "utf8");
}

function exactStringLiterals(source) {
  return [...source.matchAll(/"([^"\\]*(?:\\.[^"\\]*)*)"/gu)]
    .map(([, value]) => value);
}

test("both documented scale commands select the local calculator cases and JSON reporter", async () => {
  const { scripts } = JSON.parse(await text("apps/worker/package.json"));
  const command = scripts["test:scale"];
  assert.match(command, /^vitest run test\/calculator-scale\.spec\.ts(?:\s|$)/u);
  assert.match(command, /--reporter=\.\/test\/helpers\/scale-reporter\.mjs(?:\s|$)/u);
  assert.match(await text("apps/worker/test/calculator-scale.spec.ts"), /calculatorScale/u);
  assert.match(await text("apps/worker/test/helpers/scale-reporter.mjs"), /synthetic_calculator_scale/u);
  assert.match(await text("apps/worker/README.md"), /`npm run test:scale`/u);
  assert.match(await text("docs/runbooks/production-operations.md"), /`npm --prefix apps\/worker run test:scale`/u);
});

test("Mac installation guidance separates both supported cask targets from the pinned build host", async () => {
  const readme = await text("README.md");
  const guide = await text("docs/user-guide.md");
  const webDocs = await text("apps/web/public/docs.html");
  for (const [name, content] of [["README", readme], ["user guide", guide], ["website docs", webDocs]]) {
    assert.match(content, /Apple silicon[\s\S]*Intel/u, `${name} includes both Mac targets`);
    assert.ok(content.includes("brew install --cask adamallcock/tap/tibotattle"), `${name} retains the qualified tap command`);
    assert.match(content, /macOS 14 or later/u, `${name} preserves the support floor`);
  }
  assert.match(readme, /## Build from source \(developers\)/u);
  assert.match(readme, /Electron packaging/u);
  assert.match(readme, /retained Sparkle feed/u);
  assert.doesNotMatch(readme, /## Quick start \(macOS, Apple Silicon\)/u);
  assert.match(await text("CONTRIBUTING.md"), /## Developer setup/u);
  assert.match(await text("SUPPORT.md"), /macOS 14 or later on Apple silicon and Intel/u);
});

test("maintained Markdown retires self-service promises without implying history loss", async () => {
  const paths = [
    "README.md",
    "SUPPORT.md",
    "apps/local/README.md",
    "apps/worker/README.md",
    "docs/user-guide.md",
    "docs/reference/local-data-and-privacy.md",
  ];
  for (const path of paths) {
    const markdown = await text(path);
    assert.match(markdown, /Disconnect this Mac/u, `${path} names device disconnect`);
    assert.doesNotMatch(
      markdown,
      /Hosted deletion is always available|request deletion through the product controls|Full deletion control from the app|disclosure retains complete hosted deletion/u,
      `${path} must not restore a self-service deletion promise`,
    );
  }
  const guide = await text("docs/user-guide.md");
  assert.match(guide, /It preserves previously contributed hosted\s+history, other devices, and local analysis/u);
  assert.match(guide, /source change, not a deployed-service or installed-release/u);
  assert.match(guide, /Turn off \*\*Share usage measurements\*\* in Community to stop future accountless/u);
  assert.match(guide, /Settings… → Data & privacy → Community sharing → Manage sharing/u);
  assert.match(guide, /The shared dashboard no longer presents Google\/Apple sign-in/u);
  assert.match(guide, /Older clients may offer \*\*Disconnect this Mac\*\*/u);
  assert.match(guide, /SECURE_STORAGE_MIGRATION_REQUIRED/u);
  assert.match(guide, /current Electron app has no self-service credential migration or approval\s+control/u);
  assert.doesNotMatch(guide, /Choose \*\*Review migration…\*\*|\*\*Approve migration\*\*/u);
});

test("owner erasure runbook preserves the exact request, retry, and audit contract", async () => {
  const runbook = await text("docs/runbooks/production-operations.md");
  const requestBodies = [...runbook.matchAll(/```json\s+([\s\S]*?)\s*```/gu)];
  assert.equal(requestBodies.length, 1, "the minimal owner procedure has one explicit request body");
  assert.deepEqual(JSON.parse(requestBodies[0][1]), {
    action: "run_maintenance",
    participantErasure: {
      participantId: "participant:00000000-0000-4000-8000-000000000000",
      confirmation: "erase_hosted_participant",
    },
  });
  for (const marker of [
    "POST /api/v1/admin/action",
    "Cloudflare Access",
    "pinned owner identity",
    "x-usage-monitor-admin: 1",
    'schemaVersion: "admin-action-v0.1"',
    'task: "participant_erasure"',
    "operationId",
    "deleted: true",
    "alreadyDeleted: false",
    "alreadyDeleted: true",
    "contributionsDeleted: null",
    "unknown historical count, not zero",
    "unexpired tombstone",
    "409 PARTICIPANT_DELETING",
    "older than five minutes",
    "SHA256('app-usagemonitor/admin-participant-erasure/v1\\0' + participantId)",
    "participantDeletion: false",
    "deletionSafeRestoreReplay: true",
  ]) {
    assert.ok(runbook.includes(marker), `owner procedure retains ${marker}`);
  }
  assert.match(runbook, /without\s+`participantErasure` performs ordinary maintenance only/u);
  assert.match(runbook, /stale attempt cannot complete after takeover/u);
  assert.match(runbook, /Social restore replay owns `state: 'deleting'` with `deletion_session_id: null`/u);
  assert.match(runbook, /Cron\s+must not resume non-null owner or legacy deletion fences/u);
  assert.match(runbook, /restore replay atomically claims only active\s+rows or interrupted restores with the exact same fence/u);
  assert.match(runbook, /Social owners retain\s+the NULL restore fence; accountless owners use the deterministic\s+`restore-replay:<participantDeletionDigest>` fence after revoking their\s+enrollment, before changing participant state/u);
  assert.match(runbook, /Accountless replay resumes only\s+that exact reserved fence and refuses other reserved or owner UUID fences/u);
  assert.match(runbook, /Final removal must match the exact claimed fence: the social NULL restore\s+fence, the accountless reserved restore fence, or the owner operation UUID/u);
  assert.match(runbook, /not a claim that production has changed/u);
});

test("public templates retain security routing without self-service deletion promises", async () => {
  const issueDirectory = ".github/ISSUE_TEMPLATE/";
  const issuePaths = (await readdir(new URL(issueDirectory, ROOT), { withFileTypes: true }))
    .filter((entry) => entry.isFile() && /\.(?:md|ya?ml)$/iu.test(entry.name))
    .map((entry) => `${issueDirectory}${entry.name}`);
  const templates = new Map(await Promise.all([
    ...issuePaths,
    ".github/PULL_REQUEST_TEMPLATE.md",
  ].map(async (path) => [path, await text(path)])));
  for (const [path, template] of templates) {
    assert.doesNotMatch(
      template,
      /upload\/deletion endpoints|Hosted deletion is always available|request deletion through the product controls|Full deletion control from the app/iu,
      `${path} must not restore self-service deletion guidance`,
    );
  }
  const hosted = templates.get(`${issueDirectory}hosted_service.yml`);
  assert.match(hosted, /For security\s+problems/u);
  assert.match(hosted, /private GitHub Security Advisory,\s+not a public issue \(see SECURITY\.md\)/u);
  for (const boundary of ["contribution uploads", "device disconnect", "private owner erasure", "deletion-safe restore"]) {
    assert.ok(hosted.includes(boundary), `hosted security guidance covers ${boundary}`);
  }
  assert.deepEqual(
    [...hosted.matchAll(/^    id: ([a-z-]+)$/gmu)].map(([, id]) => id),
    ["page", "when", "what-happened", "no-session-content"],
    "the hosted bug form must not gain privacy-intake fields",
  );
  assert.match(
    templates.get(`${issueDirectory}config.yml`),
    /url: https:\/\/github\.com\/adamallcock\/tibotattle\/security\/advisories\/new/u,
  );
});

test("a fresh Worker checkout serves local web assets after migration", async () => {
  const readme = await text("apps/worker/README.md");
  const { scripts } = JSON.parse(await text("apps/worker/package.json"));
  assert.match(scripts.dev, /\bwrangler dev --local\b/u);
  const setup = readme.match(/npm run migrate:local\s+npm run dev -- ([^\n]+)/u);
  assert.ok(setup, "apply local migrations before starting the development server");
  assert.match(setup[1], /--ip 127\.0\.0\.1\b/u);
  assert.match(setup[1], /--assets \.\.\/web\/public(?:\s|$)/u);
  await text("apps/web/public/index.html");
});

test("local operation docs preserve owner preflight and durable disconnect intent", async () => {
  const [runbook, workerReadme, localReadme, workerManifest] = await Promise.all([
    text("docs/runbooks/production-operations.md"),
    text("apps/worker/README.md"),
    text("apps/local/README.md"),
    text("apps/worker/package.json").then(JSON.parse),
  ]);
  for (const command of [
    "smoke:http", "smoke:account-scoped:http", "smoke:queue:http",
    "smoke:incident:http", "load:http",
  ]) {
    assert.equal(typeof workerManifest.scripts[command], "string");
    assert.ok(runbook.includes(`\`${command}\``), `local procedure covers ${command}`);
  }
  for (const marker of [
    "--owner-access-file",
    "LOCAL_OWNER_ACCESS_REQUIRED",
    "local-backend-owner-access-v0.1",
    "ADMIN_IDENTITY_LINK_KEY",
    "ownerAccessFileContainsSecret: true",
    "ownerErasureVerified",
  ]) {
    assert.ok(runbook.includes(marker), `local owner procedure retains ${marker}`);
  }
  assert.match(runbook, /admin overview authorization before\s+participant enrollment, ingestion, or incident-control writes/u);
  assert.match(runbook, /`--profile-only` remains offline\s+and requires no owner file/u);
  assert.match(runbook, /does not bypass\s+production Cloudflare Access/u);
  const localAcceptance = runbook.split("### Disposable local HTTP acceptance\n")[1]
    ?.split("\n## ")[0];
  assert.ok(localAcceptance, "the runbook has a distinct local acceptance boundary");
  assert.match(localAcceptance, /serves `apps\/web\/public` directly under `--local`/u);
  assert.doesNotMatch(localAcceptance, /production:stage-assets/u);
  assert.match(localAcceptance, /does not change production\/staging asset paths, guarded wrappers/u);
  for (const readme of [workerReadme, localReadme]) {
    assert.ok(readme.includes("--owner-access-file"));
    assert.doesNotMatch(readme, /npm run product:keys:local/u, "the lab provisions isolated keys itself");
  }
  for (const marker of ['paused: true', 'pausedReason: "device_disconnected"', 'nextAttemptAt: null']) {
    assert.ok(localReadme.includes(marker), `local docs disclose ${marker}`);
  }
  assert.match(localReadme, /before remote\s+revocation or local credential cleanup/u);
  assert.match(localReadme, /must not resume delivery/u);
  assert.match(localReadme, /preserves\s+the credential\/binding for retry/u);
  assert.match(localReadme, /real Codex home and production credential\s+backend/u);
});

test("shipping local data sources remain disclosed in maintained user surfaces", async () => {
  const [collector, threadStore, localServer, appServer, rootReadme,
    localReadme, publicDocs, publicPrivacy, electronCopy] = await Promise.all([
    text("src/passive-collector.js"),
    text("src/platform/local-codex-thread-store.js"),
    text("apps/local/server.js"),
    text("src/providers/codex/app-server.js"),
    text("README.md"),
    text("apps/local/README.md"),
    text("apps/web/public/docs.html"),
    text("apps/web/public/privacy.html"),
    text("apps/electron/desktop-copy-source.js"),
  ]);
  const sourceContracts = [
    [collector, "sessions"],
    [collector, "archived_sessions"],
    [threadStore, "state_5.sqlite"],
    [localServer, "config.toml"],
    [appServer, "account/read"],
    [appServer, "account/rateLimits/read"],
    [appServer, "account/usage/read"],
  ];
  for (const [source, marker] of sourceContracts) {
    assert.ok(source.includes(marker), `source still owns ${marker}`);
  }
  for (const [surface, name] of [
    [rootReadme, "root README"],
    [localReadme, "local companion README"],
    [publicDocs, "public docs"],
    [publicPrivacy, "public privacy page"],
  ]) {
    for (const [, marker] of sourceContracts) {
      assert.ok(surface.includes(marker), `${name} discloses ${marker}`);
    }
    assert.doesNotMatch(surface, /plan-usage-history\.json/u);
  }
  for (const marker of ["electron.firstRun.detail", "Never contributed:",
    "prompts, responses", "first-run setup", "local dashboard"]) {
    assert.ok(electronCopy.includes(marker), `Electron first-run disclosure retains ${marker}`);
  }
});

test("component READMEs delegate executable route inventories to the canonical reference", async () => {
  const [localServer, localReadme, workerRoutes, workerReadme, apiReference] =
    await Promise.all([
      text("apps/local/server.js"),
      text("apps/local/README.md"),
      text("apps/worker/src/route-registry.ts"),
      text("apps/worker/README.md"),
      text("docs/reference/api-surface.md"),
    ]);

  const apiRoutesBlock = localServer.match(
    /const API_ROUTES = new Set\(\[([\s\S]*?)\]\);/u,
  )?.[1];
  assert.ok(apiRoutesBlock, "local API_ROUTES inventory exists");
  const localRoutes = exactStringLiterals(apiRoutesBlock)
    .filter((value) => value.startsWith("/api/"));
  assert.equal(localRoutes.length, 34, "review local route-count changes");
  for (const route of localRoutes) {
    assert.ok(apiReference.includes(route), `API reference covers local ${route}`);
  }

  const workerRoutesList = [
    ...workerRoutes.matchAll(/pathname:\s*"([^"]+)"/gu),
  ].map(([, route]) => route);
  assert.equal(workerRoutesList.length, 51, "review Worker route-count changes");
  for (const route of workerRoutesList) {
    assert.ok(apiReference.includes(route), `API reference covers Worker ${route}`);
  }
  assert.match(localReadme, /docs\/reference\/api-surface\.md/u);
  assert.match(workerReadme, /docs\/reference\/api-surface\.md/u);
  assert.doesNotMatch(localReadme, /2026-08-26-api-surface-reference\.md/u);
  assert.doesNotMatch(workerReadme, /2026-08-26-api-surface-reference\.md/u);
});

test("maintained public docs reject known pre-release and wrong-location claims", async () => {
  const [
    rootReadme,
    localReadme,
    workerReadme,
    contributing,
    security,
    support,
    issueConfig,
    pullRequestTemplate,
    rootPackage,
    electronCopy,
  ] = await Promise.all([
    text("README.md"),
    text("apps/local/README.md"),
    text("apps/worker/README.md"),
    text("CONTRIBUTING.md"),
    text("SECURITY.md"),
    text("SUPPORT.md"),
    text(".github/ISSUE_TEMPLATE/config.yml"),
    text(".github/PULL_REQUEST_TEMPLATE.md"),
    text("package.json"),
    text("apps/electron/desktop-copy-source.js"),
  ]);

  assert.doesNotMatch(rootReadme, /product-reference\.md|2026-07-29-end-to-end-pilot/u);
  assert.doesNotMatch(rootReadme, /apps\/cloud-run|plan-usage-history\.json/u);
  assert.doesNotMatch(localReadme, /usage-monitor\.example|Application Support\/TiboTattle/u);
  assert.doesNotMatch(localReadme, /plan-usage-history\.json/u);
  assert.doesNotMatch(localReadme, /GET \/api\/local\/contribution\/sync-next/u);
  assert.doesNotMatch(
    workerReadme,
    /Worker is development-only|public production is not authorized/u,
  );
  assert.match(contributing, /npm run docs:check/u);
  assert.match(contributing, /Use `git rm` for obsolete instructions/u);
  assert.match(security, /Supported versions/u);
  assert.doesNotMatch(security, /apps\/cloud-run|plan-usage-history\.json/u);
  assert.match(support, /Safe recovery boundary/u);
  assert.doesNotMatch(issueConfig, /adamallcock\/app-usagemonitor/u);
  assert.match(pullRequestTemplate, /npm run docs:check/u);
  assert.doesNotMatch(rootPackage, /Local-only quota and standard API-price usage triangulation experiment/u);
  for (const surface of [electronCopy]) {
    assert.doesNotMatch(surface, /settings\.previewUpdatesPending/u);
    assert.doesNotMatch(surface, /first signed release has not been published/u);
  }
});
