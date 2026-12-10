import fs from 'node:fs';
import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
const execFileAsync = promisify(execFile);
import { fileURLToPath } from 'node:url';
import { WebSocket } from 'ws';
import { getIdleSeconds } from './idle-detector.mjs';
import { startPassportRunner, reclaimWorktree } from './runner.mjs';
import { queryRepository, validateRepoQuery } from './repo-query.mjs';
import { createDeviceControl, readNodeSettings, DEFAULT_NODE_SETTINGS_FILE } from './device-control.mjs';

function isDirectEntry(metaUrl) {
  if (!process.argv[1]) return false;
  return path.resolve(fileURLToPath(metaUrl)) === path.resolve(process.argv[1]);
}

export const DEFAULT_STATUS_FILE = path.join(os.tmpdir(), 'nera-local-daemon-status.json');
export const DEFAULT_OUTBOX_FILE = path.join(os.tmpdir(), 'nera-local-daemon-outbox.json');

const DARWIN_NOTIFICATION_SCRIPT = 'on run argv\ndisplay notification (item 1 of argv) with title (item 2 of argv) subtitle (item 3 of argv)\nend run';
const WINDOWS_NOTIFICATION_SCRIPT = `
$ErrorActionPreference = 'Stop'
[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType=WindowsRuntime] | Out-Null
[Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType=WindowsRuntime] | Out-Null
$title = [System.Security.SecurityElement]::Escape($env:NERA_N_TITLE)
$subtitle = [System.Security.SecurityElement]::Escape($env:NERA_N_SUBTITLE)
$body = [System.Security.SecurityElement]::Escape($env:NERA_N_BODY)
$xml = New-Object Windows.Data.Xml.Dom.XmlDocument
$xml.LoadXml('<toast><visual><binding template="ToastGeneric"><text>' + $title + '</text><text>' + $subtitle + '</text><text>' + $body + '</text></binding></visual></toast>')
# Desktop toasts need an installed Start menu identity. Reuse PowerShell's
# registration instead of an arbitrary, unregistered Nera app ID.
$appId = (Get-StartApps | Where-Object { $_.AppID -match 'PowerShell' } | Select-Object -First 1).AppID
if (-not $appId) { throw 'PowerShell toast identity unavailable' }
[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($appId).Show([Windows.UI.Notifications.ToastNotification]::new($xml))
if ($env:NERA_N_COPY_PROMPT -eq 'true') { Set-Clipboard -Value $env:NERA_N_PROMPT }
`;

export function createTaskNotifier({ env = process.env, platform = process.platform, execFileImpl = execFile } = {}) {
  const queue = [];
  const children = new Set();
  let active = 0;
  let closed = false;
  const enabled = String(env.NERA_NOTIFY_ENABLED ?? 'true').toLowerCase() === 'true';
  const copyPrompt = String(env.NERA_NOTIFY_COPY_PROMPT ?? 'false').toLowerCase() === 'true';

  function run(program, args, extra = {}, input = null) {
    return new Promise(resolve => {
      let child;
      try {
        child = execFileImpl(program, args, { timeout: 3000, windowsHide: true, ...extra }, error => {
          children.delete(child);
          resolve(!error);
        });
        children.add(child);
        if (input !== null) {
          child.stdin.on('error', () => {});
          child.stdin.end(input);
        }
      } catch { children.delete(child); resolve(false); }
    });
  }

  async function deliver(payload) {
    const title = String(payload.subject || 'Nera').slice(0, 120);
    const subtitle = [payload.status, payload.task_id].filter(Boolean).map(String).join(' · ').slice(0, 240);
    const body = [String(payload.summary || '').slice(0, 800), payload.monitor_url].filter(Boolean).join('\n').slice(0, 1200);
    const prompt = '请调用 check_nera_inbox(' + JSON.stringify({ thread_id: payload.thread_id }) +
      ') 查看 Nera 任务 ' + String(payload.task_id || '') + ' 的完整回执，展示后再调用 ack_nera_inbox。';
    if (platform === 'darwin') {
      const shown = await run('osascript', ['-e', DARWIN_NOTIFICATION_SCRIPT, '--', body, title, subtitle]);
      if (copyPrompt && !closed) await run('pbcopy', [], {}, prompt);
      return shown;
    }
    return run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', WINDOWS_NOTIFICATION_SCRIPT], {
      env: { ...env, NERA_N_TITLE: title, NERA_N_SUBTITLE: subtitle, NERA_N_BODY: body,
        NERA_N_COPY_PROMPT: String(copyPrompt), NERA_N_PROMPT: copyPrompt ? prompt : '' }
    });
  }

  function drain() {
    while (!closed && active < 2 && queue.length) {
      const { payload, resolve } = queue.shift();
      active++;
      void deliver(payload).catch(() => false).then(resolve).finally(() => { active--; drain(); });
    }
  }

  return {
    notify(payload) {
      if (closed || !enabled || !['darwin', 'win32'].includes(platform) || !payload || typeof payload !== 'object' || queue.length >= 32) return Promise.resolve(false);
      return new Promise(resolve => { queue.push({ payload, resolve }); drain(); });
    },
    stop() {
      closed = true;
      for (const item of queue.splice(0)) item.resolve(false);
      for (const child of children) { try { child.kill(); } catch {} }
    }
  };
}

