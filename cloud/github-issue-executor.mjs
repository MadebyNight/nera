import crypto from 'node:crypto';
import { getTaskRepository, repositoryName, resolveTaskScope } from './task-context.mjs';

const ISSUE_ACTION_RE = /(创建|新建|开启|编辑|修改|更新|加|打上|添加|移除|删除|去掉|评论|回复|关闭|重开|查询|查看|列出|create|open|edit|update|add|remove|label|comment|close|reopen|query|get|list)/i;
// Match Issue objects, not identifiers such as github-issue-executor or issue_parser.mjs.
const ISSUE_OBJECT_RE = /(?:^|[^\w./-])(?:github\s*issues?|issues?)(?=$|[^\w./-]|\.(?![\w.-]))|github\.com\/[\w.-]+\/[\w.-]+\/issues(?:\/\d+|\b)|\b[\w.-]+\/[\w.-]+#\d+\b|(?:^|[^\w])#\d+\b/i;
const TASK_REPO_ALIAS_RE = /(?:^|[^\w./-])(?:MadebyNight\/)?nera-tasks(?=$|[^\w./-])/i;
const CODE_REPO_RE = /(源码|改代码|修改代码|代码库|本地文件|worktree|跑单测|单元测试|测试套件|npm\s+test|pytest|构建|build|pull\s*request|\bPR\b|commit|push|分支|branch|重构|refactor|实现.{0,12}功能|修复.{0,12}(bug|代码|报错))/i;
const READ_REPO_RE = /(?:查看|读取|检查|盘点|梳理|审查|分析|核查|同步|总结)[^，。；;！？\n]{0,40}(?:仓库(?:的|中(?:的)?|里(?:的)?)?(?:结构|内容|目录|文件|状态)|代码|提交记录|目录结构|模块结构)|(?:read|inspect|review|audit|summari[sz]e)\b[^,.;!?\n]{0,40}\b(?:codebase|source\s+code|git\s+history|(?:repository|repo)\s+(?:structure|contents?|files?|code|history|modules?))\b/i;
const READ_FILE_RE = /(?:查看|读取|检查|审查|分析|核查|\b(?:read|inspect|review|show|cat)\b)[^，。；;！？\n]{0,100}[\w./-]+\.(?:[cm]?js|[jt]sx?|py|go|rs|java|swift|sh|md|json|ya?ml|toml|sql|css|html)(?=$|[^\w.-])/i;
const READ_GIT_RE = /\bgit\s+(?:(?:-C|--git-dir|--work-tree)(?:=|\s+)(?:"[^"]+"|'[^']+'|\S+)\s+|--no-pager\s+)*(?:log|show|diff|status|rev-parse|ls-files|ls-tree|grep|blame)\b/i;

export function requiresRepositoryTools(title = '', body = '') {
  // A constraint against editing files is not a request to read the repository.
  const text = `${title || ''}\n${body || ''}`
    .replace(/<!--\s*nera-meta\s*\n[\s\S]*?-->/gi, '')
    .replace(/(?:不要|请勿|无需|不得|禁止|不需要)\s*(?:修改|改动|编辑|变更)(?:任何|现有|已有)?(?:代码|文件|配置)(?:[、和或与](?:代码|文件|配置))*/g, '');
  return CODE_REPO_RE.test(text) || READ_REPO_RE.test(text) || READ_FILE_RE.test(text) || READ_GIT_RE.test(text);
}

export function isPureGithubIssueTask(title = '', body = '') {
  const text = `${title || ''}\n${body || ''}`;
  if (!text.trim()) return false;
  if (requiresRepositoryTools(title, body)) return false;
  const issueObject = ISSUE_OBJECT_RE.test(text) || (TASK_REPO_ALIAS_RE.test(text) && /任务|待办/.test(text));
  return issueObject && ISSUE_ACTION_RE.test(text);
}

const ACTION_ALIASES = new Map([
  ['create', 'create_issue'], ['create_issue', 'create_issue'],
  ['list', 'list_issues'], ['list_issues', 'list_issues'],
  ['get', 'get_issue'], ['get_issue', 'get_issue'],
  ['list_comments', 'list_comments'], ['list_issue_comments', 'list_comments'], ['get_comments', 'list_comments'],
  ['comment', 'comment_issue'], ['comment_issue', 'comment_issue'],
  ['edit', 'edit_issue'], ['edit_issue', 'edit_issue'], ['update', 'edit_issue'], ['update_issue', 'edit_issue'],
  ['close', 'close_issue'], ['close_issue', 'close_issue'], ['reopen', 'reopen_issue'], ['reopen_issue', 'reopen_issue'],
  ['add_labels', 'add_labels'], ['remove_label', 'remove_labels'], ['remove_labels', 'remove_labels']
]);
const EDIT_FIELDS = ['title', 'body', 'labels', 'assignees', 'milestone', 'state', 'state_reason'];
const QUERY_FIELDS = ['state', 'labels', 'assignee', 'creator', 'mentioned', 'milestone', 'since', 'sort', 'direction', 'per_page', 'page'];
const ACTION_FIELDS = {
  create_issue: ['title', 'body', 'labels', 'assignees', 'milestone'],
  list_issues: QUERY_FIELDS,
  get_issue: [],
  list_comments: ['since', 'per_page', 'page'],
  comment_issue: ['comment', 'body'],
  edit_issue: EDIT_FIELDS,
  close_issue: EDIT_FIELDS,
  reopen_issue: EDIT_FIELDS,
  add_labels: ['labels'],
  remove_labels: ['labels', 'label']
};
const NON_IDEMPOTENT_ACTIONS = new Set(['create_issue', 'comment_issue']);
const DELIVERY_CHECKPOINT = '_nera_delivery';
const VERIFIED_CHECKPOINT = '_nera_postconditions';
const READ_ACTIONS = new Set(['get_issue', 'list_issues', 'list_comments']);

function planError(message) {
  return Object.assign(new Error('invalid_github_plan: ' + message), { retryable: true });
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function positiveInteger(value) {
  return (typeof value === 'number' || typeof value === 'string' && /^\d+$/.test(value))
    && Number.isSafeInteger(Number(value)) && Number(value) > 0;
}

function normalizeAction(input, defaultRepo) {
  if (!isRecord(input)) throw planError('每一步必须是一个操作对象');
  const action = ACTION_ALIASES.get(String(input.action || '').toLowerCase());
  if (!action) throw planError('Unsupported GitHub Issue action: ' + String(input.action || '(empty)'));
  const numbered = !['create_issue', 'list_issues'].includes(action);
  const allowed = new Set(['action', 'repo', ...ACTION_FIELDS[action], ...(numbered ? ['issue_number', 'number'] : [])]);
  const unknown = Object.keys(input).filter(key => !allowed.has(key));
  if (unknown.length) throw planError(action + ' 不支持字段: ' + unknown.join(', '));
  const repo = input.repo === undefined ? defaultRepo : repositoryName(input.repo);
  if (!repo) throw planError('无效 repo，必须是 owner/repo');
  const act = { ...input, action, repo };
  if (numbered) {
    const number = input.issue_number ?? input.number;
    if (!positiveInteger(number)) throw planError('Missing valid issue_number for action "' + action + '"');
    if (input.issue_number !== undefined && input.number !== undefined && Number(input.issue_number) !== Number(input.number))
      throw planError('issue_number 与 number 冲突');
    act.issue_number = Number(number);
    delete act.number;
  }
  for (const key of ['title', 'body', 'comment', 'label', 'assignee', 'creator', 'mentioned']) {
    if (act[key] !== undefined && (typeof act[key] !== 'string' || (key !== 'body' && !act[key].trim())))
      throw planError(action + '.' + key + ' 必须是' + (key === 'body' ? '字符串' : '非空字符串'));
  }
  for (const key of ['labels', 'assignees']) {
    if (act[key] === undefined) continue;
    if (key === 'labels' && action === 'list_issues' && typeof act[key] === 'string') {
      if (!act[key].trim()) throw planError('labels 过滤条件不能为空');
    } else if (!Array.isArray(act[key]) || act[key].some(value => typeof value !== 'string' || !value.trim())) {
      throw planError(action + '.' + key + ' 必须是非空字符串数组');
    }
  }
  if (action === 'list_issues' && Array.isArray(act.labels) && !act.labels.length) throw planError('labels 过滤条件不能为空');
  if (act.milestone !== undefined && act.milestone !== null) {
    if (positiveInteger(act.milestone)) act.milestone = Number(act.milestone);
    else if (action !== 'list_issues' || !['*', 'none'].includes(act.milestone))
      throw planError('milestone 必须是正整数' + (action === 'list_issues' ? '、* 或 none' : '或 null'));
  }
  if (action === 'list_issues' && act.milestone === null) throw planError('用 milestone=none 查询未设置里程碑的 Issue');
  if (act.state !== undefined && !(action === 'list_issues' ? ['open', 'closed', 'all'] : ['open', 'closed']).includes(act.state))
    throw planError('无效 state');
  if (act.state_reason !== undefined && act.state_reason !== null && !['completed', 'not_planned', 'reopened'].includes(act.state_reason))
    throw planError('无效 state_reason');
  if (act.sort !== undefined && !['created', 'updated', 'comments'].includes(act.sort)) throw planError('无效 sort');
  if (act.direction !== undefined && !['asc', 'desc'].includes(act.direction)) throw planError('无效 direction');
  if (act.since !== undefined && (typeof act.since !== 'string' || !/^\d{4}-\d{2}-\d{2}T/.test(act.since) || !Number.isFinite(Date.parse(act.since))))
    throw planError('since 必须是 ISO 8601 时间');
  for (const key of ['page', 'per_page']) {
    if (act[key] === undefined) continue;
    if (!positiveInteger(act[key]) || key === 'per_page' && Number(act[key]) > 100) throw planError('无效 ' + key);
    act[key] = Number(act[key]);
  }
  if (action === 'create_issue' && !act.title?.trim()) throw planError('create_issue 缺少 title');
  if (action === 'comment_issue') {
    if (act.comment !== undefined && act.body !== undefined && act.comment !== act.body) throw planError('comment 与 body 冲突');
    act.comment = act.comment ?? act.body;
    delete act.body;
    if (!act.comment?.trim()) throw planError('comment_issue 缺少评论正文');
  }
  if (action === 'remove_labels') {
    if (act.label !== undefined && act.labels !== undefined) throw planError('label 与 labels 不能同时指定');
    act.labels = act.labels ?? (act.label ? [act.label] : []);
    delete act.label;
  }
  if (['add_labels', 'remove_labels'].includes(action) && !act.labels?.length) throw planError(action + ' 缺少 labels');
  if (action === 'close_issue' || action === 'reopen_issue') {
    const state = action === 'close_issue' ? 'closed' : 'open';
    if (act.state !== undefined && act.state !== state) throw planError(action + ' 与 state 冲突');
    act.state = state;
  }
  if (action === 'edit_issue' && !EDIT_FIELDS.some(key => Object.hasOwn(act, key))) throw planError('edit_issue 没有可执行的修改字段');
  return act;
}

function parsePlan(data, repo) {
  const choice = data?.choices?.[0];
  const message = choice?.message;
  const reason = choice?.finish_reason ?? data?.stop_reason ?? data?.finish_reason;
  if (reason != null && !['stop', 'end_turn', 'stop_sequence'].includes(reason))
    throw planError('模型计划未最终完成 (' + reason + ')');
  if (message?.tool_calls?.length || message?.function_call || message?.refusal || data?.content?.some?.(part => part.type === 'tool_use'))
    throw planError('模型计划包含未执行的工具调用或拒绝');
  const content = message?.content ?? (Array.isArray(data?.content)
    ? data.content.filter(part => part.type === 'text' || part.text).map(part => part.text).join('\n') : '');
  if (typeof content !== 'string' || !content.trim()) throw planError('模型未返回 GitHub Issue 操作');
  const trimmed = content.trim();
  const raw = trimmed.match(/^```(?:json)?\s*\r?\n([\s\S]*?)```\s*$/i)?.[1]?.trim() ?? trimmed;
  let parsed;
  try { parsed = JSON.parse(raw); }
  catch { throw planError('模型计划不是完整 JSON'); }
  if (isRecord(parsed) && Object.hasOwn(parsed, 'actions') && Object.keys(parsed).some(key => key !== 'actions'))
    throw planError('actions 包装对象包含未知字段');
  const actions = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.actions) ? parsed.actions : [parsed];
  if (!actions.length || actions.length > 100) throw planError('操作数必须在 1 到 100 之间');
  return actions.map((act, index) => {
    try { return normalizeAction(act, repo); }
    catch (error) { error.message = 'GitHub 第 ' + (index + 1) + ' 步计划无效：' + error.message; throw error; }
  });
}

function unconfirmed(message, cause) {
  return Object.assign(new Error('github_result_unconfirmed: ' + message, cause ? { cause } : undefined), { retryable: true });
}

async function responseJson(res, action, array = false) {
  if (!res.ok) {
    const data = await res.json().catch(() => null);
    throw new Error('GitHub ' + action + ' HTTP ' + res.status + ': ' + (data?.message || ''));
  }
  let data;
  try { data = await res.json(); }
  catch (error) { throw unconfirmed(action + ' 成功响应正文读取失败', error); }
  if (array ? !Array.isArray(data) : !isRecord(data)) throw unconfirmed(action + ' 返回了无效 JSON 对象');
  return data;
}

function labelNames(labels, action) {
  if (labels == null) return [];
  if (!Array.isArray(labels) || labels.some(label => typeof label !== 'string' && (!isRecord(label) || typeof label.name !== 'string')))
    throw unconfirmed(action + ' 返回了无效 labels');
  return labels.map(label => typeof label === 'string' ? label : label.name);
}

function assigneeNames(assignees, action) {
  if (assignees == null) return [];
  if (!Array.isArray(assignees) || assignees.some(user => typeof user !== 'string' && (!isRecord(user) || typeof user.login !== 'string')))
    throw unconfirmed(action + ' 返回了无效 assignees');
  return assignees.map(user => typeof user === 'string' ? user : user.login);
}

function deliveryUrl(value) {
  return typeof value === 'string' && /^https?:\/\/\S+$/.test(value);
}

function matchesDelivery(act, value) {
  if (!deliveryUrl(value)) return false;
  const repo = repositoryName(value);
  if (repo && repo.toLowerCase() !== act.repo.toLowerCase()) return false;
  const number = value.match(/^https?:\/\/github\.com\/[\w.-]+\/[\w.-]+\/issues\/(\d+)/i)?.[1];
  return !number || !act.issue_number || Number(number) === act.issue_number;
}

function normalizedText(value) {
  return value == null ? '' : String(value).replace(/\r\n?/g, '\n');
}

function normalizedNames(values) {
  return [...new Set(values.map(value => value.toLowerCase()))].sort();
}

function sameNames(left, right) {
  return JSON.stringify(normalizedNames(left)) === JSON.stringify(normalizedNames(right));
}

function milestoneNumber(value) {
  if (value === null) return null;
  const number = isRecord(value) ? value.number : value;
  if (!positiveInteger(number)) throw unconfirmed('返回了无效 milestone');
  return Number(number);
}

function writtenBody(act, marker) {
  return [act.action === 'comment_issue' ? act.comment : act.body, marker].filter(Boolean).join('\n\n');
}

function appliedFields(act, marker) {
  if (act.action === 'create_issue') return {
    title: act.title, body: writtenBody(act, marker),
    ...Object.fromEntries(['labels', 'assignees', 'milestone'].filter(key => Object.hasOwn(act, key)).map(key => [key, act[key]]))
  };
  if (act.action === 'comment_issue') return { body: writtenBody(act, marker) };
  if (['edit_issue', 'close_issue', 'reopen_issue'].includes(act.action))
    return Object.fromEntries(EDIT_FIELDS.filter(key => Object.hasOwn(act, key)).map(key => [key, act[key]]));
  return {};
}

function assertAppliedFields(act, data, marker) {
  const mismatches = [];
  for (const [field, expected] of Object.entries(appliedFields(act, marker))) {
    if (!Object.hasOwn(data, field)) { mismatches.push(field); continue; }
    const actual = data[field];
    let matches;
    if (field === 'labels') matches = Array.isArray(actual) && sameNames(labelNames(actual, act.action), expected);
    else if (field === 'assignees') matches = Array.isArray(actual) && sameNames(assigneeNames(actual, act.action), expected);
    else if (field === 'milestone') matches = milestoneNumber(actual) === expected;
    else if (field === 'body') matches = (actual === null || typeof actual === 'string') && normalizedText(actual) === normalizedText(expected);
    else if (field === 'state_reason') matches = actual === expected
      || (expected === 'reopened' && actual === null && data.state === 'open');
    else matches = actual === expected;
    if (!matches) mismatches.push(field);
  }
  if (mismatches.length) throw unconfirmed(act.action + ' 请求字段未确认生效: ' + mismatches.join(', '));
}

function issueResult(act, data) {
  if (!positiveInteger(data.number) || !matchesDelivery({ ...act, issue_number: Number(data.number) }, data.html_url)
    || act.issue_number && Number(data.number) !== act.issue_number)
    throw unconfirmed(act.action + ' 缺少有效 number/url 或返回了其他 Issue');
  return {
    action: act.action, repo: act.repo, number: Number(data.number), url: data.html_url,
    state: data.state, title: data.title, body: data.body ?? '',
    labels: labelNames(data.labels, act.action),
    assignees: assigneeNames(data.assignees, act.action),
    ...(Object.hasOwn(data, 'milestone') ? { milestone: data.milestone } : {}), state_reason: data.state_reason
  };
}

function commentResult(act, data) {
  if (!matchesDelivery(act, data.html_url)) throw unconfirmed(act.action + ' 缺少有效 comment_url');
  const anchorId = data.html_url.match(/#issuecomment-(\d+)/)?.[1];
  if (anchorId && positiveInteger(data.id) && Number(anchorId) !== Number(data.id)) throw unconfirmed('comment_url 与返回的 comment id 不一致');
  return { action: act.action, repo: act.repo, number: act.issue_number, comment_url: data.html_url, body: data.body };
}

async function *pages(url, { request, headers, action }) {
  const visited = new Set();
  while (url) {
    if (visited.has(url) || visited.size >= 1000) throw new Error('GitHub ' + action + ' pagination did not terminate');
    visited.add(url);
    const res = await request(url, { headers });
    yield await responseJson(res, action, true);
    url = res.headers?.get?.('link')?.match(/<([^>]+)>;\s*rel="next"/)?.[1] || null;
  }
}

async function runSingleGithubAction(act, { token, fetchImpl, signal, marker, replaying, legacyUntracked, assertCurrent,
  deliveryCheckpoint, rememberDelivery = () => {} }) {
  const [owner, repo] = act.repo.split('/');
  const base = `https://api.github.com/repos/${owner}/${repo}/issues`;
  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: 'application/vnd.github+json',
    'User-Agent': 'nera-cloud',
    'Content-Type': 'application/json'
  };

  const request = async (url, options = {}) => {
    assertCurrent();
    const res = await fetchImpl(url, { ...options, signal });
    assertCurrent();
    return res;
  };
  const action = act.action;
  const num = act.issue_number;

  const confirmIssue = data => {
    const result = issueResult(act, data);
    assertAppliedFields(act, data, marker);
    return result;
  };
  const confirmComment = data => {
    const result = commentResult(act, data);
    assertAppliedFields(act, data, marker);
    return result;
  };
  const rememberIssue = data => {
    const number = positiveInteger(data.number) ? Number(data.number)
      : Number(String(data.html_url || '').match(/\/issues\/(\d+)/)?.[1]);
    const url = deliveryUrl(data.html_url) ? data.html_url : positiveInteger(number) ? 'https://github.com/' + act.repo + '/issues/' + number : null;
    if (positiveInteger(number) && matchesDelivery({ ...act, issue_number: number }, url))
      rememberDelivery({ action, number, url });
  };
  const rememberComment = data => {
    const commentId = positiveInteger(data.id) ? Number(data.id)
      : Number(String(data.html_url || '').match(/#issuecomment-(\d+)/)?.[1]);
    const url = deliveryUrl(data.html_url) ? data.html_url : positiveInteger(commentId)
      ? 'https://github.com/' + act.repo + '/issues/' + num + '#issuecomment-' + commentId : null;
    if (matchesDelivery(act, url)) rememberDelivery({ action, number: num, url,
      ...(positiveInteger(commentId) ? { comment_id: commentId } : {}) });
  };
  const recoverCreatedIssue = async data => {
    rememberIssue(data);
    try { return confirmIssue(data); }
    catch (error) {
      if (!error.retryable) throw error;
      // Creation already happened. Apply missing fields to that same Issue.
      const patch = appliedFields(act, marker);
      const res = await request(base + '/' + data.number, { method: 'PATCH', headers, body: JSON.stringify(patch) });
      const updated = await responseJson(res, 'reconcile_create_issue');
      if (Number(updated.number) !== Number(data.number)) throw unconfirmed('恢复创建时返回了其他 Issue');
      return confirmIssue(updated);
    }
  };
  const recoverComment = async data => {
    rememberComment(data);
    try { return confirmComment(data); }
    catch (error) {
      if (!error.retryable) throw error;
      if (!positiveInteger(data.id)) throw unconfirmed('评论已存在但缺少可更新的 comment id，保留原交付并停止重复 POST');
      const res = await request(base + '/comments/' + data.id, { method: 'PATCH', headers,
        body: JSON.stringify({ body: writtenBody(act, marker) }) });
      const updated = await responseJson(res, 'reconcile_comment_issue');
      if (Number(updated.id) !== Number(data.id)) throw unconfirmed('恢复评论时返回了其他 comment id');
      return confirmComment(updated);
    }
  };

  if (deliveryCheckpoint && NON_IDEMPOTENT_ACTIONS.has(action)) {
    if (action === 'create_issue' && positiveInteger(deliveryCheckpoint.number)) {
      const res = await request(base + '/' + deliveryCheckpoint.number, { headers });
      const data = await responseJson(res, 'reconcile_create_issue');
      if (Number(data.number) !== Number(deliveryCheckpoint.number)) throw unconfirmed('读取创建 checkpoint 时返回了其他 Issue');
      return recoverCreatedIssue(data);
    }
    if (deliveryCheckpoint.comment_id) {
      const res = await request(base + '/comments/' + deliveryCheckpoint.comment_id, { headers });
      const data = await responseJson(res, 'reconcile_comment_issue');
      if (Number(data.id) !== Number(deliveryCheckpoint.comment_id)) throw unconfirmed('读取评论 checkpoint 时返回了其他 comment id');
      return recoverComment(data);
    }
  }

  // A response may be lost after GitHub committed a write. Recover its link before replaying it.
  if (replaying && marker && NON_IDEMPOTENT_ACTIONS.has(action)) {
    const comment = action === 'comment_issue';
    const url = comment ? base + '/' + num + '/comments?per_page=100' : base + '?state=all&per_page=100';
    for await (const rows of pages(url, { request, headers, action: 'reconcile' })) {
      const prior = rows.find(item => isRecord(item) && !item.pull_request
        && (deliveryCheckpoint?.url ? item.html_url === deliveryCheckpoint.url : String(item.body || '').includes(marker)));
      if (prior) return comment ? recoverComment(prior) : recoverCreatedIssue(prior);
    }
    if (deliveryCheckpoint?.acknowledged || !legacyUntracked && !deliveryCheckpoint?.rejected)
      throw unconfirmed('可能已接受的创建或评论暂未找到，保留原步骤并停止重复 POST');
    if (legacyUntracked) throw new Error('legacy_github_checkpoint_unconfirmed: 旧步骤缺少发送记录，未找到 marker，须核对远端后恢复');
  }

  if (action === 'create_issue') {
    rememberDelivery({ action, attempted: true });
    const res = await request(base, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        title: act.title,
        body: writtenBody(act, marker),
        ...Object.fromEntries(['labels', 'assignees', 'milestone'].filter(key => act[key] !== undefined).map(key => [key, act[key]]))
      })
    });
    rememberDelivery({ action, ...(res.ok ? { acknowledged: true } : { rejected: true }) });
    const data = await responseJson(res, action);
    rememberIssue(data);
    return confirmIssue(data);
  }

  if (action === 'list_issues' || action === 'list_comments') {
    const query = new URLSearchParams();
    if (action === 'list_issues') query.set('state', act.state || 'open');
    query.set('per_page', String(act.per_page || 100));
    for (const key of action === 'list_issues' ? QUERY_FIELDS : ['since', 'per_page', 'page']) {
      if (act[key] !== undefined) query.set(key, Array.isArray(act[key]) ? act[key].join(',') : String(act[key]));
    }
    const url = (action === 'list_issues' ? base : base + '/' + num + '/comments') + '?' + query;
    const rows = [];
    for await (const data of pages(url, { request, headers, action })) {
      for (const item of data) {
        if (!isRecord(item)) throw unconfirmed(action + ' 包含无效记录');
        if (action === 'list_issues') {
          if (item.pull_request) continue;
          if (!positiveInteger(item.number)) throw unconfirmed('list_issues 缺少有效 number');
          rows.push({ number: Number(item.number), title: item.title, url: item.html_url, state: item.state,
            labels: labelNames(item.labels, action), assignees: assigneeNames(item.assignees, action) });
        } else {
          if (!matchesDelivery(act, item.html_url) || typeof item.body !== 'string') throw unconfirmed('list_comments 缺少 comment_url/body');
          rows.push({ id: item.id, url: item.html_url, body: item.body, user: item.user?.login,
            created_at: item.created_at, updated_at: item.updated_at });
        }
      }
    }
    return { action, repo: act.repo, ...(num ? { number: num } : {}), count: rows.length,
      ...(action === 'list_issues' ? { issues: rows } : { comments: rows }) };
  }

  const issueUrl = `${base}/${num}`;

  if (action === 'get_issue') {
    const res = await request(issueUrl, { headers });
    return issueResult(act, await responseJson(res, action));
  }

  if (action === 'comment_issue') {
    rememberDelivery({ action, attempted: true });
    const res = await request(`${issueUrl}/comments`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ body: writtenBody(act, marker) })
    });
    rememberDelivery({ action, ...(res.ok ? { acknowledged: true } : { rejected: true }) });
    const data = await responseJson(res, action);
    rememberComment(data);
    return confirmComment(data);
  }

  if (action === 'add_labels') {
    const res = await request(`${issueUrl}/labels`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ labels: act.labels })
    });
    const data = await responseJson(res, action, true);
    const labels = labelNames(data, action);
    const present = normalizedNames(labels);
    if (normalizedNames(act.labels).some(label => !present.includes(label))) throw unconfirmed('add_labels 请求的标签未生效');
    return { action, repo: act.repo, number: num, labels };
  }

  if (action === 'remove_labels') {
    const toRemove = act.labels;
    for (const lbl of toRemove) {
      const res = await request(`${issueUrl}/labels/${encodeURIComponent(lbl)}`, { method: 'DELETE', headers });
      if (!res.ok && res.status !== 404) {
        const data = await res.json().catch(() => ({}));
        throw new Error(`GitHub remove_label HTTP ${res.status}: ${data.message || ''}`);
      }
      if (res.ok && res.status !== 204) {
        const remaining = labelNames(await responseJson(res, action, true), action);
        if (normalizedNames(remaining).includes(lbl.toLowerCase())) throw unconfirmed('remove_labels 标签仍存在: ' + lbl);
      }
    }
    // DELETE may be 204 or 404 without a label list. Verify the final state.
    const labelsUrl = issueUrl + '/labels?per_page=100';
    const remaining = [];
    for await (const data of pages(labelsUrl, { request, headers, action: 'verify_remove_labels' })) remaining.push(...labelNames(data, action));
    if (normalizedNames(act.labels).some(label => normalizedNames(remaining).includes(label))) throw unconfirmed('remove_labels 请求的标签仍存在');
    return { action, repo: act.repo, number: num, removed: toRemove, labels: remaining };
  }

  const patch = Object.fromEntries(EDIT_FIELDS.filter(key => act[key] !== undefined).map(key => [key, act[key]]));
  const res = await request(issueUrl, { method: 'PATCH', headers, body: JSON.stringify(patch) });
  return confirmIssue(await responseJson(res, 'update_issue'));
}

