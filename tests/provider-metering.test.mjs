import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import crypto from 'node:crypto';
import { once } from 'node:events';
import { setTimeout as wait } from 'node:timers/promises';
import WebSocket from 'ws';
import { createNeraProxy } from '../gateway/nera-proxy.mjs';
import { DEFAULT_PROVIDER_METERING_DIR, PROVIDER_METERING_SOURCE, providerMeteringReceiptPath,
  validateProviderMeteringReceipt, writeAtomicJson } from '../gateway/provider-metering.mjs';
import { createCloudServer } from '../cloud/server.mjs';
import { NeraStore } from '../cloud/db.mjs';

const TOKEN = 'provider-fixture-token';
const SESSION_A = '965c1bc6-6705-de6b-922e-1b0552cca245';
const SESSION_B = 'ab699b4f-6b3d-09f5-b77f-411c16eff6d4';
const SESSION_C = '7f199900-5ff8-11e5-71de-ef14ba89968f';
const rawUsage = { input_tokens: 46198, output_tokens: 1135, cache_read_input_tokens: 93440 };

async function until(predicate, description = 'fixture state') {
  for (let i = 0; i < 400; i++) {
    const value = await predicate();
    if (value) return value;
    await wait(5);
  }
  assert.fail('Timed out waiting for ' + description);
}

function finalReceipt(meteringId, extra = {}) {
  return { version: 1, metering_id: meteringId, source: PROVIDER_METERING_SOURCE,
    acp_session_id: SESSION_A, available: true, status: 'completed',
    prompt_tokens: 47378, input_tokens: 786, output_tokens: 507,
    cache_read_input_tokens: 46592, total_tokens: 1293, context_tokens: 47885, ...extra };
}

function runningReceipt(meteringId, sessionId = SESSION_A) {
  return { version: 1, metering_id: meteringId, source: PROVIDER_METERING_SOURCE,
    acp_session_id: sessionId, status: 'running', available: false, reason: 'request_inflight' };
}

function requestAttempt(f, requestId, extra = {}) {
  const id = crypto.randomUUID();
  const receipt = finalReceipt(id, extra);
  const folder = path.join(f.providerDir, 'requests', requestId);
  fs.mkdirSync(folder, { recursive: true });
  f.writeReceipt(id, receipt);
  writeAtomicJson(path.join(folder, id + '.json'), receipt);
  return id;
}

function rootFixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nera-provider-metering-'));
  const providerDir = path.join(root, 'provider');
  const spoolDir = path.join(root, 'spool');
  fs.mkdirSync(providerDir);
  const cleanups = [() => fs.rmSync(root, { recursive: true, force: true })];
  t.after(async () => { for (const cleanup of cleanups.reverse()) await cleanup(); });
  const writeReceipt = (id, value) => writeAtomicJson(providerMeteringReceiptPath(providerDir, id), value);
  const spoolFiles = () => fs.existsSync(spoolDir) ? fs.readdirSync(spoolDir).filter(file => file.endsWith('.json')) : [];
  const readSpool = () => spoolFiles().map(file => ({ file: path.join(spoolDir, file),
    data: JSON.parse(fs.readFileSync(path.join(spoolDir, file), 'utf8')) }));
  const sessionRecords = () => fs.existsSync(path.join(spoolDir, 'sessions'))
    ? fs.readdirSync(path.join(spoolDir, 'sessions')).filter(file => file.endsWith('.json'))
      .map(file => JSON.parse(fs.readFileSync(path.join(spoolDir, 'sessions', file), 'utf8'))) : [];
  return { root, providerDir, spoolDir, cleanups, writeReceipt, spoolFiles, readSpool, sessionRecords };
}

