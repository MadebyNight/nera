import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter, once } from 'node:events';
import { execFileSync } from 'node:child_process';
import { Readable, Writable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { WebSocketServer } from 'ws';
import { NeraStore } from '../cloud/db.mjs';
import { createCloudServer } from '../cloud/server.mjs';
import { createTaskSettlement } from '../cloud/task-settlement.mjs';
import { createLongTaskManager } from '../cloud/long-tasks.mjs';
import { createLocalDaemon, createTaskNotifier } from '../local/daemon.mjs';

const never = () => new Promise(() => {});
const rpc = (name, args = {}) => ({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
const data = response => JSON.parse(response.body.result.content[0].text);
async function until(predicate) {
  for (let i = 0; i < 400; i++) {
    const value = await predicate();
    if (value) return value;
    await delay(5);
  }
  assert.fail('phase 1 fixture timed out');
}
function appFixture(t, extra = {}) {
  const memoryDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nera-delivery-'));
  const app = createCloudServer({ store: new NeraStore(':memory:'), memoryDir,
    apiToken: 'phase1', nodeSecret: 'phase1-node', schedulerIntervalMs: 60000,
    fetchImpl: async () => assert.fail('unexpected network request'),
    gateRunner: { processIssue: async () => ({ stage: 'passed' }), pollPending: async () => [] },
    lightWorkerHandler: async () => '你好，已完成翻译。', ...extra });
  const originalStop = app.stop;
  let stopping;
  app.stop = () => stopping ??= originalStop();
  t.after(async () => { await app.stop(); fs.rmSync(memoryDir, { recursive: true, force: true }); });
  return app;
}
function beginRequest(app, route, body) {
  const req = Readable.from(body == null ? [] : [Buffer.from(JSON.stringify(body))]);
  Object.assign(req, { method: body == null ? 'GET' : 'POST', url: route,
    headers: { host: 'fixture.invalid', authorization: 'Bearer phase1', 'content-type': 'application/json' } });
  const res = new EventEmitter();
  Object.assign(res, { headersSent: false, writableEnded: false,
    writeHead(status) { this.status = status; this.headersSent = true; },
    end(value) { this.body = value ? JSON.parse(value) : null; this.writableEnded = true; } });
  const promise = app.server.listeners('request')[0](req, res).then(() => res);
  return { req, res, promise };
}
const request = (app, route, body) => beginRequest(app, route, body).promise;
const send = (app, args) => request(app, '/mcp', rpc('send_to_nera', { target_node: 'cloud', content: '把 Hello 翻译成中文。', ...args }));
function addNode(app, id, platform, nodeType = 'local', extra = {}) {
  const ws = new EventEmitter(), messages = [], observations = [];
  ws.readyState = 1;
  ws.send = raw => {
    const message = JSON.parse(raw);
    messages.push(message);
    if (message.type === 'task.notify') {
      observations.push({ task: app.store.getTask(message.payload.task_id),
        results: app.store.db.prepare('SELECT * FROM task_results WHERE task_id=?').all(message.payload.task_id),
        replies: app.store.listInboxMessages().filter(item => item.task_id === message.payload.task_id) });
    }
    if (extra.throwOnNotify && message.type === 'task.notify') throw new Error('fixture send failed');
  };
  ws.close = () => { ws.readyState = 3; ws.emit('close'); };
  app.wss.emit('connection', ws, { headers: { 'x-node-type': nodeType } }, id);
  const heartbeat = (values = {}) => ws.emit('message', Buffer.from(JSON.stringify({
    type: 'node.heartbeat', node_type: nodeType, os: platform, execution_ready: false,
    max_workers: 2, active_workers: 0, running_passports: [], workspace_modes: ['host', 'repository'], ...values
  })));
  heartbeat(extra.heartbeat);
  return { ws, messages, observations, heartbeat, notifications: () => messages.filter(item => item.type === 'task.notify') };
}

test('MCP publishes and validates finite wait_sec and boolean auto_ack without creating invalid tasks', async t => {
  const app = appFixture(t);
  const tools = (await request(app, '/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/list' })).body.result.tools;
  const { description, ...waitSchema } = tools.find(item => item.name === 'send_to_nera').inputSchema.properties.wait_sec;
  assert.deepEqual(waitSchema, { type: 'number', minimum: 0, maximum: 25, default: 0 });
  assert.deepEqual(tools.find(item => item.name === 'check_nera_inbox').inputSchema.properties.auto_ack, { type: 'boolean', default: false });
  assert.equal(tools.find(item => item.name === 'check_nera_inbox').annotations.readOnlyHint, false);
  for (const wait_sec of [null, '1', true, -0.1, 25.1, Infinity, NaN]) {
    assert.equal((await send(app, { wait_sec })).body.error.code, -32602);
  }
  for (const auto_ack of [null, 'true', 1]) {
    assert.equal((await request(app, '/mcp', rpc('check_nera_inbox', { auto_ack }))).body.error.code, -32602);
  }
  assert.equal(app.store.db.prepare('SELECT count(*) n FROM tasks').get().n, 0);
});

test('wait_sec subscribes before scheduling, returns fast committed results and preserves explicit ACK', async t => {
  const app = appFixture(t);
  const tick = app.scheduler.tick;
  app.scheduler.tick = async () => { assert.equal(app.taskSettlementBus.size, 1); await tick(); };
  const pending = beginRequest(app, '/mcp', rpc('send_to_nera', {
    target_node: 'cloud', content: '把 Hello 翻译成中文。', wait_sec: 1
  }));
  const result = data(await pending.promise);
  assert.equal(result.status, 'done');
  assert.equal(result.task_status, 'done');
  assert.equal(result.result_summary, '你好，已完成翻译。');
  assert.deepEqual(result.artifacts_meta, { pr_url: null, evidence: null });
  assert.ok(result.message_id);
  assert.ok(result.outbound_message_id);
  assert.match(result.monitor_url, new RegExp(result.task_id));
  const inbox = () => request(app, '/mcp', rpc('check_nera_inbox', { thread_id: result.thread_id })).then(data);
  assert.equal((await inbox()).messages[0].id, result.outbound_message_id);
  assert.equal((await inbox()).messages[0].read_at, null);
  await request(app, '/mcp', rpc('ack_nera_inbox', { message_ids: [result.outbound_message_id], thread_id: result.thread_id }));
  assert.deepEqual((await inbox()).messages, []);
  assert.equal(app.taskSettlementBus.size, 0);
  assert.equal(pending.req.listenerCount('aborted'), 0);
  assert.equal(pending.req.listenerCount('close'), 0);
  assert.equal(pending.res.listenerCount('close'), 0);
});

test('real HTTP request-body close does not cancel wait_sec before a delayed settlement', async t => {
  const app = appFixture(t, { lightWorkerHandler: async () => { await delay(30); return 'HTTP settled result'; } });
  const { port } = await app.start(0);
  const response = await fetch('http://127.0.0.1:' + port + '/mcp', { method: 'POST',
    headers: { authorization: 'Bearer phase1', 'content-type': 'application/json' },
    body: JSON.stringify(rpc('send_to_nera', { target_node: 'cloud', content: '把 Hello 翻译成中文。', wait_sec: 1 })) });
  const result = data({ body: await response.json() });
  assert.equal(result.task_status, 'done');
  assert.equal(result.result_summary, 'HTTP settled result');
  assert.ok(result.outbound_message_id);
  assert.equal(app.taskSettlementBus.size, 0);
});

test('a slow scheduler cannot extend the wait deadline or prevent response-close cleanup', async t => {
  const app = appFixture(t);
  app.scheduler.tick = never;
  const timedOut = data(await send(app, { target_node: 'local', content: '执行 uptime 并回报真实输出。', wait_sec: 0.025 }));
  assert.equal(timedOut.status, 'queued');
  assert.equal(app.taskSettlementBus.size, 0);
  const pending = beginRequest(app, '/mcp', rpc('send_to_nera', { target_node: 'local', content: '执行 uptime 并回报真实输出。', wait_sec: 25 }));
  await until(() => app.taskSettlementBus.size === 1);
  pending.res.destroyed = true; pending.res.emit('close');
  await pending.promise;
  assert.equal(app.taskSettlementBus.size, 0);
});

for (const state of ['queued', 'running', 'dispatched']) {
  test('wait_sec timeout preserves the real ' + state + ' receipt and removes wait resources', async t => {
    const app = appFixture(t, { lightWorkerHandler: never });
    if (state === 'dispatched') addNode(app, 'fixture-host', 'linux', 'local', { heartbeat: { execution_ready: true } });
    const pending = beginRequest(app, '/mcp', rpc('send_to_nera', {
      target_node: state === 'running' ? 'cloud' : 'local',
      content: state === 'running' ? '把 Hello 翻译成中文。' : '执行 uptime 并回报真实输出。', wait_sec: 0.025
    }));
    const result = data(await pending.promise);
    assert.equal(result.status, state);
    assert.equal(result.task_status, undefined);
    assert.equal(result.result_summary, undefined);
    assert.equal(result.outbound_message_id, undefined);
    assert.equal(app.taskSettlementBus.size, 0);
    assert.equal(pending.req.listenerCount('aborted'), 0);
    assert.equal(pending.res.listenerCount('close'), 0);
  });
}

test('default wait and long_task remain asynchronous even when wait_sec is 25', async t => {
  const app = appFixture(t, { lightWorkerHandler: never });
  const ordinary = data(await send(app, {}));
  assert.ok(['queued', 'running'].includes(ordinary.status));
  assert.equal(ordinary.task_status, undefined);
  const long = data(await send(app, { wait_sec: 25, long_task: { mode: 'goal' }, request_id: 'async-mount' }));
  assert.ok(long.long_task_id);
  assert.ok(['queued', 'running'].includes(long.status));
  assert.equal(long.task_status, undefined);
  assert.equal(app.taskSettlementBus.size, 0);
});

test('wait_sec observes a result committed before subscription without waiting for another event', async t => {
  const app = appFixture(t);
  const createTask = app.store.createTask.bind(app.store);
  let outbound;
  app.store.createTask = prepared => {
    const task = createTask(prepared);
    const passport = app.store.createPassport({ task_id: task.id, node_id: 'cloud', engine: 'cloud-light', model_group: 'fixture' });
    app.store.transaction(() => {
      app.store.updateTaskStatus(task.id, 'done', 'already committed');
      app.store.completePassportIfActive(passport.id, 'completed');
      app.store.db.prepare('INSERT INTO task_results(passport_id,task_id,outcome,summary,pr_url,evidence_json,created_at,delivered_at) VALUES(?,?,?,?,?,?,?,?)')
        .run(passport.id, task.id, 'done', 'already committed', 'https://github.com/test/repo/pull/1', '{"tests":"passed"}', Date.now(), Date.now());
      outbound = app.store.createMailboxMessage({ receipt_key: 'result:' + passport.id, task_id: task.id, thread_id: task.thread_id,
        direction: 'outbound', sender: 'nera', channel: 'chatgpt_mcp', content: 'already committed' });
    });
    return task;
  };
  const result = data(await send(app, { wait_sec: 25 }));
  assert.equal(result.task_status, 'done');
  assert.equal(result.outbound_message_id, outbound.id);
  assert.deepEqual(result.artifacts_meta, { pr_url: 'https://github.com/test/repo/pull/1', evidence: { tests: 'passed' } });
  assert.equal(app.taskSettlementBus.size, 0);
});

for (const event of ['aborted', 'request-close', 'response-close', 'server-stop']) {
  test('waiting calls release listeners and deadline on ' + event, async t => {
    const app = appFixture(t, { lightWorkerHandler: never });
    const pending = beginRequest(app, '/mcp', rpc('send_to_nera', {
      target_node: 'local', content: '执行 uptime 并回报真实输出。', wait_sec: 25
    }));
    await until(() => app.taskSettlementBus.size === 1);
    if (event === 'server-stop') await app.stop();
    else if (event === 'response-close') { pending.res.destroyed = true; pending.res.emit('close'); }
    else { pending.req.aborted = true; pending.req.emit(event === 'aborted' ? 'aborted' : 'close'); }
    await pending.promise;
    assert.equal(app.taskSettlementBus.size, 0);
    assert.equal(pending.req.listenerCount('aborted'), 0);
    assert.equal(pending.req.listenerCount('close'), 0);
    assert.equal(pending.res.listenerCount('close'), 0);
  });
}

test('auto_ack acknowledges only returned outbound IDs in the requested thread and remains opt-in', async t => {
  const app = appFixture(t);
  const message = (thread_id, direction = 'outbound') => app.store.createMailboxMessage({
    thread_id, direction, sender: 'nera', channel: 'chatgpt_mcp', content: 'fixture' });
  const first = message('first'), other = message('other'), inbound = message('first', 'inbound');
  const inbox = args => request(app, '/mcp', rpc('check_nera_inbox', args)).then(data);
  for (const args of [{ thread_id: 'first' }, { thread_id: 'first', auto_ack: false }]) {
    const result = await inbox(args);
    assert.deepEqual(result.messages.map(item => item.id), [first.id]);
    assert.equal(result.auto_acked, undefined);
    assert.equal(app.store.listInboxMessages({ unreadOnly: true }).length, 2);
  }
  const acked = await inbox({ thread_id: 'first', auto_ack: true });
  assert.equal(acked.auto_acked, true);
  assert.deepEqual(acked.messages.map(item => item.id), [first.id]);
  assert.deepEqual((await inbox({ thread_id: 'first' })).messages, []);
  assert.deepEqual(app.store.listInboxMessages({ unreadOnly: true }).map(item => item.id), [other.id]);
  const readAt = app.store.db.prepare('SELECT read_at FROM mailbox_messages WHERE id=?').get(first.id).read_at;
  assert.ok(readAt);
  await inbox({ thread_id: 'first', unread_only: false, auto_ack: true });
  assert.equal(app.store.db.prepare('SELECT read_at FROM mailbox_messages WHERE id=?').get(first.id).read_at, readAt);
  assert.equal(app.store.db.prepare('SELECT read_at FROM mailbox_messages WHERE id=?').get(inbound.id).read_at, null);
  assert.equal((await inbox({ thread_id: 'empty', auto_ack: true })).auto_acked, undefined);
  assert.equal((await inbox({ auto_ack: true })).auto_acked, true);
  assert.deepEqual((await inbox({})).messages, []);
});

test('settlement emits once after COMMIT, ignores notification failures and never emits a rolled-back delivery', async t => {
  const store = new NeraStore(':memory:');
  let inTransaction = false;
  const transaction = store.transaction.bind(store);
  store.transaction = fn => {
    inTransaction = true;
    try { return transaction(fn); } finally { inTransaction = false; }
  };
  const seen = [];
  const settlement = createTaskSettlement({ store, sendToNode: () => {}, emitTelemetry: () => {},
    onSettled: value => { seen.push({ value, inTransaction,
      delivered: store.db.prepare('SELECT delivered_at FROM task_results WHERE task_id=?').get(value.task_id).delivered_at,
      outbound: store.db.prepare('SELECT id,read_at FROM mailbox_messages WHERE id=?').get(value.outbound_message_id) });
      throw new Error('notification transport unavailable'); } });
  t.after(() => { settlement.stop(); store.close(); });
  const task = store.createTask({ source: 'mailbox', thread_id: 'settled', title: 'fixture', body: 'fixture', target_node: 'cloud' });
  const pp = store.createPassport({ task_id: task.id, node_id: 'cloud', engine: 'cloud-light', model_group: 'fixture' });
  settlement.record(pp, 'done', 'committed summary', { pr_url: 'https://github.com/test/repo/pull/1', evidence: { passed: true } });
  const createMessage = store.createMailboxMessage.bind(store);
  store.createMailboxMessage = () => { throw new Error('rollback fixture'); };
  await settlement.flush(pp.id);
  assert.equal(seen.length, 0);
  assert.equal(store.db.prepare('SELECT delivered_at FROM task_results WHERE passport_id=?').get(pp.id).delivered_at, null);
  store.createMailboxMessage = createMessage;
  store.db.prepare('UPDATE task_results SET next_attempt=0 WHERE passport_id=?').run(pp.id);
  await settlement.flush(pp.id);
  await settlement.flush(pp.id);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].inTransaction, false);
  assert.ok(seen[0].delivered);
  assert.equal(seen[0].outbound.read_at, null);
  assert.deepEqual(seen[0].value.artifacts_meta, { pr_url: 'https://github.com/test/repo/pull/1', evidence: { passed: true } });
  assert.equal(store.getTask(task.id).status, 'done');
  assert.equal(store.db.prepare('SELECT attempts FROM task_results WHERE passport_id=?').get(pp.id).attempts, 1);
});

