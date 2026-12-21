import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createModelPerformanceController } from '../apps/local/model-performance-controller.js';
import { isModelPerformanceSnapshot } from '../apps/local/model-performance-snapshots.js';
import { modelPerformanceCatalogDirectory } from '../apps/local/model-performance-worker.js';
import { createCatalogLocalTimingParser, createParser } from '../src/providers/codex/logs.js';
import { modelPerformanceProjection } from '../src/reporting/index.js';
import { createModelPerformanceContext } from '../src/application/index.js';
import { openTimingStore, ingestTimingFile, readTimingRows } from '../src/platform/index.js';
import { createWindowsSyntheticOwnedSource } from '../scripts/lib/windows-synthetic-source-owner.mjs';
import { catalogContextFor } from './helpers/catalog-local-index-fixture.js';
import { extensionSuccessor, manifestTwo, relabelledSuccessor, NOVA_MODEL } from './helpers/catalog-manifest-fixtures.js';

const X3 = await extensionSuccessor(manifestTwo());
const C3 = await catalogContextFor(X3);
const X4 = relabelledSuccessor(X3, { label: 'A reviewed label' });
const C4 = await catalogContextFor(X4);

function fixture(at, model, suffix, { toolFree = false, speed = 'default' } = {}) {
  const thread = 'synthetic-session', turn = `synthetic-turn-${suffix}`;
  const rec = (ms, type, payload) => ({ timestamp: new Date(at + ms).toISOString(), type, payload });
  const event = (ms, type, rest = {}) => rec(ms, 'event_msg', { type, turn_id: turn, ...rest });
  const rows = [
    rec(0, 'event_msg', { type: 'task_started', turn_id: turn }),
    rec(0, 'turn_context', { turn_id: turn, model, effort: 'high', service_tier: speed }),
    event(1000, 'item_completed', { thread_id: thread, item: { type: 'Reasoning' },
      started_at_ms: at + 500, completed_at_ms: at + 1000 }),
    ...(toolFree ? [rec(1000, 'response_item', { type: 'message', role: 'assistant', content: [] })] : []),
    rec(1000, 'token_usage_record', { thread_id: thread, turn_id: turn, response_id: `synthetic-response-${suffix}`,
      usage: { output_tokens: 100, reasoning_output_tokens: 50 },
      turn_token_usage: { output_tokens: 100, reasoning_output_tokens: 50 } }),
    event(1200, 'task_complete', { duration_ms: 1200, time_to_first_token_ms: 200 }),
  ];
  return rows;
}
const lines = rows => rows.map(row => JSON.stringify(row)).join('\n') + '\n';

async function waitFor(controller, predicate, timeout = 15000) {
  const deadline = Date.now() + timeout;
  let value;
  do {
    value = await controller.read('all');
    if (predicate(value)) return value;
    await new Promise(resolve => setTimeout(resolve, 25));
  } while (Date.now() < deadline);
  assert.fail(`performance worker did not reach expected state: ${JSON.stringify(value)}`);
}

test('catalog timing accepts reviewed tokens only and preserves independent timing evidence', () => {
  const at = Date.parse('2026-12-01T12:00:00Z');
  const rows = [ { timestamp: new Date(at).toISOString(), type: 'session_meta', payload: { id: 'synthetic-session' } },
    ...fixture(at, NOVA_MODEL, 'nova', { toolFree: true, speed: 'priority' }) ];
  function parse(factory) {
    const turns = [], parser = factory(Buffer.alloc(32, 1), null, row => turns.push(row));
    rows.forEach((row, index) => parser.line(Buffer.from(JSON.stringify(row)), index, false));
    return turns[0];
  }
  const frozen = parse(createParser);
  const local = parse((key, saved, emit) => createCatalogLocalTimingParser(
    key, saved, emit, [NOVA_MODEL], C3.recognition.recognizedCodexModelId));
  assert.equal(frozen.model, null);
  assert.equal(local.model, NOVA_MODEL);
  assert.equal(local.sample_method, 'receipt');
  assert.equal(local.speed_mode, 'fast');
  assert.equal(local.ttft, 200);
  const unknown = parse((key, saved, emit) => createCatalogLocalTimingParser(key, saved, emit, []));
  assert.equal(unknown.model, null);
  const variant = rows.map(row => row.type === 'turn_context'
    ? { ...row, payload: { ...row.payload, model: NOVA_MODEL.toUpperCase() } } : row);
  const rejected = [], parser = createCatalogLocalTimingParser(Buffer.alloc(32, 1), null,
    row => rejected.push(row), [NOVA_MODEL], C3.recognition.recognizedCodexModelId);
  variant.forEach((row, index) => parser.line(Buffer.from(JSON.stringify(row)), index, false));
  assert.equal(rejected[0].model, null, 'manifest-only names require exact spelling');
  const snapshot = modelPerformanceProjection([local, { ...local, model: 'gpt-test-unreviewed' }], {
    now: at + 2000, speedMode: 'fast', catalogModels: C3.models,
  });
  assert.equal(snapshot.models.length, 1);
  assert.equal(snapshot.models[0].id, NOVA_MODEL);
  assert.equal(isModelPerformanceSnapshot(snapshot), false);
  assert.equal(isModelPerformanceSnapshot(snapshot, C3.models), true);
  const tampered = structuredClone(snapshot);
  tampered.models[0].label = 'unreviewed label';
  assert.equal(isModelPerformanceSnapshot(tampered, C3.models), false);
  assert.throws(() => modelPerformanceProjection([], { catalogModels: [{ id: 'x', provider: 'openai_codex', label: 'x\n' }] }), /invalid_performance_catalog/u);
});

