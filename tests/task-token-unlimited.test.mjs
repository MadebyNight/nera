import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { setTimeout as wait } from 'node:timers/promises';
import WebSocket from 'ws';
import { NeraStore } from '../cloud/db.mjs';
import { createScheduler } from '../cloud/scheduler.mjs';
import { createCloudServer } from '../cloud/server.mjs';
import { createNeraProxy } from '../gateway/nera-proxy.mjs';
import { createNeraTelemetryMiddleware } from '../gateway/nera-telemetry.middleware.js';

const API_TOKEN = 'unlimited-fixture-token';
const NODE_TOKEN = 'unlimited-fixture-node';
const LEGACY_LIMIT = 500000;
const OVER_LIMIT = 535826;

async function until(predicate) {
  for (let attempt = 0; attempt < 300; attempt++) {
    const value = predicate();
    if (value) return value;
    await wait(5);
  }
  assert.fail('Timed out waiting for the token fixture');
}

async function fixture(t, options = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nera-token-unlimited-'));
  const cleanups = [() => fs.rmSync(root, { recursive: true, force: true })];
  t.after(async () => {
    for (const cleanup of cleanups.reverse()) await cleanup();
  });
  const store = new NeraStore(':memory:');
  const app = createCloudServer({
    store, memoryDir: path.join(root, 'memory'), apiToken: API_TOKEN, nodeSecret: NODE_TOKEN,
    schedulerIntervalMs: 60000,
    gateRunner: { processIssue: async () => ({ stage: 'passed' }), pollPending: async () => [] },
    fetchImpl: async () => assert.fail('No outbound HTTP is allowed from the cloud fixture'),
    ...options
  });
  cleanups.push(() => app.stop());
  const { port } = await app.start(0, '127.0.0.1');
  const cloudUrl = 'http://127.0.0.1:' + port;
  const call = async (route, body) => {
    const response = await fetch(cloudUrl + route, {
      method: body == null ? 'GET' : 'POST',
      headers: { Authorization: 'Bearer ' + API_TOKEN, 'Content-Type': 'application/json' },
      ...(body == null ? {} : { body: JSON.stringify(body) })
    });
    return { status: response.status, data: response.status === 204 ? null : await response.json() };
  };
  return { root, cleanups, app, store, cloudUrl, call };
}

function taskWithPassport(store, options = {}) {
  const task = store.createTask({
    source: 'mailbox', thread_id: 'thread-' + crypto.randomUUID(), title: 'Fixture read-only result',
    body: 'Summarize the provided text.', target_node: 'fixture-node', status: 'running',
    ...options.task
  });
  const passport = store.createPassport({
    task_id: task.id, node_id: 'fixture-node', engine: 'claude-p', model_group: 'group/fixture',
    max_duration_sec: 60, max_tokens: LEGACY_LIMIT, status: 'active', ...options.passport
  });
  return { task, passport };
}

function meter(passport, requestId, event, tokens) {
  return {
    task_id: passport.task_id, passport_id: passport.id, layer: 'gateway', module: 'nera-proxy',
    event, status: event === 'model_routed' ? 'running' : 'idle',
    payload: { request_id: requestId, ...(tokens == null ? {} : { total_tokens: tokens }) }
  };
}

async function nodeConnection(f) {
  const ws = new WebSocket(f.cloudUrl.replace('http:', 'ws:') + '/ws/node', {
    headers: { Authorization: 'Bearer ' + NODE_TOKEN, 'X-Node-Id': 'fixture-node' }
  });
  f.cleanups.push(() => ws.terminate());
  const messages = [];
  ws.on('message', raw => messages.push(JSON.parse(raw)));
  await once(ws, 'open');
  await until(() => f.app.getNodesSnapshot().some(node => node.node_id === 'fixture-node'));
  return { messages, send: msg => ws.send(JSON.stringify(msg)) };
}

