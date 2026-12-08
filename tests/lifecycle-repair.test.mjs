import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { Readable } from 'node:stream';
import { setTimeout as wait } from 'node:timers/promises';
import { NeraStore } from '../cloud/db.mjs';
import { createCloudServer, getGithubAppInstallationToken } from '../cloud/server.mjs';
import { createTaskSettlement, evaluateWorkerResult } from '../cloud/task-settlement.mjs';
import { createLightWorker } from '../cloud/light-worker.mjs';
import { createScheduler } from '../cloud/scheduler.mjs';

const never = () => new Promise(() => {});
async function until(predicate) {
  for (let i = 0; i < 200; i++) {
    const value = predicate();
    if (value) return value;
    await wait(5);
  }
  assert.fail('Timed out waiting for fixture state');
}
function fixture(t, extra = {}) {
  const store = new NeraStore(':memory:');
  const settlement = createTaskSettlement({
    store, stopped: () => false, sendToNode: () => {}, emitTelemetry: () => {},
    retryMs: 1, deliveryTimeoutMs: 30, ...extra
  });
  t.after(() => { settlement.stop(); store.close(); });
  return { store, settlement };
}
function mailboxTask(store, extra = {}) {
  const task = store.createTask({
    source: 'mailbox', thread_id: 'origin-thread', title: '翻译一句话', body: 'Hello world',
    target_node: 'cloud', ...extra
  });
  store.createMailboxMessage({
    task_id: task.id, thread_id: task.thread_id, direction: 'inbound',
    channel: 'chatgpt_mcp', sender: 'chatgpt', content: task.body
  });
  return task;
}
function passport(store, task) {
  return store.createPassport({ task_id: task.id, node_id: 'cloud', engine: 'cloud-light', model_group: 'fixture', status: 'active' });
}
function result(store, pp) {
  return store.db.prepare('SELECT * FROM task_results WHERE passport_id=?').get(pp.id);
}
function makeApp(t, extra = {}) {
  const store = new NeraStore(':memory:');
  const app = createCloudServer({
    store, apiToken: 'fixture-token',
    gateRunner: { processIssue: async () => ({ stage: 'passed' }), pollPending: async () => [] },
    fetchImpl: async () => assert.fail('Unexpected outbound request'), ...extra
  });
  t.after(() => app.stop());
  return app;
}
async function request(app, route, body, { ended = false } = {}) {
  const req = Readable.from(body == null ? [] : [Buffer.from(JSON.stringify(body))]);
  req.method = body == null ? 'GET' : 'POST';
  req.url = route;
  req.headers = { host: 'fixture.invalid', authorization: 'Bearer fixture-token' };
  let text;
  const res = {
    headersSent: false, writableEnded: ended, status: null,
    writeHead(status) { this.status = status; this.headersSent = true; },
    end(data) { text = data; this.writableEnded = true; }
  };
  await app.server.listeners('request')[0](req, res);
  return { status: res.status, data: text ? JSON.parse(text) : null };
}
function rpc(name, args = {}) {
  return { jsonrpc: '2.0', id: 8, method: 'tools/call', params: { name, arguments: args } };
}
function rpcData(response) { return JSON.parse(response.data.result.content[0].text); }

test('completed worker results accept zero failures and historical prose without inventing independent evidence', () => {
  const task = { source: 'mailbox' };
  const completion = { status: 'completed', exit_code: 0 };
  for (const accept_report of [
    'npm test: 42 passed, 0 failed', '42 passed, zero failed', '42 passed, no failed tests',
    'Tests failed: 0. All checks passed.',
    'All tests passed. Previously failed check is now fixed.', '修复前测试失败，现已全部通过。',
    '所有测试均通过，没有测试失败。', '测试失败数：0'
  ]) {
    assert.equal(evaluateWorkerResult(task, {}, { ...completion, accept_report }).outcome, 'done', accept_report);
  }
  for (const bad of [
    { exit_code: 1 }, { status: 'failed' }, { acceptance: { verdict: 'failed' } },
    { acceptance: { tests: [{ command: 'npm test', status: 'failed' }] } },
    { accept_report: '41 passed, 1 failed' }, { accept_report: 'Tests failed: 2' },
    { accept_report: 'Build failed' }, { accept_report: '测试失败，未通过验收' },
    { accept_report: 'Previously passed, but 2 tests failed in this run.' },
    { accept_report: '0 passed' }, { accept_report: 'FAILED' }
  ]) {
    assert.equal(evaluateWorkerResult(task, {}, { ...completion, accept_report: 'Completed', ...bad }).outcome, 'failed');
  }
  const repoTask = { source: 'github_issue', target_repo: 'Fixture/repo' };
  const pp = { repo_url: 'https://github.com/Fixture/repo.git' };
  const summary = { ...completion, accept_report: '42 passed, 0 failed', pr_url: 'https://github.com/Fixture/repo/pull/9' };
  assert.equal(evaluateWorkerResult(repoTask, pp, summary).outcome, 'waiting_clarification');
  const accepted = {
    ...summary,
    acceptance: { verdict: 'passed', reviewer: 'independent', artifact: 'accept.md', commit: 'ab'.repeat(20),
      repo_url: pp.repo_url, tests: [{ command: 'npm test', status: 'passed' }] }
  };
  assert.equal(evaluateWorkerResult(repoTask, pp, accepted).outcome, 'done');
  assert.equal(evaluateWorkerResult(repoTask, pp, { ...accepted, acceptance: { ...accepted.acceptance, reviewer: 'worker' } }).outcome, 'waiting_clarification');
  assert.equal(evaluateWorkerResult(repoTask, pp, { ...accepted, acceptance: { ...accepted.acceptance, tests: [null] } }).outcome, 'waiting_clarification');
});

