import crypto from 'node:crypto';

export const DEFAULT_MAX_DEPTH = 3;
export const DEFAULT_MAX_ACTIVE_SUBTASKS = 12;
export const DEFAULT_MAX_PIVOTS = 3;
const ACTIVE_STATUSES = ['queued', 'dispatched', 'running', 'accepting', 'retry_pending', 'recovering'];

function invalid(code, message = code) {
  return Object.assign(new Error(message), { code });
}

function numberOption(value, fallback, name) {
  if (value == null) return fallback;
  if (!Number.isInteger(value) || value < 0) throw invalid('invalid_' + name);
  return value;
}

// Run inside a savepoint so callers may already hold an outer transaction.
function withSavepoint(store, name, operation) {
  store.db.exec('SAVEPOINT ' + name);
  try {
    const value = operation();
    store.db.exec('RELEASE ' + name);
    return value;
  } catch (error) {
    try { store.db.exec('ROLLBACK TO ' + name + '; RELEASE ' + name); } catch {}
    throw error;
  }
}

function activeSubtaskCount(store, rootId) {
  return store.db.prepare(
    `SELECT COUNT(*) AS n FROM tasks WHERE (root_task_id=? OR id=?) AND status IN (${ACTIVE_STATUSES.map(() => '?').join(',')})`
  ).get(rootId, rootId, ...ACTIVE_STATUSES).n;
}

function dependencyEdges(store, rootId) {
  const ids = new Set([rootId, ...store.db.prepare('SELECT id FROM tasks WHERE root_task_id=?').all(rootId).map(row => row.id)]);
  const edges = new Map();
  for (const row of store.db.prepare('SELECT task_id,depends_on FROM task_dependencies').all()) {
    if (!ids.has(row.task_id) || !ids.has(row.depends_on)) continue;
    if (!edges.has(row.task_id)) edges.set(row.task_id, new Set());
    edges.get(row.task_id).add(row.depends_on);
  }
  return { ids, edges };
}

function assertAcyclic(edges) {
  const state = new Map();
  const visit = node => {
    const status = state.get(node);
    if (status === 'visiting') throw invalid('dependency_cycle_detected');
    if (status === 'done') return;
    state.set(node, 'visiting');
    for (const next of edges.get(node) || []) visit(next);
    state.set(node, 'done');
  };
  for (const node of edges.keys()) visit(node);
}

function resolveDependency(reference, created, store) {
  const key = String(reference);
  if (created.has(key)) return created.get(key).id;
  const task = store.getTask(key);
  if (!task) throw invalid('unknown_dependency', 'unknown dependency: ' + key);
  return task.id;
}

export const TASK_NODE_KINDS = ['exec', 'spec_audit', 'accept', 'ci_watch'];
const ALLOWED_NODE_SELECTOR_KEYS = new Set(['os', 'arch', 'node_type', 'workspace_mode', 'tags', 'has_gpu']);

function normalizeNodeKind(value) {
  if (value == null || value === '') return 'exec';
  const kind = String(value).trim();
  if (!TASK_NODE_KINDS.includes(kind)) throw invalid('invalid_node_kind', `invalid node_kind: ${kind}`);
  return kind;
}

function normalizeNodeSelector(value) {
  if (value == null || value === '') return null;
  let obj = value;
  if (typeof value === 'string') {
    try { obj = JSON.parse(value); } catch { throw invalid('invalid_node_selector', 'node_selector must be valid JSON'); }
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    throw invalid('invalid_node_selector', 'node_selector must be an object');
  }
  const clean = {};
  for (const [k, v] of Object.entries(obj)) {
    if (!ALLOWED_NODE_SELECTOR_KEYS.has(k) || v == null || v === '') continue;
    clean[k] = k === 'tags' ? (Array.isArray(v) ? v.map(String).filter(Boolean) : [String(v)]) : v;
  }
  return Object.keys(clean).length ? JSON.stringify(clean) : null;
}

function normalizeTriStateFlag(value) {
  if (value == null) return null;
  return value ? 1 : 0;
}

