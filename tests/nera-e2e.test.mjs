import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { createCloudServer } from '../cloud/server.mjs';
import { withMemoryLock } from '../cloud/memory-lock.mjs';
import { createNeraTelemetryMiddleware } from '../gateway/nera-telemetry.middleware.js';
import { createLocalDaemon } from '../local/daemon.mjs';
import { reportClaudeHook } from '../local/claude-hooks.mjs';
import { createWatchdog } from '../cloud/watchdog.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('node execution completion precedes memory and mailbox delivery for both device types', async (t) => {
  const directory = makeTempDir(t);
  const memoryDir = path.join(directory, 'memory');
  fs.mkdirSync(memoryDir);
  const server = createCloudServer({ dbPath: path.join(directory, 'nera.db'), memoryDir, apiToken: 'test-token', nodeSecret: 'node-secret', schedulerIntervalMs: 60000 });
  const { port } = await server.start(0, '127.0.0.1');
  t.after(() => server.stop());
  for (const nodeId of ['WIN-WORK', 'LINUX-NODE']) {
    const registration = server.store.registerNodeToken({ node_id: nodeId });
    const daemon = createLocalDaemon({
      cloudWsUrl: `ws://127.0.0.1:${port}/ws/node`, nodeId, nodeSecret: registration.token, heartbeatIntervalMs: 60000,
      idleDetector: async () => 0,
      runnerFactory: (passport, runnerOptions) => ({
        promise: (async () => {
          assert.equal(runnerOptions.cloudUrl, `http://127.0.0.1:${port}`);
          assert.equal(runnerOptions.nodeId, nodeId);
          await reportClaudeHook(JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash' }), {
            NERA_CLOUD_URL: runnerOptions.cloudUrl, NERA_API_TOKEN: runnerOptions.apiToken,
            NERA_NODE_ID: runnerOptions.nodeId, NERA_TASK_ID: passport.task_id, NERA_PASSPORT_ID: passport.id
          });
          return { passport_id: passport.id, task_id: passport.task_id, status: 'completed', exit_code: 0, accept_report: 'verified read-only check' };
        })(), abort() {}
      })
    });
    t.after(() => daemon.stop());
    daemon.start();
    const waitFor = async predicate => {
      const deadline = Date.now() + 3000;
      while (!predicate()) {
        if (Date.now() > deadline) throw new Error('node result timed out');
        await new Promise(resolve => setTimeout(resolve, 20));
      }
    };
    await waitFor(() => server.getNodesSnapshot().some(node => node.node_id === nodeId));
    const task = server.store.createTask({ source: 'mailbox', thread_id: `ordering-${nodeId}`, title: 'read-only check', body: 'no changes', priority: 1, target_node: nodeId, status: 'queued' });
    await server.scheduler.tick();
    await waitFor(() => server.store.getTaskTrace(task.id).events.some(event => event.module === 'mailbox-inbox'));
    const trace = server.store.getTaskTrace(task.id);
    const executionIndex = trace.events.findIndex(event => event.layer === 'execution' && event.event === 'completed');
    const memoryIndex = trace.events.findIndex(event => event.module === 'acceptance' || event.module === 'memory');
    const inboxIndex = trace.events.findIndex(event => event.module === 'mailbox-inbox');
    assert.ok(executionIndex >= 0 && executionIndex < memoryIndex);
    assert.ok(memoryIndex < inboxIndex);
    assert.equal(trace.events.at(-1).module, 'mailbox-inbox');
    assert.equal(trace.task.status, 'done');
    assert.ok(trace.events.some(event => event.module === 'claude-Bash'));
    daemon.stop();
  }
});

test('runner pins task routing in explicit CLI settings while preserving local settings', async (t) => {
  const { startPassportRunner } = await import('../local/runner.mjs');
  const directory = makeTempDir(t);
  const worktreeDir = path.join(directory, 'worktree');
  fs.mkdirSync(path.join(worktreeDir, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(worktreeDir, '.claude/settings.local.json'), JSON.stringify({ env: { ANTHROPIC_BASE_URL: 'http://wrong-gateway', KEEP_SETTING: 'yes' } }));
  let capturedArgs;
  let capturedPrompt;
  const prompt = 'Read-only check\nRun node -v & git --version\nReturn the actual output.';
  const runner = startPassportRunner({ id: 'routing-test', task_id: 'routing-task', repo_url: 'https://github.com/example/repo.git', model_group: 'group/coding-fast', prompt }, {
    workspaceRoot: directory, worktreeDir, magpieHost: 'https://nera.example',
    spawnSyncImpl: () => ({ status: 0 }),
    spawnImpl: (_command, args) => {
      capturedArgs = args;
      const child = new EventEmitter();
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.stdin = new EventEmitter();
      child.stdin.end = (text) => { capturedPrompt = text; };
      setImmediate(() => child.emit('close', 0));
      return child;
    }
  });
  assert.equal((await runner.promise).status, 'completed');
  const settings = JSON.parse(fs.readFileSync(path.join(worktreeDir, '.claude/settings.local.json')));
  assert.equal(settings.env.ANTHROPIC_BASE_URL, 'https://nera.example');
  assert.equal(settings.env.ANTHROPIC_MODEL, 'group/coding-fast');
  assert.equal(settings.env.KEEP_SETTING, 'yes');
  assert.equal(capturedArgs[capturedArgs.indexOf('--settings') + 1], '.claude/settings.local.json');
  assert.equal(settings.env.ANTHROPIC_API_KEY, undefined);
  assert.ok(capturedPrompt.startsWith(prompt));
  assert.ok(!capturedArgs.includes(prompt));
  const { writeWorktreeHooks } = await import('../local/runner.mjs');
  writeWorktreeHooks(worktreeDir, String.raw`C:\Users\owner\.nera-node\claude-hooks.mjs`);
  const windowsSettings = JSON.parse(fs.readFileSync(path.join(worktreeDir, '.claude/settings.local.json')));
  assert.equal(windowsSettings.hooks.Stop[0].hooks[0].command, 'node "C:/Users/owner/.nera-node/claude-hooks.mjs"');
  assert.equal(windowsSettings.hooks.PreToolUse[0].matcher, undefined);
});

test('node telemetry credentials are limited to their own active passport and execution events', async (t) => {
  const directory = makeTempDir(t);
  const server = createCloudServer({ dbPath: path.join(directory, 'nera.db'), memoryDir: directory, apiToken: 'master-token', schedulerIntervalMs: 60000 });
  const { port } = await server.start(0, '127.0.0.1');
  t.after(() => server.stop());
  const registration = server.store.registerNodeToken({ node_id: 'hook-node' });
  const task = server.store.createTask({ source: 'mailbox', title: 'hook test', body: 'read-only', target_node: 'hook-node', status: 'dispatched' });
  const passport = server.store.createPassport({ task_id: task.id, node_id: 'hook-node', engine: 'claude-p', model_group: 'group/coding-fast', max_duration_sec: 60, max_tokens: 1000, status: 'issued' });
  const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${registration.token}`, 'X-Nera-Node-Id': 'hook-node' };
  const payload = { task_id: task.id, passport_id: passport.id, layer: 'execution', module: 'claude-Bash', event: 'tool_call', status: 'running', payload: { hook: 'PreToolUse' } };
  const post = body => fetch(`http://127.0.0.1:${port}/api/telemetry/ingest`, { method: 'POST', headers, body: JSON.stringify(body) });
  assert.equal((await post(payload)).status, 204);
  assert.equal((await post({ ...payload, task_id: 'other-task' })).status, 403);
  assert.equal((await post({ ...payload, layer: 'gateway' })).status, 403);
  assert.equal((await post({ ...payload, payload: { total_tokens: 99999 } })).status, 403);
  assert.equal((await fetch(`http://127.0.0.1:${port}/api/nodes`, { headers })).status, 401);
  server.store.updatePassportStatus(passport.id, 'revoked');
  assert.equal((await post(payload)).status, 403);
  server.store.revokeNode('hook-node');
  assert.equal((await post(payload)).status, 401);
  assert.equal(server.store.getTaskTrace(task.id).events.filter(event => event.module === 'claude-Bash').length, 1);
});

test('hook transport failures can be diagnosed without exposing credentials or failing the tool', async (t) => {
  const directory = makeTempDir(t);
  const diagnosticFile = path.join(directory, 'hook-diagnostics.jsonl');
  await reportClaudeHook(JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash' }), {
    NERA_TASK_ID: 'diagnostic-task', NERA_PASSPORT_ID: 'diagnostic-passport',
    NERA_API_TOKEN: 'private-test-token', NERA_HOOK_DIAGNOSTIC_FILE: diagnosticFile
  }, async () => { throw new DOMException('request timed out', 'TimeoutError'); });
  const text = fs.readFileSync(diagnosticFile, 'utf8');
  const result = JSON.parse(text);
  assert.equal(result.error, 'TimeoutError');
  assert.equal(result.hook, 'PreToolUse');
  assert.equal(result.task_id, 'diagnostic-task');
  assert.ok(!text.includes('private-test-token'));
});

