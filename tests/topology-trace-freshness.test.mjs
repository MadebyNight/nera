import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import { renderTopologyHtml } from '../cloud/topology-page.mjs';

const html = renderTopologyHtml();
const script = [...html.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/g)].at(-1)[1];
const routingFunctions = ['traceStamp', 'traceEventProgress', 'compareTraceFreshness', 'beginTraceRequest',
  'isCurrentTraceRequest', 'cacheTaskTrace', 'fetchAndCacheTrace', 'traceViewChanged', 'renderLiveTrace', 'selectTask', 'refreshOpenTrace'];
const flowFunctions = ['parsePayload', 'executionNodeId', 'resolveLocalNodeId', 'resolveEventNodeId',
  'orderTaskFlowEvents', 'buildTaskUsedSet', 'taskFlowHops', 'buildFlowEdgesFromEvents', 'taskEdgeAppearance'];

function load(context, names) {
  for (const name of names) {
    const start = script.indexOf('      function ' + name + '(');
    const end = script.indexOf('\n      }\n', start);
    assert.notEqual(start, -1, name);
    vm.runInContext(script.slice(start, end + 8), context);
  }
}

function deferred() {
  let resolve, reject;
  const promise = new Promise((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

const flush = () => new Promise(resolve => setImmediate(resolve));

function selectionHarness() {
  const requests = [], transitions = [], renders = [], plays = [], frames = [];
  const timers = new Map();
  let nextTimer = 0;
  const context = vm.createContext({
    traceCache: Object.create(null), traceCacheRequests: Object.create(null), traceRequestSequence: 0,
    activeTraceSelection: null, activeFetchCtrl: null, taskSelectionVersion: 0,
    traceRefreshTimer: null, readingTrace: null, traceDirty: false, selectedTaskId: '',
    meshViewTransition: null, pendingTaskId: '', selectedEdge: null, replayCtrl: null, taskLayout: null,
    visibleEvents: 35, tracePageSize: 35, reduceMotion: { matches: false }, URL, AbortController,
    location: { href: 'http://fixture.invalid/' }, history: { pushState() {} }, nodes: [],
    NODE_NAMES: { 'group/coding-fast': 'Fast' },
    meshWrap: {
      dataset: {}, clientWidth: 1000,
      removeAttribute(name) { if (name === 'data-view-transition') delete this.dataset.viewTransition; }
    },
    replayBtn: {}, logToolbar: {}, more: {}, scopeLabel: {}, traceBanner: {}, historyMessage: {},
    eventList: { replaceChildren() {} }, performance: { now: () => 0 },
    speedIdx: 0, SPEED_PRESETS: [{ ms: 1000 }],
    setTimeout(fn, ms) { const id = ++nextTimer; timers.set(id, { fn, ms }); return id; },
    clearTimeout(id) { timers.delete(id); },
    fetch(url, options) { const request = deferred(); requests.push({ ...request, url, signal: options?.signal }); return request.promise; },
    stopReplay() {}, resetEdgeInspection() {}, renderTaskPills() {}, renderTaskSummaries() {}, loadHistory() {}, computeGlobalState() {},
    renderTrace(trace) { renders.push(trace); },
    playTaskFlow(trace) { plays.push(trace); },
    applyNodes(states, labels, _dimmed, edges) { frames.push({ states: { ...states }, labels: { ...labels }, edges }); },
    syncExecutionDeviceNodes() {}, prepareTaskLayout() {}, updateReplayButtons() {}
  });
  context.captureMeshView = () => ({ width: context.meshWrap.clientWidth, height: 300, cards: new Map() });
  context.finishMeshViewTransition = completed => context.meshViewTransition?.complete(completed);
  context.transitionMeshView = (before, render, direction) => {
    context.finishMeshViewTransition(false);
    const pending = deferred();
    let settled = false;
    const transition = {
      before, direction, promise: pending.promise,
      complete(completed = true) {
        if (settled) return;
        settled = true;
        if (context.meshViewTransition === transition) {
          context.meshViewTransition = null;
          context.meshWrap.removeAttribute('data-view-transition');
        }
        pending.resolve(Boolean(completed));
      }
    };
    transitions.push(transition);
    render();
    if (!before || context.reduceMotion.matches) transition.complete();
    else { context.meshWrap.dataset.viewTransition = direction; context.meshViewTransition = transition; }
    return pending.promise;
  };
  load(context, routingFunctions);
  return {
    context, requests, transitions, renders, plays, frames, timers,
    async respond(index, trace) { requests[index].resolve({ ok: Boolean(trace), json: async () => trace }); await flush(); },
    refresh() {
      context.refreshOpenTrace();
      const [id, timer] = [...timers].find(([, value]) => value.ms === 140);
      timers.delete(id);
      return timer.fn();
    }
  };
}

function snapshot(id = 'task-fixture', { status = 'failed', count = 78, tokens = 535826, updated = 200, version = 1, passport = 'pp-fixture', issued = 10 } = {}) {
  return {
    task: { id, status, version, updated_at: updated, source: 'mailbox', result_summary: status === 'failed' ? 'max_tokens_exceeded' : null },
    passport: { id: passport, task_version: version, issued_at: issued, status: status === 'failed' ? 'revoked' : status === 'done' ? 'completed' : 'active',
      node_id: 'LINUX-FIXTURE', engine: 'claude-p', model_group: 'group/coding-fast', used_tokens: tokens, max_tokens: 500000 },
    events: Array.from({ length: count }, (_, i) => ({ id: i + 1, ts: i + 10, passport_id: passport, layer: 'gateway', module: 'nera-proxy', event: 'completed', payload: { model_group: 'group/coding-fast' } }))
  };
}

test('cold direct detail presents the full SSE refresh promptly and a late initial snapshot cannot regress cache or entry', async () => {
  const harness = selectionHarness(), { context, renders, transitions } = harness;
  const old = snapshot('task-fixture', { status: 'running', count: 5, tokens: 0, updated: 20 });
  const full = snapshot();
  context.selectTask(full.task.id);
  const refreshing = harness.refresh();
  await harness.respond(1, full);
  await refreshing;
  assert.equal(context.pendingTaskId, '', 'one refresh releases the loading state even while the initial GET hangs');
  assert.deepEqual(renders, [full]);
  const entry = context.meshViewTransition;
  assert.equal(entry.direction, 'enter');
  assert.equal(transitions.length, 1);
  assert.equal(context.replayBtn.disabled, true);
  await harness.respond(0, old);
  assert.equal(context.traceCache[full.task.id], full);
  assert.deepEqual(renders, [full]);
  assert.equal(context.meshViewTransition, entry);
  entry.complete();
  await flush();
  assert.deepEqual(harness.plays, [full]);
  assert.equal(context.replayBtn.disabled, false);
});

test('an older later-started refresh cannot replace a newer initial result, including equal timestamps', async () => {
  const harness = selectionHarness(), { context } = harness;
  const full = snapshot();
  context.selectTask(full.task.id);
  const refreshing = harness.refresh();
  await harness.respond(0, full);
  const old = snapshot(full.task.id, { status: 'running', count: 5, tokens: 0, updated: full.task.updated_at });
  await harness.respond(1, old);
  await refreshing;
  context.meshViewTransition.complete();
  await flush();
  assert.equal(context.traceCache[full.task.id], full);
  assert.deepEqual(harness.renders, [full]);
});

test('a cached terminal trace survives stale loads and aborted same-id and A-to-B-to-A selection promises', async () => {
  for (const intermediate of ['task-fixture', 'other-fixture']) {
    const harness = selectionHarness(), { context } = harness;
    const full = snapshot();
    context.traceCache[full.task.id] = full;
    context.selectTask(full.task.id, true);
    context.selectTask(intermediate, true);
    if (intermediate !== full.task.id) context.selectTask(full.task.id, true);
    const selectedRequest = harness.requests.length - 1;
    assert.equal(harness.requests[0].signal.aborted, true);
    await harness.respond(selectedRequest, full);
    const obsolete = snapshot(full.task.id, { version: 99, tokens: 999999, updated: 999999 });
    await harness.respond(0, obsolete);
    if (intermediate !== full.task.id) await harness.respond(1, snapshot(intermediate));
    assert.equal(context.traceCache[full.task.id], full, 'an invalid selection cannot write even an apparently newer snapshot');
    assert.equal(context.traceCache['other-fixture'], undefined);
    assert.ok(harness.renders.every(trace => trace === full));
  }
});

test('a stalled refresh from the previous selection neither blocks nor clears the current refresh', async () => {
  const harness = selectionHarness(), { context } = harness;
  context.selectTask('A', true);
  const oldRefresh = harness.refresh();
  context.selectTask('B', true);
  const newRefresh = harness.refresh();
  assert.equal(harness.requests.length, 4);
  const readingB = context.readingTrace;
  await harness.respond(1, snapshot('A'));
  await oldRefresh;
  assert.equal(context.readingTrace, readingB);
  assert.equal(context.traceCache.A, undefined);
  await harness.respond(3, snapshot('B'));
  await newRefresh;
  assert.equal(context.pendingTaskId, '');
  assert.equal(context.traceCache.B.task.status, 'failed');
});

test('entry resize, static review and reduced motion preserve the latest accepted trace and one entry intent', async () => {
  for (const [reduced, skipReplay] of [[false, false], [false, true], [true, false]]) {
    const harness = selectionHarness(), { context } = harness;
    context.reduceMotion.matches = reduced;
    const initial = snapshot('task-fixture', { status: 'running', count: 5, tokens: 0, updated: 20 });
    const full = snapshot();
    context.selectTask(full.task.id, skipReplay, true);
    context.meshWrap.clientWidth = 700;
    await harness.respond(0, initial);
    if (!reduced && !skipReplay) assert.equal(context.meshViewTransition.before.width, 700);
    const refreshing = harness.refresh();
    await harness.respond(1, full);
    await refreshing;
    context.finishMeshViewTransition(true);
    await flush();
    assert.equal(harness.renders.at(-1), full);
    assert.equal(harness.transitions.length, 1);
    assert.deepEqual(harness.plays, !reduced && !skipReplay ? [full] : []);
  }
});

test('a live replay receives the fresh cache while old polling cannot regress its finish result', async () => {
  const harness = selectionHarness(), { context } = harness;
  load(context, [...flowFunctions, 'stopReplay', 'playTaskFlow']);
  const initial = snapshot('task-fixture', { status: 'running', count: 5, tokens: 0, updated: 20 });
  const full = snapshot();
  context.selectTask(full.task.id);
  await harness.respond(0, initial);
  context.meshViewTransition.complete();
  await flush();
  const controller = context.replayCtrl;
  assert.ok(controller);
  controller.pause();
  const refreshing = harness.refresh();
  await harness.respond(1, full);
  await refreshing;
  assert.equal(controller.trace, full);
  assert.equal(context.replayCtrl, controller, 'live refresh preserves the playback clock');
  const staleRefresh = harness.refresh();
  await harness.respond(2, initial);
  await staleRefresh;
  assert.equal(controller.trace, full);
  controller.finish();
  assert.equal(harness.renders.at(-1), full);
  assert.equal(context.replayCtrl, null);
});

test('live topology growth uses spatial updates and coalesces snapshots that arrive during the motion', async () => {
  const harness = selectionHarness(), { context, transitions, renders, plays } = harness;
  const initial = snapshot('task-fixture', { status: 'running', count: 5, tokens: 0, updated: 20 });
  context.selectTask(initial.task.id, true);
  await harness.respond(0, initial);
  context.taskLayout = { id: initial.task.id };
  const first = snapshot(initial.task.id, { status: 'running', count: 6, tokens: 100, updated: 30 });
  const refresh = harness.refresh();
  await harness.respond(1, first);
  await refresh;
  const growth = context.meshViewTransition;
  assert.equal(growth.direction, 'update');
  assert.equal(renders.at(-1), first);
  const latest = snapshot(initial.task.id, { status: 'done', count: 9, tokens: 200, updated: 40 });
  const nextRefresh = harness.refresh();
  await harness.respond(2, latest);
  await nextRefresh;
  assert.equal(context.meshViewTransition, growth, 'new telemetry does not interrupt the moving cards');
  assert.equal(renders.at(-1), first);
  growth.complete();
  await flush();
  assert.equal(renders.at(-1), latest, 'the latest buffered snapshot renders without needing another SSE event');
  assert.equal(context.meshViewTransition.direction, 'update');
  context.meshViewTransition.complete();
  await flush();
  assert.equal(transitions.filter(t => t.direction === 'update').length, 2);
  assert.deepEqual(plays, [], 'live growth never starts the history replay clock');
});

test('leaving a moving live task fences its buffered update and reduced motion renders directly', async () => {
  const harness = selectionHarness(), { context, renders } = harness;
  const initial = snapshot('task-fixture', { status: 'running', count: 5, tokens: 0, updated: 20 });
  context.selectTask(initial.task.id, true);
  await harness.respond(0, initial);
  context.taskLayout = { id: initial.task.id };
  const updated = snapshot(initial.task.id, { status: 'running', count: 6, updated: 30 });
  context.traceCache[initial.task.id] = updated;
  context.renderLiveTrace(updated);
  const growth = context.meshViewTransition;
  context.traceCache[initial.task.id] = snapshot(initial.task.id);
  context.selectTask('different-task', true);
  await flush();
  assert.equal(context.selectedTaskId, 'different-task');
  assert.equal(renders.at(-1), updated, 'cancelling the old motion must not render its buffered terminal snapshot');
  assert.notEqual(context.meshViewTransition, growth);
  const other = snapshot('different-task', { status: 'running', count: 6, updated: 30 });
  await harness.respond(1, other);
  context.taskLayout = { id: other.task.id };
  context.reduceMotion.matches = true;
  const count = harness.transitions.length;
  context.renderLiveTrace(other);
  assert.equal(harness.transitions.length, count);
  assert.equal(renders.at(-1), other);
});

test('genuinely new task versions and passports may restart with zero usage; their old terminal snapshots cannot return', async () => {
  for (const restart of ['version', 'passport']) {
    const harness = selectionHarness(), { context } = harness;
    context.reduceMotion.matches = true;
    const full = snapshot();
    context.traceCache[full.task.id] = full;
    const next = snapshot(full.task.id, { status: 'running', count: 2, tokens: 0, updated: 201,
      version: restart === 'version' ? 2 : 1, passport: 'pp-next-fixture', issued: 210 });
    context.selectTask(full.task.id, true);
    await harness.respond(0, next);
    assert.equal(context.traceCache[full.task.id], next);
    const refreshing = harness.refresh();
    await harness.respond(1, full);
    await refreshing;
    assert.equal(context.traceCache[full.task.id], next);
    assert.equal(harness.renders.at(-1), next);
  }
});

test('task terminal and revoked passport states win even when settlement timestamps and event counts tie', async () => {
  const harness = selectionHarness(), { context } = harness;
  context.reduceMotion.matches = true;
  const old = snapshot('task-fixture', { status: 'running' });
  const full = snapshot();
  context.selectTask(full.task.id, true);
  const refreshing = harness.refresh();
  await harness.respond(1, old);
  await refreshing;
  await harness.respond(0, full);
  assert.equal(context.traceCache[full.task.id], full, 'strong settlement evidence outranks request start order');
  const nextRefresh = harness.refresh();
  await harness.respond(2, { ...old, task: { ...old.task, updated_at: 999 } });
  await nextRefresh;
  assert.equal(context.traceCache[full.task.id], full);
});

test('independent usage, event and task timestamp regressions cannot replace the complete cached detail', async () => {
  const full = snapshot();
  for (const change of [
    { passport: { ...full.passport, used_tokens: 0 } },
    { events: full.events.slice(1) },
    { events: full.events.map(event => ({ ...event, id: event.id - 1 })) },
    { task: { ...full.task, updated_at: full.task.updated_at - 1 } }
  ]) {
    const harness = selectionHarness(), { context } = harness;
    context.reduceMotion.matches = true;
    context.traceCache[full.task.id] = full;
    context.selectTask(full.task.id, true);
    await harness.respond(0, { ...full, ...change });
    assert.equal(context.traceCache[full.task.id], full);
    assert.deepEqual(harness.renders, [full]);
  }
});

test('a delayed cancelled refresh timer and a response for another task cannot write or redraw a same-id reselection', async () => {
  const harness = selectionHarness(), { context, timers } = harness;
  const full = snapshot();
  context.selectTask(full.task.id, true);
  context.refreshOpenTrace();
  const oldTimer = [...timers.values()][0].fn;
  context.selectTask(full.task.id, true);
  await oldTimer();
  assert.equal(harness.requests.length, 2, 'even an ignored clearTimeout must retain its selection fence');
  await harness.respond(1, full);
  await harness.respond(0, snapshot('wrong-fixture', { version: 99 }));
  assert.equal(context.traceCache[full.task.id], full);
  assert.equal(context.traceCache['wrong-fixture'], undefined);
  assert.deepEqual(harness.renders, [full]);
});

function element() {
  const el = {
    children: [], style: {}, dataset: {}, attributes: {}, className: '', hidden: false, textContent: '',
    get firstChild() { return this.children[0] || null; },
    appendChild(child) { this.children.push(child); return child; },
    removeChild(child) { this.children.splice(this.children.indexOf(child), 1); },
    setAttribute(name, value) { this.attributes[name] = value; },
    addEventListener() {}, prepend(child) { this.children.unshift(child); }
  };
  return el;
}

function renderHarness() {
  const states = [], edges = [];
  const context = vm.createContext({
    NODE_NAMES: { 'group/coding-fast': 'Fast' }, nodes: [], traceCache: {}, replayBtn: {},
    scopeLabel: element(), traceBanner: element(), eventList: element(), edgeFilter: element(),
    historyMessage: element(), more: element(), selectedEdge: null, replayCtrl: null, visibleEvents: 100,
    selectedNodeId: '', selectedLogIdx: -1, historyRows: [], historyCursor: null, recentTasks: [],
    document: { createElement: () => element() },
    syncExecutionDeviceNodes() {}, prepareTaskLayout() {}, syncNodeAndLogHighlights() {},
    applyNodes(next, _labels, _dimmed, links) { states.push({ ...next }); edges.push(Array.from(links, link => ({ ...link }))); }
  });
  load(context, [...flowFunctions, 'traceStamp', 'currentTraceAttempt', 'finalTraceFailures',
    'cleanSummaryText', 'formatDuration', 'formatEventSummary', 'renderEvents', 'renderTrace', 'renderTaskSummaries']);
  return { context, states, edges };
}

// Sanitized copy of the captured 78-event production sequence. No task body, thread or real request IDs are included.
function capturedTrace() {
  const trace = snapshot();
  const sequence = [
    ['core', 'mcp-ingress', 'activated'], ['core', 'scheduler', 'completed'],
    ['core', 'skills', 'completed'], ['protocol', 'passport-p', 'activated']
  ];
  const toolCounts = [1, 1, 2, 2, 2, 2, 1, 2, 2, 2, 1, 1, 1, 1];
  const usage = [16131, 16428, 17268, 20851, 24155, 30831, 34484, 40570, 47476, 48404, 49589, 50589, 45677, 46040, 47333];
  usage.forEach((tokens, request) => {
    const payload = { request_id: 'request-fixture-' + request, model_group: 'group/coding-fast' };
    sequence.push(['gateway', 'nera-proxy', 'model_routed', payload]);
    if (request === 14) sequence.push(['gateway', 'circuit-breaker', 'error', { reason: 'max_tokens_exceeded' }]);
    sequence.push(['gateway', 'nera-proxy', 'completed', { ...payload, http_status: 200, total_tokens: tokens }]);
    if (request < 14) {
      for (let tool = 0; tool < toolCounts[request]; tool++) {
        for (const hook of ['PreToolUse', 'PostToolUse']) sequence.push(['execution', 'claude-Bash', 'tool_call', { hook, tool_use_id: 'tool-fixture-' + request + '-' + tool }]);
      }
    }
  });
  sequence.push(['delivery', 'mailbox-inbox', 'completed', { outcome: 'failed' }]);
  trace.events = sequence.map(([layer, module, event, payload], index) => ({
    id: index + 1, ts: index + 10, task_id: trace.task.id, passport_id: index ? trace.passport.id : null,
    layer, module, event, status: event === 'error' ? 'error' : event === 'completed' ? 'idle' : 'running',
    payload_json: JSON.stringify(payload || {})
  }));
  assert.equal(trace.events.length, 78);
  return trace;
}

function textTree(el) { return [el.textContent, ...el.children.map(textTree)].join(' '); }

test('real renderTrace keeps final circuit-breaker and executor failure red while HTTP 200 and failure delivery stay truthful', () => {
  const { context, states, edges } = renderHarness();
  const trace = capturedTrace();
  context.renderTrace(trace);
  assert.equal(states.at(-1)['group/coding-fast'], 'error');
  assert.equal(states.at(-1)['local-node-LINUX-FIXTURE'], 'error');
  assert.equal(states.at(-1)['mailbox-inbox'], 'visited', 'delivery succeeded with a failed outcome');
  const failedReturn = edges.at(-1).find(edge => edge.from === 'local-node-LINUX-FIXTURE' && edge.to === 'group/coding-fast');
  assert.equal(failedReturn.state, 'error');
  assert.equal(failedReturn.reverse, true);
  assert.equal(failedReturn.errors, 1);
  assert.equal(context.taskEdgeAppearance(failedReturn).markerId, 'arrow-task-error');
  assert.match(context.taskEdgeAppearance(failedReturn).cls, /is-flowing/);
  assert.match(textTree(context.traceBanner), /failed.*max_tokens_exceeded/);
  assert.match(textTree(context.traceBanner), /535,826 tok/);
  assert.equal(context.eventList.children.length, 78);
  assert.match(textTree(context.eventList.children[1]), /HTTP 200/);
  assert.match(textTree(context.eventList.children[0]), /failed/);
});

test('a successful current passport wins over both earlier and delayed old failure receipts without erasing error history', () => {
  const { context, states, edges } = renderHarness();
  const old = capturedTrace();
  // Older events with an explicit device/model keep their evidenced failure route across passports.
  old.events.filter(event => event.layer === 'execution').forEach(event => {
    event.payload_json = JSON.stringify({ ...JSON.parse(event.payload_json), node_id: 'LINUX-FIXTURE' });
  });
  old.events[75].payload_json = JSON.stringify({ reason: 'max_tokens_exceeded', model_group: 'group/coding-fast' });
  const trace = snapshot(old.task.id, { status: 'done', passport: 'pp-next-fixture', issued: 210, tokens: 7 });
  const next = [
    ['core', 'scheduler', 'activated'], ['gateway', 'nera-proxy', 'model_routed'],
    ['execution', 'LINUX-FIXTURE', 'completed'], ['gateway', 'nera-proxy', 'completed'],
    ['delivery', 'mailbox-inbox', 'completed']
  ].map(([layer, module, event], index) => ({ id: 79 + index, ts: 210 + index, passport_id: trace.passport.id,
    layer, module, event, status: 'idle', payload: { model_group: 'group/coding-fast', outcome: 'done' } }));
  trace.events = old.events.concat(next, { ...old.events[75], id: 84, ts: 220 });
  context.renderTrace(trace);
  assert.equal(states.at(-1)['group/coding-fast'], 'visited');
  assert.equal(states.at(-1)['local-node-LINUX-FIXTURE'], 'visited');
  assert.ok(edges.at(-1).some(edge => edge.state === 'error'), 'the earlier failure remains evidenced in the route');
  assert.match(textTree(context.traceBanner), /状态: done/);
  assert.doesNotMatch(textTree(context.traceBanner), /原因:/);
});

test('old passport errors do not mark the assigned model or worker of a different failed attempt', () => {
  const { context, states } = renderHarness();
  const old = capturedTrace();
  const trace = snapshot(old.task.id, { passport: 'pp-next-fixture', issued: 210 });
  trace.events = old.events.concat({ id: 79, ts: 210, passport_id: trace.passport.id, layer: 'protocol', module: 'passport-p', event: 'activated', status: 'running' });
  context.renderTrace(trace);
  assert.equal(states.at(-1)['group/coding-fast'], 'visited');
  assert.equal(states.at(-1)['local-node-LINUX-FIXTURE'], undefined, 'no execution evidence exists for this new passport');
});

test('a recovered second round using the same passport clears node failure while retaining the earlier directed error', () => {
  const { context, states, edges } = renderHarness();
  const trace = capturedTrace();
  trace.task.status = 'done';
  trace.passport.status = 'completed';
  const next = [
    ['core', 'scheduler', 'activated'], ['gateway', 'nera-proxy', 'model_routed'],
    ['execution', 'LINUX-FIXTURE', 'completed'], ['gateway', 'nera-proxy', 'completed'],
    ['delivery', 'mailbox-inbox', 'completed']
  ].map(([layer, module, event], index) => ({ id: 79 + index, ts: 210 + index, passport_id: trace.passport.id,
    layer, module, event, status: 'idle', payload: { model_group: 'group/coding-fast', outcome: 'done' } }));
  trace.events.push(...next);
  context.renderTrace(trace);
  assert.equal(states.at(-1)['group/coding-fast'], 'visited');
  assert.equal(states.at(-1)['local-node-LINUX-FIXTURE'], 'visited');
  assert.ok(edges.at(-1).some(edge => edge.state === 'error'));
});

test('every new or legacy passport displays cumulative usage including zero with no active denominator or warning', () => {
  const { context } = renderHarness();
  for (const [max, used] of [[0, 0], [0, 535826], [500000, 0], [500000, 535826]]) {
    const trace = capturedTrace();
    Object.assign(trace.passport, { max_tokens: max, used_tokens: used });
    context.renderTrace(trace);
    const usage = context.traceBanner.children.find(child => child.className === 'token-usage');
    assert.equal(usage.textContent, '累计用量 ' + used.toLocaleString('en-US') + ' tok');
    assert.doesNotMatch(textTree(context.traceBanner), /\d+\/\d+ tok|\d+%/);
    assert.equal(context.traceBanner.children.some(child => /budget|is-danger|is-warn/.test(child.className)), false);
    assert.match(textTree(context.traceBanner), /max_tokens_exceeded/, 'historical failure reason is preserved');
  }
  context.historyRows = [{ id: 'zero-fixture', status: 'done', used_tokens: 0 }, { id: 'usage-fixture', status: 'done', used_tokens: 535826 }];
  context.renderTaskSummaries();
  assert.match(textTree(context.eventList.children[0]), /0 tok/);
  assert.match(textTree(context.eventList.children[1]), /535\.8k tok/);
});

test('trace repairs retain flow animation, card transitions and event record layouts', () => {
  new Function(script);
  assert.match(html, /\.mesh-edge\.is-task-path\.is-flowing/);
  assert.match(html, /@keyframes task-edge-flow/);
  assert.match(html, /\.mesh-edge\.is-task-path\.is-error/);
  assert.match(html, /\.m-node\.is-error \.m-led/);
  assert.ok(/\.ev-row\s*\{\s*display:\s*grid; grid-template-columns:\s*72px 86px 140px 1fr/.test(html), 'event record layout is preserved');
  assert.ok(/\.ev-row\.is-summary\s*\{\s*grid-template-columns: 8ch 22ch/.test(html), 'summary card layout is preserved');
  assert.ok(/\.ev-row\.is-summary > :nth-child\(5\) \{ grid-column: 1 \/ -1; white-space: normal/.test(html), 'the compact summary keeps its third title line');
  assert.ok(/\.ev-row:not\(\.is-summary\) > :last-child \{ grid-column: 1 \/ -1; overflow-wrap: anywhere/.test(html), 'compact trace details retain their separate line');
  assert.match(script, /transitionMeshView\(before,[\s\S]*'enter'/);
  assert.doesNotMatch(html, /\.budget-bar|\.budget-fill/);
});
