import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { modelPerformanceProjection } from '../src/reporting/index.js';
import { createModelPerformanceController } from '../apps/local/model-performance-controller.js';
import { createModelPerformanceSnapshotStore, isModelPerformanceSnapshot,
  MODEL_PERFORMANCE_MAX_WINDOWS } from '../apps/local/model-performance-snapshots.js';
import { modelPerformanceSupplementDirectory } from '../apps/local/model-performance-worker.js';
import { createWindowsFilesystemAdapter, loadWindowsSourceReadBinding } from '../src/platform/windows-filesystem.js';
import { createWindowsSyntheticOwnedSource } from '../scripts/lib/windows-synthetic-source-owner.mjs';

const NOW = Date.parse('2026-09-09T12:00:00Z'), DAY = 86400000;
const row = (patch = {}) => ({ at: NOW, speed_mode: 'standard', model: 'gpt-5.6-sol', sample_method: 'receipt',
  sample_tokens: 100, sample_duration: 1000, sample_responses: 1, sample_total_responses: 2,
  ttft: 5000, ...patch });
test('GPT-6 Sol and Luna retain separate model generations and observed speed modes', () => {
  const rows = ['sol', 'luna'].flatMap(name => [
    row({ model: `gpt-5.6-${name}`, sample_tokens: 100 }),
    row({ model: `gpt-6-${name}`, sample_tokens: 200 }),
    row({ model: `gpt-6-${name}`, speed_mode: 'fast', sample_tokens: 300 }),
    row({ model: `gpt-6-${name}`, speed_mode: 'unknown' }),
    row({ model: `gpt-6-${name}-unreviewed`, sample_tokens: 99999 }),
  ]);
  const standard = modelPerformanceProjection(rows, { now: NOW });
  const fast = modelPerformanceProjection(rows, { now: NOW, speedMode: 'fast' });
  assert.equal(isModelPerformanceSnapshot(standard), true);
  assert.equal(isModelPerformanceSnapshot(fast), true);
  assert.equal(standard.models.length, 4);
  assert.equal(fast.models.length, 2);
  assert.equal(standard.excludedUnknownTurns, 2);
  assert.equal(fast.excludedUnknownTurns, 2);
  for (const [name, label] of [['sol', 'Sol'], ['luna', 'Luna']]) {
    const prior = standard.models.find(model => model.id === `gpt-5.6-${name}`);
    const current = standard.models.find(model => model.id === `gpt-6-${name}`);
    assert.equal(prior.label, label);
    assert.equal(current.label, `GPT-6 ${label}`);
    assert.equal(prior.turns, 1);
    assert.equal(current.turns, 1);
    assert.equal(prior.speed[0].points[0].median, 100);
    assert.equal(current.speed[0].points[0].median, 200);
    assert.equal(fast.models.find(model => model.id === current.id).speed[0].points[0].median, 300);
    const mislabeled = structuredClone(standard);
    mislabeled.models.find(model => model.id === current.id).label = label;
    assert.equal(isModelPerformanceSnapshot(mislabeled), false);
  }
});
test('GPT-6.1 Sol keeps its own timing population and refuses unreviewed identities', () => {
  const result = modelPerformanceProjection([
    row({ model: 'gpt-6-sol', sample_tokens: 200 }),
    row({ model: 'gpt-6.1-sol', sample_tokens: 400 }),
    row({ model: 'gpt-6.1-sol-unreviewed', sample_tokens: 99999 }),
  ], { now: NOW });
  assert.equal(isModelPerformanceSnapshot(result), true);
  assert.equal(result.models.length, 2);
  assert.deepEqual(result.models.map(model => [model.id, model.label, model.turns,
    model.speed[0].points[0].median]), [
    ['gpt-6.1-sol', 'GPT-6.1 Sol', 1, 400], ['gpt-6-sol', 'GPT-6 Sol', 1, 200],
  ]);
});
test('GPT-6.1 Terra has a distinct validated population without relabeling unknown speed or suffixes', () => {
  const rows = [
    row({ model: 'gpt-5.6-terra', sample_tokens: 100 }),
    row({ model: 'gpt-6.1-terra', sample_tokens: 200 }),
    row({ model: 'gpt-6.1-terra', speed_mode: 'fast', sample_tokens: 300 }),
    row({ model: 'gpt-6.1-terra', speed_mode: 'unknown', sample_tokens: 400 }),
    row({ model: 'gpt-6.1-terra-unreviewed', sample_tokens: 99999 }),
  ];
  const standard = modelPerformanceProjection(rows, { now: NOW });
  const fast = modelPerformanceProjection(rows, { now: NOW, speedMode: 'fast' });
  assert.equal(isModelPerformanceSnapshot(standard), true);
  assert.equal(isModelPerformanceSnapshot(fast), true);
  assert.equal(standard.models.length, 2);
  assert.equal(standard.excludedUnknownTurns, 1);
  const prior = standard.models.find(model => model.id === 'gpt-5.6-terra');
  const current = standard.models.find(model => model.id === 'gpt-6.1-terra');
  assert.equal(prior.label, 'Terra');
  assert.equal(prior.speed[0].points[0].median, 100);
  assert.equal(current.label, 'GPT-6.1 Terra');
  assert.equal(current.turns, 1);
  assert.equal(current.speed[0].points[0].median, 200);
  assert.equal(fast.models.length, 1);
  assert.equal(fast.models[0].id, 'gpt-6.1-terra');
  assert.equal(fast.models[0].turns, 1);
  assert.equal(fast.models[0].speed[0].points[0].median, 300);
  for (const patch of [{ label: 'Terra' }, { id: 'gpt-6.1-terra-unreviewed' }]) {
    const invalid = structuredClone(standard);
    Object.assign(invalid.models.find(model => model.id === 'gpt-6.1-terra'), patch);
    assert.equal(isModelPerformanceSnapshot(invalid), false);
  }
});
test('GPT-6.2 timing snapshots keep reviewed model identities and captured modes distinct', () => {
  const modelIds = ['gpt-6.2-astra', 'gpt-6.2-sol', 'gpt-6-astra', 'gpt-6.1-sol'];
  const rows = modelIds.flatMap((model, index) => [
    row({ model, sample_tokens: 100 * (index + 1) }),
    row({ model, speed_mode: 'ultrafast', sample_tokens: 200 * (index + 1) }),
    row({ model: `${model}-unreviewed`, sample_tokens: 99999 }),
  ]);
  rows.push(row({ model: 'gpt-6.2-astra-law', sample_tokens: 500 }));
  for (const [speedMode, scale] of [['standard', 100], ['ultrafast', 200]]) {
    const snapshot = modelPerformanceProjection(rows, { now: NOW, speedMode });
    assert.equal(isModelPerformanceSnapshot(snapshot), true);
    const measurement = model => [model.label, model.turns, model.speed[0].points[0].median];
    const byId = Object.fromEntries(snapshot.models.map(model => [model.id, measurement(model)]));
    assert.deepEqual(byId, {
      'gpt-6.2-astra': ['GPT-6.2 Astra', 1, scale],
      'gpt-6.2-sol': ['GPT-6.2 Sol', 1, 2 * scale],
      'gpt-6-astra': ['Astra', 1, 3 * scale],
      'gpt-6.1-sol': ['GPT-6.1 Sol', 1, 4 * scale],
      ...(speedMode === 'standard' ? { 'gpt-6.2-astra-law': ['GPT-6.2 Astra for Law', 1, 500] } : {}),
    });
    const invalid = structuredClone(snapshot);
    invalid.models.find(model => model.id === 'gpt-6.2-sol').label = 'GPT-6.1 Sol';
    assert.equal(isModelPerformanceSnapshot(invalid), false);
  }
});

