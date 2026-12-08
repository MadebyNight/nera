import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter, once } from 'node:events';
import { spawn, execFileSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { WebSocketServer } from 'ws';
import { startPassportRunner, reclaimWorktree } from '../local/runner.mjs';
import { createLocalDaemon } from '../local/daemon.mjs';
import { drainNodeForUpdate, superviseNode, stageNodeUpdate, NODE_MODULES } from '../local/watchdog.mjs';

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nera-responsive-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

async function waitFor(predicate, timeoutMs = 4000) {
  const end = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > end) throw new Error('fixture_wait_timeout');
    await delay(10);
  }
}

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

function fakeGit(root, phase) {
  const script = path.join(root, 'git.mjs');
  const marker = path.join(root, 'git-entered');
  fs.writeFileSync(script, `
import fs from 'node:fs';
import path from 'node:path';
const [phase, marker, ...args] = process.argv.slice(2);
if (args[0] === phase) {
  fs.writeFileSync(marker, JSON.stringify({ phase, pid: process.pid }));
  setInterval(() => {}, 1000);
} else if (args[0] === 'clone') {
  fs.mkdirSync(path.join(args.at(-1), '.git'), { recursive: true });
} else if (args[0] === 'remote') process.stdout.write('https://github.com/Fixture/board.git');
else if (args[0] === 'symbolic-ref') process.stdout.write('origin/main');
else if (args[0] === 'worktree') fs.mkdirSync(args[4], { recursive: true });
else if (args[0] === 'rev-parse' && args[1] === '--absolute-git-dir') {
  const dir = path.join(process.cwd(), '.git-fixture'); fs.mkdirSync(dir); process.stdout.write(dir);
} else if (args[0] === 'rev-parse') process.stdout.write('ab'.repeat(20));
`);
  return { marker, spawnImpl: (_command, args, options) => spawn(process.execPath, [script, phase, marker, ...args], options) };
}

for (const phase of ['clone', 'fetch', 'worktree']) {
  test(`slow ${phase} preserves daemon heartbeats and cloud abort cancels checkout before CLI`, async t => {
    const root = fixture(t);
    const git = fakeGit(root, phase);
    const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    await once(wss, 'listening');
    let socket;
    const messages = [];
    wss.on('connection', ws => {
      socket = ws;
      ws.on('message', raw => {
        const message = JSON.parse(raw);
        messages.push(message);
        if (message.type === 'task.result') ws.send(JSON.stringify({ type: 'task.result.ack', passport_id: message.passport_id, cleanup: true }));
      });
    });
    const daemon = createLocalDaemon({ cloudWsUrl: `ws://127.0.0.1:${wss.address().port}/ws/node`, nodeId: 'checkout-' + phase,
      heartbeatIntervalMs: 20, idleDetector: async () => 0, workDir: path.join(root, 'client'),
      runnerFactory: (passport, options) => startPassportRunner(passport, { ...options, gitSpawnImpl: git.spawnImpl,
        spawnImpl: () => assert.fail('CLI started during incomplete checkout')
      })
    });
    t.after(async () => { daemon.stop(); for (const ws of wss.clients) ws.terminate(); await new Promise(resolve => wss.close(resolve)); });
    daemon.start();
    await waitFor(() => messages.some(message => message.type === 'node.heartbeat'));
    socket.send(JSON.stringify({ type: 'task.dispatch', passport: { id: 'slow-' + phase, task_id: 'task-' + phase,
      repo_url: 'https://github.com/Fixture/board.git', github_token: 'fixture', max_duration_sec: 5
    } }));
    await waitFor(() => fs.existsSync(git.marker));
    const before = messages.filter(message => message.type === 'node.heartbeat').length;
    await delay(80);
    assert.ok(messages.filter(message => message.type === 'node.heartbeat').length > before);
    const requested = Date.now();
    socket.send(JSON.stringify({ type: 'task.abort', passport_id: 'slow-' + phase, reason: 'checkout-cancel' }));
    await waitFor(() => messages.some(message => message.type === 'task.result'));
    const result = messages.find(message => message.type === 'task.result');
    assert.equal(result.status, 'failed');
    assert.equal(result.exit_code, 137);
    assert.equal(result.accept_report, 'Aborted: checkout-cancel');
    assert.ok(Date.now() - requested < 1000);
    assert.equal(messages.some(message => message.type === 'task.started'), false);
    await waitFor(() => daemon.getPendingOutboxCount() === 0);
  });
}

