import test from 'node:test';
import assert from 'node:assert/strict';
import { createCodexPerformanceTimingParser } from '../src/providers/codex/logs.js';
import { ROLLOUT_LINE_BYTES } from '../src/platform/index.js';
import { modelPerformanceProjection } from '../src/reporting/index.js';
import { projectTelemetryPerformanceDay } from '../src/contribution/index.js';

const BASE = Date.parse('2026-09-01T12:00:00.000Z');
const KEY = Buffer.alloc(32, 7);

const record = (offset, type, payload) => ({
  timestamp: new Date(BASE + offset).toISOString(),
  type,
  payload,
});

const event = (offset, type, payload = {}) => record(offset, 'event_msg', {
  type,
  turn_id: 'synthetic-turn',
  ...payload,
});

const settings = (offset, serviceTier, turnId = 'synthetic-turn') => event(offset,
  'thread_settings_applied', {
    turn_id: turnId,
    thread_settings: { service_tier: serviceTier },
  });

const context = (offset, turnId = 'synthetic-turn', model = 'gpt-6-astra', serviceTier) => {
  const payload = { turn_id: turnId, model, effort: 'high' };
  if (serviceTier !== undefined) payload.service_tier = serviceTier;
  return record(offset, 'turn_context', payload);
};

const item = (offset, turnId, started, completed, type) => event(offset, 'item_completed', {
  turn_id: turnId,
  thread_id: 'synthetic-session',
  item: { type },
  started_at_ms: BASE + started,
  completed_at_ms: BASE + completed,
});

const usage = (offset, turnId, responseId, outputTokens, totalTokens) => record(offset,
  'token_usage_record', {
    thread_id: 'synthetic-session',
    turn_id: turnId,
    response_id: responseId,
    usage: { output_tokens: outputTokens, reasoning_output_tokens: outputTokens / 2 },
    turn_token_usage: { output_tokens: totalTokens, reasoning_output_tokens: totalTokens / 2 },
  });

function performanceFixture({
  turnId = 'synthetic-turn',
  start = 0,
  serviceTier = 'priority',
  includeSetting = true,
  contextServiceTier,
  model = 'gpt-6-astra',
  duration = 202000,
  complete = {},
} = {}) {
  const end = start + 202000;
  const rows = [record(0, 'session_meta', { id: 'synthetic-session' })];
  if (includeSetting) rows.push(settings(start - 1, serviceTier, turnId));
  rows.push(
    context(start, turnId, model, contextServiceTier),
    event(start, 'task_started', { turn_id: turnId }),
    item(start + 1000, turnId, start, start + 1000, 'Reasoning'),
    usage(start + 1000, turnId, `${turnId}-response-one`, 100, 100),
    record(start + 201000, 'response_item', {
      type: 'function_call_output',
      output: 'synthetic tool result',
    }),
    item(start + 202000, turnId, start + 201000, start + 202000, 'AgentMessage'),
    usage(start + 202000, turnId, `${turnId}-response-two`, 100, 200),
    event(end, 'task_complete', {
      turn_id: turnId,
      duration_ms: duration,
      time_to_first_token_ms: 100,
      ...complete,
    }),
  );
  return rows;
}

// Keep the original timing experiment corpus in this provider-owned suite so
// the v1.2 additions cannot silently change the established TPS/TTFT rules.
function baselineUsage(offset, responseId, outputTokens, totalTokens) {
  return record(offset, 'token_usage_record', {
    thread_id: 'synthetic-session',
    turn_id: 'synthetic-turn',
    response_id: responseId,
    usage: { output_tokens: outputTokens, reasoning_output_tokens: outputTokens / 2 },
    turn_token_usage: { output_tokens: totalTokens, reasoning_output_tokens: totalTokens / 2 },
  });
}

function baselineFixture() {
  return [record(0, 'session_meta', { id: 'synthetic-session' }),
    event(0, 'task_started'),
    context(0),
    item(1000, 'synthetic-turn', 0, 1000, 'Reasoning'),
    baselineUsage(1000, 'response-one', 100, 100),
    record(201000, 'response_item', { type: 'function_call_output', output: 'synthetic tool result' }),
    item(202000, 'synthetic-turn', 201000, 202000, 'AgentMessage'),
    baselineUsage(202000, 'response-two', 100, 200),
    event(202000, 'task_complete', { duration_ms: 202000, time_to_first_token_ms: 100 })];
}

function baselineCount(offset, total, last) {
  return event(offset, 'token_count', { info: {
    total_token_usage: { output_tokens: total, reasoning_output_tokens: total / 2 },
    last_token_usage: { output_tokens: last, reasoning_output_tokens: last / 2 },
  }});
}

function baselineOutput(offset, type = 'function_call') {
  return record(offset, 'response_item', {
    type,
    internal_chat_message_metadata_passthrough: {
      turn_id: 'synthetic-turn',
      create_time: (BASE - 10000) / 1000,
    },
  });
}

function baselineLegacyFixture() {
  const rows = baselineFixture();
  return [rows[0], baselineCount(0, 1000, 10), rows[1], rows[2], rows[3],
    baselineOutput(1000), rows[5], baselineCount(201000, 1100, 100), rows[6],
    baselineOutput(202000), baselineCount(202000, 1200, 100), rows[8]];
}

function parse(rows, saved = null, offset = 0) {
  const result = [];
  const parser = createCodexPerformanceTimingParser(KEY, saved, row => result.push(row));
  rows.forEach((row, index) => {
    const bytes = Buffer.isBuffer(row) ? row : Buffer.from(JSON.stringify(row));
    parser.line(bytes.subarray(0, ROLLOUT_LINE_BYTES), offset + index + 1,
      bytes.length > ROLLOUT_LINE_BYTES);
  });
  return { result, parser };
}

function rowFor(rows) {
  const result = parse(rows).result;
  assert.equal(result.length, 1);
  return result[0];
}

test('reviewed GPT-6 models preserve observed timing and exact identity across parser restart', () => {
  for (const model of ['gpt-6.1-sol', 'gpt-6.1-terra', 'gpt-6-sol', 'gpt-6-luna']) {
    const rows = performanceFixture({ model });
    const before = parse(rows.slice(0, 6));
    const resumed = parse(rows.slice(6), JSON.parse(JSON.stringify(before.parser.state())));
    assert.equal(resumed.result.length, 1);
    const row = resumed.result[0];
    assert.equal(row.model, model);
    assert.equal(row.effort, 'high');
    assert.equal(row.duration, 2000);
    assert.equal(row.turn_duration, 202000);
    assert.equal(row.quality, 'complete');
    assert.equal(row.speed_mode, 'fast');
    assert.equal(row.api_service_tier, 'unknown');
  }
});

test('GPT-6 model suffixes remain unknown and generation switches invalidate attribution', () => {
  for (const [previous, current] of [
    ['gpt-5.6-sol', 'gpt-6-sol'], ['gpt-5.6-luna', 'gpt-6-luna'],
    ['gpt-6-sol', 'gpt-6.1-sol'],
    ['gpt-5.6-terra', 'gpt-6.1-terra'],
  ]) {
    const unknown = rowFor(performanceFixture({ model: `${current}-unreviewed` }));
    assert.equal(unknown.model, null);
    assert.equal(unknown.turn_duration, null);
    const rows = performanceFixture({ model: previous });
    rows.splice(6, 0, context(1001, 'synthetic-turn', current));
    const mixed = rowFor(rows);
    assert.equal(mixed.model, null);
    assert.equal(mixed.duration, null);
    assert.equal(mixed.turn_duration, null);
    assert.equal(mixed.quality, 'mixed_model');
  }
});

test('GPT-6.1 Terra recognition preserves unobserved speed at every parser checkpoint', () => {
  const rows = performanceFixture({ model: 'gpt-6.1-terra', includeSetting: false });
  const expected = rowFor(rows);
  assert.equal(expected.model, 'gpt-6.1-terra');
  assert.equal(expected.speed_mode, 'unknown');
  assert.equal(expected.speed_mode_source, 'unobserved');
  assert.equal(expected.sample_tokens, 200);
  assert.equal(expected.sample_duration, 2000);
  assert.equal(expected.turn_duration, 202000);
  for (let split = 1; split < rows.length; split++) {
    const prefix = parse(rows.slice(0, split));
    const saved = JSON.parse(JSON.stringify(prefix.parser.state()));
    const suffix = parse(rows.slice(split), saved, split);
    assert.deepEqual([...prefix.result, ...suffix.result], [expected], `checkpoint ${split}`);
  }
});