async function listenServer(f, handler) {
  const server = http.createServer((req, res) => {
    Promise.resolve(handler(req, res)).catch(error => {
      if (!res.headersSent) res.writeHead(500);
      res.end(JSON.stringify({ error: error.message }));
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  f.cleanups.push(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });
  return 'http://127.0.0.1:' + server.address().port;
}

async function cloudFixture(f) {
  const store = new NeraStore(':memory:');
  const app = createCloudServer({ store, apiToken: TOKEN, nodeSecret: TOKEN,
    memoryDir: path.join(f.root, 'memory'), schedulerIntervalMs: 60000,
    gateRunner: { processIssue: async () => ({ stage: 'passed' }), pollPending: async () => [] },
    fetchImpl: async () => assert.fail('Unexpected outbound cloud HTTP') });
  f.cleanups.push(() => app.stop());
  const { port } = await app.start(0, '127.0.0.1');
  return { app, store, cloudUrl: 'http://127.0.0.1:' + port };
}

function activePassport(store, extra = {}) {
  const task = store.createTask({ source: 'mailbox', title: 'Summarize provided text', body: 'Fixture text only.',
    target_node: 'fixture-node', status: 'running', thread_id: 'thread-' + crypto.randomUUID(), ...extra.task });
  const passport = store.createPassport({ task_id: task.id, node_id: 'fixture-node', engine: 'claude-p',
    model_group: 'group/fixture', max_tokens: 500000, status: 'active', max_duration_sec: 60, ...extra.passport });
  store.addPassportTokens(passport.id, 535826);
  return { task, passport };
}

async function startProxy(f, options = {}) {
  const proxy = createNeraProxy({ spoolDir: f.spoolDir, providerMeteringDir: f.providerDir,
    retryIntervalMs: 60000, lifecyclePollIntervalMs: 60000, ...options });
  const { port } = await proxy.start(0, '127.0.0.1');
  f.cleanups.push(() => proxy.stop());
  return { proxy, url: 'http://127.0.0.1:' + port };
}

function send(url, passport, requestId, route = '/json', options = {}) {
  return fetch(url + route, { method: 'POST', headers: {
    'Content-Type': 'application/json', 'X-Nera-Task-Id': passport.task_id,
    'X-Nera-Passport-Id': passport.id, 'X-Request-Id': requestId
  }, body: JSON.stringify({ model: passport.model_group }), ...options });
}

test('receipt contract validates version, exact UUIDv4, source and every delta counter without inferring resets', () => {
  assert.equal(DEFAULT_PROVIDER_METERING_DIR, '/run/nera-magpie/config/magpie/nera-metering');
  const id = crypto.randomUUID(), good = finalReceipt(id);
  assert.deepEqual(validateProviderMeteringReceipt(good, id), good);
  const invalid = [
    { version: 2 }, { metering_id: crypto.randomUUID() }, { source: 'guessed-provider' },
    { acp_session_id: 'native-client-session' }, { available: undefined }, { available: false, reason: 'missing_stats' },
    { status: 'running' }, { input_tokens: -1 }, { input_tokens: '786' }, { output_tokens: 0.1 },
    { cache_read_input_tokens: Number.MAX_SAFE_INTEGER + 1 }, { total_tokens: NaN },
    { prompt_tokens: 1 }, { total_tokens: 1 }, { context_tokens: -1 }
  ];
  for (const extra of invalid) assert.throws(() => validateProviderMeteringReceipt({ ...good, ...extra }, id));
  for (const badId of ['../other', '', '965c1bc6-6705-de6b-922e-1b0552cca245']) {
    assert.throws(() => providerMeteringReceiptPath('/tmp/fixture', badId));
  }
});

test('Mistral direct/API fallback without any ACP receipt preserves generic usage and settles', async t => {
  const f = rootFixture(t), c = await cloudFixture(f);
  const { passport } = activePassport(c.store);
  const upstreamUrl = await listenServer(f, (req, res) => {
    req.resume();
    res.writeHead(200, { 'Content-Type': 'application/json', 'X-Magpie-Provider': 'mistral-vibe' });
    res.end(JSON.stringify({ model: 'direct-fixture', usage: { prompt_tokens: 40, completion_tokens: 7 }, content: 'direct answer' }));
  });
  const p = await startProxy(f, { cloudUrl: c.cloudUrl, apiToken: TOKEN, upstreamUrl });
  await (await send(p.url, passport, 'direct-no-sidecar')).text();
  await until(() => f.spoolFiles().length === 0);
  assert.equal(c.store.getPassport(passport.id).used_tokens, 535826 + 47);
  assert.equal(f.sessionRecords().length, 0);
});

test('a successful non-ACP fallback adds its own usage to the failed ACP attempt instead of replacing either', async t => {
  const f = rootFixture(t), c = await cloudFixture(f);
  const { passport } = activePassport(c.store);
  const upstreamUrl = await listenServer(f, (req, res) => {
    req.resume();
    requestAttempt(f, req.headers['x-nera-metering-id'], { status: 'error' });
    res.writeHead(200, { 'Content-Type': 'application/json', 'X-Magpie-Provider': 'generic-fixture', 'X-Magpie-Fallback': 'true' });
    res.end(JSON.stringify({ usage: { prompt_tokens: 40, completion_tokens: 7 }, content: 'fallback answer' }));
  });
  const p = await startProxy(f, { cloudUrl: c.cloudUrl, apiToken: TOKEN, upstreamUrl });
  await (await send(p.url, passport, 'mixed-provider-fallback')).text();
  await until(() => f.spoolFiles().length === 0);
  assert.equal(c.store.getPassport(passport.id).used_tokens, 535826 + 1293 + 47);
  const event = c.store.getTaskTrace(passport.task_id).events.find(event => event.event === 'completed');
  const payload = JSON.parse(event.payload_json);
  assert.deepEqual(payload.metering_sources, ['mistral-vibe-acp', 'generic-fixture']);
  assert.equal(payload.total_tokens, 1340);
  assert.equal(f.sessionRecords().length, 1);
});

for (const actualAcp of [false, true]) test(`body response identity resolves a frozen Provider header when final ACP=${actualAcp}`, async t => {
  const f = rootFixture(t), c = await cloudFixture(f);
  const { passport } = activePassport(c.store);
  const upstreamUrl = await listenServer(f, (req, res) => {
    req.resume();
    res.writeHead(200, { 'Content-Type': 'application/json', 'X-Magpie-Provider': actualAcp ? 'stale-generic-provider' : 'mistral-vibe' });
    res.flushHeaders();
    const attemptId = requestAttempt(f, req.headers['x-nera-metering-id'], actualAcp ? {} : { status: 'error' });
    res.end(JSON.stringify({ id: actualAcp ? 'msg_nera-' + attemptId : 'chatcmpl-generic-fixture',
      usage: actualAcp ? rawUsage : { prompt_tokens: 40, completion_tokens: 7 }, content: 'final answer after a frozen header' }));
  });
  const p = await startProxy(f, { cloudUrl: c.cloudUrl, apiToken: TOKEN, upstreamUrl });
  await (await send(p.url, passport, 'frozen-provider-' + actualAcp)).text();
  await until(() => f.spoolFiles().length === 0);
  assert.equal(c.store.getPassport(passport.id).used_tokens, 535826 + 1293 + (actualAcp ? 0 : 47));
  const event = c.store.getTaskTrace(passport.task_id).events.find(event => event.event === 'completed');
  const payload = JSON.parse(event.payload_json);
  assert.equal(payload.metering_response_source, actualAcp ? 'mistral-vibe-acp' : 'generic');
  assert.equal(payload.provider, actualAcp ? 'mistral-vibe' : null);
  if (!actualAcp) assert.deepEqual(payload.metering_sources, ['mistral-vibe-acp', 'generic-final-response']);
});

for (const streaming of [false, true]) for (const actualAcp of [false, true]) {
  test(`Responses final identity and usage survive frozen headers: streaming=${streaming}, ACP=${actualAcp}`, async t => {
    const f = rootFixture(t), c = await cloudFixture(f);
    const { passport } = activePassport(c.store);
    const upstreamUrl = await listenServer(f, (req, res) => {
      req.resume();
      res.writeHead(200, { 'Content-Type': streaming ? 'text/event-stream' : 'application/json',
        'X-Magpie-Provider': actualAcp ? 'stale-generic-provider' : 'mistral-vibe' });
      res.flushHeaders();
      const attemptId = requestAttempt(f, req.headers['x-nera-metering-id'], actualAcp ? {} : { status: 'error' });
      const response = { id: actualAcp ? 'resp_chatcmpl-nera-' + attemptId : 'resp_generic-fixture',
        model: 'responses-fixture', status: 'completed',
        usage: actualAcp ? rawUsage : { input_tokens: 40, output_tokens: 7 }, output: [] };
      res.end(streaming ? 'data: ' + JSON.stringify({ type: 'response.completed', response }) + '\n\n' : JSON.stringify(response));
    });
    const p = await startProxy(f, { cloudUrl: c.cloudUrl, apiToken: TOKEN, upstreamUrl });
    await (await send(p.url, passport, `responses-${streaming}-${actualAcp}`, '/v1/responses')).text();
    await until(() => f.spoolFiles().length === 0);
    assert.equal(c.store.getPassport(passport.id).used_tokens, 535826 + 1293 + (actualAcp ? 0 : 47));
    const event = c.store.getTaskTrace(passport.task_id).events.find(event => event.event === 'completed');
    const payload = JSON.parse(event.payload_json);
    assert.equal(payload.metering_response_source, actualAcp ? 'mistral-vibe-acp' : 'generic');
    assert.equal(payload.model, 'responses-fixture');
    assert.equal(payload.raw_input_tokens, actualAcp ? rawUsage.input_tokens : 40);
  });
}

test('Responses failed events retain nested errors and measured partial usage after HTTP 200', async t => {
  const f = rootFixture(t), c = await cloudFixture(f);
  const { passport } = activePassport(c.store);
  const upstreamUrl = await listenServer(f, (req, res) => {
    req.resume();
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'X-Magpie-Provider': 'generic-fixture' });
    res.end('data: ' + JSON.stringify({ type: 'response.failed', response: { id: 'resp_generic-fixture',
      status: 'failed', error: { code: 'fixture_upstream_failed' }, usage: { input_tokens: 4, output_tokens: 2 } } }) + '\n\n');
  });
  const p = await startProxy(f, { cloudUrl: c.cloudUrl, apiToken: TOKEN, upstreamUrl });
  await (await send(p.url, passport, 'responses-failed', '/v1/responses')).text();
  await until(() => f.spoolFiles().length === 0);
  assert.equal(c.store.getPassport(passport.id).used_tokens, 535826 + 6);
  const event = c.store.getTaskTrace(passport.task_id).events.find(event => event.event === 'error');
  assert.equal(JSON.parse(event.payload_json).error, 'fixture_upstream_failed');
});

test('the request association is durable before forwarding and a pre-header disconnect recovers actual ACP spend', async t => {
  const f = rootFixture(t), c = await cloudFixture(f);
  const { passport } = activePassport(c.store);
  let observed = false;
  const p = await startProxy(f, { cloudUrl: c.cloudUrl, apiToken: TOKEN, upstreamUrl: 'http://fixture-upstream.invalid',
    fetchImpl: async (url, init) => {
      if (!url.startsWith('http://fixture-upstream.invalid')) return fetch(url, init);
      const requestId = init.headers['x-nera-metering-id'];
      const pending = f.readSpool().find(item => item.data._provider_metering?.metering_id === requestId);
      assert.equal(pending.data._provider_metering.state, 'discovering');
      observed = true;
      requestAttempt(f, requestId);
      throw new Error('socket closed before headers');
    }
  });
  const response = await send(p.url, passport, 'pre-header-disconnect');
  assert.equal(response.status, 502);
  await response.text();
  await until(() => f.spoolFiles().length === 0);
  assert.equal(observed, true);
  assert.equal(c.store.getPassport(passport.id).used_tokens, 535826 + 1293);
  assert.equal(f.sessionRecords().length, 1);
});

test('an error inside a successful keepalive SSE response is recorded as an error', async t => {
  const f = rootFixture(t), c = await cloudFixture(f);
  const { passport } = activePassport(c.store);
  const upstreamUrl = await listenServer(f, (req, res) => {
    req.resume();
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'X-Magpie-Provider': 'generic-fixture' });
    res.end('data: {"type":"error","error":{"type":"upstream_overloaded"}}\n\n');
  });
  const p = await startProxy(f, { cloudUrl: c.cloudUrl, apiToken: TOKEN, upstreamUrl });
  await (await send(p.url, passport, 'sse-error-after-200', '/sse')).text();
  await until(() => f.spoolFiles().length === 0);
  const event = c.store.getTaskTrace(passport.task_id).events.find(event => event.event === 'error');
  assert.equal(JSON.parse(event.payload_json).error, 'upstream_overloaded');
});

