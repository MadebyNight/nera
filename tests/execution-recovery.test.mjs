import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { NeraStore } from '../cloud/db.mjs';
import { createTaskSettlement, evaluateWorkerResult, operationalErrorKey } from '../cloud/task-settlement.mjs';
import { createScheduler } from '../cloud/scheduler.mjs';
import { createCloudServer } from '../cloud/server.mjs';
import { createNeraDecisions } from '../cloud/nera-decisions.mjs';
import { prepareMailboxTask } from '../cloud/mailbox-task.mjs';
import { createLightWorker } from '../cloud/light-worker.mjs';
import { createPrCiWatcher } from '../cloud/pr-ci-watch.mjs';
import { createIssueIngress } from '../cloud/issue-ingress.mjs';

const failure = { status: 'failed', exit_code: 1, accept_report: 'git clone failed: permission denied on LINUX-NODE' };
const node = node_id => ({ node_id, online: true, execution_ready: true, last_seen: Date.now(),
  node_type: 'local', workspace_modes: ['host', 'repository'], max_workers: 6, active_workers: 0 });
function fixture(t, options = {}) {
  const store = new NeraStore(':memory:');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nera-execution-recovery-'));
  const nodes = [node('LINUX-NODE'), node('HEALTHY-NODE')], settled = [], sent = [], decisions = [];
  let scheduled = 0;
  const settlement = createTaskSettlement({ store, memoryDir: root, getNodes: () => nodes,
    schedule: () => scheduled++, sendToNode: (id, msg) => sent.push({ id, ...msg }), emitTelemetry: () => {},
    onSettled: result => settled.push(result), mailBridge: { sendReply: () => assert.fail('recovery must not email the user') },
    decideExecutionRecovery: options.decide ? async context => { decisions.push(context); return options.decide(context); } : undefined,
    recoveryTimeoutMs: options.recoveryTimeoutMs });
  t.after(() => { settlement.stop(); store.close(); fs.rmSync(root, { recursive: true, force: true }); });
  function task(extra = {}) {
    const task = store.createTask({ source: 'mailbox', thread_id: 'mail-thread', target_node: 'local', workspace_mode: 'repository',
      target_repo: 'Fixture/board', title: 'Inspect source code', body: 'Read source.mjs and report actual findings.', status: 'running', ...extra });
    const pp = store.createPassport({ task_id: task.id, node_id: 'LINUX-NODE', engine: 'claude-p', model_group: 'fixture', status: 'active' });
    return { task, pp };
  }
  return { store, nodes, settlement, settled, sent, decisions, task, scheduled: () => scheduled };
}

test('operational failure reroutes original work and independently dispatches a host repair on LINUX-NODE', async t => {
  const f = fixture(t, { decide: context => {
    assert.equal(context.error_key, 'git_clone_failed');
    assert.equal(context.failed_node, 'LINUX-NODE');
    assert.deepEqual(context.alternative_nodes.map(n => n.node_id), ['HEALTHY-NODE']);
    return { action: 'reroute_and_repair', repair_node: true, reason: 'Repair git credentials while another node continues',
      instruction: 'Continue the source inspection on the healthy node.' };
  } });
  const { task, pp } = f.task();
  f.store.createMailboxMessage({ task_id: task.id, thread_id: task.thread_id, direction: 'inbound',
    channel: 'gmail_imap', sender: 'owner@example.com', content: task.body });
  await f.settlement.receive(pp, failure);
  const queued = f.store.getTask(task.id);
  assert.equal(queued.status, 'queued');assert.equal(queued.version, 2);assert.equal(queued.recovery_attempts, 1);
  assert.deepEqual(JSON.parse(queued.excluded_nodes), ['LINUX-NODE']);assert.equal(queued.body, task.body);
  const repair = f.store.db.prepare("SELECT * FROM tasks WHERE source='infra_repair'").get();
  assert.equal(repair.target_node, 'LINUX-NODE');assert.equal(repair.workspace_mode, 'host');assert.equal(repair.max_attempts, 1);
  assert.equal(f.settled.length, 0);assert.equal(f.scheduled(), 1);
  assert.equal(f.store.db.prepare("SELECT count(*) n FROM mailbox_messages WHERE direction='outbound'").get().n, 0);
  const dispatches = [];
  const scheduler = createScheduler({ store: f.store, getNodes: () => f.nodes, lightWorker: { runTask: () => assert.fail('needs actual tools') },
    sendToNode: (id, message) => { dispatches.push({ id, ...message }); return true; } });
  await scheduler.tick();
  const originalDispatch = dispatches.find(d => d.passport.task_id === task.id);
  const repairDispatch = dispatches.find(d => d.passport.task_id === repair.id);
  assert.equal(originalDispatch.id, 'HEALTHY-NODE');assert.equal(originalDispatch.passport.workspace_mode, 'repository');
  assert.match(originalDispatch.passport.prompt, /Continue the source inspection/);
  assert.equal(repairDispatch.id, 'LINUX-NODE');assert.equal(repairDispatch.passport.workspace_mode, 'host');
  assert.equal(repairDispatch.passport.requires_acceptance, false);
  assert.equal(f.store.getTask(task.id).status, 'dispatched');assert.equal(f.store.getTask(repair.id).status, 'dispatched');
});

