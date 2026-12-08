import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { NeraStore } from '../cloud/db.mjs';
import { createLongTaskManager, normalizeLongTaskOptions, normalizeLongTaskDecision, nextUtc8DailyRunAt, nextUtc8ScheduledRunAt } from '../cloud/long-tasks.mjs';
import { assembleTaskContext } from '../cloud/task-context.mjs';
import { resolveTaskExecution } from '../cloud/task-capabilities.mjs';
import { createCloudServer } from '../cloud/server.mjs';
import { createScheduler } from '../cloud/scheduler.mjs';
import { createLocalDaemon } from '../local/daemon.mjs';
import { createLightWorker } from '../cloud/light-worker.mjs';

async function until(predicate) {
  for (let attempt = 0; attempt < 200; attempt++) { if (await predicate()) return; await delay(5); }
  assert.fail('long-task fixture did not settle');
}
const continued = (extra = {}) => ({ action: 'continue', reason: '第一阶段已有证据，继续第二阶段。', progress: '第一阶段完成，证据在 result。', made_progress: true, next_instruction: '核对第一阶段结果，然后执行第二阶段。', ...extra });
const completed = () => ({ action: 'complete', reason: '目标已达成。', progress: '全部阶段完成。', made_progress: true, completion_evidence: '两轮真实结果及对应的验证记录。' });

