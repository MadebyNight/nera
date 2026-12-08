import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import { NeraStore, REPO_ROOT, DEFAULT_DB_PATH } from './db.mjs';
import { createMailBridge } from './mail-bridge.mjs';
import { createLightWorker } from './light-worker.mjs';
import { createScheduler } from './scheduler.mjs';
import { prepareMailboxTask } from './mailbox-task.mjs';
import { resolveTaskExecution } from './task-capabilities.mjs';
import { repositoryName } from './task-context.mjs';
import { createTaskSettlement, withAbortDeadline } from './task-settlement.mjs';
import { createTaskSupervision } from './task-supervision.mjs';
import { createLongTaskManager } from './long-tasks.mjs';
import { createIssueIngress } from './issue-ingress.mjs';
import { renderTopologyHtml } from './topology-page.mjs';
import { buildAgentJoinPrompt } from './nodes-page.mjs';
import { createGateRunner } from '../nera_gate/runner.mjs';
import { verifyTotpCode, LOGIN_HTML } from '../gateway/totp-gate.mjs';
import { createMagpieProxy } from './magpie-proxy.mjs';
import { createRepoCache, canonicalRepo } from './repo-cache.mjs';
import { createPrCiWatcher } from './pr-ci-watch.mjs';
import { validateRepoQuery, validateRepoPath, SEARCH_BYTES, READ_BYTES, utf8Prefix } from '../local/repo-query.mjs';

const VALID_LAYERS = new Set(['core', 'protocol', 'gateway', 'execution']);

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

  const isSelfIter = repositoryName(repoFull)?.toLowerCase()
    === repositoryName(process.env.NERA_ENGINE_REPO || 'MadebyNight/agent-memory')?.toLowerCase();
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

const STATE_LABELS = ['状态：已完成','状态：待澄清','状态：排队中', '状态：执行中', '状态：验收中', '状态：待人工介入', '状态：已暂停'];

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

export async function getGithubAppInstallationToken(fetchImpl = globalThis.fetch, env = process.env, {
  signal,
  timeoutMs = 10000,
  throwOnTransient = false
} = {}) {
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
    const data = await withAbortDeadline(async (requestSignal) => {
      const res = await fetchImpl(`https://api.github.com/app/installations/${installId}/access_tokens`, {
        method: 'POST',
        signal: requestSignal,
        headers: {
          Authorization: `Bearer ${jwt}`,
          Accept: 'application/vnd.github+json',
          'User-Agent': 'nera-cloud'
        }
      });
      if (!res.ok) {
        if ([408, 425, 429].includes(res.status) || res.status >= 500) {
          throw Object.assign(new Error('GitHub token HTTP ' + res.status), { retryable: true });
        }
        return null;
      }
      return res.json();
    }, {
      signal,
      timeoutMs,
      timeoutCode: 'github_token_timeout'
    });
    if (!data?.token) return '';
    appTokenCache = {
      token: data.token,
      expiresAt: data.expires_at ? Date.parse(data.expires_at) : (Date.now() + 50 * 60 * 1000),
      keyId
    };
    return data.token;
  } catch (error) {
    if (throwOnTransient && (signal?.aborted || error.retryable || error instanceof TypeError || error instanceof SyntaxError)) {
      error.retryable = true;
      throw error;
    }
    return '';
  }
}