test('Windows supplemental timing store avoids the primary guard ancestors', () => {
  const timingRoot = join('/state', 'inference-timing-v2');
  const directory = join(timingRoot, 'source-0123456789abcdef');
  assert.equal(modelPerformanceSupplementDirectory({ directory, timingRoot, platform: 'win32' }),
    join('/state', 'inference-timing-tool-free-v1', 'source-0123456789abcdef'));
  assert.equal(modelPerformanceSupplementDirectory({ directory, timingRoot, platform: 'darwin' }),
    join(directory, 'tool-free-v1'));
});
test('period coverage is independent and combines compatible speed evidence', () => {
  const rows = [row(), row({ sample_method: 'legacy', sample_tokens: 200 }),
    row({ sample_duration: null }), row({ ttft: null }), row({ at: NOW - 8 * DAY }),
    row({ model: 'unknown-private-model' }), row({ at: NOW + 1 })];
  const result = modelPerformanceProjection(rows, { period: '7', now: NOW });
  const m = result.models[0];
  assert.equal(m.turns, 4); assert.equal(m.speedTurns, 3); assert.equal(m.ttftTurns, 3);
  assert.equal(m.timedResponses, 3); assert.equal(m.speed.length, 1);
  assert.equal(m.speed[0].method, 'speed'); assert.equal(m.speed[0].points[0].median, 100);
  assert.equal(m.speed[0].points[0].n, 3); assert.equal(m.ttft[0].median, 5);
  assert.equal(modelPerformanceProjection(rows, { period: 'all', now: NOW }).models[0].turns, 5);
});
test('all compatible speed observations form one percentile distribution', () => {
  const rows = [100, 200, 300, 400, 500].map((speed, index) => row({
    sample_method: index % 2 ? 'legacy' : 'receipt',
    sample_tokens: speed,
  }));
  const result = modelPerformanceProjection(rows, { period: '7', now: NOW });
  const speed = result.models[0].speed;
  assert.equal(speed.length, 1);
  assert.equal(speed[0].method, 'speed');
  assert.deepEqual(speed[0].points[0], {
    at: Math.floor(NOW / DAY) * DAY,
    n: 5,
    p10: 140,
    p25: 200,
    median: 300,
    p75: 400,
    p90: 460,
  });
});
test('output speed adds tool-free fallback once per turn and computes percentiles from samples', () => {
  const rows = [10, 20, 30, 40, 50].map(tokens => row({
    tool_free_tokens: tokens, tool_free_duration: 2000,
  }));
  rows.push(row({ sample_duration: null, ttft: null, tool_free_tokens: 120, tool_free_duration: 4000 }));
  const model = modelPerformanceProjection(rows, { now: NOW }).models[0];
  assert.equal(model.turns, 6);
  assert.equal(model.speedTurns, 6);
  assert.equal(model.ttftTurns, 5);
  assert.equal(model.toolFreeTurns, 1);
  assert.equal(model.timedResponses, 5);
  assert.deepEqual(model.speed[0].points[0], {
    at: Math.floor(NOW / DAY) * DAY, n: 6,
    p10: 65, p25: 100, median: 100, p75: 100, p90: 100,
  });
  assert.equal(model.speed[0].points[0].median, 100);
  assert.equal(model.ttft[0].median, 5);
  assert.deepEqual(model.toolFree[0], {
    at: Math.floor(NOW / DAY) * DAY, n: 1,
    p10: null, p25: null, median: 30, p75: null, p90: null,
  });
});
test('invalid or missing tool-free evidence does not invent throughput or alter existing speed', () => {
  const rows = [{}, { tool_free_tokens: 10 }, { tool_free_duration: 1000 },
    { tool_free_tokens: 0, tool_free_duration: 1000 },
    { tool_free_tokens: 10, tool_free_duration: 0 },
    { tool_free_tokens: NaN, tool_free_duration: 1000 },
    { tool_free_tokens: 10, tool_free_duration: -1 },
    { tool_free_tokens: 10.5, tool_free_duration: 1000 }].map(patch => row(patch));
  const model = modelPerformanceProjection(rows, { now: NOW }).models[0];
  assert.equal(model.toolFreeTurns, 0);
  assert.deepEqual(model.toolFree, []);
  assert.equal(model.speedTurns, rows.length);
  assert.equal(model.speed[0].points[0].median, 100);
  const fallback = modelPerformanceProjection(rows.map(r => ({ ...r, sample_duration: null })), { now: NOW }).models[0];
  assert.equal(fallback.speedTurns, 0);
  assert.equal(fallback.toolFreeTurns, 0);
  assert.deepEqual(fallback.speed[0].points, []);
  assert.deepEqual(fallback.toolFree, []);
});
test('five percentile summary resists extremes without manufacturing missing bins or sparse bands', () => {
  const rows = [1,2,3,4,100000].map(n => row({ ttft: n * 1000 }));
  rows.push(row({ at: NOW - 2 * DAY, ttft: 0 }));
  const points = modelPerformanceProjection(rows, { now: NOW }).models[0].ttft;
  assert.equal(points.length, 2); assert.equal(points[0].median, 0);
  assert.deepEqual([points[0].p10, points[0].p25, points[0].p75, points[0].p90], [null, null, null, null]);
  assert.equal(points[1].median, 3); assert.equal(points[1].p10, 1.4);
  assert.equal(points[1].p25, 2); assert.equal(points[1].p75, 4); assert.ok(Math.abs(points[1].p90 - 60001.6) < 1e-9);
});
test('all history uses bounded weekly bins and excludes missing or invalid samples', () => {
  const rows = [row({ at: NOW - 400 * DAY }), row({ sample_tokens: NaN, ttft: null }),
    row({ sample_responses: 3, ttft: -1 }), row({ model: null })];
  const result = modelPerformanceProjection(rows, { now: NOW });
  assert.equal(result.interval, 'week'); assert.equal(result.models[0].turns, 3);
  assert.equal(result.models[0].speedTurns, 1); assert.equal(result.models[0].ttftTurns, 1);
  assert.deepEqual(modelPerformanceProjection([], { now: NOW }).models, []);
  assert.throws(() => modelPerformanceProjection([], { period: '90', now: NOW }));
  assert.throws(() => modelPerformanceProjection(new Array(100001), { now: NOW }));
});
test('history scan progress is explicit and fails closed', () => {
  const historyProgress = { checked: 629, total: 9026 };
  const result = modelPerformanceProjection([], { now: NOW, historyProgress });
  assert.equal(result.schemaVersion, 6);
  assert.equal(result.method, 5);
  assert.equal(result.historyProgress, historyProgress);
  for (const invalid of [
    { checked: 2, total: 1 }, { checked: -1, total: 1 }, { checked: 0.5, total: 1 },
    { checked: 0, total: 1, privatePath: '/synthetic/private' }, {}, [],
  ]) assert.throws(() => modelPerformanceProjection([], { now: NOW, historyProgress: invalid }));
});
test('controller is lazy, coalesces reads, retains good snapshots on failure, and cancels', async () => {
  class FakeWorker extends EventEmitter {
    unref() {} postMessage(message) { assert.equal(message.type, 'stop'); queueMicrotask(() => this.emit('exit', 0)); }
  }
  let made = 0, worker;
  const c = createModelPerformanceController({ directory: 'unused', codexHome: 'unused', platform: 'darwin',
    workerFactory: () => { made++; return worker = new FakeWorker(); } });
  assert.equal(made, 0); assert.equal((await c.read('all')).status, 'loading');
  await c.read('7'); assert.equal(made, 1);
  const value = modelPerformanceProjection([row()], { now: NOW });
  worker.emit('message', { type: 'snapshots', values: [value] });
  assert.equal((await c.read('all')).models[0].turns, 1);
  worker.emit('error', new Error('private failure'));
  assert.equal((await c.read('all')).stale, true);
  assert.equal((await c.read('all')).models[0].turns, 1);
  await c.close(); assert.equal((await c.read('all')).status, 'unavailable');
  await assert.rejects(c.read('90'));
});
test('source revision invalidation drops a cached completion until replay publishes replacement', async () => {
  class FakeWorker extends EventEmitter {
    unref() {}
    postMessage(message) { if (message.type === 'stop') queueMicrotask(() => this.emit('exit', 0)); }
  }
  let worker;
  const c = createModelPerformanceController({ directory: 'unused', codexHome: 'unused',
    workerFactory: () => worker = new FakeWorker() });
  try {
    await c.read('all');
    const complete = modelPerformanceProjection([row()], { now: NOW });
    worker.emit('message', { type: 'snapshots', revision: '0', values: [complete] });
    assert.equal((await c.read('all')).models[0].turns, 1);
    worker.emit('message', { type: 'invalidate', revision: '1' });
    const rebuilding = await c.read('all');
    assert.equal(rebuilding.status, 'loading');
    assert.deepEqual(rebuilding.models, []);
    worker.emit('message', { type: 'snapshots', revision: '1', values: [complete] });
    assert.equal((await c.read('all')).models[0].turns, 1);
  } finally { await c.close(); }
});
class BlockedWorker extends EventEmitter {
  unref() {}
  postMessage(message) {
    if (message.type === 'window') return;
    assert.equal(message.type, 'stop');
    queueMicrotask(() => this.emit('exit', 0));
  }
}
function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}
async function snapshotFixture(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'model-speed-snapshot-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const options = { directory: join(root, 'timing'), codexHome: join(root, 'codex'), platform: 'darwin' };
  let worker;
  const create = patch => createModelPerformanceController({ ...options,
    workerFactory: () => worker = new BlockedWorker(), ...patch });
  const complete = ['1', '7', '30', 'all'].flatMap(period => ['standard', 'fast', 'ultrafast'].map(speedMode => modelPerformanceProjection([row({ speed_mode: speedMode })], {
    now: NOW, period, speedMode, historyProgress: { checked: 1, total: 1 },
  })));
  const initial = create();
  assert.equal((await initial.read('all')).status, 'loading');
  worker.emit('message', { type: 'snapshots', values: complete });
  await initial.close();
  return { root, options, create, complete, worker: () => worker,
    file: join(options.directory, 'model-performance-snapshot.json') };
}
test('saved complete measurements are immediately available after restart with a blocked worker', async t => {
  const fixture = await snapshotFixture(t);
  const controller = fixture.create();
  try {
    for (const period of ['1', '7', '30', 'all']) {
      const result = await controller.read(period);
      assert.equal(result.status, 'ready');
      assert.equal(result.collecting, true);
      assert.equal(result.historyProgress, null, 'saved scan progress is not current progress');
      assert.equal(result.stale, false);
      assert.equal(result.updatedAt, new Date(NOW).toISOString());
      assert.equal(result.models[0].turns, 1);
    }
    const disk = await readFile(fixture.file, 'utf8');
    assert.ok(!disk.includes(fixture.options.codexHome));
    assert.ok(!disk.includes(fixture.options.directory));
  } finally { await controller.close(); }
});
test('GPT-6.1 Sol and older Sol and Luna performance snapshots survive restart without merging generations', async t => {
  const fixture = await snapshotFixture(t);
  let controller = fixture.create();
  const latest = modelPerformanceProjection([...['sol', 'luna'].flatMap(name => [
    row({ model: `gpt-5.6-${name}` }), row({ model: `gpt-6-${name}`, sample_tokens: 200 }),
  ]), row({ model: 'gpt-6.1-sol', sample_tokens: 400 })], { now: NOW + DAY });
  try {
    await controller.read('all');
    fixture.worker().emit('message', { type: 'snapshots', values: [latest] });
    await controller.close();
    controller = fixture.create();
    const restored = await controller.read('all');
    assert.equal(restored.status, 'ready');
    assert.deepEqual(restored.models, latest.models);
    assert.equal(restored.models.length, 5);
  } finally { await controller.close(); }
});
test('combined speed and its fallback subset persist when an additive refresh fails', async t => {
  const fixture = await snapshotFixture(t);
  let controller = fixture.create();
  const latest = modelPerformanceProjection([
    row({ tool_free_tokens: 100, tool_free_duration: 2000 }),
    row({ sample_duration: null, tool_free_tokens: 100, tool_free_duration: 2000 }),
  ], {
    now: NOW + DAY,
  });
  try {
    await controller.read('all');
    fixture.worker().emit('message', { type: 'snapshots', values: [latest] });
    await controller.close();
    controller = fixture.create();
    let result = await controller.read('all');
    assert.equal(result.schemaVersion, 6);
    assert.equal(result.method, 5);
    assert.equal(result.models[0].speedTurns, 2);
    assert.equal(result.models[0].speed[0].points[0].n, 2);
    assert.equal(result.models[0].speed[0].points[0].median, 75);
    assert.equal(result.models[0].toolFree[0].median, 50);
    assert.equal(result.models[0].toolFreeTurns, 1);
    fixture.worker().emit('message', { type: 'snapshots', values: [{
      ...modelPerformanceProjection([row()], { now: NOW + 2 * DAY }), stale: true,
    }] });
    result = await controller.read('all');
    assert.equal(result.stale, true);
    assert.equal(result.updatedAt, latest.updatedAt);
    assert.deepEqual(result.models, latest.models, 'failed supplement cannot replace either completed population');
  } finally { await controller.close(); }
});
test('saved pinned windows restore only their exact period and end independently of live periods', async t => {
  const fixture = await snapshotFixture(t);
  const endAt = new Date(NOW).toISOString(), collectedAt = new Date(NOW + 60_000).toISOString();
  const pinned = { ...modelPerformanceProjection([row(), row()], { period: '1', now: NOW, rolling: true }),
    updatedAt: collectedAt, requestKey: `1:standard:UTC:${NOW}` };
  let controller = fixture.create();
  try {
    assert.equal((await controller.read('1', { endAt })).status, 'loading');
    fixture.worker().emit('message', { type: 'snapshots', values: [pinned] });
    assert.equal((await controller.read('1', { endAt })).models[0].turns, 2);
    await controller.close();
    controller = fixture.create();
    const restored = await controller.read('1', { endAt });
    assert.equal(restored.collecting, true);
    assert.equal(restored.end, NOW);
    assert.equal(restored.start, NOW - DAY);
    assert.equal(restored.updatedAt, collectedAt);
    assert.equal(restored.models[0].turns, 2);
    assert.equal(Object.hasOwn(restored, 'requestKey'), false, 'internal cache keys do not change the response DTO');
    assert.equal((await controller.read('1')).models[0].turns, 1);
    const other = await controller.read('1', { endAt: new Date(NOW - 1).toISOString() });
    assert.equal(other.status, 'loading');
    assert.equal(other.end, NOW - 1);
    assert.deepEqual(other.models, []);
    fixture.worker().emit('message', { type: 'snapshots', values: [{ ...pinned, requestKey: `1:standard:UTC:${NOW - 1}` }] });
    const rejected = await controller.read('1', { endAt });
    assert.equal(rejected.stale, true);
    assert.equal(rejected.models[0].turns, 2, 'mismatched worker window cannot replace the saved value');
  } finally { await controller.close(); }
});
test('all twelve dashboard period and mode windows retain readiness after the live all-period read', async () => {
  const messages = [];
  class FakeWorker extends EventEmitter {
    unref() {}
    postMessage(message) { messages.push(message); if (message.type === 'stop') queueMicrotask(() => this.emit('exit', 0)); }
  }
  const worker = new FakeWorker();
  const controller = createModelPerformanceController({ directory: 'unused', codexHome: 'unused', workerFactory: () => worker });
  // This is the actual shared-dashboard request order. The default seven-day
  // Standard request is fourth, so an eight-window cache evicts it.
  const targets = ['1', '7', '30', 'all'].flatMap(period => ['standard', 'fast', 'ultrafast']
    .map(speedMode => ({ period, speedMode })));
  const rows = [row({ at: NOW - 2 * DAY })];
  const live = targets.map(options => modelPerformanceProjection(rows, { ...options,
    now: NOW, historyProgress: { checked: 1, total: 1 } }));
  const endAt = new Date(NOW).toISOString();
  const readWindows = () => Promise.all(targets.map(({ period, speedMode }) => controller.read(period, { speedMode, endAt })));
  try {
    assert.equal((await controller.read('all')).status, 'loading');
    worker.emit('message', { type: 'snapshots', values: live });
    assert.equal((await controller.read('all')).models[0].turns, 1);
    await readWindows();
    assert.deepEqual(messages.filter(value => value.type === 'window').map(({ period, speedMode }) => ({ period, speedMode })), targets);
    const pinned = targets.map(options => ({
      ...modelPerformanceProjection(rows, { ...options, now: NOW, rolling: true,
        historyProgress: { checked: 1, total: 1 } }),
      requestKey: `${options.period}:${options.speedMode}:UTC:${NOW}`,
    }));
    worker.emit('message', { type: 'snapshots', values: [...live, ...pinned] });
    for (let repeat = 0; repeat < 2; repeat++) {
      const results = await readWindows();
      assert.deepEqual(results, pinned.map(({ requestKey, ...value }) => value));
      const selected = results[3];
      assert.equal(selected.period, '7'); assert.equal(selected.speedMode, 'standard');
      assert.equal(selected.status, 'ready'); assert.equal(selected.collecting, false); assert.equal(selected.stale, false);
      assert.equal(selected.models[0].turns, 1);
      assert.equal(selected.models[0].speed[0].points[0].median, 100);
      assert.equal(selected.models[0].ttft[0].median, 5);
    }
    assert.equal(messages.filter(value => value.type === 'window').length, 12,
      'repeated reads must not evict and re-register the same dashboard windows');
  } finally { await controller.close(); }
});