function fixture(t, options = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'nera-long-task-'));
  const store = new NeraStore(path.join(directory, 'state.db'));
  let now = Date.now();
  const managers = [], aborted = [], contexts = [];
  const make = extra => {
    const manager = createLongTaskManager({ store, nowFn: () => now, retryMs: 1000,
      abortWork: passport => aborted.push(passport),
      review: async context => { contexts.push(context); return continued(); }, ...options, ...extra });
    managers.push(manager); return manager;
  };
  const manager = make();
  t.after(async () => { for (const item of managers) await item.stop(); store.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  const mount = (settings = {}, extra = {}) => manager.mount({ source: 'mailbox', title: '只读检查', body: '只读检查运行环境，回报真实输出，不修改任何文件。', thread_id: 'long-fixture', target_node: 'local', priority: 1, workspace_mode: 'host' }, { mode: 'goal', interval_sec: 60, ...settings }, extra);
  const finish = (parent, status = 'done', summary = '第一阶段实际结果') => {
    const passport = store.createPassport({ task_id: parent.current_task_id, node_id: 'fixture-node', engine: 'claude-p', model_group: 'group/coding-fast', status: 'active' });
    store.completePassportIfActive(passport.id, status === 'done' ? 'completed' : 'expired');
    store.updateTaskStatus(parent.current_task_id, status, summary);
    store.db.prepare('INSERT INTO task_results(passport_id,task_id,outcome,summary,created_at,delivered_at) VALUES(?,?,?,?,?,?)')
      .run(passport.id, parent.current_task_id, status, summary, now, now);
    return passport;
  };
  return { store, manager, make, mount, finish, contexts, aborted, advance: milliseconds => { now += milliseconds; }, directory };
}

test('mounts validate options and deduplicate lost replies without changing one-off tasks', async t => {
  const f = fixture(t);
  assert.throws(() => normalizeLongTaskOptions(true));
  assert.throws(() => normalizeLongTaskOptions({ mode: 'goal', interval_sec: 0 }));
  assert.throws(() => normalizeLongTaskDecision({ ...completed(), completion_evidence: '' }));
  const first = f.mount({}, { request_id: 'mount-once' });
  const second = f.mount({}, { request_id: 'mount-once' });
  assert.equal(second.reused, true);
  assert.equal(first.task.id, second.task.id);
  assert.equal(first.long_task.id, second.long_task.id);
  assert.equal(first.task.is_long_running, 0);
  assert.equal(first.task.long_task_id, first.long_task.id);
  assert.equal(f.store.db.prepare('SELECT count(*) n FROM tasks').get().n, 1);
  assert.equal(f.store.db.prepare('SELECT count(*) n FROM mailbox_messages').get().n, 1);
  assert.throws(() => f.mount({ interval_sec: 120 }, { request_id: 'mount-once' }), /request_id_conflict/);
  f.manager.manage(first.long_task.id, 'update', { content: '用户补充要求' });
  assert.equal(f.mount({}, { request_id: 'mount-once' }).long_task.id, first.long_task.id);
});

test('goals preserve progress between rounds, retain original authorization and complete on evidence', async t => {
  const f = fixture(t);
  const mounted = f.mount(); const id = mounted.long_task.id;
  f.finish(f.manager.get(id));
  f.manager.tick(); f.manager.tick();
  await until(() => f.manager.get(id).rounds[0].decision);
  assert.equal(f.contexts.length, 1);
  assert.equal(f.manager.get(id).round_count, 1);
  assert.equal(f.manager.get(id).phase, 'waiting');
  f.advance(60001); f.manager.tick(); f.manager.tick();
  const parent = f.manager.get(id);
  assert.equal(parent.round_count, 2);
  const child = f.store.getTask(parent.current_task_id);
  assert.equal(child.body, mounted.task.body);
  assert.deepEqual(resolveTaskExecution(child, { store: f.store }).task_scope, resolveTaskExecution(mounted.task, { store: f.store }).task_scope);
  const prompt = assembleTaskContext(child).text;
  assert.match(prompt, /第一阶段实际结果/);
  assert.match(prompt, /核对第一阶段结果/);
  assert.match(prompt, /不构成新的用户授权/);
  f.finish(parent, 'done', '第二阶段验证成功');
  const finisher = f.make({ review: async () => completed() });
  finisher.tick(); await until(() => finisher.get(id).state === 'completed');
  f.advance(3600000); finisher.tick();
  assert.equal(finisher.get(id).round_count, 2);
  assert.ok(f.store.listInboxMessages({ threadId: 'long-fixture' }).some(message => message.content.includes('目标已完成')));
});

test('recurring success waits for the configured interval and never closes the mount', async t => {
  const f = fixture(t, { review: async () => completed() });
  const { long_task: parent } = f.mount({ mode: 'recurring', interval_sec: 3600 });
  f.finish(parent); f.manager.tick(); await until(() => f.manager.get(parent.id).rounds[0].decision);
  assert.equal(f.manager.get(parent.id).state, 'active');
  f.advance(3599999); f.manager.tick(); assert.equal(f.manager.get(parent.id).round_count, 1);
  f.advance(2); f.manager.tick(); assert.equal(f.manager.get(parent.id).round_count, 2);
});

test('pause blocks even an in-flight credential dispatch; resume reuses the queued round', async t => {
  const f = fixture(t);
  const { long_task: parent } = f.mount();
  f.store.db.prepare("UPDATE tasks SET workspace_mode='repository',target_repo='example/repo' WHERE id=?").run(parent.current_task_id);
  let release; const credentials = new Promise(resolve => { release = resolve; });
  const sent = [];
  const scheduler = createScheduler({ store: f.store, lightWorker: {}, getGithubToken: () => credentials,
    getNodes: () => [{ node_id: 'fixture-node', online: true, execution_ready: true, last_seen: Date.now(), max_workers: 6, workspace_modes: ['repository'] }],
    sendToNode: (_node, message) => { sent.push(message); return true; } });
  const scheduling = scheduler.tick();
  await delay(10); f.manager.manage(parent.id, 'pause'); release(''); await scheduling;
  assert.equal(sent.length, 0);
  assert.equal(f.store.isTaskDispatchable(f.store.getTask(parent.current_task_id)), false);
  assert.throws(() => f.manager.manage(parent.id, 'invalid'));
  f.manager.manage(parent.id, 'resume'); await scheduler.tick();
  assert.equal(sent.length, 1);
  assert.equal(f.manager.get(parent.id).round_count, 1);
});

test('pause preserves running work; stop revokes it and fences a late result', async t => {
  const f = fixture(t); const { long_task: parent } = f.mount();
  const passport = f.store.createPassport({ task_id: parent.current_task_id, node_id: 'fixture-node', engine: 'claude-p', model_group: 'group/coding-fast' });
  f.store.updateTaskStatus(parent.current_task_id, 'running');
  const paused = f.manager.manage(parent.id, 'pause');
  assert.equal(paused.state, 'paused'); assert.equal(f.aborted.length, 0);
  assert.equal(f.store.getPassport(passport.id).status, 'issued');
  const version = paused.version;
  assert.equal(f.manager.manage(parent.id, 'pause').version, version);
  f.manager.manage(parent.id, 'stop', { request_id: 'stop-once' });
  f.manager.manage(parent.id, 'stop', { request_id: 'stop-once' });
  assert.equal(f.aborted.length, 1);
  assert.equal(f.store.getPassport(passport.id).status, 'revoked');
  assert.equal(f.store.getTask(parent.current_task_id).status, 'cancelled');
  f.advance(3600000); f.manager.tick(); assert.equal(f.manager.get(parent.id).round_count, 1);
  assert.throws(() => f.manager.manage(parent.id, 'resume'), /long_task_terminal/);
});

test('updates replace a queued round and never reuse an earlier plan after pause or stop', async t => {
  const f = fixture(t); const { long_task: parent } = f.mount();
  f.manager.manage(parent.id, 'update', { content: '本轮只检查 Node 版本。', interval_sec: 120, request_id: 'update-once' });
  f.manager.manage(parent.id, 'update', { content: '本轮只检查 Node 版本。', interval_sec: 120, request_id: 'update-once' });
  assert.equal(f.store.getTask(parent.current_task_id).status, 'cancelled');
  f.manager.tick(); assert.equal(f.manager.get(parent.id).round_count, 2);
  assert.match(f.store.getTask(f.manager.get(parent.id).current_task_id).body, /本轮只检查 Node 版本/);
  f.finish(f.manager.get(parent.id));
  let resolve; const pending = new Promise(done => { resolve = done; });
  const reviewer = f.make({ review: () => pending });
  reviewer.tick(); await until(() => f.manager.get(parent.id).phase === 'reviewing');
  reviewer.manage(parent.id, 'pause'); resolve(completed());
  await until(() => f.store.db.prepare("SELECT count(*) n FROM tasks WHERE source='long_task_review' AND status='running'").get().n === 0);
  assert.equal(reviewer.get(parent.id).state, 'paused');
  assert.equal(reviewer.get(parent.id).rounds[0].decision, null);
});

test('failed reviews and repeated no-progress rounds wait for user input instead of spinning', async t => {
  const f = fixture(t, { review: async () => { throw new Error('fixture_review_down'); } });
  const { long_task: parent } = f.mount(); f.finish(parent);
  for (let count = 1; count <= 3; count++) {
    f.manager.tick(); await until(() => f.manager.get(parent.id).review_errors === count);
    f.advance(1001);
  }
  assert.equal(f.manager.get(parent.id).state, 'needs_input');
  assert.equal(f.manager.get(parent.id).round_count, 1);
  f.manager.manage(parent.id, 'resume');
  const reviewer = f.make({ review: async () => continued({ made_progress: false, progress: '没有新进展。' }) });
  for (let count = 1; count <= 3; count++) {
    reviewer.tick(); await until(() => reviewer.get(parent.id).no_progress_count === count);
    if (count < 3) { f.advance(60001); reviewer.tick(); f.finish(reviewer.get(parent.id)); }
  }
  assert.equal(reviewer.get(parent.id).state, 'needs_input');
});

test('restart retains the mount, next wake and pending result delivery gate', async t => {
  const f = fixture(t); const { long_task: parent } = f.mount();
  f.finish(parent);
  f.store.db.prepare('UPDATE task_results SET delivered_at=NULL WHERE task_id=?').run(parent.current_task_id);
  const restarted = f.make(); restarted.tick(); await delay(10);
  assert.equal(f.contexts.length, 0);
  f.store.db.prepare('UPDATE task_results SET delivered_at=? WHERE task_id=?').run(Date.now(), parent.current_task_id);
  restarted.tick(); await until(() => restarted.get(parent.id).rounds[0].decision);
  const next = restarted.get(parent.id).next_run_at;
  await restarted.stop();
  const again = f.make(); again.tick(); assert.equal(again.get(parent.id).next_run_at, next);
  assert.equal(again.get(parent.id).round_count, 1);
  f.advance(60001); again.tick(); assert.equal(again.get(parent.id).round_count, 2);
});

test('editing a sleeping goal replans against the new request and interval changes reschedule it', async t => {
  const f = fixture(t);
  const { long_task: parent } = f.mount(); f.finish(parent);
  f.manager.tick(); await until(() => f.manager.get(parent.id).rounds[0].decision);
  const oldDue = f.manager.get(parent.id).next_run_at;
  f.manager.manage(parent.id, 'update', { interval_sec: 3600 });
  assert.ok(f.manager.get(parent.id).next_run_at > oldDue);
  f.manager.manage(parent.id, 'update', { content: '新要求：只需返回一段说明。' });
  assert.equal(f.manager.get(parent.id).rounds[0].decision, null);
  f.manager.tick(); await until(() => f.contexts.length === 2 && f.manager.get(parent.id).rounds[0].decision);
  assert.match(f.contexts[1].long_task.objective, /新要求：只需返回一段说明/);
  assert.equal(f.manager.get(parent.id).round_count, 1);
});

test('interrupted review leases recover once and reject a late superseded reviewer', async t => {
  const f = fixture(t); const { long_task: parent } = f.mount(); f.finish(parent);
  let resolve;
  const pending = new Promise(done => { resolve = done; });
  const old = f.make({ reviewTimeoutMs: 20000, review: () => pending });
  old.tick(); await until(() => old.get(parent.id).phase === 'reviewing');
  const previousReview = f.store.db.prepare('SELECT review_task_id FROM long_tasks WHERE id=?').get(parent.id).review_task_id;
  f.advance(30001);
  const current = f.make({ review: async () => continued({ progress: '新的复核结果' }) });
  current.tick(); await until(() => current.get(parent.id).progress === '新的复核结果');
  resolve(completed()); await delay(10);
  assert.equal(current.get(parent.id).state, 'active');
  assert.equal(current.get(parent.id).progress, '新的复核结果');
  assert.equal(f.store.getTask(previousReview).status, 'failed');
});

test('review failures are bounded and cancellation cannot leave a reviewing Passport active', async t => {
  const f = fixture(t, { reviewTimeoutMs: 15, review: () => new Promise(() => {}) });
  const { long_task: parent } = f.mount(); f.finish(parent);
  f.manager.tick(); await until(() => f.manager.get(parent.id).review_errors === 1);
  assert.match(f.manager.get(parent.id).last_error, /long_task_review_timeout/);
  assert.equal(f.store.db.prepare("SELECT count(*) n FROM passports WHERE status IN ('issued','active')").get().n, 0);
  assert.equal(f.manager.get(parent.id).round_count, 1);
});

test('model review is attributed to its own unlimited Passport and rejects truncated responses', async t => {
  const seen = [];
  const f = fixture(t, { review: null, magpieUrl: 'http://fixture-gateway', magpieKey: 'fixture-only', fetchImpl: async (url, options) => {
    seen.push({ url, options });
    return new Response(JSON.stringify({ choices: [{ finish_reason: 'length', message: { content: JSON.stringify(completed()) } }] }), { status: 200 });
  } });
  const { long_task: parent } = f.mount(); f.finish(parent); f.manager.tick();
  await until(() => f.manager.get(parent.id).review_errors === 1);
  const request = seen[0];
  assert.equal(JSON.parse(request.options.body).model, 'group/nera-brain');
  assert.equal(request.options.headers['X-Nera-Request-Purpose'], 'long_task_review');
  const passport = f.store.getPassport(request.options.headers['X-Nera-Passport-Id']);
  assert.equal(passport.max_tokens, 0);
  assert.equal(passport.engine, 'nera-planner');
  assert.equal(f.store.getTask(passport.task_id).long_task_id, parent.id);
  assert.match(f.manager.get(parent.id).last_error, /incomplete_long_task_review/);
});

test('a paused mount and its pending round survive a real database close and reopen', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'long-task-restart-'));
  const file = path.join(directory, 'state.db');
  let store = new NeraStore(file);
  let manager = createLongTaskManager({ store });
  t.after(async () => { await manager.stop(); store.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  const mounted = manager.mount({ source: 'mailbox', title: '巡检', body: '只读巡检服务状态', target_node: 'local', thread_id: 'persistent' }, { mode: 'recurring' }, { request_id: 'persistent-mount' });
  manager.manage(mounted.long_task.id, 'pause');
  await manager.stop(); store.close();
  store = new NeraStore(file); manager = createLongTaskManager({ store });
  assert.equal(manager.get(mounted.long_task.id).state, 'paused');
  assert.equal(store.listQueuedTasks('local').length, 0);
  manager.manage(mounted.long_task.id, 'resume');
  assert.equal(store.listQueuedTasks('local')[0].id, mounted.task.id);
});

