import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { WebSocketServer } from 'ws';
import { NeraStore } from '../cloud/db.mjs';
import { getTaskRepository, resolveTaskContext } from '../cloud/task-context.mjs';
import { resolveTaskExecution } from '../cloud/task-capabilities.mjs';
import { createScheduler, resolveMailboxTarget } from '../cloud/scheduler.mjs';
import { createTaskSettlement } from '../cloud/task-settlement.mjs';
import { createCloudServer } from '../cloud/server.mjs';
import { startPassportRunner } from '../local/runner.mjs';
import { createLocalDaemon } from '../local/daemon.mjs';

const hostRequests = [
  '执行 uptime，并回传原始输出',
  '运行 curl -I https://fixture.invalid/health，回报真实响应',
  '检查线上服务是否健康，执行 systemctl status nera-cloud 和 journalctl -u nera-cloud',
  '读取 /var/log/nera/runtime.log 最新100行',
  '联网检索今天的行业新闻，注明来源',
  '读取 /etc/nera/config.json，检查配置',
  '读取 /workspace/runtime.json 的内容',
  '读取 report.csv 的当前内容',
  '读取 runtime.ndjson 的当前内容',
  '执行 free -m 并回报实际输出',
  '执行 docker build -t fixture . 并回报输出',
  '读取本地文件 /etc/nera/config.json',
  '创建 Docker 镜像并打上 latest 标签'
];

const readyNode = (extra = {}) => ({
  node_id: 'fixture-cloud', node_type: 'cloud-worker', online: true, execution_ready: true,
  last_seen: Date.now(), max_workers: 20, workspace_modes: ['repository', 'host'], ...extra
});

function fixtureStore(t) {
  const store = new NeraStore(':memory:');
  t.after(() => store.close());
  return store;
}

function addTask(store, input = {}) {
  return store.createTask({ source: 'mailbox', title: '执行检查', body: '执行 uptime，并回传原始输出', target_node: 'cloud-worker', ...input });
}

function tempDir(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nera-host-routing-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

async function waitFor(predicate, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('fixture_wait_timeout');
    await delay(10);
  }
}

function makeFakeCli(t, root) {
  const bin = path.join(root, 'fixture-claude');
  fs.writeFileSync(bin, `#!${process.execPath}
import fs from 'node:fs';
import path from 'node:path';
import { execSync, execFileSync } from 'node:child_process';
const input = fs.readFileSync(0, 'utf8');
if (input.includes('fixture-hang')) { setInterval(() => {}, 1000); }
else {
  const settings = JSON.parse(fs.readFileSync(path.join(process.cwd(), '.claude/settings.local.json')));
  const hook = settings.hooks.PostToolUse[0].hooks[0].command;
  execSync(hook, { input: JSON.stringify({ hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_use_id: 'host-fixture' }), env: process.env });
  const output = execFileSync(process.execPath, ['-e', 'process.stdout.write("fixture-shell-output")'], { encoding: 'utf8' });
  process.stdout.write(JSON.stringify({ type: 'result', result: output }) + '\\n');
}
`);
  fs.chmodSync(bin, 0o700);
  return bin;
}