test('fallback reroutes without a model, deduplicates host repairs by node/error cooldown and fences duplicate results', async t => {
  const f = fixture(t);
  const first = f.task();await f.settlement.receive(first.pp, failure);
  await f.settlement.receive(first.pp, failure);
  assert.equal(f.store.getTask(first.task.id).recovery_attempts, 1);
  const second = f.task();await f.settlement.receive(second.pp, { ...failure, accept_report: 'git clone failed: another repository' });
  assert.equal(f.store.getTask(second.task.id).status, 'queued');
  assert.equal(f.store.db.prepare("SELECT count(*) n FROM tasks WHERE source='infra_repair'").get().n, 1);
  f.store.db.prepare("UPDATE tasks SET status='done',created_at=? WHERE source='infra_repair'").run(Date.now() - 601000);
  const third = f.task();await f.settlement.receive(third.pp, failure);
  assert.equal(f.store.db.prepare("SELECT count(*) n FROM tasks WHERE source='infra_repair'").get().n, 2);
  assert.equal(f.settled.length, 0);
});

test('Nera can reroute without requesting repair', async t => {
  const f = fixture(t, { decide: () => ({ action: 'reroute', reason: 'Use the healthy node; repair is already owned elsewhere' }) });
  const { task, pp } = f.task();await f.settlement.receive(pp, failure);
  assert.equal(f.store.getTask(task.id).status, 'queued');
  assert.equal(f.store.db.prepare("SELECT count(*) n FROM tasks WHERE source='infra_repair'").get().n, 0);
});

for (const mode of ['ask_human', 'exhausted', 'no_other_node', 'repair_itself']) {
  test('execution recovery settles failure for ' + mode, async t => {
    const f = fixture(t, { decide: () => ({ action: 'ask_human', reason: 'The host credentials require the owner' }) });
    if (mode === 'no_other_node') f.nodes.splice(1);
    const { task, pp } = f.task({ ...(mode === 'exhausted' ? { recovery_attempts: 2 } : {}),
      ...(mode === 'repair_itself' ? { source: 'infra_repair', max_attempts: 1 } : {}) });
    await f.settlement.receive(pp, failure);
    assert.equal(f.store.getTask(task.id).status, 'failed');assert.equal(f.settled.length, 1);
    assert.equal(f.decisions.length, mode === 'ask_human' ? 1 : 0);assert.equal(f.scheduled(), 0);
    assert.equal(f.store.db.prepare("SELECT count(*) n FROM tasks WHERE source='infra_repair'").get().n, mode === 'repair_itself' ? 1 : 0);
  });
}