async function proxyFixture(f) {
  const forwarded = [];
  const upstream = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    forwarded.push(JSON.parse(Buffer.concat(chunks).toString()));
    if (req.url.endsWith('/sse')) {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write('data: {"type":"message_start","message":{"model":"fixture","usage":{"input_tokens":20}}}\n\n');
      res.end('data: {"type":"message_delta","usage":{"output_tokens":10}}\n\n');
    } else {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ model: 'fixture', content: 'fixture response', usage: { input_tokens: 12, output_tokens: 8 } }));
    }
  });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  f.cleanups.push(async () => {
    upstream.closeAllConnections();
    await new Promise(resolve => upstream.close(resolve));
  });
  const proxy = createNeraProxy({
    upstreamUrl: 'http://127.0.0.1:' + upstream.address().port, cloudUrl: f.cloudUrl,
    apiToken: API_TOKEN, spoolDir: path.join(f.root, 'gateway-outbox'), retryIntervalMs: 60000
  });
  f.cleanups.push(() => proxy.stop());
  const { port } = await proxy.start(0, '127.0.0.1');
  const send = (passport, kind, requestId, taskId = passport.task_id) => fetch('http://127.0.0.1:' + port + '/fixture/' + kind, {
    method: 'POST', headers: {
      'Content-Type': 'application/json', 'X-Nera-Passport-Id': passport.id,
      'X-Nera-Task-Id': taskId, 'X-Request-Id': requestId
    },
    // This is a model response parameter, which still passes through unchanged.
    body: JSON.stringify({ model: passport.model_group, max_tokens: 16 })
  });
  return { send, forwarded };
}

test('Passport defaults are unlimited and legacy limits remain historical metadata', t => {
  const store = new NeraStore(':memory:');
  t.after(() => store.close());
  for (const source of ['mailbox', 'github_issue', 'self_iter']) {
    const { passport } = taskWithPassport(store, { task: { source }, passport: { max_tokens: undefined } });
    assert.equal(passport.max_tokens, 0);
    const metered = store.addPassportTokens(passport.id, OVER_LIMIT);
    assert.equal(metered.used_tokens, OVER_LIMIT);
    assert.equal(metered.status, 'active');
  }
  const { passport } = taskWithPassport(store);
  const metered = store.addPassportTokens(passport.id, OVER_LIMIT);
  assert.equal(metered.max_tokens, LEGACY_LIMIT);
  assert.equal(metered.used_tokens, OVER_LIMIT);
  assert.equal(metered.status, 'active');
});

