// A registration is an advisory pointer to an exact retained manifest. It does
// not backfill, mutate READY evidence, or establish activation authority.
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { after, test } from "node:test";
import pg from "pg";
import { applyPostgresMigrations } from "../scripts/postgres-migrations.mjs";
import { applyMigrationsBefore } from "./promoted-migration-prefix.mjs";
import { postgresTestEndpoint } from "./staged-migrations-harness.mjs";

const endpoint = await postgresTestEndpoint();
const target = "0082_telemetry_v12_day_registrations.sql";
const skip = endpoint === null ? "set PG_TEST_SOCKET or PG_TEST_HOST to a local PostgreSQL 17" : false;
let pool;
let schema;

after(async () => {
  if (pool) {
    if (schema) await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await pool.end();
  }
});

test("PG17 day registrations are additive, exact, replaceable and cascade with their manifest", {
  skip, timeout: 180_000,
}, async () => {
  pool = new pg.Pool({ ...endpoint, max: 2, application_name: "synthetic-day-registrations" });
  const version = Number((await pool.query("SHOW server_version_num")).rows[0].server_version_num);
  assert.ok(version >= 170000 && version < 180000);
  schema = `registrations_${randomBytes(6).toString("hex")}`;
  await pool.query(`CREATE SCHEMA "${schema}"`);
  const table = name => `"${schema}"."${name}"`;
  const failsWith = code => error => error?.code === code;
  const prefix = await applyMigrationsBefore({ role: "primary", schema, pool, name: target });
  assert.equal(prefix.applied, 81);
  assert.equal((await pool.query("SELECT to_regclass($1)::text AS name", [table("telemetry_v12_day_registrations")])).rows[0].name, null);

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
  const manifests = table("telemetry_v12_day_manifests");
  const registrations = table("telemetry_v12_day_registrations");
  const day = "2026-10-20", readyId = randomUUID(), stagedId = randomUUID();
  const readyDigest = "a".repeat(64), stagedDigest = "b".repeat(64);
  const insertManifest = (id, digest) => pool.query(`INSERT INTO ${manifests}
    (id,participant_id,device_id,chunk_day,manifest_digest,parser_version,manifest_json,
     expected_chunk_count,state,created_at)
    VALUES ($1,'p1','d-p1',$2::date,$3,'synthetic',$4,0,'staged','2026-12-01')`,
  [id, day, digest, JSON.stringify({ day, chunks: [] })]);
  await insertManifest(readyId, readyDigest);
  await pool.query(`UPDATE ${manifests} SET state='ready',ready_at='2026-12-01' WHERE id=$1`, [readyId]);
  await insertManifest(stagedId, stagedDigest);
  const readManifest = async () => (await pool.query(`SELECT to_jsonb(m) AS row FROM ${manifests} m ORDER BY id`)).rows;
  const before = await readManifest();

  const applied = await applyPostgresMigrations({ role: "primary", schema, pool });
  assert.equal(applied.applied, 82);
  assert.equal(applied.migrations.at(-1).name, target);
  assert.deepEqual(await readManifest(), before, "migration preserves existing manifests");
  assert.equal((await pool.query(`SELECT count(*)::int AS count FROM ${registrations}`)).rows[0].count, 0,
    "existing manifests are not implicitly registered");
  const columns = (await pool.query(`SELECT column_name,is_nullable FROM information_schema.columns
    WHERE table_schema=$1 AND table_name='telemetry_v12_day_registrations' ORDER BY ordinal_position`, [schema])).rows;
  assert.deepEqual(columns, ["participant_id", "device_id", "chunk_day", "manifest_digest"]
    .map(column_name => ({ column_name, is_nullable: "NO" })));

  const register = (participant, device, date, digest) => pool.query(`INSERT INTO ${registrations}
    (participant_id,device_id,chunk_day,manifest_digest) VALUES ($1,$2,$3::date,$4)`,
  [participant, device, date, digest]);
  await assert.rejects(register("p2", "d-p1", day, readyDigest), failsWith("23503"), "wrong participant");
  await assert.rejects(register("p1", "d-p2", day, readyDigest), failsWith("23503"), "wrong device");
  await assert.rejects(register("p1", "d-p1", "2026-10-21", readyDigest), failsWith("23503"), "wrong day");
  await assert.rejects(register("p1", "d-p1", day, "c".repeat(64)), failsWith("23503"), "unknown digest");
  await register("p1", "d-p1", day, readyDigest);
  await assert.rejects(register("p1", "d-p1", day, stagedDigest), failsWith("23505"), "one pointer per device day");
  await pool.query(`UPDATE ${registrations} SET manifest_digest=$1 WHERE participant_id='p1' AND device_id='d-p1'`,
    [stagedDigest]);
  assert.deepEqual(await readManifest(), before, "changing a pointer leaves both manifests untouched");
  await assert.rejects(pool.query(`UPDATE ${manifests} SET parser_version='changed' WHERE id=$1`, [readyId]),
    failsWith("P1005"), "READY evidence remains immutable");
  await pool.query(`DELETE FROM ${manifests} WHERE id=$1`, [stagedId]);
  assert.equal((await pool.query(`SELECT count(*)::int AS count FROM ${registrations}`)).rows[0].count, 0,
    "deleting the referenced staged manifest cascades its pointer");
  await register("p1", "d-p1", day, readyDigest);
  assert.equal((await applyPostgresMigrations({ role: "primary", schema, pool })).applied, 82);
});
