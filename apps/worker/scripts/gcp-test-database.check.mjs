#!/usr/bin/env node

// scripts/gcp-test-database.mjs applies the shared runtime-grant policy
// (cloud-run/postgres-runtime-grants.mjs) with its read-back. Before this
// change it granted only insert_telemetry_v1_contribution, the gap the
// 2026-10-01 live edge write tier found in the fast-path routine. An injected
// client records every statement; no database, connector or credential is used.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cp, mkdtemp, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  functionSignature,
  OPERATOR_ONLY_PRIMARY_FUNCTIONS,
  RUNTIME_PRIMARY_FUNCTIONS,
} from "../cloud-run/postgres-runtime-grants.mjs";
import {
  databaseConfig,
  ensureSchema,
  GCP_TEST_DATABASE_GRANT_CODE_PREFIX,
  grantRuntimePrivileges,
  inspectRuntimePrivileges,
  JobError,
} from "./gcp-test-database.mjs";

const SCRIPTS_ROOT = dirname(fileURLToPath(import.meta.url));

test("the GCP qualification context checks both migration series and refuses stale or future tails", async () => {
  const root = await mkdtemp(join(tmpdir(), "gcp-test-context-check-"));
  const builder = join(SCRIPTS_ROOT, "gcp-test-build-context.mjs");
  const sourceMigrations = join(SCRIPTS_ROOT, "../postgres/migrations/primary");
  const invoke = (script, args) => spawnSync(process.execPath, [script, ...args], {
    encoding: "utf8", timeout: 15_000,
  });
  try {
    const output = join(root, "context");
    const built = invoke(builder, [`--output=${output}`]);
    assert.equal(built.status, 0, built.stderr);
    const receipt = JSON.parse(built.stdout);
    assert.equal(receipt.status, "ok");
    assert.equal(receipt.primaryMigrations, 82);
    const migrationRoot = join(output, "apps/worker/postgres/migrations");
    assert.deepEqual(await readdir(migrationRoot), ["primary"]);
    const names = (await readdir(sourceMigrations)).sort();
    assert.equal(names.length, 82);
    assert.equal(names.at(-1), "0082_telemetry_v12_day_registrations.sql");
    assert.deepEqual((await readdir(join(migrationRoot, "primary"))).sort(), names);
    for (const name of names) {
      assert.deepEqual(await readFile(join(migrationRoot, "primary", name)),
        await readFile(join(sourceMigrations, name)), `${name} is copied without modification`);
    }
    assert.equal(receipt.catalogMigrations, 7);
    const catalogRoot = join(output, "apps/worker/postgres/catalog-migrations");
    const sourceCatalog = join(SCRIPTS_ROOT, "../postgres/catalog-migrations/primary");
    const catalogNames = (await readdir(sourceCatalog)).sort();
    assert.deepEqual((await readdir(join(output, "apps/worker/postgres"))).sort(), ["catalog-migrations", "migrations"]);
    assert.deepEqual(await readdir(catalogRoot), ["primary"]);
    assert.equal(catalogNames.length, 7);
    assert.equal(catalogNames.at(-1), "0007_classification_correction_v2.sql");
    assert.deepEqual((await readdir(join(catalogRoot, "primary"))).sort(), catalogNames);
    for (const name of catalogNames) {
      assert.deepEqual(await readFile(join(catalogRoot, "primary", name)), await readFile(join(sourceCatalog, name)));
    }
    const dockerfile = await readFile(join(output, "apps/worker/gcp-test/Dockerfile"), "utf8");
    assert.ok(dockerfile.includes("COPY apps/worker/postgres/catalog-migrations ./apps/worker/postgres/catalog-migrations"));
    const copiedBuilder = join(output, "apps/worker/scripts/gcp-test-build-context.mjs");
    await cp(builder, copiedBuilder);
    const checked = invoke(copiedBuilder, ["--check"]);
    assert.equal(checked.status, 0, checked.stderr);
    assert.equal(JSON.parse(checked.stdout).sourceContentDigest, receipt.sourceContentDigest);
    const overwrite = invoke(builder, [`--output=${output}`]);
    assert.equal(overwrite.status, 1);
    assert.equal(JSON.parse(overwrite.stderr).code, "GCP_TEST_CONTEXT_OUTPUT_EXISTS");

    for (const variant of ["prefix73", "prefix79", "prefix80", "prefix81", "wrong-tail", "future83",
      "catalog-prefix", "catalog-tail", "catalog-future"]) {
      const fixture = join(root, variant);
      await cp(output, fixture, { recursive: true });
      const primary = join(fixture, "apps/worker/postgres/migrations/primary");
      const catalog = join(fixture, "apps/worker/postgres/catalog-migrations/primary");
      if (variant === "catalog-prefix") {
        await rm(join(catalog, catalogNames.at(-1)));
      } else if (variant === "catalog-tail") {
        await rename(join(catalog, catalogNames.at(-1)), join(catalog, "0007_unexpected.sql"));
      } else if (variant === "catalog-future") {
        await writeFile(join(catalog, "0008_unexpected.sql"), "SELECT 1;\n", { flag: "wx" });
      } else if (variant.startsWith("prefix")) {
        for (const name of names.slice(Number(variant.slice("prefix".length)))) {
          await rm(join(primary, name));
        }
      } else if (variant === "wrong-tail") {
        await rename(join(primary, names.at(-1)), join(primary, "0082_unexpected.sql"));
      } else {
        await writeFile(join(primary, "0083_unexpected.sql"), "SELECT 1;\n");
      }
      const refused = invoke(join(fixture, "apps/worker/scripts/gcp-test-build-context.mjs"), ["--check"]);
      assert.equal(refused.status, 1, variant);
      assert.equal(JSON.parse(refused.stderr).code, "GCP_TEST_CONTEXT_MIGRATION_SET_UNEXPECTED", variant);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

const RUNTIME = "w2-opsdb-runtime@w2-opsdb-synthetic.iam";
const PRIMARY = Object.freeze({ role: "primary", schema: "w2_opsdb_qualification_primary" });
// The retired ledger role, as a stale caller would still pass it.
const LEDGER = Object.freeze({ role: "ledger", schema: "w2_opsdb_qualification_ledger" });
const EMPTY = Object.freeze({ rows: [], rowCount: 0 });
const RUNTIME_SIGNATURES = RUNTIME_PRIMARY_FUNCTIONS.map(functionSignature);
const OPERATOR_SIGNATURES = OPERATOR_ONLY_PRIMARY_FUNCTIONS.map(functionSignature);
const POSTURE = Object.freeze({
  schema_usage: true, schema_create: false, application_tables_dml: true, sequences_access: true,
  history_select: true, history_insert: false, history_update: false, history_delete: false, catalog_history_readonly: true, catalog_controls_readonly: true, catalog_sequences_closed: true,
  default_tables_dml: true, default_sequences_access: true,
  no_global_table_defaults: true, no_global_sequence_defaults: true,
});

/** A client whose function grants follow its statements; the read-back reports them. */
function injectedClient({ role = "primary", posture = {}, extra = [], failOn = () => false } = {}) {
  const statements = [];
  const releases = [];
  const granted = new Set();
  const client = {
    async query(sql, params) {
      statements.push({ sql, params });
      if (failOn(sql)) throw Object.assign(new Error("synthetic driver failure"), { code: "XX000" });
      if (/^(?:BEGIN|COMMIT|ROLLBACK|SET LOCAL)/u.test(sql)) return EMPTY;
      if (sql.startsWith("REVOKE ALL ON ALL ROUTINES IN SCHEMA ")) {
        granted.clear();
        return EMPTY;
      }
      const grant = /^GRANT EXECUTE ON FUNCTION "[a-z0-9_]+"\."([a-z0-9_]+)"\(([a-z, ]*)\) TO "/u.exec(sql);
      if (grant !== null) {
        granted.add(`${grant[1]}(${grant[2]})`);
        return EMPTY;
      }
      if (sql.includes("seq.relname AS sequence_name")) return { rows: [], rowCount: 0 };
      if (sql === "SELECT to_regclass($1)::text AS history") return { rows: [{ history: null }], rowCount: 1 };
      if (/^(?:GRANT|REVOKE|ALTER DEFAULT PRIVILEGES)/u.test(sql)) return EMPTY;
      if (sql.includes("has_schema_privilege($1, $2, 'USAGE')")) {
        const restricted = role === "primary"
          ? [...RUNTIME_SIGNATURES, ...OPERATOR_SIGNATURES]
            .map((signature) => ({ signature, runtime_execute: granted.has(signature) }))
          : [];
        return { rows: [{ ...POSTURE, ...posture, restricted_functions: [...restricted, ...extra] }], rowCount: 1 };
      }
      throw new Error("unexpected statement");
    },
    async release(discard = false) {
      releases.push(discard);
    },
  };
  return { pool: { async connect() { return client; } }, statements, releases, granted };
}

const refusedWith = (code) => (error) => error instanceof JobError && error.code === code;

const qualificationManifest = Object.freeze({
  roles: { primary: [{ version: 1, name: "0001_primary.sql", sha256: "a".repeat(64) }] },
  catalog: [{ version: 1, name: "0001_catalog.sql", sha256: "b".repeat(64) }],
  sha256: "c".repeat(64), catalogSha256: "d".repeat(64),
});
const qualificationPrivileges = Object.freeze({
  schema_exists: true, data_table_exists: true, schema_usage: true, schema_create: false,
  data_select: true, data_insert: true, data_update: true, data_delete: true,
  history_select: true, history_insert: false, history_update: false, history_delete: false,
  history_extra: false, history_columns_closed: true, catalog_history_exists: true, catalog_history_select: true,
  catalog_history_write: false, catalog_history_columns_closed: true,
});

function qualificationPool({ primary, catalog, privileges = qualificationPrivileges, failure } = {}) {
  const receipt = (entry) => ({ version: entry.version, name: entry.name, checksum_sha256: entry.sha256 });
  const statements = [];
  return { statements, async query(sql, params) {
    statements.push({ sql, params });
    if (failure && sql.includes(failure)) throw new Error("synthetic driver detail");
    if (sql.includes("has_schema_privilege")) return { rows: [privileges] };
    if (sql.includes("_tibotattle_catalog_migration_history")) {
      return { rows: catalog ?? qualificationManifest.catalog.map(receipt) };
    }
    if (sql.includes("_tibotattle_migration_history")) {
      return { rows: primary ?? qualificationManifest.roles.primary.map(receipt) };
    }
    throw new Error("unexpected query");
  } };
}

test("qualification checks both exact migration receipts and read-only history privileges", async () => {
  const pool = qualificationPool();
  const result = await inspectRuntimePrivileges(pool, PRIMARY, RUNTIME, qualificationManifest);
  assert.equal(result.migrations.applied, 1);
  assert.equal(result.migrations.catalog.applied, 1);
  assert.equal(result.privileges.catalogMigrationTable.select, true);
  assert.equal(result.privileges.catalogMigrationTable.write, false);
  assert.ok(pool.statements[2].params.includes(`${PRIMARY.schema}._tibotattle_catalog_migration_history`));
  for (const series of ["primary", "catalog"]) {
    for (const bad of [[], [{ version: 1, name: "changed", checksum_sha256: "0".repeat(64) }],
      [{ version: 1, name: "0001_catalog.sql", checksum_sha256: "0".repeat(64) }]]) {
      await assert.rejects(inspectRuntimePrivileges(qualificationPool({ [series]: bad }), PRIMARY, RUNTIME,
        qualificationManifest), refusedWith("PRIMARY_MIGRATION_METADATA_MISMATCH"), series);
    }
  }
  await assert.rejects(inspectRuntimePrivileges(qualificationPool({ failure: "_tibotattle_catalog_migration_history" }),
    PRIMARY, RUNTIME, qualificationManifest), refusedWith("PRIMARY_MIGRATION_METADATA_UNAVAILABLE"));
  await assert.rejects(inspectRuntimePrivileges(qualificationPool(), PRIMARY, RUNTIME,
    { ...qualificationManifest, catalog: [] }), refusedWith("PRIMARY_MIGRATION_METADATA_MISMATCH"));
  for (const [field, value] of Object.entries({
    schema_create: true, data_insert: false, history_select: false, history_insert: true,
    history_update: true, history_delete: true, history_extra: true,
    history_columns_closed: false, catalog_history_select: false, catalog_history_write: true,
    catalog_history_columns_closed: false,
  })) {
    const privileges = { ...qualificationPrivileges, [field]: value };
    await assert.rejects(inspectRuntimePrivileges(qualificationPool({ privileges }), PRIMARY, RUNTIME,
      qualificationManifest), refusedWith("PRIMARY_RUNTIME_PRIVILEGES_INVALID"), field);
  }
  for (const field of ["catalog_history_exists", "catalog_history_select", "catalog_history_write", "history_extra",
    "history_columns_closed", "catalog_history_columns_closed"]) {
    const privileges = { ...qualificationPrivileges };
    delete privileges[field];
    await assert.rejects(inspectRuntimePrivileges(qualificationPool({ privileges }), PRIMARY, RUNTIME,
      qualificationManifest), refusedWith("PRIMARY_SCHEMA_UNAVAILABLE"), field);
  }
});

test("importing the job runs nothing; it applies the shared policy under its own code family", () => {
  assert.equal(GCP_TEST_DATABASE_GRANT_CODE_PREFIX, "");
  assert.equal(process.exitCode, undefined, "no job ran on import");
});

test("the primary grant set equals the shared three-function policy, with its read-back, for the configured role and schema", async () => {
  const { pool, statements, releases, granted } = injectedClient();
  await grantRuntimePrivileges(pool, PRIMARY, RUNTIME);
  const executeGrants = statements.map(({ sql }) => sql).filter((sql) => sql.startsWith("GRANT EXECUTE ON FUNCTION "));
  assert.deepEqual(executeGrants, RUNTIME_PRIMARY_FUNCTIONS.map(({ name, args }) =>
    `GRANT EXECUTE ON FUNCTION "${PRIMARY.schema}"."${name}"(${args}) TO "${RUNTIME}"`));
  assert.deepEqual([...granted].sort(), [...RUNTIME_SIGNATURES].sort(),
    "insert_telemetry_v1_contribution, storage_journal_append and storage_owner_link_ensure");
  for (const signature of OPERATOR_SIGNATURES) {
    assert.equal(statements.some(({ sql }) => sql.includes(signature.split("(")[0])), false, `${signature} is never granted`);
  }
  const resetIndex = statements.findIndex(({ sql }) => sql.startsWith("REVOKE ALL ON ALL ROUTINES IN SCHEMA "));
  const firstGrant = statements.findIndex(({ sql }) => sql.startsWith("GRANT EXECUTE"));
  assert.ok(resetIndex >= 0 && resetIndex < firstGrant, "direct routine grants are reset before granting");
  assert.equal(statements.some(({ sql }) => sql === `REVOKE ALL ON SCHEMA "${PRIMARY.schema}" FROM "${RUNTIME}"`), true);
  const readBack = statements.find(({ sql }) => sql.includes("has_schema_privilege($1, $2, 'USAGE')"));
  assert.deepEqual(readBack.params.slice(0, 2), [RUNTIME, PRIMARY.schema], "the read-back names the configured role and schema");
  assert.equal(statements.at(-1).sql, "COMMIT");
  assert.deepEqual(releases, [false]);
  for (const { sql } of statements.filter(({ sql: text }) => /^(?:GRANT|REVOKE|ALTER DEFAULT)/u.test(text))) {
    assert.ok(sql.includes(`"${PRIMARY.schema}"`) && sql.includes(`"${RUNTIME}"`), sql);
  }

  // The retired ledger role is refused before any connection (LEAD-SIMP).
  const ledger = injectedClient({ role: "ledger" });
  await assert.rejects(grantRuntimePrivileges(ledger.pool, LEDGER, RUNTIME), refusedWith("ROLE_INVALID"));
  assert.deepEqual(ledger.statements, []);
});

test("the read-back refuses a schema where the runtime role holds any extra non-PUBLIC function, with this job's codes", async () => {
  const cases = [
    ["an extra non-PUBLIC function", { extra: [{ signature: "w2_opsdb_extra_backfill(integer)", runtime_execute: true }] }],
    ["an operator-only entrypoint", { extra: [{ signature: OPERATOR_SIGNATURES[0], runtime_execute: true }] }],
    ["CREATE on the schema", { posture: { schema_create: true } }],
    ["write access to migration history", { posture: { history_insert: true } }],
    ["missing table DML", { posture: { application_tables_dml: false } }],
  ];
  for (const [label, setup] of cases) {
    const { pool, statements, releases } = injectedClient(setup);
    await assert.rejects(grantRuntimePrivileges(pool, PRIMARY, RUNTIME), refusedWith("PRIMARY_RUNTIME_PRIVILEGES_INVALID"), label);
    assert.equal(statements.at(-1).sql, "ROLLBACK", label);
    assert.deepEqual(releases, [true], label);
  }
  const missingRuntimeFunction = injectedClient({ failOn: () => false });
  const client = await missingRuntimeFunction.pool.connect();
  const original = client.query.bind(client);
  client.query = async (sql, params) => {
    const result = await original(sql, params);
    if (sql.includes("has_schema_privilege($1, $2, 'USAGE')")) {
      result.rows[0].restricted_functions = result.rows[0].restricted_functions
        .filter(({ signature }) => signature !== RUNTIME_SIGNATURES[2]);
    }
    return result;
  };
  await assert.rejects(grantRuntimePrivileges({ async connect() { return client; } }, PRIMARY, RUNTIME),
    refusedWith("PRIMARY_RUNTIME_PRIVILEGES_INVALID"), "a runtime function missing or reopened to PUBLIC");
});

test("driver failures and invalid identifiers refuse with closed job codes", async () => {
  const driver = injectedClient({ failOn: (sql) => sql.startsWith("GRANT EXECUTE") });
  await assert.rejects(grantRuntimePrivileges(driver.pool, PRIMARY, RUNTIME), (error) =>
    refusedWith("PRIMARY_RUNTIME_GRANT_FAILED")(error) && !error.message.includes("synthetic"));
  assert.deepEqual(driver.releases, [true]);
  const { pool, statements } = injectedClient();
  await assert.rejects(grantRuntimePrivileges(pool, { role: "primary", schema: "Bad-Schema" }, RUNTIME),
    refusedWith("SCHEMA_INVALID"));
  await assert.rejects(grantRuntimePrivileges(pool, PRIMARY, 'bad"role'), refusedWith("RUNTIME_ROLE_INVALID"));
  await assert.rejects(grantRuntimePrivileges(pool, { role: "admin", schema: PRIMARY.schema }, RUNTIME),
    refusedWith("ROLE_INVALID"));
  assert.deepEqual(statements, [], "argument refusals precede any connection");
});

test("ensureSchema still refuses a schema another role owns", async () => {
  const statements = [];
  const client = {
    async query(sql) {
      statements.push(sql);
      if (sql.includes("FROM pg_namespace")) return { rows: [{ owner: "someone-else" }], rowCount: 1 };
      return EMPTY;
    },
    release() {},
  };
  await assert.rejects(ensureSchema({ async connect() { return client; } }, PRIMARY, "w2-opsdb-migrator@w2-opsdb-synthetic.iam"),
    refusedWith("PRIMARY_SCHEMA_OWNER_UNEXPECTED"));
  assert.equal(statements.some((sql) => sql.startsWith("CREATE SCHEMA")), false);
});

test("the job source carries no grant SQL of its own and keeps the reviewed INSTANCE_PATTERN literal", async () => {
  const source = await readFile(join(SCRIPTS_ROOT, "gcp-test-database.mjs"), "utf8");
  assert.doesNotMatch(source, /GRANT\s+EXECUTE|ON\s+ALL\s+TABLES\s+IN\s+SCHEMA/u);
  assert.equal([...source.matchAll(/^const INSTANCE_PATTERN = \/(.+)\/([a-z]*);$/gmu)].length, 1,
    "scripts/gcp-backup-horizon.check.mjs pins this literal");
  assert.match(source, /if \(invokedDirectly\(\)\) \{/u, "the job runs only as the entry point");
});

test("the job configures one primary database and refuses any retired LEDGER_ setting", () => {
  const env = {
    PRIMARY_SCHEMA: "w2_opsdb_qualification_primary",
    PRIMARY_DATABASE: "w2_opsdb_database",
    PRIMARY_INSTANCE_CONNECTION_NAME: "synthetic-project:us-east1:synthetic-primary",
  };
  const config = databaseConfig(env);
  assert.deepEqual(Object.keys(config), ["primary"]);
  assert.deepEqual({ ...config.primary }, {
    role: "primary", schema: env.PRIMARY_SCHEMA, database: env.PRIMARY_DATABASE,
    instanceConnectionName: env.PRIMARY_INSTANCE_CONNECTION_NAME, max: 3,
  });
  for (const ledger of [
    { LEDGER_SCHEMA: "tibotattle_ledger" },
    { LEDGER_DATABASE: "tibotattle_ledger" },
    { LEDGER_INSTANCE_CONNECTION_NAME: "synthetic-project:us-east1:synthetic-ledger" },
    { LEDGER_INSTANCE: "synthetic-project:us-east1:synthetic-ledger" },
    { LEDGER_SCHEMA: "" },
  ]) {
    assert.throws(() => databaseConfig({ ...env, ...ledger }), refusedWith("LEDGER_CONFIGURATION_RETIRED"),
      JSON.stringify(ledger));
  }
  assert.throws(() => databaseConfig({ ...env, PRIMARY_INSTANCE_CONNECTION_NAME: "" }),
    refusedWith("PRIMARY_INSTANCE_CONNECTION_NAME_MISSING"));
});
