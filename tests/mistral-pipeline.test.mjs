import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { setTimeout as wait } from 'node:timers/promises';
import { NeraStore } from '../cloud/db.mjs';
import { createCloudServer } from '../cloud/server.mjs';
import { createNeraProxy } from '../gateway/nera-proxy.mjs';
import { AcpBridge } from '../gateway/providers/mistral-vibe/src/acp/runtime.mjs';

const fixtures = fileURLToPath(new URL('./fixtures/mistral-provider/', import.meta.url));

async function until(predicate) {
  for (let attempt = 0; attempt < 150; attempt++) {
    if (predicate()) return;
    await wait(20);
  }
  assert.fail('native Provider/proxy/control fixture did not settle');
}

for (const [terminal, earlyKeepalive] of [['completed', false], ['revoked', false], ['completed', true], ['revoked', true]]) {
  test(`native ACP receipts reach control once and ${terminal} releases the actual parked child${earlyKeepalive ? ' after early keepalive freezes response headers' : ''}`, async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nera-native-pipeline-'));
    const meteringDir = path.join(root, 'receipts');
    const home = path.join(root, 'home');
    fs.mkdirSync(home);
    const previousDirectory = process.env.NERA_METERING_DIR;
    process.env.NERA_METERING_DIR = meteringDir;
    const cleanups = [];
    t.after(async () => {
      for (const cleanup of cleanups.reverse()) await cleanup();
      if (previousDirectory === undefined) delete process.env.NERA_METERING_DIR;
      else process.env.NERA_METERING_DIR = previousDirectory;
      fs.rmSync(root, { recursive: true, force: true });
    });
    const bridge = new AcpBridge({ apiKey: 'fixture-only', options: {
      vibeAcpPath: process.execPath,
      vibeAcpArgs: [path.join(fixtures, 'fake-vibe-acp.mjs'), path.join(fixtures, 'session-usage.json'), path.join(root, 'methods.jsonl')],
      sourceVibeHome: home, sessionsDir: path.join(root, 'sessions'),
      firstOutputMs: 5000, idleMs: 5000, relayAfterMs: 5000
    } });
    cleanups.push(() => bridge.dispose());
    const requestMeteringIds = [];
    const upstream = http.createServer(async (req, res) => {
      try {
        const requestedId = req.headers['x-nera-metering-id'];
        requestMeteringIds.push(requestedId);
        assert.match(requestedId, /^[0-9a-f]{8}-[0-9a-f]{4}-4/);
        assert.notEqual(requestedId, 'client-supplied-id-must-be-overwritten');
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        if (earlyKeepalive) {
          // Magpie's core can commit these headers before ACP initialization.
          // Later Provider response headers cannot be added to the wire.
          res.writeHead(200, { 'Content-Type': 'application/json', 'X-Magpie-Provider': 'mistral-vibe' });
          res.flushHeaders();
          await wait(40);
        }
        const response = await bridge.fetch('http://fixture/v1/chat/completions', {
          method: 'POST', headers: req.headers, body: Buffer.concat(chunks).toString('utf8')
        });
        assert.equal(response.headers.get('x-nera-metering-id'), requestedId);
        if (!res.headersSent) res.writeHead(response.status, Object.fromEntries(response.headers));
        for await (const chunk of response.body) res.write(chunk);
        res.end();
      } catch (error) {
        if (!res.headersSent) res.writeHead(500);
        res.end(JSON.stringify({ error: error.message }));
      }
    });
    await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
    cleanups.push(async () => { upstream.closeAllConnections(); await new Promise(resolve => upstream.close(resolve)); });
    const store = new NeraStore(':memory:');
    const cloud = createCloudServer({ store, apiToken: 'fixture-token', nodeSecret: 'fixture-node',
      memoryDir: path.join(root, 'memory'), schedulerIntervalMs: 60000,
      gateRunner: { processIssue: async () => ({ stage: 'passed' }), pollPending: async () => [] },
      fetchImpl: async () => assert.fail('production network is forbidden in this fixture') });
    const { port: cloudPort } = await cloud.start(0, '127.0.0.1');
    cleanups.push(() => cloud.stop());
    const task = store.createTask({ source: 'mailbox', title: 'Synthetic native Provider fixture', body: 'Synthetic read.',
      thread_id: 'fixture-thread', target_node: 'fixture-node', status: 'running' });
    const passport = store.createPassport({ task_id: task.id, node_id: 'fixture-node', model_group: 'group/fixture',
      engine: 'claude-p', status: 'active', max_tokens: 1, max_duration_sec: 60 });
    const spoolDir = path.join(root, 'spool');
    const proxy = createNeraProxy({ upstreamUrl: 'http://127.0.0.1:' + upstream.address().port,
      cloudUrl: 'http://127.0.0.1:' + cloudPort, apiToken: 'fixture-token', spoolDir,
      providerMeteringDir: meteringDir, retryIntervalMs: 60000, lifecyclePollIntervalMs: 25 });
    const { port: proxyPort } = await proxy.start(0, '127.0.0.1');
    cleanups.push(() => proxy.stop());
    const messages = [{ role: 'user', content: 'Synthetic tool request' }];
    const tools = [{ type: 'function', function: { name: 'read', parameters: { type: 'object', properties: { path: { type: 'string' } } } } }];
    const totals = [], ids = [];
    for (let index = 0; index < (terminal === 'completed' ? 4 : 1); index++) {
      const response = await fetch('http://127.0.0.1:' + proxyPort + '/v1/chat/completions', {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Session-Id': 'fixture-native-' + terminal,
          'X-Nera-Metering-Id': 'client-supplied-id-must-be-overwritten',
          'X-Nera-Task-Id': task.id, 'X-Nera-Passport-Id': passport.id },
        body: JSON.stringify({ model: 'deepseek-v4-1-flash-1017', stream: false, messages, tools })
      });
      assert.equal(response.status, 200);
      const wireId = response.headers.get('x-nera-metering-id');
      if (earlyKeepalive) assert.equal(wireId, null, 'fixture should actually freeze away the late header');
      ids.push(wireId || requestMeteringIds[index]);
      const body = await response.json();
      // The response can finish before the persisted sidecar reaches cloud.
      // Settlement waits for gateway_requests; the client stream must stay unblocked.
      await until(() => store.db.prepare('SELECT count(*) AS n FROM gateway_requests WHERE passport_id=? AND metered_at IS NOT NULL').get(passport.id).n === index + 1);
      totals.push(store.getPassport(passport.id).used_tokens);
      if (index < 3) {
        const message = body.choices[0].message;
        messages.push({ role: 'assistant', content: message.content || null, tool_calls: message.tool_calls });
        messages.push({ role: 'tool', tool_call_id: message.tool_calls[0].id, content: 'Synthetic result' });
      }
    }
    assert.deepEqual(totals, terminal === 'completed' ? [16131, 16428, 17268, 17268] : [16131]);
    assert.equal(store.getPassport(passport.id).status, 'active');
    assert.equal(bridge.stats.live, 1);
    const events = store.getTaskTrace(task.id).events.filter(event => event.layer === 'gateway' && event.event === 'completed');
    assert.equal(events.length, totals.length);
    assert.deepEqual(events.map(event => JSON.parse(event.payload_json).total_tokens), terminal === 'completed' ? [16131, 297, 840, 0] : [16131]);
    assert.ok(ids.every(id => !fs.existsSync(path.join(meteringDir, id + '.json'))));
    assert.ok(ids.every(id => !fs.existsSync(path.join(meteringDir, 'requests', id))));
    const sessions = fs.readdirSync(path.join(spoolDir, 'sessions')).filter(name => name.endsWith('.json'));
    assert.equal(sessions.length, 1);
    store.updatePassportStatus(passport.id, terminal);
    store.updateTaskStatus(task.id, terminal === 'completed' ? 'done' : 'cancelled');
    await proxy.pollLifecycle();
    await until(() => bridge.stats.live === 0 && bridge.stats.cancellationWatchers === 0);
    const sessionId = sessions[0].slice(0, -5);
    const marker = JSON.parse(fs.readFileSync(path.join(meteringDir, 'cancel', sessionId + '.json'), 'utf8'));
    assert.equal(marker.acp_session_id, sessionId);
    assert.equal(marker.passport_id, passport.id);
    assert.equal(marker.reason, 'passport_terminal');
    await proxy.replay();
    assert.equal(store.getPassport(passport.id).used_tokens, totals.at(-1));
  });
}