test('real JSON and SSE receipts meter HTTP deltas and retain context/cache independently across ACP sessions', async t => {
  const f = rootFixture(t), c = await cloudFixture(f);
  const { task, passport } = activePassport(c.store);
  const ids = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()];
  let count = 0;
  const upstreamUrl = await listenServer(f, async (req, res) => {
    req.resume();
    const index = count++, id = ids[index];
    f.writeReceipt(id, finalReceipt(id, index === 2 ? { acp_session_id: SESSION_B,
      input_tokens: 3, output_tokens: 2, cache_read_input_tokens: 0, prompt_tokens: 3, total_tokens: 5 } : {}));
    res.writeHead(200, { 'Content-Type': req.url === '/sse' ? 'text/event-stream' : 'application/json',
      'X-Nera-Metering-Id': id, 'X-Magpie-Provider': 'mistral-vibe', 'X-Magpie-Fallback': 'false' });
    if (req.url === '/sse') {
      res.write('data: ' + JSON.stringify({ type: 'message_start', message: { model: 'fixture', usage: rawUsage } }) + '\n\n');
      res.end('data: {"type":"message_delta","usage":{"output_tokens":1135}}\n\n');
    } else res.end(JSON.stringify({ model: 'fixture', usage: rawUsage, content: 'unchanged context' }));
  });
  const p = await startProxy(f, { cloudUrl: c.cloudUrl, apiToken: TOKEN, upstreamUrl });
  for (const [index, route] of ['/json', '/sse', '/json'].entries()) {
    const response = await send(p.url, passport, 'request-' + index, route);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('x-nera-metering-id'), ids[index]);
    const text = await response.text();
    assert.match(text, /46198/);
    if (route === '/json') assert.deepEqual(JSON.parse(text).usage, rawUsage);
    await until(() => !fs.existsSync(providerMeteringReceiptPath(f.providerDir, ids[index])));
  }
  const events = c.store.getTaskTrace(task.id).events.filter(event => event.event === 'completed');
  assert.deepEqual(events.map(event => JSON.parse(event.payload_json).total_tokens), [1293, 1293, 5]);
  const payload = JSON.parse(events[1].payload_json);
  assert.deepEqual([payload.input_tokens, payload.output_tokens, payload.cache_read_input_tokens, payload.prompt_tokens,
    payload.raw_input_tokens, payload.raw_output_tokens, payload.raw_cache_read_input_tokens, payload.context_tokens],
  [786, 507, 46592, 47378, 46198, 1135, 93440, 47885]);
  assert.equal(payload.metering_source, PROVIDER_METERING_SOURCE);
  assert.equal(payload.acp_session_id, SESSION_A);
  assert.equal(c.store.getPassport(passport.id).used_tokens, 535826 + 1293 * 2 + 5);
  assert.equal(c.store.getPassport(passport.id).status, 'active');
  assert.equal(c.store.getTask(task.id).status, 'running');
  assert.equal(c.store.db.prepare('SELECT COUNT(*) AS n FROM gateway_requests WHERE metered_at IS NOT NULL').get().n, 3);
  assert.equal(f.sessionRecords().length, 2);
  assert.deepEqual(f.spoolFiles(), []);
});

