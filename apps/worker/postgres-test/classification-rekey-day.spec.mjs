// Exercise the activation proof's result boundary without a database. The
// PostgreSQL classification suite separately exercises the actual SQL.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";
import analyticsV2Config from "../vitest.analytics-v2.config.mjs";

let vite;
let activation;
before(async () => {
  vite = await createServer({
    root: fileURLToPath(new URL("..", import.meta.url)),
    configFile: false,
    logLevel: "silent",
    plugins: analyticsV2Config.plugins,
    resolve: analyticsV2Config.resolve,
    server: { middlewareMode: true, hmr: false, ws: false, watch: null },
    appType: "custom",
  });
  activation = await vite.ssrLoadModule("/src/postgres-classification-activation.ts");
});
after(async () => { await vite?.close(); });

function proofClient(result, { failQuery = false } = {}) {
  const statements = [];
  const client = {
    async query(sql) {
      statements.push(sql);
      const reply = rows => ({ rows, rowCount: rows.length });
      if (sql.includes("current_setting(")) return reply([{ setting: "on" }]);
      if (sql.includes("SELECT DISTINCT retained.device_id")) return reply([]);
      if (sql.includes("SELECT DISTINCT stream FROM")) return reply([{ stream: 1 }]);
      if (sql.includes("WITH twins AS MATERIALIZED") && sql.includes("rekey_through_day")) {
        if (failQuery) throw new Error("synthetic SQL failure");
        return reply(result);
      }
      if (sql.includes("AS introduced") && sql.includes("classification_rekey_twins")) {
        return reply([{ introduced: "1" }]);
      }
      if (sql.startsWith("CREATE TEMP TABLE")) return { rows: [], rowCount: 1 };
      return reply([]);
    },
    release() {},
  };
  return { client, statements };
}

const input = format => ({
  participantId: "synthetic-participant", deviceId: "synthetic-device", format,
  previousGenerationId: null, generationId: "synthetic-generation",
  predecessorTokenHash: "0".repeat(64), inputRevision: 0, manifestDigest: "1".repeat(64),
  days: [{ day: "2026-10-19", manifestId: "synthetic-prior-manifest" },
    { day: "2026-10-20", manifestId: "synthetic-manifest" }],
});

test("v1.2 rekey refusal carries the final introduced day, with the same proof stage", async () => {
  const { client, statements } = proofClient([{ introduced: "2", rekey_through_day: "2026-10-19" }]);
  await assert.rejects(activation.preparePostgresClassificationActivation(client, '"test"', input(12)), error => {
    assert.ok(error instanceof activation.PostgresClassificationActivationRefusalError);
    assert.equal(error.phase, "rekey");
    assert.equal(error.rekeyThroughDay, "2026-10-19");
    return true;
  });
  const sql = statements.find(statement => statement.includes("rekey_through_day"));
  assert.match(sql, /max\(observed_day\)/u);
  assert.match(sql, /record\.occurrence_id=twin\.occurrence_id/u);
  assert.match(sql, /UNION ALL SELECT twin\.observed_day/u);
});

test("missing, malformed and impossible v1.2 refusal days fail closed", async () => {
  for (const day of [null, undefined, "2026-02-30", "2026-1-01", "0000-01-01", "2026-10-21"]) {
    const { client } = proofClient([{ introduced: "1", rekey_through_day: day }]);
    await assert.rejects(activation.preparePostgresClassificationActivation(client, '"test"', input(12)),
      error => !(error instanceof activation.PostgresClassificationActivationRefusalError));
  }
  for (const rows of [[], [{ introduced: null, rekey_through_day: null }],
    [{ introduced: "0", rekey_through_day: "2026-10-19" }]]) {
    const { client } = proofClient(rows);
    await assert.rejects(activation.preparePostgresClassificationActivation(client, '"test"', input(12)));
  }
});

test("v1.1 refusal remains without a day", async () => {
  const { client } = proofClient([]);
  await assert.rejects(activation.preparePostgresClassificationActivation(client, '"test"', input(11)), error => {
    assert.ok(error instanceof activation.PostgresClassificationActivationRefusalError);
    assert.equal(error.phase, "rekey");
    assert.equal(error.rekeyThroughDay, undefined);
    return true;
  });
});

test("v1.2 SQL failures retain their existing failure stage", async () => {
  const { client } = proofClient([], { failQuery: true });
  const stages = [];
  await assert.rejects(activation.preparePostgresClassificationActivation(client, '"test"', input(12),
    stage => stages.push(stage)), /synthetic SQL failure/u);
  assert.deepEqual(stages, ["rekey_v12_acceptance_count"]);
});