test('catalog timing uses the qualified tool-free fallback only once', () => {
  const at = Date.parse('2026-12-01T12:00:00Z'), thread = 'synthetic-session', turn = 'synthetic-turn';
  const rec = (ms, type, payload) => ({ timestamp: new Date(at + ms).toISOString(), type, payload });
  const event = (ms, type, fields = {}) => rec(ms, 'event_msg', { type, turn_id: turn, ...fields });
  const count = (ms, total, last) => rec(ms, 'event_msg', { type: 'token_count', info: {
    total_token_usage: { output_tokens: total, reasoning_output_tokens: total / 2 },
    last_token_usage: { output_tokens: last, reasoning_output_tokens: last / 2 },
  } });
  const rows = [rec(0, 'session_meta', { id: thread }), count(0, 1000, 10), event(0, 'task_started'),
    rec(0, 'turn_context', { turn_id: turn, model: NOVA_MODEL, effort: 'high', service_tier: 'default' }),
    event(1000, 'item_completed', { thread_id: thread, item: { type: 'AgentMessage' }, completed_at_ms: at + 1000 }),
    rec(1000, 'response_item', { type: 'message', role: 'assistant', content: [] }),
    count(1000, 1120, 120), event(1200, 'task_complete', { duration_ms: 1200, time_to_first_token_ms: 200 })];
  function parse(source) {
    const turns = [], parser = createCatalogLocalTimingParser(Buffer.alloc(32, 1), null,
      row => turns.push(row), [NOVA_MODEL], C3.recognition.recognizedCodexModelId);
    source.forEach((row, index) => parser.line(Buffer.from(JSON.stringify(row)), index, false));
    return turns[0];
  }
  const measured = parse(rows);
  assert.equal(measured.sample_method, 'tool_free');
  assert.equal(measured.sample_tokens, 120);
  assert.equal(measured.sample_duration, 1200);
  const result = modelPerformanceProjection([measured], { now: at + 2000, catalogModels: C3.models });
  assert.equal(result.models[0].turns, 1);
  assert.equal(result.models[0].toolFreeTurns, 1);
  assert.equal(result.models[0].speed[0].points[0].median, 100);
  const withTool = rows.slice();
  withTool.splice(5, 0, rec(500, 'response_item', { type: 'function_call' }));
  assert.equal(parse(withTool).sample_method, null);
});

test('local catalog store rejects forks and rollback, replays safely on a successor', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'catalog-timing-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const primaryContext = createModelPerformanceContext({ openStore: openTimingStore, catalogContext: C3 });
  const nextContext = createModelPerformanceContext({ openStore: openTimingStore, catalogContext: C4 });
  const primary = await primaryContext.open(join(root, 'primary'));
  const dir = join(root, 'local');
  const source = join(root, 'synthetic.jsonl');
  const at = Date.parse('2026-12-01T12:00:00Z');
  await writeFile(source, lines([{ timestamp: new Date(at).toISOString(), type: 'session_meta',
    payload: { id: 'synthetic-session' } }, ...fixture(at, NOVA_MODEL, 'nova')]), { mode: 0o600 });
  let store = await primaryContext.openCatalogLocal(dir, primary.key);
  try {
    await ingestTimingFile(store, source);
    assert.equal(readTimingRows(store)[0].model, NOVA_MODEL);
    assert.equal(store.db.prepare('PRAGMA user_version').get().user_version, 8);
  } finally { store.close(); }
  const fork = createModelPerformanceContext({ openStore: openTimingStore, catalogContext: { ...C3, manifestDigest: '0'.repeat(64) } });
  await assert.rejects(fork.openCatalogLocal(dir, primary.key), /incompatible_catalog_identity/u);
  store = await nextContext.openCatalogLocal(dir, primary.key);
  try {
    const before = readTimingRows(store, { withRevision: true });
    assert.equal(before.rows[0].model, NOVA_MODEL);
    const abort = new AbortController();
    await assert.rejects(ingestTimingFile(store, source, { signal: abort.signal, onReadLine: () => abort.abort() }), /cancelled/u);
    assert.deepEqual(readTimingRows(store, { withRevision: true }), before);
    assert.equal((await ingestTimingFile(store, source)).invalidated, true);
    assert.equal(readTimingRows(store).length, 1);
  } finally { store.close(); primary.close(); }
  const reopenedPrimary = await primaryContext.open(join(root, 'primary'));
  try { await assert.rejects(primaryContext.openCatalogLocal(dir, reopenedPrimary.key), /incompatible_catalog_identity/u); }
  finally { reopenedPrimary.close(); }
});

