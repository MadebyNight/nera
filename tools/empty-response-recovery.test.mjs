import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isEmptyRecord, workerPages, Recovery, acquireLease, DEFAULT_CONFIG } from './empty-response-recovery.mjs';
import * as recoveryModule from './empty-response-recovery.mjs';

const session = '01a1a45f-9912-775b-88c9-939dc7128962';
const errorLine = '  └ Model returned no valid response. Retry later, switch models with /model, or report it with /feedback.';
const errorRecord = (id = 'request-1', extra = {}) => ({ type: 'message', sessionId: session, role: 'assistant', content: [{ type: 'output_text', text: 'Model returned no valid response. Retry later.' }], providerData: { skipRun: true, error: { message: 'Empty stream: no response' }, conversationRequestId: id }, ...extra });

test('only exact structured empty-stream assistant error is actionable', () => {
  assert.equal(isEmptyRecord(errorRecord(), session), 'request-1');
  for (const change of [
    { type: 'function_call_result' }, { sessionId: 'other' },
    { role: 'user' },
    ...['stream disconnected', '400 bad request', '429', 'network Error'].map(message => ({ providerData: { ...errorRecord().providerData, error: { message } } })),
    { providerData: { skipRun: true, error: { message: 'Empty stream: x' } } },
  ]) assert.equal(isEmptyRecord(errorRecord('request-1', change), session), null);
});

test('full worker pagination rejects truncation, API failures, missing and repeated cursors', async () => {
  let count = 0;
  const rows = await workerPages(async args => { count++; assert.ok(args.includes('--full')); return { workers: [{ dispatchId: String(count) }], page: { total: 2, hasMore: count === 1, nextCursor: count === 1 ? 'next' : null } }; }, 'run_fdc7f2d1c0c2');
  assert.equal(rows.length, 2);
  for (const r of [{ workers: [], truncated: true }, { workers: [], page: { total: 2, hasMore: true } }, { workers: [], page: { total: 2, hasMore: false } }]) await assert.rejects(workerPages(async () => r, 'run_fdc7f2d1c0c2'));
  await assert.rejects(workerPages(async () => { throw Error('offline'); }, 'run_fdc7f2d1c0c2'));
});

function fixture(t, overrides = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'empty-recovery-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const project = path.join(root, 'projects', 'e-工作空间'); fs.mkdirSync(project, { recursive: true });
  const file = path.join(project, session + '.jsonl'); fs.writeFileSync(file, '');
  let now = 1000000;
  const terminal = { handle: 'term_test', ptyId: 'pty', incarnationId: 'inc', executionHostId: 'local', agentIdentity: 'codebuddy', connected: true, writable: true, orphaned: false, worktreeId: 'w', worktreePath: 'E:/工作空间', tabId: 'tab', leafId: 'leaf', agentWait: null };
  const agent = { paneKey: 'tab:leaf', agentType: 'codebuddy', state: 'done', interrupted: false, agentWait: null };
  const screen = { source: 'screen', status: 'running', tail: [errorLine, '> ', 'nolan | ID 01a1a45f'], limited: false, truncated: true, returnedLineCount: 3 };
  const sent = [];
  const call = async args => {
    if (args[0] === 'terminal' && args[1] === 'show') return { terminal };
    if (args[0] === 'terminal' && args[1] === 'read') return { terminal: screen };
    if (args[0] === 'worktree') return { worktrees: [{ worktreeId: 'w', agents: [agent] }], totalCount: 1, truncated: false, hostScope: { hostIds: ['local'], omittedHostIds: [] } };
    if (args[1] === 'worker-list') return { workers: [], page: { total: 0, hasMore: false } };
    if (args[1] === 'send') { sent.push(args); return overrides.send ? overrides.send(args) : { send: { accepted: true, prompt: { requestId: 'receipt-1', stages: ['input_accepted'] } }, mutation: { requestId: 'receipt-1', replayed: false } }; }
    throw Error('unexpected ' + args.join(' '));
  };
  const config = { directTargets: [{ handle: 'term_test', incarnation: 'inc', worktreePath: 'E:/工作空间', sessionId: session, source: 'explicit disposable fixture' }], runs: [], projectsRoot: path.join(root, 'projects') };
  const state = {};
  const engine = new Recovery({ config, state, call, now: () => now, save: () => {}, log: () => {} });
  return { root, file, project, terminal, agent, screen, sent, state, config, call, engine, advance: n => { now += n; }, append: r => fs.appendFileSync(file, JSON.stringify(r) + '\n') };
}

