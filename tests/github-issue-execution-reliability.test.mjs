import test from 'node:test';
import assert from 'node:assert/strict';
import { NeraStore, migrateGithubExecutionSchema } from '../cloud/db.mjs';
import { executeGithubIssueTask, isPureGithubIssueTask, requiresRepositoryTools } from '../cloud/github-issue-executor.mjs';
import { createScheduler } from '../cloud/scheduler.mjs';
import { createLightWorker } from '../cloud/light-worker.mjs';

const MODEL = 'http://model.fixture/v1/chat/completions';
const REPO = 'OtherOrg/widget';
const ISSUE_BASE = 'https://api.github.com/repos/' + REPO + '/issues';
const json = (value, init) => Response.json(value, init);
const issue = (number, extra = {}) => ({
  number, html_url: 'https://github.com/' + REPO + '/issues/' + number,
  title: 'fixture ' + number, body: 'fixture body', state: 'open', labels: [], assignees: [], ...extra
});
const modelPlan = (actions, extra = {}) => json({
  choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(actions) }, ...extra }],
  usage: { prompt_tokens: 8, completion_tokens: 12 }
});

function fixture(t, input = {}) {
  const store = new NeraStore(':memory:');
  t.after(() => store.close());
  const task = store.createTask({
    id: 'fixture-task', source: 'mailbox', title: '查看 GitHub Issue #4', body: '查看 #4 的详细信息',
    target_repo: REPO, target_node: 'cloud', ...input
  });
  return { store, task };
}

function execute(task, store, actions, github, extra = {}) {
  return executeGithubIssueTask(task, {
    store, magpieUrl: 'http://model.fixture', getGithubToken: async repo => 'token:' + repo,
    fetchImpl: async (url, options) => url === MODEL ? modelPlan(actions) : github(url, options),
    ...extra
  });
}

function scheduledContinuation(t, { fetchImpl, getGithubToken = async repo => 'token:' + repo }) {
  const { store, task: previous } = fixture(t, {
    title: '查看Issue', body: '查看 OtherOrg/widget#4 的所有评论',
    target_repo: null, thread_id: 'scheduler-issue-thread', status: 'done'
  });
  const task = store.createTask({ source: 'mailbox', title: '继续', body: '继续，按刚才步骤执行。',
    thread_id: previous.thread_id, target_node: 'cloud' });
  store.createMailboxMessage({ task_id: task.id, thread_id: task.thread_id, direction: 'inbound',
    channel: 'chatgpt_mcp', sender: 'fixture-user', content: task.body });
  const worker = createLightWorker({ store, magpieUrl: 'http://model.fixture', getGithubToken, fetchImpl });
  t.after(() => worker.stop());
  let completion, promptTask;
  const scheduler = createScheduler({
    store, getNodes: () => [], sendToNode: () => assert.fail('Issue continuation reached a host worker'),
    lightWorker: { runTask: task => { promptTask = task; completion = worker.runTask(task); return completion; } }
  });
  return { store, task, previous, scheduler, get completion() { return completion; }, get promptTask() { return promptTask; } };
}

function legacySchema(store, { attempted = true } = {}) {
  store.db.exec('DROP TABLE github_steps');
  store.db.exec('DROP TABLE github_job_retries');
  store.db.exec('DROP TABLE github_runs');
  store.db.exec(`CREATE TABLE github_steps (
    task_id TEXT NOT NULL, step INTEGER NOT NULL, plan TEXT NOT NULL, result TEXT,
    ${attempted ? 'attempted_at INTEGER,' : ''} PRIMARY KEY(task_id,step)
  )`);
  store.db.exec(`CREATE TABLE github_job_retries (
    task_id TEXT PRIMARY KEY REFERENCES tasks(id), attempts INTEGER NOT NULL DEFAULT 0,
    next_attempt INTEGER NOT NULL, last_error TEXT NOT NULL
  )`);
}

test('Issue classification requires an Issue or task-pool object and preserves repository detection', () => {
  for (const body of [
    '给网页添加标题标签', '查看 HTML 标签', '查看网页中的 HTML 标签',
    '创建 Docker 镜像并打上 latest 标签', 'Add a label to this HTML heading',
    'List labels.', '查看 github-issue-executor 的职责', '查看 cloud/github-issue-executor.mjs',
    '查看 issue_parser.mjs', '查看 my-issues-module', '读取 labels.json', '更新 label-utils.mjs'
  ]) assert.equal(isPureGithubIssueTask('', body), false, body);
  for (const body of [
    '创建 GitHub Issue 并添加 bug 标签', '更新 Issue #4 的负责人',
    '查看 #4 的所有评论', '查看 OtherOrg/widget#4',
    '查看 https://github.com/OtherOrg/widget/issues/4', 'List issues.',
    '查看 issue #4，不要修改任何代码或配置', '请在 nera-tasks 创建一个待办任务',
    '在 MadebyNight/nera-tasks 新建任务：整理通知文案', '查看 MadebyNight/nera-tasks 当前待办'
  ]) assert.equal(isPureGithubIssueTask('', body), true, body);
  assert.equal(typeof requiresRepositoryTools, 'function');
  assert.equal(requiresRepositoryTools('', '读取 cloud/scheduler.mjs，查看 git log --oneline，不要修改任何代码或配置。'), true);
  assert.equal(isPureGithubIssueTask('查看 Issue #4 并修改源码', ''), false);
});

test('resolved task repository controls planner default, credentials and REST; explicit steps may cross repositories', async t => {
  const { task, store } = fixture(t);
  const credentials = [], requests = [];
  const actions = [
    { action: 'get_issue', issue_number: 4 },
    { action: 'get_issue', repo: 'ThirdOrg/second', issue_number: 9 },
    { action: 'get_issue', issue_number: 5 }
  ];
  const result = await execute(task, store, actions, () => assert.fail('custom fetch expected'), {
    getGithubToken: async repo => { credentials.push(repo); return 'token:' + repo; },
    fetchImpl: async (url, options) => {
      if (url === MODEL) {
        const prompt = JSON.parse(options.body).messages[0].content;
        assert.ok(prompt.includes('默认仓库是 OtherOrg/widget'));
        assert.equal(prompt.includes('默认 MadebyNight/nera-tasks'), false);
        return modelPlan(actions);
      }
      requests.push({ url, token: options.headers.Authorization });
      const number = Number(url.split('/').pop());
      const target = url.includes('/ThirdOrg/second/') ? 'ThirdOrg/second' : REPO;
      return json(issue(number, { html_url: 'https://github.com/' + target + '/issues/' + number }));
    }
  });
  assert.deepEqual(credentials, [REPO, 'ThirdOrg/second']);
  assert.deepEqual(requests, [
    { url: ISSUE_BASE + '/4', token: 'Bearer token:' + REPO },
    { url: 'https://api.github.com/repos/ThirdOrg/second/issues/9', token: 'Bearer token:ThirdOrg/second' },
    { url: ISSUE_BASE + '/5', token: 'Bearer token:' + REPO }
  ]);
  assert.deepEqual(result.results.map(row => row.repo), [REPO, 'ThirdOrg/second', REPO]);
  assert.equal(result.tokens, 20);
  const storedPlans = store.db.prepare('SELECT plan FROM github_steps ORDER BY step').all().map(row => JSON.parse(row.plan));
  assert.deepEqual(storedPlans.map(row => row.repo), [REPO, 'ThirdOrg/second', REPO]);
});

test('an entirely explicit cross-repository plan needs credentials only for its actual target', async t => {
  const { task, store } = fixture(t);
  const requested = [];
  const result = await execute(task, store, [{ action: 'get_issue', repo: 'ThirdOrg/second', issue_number: 4 }],
    async (url, options) => {
      assert.equal(url, 'https://api.github.com/repos/ThirdOrg/second/issues/4');
      assert.equal(options.headers.Authorization, 'Bearer third-token');
      return json(issue(4, { html_url: 'https://github.com/ThirdOrg/second/issues/4' }));
    }, { getGithubToken: async repo => { requested.push(repo); return repo === 'ThirdOrg/second' ? 'third-token' : ''; } });
  assert.deepEqual(requested, ['ThirdOrg/second']);
  assert.equal(result.results[0].number, 4);
});

