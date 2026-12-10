import test from 'node:test';
import assert from 'node:assert/strict';
import { isPureGithubIssueTask, requiresRepositoryTools } from '../cloud/github-issue-executor.mjs';
import { createScheduler, resolveMailboxTarget } from '../cloud/scheduler.mjs';
import { createLightWorker } from '../cloud/light-worker.mjs';
import { NeraStore } from '../cloud/db.mjs';

const inspection = {
  title: '同步 Nera 最新架构与代码进展',
  body: '请执行一次只读盘点，向我同步当前 Nera（MadebyNight/agent-memory 及关联运行环境）最新的代码、功能与架构状态，不要修改任何代码或配置。\n'
    + '查看最近 10-15 条 git log --oneline；梳理 cloud/、nera_gate/、github-issue-executor、门禁、通知、信箱等的职责划分。'
};

test('repository inspection and module identifiers never become a GitHub Issue action', () => {
  assert.equal(isPureGithubIssueTask(inspection.title, inspection.body), false);
  assert.equal(requiresRepositoryTools(inspection.title, inspection.body), true);
  for (const identifier of ['github-issue-executor', 'cloud/github-issue-executor.mjs', 'issue_parser.mjs', 'my-issues-module', 'labels.json']) {
    assert.equal(isPureGithubIssueTask('查看模块', `请解释 ${identifier} 的职责`), false, identifier);
  }
  for (const command of ['git log --oneline', 'git show HEAD', 'git diff', 'git status', 'git ls-files', 'git -C /workspace log --oneline', 'git --no-pager log']) {
    assert.equal(requiresRepositoryTools('只读检查', `执行 ${command}，不要改动文件。`), true, command);
  }
  assert.equal(requiresRepositoryTools('Inspect repository', 'Read repository structure and report the git history.'), true);
  assert.equal(isPureGithubIssueTask('查看仓库源码，然后在 Issue 评论', '请核对实际实现。'), false);
  assert.equal(requiresRepositoryTools('调研通知产品的展示方案', '<!-- nera-meta\ntarget_repo: Review/destination\nbase_branch: release/one\n-->'), false);
  for (const body of [
    '读取 cloud/scheduler.mjs 当前内容，说明路由规则。',
    '请读取 MadebyNight/agent-memory 的 README.md。',
    '查看仓库的目录和文件，分析架构。'
  ]) {
    assert.equal(requiresRepositoryTools('只读检查', body), true, body);
    assert.equal(resolveMailboxTarget('cloud', '只读检查', body, []), 'cloud', body);
    assert.equal(resolveMailboxTarget('cloud-worker', '只读检查', body, []), 'cloud-worker', body);
  }
});

test('actual Issue queries and writes still use the cloud Issue executor', () => {
  for (const [title, body] of [
    ['创建 Issue', '请在 MadebyNight/nera-tasks 创建一个新的 GitHub Issue 并打上 gate:pending 标签'],
    ['关闭 #4', '把 MadebyNight/nera-tasks 的 #4 issue 关闭并评论'],
    ['查看 GitHubIssue', '列出当前的 GitHubIssue'],
    ['查询记录', '查看 https://github.com/MadebyNight/nera-tasks/issues/4 的完整正文'],
    ['查询记录', '查看 https://github.com/MadebyNight/nera-tasks/issues?state=open 的记录'],
    ['查看这个仓库的所有 Issue', '列出当前未完成项'],
    ['查看 MadebyNight/nera-tasks 仓库里的 Issue #4 正文', '完整展示记录'],
    ['查看 issue #4，不要修改任何代码或配置', '只读取这个 Issue 的正文'],
    ['Review repo issues', 'List issues in this repository.'],
    ['创建一个任务', '请在 nera-tasks 新建一个待办任务'],
    ['创建一个任务', '在 MadebyNight/nera-tasks 新建任务：整理通知文案'],
    ['查询记录', '查看 MadebyNight/nera-tasks 当前待办'],
    ['查询记录', '查看 MadebyNight/agent-memory#4'],
    ['关闭记录', '关闭 MadebyNight/nera-tasks#4'],
    ['List issues.', 'List open issues.'],
    ['创建 Issue.', '创建一个空白记录'],
    ['查看单条', '查看#4'],
    ['List issues', 'List open issues in MadebyNight/nera-tasks']
  ]) {
    assert.equal(isPureGithubIssueTask(title, body), true, body);
    assert.equal(requiresRepositoryTools(title, body), false, body);
    assert.equal(resolveMailboxTarget('auto', title, body, []), 'cloud', body);
  }
});

test('an explicit cloud repository task queues for a tool-capable cloud worker even while offline', () => {
  const ready = { node_id: 'CLOUD-WORKER', node_type: 'cloud-worker', online: true, execution_ready: true, last_seen: Date.now() };
  for (const nodes of [[], [ready], [{ ...ready, online: false }], [{ ...ready, last_seen: Date.now() - 60000 }], [{ ...ready, execution_ready: false }], [{ ...ready, max_workers: 1, active_workers: 1 }]]) {
    assert.equal(resolveMailboxTarget('cloud', inspection.title, inspection.body, nodes), 'cloud');
    assert.equal(resolveMailboxTarget('cloud-worker', inspection.title, inspection.body, nodes), 'cloud-worker');
    assert.equal(resolveMailboxTarget('auto', inspection.title, inspection.body, nodes), 'cloud');
    assert.equal(resolveMailboxTarget('local', inspection.title, inspection.body, nodes), 'local');
    assert.equal(resolveMailboxTarget('cloud', '翻译一句话', 'Translate hello into Chinese.', nodes), 'cloud');
  }
});