test('a checkpoint does not kill checkout and an explicit operator cancellation still settles it', async t => {
  const root = fixture(t);
  const git = fakeGit(root, 'clone');
  const runner = startPassportRunner({ id: 'checkout-timeout', task_id: 'timeout-task', repo_url: 'https://github.com/Fixture/board.git', github_token: 'fixture', max_duration_sec: 1 }, {
    workspaceRoot: root, gitSpawnImpl: git.spawnImpl, spawnImpl: () => assert.fail('CLI started')
  });
  t.after(() => runner.abort('fixture_cleanup'));
  let settled = false;
  runner.promise.then(() => { settled = true; });
  await waitFor(() => fs.existsSync(git.marker));
  await delay(1100);
  assert.equal(settled, false);
  runner.abort('operator_cancel');
  const result = await runner.promise;
  assert.equal(result.exit_code, 137);
  assert.equal(result.accept_report, 'Aborted: operator_cancel');
});

test('asynchronous checkout serializes a shared clone and preserves separate worktree ownership', async t => {
  const root = fixture(t), repo = path.join(root, 'source');
  fs.mkdirSync(repo);
  const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  git(repo, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(repo, 'tag'), 'shared-fixture');
  git(repo, 'add', 'tag');
  git(repo, '-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'base');
  const spawnCli = (_command, _args, options) => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter(); child.stderr = new EventEmitter(); child.stdin = new EventEmitter();
    child.stdin.end = () => setImmediate(() => {
      assert.equal(fs.readFileSync(path.join(options.cwd, 'tag'), 'utf8'), 'shared-fixture');
      child.stdout.emit('data', Buffer.from(JSON.stringify({ type: 'result', result: 'checked' })));
      child.emit('close', 0);
    });
    return child;
  };
  const runners = ['one', 'two'].map(id => startPassportRunner({ id, task_id: id, repo_url: repo, github_token: 'fixture', max_duration_sec: 5 }, {
    workspaceRoot: path.join(root, 'client'), spawnImpl: spawnCli
  }));
  const results = await Promise.all(runners.map(runner => runner.promise));
  assert.ok(results.every(result => result.status === 'completed'), results.map(result => result.accept_report).join('\n'));
  assert.equal(runners[0].getCleanupRecord().repo_dir, runners[1].getCleanupRecord().repo_dir);
  assert.notEqual(runners[0].getCleanupRecord().worktree_dir, runners[1].getCleanupRecord().worktree_dir);
  assert.ok(runners.every(runner => reclaimWorktree(runner.getCleanupRecord())));
});

test('update drain refuses a task accepted at the readiness boundary and waits for result ACK before commit', async t => {
  const root = fixture(t);
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(wss, 'listening');
  const messages = [], reports = [];
  const job = deferred();
  let socket;
  const daemon = createLocalDaemon({ cloudWsUrl: `ws://127.0.0.1:${wss.address().port}/ws/node`, nodeId: 'drain', statusFile: path.join(root, 'status'),
    heartbeatIntervalMs: 20, idleDetector: async () => 0, sendToSupervisor: message => reports.push(message),
    runnerFactory: () => ({ promise: job.promise, abort: () => assert.fail('update interrupted a task') })
  });
  wss.on('connection', ws => { socket = ws; ws.on('message', raw => messages.push(JSON.parse(raw))); });
  t.after(async () => { daemon.stop(); for (const ws of wss.clients) ws.terminate(); await new Promise(resolve => wss.close(resolve)); });
  daemon.start();
  await waitFor(() => messages.some(message => message.type === 'node.heartbeat'));
  socket.send(JSON.stringify({ type: 'task.dispatch', passport: { id: 'race', task_id: 'race-task', workspace_mode: 'host' } }));
  await waitFor(() => daemon.getActiveCount() === 1);
  daemon.handleSupervisorMessage({ type: 'node.update.prepare', request_id: 'busy-task' });
  assert.equal(reports.at(-1).type, 'node.update.busy');
  job.resolve({ passport_id: 'race', task_id: 'race-task', status: 'completed', accept_report: 'fixture', exit_code: 0 });
  await waitFor(() => messages.some(message => message.type === 'task.result'));
  daemon.handleSupervisorMessage({ type: 'node.update.prepare', request_id: 'busy-outbox' });
  assert.equal(reports.at(-1).type, 'node.update.busy');
  socket.send(JSON.stringify({ type: 'task.result.ack', passport_id: 'race' }));
  await waitFor(() => daemon.getPendingOutboxCount() === 0);
  daemon.handleSupervisorMessage({ type: 'node.update.prepare', request_id: 'ready' });
  await waitFor(() => reports.some(message => message.type === 'node.update.drained'));
  assert.equal(daemon.isConnected(), false);
  daemon.handleSupervisorMessage({ type: 'node.update.commit', request_id: 'ready' });
  assert.equal(reports.at(-1).type, 'node.update.committed');
  assert.equal(daemon.isUpdateExitReady(), true);
});

