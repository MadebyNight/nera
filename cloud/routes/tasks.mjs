import crypto from 'node:crypto';
import { prepareMailboxTask } from '../mailbox-task.mjs';
import { HttpError, isNonEmptyString, isOptionalString, readBody, sendJson, validInboxAck, VALID_LAYERS } from './http-utils.mjs';

export async function handleTaskRoutes(req, res, pathname, urlObj, ctx) {
  const {
    store,
    nodes,
    options,
    telemetryNodeId,
    checkBearer,
    getNodesSnapshot,
    sendToNode,
    broadcastSse,
    scheduler,
    longTasks,
    manageLongTask,
    lightWorker,
    publishTaskSettlement,
    readTaskSettlement,
    emitTelemetry,
    acknowledgeInbox,
    buildDispatchReceipt,
    supervision,
    settlement,
    inspectPassport,
    getModelGroupHealth,
    sseClients,
    fetchImpl,
    isClosed
  } = ctx;

  const taskAbortMatch = req.method === 'POST' ? pathname.match(/^\/api\/tasks\/([^/]+)\/abort$/) : null;
  if (taskAbortMatch) {
    if (!checkBearer(req, urlObj)) return sendJson(res, 401, { error: 'unauthorized' });
    const taskId = decodeURIComponent(taskAbortMatch[1]);
    const task = store.getTask(taskId);
    if (!task) return sendJson(res, 404, { error: 'task_not_found' });
    if (task.long_task_id) {
      const parent = manageLongTask(task.long_task_id, 'stop');
      sendJson(res, 200, { ok: true, task_id: taskId, long_task_id: parent.id, status: 'cancelled' });
      return true;
    }
    if (!['queued', 'dispatched', 'running', 'accepting', 'retry_pending', 'recovering', 'ci_watching'].includes(task.status)) {
      sendJson(res, 409, { error: 'task_not_running', status: task.status });
      return true;
    }
    const activePassports = store.transaction(() => {
      const passports = store.db.prepare(
        "SELECT id, node_id FROM passports WHERE task_id = ? AND status IN ('issued', 'active')"
      ).all(taskId);
      store.db.prepare("UPDATE tasks SET version=version+1,status='failed',result_summary=?,updated_at=? WHERE id=?")
        .run('已从监控台手动停止', Date.now(), taskId);
      for (const pp of passports) store.updatePassportStatus(pp.id, 'aborted');
      if (task.source === 'mailbox' && task.thread_id) {
        const inbound = store.db.prepare("SELECT channel FROM mailbox_messages WHERE task_id=? AND direction='inbound' ORDER BY rowid DESC LIMIT 1").get(taskId);
        store.createMailboxMessage({
          receipt_key: `cancel:${taskId}:v${task.version + 1}`,
          thread_id: task.thread_id,
          task_id: taskId,
          direction: 'outbound',
          sender: 'nera',
          channel: inbound?.channel || 'web',
          subject: 'Re: ' + task.title,
          content: '任务已取消：已从监控台手动停止。'
        });
      }
      return passports;
    });
    publishTaskSettlement(readTaskSettlement(taskId) || {
      task_id: taskId,
      task_status: 'failed',
      result_summary: '已从监控台手动停止',
      outbound_message_id: null,
      artifacts_meta: { pr_url: null, evidence: null }
    });
    for (const pp of activePassports) {
      lightWorker.abort?.(pp.id, 'manual_stop');
      sendToNode(pp.node_id, { type: 'task.abort', passport_id: pp.id, reason: 'manual_stop' });
    }
    emitTelemetry({
      task_id: taskId,
      layer: 'core',
      module: 'console',
      event: 'aborted',
      status: 'failed',
      payload: { reason: 'manual_stop', aborted_passports: activePassports.map((p) => p.id) }
    });
    broadcastSse('nodes', { nodes: getNodesSnapshot() });
    sendJson(res, 200, {
      ok: true,
      task_id: taskId,
      status: 'failed',
      aborted_passports: activePassports.map((p) => p.id)
    });
    return true;
  }

  if (req.method === 'POST' && pathname === '/api/mailbox/send') {
    let body;
    try {
      body = JSON.parse((await readBody(req)).toString('utf8') || '{}');
    } catch (err) {
      if (err instanceof HttpError) throw err;
      sendJson(res, 400, { error: 'invalid_json' });
      return true;
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      sendJson(res, 400, { error: 'invalid_payload' });
      return true;
    }
    const { thread_id, channel = 'web', sender = 'user', subject = 'Task', content, target_node: requestedTarget = 'auto' } = body;
    if (!isNonEmptyString(content)) {
      sendJson(res, 400, { error: 'content_must_be_non_empty_string' });
      return true;
    }
    if (!isOptionalString(thread_id) || !isNonEmptyString(channel) || !isNonEmptyString(sender) || !isOptionalString(subject)) {
      sendJson(res, 400, { error: 'invalid_field_types' });
      return true;
    }
    const threadId = thread_id || (body.long_task && typeof body.request_id === 'string'
      ? 'thr_long_' + crypto.createHash('sha256').update(body.request_id).digest('hex').slice(0, 16) : `thr_${crypto.randomUUID().slice(0, 12)}`);
    let prepared;
    try {
      prepared = prepareMailboxTask({ ...body, thread_id: threadId, title: subject || 'Mailbox Request', body: content, target_node: requestedTarget },
        { store, nodes: getNodesSnapshot() });
    } catch (error) {
      sendJson(res, 400, { error: error.code || 'invalid_task_options' });
      return true;
    }
    let mounted;
    try { if (body.long_task) mounted = longTasks.mount(prepared, body.long_task, { request_id: body.request_id, channel }); }
    catch (error) {
      sendJson(res, 400, { error: error.code || error.message });
      return true;
    }
    const task = mounted ? mounted.task : store.createTask(prepared);
    const msg = mounted ? store.db.prepare("SELECT id FROM mailbox_messages WHERE task_id=? AND direction='inbound' ORDER BY rowid LIMIT 1").get(task.id) : store.createMailboxMessage({
      thread_id: threadId,
      direction: 'inbound',
      channel,
      sender,
      subject: subject ?? null,
      content,
      task_id: task.id
    });
    emitTelemetry({
      task_id: task.id,
      layer: 'core',
      module: 'mailbox-api',
      event: 'activated',
      status: 'running',
      payload: { channel, thread_id: threadId }
    });
    await scheduler.tick().catch(() => {});
    const receipt = buildDispatchReceipt(task);
    sendJson(res, 200, {
      message_id: msg?.id,
      ...receipt,
      ...(mounted ? { long_task_id: mounted.long_task.id, long_task: longTasks.get(mounted.long_task.id), reused: mounted.reused } : {})
    });
    return true;
  }

  const longTaskControl = req.method === 'POST' && pathname.match(/^\/api\/console\/long-tasks\/([^/]+)\/control$/);
  if (longTaskControl) {
    try {
      const body = JSON.parse((await readBody(req)).toString('utf8') || '{}');
      const result = manageLongTask(decodeURIComponent(longTaskControl[1]), body.action, body);
      await scheduler.tick();
      sendJson(res, 200, result);
    } catch (error) {
      sendJson(res, 400, { error: error.code || error.message });
    }
    return true;
  }
  if (req.method === 'GET' && pathname === '/api/console/long-tasks') {
    sendJson(res, 200, { long_tasks: longTasks.list() });
    return true;
  }
  const longTaskDetail = req.method === 'GET' ? pathname.match(/^\/api\/console\/long-tasks\/([^/]+)$/) : null;
  if (longTaskDetail) {
    try { sendJson(res, 200, longTasks.get(decodeURIComponent(longTaskDetail[1]))); }
    catch (error) { sendJson(res, 404, { error: error.code || 'not_found' }); }
    return true;
  }
  const longTaskDelete = req.method === 'DELETE' ? pathname.match(/^\/api\/console\/long-tasks\/([^/]+)$/) : null;
  if (longTaskDelete) {
    try { sendJson(res, 200, longTasks.remove(decodeURIComponent(longTaskDelete[1]))); }
    catch (error) { sendJson(res, error.code === 'long_task_not_found' ? 404 : 400, { error: error.code || error.message }); }
    return true;
  }

  if (req.method === 'GET' && pathname === '/api/mailbox/inbox') {
    const threadId = urlObj.searchParams.get('thread_id') || null;
    const unreadOnly = urlObj.searchParams.get('unread_only') === 'true';
    const messages = store.listInboxMessages({ threadId, unreadOnly });
    sendJson(res, 200, { messages });
    return true;
  }

  if (req.method === 'POST' && pathname === '/api/mailbox/ack') {
    let body;
    try {
      body = JSON.parse((await readBody(req)).toString('utf8') || '{}');
    } catch (error) {
      if (error instanceof HttpError) throw error;
      sendJson(res, 400, { error: 'invalid_json' });
      return true;
    }
    if (!validInboxAck(body)) {
      sendJson(res, 400, { error: 'invalid_inbox_ack' });
      return true;
    }
    sendJson(res, 200, acknowledgeInbox(body));
    return true;
  }

  if (req.method === 'POST' && pathname === '/api/telemetry/ingest') {
    let body;
    try {
      body = JSON.parse((await readBody(req)).toString('utf8') || '{}');
    } catch (err) {
      if (err instanceof HttpError) throw err;
      sendJson(res, 400, { error: 'invalid_json' });
      return true;
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      sendJson(res, 400, { error: 'invalid_payload' });
      return true;
    }
    if (!VALID_LAYERS.has(body.layer) || !isNonEmptyString(body.module) || !isNonEmptyString(body.event) || !isNonEmptyString(body.status)) {
      sendJson(res, 400, { error: 'invalid_telemetry_fields' });
      return true;
    }
    if (!isOptionalString(body.task_id) || !isOptionalString(body.passport_id)) {
      sendJson(res, 400, { error: 'invalid_telemetry_ids' });
      return true;
    }
    if (telemetryNodeId) {
      const passport = body.passport_id && store.getPassport(body.passport_id);
      if (!passport || passport.node_id !== telemetryNodeId || passport.task_id !== body.task_id
        || !['issued', 'active'].includes(passport.status)
        || body.layer !== 'execution' || !body.module.startsWith('claude-')
        || (body.payload && Object.hasOwn(body.payload, 'total_tokens'))) {
        sendJson(res, 403, { error: 'telemetry_scope_denied' });
        return true;
      }
    }

    const pp = body.passport_id && store.getPassport(body.passport_id);
    if (pp && body.event === 'scope_redirected') queueMicrotask(() => { if (!isClosed()) supervision.tick(); });
    const requestId = body.payload?.request_id || body.payload?.req_id || body.request_id;
    const tokens = body.payload?.total_tokens;
    let duplicate = false;
    if (pp && body.task_id && body.task_id !== pp.task_id) {
      sendJson(res, 400, { error: 'meter_task_mismatch' });
      return true;
    }
    if (pp && body.layer === 'gateway' && (body.event === 'model_routed' || typeof tokens === 'number' || body.event === 'error')) {
      store.transaction(() => {
        const final = body.event !== 'model_routed';
        if (requestId) {
          const inserted = store.db.prepare('INSERT OR IGNORE INTO gateway_requests(passport_id,request_id,started_at) VALUES(?,?,?)').run(pp.id, requestId, Date.now());
          if (!final && !inserted.changes) duplicate = true;
          if (!final) {
            const old = store.db.prepare('SELECT metered_at FROM gateway_requests WHERE passport_id=? AND request_id=?').get(pp.id, requestId);
            if (old?.metered_at != null) duplicate = true;
          }
          if (final) {
            const change = store.db.prepare('UPDATE gateway_requests SET metered_at=?,tokens=? WHERE passport_id=? AND request_id=? AND metered_at IS NULL')
              .run(Date.now(), Math.max(0, Math.floor(tokens || 0)), pp.id, requestId);
            duplicate = !change.changes;
          }
        }
        if (final && !duplicate && Number.isFinite(tokens) && tokens > 0) {
          store.addPassportTokens(pp.id, tokens);
        }
      });
    }
    if (!duplicate) emitTelemetry(body);
    if (pp && body.layer === 'gateway') await settlement.flush(pp.id);
    res.writeHead(204);
    res.end();
    return true;
  }

  if (req.method === 'GET' && pathname.startsWith('/api/passports/')) {
    const passportId = decodeURIComponent(pathname.slice('/api/passports/'.length));
    const passport = store.getPassport(passportId);
    if (!passport) sendJson(res, 404, { error: 'not_found' });
    else sendJson(res, 200, passport);
    return true;
  }

  if (req.method === 'GET' && pathname === '/api/console/tasks') {
    const limit = Number(urlObj.searchParams.get('limit') ?? 25);
    const filter = urlObj.searchParams.get('filter') || 'all';
    const query = (urlObj.searchParams.get('q') || '').trim();
    if (!Number.isInteger(limit) || limit < 1 || limit > 100 || !['all', 'running', 'error', 'gate'].includes(filter)) {
      sendJson(res, 400, { error: 'invalid_task_query' });
      return true;
    }
    let before = null;
    const cursor = urlObj.searchParams.get('cursor');
    if (cursor) {
      try { before = JSON.parse(Buffer.from(cursor, 'base64url').toString()); } catch {}
      if (!Number.isSafeInteger(before?.updated_at) || typeof before?.id !== 'string') {
        sendJson(res, 400, { error: 'invalid_cursor' });
        return true;
      }
    }
    const rows = store.listRecentTasks(limit + 1, { filter, query, before });
    const tasks = rows.slice(0, limit);
    const last = tasks.at(-1);
    const next_cursor = rows.length > limit ? Buffer.from(JSON.stringify({ updated_at: last.updated_at, id: last.id })).toString('base64url') : null;
    sendJson(res, 200, { tasks, next_cursor });
    return true;
  }

  if (req.method === 'GET' && pathname.startsWith('/api/console/tasks/') && pathname.endsWith('/trace')) {
    const taskId = decodeURIComponent(pathname.slice('/api/console/tasks/'.length, -'/trace'.length));
    const trace = store.getTaskTrace(taskId);
    if (!trace) sendJson(res, 404, { error: 'not_found' });
    else sendJson(res, 200, trace);
    return true;
  }

  if (req.method === 'GET' && pathname.startsWith('/api/console/tasks/') && pathname.endsWith('/inspect')) {
    const taskId = decodeURIComponent(pathname.slice('/api/console/tasks/'.length, -'/inspect'.length));
    const task = store.getTask(taskId);
    if (!task) {
      sendJson(res, 404, { error: 'not_found' });
      return true;
    }
    const pp = store.db.prepare('SELECT * FROM passports WHERE task_id=? ORDER BY rowid DESC LIMIT 1').get(taskId) || null;
    const active = ['queued', 'dispatched', 'running', 'accepting'].includes(task.status);
    const inspection = active && pp ? await inspectPassport(pp) : { state: task.status };
    const nodeOnline = pp?.node_id === 'cloud' ? true : Boolean(nodes.get(pp?.node_id)?.online);
    const lastAt = inspection?.last_output_at || inspection?.started_at || pp?.created_at || task.updated_at || Date.now();
    const silentMs = Math.max(0, Date.now() - lastAt);
    const stalledHint = Boolean(task.status === 'running' && nodeOnline && silentMs >= (options.stallHintMs ?? 600000));
    sendJson(res, 200, {
      task_id: task.id,
      task_version: task.version,
      status: task.status,
      result_summary: task.result_summary,
      passport_id: pp?.id || null,
      node_id: pp?.node_id || null,
      node_online: nodeOnline,
      silent_ms: silentMs,
      stalled_hint: stalledHint,
      inspection
    });
    return true;
  }

  if (req.method === 'POST' && pathname.startsWith('/api/console/tasks/') && pathname.endsWith('/ask-nera')) {
    const taskId = decodeURIComponent(pathname.slice('/api/console/tasks/'.length, -'/ask-nera'.length));
    const task = store.getTask(taskId);
    if (!task) {
      sendJson(res, 404, { error: 'not_found' });
      return true;
    }
    let body = {};
    try { body = JSON.parse((await readBody(req)).toString('utf8') || '{}'); } catch {
      sendJson(res, 400, { error: 'invalid_json' });
      return true;
    }
    const pp = store.db.prepare('SELECT * FROM passports WHERE task_id=? ORDER BY rowid DESC LIMIT 1').get(taskId) || null;
    if (body.action_confirm) {
      if (body.action_confirm === 'abort') {
        if (task.long_task_id) {
          const freshLt = store.getTask(taskId);
          if (body.expected_version != null && freshLt?.version !== body.expected_version) {
            sendJson(res, 409, { error: 'version_conflict', task_version: freshLt?.version });
            return true;
          }
          const parent = manageLongTask(task.long_task_id, 'stop');
          sendJson(res, 200, { ok: true, applied: 'abort', long_task_id: parent.id });
          return true;
        }
        const tx = store.transaction(() => {
          const fresh = store.getTask(taskId);
          if (!fresh) return { notFound: true };
          if (body.expected_version != null && fresh.version !== body.expected_version) {
            return { conflict: true, task_version: fresh.version };
          }
          const list = store.db.prepare("SELECT id, node_id FROM passports WHERE task_id=? AND status IN ('issued','active')").all(taskId);
          const upd = store.db.prepare("UPDATE tasks SET version=version+1,status='failed',result_summary=?,updated_at=? WHERE id=? AND version=?")
            .run('工作台 Nera 止损停止', Date.now(), taskId, fresh.version);
          if (!upd.changes) return { conflict: true, task_version: store.getTask(taskId)?.version };
          for (const item of list) store.updatePassportStatus(item.id, 'aborted');
          return { list };
        });
        if (tx.notFound) return sendJson(res, 404, { error: 'not_found' });
        if (tx.conflict) return sendJson(res, 409, { error: 'version_conflict', task_version: tx.task_version });
        for (const item of tx.list) {
          lightWorker.abort?.(item.id, 'manual_stop');
          sendToNode(item.node_id, { type: 'task.abort', passport_id: item.id, reason: 'manual_stop' });
        }
        sendJson(res, 200, { ok: true, applied: 'abort', aborted_passports: tx.list.map((p) => p.id) });
        return true;
      }
      if (body.action_confirm === 'reroute') {
        const tx = store.transaction(() => {
          const fresh = store.getTask(taskId);
          if (!fresh) return { notFound: true };
          if (body.expected_version != null && fresh.version !== body.expected_version) {
            return { conflict: true, task_version: fresh.version };
          }
          const list = store.db.prepare("SELECT id, node_id FROM passports WHERE task_id=? AND status IN ('issued','active')").all(taskId);
          const latestPp = store.db.prepare('SELECT * FROM passports WHERE task_id=? ORDER BY rowid DESC LIMIT 1').get(taskId) || null;
          let avoid = [];
          try { avoid = JSON.parse(fresh.avoid_nodes || '[]'); } catch {}
          if (latestPp?.node_id && !avoid.includes(latestPp.node_id)) avoid.push(latestPp.node_id);
          const nextNode = latestPp?.node_id && fresh.target_node === latestPp.node_id ? 'auto' : fresh.target_node;
          const upd = store.db.prepare("UPDATE tasks SET status='queued',version=version+1,target_node=?,avoid_nodes=?,result_summary=?,next_run_at=0,updated_at=? WHERE id=? AND version=?")
            .run(nextNode, JSON.stringify(avoid), '工作台 Nera 介入：切换节点重跑', Date.now(), taskId, fresh.version);
          if (!upd.changes) return { conflict: true, task_version: store.getTask(taskId)?.version };
          for (const item of list) store.updatePassportStatus(item.id, 'revoked');
          return { list };
        });
        if (tx.notFound) return sendJson(res, 404, { error: 'not_found' });
        if (tx.conflict) return sendJson(res, 409, { error: 'version_conflict', task_version: tx.task_version });
        for (const item of tx.list) {
          lightWorker.abort?.(item.id, 'manual_reroute');
          sendToNode(item.node_id, { type: 'task.abort', passport_id: item.id, reason: 'manual_reroute' });
        }
        queueMicrotask(() => { if (!isClosed()) scheduler.tick().catch(() => {}); });
        sendJson(res, 200, { ok: true, applied: 'reroute' });
        return true;
      }
      if (body.action_confirm === 'supervise' && body.instruction) {
        const fresh = store.getTask(taskId);
        if (!fresh) return sendJson(res, 404, { error: 'not_found' });
        if (body.expected_version != null && fresh.version !== body.expected_version) {
          sendJson(res, 409, { error: 'version_conflict', task_version: fresh.version });
          return true;
        }
        const activePp = store.db.prepare("SELECT * FROM passports WHERE task_id=? AND status IN ('issued','active') ORDER BY rowid DESC LIMIT 1").get(taskId);
        if (!activePp) return sendJson(res, 409, { error: 'no_active_passport' });
        const reviewId = crypto.randomUUID();
        const queued = activePp.node_id === 'cloud'
          ? Boolean(lightWorker.supervise?.(activePp.id, { id: reviewId, action: 'redirect', instruction: String(body.instruction) })?.queued)
          : sendToNode(activePp.node_id, { type: 'task.supervise', task_id: fresh.id, passport_id: activePp.id, review_id: reviewId, action: 'redirect', instruction: String(body.instruction) });
        sendJson(res, 200, { ok: true, applied: 'supervise', queued, review_id: reviewId });
        return true;
      }
      sendJson(res, 400, { error: 'invalid_action_confirm' });
      return true;
    }
    const inspection = pp && ['running', 'dispatched', 'accepting'].includes(task.status) ? await inspectPassport(pp) : null;
    const recentErrs = store.db.prepare("SELECT event, module, payload_json, ts FROM telemetry_events WHERE task_id=? AND status='error' ORDER BY rowid DESC LIMIT 6").all(taskId);
    const userMessage = String(body.message || '请诊断这个任务当前的执行状态和卡点，并给出处置建议。').slice(0, 2000);
    const contextPayload = {
      task: { id: task.id, title: task.title, status: task.status, version: task.version, target_node: task.target_node, result_summary: task.result_summary },
      passport: pp ? { id: pp.id, node_id: pp.node_id, engine: pp.engine, model_group: pp.model_group, status: pp.status } : null,
      inspection: inspection ? { state: inspection.state, phase: inspection.phase, last_output_at: inspection.last_output_at, tail: (inspection.tail || []).slice(-25), recent: (inspection.recent || []).slice(-8) } : null,
      recent_errors: recentErrs
    };
    let reply = '';
    let suggested_action = { type: 'none', instruction: '', reason: '' };
    const magpieEndpoint = options.magpieUrl || process.env.MAGPIE_URL;
    const magpieClientKey = options.magpieKey || process.env.MAGPIE_CLIENT_KEY || '';
    if (typeof options.askNera === 'function') {
      const out = await options.askNera({ message: userMessage, history: body.history || [], context: contextPayload });
      reply = out?.reply || '';
      suggested_action = out?.suggested_action || suggested_action;
    } else if (magpieEndpoint) {
      const ctrlTask = store.createTask({
        source: 'nera_decision', target_node: 'cloud', status: 'running',
        title: 'Console ask-nera: ' + task.id, body: userMessage
      });
      const ctrlPp = store.createPassport({
        task_id: ctrlTask.id, node_id: 'cloud', engine: 'cloud-light',
        model_group: 'group/nera-brain', status: 'active', max_tokens: 0
      });
      let ok = false;
      try {
        const chatUrl = magpieEndpoint.replace(/\/$/, '') + (magpieEndpoint.endsWith('/chat/completions') ? '' : '/v1/chat/completions');
        const resp = await fetchImpl(chatUrl, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...(magpieClientKey ? { Authorization: `Bearer ${magpieClientKey}` } : {}),
            'X-Nera-Task-Id': ctrlTask.id,
            'X-Nera-Passport-Id': ctrlPp.id
          },
          body: JSON.stringify({
            model: 'group/nera-brain',
            tools: [],
            messages: [
              { role: 'system', content: '你是 Nera 运维总控。基于任务状态、Worker 实时输出和遥测错误，用简明中文诊断卡点，并在最后一行附加 JSON：{"suggested_action":{"type":"none|supervise|reroute|abort","instruction":"给worker的纠偏指令(仅supervise时填写)","reason":"简短原因"}}。' },
              ...(Array.isArray(body.history) ? body.history.slice(-6) : []),
              { role: 'user', content: `${userMessage}\n\n实时现场：\n${JSON.stringify(contextPayload)}` }
            ]
          })
        });
        const data = await resp.json();
        const raw = String(data?.choices?.[0]?.message?.content || data?.content?.[0]?.text || '');
        reply = raw;
        const jsonMatch = raw.match(/\{[\s\S]*"suggested_action"[\s\S]*\}\s*$/);
        if (jsonMatch) {
          try {
            const parsed = JSON.parse(jsonMatch[0]);
            const act = parsed?.suggested_action;
            if (act && ['none', 'supervise', 'reroute', 'abort'].includes(act.type)) {
              suggested_action = {
                type: act.type,
                instruction: String(act.instruction || ''),
                reason: String(act.reason || '')
              };
            }
          } catch {}
        }
        ok = Boolean(resp.ok && reply);
      } catch {} finally {
        store.completePassportIfActive(ctrlPp.id, ok ? 'completed' : 'expired');
        store.updateTaskStatus(ctrlTask.id, ok ? 'done' : 'failed');
      }
    }
    if (!reply) {
      const silentMin = inspection?.last_output_at ? Math.round((Date.now() - inspection.last_output_at) / 60000) : null;
      reply = [
        `任务当前状态：${task.status}（节点：${pp?.node_id || '未分配'}，阶段：${inspection?.phase || '未知'}）`,
        silentMin != null ? `最近输出距今：约 ${silentMin} 分钟` : null,
        recentErrs.length ? `最近错误：${recentErrs[0].module} / ${recentErrs[0].event}` : '暂无新增遥测错误。'
      ].filter(Boolean).join('\n');
      if (silentMin != null && silentMin >= 10) {
        suggested_action = { type: 'reroute', instruction: '', reason: 'Worker 超过 10 分钟无新输出，建议切换节点重跑或停止。' };
      }
    }
    sendJson(res, 200, { reply, suggested_action, task_version: task.version, passport_id: pp?.id || null, inspection });
    return true;
  }

  if (req.method === 'GET' && pathname === '/api/console/snapshot') {
    sendJson(res, 200, {
      nodes: getNodesSnapshot(),
      active_tasks: store.listActiveTasks(),
      recent_tasks: store.listRecentTasks(24),
      recent_events: store.getRecentTelemetryEvents(50),
      layer_states: store.getLayerStates(),
      long_tasks: longTasks.list(),
      model_groups: getModelGroupHealth()
    });
    return true;
  }

  if (req.method === 'GET' && pathname === '/api/console/stream') {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no'
    });
    res.write(`event: snapshot\ndata: ${JSON.stringify({
      long_tasks: longTasks.list(),
      nodes: getNodesSnapshot(),
      active_tasks: store.listActiveTasks(),
      recent_tasks: store.listRecentTasks(24),
      recent_events: store.getRecentTelemetryEvents(50),
      layer_states: store.getLayerStates()
    })}\n\n`);
    sseClients.add(res);
    const keepaliveTimer = setInterval(() => {
      try {
        res.write(': keepalive\n\n');
      } catch {
        clearInterval(keepaliveTimer);
        sseClients.delete(res);
      }
    }, 15000);
    if (typeof keepaliveTimer.unref === 'function') keepaliveTimer.unref();
    req.on('close', () => {
      clearInterval(keepaliveTimer);
      sseClients.delete(res);
    });
    return true;
  }

  return false;
}