test('task.notify targets fresh local desktops after commit, deduplicates results and tolerates send failures', async t => {
  const app = appFixture(t);
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const stale = addNode(app, 'stale', 'darwin');
  const offline = addNode(app, 'offline', 'win32'); offline.ws.close();
  now += 30001;
  const mac = addNode(app, 'mac', 'darwin');
  const win = addNode(app, 'win', 'win32');
  const linux = addNode(app, 'linux', 'linux');
  const cloud = addNode(app, 'cloud-desktop', 'darwin', 'cloud-worker');
  const broken = addNode(app, 'broken', 'darwin', 'local', { throwOnNotify: true });
  const task = app.store.createTask({ source: 'mailbox', thread_id: 'desktop', title: 'Desktop completion', body: 'fixture', target_node: 'local' });
  const pp = app.store.createPassport({ task_id: task.id, node_id: 'mac', engine: 'claude-p', model_group: 'fixture', status: 'active' });
  app.store.updateTaskStatus(task.id, 'running');
  const completion = { type: 'task.result', task_id: task.id, passport_id: pp.id, status: 'completed', exit_code: 0, accept_report: 'Desktop result' };
  mac.ws.emit('message', Buffer.from(JSON.stringify(completion)));
  await until(() => mac.notifications().length);
  mac.ws.emit('message', Buffer.from(JSON.stringify(completion)));
  await delay(10);
  for (const node of [mac, win, broken]) {
    assert.equal(node.notifications().length, 1);
    const payload = node.notifications()[0].payload;
    assert.deepEqual(Object.keys(payload).sort(), ['monitor_url', 'status', 'subject', 'summary', 'task_id', 'thread_id']);
    assert.equal(payload.task_id, task.id);
    assert.equal(payload.thread_id, task.thread_id);
    assert.equal(payload.subject, task.title);
    assert.equal(payload.status, 'done');
    assert.equal(payload.summary, 'Desktop result');
    assert.match(payload.monitor_url, new RegExp(task.id));
    assert.equal(node.observations[0].task.status, 'done');
    assert.ok(node.observations[0].results[0].delivered_at);
    assert.equal(node.observations[0].replies.length, 1);
  }
  for (const node of [stale, offline, linux, cloud]) assert.equal(node.notifications().length, 0);
  assert.equal(app.store.getTask(task.id).status, 'done');

  const finishAgain = async ({ incrementVersion = false, failed = false } = {}) => {
    if (incrementVersion) app.store.db.prepare('UPDATE tasks SET version=version+1 WHERE id=?').run(task.id);
    app.store.updateTaskStatus(task.id, 'running');
    const next = app.store.createPassport({ task_id: task.id, node_id: 'mac', engine: 'claude-p', model_group: 'fixture', status: 'active' });
    mac.ws.emit('message', Buffer.from(JSON.stringify({ ...completion, passport_id: next.id,
      ...(failed ? { status: 'failed', exit_code: 1, accept_report: 'worker failed' } : {}) })));
    await until(() => app.store.db.prepare('SELECT delivered_at FROM task_results WHERE passport_id=?').get(next.id)?.delivered_at);
  };
  await finishAgain();
  assert.equal(mac.notifications().length, 1, 'same task/version/status is deduplicated even across distinct results');
  await finishAgain({ incrementVersion: true });
  assert.equal(mac.notifications().length, 2, 'a new version may notify again');
  await finishAgain({ failed: true });
  assert.equal(mac.notifications().length, 3, 'a different terminal status may notify for the same version');
  assert.equal(mac.notifications()[2].payload.status, 'failed');
});

