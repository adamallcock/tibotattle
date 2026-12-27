// PostgreSQL 17: the OPS-10 production migration job
// (cloud-run/postgres-production-migrations.mjs), primary role only.
//
// As on Cloud SQL, a migrator that is not a superuser (a LOGIN member of a
// NOLOGIN cloudsqlsuperuser stand-in with CREATEDB and CREATEROLE) owns a
// fresh database. The job runs with its real manifest reader, canonical
// runner and shared runtime-grant policy; only the Cloud SQL connector and
// the attached identity are replaced by local stand-ins. The spec shows:
//
//   - on a fresh schema of a '-rehearsal-xxxxxxxx' scratch target the job
//     applies primary 0001-0082 forward, and the distinct runtime role ends
//     with exactly table DML plus EXECUTE on the three runtime functions: it
//     cannot CREATE in the schema, cannot write the migration history, and
//     every operator-only entrypoint is present and closed to it;
//   - a rerun is a no-op with an identical receipt;
//   - a history ahead of the image, and one that is not a prefix of it, are
//     each refused with no write (a perturbed grant stays perturbed);
//   - a non-scratch target is refused PRODUCTION_SIMP_RESIDUE_MISSING before
//     any connection when the image's manifest lacks the residue (the real
//     '_append_only_residue.sql' migration and the migrations after it
//     removed), and is accepted with the real manifest, which carries
//     LEAD-SIMP's 0064 residue;
//   - no ledger schema is created, read or configured.
//
// Every database, schema and role is created with the w2_opsdb_ prefix and a
// random tag, and dropped afterwards. All values are synthetic.

import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { cp, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, before, test } from "node:test";
import pg from "pg";
import { createServer } from "vite";
import { applyPostgresMigrations, POSTGRES_MIGRATION_ROOT, readPostgresMigrations } from "../cloud-run/postgres-migrations.mjs";
import {
  assertCatalogFunctionReviews,
  CONTRACT_MIGRATIONS,
  PRODUCTION_MIGRATION_RECEIPT_SCHEMA,
  runProductionMigrations,
  SIMP_RESIDUE_MIGRATION_SUFFIX,
  verifyProductionMigrationReceipt,
  verifyRuntimeRolePosture,
} from "../cloud-run/postgres-production-migrations.mjs";
import {
  CATALOG_RUNTIME_READONLY_TABLES,
  CATALOG_RUNTIME_LOCK_TABLES,
  functionSignature,
  OPERATOR_ONLY_PRIMARY_FUNCTIONS,
  RUNTIME_PRIMARY_FUNCTIONS,
} from "../cloud-run/postgres-runtime-grants.mjs";
import { postgresTestEndpoint } from "./staged-migrations-harness.mjs";
import { applyCatalogMigrationsBefore } from "./promoted-migration-prefix.mjs";

const PG_TEST_SOCKET = process.env.PG_TEST_SOCKET;
const endpoint = PG_TEST_SOCKET ? await postgresTestEndpoint() : null;

const TAG = randomBytes(5).toString("hex");
const PROJECT = "w2-opsdb-synthetic";
const REGION = "us-east1";
const IAM_DOMAIN = `${PROJECT}.iam`;
const ROLES = Object.freeze({
  group: `w2_opsdb_cloudsqlsuperuser_${TAG}`,
  migrator: `w2_opsdb_migrator_${TAG}@${IAM_DOMAIN}`,
  runtime: `w2_opsdb_runtime_${TAG}@${IAM_DOMAIN}`,
});
const DATABASE = `w2_opsdb_${TAG}`;
const SCRATCH_SCHEMA = `w2_opsdb_primary_${TAG}`;
const ENVIRONMENT_SCHEMA = `w2_opsdb_primary_env_${TAG}`;
const REFUSED_SCHEMA = `w2_opsdb_primary_refused_${TAG}`;
const ENVIRONMENT_INSTANCE = `${PROJECT}:${REGION}:w2-opsdb-primary`;
const SCRATCH_INSTANCE = `${PROJECT}:${REGION}:w2-opsdb-primary-rehearsal-${randomBytes(4).toString("hex")}`;
const SOURCE_COMMIT = "a".repeat(40);
const HISTORY = "_tibotattle_migration_history";
const PARTICIPANT_CONSENT = "privacy-safe-telemetry-v0.1";

const q = (name) => `"${name.replaceAll('"', '""')}"`;
const isCode = (code) => (error) => error?.code === code;
const insufficientPrivilege = isCode("42501");
const digest = (label) => createHash("sha256").update(label).digest("hex");

function jobEnv(overrides = {}) {
  return {
    CLOUD_RUN_JOB: "w2-opsdb-production-migrate",
    CLOUD_RUN_EXECUTION: "w2-opsdb-production-migrate-x7k2p",
    CLOUD_RUN_TASK_INDEX: "0",
    CLOUD_RUN_TASK_COUNT: "1",
    CLOUD_RUN_TASK_ATTEMPT: "0",
    GOOGLE_CLOUD_PROJECT: PROJECT,
    MIGRATION_ENVIRONMENT: "production",
    PRODUCTION_MIGRATOR_SERVICE_ACCOUNT: `${ROLES.migrator}.gserviceaccount.com`,
    POSTGRES_MIGRATOR_IAM_USER: ROLES.migrator,
    POSTGRES_RUNTIME_IAM_USER: ROLES.runtime,
    ENVIRONMENT_PRIMARY_INSTANCE_CONNECTION_NAME: ENVIRONMENT_INSTANCE,
    PRIMARY_INSTANCE_CONNECTION_NAME: SCRATCH_INSTANCE,
    PRIMARY_DATABASE: DATABASE,
    PRIMARY_SCHEMA: SCRATCH_SCHEMA,
    DEPLOYMENT_SOURCE_COMMIT: SOURCE_COMMIT,
    ...overrides,
  };
}

const state = { pools: [], admin: null, superuser: null, migrator: null, created: { roles: [], database: false } };

function connect(user, database, applicationName, max = 2) {
  const pool = new pg.Pool({
    host: endpoint.host, port: endpoint.port, user, database,
    password: endpoint.password ?? "synthetic-local-only", ssl: false, max,
    connectionTimeoutMillis: 5_000, application_name: applicationName,
  });
  pool.on("error", () => {});
  state.pools.push(pool);
  return pool;
}