test('full turn duration includes tool waits while TPS duration stays response-only', () => {
  const row = rowFor(performanceFixture());
  assert.equal(row.turn_duration, 202000);
  assert.equal(row.duration, 2000);
  assert.equal(row.sample_duration, 2000);
  assert.equal(row.ttft, 100);
  assert.equal(row.speed_mode, 'fast');
  assert.equal(row.speed_mode_source, 'rollout_thread_settings');
  assert.equal(row.api_service_tier, 'unknown');
  assert.equal(row.quality, 'complete');
});

test('full turn duration remains qualified when response timing windows are absent', () => {
  const rows = performanceFixture();
  rows.splice(4, 5);
  const row = rowFor(rows);
  assert.equal(row.turn_duration, 202000);
  assert.equal(row.duration, null);
  assert.equal(row.sample_duration, null);
  assert.equal(row.quality, 'usage_mismatch');

  const mismatchedUsage = performanceFixture();
  mismatchedUsage[8].payload.turn_token_usage.output_tokens = 999;
  const mismatchRow = rowFor(mismatchedUsage);
  assert.equal(mismatchRow.turn_duration, 202000);
  assert.equal(mismatchRow.duration, null);
});

test('full turn duration refuses an error, invalid boundary, unstable model, or duplicate start', () => {
  const cases = [
    ['error', rows => { rows.at(-1).payload.error = true; }],
    ['endpoint skew beyond 2000ms', rows => { rows.at(-1).payload.duration_ms = 204001; }],
    ['completion before start', rows => {
      rows.splice(4, 5);
      rows.at(-1).timestamp = new Date(BASE - 1000).toISOString();
      rows.at(-1).payload.duration_ms = 1000;
    }],
    ['unstable model', rows => rows.splice(5, 0, context(1000, 'synthetic-turn', 'gpt-5.6-luna'))],
    ['duplicate start', rows => rows.splice(4, 0, event(10, 'task_started', { turn_id: 'synthetic-turn' }))],
  ];
  for (const [label, mutate] of cases) {
    const rows = performanceFixture();
    mutate(rows);
    assert.equal(rowFor(rows).turn_duration, null, label);
  }
});

test('mode is taken at task start and a post-completion toggle affects only later turns', () => {
  const first = performanceFixture({ turnId: 'first-turn', start: 0, serviceTier: 'priority' });
  first.push(settings(300000, 'standard', 'first-turn'));
  const second = performanceFixture({ turnId: 'second-turn', start: 400000, serviceTier: 'standard' });
  const parsed = parse([
    ...first,
    ...second.slice(1),
  ]).result;
  assert.equal(parsed.length, 2);
  assert.equal(parsed[0].speed_mode, 'fast');
  assert.equal(parsed[0].speed_mode_source, 'rollout_thread_settings');
  assert.equal(parsed[1].speed_mode, 'standard');
});

function initialSettingsFixture(serviceTier = 'priority') {
  return [
    record(0, 'session_meta', { id: 'synthetic-session' }),
    event(0, 'task_started'),
    event(500, 'thread_settings_applied', {
      turn_id: undefined, thread_id: 'synthetic-session',
      thread_settings: { service_tier: serviceTier },
    }),
    context(500),
    item(1000, 'synthetic-turn', 800, 1000, 'Reasoning'),
    usage(1000, 'synthetic-turn', 'synthetic-response', 100, 100),
    event(2000, 'task_complete', { duration_ms: 2000, time_to_first_token_ms: 800 }),
  ];
}

test('first same-thread settings before any output initialize a mode after task start', () => {
  for (const [tier, expected] of [['priority', 'fast'], ['default', 'standard'], ['ultrafast', 'ultrafast']]) {
    const rows = initialSettingsFixture(tier);
    for (let split = 1; split < rows.length; split++) {
      const prefix = parse(rows.slice(0, split));
      const [row] = parse(rows.slice(split), structuredClone(prefix.parser.state())).result;
      assert.equal(row.speed_mode, expected, `${tier} checkpoint ${split}`);
      assert.equal(row.speed_mode_source, 'rollout_thread_settings');
      assert.equal(row.ttft, 800);
      assert.equal(row.sample_duration, 200);
    }
  }
});

function firstToolTurn(tier = 'priority') {
  const [session, start, declaration, model, completed, receipt, end] = initialSettingsFixture(tier);
  const response = (at, type) => record(at, 'response_item', {
    type, internal_chat_message_metadata_passthrough: { turn_id: 'synthetic-turn' },
  });
  const count = baselineCount(1200, 100, 100);
  delete count.payload.turn_id;
  return [
    session, start,
    record(100, 'response_item', { type: 'additional_tools', role: 'developer', tools: [{ type: 'namespace' }] }),
    model, declaration, response(800, 'agent_message'), completed, receipt,
    response(1100, 'custom_tool_call_output'), count,
    item(1600, 'synthetic-turn', 1400, 1600, 'AgentMessage'),
    usage(1600, 'synthetic-turn', 'synthetic-second', 50, 150), end,
  ];
}

test('first tool turn retains its declared speed across checkpoints without counting usage twice', () => {
  for (const [tier, mode] of [['default', 'standard'], ['priority', 'fast'], ['ultrafast', 'ultrafast']]) {
    const rows = firstToolTurn(tier);
    const row = rowFor(rows);
    assert.equal(row.speed_mode, mode);
    assert.equal(row.speed_mode_source, 'rollout_thread_settings');
    assert.equal(row.sample_tokens, 150);
    assert.equal(row.sample_duration, 400);
    assert.equal(row.ttft, 800);
    const report = modelPerformanceProjection([row], { speedMode: mode, now: BASE + 3000 });
    assert.equal(report.models[0].speedTurns, 1);
    assert.equal(report.models[0].speed[0].points[0].median, 375);
    const daily = projectTelemetryPerformanceDay([row], {
      day: '2026-09-01', provider: 'openai_codex', now: BASE + 3000,
    });
    assert.equal(daily.find(group => group.speedMode === mode)?.speedTurns, 1);
    Object.assign(rows[2].payload, { thread_id: 'synthetic-session', turn_id: 'synthetic-turn' });
    for (const entry of [rows[1], rows[3], rows.at(-1)]) entry.payload.thread_id = 'synthetic-session';
    rows[4].payload.turn_id = 'synthetic-turn';
    rows[8].payload.type = 'function_call_output';
    assert.deepEqual(rowFor(rows), row);
    for (let split = 1; split < rows.length; split++) {
      const prefix = parse(rows.slice(0, split));
      const saved = JSON.parse(JSON.stringify(prefix.parser.state()));
      assert.deepEqual(parse(rows.slice(split), saved, split).result, [row], `${tier} checkpoint ${split}`);
    }
  }
});

