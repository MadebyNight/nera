// The template embeds this function in the browser. Keep the algorithm self-contained.
export function layoutTaskNodes(inputIds, edges, width) {
  const ids = [...new Set(inputIds)];
  const count = ids.length;
  if (!count) return { columns: 1, rowCount: 0, rows: [] };
  const columns = Math.min(count, width >= 760 ? 4 : width >= 600 ? 3 : width >= 440 ? 2 : 1);
  const ranks = new Map(ids.map((id, i) => [id, i]));
  const pairs = new Map();
  for (const edge of edges) {
    const a = ranks.get(edge.from),
      b = ranks.get(edge.to);
    if (a === undefined || b === undefined || a === b) continue;
    const lo = Math.min(a, b),
      hi = Math.max(a, b),
      key = lo * count + hi;
    const pair = pairs.get(key) || { lo, hi, forward: 0, back: 0 };
    const weight = Math.min(6, Math.max(1, Math.floor(edge.count) || 1));
    if (a === lo) pair.forward += weight;
    else pair.back += weight;
    pairs.set(key, pair);
  }
  const links = [...pairs.values()].sort((a, b) => a.lo - b.lo || a.hi - b.hi);
  const isEntry = (id) => ['mcp-ingress', 'github-webhook', 'ingress'].includes(id);
  const isReceipt = (id) => ['mailbox-inbox', 'github-pr', 'inbox', 'delivery'].includes(id);
  const entries = ids.map((id, i) => (isEntry(id) ? i : -1)).filter((i) => i >= 0);
  const exits = ids.map((id, i) => (isReceipt(id) ? i : -1)).filter((i) => i >= 0);
  if (!entries.length && count > 1) {
    const firstConnected = links.flatMap((link) => [link.lo, link.hi]).find((i) => !exits.includes(i));
    const firstOther = firstConnected ?? ids.findIndex((_, i) => !exits.includes(i));
    if (firstOther >= 0) entries.push(firstOther);
  }
  const entry = new Set(entries),
    exit = new Set(exits);
  const singleChain =
    links.length === count - 1 && links.every((l) => l.hi === l.lo + 1 && l.forward && !l.back);
  if (!exit.size && singleChain && !entry.has(count - 1)) exit.add(count - 1);
  const ordered = [...entry, ...ids.map((_, i) => i).filter((i) => !entry.has(i) && !exit.has(i)), ...exit];
  const readingOrder = new Map(ordered.map((node, i) => [node, i]));
  function result(slots) {
    const rows = ids.map((id, i) => ({
      id,
      row: Math.floor(slots[i] / columns) + 1,
      track: 2 * (slots[i] % columns) + 1
    }));
    return { columns, rows, rowCount: rows.reduce((largest, node) => Math.max(largest, node.row), 0) };
  }
  if (columns === 1) return result(ids.map((_, i) => readingOrder.get(i)));
  if (count <= columns && singleChain) return result(ids.map((_, i) => readingOrder.get(i)));

  const mobile = columns === 2 && width < 600;
  // Search a desktop pool up to 4x4. Empty cells give forks and cycles separate
  // passages, without forcing simple routes to use every row in that pool.
  const height = Math.max(
    Math.ceil(count / columns),
    entry.size,
    exit.size,
    columns === 4 ? Math.min(4, Math.ceil((count + 3) / 3)) : Math.ceil(count / columns) + (mobile ? 0 : 1)
  );
  const cells = columns * height;
  const entryRows = Math.ceil(entry.size / columns),
    exitRows = Math.ceil(exit.size / columns);
  const x = (cell) => cell % columns;
  const y = (cell) => Math.floor(cell / columns);
  const valid = (node, cell) => {
    if (entry.has(node)) return mobile ? y(cell) < entryRows : x(cell) === 0;
    if (exit.has(node)) return mobile ? y(cell) >= height - exitRows : x(cell) === columns - 1;
    return true;
  };
  function seed(kind) {
    const positions = Array(count).fill(-1),
      used = new Set();
    const priority = [...entry, ...exit, ...ordered.filter((i) => !entry.has(i) && !exit.has(i))];
    for (const node of priority) {
      const phase = readingOrder.get(node) / Math.max(1, count - 1);
      const targetX = phase * (columns - 1),
        targetY = phase * (height - 1);
      let best = -1,
        bestCost = Infinity;
      for (let cell = 0; cell < cells; cell++) {
        if (used.has(cell) || !valid(node, cell)) continue;
        const row = y(cell),
          col = x(cell);
        let cost;
        if (kind === 0) cost = Math.abs(targetX - col) * 3 + Math.abs(targetY - row) * 2;
        else if (kind === 1) cost = Math.abs(phase * (cells - 1) - (col * height + row));
        else cost = Math.abs(phase * (cells - 1) - (row * columns + col));
        if (cost < bestCost) {
          bestCost = cost;
          best = cell;
        }
      }
      positions[node] = best;
      used.add(best);
    }
    return positions;
  }

  // Allocate large traces once in reading order instead of exploring placements
  // interactively. Anchor exact endpoints first so later rows can grow freely.
  if (count > 16 || links.length > 42) {
    const slots = Array(count),
      used = new Set();
    const assign = (node, cell) => {
      slots[node] = cell;
      used.add(cell);
    };
    let index = 0;
    for (const node of entry) assign(node, mobile ? index++ : columns * index++);
    index = 0;
    for (const node of exit)
      assign(
        node,
        mobile
          ? (height - exitRows) * columns + index++
          : (height - exit.size + index++) * columns + columns - 1
      );
    const remaining = ordered.filter((node) => slots[node] === undefined);
    index = 0;
    for (let cell = 0; cell < cells && index < remaining.length; cell++) {
      const projected = mobile ? cell : (cell % height) * columns + Math.floor(cell / height);
      if (!used.has(projected)) assign(remaining[index++], projected);
    }
    return result(slots);
  }

  // Tiny integer-grid geometry lookup. Opposite directions share one undirected
  // corridor for layout scoring; the SVG router gives them separate arrow lanes.
  const segments = new Map(),
    conflicts = new Map();
  const cross = (ax, ay, bx, by) => ax * by - ay * bx;
  function segment(a, b) {
    const key = Math.min(a, b) * cells + Math.max(a, b);
    if (segments.has(key)) return segments.get(key);
    const ax = x(a),
      ay = y(a),
      bx = x(b),
      by = y(b),
      dx = bx - ax,
      dy = by - ay;
    const inside = [];
    for (let cell = 0; cell < cells; cell++) {
      if (cell === a || cell === b) continue;
      const px = x(cell) - ax,
        py = y(cell) - ay,
        t = px * dx + py * dy;
      if (cross(dx, dy, px, py) === 0 && t > 0 && t < dx * dx + dy * dy) inside.push(cell);
    }
    const value = { ax, ay, bx, by, dx, dy, inside, key, length: Math.abs(dx) + Math.abs(dy) };
    segments.set(key, value);
    return value;
  }
  function conflict(left, right) {
    const key = Math.min(left.key, right.key) * cells * cells + Math.max(left.key, right.key);
    if (conflicts.has(key)) return conflicts.get(key);
    const { ax, ay, bx, by, dx, dy } = left;
    const s1 = cross(dx, dy, right.ax - ax, right.ay - ay),
      s2 = cross(dx, dy, right.bx - ax, right.by - ay);
    const s3 = cross(right.dx, right.dy, ax - right.ax, ay - right.ay),
      s4 = cross(right.dx, right.dy, bx - right.ax, by - right.ay);
    let cost = 0;
    if (!s1 && !s2) {
      const a = dx ? ax : ay,
        b = dx ? bx : by,
        c = dx ? right.ax : right.ay,
        d = dx ? right.bx : right.by;
      const overlap = Math.min(Math.max(a, b), Math.max(c, d)) - Math.max(Math.min(a, b), Math.min(c, d));
      if (overlap > 0) cost = 150 * overlap;
    } else if (s1 * s2 < 0 && s3 * s4 < 0) cost = 62;
    conflicts.set(key, cost);
    return cost;
  }
  // Work in cell units. Distinct corridors sharing one grid interval cost 150,
  // a path through an unrelated card costs 74, and a crossing costs 62.
  // Shorter or prettier ordering only wins when it does not buy such congestion.
  function score(pos) {
    const occupied = new Set(pos);
    const drawn = [];
    let total = 0;
    for (const link of links) {
      const a = pos[link.lo],
        b = pos[link.hi],
        seg = segment(a, b);
      const dx = x(b) - x(a),
        dy = y(b) - y(a),
        repeated = Math.min(4, link.forward + link.back);
      total += (seg.length - 1) * (6 + repeated) + (dx && dy ? 3 : 0);
      if (link.forward && link.back) total += (seg.length - 1) * 22 + (dx && dy ? 14 : 0);
      // The first-visit arrow is the reading direction. A documented return is free
      // to point back, but must not pull the destination to the left of its source.
      if (link.forward)
        total += mobile
          ? Math.max(0, -dy) * 50 + (!dy && dx < 0 ? 11 : 0)
          : Math.max(0, -dx) * 35 + (!dx && dy < 0 ? 6 : 0);
      for (const cell of seg.inside) if (occupied.has(cell)) total += 74;
      for (const other of drawn) total += conflict(seg, other);
      drawn.push(seg);
    }
    let tallest = 0;
    for (const node of ordered) {
      const cell = pos[node],
        rank = readingOrder.get(node),
        frac = rank / Math.max(1, count - 1);
      tallest = Math.max(tallest, y(cell));
      if (mobile) total += Math.abs(y(cell) - frac * (height - 1)) * 6;
      else total += Math.abs(x(cell) - frac * (columns - 1)) * 2 + y(cell) * 0.8;
      if (entry.has(node)) total += y(cell) * 4;
      if (exit.has(node))
        total += Math.abs(y(cell) - Math.min(height - 1, Math.floor((count - 1) / columns))) * 1.2;
    }
    return total + tallest * (mobile ? 0.5 : (links.length >= count ? 1.5 : 4));
  }
  let winner,
    bestScore = Infinity;
  // Improve three deterministic starting positions using empty-cell moves and
  // two-node swaps. Fixed anchors and a finite round limit bound each search.
  for (const kind of [0, 1, 2]) {
    const pos = seed(kind);
    const owner = Array(cells).fill(-1);
    pos.forEach((cell, node) => (owner[cell] = node));
    let cost = score(pos);
    for (let round = 0; round < Math.min(count + 3, 15); round++) {
      let move = null,
        next = cost;
      for (let node = 0; node < count; node++) {
        const from = pos[node];
        for (let dest = 0; dest < cells; dest++) {
          const other = owner[dest];
          if (dest === from || !valid(node, dest) || (other >= 0 && (other < node || !valid(other, from))))
            continue;
          pos[node] = dest;
          if (other >= 0) pos[other] = from;
          const candidate = score(pos);
          pos[node] = from;
          if (other >= 0) pos[other] = dest;
          if (candidate < next - 0.00001) {
            move = { node, from, dest, other };
            next = candidate;
          }
        }
      }
      if (!move) break;
      const { node, from, dest, other } = move;
      pos[node] = dest;
      owner[dest] = node;
      owner[from] = other;
      if (other >= 0) pos[other] = from;
      cost = next;
    }
    if (cost < bestScore - 0.00001) {
      winner = pos;
      bestScore = cost;
    }
  }
  return result(winner);
}
