import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { NeraStore } from '../cloud/db.mjs';
import { createScheduler } from '../cloud/scheduler.mjs';
import { createCloudServer } from '../cloud/server.mjs';
import { createLocalDaemon } from '../local/daemon.mjs';

async function waitFor(predicate) {
  const deadline = Date.now() + 4000;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('condition timed out');
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

test('each dispatch recalculates weight using reservations before heartbeat arrives', async () => {
  const store = new NeraStore(':memory:');
  try {
    for (const [node, weight] of [['A', 3], ['B', 2]]) {
      store.registerNodeToken({ node_id: node });
      store.setNodeWeight(node, weight);
    }
    for (let index = 0; index < 5; index++) store.createTask({ source: 'mailbox', title: 'held task', body: 'hold', target_node: 'local' });
    const dispatched = [];
    const scheduler = createScheduler({ store, lightWorker: {}, maxRepoConcurrency: 0,
      getNodes: () => ['A', 'B'].map(node_id => ({ node_id, online: true, last_seen: Date.now(), active_workers: 0, max_workers: 6 })),
      sendToNode: node => { dispatched.push(node); return true; }
    });
    await scheduler.tick();
    assert.deepEqual(dispatched, ['A', 'B', 'A', 'B', 'A']);
    assert.equal(store.countActivePassportsForNode('A'), 3);
    assert.equal(store.listRegisteredNodes().find(node => node.node_id === 'A').weight, 3);
  } finally { store.close(); }
});

test('configured capacity survives heartbeat updates and store restart', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'node-capacity-'));
  const file = path.join(directory, 'nodes.db');
  let store = new NeraStore(file);
  try {
    store.registerNodeToken({ node_id: 'saved-node' });
    store.setNodeMaxWorkers('saved-node', 2);
    store.setNodeDisplayName('saved-node', '我的设备');
    store.upsertNodeHeartbeat({ node_id: 'saved-node', max_workers: 6 });
    store.close();
    store = new NeraStore(file);
    assert.equal(store.listRegisteredNodes()[0].configured_max_workers, 2);
    assert.equal(store.listRegisteredNodes()[0].display_name, '我的设备');
    assert.throws(() => store.setNodeMaxWorkers('saved-node', 0));
  } finally { store.close(); fs.rmSync(directory, { recursive: true, force: true }); }
});

