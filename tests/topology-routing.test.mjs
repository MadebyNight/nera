import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { routeTaskEdges } from '../cloud/topology-routing.mjs';

const card = (id, x, y, width = 76, height = 42) => ({ id, x, y, width, height });
const edge = (from, to) => ({ from, to });
function geometry(path) {
  const parts = path.match(/[MLQ]|-?\d+(?:\.\d+)?/g);
  const samples = [],
    anchors = [];
  let x = 0,
    y = 0,
    i = 0;
  while (i < parts.length) {
    const operation = parts[i++],
      px = x,
      py = y;
    if (operation === 'M') {
      x = Number(parts[i++]);
      y = Number(parts[i++]);
      samples.push([x, y]);
      anchors.push([x, y]);
      continue;
    }
    let cx, cy;
    if (operation === 'Q') {
      cx = Number(parts[i++]);
      cy = Number(parts[i++]);
    } else assert.equal(operation, 'L');
    x = Number(parts[i++]);
    y = Number(parts[i++]);
    const steps = Math.ceil((Math.abs(x - px) + Math.abs(y - py)) / 0.4) || 1;
    for (let j = 1; j <= steps; j++) {
      const t = j / steps,
        u = 1 - t;
      samples.push(
        operation === 'Q'
          ? [u * u * px + 2 * u * t * cx + t * t * x, u * u * py + 2 * u * t * cy + t * t * y]
          : [u * px + t * x, u * py + t * y]
      );
    }
    anchors.push([x, y]);
  }
  return { samples, start: samples[0], end: samples.at(-1), anchors };
}
function verify(rects, edges, bounds, paths) {
  const byId = new Map(rects.map((r) => [r.id, r]));
  assert.equal(paths.size, edges.length);
  const clearance = (p, r) =>
    Math.hypot(Math.max(r.x - p[0], 0, p[0] - r.x - r.width), Math.max(r.y - p[1], 0, p[1] - r.y - r.height));
  for (const e of edges) {
    const key = e.from + '->' + e.to;
    const d = paths.get(key);
    assert.ok(d, key);
    const { samples, start, end } = geometry(d);
    assert.ok(Math.abs(clearance(start, byId.get(e.from)) - 2) < 0.02, key + ' source');
    assert.ok(Math.abs(clearance(end, byId.get(e.to)) - 8.5) < 0.02, key + ' marker');
    for (const [x, y] of samples) {
      assert.ok(x >= 0 && y >= 0 && x <= bounds.width && y <= bounds.height, key + ' viewBox');
      for (const r of rects)
        if (x > r.x + 0.001 && x < r.x + r.width - 0.001 && y > r.y + 0.001 && y < r.y + r.height - 0.001)
          assert.fail(key + ' crosses ' + r.id + ' at ' + x + ',' + y);
    }
  }
}

test('aligned neighbors use short straight links, with separate lanes for two directions', () => {
  const boxes = [card('a', 20, 20), card('b', 126, 20)];
  const bounds = { width: 226, height: 90 },
    edges = [edge('a', 'b'), edge('b', 'a')];
  const paths = routeTaskEdges(boxes, edges, bounds);
  verify(boxes, edges, bounds, paths);
  const fwd = geometry(paths.get('a->b')),
    back = geometry(paths.get('b->a'));
  assert.equal(fwd.anchors.length, 2);
  assert.equal(back.anchors.length, 2);
  assert.equal(fwd.start[1], fwd.end[1]);
  assert.equal(back.start[1], back.end[1]);
  assert.ok(Math.abs(fwd.start[1] - back.start[1]) >= 5);
  const vertical = [card('up', 12, 9), card('down', 12, 68)];
  const d = routeTaskEdges(vertical, [edge('up', 'down')], { width: 103, height: 124 }).get('up->down');
  assert.equal(geometry(d).anchors.length, 2);
});