test('startup EOF ignores history; new error sends only after delay and needs execution evidence', async t => {
  const f = fixture(t); f.append(errorRecord('old')); await f.engine.tick(); f.advance(6000); await f.engine.tick(); assert.equal(f.sent.length, 0);
  f.append(errorRecord('new')); await f.engine.tick(); f.advance(5000); await f.engine.tick(); assert.equal(f.sent.length, 1);
  assert.equal(Object.values(f.state.events).at(-1).status, 'pending');
  const event = Object.values(f.state.events).at(-1);
  f.append({ type: 'message', sessionId: session, role: 'user', content: [{ type: 'input_text', text: event.payload }] }); await f.engine.tick();
  assert.equal(event.status, 'pending');
  f.append({ type: 'request', sessionId: session, conversationRequestId: 'new-request' }); await f.engine.tick();
  assert.equal(event.status, 'pending');
  f.append({ type: 'reasoning', sessionId: session, role: 'assistant', content: [{ type: 'output_text', text: 'new execution' }] }); await f.engine.tick();
  assert.equal(event.status, 'confirmed');
});

test('explicit recover-current allows one current error, restart never repeats it', async t => {
  const f = fixture(t); f.append(errorRecord()); await f.engine.tick({ recoverCurrent: true }); f.advance(5000); await f.engine.tick(); assert.equal(f.sent.length, 1);
  const restart = new Recovery({ config: f.config, state: f.state, call: f.call, now: () => 2000000, save() {}, log() {} });
  await restart.tick({ recoverCurrent: true }); await restart.tick(); assert.equal(f.sent.length, 1);
});

test('after latest error any user/reasoning/tool/normal assistant/new request or active stop cancels', async t => {
  for (const record of [
    { type: 'message', role: 'user', content: 'anything' },
    { type: 'reasoning', role: 'assistant', content: 'thinking' },
    { type: 'function_call', role: 'assistant', name: 'Bash' },
    { type: 'function_call_result', content: 'EmptyStreamError mentioned in tool output' },
    { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'finished' }] },
    { type: 'request', conversationRequestId: 'new' }, { type: 'cancelled' }, { type: 'permission' }, { type: 'question' },
  ]) {
    const f = fixture(t); await f.engine.tick(); f.append(errorRecord()); await f.engine.tick(); f.append({ sessionId: session, ...record }); f.advance(6000); await f.engine.tick(); assert.equal(f.sent.length, 0, JSON.stringify(record));
  }
});

test('no recovery for working, permission, draft input, replaced identity or missing wait evidence', async t => {
  for (const change of [f => { f.agent.state = 'working'; }, f => { f.agent.state = 'permission'; }, f => { f.screen.tail[1] = '> user draft'; }, f => { f.terminal.incarnationId = 'replacement'; }, f => { delete f.terminal.agentWait; }, f => { f.agent.interrupted = true; }, f => { f.screen.tail.splice(1, 0, 'Waiting for permission: allow once'); }]) {
    const f = fixture(t); await f.engine.tick(); f.append(errorRecord()); await f.engine.tick(); change(f); f.advance(6000); await f.engine.tick(); assert.equal(f.sent.length, 0);
  }
});

test('rotation, cross-day and restart errors are baselined not replayed', async t => {
  const f = fixture(t); await f.engine.tick(); fs.renameSync(f.file, f.file + '.old'); f.append(errorRecord('rotation')); f.advance(6000); await f.engine.tick(); assert.equal(f.sent.length, 0);
  f.append(errorRecord('next-day')); f.advance(86400000); await f.engine.tick(); assert.equal(f.sent.length, 0);
});

