import { canonicalRepo } from './repo-cache.mjs';
import { validateRepoPath } from '../local/repo-query.mjs';
import { searchMemoriesFts } from './repo-memory.mjs';
import { collectUpstreamHandoffs, pivotTask, spawnSubtasks } from './task-graph.mjs';

export const MAX_TOOL_RESULT_BYTES = 12 * 1024;

function tool(name, description, parameters) {
  return { type: 'function', function: { name, description, parameters } };
}

export const BRAIN_TOOL_SCHEMAS = [
  tool('repo_search', 'Search a scoped GitHub repository for literal text.', {
    type: 'object',
    properties: {
      target_repo: { type: 'string' }, query: { type: 'string' },
      ref: { type: 'string' }, glob: { type: 'string' }, max_results: { type: 'integer' }
    },
    required: ['query']
  }),
  tool('repo_read', 'Read a bounded line range from a scoped GitHub repository.', {
    type: 'object',
    properties: {
      target_repo: { type: 'string' }, path: { type: 'string' }, ref: { type: 'string' },
      start_line: { type: 'integer' }, end_line: { type: 'integer' }
    },
    required: ['path']
  }),
  tool('get_task_artifacts', 'Read the recorded diff, changed files and test summary for a task.', {
    type: 'object', properties: { task_id: { type: 'string' } }
  }),
  tool('get_task_history', 'Read recent telemetry events and results for a task.', {
    type: 'object', properties: { task_id: { type: 'string' }, limit: { type: 'integer' } }
  }),
  tool('memory_search', 'Search durable repository memories for relevant facts.', {
    type: 'object', properties: { query: { type: 'string' }, limit: { type: 'integer' } }, required: ['query']
  }),
  tool('node_status', 'Read the current status of execution nodes.', {
    type: 'object', properties: { node_id: { type: 'string' } }
  }),
  tool('gh_read', 'Perform a read-only GitHub API GET request (injected by the control plane).', {
    type: 'object', properties: { path: { type: 'string' }, query: { type: 'string' } }, required: ['path']
  }),
  tool('graph_mutate', 'Spawn dependent subtasks across nodes or pivot a task tree strategy.', {
    type: 'object',
    properties: {
      operation: { type: 'string', enum: ['spawn', 'pivot'] },
      parent_task_id: { type: 'string' },
      task_id: { type: 'string' },
      subtasks: {
        type: 'array',
        items: {
          type: 'object',
          required: ['title', 'body'],
          properties: {
            title: { type: 'string' },
            body: { type: 'string' },
            key: { type: 'string' },
            depends_on: { type: 'array', items: { type: 'string' } },
            target_node: { type: 'string', description: 'Exact node_id (e.g. LINUX-NODE, WIN-WORK), auto, local, or cloud-worker' },
            node_selector: {
              type: 'object',
              description: 'Filter candidate nodes by { os, arch, node_type, workspace_mode, tags, has_gpu }',
              properties: {
                os: { type: 'string', enum: ['linux', 'win32', 'darwin'] },
                arch: { type: 'string' },
                node_type: { type: 'string', enum: ['local', 'cloud-worker'] },
                workspace_mode: { type: 'string', enum: ['repository', 'host'] },
                tags: { type: 'array', items: { type: 'string' } },
                has_gpu: { type: 'boolean' }
              }
            },
            workspace_mode: { type: 'string', enum: ['repository', 'host'] },
            node_kind: { type: 'string', enum: ['exec', 'spec_audit', 'accept', 'ci_watch'] },
            requires_acceptance: { type: ['boolean', 'integer', 'null'] },
            watch_pr: { type: ['boolean', 'integer', 'null'] },
            priority: { type: 'integer', minimum: 0, maximum: 2 }
          }
        }
      },
      reason: { type: 'string' },
      instruction: { type: 'string' }
    },
    required: ['operation']
  })
];

function byteLength(value) {
  return Buffer.byteLength(typeof value === 'string' ? value : JSON.stringify(value));
}

// Tool results enter the model context, so they must never grow without bound.
export function capToolResult(value, maxBytes = MAX_TOOL_RESULT_BYTES) {
  if (byteLength(value) <= maxBytes) return value;
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  const clipped = Buffer.from(text).subarray(0, maxBytes - 256).toString('utf8').replace(/�$/, '');
  return { truncated: true, limit_bytes: maxBytes, content: clipped };
}

function safeText(value, max = 4000) {
  return String(value == null ? '' : value).slice(0, max);
}

function isRepoAllowed(repo, allowed) {
  return allowed.has(String(repo).toLowerCase());
}

export const READONLY_BRAIN_TOOLS = ['repo_search', 'repo_read', 'get_task_artifacts', 'get_task_history', 'memory_search', 'node_status', 'gh_read'];
export const ALL_BRAIN_TOOLS = [...READONLY_BRAIN_TOOLS, 'graph_mutate'];
export const PURPOSE_ALLOWED_TOOLS = {
  supervision: READONLY_BRAIN_TOOLS,
  ci_decision: READONLY_BRAIN_TOOLS,
  recovery: READONLY_BRAIN_TOOLS,
  reflector: ['get_task_artifacts', 'get_task_history', 'memory_search'],
  triage: ALL_BRAIN_TOOLS,
  long_task_review: ALL_BRAIN_TOOLS,
  signal_eval: ALL_BRAIN_TOOLS
};

