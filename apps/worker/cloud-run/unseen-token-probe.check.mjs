#!/usr/bin/env node

// K-DETECT unseen-token probe (cloud-run/unseen-token-probe.mjs), offline:
// the report over synthetic rows (in-grammar unseen names listed by default,
// owner round 11, bounded per dimension; out-of-grammar strings only counted;
// the round-7 name guard pinned to telemetry-contract's wire grammar), the closed arguments,
// the SQL text and the CLI's failure line; and the pinned-catalog half (S-OPS
// C): the token catalog of a pinned manifest (P1), the required manifest
// version on every report (P2), the bounds on the one read, and the basename
// guard that keeps this module's CLI from running inside another entry (P3).
// The SQL itself and the local-endpoint rule are checked against the
// PostgreSQL 17 suite in postgres-test/unseen-token-probe.spec.mjs; the
// scheduled job over a real catalog store in
// postgres-test/unseen-token-probe-job.spec.mjs.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import frozenManifest2 from "../catalog/manifest-0002.json" with { type: "json" };
import {
  assertTokenCatalog,
  bundledTokenCatalog,
  manifestTokenCatalog,
  observedDay,
  parseUnseenTokenProbeArguments,
  previousUtcDay,
  readDayTokenCounts,
  runUnseenTokenProbe,
  UNSEEN_TOKEN_DIMENSIONS,
  UNSEEN_TOKEN_GRAMMAR,
  UNSEEN_TOKEN_LIST_LIMIT,
  UNSEEN_TOKEN_LISTING,
  UNSEEN_TOKEN_PROBE_MAX_TIMEOUT_MILLISECONDS,
  UNSEEN_TOKEN_PROBE_MODULE,
  UNSEEN_TOKEN_PROBE_SCHEMA,
  UNSEEN_TOKEN_SENTINELS,
  unseenTokenQuery,
  unseenTokenReport,
} from "./unseen-token-probe.mjs";

const DAY = "2026-10-01";
const isCode = (code) => (error) => error?.code === code;
const PROBE = join(dirname(fileURLToPath(import.meta.url)), "unseen-token-probe.mjs");
const REPOSITORY_ROOT = dirname(dirname(dirname(dirname(fileURLToPath(import.meta.url)))));
const SYNTHETIC_ARN = "arn:aws:bedrock:us-east-1:000000000000:inference-profile/synthetic";
const SYNTHETIC_EMAIL = "synthetic@example.invalid";
const SAMPLE_ROWS = Object.freeze([
  { dimension: "model", token: "gpt-5.5", records: 40 },
  { dimension: "model", token: "synthetic-unseen-model", records: 7 },
  { dimension: "model", token: "unknown", records: 3 },
  { dimension: "model", token: "arn:aws:bedrock:us-east-1:000000000000:synthetic", records: 2 },
  { dimension: "model", token: SYNTHETIC_ARN, records: 6 },
  { dimension: "model", token: SYNTHETIC_EMAIL, records: 1 },
  { dimension: "speed", token: "standard", records: 30 },
  { dimension: "speed", token: "other", records: 12 },
  { dimension: "speed", token: "synthetic-unseen-speed", records: 5 },
  { dimension: "tier", token: "priority", records: 9 },
  { dimension: "plan", token: "pro", records: 20 },
  { dimension: "plan", token: "synthetic-unseen-plan", records: 1 },
  { dimension: "plan", token: "has space", records: 4 },
  { dimension: "plan", token: "a+b=c", records: 2 },
]);

