import assert from "node:assert/strict";
import { execFile as execFileCallback } from "node:child_process";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { promisify } from "node:util";

import {
  CODEX_CONTRACT_LEDGER_VERSION,
  checkCodexContractDrift,
  compareBinaryPlanTypes,
  compareProductPlanRegistry,
  compareUpstreamPlanRegistry,
  discoverInstalledCodexBinaries,
  inspectCodexBinaryContract,
  parseCodexContractArguments,
  parseKnownPlanSource,
  parsePlanTypeScript,
  planTypesSha256,
  validateCodexContractLedger,
} from "../scripts/check-codex-contract-drift.mjs";
import {
  TELEMETRY_PLAN_DISPLAY_NAMES,
  TELEMETRY_PLAN_TYPES,
} from "@app-usagemonitor/telemetry-contract";

const execFile = promisify(execFileCallback);
const REPOSITORY_ROOT = resolve(import.meta.dirname, "..");
const LEDGER_FILE = resolve(REPOSITORY_ROOT, "config/codex-contract-ledger.json");
const SOURCE_FIXTURE = resolve(
  REPOSITORY_ROOT,
  "test/fixtures/codex-known-plan-auth.rs",
);
const PLAN_TYPE_FIXTURE = resolve(
  REPOSITORY_ROOT,
  "test/fixtures/codex-plan-type.ts",
);
const CHECKER_FILE = resolve(
  REPOSITORY_ROOT,
  "scripts/check-codex-contract-drift.mjs",
);

// Retained binary evidence must not change when the current registry grows.
const CODEX_0160_PLAN_TYPES = Object.freeze([
  "free", "go", "plus", "pro", "prolite", "promax", "team",
  "self_serve_business_prolite", "self_serve_business_usage_based", "business",
  "ent26", "enterprise_cbp_automation", "enterprise_cbp_usage_based", "enterprise",
  "edu", "edu_plus", "edu_pro", "unknown",
]);
const CODEX_0150_PLAN_TYPES = CODEX_0160_PLAN_TYPES.filter((plan) => plan !== "promax");

const CODEX_0164_PLAN_TYPES = [...CODEX_0160_PLAN_TYPES, "sci", "sci_plus"];
const ENTERPRISE_ADDITIONS = ["hc_consumption", "law", "finserv"];

async function fixtureText(path) {
  return readFile(path, "utf8");
}

async function fixtureLedger() {
  return JSON.parse(await readFile(LEDGER_FILE, "utf8"));
}