test('ambiguous send has no blind retry; request receipt retries only exact payload/id', async t => {
  const f = fixture(t, { send: () => { throw Error('unknown transport'); } }); await f.engine.tick(); f.append(errorRecord()); await f.engine.tick(); f.advance(5000); await f.engine.tick();
  for (let i = 0; i < 5; i++) { f.advance(120000); await f.engine.tick(); }
  assert.equal(f.sent.length, 1); assert.equal(Object.values(f.state.events).at(-1).status, 'blocked');
});

test('working startup baselines EOF; metadata does not cancel new empty error; working proof confirms', async t => {
  const f = fixture(t); f.agent.state = 'working'; await f.engine.tick();
  f.append({ type: 'session-meta', sessionId: session }); f.append({ type: 'model-usage' }); f.append(errorRecord('fresh')); f.append({ type: 'turn-metrics' }); f.append({ type: 'summary' }); f.append({ type: 'file-history-snapshot' });
  f.agent.state = 'done'; await f.engine.tick(); f.advance(5000); await f.engine.tick(); assert.equal(f.sent.length, 1);
  f.agent.state = 'working'; f.append({ type: 'reasoning', sessionId: session, role: 'assistant', content: 'new execution' }); await f.engine.tick();
  assert.equal(Object.values(f.state.events).at(-1).status, 'confirmed');
});

test('true limited frame, missing bottom, unknown state and wrong-session metadata block', async t => {
  for (const change of [f => { f.screen.limited = true; }, f => { delete f.screen.returnedLineCount; }, f => { f.screen.tail[2] = 'missing status bar'; }, f => { f.agent.state = 'unknown'; }, f => { f.append({ type: 'turn-metrics', sessionId: 'wrong' }); }, f => { f.append({ type: 'unknown-event', sessionId: session }); }]) {
    const f = fixture(t); await f.engine.tick(); f.append(errorRecord()); await f.engine.tick(); change(f); f.advance(5000); await f.engine.tick(); assert.equal(f.sent.length, 0);
  }
});

test('request retry is same payload and request, 5/30/120 backoff with maximum 3 calls', async t => {
  const id = '00000000-1111-2222-3333-444444444444';
  const f = fixture(t, { send: () => { const e = Error('ambiguous'); e.retryRequest = id; throw e; } });
  await f.engine.tick(); f.append(errorRecord()); await f.engine.tick(); f.advance(4999); await f.engine.tick(); assert.equal(f.sent.length, 0);
  f.advance(1); await f.engine.tick(); assert.equal(f.sent.length, 1);
  f.advance(29999); await f.engine.tick(); assert.equal(f.sent.length, 1);
  f.advance(1); await f.engine.tick(); assert.equal(f.sent.length, 2);
  f.advance(120000); await f.engine.tick(); assert.equal(f.sent.length, 3);
  f.advance(120000); await f.engine.tick(); assert.equal(f.sent.length, 3);
  const text = args => args[args.indexOf('--text') + 1];
  assert.equal(text(f.sent[0]), text(f.sent[1])); assert.equal(text(f.sent[1]), text(f.sent[2]));
  assert.equal(f.sent[1].at(-1), id); assert.ok(f.sent[1].includes('--retry-request'));
});

test('explicit disposable sessionFile is constrained to projectsRoot and exact ID; ambiguous prefix blocked', async t => {
  const f = fixture(t); const other = path.join(f.config.projectsRoot, 'probe'); fs.mkdirSync(other);
  const relocated = path.join(other, session + '.jsonl'); fs.renameSync(f.file, relocated);
  f.config.directTargets[0].sessionFile = relocated;
  await f.engine.tick(); fs.appendFileSync(relocated, JSON.stringify(errorRecord()) + '\n'); await f.engine.tick(); f.advance(5000); await f.engine.tick(); assert.equal(f.sent.length, 1);
  const g = fixture(t); await g.engine.tick(); g.append(errorRecord()); await g.engine.tick();
  fs.writeFileSync(path.join(g.project, '01a1a45f-0000-0000-0000-000000000000.jsonl'), ''); g.advance(5000); await g.engine.tick(); assert.equal(g.sent.length, 0);
  const h = fixture(t); h.config.directTargets[0].sessionFile = path.join(h.root, session + '.jsonl'); fs.writeFileSync(h.config.directTargets[0].sessionFile, '');
  await h.engine.tick({ recoverCurrent: true }); assert.equal(h.sent.length, 0);
});

