const ISSUE_ACTION_RE = /(创建|新建|开启|编辑|修改|更新|加|打上|添加|移除|删除|去掉|评论|回复|关闭|重开|查询|查看|列出|create|open|edit|update|add|remove|label|comment|close|reopen|query|get|list)/i;
const ISSUE_OBJECT_RE = /(github\s*issue|nera-tasks|\bissues?\b|#\d+|标签|labels?)/i;
const CODE_REPO_RE = /(源码|改代码|修改代码|代码库|本地文件|worktree|跑单测|单元测试|测试套件|npm\s+test|pytest|构建|build|pull\s*request|\bPR\b|commit|push|分支|branch|重构|refactor|实现.{0,12}功能|修复.{0,12}(bug|代码|报错))/i;

export function isPureGithubIssueTask(title = '', body = '') {
  const text = `${title || ''}\n${body || ''}`;
  if (!text.trim()) return false;
  if (CODE_REPO_RE.test(text)) return false;
  return ISSUE_OBJECT_RE.test(text) && ISSUE_ACTION_RE.test(text);
}

function extractRepoHint(text) {
  const m = String(text || '').match(/\b([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\b/);
  return m ? m[1] : (process.env.NERA_TASKS_REPO || 'MadebyNight/nera-tasks');
}

function parseJsonArrayFromModel(text) {
  const trimmed = String(text || '').trim();
  const fenced = trimmed.match(/```(?:json)?\s*\r?\n([\s\S]*?)```/i);
  const raw = fenced ? fenced[1].trim() : trimmed;
  const parsed = JSON.parse(raw);
  return Array.isArray(parsed) ? parsed : (Array.isArray(parsed?.actions) ? parsed.actions : [parsed]);
}

async function runSingleGithubAction(act, { token, fetchImpl }) {
  const repoFull = act.repo && act.repo.includes('/') ? act.repo : (process.env.NERA_TASKS_REPO || 'MadebyNight/nera-tasks');
  const [owner, repo] = repoFull.split('/');
  const base = `https://api.github.com/repos/${owner}/${repo}/issues`;
  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: 'application/vnd.github+json',
    'User-Agent': 'nera-cloud',
    'Content-Type': 'application/json'
  };

  const action = String(act.action || '').toLowerCase();
  const num = Number(act.issue_number || act.number || 0);

  if (action === 'create' || action === 'create_issue') {
    const res = await fetchImpl(base, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        title: act.title || 'Untitled Issue',
        body: act.body || '',
        ...(Array.isArray(act.labels) && act.labels.length ? { labels: act.labels } : {})
      })
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(`GitHub create_issue HTTP ${res.status}: ${data.message || ''}`);
    return { action, number: data.number, url: data.html_url, state: data.state };
  }

  if (action === 'list' || action === 'list_issues') {
    const state = act.state || 'open';
    const res = await fetchImpl(`${base}?state=${encodeURIComponent(state)}&per_page=10`, { headers });
    const data = await res.json().catch(() => []);
    if (!res.ok) throw new Error(`GitHub list_issues HTTP ${res.status}: ${data.message || ''}`);
    return { action, count: Array.isArray(data) ? data.length : 0, issues: (Array.isArray(data) ? data : []).map((i) => ({ number: i.number, title: i.title, state: i.state, labels: (i.labels || []).map((l) => l.name) })) };
  }

  if (!Number.isInteger(num) || num <= 0) {
    throw new Error(`Missing valid issue_number for action "${action}"`);
  }
  const issueUrl = `${base}/${num}`;

  if (action === 'get' || action === 'get_issue') {
    const res = await fetchImpl(issueUrl, { headers });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(`GitHub get_issue HTTP ${res.status}: ${data.message || ''}`);
    return { action, number: data.number, url: data.html_url, state: data.state, title: data.title, labels: (data.labels || []).map((l) => l.name) };
  }

  if (action === 'comment' || action === 'comment_issue') {
    const res = await fetchImpl(`${issueUrl}/comments`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ body: act.comment || act.body || '' })
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(`GitHub comment_issue HTTP ${res.status}: ${data.message || ''}`);
    return { action, number: num, comment_url: data.html_url };
  }

  if (action === 'add_labels') {
    const res = await fetchImpl(`${issueUrl}/labels`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ labels: Array.isArray(act.labels) ? act.labels : [] })
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(`GitHub add_labels HTTP ${res.status}: ${data.message || ''}`);
    return { action, number: num, labels: (Array.isArray(data) ? data : []).map((l) => l.name) };
  }

  if (action === 'remove_label' || action === 'remove_labels') {
    const toRemove = Array.isArray(act.labels) ? act.labels : (act.label ? [act.label] : []);
    for (const lbl of toRemove) {
      const res = await fetchImpl(`${issueUrl}/labels/${encodeURIComponent(lbl)}`, { method: 'DELETE', headers });
      if (!res.ok && res.status !== 404) {
        const data = await res.json().catch(() => ({}));
        throw new Error(`GitHub remove_label HTTP ${res.status}: ${data.message || ''}`);
      }
    }
    return { action, number: num, removed: toRemove };
  }

  const patch = {};
  if (act.title !== undefined) patch.title = act.title;
  if (act.body !== undefined) patch.body = act.body;
  if (Array.isArray(act.labels)) patch.labels = act.labels;
  if (action === 'close' || action === 'close_issue') patch.state = 'closed';
  if (action === 'reopen' || action === 'reopen_issue') patch.state = 'open';
  if (act.state) patch.state = act.state;

  const res = await fetchImpl(issueUrl, { method: 'PATCH', headers, body: JSON.stringify(patch) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`GitHub update_issue HTTP ${res.status}: ${data.message || ''}`);
  return { action: action || 'edit_issue', number: data.number, url: data.html_url, state: data.state, labels: (data.labels || []).map((l) => l.name) };
}

