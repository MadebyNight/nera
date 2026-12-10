import crypto from 'node:crypto';
import { runBrainLoop } from './brain-loop.mjs';
import { createBrainToolBroker } from './brain-tool-broker.mjs';
import { repositoryName } from './task-context.mjs';

export const SIGNAL_SOURCES = ['github_ci', 'github_pr_comment', 'github_issue', 'node_health', 'idle_patrol', 'daily_digest'];
const DEFAULT_MAX_ATTEMPTS = 5;
const DEFAULT_BACKOFF_MS = 30000;
const DEFAULT_IDLE_COOLDOWN_MS = 4 * 60 * 60 * 1000;
const DEFAULT_NODE_OFFLINE_MS = 10 * 60 * 1000;

export function utc8TimeParts(nowMs = Date.now()) {
  const shifted = new Date(nowMs + 8 * 60 * 60 * 1000);
  const date = shifted.toISOString().slice(0, 10);
  const hhmm = shifted.toISOString().slice(11, 16);
  return { date, hhmm };
}

export function createSignalBus({
  store,
  getNodes = () => [],
  schedule = () => {},
  emitTelemetry = () => {},
  readRepo = null,
  ghRead = null,
  fetchImpl = globalThis.fetch,
  getGithubToken = async () => '',
  magpieUrl = process.env.MAGPIE_URL || '',
  magpieKey = process.env.MAGPIE_CLIENT_KEY || '',
  watchRepos = process.env.NERA_WATCH_REPOS || '',
  dailyDigestTime = process.env.NERA_DAILY_DIGEST_TIME || '08:30',
  idleCooldownMs = DEFAULT_IDLE_COOLDOWN_MS,
  nodeOfflineThresholdMs = DEFAULT_NODE_OFFLINE_MS,
  baseBackoffMs = DEFAULT_BACKOFF_MS,
  maxAttempts = DEFAULT_MAX_ATTEMPTS,
  evaluateSignal = null,
  nowFn = Date.now
} = {}) {
  if (!store?.db) throw new Error('store_required');
  let processing = false;

  const parseWatchRepos = () => String(watchRepos || '')
    .split(',')
    .map(r => repositoryName(r))
    .filter(Boolean);

  function enqueueSignal({ dedupe_key, source, repo = null, trust_level = 'trusted', payload = {} } = {}) {
    if (!dedupe_key || !source) throw new Error('dedupe_key_and_source_required');
    const id = 'sig_' + crypto.randomUUID().replace(/-/g, '').slice(0, 14);
    const now = nowFn();
    const normRepo = repo ? repositoryName(repo) || String(repo) : null;
    const info = store.db.prepare(`
      INSERT OR IGNORE INTO signal_events (id, dedupe_key, source, repo, trust_level, payload_json, status, attempts, next_attempt, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, 'pending', 0, 0, ?, ?)
    `).run(id, String(dedupe_key), String(source), normRepo, String(trust_level || 'trusted'), JSON.stringify(payload ?? {}), now, now);
    const inserted = (info.changes || 0) > 0;
    if (inserted) {
      try {
        emitTelemetry({ layer: 'ingress', module: 'signal-bus', event: 'signal_enqueued', status: 'idle', payload: { id, dedupe_key, source, repo: normRepo } });
      } catch {}
    }
    return { enqueued: inserted, id: inserted ? id : store.db.prepare('SELECT id FROM signal_events WHERE dedupe_key=?').get(String(dedupe_key))?.id || null, dedupe_key: String(dedupe_key) };
  }

  function hasActivePriorityWork() {
    const row = store.db.prepare(
      "SELECT 1 FROM tasks WHERE priority <= 1 AND status IN ('queued','dispatched','running','accepting','recovering') LIMIT 1"
    ).get();
    return Boolean(row);
  }

  function collectIdlePatrolSignal() {
    if (hasActivePriorityWork()) return [];
    const nodes = getNodes() || [];
    const idleNode = nodes.find(n => n.node_type !== 'cloud-worker' && n.online && Boolean(n.is_idle_ready) && (n.idle_seconds ?? 0) > 900 && (n.active_workers ?? 0) === 0);
    if (!idleNode) return [];
    const repos = parseWatchRepos();
    const targets = repos.length ? repos : [null];
    const results = [];
    const now = nowFn();
    for (const repo of targets) {
      const recent = repo
        ? store.db.prepare("SELECT created_at FROM signal_events WHERE source='idle_patrol' AND repo=? ORDER BY created_at DESC LIMIT 1").get(repo)
        : store.db.prepare("SELECT created_at FROM signal_events WHERE source='idle_patrol' AND repo IS NULL ORDER BY created_at DESC LIMIT 1").get();
      if (recent && now - recent.created_at < idleCooldownMs) continue;
      const bucket = Math.floor(now / Math.max(60000, idleCooldownMs));
      const dedupeKey = `idle_patrol:${repo || 'cluster'}:${bucket}`;
      results.push(enqueueSignal({
        dedupe_key: dedupeKey,
        source: 'idle_patrol',
        repo,
        payload: { node_id: idleNode.node_id, idle_seconds: idleNode.idle_seconds ?? 0 }
      }));
    }
    return results;
  }

  function collectNodeHealthSignals() {
    const now = nowFn();
    const results = [];
    for (const node of (getNodes() || [])) {
      if (node.node_type === 'cloud-worker' || node.online) continue;
      const offlineAt = node.offline_since || node.last_seen || 0;
      if (!offlineAt || now - offlineAt < nodeOfflineThresholdMs) continue;
      const bucket = Math.floor(now / Math.max(60000, nodeOfflineThresholdMs));
      results.push(enqueueSignal({
        dedupe_key: `node_health:${node.node_id}:offline:${bucket}`,
        source: 'node_health',
        payload: { node_id: node.node_id, offline_ms: now - offlineAt }
      }));
    }
    return results;
  }

  function collectDailyDigestSignal() {
    const now = nowFn();
    const { date, hhmm } = utc8TimeParts(now);
    if (hhmm < dailyDigestTime) return null;
    return enqueueSignal({
      dedupe_key: `daily_digest:${date}`,
      source: 'daily_digest',
      payload: { date, time_utc8: hhmm }
    });
  }

  async function collectGithubWatchSignals() {
    const repos = parseWatchRepos();
    if (!repos.length || typeof fetchImpl !== 'function') return [];
    const results = [];
    for (const repo of repos) {
      let token = '';
      try { token = await getGithubToken(repo); } catch { token = ''; }
      if (!token) continue;
      const headers = { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'User-Agent': 'nera-cloud' };
      try {
        const runsRes = await fetchImpl(`https://api.github.com/repos/${repo}/actions/runs?per_page=3`, { headers });
        if (runsRes?.ok) {
          const data = await runsRes.json();
          const failed = (data.workflow_runs || []).find(r => r.conclusion === 'failure');
          if (failed) {
            results.push(enqueueSignal({
              dedupe_key: `github_ci:${repo}:${failed.id}`,
              source: 'github_ci',
              repo,
              payload: { run_id: failed.id, name: failed.name, branch: failed.head_branch, html_url: failed.html_url }
            }));
          }
        }
      } catch {}
    }
    return results;
  }

  function buildDailyDigestContent(now) {
    const since = now - 24 * 60 * 60 * 1000;
    const autoTasks = store.db.prepare("SELECT id, status, target_repo, title FROM tasks WHERE source='signal_bus' AND created_at >= ? ORDER BY created_at DESC LIMIT 20").all(since);
    const draftPrs = store.db.prepare("SELECT DISTINCT tr.pr_url, t.title FROM task_results tr JOIN tasks t ON t.id=tr.task_id WHERE t.source='signal_bus' AND tr.pr_url IS NOT NULL AND tr.created_at >= ?").all(since);
    const memories = store.db.prepare('SELECT repo, category, fact_key FROM repo_memories WHERE updated_at >= ? ORDER BY updated_at DESC LIMIT 15').all(since);
    const drafts = store.db.prepare('SELECT pattern_key, title, draft_path FROM skill_candidates WHERE draft_path IS NOT NULL AND updated_at >= ?').all(since);
    const deadLetters = store.db.prepare("SELECT id, source, repo, last_error FROM signal_events WHERE status='dead_letter' AND updated_at >= ?").all(since);
    return [
      `## Nera 每日自治晨报 (${utc8TimeParts(now).date})`,
      `- 过去 24h 自治派生任务：${autoTasks.length} 个（done: ${autoTasks.filter(t => t.status === 'done').length}）`,
      `- Draft PR：${draftPrs.length ? draftPrs.map(p => `${p.title} (${p.pr_url})`).join('; ') : '无'}`,
      `- Reflector 新沉淀记忆：${memories.length} 条；Skill 草稿：${drafts.length} 份`,
      `- Dead-letter 异常信号：${deadLetters.length} 条${deadLetters.length ? ' (' + deadLetters.map(d => `${d.source}:${d.last_error}`).join(', ') + ')' : ''}`
    ].join('\n');
  }

  async function defaultEvaluateSignal(signal) {
    if (!magpieUrl) return { action: 'ignore', reason: 'magpie_unavailable' };
    const broker = createBrainToolBroker({ store, purpose: 'signal_eval', readRepo, getNodes, ghRead, emitTelemetry });
    const evalTask = store.createTask({ source: 'nera_decision', target_node: 'cloud', status: 'running', title: `Signal eval: ${signal.source}`, body: signal.dedupe_key });
    const evalPp = store.createPassport({ task_id: evalTask.id, node_id: 'cloud', engine: 'cloud-light', model_group: 'group/nera-brain', status: 'active', max_tokens: 0 });
    let text = '';
    let ok = false;
    try {
      const out = await runBrainLoop({
        fetchImpl,
        magpieUrl,
        magpieKey,
        model: 'group/nera-brain',
        maxSteps: 4,
        tools: broker.tools,
        broker,
        taskId: evalTask.id,
        passportId: evalPp.id,
        purpose: 'signal_eval',
        messages: [
          {
            role: 'system',
            content: '你是 Nera 的信号自治评估器。结合记忆检索、节点状态与只读信息判断信号动作：ignore（误报/已处理）、inspect_only（低优只读核查）、spawn_fix（P2 隔离分支修复并提交 Draft PR，绝不合并主分支）。返回严格 JSON：{"action":"ignore|inspect_only|spawn_fix","reason":"依据","title":"任务标题","body":"任务描述","target_repo":"owner/repo|null"}。'
          },
          { role: 'user', content: JSON.stringify(signal) }
        ]
      });
      text = out.content || out.text || '';
      ok = true;
    } finally {
      store.completePassportIfActive(evalPp.id, ok ? 'completed' : 'expired');
      store.updateTaskStatus(evalTask.id, ok ? 'done' : 'failed');
    }
    const m = text.match(/\{[\s\S]*\}/);
    if (!m) throw new Error('invalid_signal_eval_json');
    const parsed = JSON.parse(m[0]);
    if (!['ignore', 'inspect_only', 'spawn_fix'].includes(parsed.action)) throw new Error('invalid_signal_action');
    return parsed;
  }

  async function processOne(signal) {
    const now = nowFn();
    if (signal.source === 'daily_digest') {
      const content = buildDailyDigestContent(now);
      store.createMailboxMessage({
        thread_id: `digest:${utc8TimeParts(now).date}`,
        direction: 'outbound',
        sender: 'nera-digest',
        channel: 'web',
        subject: `[Nera 晨报] ${utc8TimeParts(now).date}`,
        content
      });
      store.db.prepare("UPDATE signal_events SET status='done',updated_at=? WHERE id=?").run(now, signal.id);
      return { action: 'daily_digest', task_id: null };
    }

    const decision = await (evaluateSignal || defaultEvaluateSignal)(signal);
    let createdTaskId = null;
    if (decision.action === 'inspect_only') {
      const created = store.createTask({
        source: 'signal_bus',
        target_node: 'auto',
        target_repo: decision.target_repo || signal.repo || null,
        workspace_mode: decision.target_repo || signal.repo ? 'repository' : 'host',
        priority: 2,
        task_scope: JSON.stringify({ mode: 'read_only' }),
        title: decision.title || `[P2 巡检] ${signal.source}`,
        body: decision.body || `Signal ${signal.dedupe_key}: ${decision.reason || ''}`
      });
      createdTaskId = created.id;
      schedule();
    } else if (decision.action === 'spawn_fix') {
      const repo = decision.target_repo || signal.repo || null;
      const created = store.createTask({
        source: 'signal_bus',
        target_node: 'local',
        target_repo: repo,
        workspace_mode: repo ? 'repository' : 'host',
        engine: 'claude-p',
        model_group: 'group/idle-bg',
        autonomy_mode: 'autonomous',
        priority: 2,
        title: decision.title || `[P2 自治修复] ${signal.source}`,
        body: `${decision.body || decision.reason || ''}\n\n[Autonomy Guardrail] 仅在独立 worktree 分支修改并跑通测试，只允许提交 Draft PR，严禁合并主分支或强推。`
      });
      createdTaskId = created.id;
      schedule();
    }
    store.db.prepare("UPDATE signal_events SET status='done',result_task_id=?,updated_at=? WHERE id=?").run(createdTaskId, nowFn(), signal.id);
    return { action: decision.action, task_id: createdTaskId };
  }

  async function pollAndProcess({ limit = 10 } = {}) {
    if (processing) return [];
    processing = true;
    const processed = [];
    try {
      const now = nowFn();
      const due = store.db.prepare(
        "SELECT * FROM signal_events WHERE status='pending' AND next_attempt <= ? AND attempts < ? ORDER BY created_at LIMIT ?"
      ).all(now, maxAttempts, limit);
      for (const sig of due) {
        const claim = store.db.prepare("UPDATE signal_events SET status='processing',updated_at=? WHERE id=? AND status='pending'").run(nowFn(), sig.id);
        if ((claim.changes || 0) === 0) continue;
        try {
          const res = await processOne(sig);
          processed.push({ id: sig.id, status: 'done', ...res });
        } catch (err) {
          const nextAttempts = (sig.attempts || 0) + 1;
          const dead = nextAttempts >= maxAttempts;
          const nextAttemptAt = dead ? 0 : nowFn() + baseBackoffMs * (2 ** Math.max(0, nextAttempts - 1));
          store.db.prepare(
            "UPDATE signal_events SET status=?,attempts=?,next_attempt=?,last_error=?,updated_at=? WHERE id=?"
          ).run(dead ? 'dead_letter' : 'pending', nextAttempts, nextAttemptAt, String(err?.message || err).slice(0, 400), nowFn(), sig.id);
          processed.push({ id: sig.id, status: dead ? 'dead_letter' : 'retry', error: err?.message || String(err) });
        }
      }
      return processed;
    } finally {
      processing = false;
    }
  }

  return {
    enqueueSignal,
    collectIdlePatrolSignal,
    collectNodeHealthSignals,
    collectDailyDigestSignal,
    collectGithubWatchSignals,
    pollAndProcess,
    hasActivePriorityWork
  };
}
