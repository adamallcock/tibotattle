import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { readFileSync, readdirSync, rmSync } from "node:fs";
import { EventEmitter, once } from "node:events";
import { PassThrough } from "node:stream";
import { chmod, cp, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "jsonc-parser";
import { inspectMigrationPrefix, main, observeMigrationPrefix, rehearseRemoteSyntax, runMigrationRehearsal, runMigrationRehearsalProcess, LOCAL_SCALE_PROFILE, observeRehearsalScratch, padSyntheticRehearsal } from "./rehearse-release-migrations.mjs";

const workerRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const sha = value => createHash("sha256").update(value).digest("hex");
async function prefix(primary = 42, ledger = 1, root = workerRoot) {
  const migrations = {};
  for (const [binding, dir, count] of [["USAGE_MONITOR_DB", "migrations", primary], ["DELETION_LEDGER", "deletion-ledger-migrations", ledger]]) {
    const names = (await readdir(join(root, dir))).sort().slice(0, count);
    migrations[binding] = await Promise.all(names.map(async name => ({ name, sha256: sha(await readFile(join(root, dir, name))) })));
  }
  return { schemaVersion: "release-migration-prefix-v1", observedAt: "2026-09-08T12:00:00.000Z", environment: "reviewed-snapshot", migrations };
}
const target = { schemaVersion: 1, purpose: "release-migration-rehearsal", databases: {
  USAGE_MONITOR_DB: { database_name: "tibotattle-rehearsal-primary", database_id: "12345678-1111-1111-1111-123456789abc" },
  DELETION_LEDGER: { database_name: "tibotattle-rehearsal-ledger", database_id: "12345678-2222-2222-2222-123456789abc" },
} };
const confirm = "APPLY_SYNTHETIC_MIGRATIONS_TO_DISPOSABLE_D1";
const response = results => ({ status: 0, stdout: JSON.stringify([{ success: true, results }]) });
const importResponse = () => ({ status: 0, stdout: JSON.stringify([{ success: true, results: [], finalBookmark: "synthetic-bookmark", meta: { duration: 1 } }]) });

test("exact supplied prefix admits pending hashes but never claims live lineage or production readiness", async () => {
  const result = await inspectMigrationPrefix({ prefix: await prefix() });
  assert.equal(result.freshness, "supplied-snapshot-not-live");
  assert.equal(result.migrations.USAGE_MONITOR_DB.pending[0].name, "0043_analytical_input_fencing.sql");
  assert.match(result.migrationDigest, /^[0-9a-f]{64}$/);
});

test("prefix admission rejects gaps, reorders, old schema, unknown fields, and changed migration bytes", async () => {
  for (const mutate of [p => p.migrations.USAGE_MONITOR_DB.splice(3, 1), p => p.migrations.USAGE_MONITOR_DB.reverse(),
    p => { p.migrations.USAGE_MONITOR_DB[0].sha256 = "f".repeat(64); }, p => { p.secret = "never-echo"; },
    p => { p.migrations.USAGE_MONITOR_DB = p.migrations.USAGE_MONITOR_DB.slice(0, 30); }]) {
    const p = await prefix(); mutate(p);
    await assert.rejects(inspectMigrationPrefix({ prefix: p }), /MIGRATION_PREFIX_/);
  }
});

test("read-only observation uses fixed ledger SELECT for both exact environments and excludes payloads", async () => {
  const p = await prefix(), calls = [];
  const observed = await observeMigrationPrefix({ environment: "production", spawn: (_command, args) => {
    calls.push(args);
    assert.deepEqual(args.slice(0, 2), ["d1", "execute"]);
    assert.equal(args[args.indexOf("--command") + 1], "SELECT name FROM d1_migrations ORDER BY id;");
    assert.equal(args[args.indexOf("--env") + 1], "production");
    return response(p.migrations[args[2]].map(({ name }) => ({ name })));
  } });
  assert.equal(calls.length, 2);
  assert.equal(observed.environment, "production");
  assert.deepEqual(observed.migrations, p.migrations);
});

test("observation refuses unknown environment, ledger drift, bad responses and redacts raw errors", async () => {
  await assert.rejects(observeMigrationPrefix({ environment: "preview", spawn: () => assert.fail("must not run") }), /ENVIRONMENT_INVALID/);
  for (const spawn of [() => response([{ name: "unknown.sql" }]), () => ({ status: 0, stdout: "private-output" }),
    () => ({ status: 1, stderr: "private-secret" }), () => { throw new Error("private-path"); }]) {
    await assert.rejects(observeMigrationPrefix({ environment: "staging", spawn }), error => !error.message.includes("private-") && /(?:MIGRATION|REHEARSAL)_/.test(error.message));
  }
});

test("real populated SQLite upgrades 0042 onward preserve every retained row through interruptions and no-op replay", async () => {
  const result = await runMigrationRehearsal({ prefix: await prefix(), accounts: 7, events: 201 });
  assert.equal(result.ok, true);
  assert.equal(result.productionReadiness, false);
  assert.equal(result.receipts.USAGE_MONITOR_DB.preserved.participants.count, 7);
  assert.equal(result.receipts.USAGE_MONITOR_DB.preserved.telemetry_v1_records.count, 201);
  assert.equal(result.receipts.USAGE_MONITOR_DB.preserved.telemetry_records.count, 201);
  assert.equal(result.receipts.USAGE_MONITOR_DB.preserved.telemetry_v1_device_consents.count, 7);
  assert.equal(result.receipts.USAGE_MONITOR_DB.preserved.identity_reenrollment_cooldowns.count, 7);
  assert.equal(result.receipts.DELETION_LEDGER.preserved.deletion_tombstones.count, 7);
  assert.equal(result.receipts.USAGE_MONITOR_DB.replayWrites, 0);
  assert.equal(result.receipts.DELETION_LEDGER.replayWrites, 0);
  assert.equal(result.remoteSyntax, "not-exercised");
});

test("modern minimum prefix 0031 is covered without relaxing native SQLite triggers", async () => {
  const result = await runMigrationRehearsal({ prefix: await prefix(31, 1), accounts: 2, events: 4 });
  assert.equal(result.ok, true);
  assert.equal(result.receipts.USAGE_MONITOR_DB.preserved.device_credentials.count, 2);
});

test("1000 synthetic accounts with heavy-account skew qualify latest forward migrations within stated ceilings", async () => {
  const result = await runMigrationRehearsal({ prefix: await prefix(53, 2), accounts: 1000, events: 10_000 });
  assert.equal(result.receipts.USAGE_MONITOR_DB.preserved.participants.count, 1000);
  assert.equal(result.receipts.USAGE_MONITOR_DB.preserved.telemetry_v1_records.count, 10_000);
  assert.equal(result.receipts.DELETION_LEDGER.preserved.identity_reenrollment_cooldowns.count, 1000);
  assert.ok(result.peakRssBytes < result.limits.maxRssBytes);
});

test("invalid and exceeded resource ceilings never produce a completed receipt", async () => {
  const p = await prefix();
  for (const options of [{ accounts: 1 }, { events: 1_000_001 }, { maxDurationMs: 600_001 }, { maxRssBytes: 2 ** 32 }]) {
    await assert.rejects(runMigrationRehearsal({ prefix: p, ...options }), /REHEARSAL_LIMITS_INVALID/);
  }
  await assert.rejects(runMigrationRehearsal({ prefix: p, accounts: 2, events: 2, maxDatabaseBytes: 1 }), /RESOURCE_CEILING_EXCEEDED/);
});

test("destructive pending SQL is detected by populated preservation assertions", async () => {
  const dir = await mkdtemp(join(tmpdir(), "rehearsal-negative-"));
  try {
    await cp(join(workerRoot, "migrations"), join(dir, "migrations"), { recursive: true });
    await cp(join(workerRoot, "deletion-ledger-migrations"), join(dir, "deletion-ledger-migrations"), { recursive: true });
    const names = (await readdir(join(dir, "migrations"))).sort(), last = join(dir, "migrations", names.at(-1));
    await writeFile(last, `${await readFile(last, "utf8")}\nDELETE FROM telemetry_v1_records;\n`);
    await assert.rejects(runMigrationRehearsal({ workerRoot: dir, prefix: await prefix(53, 2, dir), accounts: 2, events: 4 }), /PRESERVATION_FAILED/);
  } finally { await rm(dir, { recursive: true }); }
});

test("reopened forward connection reapplies page ceiling before a growing pending migration", async () => {
  const dir = await mkdtemp(join(tmpdir(), "rehearsal-page-ceiling-"));
  try {
    await cp(join(workerRoot, "migrations"), join(dir, "migrations"), { recursive: true });
    await cp(join(workerRoot, "deletion-ledger-migrations"), join(dir, "deletion-ledger-migrations"), { recursive: true });
    const names = (await readdir(join(dir, "migrations"))).sort(), last = join(dir, "migrations", names.at(-1));
    // Migration 0063 adds source-fence schema pages, so preserve the original
    // 400 KB growth while giving this synthetic fixture a tightly bounded
    // 2.25 MiB ceiling (576 SQLite pages at the default 4 KiB page size).
    await writeFile(last, `${await readFile(last, "utf8")}\nCREATE TABLE rehearsal_page_ceiling (ceiling INTEGER CHECK (ceiling <= 576), payload BLOB);\nINSERT INTO rehearsal_page_ceiling SELECT max_page_count, zeroblob(400000) FROM pragma_max_page_count;\n`);
    const result = await runMigrationRehearsal({ workerRoot: dir, prefix: await prefix(55, 2, dir), accounts: 2, events: 4,
      maxDatabaseBytes: 2.25 * 1024 * 1024 });
    assert.equal(result.ok, true);
    assert.ok(result.receipts.USAGE_MONITOR_DB.databaseBytes <= 2.25 * 1024 * 1024);
  } finally { await rm(dir, { recursive: true }); }
});

test("remote mode requires separate confirmation before any subprocess", async () => {
  await assert.rejects(rehearseRemoteSyntax({ prefix: await prefix(), target, spawn: () => assert.fail("must not run") }), /CONFIRMATION_REQUIRED/);
});

test("remote syntax refuses all configured database identities including production and staging", async () => {
  for (const file of ["wrangler.jsonc", "wrangler.dogfood.jsonc"]) {
    const config = parse(await readFile(join(workerRoot, file), "utf8"));
    for (const environment of [config, ...Object.values(config.env ?? {})]) for (const db of environment.d1_databases ?? []) {
    const bad = structuredClone(target); bad.databases.USAGE_MONITOR_DB.database_id = db.database_id;
    await assert.rejects(rehearseRemoteSyntax({ prefix: await prefix(), target: bad, confirmation: confirm,
      spawn: () => assert.fail("must not run") }), /TARGET_FORBIDDEN/);
    }
  }
});

test("occupied disposable target refuses before mutation, malformed response also refuses", async () => {
  for (const value of [response([{ n: 1 }]), { status: 0, stdout: "[]" }]) {
    const calls = [];
    await assert.rejects(rehearseRemoteSyntax({ prefix: await prefix(), target, confirmation: confirm,
      spawn: (_cmd, args) => { calls.push(args); return value; } }), /(?:TARGET_NOT_EMPTY|RESULT_INVALID)/);
    assert.ok(calls.every(args => args[1] === "execute" && args.includes("--command") && !args.includes("--file")));
  }
});

test("remote syntax uses only isolated config and generated synthetic SQL, validates ledgers and counts", async () => {
  const p = await prefix(53, 2), final = await prefix(Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER), calls = [];
  const result = await rehearseRemoteSyntax({ prefix: p, target, confirmation: confirm, spawn: (_cmd, args) => {
    calls.push(args);
    assert.ok(args.includes("--config")); assert.ok(args.includes("--remote")); assert.ok(!args.includes("--env"));
    if (args[1] === "migrations") return { status: 0, stdout: "applied" };
    const sql = args[args.indexOf("--command") + 1];
    if (sql?.includes("sqlite_master")) return response([{ n: 0 }]);
    if (sql?.includes("d1_migrations")) return response(final.migrations[args[2]].map(({ name }) => ({ name })));
    if (sql?.includes("COUNT(*)")) return response([args[2] === "USAGE_MONITOR_DB"
      ? { participants: 2, device_credentials: 2, telemetry_v1_device_consents: 2, telemetry_v1_records: 20, telemetry_records: 20, identity_reenrollment_cooldowns: 2 }
      : { deletion_tombstones: 2, identity_reenrollment_cooldowns: 2 }]);
    assert.ok(args.includes("--file")); return importResponse();
  } });
  assert.equal(result.ok, true); assert.equal(result.productionReadiness, false);
  assert.equal(calls.filter(args => args[1] === "migrations").length, 4);
});

test("ambiguous remote mutation is not blindly retried and raw output is never propagated", async () => {
  let writes = 0;
  await assert.rejects(rehearseRemoteSyntax({ prefix: await prefix(), target, confirmation: confirm, spawn: (_cmd, args) => {
    if (args[1] !== "migrations") return response([{ n: 0 }]);
    writes++; return { status: 1, stderr: "private-value" };
  } }), /REMOTE_REHEARSAL_OUTCOME_UNCERTAIN/);
  assert.equal(writes, 1);
});

test("CLI rejects mixed modes, duplicate flags and implicit remote operation", async () => {
  for (const args of [["local", "--remote", "yes"], ["local", "--prefix", "x", "--prefix", "y"],
    ["observe-prefix", "--target", "anything"], ["remote-syntax"]]) await assert.rejects(main(args), /USAGE_INVALID/);
});

test("CLI containment runs actual exact-node worker and returns only bound completed proof", async () => {
  const result = await runMigrationRehearsalProcess({ prefix: await prefix(53, 2), accounts: 2, events: 20 });
  assert.equal(result.ok, true);
  assert.equal(result.containment.processGroup, true);
  assert.equal(result.containment.terminationConfirmed, true);
});

test("outer watchdog terminates an actually stuck subprocess group, even when SIGTERM is ignored", async () => {
  // Node startup can exceed the entire watchdog interval on a busy machine.
  // Arm the real detached fixture before exposing it to the 100 ms timer.
  const child = spawn(process.execPath, ["-e", `
    process.on("SIGTERM", () => {});
    process.on("disconnect", () => process.exit(1));
    setInterval(() => {}, 1000);
    process.send("ready");
  `], {
    cwd: workerRoot, detached: true, stdio: ["pipe", "pipe", "pipe", "ipc"],
    env: { PATH: process.env.PATH, TMPDIR: tmpdir(), NODE_NO_WARNINGS: "1" },
  });
  const closed = new Promise(resolveClose => child.once("close", (_code, signal) => resolveClose(signal)));
  try {
    const [ready] = await once(child, "message", { signal: AbortSignal.timeout(5000) });
    assert.equal(ready, "ready");
    const signals = [];
    await assert.rejects(runMigrationRehearsalProcess({ prefix: await prefix(), accounts: 2, events: 20, timeoutMs: 100,
      signal: (pid, name) => { signals.push(name); process.kill(-pid, name); },
      spawn: (_node, _args, options) => {
        assert.equal(options.detached, true);
        return child;
      },
    }), /REHEARSAL_PROCESS_TIMEOUT/);
    assert.deepEqual(signals, ["SIGTERM", "SIGKILL"]);
    assert.equal(await closed, "SIGKILL");
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await closed;
  }
});

test("watchdog rejects malformed worker output and never propagates raw stderr", async () => {
  await assert.rejects(runMigrationRehearsalProcess({ prefix: await prefix(),
    spawn: (_node, _args, options) => spawn(process.execPath, ["-e", "process.stdout.write('not-json');process.stderr.write('private-canary');"], options),
  }), error => error.message === "REHEARSAL_PROCESS_RESULT_INVALID");
});

test("parent rejects well-shaped receipts with changed pending bytes, fixture, limits or runtime", async () => {
  const p = await prefix(53, 2), valid = await runMigrationRehearsal({ prefix: p, accounts: 2, events: 20 });
  for (const mutate of [value => { value.migrationDigest = "f".repeat(64); },
    value => { value.limits.maxRssBytes *= 2; }, value => { value.limits.maxDurationMs += 1; },
    value => { value.fixture.eventsPerTelemetryTable += 1; }, value => { value.runtime.sqlite = "unreviewed"; },
    value => { value.migrations.USAGE_MONITOR_DB.pending[0].sha256 = "e".repeat(64); },
    value => { value.receipts.USAGE_MONITOR_DB.preserved.telemetry_records.count = 0; },
    value => { value.receipts.USAGE_MONITOR_DB.steps[0].sha256 = "d".repeat(64); },
    value => { value.receipts.USAGE_MONITOR_DB.preserved.privatePayload = { count: 0, sha256: "a".repeat(64) }; }]) {
    const bad = structuredClone(valid); mutate(bad);
    const encoded = Buffer.from(JSON.stringify(bad)).toString("base64");
    await assert.rejects(runMigrationRehearsalProcess({ prefix: p, accounts: 2, events: 20,
      spawn: (_node, _args, options) => spawn(process.execPath, ["-e", `process.stdout.write(Buffer.from('${encoded}','base64'));`], options),
    }), /REHEARSAL_PROCESS_RESULT_INVALID/);
  }
});

test("outer RSS ceiling stops an executing process and confirms termination", async () => {
  await assert.rejects(runMigrationRehearsalProcess({ prefix: await prefix(), memory: () => 2 ** 31,
    spawn: (_node, _args, options) => spawn(process.execPath, ["-e", "setInterval(()=>{},1000);"], options),
  }), /REHEARSAL_PROCESS_MEMORY_EXCEEDED/);
});

test("unconfirmed termination preserves the owned temporary database instead of claiming cleanup", async () => {
  let directory;
  try {
    await assert.rejects(runMigrationRehearsalProcess({ prefix: await prefix(), timeoutMs: 20, terminationGraceMs: 30, signal: () => {},
      spawn: () => {
        const child = new EventEmitter(); child.pid = 999999999;
        child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.stdin = new PassThrough();
        child.stdin.on("data", input => { directory = JSON.parse(input.toString()).temporaryDirectory; });
        return child;
      },
    }), /REHEARSAL_TERMINATION_UNCONFIRMED/);
    assert.deepEqual(await readdir(directory), []);
  } finally { if (directory) await rm(directory, { recursive: true }); }
});


test("only exact pending 0058 at the observed 0056/two-ledger predecessor admits import", async () => {
  for (const [name, p] of [["0057_accountless_enrollment_ledger.sql", await prefix(56, 2)],
    ["0058_accountless_upload_ownership.sql", await prefix(55, 2)], ["0058_accountless_upload_ownership.sql", await prefix(58, 2)]]) {
    await assert.rejects(rehearseRemoteSyntax({ prefix: p, target, confirmation: confirm, importMigration: name,
      spawn: () => assert.fail("must refuse before any subprocess") }), /IMPORT_INVALID/);
  }
});

function syntheticRemote({ corrupt = false, badOutput = null } = {}) {
  const databases = Object.fromEntries(Object.keys(target.databases).map(binding => [binding, new DatabaseSync(":memory:")]));
  for (const db of Object.values(databases)) db.exec("PRAGMA foreign_keys=ON;");
  const imported = [], applied = [], directories = new Set();
  return { imported, applied, close: () => { Object.values(databases).forEach(db => db.close()); for (const dir of directories) rmSync(dir, { recursive: true, force: true }); },
    spawn: (_cmd, args) => {
      const db = databases[args[2] === "apply" ? args[3] : args[2]];
      const configPath = args[args.indexOf("--config") + 1]; directories.add(dirname(configPath));
      const config = JSON.parse(readFileSync(configPath, "utf8"));
      if (args[1] === "migrations") {
        const binding = args[3], dir = config.d1_databases.find(row => row.binding === binding).migrations_dir;
        db.exec("CREATE TABLE IF NOT EXISTS d1_migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE NOT NULL, applied_at TEXT DEFAULT CURRENT_TIMESTAMP);");
        for (const name of readdirSync(dir).filter(name => name.endsWith(".sql")).sort()) {
          if (db.prepare("SELECT 1 FROM d1_migrations WHERE name=?").get(name)) continue;
          db.exec(`BEGIN;${readFileSync(join(dir, name), "utf8")}\nINSERT INTO d1_migrations(name) VALUES ('${name}');COMMIT;`); applied.push(name);
        }
        return { status: 0, stdout: "applied" };
      }
      if (args.includes("--file")) {
        const path = args[args.indexOf("--file") + 1], sql = readFileSync(path, "utf8");
        db.exec(`BEGIN;${sql}COMMIT;`); imported.push({ path, sql });
        if (corrupt && path.endsWith("ownership-migration-import.sql")) db.exec("UPDATE telemetry_records SET input_uncached_tokens=input_uncached_tokens+1 WHERE id=(SELECT min(id) FROM telemetry_records);");
        return badOutput === null ? { status: 0, stdout: "├ Checking if file needs uploading\n│\n├ 🌀 Uploading aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa.0123456789abcdef.sql\n│ 🌀 Uploading complete.\n\n" + importResponse().stdout } : { status: 0, stdout: badOutput };
      }
      const sql = args[args.indexOf("--command") + 1];
      const values = sql.split(";").filter(part => part.trim()).map(part => ({ success: true, results: db.prepare(part).all() }));
      return { status: 0, stdout: JSON.stringify(values) };
    } };
}

test("exact 0058 file import preserves populated synthetic predecessors and appends ledger once", async () => {
  const fake = syntheticRemote();
  try {
    const result = await rehearseRemoteSyntax({ prefix: await prefix(56, 2), target, confirmation: confirm,
      importMigration: "0058_accountless_upload_ownership.sql", spawn: fake.spawn });
    assert.equal(result.preservedRowsVerified, true); assert.equal(result.productionReadiness, false);
    assert.equal(result.importReceipts.length, 1);
    const sql = await readFile(join(workerRoot, "migrations/0058_accountless_upload_ownership.sql"), "utf8");
    const entry = fake.imported.find(row => row.path.endsWith("ownership-migration-import.sql"));
    assert.equal(entry.sql, `${sql}\nINSERT INTO d1_migrations (name) values ('0058_accountless_upload_ownership.sql');`);
    assert.equal(result.importReceipts[0].importSha256, sha(entry.sql));
    assert.ok(fake.applied.includes("0057_accountless_enrollment_ledger.sql"));
    assert.ok(fake.applied.includes("0059_accountless_upload_renewal.sql"));
    assert.ok(!fake.applied.includes("0058_accountless_upload_ownership.sql"));
  } finally { fake.close(); }
});

test("synthetic retained-row corruption fails even when all remote counts remain correct", async () => {
  const fake = syntheticRemote({ corrupt: true });
  try { await assert.rejects(rehearseRemoteSyntax({ prefix: await prefix(56, 2), target, confirmation: confirm,
    importMigration: "0058_accountless_upload_ownership.sql", spawn: fake.spawn }), /OUTCOME_UNCERTAIN/); }
  finally { fake.close(); }
});

test("file import refuses malformed, partial, false and arbitrary progress results without retry", async () => {
  for (const badOutput of [importResponse().stdout + "junk", importResponse().stdout.slice(0, -2),
    importResponse().stdout.replace('"success":true', '"success":false'), "private-output\n" + importResponse().stdout,
    response([]).stdout]) {
    const fake = syntheticRemote({ badOutput });
    try {
      await assert.rejects(rehearseRemoteSyntax({ prefix: await prefix(56, 2), target, confirmation: confirm,
        importMigration: "0058_accountless_upload_ownership.sql", spawn: fake.spawn }), error => {
          assert.match(error.code, /OUTCOME_UNCERTAIN/);
          assert.ok(readFileSync(join(error.recoveryDirectory, "wrangler.json"), "utf8").includes("tibotattle-rehearsal"));
          assert.ok(readFileSync(join(error.recoveryDirectory, "USAGE_MONITOR_DB-seed.sql"), "utf8").includes("synthetic-rehearsal"));
          const diagnostic = JSON.parse(readFileSync(join(error.recoveryDirectory, "last-command-private.json"), "utf8"));
          assert.equal(diagnostic.stdout, badOutput); assert.equal(diagnostic.phase, "synthetic_seed"); assert.ok(diagnostic.args.includes("--file"));
          assert.equal("env" in diagnostic, false);
          return true;
        });
      assert.equal(fake.imported.length, 1);
      assert.ok(!fake.applied.includes("0057_accountless_enrollment_ledger.sql"));
    } finally { fake.close(); }
  }
});


test("fixed scale admission rejects unknown profiles, override dimensions and wrong lineage before spawning", async () => {
  const p = await prefix(56, 2);
  assert.equal(LOCAL_SCALE_PROFILE.throughMigration, "0059_accountless_upload_renewal.sql");
  const historical = await inspectMigrationPrefix({ prefix: p, throughMigration: LOCAL_SCALE_PROFILE.throughMigration });
  assert.equal(historical.migrations.USAGE_MONITOR_DB.pending.length, 3);
  assert.equal(historical.migrations.USAGE_MONITOR_DB.pending.at(-1).name, LOCAL_SCALE_PROFILE.throughMigration);
  const current = await inspectMigrationPrefix({ prefix: p });
  assert.equal(current.migrations.USAGE_MONITOR_DB.pending.at(-1).name, "0063_accountless_history_transfer_source.sql");
  assert.deepEqual(historical.migrations.DELETION_LEDGER.pending, []);
  assert.deepEqual(current.migrations.DELETION_LEDGER.pending.map(row => row.name), ["0003_storage_erasure_jobs.sql"]);
  await assert.rejects(inspectMigrationPrefix({ prefix: p, throughMigration: "0058_accountless_upload_ownership.sql" }), /REHEARSAL_TARGET_INVALID/);
  for (const options of [{ profile: "unknown" }, { profile: LOCAL_SCALE_PROFILE.name, accounts: 2 },
    { profile: LOCAL_SCALE_PROFILE.name, timeoutMs: 1 }, { profile: LOCAL_SCALE_PROFILE.name, maxDatabaseBytes: 3 * 2 ** 30 }]) {
    await assert.rejects(runMigrationRehearsalProcess({ prefix: p, ...options, spawn: () => assert.fail("must not spawn") }), /PROFILE_/);
  }
  await assert.rejects(runMigrationRehearsalProcess({ prefix: await prefix(55, 2), profile: LOCAL_SCALE_PROFILE.name,
    spawn: () => assert.fail("must not spawn") }), /SCALE_PREFIX_INVALID/);
  await assert.rejects(runMigrationRehearsalProcess({ prefix: p, maxDatabaseBytes: 2 ** 30 + 1,
    spawn: () => assert.fail("standard cap must remain") }), /LIMITS_INVALID/);
  await assert.rejects(main(["remote-syntax", "--profile", LOCAL_SCALE_PROFILE.name]), /USAGE_INVALID/);
});

test("scale disk admission refuses insufficient or unavailable space before starting a child", async () => {
  for (const sample of [{ freeBytes: LOCAL_SCALE_PROFILE.minInitialFreeBytes - 1, scratchBytes: 0 },
    { freeBytes: null, scratchBytes: 0 }, { freeBytes: 30 * 2 ** 30, scratchBytes: 1 }]) {
    await assert.rejects(runMigrationRehearsalProcess({ prefix: await prefix(56, 2), profile: LOCAL_SCALE_PROFILE.name,
      disk: () => sample, spawn: () => assert.fail("must not spawn") }), /DISK_ADMISSION_FAILED/);
  }
});

test("prepared padding preserves real fixture chains and bounded row counts without creating a large test", async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "migration-small-padding-")));
  await chmod(dir, 0o700);
  try {
    await runMigrationRehearsal({ prefix: await prefix(56, 2), accounts: 2, events: 20, temporaryDirectory: dir });
    const db = new DatabaseSync(join(dir, "USAGE_MONITOR_DB.sqlite"));
    try {
      db.exec("PRAGMA foreign_keys=ON");
      const before = db.prepare("SELECT id,participant_id,chunk_row_id,occurrence_id FROM telemetry_v1_records ORDER BY id").all();
      const baseline = db.prepare("PRAGMA page_count").get().page_count * db.prepare("PRAGMA page_size").get().page_size;
      const result = padSyntheticRehearsal(db, { targetBytes: baseline + 256 * 1024 });
      assert.equal(result.paddedRowsPerTable, 20); assert.equal(result.rowsPerTelemetryTable, 20);
      assert.equal(result.productionRepresentative, false); assert.equal(result.blocks, 1);
      assert.ok(result.baselineBytes >= result.targetBytes);
      assert.deepEqual(db.prepare("SELECT id,participant_id,chunk_row_id,occurrence_id FROM telemetry_v1_records ORDER BY id").all(), before);
      assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
      assert.equal(db.prepare("SELECT count(*) AS n FROM telemetry_records WHERE length(record_json)>26000").get().n, 20);
      assert.throws(() => padSyntheticRehearsal(db, { targetBytes: 0 }), /TARGET_INVALID/);
      assert.throws(() => padSyntheticRehearsal(db, { targetBytes: LOCAL_SCALE_PROFILE.targetBytes }), /TARGET_NOT_MET/);
    } finally { db.close(); }
    const observation = observeRehearsalScratch(dir);
    assert.ok(observation.scratchBytes > 0); assert.ok(observation.freeBytes > 0);
  } finally { await rm(dir, { recursive: true }); }
});