test('manual stop wakes the MCP waiter and notifies desktops after the cancellation receipt commits', async t => {
  const app = appFixture(t);
  const mac = addNode(app, 'desktop', 'darwin');
  const waiting = beginRequest(app, '/mcp', rpc('send_to_nera', {
    target_node: 'local', content: '执行 uptime 并回报真实输出。', wait_sec: 25
  }));
  await until(() => app.taskSettlementBus.size === 1);
  const [taskId] = app.taskSettlementBus.keys();
  const stopped = await request(app, '/api/tasks/' + taskId + '/abort', {});
  assert.equal(stopped.status, 200);
  const result = data(await waiting.promise);
  assert.equal(result.task_status, 'failed');
  assert.ok(result.outbound_message_id);
  assert.equal(mac.notifications().length, 1);
  assert.equal(mac.notifications()[0].payload.status, 'failed');
  assert.equal(mac.observations[0].task.status, 'failed');
  assert.equal(mac.observations[0].replies[0].id, result.outbound_message_id);
  assert.equal(app.taskSettlementBus.size, 0);
});

test('server forwards long-parent completion, needs_input, reopening and manual stop with version/state dedup', async t => {
  let action = 'complete';
  const app = appFixture(t, { longTaskReview: async () => ({ action, reason: 'fixture reason', progress: 'fixture progress',
    made_progress: true, completion_evidence: 'fixture checks passed' }) });
  const desktop = addNode(app, 'long-desktop', 'darwin');
  const mounted = app.longTasks.mount({ source: 'mailbox', title: 'Long parent', body: '翻译一句话', target_node: 'local', thread_id: 'parent-notify' }, { mode: 'goal' });
  const id = mounted.long_task.id;
  app.store.updateTaskStatus(mounted.task.id, 'done', 'first round result');
  app.longTasks.tick();
  await until(() => desktop.notifications().some(message => message.payload.task_id === id));
  const first = desktop.notifications()[0].payload;
  assert.equal(first.status, 'completed');
  assert.equal(first.thread_id, 'parent-notify');
  assert.equal(first.summary, 'fixture progress');
  assert.match(first.monitor_url, new RegExp(mounted.task.id));
  assert.ok(app.store.listInboxMessages().some(message => message.content.includes('目标已完成')));
  app.longTasks.tick(); app.longTasks.tick();
  assert.equal(desktop.notifications().length, 1);
  app.longTasks.manage(id, 'update', { reopen: true, content: '用户要求再检查一次。' });
  action = 'needs_input';
  app.longTasks.tick();
  const next = app.longTasks.get(id).current_task_id;
  app.store.updateTaskStatus(next, 'done', 'second round result');
  app.longTasks.tick();
  await until(() => desktop.notifications().length === 2);
  assert.equal(desktop.notifications()[1].payload.status, 'needs_input');
  await request(app, '/mcp', rpc('manage_nera_long_task', { long_task_id: id, action: 'resume' }));
  await new Promise(r => setTimeout(r, 20));
  await request(app, '/mcp', rpc('manage_nera_long_task', { long_task_id: id, action: 'stop' }));
  await until(() => desktop.notifications().at(-1)?.payload?.status === 'cancelled');
  assert.equal(desktop.notifications().at(-1).payload.status, 'cancelled');
  const count = desktop.notifications().length;
  await request(app, '/mcp', rpc('manage_nera_long_task', { long_task_id: id, action: 'stop' }));
  assert.equal(desktop.notifications().length, count);
});