test('exit zero cannot complete a currently blocked or unexecuted worker result', () => {
  const completed = { status: 'completed', exit_code: 0 };
  for (const accept_report of [
    '无法执行该请求：当前工具环境无法访问目标。请提供连接方式。',
    '当前无法执行：缺少目标服务器的连接信息。',
    '本次任务未执行，请补充连接方式。',
    '任务状态：blocked',
    '本次任务被阻塞：等待访问权限。',
    '**无法执行该请求**：当前工具环境无法访问目标。',
    '未执行任何操作。',
    'Blocked: target unavailable.',
    'Task is blocked pending access.',
    'The request was not executed.',
    'I cannot execute the request with the available tools.',
    'Previously blocked by the old endpoint, but currently unable to execute the request.'
  ]) {
    assert.equal(evaluateWorkerResult({ source: 'mailbox' }, {}, { ...completed, accept_report }).outcome, 'failed', accept_report);
  }
  for (const evidence of [
    { status: 'blocked' }, { outcome: 'unexecuted' }, { executed: false }, { blocked: true },
    { acceptance: { verdict: 'blocked' } }, { acceptance: { verdict: 'unexecuted' } },
    { execution: { status: 'not_executed' } }, { execution: { executed: false } },
    { result: { outcome: 'blocked' } }
  ]) {
    assert.equal(evaluateWorkerResult({ source: 'mailbox' }, {}, { ...completed, accept_report: 'Worker process exited normally.', ...evidence }).outcome, 'failed', JSON.stringify(evidence));
  }
  const accepted = {
    ...completed, accept_report: 'All tests passed.', outcome: 'blocked', pr_url: 'https://github.com/Fixture/repo/pull/9',
    acceptance: { verdict: 'passed', reviewer: 'independent', artifact: 'accept.md', commit: 'ab'.repeat(20),
      repo_url: 'https://github.com/Fixture/repo.git', tests: [{ command: 'npm test', status: 'passed' }] }
  };
  assert.equal(evaluateWorkerResult({ source: 'github_issue', target_repo: 'Fixture/repo' }, {}, accepted).outcome, 'failed');
  assert.equal(evaluateWorkerResult({ source: 'mailbox', title: '检查翻译服务', body: '检查接口是否健康并实际执行请求。' }, {}, { ...completed, accept_report: '无法执行该请求：没有工具。' }).outcome, 'failed');
});

test('resolved historical blockers and successfully completed read-only answers remain successful', () => {
  for (const accept_report of [
    '此前无法执行该请求，现在已恢复连接并完成检查。',
    '原先任务未执行；现在已执行并返回实际结果。',
    '无法执行的问题已解决。任务已执行完成。',
    'Previously blocked by a missing token. The request completed successfully.',
    'The task was previously unexecuted; it is now complete.',
    '命令 systemctl --failed 已执行，0 failed units，健康检查通过。',
    '已完成只读检查，未执行写操作。',
    '未执行任何写操作，已完成只读检查。',
    '本次任务未执行任何写操作，已完成只读检查。',
    'Blocked requests: 0. Health check completed successfully.',
    'Unexecuted tasks: 0. This request completed successfully.',
    'The blocked request was retried and completed successfully.',
    '如果无法执行该请求，请提供连接方式。以上是所需的示例文案。',
    'If unable to execute the request, provide connection details. This is the requested translation.',
    '已完成改写：“无法执行该请求：当前工具环境无法访问目标。请提供连接方式。”',
    '> 无法执行该请求：当前工具环境无法访问目标。\n以上是指定引用，已完成摘录。',
    '文案如下：\n```text\n无法执行该请求：当前工具环境无法访问目标。请提供连接方式。\n```'
  ]) {
    assert.equal(evaluateWorkerResult({ source: 'mailbox' }, {}, { status: 'completed', exit_code: 0, accept_report }).outcome, 'done', accept_report);
  }
  for (const [body, accept_report] of [
    ['Translate "无法执行该请求：当前工具环境无法访问目标。请提供连接方式。" into English.', 'Unable to execute this request: the current tool environment cannot access the target. Please provide connection details.'],
    ['翻译成中文：Unable to execute this request.', '无法执行该请求。'],
    ['改写这句话：无法执行该请求，请提供连接方式。', '无法执行该请求：请补充连接信息。']
  ]) {
    const task = { source: 'mailbox', title: '文本处理', body };
    assert.equal(evaluateWorkerResult(task, {}, { status: 'completed', exit_code: 0, accept_report }).outcome, 'done', accept_report);
    assert.equal(evaluateWorkerResult(task, {}, { status: 'completed', exit_code: 0, outcome: 'blocked', accept_report }).outcome, 'failed');
    assert.equal(evaluateWorkerResult(task, {}, { status: 'completed', exit_code: 0, accept_report: '本次任务无法完成：工具不可用。' }).outcome, 'failed');
  }
});

test('an unexecuted worker completion writes one failure receipt to its original thread', async (t) => {
  const { store, settlement } = fixture(t);
  const task = mailboxTask(store, { status: 'running' });
  const pp = passport(store, task);
  const msg = { status: 'completed', exit_code: 0, accept_report: '无法执行该请求：当前工具环境无法访问目标。请提供连接方式。' };
  await settlement.receive(pp, msg);
  await settlement.receive(pp, msg);
  assert.equal(store.getTask(task.id).status, 'failed');
  assert.equal(result(store, pp).outcome, 'failed');
  const replies = store.listInboxMessages({ threadId: task.thread_id });
  assert.equal(replies.length, 1);
  assert.equal(replies[0].task_id, task.id);
  assert.match(replies[0].content, /^任务执行失败：无法执行该请求/);
});

