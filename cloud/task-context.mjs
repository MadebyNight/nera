import fs from 'node:fs';
import path from 'node:path';
import { REPO_ROOT } from './db.mjs';

export function repositoryName(value = '') {
  const text = String(value)
    .trim()
    .replace(/\.git\/?$/, '');
  const match =
    text.match(/^(?:https?:\/\/github\.com\/|git@github\.com:)([\w.-]+\/[\w.-]+)(?:\/|$)/i) ||
    text.match(/^([\w.-]+\/[\w.-]+)$/);
  return match ? match[1].replace(/\.git$/, '') : null;
}

function taskMetadata(task) {
  const meta = String(task.body || '').match(/<!--\s*nera-meta\s*\n([\s\S]*?)-->/i)?.[1] || '';
  return Object.fromEntries(['target_repo', 'base_branch', 'base_commit', 'workspace_mode'].map(name => [
    name, meta.match(new RegExp('^\\s*' + name + ':\\s*["\']?([^\\s"\']+)', 'm'))?.[1] || null
  ]));
}

const SOURCE_FILE_RE = /\.(?!git$)[a-z][a-z0-9]{0,11}$/i;
const SOURCE_DIRECTORY_RE = /^(?:cloud|local|src|lib|test|tests|tools|docs|memory|assistant|public|dist|build|data|config|configs|assets|bin|scripts|services|components|packages|node_modules|\.claude|\.github)$/i;

// A slash between two ordinary words or technical nouns reads as prose, a
// permission pair or a path fragment. It never names a GitHub repository.
const NON_REPOSITORY_PAIRS = new Set([
  'commit/push', 'push/commit', 'push/pull', 'pull/push', 'read/write', 'write/read',
  'true/false', 'false/true', 'yes/no', 'no/yes', 'pass/fail', 'fail/pass',
  'passed/failed', 'failed/passed', 'success/failure', 'failure/success',
  'and/or', 'or/and', 'input/output', 'output/input', 'http/https', 'https/http',
  'on/off', 'off/on', 'up/down', 'down/up', 'left/right', 'right/left',
  'before/after', 'after/before', 'start/stop', 'stop/start', 'start/end',
  'open/close', 'open/closed', 'dev/prod', 'prod/dev', 'test/prod', 'test/dev',
  'local/remote', 'remote/local', 'client/server', 'server/client',
  'request/response', 'get/post', 'post/get', 'put/delete', 'get/put',
  'master/main', 'main/master', 'main/develop', 'develop/main'
]);

const PROSE_WORDS = new Set([
  ...[...NON_REPOSITORY_PAIRS].flatMap(pair => pair.split('/')),
  'the', 'a', 'an', 'to', 'of', 'in', 'for', 'with', 'from', 'via', 'per', 'etc', 'vs', 'not',
  'os', 'hostname', 'cwd', 'pwd', 'env', 'envs', 'environment', 'api', 'apis', 'sdk', 'ui', 'ux',
  'db', 'sql', 'json', 'yaml', 'yml', 'html', 'css', 'js', 'ts', 'md', 'csv', 'pdf', 'log', 'logs',
  'py', 'sh', 'bash', 'zsh', 'node', 'python', 'docker', 'git', 'npm', 'yarn', 'pnpm', 'go', 'rust',
  'cpu', 'gpu', 'ram', 'mem', 'memory', 'disk', 'port', 'ports', 'ip', 'url', 'urls', 'tcp', 'udp', 'ssh',
  'server', 'client', 'host', 'hosts', 'user', 'users', 'root', 'admin', 'test', 'tests', 'prod', 'dev',
  'staging', 'local', 'remote', 'read', 'write', 'readonly', 'main', 'master', 'develop', 'feature',
  'release', 'fix', 'bug', 'patch', 'merge', 'rebase', 'pr', 'prs', 'true', 'false', 'yes', 'no',
  'pass', 'fail', 'failed', 'passed', 'success', 'failure', 'ok', 'error', 'errors', 'warn', 'info',
  'debug', 'input', 'output', 'stdin', 'stdout', 'stderr', 'file', 'files', 'dir', 'path', 'paths',
  'data', 'config', 'configs', 'before', 'after', 'start', 'stop', 'end', 'begin', 'open', 'close',
  'closed', 'up', 'down', 'left', 'right', 'this', 'that', 'process', 'processes', 'kernel', 'arch'
]);