function specIdentity(task, repo) {
  return crypto.createHash('sha256').update(JSON.stringify([
    Number(task.version || 1), task.title || '', task.body || '', repo.toLowerCase(), Boolean(task.is_long_running)
  ])).digest('hex');
}

function executionRun(store, task, repo, passport) {
  if (!store) return null;
  const version = Number(task.version || 1);
  const hash = specIdentity(task, repo);
  const schedule = String(task.next_run_at || 0);
  return store.transaction(() => {
    let run = store.db.prepare('SELECT * FROM github_runs WHERE task_id=? ORDER BY generation DESC LIMIT 1').get(task.id);
    if (run?.legacy && !run.spec_hash && (version !== 1 || task.is_long_running && schedule !== '0')) {
      const uncertainWrites = store.db.prepare('SELECT plan,result FROM github_steps WHERE run_id=?').all(run.id).some(row => {
        const act = normalizeAction(JSON.parse(row.plan), repo);
        if (!NON_IDEMPOTENT_ACTIONS.has(act.action)) return false;
        // This decides whether an old write has a known delivery to preserve,
        // not whether its fields satisfy the new specification.
        try { return !cachedResultValid(act, JSON.parse(row.result), null, false); } catch { return true; }
      });
      if (uncertainWrites) throw new Error('legacy_github_checkpoint_unconfirmed: 旧写入未记录规格版本或轮次，须核对归属后恢复');
    }
    if (run?.legacy && !run.spec_hash && version === 1 && (!task.is_long_running || schedule === '0')) {
      store.db.prepare('UPDATE github_runs SET task_version=?,spec_hash=?,schedule_key=?,default_repo=?,passport_id=? WHERE id=?')
        .run(version, hash, schedule, repo, passport?.id || null, run.id);
      store.db.prepare('UPDATE github_job_retries SET run_id=? WHERE task_id=?').run(run.id, task.id);
      return store.db.prepare('SELECT * FROM github_runs WHERE id=?').get(run.id);
    }
    const previousPassport = run?.passport_id && store.getPassport(run.passport_id);
    const priorDelivered = previousPassport && store.db.prepare(
      "SELECT 1 FROM task_results WHERE passport_id=? AND outcome='done' AND delivered_at IS NOT NULL"
    ).get(previousPassport.id);
    const nextRound = run?.completed_at != null && task.is_long_running
      && (schedule !== run.schedule_key || !passport?.id
        || passport.id !== run.passport_id && (!previousPassport || priorDelivered));
    if (run && run.task_version === version && run.spec_hash === hash && !nextRound) {
      if (passport?.id) store.db.prepare('UPDATE github_runs SET passport_id=? WHERE id=?').run(passport.id, run.id);
      return run;
    }
    // Archive the old retry budget before changing the compatibility row read by light-worker.
    store.db.prepare(`UPDATE github_runs SET retry_attempts=COALESCE((SELECT attempts FROM github_job_retries WHERE task_id=?),retry_attempts),
      last_error=COALESCE((SELECT last_error FROM github_job_retries WHERE task_id=?),last_error) WHERE id=?`)
      .run(task.id, task.id, run?.id || '');
    const id = 'ghrun_' + crypto.randomUUID();
    store.db.prepare(`INSERT INTO github_runs(id,task_id,task_version,spec_hash,generation,schedule_key,default_repo,passport_id,created_at)
      VALUES(?,?,?,?,?,?,?,?,?)`).run(id, task.id, version, hash, (run?.generation ?? 0) + 1, schedule, repo, passport?.id || null, Date.now());
    if (store.getTask(task.id)) {
      store.db.prepare(`INSERT INTO github_job_retries(task_id,run_id,attempts,next_attempt,last_error) VALUES(?,?,0,0,'')
        ON CONFLICT(task_id) DO UPDATE SET run_id=excluded.run_id,attempts=0,next_attempt=0,last_error=''`).run(task.id, id);
    }
    return store.db.prepare('SELECT * FROM github_runs WHERE id=?').get(id);
  });
}

