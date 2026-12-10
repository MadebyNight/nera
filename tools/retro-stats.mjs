#!/usr/bin/env node
/**
 * 复盘取数：按北京时间汇总任务表与报结时长；不把任务状态当业务验收。
 *
 * 用法：
 *   node tools/retro-stats.mjs [--run run_xxx] [--file tasks.json] [--day YYYY-MM-DD] [--json]
 *
 * 不带 --run 时翻页读取全部 Run；--file 读已保存的 task-list --json --full 输出。
 * 数据缺失即报错；任务数不是派发数，返工须另核真实 Dispatch 关联。
 * 只读，不改任何编排状态。
 */
import { execFileSync } from 'node:child_process';
import { readFileSync, existsSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const argv = process.argv.slice(2);
const opt = { json: false, day: null, run: null, file: null };
for (let i = 0; i < argv.length; i += 1) {
  const a = argv[i];
  if (a === '--json') opt.json = true;
  else if (a === '--day') opt.day = argv[++i];
  else if (a === '--run') opt.run = argv[++i];
  else if (a === '--file') opt.file = argv[++i];
  else {
    console.error(`未知参数：${a}`);
    process.exit(2);
  }
}

function today() {
  return opt.day || new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai' }).format(new Date());
}

function parsePayload(text) {
  const start = text.indexOf('{');
  if (start === -1) return null;
  return JSON.parse(text.slice(start));
}

function loadTasks() {
  if (opt.file) {
    const payload = parsePayload(readFileSync(opt.file, 'utf8'));
    const tasks = payload?.result?.tasks || payload?.tasks;
    if (payload?.ok === false || !Array.isArray(tasks)) throw new Error('输入文件没有有效 tasks 数组');
    return tasks;
  }
  const runs = opt.run ? [opt.run] : (() => {
    const ids = [];
    const seen = new Set();
    let cursor;
    do {
      const out = execFileSync('orca', ['orchestration', 'run-list', '--limit', '100', '--json', ...(cursor ? ['--cursor', cursor] : [])], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
      const payload = parsePayload(out);
      if (payload?.ok === false || !Array.isArray(payload?.result?.runs)) throw new Error('run-list 读取不完整');
      ids.push(...payload.result.runs.map((r) => r.id));
      cursor = payload.result.nextCursor;
      if (cursor && seen.has(cursor)) throw new Error('run-list 游标重复');
      if (cursor) seen.add(cursor);
    } while (cursor);
    return [...new Set(ids)];
  })();
  const tasks = [];
  for (const run of runs) {
    const out = execFileSync('orca', ['orchestration', 'task-list', '--run', run, '--json', '--full'], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    const payload = parsePayload(out);
    if (payload?.ok === false || !Array.isArray(payload?.result?.tasks)) throw new Error(`task-list 读取不完整：${run}`);
    for (const t of payload.result.tasks) tasks.push({ ...t, run_id: t.run_id || run });
  }
  return [...new Map(tasks.map((t) => [t.id, t])).values()];
}

const day = today();
const all = loadTasks();
function timestamp(value) {
  if (!value) return null;
  const normalized = /^\d{4}-\d{2}-\d{2} \d/.test(value) ? `${value.replace(' ', 'T')}Z` : value;
  const date = new Date(normalized);
  if (!Number.isFinite(date.getTime())) throw new Error(`无效时间：${value}`);
  return date;
}
const rows = all
  .filter((t) => {
    const created = timestamp(t.created_at);
    return created && new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai' }).format(created) === day;
  })
  .map((t) => {
    const created = timestamp(t.created_at);
    const done = timestamp(t.completed_at);
    const title = t.task_title || t.title || '';
    return {
      title,
      status: t.status,
      created: t.created_at,
      minutes: done && done >= created ? Math.round((done - created) / 6000) / 10 : null,
      monitor: /监[·・]/.test(title),
      noise: /^New messages$/i.test(title.trim()),
      rework: !/复验/.test(title) && /返工/.test(title),
      reverify: /复验/.test(title),
    };
  })
  .sort((a, b) => a.created.localeCompare(b.created));

const work = rows.filter((r) => !r.monitor && !r.noise);
const done = work.filter((r) => r.status === 'completed' && r.minutes !== null).map((r) => r.minutes).sort((a, b) => a - b);
const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const inbox = process.env.NERA_MEMORY_INBOX || path.join(repo, '.cache/memory-inbox');
const metricRows = [];
for (const dir of [inbox, path.join(inbox, 'done')]) {
  if (!existsSync(dir)) continue;
  for (const file of readdirSync(dir).filter(n => n === day + '.jsonl')) for (const line of readFileSync(path.join(dir, file), 'utf8').split('\n')) {
    try { const row = JSON.parse(line); if (row.metric) metricRows.push(row.metric); } catch {}
  }
}
const stat = {
  replyLength: { casual: metricRows.filter(m => m.kind === 'casual').length, overlong: metricRows.filter(m => m.overlong).length, unclassified: metricRows.filter(m => m.kind === 'unclassified').length, unclassifiedOverLimit: metricRows.filter(m => m.kind === 'unclassified' && m.overLimit).length, basis: '仅有显式casual分类的回复，未分类不猜闲聊' },
  day,
  source: 'task-list（任务含消息续单，不等于业务派发数）',
  reworkBasis: '仅标题明确写返工的下限；实际返工与卡死重派须核 worker-show 的 retryOfDispatchId、followUpOf 和原因',
  completionBasis: 'completed 仅为原生报结，业务交付须另核证据',
  tasks: rows.length,
  workOrders: work.length,
  monitors: rows.filter((r) => r.monitor).length,
  noise: rows.filter((r) => r.noise).length,
  completed: work.filter((r) => r.status === 'completed').length,
  failed: work.filter((r) => r.status === 'failed').length,
  blocked: work.filter((r) => r.status === 'blocked').length,
  rework: work.filter((r) => r.rework).length,
  reverify: work.filter((r) => r.reverify).length,
  duration: done.length
    ? { n: done.length, median: done[Math.floor(done.length / 2)], min: done[0], max: done[done.length - 1], total: done.reduce((a, b) => a + b, 0) }
    : { n: 0 },
};

if (opt.json) {
  console.log(JSON.stringify(stat, null, 2));
} else {
  console.log(`${stat.day} 任务表：${stat.workOrders} 非监管任务（含消息续单）+ ${stat.monitors} 监管（另有 ${stat.noise} 条消息通知不计）`);
  console.log(`原生报结 ${stat.completed} / 失败 ${stat.failed} / 阻塞 ${stat.blocked}；标题明确返工至少 ${stat.rework} 单，独立复验 ${stat.reverify} 轮`);
  console.log(stat.reworkBasis);
  console.log(stat.completionBasis);
  console.log(`闲聊超长 ${stat.replyLength.overlong} 次；已分类 ${stat.replyLength.casual}，未分类 ${stat.replyLength.unclassified}（不猜场合，不阻断回复）`);
  if (stat.duration.n) {
    console.log(`任务创建至原生报结耗时：中位 ${stat.duration.median} 分，最短 ${stat.duration.min}，最长 ${stat.duration.max}，累计 ${stat.duration.total} 分（n=${stat.duration.n}；不是Dispatch派发至验收交付时长）`);
  }
  const slow = work.filter((r) => r.status === 'completed' && r.minutes !== null).sort((a, b) => b.minutes - a.minutes).slice(0, 3);
  if (slow.length) console.log(`最慢三单：${slow.map((r) => `${r.minutes}分 ${r.title}`).join('；')}`);
  const open = work.filter((r) => r.status !== 'completed');
  if (open.length) console.log(`未结算：${open.map((r) => `${r.status} ${r.title}`).join('；')}`);
}