test('whitelist is fixed and primary identity cannot be reconfigured; unknown direct source rejected', t => {
  const f = fixture(t);
  assert.throws(() => new Recovery({ config: { ...f.config, runs: ['run_unapproved'] }, call: f.call }));
  assert.throws(() => new Recovery({ config: { ...f.config, directTargets: [{ ...f.config.directTargets[0], source: 'unknown' }] }, call: f.call }));
  assert.throws(() => new Recovery({ config: { ...f.config, directTargets: [{ ...DEFAULT_CONFIG.directTargets[0], incarnation: 'new' }] }, call: f.call }));
});

test('owned workers must remain unsettled and exact owner; foreign/keep-open/settled rows never send', async t => {
  for (const kind of ['owned', 'keep-open', 'settled', 'foreign', 'changed-owner', 'changed-incarnation', 'missing-wait']) {
    const f = fixture(t); f.config.directTargets = []; f.config.runs = ['run_fdc7f2d1c0c2'];
    const w = { dispatchId: 'ctx_fixture', runId: 'run_fdc7f2d1c0c2', dispatchStatus: 'dispatched', terminalState: 'active', agentTerminalHandle: 'term_test', projection: { outcome: 'in_progress', provider: { id: 'codebuddy' }, host: { id: 'local' } }, resource: { ownershipState: 'owned', releaseState: 'not_requested', retainedReason: null, ownerDispatchId: 'ctx_fixture', originDispatchId: 'ctx_fixture', terminalHandle: 'term_test', worktreeId: 'w', endpointIncarnation: 'pty:inc' } };
    const call = async args => args[1] === 'worker-list' ? { workers: [w], page: { total: 1, hasMore: false } } : args[1] === 'worker-show' ? { observation: kind === 'missing-wait' ? {} : { agentWait: null } } : f.call(args);
    const engine = new Recovery({ config: f.config, state: f.state, call, now: () => 2000000 });
    await engine.tick(); f.append(errorRecord()); await engine.tick();
    if (kind === 'keep-open') w.resource.retainedReason = 'user';
    if (kind === 'settled') { w.dispatchStatus = 'completed'; w.projection.outcome = 'succeeded'; }
    if (kind === 'foreign') w.runId = 'run_outside';
    if (kind === 'changed-owner') w.resource.ownerDispatchId = 'other';
    if (kind === 'changed-incarnation') w.resource.endpointIncarnation = 'old';
    // advance the injected clock by replacing its source, not sleeping.
    engine.now = () => 2010000; await engine.tick();
    assert.equal(f.sent.length, kind === 'owned' ? 1 : 0, kind);
  }
});

test('current idle empty-response bottom is not blocked by historical permission/wait/completion text', async t => {
  const f = fixture(t);
  f.screen.tail = ['Task completed; permission; waiting for supervisor; actively stopped (previous turn)', '> previous task', '● Error', errorLine, '─'.repeat(40), '>', '─'.repeat(40), 'nolan / GPT-6.1 Sol | ID 01a1a45f', '? for shortcuts'];
  f.screen.returnedLineCount = f.screen.tail.length;
  await f.engine.tick(); f.append(errorRecord('current')); await f.engine.tick(); f.advance(5000); await f.engine.tick();
  assert.equal(f.sent.length, 1);
});

test('temporary screen/API failure stays observable and retries observation without losing the event', async t => {
  const f = fixture(t); let unavailable = false;
  const engine = new Recovery({ config: f.config, state: f.state, now: () => now, call: args => {
    if (unavailable && args[1] === 'read') throw Error('private API failure: SECRET');
    return f.call(args);
  } });
  let now = 1000000;
  await engine.tick(); f.append(errorRecord()); await engine.tick(); now += 5000; unavailable = true; await engine.tick();
  const e = Object.values(f.state.events).at(-1);
  assert.equal(e.status, 'observing');
  assert.equal(f.state.coverage.term_test.stage, 'screen');
  assert.equal(f.state.coverage.term_test.reason, 'api-unavailable');
  assert.equal(f.state.coverage.term_test.event, e.id);
  assert.ok(!JSON.stringify(f.state).includes('SECRET'));
  unavailable = false; await engine.tick(); assert.equal(f.sent.length, 1);
});