test('light results use the same explicit unexecuted verdict and preserve historical success', async (t) => {
  const store = new NeraStore(':memory:');
  t.after(() => store.close());
  for (const content of [
    '无法执行该请求：当前工具环境无法访问目标。请提供连接方式。',
    { status: 'blocked', content: '需要提供连接方式。' },
    { executed: false, content: '等待工具访问。' }
  ]) {
    const worker = createLightWorker({ store, handler: async () => content });
    const task = mailboxTask(store);
    await assert.rejects(worker.runTask(task), /cloud_light_unexecuted/);
    assert.equal(store.getTask(task.id).status, 'failed');
    assert.equal(store.listInboxMessages().filter(msg => msg.task_id === task.id).length, 1);
    worker.stop();
  }
  for (const data of [
    { choices: [{ finish_reason: 'stop', message: { content: '无法执行该请求：当前工具环境无法访问目标。请提供连接方式。' } }] },
    { executed: false, choices: [{ finish_reason: 'stop', message: { content: '等待目标连接方式。' } }] }
  ]) {
    const worker = createLightWorker({ store, fetchImpl: async () => Response.json(data) });
    const task = mailboxTask(store);
    await assert.rejects(worker.runTask(task), /cloud_light_unexecuted/);
    assert.equal(store.getTask(task.id).status, 'failed');
    assert.equal(store.listInboxMessages().filter(msg => msg.task_id === task.id).length, 1);
    worker.stop();
  }
  for (const [body, content] of [
    ['Hello world', '此前无法执行该请求，现在已执行完成。'],
    ['Translate "无法执行该请求" into English.', 'Unable to execute this request.'],
    ['翻译成中文：Unable to execute this request.', '无法执行该请求。'],
    ['引用这句话：无法执行该请求。', '“无法执行该请求。”']
  ]) {
    const worker = createLightWorker({ store, fetchImpl: async () => Response.json({ choices: [{ finish_reason: 'stop', message: { content } }] }) });
    const task = mailboxTask(store, { title: '文本处理', body });
    await worker.runTask(task);
    assert.equal(store.getTask(task.id).status, 'done', content);
    worker.stop();
  }
});

test('zero-failure worker completion writes one result to the original mailbox thread', async (t) => {
  const { store, settlement } = fixture(t);
  const task = mailboxTask(store, { status: 'running' });
  const pp = passport(store, task);
  const msg = { status: 'completed', exit_code: 0, accept_report: '42 passed, 0 failed. Previously failed check is now fixed.' };
  await settlement.receive(pp, msg);
  await settlement.receive(pp, msg);
  assert.equal(store.getTask(task.id).status, 'done');
  const messages = store.listInboxMessages({ threadId: task.thread_id });
  assert.equal(messages.length, 1);
  assert.equal(messages[0].content, msg.accept_report);
  assert.equal(messages[0].task_id, task.id);
});

test('a hung result delivery does not hold scheduling; its deadline leaves a retryable result', async (t) => {
  let calls = 0, writes = 0, firstSignal;
  const { store, settlement } = fixture(t, {
    deliveryTimeoutMs: 50,
    deliverGithub: async (_task, _row, _pp, { signal }) => {
      calls++;
      if (calls === 1) { firstSignal = signal; return never(); }
      writes++;
    }
  });
  const prior = store.createTask({ source: 'github_issue', title: 'prior result', body: 'answer', external_ref: 'https://github.com/Fixture/repo/issues/1', status: 'running' });
  const pp = passport(store, prior);
  settlement.record(pp, 'done', 'Completed result');
  const handled = [], dispatched = [];
  const scheduler = createScheduler({
    store, maintain: () => settlement.tick(),
    getNodes: () => [{ node_id: 'fixture-worker', online: true, execution_ready: true, last_seen: Date.now(), max_workers: 4 }],
    getGithubToken: async () => '',
    sendToNode: (_id, msg) => { dispatched.push(msg.passport.task_id); return true; },
    lightWorker: { runTask: async (task) => { handled.push(task.id); store.updateTaskStatus(task.id, 'running'); } }
  });
  const cloud = mailboxTask(store);
  const worker = mailboxTask(store, { target_node: 'fixture-worker', title: '普通任务' });
  await scheduler.tick();
  assert.deepEqual(handled, [cloud.id]);
  assert.deepEqual(dispatched, [worker.id]);
  assert.equal(result(store, pp).attempts, 0);
  assert.equal(result(store, pp).delivered_at, null);
  await settlement.tick();
  assert.equal(calls, 1, 'per-passport lock prevents concurrent delivery');
  await until(() => result(store, pp).attempts === 1);
  assert.equal(firstSignal.aborted, true);
  assert.match(result(store, pp).last_error, /github_delivery_timeout/);
  store.db.prepare('UPDATE task_results SET next_attempt=0 WHERE passport_id=?').run(pp.id);
  await settlement.tick();
  await until(() => result(store, pp).delivered_at);
  await settlement.flush(pp.id);
  assert.equal(calls, 2);
  assert.equal(writes, 1);
  assert.equal(store.getTask(prior.id).status, 'done');
});

test('cancellation during external delivery fences a late completion and preserves cancelled task state', async (t) => {
  let release, entered;
  const { store, settlement } = fixture(t, {
    deliverGithub: async () => { entered = true; await new Promise(resolve => { release = resolve; }); }
  });
  const task = store.createTask({ source: 'github_issue', title: 'fixture', body: 'fixture', status: 'running', external_ref: 'https://github.com/Fixture/repo/issues/1' });
  const pp = passport(store, task);
  settlement.record(pp, 'done', 'Completed result');
  const flushing = settlement.flush(pp.id);
  await until(() => entered);
  store.updateTaskStatus(task.id, 'cancelled');
  store.updatePassportStatus(pp.id, 'revoked');
  release();
  await flushing;
  assert.equal(store.getTask(task.id).status, 'cancelled');
  assert.equal(result(store, pp).delivered_at, null);
  await settlement.tick();
  assert.equal(result(store, pp).outcome, 'superseded');
  assert.ok(result(store, pp).delivered_at);
});

test('stalled SMTP delivery has a deadline and releases its passport for a later successful retry', async (t) => {
  let calls = 0, mailSignal;
  const { store, settlement } = fixture(t, { mailBridge: { sendReply: async ({ signal }) => {
    calls++;
    mailSignal = signal;
    return calls === 1 ? never() : { delivered: true };
  } } });
  const task = store.createTask({ source: 'mailbox', thread_id: 'mail-thread', title: 'fixture', body: 'fixture', status: 'running' });
  store.createMailboxMessage({ task_id: task.id, thread_id: task.thread_id, direction: 'inbound', channel: 'gmail_imap', sender: 'fixture@example.invalid', content: task.body });
  const pp = passport(store, task);
  settlement.record(pp, 'done', 'Completed result');
  await settlement.flush(pp.id);
  assert.equal(mailSignal.aborted, true);
  assert.match(result(store, pp).last_error, /mail_delivery_timeout/);
  assert.equal(store.listInboxMessages().length, 0);
  store.db.prepare('UPDATE task_results SET next_attempt=0 WHERE passport_id=?').run(pp.id);
  await settlement.flush(pp.id);
  await settlement.flush(pp.id);
  assert.equal(calls, 2);
  assert.equal(store.listInboxMessages({ threadId: task.thread_id }).length, 1);
});

