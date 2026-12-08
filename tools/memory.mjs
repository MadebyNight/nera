#!/usr/bin/env node
/**
 * 工作空间长期记忆
 *
 *   node tools/memory.mjs list [--limit N]       查看索引
 *   node tools/memory.mjs show <YYYY-MM-DD|ID>   查看某天完整记忆，或按 ID 看一条
 *   node tools/memory.mjs get <ID>               按 ID 读取一条（含已归档）
 *   node tools/memory.mjs search <关键词>         跨日搜索（只搜有效记忆）
 *   node tools/memory.mjs add --type feedback --title "..." --rule "..." [--why "..."] [--apply "..."] [--scope "..."] [--key "..."] [--supersedes <ID>]
 *   node tools/memory.mjs add --type judgment --title "..." --rule "..." --expect "..." [--why "..."]
 *   node tools/memory.mjs update <ID> [--title "..."] [--rule "..."] [--type ...] [--why "..."] [--apply "..."] [--scope "..."]
 *   node tools/memory.mjs archive <ID>           停用一条记忆，仍可按 ID 追溯
 *   node tools/memory.mjs forget <ID> --yes      明确遗忘一条记忆（同时清理索引）
 *   node tools/memory.mjs resolve <id> --outcome "..." [--status confirmed|refuted]   给判断盖章
 *   node tools/memory.mjs judgments [--all]      查看还没验证的判断
 *   node tools/memory.mjs lint                   校验格式与索引一致性
 *   node tools/memory.mjs reindex                以日期文件为准重建索引与判断清单
 *
 * 环境变量：MEMORY_MAX_INDEX（索引保留条数，默认 40）、
 *           AGENT_MEMORY_DIR（记忆目录，默认 <仓库>/memory）、
 *           AGENT_MEMORY_DB（索引库路径，默认 <记忆目录>/.index.db）。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ensure as ensureIndex, readSource } from './memory-index.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MEM = process.env.AGENT_MEMORY_DIR ? path.resolve(process.env.AGENT_MEMORY_DIR) : path.join(ROOT, 'memory');
const INDEX = path.join(MEM, 'index.md');
const ARCHIVE = path.join(MEM, 'archive');
const LOCK = path.join(MEM, '.write.lock');
const FORGET_LOG = path.join(MEM, 'forget-log.md');
const LOCK_STALE_MS = 60000;
const MAX_INDEX_LINES = Number(process.env.MEMORY_MAX_INDEX) || 40;

const TYPES = { user: '用户', feedback: '反馈', praise: '认可', project: '项目', reference: '参考', judgment: '判断' };

/** 判断记录：记我自己的判断、依据和可证伪的预期，结果出来再回来盖「成立 / 推翻」 */
const JUDG = path.join(MEM, 'judgments.md');
const JUDG_OPEN = new Set(['待验证', '']);
const JUDG_CLOSED = new Set(['成立', '推翻']);
const TYPE_BY_LABEL = Object.fromEntries(Object.entries(TYPES).map(([k, v]) => [v, k]));

/** 普通记忆状态。旧条目没有状态字段，一律视为有效。 */
const STATUS_LABEL = { active: '有效', superseded: '已取代', archived: '已归档', pending: '待确认' };
const STATUS_OF = {
  '': 'active', '有效': 'active', 'active': 'active',
  '已取代': 'superseded', 'superseded': 'superseded',
  '已归档': 'archived', 'archived': 'archived',
  '待确认': 'pending', 'pending': 'pending',
};
const statusOf = (e) => e.expires && e.expires < today() ? 'expired' : STATUS_OF[String(e.status || '').trim()] || 'active';
function provenance(opts) {
  if (opts.source && !['user', 'agent', 'external', 'unknown'].includes(opts.source)) throw new Error('--source 必须是 user/agent/external/unknown');
  if (opts.confidence && !['stated', 'observed', 'inferred'].includes(opts.confidence)) throw new Error('--confidence 必须是 stated/observed/inferred');
  if (opts.expires && (!/^\d{4}-\d{2}-\d{2}$/.test(opts.expires) || new Date(opts.expires + 'T00:00:00Z').toISOString().slice(0, 10) !== opts.expires)) throw new Error('--expires 需要真实 YYYY-MM-DD 日期');
  return Boolean(opts.source && opts.source !== 'user' || opts.confidence === 'inferred');
}

const pad = (n) => String(n).padStart(2, '0');
const addDays = (date, n) => { const d = new Date(date + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const daysPast = (date) => Math.floor((Date.parse(today() + 'T00:00:00Z') - Date.parse(date + 'T00:00:00Z')) / 86400000);
const today = () => { const d = new Date(); return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()); };
const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

const INDEX_HEAD = [
  '# 长期记忆索引',
  '',
  '> 跨机器共享的记忆入口。一行一条，最新的在上；超过 ' + MAX_INDEX_LINES + ' 条滚动到 archive/。',
  '> 需要细节时打开对应日期文件；不确定是否相关时只看标题即可。',
  '',
].join('\n');

function parse(argv) {
  const cmd = argv[0] || 'list';
  const opts = {};
  const rest = [];
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) opts[key] = true;
      else { opts[key] = next; i++; }
    } else rest.push(a);
  }
  return { cmd, opts, rest };
}