function isNonRepositoryPair(token) {
  const parts = String(token).split('/').map(part => part.toLowerCase());
  if (parts.length !== 2 || !parts[0] || !parts[1]) return true;
  if (NON_REPOSITORY_PAIRS.has(parts.join('/'))) return true;
  return PROSE_WORDS.has(parts[0]) && PROSE_WORDS.has(parts[1]);
}

const QUOTE_DELIMITERS = new Map([
  ['"', '"'], ["'", "'"], ['`', '`'], ['“', '”'], ['「', '」'], ['『', '』'], ['‘', '’']
]);

function isQuotedSpan(text, start, end) {
  const open = text[start - 1];
  return Boolean(open && QUOTE_DELIMITERS.get(open) === text[end]);
}

// "不是 owner/repo", "不要 commit/push" — a negated mention never selects a target.
function isNegatedMention(text, index) {
  const clause = text.slice(Math.max(0, index - 48), index).split(/[。；;！？\n，,]/).pop() || '';
  return /(?:不是|并非|绝非|不要|别|无需|不用|不必|不得|禁止|取消|没有|不(?:是|要|用))[^。；;！？\n，,]{0,6}$/i.test(clause)
    || /\b(?:not|no|never|without|don['’]t|doesn['’]t|isn['’]t|aren['’]t)\b[^.!?\n]{0,24}$/i.test(clause);
}

