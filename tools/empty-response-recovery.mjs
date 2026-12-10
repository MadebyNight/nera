#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { randomUUID, createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const CACHE = path.join(ROOT, '.cache', 'empty-response-recovery-20261105');
export const DEFAULT_CONFIG = {
  directTargets: [{ handle: 'term_28c03ace-0261-4659-beea-589589fd6ca8', incarnation: '25fbb83e-4ca1-47ca-a83b-48eb2325ab13', worktreePath: 'E:/工作空间', sessionId: '01a1a45f-9912-775b-88c9-939dc7128962', source: 'user authorized primary' }],
  runs: ['run_fdc7f2d1c0c2', 'run_d08b19c0be50'],
  projectsRoot: path.join(os.homedir(), '.codebuddy', 'projects'),
  projectMappings: [],
};
const ALLOWED_RUNS = new Set(DEFAULT_CONFIG.runs);
const MAX_TAIL = 256 * 1024;
const BACKOFF = [5000, 30000, 120000];
const WINDOW = 10 * 60000;
const METADATA = new Set(['turn-metrics', 'summary', 'file-history-snapshot', 'session-meta', 'model-usage']);
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const normalize = value => String(value || '').replaceAll('\\', '/').replace(/\/+$/, '').toLowerCase();
const day = time => new Date(time).toISOString().slice(0, 10);
const hash = value => createHash('sha256').update(value).digest('hex');
const fail = code => { const error = new Error(code); error.recoveryReason = code; throw error; };
const TRANSIENT = new Set(['api-unavailable', 'incomplete-api', 'unknown-pagination', 'wrong-run', 'api-warning', 'changing-pagination', 'truncated-pagination', 'invalid-pagination', 'pagination-bound', 'incomplete-ps', 'pane-unknown', 'screen-unavailable', 'unknown-screen', 'screen-bottom-missing', 'current-wait-or-unknown', 'worker-wait-unknown', 'busy-or-unknown', 'input-not-empty', 'busy-wait-stop-screen', 'not-current-empty-screen']);
const ACTIVE = new Set(['observing', 'pending']);

export function isEmptyRecord(record, sessionId) {
  const p = record?.providerData;
  return record?.type === 'message' && record.role === 'assistant' && record.sessionId === sessionId
    && p?.skipRun === true && typeof p.error?.message === 'string' && p.error.message.startsWith('Empty stream:')
    && typeof p.conversationRequestId === 'string' && p.conversationRequestId.length > 0
    && Array.isArray(record.content) && record.content.some(c => c.type === 'output_text' && /^Model returned no valid response\b/.test(c.text || ''))
    ? p.conversationRequestId : null;
}

function complete(r) {
  if (!r || r.partial || r.truncated || r.incomplete || r.error || (r.errors && (!Array.isArray(r.errors) || r.errors.length))) fail('incomplete-api');
}
export async function workerPages(call, run) {
  if (!ALLOWED_RUNS.has(run)) fail('run-not-authorized');
  const rows = [], seen = new Set(); let cursor, total;
  for (let i = 0; i < 100; i++) {
    const r = await call(['orchestration', 'worker-list', '--run', run, '--full', '--limit', '100', ...(cursor ? ['--cursor', cursor] : [])]);
    complete(r);
    if (!Array.isArray(r.workers) || !Number.isInteger(r.page?.total) || typeof r.page.hasMore !== 'boolean') fail('unknown-pagination');
    if (r.scope && r.scope.run !== run) fail('wrong-run');
    if (r.warnings && (!Array.isArray(r.warnings) || r.warnings.some(w => typeof w !== 'string' || !/^Showing \d+ of \d+ Dispatches, newest first; more are on later pages\. Follow page\.nextCursor with --cursor\.$/.test(w) || !r.page.hasMore))) fail('api-warning');
    if (total !== undefined && total !== r.page.total) fail('changing-pagination'); total = r.page.total;
    rows.push(...r.workers);
    if (!r.page.hasMore) {
      if (r.page.nextCursor || rows.length !== total || new Set(rows.map(w => w.dispatchId)).size !== rows.length) fail('truncated-pagination');
      return rows;
    }
    cursor = r.page.nextCursor;
    if (!cursor || seen.has(cursor)) fail('invalid-pagination'); seen.add(cursor);
  }
  fail('pagination-bound');
}