test("external scale scratch/free-space and combined RSS guards terminate a blocked child", async () => {
  for (const mode of ["scratch", "free", "missing", "rss"]) {
    let samples = 0;
    await assert.rejects(runMigrationRehearsalProcess({ prefix: await prefix(56, 2), profile: LOCAL_SCALE_PROFILE.name,
      disk: () => ++samples === 1 ? { scratchBytes: 0, freeBytes: 30 * 2 ** 30 }
        : mode === "missing" ? null : { scratchBytes: mode === "scratch" ? LOCAL_SCALE_PROFILE.maxScratchBytes + 1 : 0,
          freeBytes: mode === "free" ? LOCAL_SCALE_PROFILE.minFreeBytes - 1 : 30 * 2 ** 30 },
      memory: () => mode === "rss" ? LOCAL_SCALE_PROFILE.maxRssBytes - 1 : 1024,
      spawn: (_node, _args, options) => spawn(process.execPath, ["-e", "setInterval(()=>{},1000);"], options),
    }), error => {
      assert.match(error.code, mode === "rss" ? /MEMORY_EXCEEDED/ : /DISK_/);
      assert.equal(error.scaleEvidence.terminationConfirmed, true);
      assert.equal(error.scaleEvidence.profile, LOCAL_SCALE_PROFILE.name);
      if (mode === "scratch") assert.ok(error.scaleEvidence.peakScratchBytes > LOCAL_SCALE_PROFILE.maxScratchBytes);
      return true;
    });
  }
});

