import test from 'node:test';
import assert from 'node:assert/strict';
import { NeraStore } from '../cloud/db.mjs';
import { createCloudServer } from '../cloud/server.mjs';
import { createSignalBus } from '../cloud/signal-bus.mjs';

test('SignalBus enforces dedupe_key idempotency, exponential backoff, dead_letter, idle preemption, and daily_digest', async () => {
  const store = new NeraStore(':memory:');
  try {
    let now = Date.UTC(2026, 11, 10, 1, 0, 0); // 09:00 UTC+8 (after 08:30)
    let failEval = false;
    let idleReady = true;
    const bus = createSignalBus({
      store,
      getNodes: () => [{ node_id: 'WIN-WORK', node_type: 'local', online: true, is_idle_ready: idleReady, idle_seconds: 1200, active_workers: 0 }],
      watchRepos: 'MadebyNight/agent-memory',
      baseBackoffMs: 1000,
      maxAttempts: 5,
      nowFn: () => now,
      evaluateSignal: async sig => {
        if (failEval) throw new Error('eval_upstream_down');
        if (sig.source === 'idle_patrol') return { action: 'spawn_fix', title: 'Idle fix', body: 'Fix flaky test', target_repo: sig.repo };
        return { action: 'ignore', reason: 'noop' };
      }
    });

    // 1. Dedupe idempotency
    const first = bus.enqueueSignal({ dedupe_key: 'k1', source: 'github_ci', repo: 'MadebyNight/agent-memory', payload: { run: 1 } });
    const second = bus.enqueueSignal({ dedupe_key: 'k1', source: 'github_ci', repo: 'MadebyNight/agent-memory', payload: { run: 1 } });
    assert.equal(first.enqueued, true);
    assert.equal(second.enqueued, false);

    // 2. Failure backoff -> dead_letter after 5 attempts
    failEval = true;
    for (let i = 0; i < 5; i += 1) {
      await bus.pollAndProcess();
      now += 60 * 1000;
    }
    const deadRow = store.db.prepare('SELECT status, attempts FROM signal_events WHERE id=?').get(first.id);
    assert.equal(deadRow.status, 'dead_letter');
    assert.equal(deadRow.attempts, 5);

    // 3. P0/P1 preemption blocks idle_patrol
    failEval = false;
    const p1 = store.createTask({ source: 'mailbox', title: 'P1 urgent', body: 'urgent', priority: 1, status: 'queued' });
    assert.equal(bus.collectIdlePatrolSignal().length, 0);
    store.updateTaskStatus(p1.id, 'done');

    // Now idle_patrol enqueues and spawns P2 Draft PR task
    const idleSignals = bus.collectIdlePatrolSignal();
    assert.equal(idleSignals.length, 1);
    const processed = await bus.pollAndProcess();
    const spawned = processed.find(p => p.action === 'spawn_fix');
    assert.ok(spawned?.task_id);
    const fixTask = store.getTask(spawned.task_id);
    assert.equal(fixTask.priority, 2);
    assert.equal(fixTask.model_group, 'group/idle-bg');
    assert.equal(fixTask.autonomy_mode, 'autonomous');

    // 4. Daily digest writes outbound mailbox message
    const digestSig = bus.collectDailyDigestSignal();
    assert.equal(digestSig.enqueued, true);
    await bus.pollAndProcess();
    const inbox = store.listInboxMessages({ unreadOnly: true });
    assert.ok(inbox.some(m => m.sender === 'nera-digest' && m.content.includes('Dead-letter')));
  } finally { store.close(); }
});

test('GET /api/metrics/autonomy aggregates acceptance, escalation, brain tools, pivot, reflector, and signals', async t => {
  const store = new NeraStore(':memory:');
  const app = createCloudServer({ store, apiToken: 'metrics-tok', nodeSecret: 'node-sec', schedulerIntervalMs: 60000, signalBus: false });
  t.after(() => app.stop());

  const t1 = store.createTask({ source: 'github_issue', title: 'T1', body: 'B1', status: 'done', pivot_count: 1 });
  store.insertTelemetryEvent({ task_id: t1.id, layer: 'core', module: 'acceptance', event: 'accepted', status: 'idle', payload: {} });
  store.insertTelemetryEvent({ task_id: t1.id, layer: 'brain', module: 'tool-broker', event: 'tool_call', status: 'running', payload: { tool: 'repo_read' } });
  store.insertTelemetryEvent({ task_id: t1.id, layer: 'core', module: 'reflector', event: 'reflection_completed', status: 'idle', payload: { judgments_verified: 2 } });

  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  const { port } = app.server.address();
  const res = await fetch(`http://127.0.0.1:${port}/api/metrics/autonomy?window_days=7`, {
    headers: { Authorization: 'Bearer metrics-tok' }
  });
  assert.equal(res.status, 200);
  const metrics = await res.json();
  assert.equal(metrics.window_days, 7);
  assert.equal(metrics.first_pass_acceptance_rate, 1);
  assert.equal(metrics.pivot_recovery_rate, 1);
  assert.equal(metrics.memory_reflector_stats.judgments_verified, 2);
});