test('invalid JSONL is not consumed; repaired record is still observed on the next tick', async t => {
  const f = fixture(t); await f.engine.tick();
  fs.appendFileSync(f.file, '{bad-json}\n'); await f.engine.tick();
  fs.writeFileSync(f.file, JSON.stringify(errorRecord('repaired-record')) + '\n'); await f.engine.tick();
  assert.equal(Object.values(f.state.events).length, 1);
});

test('one observation ps snapshot per tick; sending rechecks a fresh ps', async t => {
  const f = fixture(t); let snapshots = 0;
  const second = '02a1a45f-9912-775b-88c9-939dc7128962';
  fs.writeFileSync(path.join(f.project, second + '.jsonl'), '');
  f.config.directTargets.push({ ...f.config.directTargets[0], handle: 'term_second', sessionId: second });
  const engine = new Recovery({ config: f.config, state: f.state, call: async args => {
    if (args[0] === 'worktree') { snapshots++; return { worktrees: [{ worktreeId: 'w', agents: [f.agent, { ...f.agent, paneKey: 'tab:second' }] }], totalCount: 1, hostScope: { hostIds: ['local'], omittedHostIds: [] } }; }
    if (args.includes('term_second') && args[1] === 'show') return { terminal: { ...f.terminal, handle: 'term_second', leafId: 'second' } };
    if (args.includes('term_second') && args[1] === 'read') return { terminal: { ...f.screen, tail: f.screen.tail.map(line => line.replace('01a1a45f', '02a1a45f')) } };
    return f.call(args);
  }, now: () => now });
  let now = 1000000;
  await engine.tick(); assert.equal(snapshots, 1);
  f.append(errorRecord()); await engine.tick(); assert.equal(snapshots, 2);
  now += 5000; await engine.tick(); assert.equal(snapshots, 4); assert.equal(f.sent.length, 1);
});

test('current busy/wait/draft defers but does not permanently discard an unsent event', async t => {
  for (const mode of ['working', 'permission', 'draft', 'wait']) {
    const f = fixture(t); await f.engine.tick(); f.append(errorRecord(mode)); await f.engine.tick(); f.advance(5000);
    if (mode === 'working') f.agent.state = 'working';
    if (mode === 'permission') f.screen.tail.splice(1, 0, 'Waiting for permission: allow once');
    if (mode === 'draft') f.screen.tail[1] = '> draft';
    if (mode === 'wait') f.terminal.agentWait = { kind: 'question' };
    f.screen.returnedLineCount = f.screen.tail.length;
    await f.engine.tick(); assert.equal(f.sent.length, 0, mode);
    assert.equal(Object.values(f.state.events).at(-1).status, 'observing', mode);
    f.agent.state = 'done'; f.terminal.agentWait = null;
    f.screen.tail = [errorLine, '> ', 'nolan | ID 01a1a45f']; f.screen.returnedLineCount = 3;
    await f.engine.tick(); assert.equal(f.sent.length, 1, mode);
  }
});

test('real error bottom permits fixed bypass footer, quoted or stale error UI never sends', async t => {
  for (const mode of ['real', 'quoted', 'stale']) {
    const f = fixture(t);
    f.screen.tail = ['> disposable local prompt', errorLine, '─'.repeat(40), '>', '─'.repeat(40), 'Disposable local recovery probe | ID 01a1a45f', 'bypass permissions on (meta+m to cycle) ← for agents'];
    if (mode === 'quoted') f.screen.tail[1] = 'tool output quotes: ' + errorLine;
    if (mode === 'stale') f.screen.tail.splice(2, 0, '> newer prompt', 'assistant completed a newer turn');
    f.screen.returnedLineCount = f.screen.tail.length;
    await f.engine.tick(); f.append(errorRecord()); await f.engine.tick(); f.advance(5000); await f.engine.tick();
    assert.equal(f.sent.length, mode === 'real' ? 1 : 0, mode);
  }
});