test("held listing: counts only, no token text, the verdict unchanged", () => {
  const catalog = bundledTokenCatalog();
  assert.ok(catalog.model.has("gpt-5.5") && catalog.model.has("unknown"));
  assert.ok(catalog.plan.has("prolite") && catalog.plan.has("promax") && catalog.model.has("gpt-6.1-sol") && catalog.speed.has("ultrafast"));
  const report = unseenTokenReport(SAMPLE_ROWS, { day: DAY, catalog, listing: "held" });
  assert.deepEqual([report.schema, report.listing, report.verdict, report.catalogVersion, report.catalogManifestVersion],
    [UNSEEN_TOKEN_PROBE_SCHEMA, "held", "unseen", catalog.version, 1]);
  const text = JSON.stringify(report);
  for (const token of ["synthetic-unseen-model", "synthetic-unseen-speed", "synthetic-unseen-plan", "arn:", "synthetic", "@", "has space", "a+b=c"]) {
    assert.equal(text.includes(token), false, `${token} is never printed while listing is held`);
  }
  for (const entry of Object.values(report.dimensions)) {
    assert.equal(["unseen", "unseenListed", "unseenOverflow"].some((key) => key in entry), false);
  }
  const { model, speed, tier, plan } = report.dimensions;
  assert.deepEqual([model.records, model.distinct, model.sentinels.unknown, model.unseenDistinct, model.unseenRecords,
    model.unrecognized, model.unrecognizedRecords], [59, 6, 3, 2, 9, 2, 7]);
  assert.deepEqual([speed.unseenDistinct, speed.unseenRecords, speed.sentinels.other], [1, 5, 12],
    "the Ultrafast-as-other share is reported");
  assert.deepEqual([tier.unseenDistinct, tier.unrecognized], [0, 0]);
  assert.deepEqual([plan.unseenDistinct, plan.unseenRecords, plan.unrecognized, plan.unrecognizedRecords], [1, 1, 2, 6]);
  assert.equal(report.unseenTotal, (2 + 2) + 1 + 0 + (1 + 2));
  const clear = unseenTokenReport([{ dimension: "model", token: "gpt-5.5", records: 1 }], { day: DAY, listing: "held" });
  assert.deepEqual([clear.verdict, clear.unseenTotal], ["clear", 0]);
  assert.deepEqual(Object.keys(clear.dimensions), [...UNSEEN_TOKEN_DIMENSIONS]);
  assert.throws(() => unseenTokenReport(SAMPLE_ROWS, { day: DAY, listing: "hashed" }),
    isCode("UNSEEN_TOKEN_PROBE_LISTING_INVALID"));
});

test("the name guard is exactly the v1.x wire grammar: an ARN with '/' or an email is unrecognized, never listed", () => {
  assert.equal(UNSEEN_TOKEN_GRAMMAR.source, "^[A-Za-z0-9._:-]{1,64}$");
  assert.equal(UNSEEN_TOKEN_GRAMMAR.flags, "u");
  // Pinned to telemetry-contract's own wire grammar (not exported there).
  for (const [path, name] of [["packages/telemetry-contract/src/telemetry-v1.1.js", "TOKEN"],
    ["packages/telemetry-contract/src/telemetry-v1.2.js", "V12_TOKEN"]]) {
    const match = new RegExp(`^const ${name} = /(.+)/u;$`, "mu").exec(readFileSync(join(REPOSITORY_ROOT, path), "utf8"));
    assert.equal(match?.[1], UNSEEN_TOKEN_GRAMMAR.source, path);
  }
  for (const token of [SYNTHETIC_ARN, SYNTHETIC_EMAIL, "a+b=c", "a/b", "a".repeat(65), "", "line\nbreak", "tab\t",
    "quote\"", "émoji"]) {
    assert.equal(UNSEEN_TOKEN_GRAMMAR.test(token), false, JSON.stringify(token));
  }
  for (const token of ["synthetic-unseen-model", "Claude-Opus_5.5", "arn:aws:bedrock:us-east-1:000000000000:synthetic", "a".repeat(64)]) {
    assert.equal(UNSEEN_TOKEN_GRAMMAR.test(token), true, token);
  }
  // The default lists in-grammar unseen tokens (owner, round 11); only
  // grammar-conforming tokens are ever listed.
  assert.equal(UNSEEN_TOKEN_LISTING, "plain", "the owner allowed the probe's log line to list in-grammar names");
  const report = unseenTokenReport(SAMPLE_ROWS, { day: DAY });
  assert.deepEqual(unseenTokenReport(SAMPLE_ROWS, { day: DAY, listing: "plain" }), report);
  assert.equal(report.listing, "plain");
  assert.deepEqual(report.dimensions.model.unseen, [{ token: "synthetic-unseen-model", records: 7 },
    { token: "arn:aws:bedrock:us-east-1:000000000000:synthetic", records: 2 }]);
  assert.deepEqual([report.dimensions.model.unrecognized, report.dimensions.model.unrecognizedRecords], [2, 7]);
  assert.deepEqual(report.dimensions.speed.unseen, [{ token: "synthetic-unseen-speed", records: 5 }]);
  assert.deepEqual(report.dimensions.tier.unseen, []);
  assert.deepEqual(report.dimensions.plan.unseen, [{ token: "synthetic-unseen-plan", records: 1 }]);
  const text = JSON.stringify(report);
  for (const token of [SYNTHETIC_ARN, SYNTHETIC_EMAIL, "inference-profile", "@", "has space", "a+b=c"]) {
    assert.equal(text.includes(token), false, `${token} is counted, never printed`);
  }
  // The held report is the plain one less the listing.
  const held = unseenTokenReport(SAMPLE_ROWS, { day: DAY, listing: "held" });
  const stripped = structuredClone(report);
  stripped.listing = "held";
  for (const entry of Object.values(stripped.dimensions)) {
    delete entry.unseen;
    delete entry.unseenListed;
    delete entry.unseenOverflow;
  }
  assert.deepEqual(held, stripped);
});

