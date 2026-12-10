import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { StringDecoder } from 'node:string_decoder';
import { captureTaskArtifacts } from './task-artifacts.mjs';

async function tryResolveGithubToken(opts) {
  try {
    const mod = await import('../cloud/github-credential-helper.mjs');
    if (typeof mod?.resolveGithubTokenAsync === 'function') {
      return await mod.resolveGithubTokenAsync(opts);
    }
  } catch {
    // Standalone ~/.nera-node installs do not bundle cloud/; fall back to env tokens
  }
  return '';
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const HOOK_SCRIPT_PATH = path.join(__dirname, 'claude-hooks.mjs');
const repositoryPreparations = new Map();

function repoNameFromUrl(repoUrl) {
  const base = (repoUrl || 'agent-memory').split('/').pop() || 'agent-memory';
  return base.replace(/\.git$/, '');
}

function repoIdentity(value) {
  if (!value) return '';
  const scp = String(value).match(/^[\w.-]+@([^:]+):(.+)$/);
  if (scp) return scp[1].toLowerCase() + '/' + scp[2].replace(/\.git\/?$/, '');
  try {
    const url = new URL(value);
    if (url.protocol === 'file:') return path.resolve(fileURLToPath(url));
    return url.host.toLowerCase() + '/' + url.pathname.replace(/^\/|\/$/g, '').replace(/\.git$/, '');
  } catch { return path.resolve(value); }
}

function gitResult(args, cwd, spawnFn = spawnSync, env = process.env) {
  return spawnFn('git', args, { cwd, env, encoding: 'utf8', timeout: 30000 });
}

// Diagnostics only: keep a bounded tail of the raw stream so a multi-hour task
// cannot grow the daemon's heap without limit. The task itself is never killed
// by duration or token counters; only this local copy of the transcript is capped.
export const STREAM_TAIL_LIMIT_BYTES = 256 * 1024;
export const RESULT_TEXT_LIMIT_CHARS = 512 * 1024;

function createBoundedTail(limit = STREAM_TAIL_LIMIT_BYTES) {
  let chunks = [];
  let size = 0;
  const trim = () => {
    while (size > limit && chunks.length > 1) {
      const first = chunks[0];
      const excess = size - limit;
      if (first.length <= excess) { chunks.shift(); size -= first.length; }
      else { chunks[0] = first.subarray(excess); size -= excess; return; }
    }
    const only = chunks[0];
    if (only && only.length > limit) { chunks[0] = only.subarray(only.length - limit); size = limit; }
  };
  return {
    push(value) {
      const buffer = Buffer.isBuffer(value) ? value : Buffer.from(String(value));
      // Copy shared slabs so retaining the tail does not pin an entire pipe read.
      const copy = Buffer.from(buffer);
      chunks.push(copy);
      size += copy.length;
      trim();
    },
    toString() { return Buffer.concat(chunks).toString('utf8'); },
    get size() { return size; }
  };
}

export function reclaimWorktree(owner, spawnFn = spawnSync) {
  if (!owner?.owner_file || !owner.worktree_dir || !owner.repo_dir || !owner.branch || !owner.id) return false;
  const git = (args, cwd = owner.repo_dir) => gitResult(args, cwd, spawnFn);
  if (!fs.existsSync(owner.worktree_dir)) return true;
  let marker;
  try { marker = JSON.parse(fs.readFileSync(owner.owner_file, 'utf8')); } catch { return false; }
  if (marker.id !== owner.id || marker.branch !== owner.branch || marker.worktree_dir !== owner.worktree_dir) return false;
  const branch = git(['symbolic-ref', '--short', 'HEAD'], owner.worktree_dir);
  const head = git(['rev-parse', 'HEAD'], owner.worktree_dir);
  if (branch.status !== 0 || branch.stdout.trim() !== owner.branch || head.status !== 0) return false;
  const revision = head.stdout.trim();
  const aligned = git(['rev-list','--count','HEAD','--not','--remotes=origin'],owner.worktree_dir);
  if (aligned.status !== 0 || aligned.stdout.trim() !== '0') return false;
  const reachable = git(['for-each-ref', '--contains', revision, '--format=%(refname)', 'refs/remotes/origin/']);
  // Ignored files count as user data too: --force would delete them silently.
  const changes = git(['status', '--porcelain', '--ignored', '--untracked-files=all'], owner.worktree_dir);
  if (reachable.status !== 0 || !reachable.stdout.trim() || changes.status !== 0) return false;
  // Preserve unpushed work and user-created files even when the cloud has accepted a result.
  const privatePaths = new Set();
  const settingsPath = path.join(owner.worktree_dir,'.claude/settings.local.json');
  try {
    if (owner.settings_sha256 && crypto.createHash('sha256').update(fs.readFileSync(settingsPath)).digest('hex') === owner.settings_sha256) privatePaths.add('.claude/settings.local.json');
  } catch {}
  if (owner.accept_sha256) {
    try {
      const content = fs.readFileSync(path.join(owner.worktree_dir, 'accept.md'));
      if (crypto.createHash('sha256').update(content).digest('hex') === owner.accept_sha256) privatePaths.add('accept.md');
    } catch {}
  }
  // Only known, regenerable runner artifacts may disappear with the worktree.
  const unexpected = changes.stdout.split(/\r?\n/).filter(Boolean).some(line => {
    const entry = line.slice(3).trim().replace(/^"|"$/g, '');
    if (privatePaths.has(entry)) return false;
    if (privatePaths.has(entry.replace(/\/$/, ''))) return false;
    // Rename/copy entries carry "old -> new"; neither side is a safe artifact.
    return true;
  });
  if (unexpected) return false;
  if (git(['worktree', 'remove', '--force', owner.worktree_dir]).status !== 0) return false;
  return git(['update-ref', '-d', 'refs/heads/' + owner.branch, revision]).status === 0;
}

function extractClaudeResult(outText) {
  const lines = String(outText || '').trim().split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (!line.startsWith('{')) continue;
    try {
      const obj = JSON.parse(line);
      if (obj.type === 'result' && typeof obj.result === 'string' && obj.result.trim()) {
        return obj.result.trim();
      }
    } catch {}
  }
  return outText.slice(-2000);
}