test('cross-row, spanning, return and self links detour through gutters without entering a card', () => {
  const boxes = [
    card('a', 16, 18, 100, 49),
    card('b', 144, 14, 102, 60),
    card('c', 278, 20, 90, 53),
    card('d', 20, 102, 89, 55),
    card('e', 153, 101, 92, 52),
    card('f', 279, 97, 92, 58)
  ];
  const edges = [
    edge('a', 'b'),
    edge('b', 'a'),
    edge('a', 'c'),
    edge('a', 'f'),
    edge('f', 'a'),
    edge('c', 'd'),
    edge('b', 'b'),
    edge('d', 'f')
  ];
  const bounds = { width: 390, height: 174 };
  const paths = routeTaskEdges(boxes, edges, bounds);
  verify(boxes, edges, bounds, paths);
  assert.match(paths.get('a->c'), /Q/);
  assert.match(paths.get('b->b'), /Q/);
  assert.notDeepEqual(geometry(paths.get('a->c')).start, geometry(paths.get('a->f')).start);
  assert.deepEqual([...routeTaskEdges(boxes, [...edges].reverse(), bounds)], [...paths]);
});

test('narrow vertical viewport, hidden transitions and DOM-free stringified browser embedding', () => {
  const boxes = [card('a', 8, 13, 112), card('b', 8, 75, 112), card('c', 8, 137, 112)];
  const edges = [edge('a', 'b'), edge('b', 'c'), edge('a', 'c'), edge('c', 'a')],
    bounds = { width: 128, height: 198 };
  const browser = vm.runInNewContext('(' + routeTaskEdges.toString() + ')');
  const paths = browser(boxes, [...edges, edge('missing', 'c')], bounds);
  verify(boxes, edges, bounds, paths);
  assert.deepEqual(Object.fromEntries(paths), Object.fromEntries(routeTaskEdges(boxes, edges, bounds)));
  assert.equal(routeTaskEdges(boxes, edges, { width: 0, height: 0 }).size, 0);
});

test('25 uneven cards keep fork, wrap and return edges within a single viewBox on resize', () => {
  for (const columns of [3, 5]) {
    const boxes = Array.from({ length: 25 }, (_, i) =>
      card(
        'n' + i,
        15 + (i % columns) * 124 + (i % 3) * 1.25,
        14 + Math.floor(i / columns) * 76 + (i % 2) * 2.25,
        87 + (i % 4),
        39 + (i % 5)
      )
    );
    const edges = Array.from({ length: 24 }, (_, i) => edge('n' + i, 'n' + (i + 1)));
    for (let i = 0; i < 20; i += 4) edges.push(edge('n' + i, 'n' + (i + 4)), edge('n' + (i + 4), 'n' + i));
    const bounds = { width: columns * 124 + 12, height: Math.ceil(25 / columns) * 76 + 8 };
    verify(boxes, edges, bounds, routeTaskEdges(boxes, edges, bounds));
  }
});

// Measure shown orthogonal runs, including the receiver's marker from the SVG endpoint
// to the card. Perpendicular crossings do not count as shared track.
function trackMetrics(paths) {
  const segments = [];
  for (const [key, d] of paths) {
    const tokens = d.match(/[MLQ]|-?\d+(?:\.\d+)?/g);
    let x = 0,
      y = 0,
      i = 0,
      lastX = 0,
      lastY = 0;
    const register = (a, b, c, e) => {
      if (a === c && b === e) return;
      const horizontal = b === e;
      assert.ok(horizontal || a === c);
      segments.push({
        key,
        horizontal,
        axis: horizontal ? b : a,
        lo: Math.min(horizontal ? a : b, horizontal ? c : e),
        hi: Math.max(horizontal ? a : b, horizontal ? c : e)
      });
      lastX = Math.sign(c - a);
      lastY = Math.sign(e - b);
    };
    while (i < tokens.length) {
      const op = tokens[i++],
        a = x,
        b = y;
      if (op === 'Q') {
        const cx = Number(tokens[i++]),
          cy = Number(tokens[i++]);
        x = Number(tokens[i++]);
        y = Number(tokens[i++]);
        lastX = Math.sign(x - cx);
        lastY = Math.sign(y - cy);
      } else {
        x = Number(tokens[i++]);
        y = Number(tokens[i++]);
        if (op === 'L') register(a, b, x, y);
      }
    }
    register(x, y, x + lastX * 8.5, y + lastY * 8.5);
  }
  let shared = 0,
    minimum = Infinity,
    crossings = 0;
  for (let i = 0; i < segments.length; i++) {
    const a = segments[i];
    for (let j = i + 1; j < segments.length; j++) {
      const b = segments[j];
      if (a.key === b.key) continue;
      if (a.horizontal !== b.horizontal) {
        const [h, v] = a.horizontal ? [a, b] : [b, a];
        if (h.lo < v.axis && v.axis < h.hi && v.lo < h.axis && h.axis < v.hi) crossings++;
        continue;
      }
      const overlap = Math.min(a.hi, b.hi) - Math.max(a.lo, b.lo);
      if (overlap <= 0.001) continue;
      const distance = Math.abs(a.axis - b.axis);
      if (distance < 0.001) shared += overlap;
      minimum = Math.min(minimum, distance);
    }
  }
  return { shared, minimum, crossings };
}

