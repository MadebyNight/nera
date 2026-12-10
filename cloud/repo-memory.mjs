import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { repositoryName } from './task-context.mjs';

export const REPO_MEMORY_CATEGORIES = new Set(['build_test', 'env_quirk', 'arch_rule', 'failure_pit']);

function normalizeRepo(repo) {
  const name = repositoryName(repo);
  return name ? name.toLowerCase() : '';
}

function normalizeText(value, maxLen) {
  return String(value || '').replace(/\s+/g, ' ').trim().slice(0, maxLen);
}

export function pruneRepoMemories(store, repo, maxItems = 20) {
  const norm = normalizeRepo(repo);
  if (!norm || !store?.db) return 0;
  const keep = Math.max(0, Math.floor(maxItems));
  const evicted = store.db.prepare(`
    SELECT id FROM repo_memories
    WHERE repo = ?
      AND id NOT IN (
        SELECT id FROM repo_memories
        WHERE repo = ?
        ORDER BY confidence DESC, updated_at DESC, rowid DESC
        LIMIT ?
      )
  `).all(norm, norm, keep);
  const res = store.db.prepare(`
    DELETE FROM repo_memories
    WHERE repo = ?
      AND id NOT IN (
        SELECT id FROM repo_memories
        WHERE repo = ?
        ORDER BY confidence DESC, updated_at DESC, rowid DESC
        LIMIT ?
      )
  `).run(norm, norm, keep);
  for (const row of evicted) {
    try { store.db.prepare("DELETE FROM memory_fts WHERE source_type='repo_memory' AND source_id=?").run(row.id); } catch {}
  }
  return res.changes || 0;
}

function syncRepoMemoryRowToFts(store, row) {
  if (!store?.db || !row?.id) return;
  try {
    store.db.prepare("DELETE FROM memory_fts WHERE source_type='repo_memory' AND source_id=?").run(row.id);
    store.db.prepare(
      'INSERT INTO memory_fts(source_id, source_type, repo, category, title, content) VALUES (?, ?, ?, ?, ?, ?)'
    ).run(row.id, 'repo_memory', row.repo || '', row.category || '', row.fact_key || '', row.content || '');
  } catch {
    // FTS5 sync must remain non-fatal if an external test uses a minimal schema.
  }
}

export function upsertRepoMemory(store, { repo, category, fact_key, content, evidence_task_id = null, maxItems = 20 } = {}) {
  const norm = normalizeRepo(repo);
  if (!norm || !store?.db) return null;
  if (!REPO_MEMORY_CATEGORIES.has(category)) return null;
  const key = normalizeText(fact_key, 120);
  const body = normalizeText(content, 200);
  if (!key || !body) return null;
  const now = Date.now();
  const id = 'rm_' + crypto.randomUUID().slice(0, 12);
  store.db.prepare(`
    INSERT INTO repo_memories (id, repo, category, fact_key, content, evidence_task_id, confidence, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, 1, ?)
    ON CONFLICT(repo, category, fact_key) DO UPDATE SET
      content = excluded.content,
      evidence_task_id = COALESCE(excluded.evidence_task_id, repo_memories.evidence_task_id),
      confidence = repo_memories.confidence + 1,
      updated_at = excluded.updated_at
  `).run(id, norm, category, key, body, evidence_task_id || null, now);
  pruneRepoMemories(store, norm, maxItems);
  const saved = store.db.prepare('SELECT * FROM repo_memories WHERE repo=? AND category=? AND fact_key=?').get(norm, category, key) || null;
  if (saved) syncRepoMemoryRowToFts(store, saved);
  return saved;
}

export function listRepoMemories(store, repo, { limit = 15, maxChars = 1500 } = {}) {
  const norm = normalizeRepo(repo);
  if (!norm || !store?.db) return [];
  let rows = [];
  try {
    rows = store.db.prepare(`
      SELECT * FROM repo_memories
      WHERE repo = ?
      ORDER BY confidence DESC, updated_at DESC, rowid DESC
      LIMIT ?
    `).all(norm, Math.max(1, Math.floor(limit)));
  } catch {
    return [];
  }
  const picked = [];
  let used = 0;
  for (const row of rows) {
    const line = `- [${row.category}] ${row.fact_key}: ${row.content}`;
    const addLen = line.length + (picked.length ? 1 : 0);
    if (used + addLen > maxChars) break;
    picked.push(row);
    used += addLen;
  }
  return picked;
}