for (const state of ['completed', 'needs_input', 'review_failed']) {
  test('long-task ' + state + ' notification follows parent and receipt COMMIT and emits once', async t => {
    const store = new NeraStore(':memory:');
    const notices = [];
    let now = Date.now(), inTransaction = false;
    const transaction = store.transaction.bind(store);
    store.transaction = fn => { inTransaction = true; try { return transaction(fn); } finally { inTransaction = false; } };
    const manager = createLongTaskManager({ store, nowFn: () => now, retryMs: 10,
      review: async () => {
        if (state === 'review_failed') throw new Error('review offline');
        return { action: state === 'completed' ? 'complete' : 'needs_input', reason: 'fixture reason',
          progress: 'fixture progress', made_progress: true, completion_evidence: 'fixture passed checks' };
      },
      notifyTask: parent => { notices.push({ parent, inTransaction, replies: store.listInboxMessages() }); } });
    t.after(async () => { await manager.stop(); store.close(); });
    const mounted = manager.mount({ source: 'mailbox', title: 'Long task', body: '翻译一句话', target_node: 'cloud', thread_id: 'long-desktop' }, { mode: 'goal' });
    store.updateTaskStatus(mounted.task.id, 'done', 'round completed');
    for (let attempt = 0; attempt < (state === 'review_failed' ? 3 : 1); attempt++) {
      manager.tick();
      await until(() => manager.get(mounted.long_task.id).review_task_id == null &&
        (state === 'review_failed' ? manager.get(mounted.long_task.id).review_errors > attempt : notices.length > 0));
      now += 11;
    }
    manager.tick(); manager.tick();
    assert.equal(notices.length, 1);
    assert.equal(notices[0].inTransaction, false);
    assert.equal(notices[0].parent.state, state === 'completed' ? 'completed' : 'needs_input');
    assert.equal(notices[0].replies.length, 1);
    assert.equal(notices[0].replies[0].thread_id, 'long-desktop');
  });
}