test('an explicit forced failure replacing an in-flight success cancels stale delivery and writes only the final failure', async (t) => {
  let release, signal;
  const { store, settlement } = fixture(t, { mailBridge: { sendReply: async (args) => {
    signal = args.signal;
    return new Promise(resolve => { release = resolve; });
  } } });
  const task = store.createTask({ source: 'mailbox', thread_id: 'mail-thread', title: 'fixture', body: 'fixture', status: 'running' });
  store.createMailboxMessage({ task_id: task.id, thread_id: task.thread_id, direction: 'inbound', channel: 'gmail_imap', sender: 'fixture@example.invalid', content: task.body });
  const pp = passport(store, task);
  settlement.record(pp, 'done', 'Stale success');
  const flushing = settlement.flush(pp.id);
  await until(() => release);
  settlement.record(pp, 'failed', 'fixture_forced_failure');
  await flushing;
  assert.equal(signal.aborted, true);
  store.db.prepare('UPDATE task_results SET next_attempt=0 WHERE passport_id=?').run(pp.id);
  await settlement.flush(pp.id);
  release({ delivered: true });
  await wait(0);
  const replies = store.listInboxMessages({ threadId: task.thread_id });
  assert.equal(replies.length, 1);
  assert.match(replies[0].content, /fixture_forced_failure/);
  assert.equal(store.getTask(task.id).status, 'failed');
});

test('GitHub token deadlines cover connection and body waits, and timed-out tokens never populate cache', async () => {
  const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const env = { GITHUB_APP_ID: 'lifecycle-fixture', GITHUB_APP_INSTALLATION_ID: '101', GITHUB_APP_PRIVATE_KEY: privateKey.export({ type: 'pkcs8', format: 'pem' }) };
  let connectionSignal, bodySignal, resolveBody;
  assert.equal(await getGithubAppInstallationToken(async (_url, init) => { connectionSignal = init.signal; return never(); }, env, { timeoutMs: 15 }), '');
  assert.equal(connectionSignal.aborted, true);
  assert.equal(await getGithubAppInstallationToken(async (_url, init) => {
    bodySignal = init.signal;
    return { ok: true, json: () => new Promise(resolve => { resolveBody = resolve; }) };
  }, env, { timeoutMs: 15 }), '');
  assert.equal(bodySignal.aborted, true);
  resolveBody({ token: 'late-token' });
  await wait(0);
  let calls = 0;
  const healthy = async () => { calls++; return Response.json({ token: 'fresh-token' }); };
  assert.equal(await getGithubAppInstallationToken(healthy, env, { timeoutMs: 50 }), 'fresh-token');
  assert.equal(calls, 1);
  assert.equal(await getGithubAppInstallationToken(healthy, env, { timeoutMs: 50 }), 'fresh-token');
  assert.equal(calls, 1);
  await assert.rejects(getGithubAppInstallationToken(never, { ...env, GITHUB_APP_INSTALLATION_ID: '102' }, { timeoutMs: 15, throwOnTransient: true }), /github_token_timeout/);
});

test('a GitHub comment committed before its response body stalls is reconciled once on delivery retry', async (t) => {
  const previous = process.env.GITHUB_TOKEN;
  process.env.GITHUB_TOKEN = 'fixture-github-token';
  t.after(() => { if (previous == null) delete process.env.GITHUB_TOKEN; else process.env.GITHUB_TOKEN = previous; });
  const comments = [], patches = [];
  let postSignal;
  const app = makeApp(t, {
    deliveryTimeoutMs: 100, githubTimeoutMs: 30, deliveryRetryMs: 1,
    lightWorkerHandler: async () => '完整执行结果。',
    fetchImpl: async (url, init = {}) => {
      if (url.includes('/comments')) {
        if (init.method === 'POST') {
          comments.push({ ...JSON.parse(init.body), id: 1,
            html_url: 'https://github.com/LifecycleFixture/repo/issues/2#issuecomment-1' });
          postSignal = init.signal;
          return { ok: true, status: 201, text: never };
        }
        return Response.json(comments);
      }
      if (init.method === 'PATCH') patches.push(JSON.parse(init.body));
      return Response.json({ labels: [] });
    }
  });
  const task = app.store.createTask({ source: 'github_issue', title: '给出一句解释', body: '解释一个词。', target_node: 'cloud', external_ref: 'https://github.com/LifecycleFixture/repo/issues/2' });
  const running = app.lightWorker.runTask(task);
  await until(() => comments.length === 1);
  const other = mailboxTask(app.store, { thread_id: 'other-thread' });
  await app.scheduler.tick();
  await until(() => app.store.getTask(other.id).status === 'done');
  const completion = await running;
  const pp = app.store.getPassport(completion.passportId);
  assert.equal(postSignal.aborted, true);
  assert.equal(result(app.store, pp).delivered_at, null);
  assert.equal(result(app.store, pp).attempts, 1);
  app.store.db.prepare('UPDATE task_results SET next_attempt=0 WHERE passport_id=?').run(pp.id);
  await app.scheduler.tick();
  await until(() => app.store.getTask(task.id).status === 'done');
  assert.equal(comments.length, 1);
  assert.equal(patches.filter(p => p.state === 'closed').length, 1);
});

test('cancelling while GitHub comments are being read prevents later comment and close writes', async (t) => {
  const previous = process.env.GITHUB_TOKEN;
  process.env.GITHUB_TOKEN = 'fixture-github-token';
  t.after(() => { if (previous == null) delete process.env.GITHUB_TOKEN; else process.env.GITHUB_TOKEN = previous; });
  let releaseComments;
  const writes = [];
  const app = makeApp(t, {
    lightWorkerHandler: async () => '完整答案。',
    fetchImpl: async (url, init = {}) => {
      if (init.method === 'POST' || init.method === 'PATCH') writes.push({ url, init });
      if (url.includes('/comments')) return new Promise(resolve => { releaseComments = () => resolve(Response.json([])); });
      return Response.json({ labels: [] });
    }
  });
  const task = app.store.createTask({ source: 'github_issue', title: '翻译一个词', body: 'Hello', target_node: 'cloud', external_ref: 'https://github.com/LifecycleFixture/repo/issues/3' });
  const running = app.lightWorker.runTask(task);
  await until(() => releaseComments);
  app.store.updateTaskStatus(task.id, 'cancelled');
  releaseComments();
  await running;
  assert.equal(app.store.getTask(task.id).status, 'cancelled');
  assert.deepEqual(writes, []);
});