test('JSON and SSE first bytes flow before the final atomic receipt and EOF does not wait for missing receipts', async t => {
  for (const kind of ['json', 'sse']) {
    const f = rootFixture(t), c = await cloudFixture(f);
    const { passport } = activePassport(c.store), id = crypto.randomUUID();
    let release, upstreamSignal;
    const gate = new Promise(resolve => { release = resolve; });
    const first = kind === 'sse' ? 'data: {"type":"message_start"}\n\n' : '{"content":"first';
    const last = kind === 'sse' ? 'data: ' + JSON.stringify({ usage: rawUsage }) + '\n\n' : '","usage":' + JSON.stringify(rawUsage) + '}';
    const upstreamUrl = await listenServer(f, async (req, res) => {
      req.resume();
      f.writeReceipt(id, runningReceipt(id));
      res.writeHead(200, { 'Content-Type': kind === 'sse' ? 'text/event-stream' : 'application/json', 'X-Nera-Metering-Id': id });
      res.write(first);
      await gate;
      res.end(last);
    });
    const p = await startProxy(f, { cloudUrl: c.cloudUrl, apiToken: TOKEN, upstreamUrl,
      fetchImpl: (url, init) => { if (url.startsWith(upstreamUrl)) upstreamSignal = init.signal; return fetch(url, init); } });
    const response = await send(p.url, passport, 'stream-' + kind);
    const reader = response.body.getReader();
    const initial = await reader.read();
    assert.equal(new TextDecoder().decode(initial.value), first);
    assert.equal(JSON.parse(fs.readFileSync(providerMeteringReceiptPath(f.providerDir, id))).status, 'running');
    await until(() => f.sessionRecords().some(record => record.acp_session_id === SESSION_A));
    assert.equal(c.store.db.prepare('SELECT metered_at FROM gateway_requests WHERE request_id=?').get('stream-' + kind).metered_at, null);
    release();
    while (!(await reader.read()).done) {}
    await until(() => f.readSpool().some(item => item.data._provider_metering?.last_error === 'provider_metering_request_inflight'));
    assert.equal(upstreamSignal.aborted, false, 'Normal park/EOF must not abort a warm ACP session');
    assert.equal(c.store.getPassport(passport.id).used_tokens, 535826);
    f.writeReceipt(id, finalReceipt(id));
    await p.proxy.replay();
    assert.equal(c.store.getPassport(passport.id).used_tokens, 535826 + 1293);
    assert.deepEqual(f.spoolFiles(), []);
  }
});

