import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import { NeraStore, REPO_ROOT } from './db.mjs';
import { withMemoryLock } from './memory-lock.mjs';
import { createMailBridge } from './mail-bridge.mjs';
import { createLightWorker } from './light-worker.mjs';
import { createScheduler } from './scheduler.mjs';
import { renderTopologyHtml } from './topology-page.mjs';
import { renderNodesHtml } from './nodes-page.mjs';
import { createGateRunner } from '../nera_gate/runner.mjs';
import { isPureGithubIssueTask } from './github-issue-executor.mjs';
import { verifyTotpCode, LOGIN_HTML } from '../gateway/totp-gate.mjs';

const VALID_LAYERS = new Set(['core', 'protocol', 'gateway', 'execution']);

function envFlag(name) {
  return /^(1|true|yes|on)$/i.test(process.env[name] || '');
}

function consoleAuthHelpHtml() {
  return `<!doctype html>
<html lang="zh-CN">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Nera · 需要访问令牌</title></head>
<body style="margin:0;padding:48px 24px;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;line-height:1.7;color:#1f2937;background:#f8fafc">
  <main style="max-width:640px;margin:0 auto;background:#fff;border:1px solid #e5e7eb;border-radius:16px;padding:28px 32px">
    <h1 style="margin:0 0 12px;font-size:20px">需要访问令牌</h1>
    <p>当前没有启用 TOTP 2FA。请在地址后附加 <code>?token=&lt;NERA_API_TOKEN&gt;</code>，
       或发送 <code>Authorization: Bearer &lt;NERA_API_TOKEN&gt;</code>。</p>
    <p>要启用 2FA：设置 <code>NERA_TOTP_ENABLED=1</code> 与 <code>NERA_TOTP_SECRET</code>，
       然后重启 <code>nera-cloud</code>。</p>
  </main>
</body>
</html>`;
}

class HttpError extends Error {
  constructor(status, code, message) {
    super(message || code);
    this.status = status;
    this.code = code;
  }
}

function readBody(req, maxBytes = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (c) => {
      total += c.length;
      if (total > maxBytes) {
        req.destroy();
        reject(new HttpError(413, 'payload_too_large'));
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function sendJson(res, status, data) {
  if (res.headersSent || res.writableEnded) return;
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body)
  });
  res.end(body);
}