test('scheduler ignores the retired token environment setting and never replays historical budget failures', async t => {
  const oldDefault = process.env.NERA_DEFAULT_MAX_TOKENS;
  process.env.NERA_DEFAULT_MAX_TOKENS = '500000';
  t.after(() => {
    if (oldDefault == null) delete process.env.NERA_DEFAULT_MAX_TOKENS;
    else process.env.NERA_DEFAULT_MAX_TOKENS = oldDefault;
  });
  const store = new NeraStore(':memory:');
  t.after(() => store.close());
  const historical = taskWithPassport(store, {
    task: { status: 'failed', result_summary: 'max_tokens_exceeded' }, passport: { status: 'revoked' }
  });
  store.addPassportTokens(historical.passport.id, OVER_LIMIT);
  store.db.prepare(`INSERT INTO task_results(passport_id,task_id,outcome,summary,created_at,delivered_at)
    VALUES(?,?,'failed','max_tokens_exceeded',?,?)`).run(historical.passport.id, historical.task.id, Date.now(), Date.now());
  const oldTask = store.getTask(historical.task.id), oldPassport = store.getPassport(historical.passport.id);
  const oldResult = { ...store.db.prepare('SELECT * FROM task_results WHERE passport_id=?').get(oldPassport.id) };
  const tasks = ['mailbox', 'github_issue', 'self_iter'].map(source => store.createTask({
    source, title: 'Implement fixture ' + source, body: 'Perform the requested fixture check.',
    target_node: 'cloud-worker', status: 'queued', is_long_running: source === 'self_iter',
    workspace_mode: source === 'mailbox' ? 'host' : 'repository',
    ...(source === 'mailbox' ? {} : { target_repo: 'Fixture/repo', base_branch: 'main', base_commit: 'ab'.repeat(20) })
  }));
  const dispatches = [];
  const scheduler = createScheduler({
    store, lightWorker: { runTask: () => assert.fail('Unexpected light dispatch') },
    getNodes: () => [{ node_id: 'fixture-node', node_type: 'cloud-worker', online: true, execution_ready: true,
      last_seen: Date.now(), max_workers: 10, active_workers: 0, workspace_modes: ['host', 'repository'] }],
    getGithubToken: async () => 'fixture-credential',
    sendToNode: (_node, message) => { dispatches.push(message); return true; }
  });
  await scheduler.tick();
  await scheduler.tick();
  assert.equal(dispatches.length, tasks.length);
  for (const { passport } of dispatches) {
    assert.equal(passport.max_tokens, 0);
    assert.equal(store.getPassport(passport.id).max_tokens, 0);
    assert.equal(store.getPassport(passport.id).used_tokens, 0);
    assert.equal(store.getTask(passport.task_id).status, 'dispatched');
    assert.equal(passport.max_duration_sec, store.getTask(passport.task_id).is_long_running ? 7200 : 1800);
  }
  assert.deepEqual(store.getTask(historical.task.id), oldTask);
  assert.deepEqual(store.getPassport(oldPassport.id), oldPassport);
  assert.deepEqual({ ...store.db.prepare('SELECT * FROM task_results WHERE passport_id=?').get(oldPassport.id) }, oldResult);
});

test('real telemetry crossing a legacy limit only meters usage and deduplicates final request receipts', async t => {
  const f = await fixture(t);
  const { task, passport } = taskWithPassport(f.store);
  const node = await nodeConnection(f);
  for (const [requestId, tokens] of [['first', 300000], ['second', 235826]]) {
    assert.equal((await f.call('/api/telemetry/ingest', meter(passport, requestId, 'model_routed'))).status, 204);
    await f.call('/api/telemetry/ingest', meter(passport, requestId, 'model_routed'));
    await f.call('/api/telemetry/ingest', meter(passport, requestId, 'completed', tokens));
    await f.call('/api/telemetry/ingest', meter(passport, requestId, 'completed', tokens + 100000));
    await f.call('/api/telemetry/ingest', meter(passport, requestId, 'model_routed'));
  }
  const current = f.store.getPassport(passport.id);
  assert.equal(current.used_tokens, OVER_LIMIT);
  assert.equal(current.max_tokens, LEGACY_LIMIT);
  assert.equal(current.status, 'active');
  assert.equal(f.store.getTask(task.id).status, 'running');
  const requests = f.store.db.prepare('SELECT * FROM gateway_requests WHERE passport_id=?').all(passport.id);
  assert.equal(requests.length, 2);
  assert.ok(requests.every(request => request.metered_at != null));
  const events = f.store.getTaskTrace(task.id).events;
  assert.equal(events.filter(event => event.event === 'completed').length, 2);
  assert.equal(events.filter(event => event.module === 'circuit-breaker').length, 0);
  assert.equal(f.store.db.prepare('SELECT COUNT(*) AS n FROM task_results').get().n, 0);
  assert.equal(f.store.listInboxMessages().length, 0);
  assert.equal(node.messages.filter(message => message.type === 'task.abort').length, 0);
});

