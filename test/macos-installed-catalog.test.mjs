import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmod, link, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { checkColdCatalog, checkOfflineCatalog, checkSavedCatalog, expectedInstalledCatalog,
  waitForInstalledCatalog } from '../scripts/lib/macos-installed-catalog.mjs';

const source = { version: 3, digest: '1'.repeat(64), text: '{"synthetic":true}' };
function fixture(loaded) {
  return {
    schemaVersion: 'local-model-catalog-v1',
    active: loaded ? { source: 'fetched', manifestVersion: source.version, manifestDigest: source.digest }
      : { source: 'compiled', manifestVersion: null, manifestDigest: null },
    candidate: null, pending: null, models: [{ id: 'synthetic' }],
    feed: { state: 'idle', reason: null, counters: { attempts: loaded ? 1 : 0, persistFailed: 0 },
      consecutiveFailures: 0, lastAttemptAt: loaded ? '2026-12-22T01:01:00.000Z' : null,
      lastSuccessAt: loaded ? '2026-12-22T01:01:02.000Z' : null },
  };
}
function view(dto) {
  return { async evaluate(expression) {
    assert.match(expression, /fetch\('\/api\/local\/catalog'/u);
    assert.match(expression, /cache: 'no-store'/u);
    assert.match(expression, /redirect: 'error'/u);
    return structuredClone(dto);
  } };
}

test('the installed expectation follows the signed, promoted catalog in the runner', async () => {
  const latest = await expectedInstalledCatalog();
  assert.equal(latest.path, 'catalog/v1/latest.json');
  assert.ok(latest.version >= 3);
  assert.match(latest.digest, /^[a-f0-9]{64}$/u);
  assert.match(latest.sha256, /^[a-f0-9]{64}$/u);
  assert.equal(JSON.parse(latest.text).format, 'catalog-envelope-v1');
});

test('check a cold boot, wait for actual selection, and verify a warm offline restart', async () => {
  const cold = fixture(false);
  const online = fixture(true);
  await checkColdCatalog(view(cold));
  await assert.rejects(checkColdCatalog(view(online)), { emptyProfileStage: 'catalog_compiled' });
  let time = 0;
  const dashboard = { evaluate: expression => view(time === 0 ? cold : online).evaluate(expression) };
  const confirmed = await waitForInstalledCatalog(dashboard, source, {
    now: () => time, wait: async ms => { time += ms; },
  });
  assert.ok(time > 0);
  assert.deepEqual(confirmed, online);
  await checkOfflineCatalog(view(online), source, confirmed);
  await assert.rejects(waitForInstalledCatalog(view(cold), source, {
    now: () => time, wait: async () => { time += 300_001; },
  }), { emptyProfileStage: 'catalog_timeout' });
});

test('refuse a stale or failed check, unsigned fallback and model or timing changes across restart', async () => {
  const online = fixture(true);
  for (const change of [
    v => { v.active.manifestDigest = '2'.repeat(64); },
    v => { v.active.manifestVersion = 4; },
    v => { v.active.source = 'compiled'; },
    v => { v.candidate = { manifestVersion: 4 }; },
    v => { v.feed.counters.attempts = 2; },
    v => { v.feed.counters.persistFailed = 1; },
    v => { v.feed.lastSuccessAt = null; },
    v => { v.feed.state = 'read_only'; },
    v => { v.feed.consecutiveFailures = 1; },
    v => { v.feed.lastAttemptAt = '2026-12-22T01:01:01.000Z'; },
    v => { v.models[0].id = 'different'; },
  ]) {
    const next = structuredClone(online);
    change(next);
    await assert.rejects(checkOfflineCatalog(view(next), source, online), /qualification failed/u);
  }
});

test('the held file must be the reviewed envelope in a private regular file', async t => {
  const profile = await mkdtemp(join(await realpath(tmpdir()), 'mac-catalog-'));
  t.after(() => rm(profile, { recursive: true, force: true }));
  const folder = join(profile, 'companion-state', 'private');
  await mkdir(folder, { recursive: true, mode: 0o700 });
  const file = join(folder, 'catalog-manifests-v1.json');
  const state = { schemaVersion: 'local-catalog-manifests-v1', confirmed: JSON.parse(source.text),
    candidate: null, pending: null };
  await assert.rejects(checkSavedCatalog(profile, source));
  await writeFile(file, JSON.stringify(state), { mode: 0o600 });
  if (typeof process.getuid !== 'function') {
    await assert.rejects(checkSavedCatalog(profile, source));
    return;
  }
  await checkSavedCatalog(profile, source);
  await assert.rejects(checkSavedCatalog(profile, { text: '{}' }), { emptyProfileStage: 'catalog_persistence' });
  await chmod(file, 0o644);
  await assert.rejects(checkSavedCatalog(profile, source), { emptyProfileStage: 'catalog_file' });
  await chmod(file, 0o600);
  await link(file, join(folder, 'other'));
  await assert.rejects(checkSavedCatalog(profile, source), { emptyProfileStage: 'catalog_file' });
});