export async function executeGithubIssueTask(task, {
  getGithubToken,
  magpieUrl,
  magpieKey = '',
  passport,
  fetchImpl = globalThis.fetch,
  signal = null
}) {
  const repoHint = extractRepoHint(`${task.title || ''}\n${task.body || ''}`);
  const token = typeof getGithubToken === 'function' ? await getGithubToken(repoHint).catch(() => '') : '';
  if (!token) {
    throw new Error(`missing_github_credentials: 云端缺少可用的 GitHub 凭据（需要 ${repoHint} 的 GitHub App Installation Token 或具备 repo/issues 写权限的 GITHUB_TOKEN）`);
  }

  const endpoint = `${magpieUrl.replace(/\/$/, '')}/v1/chat/completions`;
  const headers = {
    'Content-Type': 'application/json',
    'X-Nera-Task-Id': task.id,
    'X-Nera-Passport-Id': passport?.id || ''
  };
  if (magpieKey) headers.Authorization = `Bearer ${magpieKey}`;

  const systemPrompt = [
    '你是一个 GitHub Issue 指令解析器。根据用户请求输出纯 JSON 数组，每个元素代表一个 GitHub Issue REST 操作：',
    '支持 action: create_issue | edit_issue | add_labels | remove_labels | comment_issue | close_issue | reopen_issue | get_issue | list_issues。',
    '字段: { "action": "...", "repo": "owner/repo (默认 MadebyNight/nera-tasks)", "issue_number": 4, "title": "...", "body": "...", "labels": ["..."], "comment": "...", "state": "open|closed" }。',
    '只输出纯 JSON 数组，不要包含其他解释。'
  ].join('\n');

  const res = await fetchImpl(endpoint, {
    method: 'POST',
    headers,
    signal,
    body: JSON.stringify({
      model: passport?.model_group || 'group/nera-brain',
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: `${task.title || ''}\n\n${task.body || ''}` }
      ]
    })
  });
  if (!res.ok) {
    const errBody = await res.text().catch(() => '');
    throw new Error(`Magpie returned ${res.status}: ${errBody}`);
  }
  const data = await res.json();
  const content = data?.choices?.[0]?.message?.content || data?.content?.[0]?.text || '';
  const actions = parseJsonArrayFromModel(content);
  const results = [];
  for (const act of actions) {
    results.push(await runSingleGithubAction(act, { token, fetchImpl }));
  }

  const usage = data?.usage || {};
  const tokensUsed = (usage.prompt_tokens || usage.input_tokens || 0) + (usage.completion_tokens || usage.output_tokens || 0);

  return {
    content: `已在云端直接执行 GitHub Issue 操作：\n\`\`\`json\n${JSON.stringify(results, null, 2)}\n\`\`\``,
    tokens: tokensUsed,
    results
  };
}
