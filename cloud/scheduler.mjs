import crypto from 'node:crypto';
import { REPO_ROOT } from './db.mjs';

import { assembleTaskContext } from './task-context.mjs';
import { resolveTaskExecution, supportsWorkspaceMode } from './task-capabilities.mjs';
import { areDependenciesSatisfied } from './task-graph.mjs';

export function assembleTaskPrompt(task, options) { return assembleTaskContext(task, options).text; }
export function isFreshNode(node, now = Date.now()) {
  return Boolean(node.online && node.execution_ready !== false && now - (node.last_seen || 0) <= 30000);
}
export function taskAvoidNodes(task) {
  const parse = value => {
    try { return Array.isArray(value) ? value : JSON.parse(value || '[]'); } catch { return []; }
  };
  return new Set([task.avoid_nodes, task.excluded_nodes].flatMap(value => {
    const parsed = parse(value);
    return Array.isArray(parsed) ? parsed.filter(id => typeof id === 'string') : [];
  }));
}

export function recoveryNodes(task, workspaceMode, nodes, now = Date.now()) {
  const excluded = taskAvoidNodes(task);
  const hintText = `${task.title || ''}\n${task.body || ''}`;
  const pinnedNode = !['auto', 'local', 'cloud-worker', 'cloud'].includes(task.target_node)
    ? nodes.find(n => n.node_id === task.target_node)
    : null;
  const expectedOs = workspaceMode === 'host'
    ? (/[A-Za-z]:\\/.test(hintText) ? 'win32'
      : (/\/Users\//.test(hintText) ? 'darwin'
      : (/\/home\//.test(hintText) ? 'linux' : (pinnedNode?.os || null))))
    : null;
  return nodes.filter(node => isFreshNode(node, now) && !excluded.has(node.node_id)
    && supportsWorkspaceMode(node, workspaceMode)
    && (!expectedOs || !node.os || node.os === expectedOs)
    && (task.target_node !== 'local' || node.node_type !== 'cloud-worker')
    && (task.target_node !== 'cloud-worker' || node.node_type === 'cloud-worker')
    && (node.max_workers ?? 6) > 0);
}
const DIRECT_AUTO_WORKER_SOURCES = new Set(['gate_research', 'gate_repair', 'infra_repair', 'signal_bus']);

function hasNodeList(raw) {
  if (!raw || raw === '[]') return false;
  if (Array.isArray(raw)) return raw.length > 0;
  try { const arr = JSON.parse(raw); return Array.isArray(arr) && arr.length > 0; } catch { return false; }
}

export function shouldRouteAutoToBrain(task) {
  return task?.target_node === 'auto'
    && !task.parent_task_id
    && !task.node_selector_json
    && !hasNodeList(task.excluded_nodes)
    && !hasNodeList(task.avoid_nodes)
    && !DIRECT_AUTO_WORKER_SOURCES.has(task.source)
    && (!task.node_kind || task.node_kind === 'exec');
}

export function resolveMailboxTarget(value, subject, content, nodes, options = {}) {
  const target = value || 'auto';
  if (!['auto','cloud','local','cloud-worker'].includes(target) && !nodes.some(n => n.node_id === target)) {
    throw Object.assign(new Error('invalid_target_node'),{code:'invalid_target_node'});
  }
  if (target === 'auto' && !options.task?.parent_task_id) return 'cloud';
  return target;
}

export const CLOUD_FALLBACK_GRACE_MS = 30000;
export const GITHUB_TOKEN_TIMEOUT_MS = 5000;

export function resolveRequiresAcceptance(task) {
  if (task?.requires_acceptance != null) return Boolean(task.requires_acceptance);
  const isPatrol = Boolean(task?.long_task_id) && /巡检|patrol|接单|派单/i.test(`${task?.title || ''}\n${task?.body || ''}`);
  return ['github_issue', 'self_iter'].includes(task?.source) && !isPatrol;
}

export function parseNodeSelector(task) {
  const raw = task?.node_selector_json ?? task?.node_selector;
  if (!raw) return null;
  if (typeof raw === 'object' && !Array.isArray(raw)) return raw;
  if (typeof raw !== 'string') return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function matchesNodeSelector(node, selector) {
  if (!selector) return true;
  if (selector.os && node.os && node.os !== selector.os) return false;
  if (selector.os && !node.os) return false;
  if (selector.arch && node.arch !== selector.arch) return false;
  if (selector.node_type && node.node_type !== selector.node_type) return false;
  if (selector.workspace_mode && !supportsWorkspaceMode(node, selector.workspace_mode)) return false;
  if (selector.has_gpu !== undefined && Boolean(node.has_gpu) !== Boolean(selector.has_gpu)) return false;
  if (Array.isArray(selector.tags) && selector.tags.length > 0) {
    const nodeTags = new Set(Array.isArray(node.tags) ? node.tags.map(String) : []);
    if (!selector.tags.every(tag => nodeTags.has(String(tag)))) return false;
  }
  return true;
}

export function taskSlotCost(task, workspaceMode = task?.workspace_mode) {
  if (task?.requires_acceptance === 0 || task?.requires_acceptance === false) return 1;
  if (task?.model_group === 'group/coding-heavy' || resolveRequiresAcceptance(task)) return 3;
  if (workspaceMode === 'repository') return 2;
  return 1;
}

export function createScheduler({
  store,
  lightWorker,
  getNodes,
  sendToNode,
  getGithubToken = async () => '',
  emitTelemetry = () => {},
  onTaskDispatched = () => {},
  maintain = async () => {},
  intervalMs = 5000,
  cloudFallbackGraceMs = CLOUD_FALLBACK_GRACE_MS,
  githubTokenTimeoutMs = GITHUB_TOKEN_TIMEOUT_MS,
  avoidCooldownMs = 120000,
  maxRepoConcurrency = Number(process.env.NERA_MAX_REPO_CONCURRENCY ?? 2),
  nowFn = Date.now,
  repoRoot = REPO_ROOT,
  dependenciesSatisfied = null,
  runSpecAudit = null
}) {
  let timer = null;
  let running = false;
  const unmatchedTelemetryAt = new Map();

  const canDispatch = taskId => {
    try {
      if (typeof dependenciesSatisfied === 'function') return dependenciesSatisfied(taskId) !== false;
      return areDependenciesSatisfied(store, taskId);
    } catch { return true; }
  };

  const promptTask = execution => execution.inherited_from
    ? { ...execution.task, title: execution.intent_title, body: execution.intent_body }
    : execution.task;

  function runLight(execution) {
    if (store.isTaskDispatchable && !store.isTaskDispatchable(execution.task)) return;
    return lightWorker.runTask(promptTask(execution)).catch(() => {});
  }

  async function boundedGithubToken(repo, task) {
    const controller = new AbortController();
    const configured = Number(githubTokenTimeoutMs);
    const timeoutMs = Number.isFinite(configured) && configured > 0 ? Math.min(configured, 60000) : GITHUB_TOKEN_TIMEOUT_MS;
    let timeout;
    try {
      return await Promise.race([
        Promise.resolve().then(() => getGithubToken(repo, { signal: controller.signal })).catch(() => ''),
        new Promise(resolve => {
          timeout = setTimeout(() => {
            controller.abort(new Error('github_credential_timeout'));
            emitTelemetry({ task_id: task.id, layer: 'core', module: 'scheduler', event: 'github_credential_timeout', status: 'error', payload: { repo, timeout_ms: timeoutMs } });
            resolve('');
          }, timeoutMs);
        })
      ]);
    } finally { clearTimeout(timeout); }
  }

  function schedulingState(task, workspaceMode, inTickReserved = new Map()) {
    const now = nowFn();
    const slotCost = taskSlotCost(task, workspaceMode);
    const schedulingNodes = getNodes();
    const registeredNodes = typeof store.listRegisteredNodes === 'function' ? store.listRegisteredNodes() : [];
    const weightById = new Map(registeredNodes.map(node => [node.node_id, Number.isFinite(Number(node.weight)) ? Number(node.weight) : 5]));
    const limitById = new Map(registeredNodes.map(node => [node.node_id, node.configured_max_workers]));
    const activeSlotSumForNode = nodeId => {
      if (typeof store.db?.prepare !== 'function') return store.countActivePassportsForNode(nodeId);
      try {
        const rows = store.db.prepare(
          "SELECT t.source, COALESCE(p.model_group, t.model_group) AS model_group, COALESCE(p.workspace_mode, t.workspace_mode) AS workspace_mode, COALESCE(p.requires_acceptance, t.requires_acceptance) AS requires_acceptance, t.long_task_id, t.title, t.body FROM passports p JOIN tasks t ON t.id=p.task_id WHERE p.node_id=? AND p.status IN ('issued','active')"
        ).all(nodeId);
        return rows.reduce((sum, row) => sum + taskSlotCost(row, row.workspace_mode), 0);
      } catch {
        return store.countActivePassportsForNode(nodeId);
      }
    };
    const onlineNodes = schedulingNodes.filter(node => isFreshNode(node, now)).map(node => ({
      ...node,
      node_type: node.node_type === 'cloud-worker' ? 'cloud-worker' : 'local',
      weight: weightById.get(node.node_id) ?? (Number.isFinite(Number(node.weight)) ? Number(node.weight) : 5),
      max_workers: Math.min(limitById.get(node.node_id) ?? node.max_workers ?? 6, node.dispatch_max_workers ?? node.max_workers ?? 6),
      reserved_workers: Math.max(node.active_workers ?? 0, activeSlotSumForNode(node.node_id), inTickReserved.get(node.node_id) ?? 0)
    }));
    const sortByPriority = (first, second) => ((second.weight - second.reserved_workers) - (first.weight - first.reserved_workers)) || (first.reserved_workers - second.reserved_workers) || String(first.node_id).localeCompare(String(second.node_id));
    const localNodes = onlineNodes.filter(node => node.node_type !== 'cloud-worker').sort(sortByPriority);
    const cloudWorkerNodes = onlineNodes.filter(node => node.node_type === 'cloud-worker').sort(sortByPriority);
    const latestLocalOfflineAt = Math.max(0, ...schedulingNodes.filter(node => node.node_type !== 'cloud-worker' && !node.online).map(node => node.offline_since || node.last_seen || 0));
    const inLocalDisconnectGrace = localNodes.length === 0 && latestLocalOfflineAt > 0 && now - latestLocalOfflineAt < cloudFallbackGraceMs;
    const hardExcluded = new Set((() => {
      try { const p = Array.isArray(task.excluded_nodes) ? task.excluded_nodes : JSON.parse(task.excluded_nodes || '[]'); return Array.isArray(p) ? p.filter(id => typeof id === 'string') : []; } catch { return []; }
    })());
    const excluded = taskAvoidNodes(task);
    const hintText = `${task.title || ''}\n${task.body || ''}`;
    const expectedOs = workspaceMode === 'host' && task.target_node === 'auto'
      ? (/[A-Za-z]:\\/.test(hintText) ? 'win32' : (/\/Users\//.test(hintText) ? 'darwin' : (/\/home\//.test(hintText) ? 'linux' : null)))
      : null;
    const selector = parseNodeSelector(task);
    const pickWith = (blocked) => {
      const isEligible = node => {
        if (blocked.has(node.node_id)) return false;
        if (expectedOs && node.os && node.os !== expectedOs) return false;
        if (!matchesNodeSelector(node, selector)) return false;
        if (!supportsWorkspaceMode(node, workspaceMode)) return false;
        if (node.max_workers <= 0) return false;
        if (node.reserved_workers > 0 && node.reserved_workers + slotCost > node.max_workers) return false;
        if (node.node_type === 'cloud-worker') return true;
        const idleReady = Boolean(node.is_idle_ready) && (node.idle_seconds ?? 0) > 900 && node.reserved_workers === 0;
        return idleReady || (task.priority <= 1 && task.is_long_running !== 1);
      };
      if (task.target_node === 'local') return localNodes.find(isEligible);
      if (task.target_node === 'cloud-worker') return cloudWorkerNodes.find(isEligible);
      if (task.target_node && task.target_node !== 'auto') return onlineNodes.find(node => node.node_id === task.target_node && isEligible(node));
      return localNodes.find(isEligible) || (!inLocalDisconnectGrace && cloudWorkerNodes.find(isEligible));
    };
    let node = pickWith(excluded);
    if (!node && excluded.size > hardExcluded.size && now - (task.updated_at || 0) >= avoidCooldownMs) {
      node = pickWith(hardExcluded);
    }
    if (!node && excluded.size > 0 && workspaceMode !== 'host'
      && (now - (task.updated_at || 0) >= avoidCooldownMs || localNodes.every(n => excluded.has(n.node_id)))) {
      node = pickWith(new Set());
    }
    return { node, onlineNodes, inLocalDisconnectGrace };
  }

  async function tick() {
    if (running) return;
    running = true;
    try {
      await maintain();
      // 1. Cloud-direct tasks ('cloud' and root 'auto' tasks routed to Brain Triage)
      const cloudTasks = [
        ...store.listQueuedTasks('cloud'),
        ...store.listQueuedTasks('auto').filter(shouldRouteAutoToBrain)
      ];
      for (const task of cloudTasks) {
        // A subtask waits for every upstream dependency to reach done.
        if (!canDispatch(task.id)) continue;
        const execution = resolveTaskExecution(task, { store });
        emitTelemetry({
          task_id: task.id,
          layer: 'core',
          module: 'scheduler',
          event: 'activated',
          status: 'running',
          payload: { target_node: 'cloud', title: task.title, node_kind: task.node_kind || 'exec' }
        });
        if (task.node_kind === 'spec_audit' && typeof runSpecAudit === 'function') {
          void Promise.resolve().then(() => runSpecAudit(task)).catch(() => {});
          continue;
        }
        // Run asynchronously so scheduler doesn't block
        runLight(execution);
      }

      // 2. Worker-dispatched tasks ('local', 'auto', 'cloud-worker', or specific node_id)
      const allNodes = getNodes();
      const specificNodeIds = Array.from(new Set(allNodes.map((n) => n.node_id).filter((id) => id && !['cloud', 'local', 'auto', 'cloud-worker'].includes(id))));
      const workerTasks = [
        ...store.listQueuedTasks('cloud-worker'),
        ...store.listQueuedTasks('local'),
        ...store.listQueuedTasks('auto').filter((t) => !shouldRouteAutoToBrain(t)),
        ...specificNodeIds.flatMap((id) => store.listQueuedTasks(id))
      ].sort((a, b) => (a.priority - b.priority) || (a.created_at - b.created_at));
      if (workerTasks.length === 0) return;

      // Track total occupied slots, including work reported only by heartbeats.
      // Persisted Passport counts can lag that baseline during this tick.
      const inTickReserved = new Map();
      const activeRepoCounts = new Map();
      if (typeof store.db?.prepare === 'function' && maxRepoConcurrency > 0) {
        try {
          for (const row of store.db.prepare("SELECT * FROM tasks WHERE status IN ('dispatched','running','accepting')").all()) {
            const exec = resolveTaskExecution(row, { store });
            const key = exec.workspace_mode === 'repository' && exec.repository?.repo
              ? String(exec.repository.repo).trim().toLowerCase()
              : '';
            if (key) activeRepoCounts.set(key, (activeRepoCounts.get(key) ?? 0) + 1);
          }
        } catch {}
      }
      const attempts = await Promise.allSettled(workerTasks.map(async task => {
        if (!canDispatch(task.id)) return;
        const orphans = store.revokeTaskPassports?.(task.id) || [];
        for (const old of orphans) sendToNode(old.node_id, { type: 'task.abort', passport_id: old.id, task_id: old.task_id, reason: 'passport_superseded' });
        const execution = resolveTaskExecution(task, { store });
        const repoKey = execution.workspace_mode === 'repository' && execution.repository?.repo
          ? execution.repository.repo.toLowerCase()
          : '';
        if (repoKey && maxRepoConcurrency > 0 && (activeRepoCounts.get(repoKey) ?? 0) >= maxRepoConcurrency) return;
        const { node: initialNode, onlineNodes, inLocalDisconnectGrace } = schedulingState(task, execution.workspace_mode, inTickReserved);
        let node = initialNode;
        if (!node) {
          const explicitTarget = task.target_node && !['auto', 'local', 'cloud-worker', 'cloud'].includes(task.target_node);
          const selector = parseNodeSelector(task);
          if (explicitTarget || selector) {
            const now = nowFn();
            const last = unmatchedTelemetryAt.get(task.id) || 0;
            if (now - last >= 60000) {
              unmatchedTelemetryAt.set(task.id, now);
              emitTelemetry({
                task_id: task.id,
                layer: 'core',
                module: 'scheduler',
                event: 'node_selector_unmatched',
                status: 'idle',
                payload: {
                  target_node: task.target_node,
                  node_selector: selector,
                  online_nodes: onlineNodes.map(n => ({ node_id: n.node_id, os: n.os, arch: n.arch || null, node_type: n.node_type }))
                }
              });
            }
          }
          if (task.target_node === 'auto' && task.source === 'mailbox' && !onlineNodes.length && !inLocalDisconnectGrace
            && !execution.requires_worker && taskAvoidNodes(task).size === 0 && !selector) {
            runLight(execution);
          }
          return;
        }

        const repository = execution.workspace_mode === 'repository' ? execution.repository : {};
        const githubToken = execution.workspace_mode === 'repository' ? await boundedGithubToken(repository.repo, task) : '';
        if (typeof store.getTask === 'function') {
          const current = store.getTask(task.id);
          if (current?.status !== 'queued' || current.version !== task.version || (store.isTaskDispatchable && !store.isTaskDispatchable(current))) return;
        }
        // Credentials may take seconds: recheck availability and reservations before issuing.
        if (repoKey && maxRepoConcurrency > 0 && (activeRepoCounts.get(repoKey) ?? 0) >= maxRepoConcurrency) return;
        node = schedulingState(task, execution.workspace_mode, inTickReserved).node;
        if (!node) return;
        // No await between checking capacity, reserving it and issuing work.
        const priorReserved = node.reserved_workers;
        const cost = taskSlotCost(task, execution.workspace_mode);
        inTickReserved.set(node.node_id, priorReserved + cost);
        if (repoKey) activeRepoCounts.set(repoKey, (activeRepoCounts.get(repoKey) ?? 0) + 1);

        let passport;
        let dispatched = false;
        try {
          const isCloudWorker = node.node_type === 'cloud-worker';
          const isIdleReady = isCloudWorker || (
            Boolean(node.is_idle_ready)
            && (node.idle_seconds ?? 0) > 900
            && node.reserved_workers === 0
          );

          const isBackground = isIdleReady && (task.priority === 2 || task.is_long_running === 1);
          // A task may carry light-worker defaults from an earlier ingress decision.
          const workerEngine = task.engine === 'cloud-light' ? null : task.engine;
          const workerModelGroup = task.engine === 'cloud-light' && task.model_group === 'group/nera-brain'
            ? null : task.model_group;
          const modelGroup = isBackground
            ? 'group/idle-bg'
            : (workerModelGroup || (task.priority === 0 ? 'group/coding-heavy' : 'group/coding-fast'));
          const engine = execution.task_scope.mode === 'read_only' ? 'claude-p'
            : workerEngine || (task.priority === 0 ? 'claude-team' : 'claude-p');
          const selfIterRetry = task.source === 'self_iter' && (task.version > 1 || (typeof store.db?.prepare === 'function'
            && store.db.prepare('SELECT 1 FROM passports WHERE task_id=? LIMIT 1').get(task.id)));
          const worktreeBranch = task.source === 'self_iter'
            ? `self-iter/${task.id}${selfIterRetry ? `-v${task.version || 1}` : ''}`
            : (task.is_long_running ? `nera/${task.id}-${crypto.randomUUID().slice(0, 6)}` : `nera/${task.id}${task.ci_fix_attempts ? '-ci' + task.ci_fix_attempts : ''}`);

          const requiresAcceptance = resolveRequiresAcceptance(task);
          const nodeKind = task.node_kind || 'exec';
          passport = store.createPassport({
            ...repository,
            workspace_mode: execution.workspace_mode,
            task_id: task.id,
            node_id: node.node_id,
            engine,
            model_group: modelGroup,
            worktree_branch: worktreeBranch,
            max_duration_sec: task.is_long_running ? 7200 : 1800,
            max_tokens: 0,
            node_kind: nodeKind,
            requires_acceptance: requiresAcceptance ? 1 : 0,
            status: 'issued'
          });

          const context = assembleTaskContext({ ...promptTask(execution), workspace_mode: execution.workspace_mode }, { repoRoot, store, history: execution.history });
          // Keep the mandatory self-iteration instructions aligned with the
          // assigned branch when a previous worktree must remain for review.
          if (task.source === 'self_iter') context.text = context.text.replace(
            `Work on self-iter/${task.id}.`, `Work on ${worktreeBranch}.`);
          dispatched = sendToNode(node.node_id, {
            type: 'task.dispatch',
            passport: {
              id: passport.id,
              task_id: task.id,
              engine: passport.engine,
              model_group: passport.model_group,
              ...repository,
              workspace_mode: execution.workspace_mode,
              task_scope: execution.task_scope,
              node_kind: nodeKind,
              requires_acceptance: requiresAcceptance,
              worktree_branch: worktreeBranch,
              github_token: githubToken || undefined,
              magpie_host: (process.env.NERA_PUBLIC_MAGPIE_URL || process.env.NERA_PUBLIC_URL || 'https://nera.example.com').replace(/\/$/, ''),
              magpie_key: process.env.MAGPIE_CLIENT_KEY || undefined,
              prompt:context.text,
              max_duration_sec: passport.max_duration_sec,
              expires_at: passport.expires_at,
              timeout_policy: 'supervised',
              supervision_interval_sec: passport.max_duration_sec,
              max_tokens: passport.max_tokens
            }
          });

          if (dispatched) {
            store.updateTaskStatus(task.id, 'dispatched');
            onTaskDispatched(task, passport);
            emitTelemetry({
              task_id: task.id,
              passport_id: passport.id,
              layer: 'core',
              module: 'scheduler',
              event: 'completed',
              status: 'idle',
              payload: { node_id: node.node_id }
            });
            if (context.files.length) {
              emitTelemetry({
                task_id: task.id,
                passport_id: passport.id,
                layer: 'core',
                module: 'skills',
                event: 'completed',
                status: 'idle',
                payload: { files: context.files }
              });
            }
            emitTelemetry({
              task_id: task.id,
              passport_id: passport.id,
              layer: 'protocol',
              module: engine === 'claude-team' ? 'passport-team' : 'passport-p',
              event: 'activated',
              status: 'running',
              payload: { node_id: node.node_id, model_group: modelGroup, engine }
            });
          }
        } finally {
          if (!dispatched) {
            if (passport) store.completePassportIfActive(passport.id, 'revoked');
            inTickReserved.set(node.node_id, priorReserved);
            if (repoKey) activeRepoCounts.set(repoKey, Math.max(0, (activeRepoCounts.get(repoKey) ?? 1) - 1));
          }
        }
      }));
      const failed = attempts.find(attempt => attempt.status === 'rejected');
      if (failed) throw failed.reason;
    } finally {
      running = false;
    }
  }

  function start() {
    if (timer) return;
    timer = setInterval(() => {
      tick().catch(() => {});
    }, intervalMs);
    if (typeof timer.unref === 'function') timer.unref();
  }

  function stop() {
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
  }

  return { start, stop, tick };
}
