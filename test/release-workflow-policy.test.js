import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";

import {
  checkReleaseWorkflowPolicy,
  inspectWorkflowSource,
} from "../scripts/check-release-workflow-policy.mjs";

test("checked-in GitHub workflows pin actions and avoid unsafe release triggers", async () => {
  const result = await checkReleaseWorkflowPolicy();
  assert.ok(result.files.includes(".github/workflows/codex-contract-drift.yml"));
  assert.ok(result.files.includes(".github/workflows/osv-scanner.yml"));
  assert.ok(result.files.includes(".github/workflows/windows-portability.yml"));
});

test("Codex drift monitoring is read-only, immutable, and cannot rewrite the ledger", async () => {
  const workflow = await readFile(new URL(
    "../.github/workflows/codex-contract-drift.yml",
    import.meta.url,
  ), "utf8");

  assert.match(workflow, /pull_request:/u);
  assert.match(workflow, /push:\n\s+branches:\n\s+- main/u);
  assert.match(workflow, /schedule:\n\s+- cron: "17 5 \* \* \*"/u);
  assert.match(workflow, /workflow_dispatch:/u);
  assert.match(workflow, /^permissions:\n  contents: read$/mu);
  assert.doesNotMatch(workflow, /^\s+[a-z-]+: write$/mu);

  assert.match(
    workflow,
    /actions\/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1/u,
  );
  assert.match(
    workflow,
    /actions\/setup-node@820762786026740c76f36085b0efc47a31fe5020/u,
  );
  assert.match(
    workflow,
    /actions\/upload-artifact@043fb46d1a93c77aae656e7c1c64a875d1fc6a0a/u,
  );
  assert.match(workflow, /persist-credentials: false/u);
  assert.match(workflow, /package-manager-cache: false/u);

  assert.match(workflow, /if: github\.event_name != 'pull_request'/u);
  assert.match(workflow, /git ls-remote --refs https:\/\/github\.com\/openai\/codex\.git/u);
  assert.match(workflow, /--source-revision "\$\{\{ steps\.upstream-source\.outputs\.revision \}\}"/u);
  assert.match(workflow, /--binary "standalone_latest=/u);
  assert.match(workflow, /npm install[\s\S]*--ignore-scripts[\s\S]*"@openai\/codex@\$codex_version"/u);
  assert.match(workflow, /--report "\$RUNNER_TEMP\/codex-contract-live\.json"/u);
  assert.match(workflow, /if: always\(\)[\s\S]*if-no-files-found: error/u);
  assert.doesNotMatch(workflow, /--update-ledger/u);
});

test("setup-node never initializes a package-manager cache before pnpm exists", async () => {
  for (const workflowPath of [
    ".github/workflows/codex-contract-drift.yml",
    ".github/workflows/release-trust-policy.yml",
    ".github/workflows/windows-portability.yml",
  ]) {
    const workflow = await readFile(new URL(`../${workflowPath}`, import.meta.url), "utf8");
    const setupNodeSteps = workflow.split(/\n\s+- name:/u)
      .filter((step) => step.includes("actions/setup-node@"));
    assert.ok(setupNodeSteps.length > 0, `${workflowPath} must configure setup-node`);
    for (const step of setupNodeSteps) {
      assert.match(step, /^\s*package-manager-cache:\s*false\s*$/mu,
        `${workflowPath} must disable setup-node's pre-pnpm automatic cache`);
    }
  }
});

test("the release trust job installs only its pinned locked dependency graph", async () => {
  const workflow = await readFile(new URL(
    "../.github/workflows/release-trust-policy.yml",
    import.meta.url,
  ), "utf8");
  assert.match(workflow, /npm install --global corepack@0\.34\.0 --force --ignore-scripts/u);
  assert.match(workflow, /corepack prepare pnpm@11\.9\.0 --activate/u);
  assert.match(workflow, /test "\$\(pnpm --version\)" = "11\.9\.0"/u);
  assert.match(workflow, /pnpm install --frozen-lockfile --ignore-scripts/u);
});

function assertCatalogReleaseWorkflow(workflow, siteTests) {
  const [pr, push] = workflow.split("  workflow_dispatch:", 1)[0].split("\n  push:");
  for (const section of [pr, push]) {
    for (const path of [
      "config/catalog/**", "scripts/lib/catalog-*", "scripts/web-release-lane.js",
      "scripts/build-public-release-site.js", "apps/worker/scripts/stage-production-assets.mjs",
      "apps/worker/package.json", "apps/worker/package-lock.json", "apps/worker/scripts/production-*.mjs",
      "packages/telemetry-contract/src/catalog-manifest*.js", "src/platform/catalog-manifest-crypto.js",
      "test/tool-inventory.test.js", "tools/tool-inventory.json",
      "test/helpers/catalog-*.js", "test/web-release-lane.test.js", "test/public-release-site.test.js",
    ]) assert.ok(section.includes(`      - "${path}"\n`), path + " must trigger both events");
  }
  assert.match(workflow, /^permissions:\n  contents: read$/mu);
  assert.doesNotMatch(workflow, /^\s+(?:[a-z-]+: write|continue-on-error:|environment:)/mu);
  assert.match(workflow, /fetch-depth: 0\n\s+persist-credentials: false/u);
  const steps = workflow.split("\n      - name: ");
  const at = steps.findIndex(step => step.startsWith("Verify the catalog change against its Git base\n"));
  assert.ok(at > 0 && steps.slice(0, at).some(step => step.includes("pnpm install --frozen-lockfile --ignore-scripts")));
  assert.equal(steps[at - 1].trim(), "Check the catalog tooling inventory\n        run: node --test test/tool-inventory.test.js");
  assert.equal(steps[at].trim(), `Verify the catalog change against its Git base
        env:
          CATALOG_BASE_COMMIT: \${{ github.event_name == 'workflow_dispatch' && github.sha || github.event.pull_request.base.sha || github.event.before }}
        run: |
          node --input-type=module <<'JS'
          import { verifyWebReleaseCatalogChange } from "./scripts/web-release-lane.js";
          await verifyWebReleaseCatalogChange({ repositoryRoot: process.cwd(), baseCommit: process.env.CATALOG_BASE_COMMIT });
          JS`);
  assert.equal(steps[at + 1].trim(), "Install the locked Worker runtime for the release tests\n        run: npm --prefix apps/worker ci --omit=dev --ignore-scripts --no-audit --no-fund");
  assert.equal(steps[at + 2].trim(), "Test the release site and web-only publication lane\n        run: npm run product:release-site:test");
  assert.equal(siteTests, "node --test test/public-release-site.test.js test/public-release-site-preview.test.js test/web-release-lane.test.js test/electron-public-site.test.js");
}

test("release trust checks the selected Git catalog and both publication lanes without credentials", async () => {
  const workflow = await readFile(new URL("../.github/workflows/release-trust-policy.yml", import.meta.url), "utf8");
  const { scripts } = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
  const siteTests = scripts["product:release-site:test"];
  assertCatalogReleaseWorkflow(workflow, siteTests);
  for (const mutate of [
    text => text.replace("node --test test/tool-inventory.test.js", "node --test test/tool-inventory.test.js || true"),
    text => text.replace('- "config/catalog/**"', '- "config/unrelated/**"'),
    text => text.replace("github.event.pull_request.base.sha", "github.sha"),
    text => text.replace("ci --omit=dev --ignore-scripts", "install"),
    text => text.replace("          await verifyWebReleaseCatalogChange", "          // await verifyWebReleaseCatalogChange"),
    text => text.replace("        run: npm run product:release-site:test", "        if: false\n        run: npm run product:release-site:test"),
  ]) assert.throws(() => assertCatalogReleaseWorkflow(mutate(workflow), siteTests));
  assert.throws(() => assertCatalogReleaseWorkflow(workflow, siteTests.replace(" test/web-release-lane.test.js", "")));
});

test("workflow policy accepts local actions and full immutable action SHAs", () => {
  assert.deepEqual(inspectWorkflowSource(`
steps:
  - uses: ./\n  - uses: actions/checkout@fbc6f3992d24b796d5a048ff273f7fcc4a7b6c09 # v5
    with:
      persist-credentials: false
`), []);
});

test("workflow policy requires checkout steps to disable credential persistence explicitly", () => {
  const failures = inspectWorkflowSource(`
steps:
  - uses: actions/checkout@fbc6f3992d24b796d5a048ff273f7fcc4a7b6c09
`, { path: ".github/workflows/checkout-bypass.yml" });
  assert.equal(failures.length, 1);
  assert.ok(failures[0].includes("persist-credentials explicitly to false"));

  const envBypass = inspectWorkflowSource(`
steps:
  - uses: actions/checkout@fbc6f3992d24b796d5a048ff273f7fcc4a7b6c09
    env:
      persist-credentials: false
`, { path: ".github/workflows/checkout-env-bypass.yml" });
  assert.equal(envBypass.length, 1);
  assert.ok(envBypass[0].includes("persist-credentials explicitly to false"));
});

test("workflow policy rejects mutable actions, dangerous triggers, credentials, and persistent runners", () => {
  const failures = inspectWorkflowSource(`
on:
  pull_request_target:
jobs:
  release:
    runs-on: [self-hosted, macOS]
    steps:
      - uses: actions/checkout@v5
        with:
          persist-credentials: true
`, { path: ".github/workflows/release.yml" });

  assert.equal(failures.length, 4);
  assert.ok(failures.some((failure) => failure.includes("full commit SHA")));
  assert.ok(failures.some((failure) => failure.includes("pull_request_target")));
  assert.ok(failures.some((failure) => failure.includes("must not persist")));
  assert.ok(failures.some((failure) => failure.includes("self-hosted")));
});

test("workflow policy rejects quoted keys, uppercase booleans, and multiline self-hosted arrays", () => {
  const failures = inspectWorkflowSource(`
"on":
  "pull_request_target": {}
jobs:
  release:
    "runs-on":
      - "self-hosted"
      - macOS
    steps:
      - "uses": "actions/checkout@v5"
        with:
          "persist-credentials": TRUE
`, { path: ".github/workflows/bypass.yml" });

  assert.equal(failures.length, 4);
  assert.ok(failures.some((failure) => failure.includes("pull_request_target")));
  assert.ok(failures.some((failure) => failure.includes("self-hosted")));
  assert.ok(failures.some((failure) => failure.includes("full commit SHA")));
  assert.ok(failures.some((failure) => failure.includes("must not persist")));
});

test("workflow policy parses quoted immutable actions and ignores hash characters in quotes", () => {
  assert.deepEqual(inspectWorkflowSource(`
steps:
  - 'uses': 'actions/checkout@fbc6f3992d24b796d5a048ff273f7fcc4a7b6c09'
    with:
      'persist-credentials': 'FALSE' # this # is part of the comment
  - uses: "./.github/actions/local#action"
`), []);
});

test("workflow policy allows only static GitHub-hosted runner labels", () => {
  assert.deepEqual(inspectWorkflowSource(`
jobs:
  linux:
    runs-on: ubuntu-24.04
  windows:
    runs-on: "windows-2025"
  macos:
    runs-on: [macos-14]
`), []);

  const failures = inspectWorkflowSource(`
on: { pull_request_target: {} }
jobs:
  custom:
    runs-on: ubuntu-custom
  arbitrary:
    runs-on: organization-large-runner
  dynamic:
    runs-on: \${{ matrix.runner }}
`, { path: ".github/workflows/runner-bypass.yml" });
  assert.equal(failures.length, 4);
  assert.equal(failures.filter((failure) => failure.includes("pull_request_target")).length, 1);
  assert.equal(failures.filter((failure) => failure.includes("one static")).length, 2);
  assert.equal(failures.filter((failure) => failure.includes("static GitHub-hosted")).length, 1);
});

test("workflow policy rejects flow-style sensitive mappings instead of parsing them as trusted", () => {
  const failures = inspectWorkflowSource(`
jobs: { release: { "runs-on": ubuntu-24.04, steps: [{ "uses": actions/checkout@v5, "with": { "persist-credentials": true } }] } }
`, { path: ".github/workflows/flow-bypass.yml" });
  assert.equal(failures.length, 3);
  assert.ok(failures.some((failure) => failure.includes("runs-on")));
  assert.ok(failures.some((failure) => failure.includes("uses")));
  assert.ok(failures.some((failure) => failure.includes("persist-credentials")));

  const triggerFailures = inspectWorkflowSource(
    "on: [push, pull_request_target]",
    { path: ".github/workflows/flow-trigger-bypass.yml" },
  );
  assert.equal(triggerFailures.length, 1);
  assert.ok(triggerFailures[0].includes("pull_request_target"));
});
