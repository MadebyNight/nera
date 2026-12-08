import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { createDeviceControl, readNodeSettings } from '../local/device-control.mjs';
import { createCloudServer } from '../cloud/server.mjs';
import { createLocalDaemon } from '../local/daemon.mjs';

async function waitFor(predicate) {
  const deadline = Date.now() + 4000;
  while (!predicate()) { if (Date.now() > deadline) throw new Error('condition timed out'); await new Promise(resolve => setTimeout(resolve, 10)); }
}

test('workspace control requires the trusted origin and local nonce, validates directories, and persists Unicode paths', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'device-control-'));
  const destination = path.join(directory, '工作区 with spaces'); fs.mkdirSync(destination);
  const original = path.join(directory, 'original'); fs.mkdirSync(original);
  fs.writeFileSync(path.join(original, 'keep.txt'), 'do not move');
  const settingsFile = path.join(directory, 'settings', 'node-settings.json');
  let workDir = original;
  let busy = false;
  const server = createDeviceControl({ nodeId: 'DEVICE', allowedOrigin: 'https://nera.example', settingsFile, getWorkDir: () => workDir, isBusy: () => busy, onWorkDirChange: value => { workDir = value; } });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); fs.rmSync(directory, { recursive: true, force: true }); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const foreign = await fetch(`${base}/identity`, { headers: { Origin: 'https://untrusted.example' } });
  assert.equal(foreign.status, 403);
  assert.equal(foreign.headers.get('access-control-allow-origin'), null);
  const preflight = await fetch(`${base}/workspace`, { method: 'OPTIONS', headers: { Origin: 'https://nera.example' } });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get('access-control-allow-private-network'), 'true');
  const rebound = await new Promise((resolve, reject) => {
    const request = http.request(`${base}/identity`, { headers: { Origin: 'https://nera.example', Host: 'untrusted.example' } }, response => {
      response.resume(); response.on('end', () => resolve(response.statusCode));
    });
    request.on('error', reject); request.end();
  });
  assert.equal(rebound, 403);
  const identity = await (await fetch(`${base}/identity`, { headers: { Origin: 'https://nera.example' } })).json();
  assert.equal(identity.node_id, 'DEVICE');
  const headers = { Origin: 'https://nera.example', 'Content-Type': 'application/json', 'X-Nera-Local-Token': identity.control_token };
  const post = (work_dir, override = {}) => fetch(`${base}/workspace`, { method: 'POST', headers: { ...headers, ...override }, body: JSON.stringify({ work_dir }) });
  assert.equal((await post(destination, { 'X-Nera-Local-Token': 'wrong' })).status, 403);
  assert.equal((await post('relative-folder')).status, 400);
  assert.equal((await post(path.join(directory, 'missing'))).status, 400);
  assert.equal((await post(path.join(original, 'keep.txt'))).status, 400);
  busy = true;
  assert.equal((await post(destination)).status, 409);
  assert.equal(fs.existsSync(settingsFile), false);
  busy = false;
  const result = await (await post(destination)).json();
  assert.equal(result.work_dir, fs.realpathSync(destination));
  assert.equal(workDir, fs.realpathSync(destination));
  assert.equal(readNodeSettings(settingsFile).work_dir, workDir);
  assert.equal(fs.readFileSync(path.join(original, 'keep.txt'), 'utf8'), 'do not move');
  assert.equal(fs.existsSync(path.join(destination, 'keep.txt')), false);
});

test('display names preserve node identity; local workspace changes reach heartbeats, new tasks and daemon restart', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'node-settings-'));
  const original = path.join(directory, 'old'); const destination = path.join(directory, '新工作区');
  fs.mkdirSync(original); fs.mkdirSync(destination);
  const settingsFile = path.join(directory, 'node-settings.json'); fs.writeFileSync(settingsFile, JSON.stringify({ work_dir: original }));
  const server = createCloudServer({ dbPath: path.join(directory, 'cloud.db'), memoryDir: directory, apiToken: 'test-token', schedulerIntervalMs: 60000 });
  const { port } = await server.start(0, '127.0.0.1');
  const base = `http://127.0.0.1:${port}`;
  const registration = server.store.registerNodeToken({ node_id: 'NODE-DIR' });
  const daemons = [];
  t.after(async () => { daemons.forEach(daemon => daemon.stop()); await server.stop(); fs.rmSync(directory, { recursive: true, force: true }); });
  let complete;
  let runnerDirectory;
  function connect() {
    const daemon = createLocalDaemon({ nodeId: 'NODE-DIR', nodeSecret: registration.token, cloudWsUrl: `ws://127.0.0.1:${port}/ws/node`, settingsFile, localControl: true, localControlPort: 0, heartbeatIntervalMs: 60000, idleDetector: async () => 0,
      runnerFactory: (passport, options) => {
        runnerDirectory = options.workBaseDir;
        return { promise: new Promise(resolve => { complete = () => resolve({ passport_id: passport.id, task_id: passport.task_id, status: 'completed', exit_code: 0, accept_report: 'verified settings test' }); }), abort() {} };
      }
    });
    daemons.push(daemon); daemon.start(); return daemon;
  }
  const daemon = connect();
  await waitFor(() => daemon.isConnected() && daemon.getLocalControlPort());
  const headers = { Authorization: 'Bearer test-token', 'Content-Type': 'application/json' };
  const patch = body => fetch(`${base}/api/nodes/NODE-DIR`, { method: 'PATCH', headers, body: JSON.stringify(body) });
  assert.equal((await patch({ display_name: '我的开发机' })).status, 200);
  assert.equal((await patch({ display_name: 'bad\nname' })).status, 400);
  assert.equal((await patch({ display_name: 'do not save', max_workers: 0 })).status, 400);
  assert.equal((await patch({ work_dir: destination })).status, 403);
  await daemon.sendHeartbeat();
  assert.equal(server.getNodesSnapshot()[0].display_name, '我的开发机');
  assert.equal(server.getNodesSnapshot()[0].node_id, 'NODE-DIR');
  const local = `http://127.0.0.1:${daemon.getLocalControlPort()}`;
  const identity = await (await fetch(`${local}/identity`, { headers: { Origin: base } })).json();
  const localHeaders = { Origin: base, 'Content-Type': 'application/json', 'X-Nera-Local-Token': identity.control_token };
  const change = work_dir => fetch(`${local}/workspace`, { method: 'POST', headers: localHeaders, body: JSON.stringify({ work_dir }) });
  assert.equal((await change(destination)).status, 200);
  await waitFor(() => server.getNodesSnapshot()[0].work_dir === fs.realpathSync(destination));
  const task = server.store.createTask({ source: 'mailbox', title: 'directory check', body: 'hold', target_node: 'NODE-DIR' });
  await server.scheduler.tick();
  await waitFor(() => typeof complete === 'function');
  assert.equal(runnerDirectory, fs.realpathSync(destination));
  assert.equal((await change(original)).status, 409);
  complete(); await waitFor(() => server.store.getTask(task.id).status === 'done');
  daemon.stop(); await waitFor(() => !server.getNodesSnapshot()[0].online);
  const reconnected = connect(); await waitFor(() => reconnected.isConnected() && server.getNodesSnapshot()[0].online);
  assert.equal(server.getNodesSnapshot()[0].display_name, '我的开发机');
  assert.equal(readNodeSettings(settingsFile).work_dir, fs.realpathSync(destination));
  assert.equal(server.store.verifyNodeToken('NODE-DIR', registration.token).ok, true);
});