test('first tool turn still rejects conflicting, incomplete and out-of-order speed evidence', () => {
  for (const [label, mutate] of [
    ['wrong start thread', rows => { rows[1].payload.thread_id = 'other'; }],
    ['wrong context thread', rows => { rows[3].payload.thread_id = 'other'; }],
    ['explicitly cleared context tier', rows => { rows[3].payload.service_tier = null; }],
    ['wrong settings turn', rows => { rows[4].payload.turn_id = 'other'; }],
    ['malformed settings turn', rows => { rows[4].payload.turn_id = null; }],
    ['wrong completion thread', rows => { rows.at(-1).payload.thread_id = 'other'; }],
    ['wrong setup role', rows => { rows[2].payload.role = 'assistant'; }],
    ['wrong setup thread', rows => { rows[2].payload.thread_id = 'other'; }],
    ['wrong setup turn', rows => { rows[2].payload.turn_id = 'other'; }],
    ['conflicting setup metadata', rows => {
      rows[2].payload.internal_chat_message_metadata_passthrough = { turn_id: 'other' };
    }],
    ['setup predates turn', rows => { rows[2].timestamp = new Date(BASE - 1).toISOString(); }],
    ['missing tools', rows => { delete rows[2].payload.tools; }],
    ['malformed tools', rows => { rows[2].payload.tools = [null]; }],
    ['blank tool type', rows => { rows[2].payload.tools = [{ type: ' ' }]; }],
    ['earlier agent message', rows => { rows[5].timestamp = rows[2].timestamp; }],
    ['unattributed message', rows => { delete rows[5].payload.internal_chat_message_metadata_passthrough; }],
    ['other tool turn', rows => { rows[8].payload.internal_chat_message_metadata_passthrough.turn_id = 'other'; }],
    ['conflicting tool thread', rows => { rows[8].payload.thread_id = 'other'; }],
    ['conflicting message thread', rows => {
      rows[5].payload.internal_chat_message_metadata_passthrough.thread_id = 'other';
    }],
    ['wrong count turn', rows => { rows[9].payload.turn_id = 'other'; }],
    ['wrong count thread', rows => { rows[9].payload.thread_id = 'other'; }],
    ['count predates receipt', rows => { rows[9].timestamp = rows[5].timestamp; }],
    ['different total', rows => { rows[9].payload.info.total_token_usage.output_tokens++; }],
    ['different total reasoning', rows => { rows[9].payload.info.total_token_usage.reasoning_output_tokens++; }],
    ['different last output', rows => { rows[9].payload.info.last_token_usage.output_tokens++; }],
    ['different last usage', rows => { rows[9].payload.info.last_token_usage.reasoning_output_tokens++; }],
    ['changed mode', rows => rows.splice(10, 0, settings(1300, 'default'))],
  ]) {
    const rows = firstToolTurn();
    mutate(rows);
    const row = rowFor(rows);
    assert.ok(['unknown', 'mixed'].includes(row.speed_mode), label);
    assert.equal(row.sample_tokens, 150, label);
    assert.equal(row.sample_duration, 400, label);
  }
});

test('settings from another thread cannot label the next turn after tool setup', () => {
  const rows = firstToolTurn();
  rows[4].payload.thread_id = 'other';
  const next = performanceFixture({ turnId: 'next', start: 4000, includeSetting: false }).slice(1);
  const prefix = parse(rows);
  assert.equal(prefix.result[0].speed_mode, 'unknown');
  const saved = JSON.parse(JSON.stringify(prefix.parser.state()));
  const [unobserved] = parse(next, structuredClone(saved), rows.length).result;
  assert.equal(unobserved.speed_mode, 'unknown');
  const own = event(3000, 'thread_settings_applied', {
    thread_id: 'synthetic-session', turn_id: undefined, thread_settings: { service_tier: 'default' },
  });
  const [observed] = parse([own, ...next], saved, rows.length).result;
  assert.equal(observed.speed_mode, 'standard');
});

test('a conflicting context thread invalidates speed without inventing a model change', () => {
  const rows = firstToolTurn();
  const expected = { ...rowFor(rows), speed_mode: 'unknown', speed_mode_source: 'unobserved' };
  rows[3].payload.service_tier = 'priority';
  const repeated = structuredClone(rows[3]);
  repeated.payload.thread_id = 'other';
  rows.splice(4, 0, repeated);
  assert.deepEqual(rowFor(rows), { ...expected, offset: rows.length });
  const saved = JSON.parse(JSON.stringify(parse(rows.slice(0, 5)).parser.state()));
  assert.deepEqual(parse(rows.slice(5), saved, 5).result, [rowFor(rows)]);
});

test('context before tool setup preserves only same-thread speed evidence across restarts', () => {
  for (const [thread, tier, mode, source] of [
    ['other', undefined, 'unknown', 'unobserved'],
    ['other', 'priority', 'unknown', 'unobserved'],
    ['synthetic-session', undefined, 'fast', 'rollout_thread_settings'],
    ['synthetic-session', 'priority', 'fast', 'turn_context_service_tier'],
  ]) {
    const rows = firstToolTurn();
    const [boundary] = rows.splice(3, 1);
    boundary.timestamp = rows[1].timestamp;
    boundary.payload.thread_id = thread;
    if (tier) boundary.payload.service_tier = tier;
    rows.splice(1, 0, boundary);
    const expected = { ...rowFor(firstToolTurn()), speed_mode: mode, speed_mode_source: source };
    assert.deepEqual(rowFor(rows), expected);
    for (let split = 1; split < rows.length; split++) {
      const saved = JSON.parse(JSON.stringify(parse(rows.slice(0, split)).parser.state()));
      assert.deepEqual(parse(rows.slice(split), saved, split).result, [expected],
        `${thread} ${tier} checkpoint ${split}`);
    }
  }
});

test('a saved context tier requires matching task-boundary proof without a settings timeline', () => {
  const rows = firstToolTurn();
  rows[3].timestamp = rows[1].timestamp;
  rows[3].payload.service_tier = 'priority';
  const prefix = parse(rows.slice(0, 4));
  for (const corrupt of [
    entry => { entry.at--; },
    entry => { entry.mode = 'standard'; },
    entry => { entry.modeOverride = false; },
  ]) {
    const saved = structuredClone(prefix.parser.state());
    corrupt(Object.values(saved.contextHistory)[0]);
    const [row] = parse(rows.slice(4), saved, 4).result;
    assert.equal(row.speed_mode, 'unknown');
    assert.equal(row.sample_tokens, 150);
  }
});

test('a quota-only snapshot cannot make a counter reset look like the first receipt', () => {
  for (const [label, earlier, mode] of [
    ['no earlier usage', [], 'fast'],
    ['prior cumulative count', [baselineCount(-100, 1000, 100)], 'unknown'],
    ['prior receipt in another turn', [
      event(-1000, 'task_started', { turn_id: 'prior-turn' }),
      usage(-500, 'prior-turn', 'prior-response', 30, 30),
      event(-100, 'task_complete', { turn_id: 'prior-turn', duration_ms: 900 }),
    ], 'unknown'],
  ]) {
    const rows = firstToolTurn();
    rows.splice(9, 0, event(1150, 'token_count', { info: null }));
    rows.splice(1, 0, ...earlier);
    const expected = parse(rows).result;
    const turn = expected.at(-1);
    assert.equal(turn.speed_mode, mode, label);
    assert.equal(turn.sample_tokens, 150, label);
    assert.equal(turn.sample_duration, 400, label);
    for (let split = 1; split < rows.length; split++) {
      const prefix = parse(rows.slice(0, split));
      const saved = JSON.parse(JSON.stringify(prefix.parser.state()));
      const suffix = parse(rows.slice(split), saved, split);
      assert.deepEqual([...prefix.result, ...suffix.result], expected, `${label} checkpoint ${split}`);
    }
  }
});

test('a checkpoint without prior usage evidence cannot prove a first receipt', () => {
  const rows = firstToolTurn();
  const saved = JSON.parse(JSON.stringify(parse(rows.slice(0, 9)).parser.state()));
  delete saved.initialUsage;
  const [row] = parse(rows.slice(9), saved, 9).result;
  assert.equal(row.speed_mode, 'unknown');
  assert.equal(row.sample_duration, 400);
  assert.equal(row.sample_tokens, 150);
});

test('late initialization requires thread identity, unique turn, and no preceding output or tier', () => {
  for (const [label, mutate] of [
    ['missing thread identity', rows => { delete rows[2].payload.thread_id; }],
    ['another thread', rows => { rows[2].payload.thread_id = 'other-synthetic-session'; }],
    ['concurrent turn', rows => rows.splice(2, 0, event(100, 'task_started', { turn_id: 'other-synthetic-turn' }))],
    ['known previous mode', rows => rows.splice(1, 0, settings(-1, 'default'))],
    ['explicit prior unknown', rows => rows.splice(1, 0, settings(-1, null))],
    ['earlier attributed output', rows => rows.splice(2, 0, baselineOutput(200))],
    ['earlier unattributed output', rows => rows.splice(2, 0, record(200, 'response_item', { type: 'reasoning' }))],
    ['earlier usage', rows => rows.splice(2, 0, usage(200, 'synthetic-turn', 'earlier-response', 10, 10))],
  ]) {
    const rows = initialSettingsFixture(); mutate(rows);
    const result = parse(rows).result;
    assert.equal(result.length, 1);
    assert.notEqual(result[0].speed_mode, 'fast', label);
  }
});