test('observed cloud and Linux traces, and the loop/error replay, keep independent marker lanes', () => {
  // Trace IDs mbx_66f0c116-883 and mbx_63549b1f-e66; the third sequence replays the
  // duplicate model/tool transitions from mbx_qa-loop-error. slot pairs are (column, row).
  const fixtures = [
    {
      ids: [
        'mcp-ingress',
        'scheduler',
        'persona',
        'cloud-light',
        'skills',
        'group/nera-brain',
        'cloud-worker',
        'mailbox-inbox'
      ],
      hops: [0, 1, 2, 3, 4, 2, 5, 2, 3, 6, 7],
      slots: [
        [0, 0],
        [1, 0],
        [1, 1],
        [2, 1],
        [2, 2],
        [1, 2],
        [3, 1],
        [3, 2]
      ]
    },
    {
      ids: [
        'mcp-ingress',
        'scheduler',
        'skills',
        'passport-p',
        'group/coding-fast',
        'local-node-LINUX-NODE',
        'memory',
        'mailbox-inbox'
      ],
      hops: [0, 1, 2, 3, 4, 5, 4, 5, 3, 6, 7],
      slots: [
        [0, 0],
        [1, 0],
        [1, 1],
        [1, 2],
        [1, 3],
        [2, 3],
        [3, 2],
        [3, 3]
      ]
    },
    {
      ids: [
        'mcp-ingress',
        'scheduler',
        'passport-p',
        'group/coding-heavy',
        'local-node-WIN-WORK',
        'memory',
        'mailbox-inbox'
      ],
      hops: [0, 1, 2, 3, 4, 3, 4, 3, 4, 5, 6],
      slots: [
        [0, 0],
        [1, 0],
        [1, 1],
        [2, 1],
        [2, 2],
        [3, 2],
        [3, 1]
      ]
    }
  ];
  for (const { ids, hops, slots } of fixtures) {
    const observed = new Map();
    for (let i = 1; i < hops.length; i++) {
      const from = ids[hops[i - 1]],
        to = ids[hops[i]],
        key = from + '->' + to;
      if (!observed.has(key)) observed.set(key, { from, to, count: 0 });
      observed.get(key).count++;
    }
    const edges = [...observed.values()];
    const pool = slots.map(([col, row], i) => card(ids[i], 32 + col * 248, 44 + row * 126, 200, 70));
    const narrow = ids.map((id, i) => card(id, 32, 28 + i * 104, 175, 62));
    const twoCols = ids.map((id, i) =>
      card(
        id,
        15 + (Math.floor(i / 2) % 2 ? 1 - (i % 2) : i % 2) * 182,
        41 + Math.floor(i / 2) * 116,
        162,
        78
      )
    );
    for (const [rects, bounds] of [
      [pool, { width: 1056, height: 554 }],
      [narrow, { width: 240, height: 104 * ids.length + 56 }],
      [twoCols, { width: 374, height: 540 }]
    ]) {
      const paths = routeTaskEdges(rects, edges, bounds);
      verify(rects, edges, bounds, paths);
      const metrics = trackMetrics(paths);
      assert.equal(metrics.shared, 0, ids[2] + ' shared length');
      assert.ok(metrics.minimum >= 9.99, ids[2] + ' closest tracks ' + metrics.minimum);
      // Crossings remain a separate, visible intersection where the loop cannot remain planar.
      if (rects === pool) assert.ok(metrics.crossings <= 2, ids[2] + ' crossings: ' + metrics.crossings);
    }
  }
});
test('the exact 390px and 320px cloud frames use opposite gutters for interleaved spans without a long detour', () => {
  const ids = [
    'mcp-ingress',
    'scheduler',
    'persona',
    'cloud-light',
    'skills',
    'group/nera-brain',
    'cloud-worker',
    'mailbox-inbox'
  ];
  const pairs = [
    [0, 1],
    [1, 2],
    [2, 3],
    [3, 4],
    [4, 2],
    [2, 5],
    [5, 2],
    [3, 6],
    [6, 7]
  ];
  const edges = pairs.map(([a, b]) => ({ ...edge(ids[a], ids[b]), count: a === 2 && b === 3 ? 2 : 1 }));
  for (const width of [374, 304]) {
    const x = (width - 240) / 2,
      bounds = { width, height: 1038 };
    const boxes = ids.map((id, i) => card(id, x, 39 + i * 122, 240, 78));
    const paths = routeTaskEdges(boxes, edges, bounds);
    verify(boxes, edges, bounds, paths);
    const metrics = trackMetrics(paths);
    assert.equal(metrics.crossings, 0);
    assert.equal(metrics.shared, 0);
    assert.ok(metrics.minimum >= 9.99);
    const maxX = (id) => Math.max(...geometry(paths.get(id)).samples.map((p) => p[0]));
    const minX = (id) => Math.min(...geometry(paths.get(id)).samples.map((p) => p[0]));
    const model = 'persona->group/nera-brain',
      worker = 'cloud-light->cloud-worker';
    assert.ok((maxX(model) < x && minX(worker) > x + 240) || (maxX(worker) < x && minX(model) > x + 240));
    let length = 0;
    for (const d of paths.values()) {
      const { samples } = geometry(d);
      for (let i = 1; i < samples.length; i++)
        length += Math.hypot(samples[i][0] - samples[i - 1][0], samples[i][1] - samples[i - 1][1]);
    }
    // The earlier intersecting routes measured ~1530px. Preserve that compact envelope.
    assert.ok(length < 1540, 'combined visible path length ' + length);
  }
});