test("the report is bounded, deterministic and refuses malformed rows", () => {
  const many = Array.from({ length: 60 }, (_, index) => ({ dimension: "model", token: `synthetic-model-${index}`,
    records: 1 + (index % 3) }));
  const report = unseenTokenReport([...many].reverse(), { day: DAY });
  assert.equal(report.listing, "plain");
  assert.deepEqual([report.dimensions.model.unseenListed, report.dimensions.model.unseenOverflow,
    report.dimensions.model.unseenDistinct], [UNSEEN_TOKEN_LIST_LIMIT, 10, 60]);
  assert.equal(report.dimensions.model.unseen.length, UNSEEN_TOKEN_LIST_LIMIT);
  assert.equal(report.unseenTotal, 60);
  assert.deepEqual(unseenTokenReport(many, { day: DAY }), report, "row order does not change the report");
  assert.deepEqual(unseenTokenReport(many, { day: DAY, listing: "held" }),
    unseenTokenReport([...many].reverse(), { day: DAY, listing: "held" }));
  // Listed by records, then by token: the bound keeps the most frequent.
  const records = report.dimensions.model.unseen.map((entry) => entry.records);
  assert.deepEqual(records, [...records].sort((left, right) => right - left));
  for (const rows of [
    [{ dimension: "provider", token: "x", records: 1 }],
    [{ dimension: "model", token: 7, records: 1 }],
    [{ dimension: "model", token: "x", records: 0 }],
    [{ dimension: "model", token: "x", records: 1.5 }],
    "rows",
  ]) {
    assert.throws(() => unseenTokenReport(rows, { day: DAY }), isCode("UNSEEN_TOKEN_PROBE_ROWS_INVALID"));
  }
});

test("the list bound cannot be raised, and the worst-case line stays small", () => {
  for (const listLimit of [UNSEEN_TOKEN_LIST_LIMIT + 1, -1, 1.5, "5", null, Number.MAX_SAFE_INTEGER]) {
    assert.throws(() => unseenTokenReport(SAMPLE_ROWS, { day: DAY, listLimit }),
      isCode("UNSEEN_TOKEN_PROBE_LIST_LIMIT_INVALID"), String(listLimit));
  }
  // A smaller bound lists fewer; zero lists none and still counts everything.
  const none = unseenTokenReport(SAMPLE_ROWS, { day: DAY, listLimit: 0 });
  assert.deepEqual([none.dimensions.model.unseen, none.dimensions.model.unseenOverflow,
    none.dimensions.model.unseenDistinct], [[], 2, 2]);
  assert.equal(none.verdict, "unseen");
  // Worst case: every dimension holds 200 distinct 64-character unseen tokens.
  const worst = UNSEEN_TOKEN_DIMENSIONS.flatMap((dimension) => Array.from({ length: 200 }, (_, index) => ({
    dimension, token: `${dimension}-${String(index).padStart(3, "0")}-`.padEnd(64, "x"), records: 1_000_000 + index,
  })));
  const line = unseenTokenReport(worst, { day: DAY });
  for (const dimension of UNSEEN_TOKEN_DIMENSIONS) {
    assert.equal(line.dimensions[dimension].unseen.length, UNSEEN_TOKEN_LIST_LIMIT);
    assert.equal(line.dimensions[dimension].unseenOverflow, 200 - UNSEEN_TOKEN_LIST_LIMIT);
  }
  assert.ok(Buffer.byteLength(JSON.stringify(line)) < 32 * 1024, "one probe line stays under 32 KiB");
});