test('late initial settings cannot override earlier or missing first-output evidence', () => {
  for (const [label, mutate] of [
    ['delayed earlier item', rows => { rows[4].payload.started_at_ms = BASE + 400; }],
    ['earlier first token', rows => { rows.at(-1).payload.time_to_first_token_ms = 400; }],
    ['missing first token', rows => { delete rows.at(-1).payload.time_to_first_token_ms; }],
    ['unattributed delayed output', rows => rows.splice(4, 0, record(800, 'response_item', { type: 'reasoning' }))],
  ]) {
    const rows = initialSettingsFixture(); mutate(rows);
    assert.equal(rowFor(rows).speed_mode, 'unknown', label);
  }
  const changed = initialSettingsFixture();
  changed.splice(6, 0, settings(1500, 'default'));
  assert.equal(rowFor(changed).speed_mode, 'mixed');
  const repeated = initialSettingsFixture();
  repeated.splice(4, 0, settings(600, 'priority'));
  assert.equal(rowFor(repeated).speed_mode, 'fast');
});

test('ambiguous output cannot initialize or retain a late named speed mode across checkpoints', async t => {
  const cases = [
    ['legacy assistant message', at => event(at, 'agent_message', { turn_id: undefined })],
    ['legacy reasoning', at => event(at, 'agent_reasoning', { turn_id: undefined })],
    ['legacy raw reasoning', at => event(at, 'agent_reasoning_raw_content', { turn_id: undefined })],
    ...['agent_message_delta', 'agent_reasoning_delta', 'agent_reasoning_raw_content_delta']
      .map(type => [type, at => event(at, type, { turn_id: undefined })]),
    ...['agent_message', 'agent_reasoning', 'agent_reasoning_raw_content'].map(type => [
      `malformed ${type}`, () => Buffer.from(`{"type":"event_msg","payload":{"type":"${type}",`),
    ]),
    ...['AgentMessage', 'Reasoning'].flatMap(type => [
      [`${type} missing turn`, at => item(at, undefined, 100, 200, type), 200],
      [`${type} orphan turn`, at => item(at, 'synthetic-orphan', 100, 200, type), 200],
    ]),
    ['completed item wrong thread', at => {
      const row = item(at, 'synthetic-turn', 100, 200, 'AgentMessage');
      row.payload.thread_id = 'synthetic-other-session';
      return row;
    }, null],
    ['malformed completed item', () => Buffer.from('{"type":"event_msg","payload":{"type":"item_completed",'), 200],
    ['malformed unclassified record', () => Buffer.from('{"synthetic":')],
    ['missing record type', at => record(at, undefined, { type: 'agent_message' })],
    ['null record type', at => record(at, null, { type: 'agent_message' })],
    ['missing event type', at => record(at, 'event_msg', {})],
    ['malformed event type', at => record(at, 'event_msg', { type: {} })],
    ...['response_item', 'token_usage_record', 'event_msg'].flatMap(type => [
      [`${type} null payload`, at => record(at, type, null)],
      [`${type} array payload`, at => record(at, type, [])],
    ]),
    ['compacted record', at => record(at, 'compacted', {}), 200],
    ['response compaction', at => record(at, 'response_item', { type: 'compaction' }), 200],
    ['tool result', at => record(at, 'response_item', { type: 'function_call_output' })],
    ['oversized assistant response', at => record(at, 'response_item', {
      type: 'message', role: 'assistant',
      internal_chat_message_metadata_passthrough: { turn_id: 'synthetic-turn' },
      content: [{ type: 'output_text', text: 'x'.repeat(ROLLOUT_LINE_BYTES + 1) }],
    })],
    ['earlier attributed receipt', at => usage(Math.min(at, 400), 'synthetic-turn', 'synthetic-earlier', 10, 10)],
    ['receipt missing turn', at => usage(at, undefined, 'synthetic-unattributed', 10, 10)],
    ['receipt orphan turn', at => usage(at, 'synthetic-orphan', 'synthetic-unattributed', 10, 10)],
    ['receipt wrong thread', at => {
      const row = usage(at, 'synthetic-turn', 'synthetic-unattributed', 10, 10);
      row.payload.thread_id = 'synthetic-other-session';
      return row;
    }, null],
    ['legacy count without baseline', at => baselineCount(at, 10, 10)],
    ['ambiguous legacy count', at => event(at, 'token_count', { info: {} })],
  ];
  for (const [label, evidence, sampleDuration = 400] of cases) {
    for (const phase of ['before', 'delayed']) {
      await t.test(`${label}: ${phase} initial declaration`, () => {
        for (const [tier, mode] of [['priority', 'fast'], ['default', 'standard'], ['ultrafast', 'ultrafast']]) {
          const rows = initialSettingsFixture(tier);
          const firstContext = rows.splice(3, 1)[0];
          firstContext.timestamp = new Date(BASE).toISOString();
          rows.splice(1, 0, firstContext);
          rows.splice(6, 0,
            item(2000, 'synthetic-turn', 1800, 2000, 'AgentMessage'),
            usage(2000, 'synthetic-turn', 'synthetic-second', 100, 200));
          rows.at(-1).timestamp = new Date(BASE + 3000).toISOString();
          rows.at(-1).payload.duration_ms = 3000;
          if (label === 'earlier attributed receipt') {
            for (const row of rows.filter(row => row.type === 'token_usage_record')) {
              row.payload.turn_token_usage.output_tokens += 10;
              row.payload.turn_token_usage.reasoning_output_tokens += 5;
            }
          }
          rows.splice(phase === 'before' ? 3 : 4, 0, evidence(phase === 'before' ? 200 : 600));
          rows.push(
            context(4000, 'synthetic-clean-turn'),
            event(4000, 'task_started', { turn_id: 'synthetic-clean-turn' }),
            item(5000, 'synthetic-clean-turn', 4800, 5000, 'Reasoning'),
            usage(5000, 'synthetic-clean-turn', 'synthetic-clean-response', 100, 100),
            event(6000, 'task_complete', {
              turn_id: 'synthetic-clean-turn', duration_ms: 2000, time_to_first_token_ms: 800,
            }),
          );
          const expected = parse(rows).result;
          assert.equal(expected.length, 2);
          const [ambiguous, clean] = expected;
          assert.ok(['unknown', 'mixed'].includes(ambiguous.speed_mode), `${tier}: no named speed cohort`);
          if (phase === 'delayed') {
            assert.equal(ambiguous.speed_mode, 'unknown');
            assert.equal(ambiguous.speed_mode_source, 'unobserved');
          }
          assert.equal(ambiguous.ttft, 800, 'independent first-token timing is retained');
          assert.equal(ambiguous.turn_duration, 3000, 'independent completion timing is retained');
          assert.equal(ambiguous.sample_duration, sampleDuration, 'retain independently qualified receipt windows');
          assert.equal(ambiguous.sample_tokens, sampleDuration === null ? null : sampleDuration / 2);
          assert.equal(ambiguous.sample_method, sampleDuration === null ? null : 'receipt');
          assert.equal(clean.speed_mode, mode, 'uncertain earlier output does not poison the next clean turn');
          assert.equal(clean.speed_mode_source, 'rollout_thread_settings');
          assert.equal(clean.sample_duration, 200);
          assert.equal(clean.quality, 'complete');
          for (let split = 1; split < rows.length; split++) {
            const prefix = parse(rows.slice(0, split));
            const saved = JSON.parse(JSON.stringify(prefix.parser.state()));
            const suffix = parse(rows.slice(split), saved, split);
            assert.deepEqual([...prefix.result, ...suffix.result], expected, `${tier} checkpoint ${split}`);
          }
          const knownAtStart = rows.slice();
          const settingIndex = knownAtStart.findIndex(row => row.payload?.type === 'thread_settings_applied');
          const priorSetting = knownAtStart.splice(settingIndex, 1)[0];
          knownAtStart.splice(1, 0, { ...priorSetting, timestamp: new Date(BASE - 1).toISOString() });
          const knownRows = parse(knownAtStart).result;
          assert.equal(knownRows[0].speed_mode, mode, 'output uncertainty does not revoke a mode known at task start');
          assert.deepEqual(knownRows.map((row, index) => ({ ...row,
            speed_mode: expected[index].speed_mode, speed_mode_source: expected[index].speed_mode_source,
          })), expected, 'changing only mode proof preserves every independent measurement');
          const local = modelPerformanceProjection(expected, {
            period: 'all', speedMode: mode, now: BASE + 7000,
          });
          assert.equal(local.models.reduce((sum, model) => sum + model.turns, 0), 1);
          assert.equal(local.models.reduce((sum, model) => sum + model.speedTurns, 0), 1);
          assert.equal(local.models.reduce((sum, model) => sum + model.ttftTurns, 0), 1);
          const reports = projectTelemetryPerformanceDay(expected, {
            day: '2026-09-01', provider: 'openai_codex', now: BASE + 7000,
          });
          assert.equal(reports.filter(report => report.speedMode === mode)
            .reduce((sum, report) => sum + report.turns, 0), 1);
          const uncertain = reports.filter(report => ['unknown', 'mixed'].includes(report.speedMode));
          assert.equal(uncertain.reduce((sum, report) => sum + report.turns, 0), 1);
          assert.equal(uncertain.reduce((sum, report) => sum + report.speedTurns, 0), sampleDuration === null ? 0 : 1);
          assert.equal(uncertain.reduce((sum, report) => sum + report.ttftTurns, 0), 1);
          assert.equal(uncertain.reduce((sum, report) => sum + report.completionTurns, 0), 1);
        }
      });
    }
  }
});