export function spawnSubtasks(store, parentOrId, subtasks, options = {}) {
  const parent = typeof parentOrId === 'string' ? store.getTask(parentOrId) : parentOrId;
  if (!parent) throw invalid('task_not_found');
  if (!Array.isArray(subtasks) || !subtasks.length) throw invalid('invalid_subtasks');
  const maxDepth = numberOption(options.max_depth ?? options.maxDepth, DEFAULT_MAX_DEPTH, 'max_depth');
  const maxActive = numberOption(options.max_active_subtasks ?? options.maxActiveSubtasks, DEFAULT_MAX_ACTIVE_SUBTASKS, 'max_active_subtasks');
  const rootId = parent.root_task_id || parent.id;
  const depth = (parent.graph_depth || 0) + 1;
  if (depth > maxDepth) throw invalid('graph_depth_exceeded', `graph depth ${depth} exceeds max_depth ${maxDepth}`);
  const active = activeSubtaskCount(store, rootId);
  if (active + subtasks.length > maxActive)
    throw invalid('max_active_subtasks_exceeded', `active subtasks ${active + subtasks.length} exceed max ${maxActive}`);

  return withSavepoint(store, 'spawn_subtasks', () => {
    const created = new Map();
    const resolved = subtasks.map((spec, index) => {
      if (!spec || typeof spec !== 'object') throw invalid('invalid_subtask');
      const title = typeof spec.title === 'string' ? spec.title.trim() : '';
      const body = typeof spec.body === 'string' ? spec.body.trim() : '';
      if (!title || !body) throw invalid('invalid_subtask');
      const key = spec.key == null ? String(index) : String(spec.key);
      if (created.has(key)) throw invalid('duplicate_subtask_key');
      const id = spec.id || `sub_${crypto.randomUUID().replace(/-/g, '').slice(0, 14)}`;
      if (store.getTask(id)) throw invalid('subtask_id_conflict');
      const entry = { id, key, spec };
      created.set(key, entry);
      return entry;
    });

    const edges = dependencyEdges(store, rootId).edges;
    for (const entry of resolved) {
      const dependsOn = Array.isArray(entry.spec.depends_on) ? entry.spec.depends_on
        : (entry.spec.depends_on == null ? [] : [entry.spec.depends_on]);
      entry.dependsOn = [...new Set(dependsOn.map(reference => resolveDependency(reference, created, store)))];
      if (entry.dependsOn.includes(entry.id)) throw invalid('dependency_cycle_detected');
      edges.set(entry.id, new Set(entry.dependsOn));
    }
    assertAcyclic(edges);

    return resolved.map(entry => {
      const spec = entry.spec;
      const nodeKind = normalizeNodeKind(spec.node_kind);
      const nodeSelectorJson = normalizeNodeSelector(spec.node_selector ?? spec.node_selector_json);
      const reqAcceptance = normalizeTriStateFlag(spec.requires_acceptance);
      const watchPr = normalizeTriStateFlag(spec.watch_pr);
      const inheritedTarget = parent.target_node === 'cloud' ? 'auto' : (parent.target_node || 'auto');
      const defaultTarget = nodeKind === 'spec_audit' ? 'cloud' : (nodeSelectorJson ? 'auto' : inheritedTarget);
      const task = store.createTask({
        ...spec,
        id: entry.id,
        source: spec.source || parent.source,
        status: spec.status || 'queued',
        target_node: spec.target_node || defaultTarget,
        target_repo: spec.target_repo ?? parent.target_repo ?? null,
        base_branch: spec.base_branch ?? parent.base_branch ?? null,
        base_commit: spec.base_commit ?? parent.base_commit ?? null,
        workspace_mode: spec.workspace_mode ?? parent.workspace_mode ?? null,
        priority: spec.priority ?? parent.priority ?? 1,
        title: spec.title.trim(),
        body: spec.body.trim(),
        root_task_id: rootId,
        parent_task_id: parent.id,
        graph_depth: depth,
        autonomy_mode: spec.autonomy_mode ?? parent.autonomy_mode ?? null,
        preferred_runtime: spec.preferred_runtime ?? parent.preferred_runtime ?? null,
        node_kind: nodeKind,
        node_selector_json: nodeSelectorJson,
        requires_acceptance: reqAcceptance,
        watch_pr: watchPr
      });
      for (const dependsOn of entry.dependsOn) {
        store.db.prepare('INSERT OR IGNORE INTO task_dependencies(task_id,depends_on,created_at) VALUES(?,?,?)')
          .run(task.id, dependsOn, Date.now());
      }
      return task;
    });
  });
}

export function areDependenciesSatisfied(store, taskId) {
  if (!taskId) return true;
  const row = store.db.prepare(
    `SELECT COUNT(*) AS n FROM task_dependencies d
       LEFT JOIN tasks t ON t.id=d.depends_on
      WHERE d.task_id=? AND (t.id IS NULL OR t.status<>'done')`
  ).get(taskId);
  return (row?.n || 0) === 0;
}

export function collectUpstreamHandoffs(store, taskId) {
  if (!taskId) return [];
  const rows = store.db.prepare(
    `SELECT t.id,t.title,t.status,t.handoff_json FROM task_dependencies d
       JOIN tasks t ON t.id=d.depends_on WHERE d.task_id=? ORDER BY t.created_at,t.id`
  ).all(taskId);
  const handoffs = [];
  for (const row of rows) {
    if (row.status !== 'done' || !row.handoff_json) continue;
    let parsed;
    try { parsed = JSON.parse(row.handoff_json); } catch { parsed = row.handoff_json; }
    handoffs.push({ task_id: row.id, title: row.title, handoff: parsed });
  }
  return handoffs;
}