function verifyGithubSignature(rawBody, signatureHeader, secret, allowInsecureDev = false) {
  if (!secret) return allowInsecureDev;
  if (typeof signatureHeader !== 'string' || !signatureHeader.startsWith('sha256=')) return false;
  const expected = 'sha256=' + crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
  const a = Buffer.from(signatureHeader);
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function parseIssueMeta(labels = [], repoFull = '') {
  const rawNames = labels.map((l) => (typeof l === 'string' ? l : l?.name || '').trim());
  const lower = rawNames.map((n) => n.toLowerCase());

  let priority = 1;
  if (lower.includes('prio:p0') || lower.includes('p0') || rawNames.includes('P0-紧急')) priority = 0;
  else if (lower.includes('prio:p2') || lower.includes('p2') || rawNames.includes('P2-闲时')) priority = 2;

  const isSelfIter = lower.includes('self-iter') || rawNames.includes('自身迭代') || repoFull.endsWith('/nera');
  const isLongRunning = (lower.includes('type:long-running') || rawNames.includes('长期挂载')) ? 1 : 0;

  let targetNode = 'local';
  let engine = priority === 0 ? 'claude-team' : 'claude-p';
  let modelGroup = priority === 0 ? 'group/coding-heavy' : 'group/coding-fast';

  if (rawNames.includes('功能开发') || rawNames.includes('重构优化') || rawNames.includes('自身迭代')) {
    modelGroup = 'group/coding-heavy';
  } else if (rawNames.includes('问题修复') || rawNames.includes('运维部署')) {
    modelGroup = 'group/coding-fast';
  } else if (rawNames.includes('调研方案')) {
    targetNode = 'cloud';
    engine = 'cloud-light';
    modelGroup = 'group/nera-brain';
  }

  if (rawNames.includes('团队协作')) engine = 'claude-team';
  if (rawNames.includes('仅云端执行')) {
    targetNode = 'cloud';
    engine = 'cloud-light';
    modelGroup = 'group/nera-brain';
  }

  return { priority, isSelfIter, isLongRunning, targetNode, engine, modelGroup };
}

const STATE_LABELS = ['状态：排队中', '状态：执行中', '状态：验收中', '状态：待人工介入', '状态：已暂停'];

let appTokenCache = { token: '', expiresAt: 0, keyId: '' };

function base64UrlEncode(input) {
  return Buffer.from(input).toString('base64').replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
}

export function createGithubAppJwt(appId, privateKeyPem, nowSec = Math.floor(Date.now() / 1000)) {
  const header = base64UrlEncode(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const payload = base64UrlEncode(JSON.stringify({ iat: nowSec - 60, exp: nowSec + 540, iss: String(appId) }));
  const data = `${header}.${payload}`;
  const sig = crypto.createSign('RSA-SHA256').update(data).sign(privateKeyPem);
  return `${data}.${base64UrlEncode(sig)}`;
}

export async function getGithubAppInstallationToken(fetchImpl = globalThis.fetch, env = process.env) {
  const appId = env.GITHUB_APP_ID || '';
  const installId = env.GITHUB_APP_INSTALLATION_ID || '';
  const pemPath = env.GITHUB_APP_PRIVATE_KEY_PATH || '/etc/nera/github-app.pem';
  if (!appId || !installId) return '';
  const keyId = `${appId}:${installId}:${pemPath}`;
  if (appTokenCache.token && appTokenCache.keyId === keyId && Date.now() < appTokenCache.expiresAt - 5 * 60 * 1000) {
    return appTokenCache.token;
  }
  let pem = env.GITHUB_APP_PRIVATE_KEY || '';
  if (!pem && fs.existsSync(pemPath)) {
    pem = fs.readFileSync(pemPath, 'utf8');
  }
  if (!pem) return '';
  try {
    const jwt = createGithubAppJwt(appId, pem);
    const res = await fetchImpl(`https://api.github.com/app/installations/${installId}/access_tokens`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${jwt}`,
        Accept: 'application/vnd.github+json',
        'User-Agent': 'nera-cloud'
      }
    });
    if (!res.ok) return '';
    const data = await res.json();
    if (!data?.token) return '';
    appTokenCache = {
      token: data.token,
      expiresAt: data.expires_at ? Date.parse(data.expires_at) : (Date.now() + 50 * 60 * 1000),
      keyId
    };
    return data.token;
  } catch {
    return '';
  }
}

export function resolveGithubTokenCandidates(ownerRepo, env = process.env) {
  const owner = String(ownerRepo || '').split('/')[0].toLowerCase();
  const personalOwner = (env.GITHUB_PERSONAL_OWNER || 'MadebyNight').toLowerCase();
  const botToken = env.GITHUB_BOT_TOKEN || '';
  const personalToken = env.GITHUB_TOKEN || '';
  if (owner === personalOwner && botToken) {
    return personalToken && personalToken !== botToken ? [botToken, personalToken] : [botToken];
  }
  return personalToken ? [personalToken] : [];
}

export function resolveGithubToken(ownerRepo, env = process.env) {
  return resolveGithubTokenCandidates(ownerRepo, env)[0] || '';
}

async function resolveGithubTokenCandidatesAsync(ownerRepo, fetchImpl = globalThis.fetch, env = process.env) {
  const owner = String(ownerRepo || '').split('/')[0].toLowerCase();
  const personalOwner = (env.GITHUB_PERSONAL_OWNER || 'MadebyNight').toLowerCase();
  let botToken = env.GITHUB_BOT_TOKEN || '';
  if (owner === personalOwner && !botToken && env.GITHUB_APP_ID && env.GITHUB_APP_INSTALLATION_ID) {
    botToken = await getGithubAppInstallationToken(fetchImpl, env);
  }
  const personalToken = env.GITHUB_TOKEN || '';
  if (owner === personalOwner && botToken) {
    return personalToken && personalToken !== botToken ? [botToken, personalToken] : [botToken];
  }
  return personalToken ? [personalToken] : [];
}

async function githubFetchWithFallback(url, init, ownerRepo, fetchImpl = globalThis.fetch) {
  const tokens = await resolveGithubTokenCandidatesAsync(ownerRepo, fetchImpl);
  let lastRes = null;
  for (let i = 0; i < tokens.length; i += 1) {
    const headers = {
      ...(init.headers || {}),
      Authorization: `Bearer ${tokens[i]}`,
      Accept: 'application/vnd.github+json',
      'User-Agent': 'nera-cloud',
      'Content-Type': 'application/json'
    };
    const res = await fetchImpl(url, { ...init, headers });
    if (res.ok) return res;
    lastRes = res;
    if (![401, 403, 404].includes(res.status)) return res;
  }
  return lastRes;
}

async function syncGithubIssueStateLabel(externalRef, nextLabel, fetchImpl = globalThis.fetch) {
  if (typeof externalRef !== 'string') return false;
  const match = externalRef.match(/^https:\/\/github\.com\/([^/]+)\/([^/]+)\/issues\/(\d+)/);
  if (!match) return false;
  const [, owner, repo, number] = match;
  const ownerRepo = `${owner}/${repo}`;
  try {
    const issueRes = await githubFetchWithFallback(`https://api.github.com/repos/${owner}/${repo}/issues/${number}`, { method: 'GET' }, ownerRepo, fetchImpl);
    if (!issueRes || !issueRes.ok) return false;
    const issue = await issueRes.json();
    const kept = (issue.labels || [])
      .map((l) => (typeof l === 'string' ? l : l?.name))
      .filter((n) => n && !STATE_LABELS.includes(n));
    if (nextLabel) kept.push(nextLabel);
    const patchRes = await githubFetchWithFallback(`https://api.github.com/repos/${owner}/${repo}/issues/${number}`, {
      method: 'PATCH',
      body: JSON.stringify({ labels: kept })
    }, ownerRepo, fetchImpl);
    return Boolean(patchRes && patchRes.ok);
  } catch {
    return false;
  }
}

function isNonEmptyString(val) {
  return typeof val === 'string' && val.trim().length > 0;
}

function isOptionalString(val) {
  return val === undefined || val === null || typeof val === 'string';
}

async function closeGithubIssueIfConfigured(externalRef, fetchImpl = globalThis.fetch) {
  if (typeof externalRef !== 'string') return false;
  const match = externalRef.match(/^https:\/\/github\.com\/([^/]+)\/([^/]+)\/issues\/(\d+)/);
  if (!match) return false;
  const [, owner, repo, number] = match;
  const ownerRepo = `${owner}/${repo}`;
  const res = await githubFetchWithFallback(`https://api.github.com/repos/${owner}/${repo}/issues/${number}`, {
    method: 'PATCH',
    body: JSON.stringify({ state: 'closed' })
  }, ownerRepo, fetchImpl);
  return Boolean(res && res.ok);
}

export function createCloudServer(options = {}) {
  const store = options.store || new NeraStore(options.dbPath);
  const allowInsecureDev = options.allowInsecureDev ?? (process.env.NERA_ALLOW_INSECURE_DEV === '1');
  const apiToken = options.apiToken ?? process.env.NERA_API_TOKEN ?? '';
  const nodeSecret = options.nodeSecret ?? process.env.NERA_NODE_SECRET ?? apiToken;
  const githubSecret = options.githubSecret ?? process.env.GITHUB_WEBHOOK_SECRET ?? '';
  const memoryDir = options.memoryDir || path.join(REPO_ROOT, 'memory');
  const fetchImpl = options.fetchImpl || globalThis.fetch;

  const mailBridge = options.mailBridge || createMailBridge(options.mailBridgeOptions);
  const gateRunner = options.gateRunner || createGateRunner({ fetchImpl, mailBridge: options.mailBridge || null, store });
  const sseClients = new Set();
  const nodes = new Map();
  let closed = false;
  let pruneTimer = null;

  function broadcastSse(eventName, data) {
    const payload = `event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const res of sseClients) {
      try {
        res.write(payload);
      } catch {
        sseClients.delete(res);
      }
    }
  }

  function emitTelemetry(input) {
    if (closed) return null;
    const row = store.insertTelemetryEvent(input);
    broadcastSse('telemetry', {
      ...row,
      layer_states: store.getLayerStates(),
      recent_tasks: store.listRecentTasks(24)
    });
    return row;
  }

  const lightWorker = options.lightWorker || createLightWorker({
    store,
    mailBridge,
    emitTelemetry,
    getGithubToken: async (ownerRepo) => (await resolveGithubTokenCandidatesAsync(ownerRepo, fetchImpl))[0] || '',
    handler: options.lightWorkerHandler
  });

  function sendToNode(nodeId, message) {
    const entry = nodes.get(nodeId);
    if (!entry || !entry.ws || entry.ws.readyState !== 1) {
      return false;
    }
    entry.ws.send(JSON.stringify(message));
    return true;
  }

  function getNodesSnapshot() {
    return Array.from(nodes.values()).map(({ ws: _ws, ...rest }) => rest);
  }

  const scheduler = createScheduler({
    store,
    lightWorker,
    getNodes: getNodesSnapshot,
    sendToNode,
    getGithubToken: async (ownerRepo) => (await resolveGithubTokenCandidatesAsync(ownerRepo, fetchImpl))[0] || '',
    emitTelemetry,
    onTaskDispatched: (task) => {
      if (task.external_ref) {
        syncGithubIssueStateLabel(task.external_ref, '状态：执行中', fetchImpl).catch(() => {});
      }
    },
    intervalMs: options.schedulerIntervalMs ?? 5000
  });

  const totpSecret = options.totpSecret ?? process.env.NERA_TOTP_SECRET ?? '';
  const totpEnabled = options.totpEnabled ?? (options.totpSecret ? true : envFlag('NERA_TOTP_ENABLED'));
  const sessionSecret = options.sessionSecret ?? process.env.NERA_SESSION_SECRET ?? crypto.randomBytes(32).toString('hex');
  const cookieTtlMs = 4 * 60 * 60 * 1000;
  const totpFailures = new Map();

  function verifySessionCookie(cookieHeader) {
    if (!cookieHeader) return false;
    const match = cookieHeader.match(/(?:^|;\s*)nera_2fa=([^;]+)/);
    if (!match) return false;
    const [expStr, sig] = decodeURIComponent(match[1]).split('.');
    if (!expStr || !sig) return false;
    const exp = Number(expStr);
    if (!Number.isFinite(exp) || exp <= Date.now()) return false;
    const expected = crypto.createHmac('sha256', sessionSecret).update(expStr).digest('hex');
    const a = Buffer.from(sig);
    const b = Buffer.from(expected);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  }

  function issueSessionCookie(res) {
    const exp = Date.now() + cookieTtlMs;
    const sig = crypto.createHmac('sha256', sessionSecret).update(String(exp)).digest('hex');
    const token = encodeURIComponent(`${exp}.${sig}`);
    const secureAttr = (process.env.NERA_INSECURE_COOKIE === '1' || allowInsecureDev) ? '' : '; Secure';
    res.setHeader('Set-Cookie', `nera_2fa=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${Math.floor(cookieTtlMs / 1000)}${secureAttr}`);
  }

  function checkBearer(req, urlObj) {
    if (pathnameAllowCookie(urlObj.pathname) && verifySessionCookie(req.headers.cookie)) {
      return true;
    }
    if (!apiToken) return allowInsecureDev;
    const auth = req.headers.authorization || '';
    if (auth === `Bearer ${apiToken}`) return true;
    if (urlObj.searchParams.get('token') === apiToken) return true;
    return false;
  }

  function pathnameAllowCookie(p) {
    return p.startsWith('/api/console/');
  }

  function buildDispatchReceipt(task) {
    const freshTask = store.getTask(task.id) || task;
    const passport = store.db.prepare(
      'SELECT * FROM passports WHERE task_id = ? ORDER BY issued_at DESC LIMIT 1'
    ).get(task.id) || null;
    const assignedNode = passport?.node_id || (freshTask.target_node === 'cloud' ? 'cloud' : 'pending-local-node');
    const assignedEngine = passport?.engine || (freshTask.target_node === 'cloud' ? 'cloud-light' : (freshTask.priority === 0 ? 'claude-team' : 'claude-p'));
    const modelGroup = passport?.model_group || (freshTask.target_node === 'cloud' ? 'group/nera-brain' : 'group/coding-fast');
    const estimatedMinutes = assignedEngine === 'cloud-light' ? 1 : (assignedEngine === 'claude-team' ? 10 : 3);
    const publicUrl = process.env.NERA_PUBLIC_URL || 'https://nera.example.com/';
    const statusText = passport
      ? `已签发 Passport（${passport.id}），任务已派发至节点 ${assignedNode}（Agent/引擎：${assignedEngine}，模型组：${modelGroup}）。`
      : `任务已入队等待节点 ${assignedNode} 接单（预计引擎：${assignedEngine}）。`;
    const nextCheckHint = `预计约 ${estimatedMinutes} 分钟内完成，请在约 ${estimatedMinutes} 分钟后调用 check_nera_inbox(thread_id="${freshTask.thread_id}") 查看完整执行回执。请提醒用户在浏览器中打开实时监控台 ${publicUrl} ，即可直观查看当前任务的节点激活情况与全链路流转状态。`;

    return {
      task_id: freshTask.id,
      thread_id: freshTask.thread_id,
      status: freshTask.status,
      assigned_node: assignedNode,
      assigned_agent: assignedEngine,
      model_group: modelGroup,
      passport_id: passport?.id || null,
      estimated_minutes: estimatedMinutes,
      monitor_url: publicUrl,
      receipt_summary: `${statusText}${nextCheckHint}`
    };
  }

  const server = http.createServer(async (req, res) => {
    try {
      const urlObj = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
      const pathname = urlObj.pathname;

      if (req.method === 'GET' && pathname === '/health') {
        return sendJson(res, 200, { ok: true, db: 'ok', uptime: process.uptime() });
      }

      if (req.method === 'GET' && (pathname === '/install.sh' || pathname === '/install.ps1')) {
        const file = pathname === '/install.sh' ? 'install.sh' : 'install.ps1';
        const body = fs.readFileSync(path.join(REPO_ROOT, 'local', file), 'utf8');
        res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end(body);
        return;
      }

      if (req.method === 'GET' && pathname.startsWith('/nera-node/')) {
        const name = pathname.slice('/nera-node/'.length);
        if (!['daemon.mjs', 'idle-detector.mjs', 'runner.mjs', 'claude-hooks.mjs'].includes(name)) {
          return sendJson(res, 404, { error: 'not_found' });
        }
        const body = fs.readFileSync(path.join(REPO_ROOT, 'local', name), 'utf8');
        res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
        res.end(body);
        return;
      }

      if (req.method === 'POST' && pathname === '/_nera_auth/login') {
        if (!totpEnabled) {
          return sendJson(res, 404, { error: 'totp_disabled' });
        }
        const raw = (await readBody(req)).toString('utf8');
        const code = new URLSearchParams(raw).get('code') || '';
        const ip = req.headers['x-forwarded-for']?.split(',')[0]?.trim() || req.socket.remoteAddress || 'unknown';
        const state = totpFailures.get(ip) || { count: 0, lockedUntil: 0 };
        if (state.lockedUntil > Date.now()) {
          res.writeHead(429, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end(LOGIN_HTML('尝试次数过多，请 5 分钟后再试'));
          return;
        }
        if (totpSecret && verifyTotpCode(totpSecret, code)) {
          totpFailures.delete(ip);
          issueSessionCookie(res);
          res.writeHead(302, {
            Location: '/'
          });
          res.end();
          return;
        }
        state.count += 1;
        if (state.count >= 5) {
          state.lockedUntil = Date.now() + 5 * 60 * 1000;
          state.count = 0;
        }
        totpFailures.set(ip, state);
        res.writeHead(401, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(LOGIN_HTML('验证码无效或已过期'));
        return;
      }

      if (req.method === 'GET' && pathname === '/') {
        const hasAccess = checkBearer(req, urlObj) || verifySessionCookie(req.headers.cookie);
        if (!hasAccess) {
          res.writeHead(401, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end(totpEnabled ? LOGIN_HTML() : consoleAuthHelpHtml());
          return;
        }
        if (!totpEnabled && apiToken && urlObj.searchParams.get('token') === apiToken) {
          issueSessionCookie(res);
        }
        const html = renderTopologyHtml({
          activeTasks: store.listActiveTasks(),
          recentTasks: store.listRecentTasks(24),
          nodes: getNodesSnapshot(),
          layerStates: store.getLayerStates(),
          recentEvents: store.getRecentTelemetryEvents(50)
        });
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(html);
        return;
      }

      if (req.method === 'GET' && pathname === '/nodes') {
        const hasAccess = checkBearer(req, urlObj) || verifySessionCookie(req.headers.cookie);
        if (!hasAccess) {
          res.writeHead(401, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end(totpEnabled ? LOGIN_HTML() : consoleAuthHelpHtml());
          return;
        }
        if (!totpEnabled && apiToken && urlObj.searchParams.get('token') === apiToken) {
          issueSessionCookie(res);
        }
        const liveMap = new Map(getNodesSnapshot().map((n) => [n.node_id, n]));
        const merged = store.listRegisteredNodes().map((r) => ({ ...r, ...(liveMap.get(r.node_id) || {}), online: Boolean(liveMap.get(r.node_id)?.online) }));
        for (const [id, live] of liveMap) {
          if (!merged.some((m) => m.node_id === id)) merged.push(live);
        }
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(renderNodesHtml({ nodes: merged }));
        return;
      }

      if (req.method === 'GET' && pathname === '/api/nodes') {
        if (!checkBearer(req, urlObj)) return sendJson(res, 401, { error: 'unauthorized' });
        const liveMap = new Map(getNodesSnapshot().map((n) => [n.node_id, n]));
        const merged = store.listRegisteredNodes().map((r) => ({ ...r, ...(liveMap.get(r.node_id) || {}), online: Boolean(liveMap.get(r.node_id)?.online) }));
        for (const [id, live] of liveMap) {
          if (!merged.some((m) => m.node_id === id)) merged.push(live);
        }
        return sendJson(res, 200, { nodes: merged });
      }

      if (req.method === 'POST' && pathname === '/api/nodes/provision') {
        if (!checkBearer(req, urlObj)) return sendJson(res, 401, { error: 'unauthorized' });
        const body = JSON.parse((await readBody(req)).toString('utf8') || '{}');
        const nodeId = isNonEmptyString(body.node_id) ? body.node_id.trim() : `NODE-${crypto.randomBytes(2).toString('hex').toUpperCase()}`;
        const osName = isNonEmptyString(body.os) ? body.os.trim() : 'win32';
        const workDir = isNonEmptyString(body.work_dir) ? body.work_dir.trim() : '';
        const prov = store.registerNodeToken({ node_id: nodeId, os: osName, work_dir: workDir });
        const publicBase = process.env.NERA_PUBLIC_URL?.replace(/\/$/, '') || `https://${req.headers.host || 'nera.example.com'}`;
        const wsBase = publicBase.replace(/^http/, 'ws') + '/ws/node';

        const batContent = [
          '@echo off',
          'chcp 65001 >nul',
          `set "NERA_BASE_URL=${publicBase}"`,
          `set "NERA_CLOUD_WS_URL=${wsBase}"`,
          `set "NERA_NODE_ID=${prov.node_id}"`,
          `set "NERA_NODE_SECRET=${prov.token}"`,
          'for /f "usebackq delims=" %%I in (`powershell -NoProfile -STA -Command "Add-Type -AssemblyName System.Windows.Forms; $d = New-Object System.Windows.Forms.FolderBrowserDialog; $d.Description = \'请选择 Nera 工作目录文件夹\'; if ($d.ShowDialog() -eq \'OK\') { $d.SelectedPath }"`) do set "NERA_WORKDIR=%%I"',
          'if "%NERA_WORKDIR%"=="" (echo 未选择文件夹，已取消 & pause & exit /b 1)',
          'echo 已选择工作目录: %NERA_WORKDIR%',
          'powershell -NoProfile -ExecutionPolicy Bypass -Command "irm \'%NERA_BASE_URL%/install.ps1\' | iex"',
          'pause'
        ].join('\r\n');

        const commandContent = [
          '#!/usr/bin/env bash',
          'set -euo pipefail',
          `export NERA_BASE_URL="${publicBase}"`,
          `export NERA_CLOUD_WS_URL="${wsBase}"`,
          `export NERA_NODE_ID="${prov.node_id}"`,
          `export NERA_NODE_SECRET="${prov.token}"`,
          'WORKDIR=$(osascript -e \'POSIX path of (choose folder with prompt "请选择 Nera 工作目录文件夹")\' 2>/dev/null || true)',
          'if [[ -z "$WORKDIR" ]]; then echo "未选择文件夹，已取消"; exit 1; fi',
          'export NERA_WORKDIR="${WORKDIR%/}"',
          'echo "已选择工作目录: $NERA_WORKDIR"',
          'curl -fsSL "$NERA_BASE_URL/install.sh" | bash'
        ].join('\n');

        const wdPrefix = workDir ? `NERA_WORKDIR=${JSON.stringify(workDir)} ` : '';
        const bashCommand = `NERA_NODE_ID=${JSON.stringify(prov.node_id)} NERA_NODE_SECRET=${JSON.stringify(prov.token)} NERA_CLOUD_WS_URL=${JSON.stringify(wsBase)} ${wdPrefix}curl -fsSL ${publicBase}/install.sh | bash`;

        return sendJson(res, 200, {
          node_id: prov.node_id,
          os: osName,
          bat_content: batContent,
          command_content: commandContent,
          bash_command: bashCommand
        });
      }

      if (req.method === 'DELETE' && pathname.startsWith('/api/nodes/')) {
        if (!checkBearer(req, urlObj)) return sendJson(res, 401, { error: 'unauthorized' });
        const targetId = decodeURIComponent(pathname.slice('/api/nodes/'.length));
        const body = JSON.parse((await readBody(req)).toString('utf8') || '{}');
        const live = nodes.get(targetId);
        if (body.uninstall && live && live.ws) {
          sendToNode(targetId, { type: 'node.uninstall' });
          try { live.ws.close(1000, 'node_uninstalled'); } catch {}
        } else if (live && live.ws) {
          try { live.ws.close(1008, 'node_revoked'); } catch {}
        }
        nodes.delete(targetId);
        store.revokeNode(targetId);
        return sendJson(res, 200, { ok: true, node_id: targetId, uninstalled: Boolean(body.uninstall) });
      }

      if (req.method === 'POST' && pathname === '/api/webhooks/github') {
        const raw = await readBody(req);
        const sig = req.headers['x-hub-signature-256'];
        if (!verifyGithubSignature(raw, sig, githubSecret, allowInsecureDev)) {
          return sendJson(res, 401, { error: 'invalid_signature' });
        }
        let payload;
        try {
          payload = JSON.parse(raw.toString('utf8') || '{}');
        } catch {
          return sendJson(res, 400, { error: 'invalid_json' });
        }
        if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
          return sendJson(res, 400, { error: 'invalid_payload' });
        }

        const eventType = req.headers['x-github-event'] || 'issues';
        if ((eventType === 'issues' && (payload.action === 'opened' || payload.action === 'edited' || payload.action === 'labeled' || payload.action === 'reopened')) || eventType === 'issue_comment') {
          const issue = payload.issue;
          if (!issue || typeof issue !== 'object') {
            return sendJson(res, 400, { error: 'missing_issue' });
          }
          const repoFull = typeof payload.repository?.full_name === 'string' ? payload.repository.full_name : 'unknown/repo';
          const labels = Array.isArray(issue.labels) ? issue.labels : [];
          const labelNames = labels.map((l) => (typeof l === 'string' ? l : l?.name)).filter(Boolean);

          if (labelNames.includes('gate:pending')) {
            const gateTaskId = `gate_${repoFull.replace('/', '_')}_${issue.number}`;
            const gateTitle = `[门禁] #${issue.number} ${typeof issue.title === 'string' ? issue.title : ''}`.trim();
            if (!store.getTask(gateTaskId)) {
              store.createTask({
                id: gateTaskId,
                source: 'github_issue',
                external_ref: typeof issue.html_url === 'string' ? issue.html_url : null,
                title: gateTitle,
                body: typeof issue.body === 'string' ? issue.body : '',
                priority: 'P1',
                target_node: 'cloud',
                status: 'running'
              });
            } else {
              store.updateTaskStatus(gateTaskId, 'running', gateTitle);
            }
            emitTelemetry({
              task_id: gateTaskId,
              layer: 'ingress',
              module: 'github-webhook',
              event: 'gate_started',
              status: 'running',
              payload: { repo: repoFull, issue: issue.number, action: payload.action }
            });
            gateRunner.processIssue(issue).then((gateRes) => {
              console.log(
                `[nera-gate] issue #${issue.number} processed: skipped=${Boolean(gateRes?.skipped)} stage=${gateRes?.stage || gateRes?.reason || 'unknown'} label=${gateRes?.target_label || '-'} delivered=${Boolean(gateRes?.email_sent)}`
              );
              const doneStatus = gateRes?.stage === 'l1_failed' ? 'failed' : 'done';
              store.updateTaskStatus(gateTaskId, doneStatus, gateRes?.target_label || '');
              emitTelemetry({
                task_id: gateTaskId,
                layer: 'delivery',
                module: gateRes?.email_sent ? 'mailbox-inbox' : 'github-pr',
                event: gateRes?.skipped ? 'gate_skipped' : (gateRes?.stage || 'gate_done'),
                status: gateRes?.stage === 'l1_failed' ? 'error' : 'idle',
                payload: {
                  issue: issue.number,
                  stage: gateRes?.stage || gateRes?.reason || 'unknown',
                  label: gateRes?.target_label || null,
                  email_sent: Boolean(gateRes?.email_sent)
                }
              });
            }).catch((err) => {
              console.error('[nera-gate] processIssue failed:', err?.message || err);
              store.updateTaskStatus(gateTaskId, 'failed', err?.message || String(err));
              emitTelemetry({
                task_id: gateTaskId,
                layer: 'core',
                module: 'github-webhook',
                event: 'gate_error',
                status: 'error',
                payload: { issue: issue.number, error: err?.message || String(err) }
              });
            });
            res.writeHead(202);
            res.end();
            return;
          }
          if (labelNames.includes('gate:needs-fix') || labelNames.includes('gate:needs-clarification')) {
            res.writeHead(202);
            res.end();
            return;
          }

          const meta = parseIssueMeta(labels, repoFull);
          const taskId = `gh_${repoFull.replace('/', '_')}_${issue.number || Date.now()}`;

          if (!store.getTask(taskId)) {
            const externalRef = typeof issue.html_url === 'string' ? issue.html_url : null;
            store.createTask({
              id: taskId,
              source: meta.isSelfIter ? 'self_iter' : 'github_issue',
              external_ref: externalRef,
              title: typeof issue.title === 'string' ? issue.title : `Issue #${issue.number}`,
              body: typeof issue.body === 'string' ? issue.body : '',
              priority: meta.priority,
              is_long_running: meta.isLongRunning,
              target_node: meta.targetNode,
              engine: meta.engine,
              model_group: meta.modelGroup,
              status: 'queued'
            });
            if (externalRef) {
              syncGithubIssueStateLabel(externalRef, '状态：排队中', fetchImpl).catch(() => {});
            }
            emitTelemetry({
              task_id: taskId,
              layer: 'core',
              module: 'github-webhook',
              event: 'activated',
              status: 'running',
              payload: { repo: repoFull, issue: issue.number, priority: meta.priority, model_group: meta.modelGroup }
            });
            scheduler.tick().catch(() => {});
            emitTelemetry({
              task_id: taskId,
              layer: 'core',
              module: 'github-webhook',
              event: 'completed',
              status: 'idle'
            });
          }
        }
        res.writeHead(202);
        res.end();
        return;
      }

      if ((pathname.startsWith('/api/') || pathname === '/mcp') && !checkBearer(req, urlObj)) {
        return sendJson(res, 401, { error: 'unauthorized' });
      }

      if (req.method === 'POST' && pathname === '/mcp') {
        let rpc;
        try {
          rpc = JSON.parse((await readBody(req)).toString('utf8') || '{}');
        } catch (err) {
          if (err instanceof HttpError) throw err;
          return sendJson(res, 400, { jsonrpc: '2.0', error: { code: -32700, message: 'Parse error' }, id: null });
        }
        const id = rpc.id ?? null;
        const method = rpc.method;
        if (method === 'initialize') {
          return sendJson(res, 200, {
            jsonrpc: '2.0',
            id,
            result: {
              protocolVersion: '2025-03-26',
              capabilities: { tools: {} },
              serverInfo: { name: 'nera-cloud-mcp', version: '1.0.0' }
            }
          });
        }
        if (method === 'notifications/initialized') {
          res.writeHead(204);
          res.end();
          return;
        }
        if (method === 'tools/list') {
          return sendJson(res, 200, {
            jsonrpc: '2.0',
            id,
            result: {
              tools: [
                {
                  name: 'send_to_nera',
                  description: 'Send a task to Nera. By default (target_node="auto"), Nera prioritizes an online/available local Agent and automatically falls back to the cloud Agent when all local machines are offline. Always provide a concise, meaningful `subject` (<= 24 chars) summarizing the task; if omitted, the cloud auto-summarizes from `content`. IMPORTANT: After receiving the dispatch receipt, always share receipt.monitor_url (https://nera.example.com/) with the user and remind them to open it in their browser to watch live node activation and progress before checking back via check_nera_inbox.',
                  inputSchema: {
                    type: 'object',
                    required: ['content'],
                    properties: {
                      thread_id: { type: 'string' },
                      subject: {
                        type: 'string',
                        description: 'Concise short title for the task (e.g. "更新 nera-tasks 规范"). Provide whenever possible; cloud auto-summarizes from content if omitted.'
                      },
                      content: { type: 'string' },
                      target_node: {
                        type: 'string',
                        enum: ['auto', 'local', 'cloud'],
                        default: 'auto',
                        description: 'Default "auto": routes to local Agent when online/idle, falls back to cloud Agent when local is offline. Set "local" to wait for local even if offline, or "cloud" to force cloud.'
                      }
                    }
                  }
                },
                {
                  name: 'check_nera_inbox',
                  description: 'Check Nera outbound replies for a thread or unread messages.',
                  inputSchema: {
                    type: 'object',
                    properties: {
                      thread_id: { type: 'string' },
                      unread_only: { type: 'boolean', default: true }
                    }
                  }
                }
              ]
            }
          });
        }
        if (method === 'tools/call') {
          const toolName = rpc.params?.name;
          const args = rpc.params?.arguments || {};
          if (toolName === 'send_to_nera') {
            if (!isNonEmptyString(args.content)) {
              return sendJson(res, 200, { jsonrpc: '2.0', id, error: { code: -32602, message: 'content is required' } });
            }
            const threadId = isNonEmptyString(args.thread_id) ? args.thread_id : `thr_${crypto.randomUUID().slice(0, 12)}`;
            const rawSubject = isNonEmptyString(args.subject) ? args.subject.trim() : '';
            const contentSnippet = args.content.replace(/\s+/g, ' ').trim().slice(0, 24);
            const subject = (rawSubject && rawSubject !== 'MCP Request')
              ? rawSubject
              : (contentSnippet || 'MCP 任务');
            const onlineNodes = getNodesSnapshot().filter((n) => n.online);
            const hasOnlineLocal = onlineNodes.length > 0;
            const requestedTarget = args.target_node === 'cloud' || args.target_node === 'local' ? args.target_node : 'auto';
            const isGithubIssueOnly = isPureGithubIssueTask(subject, args.content);
            const targetNode = requestedTarget === 'local'
              ? 'local'
              : (requestedTarget === 'cloud' || isGithubIssueOnly ? 'cloud' : (hasOnlineLocal ? 'local' : 'cloud'));
            const task = store.createTask({
              source: 'mailbox',
              thread_id: threadId,
              title: subject,
              body: args.content,
              priority: 1,
              target_node: targetNode,
              status: 'queued'
            });
            const msg = store.createMailboxMessage({
              thread_id: threadId,
              direction: 'inbound',
              channel: 'chatgpt_mcp',
              sender: 'chatgpt',
              subject,
              content: args.content,
              task_id: task.id
            });
            emitTelemetry({
              task_id: task.id,
              layer: 'core',
              module: 'mcp-ingress',
              event: 'activated',
              status: 'running',
              payload: { channel: 'mcp', target_node: targetNode, thread_id: threadId }
            });
            await scheduler.tick().catch(() => {});
            const receipt = buildDispatchReceipt(task);
            return sendJson(res, 200, {
              jsonrpc: '2.0',
              id,
              result: {
                content: [{ type: 'text', text: JSON.stringify({ message_id: msg.id, ...receipt }) }]
              }
            });
          }
          if (toolName === 'check_nera_inbox') {
            const threadId = isNonEmptyString(args.thread_id) ? args.thread_id : null;
            const unreadOnly = args.unread_only !== false;
            const messages = store.listInboxMessages({ threadId, unreadOnly });
            if (unreadOnly && messages.length > 0) {
              store.markMessagesRead(messages.map((m) => m.id));
            }
            return sendJson(res, 200, {
              jsonrpc: '2.0',
              id,
              result: {
                content: [{ type: 'text', text: JSON.stringify({ messages }) }]
              }
            });
          }
          return sendJson(res, 200, { jsonrpc: '2.0', id, error: { code: -32601, message: `Unknown tool: ${toolName}` } });
        }
        return sendJson(res, 200, { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } });
      }

      if (req.method === 'POST' && pathname === '/api/mailbox/send') {
        let body;
        try {
          body = JSON.parse((await readBody(req)).toString('utf8') || '{}');
        } catch (err) {
          if (err instanceof HttpError) throw err;
          return sendJson(res, 400, { error: 'invalid_json' });
        }
        if (!body || typeof body !== 'object' || Array.isArray(body)) {
          return sendJson(res, 400, { error: 'invalid_payload' });
        }
        const { thread_id, channel = 'web', sender = 'user', subject = 'Task', content, target_node = 'cloud' } = body;
        if (!isNonEmptyString(content)) {
          return sendJson(res, 400, { error: 'content_must_be_non_empty_string' });
        }
        if (!isOptionalString(thread_id) || !isNonEmptyString(channel) || !isNonEmptyString(sender) || !isOptionalString(subject)) {
          return sendJson(res, 400, { error: 'invalid_field_types' });
        }
        if (target_node !== 'cloud' && target_node !== 'local') {
          return sendJson(res, 400, { error: 'invalid_target_node' });
        }

        const threadId = thread_id || `thr_${crypto.randomUUID().slice(0, 12)}`;
        const task = store.createTask({
          source: 'mailbox',
          thread_id: threadId,
          title: subject || 'Mailbox Request',
          body: content,
          priority: 1,
          target_node,
          status: 'queued'
        });

        const msg = store.createMailboxMessage({
          thread_id: threadId,
          direction: 'inbound',
          channel,
          sender,
          subject: subject ?? null,
          content,
          task_id: task.id
        });

        emitTelemetry({
          task_id: task.id,
          layer: 'core',
          module: 'mailbox-api',
          event: 'activated',
          status: 'running',
          payload: { channel, thread_id: threadId }
        });

        await scheduler.tick().catch(() => {});
        const receipt = buildDispatchReceipt(task);

        return sendJson(res, 200, {
          message_id: msg.id,
          ...receipt
        });
      }

      if (req.method === 'GET' && pathname === '/api/mailbox/inbox') {
        const threadId = urlObj.searchParams.get('thread_id') || null;
        const unreadOnly = urlObj.searchParams.get('unread_only') === 'true';
        const messages = store.listInboxMessages({ threadId, unreadOnly });
        if (unreadOnly && messages.length > 0) {
          store.markMessagesRead(messages.map((m) => m.id));
        }
        return sendJson(res, 200, { messages });
      }

      if (req.method === 'POST' && pathname === '/api/telemetry/ingest') {
        let body;
        try {
          body = JSON.parse((await readBody(req)).toString('utf8') || '{}');
        } catch (err) {
          if (err instanceof HttpError) throw err;
          return sendJson(res, 400, { error: 'invalid_json' });
        }
        if (!body || typeof body !== 'object' || Array.isArray(body)) {
          return sendJson(res, 400, { error: 'invalid_payload' });
        }
        if (!VALID_LAYERS.has(body.layer) || !isNonEmptyString(body.module) || !isNonEmptyString(body.event) || !isNonEmptyString(body.status)) {
          return sendJson(res, 400, { error: 'invalid_telemetry_fields' });
        }
        if (!isOptionalString(body.task_id) || !isOptionalString(body.passport_id)) {
          return sendJson(res, 400, { error: 'invalid_telemetry_ids' });
        }

        emitTelemetry(body);

        if (body.passport_id && body.payload && typeof body.payload.total_tokens === 'number') {
          const updated = store.addPassportTokens(body.passport_id, body.payload.total_tokens);
          if (updated && updated.status !== 'revoked' && updated.used_tokens >= updated.max_tokens) {
            store.updatePassportStatus(updated.id, 'revoked');
            store.updateTaskStatus(updated.task_id, 'failed', 'max_tokens_exceeded');
            sendToNode(updated.node_id, {
              type: 'task.abort',
              passport_id: updated.id,
              reason: 'max_tokens_exceeded'
            });
            emitTelemetry({
              task_id: updated.task_id,
              passport_id: updated.id,
              layer: 'gateway',
              module: 'circuit-breaker',
              event: 'error',
              status: 'error',
              payload: { reason: 'max_tokens_exceeded', used_tokens: updated.used_tokens, max_tokens: updated.max_tokens }
            });
          }
        }

        res.writeHead(204);
        res.end();
        return;
      }

      if (req.method === 'GET' && pathname.startsWith('/api/passports/')) {
        const passportId = decodeURIComponent(pathname.slice('/api/passports/'.length));
        const passport = store.getPassport(passportId);
        if (!passport) return sendJson(res, 404, { error: 'not_found' });
        return sendJson(res, 200, passport);
      }

      if (req.method === 'GET' && pathname.startsWith('/api/console/tasks/') && pathname.endsWith('/trace')) {
        const taskId = decodeURIComponent(pathname.slice('/api/console/tasks/'.length, -'/trace'.length));
        const trace = store.getTaskTrace(taskId);
        if (!trace) return sendJson(res, 404, { error: 'not_found' });
        return sendJson(res, 200, trace);
      }

      if (req.method === 'GET' && pathname === '/api/console/snapshot') {
        return sendJson(res, 200, {
          nodes: getNodesSnapshot(),
          active_tasks: store.listActiveTasks(),
          recent_tasks: store.listRecentTasks(24),
          recent_events: store.getRecentTelemetryEvents(50),
          layer_states: store.getLayerStates()
        });
      }

      if (req.method === 'GET' && pathname === '/api/console/stream') {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
          'X-Accel-Buffering': 'no'
        });
        res.write(`event: snapshot\ndata: ${JSON.stringify({
          nodes: getNodesSnapshot(),
          recent_tasks: store.listRecentTasks(24),
          recent_events: store.getRecentTelemetryEvents(50),
          layer_states: store.getLayerStates()
        })}\n\n`);
        sseClients.add(res);
        const keepaliveTimer = setInterval(() => {
          try {
            res.write(': keepalive\n\n');
          } catch {
            clearInterval(keepaliveTimer);
            sseClients.delete(res);
          }
        }, 15000);
        if (typeof keepaliveTimer.unref === 'function') keepaliveTimer.unref();
        req.on('close', () => {
          clearInterval(keepaliveTimer);
          sseClients.delete(res);
        });
        return;
      }

      sendJson(res, 404, { error: 'not_found' });
    } catch (err) {
      if (err instanceof HttpError) {
        return sendJson(res, err.status, { error: err.code });
      }
      return sendJson(res, 500, { error: 'internal_error' });
    }
  });

  const wss = new WebSocketServer({ noServer: true, maxPayload: 2 * 1024 * 1024 });
  wss.on('error', () => {});

  server.on('upgrade', (req, socket, head) => {
    socket.on('error', () => {});
    try {
      const urlObj = new URL(req.url || '/', 'http://localhost');
      if (urlObj.pathname !== '/ws/node') {
        socket.destroy();
        return;
      }
      const auth = req.headers.authorization || '';
      const bearerToken = auth.startsWith('Bearer ') ? auth.slice(7) : '';
      const nodeId = String(req.headers['x-node-id'] || 'UNKNOWN-NODE');
      const devCheck = store.verifyNodeToken(nodeId, bearerToken);
      const authorized = devCheck.revoked
        ? false
        : (devCheck.registered ? devCheck.ok : (nodeSecret ? bearerToken === nodeSecret : allowInsecureDev));
      if (!authorized) {
        socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
        socket.destroy();
        return;
      }
      wss.handleUpgrade(req, socket, head, (ws) => {
        ws.on('error', () => {});
        wss.emit('connection', ws, req, String(nodeId));
      });
    } catch {
      try { socket.destroy(); } catch {}
    }
  });

  wss.on('connection', (ws, _req, nodeId) => {
    ws.on('error', () => {});
    nodes.set(nodeId, {
      node_id: nodeId,
      active_workers: 0,
      max_workers: 6,
      idle_seconds: 0,
      is_idle_ready: false,
      running_passports: [],
      last_seen: Date.now(),
      online: true,
      ws
    });
    broadcastSse('nodes', { nodes: getNodesSnapshot() });

    ws.on('message', async (raw) => {
      try {
        if (closed) return;
        let msg;
        try {
          msg = JSON.parse(raw.toString('utf8'));
        } catch {
          return;
        }
        if (!msg || typeof msg !== 'object') return;

        if (msg.type === 'node.heartbeat') {
          const prev = nodes.get(nodeId) || {};
          const runningPassports = Array.isArray(msg.running_passports) ? msg.running_passports : [];
          for (const ppId of runningPassports) {
            const pp = store.getPassport(ppId);
            if (pp && pp.node_id === nodeId && pp.status === 'issued') {
              store.updatePassportStatus(ppId, 'active');
            }
          }
          const updated = {
            ...prev,
            node_id: nodeId,
            os: msg.os || prev.os || '',
            work_dir: msg.work_dir || prev.work_dir || '',
            active_workers: typeof msg.active_workers === 'number' ? msg.active_workers : 0,
            max_workers: typeof msg.max_workers === 'number' ? msg.max_workers : 6,
            idle_seconds: typeof msg.idle_seconds === 'number' ? msg.idle_seconds : 0,
            is_idle_ready: Boolean(msg.is_idle_ready),
            running_passports: runningPassports,
            last_seen: Date.now(),
            online: true,
            ws
          };
          nodes.set(nodeId, updated);
          store.upsertNodeHeartbeat(updated);
          broadcastSse('heartbeat', {
            node_id: updated.node_id,
            active_workers: updated.active_workers,
            max_workers: updated.max_workers,
            idle_seconds: updated.idle_seconds,
            is_idle_ready: updated.is_idle_ready,
            last_seen: updated.last_seen
          });
          scheduler.tick().catch(() => {});
          return;
        }

        if (msg.type === 'task.result') {
          const { passport_id, task_id, status, accept_report, pr_url, exit_code, accept_passed, completed_at } = msg;
          if (!isNonEmptyString(passport_id)) return;

          const passport = store.getPassport(passport_id);
          if (!passport || passport.node_id !== nodeId || (task_id && passport.task_id !== task_id)) {
            return;
          }

          const task = store.getTask(passport.task_id);
          if (!task) return;

          // If task is already in a terminal state or passport was already completed, ACK idempotently
          if (task.status === 'done' || task.status === 'failed' || passport.status === 'completed') {
            sendToNode(nodeId, { type: 'task.result.ack', passport_id, task_id: task.id });
            return;
          }

          // If passport was revoked/expired while task was still non-terminal, settle task as failed and ACK
          if (passport.status === 'revoked' || passport.status === 'expired') {
            store.updateTaskStatus(task.id, 'failed', accept_report || `passport_${passport.status}`);
            sendToNode(nodeId, { type: 'task.result.ack', passport_id, task_id: task.id });
            return;
          }

          const effectiveCompletedAt = typeof completed_at === 'number' ? completed_at : Date.now();
          if (effectiveCompletedAt > passport.expires_at) {
            store.completePassportIfActive(passport_id, 'expired');
            store.updateTaskStatus(task.id, 'failed', 'passport_expired');
            sendToNode(nodeId, { type: 'task.result.ack', passport_id, task_id: task.id });
            return;
          }

          const validPr = typeof pr_url === 'string' && /^https:\/\/github\.com\/[^/]+\/[^/]+\/pull\/\d+/.test(pr_url);
          const hasFailureText = typeof accept_report === 'string' && /\b(failed|0 passed|error:)\b/i.test(accept_report);
          const hasAcceptEvidence = accept_passed === true || (!hasFailureText && typeof accept_report === 'string' && /accept\.md|passed|verified|all tests passed/i.test(accept_report));
          const requiresDevEvidence = task.source === 'github_issue' || task.source === 'self_iter';
          const evidenceOk = requiresDevEvidence ? (validPr || hasAcceptEvidence) : Boolean(validPr || hasAcceptEvidence || (!hasFailureText && typeof accept_report === 'string' && accept_report.trim().length > 0));
          const ok = status === 'completed' && exit_code === 0 && evidenceOk;

          const writeMailboxReply = (replyContent) => {
            if (task.source !== 'mailbox' || !task.thread_id) return;
            const inbound = store.db.prepare(
              "SELECT channel FROM mailbox_messages WHERE task_id = ? AND direction = 'inbound' ORDER BY created_at DESC LIMIT 1"
            ).get(task.id);
            store.createMailboxMessage({
              thread_id: task.thread_id,
              direction: 'outbound',
              channel: inbound?.channel || 'chatgpt_mcp',
              sender: 'nera',
              subject: `Re: ${task.title}`,
              content: replyContent || status,
              task_id: task.id
            });
            emitTelemetry({
              task_id: task.id,
              passport_id,
              layer: 'core',
              module: 'mailbox-inbox',
              event: 'completed',
              status: 'idle',
              payload: { thread_id: task.thread_id }
            });
          };

          if (!ok) {
            store.completePassportIfActive(passport_id, 'expired');
            const summary = accept_report || pr_url || 'missing_evidence_or_nonzero_exit';
            store.updateTaskStatus(task.id, 'failed', summary);
            writeMailboxReply(`任务执行失败：${summary}`);
            if (task.external_ref) {
              syncGithubIssueStateLabel(task.external_ref, '状态：待人工介入', fetchImpl).catch(() => {});
            }
            sendToNode(nodeId, { type: 'task.result.ack', passport_id, task_id: task.id });
          } else {
            store.updateTaskStatus(task.id, 'accepting', accept_report || pr_url || '');
            if (task.external_ref) {
              syncGithubIssueStateLabel(task.external_ref, '状态：验收中', fetchImpl).catch(() => {});
            }
            let memOk = true;
            try {
              await withMemoryLock(async () => {
                const logFile = path.join(memoryDir, '.nera-cloud-accept.log');
                fs.appendFileSync(logFile, `${new Date().toISOString()} [${task.id}] ${pr_url || 'done'}\n`);
              }, { memoryDir, callerRole: 'cloud-nera' });
            } catch {
              memOk = false;
            }

            if (closed) return;

            // Re-check monotonic revocation/failure after async memory lock
            const latestPassportAfterMem = store.getPassport(passport_id);
            const latestTaskAfterMem = store.getTask(task.id);
            if (latestPassportAfterMem?.status === 'revoked' || latestTaskAfterMem?.status === 'failed') {
              sendToNode(nodeId, { type: 'task.result.ack', passport_id, task_id: task.id });
              return;
            }

            if (!memOk) {
              store.updateTaskStatus(task.id, 'accepting', 'memory_lock_write_failed');
              return;
            }

            emitTelemetry({
              task_id: task.id,
              passport_id,
              layer: 'core',
              module: 'memory',
              event: 'completed',
              status: 'idle',
              payload: { locked: true }
            });

            if (task.is_long_running === 1) {
              store.completePassportIfActive(passport_id, 'completed');
              store.updateTaskStatus(task.id, 'queued', accept_report || pr_url || '');
              writeMailboxReply(accept_report || pr_url || '已完成本轮执行');
              sendToNode(nodeId, { type: 'task.result.ack', passport_id, task_id: task.id, cleanup: true });
            } else {
              if (task.external_ref && (process.env.GITHUB_TOKEN || process.env.GITHUB_BOT_TOKEN || (process.env.GITHUB_APP_ID && process.env.GITHUB_APP_INSTALLATION_ID))) {
                const closedGh = await closeGithubIssueIfConfigured(task.external_ref, fetchImpl).catch(() => false);
                if (closed) return;
                const latestPp = store.getPassport(passport_id);
                const latestTask = store.getTask(task.id);
                if (latestPp?.status === 'revoked' || latestTask?.status === 'failed') {
                  sendToNode(nodeId, { type: 'task.result.ack', passport_id, task_id: task.id, cleanup: false });
                  return;
                }
                if (!closedGh) {
                  store.updateTaskStatus(task.id, 'accepting', 'github_issue_close_failed');
                  return;
                }
              }
              const doneRes = store.completePassportIfActive(passport_id, 'completed');
              if (doneRes.updated) {
                store.updateTaskStatus(task.id, 'done', accept_report || pr_url || '');
                writeMailboxReply(accept_report || pr_url || '已完成');
              }
              sendToNode(nodeId, { type: 'task.result.ack', passport_id, task_id: task.id, cleanup: true });
            }
          }

          if (closed) return;
          emitTelemetry({
            task_id: task.id,
            passport_id,
            layer: 'protocol',
            module: passport.engine === 'claude-team' ? 'passport-team' : 'passport-p',
            event: 'completed',
            status: 'idle'
          });
          emitTelemetry({
            task_id: task.id,
            passport_id,
            layer: 'execution',
            module: nodeId,
            event: ok ? 'completed' : 'error',
            status: ok ? 'idle' : 'error',
            payload: { pr_url, status }
          });
        }
      } catch {
        // Isolate WS message errors from crashing the server
      }
    });

    ws.on('close', () => {
      const entry = nodes.get(nodeId);
      if (entry && entry.ws === ws) {
        entry.online = false;
        entry.ws = null;
        broadcastSse('nodes', { nodes: getNodesSnapshot() });
      }
    });
  });

  async function start(port = Number(process.env.NERA_CLOUD_PORT || 8787), host = process.env.NERA_CLOUD_HOST || '127.0.0.1') {
    if (!apiToken && !allowInsecureDev) {
      throw new Error('NERA_API_TOKEN is required unless NERA_ALLOW_INSECURE_DEV=1');
    }
    if (totpEnabled && !totpSecret) {
      throw new Error('NERA_TOTP_SECRET is required when NERA_TOTP_ENABLED=1');
    }
    store.pruneOldTelemetryEvents();
    pruneTimer = setInterval(() => {
      try { store.pruneOldTelemetryEvents(); } catch {}
    }, 60 * 60 * 1000);
    if (typeof pruneTimer.unref === 'function') pruneTimer.unref();

    await new Promise((resolve) => server.listen(port, host, resolve));
    scheduler.start();
    const addr = server.address();
    return { port: typeof addr === 'object' ? addr.port : port, host };
  }

  async function stop() {
    closed = true;
    scheduler.stop();
    if (pruneTimer) {
      clearInterval(pruneTimer);
      pruneTimer = null;
    }
    for (const res of sseClients) {
      try { res.end(); } catch {}
    }
    sseClients.clear();
    for (const client of wss.clients) {
      try { client.terminate(); } catch {}
    }
    wss.close();
    if (typeof server.closeAllConnections === 'function') {
      server.closeAllConnections();
    }
    await new Promise((resolve) => server.close(resolve));
    store.close();
  }

  return {
    server,
    wss,
    store,
    scheduler,
    lightWorker,
    mailBridge,
    emitTelemetry,
    getNodesSnapshot,
    sendToNode,
    totpEnabled,
    start,
    stop
  };
}

if (process.argv[1] && path.resolve(fileURLToPath(import.meta.url)) === path.resolve(process.argv[1])) {
  const app = createCloudServer();
  app.start().then(({ host, port }) => {
    console.log(`[nera-cloud] listening on http://${host}:${port}`);
  });
}