test('high-degree hub and dense four-by-four mesh preserve distinct tracks and all directions', () => {
  const boxes = Array.from({ length: 16 }, (_, i) =>
    card('n' + i, 30 + (i % 4) * 220, 28 + Math.floor(i / 4) * 130, 145, 69)
  );
  const bounds = { width: 900, height: 550 };
  const hub = boxes.filter((_, i) => i !== 5).flatMap((r) => [edge('n5', r.id), edge(r.id, 'n5')]);
  const dense = boxes.flatMap((r, i) => [5, 7, 8].map((n) => edge(r.id, boxes[(i + n) % 16].id)));
  for (const edges of [hub, dense]) {
    const paths = routeTaskEdges(boxes, edges, bounds);
    verify(boxes, edges, bounds, paths);
    const m = trackMetrics(paths);
    assert.equal(m.shared, 0);
    // These fixtures use 30 opposing spokes or 48 cross-links in a deliberately crowded pool.
    assert.ok(m.minimum >= 3.99, 'tightest available parallel lanes: ' + m.minimum);
  }
});
test('a large folded trace with subpixel card measurements preserves its lanes and precise endpoints', () => {
  const boxes = Array.from({ length: 100 }, (_, i) =>
    card(
      'n' + i,
      22 + (i % 4) * 160 + (i % 21) * 0.032,
      22 + Math.floor(i / 4) * 98 + (i % 11) * 0.052,
      117 + ((i * 7) % 50) * 0.025,
      54 + (i % 22) * 0.033
    )
  );
  const edges = boxes.slice(1).map((r, i) => edge(boxes[i].id, r.id));
  for (let i = 0; i < boxes.length - 8; i += 4)
    edges.push(edge(boxes[i].id, boxes[i + 7].id), edge(boxes[i + 7].id, boxes[i].id));
  const paths = routeTaskEdges(boxes, edges, { width: 680, height: 2482 });
  assert.equal(paths.size, 145);
  verify(
    boxes,
    edges.slice(0, 12),
    { width: 680, height: 2482 },
    new Map(edges.slice(0, 12).map((e) => [e.from + '->' + e.to, paths.get(e.from + '->' + e.to)]))
  );
  const metrics = trackMetrics(paths);
  assert.equal(metrics.shared, 0);
  assert.ok(metrics.minimum >= 9.99);
});