export function parseDarwinVmStatUsedBytes(output) {
  const text = String(output || '');
  const pageMatch = text.match(/page size of (\d+) bytes/i);
  const pageSize = pageMatch ? Number(pageMatch[1]) : 16384;
  const readPages = (label) => {
    const m = text.match(new RegExp(`${label}:\\s+(\\d+)`, 'i'));
    return m ? Number(m[1]) : null;
  };
  const active = readPages('Pages active');
  const wired = readPages('Pages wired down');
  const compressor = readPages('Pages occupied by compressor');
  if (active === null || wired === null || compressor === null || !Number.isFinite(pageSize) || pageSize <= 0) {
    return null;
  }
  return (active + wired + compressor) * pageSize;
}

async function getUsedMemoryBytes(totalMem) {
  if (process.platform === 'darwin') {
    try {
      const { stdout } = await execFileAsync('vm_stat', [], { timeout: 2000 });
      const used = parseDarwinVmStatUsedBytes(stdout);
      if (used !== null) return Math.min(totalMem, Math.max(0, used));
    } catch {}
  }
  return Math.max(0, totalMem - os.freemem());
}

const HARNESS_PROBES = [
  ['claude', (env) => env.NERA_CLAUDE_BIN || 'claude'],
  ['codex', () => 'codex'],
  ['opencode', () => 'opencode'],
  ['antigravity', () => 'agy'],
  ['vibe', () => 'vibe']
];

function findExistingPath(candidates) {
  for (const p of candidates) {
    if (!p) continue;
    try { if (fs.existsSync(p)) return p; } catch {}
  }
  return '';
}

async function probeDesktopTool(key, cliCandidates, pathCandidates, env) {
  for (const program of cliCandidates) {
    try {
      const { stdout } = await execFileAsync(program, ['--version'], {
        env,
        timeout: 2500,
        windowsHide: true,
        shell: process.platform === 'win32'
      });
      const ver = String(stdout || '').trim().split(/\r?\n/)[0].slice(0, 64);
      return [key, { installed: true, version: ver || 'ok' }];
    } catch {}
  }
  const foundPath = findExistingPath(pathCandidates);
  if (foundPath) return [key, { installed: true, version: 'installed' }];
  return [key, { installed: false }];
}

export async function probeHarnesses(env = process.env) {
  const home = os.homedir();
  const localAppData = env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
  const cliEntries = await Promise.all(HARNESS_PROBES.map(async ([key, getBin]) => {
    const program = getBin(env);
    try {
      const { stdout } = await execFileAsync(program, ['--version'], {
        env,
        timeout: 2500,
        windowsHide: true,
        shell: process.platform === 'win32'
      });
      const ver = String(stdout || '').trim().split(/\r?\n/)[0].slice(0, 64);
      return [key, { installed: true, version: ver || 'ok' }];
    } catch {
      return [key, { installed: false }];
    }
  }));

  const orcaClis = process.platform === 'linux' ? ['orca-ide', path.join(home, '.local', 'bin', 'orca')] : ['orca'];
  const orcaPaths = process.platform === 'darwin'
    ? ['/Applications/Orca.app', path.join(home, 'Applications', 'Orca.app')]
    : process.platform === 'win32'
      ? [path.join(localAppData, 'Programs', 'orca', 'Orca.exe'), path.join(localAppData, 'Programs', 'orca', 'resources', 'bin', 'orca.cmd')]
      : [path.join(home, '.local', 'bin', 'orca'), '/opt/Orca/orca', '/opt/orca/orca'];

  const multicaClis = ['multica'];
  const multicaPaths = process.platform === 'darwin'
    ? ['/Applications/Multica.app', path.join(home, 'Applications', 'Multica.app')]
    : process.platform === 'win32'
      ? [path.join(localAppData, 'Programs', 'Multica', 'Multica.exe'), path.join(localAppData, 'Programs', 'multica', 'Multica.exe')]
      : [path.join(home, '.local', 'bin', 'multica'), '/opt/Multica/multica', '/opt/multica/multica'];

  const toolEntries = await Promise.all([
    probeDesktopTool('orca', orcaClis, orcaPaths, env),
    probeDesktopTool('multica', multicaClis, multicaPaths, env)
  ]);

  return Object.fromEntries([...cliEntries, ...toolEntries]);
}