test("an out-of-grammar string is never listed, even when it is the only unseen value or floods a dimension", () => {
  const outside = [SYNTHETIC_ARN, SYNTHETIC_EMAIL, "has space", "a+b=c", "a".repeat(65), "line\nbreak", "quote\"",
    "émoji", "tab\t", "a/b"];
  const flood = outside.flatMap((token, index) => UNSEEN_TOKEN_DIMENSIONS.map((dimension) => ({
    dimension, token, records: 100 + index,
  })));
  const report = unseenTokenReport(flood, { day: DAY });
  assert.equal(report.listing, "plain");
  assert.equal(report.verdict, "unseen", "out-of-grammar strings still raise the verdict");
  for (const dimension of UNSEEN_TOKEN_DIMENSIONS) {
    const entry = report.dimensions[dimension];
    assert.deepEqual([entry.unseen, entry.unseenListed, entry.unseenOverflow, entry.unseenDistinct],
      [[], 0, 0, 0], dimension);
    assert.equal(entry.unrecognized, outside.length);
  }
  const text = JSON.stringify(report);
  for (const token of outside) {
    assert.equal(text.includes(JSON.stringify(token).slice(1, -1)), false, `${JSON.stringify(token)} is never printed`);
  }
  for (const fragment of ["arn:aws", "example.invalid", "inference-profile", "@", "has space", "a+b=c", "aaaaaaaaaa"]) {
    assert.equal(text.includes(fragment), false, fragment);
  }
});

test("arguments are closed; the day defaults to the previous UTC day and the schema is an identifier", () => {
  const nowMs = Date.parse("2026-10-02T00:30:00Z");
  assert.deepEqual(parseUnseenTokenProbeArguments(["--schema=tibotattle"], { nowMs }),
    { schema: "tibotattle", day: "2026-10-01" });
  assert.equal(previousUtcDay(Date.parse("2026-10-02T23:59:59Z")), "2026-10-01");
  assert.equal(observedDay("1970-01-02"), 1);
  for (const argv of [[], ["--schema="], ["--schema=Bad-Name"], ["--schema=x", "--schema=y"], ["--schema=x", "--day=2026-02-30"],
    ["--schema=x", "--day=yesterday"], ["--schema=x", "--force"], ["--schema=x;DROP"]]) {
    assert.throws(() => parseUnseenTokenProbeArguments(argv, { nowMs }), (error) => error?.usage === true
      && /^UNSEEN_TOKEN_PROBE_(?:ARGUMENT|SCHEMA|DAY)_INVALID$/u.test(error.code), argv.join(" "));
  }
  assert.throws(() => unseenTokenQuery('x"; DROP SCHEMA y; --'), isCode("UNSEEN_TOKEN_PROBE_SCHEMA_INVALID"));
  const sql = unseenTokenQuery("synthetic_schema");
  assert.doesNotMatch(sql, /owner_id|device_id|session_id|account_track|occurrence_id|canonical_digest|chunk_id\b(?! =)/u,
    "only tokens and counts are selected");
  assert.match(sql, /GROUP BY source\.dimension, dictionary\.value/u);
});