test('cloud-light treats a mounted task as one round while one-off work retains single-answer delivery', async t => {
  const f = fixture(t);
  const requests = [];
  const worker = createLightWorker({ store: f.store, fetchImpl: async (_url, options) => {
    requests.push(JSON.parse(options.body));
    return new Response(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: '本轮结果已交付。' } }] }), { status: 200 });
  } });
  t.after(() => worker.stop());
  const mounted = f.mount();
  await worker.runTask(mounted.task);
  const ordinary = f.store.createTask({ source: 'mailbox', title: '文字摘要', body: '总结所给文字。', target_node: 'cloud' });
  await worker.runTask(ordinary);
  assert.match(requests[0].messages[0].content, /第 1 轮/);
  assert.match(requests[0].messages[0].content, /不得因“单轮”将所有阶段合并/);
  assert.match(requests[1].messages[0].content, /只有这一次单轮回复机会/);
});

test('MCP long goals use real node dispatch, supervision-compatible Passports and one result per round', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'long-task-host-'));
  const prompts = [];
  let now = Date.now(), reviews = 0;
  const app = createCloudServer({ dbPath: path.join(directory, 'state.db'), memoryDir: directory, apiToken: 'control-token', schedulerIntervalMs: 60000,
    longTaskNowFn: () => now, longTaskReview: async () => ++reviews === 1 ? continued() : completed() });
  const { port } = await app.start(0, '127.0.0.1');
  const node = app.store.registerNodeToken({ node_id: 'host-node' });
  const daemon = createLocalDaemon({ nodeId: node.node_id, nodeSecret: node.token, cloudWsUrl: `ws://127.0.0.1:${port}/ws/node`,
    heartbeatIntervalMs: 60000, idleDetector: async () => 0,
    runnerFactory: passport => {
      prompts.push(passport.prompt);
      assert.equal(passport.timeout_policy, 'supervised'); assert.equal(passport.max_tokens, 0);
      return { promise: Promise.resolve({ passport_id: passport.id, task_id: passport.task_id, status: 'completed', exit_code: 0, accept_report: '实际节点夹具结果 ' + prompts.length }), abort() {} };
    }
  });
  t.after(async () => { daemon.stop(); await app.stop(); fs.rmSync(directory, { recursive: true, force: true }); });
  daemon.start(); await until(() => app.getNodesSnapshot().some(item => item.online && item.execution_ready));
  const response = await fetch(`http://127.0.0.1:${port}/mcp`, { method: 'POST', headers: { Authorization: 'Bearer control-token', 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'send_to_nera', arguments: { content: '执行两阶段主机检查，回报实际结果。', target_node: 'local', workspace_mode: 'host', long_task: { mode: 'goal', interval_sec: 60 } } } }) });
  const receipt = JSON.parse((await response.json()).result.content[0].text);
  await until(() => app.store.getTask(receipt.task_id).status === 'done');
  await app.scheduler.tick(); await until(() => app.longTasks.get(receipt.long_task_id).rounds[0].decision);
  now += 60001; await app.scheduler.tick(); await until(() => prompts.length === 2);
  await until(() => app.store.getTask(app.longTasks.get(receipt.long_task_id).current_task_id).status === 'done');
  await app.scheduler.tick(); await until(() => app.longTasks.get(receipt.long_task_id).state === 'completed');
  assert.match(prompts[1], /实际节点夹具结果 1/);
  assert.match(prompts[1], /核对第一阶段结果/);
  assert.equal(app.store.listInboxMessages({ threadId: receipt.thread_id }).length, 3);
  assert.equal(app.getNodesSnapshot()[0].occupied_workers, 0);
  const panel = await fetch(`http://127.0.0.1:${port}/api/console/long-tasks`, { headers: { Authorization: 'Bearer control-token' } });
  assert.equal((await panel.json()).long_tasks[0].state, 'completed');
  assert.equal((await fetch(`http://127.0.0.1:${port}/api/console/long-tasks`)).status, 401);
});