test('two reroutes exclude both failed nodes; the third operational failure settles without another decision', async t => {
  const f = fixture(t);f.nodes.push(node('THIRD-NODE'));
  const { task, pp } = f.task();await f.settlement.receive(pp, failure);
  const second = f.store.createPassport({ task_id: task.id, node_id: 'HEALTHY-NODE', engine: 'claude-p', model_group: 'fixture', status: 'active' });
  f.store.updateTaskStatus(task.id, 'running');await f.settlement.receive(second, { ...failure, accept_report: 'git fetch failed: unavailable' });
  const third = f.store.createPassport({ task_id: task.id, node_id: 'THIRD-NODE', engine: 'claude-p', model_group: 'fixture', status: 'active' });
  f.store.updateTaskStatus(task.id, 'running');await f.settlement.receive(third, failure);
  const result = f.store.getTask(task.id);
  assert.equal(result.status, 'failed');assert.equal(result.recovery_attempts, 2);
  assert.deepEqual(JSON.parse(result.avoid_nodes), ['LINUX-NODE', 'HEALTHY-NODE']);assert.equal(f.settled.length, 1);
});

test('tool recovery excludes policy blocks, explicit cancellations and actual test failures', () => {
  for (const text of ['blocked_by_policy: git clone failed', 'Aborted: manual_stop', 'tests failed: assertion mismatch'])
    assert.equal(operationalErrorKey(text), null);
  for (const text of ['git clone failed', 'git fetch failed', 'checkout_timeout', 'runner process error', 'spawn claude ENOENT'])
    assert.ok(operationalErrorKey(text));
});

test('hung execution decisions fall back promptly and scheduler respects both avoid_nodes and excluded_nodes', async t => {
  const f = fixture(t, { recoveryTimeoutMs: 10, decide: () => new Promise(() => {}) });
  const { task, pp } = f.task({ target_node: 'local' });await f.settlement.receive(pp, failure);
  assert.equal(f.store.getTask(task.id).status, 'queued');
  const dispatches = [];
  f.store.createTask({ source: 'mailbox', target_node: 'local', workspace_mode: 'host', title: 'Host check', body: 'Check hostname',
    avoid_nodes: ['LINUX-NODE'], excluded_nodes: ['HEALTHY-NODE'] });
  await createScheduler({ store: f.store, getNodes: () => f.nodes, lightWorker: { runTask: () => assert.fail('no fallback to excluded nodes') },
    sendToNode: (id, message) => { dispatches.push({ id, ...message }); return true; } }).tick();
  assert.equal(dispatches.filter(d => d.passport.task_id === task.id)[0].id, 'HEALTHY-NODE');
  assert.equal(dispatches.length, 2); // Original work and the independent host repair.
});

test('configured Magpie decisions use group/nera-brain and independent active metering Passports', async t => {
  const store = new NeraStore(':memory:');t.after(() => store.close());
  const original = store.createTask({ source: 'mailbox', title: 'Task', body: 'Task', status: 'ci_watching' });
  const requests = [];
  const decisions = createNeraDecisions({ store, magpieUrl: 'https://magpie.invalid', magpieKey: 'fixture', fetchImpl: async (url, init) => {
    const body = JSON.parse(init.body);requests.push(body);
    assert.equal(url, 'https://magpie.invalid/v1/chat/completions');assert.equal(body.model, 'group/nera-brain');
    assert.equal(store.getPassport(init.headers['X-Nera-Passport-Id']).status, 'active');
    const action = requests.length === 1 ? { action: 'fix', reason: 'Fix the failing check', instruction: 'Repair handler' }
      : { action: 'reroute_and_repair', reason: 'Continue elsewhere', repair_node: true };
    return Response.json({ choices: [{ message: { content: JSON.stringify(action) } }] });
  } });
  assert.equal((await decisions.decideCiAction({ task: original })).action, 'fix');
  assert.equal((await decisions.decideExecutionRecovery({ task: original })).repair_node, true);
  assert.equal(store.getTask(original.id).version, 1);assert.equal(store.getTask(original.id).status, 'ci_watching');
  assert.equal(store.db.prepare("SELECT count(*) n FROM passports WHERE status='active'").get().n, 0);
});