test("a failed run writes one closed failure line with no verdict, so OPS-5 counts it as silence", () => {
  const run = spawnSync(process.execPath, [PROBE, "--schema=synthetic_schema", "--force"], {
    encoding: "utf8", env: { PATH: "" }, timeout: 30_000,
  });
  assert.equal(run.status, 2);
  assert.equal(run.stdout, "");
  const lines = run.stderr.trim().split("\n");
  assert.equal(lines.length, 1);
  assert.deepEqual(JSON.parse(lines[0]), { schema: UNSEEN_TOKEN_PROBE_SCHEMA, status: "failed",
    code: "UNSEEN_TOKEN_PROBE_ARGUMENT_INVALID" });
  // A run with no local endpoint fails closed before connecting, the same way.
  const refused = spawnSync(process.execPath, [PROBE, "--schema=synthetic_schema"], {
    encoding: "utf8", env: { PATH: "" }, timeout: 30_000,
  });
  assert.equal(refused.status, 1);
  assert.deepEqual(JSON.parse(refused.stderr), { schema: UNSEEN_TOKEN_PROBE_SCHEMA, status: "failed",
    code: "UNSEEN_TOKEN_PROBE_ENDPOINT_FORBIDDEN" });
});

// ---------------------------------------------------------------------------
// S-OPS C: the pinned catalog

const clone = (value) => structuredClone(value);
const sorted = (set) => [...set].sort();
const ids = (list, field) => list.map((entry) => entry[field]);

test("P1: manifestTokenCatalog compares model and plan against the pinned manifest, keeps the compiled wire vocabulary for speed and tier, keeps the sentinels", () => {
  const compiled = bundledTokenCatalog();
  const pinned = manifestTokenCatalog(frozenManifest2);
  assert.equal(Object.isFrozen(pinned), true);
  assert.deepEqual([pinned.version, pinned.manifestVersion], [frozenManifest2.compat.catalogVersion, 2]);
  const sentinels = (dimension) => UNSEEN_TOKEN_SENTINELS.filter((token) => compiled[dimension].has(token));
  assert.deepEqual(sorted(pinned.model), [...new Set([...ids(frozenManifest2.models, "id"), ...sentinels("model")])].sort());
  assert.deepEqual(sorted(pinned.plan), [...new Set([...compiled.plan, ...ids(frozenManifest2.plans, "id")])].sort());
  assert.deepEqual(sorted(pinned.speed), [...new Set([...compiled.speed, ...ids(frozenManifest2.speeds, "token")])].sort());
  assert.deepEqual(sorted(pinned.tier), [...new Set([...compiled.tier, ...ids(frozenManifest2.tiers, "token")])].sort());
  // Historical manifest 2 predates current compiled models. The pin controls
  // recognition, while the full wire plan vocabulary remains known.
  assert.equal(compiled.model.has("gpt-6.3-astra"), true);
  assert.equal(pinned.model.has("gpt-6.3-astra"), false);
  assert.deepEqual(sorted(pinned.plan), sorted(compiled.plan));
  const underCompiled = unseenTokenReport(SAMPLE_ROWS, { day: DAY, catalog: compiled });
  const underPinned = unseenTokenReport(SAMPLE_ROWS, { day: DAY, catalog: pinned });
  assert.deepEqual({ ...underPinned, catalogVersion: underCompiled.catalogVersion, catalogManifestVersion: 1 }, underCompiled);
  assert.equal(underPinned.catalogManifestVersion, 2);

  // A successor that names a new model: no longer unseen under it, still
  // unseen under the compiled catalog. One that drops a model: that model is
  // unseen under it (the compare follows the pin, not the build).
  const successor = clone(frozenManifest2);
  successor.version = 3;
  successor.models.push({ ...clone(successor.models[0]), id: "synthetic-km-ops-model" });
  successor.models = successor.models.filter((model) => model.id !== "gpt-5.5");
  successor.plans.push({ id: "synthetic-km-ops-plan", label: null });
  successor.speeds.push({ ...clone(successor.speeds[0]), token: "synthetic-km-ops-speed" });
  successor.tiers.push({ ...clone(successor.tiers[0]), token: "synthetic-km-ops-tier" });
  const next = manifestTokenCatalog(successor);
  assert.equal(next.manifestVersion, 3);
  const rows = [
    { dimension: "model", token: "synthetic-km-ops-model", records: 4 },
    { dimension: "model", token: "gpt-5.5", records: 2 },
    // Exact compare, case preserved (owner round 7): a case variant is unseen under both.
    { dimension: "model", token: "Synthetic-KM-Ops-Model", records: 1 },
    { dimension: "model", token: "unknown", records: 3 },
    { dimension: "plan", token: "synthetic-km-ops-plan", records: 1 },
    { dimension: "speed", token: "synthetic-km-ops-speed", records: 1 },
    { dimension: "speed", token: "mixed", records: 1 },
    { dimension: "tier", token: "synthetic-km-ops-tier", records: 1 },
    { dimension: "tier", token: "ultrafast", records: 1 },
  ];
  const listed = (report, dimension) => report.dimensions[dimension].unseen.map(({ token }) => token).sort();
  const pinnedReport = unseenTokenReport(rows, { day: DAY, catalog: next });
  assert.deepEqual(listed(pinnedReport, "model"), ["Synthetic-KM-Ops-Model", "gpt-5.5"]);
  assert.deepEqual([listed(pinnedReport, "plan"), listed(pinnedReport, "speed"), listed(pinnedReport, "tier")], [[], [], []]);
  assert.deepEqual([pinnedReport.dimensions.model.sentinels.unknown, pinnedReport.dimensions.speed.sentinels.mixed], [3, 1],
    "the sentinels stay catalog members whose shares are reported");
  const compiledReport = unseenTokenReport(rows, { day: DAY, catalog: compiled });
  assert.deepEqual(listed(compiledReport, "model"), ["Synthetic-KM-Ops-Model", "synthetic-km-ops-model"]);
  assert.deepEqual([listed(compiledReport, "plan"), listed(compiledReport, "speed"), listed(compiledReport, "tier")],
    [["synthetic-km-ops-plan"], ["synthetic-km-ops-speed"], ["synthetic-km-ops-tier"]]);
  // The compiled wire vocabulary for speed and tier stays even when a manifest's tables omit a token.
  const narrow = clone(frozenManifest2);
  narrow.speeds = [];
  narrow.tiers = [];
  const narrowCatalog = manifestTokenCatalog(narrow);
  assert.deepEqual([sorted(narrowCatalog.speed), sorted(narrowCatalog.tier)], [sorted(compiled.speed), sorted(compiled.tier)]);
  // The sentinels come from the compiled catalog: one without them adds none
  // to a manifest that does not name them itself.
  narrow.plans = narrow.plans.filter((plan) => !UNSEEN_TOKEN_SENTINELS.includes(plan.id));
  const plain = { ...compiled, model: new Set(["gpt-5.5"]), plan: new Set(["pro"]) };
  const unsentinelled = manifestTokenCatalog(narrow, { compiled: plain });
  assert.deepEqual([unsentinelled.model.has("unknown"), unsentinelled.plan.has("unknown")], [false, false]);
  assert.deepEqual([narrowCatalog.model.has("unknown"), manifestTokenCatalog(narrow).plan.has("unknown")], [true, true]);
});