test('real MCP mounts, queries and manages long goals through ordinary execution and settlement', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'nera-long-mcp-'));
  let now = Date.now(), decisions = 0, executions = 0;
  const app = createCloudServer({ dbPath: path.join(directory, 'cloud.db'), memoryDir: directory, apiToken: 'fixture-token',
    schedulerIntervalMs: 60000, longTaskNowFn: () => now,
    longTaskReview: async () => ++decisions === 1 ? continued() : completed(),
    lightWorkerHandler: async task => { executions++; return '真实夹具结果：' + task.long_task_round; }
  });
  const { port } = await app.start(0, '127.0.0.1');
  t.after(async () => { await app.stop(); fs.rmSync(directory, { recursive: true, force: true }); });
  const call = async (name, args = {}) => {
    const response = await fetch(`http://127.0.0.1:${port}/mcp`, { method: 'POST', headers: { Authorization: 'Bearer fixture-token', 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) });
    const result = await response.json(); assert.equal(result.error, undefined, JSON.stringify(result.error)); return JSON.parse(result.result.content[0].text);
  };
  const args = { subject: '持续整理摘要', content: '把给定文字分两阶段总结：第一阶段提纲，第二阶段摘要。', target_node: 'cloud', request_id: 'mcp-mount-once', long_task: { mode: 'goal', interval_sec: 60 } };
  const receipt = await call('send_to_nera', args);
  const again = await call('send_to_nera', args);
  assert.equal(receipt.long_task_id, again.long_task_id);
  await until(() => app.store.getTask(receipt.task_id).status === 'done');
  await app.scheduler.tick(); await until(() => app.longTasks.get(receipt.long_task_id).rounds[0].decision);
  assert.equal((await call('list_nera_long_tasks')).long_tasks.length, 1);
  await call('manage_nera_long_task', { long_task_id: receipt.long_task_id, action: 'pause' });
  now += 60001; await app.scheduler.tick(); assert.equal(executions, 1);
  await call('manage_nera_long_task', { long_task_id: receipt.long_task_id, action: 'resume' });
  await until(() => executions === 2);
  await until(() => app.store.getTask(app.longTasks.get(receipt.long_task_id).current_task_id).status === 'done');
  await app.scheduler.tick(); await until(() => app.longTasks.get(receipt.long_task_id).state === 'completed');
  const final = await call('get_nera_long_task', { long_task_id: receipt.long_task_id });
  assert.equal(final.rounds.length, 2);
  const inbox = await call('check_nera_inbox', { thread_id: receipt.thread_id });
  assert.ok(inbox.messages.some(message => message.content.includes('目标已完成')));

  // Console detail, reopen+update, and DELETE removal
  const authHdr = { Authorization: 'Bearer fixture-token', 'Content-Type': 'application/json' };
  const detailRes = await fetch(`http://127.0.0.1:${port}/api/console/long-tasks/${receipt.long_task_id}`, { headers: authHdr });
  assert.equal(detailRes.status, 200);
  const detail = await detailRes.json();
  assert.equal(detail.rounds.length, 2);

  const editRes = await fetch(`http://127.0.0.1:${port}/api/console/long-tasks/${receipt.long_task_id}/control`, {
    method: 'POST', headers: authHdr,
    body: JSON.stringify({ action: 'update', title: '调整后的周期巡检', objective: '新指令内容', mode: 'recurring', interval_sec: 120, reopen: true })
  });
  assert.equal(editRes.status, 200);
  const edited = await editRes.json();
  assert.equal(edited.state, 'active');
  assert.equal(edited.title, '调整后的周期巡检');
  assert.equal(edited.mode, 'recurring');
  assert.equal(edited.interval_sec, 120);

  const delRes = await fetch(`http://127.0.0.1:${port}/api/console/long-tasks/${receipt.long_task_id}`, { method: 'DELETE', headers: authHdr });
  assert.equal(delRes.status, 200);
  assert.equal((await call('list_nera_long_tasks')).long_tasks.length, 0);
});