export function formatRepoMemoriesSection(memories, maxChars = 1500) {
  if (!Array.isArray(memories) || memories.length === 0) return '';
  const header = '## Repository Memory\n';
  const lines = [];
  let len = header.length;
  for (const m of memories) {
    const line = `- [${m.category}] ${m.fact_key}: ${m.content}`;
    if (len + line.length + (lines.length ? 1 : 0) > maxChars) break;
    lines.push(line);
    len += line.length + (lines.length > 1 ? 1 : 0);
  }
  return lines.length ? header + lines.join('\n') : '';
}

function parseMarkdownMemoryEntries(filePath, { repo = '', category = 'markdown' } = {}) {
  let raw = '';
  try { raw = fs.readFileSync(filePath, 'utf8'); } catch { return []; }
  const relName = path.basename(filePath);
  const entries = [];
  if (relName === 'index.md') {
    for (const line of raw.split(/\r?\n/)) {
      const m = line.match(/^-\s+(\d{4}-\d{2}-\d{2})\s+·\s+([^·]+?)\s+·\s+(.+?)(?:\s+—\s+\[[^\]]+\]\(([^)]+)\))?\s*$/);
      if (!m) continue;
      entries.push({
        source_id: `md:index:${m[4] || crypto.createHash('sha1').update(line).digest('hex').slice(0, 10)}`,
        repo,
        category: m[2].trim(),
        title: `${m[1]} ${m[3].trim()}`,
        content: m[3].trim()
      });
    }
    return entries;
  }
  const sections = raw.split(/^###\s+/m);
  for (let i = 1; i < sections.length; i += 1) {
    const block = sections[i].trim();
    if (!block) continue;
    const firstNewline = block.indexOf('\n');
    const title = (firstNewline >= 0 ? block.slice(0, firstNewline) : block).trim();
    const content = (firstNewline >= 0 ? block.slice(firstNewline + 1) : '').replace(/\s+/g, ' ').trim().slice(0, 600);
    if (!title && !content) continue;
    entries.push({
      source_id: `md:${relName}:${i}:${title.slice(0, 40)}`,
      repo,
      category,
      title,
      content: content || title
    });
  }
  if (!entries.length && raw.trim()) {
    entries.push({
      source_id: `md:${relName}:whole`,
      repo,
      category,
      title: relName,
      content: raw.replace(/\s+/g, ' ').trim().slice(0, 600)
    });
  }
  return entries;
}

export function syncMemoryFts(store, { memoryDir = null } = {}) {
  if (!store?.db) return { repo_memories: 0, markdown_memories: 0 };
  let repoCount = 0;
  let mdCount = 0;
  try {
    store.db.exec('DELETE FROM memory_fts');
    const insert = store.db.prepare(
      'INSERT INTO memory_fts(source_id, source_type, repo, category, title, content) VALUES (?, ?, ?, ?, ?, ?)'
    );
    const repoRows = store.db.prepare('SELECT id, repo, category, fact_key, content FROM repo_memories').all();
    for (const r of repoRows) {
      insert.run(r.id, 'repo_memory', r.repo || '', r.category || '', r.fact_key || '', r.content || '');
      repoCount += 1;
    }
    if (memoryDir && fs.existsSync(memoryDir)) {
      const mdEntries = [];
      const idxPath = path.join(memoryDir, 'index.md');
      if (fs.existsSync(idxPath)) mdEntries.push(...parseMarkdownMemoryEntries(idxPath, { category: 'index' }));
      for (const name of fs.readdirSync(memoryDir)) {
        if (/^\d{4}-\d{2}-\d{2}\.md$/.test(name)) {
          mdEntries.push(...parseMarkdownMemoryEntries(path.join(memoryDir, name), { category: 'daily' }));
        }
      }
      const projectsDir = path.join(memoryDir, 'projects');
      if (fs.existsSync(projectsDir)) {
        for (const name of fs.readdirSync(projectsDir)) {
          if (!name.endsWith('.md')) continue;
          const slug = name.slice(0, -3);
          const repoName = slug.includes('__') ? slug.replace('__', '/').toLowerCase() : '';
          mdEntries.push(...parseMarkdownMemoryEntries(path.join(projectsDir, name), { repo: repoName, category: 'project' }));
        }
      }
      for (const entry of mdEntries) {
        insert.run(entry.source_id, 'markdown_memory', entry.repo || '', entry.category || '', entry.title || '', entry.content || '');
        mdCount += 1;
      }
    }
  } catch {
    return { repo_memories: repoCount, markdown_memories: mdCount };
  }
  return { repo_memories: repoCount, markdown_memories: mdCount };
}

