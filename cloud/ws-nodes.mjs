import { WebSocketServer } from 'ws';
import { isNonEmptyString } from './routes/http-utils.mjs';

export function attachNodeWebSocket({
  server,
  store,
  nodes,
  fsQueries,
  inspections,
  supervision,
  settlement,
  scheduler,
  emitTelemetry,
  sendToNode,
  getNodesSnapshot,
  broadcastSse,
  magpieProxy,
  verify2faCookie,
  checkBearer,
  nodeSecret,
  allowInsecureDev,
  isClosed
}) {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 2 * 1024 * 1024 });
  wss.on('error', () => {});

  server.on('upgrade', (req, socket, head) => {
    socket.on('error', () => {});
    try {
      const urlObj = new URL(req.url || '/', 'http://localhost');
      if (urlObj.pathname === '/_magpie' || urlObj.pathname.startsWith('/_magpie/')) {
        if (!verify2faCookie(req.headers.cookie) && !checkBearer(req, urlObj)) {
          socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
          socket.destroy();
          return;
        }
        magpieProxy.proxyUpgrade(req, socket, head);
        return;
      }
      if (urlObj.pathname !== '/ws/node') {
        socket.destroy();
        return;
      }
      const auth = req.headers.authorization || '';
      const bearerToken = auth.startsWith('Bearer ') ? auth.slice(7) : '';
      const nodeId = String(req.headers['x-node-id'] || 'UNKNOWN-NODE');
      const devCheck = store.verifyNodeToken(nodeId, bearerToken);
      const authorized = devCheck.revoked
        ? false
        : (devCheck.registered ? devCheck.ok : (nodeSecret ? bearerToken === nodeSecret : allowInsecureDev));
      if (!authorized) {
        socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
        socket.destroy();
        return;
      }
      wss.handleUpgrade(req, socket, head, (ws) => {
        ws.on('error', () => {});
        wss.emit('connection', ws, req, String(nodeId));
      });
    } catch {
      try { socket.destroy(); } catch {}
    }
  });

  wss.on('connection', (ws, _req, nodeId) => {
    ws.on('error', () => {});
    const prevConn = nodes.get(nodeId);
    const configuredNode = store.listRegisteredNodes().find((node) => node.node_id === nodeId);
    const connNodeType = configuredNode?.node_type === 'cloud-worker' || _req?.headers?.['x-node-type'] === 'cloud-worker'
      ? 'cloud-worker' : (prevConn?.node_type || 'local');
    for (const pending of [...fsQueries.values()]) if (pending.nodeId === nodeId) pending.finish('local_node_reconnected');
    nodes.set(nodeId, {
      node_id: nodeId,
      node_type: connNodeType,
      active_workers: 0,
      max_workers: configuredNode?.configured_max_workers ?? configuredNode?.max_workers ?? (connNodeType === 'cloud-worker' ? 1 : 6),
      idle_seconds: 0,
      is_idle_ready: false,
      running_passports: [],
      execution_ready: false,
      workspace_modes: ['repository'],
      last_seen: Date.now(),
      offline_since: null,
      online: true,
      ws
    });
    broadcastSse('nodes', { nodes: getNodesSnapshot() });

    const removal = store.db.prepare("SELECT id FROM uninstall_requests WHERE node_id=? AND state='pending' LIMIT 1").get(nodeId);
    if (removal) sendToNode(nodeId, { type: 'node.uninstall', request_id: removal.id });
    if (configuredNode?.configured_max_workers != null) sendToNode(nodeId, { type: 'node.configure', max_workers: configuredNode.configured_max_workers });

    ws.on('message', async (raw) => {
      try {
        if (isClosed()) return;
        let msg;
        try {
          msg = JSON.parse(raw.toString('utf8'));
        } catch {
          return;
        }
        if (!msg || typeof msg !== 'object') return;

        if (nodes.get(nodeId)?.ws !== ws) return;
        if (msg.type === 'rpc.fs_result') {
          const pending = fsQueries.get(msg.request_id);
          if (pending?.nodeId === nodeId && pending.ws === ws) pending.finish(msg.error ? 'local_fs_query_failed' : null, msg.result);
          return;
        }
        if (msg.type === 'task.inspection') {
          const pending = inspections.get(msg.request_id);
          if (pending && pending.passport.node_id === nodeId && pending.passport.id === msg.passport_id
            && pending.passport.task_id === msg.task_id) pending.finish(msg.inspection);
          return;
        }
        if (msg.type === 'task.phase') {
          const pp = msg.passport_id ? store.getPassport(msg.passport_id) : null;
          if (pp && pp.node_id === nodeId && pp.task_id === msg.task_id) {
            emitTelemetry({
              task_id: msg.task_id,
              passport_id: msg.passport_id,
              layer: 'core',
              module: 'acceptance',
              event: msg.phase === 'rework' ? 'rework' : 'verifying',
              status: 'running',
              payload: { phase: msg.phase || 'acceptance', ...(msg.rework_round ? { rework_round: msg.rework_round } : {}) }
            });
          }
          return;
        }
        if (msg.type === 'task.supervision.ack') {
          const pp = store.getPassport(msg.passport_id);
          if (pp && pp.node_id === nodeId && pp.task_id === msg.task_id) supervision.acknowledge(pp.id, msg.review_id, msg);
          return;
        }
        if (msg.type === 'node.uninstall.ack') {
          if (!msg.request_id) return;
          const change = store.db.prepare("UPDATE uninstall_requests SET state=?,error=? WHERE id=? AND node_id=? AND state='pending'")
            .run(msg.ok === true ? 'completed' : 'failed', msg.error || null, msg.request_id, nodeId);
          if (change.changes && msg.ok === true) {
            store.revokeNode(nodeId);
            nodes.delete(nodeId);
            ws.close(1000, 'uninstalled');
          }
          broadcastSse('nodes', { nodes: getNodesSnapshot() });
          return;
        }
        if (msg.type === 'task.started') {
          const pp = store.getPassport(msg.passport_id);
          if (pp && pp.node_id === nodeId && pp.task_id === msg.task_id && ['issued', 'active'].includes(pp.status)) {
            store.updatePassportStatus(pp.id, 'active');
            if (store.getTask(pp.task_id)?.status === 'dispatched') store.updateTaskStatus(pp.task_id, 'running');
            if (/^[a-f0-9]{40,64}$/i.test(msg.actual_base_commit || '')) {
              store.db.prepare('UPDATE passports SET base_commit=COALESCE(base_commit,?),base_branch=COALESCE(base_branch,?) WHERE id=?')
                .run(msg.actual_base_commit, msg.base_branch || null, pp.id);
            }
          }
          return;
        }
        if (msg.type === 'node.heartbeat') {
          const prev = nodes.get(nodeId) || {};
          const runningPassports = Array.isArray(msg.running_passports) ? msg.running_passports : null;
          for (const ppId of runningPassports || []) {
            const pp = store.getPassport(ppId);
            if (pp?.node_id === nodeId && ['revoked', 'expired'].includes(pp.status)) {
              sendToNode(nodeId, { type: 'task.abort', passport_id: pp.id, reason: 'passport_' + pp.status });
            }
            if (pp && pp.node_id === nodeId && pp.status === 'issued') {
              store.updatePassportStatus(ppId, 'active');
              if (store.getTask(pp.task_id)?.status === 'dispatched') store.updateTaskStatus(pp.task_id, 'running');
            }
          }
          if (runningPassports) {
            const reported = new Set(runningPassports);
            const missing = store.db.prepare("SELECT * FROM passports WHERE node_id=? AND status IN ('issued','active') AND issued_at<?")
              .all(nodeId, Date.now() - 15000);
            for (const pp of missing) {
              if (reported.has(pp.id)) continue;
              const result = store.db.prepare('SELECT outcome FROM task_results WHERE passport_id=?').get(pp.id);
              if (!result) settlement.record(pp, 'failed', 'executor_lost: 节点心跳确认执行器已不在运行');
              store.completePassportIfActive(pp.id, result?.outcome === 'done' ? 'completed' : 'expired');
              if (!result) {
                emitTelemetry({
                  task_id: pp.task_id,
                  passport_id: pp.id,
                  layer: 'execution',
                  module: nodeId,
                  event: 'executor_lost',
                  status: 'error',
                  payload: { reason: 'passport_missing_from_heartbeat' }
                });
              }
              void settlement.flush(pp.id).catch(() => {});
            }
          }
          const updated = {
            ...prev,
            node_id: nodeId,
            node_type: connNodeType,
            os: msg.os || prev.os || '',
            arch: typeof msg.arch === 'string' ? msg.arch : (prev.arch || ''),
            cpu_model: typeof msg.cpu_model === 'string' ? msg.cpu_model : (prev.cpu_model || ''),
            cpu_cores: typeof msg.cpu_cores === 'number' ? msg.cpu_cores : (prev.cpu_cores ?? null),
            load_1m: typeof msg.load_1m === 'number' ? msg.load_1m : (msg.load_1m === null ? null : (prev.load_1m ?? null)),
            uptime_sec: typeof msg.uptime_sec === 'number' ? msg.uptime_sec : (prev.uptime_sec ?? null),
            mem_total_bytes: typeof msg.mem_total_bytes === 'number' ? msg.mem_total_bytes : (prev.mem_total_bytes ?? null),
            mem_used_bytes: typeof msg.mem_used_bytes === 'number' ? msg.mem_used_bytes : (prev.mem_used_bytes ?? null),
            harnesses: (msg.harnesses && typeof msg.harnesses === 'object' && !Array.isArray(msg.harnesses)) ? msg.harnesses : (prev.harnesses || null),
            work_dir: msg.work_dir || prev.work_dir || '',
            active_workers: typeof msg.active_workers === 'number' ? msg.active_workers : 0,
            max_workers: typeof msg.max_workers === 'number' ? msg.max_workers : 6,
            execution_ready: msg.execution_ready,
            workspace_modes: Array.isArray(msg.workspace_modes)
              ? [...new Set(msg.workspace_modes.filter((mode) => ['repository', 'host'].includes(mode)))]
              : ['repository'],
            missing_tools: Array.isArray(msg.missing_tools) ? msg.missing_tools : [],
            reported_max_workers: typeof msg.max_workers === 'number' ? msg.max_workers : 6,
            idle_seconds: typeof msg.idle_seconds === 'number' ? msg.idle_seconds : 0,
            is_idle_ready: Boolean(msg.is_idle_ready),
            running_passports: runningPassports,
            last_seen: Date.now(),
            offline_since: null,
            online: true,
            ws
          };
          nodes.set(nodeId, updated);
          store.upsertNodeHeartbeat(updated);
          broadcastSse('heartbeat', {
            node_id: updated.node_id,
            node_type: updated.node_type,
            active_workers: updated.active_workers,
            max_workers: updated.max_workers,
            idle_seconds: updated.idle_seconds,
            is_idle_ready: updated.is_idle_ready,
            last_seen: updated.last_seen,
            ...getNodesSnapshot().find((node) => node.node_id === nodeId)
          });
          scheduler.tick().catch(() => {});
          return;
        }

        if (msg.type === 'task.result') {
          if (!isNonEmptyString(msg.passport_id)) return;
          const pp = store.getPassport(msg.passport_id);
          if (!pp || pp.node_id !== nodeId || (msg.task_id && pp.task_id !== msg.task_id)) return;
          await settlement.receive(pp, msg);
        }
      } catch {
        // Isolate WS message errors from crashing the server
      }
    });

    ws.on('close', () => {
      for (const pending of [...fsQueries.values()]) if (pending.ws === ws) pending.finish('local_node_disconnected');
      const entry = nodes.get(nodeId);
      if (entry && entry.ws === ws) {
        entry.online = false;
        entry.offline_since = Date.now();
        entry.ws = null;
        if (!isClosed()) broadcastSse('nodes', { nodes: getNodesSnapshot() });
      }
    });
  });

  return wss;
}
