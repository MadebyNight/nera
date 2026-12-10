import http from 'node:http';
import crypto from 'node:crypto';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { NeraStore, REPO_ROOT, DEFAULT_DB_PATH } from './db.mjs';
import { createMailBridge } from './mail-bridge.mjs';
import { createLightWorker } from './light-worker.mjs';
import { createScheduler } from './scheduler.mjs';
import { resolveTaskExecution } from './task-capabilities.mjs';
import { createTaskSettlement } from './task-settlement.mjs';
import { createTaskSupervision } from './task-supervision.mjs';
import { createLongTaskManager } from './long-tasks.mjs';
import { createIssueIngress } from './issue-ingress.mjs';
import { createGateRunner } from '../nera_gate/runner.mjs';
import { createMagpieProxy } from './magpie-proxy.mjs';
import { createRepoCache, canonicalRepo } from './repo-cache.mjs';
import { createPrCiWatcher } from './pr-ci-watch.mjs';
import { createBrainToolBroker } from './brain-tool-broker.mjs';
import { createSignalBus } from './signal-bus.mjs';
import { syncMemoryFts } from './repo-memory.mjs';
import { spawnSubtasks, pivotTask } from './task-graph.mjs';
import { validateRepoQuery, validateRepoPath, SEARCH_BYTES, READ_BYTES } from '../local/repo-query.mjs';
import { handleStaticAuthRoutes } from './routes/static-auth.mjs';
import {
  createGithubAppJwt,
  getGithubAppInstallationToken,
  resolveGithubTokenCandidates,
  resolveGithubToken,
  resolveGithubTokenCandidatesAsync,
  resolveWorkingGithubToken,
  githubFetchWithFallback,
  syncGithubIssueStateLabel,
  parseIssueMeta,
  createGithubDelivery
} from './github-helpers.mjs';
import { HttpError, sendJson, createDispatchReceiptBuilder } from './routes/http-utils.mjs';
import { handleNodeRoutes } from './routes/nodes.mjs';
import { handleWebhookRoutes } from './routes/webhooks.mjs';
import { handleMcpRoutes } from './routes/mcp.mjs';
import { handleTaskRoutes } from './routes/tasks.mjs';
import { attachNodeWebSocket } from './ws-nodes.mjs';

