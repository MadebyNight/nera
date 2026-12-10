#!/usr/bin/env node
/**
 * 工作空间清道夫：找遗留会话、遗留 worktree、遗留缓存和停用自动化。
 *
 *   node tools/workspace-janitor.mjs            只扫描，打印结果（默认不动任何东西）
 *   node tools/workspace-janitor.mjs --apply    执行"安全"那一档的删除
 *   node tools/workspace-janitor.mjs --precheck 有活可清就 exit 0，否则 exit 1（给自动化用）
 *   node tools/workspace-janitor.mjs --sessions-only [--apply] 只扫描/回收会话
 *
 * 安全边界：
 *   - 只通过 worker-release 回收可信结算、本轮可靠结束、精确归属资源；个人/活跃/未知会话不动
 *   - worktree 静态条件符合仍需并发身份守卫；当前原生 rm 无此守卫，仅报告 review
 *   - 只删 .cache 下面的子目录，不动 .cache 本身；工作区根目录和主 worktree 永不删
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { readSessionClock, clockReviewReason } from './session-end-clock.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const argv = new Set(process.argv.slice(2).filter((a) => a.startsWith('--')));
const APPLY = argv.has('--apply');
const PRECHECK = argv.has('--precheck');
const SESSIONS_ONLY = argv.has('--sessions-only');
const DAY = 86400000;
const WORKTREE_IDLE_DAYS = 7;
const CACHE_IDLE_DAYS = 14;
const AUTOMATION_IDLE_DAYS = 30;
const now = Date.now();

function orca(args) {
  const out = execFileSync('orca', [...args, '--json'], { encoding: 'utf8', timeout: 120000, maxBuffer: 64 * 1024 * 1024, windowsHide: true });
  const env = JSON.parse(out);
  if (!env.ok) throw new Error(env.error?.message || 'orca 调用失败');
  return { ...env.result, _meta: env._meta };
}

function git(cwd, args) {
  try {
    return execFileSync('git', args, { cwd, encoding: 'utf8', timeout: 60000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return null;
  }
}

function ageDays(ms) {
  if (!Number.isFinite(ms) || !ms) return null;
  return Math.round((now - ms) / DAY);
}

/** Stop 仅提供观察计时；仍需可信结算、原生精确归属与当前无活动证据。 */
export function scanSessions(terminals, agentsByWorktree, workers = [], nowMs = Date.now(), { runtimeId, readClock = readSessionClock } = {}) {
  const safe = [], review = [];
  for (const t of terminals) {
    const item = { handle: t.handle, title: t.title || '', worktreePath: t.worktreePath || '', idleHours: null };
    const protect = reason => { item.reason = reason; review.push(item); };
    if (!Array.isArray(workers)) { protect('未取得完整 Worker 归属证据'); continue; }
    const rows = workers.filter(w => (w.agentTerminalHandle || w.terminal || w.resource?.terminalHandle) === t.handle);
    const identity = t.ptyId && t.incarnationId ? t.ptyId + ':' + t.incarnationId : null;
    if (!identity || t.executionHostId !== 'local') { protect('终端身份或本机归属未知'); continue; }
    const current = rows.filter(w => w.resource?.endpointIncarnation === identity);
    if (rows.some(w => (!['completed', 'failed'].includes(w.dispatchStatus) && w.terminalState !== 'released')
      || w.terminalState === 'active')) { protect('存在活跃或未结算的 Worker，包含历史身份冲突'); continue; }
    if (rows.some(w => !w.resource?.endpointIncarnation) || current.length !== 1) {
      protect('当前 incarnation 归属不唯一或未知（个人会话不自动回收）'); continue;
    }
    const w = current[0], r = w.resource, id = w.dispatchId;
    const settled = ['completed', 'failed', 'stopped', 'abandoned'].includes(w.dispatchStatus)
      && ['succeeded', 'failed', 'cancelled'].includes(w.projection?.outcome);
    if (!settled) { protect('绑定活跃或未可信结算的 Worker'); continue; }
    if (!id || w.terminalState !== 'reclaimable' || r.ownershipState !== 'owned' || !r.id || !r.endpointId
      || r.ownerDispatchId !== id || r.originDispatchId !== id || r.terminalHandle !== t.handle
      || r.worktreeId !== t.worktreeId || r.retainedReason || w.projection?.evidence?.durable !== true
      || w.projection?.host?.id !== 'local' || r.releaseState !== 'not_requested') {
      protect('资源不可回收、被保留/复用或归属结算证据不足'); continue;
    }
    const agent = (agentsByWorktree.get(t.worktreeId) || []).find(a => a.paneKey === t.tabId + ':' + t.leafId);
    const liveness = w.projection?.liveness?.verdict;
    if (!['exited', 'live'].includes(liveness) || (agent && !['idle', 'done'].includes(agent.state))
      || (Object.hasOwn(agent || {}, 'agentWait') && agent.agentWait !== null)
      || w.projection?.attention?.requiresAction === true || w.projection?.attention?.categories?.length
      || ['working', 'running', 'waiting', 'permission', 'blocked', 'queued'].includes(w.projection?.stage?.activity)
      || /监·/.test(t.title || '') || w.role === 'supervisor') {
      protect('Agent 活跃/等待/监管或活动状态未知'); continue;
    }
    if (liveness === 'live') {
      const attention = w.projection?.attention;
      if (!agent || !Object.hasOwn(agent, 'agentWait') || agent.agentWait !== null
        || attention?.requiresAction !== false || !Array.isArray(attention.categories) || attention.categories.length
        || !['done', 'idle'].includes(w.projection?.stage?.activity)) {
        protect('live TUI 缺少明确无等待/attention 与本轮 done/idle 证据'); continue;
      }
      const family = new Set([id]);
      for (let size = -1; size !== family.size;) {
        size = family.size;
        for (const child of workers) if (family.has(child.creatorDispatchId)) family.add(child.dispatchId);
      }
      if (workers.some(child => !['completed', 'failed', 'stopped', 'abandoned'].includes(child.dispatchStatus)
        && (!Object.hasOwn(child, 'creatorDispatchId') || (child.dispatchId !== id && family.has(child.dispatchId))))) {
        protect('存在未结算子 Worker 或完整子 Worker 关联未知'); continue;
      }
      // 公开原生接口没有当前 root/generation/revision，旧 hook 文件不能独自证明 live TUI 未重启工作。
      protect('live TUI 缺少当前原生 root session/generation/revision 证明，仅 review；不以旧 hook ended 授权回收'); continue;
    }
    let observed;
    try { observed = readClock(t.handle); } catch { observed = { reason: 'hook 计时读取失败，保留' }; }
    const clock = observed?.clock;
    const clockReason = observed?.reason || clockReviewReason(clock, t, runtimeId, nowMs);
    if (clockReason) { protect(clockReason); continue; }
    const idleMs = nowMs - clock.endedObservedAt;
    Object.assign(item, { dispatchId: id, identity, resourceId: r.id, endpointId: r.endpointId, idleHours: Math.floor(idleMs / 360000) / 10,
      sessionId: clock.sessionId, generationId: clock.generationId, clockRevision: clock.revision,
      endedObservedAt: clock.endedObservedAt, runtimeId,
      reason: '本轮 hook 首次观察结束已满 30 分钟且可信结算，仅允许 guarded worker-release' });
    safe.push(item);
  }
  return { safe, review };
}

