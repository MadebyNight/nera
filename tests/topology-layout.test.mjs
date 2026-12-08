import test from 'node:test';
import assert from 'node:assert/strict';
import { layoutTaskNodes } from '../cloud/topology-layout.mjs';

function route(sequence) {
  const counts = new Map();
  for (let i = 1; i < sequence.length; i++) {
    if (sequence[i] === sequence[i - 1]) continue;
    const key = JSON.stringify([sequence[i - 1], sequence[i]]);
    counts.set(key, (counts.get(key) || 0) + 1);
  }
  return {
    ids: [...new Set(sequence)],
    edges: [...counts].map(([key, count]) => {
      const [from, to] = JSON.parse(key);
      return { from, to, count };
    })
  };
}

// These node visits are the two captured production diagnostics. They retain their
// real repeated tool/model handoffs without shipping any task content or identifiers.
const cloud = route([
  'mcp-ingress',
  'scheduler',
  'persona',
  'cloud-light',
  'skills',
  'persona',
  'group/nera-brain',
  'persona',
  'cloud-light',
  'cloud-worker',
  'mailbox-inbox'
]);
const linux = route([
  'mcp-ingress',
  'scheduler',
  'skills',
  'passport-p',
  'group/coding-fast',
  'local-node-LINUX',
  'group/coding-fast',
  'local-node-LINUX',
  'passport-p',
  'memory',
  'mailbox-inbox'
]);
function coords(layout) {
  return new Map(layout.rows.map((s) => [s.id, { x: (s.track - 1) / 2, y: s.row - 1 }]));
}
function distance(a, b) {
  return Math.abs(a.x - b.x) + Math.abs(a.y - b.y);
}
function checkSlots(layout, ids) {
  assert.deepEqual(
    layout.rows.map((s) => s.id),
    ids
  );
  assert.equal(new Set(layout.rows.map((s) => s.track + ':' + s.row)).size, ids.length);
  assert.ok(
    layout.rows.every(
      (s) =>
        Number.isInteger(s.row) &&
        s.row >= 1 &&
        s.row <= layout.rowCount &&
        s.track >= 1 &&
        s.track < 2 * layout.columns &&
        s.track % 2 === 1
    )
  );
}

test('a simple three- or four-card path reads left to right on a single row', () => {
  assert.deepEqual(layoutTaskNodes([], [], 760), { columns: 1, rowCount: 0, rows: [] });
  for (const sequence of [
    ['ingress', 'work', 'inbox'],
    ['ingress', 'audit', 'work', 'inbox']
  ]) {
    const { ids, edges } = route(sequence);
    const r = layoutTaskNodes(ids, edges, 760);
    checkSlots(r, ids);
    assert.equal(r.columns, ids.length);
    assert.equal(r.rowCount, 1);
    assert.deepEqual(
      r.rows.map((s) => s.track),
      ids.map((_, i) => 2 * i + 1)
    );
  }
});

test('the desktop pool anchors real outcomes at the far side and keeps feedback pairs adjacent', () => {
  for (const [graph, feedback] of [
    [cloud, ['persona', 'group/nera-brain']],
    [linux, ['group/coding-fast', 'local-node-LINUX']]
  ]) {
    for (const width of [760, 980, 1440]) {
      const layout = layoutTaskNodes(graph.ids, graph.edges, width),
        points = coords(layout);
      checkSlots(layout, graph.ids);
      assert.equal(layout.columns, 4);
      assert.ok(layout.rowCount <= 4);
      assert.equal(points.get(graph.ids[0]).x, 0);
      assert.equal(points.get('mailbox-inbox').x, 3);
      assert.equal(distance(points.get(feedback[0]), points.get(feedback[1])), 1);
      assert.ok(
        layout.columns * layout.rowCount > graph.ids.length,
        'leave passages in feedback-rich diagrams'
      );
      for (const { from, to } of graph.edges) {
        if (graph.ids.indexOf(from) < graph.ids.indexOf(to))
          assert.ok(points.get(from).x <= points.get(to).x, from + ' -> ' + to);
      }
    }
  }
});

test('edge evidence, rather than fixed slots or counts alone, determines the positions of branches', () => {
  const ids = ['ingress', 'planner', 'router', 'alpha', 'beta', 'gamma', 'worker', 'inbox'];
  const parallel = [
    ['ingress', 'planner'],
    ['planner', 'router'],
    ['router', 'alpha'],
    ['router', 'beta'],
    ['router', 'gamma'],
    ['alpha', 'worker'],
    ['beta', 'worker'],
    ['gamma', 'worker'],
    ['worker', 'inbox']
  ].map(([from, to]) => ({ from, to, count: 1 }));
  const branch = layoutTaskNodes(ids, parallel, 1024);
  const chain = layoutTaskNodes(ids, route(ids).edges, 1024);
  checkSlots(branch, ids);
  assert.notDeepEqual(branch.rows, chain.rows);
  assert.deepEqual(branch, layoutTaskNodes(ids, [...parallel].reverse(), 1024));
  const p = coords(branch);
  const occupied = [...p.values()];
  for (const { from, to } of parallel) {
    const a = p.get(from),
      b = p.get(to);
    assert.ok(
      !occupied.some(
        (c) =>
          c !== a &&
          c !== b &&
          (b.x - a.x) * (c.y - a.y) === (b.y - a.y) * (c.x - a.x) &&
          (c.x - a.x) * (c.x - b.x) + (c.y - a.y) * (c.y - b.y) < 0
      ),
      'card center blocks ' + from + ' > ' + to
    );
  }
  assert.deepEqual(
    layoutTaskNodes(ids, [...parallel, { from: 'never-seen', to: 'inbox', count: 20 }], 1024),
    branch
  );
});

test('phones follow the observed order down the page, larger panels add columns, and larger graphs grow vertically', () => {
  const phone = layoutTaskNodes(linux.ids, linux.edges, 390);
  assert.equal(phone.columns, 1);
  assert.equal(phone.rowCount, linux.ids.length);
  assert.deepEqual(
    phone.rows.map((r) => r.row),
    linux.ids.map((_, i) => i + 1)
  );
  const largePhone = layoutTaskNodes(cloud.ids, cloud.edges, 500),
    pt = coords(largePhone);
  assert.equal(largePhone.columns, 2);
  assert.equal(pt.get('mcp-ingress').y, 0);
  assert.equal(pt.get('mailbox-inbox').y, largePhone.rowCount - 1);
  assert.equal(layoutTaskNodes(cloud.ids, cloud.edges, 700).columns, 3);
  for (const n of [16, 17, 40, 400]) {
    const ids = ['ingress', ...Array.from({ length: n - 2 }, (_, i) => 'step-' + i), 'inbox'];
    const g = route(ids),
      layout = layoutTaskNodes(ids, g.edges, 1600),
      p = coords(layout);
    checkSlots(layout, ids);
    assert.equal(layout.columns, 4);
    assert.ok(layout.rowCount >= Math.ceil(n / 4));
    if (n > 16) assert.ok(layout.rowCount > 4);
    assert.equal(p.get('ingress').x, 0);
    assert.equal(p.get('inbox').x, 3);
  }
});