export { createGithubAppJwt, getGithubAppInstallationToken, resolveGithubTokenCandidates, resolveGithubToken };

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
  const repoCache = createRepoCache({
    cacheDir: options.repoCacheDir || path.join(path.dirname(repoDbPath), 'repo-cache'),
    getToken: async (repo) => (await resolveGithubTokenCandidatesAsync(repo, fetchImpl, process.env, githubRequestOptions))[0] || ''
  });

  function acknowledgeInbox({ message_ids, thread_id }) {
    return { acknowledged_ids: store.ackInboxMessages(message_ids, thread_id) };
  }

  const mailBridge = options.mailBridge || createMailBridge(options.mailBridgeOptions);
  const gateRunner = options.gateRunner || createGateRunner({ fetchImpl, mailBridge: options.mailBridge || null, store });
  const sseClients = new Set();
  const nodes = new Map();
  const inspections = new Map();
  const fsQueries = new Map();
  const taskSettlementBus = new Map();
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
    const message = {
      type: 'task.notify',
      payload: { task_id: id, thread_id: thread_id || null, subject, status, summary, monitor_url: monitorUrl.toString() }
    };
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
      try {
        notifyDesktop({
          id: task.id, version: task.version, thread_id: task.thread_id,
          subject: task.title, status: settled.task_status, summary: settled.result_summary
        });
      } catch {}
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
    return {
      task_id: taskId,
      task_status: task.status,
      result_summary: row?.summary || task.result_summary,
      outbound_message_id: outbound?.id || null,
      artifacts_meta: { pr_url: row?.pr_url || null, evidence: JSON.parse(row?.evidence_json || 'null') }
    };
  }

  function waitForTaskSettlement(taskId, waitMs, req, res) {
    let resolveSettlement, resolveCancellation;
    const settlementPromise = new Promise((resolve) => { resolveSettlement = resolve; });
    const cancellationPromise = new Promise((resolve) => { resolveCancellation = resolve; });
    const timeoutController = new AbortController();
    const timeoutPromise = sleep(waitMs, null, { signal: timeoutController.signal }).catch((error) => {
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
    const onSettled = (value) => { resolveSettlement(value); cleanup(); };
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
    const stats = Object.fromEntries(groups.map((g) => [g, { group: g, status: 'idle', ok_count: 0, error_count: 0, last_error: null, last_provider: null, fallback: false, last_at: null }]));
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

  // A purpose-scoped, bounded read-only tool broker for control-plane cognition.
  function createTaskBrainBroker({ task = null, passport = null, purpose = 'brain' } = {}) {
    const repo = task?.target_repo || process.env.NERA_DEFAULT_REPO_URL || process.env.NERA_TASKS_REPO || '';
    return createBrainToolBroker({
      store, task, passport, purpose,
      readRepo: (operation, args) => readRepo(operation, args),
      getNodes: () => getNodesSnapshot(),
      emitTelemetry,
      ghRead: async ({ path: apiPath, query } = {}) => {
        const url = new URL('https://api.github.com' + apiPath);
        if (query && typeof query === 'object')
          for (const [name, value] of Object.entries(query)) if (value != null) url.searchParams.set(name, String(value));
        const response = await githubFetchWithFallback(url.toString(), { method: 'GET' }, repo, fetchImpl, githubRequestOptions);
        if (!response?.ok) throw new Error('gh_read_' + (response?.status || 'unavailable'));
        return await response.json();
      }
    });
  }

  const deliverGithub = createGithubDelivery({ store, fetchImpl, githubRequestOptions });
  const allowNoCiRepos = options.allowNoCiRepos || String(process.env.NERA_ALLOW_NO_CI_REPOS || '').split(',').map((s) => s.trim()).filter(Boolean);
  const prCiWatcher = ciWatchEnabled ? createPrCiWatcher({
    store, autoMerge: autoMergePr, allowNoCi: options.allowNoCi === true, allowNoCiRepos, noCiGraceMs: options.noCiGraceMs,
    decideCiAction: options.decideCiAction, fetchImpl, magpieUrl: options.magpieUrl, magpieKey: options.magpieKey,
    brainToolBrokerFactory: createTaskBrainBroker,
    decisionTimeoutMs: options.ciDecisionTimeoutMs, pollMs: options.ciPollMs, stopped: () => closed,
    request: (url, init, repo) => githubFetchWithFallback(url, init, repo, fetchImpl, githubRequestOptions),
    notifyTask: (task) => notifyDesktop({
      id: task.id, version: task.version, thread_id: task.thread_id,
      subject: task.title, status: task.status, summary: task.result_summary, kind: 'ci:' + task.result_summary
    }),
    schedule: () => queueMicrotask(() => { if (!closed) scheduler.tick().catch(() => {}); }),
    settleGithub: async (task, status, summary, watch, { signal }) => {
      const result = store.db.prepare('SELECT * FROM task_results WHERE passport_id=?').get(watch.passport_id)
        || store.db.prepare('SELECT * FROM task_results WHERE task_id=? AND pr_url IS NOT NULL ORDER BY rowid DESC LIMIT 1').get(task.id);
      const pp = store.getPassport(result?.passport_id || watch.passport_id);
      await deliverGithub(task, { ...result, passport_id: pp?.id || watch.passport_id, pr_url: result?.pr_url || watch.pr_url, outcome: status, summary }, pp, { signal, ciFinal: true });
    }
  }) : null;

  const settlement = createTaskSettlement({
    store, memoryDir, sendToNode, emitTelemetry, deliverGithub, mailBridge, stopped: () => closed, onSettled: publishTaskSettlement,
    getNodes: getNodesSnapshot, schedule: () => queueMicrotask(() => { if (!closed) scheduler.tick().catch(() => {}); }),
    decideExecutionRecovery: options.decideExecutionRecovery, fetchImpl, magpieUrl: options.magpieUrl, magpieKey: options.magpieKey,
    brainToolBrokerFactory: createTaskBrainBroker,
    recoveryTimeoutMs: options.recoveryTimeoutMs, repairCooldownMs: options.repairCooldownMs,
    onResearchSettled: (task, result) => (task.source === 'gate_repair' ? issueIngress.repairSettled(task, result) : issueIngress.researchSettled(task, result)),
    watchPr: prCiWatcher ? async (task, row, pp, opts) => {
      await deliverGithub(task, row, pp, { ...opts, watchOnly: true });
      if (store.db.prepare('SELECT outcome FROM task_results WHERE passport_id=?').get(pp.id)?.outcome === 'done') prCiWatcher.start(task, row, pp);
    } : null,
    retryMs: options.deliveryRetryMs, longIntervalMs: options.longIntervalMs, deliveryTimeoutMs: options.deliveryTimeoutMs
  });

  const lightWorker = options.lightWorker || createLightWorker({
    settlement, fetchImpl, retryMs: options.deliveryRetryMs,
    requestTimeoutMs: options.lightRequestTimeoutMs, maxRetries: options.lightMaxRetries,
    store, mailBridge, emitTelemetry,
    getGithubToken: async (ownerRepo, requestOptions = {}) => (await resolveGithubTokenCandidatesAsync(ownerRepo, fetchImpl, process.env, { ...githubRequestOptions, throwOnTransient: true, ...requestOptions }))[0] || '',
    handler: options.lightWorkerHandler,
    brainToolBrokerFactory: createTaskBrainBroker, brainMaxSteps: options.brainMaxSteps
  });

  const previousRevocationHandler = store.onPassportsRevoked;
  store.onPassportsRevoked = (passports) => {
    try { previousRevocationHandler?.(passports); } catch {}
    for (const pp of passports) {
      lightWorker.abort?.(pp.id, 'passport_superseded');
      sendToNode(pp.node_id, { type: 'task.abort', passport_id: pp.id, task_id: pp.task_id, reason: 'passport_superseded' });
    }
  };

  function sendToNode(nodeId, message) {
    if (message.type === 'task.result.ack' || message.type === 'task.abort') broadcastSse('nodes', { nodes: getNodesSnapshot() });
    const entry = nodes.get(nodeId);
    if (!entry || !entry.ws || entry.ws.readyState !== 1) return false;
    entry.ws.send(JSON.stringify(message));
    return true;
  }

  function queryLocalRepo(nodeId, operation, args) {
    const entry = nodes.get(nodeId);
    const registered = store.listRegisteredNodes().find((n) => n.node_id === nodeId);
    if (!entry?.online || entry.ws?.readyState !== 1 || entry.node_type !== 'local' || registered?.node_type !== 'local'
      || Date.now() - entry.last_seen > 30000
      || !registered || !store.db.prepare('SELECT token_hash FROM nodes WHERE node_id=? AND revoked_at IS NULL').get(nodeId)?.token_hash) {
      throw new Error('local_node_unavailable');
    }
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
      if (result.path !== args.path || typeof result.content !== 'string' || result.content.split('\n').length > 400) throw new Error('invalid_fs_result');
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
    return new Promise((resolve) => {
      const requestId = crypto.randomUUID();
      const finish = (value) => {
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
      if (!sendToNode(passport.node_id, { type: 'task.inspect', request_id: requestId, task_id: passport.task_id, passport_id: passport.id })) {
        finish({ state: 'unavailable' });
      }
    });
  }

  supervision = createTaskSupervision({
    store, emitTelemetry, fetchImpl, review: options.supervisionReview,
    reviewTimeoutMs: options.supervisionReviewTimeoutMs,
    brainToolBrokerFactory: createTaskBrainBroker,
    pivotTask: (targetStore, task, detail = {}) => pivotTask(targetStore, task,
      { ...detail, max_pivots: options.maxPivots ?? Number(process.env.NERA_MAX_PIVOTS ?? 3) }),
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
    const registered = new Map(store.listRegisteredNodes().map((node) => [node.node_id, node]));
    const ids = new Set([...registered.keys(), ...nodes.keys()]);
    return Array.from(ids, (nodeId) => {
      const { ws: _ws, ...live } = nodes.get(nodeId) || {};
      const saved = registered.get(nodeId) || {};
      const online = Boolean(live.online && Date.now() - (live.last_seen || 0) <= 30000);
      if (!online && saved.status === 'pending' && saved.last_seen == null) return null;
      const reservations = store.db.prepare("SELECT id FROM passports WHERE node_id=? AND status IN ('issued','active')").all(nodeId).map((p) => p.id);
      const reported = live.running_passports?.filter((id) => {
        const passport = store.getPassport(id);
        return !passport || ['issued', 'active'].includes(passport.status);
      });
      const occupiedWorkers = Array.isArray(reported)
        ? new Set([...reservations, ...reported]).size
        : Math.max(live.active_workers || 0, reservations.length);
      const weight = saved.weight ?? 5;
      return {
        ...saved, ...live, node_id: nodeId, online, weight,
        configured_max_workers: saved.configured_max_workers ?? null,
        reported_max_workers: live.reported_max_workers ?? saved.max_workers ?? null,
        max_workers_pending: Boolean(live.online && saved.configured_max_workers != null && live.reported_max_workers !== saved.configured_max_workers),
        dispatch_max_workers: Math.min(saved.configured_max_workers ?? live.max_workers ?? saved.max_workers ?? 6, live.reported_max_workers ?? saved.max_workers ?? live.max_workers ?? 6),
        max_workers: saved.configured_max_workers ?? live.max_workers ?? saved.max_workers ?? 6,
        active_workers: occupiedWorkers, occupied_workers: occupiedWorkers, effective_weight: weight - occupiedWorkers
      };
    }).filter(Boolean);
  }

  const longTasks = createLongTaskManager({
    store, emitTelemetry, fetchImpl,
    notifyTask: (parent) => notifyDesktop({
      id: parent.id, version: parent.version, thread_id: parent.thread_id,
      subject: parent.title, status: parent.state, summary: parent.last_error || parent.progress,
      monitorTaskId: parent.current_task_id, kind: 'long_task'
    }),
    onChange: () => { if (!closed) broadcastSse('long_tasks', { long_tasks: longTasks.list() }); },
    review: options.longTaskReview, nowFn: options.longTaskNowFn,
    reviewTimeoutMs: options.longTaskReviewTimeoutMs, retryMs: options.longTaskRetryMs,
    brainToolBrokerFactory: createTaskBrainBroker,
    spawnSubtasks: (targetStore, task, subtasks) => spawnSubtasks(targetStore, task, subtasks),
    pivotTask: (targetStore, task, detail = {}) => pivotTask(targetStore, task,
      { ...detail, max_pivots: options.maxPivots ?? Number(process.env.NERA_MAX_PIVOTS ?? 3) }),
    maxPivots: options.maxPivots ?? Number(process.env.NERA_MAX_PIVOTS ?? 3),
    abortWork: (passport, reason) => { lightWorker.abort?.(passport.id, reason); sendToNode(passport.node_id, { type: 'task.abort', passport_id: passport.id, reason }); }
  });

  function manageLongTask(id, action, args) {
    const parent = longTasks.manage(id, action, args);
    const task = action === 'stop' && parent.current_task_id ? store.getTask(parent.current_task_id) : null;
    if (task?.status === 'cancelled') {
      publishTaskSettlement({
        task_id: task.id, task_status: task.status, result_summary: task.result_summary,
        outbound_message_id: null, artifacts_meta: { pr_url: null, evidence: null }
      });
    }
    return parent;
  }

  const getGithubToken = async (ownerRepo, requestOptions = {}) => resolveWorkingGithubToken(ownerRepo, fetchImpl, process.env, { ...githubRequestOptions, ...requestOptions });

  try { syncMemoryFts(store, { memoryDir }); } catch {}

  let signalBus = null;
  let lastGithubWatchAt = 0;
  const githubWatchIntervalMs = options.githubWatchIntervalMs ?? 5 * 60 * 1000;

  const scheduler = createScheduler({
    store, lightWorker, getNodes: getNodesSnapshot, sendToNode,
    getGithubToken,
    emitTelemetry,
    runSpecAudit: async (auditTask) => {
      if (!auditTask || closed) return;
      store.updateTaskStatus(auditTask.id, 'running');
      try {
        const refMatch = String(auditTask.external_ref || auditTask.body || '').match(/github\.com\/([^/\s]+\/[^/\s]+)\/issues\/(\d+)/i);
        const repo = auditTask.target_repo || refMatch?.[1] || process.env.NERA_TASKS_REPO || 'MadebyNight/nera-tasks';
        const num = Number(refMatch?.[2] || 1);
        const result = await gateRunner.processIssue({
          number: num,
          title: auditTask.title,
          body: auditTask.body,
          html_url: auditTask.external_ref || `https://github.com/${repo}/issues/${num}`,
          repository: { full_name: repo },
          gate_task_id: auditTask.id
        });
        const handoff = { stage: result?.stage || 'unknown', reason: result?.reason || '', l1Result: result?.l1Result || null, l2Result: result?.l2Result || null };
        store.db.prepare('UPDATE tasks SET handoff_json=?,updated_at=? WHERE id=?').run(JSON.stringify(handoff), Date.now(), auditTask.id);
        const passed = result?.stage === 'passed';
        store.updateTaskStatus(auditTask.id, passed ? 'done' : 'failed', result?.reason || result?.stage || 'spec_audit_finished');
        if (!closed) queueMicrotask(() => { scheduler.tick().catch(() => {}); });
      } catch (err) {
        store.updateTaskStatus(auditTask.id, 'failed', err?.message || 'spec_audit_failed');
      }
    },
    maintain: async () => {
      supervision.tick();
      await settlement.tick();
      longTasks.tick();
      issueIngress.tick();
      prCiWatcher?.tick();
      if (signalBus) {
        signalBus.collectIdlePatrolSignal();
        signalBus.collectNodeHealthSignals();
        signalBus.collectDailyDigestSignal();
        if (Date.now() - lastGithubWatchAt >= githubWatchIntervalMs) {
          lastGithubWatchAt = Date.now();
          await signalBus.collectGithubWatchSignals().catch(() => {});
        }
        await signalBus.pollAndProcess().catch(() => {});
      }
    },
    onTaskDispatched: (task) => {
      broadcastSse('nodes', { nodes: getNodesSnapshot() });
      if (task.external_ref) syncGithubIssueStateLabel(task.external_ref, '状态：执行中', fetchImpl, githubRequestOptions).catch(() => {});
    },
    intervalMs: options.schedulerIntervalMs ?? 5000
  });

  const issueIngress = createIssueIngress({
    store, gateRunner, parseMeta: parseIssueMeta, emitTelemetry, stopped: () => closed, longTasks,
    maxRepairAttempts: options.gateRepairAttempts ?? Number(process.env.NERA_GATE_REPAIR_ATTEMPTS ?? 1),
    onPrEvent: (event, payload) => prCiWatcher?.handle(event, payload),
    notifyTask: (task) => notifyDesktop({ id: task.id, version: task.version, subject: task.title, status: task.status, summary: task.result_summary, kind: 'gate' }),
    configuredRepo: process.env.NERA_TASKS_REPO || 'MadebyNight/nera-tasks', gatePollMs: options.gatePollMs,
    gateMode: options.gateMode ?? process.env.NERA_GATE_MODE ?? 'strict',
    abortWork: (pp) => { lightWorker.abort?.(pp.id, 'issue_closed'); sendToNode(pp.node_id, { type: 'task.abort', passport_id: pp.id, reason: 'issue_closed' }); },
    fetchIssue: async (repo, number) => {
      const r = await githubFetchWithFallback(`https://api.github.com/repos/${repo}/issues/${number}`, {}, repo, fetchImpl, githubRequestOptions);
      if (!r?.ok) throw new Error('github_issue_fetch_' + (r?.status || 'unavailable'));
      return r.json();
    },
    schedule: () => queueMicrotask(() => { if (!closed) scheduler.tick().catch(() => {}); }),
    syncLabel: (ref, label) => syncGithubIssueStateLabel(ref, label, fetchImpl, githubRequestOptions)
  });

  const signalBusEnabled = options.signalBus === true
    ? true
    : (options.signalBus === false ? false : process.env.NERA_SIGNAL_BUS_ENABLED !== 'false');
  signalBus = !signalBusEnabled ? null : createSignalBus({
    store,
    getNodes: getNodesSnapshot,
    schedule: () => queueMicrotask(() => { if (!closed) scheduler.tick().catch(() => {}); }),
    emitTelemetry,
    readRepo,
    fetchImpl,
    getGithubToken,
    magpieUrl: options.magpieUrl ?? process.env.MAGPIE_URL ?? '',
    magpieKey: options.magpieKey ?? process.env.MAGPIE_CLIENT_KEY ?? '',
    watchRepos: options.watchRepos ?? process.env.NERA_WATCH_REPOS ?? '',
    dailyDigestTime: options.dailyDigestTime ?? process.env.NERA_DAILY_DIGEST_TIME ?? '08:30',
    evaluateSignal: options.evaluateSignal || null
  });

  const totpSecret = options.totpSecret ?? process.env.NERA_TOTP_SECRET ?? '';
  const sessionSecret = options.sessionSecret ?? process.env.NERA_SESSION_SECRET ?? crypto.randomBytes(32).toString('hex');
  const cookieTtlMs = 4 * 60 * 60 * 1000;
  const totpFailures = new Map();
  const magpieProxy = createMagpieProxy({ magpieWebUrl: options.magpieWebUrl, magpieWebKey: options.magpieWebKey });

  function issue2faCookieHeader() {
    const exp = Date.now() + cookieTtlMs;
    const sig = crypto.createHmac('sha256', sessionSecret).update(String(exp)).digest('hex');
    const secureAttr = process.env.NERA_INSECURE_COOKIE === '1' ? '' : '; Secure';
    return `nera_2fa=${encodeURIComponent(`${exp}.${sig}`)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${Math.floor(cookieTtlMs / 1000)}${secureAttr}`;
  }

  function verify2faCookie(cookieHeader) {
    if (!totpSecret) return allowInsecureDev;
    if (!cookieHeader) return false;
    const match = cookieHeader.match(/(?:^|;\s*)nera_2fa=([^;]+)/);
    if (!match) return false;
    let expStr, sig;
    try { [expStr, sig] = decodeURIComponent(match[1]).split('.'); } catch { return false; }
    if (!expStr || !sig) return false;
    const exp = Number(expStr);
    if (!Number.isFinite(exp) || exp <= Date.now()) return false;
    const expected = crypto.createHmac('sha256', sessionSecret).update(expStr).digest('hex');
    const a = Buffer.from(sig);
    const b = Buffer.from(expected);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  }

  function pathnameAllowCookie(p) {
    return p.startsWith('/api/console/') || p === '/api/nodes' || p.startsWith('/api/nodes/') || p.startsWith('/api/tasks/') || p === '/api/metrics/autonomy';
  }

  function checkBearer(req, urlObj) {
    if (pathnameAllowCookie(urlObj.pathname) && verify2faCookie(req.headers.cookie)) return true;
    if (!apiToken) return allowInsecureDev;
    const auth = req.headers.authorization || '';
    return auth === `Bearer ${apiToken}` || urlObj.searchParams.get('token') === apiToken;
  }

  const buildDispatchReceipt = createDispatchReceiptBuilder(store);

  const server = http.createServer(async (req, res) => {
    try {
      const urlObj = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
      const pathname = urlObj.pathname;

      const routeCtx = {
        store, nodes, options, githubSecret, allowInsecureDev, issueIngress, longTasks, manageLongTask,
        readRepo, getNodesSnapshot, sendToNode, broadcastSse, scheduler, emitTelemetry,
        waitForTaskSettlement, buildDispatchReceipt, acknowledgeInbox, lightWorker,
        publishTaskSettlement, readTaskSettlement, supervision, settlement, inspectPassport,
        getModelGroupHealth, sseClients, fetchImpl, checkBearer, isClosed: () => closed,
        apiToken, totpSecret, totpFailures, issue2faCookieHeader, verify2faCookie, magpieProxy,
        getGithubToken, configuredTasksRepo: process.env.NERA_TASKS_REPO || 'MadebyNight/nera-tasks',
        openspecBin: options.openspecBin || 'openspec'
      };
      if (await handleStaticAuthRoutes(req, res, pathname, urlObj, routeCtx)) return;
      if (await handleNodeRoutes(req, res, pathname, urlObj, routeCtx)) return;
      if (await handleWebhookRoutes(req, res, pathname, routeCtx)) return;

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
      routeCtx.telemetryNodeId = telemetryNodeId;

      if (req.method === 'GET' && pathname === '/api/metrics/autonomy') {
        const rawDays = Number(urlObj.searchParams.get('window_days') || 7);
        const windowDays = Number.isFinite(rawDays) ? Math.max(1, Math.min(90, Math.floor(rawDays))) : 7;
        const since = Date.now() - windowDays * 24 * 60 * 60 * 1000;
        const devTasks = store.db.prepare("SELECT id, status, pivot_count FROM tasks WHERE created_at >= ? AND source IN ('github_issue','self_iter','mailbox','signal_bus')").all(since);
        const totalSettled = devTasks.filter(t => ['done', 'failed'].includes(t.status)).length;
        const escalated = devTasks.filter(t => ['needs_input', 'waiting_clarification'].includes(t.status)).length;
        const acceptedFirstPass = store.db.prepare(
          "SELECT COUNT(DISTINCT task_id) AS n FROM telemetry_events WHERE ts >= ? AND module='acceptance' AND event='accepted' AND task_id NOT IN (SELECT DISTINCT task_id FROM telemetry_events WHERE ts >= ? AND module='acceptance' AND event='rejected')"
        ).get(since, since)?.n || 0;
        const acceptedTotal = store.db.prepare(
          "SELECT COUNT(DISTINCT task_id) AS n FROM telemetry_events WHERE ts >= ? AND module='acceptance' AND event IN ('accepted','rejected')"
        ).get(since)?.n || 0;
        const pivotedTasks = devTasks.filter(t => (t.pivot_count || 0) > 0);
        const pivotedDone = pivotedTasks.filter(t => t.status === 'done').length;
        const brainEvents = store.db.prepare(
          "SELECT task_id, event FROM telemetry_events WHERE ts >= ? AND layer='brain' AND module='tool-broker'"
        ).all(since);
        const brainDecisions = store.db.prepare(
          "SELECT COUNT(DISTINCT id) AS n FROM tasks WHERE created_at >= ? AND source IN ('nera_decision','reflector')"
        ).get(since)?.n || 0;
        const brainToolTasks = new Set(brainEvents.filter(e => e.event === 'tool_call').map(e => e.task_id).filter(Boolean));
        const memoriesAdded = store.db.prepare('SELECT COUNT(*) AS n FROM repo_memories WHERE updated_at >= ?').get(since)?.n || 0;
        const skillDrafts = store.db.prepare('SELECT COUNT(*) AS n FROM skill_candidates WHERE draft_path IS NOT NULL AND updated_at >= ?').get(since)?.n || 0;
        const reflectorEvents = store.db.prepare("SELECT payload_json FROM telemetry_events WHERE ts >= ? AND module='reflector' AND event='reflection_completed'").all(since);
        let judgmentsVerified = 0;
        for (const ev of reflectorEvents) {
          try { judgmentsVerified += Number(JSON.parse(ev.payload_json || '{}').judgments_verified || 0); } catch {}
        }
        const signalsConsumed = store.db.prepare("SELECT COUNT(*) AS n FROM signal_events WHERE status='done' AND updated_at >= ?").get(since)?.n || 0;
        const signalTasksSpawned = store.db.prepare("SELECT COUNT(*) AS n FROM signal_events WHERE result_task_id IS NOT NULL AND updated_at >= ?").get(since)?.n || 0;
        const deadLetters = store.db.prepare("SELECT COUNT(*) AS n FROM signal_events WHERE status='dead_letter' AND updated_at >= ?").get(since)?.n || 0;
        const draftPrs = store.db.prepare("SELECT COUNT(DISTINCT tr.pr_url) AS n FROM task_results tr JOIN tasks t ON t.id=tr.task_id WHERE t.source='signal_bus' AND tr.pr_url IS NOT NULL AND tr.created_at >= ?").get(since)?.n || 0;
        return sendJson(res, 200, {
          window_days: windowDays,
          first_pass_acceptance_rate: acceptedTotal ? Number((acceptedFirstPass / acceptedTotal).toFixed(4)) : 0,
          human_escalation_rate: (totalSettled + escalated) ? Number((escalated / (totalSettled + escalated)).toFixed(4)) : 0,
          brain_tool_hit_rate: brainDecisions ? Number((Math.min(1, brainToolTasks.size / brainDecisions)).toFixed(4)) : (brainToolTasks.size ? 1 : 0),
          avg_brain_tool_steps: brainToolTasks.size ? Number((brainEvents.filter(e => e.event === 'tool_call').length / brainToolTasks.size).toFixed(2)) : 0,
          pivot_recovery_rate: pivotedTasks.length ? Number((pivotedDone / pivotedTasks.length).toFixed(4)) : 0,
          memory_reflector_stats: { memories_added: memoriesAdded, judgments_verified: judgmentsVerified, skill_drafts_created: skillDrafts },
          signal_autonomy_summary: { signals_consumed: signalsConsumed, tasks_spawned: signalTasksSpawned, draft_prs: draftPrs, dead_letters: deadLetters }
        });
      }

      if (await handleMcpRoutes(req, res, pathname, routeCtx)) return;
      if (await handleTaskRoutes(req, res, pathname, urlObj, routeCtx)) return;

      sendJson(res, 404, { error: 'not_found' });
    } catch (err) {
      if (err instanceof HttpError) return sendJson(res, err.status, { error: err.code });
      sendJson(res, 500, { error: 'internal_error' });
    }
  });

  const wss = attachNodeWebSocket({
    server, store, nodes, fsQueries, inspections, supervision, settlement, scheduler,
    emitTelemetry, sendToNode, getNodesSnapshot, broadcastSse, magpieProxy,
    verify2faCookie, checkBearer, nodeSecret, allowInsecureDev, isClosed: () => closed
  });

  async function start(port = Number(process.env.NERA_CLOUD_PORT || 8787), host = process.env.NERA_CLOUD_HOST || '127.0.0.1') {
    if (!apiToken && !allowInsecureDev) throw new Error('NERA_API_TOKEN is required unless NERA_ALLOW_INSECURE_DEV=1');
    store.pruneOldTelemetryEvents();
    pruneTimer = setInterval(() => { try { store.pruneOldTelemetryEvents(); } catch {} }, 60 * 60 * 1000);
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
    if (pruneTimer) { clearInterval(pruneTimer); pruneTimer = null; }
    for (const res of sseClients) { try { res.end(); } catch {} }
    sseClients.clear();
    for (const client of wss.clients) { try { client.terminate(); } catch {} }
    wss.close();
    if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    store.close();
  }

  return {
    server, wss, store, scheduler, lightWorker, taskSettlementBus, fsQueries, prCiWatcher,
    issueIngress, longTasks, mailBridge, signalBus, emitTelemetry, getNodesSnapshot, sendToNode, start, stop
  };
}

if (process.argv[1] && path.resolve(fileURLToPath(import.meta.url)) === path.resolve(process.argv[1])) {
  const app = createCloudServer();
  app.start().then(({ host, port }) => { console.log(`[nera-cloud] listening on http://${host}:${port}`); });
}