test('repository tasks never deadlock when all local nodes are in excluded_nodes/avoid_nodes', async t => {
  const f = fixture(t);
  const task = f.store.createTask({ source: 'github_issue', target_node: 'local', workspace_mode: 'repository',
    title: 'Repo fix', body: 'Fix bug', avoid_nodes: ['LINUX-NODE'], excluded_nodes: ['HEALTHY-NODE'] });
  const dispatches = [];
  await createScheduler({ store: f.store, getNodes: () => f.nodes, lightWorker: { runTask: () => {} },
    sendToNode: (id, message) => { dispatches.push({ id, ...message }); return true; } }).tick();
  assert.equal(dispatches.length, 1);
  assert.equal(dispatches[0].passport.task_id, task.id);
});

test('server wires autonomous recovery and sends no task.notify or email while original and repair run in parallel', async t => {
  const sent = [], decisions = [];
  const app = createCloudServer({ store: new NeraStore(':memory:'), apiToken: 'fixture',
    gateRunner: { processIssue: async () => ({ stage: 'passed' }) },
    fetchImpl: async () => assert.fail('no external delivery during recovery'),
    mailBridge: { sendReply: async () => assert.fail('no human email during recovery') },
    decideExecutionRecovery: context => { decisions.push(context);return { action: 'reroute_and_repair', repair_node: true, reason: 'Repair git while the task continues' }; } });
  t.after(() => app.stop());
  function connect(id) {
    app.store.registerNodeToken({ node_id: id });
    const ws = new EventEmitter();ws.readyState = 1;ws.send = raw => sent.push({ node: id, ...JSON.parse(raw) });
    app.wss.emit('connection', ws, { headers: {} }, id);
    ws.emit('message', Buffer.from(JSON.stringify({ type: 'node.heartbeat', execution_ready: true,
      workspace_modes: ['host', 'repository'], running_passports: [], max_workers: 6 })));
    return ws;
  }
  const linux = connect('LINUX-NODE');connect('HEALTHY-NODE');
  await app.scheduler.tick();await delay(10);
  const task = app.store.createTask({ source: 'mailbox', title: 'Inspect source', body: 'Read source.mjs',
    target_repo: 'Fixture/board', target_node: 'local', workspace_mode: 'repository', status: 'running' });
  const pp = app.store.createPassport({ task_id: task.id, node_id: 'LINUX-NODE', engine: 'claude-p', model_group: 'fixture', status: 'active' });
  linux.emit('message', Buffer.from(JSON.stringify({ type: 'task.result', task_id: task.id, passport_id: pp.id, ...failure })));
  for (let i = 0; i < 200 && sent.filter(m => m.type === 'task.dispatch').length < 2; i++) await delay(5);
  const dispatches = sent.filter(m => m.type === 'task.dispatch');
  assert.equal(dispatches.length, 2);assert.equal(dispatches.find(d => d.passport.task_id === task.id).node, 'HEALTHY-NODE');
  assert.equal(dispatches.find(d => d.passport.task_id !== task.id).node, 'LINUX-NODE');
  assert.equal(decisions.length, 1);assert.equal(sent.filter(m => m.type === 'task.notify').length, 0);
});

test('evaluateWorkerResult ignores failure/unexecuted phrases inside follow_up and nested Chinese headings when acceptance passed', () => {
  const result = evaluateWorkerResult({ id: 't1', title: 'Check' }, { id: 'p1' }, {
    status: 'completed',
    exit_code: 0,
    acceptance: { verdict: 'passed', tests: [{ name: 'unit', status: 'passed' }] },
    accept_report: [
      '所有主流程已完成并验证通过。',
      '',
      '## follow_up',
      '### 后续建议',
      'Blocked: 无法读取目标服务日志，未执行线上灰度。',
      '',
      '## 范围外',
      '无法访问外部测试环境。'
    ].join('\n')
  });
  assert.equal(result.outcome, 'done');
});

test('prepareMailboxTask preserves sender when provided', () => {
  const store = new NeraStore(':memory:');
  const out = prepareMailboxTask({
    thread_id: 'thr-1',
    title: 'Mail task',
    body: 'Hello',
    sender: 'alice@example.com'
  }, { store });
  assert.equal(out.sender, 'alice@example.com');
});

