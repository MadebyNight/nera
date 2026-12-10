#!/usr/bin/env node
/**
 * 遗忘体检（默认只列不删）
 *
 *   node tools/memory-forget.mjs                      # 列候选
 *   node tools/memory-forget.mjs --json               # 机器可读
 *   node tools/memory-forget.mjs --apply --id <ID>    # 明确遗忘指定一条（调用 memory.mjs forget）
 *
 * 自动评分只产生候选，不据此自动删除；约定类（用户/反馈）永不动。
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MEM = process.env.AGENT_MEMORY_DIR ? path.resolve(process.env.AGENT_MEMORY_DIR) : path.join(ROOT, 'memory');
const LOG = path.join(MEM, 'forget-log.md');
const MIN_TOTAL = 150;   // 少于这个数，不进入遗忘
const THRESHOLD = 40;    // 低于此分才可能被忘

const BASE = { 用户: 100, 反馈: 90, 项目: 70, 参考: 60, 认可: 70 };
// 用户/反馈是约定；认可里存的是"他认可过什么"，是风格基准，也先不碰
const PROTECTED = new Set(['用户', '反馈', '认可']);

const pad = (n) => String(n).padStart(2, '0');
const today = () => { const d = new Date(); return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()); };
const daysSince = (d) => Math.floor((Date.parse(today()) - Date.parse(d)) / 86400000);

function loadEntries() {
  const out = [];
  for (const f of fs.readdirSync(MEM).filter((x) => /^\d{4}-\d{2}-\d{2}\.md$/.test(x)).sort()) {
    const date = f.slice(0, 10);
    const text = fs.readFileSync(path.join(MEM, f), 'utf8');
    for (const chunk of text.split(/(?=<a id=")/)) {
      if (!chunk.trimStart().startsWith('<a id="m-')) continue;
      const g = (re) => ((chunk.match(re) || [])[1] || '').trim();
      const status = g(/\*\*状态\*\*：(.+)/);
      if (/^(已归档|已取代)$/.test(status)) continue;
      out.push({
        kind: 'memory', id: g(/^<a id="([^"]+)"/), date,
        title: g(/^### (.+)$/m), type: g(/\*\*类型\*\*：(.+)/), rule: g(/\*\*结论\*\*：(.+)/), status,
      });
    }
  }
  const jf = path.join(MEM, 'judgments.md');
  if (fs.existsSync(jf)) {
    for (const chunk of fs.readFileSync(jf, 'utf8').split(/(?=<a id=")/)) {
      if (!chunk.trimStart().startsWith('<a id="j-')) continue;
      const g = (re) => ((chunk.match(re) || [])[1] || '').trim();
      out.push({
        kind: 'judgment', id: g(/^<a id="([^"]+)"/), date: g(/\*\*日期\*\*：(.+)/),
        title: g(/^## (.+)$/m), type: '判断', rule: g(/\*\*判断\*\*：(.+)/),
        status: g(/\*\*状态\*\*：(.+)/),
      });
    }
  }
  return out;
}

const STOP = /[的了是我你他她它在和与不要有这那个吗呢吧啊就也都还把被让给对从到会能可以一下]/;
function grams(s) {
  const out = new Set();
  for (const seg of (s || '').match(/[\u4e00-\u9fff]+/g) || []) {
    for (let i = 0; i < seg.length - 1; i++) { const b = seg.slice(i, i + 2); if (!STOP.test(b)) out.add(b); }
  }
  return out;
}
function jaccard(a, b) {
  const A = grams(a), B = grams(b);
  if (!A.size || !B.size) return 0;
  let inter = 0;
  for (const x of A) if (B.has(x)) inter++;
  return inter / (A.size + B.size - inter);
}

function score(e, dupOf) {
  let s = e.type === '判断' ? (e.status && e.status !== '待验证' ? 35 : 55) : (BASE[e.type] ?? 50);
  s -= Math.min(40, Math.floor(daysSince(e.date) / 30) * 10);
  if (dupOf) s -= 15;
  return s;
}

const entries = loadEntries();

// 明确遗忘：只有显式 ID 才走到删除；自动评分永远只出候选。
const argv = process.argv.slice(2);
const applyAt = argv.indexOf('--apply');
if (applyAt >= 0) {
  const idAt = argv.indexOf('--id');
  const id = idAt >= 0 ? argv[idAt + 1] : (argv[applyAt + 1] && !argv[applyAt + 1].startsWith('--') ? argv[applyAt + 1] : '');
  if (!/^m-\d{8}-\d+$/.test(id || '')) {
    console.error('--apply 必须同时给出 --id m-YYYYMMDD-N；自动评分不会直接删除任何记忆。');
    process.exit(2);
  }
  const r = spawnSync(process.execPath, [path.join(ROOT, 'tools', 'memory.mjs'), 'forget', id, '--yes'], { stdio: 'inherit', windowsHide: true });
  process.exit(r.status ?? 1);
}
const rows = entries.map((e) => {
  let dupOf = '';
  for (const o of entries) {
    if (o.id === e.id || o.type !== e.type) continue;
    if (jaccard(e.title + e.rule, o.title + o.rule) >= 0.62) {
      if (!dupOf || o.date > dupOf) dupOf = o.id;
    }
  }
  return { ...e, dupOf, score: score(e, dupOf) };
});

const candidates = rows
  .filter((r) => !PROTECTED.has(r.type) && r.score < THRESHOLD)
  .sort((a, b) => a.score - b.score);

const report = {
  date: today(),
  total: rows.length,
  threshold: THRESHOLD,
  minTotal: MIN_TOTAL,
  eligible: rows.length >= MIN_TOTAL,
  candidates: candidates.map((c) => ({
    id: c.id, date: c.date, type: c.type, title: c.title, score: c.score,
    reason: c.dupOf ? '与 ' + c.dupOf + ' 内容重叠且得分低' : '长期未更新且价值偏低',
  })),
};

if (process.argv.includes('--json')) {
  console.log(JSON.stringify(report, null, 2));
  process.exit(0);
}

console.log('体检日期 ' + report.date + '，共 ' + report.total + ' 条' + (report.eligible ? '（已达可遗忘门槛）' : '（未到 ' + MIN_TOTAL + ' 条，本轮不动）'));
if (!candidates.length) { console.log('没有候选。'); process.exit(0); }
console.log('候选 ' + candidates.length + ' 条，按分数从低到高：');
for (const c of candidates) {
  console.log('- [' + c.score + '] ' + c.date + ' ' + c.type + ' · ' + c.title + '（' + c.id + '）— ' + (c.dupOf ? '与 ' + c.dupOf + ' 重叠' : '低价值'));
}
console.log('\n先只列不删。要真删，点一条明确的 ID：node tools/memory-forget.mjs --apply --id <ID>');