test('missing, unavailable or invalid receipts stay pending without reporting zero or cumulative usage and do not block other requests', async t => {
  const f = rootFixture(t), c = await cloudFixture(f);
  const { passport } = activePassport(c.store);
  const cases = [
    ['missing', null], ['unavailable', id => ({ ...finalReceipt(id), available: false, reason: 'no_raw_stats' })],
    ['version', id => finalReceipt(id, { version: 2 })], ['id', id => finalReceipt(id, { metering_id: crypto.randomUUID() })],
    ['counter', id => finalReceipt(id, { input_tokens: -1 })], ['source', id => finalReceipt(id, { source: 'other' })],
    ['json', () => '{'], ['header', null]
  ];
  const ids = cases.map(([name]) => name === 'header' ? 'invalid-header-id' : crypto.randomUUID());
  let index = 0;
  const upstreamUrl = await listenServer(f, (req, res) => {
    req.resume();
    if (req.url === '/direct') {
      res.writeHead(200, { 'Content-Type': 'application/json', 'X-Magpie-Provider': PROVIDER_METERING_SOURCE });
      res.end(JSON.stringify({ usage: { input_tokens: 2, output_tokens: 3 } }));
      return;
    }
    const current = index++, id = ids[current], value = cases[current][1]?.(id);
    if (value === '{') fs.writeFileSync(providerMeteringReceiptPath(f.providerDir, id), value);
    else if (value) f.writeReceipt(id, value);
    res.writeHead(200, { 'Content-Type': 'application/json', 'X-Nera-Metering-Id': id });
    res.end(JSON.stringify({ usage: rawUsage }));
  });
  const p = await startProxy(f, { cloudUrl: c.cloudUrl, apiToken: TOKEN, upstreamUrl });
  for (const [name] of cases) assert.equal((await send(p.url, passport, name)).status, 200);
  await until(() => f.spoolFiles().length === cases.length);
  await p.proxy.replay();
  assert.equal(c.store.getPassport(passport.id).used_tokens, 535826);
  assert.equal(c.store.db.prepare('SELECT COUNT(*) AS n FROM gateway_requests WHERE metered_at IS NULL').get().n, cases.length);
  for (const { data } of f.readSpool()) {
    assert.ok(data._provider_metering.last_error.startsWith('provider_metering_'));
    assert.equal(Object.hasOwn(data.payload, 'total_tokens'), false);
    assert.equal(Object.hasOwn(data.payload, 'input_tokens'), false);
    assert.equal(data.payload.raw_input_tokens, rawUsage.input_tokens);
  }
  assert.equal((await send(p.url, passport, 'direct', '/direct')).status, 200);
  await until(() => c.store.getPassport(passport.id).used_tokens === 535831);
  assert.equal(c.store.getTaskTrace(passport.task_id).events.filter(event => event.event === 'completed').length, 1);
  assert.equal(f.spoolFiles().length, cases.length);
});

test('a late receipt survives a proxy restart and a lost cloud 204 replays the original request once before deleting only its sidecar', async t => {
  const f = rootFixture(t), c = await cloudFixture(f);
  const { passport } = activePassport(c.store), id = crypto.randomUUID();
  const unrelated = crypto.randomUUID();
  f.writeReceipt(unrelated, finalReceipt(unrelated, { acp_session_id: SESSION_B }));
  fs.mkdirSync(path.join(f.providerDir, 'keep-directory'));
  const upstreamUrl = await listenServer(f, (req, res) => {
    req.resume();
    res.writeHead(200, { 'Content-Type': 'application/json', 'X-Nera-Metering-Id': id });
    res.end(JSON.stringify({ usage: rawUsage }));
  });
  let loseAck = true, finalPosts = 0;
  const options = { cloudUrl: c.cloudUrl, apiToken: TOKEN, upstreamUrl,
    fetchImpl: async (url, init) => {
      const event = url.endsWith('/api/telemetry/ingest') && JSON.parse(init.body);
      const response = await fetch(url, init);
      if (event && event.event !== 'model_routed') {
        finalPosts++;
        if (loseAck) throw new TypeError('Fixture cloud accepted usage but ACK was lost');
      }
      return response;
    } };
  let p = await startProxy(f, options);
  const response = await send(p.url, passport, 'original-http-request');
  await response.text();
  await until(() => f.readSpool().some(item => item.data._provider_metering?.last_error === 'provider_metering_receipt_missing'));
  await p.proxy.stop();
  f.writeReceipt(id, finalReceipt(id));
  p = await startProxy(f, options);
  await until(() => finalPosts === 1);
  await p.proxy.replay();
  assert.ok(finalPosts >= 1);
  assert.equal(c.store.getPassport(passport.id).used_tokens, 535826 + 1293);
  assert.ok(fs.existsSync(providerMeteringReceiptPath(f.providerDir, id)), 'Lost 204 cannot authorize cleanup');
  const saved = f.readSpool()[0].data;
  assert.equal(saved._provider_metering.state, 'resolved');
  assert.equal(saved.payload.request_id, 'original-http-request');
  assert.equal(saved.payload.total_tokens, 1293);
  await p.proxy.stop();
  loseAck = false;
  p = await startProxy(f, options);
  await until(() => f.spoolFiles().length === 0);
  assert.equal(fs.existsSync(providerMeteringReceiptPath(f.providerDir, id)), false);
  assert.ok(fs.existsSync(providerMeteringReceiptPath(f.providerDir, unrelated)));
  assert.ok(fs.existsSync(path.join(f.providerDir, 'keep-directory')));
  assert.equal(c.store.getPassport(passport.id).used_tokens, 535826 + 1293);
  assert.equal(c.store.getTaskTrace(passport.task_id).events.filter(event => event.event === 'completed').length, 1);
});

