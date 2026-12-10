import test from 'node:test';
import assert from 'node:assert/strict';
import { NeraStore } from '../cloud/db.mjs';
import { createBrainToolBroker, MAX_TOOL_RESULT_BYTES } from '../cloud/brain-tool-broker.mjs';
import { runBrainLoop } from '../cloud/brain-loop.mjs';

function storeWithTask() {
  const store = new NeraStore(':memory:');
  const task = store.createTask({ source: 'mailbox', title: 'Inspect', body: 'Inspect the repo.', target_repo: 'Owner/Repo' });
  return { store, task };
}

test('broker rejects path escapes and out-of-scope repositories before reading, and records telemetry', async () => {
  const { store, task } = storeWithTask();
  const reads = [], events = [];
  const broker = createBrainToolBroker({
    store, task, readRepo: async (operation, args) => { reads.push({ operation, args }); return { ok: true }; },
    emitTelemetry: event => { events.push(event); store.insertTelemetryEvent(event); }
  });
  try {
    const escaped = await broker.run('repo_read', { target_repo: 'Owner/Repo', path: '../etc/passwd' });
    assert.equal(escaped.ok, false);
    assert.equal(escaped.error.code, 'repo_path_forbidden');
    assert.equal(reads.length, 0);

    const foreign = await broker.run('repo_read', { target_repo: 'Other/Repo', path: 'src/index.js' });
    assert.equal(foreign.ok, false);
    assert.equal(foreign.error.code, 'repo_scope_denied');
    assert.equal(reads.length, 0);

    const allowed = await broker.run('repo_read', { path: 'src/index.js' });
    assert.equal(allowed.ok, true);
    assert.deepEqual(reads, [{ operation: 'repo_read', args: { path: 'src/index.js', target_repo: 'Owner/Repo' } }]);

    const rows = store.db.prepare("SELECT layer,module,event,status FROM telemetry_events WHERE layer='brain' ORDER BY id").all();
    assert.equal(rows.length, 3);
    assert.deepEqual(rows.map(row => row.event), ['tool_error', 'tool_error', 'tool_call']);
    assert.ok(rows.every(row => row.module === 'tool-broker'));
  } finally { store.close(); }
});

test('broker caps every tool response at 12 KB', async () => {
  const { store, task } = storeWithTask();
  const broker = createBrainToolBroker({
    store, task, emitTelemetry: () => {},
    readRepo: async () => ({ content: 'x'.repeat(80 * 1024), path: 'big.txt' })
  });
  try {
    const result = await broker.run('repo_read', { path: 'big.txt' });
    assert.equal(result.ok, true);
    assert.equal(result.result.truncated, true);
    assert.ok(Buffer.byteLength(JSON.stringify(result.result)) <= MAX_TOOL_RESULT_BYTES);
  } finally { store.close(); }
});

