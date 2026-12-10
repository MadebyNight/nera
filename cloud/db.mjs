import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(__dirname, '..');
export const DEFAULT_DB_PATH = path.join(REPO_ROOT, 'cloud', 'data', 'nera.db');

const GITHUB_RUNS_SQL = `
CREATE TABLE IF NOT EXISTS github_runs (
  id TEXT PRIMARY KEY, task_id TEXT NOT NULL, task_version INTEGER, spec_hash TEXT,
  generation INTEGER NOT NULL, schedule_key TEXT, default_repo TEXT, passport_id TEXT,
  created_at INTEGER NOT NULL, completed_at INTEGER, legacy INTEGER NOT NULL DEFAULT 0,
  retry_attempts INTEGER NOT NULL DEFAULT 0, last_error TEXT,
  UNIQUE(task_id, generation)
);`;
const GITHUB_STEPS_SQL = `
CREATE TABLE IF NOT EXISTS github_steps (
  task_id TEXT NOT NULL, run_id TEXT NOT NULL REFERENCES github_runs(id),
  step INTEGER NOT NULL, plan TEXT NOT NULL, result TEXT, attempted_at INTEGER, marker TEXT,
  confirmed_at INTEGER, legacy_result TEXT, PRIMARY KEY(run_id, step)
);`;

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY,
  source TEXT NOT NULL,
  external_ref TEXT,
  thread_id TEXT,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  priority INTEGER DEFAULT 1,
  is_long_running INTEGER DEFAULT 0,
  target_node TEXT NOT NULL,
  engine TEXT,
  model_group TEXT,
  status TEXT NOT NULL,
  result_summary TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS passports (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id),
  node_id TEXT NOT NULL,
  engine TEXT NOT NULL,
  model_group TEXT NOT NULL,
  worktree_branch TEXT,
  max_duration_sec INTEGER NOT NULL,
  max_tokens INTEGER NOT NULL,
  used_tokens INTEGER DEFAULT 0,
  status TEXT NOT NULL,
  issued_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS task_dependencies (
  task_id TEXT NOT NULL REFERENCES tasks(id),
  depends_on TEXT NOT NULL REFERENCES tasks(id),
  created_at INTEGER NOT NULL,
  PRIMARY KEY(task_id, depends_on)
);