test("P1: a manifest the probe cannot read, or version 1 (the compiled catalog under D2), is UNSEEN_TOKEN_PROBE_CATALOG_INVALID", () => {
  const edits = {
    "not an object": () => null,
    "an array": () => [],
    "version 1": (manifest) => { manifest.version = 1; },
    "version 0": (manifest) => { manifest.version = 0; },
    "a string version": (manifest) => { manifest.version = "2"; },
    "a fractional version": (manifest) => { manifest.version = 2.5; },
    "no compat": (manifest) => { delete manifest.compat; },
    "an empty catalog version": (manifest) => { manifest.compat.catalogVersion = ""; },
    "models not a list": (manifest) => { manifest.models = {}; },
    "a model without an id": (manifest) => { delete manifest.models[0].id; },
    "a numeric model id": (manifest) => { manifest.models[0].id = 7; },
    "no plans": (manifest) => { delete manifest.plans; },
    "a speed without a token": (manifest) => { manifest.speeds.push({}); },
    "an empty tier token": (manifest) => { manifest.tiers.push({ priceProvider: "openai", token: "" }); },
  };
  for (const [name, edit] of Object.entries(edits)) {
    const manifest = clone(frozenManifest2);
    const edited = edit(manifest);
    assert.throws(() => manifestTokenCatalog(edited === undefined ? manifest : edited),
      isCode("UNSEEN_TOKEN_PROBE_CATALOG_INVALID"), name);
  }
  assert.throws(() => manifestTokenCatalog(frozenManifest2, { compiled: { version: "x", manifestVersion: 1 } }),
    isCode("UNSEEN_TOKEN_PROBE_CATALOG_INVALID"), "a compiled catalog without its sets");
});