test('Issue execution uses repository metadata inherited by the shared thread resolver', async t => {
  const { task: previous, store } = fixture(t, { thread_id: 'context-thread', title: '查看 OtherOrg/widget 的 Issue #4', body: '查看 #4 的正文' });
  store.updateTaskStatus(previous.id, 'done');
  const task = store.createTask({ source: 'mailbox', title: '继续', body: '继续，查看刚才 Issue 的所有评论', thread_id: previous.thread_id, target_node: 'cloud' });
  const result = await execute(task, store, [{ action: 'list_comments', issue_number: 4 }], async (url, options) => {
    assert.ok(url.startsWith(ISSUE_BASE + '/4/comments?'));
    assert.equal(options.headers.Authorization, 'Bearer token:' + REPO);
    return json([]);
  });
  assert.equal(result.results[0].repo, REPO);
});

test('real scheduler to light worker to Issue executor preserves inherited prompts and checkpoints the persisted task', async t => {
  const requests = [], credentials = [];
  let messages;
  const run = scheduledContinuation(t, {
    getGithubToken: async repo => { credentials.push(repo); return 'token:' + repo; },
    fetchImpl: async (url, options) => {
      requests.push(url);
      if (url === MODEL) {
        messages = JSON.parse(options.body).messages;
        return modelPlan([{ action: 'list_comments', issue_number: 4 }]);
      }
      assert.equal(url, ISSUE_BASE + '/4/comments?per_page=100');
      assert.equal(options.headers.Authorization, 'Bearer token:' + REPO);
      return json([{ id: 21, html_url: issue(4).html_url + '#issuecomment-21', body: 'INHERITED-COMMENT-21' }]);
    }
  });
  await run.scheduler.tick();
  assert.ok(run.completion);
  await run.completion;
  assert.notEqual(run.promptTask.title, run.task.title);
  assert.notEqual(run.promptTask.body, run.task.body);
  assert.ok(messages[0].content.includes('默认仓库是 ' + REPO));
  assert.ok(messages[1].content.includes(run.previous.body));
  assert.ok(messages[1].content.includes(run.task.body));
  assert.deepEqual(credentials, [REPO]);
  assert.deepEqual(requests, [MODEL, ISSUE_BASE + '/4/comments?per_page=100']);
  const current = run.store.getTask(run.task.id);
  assert.equal(current.title, run.task.title);
  assert.equal(current.body, run.task.body);
  assert.equal(current.status, 'done');
  const replies = run.store.listInboxMessages({ threadId: run.task.thread_id });
  assert.equal(replies.length, 1);
  assert.ok(replies[0].content.includes('INHERITED-COMMENT-21'));
  assert.equal(run.store.db.prepare('SELECT COUNT(*) AS n FROM github_runs WHERE task_id=?').get(run.task.id).n, 1);
  const resumed = await execute(current, run.store, [], null, {
    fetchImpl: async () => assert.fail('the raw persisted task should resume the same completed checkpoint')
  });
  assert.equal(resumed.results[0].comments[0].body, 'INHERITED-COMMENT-21');
  assert.equal(run.store.db.prepare('SELECT COUNT(*) AS n FROM github_runs WHERE task_id=?').get(run.task.id).n, 1);
});

test('real scheduled Issue continuations still fence version, persisted-body and repository changes plus cancellation before later writes', async t => {
  for (const change of ['version', 'body', 'repository', 'cancel']) {
    let enter, release;
    const entered = new Promise(resolve => { enter = resolve; });
    const pending = new Promise(resolve => { release = resolve; });
    let modelRequests = 0, githubRequests = 0;
    const run = scheduledContinuation(t, { fetchImpl: async (url, options) => {
      if (url === MODEL) {
        modelRequests++;
        assert.ok(JSON.parse(options.body).messages[1].content.includes('查看 OtherOrg/widget#4 的所有评论'));
        return modelPlan([
          { action: 'list_comments', issue_number: 4 },
          { action: 'comment_issue', issue_number: 4, comment: 'STALE-CONTINUATION-MUST-NOT-WRITE' }
        ]);
      }
      githubRequests++;
      assert.equal(options.method, undefined);
      enter();
      return pending;
    } });
    const ready = entered.then(() => 'reading');
    try {
      await run.scheduler.tick();
      assert.ok(run.completion);
      // Before the fix, completion rejects before the model or REST read.
      const state = await Promise.race([ready, run.completion.then(() => 'completed')]);
      assert.equal(state, 'reading', change);
      if (change === 'version') run.store.db.prepare('UPDATE tasks SET version=version+1 WHERE id=?').run(run.task.id);
      if (change === 'body') run.store.db.prepare("UPDATE tasks SET body='查看 OtherOrg/widget#5 的正文' WHERE id=?").run(run.task.id);
      if (change === 'repository') run.store.db.prepare("UPDATE tasks SET target_repo='ThirdOrg/changed' WHERE id=?").run(run.task.id);
      if (change === 'cancel') run.store.updateTaskStatus(run.task.id, 'cancelled');
      release(json([]));
      if (['body', 'repository'].includes(change)) await assert.rejects(run.completion, /github_task_superseded/, change);
      else assert.equal((await run.completion).aborted, true, change);
      assert.equal(modelRequests, 1, change);
      assert.equal(githubRequests, 1, 'no late comment write after ' + change);
      const rows = run.store.db.prepare('SELECT result FROM github_steps WHERE task_id=? ORDER BY step').all(run.task.id);
      assert.equal(rows.length, 2, change);
      assert.ok(rows.every(row => row.result === null), change);
      assert.equal(run.store.db.prepare('SELECT completed_at FROM github_runs WHERE task_id=?').get(run.task.id).completed_at, null, change);
      if (change === 'cancel') assert.equal(run.store.getTask(run.task.id).status, 'cancelled');
      if (['cancel', 'version'].includes(change)) assert.equal(run.store.listInboxMessages({ threadId: run.task.thread_id }).length, 0, change);
    } finally { release(json([])); }
  }
});

test('list_comments reads every page with comment bodies and authors', async t => {
  const { task, store } = fixture(t, { body: '查看 #4 的所有评论' });
  const requests = [];
  const comment = id => ({ id, html_url: 'https://github.com/' + REPO + '/issues/4#issuecomment-' + id,
    body: '评论 ' + id, user: { login: 'fixture-user' }, created_at: '2026-12-01T10:00:00Z' });
  const result = await execute(task, store, [{ action: 'list_comments', issue_number: 4, since: '2026-11-30T00:00:00Z', per_page: 1, page: 1 }],
    async url => {
      requests.push(url);
      const query = new URL(url).searchParams;
      if (requests.length === 1) {
        assert.equal(query.get('since'), '2026-11-30T00:00:00Z');
        assert.equal(query.get('per_page'), '1');
        assert.equal(query.get('page'), '1');
        return json([comment(1)], { headers: { Link: '<' + ISSUE_BASE + '/4/comments?per_page=1&page=2>; rel="next"' } });
      }
      assert.equal(query.get('page'), '2');
      return json([comment(2)]);
    });
  assert.equal(requests.length, 2);
  assert.deepEqual(result.results[0].comments.map(row => [row.body, row.user]), [['评论 1', 'fixture-user'], ['评论 2', 'fixture-user']]);
  assert.equal(result.results[0].count, 2);
});

test('create and edit forward assignees and every advertised edit field including explicit clears', async t => {
  const { task, store } = fixture(t);
  const actions = [
    { action: 'create_issue', title: '交付', body: '正文', labels: ['bug'], assignees: ['fixture-user'], milestone: 7 },
    { action: 'edit_issue', issue_number: 4, title: '已更新', body: '', labels: [], assignees: ['fixture-user'], milestone: null, state: 'closed', state_reason: 'completed' },
    { action: 'edit_issue', issue_number: 4, assignees: [], state_reason: null }
  ];
  const requests = [];
  await execute(task, store, actions, async (url, options) => {
    const body = JSON.parse(options.body);
    requests.push({ url, method: options.method, body });
    return json(issue(options.method === 'POST' ? 8 : 4, body));
  });
  assert.equal(requests[0].method, 'POST');
  assert.deepEqual(requests[0].body.assignees, ['fixture-user']);
  assert.equal(requests[0].body.milestone, 7);
  assert.match(requests[0].body.body, /^正文\n\n<!-- nera-action:/);
  assert.deepEqual(requests[1], { url: ISSUE_BASE + '/4', method: 'PATCH', body: {
    title: '已更新', body: '', labels: [], assignees: ['fixture-user'], milestone: null, state: 'closed', state_reason: 'completed'
  } });
  assert.deepEqual(requests[2].body, { assignees: [], state_reason: null });
});

