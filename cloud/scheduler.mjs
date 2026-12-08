import crypto from 'node:crypto';
import { REPO_ROOT } from './db.mjs';

import { assembleTaskContext } from './task-context.mjs';
import { resolveTaskExecution, supportsWorkspaceMode } from './task-capabilities.mjs';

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
export function resolveMailboxTarget(value, subject, content, nodes, options = {}) {
  const target = value || 'auto';
  if (!['auto','cloud','local','cloud-worker'].includes(target) && !nodes.some(n => n.node_id === target)) {
    throw Object.assign(new Error('invalid_target_node'),{code:'invalid_target_node'});
  }
  const execution = resolveTaskExecution({ ...options.task, title: subject, body: content }, options);
  if (target === 'auto' && execution.issue_task) return 'cloud';
  if (target === 'cloud' && execution.requires_worker) return 'cloud-worker';
  return target;
}

export const CLOUD_FALLBACK_GRACE_MS = 30000;
export const GITHUB_TOKEN_TIMEOUT_MS = 5000;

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
  nowFn = Date.now,
  repoRoot = REPO_ROOT
}) {
  let timer = null;
  let running = false;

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
    const schedulingNodes = getNodes();
    const registeredNodes = typeof store.listRegisteredNodes === 'function' ? store.listRegisteredNodes() : [];
    const weightById = new Map(registeredNodes.map(node => [node.node_id, Number.isFinite(Number(node.weight)) ? Number(node.weight) : 5]));
    const limitById = new Map(registeredNodes.map(node => [node.node_id, node.configured_max_workers]));
    const onlineNodes = schedulingNodes.filter(node => isFreshNode(node, now)).map(node => ({
      ...node,
      node_type: node.node_type === 'cloud-worker' ? 'cloud-worker' : 'local',
      weight: weightById.get(node.node_id) ?? (Number.isFinite(Number(node.weight)) ? Number(node.weight) : 5),
      max_workers: Math.min(limitById.get(node.node_id) ?? node.max_workers ?? 6, node.dispatch_max_workers ?? node.max_workers ?? 6),
      reserved_workers: Math.max(node.active_workers ?? 0, store.countActivePassportsForNode(node.node_id), inTickReserved.get(node.node_id) ?? 0)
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
    const pickWith = (blocked) => {
      const isEligible = node => {
        if (blocked.has(node.node_id)) return false;
        if (expectedOs && node.os && node.os !== expectedOs) return false;
        if (!supportsWorkspaceMode(node, workspaceMode) || node.reserved_workers >= node.max_workers) return false;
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
      // 1. Cloud-direct tasks
      const cloudTasks = store.listQueuedTasks('cloud');
      for (const task of cloudTasks) {
        const execution = resolveTaskExecution(task, { store });
        // Also cover tasks queued before a restart and callers that bypass mailbox ingress.
        if (execution.requires_worker) {
          store.db.prepare(`UPDATE tasks SET target_node='cloud-worker',
            model_group=CASE WHEN engine='cloud-light' AND model_group='group/nera-brain' THEN NULL ELSE model_group END,
            engine=CASE WHEN engine='cloud-light' THEN NULL ELSE engine END,
            updated_at=? WHERE id=? AND status='queued'`)
            .run(nowFn(), task.id);
          continue;
        }
        emitTelemetry({
          task_id: task.id,
          layer: 'core',
          module: 'scheduler',
          event: 'activated',
          status: 'running',
          payload: { target_node: 'cloud', title: task.title }
        });
        // Run asynchronously so scheduler doesn't block
        runLight(execution);
      }

      // 2. Worker-dispatched tasks ('local', 'auto', 'cloud-worker', or specific node_id)
      const allNodes = getNodes();
      const specificNodeIds = Array.from(new Set(allNodes.map((n) => n.node_id).filter((id) => id && !['cloud', 'local', 'auto', 'cloud-worker'].includes(id))));
      const workerTasks = [
        ...store.listQueuedTasks('cloud-worker'),
        ...store.listQueuedTasks('local'),
        ...store.listQueuedTasks('auto'),
        ...specificNodeIds.flatMap((id) => store.listQueuedTasks(id))
      ].sort((a, b) => (a.priority - b.priority) || (a.created_at - b.created_at));
      if (workerTasks.length === 0) return;

      // Track total occupied slots, including work reported only by heartbeats.
      // Persisted Passport counts can lag that baseline during this tick.
      const inTickReserved = new Map();
      const attempts = await Promise.allSettled(workerTasks.map(async task => {
        const orphans = store.revokeTaskPassports?.(task.id) || [];
        for (const old of orphans) sendToNode(old.node_id, { type: 'task.abort', passport_id: old.id, task_id: old.task_id, reason: 'passport_superseded' });
        const execution = resolveTaskExecution(task, { store });
        const { node: initialNode, onlineNodes, inLocalDisconnectGrace } = schedulingState(task, execution.workspace_mode, inTickReserved);
        let node = initialNode;
        if (!node) {
          if (task.target_node === 'auto' && task.source === 'mailbox' && !onlineNodes.length && !inLocalDisconnectGrace
            && !execution.requires_worker && taskAvoidNodes(task).size === 0) {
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
        node = schedulingState(task, execution.workspace_mode, inTickReserved).node;
        if (!node) return;
        // No await between checking capacity, reserving it and issuing work.
        const priorReserved = inTickReserved.get(node.node_id) ?? 0;
        inTickReserved.set(node.node_id, node.reserved_workers + 1);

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
            status: 'issued'
          });

          const context = assembleTaskContext({ ...promptTask(execution), workspace_mode: execution.workspace_mode }, { repoRoot, store, history: execution.history, includePersona: false });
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
              requires_acceptance: ['github_issue','self_iter'].includes(task.source),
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