const pidAlive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
const ageOf = (file) => { try { return Date.now() - fs.statSync(file).mtimeMs; } catch { return Infinity; } };

/** 写操作串行化：锁跟数据目录走，不跟 /tmp 走；持有者进程已消失或超时才视为残留 */
function withLock(fn, timeoutMs = 10000) {
  fs.mkdirSync(MEM, { recursive: true });
  const start = Date.now();
  for (;;) {
    try {
      const fd = fs.openSync(LOCK, 'wx');
      fs.writeSync(fd, JSON.stringify({ pid: process.pid, at: Date.now(), host: os.hostname() }));
      fs.closeSync(fd);
      break;
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      let stale = false;
      try {
        const raw = fs.readFileSync(LOCK, 'utf8').trim();
        const info = raw ? JSON.parse(raw) : null;
        // 有 pid 就只看进程是否还活着：构建再慢也不能被当成残留抢走。
        // 空文件或没有 pid 才是异常残留，按年龄判定；刚创建还没写入的那几毫秒只是等待。
        stale = info && info.pid ? !pidAlive(info.pid) : ageOf(LOCK) > LOCK_STALE_MS;
      } catch {
        stale = ageOf(LOCK) > LOCK_STALE_MS;
      }
      if (stale) { try { fs.unlinkSync(LOCK); } catch {} continue; }
      if (Date.now() - start > timeoutMs) throw new Error('获取记忆锁超时: ' + LOCK);
      sleep(25);
    }
  }
  try {
    return fn();
  } finally {
    // 只释放自己的锁：A 释放时 B 可能已经接手，不能把 B 的锁删掉
    try {
      const info = JSON.parse(fs.readFileSync(LOCK, 'utf8') || '{}');
      if (info.pid === process.pid) fs.unlinkSync(LOCK);
    } catch {}
  }
}

/** 先写临时文件再换名；换名失败时退回直接写，保证失败不会留下半截文件 */
function writeAtomic(file, text) {
  const tmp = file + '.tmp-' + process.pid;
  fs.writeFileSync(tmp, text);
  try {
    fs.renameSync(tmp, file);
  } catch {
    try { fs.writeFileSync(file, text); } finally { try { fs.unlinkSync(tmp); } catch {} }
  }
}

function dailyFiles() {
  if (!fs.existsSync(MEM)) return [];
  return fs.readdirSync(MEM)
    .filter((f) => /^\d{4}-\d{2}-\d{2}\.md$/.test(f))
    .map((f) => f.replace(/\.md$/, ''))
    .sort()
    .reverse();
}