CREATE TABLE IF NOT EXISTS mailbox_messages (
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL,
  direction TEXT NOT NULL,
  channel TEXT NOT NULL,
  sender TEXT NOT NULL,
  subject TEXT,
  content TEXT NOT NULL,
  task_id TEXT REFERENCES tasks(id),
  read_at INTEGER,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS telemetry_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id TEXT,
  passport_id TEXT,
  layer TEXT NOT NULL,
  module TEXT NOT NULL,
  event TEXT NOT NULL,
  status TEXT NOT NULL,
  payload_json TEXT,
  ts INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS nodes (
  node_id TEXT PRIMARY KEY,
  node_type TEXT NOT NULL DEFAULT 'local',
  token_hash TEXT,
  os TEXT,
  work_dir TEXT,
  status TEXT NOT NULL DEFAULT 'offline',
  max_workers INTEGER DEFAULT 6,
  active_workers INTEGER DEFAULT 0,
  last_seen INTEGER,
  created_at INTEGER NOT NULL,
  revoked_at INTEGER,
  weight INTEGER NOT NULL DEFAULT 5
);

CREATE TABLE IF NOT EXISTS task_results (
  passport_id TEXT PRIMARY KEY REFERENCES passports(id),
  task_id TEXT NOT NULL REFERENCES tasks(id), outcome TEXT NOT NULL, summary TEXT NOT NULL,
  pr_url TEXT, evidence_json TEXT, created_at INTEGER NOT NULL, delivered_at INTEGER,
  cleanup INTEGER NOT NULL DEFAULT 0, next_attempt INTEGER NOT NULL DEFAULT 0,
  attempts INTEGER NOT NULL DEFAULT 0, last_error TEXT
);
CREATE TABLE IF NOT EXISTS gateway_requests (
  passport_id TEXT NOT NULL, request_id TEXT NOT NULL, started_at INTEGER NOT NULL,
  metered_at INTEGER, tokens INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(passport_id, request_id)
);
CREATE TABLE IF NOT EXISTS gate_revisions (
  task_id TEXT PRIMARY KEY, body_hash TEXT NOT NULL, issue_json TEXT NOT NULL, repo TEXT NOT NULL,
  stage TEXT NOT NULL, next_attempt INTEGER NOT NULL DEFAULT 0, target_repo TEXT, base_branch TEXT, base_commit TEXT
);
CREATE TABLE IF NOT EXISTS thread_contexts (
  thread_id TEXT PRIMARY KEY, pinned_files_json TEXT NOT NULL DEFAULT '[]',
  constraints_json TEXT NOT NULL DEFAULT '[]', notes TEXT NOT NULL DEFAULT '',
  active_branch TEXT, last_commit_sha TEXT, last_changed_files_json TEXT NOT NULL DEFAULT '[]',
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS task_artifacts (
  task_id TEXT PRIMARY KEY REFERENCES tasks(id), passport_id TEXT REFERENCES passports(id),
  branch TEXT, commit_sha TEXT, changed_files_json TEXT NOT NULL DEFAULT '[]',
  diff_stat TEXT NOT NULL DEFAULT '', diff_text TEXT NOT NULL DEFAULT '',
  diff_truncated INTEGER NOT NULL DEFAULT 0, test_summary_json TEXT, created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS pr_watches (
  task_id TEXT PRIMARY KEY REFERENCES tasks(id), task_version INTEGER NOT NULL,
  passport_id TEXT NOT NULL REFERENCES passports(id), pr_url TEXT NOT NULL, head_sha TEXT,
  state TEXT NOT NULL DEFAULT 'watching', next_attempt INTEGER NOT NULL DEFAULT 0,
  notified_sha TEXT, last_error TEXT, updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS github_activity (
  event_key TEXT PRIMARY KEY, task_id TEXT NOT NULL, body TEXT, happened_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS repo_memories (
  id TEXT PRIMARY KEY,
  repo TEXT NOT NULL,
  category TEXT NOT NULL,
  fact_key TEXT NOT NULL,
  content TEXT NOT NULL,
  evidence_task_id TEXT,
  confidence INTEGER DEFAULT 1,
  updated_at INTEGER NOT NULL,
  UNIQUE(repo, category, fact_key)
);
CREATE INDEX IF NOT EXISTS idx_repo_memories_repo ON repo_memories(repo, confidence DESC, updated_at DESC);
${GITHUB_RUNS_SQL}
${GITHUB_STEPS_SQL}
CREATE TABLE IF NOT EXISTS github_job_retries (
  task_id TEXT PRIMARY KEY REFERENCES tasks(id), attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt INTEGER NOT NULL, last_error TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS uninstall_requests (
  id TEXT PRIMARY KEY, node_id TEXT NOT NULL, state TEXT NOT NULL, error TEXT
);
CREATE TABLE IF NOT EXISTS task_supervisions (
  id TEXT PRIMARY KEY, passport_id TEXT NOT NULL REFERENCES passports(id),
  trigger TEXT NOT NULL, trigger_event_id INTEGER NOT NULL DEFAULT 0,
  state TEXT NOT NULL, requested_at INTEGER NOT NULL, checked_at INTEGER,
  next_check_at INTEGER NOT NULL, inspection_json TEXT, decision_json TEXT, error TEXT,
  last_sent_at INTEGER, delivery_attempts INTEGER NOT NULL DEFAULT 0,
  delivered_at INTEGER, applied_at INTEGER
);
CREATE TABLE IF NOT EXISTS long_tasks (
  id TEXT PRIMARY KEY, request_key TEXT UNIQUE, request_hash TEXT NOT NULL, spec_json TEXT NOT NULL,
  state TEXT NOT NULL, version INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, next_run_at INTEGER NOT NULL,
  current_task_id TEXT, round_count INTEGER NOT NULL DEFAULT 0,
  progress TEXT NOT NULL DEFAULT '', next_instruction TEXT NOT NULL DEFAULT '',
  no_progress_count INTEGER NOT NULL DEFAULT 0, review_task_id TEXT,
  review_until INTEGER NOT NULL DEFAULT 0, review_errors INTEGER NOT NULL DEFAULT 0, last_error TEXT
);
CREATE TABLE IF NOT EXISTS long_task_rounds (
  long_task_id TEXT NOT NULL REFERENCES long_tasks(id), round INTEGER NOT NULL,
  task_id TEXT NOT NULL UNIQUE REFERENCES tasks(id), spec_version INTEGER NOT NULL,
  created_at INTEGER NOT NULL, reviewed_at INTEGER, decision_json TEXT,
  PRIMARY KEY(long_task_id, round)
);
CREATE TABLE IF NOT EXISTS long_task_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT, long_task_id TEXT NOT NULL REFERENCES long_tasks(id),
  action TEXT NOT NULL, detail_json TEXT, request_key TEXT UNIQUE, created_at INTEGER NOT NULL
);
CREATE VIRTUAL TABLE IF NOT EXISTS memory_fts USING fts5(
  source_id UNINDEXED,
  source_type UNINDEXED,
  repo,
  category,
  title,
  content,
  tokenize = 'unicode61'
);
CREATE TABLE IF NOT EXISTS skill_candidates (
  pattern_key TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  trigger_hint TEXT NOT NULL,
  task_ids_json TEXT NOT NULL DEFAULT '[]',
  sample_steps_json TEXT NOT NULL DEFAULT '[]',
  distinct_repos_json TEXT NOT NULL DEFAULT '[]',
  draft_path TEXT,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS signal_events (
  id TEXT PRIMARY KEY,
  dedupe_key TEXT UNIQUE NOT NULL,
  source TEXT NOT NULL,
  repo TEXT,
  trust_level TEXT NOT NULL DEFAULT 'trusted',
  payload_json TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  result_task_id TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_signal_events_pending ON signal_events(status, next_attempt, created_at);
CREATE INDEX IF NOT EXISTS idx_task_dependencies_upstream ON task_dependencies(depends_on);
CREATE INDEX IF NOT EXISTS idx_supervision_passport ON task_supervisions(passport_id, requested_at DESC);
CREATE INDEX IF NOT EXISTS idx_task_results_pending ON task_results(delivered_at, next_attempt);
CREATE INDEX IF NOT EXISTS idx_tasks_status_prio ON tasks(target_node, status, priority, created_at);
CREATE INDEX IF NOT EXISTS idx_passports_task ON passports(task_id, status);
CREATE INDEX IF NOT EXISTS idx_mailbox_thread ON mailbox_messages(thread_id, direction, created_at);
CREATE INDEX IF NOT EXISTS idx_telemetry_ts ON telemetry_events(ts DESC);
`;

// Old checkpoints did not record a task revision or execution round. Preserve
// them as unbound legacy runs; the executor can adopt only an unambiguous run.
// Exported so compatibility can be verified with a legacy in-memory database.
export function migrateGithubExecutionSchema(db) {
  db.exec(GITHUB_RUNS_SQL);
  const columns = db.prepare('PRAGMA table_info(github_steps)').all();
  if (!columns.some(column => column.name === 'run_id')) {
    db.exec('BEGIN IMMEDIATE');
    try {
      if (!columns.some(column => column.name === 'attempted_at'))
        db.exec('ALTER TABLE github_steps ADD COLUMN attempted_at INTEGER');
      const legacy = columns.some(column => column.name === 'attempted_at') ? 1 : 2;
      db.exec(`
        ALTER TABLE github_steps RENAME TO github_steps_legacy;
        ${GITHUB_STEPS_SQL}
        INSERT INTO github_runs(id,task_id,generation,created_at,legacy)
          SELECT 'legacy:' || task_id, task_id, 0, COALESCE(MIN(attempted_at),0), ${legacy}
          FROM github_steps_legacy GROUP BY task_id;
        INSERT INTO github_steps(task_id,run_id,step,plan,result,legacy_result,attempted_at,marker)
          SELECT task_id, 'legacy:' || task_id, step, plan, result, result, attempted_at,
            '<!-- nera-action:' || task_id || ':' || step || ' -->'
          FROM github_steps_legacy;
        DROP TABLE github_steps_legacy;
      `);
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  } else if (!columns.some(column => column.name === 'confirmed_at')) {
    db.exec('ALTER TABLE github_steps ADD COLUMN confirmed_at INTEGER');
  }
  if (columns.some(column => column.name === 'run_id') && !columns.some(column => column.name === 'legacy_result'))
    db.exec('ALTER TABLE github_steps ADD COLUMN legacy_result TEXT');
  const retryColumns = db.prepare('PRAGMA table_info(github_job_retries)').all();
  if (!retryColumns.some(column => column.name === 'run_id'))
    db.exec('ALTER TABLE github_job_retries ADD COLUMN run_id TEXT');
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_github_steps_task ON github_steps(task_id,run_id,step);
    CREATE TRIGGER IF NOT EXISTS github_retry_insert AFTER INSERT ON github_job_retries
    BEGIN
      UPDATE github_runs SET retry_attempts=NEW.attempts,last_error=NEW.last_error WHERE id=NEW.run_id;
    END;
    CREATE TRIGGER IF NOT EXISTS github_retry_update AFTER UPDATE ON github_job_retries
    BEGIN
      UPDATE github_runs SET retry_attempts=NEW.attempts,last_error=NEW.last_error WHERE id=NEW.run_id;
    END;
  `);
}

export function openDatabase(dbPath = process.env.NERA_DB_PATH || DEFAULT_DB_PATH) {
  if (dbPath !== ':memory:') {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  }
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec('PRAGMA busy_timeout = 5000;');
  db.exec(SCHEMA_SQL);
  try { db.exec('ALTER TABLE tasks ADD COLUMN engine TEXT;'); } catch {}
  try { db.exec('ALTER TABLE tasks ADD COLUMN model_group TEXT;'); } catch {}
  try { db.exec("ALTER TABLE nodes ADD COLUMN node_type TEXT DEFAULT 'local';"); } catch {}
  try { db.exec('ALTER TABLE nodes ADD COLUMN weight INTEGER NOT NULL DEFAULT 5;'); } catch {}
  try { db.exec('ALTER TABLE nodes ADD COLUMN configured_max_workers INTEGER;'); } catch {}
  try { db.exec('ALTER TABLE nodes ADD COLUMN display_name TEXT;'); } catch {}
  const additions = {
    tasks: { target_repo: 'TEXT', base_branch: 'TEXT', base_commit: 'TEXT', workspace_mode: 'TEXT', task_scope: 'TEXT', ci_context: 'TEXT', ci_fix_attempts: 'INTEGER NOT NULL DEFAULT 0', recovery_attempts: 'INTEGER NOT NULL DEFAULT 0', avoid_nodes: "TEXT NOT NULL DEFAULT '[]'", excluded_nodes: "TEXT NOT NULL DEFAULT '[]'", recovery_context: 'TEXT', infra_error_key: 'TEXT', max_attempts: 'INTEGER', version: 'INTEGER NOT NULL DEFAULT 1', next_run_at: 'INTEGER NOT NULL DEFAULT 0', issue_updated_at: 'TEXT', long_task_id: 'TEXT', long_task_round: 'INTEGER', long_task_context: 'TEXT', root_task_id: 'TEXT', parent_task_id: 'TEXT', graph_depth: 'INTEGER NOT NULL DEFAULT 0', pivot_count: 'INTEGER NOT NULL DEFAULT 0', handoff_json: 'TEXT', preferred_runtime: 'TEXT', autonomy_mode: 'TEXT', node_kind: "TEXT NOT NULL DEFAULT 'exec'", node_selector_json: 'TEXT', requires_acceptance: 'INTEGER', watch_pr: 'INTEGER' },
    pr_watches: { decision_attempts: 'INTEGER NOT NULL DEFAULT 0', pending_update_head: 'TEXT' },
    task_results: { recovery_json: 'TEXT' },
    gate_revisions: { auto_research_attempts: 'INTEGER NOT NULL DEFAULT 0', research_context: "TEXT NOT NULL DEFAULT ''", research_task_id: 'TEXT', l2_json: 'TEXT', auto_repair_attempts: 'INTEGER NOT NULL DEFAULT 0', repair_task_id: 'TEXT' },
    passports: { repo_url: 'TEXT', base_branch: 'TEXT', base_commit: 'TEXT', workspace_mode: 'TEXT', task_version: 'INTEGER', control_version: 'INTEGER', autonomy_mode: 'TEXT', soft_token_budget: 'INTEGER', node_kind: "TEXT NOT NULL DEFAULT 'exec'", requires_acceptance: 'INTEGER' },
    mailbox_messages: { receipt_key: 'TEXT' }
  };
  for (const [table, columns] of Object.entries(additions)) {
    const existing = new Set(db.prepare('PRAGMA table_info(' + table + ')').all().map(c => c.name));
    for (const [name, type] of Object.entries(columns)) {
      if (!existing.has(name)) db.exec('ALTER TABLE ' + table + ' ADD COLUMN ' + name + ' ' + type);
    }
  }
  migrateGithubExecutionSchema(db);
  db.exec('CREATE INDEX IF NOT EXISTS idx_tasks_root ON tasks(root_task_id, graph_depth)');
  db.exec('CREATE TABLE IF NOT EXISTS task_dependencies (task_id TEXT NOT NULL REFERENCES tasks(id), depends_on TEXT NOT NULL REFERENCES tasks(id), created_at INTEGER NOT NULL, PRIMARY KEY(task_id, depends_on))');
  db.exec('CREATE INDEX IF NOT EXISTS idx_task_dependencies_upstream ON task_dependencies(depends_on)');
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_mailbox_receipt ON mailbox_messages(receipt_key) WHERE receipt_key IS NOT NULL');
  // Legacy gate runs used 'done' for both an accepted proposal and an L2 rejection.
  // Keep the original timestamp and immutable history. Correct only a matching final
  // label and last gate-stage event, never a newer or ambiguous review.
  db.exec(`
    UPDATE tasks AS t
    SET status = CASE t.result_summary
      WHEN 'gate:needs-clarification' THEN 'waiting_clarification'
      WHEN 'gate:needs-fix' THEN 'gate_failed'
    END
    WHERE t.source='github_issue' AND substr(t.id,1,5)='gate_'
      AND t.status IN ('done','failed') AND t.result_summary IN ('gate:needs-clarification','gate:needs-fix')
      AND NOT EXISTS (SELECT 1 FROM gate_revisions r WHERE r.task_id=t.id)
      AND EXISTS (
        SELECT 1 FROM telemetry_events e
        WHERE e.task_id=t.id AND e.id=(
          SELECT MAX(last.id) FROM telemetry_events last WHERE last.task_id=t.id
            AND (last.event IN ('gate_started','passed','l1_failed','l2_rejected','upstream_unavailable','gate_done','gate_skipped','gate_error','gate_retry')
                 OR last.layer='delivery')
        )
        AND e.event=CASE t.result_summary WHEN 'gate:needs-clarification' THEN 'l2_rejected' ELSE 'l1_failed' END
        AND e.layer='delivery'
        AND CASE WHEN json_valid(e.payload_json)
          THEN json_extract(e.payload_json,'$.label')=t.result_summary AND json_extract(e.payload_json,'$.stage')=e.event
          ELSE 0 END
      )
  `);

  return db;
}

export class NeraStore {
  constructor(dbPath) {
    this.dbPath = dbPath || process.env.NERA_DB_PATH || DEFAULT_DB_PATH;
    this.db = openDatabase(this.dbPath);
  }

  close() {
    this.db.close();
  }

  createTask(input) {
    const now = Date.now();
    const id = input.id || `mbx_${crypto.randomUUID().slice(0, 12)}`;
    const stmt = this.db.prepare(`
      INSERT INTO tasks (
        id, source, external_ref, thread_id, title, body,
        priority, is_long_running, target_node, engine, model_group, status, result_summary,
        created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    stmt.run(
      id,
      input.source,
      input.external_ref ?? null,
      input.thread_id ?? null,
      input.title,
      input.body,
      input.priority ?? 1,
      input.is_long_running ? 1 : 0,
      input.target_node || 'cloud',
      input.engine ?? null,
      input.model_group ?? null,
      input.status || 'queued',
      input.result_summary ?? null,
      now,
      now
    );
    this.db.prepare('UPDATE tasks SET target_repo=?, base_branch=?, base_commit=?, workspace_mode=?, issue_updated_at=? WHERE id=?')
      .run(input.target_repo ?? null, input.base_branch ?? null, input.base_commit ?? null, input.workspace_mode ?? null, input.issue_updated_at ?? null, id);
    if (input.long_task_id) this.db.prepare('UPDATE tasks SET long_task_id=?,long_task_round=?,long_task_context=? WHERE id=?')
      .run(input.long_task_id, input.long_task_round, JSON.stringify(input.long_task_context || {}), id);
    if (input.task_scope) this.db.prepare('UPDATE tasks SET task_scope=? WHERE id=?').run(JSON.stringify(input.task_scope), id);
    this.db.prepare('UPDATE tasks SET recovery_attempts=?,avoid_nodes=?,excluded_nodes=?,recovery_context=?,infra_error_key=?,max_attempts=? WHERE id=?')
      .run(input.recovery_attempts ?? 0, JSON.stringify(input.avoid_nodes || []), JSON.stringify(input.excluded_nodes || []),
        input.recovery_context ?? null, input.infra_error_key ?? null, input.max_attempts ?? null, id);
    if (input.root_task_id != null || input.parent_task_id != null || input.graph_depth != null
      || input.pivot_count != null || input.handoff_json != null || input.preferred_runtime != null
      || input.autonomy_mode != null || input.node_kind != null || input.node_selector_json != null
      || input.node_selector != null || input.requires_acceptance !== undefined || input.watch_pr !== undefined) {
      const selectorJson = input.node_selector_json != null
        ? (typeof input.node_selector_json === 'string' ? input.node_selector_json : JSON.stringify(input.node_selector_json))
        : (input.node_selector != null ? (typeof input.node_selector === 'string' ? input.node_selector : JSON.stringify(input.node_selector)) : null);
      const reqAcc = input.requires_acceptance == null ? null : (input.requires_acceptance ? 1 : 0);
      const watchPr = input.watch_pr == null ? null : (input.watch_pr ? 1 : 0);
      this.db.prepare(`UPDATE tasks SET root_task_id=?,parent_task_id=?,graph_depth=?,pivot_count=?,handoff_json=?,
        preferred_runtime=?,autonomy_mode=?,node_kind=?,node_selector_json=?,requires_acceptance=?,watch_pr=? WHERE id=?`)
        .run(input.root_task_id ?? null, input.parent_task_id ?? null, input.graph_depth ?? 0,
          input.pivot_count ?? 0, input.handoff_json == null ? null : (typeof input.handoff_json === 'string' ? input.handoff_json : JSON.stringify(input.handoff_json)),
          input.preferred_runtime ?? null, input.autonomy_mode ?? null, input.node_kind || 'exec', selectorJson, reqAcc, watchPr, id);
    }
    return this.getTask(id);
  }

  getTask(id) {
    return this.db.prepare('SELECT * FROM tasks WHERE id = ?').get(id) || null;
  }

  getThreadContext(threadId) {
    const row = this.db.prepare('SELECT * FROM thread_contexts WHERE thread_id=?').get(threadId);
    return row ? { ...row, pinned_files: safeParseJson(row.pinned_files_json) || [],
      constraints: safeParseJson(row.constraints_json) || [], last_changed_files: safeParseJson(row.last_changed_files_json) || [] } : null;
  }

  upsertThreadContext(threadId, patch = {}) {
    if (typeof threadId !== 'string' || !threadId.trim()) throw new Error('thread_id_required');
    const old = this.getThreadContext(threadId) || {};
    const merge = name => [...new Set([...(old[name] || []), ...(patch[name] || [])])];
    const files = patch.last_changed_files ?? (patch.last_changed_files_json ? JSON.parse(patch.last_changed_files_json) : old.last_changed_files || []);
    this.db.prepare(`INSERT INTO thread_contexts(thread_id,pinned_files_json,constraints_json,notes,active_branch,last_commit_sha,last_changed_files_json,updated_at)
      VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(thread_id) DO UPDATE SET pinned_files_json=excluded.pinned_files_json,
      constraints_json=excluded.constraints_json,notes=excluded.notes,active_branch=excluded.active_branch,
      last_commit_sha=excluded.last_commit_sha,last_changed_files_json=excluded.last_changed_files_json,updated_at=excluded.updated_at`)
      .run(threadId, JSON.stringify(merge('pinned_files')), JSON.stringify(merge('constraints')),
        patch.notes ?? old.notes ?? '', patch.active_branch ?? old.active_branch ?? null,
        patch.last_commit_sha ?? old.last_commit_sha ?? null, JSON.stringify(files), Date.now());
    return this.getThreadContext(threadId);
  }

  saveTaskArtifacts(taskId, artifacts, passportId = null) {
    if (!artifacts || typeof artifacts !== 'object' || Array.isArray(artifacts)) return null;
    const text = value => typeof value === 'string' ? value : '';
    const raw = Buffer.from(text(artifacts.diff_text));
    const diff = raw.subarray(0, 64 * 1024).toString('utf8').replace(/\uFFFD$/, '');
    this.db.prepare(`INSERT INTO task_artifacts(task_id,passport_id,branch,commit_sha,changed_files_json,diff_stat,diff_text,diff_truncated,test_summary_json,created_at)
      VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT(task_id) DO UPDATE SET passport_id=excluded.passport_id,branch=excluded.branch,
      commit_sha=excluded.commit_sha,changed_files_json=excluded.changed_files_json,diff_stat=excluded.diff_stat,
      diff_text=excluded.diff_text,diff_truncated=excluded.diff_truncated,test_summary_json=excluded.test_summary_json,created_at=excluded.created_at`)
      .run(taskId, passportId, text(artifacts.branch) || null, text(artifacts.commit_sha) || null,
        JSON.stringify(Array.isArray(artifacts.changed_files) ? artifacts.changed_files.filter(x => typeof x === 'string').slice(0, 10000) : []),
        text(artifacts.diff_stat).slice(0, 24000), diff, Number(Boolean(artifacts.diff_truncated || raw.length > 64 * 1024)),
        JSON.stringify(artifacts.test_summary ?? null), Date.now());
    return this.getTaskArtifacts(taskId);
  }

  getTaskArtifacts(taskId) {
    const row = this.db.prepare('SELECT * FROM task_artifacts WHERE task_id=?').get(taskId);
    if (!row) return null;
    const { changed_files_json, test_summary_json, ...rest } = row;
    return { ...rest, changed_files: safeParseJson(changed_files_json) || [], diff_truncated: Boolean(row.diff_truncated),
      test_summary: safeParseJson(test_summary_json) };
  }

  updateTaskStatus(id, status, resultSummary = undefined) {
    const now = Date.now();
    if (resultSummary !== undefined) {
      this.db.prepare('UPDATE tasks SET status = ?, result_summary = ?, updated_at = ? WHERE id = ?')
        .run(status, resultSummary, now, id);
    } else {
      this.db.prepare('UPDATE tasks SET status = ?, updated_at = ? WHERE id = ?')
        .run(status, now, id);
    }
    return this.getTask(id);
  }

  listQueuedTasks(targetNode) {
    return this.db.prepare(`
      SELECT * FROM tasks
      WHERE target_node = ? AND status = 'queued' AND next_run_at <= ?
        AND (long_task_id IS NULL OR EXISTS(SELECT 1 FROM long_tasks l WHERE l.id=tasks.long_task_id AND l.state='active'))
      ORDER BY priority ASC, created_at ASC
    `).all(targetNode, Date.now());
  }

  isTaskDispatchable(task) {
    return !task.long_task_id || this.db.prepare("SELECT 1 FROM long_tasks WHERE id=? AND state='active' AND current_task_id=?")
      .get(task.long_task_id, task.id) != null;
  }

  listActiveTasks() {
    return this.db.prepare(`
      SELECT * FROM tasks
      WHERE status IN ('queued', 'dispatched', 'running', 'accepting')
      ORDER BY priority ASC, created_at ASC
    `).all();
  }

  listRecentTasks(limit = 20, { filter = 'all', query = '', before = null } = {}) {
    const conditions = [];
    const values = [];
    if (filter === 'running') conditions.push("t.status IN ('queued','dispatched','running','accepting','retry_pending')");
    if (filter === 'gate') conditions.push("substr(t.id, 1, 5) = 'gate_' OR (t.source IN ('github_issue','self_iter') AND t.status IN ('gate_pending','gate_failed','waiting_clarification'))");
    if (filter === 'error') conditions.push("t.status IN ('failed','gate_failed','waiting_clarification') OR EXISTS (SELECT 1 FROM telemetry_events e WHERE e.task_id=t.id AND e.status='error')");
    if (query) {
      conditions.push('instr(lower(t.id), lower(?)) > 0 OR instr(lower(t.title), lower(?)) > 0');
      values.push(query, query);
    }
    if (before) {
      conditions.push('(t.updated_at, t.id) < (?, ?)');
      values.push(before.updated_at, before.id);
    }
    const where = conditions.length ? 'WHERE ' + conditions.map(sql => '(' + sql + ')').join(' AND ') : '';
    const rows = this.db.prepare(`
      SELECT t.*, p.id AS passport_id, p.node_id, p.engine AS passport_engine,
             p.model_group AS passport_model_group,
             COALESCE((SELECT SUM(used_tokens) FROM passports WHERE task_id = t.id), 0) AS used_tokens,
             p.max_tokens
      FROM tasks t
      LEFT JOIN passports p ON p.id = (
        SELECT id FROM passports WHERE task_id = t.id ORDER BY issued_at DESC, rowid DESC LIMIT 1
      )
      ${where}
      ORDER BY t.updated_at DESC, t.id DESC
      LIMIT ?
    `).all(...values, limit);
    if (!rows.length) return rows;
    const ids = rows.map(row => row.id);
    const placeholders = ids.map(() => '?').join(',');
    const stats = this.db.prepare(`
      WITH events AS (
        SELECT task_id, passport_id, id, ts, layer, event, status,
               CASE WHEN json_valid(payload_json) THEN payload_json ELSE '{}' END AS payload
        FROM telemetry_events WHERE task_id IN (${placeholders})
      )
      SELECT task_id, COUNT(*) AS event_count, MIN(ts) AS first_event_ts, MAX(ts) AS last_event_ts,
        COUNT(DISTINCT CASE WHEN event = 'tool_call' THEN CASE
          WHEN json_extract(payload, '$.tool_use_id') IS NOT NULL
            THEN COALESCE(passport_id,'') || ':tool:' || json_extract(payload, '$.tool_use_id')
          WHEN COALESCE(json_extract(payload, '$.hook'), 'PreToolUse') = 'PreToolUse' THEN 'row:' || id END END) AS tool_calls,
        COUNT(DISTINCT CASE WHEN layer = 'gateway' AND event = 'model_routed'
          THEN COALESCE(passport_id,'') || ':' || COALESCE(json_extract(payload, '$.request_id'), 'row:' || id) END) AS requests,
        MAX(CASE WHEN status = 'error' THEN 1 ELSE 0 END) AS has_error
      FROM events GROUP BY task_id
    `).all(...ids);
    const byTask = new Map(stats.map(row => [row.task_id, row]));
    return rows.map(row => {
      const summary = byTask.get(row.id);
      return { ...row, event_count: summary?.event_count || 0, tool_calls: summary?.tool_calls || 0,
        requests: summary?.requests || 0, first_event_ts: summary?.first_event_ts ?? row.created_at,
        last_event_ts: summary?.last_event_ts ?? row.updated_at, used_tokens: row.used_tokens || 0,
        has_error: Boolean(summary?.has_error) };
    });
  }

  getTaskTrace(taskId) {
    const task = this.getTask(taskId);
    if (!task) return null;
    const totalUsed = this.db.prepare('SELECT COALESCE(SUM(used_tokens), 0) AS total FROM passports WHERE task_id = ?').get(taskId)?.total || 0;
    const passport = this.db.prepare(
      'SELECT * FROM passports WHERE task_id = ? ORDER BY issued_at DESC LIMIT 1'
    ).get(taskId) || null;
    const events = this.db.prepare(
      'SELECT * FROM telemetry_events WHERE task_id = ? ORDER BY id ASC'
    ).all(taskId);
    const supervisions = this.db.prepare('SELECT s.* FROM task_supervisions s JOIN passports p ON p.id=s.passport_id WHERE p.task_id=? ORDER BY s.requested_at,s.rowid').all(taskId);
    const longTask = task.long_task_id ? this.db.prepare('SELECT id,state,progress,next_run_at,round_count FROM long_tasks WHERE id=?').get(task.long_task_id) : null;
    return { task: { ...task, used_tokens: totalUsed }, passport, events, supervisions, ...(longTask ? { long_task: longTask } : {}) };
  }

  createPassport(input) {
    const now = Date.now();
    const id = input.id || `pp_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
    const maxDurationSec = input.max_duration_sec ?? 1800;
    const expiresAt = now + maxDurationSec * 1000;
    // A savepoint works both independently and in a caller's transaction.
    this.db.exec('SAVEPOINT issue_passport');
    let previous;
    try {
    previous = this.revokeTaskPassports(input.task_id);
    this.db.prepare(`
      INSERT INTO passports (
        id, task_id, node_id, engine, model_group, worktree_branch,
        max_duration_sec, max_tokens, used_tokens, status, issued_at, expires_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)
    `).run(
      id,
      input.task_id,
      input.node_id,
      input.engine,
      input.model_group,
      input.worktree_branch ?? null,
      maxDurationSec,
      // Retain explicit legacy values as metadata; cumulative usage is never a limit.
      input.max_tokens ?? 0,
      input.status || 'issued',
      now,
      expiresAt
    );
    this.db.prepare('UPDATE passports SET repo_url=?,base_branch=?,base_commit=?,workspace_mode=?,task_version=?,control_version=3,autonomy_mode=?,soft_token_budget=?,node_kind=?,requires_acceptance=? WHERE id=?')
      .run(input.repo_url ?? null, input.base_branch ?? null, input.base_commit ?? null, input.workspace_mode ?? null,
        this.getTask(input.task_id)?.version || 1, input.autonomy_mode ?? null, input.soft_token_budget ?? null,
        input.node_kind || 'exec', input.requires_acceptance == null ? null : (input.requires_acceptance ? 1 : 0), id);
    this.db.exec('RELEASE issue_passport');
    } catch (error) {
      this.db.exec('ROLLBACK TO issue_passport; RELEASE issue_passport');
      throw error;
    }
    if (previous.length) { try { this.onPassportsRevoked?.(previous); } catch {} }
    return this.getPassport(id);
  }

  revokeTaskPassports(taskId) {
    const passports = this.db.prepare("SELECT * FROM passports WHERE task_id=? AND status IN ('issued','active')").all(taskId);
    this.db.prepare("UPDATE passports SET status='revoked' WHERE task_id=? AND status IN ('issued','active')").run(taskId);
    return passports;
  }

  getPassport(id) {
    return this.db.prepare('SELECT * FROM passports WHERE id = ?').get(id) || null;
  }

  updatePassportStatus(id, status) {
    this.db.prepare('UPDATE passports SET status = ? WHERE id = ?').run(status, id);
    return this.getPassport(id);
  }

  completePassportIfActive(id, status = 'completed') {
    const info = this.db.prepare(
      "UPDATE passports SET status = ? WHERE id = ? AND status IN ('issued', 'active')"
    ).run(status, id);
    return { updated: info.changes > 0, passport: this.getPassport(id) };
  }

  countActivePassportsForNode(nodeId) {
    const row = this.db.prepare(
      "SELECT COUNT(*) AS cnt FROM passports WHERE node_id = ? AND status IN ('issued', 'active')"
    ).get(nodeId);
    return row ? row.cnt : 0;
  }

  addPassportTokens(id, deltaTokens) {
    if (!Number.isFinite(deltaTokens) || deltaTokens <= 0) {
      return this.getPassport(id);
    }
    this.db.prepare('UPDATE passports SET used_tokens = used_tokens + ? WHERE id = ?')
      .run(Math.floor(deltaTokens), id);
    return this.getPassport(id);
  }

  transaction(fn) {
    this.db.exec('BEGIN IMMEDIATE');
    try { const value = fn(); this.db.exec('COMMIT'); return value; }
    catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }

  threadHistory(task) {
    if (!task.thread_id) return [];
    const cutoff = this.db.prepare("SELECT rowid AS row_index FROM mailbox_messages WHERE task_id=? AND direction='inbound' ORDER BY rowid LIMIT 1").get(task.id);
    return this.db.prepare(`
      SELECT direction, substr(content,1,4000) AS content FROM mailbox_messages
      WHERE thread_id=? AND task_id IS NOT ? AND rowid<? ORDER BY rowid DESC LIMIT 16
    `).all(task.thread_id, task.id, cutoff?.row_index || Number.MAX_SAFE_INTEGER).reverse();
  }

  createMailboxMessage(input) {
    const now = Date.now();
    const id = input.id || `msg_${crypto.randomUUID().slice(0, 12)}`;
    const threadId = input.thread_id || `thr_${crypto.randomUUID().slice(0, 12)}`;
    this.db.prepare(`
      INSERT INTO mailbox_messages (
        id, thread_id, direction, channel, sender, subject, content, task_id, read_at, created_at, receipt_key
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id,
      threadId,
      input.direction,
      input.channel,
      input.sender,
      input.subject ?? null,
      input.content,
      input.task_id ?? null,
      input.read_at ?? null,
      now, input.receipt_key ?? null
    );
    return this.db.prepare('SELECT * FROM mailbox_messages WHERE id = ?').get(id);
  }

  listInboxMessages({ threadId = null, unreadOnly = false } = {}) {
    const clauses = ["m.direction = 'outbound'"];
    const params = [];
    if (threadId) {
      clauses.push('m.thread_id = ?');
      params.push(threadId);
    }
    if (unreadOnly) {
      clauses.push('m.read_at IS NULL');
    }
    const sql = `
      SELECT m.id, m.thread_id, m.channel, m.sender, m.subject, m.content,
             m.task_id, t.status AS task_status, m.read_at, m.created_at
      FROM mailbox_messages m
      LEFT JOIN tasks t ON m.task_id = t.id
      WHERE ${clauses.join(' AND ')}
      ORDER BY m.created_at ASC
    `;
    return this.db.prepare(sql).all(...params);
  }

  markMessagesRead(ids) {
    if (!ids.length) return;
    const now = Date.now();
    const stmt = this.db.prepare('UPDATE mailbox_messages SET read_at = ? WHERE id = ? AND read_at IS NULL');
    for (const id of ids) {
      stmt.run(now, id);
    }
  }

  ackInboxMessages(ids, threadId = null) {
    return this.transaction(() => {
      const read = this.db.prepare("SELECT thread_id FROM mailbox_messages WHERE id=? AND direction='outbound'");
      const matching = [...new Set(ids)].filter(id => {
        const row = read.get(id);
        return row && (!threadId || row.thread_id === threadId);
      });
      this.markMessagesRead(matching);
      return matching;
    });
  }

  insertTelemetryEvent(input) {
    const ts = input.ts || Date.now();
    const payloadJson = input.payload !== undefined
      ? JSON.stringify(input.payload)
      : (input.payload_json ?? null);
    const info = this.db.prepare(`
      INSERT INTO telemetry_events (task_id, passport_id, layer, module, event, status, payload_json, ts)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      input.task_id ?? null,
      input.passport_id ?? null,
      input.layer,
      input.module,
      input.event,
      input.status,
      payloadJson,
      ts
    );
    return this.db.prepare('SELECT * FROM telemetry_events WHERE id = ?').get(info.lastInsertRowid);
  }

  getRecentTelemetryEvents(limit = 100) {
    return this.db.prepare('SELECT * FROM telemetry_events ORDER BY id DESC LIMIT ?').all(limit);
  }

  pruneOldTelemetryEvents(maxAgeMs = 7 * 24 * 60 * 60 * 1000) {
    const cutoff = Date.now() - maxAgeMs;
    const info = this.db.prepare('DELETE FROM telemetry_events WHERE ts < ?').run(cutoff);
    return info.changes;
  }

  getLayerStates() {
    const layers = ['core', 'protocol', 'gateway', 'execution'];
    const states = {};
    const rowsStmt = this.db.prepare(`
      SELECT e.*, t.status AS task_status, p.status AS passport_status
        FROM telemetry_events e LEFT JOIN tasks t ON t.id = e.task_id
        LEFT JOIN passports p ON p.id = e.passport_id
       WHERE e.layer = ? ORDER BY e.id DESC LIMIT 200
    `);
    for (const layer of layers) {
      const rows = rowsStmt.all(layer);
      if (rows.length === 0) {
        states[layer] = { layer, status: 'idle', module: null, event: null, ts: null };
        continue;
      }
      // Track active modules by task_id/passport_id/module from oldest to newest
      const activeKeys = new Map();
      let latest = rows[0];
      for (let i = rows.length - 1; i >= 0; i--) {
        const r = rows[i];
        const key = `${r.task_id || ''}:${r.passport_id || ''}:${r.module}`;
        const ended = r.task_status && !['queued','dispatched','running','accepting','retry_pending'].includes(r.task_status);
        const inactivePassport = r.passport_status && !['issued','active'].includes(r.passport_status);
        if (ended || inactivePassport || r.event === 'completed' || r.status === 'idle' || r.status === 'error') {
          activeKeys.delete(key);
        } else if (r.status === 'running') {
          activeKeys.set(key, r);
        }
      }
      const activeEntry = activeKeys.size > 0 ? Array.from(activeKeys.values()).pop() : null;
      const chosen = activeEntry || latest;
      states[layer] = {
        layer,
        status: chosen.status === 'error' ? 'error' : (activeEntry ? 'running' : 'idle'),
        module: activeEntry ? activeEntry.module : latest.module,
        event: chosen.event,
        task_id: chosen.task_id,
        passport_id: chosen.passport_id,
        payload: chosen.payload_json ? safeParseJson(chosen.payload_json) : null,
        ts: chosen.ts
      };
    }
    return states;
  }

  registerNodeToken({ node_id, os = 'unknown', work_dir = '', node_type = 'local' }) {
    const cleanId = String(node_id || '').trim();
    if (!cleanId) throw new Error('node_id is required');
    const prev = this.db.prepare('SELECT node_id FROM nodes WHERE node_id=? AND revoked_at IS NULL').get(cleanId);
    if (prev) throw Object.assign(new Error('node_already_registered'), { code: 'node_already_registered' });
    const cleanType = node_type === 'cloud-worker' ? 'cloud-worker' : 'local';
    const token = `nd_${crypto.randomBytes(24).toString('hex')}`;
    const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
    const now = Date.now();
    this.db.prepare(`
      INSERT INTO nodes (node_id, node_type, token_hash, os, work_dir, status, created_at, revoked_at)
      VALUES (?, ?, ?, ?, ?, 'pending', ?, NULL)
      ON CONFLICT(node_id) DO UPDATE SET
        node_type = excluded.node_type,
        token_hash = excluded.token_hash,
        os = COALESCE(NULLIF(excluded.os, ''), nodes.os),
        work_dir = COALESCE(NULLIF(excluded.work_dir, ''), nodes.work_dir),
        status = 'pending',
        revoked_at = NULL
    `).run(cleanId, cleanType, tokenHash, os || 'unknown', work_dir || '', now);
    return { node_id: cleanId, node_type: cleanType, token, os: os || 'unknown', work_dir: work_dir || '' };
  }

  verifyNodeToken(nodeId, token) {
    if (!nodeId) return { ok: false, registered: false, revoked: false };
    const row = this.db.prepare('SELECT node_id, token_hash, revoked_at FROM nodes WHERE node_id = ?').get(nodeId);
    if (!row) return { ok: false, registered: false, revoked: false };
    if (row.revoked_at != null) return { ok: false, registered: true, revoked: true };
    if (!row.token_hash) return { ok: false, registered: false, revoked: false };
    if (!token) return { ok: false, registered: true, revoked: false };
    const hash = crypto.createHash('sha256').update(String(token)).digest('hex');
    const a = Buffer.from(hash);
    const b = Buffer.from(row.token_hash);
    const ok = a.length === b.length && crypto.timingSafeEqual(a, b);
    return { ok, registered: true, revoked: false };
  }

  upsertNodeHeartbeat({ node_id, node_type = 'local', os = '', work_dir = '', active_workers = 0, max_workers = 6, last_seen = Date.now() }) {
    if (!node_id) return;
    const cleanType = node_type === 'cloud-worker' ? 'cloud-worker' : 'local';
    const existing = this.db.prepare('SELECT node_id, revoked_at FROM nodes WHERE node_id = ?').get(node_id);
    if (existing?.revoked_at != null) return;
    if (!existing) {
      this.db.prepare(`
        INSERT INTO nodes (node_id, node_type, os, work_dir, status, max_workers, active_workers, last_seen, created_at)
        VALUES (?, ?, ?, ?, 'online', ?, ?, ?, ?)
      `).run(node_id, cleanType, os || 'unknown', work_dir || '', max_workers, active_workers, last_seen, last_seen);
    } else {
      this.db.prepare(`
        UPDATE nodes SET
          node_type = ?,
          os = COALESCE(NULLIF(?, ''), os),
          work_dir = COALESCE(NULLIF(?, ''), work_dir),
          status = 'online',
          max_workers = ?,
          active_workers = ?,
          last_seen = ?
        WHERE node_id = ?
      `).run(cleanType, os || '', work_dir || '', max_workers, active_workers, last_seen, node_id);
    }
  }

  listRegisteredNodes() {
    return this.db.prepare(
      'SELECT node_id, display_name, node_type, os, work_dir, status, max_workers, configured_max_workers, active_workers, last_seen, created_at, COALESCE(weight, 5) AS weight FROM nodes WHERE revoked_at IS NULL ORDER BY weight DESC, created_at DESC'
    ).all();
  }

  setNodeMaxWorkers(nodeId, maxWorkers) {
    if (!Number.isInteger(maxWorkers) || maxWorkers < 1 || maxWorkers > 64) throw new Error('max_workers must be an integer from 1 to 64');
    const result = this.db.prepare('UPDATE nodes SET configured_max_workers = ? WHERE node_id = ? AND revoked_at IS NULL').run(maxWorkers, nodeId);
    return { updated: result.changes > 0, node_id: nodeId, max_workers: maxWorkers };
  }

  setNodeDisplayName(nodeId, displayName) {
    const result = this.db.prepare('UPDATE nodes SET display_name = ? WHERE node_id = ? AND revoked_at IS NULL').run(displayName, nodeId);
    return { updated: result.changes > 0 };
  }

  setNodeWeight(nodeId, weight) {
    const cleanId = String(nodeId || '').trim();
    if (!cleanId) throw new Error('node_id is required');
    const num = Number(weight);
    if (!Number.isFinite(num)) throw new Error('weight must be a number');
    const clamped = Math.max(0, Math.min(10, Math.round(num)));
    const info = this.db.prepare('UPDATE nodes SET weight = ? WHERE node_id = ? AND revoked_at IS NULL').run(clamped, cleanId);
    return { updated: info.changes > 0, node_id: cleanId, weight: clamped };
  }

  revokeNode(nodeId) {
    return this.db.prepare("UPDATE nodes SET revoked_at = ?, status = 'revoked' WHERE node_id = ?").run(Date.now(), nodeId);
  }
}

function safeParseJson(str) {
  try {
    return JSON.parse(str);
  } catch {
    return null;
  }
}