test('light model truncation and unexecuted tool calls produce one explicit failure, never a partial success', async (t) => {
  const store = new NeraStore(':memory:');
  t.after(() => store.close());
  const partial = '第一部分是：未完的解释，接下来';
  for (const data of [
    { choices: [{ finish_reason: 'length', message: { content: partial } }] },
    { stop_reason: 'max_tokens', content: [{ type: 'text', text: partial }] },
    { choices: [{ finish_reason: 'tool_calls', message: { content: partial, tool_calls: [{}] } }] },
    { choices: [{ finish_reason: 'content_filter', message: { content: partial } }] }
  ]) {
    const worker = createLightWorker({ store, fetchImpl: async () => Response.json(data) });
    const task = mailboxTask(store);
    await assert.rejects(worker.runTask(task), /cloud_light_incomplete_response/);
    assert.equal(store.getTask(task.id).status, 'failed');
    const messages = store.listInboxMessages({ threadId: task.thread_id }).filter(m => m.task_id === task.id);
    assert.equal(messages.length, 1);
    assert.doesNotMatch(messages[0].content, /未完的解释/);
    assert.equal((await worker.runTask(task)).aborted, true);
    assert.equal(store.listInboxMessages().filter(m => m.task_id === task.id).length, 1);
    worker.stop();
  }
  for (const data of [
    { choices: [{ finish_reason: 'stop', message: { content: '完整答案。' } }] },
    { stop_reason: 'end_turn', content: [{ type: 'text', text: '完整答案。' }] }
  ]) {
    const worker = createLightWorker({ store, fetchImpl: async () => Response.json(data) });
    const task = mailboxTask(store);
    await worker.runTask(task);
    assert.equal(store.getTask(task.id).status, 'done');
    worker.stop();
  }
});

test('ordinary light upstream failures retry finitely and only publish the final answer to the original thread', async (t) => {
  for (const failure of ['503', 'connect', 'body', 'terminated']) {
    const { store, settlement } = fixture(t);
    let attempts = 0, failedSignal;
    const worker = createLightWorker({
      store, settlement, retryMs: 1, maxRetries: 2, requestTimeoutMs: 15,
      fetchImpl: async (_url, init) => {
        attempts++;
        if (attempts === 1) {
          failedSignal = init.signal;
          if (failure === '503') return new Response('temporarily unavailable', { status: 503 });
          if (failure === 'connect') return never();
          if (failure === 'body') return { ok: true, status: 200, text: never };
          throw new TypeError('terminated');
        }
        return Response.json({ choices: [{ finish_reason: 'stop', message: { content: '这是完整的最终答案。' } }] });
      }
    });
    t.after(() => worker.stop());
    const task = mailboxTask(store, { thread_id: 'origin-' + failure });
    assert.equal((await worker.runTask(task)).retry, true);
    assert.equal(store.getTask(task.id).status, 'retry_pending');
    assert.equal(store.listInboxMessages().length, 0);
    if (['connect', 'body'].includes(failure)) assert.equal(failedSignal.aborted, true);
    store.db.prepare('UPDATE github_job_retries SET next_attempt=0 WHERE task_id=?').run(task.id);
    await settlement.tick();
    await worker.runTask(store.getTask(task.id));
    assert.equal(attempts, 2);
    assert.equal(store.getTask(task.id).status, 'done');
    const replies = store.listInboxMessages({ threadId: task.thread_id });
    assert.equal(replies.length, 1);
    assert.equal(replies[0].content, '这是完整的最终答案。');
    assert.equal((await worker.runTask(task)).aborted, true);
    assert.equal(store.db.prepare('SELECT COUNT(*) AS count FROM passports WHERE task_id=?').get(task.id).count, 2);
  }
  const { store, settlement } = fixture(t);
  let attempts = 0;
  const worker = createLightWorker({ store, settlement, maxRetries: 2, retryMs: 1, fetchImpl: async () => { attempts++; return new Response('unavailable', { status: 503 }); } });
  const task = mailboxTask(store);
  for (let i = 0; i < 2; i++) {
    assert.equal((await worker.runTask(store.getTask(task.id))).retry, true);
    store.db.prepare('UPDATE github_job_retries SET next_attempt=0 WHERE task_id=?').run(task.id);
    await settlement.tick();
  }
  await assert.rejects(worker.runTask(store.getTask(task.id)), /Magpie returned 503/);
  assert.equal(attempts, 3);
  assert.equal(store.getTask(task.id).status, 'failed');
  assert.equal(store.listInboxMessages({ threadId: task.thread_id }).length, 1);
  worker.stop();
});