export function createBrainToolBroker({
  store,
  task = null,
  passport = null,
  purpose = null,
  allowedTools = null,
  readRepo = null,
  memorySearch = null,
  getNodes = () => [],
  ghRead = null,
  graphMutate = null,
  allowedRepos = null,
  maxResultBytes = MAX_TOOL_RESULT_BYTES,
  emitTelemetry = null,
  nowFn = Date.now
} = {}) {
  if (!store || typeof store.getTask !== 'function') throw new Error('store_required');
  const resolvedAllowed = Array.isArray(allowedTools)
    ? allowedTools
    : (purpose && PURPOSE_ALLOWED_TOOLS[purpose] ? PURPOSE_ALLOWED_TOOLS[purpose] : ALL_BRAIN_TOOLS);
  const permittedTools = new Set(resolvedAllowed);
  const scopedTask = task || (passport?.task_id ? store.getTask(passport.task_id) : null);
  const taskId = scopedTask?.id || passport?.task_id || null;
  const passportId = passport?.id || null;

  const configured = allowedRepos == null ? [] : (Array.isArray(allowedRepos) ? allowedRepos : String(allowedRepos).split(','));
  const permitted = new Set();
  for (const value of configured) {
    const raw = String(value || '').trim();
    if (!raw) continue;
    try { permitted.add(canonicalRepo(raw).toLowerCase()); } catch { /* ignore malformed scope entries */ }
  }
  if (scopedTask?.target_repo) {
    try { permitted.add(canonicalRepo(scopedTask.target_repo).toLowerCase()); } catch {}
  }

  function log(name, args, status, payload = {}) {
    const event = { task_id: taskId, passport_id: passportId, layer: 'brain', module: 'tool-broker',
      event: status === 'ok' ? 'tool_call' : 'tool_error', status: status === 'ok' ? 'running' : 'error',
      payload: { tool: name, arguments: safeText(JSON.stringify(args ?? {}), 1500), ...payload } };
    try {
      if (typeof emitTelemetry === 'function') emitTelemetry(event);
      else store.insertTelemetryEvent(event);
    } catch { /* telemetry must never break a decision */ }
  }

  function repoArg(args, { path } = {}) {
    const candidates = [args?.target_repo, scopedTask?.target_repo].filter(Boolean);
    if (!candidates.length) throw Object.assign(new Error('target_repo_required'), { code: 'target_repo_required' });
    let repo;
    try { repo = canonicalRepo(candidates[0]); } catch { throw Object.assign(new Error('invalid_target_repo'), { code: 'invalid_target_repo' }); }
    if (!isRepoAllowed(repo, permitted))
      throw Object.assign(new Error('repo_scope_denied'), { code: 'repo_scope_denied' });
    if (path != null) {
      try { validateRepoPath(path); } catch { throw Object.assign(new Error('repo_path_forbidden'), { code: 'repo_path_forbidden' }); }
    }
    return repo;
  }

  async function callRepo(operation, args) {
    if (typeof readRepo !== 'function')
      throw Object.assign(new Error('repo_access_unavailable'), { code: 'repo_access_unavailable' });
    const repo = repoArg(args, { path: operation === 'repo_read' ? args.path : undefined });
    const input = { ...args, target_repo: repo };
    if (operation === 'repo_search' && input.glob != null) {
      try { validateRepoPath(input.glob, { glob: true }); } catch { throw Object.assign(new Error('repo_path_forbidden'), { code: 'repo_path_forbidden' }); }
    }
    return await readRepo(operation, input);
  }

  function resolveTaskId(args) {
    const id = args?.task_id || taskId;
    if (!id) throw Object.assign(new Error('task_id_required'), { code: 'task_id_required' });
    return id;
  }

  const handlers = {
    async repo_search(args) { return callRepo('repo_search', args || {}); },
    async repo_read(args) { return callRepo('repo_read', args || {}); },
    async get_task_artifacts(args) {
      const id = resolveTaskId(args);
      const artifacts = store.getTaskArtifacts?.(id) || null;
      if (!artifacts) return { task_id: id, available: false };
      return { task_id: id, available: true, branch: artifacts.branch, commit_sha: artifacts.commit_sha,
        changed_files: artifacts.changed_files, diff_stat: safeText(artifacts.diff_stat, 4000),
        diff_text: safeText(artifacts.diff_text, 8000), diff_truncated: artifacts.diff_truncated,
        test_summary: artifacts.test_summary };
    },
    async get_task_history(args) {
      const id = resolveTaskId(args);
      const limit = Number.isInteger(args?.limit) ? Math.min(80, Math.max(1, args.limit)) : 40;
      const events = store.db.prepare(
        'SELECT ts,layer,module,event,status,payload_json FROM telemetry_events WHERE task_id=? ORDER BY id DESC LIMIT ?'
      ).all(id, limit).reverse().map(row => ({ ...row, payload_json: safeText(row.payload_json, 900) }));
      const results = store.db.prepare(
        'SELECT outcome,summary,pr_url,evidence_json,created_at FROM task_results WHERE task_id=? ORDER BY created_at DESC LIMIT 5'
      ).all(id).map(row => ({ ...row, summary: safeText(row.summary, 2000), evidence_json: safeText(row.evidence_json, 2000) }));
      return { task_id: id, events, results, upstream_handoffs: collectUpstreamHandoffs(store, id) };
    },
    async memory_search(args) {
      const query = typeof args?.query === 'string' ? args.query.trim() : '';
      if (!query) throw Object.assign(new Error('invalid_search_query'), { code: 'invalid_search_query' });
      if (typeof memorySearch === 'function') return await memorySearch(query, args);
      const limit = Number.isInteger(args?.limit) ? Math.min(20, Math.max(1, args.limit)) : 8;
      const repo = args?.target_repo || scopedTask?.target_repo || '';
      const fts = searchMemoriesFts(store, { query, repo, limit, maxChars: 2400 });
      return {
        query,
        fallback_used: fts.fallback_used,
        memories: fts.memories.map(row => ({ ...row, content: safeText(row.content, 1200) }))
      };
    },
    async node_status(args) {
      const nodes = (typeof getNodes === 'function' ? getNodes() : []) || [];
      const selected = args?.node_id ? nodes.filter(node => node.node_id === args.node_id) : nodes;
      return { nodes: selected.map(node => ({
        node_id: node.node_id,
        online: Boolean(node.online),
        node_type: node.node_type,
        os: node.os,
        arch: node.arch || null,
        max_workers: node.max_workers,
        active_workers: node.active_workers,
        idle_seconds: node.idle_seconds ?? null,
        is_idle_ready: Boolean(node.is_idle_ready),
        workspace_modes: node.workspace_modes || null,
        cpu_cores: node.cpu_cores ?? null,
        tags: node.tags || null,
        has_gpu: node.has_gpu ?? null,
        execution_ready: node.execution_ready !== false,
        last_seen: node.last_seen
      })) };
    },
    async gh_read(args) {
      const apiPath = typeof args?.path === 'string' ? args.path.trim() : '';
      if (!apiPath.startsWith('/') || /[\r\n]/.test(apiPath) || apiPath.includes('..'))
        throw Object.assign(new Error('invalid_gh_path'), { code: 'invalid_gh_path' });
      if (typeof ghRead !== 'function')
        throw Object.assign(new Error('gh_read_unavailable'), { code: 'gh_read_unavailable' });
      return await ghRead({ ...args, path: apiPath });
    },
    async graph_mutate(args) {
      const operation = args?.operation;
      if (typeof graphMutate === 'function') return await graphMutate(args);
      if (operation === 'spawn') {
        const parentId = args?.parent_task_id || taskId;
        const parent = store.getTask(parentId);
        if (!parent) throw Object.assign(new Error('task_not_found'), { code: 'task_not_found' });
        return { spawned: spawnSubtasks(store, parent, args?.subtasks || []) };
      }
      if (operation === 'pivot') {
        const targetId = args?.task_id || taskId;
        const target = store.getTask(targetId);
        if (!target) throw Object.assign(new Error('task_not_found'), { code: 'task_not_found' });
        return pivotTask(store, target, { reason: args?.reason, instruction: args?.instruction });
      }
      throw Object.assign(new Error('invalid_graph_operation'), { code: 'invalid_graph_operation' });
    }
  };

  async function run(name, args) {
    const started = nowFn();
    if (!Object.prototype.hasOwnProperty.call(handlers, name)) {
      log(name, args, 'error', { error: 'unknown_tool' });
      return { ok: false, error: { code: 'unknown_tool', message: 'unknown tool: ' + name } };
    }
    if (!permittedTools.has(name)) {
      log(name, args, 'error', { error: 'tool_not_allowed', purpose: purpose || null });
      return { ok: false, error: { code: 'tool_not_allowed', message: `tool ${name} is not allowed for purpose ${purpose || 'default'}` } };
    }
    try {
      const result = await handlers[name](args && typeof args === 'object' ? args : {});
      const capped = capToolResult(result, maxResultBytes);
      log(name, args, 'ok', { duration_ms: Math.max(0, nowFn() - started) });
      return { ok: true, result: capped };
    } catch (error) {
      const code = error?.code || 'tool_error';
      log(name, args, 'error', { error: code, message: safeText(error?.message, 600),
        duration_ms: Math.max(0, nowFn() - started) });
      return { ok: false, error: { code, message: safeText(error?.message || code, 600) } };
    }
  }

  const exposedTools = BRAIN_TOOL_SCHEMAS.filter(entry => permittedTools.has(entry.function.name));

  return {
    task_id: taskId,
    passport_id: passportId,
    purpose: purpose || null,
    allowed_repos: [...permitted],
    tools: exposedTools,
    toolNames: exposedTools.map(entry => entry.function.name),
    run,
    execute: run,
    invoke: run
  };
}