/** 普通来源只分类；没有原子身份守卫，完成历史不能授权自动 close。 */
export function scanOrdinarySessions(terminals, workers, { runtimeId, checks = [], automations = [], runs = [] } = {}) {
  const safe = [], review = [];
  for (const t of terminals) {
    if (workers.some(w => (w.agentTerminalHandle || w.terminal || w.resource?.terminalHandle) === t.handle)) continue;
    const check = checks.find(c => c.terminal === t.handle);
    const linked = runs.filter(r => t.ptyId && r.terminalPtyId === t.ptyId);
    const item = { handle: t.handle, source: check ? 'startup-check' : linked.length ? 'automation' : 'unknown', disposition: 'unknown' };
    if (check) {
      const identity = check.identity;
      const exact = identity && runtimeId && identity.runtimeId === runtimeId && t.executionHostId === 'local'
        && ['handle', 'ptyId', 'incarnationId', 'worktreeId', 'executionHostId'].every(k => identity[k] && identity[k] === t[k]);
      if (!exact) item.reason = '检查创建身份/runtime不符或旧回执不完整，保留';
      else if (check.result?.checkTerminal !== t.handle || !Number.isInteger(check.result.exitCode)) item.reason = '检查缺少精确结果/退出码，保留';
      else { item.disposition = 'review'; item.exitCode = check.result.exitCode; item.reason = '检查有结果；后台职责/用户接管仍需核，普通 close 无 CAS 原子守卫，不自动关闭'; }
    } else if (linked.length) {
      item.runIds = linked.map(r => r.id);
      const ids = new Set(linked.map(r => r.automationId));
      const a = ids.size === 1 ? automations.find(a => ids.has(a.id)) : null;
      item.reuseConfigured = a?.reuseSession === true;
      item.disposition = 'review';
      item.reason = '自动化精确 PTY 历史仅证明来源；reuse配置不等于实际复用，completed不等于当前退出，缺 CAS/后台与消息职责证据，保留';
    } else item.reason = '无精确 Worker/检查创建/自动化来源，用户/服务/未知窗口保留';
    review.push(item);
  }
  return { safe, review };
}

