// Disposable PostgreSQL 17 roles. A local superuser changes roles on connect.
// Neither identity can log in. Drop the test schema before dropping its roles.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import pg from "pg";
import { grantAndVerifyRuntimePrivileges } from "../../cloud-run/postgres-runtime-grants.mjs";
import { postgresTestEndpoint } from "../staged-migrations-harness.mjs";

const policy = await readFile(new URL("../../postgres/catalog-operator-grants.sql", import.meta.url), "utf8");

export async function createCatalogTestRoles(pool, schema) {
  const endpoint = await postgresTestEndpoint();
  if (!endpoint) throw new Error("CATALOG_E2E_LOCAL_POSTGRES_REQUIRED");
  const tag = randomBytes(8).toString("hex");
  const runtime = "catalog_reader_" + tag;
  const operator = "catalog_operator_" + tag;
  // Both CREATEs share a single implicit transaction.
  await pool.query(`CREATE ROLE ${runtime} NOLOGIN; CREATE ROLE ${operator} NOLOGIN`);
  const options = role => `-c search_path=pg_catalog -c role=${role}`;
  const scoped = role => new pg.Pool({ ...endpoint, ssl: false, options: options(role), max: 4,
    connectionTimeoutMillis: 5000 });
  const reader = scoped(runtime);
  const writer = scoped(operator);
  return {
    runtime, operator, reader, writer, runtimeOptions: options(runtime), operatorOptions: options(operator),
    async grantRuntime() {
      await grantAndVerifyRuntimePrivileges(pool, { role: "primary", schema, runtimeRole: runtime, codePrefix: "" });
      assert.equal((await reader.query("SELECT current_user AS role")).rows[0].role, runtime);
    },
    async grantOperator({ database = endpoint.database, account = operator, runtimeRole = runtime, searchPath } = {}) {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        if (searchPath !== undefined) await client.query("SELECT pg_catalog.set_config('search_path', $1, true)", [searchPath]);
        await client.query(`SELECT set_config('tibotattle.catalog_database',$1,true),
          set_config('tibotattle.catalog_schema',$2,true),set_config('tibotattle.catalog_runtime',$3,true),
          set_config('tibotattle.catalog_operator',$4,true)`, [database, schema, runtimeRole, account]);
        await client.query(policy);
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      } finally {
        client.release();
      }
      assert.equal((await writer.query("SELECT current_user AS role")).rows[0].role, operator);
    },
    async close() {
      await Promise.all([reader.end(), writer.end()]);
      await pool.query(`DROP ROLE ${operator}, ${runtime}`);
    },
  };
}