test('real light worker does not complete an HTTP 200 close whose state and assignees were not applied, then resumes the same step', async t => {
  const { task, store } = fixture(t, { title: '更新 Issue #4', body: '把负责人改为 fixture-user 并关闭 Issue #4', thread_id: 'postcondition-thread' });
  store.createMailboxMessage({ task_id: task.id, thread_id: task.thread_id, direction: 'inbound',
    channel: 'chatgpt_mcp', sender: 'fixture-user', content: task.body });
  let plans = 0, patches = 0;
  const worker = createLightWorker({ store, magpieUrl: 'http://model.fixture', getGithubToken: async () => 'fixture-token',
    fetchImpl: async (url, options) => {
      if (url === MODEL) { plans++; return modelPlan([{ action: 'close_issue', issue_number: 4, assignees: ['fixture-user'] }]); }
      assert.equal(url, ISSUE_BASE + '/4');
      assert.equal(options.method, 'PATCH');
      assert.deepEqual(JSON.parse(options.body), { assignees: ['fixture-user'], state: 'closed' });
      patches++;
      return json(issue(4, patches === 1 ? { state: 'open', assignees: [] } : { state: 'closed', assignees: [{ login: 'Fixture-User' }] }));
    }
  });
  t.after(() => worker.stop());
  const first = await worker.runTask(task);
  assert.equal(first.retry, true);
  assert.equal(store.getTask(task.id).status, 'retry_pending');
  const step = store.db.prepare('SELECT * FROM github_steps WHERE task_id=?').get(task.id);
  assert.equal(step.result, null);
  assert.equal(step.confirmed_at, null);
  assert.equal(store.db.prepare('SELECT completed_at FROM github_runs WHERE task_id=?').get(task.id).completed_at, null);
  assert.equal(store.listInboxMessages({ threadId: task.thread_id }).length, 0);
  store.updateTaskStatus(task.id, 'queued');
  await worker.runTask(store.getTask(task.id));
  assert.equal(plans, 1);
  assert.equal(patches, 2);
  assert.equal(store.getTask(task.id).status, 'done');
  assert.ok(store.db.prepare('SELECT confirmed_at FROM github_steps WHERE task_id=?').get(task.id).confirmed_at);
  const replies = store.listInboxMessages({ threadId: task.thread_id });
  assert.equal(replies.length, 1);
  assert.match(replies[0].content, /"state": "closed"/);
});

test('persistent HTTP-success mismatches exhaust a bounded light retry and deliver failure without confirming steps', async t => {
  const { task, store } = fixture(t, { title: '关闭 Issue #4', body: '关闭 #4 并指派 fixture-user', thread_id: 'postcondition-failure' });
  let plans = 0, patches = 0;
  const worker = createLightWorker({ store, magpieUrl: 'http://model.fixture', maxRetries: 1,
    getGithubToken: async () => 'fixture-token', fetchImpl: async (url, options) => {
      if (url === MODEL) { plans++; return modelPlan([{ action: 'close_issue', issue_number: 4, assignees: ['fixture-user'] }]); }
      assert.equal(options.method, 'PATCH');
      patches++;
      return json(issue(4, { state: 'open', assignees: [] }));
    }
  });
  t.after(() => worker.stop());
  assert.equal((await worker.runTask(task)).retry, true);
  store.updateTaskStatus(task.id, 'queued');
  await assert.rejects(worker.runTask(store.getTask(task.id)), /请求字段未确认生效/);
  assert.equal(plans, 1);
  assert.equal(patches, 2);
  assert.equal(store.getTask(task.id).status, 'failed');
  assert.equal(store.db.prepare('SELECT confirmed_at FROM github_steps').get().confirmed_at, null);
  assert.equal(store.db.prepare('SELECT completed_at FROM github_runs').get().completed_at, null);
  const replies = store.listInboxMessages({ threadId: task.thread_id });
  assert.equal(replies.length, 1);
  assert.match(replies[0].content, /任务执行失败[\s\S]*请求字段未确认生效/);
  assert.doesNotMatch(replies[0].content, /已在云端直接执行 GitHub Issue 操作/);
});

test('every explicit edit, close and reopen field is checked, including missing fields and clear values', async t => {
  const cases = [
    [{ action: 'edit_issue', title: 'wanted' }, { title: 'old' }],
    [{ action: 'edit_issue', body: 'wanted' }, { body: 'old' }],
    [{ action: 'edit_issue', body: '' }, { body: 'not cleared' }],
    [{ action: 'edit_issue', labels: ['bug'] }, { labels: [] }],
    [{ action: 'edit_issue', labels: [] }, { labels: [{ name: 'still-here' }] }],
    [{ action: 'edit_issue', labels: [] }, { labels: null }],
    [{ action: 'edit_issue', assignees: ['fixture-user'] }, { assignees: [] }],
    [{ action: 'edit_issue', assignees: [] }, { assignees: [{ login: 'still-here' }] }],
    [{ action: 'edit_issue', assignees: [] }, { assignees: null }],
    [{ action: 'edit_issue', milestone: 7 }, { milestone: { number: 8 } }],
    [{ action: 'edit_issue', milestone: null }, { milestone: { number: 8 } }],
    [{ action: 'edit_issue', state: 'closed' }, { state: 'open' }],
    [{ action: 'close_issue' }, { state: 'open' }],
    [{ action: 'reopen_issue' }, { state: 'closed' }],
    [{ action: 'edit_issue', state_reason: 'completed' }, { state_reason: 'not_planned' }],
    [{ action: 'edit_issue', state_reason: null }, { state_reason: 'completed' }]
  ];
  for (const [index, [fields, response]] of cases.entries()) {
    const { task, store } = fixture(t, { id: 'mismatch-' + index });
    const action = { ...fields, issue_number: 4 };
    await assert.rejects(execute(task, store, [action], async () => json(issue(4, response))),
      error => error.retryable && /请求字段未确认生效/.test(error.message), JSON.stringify(fields));
    const row = store.db.prepare('SELECT result,confirmed_at FROM github_steps').get();
    assert.equal(row.result, null);
    assert.equal(row.confirmed_at, null);
    assert.equal(store.db.prepare('SELECT completed_at FROM github_runs').get().completed_at, null);
  }
  for (const [index, fields] of [
    { title: 'wanted' }, { body: '' }, { labels: [] }, { assignees: [] }, { milestone: null }, { state: 'closed' }, { state_reason: null }
  ].entries()) {
    const { task, store } = fixture(t, { id: 'missing-field-' + index });
    await assert.rejects(execute(task, store, [{ action: 'edit_issue', issue_number: 4, ...fields }],
      async () => json({ number: 4, html_url: issue(4).html_url })), /请求字段未确认生效/);
  }
});

test('postcondition comparison handles label/user sets, milestone objects, newline normalization and explicit clears', async t => {
  const { task, store } = fixture(t);
  const actions = [
    { action: 'create_issue', title: 'Normalized', body: 'line one\r\nline two', labels: ['BUG', 'Ready', 'BUG'], assignees: ['FIXTURE-USER'], milestone: '7' },
    { action: 'edit_issue', issue_number: '4', labels: ['BUG', 'Ready'], assignees: ['FIXTURE-USER', 'Second'], milestone: '7', body: 'one\r\ntwo', state_reason: 'completed' },
    { action: 'reopen_issue', issue_number: 4, state_reason: 'reopened' },
    { action: 'edit_issue', issue_number: 4, body: '', labels: [], assignees: [], milestone: null, state_reason: null }
  ];
  const result = await execute(task, store, actions, async (_url, options) => {
    const request = JSON.parse(options.body);
    const base = issue(options.method === 'POST' ? 8 : 4);
    if (request.title) return json({ ...base, ...request, body: request.body.replace(/\r\n/g, '\n'),
      labels: [{ name: 'ready' }, { name: 'bug' }], assignees: [{ login: 'fixture-user' }], milestone: { number: 7 } });
    if (request.milestone === 7) return json({ ...base, ...request, body: 'one\ntwo',
      labels: ['ready', 'bug'], assignees: [{ login: 'second' }, { login: 'fixture-user' }], milestone: { number: '7' } });
    if (request.state) return json({ ...base, state: 'open', state_reason: null });
    return json({ ...base, body: null, labels: [], assignees: [], milestone: null, state_reason: null });
  });
  assert.equal(result.results.length, 4);
  assert.ok(store.db.prepare('SELECT confirmed_at FROM github_steps').all().every(row => row.confirmed_at));
});