function execRecorder({ deferred = false, error = null } = {}) {
  const calls = [];
  let active = 0, peak = 0;
  const execFileImpl = (program, args, options, callback) => {
    active++; peak = Math.max(peak, active);
    const child = new EventEmitter();
    const call = { program, args, options, input: '', done: false };
    child.stdin = new Writable({ write(chunk, _encoding, done) { call.input += chunk.toString(); done(); } });
    call.finish = () => { if (call.done) return; call.done = true; active--; callback(error); };
    child.kill = call.finish;
    calls.push(call);
    if (!deferred) queueMicrotask(call.finish);
    return child;
  };
  return { calls, execFileImpl, peak: () => peak };
}
const malicious = { task_id: 'task_"; do shell script "touch /tmp/injected"', thread_id: "thread' $(whoami)",
  subject: '\"; display dialog \"INJECTED\" & <title> $env:PATH', status: 'done',
  summary: '</text></binding></visual><audio src="bad"/>\n$(touch /tmp/injected) `id`', monitor_url: 'https://nera.example/?task=x' };

test('darwin notifications keep untrusted text in argv and optional clipboard text on stdin', async () => {
  const recorder = execRecorder();
  const notifier = createTaskNotifier({ platform: 'darwin', env: {}, execFileImpl: recorder.execFileImpl });
  assert.equal(await notifier.notify(malicious), true);
  assert.equal(recorder.calls.length, 1);
  const call = recorder.calls[0];
  assert.equal(call.program, 'osascript');
  assert.deepEqual(call.args.slice(0, 2), ['-e', 'on run argv\ndisplay notification (item 1 of argv) with title (item 2 of argv) subtitle (item 3 of argv)\nend run']);
  assert.equal(call.args[2], '--');
  assert.equal(call.args[3], malicious.summary + '\n' + malicious.monitor_url);
  assert.equal(call.args[4], malicious.subject);
  assert.equal(call.args[5], 'done · ' + malicious.task_id);
  assert.equal(call.options.timeout, 3000);
  assert.equal(call.options.shell, undefined);
  notifier.stop();
  const copier = createTaskNotifier({ platform: 'darwin', env: { NERA_NOTIFY_COPY_PROMPT: 'true' }, execFileImpl: recorder.execFileImpl });
  await copier.notify(malicious);
  const copy = recorder.calls.at(-1);
  assert.equal(copy.program, 'pbcopy');
  assert.deepEqual(copy.args, []);
  assert.ok(copy.input.includes(JSON.stringify({ thread_id: malicious.thread_id })));
  assert.ok(copy.input.includes(malicious.task_id));
  assert.equal(copy.options.timeout, 3000);
  copier.stop();
});