test("scale keeps metrics and scratch when termination cannot be confirmed", async () => {
  let directory, sample = 0;
  try {
    await assert.rejects(runMigrationRehearsalProcess({ prefix: await prefix(56, 2), profile: LOCAL_SCALE_PROFILE.name,
      disk: () => ({ scratchBytes: ++sample === 1 ? 0 : LOCAL_SCALE_PROFILE.maxScratchBytes + 1, freeBytes: 30 * 2 ** 30 }),
      memory: () => 1024, terminationGraceMs: 30, signal: () => {},
      spawn: () => {
        const child = new EventEmitter(); child.pid = 999999999; child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.stdin = new PassThrough();
        child.stdin.on("data", bytes => { directory = JSON.parse(bytes).temporaryDirectory; }); return child;
      },
    }), error => error.code === "REHEARSAL_TERMINATION_UNCONFIRMED" && error.scaleEvidence.terminationConfirmed === false);
    assert.deepEqual(await readdir(directory), []);
  } finally { if (directory) await rm(directory, { recursive: true }); }
});

test("scale rejects malformed phase evidence and retains the last valid phase on failure", async () => {
  let ownedDirectory;
  await assert.rejects(runMigrationRehearsalProcess({ prefix: await prefix(56, 2), profile: LOCAL_SCALE_PROFILE.name,
    memory: () => 1024, disk: () => ({ scratchBytes: 0, freeBytes: 30 * 2 ** 30 }),
    spawn: (_node, _args, options) => {
      const script = `const fs=require('node:fs');let input='';process.stdin.on('data',b=>input+=b);process.stdin.on('end',()=>{
        const dir=JSON.parse(input).temporaryDirectory;
        fs.writeFileSync(dir+'/progress.json',JSON.stringify({sequence:1,phase:'migration',migration:'0058_accountless_upload_ownership.sql',pass:'forward',state:'started',elapsedMs:1}));
        setTimeout(()=>fs.writeFileSync(dir+'/progress.json',JSON.stringify({sequence:2,phase:'unknown',migration:null,pass:null,state:'started',elapsedMs:2})),700);
        setInterval(()=>{},1000);
      });`;
      const child = spawn(process.execPath, ["-e", script], options);
      const originalEnd = child.stdin.end.bind(child.stdin);
      child.stdin.end = bytes => { ownedDirectory = JSON.parse(bytes).temporaryDirectory; return originalEnd(bytes); };
      return child;
    },
  }), error => {
    assert.equal(error.code, "REHEARSAL_PROCESS_DISK_UNAVAILABLE");
    assert.equal(error.scaleEvidence.lastProgress.migration, "0058_accountless_upload_ownership.sql");
    assert.equal(error.scaleEvidence.lastProgress.pass, "forward");
    assert.equal(error.scaleEvidence.terminationConfirmed, true);
    assert.ok(error.scaleEvidence.sampledPeakRssBytes > 0);
    assert.equal(error.scaleEvidence.rssScope, "parent-and-child");
    return true;
  });
  await assert.rejects(readdir(ownedDirectory), { code: "ENOENT" });
});