test('supervisor IPC drain timeout resumes intake and cannot pretend an old daemon is drained', async () => {
  const child = new EventEmitter();
  const requests = [];
  child.send = message => requests.push(message);
  assert.equal(await drainNodeForUpdate(child, { instanceId: 'fixture', timeoutMs: 25 }), false);
  assert.deepEqual(requests.map(message => message.type), ['node.update.prepare', 'node.update.resume']);
  assert.equal(await drainNodeForUpdate(new EventEmitter(), { instanceId: 'legacy' }), false);
});

test('real child-process IPC completes the daemon intake drain handshake', async t => {
  const root = fixture(t);
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(wss, 'listening');
  let heartbeats = 0;
  wss.on('connection', socket => socket.on('message', raw => { if (JSON.parse(raw).type === 'node.heartbeat') heartbeats++; }));
  const entry = path.join(root, 'daemon-fixture.mjs'), statusFile = path.join(root, 'status.json');
  fs.writeFileSync(entry, `
import { createLocalDaemon } from ${JSON.stringify(new URL('../local/daemon.mjs', import.meta.url).href)};
const daemon = createLocalDaemon({ nodeId: 'ipc-fixture', cloudWsUrl: ${JSON.stringify(`ws://127.0.0.1:${wss.address().port}/ws/node`)},
  statusFile: ${JSON.stringify(statusFile)}, heartbeatIntervalMs: 20, idleDetector: async () => 0,
  runnerFactory: () => { throw new Error('no dispatch expected'); }
});
process.on('SIGTERM', () => { daemon.stop(); process.exit(0); });
daemon.start();
`);
  const child = spawn(process.execPath, [entry], { stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
  t.after(async () => {
    const exited = once(child, 'exit').catch(() => {}); child.kill('SIGTERM'); await exited;
    for (const ws of wss.clients) ws.terminate(); await new Promise(resolve => wss.close(resolve));
  });
  await waitFor(() => heartbeats > 0 && fs.existsSync(statusFile));
  const status = JSON.parse(fs.readFileSync(statusFile));
  assert.equal(await drainNodeForUpdate(child, { instanceId: status.instance_id, timeoutMs: 1000 }), true);
  assert.equal(wss.clients.size, 0);
  assert.equal(JSON.parse(fs.readFileSync(statusFile)).connected, false);
});

test('a dispatch frame already in flight during close is completed and acknowledged before update drain', async t => {
  const root = fixture(t);
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(wss, 'listening');
  const reports = [], job = deferred();
  let connection = 0, socket, results = 0;
  wss.on('connection', ws => {
    socket = ws;
    connection++;
    ws.on('message', raw => {
      const message = JSON.parse(raw);
      if (message.type === 'task.result') {
        results++;
        ws.send(JSON.stringify({ type: 'task.result.ack', passport_id: message.passport_id }));
      }
    });
  });
  const daemon = createLocalDaemon({ cloudWsUrl: `ws://127.0.0.1:${wss.address().port}/ws/node`, nodeId: 'frame-race',
    heartbeatIntervalMs: 25, idleDetector: async () => 0, sendToSupervisor: message => reports.push(message),
    runnerFactory: () => ({ promise: job.promise, abort: () => assert.fail('update interrupted in-flight task') })
  });
  t.after(async () => { daemon.stop(); for (const ws of wss.clients) ws.terminate(); await new Promise(resolve => wss.close(resolve)); });
  daemon.start();
  await waitFor(() => daemon.isConnected() && Boolean(socket));
  // The frame is sent before close(), but cannot be handled until this turn yields.
  socket.send(JSON.stringify({ type: 'task.dispatch', passport: { id: 'in-flight', task_id: 'in-flight-task', workspace_mode: 'host' } }));
  daemon.handleSupervisorMessage({ type: 'node.update.prepare', request_id: 'frame-drain' });
  await waitFor(() => daemon.getActiveCount() === 1);
  assert.equal(reports.some(message => message.type === 'node.update.drained'), false);
  job.resolve({ passport_id: 'in-flight', task_id: 'in-flight-task', status: 'completed', exit_code: 0, accept_report: 'actual fixture' });
  await waitFor(() => connection === 2 && results === 1, 4000);
  await waitFor(() => reports.some(message => message.type === 'node.update.drained'));
  assert.equal(daemon.getActiveCount(), 0);
  assert.equal(daemon.getPendingOutboxCount(), 0);
  daemon.handleSupervisorMessage({ type: 'node.update.commit', request_id: 'frame-drain' });
  assert.equal(daemon.isUpdateExitReady(), true);
});

