import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { once } from 'node:events';
import { setTimeout as wait } from 'node:timers/promises';
import WebSocket from 'ws';
import { createCloudServer } from '../cloud/server.mjs';
import { NeraStore } from '../cloud/db.mjs';
import { createGateRunner } from '../nera_gate/runner.mjs';
import { createLightWorker } from '../cloud/light-worker.mjs';
import { executeGithubIssueTask } from '../cloud/github-issue-executor.mjs';
import { createScheduler, resolveMailboxTarget } from '../cloud/scheduler.mjs';
import { createTaskSettlement } from '../cloud/task-settlement.mjs';

const sha = 'ab'.repeat(20);
const auth = { Authorization: 'Bearer local-test', 'Content-Type': 'application/json' };
async function until(fn, description = 'condition') {
  for (let i = 0; i < 350; i++) {
    const val = await fn();
    if (val) return val;
    await wait(10);
  }
  assert.fail('Timed out waiting for ' + description);
}
function directory(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nera-functional-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
async function server(t, extra = {}) {
  const dir = extra.directory || directory(t);
  const opts = {
    dbPath: path.join(dir, 'cloud.db'),
    memoryDir: path.join(dir, 'memory'),
    apiToken: 'local-test',
    nodeSecret: 'node-test',
    githubSecret: 'hook-test',
    schedulerIntervalMs: 30,
    deliveryRetryMs: 15,
    gateRepairAttempts: 0,
    gateRunner: { processIssue: async () => ({ stage: 'passed', target_label: 'ready-for-dev' }) },
    ...extra
  };
  const app = createCloudServer(opts);
  const { port } = await app.start(0);
  let stopped = false;
  const stop = async () => {
    if (!stopped) {
      stopped = true;
      await app.stop();
    }
  };
  t.after(stop);
  const base = 'http://127.0.0.1:' + port;
  const call = async (route, body, method = body ? 'POST' : 'GET') => {
    const res = await fetch(base + route, {
      method,
      headers: auth,
      ...(body ? { body: JSON.stringify(body) } : {})
    });
    return { status: res.status, data: res.status === 204 ? null : await res.json() };
  };
  const hook = async (number, action, labels = [], overrides = {}, event = 'issues') => {
    const raw = JSON.stringify({
      action,
      repository: { full_name: 'Review/pool', default_branch: 'main' },
      issue: {
        number,
        title: '实现一项改动',
        body: '<!-- nera-meta\ntarget_repo: Review/destination\nbase_branch: release/one\n-->',
        html_url: 'https://github.com/Review/pool/issues/' + number,
        state: 'open',
        labels,
        ...overrides.issue
      },
      ...overrides.other
    });
    return fetch(base + '/api/webhooks/github', {
      method: 'POST',
      headers: {
        'X-GitHub-Event': event,
        'X-Hub-Signature-256': 'sha256=' + crypto.createHmac('sha256', 'hook-test').update(raw).digest('hex')
      },
      body: raw
    });
  };
  const connect = async (nodeId = 'fixture-worker', max = 4) => {
    const ws = new WebSocket('ws://127.0.0.1:' + port + '/ws/node', {
      headers: { Authorization: 'Bearer node-test', 'X-Node-Id': nodeId }
    });
    const messages = [];
    ws.on('message', (r) => messages.push(JSON.parse(r)));
    await once(ws, 'open');
    const send = (msg) => ws.send(JSON.stringify(msg));
    const hb = (args = {}) =>
      send({
        type: 'node.heartbeat',
        active_workers: 0,
        max_workers: max,
        idle_seconds: 1000,
        is_idle_ready: true,
        running_passports: [],
        execution_ready: true,
        workspace_modes: ['repository', 'host'],
        ...args
      });
    hb();
    await until(() =>
      app.getNodesSnapshot().some((n) => n.node_id === nodeId && n.reported_max_workers === max)
    );
    return {
      ws,
      messages,
      hb,
      send,
      job: (id) =>
        until(
          () => messages.find((x) => x.type === 'task.dispatch' && x.passport.task_id === id)?.passport,
          'dispatch ' + id
        )
    };
  };
  return { app, call, hook, connect, stop, opts };
}
function metering(pp, requestId, event, tokens) {
  return {
    task_id: pp.task_id,
    passport_id: pp.id,
    layer: 'gateway',
    module: 'nera-proxy',
    event,
    status: event === 'model_routed' ? 'running' : 'idle',
    payload: { request_id: requestId, ...(tokens == null ? {} : { total_tokens: tokens }) }
  };
}
function ghFixture(t) {
  const old = process.env.GITHUB_TOKEN;
  process.env.GITHUB_TOKEN = 'gh-fixture';
  t.after(() => {
    if (old) process.env.GITHUB_TOKEN = old;
    else delete process.env.GITHUB_TOKEN;
  });
  const comments = [],
    patches = [],
    calls = [];
  const state = { failClose: 0, prSha: sha };
  const fetchImpl = async (url, options = {}) => {
    const data = options.body ? JSON.parse(options.body) : {};
    calls.push({ url, data, method: options.method || 'GET' });
    if (url.includes('/pulls/'))
      return Response.json({
        head: { sha: state.prSha },
        base: { repo: { full_name: 'Review/destination' }, ref: 'release/one' }
      });
    if (url.includes('/comments')) {
      if (options.method === 'POST') comments.push({ body: data.body });
      return Response.json(comments);
    }
    if (options.method === 'PATCH') {
      if (data.state === 'closed' && state.failClose > 0) {
        state.failClose--;
        return Response.json({}, { status: 503 });
      }
      patches.push(data);
    }
    return Response.json({ labels: patches.at(-1)?.labels || ['prio:p1'] });
  };
  return { fetchImpl, state, comments, patches, calls };
}
function completion(pp, extra = {}) {
  return {
    type: 'task.result',
    passport_id: pp.id,
    task_id: pp.task_id,
    status: 'completed',
    exit_code: 0,
    accept_report: '已完成独立测试',
    pr_url: 'https://github.com/Review/destination/pull/9',
    acceptance: {
      reviewer: 'independent',
      verdict: 'passed',
      tests: [{ command: 'npm test', status: 'passed' }],
      artifact: 'accept.md',
      commit: sha,
      repo_url: 'https://github.com/Review/destination.git',
      pr_url: 'https://github.com/Review/destination/pull/9'
    },
    ...extra
  };
}

test('F01 F03 F06 F10 F15 — cross-repo review, independent evidence, retry and durable cleanup ACK', async (t) => {
  const gh = ghFixture(t);
  gh.state.failClose = 1;
  const { app, hook, connect } = await server(t, { fetchImpl: gh.fetchImpl });
  const n = await connect();
  await hook(10, 'opened', ['ready-for-dev']);
  const id = 'gh_Review_pool_10',
    p = await n.job(id);
  assert.equal(p.repo_url, 'https://github.com/Review/destination.git');
  assert.equal(p.base_branch, 'release/one');
  assert.equal(p.requires_acceptance, true);
  n.send({
    type: 'task.started',
    passport_id: p.id,
    task_id: id,
    actual_base_commit: 'ef'.repeat(20),
    base_branch: 'release/one'
  });
  await until(() => app.store.getTask(id).status === 'running');
  assert.equal(app.store.getPassport(p.id).base_commit, 'ef'.repeat(20));
  n.send(completion(p));
  await until(() => app.store.getTask(id).status === 'done');
  assert.equal(gh.comments.length, 1);
  assert.ok(gh.comments[0].body.includes('/pull/9'));
  assert.equal(gh.patches.at(-1).state, 'closed');
  assert.ok(gh.patches.at(-1).labels.includes('状态：已完成'));
  assert.equal(gh.calls.filter((x) => x.data.state === 'closed').length, 2);
  n.send(completion(p));
  await until(
    () => n.messages.filter((x) => x.type === 'task.result.ack' && x.passport_id === p.id).length >= 2
  );
  assert.ok(
    n.messages
      .filter((x) => x.passport_id === p.id && x.type === 'task.result.ack')
      .every((x) => x.cleanup === true)
  );
  const negative = async (num, input, status) => {
    await hook(num, 'opened', []);
    const other = await n.job('gh_Review_pool_' + num);
    n.send(completion(other, input));
    await until(() => app.store.getTask(other.task_id).status === status);
    await until(
      () =>
        app.store.db.prepare('SELECT delivered_at FROM task_results WHERE passport_id=?').get(other.id)
          ?.delivered_at
    );
  };
  await negative(11, { accept_report: '测试失败，未通过验收' }, 'failed');
  await negative(12, { acceptance: null }, 'waiting_clarification');
  gh.state.prSha = '00'.repeat(20);
  await negative(13, {}, 'waiting_clarification');
  assert.equal(gh.patches.filter((x) => x.state === 'closed').length, 1);
});

test('F04 F30 F42 F43 F44 — recover overdues, meter once and never publish a superseded answer', async (t) => {
  const dir = directory(t);
  let resolveModel;
  const first = await server(t, {
    directory: dir,
    lightWorkerHandler: () =>
      new Promise((resolve) => {
        resolveModel = resolve;
      })
  });
  const r = (await first.call('/api/mailbox/send', { content: '仅做本次整理', target_node: 'cloud' })).data;
  const pp = first.app.store.getPassport(r.passport_id);
  first.app.store.db.prepare('UPDATE passports SET max_tokens=10 WHERE id=?').run(pp.id);
  await first.call('/api/telemetry/ingest', metering(pp, 'start', 'model_routed'));
  await first.call('/api/telemetry/ingest', metering(pp, 'start', 'completed', 8));
  await first.call('/api/telemetry/ingest', metering(pp, 'start', 'completed', 8));
  assert.equal(first.app.store.getPassport(pp.id).used_tokens, 8);
  await first.call('/api/telemetry/ingest', metering(pp, 'pending', 'model_routed'));
  resolveModel('延迟返回的成功正文');
  await until(() => first.app.store.getTask(r.task_id).status === 'accepting');
  assert.equal(first.app.store.listInboxMessages({ threadId: r.thread_id }).length, 0);
  const forcedSettlement = createTaskSettlement({
    store: first.app.store, sendToNode: () => {}, emitTelemetry: () => {}, stopped: () => false
  });
  t.after(() => forcedSettlement.stop());
  first.app.store.updatePassportStatus(pp.id, 'revoked');
  forcedSettlement.record(pp, 'failed', 'fixture_explicit_revoke');
  await first.call('/api/telemetry/ingest', metering(pp, 'pending', 'completed', 2));
  await until(() => first.app.store.getTask(r.task_id).status === 'failed');
  const replies = first.app.store.listInboxMessages({ threadId: r.thread_id });
  assert.equal(replies.length, 1);
  assert.match(replies[0].content, /fixture_explicit_revoke/);
  assert.equal(first.app.store.getPassport(pp.id).used_tokens, 10);
  const n = await first.connect();
  const sent = (
    await first.call('/api/mailbox/send', { content: '记录一次现场检查。', target_node: 'fixture-worker' })
  ).data;
  const lost = await n.job(sent.task_id);
  first.app.store.db.prepare('UPDATE passports SET expires_at=? WHERE id=?').run(Date.now() - 1000, lost.id);
  await first.stop();
  const restarted = await server(t, { directory: dir, lightWorkerHandler: async () => '这是一条实际结果。' });
  await until(() => restarted.app.store.db.prepare('SELECT id FROM task_supervisions WHERE passport_id=?').get(lost.id));
  assert.equal(restarted.app.store.getTask(lost.task_id).status, 'dispatched');
  assert.equal(restarted.app.store.getPassport(lost.id).status, 'issued');
  assert.equal(restarted.app.store.listInboxMessages({ threadId: sent.thread_id }).length, 0);
  const good = (await restarted.call('/api/mailbox/send', { target_node: 'cloud', content: '计算 123+7。' }))
    .data;
  await until(() => restarted.app.store.getTask(good.task_id).status === 'done');
  const goodP = restarted.app.store.getPassport(good.passport_id);
  await restarted.call('/api/telemetry/ingest', metering(goodP, 'legacy-late', 'completed', 90000));
  assert.equal(restarted.app.store.getTask(good.task_id).status, 'done');
  assert.equal(restarted.app.store.listInboxMessages({ threadId: good.thread_id }).length, 1);
});

test('F07 F08 F16 F17 — edits, PR comments, pending gate, reopened and reviewed revisions', async (t) => {
  let verdict;
  const { app, hook, connect } = await server(t, {
    gateRunner: {
      processIssue: () =>
        new Promise((r) => {
          verdict = r;
        })
    }
  });
  await hook(1, 'opened', ['prio:p2']);
  await hook(1, 'edited', ['prio:p0'], { issue: { title: '新标题', body: '新正文' } });
  let task = app.store.getTask('gh_Review_pool_1');
  assert.equal(task.priority, 0);
  assert.equal(task.title, '新标题');
  assert.equal(task.body, '新正文');
  await hook(
    1,
    'created',
    ['prio:p0'],
    { issue: { title: '新标题', body: '新正文' }, other: { comment: { id: 11, body: '请使用蓝色按钮' } } },
    'issue_comment'
  );
  assert.match(app.store.getTask(task.id).body, /请使用蓝色按钮/);
  await hook(
    2,
    'created',
    [],
    {
      issue: { pull_request: { url: 'https://api.github.com/repos/Review/pool/pulls/2' } },
      other: { comment: { id: 12, body: '评审备注' } }
    },
    'issue_comment'
  );
  assert.equal(app.store.getTask('gh_Review_pool_2'), null);
  await hook(1, 'labeled', ['gate:pending']);
  await until(() => verdict);
  const n = await connect();
  await app.scheduler.tick();
  assert.equal(n.messages.filter((x) => x.type === 'task.dispatch').length, 0);
  verdict({ stage: 'l2_rejected', target_label: 'gate:needs-clarification' });
  await until(() => app.store.getTask('gate_Review_pool_1').status === 'waiting_clarification');
  assert.equal(app.store.getTask(task.id).status, 'waiting_clarification');
  await hook(1, 'closed', [], { issue: { state: 'closed' } });
  assert.equal(app.store.getTask(task.id).status, 'cancelled');
  await hook(1, 'reopened', []);
  const p = await n.job(task.id);
  await hook(1, 'labeled', ['gate:pending']);
  await until(() => app.store.getTask(task.id).version > app.store.getPassport(p.id).task_version);
  n.send(completion(p));
  await until(() => n.messages.some((m) => m.type === 'task.result.ack' && m.passport_id === p.id));
  assert.notEqual(app.store.getTask(task.id).status, 'done');
});

test('F09 F11 — cloud-origin GitHub delivery and recurring rounds', async (t) => {
  const gh = ghFixture(t);
  const { hook, app } = await server(t, {
    fetchImpl: gh.fetchImpl,
    longIntervalMs: 100,
    lightWorkerHandler: async () => '调研结果已形成。'
  });
  await hook(30, 'opened', ['仅云端执行', '长期挂载'], {
    issue: { title: '调研通知产品的展示方案', body: '比较三种通知文案并给出建议，无需访问外部资源。' }
  });
  await until(() => gh.comments.length >= 2);
  assert.equal(
    gh.patches.some((p) => p.state === 'closed'),
    false
  );
  assert.ok(gh.patches.some((p) => p.labels?.includes('状态：排队中')));
  assert.equal(
    app.store.db.prepare("SELECT count(*) n FROM mailbox_messages WHERE task_id='gh_Review_pool_30'").get().n,
    0
  );
});

test('F25 F26 F27 F28 F29 F31 F34 F35 F36 — consistent targets, readiness, thread context, registration and uninstall', async (t) => {
  const { app, connect, call } = await server(t, {
    lightWorkerHandler: async () => '第一轮唯一结果 GREEN-415。'
  });
  const sendMcp = async (args) =>
    JSON.parse(
      (
        await call('/mcp', {
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'send_to_nera', arguments: args }
        })
      ).data.result.content[0].text
    );
  const first = await sendMcp({ content: '输入初始数字 OAK-116。' });
  await until(() => app.store.getTask(first.task_id).status === 'done');
  assert.ok(['pending-local-node', 'cloud'].includes(first.assigned_node));
  assert.equal(app.store.db.prepare('SELECT node_id FROM passports WHERE task_id=? ORDER BY rowid DESC LIMIT 1').get(first.task_id)?.node_id, 'cloud');
  const auto = (await call('/api/mailbox/send', { content: '简单翻译', target_node: 'auto' })).data;
  await until(() => app.store.getTask(auto.task_id).status === 'done');
  const provision = (await call('/api/nodes/provision', { node_id: 'OLD' })).data;
  assert.equal((await call('/api/nodes/provision', { node_id: 'OLD' })).status, 409);
  assert.equal(provision.node_id, 'OLD');
  const n = await connect('LAB');
  const next = await sendMcp({
    thread_id: first.thread_id,
    target_node: 'LAB',
    content: '执行 workday-start，再复述我的首条消息。'
  });
  const p = await n.job(next.task_id);
  assert.match(p.prompt, /OAK-116/);
  assert.match(p.prompt, /GREEN-415/);
  assert.match(p.prompt, /## User Profile/);
  assert.doesNotMatch(p.prompt, /## memory\/index.md/);
  assert.match(p.prompt, /## .agents\/skills\/workday-start\/SKILL.md/);
  assert.doesNotMatch(p.prompt, /Commit and push your changes/);
  n.hb({ active_workers: 3, running_passports: undefined });
  await until(() => app.getNodesSnapshot().find((n) => n.node_id === 'LAB').occupied_workers === 3);
  n.hb({ execution_ready: false, missing_tools: ['claude'] });
  await until(() => app.getNodesSnapshot().find((n) => n.node_id === 'LAB').execution_ready === false);
  const notReady = await sendMcp({ target_node: 'LAB', content: '等指定执行器就绪' });
  assert.equal(notReady.status, 'queued');
  const stale = [{ node_id: 'LAB', online: true, last_seen: Date.now() - 120000, execution_ready: true }];
  assert.equal(resolveMailboxTarget('cloud', '改代码', 'npm test', stale), 'cloud');
  const removal = await call('/api/nodes/LAB', { uninstall: true }, 'DELETE');
  assert.equal(removal.status, 202);
  assert.equal(removal.data.uninstalled, false);
  const command = await until(() => n.messages.find((m) => m.type === 'node.uninstall'));
  n.send({
    type: 'node.uninstall.ack',
    node_id: 'LAB',
    ok: false,
    request_id: command.request_id,
    error: 'cleanup_failed'
  });
  await until(async () => (await call('/api/nodes/uninstall/' + command.request_id)).data.state === 'failed');
  assert.ok(app.store.listRegisteredNodes().some((n) => n.node_id === 'LAB'));
  const retry = await call('/api/nodes/LAB', { uninstall: true }, 'DELETE');
  n.send({ type: 'node.uninstall.ack', node_id: 'LAB', ok: true, request_id: retry.data.request_id });
  await until(async () => (await call('/api/nodes/uninstall/' + retry.data.request_id)).data.uninstalled);
  assert.ok(!app.store.listRegisteredNodes().some((n) => n.node_id === 'LAB'));
});

test('F18 F19 F20 F21 — gate write recovery, isolation of concurrent audits and paginated startup sweep', async (t) => {
  const dir = directory(t),
    comments = [],
    emails = [],
    labels = [],
    pages = [];
  let rejectPatch = true;
  const runner = createGateRunner({
    config: {
      stateFile: path.join(dir, 'state.json'),
      workspaceDir: dir,
      githubToken: 'fixture-token',
      neraTasksRepo: 'Review/pool',
      notifyToEmail: 'mail@fixture.invalid'
    },
    mailBridge: {
      sendReply: async (mail) => {
        emails.push(mail);
        return { delivered: true };
      }
    },
    fetchImpl: async (url, { method = 'GET', body } = {}) => {
      if (url.includes('labels=gate:pending') || url.endsWith('?page=2')) {
        pages.push(url);
        return Response.json(
          url.endsWith('?page=2')
            ? [{ number: 21 }]
            : Array.from({ length: 20 }, (_, i) => ({ number: i + 1 })),
          {
            headers: url.endsWith('?page=2')
              ? {}
              : { Link: '<https://api.github.com/repos/Review/pool/issues?page=2>; rel="next"' }
          }
        );
      }
      if (url.includes('/comments')) {
        if (method === 'POST') comments.push({ body: JSON.parse(body).body });
        return Response.json(comments);
      }
      if (method === 'PATCH') {
        if (rejectPatch) {
          rejectPatch = false;
          return Response.json({}, { status: 503 });
        }
        labels.push(JSON.parse(body));
      }
      return Response.json({});
    }
  });
  const bad = (n) => ({
    number: n,
    title: '需要完善的提案',
    body: 'here is the draft',
    labels: ['gate:pending']
  });
  await assert.rejects(runner.processIssue(bad(8)), /503/);
  const parallel = await Promise.all([
    runner.processIssue(bad(8)),
    runner.processIssue(bad(8)),
    runner.processIssue(bad(9))
  ]);
  assert.equal(parallel[0].stage, 'l1_failed');
  assert.equal(comments.length, 2);
  assert.equal(emails.length, 2);
  assert.equal(labels.length, 2);
  const saved = JSON.parse(fs.readFileSync(path.join(dir, 'state.json')));
  assert.deepEqual(Object.keys(saved.issues).sort(), ['8', '9']);
  const swept = [];
  await runner.pollPendingIssues(async (issue) => swept.push(issue.number));
  assert.equal(pages.length, 2);
  assert.equal(swept.length, 21);
  assert.equal(swept[20], 21);
  let poll = 0,
    audited = 0;
  const pending = bad(42);
  const { app } = await server(t, {
    gatePollMs: 30,
    gateRunner: {
      pollPendingIssues: async (observe) => {
        if (!poll++) await observe(pending, 'Review/pool');
      },
      processIssue: async () =>
        ++audited === 1
          ? { stage: 'upstream_unavailable', reason: 'model HTTP 503' }
          : { stage: 'l2_rejected', target_label: 'gate:needs-clarification' }
    }
  });
  await until(() => app.store.getTask('gate_Review_pool_42')?.status === 'retry_pending');
  await until(() => app.store.getTask('gate_Review_pool_42')?.status === 'waiting_clarification');
  assert.equal(audited, 2);
});

test('F22 F23 F24 — canonical target, complete Issue body, pagination and resumable batch receipts', async (t) => {
  const store = new NeraStore(':memory:');
  t.after(() => store.close());
  const creds = [],
    writes = [];
  const actions = [
    { action: 'get_issue', repo: 'Another/destination', issue_number: 2 },
    { action: 'list_issues', repo: 'Another/destination' },
    { action: 'create_issue', repo: 'Other/second', title: '交付清单' }
  ];
  let fail = true,
    plans = 0;
  const run = () =>
    executeGithubIssueTask(
      {
        id: 'plan-1',
        title: '查询 GitHub Issue',
        body: 'https://github.com/Another/destination/issues/2 的详细正文'
      },
      {
        store,
        magpieUrl: 'http://model.fixture',
        passport: { id: 'pp-demo' },
        getGithubToken: async (repo) => {
          creds.push(repo);
          return repo;
        },
        fetchImpl: async (url, options = {}) => {
          if (url.startsWith('http://model.fixture')) {
            plans++;
            return Response.json({ choices: [{ message: { content: JSON.stringify(actions) } }] });
          }
          if (url.endsWith('/issues/2'))
            return Response.json({
              number: 2,
              html_url: 'https://fixture.invalid/i/2',
              state: 'open',
              body: 'UNIQUE-BODY-274',
              labels: []
            });
          if (url.includes('/Other/second/issues?')) return Response.json([]);
          if (url.includes('per_page=100'))
            return Response.json(
              [
                { number: 6, pull_request: {} },
                { number: 7, title: 'first' }
              ],
              {
                headers: {
                  Link: '<https://api.github.com/repos/Another/destination/issues?page=2>; rel="next"'
                }
              }
            );
          if (url.includes('page=2')) return Response.json([{ number: 8, title: 'second' }]);
          assert.equal(options.headers.Authorization, 'Bearer Other/second');
          if (fail) {
            fail = false;
            return Response.json({}, { status: 503 });
          }
          writes.push(url);
          return Response.json({ number: 3, html_url: 'https://fixture.invalid/i/3', state: 'open',
            ...JSON.parse(options.body) });
        }
      }
    );
  await assert.rejects(run(), (e) => e.message.includes('/i/2') && e.message.includes('第 3 步'));
  const result = await run();
  assert.equal(plans, 1);
  assert.equal(writes.length, 1);
  assert.equal(creds[0], 'Another/destination');
  assert.equal(result.results[0].body, 'UNIQUE-BODY-274');
  assert.deepEqual(
    result.results[1].issues.map((i) => i.number),
    [7, 8]
  );
  assert.equal(result.results[2].url, 'https://fixture.invalid/i/3');
});

test('F25 F26 — cloud model sees only prior same-thread messages and the selected skill', async (t) => {
  const store = new NeraStore(':memory:');
  t.after(() => store.close());
  let prompt = '';
  const model = createLightWorker({
    store,
    fetchImpl: async (_url, opts) => {
      prompt = JSON.parse(opts.body)
        .messages.map((m) => m.content)
        .join('\n');
      return Response.json({ choices: [{ message: { content: '此轮回答含实际数据。' } }] });
    }
  });
  for (const [thread_id, content] of [
    ['own', 'MARKER-OWN'],
    ['other', 'MARKER-OTHER']
  ]) {
    const task = store.createTask({ source: 'mailbox', thread_id, title: '旧消息', body: content });
    store.createMailboxMessage({
      task_id: task.id,
      thread_id,
      channel: 'web',
      direction: 'inbound',
      sender: 'user',
      content
    });
    await model.runTask(task);
  }
  const next = store.createTask({
    source: 'mailbox',
    thread_id: 'own',
    title: '跟进',
    body: '使用 workday-start 接着处理先前问题。'
  });
  await model.runTask(next);
  assert.match(prompt, /MARKER-OWN/);
  assert.doesNotMatch(prompt, /MARKER-OTHER/);
  assert.match(prompt, /## .agents\/skills\/workday-start\/SKILL.md/);
});

test('F27 F28 F35 — an auto task queued before disconnect uses the same fresh-readiness rule on subsequent ticks', async (t) => {
  const store = new NeraStore(':memory:');
  t.after(() => store.close());
  const now = Date.now(),
    task = store.createTask({
      source: 'mailbox',
      title: '翻译',
      body: '一条简单的需求',
      target_node: 'auto'
    });
  let clock = now,
    node = {
      node_id: 'A',
      online: true,
      execution_ready: true,
      last_seen: now,
      max_workers: 1,
      active_workers: 1
    };
  const handled = [];
  const scheduler = createScheduler({
    store,
    getNodes: () => [node],
    sendToNode: () => assert.fail('busy/stale worker was dispatched'),
    nowFn: () => clock,
    lightWorker: {
      runTask: async (t) => {
        handled.push(t.id);
        store.updateTaskStatus(t.id, 'done');
      }
    }
  });
  await scheduler.tick();
  assert.deepEqual(handled, [task.id]);
  clock += 120000;
  node = { ...node, execution_ready: false, last_seen: clock };
  const direct = store.createTask({ source: 'mailbox', title: '等待 LAB', body: '请等待', target_node: 'A' });
  await scheduler.tick();
  assert.equal(store.getTask(direct.id).status, 'queued');
});

test('F01 F16 — pin the audited commit and reject results of an earlier specification', async (t) => {
  const { app, hook, connect } = await server(t, {
    gateRunner: {
      processIssue: async () => ({
        stage: 'passed',
        target_label: 'ready-for-dev',
        target_repo: 'Review/destination',
        base_branch: 'release/one',
        base_commit: sha
      })
    }
  });
  const node = await connect();
  await hook(61, 'opened', ['gate:pending']);
  const pp = await node.job('gh_Review_pool_61');
  assert.equal(pp.base_commit, sha);
  assert.equal(app.store.getPassport(pp.id).base_commit, sha);
  await hook(61, 'edited', ['gate:pending'], {
    issue: { body: 'revise the specification against its new baseline' }
  });
  await until(() => app.store.getTask(pp.task_id).version > app.store.getPassport(pp.id).task_version);
  node.send(completion(pp));
  await until(() => node.messages.some((m) => m.type === 'task.result.ack' && m.passport_id === pp.id));
  assert.notEqual(app.store.getTask(pp.task_id).status, 'done');
  assert.equal(app.store.db.prepare('SELECT outcome FROM task_results WHERE passport_id=?').get(pp.id)?.outcome, 'superseded');
});

test('F04 — migrated overdues explicitly await reconciliation and do not close the source', async (t) => {
  const dir = directory(t);
  const store = new NeraStore(path.join(dir, 'cloud.db'));
  const task = store.createTask({
    source: 'mailbox',
    thread_id: 'old-thread',
    title: '原有任务',
    body: '原始需求',
    status: 'dispatched',
    target_node: 'local'
  });
  const pp = store.createPassport({
    task_id: task.id,
    engine: 'claude-p',
    model_group: 'group/coding-fast',
    node_id: 'old-device'
  });
  store.db
    .prepare('UPDATE passports SET control_version=NULL,task_version=NULL,expires_at=? WHERE id=?')
    .run(Date.now() - 4000, pp.id);
  store.close();
  const { app } = await server(t, { directory: dir });
  await until(() => app.store.db.prepare('SELECT id FROM task_supervisions WHERE passport_id=?').get(pp.id));
  assert.equal(app.store.getTask(task.id).status, 'dispatched');
  assert.equal(app.store.getPassport(pp.id).status, 'issued');
  assert.equal(app.store.listInboxMessages({ threadId: 'old-thread' }).length, 0);
});

test('F24 — the mailbox entry resumes a failed batch step without creating a second Issue', async (t) => {
  const old = process.env.GITHUB_TOKEN;
  process.env.GITHUB_TOKEN = 'fixture';
  t.after(() => {
    if (old) process.env.GITHUB_TOKEN = old;
    else delete process.env.GITHUB_TOKEN;
  });
  let plans = 0,
    secondFailed = false;
  const created = [];
  const { app, call } = await server(t, {
    fetchImpl: async (url, options = {}) => {
      if (url.includes('/v1/chat/completions')) {
        plans++;
        return Response.json({
          choices: [
            {
              message: {
                content: JSON.stringify(
                  ['first', 'second'].map((title) => ({ action: 'create_issue', repo: 'Review/pool', title }))
                )
              }
            }
          ]
        });
      }
      if (options.method === 'POST') {
        const request = JSON.parse(options.body);
        if (request.title === 'second' && !secondFailed) {
          secondFailed = true;
          return Response.json({}, { status: 503 });
        }
        created.push({
          ...request,
          number: created.length + 1,
          html_url: 'https://fixture.invalid/issues/' + (created.length + 1),
          state: 'open'
        });
        return Response.json(created.at(-1));
      }
      return Response.json(created);
    }
  });
  const { data } = await call('/api/mailbox/send', {
    content: '创建两个 GitHub Issue 到 Review/pool。',
    target_node: 'cloud'
  });
  await until(() => app.store.getTask(data.task_id).status === 'done');
  assert.equal(plans, 1);
  assert.deepEqual(
    created.map((r) => r.title),
    ['first', 'second']
  );
  const replies = app.store.listInboxMessages({ threadId: data.thread_id });
  assert.equal(replies.length, 1);
  assert.match(replies[0].content, /issues\/1/);
  assert.match(replies[0].content, /issues\/2/);
});

test('legacy Gate migration requires agreement between stored label and final audit and remains stable at restart', async (t) => {
  const dir = directory(t),
    db = path.join(dir, 'cloud.db');
  const original = new NeraStore(db);
  const fixture = (key, stage, label, opts = {}) => {
    const id = 'gate_history_' + key;
    original.createTask({
      id,
      source: opts.source || 'github_issue',
      title: key,
      body: '历史正文',
      status: 'done',
      result_summary: label,
      target_node: 'cloud'
    });
    original.insertTelemetryEvent({
      task_id: id,
      layer: 'delivery',
      module: 'github-pr',
      event: stage,
      status: 'idle',
      payload: { stage, label }
    });
    if (opts.reopened)
      original.insertTelemetryEvent({
        task_id: id,
        layer: 'ingress',
        module: 'github-webhook',
        event: 'gate_started',
        status: 'running'
      });
    if (opts.mismatch)
      original.insertTelemetryEvent({
        task_id: id,
        layer: 'delivery',
        module: 'github-pr',
        event: 'passed',
        status: 'idle',
        payload: { stage: 'passed', label: 'ready-for-dev' }
      });
    return original.getTask(id);
  };
  const rejected = fixture('rejected', 'l2_rejected', 'gate:needs-clarification'),
    format = fixture('format', 'l1_failed', 'gate:needs-fix');
  const reviewAgain = fixture('later', 'l2_rejected', 'gate:needs-clarification', { reopened: true });
  const conflicting = fixture('conflicting', 'l2_rejected', 'gate:needs-clarification', { mismatch: true });
  const accepted = fixture('passed', 'passed', 'ready-for-dev');
  const simulated = fixture('mailbox', 'l2_rejected', 'gate:needs-clarification', { source: 'mailbox' });
  original.close();
  for (let i = 0; i < 2; i++) {
    const migrated = new NeraStore(db);
    assert.equal(migrated.getTask(rejected.id).status, 'waiting_clarification');
    assert.equal(migrated.getTask(format.id).status, 'gate_failed');
    for (const row of [reviewAgain, conflicting, accepted, simulated])
      assert.equal(migrated.getTask(row.id).status, 'done');
    for (const row of [rejected, format, reviewAgain, conflicting, accepted, simulated])
      assert.equal(migrated.getTask(row.id).updated_at, row.updated_at);
    assert.equal(migrated.getTaskTrace(rejected.id).events.length, 1);
    assert.equal(migrated.db.prepare('SELECT count(*) n FROM mailbox_messages').get().n, 0);
    migrated.close();
  }
});

test('two historical active jobs survive an upgrade; a pre-readiness client keeps its ID, counts, model and validated result path', async (t) => {
  const dir = directory(t),
    db = path.join(dir, 'cloud.db'),
    original = new NeraStore(db);
  const identity = original.registerNodeToken({
    node_id: 'EXISTING-NODE',
    os: 'linux',
    work_dir: '/old/work'
  });
  const ids = ['legacy-active-1', 'legacy-active-2'],
    pps = [];
  for (const id of ids) {
    const task = original.createTask({
      id,
      source: 'mailbox',
      thread_id: id + '-thread',
      title: id,
      body: 'read-only fixture',
      status: 'dispatched',
      target_node: 'EXISTING-NODE'
    });
    const pp = original.createPassport({
      task_id: id,
      node_id: 'EXISTING-NODE',
      engine: 'claude-p',
      model_group: 'group/coding-fast',
      max_duration_sec: 600
    });
    original.db.prepare('UPDATE passports SET control_version=NULL,task_version=NULL WHERE id=?').run(pp.id);
    pps.push(pp.id);
  }
  original.close();
  const { app, call } = await server(t, { directory: dir });
  const snapshot = await call('/api/console/snapshot'),
    recent = snapshot.data.recent_tasks.slice(0, 24);
  assert.ok(ids.every((id) => recent.some((t) => t.id === id && t.status === 'dispatched')));
  const origin = 'ws://127.0.0.1:' + app.server.address().port + '/ws/node';
  const ws = new WebSocket(origin, {
    headers: { 'X-Node-Id': identity.node_id, Authorization: 'Bearer ' + identity.token }
  });
  const messages = [];
  ws.on('message', (raw) => messages.push(JSON.parse(raw)));
  await once(ws, 'open');
  ws.send(
    JSON.stringify({
      type: 'node.heartbeat',
      node_id: identity.node_id,
      os: 'linux',
      work_dir: '/old/work',
      active_workers: 2,
      max_workers: 6,
      idle_seconds: 0,
      is_idle_ready: false,
      running_passports: pps
    })
  );
  await until(() => ids.every((id) => app.store.getTask(id).status === 'running'));
  assert.equal(app.getNodesSnapshot().find((n) => n.node_id === identity.node_id).occupied_workers, 2);
  const target = (
    await call('/api/mailbox/send', {
      content: '普通已注册设备的下一项任务。',
      target_repo: 'MadebyNight/other-repo',
      target_node: identity.node_id
    })
  ).data;
  const received = await until(() =>
    messages.find((m) => m.type === 'task.dispatch' && m.passport.task_id === target.task_id)
  );
  assert.equal(received.passport.model_group, 'group/coding-fast');
  assert.doesNotMatch(received.passport.prompt, /## NERA-SOUL/);
  assert.match(received.passport.prompt, /## User Profile/);
  ws.send(
    JSON.stringify({
      type: 'task.result',
      task_id: ids[0],
      passport_id: pps[0],
      status: 'completed',
      exit_code: 0,
      accept_report: '原设备已给出所需核查摘要。',
      completed_at: Date.now()
    })
  );
  await until(() => app.store.getTask(ids[0]).status === 'done');
  assert.equal(app.store.listInboxMessages({ threadId: ids[0] + '-thread' }).length, 1);
  assert.equal(app.store.getTask(ids[1]).status, 'running');
  assert.ok(!app.store.listInboxMessages({ threadId: ids[1] + '-thread' }).length);
});