test('worker adopts a reviewed model locally while frozen performance sharing stays byte-identical', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'catalog-performance-worker-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const codexHome = join(root, 'codex'), directory = join(root, 'timing');
  await mkdir(join(codexHome, 'sessions'), { recursive: true });
  await mkdir(directory, { mode: 0o700 });
  const at = Date.now() - 5000;
  const source = join(codexHome, 'sessions', 'synthetic.jsonl');
  const rows = [{ timestamp: new Date(at).toISOString(), type: 'session_meta', payload: { id: 'synthetic-session' } },
    ...fixture(at, 'gpt-5.6-sol', 'legacy'),
    ...fixture(at + 1300, NOVA_MODEL, 'nova', { toolFree: true, speed: 'priority' }),
    ...fixture(at + 2600, 'gpt-test-unreviewed', 'unknown', { speed: 'priority' })];
  if (process.platform === 'win32') createWindowsSyntheticOwnedSource(source, lines(rows));
  else await writeFile(source, lines(rows), { mode: 0o600 });
  const options = { directory, codexHome };
  const day = new Date(at).toISOString().slice(0, 10);
  const nowEpoch = Date.now();
  let controller = createModelPerformanceController(options);
  try {
    let before = await waitFor(controller, value => value.status === 'ready' && !value.collecting && !value.stale);
    assert.deepEqual(before.models.map(model => model.id), ['gpt-5.6-sol']);
    const sharedBefore = await controller.preparePerformanceDay({ day, nowEpoch });
    assert.ok(sharedBefore.records.length > 0);
    await controller.close();
    controller = createModelPerformanceController({ ...options, catalogContext: C3 });
    const local = await waitFor(controller, value => value.status === 'ready' && !value.collecting && !value.stale
      && value.models.some(model => model.id === 'gpt-5.6-sol'));
    assert.equal(local.models.reduce((total, model) => total + model.turns, 0), 1);
    const fastDeadline = Date.now() + 15000;
    let fast;
    do {
      fast = await controller.read('all', { speedMode: 'fast' });
      if (fast.status === 'ready' && !fast.collecting && !fast.stale && fast.models.length) break;
      await new Promise(resolve => setTimeout(resolve, 25));
    } while (Date.now() < fastDeadline);
    assert.deepEqual(fast.models.map(model => model.id), [NOVA_MODEL]);
    assert.equal(fast.models[0].turns, 1);
    assert.equal(fast.models[0].label, C3.models.find(model => model.id === NOVA_MODEL).label);
    assert.equal(fast.excludedUnknownTurns, 0, 'unreviewed models never enter mode coverage');
    assert.deepEqual(await controller.preparePerformanceDay({ day, nowEpoch }), sharedBefore);
    await controller.close();
    // A newer catalog cannot reconstruct a vanished source. Previously proven
    // local measurements remain readable, marked stale until replay can finish.
    await rename(source, join(root, 'preserved-synthetic.jsonl'));
    controller = createModelPerformanceController({ ...options, catalogContext: C4 });
    let restored;
    const deadline = Date.now() + 15000;
    do {
      restored = await controller.read('all', { speedMode: 'fast' });
      if (restored.status === 'ready' && restored.stale && restored.models.length) break;
      await new Promise(resolve => setTimeout(resolve, 25));
    } while (Date.now() < deadline);
    assert.equal(restored.stale, true);
    assert.equal(restored.models[0].id, NOVA_MODEL);
    assert.equal(restored.models[0].turns, 1);
    assert.deepEqual(await controller.preparePerformanceDay({ day, nowEpoch }), sharedBefore);
    assert.ok(!JSON.stringify(restored).includes('synthetic-session'));
  } finally { await controller.close(); }
  assert.equal(modelPerformanceCatalogDirectory({ directory: '/private/timing/source-x', timingRoot: '/private/timing', platform: 'win32' }),
    '/private/inference-timing-catalog-local-v1/source-x');
});