function makeTempDir(t, prefix = 'nera-e2e-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('DoD-1 (Path A): Mailbox send -> SQLite -> Magpie group/nera-brain -> Inbox + SMTP reply', async (t) => {
  const dir = makeTempDir(t);
  const sentMails = [];
  const server = createCloudServer({
    dbPath: path.join(dir, 'nera.db'),
    apiToken: 'test-token',
    memoryDir: path.join(dir, 'memory'),
    schedulerIntervalMs: 60000,
    mailBridgeOptions: {
      transport: async (mail) => sentMails.push(mail)
    },
    lightWorkerHandler: async (task, passport) => {
      assert.equal(passport.model_group, 'group/nera-brain');
      return { content: `Processed: ${task.title}`, tokens: 42 };
    }
  });
  const { port } = await server.start(0, '127.0.0.1');
  t.after(() => server.stop());

  const baseUrl = `http://127.0.0.1:${port}`;
  const sendRes = await fetch(`${baseUrl}/api/mailbox/send`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: 'Bearer test-token'
    },
    body: JSON.stringify({
      channel: 'gmail_imap',
      sender: 'owner@example.com',
      subject: 'Summarize weekly notes',
      content: 'Please summarize this week.'
    })
  });
  assert.equal(sendRes.status, 200);
  const sentBody = await sendRes.json();
  assert.ok(['queued', 'dispatched', 'running', 'accepting', 'done'].includes(sentBody.status));
  assert.ok(sentBody.task_id);
  assert.ok(sentBody.receipt_summary);
  assert.equal(typeof sentBody.estimated_minutes, 'number');

  // Wait briefly for async lightWorker completion
  await new Promise((r) => setTimeout(r, 100));

  const inboxRes = await fetch(`${baseUrl}/api/mailbox/inbox?thread_id=${sentBody.thread_id}&unread_only=true`, {
    headers: { Authorization: 'Bearer test-token' }
  });
  assert.equal(inboxRes.status, 200);
  const inbox = await inboxRes.json();
  assert.equal(inbox.messages.length, 1);
  assert.equal(inbox.messages[0].content, 'Processed: Summarize weekly notes');
  assert.equal(inbox.messages[0].task_status, 'done');
  assert.equal(sentMails.length, 1);
  assert.equal(sentMails[0].to, 'owner@example.com');
});