function ordinarySources(call) {
  const automationResult = call(['automations', 'list']);
  const automations = complete(automationResult, 'automations');
  // runs without limit is the native all-pages read; incomplete receipts remain unknown, never zero work.
  const runResult = call(['automations', 'runs']);
  verifyReceipt(runResult);
  if (!Array.isArray(runResult.runs) || runResult.nextCursor || runResult.page?.hasMore) throw new Error('Incomplete automation history');
  const machine = (() => { try { return fs.readFileSync(path.join(ROOT, '.machine'), 'utf8').trim(); } catch { return 'local'; } })();
  const resultDir = path.join(ROOT, 'machines', machine, 'local/nera-health');
  const checks = [];
  for (const name of fs.readdirSync(os.tmpdir()).filter(n => /^nera-bootstrap-[A-Za-z0-9-]+\.json$/.test(n))) {
    try {
      const mark = JSON.parse(fs.readFileSync(path.join(os.tmpdir(), name), 'utf8'));
      if (!mark.terminal) continue;
      let result;
      if (/^[A-Za-z0-9-]{8,100}$/.test(mark.sessionId || '')) {
        try { result = JSON.parse(fs.readFileSync(path.join(resultDir, 'workflow-startup-' + mark.sessionId + '.json'), 'utf8')); } catch {}
      }
      checks.push({ ...mark, result });
    } catch {}
  }
  return { checks, automations, runs: runResult.runs };
}