test('win32 notifications pass data through env to a fixed escaped Toast script with clipboard opt-in', async () => {
  const recorder = execRecorder();
  const notifier = createTaskNotifier({ platform: 'win32', env: { SAFE: 'kept' }, execFileImpl: recorder.execFileImpl });
  await notifier.notify(malicious);
  const call = recorder.calls[0];
  assert.equal(call.program, 'powershell.exe');
  assert.deepEqual(call.args.slice(0, 3), ['-NoProfile', '-NonInteractive', '-Command']);
  for (const value of [malicious.task_id, malicious.subject, malicious.summary]) assert.equal(call.args[3].includes(value), false);
  for (const name of ['TITLE', 'SUBTITLE', 'BODY']) assert.ok(call.args[3].includes('[System.Security.SecurityElement]::Escape($env:NERA_N_' + name + ')'));
  assert.ok(call.args[3].includes('Get-StartApps'));
  assert.ok(call.args[3].includes('CreateToastNotifier($appId)'));
  assert.equal(call.options.env.NERA_N_TITLE, malicious.subject);
  assert.equal(call.options.env.NERA_N_BODY, malicious.summary + '\n' + malicious.monitor_url);
  assert.equal(call.options.env.NERA_N_SUBTITLE, 'done · ' + malicious.task_id);
  assert.equal(call.options.env.SAFE, 'kept');
  assert.equal(call.options.env.NERA_N_COPY_PROMPT, 'false');
  assert.equal(call.options.timeout, 3000);
  assert.equal(call.options.shell, undefined);
  const copier = createTaskNotifier({ platform: 'win32', env: { NERA_NOTIFY_COPY_PROMPT: 'true' }, execFileImpl: recorder.execFileImpl });
  await copier.notify(malicious);
  assert.equal(recorder.calls[1].args[3], call.args[3]);
  assert.equal(recorder.calls[1].options.env.NERA_N_COPY_PROMPT, 'true');
  assert.ok(recorder.calls[1].options.env.NERA_N_PROMPT.includes(malicious.task_id));
  notifier.stop(); copier.stop();
});