test('download-window task and outbox defer update until a fresh idle state and acknowledged intake drain', { timeout: 5000 }, async t => {
  const root = fixture(t);
  let source = Object.fromEntries(NODE_MODULES.map(name => [name, '// stable ' + name]));
  const downloader = async url => url.endsWith('manifest.json')
    ? Response.json({ sha256: Object.fromEntries(Object.entries(source).map(([name, text]) => [name, crypto.createHash('sha256').update(text).digest('hex')])) })
    : new Response(source[url.split('/').at(-1)]);
  const stable = await stageNodeUpdate(root, 'http://fixture.invalid', downloader);
  fs.writeFileSync(path.join(root, 'verified.json'), JSON.stringify({ version: stable }));
  source = Object.fromEntries(NODE_MODULES.map(name => [name, '// candidate ' + name]));
  const stop = new AbortController();
  const entered = deferred(), release = deferred();
  const statusFile = path.join(root, 'node-status.json');
  const nodeId = 'update-fixture';
  const started = [], signals = [], ipc = [];
  const writeStatus = (active_workers, pending_outbox) => fs.writeFileSync(statusFile, JSON.stringify({
    node_id: nodeId, instance_id: 'update-instance', update_protocol: 1,
    connected: true, last_heartbeat_at: Date.now(), active_workers, pending_outbox
  }));
  const supervisor = superviseNode(root, { signal: stop.signal, intervalMs: 5, updateIntervalMs: 15, updateDrainTimeoutMs: 100,
    env: { ...process.env, NERA_LOCAL_STATUS_FILE: statusFile, NERA_NODE_ID: nodeId, NERA_BASE_URL: 'http://fixture.invalid' },
    fetchImpl: async (url, options) => {
      if (url.endsWith('daemon.mjs')) { entered.resolve(); await release.promise; }
      return downloader(url, options);
    },
    spawnImpl: (_command, args) => {
      const child = new EventEmitter();
      started.push(path.basename(path.dirname(args[0])));
      writeStatus(0, 0);
      child.kill = signal => { signals.push({ signal, workers: JSON.parse(fs.readFileSync(statusFile)).active_workers }); child.emit('exit', 0); };
      child.send = message => {
        ipc.push(message.type);
        const current = JSON.parse(fs.readFileSync(statusFile));
        assert.equal(current.active_workers, 0);
        assert.equal(current.pending_outbox, 0);
        setImmediate(() => child.emit('message', { type: message.type === 'node.update.prepare' ? 'node.update.drained' : 'node.update.committed',
          request_id: message.request_id, instance_id: 'update-instance' }));
      };
      if (started.length === 2) setImmediate(() => stop.abort());
      return child;
    }
  });
  t.after(async () => { release.resolve(); stop.abort(); await supervisor; });
  await Promise.race([entered.promise, delay(2500).then(() => { throw new Error('fixture_download_not_started'); })]);
  writeStatus(1, 0);
  release.resolve();
  await delay(80);
  assert.equal(started.length, 1);
  assert.equal(signals.length, 0);
  assert.deepEqual(ipc, []);
  writeStatus(0, 1);
  await delay(40);
  assert.equal(signals.length, 0);
  writeStatus(0, 0);
  await supervisor;
  assert.equal(started.length, 2);
  assert.notEqual(started[1], stable);
  assert.deepEqual(ipc, ['node.update.prepare', 'node.update.commit']);
  assert.ok(signals.every(signal => signal.workers === 0));
});