test('provider final errors meter measured partial usage while unknown usage never becomes a final zero', async t => {
  const f = rootFixture(t), c = await cloudFixture(f);
  const { passport } = activePassport(c.store), id = crypto.randomUUID();
  const upstreamUrl = await listenServer(f, (req, res) => {
    req.resume();
    f.writeReceipt(id, finalReceipt(id, { status: 'error' }));
    res.writeHead(200, { 'Content-Type': 'application/json', 'X-Nera-Metering-Id': id });
    res.end(JSON.stringify({ content: 'provider error', usage: rawUsage }));
  });
  const p = await startProxy(f, { cloudUrl: c.cloudUrl, apiToken: TOKEN, upstreamUrl });
  await (await send(p.url, passport, 'provider-error')).text();
  await until(() => f.spoolFiles().length === 0);
  const event = c.store.getTaskTrace(passport.task_id).events.find(event => event.event === 'error');
  assert.equal(JSON.parse(event.payload_json).total_tokens, 1293);
  assert.equal(JSON.parse(event.payload_json).metering_status, 'error');
  assert.equal(c.store.getPassport(passport.id).used_tokens, 535826 + 1293);
});

test('only cloud 204 authorizes sidecar cleanup and an acknowledged spool resumes cleanup without posting usage again', async t => {
  const f = rootFixture(t), c = await cloudFixture(f);
  const { passport } = activePassport(c.store), id = crypto.randomUUID();
  const upstreamUrl = await listenServer(f, (req, res) => {
    req.resume();
    f.writeReceipt(id, finalReceipt(id));
    res.writeHead(200, { 'Content-Type': 'application/json', 'X-Nera-Metering-Id': id });
    res.end('{}');
  });
  let finalPosts = 0;
  const p = await startProxy(f, { cloudUrl: c.cloudUrl, apiToken: TOKEN, upstreamUrl,
    fetchImpl: async (url, init) => {
      const event = url.endsWith('/api/telemetry/ingest') && JSON.parse(init.body);
      const response = await fetch(url, init);
      if (event && event.event !== 'model_routed') {
        finalPosts++;
        return new Response(null, { status: 200 });
      }
      return response;
    } });
  await (await send(p.url, passport, 'only-204-cleans')).text();
  await until(() => finalPosts === 1);
  await p.proxy.stop();
  assert.ok(fs.existsSync(providerMeteringReceiptPath(f.providerDir, id)));
  const saved = f.readSpool()[0];
  assert.equal(saved.data._provider_metering.state, 'resolved');
  assert.equal(c.store.getPassport(passport.id).used_tokens, 535826 + 1293);
  // Model the persisted crash boundary after receipt of 204 and before unlink.
  saved.data._provider_metering.state = 'acknowledged';
  writeAtomicJson(saved.file, saved.data);
  fs.unlinkSync(providerMeteringReceiptPath(f.providerDir, id));
  const restored = await startProxy(f, { cloudUrl: c.cloudUrl, apiToken: TOKEN, upstreamUrl,
    fetchImpl: (url, init) => {
      if (url.endsWith('/api/telemetry/ingest')) assert.fail('Acknowledged usage must only resume cleanup');
      return fetch(url, init);
    } });
  await restored.proxy.replay();
  await until(() => f.spoolFiles().length === 0);
  assert.equal(finalPosts, 1);
  assert.equal(c.store.getPassport(passport.id).used_tokens, 535826 + 1293);
});

test('real cloud result waits for two receipt deltas then delivers once despite receipt replay', async t => {
  const f = rootFixture(t), c = await cloudFixture(f);
  const { task, passport } = activePassport(c.store);
  const ids = [crypto.randomUUID(), crypto.randomUUID()];
  let requestIndex = 0;
  const upstreamUrl = await listenServer(f, (req, res) => {
    req.resume();
    const index = requestIndex++, id = ids[index];
    if (index === 0) f.writeReceipt(id, finalReceipt(id));
    res.writeHead(200, { 'Content-Type': 'application/json', 'X-Nera-Metering-Id': id });
    res.end(JSON.stringify({ usage: rawUsage }));
  });
  const p = await startProxy(f, { cloudUrl: c.cloudUrl, apiToken: TOKEN, upstreamUrl });
  for (const index of [0, 1]) await (await send(p.url, passport, 'http-' + index)).text();
  await until(() => c.store.getPassport(passport.id).used_tokens === 535826 + 1293);
  const ws = new WebSocket(c.cloudUrl.replace('http:', 'ws:') + '/ws/node', {
    headers: { Authorization: 'Bearer ' + TOKEN, 'X-Node-Id': 'fixture-node' }
  });
  f.cleanups.push(() => ws.terminate());
  const replies = [];
  ws.on('message', raw => replies.push(JSON.parse(raw)));
  await once(ws, 'open');
  const completion = { type: 'task.result', task_id: task.id, passport_id: passport.id, status: 'completed',
    exit_code: 0, accept_report: 'All checks passed. Complete fixture answer.' };
  ws.send(JSON.stringify(completion));
  await until(() => c.store.getTask(task.id).status === 'accepting');
  assert.equal(c.store.listInboxMessages().length, 0);
  const receipt = finalReceipt(ids[1], { input_tokens: 124, output_tokens: 173, cache_read_input_tokens: 16384,
    prompt_tokens: 16508, total_tokens: 297 });
  f.writeReceipt(ids[1], receipt);
  await p.proxy.replay();
  await until(() => replies.some(message => message.type === 'task.result.ack'));
  ws.send(JSON.stringify(completion));
  await until(() => replies.filter(message => message.type === 'task.result.ack').length === 2);
  await p.proxy.replay();
  assert.equal(c.store.getTask(task.id).status, 'done');
  assert.equal(c.store.getPassport(passport.id).used_tokens, 535826 + 1293 + 297);
  assert.deepEqual(c.store.db.prepare('SELECT tokens FROM gateway_requests ORDER BY request_id').all().map(row => row.tokens), [1293, 297]);
  const inbox = c.store.listInboxMessages({ threadId: task.thread_id });
  assert.equal(inbox.length, 1);
  assert.equal(inbox[0].content, completion.accept_report);
  assert.equal(c.store.db.prepare('SELECT COUNT(*) AS n FROM task_results').get().n, 1);
});