test('notification opt-out, Linux filter, concurrency cap, spawn failure and stop are bounded', async () => {
  const recorder = execRecorder({ deferred: true });
  for (const options of [{ platform: 'linux', env: {} }, { platform: 'darwin', env: { NERA_NOTIFY_ENABLED: 'false' } }]) {
    const notifier = createTaskNotifier({ ...options, execFileImpl: recorder.execFileImpl });
    assert.equal(await notifier.notify(malicious), false);
    notifier.stop();
  }
  assert.equal(recorder.calls.length, 0);
  const notifier = createTaskNotifier({ platform: 'darwin', env: {}, execFileImpl: recorder.execFileImpl });
  const promises = Array.from({ length: 5 }, () => notifier.notify(malicious));
  assert.equal(recorder.calls.length, 2);
  recorder.calls[0].finish();
  await until(() => recorder.calls.length === 3);
  assert.equal(recorder.peak(), 2);
  notifier.stop();
  await Promise.all(promises);
  assert.equal(recorder.calls.length, 3);
  assert.equal(await notifier.notify(malicious), false);
  const failed = createTaskNotifier({ platform: 'win32', env: {}, execFileImpl: () => { throw new Error('spawn failed'); } });
  assert.equal(await failed.notify(malicious), false);
  failed.stop();
});