function activeWorker(w, t) {
  const r = w.resource;
  return ALLOWED_RUNS.has(w.runId) && ['dispatched', 'running'].includes(w.dispatchStatus)
    && w.projection?.outcome === 'in_progress' && w.terminalState === 'active'
    && w.projection?.provider?.id === 'codebuddy' && w.projection?.host?.id === 'local'
    && r?.ownershipState === 'owned' && r.releaseState === 'not_requested' && !r.retainedReason
    && r.ownerDispatchId === w.dispatchId && r.originDispatchId === w.dispatchId
    && r.terminalHandle === t.handle && w.agentTerminalHandle === t.handle
    && r.worktreeId === t.worktreeId && r.endpointIncarnation === `${t.ptyId}:${t.incarnationId}`;
}

function screenGuard(s) {
  if (s?.source !== 'screen' || s.status !== 'running' || !Array.isArray(s.tail) || s.limited !== false || s.returnedLineCount !== s.tail.length) fail('unknown-screen');
  const lines = s.tail, prompts = lines.map((line, i) => /^\s*[>❯]/u.test(line) ? i : -1).filter(i => i >= 0);
  const at = prompts.at(-1);
  if (at === undefined || !/^\s*[>❯]\s*$/u.test(lines[at]) || (s.draft !== undefined && s.draft !== '')) fail('input-not-empty');
  if (at < lines.length - 12 || !lines.slice(at + 1).some(line => /\bID\s+[a-f0-9]{8,36}\b/i.test(line))) fail('screen-bottom-missing');
  const errorAt = lines.findLastIndex((line, i) => i < at && /^\s*└ Model returned no valid response\. Retry later(?:[,.]|$)/u.test(line));
  if (errorAt < 0 || prompts.some(i => i > errorAt && i < at)) fail('not-current-empty-screen');
  // Only the current error and bottom UI are relevant, never earlier conversation text.
  const current = lines.slice(errorAt + 1).filter(line => !/^\s*bypass permissions on \(meta\+m to cycle\)/u.test(line)).join('\n');
  if (/\b(?:task completed|all tasks complete|cancelled|canceled|paused|interrupted|actively stopped)\b|已取消|主动停止|已暂停|任务已完成|全部完成/iu.test(current)) fail('active-stop-or-completed-screen');
  if (/\b(?:esc\s+to\s+(?:interrupt|cancel)|running\s+\w+|permission|allow once|allow always|waiting for)\b|是否允许|等待批准/iu.test(current)) fail('busy-wait-stop-screen');
  const between = lines.slice(errorAt + 1, at);
  let feedbackSeen = false;
  for (let i = 0; i < between.length; i++) {
    if (/^[\s─━]*$/u.test(between[i])) continue;
    if (!feedbackSeen && /^[ \t]*● How is CodeBuddy doing this session\? \(optional\)[ \t]*$/u.test(between[i])
      && /^[ \t]*1: Bad[ \t]+2: Fine[ \t]+3: Good[ \t]+0: Dismiss[ \t]*$/u.test(between[i + 1] || '')) {
      feedbackSeen = true; i++; continue;
    }
    fail('unknown-screen');
  }
  return current;
}

function terminalGuard(t, target, sending = false) {
  if (!t || t.handle !== target.handle || t.incarnationId !== target.incarnation || !t.ptyId
    || t.executionHostId !== 'local' || t.agentIdentity !== 'codebuddy' || t.orphaned !== false
    || t.connected !== true || t.writable !== true
    || !t.worktreeId || !t.tabId || !t.leafId || normalize(t.worktreePath) !== normalize(target.worktreePath)) fail('identity-or-wait-blocked');
  if (sending && t.agentWait !== null) fail('current-wait-or-unknown');
}