export function resolveGithubTokenCandidates(ownerRepo, env = process.env) {
  const owner = String(ownerRepo || '').split('/')[0].toLowerCase();
  const personalOwner = (env.GITHUB_PERSONAL_OWNER || 'madebynight').toLowerCase();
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

async function resolveGithubTokenCandidatesAsync(ownerRepo, fetchImpl = globalThis.fetch, env = process.env, requestOptions = {}) {
  const owner = String(ownerRepo || '').split('/')[0].toLowerCase();
  const personalOwner = (env.GITHUB_PERSONAL_OWNER || 'madebynight').toLowerCase();
  let botToken = env.GITHUB_BOT_TOKEN || '';
  if (owner === personalOwner && !botToken && env.GITHUB_APP_ID && env.GITHUB_APP_INSTALLATION_ID) {
    try { botToken = await getGithubAppInstallationToken(fetchImpl, env, requestOptions); }
    catch (error) { if (!env.GITHUB_TOKEN) throw error; }
  }
  const personalToken = env.GITHUB_TOKEN || '';
  if (owner === personalOwner && botToken) {
    return personalToken && personalToken !== botToken ? [botToken, personalToken] : [botToken];
  }
  return personalToken ? [personalToken] : [];
}

async function resolveWorkingGithubToken(ownerRepo, fetchImpl = globalThis.fetch, env = process.env, requestOptions = {}) {
  const candidates = await resolveGithubTokenCandidatesAsync(ownerRepo, fetchImpl, env, requestOptions);
  if (candidates.length <= 1 || !ownerRepo || !ownerRepo.includes('/')) return candidates[0] || '';
  try {
    const res = await fetchImpl(`https://api.github.com/repos/${ownerRepo}`, {
      method: 'GET',
      signal: requestOptions.signal,
      headers: {
        Authorization: `Bearer ${candidates[0]}`,
        Accept: 'application/vnd.github+json',
        'User-Agent': 'nera-cloud'
      }
    });
    if (res.status === 403 || res.status === 404) return candidates[1];
  } catch {}
  return candidates[0];
}

async function githubFetchWithFallback(url, init, ownerRepo, fetchImpl = globalThis.fetch, requestOptions = {}) {
  const signal = init.signal || requestOptions.signal;
  const tokens = await resolveGithubTokenCandidatesAsync(ownerRepo, fetchImpl, process.env, { ...requestOptions, signal });
  let lastRes = null;
  for (let i = 0; i < tokens.length; i += 1) {
    const headers = {
      ...(init.headers || {}),
      Authorization: `Bearer ${tokens[i]}`,
      Accept: 'application/vnd.github+json',
      'User-Agent': 'nera-cloud',
      'Content-Type': 'application/json'
    };
    const res = await withAbortDeadline(async (requestSignal) => {
      const response = await fetchImpl(url, { ...init, headers, signal: requestSignal });
      // Include body reads in the HTTP deadline; headers alone are not delivery.
      const body = typeof response.text === 'function'
        ? await response.text()
        : JSON.stringify(await response.json());
      return new Response([204, 205, 304].includes(response.status) ? null : body, {
        status: response.status,
        statusText: response.statusText,
        headers: response.headers
      });
    }, { ...requestOptions, signal, timeoutCode: 'github_http_timeout' });
    if (res.ok) return res;
    lastRes = res;
    if (![401, 403, 404].includes(res.status)) return res;
  }
  return lastRes;
}

async function syncGithubIssueStateLabel(externalRef, nextLabel, fetchImpl = globalThis.fetch, requestOptions = {}) {
  if (typeof externalRef !== 'string') return false;
  const match = externalRef.match(/^https:\/\/github\.com\/([^/]+)\/([^/]+)\/issues\/(\d+)/);
  if (!match) return false;
  const [, owner, repo, number] = match;
  const ownerRepo = `${owner}/${repo}`;
  try {
    const issueRes = await githubFetchWithFallback(`https://api.github.com/repos/${owner}/${repo}/issues/${number}`, { method: 'GET' }, ownerRepo, fetchImpl, requestOptions);
    if (!issueRes || !issueRes.ok) return false;
    const issue = await issueRes.json();
    const kept = (issue.labels || [])
      .map((l) => (typeof l === 'string' ? l : l?.name))
      .filter((n) => n && !STATE_LABELS.includes(n) && (!nextLabel?.startsWith('gate:') || (!n.startsWith('gate:') && n !== 'ready-for-dev')));
    if (nextLabel) kept.push(nextLabel);
    const patchRes = await githubFetchWithFallback(`https://api.github.com/repos/${owner}/${repo}/issues/${number}`, {
      method: 'PATCH',
      body: JSON.stringify({ labels: kept })
    }, ownerRepo, fetchImpl, requestOptions);
    return Boolean(patchRes && patchRes.ok);
  } catch {
    return false;
  }
}

function shellValue(value) {
  return "'" + String(value).replaceAll("'", "'\\''") + "'";
}

function isNonEmptyString(val) {
  return typeof val === 'string' && val.trim().length > 0;
}

function isOptionalString(val) {
  return val === undefined || val === null || typeof val === 'string';
}

function validInboxAck(args) {
  return Array.isArray(args?.message_ids) && args.message_ids.length > 0 && args.message_ids.length <= 100
    && args.message_ids.every(isNonEmptyString) && isOptionalString(args.thread_id);
}

export function createCloudServer(options = {}) {
  const store = options.store || new NeraStore(options.dbPath);
  const allowInsecureDev = options.allowInsecureDev ?? (process.env.NERA_ALLOW_INSECURE_DEV === '1');
  const apiToken = options.apiToken ?? process.env.NERA_API_TOKEN ?? '';
  const nodeSecret = options.nodeSecret ?? process.env.NERA_NODE_SECRET ?? apiToken;
  const githubSecret = options.githubSecret ?? process.env.GITHUB_WEBHOOK_SECRET ?? '';
  const memoryDir = options.memoryDir || path.join(REPO_ROOT, 'memory');
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  const githubRequestOptions = { timeoutMs: options.githubTimeoutMs ?? 10000 };
  const autoMergePr = options.prAutoMerge ?? (process.env.NERA_PR_AUTO_MERGE === 'true');
  const ciWatchEnabled = options.ciWatchEnabled ?? (autoMergePr || process.env.NERA_PR_CI_WATCH === 'true' || process.env.NERA_PR_CI_WATCH_ENABLED === 'true');
  const repoDbPath = options.dbPath || (store.dbPath !== ':memory:' && store.dbPath) || process.env.NERA_DB_PATH || DEFAULT_DB_PATH;
  const repoCache = createRepoCache({ cacheDir: options.repoCacheDir || path.join(path.dirname(repoDbPath), 'repo-cache'),
    getToken: async repo => (await resolveGithubTokenCandidatesAsync(repo, fetchImpl, process.env, githubRequestOptions))[0] || '' });

  function acknowledgeInbox({ message_ids, thread_id }) {
    return { acknowledged_ids: store.ackInboxMessages(message_ids, thread_id) };
  }

  const mailBridge = options.mailBridge || createMailBridge(options.mailBridgeOptions);
  const gateRunner = options.gateRunner || createGateRunner({ fetchImpl, mailBridge: options.mailBridge || null, store });
  const sseClients = new Set();
  const nodes = new Map();
  const inspections = new Map();
  const fsQueries = new Map();
  const taskSettlementBus = new Map(); // task_id -> Set<listener>
  const settlementWaits = new Set();
  const desktopNotifications = new Set();
  let supervision;
  let closed = false;
  let pruneTimer = null;

  function notifyDesktop({ id, version, thread_id, subject, status, summary, monitorTaskId = id, kind = 'task' }) {
    if (closed) return;
    const key = JSON.stringify([kind, id, version, status]);
    if (desktopNotifications.has(key)) return;
    desktopNotifications.add(key);
    const monitorUrl = new URL(process.env.NERA_PUBLIC_URL || 'https://nera.example.com/');
    monitorUrl.searchParams.set('task', monitorTaskId || id);
    const message = { type: 'task.notify', payload: {
      task_id: id, thread_id: thread_id || null, subject, status, summary, monitor_url: monitorUrl.toString()
    } };
    let sent = 0;
    for (const node of getNodesSnapshot()) {
      if (!node.online || node.node_type !== 'local' || !['darwin', 'win32'].includes(node.os)) continue;
      try { if (sendToNode(node.node_id, message) !== false) sent++; } catch {}
    }
    if (!sent) desktopNotifications.delete(key);
  }

  function publishTaskSettlement(settled) {
    if (closed) return;
    for (const listener of [...(taskSettlementBus.get(settled.task_id) || [])]) {
      try { listener(settled); } catch {}
    }
    const task = store.getTask(settled.task_id);
    if (task && !['gate_research', 'gate_repair', 'infra_repair', 'nera_decision'].includes(task.source)) {
      try { notifyDesktop({ id: task.id, version: task.version, thread_id: task.thread_id,
        subject: task.title, status: settled.task_status, summary: settled.result_summary }); } catch {}
    }
  }

  function readTaskSettlement(taskId) {
    const task = store.getTask(taskId);
    if (!task || !['done', 'failed', 'cancelled', 'waiting_clarification'].includes(task.status)) return null;
    const row = store.db.prepare(`SELECT r.* FROM task_results r JOIN passports p ON p.id=r.passport_id
      WHERE r.task_id=? AND r.delivered_at IS NOT NULL AND r.outcome<>'superseded'
        AND (p.task_version IS NULL OR p.task_version=?) ORDER BY r.delivered_at DESC,r.rowid DESC LIMIT 1`).get(taskId, task.version);
    const receiptKey = row ? 'result:' + row.passport_id : `cancel:${taskId}:v${task.version}`;
    const outbound = store.db.prepare("SELECT id FROM mailbox_messages WHERE task_id=? AND direction='outbound' AND receipt_key=?").get(taskId, receiptKey);
    if (!row && !outbound) return null;
    return { task_id: taskId, task_status: task.status, result_summary: row?.summary || task.result_summary,
      outbound_message_id: outbound?.id || null,
      artifacts_meta: { pr_url: row?.pr_url || null, evidence: JSON.parse(row?.evidence_json || 'null') } };
  }

  function waitForTaskSettlement(taskId, waitMs, req, res) {
    let resolveSettlement, resolveCancellation;
    const settlementPromise = new Promise(resolve => { resolveSettlement = resolve; });
    const cancellationPromise = new Promise(resolve => { resolveCancellation = resolve; });
    const timeoutController = new AbortController();
    const timeoutPromise = sleep(waitMs, null, { signal: timeoutController.signal }).catch(error => {
      if (timeoutController.signal.aborted) return null;
      throw error;
    });
    const cleanup = () => {
      timeoutController.abort();
      const listeners = taskSettlementBus.get(taskId);
      listeners?.delete(onSettled);
      if (!listeners?.size) taskSettlementBus.delete(taskId);
      settlementWaits.delete(cancel);
      req.off?.('aborted', cancel);
      req.off?.('close', onRequestClose);
      res.off?.('close', cancel);
    };
    const cancel = () => { resolveCancellation(null); cleanup(); };
    const onSettled = value => { resolveSettlement(value); cleanup(); };
    // IncomingMessage also closes after a fully received request body. Only
    // premature request close cancels a still-open response.
    const onRequestClose = () => { if (req.aborted || (!req.complete && !req.readableEnded)) cancel(); };
    const listeners = taskSettlementBus.get(taskId) || new Set();
    listeners.add(onSettled);
    taskSettlementBus.set(taskId, listeners);
    settlementWaits.add(cancel);
    req.on?.('aborted', cancel);
    req.on?.('close', onRequestClose);
    res.on?.('close', cancel);
    const promise = Promise.race([settlementPromise, timeoutPromise, cancellationPromise]).finally(cleanup);
    try {
      if (closed || req.aborted || res.destroyed || res.writableEnded) cancel();
      else {
        const existing = readTaskSettlement(taskId);
        if (existing) onSettled(existing);
      }
    } catch (error) { cancel(); throw error; }
    return { promise, cancel };
  }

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

  function getModelGroupHealth() {
    const groups = ['group/nera-brain', 'group/coding-fast', 'group/coding-heavy', 'group/idle-bg'];
    const cutoff = Date.now() - 3600000;
    const rows = store.db.prepare("SELECT event, status, payload_json, ts FROM telemetry_events WHERE layer='gateway' AND ts>=? ORDER BY rowid DESC LIMIT 200").all(cutoff);
    const stats = Object.fromEntries(groups.map(g => [g, { group: g, status: 'idle', ok_count: 0, error_count: 0, last_error: null, last_provider: null, fallback: false, last_at: null }]));
    for (const r of rows) {
      let p = {};
      try { p = JSON.parse(r.payload_json || '{}'); } catch {}
      const g = p.model_group;
      if (!g || !stats[g]) continue;
      const entry = stats[g];
      if (entry.last_at == null) {
        entry.last_at = r.ts;
        entry.last_provider = p.provider || null;
        entry.fallback = Boolean(p.fallback);
        if (r.event === 'error' || r.status === 'error') entry.last_error = p.error || ('http_' + (p.http_status || 'err'));
      }
      if (r.event === 'completed') entry.ok_count += 1;
      else if (r.event === 'error' || r.status === 'error') entry.error_count += 1;
    }
    for (const entry of Object.values(stats)) {
      if (entry.last_error && entry.ok_count === 0) entry.status = 'down';
      else if (entry.error_count > 0 || entry.fallback) entry.status = 'degraded';
      else if (entry.ok_count > 0) entry.status = 'ok';
    }
    return stats;
  }

  function emitTelemetry(input) {
    if (closed) return null;
    const row = store.insertTelemetryEvent(input);
    if (input.passport_id && Array.isArray(input.payload?.supervision_ids)) {
      for (const id of input.payload.supervision_ids) supervision?.acknowledge(input.passport_id, id, { applied: true });
    }
    broadcastSse('telemetry', {
      ...row,
      layer_states: store.getLayerStates(),
      recent_tasks: store.listRecentTasks(24)
    });
    if (row.layer === 'gateway') {
      broadcastSse('model_health', { model_groups: getModelGroupHealth() });
    }
    if (row.task_id && store.getTask(row.task_id)?.long_task_id) {
      broadcastSse('long_tasks', { long_tasks: longTasks.list() });
    }
    return row;
  }

  async function deliverGithub(task,row,pp,{signal,watchOnly=false,ciFinal=false}={}) {
    const match = String(task.external_ref).match(/^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/issues\/(\d+)\/?$/i);
    if (!match) throw new Error('github_issue_reference_missing');
    const [,repo,number]=match;
    const url='https://api.github.com/repos/'+repo+'/issues/'+number;
    const assertCurrent = () => {
      signal?.throwIfAborted();
      const current = store.getTask(task.id);
      const result = store.db.prepare('SELECT outcome FROM task_results WHERE passport_id=?').get(pp.id);
      if (!current || current.version !== task.version || current.status === 'cancelled'
        || (!ciFinal && result?.outcome !== row.outcome)
        || (ciFinal && result && result.outcome !== 'done')
        || (!ciFinal && row.outcome === 'done' && store.getPassport(pp.id)?.status === 'revoked')) {
        throw new Error('github_delivery_superseded');
      }
    };
    const currentFetch = (target, init) => { assertCurrent(); return fetchImpl(target, init); };
    const request=async (target,init={})=>{
      assertCurrent();
      const response=await githubFetchWithFallback(target,{...init,signal},repo,currentFetch,githubRequestOptions);
      assertCurrent();
      if (!response?.ok) throw new Error('github_delivery_failed_'+(response?.status||'no_credentials'));
      return response;
    };
    // A structured local review and a matching GitHub object are both part of a development delivery.
    if (row.outcome==='done' && pp.node_id!=='cloud') {
      const pr=String(row.pr_url||'').match(/^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)\/?$/i);
      const evidence=JSON.parse(row.evidence_json || '{}');
      const response=pr && await githubFetchWithFallback('https://api.github.com/repos/'+pr[1]+'/pulls/'+pr[2],{method:'GET',signal},pr[1],currentFetch,githubRequestOptions);
      assertCurrent();
      if (!response || (!response.ok && response.status!==404)) throw new Error('github_pr_verification_unavailable');
      const posted=response.ok && await response.json();
      const headMatches = ciFinal && (posted?.merged || posted?.merged_at)
        ? true
        : (evidence?.commit && posted?.head?.sha?.toLowerCase()===evidence.commit.toLowerCase());
      if (!posted || !headMatches
        || posted.base?.repo?.full_name?.toLowerCase()!==pr[1].toLowerCase() || (pp.base_branch && posted.base?.ref!==pp.base_branch)) {
        assertCurrent();
        store.db.prepare("UPDATE task_results SET outcome='waiting_clarification',summary=? WHERE passport_id=? AND delivered_at IS NULL")
          .run('GitHub PR 的仓库、基准分支或实际提交与独立验收不一致，待复核。',pp.id);
        store.updateTaskStatus(task.id,'waiting_clarification','GitHub PR 与独立验收不一致');
        return;
      }
    }
    if (watchOnly) return;
    const marker='<!-- nera-result:'+row.passport_id+(ciFinal?':ci:'+task.version+':'+row.outcome:'')+' -->';
    let commentsUrl=url+'/comments?per_page=100', posted=false;
    while (commentsUrl && !posted) {
      signal?.throwIfAborted();
      const res=await request(commentsUrl);
      const items=await res.json();
      posted=Array.isArray(items) && items.some(c=>String(c.body).includes(marker));
      commentsUrl=res.headers?.get?.('link')?.match(/<([^>]+)>;\s*rel="next"/)?.[1] || null;
    }
    if (!posted) await request(url+'/comments',{method:'POST',body:JSON.stringify({body:[marker,'Nera · '+row.outcome,row.summary,row.pr_url].filter(Boolean).join('\n\n')})});
    const issue=await (await request(url)).json();
    const labels=(issue.labels||[]).map(l=>typeof l==='string'?l:l.name).filter(l=>!STATE_LABELS.includes(l));
    const isLong = Boolean(task.is_long_running || task.long_task_id);
    const next=row.outcome==='done' ? (isLong?'状态：排队中':'状态：已完成') : (row.outcome==='waiting_clarification'?'状态：待澄清':'状态：待人工介入');
    await request(url,{method:'PATCH',body:JSON.stringify({labels:[...labels,next],...(row.outcome==='done' && !isLong?{state:'closed'}:{})})});
  }
  const allowNoCiRepos = options.allowNoCiRepos || String(process.env.NERA_ALLOW_NO_CI_REPOS || '').split(',').map(s => s.trim()).filter(Boolean);
  const prCiWatcher = ciWatchEnabled ? createPrCiWatcher({ store, autoMerge: autoMergePr,
    allowNoCi: options.allowNoCi === true, allowNoCiRepos, noCiGraceMs: options.noCiGraceMs,
    decideCiAction: options.decideCiAction, fetchImpl, magpieUrl: options.magpieUrl, magpieKey: options.magpieKey,
    decisionTimeoutMs: options.ciDecisionTimeoutMs,
    pollMs: options.ciPollMs, stopped: () => closed,
    request: (url, init, repo) => githubFetchWithFallback(url, init, repo, fetchImpl, githubRequestOptions),
    notifyTask: task => notifyDesktop({ id: task.id, version: task.version, thread_id: task.thread_id,
      subject: task.title, status: task.status, summary: task.result_summary, kind: 'ci:' + task.result_summary }),
    schedule: () => queueMicrotask(() => { if (!closed) scheduler.tick().catch(() => {}); }),
    settleGithub: async (task, status, summary, watch, { signal }) => {
      const result = store.db.prepare('SELECT * FROM task_results WHERE passport_id=?').get(watch.passport_id)
        || store.db.prepare("SELECT * FROM task_results WHERE task_id=? AND pr_url IS NOT NULL ORDER BY rowid DESC LIMIT 1").get(task.id);
      const pp = store.getPassport(result?.passport_id || watch.passport_id);
      await deliverGithub(task, { ...result, passport_id: pp?.id || watch.passport_id, pr_url: result?.pr_url || watch.pr_url, outcome: status, summary }, pp, { signal, ciFinal: true });
    }
  }) : null;
  const settlement=createTaskSettlement({store,memoryDir,sendToNode,emitTelemetry,deliverGithub,mailBridge,stopped:()=>closed,onSettled:publishTaskSettlement,
    getNodes: getNodesSnapshot, schedule: () => queueMicrotask(() => { if (!closed) scheduler.tick().catch(() => {}); }),
    decideExecutionRecovery: options.decideExecutionRecovery, fetchImpl, magpieUrl: options.magpieUrl, magpieKey: options.magpieKey,
    recoveryTimeoutMs: options.recoveryTimeoutMs, repairCooldownMs: options.repairCooldownMs,
    onResearchSettled: (task, result) => task.source === 'gate_repair'
      ? issueIngress.repairSettled(task, result)
      : issueIngress.researchSettled(task, result),
    watchPr: prCiWatcher ? async (task, row, pp, opts) => {
      await deliverGithub(task, row, pp, { ...opts, watchOnly: true });
      if (store.db.prepare('SELECT outcome FROM task_results WHERE passport_id=?').get(pp.id)?.outcome === 'done') prCiWatcher.start(task, row, pp);
    } : null,
    retryMs:options.deliveryRetryMs, longIntervalMs:options.longIntervalMs, deliveryTimeoutMs:options.deliveryTimeoutMs});
  const lightWorker = options.lightWorker || createLightWorker({
    settlement, fetchImpl, retryMs:options.deliveryRetryMs,
    requestTimeoutMs:options.lightRequestTimeoutMs, maxRetries:options.lightMaxRetries,
    store,
    mailBridge,
    emitTelemetry,
    getGithubToken: async (ownerRepo, requestOptions = {}) => (await resolveGithubTokenCandidatesAsync(ownerRepo, fetchImpl, process.env, { ...githubRequestOptions, throwOnTransient: true, ...requestOptions }))[0] || '',
    handler: options.lightWorkerHandler
  });
  const previousRevocationHandler = store.onPassportsRevoked;
  store.onPassportsRevoked = passports => {
    try { previousRevocationHandler?.(passports); } catch {}
    for (const pp of passports) {
      lightWorker.abort?.(pp.id, 'passport_superseded');
      sendToNode(pp.node_id, { type: 'task.abort', passport_id: pp.id, task_id: pp.task_id, reason: 'passport_superseded' });
    }
  };

  function sendToNode(nodeId, message) {
    if (message.type === 'task.result.ack' || message.type === 'task.abort') broadcastSse('nodes', { nodes: getNodesSnapshot() });
    const entry = nodes.get(nodeId);
    if (!entry || !entry.ws || entry.ws.readyState !== 1) {
      return false;
    }
    entry.ws.send(JSON.stringify(message));
    return true;
  }

  // Optional local lookup is pinned to the authenticated socket, never a node
  // named in the result payload. Replacement/disconnect/stop reject all waits.
  function queryLocalRepo(nodeId, operation, args) {
    const entry = nodes.get(nodeId);
    const registered = store.listRegisteredNodes().find(n => n.node_id === nodeId);
    if (!entry?.online || entry.ws?.readyState !== 1 || entry.node_type !== 'local' || registered?.node_type !== 'local'
      || Date.now() - entry.last_seen > 30000
      || !registered || !store.db.prepare('SELECT token_hash FROM nodes WHERE node_id=? AND revoked_at IS NULL').get(nodeId)?.token_hash)
      throw new Error('local_node_unavailable');
    return new Promise((resolve, reject) => {
      const requestId = crypto.randomUUID();
      const finish = (error, result) => {
        clearTimeout(timer); fsQueries.delete(requestId);
        if (error) reject(new Error(error)); else resolve(result);
      };
      const timer = setTimeout(() => finish('fs_query_timeout'), options.fsQueryTimeoutMs ?? 8000);
      fsQueries.set(requestId, { nodeId, ws: entry.ws, operation, finish });
      try {
        if (!sendToNode(nodeId, { type: 'rpc.fs_query', request_id: requestId, operation, args })) finish('local_node_unavailable');
      } catch { finish('local_node_unavailable'); }
    });
  }

  async function readRepo(operation, input) {
    const args = validateRepoQuery(operation, { ...input, target_repo: canonicalRepo(input.target_repo) });
    const timeoutMs = Number.isFinite(Number(options.repoQueryTimeoutMs)) ? Math.max(1, Number(options.repoQueryTimeoutMs)) : 8000;
    const queryWork = args.node_id ? queryLocalRepo(args.node_id, operation, args) : repoCache.query(operation, args);
    let timer;
    const result = await Promise.race([
      queryWork,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(Object.assign(new Error('repo_query_timeout'), { code: 'repo_query_timeout' })), timeoutMs);
      })
    ]).finally(() => clearTimeout(timer));
    if (!result || !/^[a-f0-9]{40,64}$/i.test(result.commit_sha || '')) throw new Error('invalid_fs_result');
    if (operation === 'repo_read') {
      if (result.path !== args.path || typeof result.content !== 'string' || result.content.split('\n').length > 400)
        throw new Error('invalid_fs_result');
    } else {
      if (!Array.isArray(result.matches) || result.matches.length > args.max_results) throw new Error('invalid_fs_result');
      for (const match of result.matches) {
        validateRepoPath(match.path);
        if (!Number.isInteger(match.line) || match.line < 1 || typeof match.text !== 'string') throw new Error('invalid_fs_result');
      }
    }
    const cap = operation === 'repo_read' ? READ_BYTES : SEARCH_BYTES;
    if (Buffer.byteLength(JSON.stringify(result)) > cap) throw new Error('fs_result_too_large');
    return result;
  }

  function inspectPassport(passport, signal) {
    if (passport.node_id === 'cloud') return Promise.resolve(lightWorker.inspect?.(passport.id) || { state: 'unavailable' });
    return new Promise(resolve => {
      const requestId = crypto.randomUUID();
      const finish = value => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', aborted);
        inspections.delete(requestId);
        resolve(value);
      };
      const aborted = () => finish({ state: 'unavailable' });
      const timer = setTimeout(() => finish({ state: 'unavailable' }), options.supervisionInspectTimeoutMs ?? 4000);
      inspections.set(requestId, { passport, finish });
      if (signal?.aborted) { aborted(); return; }
      signal?.addEventListener('abort', aborted, { once: true });
      if (!sendToNode(passport.node_id, { type: 'task.inspect', request_id: requestId,
        task_id: passport.task_id, passport_id: passport.id })) finish({ state: 'unavailable' });
    });
  }

  supervision = createTaskSupervision({
    store, emitTelemetry, fetchImpl, review: options.supervisionReview,
    reviewTimeoutMs: options.supervisionReviewTimeoutMs,
    inspect: options.supervisionInspect || inspectPassport,
    sendGuidance: (passport, feedback) => {
      if (passport.node_id === 'cloud') {
        const receipt = lightWorker.supervise?.(passport.id, feedback);
        if (receipt) queueMicrotask(() => { if (!closed) supervision.acknowledge(passport.id, feedback.id, receipt); });
        return Boolean(receipt?.queued);
      }
      return sendToNode(passport.node_id, {
        type: 'task.supervise', task_id: passport.task_id, passport_id: passport.id,
        review_id: feedback.id, action: feedback.action, instruction: feedback.instruction
      });
    }
  });

  function getNodesSnapshot() {
    const registered = new Map(store.listRegisteredNodes().map(node => [node.node_id, node]));
    const ids = new Set([...registered.keys(), ...nodes.keys()]);
    return Array.from(ids, nodeId => {
      const { ws: _ws, ...live } = nodes.get(nodeId) || {};
      const saved = registered.get(nodeId) || {};
      const online = Boolean(live.online && Date.now() - (live.last_seen || 0) <= 30000);
      if (!online && saved.status === 'pending' && saved.last_seen == null) return null;
      const reservations = store.db.prepare("SELECT id FROM passports WHERE node_id=? AND status IN ('issued','active')")
        .all(nodeId).map(passport=>passport.id);
      const reported = live.running_passports?.filter(id=>{
        const passport=store.getPassport(id);
        return !passport || ['issued','active'].includes(passport.status);
      });
      const occupiedWorkers = Array.isArray(reported)
        ? new Set([...reservations,...reported]).size
        : Math.max(live.active_workers || 0,reservations.length);
      const weight = saved.weight ?? 5;
      return { ...saved, ...live, node_id: nodeId, online, weight,
        configured_max_workers: saved.configured_max_workers ?? null,
        reported_max_workers: live.reported_max_workers ?? saved.max_workers ?? null,
        max_workers_pending: Boolean(live.online && saved.configured_max_workers != null && live.reported_max_workers !== saved.configured_max_workers),
        dispatch_max_workers: Math.min(saved.configured_max_workers ?? live.max_workers ?? saved.max_workers ?? 6, live.reported_max_workers ?? saved.max_workers ?? live.max_workers ?? 6),
        max_workers: saved.configured_max_workers ?? live.max_workers ?? saved.max_workers ?? 6,
        active_workers: occupiedWorkers, occupied_workers: occupiedWorkers, effective_weight: weight - occupiedWorkers };
    }).filter(Boolean);
  }

  const longTasks = createLongTaskManager({ store, emitTelemetry, fetchImpl,
    notifyTask: parent => notifyDesktop({ id: parent.id, version: parent.version, thread_id: parent.thread_id,
      subject: parent.title, status: parent.state, summary: parent.last_error || parent.progress,
      monitorTaskId: parent.current_task_id, kind: 'long_task' }),
    onChange: () => { if (!closed) broadcastSse('long_tasks', { long_tasks: longTasks.list() }); },
    review: options.longTaskReview, nowFn: options.longTaskNowFn,
    reviewTimeoutMs: options.longTaskReviewTimeoutMs, retryMs: options.longTaskRetryMs,
    abortWork: (passport, reason) => { lightWorker.abort?.(passport.id, reason); sendToNode(passport.node_id, { type: 'task.abort', passport_id: passport.id, reason }); }
  });

  function manageLongTask(id, action, args) {
    const parent = longTasks.manage(id, action, args);
    const task = action === 'stop' && parent.current_task_id ? store.getTask(parent.current_task_id) : null;
    if (task?.status === 'cancelled') publishTaskSettlement({
      task_id: task.id, task_status: task.status, result_summary: task.result_summary,
      outbound_message_id: null, artifacts_meta: { pr_url: null, evidence: null }
    });
    return parent;
  }

  const scheduler = createScheduler({
    store,
    lightWorker,
    getNodes: getNodesSnapshot,
    sendToNode,
    getGithubToken: async (ownerRepo, requestOptions = {}) => resolveWorkingGithubToken(ownerRepo, fetchImpl, process.env, { ...githubRequestOptions, ...requestOptions }),
    emitTelemetry,
    maintain:async()=>{supervision.tick(); await settlement.tick(); longTasks.tick(); issueIngress.tick(); prCiWatcher?.tick();},
    onTaskDispatched: (task) => {
      broadcastSse('nodes', { nodes: getNodesSnapshot() });
      if (task.external_ref) {
        syncGithubIssueStateLabel(task.external_ref, '状态：执行中', fetchImpl, githubRequestOptions).catch(() => {});
      }
    },
    intervalMs: options.schedulerIntervalMs ?? 5000
  });

  const issueIngress=createIssueIngress({store,gateRunner,parseMeta:parseIssueMeta,emitTelemetry,stopped:()=>closed,longTasks,
    maxRepairAttempts: options.gateRepairAttempts ?? Number(process.env.NERA_GATE_REPAIR_ATTEMPTS ?? 2),
    onPrEvent: (event,payload) => prCiWatcher?.handle(event,payload),
    notifyTask: task => notifyDesktop({id:task.id,version:task.version,subject:task.title,status:task.status,summary:task.result_summary,kind:'gate'}),
    configuredRepo:process.env.NERA_TASKS_REPO || 'MadebyNight/nera-tasks',gatePollMs:options.gatePollMs,
    abortWork:pp=>{lightWorker.abort?.(pp.id,'issue_closed');sendToNode(pp.node_id,{type:'task.abort',passport_id:pp.id,reason:'issue_closed'});},
    fetchIssue: async (repo, number) => {
      const r = await githubFetchWithFallback(`https://api.github.com/repos/${repo}/issues/${number}`, {}, repo, fetchImpl, githubRequestOptions);
      if (!r?.ok) throw new Error('github_issue_fetch_' + (r?.status || 'unavailable'));
      return r.json();
    },
    schedule:()=>queueMicrotask(()=>{if(!closed)scheduler.tick().catch(()=>{});}),syncLabel:(ref,label)=>syncGithubIssueStateLabel(ref,label,fetchImpl,githubRequestOptions)});

  const totpSecret = options.totpSecret ?? process.env.NERA_TOTP_SECRET ?? '';
  const sessionSecret = options.sessionSecret ?? process.env.NERA_SESSION_SECRET ?? crypto.randomBytes(32).toString('hex');
  const cookieTtlMs = 4 * 60 * 60 * 1000;
  const totpFailures = new Map();
  const magpieProxy = createMagpieProxy({
    magpieWebUrl: options.magpieWebUrl,
    magpieWebKey: options.magpieWebKey
  });

  function issue2faCookieHeader() {
    const exp = Date.now() + cookieTtlMs;
    const sig = crypto.createHmac('sha256', sessionSecret).update(String(exp)).digest('hex');
    const token = encodeURIComponent(`${exp}.${sig}`);
    const secureAttr = process.env.NERA_INSECURE_COOKIE === '1' ? '' : '; Secure';
    return `nera_2fa=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${Math.floor(cookieTtlMs / 1000)}${secureAttr}`;
  }

  function verify2faCookie(cookieHeader) {
    if (!totpSecret) return allowInsecureDev;
    if (!cookieHeader) return false;
    const match = cookieHeader.match(/(?:^|;\s*)nera_2fa=([^;]+)/);
    if (!match) return false;
    let expStr, sig;
    try { [expStr, sig] = decodeURIComponent(match[1]).split('.'); }
    catch { return false; }
    if (!expStr || !sig) return false;
    const exp = Number(expStr);
    if (!Number.isFinite(exp) || exp <= Date.now()) return false;
    const expected = crypto.createHmac('sha256', sessionSecret).update(expStr).digest('hex');
    const a = Buffer.from(sig);
    const b = Buffer.from(expected);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  }

  function checkBearer(req, urlObj) {
    if (pathnameAllowCookie(urlObj.pathname) && verify2faCookie(req.headers.cookie)) {
      return true;
    }
    if (!apiToken) return allowInsecureDev;
    const auth = req.headers.authorization || '';
    if (auth === `Bearer ${apiToken}`) return true;
    if (urlObj.searchParams.get('token') === apiToken) return true;
    return false;
  }

  function pathnameAllowCookie(p) {
    return p.startsWith('/api/console/') || p === '/api/nodes' || p.startsWith('/api/nodes/') || p.startsWith('/api/tasks/');
  }

  function monitorDestination(url) {
    if (url.pathname === '/nodes' || url.pathname === '/devices' || url.searchParams.get('view') === 'devices') return '/devices';
    if (url.pathname === '/gateway' || url.searchParams.get('view') === 'gateway') return '/gateway';
    const taskId = url.searchParams.get('task');
    return taskId ? '/?task=' + encodeURIComponent(taskId) : '/';
  }

  function renderMonitorPage(view) {
    const data = {
      activeTasks: store.listActiveTasks(),
      recentTasks: store.listRecentTasks(24),
      layerStates: store.getLayerStates(),
      recentEvents: store.getRecentTelemetryEvents(50),
      longTasks: longTasks.list()
    };
    return renderTopologyHtml({ ...data, view, nodes: getNodesSnapshot() });
  }

  function sendHtml(req, res, status, html) {
    const acceptEnc = String(req.headers['accept-encoding'] || '');
    if (/\bgzip\b/i.test(acceptEnc)) {
      const gz = zlib.gzipSync(Buffer.from(html, 'utf8'));
      res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Encoding': 'gzip', Vary: 'Accept-Encoding' });
      res.end(gz);
      return;
    }
    res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(html);
  }

  function buildDispatchReceipt(task) {
    const freshTask = store.getTask(task.id) || task;
    const passport = store.db.prepare(
      'SELECT * FROM passports WHERE task_id = ? ORDER BY issued_at DESC LIMIT 1'
    ).get(task.id) || null;
    const assignedNode = passport?.node_id || (['auto','local'].includes(freshTask.target_node) ? 'pending-local-node' : freshTask.target_node);
    const assignedEngine = passport?.engine || (freshTask.target_node === 'cloud' ? 'cloud-light' : (freshTask.priority === 0 ? 'claude-team' : 'claude-p'));
    const modelGroup = passport?.model_group || (freshTask.target_node === 'cloud' ? 'group/nera-brain' : 'group/coding-fast');
    const estimatedMinutes = passport ? (assignedEngine === 'cloud-light' ? 1 : (assignedEngine === 'claude-team' ? 10 : 3)) : null;
    const monitorUrl = new URL(process.env.NERA_PUBLIC_URL || 'https://nera.example.com/');
    monitorUrl.searchParams.set('task', freshTask.id);
    const publicUrl = monitorUrl.toString();
    const statusText = passport
      ? `已签发 Passport（${passport.id}），任务已派发至节点 ${assignedNode}（Agent/引擎：${assignedEngine}，模型组：${modelGroup}）。`
      : `任务已入队等待节点 ${assignedNode} 接单（预计引擎：${assignedEngine}）。`;
    const nextCheckHint = !passport ? `当前等待可用节点，尚无完成时间。可按线程 ${freshTask.thread_id} 查询。 ${publicUrl}` : `预计约 ${estimatedMinutes} 分钟内完成，请在约 ${estimatedMinutes} 分钟后调用 check_nera_inbox(thread_id="${freshTask.thread_id}") 查看完整执行回执。请提醒用户在浏览器中打开实时监控台 ${publicUrl} ，即可直观查看当前任务的节点激活情况与全链路流转状态。`;

    return {
      task_id: freshTask.id,
      thread_id: freshTask.thread_id,
      status: freshTask.status,
      assigned_node: assignedNode,
      assigned_agent: assignedEngine,
      model_group: modelGroup,
      workspace_mode: passport?.workspace_mode || resolveTaskExecution(freshTask, { store }).workspace_mode,
      target_repo: freshTask.target_repo || null,
      base_branch: passport?.base_branch || freshTask.base_branch || null,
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

      if (req.method === 'GET' && pathname.startsWith('/assets/icons/')) {
        const name = pathname.slice('/assets/icons/'.length);
        const iconTypes = {
          'claude.svg': 'image/svg+xml; charset=utf-8',
          'codex.svg': 'image/svg+xml; charset=utf-8',
          'opencode.svg': 'image/svg+xml; charset=utf-8',
          'vibe.svg': 'image/svg+xml; charset=utf-8',
          'antigravity.png': 'image/png',
          'orca.png': 'image/png',
          'multica.png': 'image/png'
        };
        const contentType = iconTypes[name];
        if (!contentType) return sendJson(res, 404, { error: 'not_found' });
        try {
          const data = fs.readFileSync(path.join(REPO_ROOT, 'cloud', 'assets', 'icons', name));
          res.writeHead(200, { 'Content-Type': contentType, 'Cache-Control': 'public, max-age=86400' });
          res.end(data);
        } catch {
          return sendJson(res, 404, { error: 'not_found' });
        }
        return;
      }

      if (req.method === 'GET' && pathname.startsWith('/nera-node/')) {
        const name = pathname.slice('/nera-node/'.length);
        const files = ['watchdog.mjs', 'device-control.mjs', 'daemon.mjs', 'idle-detector.mjs', 'runner.mjs', 'claude-hooks.mjs', 'repo-query.mjs', 'task-artifacts.mjs'];
        if (name === 'manifest.json') {
          const sha256 = Object.fromEntries(files.map(file => [file, crypto.createHash('sha256')
            .update(fs.readFileSync(path.join(REPO_ROOT, 'local', file))).digest('hex')]));
          return sendJson(res, 200, { sha256 });
        }
        if (!files.includes(name)) return sendJson(res, 404, { error: 'not_found' });
        const body = fs.readFileSync(path.join(REPO_ROOT, 'local', name), 'utf8');
        res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
        res.end(body);
        return;
      }

      if (req.method === 'POST' && pathname === '/_nera_auth/login') {
        const raw = (await readBody(req)).toString('utf8');
        const fields = new URLSearchParams(raw);
        const code = fields.get('code') || '';
        const target = monitorDestination(new URL('/?' + (fields.get('destination') || ''), 'http://localhost'));
        const loginOptions = { product: 'Nera 监控台', destination: target.split('?')[1] || (target === '/devices' ? 'view=devices' : (target === '/gateway' ? 'view=gateway' : '')) };
        const ip = req.headers['x-forwarded-for']?.split(',')[0]?.trim() || req.socket.remoteAddress || 'unknown';
        const state = totpFailures.get(ip) || { count: 0, lockedUntil: 0 };
        if (state.lockedUntil > Date.now()) {
          sendHtml(req, res, 429, LOGIN_HTML('尝试次数过多，请 5 分钟后再试', loginOptions));
          return;
        }
        if (totpSecret && verifyTotpCode(totpSecret, code)) {
          totpFailures.delete(ip);
          const cookieHeader = issue2faCookieHeader();
          if (req.headers['x-nera-inline'] === '1') {
            const nextView = target === '/devices' ? 'devices' : (target === '/gateway' ? 'gateway' : 'tasks');
            res.setHeader('Set-Cookie', cookieHeader);
            res.setHeader('X-Nera-Target', target);
            sendHtml(req, res, 200, renderMonitorPage(nextView));
            return;
          }
          res.writeHead(302, {
            'Set-Cookie': cookieHeader,
            Location: target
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
        sendHtml(req, res, 401, LOGIN_HTML('验证码无效或已过期', loginOptions));
        return;
      }

      if (pathname === '/_magpie' || pathname.startsWith('/_magpie/')) {
        if (!checkBearer(req, urlObj) && !verify2faCookie(req.headers.cookie)) {
          return sendJson(res, 401, { error: 'unauthorized' });
        }
        await magpieProxy.proxyHttp(req, res, urlObj);
        return;
      }

      if (req.method === 'GET' && pathname === '/nodes') {
        res.writeHead(302, { Location: '/?view=devices', 'Cache-Control': 'no-store' });
        res.end();
        return;
      }

      if (req.method === 'GET' && (pathname === '/' || pathname === '/tasks' || pathname === '/devices' || pathname === '/gateway')) {
        const view = (pathname === '/devices' || urlObj.searchParams.get('view') === 'devices')
          ? 'devices'
          : ((pathname === '/gateway' || urlObj.searchParams.get('view') === 'gateway') ? 'gateway' : 'tasks');
        const queryToken = urlObj.searchParams.get('token');
        if (apiToken && queryToken === apiToken && !verify2faCookie(req.headers.cookie)) {
          const cleanUrl = new URL(urlObj.toString());
          cleanUrl.searchParams.delete('token');
          const location = cleanUrl.pathname + (cleanUrl.search || '');
          res.writeHead(302, {
            'Set-Cookie': issue2faCookieHeader(),
            Location: location,
            'Cache-Control': 'no-store'
          });
          res.end();
          return;
        }
        if (!checkBearer(req, urlObj) && !verify2faCookie(req.headers.cookie)) {
          const dest = monitorDestination(urlObj);
          const destination = dest.includes('?') ? dest.split('?')[1] : (view === 'devices' ? 'view=devices' : (view === 'gateway' ? 'view=gateway' : ''));
          sendHtml(req, res, 401, LOGIN_HTML('', { product: 'Nera 监控台', destination }));
          return;
        }
        sendHtml(req, res, 200, renderMonitorPage(view));
        return;
      }

      if (req.method === 'GET' && pathname === '/api/nodes') {
        if (!checkBearer(req, urlObj)) return sendJson(res, 401, { error: 'unauthorized' });
        return sendJson(res, 200, { nodes: getNodesSnapshot() });
      }

      if (req.method === 'POST' && pathname === '/api/nodes/provision') {
        if (!checkBearer(req, urlObj)) return sendJson(res, 401, { error: 'unauthorized' });
        const body = JSON.parse((await readBody(req)).toString('utf8') || '{}');
        const nodeId = isNonEmptyString(body.node_id) ? body.node_id.trim() : `NODE-${crypto.randomBytes(2).toString('hex').toUpperCase()}`;
        const osName = isNonEmptyString(body.os) ? body.os.trim() : 'win32';
        const workDir = isNonEmptyString(body.work_dir) ? body.work_dir.trim() : '';
        let prov;
        try { prov=store.registerNodeToken({node_id:nodeId,os:osName,work_dir:workDir}); }
        catch (error) { if (error.code==='node_already_registered') return sendJson(res,409,{error:error.code,node_id:nodeId}); throw error; }
        const publicBase = process.env.NERA_PUBLIC_URL?.replace(/\/$/, '') || `https://${req.headers.host || 'nera.example.com'}`;
        const wsBase = publicBase.replace(/^http/, 'ws') + '/ws/node';

        const magpieHost = process.env.NERA_PUBLIC_MAGPIE_URL?.replace(/\/$/, '') || publicBase;
        const magpieKey = process.env.MAGPIE_CLIENT_KEY || '';

        const batContent = [
          '@echo off',
          'chcp 65001 >nul',
          `set "NERA_BASE_URL=${publicBase}"`,
          `set "NERA_CLOUD_WS_URL=${wsBase}"`,
          `set "NERA_NODE_ID=${prov.node_id}"`,
          `set "NERA_NODE_SECRET=${prov.token}"`,
          `set "MAGPIE_HOST=${magpieHost}"`,
          `set "MAGPIE_CLIENT_KEY=${magpieKey}"`,
          workDir ? `set "NERA_WORKDIR=${workDir.replaceAll('%', '%%')}"` : 'for /f "usebackq delims=" %%I in (`powershell -NoProfile -STA -Command "Add-Type -AssemblyName System.Windows.Forms; $d = New-Object System.Windows.Forms.FolderBrowserDialog; $d.Description = \'Select Nera workspace folder\'; if ($d.ShowDialog() -eq \'OK\') { $d.SelectedPath }"`) do set "NERA_WORKDIR=%%I"',
          'if "%NERA_WORKDIR%"=="" (echo Cancelled: no folder selected. & pause & exit /b 1)',
          'echo Selected workspace: %NERA_WORKDIR%',
          'powershell -NoProfile -STA -ExecutionPolicy Bypass -Command "[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12; irm \'%NERA_BASE_URL%/install.ps1\' | iex"',
          'if errorlevel 1 (echo. & echo [ERROR] Installation failed. Please check Node.js and network access. & pause & exit /b 1)',
          'timeout /t 2 >nul'
        ].join('\r\n');

        const commandContent = [
          '#!/usr/bin/env bash',
          'set -euo pipefail',
          `export NERA_BASE_URL="${publicBase}"`,
          `export NERA_CLOUD_WS_URL="${wsBase}"`,
          `export NERA_NODE_ID="${prov.node_id}"`,
          `export NERA_NODE_SECRET="${prov.token}"`,
          `export MAGPIE_HOST="${magpieHost}"`,
          `export MAGPIE_CLIENT_KEY="${magpieKey}"`,
          ...(workDir ? [`export NERA_WORKDIR=${shellValue(workDir)}`] : [
            "WORKDIR=$(osascript -e 'POSIX path of (choose folder with prompt \"请选择 Nera 工作目录文件夹\")' 2>/dev/null || true)",
            'if [[ -z "$WORKDIR" ]]; then echo "未选择文件夹，已取消"; exit 1; fi',
            'export NERA_WORKDIR="${WORKDIR%/}"'
          ]),
          'echo "已选择工作目录: $NERA_WORKDIR"',
          'curl -fsSL "$NERA_BASE_URL/install.sh" | bash'
        ].join('\n');

        const settings = { NERA_BASE_URL: publicBase, NERA_NODE_ID: prov.node_id, NERA_NODE_SECRET: prov.token, NERA_CLOUD_WS_URL: wsBase };
        if (magpieKey) Object.assign(settings, { MAGPIE_HOST: magpieHost, MAGPIE_CLIENT_KEY: magpieKey });
        if (workDir) settings.NERA_WORKDIR = workDir;
        const assignments = Object.entries(settings).map(([key, value]) => `${key}=${shellValue(value)}`).join(' ');
        const bashCommand = `curl -fsSL ${shellValue(publicBase + '/install.sh')} | ${assignments} bash`;

        const agentPrompt = buildAgentJoinPrompt({
          osName,
          nodeId: prov.node_id,
          token: prov.token,
          publicBase,
          wsBase,
          magpieHost,
          magpieKey,
          workDir,
          bashCommand
        });

        return sendJson(res, 200, {
          node_id: prov.node_id,
          os: osName,
          bat_content: batContent,
          command_content: commandContent,
          bash_command: bashCommand,
          agent_prompt: agentPrompt
        });
      }

      if (req.method === 'PATCH' && pathname.startsWith('/api/nodes/')) {
        if (!checkBearer(req, urlObj)) return sendJson(res, 401, { error: 'unauthorized' });
        const targetId = decodeURIComponent(pathname.slice('/api/nodes/'.length));
        let body;
        try {
          body = JSON.parse((await readBody(req)).toString('utf8') || '{}');
        } catch (err) {
          if (err instanceof HttpError) throw err;
          return sendJson(res, 400, { error: 'invalid_json' });
        }
        const hasWeight = Object.hasOwn(body || {}, 'weight');
        const hasLimit = Object.hasOwn(body || {}, 'max_workers');
        const hasName = Object.hasOwn(body || {}, 'display_name');
        if (Object.hasOwn(body || {}, 'work_dir')) return sendJson(res, 403, { error: 'workspace_requires_local_device' });
        if (!hasWeight && !hasLimit && !hasName) return sendJson(res, 400, { error: 'node_setting_required' });
        if (hasName && (typeof body.display_name !== 'string' || !body.display_name.trim() || body.display_name.trim().length > 64 || /[\x00-\x1f\x7f]/.test(body.display_name))) return sendJson(res, 400, { error: 'display_name_must_be_1_to_64_characters' });
        const num = body?.weight;
        if (hasWeight && (!Number.isInteger(num) || num < 0 || num > 10)) {
          return sendJson(res, 400, { error: 'weight_must_be_integer_0_to_10' });
        }
        if (hasLimit && (!Number.isInteger(body.max_workers) || body.max_workers < 1 || body.max_workers > 64)) return sendJson(res, 400, { error: 'max_workers_must_be_integer_1_to_64' });
        if (!store.listRegisteredNodes().some(node => node.node_id === targetId)) {
          return sendJson(res, 404, { error: 'node_not_found' });
        }
        if (hasWeight) store.setNodeWeight(targetId, num);
        if (hasName) store.setNodeDisplayName(targetId, body.display_name.trim());
        if (hasLimit) {
          store.setNodeMaxWorkers(targetId, body.max_workers);
          sendToNode(targetId, { type: 'node.configure', max_workers: body.max_workers });
        }
        broadcastSse('nodes', { nodes: getNodesSnapshot() });
        scheduler.tick().catch(() => {});
        const updatedNode = getNodesSnapshot().find(node => node.node_id === targetId)
          || store.listRegisteredNodes().find(node => node.node_id === targetId)
          || { node_id: targetId };
        return sendJson(res, 200, { ok: true, ...updatedNode });
      }

      if (req.method === 'DELETE' && pathname.startsWith('/api/nodes/')) {
        if (!checkBearer(req, urlObj)) return sendJson(res, 401, { error: 'unauthorized' });
        const targetId = decodeURIComponent(pathname.slice('/api/nodes/'.length));
        const body = JSON.parse((await readBody(req)).toString('utf8') || '{}');
        const live = nodes.get(targetId);
        if (!store.listRegisteredNodes().some(n=>n.node_id===targetId)) return sendJson(res,404,{error:'node_not_found'});
        if (body.uninstall) {
          if (!live?.online || live.ws?.readyState!==1) return sendJson(res,409,{error:'node_offline',uninstalled:false});
          const old=store.db.prepare("SELECT id FROM uninstall_requests WHERE node_id=? AND state='pending' ORDER BY rowid DESC LIMIT 1").get(targetId);
          const requestId=old?.id || crypto.randomUUID();
          if (!old) store.db.prepare("INSERT INTO uninstall_requests(id,node_id,state) VALUES(?,?,'pending')").run(requestId,targetId);
          sendToNode(targetId,{type:'node.uninstall',request_id:requestId});
          return sendJson(res,202,{ok:true,node_id:targetId,request_id:requestId,status:'pending',uninstalled:false});
        }
        live?.ws?.close(1008,'node_revoked');
        nodes.delete(targetId);
        store.revokeNode(targetId);
        broadcastSse('nodes',{nodes:getNodesSnapshot()});
        return sendJson(res,200,{ok:true,node_id:targetId,uninstalled:false});
      }
      if (req.method==='GET' && pathname.startsWith('/api/nodes/uninstall/')) {
        if (!checkBearer(req,urlObj)) return sendJson(res,401,{error:'unauthorized'});
        const record=store.db.prepare('SELECT * FROM uninstall_requests WHERE id=?').get(decodeURIComponent(pathname.slice('/api/nodes/uninstall/'.length)));
        return record?sendJson(res,200,{...record,uninstalled:record.state==='completed'}):sendJson(res,404,{error:'not_found'});
      }

      const taskAbortMatch = req.method === 'POST' ? pathname.match(/^\/api\/tasks\/([^/]+)\/abort$/) : null;
      if (taskAbortMatch) {
        if (!checkBearer(req, urlObj)) return sendJson(res, 401, { error: 'unauthorized' });
        const taskId = decodeURIComponent(taskAbortMatch[1]);
        const task = store.getTask(taskId);
        if (!task) return sendJson(res, 404, { error: 'task_not_found' });
        if (task.long_task_id) {
          const parent = manageLongTask(task.long_task_id, 'stop');
          return sendJson(res, 200, { ok: true, task_id: taskId, long_task_id: parent.id, status: 'cancelled' });
        }
        if (!['queued', 'dispatched', 'running', 'accepting', 'retry_pending', 'recovering', 'ci_watching'].includes(task.status)) {
          return sendJson(res, 409, { error: 'task_not_running', status: task.status });
        }
        const activePassports = store.transaction(() => {
          const passports = store.db.prepare(
            "SELECT id, node_id FROM passports WHERE task_id = ? AND status IN ('issued', 'active')"
          ).all(taskId);
          // Fence in-flight deliveries before sending cancellation to runners.
          store.db.prepare("UPDATE tasks SET version=version+1,status='failed',result_summary=?,updated_at=? WHERE id=?")
            .run('已从监控台手动停止', Date.now(), taskId);
          for (const pp of passports) store.updatePassportStatus(pp.id, 'aborted');
          if (task.source === 'mailbox' && task.thread_id) {
            const inbound = store.db.prepare("SELECT channel FROM mailbox_messages WHERE task_id=? AND direction='inbound' ORDER BY rowid DESC LIMIT 1").get(taskId);
            store.createMailboxMessage({ receipt_key: `cancel:${taskId}:v${task.version + 1}`,
              thread_id: task.thread_id, task_id: taskId, direction: 'outbound', sender: 'nera',
              channel: inbound?.channel || 'web', subject: 'Re: ' + task.title,
              content: '任务已取消：已从监控台手动停止。' });
          }
          return passports;
        });
        publishTaskSettlement(readTaskSettlement(taskId) || {
          task_id: taskId, task_status: 'failed', result_summary: '已从监控台手动停止',
          outbound_message_id: null, artifacts_meta: { pr_url: null, evidence: null }
        });
        for (const pp of activePassports) {
          lightWorker.abort?.(pp.id, 'manual_stop');
          sendToNode(pp.node_id, { type: 'task.abort', passport_id: pp.id, reason: 'manual_stop' });
        }
        emitTelemetry({
          task_id: taskId,
          layer: 'core',
          module: 'console',
          event: 'aborted',
          status: 'failed',
          payload: { reason: 'manual_stop', aborted_passports: activePassports.map((p) => p.id) }
        });
        broadcastSse('nodes', { nodes: getNodesSnapshot() });
        return sendJson(res, 200, {
          ok: true,
          task_id: taskId,
          status: 'failed',
          aborted_passports: activePassports.map((p) => p.id)
        });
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
        if (['issues','issue_comment'].includes(eventType) && !payload.issue) return sendJson(res,400,{error:'missing_issue'});
        issueIngress.handle(eventType,payload,req.headers['x-github-delivery']);
        res.writeHead(202);
        res.end();
        return;
      }

      let telemetryNodeId = null;
      if ((pathname.startsWith('/api/') || pathname === '/mcp') && !checkBearer(req, urlObj)) {
        if (req.method === 'POST' && pathname === '/api/telemetry/ingest') {
          const nodeId = req.headers['x-nera-node-id'];
          const authorization = req.headers.authorization || '';
          const token = authorization.startsWith('Bearer ') ? authorization.slice(7) : '';
          if (typeof nodeId === 'string' && store.verifyNodeToken(nodeId, token).ok) telemetryNodeId = nodeId;
        }
        if (!telemetryNodeId) return sendJson(res, 401, { error: 'unauthorized' });
      }

      if ((req.method === 'GET' || req.method === 'DELETE') && pathname === '/mcp') {
        res.writeHead(405, { Allow: 'POST', 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Method Not Allowed' }));
        return;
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
                      context_patch: { type: 'object', additionalProperties: false, properties: {
                        pinned_files: { type: 'array', items: { type: 'string' } },
                        constraints: { type: 'array', items: { type: 'string' } }, notes: { type: 'string' }
                      } },
                      wait_sec: { type: 'number', minimum: 0, maximum: 25, default: 0,
                        description: 'Wait up to this many seconds for a one-off task result. Long tasks always return asynchronously. Results remain unread until explicitly acknowledged.' },
                      request_id: { type: 'string', description: 'Stable caller-generated idempotency key for mounting a long task; reuse unchanged when retrying a lost response.' },
                      long_task: {
                        type: 'object', required: ['mode'],
                        description: 'Mount a persistent goal or recurring task. Nera saves progress, reviews each round and decides the next step. Omit for a normal one-off task.',
                        properties: {
                          mode: { type: 'string', enum: ['goal', 'recurring'] },
                          schedule_type: { type: 'string', enum: ['interval', 'daily_time', 'weekly_time', 'monthly_time'], description: 'Trigger schedule mode: "interval" (every interval_sec seconds), "daily_time", "weekly_time", or "monthly_time" (in UTC+8).' },
                          daily_time: { type: 'string', pattern: '^([01]\\d|2[0-3]):[0-5]\\d$', description: 'Trigger time in UTC+8 (HH:MM, 24-hour), required for daily_time/weekly_time/monthly_time.' },
                          schedule_weekday: { type: 'integer', minimum: 0, maximum: 6, description: 'Weekday in UTC+8 (0=Sun .. 6=Sat) when schedule_type is "weekly_time".' },
                          schedule_monthday: { type: 'integer', minimum: 1, maximum: 31, description: 'Day of month in UTC+8 (1..31) when schedule_type is "monthly_time".' },
                          interval_sec: { type: 'integer', minimum: 60, maximum: 31536000, description: 'Minimum delay between rounds, seconds. Defaults: goal 60, recurring 3600.' },
                          completion_criteria: { type: 'string', description: 'What evidence proves the goal complete; recurring tasks remain mounted until stopped.' }
                        }
                      },
                      target_repo: { type: 'string', description: 'Optional GitHub owner/repository or GitHub repository URL. A follow-up in the same thread inherits the previous repository unless a new one is specified.' },
                      base_branch: { type: 'string', description: 'Optional repository branch to inspect or work from.' },
                      base_commit: { type: 'string', description: 'Optional exact repository commit to inspect or work from.' },
                      workspace_mode: { type: 'string', enum: ['repository', 'host'], description: 'Usually inferred. Use repository for source checkout; host for Shell, system, absolute-file or network tasks without a repository checkout.' },
                      target_node: {
                        type: 'string',
                        default: 'auto',
                        description: 'Default "auto": routes to local Agent when online/idle, falls back to cloud Agent when local is offline. Set "local", "cloud", "cloud-worker", or the exact registered node ID to select an execution target.'
                      }
                    }
                  }
                },
                {
                  name: 'check_nera_inbox',
                  description: 'Read Nera outbound replies for a thread or unread messages. By default this read is repeatable and does not mark messages read; replies remain unread until ack_nera_inbox. Set auto_ack=true to explicitly acknowledge exactly the replies returned by this call.',
                  annotations: { readOnlyHint: false, idempotentHint: false },
                  inputSchema: {
                    type: 'object',
                    properties: {
                      thread_id: { type: 'string' },
                      unread_only: { type: 'boolean', default: true },
                      auto_ack: { type: 'boolean', default: false }
                    }
                  }
                },
                {
                  name: 'ack_nera_inbox',
                  description: 'Explicitly acknowledge received Nera outbound message IDs. Idempotent: repeated ACKs preserve the original read time and return the same acknowledged IDs. Only acknowledged IDs disappear from unread queries; optional thread_id scopes the ACK to that thread.',
                  annotations: { readOnlyHint: false, idempotentHint: true },
                  inputSchema: {
                    type: 'object',
                    required: ['message_ids'],
                    properties: {
                      message_ids: { type: 'array', minItems: 1, maxItems: 100, items: { type: 'string', minLength: 1 } },
                      thread_id: { type: 'string' }
                    }
                  }
                },
                {
                  name: 'list_nera_long_tasks', description: 'List mounted long tasks with their state, current round, progress and next scheduled run.',
                  annotations: { readOnlyHint: true, idempotentHint: true },
                  inputSchema: { type: 'object', properties: { thread_id: { type: 'string' }, state: { type: 'string', enum: ['active', 'paused', 'needs_input', 'completed', 'stopped'] }, limit: { type: 'integer', minimum: 1, maximum: 50 } } }
                },
                {
                  name: 'get_nera_long_task', description: 'Read a persistent long task, its recent rounds, decisions, evidence summaries and lifecycle events.',
                  annotations: { readOnlyHint: true, idempotentHint: true },
                  inputSchema: { type: 'object', required: ['long_task_id'], properties: { long_task_id: { type: 'string' } } }
                },
                {
                  name: 'manage_nera_long_task', description: 'Pause future rounds, resume now, trigger an immediate round, stop and cancel current work, update configuration/instructions (title, objective, mode, schedule_type, daily_time, interval_sec, reopen), or delete a long task permanently.',
                  inputSchema: { type: 'object', required: ['long_task_id', 'action'], properties: {
                    long_task_id: { type: 'string' },
                    action: { type: 'string', enum: ['pause', 'resume', 'trigger', 'stop', 'update', 'delete'] },
                    title: { type: 'string', description: 'Updated short title for the long task.' },
                    objective: { type: 'string', description: 'Replaced full task objective/body for subsequent rounds.' },
                    content: { type: 'string', description: 'Additional user instructions appended for an update; never model-generated authorization.' },
                    mode: { type: 'string', enum: ['goal', 'recurring'], description: 'Updated run mode.' },
                    schedule_type: { type: 'string', enum: ['interval', 'daily_time', 'weekly_time', 'monthly_time'], description: 'Trigger schedule mode: "interval", "daily_time", "weekly_time", or "monthly_time" (UTC+8).' },
                    daily_time: { type: 'string', pattern: '^([01]\\d|2[0-3]):[0-5]\\d$', description: 'Trigger time in UTC+8 (HH:MM, 24-hour), used when schedule_type is daily_time/weekly_time/monthly_time.' },
                    schedule_weekday: { type: 'integer', minimum: 0, maximum: 6, description: 'Weekday in UTC+8 (0=Sun .. 6=Sat) when schedule_type is "weekly_time".' },
                    schedule_monthday: { type: 'integer', minimum: 1, maximum: 31, description: 'Day of month in UTC+8 (1..31) when schedule_type is "monthly_time".' },
                    interval_sec: { type: 'integer', minimum: 60, maximum: 31536000 },
                    reopen: { type: 'boolean', description: 'Set true with action="update" to reopen a completed or stopped long task.' },
                    request_id: { type: 'string' }
                  } }
                },
                {
                  name: 'get_task_artifacts', description: 'Read durable task artifacts, a 12 KB diff page and optional telemetry events after the worker workspace is reclaimed.',
                  annotations: { readOnlyHint: true, idempotentHint: true },
                  inputSchema: { type: 'object', required: ['task_id'], properties: {
                    task_id: { type: 'string' }, include_diff: { type: 'boolean', default: true },
                    diff_offset: { type: 'integer', minimum: 0, default: 0 }, include_events: { type: 'boolean', default: false }
                  } }
                },
                {
                  name: 'repo_search', description: 'Search literal text in a read-only GitHub repository snapshot; returns commit SHA provenance and at most 8 KB. Optional node_id selects an authenticated local node.',
                  annotations: { readOnlyHint: true, idempotentHint: true },
                  inputSchema: { type: 'object', required: ['target_repo', 'query'], properties: {
                    target_repo: { type: 'string' }, query: { type: 'string' }, glob: { type: 'string' },
                    max_results: { type: 'integer', minimum: 1, maximum: 100, default: 30 }, ref: { type: 'string' }, node_id: { type: 'string' }
                  } }
                },
                {
                  name: 'repo_read', description: 'Read a repository file at an immutable commit, bounded to 400 lines and 24 KB; secrets and escaping paths are blocked.',
                  annotations: { readOnlyHint: true, idempotentHint: true },
                  inputSchema: { type: 'object', required: ['target_repo', 'path'], properties: {
                    target_repo: { type: 'string' }, path: { type: 'string' }, start_line: { type: 'integer', minimum: 1, default: 1 },
                    end_line: { type: 'integer', minimum: 1, default: 250 }, ref: { type: 'string' }, node_id: { type: 'string' }
                  } }
                },
                {
                  name: 'get_nera_status',
                  description: 'Read-only snapshot of the Nera web console: connected cluster nodes (online/offline, OS/arch, CPU/memory/load/uptime, installed harnesses/tools like claude/codex/opencode/antigravity/vibe/orca/multica, weights, worker slots), active & recent tasks, and layer states.',
                  annotations: { readOnlyHint: true, idempotentHint: true },
                  inputSchema: {
                    type: 'object',
                    properties: {
                      task_limit: { type: 'integer', minimum: 1, maximum: 30, default: 10 }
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
          if (['repo_search', 'repo_read', 'get_task_artifacts'].includes(toolName)) {
            try {
              let result;
              if (toolName === 'get_task_artifacts') {
                if (!isNonEmptyString(args.task_id) || (args.include_diff !== undefined && typeof args.include_diff !== 'boolean')
                  || (args.include_events !== undefined && typeof args.include_events !== 'boolean')
                  || (args.diff_offset !== undefined && (!Number.isSafeInteger(args.diff_offset) || args.diff_offset < 0))) throw new Error('invalid_artifact_options');
                const task = store.getTask(args.task_id);
                if (!task) throw new Error('task_not_found');
                const stored = store.getTaskArtifacts(task.id);
                result = { task_id: task.id, task_status: task.status, artifacts: null };
                if (stored) {
                  const { diff_text, ...meta } = stored;
                  const offset = args.diff_offset || 0, total = Buffer.byteLength(diff_text);
                  if (offset < total && (Buffer.from(diff_text)[offset] & 0xc0) === 0x80) throw new Error('invalid_diff_offset');
                  const page = args.include_diff === false ? '' : utf8Prefix(Buffer.from(diff_text).subarray(offset).toString('utf8'), 12 * 1024);
                  result.artifacts = { ...meta, ...(args.include_diff === false ? {} : { diff_text: page }),
                    diff_offset: offset, diff_total_bytes: total, next_diff_offset: args.include_diff !== false && offset + Buffer.byteLength(page) < total ? offset + Buffer.byteLength(page) : null };
                }
                if (args.include_events) result.events = store.db.prepare('SELECT * FROM telemetry_events WHERE task_id=? ORDER BY id DESC LIMIT 100').all(task.id).reverse();
              } else result = await readRepo(toolName, args);
              return sendJson(res, 200, { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: JSON.stringify(result) }] } });
            } catch (error) { return sendJson(res, 200, { jsonrpc: '2.0', id, error: { code: -32602, message: error.code || error.message } }); }
          }
          if (['list_nera_long_tasks', 'get_nera_long_task', 'manage_nera_long_task'].includes(toolName)) {
            try {
              const result = toolName === 'list_nera_long_tasks' ? { long_tasks: longTasks.list(args) }
                : toolName === 'get_nera_long_task' ? longTasks.get(args.long_task_id)
                  : args.action === 'delete' ? longTasks.remove(args.long_task_id)
                    : manageLongTask(args.long_task_id, args.action, args);
              if (toolName === 'manage_nera_long_task' && args.action !== 'delete') {
                setImmediate(() => { if (!closed) scheduler.tick().catch((err) => console.error('[scheduler.tick]', err)); });
              }
              return sendJson(res, 200, { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: JSON.stringify(result) }] } });
            } catch (error) { return sendJson(res, 200, { jsonrpc: '2.0', id, error: { code: -32602, message: error.code || error.message } }); }
          }
          if (toolName === 'send_to_nera') {
            if (!isNonEmptyString(args.content)) {
              return sendJson(res, 200, { jsonrpc: '2.0', id, error: { code: -32602, message: 'content is required' } });
            }
            const waitSec = args.wait_sec === undefined ? 0 : args.wait_sec;
            const patch = args.context_patch;
            if (patch !== undefined && (!patch || typeof patch !== 'object' || Array.isArray(patch)
              || Object.keys(patch).some(key => !['pinned_files', 'constraints', 'notes'].includes(key))
              || ['pinned_files', 'constraints'].some(key => patch[key] !== undefined && (!Array.isArray(patch[key]) || patch[key].length > 100 || patch[key].some(x => typeof x !== 'string' || x.length > 2000)))
              || (patch.notes !== undefined && (typeof patch.notes !== 'string' || patch.notes.length > 16000)))) {
              return sendJson(res, 200, { jsonrpc: '2.0', id, error: { code: -32602, message: 'invalid_context_patch' } });
            }
            if (typeof waitSec !== 'number' || !Number.isFinite(waitSec) || waitSec < 0 || waitSec > 25) {
              return sendJson(res, 200, { jsonrpc: '2.0', id, error: { code: -32602, message: 'wait_sec must be a finite number between 0 and 25' } });
            }
            const threadId = isNonEmptyString(args.thread_id) ? args.thread_id : (args.long_task && typeof args.request_id === 'string'
              ? 'thr_long_' + crypto.createHash('sha256').update(args.request_id).digest('hex').slice(0, 16) : `thr_${crypto.randomUUID().slice(0, 12)}`);
            const rawSubject = isNonEmptyString(args.subject) ? args.subject.trim() : '';
            const contentSnippet = args.content.replace(/\s+/g, ' ').trim().slice(0, 24);
            const subject = (rawSubject && rawSubject !== 'MCP Request')
              ? rawSubject
              : (contentSnippet || 'MCP 任务');
            let prepared;
            try {
              prepared = prepareMailboxTask({ ...args, thread_id: threadId, title: subject, body: args.content },
                { store, nodes: getNodesSnapshot() });
            } catch (error) {
              return sendJson(res, 200, { jsonrpc: '2.0', id, error: { code: -32602, message: error.code || 'invalid_task_options' } });
            }
            let mounted;
            try { if (args.long_task) mounted = longTasks.mount(prepared, args.long_task, { request_id: args.request_id }); }
            catch (error) { return sendJson(res, 200, { jsonrpc: '2.0', id, error: { code: -32602, message: error.code || error.message } }); }
            const task = mounted ? mounted.task : store.createTask(prepared);
            if (patch) store.upsertThreadContext(threadId, patch);
            const msg = mounted ? store.db.prepare("SELECT id FROM mailbox_messages WHERE task_id=? AND direction='inbound' ORDER BY rowid LIMIT 1").get(task.id) : store.createMailboxMessage({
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
              payload: { channel: 'mcp', target_node: task.target_node, workspace_mode: task.workspace_mode, thread_id: threadId }
            });
            const pending = waitSec > 0 && !args.long_task ? waitForTaskSettlement(task.id, waitSec * 1000, req, res) : null;
            try {
              if (pending) {
                const scheduling = scheduler.tick().catch((err) => console.error('[scheduler.tick]', err));
                // A slow scheduling pass must not extend the caller's wait
                // deadline or hold a disconnected response open.
                await Promise.race([scheduling, pending.promise]);
              } else {
                setImmediate(() => { if (!closed) scheduler.tick().catch((err) => console.error('[scheduler.tick]', err)); });
              }
              const settled = pending ? await pending.promise : null;
              if (closed || res.destroyed || res.writableEnded) return;
              const receipt = buildDispatchReceipt(task);
              return sendJson(res, 200, {
                jsonrpc: '2.0',
                id,
                result: {
                  content: [{ type: 'text', text: JSON.stringify({ message_id: msg?.id, ...receipt,
                    ...(settled ? { status: settled.task_status, task_status: settled.task_status,
                      result_summary: settled.result_summary, outbound_message_id: settled.outbound_message_id,
                      artifacts_meta: settled.artifacts_meta } : {}),
                    ...(mounted ? { long_task_id: mounted.long_task.id, long_task: longTasks.get(mounted.long_task.id), reused: mounted.reused } : {}) }) }]
                }
              });
            } finally { pending?.cancel(); }
          }
          if (toolName === 'check_nera_inbox') {
            if (args.auto_ack !== undefined && typeof args.auto_ack !== 'boolean') {
              return sendJson(res, 200, { jsonrpc: '2.0', id, error: { code: -32602, message: 'auto_ack must be a boolean' } });
            }
            const threadId = isNonEmptyString(args.thread_id) ? args.thread_id : null;
            const unreadOnly = args.unread_only !== false;
            const messages = store.listInboxMessages({ threadId, unreadOnly });
            const autoAcked = args.auto_ack === true && messages.length > 0;
            if (autoAcked) store.ackInboxMessages(messages.map(message => message.id), threadId);
            return sendJson(res, 200, {
              jsonrpc: '2.0',
              id,
              result: {
                content: [{ type: 'text', text: JSON.stringify({ messages, ...(autoAcked ? { auto_acked: true } : {}) }) }]
              }
            });
          }
          if (toolName === 'ack_nera_inbox') {
            if (!validInboxAck(args)) {
              return sendJson(res, 200, { jsonrpc: '2.0', id, error: { code: -32602, message: 'message_ids must contain 1 to 100 non-empty strings; thread_id must be a string' } });
            }
            return sendJson(res, 200, {
              jsonrpc: '2.0', id,
              result: { content: [{ type: 'text', text: JSON.stringify(acknowledgeInbox(args)) }] }
            });
          }
          if (toolName === 'get_nera_status') {
            const rawLimit = Number(args.task_limit);
            const taskLimit = Number.isInteger(rawLimit) ? Math.max(1, Math.min(30, rawLimit)) : 10;
            const snapshotNodes = getNodesSnapshot().map((n) => ({
              node_id: n.node_id,
              display_name: n.display_name || null,
              node_type: n.node_type,
              os: n.os,
              arch: n.arch || null,
              work_dir: n.work_dir,
              online: n.online,
              weight: n.weight,
              effective_weight: n.effective_weight,
              active_workers: n.active_workers,
              max_workers: n.max_workers,
              cpu_model: n.cpu_model || null,
              cpu_cores: n.cpu_cores ?? null,
              load_1m: n.load_1m ?? null,
              uptime_sec: n.uptime_sec ?? null,
              mem_used_bytes: n.mem_used_bytes ?? null,
              mem_total_bytes: n.mem_total_bytes ?? null,
              harnesses: n.harnesses || null,
              last_seen: n.last_seen || null
            }));
            const statusPayload = {
              generated_at: Date.now(),
              nodes: snapshotNodes,
              active_tasks: store.listActiveTasks(),
              recent_tasks: store.listRecentTasks(taskLimit),
              layer_states: store.getLayerStates(),
              long_tasks: longTasks.list({ limit: taskLimit })
            };
            return sendJson(res, 200, {
              jsonrpc: '2.0',
              id,
              result: {
                content: [{ type: 'text', text: JSON.stringify(statusPayload) }]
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
        const { thread_id, channel = 'web', sender = 'user', subject = 'Task', content, target_node: requestedTarget = 'auto' } = body;
        if (!isNonEmptyString(content)) {
          return sendJson(res, 400, { error: 'content_must_be_non_empty_string' });
        }
        if (!isOptionalString(thread_id) || !isNonEmptyString(channel) || !isNonEmptyString(sender) || !isOptionalString(subject)) {
          return sendJson(res, 400, { error: 'invalid_field_types' });
        }
        const threadId = thread_id || (body.long_task && typeof body.request_id === 'string'
          ? 'thr_long_' + crypto.createHash('sha256').update(body.request_id).digest('hex').slice(0, 16) : `thr_${crypto.randomUUID().slice(0, 12)}`);
        let prepared;
        try {
          prepared = prepareMailboxTask({ ...body, thread_id: threadId, title: subject || 'Mailbox Request',
            body: content, target_node: requestedTarget }, { store, nodes: getNodesSnapshot() });
        } catch (error) {
          return sendJson(res, 400, { error: error.code || 'invalid_task_options' });
        }
        let mounted;
        try { if (body.long_task) mounted = longTasks.mount(prepared, body.long_task, { request_id: body.request_id, channel }); }
        catch (error) { return sendJson(res, 400, { error: error.code || error.message }); }
        const task = mounted ? mounted.task : store.createTask(prepared);

        const msg = mounted ? store.db.prepare("SELECT id FROM mailbox_messages WHERE task_id=? AND direction='inbound' ORDER BY rowid LIMIT 1").get(task.id) : store.createMailboxMessage({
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
          message_id: msg?.id,
          ...receipt,
          ...(mounted ? { long_task_id: mounted.long_task.id, long_task: longTasks.get(mounted.long_task.id), reused: mounted.reused } : {})
        });
      }

      const longTaskControl = req.method === 'POST' && pathname.match(/^\/api\/console\/long-tasks\/([^/]+)\/control$/);
      if (longTaskControl) {
        try {
          const body = JSON.parse((await readBody(req)).toString('utf8') || '{}');
          const result = manageLongTask(decodeURIComponent(longTaskControl[1]), body.action, body);
          await scheduler.tick();
          return sendJson(res, 200, result);
        } catch (error) { return sendJson(res, 400, { error: error.code || error.message }); }
      }
      if (req.method === 'GET' && pathname === '/api/console/long-tasks') return sendJson(res, 200, { long_tasks: longTasks.list() });
      const longTaskDetail = req.method === 'GET' ? pathname.match(/^\/api\/console\/long-tasks\/([^/]+)$/) : null;
      if (longTaskDetail) {
        try { return sendJson(res, 200, longTasks.get(decodeURIComponent(longTaskDetail[1]))); }
        catch (error) { return sendJson(res, 404, { error: error.code || 'not_found' }); }
      }
      const longTaskDelete = req.method === 'DELETE' ? pathname.match(/^\/api\/console\/long-tasks\/([^/]+)$/) : null;
      if (longTaskDelete) {
        try { return sendJson(res, 200, longTasks.remove(decodeURIComponent(longTaskDelete[1]))); }
        catch (error) { return sendJson(res, error.code === 'long_task_not_found' ? 404 : 400, { error: error.code || error.message }); }
      }

      if (req.method === 'GET' && pathname === '/api/mailbox/inbox') {
        const threadId = urlObj.searchParams.get('thread_id') || null;
        const unreadOnly = urlObj.searchParams.get('unread_only') === 'true';
        const messages = store.listInboxMessages({ threadId, unreadOnly });
        return sendJson(res, 200, { messages });
      }

      if (req.method === 'POST' && pathname === '/api/mailbox/ack') {
        let body;
        try {
          body = JSON.parse((await readBody(req)).toString('utf8') || '{}');
        } catch (error) {
          if (error instanceof HttpError) throw error;
          return sendJson(res, 400, { error: 'invalid_json' });
        }
        if (!validInboxAck(body)) return sendJson(res, 400, { error: 'invalid_inbox_ack' });
        return sendJson(res, 200, acknowledgeInbox(body));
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
        if (telemetryNodeId) {
          const passport = body.passport_id && store.getPassport(body.passport_id);
          if (!passport || passport.node_id !== telemetryNodeId || passport.task_id !== body.task_id
            || !['issued', 'active'].includes(passport.status)
            || body.layer !== 'execution' || !body.module.startsWith('claude-')
            || (body.payload && Object.hasOwn(body.payload, 'total_tokens'))) {
            return sendJson(res, 403, { error: 'telemetry_scope_denied' });
          }
        }

        const pp=body.passport_id && store.getPassport(body.passport_id);
        if (pp && body.event === 'scope_redirected') queueMicrotask(() => { if (!closed) supervision.tick(); });
        const requestId=body.payload?.request_id || body.payload?.req_id || body.request_id;
        const tokens=body.payload?.total_tokens;
        let duplicate=false;
        if (pp && body.task_id && body.task_id!==pp.task_id) return sendJson(res,400,{error:'meter_task_mismatch'});
        if (pp && body.layer==='gateway' && (body.event==='model_routed' || typeof tokens==='number' || body.event==='error')) {
          store.transaction(()=>{
            const final=body.event!=='model_routed';
            if (requestId) {
              const inserted=store.db.prepare('INSERT OR IGNORE INTO gateway_requests(passport_id,request_id,started_at) VALUES(?,?,?)').run(pp.id,requestId,Date.now());
              if (!final && !inserted.changes) duplicate=true;
              if (!final) {
                const old=store.db.prepare('SELECT metered_at FROM gateway_requests WHERE passport_id=? AND request_id=?').get(pp.id,requestId);
                if (old?.metered_at!=null) duplicate=true;
              }
              if (final) {
                const change=store.db.prepare('UPDATE gateway_requests SET metered_at=?,tokens=? WHERE passport_id=? AND request_id=? AND metered_at IS NULL')
                  .run(Date.now(),Math.max(0,Math.floor(tokens||0)),pp.id,requestId);
                duplicate=!change.changes;
              }
            }
            if (final && !duplicate && Number.isFinite(tokens) && tokens>0) {
              store.addPassportTokens(pp.id,tokens);
            }
          });
        }
        if (!duplicate) emitTelemetry(body);
        if (pp && body.layer==='gateway') await settlement.flush(pp.id);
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

      if (req.method === 'GET' && pathname === '/api/console/tasks') {
        const limit = Number(urlObj.searchParams.get('limit') ?? 25);
        const filter = urlObj.searchParams.get('filter') || 'all';
        const query = (urlObj.searchParams.get('q') || '').trim();
        if (!Number.isInteger(limit) || limit < 1 || limit > 100 || !['all', 'running', 'error', 'gate'].includes(filter)) {
          return sendJson(res, 400, { error: 'invalid_task_query' });
        }
        let before = null;
        const cursor = urlObj.searchParams.get('cursor');
        if (cursor) {
          try { before = JSON.parse(Buffer.from(cursor, 'base64url').toString()); } catch {}
          if (!Number.isSafeInteger(before?.updated_at) || typeof before?.id !== 'string') {
            return sendJson(res, 400, { error: 'invalid_cursor' });
          }
        }
        const rows = store.listRecentTasks(limit + 1, { filter, query, before });
        const tasks = rows.slice(0, limit);
        const last = tasks.at(-1);
        const next_cursor = rows.length > limit ? Buffer.from(JSON.stringify({ updated_at: last.updated_at, id: last.id })).toString('base64url') : null;
        return sendJson(res, 200, { tasks, next_cursor });
      }

      if (req.method === 'GET' && pathname.startsWith('/api/console/tasks/') && pathname.endsWith('/trace')) {
        const taskId = decodeURIComponent(pathname.slice('/api/console/tasks/'.length, -'/trace'.length));
        const trace = store.getTaskTrace(taskId);
        if (!trace) return sendJson(res, 404, { error: 'not_found' });
        return sendJson(res, 200, trace);
      }

      if (req.method === 'GET' && pathname.startsWith('/api/console/tasks/') && pathname.endsWith('/inspect')) {
        const taskId = decodeURIComponent(pathname.slice('/api/console/tasks/'.length, -'/inspect'.length));
        const task = store.getTask(taskId);
        if (!task) return sendJson(res, 404, { error: 'not_found' });
        const pp = store.db.prepare('SELECT * FROM passports WHERE task_id=? ORDER BY rowid DESC LIMIT 1').get(taskId) || null;
        const active = ['queued', 'dispatched', 'running', 'accepting'].includes(task.status);
        const inspection = active && pp ? await inspectPassport(pp) : { state: task.status };
        const nodeOnline = pp?.node_id === 'cloud' ? true : Boolean(nodes.get(pp?.node_id)?.online);
        const lastAt = inspection?.last_output_at || inspection?.started_at || pp?.created_at || task.updated_at || Date.now();
        const silentMs = Math.max(0, Date.now() - lastAt);
        const stalledHint = Boolean(task.status === 'running' && nodeOnline && silentMs >= (options.stallHintMs ?? 600000));
        return sendJson(res, 200, {
          task_id: task.id, task_version: task.version, status: task.status, result_summary: task.result_summary,
          passport_id: pp?.id || null, node_id: pp?.node_id || null, node_online: nodeOnline,
          silent_ms: silentMs, stalled_hint: stalledHint, inspection
        });
      }

      if (req.method === 'POST' && pathname.startsWith('/api/console/tasks/') && pathname.endsWith('/ask-nera')) {
        const taskId = decodeURIComponent(pathname.slice('/api/console/tasks/'.length, -'/ask-nera'.length));
        const task = store.getTask(taskId);
        if (!task) return sendJson(res, 404, { error: 'not_found' });
        let body = {};
        try { body = JSON.parse((await readBody(req)).toString('utf8') || '{}'); } catch { return sendJson(res, 400, { error: 'invalid_json' }); }
        const pp = store.db.prepare('SELECT * FROM passports WHERE task_id=? ORDER BY rowid DESC LIMIT 1').get(taskId) || null;
        if (body.action_confirm) {
          if (body.action_confirm === 'abort') {
            if (task.long_task_id) {
              const freshLt = store.getTask(taskId);
              if (body.expected_version != null && freshLt?.version !== body.expected_version) {
                return sendJson(res, 409, { error: 'version_conflict', task_version: freshLt?.version });
              }
              const parent = manageLongTask(task.long_task_id, 'stop');
              return sendJson(res, 200, { ok: true, applied: 'abort', long_task_id: parent.id });
            }
            const tx = store.transaction(() => {
              const fresh = store.getTask(taskId);
              if (!fresh) return { notFound: true };
              if (body.expected_version != null && fresh.version !== body.expected_version) {
                return { conflict: true, task_version: fresh.version };
              }
              const list = store.db.prepare("SELECT id, node_id FROM passports WHERE task_id=? AND status IN ('issued','active')").all(taskId);
              const upd = store.db.prepare("UPDATE tasks SET version=version+1,status='failed',result_summary=?,updated_at=? WHERE id=? AND version=?")
                .run('工作台 Nera 止损停止', Date.now(), taskId, fresh.version);
              if (!upd.changes) return { conflict: true, task_version: store.getTask(taskId)?.version };
              for (const item of list) store.updatePassportStatus(item.id, 'aborted');
              return { list };
            });
            if (tx.notFound) return sendJson(res, 404, { error: 'not_found' });
            if (tx.conflict) return sendJson(res, 409, { error: 'version_conflict', task_version: tx.task_version });
            for (const item of tx.list) {
              lightWorker.abort?.(item.id, 'manual_stop');
              sendToNode(item.node_id, { type: 'task.abort', passport_id: item.id, reason: 'manual_stop' });
            }
            return sendJson(res, 200, { ok: true, applied: 'abort', aborted_passports: tx.list.map(p => p.id) });
          }
          if (body.action_confirm === 'reroute') {
            const tx = store.transaction(() => {
              const fresh = store.getTask(taskId);
              if (!fresh) return { notFound: true };
              if (body.expected_version != null && fresh.version !== body.expected_version) {
                return { conflict: true, task_version: fresh.version };
              }
              const list = store.db.prepare("SELECT id, node_id FROM passports WHERE task_id=? AND status IN ('issued','active')").all(taskId);
              const latestPp = store.db.prepare('SELECT * FROM passports WHERE task_id=? ORDER BY rowid DESC LIMIT 1').get(taskId) || null;
              let avoid = [];
              try { avoid = JSON.parse(fresh.avoid_nodes || '[]'); } catch {}
              if (latestPp?.node_id && !avoid.includes(latestPp.node_id)) avoid.push(latestPp.node_id);
              const nextNode = latestPp?.node_id && fresh.target_node === latestPp.node_id ? 'auto' : fresh.target_node;
              const upd = store.db.prepare("UPDATE tasks SET status='queued',version=version+1,target_node=?,avoid_nodes=?,result_summary=?,next_run_at=0,updated_at=? WHERE id=? AND version=?")
                .run(nextNode, JSON.stringify(avoid), '工作台 Nera 介入：切换节点重跑', Date.now(), taskId, fresh.version);
              if (!upd.changes) return { conflict: true, task_version: store.getTask(taskId)?.version };
              for (const item of list) store.updatePassportStatus(item.id, 'revoked');
              return { list };
            });
            if (tx.notFound) return sendJson(res, 404, { error: 'not_found' });
            if (tx.conflict) return sendJson(res, 409, { error: 'version_conflict', task_version: tx.task_version });
            for (const item of tx.list) {
              lightWorker.abort?.(item.id, 'manual_reroute');
              sendToNode(item.node_id, { type: 'task.abort', passport_id: item.id, reason: 'manual_reroute' });
            }
            queueMicrotask(() => { if (!closed) scheduler.tick().catch(() => {}); });
            return sendJson(res, 200, { ok: true, applied: 'reroute' });
          }
          if (body.action_confirm === 'supervise' && body.instruction) {
            const fresh = store.getTask(taskId);
            if (!fresh) return sendJson(res, 404, { error: 'not_found' });
            if (body.expected_version != null && fresh.version !== body.expected_version) {
              return sendJson(res, 409, { error: 'version_conflict', task_version: fresh.version });
            }
            const activePp = store.db.prepare("SELECT * FROM passports WHERE task_id=? AND status IN ('issued','active') ORDER BY rowid DESC LIMIT 1").get(taskId);
            if (!activePp) return sendJson(res, 409, { error: 'no_active_passport' });
            const reviewId = crypto.randomUUID();
            const queued = activePp.node_id === 'cloud'
              ? Boolean(lightWorker.supervise?.(activePp.id, { id: reviewId, action: 'redirect', instruction: String(body.instruction) })?.queued)
              : sendToNode(activePp.node_id, { type: 'task.supervise', task_id: fresh.id, passport_id: activePp.id, review_id: reviewId, action: 'redirect', instruction: String(body.instruction) });
            return sendJson(res, 200, { ok: true, applied: 'supervise', queued, review_id: reviewId });
          }
          return sendJson(res, 400, { error: 'invalid_action_confirm' });
        }
        const inspection = pp && ['running', 'dispatched', 'accepting'].includes(task.status) ? await inspectPassport(pp) : null;
        const recentErrs = store.db.prepare("SELECT event, module, payload_json, ts FROM telemetry_events WHERE task_id=? AND status='error' ORDER BY rowid DESC LIMIT 6").all(taskId);
        const userMessage = String(body.message || '请诊断这个任务当前的执行状态和卡点，并给出处置建议。').slice(0, 2000);
        const contextPayload = {
          task: { id: task.id, title: task.title, status: task.status, version: task.version, target_node: task.target_node, result_summary: task.result_summary },
          passport: pp ? { id: pp.id, node_id: pp.node_id, engine: pp.engine, model_group: pp.model_group, status: pp.status } : null,
          inspection: inspection ? { state: inspection.state, phase: inspection.phase, last_output_at: inspection.last_output_at, tail: (inspection.tail || []).slice(-25), recent: (inspection.recent || []).slice(-8) } : null,
          recent_errors: recentErrs
        };
        let reply = '';
        let suggested_action = { type: 'none', instruction: '', reason: '' };
        const magpieEndpoint = options.magpieUrl || process.env.MAGPIE_URL;
        const magpieClientKey = options.magpieKey || process.env.MAGPIE_CLIENT_KEY || '';
        if (typeof options.askNera === 'function') {
          const out = await options.askNera({ message: userMessage, history: body.history || [], context: contextPayload });
          reply = out?.reply || '';
          suggested_action = out?.suggested_action || suggested_action;
        } else if (magpieEndpoint) {
          const ctrlTask = store.createTask({ source: 'nera_decision', target_node: 'cloud', status: 'running',
            title: 'Console ask-nera: ' + task.id, body: userMessage });
          const ctrlPp = store.createPassport({ task_id: ctrlTask.id, node_id: 'cloud', engine: 'cloud-light',
            model_group: 'group/nera-brain', status: 'active', max_tokens: 0 });
          let ok = false;
          try {
            const chatUrl = magpieEndpoint.replace(/\/$/, '') + (magpieEndpoint.endsWith('/chat/completions') ? '' : '/v1/chat/completions');
            const resp = await fetchImpl(chatUrl, {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                ...(magpieClientKey ? { Authorization: `Bearer ${magpieClientKey}` } : {}),
                'X-Nera-Task-Id': ctrlTask.id,
                'X-Nera-Passport-Id': ctrlPp.id
              },
              body: JSON.stringify({
                model: 'group/nera-brain',
                tools: [],
                messages: [
                  { role: 'system', content: '你是 Nera 运维总控。基于任务状态、Worker 实时输出和遥测错误，用简明中文诊断卡点，并在最后一行附加 JSON：{"suggested_action":{"type":"none|supervise|reroute|abort","instruction":"给worker的纠偏指令(仅supervise时填写)","reason":"简短原因"}}。' },
                  ...(Array.isArray(body.history) ? body.history.slice(-6) : []),
                  { role: 'user', content: `${userMessage}\n\n实时现场：\n${JSON.stringify(contextPayload)}` }
                ]
              })
            });
            const data = await resp.json();
            const raw = String(data?.choices?.[0]?.message?.content || data?.content?.[0]?.text || '');
            reply = raw;
            const jsonMatch = raw.match(/\{[\s\S]*"suggested_action"[\s\S]*\}\s*$/);
            if (jsonMatch) {
              try {
                const parsed = JSON.parse(jsonMatch[0]);
                const act = parsed?.suggested_action;
                if (act && ['none', 'supervise', 'reroute', 'abort'].includes(act.type)) {
                  suggested_action = {
                    type: act.type,
                    instruction: String(act.instruction || ''),
                    reason: String(act.reason || '')
                  };
                }
              } catch {}
            }
            ok = Boolean(resp.ok && reply);
          } catch {} finally {
            store.completePassportIfActive(ctrlPp.id, ok ? 'completed' : 'expired');
            store.updateTaskStatus(ctrlTask.id, ok ? 'done' : 'failed');
          }
        }
        if (!reply) {
          const silentMin = inspection?.last_output_at ? Math.round((Date.now() - inspection.last_output_at) / 60000) : null;
          reply = [
            `任务当前状态：${task.status}（节点：${pp?.node_id || '未分配'}，阶段：${inspection?.phase || '未知'}）`,
            silentMin != null ? `最近输出距今：约 ${silentMin} 分钟` : null,
            recentErrs.length ? `最近错误：${recentErrs[0].module} / ${recentErrs[0].event}` : '暂无新增遥测错误。'
          ].filter(Boolean).join('\n');
          if (silentMin != null && silentMin >= 10) {
            suggested_action = { type: 'reroute', instruction: '', reason: 'Worker 超过 10 分钟无新输出，建议切换节点重跑或停止。' };
          }
        }
        return sendJson(res, 200, { reply, suggested_action, task_version: task.version, passport_id: pp?.id || null, inspection });
      }

      if (req.method === 'GET' && pathname === '/api/console/snapshot') {
        return sendJson(res, 200, {
          nodes: getNodesSnapshot(),
          active_tasks: store.listActiveTasks(),
          recent_tasks: store.listRecentTasks(24),
          recent_events: store.getRecentTelemetryEvents(50),
          layer_states: store.getLayerStates(),
          long_tasks: longTasks.list(),
          model_groups: getModelGroupHealth()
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
          long_tasks: longTasks.list(),
          nodes: getNodesSnapshot(),
          active_tasks: store.listActiveTasks(),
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
      if (urlObj.pathname === '/_magpie' || urlObj.pathname.startsWith('/_magpie/')) {
        if (!verify2faCookie(req.headers.cookie) && !checkBearer(req, urlObj)) {
          socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
          socket.destroy();
          return;
        }
        magpieProxy.proxyUpgrade(req, socket, head);
        return;
      }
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
    const prevConn = nodes.get(nodeId);
    const configuredNode = store.listRegisteredNodes().find(node => node.node_id === nodeId);
    const connNodeType = configuredNode?.node_type === 'cloud-worker' || _req?.headers?.['x-node-type'] === 'cloud-worker'
      ? 'cloud-worker' : (prevConn?.node_type || 'local');
    for (const pending of [...fsQueries.values()]) if (pending.nodeId === nodeId) pending.finish('local_node_reconnected');
    nodes.set(nodeId, {
      node_id: nodeId,
      node_type: connNodeType,
      active_workers: 0,
      max_workers: configuredNode?.configured_max_workers ?? configuredNode?.max_workers ?? (connNodeType === 'cloud-worker' ? 1 : 6),
      idle_seconds: 0,
      is_idle_ready: false,
      running_passports: [],
      execution_ready:false,
      workspace_modes: ['repository'],
      last_seen: Date.now(),
      offline_since: null,
      online: true,
      ws
    });
    broadcastSse('nodes', { nodes: getNodesSnapshot() });

    const removal=store.db.prepare("SELECT id FROM uninstall_requests WHERE node_id=? AND state='pending' LIMIT 1").get(nodeId);
    if (removal) sendToNode(nodeId,{type:'node.uninstall',request_id:removal.id});
    if (configuredNode?.configured_max_workers != null) sendToNode(nodeId, { type: 'node.configure', max_workers: configuredNode.configured_max_workers });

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

        if (nodes.get(nodeId)?.ws!==ws) return;
        if (msg.type === 'rpc.fs_result') {
          const pending = fsQueries.get(msg.request_id);
          if (pending?.nodeId === nodeId && pending.ws === ws) pending.finish(msg.error ? 'local_fs_query_failed' : null, msg.result);
          return;
        }
        if (msg.type === 'task.inspection') {
          const pending = inspections.get(msg.request_id);
          if (pending && pending.passport.node_id === nodeId && pending.passport.id === msg.passport_id
            && pending.passport.task_id === msg.task_id) pending.finish(msg.inspection);
          return;
        }
        if (msg.type === 'task.supervision.ack') {
          const pp = store.getPassport(msg.passport_id);
          if (pp && pp.node_id === nodeId && pp.task_id === msg.task_id) supervision.acknowledge(pp.id, msg.review_id, msg);
          return;
        }
        if (msg.type==='node.uninstall.ack') {
          if (!msg.request_id) return;
          const change=store.db.prepare("UPDATE uninstall_requests SET state=?,error=? WHERE id=? AND node_id=? AND state='pending'")
            .run(msg.ok===true?'completed':'failed',msg.error||null,msg.request_id,nodeId);
          if (change.changes && msg.ok===true) { store.revokeNode(nodeId); nodes.delete(nodeId); ws.close(1000,'uninstalled'); }
          broadcastSse('nodes',{nodes:getNodesSnapshot()}); return;
        }
        if (msg.type==='task.started') {
          const pp=store.getPassport(msg.passport_id);
          if (pp && pp.node_id===nodeId && pp.task_id===msg.task_id && ['issued','active'].includes(pp.status)) {
            store.updatePassportStatus(pp.id,'active');
            if (store.getTask(pp.task_id)?.status==='dispatched') store.updateTaskStatus(pp.task_id,'running');
            if (/^[a-f0-9]{40,64}$/i.test(msg.actual_base_commit||'')) store.db.prepare('UPDATE passports SET base_commit=COALESCE(base_commit,?),base_branch=COALESCE(base_branch,?) WHERE id=?')
              .run(msg.actual_base_commit,msg.base_branch||null,pp.id);
          }
          return;
        }
        if (msg.type === 'node.heartbeat') {
          const prev = nodes.get(nodeId) || {};
          const runningPassports = Array.isArray(msg.running_passports) ? msg.running_passports : null;
          for (const ppId of runningPassports || []) {
            const pp = store.getPassport(ppId);
            if (pp?.node_id === nodeId && ['revoked', 'expired'].includes(pp.status))
              sendToNode(nodeId, { type: 'task.abort', passport_id: pp.id, reason: 'passport_' + pp.status });
            if (pp && pp.node_id === nodeId && pp.status === 'issued') {
              store.updatePassportStatus(ppId, 'active');
              if (store.getTask(pp.task_id)?.status==='dispatched') store.updateTaskStatus(pp.task_id,'running');
            }
          }
          if (runningPassports) {
            const reported = new Set(runningPassports);
            const missing = store.db.prepare("SELECT * FROM passports WHERE node_id=? AND status IN ('issued','active') AND issued_at<?")
              .all(nodeId, Date.now() - 15000);
            for (const pp of missing) {
              if (reported.has(pp.id)) continue;
              // A finished runner may already be waiting for result delivery.
              // Preserve that evidence while releasing its execution slot.
              const result = store.db.prepare('SELECT outcome FROM task_results WHERE passport_id=?').get(pp.id);
              if (!result) settlement.record(pp, 'failed', 'executor_lost: 节点心跳确认执行器已不在运行');
              store.completePassportIfActive(pp.id, result?.outcome === 'done' ? 'completed' : 'expired');
              if (!result) emitTelemetry({ task_id: pp.task_id, passport_id: pp.id,
                layer: 'execution', module: nodeId, event: 'executor_lost', status: 'error',
                payload: { reason: 'passport_missing_from_heartbeat' } });
              void settlement.flush(pp.id).catch(() => {});
            }
          }
          const updated = {
            ...prev,
            node_id: nodeId,
            node_type: connNodeType,
            os: msg.os || prev.os || '',
            arch: typeof msg.arch === 'string' ? msg.arch : (prev.arch || ''),
            cpu_model: typeof msg.cpu_model === 'string' ? msg.cpu_model : (prev.cpu_model || ''),
            cpu_cores: typeof msg.cpu_cores === 'number' ? msg.cpu_cores : (prev.cpu_cores ?? null),
            load_1m: typeof msg.load_1m === 'number' ? msg.load_1m : (msg.load_1m === null ? null : (prev.load_1m ?? null)),
            uptime_sec: typeof msg.uptime_sec === 'number' ? msg.uptime_sec : (prev.uptime_sec ?? null),
            mem_total_bytes: typeof msg.mem_total_bytes === 'number' ? msg.mem_total_bytes : (prev.mem_total_bytes ?? null),
            mem_used_bytes: typeof msg.mem_used_bytes === 'number' ? msg.mem_used_bytes : (prev.mem_used_bytes ?? null),
            harnesses: (msg.harnesses && typeof msg.harnesses === 'object' && !Array.isArray(msg.harnesses)) ? msg.harnesses : (prev.harnesses || null),
            work_dir: msg.work_dir || prev.work_dir || '',
            active_workers: typeof msg.active_workers === 'number' ? msg.active_workers : 0,
            max_workers: typeof msg.max_workers === 'number' ? msg.max_workers : 6,
            execution_ready: msg.execution_ready,
            workspace_modes: Array.isArray(msg.workspace_modes)
              ? [...new Set(msg.workspace_modes.filter(mode => ['repository', 'host'].includes(mode)))]
              : ['repository'],
            missing_tools: Array.isArray(msg.missing_tools)? msg.missing_tools : [],
            reported_max_workers: typeof msg.max_workers === 'number' ? msg.max_workers : 6,
            idle_seconds: typeof msg.idle_seconds === 'number' ? msg.idle_seconds : 0,
            is_idle_ready: Boolean(msg.is_idle_ready),
            running_passports: runningPassports,
            last_seen: Date.now(),
            offline_since: null,
            online: true,
            ws
          };
          nodes.set(nodeId, updated);
          store.upsertNodeHeartbeat(updated);
          broadcastSse('heartbeat', {
            node_id: updated.node_id,
            node_type: updated.node_type,
            active_workers: updated.active_workers,
            max_workers: updated.max_workers,
            idle_seconds: updated.idle_seconds,
            is_idle_ready: updated.is_idle_ready,
            last_seen: updated.last_seen,
            ...getNodesSnapshot().find(node => node.node_id === nodeId)
          });
          scheduler.tick().catch(() => {});
          return;
        }

        if (msg.type === 'task.result') {
          if (!isNonEmptyString(msg.passport_id)) return;
          const pp=store.getPassport(msg.passport_id);
          if (!pp || pp.node_id!==nodeId || (msg.task_id && pp.task_id!==msg.task_id)) return;
          await settlement.receive(pp,msg);
        }
      } catch {
        // Isolate WS message errors from crashing the server
      }
    });

    ws.on('close', () => {
      for (const pending of [...fsQueries.values()]) if (pending.ws === ws) pending.finish('local_node_disconnected');
      const entry = nodes.get(nodeId);
      if (entry && entry.ws === ws) {
        entry.online = false;
        entry.offline_since = Date.now();
        entry.ws = null;
        if (!closed) broadcastSse('nodes', { nodes: getNodesSnapshot() });
      }
    });
  });

  async function start(port = Number(process.env.NERA_CLOUD_PORT || 8787), host = process.env.NERA_CLOUD_HOST || '127.0.0.1') {
    if (!apiToken && !allowInsecureDev) {
      throw new Error('NERA_API_TOKEN is required unless NERA_ALLOW_INSECURE_DEV=1');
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
    for (const pending of [...fsQueries.values()]) pending.finish('control_plane_stopped');
    for (const cancel of [...settlementWaits]) cancel();
    taskSettlementBus.clear();
    desktopNotifications.clear();
    await longTasks.stop();
    for (const pending of [...inspections.values()]) pending.finish({ state: 'unavailable' });
    await supervision.stop();
    settlement.stop();
    prCiWatcher?.stop();
    lightWorker.stop?.();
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
    taskSettlementBus,
    fsQueries,
    prCiWatcher,
    issueIngress,
    longTasks,
    mailBridge,
    emitTelemetry,
    getNodesSnapshot,
    sendToNode,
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