test('local daemon handles one-way task.notify frames without blocking heartbeats or acknowledging the inbox', async t => {
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(wss, 'listening');
  const recorder = execRecorder({ deferred: true }), frames = [];
  let socket;
  wss.on('connection', ws => { socket = ws; ws.on('message', raw => frames.push(JSON.parse(raw))); });
  const daemon = createLocalDaemon({ cloudWsUrl: 'ws://127.0.0.1:' + wss.address().port + '/ws/node',
    nodeId: 'notify-daemon', runnerFactory: () => assert.fail('no task dispatch expected'),
    idleDetector: async () => 0, heartbeatIntervalMs: 20,
    notificationOptions: { platform: 'darwin', env: {}, execFileImpl: recorder.execFileImpl } });
  t.after(async () => { await daemon.stop(); for (const ws of wss.clients) ws.terminate(); await new Promise(resolve => wss.close(resolve)); });
  daemon.start();
  await until(() => frames.some(frame => frame.type === 'node.heartbeat'));
  socket.send(JSON.stringify({ type: 'task.notify', payload: malicious }));
  await until(() => recorder.calls.length === 1);
  const heartbeats = frames.filter(frame => frame.type === 'node.heartbeat').length;
  await until(() => frames.filter(frame => frame.type === 'node.heartbeat').length > heartbeats);
  assert.ok(frames.every(frame => frame.type === 'node.heartbeat'));
  assert.equal(recorder.calls[0].program, 'osascript');
  recorder.calls[0].finish();
});

test('the POSIX installer preserves saved notification settings and explicit overrides when rewriting env', t => {
  const sh = fs.readFileSync(new URL('../local/install.sh', import.meta.url), 'utf8');
  const configSection = sh.slice(sh.indexOf('_IN_WS_URL='), sh.indexOf('chmod 600 "$ENV_FILE"') + 'chmod 600 "$ENV_FILE"'.length);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nera-notify-install-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const envFile = path.join(root, 'local-daemon.env');
  const env = { ...process.env, ENV_FILE: envFile, ENV_DIR: root, NODE_DIR: root,
    BASE_URL: 'https://fixture.invalid', NERA_WORKDIR: root };
  delete env.NERA_NOTIFY_ENABLED; delete env.NERA_NOTIFY_COPY_PROMPT;
  for (const [saved, overrides, expected] of [
    ['', {}, ['true', 'false']],
    ['NERA_NOTIFY_ENABLED=false\nNERA_NOTIFY_COPY_PROMPT=true\n', {}, ['false', 'true']],
    ['NERA_NOTIFY_ENABLED=false\nNERA_NOTIFY_COPY_PROMPT=true\n', { NERA_NOTIFY_ENABLED: 'true', NERA_NOTIFY_COPY_PROMPT: 'false' }, ['true', 'false']]
  ]) {
    fs.writeFileSync(envFile, saved);
    execFileSync('bash', ['-c', configSection], { env: { ...env, ...overrides } });
    const output = fs.readFileSync(envFile, 'utf8');
    assert.match(output, new RegExp('^NERA_NOTIFY_ENABLED=' + expected[0] + '$', 'm'));
    assert.match(output, new RegExp('^NERA_NOTIFY_COPY_PROMPT=' + expected[1] + '$', 'm'));
  }
});