test('known input and unchanged usage do not block initial mode attribution across checkpoints', () => {
  const cases = [
    ...['user', 'system', 'developer'].map(role => [role, at => record(at, 'response_item', { type: 'message', role })]),
    ['completed user input', at => item(at, 'synthetic-turn', 100, 200, 'UserMessage')],
    ['legacy user input', at => event(at, 'user_message')],
    ['initial zero usage', at => baselineCount(at, 0, 0)],
    ['repeated zero usage delta', at => baselineCount(at, 100, 10), true],
    ['quota-only snapshot', at => event(at, 'token_count', { info: null })],
  ];
  for (const [label, evidence, needsBaseline] of cases) {
    for (const [tier, mode] of [['priority', 'fast'], ['default', 'standard'], ['ultrafast', 'ultrafast']]) {
      const rows = initialSettingsFixture(tier);
      rows.splice(4, 0, evidence(600));
      rows.splice(2, 0, evidence(200));
      if (needsBaseline) rows.splice(1, 0, baselineCount(-1, 100, 10));
      const expected = parse(rows).result;
      assert.equal(expected.length, 1);
      assert.equal(expected[0].speed_mode, mode, label);
      assert.equal(expected[0].speed_mode_source, 'rollout_thread_settings', label);
      assert.equal(expected[0].sample_duration, 200, label);
      assert.equal(expected[0].ttft, 800, label);
      assert.equal(expected[0].turn_duration, 2000, label);
      for (let split = 1; split < rows.length; split++) {
        const prefix = parse(rows.slice(0, split));
        const saved = JSON.parse(JSON.stringify(prefix.parser.state()));
        const suffix = parse(rows.slice(split), saved, split);
        assert.deepEqual([...prefix.result, ...suffix.result], expected, `${label}: ${tier} checkpoint ${split}`);
      }
    }
  }
});

test('nonzero legacy counts retain a late mode only with matched, nonconflicting evidence', () => {
  const count = (at, total = 110, last = 10, identity = {}) => {
    const row = baselineCount(at, total, last);
    Object.assign(row.payload, { thread_id: 'synthetic-session', ...identity });
    return row;
  };
  const cases = [
    ['matched after declaration', () => [count(600)], 'fast'],
    ['matched unique turn without explicit IDs', () => [count(600, 110, 10, {
      turn_id: undefined, thread_id: undefined,
    })], 'fast'],
    ['repeated matched snapshot', () => [count(600), count(700)], 'fast'],
    ['delayed earlier snapshot', () => [count(400)], 'unknown'],
    ['unknown snapshot time', () => [{ ...count(600), timestamp: undefined }], 'unknown'],
    ['counter reset', () => [count(600, 90)], 'unknown'],
    ['unmatched last usage', () => [count(600, 110, 8)], 'unknown'],
    ['conflicting turn identity', () => [count(600, 110, 10, { turn_id: 'synthetic-other-turn' })], 'unknown'],
    ['conflicting thread identity', () => [count(600, 110, 10, { thread_id: 'synthetic-other-session' })], 'unknown'],
  ];
  for (const [label, evidence, mode] of cases) {
    const rows = initialSettingsFixture();
    const firstContext = rows.splice(3, 1)[0];
    firstContext.timestamp = new Date(BASE).toISOString();
    rows.splice(1, 0, baselineCount(-1, 100, 10), firstContext);
    rows.splice(5, 0, ...evidence());
    const expected = parse(rows).result;
    assert.equal(expected.length, 1);
    assert.equal(expected[0].speed_mode, mode, label);
    assert.equal(expected[0].speed_mode_source, mode === 'fast' ? 'rollout_thread_settings' : 'unobserved', label);
    assert.equal(expected[0].sample_duration, 200, label);
    assert.equal(expected[0].sample_tokens, 100, label);
    assert.equal(expected[0].ttft, 800, label);
    assert.equal(expected[0].turn_duration, 2000, label);
    assert.equal(expected[0].quality, 'complete', label);
    for (let split = 1; split < rows.length; split++) {
      const prefix = parse(rows.slice(0, split));
      const saved = JSON.parse(JSON.stringify(prefix.parser.state()));
      const suffix = parse(rows.slice(split), saved, split);
      assert.deepEqual([...prefix.result, ...suffix.result], expected, `${label} checkpoint ${split}`);
    }
  }
});

test('older pending checkpoints cannot infer that late settings preceded all output', () => {
  const rows = initialSettingsFixture();
  const prefix = parse(rows.slice(0, 2));
  const saved = structuredClone(prefix.parser.state());
  for (const turn of Object.values(saved.turns)) {
    delete turn.modeOutputSeen;
    delete turn.modeInitializedAt;
  }
  assert.notEqual(parse(rows.slice(2), saved).result[0].speed_mode, 'fast');
});

test('per-turn context service tier overrides the thread setting at the task boundary', () => {
  const standard = rowFor(performanceFixture({
    serviceTier: 'standard', contextServiceTier: 'standard',
  }));
  assert.equal(standard.speed_mode, 'standard');
  assert.equal(standard.speed_mode_source, 'turn_context_service_tier');

  for (const serviceTier of ['priority', 'fast']) {
    const fast = rowFor(performanceFixture({
      serviceTier: 'standard', contextServiceTier: serviceTier,
    }));
    assert.equal(fast.speed_mode, 'fast', serviceTier);
    assert.equal(fast.speed_mode_source, 'turn_context_service_tier', serviceTier);
  }
});

test('Ultrafast remains a distinct observed mode through thread and per-turn parser restarts', () => {
  for (const [options, source] of [
    [{ serviceTier: 'ultrafast' }, 'rollout_thread_settings'],
    [{ serviceTier: 'standard', contextServiceTier: 'ultrafast' }, 'turn_context_service_tier'],
  ]) {
    const rows = performanceFixture(options);
    for (const split of [3, 4]) {
      const prefix = parse(rows.slice(0, split));
      const resumed = parse(rows.slice(split), prefix.parser.state()).result;
      assert.equal(resumed.length, 1);
      assert.equal(resumed[0].speed_mode, 'ultrafast');
      assert.equal(resumed[0].speed_mode_source, source);
      assert.equal(resumed[0].api_service_tier, 'unknown');
      assert.equal(resumed[0].sample_duration, 2000);
    }
  }
  const mixed = performanceFixture({ serviceTier: 'ultrafast' });
  mixed.splice(4, 0, settings(1000, 'priority'));
  assert.equal(rowFor(mixed).speed_mode, 'mixed');
  assert.equal(rowFor(performanceFixture({ serviceTier: 'ultrafast-private' })).speed_mode, 'other');
});