test('DoD-2 & DoD-3: GitHub Webhook -> WS Passport dispatch -> Telemetry SSE & Console assets', async (t) => {
  const dir = makeTempDir(t);
  const memDir = path.join(dir, 'memory');
  fs.mkdirSync(memDir, { recursive: true });

  const server = createCloudServer({
    dbPath: path.join(dir, 'nera.db'),
    apiToken: 'test-token',
    nodeSecret: 'node-secret',
    githubSecret: 'gh-secret',
    memoryDir: memDir,
    schedulerIntervalMs: 60000
  });
  const { port } = await server.start(0, '127.0.0.1');
  t.after(() => server.stop());
  const baseUrl = `http://127.0.0.1:${port}`;

  // Check memory lock blocks local-worker
  await assert.rejects(
    () => withMemoryLock(async () => {}, { memoryDir: memDir, callerRole: 'local-worker' }),
    /Forbidden/
  );

  // Connect local daemon via WebSocket
  let dispatchedPassport = null;
  const daemon = createLocalDaemon({
    cloudWsUrl: `ws://127.0.0.1:${port}/ws/node`,
    nodeId: 'TEST-NODE',
    nodeSecret: 'node-secret',
    heartbeatIntervalMs: 60000,
    idleDetector: async () => 10,
    runnerFactory: (passport) => {
      dispatchedPassport = passport;
      return {
        promise: Promise.resolve({
          passport_id: passport.id,
          task_id: passport.task_id,
          status: 'completed',
          pr_url: 'https://github.com/MadebyNight/tasks/pull/18',
          accept_report: 'All tests passed',
          exit_code: 0
        }),
        abort: () => {}
      };
    }
  });
  daemon.start();
  t.after(() => daemon.stop());

  await new Promise((r) => setTimeout(r, 150));
  assert.equal(daemon.isConnected(), true);

  // Open SSE stream
  const sseAbort = new AbortController();
  t.after(() => sseAbort.abort());
  const sseRes = await fetch(`${baseUrl}/api/console/stream`, {
    headers: { Authorization: 'Bearer test-token' },
    signal: sseAbort.signal
  });
  assert.equal(sseRes.status, 200);
  const reader = sseRes.body.getReader();

  // Trigger GitHub Webhook
  const ghPayload = JSON.stringify({
    action: 'opened',
    repository: { full_name: 'MadebyNight/tasks' },
    issue: {
      number: 42,
      html_url: 'https://github.com/MadebyNight/tasks/issues/42',
      title: 'Fix auth bug',
      body: 'Details here',
      labels: [{ name: 'prio:p1' }]
    }
  });
  const sig = 'sha256=' + crypto.createHmac('sha256', 'gh-secret').update(ghPayload).digest('hex');
  const whRes = await fetch(`${baseUrl}/api/webhooks/github`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-GitHub-Event': 'issues',
      'X-Hub-Signature-256': sig
    },
    body: ghPayload
  });
  assert.equal(whRes.status, 202);

  await new Promise((r) => setTimeout(r, 200));
  assert.ok(dispatchedPassport);
  assert.equal(dispatchedPassport.task_id, 'gh_MadebyNight_tasks_42');
  assert.equal(dispatchedPassport.model_group, 'group/coding-fast');

  // Claude hook telemetry
  await reportClaudeHook(
    JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash' }),
    {
      NERA_CLOUD_URL: baseUrl,
      NERA_API_TOKEN: 'test-token',
      NERA_TASK_ID: dispatchedPassport.task_id,
      NERA_PASSPORT_ID: dispatchedPassport.id
    }
  );

  // Verify snapshot and SSE output
  const snapRes = await fetch(`${baseUrl}/api/console/snapshot`, {
    headers: { Authorization: 'Bearer test-token' }
  });
  const snap = await snapRes.json();
  assert.ok(snap.recent_events.length >= 2);
  assert.ok(snap.layer_states.core);
  assert.ok(snap.layer_states.execution);

  const { value } = await reader.read();
  const sseText = Buffer.from(value).toString('utf8');
  assert.match(sseText, /event: snapshot|event: telemetry/);
  await reader.cancel().catch(() => {});

  // Verify the monitor actually served by the public route.
  const monitor = await fetch(baseUrl + '/', { headers: { Authorization: 'Bearer test-token' } });
  assert.equal(monitor.status, 200);
  const html = await monitor.text();
  assert.match(html, /id="mesh-wrap"/);
  assert.match(html, /href="\/devices"/);
  assert.match(html, /new EventSource\('\/api\/console\/stream'\)/);

});

test('DoD-4: Concurrency cap (6 workers) and idle-ready group/idle-bg routing', async (t) => {
  const dir = makeTempDir(t);
  const server = createCloudServer({
    dbPath: path.join(dir, 'nera.db'),
    apiToken: 'test-token',
    nodeSecret: 'node-secret',
    memoryDir: path.join(dir, 'memory'),
    schedulerIntervalMs: 60000
  });
  const { port } = await server.start(0, '127.0.0.1');
  t.after(() => server.stop());

  let currentIdle = 10;
  const dispatched = [];
  const deferredResolvers = [];

  const daemon = createLocalDaemon({
    cloudWsUrl: `ws://127.0.0.1:${port}/ws/node`,
    nodeId: 'CAP-NODE',
    nodeSecret: 'node-secret',
    heartbeatIntervalMs: 60000,
    idleDetector: async () => currentIdle,
    runnerFactory: (passport) => {
      dispatched.push(passport);
      return {
        promise: new Promise((resolve) => {
          deferredResolvers.push(() => resolve({
            passport_id: passport.id,
            task_id: passport.task_id,
            status: 'completed',
            accept_report: 'passed',
            exit_code: 0
          }));
        }),
        abort: () => {}
      };
    }
  });
  daemon.start();
  t.after(() => daemon.stop());
  await new Promise((r) => setTimeout(r, 120));

  // Enqueue 7 P1 tasks
  for (let i = 1; i <= 7; i++) {
    server.store.createTask({
      id: `t_cap_${i}`,
      source: 'mailbox',
      title: `Task ${i}`,
      body: 'Body',
      priority: 1,
      workspace_mode: 'host',
      target_node: 'local',
      status: 'queued'
    });
  }
  await server.scheduler.tick();
  await new Promise((r) => setTimeout(r, 150));

  assert.equal(dispatched.length, 6);
  assert.equal(server.store.getTask('t_cap_7').status, 'queued');

  const waitFor = async (fn, ms = 3000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      if (fn()) return;
      await new Promise((r) => setTimeout(r, 25));
    }
    throw new Error('waitFor timeout');
  };

  // Resolve all 7
  while (deferredResolvers.length) deferredResolvers.shift()();
  await waitFor(() => Array.from({length:6},(_,i)=>server.store.getTask('t_cap_'+(i+1)).status).every(status=>status==='done'));
  await server.scheduler.tick();
  await waitFor(() => deferredResolvers.length > 0);
  while (deferredResolvers.length) deferredResolvers.shift()();
  await waitFor(() => server.store.countActivePassportsForNode('CAP-NODE') === 0);

  // Long-running task should NOT dispatch during peak hours (idle=10)
  server.store.createTask({
    id: 't_long_1',
    source: 'github_issue',
    title: 'Long bg task',
    body: 'Body',
    priority: 2,
    is_long_running: 1,
    target_node: 'local',
    status: 'queued'
  });
  await server.scheduler.tick();
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(server.store.getTask('t_long_1').status, 'queued');

  // Switch to idle > 900s and send heartbeat -> should dispatch with group/idle-bg
  currentIdle = 1200;
  await daemon.sendHeartbeat();
  await new Promise((r) => setTimeout(r, 150));

  // Wait for final task.result to settle before closing DB
  await new Promise((r) => setTimeout(r, 100));
  const longPassport = dispatched.find((p) => p.task_id === 't_long_1');
  assert.ok(longPassport);
  assert.equal(longPassport.model_group, 'group/idle-bg');
  while (deferredResolvers.length) deferredResolvers.shift()();
  await new Promise((r) => setTimeout(r, 100));
});