test('old cached HTTP-success results are revalidated and repaired instead of inheriting confirmed completion', async t => {
  const { task, store } = fixture(t);
  const action = { action: 'close_issue', issue_number: 4, assignees: ['fixture-user'] };
  await execute(task, store, [action], async () => json(issue(4, { state: 'closed', assignees: ['fixture-user'] })));
  const wrong = { action: 'close_issue', repo: REPO, number: 4, url: issue(4).html_url, state: 'open', assignees: [], labels: [], body: '', milestone: null };
  store.db.prepare('UPDATE github_steps SET result=?').run(JSON.stringify(wrong));
  await assert.rejects(execute(task, store, [], async () => json(issue(4))), /请求字段未确认生效/);
  assert.equal(store.db.prepare('SELECT result FROM github_steps').get().result, null);
  assert.equal(store.db.prepare('SELECT confirmed_at FROM github_steps').get().confirmed_at, null);
  assert.equal(store.db.prepare('SELECT completed_at FROM github_runs').get().completed_at, null);
  await execute(task, store, [], async () => json(issue(4, { state: 'closed', assignees: ['fixture-user'] })));
  assert.ok(store.db.prepare('SELECT completed_at FROM github_runs').get().completed_at);
});

test('pre-postcondition cached clears are replayed once even when old projections invented empty defaults', async t => {
  const { task, store } = fixture(t);
  const action = { action: 'edit_issue', issue_number: 4, body: '', labels: [], assignees: [], milestone: null };
  let patches = 0;
  const applied = async () => { patches++; return json(issue(4, { body: null, labels: [], assignees: [], milestone: null })); };
  await execute(task, store, [action], applied);
  store.db.prepare('UPDATE github_steps SET plan=?').run(JSON.stringify({ ...action, repo: REPO }));
  await execute(task, store, [], applied);
  assert.equal(patches, 2);
  assert.equal(JSON.parse(store.db.prepare('SELECT plan FROM github_steps').get().plan)._nera_postconditions, 1);
  await execute(task, store, [], () => assert.fail('newly verified clears should reuse the same step'));
});

for (const kind of ['create_issue', 'comment_issue']) {
  test('real light ' + kind + ' with an unapplied body/marker recovers the same object without another POST', async t => {
    const { task, store } = fixture(t, { id: 'light-postcondition-' + kind, thread_id: 'marker-' + kind,
      title: '创建 GitHub Issue 并评论', body: '完成请求并返回真实链接' });
    let remote, sent, plans = 0, posts = 0, patches = 0;
    const action = kind === 'create_issue'
      ? { action: kind, title: 'Requested title', body: 'Requested body', labels: ['bug'], assignees: ['fixture-user'], milestone: 7 }
      : { action: kind, issue_number: 4, comment: 'Requested comment' };
    const worker = createLightWorker({ store, magpieUrl: 'http://model.fixture', getGithubToken: async () => 'fixture-token',
      fetchImpl: async (url, options) => {
        if (url === MODEL) { plans++; return modelPlan([action]); }
        if (options.method === 'POST') {
          posts++;
          sent = JSON.parse(options.body);
          remote = kind === 'create_issue' ? issue(19, { title: 'NOT APPLIED', body: 'NO MARKER', labels: [], assignees: [], milestone: null })
            : { id: 21, html_url: issue(4).html_url + '#issuecomment-21', body: 'NO MARKER OR REQUESTED COMMENT' };
          return json(remote, { status: 201 });
        }
        const target = kind === 'create_issue' ? ISSUE_BASE + '/19' : ISSUE_BASE + '/comments/21';
        assert.equal(url, target);
        if (options.method === 'PATCH') {
          patches++;
          const patch = JSON.parse(options.body);
          assert.equal(patch.body, sent.body);
          remote = kind === 'create_issue' ? { ...remote, ...patch, labels: [{ name: 'BUG' }], assignees: [{ login: 'Fixture-User' }], milestone: { number: 7 } }
            : { ...remote, ...patch };
        }
        return json(remote);
      }
    });
    t.after(() => worker.stop());
    assert.equal((await worker.runTask(task)).retry, true);
    assert.equal(store.getTask(task.id).status, 'retry_pending');
    const checkpoint = store.db.prepare('SELECT * FROM github_steps WHERE task_id=?').get(task.id);
    assert.equal(checkpoint.result, null);
    assert.equal(checkpoint.confirmed_at, null);
    assert.ok(JSON.parse(checkpoint.plan)._nera_delivery.url);
    assert.equal(store.db.prepare('SELECT completed_at FROM github_runs WHERE task_id=?').get(task.id).completed_at, null);
    assert.equal(store.listInboxMessages({ threadId: task.thread_id }).length, 0);
    store.updateTaskStatus(task.id, 'queued');
    await worker.runTask(store.getTask(task.id));
    assert.equal(plans, 1);
    assert.equal(posts, 1);
    assert.equal(patches, 1);
    assert.equal(store.getTask(task.id).status, 'done');
    assert.ok(remote.body.includes(checkpoint.marker));
    assert.ok(remote.body.startsWith(kind === 'create_issue' ? action.body : action.comment));
    assert.equal(store.listInboxMessages({ threadId: task.thread_id }).length, 1);
  });
}

test('marker reconciliation verifies and repairs the original comment body after a lost POST response', async t => {
  const { task, store } = fixture(t);
  const action = { action: 'comment_issue', issue_number: 4, comment: 'Required comment' };
  let marker, remote, posts = 0, patches = 0;
  const fetchImpl = async (url, options) => {
    if (url === MODEL) return modelPlan([action]);
    if (options.method === 'POST') {
      posts++;
      marker = JSON.parse(options.body).body.match(/<!-- nera-action:[^>]+ -->/)[0];
      remote = { id: 12, html_url: issue(4).html_url + '#issuecomment-12', body: 'Missing requested text\n\n' + marker };
      return { ok: true, status: 201, json: async () => { throw new TypeError('terminated'); } };
    }
    if (options.method === 'PATCH') {
      patches++;
      assert.equal(url, ISSUE_BASE + '/comments/12');
      remote.body = JSON.parse(options.body).body;
      return json(remote);
    }
    assert.equal(url, ISSUE_BASE + '/4/comments?per_page=100');
    return json([remote]);
  };
  await assert.rejects(execute(task, store, [action], null, { fetchImpl }), /github_result_unconfirmed/);
  await execute(task, store, [], null, { fetchImpl });
  assert.equal(posts, 1);
  assert.equal(patches, 1);
  assert.equal(remote.body, action.comment + '\n\n' + marker);
});

test('an acknowledged comment without a marker or usable id never falls through to a duplicate POST', async t => {
  const { task, store } = fixture(t);
  let posts = 0;
  const fetchImpl = async (url, options) => {
    if (url === MODEL) return modelPlan([{ action: 'comment_issue', issue_number: 4, comment: 'Required text' }]);
    if (options.method === 'POST') { posts++; return json({ html_url: 'https://fixture.invalid/comment-without-id', body: 'Wrong body' }, { status: 201 }); }
    assert.equal(url, ISSUE_BASE + '/4/comments?per_page=100');
    return json([]);
  };
  await assert.rejects(execute(task, store, [], null, { fetchImpl }), /请求字段未确认生效/);
  await assert.rejects(execute(task, store, [], null, { fetchImpl }), /停止重复 POST/);
  assert.equal(posts, 1);
  assert.equal(store.db.prepare('SELECT result FROM github_steps').get().result, null);
});

test('a complete write body lost with its marker absent never permits a duplicate create', async t => {
  const { task, store } = fixture(t);
  let posts = 0;
  const fetchImpl = async (url, options) => {
    if (url === MODEL) return modelPlan([{ action: 'create_issue', title: 'Unconfirmed remote write' }]);
    if (options.method === 'POST') {
      posts++;
      return { ok: true, status: 201, json: async () => { throw new TypeError('terminated'); } };
    }
    return json([]);
  };
  await assert.rejects(execute(task, store, [], null, { fetchImpl }), /github_result_unconfirmed/);
  await assert.rejects(execute(task, store, [], null, { fetchImpl }), /停止重复 POST/);
  assert.equal(posts, 1);
  assert.equal(store.db.prepare('SELECT result FROM github_steps').get().result, null);
});

test('a POST transport loss also preserves its attempt and does not repeat without a matching marker', async t => {
  const { task, store } = fixture(t);
  let posts = 0;
  const fetchImpl = async (url, options) => {
    if (url === MODEL) return modelPlan([{ action: 'create_issue', title: 'Possibly committed' }]);
    if (options.method === 'POST') { posts++; throw new TypeError('fetch failed after remote write'); }
    return json([]);
  };
  await assert.rejects(execute(task, store, [], null, { fetchImpl }), /fetch failed/);
  const checkpoint = JSON.parse(store.db.prepare('SELECT plan FROM github_steps').get().plan)._nera_delivery;
  assert.equal(checkpoint.attempted, true);
  await assert.rejects(execute(task, store, [], null, { fetchImpl }), /停止重复 POST/);
  assert.equal(posts, 1);
});

