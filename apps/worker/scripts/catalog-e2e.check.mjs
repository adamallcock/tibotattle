import assert from "node:assert/strict";
import { test } from "node:test";
import { postgresTestEndpoint } from "../postgres-test/staged-migrations-harness.mjs";
import { runCatalogE2e, runCatalogE2eReplay } from "./catalog-e2e.mjs";

const endpoint = await postgresTestEndpoint();
const noPostgres = endpoint === null ? "set PG_TEST_SOCKET or PG_TEST_HOST to a local PostgreSQL 17" : false;
test("PostgreSQL accepts, binds and pins the complete signed synthetic sequence", {
  skip: noPostgres,
}, async () => {
  const result = await runCatalogE2e();
  assert.deepEqual(result.versions.map(({ version }) => version), [3, 4, 5, 6, 7, 8, 9, 10]);
  assert.deepEqual(result.versions[0].delta, []);
  for (const item of result.versions.slice(1)) assert.ok(item.delta.length > 0);
});

test("built jobs replay, review and serve real signed catalog changes over retained source", {
  skip: noPostgres || (process.env.CATALOG_E2E_BUNDLED !== "1"
    ? "build cloud-run and set CATALOG_E2E_BUNDLED=1 to run the bundled replay" : false),
  timeout: 1_800_000,
}, async () => {
  const result = await runCatalogE2eReplay();
  assert.deepEqual(result.runs.map(({ version }) => version), [3, 4, 5, 6, 7, 8, 9, 10]);
});