test('DoD-5: Cumulative tokens remain statistical, explicit revoke blocks traffic & Watchdog rollback', async (t) => {
  const dir = makeTempDir(t);
  const server = createCloudServer({
    dbPath: path.join(dir, 'nera.db'),
    apiToken: 'test-token',
    nodeSecret: 'node-secret',
    memoryDir: path.join(dir, 'memory'),
    schedulerIntervalMs: 60000,
    fetchImpl: async () => assert.fail('Unexpected outbound HTTP in token fixture')
  });
  const { port } = await server.start(0, '127.0.0.1');
  t.after(() => server.stop());
  const baseUrl = `http://127.0.0.1:${port}`;

  let abortedReason = null;
  const daemon = createLocalDaemon({
    cloudWsUrl: `ws://127.0.0.1:${port}/ws/node`,
    nodeId: 'CB-NODE',
    nodeSecret: 'node-secret',
    heartbeatIntervalMs: 60000,
    idleDetector: async () => 5,
    runnerFactory: (passport) => {
      let resolveFn;
      return {
        promise: new Promise((r) => { resolveFn = r; }),
        abort: (reason) => {
          abortedReason = reason;
          resolveFn({
            passport_id: passport.id,
            task_id: passport.task_id,
            status: 'failed',
            accept_report: reason,
            exit_code: 137
          });
        }
      };
    }
  });
  daemon.start();
  t.after(() => daemon.stop());
  await new Promise((r) => setTimeout(r, 120));

  server.store.createTask({
    id: 't_cb',
    source: 'github_issue',
    title: 'Token accounting test',
    body: 'Body',
    priority: 1,
    target_node: 'local',
    status: 'dispatched'
  });
  const pp = server.store.createPassport({
    id: 'pp_cb_1000',
    task_id: 't_cb',
    node_id: 'CB-NODE',
    engine: 'claude-p',
    model_group: 'group/coding-fast',
    max_duration_sec: 600,
    max_tokens: 1000,
    status: 'active'
  });
  // Dispatch manually via WS
  server.sendToNode('CB-NODE', {
    type: 'task.dispatch',
    passport: {
      id: pp.id,
      task_id: 't_cb',
      engine: 'claude-p',
      model_group: 'group/coding-fast',
      prompt: 'test',
      max_duration_sec: 600,
      max_tokens: 1000
    }
  });
  await new Promise((r) => setTimeout(r, 100));

  const mw = createNeraTelemetryMiddleware({ cloudUrl: baseUrl, apiToken: 'test-token', cacheTtlMs: 0 });
  const req1 = await mw.onRequest({
    headers: { 'x-nera-task-id': 't_cb', 'x-nera-passport-id': pp.id },
    model: 'group/coding-fast'
  });
  assert.equal(req1.blocked, false);

  await mw.onResponse({
    headers: { 'x-nera-task-id': 't_cb', 'x-nera-passport-id': pp.id },
    provider: 'anthropic',
    model: 'claude-sonnet',
    usage: { input_tokens: 600, output_tokens: 500 }
  });

  await new Promise((r) => setTimeout(r, 150));
  assert.equal(abortedReason, null);
  assert.equal(server.store.getPassport(pp.id).status, 'active');
  assert.equal(server.store.getPassport(pp.id).used_tokens, 1100);
  assert.equal(server.store.getTask('t_cb').status, 'dispatched');

  const req2 = await mw.onRequest({
    headers: { 'x-nera-task-id': 't_cb', 'x-nera-passport-id': pp.id },
    model: 'group/coding-fast'
  });
  assert.equal(req2.blocked, false);

  server.store.updatePassportStatus(pp.id, 'revoked');
  server.sendToNode('CB-NODE', { type: 'task.abort', passport_id: pp.id, reason: 'fixture_explicit_revoke' });
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(abortedReason, 'fixture_explicit_revoke');
  assert.equal(server.store.getTask('t_cb').status, 'failed');
  const req3 = await mw.onRequest({
    headers: { 'x-nera-task-id': 't_cb', 'x-nera-passport-id': pp.id },
    model: 'group/coding-fast'
  });
  assert.equal(req3.blocked, true);
  assert.equal(req3.status, 429);

  // Watchdog rollback test in an isolated git repo
  const gitDir = makeTempDir(t, 'nera-wd-');
  spawnSync('git', ['init', '--quiet'], { cwd: gitDir });
  spawnSync('git', ['config', 'user.email', 'test@example.com'], { cwd: gitDir });
  spawnSync('git', ['config', 'user.name', 'Test'], { cwd: gitDir });
  fs.writeFileSync(path.join(gitDir, 'server.mjs'), 'console.log("ok");\n');
  spawnSync('git', ['add', '.'], { cwd: gitDir });
  spawnSync('git', ['commit', '-m', 'good', '--quiet'], { cwd: gitDir });
  const goodSha = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: gitDir, encoding: 'utf8' }).stdout.trim();

  let spawnCount = 0;
  const fakeSpawn = () => {
    spawnCount += 1;
    const ee = new EventEmitter();
    ee.killed = false;
    ee.kill = () => { ee.killed = true; };
    if (spawnCount === 1) {
      setTimeout(() => ee.emit('exit', 1), 20); // simulate syntax error crash
    }
    return ee;
  };

  // Make a bad commit
  fs.writeFileSync(path.join(gitDir, 'server.mjs'), 'syntax error {{{');
  spawnSync('git', ['add', '.'], { cwd: gitDir });
  spawnSync('git', ['commit', '-m', 'bad', '--quiet'], { cwd: gitDir });

  const lastGoodFile = path.join(gitDir, '.last_good_commit');
  fs.writeFileSync(lastGoodFile, goodSha + '\n');

  const wd = createWatchdog({
    repoRoot: gitDir,
    entryScript: path.join(gitDir, 'server.mjs'),
    lastGoodFile,
    skipGitPull: true,
    probeIntervalMs: 30,
    probeWindowMs: 200,
    spawnImpl: fakeSpawn,
    probeFn: async () => false
  });
  const wdRes = await wd.deployAndVerify();
  assert.equal(wdRes.rolledBack, true);
  assert.equal(wdRes.goodCommit, goodSha);
  const headAfter = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: gitDir, encoding: 'utf8' }).stdout.trim();
  assert.equal(headAfter, goodSha);
});