/** The job's seams: the local migrator pool and identity, the real manifest and runner. */
function jobDependencies({ rootDirectory = POSTGRES_MIGRATION_ROOT } = {}) {
  const calls = { pools: 0, closes: 0, roles: [] };
  return {
    calls,
    dependencies: {
      rootDirectory,
      async readServiceAccountEmail() {
        return `${ROLES.migrator}.gserviceaccount.com`;
      },
      async readMigrations(options) {
        calls.roles.push(options.role);
        return readPostgresMigrations(options);
      },
      createConnector: () => ({ local: true }),
      async createPool(options) {
        calls.pools += 1;
        assert.equal(options.user, ROLES.migrator);
        assert.equal(options.database, DATABASE);
        assert.equal(options.max, 1);
        assert.equal(options.connector.local, true);
        const pool = new pg.Pool({
          host: endpoint.host, port: endpoint.port, user: ROLES.migrator, database: DATABASE,
          password: endpoint.password ?? "synthetic-local-only", ssl: false, max: options.max,
          connectionTimeoutMillis: 5_000, application_name: options.applicationName,
        });
        pool.on("error", () => {});
        return pool;
      },
      async closeResources({ pools }) {
        calls.closes += 1;
        for (const pool of pools) await pool.end();
      },
    },
  };
}