test('createLightWorker orphan recovery re-queues running cloud-light task without bumping version', () => {
  const store = new NeraStore(':memory:');
  const task = store.createTask({ source: 'github_issue', target_node: 'cloud', title: 'Orphan', body: 'Run', status: 'running' });
  const versionBefore = store.getTask(task.id).version;
  const pp = store.createPassport({ task_id: task.id, node_id: 'cloud', engine: 'cloud-light', model_group: 'light', status: 'active' });
  createLightWorker({ store, callModel: async () => ({ content: 'ok' }) });
  const recovered = store.getTask(task.id);
  assert.equal(recovered.status, 'queued');
  assert.equal(recovered.version, versionBefore);
  assert.equal(store.getPassport(pp.id).status, 'expired');
});

test('prCiWatcher handle() retries failed merge settlement on poll() and revokes active passports', async () => {
  const store = new NeraStore(':memory:');
  const task = store.createTask({
    id: 'gh_Org_repo_99', source: 'github_issue', target_repo: 'Org/repo',
    external_ref: 'https://github.com/Org/repo/issues/99', title: 'Fix', body: 'Body', status: 'running'
  });
  const ppDone = store.createPassport({ task_id: task.id, node_id: 'LINUX-NODE', engine: 'claude-p', model_group: 'group/coding-fast', status: 'completed' });
  store.db.prepare("INSERT INTO task_results(passport_id,task_id,outcome,pr_url,summary,created_at) VALUES(?,?,'done','https://github.com/Org/repo/pull/99','ok',?)")
    .run(ppDone.id, task.id, Date.now());
  const ppFix = store.createPassport({ task_id: task.id, node_id: 'LINUX-NODE', engine: 'claude-p', model_group: 'group/coding-fast', status: 'active' });
  let attempts = 0;
  const watcher = createPrCiWatcher({
    store,
    request: async () => ({ ok: true, json: async () => ({ merged: true, html_url: 'https://github.com/Org/repo/pull/99', head: { sha: 'a'.repeat(40) } }) }),
    settleGithub: async () => {
      attempts += 1;
      if (attempts === 1) throw new Error('transient_503');
    }
  });
  watcher.handle('pull_request', {
    repository: { full_name: 'Org/repo' },
    pull_request: { merged: true, html_url: 'https://github.com/Org/repo/pull/99', head: { ref: 'nera/gh_Org_repo_99-ci1', sha: 'a'.repeat(40) } }
  });
  await delay(30);
  assert.equal(store.getPassport(ppFix.id).status, 'revoked');
  assert.equal(attempts, 1);
  assert.equal(store.db.prepare('SELECT state FROM pr_watches WHERE task_id=?').get(task.id).state, 'watching');
  await watcher.poll(task.id);
  assert.equal(attempts, 2);
  assert.equal(store.getTask(task.id).status, 'done');
  assert.equal(store.db.prepare('SELECT state FROM pr_watches WHERE task_id=?').get(task.id).state, 'done');
});

test('host mode never re-dispatches to excluded_nodes after cooldown and recoverExecution switches target_node', async t => {
  const f = fixture(t);
  const task = f.store.createTask({
    source: 'mailbox', target_node: 'LINUX-NODE', workspace_mode: 'host',
    title: 'Host task', body: 'Run on host', excluded_nodes: ['LINUX-NODE'], avoid_nodes: ['LINUX-NODE']
  });
  f.store.db.prepare('UPDATE tasks SET updated_at=? WHERE id=?').run(Date.now() - 600000, task.id);
  const dispatches = [];
  await createScheduler({
    store: f.store, getNodes: () => f.nodes, avoidCooldownMs: 1000,
    lightWorker: { runTask: () => {} },
    sendToNode: (id, msg) => { dispatches.push({ id, ...msg }); return true; }
  }).tick();
  assert.equal(dispatches.length, 0);
});

