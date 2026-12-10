#!/usr/bin/env node
/** 自动恢复白名单；维护暂停标记优先，--precheck / --apply 均遵守。 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { expectedAutomations } from './automation-health.mjs';
import path from 'node:path';
import { workspaceRoot } from './runtime-paths.mjs';

const WANTED = expectedAutomations.filter(a => a.expectedEnabled !== false).map(a => a.name);
const maintenanceFile = path.join(workspaceRoot(), '.cache', 'automation-maintenance.json');
function readMaintenance() {
  try { return JSON.parse(fs.readFileSync(maintenanceFile, 'utf8')); }
  catch (e) { if (e.code === 'ENOENT') return { version: 1, paused: [] }; throw e; }
}
function paused(read, id) {
  try {
    const m = read();
    if (m?.version !== 1 || !Array.isArray(m.paused) || !m.paused.every(id => typeof id === 'string')) return true;
    return m.paused.includes(id);
  } catch { return true; }
}
function orca(args) {
  const env = JSON.parse(execFileSync('orca', [...args, '--json'], { encoding: 'utf8', timeout: 60000, windowsHide: true }));
  if (!env.ok) throw new Error(env.error?.message || 'orca 调用失败');
  return env.result;
}
export function resumeAutomations(call = orca, options = {}) {
  const read = options.readMaintenance || readMaintenance;
  const list = call(['automations', 'list']).automations;
  if (!Array.isArray(list)) throw new Error('自动化清单不完整');
  const byName = new Map(list.map(a => [a.name, a]));
  const maintenance = [], off = [], missing = expectedAutomations.filter(job => !job.optional && !byName.has(job.name)).map(job => job.name);
  for (const name of WANTED) {
    const a = byName.get(name);
    if (!a || a.enabled) continue;
    if (a.name === '工作空间清理巡检' && paused(read, a.id)) maintenance.push(name);
    else off.push(name);
  }
  const resumed = [], failed = [];
  if (options.apply) for (const name of off) {
    const a = byName.get(name);
    // 扫描后才进入维护也不能被恢复；原生 edit 无 CAS，最后一瞬的并发仍由负责人避免。
    if (a.name === '工作空间清理巡检' && paused(read, a.id)) { maintenance.push(name); continue; }
    try { call(['automations', 'edit', a.id, '--enabled']); resumed.push(name); }
    catch (e) { failed.push(name + '：' + e.message); }
  }
  return { off, missing, maintenance, resumed, failed, total: list.length };
}
if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  try {
    const result = resumeAutomations(orca, { apply: process.argv.includes('--apply') });
    console.log(JSON.stringify(result, null, 2));
    if (process.argv.includes('--precheck')) process.exitCode = result.off.length ? 0 : 1;
  } catch (e) { console.error(e.message); process.exitCode = 2; }
}