test('terminal Passport polling cancels only mapped warm ACP sessions, batches reads and writes cross-UID-readable markers once', async t => {
  const f = rootFixture(t), c = await cloudFixture(f);
  const first = activePassport(c.store), other = activePassport(c.store);
  const entries = [[first.passport, SESSION_A], [first.passport, SESSION_B], [other.passport, SESSION_C]];
  let index = 0;
  const upstreamUrl = await listenServer(f, (req, res) => {
    req.resume();
    const id = crypto.randomUUID(), sessionId = entries[index++][1];
    f.writeReceipt(id, finalReceipt(id, { acp_session_id: sessionId }));
    res.writeHead(200, { 'Content-Type': 'application/json', 'X-Nera-Metering-Id': id });
    res.end('{"content":"tool park"}');
  });
  let lookups = 0;
  const p = await startProxy(f, { cloudUrl: c.cloudUrl, apiToken: TOKEN, upstreamUrl,
    fetchImpl: (url, init) => { if (url.includes('/api/passports/')) lookups++; return fetch(url, init); } });
  for (const [passport] of entries) await (await send(p.url, passport, 'park-' + index)).text();
  await until(() => f.sessionRecords().length === 3);
  const before = lookups;
  await p.proxy.pollLifecycle();
  assert.equal(lookups - before, 2);
  assert.equal(fs.existsSync(path.join(f.providerDir, 'cancel')), false);
  c.store.updatePassportStatus(first.passport.id, 'completed');
  await p.proxy.pollLifecycle();
  const cancelDir = path.join(f.providerDir, 'cancel');
  assert.deepEqual(fs.readdirSync(cancelDir).sort(), [SESSION_A, SESSION_B].map(id => id + '.json').sort());
  for (const sessionId of [SESSION_A, SESSION_B]) {
    const filename = path.join(cancelDir, sessionId + '.json');
    assert.equal(fs.statSync(filename).mode & 0o777, 0o644);
    assert.deepEqual(JSON.parse(fs.readFileSync(filename)), { version: 1, acp_session_id: sessionId,
      reason: 'passport_terminal', passport_id: first.passport.id, task_id: first.task.id });
  }
  assert.ok(fs.statSync(cancelDir).mode & 0o001, 'Other UID must be able to traverse the shared marker directory');
  assert.equal(fs.statSync(path.join(f.spoolDir, 'sessions', SESSION_A + '.json')).mode & 0o777, 0o600);
  fs.unlinkSync(path.join(cancelDir, SESSION_A + '.json'));
  await p.proxy.pollLifecycle();
  assert.equal(fs.existsSync(path.join(cancelDir, SESSION_A + '.json')), false, 'Acknowledged registry must not recreate consumed markers');
  c.store.updatePassportStatus(other.passport.id, 'revoked');
  await p.proxy.pollLifecycle();
  assert.equal(JSON.parse(fs.readFileSync(path.join(cancelDir, SESSION_C + '.json'))).passport_id, other.passport.id);
  assert.ok(f.sessionRecords().every(record => Number.isFinite(record.cancelled_at)));
});

test('lifecycle registry survives restart and ignores cloud outages, 404, mismatch and unknown state instead of stale TTL cancellation', async t => {
  const f = rootFixture(t), c = await cloudFixture(f);
  const { passport } = activePassport(c.store), id = crypto.randomUUID();
  const upstreamUrl = await listenServer(f, (req, res) => {
    req.resume();
    f.writeReceipt(id, finalReceipt(id));
    res.writeHead(200, { 'Content-Type': 'application/json', 'X-Nera-Metering-Id': id });
    res.end('{}');
  });
  let mode = 'normal';
  const fetchImpl = (url, init) => {
    if (url.includes('/api/passports/')) {
      if (mode === 'offline') throw new TypeError('fixture_cloud_offline');
      if (mode === '404') return Promise.resolve(new Response(null, { status: 404 }));
      if (mode === 'mismatch') return Promise.resolve(Response.json({ ...passport, id: 'other-id', status: 'revoked' }));
      if (mode === 'wrong-task') return Promise.resolve(Response.json({ ...passport, task_id: 'other-task', status: 'revoked' }));
      if (mode === 'unknown') return Promise.resolve(Response.json({ ...passport, status: 'unavailable' }));
    }
    return fetch(url, init);
  };
  const options = { cloudUrl: c.cloudUrl, apiToken: TOKEN, upstreamUrl, fetchImpl,
    lifecycleNowFn: () => Date.now() + 120000 };
  let p = await startProxy(f, options);
  await (await send(p.url, passport, 'park')).text();
  await until(() => f.sessionRecords().length === 1);
  await p.proxy.stop();
  mode = 'offline';
  p = await startProxy(f, options);
  for (const state of ['offline', '404', 'mismatch', 'wrong-task', 'unknown']) {
    mode = state;
    await p.proxy.pollLifecycle();
    assert.equal(fs.existsSync(path.join(f.providerDir, 'cancel', SESSION_A + '.json')), false);
  }
  // Crossing a supervision checkpoint must preserve the warm ACP session.
  mode = 'normal';
  await p.proxy.pollLifecycle();
  assert.equal(fs.existsSync(path.join(f.providerDir, 'cancel', SESSION_A + '.json')), false);
  // Explicit terminal state still releases a session, including old historical expiry.
  c.store.updatePassportStatus(passport.id, 'expired');
  await p.proxy.pollLifecycle();
  assert.equal(JSON.parse(fs.readFileSync(path.join(f.providerDir, 'cancel', SESSION_A + '.json'))).reason, 'passport_terminal');
  assert.equal(f.sessionRecords()[0].terminal_status, 'expired');
});