test('UTC+8 daily_time scheduling and MCP update/delete capabilities', async t => {
  // 2026-12-03T00:30:00Z == 2026-12-03 08:30:00 UTC+8
  const baseMs = Date.UTC(2026, 11, 3, 0, 30, 0);
  assert.equal(nextUtc8DailyRunAt('09:00', baseMs), Date.UTC(2026, 11, 3, 1, 0, 0));
  // 08:00 UTC+8 already passed -> next day 08:00 UTC+8 (2026-12-04 00:00:00Z)
  assert.equal(nextUtc8DailyRunAt('08:00', baseMs), Date.UTC(2026, 11, 4, 0, 0, 0));
  assert.throws(() => normalizeLongTaskOptions({ mode: 'recurring', schedule_type: 'daily_time', daily_time: '25:00' }));
  assert.deepEqual(
    normalizeLongTaskOptions({ mode: 'recurring', schedule_type: 'daily_time', daily_time: '09:30' }),
    { mode: 'recurring', schedule_type: 'daily_time', daily_time: '09:30', schedule_weekday: 1, schedule_monthday: 1, interval_sec: 3600, completion_criteria: '' }
  );
  // Weekly UTC+8: 2026-12-03 is Thursday (4); weekday=5 (Friday) -> 2026-12-04 09:00 UTC+8 (01:00Z)
  assert.equal(nextUtc8ScheduledRunAt({ schedule_type: 'weekly_time', daily_time: '09:00', schedule_weekday: 5 }, baseMs), Date.UTC(2026, 11, 4, 1, 0, 0));
  // Weekly same day already passed (08:00 UTC+8 < 08:30 UTC+8) -> +7 days 2026-12-10
  assert.equal(nextUtc8ScheduledRunAt({ schedule_type: 'weekly_time', daily_time: '08:00', schedule_weekday: 4 }, baseMs), Date.UTC(2026, 11, 10, 0, 0, 0));
  // Monthly UTC+8: 31st in Feb clamps to Feb 28 (2027-02-28 09:00 UTC+8 = 01:00Z)
  const febBase = Date.UTC(2027, 1, 1, 0, 0, 0);
  assert.equal(nextUtc8ScheduledRunAt({ schedule_type: 'monthly_time', daily_time: '09:00', schedule_monthday: 31 }, febBase), Date.UTC(2027, 1, 28, 1, 0, 0));

  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'nera-long-mcp-edit-'));
  const app = createCloudServer({ dbPath: path.join(directory, 'cloud.db'), memoryDir: directory, apiToken: 'fixture-token',
    schedulerIntervalMs: 60000, longTaskReview: async () => continued(),
    lightWorkerHandler: async () => 'done'
  });
  const { port } = await app.start(0, '127.0.0.1');
  t.after(async () => { await app.stop(); fs.rmSync(directory, { recursive: true, force: true }); });
  const call = async (name, args = {}) => {
    const response = await fetch(`http://127.0.0.1:${port}/mcp`, { method: 'POST', headers: { Authorization: 'Bearer fixture-token', 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) });
    const result = await response.json(); assert.equal(result.error, undefined, JSON.stringify(result.error)); return JSON.parse(result.result.content[0].text);
  };
  const mounted = await call('send_to_nera', {
    subject: '每日巡检测试', content: '执行每日巡检', target_node: 'cloud',
    long_task: { mode: 'recurring', schedule_type: 'daily_time', daily_time: '09:30' }
  });
  await until(() => app.store.getTask(mounted.task_id).status === 'done');
  const updated = await call('manage_nera_long_task', {
    long_task_id: mounted.long_task_id, action: 'update',
    title: 'MCP修改后的巡检', objective: '新巡检目标', mode: 'recurring',
    schedule_type: 'daily_time', daily_time: '21:15'
  });
  assert.equal(updated.title, 'MCP修改后的巡检');
  assert.equal(updated.schedule_type, 'daily_time');
  assert.equal(updated.daily_time, '21:15');
  const triggered = await call('manage_nera_long_task', { long_task_id: mounted.long_task_id, action: 'trigger' });
  assert.equal(triggered.round_count, 2);
  const deleted = await call('manage_nera_long_task', { long_task_id: mounted.long_task_id, action: 'delete' });
  assert.equal(deleted.ok, true);
  assert.equal(deleted.id, mounted.long_task_id);
  assert.equal((await call('list_nera_long_tasks')).long_tasks.length, 0);
});