test('real JSON and SSE proxy requests continue on an already over-limit legacy Passport', async t => {
  const f = await fixture(t);
  const { task, passport } = taskWithPassport(f.store);
  f.store.addPassportTokens(passport.id, OVER_LIMIT);
  const proxy = await proxyFixture(f);
  let response = await proxy.send(passport, 'json', 'json-request');
  assert.equal(response.status, 200);
  assert.equal((await response.json()).content, 'fixture response');
  response = await proxy.send(passport, 'sse', 'sse-request');
  assert.equal(response.status, 200);
  assert.match(await response.text(), /message_delta/);
  assert.equal(f.store.getPassport(passport.id).used_tokens, OVER_LIMIT + 50);
  assert.equal(f.store.getPassport(passport.id).status, 'active');
  assert.equal(f.store.getTask(task.id).status, 'running');
  assert.deepEqual(proxy.forwarded.map(body => body.max_tokens), [16, 16]);
  assert.deepEqual(fs.readdirSync(path.join(f.root, 'gateway-outbox')), []);
  await f.call('/api/telemetry/ingest', meter(passport, 'sse-request', 'completed', 30));
  assert.equal(f.store.getPassport(passport.id).used_tokens, OVER_LIMIT + 50);
  response = await proxy.send(passport, 'json', 'wrong-task', 'other-task');
  assert.equal(response.status, 429);
  assert.equal(proxy.forwarded.length, 2);
});

test('real middleware accepts unlimited and over-limit issued/active Passports while keeping metering idempotent', async t => {
  const f = await fixture(t);
  const pending = [];
  const middleware = createNeraTelemetryMiddleware({
    cloudUrl: f.cloudUrl, apiToken: API_TOKEN, cacheTtlMs: 0,
    fetchImpl: (url, init) => {
      assert.equal(new URL(url).origin, f.cloudUrl);
      const response = fetch(url, init);
      if (init.method === 'POST') pending.push(response);
      return response;
    }
  });
  for (const [status, max_tokens] of [['issued', 0], ['active', LEGACY_LIMIT]]) {
    const { task, passport } = taskWithPassport(f.store, { passport: { status, max_tokens } });
    f.store.addPassportTokens(passport.id, OVER_LIMIT);
    const headers = { 'x-nera-task-id': task.id, 'x-nera-passport-id': passport.id, 'x-request-id': 'middleware-request' };
    const context = { headers, model: passport.model_group };
    assert.deepEqual(await middleware.onRequest(context), { blocked: false });
    const completed = { ...context, usage: { input_tokens: 30, output_tokens: 12 } };
    await middleware.onResponse(completed);
    await middleware.onResponse(completed);
    assert.ok((await Promise.all(pending.splice(0))).every(response => response.status === 204));
    assert.equal(f.store.getPassport(passport.id).used_tokens, OVER_LIMIT + 42);
    assert.deepEqual(await middleware.onRequest(context), { blocked: false });
    await Promise.all(pending.splice(0));
    assert.equal(f.store.getTask(task.id).status, 'running');
    assert.equal(f.store.getPassport(passport.id).status, status);
    assert.equal(f.store.getTaskTrace(task.id).events.filter(event => event.event === 'completed').length, 1);
    assert.equal((await middleware.onRequest({ ...context, model: 'other-model' })).status, 429);
    assert.equal((await middleware.onRequest({ ...context, headers: { ...headers, 'x-nera-task-id': 'other-task' } })).status, 429);
    f.store.updatePassportStatus(passport.id, 'revoked');
    assert.equal((await middleware.onRequest(context)).status, 429);
    // The existing permanent revocation cache remains monotonic.
    f.store.updatePassportStatus(passport.id, status);
    assert.equal((await middleware.onRequest(context)).status, 429);
  }
});