test('global inventory API loss is visible and does not permanently consume a pending event', async t => {
  const f = fixture(t); f.config.runs = ['run_fdc7f2d1c0c2']; let offline = false;
  const engine = new Recovery({ config: f.config, state: f.state, call: args => {
    if (offline && args[1] === 'worker-list') throw Error('SECRET endpoint detail');
    return f.call(args);
  }, now: () => now });
  let now = 1000000;
  await engine.tick(); f.append(errorRecord()); await engine.tick(); offline = true; now += 5000; await engine.tick();
  assert.equal(f.state.observation.reason, 'api-unavailable');
  assert.equal(f.state.coverage.term_test.stage, 'inventory');
  assert.equal(Object.values(f.state.events).at(-1).status, 'observing');
  offline = false; await engine.tick(); assert.equal(f.sent.length, 1);
  assert.ok(!JSON.stringify(f.state).includes('SECRET'));
});

test('new worker exact mapped project is covered; orphan and real short-ID collisions stay uncovered', async t => {
  for (const mode of ['mapped', 'orphan', 'ambiguous']) {
    const f = fixture(t); f.config.directTargets = []; f.config.runs = ['run_fdc7f2d1c0c2'];
    const project = path.join(f.config.projectsRoot, 'e-worktrees-new-worker'); fs.renameSync(f.project, project);
    f.terminal.worktreePath = 'E:/worktrees/new-worker';
    const file = path.join(project, session + '.jsonl');
    const w = { dispatchId: 'ctx_fixture', runId: f.config.runs[0], dispatchStatus: 'running', terminalState: 'active', agentTerminalHandle: 'term_test', projection: { outcome: 'in_progress', provider: { id: 'codebuddy' }, host: { id: 'local' } }, resource: { ownershipState: 'owned', releaseState: 'not_requested', ownerDispatchId: 'ctx_fixture', originDispatchId: 'ctx_fixture', terminalHandle: 'term_test', worktreeId: 'w', endpointIncarnation: 'pty:inc' } };
    const engine = new Recovery({ config: f.config, state: f.state, call: args => args[1] === 'worker-list' ? { workers: [w], page: { total: 1, hasMore: false } } : args[1] === 'worker-show' ? { observation: { agentWait: null } } : f.call(args), now: () => now });
    let now = 1000000;
    if (mode === 'orphan') f.terminal.orphaned = true;
    if (mode === 'ambiguous') for (const id of ['01a1a45f-0000-0000-0000-000000000001', '01a1a45f-0000-0000-0000-000000000002']) fs.writeFileSync(path.join(project, id + '.jsonl'), '');
    await engine.tick(); fs.appendFileSync(file, JSON.stringify(errorRecord()) + '\n'); await engine.tick(); now += 5000; await engine.tick();
    assert.equal(f.sent.length, mode === 'mapped' ? 1 : 0, mode);
    assert.equal(f.state.coverage.term_test.reason, mode === 'orphan' ? 'identity-or-wait-blocked' : mode === 'ambiguous' ? 'session-file-ambiguous' : 'observing-session');
  }
});

test('status reports safe per-target coverage, event reasons and global observation failures', () => {
  const status = recoveryModule.statusView({ observation: { status: 'unavailable', reason: 'api-unavailable', stage: 'inventory' }, coverage: { term_test: { status: 'blocked', reason: 'session-file-ambiguous', stage: 'session-binding', event: 'event-safe' } }, events: { a: { id: 'event-safe', target: 'term_test', status: 'blocked', attempts: 0, reason: 'session-file-ambiguous', stage: 'session-binding', payload: 'PRIVATE' } } }, null, 1000);
  assert.equal(status.targets[0].reason, 'session-file-ambiguous');
  assert.equal(status.events[0].stage, 'session-binding');
  assert.equal(status.observation.reason, 'api-unavailable');
  assert.ok(!JSON.stringify(status).includes('PRIVATE'));
});