test('contradictory or malformed per-turn service tier evidence fails closed', () => {
  const contradictory = rowFor(performanceFixture({
    serviceTier: 'priority', contextServiceTier: 'standard',
  }));
  assert.equal(contradictory.speed_mode, 'standard');

  const midTurn = performanceFixture({ serviceTier: 'standard' });
  midTurn.splice(4, 0, context(1000, 'synthetic-turn', 'gpt-6-astra', 'priority'));
  const mixed = rowFor(midTurn);
  assert.equal(mixed.speed_mode, 'mixed');
  assert.equal(mixed.speed_mode_source, 'mixed');

  const malformed = performanceFixture({ serviceTier: 'standard' });
  malformed[2].payload.service_tier = { private: 'untrusted' };
  const unknown = rowFor(malformed);
  assert.equal(unknown.speed_mode, 'unknown');
  assert.equal(unknown.speed_mode_source, 'unobserved');
  assert.equal(unknown.duration, 2000);
});

test('mid-turn changes are mixed, while bounded unknown values do not retain raw provider text', () => {
  const rows = performanceFixture({ serviceTier: 'priority' });
  rows.splice(4, 0, settings(1000, 'mystery-tier'));
  const row = rowFor(rows);
  assert.equal(row.speed_mode, 'mixed');
  assert.equal(row.speed_mode_source, 'mixed');
  assert.doesNotMatch(JSON.stringify(row), /mystery-tier/);

  const unknown = rowFor(performanceFixture({ serviceTier: 'mystery-tier' }));
  assert.equal(unknown.speed_mode, 'other');
  assert.equal(unknown.speed_mode_source, 'rollout_thread_settings');
  assert.doesNotMatch(JSON.stringify(unknown), /mystery-tier/);
});

test('missing and explicitly null speed settings remain unknown and unobserved', () => {
  const missing = rowFor(performanceFixture({ includeSetting: false }));
  assert.equal(missing.speed_mode, 'unknown');
  assert.equal(missing.speed_mode_source, 'unobserved');

  const rows = performanceFixture({ serviceTier: null });
  const explicitNull = rowFor(rows);
  assert.equal(explicitNull.speed_mode, 'unknown');
  assert.equal(explicitNull.speed_mode_source, 'unobserved');
});

test('bounded tier history compacts valid declarations without poisoning future mode lookup', () => {
  const rows = performanceFixture({ start: 1000, includeSetting: false });
  rows.splice(1, 0, ...Array.from({ length: 513 }, (_, index) => (
    settings(index, index % 2 === 0 ? 'priority' : 'standard')
  )));
  const parsed = parse(rows);
  assert.equal(parsed.result.length, 1);
  assert.equal(parsed.result[0].speed_mode, 'fast');
  assert.equal(parsed.result[0].speed_mode_source, 'rollout_thread_settings');
  assert.equal(parsed.parser.state().tier.invalid, false);
  assert.ok(parsed.parser.state().tier.timeline.length <= 2);
});

test('completed turn context history is retired so long valid logs do not poison later turns', () => {
  const rows = [record(0, 'session_meta', { id: 'synthetic-session' })];
  for (let index = 0; index < 513; index += 1) {
    const turnId = `turn-${index}`;
    const offset = index * 3 + 1;
    rows.push(
      context(offset, turnId),
      event(offset, 'task_started', { turn_id: turnId }),
      event(offset + 1, 'task_complete', {
        turn_id: turnId,
        duration_ms: 1,
      }),
    );
  }
  const parsed = parse(rows);
  assert.equal(parsed.result.length, 513);
  assert.equal(parsed.result.at(-1).model, 'gpt-6-astra');
  assert.equal(parsed.result.at(-1).turn_duration, 1);
  assert.deepEqual(parsed.parser.state().contextHistory, {});
  assert.equal(parsed.parser.state().contextHistoryInvalid, false);
});

test('missing or corrupt saved tier state invalidates a current turn mode', () => {
  for (const corrupt of [
    state => { delete state.tier; },
    state => { state.tier = null; },
    state => { state.tier = {}; },
    state => { state.tier = { timeline: [], invalid: false }; },
    state => { state.tier = { timeline: [], lastAt: null, invalid: false }; },
    state => { state.tier = { timeline: [], lastAt: 'not-a-timestamp', invalid: false }; },
    state => { state.tier = {
      timeline: [{ at: BASE, mode: 'fast', source: 'unobserved' }],
      lastAt: BASE,
      invalid: false,
    }; },
  ]) {
    const rows = performanceFixture({ serviceTier: 'priority' });
    const prefix = parse(rows.slice(0, 4));
    const saved = structuredClone(prefix.parser.state());
    corrupt(saved);
    const result = [];
    const resumed = createCodexPerformanceTimingParser(KEY, saved, row => result.push(row));
    rows.slice(4).forEach((row, index) => {
      resumed.line(Buffer.from(JSON.stringify(row)), index + 5, false);
    });
    assert.equal(result.length, 1);
    assert.equal(result[0].speed_mode, 'unknown');
    assert.equal(result[0].speed_mode_source, 'unobserved');
  }

  // A turn that began unobserved and then changed mode also loses its mixed
  // label when the saved declaration history is absent; timing stays valid.
  const mixedRows = performanceFixture({ includeSetting: false });
  const mixedPrefix = parse([...mixedRows.slice(0, 3), settings(1, 'priority')]);
  const mixedSaved = structuredClone(mixedPrefix.parser.state());
  mixedSaved.tier = { timeline: [], lastAt: null, invalid: false };
  const mixedResumed = parse(mixedRows.slice(3), mixedSaved).result[0];
  assert.equal(mixedResumed.speed_mode, 'unknown');
  assert.equal(mixedResumed.speed_mode_source, 'unobserved');
  assert.equal(mixedResumed.duration, 2000);
  assert.equal(mixedResumed.turn_duration, 202000);
  assert.equal(mixedResumed.ttft, 100);

  const fresh = parse([record(0, 'session_meta', { id: 'synthetic-session' })]);
  assert.equal(fresh.parser.state().tier.invalid, false);
  assert.deepEqual(fresh.parser.state().tier.timeline, []);
});

test('regressing, malformed, and equal-time conflicting model context cannot relabel a row', () => {
  const cases = [
    rows => rows.splice(4, 0, context(-1, 'synthetic-turn', 'gpt-6-astra')),
    rows => rows.splice(4, 0, context(0, 'synthetic-turn', 'gpt-5.6-luna')),
    rows => rows.splice(4, 0, record(0, 'turn_context', {
      turn_id: 'synthetic-turn', model: { private: 'unknown' }, effort: 'high',
    })),
  ];
  for (const mutate of cases) {
    const rows = performanceFixture();
    mutate(rows);
    const row = rowFor(rows);
    assert.equal(row.model, null);
    assert.equal(row.turn_duration, null);
    assert.equal(row.duration, null);
  }

  const unaffected = [
    record(0, 'session_meta', { id: 'synthetic-session' }),
    context(0, 'bad-turn'),
    event(0, 'task_started', { turn_id: 'bad-turn' }),
    context(-1, 'bad-turn'),
    event(1, 'task_complete', { turn_id: 'bad-turn', duration_ms: 1 }),
    context(10, 'good-turn'),
    event(10, 'task_started', { turn_id: 'good-turn' }),
    event(11, 'task_complete', { turn_id: 'good-turn', duration_ms: 1 }),
  ];
  const unaffectedRows = parse(unaffected).result;
  assert.equal(unaffectedRows.length, 2);
  assert.equal(unaffectedRows[1].model, 'gpt-6-astra');
  assert.equal(unaffectedRows[1].turn_duration, 1);
});