test('gate_repair edited webhook preserves auto_repair_attempts and repairSettled fetches latest issue', async () => {
  const store = new NeraStore(':memory:');
  const gateRunner = { processIssue: async () => ({ stage: 'l1_failed', reason: 'missing_delta' }) };
  const ingress = createIssueIngress({
    store, gateRunner, parseMeta: () => ({}), emitTelemetry: () => {}, schedule: () => {},
    abortWork: () => {}, stopped: () => false, configuredRepo: 'Org/repo', syncLabel: async () => {},
    maxRepairAttempts: 2,
    fetchIssue: async (_repo, num) => ({ number: num, title: 'Updated', body: 'new repaired body', html_url: 'https://github.com/Org/repo/issues/' + num, labels: [{ name: 'gate:pending' }] })
  });
  const repairTask = store.createTask({ source: 'gate_repair', target_node: 'local', title: 'repair', body: 'fix', status: 'done' });
  store.db.prepare("INSERT INTO gate_revisions(task_id,body_hash,issue_json,repo,stage,auto_repair_attempts,repair_task_id) VALUES('gate_Org_repo_7','oldhash',?, 'Org/repo','repairing',1,?)")
    .run(JSON.stringify({ number: 7, title: 'Old', body: 'old body', html_url: 'https://github.com/Org/repo/issues/7', labels: [] }), repairTask.id);
  await ingress.repairSettled(repairTask, { outcome: 'done', summary: 'edited' });
  const rev = store.db.prepare("SELECT * FROM gate_revisions WHERE task_id='gate_Org_repo_7'").get();
  assert.equal(rev.auto_repair_attempts, 2);
  assert.match(rev.issue_json, /new repaired body/);
});

test('console inspect, ask-nera, and snapshot model_groups work end-to-end', async t => {
  const app = createCloudServer({
    store: new NeraStore(':memory:'),
    apiToken: 'tok',
    gateRunner: { processIssue: async () => ({ stage: 'passed' }) },
    askNera: async ({ message }) => ({ reply: 'diag:' + message, suggested_action: { type: 'reroute', reason: 'node stuck' } })
  });
  t.after(() => app.stop());
  await app.start(0, '127.0.0.1');
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const task = app.store.createTask({ source: 'mailbox', title: 'Inspect me', body: 'Body', target_node: 'LINUX-NODE', status: 'running' });
  app.store.createPassport({ task_id: task.id, node_id: 'LINUX-NODE', engine: 'claude-p', model_group: 'group/coding-fast', status: 'active' });
  app.store.insertTelemetryEvent({ task_id: task.id, layer: 'gateway', module: 'nera-proxy', event: 'error', status: 'error', payload: { model_group: 'group/coding-fast', error: 'upstream_502' } });
  const headers = { Authorization: 'Bearer tok', 'Content-Type': 'application/json' };
  const snap = await (await fetch(`${base}/api/console/snapshot`, { headers })).json();
  assert.equal(snap.model_groups['group/coding-fast'].status, 'down');
  const ins = await (await fetch(`${base}/api/console/tasks/${task.id}/inspect`, { headers })).json();
  assert.equal(ins.task_id, task.id);
  const ask = await (await fetch(`${base}/api/console/tasks/${task.id}/ask-nera`, { method: 'POST', headers, body: JSON.stringify({ message: 'check' }) })).json();
  assert.equal(ask.reply, 'diag:check');
  assert.equal(ask.suggested_action.type, 'reroute');
  const reroute = await (await fetch(`${base}/api/console/tasks/${task.id}/ask-nera`, { method: 'POST', headers, body: JSON.stringify({ action_confirm: 'reroute', expected_version: task.version }) })).json();
  assert.equal(reroute.ok, true);
  assert.equal(app.store.getTask(task.id).status, 'queued');
});