test('pinned retained cache is bounded to twelve exact windows plus twelve live period/mode pairs', async t => {
  const fixture = await snapshotFixture(t);
  let controller = fixture.create();
  try {
    for (let index = 0; index < 13; index++) {
      const end = NOW - index * DAY;
      await controller.read('1', { endAt: new Date(end).toISOString() });
      fixture.worker().emit('message', { type: 'snapshots', values: [{
        ...modelPerformanceProjection([row({ at: end })], { period: '1', now: end, rolling: true }),
        updatedAt: new Date(NOW).toISOString(), requestKey: `1:standard:UTC:${end}`,
      }] });
    }
    await controller.close();
    const receipt = JSON.parse(await readFile(fixture.file, 'utf8'));
    assert.equal(receipt.schemaVersion, 'local-model-performance-snapshot-v6');
    assert.equal(receipt.snapshot.values.length, 24);
    assert.equal(receipt.snapshot.values.filter(value => Object.hasOwn(value, 'requestKey')).length, 12);
    assert.equal(receipt.snapshot.values.some(value => value.requestKey === `1:standard:UTC:${NOW}`), false);
    controller = fixture.create();
    assert.equal((await controller.read('1', { endAt: new Date(NOW - 12 * DAY).toISOString() })).models[0].turns, 1);
    assert.equal((await controller.read('1', { endAt: new Date(NOW).toISOString() })).status, 'loading');
  } finally { await controller.close(); }
});
test('prior eight-window receipts restore unchanged and expand to the complete roster after restart', async t => {
  const fixture = await snapshotFixture(t);
  const endAt = new Date(NOW).toISOString();
  const pinned = ['1', '7', '30', 'all'].flatMap(period => ['standard', 'fast', 'ultrafast'].map(speedMode => ({
    ...modelPerformanceProjection([row({ speed_mode: speedMode })], { period, speedMode, now: NOW, rolling: true }),
    requestKey: `${period}:${speedMode}:UTC:${NOW}`,
  })));
  const prior = pinned.slice(-8);
  const store = createModelPerformanceSnapshotStore({ ...fixture.options, now: () => NOW });
  assert.equal(await store.write([...fixture.complete, ...prior]), true);
  const saved = await readFile(fixture.file, 'utf8');
  let controller = fixture.create();
  try {
    for (const value of prior) {
      const restored = await controller.read(value.period, { speedMode: value.speedMode, endAt });
      assert.equal(restored.collecting, true, 'restored evidence remains pending fresh qualification');
      assert.deepEqual(restored.models, value.models);
    }
    assert.equal(await readFile(fixture.file, 'utf8'), saved, 'read-only restoration must not rewrite old evidence');
    for (const value of pinned) await controller.read(value.period, { speedMode: value.speedMode, endAt });
    fixture.worker().emit('message', { type: 'snapshots', values: [...fixture.complete, ...pinned] });
    await controller.close();
    const expanded = JSON.parse(await readFile(fixture.file, 'utf8'));
    assert.equal(expanded.schemaVersion, 'local-model-performance-snapshot-v6');
    assert.equal(expanded.snapshot.values.length, 24);
    controller = fixture.create();
    for (const value of pinned) {
      const restored = await controller.read(value.period, { speedMode: value.speedMode, endAt });
      assert.equal(restored.status, 'ready'); assert.equal(restored.collecting, true);
      assert.deepEqual(restored.models, value.models);
      assert.equal(restored.end, NOW);
    }
  } finally { await controller.close(); }
});

