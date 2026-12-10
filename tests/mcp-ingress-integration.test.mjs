import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { Readable } from 'node:stream';
import { setTimeout as wait } from 'node:timers/promises';
import WebSocket from 'ws';
import { createCloudServer } from '../cloud/server.mjs';
import { NeraStore } from '../cloud/db.mjs';

const headers = { authorization: 'Bearer fixture-token', 'content-type': 'application/json' };

function fixture(t, options = {}) {
  const store = new NeraStore(':memory:');
  const app = createCloudServer({ store, apiToken: 'fixture-token', nodeSecret: 'fixture-node',
    schedulerIntervalMs: 60000, fetchImpl: async () => assert.fail('Unexpected outbound request'),
    gateRunner: { processIssue: async () => ({ stage: 'passed' }), pollPending: async () => [] },
    lightWorkerHandler: async () => 'fixture final answer', ...options });
  t.after(() => app.stop());
  return app;
}

async function request(app, route, body) {
  const req = Readable.from(body == null ? [] : [Buffer.from(JSON.stringify(body))]);
  Object.assign(req, { method: body == null ? 'GET' : 'POST', url: route,
    headers: { ...headers, host: 'fixture.invalid' } });
  let text;
  const res = { headersSent: false, writableEnded: false,
    writeHead(status) { this.status = status; this.headersSent = true; },
    end(data) { text = data; this.writableEnded = true; } };
  await app.server.listeners('request')[0](req, res);
  return { status: res.status, data: text ? JSON.parse(text) : null };
}

function rpc(name, args) {
  return { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } };
}

function receipt(response) { return JSON.parse(response.data.result.content[0].text); }

async function until(predicate) {
  for (let attempt = 0; attempt < 200; attempt++) {
    if (predicate()) return;
    await wait(5);
  }
  assert.fail('Timed out waiting for fixture state');
}

test('MCP and mailbox ingress preserve explicit repository options and continuation context', async t => {
  const app = fixture(t);
  const first = receipt(await request(app, '/mcp', rpc('send_to_nera', {
    thread_id: 'repository-thread', subject: '只读检查', target_node: 'cloud',
    target_repo: 'https://github.com/OtherOrg/widget.git', base_branch: 'release/fixture',
    base_commit: 'a'.repeat(40), content: '读取 README.md 并检查实际实现。'
  })));
  assert.equal(first.status, 'queued');
  assert.equal(first.assigned_node, 'cloud');
  assert.equal(first.workspace_mode, 'repository');
  const task = app.store.getTask(first.task_id);
  assert.equal(task.target_repo, 'OtherOrg/widget');
  assert.equal(task.base_branch, 'release/fixture');
  assert.equal(task.base_commit, 'a'.repeat(40));
  app.store.updateTaskStatus(task.id, 'done');

  const follow = (await request(app, '/api/mailbox/send', {
    thread_id: task.thread_id, target_node: 'cloud', subject: '继续检查',
    content: '继续，按刚才步骤执行并回传真实结果。'
  })).data;
  const inherited = app.store.getTask(follow.task_id);
  assert.equal(inherited.target_node, 'cloud');
  assert.equal(inherited.target_repo, 'OtherOrg/widget');
  assert.equal(inherited.base_branch, 'release/fixture');
  assert.equal(inherited.base_commit, 'a'.repeat(40));
  assert.equal(inherited.workspace_mode, null);

  const changed = receipt(await request(app, '/mcp', rpc('send_to_nera', {
    thread_id: task.thread_id, target_node: 'cloud', target_repo: 'Another/repository',
    base_branch: 'new-branch', content: '继续在这个仓库读取 README.md。'
  })));
  const replacement = app.store.getTask(changed.task_id);
  assert.equal(replacement.target_repo, 'Another/repository');
  assert.equal(replacement.base_branch, 'new-branch');
  assert.equal(replacement.base_commit, null);
});