/** worktree：干净、无未推送、无活跃终端、闲置够久才删 */
export function scanWorktrees(worktrees, terminals, workers = []) {
  const safe = [], review = [];
  const liveByWorktree = new Map();
  for (const t of terminals) {
    // 待回收会话也需先真正释放并从完整 inventory 消失；断连不豁免。
    liveByWorktree.set(t.worktreeId, (liveByWorktree.get(t.worktreeId) || 0) + 1);
  }
  for (const w of worktrees) {
    if (w.isMainWorktree || w.git?.isMainWorktree) continue;
    const idle = ageDays(Number(w.lastActivityAt) || 0);
    const item = { worktreeId: w.id, path: w.path, branch: w.branch || '', idleDays: idle };
    const p = w.path;
    if (!p || !fs.existsSync(p)) { item.reason = '目录已不存在，只剩 Orca 登记'; review.push(item); continue; }
    if (!w.git) { item.reason = '非 git 工作区，留给人看'; review.push(item); continue; }
    if ((liveByWorktree.get(w.id) || 0) > 0) { item.reason = '还有活跃终端'; review.push(item); continue; }
    if (!Array.isArray(workers) || workers.some(worker =>
      (worker.resource?.worktreeId || worker.projection?.workspace?.id) === w.id && worker.terminalState !== 'released')) {
      item.reason = '还有未释放或状态未知的 Worker 资源'; review.push(item); continue;
    }
    const dirty = git(p, ['status', '--porcelain']);
    if (dirty === null) { item.reason = 'git 读不到状态'; review.push(item); continue; }
    if (dirty) { item.reason = '有未提交改动'; review.push(item); continue; }
    // conventions.md 的判据：工作区干净、不领先上游、HEAD 在某个远端分支上。
    // 没有 upstream 的 worktree 用 branch -r --contains HEAD 兜底判断，不再一律留给人工。
    const ahead = git(p, ['rev-list', '--count', '@{u}..HEAD']);
    if (ahead === null) {
      const remoteHas = git(p, ['branch', '-r', '--contains', 'HEAD']);
      if (!remoteHas) { item.reason = '远端没有这个提交'; review.push(item); continue; }
    } else if (ahead !== '0') { item.reason = '有 ' + ahead + ' 个未推送提交'; review.push(item); continue; }
    if (idle === null || idle < WORKTREE_IDLE_DAYS) { item.reason = '闲置 ' + (idle ?? '?') + ' 天，未到阈值'; review.push(item); continue; }
    item.reason = '静态条件符合，但原生 worktree rm 无并发终端身份守卫，保留人工确认';
    review.push(item);
  }
  return { safe, review };
}

/** 根目录越界：只报告不删，谁建错谁搬 */
const ROOT_ALLOW = new Set(['.agents', '.cache', '.codebuddy', '.git', '.gitattributes', '.gitignore', '.machine',
  'AGENTS.md', 'CLAUDE.md', 'CODEBUDDY.md', 'MEMORY-GUIDE.md', 'README.md', 'assistant', 'conventions.md',
  'machines', 'memory', 'profile.md', 'projects', 'tools', '每日工作汇总']);
function scanRoot() {
  const out = [];
  for (const name of fs.readdirSync(ROOT)) {
    if (ROOT_ALLOW.has(name)) continue;
    out.push({ path: path.join(ROOT, name), reason: '根目录不该出现的条目' });
  }
  return out;
}

/** 文件：只清 .cache 下闲置的子目录 */
function scanFiles() {
  const safe = [], review = [];
  const cache = path.join(ROOT, '.cache');
  if (!fs.existsSync(cache)) return { safe, review };
  for (const name of fs.readdirSync(cache)) {
    const full = path.join(cache, name);
    let st;
    try { st = fs.statSync(full); } catch { continue; }
    if (!st.isDirectory()) continue;
    if (name === 'diag-hooks' || name === 'memory-inbox' || name === 'session-end-clock') continue; // 计时证据、诊断和待整理草稿不清
    const idle = ageDays(st.mtimeMs);
    const item = { path: full, idleDays: idle };
    if (idle === null || idle < CACHE_IDLE_DAYS) continue;
    item.reason = '缓存闲置 ' + idle + ' 天';
    safe.push(item);
  }
  return { safe, review };
}

/** 自动化：停用且长期没跑过才算遗留；同名的只报告不删 */
function scanAutomations(list, runsByAutomation) {
  const safe = [], review = [];
  const byName = new Map();
  for (const a of list) byName.set(a.name, (byName.get(a.name) || 0) + 1);
  for (const a of list) {
    const last = a.lastRunAt ? ageDays(a.lastRunAt) : (a.createdAt ? ageDays(a.createdAt) : null);
    const item = { id: a.id, name: a.name, enabled: a.enabled, lastRunDays: last };
    if ((byName.get(a.name) || 0) > 1) { item.reason = '同名自动化有 ' + byName.get(a.name) + ' 个'; review.push(item); continue; }
    if (a.enabled) continue;
    if (last === null || last < AUTOMATION_IDLE_DAYS) { item.reason = '停用但最近 ' + (last ?? '?') + ' 天内有记录'; review.push(item); continue; }
    item.reason = '停用且 ' + last + ' 天没运行';
    safe.push(item);
  }
  return { safe, review };
}