test('input accepted is not execution; intervening manual input or stop prevents later confirmation', async t => {
  for (const mode of ['manual', 'stop', 'tool', 'assistant']) {
    const f = fixture(t); await f.engine.tick(); f.append(errorRecord(mode)); await f.engine.tick(); f.advance(5000); await f.engine.tick();
    const e = Object.values(f.state.events).at(-1);
    f.append({ type: 'message', sessionId: session, role: 'user', content: [{ type: 'input_text', text: e.payload }] });
    if (mode === 'manual') f.append({ type: 'message', sessionId: session, role: 'user', content: 'manual continue' });
    if (mode === 'stop') f.append({ type: 'stop', sessionId: session });
    if (mode === 'tool') f.append({ type: 'function_call', sessionId: session, role: 'assistant', name: 'Read', arguments: '{}' });
    else f.append({ type: 'message', sessionId: session, role: 'assistant', content: [{ type: 'output_text', text: 'new output' }] });
    await f.engine.tick();
    assert.equal(e.status, ['manual', 'stop'].includes(mode) ? 'cancelled' : 'confirmed', mode);
  }
});

test('partial JSONL lines remain unread until complete and repeated request IDs stay idempotent', async t => {
  const f = fixture(t); await f.engine.tick();
  const line = JSON.stringify(errorRecord('idempotent'));
  fs.appendFileSync(f.file, line.slice(0, 60)); await f.engine.tick(); assert.equal(Object.values(f.state.events).length, 0);
  fs.appendFileSync(f.file, line.slice(60) + '\n'); await f.engine.tick();
  const e = Object.values(f.state.events)[0];
  f.append(errorRecord('idempotent')); await f.engine.tick(); assert.equal(Object.values(f.state.events).length, 1);
  f.advance(5000); await f.engine.tick(); assert.equal(f.sent.length, 1); assert.equal(e.reason, 'awaiting-session-execution');
});

test('shared ps API failure reports ps stage for every target and recovers next tick', async t => {
  const f = fixture(t); let offline = false;
  const engine = new Recovery({ config: f.config, state: f.state, call: args => {
    if (offline && args[0] === 'worktree') throw Error('private ps error');
    return f.call(args);
  }, now: () => now });
  let now = 1000000;
  await engine.tick(); f.append(errorRecord()); await engine.tick(); offline = true; now += 5000; await engine.tick();
  assert.equal(f.state.coverage.term_test.stage, 'ps'); assert.equal(f.state.coverage.term_test.reason, 'api-unavailable');
  offline = false; await engine.tick(); assert.equal(f.sent.length, 1);
});

// Captured 19:16Z error-to-footer layout; only the session ID is replaced for this fixture.
const feedbackCard = [
  '● How is CodeBuddy doing this session? (optional)',
  '  1: Bad    2: Fine   3: Good   0: Dismiss',
];
function feedbackScreen(f, card = feedbackCard) {
  f.screen.tail = [
    errorLine,
    ...card,
    '─'.repeat(237),
    '>',
    '─'.repeat(237),
    'nolan / GPT-6.1 Sol | Effort high (config) | worktrees/orca-task-corpus-main-integration-9fa3e1aa | fix/graders-32-20261104 | Used 20% | Token used - | ID 01a1a45f',
    '⏵⏵ bypass permissions on (meta+m to cycle)  2 shells · press ↓ to view tasks  ← for agents',
  ];
  f.screen.returnedLineCount = f.screen.tail.length;
}
async function attemptRecovery(f) {
  await f.engine.tick(); f.append(errorRecord()); await f.engine.tick(); f.advance(5000); await f.engine.tick();
  return Object.values(f.state.events).at(-1);
}

test('exact optional feedback card between current empty error and prompt permits recovery', async t => {
  const f = fixture(t); feedbackScreen(f);
  const event = await attemptRecovery(f);
  assert.equal(f.sent.length, 1, event.reason);
  assert.equal(event.status, 'pending');
  assert.equal(event.attempts, 1);
});

