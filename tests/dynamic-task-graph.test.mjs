import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { NeraStore } from '../cloud/db.mjs';
import { spawnSubtasks, pivotTask, areDependenciesSatisfied, collectUpstreamHandoffs } from '../cloud/task-graph.mjs';
import { createScheduler } from '../cloud/scheduler.mjs';
import { assembleTaskContext } from '../cloud/task-context.mjs';
import { createTaskSettlement } from '../cloud/task-settlement.mjs';

test('schema migration is additive and idempotent on an existing database', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'nera-graph-schema-'));
  const file = path.join(directory, 'state.db');
  try {
    const first = new NeraStore(file);
    const task = first.createTask({ source: 'mailbox', title: 'keep', body: 'keep' });
    first.close();

    const second = new NeraStore(file);
    const columns = new Set(second.db.prepare('PRAGMA table_info(tasks)').all().map(row => row.name));
    for (const name of ['root_task_id', 'parent_task_id', 'graph_depth', 'pivot_count', 'handoff_json', 'preferred_runtime', 'autonomy_mode'])
      assert.ok(columns.has(name), name);
    const passportColumns = new Set(second.db.prepare('PRAGMA table_info(passports)').all().map(row => row.name));
    assert.ok(passportColumns.has('autonomy_mode'));
    assert.ok(passportColumns.has('soft_token_budget'));
    assert.equal(second.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='task_dependencies'").get()?.name, 'task_dependencies');
    assert.equal(second.getTask(task.id).title, 'keep');
    second.close();
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});

test('spawnSubtasks rejects cycles and depth overflow atomically', () => {
  const store = new NeraStore(':memory:');
  try {
    const root = store.createTask({ source: 'mailbox', title: 'root', body: 'root' });
    assert.throws(() => spawnSubtasks(store, root, [{ title: 'a', body: 'a' }], { max_depth: 0 }), /exceeds max_depth/);
    assert.equal(store.db.prepare('SELECT count(*) AS n FROM tasks').get().n, 1);

    assert.throws(() => spawnSubtasks(store, root, [
      { key: 'a', title: 'a', body: 'a', depends_on: ['b'] },
      { key: 'b', title: 'b', body: 'b', depends_on: ['a'] }
    ]), /dependency_cycle/);
    assert.equal(store.db.prepare('SELECT count(*) AS n FROM tasks').get().n, 1);
    assert.equal(store.db.prepare('SELECT count(*) AS n FROM task_dependencies').get().n, 0);
  } finally { store.close(); }
});

test('pivotTask spends the bounded replan budget and then rejects cleanly', () => {
  const store = new NeraStore(':memory:');
  try {
    const root = store.createTask({ source: 'mailbox', title: 'root', body: 'root' });
    assert.equal(pivotTask(store, root, { max_pivots: 2 }).pivot_count, 1);
    assert.equal(pivotTask(store, root, { max_pivots: 2 }).pivot_count, 2);
    let error;
    try { pivotTask(store, root, { max_pivots: 2 }); } catch (caught) { error = caught; }
    assert.equal(error?.code, 'pivot_budget_exhausted');
    assert.equal(store.getTask(root.id).pivot_count, 2);
  } finally { store.close(); }
});