test('a delayed light result and its final usage receipt settle successfully once after passing every former token limit', async t => {
  let resolveHandler;
  const f = await fixture(t, { lightWorkerHandler: () => new Promise(resolve => { resolveHandler = resolve; }) });
  const sent = await f.call('/api/mailbox/send', { target_node: 'cloud', content: '根据提供的文本摘要：今天完成三项工作。' });
  assert.equal(sent.status, 200);
  await until(() => resolveHandler);
  const passport = f.store.getPassport(sent.data.passport_id);
  assert.equal(passport.max_tokens, 0);
  f.store.db.prepare('UPDATE passports SET max_tokens=? WHERE id=?').run(LEGACY_LIMIT, passport.id);
  await f.call('/api/telemetry/ingest', meter(passport, 'before-result', 'completed', OVER_LIMIT));
  await f.call('/api/telemetry/ingest', meter(passport, 'before-result', 'completed', OVER_LIMIT));
  assert.equal(f.store.getPassport(passport.id).status, 'active');
  assert.equal(f.store.getTask(passport.task_id).status, 'running');
  assert.equal(f.store.listInboxMessages().length, 0);
  await f.call('/api/telemetry/ingest', meter(passport, 'after-result', 'model_routed'));
  resolveHandler({ content: '摘要：今天完成三项工作。', tokens: 700000 });
  await until(() => f.store.getTask(passport.task_id).status === 'accepting');
  assert.equal(f.store.getPassport(passport.id).used_tokens, OVER_LIMIT + 700000);
  assert.equal(f.store.listInboxMessages().length, 0);
  await f.call('/api/telemetry/ingest', meter(passport, 'after-result', 'completed', 20));
  await f.call('/api/telemetry/ingest', meter(passport, 'after-result', 'completed', 20));
  assert.equal(f.store.getTask(passport.task_id).status, 'done');
  assert.equal(f.store.getPassport(passport.id).status, 'completed');
  assert.equal(f.store.getPassport(passport.id).used_tokens, OVER_LIMIT + 700020);
  const inbox = '/api/mailbox/inbox?unread_only=true&thread_id=' + sent.data.thread_id;
  const first = (await f.call(inbox)).data.messages;
  assert.equal(first.length, 1);
  assert.equal(first[0].content, '摘要：今天完成三项工作。');
  assert.deepEqual((await f.call(inbox)).data.messages, first);
  await f.call('/api/telemetry/ingest', meter(passport, 'late-accounting', 'completed', 50));
  await f.call('/api/telemetry/ingest', meter(passport, 'late-accounting', 'completed', 50));
  assert.equal(f.store.getPassport(passport.id).used_tokens, OVER_LIMIT + 700070);
  assert.equal(f.store.getTask(passport.task_id).status, 'done');
  assert.deepEqual((await f.call(inbox)).data.messages, first);
  assert.equal(f.store.db.prepare('SELECT COUNT(*) AS n FROM task_results WHERE passport_id=?').get(passport.id).n, 1);
});

test('normal worker results arriving after over-limit usage retain the telemetry fence and one final delivery', async t => {
  const f = await fixture(t);
  const node = await nodeConnection(f);
  const { task, passport } = taskWithPassport(f.store);
  await f.call('/api/telemetry/ingest', meter(passport, 'first-response', 'completed', OVER_LIMIT));
  await f.call('/api/telemetry/ingest', meter(passport, 'last-response', 'model_routed'));
  const completion = { type: 'task.result', task_id: task.id, passport_id: passport.id, status: 'completed',
    exit_code: 0, accept_report: 'npm test: 42 passed, 0 failed', completed_at: Date.now() };
  node.send(completion);
  await until(() => f.store.getTask(task.id).status === 'accepting');
  assert.equal(f.store.getPassport(passport.id).status, 'active');
  assert.equal(f.store.listInboxMessages().length, 0);
  await f.call('/api/telemetry/ingest', meter(passport, 'last-response', 'completed', 100));
  await until(() => node.messages.some(message => message.type === 'task.result.ack'));
  node.send(completion);
  await until(() => node.messages.filter(message => message.type === 'task.result.ack').length === 2);
  await f.call('/api/telemetry/ingest', meter(passport, 'last-response', 'completed', 100));
  assert.equal(f.store.getPassport(passport.id).used_tokens, OVER_LIMIT + 100);
  assert.equal(f.store.getPassport(passport.id).status, 'completed');
  assert.equal(f.store.getTask(task.id).status, 'done');
  const replies = f.store.listInboxMessages({ threadId: task.thread_id });
  assert.equal(replies.length, 1);
  assert.equal(replies[0].content, completion.accept_report);
  assert.equal(node.messages.filter(message => message.type === 'task.abort').length, 0);
  assert.ok(node.messages.filter(message => message.type === 'task.result.ack').every(message => message.cleanup));
  assert.equal(fs.existsSync(path.join(f.root, 'memory', '.nera-cloud-accept.log')), false);
  const accEv = f.store.db.prepare("SELECT event, status FROM telemetry_events WHERE task_id=? AND module='acceptance' ORDER BY id DESC LIMIT 1").get(task.id);
  assert.equal(accEv?.event, 'skipped');
});