function hasBlockingDenials(outText, scopeEventsFile, resultEvent) {
  const corrections = new Set();
  if (scopeEventsFile) {
    try {
      for (const line of fs.readFileSync(scopeEventsFile, 'utf8').split(/\r?\n/)) {
        let event;
        try { event = JSON.parse(line); } catch { continue; }
        if (event.tool_use_id && event.scope_reason) corrections.add(JSON.stringify([event.tool_use_id, event.tool_name]));
      }
    } catch {}
  }
  const matches = result => Array.isArray(result?.permission_denials)
    && result.permission_denials.some(denial => !corrections.has(JSON.stringify([denial.tool_use_id, denial.tool_name])));
  // The bounded diagnostic tail may no longer hold the final event verbatim.
  if (Array.isArray(resultEvent?.permission_denials)) return matches(resultEvent);
  for (const line of String(outText).split(/\r?\n/).reverse()) {
    let result;
    try { result = JSON.parse(line); } catch { continue; }
    if (result.type !== 'result' || !Array.isArray(result.permission_denials)) continue;
    return matches(result);
  }
  return /"permission_denials":\s*\[\s*\{/i.test(outText);
}

export function taskScopeInstructions(passport) {
  if (passport.task_scope?.mode !== 'read_only') return '';
  return [
    'Nera task scope: read-only inspection. The deliverable is the answer requested in the Task, not a development or environment-repair session.',
    'Read the relevant source, recent commits and existing evidence. Once there is enough evidence for the requested summary, stop exploring and deliver it. Do not edit source/configuration, create a PR or fix unrelated findings.',
    ...(passport.task_scope.report_paths?.length ? ['The user explicitly requested these report output files; writing/editing those paths is allowed: ' + passport.task_scope.report_paths.join(', ')] : []),
    passport.task_scope.allow_tests ? 'Run only the tests explicitly requested in this task.' : 'Do not run tests or benchmarks. Describe existing test coverage from source/reports and label tests not run as unverified.',
    passport.task_scope.allow_install ? 'Dependency installation is explicitly requested; keep it limited to that request.' : 'Do not install or repair dependencies. Missing tools or dependencies belong in the answer, not a troubleshooting loop.',
    passport.task_scope.allow_build ? 'Build verification is explicitly requested.' : 'Do not run builds.',
    'An out-of-scope tool rejection is a scope reminder: use the collected evidence and finish the answer; do not retry an equivalent workflow.',
    'Elapsed time triggers Nera supervision, not task termination. Follow Nera feedback at the next tool boundary without expanding the user-authorized scope.'
  ].join('\n');
}

export function writeWorktreeHooks(worktreeDir, hookScriptPath = HOOK_SCRIPT_PATH, routingEnv = {}) {
  const claudeDir = path.join(worktreeDir, '.claude');
  fs.mkdirSync(claudeDir, { recursive: true });
  const settingsPath = path.join(claudeDir, 'settings.local.json');

  let existing = {};
  if (fs.existsSync(settingsPath)) {
    try {
      existing = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
    } catch {
      existing = {};
    }
  }

  const hookCommand = `node ${JSON.stringify(hookScriptPath.replaceAll('\\', '/'))}`;
  existing.env = { ...(existing.env || {}), ...routingEnv };
  existing.hooks = { ...(existing.hooks || {}) };
  for (const event of ['PreToolUse', 'PostToolUse', 'PermissionRequest', 'SubagentStart', 'Stop']) {
    const groups = Array.isArray(existing.hooks[event]) ? existing.hooks[event] : [];
    // An upgraded node may have used a different path for the same Nera bridge.
    const keep = groups.map(group => ({ ...group, hooks: (group.hooks || []).filter(h =>
      !(h.type === 'command' && /^node\s+".*[/\\]claude-hooks\.mjs"$/.test(h.command || ''))) })).filter(g => g.hooks.length);
    existing.hooks[event] = [...keep, { hooks: [{ type: 'command', command: hookCommand }] }];
  }

  fs.writeFileSync(settingsPath, JSON.stringify(existing, null, 2));
  return settingsPath;
}

export function buildClaudePrompt(passport) {
  if (passport.engine === 'claude-team') {
    return [
      'Use native Claude Code Agent Teams (`dev` / specialist roles) communicating via native Mailbox to implement the change and write/run tests.',
      '- Do not add a separate internal acceptance role; final independent acceptance runs in the outer verification pass.',
      '- Prefix any GitHub PR title and Issue/PR comment body with `[Nera] `.',
      '- When opening a GitHub PR, write a complete PR body following `assistant/pr-template.md`: `## 问题描述`, `## 解决方案`, `## 变更清单`, `## 测试说明` (with final HEAD SHA, exact commands and pass/fail counts), `## 影响范围`, `## 检查清单`, and `Refs #<issue>`. Never open a blank or one-line PR.',
      '',
      passport.prompt
    ].join('\n');
  }
  return `${passport.prompt}\n\n[GitHub Identity Rule] If you create any GitHub PR or Issue/PR comment, prefix the PR title and comment body with "[Nera] ". When opening a PR, write a complete structured body (## 问题描述, ## 解决方案, ## 变更清单, ## 测试说明 with final HEAD SHA and real test command output, ## 影响范围, ## 检查清单, Refs #...) per assistant/pr-template.md; never open a blank or one-line PR.`;
}

export function startPassportRunner(passport, options = {}) {
  const workspaceRoot = options.workBaseDir || options.workspaceRoot || process.env.NERA_WORKSPACES_DIR || process.env.LOCAL_WORKSPACE_ROOT || path.resolve(__dirname, '..');
  const magpieHost = (options.magpieHost || process.env.MAGPIE_HOST || passport.magpie_host || 'http://127.0.0.1:3425').replace(/\/$/, '');
  const magpieKey = options.magpieKey ?? (process.env.MAGPIE_CLIENT_KEY || passport.magpie_key || '');
  const cloudUrl = options.cloudUrl ?? process.env.NERA_CLOUD_URL ?? 'http://127.0.0.1:8787';
  const apiToken = options.apiToken ?? process.env.NERA_API_TOKEN ?? '';
  const spawnSyncImpl = options.spawnSyncImpl || spawnSync;
  const spawnImpl = options.spawnImpl || spawn;
  const skipWorktree = Boolean(options.skipWorktree);
  const workspaceMode = passport.workspace_mode || 'repository';
  const hostWorkspace = workspaceMode === 'host';

  const repoName = repoNameFromUrl(passport.repo_url);
  const identity = repoIdentity(passport.repo_url);
  const cacheKey = crypto.createHash('sha256').update(identity).digest('hex').slice(0, 24);
  const legacyDir = path.join(workspaceRoot, repoName);
  let repoDir = path.join(workspaceRoot, '.nera-repos', cacheKey, repoName);
  const branch = passport.worktree_branch || ('nera/' + passport.id);
  let owner = null;
  let actualBaseCommit = passport.base_commit;
  let resultArtifacts = null;
  const snapshotArtifacts = testSummary => {
    if (!hostWorkspace && !skipWorktree) resultArtifacts = captureTaskArtifacts(worktreeDir, {
      baseCommit: actualBaseCommit, testSummary, spawnSyncImpl
    }) || resultArtifacts;
    return resultArtifacts;
  };
  const worktreeDir = options.worktreeDir || path.join(workspaceRoot, 'worktrees', passport.id);
  const hostDir = path.join(workspaceRoot, '.nera-host', crypto.createHash('sha256').update(String(passport.id)).digest('hex').slice(0, 24));

  let child = null;
  let aborted = false;
  let abortReason = null;
  let scopeEventsFile = null;
  let credHelperFile = null;
  let resumeFromBranch = null;
  let supervisionDir = null;
  let finished = false;
  const progress = { started_at: Date.now(), last_output_at: null, phase: 'preparing', recent: [], tail: [] };
  function pushTail(line, stream = 'out') {
    const clean = String(line || '').replace(/\r/g, '').trim();
    if (!clean) return;
    progress.tail.push({ at: Date.now(), stream, text: clean.slice(0, 300) });
    if (progress.tail.length > 40) progress.tail = progress.tail.slice(-40);
  }
  function observeOutput(line, collect) {
    let event;
    try { event = JSON.parse(line); } catch { pushTail(line, 'out'); return; }
    if (collect) collect(event);
    const content = event.message?.content;
    const items = Array.isArray(content) ? content : [];
    for (const item of items) {
      // Collect observable actions/results, never private thinking blocks.
      if (item.type === 'tool_use') {
        const inputStr = JSON.stringify(item.input || {}).slice(0, 800);
        progress.recent.push({ type: 'tool_use', at: Date.now(), id: item.id, name: item.name, input: inputStr });
        pushTail(`[tool] ${item.name} ${inputStr.slice(0, 180)}`, 'out');
      } else if (item.type === 'tool_result') {
        const textStr = JSON.stringify(item.content || '').slice(0, 1000);
        progress.recent.push({ type: 'tool_result', at: Date.now(), id: item.tool_use_id, error: Boolean(item.is_error), text: textStr });
        pushTail(`[result${item.is_error ? ':err' : ''}] ${textStr.slice(0, 180)}`, 'out');
      } else if (item.type === 'text') {
        const txt = String(item.text || '').slice(0, 1000);
        progress.recent.push({ type: 'text', at: Date.now(), text: txt });
        pushTail(txt.slice(0, 240), 'out');
      }
    }
    progress.recent = progress.recent.slice(-16);
  }
  function ensureSupervisionDir() {
    if (!supervisionDir) {
      fs.mkdirSync(workspaceRoot, { recursive: true });
      supervisionDir = fs.mkdtempSync(path.join(workspaceRoot, '.nera-supervision-'));
    }
    return supervisionDir;
  }
  function supervise(message) {
    if (finished || aborted) return { queued: false, reason: 'runner_finished' };
    if (!/^[a-f0-9-]{36}$/i.test(message.id || '') || typeof message.instruction !== 'string'
      || !message.instruction.trim() || message.instruction.length > 6000) return { queued: false, reason: 'invalid_guidance' };
    const file = path.join(ensureSupervisionDir(), message.id + '.json');
    if (!fs.existsSync(file)) {
      const temporary = file + '.tmp';
      fs.writeFileSync(temporary, JSON.stringify({
        id: message.id, task_id: passport.task_id, passport_id: passport.id,
        instruction: message.instruction, action: message.action, created_at: Date.now()
      }), { flag: 'w', mode: 0o600 });
      fs.renameSync(temporary, file);
    }
    return { queued: true, applied: fs.existsSync(file + '.applied') };
  }
  const abortController = new AbortController();
  let cancelGit = null;
  function cleanupWorktree() {
    if (!resultArtifacts) snapshotArtifacts(null);
    return !owner || reclaimWorktree(owner, spawnSyncImpl);
  }

  function killChild(target) {
    if (target && !target.killed) {
      try {
        if (process.platform === 'win32' && target.pid) {
          const killer = spawn('taskkill', ['/PID', String(target.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
          killer.once('error', () => { try { target.kill('SIGKILL'); } catch {} });
        } else if (process.platform !== 'win32' && target.pid) {
          process.kill(-target.pid, 'SIGKILL');
        } else {
          target.kill('SIGKILL');
        }
      } catch {
        try { target.kill('SIGKILL'); } catch {}
      }
    }
  }

  function killTree(reason = 'aborted') {
    aborted = true;
    abortReason = reason;
    abortController.abort(new Error(reason));
    if (cancelGit) {
      cancelGit(abortController.signal.reason);
    } else if (child) {
      killChild(child);
    } else {
      cleanupWorktree();
    }
  }

  function untilAborted(operation) {
    const signal = abortController.signal;
    let rejectAbort;
    return Promise.race([
      operation,
      new Promise((_, reject) => {
        rejectAbort = () => reject(signal.reason);
        if (signal.aborted) rejectAbort();
        else signal.addEventListener('abort', rejectAbort, { once: true });
      })
    ]).finally(() => signal.removeEventListener('abort', rejectAbort));
  }

  async function runGit(args, cwd, env, timeout = 30000) {
    abortController.signal.throwIfAborted();
    // Preserve the existing isolated test adapter; daemon executions never set it.
    if (options.spawnSyncImpl && !options.gitSpawnImpl) {
      const result = spawnSyncImpl('git', args, { cwd, env, encoding: 'utf8', timeout });
      if (args[0] === 'clone' && result.status === 0) fs.mkdirSync(args.at(-1), { recursive: true });
      return result;
    }
    const processResult = await new Promise(resolve => {
      const git = (options.gitSpawnImpl || spawn)('git', args, {
        cwd, env, windowsHide: true, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe']
      });
      child = git;
      const stdout = [], stderr = [];
      let done = false;
      let error = null;
      let terminateFallback;
      const terminate = problem => {
        error = problem;
        killChild(git);
        terminateFallback ??= setTimeout(() => finish(1), 1000);
      };
      cancelGit = terminate;
      const deadline = setTimeout(() => terminate(new Error('git_' + args[0] + '_timeout')), timeout);
      const finish = status => {
        if (done) return;
        done = true;
        clearTimeout(deadline);
        clearTimeout(terminateFallback);
        if (cancelGit === terminate) cancelGit = null;
        if (child === git) child = null;
        resolve({ status: error ? 1 : status, stdout: Buffer.concat(stdout).toString('utf8'), stderr: Buffer.concat(stderr).toString('utf8'), error });
      };
      git.stdout?.on('data', data => stdout.push(Buffer.from(data)));
      git.stderr?.on('data', data => stderr.push(Buffer.from(data)));
      git.once('error', problem => { error = problem; finish(1); });
      git.once('close', code => finish(code ?? 1));
    });
    abortController.signal.throwIfAborted();
    return processResult;
  }

  async function prepareRepository(operation) {
    const key = workspaceRoot + ':' + cacheKey;
    const previous = repositoryPreparations.get(key) || Promise.resolve();
    let release;
    const lock = new Promise(resolve => { release = resolve; });
    const tail = previous.catch(() => {}).then(() => lock);
    repositoryPreparations.set(key, tail);
    try {
      await untilAborted(previous);
      abortController.signal.throwIfAborted();
      return await operation();
    } finally {
      release();
      // Remove only after the preceding owner has released too (including cancellation).
      tail.finally(() => { if (repositoryPreparations.get(key) === tail) repositoryPreparations.delete(key); });
    }
  }

  const promise = new Promise((resolve) => {
    (async () => {
    try {
      if (!['repository', 'host'].includes(workspaceMode)) throw new Error('unsupported_workspace_mode');
      if (hostWorkspace && passport.requires_acceptance) throw new Error('repository_acceptance_requires_repository_workspace');
      // The old duration is a supervision interval, never a process kill timer.
      const isCloudWorker = process.env.NERA_NODE_TYPE === 'cloud-worker';
      let dynamicToken = '';
      if (!hostWorkspace && !passport.github_token && (isCloudWorker || !process.env.GH_TOKEN)) {
        try {
          dynamicToken = await untilAborted(tryResolveGithubToken({
            repoUrl: passport.repo_url,
            env: process.env,
            fetchImpl: options.fetchImpl
          }));
        } catch {
          dynamicToken = '';
        }
      }
      if (aborted) {
        resolve({
          passport_id: passport.id,
          task_id: passport.task_id,
          status: 'failed',
          pr_url: null,
          accept_report: `Aborted: ${abortReason}`,
          completed_at: Date.now(),
          exit_code: 137
        });
        return;
      }

      const gitToken = hostWorkspace ? '' : (passport.github_token || dynamicToken || process.env.GITHUB_TOKEN || '');
      const gitEnv = {
        ...process.env,
        GIT_TERMINAL_PROMPT: '0',
        ...(gitToken ? {
          GIT_CONFIG_COUNT: '1',
          GIT_CONFIG_KEY_0: 'http.https://github.com/.extraheader',
          GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${gitToken}`).toString('base64')}`
        } : {})
      };
      const sanitizeGitErr = (s) => (gitToken ? String(s || '').replaceAll(gitToken, '***') : String(s || ''));
      const git = (args, cwd = repoDir, timeout) => runGit(args, cwd, gitEnv, timeout);
      const originAt = async dir => repoIdentity((await git(['remote', 'get-url', 'origin'], dir)).stdout?.trim());

      if (!hostWorkspace && !skipWorktree) {
        await prepareRepository(async () => {
          // Reuse pre-upgrade clones only when they have the exact requested origin.
          if (fs.existsSync(legacyDir) && identity && await originAt(legacyDir) === identity) repoDir = legacyDir;
          if (!fs.existsSync(repoDir)) {
            fs.mkdirSync(path.dirname(repoDir), { recursive: true });
            // A cancelled clone must not become the shared cache for the next task.
            const stagedClone = repoDir + '.incoming-' + crypto.randomUUID();
            const cloneRes = await git(['clone', passport.repo_url, stagedClone], path.dirname(repoDir), 300000);
            if (cloneRes.status !== 0) {
              try { fs.rmSync(stagedClone, { recursive: true, force: true }); } catch {}
              const detail = sanitizeGitErr(cloneRes.stderr || cloneRes.error?.message || '');
              throw new Error(`git clone failed${cloneRes.signal === 'SIGTERM' ? ' (timeout)' : ''}: ${detail}`);
            }
            fs.renameSync(stagedClone, repoDir);
          }
          if (fs.existsSync(path.join(repoDir, '.git')) && await originAt(repoDir) !== identity) throw new Error('repository_origin_changed');
          const fetchRes = await git(['fetch', 'origin'], repoDir, 120000);
          if (fetchRes.status !== 0) {
            throw new Error(`git fetch failed: ${sanitizeGitErr(fetchRes.stderr || fetchRes.error?.message || '')}`);
          }
          let baseBranch = passport.base_branch;
          if (!baseBranch) {
            const defaultRef = await git(['symbolic-ref', '--short', 'refs/remotes/origin/HEAD']);
            baseBranch = defaultRef.stdout?.trim().replace(/^origin\//, '') || 'main';
          }
          const baseRevision = passport.base_commit || ('origin/' + baseBranch);
          let worktreeStartRef = baseRevision;
          const versionPrefixMatch = branch.match(/^(.*)-v\d+$/);
          if (versionPrefixMatch) {
            const prefix = versionPrefixMatch[1];
            const refsRes = await git(['for-each-ref', '--sort=-committerdate', '--format=%(refname:short)', 'refs/heads/']);
            if (refsRes.status === 0 && refsRes.stdout) {
              for (const candidate of refsRes.stdout.split(/\r?\n/).map(s => s.trim()).filter(Boolean)) {
                if (!candidate.startsWith(prefix + '-v') || candidate.includes('.stale-')) continue;
                const aheadRes = await git(['rev-list', '--count', `${baseRevision}..${candidate}`]);
                if (aheadRes.status === 0 && Number(aheadRes.stdout.trim()) > 0) {
                  worktreeStartRef = candidate;
                  resumeFromBranch = candidate;
                  break;
                }
              }
            }
          }
          await git(['worktree', 'prune']);
          const wtList = await git(['worktree', 'list', '--porcelain']);
          if (wtList.status === 0 && wtList.stdout) {
            let curPath = '';
            for (const line of wtList.stdout.split(/\r?\n/)) {
              if (line.startsWith('worktree ')) curPath = line.slice(9).trim();
              else if (line === `branch refs/heads/${branch}` && curPath && path.resolve(curPath) !== path.resolve(worktreeDir)) {
                const st = await git(['status', '--porcelain'], curPath);
                if (st.status === 0 && !st.stdout.trim()) {
                  await git(['worktree', 'remove', curPath]);
                  await git(['branch', '-D', branch]);
                } else {
                  await git(['branch', '-M', branch, `${branch}.stale-${passport.id}`], curPath);
                  await git(['checkout', '--detach'], curPath);
                }
              }
            }
            await git(['worktree', 'prune']);
          }
          const wtRes = await git(['worktree', 'add', '-b', branch, worktreeDir, worktreeStartRef]);
          if (wtRes.status !== 0) {
            throw new Error(`git worktree add failed: ${sanitizeGitErr(wtRes.stderr || wtRes.error?.message || '')}`);
          }
          const gitDir = await git(['rev-parse', '--absolute-git-dir'], worktreeDir);
          if (gitDir.status === 0 && gitDir.stdout?.trim()) {
            owner = { id: passport.id, branch, repo_dir: repoDir, worktree_dir: worktreeDir, owner_file: path.join(gitDir.stdout.trim(), 'nera-passport-owner.json') };
            fs.writeFileSync(owner.owner_file, JSON.stringify(owner), {flag:'wx', mode:0o600});
          }
          const checkedOut = (await git(['rev-parse', 'HEAD'], worktreeDir)).stdout?.trim();
          actualBaseCommit = checkedOut;
          options.onStarted?.({ base_branch: baseBranch, actual_base_commit: checkedOut });
          const settings = writeWorktreeHooks(worktreeDir, HOOK_SCRIPT_PATH, { ANTHROPIC_BASE_URL: magpieHost, ANTHROPIC_MODEL: passport.model_group });
          if (owner) owner.settings_sha256 = crypto.createHash('sha256').update(fs.readFileSync(settings)).digest('hex');
        });
      }
      if (hostWorkspace) {
        // A per-passport directory keeps generated settings separate from host files.
        fs.mkdirSync(hostDir, { recursive: true });
        writeWorktreeHooks(hostDir, HOOK_SCRIPT_PATH, { ANTHROPIC_BASE_URL: magpieHost, ANTHROPIC_MODEL: passport.model_group });
        options.onStarted?.({ workspace_mode: 'host' });
      }

      const nodeIdForAuth = options.nodeId || process.env.NERA_NODE_ID || '';
      const useDynamicNodeToken = !hostWorkspace && Boolean(cloudUrl && apiToken && nodeIdForAuth && (passport.github_token || isCloudWorker || !process.env.GH_TOKEN));
      const env = {
        ...gitEnv,
        ANTHROPIC_BASE_URL: magpieHost,
        ANTHROPIC_API_KEY: magpieKey,
        ANTHROPIC_AUTH_TOKEN: magpieKey,
        ANTHROPIC_MODEL: passport.model_group,
        ANTHROPIC_CUSTOM_HEADERS: `X-Nera-Task-Id: ${passport.task_id}\nX-Nera-Passport-Id: ${passport.id}`,
        NERA_TASK_ID: passport.task_id,
        NERA_PASSPORT_ID: passport.id,
        NERA_WORKSPACE_MODE: workspaceMode,
        NERA_TASK_SCOPE: passport.task_scope?.mode || 'standard',
        NERA_SCOPE_ALLOW_TESTS: passport.task_scope?.allow_tests ? '1' : '0',
        NERA_SCOPE_ALLOW_INSTALL: passport.task_scope?.allow_install ? '1' : '0',
        NERA_SCOPE_ALLOW_BUILD: passport.task_scope?.allow_build ? '1' : '0',
        NERA_NODE_ID: nodeIdForAuth,
        NERA_CLOUD_URL: cloudUrl,
        NERA_API_TOKEN: apiToken
      };
      // Tools run in a task workspace. They must not inherit the parent
      // daemon's mutable status/outbox paths or supervisor process identity.
      for (const key of ['NERA_LOCAL_STATUS_FILE', 'NERA_LOCAL_OUTBOX_FILE', 'NERA_LEGACY_OUTBOX_FILE',
        'NERA_NODE_DIR', 'NERA_SUPERVISOR_PID', 'NERA_DAEMON_PID']) delete env[key];
      if (gitToken) {
        if (passport.github_token || isCloudWorker || !env.GH_TOKEN) {
          env.GH_TOKEN = gitToken;
        }
        if (passport.github_token || isCloudWorker || !env.GITHUB_TOKEN) {
          env.GITHUB_TOKEN = gitToken;
        }
      }
      if (useDynamicNodeToken) {
        fs.mkdirSync(workspaceRoot, { recursive: true });
        credHelperFile = path.join(workspaceRoot, '.nera-cred-' + passport.id + '.mjs');
        const helperSource = `const op = process.argv[2] || '';
if (op !== 'get') process.exit(0);
let input = '';
for await (const c of process.stdin) input += c;
if (!/host=github\\.com/i.test(input)) process.exit(0);
let token = process.env.NERA_FALLBACK_GH_TOKEN || '';
const url = process.env.NERA_CLOUD_URL;
const nodeId = process.env.NERA_NODE_ID;
const apiToken = process.env.NERA_API_TOKEN;
const passportId = process.env.NERA_PASSPORT_ID;
if (url && nodeId && apiToken) {
  try {
    const res = await fetch(url.replace(/\\/$/, '') + '/api/nodes/github-token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-nera-node-id': nodeId, Authorization: 'Bearer ' + apiToken },
      body: JSON.stringify({ passport_id: passportId }),
      signal: AbortSignal.timeout(8000)
    });
    if (res.ok) {
      const data = await res.json();
      if (data?.token) token = data.token;
    }
  } catch {}
}
if (token) process.stdout.write('username=x-access-token\\npassword=' + token + '\\n');
`;
        fs.writeFileSync(credHelperFile, helperSource, { mode: 0o700 });
        env.NERA_FALLBACK_GH_TOKEN = gitToken;
        env.GIT_CONFIG_COUNT = '1';
        env.GIT_CONFIG_KEY_0 = 'credential.https://github.com.helper';
        env.GIT_CONFIG_VALUE_0 = `!"${process.execPath.replaceAll('\\', '/')}" "${credHelperFile.replaceAll('\\', '/')}"`;
      }
      let tokenRefreshedAt = Date.now();
      const refreshGhTokenIfNeeded = async () => {
        if (!useDynamicNodeToken || Date.now() - tokenRefreshedAt < 40 * 60 * 1000) return;
        try {
          const fetchFn = options.fetchImpl || globalThis.fetch;
          const res = await fetchFn(cloudUrl.replace(/\/$/, '') + '/api/nodes/github-token', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'x-nera-node-id': nodeIdForAuth, Authorization: 'Bearer ' + apiToken },
            body: JSON.stringify({ passport_id: passport.id }),
            signal: AbortSignal.timeout(8000)
          });
          if (res.ok) {
            const data = await res.json();
            if (data?.token) {
              env.GH_TOKEN = data.token;
              env.GITHUB_TOKEN = data.token;
              env.NERA_FALLBACK_GH_TOKEN = data.token;
              tokenRefreshedAt = Date.now();
            }
          }
        } catch {}
      };
      if (passport.engine === 'claude-team') {
        env.CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS = '1';
      }

      const rawPrompt = buildClaudePrompt(passport);
      const prompt = resumeFromBranch
        ? `[Nera Resume] 当前 worktree 已继承上一轮未推送的本地分支 \`${resumeFromBranch}\` 的全部提交。请先执行 \`git log -n 5 --oneline\` 与 \`git status\` 检查已有改动与测试证据，直接续跑未完成步骤或重试推送，不要从头重写。\n\n${rawPrompt}`
        : rawPrompt;
      const cwd = hostWorkspace ? hostDir : (skipWorktree ? workspaceRoot : worktreeDir);
      env.NERA_AUTONOMY_MODE = passport.autonomy_mode || 'autonomous';
      env.NERA_WORKTREE_ROOT = cwd;
      env.NERA_SCOPE_REPORT_PATHS = JSON.stringify((passport.task_scope?.report_paths || []).map(report => path.resolve(cwd, report)));
      delete env.NERA_SCOPE_EVENTS_FILE;
      delete env.NERA_SCOPE_DEADLINE_AT;
      env.NERA_SUPERVISION_DIR = ensureSupervisionDir();
      if (passport.task_scope?.mode === 'read_only') {
        scopeEventsFile = path.join(workspaceRoot, '.nera-scope-' + crypto.randomUUID() + '.jsonl');
        fs.writeFileSync(scopeEventsFile, '', { flag: 'wx', mode: 0o600 });
        env.NERA_SCOPE_EVENTS_FILE = scopeEventsFile;
      }
      const cmd = options.claudeBin || process.env.NERA_CLAUDE_BIN || 'claude';
      const scopeInstructions = taskScopeInstructions(passport);
      const ACCEPTANCE_DISALLOWED_TOOLS = 'Agent,TeamCreate,TeamDelete,SendMessage,TaskCreate,TaskUpdate,TaskList,TaskGet';
      const baseArgs = ['-p', '--setting-sources', 'local', ...(!skipWorktree || hostWorkspace ? ['--settings', '.claude/settings.local.json'] : []), ...(scopeInstructions ? ['--append-system-prompt', scopeInstructions] : []), '--dangerously-skip-permissions', '--verbose', '--output-format', 'stream-json'];

      const validSessionId = id => (typeof id === 'string' && /^[A-Za-z0-9_-]{8,128}$/.test(id)) ? id : null;
      const run = async (input, { review = false, phase = null, resumeSessionId = null } = {}) => {
        progress.phase = phase || (review ? 'acceptance' : 'executing');
        abortController.signal.throwIfAborted();
        await refreshGhTokenIfNeeded();
        const safeResumeId = validSessionId(resumeSessionId);
        const runArgs = [
          ...baseArgs,
          ...(review ? ['--disallowedTools', ACCEPTANCE_DISALLOWED_TOOLS] : []),
          ...(safeResumeId ? ['--resume', safeResumeId] : [])
        ];
        const cli = spawnImpl(cmd, runArgs, {
          cwd, env: review ? { ...env, CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS: '0' } : env,
          shell: process.platform === 'win32', detached: process.platform !== 'win32',
          stdio: ['pipe', 'pipe', 'pipe']
        });
        child = cli;
        const stdout = createBoundedTail();
        const stderr = createBoundedTail();
        const decoder = new StringDecoder('utf8');
        let lineBuffer = '';
        // The answer itself is lifted out of the stream, so trimming the raw
        // transcript never loses the task's final result.
        let resultText = '';
        let resultEvent = null;
        const collect = event => {
          if (event?.type !== 'result') return;
          resultEvent = event;
          if (typeof event.result !== 'string') return;
          resultText = event.result.length > RESULT_TEXT_LIMIT_CHARS
            ? event.result.slice(0, RESULT_TEXT_LIMIT_CHARS) + '\n…[truncated]'
            : event.result;
        };
        cli.stdout?.on('data', d => {
          stdout.push(d);
          progress.last_output_at = Date.now();
          lineBuffer += decoder.write(d);
          let newline;
          while ((newline = lineBuffer.indexOf('\n')) >= 0) {
            observeOutput(lineBuffer.slice(0, newline), collect);
            lineBuffer = lineBuffer.slice(newline + 1);
          }
          if (lineBuffer.length > 2 * 1024 * 1024) lineBuffer = '';
        });
        cli.stderr?.on('data', d => {
          stderr.push(d);
          progress.last_output_at = Date.now();
          for (const errLine of d.toString('utf8').split('\n')) pushTail(errLine, 'err');
        });
        return new Promise((done, fail) => {
          cli.once('error', fail);
          cli.once('close', code => { lineBuffer += decoder.end(); if (lineBuffer) observeOutput(lineBuffer, collect); done({ code, out: stdout.toString(), err: stderr.toString(), resultText, resultEvent }); });
          cli.stdin?.on('error', () => {});
          cli.stdin?.end(input);
        });
      };
      const isAcceptNode = passport.node_kind === 'accept';
      const requiresAcceptance = isAcceptNode
        ? true
        : (passport.requires_acceptance === 0 || passport.requires_acceptance === false
          ? false
          : Boolean(passport.requires_acceptance));
      const runResult = isAcceptNode
        ? { code: 0, out: '', err: '', resultText: prompt, resultEvent: null }
        : await run(prompt);
      const isRunOk = (res) => {
        if (isAcceptNode) return { blocked: false, ok: !aborted, text: prompt };
        const blocked = hasBlockingDenials(res.out, scopeEventsFile, res.resultEvent) || /permission denied by policy|blocked by .*policy/i.test(res.err);
        const explicitError = res.resultEvent?.type === 'result' && res.resultEvent.is_error === true;
        const streamOk = res.resultEvent?.type === 'result'
          && res.resultEvent.subtype === 'success'
          && res.resultEvent.is_error === false
          && typeof res.resultEvent.result === 'string'
          && res.resultEvent.result.trim().length > 0;
        return { blocked, ok: !aborted && !blocked && !explicitError && (res.code === 0 || streamOk), text: res.resultText || extractClaudeResult(res.out) || res.err.slice(-1000) };
      };
      let { blocked: policyBlocked, ok, text: report } = isRunOk(runResult);
      let finalExitCode = runResult.code;
      let devSessionId = validSessionId(runResult.resultEvent?.session_id);
      const prMatch = (report + '\n' + runResult.out).match(/https:\/\/github\.com\/[^/\s"']+\/[^/\s"']+\/pull\/\d+/);
      let prUrl = prMatch?.[0] || null;
      let acceptance;
      let reason = policyBlocked ? 'blocked_by_policy: ' + report : report;

      const workspaceFingerprint = async () => {
        const st = await git(['status', '--porcelain', '-z', '-uall'], cwd);
        if (st.status !== 0) return null;
        const hash = crypto.createHash('sha256');
        const entries = (st.stdout || '').split('\0').filter(Boolean).sort();
        for (const entry of entries) {
          const filePath = entry.slice(3).replace(/^.* -> /, '');
          const norm = filePath.replace(/\\/g, '/');
          if (norm === 'accept.md' || norm === '.claude' || norm.startsWith('.claude/')) continue;
          const abs = path.join(cwd, filePath);
          let fileDigest = 'missing';
          try {
            if (fs.statSync(abs).isFile()) fileDigest = crypto.createHash('sha256').update(fs.readFileSync(abs)).digest('hex');
          } catch {}
          hash.update(`${entry.slice(0, 2)}:${norm}:${fileDigest}\n`);
        }
        return hash.digest('hex');
      };

      const runIndependentAcceptance = async (devSummary, focusDefects = null) => {
        const target = path.join(cwd, 'accept.md');
        const digest = () => {
          try { return crypto.createHash('sha256').update(fs.readFileSync(target)).digest('hex'); }
          catch { return ''; }
        };
        const old = digest();
        const commit = (await git(['rev-parse', 'HEAD'], cwd)).stdout?.trim();
        const fpBefore = await workspaceFingerprint();
        const review = await run([
          'You are the single independent acceptance reviewer for the completed development session. Do NOT spawn subagents, teams, or review loops. Do NOT change implementation files, commit, or merge.',
          'Frozen AC Only: Verify ONLY the frozen Acceptance Criteria in the Brief and direct regressions of the actual diff (git diff) / PR. Do NOT invent new out-of-scope requirements or write new probe/test scripts (including in .cache/); only read diff, verify existing test evidence from the development summary against this exact commit, and re-run existing targeted tests directly affected by the changes (plus repo-required checks not yet evidenced for this commit).',
          'Record any out-of-scope observations under a `follow_up` section in accept.md and NEVER use out-of-scope findings to set verdict "failed".',
          focusDefects ? 'This is a re-verification after in-place rework; specifically verify the previously failed defects are fixed:\n' + focusDefects : '',
          'Write accept.md in the worktree, including a fenced JSON block with fields verdict ("passed" or "failed"), tests ([{"command":"actual command","status":"passed/failed"}]), and the following unique passport_id. Set verdict failed for failed or unverified requirements, and list concrete failing defects if failed.',
          'passport_id: ' + passport.id, 'Target commit: ' + commit, 'PR: ' + (prUrl || '(none)'),
          'Development Summary:', String(devSummary || '').slice(-3000),
          'Brief:', passport.prompt
        ].filter(Boolean).join('\n'), { review: true, phase: 'acceptance' });
        const reviewState = isRunOk(review);
        const fresh = digest();
        const text = fresh && fresh !== old ? fs.readFileSync(target, 'utf8') : '';
        const match = text.match(/\x60\x60\x60json\s*([\s\S]*?)\x60\x60\x60/i);
        let record;
        try { record = JSON.parse(match?.[1] || text); } catch {}
        const tests = Array.isArray(record?.tests) ? record.tests.filter(t => typeof t?.command === 'string' && t.command.trim() && ['passed','failed'].includes(t.status)) : [];
        const sameCommit = Boolean(commit && (await git(['rev-parse', 'HEAD'], cwd)).stdout?.trim() === commit);
        const fpAfter = await workspaceFingerprint();
        const noWorkspaceEdits = fpBefore !== null && fpAfter === fpBefore;
        const passed = !aborted && reviewState.ok && sameCommit && noWorkspaceEdits && record?.passport_id === passport.id && record.verdict === 'passed' &&
          tests.length > 0 && tests.length === record.tests.length && tests.every(t => t.status === 'passed');
        const resultAcceptance = { reviewer:'independent', verdict:passed ? 'passed' : 'failed', artifact:'accept.md', tests, repo_url:passport.repo_url, commit, pr_url:prUrl };
        if (owner && fresh) owner.accept_sha256 = fresh;
        return { passed, reviewOk: reviewState.ok, reviewBlocked: reviewState.blocked, commit, text, record, review, acceptance: resultAcceptance };
      };

      if (ok && requiresAcceptance && !skipWorktree && !hostWorkspace) {
        try { options.onPhase?.({ phase: 'acceptance', rework_round: 0 }); } catch {}
        let acc = await runIndependentAcceptance(report);
        const maxRework = isAcceptNode ? 0 : (Number.isInteger(options.maxAcceptanceRework) ? options.maxAcceptanceRework : 1);
        let reworkRound = 0;
        while (!acc.passed && acc.reviewOk && !acc.reviewBlocked && !aborted && reworkRound < maxRework && acc.record?.passport_id === passport.id && acc.record?.verdict === 'failed') {
          reworkRound += 1;
          try { options.onPhase?.({ phase: 'rework', rework_round: reworkRound }); } catch {}
          const defectReport = (acc.text || acc.review.resultText || extractClaudeResult(acc.review.out) || '').slice(-4000);
          const buildReworkPrompt = (includeBrief) => [
            `[In-Place Rework #${reworkRound}] Independent acceptance failed on commit ${acc.commit || 'HEAD'} in this worktree.`,
            'Fix ONLY the specific defects/failing checks reported below in this existing worktree, run targeted tests to verify the fix, and commit/push the updated branch. Do not start over or rewrite unrelated code.',
            'PR: ' + (prUrl || '(none)'),
            ...(includeBrief ? ['Brief:', passport.prompt] : []),
            'Acceptance Failure Report:', defectReport
          ].join('\n');
          let rework = await run(buildReworkPrompt(!devSessionId), { phase: 'rework', resumeSessionId: devSessionId });
          let reworkState = isRunOk(rework);
          if (!reworkState.ok && !reworkState.blocked && !aborted && devSessionId
            && /no conversation found|session.*not found|could not find session/i.test(rework.err + '\n' + rework.out)) {
            devSessionId = null;
            rework = await run(buildReworkPrompt(true), { phase: 'rework', resumeSessionId: null });
            reworkState = isRunOk(rework);
          }
          finalExitCode = rework.code;
          policyBlocked = reworkState.blocked;
          report = reworkState.text;
          reason = policyBlocked ? 'blocked_by_policy: ' + report : report;
          if (rework.resultEvent?.session_id) devSessionId = validSessionId(rework.resultEvent.session_id);
          const reworkPr = (report + '\n' + rework.out).match(/https:\/\/github\.com\/[^/\s"']+\/[^/\s"']+\/pull\/\d+/);
          if (reworkPr?.[0]) prUrl = reworkPr[0];
          if (!reworkState.ok) {
            ok = false;
            acceptance = acc.acceptance;
            break;
          }
          try { options.onPhase?.({ phase: 'acceptance', rework_round: reworkRound }); } catch {}
          acc = await runIndependentAcceptance(report, defectReport);
        }
        if (ok) {
          acceptance = acc.acceptance;
          if (acc.reviewBlocked) {
            ok = false;
            policyBlocked = true;
            reason = 'blocked_by_policy: ' + (acc.review.resultText || extractClaudeResult(acc.review.out) || acc.review.err.slice(-1000));
          } else if (!acc.passed) {
            ok = false;
            reason = (acc.text || acc.review.resultText || extractClaudeResult(acc.review.out) || 'Independent acceptance evidence missing').slice(-4000);
          } else {
            reason = (acc.review.resultText || report || 'Independent acceptance passed').slice(-4000);
          }
        }
      }
      const artifacts = snapshotArtifacts(acceptance?.tests || { reported_summary: String(reason || '').slice(0, 4000) });
      const isAcceptanceTask = Boolean(requiresAcceptance || isAcceptNode);
      const execution = (aborted || policyBlocked || !ok)
        ? {
          status: aborted ? 'failed' : (policyBlocked ? 'blocked' : 'failed'),
          executed: Boolean(!aborted && !policyBlocked && isAcceptanceTask),
          error_code: aborted ? 'aborted' : (policyBlocked ? 'blocked_by_policy' : 'execution_failed')
        }
        : (isAcceptanceTask ? { status: 'completed', executed: true } : { status: 'completed' });
      resolve({ passport_id:passport.id, task_id:passport.task_id, status:ok ? 'completed' : 'failed', pr_url:prUrl,
        execution,
        ...(artifacts ? { artifacts } : {}),
        accept_report:aborted ? 'Aborted: ' + abortReason : reason, ...(acceptance ? {acceptance} : {}),
        completed_at:Date.now(), exit_code:aborted ? 137 : (policyBlocked ? 126 : (ok ? 0 : (finalExitCode || 1))) });
    } catch (err) {
      const artifacts = snapshotArtifacts(null);
      cleanupWorktree();
      resolve({
        passport_id: passport.id,
        task_id: passport.task_id,
        status: 'failed',
        execution: { status: 'failed', executed: false, error_code: aborted ? 'aborted' : 'runner_exception' },
        pr_url: null,
        ...(artifacts ? { artifacts } : {}),
        accept_report: aborted ? 'Aborted: ' + abortReason : err.message,
        completed_at: Date.now(),
        exit_code: aborted ? 137 : 1
      });
    }
    finally {
      finished = true;
      progress.phase = aborted ? 'aborted' : 'finished';
      if (scopeEventsFile) try { fs.unlinkSync(scopeEventsFile); } catch {}
      if (credHelperFile) try { fs.unlinkSync(credHelperFile); } catch {}
      if (supervisionDir) {
        try {
          for (const name of fs.readdirSync(supervisionDir)) {
            if (/^[a-f0-9-]{36}\.json(?:\.applied)?$/i.test(name)) fs.unlinkSync(path.join(supervisionDir, name));
          }
          fs.rmdirSync(supervisionDir);
        } catch {}
      }
    }
    })();
  });

  return {
    promise,
    abort: (reason = 'aborted') => killTree(reason),
    cleanup: cleanupWorktree,
    getCleanupRecord: () => owner,
    getArtifacts: () => resultArtifacts,
    getChild: () => child,
    inspect: () => ({ state: finished ? 'finished' : 'running', task_id: passport.task_id,
      passport_id: passport.id, ...progress, recent: progress.recent.map(item => ({ ...item })), tail: progress.tail.map(item => ({ ...item })) }),
    supervise
  };
}