/** 完整性检查失败必须抛错，不能把接口失败解释为零个活跃会话。 */
function verifyReceipt(result, paginated = false) {
  if (!result || result.partial === true || result.incomplete === true || result.truncated === true
    || result.error || (result.errors !== undefined && (!Array.isArray(result.errors) || result.errors.length))) {
    throw new Error('Incomplete or failed inventory receipt');
  }
  const warnings = result.warnings || [];
  if (!Array.isArray(warnings) || warnings.some(w => !paginated || result.page?.hasMore !== true
    || typeof w !== 'string' || !/^Showing \d+ of \d+ Dispatches, newest first; more are on later pages\. Follow page\.nextCursor with --cursor\.$/.test(w))) {
    throw new Error('Incomplete inventory warnings');
  }
  const scope = result.hostScope;
  if (scope && (!Array.isArray(scope.hostIds) || !scope.hostIds.includes('local')
    || !Array.isArray(scope.omittedHostIds) || scope.omittedHostIds.includes('local'))) {
    throw new Error('Incomplete local host scope');
  }
}
function complete(result, key) {
  verifyReceipt(result);
  const rows = result[key];
  if (!Array.isArray(rows) || (['terminals', 'worktrees'].includes(key) && !Number.isInteger(result.totalCount))
    || (result.totalCount !== undefined && result.totalCount !== rows.length)) throw new Error('Incomplete ' + key + ' inventory');
  return rows;
}
function pages(call, args, key, check = () => {}) {
  const rows = [], cursors = new Set();
  let cursor, total;
  for (let page = 0; page < 1000; page++) {
    const r = call([...args, ...(cursor ? ['--cursor', cursor] : [])]);
    check(r);
    verifyReceipt(r, true);
    if (!Array.isArray(r?.[key]) || (key === 'workers' && (!r.page || typeof r.page.hasMore !== 'boolean'
      || !Number.isInteger(r.page.total))) || (key === 'runs' && !Object.hasOwn(r, 'nextCursor'))) {
      throw new Error('Incomplete ' + key + ' page metadata');
    }
    if (r.page?.total !== undefined) {
      if (total !== undefined && total !== r.page.total) throw new Error('Changing page total');
      total = r.page.total;
    }
    rows.push(...r[key]);
    const next = r.page?.nextCursor ?? r.nextCursor;
    if (r.page?.hasMore === true && !next) throw new Error('Missing page cursor');
    if (r.page?.hasMore === false && next) throw new Error('Conflicting page cursor');
    if (!next) {
      if (total !== undefined && rows.length !== total) throw new Error('Incomplete page total');
      if (rows.length === 100 && !r.page && r.nextCursor === undefined) throw new Error('Unknown pagination completeness');
      return rows;
    }
    if (cursors.has(next)) throw new Error('Repeated page cursor');
    cursors.add(next); cursor = next;
  }
  throw new Error('Page bound exceeded');
}
export function collectInventory(call = orca) {
  const terminalResult = call(['terminal', 'list', '--limit', '10000']);
  const terminals = complete(terminalResult, 'terminals');
  const psResult = call(['worktree', 'ps', '--limit', '10000', '--agent-wait']);
  const ps = complete(psResult, 'worktrees');
  const args = ['orchestration', 'worker-list', '--limit', '100', '--full'];
  const first = call(args);
  verifyReceipt(first, true);
  let workers;
  if (first.scope?.source === 'all') {
    let initial = true;
    workers = pages(a => { if (initial) { initial = false; return first; } return call(a); }, args, 'workers',
      r => { if (r.scope?.source !== 'all') throw new Error('Worker scope is not all'); });
  } else if (['bound', 'flag'].includes(first.scope?.source)) {
    const runs = pages(call, ['orchestration', 'run-list', '--limit', '100', '--full'], 'runs');
    if (new Set(runs.map(r => r.id)).size !== runs.length || runs.some(r => !r.id)) throw new Error('Invalid Run inventory');
    workers = runs.flatMap(run => pages(call, [...args, '--run', run.id], 'workers', r => {
      if (r.scope?.source !== 'flag' || r.scope.run !== run.id) throw new Error('Worker Run scope mismatch');
    }));
  } else throw new Error('Unknown Worker scope');
  if (workers.some(w => !w.dispatchId) || new Set(workers.map(w => w.dispatchId)).size !== workers.length) throw new Error('Duplicate or missing Dispatch identity');
  const childLinkErrors = [];
  for (const w of workers) {
    if (['completed', 'failed', 'stopped', 'abandoned'].includes(w.dispatchStatus) || Object.hasOwn(w, 'creatorDispatchId')) continue;
    try {
      const show = call(['orchestration', 'worker-show', '--dispatch', w.dispatchId, '--full']);
      verifyReceipt(show);
      const d = show.dispatch;
      if (!w.runId || d?.id !== w.dispatchId || d.runId !== w.runId || !Object.hasOwn(d, 'creatorDispatchId')
        || (d.creatorDispatchId !== null && (typeof d.creatorDispatchId !== 'string' || !d.creatorDispatchId))
        || !terminalResult._meta?.runtimeId || show._meta?.runtimeId !== terminalResult._meta.runtimeId) {
        throw new Error('Unknown or mismatched child Dispatch/Run/runtime identity');
      }
      w.creatorDispatchId = d.creatorDispatchId;
    } catch (error) { childLinkErrors.push({ dispatchId: w.dispatchId, reason: error.message }); }
  }
  return { terminals, ps, workers, runtimeId: terminalResult._meta?.runtimeId,
    agentsByWorktree: new Map(ps.map(w => [w.worktreeId, w.agents || []])),
    coverage: { localComplete: true, workerScope: first.scope.source === 'all' ? 'all' : 'all-explicit-runs',
      workers: workers.length, terminals: terminals.length, omittedHosts: terminalResult.hostScope?.omittedHostIds || [], childLinkErrors } };
}