test('snapshot storage accepts the full dashboard roster but refuses a thirteenth exact window', async t => {
  const fixture = await snapshotFixture(t);
  const store = createModelPerformanceSnapshotStore({ ...fixture.options, now: () => NOW });
  const pinned = ['1', '7', '30', 'all'].flatMap(period => ['standard', 'fast', 'ultrafast'].map(speedMode => ({
    ...modelPerformanceProjection([row({ speed_mode: speedMode })], { period, speedMode, now: NOW, rolling: true }),
    requestKey: `${period}:${speedMode}:UTC:${NOW}`,
  })));
  assert.equal(MODEL_PERFORMANCE_MAX_WINDOWS, 12);
  assert.equal(await store.write([...fixture.complete, ...pinned]), true);
  const saved = await readFile(fixture.file, 'utf8');
  const extraEnd = NOW - DAY;
  const extra = { ...modelPerformanceProjection([row({ at: extraEnd })], {
    period: '7', now: extraEnd, rolling: true }), requestKey: `7:standard:UTC:${extraEnd}` };
  assert.equal(await store.write([...pinned, extra]), false);
  assert.equal(await readFile(fixture.file, 'utf8'), saved, 'rejected overflow preserves the last valid receipt');
});

test('pinned cache receipts reject mismatched keys and rolling bounds even with a valid digest', async t => {
  const fixture = await snapshotFixture(t);
  const endAt = new Date(NOW).toISOString();
  let controller = fixture.create();
  await controller.read('1', { endAt });
  fixture.worker().emit('message', { type: 'snapshots', values: [{
    ...modelPerformanceProjection([row()], { period: '1', now: NOW, rolling: true }), requestKey: `1:standard:UTC:${NOW}`,
  }] });
  await controller.close();
  const saved = await readFile(fixture.file, 'utf8');
  for (const change of [
    value => { value.requestKey = `1:standard:UTC:${NOW - 1}`; },
    value => { value.start++; },
  ]) {
    const receipt = JSON.parse(saved);
    change(receipt.snapshot.values.find(value => Object.hasOwn(value, 'requestKey')));
    receipt.digest = createHash('sha256').update(JSON.stringify(receipt.snapshot)).digest('hex');
    await writeFile(fixture.file, JSON.stringify(receipt));
    controller = fixture.create();
    try {
      const result = await controller.read('1', { endAt });
      assert.equal(result.status, 'loading');
      assert.equal(result.end, NOW);
      assert.deepEqual(result.models, []);
    } finally { await controller.close(); }
  }
});
test('complete measurements persist immediately, then hourly, and flush the latest value on close', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'model-speed-cadence-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const directory = join(root, 'timing'), file = join(directory, 'model-performance-snapshot.json');
  let now = NOW, worker;
  const writeCompletions = [];
  const options = { directory, codexHome: join(root, 'codex'), platform: 'darwin', snapshotNow: () => now,
    workerFactory: () => worker = new BlockedWorker(),
    snapshotStoreFactory: storeOptions => {
      const store = createModelPerformanceSnapshotStore(storeOptions);
      return {
        read: (...args) => store.read(...args),
        write(values) {
          const completion = deferred();
          writeCompletions.push(completion);
          return store.write(values).then(result => { completion.resolve(result); return result; }, error => {
            completion.resolve(false);
            throw error;
          });
        },
      };
    } };
  let controller = createModelPerformanceController(options);
  const publish = count => worker.emit('message', { type: 'snapshots', values: [
    modelPerformanceProjection(Array.from({ length: count }, () => row()), { now }),
  ] });
  try {
    await controller.read('all');
    publish(1);
    assert.equal(writeCompletions.length, 1, 'cadence_first_persistence');
    assert.equal(await writeCompletions[0].promise, true, 'cadence_first_persistence');
    const first = JSON.parse(await readFile(file, 'utf8'));
    assert.equal(first.savedAt, new Date(now).toISOString(), 'cadence_first_persistence');
    now += 5_000;
    publish(2);
    assert.equal((await controller.read('all')).models[0].turns, 2, 'cadence_live_unthrottled');
    assert.equal(JSON.parse(await readFile(file, 'utf8')).snapshot.values[0].models[0].turns, 1,
      'cadence_no_early_write');
    now = NOW + 60 * 60 * 1_000;
    publish(3);
    assert.equal(writeCompletions.length, 2, 'cadence_hourly_persistence');
    assert.equal(await writeCompletions[1].promise, true, 'cadence_hourly_persistence');
    const hourly = JSON.parse(await readFile(file, 'utf8'));
    assert.equal(hourly.snapshot.values[0].models[0].turns, 3, 'cadence_hourly_persistence');
    now += 5_000;
    publish(4);
    await controller.close();
    assert.equal(writeCompletions.length, 3, 'cadence_close_flush');
    const closed = JSON.parse(await readFile(file, 'utf8'));
    assert.equal(closed.snapshot.values[0].models[0].turns, 4, 'cadence_close_flush');
    assert.equal(closed.savedAt, new Date(now).toISOString(), 'cadence_close_flush');
    controller = createModelPerformanceController(options);
    assert.equal((await controller.read('all')).models[0].turns, 4, 'cadence_restart');
    now += 5_000;
    publish(5);
    assert.equal((await controller.read('all')).models[0].turns, 5, 'cadence_restart');
    assert.equal(JSON.parse(await readFile(file, 'utf8')).snapshot.values[0].models[0].turns, 4,
      'cadence_restart');
  } finally { await controller.close(); }
});
test('rebuilding and failed measurements retain complete results and only complete empty results replace them', async t => {
  const fixture = await snapshotFixture(t);
  let controller = fixture.create();
  try {
    await controller.read('all');
    fixture.worker().emit('message', { type: 'snapshots', values: [
      { ...modelPerformanceProjection([], { now: NOW + DAY }), collecting: true,
        historyProgress: { checked: 0, total: 1 } },
    ] });
    let result = await controller.read('all');
    assert.equal(result.models[0].turns, 1);
    assert.equal(result.updatedAt, new Date(NOW).toISOString());
    assert.equal(result.collecting, true);
    fixture.worker().emit('message', { type: 'snapshots', values: [
      { ...modelPerformanceProjection([], { now: NOW + DAY }), stale: true },
    ] });
    result = await controller.read('all');
    assert.equal(result.models[0].turns, 1);
    assert.equal(result.stale, true);
    fixture.worker().emit('error', new Error('synthetic private error'));
    result = await controller.read('all');
    assert.equal(result.collecting, false);
    assert.equal(result.stale, true);
    await controller.close();
    controller = fixture.create();
    assert.equal((await controller.read('all')).models[0].turns, 1);
    fixture.worker().emit('message', { type: 'snapshots', values: [
      modelPerformanceProjection([], { now: NOW + DAY }),
    ] });
    assert.deepEqual((await controller.read('all')).models, []);
    await controller.close();
    controller = fixture.create();
    result = await controller.read('all');
    assert.equal(result.status, 'ready');
    assert.equal(result.updatedAt, new Date(NOW + DAY).toISOString());
    assert.deepEqual(result.models, []);
  } finally { await controller.close(); }
});
test('old independent-distribution receipts are preserved until combined samples are rebuilt', async t => {
  const fixture = await snapshotFixture(t);
  const envelope = JSON.parse(await readFile(fixture.file, 'utf8'));
  envelope.schemaVersion = 'local-model-performance-snapshot-v3';
  for (const value of envelope.snapshot.values) {
    value.schemaVersion = 3; value.method = 4;
    for (const model of value.models) {
      model.toolFreeTurns = 1;
      model.toolFree = structuredClone(model.speed[0].points);
    }
  }
  envelope.digest = createHash('sha256').update(JSON.stringify(envelope.snapshot)).digest('hex');
  const old = JSON.stringify(envelope);
  await writeFile(fixture.file, old);
  let controller = fixture.create();
  try {
    assert.equal((await controller.read('all')).status, 'loading');
    assert.equal(await readFile(fixture.file, 'utf8'), old, 'read cannot relabel or delete old percentiles');
  } finally { await controller.close(); }
  assert.equal(await readFile(fixture.file, 'utf8'), old, 'close without rebuilt evidence preserves the receipt');
  controller = fixture.create();
  try {
    await controller.read('all');
    fixture.worker().emit('message', { type: 'snapshots', values: fixture.complete });
  } finally { await controller.close(); }
  const rebuilt = JSON.parse(await readFile(fixture.file, 'utf8'));
  assert.equal(rebuilt.schemaVersion, 'local-model-performance-snapshot-v6');
  assert.deepEqual(rebuilt.snapshot.values, fixture.complete);
});
test('source changes, corrupted receipts and incompatible schemas fail closed without waiting for the worker', async t => {
  const fixture = await snapshotFixture(t);
  const saved = await readFile(fixture.file, 'utf8');
  for (const mutation of [
    null,
    () => '{broken',
    value => JSON.stringify({ ...JSON.parse(value), schemaVersion: 'future' }),
    value => JSON.stringify({ ...JSON.parse(value), schemaVersion: 'local-model-performance-snapshot-v2' }),
    value => JSON.stringify({ ...JSON.parse(value), schemaVersion: 'local-model-performance-snapshot-v3' }),
    value => JSON.stringify({ ...JSON.parse(value), schemaVersion: 'local-model-performance-snapshot-v4' }),
    value => JSON.stringify({ ...JSON.parse(value), digest: '0'.repeat(64) }),
    value => {
      const envelope = JSON.parse(value);
      envelope.snapshot.values[0].method = 4;
      envelope.digest = createHash('sha256').update(JSON.stringify(envelope.snapshot)).digest('hex');
      return JSON.stringify(envelope);
    },
    ...[
      value => {
        value.schemaVersion = 2; value.method = 3;
        for (const model of value.models) { delete model.toolFreeTurns; delete model.toolFree; }
      },
      value => { value.schemaVersion = 3; value.method = 4; },
      value => { value.schemaVersion = 4; delete value.speedMode; delete value.excludedUnknownTurns; },
      value => { value.speedMode = 'mixed'; },
      value => { value.excludedUnknownTurns = -1; },
      value => { value.models[0].toolFreeTurns = value.models[0].turns + 1; },
      value => { value.models[0].speedTurns = 0; },
      value => { value.models[0].ttftTurns = 0; },
      value => { value.models[0].timedResponses = 0; },
      value => { value.models[0].speed = []; },
      value => { value.models[0].toolFreeTurns = 1; },
      value => {
        const model = value.models[0];
        model.toolFreeTurns = 1; model.timedResponses = 0;
        model.toolFree = structuredClone(model.speed[0].points);
        model.toolFree[0].at -= DAY;
      },
      value => { value.models[0].toolFree = value.models[0].speed[0].points; },
      value => { value.models[0].toolFreePrivateText = 'synthetic forbidden content'; },
    ].map(mutate => value => {
      const envelope = JSON.parse(value);
      mutate(envelope.snapshot.values[0]);
      envelope.digest = createHash('sha256').update(JSON.stringify(envelope.snapshot)).digest('hex');
      return JSON.stringify(envelope);
    }),
  ]) {
    if (mutation) await writeFile(fixture.file, mutation(saved));
    const controller = fixture.create(mutation ? {} : { codexHome: join(fixture.root, 'another-source') });
    try {
      const started = Date.now();
      const result = await controller.read('all');
      assert.equal(result.status, 'loading');
      assert.deepEqual(result.models, []);
      assert.ok(Date.now() - started < 500, 'does not wait for a worker response');
    } finally { await controller.close(); }
  }
});
test('late messages after cancellation and invalid worker payloads cannot replace a saved snapshot', async t => {
  const fixture = await snapshotFixture(t);
  let controller = fixture.create();
  await controller.read('all');
  const worker = fixture.worker();
  worker.emit('message', { type: 'snapshots', values: [
    { ...fixture.complete.find(value => value.period === 'all'), privateText: 'synthetic private value' },
  ] });
  assert.equal((await controller.read('all')).stale, true);
  await controller.close();
  worker.emit('message', { type: 'snapshots', values: [modelPerformanceProjection([], { now: NOW + DAY })] });
  controller = fixture.create();
  try { assert.equal((await controller.read('all')).models[0].turns, 1); }
  finally { await controller.close(); }
});
test('an explicitly requested initial history pass finishes after the reader lease expires', async () => {
  class FakeWorker extends EventEmitter {
    unref() {}
    postMessage(message) {
      assert.equal(message.type, 'stop'); stops++;
      queueMicrotask(() => this.emit('exit', 0));
    }
  }
  let worker, stops = 0;
  const controller = createModelPerformanceController({
    directory: 'unused', codexHome: 'unused', platform: 'darwin', idleMs: 10,
    workerFactory: () => worker = new FakeWorker(),
  });
  await controller.read('all');
  const progress = modelPerformanceProjection([row()], {
    now: NOW, historyProgress: { checked: 1, total: 2 },
  });
  worker.emit('message', { type: 'snapshots', values: [{ ...progress, collecting: true }] });
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(stops, 0, 'unfinished history survives an expired page lease');
  worker.emit('message', { type: 'snapshots', values: [{ ...progress,
    collecting: false, historyProgress: { checked: 2, total: 2 } }] });
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(stops, 1, 'completed worker observes the ordinary idle stop');
  await controller.close();
});
test('missing timing capability returns unavailable with bounded worker retry', async () => {
  let workers = 0;
  const controller = createModelPerformanceController({
    directory: 'unused', codexHome: 'unused',
    workerFactory: () => { workers++; throw new Error('native capability unavailable'); },
  });
  try {
    for (const period of ['7', '30', 'all', 'all']) {
      const result = await controller.read(period);
      assert.deepEqual(Object.keys(result).sort(), [
        'schemaVersion', 'method', 'status', 'collecting', 'stale', 'updatedAt',
        'period', 'speedMode', 'timeZone', 'excludedUnknownTurns', 'interval', 'start', 'end', 'historyProgress', 'models',
      ].sort());
      assert.equal(result.status, 'unavailable');
      assert.equal(result.collecting, false);
      assert.equal(result.stale, false);
      assert.equal(result.period, period);
      assert.equal(result.updatedAt, null);
      assert.deepEqual(result.models, []);
    }
    await assert.rejects(controller.read('90'), /invalid_timing_period/u);
    assert.equal(workers, 1, 'missing capability is attempted once during the backoff');
  } finally { await controller.close(); }
  assert.equal((await controller.read('all')).status, 'unavailable');
  assert.equal(workers, 1, 'missing capability is attempted once during the backoff');
});

