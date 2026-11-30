import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { WebSocket } from 'ws';
import { getIdleSeconds } from './idle-detector.mjs';
import { startPassportRunner } from './runner.mjs';

function isDirectEntry(metaUrl) {
  if (!process.argv[1]) return false;
  return path.resolve(fileURLToPath(metaUrl)) === path.resolve(process.argv[1]);
}

export const DEFAULT_STATUS_FILE = path.join(os.tmpdir(), 'nera-local-daemon-status.json');
export const DEFAULT_OUTBOX_FILE = path.join(os.tmpdir(), 'nera-local-daemon-outbox.json');

export function createLocalDaemon(options = {}) {
  const cloudWsUrl = options.cloudWsUrl || process.env.NERA_CLOUD_WS_URL || 'ws://127.0.0.1:8787/ws/node';
  const nodeId = options.nodeId || process.env.NERA_NODE_ID || os.hostname();
  const nodeSecret = options.nodeSecret ?? process.env.NERA_NODE_SECRET ?? process.env.NERA_API_TOKEN ?? '';
  const maxWorkers = options.maxWorkers ?? 6;
  const heartbeatIntervalMs = options.heartbeatIntervalMs ?? 10000;
  const idleThresholdSec = options.idleThresholdSec ?? 900;
  const idleDetector = options.idleDetector || getIdleSeconds;
  const runnerFactory = options.runnerFactory || startPassportRunner;
  const statusFile = options.statusFile ?? process.env.NERA_LOCAL_STATUS_FILE ?? null;
  const outboxFile = options.outboxFile ?? process.env.NERA_LOCAL_OUTBOX_FILE ?? null;
  const workDir = options.workDir ?? process.env.NERA_WORKDIR ?? '';
  const uninstallHandler = options.uninstallHandler ?? null;

  const activeRunners = new Map(); // passport_id -> runner
  const pendingOutbox = new Map(); // passport_id -> task.result payload
  const pendingCleanups = new Map(); // passport_id -> () => void
  let ws = null;
  let stopped = false;
  let reconnectAttempt = 0;
  let reconnectTimer = null;
  let heartbeatTimer = null;
  let lastHeartbeatAt = 0;

  function loadOutbox() {
    if (!outboxFile || !fs.existsSync(outboxFile)) return;
    try {
      const items = JSON.parse(fs.readFileSync(outboxFile, 'utf8'));
      if (Array.isArray(items)) {
        for (const item of items) {
          if (item && item.passport_id) {
            pendingOutbox.set(item.passport_id, item);
          }
        }
      }
    } catch {
      // ignore corrupt outbox
    }
  }

  function persistOutbox() {
    if (!outboxFile) return;
    try {
      fs.mkdirSync(path.dirname(outboxFile), { recursive: true });
      fs.writeFileSync(outboxFile, JSON.stringify(Array.from(pendingOutbox.values())));
    } catch {
      // best effort
    }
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
        pending_outbox: pendingOutbox.size,
        updated_at: Date.now()
      }));
    } catch {
      // best effort
    }
  }

  function flushOutbox() {
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    for (const payload of pendingOutbox.values()) {
      try {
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
    if (ws && ws.readyState === WebSocket.OPEN) {
      try {
        ws.send(JSON.stringify(payload));
      } catch {
        // retained in outbox for replay on reconnect
      }
    }
  }

  async function sendHeartbeat() {
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      writeStatusFile();
      return;
    }
    const idleSeconds = await idleDetector().catch(() => 0);
    const activeWorkers = activeRunners.size;
    const payload = {
      type: 'node.heartbeat',
      node_id: nodeId,
      active_workers: activeWorkers,
      max_workers: maxWorkers,
      os: process.platform,
      work_dir: workDir,
      idle_seconds: idleSeconds,
      is_idle_ready: idleSeconds > idleThresholdSec && activeWorkers === 0,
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

  function handleMessage(raw) {
    let msg;
    try {
      msg = JSON.parse(raw.toString('utf8'));
    } catch {
      return;
    }

    if (msg.type === 'task.result.ack' && msg.passport_id) {
      if (pendingOutbox.delete(msg.passport_id)) {
        persistOutbox();
      }
      const cleanupFn = pendingCleanups.get(msg.passport_id);
      if (cleanupFn) {
        pendingCleanups.delete(msg.passport_id);
        if (msg.cleanup) {
          try { cleanupFn(); } catch {}
        }
      }
      writeStatusFile();
      return;
    }

    if (msg.type === 'task.dispatch' && msg.passport) {
      const passport = msg.passport;
      if (activeRunners.has(passport.id)) return;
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

      const runnerOpts = workDir ? { workBaseDir: workDir, ...(options.runnerOptions || {}) } : options.runnerOptions;
      const runner = runnerFactory(passport, runnerOpts);
      activeRunners.set(passport.id, runner);
      if (typeof runner.cleanup === 'function') {
        pendingCleanups.set(passport.id, runner.cleanup);
      }
      sendHeartbeat().catch(() => {});

      runner.promise.then((result) => {
        activeRunners.delete(passport.id);
        enqueueAndSendResult(result);
        sendHeartbeat().catch(() => {});
      });
      return;
    }

    if (msg.type === 'node.uninstall') {
      if (ws && ws.readyState === WebSocket.OPEN) {
        try { ws.send(JSON.stringify({ type: 'node.uninstall.ack', node_id: nodeId })); } catch {}
      }
      stop();
      if (typeof uninstallHandler === 'function') {
        uninstallHandler();
        return;
      }
      const home = os.homedir();
      if (process.platform === 'darwin') {
        const plist = path.join(home, 'Library', 'LaunchAgents', 'dev.nera.node.plist');
        spawn('sh', ['-c', `launchctl unload -w "${plist}" 2>/dev/null || true; rm -rf "${plist}" "${path.join(home, '.local/bin/nera-node')}" "${path.join(home, '.config/nera/local-daemon.env')}" "${path.join(home, '.nera-node')}"`], { detached: true, stdio: 'ignore' }).unref();
      } else if (process.platform === 'win32') {
        const psCmd = `schtasks /End /TN NeraNodeDaemon 2>$null; schtasks /Delete /TN NeraNodeDaemon /F 2>$null; Remove-Item -Recurse -Force -ErrorAction SilentlyContinue "$env:USERPROFILE\\.nera-node", "$env:USERPROFILE\\.config\\nera\\local-daemon.env"`;
        spawn('powershell.exe', ['-NoProfile', '-WindowStyle', 'Hidden', '-Command', psCmd], { detached: true, stdio: 'ignore' }).unref();
      } else {
        spawn('sh', ['-c', `systemctl --user disable --now nera-node 2>/dev/null || true; rm -rf "${path.join(home, '.config/systemd/user/nera-node.service')}" "${path.join(home, '.local/bin/nera-node')}" "${path.join(home, '.config/nera/local-daemon.env')}" "${path.join(home, '.nera-node')}"`], { detached: true, stdio: 'ignore' }).unref();
      }
      setTimeout(() => process.exit(0), 250).unref();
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
    if (stopped) return;
    const headers = { 'X-Node-Id': nodeId };
    if (nodeSecret) {
      headers.Authorization = `Bearer ${nodeSecret}`;
    }

    ws = new WebSocket(cloudWsUrl, { headers });

    ws.on('open', () => {
      reconnectAttempt = 0;
      flushOutbox();
      sendHeartbeat().catch(() => {});
      if (heartbeatTimer) clearInterval(heartbeatTimer);
      heartbeatTimer = setInterval(() => {
        sendHeartbeat().catch(() => {});
      }, heartbeatIntervalMs);
      if (typeof heartbeatTimer.unref === 'function') heartbeatTimer.unref();
    });

    ws.on('message', handleMessage);

    ws.on('close', () => {
      if (heartbeatTimer) {
        clearInterval(heartbeatTimer);
        heartbeatTimer = null;
      }
      writeStatusFile();
      scheduleReconnect();
    });

    ws.on('error', () => {
      // 'close' event will follow and trigger reconnect
    });
  }

  function start() {
    stopped = false;
    loadOutbox();
    connect();
  }

  function stop() {
    stopped = true;
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
    for (const runner of activeRunners.values()) {
      runner.abort('daemon_stopped');
    }
    activeRunners.clear();
    if (ws) {
      try { ws.close(); } catch {}
      ws = null;
    }
    writeStatusFile();
  }

  return {
    start,
    stop,
    sendHeartbeat,
    isConnected: () => Boolean(ws && ws.readyState === WebSocket.OPEN),
    getActiveCount: () => activeRunners.size,
    getPendingOutboxCount: () => pendingOutbox.size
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
    statusFile: process.env.NERA_LOCAL_STATUS_FILE || DEFAULT_STATUS_FILE,
    outboxFile: process.env.NERA_LOCAL_OUTBOX_FILE || DEFAULT_OUTBOX_FILE
  });
  const shutdown = () => {
    daemon.stop();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  daemon.start();
  console.log('[nera-local] daemon started');
}