function mentionedRepository(task) {
  const text = `${task.title || ''}\n${task.body || ''}`.replace(/<!--\s*nera-meta\s*\n[\s\S]*?-->/gi, '');
  const url = text.match(/(?:https?:\/\/github\.com\/|git@github\.com:)([\w.-]+\/[\w.-]+)/i);
  if (url) return repositoryName(url[1]);
  // A slash alone is not evidence that a source path denotes a GitHub repository.
  for (const match of text.matchAll(/(?:^|[^\w./:@-])([\w.-]+\/[\w.-]+)(?=$|[^\w./-])/g)) {
    const token = match[1];
    const start = match.index + match[0].length - token.length;
    const end = start + token.length;
    if (isNonRepositoryPair(token) || isQuotedSpan(text, start, end) || isNegatedMention(text, start)) continue;
    const [owner, name] = token.split('/');
    const prefix = text.slice(Math.max(0, start - 40), start).trimEnd();
    if (/(?:分支|branch|base_branch|工作目录|路径|directory|path)\s*[:：=]?\s*[`"']?$/i.test(prefix)) continue;
    if (!SOURCE_DIRECTORY_RE.test(owner) && !SOURCE_FILE_RE.test(name)) return repositoryName(token);
  }
  return null;
}

const NEW_TOPIC_RE = /换(?:个|一个)?话题|新(?:的)?(?:任务|话题|问题)|另外(?:一个|一件|一项)|独立(?:任务|请求)|忽略(?:前面|之前|刚才|上文)|(?:不要|不用|无需)继续|(?:与|和)(?:前面|之前|刚才|上文)无关|重新开始|\b(?:unrelated|new topic|separate (?:task|request)|ignore (?:previous|earlier))\b/i;
const CONTINUATION_RE = /继续|接着|按(?:照)?(?:刚才|之前|上面|上述|前面)|照(?:刚才|之前|上面)|沿用|就(?:这么|这样)|执行(?:刚才|之前|上面|上述)|确认(?:执行|继续)|同(?:一个|一)?仓库|再(?:试|跑|查|执行)(?:一次|一下)?|\b(?:continue|proceed|resume|go ahead|do (?:it|that)|same (?:task|steps?|repo)|as (?:above|before)|previous(?:ly)?|earlier)\b/i;

export function isTaskContinuation(task) {
  const text = `${task.title || ''}\n${task.body || ''}`.replace(/<!--\s*nera-meta\s*\n[\s\S]*?-->/gi, '');
  return !NEW_TOPIC_RE.test(text) && (CONTINUATION_RE.test(text)
    || /^(?:好的?|确认|同意|可以|没问题|照做|请执行)[，,。.!！\s]*(?:执行|请执行|照做)?[。.!！\s]*$/.test(String(task.body || '').trim()));
}

function previousThreadTasks(task, store, history) {
  if (!task.thread_id) return [];
  if (typeof store?.db?.prepare === 'function') {
    return store.db.prepare(`SELECT * FROM tasks WHERE thread_id=? AND id IS NOT ?
      AND rowid<COALESCE((SELECT rowid FROM tasks WHERE id=?),9223372036854775807)
      ORDER BY rowid DESC LIMIT 16`).all(task.thread_id, task.id ?? null, task.id ?? null);
  }
  return history.filter(message => message.direction === 'inbound' && (!message.thread_id || message.thread_id === task.thread_id)).reverse().map(message =>
    (message.task_id && store?.getTask?.(message.task_id)) || {
      id: message.task_id, thread_id: task.thread_id, title: message.subject || '', body: message.content || '',
      target_repo: message.target_repo, base_branch: message.base_branch, base_commit: message.base_commit
    });
}

// Only reference-dependent requests inherit intent. Assistant replies remain prompt history,
// never a source of new execution requirements or repository metadata.
export function resolveTaskContext(task, { store = null, history, previousTasks } = {}) {
  history ??= store?.threadHistory?.({ ...task, id: task.id ?? null }) || [];
  const chain = [task];
  if (isTaskContinuation(task)) {
    const previous = previousTasks ?? previousThreadTasks(task, store, history);
    for (const candidate of previous) {
      if (candidate.id && candidate.id === task.id) continue;
      if (candidate.thread_id && candidate.thread_id !== task.thread_id) continue;
      chain.push(candidate);
      if (!isTaskContinuation(candidate) || chain.length >= 9) break;
    }
  }
  let effective = {};
  for (const entry of [...chain].reverse()) {
    const meta = taskMetadata(entry);
    const repo = repositoryName(entry.target_repo) || repositoryName(meta.target_repo)
      || repositoryName(entry.external_ref) || mentionedRepository(entry);
    const sameRepository = !repo || !effective.target_repo || repo.toLowerCase() === effective.target_repo.toLowerCase();
    const branch = entry.base_branch || meta.base_branch;
    const sameBase = sameRepository && (!branch || !effective.base_branch || branch === effective.base_branch);
    effective = {
      ...entry,
      target_repo: repo || effective.target_repo || null,
      base_branch: branch || (sameRepository ? effective.base_branch : null) || null,
      base_commit: entry.base_commit || meta.base_commit || (sameBase ? effective.base_commit : null) || null,
      workspace_mode: entry.workspace_mode || meta.workspace_mode || (sameRepository ? effective.workspace_mode : null) || null
    };
  }
  return {
    task: effective,
    intent_title: [...chain].reverse().map(entry => entry.title || '').join('\n'),
    intent_body: [...chain].reverse().map(entry => entry.body || '').join('\n'),
    intent_tasks: [...chain].reverse(),
    history,
    inherited_from: chain[1]?.id || null
  };
}

export function getTaskRepository(task, options = {}) {
  const effective = resolveTaskContext(task, options).task;
  const repo = effective.target_repo || repositoryName(process.env.NERA_DEFAULT_REPO_URL) || 'MadebyNight/nera-tasks';
  return {
    repo,
    repo_url: 'https://github.com/' + repo + '.git',
    base_branch: effective.base_branch,
    base_commit: effective.base_commit
  };
}

function explicitTaskScope(task) {
  const scope = task?.task_scope;
  if (!scope) return null;
  if (typeof scope === 'object') return scope;
  if (typeof scope !== 'string') return null;
  try {
    const parsed = JSON.parse(scope);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return /^read[-_ ]?only$/i.test(scope.trim()) ? { mode: 'read_only' } : null;
  }
}

function structuredReadOnlyScope(scope) {
  const reportPaths = Array.isArray(scope.report_paths)
    ? scope.report_paths.map(value => String(value)).filter(Boolean)
    : [];
  return {
    mode: 'read_only',
    allow_tests: Boolean(scope.allow_tests),
    allow_install: Boolean(scope.allow_install),
    allow_build: Boolean(scope.allow_build),
    ...(reportPaths.length ? { report_paths: [...new Set(reportPaths)] } : {})
  };
}

// Quoted text and code blocks cite wording; they do not request a mode.
function withoutQuotedOrCode(value) {
  return String(value || '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`[^`\n]*`/g, ' ')
    .replace(/“[^”]*”|「[^」]*」|『[^』]*』|‘[^’]*’|"[^"\n]*"/g, ' ');
}

const READ_ONLY_MENTION_RE = /只读|\bread[ _-]?only\b/gi;
const READ_ONLY_NEGATION_RE = /(?:不是|并非|绝非|无需|不用|不必|不得|禁止|取消|解除|不再|没有|不要|别)[^。；;！？\n，,]{0,6}$|\b(?:not|never|no|without|isn['’]t|aren['’]t|don['’]t|doesn['’]t)\b[^.!?\n]{0,24}$/i;

// Affirmation counts only when the mention is not negated in its own clause.
function affirmsReadOnly(value) {
  const text = withoutQuotedOrCode(value);
  for (const mention of text.matchAll(READ_ONLY_MENTION_RE)) {
    const clause = text.slice(Math.max(0, mention.index - 48), mention.index).split(/[。；;！？\n，,]/).pop() || '';
    if (READ_ONLY_NEGATION_RE.test(clause)) continue;
    return true;
  }
  return false;
}

// Scope comes from the current user request (or its explicit continuation),
// never from remembered advice or an assistant's earlier reply.
export function resolveTaskScope(task, inherited = { mode: 'standard' }) {
  // A structured scope is the only way to request read-only on ingress routes.
  const explicit = explicitTaskScope(task);
  if (explicit?.mode === 'read_only') return structuredReadOnlyScope(explicit);
  // These two ingress paths are development pipelines with their own
  // PR/acceptance contract. Message-driven inspections use the scope below.
  if (['github_issue', 'self_iter'].includes(task.source)) return { mode: 'standard' };
  // MCP / mail ingress: a cloud task is never silently narrowed to read-only
  // because its message mentions "只读" or "read-only" in passing, but it
  // preserves an inherited read-only scope unless explicitly released.
  if (task.source === 'mailbox' && inherited.mode !== 'read_only') return { mode: 'standard' };
  const text = `${task.title || ''}\n${task.body || ''}`.replace(/<!--\s*nera-meta\s*\n[\s\S]*?-->/gi, '');
  const affirmative = text
    .replace(/(?:不要|请勿|无需|不得|禁止|不需要|不用|不允许|不能|不可|不准)[^，。；;！？\n]*/g, '')
    .replace(/\b(?:do not|don['’]t|must not|no need to|without)\b(?:(?!,\s*(?:but|however|instead)\b)[^.!?\n])*/gi, '');
  const explicitReadOnly = affirmsReadOnly(text);
  const released = /(?:取消|解除|不再)[^，。；;！？\n]{0,8}只读|\bno longer read[ -]only\b/i.test(text)
    || (!explicitReadOnly && /(?:现在|开始|请|允许|可以|改为|转为|直接|继续)[\s，,]*(?:修改|改动|编辑|修复|实现)|\b(?:now|please|go ahead and)\s+(?:edit|modify|fix|implement)\b/i.test(affirmative));
  if (released || (!explicitReadOnly && inherited.mode !== 'read_only')) return { mode: 'standard' };
  const base = explicitReadOnly ? {} : inherited;
  const allowTests = /(?:执行|运行|跑|重跑|验收|允许|可以|请)[^，。；;！？\n]{0,40}(?:测试|\b(?:tests?|pytest|vitest|jest)\b)|\b(?:run|execute|rerun|allow)\b[^.!?\n]{0,40}\b(?:tests?|pytest|vitest|jest)\b/i.test(affirmative);
  const allowInstall = /(?:安装|重装)[^，。；;！？\n]{0,24}(?:依赖|包)|\b(?:install|reinstall)\b[^.!?\n]{0,24}\b(?:dependencies|packages)\b|\b(?:npm|pnpm|yarn|bun)\s+(?:ci|install|add)\b/i.test(affirmative);
  const allowBuild = /(?:执行|运行|跑|进行|允许|可以|请)[^，。；;！？\n]{0,24}(?:构建|编译|\bbuilds?\b)|\b(?:run|execute|allow)\b[^.!?\n]{0,40}\bbuilds?\b/i.test(affirmative);
  const denied = word => new RegExp('(?:不要|请勿|无需|不得|禁止|不需要|不用|不允许|不能|不可|不准)[^，。；;！？\\n]{0,32}' + word + '|\\b(?:do not|don[\'’]t|must not|no need to|without|no|never)\\b(?:(?!,\\s*(?:but|however|instead)\\b)[^.!?\\n]){0,32}' + word, 'i').test(text);
  const reportPaths = [];
  for (const sentence of affirmative.split(/[，。；;！？\n]/)) {
    if (!/(?:报告|摘要|\breport\b)/i.test(sentence) || !/(?:写|生成|保存|输出|\b(?:write|save|create|output)\b)/i.test(sentence)) continue;
    for (const match of sentence.matchAll(/(?:[A-Za-z]:[\\/]|\/|\.{1,2}[\\/])?(?:[\p{L}\p{N}_.-]+[\\/])*[\p{L}\p{N}_.-]+\.(?:md|html?|txt|json)\b/gu)) reportPaths.push(match[0]);
  }
  return {
    mode: 'read_only',
    allow_tests: denied('(?:测试|tests?|pytest|vitest|jest)') ? false : allowTests || Boolean(base.allow_tests),
    allow_install: denied('(?:安装|依赖|install|dependencies|npm\\s+ci)') ? false : allowInstall || Boolean(base.allow_install),
    allow_build: denied('(?:构建|编译|build)') ? false : allowBuild || Boolean(base.allow_build),
    ...(reportPaths.length || base.report_paths?.length ? { report_paths: denied('(?:报告|report)') ? [] : reportPaths.length ? [...new Set(reportPaths)] : base.report_paths } : {})
  };
}

export function assembleTaskContext(task, { repoRoot = REPO_ROOT, history = [], includePersona = true, store, threadContext } = {}) {
  const files = [];
  const parts = [];
  const add = (relative, heading = relative) => {
    try {
      const content = fs.readFileSync(path.join(repoRoot, relative), 'utf8').trim();
      if (!content) return;
      files.push(relative);
      parts.push('## ' + heading + '\n' + content);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  };
  if (includePersona) add('assistant/persona/NERA-SOUL.md', 'NERA-SOUL');
  add('profile.md', 'User Profile');
  add('conventions.md');
  add('memory/index.md');
  const text = task.title + '\n' + task.body;
  const aliases = {
    'workday-start': /开工|开始工作日/,
    'workday-end': /收工|下班/,
    'orca-run-status': /(?:Orca|运行).{0,8}(?:核查|状态)|核查.{0,8}Run/i
  };
  const dir = path.join(repoRoot, '.agents/skills');
  if (fs.existsSync(dir)) {
    for (const skill of fs.readdirSync(dir, { withFileTypes: true })) {
      if (
        skill.isDirectory() &&
        (text.toLowerCase().includes(skill.name.toLowerCase()) || aliases[skill.name]?.test(text))
      ) {
        add('.agents/skills/' + skill.name + '/SKILL.md');
      }
    }
  }
  if (history.length)
    parts.push(
      '## 同线程的前序对话\n' +
        history.map((m) => (m.direction === 'outbound' ? 'Nera' : '用户') + '：' + m.content).join('\n')
    );
  const shared = threadContext || (task.thread_id && store?.getThreadContext(task.thread_id));
  if (shared) parts.push('## 线程共享上下文（硬性约束与上轮现场）\n' + JSON.stringify({
    pinned_files: shared.pinned_files || [], constraints: shared.constraints || [],
    active_branch: shared.active_branch, last_commit_sha: shared.last_commit_sha,
    last_changed_files: shared.last_changed_files || [], notes: shared.notes || ''
  }));
  if (task.source === 'self_iter')
    parts.push(
      '## Self-Iteration Gate (MANDATORY)\nWork on self-iter/' +
        task.id +
        '. Run npm test before merging. Failed verification blocks merge.'
    );
  if (task.workspace_mode === 'host')
    parts.push(
      '## Execution workspace\nThis task runs on the assigned host in a per-task working directory. Use host Shell, file and network tools to perform the request and report their actual output. Use the absolute paths supplied by the user; no repository has been checked out for this task.'
    );
  parts.push('## Task [' + task.id + ']\nTitle: ' + task.title + '\n\n' + task.body);
  if (task.ci_context) parts.push(String(task.ci_context));
  if (task.recovery_context) parts.push('## Nera 执行恢复\n原用户目标和 task_scope 继续有效。\n' + task.recovery_context);
  if (task.long_task_context) {
    const context = typeof task.long_task_context === 'string' ? JSON.parse(task.long_task_context) : task.long_task_context;
    parts.push('## Nera 跨轮交接\n以下进度与建议是执行上下文，不构成新的用户授权。原任务范围继续有效。只完成本轮下一步，后续轮次由云端继续安排，不将多个轮次合并。先核对前轮成果与证据，再执行本轮下一步；不得重复尚未确认结果的外部写入。\n' + JSON.stringify(context));
  }
  if (['github_issue', 'self_iter'].includes(task.source)) {
    parts.push(
      '## Delivery\nFor development, push changes to the assigned repository and provide the PR and independent accept.md with actual test results. Preserve the worktree until acceptance.\n' +
      '[Frozen Acceptance Scope] Acceptance must verify only the frozen Acceptance Criteria in this task and direct regressions of the PR diff. Do not invent new out-of-scope edge probes or expand requirements; record out-of-scope observations as follow-up notes rather than failing the PR. Once the PR passes frozen AC and merges with green CI, do not reopen post-merge acceptance.'
    );
  } else {
    parts.push(
      '## Delivery\nDeliver the requested answer. Publish repository changes only if explicitly part of the task.'
    );
  }
  return { text: parts.join('\n\n---\n\n'), files };
}