test('actual worker persists separate Codex sources and preserves the unscoped legacy sidecar', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'model-speed-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const codexHome = join(root, 'codex'); await mkdir(join(codexHome, 'sessions'), { recursive: true });
  const at = Date.now() - 5000, thread = 'synthetic-session', turn = 'synthetic-turn';
  const rec = (n, type, payload) => ({ timestamp: new Date(at + n).toISOString(), type, payload });
  const rows = [rec(0, 'session_meta', { id: thread }),
    rec(0, 'event_msg', { type: 'thread_settings_applied', thread_settings: { service_tier: 'default' } }),
    rec(0, 'event_msg', { type: 'task_started', turn_id: turn }),
    rec(0, 'turn_context', { turn_id: turn, model: 'gpt-5.6-sol', effort: 'high' }),
    rec(1000, 'event_msg', { type: 'item_completed', thread_id: thread, turn_id: turn,
      item: { type: 'Reasoning' }, started_at_ms: at, completed_at_ms: at + 1000 }),
    rec(1000, 'token_usage_record', { thread_id: thread, turn_id: turn, response_id: 'synthetic-response',
      usage: { output_tokens: 100, reasoning_output_tokens: 50 },
      turn_token_usage: { output_tokens: 100, reasoning_output_tokens: 50 } }),
    rec(1000, 'event_msg', { type: 'task_complete', turn_id: turn, duration_ms: 1000, time_to_first_token_ms: 200 })];
  const sourcePath = join(codexHome, 'sessions', 'synthetic.jsonl');
  const sourceContent = rows.map(r => JSON.stringify(r)).join('\n') + '\n';
  if (process.platform === 'win32') createWindowsSyntheticOwnedSource(sourcePath, sourceContent);
  else await writeFile(sourcePath, sourceContent);
  for (const [name, serviceTier, tokens] of [['fast', 'priority', 900], ['ultrafast', 'ultrafast', 1500], ['unknown', null, 5000]]) {
    const others = JSON.parse(JSON.stringify(rows).replaceAll('synthetic-turn', `synthetic-${name}-turn`)
      .replaceAll('synthetic-session', `synthetic-${name}-session`).replaceAll('synthetic-response', `synthetic-${name}-response`));
    others.find(r => r.payload.type === 'thread_settings_applied').payload.thread_settings.service_tier = serviceTier;
    const usage = others.find(r => r.type === 'token_usage_record').payload;
    usage.usage.output_tokens = tokens; usage.turn_token_usage.output_tokens = tokens;
    const file = join(codexHome, 'sessions', `${name}.jsonl`);
    const content = others.map(r => JSON.stringify(r)).join('\n') + '\n';
    if (process.platform === 'win32') createWindowsSyntheticOwnedSource(file, content);
    else await writeFile(file, content);
  }
  const options = { directory: join(root, 'timing'), codexHome };
  // The native Windows timing store requires an owner-only directory. A
  // Node-created child of the runner temp root can inherit a broader DACL.
  if (process.platform === 'win32') {
    let nativeBindingAvailable = true;
    try { loadWindowsSourceReadBinding(); } catch { nativeBindingAvailable = false; }
    if (nativeBindingAvailable) createWindowsFilesystemAdapter().ensureDirectory(options.directory);
    else await mkdir(options.directory, { mode: 0o700 });
  } else await mkdir(options.directory, { mode: 0o700 });
  const legacyFile = join(options.directory, 'timing-experiment.sqlite');
  const legacyBytes = Buffer.from('synthetic legacy sidecar with unknown source provenance');
  await writeFile(legacyFile, legacyBytes, { mode: 0o600 });
  async function readReady(c, expectedModels = 1) {
    const deadline = Date.now() + 10000;
    while (Date.now() < deadline) {
      const r = await c.read('all');
      if (expectedModels === 0) assert.deepEqual(r.models, [], 'another source cannot leak during startup');
      if (r.status === 'ready' && !r.collecting && !r.stale && r.models.length === expectedModels) return r;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.fail('worker failed to publish reconstructed data');
  }
  let controller = createModelPerformanceController(options);
  try {
    if (process.platform === 'win32') {
      let unavailable = false;
      try { loadWindowsSourceReadBinding(); } catch { unavailable = true; }
      if (process.env.USAGE_MONITOR_WINDOWS_QUALIFICATION === '1') {
        assert.equal(unavailable, false, 'native Windows qualification requires the exact source-read binding');
      }
      if (unavailable) {
        const deadline = Date.now() + 10000;
        let result;
        do {
          result = await controller.read('all');
          if (result.status === 'unavailable') break;
          await new Promise(resolve => setTimeout(resolve, 20));
        } while (Date.now() < deadline);
        assert.equal(result.status, 'unavailable');
        assert.deepEqual(result.models, []);
        assert.equal(result.historyProgress, null, 'unsupported worker never scans sources');
        return;
      }
    }
    let result = await readReady(controller);
    assert.equal(result.schemaVersion, 6);
    assert.deepEqual(result.historyProgress, { checked: 4, total: 4 });
    assert.equal(result.excludedUnknownTurns, 1);
    for (const period of ['1', '7', '30', 'all']) for (const speedMode of ['standard', 'fast', 'ultrafast']) {
      const snapshot = await controller.read(period, { speedMode });
      assert.equal(snapshot.status, 'ready');
      assert.equal(snapshot.speedMode, speedMode);
      assert.equal(snapshot.excludedUnknownTurns, 1);
      assert.equal(snapshot.models[0].turns, 1);
      assert.equal(snapshot.models[0].speed[0].points[0].median, { standard: 100, fast: 900, ultrafast: 1500 }[speedMode]);
      assert.equal(snapshot.models[0].speed[0].points[0].p90, null);
    }
    const end = Date.now(), endAt = new Date(end).toISOString();
    const targets = ['1', '7', '30', 'all'].flatMap(period => ['standard', 'fast', 'ultrafast']
      .map(speedMode => ({ period, speedMode })));
    let pinned = [];
    const deadline = Date.now() + 10000;
    do {
      pinned = await Promise.all(targets.map(({ period, speedMode }) => controller.read(period, { speedMode, endAt })));
      if (pinned.every(value => value.status === 'ready' && !value.collecting && !value.stale)) break;
      await new Promise(resolve => setTimeout(resolve, 20));
    } while (Date.now() < deadline);
    for (const [index, snapshot] of pinned.entries()) {
      assert.equal(snapshot.status, 'ready', 'every exact dashboard window must complete');
      assert.equal(snapshot.collecting, false); assert.equal(snapshot.stale, false);
      assert.equal(snapshot.period, targets[index].period); assert.equal(snapshot.speedMode, targets[index].speedMode);
      assert.equal(snapshot.end, end);
      if (snapshot.period !== 'all') assert.equal(snapshot.start, end - Number(snapshot.period) * DAY);
      assert.deepEqual(snapshot.historyProgress, { checked: 4, total: 4 });
      assert.equal(snapshot.models[0].turns, 1);
      assert.equal(snapshot.models[0].speed[0].points[0].median, { standard: 100, fast: 900, ultrafast: 1500 }[snapshot.speedMode]);
    }
    assert.equal(pinned[3].period, '7'); assert.equal(pinned[3].speedMode, 'standard');
    assert.equal(pinned[3].models[0].ttft[0].median, .2);
    assert.equal(result.models[0].speed[0].points[0].median, 100);
    assert.equal(result.models[0].ttft[0].median, .2);
    assert.equal(result.models[0].turns, 1);
    const zoneTargets = ['Asia/Shanghai', 'America/New_York'].flatMap(timeZone =>
      [false, true].map(anchored => ({ timeZone, ...(anchored ? { endAt } : {}) })));
    let zoned = [];
    const zoneDeadline = Date.now() + 10000;
    do {
      zoned = await Promise.all(zoneTargets.map(selection => controller.read('1', selection)));
      if (zoned.every(value => value.status === 'ready' && !value.collecting && !value.stale)) break;
      await new Promise(resolve => setTimeout(resolve, 20));
    } while (Date.now() < zoneDeadline);
    for (const [index, snapshot] of zoned.entries()) {
      assert.equal(snapshot.status, 'ready'); assert.equal(snapshot.stale, false);
      assert.equal(snapshot.timeZone, zoneTargets[index].timeZone);
      assert.equal(snapshot.models[0].turns, 1);
      assert.equal(isModelPerformanceSnapshot(snapshot), true);
      if (zoneTargets[index].endAt) assert.equal(snapshot.end, end);
    }
    await controller.close();
    controller = createModelPerformanceController(options);
    result = await readReady(controller);
    assert.equal(result.models[0].turns, 1);
    assert.ok(!JSON.stringify(result).includes(thread));
    await controller.close();
    const emptyHome = join(root, 'empty-codex');
    await mkdir(join(emptyHome, 'sessions'), { recursive: true });
    controller = createModelPerformanceController({ ...options, codexHome: emptyHome });
    result = await readReady(controller, 0);
    assert.deepEqual(result.historyProgress, { checked: 0, total: 0 });
    await controller.close();
    controller = createModelPerformanceController(options);
    result = await readReady(controller);
    assert.equal(result.models[0].id, 'gpt-5.6-sol');
    assert.equal(result.models[0].turns, 1, 'switching back preserves the original source sidecar');
    assert.deepEqual(await readFile(legacyFile), legacyBytes, 'unscoped evidence is neither read nor mutated');
  } finally { await controller.close(); }
});