export class Recovery {
  constructor({ config, state = {}, call, now = Date.now, save = () => {}, log = () => {} }) {
    this.config = config; this.state = state; this.call = call; this.now = now; this.save = save; this.log = log;
    this.started = new Set(); this.recoverUsed = false;
    state.events ||= {}; state.targets ||= {}; state.windows ||= {}; state.coverage ||= {};
    if (!Array.isArray(config.directTargets) || !Array.isArray(config.runs) || config.runs.some(r => !ALLOWED_RUNS.has(r))) fail('invalid-config');
    for (const t of config.directTargets) {
      if (!t.handle?.startsWith('term_') || !UUID.test(t.sessionId || '') || !t.incarnation || !t.worktreePath || !t.source) fail('unproven-direct-target');
      const primary = DEFAULT_CONFIG.directTargets[0];
      if (t.handle === primary.handle) {
        if (t.incarnation !== primary.incarnation || normalize(t.worktreePath) !== normalize(primary.worktreePath) || t.sessionId !== primary.sessionId || t.sessionFile) fail('primary-authorization-changed');
      } else if (!/disposable/i.test(t.source)) fail('direct-probe-source-required');
    }
    if (new Set(config.directTargets.map(t => t.handle)).size !== config.directTargets.length) fail('duplicate-direct-target');
  }
  record(target, event, status, receipt, reason = status) {
    const e = this.state.events[event];
    if (e) { e.reason = reason; e.stage = this.stage || 'observe'; }
    this.log({ target, event, time: this.now(), status, reason, stage: this.stage || 'observe', ...(receipt ? { receipt } : {}) });
    this.save(this.state);
  }
  async api(args, stage) {
    this.stage = stage;
    try { return await this.call(args); } catch { fail('api-unavailable'); }
  }
  coverage(target, status, reason, event = null) {
    this.state.coverage[target] = { status, reason, stage: this.stage, event, time: this.now() };
    this.save(this.state);
  }
  problem(target, error) {
    const reason = error.recoveryReason || (['ENOENT', 'EACCES', 'EBUSY'].includes(error.code) ? 'session-unavailable' : 'observation-unknown');
    const retryable = TRANSIENT.has(reason) || reason === 'session-unavailable';
    const events = Object.values(this.state.events).filter(e => e.target === target && ACTIVE.has(e.status));
    for (const e of events) {
      if (!retryable) e.status = 'blocked';
      e.reason = reason; e.stage = this.stage;
      this.record(target, e.id, e.status, undefined, reason);
    }
    this.coverage(target, retryable ? 'unavailable' : 'blocked', reason, events.at(-1)?.id || null);
    if (!events.length) this.record(target, null, reason);
  }
  async inventory() {
    const rows = [];
    for (const run of this.config.runs) rows.push(...await workerPages(args => this.api(args, 'inventory'), run));
    return rows;
  }
  async discover(rows) {
    const targets = new Map(this.config.directTargets.map(t => [t.handle, { ...t, direct: true }]));
    for (const w of rows) {
      const handle = w.agentTerminalHandle;
      if (!handle || targets.has(handle) || w.terminalState !== 'active' || w.projection?.outcome !== 'in_progress') continue;
      try {
        const t = (await this.api(['terminal', 'show', '--terminal', handle], 'discover')).terminal;
        if (t && activeWorker(w, t)) targets.set(handle, { handle, incarnation: t.incarnationId, worktreePath: t.worktreePath, dispatchId: w.dispatchId });
        else this.coverage(handle, 'blocked', 'not-unsettled-owned');
      } catch (error) { this.problem(handle, error); }
    }
    return [...targets.values()];
  }
  async view(target, rows, sending = false, snapshot = null) {
    const t = (await this.api(['terminal', 'show', '--terminal', target.handle], 'identity')).terminal;
    terminalGuard(t, target, sending);
    if (!target.direct) {
      const matches = rows.filter(w => w.agentTerminalHandle === target.handle);
      if (matches.filter(w => activeWorker(w, t) && w.dispatchId === target.dispatchId).length !== 1
        || matches.some(w => w.resource?.retainedReason || (w.resource?.endpointIncarnation === `${t.ptyId}:${t.incarnationId}` && !activeWorker(w, t)))) fail('not-unsettled-owned');
      if (sending) {
        const detail = await this.api(['orchestration', 'worker-show', '--dispatch', target.dispatchId, '--full'], 'worker-wait');
        if (detail.observation?.agentWait !== null) fail('worker-wait-unknown');
      }
    }
    this.stage = 'ps';
    const p = snapshot ? await snapshot() : await this.api(['worktree', 'ps', '--agent-wait', '--limit', '1000'], 'ps'); complete(p);
    if (!Array.isArray(p.worktrees) || p.totalCount !== p.worktrees.length || !p.hostScope?.hostIds?.includes('local') || p.hostScope.omittedHostIds?.includes('local')) fail('incomplete-ps');
    const agents = p.worktrees.filter(w => w.worktreeId === t.worktreeId).flatMap(w => w.agents || []).filter(a => a.paneKey === `${t.tabId}:${t.leafId}`);
    if (agents.length !== 1) fail('pane-unknown');
    const a = agents[0];
    if (a.agentType !== 'codebuddy') fail('pane-agent-identity');
    if (sending && a.interrupted === true) fail('active-user-stop');
    if (sending && (!['idle', 'done'].includes(a.state) || a.agentWait !== null || a.interrupted !== false)) fail('busy-or-unknown');
    const s = (await this.api(['terminal', 'read', '--terminal', target.handle, '--screen', '--limit', '500'], 'screen')).terminal;
    // Binding is permitted before an error is visible; sending always requires screenGuard.
    if (s?.source !== 'screen' || !Array.isArray(s.tail)) fail('screen-unavailable');
    const prefixes = [...s.tail.join('\n').matchAll(/\bID\s+([a-f0-9]{8,36})\b/gi)].map(m => m[1].toLowerCase());
    if (new Set(prefixes).size !== 1) fail('session-prefix-ambiguous');
    this.stage = 'session-binding';
    const mapping = (this.config.projectMappings || []).filter(m => normalize(m.worktreePath) === normalize(t.worktreePath));
    if (mapping.length > 1) fail('project-mapping-ambiguous');
    const folder = mapping[0]?.directory || t.worktreePath.replaceAll('\\', '/').replace(/^([A-Z]):/i, (_, drive) => drive.toLowerCase()).replace(/\/+$/, '').replaceAll('/', '-');
    if (!folder || folder === '..' || /[/\\]/.test(folder)) fail('project-mapping-invalid');
    let directory = path.join(this.config.projectsRoot, folder);
    if (target.sessionFile) {
      if (target.handle === DEFAULT_CONFIG.directTargets[0].handle || !/disposable/i.test(target.source || '') || !path.isAbsolute(target.sessionFile)) fail('session-override-forbidden');
      const relative = path.relative(path.resolve(this.config.projectsRoot), path.resolve(target.sessionFile));
      if (relative.startsWith('..') || path.isAbsolute(relative) || path.basename(target.sessionFile) !== target.sessionId + '.jsonl') fail('session-override-outside-projects');
      directory = path.dirname(target.sessionFile);
    }
    const realRoot = fs.realpathSync(this.config.projectsRoot), realDirectory = fs.realpathSync(directory);
    const realRelative = path.relative(realRoot, realDirectory);
    if (realRelative.startsWith('..') || path.isAbsolute(realRelative) || fs.lstatSync(directory).isSymbolicLink()) fail('project-link');
    const files = fs.readdirSync(directory).filter(name => name.endsWith('.jsonl') && UUID.test(name.slice(0, -6)) && name.startsWith(prefixes[0]));
    if (files.length !== 1) fail('session-file-ambiguous');
    const sessionId = files[0].slice(0, -6);
    if (target.sessionId && sessionId !== target.sessionId) fail('session-binding-changed');
    const file = path.join(directory, files[0]);
    if (fs.lstatSync(file).isSymbolicLink()) fail('session-link');
    return { terminal: t, screen: s, file, sessionId };
  }
  read(view, target, recoverCurrent) {
    const st = fs.statSync(view.file), today = day(this.now());
    const signature = `${st.dev}:${st.ino}:${st.birthtimeMs}`;
    let saved = this.state.targets[target.handle];
    const first = !this.started.has(target.handle); this.started.add(target.handle);
    const reset = first || !saved || saved.signature !== signature || saved.offset > st.size || saved.day !== today || saved.sessionId !== view.sessionId || saved.incarnation !== target.incarnation;
    if (reset) {
      saved = this.state.targets[target.handle] = { signature, offset: st.size, day: today, sessionId: view.sessionId, incarnation: target.incarnation };
      for (const e of Object.values(this.state.events)) if (e.target === target.handle && (e.status === 'observing' || (!first && e.status === 'pending'))) {
        e.status = 'cancelled'; this.record(target.handle, e.id, 'cancelled', undefined, first ? 'startup-eof-baseline' : 'session-reset');
      }
      this.save(this.state);
      if (!(first && recoverCurrent)) return [];
    }
    let start = reset ? Math.max(0, st.size - MAX_TAIL) : saved.offset;
    if (st.size - start > MAX_TAIL) { saved.offset = st.size; this.save(this.state); fail('increment-bound'); }
    const fd = fs.openSync(view.file, 'r'); let buffer;
    try { buffer = Buffer.alloc(st.size - start); fs.readSync(fd, buffer, 0, buffer.length, start); } finally { fs.closeSync(fd); }
    let text = buffer.toString('utf8');
    if (reset && start > 0) { const newline = text.indexOf('\n'); text = newline < 0 ? '' : text.slice(newline + 1); }
    const last = text.lastIndexOf('\n');
    const nextOffset = st.size - Buffer.byteLength(text.slice(last + 1));
    if (last < 0) return [];
    const records = [];
    for (const line of text.slice(0, last).split('\n')) {
      if (!line.trim()) continue;
      let record; try { record = JSON.parse(line); } catch { fail('malformed-session-record'); }
      if (record.sessionId !== undefined && record.sessionId !== view.sessionId) fail('session-record-mismatch');
      if (METADATA.has(record.type)) continue;
      if (record.sessionId !== view.sessionId) fail('session-record-unknown');
      records.push(record);
    }
    saved.offset = nextOffset;
    this.save(this.state);
    return records;
  }
  consume(target, view, records) {
    for (const r of records) {
      const request = isEmptyRecord(r, view.sessionId);
      if (request) {
        const stamp = r.timestamp === undefined ? this.now() : new Date(r.timestamp).getTime();
        if (!Number.isFinite(stamp) || day(stamp) !== day(this.now())) continue;
        const id = hash(`${target.handle}:${target.incarnation}:${view.sessionId}:${request}`);
        for (const other of Object.values(this.state.events)) if (other.target === target.handle && other.id !== id && ACTIVE.has(other.status)) {
          other.status = 'cancelled'; this.record(target.handle, other.id, 'cancelled', undefined, 'superseded-empty-event');
        }
        if (!this.state.events[id]) {
          this.state.events[id] = { id, target: target.handle, sessionId: view.sessionId, request, at: this.now(), status: 'observing', attempts: 0, nextAt: this.now() + BACKOFF[0], payload: `空响应中断（来源：empty-response-recovery；事件 ${id.slice(0, 12)}），先读取自己邮箱，按原Task原规格继续，已完成或主动停止则不恢复。` };
          this.record(target.handle, id, 'observing', undefined, 'new-empty-event');
        }
      } else {
        const stopped = ['cancelled', 'canceled', 'paused', 'completed', 'permission', 'question', 'stop'].includes(r.type)
          || r.interrupted === true || r.providerData?.cancelled === true;
        const content = typeof r.content === 'string' ? r.content : Array.isArray(r.content) ? r.content.map(c => c.text || '').join('') : '';
        const execution = !stopped && !r.providerData?.error && (['reasoning', 'function_call', 'function_call_result'].includes(r.type)
          || (r.type === 'message' && r.role === 'assistant' && (content.trim() || r.content?.some?.(c => c.type === 'tool_use' || c.type === 'thinking'))));
        for (const e of Object.values(this.state.events)) if (e.target === target.handle && e.sessionId === view.sessionId && ACTIVE.has(e.status)) {
          const ownInput = r.role === 'user' && e.attempts > 0 && content === e.payload;
          const requestOnly = r.type === 'request' && e.attempts > 0;
          if (ownInput || requestOnly) { this.record(e.target, e.id, e.status, undefined, ownInput ? 'input-only' : 'request-only'); continue; }
          e.status = e.attempts > 0 && execution ? 'confirmed' : stopped || execution || r.role === 'user' || r.type === 'request' ? 'cancelled' : 'blocked';
          e.reason = e.status === 'confirmed' ? 'new-session-execution' : stopped ? 'stop-or-wait-record' : e.status === 'cancelled' ? 'new-action-before-recovery' : 'unknown-session-record';
          e.stage = 'session-read';
          this.record(e.target, e.id, e.status, undefined, e.reason);
        }
      }
    }
    this.save(this.state);
  }
  async send(target, e) {
    const freshRows = await this.inventory();
    const fresh = await this.view(target, freshRows, true);
    this.stage = 'session-read';
    this.consume(target, fresh, this.read(fresh, target, false));
    if (!['observing', 'pending'].includes(e.status)) return;
    this.stage = 'screen-guard'; screenGuard(fresh.screen);
    if (this.state.targets[target.handle].sessionId !== e.sessionId) fail('changed-session');
    const recent = (this.state.windows[target.handle] || []).filter(t => this.now() - t < WINDOW);
    if (e.attempts >= 3 || recent.length >= 3) { e.status = 'blocked'; this.record(e.target, e.id, 'rate-limit'); return; }
    if (e.attempts > 0 && !e.receipt) { e.status = 'blocked'; this.record(e.target, e.id, 'unknown-receipt'); return; }
    e.status = 'pending'; e.attempts++; e.lastAttemptAt = this.now(); e.nextAt = this.now() + BACKOFF[e.attempts];
    this.state.windows[target.handle] = [...recent, this.now()];
    // Write-ahead: if this process dies during the call, a new process never replays it.
    this.stage = 'send';
    e.inFlight = true; this.record(e.target, e.id, 'pending', undefined, 'send-write-ahead');
    let result;
    try {
      result = await this.call(['terminal', 'send', '--terminal', target.handle, '--text', e.payload, '--enter', '--wait-submit', '2', ...(e.receipt ? ['--retry-request', e.receipt] : [])]);
    } catch (error) {
      const receipt = error.retryRequest;
      e.inFlight = false;
      if (typeof receipt === 'string' && UUID.test(receipt)) { e.receipt = receipt; e.status = 'pending'; }
      else e.status = 'blocked';
      this.record(e.target, e.id, e.status, e.receipt, e.receipt ? 'retry-request-required' : 'send-outcome-unknown'); return;
    }
    e.inFlight = false;
    const receipt = result?.send?.prompt?.requestId ?? result?.mutation?.requestId ?? result?.requestId ?? result?.input?.requestId ?? result?.submission?.requestId;
    if (typeof receipt !== 'string' || !receipt) { e.status = 'blocked'; this.record(e.target, e.id, 'unknown-receipt'); return; }
    if (e.receipt && e.receipt !== receipt) { e.status = 'blocked'; this.record(e.target, e.id, 'receipt-changed'); return; }
    e.receipt = receipt;
    this.record(e.target, e.id, 'pending', receipt, 'awaiting-session-execution');
  }
  async tick({ recoverCurrent = false } = {}) {
    const recover = recoverCurrent && !this.recoverUsed; this.recoverUsed ||= recoverCurrent;
    let rows;
    try { rows = await this.inventory(); this.state.observation = { status: 'available', reason: 'inventory-ok', stage: 'inventory', time: this.now() }; }
    catch (error) {
      this.state.observation = { status: 'unavailable', reason: error.recoveryReason || 'api-unavailable', stage: 'inventory', time: this.now() };
      for (const handle of new Set([...this.config.directTargets.map(t => t.handle), ...Object.keys(this.state.coverage), ...Object.keys(this.state.targets)])) this.problem(handle, error);
      this.save(this.state); return this.state;
    }
    const targets = await this.discover(rows);
    for (const handle of Object.keys(this.state.coverage)) if (!targets.some(t => t.handle === handle) && !rows.some(w => w.agentTerminalHandle === handle)) {
      this.stage = 'discover'; this.coverage(handle, 'blocked', 'not-current-authorized-target');
    }
    let psSnapshot;
    const snapshot = () => psSnapshot ||= this.api(['worktree', 'ps', '--agent-wait', '--limit', '1000'], 'ps');
    for (const target of targets) {
      try {
        const view = await this.view(target, rows, false, snapshot);
        this.stage = 'session-read';
        this.consume(target, view, this.read(view, target, recover));
        this.coverage(target.handle, 'covered', 'observing-session', Object.values(this.state.events).findLast(e => e.target === target.handle)?.id || null);
        for (const e of Object.values(this.state.events)) if (e.target === target.handle && ['observing', 'pending'].includes(e.status)) {
          if (day(e.at) !== day(this.now())) { e.status = 'cancelled'; this.record(e.target, e.id, 'day-changed'); continue; }
          if (e.inFlight) { e.status = 'blocked'; this.record(e.target, e.id, 'interrupted-send'); continue; }
          // Persisted pending sends are observed, never retried automatically after restart.
          if (e.attempts && !this.liveEvents?.has(e.id)) continue;
          if (this.now() >= e.nextAt) { this.liveEvents ||= new Set(); this.liveEvents.add(e.id); await this.send(target, e); }
        }
      } catch (error) { this.problem(target.handle, error); }
    }
    return this.state;
  }
}