function cachedResultValid(act, result, marker = null, requireFields = true) {
  if (!isRecord(result)) return false;
  if (result.repo !== undefined && (typeof result.repo !== 'string' || result.repo.toLowerCase() !== act.repo.toLowerCase())) return false;
  if (act.action === 'comment_issue' || ['create_issue', 'get_issue', 'edit_issue', 'close_issue', 'reopen_issue'].includes(act.action)) {
    const identity = act.action === 'comment_issue'
      ? matchesDelivery(act, result.comment_url) && Number(result.number) === act.issue_number
      : positiveInteger(result.number) && matchesDelivery({ ...act, issue_number: Number(result.number) }, result.url)
        && (!act.issue_number || Number(result.number) === act.issue_number);
    if (!identity) return false;
    if (!requireFields) return true;
    try { assertAppliedFields(act, result, marker); return true; } catch { return false; }
  }
  if (act.action === 'list_issues') return Array.isArray(result.issues) && result.count === result.issues.length;
  if (act.action === 'list_comments') return Array.isArray(result.comments) && result.count === result.comments.length;
  try {
    if (act.action === 'add_labels') return Array.isArray(result.labels)
      && normalizedNames(act.labels).every(label => normalizedNames(labelNames(result.labels, act.action)).includes(label));
    return act.action === 'remove_labels' && Array.isArray(result.removed) && Array.isArray(result.labels)
      && result.removed.every(label => typeof label === 'string')
      && normalizedNames(act.labels).every(label => normalizedNames(result.removed).includes(label)
        && !normalizedNames(labelNames(result.labels, act.action)).includes(label));
  } catch { return false; }
}