test('multi-step tool_calls gather evidence and converge to a final decision', async () => {
  const { store, task } = storeWithTask();
  const calls = [], requests = [], events = [];
  const broker = createBrainToolBroker({ store, task, emitTelemetry: event => { events.push(event); store.insertTelemetryEvent(event); },
    readRepo: async (operation, args) => { calls.push({ operation, args }); return { path: args.path, content: 'export const ready = true;' }; } });
  const fetchImpl = async (url, init) => {
    requests.push({ url, headers: init.headers, body: JSON.parse(init.body) });
    if (requests.length === 1)
      return Response.json({ choices: [{ message: { role: 'assistant', content: null, tool_calls: [
        { id: 'call-1', type: 'function', function: { name: 'repo_search', arguments: JSON.stringify({ query: 'ready' }) } }
      ] } }], usage: { prompt_tokens: 10, completion_tokens: 5 } });
    if (requests.length === 2)
      return Response.json({ choices: [{ message: { role: 'assistant', content: null, tool_calls: [
        { id: 'call-2', type: 'function', function: { name: 'repo_read', arguments: JSON.stringify({ path: 'src/index.js' }) } }
      ] } }], usage: { prompt_tokens: 12, completion_tokens: 6 } });
    return Response.json({ choices: [{ message: { role: 'assistant', content: '{"action":"continue","reason":"verified"}' } }],
      usage: { prompt_tokens: 8, completion_tokens: 4 } });
  };
  try {
    const result = await runBrainLoop({
      messages: [{ role: 'system', content: 'decide' }, { role: 'user', content: 'inspect' }],
      tools: broker.tools, broker, fetchImpl, magpieUrl: 'http://magpie.test', maxSteps: 5,
      taskId: task.id, passportId: 'pp_1', purpose: 'supervision'
    });
    assert.equal(result.content, '{"action":"continue","reason":"verified"}');
    assert.equal(result.steps, 3);
    assert.equal(result.tool_calls, 2);
    assert.equal(result.used_tools, true);
    assert.deepEqual(calls.map(call => call.operation), ['repo_search', 'repo_read']);
    // Tool results are appended as tool messages before the next reasoning turn.
    assert.equal(requests[1].body.messages.at(-1).role, 'tool');
    assert.match(requests[1].body.messages.at(-1).content, /export const ready/);
    assert.equal(requests[0].body.tools.length, broker.tools.length);
    for (const request of requests) {
      assert.equal(request.headers['X-Nera-Task-Id'], task.id);
      assert.equal(request.headers['X-Nera-Passport-Id'], 'pp_1');
      assert.equal(request.headers['X-Nera-Request-Purpose'], 'supervision');
    }
    assert.ok(events.some(event => event.event === 'tool_call'));
  } finally { store.close(); }
});

test('an exhausted step budget forces one final tools-free convergence turn', async () => {
  const { store, task } = storeWithTask();
  const requests = [];
  const broker = createBrainToolBroker({ store, task, emitTelemetry: () => {},
    getNodes: () => [{ node_id: 'n1', online: true }] });
  const fetchImpl = async (_url, init) => {
    const body = JSON.parse(init.body);
    requests.push(body);
    if (body.tools)
      return Response.json({ choices: [{ message: { content: null, tool_calls: [
        { id: 'call-' + requests.length, type: 'function', function: { name: 'node_status', arguments: '{}' } }
      ] } }] });
    return Response.json({ choices: [{ message: { content: 'final answer from collected evidence' } }] });
  };
  try {
    const result = await runBrainLoop({
      messages: [{ role: 'user', content: 'check' }], tools: broker.tools, broker,
      fetchImpl, magpieUrl: 'http://magpie.test', maxSteps: 3, purpose: 'brain'
    });
    assert.equal(result.forced_final, true);
    assert.equal(result.steps, 3);
    assert.equal(result.tool_calls, 3);
    assert.equal(result.content, 'final answer from collected evidence');
    assert.equal(requests.length, 4);
    assert.ok(requests.slice(0, 3).every(body => Array.isArray(body.tools) && body.tools.length));
    assert.equal(requests[3].tools, undefined);
    assert.match(requests[3].messages.at(-1).content, /证据/);
  } finally { store.close(); }
});

test('brain tool broker isolates tools by purpose and blocks graph_mutate for supervision/ci_decision', async () => {
  const { store, task } = storeWithTask();
  const events = [];
  try {
    for (const purpose of ['supervision', 'ci_decision', 'recovery']) {
      const roBroker = createBrainToolBroker({ store, task, purpose, emitTelemetry: ev => events.push(ev) });
      assert.equal(roBroker.toolNames.includes('graph_mutate'), false, purpose);
      assert.equal(roBroker.toolNames.length, 7, purpose);
      const denied = await roBroker.run('graph_mutate', { operation: 'pivot', reason: 'test' });
      assert.equal(denied.ok, false);
      assert.equal(denied.error.code, 'tool_not_allowed');
    }
    assert.ok(events.some(e => e.event === 'tool_error' && e.payload?.error === 'tool_not_allowed'));

    for (const purpose of ['triage', 'long_task_review', 'signal_eval']) {
      const rwBroker = createBrainToolBroker({ store, task, purpose, emitTelemetry: () => {} });
      assert.equal(rwBroker.toolNames.includes('graph_mutate'), true, purpose);
      assert.equal(rwBroker.toolNames.length, 8, purpose);
    }
  } finally { store.close(); }
});