test('malformed, out-of-order, and unreadable settings fail closed without changing TPS qualification', () => {
  const malformed = performanceFixture({ serviceTier: 'priority' });
  malformed.splice(4, 0, event(1000, 'thread_settings_applied', {
    thread_settings: { service_tier: { private: 'value' } },
  }));
  const malformedRow = rowFor(malformed);
  assert.equal(malformedRow.speed_mode, 'unknown');
  assert.equal(malformedRow.speed_mode_source, 'unobserved');
  assert.equal(malformedRow.duration, 2000);

  const outOfOrder = performanceFixture({ includeSetting: false });
  outOfOrder.splice(1, 0, settings(-1, 'priority'));
  outOfOrder.splice(2, 0, settings(-2, 'standard'));
  const outOfOrderRow = rowFor(outOfOrder);
  assert.equal(outOfOrderRow.speed_mode, 'unknown');
  assert.equal(outOfOrderRow.speed_mode_source, 'unobserved');
  assert.equal(outOfOrderRow.duration, 2000);

  const unreadable = performanceFixture({ serviceTier: 'priority' });
  unreadable.splice(4, 0, Buffer.from('{"timestamp":"2026-09-01T12:00:01.000Z",'
    + '"type":"event_msg","payload":{"type":"thread_settings_applied",'));
  // The parser receives source lines as bytes. The malformed line is detected
  // by the timing-event needle and invalidates only the mode proof.
  const result = [];
  const parser = createCodexPerformanceTimingParser(KEY, null, row => result.push(row));
  unreadable.forEach((entry, index) => {
    const bytes = Buffer.isBuffer(entry) ? entry : Buffer.from(JSON.stringify(entry));
    parser.line(bytes, index + 1, false);
  });
  assert.equal(result.length, 1);
  assert.equal(result[0].speed_mode, 'unknown');
  assert.equal(result[0].speed_mode_source, 'unobserved');
  assert.equal(result[0].duration, null);

  const oversized = performanceFixture({ serviceTier: 'priority' });
  oversized.splice(4, 0, Buffer.from('{"timestamp":"2026-09-01T12:00:01.000Z",'
    + '"type":"event_msg","payload":{"type":"thread_settings_applied",'
    + '"thread_settings":{"service_tier":"priority","padding":"'
    + 'x'.repeat(1024 * 1024) + '"}}'));
  const oversizedResult = [];
  const oversizedParser = createCodexPerformanceTimingParser(KEY, null,
    row => oversizedResult.push(row));
  oversized.forEach((entry, index) => {
    const bytes = Buffer.isBuffer(entry) ? entry : Buffer.from(JSON.stringify(entry));
    oversizedParser.line(bytes, index + 1, Buffer.isBuffer(entry));
  });
  assert.equal(oversizedResult.length, 1);
  assert.equal(oversizedResult[0].speed_mode, 'unknown');
  assert.equal(oversizedResult[0].speed_mode_source, 'unobserved');
  assert.equal(oversizedResult[0].duration, null);
});

test('mode evidence survives parser restart without backfilling a later setting', () => {
  const rows = performanceFixture({ serviceTier: 'priority' });
  const split = 4;
  const first = parse(rows.slice(0, split));
  const resumedResult = [];
  const resumed = createCodexPerformanceTimingParser(KEY, first.parser.state(), row => resumedResult.push(row));
  rows.slice(split).forEach((row, index) => {
    resumed.line(Buffer.from(JSON.stringify(row)), split + index + 1, false);
  });
  assert.equal(resumedResult.length, 1);
  assert.equal(resumedResult[0].speed_mode, 'fast');
  assert.equal(resumedResult[0].speed_mode_source, 'rollout_thread_settings');

  const late = performanceFixture({ includeSetting: false });
  late.splice(1, 0, settings(203000, 'priority'));
  const lateRow = rowFor(late);
  assert.equal(lateRow.speed_mode, 'unknown');
  assert.equal(lateRow.speed_mode_source, 'unobserved');
});

test('per-turn mode override survives restart before task start and replay after task start', () => {
  const rows = performanceFixture({ serviceTier: 'standard', contextServiceTier: 'priority' });
  const cold = rowFor(rows);
  const prefix = parse(rows.slice(0, 3));
  const resumedResult = [];
  const resumed = createCodexPerformanceTimingParser(KEY, prefix.parser.state(),
    row => resumedResult.push(row));
  rows.slice(3).forEach((row, index) => {
    resumed.line(Buffer.from(JSON.stringify(row)), index + 4, false);
  });
  assert.equal(resumedResult.length, 1);
  assert.equal(resumedResult[0].speed_mode, 'fast');
  assert.equal(resumedResult[0].speed_mode_source, 'turn_context_service_tier');
  assert.equal(resumedResult[0].turn_duration, cold.turn_duration);

  const reordered = performanceFixture({ serviceTier: 'standard' });
  const turnContext = reordered.splice(2, 1)[0];
  turnContext.payload.service_tier = 'priority';
  reordered.splice(3, 0, turnContext);
  const split = parse(reordered.slice(0, 3));
  const replayed = parse(reordered.slice(3), split.parser.state()).result[0];
  assert.equal(replayed.speed_mode, 'fast');
  assert.equal(replayed.speed_mode_source, 'turn_context_service_tier');
});

test('pre-extension saved turns resume old timing fields but cannot invent full-turn proof', () => {
  const rows = performanceFixture({ serviceTier: 'priority' });
  const prefix = parse(rows.slice(0, 4));
  const saved = structuredClone(prefix.parser.state());
  delete saved.tier;
  for (const turn of Object.values(saved.turns)) {
    delete turn.mode;
    delete turn.modeSource;
    delete turn.modeMixed;
    delete turn.modeInvalid;
    delete turn.modelObserved;
    delete turn.stableModel;
    delete turn.modelStable;
    delete turn.boundaryInvalid;
    delete turn.turnDurationProof;
  }
  const result = [];
  const resumed = createCodexPerformanceTimingParser(KEY, saved, row => result.push(row));
  rows.slice(4).forEach((row, index) => {
    resumed.line(Buffer.from(JSON.stringify(row)), index + 5, false);
  });
  assert.equal(result.length, 1);
  assert.equal(result[0].duration, 2000);
  assert.equal(result[0].turn_duration, null);
});

test('concurrent turns retain separate full-turn rows and both become mixed on a shared mid-turn toggle', () => {
  const rows = [
    record(0, 'session_meta', { id: 'synthetic-session' }),
    settings(-1, 'priority', 'turn-a'),
    context(0, 'turn-a'),
    event(0, 'task_started', { turn_id: 'turn-a' }),
    context(500, 'turn-b'),
    event(500, 'task_started', { turn_id: 'turn-b' }),
    settings(1000, 'standard', 'turn-a'),
    item(2000, 'turn-a', 0, 2000, 'AgentMessage'),
    usage(2000, 'turn-a', 'turn-a-response', 100, 100),
    event(202000, 'task_complete', {
      turn_id: 'turn-a', duration_ms: 202000, time_to_first_token_ms: 100,
    }),
    item(2500, 'turn-b', 500, 2500, 'AgentMessage'),
    usage(2500, 'turn-b', 'turn-b-response', 100, 100),
    event(202500, 'task_complete', {
      turn_id: 'turn-b', duration_ms: 202000, time_to_first_token_ms: 100,
    }),
  ];
  const result = parse(rows).result;
  assert.equal(result.length, 2);
  assert.deepEqual(result.map(row => row.speed_mode), ['mixed', 'mixed']);
  assert.deepEqual(result.map(row => row.turn_duration), [202000, 202000]);
});

test('baseline regression: missing, overlapping, duplicate, conflicting, and mixed evidence fail closed', () => {
  const cases = [
    rows => rows.splice(3, 1),
    rows => { rows[6].payload.started_at_ms = BASE + 500; },
    rows => rows.splice(5, 0, structuredClone(rows[4])),
    rows => { rows[7].payload.turn_token_usage.output_tokens = 999; },
    rows => rows.splice(6, 0, context(201000, 'synthetic-turn', 'gpt-5.6-luna')),
  ];
  for (const mutate of cases) {
    const rows = baselineFixture();
    mutate(rows);
    assert.equal(parse(rows).result[0].duration, null);
  }
});