export async function executeGithubIssueTask(task, {
  getGithubToken,
  magpieUrl,
  magpieKey = '',
  passport,
  fetchImpl = globalThis.fetch,
  signal = null,
  store = null
}) {
  const storedTask = store?.getTask(task.id);
  // The scheduler may expand title/body with inherited intent for the model.
  // Checkpoints and fences use the persisted specification; the caller's
  // expanded text remains the model prompt below.
  const specification = storedTask || task;
  const repoHint = getTaskRepository(specification, { store }).repo;
  const version = Number(specification.version || 1);
  if (Number(task.version || 1) !== version || passport?.task_version != null && passport.task_version !== version)
    throw new Error('github_task_superseded: 当前任务或 passport task_version 已过时');
  const taskHash = specIdentity(specification, repoHint);
  if (storedTask && ['cancelled', 'failed', 'waiting_clarification'].includes(storedTask.status))
    throw new Error('github_execution_inactive: 当前任务已停止');
  const run = executionRun(store, specification, repoHint, passport);
  const assertCurrent = () => {
    if (signal?.aborted) throw signal.reason || new Error('github_execution_aborted');
    if (!store) return;
    const current = store.getTask(task.id);
    const currentPassport = passport?.id && store.getPassport(passport.id);
    if (current && ['cancelled', 'failed', 'waiting_clarification'].includes(current.status)
      || currentPassport && !['active', 'issued'].includes(currentPassport.status))
      throw new Error('github_execution_inactive: 当前任务或 passport 已停止');
    if ((current && specIdentity(current, getTaskRepository(current, { store }).repo) !== taskHash)
      || store.db.prepare('SELECT id FROM github_runs WHERE task_id=? ORDER BY generation DESC LIMIT 1').get(task.id)?.id !== run.id)
      throw new Error('github_task_superseded: 规格或运行轮次已变更');
  };
  assertCurrent();
  const endpoint = `${magpieUrl.replace(/\/$/, '')}/v1/chat/completions`;
  const headers = {
    'Content-Type': 'application/json',
    'X-Nera-Task-Id': task.id,
    'X-Nera-Passport-Id': passport?.id || ''
  };
  if (magpieKey) headers.Authorization = `Bearer ${magpieKey}`;

  const systemPrompt = [
    '你是一个 GitHub Issue 指令解析器。根据用户请求输出纯 JSON 数组，每个元素代表一个 GitHub Issue REST 操作：',
    '支持 action: create_issue | edit_issue | add_labels | remove_labels | comment_issue | close_issue | reopen_issue | get_issue | list_issues | list_comments。',
    '默认仓库是 ' + repoHint + '；每步可用 repo="owner/repo" 指定其他仓库。单条操作必须有 issue_number 正整数。',
    'create_issue 必须有非空 title；可用 body、labels(字符串数组)、assignees(用户名数组)、milestone(编号或null)。',
    'edit_issue/close_issue/reopen_issue 可编辑 title、body、labels、assignees、milestone、state(open|closed)、state_reason(completed|not_planned|reopened|null)，编辑至少指定一个字段。',
    'add_labels/remove_labels 必须有非空 labels 数组；comment_issue 必须有非空 comment。get_issue 读取正文；读取评论必须另用 list_comments。',
    'list_issues 可用 state(open|closed|all，默认open)、labels(数组或逗号分隔字符串)、assignee、creator、mentioned、milestone(编号|*|none)、since(ISO8601)、sort(created|updated|comments)、direction(asc|desc)、per_page(1..100)、page。',
    'list_comments 可用 since、per_page、page。所有列表自动跟随分页。不要生成以上未支持的 action 或字段，不能用空操作代替用户意图。',
    '只输出纯 JSON 数组，不要包含其他解释。'
  ].join('\n');

  const saved = store?.db.prepare('SELECT step,plan,result,attempted_at,marker,confirmed_at FROM github_steps WHERE run_id=? ORDER BY step').all(run.id) || [];
  let actions, tokensUsed = 0;
  const deliveries = [];
  const verified = [];
  if (saved.length) {
    actions = saved.map((row, index) => {
      if (row.step !== index) throw new Error('invalid_github_checkpoint: 步骤序号不连续');
      const { [DELIVERY_CHECKPOINT]: delivery, [VERIFIED_CHECKPOINT]: verification, ...plan } = JSON.parse(row.plan);
      if (verification !== undefined && verification !== 1) throw new Error('invalid_github_checkpoint: 无效的字段确认版本');
      verified[index] = verification === 1;
      if (delivery !== undefined) {
        if (!isRecord(delivery) || delivery.acknowledged !== true && delivery.attempted !== true && delivery.rejected !== true
          && (!positiveInteger(delivery.number) || !deliveryUrl(delivery.url)))
          throw new Error('invalid_github_checkpoint: 无效的未确认交付记录');
        const act = normalizeAction(plan, run.default_repo || repoHint);
        if (!NON_IDEMPOTENT_ACTIONS.has(act.action) || delivery.action !== act.action
          || delivery.url !== undefined && !matchesDelivery(act, delivery.url)
          || delivery.number !== undefined && !positiveInteger(delivery.number)
          || act.action === 'comment_issue' && delivery.number !== undefined && Number(delivery.number) !== act.issue_number
          || delivery.comment_id !== undefined && !positiveInteger(delivery.comment_id))
          throw new Error('invalid_github_checkpoint: 未确认交付与原操作不一致');
        deliveries[index] = delivery;
      }
      return normalizeAction(plan, run.default_repo || repoHint);
    });
  } else {
    let res;
    try {
      res = await fetchImpl(endpoint, {
        method: 'POST', headers, signal,
        body: JSON.stringify({
          model: passport?.model_group || 'group/nera-brain',
          messages: [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: [...(store?.threadHistory(specification) || []).map(m => m.direction + '：' + m.content), task.title, task.body].join('\n\n') }
          ]
        })
      });
    } catch (error) {
      if (error instanceof TypeError || /timed? ?out|ECONNRESET/i.test(error.message)) error.retryable = true;
      throw error;
    }
    assertCurrent();
    if (!res.ok) {
      const errBody = await res.text().catch(() => '');
      throw Object.assign(new Error(`Magpie returned ${res.status}: ${errBody}`), { retryable: [408, 429].includes(res.status) || res.status >= 500 });
    }
    let data;
    try { data = await res.json(); }
    catch (error) { throw planError('模型响应正文读取失败：' + error.message); }
    actions = parsePlan(data, repoHint);
    const usage = data.usage || {};
    tokensUsed = (usage.prompt_tokens || usage.input_tokens || 0) + (usage.completion_tokens || usage.output_tokens || 0);
    assertCurrent();
    if (store) store.transaction(() => actions.forEach((act, index) => store.db.prepare('INSERT INTO github_steps(task_id,run_id,step,plan,marker) VALUES(?,?,?,?,?)')
      .run(task.id, run.id, index, JSON.stringify(act), '<!-- nera-action:' + task.id + ':' + run.id + ':' + index + ' -->')));
  }
  // F07: an explicit read-only scope forbids every mutating action, including
  // write steps restored from an earlier checkpoint.
  const readOnlyScope = resolveTaskScope(specification).mode === 'read_only';
  if (readOnlyScope && actions.some(act => !READ_ACTIONS.has(act.action)))
    throw new Error('github_read_only_scope: 只读任务不允许执行写操作');
  const credentials = new Map();
  const results = [];
  for (const [index, act] of actions.entries()) {
    try {
      assertCurrent();
      let prior;
      try { prior = saved[index]?.result ? JSON.parse(saved[index].result) : null; } catch {}
      const marker = store ? saved[index]?.marker || '<!-- nera-action:' + task.id + ':' + run.id + ':' + index + ' -->' : null;
      // Old executors silently dropped edit fields and query filters. Refresh
      // idempotent legacy steps; preserve confirmed create/comment deliveries.
      const reusable = (READ_ACTIONS.has(act.action) || verified[index])
        && (!run?.legacy || saved[index]?.confirmed_at != null || NON_IDEMPOTENT_ACTIONS.has(act.action))
        && cachedResultValid(act, prior, marker);
      if (reusable) { results.push(prior); continue; }
      if (store && saved[index]?.result) store.transaction(() => {
        store.db.prepare('UPDATE github_steps SET confirmed_at=NULL WHERE run_id=? AND step=?').run(run.id, index);
        store.db.prepare('UPDATE github_runs SET completed_at=NULL WHERE id=?').run(run.id);
      });
      const key = act.repo.toLowerCase();
      if (!credentials.has(key)) credentials.set(key, typeof getGithubToken === 'function' ? await getGithubToken(act.repo) : '');
      const actionToken = credentials.get(key);
      if (!actionToken) throw new Error('missing_github_credentials: 云端缺少 ' + act.repo + ' 的 GitHub 凭据');
      assertCurrent();
      const replaying = Boolean(saved[index]?.attempted_at || saved[index]?.result || run?.legacy === 2);
      if (NON_IDEMPOTENT_ACTIONS.has(act.action) && !deliveries[index] && isRecord(prior)) {
        const url = act.action === 'comment_issue' ? prior.comment_url : prior.url;
        if (cachedResultValid(act, prior, marker, false)) deliveries[index] = {
          action: act.action, number: Number(prior.number), url,
          ...(positiveInteger(prior.comment_id) ? { comment_id: Number(prior.comment_id) } : {})
        };
      }
      const rememberDelivery = delivery => {
        assertCurrent();
        deliveries[index] = delivery.attempted ? delivery : { ...deliveries[index], ...delivery };
        if (store) store.db.prepare('UPDATE github_steps SET plan=? WHERE run_id=? AND step=?')
          .run(JSON.stringify({ ...act, [DELIVERY_CHECKPOINT]: deliveries[index] }), run.id, index);
      };
      if (deliveries[index]) rememberDelivery(deliveries[index]);
      if (store) store.db.prepare('UPDATE github_steps SET attempted_at=?,result=NULL,confirmed_at=NULL WHERE run_id=? AND step=?').run(Date.now(), run.id, index);
      const result = await runSingleGithubAction(act, { token: actionToken, fetchImpl, signal, marker, replaying,
        legacyUntracked: run?.legacy === 2, assertCurrent, deliveryCheckpoint: deliveries[index], rememberDelivery });
      assertCurrent();
      if (store) store.db.prepare('UPDATE github_steps SET result=?,confirmed_at=?,plan=? WHERE run_id=? AND step=?')
        .run(JSON.stringify(result), Date.now(), JSON.stringify({ ...act,
          ...(deliveries[index] ? { [DELIVERY_CHECKPOINT]: deliveries[index] } : {}),
          ...(!READ_ACTIONS.has(act.action) ? { [VERIFIED_CHECKPOINT]: 1 } : {}) }), run.id, index);
      results.push(result);
    } catch (error) {
      const detail = new Error('GitHub 第 ' + (index + 1) + ' 步失败：' + error.message + '\n已执行的步骤及交付地址：' + JSON.stringify(results), { cause: error });
      detail.retryable = Boolean(error.retryable || error instanceof TypeError || /HTTP (?:408|429|5\d\d)|timed? ?out|ECONNRESET/i.test(error.message));
      throw detail;
    }
  }
  assertCurrent();
  if (store) store.db.prepare('UPDATE github_runs SET completed_at=COALESCE(completed_at,?) WHERE id=?').run(Date.now(), run.id);
  return {
    content: `已在云端直接执行 GitHub Issue 操作：\n\`\`\`json\n${JSON.stringify(results, null, 2)}\n\`\`\``,
    tokens: tokensUsed,
    results
  };
}