test("P2: the report requires catalogManifestVersion: there is no default", async () => {
  const compiled = bundledTokenCatalog();
  assert.equal(compiled.manifestVersion, 1, "the bundled catalog is manifest version 1 under D2");
  assert.equal(assertTokenCatalog(compiled), compiled);
  assert.equal(unseenTokenReport(SAMPLE_ROWS, { day: DAY }).catalogManifestVersion, 1);
  for (const manifestVersion of [undefined, null, 0, -1, 1.5, "1", Number.MAX_SAFE_INTEGER + 1]) {
    const catalog = { ...compiled, manifestVersion };
    if (manifestVersion === undefined) delete catalog.manifestVersion;
    assert.throws(() => unseenTokenReport(SAMPLE_ROWS, { day: DAY, catalog }), isCode("UNSEEN_TOKEN_PROBE_CATALOG_INVALID"),
      String(manifestVersion));
  }
  for (const broken of [null, { ...compiled, version: "" }, { ...compiled, model: ["gpt-5.5"] },
    { ...compiled, tier: new Set([7]) }]) {
    assert.throws(() => unseenTokenReport(SAMPLE_ROWS, { day: DAY, catalog: broken }), isCode("UNSEEN_TOKEN_PROBE_CATALOG_INVALID"));
  }
  // The catalog is checked before the read: a refused catalog reads nothing.
  const statements = [];
  const client = { query: async (text) => { statements.push(text); return { rows: [] }; } };
  await assert.rejects(runUnseenTokenProbe(client, { schema: "synthetic_schema", day: DAY,
    catalog: { ...compiled, manifestVersion: 0 } }), isCode("UNSEEN_TOKEN_PROBE_CATALOG_INVALID"));
  assert.deepEqual(statements, []);
  // Every report line carries the manifest version it compared against.
  const line = JSON.parse(JSON.stringify(await runUnseenTokenProbe(client, { schema: "synthetic_schema", day: DAY,
    catalog: manifestTokenCatalog(frozenManifest2) })));
  assert.deepEqual([line.catalogManifestVersion, line.catalogVersion, line.verdict], [2, frozenManifest2.compat.catalogVersion,
    "clear"]);
  assert.deepEqual(Object.keys(line), ["schema", "day", "catalogVersion", "catalogManifestVersion", "listing", "dimensions",
    "unseenTotal", "verdict"]);
});

test("the one read is read-only and, when bounded, sets its own statement and lock timeouts right after BEGIN", async () => {
  const run = async (options) => {
    const statements = [];
    const client = { query: async (text) => { statements.push(text.split("\n")[0]); return { rows: [] }; } };
    await readDayTokenCounts(client, { schema: "synthetic_schema", day: DAY, ...options });
    return statements;
  };
  assert.deepEqual(await run({}), ["BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY",
    "SELECT source.dimension, dictionary.value AS token, count(*)::bigint AS records", "COMMIT"]);
  assert.deepEqual(await run({ statementTimeoutMilliseconds: 120_000, lockTimeoutMilliseconds: 500 }), [
    "BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY", "SET LOCAL statement_timeout = 120000",
    "SET LOCAL lock_timeout = 500", "SELECT source.dimension, dictionary.value AS token, count(*)::bigint AS records", "COMMIT"]);
  for (const bound of [0, -1, 1.5, "500", UNSEEN_TOKEN_PROBE_MAX_TIMEOUT_MILLISECONDS + 1, Number.NaN]) {
    for (const key of ["statementTimeoutMilliseconds", "lockTimeoutMilliseconds"]) {
      const statements = [];
      const client = { query: async (text) => { statements.push(text); return { rows: [] }; } };
      await assert.rejects(readDayTokenCounts(client, { schema: "synthetic_schema", day: DAY, [key]: bound }),
        isCode("UNSEEN_TOKEN_PROBE_TIMEOUT_INVALID"), `${key}=${String(bound)}`);
      assert.deepEqual(statements, [], "refused before BEGIN");
    }
  }
  // A failed read rolls back and rethrows the driver error untouched for the caller to classify.
  const statements = [];
  const failing = { query: async (text) => {
    statements.push(text.split("\n")[0]);
    if (text.startsWith("SELECT")) throw Object.assign(new Error("synthetic"), { code: "57014" });
    return { rows: [] };
  } };
  await assert.rejects(readDayTokenCounts(failing, { schema: "synthetic_schema", day: DAY, statementTimeoutMilliseconds: 5 }),
    (error) => error?.code === "57014");
  assert.equal(statements.at(-1), "ROLLBACK");
});

