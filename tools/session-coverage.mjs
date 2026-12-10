#!/usr/bin/env node
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

export const COVERAGE = 'workspace-independent-coverage:v1';
const SCAN_HOURS = 72;
const SCAN_MAX_RUNS = 80;
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export function insideWorkspace(value, workspace) {
  const normalize = s => path.win32.normalize(String(s || '')).replaceAll('\\', '/').replace(/[/]+$/, '').toLowerCase();
  const p = normalize(value), base = normalize(workspace);
  return !!base && (p === base || p.startsWith(base + '/'));
}
export function classify(terminals, worktrees, workers, runs, workspace, automationRuns = [], tasks = []) {
  const managed = new Set(workers.filter(w => ['dispatched', 'running'].includes(w.dispatchStatus)).map(w => w.agentTerminalHandle));
  const controllers = new Set(runs.filter(r => r.objective?.startsWith(COVERAGE)).map(r => r.coordinator_handle));
  for (const a of automationRuns.filter(a => a.status === 'dispatched')) {
    const t = terminals.find(t => a.terminalPaneKey === `${t.tabId}:${t.leafId}`);
    if (t) controllers.add(t.handle);
  }
  const candidates = [], skipped = [];
  for (const t of terminals) {
    let reason;
    const wt = worktrees.find(w => w.worktreeId === t.worktreeId);
    const a = wt?.agents?.find(a => a.paneKey === `${t.tabId}:${t.leafId}`);
    if (t.executionHostId !== 'local' || !insideWorkspace(t.worktreePath, workspace)) reason = 'outside-local-workspace';
    else if (!t.agentIdentity) reason = 'not-recognized-agent';
    else if (!t.connected || !t.incarnationId) reason = 'unverifiable';
    else if (managed.has(t.handle)) reason = 'native-dispatch';
    else if (controllers.has(t.handle)) reason = 'coverage-coordinator';
    else if (a && ['idle', 'done'].includes(a.state)) reason = 'idle-or-done';
    if (reason) { skipped.push({ handle: t.handle, reason }); continue; }
    candidates.push({ key: `${t.executionHostId}/${t.handle}/${t.incarnationId}`, handle: t.handle, incarnationId: t.incarnationId, worktreeId: t.worktreeId, worktreePath: t.worktreePath, agent: t.agentIdentity, state: ['working', 'permission'].includes(a?.state) ? a.state : 'unknown' });
  }
  const activeControllers = terminals.filter(t => controllers.has(t.handle) && t.connected && worktrees.some(w => w.worktreeId === t.worktreeId && w.agents?.some(a => a.paneKey === `${t.tabId}:${t.leafId}` && ['working','permission'].includes(a.state)))).map(t => t.handle);
  const monitors = workers.flatMap(w => {
    const task = tasks.find(t => t.id === w.taskId && (!t.run_id || t.run_id === w.runId));
    const key = task?.spec?.match(/coverage-target=([A-Za-z0-9_/-]+)/)?.[1];
    return key ? [{ key, dispatch: w.dispatchId, run: w.runId, handle: w.agentTerminalHandle, status: w.dispatchStatus, resource: w.terminalState, liveness: w.projection?.liveness?.verdict || 'unverifiable', activity: w.projection?.stage?.activity || 'unknown' }] : [];
  });
  const sessions = terminals.filter(t => t.executionHostId === 'local' && insideWorkspace(t.worktreePath, workspace) && t.agentIdentity && t.connected && t.incarnationId && !managed.has(t.handle) && !controllers.has(t.handle));
  const coverage = sessions.map(t => {
    const key = `${t.executionHostId}/${t.handle}/${t.incarnationId}`;
    const groups = new Map();
    for (const m of monitors.filter(m => m.key === key)) {
      const id = m.dispatch || m;
      if (!groups.has(id)) groups.set(id, []);
      groups.get(id).push(m);
    }
    const matched = [...groups.values()].filter(rows => rows.some(m => ['dispatched','running'].includes(m.status))).map(rows => {
      const paired = rows.every(m => m.dispatch && m.run && m.handle && m.run === rows[0].run && m.handle === rows[0].handle && ['dispatched','running'].includes(m.status) && m.liveness === 'live' && m.resource === 'active');
      return {
        ...rows[0],
        confirmed: paired && rows.every(m => ['working','waiting'].includes(m.activity)),
        pending: paired && rows.every(m => ['idle','done'].includes(m.activity))
      };
    });
    const active = matched.filter(m => m.confirmed);
    const candidate = candidates.find(c => c.key === key);
    const status = matched.length > 1 ? 'duplicate-monitors' : active.length === 1 ? 'monitor-running' : matched.length ? 'monitor-unconfirmed' : candidate ? 'missing-monitor' : 'idle-unassigned';
    return { key, handle: t.handle, state: candidate?.state || 'idle-or-done', status, monitors: matched };
  });
  // 可证配对但 idle/done 未证明事件监听：保留待核，既不补派也不放行继续发送。
  const pending = coverage.filter(c => c.status === 'monitor-unconfirmed' && c.state !== 'unknown' && c.monitors.length === 1 && c.monitors[0].pending);
  const gaps = coverage.filter(c => ['missing-monitor','monitor-unconfirmed','duplicate-monitors'].includes(c.status) && !pending.includes(c));
  return { candidates, skipped, activeControllers, coverage, gaps, pending };
}
function cli(args) {
  const executable = process.env.ORCA_CLI_COMMAND || (process.platform === 'win32' ? 'orca.exe' : process.env.ORCA_DEV_REPO_ROOT ? 'orca-dev' : 'orca-ide');
  const text = execFileSync(executable, [...args, '--json'], { encoding: 'utf8', timeout: 45000, maxBuffer: 32 * 1024 * 1024, windowsHide: true });
  const envelope = JSON.parse(text);
  if (!envelope.ok) throw new Error(envelope.error?.message || 'Orca request failed');
  return envelope.result;
}
export function discover(call = cli, workspace = process.env.AGENT_MEMORY_WORKSPACE || root) {
  const terminalResult = call(['terminal','list','--limit','10000']);
  const workspaceResult = call(['worktree','ps','--limit','10000']);
  if (terminalResult.truncated || workspaceResult.truncated) throw new Error('Incomplete session inventory; refusing to claim complete coverage');
  function pages(args, field) {
    const rows = [], seen = new Set(); let cursor;
    do {
      const page = call([...args, ...(cursor ? ['--cursor',cursor] : [])]);
      if (page.truncated || !Array.isArray(page[field])) throw new Error('Incomplete ' + field + ' inventory');
      rows.push(...page[field]);
      const next = page.page?.nextCursor ?? page.nextCursor;
      if (page.page?.hasMore && !next) throw new Error('Missing ' + field + ' cursor');
      cursor = page.page?.hasMore === false ? null : next;
      if (cursor && seen.has(cursor)) throw new Error('Repeated ' + field + ' cursor');
      if (cursor) seen.add(cursor);
    } while (cursor);
    return rows;
  }
  const runs = pages(['orchestration','run-list','--full','--limit','100'], 'runs');
  const workers = [], tasks = [];
  // 有界扫描，避免每轮跨全历史读取 tasks/workers；窗口外的监管状态未验证。
  const since = Date.now() - SCAN_HOURS * 60 * 60 * 1000;
  const eligibleRuns = runs.filter((r) => {
    const t = Date.parse(r.updated_at || r.created_at || '');
    // 没有时间戳的 Run 不当作旧的丢掉：宁可多扫一次，也不漏掉还可能活着的监管
    return !Number.isFinite(t) || t >= since;
  });
  const recentRuns = eligibleRuns.slice(0, SCAN_MAX_RUNS);
  for (const run of recentRuns) {
    const taskPage = call(['orchestration','task-list','--full','--run',run.id]);
    if (taskPage.truncated || !Array.isArray(taskPage.tasks) || (taskPage.count !== undefined && taskPage.count !== taskPage.tasks.length)) throw new Error('Incomplete task inventory');
    tasks.push(...taskPage.tasks);
    workers.push(...pages(['orchestration','worker-list','--full','--run',run.id,'--limit','100'], 'workers'));
  }
  const automations = call(['automations','list']).automations.filter(a => a.name === 'workspace独立会话监管');
  const automationRuns = [];
  for (const automation of automations) automationRuns.push(...pages(['automations','runs','--id',automation.id,'--limit','100'], 'runs'));
  return { ...classify(terminalResult.terminals, workspaceResult.worktrees, workers, runs, workspace, automationRuns, tasks), omittedHosts: terminalResult.hostScope?.omittedHostIds || [], coverageRuns: runs.filter(r=>r.objective?.startsWith(COVERAGE)).map(r=>({id:r.id,coordinator:r.coordinator_handle})), scanWindow: { runsSinceHours: SCAN_HOURS, maxScannedRuns: SCAN_MAX_RUNS, totalRuns: runs.length, scannedRuns: recentRuns.length, omittedEligibleRuns: eligibleRuns.length - recentRuns.length, outOfWindowRuns: runs.length - eligibleRuns.length, withinWindowComplete: eligibleRuns.length === recentRuns.length, note: 'tasks/workers 仅检查近 ' + SCAN_HOURS + ' 小时、最多 ' + SCAN_MAX_RUNS + ' 个 Run；窗口外及超出上限的监管未验证，missing 只表示本次扫描内未找到配对' }, scope:'local-terminal-agents', structuredSessions:'not-covered-by-terminal-inventory' };
}
export function requireMonitor(result, handle) {
  const target = result.coverage.find(c => c.handle === handle);
  if (!handle || !target || target.status !== 'monitor-running' || target.state === 'unknown') throw new Error(`Supervisor gate blocked: ${handle || 'missing target'} (${target?.state === 'unknown' ? 'unknown' : target?.status || 'not-verifiable'})`);
  return target;
}
export function guardedSend(call, result, handle, text) {
  const target = requireMonitor(result, handle);
  if (!text?.trim()) throw new Error('Missing continuation text');
  // 注入到别人终端的话会和用户手打混在一起，首行必须带来源标记（见 assistant/message-names.md）
  const marked = text.trimStart().startsWith('【') ? text : '【覆盖协调者→会话】' + text;
  const actual = call(['terminal','show','--terminal',handle]).terminal;
  const actualKey = `${actual.executionHostId}/${actual.handle}/${actual.incarnationId}`;
  if (actualKey !== target.key || !actual.connected) throw new Error('Target changed after coverage check');
  return call(['terminal','send','--terminal',handle,'--text',marked,'--enter']);
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const result = discover();
    const sendIndex = process.argv.indexOf('--continue-target');
    if (sendIndex >= 0) {
      const textIndex = process.argv.indexOf('--text');
      if (textIndex < 0) throw new Error('Missing --text');
      const receipt = guardedSend(cli, result, process.argv[sendIndex + 1], process.argv[textIndex + 1]);
      console.log(JSON.stringify({ receipt }, null, 2));
    } else console.log(JSON.stringify(result, null, 2));
    if(process.argv.includes('--precheck')) process.exitCode = result.gaps.length > 0 && result.activeControllers.length === 0 ? 0 : 1;
    const required = process.argv.indexOf('--require-target');
    if (required >= 0) {
      const handle = process.argv[required + 1];
      try { requireMonitor(result, handle); } catch { process.exitCode = 3; }
    }
  } catch(error) { console.error(error.message); process.exitCode = 2; }
}