test('a definite rejected create may retry the persisted plan after marker reconciliation finds no delivery', async t => {
  const { task, store } = fixture(t);
  let posts = 0, reads = 0;
  const fetchImpl = async (url, options) => {
    if (url === MODEL) return modelPlan([{ action: 'create_issue', title: 'Retry definite rejection' }]);
    if (options.method === 'POST') {
      posts++;
      return posts === 1 ? json({}, { status: 503 }) : json(issue(8, JSON.parse(options.body)));
    }
    reads++;
    return json([]);
  };
  await assert.rejects(execute(task, store, [], null, { fetchImpl }), /HTTP 503/);
  const result = await execute(task, store, [], null, { fetchImpl });
  assert.equal(result.results[0].number, 8);
  assert.equal(posts, 2);
  assert.equal(reads, 1);
});

for (const kind of ['create_issue', 'comment_issue']) {
  test(kind + ' preserves a partial delivery identity before rejecting an incomplete successful object', async t => {
    const { task, store } = fixture(t, { id: 'partial-identity-' + kind });
    const action = kind === 'create_issue' ? { action: kind, title: 'Required title', body: 'Required body' }
      : { action: kind, issue_number: 4, comment: 'Required comment' };
    let remote, sent, posts = 0;
    const fetchImpl = async (url, options) => {
      if (url === MODEL) return modelPlan([action]);
      if (options.method === 'POST') {
        posts++;
        sent = JSON.parse(options.body);
        remote = kind === 'create_issue' ? issue(19, { ...sent, labels: null })
          : { id: 21, ...sent };
        // The create has a malformed explicit field; the comment lacks its URL.
        return json(kind === 'create_issue' ? { ...remote, assignees: {} } : remote, { status: 201 });
      }
      assert.equal(options.method, undefined);
      assert.equal(url, kind === 'create_issue' ? ISSUE_BASE + '/19' : ISSUE_BASE + '/comments/21');
      return json(kind === 'create_issue' ? issue(19, sent)
        : { ...remote, html_url: issue(4).html_url + '#issuecomment-21' });
    };
    await assert.rejects(execute(task, store, [action], null, { fetchImpl }), /github_result_unconfirmed/);
    const step = store.db.prepare('SELECT plan,result,confirmed_at FROM github_steps').get();
    assert.ok(JSON.parse(step.plan)._nera_delivery);
    assert.equal(step.result, null);
    assert.equal(step.confirmed_at, null);
    await execute(task, store, [], null, { fetchImpl });
    assert.equal(posts, 1);
  });
}

test('label additions and removals require the actual requested membership, including bodyless DELETE verification', async t => {
  const { task, store } = fixture(t);
  const add = [{ action: 'add_labels', issue_number: 4, labels: ['BUG', 'Ready'] }];
  await assert.rejects(execute(task, store, add, async () => json([{ name: 'bug' }])), /标签未生效/);
  assert.equal(store.db.prepare('SELECT confirmed_at FROM github_steps').get().confirmed_at, null);
  const added = await execute(task, store, add, async () => json([{ name: 'other' }, { name: 'ready' }, { name: 'bug' }]));
  assert.deepEqual(added.results[0].labels, ['other', 'ready', 'bug']);
  for (const [index, status] of [200, 204, 404].entries()) {
    const next = fixture(t, { id: 'remove-label-' + index });
    let effective = false, deletes = 0, gets = 0;
    const github = async (url, options) => {
      if (options.method === 'DELETE') {
        deletes++;
        if (status === 204 || status === 404) return new Response(null, { status });
        return json(effective ? [{ name: 'keep' }] : [{ name: 'BUG' }]);
      }
      gets++;
      assert.equal(url, ISSUE_BASE + '/4/labels?per_page=100');
      return json(effective ? [{ name: 'keep' }] : [{ name: 'BUG' }]);
    };
    const actions = [{ action: 'remove_labels', issue_number: 4, labels: ['bug'] }];
    await assert.rejects(execute(next.task, next.store, actions, github), /标签仍存在/, String(status));
    assert.equal(next.store.db.prepare('SELECT result FROM github_steps').get().result, null);
    effective = true;
    const removed = await execute(next.task, next.store, actions, github);
    assert.deepEqual(removed.results[0].removed, ['bug']);
    assert.deepEqual(removed.results[0].labels, ['keep']);
    assert.equal(deletes, 2);
    assert.ok(gets >= 1);
  }
});

test('list_issues sends filters and pagination parameters and excludes pull requests on every page', async t => {
  const { task, store } = fixture(t, { body: '列出 bug 标签且指派 fixture-user 的 open issues' });
  const filters = { state: 'open', labels: ['bug', 'ready'], assignee: 'fixture-user', creator: 'author', mentioned: 'reviewer',
    milestone: 'none', since: '2026-11-30T12:00:00Z', sort: 'updated', direction: 'asc', per_page: 2, page: 3 };
  const requests = [];
  const result = await execute(task, store, [{ action: 'list_issues', ...filters }], async url => {
    requests.push(url);
    const parsed = new URL(url);
    assert.equal(parsed.pathname, '/repos/' + REPO + '/issues');
    if (requests.length === 1) {
      for (const [key, value] of Object.entries(filters))
        assert.equal(parsed.searchParams.get(key), Array.isArray(value) ? value.join(',') : String(value), key);
      return json([issue(1), { ...issue(2), pull_request: {} }], {
        headers: { Link: '<' + ISSUE_BASE + '?state=open&labels=bug%2Cready&assignee=fixture-user&page=4>; rel="next"' }
      });
    }
    assert.equal(parsed.searchParams.get('page'), '4');
    return json([issue(3)]);
  });
  assert.equal(requests.length, 2);
  assert.deepEqual(result.results[0].issues.map(row => row.number), [1, 3]);
  assert.equal(result.results[0].count, 2);
});

test('unknown actions, unknown fields, invalid values and empty operations fail before any REST write or checkpoint', async t => {
  const { task, store } = fixture(t);
  const invalid = [
    { action: 'transfer_issue', issue_number: 4 },
    { action: 'edit_issue', issue_number: 4, assignee: 'fixture-user' },
    { action: 'edit_issue', issue_number: 4 },
    { action: 'edit_issue', issue_number: 4, due_date: 'tomorrow' },
    { action: 'get_issue', issue_number: 4, include_comments: true },
    { action: 'list_issues', author: 'fixture-user' },
    { action: 'list_issues', state: 'pending' },
    { action: 'list_issues', labels: [] },
    { action: 'list_comments', issue_number: 4, per_page: 101 },
    { action: 'list_comments', issue_number: 4, page: 0 },
    { action: 'add_labels', issue_number: 4, labels: [] },
    { action: 'remove_labels', issue_number: 4 },
    { action: 'create_issue', body: 'missing title' },
    { action: 'comment_issue', issue_number: 4, comment: '' },
    { action: 'close_issue', issue_number: 4, state: 'open' },
    { action: 'get_issue', issue_number: 4, number: 5 },
    { action: 'get_issue', issue_number: 4, repo: 'not-a-repo' }
  ];
  for (const action of invalid) {
    await assert.rejects(execute(task, store, [
      { action: 'create_issue', title: '这一步也不能先写入' }, action
    ], () => assert.fail('invalid plan reached GitHub REST')), error => error.retryable === true && /invalid_github_plan/.test(error.message));
    assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM github_steps').get().n, 0, JSON.stringify(action));
  }
  assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM github_runs').get().n, 1);
});

test('non-final model states and malformed/empty plans remain retryable without persisting partial actions', async t => {
  const { task, store } = fixture(t);
  const content = JSON.stringify([{ action: 'get_issue', issue_number: 4 }]);
  const invalid = [
    ...['length', 'tool_calls', 'content_filter', 'function_call'].map(finish_reason => ({ choices: [{ finish_reason, message: { content } }] })),
    { stop_reason: 'max_tokens', content: [{ type: 'text', text: content }] },
    { choices: [{ finish_reason: 'stop', message: { content, tool_calls: [{ id: 'tool-1' }] } }] },
    { choices: [{ finish_reason: 'stop', message: { content: '[]' } }] },
    { choices: [{ finish_reason: 'stop', message: { content: '{}' } }] },
    { choices: [{ finish_reason: 'stop', message: { content: '[{"action":' } }] },
    { choices: [{ finish_reason: 'stop', message: { content: '' } }] }
  ];
  for (const response of invalid) {
    await assert.rejects(execute(task, store, [], () => assert.fail('incomplete plan reached REST'), {
      fetchImpl: async url => { assert.equal(url, MODEL); return json(response); }
    }), error => error.retryable === true);
    assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM github_steps').get().n, 0);
  }
  const result = await execute(task, store, [{ action: 'get_issue', issue_number: 4 }], async () => json(issue(4)));
  assert.equal(result.results[0].number, 4);
  assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM github_runs').get().n, 1);
});