/** 预检不是原子锁；真正副作用只交给 Orca 的精确 Dispatch 资源释放守卫。 */
export function releaseSessions(candidates, call = orca, nowMs = Date.now(), readClock = readSessionClock) {
  return candidates.map(candidate => {
    try {
      const fresh = collectInventory(call);
      const current = scanSessions(fresh.terminals, fresh.agentsByWorktree, fresh.workers, nowMs,
        { runtimeId: fresh.runtimeId, readClock }).safe
        .find(item => item.handle === candidate.handle && item.dispatchId === candidate.dispatchId && item.identity === candidate.identity
          && item.resourceId === candidate.resourceId && item.endpointId === candidate.endpointId
          && item.runtimeId === candidate.runtimeId && item.sessionId === candidate.sessionId
          && item.generationId === candidate.generationId && item.clockRevision === candidate.clockRevision
          && item.endedObservedAt === candidate.endedObservedAt);
      if (!current) return { handle: candidate.handle, status: 'protected', reason: '执行前归属、结算或活动状态发生变化' };
      const receipt = call(['orchestration', 'worker-release', '--dispatch', current.dispatchId, '--full']);
      const state = receipt.state;
      // retained/pending/unknown 不代表关闭成功；不允许 terminal close 兜底。
      if (receipt.dispatchId !== current.dispatchId || !['released', 'already_released'].includes(state)) {
        return { handle: current.handle, dispatchId: current.dispatchId, status: 'not_released', receipt };
      }
      const after = collectInventory(call);
      const resource = after.workers.find(w => w.dispatchId === current.dispatchId);
      const stillThere = after.terminals.some(t => t.handle === current.handle && t.ptyId + ':' + t.incarnationId === current.identity);
      return { handle: current.handle, dispatchId: current.dispatchId,
        status: !stillThere && resource?.terminalState === 'released' && resource.resource?.releaseState === 'released'
          ? 'released' : 'not_released', receipt };
    } catch (e) { return { handle: candidate.handle, status: 'protected', reason: e.message }; }
  });
}