test('ordinary recurring light rounds get fresh budgets while retry and worker recreation retain the same round', async (t) => {
  const { store, settlement } = fixture(t);
  const task = mailboxTask(store, { is_long_running: 1, title: '按提供文本摘要', body: '只需总结：今天完成了两项工作。' });
  let temporaryFailure = true;
  const handler = async () => {
    if (temporaryFailure) throw Object.assign(new Error('fixture_upstream_timeout'), { retryable: true });
    return '摘要：今天完成了两项工作。';
  };
  const makeWorker = () => createLightWorker({ store, settlement, handler, maxRetries: 1, retryMs: 1 });
  const retryState = () => store.db.prepare('SELECT * FROM github_job_retries WHERE task_id=?').get(task.id);
  const ready = async () => {
    store.db.prepare('UPDATE github_job_retries SET next_attempt=0 WHERE task_id=?').run(task.id);
    await settlement.tick();
    assert.equal(store.getTask(task.id).status, 'queued');
  };

  let worker = makeWorker();
  assert.equal((await worker.runTask(store.getTask(task.id))).retry, true);
  const firstRun = retryState().run_id;
  assert.match(firstRun, /^light:/);
  assert.equal(retryState().attempts, 1);
  await ready();
  worker.stop();
  worker = makeWorker();
  assert.equal(retryState().attempts, 1);
  await assert.rejects(worker.runTask(store.getTask(task.id)), /fixture_upstream_timeout/);
  assert.equal(retryState().run_id, firstRun);
  assert.equal(retryState().attempts, 1);
  assert.equal(store.getTask(task.id).status, 'failed');
  assert.equal(store.listInboxMessages().filter(msg => msg.task_id === task.id).length, 1);

  // A new edited specification starts a genuine round, then succeeds on retry.
  store.db.prepare("UPDATE tasks SET version=version+1,status='queued',body=? WHERE id=?").run('只需总结：今天完成了三项工作。', task.id);
  assert.equal((await worker.runTask(store.getTask(task.id))).retry, true);
  const editedRun = retryState().run_id;
  assert.notEqual(editedRun, firstRun);
  await ready();
  worker.stop();
  worker = makeWorker();
  temporaryFailure = false;
  await worker.runTask(store.getTask(task.id));
  assert.equal(store.getTask(task.id).status, 'queued');
  assert.ok(store.getTask(task.id).next_run_at > Date.now());
  assert.equal(retryState().run_id, editedRun);
  assert.equal(retryState().attempts, 1);

  // Begin the next real scheduled round with exactly the persisted schedule key.
  const due = store.getTask(task.id).next_run_at;
  t.mock.method(Date, 'now', () => due + 1);
  temporaryFailure = true;
  assert.equal((await worker.runTask(store.getTask(task.id))).retry, true);
  const nextRun = retryState().run_id;
  assert.notEqual(nextRun, editedRun);
  assert.equal(retryState().attempts, 1);
  assert.equal(store.getTask(task.id).status, 'retry_pending');
  await ready();
  worker.stop();
  worker = makeWorker();
  temporaryFailure = false;
  await worker.runTask(store.getTask(task.id));
  assert.equal(retryState().run_id, nextRun);
  assert.equal(store.getTask(task.id).status, 'queued');
  assert.equal(store.listInboxMessages().filter(msg => msg.task_id === task.id).length, 3);
  assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM github_runs WHERE task_id=?').get(task.id).n, 0);
  assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM github_steps WHERE task_id=?').get(task.id).n, 0);
  worker.stop();
});

test('plain light retry generations fence edited or cancelled runs without overwriting Issue history', async (t) => {
  const { store, settlement } = fixture(t);
  const task = mailboxTask(store, { title: '总结给定文本', body: '今天完成两项工作。' });
  const retryState = () => store.db.prepare('SELECT * FROM github_job_retries WHERE task_id=?').get(task.id);
  const fail = async () => { throw Object.assign(new Error('fixture_upstream_timeout'), { retryable: true }); };
  let worker = createLightWorker({ store, settlement, handler: fail, maxRetries: 1, retryMs: 1 });
  assert.equal((await worker.runTask(store.getTask(task.id))).retry, true);
  const oldRun = retryState().run_id;
  // Cover a raw specification change as well as a correctly versioned edit.
  store.db.prepare("UPDATE tasks SET status='queued',body=? WHERE id=?").run('今天完成三项工作。', task.id);
  assert.equal((await worker.runTask(store.getTask(task.id))).retry, true);
  assert.notEqual(retryState().run_id, oldRun);
  const editedRun = retryState().run_id;

  let rejectOld;
  store.db.prepare("UPDATE tasks SET status='queued' WHERE id=?").run(task.id);
  worker.stop();
  worker = createLightWorker({ store, settlement, handler: () => new Promise((_resolve, reject) => { rejectOld = reject; }), maxRetries: 1, retryMs: 1 });
  const oldAttempt = worker.runTask(store.getTask(task.id));
  await until(() => rejectOld);
  const oldPassport = store.getTaskTrace(task.id).passport;
  store.updatePassportStatus(oldPassport.id, 'revoked');
  store.updateTaskStatus(task.id, 'cancelled');
  store.updateTaskStatus(task.id, 'queued');
  const replacement = createLightWorker({ store, settlement, handler: fail, maxRetries: 1, retryMs: 1 });
  assert.equal((await replacement.runTask(store.getTask(task.id))).retry, true);
  const replacementRun = retryState().run_id;
  assert.notEqual(replacementRun, editedRun);
  rejectOld(Object.assign(new Error('fixture_upstream_timeout'), { retryable: true }));
  assert.equal((await oldAttempt).aborted, true);
  assert.equal(retryState().run_id, replacementRun);
  assert.equal(retryState().attempts, 1);
  assert.equal(store.getTask(task.id).status, 'retry_pending');
  assert.equal(store.listInboxMessages().length, 0);
  worker.stop();
  replacement.stop();

  const issueId = 'ghrun_preserved_fixture';
  store.db.prepare(`INSERT INTO github_runs(id,task_id,task_version,spec_hash,generation,created_at,retry_attempts,last_error)
    VALUES(?,?,?,?,1,?,1,'old_issue_retry')`).run(issueId, task.id, 1, 'issue-spec', Date.now());
  store.db.prepare(`INSERT INTO github_steps(task_id,run_id,step,plan,result) VALUES(?,?,0,?,?)`)
    .run(task.id, issueId, JSON.stringify({ action: 'list_issues' }), JSON.stringify({ action: 'list_issues', count: 0, issues: [] }));
  store.db.prepare('UPDATE github_job_retries SET run_id=?,attempts=1,last_error=? WHERE task_id=?').run(issueId, 'old_issue_retry', task.id);
  const savedRun = { ...store.db.prepare('SELECT * FROM github_runs WHERE id=?').get(issueId) };
  const savedStep = { ...store.db.prepare('SELECT * FROM github_steps WHERE run_id=?').get(issueId) };
  store.db.prepare("UPDATE tasks SET version=version+1,status='queued',body=? WHERE id=?").run('本次只总结给定文本。', task.id);
  const plain = createLightWorker({ store, settlement, handler: fail, maxRetries: 1, retryMs: 1 });
  assert.equal((await plain.runTask(store.getTask(task.id))).retry, true);
  assert.match(retryState().run_id, /^light:/);
  assert.equal(retryState().attempts, 1);
  assert.deepEqual({ ...store.db.prepare('SELECT * FROM github_runs WHERE id=?').get(issueId) }, savedRun);
  assert.deepEqual({ ...store.db.prepare('SELECT * FROM github_steps WHERE run_id=?').get(issueId) }, savedStep);
  plain.stop();

  // Switching back must let the Issue executor restore its own saved run and
  // exhausted budget, not adopt or reset the plain-text compatibility counter.
  const issueBody = '列出 LifecycleFixture/repo 的 GitHub Issue。';
  const specHash = crypto.createHash('sha256').update(JSON.stringify([
    1, '列出 GitHub Issue', issueBody, 'lifecyclefixture/repo', false
  ])).digest('hex');
  store.db.prepare("UPDATE tasks SET version=1,status='queued',title=?,body=?,target_repo=?,next_run_at=0 WHERE id=?")
    .run('列出 GitHub Issue', issueBody, 'LifecycleFixture/repo', task.id);
  store.db.prepare('UPDATE github_runs SET spec_hash=?,default_repo=? WHERE id=?').run(specHash, 'LifecycleFixture/repo', issueId);
  store.db.prepare('UPDATE github_steps SET plan=?,result=NULL WHERE run_id=?').run(JSON.stringify({ action: 'list_issues', repo: 'LifecycleFixture/repo' }), issueId);
  const issueWorker = createLightWorker({ store, settlement, maxRetries: 1, retryMs: 1,
    getGithubToken: async () => 'fixture-only', fetchImpl: async () => { throw new TypeError('fetch failed'); } });
  await assert.rejects(issueWorker.runTask(store.getTask(task.id)), /fetch failed/);
  assert.equal(retryState().run_id, issueId);
  assert.equal(retryState().attempts, 1);
  assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM github_runs WHERE task_id=?').get(task.id).n, 1);
  issueWorker.stop();
});