for (const kind of ['create_issue', 'comment_issue']) {
  test(kind + ' 2xx body TypeError is unconfirmed and a retry finds its marker across pages without writing twice', async t => {
    const { task, store } = fixture(t);
    const action = kind === 'create_issue' ? { action: kind, title: '只创建一次' } : { action: kind, issue_number: 4, comment: '只评论一次' };
    let plans = 0, writes = 0, reads = 0, marker, sentBody;
    const fetchImpl = async (url, options) => {
      if (url === MODEL) { plans++; return modelPlan([action]); }
      if (options.method === 'POST') {
        writes++;
        sentBody = JSON.parse(options.body).body;
        marker = sentBody.match(/<!-- nera-action:[^>]+ -->/)[0];
        return { ok: true, status: 201, json: async () => { throw new TypeError('terminated'); } };
      }
      reads++;
      assert.equal(options.headers.Authorization, 'Bearer token:' + REPO);
      const secondPage = url.includes('page=2');
      if (!secondPage) return json([], { headers: { Link: '<' + ISSUE_BASE + (kind === 'comment_issue' ? '/4/comments' : '') + '?page=2>; rel="next"' } });
      return json([kind === 'create_issue' ? issue(9, { title: action.title, body: sentBody }) : {
        id: 21, html_url: 'https://github.com/' + REPO + '/issues/4#issuecomment-21', body: sentBody
      }]);
    };
    await assert.rejects(execute(task, store, [action], null, { fetchImpl }), error => error.retryable && /github_result_unconfirmed/.test(error.message));
    const incomplete = store.db.prepare('SELECT * FROM github_steps').get();
    assert.equal(incomplete.result, null);
    assert.ok(incomplete.attempted_at);
    assert.equal(store.db.prepare('SELECT completed_at FROM github_runs').get().completed_at, null);
    const result = await execute(task, store, [action], null, { fetchImpl });
    assert.equal(writes, 1);
    assert.equal(reads, 2);
    assert.equal(plans, 1);
    assert.equal(result.results[0].number, kind === 'create_issue' ? 9 : 4);
    assert.match(kind === 'create_issue' ? result.results[0].url : result.results[0].comment_url, /github\.com/);
    assert.ok(store.db.prepare('SELECT completed_at FROM github_runs').get().completed_at);
  });
}

test('missing success delivery fields do not complete create, comment, get or edit steps', async t => {
  for (const action of [
    { action: 'create_issue', title: 'missing link' },
    { action: 'comment_issue', issue_number: 4, comment: 'missing link' },
    { action: 'get_issue', issue_number: 4 },
    { action: 'edit_issue', issue_number: 4, assignees: ['fixture-user'] }
  ]) {
    const { task, store } = fixture(t, { id: 'missing-' + action.action });
    await assert.rejects(execute(task, store, [action], async () => json({ number: 4 })), error => error.retryable && /github_result_unconfirmed/.test(error.message));
    assert.equal(store.db.prepare('SELECT result FROM github_steps').get().result, null);
  }
});

test('get and update body truncation, JSON syntax loss and wrong-repository delivery links remain unconfirmed', async t => {
  for (const action of [{ action: 'get_issue', issue_number: 4 }, { action: 'edit_issue', issue_number: 4, assignees: ['fixture-user'] }]) {
    const { task, store } = fixture(t, { id: 'body-loss-' + action.action });
    await assert.rejects(execute(task, store, [action], async () => ({
      ok: true, status: 200, json: async () => { throw new SyntaxError('Unexpected end of JSON input'); }
    })), error => error.retryable && /github_result_unconfirmed/.test(error.message));
    assert.equal(store.db.prepare('SELECT result FROM github_steps').get().result, null);
    await assert.rejects(execute(task, store, [action], async () => json(issue(4, { html_url: 'https://github.com/Wrong/repo/issues/4' }))), /github_result_unconfirmed/);
    assert.equal(store.db.prepare('SELECT result FROM github_steps').get().result, null);
    const recovered = await execute(task, store, [action], async () => json(issue(4, action.assignees ? { assignees: [{ login: 'fixture-user' }] } : {})));
    assert.equal(recovered.results[0].number, 4);
  }
});

test('retry in one round reuses the plan and completed writes while preserving its retry budget', async t => {
  const { task, store } = fixture(t);
  const actions = [{ action: 'create_issue', title: '只写一次' }, { action: 'get_issue', issue_number: 4 }];
  let plans = 0, writes = 0, fail = true;
  const fetchImpl = async (url, options) => {
    if (url === MODEL) { plans++; return modelPlan(actions); }
    if (options.method === 'POST') { writes++; return json(issue(8, JSON.parse(options.body))); }
    if (fail) { fail = false; return json({}, { status: 503 }); }
    return json(issue(4));
  };
  await assert.rejects(execute(task, store, actions, null, { fetchImpl }), /第 2 步.*503[\s\S]*issues\/8/);
  store.db.prepare("UPDATE github_job_retries SET attempts=4,last_error='fixture failure' WHERE task_id=?").run(task.id);
  const result = await execute(task, store, actions, null, { fetchImpl });
  assert.equal(plans, 1);
  assert.equal(writes, 1);
  assert.equal(result.results.length, 2);
  assert.equal(store.db.prepare('SELECT attempts FROM github_job_retries').get().attempts, 4);
  assert.equal(store.db.prepare('SELECT retry_attempts FROM github_runs').get().retry_attempts, 4);
});

test('new specification version replans, retains historical deliveries and resets the new round retry budget once', async t => {
  const { task, store } = fixture(t);
  let plans = 0, writes = 0;
  const fetchImpl = async (url, options) => {
    if (url === MODEL) {
      plans++;
      return modelPlan([{ action: 'create_issue', title: plans === 1 ? '旧规格' : '新规格' }]);
    }
    writes++;
    assert.equal(JSON.parse(options.body).title, writes === 1 ? '旧规格' : '新规格');
    return json(issue(writes, JSON.parse(options.body)));
  };
  await execute(task, store, [], null, { fetchImpl });
  store.db.prepare("UPDATE github_job_retries SET attempts=6,last_error='exhausted' WHERE task_id=?").run(task.id);
  store.db.prepare("UPDATE tasks SET version=2,body='创建新规格 Issue',status='queued' WHERE id=?").run(task.id);
  const revised = store.getTask(task.id);
  const result = await execute(revised, store, [], null, { fetchImpl });
  assert.equal(result.results[0].number, 2);
  assert.equal(plans, 2);
  assert.equal(writes, 2);
  assert.equal(store.db.prepare('SELECT attempts FROM github_job_retries').get().attempts, 0);
  const runs = store.db.prepare('SELECT * FROM github_runs ORDER BY generation').all();
  assert.deepEqual(runs.map(run => [run.task_version, run.retry_attempts]), [[1, 6], [2, 0]]);
  const checkpoints = store.db.prepare('SELECT marker,result FROM github_steps ORDER BY rowid').all();
  assert.notEqual(checkpoints[0].marker, checkpoints[1].marker);
  assert.equal(JSON.parse(checkpoints[0].result).number, 1);
  store.db.prepare('UPDATE github_job_retries SET attempts=2 WHERE task_id=?').run(task.id);
  await execute(revised, store, [], () => assert.fail('completed same-round checkpoint should be reused'), {
    fetchImpl: async () => assert.fail('completed same-round checkpoint should not replan')
  });
  assert.equal(store.db.prepare('SELECT attempts FROM github_job_retries').get().attempts, 2);
});

test('the specification fingerprint prevents stale plan reuse even if an editor failed to bump task.version', async t => {
  const { task, store } = fixture(t);
  await execute(task, store, [{ action: 'get_issue', issue_number: 4 }], async () => json(issue(4)));
  store.db.prepare("UPDATE tasks SET body='查看 #5 的正文' WHERE id=?").run(task.id);
  const revised = store.getTask(task.id);
  const result = await execute(revised, store, [{ action: 'get_issue', issue_number: 5 }], async url => {
    assert.equal(url, ISSUE_BASE + '/5');
    return json(issue(5));
  });
  assert.equal(result.results[0].number, 5);
  assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM github_runs').get().n, 2);
});