function buildFtsMatchQuery(rawQuery) {
  const tokens = String(rawQuery || '')
    .replace(/["'`(){}[\]^~:.*+\-/\\]/g, ' ')
    .split(/\s+/)
    .map(t => t.trim())
    .filter(t => t.length >= 2)
    .slice(0, 12);
  if (!tokens.length) return '';
  return tokens.map(t => `"${t}"`).join(' OR ');
}

export function searchMemoriesFts(store, { query = '', repo = '', limit = 8, maxChars = 2400 } = {}) {
  if (!store?.db) return { memories: [], fallback_used: false };
  const normRepo = normalizeRepo(repo);
  const maxRows = Math.max(1, Math.min(20, Math.floor(limit)));
  const ftsQuery = buildFtsMatchQuery(query);
  let rows = [];
  let fallbackUsed = false;

  if (ftsQuery) {
    try {
      rows = store.db.prepare(`
        SELECT
          f.source_id,
          f.source_type,
          f.repo,
          f.category,
          f.title AS fact_key,
          f.content,
          COALESCE(rm.confidence, 1) AS confidence,
          COALESCE(rm.updated_at, 0) AS updated_at,
          bm25(memory_fts) AS rank
        FROM memory_fts f
        LEFT JOIN repo_memories rm ON f.source_type = 'repo_memory' AND rm.id = f.source_id
        WHERE memory_fts MATCH ?
        ORDER BY
          CASE WHEN ? <> '' AND lower(f.repo) = ? THEN 0 WHEN f.repo = '' THEN 1 ELSE 2 END ASC,
          rank ASC,
          confidence DESC
        LIMIT ?
      `).all(ftsQuery, normRepo, normRepo, maxRows);
    } catch {
      rows = [];
    }
  }

  if (!rows.length && query && String(query).trim()) {
    fallbackUsed = true;
    const like = '%' + String(query).trim().toLowerCase().slice(0, 80) + '%';
    try {
      rows = store.db.prepare(`
        SELECT id AS source_id, 'repo_memory' AS source_type, repo, category, fact_key, content, confidence, updated_at
        FROM repo_memories
        WHERE (lower(content) LIKE ? OR lower(fact_key) LIKE ?)
        ORDER BY
          CASE WHEN ? <> '' AND lower(repo) = ? THEN 0 ELSE 1 END ASC,
          confidence DESC,
          updated_at DESC
        LIMIT ?
      `).all(like, like, normRepo, normRepo, maxRows);
    } catch {
      rows = [];
    }
  }

  const picked = [];
  let used = 0;
  for (const row of rows) {
    const line = `- [${row.category}] ${row.fact_key}: ${row.content}`;
    const addLen = line.length + (picked.length ? 1 : 0);
    if (used + addLen > maxChars) break;
    picked.push(row);
    used += addLen;
  }
  return { memories: picked, fallback_used: fallbackUsed };
}

export async function extractRepoMemoriesFromSettlement({
  store,
  task,
  passport,
  row,
  fetchImpl = globalThis.fetch,
  magpieUrl = process.env.MAGPIE_URL || '',
  magpieKey = process.env.MAGPIE_CLIENT_KEY || ''
} = {}) {
  try {
    if (!store?.db || !task) return;
    const fallbackInfraRepo = task.source === 'infra_repair'
      ? (normalizeRepo(task.body) || 'global/infra')
      : '';
    const repo = normalizeRepo(task.target_repo || passport?.repo_url || task.external_ref) || fallbackInfraRepo;
    if (!repo) return;
    if (row?.outcome !== 'done') return;

    // 1. Zero-cost deterministic extraction
    let evidence = null;
    try { evidence = row.evidence_json ? JSON.parse(row.evidence_json) : null; } catch {}
    const tests = Array.isArray(evidence?.tests) ? evidence.tests : [];
    for (const t of tests) {
      if (t?.status === 'passed' && typeof t.command === 'string' && t.command.trim()) {
        const cmd = normalizeText(t.command, 160);
        const key = 'cmd_' + crypto.createHash('sha1').update(cmd).digest('hex').slice(0, 10);
        upsertRepoMemory(store, {
          repo,
          category: 'build_test',
          fact_key: key,
          content: 'Verified command passed: ' + cmd,
          evidence_task_id: task.id
        });
      }
    }

    if (task.source === 'infra_repair' && row.summary) {
      const quirk = normalizeText(row.summary, 200);
      if (quirk) {
        const key = 'infra_' + normalizeText(task.infra_error_key || passport?.node_id || 'host', 60);
        upsertRepoMemory(store, {
          repo,
          category: 'env_quirk',
          fact_key: key,
          content: quirk,
          evidence_task_id: task.id
        });
      }
      return;
    }

    // 2. Lightweight LLM distillation only for heavy or reworked repository tasks
    const usedTokens = Number(passport?.used_tokens || 0);
    const hadRework = /rework|返工/i.test(String(row.summary || ''));
    if (!magpieUrl || (usedTokens <= 50000 && !hadRework)) return;

    const chatUrl = magpieUrl.replace(/\/$/, '') + (magpieUrl.endsWith('/chat/completions') ? '' : '/v1/chat/completions');
    const memTask = store.createTask({
      source: 'nera_decision',
      target_node: 'cloud',
      status: 'running',
      title: 'Repo memory distill: ' + repo,
      body: task.title || repo
    });
    const memPp = store.createPassport({
      task_id: memTask.id,
      node_id: 'cloud',
      engine: 'cloud-light',
      model_group: 'group/nera-brain',
      status: 'active',
      max_tokens: 0
    });
    let resp;
    let ok = false;
    try {
      resp = await fetchImpl(chatUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(magpieKey ? { Authorization: 'Bearer ' + magpieKey } : {}),
          'X-Nera-Task-Id': memTask.id,
          'X-Nera-Passport-Id': memPp.id
        },
        body: JSON.stringify({
          model: 'group/nera-brain',
          tools: [],
          messages: [
            {
              role: 'system',
              content: 'Extract at most 3 atomic reusable repository facts as a strict JSON array: [{"category":"build_test|env_quirk|arch_rule|failure_pit","fact_key":"short_snake_key","content":"<=200 chars fact"}]. Return [] if none.'
            },
            {
              role: 'user',
              content: JSON.stringify({
                repo,
                title: task.title,
                accept_report: String(row.summary || '').slice(0, 3000)
              })
            }
          ]
        })
      });
      ok = Boolean(resp?.ok);
    } finally {
      store.completePassportIfActive(memPp.id, ok ? 'completed' : 'expired');
      store.updateTaskStatus(memTask.id, ok ? 'done' : 'failed');
    }
    if (!resp?.ok) return;
    const data = await resp.json();
    const raw = String(data?.choices?.[0]?.message?.content || data?.content?.[0]?.text || '');
    const arrMatch = raw.match(/\[[\s\S]*\]/);
    if (!arrMatch) return;
    const items = JSON.parse(arrMatch[0]);
    if (!Array.isArray(items)) return;
    for (const item of items.slice(0, 3)) {
      if (item && typeof item === 'object') {
        upsertRepoMemory(store, {
          repo,
          category: item.category,
          fact_key: item.fact_key,
          content: item.content,
          evidence_task_id: task.id
        });
      }
    }
  } catch {
    // Never block or fail settlement on memory extraction.
  }
}