test('ordinary light adopts a same-version legacy retry and meters large handler usage without a token limit', async (t) => {
  const { store, settlement } = fixture(t);
  const task = mailboxTask(store, { title: '总结给定文本', body: '今天完成两项工作。' });
  const fail = async () => { throw Object.assign(new Error('fixture_upstream_timeout'), { retryable: true }); };
  let worker = createLightWorker({ store, settlement, handler: fail, maxRetries: 1, retryMs: 1 });
  assert.equal((await worker.runTask(store.getTask(task.id))).retry, true);
  worker.stop();
  store.db.prepare('UPDATE github_job_retries SET run_id=NULL,next_attempt=0 WHERE task_id=?').run(task.id);
  await settlement.tick();
  worker = createLightWorker({ store, settlement, handler: fail, maxRetries: 1, retryMs: 1 });
  await assert.rejects(worker.runTask(store.getTask(task.id)), /fixture_upstream_timeout/);
  const adopted = store.db.prepare('SELECT * FROM github_job_retries WHERE task_id=?').get(task.id);
  assert.match(adopted.run_id, /^light:/);
  assert.equal(adopted.attempts, 1);
  worker.stop();

  const meteredTask = mailboxTask(store, { title: '总结给定文本', body: '只需总结给定数据。' });
  worker = createLightWorker({ store, settlement, handler: async () => ({ content: '完整摘要。', tokens: 32000 }) });
  const completed = await worker.runTask(meteredTask);
  assert.equal(store.getTask(meteredTask.id).status, 'done');
  assert.equal(store.getPassport(completed.passportId).max_tokens, 0);
  assert.equal(store.getPassport(completed.passportId).used_tokens, 32000);
  assert.equal(store.listInboxMessages().filter(msg => msg.task_id === meteredTask.id).length, 1);
  worker.stop();
});

test('light GitHub action retry reconciles a committed write after a truncated body and emits one mailbox reply', async (t) => {
  const { store, settlement } = fixture(t);
  let plans = 0, posts = 0;
  const created = [];
  const worker = createLightWorker({
    store, settlement, retryMs: 1,
    getGithubToken: async () => 'fixture-only',
    fetchImpl: async (url, init = {}) => {
      if (url.includes('/v1/chat/completions')) {
        plans++;
        return Response.json({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify([
          { action: 'create_issue', repo: 'LifecycleFixture/repo', title: '交付单' }
        ]) } }] });
      }
      if (init.method === 'POST') {
        posts++;
        created.push({ ...JSON.parse(init.body), number: 19, state: 'open', labels: [], assignees: [], milestone: null,
          html_url: 'https://github.com/LifecycleFixture/repo/issues/19' });
        return { ok: true, status: 201, text: async () => { throw new TypeError('terminated'); } };
      }
      if (url.endsWith('/issues/19')) return Response.json(created[0]);
      return Response.json(created);
    }
  });
  t.after(() => worker.stop());
  const task = mailboxTask(store, { title: '创建 GitHub Issue', body: '在 LifecycleFixture/repo 创建交付单。' });
  assert.equal((await worker.runTask(task)).retry, true);
  assert.equal(store.listInboxMessages().length, 0);
  store.db.prepare('UPDATE github_job_retries SET next_attempt=0 WHERE task_id=?').run(task.id);
  await settlement.tick();
  await worker.runTask(store.getTask(task.id));
  assert.equal(plans, 1);
  assert.equal(posts, 1);
  assert.equal(created[0].title, '交付单');
  assert.match(created[0].body, /<!-- nera-action:/);
  assert.equal(store.getTask(task.id).status, 'done');
  const replies = store.listInboxMessages({ threadId: task.thread_id });
  assert.equal(replies.length, 1);
  assert.match(replies[0].content, /LifecycleFixture\/repo\/issues\/19/);
});