export function runJanitor({ sessionsOnly = false, apply = false, precheck = false, call = orca,
  nowMs = Date.now(), readClock = readSessionClock } = {}) {
  const inventory = collectInventory(call);
  const { terminals, workers, agentsByWorktree } = inventory;
  const sessions = scanSessions(terminals, agentsByWorktree, workers, nowMs, { runtimeId: inventory.runtimeId, readClock });
  let ordinary;
  const sourceErrors = [];
  try { ordinary = scanOrdinarySessions(terminals, workers, { runtimeId: inventory.runtimeId, ...ordinarySources(call) }); }
  catch (error) {
    sourceErrors.push(error.message);
    ordinary = scanOrdinarySessions(terminals, workers, { runtimeId: inventory.runtimeId });
  }
  // Preserve the existing sessions-only plan shape and release path; ordinary rows are review-only annotations.
  const byHandle = new Map(ordinary.review.map(item => [item.handle, item]));
  sessions.review = sessions.review.map(item => byHandle.has(item.handle)
    ? { ...item, ...byHandle.get(item.handle) } : item);
  const plan = { sessions };
  if (!sessionsOnly) {
    const worktrees = complete(call(['worktree', 'list', '--limit', '10000']), 'worktrees');
    const automations = complete(call(['automations', 'list']), 'automations');
    Object.assign(plan, { worktrees: scanWorktrees(worktrees, terminals, workers), files: scanFiles(),
      automations: scanAutomations(automations, null), root: { safe: [], review: scanRoot() } });
  }
  const safeCount = Object.values(plan).reduce((sum, group) => sum + group.safe.length, 0);
  const reviewCount = Object.values(plan).reduce((sum, group) => sum + group.review.length, 0);
  const errors = [], releases = [];
  if (apply && !precheck) {
    releases.push(...releaseSessions(sessions.safe, call, nowMs, readClock));
    for (const r of releases) if (r.status !== 'released') errors.push('保留终端 ' + r.handle + '：' + (r.reason || r.status));
    for (const f of plan.files?.safe || []) {
      try { fs.rmSync(f.path, { recursive: true, force: true }); } catch (e) { errors.push('删缓存 ' + f.path + '：' + e.message); }
    }
    for (const a of plan.automations?.safe || []) {
      try { call(['automations', 'remove', a.id]); } catch (e) { errors.push('删自动化 ' + a.name + '：' + e.message); }
    }
  }
  return { applied: apply && !precheck, sessionsOnly, coverage: { ...inventory.coverage,
    ordinarySources: { complete: sourceErrors.length === 0, errors: sourceErrors },
    timing: 'CodeBuddy command hooks 首次接收 Stop 的时刻，非模型原生结束时间',
    uncovered: ['原生 auto-release 由 Orca 设置独立管理，本外围脚本不控制或核验开关值', '未接线/无新根 prompt 快照、缺 ID、背景或排队完整状态未知均不作全知保证'] },
    safeCount, reviewCount, plan, releases, errors };
}

function main() {
  const out = runJanitor({ sessionsOnly: SESSIONS_ONLY, apply: APPLY, precheck: PRECHECK });
  if (PRECHECK) {
    process.stdout.write(JSON.stringify({ safe: out.safeCount, review: out.reviewCount, coverage: out.coverage }));
    process.exit(out.safeCount > 0 ? 0 : 1);
  }
  console.log(JSON.stringify(out, null, 2));
}

if (process.argv[1] && process.argv[1].replace(/\\/g, '/').endsWith('tools/workspace-janitor.mjs')) {
  try { main(); } catch (e) { console.error(e.message); process.exit(2); }
}