test('host execution capability covers shell, runtime files, network and Docker without Issue false positives', () => {
  for (const body of hostRequests) {
    const execution = resolveTaskExecution({ title: '执行检查', body });
    assert.equal(execution.requires_worker, true, body);
    assert.equal(execution.workspace_mode, 'host', body);
    assert.equal(execution.issue_task, false, body);
    assert.equal(resolveMailboxTarget('cloud', '执行检查', body, []), 'cloud', body);
    assert.equal(resolveMailboxTarget('auto', '执行检查', body, []), 'cloud', body);
  }
  for (const [title, body] of [
    ['翻译', 'Translate hello into Chinese.'],
    ['解释 Shell', '解释 uptime 命令的含义，给一个示例。'],
    ['写作', '写一份新闻简报模板。'],
    ['HTML 知识', '解释 HTML 标签的含义。']
  ]) assert.equal(resolveTaskExecution({ title, body }).requires_worker, false, body);
  for (const body of ['读取 cloud/runtime.ndjson', '查看 docs/manual.pdf 的内容', '读取 src/server 当前实现']) {
    const execution = resolveTaskExecution({ title: '', body });
    assert.equal(execution.requires_worker, true, body);
    assert.equal(execution.workspace_mode, 'repository', body);
  }
  assert.equal(resolveTaskExecution({ title: '', body: '执行 uptime', workspace_mode: 'repository' }).workspace_mode, 'repository');
  assert.equal(resolveTaskExecution({ title: '', body: '读取 config.json', workspace_mode: 'host' }).workspace_mode, 'host');
  for (const body of ['查看这个仓库的所有 Issue', '查看 issue #4，不要修改任何代码或配置', '查看 OtherOrg/widget#4', '在 OtherOrg/widget 新建一个 GitHub Issue']) {
    const execution = resolveTaskExecution({ title: '', body });
    assert.equal(execution.requires_worker, false, body);
    assert.equal(execution.issue_task, true, body);
    assert.equal(resolveMailboxTarget('auto', '', body, []), 'cloud', body);
  }
});

test('cloud and auto host requests stay queued for absent, stale, unready, full or old daemons', async t => {
  const store = fixtureStore(t);
  const tasks = hostRequests.slice(0, 5).map(body => addTask(store, { body, target_node: 'cloud-worker', engine: 'cloud-light', model_group: 'group/nera-brain' }));
  let nodes = [];
  let tokenCalls = 0;
  const dispatched = [];
  const scheduler = createScheduler({ store, getNodes: () => nodes,
    lightWorker: { runTask: async () => assert.fail('host task reached light worker') },
    getGithubToken: async () => { tokenCalls++; throw new Error('no_github_in_fixture'); },
    sendToNode: (id, message) => { dispatched.push({ id, ...message.passport }); return true; }
  });
  for (const unavailable of [[], [readyNode({ online: false })], [readyNode({ last_seen: Date.now() - 60000 })],
    [readyNode({ execution_ready: false })], [readyNode({ active_workers: 20 })],
    [readyNode({ workspace_modes: undefined })], [readyNode({ workspace_modes: ['repository'] })]]) {
    nodes = unavailable;
    await scheduler.tick();
    assert.equal(dispatched.length, 0);
    assert.ok(tasks.every(task => store.getTask(task.id).status === 'queued'));
  }
  nodes = [readyNode()];
  await scheduler.tick();
  assert.equal(tokenCalls, 0);
  assert.equal(dispatched.length, tasks.length);
  assert.ok(dispatched.every(passport => passport.workspace_mode === 'host' && !passport.github_token && !passport.repo_url));
  assert.ok(dispatched.every(passport => passport.engine === 'claude-p' && passport.model_group === 'group/coding-fast'));
  await scheduler.tick();
  assert.equal(dispatched.length, tasks.length);
});

test('old nodes retain repository support and host scheduling preserves grace and capacity', async t => {
  const store = fixtureStore(t);
  let nodes = [readyNode({ workspace_modes: undefined, max_workers: 1 })];
  const repository = addTask(store, { parent_task_id: 'root_triage', target_node: 'auto', body: '读取 OtherOrg/widget 的 README.md 并执行 git log --oneline' });
  const host = addTask(store, { parent_task_id: 'root_triage', target_node: 'auto' });
  const sent = [];
  const scheduler = createScheduler({ store, getNodes: () => nodes, lightWorker: { runTask: async () => assert.fail() },
    sendToNode: (id, message) => { sent.push({ id, ...message.passport }); return true; }
  });
  await scheduler.tick();
  assert.equal(sent.length, 1);
  assert.equal(sent[0].task_id, repository.id);
  assert.equal(sent[0].workspace_mode, 'repository');
  assert.equal(sent[0].repo_url, 'https://github.com/OtherOrg/widget.git');
  store.completePassportIfActive(sent[0].id);
  const now = Date.now();
  nodes = [readyNode({ last_seen: now, max_workers: 1 }), { node_id: 'old-local', online: false, last_seen: now - 1000 }];
  await scheduler.tick();
  assert.equal(store.getTask(host.id).status, 'queued');
  nodes[1].last_seen = now - 60000;
  const secondHost = addTask(store, { parent_task_id: 'root_triage', target_node: 'auto' });
  await scheduler.tick();
  assert.equal(sent.length, 2);
  assert.equal(store.getTask(host.id).status, 'dispatched');
  assert.equal(store.getTask(secondHost.id).status, 'queued');
});

