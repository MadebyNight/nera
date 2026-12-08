import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { renderTopologyHtml } from '../cloud/topology-page.mjs';

function deferred() {
  let resolve, reject;
  const promise = new Promise((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

function routing() {
  const html = renderTopologyHtml();
  const script = [...html.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/g)].at(-1)[1];
  new Function(script);
  const functions = ['parsePayload', 'executionNodeId', 'resolveEventNodeId', 'resolveLocalNodeId', 'orderTaskFlowEvents', 'buildTaskUsedSet', 'taskFlowHops', 'buildFlowEdgesFromEvents', 'buildOptimisticTrace',
    'traceStamp', 'traceEventProgress', 'compareTraceFreshness', 'beginTraceRequest', 'isCurrentTraceRequest', 'cacheTaskTrace',
    'fetchAndCacheTrace', 'traceViewChanged', 'renderLiveTrace', 'selectTask', 'refreshOpenTrace', 'cloudWorkerLabel', 'computeGlobalState'].map(name => {
    const start = script.indexOf(`      function ${name}(`);
    const end = script.indexOf('\n      }\n', start) + 8;
    return script.slice(start, end);
  }).join('\n');
  const context = vm.createContext({
    nodes: [], activeTasks: [], selectedTaskId: '', visibleEvents: 35, tracePageSize: 35,
    resetEdgeInspection() {}, reduceMotion: { matches: false }, URL, AbortController,
    location: { href: 'http://localhost/' }, history: { pushState() {} }, NODE_NAMES: { 'group/coding-fast': 'P1' },
    meshViewTransition: null, pendingTaskId: '', taskSelectionVersion: 0, replayCtrl: null, taskLayout: null,
    meshWrap: {
      dataset: {}, clientWidth: 1000,
      removeAttribute(name) { if (name === 'data-view-transition') delete this.dataset.viewTransition; }
    },
    scopeLabel: {}, traceBanner: {}, replayBtn: {}, logToolbar: {}, more: {}, historyMessage: {},
    eventList: { replaceChildren() {} }, activeFetchCtrl: null, traceCache: {}, viewTransitions: [],
    traceCacheRequests: {}, traceRequestSequence: 0, activeTraceSelection: null,
    traceRefreshTimer: null, readingTrace: null, traceDirty: false, clearTimeout() {}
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
    context.viewTransitions.push(transition);
    if (!before || context.reduceMotion.matches) {
      context.meshWrap.removeAttribute('data-view-transition');
      render();
      transition.complete();
    } else {
      context.meshWrap.dataset.viewTransition = direction;
      render();
      context.meshViewTransition = transition;
    }
    return pending.promise;
  };
  vm.runInContext(functions, context);
  return context;
}

test('execution events and replay edges use the passport device instead of the Mac fallback', () => {
  const context = routing();
  for (const node of ['WIN-WORK', 'LINUX-NODE', 'MAC-MAIN', 'NEW-DEVICE-123']) {
    const passport = { node_id: node, model_group: 'group/coding-fast' };
    const events = [
      { ts: 1, layer: 'gateway', payload: { model_group: 'group/coding-fast' } },
      { ts: 2, layer: 'execution', module: node },
      { ts: 3, layer: 'delivery', module: 'mailbox-inbox' }
    ];
    assert.equal(context.resolveEventNodeId(events[1], {}, passport), `local-node-${node}`);
    const edges = context.buildFlowEdgesFromEvents(events, { status: 'done' }, passport);
    assert.equal(edges[0].to, `local-node-${node}`);
    assert.equal(edges[1].from, `local-node-${node}`);
    assert.ok(edges.every(edge => edge.from !== 'local-node' && edge.to !== 'local-node'));
  }
  assert.equal(context.resolveLocalNodeId('MAC-MAIN'), 'local-node-MAC-MAIN');
  assert.equal(context.resolveLocalNodeId('OFFLINE-WINDOWS'), 'local-node-OFFLINE-WINDOWS');
  assert.equal(context.resolveEventNodeId({ layer: 'execution', module: 'CLOUD-WORKER' }), 'cloud-worker');
});

test('a task and its replay include only executors with execution evidence', () => {
  const context = routing();
  const task = { status: 'done', target_node: 'cloud' };
  const cloud = { id: 'p1', node_id: 'cloud', engine: 'cloud-light' };
  const events = [
    { ts: 1, layer: 'protocol', module: 'cloud-light', event: 'activated' },
    { ts: 2, layer: 'execution', module: 'cloud-worker', event: 'completed', passport_id: cloud.id },
    { ts: 3, layer: 'delivery', module: 'mailbox-inbox', event: 'completed' }
  ];
  assert.deepEqual(Object.keys(context.buildTaskUsedSet(events, task, cloud)), ['cloud-light', 'cloud-worker', 'mailbox-inbox']);
  assert.deepEqual(Array.from(context.buildFlowEdgesFromEvents(events, task, cloud), edge => edge.to), ['cloud-worker', 'mailbox-inbox']);
  for (const node_id of ['cloud-gate', 'local', 'auto', 'pending-local-node', 'MAC-MAIN']) {
    assert.deepEqual(Object.keys(context.buildTaskUsedSet([], task, { node_id })), []);
  }
  context.nodes = [{ node_id: 'BACKUP-02', node_type: 'cloud-worker' }];
  const cloudBackup = { id: 'p2', node_id: 'BACKUP-02', engine: 'claude-p' };
  assert.equal(context.resolveEventNodeId({ layer: 'execution', module: 'claude-Bash', passport_id: 'p2' }, task, cloudBackup), 'cloud-worker');
  // Older passports must keep their actual device even when a later round used a different one.
  const local = { id: 'p3', node_id: 'LINUX-NODE', engine: 'claude-p' };
  assert.equal(context.resolveEventNodeId({ layer: 'execution', module: 'WIN-WORK', passport_id: 'p0' }, task, local), 'local-node-WIN-WORK');
  assert.equal(context.resolveEventNodeId({ layer: 'execution', module: 'claude-Bash', passport_id: 'p0' }, task, local), '');
});

test('task preview uses the assigned executor instead of the requested route', () => {
  const context = routing();
  context.allEvents = [];
  context.recentTasks = [{ id: 'a', target_node: 'auto', passport_id: 'p', node_id: 'MAC-MAIN',
    passport_engine: 'claude-team', passport_model_group: 'group/coding-heavy' }];
  const preview = context.buildOptimisticTrace('a').passport;
  assert.equal(preview.node_id, 'MAC-MAIN');
  assert.equal(preview.engine, 'claude-team');
  assert.equal(preview.model_group, 'group/coding-heavy');
  context.recentTasks = [{ id: 'a', target_node: 'local', engine: 'claude-p' }];
  assert.equal(context.buildOptimisticTrace('a').passport, null);
});

test('global refresh and heartbeat use the same cloud worker label instead of alternating with standby', () => {
  const context = routing();
  const observed = [];
  Object.assign(context, {
    nodes: [{ node_id: 'CLOUD-WORKER', node_type: 'cloud-worker', online: true, active_workers: 0, occupied_workers: 0, max_workers: 1 }],
    recentTasks: [], allEvents: [],
    syncExecutionDeviceNodes() { observed.push(context.cloudWorkerLabel(context.nodes)); },
    applyNodes(_states, labels) { observed.push(labels['cloud-worker']); }
  });
  for (let refresh = 0; refresh < 4; refresh++) context.computeGlobalState();
  assert.ok(observed.every(label => label === 'CLOUD-WORKER · 0/1'));
  context.nodes[0].occupied_workers = 1;
  context.recentTasks = [{ id: 'active-task', status: 'running' }];
  context.allEvents = [{ task_id: 'active-task', layer: 'execution', module: 'CLOUD-WORKER', event: 'activated', status: 'running' }];
  context.computeGlobalState();
  assert.equal(observed.at(-1), 'CLOUD-WORKER · 1/1');
  context.nodes[0].online = false;
  context.computeGlobalState();
  assert.equal(observed.at(-1), 'CLOUD-WORKER · 离线');
});

test('replay waits for the full trace instead of capturing an incomplete optimistic passport', async () => {
  const context = routing();
  const pendingTrace = deferred();
  const optimistic = { task: { id: 'selected' }, passport: { model_group: '' }, events: [] };
  const full = { ...optimistic, passport: { model_group: 'group/coding-fast' } };
  const played = [];
  const rendered = [];
  Object.assign(context, {
    replayBtn: {}, logToolbar: {}, activeFetchCtrl: null, traceCache: {},
    stopReplay() {}, renderTaskPills() {},
    buildOptimisticTrace: () => optimistic,
    fetchAndCacheTrace: (_id, _signal, request) => pendingTrace.promise.then(trace => context.cacheTaskTrace(request, trace)),
    renderTrace: trace => rendered.push(trace),
    playTaskFlow: trace => played.push(trace)
  });
  context.selectTask('selected');
  assert.deepEqual(rendered, []);
  assert.equal(context.pendingTaskId, 'selected');
  assert.equal(context.viewTransitions.length, 0);
  assert.equal(played.length, 0);
  pendingTrace.resolve(full);
  await pendingTrace.promise;
  await Promise.resolve();
  assert.equal(rendered.at(-1), full);
  assert.equal(context.pendingTaskId, '');
  assert.equal(context.viewTransitions.length, 1);
  assert.equal(context.meshViewTransition.direction, 'enter');
  assert.equal(context.replayBtn.disabled, true);
  assert.deepEqual(played, [], 'trace arrival must not bypass the entry transition');
  context.meshViewTransition.complete();
  await context.viewTransitions[0].promise;
  assert.deepEqual(played, [full]);
  assert.equal(context.replayBtn.disabled, false);
});

test('a parallel complete refresh enters promptly and a late missing or failed primary request preserves one replay', async () => {
  for (const outcome of ['missing', 'error']) {
    const context = routing();
    const requests = [], timers = [], rendered = [], played = [], emptyViews = [];
    const trace = { task: { id: 'selected', status: 'done' }, events: [{ id: 1 }] };
    Object.assign(context, {
      traceRefreshTimer: null, readingTrace: false, traceDirty: false,
      setTimeout(callback) { timers.push(callback); return timers.length; },
      fetch() { const request = deferred(); requests.push(request); return request.promise; },
      stopReplay() {}, renderTaskPills() {},
      renderTrace: value => rendered.push(value),
      playTaskFlow: value => played.push(value),
      applyNodes: (...args) => emptyViews.push(args)
    });
    context.selectTask('selected');
    context.refreshOpenTrace();
    assert.equal(requests.length, 1);
    assert.equal(timers.length, 1);
    const refreshing = timers.shift()();
    assert.equal(requests.length, 2);
    requests[1].resolve({ ok: true, json: async () => trace });
    await refreshing;
    assert.equal(context.traceCache.selected, trace);
    assert.equal(context.pendingTaskId, '');
    assert.deepEqual(rendered, [trace], 'parallel refresh enters through the selection transition immediately');
    assert.equal(context.viewTransitions.length, 1);

    if (outcome === 'missing') requests[0].resolve({ ok: false });
    else requests[0].reject(new Error('initial trace request lost'));
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(emptyViews, [], 'a complete cached trace must not be replaced by an empty view');
    assert.equal(context.pendingTaskId, '');
    assert.deepEqual(rendered, [trace]);
    assert.equal(context.viewTransitions.length, 1);
    const entry = context.meshViewTransition;
    assert.ok(entry);
    assert.equal(entry.direction, 'enter');
    assert.equal(context.replayBtn.disabled, true);
    assert.deepEqual(played, [], 'cached fallback must still wait for entry completion');
    entry.complete();
    await entry.promise;
    assert.deepEqual(played, [trace]);
    assert.deepEqual(rendered, [trace]);
    assert.equal(context.viewTransitions.length, 1);
    assert.equal(context.replayBtn.disabled, false);
  }
});

test('switching tasks ignores an old trace response while the current entry is still pending', async () => {
  const context = routing();
  const requests = new Map(), signals = new Map(), rendered = [], played = [];
  Object.assign(context, {
    stopReplay() {}, renderTaskPills() {},
    fetchAndCacheTrace(id, signal, token) {
      const request = deferred();
      requests.set(id, request);
      signals.set(id, signal);
      return request.promise.then(trace => context.cacheTaskTrace(token, trace));
    },
    renderTrace: trace => rendered.push(trace.task.id),
    playTaskFlow: trace => played.push(trace.task.id)
  });
  context.selectTask('A');
  context.selectTask('B');
  assert.equal(signals.get('A').aborted, true);
  requests.get('B').resolve({ task: { id: 'B' }, events: [] });
  await requests.get('B').promise;
  await Promise.resolve();
  const entry = context.meshViewTransition;
  assert.ok(entry);
  requests.get('A').resolve({ task: { id: 'A' }, events: [] });
  await requests.get('A').promise;
  assert.equal(context.selectedTaskId, 'B');
  assert.equal(context.meshViewTransition, entry, 'an old response cannot replace the current entry');
  assert.deepEqual(rendered, ['B']);
  assert.deepEqual(played, []);
  assert.equal(context.viewTransitions.length, 1);
  entry.complete();
  await entry.promise;
  assert.deepEqual(played, ['B']);
});

test('switching tasks rejects cancelled and already-completed old entry callbacks', async () => {
  for (const completeBeforeSwitch of [false, true]) {
    const context = routing();
    const requests = new Map(), rendered = [], played = [];
    Object.assign(context, {
      stopReplay() {}, renderTaskPills() {},
      fetchAndCacheTrace(id, _signal, token) {
        const request = deferred();
        requests.set(id, request);
        return request.promise.then(trace => context.cacheTaskTrace(token, trace));
      },
      renderTrace: trace => rendered.push(trace.task.id),
      playTaskFlow: trace => played.push(trace.task.id)
    });
    context.selectTask('A');
    requests.get('A').resolve({ task: { id: 'A' }, events: [] });
    await requests.get('A').promise;
    await Promise.resolve();
    const oldEntry = context.meshViewTransition;
    assert.ok(oldEntry);
    if (completeBeforeSwitch) oldEntry.complete();
    // Completing a promise queues its callback; switching now must invalidate that callback too.
    context.selectTask('B');
    await oldEntry.promise;
    assert.deepEqual(played, [], 'the old entry cannot start replay after switching');
    assert.equal(context.pendingTaskId, 'B');
    assert.equal(context.replayBtn.disabled, true);
    requests.get('B').resolve({ task: { id: 'B' }, events: [] });
    await requests.get('B').promise;
    await Promise.resolve();
    const entry = context.meshViewTransition;
    assert.ok(entry);
    assert.notEqual(entry, oldEntry);
    assert.deepEqual(rendered, ['A', 'B']);
    assert.deepEqual(played, []);
    entry.complete();
    await entry.promise;
    assert.deepEqual(played, ['B']);
  }
});

test('static review waits for all events instead of presenting a partial path as complete', async () => {
  for (const reduced of [true, false]) {
    const context = routing();
    let resolveTrace;
    const pending = new Promise(resolve => { resolveTrace = resolve; });
    const rendered = [];
    Object.assign(context, {
      reduceMotion: { matches: reduced }, replayBtn: {}, logToolbar: {}, more: {}, traceBanner: {},
      historyMessage: {}, eventList: { replaceChildren() {} }, traceCache: {}, activeFetchCtrl: null,
      stopReplay() {}, syncExecutionDeviceNodes() {}, applyNodes() {}, renderTaskPills() {},
      buildOptimisticTrace: () => { throw new Error('static review used incomplete recent events'); },
      fetchAndCacheTrace: (_id, _signal, request) => pending.then(trace => context.cacheTaskTrace(request, trace)),
      renderTrace: trace => rendered.push(trace),
      playTaskFlow: () => { throw new Error('unexpected autoplay'); }
    });
    context.selectTask('selected', !reduced, true);
    assert.equal(context.replayBtn.disabled, true);
    assert.equal(context.historyMessage.hidden, false);
    assert.deepEqual(rendered, []);
    const trace = { task: { id: 'selected' }, events: [] };
    resolveTrace(trace);
    await pending;
    await Promise.resolve();
    assert.deepEqual(rendered, [trace]);
  }
});

test('assigned gateway remains visible without inventing a call when checkout fails', () => {
  const context = routing();
  const passport = { node_id: 'LINUX-NODE', model_group: 'group/coding-fast' };
  const events = [
    { ts: 1, layer: 'protocol', module: 'passport-p', event: 'activated' },
    { ts: 2, layer: 'execution', module: 'LINUX-NODE', event: 'error' },
    { ts: 3, layer: 'core', module: 'mailbox-inbox', event: 'completed' }
  ];
  const task = { status: 'failed' };
  const used = context.buildTaskUsedSet(events, task, passport);
  assert.equal(used['group/coding-fast'], true);
  assert.equal(used['local-node-LINUX-NODE'], true);
  const edges = context.buildFlowEdgesFromEvents(events, task, passport);
  assert.ok(edges.every(edge => edge.from !== 'group/coding-fast' && edge.to !== 'group/coding-fast'));
  assert.equal(context.resolveEventNodeId({ layer: 'gateway', payload: { model: 'provider/actual-model' } }, task, passport), 'group/coding-fast');
});

test('historical late execution and protocol receipts replay before delivery without rewriting logs', () => {
  const context = routing();
  for (const node of ['WIN-WORK', 'LINUX-NODE']) {
    for (const completion of ['completed', 'error']) {
      const events = [
        { ts: 1, layer: 'protocol', module: 'passport-p', event: 'activated' },
        { ts: 2, layer: 'gateway', payload: { model_group: 'group/coding-fast' } },
        { ts: 3, layer: 'core', module: 'memory', event: 'completed' },
        { ts: 4, layer: 'core', module: 'mailbox-inbox', event: 'completed' },
        { ts: 5, layer: 'protocol', module: 'passport-p', event: 'completed' },
        { ts: 6, layer: 'execution', module: node, event: completion }
      ];
      const original = JSON.stringify(events);
      const ordered = context.orderTaskFlowEvents(events);
      assert.equal(ordered.at(-1).module, 'mailbox-inbox');
      assert.ok(ordered.findIndex(event => event.layer === 'execution') < ordered.findIndex(event => event.module === 'memory'));
      const edges = context.buildFlowEdgesFromEvents(events, { status: 'done' }, { node_id: node });
      assert.ok(edges.some(edge => edge.to === `local-node-${node}`));
      assert.equal(edges.at(-1).to, 'mailbox-inbox');
      assert.ok(!edges.some(edge => edge.from === 'mailbox-inbox'));
      assert.equal(JSON.stringify(events), original);
      assert.deepEqual(Array.from(context.orderTaskFlowEvents(ordered)), Array.from(ordered));
    }
  }
});

test('a historical cloud execution error belongs before delivery and never creates an inbox-to-persona loop', () => {
  const context = routing();
  const task = { id: 'legacy-failure', status: 'failed', target_node: 'cloud' };
  const passport = { id: 'legacy-passport', node_id: 'cloud', engine: 'cloud-light', model_group: 'group/coding-fast' };
  const events = [
    { ts: 1, layer: 'core', module: 'persona', event: 'activated' },
    { ts: 2, layer: 'protocol', module: 'cloud-light', event: 'activated' },
    { ts: 3, layer: 'gateway', event: 'completed', payload: { model_group: 'group/coding-fast' } },
    { ts: 4, layer: 'delivery', module: 'mailbox-inbox', event: 'completed' },
    { ts: 5, layer: 'core', module: 'light-worker', event: 'error', status: 'error' }
  ];
  const original = JSON.stringify(events);
  assert.equal(context.resolveEventNodeId(events.at(-1), task, passport), 'cloud-worker');
  const ordered = context.orderTaskFlowEvents(events);
  assert.equal(ordered.at(-1).module, 'mailbox-inbox');
  assert.equal(ordered.at(-2).module, 'light-worker');
  const edges = Array.from(context.buildFlowEdgesFromEvents(events, task, passport));
  assert.ok(edges.some(edge => edge.from === 'group/coding-fast' && edge.to === 'cloud-worker' && edge.state === 'error'));
  assert.ok(edges.some(edge => edge.from === 'cloud-worker' && edge.to === 'mailbox-inbox'));
  assert.ok(!edges.some(edge => edge.from === 'mailbox-inbox' || edge.to === 'persona'));
  assert.equal(JSON.stringify(events), original);
});

test('historical receipt ordering stays within each passport attempt', () => {
  const context = routing();
  const events = [
    { ts: 1, passport_id: 'first', layer: 'gateway', event: 'completed' },
    { ts: 2, passport_id: 'first', layer: 'delivery', module: 'mailbox-inbox', event: 'completed' },
    { ts: 3, passport_id: 'first', layer: 'core', module: 'light-worker', event: 'error', status: 'error' },
    { ts: 3.5, passport_id: null, layer: 'core', module: 'scheduler', event: 'activated' },
    { ts: 4, passport_id: 'second', layer: 'core', module: 'persona', event: 'activated' },
    { ts: 5, passport_id: 'second', layer: 'gateway', event: 'completed' },
    { ts: 6, passport_id: 'second', layer: 'delivery', module: 'mailbox-inbox', event: 'completed' },
    { ts: 7, passport_id: 'second', layer: 'execution', module: 'cloud-worker', event: 'completed' }
  ];
  const original = JSON.stringify(events);
  const ordered = Array.from(context.orderTaskFlowEvents(events));
  assert.deepEqual(ordered.map(event => event.ts), [1, 3, 2, 3.5, 4, 5, 7, 6]);
  assert.deepEqual(Array.from(context.orderTaskFlowEvents(ordered)), ordered);
  assert.equal(JSON.stringify(events), original);
  const edges = Array.from(context.buildFlowEdgesFromEvents(events, { status: 'done' }, { node_id: 'cloud', model_group: 'group/coding-fast' }));
  assert.ok(edges.every(edge => edge.from !== 'mailbox-inbox'));
});