test('explicit reporting windows include exactly the rolling duration and no later samples', () => {
  for (const period of ['1', '7', '30']) {
    const start = NOW - Number(period) * DAY;
    const result = modelPerformanceProjection([row({ at: start - 1 }), row({ at: start }), row(), row({ at: NOW + 1 })], { period, now: NOW, rolling: true });
    assert.equal(result.start, start);
    assert.equal(result.end, NOW);
    assert.equal(result.models[0].turns, 2);
  }
});

test('controller caches each exact reporting window independently and rejects malformed anchors', async () => {
  const messages = [];
  class FakeWorker extends EventEmitter {
    unref() {}
    postMessage(message) { messages.push(message); if (message.type === 'stop') queueMicrotask(() => this.emit('exit', 0)); }
  }
  const worker = new FakeWorker();
  const controller = createModelPerformanceController({ directory: 'unused', codexHome: 'unused', workerFactory: () => worker });
  try {
    const endAt = new Date(NOW).toISOString();
    const prior = new Date(NOW - DAY).toISOString();
    const loading = await controller.read('1', { endAt });
    assert.equal(loading.end, NOW);
    assert.equal(loading.start, NOW - DAY);
    const request = messages.find(message => message.type === 'window');
    worker.emit('message', { type: 'snapshots', values: [{ ...modelPerformanceProjection([row()], { period: '1', now: NOW }), requestKey: request.requestKey }] });
    assert.equal((await controller.read('1', { endAt })).models[0].turns, 1);
    assert.equal((await controller.read('1', { endAt: prior })).status, 'loading');
    assert.equal((await controller.read('1')).status, 'loading');
    await assert.rejects(controller.read('1', { endAt: '2026-09-10' }), /invalid_timing_window/);
    await assert.rejects(controller.read('1', { endAt: new Date(Date.now() + DAY).toISOString() }), /invalid_timing_window/);
  } finally { await controller.close(); }
});