test('ingress queues host tools without a capable node and publishes optional repository fields', async t => {
  const app = fixture(t);
  const result = receipt(await request(app, '/mcp', rpc('send_to_nera', {
    subject: '服务检查', target_node: 'cloud', content: '执行 uptime 并回报真实输出。'
  })));
  assert.equal(result.status, 'queued');
  assert.equal(result.assigned_node, 'cloud');
  assert.equal(result.workspace_mode, 'host');
  assert.equal(app.store.getTask(result.task_id).workspace_mode, null);
  assert.equal(app.store.getTask(result.task_id).target_repo, null);
  assert.equal(app.store.db.prepare('SELECT count(*) AS n FROM passports').get().n, 0);

  for (const options of [{ target_repo: 123 }, { target_repo: 'not-a-repository' }, { workspace_mode: 'other' }]) {
    const invalid = await request(app, '/mcp', rpc('send_to_nera', { content: 'fixture', ...options }));
    assert.equal(invalid.data.error.code, -32602);
    assert.equal((await request(app, '/api/mailbox/send', { content: 'fixture', ...options })).status, 400);
  }
  const tools = await request(app, '/mcp', { jsonrpc: '2.0', id: 2, method: 'tools/list' });
  const fields = tools.data.result.tools.find(tool => tool.name === 'send_to_nera').inputSchema.properties;
  for (const name of ['target_repo', 'base_branch', 'base_commit', 'workspace_mode']) assert.ok(fields[name]);
});

test('host capability travels through actual node heartbeat, dispatch and persisted passport', async t => {
  const app = fixture(t);
  const { port } = await app.start(0);
  const socket = new WebSocket('ws://127.0.0.1:' + port + '/ws/node', {
    headers: { authorization: 'Bearer fixture-node', 'x-node-id': 'HOST-CLOUD', 'x-node-type': 'cloud-worker' }
  });
  t.after(() => socket.terminate());
  const messages = [];
  socket.on('message', data => messages.push(JSON.parse(data)));
  await once(socket, 'open');
  const heartbeat = workspace_modes => socket.send(JSON.stringify({ type: 'node.heartbeat',
    execution_ready: true, active_workers: 0, max_workers: 1, running_passports: [], workspace_modes }));
  heartbeat(undefined);
  await until(() => app.getNodesSnapshot().some(node => node.node_id === 'HOST-CLOUD' && node.execution_ready));
  assert.deepEqual(app.getNodesSnapshot().find(node => node.node_id === 'HOST-CLOUD').workspace_modes, ['repository']);
  const created = await fetch('http://127.0.0.1:' + port + '/api/mailbox/send', {
    method: 'POST', headers, body: JSON.stringify({ target_node: 'cloud-worker', content: '执行 uptime 并回报真实输出。' })
  }).then(response => response.json());
  assert.equal(created.status, 'queued');
  assert.equal(messages.filter(message => message.type === 'task.dispatch').length, 0);
  heartbeat(['repository', 'host']);
  await until(() => messages.some(message => message.type === 'task.dispatch'));
  const dispatched = messages.find(message => message.type === 'task.dispatch').passport;
  assert.equal(dispatched.task_id, created.task_id);
  assert.equal(dispatched.workspace_mode, 'host');
  assert.equal(dispatched.repo_url, undefined);
  assert.equal(dispatched.github_token, undefined);
  assert.equal(app.store.getPassport(dispatched.id).workspace_mode, 'host');
  assert.equal(app.store.getTask(created.task_id).workspace_mode, null);
  assert.deepEqual(app.getNodesSnapshot().find(node => node.node_id === 'HOST-CLOUD').workspace_modes, ['repository', 'host']);
  await app.scheduler.tick();
  assert.equal(messages.filter(message => message.type === 'task.dispatch').length, 1);
});

test('a pure-text predecessor does not pin a later host request to repository checkout', async t => {
  const app = fixture(t);
  const first = receipt(await request(app, '/mcp', rpc('send_to_nera', {
    thread_id: 'text-to-host-thread', subject: '解释命令', target_node: 'cloud',
    content: '解释 uptime 命令的含义，给一个示例。'
  })));
  await until(() => app.store.getTask(first.task_id).status === 'done');
  assert.equal(app.store.getTask(first.task_id).workspace_mode, null);
  const second = receipt(await request(app, '/mcp', rpc('send_to_nera', {
    thread_id: first.thread_id, target_node: 'cloud', content: '继续，执行 uptime 并回报真实输出。'
  })));
  assert.equal(second.assigned_node, 'cloud');
  assert.equal(second.workspace_mode, 'host');
  assert.equal(app.store.getTask(second.task_id).workspace_mode, null);

  const explicit = receipt(await request(app, '/mcp', rpc('send_to_nera', {
    target_node: 'cloud', target_repo: 'OtherOrg/widget', workspace_mode: 'repository',
    content: '执行 uptime 并回报真实输出。'
  })));
  assert.equal(app.store.getTask(explicit.task_id).workspace_mode, 'repository');
  assert.equal(explicit.workspace_mode, 'repository');
});

