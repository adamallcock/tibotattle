// The advisory hold follows the same participant/device deletion lifecycle as
// v1.2 predecessors. A hold is never an authorization or an activation receipt.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { after, test } from "node:test";
import pg from "pg";
import { applyPostgresMigrations } from "../scripts/postgres-migrations.mjs";
import { applyMigrationsBefore } from "./promoted-migration-prefix.mjs";
import { postgresTestEndpoint } from "./staged-migrations-harness.mjs";

const endpoint = await postgresTestEndpoint();
const target = "0081_telemetry_v12_activation_holds.sql";
const skip = endpoint === null ? "set PG_TEST_SOCKET or PG_TEST_HOST to a local PostgreSQL 17" : false;
let pool;
let schema;

after(async () => {
  if (pool) {
    if (schema) await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await pool.end();
  }
});

test("PG17 activation holds are additive, device scoped, constrained and erased with their owners", {
  skip, timeout: 180_000,
}, async () => {
  pool = new pg.Pool({ ...endpoint, max: 2, application_name: "synthetic-activation-holds" });
  const server = await pool.query("SHOW server_version_num");
  assert.ok(Number(server.rows[0].server_version_num) >= 170000 && Number(server.rows[0].server_version_num) < 180000);
  schema = `holds_${randomBytes(6).toString("hex")}`;
  await pool.query(`CREATE SCHEMA "${schema}"`);
  const table = name => `"${schema}"."${name}"`;
  const prefix = await applyMigrationsBefore({ role: "primary", schema, pool, name: target });
  assert.equal(prefix.applied, 80);
  assert.equal((await pool.query("SELECT to_regclass($1)::text AS name", [table("telemetry_v12_activation_holds")])).rows[0].name, null);
  const applied = await applyPostgresMigrations({ role: "primary", schema, pool });
  assert.equal(applied.applied, 82);
  assert.equal(applied.migrations.at(-2).name, target);
  assert.equal(applied.migrations.at(-1).name, "0082_telemetry_v12_day_registrations.sql");
  const history = table("_tibotattle_migration_history");
  const receipts = async () => (await pool.query(`SELECT version, name, checksum_sha256, applied_at::text AS applied_at
    FROM ${history} ORDER BY version`)).rows;
  const committed = await receipts();
  assert.equal(committed.length, 82);
  assert.equal(committed.at(-2).name, target);
  assert.equal((await applyPostgresMigrations({ role: "primary", schema, pool })).applied, 82);
  assert.deepEqual(await receipts(), committed, "reapplying the chain changes no receipts");

  for (const id of ["p1", "p2"]) {
    await pool.query(`INSERT INTO ${table("participants")} (id, owner_kind, state, created_at)
      VALUES ($1,'social','active','2026-12-01T00:00:00Z')`, [id]);
    await pool.query(`INSERT INTO ${table("web_sessions")}
      (id, participant_id, secret_hash, csrf_hash, issued_at, expires_at, last_used_at)
      VALUES ($1,$2,$3,$3,'2026-12-01','2027-01-01','2026-12-01')`, [`s-${id}`, id, Buffer.alloc(32)]);
    await pool.query(`INSERT INTO ${table("device_pairings")}
      (id, participant_id, issued_by_session_id, secret_hash, consent_version, transport_consent_version,
       state, issued_at, expires_at)
      VALUES ($1,$2,$3,$4,'synthetic','synthetic','consumed','2026-12-01','2027-01-01')`,
    [`pair-${id}`, id, `s-${id}`, Buffer.alloc(32)]);
    await pool.query(`INSERT INTO ${table("device_credentials")}
      (id, participant_id, authority_kind, paired_via_pairing_id, secret_hash, state, issued_at, expires_at, last_used_at)
      VALUES ($1,$2,'social',$3,$4,'active','2026-12-01','2027-01-01','2026-12-01')`,
    [`d-${id}`, id, `pair-${id}`, Buffer.alloc(32)]);
  }
  const holds = table("telemetry_v12_activation_holds");
  const insert = (participant, device, digest, evidence = "9".repeat(64)) => pool.query(`INSERT INTO ${holds}
    (participant_id, device_id, held_through_day, refused_manifest_digest, refused_evidence_digest, updated_at)
    VALUES ($1,$2,'2026-10-20',$3,$4,'2026-12-01')`, [participant, device, digest, evidence]);
  const failsWith = code => error => error?.code === code;
  await assert.rejects(insert("p1", "d-p1", "A".repeat(64)), failsWith("23514"), "lowercase hex only");
  await assert.rejects(insert("p1", "d-p1", "a".repeat(63)), failsWith("23514"), "complete digest required");
  await assert.rejects(insert("p1", "missing-device", "a".repeat(64)), failsWith("23503"), "device must exist");
  await assert.rejects(insert("missing-participant", "d-p1", "a".repeat(64)), failsWith("23503"), "participant must exist");
  await assert.rejects(insert("p1", "d-p1", "a".repeat(64), "invalid"), failsWith("23514"), "evidence must be a digest");
  await insert("p1", "d-p1", "a".repeat(64));
  await insert("p2", "d-p2", "b".repeat(64));
  await assert.rejects(insert("p1", "d-p1", "a".repeat(64)), failsWith("23505"), "one hold per pair");
  await pool.query(`UPDATE ${holds} SET held_through_day='2026-10-21', refused_manifest_digest=$1
    WHERE participant_id='p1' AND device_id='d-p1'`, ["c".repeat(64)]);
  await pool.query(`DELETE FROM ${table("device_credentials")} WHERE id='d-p1'`);
  assert.deepEqual((await pool.query(`SELECT participant_id FROM ${holds} ORDER BY participant_id`)).rows,
    [{ participant_id: "p2" }], "device deletion removes only its hold");
  await pool.query(`DELETE FROM ${table("participants")} WHERE id='p2'`);
  assert.equal((await pool.query(`SELECT count(*)::int AS count FROM ${holds}`)).rows[0].count, 0,
    "participant erasure removes its hold");
});
