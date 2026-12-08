// Everything inside this function also runs in the browser via Function#toString.
export function routeTaskEdges(rects, edges, bounds) {
  const result = new Map();
  const width = bounds?.width,
    height = bounds?.height;
  if (!Number.isFinite(width) || !Number.isFinite(height) || width < 4 || height < 4) return result;

  const round = (value) => Math.round(value * 100) / 100;
  const clamp = (value, min, max) => Math.max(min, Math.min(max, value));
  const point = (x, y) => ({ x: round(x), y: round(y) });
  const gap = 3,
    rim = 1.5,
    endGap = 8.5,
    bendCost = 12,
    preferredSpacing = 10;
  // Opposite directions are consecutive (d ^ 1), horizontal directions come first.
  const directions = [
    [1, 0],
    [-1, 0],
    [0, 1],
    [0, -1]
  ];
  const cards = new Map();
  for (const r of rects || []) {
    if (
      !r ||
      r.id == null ||
      ![r.x, r.y, r.width, r.height].every(Number.isFinite) ||
      r.width <= 0 ||
      r.height <= 0
    )
      continue;
    cards.set(r.id, {
      id: r.id,
      l: round(r.x),
      r: round(r.x + r.width),
      t: round(r.y),
      b: round(r.y + r.height),
      labelTop: Number.isFinite(r.labelTop) && r.labelTop > 0 ? round(r.labelTop) : 0,
      cx: round(r.x + r.width / 2),
      cy: round(r.y + r.height / 2)
    });
  }
  const nodes = [...cards.values()];
  // Many browser rectangles differ only by a fractional CSS pixel. A shared 1px grid
  // for large traces prevents their nearly identical boundaries from multiplying.
  const compactGrid = nodes.length > 32;
  const lattice = (value) => (compactGrid ? Math.round(value) : round(value));
  const paths = [];
  const incident = new Map();
  const buckets = (node) => {
    if (!incident.has(node.id)) incident.set(node.id, [[], [], [], []]);
    return incident.get(node.id);
  };

  function facing(a, b) {
    const dx = b.cx - a.cx,
      dy = b.cy - a.cy;
    if (a === b) return 0;
    if (a.t < b.b && b.t < a.b && (b.l >= a.r || a.l >= b.r)) return dx >= 0 ? 0 : 1;
    if (a.l < b.r && b.l < a.r && (b.t >= a.b || a.t >= b.b)) return dy >= 0 ? 2 : 3;
    return Math.abs(dx) / Math.max(1, (a.r - a.l + b.r - b.l) / 2) >
      Math.abs(dy) / Math.max(1, (a.b - a.t + b.b - b.t) / 2)
      ? dx >= 0
        ? 0
        : 1
      : dy >= 0
        ? 2
        : 3;
  }

  for (const edge of edges || []) {
    const a = cards.get(edge?.from),
      b = cards.get(edge?.to);
    if (!a || !b) continue;
    const link = { a, b, key: String(edge.from) + '->' + edge.to };
    link.start = { node: a, other: b, side: facing(a, b), link, start: true, offset: 0 };
    link.end = { node: b, other: a, side: a === b ? 3 : facing(b, a), link, start: false, offset: 0 };
    buckets(a)[link.start.side].push(link.start);
    buckets(b)[link.end.side].push(link.end);
    paths.push(link);
  }
  if (!paths.length) return result;

  for (const sides of incident.values()) {
    for (const list of sides) {
      if (list.length < 2) continue;
      const first = list[0];
      const horizontal = first.side < 2;
      const span = horizontal ? first.node.b - first.node.t : first.node.r - first.node.l;
      const step = Math.min(preferredSpacing, Math.max(0, span - 12) / (list.length - 1));
      list.sort(
        (a, b) =>
          (horizontal ? a.other.cy - b.other.cy : a.other.cx - b.other.cx) ||
          a.link.key.localeCompare(b.link.key)
      );
      list.forEach((entry, i) => {
        entry.offset = (i - (list.length - 1) / 2) * step;
      });
    }
  }

  const xs = new Set(),
    ys = new Set();
  function axisValue(set, value, limit) {
    value = lattice(value);
    if (value >= rim && value <= limit - rim) set.add(value);
  }
  function axes(p) {
    axisValue(xs, p.x, width);
    axisValue(ys, p.y, height);
  }
  function inside(p) {
    return p.x >= rim && p.x <= width - rim && p.y >= rim && p.y <= height - rim;
  }
  function segmentClear(p, q, padding = 0) {
    const horizontal = p.y === q.y;
    return !nodes.some((n) =>
      horizontal
        ? p.y > n.t - padding &&
          p.y < n.b + padding &&
          Math.min(p.x, q.x) < n.r + padding &&
          Math.max(p.x, q.x) > n.l - padding
        : p.x > n.l - padding &&
          p.x < n.r + padding &&
          Math.min(p.y, q.y) < n.b + padding &&
          Math.max(p.y, q.y) > n.t - padding
    );
  }
  axes(point(rim, rim));
  axes(point(width - rim, height - rim));
  for (const n of nodes) {
    const topClear = Math.max(gap, n.labelTop);
    for (const spacing of [gap, gap + preferredSpacing, gap + 2 * preferredSpacing]) {
      axisValue(xs, n.l - spacing, width);
      axisValue(xs, n.r + spacing, width);
      axisValue(ys, n.t - spacing, height);
      axisValue(ys, n.b + spacing, height);
    }
    if (topClear > gap) {
      axisValue(ys, n.t - topClear - gap, height);
      axisValue(ys, n.t - topClear - preferredSpacing, height);
    }
  }
  // Add empty corridor centerlines between non-overlapping column/row intervals
  if (!compactGrid) {
    const addMid = (set, value, limit) => {
      const m = lattice(value);
      if (m < rim || m > limit - rim) return;
      for (const existing of set) if (Math.abs(existing - m) < preferredSpacing) return;
      set.add(m);
    };
    const sortedL = [...new Set(nodes.map((n) => n.l))].sort((a, b) => a - b);
    const sortedR = [...new Set(nodes.map((n) => n.r))].sort((a, b) => a - b);
    for (const rEdge of sortedR) {
      const nextL = sortedL.find((lEdge) => lEdge > rEdge + 24);
      if (nextL !== undefined) addMid(xs, (rEdge + nextL) / 2, width);
    }
    const sortedT = [...new Set(nodes.map((n) => n.t - Math.max(0, n.labelTop)))].sort((a, b) => a - b);
    const sortedB = [...new Set(nodes.map((n) => n.b))].sort((a, b) => a - b);
    for (const bEdge of sortedB) {
      const nextT = sortedT.find((tEdge) => tEdge > bEdge + 24);
      if (nextT !== undefined) addMid(ys, (bEdge + nextT) / 2, height);
    }
  }

  function port(entry, side, tangent) {
    const n = entry.node,
      [dx, dy] = directions[side];
    const horizontal = side < 2;
    const low = horizontal ? n.t : n.l,
      high = horizontal ? n.b : n.r;
    const inset = Math.min(5, (high - low) / 3);
    const center = horizontal ? n.cy : n.cx;
    const at = lattice(
      tangent ?? clamp(center + (side === entry.side ? entry.offset : 0), low + inset, high - inset)
    );
    const face = point(horizontal ? (dx > 0 ? n.r : n.l) : at, horizontal ? at : dy > 0 ? n.b : n.t);
    const gapToFace = entry.start ? 2 : endGap;
    const tip = point(face.x + dx * gapToFace, face.y + dy * gapToFace);
    const clearanceToRim =
      dx > 0 ? width - rim - tip.x : dx < 0 ? tip.x - rim : dy > 0 ? height - rim - tip.y : tip.y - rim;
    const stub = clamp(clearanceToRim, 0, 4);
    const anchor = point(lattice(tip.x + dx * stub), lattice(tip.y + dy * stub));
    return { dir: side, tip, anchor, face };
  }

  function straight(link) {
    const { a, b, start, end } = link;
    if (a === b || start.side !== (end.side ^ 1)) return null;
    const d = start.side,
      horizontal = d < 2;
    const lo = Math.max(horizontal ? a.t : a.l, horizontal ? b.t : b.l);
    const hi = Math.min(horizontal ? a.b : a.r, horizontal ? b.b : b.r);
    if (hi - lo < 4) return null;
    const inset = Math.min(5, (hi - lo) / 3);
    const mid = horizontal ? (a.cy + b.cy) / 2 : (a.cx + b.cx) / 2;
    const tangent = lattice(clamp(mid + (start.offset + end.offset) / 2, lo + inset, hi - inset));
    const s = port(start, d, tangent).tip,
      t = port(end, d ^ 1, tangent).tip;
    const [dx, dy] = directions[d];
    if ((t.x - s.x) * dx + (t.y - s.y) * dy <= 0 || !inside(s) || !inside(t) || !segmentClear(s, t, 1))
      return null;
    return [s, t];
  }

  for (const link of paths) {
    link.direct = straight(link);
    if (link.direct) {
      link.direct.forEach(axes);
      axes(point(link.end.node.l, link.end.node.t));
      axes(point(link.end.node.r, link.end.node.b));
    }
    for (const endpoint of [link.start, link.end]) {
      endpoint.options = [];
      for (let side = 0; side < 4; side++) {
        const base = port(endpoint, side);
        const offset = side < 2 ? base.face.y : base.face.x;
        const low = side < 2 ? endpoint.node.t : endpoint.node.l,
          high = side < 2 ? endpoint.node.b : endpoint.node.r;
        const portOffsets = new Set([offset]);
        for (const shift of [-1, 1]) {
          const tangent = round(offset + shift * preferredSpacing);
          if (tangent >= low + 5 && tangent <= high - 5) portOffsets.add(tangent);
        }
        for (const tangent of portOffsets) {
          const candidate = port(endpoint, side, tangent);
          candidate.bias = Math.abs(tangent - offset) * 0.4 + (side === endpoint.side ? 0 : 6);
          if (
            !inside(candidate.anchor) ||
            !inside(candidate.tip) ||
            !segmentClear(candidate.face, candidate.anchor)
          )
            continue;
          axes(candidate.anchor);
          axes(candidate.tip);
          axes(candidate.face);
          endpoint.options.push(candidate);
        }
      }
    }
  }

  // On one column two interleaved vertical spans cannot share a side without crossing.
  // Solve that small two-page assignment before choosing tracks. Route nested spans on
  // inside tracks first, including opposite edges over the same span.
  function singleColumnSpans() {
    const column = [...nodes].sort((a, b) => a.t - b.t);
    if (
      column.length > 32 ||
      column.some((n, i) => i && (Math.abs(n.cx - column[0].cx) > 1 || n.t <= column[i - 1].b))
    )
      return [];
    const rank = new Map(column.map((n, i) => [n.id, i]));
    const spans = paths
      .filter((p) => p.a !== p.b && Math.abs(rank.get(p.a.id) - rank.get(p.b.id)) > 1)
      .map((link) => ({
        link,
        lo: Math.min(rank.get(link.a.id), rank.get(link.b.id)),
        hi: Math.max(rank.get(link.a.id), rank.get(link.b.id)),
        neighbors: [],
        color: -1
      }));
    if (spans.length > 40 || spans.length < 2) return [];
    for (let i = 0; i < spans.length; i++)
      for (let j = i + 1; j < spans.length; j++) {
        const a = spans[i],
          b = spans[j];
        if ((a.lo < b.lo && b.lo < a.hi && a.hi < b.hi) || (b.lo < a.lo && a.lo < b.hi && b.hi < a.hi)) {
          a.neighbors.push(b);
          b.neighbors.push(a);
        }
      }
    if (!spans.some((s) => s.neighbors.length)) return [];
    const components = [];
    for (const span of spans) {
      if (span.color !== -1) continue;
      span.color = 0;
      const group = [span];
      for (let i = 0; i < group.length; i++)
        for (const adj of group[i].neighbors) {
          const color = 1 - group[i].color;
          if (adj.color < 0) {
            adj.color = color;
            group.push(adj);
          } else if (adj.color !== color) return [];
        }
      components.push(group);
    }
    function assignLanes(links) {
      const lanes = [];
      for (const s of [...links].sort(
        (a, b) => a.hi - a.lo - (b.hi - b.lo) || a.link.key.localeCompare(b.link.key)
      )) {
        let level = 0;
        for (const t of lanes) if (s.lo <= t.hi && t.lo <= s.hi) level = Math.max(level, t.level + 1);
        lanes.push({ ...s, level });
      }
      return lanes;
    }
    let bestCost = Infinity,
      winner = [];
    if (components.length > 7) return [];
    for (let mask = 0; mask < 1 << components.length; mask++) {
      const sides = [[], []];
      components.forEach((component, i) =>
        component.forEach((s) => sides[s.color ^ ((mask >>> i) & 1)].push(s))
      );
      const tracks = [];
      let cost = 0;
      for (let side = 0; side < 2; side++)
        for (const s of assignLanes(sides[side])) {
          const outside = side ? Math.min(...column.map((n) => n.l)) : Math.max(...column.map((n) => n.r));
          const track = round(outside + directions[side][0] * (10 + s.level * preferredSpacing));
          if (track < rim || track > width - rim) {
            cost = Infinity;
            break;
          }
          cost += s.level * preferredSpacing * 2;
          tracks.push({ ...s, side, track });
        }
      if (cost < bestCost) {
        bestCost = cost;
        winner = tracks;
      }
    }
    if (!winner.length) return [];
    const ends = new Map();
    for (const span of winner) {
      for (const endpoint of [span.link.start, span.link.end]) {
        const key = endpoint.node.id + '#' + span.side;
        if (!ends.has(key)) ends.set(key, []);
        ends.get(key).push({ span, endpoint });
      }
    }
    for (const group of ends.values()) {
      group.sort((a, b) => {
        const endOrder = (entry) =>
          (entry.endpoint.other.cy > entry.endpoint.node.cy ? 1 : -1) * (100 - entry.span.level);
        return endOrder(a) - endOrder(b) || a.span.link.key.localeCompare(b.span.link.key);
      });
      const available = group[0].endpoint.node.b - group[0].endpoint.node.t - 12;
      if ((group.length - 1) * preferredSpacing > available) return [];
      const direction = Math.sign(
        group.reduce((n, x) => n + Math.sign(x.endpoint.other.cy - x.endpoint.node.cy), 0)
      );
      const inset = Math.min(10, Math.max(0, available / 2 - ((group.length - 1) * preferredSpacing) / 2));
      group.forEach((x, i) => {
        x.span[x.endpoint.start ? 'sy' : 'ty'] = round(
          x.endpoint.node.cy + (i - (group.length - 1) / 2) * preferredSpacing + direction * inset
        );
      });
    }
    return winner;
  }

  const singleColumn = new Map();
  for (const s of singleColumnSpans()) {
    const start = port(s.link.start, s.side, s.sy).tip,
      end = port(s.link.end, s.side, s.ty).tip;
    const pts = [start, point(s.track, start.y), point(s.track, end.y), end];
    if (pts.every(inside) && pts.slice(1).every((p, i) => segmentClear(pts[i], p))) {
      singleColumn.set(s.link, pts);
      [...pts, port(s.link.start, s.side, s.sy).face, port(s.link.end, s.side, s.ty).face].forEach(axes);
    }
  }

  // Rectilinear visibility grid. Block whole intervals once, including an obstacle whose
  // two boundary coordinates are consecutive; checking only grid vertices would miss it.
  const X = [...xs].sort((a, b) => a - b),
    Y = [...ys].sort((a, b) => a - b),
    nx = X.length,
    ny = Y.length;
  const xIndex = new Map(X.map((v, i) => [v, i])),
    yIndex = new Map(Y.map((v, i) => [v, i]));
  const index = (p) => yIndex.get(p.y) * nx + xIndex.get(p.x);
  const nodePoint = (i) => point(X[i % nx], Y[Math.floor(i / nx)]);
  const blockH = new Uint8Array(nx * ny),
    blockV = new Uint8Array(nx * ny);
  const usedH = new Uint16Array(nx * ny),
    usedV = new Uint16Array(nx * ny);
  // Per-grid-interval nearest parallel track; includes the unpainted marker envelope at the receiving card.
  const spacingH = new Float32Array(nx * ny).fill(Infinity),
    spacingV = new Float32Array(nx * ny).fill(Infinity);
  const crossesH = new Uint8Array(nx * ny),
    crossesV = new Uint8Array(nx * ny);
  function lower(axis, v) {
    let lo = 0,
      hi = axis.length;
    while (lo < hi) {
      const k = (lo + hi) >>> 1;
      if (axis[k] < v) lo = k + 1;
      else hi = k;
    }
    return lo;
  }
  function upper(axis, v) {
    const k = lower(axis, v);
    return axis[k] === v ? k + 1 : k;
  }
  for (const n of nodes) {
    const l = round(n.l - gap),
      r = round(n.r + gap),
      t = round(n.t - gap),
      ht = round(n.t - Math.max(gap, n.labelTop)),
      b = round(n.b + gap);
    const h0 = Math.max(0, upper(X, l) - 1),
      h1 = Math.min(nx - 1, lower(X, r));
    for (let y = upper(Y, ht); y < lower(Y, b); y++) blockH.fill(1, y * nx + h0, y * nx + h1);
    const v0 = Math.max(0, upper(Y, t) - 1),
      v1 = Math.min(ny - 1, lower(Y, b));
    for (let y = v0; y < v1; y++) blockV.fill(1, y * nx + upper(X, l), y * nx + lower(X, r));
  }

  function trackInterval(a, b) {
    const horizontal = a.y === b.y;
    const along = horizontal ? X : Y,
      normal = horizontal ? Y : X;
    const low = horizontal ? Math.min(a.x, b.x) : Math.min(a.y, b.y);
    const high = horizontal ? Math.max(a.x, b.x) : Math.max(a.y, b.y);
    const ordinate = horizontal ? a.y : a.x;
    return {
      horizontal,
      normal,
      ordinate,
      center: lower(normal, ordinate),
      from: Math.max(0, upper(along, low) - 1),
      to: Math.min(along.length - 1, lower(along, high))
    };
  }

  function reserve(points) {
    for (let i = 1; i < points.length; i++) {
      const { horizontal, normal, ordinate, center, from, to } = trackInterval(points[i - 1], points[i]);
      const lo = lower(normal, ordinate - preferredSpacing),
        hi = upper(normal, ordinate + preferredSpacing);
      const used = horizontal ? usedH : usedV,
        clearance = horizontal ? spacingH : spacingV;
      const crossings = horizontal ? crossesV : crossesH;
      for (let p = from; p < to; p++) {
        const pos = horizontal ? center * nx + p : p * nx + center;
        used[pos]++;
        if (p > from) crossings[pos] = 1;
        for (let n = lo; n < hi; n++) {
          const slot = horizontal ? n * nx + p : p * nx + n;
          clearance[slot] = Math.min(clearance[slot], Math.abs(normal[n] - ordinate));
        }
      }
    }
  }
  function markerFace(p, next, distance) {
    return point(
      p.x + Math.sign(p.x - next.x || 0) * distance,
      p.y + Math.sign(p.y - next.y || 0) * distance
    );
  }
  function fullTrack(points) {
    return [markerFace(points[0], points[1], 2), ...points, markerFace(points.at(-1), points.at(-2), endGap)];
  }
  function terminalSpacing(a, b) {
    const { horizontal, center, from, to } = trackInterval(a, b);
    let margin = Infinity;
    for (let p = from; p < to; p++)
      margin = Math.min(margin, horizontal ? spacingH[center * nx + p] : spacingV[p * nx + center]);
    return margin;
  }

  function simplify(points) {
    const out = [];
    for (const p of points) {
      const b = out.at(-1),
        a = out.at(-2);
      if (b && p.x === b.x && p.y === b.y) continue;
      if (a && ((a.x === b.x && b.x === p.x) || (a.y === b.y && b.y === p.y))) out.pop();
      out.push(p);
    }
    return out;
  }
  function svg(points) {
    const format = (p) => p.x + ' ' + p.y;
    const dist = (a, b) => Math.abs(a.x - b.x) + Math.abs(a.y - b.y);
    const toward = (a, b, n) => point(a.x + Math.sign(b.x - a.x) * n, a.y + Math.sign(b.y - a.y) * n);
    let d = 'M ' + format(points[0]);
    for (let i = 1; i + 1 < points.length; i++) {
      const a = points[i - 1],
        b = points[i],
        c = points[i + 1];
      let radius = Math.min(4, dist(a, b) / 2, dist(b, c) / 2);
      // Inside a tight elbow, rounding may otherwise cut across the corner of a card.
      for (const n of nodes) {
        const clearance = Math.max(0, n.l - b.x, b.x - n.r, n.t - b.y, b.y - n.b);
        radius = Math.min(radius, clearance);
      }
      if (radius)
        d += ' L ' + format(toward(b, a, radius)) + ' Q ' + format(b) + ' ' + format(toward(b, c, radius));
      else d += ' L ' + format(b);
    }
    return d + ' L ' + format(points.at(-1));
  }

  const delta = [1, -1, nx, -nx];
  // Reuse search storage and touch only states reached for this edge. Large folded pools
  // mostly connect nearby cards, so clearing the full Cartesian grid per link is wasteful.
  const best = new Float64Array(nx * ny * 4),
    parent = new Int32Array(nx * ny * 4),
    visited = new Uint32Array(nx * ny * 4);
  let search = 0;
  function findRoute(starts, ends, spacing) {
    starts = starts.filter((p) => terminalSpacing(p.face, p.anchor) + 0.001 >= spacing);
    ends = ends.filter((p) => terminalSpacing(p.face, p.anchor) + 0.001 >= spacing);
    if (!starts.length || !ends.length) return null;
    search++;
    const seeds = new Map(),
      finishes = new Map();
    for (const p of ends) {
      const i = index(p.anchor);
      if (!finishes.has(i)) finishes.set(i, []);
      finishes.get(i).push(p);
    }
    const heap = [];
    function push(state, cost, score) {
      let i = heap.length;
      const value = { state, cost, score };
      heap.push(value);
      while (i) {
        const up = (i - 1) >>> 1;
        if (heap[up].score <= score) break;
        heap[i] = heap[up];
        i = up;
      }
      heap[i] = value;
    }
    function pop() {
      const head = heap[0],
        last = heap.pop();
      if (heap.length) {
        let i = 0;
        while (i * 2 + 1 < heap.length) {
          let j = i * 2 + 1;
          if (j + 1 < heap.length && heap[j + 1].score < heap[j].score) j++;
          if (heap[j].score >= last.score) break;
          heap[i] = heap[j];
          i = j;
        }
        heap[i] = last;
      }
      return head;
    }
    // Manhattan distance to the target anchors is admissible with nonnegative turn/congestion costs.
    function estimate(i) {
      const x = X[i % nx],
        y = Y[Math.floor(i / nx)];
      let nearest = Infinity;
      for (const p of ends) nearest = Math.min(nearest, Math.abs(p.anchor.x - x) + Math.abs(p.anchor.y - y));
      return nearest;
    }
    for (const p of starts) {
      const i = index(p.anchor),
        s = i * 4 + p.dir,
        cost = p.bias;
      if (visited[s] === search && best[s] <= cost) continue;
      visited[s] = search;
      parent[s] = -1;
      best[s] = cost;
      seeds.set(s, p);
      push(s, cost, cost + estimate(i));
    }
    let total = Infinity,
      endState = -1,
      endPort = null;
    while (heap.length) {
      const current = pop();
      if (current.score >= total) break;
      if (current.cost !== best[current.state]) continue;
      const i = current.state >>> 2,
        dir = current.state % 4,
        x = i % nx,
        y = Math.floor(i / nx);
      for (const port of finishes.get(i) || []) {
        const arrival = port.dir ^ 1;
        if (dir === (arrival ^ 1)) continue;
        const cost = current.cost + (dir === arrival ? 0 : bendCost) + port.bias;
        if (cost < total) {
          total = cost;
          endState = current.state;
          endPort = port;
        }
      }
      for (let d = 0; d < 4; d++) {
        if (d === (dir ^ 1)) continue;
        if (
          (d === 0 && x === nx - 1) ||
          (d === 1 && x === 0) ||
          (d === 2 && y === ny - 1) ||
          (d === 3 && y === 0)
        )
          continue;
        const next = i + delta[d],
          slot = d % 2 ? next : i,
          h = d < 2;
        if ((h ? blockH : blockV)[slot]) continue;
        const len = h ? Math.abs(X[next % nx] - X[x]) : Math.abs(Y[Math.floor(next / nx)] - Y[y]);
        const occupied = (h ? usedH : usedV)[slot];
        const clearance = (h ? spacingH : spacingV)[slot];
        if (clearance + 0.001 < spacing) continue;
        const squeeze = Math.max(0, preferredSpacing - clearance);
        const crossing = (h ? crossesH : crossesV)[next] ? (nodes.length <= 16 ? 48 : 24) : 0;
        // Prefer turning and running down empty corridor centers rather than hugging card borders.
        let hugPenalty = 0;
        if (nodes.length <= 16) {
          const segA = nodePoint(i);
          const segB = nodePoint(next);
          for (const n of nodes) {
            if (h) {
              if (Math.max(segA.x, segB.x) > n.l - 4 && Math.min(segA.x, segB.x) < n.r + 4) {
                const distY = Math.min(Math.abs(segA.y - (n.t - n.labelTop)), Math.abs(segA.y - n.b));
                if (distY <= 6) hugPenalty = Math.max(hugPenalty, 1.4);
                else if (distY <= 10) hugPenalty = Math.max(hugPenalty, 0.5);
              }
            } else {
              if (Math.max(segA.y, segB.y) > n.t - n.labelTop - 4 && Math.min(segA.y, segB.y) < n.b + 4) {
                const distX = Math.min(Math.abs(segA.x - n.l), Math.abs(segA.x - n.r));
                if (distX <= 6) hugPenalty = Math.max(hugPenalty, 1.4);
                else if (distX <= 10) hugPenalty = Math.max(hugPenalty, 0.5);
              }
            }
          }
        }
        const cost =
          current.cost +
          len * (1 + hugPenalty + Math.min(occupied, 3) * 30 + squeeze * 0.6) +
          (d === dir ? 0 : bendCost) +
          crossing;
        const state = next * 4 + d;
        if (visited[state] === search && cost >= best[state]) continue;
        visited[state] = search;
        best[state] = cost;
        parent[state] = current.state;
        push(state, cost, cost + estimate(next));
      }
    }
    if (endState < 0) return null;
    const points = [endPort.tip];
    let s = endState;
    while (parent[s] !== -1) {
      points.push(nodePoint(s >>> 2));
      s = parent[s];
    }
    const seed = seeds.get(s);
    points.push(seed.anchor, seed.tip);
    return { points: simplify(points.reverse()), cost: total };
  }

  // Reserve simple links first, so long links prefer another lane around shared obstacles.
  const ordered = [...paths].sort(
    (a, b) =>
      Number(!a.direct) - Number(!b.direct) ||
      Math.abs(a.a.cx - a.b.cx) +
        Math.abs(a.a.cy - a.b.cy) -
        (Math.abs(b.a.cx - b.b.cx) + Math.abs(b.a.cy - b.b.cy)) ||
      a.key.localeCompare(b.key)
  );
  for (const link of ordered) {
    let points = singleColumn.get(link) || null;
    for (const spacing of [preferredSpacing, 8, 4, 0.1, 0]) {
      if (link.direct) {
        const direct = fullTrack(link.direct);
        if (terminalSpacing(direct[0], direct.at(-1)) + 0.001 >= spacing) points = link.direct;
      }
      if (!points && link.a !== link.b)
        points = findRoute(link.start.options, link.end.options, spacing)?.points;
      if (!points && link.a === link.b) {
        let shortest = null;
        for (let side = 0; side < 4; side++) {
          const route = findRoute(
            link.start.options.filter((p) => p.dir === side),
            link.end.options.filter((p) => p.dir !== side),
            spacing
          );
          if (route && (!shortest || route.cost < shortest.cost)) shortest = route;
        }
        points = shortest?.points;
      }
      if (points) break;
    }
    if (points) {
      reserve(fullTrack(points));
      result.set(link.key, svg(points));
    }
  }
  return result;
}