export async function checkExecutionTools(env = process.env) {
  const checks = [['git','git'], ['claude',env.NERA_CLAUDE_BIN || 'claude']];
  const [missingList, harnesses] = await Promise.all([
    Promise.all(checks.map(async ([key, program]) => {
      try {
        await execFileAsync(program, ['--version'], { env, timeout: 4000, windowsHide: true, shell: process.platform === 'win32' });
        return null;
      } catch { return key; }
    })),
    probeHarnesses(env)
  ]);
  const missing = missingList.filter(Boolean);
  return { execution_ready:missing.length === 0, missing_tools:missing, harnesses };
}

export function createLocalDaemon(options = {}) {
  const cloudWsUrl = options.cloudWsUrl || process.env.NERA_CLOUD_WS_URL || 'ws://127.0.0.1:8787/ws/node';
  const nodeId = options.nodeId || process.env.NERA_NODE_ID || os.hostname();
  const nodeType = options.nodeType || process.env.NERA_NODE_TYPE || 'local';
  const nodeSecret = options.nodeSecret ?? process.env.NERA_NODE_SECRET ?? process.env.NERA_API_TOKEN ?? '';
  let maxWorkers = Number(options.maxWorkers ?? process.env.NERA_MAX_CONCURRENCY ?? 6);
  const heartbeatIntervalMs = options.heartbeatIntervalMs ?? 10000;
  const idleThresholdSec = options.idleThresholdSec ?? 900;
  const idleDetector = options.idleDetector || getIdleSeconds;
  const runnerFactory = options.runnerFactory || startPassportRunner;
  const statusFile = options.statusFile ?? process.env.NERA_LOCAL_STATUS_FILE ?? null;
  const outboxFile = options.outboxFile ?? process.env.NERA_LOCAL_OUTBOX_FILE ?? null;
  const settingsFile = options.settingsFile || DEFAULT_NODE_SETTINGS_FILE;
  const savedSettings = options.localControl || options.settingsFile ? readNodeSettings(settingsFile) : {};
  let workDir = options.workDir ?? savedSettings.work_dir ?? process.env.NERA_WORKDIR ?? process.env.NERA_WORKSPACES_DIR ?? process.env.LOCAL_WORKSPACE_ROOT ?? path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const uninstallHandler = options.uninstallHandler ?? null;
  const taskNotifier = createTaskNotifier(options.notificationOptions);

  const activeRunners = new Map(); // passport_id -> runner
  const pendingOutbox = new Map(); // passport_id -> task.result payload
  const cleanupRecords = new Map();
  const retryAt = new Map();
  const retainedCleanups = new Map();
  const fsJobs = new Map();
  function cancelFsJobs() {
    for (const job of fsJobs.values()) { clearTimeout(job.timer); job.controller.abort(new Error('fs_query_disconnected')); }
    fsJobs.clear();
  }
  let capability = options.runnerFactory ? { execution_ready:true, missing_tools:[] } : { execution_ready:false, missing_tools:['checking'] };
  let probeTime = 0;
  let capabilityPromise = null;
  const pendingCleanups = new Map(); // passport_id -> () => void
  let ws = null;
  let localControl = null;
  let stopped = false;
  let reconnectAttempt = 0;
  let reconnectTimer = null;
  let heartbeatTimer = null;
  let lastHeartbeatAt = 0;
  let updateDrain = null;
  let updateDrainTimer = null;
  const instanceId = crypto.randomUUID();
  let updateExitReady = false;
  let stopPromise = null;
  // Long enough for a finishing task to land its result, short enough that a
  // stuck child cannot hold the process open.
  const shutdownGraceMs = options.shutdownGraceMs ?? 3000;

  const reportSupervisor = value => {
    if (typeof options.sendToSupervisor === 'function') options.sendToSupervisor(value);
    else if (process.send) process.send(value, () => {});
  };

  function checkUpdateDrain() {
    if (!updateDrain) return;
    const empty = activeRunners.size === 0 && pendingOutbox.size === 0;
    if (empty && ws?.readyState === WebSocket.OPEN) {
      ws.close(1000, 'node_update_drain');
      return;
    }
    if (updateDrain.commit && empty) {
      updateExitReady = true;
      clearTimeout(updateDrainTimer);
      updateDrainTimer = null;
      reportSupervisor({ type: 'node.update.committed', request_id: updateDrain.request_id, instance_id: instanceId });
      return;
    }
    if (empty && !updateDrain.reported && ws?.readyState === WebSocket.CLOSED) {
      updateDrain.reported = true;
      reportSupervisor({ type: 'node.update.drained', request_id: updateDrain.request_id, instance_id: instanceId, active_workers: 0, pending_outbox: 0 });
    }
  }

  function handleSupervisorMessage(message) {
    if (!message?.request_id) return;
    if (message.type === 'node.update.prepare') {
      if (updateDrain) return;
      if (activeRunners.size || pendingOutbox.size || !ws || ws.readyState !== WebSocket.OPEN) {
        reportSupervisor({ type: 'node.update.busy', request_id: message.request_id, instance_id: instanceId });
        return;
      }
      // Socket close is ordered after any already accepted task.dispatch frames.
      updateDrain = { request_id: message.request_id, reported: false, commit: false };
      updateDrainTimer = setTimeout(() => handleSupervisorMessage({ type: 'node.update.resume', request_id: message.request_id }), 45000);
      updateDrainTimer.unref?.();
      writeStatusFile();
      ws.close(1000, 'node_update_drain');
      return;
    }
    if (updateDrain?.request_id !== message.request_id) return;
    if (message.type === 'node.update.commit' && activeRunners.size === 0 && pendingOutbox.size === 0 && ws?.readyState === WebSocket.CLOSED) {
      if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
      updateDrain.commit = true;
      checkUpdateDrain();
    } else if (message.type === 'node.update.resume') {
      clearTimeout(updateDrainTimer);
      updateDrainTimer = null;
      updateDrain = null;
      updateExitReady = false;
      if (!stopped && (!ws || ws.readyState === WebSocket.CLOSED)) connect();
    }
  }

  function loadOutbox() {
    if (!outboxFile) return;
    const legacy = options.legacyOutboxFile;
    const files = [...new Set([legacy,outboxFile].filter(file => file && fs.existsSync(file)))];
    let migrated = false;
    for (const file of files) {
      let items;
      try { items = JSON.parse(fs.readFileSync(file,'utf8')); } catch { continue; }
      if (!Array.isArray(items)) continue;
      for (const item of items) {
        if (!item?.passport_id) continue;
        const {cleanup_record,cleanup_pending,...payload} = item;
        if (cleanup_pending && cleanup_record) {
          retainedCleanups.set(item.passport_id,cleanup_record);
          pendingOutbox.delete(item.passport_id);
        } else {
          pendingOutbox.set(item.passport_id,payload);
          if(cleanup_record)cleanupRecords.set(item.passport_id,cleanup_record);
        }
      }
      if(file!==outboxFile)migrated=true;
    }
    if (migrated && persistOutbox()) {
      try { fs.renameSync(legacy,legacy+'.migrated-'+Date.now()); } catch {}
    }
  }

  function persistOutbox() {
    if (!outboxFile) return;
    try {
      fs.mkdirSync(path.dirname(outboxFile), { recursive: true });
      const tmp = outboxFile + '.' + process.pid + '.tmp';
      const items = [...pendingOutbox.values()].map(item => ({ ...item, cleanup_record: cleanupRecords.get(item.passport_id) }));
      for (const [id, record] of retainedCleanups) items.push({ passport_id:id, cleanup_record:record, cleanup_pending:true });
      const fd=fs.openSync(tmp,'w',0o600);
      try { fs.writeFileSync(fd,JSON.stringify(items)); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
      fs.renameSync(tmp, outboxFile);
      return true;
    } catch { return false; }
  }

  function writeStatusFile() {
    if (!statusFile) return;
    try {
      fs.mkdirSync(path.dirname(statusFile), { recursive: true });
      fs.writeFileSync(statusFile, JSON.stringify({
        node_id: nodeId,
        connected: Boolean(ws && ws.readyState === WebSocket.OPEN),
        last_heartbeat_at: lastHeartbeatAt,
        active_workers: activeRunners.size,
        ...capability,
        instance_id: instanceId,
        update_protocol: 1,
        update_draining: Boolean(updateDrain),
        pending_outbox: pendingOutbox.size,
        updated_at: Date.now()
      }));
    } catch {
      // best effort
    }
  }

  function flushOutbox(force = false) {
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    for (const payload of pendingOutbox.values()) {
      try {
        const prior = retryAt.get(payload.passport_id);
        if (!force && prior?.after > Date.now()) continue;
        const delay = Math.min(60000, (prior?.delay || 500) * 2);
        retryAt.set(payload.passport_id, { after:Date.now() + delay, delay });
        ws.send(JSON.stringify(payload));
      } catch {
        break;
      }
    }
  }

  function enqueueAndSendResult(result) {
    const payload = { type: 'task.result', ...result };
    pendingOutbox.set(result.passport_id, payload);
    persistOutbox();
    flushOutbox();
  }

  async function sendHeartbeat() {
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      writeStatusFile();
      return;
    }
    if ((!options.runnerFactory || options.capabilityProbe) && Date.now() - probeTime >= 60000) {
      capabilityPromise ??= (options.capabilityProbe || checkExecutionTools)().then(value => { capability = value; probeTime = Date.now(); }).finally(() => { capabilityPromise = null; });
      await capabilityPromise;
    }
    flushOutbox();
    if (!activeRunners.size && retainedCleanups.size > 0) {
      let reclaimed = false;
      for (const [id, record] of retainedCleanups) {
        if (reclaimWorktree(record)) { retainedCleanups.delete(id); reclaimed=true; }
      }
      if (reclaimed) persistOutbox();
    }
    const idleSeconds = await idleDetector().catch(() => 0);
    const activeWorkers = activeRunners.size;
    const cpus = os.cpus() || [];
    const totalMem = os.totalmem();
    const usedMem = await getUsedMemoryBytes(totalMem);
    const payload = {
      type: 'node.heartbeat',
      node_id: nodeId,
      node_type: nodeType,
      ...capability,
      workspace_modes: ['repository', 'host'],
      execution_ready: Boolean(capability.execution_ready && !updateDrain),
      active_workers: activeWorkers,
      max_workers: maxWorkers,
      os: process.platform,
      arch: os.arch(),
      cpu_model: (cpus[0]?.model || '').replace(/\s+/g, ' ').trim(),
      cpu_cores: cpus.length,
      load_1m: process.platform === 'win32' ? null : Number(os.loadavg()[0].toFixed(2)),
      uptime_sec: Math.floor(os.uptime()),
      mem_total_bytes: totalMem,
      mem_used_bytes: usedMem,
      work_dir: workDir,
      idle_seconds: idleSeconds,
      is_idle_ready: nodeType === 'cloud-worker' ? activeWorkers === 0 : (idleSeconds > idleThresholdSec && activeWorkers === 0),
      running_passports: Array.from(activeRunners.keys())
    };
    try {
      ws.send(JSON.stringify(payload));
      lastHeartbeatAt = Date.now();
      writeStatusFile();
    } catch {
      // ignore send failure; close handler will reconnect
    }
  }

  function scheduleReconnect() {
    if (stopped || reconnectTimer) return;
    const delayMs = Math.min(30000, 1000 * Math.pow(2, reconnectAttempt));
    reconnectAttempt += 1;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      connect();
    }, delayMs);
    // Keep event loop alive while reconnecting unless stopped() is called
  }

  let uninstallRequested = false;
  function handleMessage(raw) {
    let msg;
    try {
      msg = JSON.parse(raw.toString('utf8'));
    } catch {
      return;
    }

    if (msg.type === 'rpc.fs_query' && nodeType === 'local' && typeof msg.request_id === 'string') {
      const connection = ws;
      if (fsJobs.has(msg.request_id)) return;
      if (fsJobs.size >= 4 || stopped) {
        if (connection?.readyState === WebSocket.OPEN) connection.send(JSON.stringify({ type: 'rpc.fs_result', request_id: msg.request_id, error: 'fs_query_busy' }));
        return;
      }
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(new Error('fs_query_timeout')), 8000);
      fsJobs.set(msg.request_id, { controller, timer });
      void (async () => {
        try {
          const args = validateRepoQuery(msg.operation, msg.args);
          if (typeof args.target_repo !== 'string' || !/^[\w-]+\/[\w.-]+$/.test(args.target_repo)
            || args.target_repo.split('/').some(p => p === '.' || p === '..')) throw new Error('invalid_target_repo');
          const candidates = [workDir];
          if (options.repoRoots?.[args.target_repo]) candidates.push(options.repoRoots[args.target_repo]);
          const repoName = args.target_repo.split('/')[1];
          candidates.push(path.join(workDir, repoName), path.join(workDir, args.target_repo));
          const caches = path.join(workDir, '.nera-repos');
          try { for (const name of fs.readdirSync(caches).slice(0, 1000)) candidates.push(path.join(caches, name, repoName)); } catch {}
          let root;
          for (const candidate of candidates) {
            try {
              const real = fs.realpathSync(candidate);
              const workRoot = fs.realpathSync(workDir);
              if (real !== workRoot && !real.startsWith(workRoot + path.sep)) continue;
              const { stdout } = await execFileAsync('git', ['remote', 'get-url', 'origin'], { cwd: real, timeout: 3000, signal: controller.signal });
              const repo = stdout.trim().replace(/^(?:https:\/\/github\.com\/|git@github\.com:)/i, '').replace(/\.git\/?$/, '');
              if (repo.toLowerCase() === args.target_repo.toLowerCase()) { root = real; break; }
            } catch {}
          }
          if (!root) throw new Error('local_repo_not_found');
          const result = await queryRepository(root, msg.operation, args, { signal: controller.signal });
          if (connection === ws && connection?.readyState === WebSocket.OPEN)
            connection.send(JSON.stringify({ type: 'rpc.fs_result', request_id: msg.request_id, result }));
        } catch (error) {
          if (connection === ws && connection?.readyState === WebSocket.OPEN)
            connection.send(JSON.stringify({ type: 'rpc.fs_result', request_id: msg.request_id, error: error.message }));
        } finally {
          clearTimeout(timer); fsJobs.delete(msg.request_id);
        }
      })();
      return;
    }

    if (msg.type === 'task.notify') {
      void taskNotifier.notify(msg.payload);
      return;
    }

    if (msg.type === 'node.configure' && Number.isInteger(msg.max_workers) && msg.max_workers >= 1 && msg.max_workers <= 64) {
      maxWorkers = msg.max_workers;
      sendHeartbeat().catch(() => {});
      return;
    }

    if (msg.type === 'task.result.ack' && msg.passport_id) {
      retryAt.delete(msg.passport_id);
      const owner = cleanupRecords.get(msg.passport_id);
      const cleanupFn = pendingCleanups.get(msg.passport_id) || (owner && (() => reclaimWorktree(owner)));
      if (cleanupFn) {
        pendingCleanups.delete(msg.passport_id);
        if (msg.cleanup) {
          try { if (cleanupFn() === false && owner) retainedCleanups.set(msg.passport_id, owner); }
          catch { if (owner) retainedCleanups.set(msg.passport_id, owner); }
        }
      }
      cleanupRecords.delete(msg.passport_id);
      if (pendingOutbox.delete(msg.passport_id)) persistOutbox();
      writeStatusFile();
      checkUpdateDrain();
      return;
    }

    if (msg.type === 'task.inspect' && msg.passport_id && msg.request_id) {
      const runner = activeRunners.get(msg.passport_id);
      const pending = pendingOutbox.get(msg.passport_id);
      const inspection = runner ? (runner.inspect?.() || { state: 'running', recent: [] })
        : { state: pending ? 'result_pending' : 'not_running' };
      if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify({
        type: 'task.inspection', request_id: msg.request_id,
        passport_id: msg.passport_id, task_id: msg.task_id, inspection
      }));
      return;
    }
    if (msg.type === 'task.supervise' && msg.passport_id && msg.review_id) {
      const runner = activeRunners.get(msg.passport_id);
      const receipt = runner?.supervise?.({ id: msg.review_id, instruction: msg.instruction, action: msg.action })
        || { queued: false, reason: runner ? 'supervision_not_supported' : 'runner_not_active' };
      if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify({
        type: 'task.supervision.ack', task_id: msg.task_id,
        passport_id: msg.passport_id, review_id: msg.review_id, ...receipt
      }));
      return;
    }
    if (msg.type === 'task.dispatch' && msg.passport) {
      const passport = msg.passport;
      if (activeRunners.has(passport.id)) return;
      if (pendingOutbox.has(passport.id)) { flushOutbox(true); return; }
      if (!['repository', 'host'].includes(passport.workspace_mode || 'repository')) {
        enqueueAndSendResult({ passport_id: passport.id, task_id: passport.task_id, status: 'failed', accept_report: 'unsupported_workspace_mode', exit_code: 1 });
        return;
      }
      if (activeRunners.size >= maxWorkers) {
        enqueueAndSendResult({
          passport_id: passport.id,
          task_id: passport.task_id,
          status: 'failed',
          accept_report: 'max_workers_reached',
          exit_code: 1
        });
        return;
      }

      const cloudHttpUrl = new URL(cloudWsUrl);
      cloudHttpUrl.protocol = cloudHttpUrl.protocol === 'wss:' ? 'https:' : 'http:';
      cloudHttpUrl.pathname = cloudHttpUrl.pathname.replace(/\/ws\/node\/?$/, '');
      cloudHttpUrl.search = '';
      cloudHttpUrl.hash = '';
      const runnerOpts = {
        ...(workDir ? { workBaseDir: workDir } : {}),
        cloudUrl: cloudHttpUrl.toString().replace(/\/$/, ''),
        apiToken: process.env.NERA_API_TOKEN || nodeSecret,
        nodeId,
        onStarted: details => {
          if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type:'task.started', passport_id:passport.id, task_id:passport.task_id, ...details }));
        },
        onPhase: info => {
          if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type:'task.phase', passport_id:passport.id, task_id:passport.task_id, ...info }));
        },
        ...(options.runnerOptions || {})
      };
      const runner = runnerFactory(passport, runnerOpts);
      activeRunners.set(passport.id, runner);
      if (typeof runner.cleanup === 'function') {
        pendingCleanups.set(passport.id, runner.cleanup);
      }
      sendHeartbeat().catch(() => {});

      runner.promise.then((result) => {
        activeRunners.delete(passport.id);
        const record = runner.getCleanupRecord?.();
        if (record) cleanupRecords.set(passport.id, record);
        const artifacts = result.artifacts || runner.getArtifacts?.();
        enqueueAndSendResult({ ...result, ...(artifacts ? { artifacts } : {}) });
        sendHeartbeat().catch(() => {});
        checkUpdateDrain();
      });
      return;
    }

    if (msg.type === 'node.uninstall') {
      const requestId = msg.request_id;
      const reply = (ok, error) => {
        if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type:'node.uninstall.ack', request_id:requestId, node_id:nodeId, ok, ...(error ? {error} : {}) }));
      };
      if (activeRunners.size || pendingOutbox.size) { reply(false, 'node_busy'); return; }
      if (uninstallRequested) return;
      uninstallRequested = true;
      if (uninstallHandler) {
        Promise.resolve().then(() => uninstallHandler()).then(() => reply(true), error => { uninstallRequested=false; reply(false, String(error.message || error)); });
      } else {
        const args = [path.join(path.dirname(fileURLToPath(import.meta.url)), 'watchdog.mjs'), '--uninstall', String(requestId || '')];
        const modePath = path.join(process.env.NERA_NODE_DIR || path.join(os.homedir(),'.nera-node'),'service-mode.json');
        let installedMode;
        try { installedMode=JSON.parse(fs.readFileSync(modePath,'utf8')).mode; } catch {}
        const systemNode = process.platform === 'linux' && installedMode==='systemd-system';
        const userNode = process.platform === 'linux' && installedMode==='systemd-user';
        const independentUnit = (systemNode || userNode) && fs.existsSync('/run/systemd/system');
        const cmd = independentUnit ? 'systemd-run' : process.execPath;
        const commandArgs = independentUnit ? [...(systemNode?[]:['--user']),'--scope', '--quiet', process.execPath,...args] : args;
        const uninstaller = spawn(cmd, commandArgs, { detached:true, stdio:'ignore', windowsHide:true,
          env:{ ...process.env, NERA_CLOUD_WS_URL:cloudWsUrl, NERA_NODE_ID:nodeId, NERA_NODE_SECRET:nodeSecret, NERA_DAEMON_PID:String(process.pid) } });
        uninstaller.on('error', error => { uninstallRequested=false; reply(false,error.message); });
        uninstaller.unref();
      }
      return;
    }

    if (msg.type === 'task.abort' && msg.passport_id) {
      const runner = activeRunners.get(msg.passport_id);
      if (runner) {
        runner.abort(msg.reason || 'aborted_by_cloud');
      }
    }
  }

  function connect() {
    if (stopped || updateExitReady) return;
    const headers = { 'X-Node-Id': nodeId, 'X-Node-Type': nodeType };
    if (nodeSecret) {
      headers.Authorization = `Bearer ${nodeSecret}`;
    }

    ws = new WebSocket(cloudWsUrl, { headers });

    ws.on('open', () => {
      reconnectAttempt = 0;
      flushOutbox(true);
      sendHeartbeat().catch(() => {});
      checkUpdateDrain();
      if (heartbeatTimer) clearInterval(heartbeatTimer);
      heartbeatTimer = setInterval(() => {
        sendHeartbeat().catch(() => {});
      }, heartbeatIntervalMs);
      if (typeof heartbeatTimer.unref === 'function') heartbeatTimer.unref();
    });

    ws.on('message', handleMessage);

    ws.on('close', () => {
      cancelFsJobs();
      if (heartbeatTimer) {
        clearInterval(heartbeatTimer);
        heartbeatTimer = null;
      }
      writeStatusFile();
      if (updateDrain && activeRunners.size === 0 && pendingOutbox.size === 0) checkUpdateDrain();
      else scheduleReconnect();
    });

    ws.on('unexpected-response', (req, res) => {
      res.resume();
      req.destroy();
      ws?.terminate();
      console.error(`[nera-local] ws handshake rejected: HTTP ${res?.statusCode || 'unknown'}`);
    });

    ws.on('error', (err) => {
      console.error(`[nera-local] ws error: ${err?.message || err}`);
    });
  }

  function start() {
    stopped = false;
    updateDrain = null;
    updateExitReady = false;
    process.on('message', handleSupervisorMessage);
    loadOutbox();
    if (options.localControl && !localControl) {
      const origin = new URL(options.localControlOrigin || process.env.NERA_LOCAL_CONTROL_ORIGIN || cloudWsUrl);
      if (origin.protocol === 'wss:') origin.protocol = 'https:';
      else if (origin.protocol === 'ws:') origin.protocol = 'http:';
      localControl = createDeviceControl({ nodeId, allowedOrigin: origin.origin, settingsFile,
        getWorkDir: () => workDir, isBusy: () => activeRunners.size > 0,
        onWorkDirChange: directory => { workDir = directory; sendHeartbeat().catch(() => {}); }
      });
      localControl.on('error', error => console.error(`[nera-local] local device control unavailable: ${error.code || 'error'}`));
      localControl.listen(options.localControlPort ?? 17319, '127.0.0.1');
    }
    connect();
  }

  function stop() {
    if (stopPromise) return stopPromise;
    stopped = true;
    cancelFsJobs();
    taskNotifier.stop();
    clearTimeout(updateDrainTimer);
    updateDrainTimer = null;
    process.off('message', handleSupervisorMessage);
    if (localControl) {
      localControl.closeAllConnections(); localControl.close(); localControl = null;
    }
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
    // Keep the socket open during the grace window so a finishing runner can
    // still enqueue and flush its result before the process exits.
    const runners = [...activeRunners.values()];
    stopPromise = (async () => {
      persistOutbox();
      if (runners.length) {
        await Promise.race([
          Promise.allSettled(runners.map(runner => Promise.resolve(runner?.promise).catch(() => {}))),
          new Promise(resolve => {
            const timer = setTimeout(resolve, shutdownGraceMs);
            if (typeof timer.unref === 'function') timer.unref();
          })
        ]);
      }
      for (const runner of runners) {
        // Runners that already settled during the grace window keep their result.
        try { if (runner?.inspect?.().state === 'finished') continue; } catch {}
        try { runner.abort('daemon_stopped'); } catch {}
      }
      activeRunners.clear();
      // Respect each item's retry schedule: results already on the wire must
      // not be re-sent as duplicates, and unsent ones still get their chance.
      flushOutbox();
      persistOutbox();
      if (ws) {
        try { ws.close(); } catch {}
        ws = null;
      }
      writeStatusFile();
    })();
    return stopPromise;
  }

  return {
    start,
    stop,
    sendHeartbeat,
    isConnected: () => Boolean(ws && ws.readyState === WebSocket.OPEN),
    getActiveCount: () => activeRunners.size,
    getLocalControlPort: () => localControl?.address()?.port || null,
    getPendingOutboxCount: () => pendingOutbox.size,
    handleSupervisorMessage,
    isUpdateExitReady: () => updateExitReady
  };
}