test('live settings, effective weights and SSE follow dispatch, completion and reconnection', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'live-node-load-'));
  const server = createCloudServer({ dbPath: path.join(directory, 'nodes.db'), memoryDir: directory, apiToken: 'test-token', schedulerIntervalMs: 60000 });
  const { port } = await server.start(0, '127.0.0.1');
  const base = `http://127.0.0.1:${port}`;
  const headers = { Authorization: 'Bearer test-token', 'Content-Type': 'application/json' };
  const abort = new AbortController();
  const daemons = [];
  const pending = new Map();
  t.after(async () => { abort.abort(); daemons.forEach(daemon => daemon.stop()); await server.stop(); fs.rmSync(directory, { recursive: true, force: true }); });
  const registrations = new Map(['A', 'B'].map(node => [node, server.store.registerNodeToken({ node_id: node })]));
  function connect(node, maxWorkers) {
    const daemon = createLocalDaemon({ cloudWsUrl: `ws://127.0.0.1:${port}/ws/node`, nodeId: node, nodeSecret: registrations.get(node).token,
      maxWorkers, heartbeatIntervalMs: 60000, idleDetector: async () => 0,
      runnerFactory: passport => ({ promise: new Promise(resolve => pending.set(passport.task_id, { passport, resolve })), abort() {} })
    });
    daemons.push(daemon); daemon.start(); return daemon;
  }
  const firstA = connect('A', 1);
  connect('B', 1);
  await waitFor(() => server.getNodesSnapshot().filter(node => node.online).length === 2);
  await waitFor(() => server.store.listRegisteredNodes().every(node => node.max_workers === 1));
  const patch = (node, body) => fetch(`${base}/api/nodes/${node}`, { method: 'PATCH', headers, body: JSON.stringify(body) });
  for (const body of [{ max_workers: 0 }, { max_workers: 1.2 }, { max_workers: 65 }, { weight: 9, max_workers: 0 }]) assert.equal((await patch('A', body)).status, 400);
  assert.equal(server.store.listRegisteredNodes().find(node => node.node_id === 'A').weight, 5);
  const increase = await (await patch('A', { weight: 3, max_workers: 3 })).json();
  assert.equal(increase.max_workers, 3);
  assert.equal(increase.dispatch_max_workers, 1);
  assert.equal(increase.max_workers_pending, true);
  assert.equal((await patch('B', { weight: 2, max_workers: 2 })).status, 200);
  await waitFor(() => server.store.listRegisteredNodes().every(node => node.max_workers === (node.node_id === 'A' ? 3 : 2)));

  const response = await fetch(`${base}/api/console/stream`, { headers, signal: abort.signal });
  const reader = response.body.getReader();
  const updates = [];
  const reading = (async () => {
    let buffer = '';
    const decoder = new TextDecoder();
    try {
      while (true) {
        const chunk = await reader.read(); if (chunk.done) break;
        buffer += decoder.decode(chunk.value, { stream: true });
        let split;
        while ((split = buffer.indexOf('\n\n')) >= 0) {
          const frame = buffer.slice(0, split); buffer = buffer.slice(split + 2);
          if (frame.startsWith('event: nodes\n')) updates.push(JSON.parse(frame.split('\ndata: ')[1]));
        }
      }
    } catch (error) { if (!abort.signal.aborted) throw error; }
  })();
  const tasks = Array.from({ length: 5 }, () => server.store.createTask({ source: 'mailbox', title: 'held read-only task', body: 'hold', workspace_mode: 'host', target_node: 'local' }));
  await server.scheduler.tick();
  await waitFor(() => pending.size === 5);
  const busy = server.getNodesSnapshot().find(node => node.node_id === 'A');
  assert.equal(busy.active_workers, 3);
  assert.equal(busy.effective_weight, 0);
  await waitFor(() => updates.some(update => update.nodes.some(node => node.node_id === 'A' && node.effective_weight === 0 && node.occupied_workers === 3)));
  const negative = await (await patch('A', { weight: 0, max_workers: 1 })).json();
  assert.equal(negative.effective_weight, -3);
  assert.equal(negative.max_workers, 1);
  assert.equal(pending.size, 5);
  const blocked = server.store.createTask({ source: 'mailbox', title: 'wait for capacity', body: 'hold', target_node: 'A' });
  await server.scheduler.tick();
  assert.equal(server.store.getTask(blocked.id).status, 'queued');
  server.store.updateTaskStatus(blocked.id, 'failed', 'test canceled');

  for (const entry of pending.values()) entry.resolve({ passport_id: entry.passport.id, task_id: entry.passport.task_id, status: 'completed', exit_code: 0, accept_report: 'verified read-only task' });
  await waitFor(() => tasks.every(task => server.store.getTask(task.id).status === 'done'));
  await waitFor(() => server.getNodesSnapshot().every(node => node.occupied_workers === 0));
  assert.equal((await (await patch('A', { weight: 3 })).json()).effective_weight, 3);
  await waitFor(() => updates.some(update => update.nodes.some(node => node.node_id === 'A' && node.effective_weight === 3 && node.occupied_workers === 0)));
  firstA.stop();
  await waitFor(() => !server.getNodesSnapshot().find(node => node.node_id === 'A').online);
  const reconnectedA = connect('A', 6);
  await waitFor(() => reconnectedA.isConnected() && server.getNodesSnapshot().find(node => node.node_id === 'A').online);
  await waitFor(() => server.store.listRegisteredNodes().find(node => node.node_id === 'A').max_workers === 1);
  assert.equal((await (await fetch(`${base}/api/nodes`, { headers })).json()).nodes.find(node => node.node_id === 'A').max_workers, 1);
  abort.abort(); await reading;
});