test('MCP Issue follow-ups execute through the real cloud chain and remain readable until ACK', async t => {
  const previous = process.env.GITHUB_TOKEN;
  process.env.GITHUB_TOKEN = 'fixture-github-token';
  t.after(() => {
    if (previous === undefined) delete process.env.GITHUB_TOKEN;
    else process.env.GITHUB_TOKEN = previous;
  });
  const modelPrompts = [], githubRequests = [];
  const app = fixture(t, {
    lightWorkerHandler: null,
    fetchImpl: async (url, options = {}) => {
      if (String(url).endsWith('/v1/chat/completions')) {
        const request = JSON.parse(options.body);
        modelPrompts.push(request.messages);
        return Response.json({ choices: [{ finish_reason: 'stop', message: {
          content: JSON.stringify([{ action: 'get_issue', issue_number: 4 }])
        } }] });
      }
      githubRequests.push({ url: String(url), method: options.method || 'GET' });
      assert.equal(String(url), 'https://api.github.com/repos/OtherOrg/widget/issues/4');
      return Response.json({ number: 4, html_url: 'https://github.com/OtherOrg/widget/issues/4',
        title: 'fixture issue', body: 'fixture full body', state: 'open', labels: [], assignees: [] });
    }
  });
  const first = receipt(await request(app, '/mcp', rpc('send_to_nera', {
    thread_id: 'issue-live-chain-fixture', target_node: 'cloud', target_repo: 'OtherOrg/widget',
    subject: '查询 Issue', content: '查看 #4 的完整正文。'
  })));
  await until(() => app.store.getTask(first.task_id).status === 'done');
  const follow = receipt(await request(app, '/mcp', rpc('send_to_nera', {
    thread_id: first.thread_id, target_node: 'cloud', subject: '继续查询',
    content: '继续，按刚才步骤执行。'
  })));
  await until(() => app.store.getTask(follow.task_id).status === 'done');
  assert.equal(app.store.getTask(follow.task_id).target_repo, 'OtherOrg/widget');
  assert.equal(modelPrompts.length, 2);
  assert.ok(modelPrompts.every(messages => messages[0].content.includes('OtherOrg/widget')));
  assert.ok(modelPrompts[1].some(message => message.content.includes('查看 #4 的完整正文')));
  assert.equal(githubRequests.length, 2);
  assert.ok(githubRequests.every(call => call.method === 'GET'));

  const readInbox = async () => receipt(await request(app, '/mcp', rpc('check_nera_inbox', { thread_id: first.thread_id })));
  const replies = (await readInbox()).messages;
  assert.equal(replies.length, 2);
  assert.deepEqual(new Set(replies.map(message => message.task_id)), new Set([first.task_id, follow.task_id]));
  assert.ok(replies.every(message => message.thread_id === first.thread_id && message.content.includes('fixture full body')));
  assert.deepEqual((await readInbox()).messages.map(message => message.id), replies.map(message => message.id));
  const ack = receipt(await request(app, '/mcp', rpc('ack_nera_inbox', {
    thread_id: first.thread_id, message_ids: replies.map(message => message.id)
  })));
  assert.deepEqual(ack.acknowledged_ids, replies.map(message => message.id));
  assert.deepEqual((await readInbox()).messages, []);
});