/** One statement as the runtime role in its own transaction; the session stays superuser. */
async function asRuntime(sql, params = []) {
  const client = await state.superuser.connect();
  try {
    await client.query("BEGIN");
    await client.query(`SET LOCAL ROLE ${q(ROLES.runtime)}`);
    const result = await client.query(sql, params);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

/**
 * A content-free fingerprint of everything the job could write: the history
 * rows (with applied_at), every ACL in the schema, its default ACLs, and the
 * set of schemas in the database.
 */
async function fingerprint(schema) {
  const result = await state.superuser.query(`SELECT json_build_object(
      'schemas', (SELECT json_agg(nspname ORDER BY nspname) FROM pg_namespace WHERE nspname LIKE 'w2_opsdb_%'),
      'schemaAcl', (SELECT nspacl::text FROM pg_namespace WHERE nspname = $1),
      'relationAcls', (SELECT json_agg(json_build_array(c.relname, c.relacl::text) ORDER BY c.relname)
        FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = $1),
      'routineAcls', (SELECT json_agg(json_build_array(p.oid::regprocedure::text, p.proacl::text) ORDER BY p.oid)
        FROM pg_proc p WHERE p.pronamespace = to_regnamespace($1)),
      'defaultAcls', (SELECT json_agg(json_build_array(d.defaclobjtype, d.defaclacl::text) ORDER BY d.defaclobjtype)
        FROM pg_default_acl d WHERE d.defaclnamespace = to_regnamespace($1))
    ) AS value`, [schema]);
  const history = await state.superuser.query(
    `SELECT version, name, checksum_sha256, applied_at FROM ${q(schema)}.${q(HISTORY)} ORDER BY version`,
  ).catch(() => ({ rows: null }));
  const catalogHistory = await state.superuser.query(
    `SELECT version, name, checksum_sha256, applied_at FROM ${q(schema)}."_tibotattle_catalog_migration_history" ORDER BY version`,
  ).catch(() => ({ rows: null }));
  return JSON.stringify({ catalog: result.rows[0].value, history: history.rows, catalogHistory: catalogHistory.rows });
}

before(async () => {
  if (endpoint === null) return;
  state.admin = connect(endpoint.user, endpoint.database, "w2-opsdb-admin");
  const facts = await state.admin.query("SELECT rolsuper FROM pg_catalog.pg_roles WHERE rolname = current_user");
  assert.equal(facts.rows[0]?.rolsuper, true, "the spec creates roles and a database; PG_TEST_USER must be superuser");
  await state.admin.query(`CREATE ROLE ${q(ROLES.group)} NOLOGIN NOSUPERUSER CREATEDB CREATEROLE`);
  state.created.roles.push(ROLES.group);
  await state.admin.query(`CREATE ROLE ${q(ROLES.migrator)} LOGIN NOSUPERUSER CREATEDB CREATEROLE INHERIT
    IN ROLE ${q(ROLES.group)}`);
  state.created.roles.push(ROLES.migrator);
  await state.admin.query(`CREATE ROLE ${q(ROLES.runtime)} NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE`);
  state.created.roles.push(ROLES.runtime);
  await state.admin.query(`CREATE DATABASE ${q(DATABASE)} OWNER ${q(ROLES.group)}`);
  state.created.database = true;
  state.superuser = connect(endpoint.user, DATABASE, "w2-opsdb-superuser");
  state.migrator = connect(ROLES.migrator, DATABASE, "w2-opsdb-migrator");
  const session = await state.migrator.query(`SELECT session_user::text AS login, rolsuper
    FROM pg_catalog.pg_roles WHERE rolname = session_user`);
  assert.deepEqual(session.rows[0], { login: ROLES.migrator, rolsuper: false });
});

after(async () => {
  if (endpoint === null) return;
  for (const pool of state.pools.filter((pool) => pool !== state.admin)) await pool.end().catch(() => {});
  if (state.created.database) {
    await state.admin.query(`DROP DATABASE IF EXISTS ${q(DATABASE)} WITH (FORCE)`).catch(() => {});
  }
  for (const role of [...state.created.roles].reverse()) {
    await state.admin.query(`DROP ROLE IF EXISTS ${q(role)}`).catch(() => {});
  }
  await state.admin.end().catch(() => {});
});

const primary = await readPostgresMigrations({ role: "primary" });
const catalog = await readPostgresMigrations({ role: "primary", series: "catalog" });
const REAL_RESIDUE = "0064_append_only_residue.sql";
/** The next free primary number after the promoted tail, as a 4-digit prefix. */
const nextNumber = () => String(primary.length + 1).padStart(4, "0");
let firstReceipt;

test("PG17 a fresh scratch schema is migrated 0001-0082 forward and the runtime role ends with exactly DML plus the three runtime functions", {
  skip: !PG_TEST_SOCKET,
  timeout: 300_000,
}, async () => {
  assert.equal(primary.length, 82, "the promoted primary tail");
  assert.equal(primary.at(-2).name, "0081_telemetry_v12_activation_holds.sql");
  assert.equal(primary.at(-1).name, "0082_telemetry_v12_day_registrations.sql");
  assert.equal(primary.at(-3).name, "0080_analytics_v2_current_correction.sql");
  assert.equal(primary.find(({ name }) => name === REAL_RESIDUE)?.version, 64);
  const { calls, dependencies } = jobDependencies();
  const receipt = await runProductionMigrations({ env: jobEnv(), dependencies });
  firstReceipt = receipt;
  assert.deepEqual(calls.roles, ["primary"], "only the primary manifest is read; the ledger directory is ignored");
  assert.equal(calls.pools, 1);
  assert.equal(calls.closes, 1);
  assert.equal(verifyProductionMigrationReceipt(receipt).digest, receipt.digest);
  assert.equal(receipt.schema, PRODUCTION_MIGRATION_RECEIPT_SCHEMA);
  assert.deepEqual(receipt.target, {
    kind: "scratch", instanceConnectionName: SCRATCH_INSTANCE, database: DATABASE, schema: SCRATCH_SCHEMA,
  });
  assert.equal(receipt.migrations.count, 82);
  assert.equal(receipt.migrations.latest.name, primary.at(-1).name);
  assert.equal(receipt.migrations.simpResidue, REAL_RESIDUE, "the real manifest carries the SIMP residue");
  assert.equal(receipt.migrations.contractReviewed, Object.keys(CONTRACT_MIGRATIONS).length);
  assert.deepEqual(receipt.roles, { migrator: ROLES.migrator, runtime: ROLES.runtime });
  assert.equal(receipt.ledger, "not-migrated");
  assert.doesNotMatch(JSON.stringify(receipt), /applied_at|password|token|participant-/u, "content-free");

  const history = await state.superuser.query(
    `SELECT version, name, checksum_sha256 FROM ${q(SCRATCH_SCHEMA)}.${q(HISTORY)} ORDER BY version`,
  );
  assert.deepEqual(history.rows, primary.map(({ version, name, sha256 }) => ({ version, name, checksum_sha256: sha256 })));
  const catalogHistory = await state.superuser.query(
    `SELECT version, name, checksum_sha256 FROM ${q(SCRATCH_SCHEMA)}."_tibotattle_catalog_migration_history" ORDER BY version`,
  );
  assert.deepEqual(catalogHistory.rows, catalog.map(({ version, name, sha256 }) => ({
    version, name, checksum_sha256: sha256,
  })));
  assert.equal(receipt.catalogMigrations.count, catalog.length);
  const owner = await state.superuser.query(
    "SELECT pg_get_userbyid(nspowner) AS owner FROM pg_namespace WHERE nspname = $1", [SCRATCH_SCHEMA],
  );
  assert.equal(owner.rows[0].owner, ROLES.migrator, "the migrator owns the schema");

  // Catalog: every relation grants the runtime DML and nothing more; the
  // history grants it SELECT only; it cannot create in the schema.
  const relations = await state.superuser.query(`SELECT c.relname,
        has_table_privilege($1, c.oid, 'SELECT') AS s, has_table_privilege($1, c.oid, 'INSERT') AS i,
        has_table_privilege($1, c.oid, 'UPDATE') AS u, has_table_privilege($1, c.oid, 'DELETE') AS d,
        has_table_privilege($1, c.oid, 'TRUNCATE') OR has_table_privilege($1, c.oid, 'REFERENCES')
          OR has_table_privilege($1, c.oid, 'TRIGGER') AS extra,
        has_table_privilege($1, c.oid, 'MAINTAIN') AS maintain
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = $2 AND c.relkind IN ('r', 'p', 'v', 'm', 'f')`, [ROLES.runtime, SCRATCH_SCHEMA]);
  assert.ok(relations.rows.length > 50, "the migrated schema has its relations");
  for (const row of relations.rows) {
    const expected = [HISTORY, "_tibotattle_catalog_migration_history", ...CATALOG_RUNTIME_READONLY_TABLES].includes(row.relname)
      ? { s: true, i: false, u: false, d: false, extra: false }
      : { s: true, i: true, u: true, d: true, extra: false };
    assert.deepEqual({ s: row.s, i: row.i, u: row.u, d: row.d, extra: row.extra }, expected, row.relname);
    assert.equal(row.maintain, CATALOG_RUNTIME_LOCK_TABLES.includes(row.relname), row.relname);
  }
  // A MAINTAIN grant on any other control must fail the independent
  // production posture check, even when ordinary DML grants are correct.
  await state.superuser.query("GRANT MAINTAIN ON TABLE " + q(SCRATCH_SCHEMA) + '."catalog_cards" TO ' + q(ROLES.runtime));
  try {
    await assert.rejects(verifyRuntimeRolePosture(state.superuser, {
      schema: SCRATCH_SCHEMA, runtimeRole: ROLES.runtime, migratorRole: ROLES.migrator,
    }), (error) => error.code === "POSTGRES_PRODUCTION_MIGRATIONS_RUNTIME_POSTURE_INVALID");
  } finally {
    await state.superuser.query("REVOKE MAINTAIN ON TABLE " + q(SCRATCH_SCHEMA) + '."catalog_cards" FROM ' + q(ROLES.runtime));
  }
  const schemaPrivileges = await state.superuser.query(`SELECT has_schema_privilege($1, $2, 'USAGE') AS usage,
      has_schema_privilege($1, $2, 'CREATE') AS create,
      has_database_privilege($1, current_database(), 'CREATE') AS database_create`, [ROLES.runtime, SCRATCH_SCHEMA]);
  assert.deepEqual(schemaPrivileges.rows[0], { usage: true, create: false, database_create: false });

  // Functions: among the non-PUBLIC routines the runtime executes exactly the
  // three runtime functions; every operator-only entrypoint exists and is closed.
  const restricted = await state.superuser.query(`SELECT fn.proname || '(' || oidvectortypes(fn.proargtypes) || ')' AS signature,
        has_function_privilege($1, fn.oid, 'EXECUTE') AS runtime_execute
      FROM pg_proc fn WHERE fn.pronamespace = to_regnamespace($2)
       AND NOT has_function_privilege('public', fn.oid, 'EXECUTE')`, [ROLES.runtime, SCRATCH_SCHEMA]);
  assert.deepEqual(restricted.rows.filter((row) => row.runtime_execute).map((row) => row.signature).sort(),
    RUNTIME_PRIMARY_FUNCTIONS.map(functionSignature).sort());
  for (const fn of OPERATOR_ONLY_PRIMARY_FUNCTIONS) {
    assert.deepEqual(restricted.rows.find((row) => row.signature === functionSignature(fn)),
      { signature: functionSignature(fn), runtime_execute: false }, fn.name);
  }

  // Empirically, as the runtime role.
  await assert.rejects(asRuntime(`CREATE TABLE ${q(SCRATCH_SCHEMA)}.w2_opsdb_probe (id integer)`),
    insufficientPrivilege, "the runtime cannot CREATE in the schema");
  await assert.rejects(asRuntime(`INSERT INTO ${q(SCRATCH_SCHEMA)}.${q(HISTORY)} (version, name, checksum_sha256)
      VALUES (999, '0999_w2_opsdb_probe.sql', $1)`, [digest("probe")]), insufficientPrivilege,
  "the runtime cannot insert migration history");
  await assert.rejects(asRuntime(`UPDATE ${q(SCRATCH_SCHEMA)}.${q(HISTORY)} SET name = name`), insufficientPrivilege);
  await assert.rejects(asRuntime(`DELETE FROM ${q(SCRATCH_SCHEMA)}.${q(HISTORY)}`), insufficientPrivilege);
  await assert.rejects(asRuntime(`TRUNCATE ${q(SCRATCH_SCHEMA)}.participants`), insufficientPrivilege);
  assert.equal((await asRuntime(`SELECT count(*)::integer AS n FROM ${q(SCRATCH_SCHEMA)}.${q(HISTORY)}`)).rows[0].n,
    primary.length);
  await asRuntime(`UPDATE ${q(SCRATCH_SCHEMA)}.participants SET id = id WHERE false`);
  await asRuntime(`DELETE FROM ${q(SCRATCH_SCHEMA)}.participants WHERE false`);
  for (const sql of [
    `SELECT ${q(SCRATCH_SCHEMA)}.storage_v11_bridge_backfill(1)`,
    `SELECT ${q(SCRATCH_SCHEMA)}.storage_v12_bridge_backfill(1)`,
    `SELECT ${q(SCRATCH_SCHEMA)}.typed_telemetry_restart_identities()`,
  ]) await assert.rejects(asRuntime(sql), insufficientPrivilege, sql);
  // The owner-journal functions run as the runtime on a synthetic participant.
  await state.migrator.query(`INSERT INTO ${q(SCRATCH_SCHEMA)}.participants (id, owner_kind, access_token_id,
      access_token_hash, recovery_token_id, recovery_token_hash, state, consent_version, consented_at, created_at)
    VALUES ('w2-opsdb-participant', 'social', 'w2-opsdb-access', $1, 'w2-opsdb-recovery', $2, 'active', $3, now(), now())`,
  [randomBytes(32), randomBytes(32), PARTICIPANT_CONSENT]);
  await state.migrator.query(`INSERT INTO ${q(SCRATCH_SCHEMA)}.storage_source_state (singleton, source_id, authority_epoch)
    VALUES (1, 'w2-opsdb-synthetic-source', 0)`);
  const ownerDigest = (await asRuntime(`SELECT ${q(SCRATCH_SCHEMA)}.storage_owner_link_ensure($1, 'active') AS digest`,
    ["w2-opsdb-participant"])).rows[0].digest;
  assert.match(ownerDigest, /^[0-9a-f]{64}$/u);
  assert.deepEqual((await asRuntime(`SELECT ${q(SCRATCH_SCHEMA)}.storage_journal_append('owner-active', $1, $2, $3, $4)::int AS sequence`,
    [ownerDigest, digest("event"), digest("object"), digest("content")])).rows, [{ sequence: 1 }]);

  const schemas = await state.superuser.query("SELECT nspname FROM pg_namespace WHERE nspname LIKE '%ledger%'");
  assert.deepEqual(schemas.rows, [], "no ledger schema exists in the database");
});

test("PG17 a rerun is a no-op with an identical receipt", { skip: !PG_TEST_SOCKET, timeout: 300_000 }, async () => {
  assert.ok(firstReceipt, "the first run completed");
  const before = await fingerprint(SCRATCH_SCHEMA);
  const { dependencies } = jobDependencies();
  const receipt = await runProductionMigrations({ env: jobEnv(), dependencies });
  assert.deepEqual(receipt, firstReceipt);
  assert.equal(await fingerprint(SCRATCH_SCHEMA), before, "history (with applied_at) and every grant are unchanged");
});

test("PG17 an ahead history and a diverged history are each refused with no write", {
  skip: !PG_TEST_SOCKET,
  timeout: 300_000,
}, async () => {
  // Perturb a grant the job would restore, so any write would show.
  await state.migrator.query(`REVOKE EXECUTE ON FUNCTION ${q(SCRATCH_SCHEMA)}.storage_journal_append(text, text, text, text, text)
    FROM ${q(ROLES.runtime)}`);
  const cases = [
    ["MIGRATION_HISTORY_DIVERGED",
      `UPDATE ${q(SCRATCH_SCHEMA)}."_tibotattle_catalog_migration_history" SET checksum_sha256 = '${"f".repeat(64)}' WHERE version = ${catalog.length}`,
      `UPDATE ${q(SCRATCH_SCHEMA)}."_tibotattle_catalog_migration_history" SET checksum_sha256 = '${catalog.at(-1).sha256}' WHERE version = ${catalog.length}`],
    ["MIGRATION_STATE_NEWER_THAN_IMAGE",
      `INSERT INTO ${q(SCRATCH_SCHEMA)}."_tibotattle_catalog_migration_history" (version, name, checksum_sha256)
        VALUES (${catalog.length + 1}, '${String(catalog.length + 1).padStart(4, "0")}_future_catalog.sql', '${digest("future-catalog")}')`,
      `DELETE FROM ${q(SCRATCH_SCHEMA)}."_tibotattle_catalog_migration_history" WHERE version = ${catalog.length + 1}`],
    ["MIGRATION_STATE_NEWER_THAN_IMAGE",
      `INSERT INTO ${q(SCRATCH_SCHEMA)}.${q(HISTORY)} (version, name, checksum_sha256)
         VALUES (${primary.length + 1}, '${nextNumber()}_w2_opsdb_newer.sql', '${digest("newer")}')`,
      `DELETE FROM ${q(SCRATCH_SCHEMA)}.${q(HISTORY)} WHERE version = ${primary.length + 1}`],
    ["MIGRATION_HISTORY_DIVERGED",
      `UPDATE ${q(SCRATCH_SCHEMA)}.${q(HISTORY)} SET checksum_sha256 = '${"f".repeat(64)}' WHERE version = ${primary.length}`,
      `UPDATE ${q(SCRATCH_SCHEMA)}.${q(HISTORY)} SET checksum_sha256 = '${primary.at(-1).sha256}' WHERE version = ${primary.length}`],
    ["MIGRATION_HISTORY_DIVERGED",
      `UPDATE ${q(SCRATCH_SCHEMA)}.${q(HISTORY)} SET name = '0010_w2_opsdb_other.sql' WHERE version = 10`,
      `UPDATE ${q(SCRATCH_SCHEMA)}.${q(HISTORY)} SET name = '${primary[9].name}' WHERE version = 10`],
  ];
  for (const [code, perturb, restore] of cases) {
    await state.migrator.query(perturb);
    const before = await fingerprint(SCRATCH_SCHEMA);
    const { calls, dependencies } = jobDependencies();
    await assert.rejects(runProductionMigrations({ env: jobEnv(), dependencies }), isCode(code), perturb);
    assert.equal(calls.closes, 1, "resources are closed after a refusal");
    assert.equal(await fingerprint(SCRATCH_SCHEMA), before, `${code}: nothing was written`);
    await state.migrator.query(restore);
  }
  const closed = await state.superuser.query("SELECT has_function_privilege($1, $2, 'EXECUTE') AS allowed",
    [ROLES.runtime, `${q(SCRATCH_SCHEMA)}.storage_journal_append(text, text, text, text, text)`]);
  assert.equal(closed.rows[0].allowed, false, "the perturbed grant was not restored by a refused run");
  // A converged run restores the policy.
  const { dependencies } = jobDependencies();
  assert.deepEqual(await runProductionMigrations({ env: jobEnv(), dependencies }), firstReceipt);
});

test("PG17 a non-scratch target is refused PRODUCTION_SIMP_RESIDUE_MISSING before any connection; no ledger is ever configured", {
  skip: !PG_TEST_SOCKET,
  timeout: 300_000,
}, async () => {
  const environmentTarget = jobEnv({
    PRIMARY_INSTANCE_CONNECTION_NAME: ENVIRONMENT_INSTANCE,
    PRIMARY_SCHEMA: REFUSED_SCHEMA,
  });
  // The image's manifest as it was before the real residue: the residue and
  // every later migration (0065-0078) removed, so the copy has no numbering gap.
  const root = await mkdtemp(join(tmpdir(), "w2-opsdb-migrations-"));
  try {
    await cp(join(POSTGRES_MIGRATION_ROOT, "primary"), join(root, "primary"), { recursive: true });
    for (const { name, version } of primary) {
      if (version >= primary.find((migration) => migration.name === REAL_RESIDUE).version) {
        await rm(join(root, "primary", name));
      }
    }
    const refused = jobDependencies({ rootDirectory: root });
    await assert.rejects(runProductionMigrations({ env: environmentTarget, dependencies: refused.dependencies }),
      isCode("PRODUCTION_SIMP_RESIDUE_MISSING"));
    assert.equal(refused.calls.pools, 0, "refused before any connection");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
  for (const [name, value] of [["LEDGER_SCHEMA", "w2_opsdb_ledger"], ["LEDGER_INSTANCE_CONNECTION_NAME", ENVIRONMENT_INSTANCE]]) {
    const ledger = jobDependencies();
    await assert.rejects(runProductionMigrations({ env: jobEnv({ [name]: value }), dependencies: ledger.dependencies }),
      isCode("POSTGRES_PRODUCTION_MIGRATIONS_LEDGER_FORBIDDEN"), name);
    assert.deepEqual(ledger.calls, { pools: 0, closes: 0, roles: [] });
  }
  const present = await state.superuser.query("SELECT nspname FROM pg_namespace WHERE nspname = $1", [REFUSED_SCHEMA]);
  assert.deepEqual(present.rows, [], "the refused target's schema was never created");
});

test("PG17 with the SIMP residue in the image manifest the environment target is accepted", {
  skip: !PG_TEST_SOCKET,
  timeout: 300_000,
}, async () => {
  // The real manifest: LEAD-SIMP's residue, followed by the additive 0065-0068,
  // K-CORE-A's reviewed run stamps 0069, KM-CORE's additive catalog store 0070,
  // REV-SEED's additive revision floor 0071, K-PERCARD's additive price
  // cards 0072, E-OWNERSET's additive owner sets 0073, the additive pricing
  // classes 0074, the reviewed distribution visibility 0075, the additive
  // classification links 0076, additive reprice 0077 and lookup indexes 0078.
  assert.ok(REAL_RESIDUE.endsWith(SIMP_RESIDUE_MIGRATION_SUFFIX));
  const { calls, dependencies } = jobDependencies();
  const receipt = await runProductionMigrations({
    env: jobEnv({ PRIMARY_INSTANCE_CONNECTION_NAME: ENVIRONMENT_INSTANCE, PRIMARY_SCHEMA: ENVIRONMENT_SCHEMA }),
    dependencies,
  });
  assert.deepEqual(calls.roles, ["primary"]);
  assert.equal(verifyProductionMigrationReceipt(receipt).target.kind, "environment");
  assert.equal(receipt.migrations.count, 82);
  assert.equal(receipt.migrations.simpResidue, REAL_RESIDUE);
  const history = await state.superuser.query(
    `SELECT count(*)::integer AS n FROM ${q(ENVIRONMENT_SCHEMA)}.${q(HISTORY)}`,
  );
  assert.equal(history.rows[0].n, 82);
  const schemas = await state.superuser.query("SELECT nspname FROM pg_namespace WHERE nspname LIKE 'w2_opsdb_%' ORDER BY nspname");
  assert.deepEqual(schemas.rows.map(({ nspname }) => nspname), [SCRATCH_SCHEMA, ENVIRONMENT_SCHEMA].sort(),
    "only the two migrated primary schemas exist: no ledger schema was created");
});

test("PG17 equal public heads require a matching completed run and changed evidence", {
  skip: !PG_TEST_SOCKET, timeout: 30_000,
}, async () => {
  const client = await state.superuser.connect();
  const hash = "a".repeat(64), changedHash = "b".repeat(64);
  const run1 = "00000000-0000-4000-8000-000000000001";
  const run2 = "00000000-0000-4000-8000-000000000002";
  const run3 = "00000000-0000-4000-8000-000000000003";
  const day = "2026-01-01";
  try {
    await client.query("BEGIN");
    await client.query(`SET LOCAL search_path TO ${q(SCRATCH_SCHEMA)}, pg_catalog`);
    for (const kernel of [1, 2]) {
      await client.query(`INSERT INTO analytics_v2_kernels
        (kernel_id,production_commit,vendor_manifest_sha256,compute_closure_sha256,price_registry_sha256,
         price_registry_version,method_version,registered_at)
        VALUES ($1,$2,$3,$4,$5,'synthetic','analytics-v2-method-v1',now())`,
      [kernel, String(kernel).repeat(40), String(kernel).repeat(64), hash, hash]);
    }
    for (const [run, kernel] of [[run1, 1], [run2, 1], [run3, 2]]) {
      await client.query(`INSERT INTO analytics_v2_runs
        (run_id,started_at,finished_at,mode,state,owners,owner_days,refusals,publication,timings,
         kernel_id,manifest_version,exclusions_sha256)
        VALUES ($1,now(),now(),'full','complete',1,1,'[]',$2,'{}',$3,1,$4)`,
      [run, JSON.stringify({ published: [day], unchanged: [], blocked: [] }), kernel, hash]);
    }
    await client.query(`INSERT INTO analytics_v2_published_daily
      (day,revision,released_at,payload,payload_sha256,run_id,kernel_id,manifest_version)
      VALUES ($1,1,now(),$2,$3,$4,1,1)`,
    [day, JSON.stringify({ day, revision: 1, aggregateId: `community-daily:${day}:r1` }), hash, run1]);
    await client.query(`INSERT INTO analytics_v2_daily_owner_set_bootstrap
      (day,provenance,set_size,first_revision,run_id,kernel_id,manifest_version)
      VALUES ($1,1,1,1,$2,1,1)`, [day, run1]);
    await client.query(`INSERT INTO analytics_v2_daily_owner_sets
      (day,owner_digest,first_revision,provenance,run_id,kernel_id,manifest_version)
      VALUES ($1,$2,1,1,$3,1,1)`, [day, hash, run1]);
    const contribution = async (version, run, valuesHash) => client.query(`INSERT INTO analytics_v2_daily_contributions
      (day,owner_digest,version,daily_values,values_schema,values_sha256,stable_values_sha256,devices,
       price_kernel_id,first_revision,run_id,kernel_id,manifest_version)
      VALUES ($1,$2,$3,'{"schemaVersion":"v1"}','v1',$4,$4,1,1,$3,$5,1,1)`,
    [day, hash, version, valuesHash, run]);
    await contribution(1, run1, hash);
    const update = async (run, kernel = 1) => client.query(`UPDATE analytics_v2_published_daily
      SET revision=2,run_id=$1,kernel_id=$2,
          payload=jsonb_build_object('day',day::text,'revision',2,'aggregateId','community-daily:'||day::text||':r2')
      WHERE day=$3`, [run, kernel, day]);
    const rejected = async (action) => {
      await client.query("SAVEPOINT attempt");
      await assert.rejects(action, isCode("P1005"));
      await client.query("ROLLBACK TO SAVEPOINT attempt");
      await client.query("RELEASE SAVEPOINT attempt");
    };
    await rejected(() => update(run1));
    await rejected(() => client.query("DELETE FROM analytics_v2_published_daily WHERE day=$1", [day]));
    await rejected(async () => {
      await update("00000000-0000-4000-8000-000000000099");
      await client.query("SET CONSTRAINTS analytics_v2_daily_equal_payload_evidence IMMEDIATE");
    });
    await rejected(async () => {
      await update(run3, 1);
      await client.query("SET CONSTRAINTS analytics_v2_daily_equal_payload_evidence IMMEDIATE");
    });
    await rejected(async () => {
      await update(run2);
      await client.query("SET CONSTRAINTS analytics_v2_daily_equal_payload_evidence IMMEDIATE");
    });
    await rejected(async () => {
      await update(run2);
      await contribution(2, run2, hash);
      await client.query("SET CONSTRAINTS analytics_v2_daily_equal_payload_evidence IMMEDIATE");
    });
    await client.query("SAVEPOINT changed_owner");
    await update(run2);
    await contribution(2, run2, changedHash);
    await client.query("SET CONSTRAINTS analytics_v2_daily_equal_payload_evidence IMMEDIATE");
    await client.query("ROLLBACK TO SAVEPOINT changed_owner");
    await client.query("RELEASE SAVEPOINT changed_owner");
    await update(run3, 2);
    await client.query("SET CONSTRAINTS analytics_v2_daily_equal_payload_evidence IMMEDIATE");
  } finally {
    await client.query("ROLLBACK").catch(() => {});
    client.release();
  }
});


test("catalog function definitions require exact reviewed SQL and all pinned entries", async () => {
  const catalog = await readPostgresMigrations({ role: "primary", series: "catalog" });
  assert.doesNotThrow(() => assertCatalogFunctionReviews(catalog));
  const changed = catalog.map((migration) => {
    if (!migration.name.startsWith("0005_")) return migration;
    const sql = migration.sql + "\n-- changed";
    return { ...migration, sql, sha256: createHash("sha256").update(sql).digest("hex") };
  });
  assert.throws(() => assertCatalogFunctionReviews(changed), isCode("PRODUCTION_CATALOG_FUNCTION_UNREVIEWED"));
  assert.throws(() => assertCatalogFunctionReviews(catalog.filter(({ name }) => !name.startsWith("0005_"))),
    isCode("PRODUCTION_CATALOG_FUNCTION_REVIEW_STALE"));
});

test("PG17 disclosures bind to the pin and allow the implicit compiled catalog", {
  skip: !PG_TEST_SOCKET, timeout: 30_000,
}, async () => {
  const client = await state.superuser.connect();
  try {
    await client.query("BEGIN");
    await client.query(`SET LOCAL search_path TO ${q(SCRATCH_SCHEMA)}, pg_catalog`);
    const pin = async (mode, version) => (await client.query(`INSERT INTO catalog_pin_events(mode,version,reason)
      VALUES($1,$2,'rollback') RETURNING event_no`, [mode, version])).rows[0].event_no;
    const disclose = async (event, version) => client.query(`INSERT INTO catalog_public_disclosures
      (event_no,manifest_version,report_sha256,kind) VALUES($1,$2,$3,'historical_catalog_correction')`,
    [event, version, "a".repeat(64)]);
    const pinned = await pin("pinned", 1);
    await disclose(pinned, 1);
    const latest = await pin("latest_verified", null);
    await disclose(latest, 1);
    const mismatch = await pin("frozen", 1);
    await client.query("SAVEPOINT mismatch");
    await assert.rejects(() => disclose(mismatch, 3), isCode("P1005"));
    await client.query("ROLLBACK TO SAVEPOINT mismatch");
    const rows = await client.query("SELECT manifest_version,loaded_version FROM catalog_public_disclosures ORDER BY event_no");
    assert.deepEqual(rows.rows, [
      { manifest_version: 1, loaded_version: null }, { manifest_version: 1, loaded_version: null },
    ]);
    await client.query("SET CONSTRAINTS ALL IMMEDIATE");
  } finally {
    await client.query("ROLLBACK").catch(() => {});
    client.release();
  }
});

// The method widening is in the catalog series so the primary history and its
// previous readers remain intact. Each fixture uses its own schema in the
// synthetic database created above.
const correctionMigration = () => {
  const found = catalog.filter(({ name }) => name.endsWith("_classification_correction_v2.sql"));
  assert.equal(found.length, 1, "exactly one reviewed method widening");
  assert.equal(found[0].version, catalog.length, "the widening follows the prior catalog tail");
  return found[0];
};
const correctionCheckName = "telemetry_classification_correction_links_method_version_check";
const v1Check = "CHECK ((method_version = 'classification-correction-v1'::text))";
const v2Check = "CHECK ((method_version = ANY (ARRAY['classification-correction-v1'::text, 'classification-correction-v2'::text])))";

async function correctionCheck(schema) {
  const result = await state.migrator.query(`SELECT pg_catalog.pg_get_constraintdef(c.oid) AS definition
    FROM pg_catalog.pg_constraint c WHERE c.conrelid = $1::regclass AND c.conname = $2 AND c.contype = 'c'`,
  [`${q(schema)}.telemetry_classification_correction_links`, correctionCheckName]);
  return result.rows.map((row) => row.definition);
}

async function correctionPrefix(label) {
  const schema = `catalog_corr_${label}_${TAG}`;
  await state.migrator.query(`CREATE SCHEMA ${q(schema)}`);
  const result = await applyCatalogMigrationsBefore({
    role: "primary", schema, pool: state.migrator, name: correctionMigration().name,
  });
  assert.equal(result.prefix.length, catalog.length - 1);
  return schema;
}

async function catalogHistoryFor(schema) {
  return (await state.migrator.query(`SELECT version, name, checksum_sha256, applied_at
    FROM ${q(schema)}."_tibotattle_catalog_migration_history" ORDER BY version`)).rows;
}

async function applyCatalogTail(schema) {
  return applyPostgresMigrations({ role: "primary", series: "catalog", schema, pool: state.migrator });
}

async function seedCorrectionAuthority(schema) {
  const s = q(schema);
  const bytes = Buffer.alloc(32, 1);
  await state.migrator.query(`INSERT INTO ${s}.participants(id,owner_kind,state,consent_version,created_at)
    VALUES ('synthetic-participant','social','active','privacy-safe-telemetry-v0.1','2026-01-01T00:00:00Z')`);
  await state.migrator.query(`INSERT INTO ${s}.web_sessions
    (id,participant_id,secret_hash,csrf_hash,issued_at,expires_at,last_used_at)
    VALUES ('synthetic-session','synthetic-participant',$1,$1,'2026-01-01T00:00:00Z','2027-01-01T00:00:00Z','2026-01-01T00:00:00Z')`, [bytes]);
  await state.migrator.query(`INSERT INTO ${s}.device_pairings
    (id,participant_id,issued_by_session_id,secret_hash,consent_version,transport_consent_version,
      state,issued_at,expires_at,consumed_at,claimed_device_id)
    VALUES ('synthetic-pair','synthetic-participant','synthetic-session',$1,'synthetic','synthetic',
      'consumed','2026-01-01T00:00:00Z','2027-01-01T00:00:00Z','2026-01-01T00:00:00Z','synthetic-device')`, [bytes]);
  await state.migrator.query(`INSERT INTO ${s}.device_credentials
    (id,participant_id,authority_kind,paired_via_pairing_id,secret_hash,state,issued_at,expires_at,last_used_at)
    VALUES ('synthetic-device','synthetic-participant','social','synthetic-pair',$1,'active',
      '2026-01-01T00:00:00Z','2027-01-01T00:00:00Z','2026-01-01T00:00:00Z')`, [bytes]);
}

async function insertCorrectionMethod(schema, method, label) {
  const bytes = Buffer.from(digest(label), "hex");
  return state.migrator.query(`INSERT INTO ${q(schema)}.telemetry_classification_correction_links
    (method_version,kind,participant_id,device_id,owner_digest,owner_revision,authority_epoch,stream,
      occurrence_id,observed_at_ms,before_format,after_format,before_record_id,after_record_id,
      before_namespace,after_namespace,before_chunk_id,after_chunk_id,after_manifest_id,
      before_chunk_digest,after_chunk_digest,after_manifest_digest,before_digest,after_digest,invariant_digest,
      link_digest,before_record_json,after_record_json,predecessor_token_hash,input_revision,generation_id,
      activation_manifest_digest,created_at)
    VALUES ($1,'usage-model','synthetic-participant','synthetic-device',$2,1,1,'usage',
      $2,0,11,11,1,2,'synthetic-before','synthetic-after','synthetic-before','synthetic-after','synthetic-after',
      $3,$3,$3,$2,$2,$2,$2,'{}','{}',$3,0,$4,$3,'2026-01-01T00:00:00Z')`,
  [method, bytes, digest(label), label]);
}

test("PG17 populated correction-method widening preserves v1, accepts only v1/v2, and fences older receipts", {
  skip: !PG_TEST_SOCKET, timeout: 300_000,
}, async () => {
  const schema = await correctionPrefix("populated");
  const s = q(schema);
  assert.deepEqual(await correctionCheck(schema), [v1Check]);
  await seedCorrectionAuthority(schema);
  await insertCorrectionMethod(schema, "classification-correction-v1", "old");
  await assert.rejects(insertCorrectionMethod(schema, "classification-correction-v2", "early"), isCode("23514"));
  const rows = async () => (await state.migrator.query(`SELECT to_jsonb(l) AS row
    FROM ${s}.telemetry_classification_correction_links l ORDER BY id`)).rows;
  const oldRows = await rows();
  const oldHistory = await catalogHistoryFor(schema);
  const vite = await createServer({ root: fileURLToPath(new URL("../", import.meta.url)), configFile: false,
    server: { middlewareMode: true }, appType: "custom", logLevel: "silent" });
  try {
    const { readSchemaReceipt } = await vite.ssrLoadModule("/src/postgres-schema-receipt.ts");
    assert.equal(await readSchemaReceipt(state.migrator, { schema, expected: primary }), "receipt_mismatch",
      "the new reader refuses the old catalog receipt");
    const receipt = await applyCatalogTail(schema);
    assert.equal(receipt.applied, oldHistory.length + 1, "exactly one new catalog receipt");
    assert.deepEqual(await correctionCheck(schema), [v2Check]);
    assert.deepEqual(await rows(), oldRows, "the populated v1 link is unchanged");
    const history = await catalogHistoryFor(schema);
    assert.deepEqual(history.slice(0, -1), oldHistory, "prior receipt entries are unchanged");
    assert.equal(history.at(-1).name, correctionMigration().name);
    // The previous image requires exactly its own catalog history length.
    assert.equal(history.length, oldHistory.length + 1, "the previous catalog receipt no longer matches");
    assert.equal(await readSchemaReceipt(state.migrator, { schema, expected: primary }), "current");
    assert.equal(await readSchemaReceipt(state.migrator, { schema, expected: primary.slice(0, -1) }),
      "receipt_mismatch", "an older primary receipt cannot authorize access");
    await insertCorrectionMethod(schema, "classification-correction-v2", "new");
    await insertCorrectionMethod(schema, "classification-correction-v1", "later");
    await assert.rejects(insertCorrectionMethod(schema, "classification-correction-v3", "unsupported"), isCode("23514"));
    const methods = (await state.migrator.query(`SELECT method_version FROM ${s}.telemetry_classification_correction_links
      ORDER BY id`)).rows.map((row) => row.method_version);
    assert.deepEqual(methods, ["classification-correction-v1", "classification-correction-v2", "classification-correction-v1"]);
    const legacy = await state.migrator.query(`SELECT method_version FROM ${s}.telemetry_classification_correction_links
      WHERE method_version = 'classification-correction-v1' ORDER BY id`);
    assert.equal(legacy.rowCount, 2, "v1 links remain distinct from the new proof");
    await assert.rejects(state.migrator.query(`UPDATE ${s}.telemetry_classification_correction_links SET kind = kind`),
      { code: "P1005", message: "telemetry_classification_correction_retained" });
    await assert.rejects(state.migrator.query(`DELETE FROM ${s}.telemetry_classification_correction_links`),
      { code: "P1005", message: "telemetry_classification_correction_retained" });
    const afterRows = await rows();
    assert.equal((await applyCatalogTail(schema)).applied, history.length, "replay preserves the complete history");
    assert.deepEqual(await catalogHistoryFor(schema), history);
    assert.deepEqual(await rows(), afterRows);
  } finally {
    await vite.close();
  }
});

test("PG17 correction widening refuses missing or drifted method checks without changing the receipt", {
  skip: !PG_TEST_SOCKET, timeout: 300_000,
}, async () => {
  const schema = await correctionPrefix("drift");
  const s = q(schema);
  const history = await catalogHistoryFor(schema);
  const alter = (sql) => state.migrator.query(`ALTER TABLE ${s}.telemetry_classification_correction_links ${sql}`);
  await alter(`DROP CONSTRAINT ${q(correctionCheckName)}`);
  for (const drift of ["missing", "different"]) {
    if (drift === "different") await alter(`ADD CONSTRAINT ${q(correctionCheckName)} CHECK (method_version <> '')`);
    const before = await correctionCheck(schema);
    const client = await state.migrator.connect();
    try {
      await client.query("BEGIN");
      await client.query(`SET LOCAL search_path TO ${s}, pg_catalog`);
      await assert.rejects(client.query(correctionMigration().sql),
        { code: "P1005", message: "classification_correction_method_check_unexpected" }, drift);
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
    await assert.rejects(applyCatalogTail(schema), isCode("POSTGRES_MIGRATION_APPLY_FAILED"), drift);
    assert.deepEqual(await correctionCheck(schema), before);
    assert.deepEqual(await catalogHistoryFor(schema), history);
  }
  await alter(`DROP CONSTRAINT ${q(correctionCheckName)}, ADD CONSTRAINT ${q(correctionCheckName)}
    CHECK (method_version = 'classification-correction-v1')`);
  assert.equal((await applyCatalogTail(schema)).applied, history.length + 1, "only the corrected tail is newly applied");
  assert.deepEqual(await correctionCheck(schema), [v2Check]);
});
