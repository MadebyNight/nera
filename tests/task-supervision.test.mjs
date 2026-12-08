import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { setTimeout as wait } from 'node:timers/promises';
import { NeraStore } from '../cloud/db.mjs';
import { createTaskSupervision, normalizeSupervisionDecision } from '../cloud/task-supervision.mjs';
import { createTaskSettlement } from '../cloud/task-settlement.mjs';
import { createCloudServer } from '../cloud/server.mjs';
import { createLightWorker } from '../cloud/light-worker.mjs';
import { createLocalDaemon } from '../local/daemon.mjs';
import { startPassportRunner } from '../local/runner.mjs';
import { reportClaudeHook, taskScopeDenial } from '../local/claude-hooks.mjs';

const goal = '请只读盘点 MadebyNight/agent-memory，读关键文件并回传架构摘要，不修改任何代码或配置。';
async function until(predicate) {
  for (let n = 0; n < 300; n++) { if (await predicate()) return; await wait(10); }
  assert.fail('fixture did not reach expected state');
}
function fixture(t, due = true) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nera-supervision-'));
  const store = new NeraStore(':memory:'), supervisors = [];
  const task = store.createTask({ source: 'mailbox', title: '只读盘点', body: goal,
    status: 'running', target_node: 'fixture-node', thread_id: crypto.randomUUID() });
  const passport = store.createPassport({ task_id: task.id, node_id: 'fixture-node',
    engine: 'claude-p', model_group: 'group/coding-fast', status: 'active', max_duration_sec: 1800 });
  if (due) store.db.prepare('UPDATE passports SET expires_at=? WHERE id=?').run(Date.now() - 1000, passport.id);
  const sent = [], events = [];
  const make = extra => {
    const supervisor = createTaskSupervision({ store, inspect: async () => ({ state: 'running', phase: 'executing', recent: [] }),
      review: async () => ({ action: 'continue', reason: 'Recent progress matches the requested summary.', next_check_sec: 300 }),
      sendGuidance: (pp, feedback) => { sent.push({ pp, feedback }); return true; },
      emitTelemetry: value => { events.push(value); store.insertTelemetryEvent(value); },
      ...extra });
    supervisors.push(supervisor);
    return supervisor;
  };
  t.after(async () => { for (const s of supervisors) await s.stop(); store.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const latest = () => store.db.prepare('SELECT * FROM task_supervisions ORDER BY rowid DESC LIMIT 1').get();
  return { root, store, task, passport, sent, events, make, latest };
}
async function step(supervisor) { supervisor.tick(); await supervisor.drained(); }

test('supervision decisions cannot request task cancellation or silently omit correction instructions', () => {
  assert.throws(() => normalizeSupervisionDecision({ action: 'cancel', reason: 'time elapsed' }));
  assert.throws(() => normalizeSupervisionDecision({ action: 'correct', reason: 'drift' }));
  const result = normalizeSupervisionDecision({ action: 'continue', reason: 'real progress', next_check_sec: 1 });
  assert.equal(result.next_check_sec, 60);
});

test('a checkpoint starts Nera review while keeping the task, reservation and Passport active', async t => {
  const f = fixture(t);
  let reviewed;
  const supervisor = f.make({ review: async context => {
    reviewed = context;
    return { action: 'continue', reason: 'Source inspection is still progressing.' };
  } });
  await step(supervisor);
  assert.equal(reviewed.task.scope.mode, 'standard');
  assert.match(reviewed.task.request, /只读盘点/);
  assert.equal(f.latest().state, 'continued');
  assert.equal(f.store.getTask(f.task.id).status, 'running');
  assert.equal(f.store.getPassport(f.passport.id).status, 'active');
  assert.equal(f.store.countActivePassportsForNode('fixture-node'), 1);
  assert.equal(f.sent.length, 0);
  assert.equal(f.store.db.prepare('SELECT count(*) AS n FROM task_results').get().n, 0);
});

test('a scope drift triggers review before the checkpoint and persists correction delivery and application', async t => {
  const f = fixture(t, false);
  f.store.insertTelemetryEvent({ task_id: f.task.id, passport_id: f.passport.id, layer: 'execution',
    module: 'claude-Bash', event: 'scope_redirected', status: 'running', payload: { tool_summary: 'npm test' } });
  let calls = 0;
  const supervisor = f.make({ review: async context => {
    calls++;
    assert.equal(context.trigger, 'scope_redirected');
    return { action: 'correct', reason: 'npm test exceeds the read-only request.', instruction: 'Stop testing and return the requested summary from source.' };
  } });
  supervisor.tick(); supervisor.tick();
  await supervisor.drained();
  assert.equal(calls, 1);
  assert.equal(f.latest().state, 'guidance_pending');
  assert.equal(f.sent.length, 1);
  const id = f.latest().id;
  supervisor.acknowledge(f.passport.id, id, { applied: true });
  supervisor.acknowledge(f.passport.id, id, { queued: true });
  assert.equal(f.latest().state, 'applied', 'a late queue ACK must not downgrade an application ACK');
  assert.ok(f.latest().applied_at);
  supervisor.tick();
  assert.equal(calls, 1);
  assert.equal(f.store.getPassport(f.passport.id).status, 'active');
});

test('unavailable node inspection defers Nera review without inventing progress or failing the task', async t => {
  const f = fixture(t);
  const supervisor = f.make({ inspect: async () => ({ state: 'unavailable' }),
    review: async () => assert.fail('model called without node state') });
  await step(supervisor);
  assert.equal(f.latest().state, 'unavailable');
  assert.match(f.latest().error, /node_unavailable/);
  assert.equal(f.store.getTask(f.task.id).status, 'running');
  assert.equal(f.store.getPassport(f.passport.id).status, 'active');
});

test('a stalled supervision model has its own bounded wait and never aborts the original worker', async t => {
  const f = fixture(t);
  const supervisor = f.make({ reviewTimeoutMs: 25, review: async () => new Promise(() => {}) });
  await step(supervisor);
  assert.match(f.latest().error, /supervision_review_timeout/);
  assert.equal(f.latest().state, 'unavailable');
  assert.equal(f.store.getPassport(f.passport.id).status, 'active');
  assert.equal(f.sent.length, 0);
});

test('the Nera review request uses its brain group, bounded evidence and explicit supervision attribution', async t => {
  const f = fixture(t);
  let request;
  const supervisor = f.make({ review: null, fetchImpl: async (url, init) => {
    request = { url, headers: init.headers, body: JSON.parse(init.body) };
    return Response.json({ choices: [{ message: { content: JSON.stringify({
      action: 'continue', reason: 'The node is making observable progress.', next_check_sec: 600 }) } }] });
  } });
  await step(supervisor);
  assert.equal(request.body.model, 'group/nera-brain');
  assert.equal(request.headers['X-Nera-Request-Purpose'], 'supervision');
  assert.equal(request.headers['X-Nera-Passport-Id'], f.passport.id);
  assert.equal(request.body.tools.length, 0);
  assert.match(request.body.messages[0].content, /计时触发检查/);
  assert.equal(f.latest().state, 'continued');
});

test('an invalid Nera reply is retried as a supervision failure without settling the original task', async t => {
  const f = fixture(t);
  const supervisor = f.make({ review: async () => 'not a decision' });
  await step(supervisor);
  assert.equal(f.latest().state, 'unavailable');
  assert.equal(f.store.getTask(f.task.id).status, 'running');
  assert.equal(f.store.getPassport(f.passport.id).status, 'active');
});

test('a delayed review cannot send correction after the original task finishes', async t => {
  const f = fixture(t);
  let release;
  const supervisor = f.make({ review: () => new Promise(resolve => { release = resolve; }) });
  supervisor.tick();
  await until(() => release);
  f.store.updateTaskStatus(f.task.id, 'done');
  f.store.updatePassportStatus(f.passport.id, 'completed');
  release({ action: 'correct', reason: 'late', instruction: 'This must not reach a finished task.' });
  await supervisor.drained();
  assert.equal(f.latest().state, 'stale');
  assert.equal(f.sent.length, 0);
});

test('pending correction survives control-plane restart and is redelivered with the same identity', async t => {
  const f = fixture(t);
  let now = Date.now();
  const first = f.make({ nowFn: () => now, review: async () => ({
    action: 'correct', reason: 'drift', instruction: 'Return to the source summary.' }) });
  await step(first);
  const id = f.latest().id;
  await first.stop();
  now += 11000;
  const restarted = f.make({ nowFn: () => now, review: async () => assert.fail('unacknowledged feedback was replaced by a new model call') });
  await step(restarted);
  assert.equal(f.sent.length, 2);
  assert.equal(f.sent[0].feedback.id, f.sent[1].feedback.id);
  restarted.acknowledge(f.passport.id, id, { queued: true });
  assert.equal(f.latest().state, 'queued');
});

test('an unacknowledged correction remains deliverable after a later unavailable-state review', async t => {
  const f = fixture(t);
  let now = Date.now(), available = true;
  const supervisor = f.make({ nowFn: () => now, inspect: async () => ({ state: available ? 'running' : 'unavailable' }),
    review: async () => ({ action: 'correct', reason: 'drift', instruction: 'Return to the original summary.', next_check_sec: 60 }) });
  await step(supervisor);
  const id = f.latest().id;
  available = false;
  now += 61000;
  await step(supervisor);
  assert.equal(f.latest().state, 'unavailable');
  const before = f.sent.length;
  now += 11000;
  supervisor.tick();
  assert.equal(f.sent.length, before + 1);
  assert.equal(f.sent.at(-1).feedback.id, id);
});

test('Nera can inspect a confirmed missing runner without treating elapsed time as a terminal outcome', async t => {
  const f = fixture(t);
  let observed;
  const supervisor = f.make({ inspect: async () => ({ state: 'not_running' }), review: async context => {
    observed = context.node.state;
    return { action: 'continue', reason: 'Keep the task while checking the node recovery state.', next_check_sec: 60 };
  } });
  await step(supervisor);
  assert.equal(observed, 'not_running');
  assert.equal(f.store.getTask(f.task.id).status, 'running');
});

test('cloud-light keeps an explicit cancellation signal without imposing a task-age deadline', async t => {
  const f = fixture(t);
  const original = f.store.createPassport.bind(f.store);
  f.store.createPassport = input => original({ ...input, max_duration_sec: 0.05 });
  const task = f.store.createTask({ source: 'mailbox', title: '概括提供的文字', body: '概括：fixture text。',
    status: 'queued', target_node: 'cloud', thread_id: 'fixture-cloud-checkpoint' });
  const worker = createLightWorker({ store: f.store, memoryDir: path.join(f.root, 'memory'), emitTelemetry: () => {},
    handler: async () => { await wait(100); return 'A completed summary of the supplied fixture text.'; } });
  t.after(() => worker.stop());
  await worker.runTask(task);
  assert.equal(f.store.getTask(task.id).status, 'done');
});

test('cloud feedback arriving during an answer is applied before its single final delivery', async t => {
  const f = fixture(t);
  const task = f.store.createTask({ source: 'mailbox', title: '概括提供的文字', body: '概括：fixture text。',
    status: 'queued', target_node: 'cloud', thread_id: 'fixture-cloud-feedback' });
  let release;
  const calls = [], events = [];
  const answer = content => Response.json({ choices: [{ message: { content }, finish_reason: 'stop' }] });
  const worker = createLightWorker({ store: f.store, memoryDir: path.join(f.root, 'memory'), emitTelemetry: e => events.push(e),
    fetchImpl: async (_url, init) => {
      calls.push(JSON.parse(init.body));
      return calls.length === 1 ? new Promise(resolve => { release = resolve; }) : answer('Corrected final summary of the supplied text.');
    } });
  t.after(() => worker.stop());
  const running = worker.runTask(task);
  await until(() => release);
  const pp = f.store.getTaskTrace(task.id).passport, id = crypto.randomUUID();
  assert.equal(worker.supervise(pp.id, { id, instruction: 'Deliver the actual summary, not an outline.', action: 'correct' }).queued, true);
  release(answer('An initial outline that still needs correction.'));
  await running;
  assert.equal(calls.length, 2);
  assert.match(calls[1].messages.at(-1).content, /Nera 监督纠偏/);
  assert.match(calls[1].messages.at(-2).content, /initial outline/);
  const replies = f.store.listInboxMessages({ threadId: task.thread_id });
  assert.equal(replies.length, 1);
  assert.equal(replies[0].content, 'Corrected final summary of the supplied text.');
  assert.ok(events.some(event => event.event === 'supervision_applied' && event.payload.supervision_ids.includes(id)));
});

test('a valid result arriving after its checkpoint is accepted and delivered once', async t => {
  const f = fixture(t), messages = [];
  const settlement = createTaskSettlement({ store: f.store, memoryDir: path.join(f.root, 'memory'),
    sendToNode: (_node, message) => messages.push(message), emitTelemetry: () => {}, stopped: () => false });
  t.after(() => settlement.stop());
  await settlement.tick();
  assert.equal(f.store.getTask(f.task.id).status, 'running');
  const result = { status: 'completed', exit_code: 0, completed_at: Date.now(), accept_report: 'Repository source summary with verified module responsibilities.' };
  await settlement.receive(f.store.getPassport(f.passport.id), result);
  await settlement.receive(f.store.getPassport(f.passport.id), result);
  assert.equal(f.store.getTask(f.task.id).status, 'done');
  assert.equal(f.store.listInboxMessages({ threadId: f.task.thread_id }).length, 1);
  assert.ok(messages.length);
});

test('an elapsed scope timestamp never prevents further authorized source reads', () => {
  const denial = taskScopeDenial({ tool_name: 'Read', tool_input: { file_path: 'cloud/server.mjs' } },
    { NERA_TASK_SCOPE: 'read_only', NERA_SCOPE_DEADLINE_AT: '1' });
  assert.equal(denial, null);
});

for (const hook of ['PreToolUse','PostToolUse','Stop']) test('Nera feedback is applied once at ' + hook + ' even if telemetry is offline', async t => {
  const f = fixture(t), id = crypto.randomUUID(), directory = path.join(f.root, 'feedback');
  fs.mkdirSync(directory);
  fs.writeFileSync(path.join(directory, id + '.json'), JSON.stringify({ id, task_id: f.task.id,
    passport_id: f.passport.id, instruction: 'Stop unrelated tests and deliver the architecture summary.' }));
  const env = { NERA_SUPERVISION_DIR: directory, NERA_TASK_ID: f.task.id, NERA_PASSPORT_ID: f.passport.id };
  const input = JSON.stringify({ hook_event_name: hook, tool_name: 'Read' });
  const output = await reportClaudeHook(input, env, async () => { throw new Error('offline'); });
  if (hook === 'Stop') { assert.equal(output.decision, 'block'); assert.match(output.reason, /architecture summary/); }
  else assert.match(output.hookSpecificOutput.additionalContext, /architecture summary/);
  assert.equal(await reportClaudeHook(input, env, async () => new Response()), undefined);
});

test('runner remains alive beyond the old one-second limit and exposes bounded observable progress', async t => {
  const f = fixture(t);
  let cli;
  const runner = startPassportRunner({ id: f.passport.id, task_id: f.task.id, prompt: goal, max_duration_sec: 1 }, {
    workspaceRoot: f.root, skipWorktree: true,
    spawnImpl: () => {
      cli = new EventEmitter(); cli.stdout = new EventEmitter(); cli.stderr = new EventEmitter(); cli.stdin = new EventEmitter();
      cli.kill = () => { cli.killed = true; cli.emit('close', 137); };
      cli.stdin.end = () => queueMicrotask(() => cli.stdout.emit('data', Buffer.from(JSON.stringify({ type: 'assistant',
        message: { content: [{ type: 'thinking', thinking: 'must not be collected' }, { type: 'tool_use', id: 'read-1', name: 'Read', input: { file_path: 'cloud/server.mjs' } }] } }) + '\n')));
      return cli;
    }
  });
  await until(() => cli);
  await wait(1150);
  assert.equal(cli.killed, undefined);
  assert.equal(runner.inspect().state, 'running');
  assert.equal(runner.inspect().recent.length, 1);
  assert.equal(runner.inspect().recent[0].name, 'Read');
  const feedback = runner.supervise({ id: crypto.randomUUID(), instruction: 'Return the requested summary.', action: 'correct' });
  assert.equal(feedback.queued, true);
  cli.stdout.emit('data', Buffer.from(JSON.stringify({ type: 'result', result: 'Completed source summary.' }) + '\n'));
  cli.emit('close', 0);
  assert.equal((await runner.promise).status, 'completed');
});

test('cloud and a real daemon exchange inspection, Nera correction and applied ACK without a model call', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nera-supervision-chain-'));
  const app = createCloudServer({ dbPath: path.join(root, 'db'), memoryDir: path.join(root, 'memory'),
    apiToken: 'fixture-api', nodeSecret: 'fixture-node-secret', schedulerIntervalMs: 20,
    gateRunner: { processIssue: async () => ({ stage: 'passed' }) },
    fetchImpl: async () => assert.fail('unexpected external request'),
    supervisionReview: async context => {
      assert.equal(context.node.recent[0].name, 'Bash');
      return { action: 'correct', reason: 'Unrequested npm test.', instruction: 'Stop the test detour and return the source summary.' };
    } });
  const { port } = await app.start(0, '127.0.0.1');
  const registration = app.store.registerNodeToken({ node_id: 'supervised-node' });
  let passport, complete, applied, aborted = false;
  const daemon = createLocalDaemon({ cloudWsUrl: 'ws://127.0.0.1:' + port + '/ws/node',
    nodeId: 'supervised-node', nodeSecret: registration.token, workDir: root,
    statusFile: path.join(root, 'status'), outboxFile: path.join(root, 'outbox'),
    heartbeatIntervalMs: 30, idleDetector: async () => 0,
    runnerFactory: (pp, options) => {
      passport = pp;
      const directory = path.join(root, 'feedback'); fs.mkdirSync(directory);
      return {
        promise: new Promise(resolve => { complete = resolve; }),
        inspect: () => ({ state: 'running', recent: [{ type: 'tool_use', name: 'Bash', input: 'npm test' }] }),
        supervise: feedback => {
          fs.writeFileSync(path.join(directory, feedback.id + '.json'), JSON.stringify({ ...feedback, task_id: pp.task_id, passport_id: pp.id }));
          queueMicrotask(async () => {
            applied = await reportClaudeHook(JSON.stringify({ hook_event_name: 'PostToolUse', tool_name: 'Bash' }), {
              NERA_SUPERVISION_DIR: directory, NERA_TASK_ID: pp.task_id, NERA_PASSPORT_ID: pp.id,
              NERA_NODE_ID: 'supervised-node', NERA_API_TOKEN: registration.token, NERA_CLOUD_URL: options.cloudUrl
            });
          });
          return { queued: true };
        },
        abort: () => { aborted = true; complete({ status: 'failed', passport_id: pp.id, task_id: pp.task_id }); }
      };
    } });
  t.after(async () => { daemon.stop(); await app.stop(); fs.rmSync(root, { recursive: true, force: true }); });
  const task = app.store.createTask({ source: 'mailbox', title: '只读盘点', body: goal,
    target_node: 'supervised-node', status: 'queued', thread_id: 'fixture-supervision-thread' });
  daemon.start();
  await until(() => passport && complete);
  app.store.db.prepare('UPDATE passports SET expires_at=? WHERE id=?').run(Date.now() - 1000, passport.id);
  await app.scheduler.tick();
  try { await until(() => applied && app.store.db.prepare("SELECT id FROM task_supervisions WHERE state='applied'").get()); }
  catch (error) {
    assert.fail(error.message + ' ' + JSON.stringify({ applied, reviews: app.store.db.prepare('SELECT * FROM task_supervisions').all(),
      events: app.store.getTaskTrace(task.id).events.slice(-8) }));
  }
  assert.match(applied.hookSpecificOutput.additionalContext, /source summary/);
  assert.equal(aborted, false);
  assert.equal(app.store.getPassport(passport.id).status === 'issued' || app.store.getPassport(passport.id).status === 'active', true);
  complete({ passport_id: passport.id, task_id: task.id, status: 'completed', exit_code: 0,
    accept_report: 'The requested architecture summary based on existing source.', completed_at: Date.now() });
  await until(() => app.store.getTask(task.id).status === 'done');
  assert.equal(app.store.listInboxMessages({ threadId: task.thread_id }).length, 1);
  assert.equal(aborted, false);
});