test("contract drift checks the same modern, legacy, and user bundle locations", {
  skip: process.platform === "win32",
}, async () => {
  const root = await mkdtemp(join(tmpdir(), "codex-bundle-discovery-"));
  const applicationsDir = join(root, "system-apps");
  const home = join(root, "user");
  const modern = join(applicationsDir, "ChatGPT.app/Contents/Resources/codex-cli/bin/codex");
  const legacy = join(applicationsDir, "ChatGPT.app/Contents/Resources/codex");
  const userModern = join(home, "Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex");
  const discover = () => discoverInstalledCodexBinaries({
    applicationsDir,
    platform: "darwin",
    environment: { HOME: home, PATH: "" },
  });
  try {
    await mkdir(join(applicationsDir, "ChatGPT.app/Contents/Resources/codex-cli/bin"), { recursive: true });
    await writeFile(modern, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    await writeFile(legacy, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    assert.equal((await discover()).binaries.find((row) => row.channel === "chatgpt_bundled")?.binaryPath, modern);

    await chmod(modern, 0o644);
    assert.equal((await discover()).binaries.find((row) => row.channel === "chatgpt_bundled")?.binaryPath, legacy);

    await rm(legacy);
    await mkdir(join(home, "Applications/ChatGPT.app/Contents/Resources/codex-cli/bin"), { recursive: true });
    await writeFile(userModern, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const userDiscovery = await discover();
    assert.equal(userDiscovery.binaries.find((row) => row.channel === "chatgpt_bundled")?.binaryPath, userModern);
    assert.equal(userDiscovery.missingChannels.includes("chatgpt_bundled"), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("checked-in Codex contract ledger is valid and matches the product registry", async () => {
  const ledger = validateCodexContractLedger(await fixtureLedger());
  assert.equal(ledger.schemaVersion, CODEX_CONTRACT_LEDGER_VERSION);
  for (const channel of ledger.binaryChannels.filter((row) => (
    row.id === "chatgpt_bundled" || row.id === "codex_bundled"
  ))) {
    assert.match(channel.locator, /codex-cli\/bin\/codex/u);
    assert.match(channel.locator, /Contents\/Resources\/codex(?:\s|$)/u);
  }
  assert.deepEqual(compareProductPlanRegistry(ledger), { issues: [], ok: true });
  assert.deepEqual(
    ledger.plans.map((plan) => plan.rawValue),
    TELEMETRY_PLAN_TYPES.filter((plan) => plan !== "unknown"),
  );
  assert.deepEqual(
    Object.fromEntries(ledger.plans.map((plan) => [plan.rawValue, plan.displayName])),
    TELEMETRY_PLAN_DISPLAY_NAMES,
  );
  assert.deepEqual(
    ledger.marketingSeats.map(({ id, displayName }) => [id, displayName]),
    [
      ["business-standard", "Standard"],
      ["business-premium", "Premium"],
    ],
  );
  const premium = ledger.seatMappings.find(
    (mapping) => mapping.id === "business-premium-candidate",
  );
  assert.equal(premium.marketingSeatId, "business-premium");
  assert.equal(premium.status, "unverified_candidate");
  assert.deepEqual(premium.mappingEvidence, []);
});

test("Pro Max vocabulary is binary-verified while allowance semantics remain unverified", async () => {
  const ledger = validateCodexContractLedger(await fixtureLedger());
  const candidate = ledger.plans.find((plan) => plan.rawValue === "promax");
  assert.equal(candidate.lifecycle, "active");
  assert.equal(candidate.displayName, "Pro (Max)");
  assert.match(candidate.note, /provider allowance and window semantics remain unverified/u);
  for (const channel of ["chatgpt_bundled", "path"]) {
    const contract = ledger.verifiedContracts.find((entry) => (
      entry.channel === channel && entry.version === "codex-cli 0.160.0"
    ));
    assert.equal(contract.planTypesSha256, planTypesSha256(CODEX_0160_PLAN_TYPES));
  }
});

test("scientific plans are source and binary verified without assigning allowance capacity", async () => {
  const ledger = validateCodexContractLedger(await fixtureLedger());
  assert.deepEqual(TELEMETRY_PLAN_TYPES.slice(0, CODEX_0160_PLAN_TYPES.length), CODEX_0160_PLAN_TYPES);
  for (const [rawValue, displayName] of [["sci", "Academic Researchers"], ["sci_plus", "Academic Researchers Plus"]]) {
    const plan = ledger.plans.find((entry) => entry.rawValue === rawValue);
    assert.equal(plan.lifecycle, "active");
    assert.equal(plan.displayName, displayName);
    assert.match(plan.note, /allowance capacity, multipliers and window semantics remain unverified/u);
    assert.match(plan.note, /fea1d7f7d163521a868c344527da79ba0efc146d/u);
    assert.match(plan.note, /no personal-plan normalization is assigned/u);
    assert.equal(ledger.seatMappings.some((entry) => entry.wirePlanType === rawValue), false);
  }
  const current = ledger.verifiedContracts.find((entry) => entry.channel === "chatgpt_bundled"
    && entry.version === "codex-cli 0.164.0-alpha.11.1");
  assert.equal(current.planTypesSha256, "0d0382ec52c0294de5017d4e22b0f5a31393806d3c3fdb7aa5661e3bf7d43608");
  assert.equal(current.planTypesSha256, planTypesSha256(CODEX_0164_PLAN_TYPES));
  for (const entry of ledger.verifiedContracts.filter((entry) => entry.version.startsWith("codex-cli 0.14")
    || entry.version.startsWith("codex-cli 0.150."))) {
    assert.equal(entry.planTypesSha256, planTypesSha256(CODEX_0150_PLAN_TYPES));
  }
});

test("the latest reviewed wire IDs share only a display label and preserve earlier positions", async () => {
  const ledger = validateCodexContractLedger(await fixtureLedger());
  assert.equal(ledger.source.reviewedRevision, "0fc835be7b8dc3d381674ac11816ffc5c6010f17");
  assert.equal(ledger.source.sourceSha256, "3c088768c8cf4bbe52daf1415c2e072838a9d0cb675e24a129ae30fb320a3ff6");
  const release = ledger.verifiedContracts.find((entry) => entry.channel === "standalone_latest"
    && entry.version === "codex-cli 0.179.0");
  const plans = [...CODEX_0164_PLAN_TYPES, ...ENTERPRISE_ADDITIONS];
  assert.deepEqual(TELEMETRY_PLAN_TYPES.slice(0, plans.length), plans);
  assert.equal(release.planTypesSha256, "59e0cf3a5015bdabf929fa66329bb07b1f52224e0d20c3d4420c0e4e34dbc337");
  assert.equal(release.planTypesSha256, planTypesSha256(plans));
  for (const rawValue of ENTERPRISE_ADDITIONS) {
    const plan = ledger.plans.find((entry) => entry.rawValue === rawValue);
    assert.equal(plan.lifecycle, "active");
    assert.equal(plan.displayName, "Enterprise");
    assert.equal(ledger.seatMappings.some((entry) => entry.wirePlanType === rawValue), false);
  }
});

test("provisional plans still block release despite an observed binary enum", async () => {
  const root = await mkdtemp(join(tmpdir(), "codex-provisional-release-test-"));
  const ledgerFile = join(root, "ledger.json");
  const ledger = await fixtureLedger();
  ledger.plans.find((plan) => plan.rawValue === "promax").lifecycle = "provisional";
  await writeFile(ledgerFile, `${JSON.stringify(ledger, null, 2)}\n`, "utf8");
  try {
    const result = await checkCodexContractDrift({
      binaries: [{ binaryPath: "/not/reported", channel: "fixture" }],
      inspectBinary: async ({ channel }) => ({
        channel,
        generatorMode: "stable",
        planTypes: TELEMETRY_PLAN_TYPES,
        planTypesSha256: planTypesSha256(TELEMETRY_PLAN_TYPES),
        version: "codex-cli 1.2.3",
      }),
      ledgerFile,
      requireBinary: true,
    });
    assert.equal(result.result.ok, false);
    assert.equal(result.result.checks.releasedBinaries, true);
    assert.deepEqual(
      result.result.issues.map((entry) => entry.code),
      ["provisional_plan_unverified_for_release"],
    );
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("source fixture yields the current exhaustive raw/display plan pairs", async () => {
  const pairs = parseKnownPlanSource(await fixtureText(SOURCE_FIXTURE));
  const verifiedPlans = (await fixtureLedger()).plans;
  assert.deepEqual(
    pairs.map(({ rawValue }) => rawValue).sort(),
    verifiedPlans.map((plan) => plan.rawValue).sort(),
  );
  assert.deepEqual(
    Object.fromEntries(pairs.map(({ rawValue, displayName }) => [rawValue, displayName])),
    Object.fromEntries(verifiedPlans.map((plan) => [plan.rawValue, plan.displayName])),
  );
});

test("grouped display arms retain every variant across lines and qualifiers", async () => {
  const source = (await fixtureText(SOURCE_FIXTURE))
    .replace("| Self::HcConsumption | Self::Law", "\n | KnownPlan::HcConsumption\n | Self::Law");
  const pairs = parseKnownPlanSource(source);
  for (const rawValue of ["enterprise", ...ENTERPRISE_ADDITIONS]) {
    assert.equal(pairs.find((row) => row.rawValue === rawValue).displayName, "Enterprise");
  }
});

test("KnownPlan rejects partial matches, unsupported syntax and duplicate variants or raw values", async () => {
  const source = await fixtureText(SOURCE_FIXTURE);
  const malformed = [
    source.replace("Self::Law |", "Self::Law | Self::Law |"),
    source.replace("Self::Law |", "Self::Free | Self::Law |"),
    source.replace("Self::Law |", "Self::Law ||"),
    source.replace("Self::Law |", "Self::Law if enabled |"),
    source.replace("Self::Law |", ""),
    source.replace('Self::Law => "law",', ""),
    source.replace('=> "law"', '=> "finserv"'),
    source.replace('=> "law"', '=> "unknown"'),
    source.replaceAll("match self {", 'match self { Self::Future => { "future" },'),
    source.replaceAll("match self {", 'match self { _ => "extra",'),
    source.replaceAll("match self {", 'match self { Self::Future if flag => "future",'),
    source.replaceAll("match self {", 'match self { /* Self::Future => "future", */'),
    source.replaceAll("match self {", "match other {"),
    source.replace("impl KnownPlan", "impl Other"),
    `/*\n${source}\n*/`,
    `mod other {\n${source}\n}`,
    source + source,
  ];
  for (const input of malformed) {
    assert.notEqual(input, source);
    assert.throws(() => parseKnownPlanSource(input), { code: "CODEX_SOURCE_UNSUPPORTED" });
  }
});

test("the combined check retains independent evidence while failing either missing input", async () => {
  const { result: offline } = await checkCodexContractDrift();
  assert.deepEqual(offline.checks, { productRegistry: true, releasedBinaries: null, upstreamSource: null });
  const { result: noBinary } = await checkCodexContractDrift({ sourceFile: SOURCE_FIXTURE, requireBinary: true });
  assert.equal(noBinary.ok, false);
  assert.deepEqual(noBinary.checks, { productRegistry: true, releasedBinaries: false, upstreamSource: true });
  assert.equal(noBinary.observations.source.pairCount, 22);
  assert.deepEqual(noBinary.issues.map(({ code }) => code), ["codex_binary_required"]);

  for (const [sourceFile, sourceRevision, expected] of [
    [PLAN_TYPE_FIXTURE, null, "CODEX_SOURCE_UNSUPPORTED"],
    [SOURCE_FIXTURE, "", "CODEX_SOURCE_REVISION_INVALID"],
    [join(REPOSITORY_ROOT, "missing-source.rs"), null, "CODEX_SOURCE_UNREADABLE"],
  ]) {
    const { result } = await checkCodexContractDrift({
      sourceFile, sourceRevision, requireBinary: true,
      binaries: [{ binaryPath: "/private/example", channel: "fixture" }],
      inspectBinary: async ({ channel }) => ({
        channel, generatorMode: "stable", version: "codex-cli 1.2.3",
        planTypes: TELEMETRY_PLAN_TYPES, planTypesSha256: planTypesSha256(TELEMETRY_PLAN_TYPES),
      }),
    });
    assert.equal(result.ok, false);
    assert.deepEqual(result.checks, { productRegistry: true, releasedBinaries: true, upstreamSource: false });
    assert.equal(result.observations.binaries[0].version, "codex-cli 1.2.3");
    assert.deepEqual(result.issues.map(({ code }) => code), [expected]);
    assert.doesNotMatch(JSON.stringify(result), /private|missing-source|fixtures/u);
  }
});

test("upstream comparison names additions, display renames, and active removals", async () => {
  const ledger = validateCodexContractLedger(await fixtureLedger());
  const pairs = parseKnownPlanSource(await fixtureText(SOURCE_FIXTURE));
  const changed = pairs
    .filter((plan) => plan.rawValue !== "go")
    .map((plan) => plan.rawValue === "plus"
      ? { ...plan, displayName: "Plus Renamed" }
      : plan)
    .concat({
      displayName: "Future Plan",
      rawValue: "future_plan",
      variant: "FuturePlan",
    });
  const result = compareUpstreamPlanRegistry(ledger, changed);
  assert.equal(result.ok, false);
  assert.deepEqual(
    result.issues.map((entry) => entry.code).sort(),
    [
      "upstream_active_plan_removed",
      "upstream_display_name_changed",
      "upstream_plan_added",
    ],
  );
});

test("deprecated historical values may disappear without weakening telemetry acceptance", async () => {
  const ledger = structuredClone(validateCodexContractLedger(await fixtureLedger()));
  const go = ledger.plans.find((plan) => plan.rawValue === "go");
  go.lifecycle = "deprecated";
  go.deprecatedOn = "2026-08-26";
  validateCodexContractLedger(ledger);
  const pairs = parseKnownPlanSource(await fixtureText(SOURCE_FIXTURE))
    .filter((plan) => plan.rawValue !== "go");
  assert.deepEqual(compareUpstreamPlanRegistry(ledger, pairs), {
    issues: [],
    ok: true,
    warnings: [],
  });
  assert.equal(TELEMETRY_PLAN_TYPES.includes("go"), true);
});

test("source observation does not activate a provisional plan", async () => {
  const ledger = validateCodexContractLedger(await fixtureLedger());
  ledger.plans.find((plan) => plan.rawValue === "promax").lifecycle = "provisional";
  const pairs = parseKnownPlanSource(await fixtureText(SOURCE_FIXTURE));
  assert.deepEqual(compareUpstreamPlanRegistry(ledger, pairs), {
    issues: [],
    ok: true,
    warnings: [{
      code: "provisional_plan_observed",
      message: "Provisional plan promax is present upstream; resolve remaining release gates before activation",
    }],
  });
  assert.equal(ledger.plans.find((plan) => plan.rawValue === "promax").lifecycle, "provisional");
});

test("generated PlanType parser accepts only a literal union", async () => {
  for (const union of ['"plus" "unknown"', '"plus" || "unknown"', '"plus" |', '"plus"; export type Other = "go"']) {
    assert.throws(() => parsePlanTypeScript(`export type PlanType = ${union};`), { code: "CODEX_SCHEMA_INVALID" });
  }
  const parsed = parsePlanTypeScript(await fixtureText(PLAN_TYPE_FIXTURE));
  assert.deepEqual(parsed, CODEX_0150_PLAN_TYPES);
  assert.deepEqual(parsePlanTypeScript('export type PlanType = "sci" | "sci_plus" | "unknown";'),
    ["sci", "sci_plus", "unknown"]);
  assert.throws(
    () => parsePlanTypeScript("export type PlanType = string;\n"),
    { code: "CODEX_SCHEMA_INVALID" },
  );
  assert.throws(
    () => parsePlanTypeScript('export type PlanType = "plus" | FuturePlan;\n'),
    { code: "CODEX_SCHEMA_INVALID" },
  );
  assert.throws(
    () => parsePlanTypeScript('export type PlanType = "plus" | "plus";\n'),
    { code: "CODEX_SCHEMA_INVALID" },
  );
});

test("released binary comparison fails closed on a new plan or missing sentinel", () => {
  assert.deepEqual(compareBinaryPlanTypes(TELEMETRY_PLAN_TYPES), {
    issues: [],
    ok: true,
  });
  const future = compareBinaryPlanTypes([...TELEMETRY_PLAN_TYPES, "future_plan"]);
  assert.equal(future.ok, false);
  assert.equal(future.issues[0].code, "binary_plan_types_unsupported");
  const noUnknown = compareBinaryPlanTypes(
    TELEMETRY_PLAN_TYPES.filter((plan) => plan !== "unknown"),
  );
  assert.equal(noUnknown.ok, false);
  assert.equal(noUnknown.issues[0].code, "binary_unknown_sentinel_missing");
});

test("binary inspector supports stable generation and the older experimental fallback", async () => {
  const fixture = await fixtureText(PLAN_TYPE_FIXTURE);
  const stableCalls = [];
  const stable = await inspectCodexBinaryContract({
    binaryPath: "/private/not-reported/codex",
    channel: "fixture_stable",
    execute: async (_binary, args) => {
      stableCalls.push(args);
      if (args[0] === "--version") return { stderr: "", stdout: "codex-cli 1.2.3\n" };
      const output = args[args.indexOf("--out") + 1];
      await writeFile(join(output, "PlanType.ts"), fixture, "utf8");
      return { stderr: "", stdout: "" };
    },
  });
  assert.equal(stable.generatorMode, "stable");
  assert.equal(stable.version, "codex-cli 1.2.3");
  assert.equal(stable.planTypesSha256, planTypesSha256(CODEX_0150_PLAN_TYPES));
  assert.equal(stableCalls.some((args) => args.includes("--experimental")), false);

  const fallback = await inspectCodexBinaryContract({
    binaryPath: "/private/not-reported/codex",
    channel: "fixture_fallback",
    execute: async (_binary, args) => {
      if (args[0] === "--version") return { stderr: "", stdout: "codex-cli 1.2.2\n" };
      if (!args.includes("--experimental")) throw new Error("legacy flag required");
      const output = args[args.indexOf("--out") + 1];
      await writeFile(join(output, "PlanType.ts"), fixture, "utf8");
      return { stderr: "", stdout: "" };
    },
  });
  assert.equal(fallback.generatorMode, "experimental_compatibility");
});

test("machine report is path-free even when an explicit binary path is private", async () => {
  const checked = await checkCodexContractDrift({
    binaries: [{
      binaryPath: "/Users/example/private/Codex.app/Contents/Resources/codex",
      channel: "fixture",
    }],
    inspectBinary: async ({ channel }) => ({
      channel,
      generatorMode: "stable",
      planTypes: TELEMETRY_PLAN_TYPES,
      planTypesSha256: planTypesSha256(TELEMETRY_PLAN_TYPES),
      version: "codex-cli 1.2.3",
    }),
  });
  assert.equal(checked.result.ok, true);
  const serialized = JSON.stringify(checked.result);
  assert.doesNotMatch(serialized, /Users\/example/u);
  assert.doesNotMatch(serialized, /Contents\/Resources/u);
  assert.match(serialized, /"channel":"fixture"/u);
});

test("same-version recorded contract mutation is a release failure", async () => {
  const ledger = await fixtureLedger();
  ledger.verifiedContracts.push({
    channel: "standalone_latest",
    version: "codex-cli 9.9.9",
    verifiedOn: "2026-08-26",
    planTypesSha256: "0".repeat(64),
  });
  const root = await mkdtemp(join(tmpdir(), "codex-contract-recorded-test-"));
  const ledgerFile = join(root, "ledger.json");
  await writeFile(ledgerFile, `${JSON.stringify(ledger, null, 2)}\n`, "utf8");
  try {
    const checked = await checkCodexContractDrift({
      binaries: [{ binaryPath: "/not/reported", channel: "standalone_latest" }],
      inspectBinary: async ({ channel }) => ({
        channel,
        generatorMode: "stable",
        planTypes: TELEMETRY_PLAN_TYPES,
        planTypesSha256: planTypesSha256(TELEMETRY_PLAN_TYPES),
        version: "codex-cli 9.9.9",
      }),
      ledgerFile,
    });
    assert.equal(checked.result.ok, false);
    assert.equal(
      checked.result.issues.some(
        (entry) => entry.code === "binary_recorded_contract_mismatch",
      ),
      true,
    );
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("refused ledger updates preserve source evidence and the original receipts", async () => {
  const root = await mkdtemp(join(tmpdir(), "codex-contract-refusal-"));
  const ledgerFile = join(root, "ledger.json");
  const reportFile = join(root, "report.json");
  const before = await readFile(LEDGER_FILE);
  try {
    await writeFile(ledgerFile, before);
    await assert.rejects(execFile(process.execPath, [
      CHECKER_FILE, "--ledger", ledgerFile, "--source-file", SOURCE_FIXTURE,
      "--source-revision", "a".repeat(40), "--require-binary", "--report", reportFile,
      "--update-ledger",
    ]), { code: 1 });
    const report = JSON.parse(await readFile(reportFile, "utf8"));
    assert.equal(report.ok, false);
    assert.equal(report.checks.upstreamSource, true);
    assert.equal(report.checks.releasedBinaries, false);
    assert.deepEqual(report.issues.map(({ code }) => code), [
      "codex_binary_required", "CODEX_CONTRACT_UPDATE_REFUSED",
    ]);
    assert.deepEqual(await readFile(ledgerFile), before);
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("explicit update advances provenance only after a clean semantic comparison", async () => {
  const root = await mkdtemp(join(tmpdir(), "codex-contract-update-test-"));
  const ledgerFile = join(root, "ledger.json");
  const reportFile = join(root, "report.json");
  await writeFile(
    ledgerFile,
    `${JSON.stringify(await fixtureLedger(), null, 2)}\n`,
    "utf8",
  );
  try {
    const revision = "a".repeat(40);
    const result = await execFile(process.execPath, [
      CHECKER_FILE,
      "--ledger", ledgerFile,
      "--source-file", SOURCE_FIXTURE,
      "--source-revision", revision,
      "--report", reportFile,
      "--update-ledger",
    ], { cwd: REPOSITORY_ROOT, encoding: "utf8" });
    assert.match(result.stdout, /Codex contract check: PASS/u);
    const updated = validateCodexContractLedger(
      JSON.parse(await readFile(ledgerFile, "utf8")),
    );
    assert.equal(updated.source.reviewedRevision, revision);
    assert.equal(updated.source.sourceSha256.length, 64);
    const report = JSON.parse(await readFile(reportFile, "utf8"));
    assert.equal(report.ok, true);
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("argument parser requires explicit channel-qualified binaries and source revisions", () => {
  assert.deepEqual(
    parseCodexContractArguments(["--binary", "standalone_latest=/tmp/codex"])
      .binaries,
    [{ binaryPath: "/tmp/codex", channel: "standalone_latest" }],
  );
  assert.throws(
    () => parseCodexContractArguments(["--binary", "/tmp/codex"]),
    { code: "CODEX_CONTRACT_ARGUMENT_INVALID" },
  );
  assert.throws(
    () => parseCodexContractArguments(["--source-revision", "a".repeat(40)]),
    { code: "CODEX_CONTRACT_ARGUMENT_INVALID" },
  );
});