test('scheduler waits for parallel parents and injects their structured handoffs downstream', async () => {
  const store = new NeraStore(':memory:');
  try {
    const root = store.createTask({ source: 'mailbox', title: 'root', body: 'root', target_node: 'local' });
    const [a, b, c] = spawnSubtasks(store, root, [
      { key: 'a', title: 'A', body: 'produce A', target_node: 'local' },
      { key: 'b', title: 'B', body: 'produce B', target_node: 'local' },
      { key: 'c', title: 'C', body: 'consume A and B', target_node: 'local', depends_on: ['a', 'b'] }
    ]);
    // The planning parent is not itself part of this dispatch round.
    store.updateTaskStatus(root.id, 'done');
    assert.equal(areDependenciesSatisfied(store, c.id), false);

    const dispatched = [];
    const scheduler = createScheduler({
      store, lightWorker: { runTask: async () => assert.fail('subtasks should dispatch to the worker node') },
      getNodes: () => [{ node_id: 'local-1', node_type: 'local', online: true, last_seen: Date.now(), max_workers: 6, workspace_modes: ['repository'] }],
      sendToNode: (_node, message) => { dispatched.push(message.passport.task_id); return true; }
    });
    await scheduler.tick();
    assert.ok(dispatched.includes(a.id));
    assert.ok(dispatched.includes(b.id));
    assert.equal(dispatched.includes(c.id), false);

    store.updateTaskStatus(a.id, 'done');
    store.updateTaskStatus(b.id, 'done');
    store.db.prepare('UPDATE tasks SET handoff_json=? WHERE id=?').run(JSON.stringify({ summary: 'A produced the baseline' }), a.id);
    store.db.prepare('UPDATE tasks SET handoff_json=? WHERE id=?').run(JSON.stringify({ summary: 'B produced the fixtures' }), b.id);
    assert.equal(areDependenciesSatisfied(store, c.id), true);
    assert.equal(collectUpstreamHandoffs(store, c.id).length, 2);

    await scheduler.tick();
    assert.ok(dispatched.includes(c.id));
    const prompt = assembleTaskContext(store.getTask(c.id), { store }).text;
    assert.match(prompt, /## Upstream Handoffs/);
    assert.match(prompt, /A produced the baseline/);
    assert.match(prompt, /B produced the fixtures/);
  } finally { store.close(); }
});

test('settlement parses nera-handoff blocks into tasks.handoff_json', async () => {
  const store = new NeraStore(':memory:');
  try {
    const task = store.createTask({ source: 'mailbox', title: 'produce', body: 'produce output', target_node: 'local' });
    const passport = store.createPassport({ task_id: task.id, node_id: 'local-1', engine: 'claude-p',
      model_group: 'group/coding-fast', status: 'active' });
    const settlement = createTaskSettlement({
      store, sendToNode: () => true, emitTelemetry: () => {}, stopped: () => false,
      deliverGithub: async () => {}, memoryDir: os.tmpdir()
    });
    try {
      await settlement.receive(store.getPassport(passport.id), {
        status: 'completed', exit_code: 0,
        accept_report: 'Produced the artifact.\n<!-- nera-handoff {"artifact":"dist/out.js","summary":"ready"} -->'
      });
      assert.equal(store.getTask(task.id).status, 'done');
      assert.deepEqual(JSON.parse(store.getTask(task.id).handoff_json), { artifact: 'dist/out.js', summary: 'ready' });
    } finally { settlement.stop(); }
  } finally { store.close(); }
});

test('pivotTask cancels active subtasks, revokes passports, writes recovery_context, spawns replacements, and enforces max_pivots', () => {
  const store = new NeraStore(':memory:');
  try {
    const root = store.createTask({ source: 'mailbox', title: 'root', body: 'root task', target_node: 'local', status: 'running' });
    const [sub] = spawnSubtasks(store, root, [{ key: 'old', title: 'old path', body: 'try A', status: 'running' }]);
    const pp = store.createPassport({ task_id: sub.id, node_id: 'local-1', engine: 'claude-p', model_group: 'group/coding-fast', status: 'active' });
    const aborted = [];

    const pivoted = pivotTask(store, sub, {
      reason: 'approach A hit dead end',
      instruction: 'switch to approach B',
      newSubtasks: [{ key: 'new', title: 'new path B', body: 'try B' }],
      abortWork: (passport, reason) => aborted.push({ id: passport.id, reason }),
      max_pivots: 1
    });

    assert.equal(store.getTask(sub.id).status, 'cancelled');
    assert.equal(store.getPassport(pp.id).status, 'revoked');
    assert.equal(aborted.length, 1);
    assert.equal(aborted[0].id, pp.id);
    assert.match(store.getTask(sub.id).recovery_context, /approach A hit dead end/);
    assert.match(store.getTask(sub.id).recovery_context, /switch to approach B/);
    assert.equal(pivoted.spawned_subtasks.length, 1);
    const replacement = store.getTask(pivoted.spawned_subtasks[0].id);
    assert.equal(replacement.status, 'queued');
    assert.equal(replacement.next_run_at, 0);
    assert.match(replacement.recovery_context, /switch to approach B/);

    assert.throws(
      () => pivotTask(store, replacement, { reason: 'second', instruction: 'try C', max_pivots: 1 }),
      err => err.code === 'pivot_budget_exhausted'
    );
  } finally { store.close(); }
});

test('extractHandoffBlocks parses both HTML comment and fenced nera-handoff blocks', async () => {
  const { extractHandoffBlocks } = await import('../cloud/task-graph.mjs');
  const htmlText = 'ok\n<!-- nera-handoff {"node":"WIN-WORK","ok":true} -->';
  const fencedText = 'ok\n```nera-handoff\n{"node":"LINUX-NODE","ok":true}\n```\n';
  assert.deepEqual(extractHandoffBlocks(htmlText), [{ node: 'WIN-WORK', ok: true }]);
  assert.deepEqual(extractHandoffBlocks(fencedText), [{ node: 'LINUX-NODE', ok: true }]);
  assert.deepEqual(extractHandoffBlocks(htmlText + '\n' + fencedText), [
    { node: 'WIN-WORK', ok: true },
    { node: 'LINUX-NODE', ok: true }
  ]);
});