function loadDefaultEnv() {
  const candidates = [
    path.join(os.homedir(), '.config', 'nera', 'local-daemon.env'),
    path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '.env')
  ];
  for (const file of candidates) {
    if (!fs.existsSync(file)) continue;
    try {
      for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith('#')) continue;
        const eq = trimmed.indexOf('=');
        if (eq <= 0) continue;
        const key = trimmed.slice(0, eq).trim();
        const val = trimmed.slice(eq + 1).trim();
        if (!process.env[key]) process.env[key] = val;
      }
    } catch {}
  }
}

if (isDirectEntry(import.meta.url)) {
  loadDefaultEnv();
  const daemon = createLocalDaemon({
    localControl: true,
    statusFile: process.env.NERA_LOCAL_STATUS_FILE || DEFAULT_STATUS_FILE,
    legacyOutboxFile: process.env.NERA_LEGACY_OUTBOX_FILE || DEFAULT_OUTBOX_FILE,
    outboxFile: process.env.NERA_LOCAL_OUTBOX_FILE || path.join(os.homedir(),'.config','nera','outbox.json')
  });
  let shuttingDown = false;
  const shutdown = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    // Hard ceiling: never let a hung child keep a stopping node alive.
    const hardExit = setTimeout(() => process.exit(0), 5000);
    if (typeof hardExit.unref === 'function') hardExit.unref();
    Promise.resolve()
      .then(() => daemon.stop())
      .catch(() => {})
      .then(() => process.exit(0));
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  daemon.start();
  console.log('[nera-local] daemon started');
}