test('persisted cloud inspection tasks use a worker and never fall back to a toolless response', async (t) => {
  const store = new NeraStore(':memory:');
  t.after(() => store.close());
  let lightCalls = 0;
  let nodes = [];
  const dispatched = [];
  const scheduler = createScheduler({
    store, getNodes: () => nodes, lightWorker: { runTask: async () => { lightCalls++; } },
    sendToNode: (id, message) => { dispatched.push({ id, passport: message.passport }); return true; }
  });
  const cloud = store.createTask({ ...inspection, source: 'mailbox', target_node: 'cloud-worker', engine: 'cloud-light', model_group: 'group/nera-brain' });
  const automatic = store.createTask({ ...inspection, source: 'mailbox', target_node: 'cloud-worker' });
  const ready = { node_id: 'CLOUD-WORKER', node_type: 'cloud-worker', online: true, execution_ready: true, last_seen: Date.now(), max_workers: 4 };
  for (const unavailable of [[], [{ ...ready, online: false }], [{ ...ready, last_seen: Date.now() - 60000 }], [{ ...ready, execution_ready: false }], [{ ...ready, active_workers: 4 }]]) {
    nodes = unavailable;
    await scheduler.tick();
    assert.equal(lightCalls, 0);
    assert.equal(store.getTask(cloud.id).target_node, 'cloud-worker');
    assert.equal(store.getTask(cloud.id).status, 'queued');
    assert.equal(store.getTask(automatic.id).status, 'queued');
  }
    assert.equal(store.getTask(cloud.id).engine, 'cloud-light');
    assert.equal(store.getTask(cloud.id).model_group, 'group/nera-brain');
    nodes = [{ node_id: 'CLOUD-WORKER', node_type: 'cloud-worker', online: true, execution_ready: true, last_seen: Date.now(), max_workers: 4 }];
  await scheduler.tick();
  assert.equal(lightCalls, 0);
  assert.equal(dispatched.length, 2);
  assert.ok(dispatched.every(item => item.id === 'CLOUD-WORKER' && item.passport.engine === 'claude-p'));
  assert.ok(dispatched.every(item => item.passport.model_group === 'group/coding-fast'));
  assert.ok(dispatched.every(item => item.passport.repo_url === 'https://github.com/MadebyNight/agent-memory.git'));
  assert.ok(dispatched.every(item => item.passport.prompt.includes('git log --oneline')));
  await scheduler.tick();
  assert.equal(dispatched.length, 2);
});

test('cloud-only GitHub repository work sheds light defaults and preserves explicit worker configuration', async (t) => {
  const store = new NeraStore(':memory:');
  t.after(() => store.close());
  const dispatched = [];
  const tasks = [
    store.createTask({ ...inspection, source: 'github_issue', target_node: 'cloud-worker', priority: 0, engine: 'cloud-light', model_group: 'group/nera-brain' }),
    store.createTask({ ...inspection, source: 'github_issue', target_node: 'cloud-worker', engine: 'claude-team', model_group: 'group/coding-heavy' }),
    store.createTask({ ...inspection, source: 'mailbox', target_node: 'cloud-worker', engine: 'cloud-light', model_group: 'group/nera-brain' })
  ];
  const scheduler = createScheduler({
    store,
    maxRepoConcurrency: 0,
    getNodes: () => [{ node_id: 'CLOUD-WORKER', node_type: 'cloud-worker', online: true, last_seen: Date.now(), max_workers: 10 }],
    lightWorker: { runTask: async () => assert.fail('repository work reached the light worker') },
    sendToNode: (_id, message) => { dispatched.push(message.passport); return true; }
  });
  await scheduler.tick();
  const passports = tasks.map(task => dispatched.find(passport => passport.task_id === task.id));
  assert.deepEqual(passports.map(passport => [passport.engine, passport.model_group]), [
    ['claude-team', 'group/coding-heavy'], ['claude-team', 'group/coding-heavy'], ['claude-p', 'group/coding-fast']
  ]);
});

test('cloud failures identify the executor and are recorded before the failure receipt', async (t) => {
  const store = new NeraStore(':memory:');
  t.after(() => store.close());
  const events = [];
  const worker = createLightWorker({
    store,
    emitTelemetry: event => events.push(event),
    handler: async () => { throw new Error('fixture_execution_error'); }
  });
  const task = store.createTask({ source: 'mailbox', title: '回答一个问题', body: 'test', thread_id: 'fixture-thread', target_node: 'cloud' });
  await assert.rejects(worker.runTask(task), /fixture_execution_error/);
  const failure = events.findIndex(event => event.event === 'error');
  const delivered = events.findIndex(event => event.layer === 'delivery');
  assert.ok(failure >= 0 && delivered > failure);
  assert.equal(events[failure].layer, 'execution');
  assert.equal(events[failure].module, 'cloud-worker');
  assert.equal(events[delivered].payload.outcome, 'failed');
  assert.equal(store.getTask(task.id).status, 'failed');
});
