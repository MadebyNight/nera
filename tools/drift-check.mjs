#!/usr/bin/env node
/**
 * 卡死巡检：只看"还有没有新证据"，不评业务对错。
 *
 *   node tools/drift-check.mjs           打印全部活跃 Worker 的证据时间
 *   node tools/drift-check.mjs --precheck 有卡死嫌疑才 exit 0
 *
 * 判据：
 *   卡死 = Agent 状态 working，但终端 10 分钟没有新输出
 *   空转 = 还在输出，但 25 分钟工作区没有任何文件改动或提交（只提示，不告警）
 *   permission / idle 一律跳过——那是在等人或等许可，不是卡住
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const TERMINAL_DISPATCH = new Set(['completed', 'failed', 'cancelled', 'cancelled_by_user']);
const TERMINAL_WORKER = new Set(['succeeded', 'failed', 'stopped']);
const DEAD_MIN = 10;
const IDLE_MIN = 25;
const MIN = 60000;

function orca(args) {
  const out = execFileSync('orca', [...args, '--json'], { encoding: 'utf8', timeout: 60000, maxBuffer: 64 * 1024 * 1024, windowsHide: true });
  const env = JSON.parse(out);
  if (!env.ok) throw new Error(env.error?.message || 'orca 调用失败');
  return env.result;
}

function git(cwd, args) {
  try {
    return execFileSync('git', args, { cwd, encoding: 'utf8', timeout: 20000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch { return ''; }
}

/** 工作区里最新的文件改动时间：已提交的看提交时间，未提交的看文件 mtime */
function progressTime(dir) {
  let newest = 0;
  const commit = Number(git(dir, ['log', '-1', '--format=%ct']));
  if (Number.isFinite(commit) && commit > 0) newest = commit * 1000;
  const dirty = git(dir, ['status', '--porcelain']);
  if (dirty) {
    for (const line of dirty.split('\n').slice(0, 30)) {
      const file = line.slice(3).trim();
      if (!file) continue;
      try { newest = Math.max(newest, fs.statSync(path.join(dir, file)).mtimeMs); } catch { /* 可能已删除 */ }
    }
  }
  return newest;
}

const TERMINALS = orca(['terminal', 'list', '--limit', '10000']).terminals || [];
const PS = orca(['worktree', 'ps', '--limit', '10000']).worktrees || [];
const WORKERS = orca(['orchestration', 'worker-list', '--include-remote']).workers || [];

const termByHandle = new Map(TERMINALS.map((t) => [t.handle, t]));
const stateByPane = new Map();
for (const w of PS) for (const a of w.agents || []) stateByPane.set(a.paneKey, a.state);

const now = Date.now();
const rows = [];
for (const w of WORKERS) {
  if (TERMINAL_DISPATCH.has(String(w.dispatchStatus)) || TERMINAL_WORKER.has(String(w.workerState))) continue;
  const t = termByHandle.get(w.agentTerminalHandle);
  if (!t) continue;
  const state = stateByPane.get(t.tabId + ':' + t.leafId) || 'unknown';
  const outAge = Math.round((now - (t.lastOutputAt || 0)) / MIN);
  const pTime = t.worktreePath ? progressTime(t.worktreePath) : 0;
  const pAge = pTime ? Math.round((now - pTime) / MIN) : null;
  const row = {
    dispatch: w.dispatchId,
    task: w.taskId,
    run: w.runId,
    workerState: w.workerState,
    handle: w.agentTerminalHandle,
    path: t.worktreePath || '',
    state,
    outputMinutes: outAge,
    progressMinutes: pAge,
  };
  if (state === 'permission' || state === 'idle') row.verdict = 'waiting';
  else if (outAge >= DEAD_MIN) row.verdict = 'stale';
  else if (pAge !== null && pAge >= IDLE_MIN) row.verdict = 'spinning';
  else row.verdict = 'ok';
  rows.push(row);
}

const stale = rows.filter((r) => r.verdict === 'stale');
const spinning = rows.filter((r) => r.verdict === 'spinning');

if (process.argv.includes('--precheck')) {
  process.stdout.write(JSON.stringify({ checked: rows.length, stale: stale.length, spinning: spinning.length }));
  process.exit(stale.length > 0 ? 0 : 1);
}

console.log(JSON.stringify({ checked: rows.length, stale, spinning, all: rows }, null, 2));