test('limited and feedback-card blockers are independent; unknown frame fields still reject', async t => {
  for (const mode of ['limited-only', 'limited-card', 'limited-absent', 'limited-unknown', 'count-missing', 'count-mismatch', 'bottom-missing']) {
    const f = fixture(t);
    if (mode !== 'limited-only') feedbackScreen(f);
    if (mode.startsWith('limited')) f.screen.limited = mode === 'limited-unknown' ? 'false' : true;
    if (mode === 'limited-absent') delete f.screen.limited;
    if (mode === 'count-missing') delete f.screen.returnedLineCount;
    if (mode === 'count-mismatch') f.screen.returnedLineCount++;
    if (mode === 'bottom-missing') { f.screen.tail = ['nolan | ID 01a1a45f', ...f.screen.tail.filter(l => !l.includes('ID '))]; f.screen.returnedLineCount = f.screen.tail.length; }
    const event = await attemptRecovery(f);
    assert.equal(f.sent.length, 0, mode);
    assert.equal(event.attempts, 0, mode);
    assert.equal(event.reason, mode === 'bottom-missing' ? 'screen-bottom-missing' : 'unknown-screen', mode);
  }
});

test('feedback card never permits partial, altered, duplicate, confirmation or unknown UI', async t => {
  const cards = [
    [feedbackCard[0]], [feedbackCard[1]], [...feedbackCard].reverse(),
    [feedbackCard[0].replace('(optional)', '(required)'), feedbackCard[1]],
    [feedbackCard[0], feedbackCard[1].replace('0: Dismiss', '0: Allow once')],
    [...feedbackCard, ...feedbackCard],
    [feedbackCard[0], 'unexpected text', feedbackCard[1]],
    [...feedbackCard, 'Press Enter to confirm'], [...feedbackCard, 'Continue? [Y/n]'],
    [...feedbackCard, 'Waiting for permission: allow once'], [...feedbackCard, 'running tool'],
    [...feedbackCard, 'task completed'], [...feedbackCard, 'unknown UI'],
    [...feedbackCard, '> newer prompt', 'assistant output'],
    ['quoted: ' + feedbackCard[0], feedbackCard[1]],
  ];
  for (const card of cards) {
    const f = fixture(t); feedbackScreen(f, card);
    const event = await attemptRecovery(f);
    assert.equal(f.sent.length, 0, JSON.stringify(card));
    assert.equal(event.attempts, 0, JSON.stringify(card));
  }
});

test('feedback card retains structured error, idle, session, incarnation, draft and wait guards', async t => {
  for (const mode of ['unstructured', 'working', 'incarnation', 'session', 'draft', 'composer', 'terminal-wait', 'terminal-wait-unknown', 'agent-wait', 'agent-wait-unknown', 'stopped']) {
    const f = fixture(t); feedbackScreen(f);
    await f.engine.tick();
    f.append(mode === 'unstructured' ? { ...errorRecord(), providerData: {} } : errorRecord());
    await f.engine.tick();
    if (mode === 'working') f.agent.state = 'working';
    if (mode === 'incarnation') f.terminal.incarnationId = 'replacement';
    if (mode === 'session') f.screen.tail = f.screen.tail.map(l => l.replace('01a1a45f', 'deadbeef'));
    if (mode === 'draft') f.screen.tail[f.screen.tail.indexOf('>')] = '> draft';
    if (mode === 'composer') f.screen.draft = 'draft';
    if (mode === 'terminal-wait') f.terminal.agentWait = { kind: 'question' };
    if (mode === 'terminal-wait-unknown') delete f.terminal.agentWait;
    if (mode === 'agent-wait') f.agent.agentWait = { kind: 'permission' };
    if (mode === 'agent-wait-unknown') delete f.agent.agentWait;
    if (mode === 'stopped') f.agent.interrupted = true;
    f.advance(5000); await f.engine.tick();
    assert.equal(f.sent.length, 0, mode);
  }
});

test('exclusive process lease, token-directed stop and no unrelated process signal', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'empty-lease-')); t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const a = acquireLease(root); assert.throws(() => acquireLease(root));
  fs.writeFileSync(path.join(root, 'control.json'), JSON.stringify({ token: 'other', command: 'stop' })); assert.equal(a.control(), null);
  fs.writeFileSync(path.join(root, 'control.json'), JSON.stringify({ token: a.token, command: 'stop' })); assert.equal(a.control(), 'stop');
  a.release(); const b = acquireLease(root); b.release();
});
