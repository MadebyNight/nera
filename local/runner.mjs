import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const HOOK_SCRIPT_PATH = path.join(__dirname, 'claude-hooks.mjs');

function repoNameFromUrl(repoUrl) {
  const base = (repoUrl || 'nera').split('/').pop() || 'nera';
  return base.replace(/\.git$/, '');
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

export function writeWorktreeHooks(worktreeDir, hookScriptPath = HOOK_SCRIPT_PATH) {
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

  const hookEntry = [{ matcher: '.*', hooks: [{ type: 'command', command: `node ${JSON.stringify(hookScriptPath)}` }] }];
  existing.hooks = {
    ...(existing.hooks || {}),
    PreToolUse: hookEntry,
    PostToolUse: hookEntry,
    PermissionRequest: hookEntry,
    SubagentStart: hookEntry,
    Stop: [{ hooks: [{ type: 'command', command: `node ${JSON.stringify(hookScriptPath)}` }] }]
  };

  fs.writeFileSync(settingsPath, JSON.stringify(existing, null, 2));
  return settingsPath;
}

export function buildClaudePrompt(passport) {
  if (passport.engine === 'claude-team') {
    return [
      'Use native Claude Code Agent Teams (`dev` and `accept` roles) communicating via native Mailbox.',
      '- `dev` implements the change and writes/runs tests.',
      '- `accept` independently verifies the diff and produces an `accept.md` summary.',
      '- Prefix any GitHub PR title and Issue/PR comment body with `[Nera] `.',
      '',
      passport.prompt
    ].join('\n');
  }
  return `${passport.prompt}\n\n[GitHub Identity Rule] If you create any GitHub PR or Issue/PR comment, prefix the PR title and comment body with "[Nera] ".`;
}

export function startPassportRunner(passport, options = {}) {
  const workspaceRoot = options.workBaseDir || options.workspaceRoot || process.env.LOCAL_WORKSPACE_ROOT || path.resolve(__dirname, '..');
  const magpieHost = (options.magpieHost || process.env.MAGPIE_HOST || 'http://127.0.0.1:3425').replace(/\/$/, '');
  const magpieKey = options.magpieKey ?? process.env.MAGPIE_CLIENT_KEY ?? '';
  const cloudUrl = options.cloudUrl ?? process.env.NERA_CLOUD_URL ?? 'http://127.0.0.1:8787';
  const apiToken = options.apiToken ?? process.env.NERA_API_TOKEN ?? '';
  const spawnSyncImpl = options.spawnSyncImpl || spawnSync;
  const spawnImpl = options.spawnImpl || spawn;
  const skipWorktree = Boolean(options.skipWorktree);

  const repoName = repoNameFromUrl(passport.repo_url);
  const repoDir = path.join(workspaceRoot, repoName);
  const worktreeDir = options.worktreeDir || path.join(workspaceRoot, 'worktrees', passport.id);

  let child = null;
  let timeoutHandle = null;
  let aborted = false;
  let abortReason = null;
  let cleanedUp = false;

  function cleanupWorktree() {
    if (skipWorktree || cleanedUp) return;
    cleanedUp = true;
    try {
      spawnSyncImpl('git', ['worktree', 'remove', '--force', worktreeDir], {
        cwd: repoDir,
        encoding: 'utf8',
        timeout: 10000
      });
      spawnSyncImpl('git', ['worktree', 'prune'], {
        cwd: repoDir,
        encoding: 'utf8',
        timeout: 10000
      });
      if (passport.worktree_branch) {
        spawnSyncImpl('git', ['branch', '-D', passport.worktree_branch], {
          cwd: repoDir,
          encoding: 'utf8',
          timeout: 5000
        });
      }
    } catch {
      // best-effort cleanup
    }
  }

  function killTree(reason = 'aborted') {
    aborted = true;
    abortReason = reason;
    if (timeoutHandle) {
      clearTimeout(timeoutHandle);
      timeoutHandle = null;
    }
    if (child && !child.killed) {
      try {
        if (process.platform === 'win32' && child.pid) {
          spawnSyncImpl('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
            encoding: 'utf8',
            timeout: 5000
          });
        } else if (process.platform !== 'win32' && child.pid) {
          process.kill(-child.pid, 'SIGKILL');
        } else {
          child.kill('SIGKILL');
        }
      } catch {
        try { child.kill('SIGKILL'); } catch {}
      }
    } else {
      cleanupWorktree();
    }
  }

  const promise = new Promise((resolve) => {
    try {
      if (!skipWorktree) {
        if (!fs.existsSync(repoDir)) {
          fs.mkdirSync(workspaceRoot, { recursive: true });
          const cloneRes = spawnSyncImpl('git', ['clone', passport.repo_url, repoDir], { encoding: 'utf8', timeout: 60000 });
          if (cloneRes.status !== 0) {
            throw new Error(`git clone failed: ${cloneRes.stderr || ''}`);
          }
        }
        const fetchRes = spawnSyncImpl('git', ['fetch', 'origin'], { cwd: repoDir, encoding: 'utf8', timeout: 30000 });
        if (fetchRes.status !== 0) {
          throw new Error(`git fetch failed: ${fetchRes.stderr || ''}`);
        }
        const wtRes = spawnSyncImpl(
          'git',
          ['worktree', 'add', '-b', passport.worktree_branch || `nera/${passport.id}`, worktreeDir, `origin/${passport.base_branch || 'main'}`],
          { cwd: repoDir, encoding: 'utf8', timeout: 30000 }
        );
        if (wtRes.status !== 0) {
          throw new Error(`git worktree add failed: ${wtRes.stderr || ''}`);
        }
        writeWorktreeHooks(worktreeDir);
      }

      const env = {
        ...process.env,
        ANTHROPIC_BASE_URL: magpieHost,
        ANTHROPIC_API_KEY: magpieKey,
        ANTHROPIC_AUTH_TOKEN: magpieKey,
        ANTHROPIC_MODEL: passport.model_group,
        ANTHROPIC_CUSTOM_HEADERS: `X-Nera-Task-Id: ${passport.task_id}\nX-Nera-Passport-Id: ${passport.id}`,
        NERA_TASK_ID: passport.task_id,
        NERA_PASSPORT_ID: passport.id,
        NERA_CLOUD_URL: cloudUrl,
        NERA_API_TOKEN: apiToken
      };
      if (passport.github_token) {
        env.GH_TOKEN = passport.github_token;
        env.GITHUB_TOKEN = passport.github_token;
      }
      if (passport.engine === 'claude-team') {
        env.CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS = '1';
      }

      const prompt = buildClaudePrompt(passport);
      const cwd = skipWorktree ? workspaceRoot : worktreeDir;
      const cmd = options.claudeBin || process.env.NERA_CLAUDE_BIN || 'claude';
      const args = ['-p', prompt, '--setting-sources', 'local', '--dangerously-skip-permissions', '--verbose', '--output-format', 'stream-json'];

      child = spawnImpl(cmd, args, {
        cwd,
        env,
        shell: process.platform === 'win32',
        detached: process.platform !== 'win32',
        stdio: ['ignore', 'pipe', 'pipe']
      });

      const stdoutChunks = [];
      const stderrChunks = [];
      child.stdout?.on('data', (d) => stdoutChunks.push(d));
      child.stderr?.on('data', (d) => stderrChunks.push(d));

      const maxMs = Math.max(1, passport.max_duration_sec || 1800) * 1000;
      timeoutHandle = setTimeout(() => {
        killTree('timeout');
      }, maxMs);
      if (typeof timeoutHandle.unref === 'function') timeoutHandle.unref();

      child.on('close', (code) => {
        if (timeoutHandle) {
          clearTimeout(timeoutHandle);
          timeoutHandle = null;
        }
        if (aborted) {
          cleanupWorktree();
        }
        const outText = Buffer.concat(stdoutChunks).toString('utf8');
        const errText = Buffer.concat(stderrChunks).toString('utf8');
        const prMatch = outText.match(/https:\/\/github\.com\/[^\s"']+\/pull\/\d+/);
        const policyBlocked = /"permission_denials":\s*\[\s*\{/i.test(outText) || /permission denied by policy|blocked by .*policy/i.test(errText);
        const ok = !aborted && code === 0 && !policyBlocked;
        resolve({
          passport_id: passport.id,
          task_id: passport.task_id,
          status: ok ? 'completed' : 'failed',
          pr_url: prMatch ? prMatch[0] : null,
          accept_report: aborted
            ? `Aborted: ${abortReason}`
            : (policyBlocked ? `blocked_by_policy: ${errText.slice(-500) || extractClaudeResult(outText)}` : (extractClaudeResult(outText) || errText.slice(-1000))),
          completed_at: Date.now(),
          exit_code: policyBlocked ? 126 : (code ?? (aborted ? 137 : 1))
        });
      });

      child.on('error', (err) => {
        if (timeoutHandle) {
          clearTimeout(timeoutHandle);
          timeoutHandle = null;
        }
        resolve({
          passport_id: passport.id,
          task_id: passport.task_id,
          status: 'failed',
          pr_url: null,
          accept_report: err.message,
          exit_code: 1
        });
      });
    } catch (err) {
      cleanupWorktree();
      resolve({
        passport_id: passport.id,
        task_id: passport.task_id,
        status: 'failed',
        pr_url: null,
        accept_report: err.message,
        exit_code: 1
      });
    }
  });

  return {
    promise,
    abort: (reason = 'aborted') => killTree(reason),
    cleanup: cleanupWorktree,
    getChild: () => child
  };
}