/** 把一天的文件拆成条目块，块以 <a id="..."> 开头 */
function parseDaily(date) {
  const file = path.join(MEM, date + '.md');
  if (!fs.existsSync(file)) return [];
  const text = fs.readFileSync(file, 'utf8');
  const out = [];
  for (const chunk of text.split(/(?=<a id=")/)) {
    if (!chunk.trimStart().startsWith('<a id="')) continue;
    const g = (re) => ((chunk.match(re) || [])[1] || '').trim();
    const id = g(/^<a id="([^"]+)"><\/a>/);
    if (!id) continue;
    out.push({
      date, id,
      title: g(/^### (.+)$/m),
      type: g(/\*\*类型\*\*：(.+)/),
      rule: g(/\*\*结论\*\*：(.+)/),
      why: g(/\*\*为什么\*\*：(.+)/),
      apply: g(/\*\*如何应用\*\*：(.+)/),
      scope: g(/\*\*范围\*\*：(.+)/),
      status: g(/\*\*状态\*\*：(.+)/),
      key: g(/\*\*幂等键\*\*：(.+)/),
      supersededBy: g(/\*\*替代\*\*：(.+)/),
      expires: g(/\*\*有效至\*\*：(.+)/),
      source: g(/\*\*来源\*\*：(.+)/),
      confidence: g(/\*\*可信类型\*\*：(.+)/),
      proposedSupersedes: g(/\*\*拟取代\*\*：(.+)/),
      raw: chunk.trim(),
    });
  }
  return out;
}

function indexLines(text) {
  return text.split('\n').filter((l) => l.startsWith('- '));
}

function indexLineOf(e) {
  return '- ' + e.date + ' · ' + e.type + ' · ' + e.title + ' — [详情](' + e.date + '.md#' + e.id + ')';
}

const byIdDesc = (a, b) => b.date.localeCompare(a.date) || (Number((b.id.match(/-(\d+)$/) || [0, 0])[1]) || 0) - (Number((a.id.match(/-(\d+)$/) || [0, 0])[1]) || 0);

/** 索引只收有效条目；归档文件里指向已停用条目的旧行一并清掉，避免过期线索复活 */
function writeIndex(all) {
  const live = all.filter((e) => statusOf(e) === 'active').sort(byIdDesc);
  const kept = live.slice(0, MAX_INDEX_LINES);
  const overflow = live.slice(MAX_INDEX_LINES);
  writeAtomic(INDEX, INDEX_HEAD + '\n' + kept.map(indexLineOf).join('\n') + (kept.length ? '\n' : ''));

  const byMonth = new Map();
  for (const e of overflow) {
    const k = e.date.slice(0, 7);
    if (!byMonth.has(k)) byMonth.set(k, []);
    byMonth.get(k).push(e);
  }
  const overflowIds = new Set(overflow.map((e) => e.id));
  if (!fs.existsSync(ARCHIVE) && !byMonth.size) return;
  fs.mkdirSync(ARCHIVE, { recursive: true });
  const months = new Set(byMonth.keys());
  for (const f of fs.readdirSync(ARCHIVE).filter((x) => x.endsWith('.md'))) months.add(f.slice(0, -3));

  for (const month of months) {
    const af = path.join(ARCHIVE, month + '.md');
    const head = fs.existsSync(af) ? fs.readFileSync(af, 'utf8') : '# ' + month + ' 归档记忆索引\n\n';
    const keptLines = [];
    for (const line of head.split(/\r?\n/)) {
      const m = line.match(/^- \d{4}-\d{2}-\d{2} · /);
      if (!m) { keptLines.push(line); continue; }
      const id = (line.match(/#([^)]+)\)/) || [])[1];
      // 归档索引只保留仍在溢出区的条目：滚回主索引或已停用的旧行都清掉。
      if (id && !overflowIds.has(id)) continue;
      keptLines.push(line);
    }
    const have = new Set(keptLines.filter((l) => l.startsWith('- ')));
    const add = (byMonth.get(month) || []).map(indexLineOf).filter((l) => !have.has(l));
    const text = keptLines.join('\n').replace(/\n{3,}$/g, '\n\n').trimEnd() + (add.length ? '\n' + add.join('\n') : '') + '\n';
    if (text !== head) writeAtomic(af, text);
  }
}

/** 判断记录单独存放：它是待验证的假设，不是约定。混进 index 会被后来的 Agent 当成结论 */
const JUDG_HEAD = [
  '# 判断记录',
  '',
  '> 我自己的判断，连同当时的依据和"怎样算错"。结果出来后用 resolve 盖「成立 / 推翻」。',
  '> 被推翻的比成立的更值钱，不要删。判断是假设不是约定，所以不写进 index.md。',
  '> 本文件由 tools/memory.mjs 维护，不要手改。',
  '',
].join('\n');

function parseJudgments() {
  if (!fs.existsSync(JUDG)) return [];
  const text = fs.readFileSync(JUDG, 'utf8');
  const out = [];
  for (const chunk of text.split(/(?=<a id=")/)) {
    if (!chunk.trimStart().startsWith('<a id="')) continue;
    const g = (re) => ((chunk.match(re) || [])[1] || '').trim();
    const id = g(/^<a id="([^"]+)"><\/a>/);
    if (!id) continue;
    out.push({
      id,
      title: g(/^## (.+)$/m),
      date: g(/\*\*日期\*\*：(.+)/),
      rule: g(/\*\*判断\*\*：(.+)/),
      why: g(/\*\*依据\*\*：(.+)/),
      expect: g(/\*\*预期\*\*：(.+)/),
      due: g(/\*\*复核\*\*：(.+)/),
      reaction: g(/\*\*你的反应\*\*：(.+)/),
      status: g(/\*\*状态\*\*：(.+)/),
      outcome: g(/\*\*结果\*\*：(.+)/),
    });
  }
  return out;
}

function serializeJudgments(entries) {
  const seq = (e) => Number((e.id.match(/-(\d+)$/) || [0, 0])[1]) || 0;
  const sorted = [...entries].sort((a, b) => b.date.localeCompare(a.date) || seq(b) - seq(a));
  const body = sorted.map((e) => [
    '<a id="' + e.id + '"></a>',
    '## ' + e.title,
    '',
    '- **日期**：' + e.date,
    '- **判断**：' + e.rule,
    '- **依据**：' + (e.why || '（未写）'),
    '- **预期**：' + e.expect,
    '- **复核**：' + (e.due || '—'),
    '- **你的反应**：' + (e.reaction || '未评'),
    '- **状态**：' + (e.status || '待验证'),
    '- **结果**：' + (e.outcome || '（待验证）'),
    '',
  ].join('\n')).join('\n');
  writeAtomic(JUDG, JUDG_HEAD + '\n' + (body ? body + '\n' : '（暂无判断记录）\n'));
}

function allEntries() {
  return dailyFiles().flatMap((d) => parseDaily(d));
}

function rebuildIndex() {
  const all = allEntries();
  writeIndex(all);
  return all;
}

/** 内存里定位一条普通记忆；判断记录不在这里处理 */
function findEntry(id) {
  for (const date of dailyFiles()) {
    const e = parseDaily(date).find((x) => x.id === id);
    if (e) return e;
  }
  return null;
}

function blockRange(text, id) {
  const start = text.indexOf('<a id="' + id + '"></a>');
  if (start < 0) return null;
  const next = text.indexOf('<a id="', start + 1);
  return { start, end: next < 0 ? text.length : next };
}

function replaceBlock(text, id, fn) {
  const range = blockRange(text, id);
  if (!range) return null;
  const block = text.slice(range.start, range.end);
  const updated = fn(block).replace(/\s+$/, '') + '\n\n';
  return text.slice(0, range.start) + updated + text.slice(range.end);
}

function removeBlock(text, id) {
  const range = blockRange(text, id);
  if (!range) return null;
  return (text.slice(0, range.start).replace(/\n+$/, '\n\n') + text.slice(range.end).replace(/^\n+/, '')).replace(/\n{3,}/g, '\n\n').trimEnd() + '\n';
}

/** 只改一个字段；字段不存在就补在块尾，值为空则删掉该行 */
function setField(block, label, value) {
  const re = new RegExp('^- \\*\\*' + label + '\\*\\*：.*$', 'm');
  if (re.test(block)) return value === '' ? block.replace(re, '').replace(/\n{3,}/g, '\n\n').trimEnd() : block.replace(re, '- **' + label + '**：' + value);
  return value === '' ? block.trimEnd() : block.trimEnd() + '\n- **' + label + '**：' + value;
}

function add(opts) {
  const type = String(opts.type || '').toLowerCase();
  if (!TYPES[type]) { console.error('--type 必须是 ' + Object.keys(TYPES).join(' / ')); process.exit(2); }
  const title = String(opts.title || '').trim();
  const rule = String(opts.rule || '').trim();
  if (!title || !rule) { console.error('缺少 --title 或 --rule'); process.exit(2); }
  const expect = String(opts.expect || '').trim();
  if (type === 'judgment' && !expect) {
    console.error('判断必须给 --expect：什么情况下这条判断算错。没有可证伪的预期就只是意见，不入记忆。');
    process.exit(2);
  }

  const pending = provenance(opts);
  const date = opts.date ? String(opts.date) : today();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) { console.error('--date 需要 YYYY-MM-DD'); process.exit(2); }

  return withLock(() => {
    if (type === 'judgment') {
      const entries = parseJudgments();
      const base = date.replace(/-/g, '');
      const n = entries.reduce((m, e) => Math.max(m, Number((e.id.match(new RegExp('^j-' + base + '-(\\d+)$')) || [0, 0])[1]) || 0), 0) + 1;
      const due = String(opts.due || '').trim() || addDays(date, 14);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(due)) { console.error('--due 需要 YYYY-MM-DD'); process.exit(2); }
      entries.push({ id: 'j-' + base + '-' + n, date, title, rule, why: String(opts.why || '').trim(), expect, due, status: '待验证', outcome: '', reaction: String(opts.reaction || '未评').trim() });
      serializeJudgments(entries);
      ensureIndex();
      console.log('已写入 judgments.md / ' + title + '（记 j-' + base + '-' + n + '）');
      return;
    }

    if (opts.supersedes) {
      const oldId = String(opts.supersedes).trim();
      if (!/^m-\d{8}-\d+$/.test(oldId)) { console.error('--supersedes 需要普通记忆 ID（m-YYYYMMDD-N）'); process.exit(2); }
      if (!findEntry(oldId)) { console.error('没找到要取代的记忆 ' + oldId); process.exit(1); }
    }
    if (opts.key) {
      const hit = allEntries().find((e) => e.key === String(opts.key).trim());
      if (hit) { ensureIndex(); console.log('幂等键已存在：' + hit.id + '，未重复写入'); return; }
    }

    const file = path.join(MEM, date + '.md');
    let body = fs.existsSync(file)
      ? fs.readFileSync(file, 'utf8')
      : '# ' + date + ' 记忆\n\n> 当日产生的长期约定与结论。没有就不该有这个文件。\n\n';

    const existing = allEntries();
    const same = existing.find((e) => statusOf(e) === 'active' && e.title === title && e.rule === rule);
    if (!opts.force && same) { ensureIndex(); console.log('相同内容已存在：' + same.id + '，未重复写入'); return; }
    const sameTitle = existing.find((e) => statusOf(e) === 'active' && e.title === title);
    if (sameTitle && !opts.force) {
      console.error('提示：已有同标题记忆 ' + sameTitle.id + '；只改内容请用 update，确实要新增一条请加 --force。');
    }

    const id = nextId(existing, date);

    const lines = ['<a id="' + id + '"></a>', '### ' + title, '', '- **类型**：' + TYPES[type], '- **结论**：' + rule];
    if (opts.why) lines.push('- **为什么**：' + String(opts.why).trim());
    if (opts.apply) lines.push('- **如何应用**：' + String(opts.apply).trim());
    if (opts.scope) lines.push('- **范围**：' + String(opts.scope).trim());
    if (opts.key) lines.push('- **幂等键**：' + String(opts.key).trim());
    if (opts.source) lines.push('- **来源**：' + opts.source);
    if (opts.confidence) lines.push('- **可信类型**：' + opts.confidence);
    if (opts.expires) lines.push('- **有效至**：' + opts.expires);
    if (pending) lines.push('- **状态**：待确认');
    if (pending && opts.supersedes) lines.push('- **拟取代**：' + opts.supersedes);
    lines.push('');
    writeAtomic(file, body.trimEnd() + '\n\n' + lines.join('\n'));

    if (opts.supersedes && !pending) {
      const oldId = String(opts.supersedes).trim();
      const oldDate = oldId.slice(2, 10).replace(/^(\d{4})(\d{2})(\d{2})$/, '$1-$2-$3');
      const oldFile = path.join(MEM, oldDate + '.md');
      const oldText = fs.readFileSync(oldFile, 'utf8');
      const marked = replaceBlock(oldText, oldId, (b) => setField(setField(b, '状态', STATUS_LABEL.superseded), '替代', id));
      if (marked) writeAtomic(oldFile, marked);
    }

    // 索引以日期文件为准重建，避免并发下的读改写丢失
    rebuildIndex();
    ensureIndex();
    console.log('已写入 ' + date + '.md / ' + title + (opts.supersedes ? '（取代 ' + opts.supersedes + '）' : ''));
  });
}

function nextId(entries, date) {
  const prefix = 'm-' + date.replace(/-/g, '') + '-';
  const max = entries.reduce((m, e) => (e.id.startsWith(prefix) ? Math.max(m, Number(e.id.slice(prefix.length)) || 0) : m), 0);
  return prefix + (max + 1);
}

/** 按 ID 改一条记忆：ID 不变，旧字段被就地替换，不做"新增一条再把旧的忘掉" */
function updateEntry(id, opts) {
  if (!/^m-\d{8}-\d+$/.test(id)) { console.error('update 只处理普通记忆 ID（m-YYYYMMDD-N）；判断记录用 resolve'); process.exit(2); }
  const pending = provenance(opts);
  const given = ['title', 'rule', 'type', 'why', 'apply', 'scope', 'key', 'source', 'confidence', 'expires'].filter((k) => k in opts);
  if (!given.length) { console.error('没有要改的字段；可用 --title --rule --type --why --apply --scope --key'); process.exit(2); }
  const type = given.includes('type') ? String(opts.type).toLowerCase() : '';
  if (type && (!TYPES[type] || type === 'judgment')) { console.error('--type 必须是 ' + Object.keys(TYPES).filter((k) => k !== 'judgment').join(' / ')); process.exit(2); }
  if (given.includes('title') && !String(opts.title).trim()) { console.error('--title 不能为空'); process.exit(2); }
  if (given.includes('rule') && !String(opts.rule).trim()) { console.error('--rule 不能为空'); process.exit(2); }

  return withLock(() => {
    const entry = findEntry(id);
    if (!entry) { console.error('没找到 ' + id); process.exit(1); }
    if (statusOf(entry) === 'archived') console.error('提示：这条已归档，更新后仍是归档状态；要恢复使用请手工去掉「状态」行。');
    const file = path.join(MEM, entry.date + '.md');
    const text = fs.readFileSync(file, 'utf8');
    const updated = replaceBlock(text, id, (block) => {
      let b = block;
      if (given.includes('title')) b = b.replace(/^### .+$/m, '### ' + String(opts.title).trim());
      if (type) b = setField(b, '类型', TYPES[type]);
      if (given.includes('rule')) b = setField(b, '结论', String(opts.rule).trim());
      if (pending) b = setField(b, '状态', '待确认');
      for (const [flag, label] of [['why', '为什么'], ['apply', '如何应用'], ['scope', '范围'], ['key', '幂等键'], ['source', '来源'], ['confidence', '可信类型'], ['expires', '有效至']]) {
        if (given.includes(flag)) b = setField(b, label, String(opts[flag]).trim());
      }
      return b;
    });
    if (!updated) { console.error('写入失败：没定位到 ' + id); process.exit(1); }
    writeAtomic(file, updated);
    rebuildIndex();
    ensureIndex();
    console.log('已更新 ' + id);
  });
}

function confirmEntry(id) {
  return withLock(() => {
    const entry = findEntry(id);
    if (!entry || STATUS_OF[entry.status] !== 'pending') throw new Error('没有这条待确认记忆');
    if (entry.expires && entry.expires < today()) throw new Error('这条记忆已过期，不能确认');
    const file = path.join(MEM, entry.date + '.md');
    const text = fs.readFileSync(file, 'utf8');
    writeAtomic(file, replaceBlock(text, id, b => setField(setField(b, '状态', '有效'), '来源', 'user')));
    if (entry.proposedSupersedes) {
      const old = findEntry(entry.proposedSupersedes);
      if (old && statusOf(old) === 'active') {
        const oldFile = path.join(MEM, old.date + '.md');
        writeAtomic(oldFile, replaceBlock(fs.readFileSync(oldFile, 'utf8'), old.id, b => setField(setField(b, '状态', '已取代'), '替代', id)));
      }
    }
    rebuildIndex(); ensureIndex();
    console.log('已确认 ' + id);
  });
}

function archiveEntry(id) {
  if (!/^m-\d{8}-\d+$/.test(id)) { console.error('archive 只处理普通记忆 ID（m-YYYYMMDD-N）'); process.exit(2); }
  return withLock(() => {
    const entry = findEntry(id);
    if (!entry) { console.error('没找到 ' + id); process.exit(1); }
    const file = path.join(MEM, entry.date + '.md');
    const text = fs.readFileSync(file, 'utf8');
    const updated = replaceBlock(text, id, (b) => setField(setField(b, '状态', STATUS_LABEL.archived), '归档日期', today()));
    if (!updated) { console.error('写入失败：没定位到 ' + id); process.exit(1); }
    writeAtomic(file, updated);
    rebuildIndex();
    ensureIndex();
    console.log('已归档 ' + id + '（仍可用 get 追溯，不再进入召回）');
  });
}

/** 明确遗忘：删除原文与索引行，日志只留 ID 和时间，不留标题和正文 */
function forgetEntry(id, opts) {
  if (!/^m-\d{8}-\d+$/.test(id)) { console.error('forget 只处理普通记忆 ID（m-YYYYMMDD-N）；判断记录不参与遗忘'); process.exit(2); }
  if (!opts.yes) { console.error('遗忘必须显式确认：node tools/memory.mjs forget ' + id + ' --yes'); process.exit(2); }
  return withLock(() => {
    const entry = findEntry(id);
    if (!entry) { console.error('没找到 ' + id); process.exit(1); }
    const file = path.join(MEM, entry.date + '.md');
    const text = fs.readFileSync(file, 'utf8');
    const updated = removeBlock(text, id);
    if (updated === null) { console.error('写入失败：没定位到 ' + id); process.exit(1); }
    writeAtomic(file, updated);
    // 当天最后一条被忘掉后不留空日期文件（"没有就不该有这个文件"）
    const leftovers = updated.split(/\r?\n/).filter((l) => l.trim() && !l.startsWith('#') && !l.startsWith('>')).length;
    if (!/<a id="/.test(updated) && !leftovers) fs.unlinkSync(file);
    rebuildIndex();
    ensureIndex();
    if (!fs.existsSync(FORGET_LOG)) {
      writeAtomic(FORGET_LOG, '# 遗忘日志\n\n> 只记 ID 与时间，不保留被遗忘的标题和正文。Git 历史、备份中仍可能有旧副本。\n\n');
    }
    fs.appendFileSync(FORGET_LOG, '- ' + new Date().toISOString() + ' · ' + id + ' · 已遗忘\n');
    console.log('已遗忘 ' + id + '：原文所在条目和索引行已删除');
    console.log('边界：Git 历史、备份和旧副本不会被本次操作改写，需要时另行处理。');
  });
}

/** 给一条判断盖章：结果出来了就回来改状态，不让清单变成意见墙 */
function resolveJudgment(id, opts) {
  const raw = String(opts.status || '').toLowerCase();
  const due = String(opts.due || '').trim();
  const onlyDue = !raw && !!due;
  const label = raw === 'refuted' ? '推翻' : raw === 'confirmed' ? '成立' : '';
  if (!onlyDue && !label) { console.error('--status 只能是 confirmed 或 refuted（只改期就只给 --due）'); process.exit(2); }
  if (due && !/^\d{4}-\d{2}-\d{2}$/.test(due)) { console.error('--due 需要 YYYY-MM-DD'); process.exit(2); }
  const outcome = String(opts.outcome || '').trim();
  if (!onlyDue && !outcome) { console.error('缺少 --outcome：后来实际发生了什么'); process.exit(2); }
  if (!/^j-\d{8}-\d+$/.test(id)) { console.error('id 格式应为 j-YYYYMMDD-N'); process.exit(2); }

  return withLock(() => {
    const entries = parseJudgments();
    const e = entries.find((x) => x.id === id);
    if (!e) { console.error('没找到 ' + id); process.exit(1); }
    const reaction = String(opts.reaction || '').trim();
    if (reaction) e.reaction = reaction;
    if (onlyDue) {
      e.due = due;
      serializeJudgments(entries);
      ensureIndex();
      console.log('已改期 ' + id + ' → ' + due);
      return;
    }
    e.status = label;
    e.outcome = outcome;
    if (due) e.due = due;
    serializeJudgments(entries);
    ensureIndex();
    console.log('已盖章 ' + id + ' → ' + label);
  });
}

function lint() {
  const problems = [];
  const entries = [];
  for (const date of dailyFiles()) {
    const text = fs.readFileSync(path.join(MEM, date + '.md'), 'utf8');
    const blocks = text.split(/(?=<a id=")/).filter((c) => c.trimStart().startsWith('<a id="'));
    if (!blocks.length) problems.push(date + '：没有任何条目');
    for (const b of blocks) {
      const id = (b.match(/^<a id="([^"]+)"><\/a>/) || [])[1];
      const title = (b.match(/^### (.+)$/m) || [])[1];
      const typeLabel = (b.match(/\*\*类型\*\*：(.+)/) || [])[1];
      const rule = (b.match(/\*\*结论\*\*：(.+)/) || [])[1];
      const status = ((b.match(/\*\*状态\*\*：(.+)/) || [])[1] || '').trim();
      if (!id) { problems.push(date + '：缺少 <a id>'); continue; }
      if (!/^m-\d{8}-\d+$/.test(id)) problems.push(date + '：id 格式应为 m-YYYYMMDD-N，实际 ' + id);
      if (!title) problems.push(date + ' / ' + id + '：缺少 ### 标题');
      if (!typeLabel || !TYPE_BY_LABEL[typeLabel.trim()]) problems.push(date + ' / ' + id + '：类型必须是 用户/反馈/认可/项目/参考');
      if (!rule) problems.push(date + ' / ' + id + '：缺少「结论」');
      if (typeLabel && typeLabel.trim() === '判断') problems.push(date + ' / ' + id + '：判断记录应写在 memory/judgments.md，不放进日期文件');
      if (status && !STATUS_OF[status]) problems.push(date + ' / ' + id + '：状态必须是 有效/已取代/已归档，实际 ' + status);
      if (status === STATUS_LABEL.superseded && !/\*\*替代\*\*：m-\d{8}-\d+/.test(b)) problems.push(date + ' / ' + id + '：已取代但没有「替代」ID');
      if (id && title && typeLabel && TYPE_BY_LABEL[typeLabel.trim()] && rule) {
        entries.push({ date, id, title: title.trim(), type: typeLabel.trim(), rule: rule.trim(), status, expires: ((b.match(/\*\*有效至\*\*：(.+)/) || [])[1] || '').trim() });
      }
    }
  }

  const active = entries.filter((e) => statusOf(e) === 'active');
  const activeIds = new Set(active.map((e) => e.id));
  const idx = fs.existsSync(INDEX) ? indexLines(fs.readFileSync(INDEX, 'utf8')) : [];
  const idxIds = new Set(idx.map((l) => (l.match(/#(m-\d{8}-\d+)\)/) || [])[1]).filter(Boolean));

  // 超出保留条数的旧条目会滚到 archive/，那部分不在 INDEX 里是正常的
  const archIds = new Set();
  if (fs.existsSync(ARCHIVE)) {
    for (const f of fs.readdirSync(ARCHIVE)) {
      if (!f.endsWith('.md')) continue;
      for (const l of indexLines(fs.readFileSync(path.join(ARCHIVE, f), 'utf8'))) {
        const id = (l.match(/#(m-\d{8}-\d+)\)/) || [])[1];
        if (id) archIds.add(id);
      }
    }
  }

  for (const id of activeIds) if (!idxIds.has(id) && !archIds.has(id)) problems.push('索引缺少条目：' + id);
  for (const id of idxIds) if (!activeIds.has(id)) problems.push('索引指向不存在或已停用的条目：' + id);
  for (const id of archIds) if (!activeIds.has(id)) problems.push('归档索引指向不存在或已停用的条目：' + id);

  // 判断记录自校验：独立文件，不走 index
  const judged = parseJudgments();
  for (const e of judged) {
    if (!/^j-\d{8}-\d+$/.test(e.id)) problems.push('judgments.md：id 格式应为 j-YYYYMMDD-N，实际 ' + e.id);
    if (!e.title) problems.push('judgments.md / ' + e.id + '：缺少 ## 标题');
    if (!e.rule) problems.push('judgments.md / ' + e.id + '：缺少「判断」');
    if (!e.expect) problems.push('judgments.md / ' + e.id + '：缺少「预期」，不可证伪');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(e.due || '')) problems.push('judgments.md / ' + e.id + '：缺少「复核」日期或格式不对');
    if (!JUDG_OPEN.has(e.status) && !JUDG_CLOSED.has(e.status)) problems.push('judgments.md / ' + e.id + '：状态必须是 待验证/成立/推翻，实际 ' + (e.status || '空'));
    if (JUDG_CLOSED.has(e.status) && (!e.outcome || e.outcome === '（待验证）')) problems.push('judgments.md / ' + e.id + '：已盖章但没有写「结果」');
  }
  if (fs.existsSync(JUDG) && fs.readFileSync(JUDG, 'utf8').includes('· 判断 ·')) problems.push('judgments.md：里面混进了 index 行格式');

  if (problems.length) {
    console.log('发现 ' + problems.length + ' 个问题：');
    for (const p of problems) console.log('  - ' + p);
    console.log('\n可运行 node tools/memory.mjs reindex 重建索引（格式问题需手工修）');
    process.exit(1);
  }
  const stopped = entries.length - active.length;
  console.log('校验通过：' + active.length + ' 条有效记忆' + (stopped ? '，' + stopped + ' 条已停用' : '') + '，索引一致');
}

function reindex() {
  return withLock(() => {
    const entries = rebuildIndex();
    ensureIndex();
    const judged = parseJudgments();
    const active = entries.filter((e) => statusOf(e) === 'active');
    console.log('索引已重建：' + active.length + ' 条有效' + (entries.length > active.length ? '，' + (entries.length - active.length) + ' 条已停用' : '') + '，保留前 ' + Math.min(active.length, MAX_INDEX_LINES) + ' 条；判断记录 ' + judged.length + ' 条，待验证 ' + judged.filter((e) => !JUDG_CLOSED.has(e.status)).length + ' 条');
  });
}

// ---- main ----
const { cmd, opts, rest } = parse(process.argv.slice(2));
fs.mkdirSync(MEM, { recursive: true });
if (!fs.existsSync(INDEX)) writeAtomic(INDEX, INDEX_HEAD + '\n');

if (cmd === 'add') { add(opts); }
else if (cmd === 'update') { updateEntry(String(rest[0] || ''), opts); }
else if (cmd === 'archive') { archiveEntry(String(rest[0] || '')); }
else if (cmd === 'confirm') { confirmEntry(String(rest[0] || '')); }
else if (cmd === 'forget') { forgetEntry(String(rest[0] || ''), opts); }
else if (cmd === 'resolve') { resolveJudgment(String(rest[0] || ''), opts); }
else if (cmd === 'judgments') {
  const all = parseJudgments();
  const list = opts.all ? all : all.filter((e) => !JUDG_CLOSED.has(e.status));
  if (!list.length) { console.log(opts.all ? '（暂无判断记录）' : '（暂无待验证判断）'); }
  else for (const e of list) {
    const late = JUDG_CLOSED.has(e.status) || !e.due ? 0 : daysPast(e.due);
    const tag = (e.status || '待验证') + (late > 0 ? '·已到期' + late + '天' : late === 0 ? '·今天到期' : '');
    console.log('- ' + e.date + ' · ' + e.title + ' [' + tag + ']  ' + e.id);
    console.log('  判断：' + e.rule);
    console.log('  预期：' + e.expect);
    if (e.outcome && e.outcome !== '（待验证）') console.log('  结果：' + e.outcome);
    if (e.reaction && e.reaction !== '未评') console.log('  你的反应：' + e.reaction);
  }
}
else if (cmd === 'lint') lint();
else if (cmd === 'reindex') { reindex(); }
else if (cmd === 'list') {
  const limit = Number(opts.limit) || 0;
  const lines = indexLines(fs.readFileSync(INDEX, 'utf8')).filter(line => {
    const id = line.match(/#(m-\d{8}-\d+)\)/)?.[1];
    const entry = id && findEntry(id);
    return !id || entry && statusOf(entry) === 'active';
  });
  console.log(lines.slice(0, limit || lines.length).join('\n') || '（暂无记忆）');
} else if (cmd === 'get' || cmd === 'show') {
  const ref = String(rest[0] || '');
  const source = readSource(/^\d{4}-\d{2}-\d{2}$/.test(ref) ? 'memory/' + ref + '.md' : ref);
  if (!source) { console.error('没有可读的记忆来源：' + ref); process.exit(1); }
  console.log(source.text);
} else if (cmd === 'search') {
  const kw = rest.join(' ');
  if (!kw) { console.error('用法: memory.mjs search <关键词>'); process.exit(2); }
  const hits = [];
  for (const date of dailyFiles()) {
    const text = fs.readFileSync(path.join(MEM, date + '.md'), 'utf8');
    for (const block of text.split(/(?=<a id=")/)) {
      if (!block.toLowerCase().includes(kw.toLowerCase())) continue;
      const status = ((block.match(/\*\*状态\*\*：(.+)/) || [])[1] || '').trim();
      const expires = ((block.match(/\*\*有效至\*\*：(.+)/) || [])[1] || '').trim();
      if (statusOf({ status, expires }) !== 'active') continue;
      const t = (block.match(/^### (.+)$/m) || [])[1] || '(无标题)';
      hits.push(date + ' · ' + t);
    }
  }
  console.log(hits.length ? hits.join('\n') : '未找到匹配');
} else {
  console.error('未知命令: ' + cmd);
  process.exit(2);
}