test('a running receipt binds the real ACP session before EOF and periodic terminal polling cancels it without inventing usage', async t => {
  const f = rootFixture(t), c = await cloudFixture(f);
  const { passport } = activePassport(c.store), id = crypto.randomUUID();
  let finish;
  const upstreamUrl = await listenServer(f, (req, res) => {
    req.resume();
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'X-Nera-Metering-Id': id });
    res.write('data: {"content":"waiting for tools"}\n\n');
    finish = () => res.end();
  });
  const p = await startProxy(f, { cloudUrl: c.cloudUrl, apiToken: TOKEN, upstreamUrl, lifecyclePollIntervalMs: 10 });
  const response = await send(p.url, passport, 'running-association');
  const reader = response.body.getReader();
  await reader.read();
  assert.equal(f.sessionRecords().length, 0);
  const pending = f.readSpool().find(item => item.data._provider_metering);
  assert.equal(pending.data._provider_metering.metering_id, id);
  assert.equal(pending.data.payload.request_id, 'running-association');
  assert.equal(Object.hasOwn(pending.data.payload, 'total_tokens'), false);
  // The initial identity can be published after headers/first byte as well.
  f.writeReceipt(id, runningReceipt(id));
  await until(() => f.sessionRecords().length === 1);
  assert.equal(f.sessionRecords()[0].acp_session_id, SESSION_A);
  assert.equal(fs.existsSync(path.join(f.providerDir, 'cancel')), false);
  assert.equal(c.store.getPassport(passport.id).used_tokens, 535826);
  c.store.updatePassportStatus(passport.id, 'revoked');
  await until(() => fs.existsSync(path.join(f.providerDir, 'cancel', SESSION_A + '.json')));
  assert.equal(JSON.parse(fs.readFileSync(providerMeteringReceiptPath(f.providerDir, id))).status, 'running');
  assert.equal(c.store.db.prepare('SELECT metered_at FROM gateway_requests WHERE request_id=?').get('running-association').metered_at, null);
  assert.equal(c.store.getTaskTrace(passport.task_id).events.filter(event => event.event === 'completed').length, 0);
  finish();
  while (!(await reader.read()).done) {}
});

test('a nonresponsive lifecycle status fetch has a deadline and cannot cancel from cached expiry', async t => {
  const f = rootFixture(t), c = await cloudFixture(f);
  const { passport } = activePassport(c.store);
  fs.mkdirSync(path.join(f.spoolDir, 'sessions'), { recursive: true });
  writeAtomicJson(path.join(f.spoolDir, 'sessions', SESSION_A + '.json'), {
    version: 1, passport_id: passport.id, task_id: passport.task_id, acp_session_id: SESSION_A,
    expires_at: 1, created_at: 1
  });
  let signal;
  const p = await startProxy(f, { cloudUrl: c.cloudUrl, apiToken: TOKEN, upstreamUrl: 'http://fixture.invalid',
    lifecycleRequestTimeoutMs: 15, fetchImpl: async (_url, init) => {
      signal = init.signal;
      return new Promise(() => {});
    } });
  await p.proxy.pollLifecycle();
  assert.equal(signal.aborted, true);
  assert.equal(fs.existsSync(path.join(f.providerDir, 'cancel')), false);
  assert.equal(f.sessionRecords()[0].cancelled_at, undefined);
});

test('midstream client disconnect aborts only its upstream HTTP and the proxy still serves a normal SSE park', async t => {
  const f = rootFixture(t), c = await cloudFixture(f);
  const { passport } = activePassport(c.store);
  let upstreamClosed = false, releaseNormal;
  const signals = [];
  const upstreamUrl = await listenServer(f, (req, res) => {
    req.resume();
    const id = crypto.randomUUID();
    f.writeReceipt(id, runningReceipt(id, req.url === '/disconnect' ? SESSION_A : SESSION_B));
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'X-Nera-Metering-Id': id });
    res.write('data: {"content":"first"}\n\n');
    if (req.url === '/disconnect') res.on('close', () => { upstreamClosed = true; });
    else releaseNormal = () => {
      f.writeReceipt(id, finalReceipt(id, { acp_session_id: SESSION_B }));
      res.end('data: {"content":"done"}\n\n');
    };
  });
  const p = await startProxy(f, { cloudUrl: c.cloudUrl, apiToken: TOKEN, upstreamUrl,
    fetchImpl: (url, init) => { if (url.startsWith(upstreamUrl)) signals.push(init.signal); return fetch(url, init); } });
  const controller = new AbortController();
  const disconnected = await send(p.url, passport, 'disconnect', '/disconnect', { signal: controller.signal });
  const reader = disconnected.body.getReader();
  assert.match(new TextDecoder().decode((await reader.read()).value), /first/);
  controller.abort();
  await reader.cancel().catch(() => {});
  await until(() => upstreamClosed && signals[0].aborted);
  assert.equal(signals[0].reason.message, 'proxy_client_disconnected');
  const normal = await send(p.url, passport, 'normal', '/normal');
  const normalReader = normal.body.getReader();
  assert.match(new TextDecoder().decode((await normalReader.read()).value), /first/);
  await until(() => releaseNormal);
  releaseNormal();
  while (!(await normalReader.read()).done) {}
  assert.equal(signals[1].aborted, false);
  assert.equal(c.store.getPassport(passport.id).status, 'active');
  assert.equal(fs.existsSync(path.join(f.providerDir, 'cancel')), false);
});