test('MCP exposes and executes validate_openspec without spawning workers', async t => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nera-mcp-openspec-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const fakeBin = path.join(tmpDir, process.platform === 'win32' ? 'openspec.cmd' : 'openspec.mjs');
  const script = `#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
const changeId = process.argv[3];
const specsDir = path.join(process.cwd(), 'openspec', 'changes', changeId, 'specs');
const files = fs.readdirSync(specsDir).map(m => fs.readFileSync(path.join(specsDir, m, 'spec.md'), 'utf8'));
const bad = [];
for (const content of files) {
  if (/^##\\s+MODIFIED\\s+Requirements/m.test(content)) bad.push('ℹ [INFO] target spec does not exist; MODIFIED operations require an existing spec.');
  if (!/^####\\s+Scenario:/m.test(content)) bad.push('✗ [ERROR] Each requirement MUST include at least one #### Scenario: block');
}
if (bad.length) { console.error(bad.join('\\n')); process.exit(1); }
console.log('Change ' + changeId + ' is valid');
`;
  fs.writeFileSync(fakeBin, script, { mode: 0o755 });
  const app = fixture(t, { openspecBin: fakeBin });

  const listRes = await request(app, '/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/list' });
  const toolNames = listRes.data.result.tools.map(tool => tool.name);
  assert.ok(toolNames.includes('validate_openspec'));
  assert.ok(toolNames.includes('upsert_task_issue'));

  const validBody = [
    '<!-- nera-meta',
    'target_repo: MadebyNight/agent-memory',
    'base_branch: main',
    '-->',
    '## Proposal',
    'Valid proposal.',
    '## Spec Delta: brain-loop',
    '## ADDED Requirements',
    '### Requirement: Brain Loop',
    'Brain loop behavior.',
    '#### Scenario: Basic',
    '- **WHEN** triggered',
    '- **THEN** succeeds'
  ].join('\n');
  const okRes = receipt(await request(app, '/mcp', rpc('validate_openspec', { issue_number: 17, body: validBody })));
  assert.equal(okRes.ok, true);
  assert.equal(okRes.stage, 'l1_passed');
  assert.equal(okRes.parsed_meta.change_id, 'issue-17');

  const badBody = validBody.replace('## ADDED Requirements', '## MODIFIED Requirements').replace(/#### Scenario:[\s\S]*/, '');
  const errRes = receipt(await request(app, '/mcp', rpc('validate_openspec', { issue_number: 17, body: badBody })));
  assert.equal(errRes.ok, false);
  assert.equal(errRes.stage, 'l1_failed');
  assert.ok(errRes.errors.length >= 1);
  assert.equal(app.store.db.prepare('SELECT count(*) AS n FROM tasks').get().n, 0);
  assert.equal(app.store.db.prepare('SELECT count(*) AS n FROM passports').get().n, 0);
});

test('MCP upsert_task_issue creates and updates Issues with label sync using mocked GitHub API', async t => {
  const prevToken = process.env.GITHUB_TOKEN;
  process.env.GITHUB_TOKEN = 'fixture-gh-token';
  t.after(() => { if (prevToken === undefined) delete process.env.GITHUB_TOKEN; else process.env.GITHUB_TOKEN = prevToken; });

  const calls = [];
  const app = fixture(t, {
    fetchImpl: async (url, init = {}) => {
      calls.push({ url: String(url), method: init.method || 'GET', body: init.body ? JSON.parse(init.body) : null });
      if (String(url) === 'https://api.github.com/repos/MadebyNight/nera-tasks/issues' && init.method === 'POST') {
        return Response.json({ number: 99, html_url: 'https://github.com/MadebyNight/nera-tasks/issues/99', labels: (JSON.parse(init.body).labels || []).map(name => ({ name })) });
      }
      if (String(url) === 'https://api.github.com/repos/MadebyNight/nera-tasks/issues/17' && (!init.method || init.method === 'GET')) {
        return Response.json({ number: 17, labels: [{ name: 'gate:needs-fix' }, { name: '自身迭代' }] });
      }
      if (String(url) === 'https://api.github.com/repos/MadebyNight/nera-tasks/issues/17' && init.method === 'PATCH') {
        return Response.json({ number: 17, html_url: 'https://github.com/MadebyNight/nera-tasks/issues/17', labels: (JSON.parse(init.body).labels || []).map(name => ({ name })) });
      }
      throw new Error(`Unexpected fetch: ${init.method || 'GET'} ${url}`);
    }
  });

  const created = receipt(await request(app, '/mcp', rpc('upsert_task_issue', {
    title: 'New Spec', body: 'Body content', labels: ['gate:pending']
  })));
  assert.equal(created.issue_number, 99);
  assert.deepEqual(created.labels, ['gate:pending']);

  const updated = receipt(await request(app, '/mcp', rpc('upsert_task_issue', {
    issue_number: 17, body: 'Updated body', labels: ['gate:pending'], remove_labels: ['gate:needs-fix', 'gate:needs-clarification']
  })));
  assert.equal(updated.issue_number, 17);
  assert.deepEqual(updated.labels.sort(), ['gate:pending', '自身迭代'].sort());
  assert.equal(calls.length, 3);
  assert.equal(app.store.db.prepare('SELECT count(*) AS n FROM tasks').get().n, 0);
});