test("scale retains only allowlisted closed child failures, never raw or malformed stderr", async () => {
  for (const [stderr, expected] of [
    [JSON.stringify({ok:false,code:"REHEARSAL_RESOURCE_CEILING_EXCEEDED"}), "REHEARSAL_RESOURCE_CEILING_EXCEEDED"],
    [JSON.stringify({ok:false,code:"REHEARSAL_LOCAL_SQL_FAILED"}), "REHEARSAL_LOCAL_SQL_FAILED"],
    ["private-source-text", null],
    [JSON.stringify({ok:false,code:"REHEARSAL_LOCAL_SQL_FAILED",details:"private-source-text"}), null],
    [JSON.stringify({ok:false,code:"REHEARSAL_PRIVATE_SOURCE_TEXT"}), null],
  ]) {
    await assert.rejects(runMigrationRehearsalProcess({prefix:await prefix(56,2),profile:LOCAL_SCALE_PROFILE.name,
      disk:()=>({scratchBytes:0,freeBytes:30*2**30}),memory:()=>1024,
      spawn:(_node,_args,options)=>spawn(process.execPath,["-e",`process.stdin.resume();process.stdin.on('end',()=>{process.stderr.write(${JSON.stringify(stderr)});process.exitCode=1;});`],options),
    }),error=>{
      assert.equal(error.code,"REHEARSAL_PROCESS_FAILED");
      assert.equal(error.scaleEvidence.childFailureCode,expected);
      assert.equal(JSON.stringify(error.scaleEvidence).includes("private-source-text"),false);
      return true;
    });
  }
});