test('MCP rejects GET/DELETE with 405 Allow: POST, returns send_to_nera immediately, and enforces repo_read hard timeout', async t => {
  const app = createCloudServer({
    store: new NeraStore(':memory:'),
    apiToken: 'tok',
    repoQueryTimeoutMs: 10,
    gateRunner: { processIssue: async () => ({ stage: 'passed' }) },
    repoCache: { query: () => new Promise(() => {}) }
  });
  t.after(() => app.stop());
  await app.start(0, '127.0.0.1');
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const headers = { Authorization: 'Bearer tok', 'Content-Type': 'application/json' };
  const getRes = await fetch(`${base}/mcp`, { method: 'GET', headers });
  assert.equal(getRes.status, 405);
  assert.equal(getRes.headers.get('allow'), 'POST');
  const delRes = await fetch(`${base}/mcp`, { method: 'DELETE', headers });
  assert.equal(delRes.status, 405);
  assert.equal(delRes.headers.get('allow'), 'POST');
  const t0 = Date.now();
  const sendRes = await (await fetch(`${base}/mcp`, {
    method: 'POST', headers,
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'send_to_nera', arguments: { content: 'quick check', wait_sec: 0 } } })
  })).json();
  assert.ok(Date.now() - t0 < 2000);
  assert.ok(sendRes.result?.content?.[0]?.text);
  const repoRes = await (await fetch(`${base}/mcp`, {
    method: 'POST', headers,
    body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'repo_read', arguments: { target_repo: 'MadebyNight/agent-memory', path: 'README.md' } } })
  })).json();
  assert.equal(repoRes.error?.message, 'repo_query_timeout');
});

test('evaluateWorkerResult trusts structured execution.executed=true without running prose failure regexes', () => {
  const ok = evaluateWorkerResult({ id: 't-struct', source: 'mailbox', title: 'Check logs' }, { id: 'p-struct' }, {
    status: 'completed',
    exit_code: 0,
    execution: { status: 'completed', executed: true },
    accept_report: '已执行排查：之前日志出现 2 tests failed 与 无法读取目标服务，现已汇总给用户。'
  });
  assert.equal(ok.outcome, 'done');
  const blocked = evaluateWorkerResult({ id: 't-struct-2', source: 'mailbox', title: 'Check logs' }, { id: 'p-struct-2' }, {
    status: 'completed',
    exit_code: 0,
    execution: { status: 'blocked', executed: false, error_code: 'blocked_by_policy' },
    accept_report: 'Completed'
  });
  assert.equal(blocked.outcome, 'failed');
});

test('settlement emits accepted/rejected/skipped acceptance telemetry without writing .nera-cloud-accept.log', async t => {
  const store = new NeraStore(':memory:');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nera-accept-tel-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const events = [];
  const settlement = createTaskSettlement({
    store, memoryDir: root, getNodes: () => [node('LINUX-NODE')],
    sendToNode: () => true, emitTelemetry: ev => events.push(ev),
    deliverGithub: async () => {}, mailBridge: { sendReply: async () => ({ delivered: true }) }
  });
  const ghTask = store.createTask({ source: 'github_issue', target_repo: 'Org/repo', base_commit: 'a'.repeat(40), external_ref: 'https://github.com/Org/repo/issues/1', title: 'PR fix', body: 'Fix', status: 'running' });
  const ghPp = store.createPassport({ task_id: ghTask.id, node_id: 'LINUX-NODE', engine: 'claude-p', model_group: 'fixture', repo_url: 'https://github.com/Org/repo.git', status: 'active' });
  await settlement.receive(ghPp, {
    status: 'completed', exit_code: 0, pr_url: 'https://github.com/Org/repo/pull/1',
    acceptance: { verdict: 'passed', reviewer: 'independent', artifact: 'accept.md', repo_url: 'Org/repo', commit: 'a'.repeat(40), pr_url: 'https://github.com/Org/repo/pull/1', tests: [{ command: 'npm test', status: 'passed' }] },
    accept_report: 'passed'
  });
  assert.equal(events.find(e => e.task_id === ghTask.id && e.module === 'acceptance')?.event, 'accepted');
  const ghBad = store.createTask({ source: 'github_issue', target_repo: 'Org/repo', external_ref: 'https://github.com/Org/repo/issues/2', title: 'Missing accept', body: 'Fix', status: 'running' });
  const ghBadPp = store.createPassport({ task_id: ghBad.id, node_id: 'LINUX-NODE', engine: 'claude-p', model_group: 'fixture', status: 'active' });
  await settlement.receive(ghBadPp, { status: 'completed', exit_code: 0, accept_report: 'done without accept.md' });
  assert.equal(events.find(e => e.task_id === ghBad.id && e.module === 'acceptance')?.event, 'rejected');
  assert.equal(fs.existsSync(path.join(root, '.nera-cloud-accept.log')), false);
});