test('long-running scheduled rounds refresh queries; incomplete retries stay in the same round', async t => {
  const { task, store } = fixture(t, { is_long_running: 1, body: '列出 open issues' });
  let plans = 0, reads = 0, fail = true;
  const fetchImpl = async url => {
    if (url === MODEL) { plans++; return modelPlan([{ action: 'list_issues', state: 'open' }]); }
    reads++;
    if (fail) { fail = false; return json({}, { status: 503 }); }
    return json([issue(reads)]);
  };
  const passport = { id: 'pp-first', task_version: 1 };
  await assert.rejects(execute(task, store, [], null, { fetchImpl, passport }), /503/);
  store.db.prepare('UPDATE github_job_retries SET attempts=3 WHERE task_id=?').run(task.id);
  const first = await execute(task, store, [], null, { fetchImpl, passport: { id: 'pp-retry', task_version: 1 } });
  assert.equal(first.results[0].issues[0].number, 2);
  assert.equal(plans, 1);
  await execute(task, store, [], null, { fetchImpl, passport: { id: 'pp-retry', task_version: 1 } });
  assert.equal(reads, 2);
  store.db.prepare("UPDATE tasks SET next_run_at=100,status='queued' WHERE id=?").run(task.id);
  const next = await execute(store.getTask(task.id), store, [], null, { fetchImpl, passport: { id: 'pp-next', task_version: 1 } });
  assert.equal(next.results[0].issues[0].number, 3);
  assert.equal(plans, 2);
  assert.equal(store.db.prepare('SELECT attempts FROM github_job_retries').get().attempts, 0);
  assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM github_runs').get().n, 2);
});

test('a completed recurring run with a fresh passport starts a new round even without a new schedule key', async t => {
  const { task, store } = fixture(t, { is_long_running: 1 });
  let plans = 0, reads = 0;
  const fetchImpl = async url => {
    if (url === MODEL) { plans++; return modelPlan([{ action: 'list_issues' }]); }
    return json([issue(++reads)]);
  };
  await execute(task, store, [], null, { fetchImpl, passport: { id: 'pp-one' } });
  const result = await execute(task, store, [], null, { fetchImpl, passport: { id: 'pp-two' } });
  assert.equal(result.results[0].issues[0].number, 2);
  assert.equal(plans, 2);
});

test('a recurring task interrupted after REST completion keeps its completed run until delivery is confirmed', async t => {
  const { task, store } = fixture(t, { is_long_running: 1 });
  const passport = () => store.createPassport({ task_id: task.id, node_id: 'cloud', engine: 'cloud-light', model_group: 'group/nera-brain', status: 'active' });
  let plans = 0, writes = 0;
  const fetchImpl = async (url, options) => {
    if (url === MODEL) { plans++; return modelPlan([{ action: 'create_issue', title: '当前轮只写一次' }]); }
    assert.equal(options.method, 'POST');
    return json(issue(++writes, JSON.parse(options.body)));
  };
  const firstPassport = passport();
  await execute(task, store, [], null, { fetchImpl, passport: firstPassport });
  store.completePassportIfActive(firstPassport.id, 'expired');
  const secondPassport = passport();
  await execute(task, store, [], null, { fetchImpl, passport: secondPassport });
  assert.equal(writes, 1);
  assert.equal(plans, 1);
  assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM github_runs').get().n, 1);
  store.db.prepare('INSERT INTO task_results(passport_id,task_id,outcome,summary,created_at,delivered_at) VALUES(?,?,?,?,?,?)')
    .run(secondPassport.id, task.id, 'done', '本轮已交付', 100, 101);
  store.completePassportIfActive(secondPassport.id, 'completed');
  await execute(task, store, [], null, { fetchImpl, passport: passport() });
  assert.equal(writes, 2);
  assert.equal(plans, 2);
});

test('direct recurring invocations without a passport start a new round only after success', async t => {
  const { task, store } = fixture(t, { is_long_running: 1 });
  let reads = 0;
  const github = async () => json([issue(++reads)]);
  const actions = [{ action: 'list_issues' }];
  const first = await execute(task, store, actions, github);
  const second = await execute(task, store, actions, github);
  assert.equal(first.results[0].issues[0].number, 1);
  assert.equal(second.results[0].issues[0].number, 2);
  assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM github_runs').get().n, 2);
});

test('late responses from a superseded specification cannot complete or overwrite the new run', async t => {
  const { task, store } = fixture(t);
  let release;
  let entered;
  const ready = new Promise(resolve => { entered = resolve; });
  const pending = new Promise(resolve => { release = resolve; });
  const first = execute(task, store, [{ action: 'get_issue', issue_number: 4 }], async () => { entered(); return pending; });
  await ready;
  store.db.prepare("UPDATE tasks SET version=2,body='查看 #5' WHERE id=?").run(task.id);
  const revised = store.getTask(task.id);
  const second = await execute(revised, store, [{ action: 'get_issue', issue_number: 5 }], async () => json(issue(5)));
  release(json(issue(4)));
  await assert.rejects(first, /github_task_superseded/);
  assert.equal(second.results[0].number, 5);
  const runs = store.db.prepare('SELECT id,completed_at FROM github_runs ORDER BY generation').all();
  assert.equal(runs[0].completed_at, null);
  assert.ok(runs[1].completed_at);
  assert.equal(store.db.prepare('SELECT result FROM github_steps WHERE run_id=?').get(runs[0].id).result, null);
  await assert.rejects(execute(task, store, [], () => assert.fail('stale task reached REST')), /github_task_superseded/);
  assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM github_runs').get().n, 2);
});

test('legacy schema migration preserves completed writes and reconciles attempted comments with the original marker', async t => {
  const { task, store } = fixture(t);
  legacySchema(store);
  const create = { action: 'create_issue', repo: REPO, title: '已完成' };
  const comment = { action: 'comment_issue', repo: REPO, issue_number: 4, comment: '已发送但回包丢失' };
  store.db.prepare('INSERT INTO github_steps(task_id,step,plan,result,attempted_at) VALUES(?,?,?,?,?)')
    .run(task.id, 0, JSON.stringify(create), JSON.stringify({ action: 'create_issue', number: 8, url: issue(8).html_url,
      title: create.title, body: '<!-- nera-action:' + task.id + ':0 -->' }), 100);
  store.db.prepare('INSERT INTO github_steps(task_id,step,plan,attempted_at) VALUES(?,?,?,?)')
    .run(task.id, 1, JSON.stringify(comment), 101);
  store.db.prepare('INSERT INTO github_job_retries(task_id,attempts,next_attempt,last_error) VALUES(?,3,100,?)').run(task.id, 'legacy retry');
  migrateGithubExecutionSchema(store.db);
  migrateGithubExecutionSchema(store.db);
  const requests = [];
  const result = await execute(task, store, [], null, { fetchImpl: async (url, options) => {
    assert.notEqual(url, MODEL);
    requests.push(url);
    assert.equal(options.method, undefined);
    if (url === ISSUE_BASE + '/8') return json(issue(8, { title: '已完成', body: '<!-- nera-action:' + task.id + ':0 -->' }));
    assert.equal(url, ISSUE_BASE + '/4/comments?per_page=100');
    return json([{ html_url: issue(4).html_url + '#issuecomment-7', body: comment.comment + '\n\n<!-- nera-action:' + task.id + ':1 -->' }]);
  } });
  assert.equal(requests.length, 2);
  assert.equal(result.results[0].number, 8);
  assert.match(result.results[1].comment_url, /issuecomment-7/);
  assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM github_runs').get().n, 1);
  assert.equal(store.db.prepare('SELECT marker FROM github_steps WHERE step=1').get().marker, '<!-- nera-action:' + task.id + ':1 -->');
  assert.equal(store.db.prepare('SELECT attempts FROM github_job_retries').get().attempts, 3);
  assert.equal(store.db.prepare('SELECT retry_attempts FROM github_runs').get().retry_attempts, 3);
});