test('same-thread continuation inherits user intent and repository metadata while new topics and other threads do not', async t => {
  const store = fixtureStore(t);
  const prior = addTask(store, { thread_id: 'fixture-thread', body: '读取 OtherOrg/widget 的 README.md 并检查运行环境', target_repo: 'OtherOrg/widget', base_branch: 'release/fixture', base_commit: 'fixture-base', status: 'done' });
  store.createMailboxMessage({ thread_id: prior.thread_id, direction: 'inbound', channel: 'fixture', sender: 'user', content: prior.body, task_id: prior.id });
  store.createMailboxMessage({ thread_id: prior.thread_id, direction: 'outbound', channel: 'fixture', sender: 'nera', content: '需要使用文件系统与 Shell 查看，请确认继续。', task_id: prior.id });
  const follow = addTask(store, { thread_id: prior.thread_id, title: '继续处理', body: '继续，按刚才的步骤执行并回传结果。' });
  const intent = resolveTaskExecution(follow, { store });
  assert.equal(intent.requires_worker, true);
  assert.equal(intent.workspace_mode, 'repository');
  assert.equal(intent.inherited_from, prior.id);
  assert.equal(intent.repository.repo, 'OtherOrg/widget');
  assert.equal(intent.repository.base_branch, 'release/fixture');
  assert.equal(intent.repository.base_commit, 'fixture-base');
  assert.equal(resolveMailboxTarget('cloud', follow.title, follow.body, [], { task: follow, store }), 'cloud');
  const freshFollow = { thread_id: prior.thread_id, title: follow.title, body: follow.body };
  assert.equal(resolveTaskContext(freshFollow, { store }).task.target_repo, 'OtherOrg/widget');
  const overridden = resolveTaskExecution({ ...follow, target_repo: 'Another/repository', base_branch: 'new-base' }, { store });
  assert.equal(overridden.repository.repo, 'Another/repository');
  assert.equal(overridden.repository.base_branch, 'new-base');
  assert.equal(overridden.repository.base_commit, null);
  assert.equal(resolveTaskExecution({ ...follow, base_branch: 'release/changed' }, { store }).repository.base_commit, null);
  for (const request of [
    { ...follow, title: '新的问题', body: '另外一个任务：翻译 hello。' },
    { ...follow, title: '翻译', body: 'Translate hello.' },
    { ...follow, thread_id: 'another-thread' }
  ]) {
    const result = resolveTaskExecution(request, { store });
    assert.equal(result.requires_worker, false);
    assert.equal(result.task.target_repo, null);
  }
  let lightCalls = 0;
  const scheduler = createScheduler({ store, getNodes: () => [], lightWorker: { runTask: async () => { lightCalls++; } }, sendToNode: () => assert.fail() });
  await scheduler.tick();
  assert.equal(lightCalls, 0);
  const sent = [];
  const online = createScheduler({ store, getNodes: () => [readyNode()], lightWorker: { runTask: async () => assert.fail() },
    sendToNode: (_id, message) => { sent.push(message.passport); return true; }
  });
  await online.tick();
  assert.equal(sent.length, 1);
  assert.equal(sent[0].base_branch, 'release/fixture');
  assert.equal(sent[0].base_commit, 'fixture-base');
  assert.equal(sent[0].repo_url, 'https://github.com/OtherOrg/widget.git');
  assert.match(sent[0].prompt, /README.md/);
});