function atomic(file, value) {
  const temporary = file + '.' + process.pid + '.tmp';
  const fd = fs.openSync(temporary, 'w', 0o600);
  try { fs.writeFileSync(fd, JSON.stringify(value, null, 2)); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  fs.renameSync(temporary, file);
}

export function acquireLease(directory) {
  const file = path.join(directory, 'owner.json');
  const token = randomUUID(), owner = { token, pid: process.pid, startedAt: Date.now(), script: fileURLToPath(import.meta.url) };
  // Never steal an old lock based only on PID liveness/reuse. A crashed owner is manual review.
  const fd = fs.openSync(file, 'wx', 0o600); fs.writeFileSync(fd, JSON.stringify(owner)); fs.fsyncSync(fd); fs.closeSync(fd);
  return { token, owner,
    control() { try { const c = JSON.parse(fs.readFileSync(path.join(directory, 'control.json'), 'utf8')); return c.token === token ? c.command : null; } catch { return null; } },
    release() { try { if (JSON.parse(fs.readFileSync(file, 'utf8')).token === token) fs.unlinkSync(file); } catch {} },
  };
}

export function cliCall(args) {
  const binary = process.env.ORCA_CLI_COMMAND || (process.env.ORCA_DEV_REPO_ROOT ? 'orca-dev' : 'orca');
  try {
    const receipt = JSON.parse(execFileSync(binary, [...args, '--json'], { encoding: 'utf8', timeout: 15000, maxBuffer: 8 * 1024 * 1024, windowsHide: true }));
    if (!receipt.ok) fail('orca-api-error'); return receipt.result;
  } catch (cause) {
    const error = new Error('orca-call-failed');
    // Only the documented CLI retry hint is accepted; never synthesize a request ID.
    const text = `${cause.stdout || ''}\n${cause.stderr || ''}\n${cause.message || ''}`;
    const match = text.match(/--retry-request\s+([a-f0-9-]{36})\b/i);
    if (match && UUID.test(match[1])) error.retryRequest = match[1];
    throw error;
  }
}

export function statusView(s, owner, now = Date.now()) {
  return {
    owner: owner ? { pid: owner.pid, startedAt: owner.startedAt } : null,
    status: owner ? (now - (s.heartbeat || 0) < 90000 ? s.status : 'blocked-owner-stale') : 'stopped',
    paused: s.paused || false,
    observation: s.observation || { status: 'unknown', reason: 'no-observation-evidence', stage: 'inventory' },
    targets: Object.entries(s.coverage || {}).map(([target, c]) => ({ target, status: c.status, reason: c.reason, stage: c.stage, event: c.event, time: c.time })),
    events: Object.values(s.events || {}).map(e => ({ target: e.target, event: e.id, time: e.at, receipt: e.receipt, status: e.status, attempts: e.attempts, reason: e.reason || 'legacy-reason-unavailable', stage: e.stage || 'legacy-stage-unavailable' })),
  };
}

async function main() {
  const [command = 'status', ...args] = process.argv.slice(2);
  if (!['init', 'run', 'status', 'stop', 'pause', 'resume', 'recover-current'].includes(command) || args.some(a => a !== '--recover-current')) fail('usage: init|run [--recover-current]|recover-current|status|pause|resume|stop');
  if (command === 'init') {
    if (!fs.existsSync(path.dirname(CACHE))) fail('missing-cache-parent');
    fs.mkdirSync(CACHE, { recursive: true });
    fs.writeFileSync(path.join(CACHE, 'config.json'), JSON.stringify(DEFAULT_CONFIG, null, 2), { flag: 'wx', mode: 0o600 });
    console.log(JSON.stringify({ status: 'configured', directory: CACHE })); return;
  }
  if (!fs.existsSync(CACHE)) fail('not-configured: run init first');
  const stateFile = path.join(CACHE, 'state.json'), controlFile = path.join(CACHE, 'control.json'), ownerFile = path.join(CACHE, 'owner.json');
  const load = file => JSON.parse(fs.readFileSync(file, 'utf8'));
  if (command === 'status') {
    const s = fs.existsSync(stateFile) ? load(stateFile) : {}, owner = fs.existsSync(ownerFile) ? load(ownerFile) : null;
    console.log(JSON.stringify(statusView(s, owner), null, 2)); return;
  }
  if (['stop', 'pause', 'resume'].includes(command)) {
    const owner = load(ownerFile); atomic(controlFile, { token: owner.token, command });
    console.log(JSON.stringify({ status: 'control-requested', command, ownerPid: owner.pid })); return;
  }
  const lease = acquireLease(CACHE);
  const state = fs.existsSync(stateFile) ? load(stateFile) : {};
  const save = () => atomic(stateFile, state);
  const engine = new Recovery({ config: load(path.join(CACHE, 'config.json')), state, call: cliCall, save,
    log: record => fs.appendFileSync(path.join(CACHE, 'events.jsonl'), JSON.stringify(record) + '\n', { mode: 0o600 }) });
  let stopping = false, recover = command === 'recover-current' || args.includes('--recover-current');
  const stop = () => { stopping = true; }; process.once('SIGINT', stop); process.once('SIGTERM', stop);
  try {
    while (!stopping) {
      const control = lease.control();
      if (control === 'stop') break;
      if (control === 'pause') state.paused = true;
      if (control === 'resume') state.paused = false;
      if (control) fs.unlinkSync(controlFile);
      state.heartbeat = Date.now(); state.status = state.paused ? 'paused' : 'observing'; save();
      if (!state.paused) try { await engine.tick({ recoverCurrent: recover }); } catch { state.status = 'blocked'; save(); }
      recover = false;
      // One process; controls are checked each second without extra Orca polling.
      for (let i = 0; i < 30 && !stopping; i++) { if (lease.control()) break; await new Promise(resolve => setTimeout(resolve, 1000)); }
    }
  } finally { state.status = 'stopped'; state.heartbeat = Date.now(); save(); lease.release(); }
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main().catch(() => { console.error('blocked: command/config/API/ownership could not be verified'); process.exitCode = 1; });