test('migration preserves legacy row count and markers but is not writable by the old executor INSERT', t => {
  const { task, store } = fixture(t);
  legacySchema(store);
  for (const [step, action] of [
    [0, { action: 'create_issue', repo: REPO, title: '旧创建' }],
    [1, { action: 'comment_issue', repo: REPO, issue_number: 4, comment: '旧评论' }],
    [2, { action: 'get_issue', repo: REPO, issue_number: 4 }]
  ]) store.db.prepare('INSERT INTO github_steps(task_id,step,plan,result,attempted_at) VALUES(?,?,?,?,?)')
    .run(task.id, step, JSON.stringify(action), step === 0 ? JSON.stringify({ number: 8, url: issue(8).html_url }) : null, step === 2 ? null : 100);
  const before = store.db.prepare('SELECT task_id,step,plan,result,attempted_at FROM github_steps ORDER BY step').all();
  migrateGithubExecutionSchema(store.db);
  const after = store.db.prepare('SELECT task_id,step,plan,result,attempted_at FROM github_steps ORDER BY step').all();
  assert.deepEqual(after, before);
  assert.deepEqual(store.db.prepare('SELECT marker FROM github_steps ORDER BY step').all().map(row => row.marker),
    [0, 1, 2].map(step => '<!-- nera-action:' + task.id + ':' + step + ' -->'));
  assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM github_steps').get().n, 3);
  assert.throws(() => store.db.prepare('INSERT INTO github_steps(task_id,step,plan) VALUES(?,?,?)')
    .run(task.id, 3, JSON.stringify({ action: 'get_issue', issue_number: 5 })), /NOT NULL constraint failed: github_steps.run_id/);
});

test('legacy checkpoints without attempted_at reconcile an old marker and refuse an uncertain duplicate', async t => {
  const { task, store } = fixture(t);
  legacySchema(store, { attempted: false });
  store.db.prepare('INSERT INTO github_steps(task_id,step,plan) VALUES(?,?,?)')
    .run(task.id, 0, JSON.stringify({ action: 'create_issue', repo: REPO, title: '不确定的旧写入' }));
  migrateGithubExecutionSchema(store.db);
  await assert.rejects(execute(task, store, [], null, {
    fetchImpl: async (url, options) => { assert.notEqual(url, MODEL); assert.equal(options.method, undefined); return json([]); }
  }), /legacy_github_checkpoint_unconfirmed/);
  const result = await execute(task, store, [], null, {
    fetchImpl: async (url, options) => {
      assert.notEqual(url, MODEL);
      assert.equal(options.method, undefined);
      return json([issue(7, { title: '不确定的旧写入', body: '<!-- nera-action:' + task.id + ':0 -->' })]);
    }
  });
  assert.equal(result.results[0].number, 7);
});

test('an attempted legacy create with no matching marker remains unconfirmed and is not posted again', async t => {
  const { task, store } = fixture(t);
  legacySchema(store);
  store.db.prepare('INSERT INTO github_steps(task_id,step,plan,attempted_at) VALUES(?,?,?,?)')
    .run(task.id, 0, JSON.stringify({ action: 'create_issue', repo: REPO, title: '服务端尚未创建' }), 100);
  migrateGithubExecutionSchema(store.db);
  let reads = 0, writes = 0;
  await assert.rejects(execute(task, store, [], null, { fetchImpl: async (url, options) => {
    assert.notEqual(url, MODEL);
    if (options.method !== 'POST') { reads++; return json([]); }
    writes++;
    assert.fail('an uncertain legacy create was posted again');
  } }), /停止重复 POST/);
  assert.equal(reads, 1);
  assert.equal(writes, 0);
  assert.equal(store.db.prepare('SELECT result FROM github_steps').get().result, null);
});

test('legacy empty-success objects are not accepted as completed writes', async t => {
  const { task, store } = fixture(t);
  legacySchema(store);
  store.db.prepare('INSERT INTO github_steps(task_id,step,plan,result,attempted_at) VALUES(?,?,?,?,?)')
    .run(task.id, 0, JSON.stringify({ action: 'create_issue', repo: REPO, title: '恢复空成功' }), '{"action":"create_issue"}', 100);
  migrateGithubExecutionSchema(store.db);
  const result = await execute(task, store, [], null, { fetchImpl: async (url, options) => {
    assert.notEqual(url, MODEL);
    assert.equal(options.method, undefined);
    return json([issue(12, { title: '恢复空成功', body: '<!-- nera-action:' + task.id + ':0 -->' })]);
  } });
  assert.equal(result.results[0].number, 12);
});

test('legacy edit fields and filters are replayed once rather than trusting old silently lossy results', async t => {
  const { task, store } = fixture(t);
  legacySchema(store);
  const plans = [
    { action: 'edit_issue', repo: REPO, issue_number: 4, assignees: ['fixture-user'] },
    { action: 'list_issues', repo: REPO, labels: ['bug'], assignee: 'fixture-user' }
  ];
  const results = [{ action: 'edit_issue', number: 4, url: issue(4).html_url }, { action: 'list_issues', count: 0, issues: [] }];
  plans.forEach((plan, index) => store.db.prepare('INSERT INTO github_steps(task_id,step,plan,result,attempted_at) VALUES(?,?,?,?,?)')
    .run(task.id, index, JSON.stringify(plan), JSON.stringify(results[index]), 100));
  migrateGithubExecutionSchema(store.db);
  let requests = 0;
  const fetchImpl = async (url, options) => {
    assert.notEqual(url, MODEL);
    requests++;
    if (options.method === 'PATCH') {
      assert.deepEqual(JSON.parse(options.body), { assignees: ['fixture-user'] });
      return json(issue(4, { assignees: [{ login: 'fixture-user' }] }));
    }
    assert.equal(new URL(url).searchParams.get('labels'), 'bug');
    assert.equal(new URL(url).searchParams.get('assignee'), 'fixture-user');
    return json([issue(8)]);
  };
  const result = await execute(task, store, [], null, { fetchImpl });
  assert.deepEqual(result.results[0].assignees, ['fixture-user']);
  assert.equal(result.results[1].issues[0].number, 8);
  assert.equal(requests, 2);
  assert.equal(JSON.parse(store.db.prepare('SELECT legacy_result FROM github_steps WHERE step=1').get().legacy_result).count, 0);
  await execute(task, store, [], null, { fetchImpl: async () => assert.fail('newly confirmed legacy result was replayed twice') });
});

test('unbound legacy queries are refreshed for a new specification and old write ownership stays explicit', async t => {
  const { task, store } = fixture(t);
  legacySchema(store);
  store.db.prepare('INSERT INTO github_steps(task_id,step,plan,result) VALUES(?,?,?,?)')
    .run(task.id, 0, JSON.stringify({ action: 'list_issues', state: 'open' }), '{"count":0,"issues":[]}');
  migrateGithubExecutionSchema(store.db);
  store.db.prepare("UPDATE tasks SET version=2,body='列出 closed issues' WHERE id=?").run(task.id);
  const result = await execute(store.getTask(task.id), store, [{ action: 'list_issues', state: 'closed' }], async url => {
    assert.equal(new URL(url).searchParams.get('state'), 'closed');
    return json([issue(11, { state: 'closed' })]);
  });
  assert.equal(result.results[0].issues[0].number, 11);
  assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM github_steps').get().n, 2);

  const second = fixture(t, { id: 'legacy-write' });
  legacySchema(second.store);
  second.store.db.prepare('INSERT INTO github_steps(task_id,step,plan,attempted_at) VALUES(?,?,?,?)')
    .run(second.task.id, 0, JSON.stringify({ action: 'create_issue', repo: REPO, title: '旧版本' }), 100);
  migrateGithubExecutionSchema(second.store.db);
  second.store.db.prepare('UPDATE tasks SET version=2 WHERE id=?').run(second.task.id);
  await assert.rejects(execute(second.store.getTask(second.task.id), second.store, [], () => assert.fail('ambiguous legacy write reached REST')), /legacy_github_checkpoint_unconfirmed/);
});

test('a new specification may proceed past a confirmed legacy delivery without inheriting its retry exhaustion', async t => {
  const { task, store } = fixture(t);
  legacySchema(store);
  store.db.prepare('INSERT INTO github_steps(task_id,step,plan,result,attempted_at) VALUES(?,?,?,?,?)')
    .run(task.id, 0, JSON.stringify({ action: 'create_issue', repo: REPO, title: '旧规格完成' }),
      JSON.stringify({ action: 'create_issue', number: 8, url: issue(8).html_url, title: '旧规格完成', body: '' }), 100);
  store.db.prepare('INSERT INTO github_job_retries(task_id,attempts,next_attempt,last_error) VALUES(?,6,0,?)').run(task.id, 'old budget');
  migrateGithubExecutionSchema(store.db);
  store.db.prepare("UPDATE tasks SET version=2,body='创建新规格' WHERE id=?").run(task.id);
  const result = await execute(store.getTask(task.id), store, [{ action: 'create_issue', title: '新规格' }], async (_url, options) => json(issue(9, JSON.parse(options.body))));
  assert.equal(result.results[0].number, 9);
  assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM github_runs').get().n, 2);
  assert.equal(store.db.prepare('SELECT attempts FROM github_job_retries').get().attempts, 0);
});
