#!/usr/bin/env node
/**
 * 认领检查：这条任务是不是归我这个会话。
 *
 *   node tools/whoami.mjs                     # 我自己的身份：终端、绑定的 Run
 *   node tools/whoami.mjs --run run_xxx       # 我是不是这个 Run 的协调者
 *   node tools/whoami.mjs --dispatch ctx_xxx  # 这个 Dispatch 所属 Run 归不归我
 *
 * 退出码：0 是我的 / 3 不是我的 / 2 取不到身份
 *
 * 为什么需要它：同一个工作区里可能同时开着几个 Nera，cwd、身份卡、记忆全都一样，
 * 定时任务只看"工作区"就会投给任意一个。归属只能按终端和 Run 判断，不能按目录判断。
 */
import { spawnSync } from 'node:child_process';

const argv = process.argv.slice(2);
const pick = (flag, re) => {
  const i = argv.indexOf(flag);
  if (i >= 0) return argv[i + 1] || '';
  return argv.find((a) => re.test(a)) || '';
};
let runArg = pick('--run', /^run_[a-z0-9]+$/i);
const dispatchArg = pick('--dispatch', /^ctx_[a-z0-9]+$/i);

const handle = process.env.ORCA_TERMINAL_HANDLE || '';

function orca(sub) {
  const r = spawnSync('orca', sub, { encoding: 'utf8', windowsHide: true });
  if (r.status !== 0 && !r.stdout) return { ok: false, error: (r.stderr || '').trim().slice(0, 200) };
  try { return JSON.parse(r.stdout); } catch { return { ok: false, error: 'not json' }; }
}

if (!handle) {
  console.log('无 ORCA_TERMINAL_HANDLE：不是 Orca 托管的会话，无法判断归属。');
  process.exit(2);
}

const cur = orca(['orchestration', 'run-current', '--json']);
const bound = (cur.result && cur.result.run && cur.result.run.id) || '';

if (!runArg && dispatchArg) {
  const d = orca(['orchestration', 'worker-show', '--dispatch', dispatchArg, '--json']);
  runArg = (d.result && d.result.dispatch && d.result.dispatch.runId) || '';
  if (!runArg) {
    console.log('取不到 ' + dispatchArg + ' 所属 Run：' + ((d.error && d.error.message) || 'unknown'));
    process.exit(2);
  }
  console.log('dispatch ' + dispatchArg + ' → run ' + runArg);
}

if (!runArg) {
  console.log('handle: ' + handle);
  console.log('bound run: ' + (bound || '（未绑定）'));
  console.log('用法: node tools/whoami.mjs --run run_xxx | --dispatch ctx_xxx');
  process.exit(0);
}

const show = orca(['orchestration', 'run-show', '--id', runArg, '--json']);
const run = show.result && show.result.run;
if (!run) {
  console.log('取不到 ' + runArg + ' 的归属信息：' + ((show.error && show.error.message) || 'unknown'));
  process.exit(2);
}

const owner = run.coordinator_handle || '';
if (owner === handle && bound === runArg) {
  console.log('OWNER ' + runArg + ' → 归我（' + handle + '）');
  process.exit(0);
}
console.log('NOT_OWNER ' + runArg);
console.log('  协调者: ' + (owner || '（无）'));
console.log('  我的绑定: ' + (bound || '（未绑定）') + ' / ' + handle);
console.log('  结论: 不接这个任务。转给协调者，不做业务动作、不写台账、不改绑定。');
process.exit(3);