test('overdue active Passports still reach the proxy and middleware after the supervision checkpoint', async t => {
  const f = await fixture(t);
  const proxy = await proxyFixture(f);
  const { passport } = taskWithPassport(f.store);
  f.store.db.prepare('UPDATE passports SET expires_at=? WHERE id=?').run(Date.now() - 1000, passport.id);
  f.store.addPassportTokens(passport.id, OVER_LIMIT);
  assert.equal((await proxy.send(passport, 'json', 'past-review-checkpoint')).status, 200);
  const middleware = createNeraTelemetryMiddleware({ cloudUrl: f.cloudUrl, apiToken: API_TOKEN, cacheTtlMs: 0 });
  assert.equal((await middleware.onRequest({ headers: { 'x-nera-task-id': passport.task_id, 'x-nera-passport-id': passport.id },
    model: passport.model_group })).blocked, false);
  assert.equal((await middleware.onRequest({ headers: { 'x-nera-task-id': passport.task_id,
    'x-nera-passport-id': passport.id, 'x-nera-request-purpose': 'supervision' }, model: 'group/nera-brain' })).blocked, false);
  assert.equal(f.store.getPassport(passport.id).status, 'active');
});

test('explicit revoke, cancellation and terminal expiry still deny over-limit requests and fence late results', async t => {
  const f = await fixture(t);
  const node = await nodeConnection(f);
  const proxy = await proxyFixture(f);
  const middleware = createNeraTelemetryMiddleware({ cloudUrl: f.cloudUrl, apiToken: API_TOKEN, cacheTtlMs: 0 });
  for (const control of ['revoke', 'cancel', 'expire']) {
    const { task, passport } = taskWithPassport(f.store);
    f.store.addPassportTokens(passport.id, OVER_LIMIT);
    if (control === 'expire') f.store.updatePassportStatus(passport.id, 'expired');
    else {
      f.store.updatePassportStatus(passport.id, 'revoked');
      if (control === 'cancel') f.store.updateTaskStatus(task.id, 'cancelled');
    }
    assert.equal((await proxy.send(passport, 'json', 'denied-' + control)).status, 429);
    assert.equal((await middleware.onRequest({
      headers: { 'x-nera-task-id': task.id, 'x-nera-passport-id': passport.id }, model: passport.model_group
    })).status, 429);
    node.send({ type: 'task.result', task_id: task.id, passport_id: passport.id, status: 'completed', exit_code: 0,
      completed_at: Date.now(), accept_report: 'Late success cannot undo ' + control });
    await until(() => node.messages.some(message => message.type === 'task.result.ack' && message.passport_id === passport.id));
    const replies = f.store.listInboxMessages({ threadId: task.thread_id });
    assert.equal(f.store.getTask(task.id).status, control === 'cancel' ? 'cancelled' : 'failed');
    if (control === 'cancel') assert.equal(replies.length, 0);
    else {
      assert.equal(replies.length, 1);
      assert.match(replies[0].content, control === 'revoke' ? /passport_revoked/ : /passport_expired/);
    }
    assert.equal(f.store.getPassport(passport.id).used_tokens, OVER_LIMIT);
  }
  assert.equal(proxy.forwarded.length, 0);
});
