#!/usr/bin/env node
/** 开收工与可重放自检；不启停自动化、不触发业务补跑。 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { collectHealth, inspectHooks, localParts, machineName, orca } from './automation-health.mjs';
import { workspaceRoot } from './runtime-paths.mjs';
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export function need(state = {}, now = Date.now()) {
  const p = localParts(now);
  if ([0, 6].includes(p.weekday)) return '';
  if (p.hour >= 9 && state.start !== p.date) return 'start';
  if (p.hour >= 20 && state.end !== p.date) return 'end';
  return '';
}
function read(file, fallback = {}) { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { if (e.code === 'ENOENT') return fallback; throw e; } }
function write(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + `.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2)); fs.renameSync(tmp, file);
}
function previousWorkday(now) {
  let t = now - 86400000;
  while ([0, 6].includes(localParts(t).weekday)) t -= 86400000;
  return localParts(t).date;
}
export function summarizeCheck(health, state, { now = Date.now(), repo, tasks } = {}) {
  const p = localParts(now), yesterday = previousWorkday(now);
  const lines = [`自检：${p.date}；自动化${health.summary.total}项，异常${health.summary.problems}，未检查${health.summary.unchecked}`];
  if (state.start && state.start <= yesterday && state.end !== yesterday) lines.push(`上个工作日${yesterday}未见收工记录`);
  for (const x of [...health.problems.slice(0, 3), ...health.unchecked.slice(0, 1)]) lines.push(`${x.subject}：${x.detail}`);
  lines.push(repo?.error ? `仓库：未检查：${repo.error}` : `仓库：${repo?.dirty ?? '?'}项未提交；本地跟踪引用ahead/behind=${repo?.ahead ?? '?'}/${repo?.behind ?? '?'}（未fetch）`);
  lines.push(tasks?.error ? `未结任务：未检查：${tasks.error}` : `未结任务：${tasks?.open?.length ?? 0}项（扫描${tasks?.scanned ?? 0}条）`);
  return lines;
}
async function openWork(call = orca) {
  const workers = [], seen = new Set(); let cursor;
  do {
    const r = await call(['orchestration', 'worker-list', '--include-remote', '--full', '--limit', '100', ...(cursor ? ['--cursor', cursor] : [])]);
    if (!Array.isArray(r.workers) || r.scope?.source !== 'all' || !r.page || typeof r.page.hasMore !== 'boolean') throw Error('任务全局范围或分页未核准');
    workers.push(...r.workers);
    cursor = r.page.nextCursor ?? r.nextCursor;
    if (r.page.hasMore && !cursor || cursor && seen.has(cursor)) throw Error('任务分页不完整');
    if (cursor) seen.add(cursor);
  } while (cursor);
  const closed = new Set(['completed', 'failed', 'cancelled', 'cancelled_by_user', 'stopped', 'abandoned']);
  const ids = workers.map(w => w.dispatchId);
  if (ids.some(id => !id) || new Set(ids).size !== ids.length) throw Error('任务身份重复或缺失');
  return { open: workers.filter(w => !closed.has(w.dispatchStatus ?? w.projection?.stage?.dispatch)).map(w => ({ id: w.dispatchId, run: w.runId, state: w.projection?.stage?.activity || 'unknown', liveness: w.projection?.liveness?.verdict || 'unknown' })), scanned: workers.length };
}

export async function check({ root = workspaceRoot(), now = Date.now(), fixture, call } = {}) {
  const local = path.join(root, 'machines', machineName(root), 'local');
  const stateFile = path.join(local, 'workday.json'), state = read(stateFile);
  let health;
  try { health = await collectHealth({ root, now, fixture, ...(call ? { call } : {}) }); }
  catch (e) { health = { generatedAt: new Date(now).toISOString(), automations: [], problems: [], unchecked: [{ subject: '自动化健康', detail: e.message }], summary: { total: 0, problems: 0, unchecked: 1 } }; }
  if (!fixture && !call) {
    health.unchecked.push(...inspectHooks({ root: ROOT }));
    health.summary.unchecked = health.unchecked.length;
  }
  const file = path.join(local, 'nera-health/latest.json');
  write(file, health);
  let repo;
  try {
    const git = args => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', windowsHide: true, timeout: 5000, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    const dirty = git(['status', '--porcelain']).split('\n').filter(Boolean).length;
    let ahead, behind;
    try { [behind, ahead] = git(['rev-list', '--left-right', '--count', 'origin/main...HEAD']).split(/\s+/).map(Number); } catch { /* 未登记上游 */ }
    repo = { dirty, ahead, behind };
  } catch { repo = { error: '仓库不可读' }; }
  let tasks;
  try { tasks = fixture ? fixture.tasks || { error: '回放夹具未含任务清单' } : await openWork(call); }
  catch (e) { tasks = { error: e.message }; }
  const complete = health.unchecked.length === 0 && !repo.error && !tasks.error;
  const checkedAt = new Date(now).toISOString();
  write(stateFile, { ...read(stateFile), lastCheckAt: checkedAt, lastCheckComplete: complete,
    ...(complete ? { start: localParts(now).date, startAt: checkedAt } : {}) });
  const lines = summarizeCheck(health, state, { now, repo, tasks });
  const result = { generatedAt: health.generatedAt, complete, health, repo, tasks, lines };
  write(path.join(local, 'nera-health/startup.json'), result);
  return result;
}
export async function runWorkday(args = process.argv.slice(2)) {
  const cmd = args[0] || 'status';
  const option = flag => { const i = args.indexOf(flag); return i >= 0 ? args[i + 1] : undefined; };
  const root = workspaceRoot(option('--root')), now = Date.parse(option('--now') || '') || Date.now();
  const stateFile = path.join(root, 'machines', machineName(root), 'local/workday.json'), state = read(stateFile);
  if (cmd === '--need') return process.stdout.write(need(state, now));
  if (cmd === 'status') return console.log(JSON.stringify({ today: localParts(now).date, need: need(state, now), state }));
  if (cmd === 'start') {
    const fixture = option('--fixture') ? read(option('--fixture')) : undefined;
    const r = await check({ root, now, fixture });
    console.log(args.includes('--json') ? JSON.stringify(r) : r.lines.join('\n'));
    process.exitCode = r.complete ? 0 : 2;
  } else if (cmd === 'end') {
    write(stateFile, { ...state, end: localParts(now).date, endAt: new Date(now).toISOString() });
    console.log('已记收工 ' + localParts(now).date);
  } else throw Error('用法：status | start --check [--json] | end | --need');
}
if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) runWorkday().catch(e => { console.error(e.message); process.exitCode = 2; });