export function pivotTask(store, taskOrId, options = {}) {
  const task = typeof taskOrId === 'string' ? store.getTask(taskOrId) : taskOrId;
  if (!task) throw invalid('task_not_found');
  const maxPivots = numberOption(options.max_pivots ?? options.maxPivots, DEFAULT_MAX_PIVOTS, 'max_pivots');
  const rootId = task.root_task_id || task.id;
  const cancelActive = options.cancelActive !== false;
  const newSubtasks = Array.isArray(options.newSubtasks) ? options.newSubtasks : [];
  const reason = String(options.reason || '').trim();
  const instruction = String(options.instruction || '').trim();
  const abortWork = typeof options.abortWork === 'function' ? options.abortWork : null;
  const revokePassportsFn = typeof options.revokePassports === 'function' ? options.revokePassports : null;

  const outcome = withSavepoint(store, 'pivot_task', () => {
    const root = store.getTask(rootId);
    if (!root) throw invalid('task_not_found');
    const used = root.pivot_count || 0;
    if (used >= maxPivots) throw invalid('pivot_budget_exhausted', `pivot budget ${used}/${maxPivots} exhausted`);
    const next = used + 1;
    const now = Date.now();
    store.db.prepare('UPDATE tasks SET pivot_count=?,updated_at=? WHERE id=?').run(next, now, rootId);
    if (rootId !== task.id)
      store.db.prepare('UPDATE tasks SET pivot_count=?,updated_at=? WHERE id=?').run((task.pivot_count || 0) + 1, now, task.id);

    const priorEvidence = task.result_summary ? String(task.result_summary).slice(0, 600) : '';
    const contextParts = [
      reason ? `Pivot #${next} reason: ${reason}` : `Pivot #${next}`,
      priorEvidence ? `Prior evidence: ${priorEvidence}` : '',
      instruction ? `New strategy: ${instruction}` : ''
    ].filter(Boolean);
    const recoveryText = [task.recovery_context, contextParts.join('\n')].filter(Boolean).join('\n---\n').slice(0, 4000);
    store.db.prepare('UPDATE tasks SET recovery_context=?,next_run_at=0,updated_at=? WHERE id=?').run(recoveryText, now, task.id);
    if (rootId !== task.id) {
      store.db.prepare('UPDATE tasks SET recovery_context=?,updated_at=? WHERE id=?').run(recoveryText, now, rootId);
    }

    const cancelledIds = [];
    const revokedPassports = [];
    if (cancelActive) {
      const targetIds = new Set([task.id]);
      if (Array.isArray(options.cancelTaskIds)) {
        for (const cid of options.cancelTaskIds) if (typeof cid === 'string' && cid) targetIds.add(cid);
      }
      if (newSubtasks.length > 0 || options.cancelActiveSubtasks) {
        const siblings = store.db.prepare(
          "SELECT id FROM tasks WHERE root_task_id=? AND id<>? AND status IN ('queued','dispatched','running','accepting','retry_pending','recovering')"
        ).all(rootId, task.id);
        for (const row of siblings) targetIds.add(row.id);
      }
      for (const cid of targetIds) {
        const activePps = store.db.prepare("SELECT * FROM passports WHERE task_id=? AND status IN ('issued','active')").all(cid);
        if (activePps.length > 0) {
          if (revokePassportsFn) revokePassportsFn(cid);
          else if (typeof store.revokeTaskPassports === 'function') store.revokeTaskPassports(cid);
          else store.db.prepare("UPDATE passports SET status='revoked' WHERE task_id=? AND status IN ('issued','active')").run(cid);
          revokedPassports.push(...activePps);
        }
        const upd = store.db.prepare(
          "UPDATE tasks SET status='cancelled',result_summary=COALESCE(NULLIF(?,''),result_summary),updated_at=? WHERE id=? AND status IN ('queued','dispatched','running','accepting','retry_pending','recovering')"
        ).run(reason ? `Pivot cancelled: ${reason}` : '', now, cid);
        if (upd.changes > 0) cancelledIds.push(cid);
      }
    }

    let spawned = [];
    if (newSubtasks.length > 0) {
      spawned = spawnSubtasks(store, task, newSubtasks, options);
      for (const sub of spawned) {
        store.db.prepare('UPDATE tasks SET next_run_at=0,recovery_context=COALESCE(recovery_context,?) WHERE id=?').run(recoveryText, sub.id);
      }
    }

    return {
      task_id: task.id,
      root_task_id: rootId,
      pivot_count: next,
      remaining: Math.max(0, maxPivots - next),
      max_pivots: maxPivots,
      reason,
      instruction,
      recovery_context: recoveryText,
      cancelled_task_ids: cancelledIds,
      revoked_passports: revokedPassports,
      spawned_subtasks: spawned,
      at: now
    };
  });

  if (abortWork) {
    for (const pp of outcome.revoked_passports) {
      try { abortWork(pp, 'strategy_pivot'); } catch {}
    }
  }
  return outcome;
}

const HANDOFF_RE = /(?:<!--\s*nera-handoff\s+([\s\S]*?)-->|```nera-handoff\b[^\n]*\n([\s\S]*?)```)/gi;

export function extractHandoffBlocks(text) {
  const handoffs = [];
  for (const match of String(text || '').matchAll(HANDOFF_RE)) {
    const raw = (match[1] ?? match[2] ?? '').trim();
    if (!raw) continue;
    let parsed;
    try { parsed = raw.startsWith('{') || raw.startsWith('[') ? JSON.parse(raw) : null; } catch { parsed = null; }
    if (parsed && typeof parsed === 'object') handoffs.push(parsed);
  }
  return handoffs;
}
