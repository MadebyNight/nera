import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_REPO_ROOT = path.resolve(__dirname, '..');

export function createWatchdog(options = {}) {
  const repoRoot = options.repoRoot || DEFAULT_REPO_ROOT;
  const entryScript = options.entryScript || path.join(repoRoot, 'cloud', 'server.mjs');
  const lastGoodFile = options.lastGoodFile || process.env.NERA_WATCHDOG_CHECKPOINT || path.join(repoRoot, '.last_good_commit');
  const bundleDir = lastGoodFile + '.d';
  const marker = lastGoodFile + '.manifest';
  const probeIntervalMs = options.probeIntervalMs ?? 5000;
  const probeWindowMs = options.probeWindowMs ?? 60000;
  const maxConsecutiveFailures = options.maxConsecutiveFailures ?? 3;
  const spawnSyncImpl = options.spawnSyncImpl || spawnSync;
  const spawnImpl = options.spawnImpl || spawn;
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  const probeFn = options.probeFn;
  const engineRepo = options.engineRepo || process.env.NERA_ENGINE_REPO || 'MadebyNight/agent-memory';
  const incidentFile = options.incidentFile || lastGoodFile + '.incidents.json';
  const incidentCooldownMs = options.incidentCooldownMs ?? 30 * 60 * 1000;
  const nowFn = options.nowFn || Date.now;

  let child = null;
  let monitor;
  let stopped = false;
  let recovering = false;

  function git(args) {
    return spawnSyncImpl('git', ['-c', 'safe.directory=' + path.resolve(repoRoot), ...args], { cwd: repoRoot, encoding: 'utf8', timeout: 15000 });
  }

  function checkedGit(args) {
    const result = git(args);
    if (result.status !== 0) throw new Error('git ' + args[0] + ' failed: ' + (result.stderr || result.error || 'unknown'));
    return result.stdout.trim();
  }

  function atomic(file, value) {
    fs.mkdirSync(path.dirname(file), {recursive:true});
    const temp = file + '.' + process.pid + '.tmp';
    fs.writeFileSync(temp, value, {mode:0o600});
    fs.renameSync(temp, file);
  }

  function sourceFiles() {
    const all = checkedGit(['ls-files', '--cached', '--others', '--exclude-standard', '-z']).split('\0').filter(Boolean);
    const extra = path.relative(repoRoot, entryScript);
    if (!all.includes(extra)) all.push(extra);
    return [...new Set(all.filter(name =>
      (name === extra || /^(cloud|local|gateway|nera_gate|deploy|tools|assistant|\.agents)\//.test(name) || /^(package(-lock)?\.json|profile\.md|SPEC\.md)$/.test(name)) &&
      !/^cloud\/data\//.test(name) && !name.split('/').some(part => part.startsWith('._')) && fs.statSync(path.join(repoRoot,name),{throwIfNoEntry:false})?.isFile()))].sort();
  }

  function recordGoodCommit() {
    const commit = checkedGit(['rev-parse', 'HEAD']);
    const snapshot = {commit, files:{}};
    for (const name of sourceFiles()) {
      const file = path.join(repoRoot,name);
      const bytes = fs.readFileSync(file);
      const hash = crypto.createHash('sha256').update(bytes).digest('hex');
      const object = path.join(bundleDir,'objects',hash);
      if (!fs.existsSync(object)) atomic(object,bytes);
      snapshot.files[name] = {hash,mode:fs.statSync(file).mode & 0o777};
    }
    atomic(marker,JSON.stringify(snapshot));
    atomic(lastGoodFile,commit + '\n');
    return commit;
  }

  function restoreCheckpoint() {
    if (fs.existsSync(marker)) {
      const saved = JSON.parse(fs.readFileSync(marker,'utf8'));
      const files = Object.entries(saved.files);
      for (const [,info] of files) {
        const bytes = fs.readFileSync(path.join(bundleDir,'objects',info.hash));
        if (crypto.createHash('sha256').update(bytes).digest('hex') !== info.hash) throw Error('watchdog_checkpoint_corrupt');
      }
      for (const [name,info] of files) {
        const dest = path.join(repoRoot,name);
        atomic(dest,fs.readFileSync(path.join(bundleDir,'objects',info.hash)));
        fs.chmodSync(dest,info.mode);
      }
      return saved.commit;
    }
    if (!fs.existsSync(lastGoodFile)) throw Error('watchdog_no_verified_checkpoint');
    const commit = fs.readFileSync(lastGoodFile,'utf8').trim();
    checkedGit(['rev-parse','--verify',commit + '^{commit}']);
    checkedGit(['reset','--hard',commit]);
    return commit;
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

  async function createRecoveryIssue(reason, failedCommit) {
    const token = options.githubToken ?? process.env.GITHUB_TOKEN ?? '';
    const repo = options.githubRepo || process.env.NERA_WATCHDOG_REPO || engineRepo;
    if (!token || !repo) return null;
    const goodCommit = fs.existsSync(lastGoodFile) ? fs.readFileSync(lastGoodFile, 'utf8').trim() : 'unknown';
    const incidentKey = crypto.createHash('sha256').update(JSON.stringify([
      engineRepo, path.relative(repoRoot, entryScript), failedCommit, goodCommit, reason
    ])).digest('hex');
    let state = { incidents: {} };
    try { state = JSON.parse(fs.readFileSync(incidentFile, 'utf8')); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    const previous = state.incidents?.[incidentKey];
    if (previous?.issue_number || (state.last_attempt_at != null && nowFn() - state.last_attempt_at < incidentCooldownMs)) return null;
    state.incidents ??= {};
    state.last_attempt_at = nowFn();
    state.incidents[incidentKey] = { ...previous, attempted_at: nowFn() };
    // Persist before network I/O: a restart or unknown POST outcome must not
    // turn the rollback loop into an issue storm.
    atomic(incidentFile, JSON.stringify(state));
    const headers = {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'Content-Type': 'application/json'
    };
    const endpoint = `https://api.github.com/repos/${repo}/issues`;
    for (let page = 1; ; page++) {
      const listed = await fetchImpl(endpoint + '?state=open&labels=watchdog&per_page=100&page=' + page, {
        headers, signal: AbortSignal.timeout(10000)
      });
      if (!listed.ok) return null;
      const issues = await listed.json();
      if (!Array.isArray(issues)) return null;
      const existing = issues.find(issue => String(issue.body || '').includes('incident_key: ' + incidentKey));
      if (existing) {
        state.incidents[incidentKey].issue_number = existing.number;
        atomic(incidentFile, JSON.stringify(state));
        return existing;
      }
      if (issues.length < 100) break;
    }
    const res = await fetchImpl(endpoint, {
      method: 'POST', headers, signal: AbortSignal.timeout(10000),
      body: JSON.stringify({
        title: `[Watchdog] Auto-rollback triggered (${path.basename(entryScript)})`,
        body: `Watchdog rolled back to \`${goodCommit}\`.\n\nReason: ${reason}\nFailed commit: ${failedCommit}\n\n<!-- nera-meta\ntarget_repo: ${engineRepo}\n-->\n\nincident_key: ${incidentKey}`,
        labels: ['prio:p0', 'watchdog']
      })
    });
    if (!res.ok) return null;
    const issue = await res.json();
    state.incidents[incidentKey].issue_number = issue.number;
    atomic(incidentFile, JSON.stringify(state));
    return issue;
  }

  async function rollback(reason) {
    if (child && !child.killed) { try { child.kill('SIGKILL'); } catch {} }
    const failedCommit = git(['rev-parse', 'HEAD']).stdout?.trim() || 'unknown';
    const goodCommit = restoreCheckpoint();
    startChild();
    await createRecoveryIssue(reason, failedCommit).catch(() => {});
    return {rolledBack:true, goodCommit, reason};
  }

  async function deployAndVerify() {
    const updateEnabled = options.skipGitPull === false || (options.skipGitPull !== true && process.env.NERA_WATCHDOG_GIT_UPDATE === '1');
    if (updateEnabled) {
      // Preserve a packaged/dirty installation exactly as deployed. Clean Git installs may update from main.
      const changes = checkedGit(['status','--porcelain','--untracked-files=no']);
      if (!changes && (fs.existsSync(marker) || fs.existsSync(lastGoodFile)) && git(['remote','get-url','origin']).status === 0) checkedGit(['pull','--ff-only','origin','main']);
    }
    const candidate = startChild();
    let exit;
    candidate.once('exit', (code,signal) => { exit = String(code ?? signal); });
    candidate.once('error', err => { exit = err.message; });
    const deadline = Date.now() + probeWindowMs;
    let failures = 0;
    for (;;) {
      if (stopped) return {stopped:true};
      if (exit !== undefined) return rollback('candidate exited: ' + exit);
      const healthy = await probeFn().catch(() => false);
      failures = healthy ? 0 : failures + 1;
      if (failures >= maxConsecutiveFailures) return rollback('candidate health checks failed');
      if (healthy && Date.now() >= deadline) return {rolledBack:false,commit:recordGoodCommit()};
      await new Promise(r => setTimeout(r,probeIntervalMs));
    }
  }

  function stop() {
    stopped = true;
    clearInterval(monitor);
    if (child && !child.killed) { try { child.kill('SIGTERM'); } catch {} }
  }

  async function startSupervisor() {
    stopped = false;
    const result = await deployAndVerify();
    if (stopped) return result;
    let failures = 0;
    const watchExit = () => {
      const current = child;
      current.once('exit',() => { if (current === child && !stopped) failures=maxConsecutiveFailures; });
    };
    watchExit();
    monitor = setInterval(async () => {
      if (stopped || recovering) return;
      recovering = true;
      try {
        const ok = failures < maxConsecutiveFailures && await probeFn().catch(() => false);
        failures = ok ? 0 : failures + 1;
        if (failures >= maxConsecutiveFailures) {
          await rollback('supervised child unavailable');
          watchExit();
          failures = 0;
        }
      } catch (error) { console.error('[cloud-watchdog]',error.message); }
      finally { recovering = false; }
    },probeIntervalMs);
    return result;
  }

  return { recordGoodCommit, startChild, deployAndVerify, rollback, startSupervisor, stop };
}

if (process.argv[1] && path.resolve(fileURLToPath(import.meta.url)) === path.resolve(process.argv[1])) {
  const healthUrl = process.env.NERA_CLOUD_HEALTH_URL || 'http://127.0.0.1:8787/health';
  const deploymentRoot = path.resolve(process.env.NERA_WATCHDOG_ROOT || DEFAULT_REPO_ROOT);
  const wd = createWatchdog({
    repoRoot: deploymentRoot,
    entryScript: path.join(deploymentRoot, 'cloud', 'server.mjs'),
    githubRepo: process.env.NERA_WATCHDOG_REPO || process.env.NERA_ENGINE_REPO || 'MadebyNight/agent-memory',
    probeFn: async () => {
      const res = await fetch(healthUrl, { signal: AbortSignal.timeout(2000) });
      return res.ok;
    }
  });
  if (process.argv.includes('--checkpoint-running')) {
    const state = await fetch(healthUrl,{signal:AbortSignal.timeout(2000)});
    if (!state.ok || (await state.json()).ok !== true) throw Error('running_deployment_not_healthy');
    console.log('[cloud-watchdog] verified checkpoint', wd.recordGoodCommit());
  } else if (process.argv.includes('--daemon') || process.env.NERA_WATCHDOG_DAEMON === '1') {
    const shutdown = () => { wd.stop(); };
    process.once('SIGTERM', shutdown); process.once('SIGINT', shutdown);
    wd.startSupervisor().catch(error => { console.error('[cloud-watchdog]', error.message); wd.stop(); process.exitCode=1; });
    console.log('[cloud-watchdog] supervisor started');
  } else {
    wd.deployAndVerify().then((res) => {
      console.log('[cloud-watchdog]', res);
    });
  }
}