test('standard, fast, and ultrafast evidence have independent counts and distributions', () => {
  const rows = [100, 200, 300, 400, 500].map(sample_tokens => row({ sample_tokens }));
  rows.push(row({ speed_mode: 'fast', sample_tokens: 900, ttft: 50 }),
    row({ speed_mode: 'fast', sample_tokens: 1100, ttft: 150 }),
    row({ speed_mode: 'ultrafast', sample_tokens: 1600, ttft: 300 }),
    row({ speed_mode: 'ultrafast', sample_tokens: 2200, ttft: 100 }),
    row({ speed_mode: 'unknown', sample_tokens: 99999 }),
    row({ speed_mode: undefined }), row({ speed_mode: 'mixed' }),
    row({ speed_mode: 'unknown', model: 'unknown-model' }));
  const standard = modelPerformanceProjection(rows, { now: NOW });
  const fast = modelPerformanceProjection(rows, { now: NOW, speedMode: 'fast' });
  const ultrafast = modelPerformanceProjection(rows, { now: NOW, speedMode: 'ultrafast' });
  assert.equal(standard.speedMode, 'standard');
  assert.equal(fast.speedMode, 'fast');
  assert.equal(ultrafast.speedMode, 'ultrafast');
  for (const value of [standard, fast, ultrafast]) assert.equal(value.excludedUnknownTurns, 3);
  assert.deepEqual([standard.models[0].turns, standard.models[0].speedTurns,
    standard.models[0].ttftTurns, standard.models[0].timedResponses], [5, 5, 5, 5]);
  assert.equal(standard.models[0].speed[0].points[0].median, 300);
  assert.equal(standard.models[0].speed[0].points[0].p90, 460);
  assert.deepEqual([fast.models[0].turns, fast.models[0].speedTurns,
    fast.models[0].ttftTurns, fast.models[0].timedResponses], [2, 2, 2, 2]);
  assert.equal(fast.models[0].ttft[0].median, .1);
  assert.deepEqual(fast.models[0].speed[0].points[0], {
    at: Math.floor(NOW / DAY) * DAY, n: 2, median: 1000,
    p10: null, p25: null, p75: null, p90: null,
  });
  assert.deepEqual([ultrafast.models[0].turns, ultrafast.models[0].speedTurns,
    ultrafast.models[0].ttftTurns, ultrafast.models[0].timedResponses], [2, 2, 2, 2]);
  assert.equal(ultrafast.models[0].ttft[0].median, .2);
  assert.deepEqual(ultrafast.models[0].speed[0].points[0], {
    at: Math.floor(NOW / DAY) * DAY, n: 2, median: 1900,
    p10: null, p25: null, p75: null, p90: null,
  });
  assert.throws(() => modelPerformanceProjection(rows, { now: NOW, speedMode: 'unknown' }));
});
test('mode-specific history bounds exclude other modes and unknowns without hiding unknown coverage', () => {
  const rows = [row({ at: NOW - 500 * DAY }),
    row({ speed_mode: 'fast', at: NOW - DAY }),
    row({ speed_mode: 'unknown', at: NOW - 600 * DAY }),
    row({ speed_mode: 'unknown', at: NOW }),
    row({ speed_mode: 'unknown', at: NOW + 1 })];
  const standard = modelPerformanceProjection(rows, { now: NOW });
  const fast = modelPerformanceProjection(rows, { now: NOW, speedMode: 'fast' });
  assert.equal(standard.interval, 'week'); assert.equal(standard.start, NOW - 500 * DAY);
  assert.equal(fast.interval, 'day'); assert.equal(fast.start, NOW - DAY);
  assert.equal(fast.excludedUnknownTurns, 2);
  const recent = modelPerformanceProjection(rows, { now: NOW, period: '7' });
  assert.deepEqual(recent.models, []); assert.equal(recent.excludedUnknownTurns, 1);
  const unknownOnly = modelPerformanceProjection(rows.filter(r => r.speed_mode === 'unknown'), { now: NOW });
  assert.equal(unknownOnly.start, null); assert.deepEqual(unknownOnly.models, []);
  assert.equal(unknownOnly.excludedUnknownTurns, 2);
});

test('mode isolation survives persisted live and pinned snapshots, failure, and restart', async t => {
  const fixture = await snapshotFixture(t);
  const endAt = new Date(NOW).toISOString();
  let controller = fixture.create();
  try {
    const values = ['standard', 'fast', 'ultrafast'].flatMap((speedMode, index) => {
      const snapshot = modelPerformanceProjection(Array.from({ length: index + 2 }, () => row({ speed_mode: speedMode })),
        { period: '1', now: NOW, speedMode, rolling: true });
      return [snapshot, { ...snapshot, requestKey: `1:${speedMode}:UTC:${NOW}` }];
    });
    for (const speedMode of ['standard', 'fast', 'ultrafast']) {
      await controller.read('1', { speedMode, endAt });
    }
    fixture.worker().emit('message', { type: 'snapshots', values });
    for (let pass = 0; pass < 2; pass++) {
      for (const [index, speedMode] of ['standard', 'fast', 'ultrafast'].entries()) for (const pinned of [false, true]) {
        const result = await controller.read('1', { speedMode, ...(pinned ? { endAt } : {}) });
        assert.equal(result.models[0].turns, index + 2);
        assert.equal(result.speedMode, speedMode);
      }
      await controller.close();
      controller = fixture.create();
    }
    await controller.read('1');
    fixture.worker().emit('error', new Error('synthetic failure'));
    for (const [index, speedMode] of ['standard', 'fast', 'ultrafast'].entries()) {
      const result = await controller.read('1', { speedMode, endAt });
      assert.equal(result.stale, true);
      assert.equal(result.speedMode, speedMode);
      assert.equal(result.models[0].turns, index + 2);
    }
    await assert.rejects(controller.read('1', { speedMode: 'mixed' }), /invalid_timing_speed_mode/u);
  } finally { await controller.close(); }
});
test('tool-free fallback and unknown coverage respect mode and exact rolling boundaries', () => {
  const start = NOW - DAY;
  const rows = [row({ speed_mode: 'fast', sample_duration: null, tool_free_tokens: 1000, tool_free_duration: 1000 }),
    row({ at: start, speed_mode: 'mixed' }), row({ at: start - 1, speed_mode: 'unknown' }),
    row({ speed_mode: 'other' }), row({ at: NOW + 1, speed_mode: 'unknown' }), row()];
  const fast = modelPerformanceProjection(rows, { now: NOW, period: '1', rolling: true, speedMode: 'fast' });
  const standard = modelPerformanceProjection(rows, { now: NOW, period: '1', rolling: true });
  assert.equal(fast.excludedUnknownTurns, 2); assert.equal(standard.excludedUnknownTurns, 2);
  assert.equal(fast.models[0].toolFreeTurns, 1); assert.equal(fast.models[0].speed[0].points[0].median, 1000);
  assert.equal(standard.models[0].toolFreeTurns, 0); assert.equal(standard.models[0].speed[0].points[0].median, 100);
});