test('baseline regression: TTFT stays independent and missing TTFT is not zero', () => {
  const missingWindow = baselineFixture();
  missingWindow.splice(3, 1);
  assert.equal(parse(missingWindow).result[0].ttft, 100);
  const missingTtft = baselineFixture();
  delete missingTtft.at(-1).payload.time_to_first_token_ms;
  assert.equal(parse(missingTtft).result[0].ttft, null);
  assert.equal(parse(missingTtft).result[0].duration, 2000);
});

test('baseline regression: partial receipt coverage retains only the matching response', () => {
  const rows = baselineFixture();
  rows.splice(3, 1);
  const row = parse(rows).result[0];
  assert.equal(row.duration, null);
  assert.equal(row.tokens, 200);
  assert.equal(row.sample_method, 'receipt');
  assert.equal(row.sample_tokens, 100);
  assert.equal(row.sample_duration, 1000);
  assert.equal(row.sample_reasoning, 50);
  assert.equal(row.sample_responses, 1);
  assert.equal(row.sample_total_responses, 2);
});

test('baseline regression: unattributed model items cannot shorten a modern response window', () => {
  for (const turnId of [undefined, 'orphan-turn']) {
    const rows = baselineFixture();
    const orphan = structuredClone(rows[3]);
    orphan.payload.turn_id = turnId;
    rows.splice(3, 0, orphan);
    const row = parse(rows).result[0];
    assert.equal(row.duration, null);
    assert.equal(row.sample_tokens, 100);
    assert.equal(row.sample_duration, 1000);
  }
});

test('baseline regression: partial windows require unique identities and stable attribution', () => {
  for (const mutate of [
    rows => rows.splice(5, 0, structuredClone(rows[4])),
    rows => { rows[7].payload.turn_token_usage.output_tokens = 999; },
    rows => rows.splice(6, 0, context(201000, 'synthetic-turn', 'gpt-5.6-luna')),
  ]) {
    const rows = baselineFixture();
    mutate(rows);
    assert.equal(parse(rows).result[0].sample_duration, null);
  }
});

test('baseline regression: legacy endpoints exclude delayed tool waits', () => {
  const row = parse(baselineLegacyFixture()).result[0];
  assert.equal(row.duration, null);
  assert.equal(row.sample_method, 'legacy');
  assert.equal(row.sample_tokens, 200);
  assert.equal(row.sample_reasoning, 100);
  assert.equal(row.sample_duration, 2000);
  assert.equal(row.sample_responses, 2);
  assert.equal(row.sample_total_responses, 2);
  assert.equal(row.ttft, 100);
});

test('baseline regression: repeated legacy snapshots do not duplicate responses', () => {
  const rows = baselineLegacyFixture();
  rows.splice(8, 0, baselineCount(201000, 1100, 100));
  assert.equal(parse(rows).result[0].sample_tokens, 200);
  for (const mutate of [
    next => { next[7].payload.info.last_token_usage.output_tokens = 98; },
    next => { delete next[4].payload.started_at_ms; },
    next => { next[5].payload.internal_chat_message_metadata_passthrough.turn_id = 'different-turn'; },
    next => next.splice(6, 0, baselineOutput(1500, 'unknown_model_output')),
    next => next.splice(1, 1),
  ]) {
    const next = baselineLegacyFixture();
    mutate(next);
    const row = parse(next).result[0];
    assert.equal(row.sample_tokens, 100);
    assert.equal(row.sample_duration, 1000);
    assert.equal(row.sample_responses, 1);
  }
});

test('baseline regression: legacy counter resets and tool results cannot create false speed', () => {
  const rows = baselineLegacyFixture();
  rows[7] = baselineCount(201000, 900, 100);
  rows[10] = baselineCount(202000, 1000, 100);
  assert.equal(parse(rows).result[0].sample_tokens, 100);
  const withOutput = baselineLegacyFixture();
  withOutput.splice(7, 0, baselineOutput(201000));
  assert.equal(parse(withOutput).result[0].sample_tokens, 100);
});

test('baseline regression: legacy mirror cannot rescue rejected modern usage', () => {
  const rows = baselineLegacyFixture();
  rows.splice(6, 0, baselineUsage(1000, 'response-one', 100, 100));
  const row = parse(rows).result[0];
  assert.equal(row.sample_method, 'receipt');
  assert.equal(row.sample_tokens, 100);
  const invalid = baselineLegacyFixture();
  const missingIdentity = baselineUsage(1000, 'response-one', 100, 100);
  delete missingIdentity.payload.response_id;
  invalid.splice(6, 0, missingIdentity);
  assert.equal(parse(invalid).result[0].sample_duration, null);
});

test('baseline regression: concurrent active turns stay unattributed to legacy counts', () => {
  const rows = baselineLegacyFixture();
  rows.splice(4, 0, event(0, 'task_started', { turn_id: 'parallel-turn' }));
  assert.equal(parse(rows).result[0].sample_duration, null);
});

test('baseline regression: orphan modern usage and transient concurrent windows do not overcount', () => {
  const rows = baselineLegacyFixture();
  const orphan = baselineUsage(1000, 'orphan-response', 100, 100);
  orphan.payload.turn_id = 'orphan-turn';
  rows.splice(6, 0, orphan);
  assert.equal(parse(rows).result[0].sample_duration, null);
  const concurrent = baselineLegacyFixture();
  concurrent.splice(6, 0,
    event(1100, 'task_started', { turn_id: 'parallel-turn' }),
    event(1200, 'turn_aborted', { turn_id: 'parallel-turn' }));
  assert.equal(parse(concurrent).result[0].sample_tokens, 100);
});

test('baseline regression: unattributed model changes invalidate pending attribution', () => {
  const rows = baselineLegacyFixture();
  rows.splice(6, 0, context(1100, 'unknown-turn', 'gpt-5.6-luna'));
  const row = parse(rows).result[0];
  assert.equal(row.sample_duration, null);
  assert.equal(row.model, null);
  const noBaseline = baselineLegacyFixture();
  noBaseline.splice(1, 1);
  const partial = parse(noBaseline).result[0];
  assert.equal(partial.sample_responses, 1);
  assert.equal(partial.sample_total_responses, 2);
});

test('baseline regression: oversized timing and malformed records invalidate timing', () => {
  for (const type of ['timing', 'malformed', 'tool']) {
    const result = [];
    const parser = createCodexPerformanceTimingParser(KEY, null, row => result.push(row));
    baselineFixture().forEach((row, index) => {
      parser.line(Buffer.from(JSON.stringify(row)), index, false);
      if (index === 3) {
        const bytes = type === 'tool' ? Buffer.from(JSON.stringify(record(1000, 'response_item', {})))
          : type === 'malformed' ? Buffer.from('{"type":"token_usage_record",') : Buffer.from('{');
        parser.line(bytes, 33, type !== 'malformed');
      }
    });
    assert.equal(result[0].duration, type === 'tool' ? 2000 : null);
  }
});

test('baseline regression: forks and raw source identities never enter retained fields', () => {
  const fork = baselineFixture();
  fork[0].payload.forked_from_id = 'synthetic-parent';
  assert.equal(parse(fork).result.length, 0);
  const privateSentinel = baselineFixture();
  privateSentinel[3].payload.item.text = 'PRIVATE_SENTINEL';
  const parsed = parse(privateSentinel);
  assert.doesNotMatch(JSON.stringify({ result: parsed.result, state: parsed.parser.state() }),
    /PRIVATE_SENTINEL|synthetic-session|synthetic-turn|response-one/);
});

test('baseline regression: active-turn state remains bounded', () => {
  const parser = createCodexPerformanceTimingParser(KEY, null, () => {});
  parser.line(Buffer.from(JSON.stringify(baselineFixture()[0])), 1, false);
  for (let index = 0; index < 1000; index += 1) {
    parser.line(Buffer.from(JSON.stringify(event(index, 'task_started', {
      turn_id: `synthetic-${index}`,
    }))), index + 2, false);
  }
  assert.ok(Object.keys(parser.state().turns).length <= 8);
  assert.ok(Buffer.byteLength(JSON.stringify(parser.state())) <= 128 * 1024);
  assert.ok(parser.state().diagnostics.capacity > 0);
});