test('stop, cancellation and superseded light work cannot overwrite control state or emit a second final reply', async (t) => {
  for (const action of ['cancel', 'stop', 'supersede']) {
    const { store, settlement } = fixture(t);
    let resolveHandler, pp;
    const worker = createLightWorker({ store, settlement, handler: (_task, passport) => {
      pp = passport;
      return new Promise(resolve => { resolveHandler = resolve; });
    } });
    const task = mailboxTask(store);
    const running = worker.runTask(task);
    await until(() => pp);
    if (action === 'cancel') {
      store.updateTaskStatus(task.id, 'cancelled');
      store.updatePassportStatus(pp.id, 'revoked');
      worker.abort(pp.id, 'issue_closed');
    } else if (action === 'stop') worker.stop();
    else {
      store.db.prepare("UPDATE tasks SET version=version+1,status='queued' WHERE id=?").run(task.id);
      worker.abort(pp.id, 'task_revised');
    }
    const completed = await running;
    assert.equal(action === 'stop' ? completed.interrupted : completed.aborted, true);
    resolveHandler('迟到的正文不能发布。');
    await wait(0);
    assert.equal(store.listInboxMessages().length, 0);
    assert.equal(result(store, pp), undefined);
    assert.equal(store.getTask(task.id).status, action === 'cancel' ? 'cancelled' : action === 'supersede' ? 'queued' : 'running');
    worker.stop();
  }
});

test('explicit revocation publishes its existing failure exactly once when a light handler returns late', async (t) => {
  let resolveHandler;
  const app = makeApp(t, { lightWorkerHandler: () => new Promise(resolve => { resolveHandler = resolve; }) });
  const task = mailboxTask(app.store);
  const running = app.lightWorker.runTask(task);
  await until(() => resolveHandler);
  const pp = app.store.getTaskTrace(task.id).passport;
  const forcedSettlement = createTaskSettlement({
    store: app.store, sendToNode: () => {}, emitTelemetry: () => {}, stopped: () => false
  });
  t.after(() => forcedSettlement.stop());
  app.store.updatePassportStatus(pp.id, 'revoked');
  forcedSettlement.record(pp, 'failed', 'fixture_explicit_revoke');
  app.lightWorker.abort(pp.id, 'fixture_explicit_revoke');
  const response = await request(app, '/api/telemetry/ingest', {
    task_id: task.id, passport_id: pp.id, layer: 'gateway', module: 'nera-proxy', event: 'completed', status: 'idle',
    payload: { request_id: 'fixture-request', total_tokens: 1 }
  });
  assert.equal(response.status, 204);
  assert.equal((await running).aborted, true);
  resolveHandler('迟到的成功正文。');
  await wait(0);
  const replies = app.store.listInboxMessages({ threadId: task.thread_id });
  assert.equal(replies.length, 1);
  assert.match(replies[0].content, /fixture_explicit_revoke/);
  assert.equal(app.store.getTask(task.id).status, 'failed');
});

test('MCP and REST inbox reads survive a dropped first response; explicit message ACKs are scoped and idempotent', async (t) => {
  const app = makeApp(t);
  const first = app.store.createMailboxMessage({ thread_id: 'thread-one', direction: 'outbound', channel: 'chatgpt_mcp', sender: 'nera', content: '已完成的任务结果。' });
  const second = app.store.createMailboxMessage({ thread_id: 'thread-two', direction: 'outbound', channel: 'web', sender: 'nera', content: '另一个线程的回复。' });
  const inbound = app.store.createMailboxMessage({ thread_id: 'thread-one', direction: 'inbound', channel: 'web', sender: 'user', content: '请求' });
  const query = rpc('check_nera_inbox', { thread_id: first.thread_id });
  assert.equal((await request(app, '/mcp', query, { ended: true })).data, null);
  const retry = rpcData(await request(app, '/mcp', query));
  assert.deepEqual(retry.messages.map(m => m.id), [first.id]);
  assert.equal(retry.messages[0].read_at, null);
  assert.deepEqual(rpcData(await request(app, '/mcp', query)), retry);
  await request(app, '/api/mailbox/inbox?thread_id=thread-one&unread_only=true', null, { ended: true });
  assert.deepEqual((await request(app, '/api/mailbox/inbox?thread_id=thread-one&unread_only=true')).data.messages, retry.messages);
  const tools = (await request(app, '/mcp', { jsonrpc: '2.0', id: 4, method: 'tools/list' })).data.result.tools;
  const ack = tools.find(tool => tool.name === 'ack_nera_inbox');
  assert.deepEqual(ack.inputSchema.required, ['message_ids']);
  assert.equal(ack.annotations.idempotentHint, true);
  assert.match(tools.find(tool => tool.name === 'check_nera_inbox').description, /does not mark messages read/);
  const args = { message_ids: [first.id, first.id, second.id, inbound.id, 'missing-id'], thread_id: 'thread-one' };
  assert.deepEqual(rpcData(await request(app, '/mcp', rpc('ack_nera_inbox', args))), { acknowledged_ids: [first.id] });
  const readAt = app.store.db.prepare('SELECT read_at FROM mailbox_messages WHERE id=?').get(first.id).read_at;
  assert.ok(readAt);
  assert.deepEqual((await request(app, '/api/mailbox/ack', args)).data, { acknowledged_ids: [first.id] });
  assert.equal(app.store.db.prepare('SELECT read_at FROM mailbox_messages WHERE id=?').get(first.id).read_at, readAt);
  assert.deepEqual(rpcData(await request(app, '/mcp', query)).messages, []);
  assert.deepEqual((await request(app, '/api/mailbox/inbox?thread_id=thread-one&unread_only=true')).data.messages, []);
  assert.equal(rpcData(await request(app, '/mcp', rpc('check_nera_inbox', { thread_id: first.thread_id, unread_only: false }))).messages[0].id, first.id);
  assert.equal(rpcData(await request(app, '/mcp', rpc('check_nera_inbox', { thread_id: second.thread_id }))).messages[0].id, second.id);
  assert.equal(app.store.db.prepare('SELECT read_at FROM mailbox_messages WHERE id=?').get(inbound.id).read_at, null);
  assert.equal((await request(app, '/api/mailbox/ack', { message_ids: [] })).status, 400);
  assert.equal((await request(app, '/mcp', rpc('ack_nera_inbox', { message_ids: [''] }))).data.error.code, -32602);
  assert.equal(app.store.db.prepare("SELECT COUNT(*) AS count FROM mailbox_messages WHERE direction='outbound'").get().count, 2);
});