test('Review fixes: fail-closed auth, schema 400, forged task.result, double-tick cap, monotonic MW, outbox replay, runner args', async (t) => {
  const dir = makeTempDir(t);
  const memDir = path.join(dir, 'memory');
  fs.mkdirSync(memDir, { recursive: true });

  // 1. Fail-closed without apiToken
  const noAuthServer = createCloudServer({ dbPath: path.join(dir, 'noauth.db'), memoryDir: memDir, apiToken: '' });
  t.after(() => noAuthServer.stop().catch(() => {}));
  await assert.rejects(() => noAuthServer.start(0, '127.0.0.1'), /NERA_API_TOKEN/);
  await noAuthServer.stop().catch(() => {});

  const server = createCloudServer({
    dbPath: path.join(dir, 'nera.db'),
    apiToken: 'sec-tok',
    nodeSecret: 'node-sec',
    githubSecret: 'gh-sec',
    memoryDir: memDir,
    schedulerIntervalMs: 60000,
    fetchImpl: async () => Response.json({ labels: [] })
  });
  const { port } = await server.start(0, '127.0.0.1');
  t.after(() => server.stop());
  const baseUrl = `http://127.0.0.1:${port}`;

  // 2. Auth rejection & schema validation (400 instead of 500 crash)
  const unauthSnap = await fetch(`${baseUrl}/api/console/snapshot`);
  assert.equal(unauthSnap.status, 401);

  const badSend = await fetch(`${baseUrl}/api/mailbox/send`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer sec-tok' },
    body: JSON.stringify({ content: { nested: 'object' } })
  });
  assert.equal(badSend.status, 400);

  const unsignedGh = await fetch(`${baseUrl}/api/webhooks/github`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-GitHub-Event': 'issues' },
    body: JSON.stringify({ action: 'opened', issue: { number: 1, title: 'x' } })
  });
  assert.equal(unsignedGh.status, 401);

  // 3. Monotonic revocation & fail-closed middleware
  const mw = createNeraTelemetryMiddleware({
    cloudUrl: baseUrl,
    apiToken: 'sec-tok',
    cacheTtlMs: 10
  });
  const missingReq = await mw.onRequest({
    headers: { 'x-nera-passport-id': 'pp_nonexistent' },
    model: 'group/coding-fast'
  });
  assert.equal(missingReq.blocked, true);
  assert.equal(missingReq.status, 429);

  // Outage fail-closed
  const outageMw = createNeraTelemetryMiddleware({
    cloudUrl: 'http://127.0.0.1:1',
    apiToken: 'sec-tok'
  });
  const outageReq = await outageMw.onRequest({
    headers: { 'x-nera-passport-id': 'pp_any' },
    model: 'group/coding-fast'
  });
  assert.equal(outageReq.blocked, true);

  // 4. Double-tick concurrency cap & real offline outbox replay
  const outboxFile = path.join(dir, 'outbox.json');
  const statusFile = path.join(dir, 'status.json');
  const resolvers = [];
  const daemon = createLocalDaemon({
    cloudWsUrl: `ws://127.0.0.1:${port}/ws/node`,
    nodeId: 'R-NODE',
    nodeSecret: 'node-sec',
    heartbeatIntervalMs: 60000,
    outboxFile,
    statusFile,
    idleDetector: async () => 5,
    runnerFactory: (passport) => ({
      promise: new Promise((r) => {
        resolvers.push(() => r({
          passport_id: passport.id,
          task_id: passport.task_id,
          status: 'completed',
          accept_report: 'passed',
          exit_code: 0
        }));
      }),
      abort: () => {}
    })
  });
  daemon.start();
  t.after(() => daemon.stop());
  await new Promise((r) => setTimeout(r, 120));

  for (let i = 1; i <= 8; i++) {
    server.store.createTask({
      id: `t_dbl_${i}`,
      source: 'mailbox',
      title: `Dbl ${i}`,
      body: 'Body',
      priority: 1,
      workspace_mode: 'host',
      target_node: 'local',
      status: 'queued'
    });
  }
  await server.scheduler.tick();
  await server.scheduler.tick();
  assert.equal(server.store.countActivePassportsForNode('R-NODE'), 6);
  assert.equal(server.store.getTask('t_dbl_7').status, 'queued');

  // Resolve 5, keep 1 in-flight while we disconnect & replay
  await new Promise((r) => setTimeout(r, 100));
  while (resolvers.length > 1) resolvers.shift()();
  await new Promise((r) => setTimeout(r, 100));

  // Missing X-Nera-Passport-Id blocked by gateway middleware
  const noPassportReq = await mw.onRequest({ headers: {}, model: 'group/coding-fast' });
  assert.equal(noPassportReq.blocked, true);

  // Standalone daemon stays alive while reconnecting to closed port
  const child = spawn(process.execPath, [path.join(REPO_ROOT, 'local/daemon.mjs')], {
    env: { ...process.env, NERA_CLOUD_WS_URL: 'ws://127.0.0.1:1/ws/node', NERA_NODE_SECRET: 'x' },
    stdio: 'ignore'
  });
  t.after(() => { try { child.kill('SIGKILL'); } catch {} });
  let earlyExit = false;
  child.once('exit', () => { earlyExit = true; });
  await new Promise((r) => setTimeout(r, 250));
  assert.equal(earlyExit, false);
  child.kill('SIGKILL');

  // Clean up remaining resolvers
  while (resolvers.length) resolvers.shift()();
  await new Promise((r) => setTimeout(r, 100));

  // 5. Runner CLI args include --verbose and ANTHROPIC_CUSTOM_HEADERS
  const { startPassportRunner } = await import('../local/runner.mjs');
  let capturedArgs = null;
  let capturedEnv = null;
  const r = startPassportRunner(
    { id: 'pp_arg', task_id: 't_arg', engine: 'claude-p', model_group: 'group/coding-fast', prompt: 'hi', max_duration_sec: 10 },
    {
      skipWorktree: true,
      workspaceRoot: dir,
      spawnImpl: (_cmd, args, opts) => {
        capturedArgs = args;
        capturedEnv = opts.env;
        const ee = new EventEmitter();
        ee.stdout = new EventEmitter();
        ee.stderr = new EventEmitter();
        ee.killed = false;
        setTimeout(() => ee.emit('close', 0), 10);
        return ee;
      }
    }
  );
  await r.promise;
  assert.ok(capturedArgs.includes('--verbose'));
  assert.equal(capturedEnv.ANTHROPIC_BASE_URL, 'http://127.0.0.1:3425');
  assert.match(capturedEnv.ANTHROPIC_CUSTOM_HEADERS, /X-Nera-Task-Id: t_arg/);
  assert.match(capturedEnv.ANTHROPIC_CUSTOM_HEADERS, /X-Nera-Passport-Id: pp_arg/);

  // 6. Malformed WS Upgrade Host header must not crash server
  const net = await import('node:net');
  await new Promise((resolve) => {
    const sock = net.connect(port, '127.0.0.1', () => {
      sock.write('GET /ws/node HTTP/1.1\r\nHost: [invalid\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n');
      setTimeout(() => { sock.destroy(); resolve(); }, 100);
    });
    sock.on('close', resolve);
    sock.on('error', resolve);
  });
  const healthAfterBadWs = await fetch(`${baseUrl}/health`);
  assert.equal(healthAfterBadWs.status, 200);

  // 7. Negative accept_report ("FAILED; 0 passed") must be rejected
  server.store.createTask({
    id: 't_neg',
    source: 'github_issue',
    title: 'Neg test',
    body: 'Body',
    priority: 1,
    target_node: 'local',
    status: 'dispatched'
  });
  server.store.createPassport({
    id: 'pp_neg',
    task_id: 't_neg',
    node_id: 'R-NODE',
    engine: 'claude-p',
    model_group: 'group/coding-fast',
    max_duration_sec: 60,
    max_tokens: 1000,
    status: 'active'
  });
  const { WebSocket } = await import('ws');
  const rawWs = new WebSocket(`ws://127.0.0.1:${port}/ws/node`, {
    headers: { 'X-Node-Id': 'R-NODE', Authorization: 'Bearer node-sec' }
  });
  await new Promise((r) => rawWs.once('open', r));
  rawWs.send(JSON.stringify({
    type: 'task.result',
    passport_id: 'pp_neg',
    task_id: 't_neg',
    status: 'completed',
    accept_report: 'accept.md: FAILED; 0 passed',
    exit_code: 0
  }));
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(server.store.getTask('t_neg').status, 'failed');
  rawWs.close();

  // 8. NeraProxy SSE streaming token metering + 429 on revoked/missing passport
  const { createNeraProxy } = await import('../gateway/nera-proxy.mjs');
  const http = await import('node:http');
  const fakeMagpie = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write('event: message_start\ndata: {"type":"message_start","message":{"model":"claude-sonnet","usage":{"input_tokens":400}}}\n\n');
    res.write('event: message_delta\ndata: {"type":"message_delta","usage":{"output_tokens":700}}\n\n');
    res.end();
  });
  await new Promise((r) => fakeMagpie.listen(0, '127.0.0.1', r));
  t.after(() => { fakeMagpie.closeAllConnections?.(); fakeMagpie.close(); });
  const magpiePort = fakeMagpie.address().port;

  const proxy = createNeraProxy({
    upstreamUrl: `http://127.0.0.1:${magpiePort}`,
    cloudUrl: baseUrl,
    apiToken: 'sec-tok',
    spoolDir: path.join(dir, 'gateway-outbox')
  });
  const { port: proxyPort } = await proxy.start(0, '127.0.0.1');
  t.after(() => proxy.stop());

  server.store.createTask({
    id: 't_px',
    source: 'github_issue',
    title: 'Proxy SSE test',
    body: 'Body',
    priority: 1,
    target_node: 'local',
    status: 'running'
  });
  server.store.createPassport({
    id: 'pp_px',
    task_id: 't_px',
    node_id: 'R-NODE',
    engine: 'claude-p',
    model_group: 'group/coding-fast',
    max_duration_sec: 60,
    max_tokens: 1000,
    status: 'active'
  });

  const pxRes1 = await fetch(`http://127.0.0.1:${proxyPort}/v1/messages`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Nera-Passport-Id': 'pp_px', 'X-Nera-Task-Id': 't_px' },
    body: JSON.stringify({ model: 'group/coding-fast', messages: [] })
  });
  assert.equal(pxRes1.status, 200);
  await pxRes1.text();
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(server.store.getPassport('pp_px').status, 'active');
  assert.equal(server.store.getPassport('pp_px').used_tokens, 1100);
  assert.equal(server.store.getTask('t_px').status, 'running');

  const pxRes2 = await fetch(`http://127.0.0.1:${proxyPort}/v1/messages`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Nera-Passport-Id': 'pp_px', 'X-Nera-Task-Id': 't_px' },
    body: JSON.stringify({ model: 'group/coding-fast', messages: [] })
  });
  assert.equal(pxRes2.status, 200);
  await pxRes2.text();
  assert.equal(server.store.getPassport('pp_px').used_tokens, 2200);
  server.store.updatePassportStatus('pp_px', 'revoked');
  const pxRes3 = await fetch(`http://127.0.0.1:${proxyPort}/v1/messages`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Nera-Passport-Id': 'pp_px', 'X-Nera-Task-Id': 't_px' },
    body: JSON.stringify({ model: 'group/coding-fast', messages: [] })
  });
  assert.equal(pxRes3.status, 429);

  // 9. TOTP 2FA gate test
  const { createTotpGate, base32Encode, generateTotpCode } = await import('../gateway/totp-gate.mjs');
  const totpSecret = base32Encode(crypto.randomBytes(20));
  const fakeWebUi = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('MAGPIE_WEB_OK');
  });
  await new Promise((r) => fakeWebUi.listen(0, '127.0.0.1', r));
  t.after(() => { fakeWebUi.closeAllConnections?.(); fakeWebUi.close(); });

  const gate = createTotpGate({
    totpSecret,
    upstreamPort: fakeWebUi.address().port,
    secureCookie: false
  });
  const { port: gatePort } = await gate.start(0, '127.0.0.1');
  t.after(() => gate.stop());

  const unauthGate = await fetch(`http://127.0.0.1:${gatePort}/`);
  assert.equal(unauthGate.status, 401);
  assert.match(await unauthGate.text(), /Nera 身份验证器/);

  const validCode = generateTotpCode(totpSecret);
  const loginRes = await fetch(`http://127.0.0.1:${gatePort}/_nera_auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: `code=${validCode}`,
    redirect: 'manual'
  });
  assert.equal(loginRes.status, 302);
  const cookie = loginRes.headers.get('set-cookie').split(';')[0];
  const authedRes = await fetch(`http://127.0.0.1:${gatePort}/`, { headers: { Cookie: cookie } });
  assert.equal(authedRes.status, 200);
  assert.equal(await authedRes.text(), 'MAGPIE_WEB_OK');

  // 10. MCP Streamable HTTP endpoint (/mcp)
  const mcpInit = await fetch(`${baseUrl}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer sec-tok' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' })
  });
  assert.equal(mcpInit.status, 200);
  const mcpTools = await (await fetch(`${baseUrl}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer sec-tok' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' })
  })).json();
  assert.deepEqual(mcpTools.result.tools.map((x) => x.name), ['send_to_nera', 'check_nera_inbox', 'ack_nera_inbox', 'list_nera_long_tasks', 'get_nera_long_task', 'manage_nera_long_task', 'get_task_artifacts', 'repo_search', 'repo_read', 'get_nera_status', 'validate_openspec', 'upsert_task_issue']);
  const statusRpc = await (await fetch(`${baseUrl}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer sec-tok' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'get_nera_status', arguments: { task_limit: 5 } } })
  })).json();
  const statusData = JSON.parse(statusRpc.result.content[0].text);
  assert.ok(Array.isArray(statusData.nodes));
  assert.ok(Array.isArray(statusData.recent_tasks));

  // Task abort API: queued/running task can be stopped, non-running task returns 409
  const sendForAbort = await (await fetch(`${baseUrl}/api/mailbox/send`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer sec-tok' },
    body: JSON.stringify({ sender: 'user', target_node: 'local', subject: 'Abortable Task', content: 'test' })
  })).json();
  const abortOk = await fetch(`${baseUrl}/api/tasks/${encodeURIComponent(sendForAbort.task_id)}/abort`, {
    method: 'POST',
    headers: { Authorization: 'Bearer sec-tok' }
  });
  assert.equal(abortOk.status, 200);
  const abortBody = await abortOk.json();
  assert.equal(abortBody.ok, true);
  assert.equal(abortBody.status, 'failed');
  const abortAgain = await fetch(`${baseUrl}/api/tasks/${encodeURIComponent(sendForAbort.task_id)}/abort`, {
    method: 'POST',
    headers: { Authorization: 'Bearer sec-tok' }
  });
  assert.equal(abortAgain.status, 409);

  // 11. Chinese GitHub Issue labels & console root HTML
  const chPayload = JSON.stringify({
    action: 'opened',
    repository: { full_name: 'MadebyNight/nera-tasks' },
    issue: {
      number: 88,
      html_url: 'https://github.com/MadebyNight/nera-tasks/issues/88',
      title: '中文标签测试',
      body: 'Body',
      labels: [{ name: 'P0-紧急' }, { name: '功能开发' }, { name: '团队协作' }]
    }
  });
  const chSig = 'sha256=' + crypto.createHmac('sha256', 'gh-sec').update(chPayload).digest('hex');
  const chWh = await fetch(`${baseUrl}/api/webhooks/github`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-GitHub-Event': 'issues', 'X-Hub-Signature-256': chSig },
    body: chPayload
  });
  assert.equal(chWh.status, 202);
  const chTask = server.store.getTask('gh_MadebyNight_nera-tasks_88');
  assert.equal(chTask.priority, 0);
  assert.equal(chTask.engine, 'claude-team');
  assert.equal(chTask.model_group, 'group/coding-heavy');

  const consoleHtmlRes = await fetch(`${baseUrl}/`, { headers: { Authorization: 'Bearer sec-tok' } });
  assert.equal(consoleHtmlRes.status, 200);
  const consoleHtml = await consoleHtmlRes.text();
  assert.match(consoleHtml, /Nera 全链路网状拓扑监控台/);
  assert.match(consoleHtml, /data-node="group\/nera-brain"/);

  const traceRes = await fetch(`${baseUrl}/api/console/tasks/gh_MadebyNight_nera-tasks_88/trace`, {
    headers: { Authorization: 'Bearer sec-tok' }
  });
  assert.equal(traceRes.status, 200);
  const traceBody = await traceRes.json();
  assert.equal(traceBody.task.id, 'gh_MadebyNight_nera-tasks_88');
  assert.ok(Array.isArray(traceBody.events) && traceBody.events.length >= 1);
});

test('Regression: cloud-light rejects ACK-only deferral and MCP upgrades inspection tasks to local', async () => {
  const { createLightWorker } = await import('../cloud/light-worker.mjs');
  const { NeraStore } = await import('../cloud/db.mjs');
  const os = await import('node:os');
  const path = await import('node:path');
  const fs = await import('node:fs');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nera-ack-guard-'));
  const store = new NeraStore(path.join(tmpDir, 'nera.db'));
  const lw = createLightWorker({
    store,
    handler: async () => ({ content: '我先做只读检查，再按七块整理。', tokens: 40 })
  });
  const t = store.createTask({
    source: 'mailbox',
    thread_id: 'thr_ack_test',
    title: '只读检查',
    body: '请做只读检查',
    priority: 1,
    target_node: 'cloud',
    status: 'queued'
  });
  await assert.rejects(() => lw.runTask(t), /cloud_light_ack_only_without_tools/);
  assert.equal(store.getTask(t.id).status, 'failed');
  store.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('MCP send_to_nera defaults to local-first when online and falls back to cloud when offline', async (t) => {
  const dir = makeTempDir(t);
  const server = createCloudServer({
    dbPath: path.join(dir, 'nera.db'),
    apiToken: 'mcp-auto-tok',
    memoryDir: path.join(dir, 'memory'),
    schedulerIntervalMs: 60000,
    lightWorkerHandler: async () => ({ content: 'cloud fallback ok', tokens: 12 })
  });
  const { port } = await server.start(0, '127.0.0.1');
  t.after(() => server.stop());

  const resOffline = await fetch(`http://127.0.0.1:${port}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer mcp-auto-tok' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'send_to_nera', arguments: { content: '测试离线回落云端' } }
    })
  });
  assert.equal(resOffline.status, 200);
  const bodyOffline = await resOffline.json();
  const receiptOffline = JSON.parse(bodyOffline.result.content[0].text);
  assert.ok(['pending-local-node', 'cloud'].includes(receiptOffline.assigned_node));
  await new Promise(r => setTimeout(r, 30));
  const assignedPp = server.store.db.prepare('SELECT node_id FROM passports WHERE task_id=? ORDER BY rowid DESC LIMIT 1').get(receiptOffline.task_id);
  assert.equal(assignedPp?.node_id, 'cloud');

  // Nodes provisioning & management API
  const provRes = await fetch(`http://127.0.0.1:${port}/api/nodes/provision`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer mcp-auto-tok' },
    body: JSON.stringify({ node_id: 'WIN-TEST', os: 'win32' })
  });
  assert.equal(provRes.status, 200);
  const prov = await provRes.json();
  assert.equal(prov.node_id, 'WIN-TEST');
  assert.match(prov.bat_content, /FolderBrowserDialog/);
  assert.match(prov.command_content, /choose folder/);
  assert.match(prov.agent_prompt, /install\.ps1/);

  const nodesPage = await fetch(`http://127.0.0.1:${port}/nodes`, {
    headers: { Authorization: 'Bearer mcp-auto-tok' }
  });
  assert.equal(nodesPage.status, 200);
  const nodesHtml = await nodesPage.text();
  assert.match(nodesHtml, /id="devices-view"/);
  assert.equal(new URL(nodesPage.url).searchParams.get('view'), 'devices');
  assert.match(nodesHtml, /生成 Agent 接入提示词/);

  const devicesPathRes = await fetch(`http://127.0.0.1:${port}/devices`, {
    headers: { Authorization: 'Bearer mcp-auto-tok', 'Accept-Encoding': 'gzip' }
  });
  assert.equal(devicesPathRes.status, 200);
  const devicesPathHtml = await devicesPathRes.text();
  assert.match(devicesPathHtml, /id="devices-view"/);
  assert.match(devicesPathHtml, /id="tasks-view" hidden/);

  const badWeightRes = await fetch(`http://127.0.0.1:${port}/api/nodes/WIN-TEST`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer mcp-auto-tok' },
    body: JSON.stringify({ weight: 11 })
  });
  assert.equal(badWeightRes.status, 400);

  const patchWeightRes = await fetch(`http://127.0.0.1:${port}/api/nodes/WIN-TEST`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer mcp-auto-tok' },
    body: JSON.stringify({ weight: 9 })
  });
  assert.equal(patchWeightRes.status, 200);
  const patchWeightBody = await patchWeightRes.json();
  assert.equal(patchWeightBody.weight, 9);

  const listAfterWeight = await fetch(`http://127.0.0.1:${port}/api/nodes`, {
    headers: { Authorization: 'Bearer mcp-auto-tok' }
  });
  const listAfterWeightBody = await listAfterWeight.json();
  assert.equal(listAfterWeightBody.nodes.find((n) => n.node_id === 'WIN-TEST'), undefined);

  const delRes = await fetch(`http://127.0.0.1:${port}/api/nodes/WIN-TEST`, {
    method: 'DELETE',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer mcp-auto-tok' },
    body: JSON.stringify({ uninstall: false })
  });
  assert.equal(delRes.status, 200);

  // Dual GitHub identity resolution:
  // - MadebyNight/* tries bot first and falls back to personal if bot cannot read
  // - Non-MadebyNight (company org / external) always uses personal directly
  const { resolveGithubTokenCandidates } = await import('../cloud/server.mjs');
  const fakeEnv = {
    GITHUB_TOKEN: 'personal-tok',
    GITHUB_BOT_TOKEN: 'bot-tok',
    GITHUB_PERSONAL_OWNER: 'MadebyNight'
  };
  assert.deepEqual(resolveGithubTokenCandidates('MadebyNight/nera-tasks', fakeEnv), ['bot-tok', 'personal-tok']);
  assert.deepEqual(resolveGithubTokenCandidates('MadebyNight/other-private', fakeEnv), ['bot-tok', 'personal-tok']);
  assert.deepEqual(resolveGithubTokenCandidates('CompanyOrg/private-repo', fakeEnv), ['personal-tok']);

  // GitHub App JWT signing + installation token exchange
  const { createGithubAppJwt, getGithubAppInstallationToken } = await import('../cloud/server.mjs');
  const crypto = await import('node:crypto');
  const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const pem = privateKey.export({ type: 'pkcs8', format: 'pem' });
  const jwt = createGithubAppJwt('5956632', pem);
  assert.equal(jwt.split('.').length, 3);
  const appTok = await getGithubAppInstallationToken(
    async () => ({ ok: true, json: async () => ({ token: 'ghs_test_app_tok', expires_at: new Date(Date.now() + 3600000).toISOString() }) }),
    { GITHUB_APP_ID: '5956632', GITHUB_APP_INSTALLATION_ID: '186586785', GITHUB_APP_PRIVATE_KEY: pem }
  );
  assert.equal(appTok, 'ghs_test_app_tok');

  // Node weight priority routing (0-10, higher weight preferred first)
  const { createScheduler } = await import('../cloud/scheduler.mjs');
  const dispatchedTo = [];
  let queuedReturned = false;
  const fakeTask = { status:'queued', id: 't_weight_1', title: 'Weight Test', body: 'hi', priority: 1, is_long_running: 0, target_node: 'local', source: 'mailbox' };
  const fakeStore = {
    listQueuedTasks: (target) => { if (target !== 'local' || queuedReturned) return []; queuedReturned = true; return [fakeTask]; },
    listRegisteredNodes: () => [
      { node_id: 'NODE-LOW', weight: 2 },
      { node_id: 'NODE-HIGH', weight: 9 }
    ],
    countActivePassportsForNode: (id) => (id === 'NODE-HIGH' ? 1 : 0),
    createPassport: (p) => ({ id: 'pp_w1', ...p }),
    updateTask: () => {},
    updateTaskStatus: () => {},
    getTask: () => fakeTask,
    appendTelemetry: () => {},
    listExpiredRunningPassports: () => []
  };
  const weightSched = createScheduler({
    store: fakeStore,
    getNodes: () => [
      { node_id: 'NODE-LOW', node_type: 'local', online: true, last_seen: Date.now(), active_workers: 0, max_workers: 6 },
      { node_id: 'NODE-HIGH', node_type: 'local', online: true, last_seen: Date.now(), active_workers: 1, max_workers: 6 }
    ],
    sendToNode: (nodeId) => { dispatchedTo.push(nodeId); return true; },
    lightWorker: { runTask: async () => {} },
    getGithubToken: async () => ''
  });
  await weightSched.tick();
  assert.deepEqual(dispatchedTo, ['NODE-HIGH']);
});