test('Issue continuations keep the prior Issue object in the light execution intent', async t => {
  const store = fixtureStore(t);
  addTask(store, { thread_id: 'issue-thread', title: '查看 Issue', body: '查看 OtherOrg/widget#4 的所有评论', target_repo: 'OtherOrg/widget', status: 'done' });
  const follow = addTask(store, { thread_id: 'issue-thread', title: '继续', body: '继续，按刚才步骤执行。', target_node: 'cloud' });
  const execution = resolveTaskExecution(follow, { store });
  assert.equal(execution.issue_task, true);
  const calls = [];
  const scheduler = createScheduler({ store, getNodes: () => [], lightWorker: { runTask: async task => { calls.push(task); } }, sendToNode: () => assert.fail() });
  await scheduler.tick();
  assert.equal(calls.length, 1);
  assert.match(calls[0].body, /OtherOrg\/widget#4/);
  assert.equal(calls[0].target_repo, 'OtherOrg/widget');
});

test('repository resolver honors explicit fields, metadata, arbitrary owners, titles and avoids source paths', () => {
  const baseline = getTaskRepository({ title: '', body: '' }).repo;
  for (const task of [
    { title: '', body: '读取 OtherOrg/widget 的 README.md' },
    { title: '读取 OtherOrg/widget', body: '读取 README.md 并运行 git log' },
    { title: '', body: '读取 https://github.com/OtherOrg/widget 的 README.md' },
    { title: '查看 OtherOrg/widget#4', body: '' }
  ]) assert.equal(getTaskRepository(task).repo, 'OtherOrg/widget');
  for (const body of ['读取 cloud/scheduler.mjs', '读取 src/server', '读取 /var/log/nera/runtime.log', '以分支 release/fixture 执行。', 'branch release/fixture']) {
    assert.equal(getTaskRepository({ title: '', body }).repo, baseline, body);
  }
  const body = '<!-- nera-meta\ntarget_repo: Meta/repository\nbase_branch: release/meta\nbase_commit: meta-commit\n-->\n读取 OtherOrg/widget';
  assert.deepEqual(getTaskRepository({ target_repo: 'Explicit/repository', base_branch: 'release/explicit', base_commit: 'explicit-commit', title: '', body }), {
    repo: 'Explicit/repository', repo_url: 'https://github.com/Explicit/repository.git', base_branch: 'release/explicit', base_commit: 'explicit-commit'
  });
  assert.equal(getTaskRepository({ title: '', body }).repo, 'Meta/repository');
  assert.equal(getTaskRepository({ title: '', body }).base_branch, 'release/meta');
  assert.equal(getTaskRepository({ title: '', body }).base_commit, 'meta-commit');
});

test('offline plain text and supported Issue tasks still use light execution', async t => {
  const store = fixtureStore(t);
  const plain = addTask(store, { title: '翻译', body: 'Translate hello.', target_node: 'auto' });
  const issue = addTask(store, { title: '查看 #4', body: '查看 OtherOrg/widget#4 正文', target_node: 'cloud' });
  const calls = [];
  const scheduler = createScheduler({ store, getNodes: () => [], lightWorker: { runTask: async task => { calls.push(task.id); } }, sendToNode: () => assert.fail() });
  await scheduler.tick();
  assert.deepEqual(new Set(calls), new Set([plain.id, issue.id]));
});

test('hung credentials have a scheduler deadline, do not delay host dispatch and release later ticks', async t => {
  const store = fixtureStore(t);
  const repository = addTask(store, { body: '读取 OtherOrg/widget 的 README.md', priority: 0 });
  const host = addTask(store);
  let credentialSignal;
  const sent = [];
  const events = [];
  const scheduler = createScheduler({ store, getNodes: () => [readyNode()], githubTokenTimeoutMs: 40,
    lightWorker: { runTask: async () => assert.fail() }, emitTelemetry: event => events.push(event),
    getGithubToken: (_repo, { signal }) => { credentialSignal = signal; return new Promise(() => {}); },
    sendToNode: (_id, message) => { sent.push(message.passport); return true; }
  });
  const tick = scheduler.tick();
  await delay(10);
  assert.ok(sent.some(passport => passport.task_id === host.id));
  assert.equal(store.getTask(repository.id).status, 'queued');
  await tick;
  assert.equal(credentialSignal.aborted, true);
  assert.ok(events.some(event => event.event === 'github_credential_timeout'));
  assert.equal(sent.length, 2);
  const next = addTask(store);
  await scheduler.tick();
  assert.ok(sent.some(passport => passport.task_id === next.id));
  await scheduler.tick();
  assert.equal(sent.length, 3);
});

test('credential wait rechecks task revision, cancellation and node capability without leaking passports', async t => {
  for (const change of ['cancel', 'edit', 'offline', 'host-capability']) {
    const store = fixtureStore(t);
    const task = addTask(store, { body: '读取 OtherOrg/widget 的 README.md' });
    let node = readyNode();
    let release;
    const scheduler = createScheduler({ store, getNodes: () => [node], lightWorker: { runTask: async () => assert.fail() },
      getGithubToken: () => new Promise(resolve => { release = resolve; }), sendToNode: () => assert.fail('stale task or node dispatched')
    });
    const tick = scheduler.tick();
    await waitFor(() => release);
    if (change === 'cancel') store.updateTaskStatus(task.id, 'cancelled');
    if (change === 'edit') store.db.prepare('UPDATE tasks SET version=version+1 WHERE id=?').run(task.id);
    if (change === 'offline') node = { ...node, online: false };
    if (change === 'host-capability') node = { ...node, workspace_modes: ['host'] };
    release('fixture-token');
    await tick;
    assert.equal(store.countActivePassportsForNode(node.node_id), 0, change);
  }
});

test('real host runner keeps onStarted, telemetry hooks and actual fake CLI output without git or GitHub', async t => {
  const root = tempDir(t);
  const store = fixtureStore(t);
  const task = addTask(store, { id: 'host-task', thread_id: 'host-thread' });
  const passport = store.createPassport({ id: 'host-fake-cli', task_id: task.id, node_id: 'host-node', engine: 'claude-p', model_group: 'group/fixture', max_duration_sec: 5 });
  store.updateTaskStatus(task.id, 'dispatched');
  store.createMailboxMessage({ task_id: task.id, thread_id: task.thread_id, direction: 'inbound', channel: 'fixture', sender: 'user', content: task.body });
  const acknowledgements = [];
  const deliveryEvents = [];
  const memoryDir = path.join(root, 'memory');
  fs.mkdirSync(memoryDir);
  const settlement = createTaskSettlement({ store, memoryDir, stopped: () => false,
    sendToNode: (_id, message) => { acknowledgements.push(message); return true; },
    emitTelemetry: event => deliveryEvents.push(event), deliverGithub: async () => assert.fail('host result requested GitHub delivery')
  });
  const bin = makeFakeCli(t, root);
  const telemetry = [];
  const server = http.createServer((request, response) => {
    const chunks = [];
    request.on('data', chunk => chunks.push(chunk));
    request.on('end', () => { telemetry.push(JSON.parse(Buffer.concat(chunks))); response.end('{}'); });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  let started;
  const runner = startPassportRunner({ id: 'host-fake-cli', task_id: 'host-task', workspace_mode: 'host', model_group: 'group/fixture', prompt: 'fixture-check', max_duration_sec: 5 }, {
    workspaceRoot: root, claudeBin: bin, cloudUrl: `http://127.0.0.1:${server.address().port}`, onStarted: info => { started = info; },
    spawnSyncImpl: () => assert.fail('host runner invoked git'), fetchImpl: () => assert.fail('host runner requested a GitHub token')
  });
  const result = await runner.promise;
  assert.equal(result.status, 'completed', result.accept_report);
  assert.equal(result.accept_report, 'fixture-shell-output');
  assert.deepEqual(started, { workspace_mode: 'host' });
  assert.equal(telemetry.length, 1);
  assert.equal(telemetry[0].module, 'claude-Bash');
  assert.equal(telemetry[0].passport_id, 'host-fake-cli');
  assert.equal(runner.cleanup(), true);
  assert.equal(runner.getCleanupRecord(), null);
  assert.equal(fs.existsSync(path.join(root, '.nera-repos')), false);
  await settlement.receive(passport, result);
  assert.equal(store.getTask(task.id).status, 'done');
  assert.equal(store.getPassport(passport.id).status, 'completed');
  assert.equal(acknowledgements.length, 1);
  assert.equal(acknowledgements[0].type, 'task.result.ack');
  const outbound = store.db.prepare("SELECT content FROM mailbox_messages WHERE task_id=? AND direction='outbound'").all(task.id);
  assert.deepEqual(outbound.map(message => message.content), ['fixture-shell-output']);
  assert.ok(deliveryEvents.findIndex(event => event.layer === 'execution') < deliveryEvents.findIndex(event => event.module === 'mailbox-inbox'));
});

test('real host runner abort kills fake CLI and settles its result', async t => {
  const root = tempDir(t);
  let started = false;
  const runner = startPassportRunner({ id: 'host-abort', task_id: 'host-task', workspace_mode: 'host', prompt: 'fixture-hang', max_duration_sec: 5 }, {
    workspaceRoot: root, claudeBin: makeFakeCli(t, root), onStarted: () => { started = true; },
    spawnSyncImpl: () => assert.fail('host abort invoked git')
  });
  await waitFor(() => started && runner.getChild()?.pid);
  runner.abort('fixture-cancel');
  const result = await runner.promise;
  assert.equal(result.status, 'failed');
  assert.equal(result.exit_code, 137);
  assert.match(result.accept_report, /Aborted: fixture-cancel/);
});

test('daemon advertises explicit modes and closes host started/result/ack lifecycle once', async t => {
  const root = tempDir(t);
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(wss, 'listening');
  const messages = [];
  let sent = false;
  wss.on('connection', socket => {
    socket.on('message', raw => {
      const message = JSON.parse(raw);
      messages.push(message);
      if (message.type === 'node.heartbeat' && !sent) {
        sent = true;
        const dispatch = JSON.stringify({ type: 'task.dispatch', passport: { id: 'daemon-host', task_id: 'daemon-task', workspace_mode: 'host', model_group: 'group/fixture', prompt: 'fixture-check' } });
        socket.send(dispatch); socket.send(dispatch);
      }
      if (message.type === 'task.result') socket.send(JSON.stringify({ type: 'task.result.ack', passport_id: message.passport_id, cleanup: true }));
    });
  });
  // Keep the real runner, replacing only the external CLI and its outbound telemetry endpoint.
  const hooks = http.createServer((request, response) => { request.resume(); response.end('{}'); });
  hooks.listen(0, '127.0.0.1'); await once(hooks, 'listening');
  const daemon = createLocalDaemon({ nodeId: 'host-fixture', workDir: root, cloudWsUrl: `ws://127.0.0.1:${wss.address().port}/ws/node`, heartbeatIntervalMs: 30, idleDetector: async () => 0,
    capabilityProbe: async () => ({ execution_ready: true, missing_tools: [] }),
    runnerOptions: { claudeBin: makeFakeCli(t, root), cloudUrl: `http://127.0.0.1:${hooks.address().port}`,
      spawnSyncImpl: () => assert.fail('daemon host invoked git'), fetchImpl: () => assert.fail('daemon host acquired credentials') }
  });
  t.after(async () => {
    daemon.stop(); for (const socket of wss.clients) socket.terminate();
    hooks.closeAllConnections(); await Promise.all([new Promise(resolve => wss.close(resolve)), new Promise(resolve => hooks.close(resolve))]);
  });
  daemon.start();
  await waitFor(() => messages.some(message => message.type === 'task.result') && daemon.getPendingOutboxCount() === 0);
  assert.deepEqual(messages.find(message => message.type === 'node.heartbeat').workspace_modes, ['repository', 'host']);
  assert.equal(messages.filter(message => message.type === 'task.started').length, 1);
  assert.equal(messages.filter(message => message.type === 'task.result').length, 1);
  assert.equal(messages.find(message => message.type === 'task.result').accept_report, 'fixture-shell-output');
  assert.equal(daemon.getActiveCount(), 0);
});

test('real MCP ingress to host daemon and fake CLI settles through hooks, mailbox and durable ACK without GitHub', async t => {
  const root = tempDir(t);
  const memoryDir = path.join(root, 'memory');
  fs.mkdirSync(memoryDir);
  const bin = makeFakeCli(t, root);
  const upstreamCalls = [];
  const server = createCloudServer({ dbPath: path.join(root, 'cloud.db'), memoryDir, apiToken: 'host-control', schedulerIntervalMs: 60000,
    fetchImpl: async url => { upstreamCalls.push(url); throw new Error('unexpected_external_request'); },
    lightWorkerHandler: async () => assert.fail('host task reached the light model')
  });
  const { port } = await server.start(0, '127.0.0.1');
  const registration = server.store.registerNodeToken({ node_id: 'host-integration' });
  const started = [];
  const daemon = createLocalDaemon({ cloudWsUrl: `ws://127.0.0.1:${port}/ws/node`, nodeId: registration.node_id, nodeType: 'cloud-worker', nodeSecret: registration.token,
    workDir: path.join(root, 'host'), idleDetector: async () => 0, heartbeatIntervalMs: 60000,
    runnerFactory: (passport, options) => startPassportRunner(passport, { ...options, claudeBin: bin, apiToken: registration.token,
      onStarted: info => { started.push({ passport_id: passport.id, ...info }); options.onStarted(info); },
      spawnSyncImpl: () => assert.fail('integrated host runner invoked git'),
      fetchImpl: async url => { upstreamCalls.push(url); throw new Error('unexpected_runner_github_request'); }
    })
  });
  t.after(async () => { daemon.stop(); await server.stop(); });
  daemon.start();
  await waitFor(() => server.getNodesSnapshot().some(node => node.node_id === registration.node_id && node.workspace_modes?.includes('host')));
  for (const target of [registration.node_id, 'cloud-worker']) {
    const response = await fetch(`http://127.0.0.1:${port}/mcp`, { method: 'POST', headers: { Authorization: 'Bearer host-control', 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: target, method: 'tools/call', params: { name: 'send_to_nera', arguments: {
        target_node: target, subject: '执行主机检查', content: '执行 uptime，并回传原始输出'
      } } })
    });
    const envelope = await response.json();
    const receipt = JSON.parse(envelope.result.content[0].text);
    assert.equal(receipt.workspace_mode, 'host');
    await waitFor(() => server.store.getTask(receipt.task_id)?.status === 'done' && daemon.getPendingOutboxCount() === 0);
    const trace = server.store.getTaskTrace(receipt.task_id);
    assert.equal(trace.passport.node_id, registration.node_id);
    assert.equal(trace.passport.workspace_mode, 'host');
    assert.equal(trace.passport.repo_url, null);
    assert.equal(trace.passport.status, 'completed');
    assert.ok(trace.events.some(event => event.module === 'claude-Bash' && event.event === 'tool_call'));
    assert.ok(trace.events.some(event => event.module === 'mailbox-inbox' && event.layer === 'delivery'));
    assert.equal(server.store.db.prepare("SELECT content FROM mailbox_messages WHERE task_id=? AND direction='outbound'").get(receipt.task_id).content, 'fixture-shell-output');
  }
  assert.equal(started.length, 2);
  assert.ok(started.every(info => info.workspace_mode === 'host'));
  assert.deepEqual(upstreamCalls, []);
  assert.equal(fs.existsSync(path.join(root, 'host', '.nera-repos')), false);
});