test('unseparated prior snapshots remain untouched until mode-qualified measurements rebuild', async t => {
  const fixture = await snapshotFixture(t);
  const envelope = JSON.parse(await readFile(fixture.file, 'utf8'));
  envelope.schemaVersion = 'local-model-performance-snapshot-v4';
  envelope.snapshot.values = envelope.snapshot.values.filter(value => value.speedMode === 'standard').map(value => {
    const { speedMode, excludedUnknownTurns, ...old } = value;
    return { ...old, schemaVersion: 4 };
  });
  envelope.digest = createHash('sha256').update(JSON.stringify(envelope.snapshot)).digest('hex');
  const saved = JSON.stringify(envelope);
  await writeFile(fixture.file, saved);
  let controller = fixture.create();
  try {
    for (const speedMode of ['standard', 'fast']) {
      const result = await controller.read('all', { speedMode });
      assert.equal(result.status, 'loading');
      assert.deepEqual(result.models, []);
    }
  } finally { await controller.close(); }
  assert.equal(await readFile(fixture.file, 'utf8'), saved);
  controller = fixture.create();
  try {
    await controller.read('all');
    fixture.worker().emit('message', { type: 'snapshots', values: fixture.complete });
  } finally { await controller.close(); }
  const rebuilt = JSON.parse(await readFile(fixture.file, 'utf8'));
  assert.equal(rebuilt.schemaVersion, 'local-model-performance-snapshot-v6');
  assert.deepEqual(rebuilt.snapshot.values, fixture.complete);
});

test('local days partition at Beijing midnight while UTC remains selectable', () => {
  const now = Date.parse('2026-10-25T05:00:00Z');
  const rows = ['2026-10-24T15:59:59.999Z', '2026-10-24T16:00:00Z', '2026-10-25T00:00:00Z']
    .map(at => row({ at: Date.parse(at) }));
  const local = modelPerformanceProjection(rows, { now, timeZone: 'Asia/Shanghai' });
  const utc = modelPerformanceProjection(rows, { now });
  assert.equal(local.timeZone, 'Asia/Shanghai');
  assert.deepEqual(local.models[0].ttft.map(p => [new Date(p.at).toISOString(), p.n]), [
    ['2026-10-23T16:00:00.000Z', 1], ['2026-10-24T16:00:00.000Z', 2],
  ]);
  assert.deepEqual(utc.models[0].ttft.map(p => p.n), [2, 1]);
  assert.equal(isModelPerformanceSnapshot(local), true);
  assert.equal(local.models[0].turns, utc.models[0].turns);
});

test('local calendar handles spring, fall, midnight shifts, and fractional UTC offsets', () => {
  for (const [timeZone, instants, starts] of [
    ['America/New_York', ['2026-03-08T06:30:00Z', '2026-03-08T07:30:00Z', '2026-03-09T04:00:00Z'],
      ['2026-03-08T05:00:00Z', '2026-03-09T04:00:00Z']],
    ['America/New_York', ['2026-11-01T05:30:00Z', '2026-11-01T06:30:00Z', '2026-11-02T05:00:00Z'],
      ['2026-11-01T04:00:00Z', '2026-11-02T05:00:00Z']],
    ['America/Santiago', ['2026-09-06T04:00:00Z', '2026-09-07T03:00:00Z'],
      ['2026-09-06T04:00:00Z', '2026-09-07T03:00:00Z']],
    ['Asia/Kathmandu', ['2026-10-24T18:14:59Z', '2026-10-24T18:15:00Z'],
      ['2026-10-23T18:15:00Z', '2026-10-24T18:15:00Z']],
    ['Australia/Lord_Howe', ['2026-10-03T15:00:00Z', '2026-10-04T13:00:00Z'],
      ['2026-10-03T13:30:00Z', '2026-10-04T13:00:00Z']],
  ]) {
    const result = modelPerformanceProjection(instants.map(at => row({ at: Date.parse(at) })), {
      timeZone, now: Date.parse(instants.at(-1)) + 1,
    });
    assert.deepEqual(result.models[0].ttft.map(p => p.at), starts.map(Date.parse), timeZone);
    assert.equal(isModelPerformanceSnapshot(result), true, timeZone);
  }
});

test('calendar choice preserves exact rolling bounds and aligns history weeks to local Monday', () => {
  const now = Date.parse('2026-10-25T04:00:00Z');
  const start = now - DAY;
  const rows = [row({ at: start - 1 }), row({ at: start }), row({ at: now }), row({ at: now + 1 })];
  for (const timeZone of ['UTC', 'Asia/Shanghai', 'America/New_York']) {
    const result = modelPerformanceProjection(rows, { now, period: '1', rolling: true, timeZone });
    assert.equal(result.start, start); assert.equal(result.end, now); assert.equal(result.models[0].turns, 2);
  }
  const weekly = modelPerformanceProjection([
    row({ at: now - 400 * DAY }), row({ at: Date.parse('2026-10-25T16:00:00Z') }),
  ], { now: Date.parse('2026-10-26T00:00:00Z'), timeZone: 'Asia/Shanghai' });
  assert.equal(weekly.interval, 'week');
  assert.equal(weekly.models[0].ttft.at(-1).at, Date.parse('2026-10-25T16:00:00Z'));
  for (const timeZone of ['', 'Not/AZone', '+08:00', null, {}, 'a'.repeat(101)]) {
    assert.throws(() => modelPerformanceProjection([], { now, timeZone }), /invalid_timing_projection/u);
  }
});

test('timezone-qualified live and exact snapshots cannot cross caches, failures or restarts', async t => {
  const fixture = await snapshotFixture(t);
  let controller = fixture.create();
  const timeZones = ['UTC', 'Asia/Shanghai', 'America/New_York'];
  const endAt = new Date(NOW).toISOString();
  try {
    const values = [];
    for (const [index, timeZone] of timeZones.entries()) {
      for (const anchored of [false, true]) await controller.read('1', { timeZone, ...(anchored ? { endAt } : {}) });
      const snapshot = modelPerformanceProjection(Array.from({ length: index + 1 }, () => row()), {
        now: NOW, period: '1', rolling: true, timeZone,
      });
      values.push(snapshot, { ...snapshot, requestKey: `1:standard:${timeZone}:${NOW}` });
    }
    fixture.worker().emit('message', { type: 'snapshots', values });
    for (let pass = 0; pass < 2; pass++) {
      for (const [index, timeZone] of timeZones.entries()) for (const anchored of [false, true]) {
        const result = await controller.read('1', { timeZone, ...(anchored ? { endAt } : {}) });
        assert.equal(result.timeZone, timeZone); assert.equal(result.models[0].turns, index + 1);
      }
      await controller.close(); controller = fixture.create();
    }
    await assert.rejects(controller.read('1', { timeZone: 'Invalid/Zone' }), /invalid_timing_time_zone/u);
    await controller.read('1');
    fixture.worker().emit('error', new Error('synthetic failure'));
    const retained = await controller.read('1', { timeZone: 'Asia/Shanghai', endAt });
    assert.equal(retained.stale, true); assert.equal(retained.timeZone, 'Asia/Shanghai');
    assert.equal(retained.models[0].turns, 2);
  } finally { await controller.close(); }
});

test('UTC-only v5 snapshots are preserved but never relabeled as local measurements', async t => {
  const fixture = await snapshotFixture(t);
  const envelope = JSON.parse(await readFile(fixture.file, 'utf8'));
  envelope.schemaVersion = 'local-model-performance-snapshot-v5';
  envelope.snapshot.values = envelope.snapshot.values.map(({ timeZone, ...old }) => ({ ...old, schemaVersion: 5 }));
  envelope.digest = createHash('sha256').update(JSON.stringify(envelope.snapshot)).digest('hex');
  const saved = JSON.stringify(envelope);
  await writeFile(fixture.file, saved);
  const controller = fixture.create();
  try {
    for (const timeZone of ['UTC', 'Asia/Shanghai']) {
      const result = await controller.read('all', { timeZone });
      assert.equal(result.status, 'loading'); assert.deepEqual(result.models, []);
    }
  } finally { await controller.close(); }
  assert.equal(await readFile(fixture.file, 'utf8'), saved);
});

test('GPT-6.3 Astra timing keeps Healthcare and base populations distinct', () => {
  const snapshot = modelPerformanceProjection([
    row({ model: 'gpt-6.3-astra', sample_tokens: 300 }),
    row({ model: 'gpt-6.3-astra-healthcare', sample_tokens: 400 }),
    row({ model: 'gpt-6.3-astra-healthcare-preview', sample_tokens: 99999 }),
  ], { now: NOW });
  assert.equal(isModelPerformanceSnapshot(snapshot), true);
  assert.deepEqual(snapshot.models.map(model => [model.id, model.label, model.speed[0].points[0].median]), [
    ['gpt-6.3-astra', 'GPT-6.3 Astra', 300],
    ['gpt-6.3-astra-healthcare', 'GPT-6.3 Astra Healthcare', 400],
  ]);
});
