#!/usr/bin/env node
/** Markdown 真源的可重建全文缓存；hook 仅使用 recallReadOnly，不在提问时重建。 */
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// 默认仍是 <仓库>/memory；需要独立数据空间时用 AGENT_MEMORY_DIR 指向另一个 memory 目录。
const MEM = process.env.AGENT_MEMORY_DIR ? path.resolve(process.env.AGENT_MEMORY_DIR) : path.join(ROOT, 'memory');
const DB = process.env.AGENT_MEMORY_DB ? path.resolve(process.env.AGENT_MEMORY_DB) : path.join(MEM, '.index.db');
const VERSION = '3';
const DOCS = ['AGENTS.md', 'conventions.md', 'MEMORY-GUIDE.md', ...['identity', 'orchestration', 'supervisor', 'worker', 'coordination-authority', 'independent-sessions'].map(n => 'assistant/' + n + '.md')];
const fwd = p => p.replace(/\\/g, '/');
const hash = text => createHash('sha256').update(text).digest('hex');
const clean = text => String(text).replace(/\s+/g, ' ').trim();
const slug = text => text.toLowerCase().replace(/[^\p{L}\p{N}_ -]/gu, '').trim().replace(/\s+/g, '-');

function allowed(file) {
  return DOCS.includes(file) || file === 'tools/memory-index.mjs' || /^memory\/(?:[^/]+\.md|archive\/(?:[^/]+\/)*[^/]+\.md)$/.test(file) || /^\.agents\/skills\/(?:[^/]+\/)*[^/]+\.md$/.test(file);
}
/** memory/ 下的逻辑路径可能落在 AGENT_MEMORY_DIR，其余文档仍相对仓库根 */
function onDisk(file) {
  return file.startsWith('memory/') ? path.join(MEM, file.slice(7)) : path.join(ROOT, file);
}
function safeFile(file) {
  if (typeof file !== 'string' || file.includes('\\') || file.includes('\0') || path.isAbsolute(file) || file.split('/').some(p => p === '.' || p === '..') || !allowed(file)) return null;
  const full = path.resolve(onDisk(file));
  const inMemory = file.startsWith('memory/');
  const rel = inMemory ? file.slice(7) : file;
  const base = inMemory ? MEM : ROOT;
  try {
    let p = base;
    for (const part of rel.split('/')) { p = path.join(p, part); if (fs.lstatSync(p).isSymbolicLink()) return null; }
    if (!fs.statSync(full).isFile()) return null;
    // 目标文件本身不能是软链接；祖先目录是软链接（如 macOS 的 /tmp → /private/tmp）不算越界。
    // 所以拿"真实基准目录 + 同样的相对路径"做比较，而不是拿原样字符串比。
    const expected = path.join(fs.realpathSync(base), ...rel.split('/'));
    const actual = fs.realpathSync(full);
    return (process.platform === 'win32' ? actual.toLowerCase() === expected.toLowerCase() : actual === expected) ? full : null;
  } catch { return null; }
}
function signature(file) {
  const s = fs.statSync(file, { bigint: true });
  return [s.size, s.mtimeNs, s.ctimeNs, s.ino].map(String).join(':');
}
function budgetError() { const e = new Error('recall budget exceeded'); e.code = 'RECALL_BUDGET'; return e; }
function inventory(options = {}) {
  const started = performance.now(), maxFiles = options.maxFiles ?? 4000, maxMs = options.maxMs ?? 250;
  const files = [];
  let visited = 0;
  const check = () => { if (++visited > maxFiles * 8 || files.length >= maxFiles || performance.now() - started > maxMs) throw budgetError(); };
  const add = file => { check(); const full = safeFile(file); if (full) files.push({ file, stat: signature(full) }); };
  const walk = (dir, rel, prefix) => {
    check();
    if (!fs.existsSync(dir) || fs.lstatSync(dir).isSymbolicLink()) return;
    for (const e of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      check(); if (e.isSymbolicLink()) continue;
      const child = rel ? rel + '/' + e.name : e.name;
      if (e.isDirectory()) walk(path.join(dir, e.name), child, prefix);
      else if (e.isFile() && e.name.endsWith('.md')) add(prefix + child);
    }
  };
  walk(MEM, '', 'memory/'); walk(path.join(ROOT, '.agents/skills'), '', '.agents/skills/');
  for (const file of [...DOCS, 'tools/memory-index.mjs']) add(file);
  files.sort((a, b) => a.file.localeCompare(b.file));
  return files;
}
function snapshot() {
  const files = inventory({ maxFiles: 100000, maxMs: 30000 });
  for (const r of files) { r.text = fs.readFileSync(safeFile(r.file), 'utf8'); r.hash = hash(r.text); }
  return files;
}
function field(text, key) { return clean((text.match(new RegExp('\\*\\*' + key + '\\*\\*[：:]\\s*([^\\r\\n]+)')) || [])[1] || ''); }
/** 只有生效中的记忆进索引和召回：待确认没盖章、已归档、已取代、已过有效期的都不算约定 */
function activeMemory(body) {
  const expires = field(body, '有效至');
  const today = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai' }).format(new Date());
  return !/^(已归档|已取代|待确认|archived|superseded|pending)$/i.test(field(body, '状态')) && (!expires || expires >= today);
}
function entries(files) {
  const byId = new Map();
  const inactive = new Set();
  const put = row => { const old = byId.get(row.id); if (!old || row.priority < old.priority) byId.set(row.id, row); };
  for (const { file, text } of files) {
    if (!file.startsWith('memory/')) continue;
    for (const chunk of text.split(/(?=<a\s+id=")/)) {
      const id = chunk.match(/^<a\s+id="([mj]-[^"\r\n]+)"[^>]*><\/a>/)?.[1];
      if (!id) continue;
      // 待确认 / 已归档 / 已取代 / 过期 不进入正常召回；readSource 仍可按 ID 直接回读原文。
      if (!activeMemory(chunk)) { inactive.add(id); continue; }
      put({ id, file, anchor: id, title: clean(chunk.match(/^#{2,3}\s+(.+)$/m)?.[1] || id), type: id.startsWith('j-') ? '判断' : field(chunk, '类型'), date: file.match(/\d{4}-\d{2}-\d{2}/)?.[0] || field(chunk, '日期'), body: chunk.trim(), priority: file.startsWith('memory/archive/') ? 1 : 0, summaryOnly: false });
    }
  }
  // 历史 archive 索引由 memory.mjs 生成，链接相对 memory 根而非 archive 目录。
  for (const { file, text } of files.filter(x => x.file.startsWith('memory/'))) {
    for (const line of text.split(/\r?\n/)) {
      const m = line.match(/^- (\d{4}-\d{2}-\d{2}) · (.+?) · (.+?) — \[[^\]]+\]\(([^)#]+)#([mj]-[^)]+)\)/);
      if (!m || byId.has(m[5]) || inactive.has(m[5])) continue;
      const target = 'memory/' + m[4];
      if (!allowed(target) || target.split('/').some(p => p === '..')) continue;
      put({ id: m[5], date: m[1], type: m[2], title: m[3], body: line, file, anchor: '', target: target + '#' + m[5], priority: 2, summaryOnly: true });
    }
  }
  for (const { file, text } of files) {
    if (file.startsWith('memory/') || file.startsWith('tools/')) continue;
    const counts = new Map();
    for (const part of text.split(/\n(?=## )/)) {
      if (!part.trim()) continue;
      const title = clean(part.match(/^#{1,2} (.+)$/m)?.[1] || path.basename(file));
      const base = slug(title), n = counts.get(base) || 0; counts.set(base, n + 1);
      const anchor = base + (n ? '-' + n : '');
      put({ id: 'doc:' + file + '#' + anchor, file, anchor, title, body: part.trim(), type: file.startsWith('.agents/') ? '技能' : '规则文档', date: file, priority: 0, summaryOnly: false });
    }
  }
  return [...byId.values()];
}
function chunks(text) {
  const out = [];
  for (let start = 0; start < text.length; start += 1400) out.push(text.slice(start, start + 1600));
  return out.length ? out : [''];
}
function open(readOnly = false) { const db = new DatabaseSync(DB, { readOnly }); db.exec('PRAGMA busy_timeout = ' + (readOnly ? 100 : 1000)); return db; }
function meta(db, key) { return db.prepare('SELECT v FROM meta WHERE k=?').get(key)?.v; }
export function build() {
  const files = snapshot(), data = entries(files);
  fs.mkdirSync(path.dirname(DB), { recursive: true });
  let db;
  try { db = open(); db.exec('PRAGMA schema_version'); }
  catch (error) {
    db?.close();
    if (!/not a database|malformed/i.test(error.message)) throw error;
    fs.renameSync(DB, DB + '.invalid-' + Date.now()); db = open();
  }
  try {
    db.exec('BEGIN IMMEDIATE');
    try {
      db.exec('DROP TABLE IF EXISTS m; DROP TABLE IF EXISTS entries; CREATE TABLE IF NOT EXISTS meta(k TEXT PRIMARY KEY,v TEXT); CREATE TABLE entries(id TEXT PRIMARY KEY,file TEXT,anchor TEXT,title TEXT,type TEXT,date TEXT,body TEXT,summaryOnly INTEGER,target TEXT);');
      db.exec("CREATE VIRTUAL TABLE m USING fts5(id UNINDEXED,date UNINDEXED,type UNINDEXED,title,body,tokenize='trigram')");
      const ins = db.prepare('INSERT INTO entries VALUES (?,?,?,?,?,?,?,?,?)'), chunk = db.prepare('INSERT INTO m(id,date,type,title,body) VALUES (?,?,?,?,?)');
      for (const r of data) { ins.run(r.id, r.file, r.anchor, r.title, r.type, r.date, r.body, Number(r.summaryOnly), r.target || ''); for (const body of chunks(r.body)) chunk.run(r.id, r.date, r.type, r.title, body); }
      const put = db.prepare('INSERT OR REPLACE INTO meta VALUES (?,?)');
      put.run('version', VERSION);
      put.run('src_mtime', String(Math.max(0, ...files.map(r => Number(r.stat.split(':')[1]) / 1e6))));
      put.run('manifest', JSON.stringify(files.map(({ file, stat, hash }) => ({ file, stat, hash }))));
      put.run('fingerprint', hash(JSON.stringify(files.map(({ file, hash }) => [file, hash]))));
      // 读取期间的变化不盖成新鲜；已开始的事务也整体回滚。
      if (JSON.stringify(inventory({ maxMs: 30000, maxFiles: 100000 })) !== JSON.stringify(files.map(({ file, stat }) => ({ file, stat })))) throw new Error('memory sources changed while building');
      db.exec('COMMIT');
    } catch (error) { try { db.exec('ROLLBACK'); } catch {} throw error; }
  } finally { db.close(); }
  return data.length;
}
export function ensure() {
  const files = snapshot();
  let db, fresh = false;
  try {
    db = open(true);
    const manifest = JSON.parse(meta(db, 'manifest'));
    fresh = meta(db, 'version') === VERSION && meta(db, 'src_mtime') != null && meta(db, 'fingerprint') === hash(JSON.stringify(files.map(({ file, hash }) => [file, hash]))) && JSON.stringify(manifest) === JSON.stringify(files.map(({ file, stat, hash }) => ({ file, stat, hash })));
  } catch {} finally { db?.close(); }
  if (fresh) return;
  // 并发写者刚改过源文件时，构建会主动放弃；短暂重试，避免一条已写完的记忆因为索引重建被报成失败。
  for (let i = 0; ; i++) {
    try { build(); return; }
    catch (error) {
      const transient = /changed while building|locked|busy/i.test(error.message);
      if (!transient || i >= 2) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    }
  }
}

const STOP = /[的了是我你他她它在和与不要有这那个吗呢吧啊就也都还把被让给对从到会能可以一下]/;
export function queryTokens(text) {
  const out = new Set();
  for (const w of String(text).toLowerCase().match(/[a-z][a-z0-9_.-]{1,}/g) || []) out.add(w);
  for (const segment of String(text).match(/[\u4e00-\u9fff]+/g) || []) for (let i = 0; i + 2 <= segment.length; i++) { const t = segment.slice(i, i + 2); if (!STOP.test(t)) out.add(t); }
  return [...out].slice(0, 128);
}
export function relevance(row, prompt) {
  let title = 0, body = 0;
  const a = row.title.toLowerCase(), b = row.body.toLowerCase();
  for (const t of queryTokens(prompt)) { if (a.includes(t)) title += 3; else if (b.includes(t)) body++; }
  const phrase = clean(prompt).toLowerCase();
  const exact = phrase.length >= 3 && (a.includes(phrase) || b.includes(phrase)) ? 6 : 0;
  return { title, body, total: title + body + exact };
}
// 这些是问法/动作，不是适用主题；历史意图和已见状态不能补出缺失主题。
const GENERIC = new Set('当前 情况 这些 那些 优化 建议 推荐 方向 授权 全权 方案 之前 上次 以前 说过 记得 继续 怎么 如何 什么 哪些 是否 需要 应该 可以 还有 还是 关于 对于 按照 按推 进行 处理 问题 现在 这个 那个 一些 相关 说明 内容 使用 约定 原文 找到 保留 自己 重新 做过 工作 调整 改进 修改 补充 说的 还有'.split(' '));
export function selectRelevant(rows, prompt, limit = 5, options = {}) {
  const current = String(prompt).split(/(?:换个话题[，,：:]?|现在只问|现在只看|现在讨论)/).at(-1);
  const topic = current.replace(/对于|有什么|怎么|如何|什么|哪些|是否|需要|应该|可以|上次|之前|以前|说过|还记得|先不谈[^；;]+[；;]/g, ' ');
  const tokens = queryTokens(topic).filter(t => !GENERIC.has(t));
  if (!tokens.length) return [];
  const statistics = options.corpus || rows;
  const count = tokens.map(t => statistics.reduce((n, r) => n + Number((r.title + '\n' + r.body).toLowerCase().includes(t)), 0));
  const weights = count.map(n => 1 + Math.log(1 + statistics.length / (n || 1)));
  const total = weights.reduce((a, b) => a + b, 0);
  const scored = rows.map(row => {
    const title = row.title.toLowerCase(), body = row.body.toLowerCase();
    const exclusions = [...body.matchAll(/(?:不适用于|不适用|不用于|不采用)([^。；，\n]+)/g)].map(m => m[1]);
    const excluded = !/还是|而非|不是/.test(current) && exclusions.some(text => queryTokens(text).filter(t => !GENERIC.has(t)).some(t => tokens.includes(t)));
    let titleScore = 0, bodyScore = 0, matched = 0, titleMatches = 0;
    tokens.forEach((t, i) => {
      if (title.includes(t)) { titleScore += weights[i]; titleMatches++; }
      if (title.includes(t) || body.includes(t)) { bodyScore += weights[i]; matched++; }
    });
    return { row, titleMatches, matched, coverage: bodyScore / total, score: excluded ? 0 : titleScore * 3 + bodyScore };
  }).filter(x => x.coverage >= 0.30 && (x.titleMatches >= 2 || x.matched >= 3 && x.titleMatches >= 1 || tokens.length === 1 && x.titleMatches === 1));
  // 同前缀主体但不同主题：共享项目名本身不足以让凭据/退款等互相串入。
  for (const item of scored) for (const other of scored) {
    if (item === other || other.score <= item.score) continue;
    const a = item.row.title, b = other.row.title;
    let n = 0; while (n < Math.min(a.length, b.length) && a[n] === b[n]) n++;
    if (n >= 3 && current.includes(a.slice(0, n)) && !GENERIC.has(a.slice(0, n)) && a.length - n >= 2 && b.length - n >= 2 && queryTokens(a.slice(n)).filter(t => !GENERIC.has(t)).every(t => !tokens.includes(t))) item.score = 0;
  }
  scored.sort((a, b) => b.score - a.score || a.row.id.localeCompare(b.row.id));
  // 同一标题尾部而前置主体各异，且问句没有任一主体：保留歧义，不替用户选项目。
  const first = scored[0], second = scored[1];
  if (first && second && first.row.title !== second.row.title && Math.abs(first.score - second.score) < Math.max(first.score, second.score) * 0.25) {
    const a = first.row.title, b = second.row.title;
    let n = 0; while (n < Math.min(a.length, b.length) && a[a.length - n - 1] === b[b.length - n - 1]) n++;
    if (n >= 4) {
      const prefixes = [a.slice(0, -n), b.slice(0, -n)];
      if (prefixes.every(p => p.length >= 2 && !queryTokens(p).some(t => tokens.includes(t)))) return [];
    }
  }
  const best = scored[0]?.score || 0, groups = new Set(), hits = [];
  for (const x of scored) {
    if (x.score <= 0 || x.score < best * 0.50) continue;
    const key = x.row.id.startsWith('doc:') ? x.row.file : x.row.id;
    if (groups.has(key)) continue;
    groups.add(key); hits.push(x.row);
    if (hits.length >= limit) break;
  }
  return hits;
}
function query(db, q, limit, options = {}) {
  q = String(q).slice(0, 2000);
  const raw = q.split(/\s+/).filter(Boolean);
  const long = raw.filter(t => t.length >= 3).flatMap(t => /[\u4e00-\u9fff]/.test(t) && t.length > 6 ? Array.from({ length: t.length - 2 }, (_, i) => t.slice(i, i + 3)) : [t]).slice(0, 128);
  const short = raw.filter(t => t.length === 2);
  const params = [], conditions = [];
  if (long.length) {
    const alternatives = ['id IN (SELECT id FROM m WHERE m MATCH ?)'];
    params.push(long.map(t => '"' + t.replace(/"/g, '') + '"').join(' OR '));
    // 正常中文问句也可能只有两字关键词，不能要求它恰好共享三个连续字。
    for (const token of (/怎么|如何|什么|为什么|需要|能否|是否|[的了吗？?]/.test(q) ? queryTokens(q) : []).filter(t => /^[\u4e00-\u9fff]{2}$/.test(t))) {
      alternatives.push('(instr(title,?)>0 OR instr(body,?)>0)'); params.push(token, token);
    }
    conditions.push('(' + alternatives.join(' OR ') + ')');
  }
  if (short.length) for (const t of short.slice(0, 32)) { conditions.push('(instr(lower(title),?)>0 OR instr(lower(body),?)>0)'); params.push(t.toLowerCase(), t.toLowerCase()); }
  if (!conditions.length) return [];
  if (options.excludeJudgments) conditions.push("type != '判断'");
  const rows = db.prepare('SELECT * FROM entries WHERE ' + conditions.join(' AND ')).all(...params);
  if (options.relevantOnly) return selectRelevant(rows.map(row => ({ ...row, summaryOnly: Boolean(row.summaryOnly) })), q, limit, { corpus: db.prepare('SELECT title,body FROM entries' + (options.excludeJudgments ? " WHERE type != '判断'" : '')).all() });
  const scored = rows.map(row => ({ ...row, summaryOnly: Boolean(row.summaryOnly), score: relevance(row, q) }));
  scored.sort((a, b) => b.score.total - a.score.total || b.score.title - a.score.title || a.title.length - b.title.length || a.id.localeCompare(b.id));
  const seen = new Set(), hits = [];
  for (const row of scored) {
    const group = row.id.startsWith('doc:') ? 'doc:' + row.file : row.id;
    if (seen.has(group)) continue;
    seen.add(group); hits.push(row); if (hits.length >= limit) break;
  }
  return hits;
}
export function search(q, limit = 3) { ensure(); const db = open(true); try { return query(db, q, limit); } finally { db.close(); } }

/** 不重建、不写库；目录/元数据检查有预算，只对最终命中文件核内容哈希。 */
export function recallReadOnly(q, limit = 3, options = {}) {
  const start = performance.now(), stats = { files: 0, bytes: 0, elapsedMs: 0 };
  const result = (status, hits = []) => { stats.elapsedMs = Math.round(performance.now() - start); return { status, hits, stats }; };
  if (!fs.existsSync(DB)) return result('missing');
  let db;
  try {
    if (fs.statSync(DB).size > (options.maxDbBytes ?? 32 * 1024 * 1024)) return result('budget');
    db = open(true);
    db.exec('BEGIN');
    if (meta(db, 'version') !== VERSION || !meta(db, 'src_mtime')) return result('old');
    const manifest = JSON.parse(meta(db, 'manifest'));
    if (!Array.isArray(manifest)) return result('old');
    const current = inventory(options); stats.files = current.length;
    if (JSON.stringify(current) !== JSON.stringify(manifest.map(({ file, stat }) => ({ file, stat })))) return result('stale');
    const hits = query(db, q, Math.max(1, Math.min(limit, 50)), options), checked = new Set();
    for (const row of hits) {
      if (checked.has(row.file)) continue; checked.add(row.file);
      const file = safeFile(row.file), entry = manifest.find(x => x.file === row.file);
      if (!file || !entry) return result('stale');
      stats.bytes += fs.statSync(file).size;
      if (stats.bytes > (options.maxBytes ?? 2 * 1024 * 1024) || performance.now() - start > (options.maxMs ?? 250)) return result('budget');
      if (hash(fs.readFileSync(file)) !== entry.hash) return result('stale');
    }
    if (performance.now() - start > (options.maxMs ?? 250)) return result('budget');
    return result('ready', hits);
  } catch (error) { return result(error.code === 'RECALL_BUDGET' ? 'budget' : /locked|busy/i.test(error.message) ? 'locked' : 'unavailable'); }
  finally { db?.close(); }
}
export function searchReadOnly(q, limit = 3) { return recallReadOnly(q, limit).hits; }

/** ID 只作定位，最终返回的始终是受限 Markdown 原文，而非缓存正文。 */
export function readSource(ref) {
  let file, id, anchor;
  if (typeof ref === 'string') {
    if (/^[mj]-\d{8}-\d+$/.test(ref) || ref.startsWith('doc:')) id = ref;
    else { const parts = ref.split('#'); file = parts[0]; anchor = parts[1]; }
  } else if (ref) { file = ref.file; anchor = ref.anchor; id = ref.id; }
  let db;
  try {
    if (id && /^[mj]-\d{8}-\d+$/.test(id)) {
      const date = id.slice(2, 10).replace(/^(\d{4})(\d{2})(\d{2})$/, '$1-$2-$3');
      const direct = readSource({ file: id.startsWith('j-') ? 'memory/judgments.md' : 'memory/' + date + '.md', anchor: id });
      if (direct) return direct;
    }
    if (id) {
      db = open(true);
      if (meta(db, 'version') !== VERSION) return null;
      let row = db.prepare('SELECT * FROM entries WHERE id=?').get(id);
      if (!row) return null;
      file = row.file; anchor = row.anchor;
      if (file.startsWith('memory/archive/')) {
        const current = entries(snapshot()).find(r => r.id === id);
        if (!current) return null;
        row = current; file = current.file; anchor = current.anchor;
      }
      if (row.summaryOnly) {
        const full = safeFile(file); if (!full) return null;
        const line = fs.readFileSync(full, 'utf8').split(/\r?\n/).find(s => s.includes('#' + id + ')'));
        return line ? { id, file, anchor: '', summaryOnly: true, text: line, target: row.target } : null;
      }
    }
    const full = safeFile(file); if (!full || file.startsWith('tools/')) return null;
    const text = fs.readFileSync(full, 'utf8');
    if (!anchor) return { file, text, summaryOnly: false };
    if (/^[mj]-/.test(anchor)) {
      const chunk = text.split(/(?=<a\s+id=")/).find(c => c.startsWith('<a id="' + anchor + '"'));
      return chunk ? { id: anchor, file, anchor, text: chunk.trim(), summaryOnly: false } : null;
    }
    const doc = entries([{ file, text }]).find(r => r.anchor === anchor);
    return doc ? { id: doc.id, file, anchor, text: doc.body, summaryOnly: false } : null;
  } catch { return null; } finally { db?.close(); }
}
export function excerpt(body, prompt, budget = 180) {
  const text = clean(body), words = queryTokens(prompt);
  const positions = words.map(t => text.toLowerCase().indexOf(t)).filter(n => n >= 0);
  const at = positions.length ? Math.max(0, Math.min(...positions) - 40) : 0;
  return (at ? '…' : '') + text.slice(at, at + budget) + (text.length > at + budget ? '…' : '');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const cmd = process.argv[2] || 'status';
  if (cmd === 'build') console.log('索引已重建：' + build() + ' 条');
  else if (cmd === 'search') {
    const hits = search(process.argv.slice(3).join(' '), 5);
    if (!hits.length) console.log('没有命中');
    for (const h of hits) console.log('- [' + h.type + '] ' + h.date + ' ' + h.title + '（' + h.id + '；' + h.file + '#' + h.anchor + '）');
  } else if (cmd === 'read') {
    const source = readSource(process.argv[3]); if (source) console.log(source.text); else process.exitCode = 1;
  } else console.log(JSON.stringify(recallReadOnly('', 1)));
}
