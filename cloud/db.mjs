import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(__dirname, '..');
export const DEFAULT_DB_PATH = path.join(REPO_ROOT, 'cloud', 'data', 'nera.db');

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
  token_hash TEXT,
  os TEXT,
  work_dir TEXT,
  status TEXT NOT NULL DEFAULT 'offline',
  max_workers INTEGER DEFAULT 6,
  active_workers INTEGER DEFAULT 0,
  last_seen INTEGER,
  created_at INTEGER NOT NULL,
  revoked_at INTEGER
);

CREATE INDEX IF NOT EXISTS idx_tasks_status_prio ON tasks(target_node, status, priority, created_at);
CREATE INDEX IF NOT EXISTS idx_passports_task ON passports(task_id, status);
CREATE INDEX IF NOT EXISTS idx_mailbox_thread ON mailbox_messages(thread_id, direction, created_at);
CREATE INDEX IF NOT EXISTS idx_telemetry_ts ON telemetry_events(ts DESC);
`;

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
  return db;
}

export class NeraStore {
  constructor(dbPath) {
    this.db = openDatabase(dbPath);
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
    return this.getTask(id);
  }

  getTask(id) {
    return this.db.prepare('SELECT * FROM tasks WHERE id = ?').get(id) || null;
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
      WHERE target_node = ? AND status = 'queued'
      ORDER BY priority ASC, created_at ASC
    `).all(targetNode);
  }

  listActiveTasks() {
    return this.db.prepare(`
      SELECT * FROM tasks
      WHERE status IN ('queued', 'dispatched', 'running', 'accepting')
      ORDER BY priority ASC, created_at ASC
    `).all();
  }

  listRecentTasks(limit = 20) {
    const rows = this.db.prepare(`
      SELECT t.*, p.id AS passport_id, p.node_id, p.engine AS passport_engine,
             p.model_group AS passport_model_group, p.used_tokens, p.max_tokens
      FROM tasks t
      LEFT JOIN passports p ON p.id = (
        SELECT id FROM passports WHERE task_id = t.id ORDER BY issued_at DESC LIMIT 1
      )
      ORDER BY t.updated_at DESC
      LIMIT ?
    `).all(limit);
    if (!rows.length) return rows;

    const ids = rows.map((r) => r.id);
    const placeholders = ids.map(() => '?').join(',');
    const statsRows = this.db.prepare(`
      SELECT task_id,
             COUNT(*) AS event_count,
             SUM(CASE WHEN event = 'tool_call' THEN 1 ELSE 0 END) AS tool_calls,
             SUM(CASE WHEN event IN ('model_routed', 'completed', 'gate_started') THEN 1 ELSE 0 END) AS requests,
             MIN(ts) AS first_event_ts,
             MAX(ts) AS last_event_ts,
             MAX(CASE WHEN json_valid(payload_json) THEN COALESCE(CAST(json_extract(payload_json, '$.total_tokens') AS INTEGER), 0) ELSE 0 END) AS max_event_tokens,
             MAX(CASE WHEN status = 'error' THEN 1 ELSE 0 END) AS has_error
      FROM telemetry_events
      WHERE task_id IN (${placeholders})
      GROUP BY task_id
    `).all(...ids);
    const statsMap = new Map(statsRows.map((s) => [s.task_id, s]));

    return rows.map((r) => {
      const s = statsMap.get(r.id);
      return {
        ...r,
        event_count: s ? Number(s.event_count || 0) : 0,
        tool_calls: s ? Number(s.tool_calls || 0) : 0,
        requests: s ? Number(s.requests || 0) : 0,
        first_event_ts: s?.first_event_ts || r.created_at || 0,
        last_event_ts: s?.last_event_ts || r.updated_at || r.created_at || 0,
        used_tokens: Math.max(Number(r.used_tokens || 0), Number(s?.max_event_tokens || 0)),
        has_error: Boolean(s?.has_error)
      };
    });
  }

  getTaskTrace(taskId) {
    const task = this.getTask(taskId);
    if (!task) return null;
    const passport = this.db.prepare(
      'SELECT * FROM passports WHERE task_id = ? ORDER BY issued_at DESC LIMIT 1'
    ).get(taskId) || null;
    const events = this.db.prepare(
      'SELECT * FROM telemetry_events WHERE task_id = ? ORDER BY id ASC'
    ).all(taskId);
    return { task, passport, events };
  }

  createPassport(input) {
    const now = Date.now();
    const id = input.id || `pp_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
    const maxDurationSec = input.max_duration_sec ?? 1800;
    const expiresAt = now + maxDurationSec * 1000;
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
      input.max_tokens ?? 500000,
      input.status || 'issued',
      now,
      expiresAt
    );
    return this.getPassport(id);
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
    const now = Date.now();
    const row = this.db.prepare(
      "SELECT COUNT(*) AS cnt FROM passports WHERE node_id = ? AND status IN ('issued', 'active') AND expires_at > ?"
    ).get(nodeId, now);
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

  createMailboxMessage(input) {
    const now = Date.now();
    const id = input.id || `msg_${crypto.randomUUID().slice(0, 12)}`;
    const threadId = input.thread_id || `thr_${crypto.randomUUID().slice(0, 12)}`;
    this.db.prepare(`
      INSERT INTO mailbox_messages (
        id, thread_id, direction, channel, sender, subject, content, task_id, read_at, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
      now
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
      SELECT task_id, passport_id, layer, module, event, status, payload_json, ts
      FROM telemetry_events
      WHERE layer = ?
      ORDER BY id DESC
      LIMIT 200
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
        if (r.event === 'completed' || r.status === 'idle') {
          activeKeys.delete(key);
        } else {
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

  registerNodeToken({ node_id, os = 'unknown', work_dir = '' }) {
    const cleanId = String(node_id || '').trim();
    if (!cleanId) throw new Error('node_id is required');
    const token = `nd_${crypto.randomBytes(24).toString('hex')}`;
    const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
    const now = Date.now();
    this.db.prepare(`
      INSERT INTO nodes (node_id, token_hash, os, work_dir, status, created_at, revoked_at)
      VALUES (?, ?, ?, ?, 'pending', ?, NULL)
      ON CONFLICT(node_id) DO UPDATE SET
        token_hash = excluded.token_hash,
        os = COALESCE(NULLIF(excluded.os, ''), nodes.os),
        work_dir = COALESCE(NULLIF(excluded.work_dir, ''), nodes.work_dir),
        status = 'pending',
        revoked_at = NULL
    `).run(cleanId, tokenHash, os || 'unknown', work_dir || '', now);
    return { node_id: cleanId, token, os: os || 'unknown', work_dir: work_dir || '' };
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

  upsertNodeHeartbeat({ node_id, os = '', work_dir = '', active_workers = 0, max_workers = 6, last_seen = Date.now() }) {
    if (!node_id) return;
    const existing = this.db.prepare('SELECT node_id, revoked_at FROM nodes WHERE node_id = ?').get(node_id);
    if (existing?.revoked_at != null) return;
    if (!existing) {
      this.db.prepare(`
        INSERT INTO nodes (node_id, os, work_dir, status, max_workers, active_workers, last_seen, created_at)
        VALUES (?, ?, ?, 'online', ?, ?, ?, ?)
      `).run(node_id, os || 'unknown', work_dir || '', max_workers, active_workers, last_seen, last_seen);
    } else {
      this.db.prepare(`
        UPDATE nodes SET
          os = COALESCE(NULLIF(?, ''), os),
          work_dir = COALESCE(NULLIF(?, ''), work_dir),
          status = 'online',
          max_workers = ?,
          active_workers = ?,
          last_seen = ?
        WHERE node_id = ?
      `).run(os || '', work_dir || '', max_workers, active_workers, last_seen, node_id);
    }
  }

  listRegisteredNodes() {
    return this.db.prepare(
      'SELECT node_id, os, work_dir, status, max_workers, active_workers, last_seen, created_at FROM nodes WHERE revoked_at IS NULL ORDER BY created_at DESC'
    ).all();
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
