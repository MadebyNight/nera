import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_REPO_ROOT = path.resolve(__dirname, '..');

export function createWatchdog(options = {}) {
  const repoRoot = options.repoRoot || DEFAULT_REPO_ROOT;
  const entryScript = options.entryScript || path.join(repoRoot, 'cloud', 'server.mjs');
  const lastGoodFile = options.lastGoodFile || path.join(repoRoot, '.last_good_commit');
  const probeIntervalMs = options.probeIntervalMs ?? 5000;
  const probeWindowMs = options.probeWindowMs ?? 60000;
  const maxConsecutiveFailures = options.maxConsecutiveFailures ?? 3;
  const spawnSyncImpl = options.spawnSyncImpl || spawnSync;
  const spawnImpl = options.spawnImpl || spawn;
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  const probeFn = options.probeFn;

  let child = null;

  function git(args) {
    return spawnSyncImpl('git', args, { cwd: repoRoot, encoding: 'utf8', timeout: 15000 });
  }

  function recordGoodCommit() {
    const res = git(['rev-parse', 'HEAD']);
    if (res.status === 0 && res.stdout.trim()) {
      fs.writeFileSync(lastGoodFile, res.stdout.trim() + '\n');
      return res.stdout.trim();
    }
    return null;
  }

  function startChild() {
    if (child && !child.killed) {
      try { child.kill('SIGTERM'); } catch {}
    }
    child = spawnImpl(process.execPath, [entryScript], {
      cwd: repoRoot,
      env: process.env,
      stdio: options.stdio || 'inherit'
    });
    return child;
  }

  async function createRecoveryIssue(reason) {
    const token = options.githubToken ?? process.env.GITHUB_TOKEN ?? '';
    const repo = options.githubRepo ?? process.env.GITHUB_REPO ?? '';
    if (!token || !repo) return null;

    const res = await fetchImpl(`https://api.github.com/repos/${repo}/issues`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/vnd.github+json',
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        title: `[Watchdog] Auto-rollback triggered (${path.basename(entryScript)})`,
        body: `Watchdog rolled back to \`${fs.existsSync(lastGoodFile) ? fs.readFileSync(lastGoodFile, 'utf8').trim() : 'unknown'}\`.\n\nReason: ${reason}`,
        labels: ['prio:p0', 'watchdog']
      })
    });
    return res.ok ? res.json() : null;
  }

  async function rollback(reason) {
    if (child && !child.killed) {
      try { child.kill('SIGKILL'); } catch {}
    }
    const goodCommit = fs.existsSync(lastGoodFile) ? fs.readFileSync(lastGoodFile, 'utf8').trim() : '';
    if (goodCommit) {
      git(['reset', '--hard', goodCommit]);
    }
    startChild();
    await createRecoveryIssue(reason).catch(() => {});
    return { rolledBack: true, goodCommit, reason };
  }

  async function deployAndVerify() {
    if (!fs.existsSync(lastGoodFile)) {
      recordGoodCommit();
    }
    if (!options.skipGitPull) {
      git(['pull', '--ff-only', 'origin', 'main']);
    }
    const proc = startChild();

    let exitedEarly = false;
    let exitCode = null;
    proc.once('exit', (code) => {
      if (code !== 0) {
        exitedEarly = true;
        exitCode = code;
      }
    });

    const deadline = Date.now() + probeWindowMs;
    let consecutiveFailures = 0;

    while (Date.now() < deadline) {
      if (exitedEarly) {
        return rollback(`process exited with code ${exitCode}`);
      }
      const ok = await probeFn().catch(() => false);
      if (ok) {
        consecutiveFailures = 0;
        if (Date.now() + probeIntervalMs >= deadline) {
          recordGoodCommit();
          return { rolledBack: false, commit: recordGoodCommit() };
        }
      } else {
        consecutiveFailures += 1;
        if (consecutiveFailures >= maxConsecutiveFailures) {
          return rollback(`health probe failed ${consecutiveFailures} times consecutively`);
        }
      }
      await new Promise((r) => setTimeout(r, probeIntervalMs));
    }

    const commit = recordGoodCommit();
    return { rolledBack: false, commit };
  }

  function stop() {
    if (child && !child.killed) {
      try { child.kill('SIGTERM'); } catch {}
    }
  }

  async function startSupervisor() {
    recordGoodCommit();
    let proc = startChild();
    let consecutiveFailures = 0;
    let exitedBadly = false;
    let exitCode = null;
    const graceUntil = Date.now() + 15000;

    const attachExit = (p) => {
      p.once('exit', (code) => {
        if (code !== 0) {
          exitedBadly = true;
          exitCode = code;
        }
      });
    };
    attachExit(proc);

    const timer = setInterval(async () => {
      if (Date.now() < graceUntil && !exitedBadly) return;
      if (exitedBadly) {
        exitedBadly = false;
        consecutiveFailures = 0;
        await rollback(`supervised process exited with code ${exitCode}`);
        proc = child;
        attachExit(proc);
        return;
      }
      const ok = await probeFn().catch(() => false);
      if (ok) {
        consecutiveFailures = 0;
      } else {
        consecutiveFailures += 1;
        if (consecutiveFailures >= maxConsecutiveFailures) {
          consecutiveFailures = 0;
          await rollback(`health probe failed ${maxConsecutiveFailures} times consecutively`);
          proc = child;
          attachExit(proc);
        }
      }
    }, probeIntervalMs);

    const shutdown = () => {
      clearInterval(timer);
      stop();
      process.exit(0);
    };
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
  }

  return { recordGoodCommit, startChild, deployAndVerify, rollback, startSupervisor, stop };
}

if (process.argv[1] && path.resolve(fileURLToPath(import.meta.url)) === path.resolve(process.argv[1])) {
  const healthUrl = process.env.NERA_CLOUD_HEALTH_URL || 'http://127.0.0.1:8787/health';
  const wd = createWatchdog({
    entryScript: path.join(DEFAULT_REPO_ROOT, 'cloud', 'server.mjs'),
    githubRepo: process.env.GITHUB_REPO || process.env.NERA_WATCHDOG_REPO || 'MadebyNight/nera-tasks',
    probeFn: async () => {
      const res = await fetch(healthUrl, { signal: AbortSignal.timeout(2000) });
      return res.ok;
    }
  });
  if (process.argv.includes('--daemon') || process.env.NERA_WATCHDOG_DAEMON === '1') {
    wd.startSupervisor();
    console.log('[cloud-watchdog] supervisor started');
  } else {
    wd.deployAndVerify().then((res) => {
      console.log('[cloud-watchdog]', res);
    });
  }
}