// The basename guard (P3). Bundles go under the ignored dist/ directory so
// their external packages resolve from this directory's node_modules.
const CLOUD_RUN = dirname(fileURLToPath(import.meta.url));
const scratch = [];
after(async () => { for (const path of scratch) await rm(path, { recursive: true, force: true }); });

/** Bundle `contents` (an entry importing this directory's modules), or the probe file itself when null, as `name`. */
async function bundle(name, contents) {
  await mkdir(join(CLOUD_RUN, "dist"), { recursive: true });
  const directory = await mkdtemp(join(CLOUD_RUN, "dist", ".unseen-token-probe-p3-"));
  scratch.push(directory);
  const outfile = join(directory, name);
  const { build } = createRequire(join(CLOUD_RUN, "package.json"))("esbuild");
  await build({ ...(contents === null ? { entryPoints: [PROBE] }
    : { stdin: { resolveDir: CLOUD_RUN, sourcefile: "other-entry-source.mjs", loader: "js", contents } }),
  bundle: true, platform: "node", format: "esm", target: "node22", outfile, logLevel: "silent",
  external: ["@google-cloud/cloud-sql-connector", "google-auth-library", "jsonc-parser", "pg"] });
  return outfile;
}

test("P3: importing the module from another entry does not run its CLI", { timeout: 120_000 }, async () => {
  assert.equal(UNSEEN_TOKEN_PROBE_MODULE, "unseen-token-probe.mjs");
  const run = (file, argv) => spawnSync(process.execPath, [file, ...argv], { encoding: "utf8", env: { PATH: "" }, timeout: 30_000 });
  // Natively: a process that imports it runs nothing of it.
  const imported = spawnSync(process.execPath, ["--input-type=module", "-e",
    `await import(${JSON.stringify(pathToFileURL(PROBE).href)}); process.stdout.write("imported\\n");`, "--", "--force"],
  { encoding: "utf8", env: { PATH: "" }, timeout: 30_000 });
  assert.equal(imported.status, 0, imported.stderr);
  assert.deepEqual([imported.stdout, imported.stderr], ["imported\n", ""]);
  // Bundled into another entry, import.meta.url is that entry's file: the basename guard alone stops the probe's CLI.
  const other = await bundle("other-entry.mjs", "import { UNSEEN_TOKEN_PROBE_SCHEMA } from \"./unseen-token-probe.mjs\";\n"
    + "process.stdout.write(`other-entry ${UNSEEN_TOKEN_PROBE_SCHEMA}\\n`);\n");
  for (const argv of [["--schema=synthetic_schema", "--force"], ["--schema=synthetic_schema"], []]) {
    const result = run(other, argv);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual([result.stdout, result.stderr], [`other-entry ${UNSEEN_TOKEN_PROBE_SCHEMA}\n`, ""], JSON.stringify(argv));
  }
  // Under its own basename the bundle is the probe itself, and its CLI runs.
  const own = await bundle(UNSEEN_TOKEN_PROBE_MODULE, null);
  const usage = run(own, ["--schema=synthetic_schema", "--force"]);
  assert.equal(usage.status, 2);
  assert.deepEqual(JSON.parse(usage.stderr), { schema: UNSEEN_TOKEN_PROBE_SCHEMA, status: "failed",
    code: "UNSEEN_TOKEN_PROBE_ARGUMENT_INVALID" });
});
