import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_PROVIDER_METERING_DIR, readProviderSessionReceipt, isAcpSessionId,
  validateProviderMeteringReceipt, removeProviderMeteringReceipt, writeAtomicJson,
  writeProviderCancelMarker } from './provider-metering.mjs';

async function abortable(operation, signal) {
  let onAbort;
  try {
    return await Promise.race([
      Promise.resolve().then(() => { signal.throwIfAborted(); return operation(); }),
      new Promise((_, reject) => {
        onAbort = () => reject(signal.reason);
        if (signal.aborted) onAbort();
        else signal.addEventListener('abort', onAbort, { once: true });
      })
    ]);
  } finally { signal.removeEventListener('abort', onAbort); }
}

async function* responseBody(body, signal) {
  const iterator = body[Symbol.asyncIterator]();
  try {
    while (true) {
      const chunk = await abortable(() => iterator.next(), signal);
      if (chunk.done) return;
      signal.throwIfAborted();
      yield chunk.value;
    }
  } finally {
    if (signal.aborted) Promise.resolve().then(() => iterator.return?.()).catch(() => {});
  }
}

/**
 * Lightweight Node HTTP/SSE proxy in front of Magpie (3426 -> 3425).
 * Enforces Nera Passport validation (429 on missing/revoked/expired)
 * and meters both JSON and SSE streaming token usage to /api/telemetry/ingest.
 */
export function createNeraProxy(options = {}) {
  const upstreamUrl = (options.upstreamUrl || process.env.MAGPIE_UPSTREAM_URL || 'http://127.0.0.1:3425').replace(/\/$/, '');
  const cloudUrl = (options.cloudUrl || process.env.NERA_CLOUD_URL || 'http://127.0.0.1:8787').replace(/\/$/, '');
  const apiToken = options.apiToken ?? process.env.NERA_API_TOKEN ?? '';
  const magpieClientKey = options.magpieClientKey ?? process.env.MAGPIE_CLIENT_KEY ?? '';
  const fetchImpl = options.fetchImpl || globalThis.fetch;

  function cloudHeaders() {
    const h = { 'Content-Type': 'application/json' };
    if (apiToken) h.Authorization = `Bearer ${apiToken}`;
    return h;
  }

  const queueDir = options.spoolDir || process.env.NERA_GATEWAY_SPOOL_DIR || path.join(os.homedir(), '.local', 'state', 'nera', 'gateway-outbox');
  const providerMeteringDir = options.providerMeteringDir ?? process.env.NERA_PROVIDER_METERING_DIR ?? DEFAULT_PROVIDER_METERING_DIR;
  const sessionsDir = path.join(queueDir, 'sessions');
  const lifecycleNow = options.lifecycleNowFn ?? Date.now;
  const configuredPollMs = Number(options.lifecyclePollIntervalMs ?? 1000);
  const lifecyclePollMs = Number.isFinite(configuredPollMs) && configuredPollMs > 0 ? configuredPollMs : 1000;
  const configuredTimeoutMs = Number(options.lifecycleRequestTimeoutMs ?? 1500);
  const lifecycleTimeoutMs = Number.isFinite(configuredTimeoutMs) && configuredTimeoutMs > 0 ? configuredTimeoutMs : 1500;
  const terminalPassportStatuses = new Set(['completed', 'revoked', 'cancelled', 'aborted', 'superseded', 'failed', 'expired']);
  let closed = false, lifecycleTimer, lifecycleRunning = null;
  const lifecycleControllers = new Set(), requestControllers = new Set();
  const requestCompletions = new Set(), streamingReceipts = new Set();
  let retryTimer;
  let flushing = null;
  let sequence = 0;
  const active = new Set();
  const pendingReceipt = Symbol('pending_provider_receipt');
  function hasProviderMeteringEvidence(id) {
    return isAcpSessionId(id) && (fs.existsSync(path.join(providerMeteringDir, 'requests', id))
      || fs.existsSync(path.join(providerMeteringDir, id + '.json')));
  }
  function writeSpool(file, event) {
    writeAtomicJson(file, event);
  }
  function persist(event) {
    fs.mkdirSync(queueDir, {recursive:true, mode:0o700});
    const name = Date.now() + '-' + String(sequence++).padStart(6,'0') + '-' + crypto.randomUUID() + '.json';
    const dest = path.join(queueDir, name);
    writeSpool(dest, event);
    return dest;
  }
  function receiptEvent(event, receipt) {
    const generic = event._provider_metering?.generic_usage;
    const ok = event.event !== 'error' && event.payload.http_status >= 200
      && event.payload.http_status < 300 && (receipt.status === 'completed' || Boolean(generic));
    const genericInput = generic?.input_tokens || 0, genericOutput = generic?.output_tokens || 0;
    return {
      ...event, event: ok ? 'completed' : 'error', status: ok ? 'idle' : 'error',
      payload: {
        ...event.payload, metering_id: receipt.metering_id, metering_version: receipt.version,
        metering_source: receipt.source, metering_status: receipt.status, acp_session_id: receipt.acp_session_id,
        ...(receipt.acp_session_ids ? { acp_session_ids: receipt.acp_session_ids } : {}),
        ...(receipt.attempt_ids ? { metering_attempt_ids: receipt.attempt_ids } : {}),
        prompt_tokens: receipt.prompt_tokens + genericInput, input_tokens: receipt.input_tokens + genericInput, output_tokens: receipt.output_tokens + genericOutput,
        cache_read_input_tokens: receipt.cache_read_input_tokens, total_tokens: receipt.total_tokens + genericInput + genericOutput,
        ...(generic ? { metering_sources: [receipt.source, generic.provider], generic_input_tokens: genericInput, generic_output_tokens: genericOutput } : {}),
        ...(Object.hasOwn(receipt, 'context_tokens') ? { context_tokens: receipt.context_tokens } : {}),
        ...(!ok && !event.payload.error ? { error: 'provider_metering_error' } : {})
      }
    };
  }
  function registerSession(event, receipt, expiresAt) {
    if (closed) return;
    if (receipt.no_model_call && receipt.acp_session_id === null) return;
    if (receipt.acp_session_ids?.length > 1) {
      for (const session of receipt.acp_session_ids) registerSession(event, { ...receipt, acp_session_id: session, acp_session_ids: undefined }, expiresAt);
      return;
    }
    if (!isAcpSessionId(receipt.acp_session_id) || typeof event.passport_id !== 'string'
      || !event.passport_id || typeof event.task_id !== 'string' || !event.task_id) {
      throw new Error('provider_metering_invalid_session_route');
    }
    fs.mkdirSync(sessionsDir, { recursive: true, mode: 0o700 });
    const file = path.join(sessionsDir, receipt.acp_session_id + '.json');
    let existing;
    try { existing = JSON.parse(fs.readFileSync(file, 'utf8')); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    if (existing && (existing.version !== 1 || existing.acp_session_id !== receipt.acp_session_id
      || existing.passport_id !== event.passport_id || existing.task_id !== event.task_id)) {
      throw new Error('provider_metering_session_route_conflict');
    }
    if (existing?.cancelled_at != null) return;
    const expires_at = Number.isFinite(expiresAt) ? expiresAt : (existing?.expires_at ?? null);
    if (existing && existing.expires_at === expires_at) return;
    writeSpool(file, { version: 1, passport_id: event.passport_id, task_id: event.task_id,
      acp_session_id: receipt.acp_session_id, expires_at, created_at: existing?.created_at ?? lifecycleNow() });
  }
  async function readLifecyclePassport(passportId) {
    const controller = new AbortController();
    lifecycleControllers.add(controller);
    const timer = setTimeout(() => controller.abort(new Error('passport_lifecycle_timeout')), lifecycleTimeoutMs);
    try {
      return await abortable(async () => {
        const response = await fetchImpl(cloudUrl + '/api/passports/' + encodeURIComponent(passportId), {
          method: 'GET', headers: cloudHeaders(), signal: controller.signal
        });
        if (!response.ok) return null;
        return response.json();
      }, controller.signal);
    } catch { return null; }
    finally { clearTimeout(timer); lifecycleControllers.delete(controller); }
  }
  function pollLifecycle() {
    if (closed || lifecycleRunning || !fs.existsSync(queueDir)) return lifecycleRunning;
    lifecycleRunning = (async () => {
      // Initial receipt publication can follow the HTTP headers. Discover its
      // identity while the stream remains open, without finalizing any usage.
      for (const name of fs.readdirSync(queueDir).filter(name => name.endsWith('.json'))) {
        try {
          const event = JSON.parse(fs.readFileSync(path.join(queueDir, name), 'utf8'));
          const metering = event._provider_metering;
          if (metering?.version === 1 && ['pending', 'discovering'].includes(metering.state)) {
            registerSession(event, readProviderSessionReceipt(providerMeteringDir, metering.metering_id), metering.expires_at);
          }
        } catch { /* Missing/unavailable receipts remain in their accounting spool. */ }
      }
      if (!fs.existsSync(sessionsDir)) return;
      const byPassport = new Map();
      for (const name of fs.readdirSync(sessionsDir).filter(name => name.endsWith('.json'))) {
        let record;
        try { record = JSON.parse(fs.readFileSync(path.join(sessionsDir, name), 'utf8')); }
        catch { continue; }
        if (record.version !== 1 || !isAcpSessionId(record.acp_session_id)
          || name !== record.acp_session_id + '.json' || record.cancelled_at != null
          || typeof record.passport_id !== 'string' || !record.passport_id
          || typeof record.task_id !== 'string' || !record.task_id) continue;
        const records = byPassport.get(record.passport_id) || [];
        records.push(record);
        byPassport.set(record.passport_id, records);
      }
      await Promise.all([...byPassport].map(async ([passportId, records]) => {
        const passport = await readLifecyclePassport(passportId);
        // A supervision checkpoint is not a revocation. Only an explicit
        // terminal state from cloud can cancel the warm ACP session.
        if (closed || !passport || passport.id !== passportId) return;
        if (!terminalPassportStatuses.has(passport.status)) return;
        for (const record of records) {
          if (closed || passport.task_id !== record.task_id) continue;
          writeProviderCancelMarker(providerMeteringDir, record);
          writeSpool(path.join(sessionsDir, record.acp_session_id + '.json'), {
            ...record, cancelled_at: lifecycleNow(), terminal_status: passport.status
          });
        }
      }));
    })().finally(() => { lifecycleRunning = null; });
    return lifecycleRunning;
  }
  async function deliver(file) {
    if (closed || !fs.existsSync(file)) return false;
    if (active.has(file) || streamingReceipts.has(file)) return pendingReceipt;
    active.add(file);
    try {
      let stored = JSON.parse(fs.readFileSync(file, 'utf8'));
      let metering = stored._provider_metering;
      // The pre-header association is not proof that ACP handled a request.
      // After a crash, ordinary HTTP has no sidecar to discover. Close that
      // request as unobserved; confirmed ACP requests still wait for real usage.
      if (metering?.version === 1 && metering.state === 'discovering'
        && metering.protocol !== 'acp' && !hasProviderMeteringEvidence(metering.metering_id)) {
        const { _provider_metering, ...httpEvent } = stored;
        stored = { ...httpEvent, payload: { ...httpEvent.payload, usage_unobserved: true, total_tokens: 0 } };
        metering = null;
        writeSpool(file, stored);
      }
      if (metering) {
        let receipt;
        try {
          if (metering.version !== 1) throw new Error('provider_metering_invalid_spool_version');
          if (!['pending', 'discovering', 'resolved', 'acknowledged'].includes(metering.state)) throw new Error('provider_metering_invalid_spool_state');
          const observed = !['pending', 'discovering'].includes(metering.state)
            ? validateProviderMeteringReceipt(metering.receipt, metering.metering_id)
            : readProviderSessionReceipt(providerMeteringDir, metering.metering_id);
          registerSession(stored, observed, metering.expires_at);
          receipt = validateProviderMeteringReceipt(observed, metering.metering_id);
        } catch (error) {
          writeSpool(file, { ...stored, _provider_metering: { ...metering,
            last_error: error.message, last_checked_at: Date.now() } });
          return pendingReceipt;
        }
        if (metering.state === 'acknowledged') {
          removeProviderMeteringReceipt(providerMeteringDir, metering.metering_id);
          fs.unlinkSync(file);
          return true;
        }
        stored = receiptEvent(stored, receipt);
        stored._provider_metering = { version: 1, metering_id: metering.metering_id, state: 'resolved', receipt,
          expires_at: metering.expires_at ?? null, ...(metering.generic_usage ? { generic_usage: metering.generic_usage } : {}) };
        // Save the actual delta before posting. A crash after cloud acceptance
        // must not require the sidecar again or revert to cumulative usage.
        writeSpool(file, stored);
      }
      const { _provider_metering, _initialization_receipt, ...event } = stored;
      const signal = AbortSignal.timeout(2000);
      const result = await abortable(() => fetchImpl(cloudUrl + '/api/telemetry/ingest', {method:'POST', headers:cloudHeaders(),
        body:JSON.stringify(event), signal}), signal);
      if (metering) {
        if (result.status !== 204) return false;
        writeSpool(file, { ...stored, _provider_metering: { ...stored._provider_metering, state: 'acknowledged' } });
        removeProviderMeteringReceipt(providerMeteringDir, metering.metering_id);
      } else if (!result.ok) return false;
      if (_initialization_receipt) removeProviderMeteringReceipt(providerMeteringDir, _initialization_receipt);
      fs.unlinkSync(file);
      return true;
    } catch { return false; }
    finally { active.delete(file); }
  }
  function replay() {
    if (flushing || !fs.existsSync(queueDir)) return flushing;
    flushing = (async () => {
      for (const name of fs.readdirSync(queueDir).filter(n => n.endsWith('.json')).sort()) {
        // A missing receipt is local to one HTTP request. Other requests can
        // settle while it waits; cloud transport failures retain the backoff.
        if (await deliver(path.join(queueDir,name)) === false) break;
      }
    })().finally(() => { flushing = null; });
    return flushing;
  }

  async function validatePassport(passportId, taskId) {
    if (!passportId) return { ok: false, reason: 'missing_passport' };
    try {
      const signal = AbortSignal.timeout(1500);
      const pp = await abortable(async () => {
        const res = await fetchImpl(`${cloudUrl}/api/passports/${encodeURIComponent(passportId)}`, {
          method: 'GET', headers: cloudHeaders(), signal
        });
        return res.ok ? res.json() : null;
      }, signal);
      if (!pp) return { ok: false, reason: 'passport_not_found' };
      const active = pp.status === 'issued' || pp.status === 'active';
      const taskMatch = !taskId || pp.task_id === taskId;
      if (!active || !taskMatch) {
        return { ok: false, reason: 'passport_revoked_or_invalid' };
      }
      return { ok: true, passport: pp };
    } catch {
      return { ok: false, reason: 'cloud_unreachable' };
    }
  }

  function extractSseUsage(textBuffer) {
    let inputTokens = 0;
    let outputTokens = 0;
    let cacheReadTokens = 0;
    let hasUsage = false;
    let model = null;
    let error = null;
    let responseId = null;
    for (const line of textBuffer.split(/\r?\n/)) {
      if (!line.startsWith('data:')) continue;
      const raw = line.slice(5).trim();
      if (!raw || raw === '[DONE]') continue;
      try {
        const evt = JSON.parse(raw);
        const id = evt.message?.id || evt.response?.id || evt.id;
        if (typeof id === 'string') responseId = id;
        const upstreamError = evt.error || evt.response?.error;
        if (evt.type === 'error' || evt.type === 'response.failed' || upstreamError) {
          error = upstreamError?.code || upstreamError?.type || 'upstream_stream_error';
        }
        if (evt.message?.model) model = evt.message.model;
        if (evt.response?.model) model = evt.response.model;
        if (evt.model) model = evt.model;
        const u = evt.usage || evt.message?.usage || evt.response?.usage;
        if (u) {
          if ([u.input_tokens, u.prompt_tokens, u.output_tokens, u.completion_tokens,
            u.cache_read_input_tokens].some(value => typeof value === 'number')) hasUsage = true;
          if (typeof u.input_tokens === 'number') inputTokens = Math.max(inputTokens, u.input_tokens);
          if (typeof u.prompt_tokens === 'number') inputTokens = Math.max(inputTokens, u.prompt_tokens);
          if (typeof u.output_tokens === 'number') outputTokens = Math.max(outputTokens, u.output_tokens);
          if (typeof u.completion_tokens === 'number') outputTokens = Math.max(outputTokens, u.completion_tokens);
          const cached = u.cache_read_input_tokens ?? u.prompt_tokens_details?.cached_tokens ?? u.input_tokens_details?.cached_tokens;
          if (typeof cached === 'number') cacheReadTokens = Math.max(cacheReadTokens, cached);
        }
      } catch {}
    }
    return { inputTokens, outputTokens, cacheReadTokens, hasUsage, model, error, responseId };
  }

  const groupStats = new Map();
  function recordGroupResult(group, { ok, status, provider, fallback, error }) {
    const key = group || 'unknown';
    const cur = groupStats.get(key) || { group: key, ok_count: 0, error_count: 0, consecutive_errors: 0, last_status: null, last_ok: null, last_provider: null, last_fallback: false, last_error: null, last_at: null };
    cur.last_status = status ?? null;
    cur.last_ok = Boolean(ok);
    cur.last_provider = provider || cur.last_provider;
    cur.last_fallback = Boolean(fallback);
    cur.last_error = ok ? null : (error || ('http_' + (status || 'err')));
    cur.last_at = Date.now();
    if (ok) { cur.ok_count += 1; cur.consecutive_errors = 0; }
    else { cur.error_count += 1; cur.consecutive_errors += 1; }
    groupStats.set(key, cur);
  }
  const server = http.createServer(async (req, res) => {
    let finishRequest;
    const requestComplete = new Promise(resolve => { finishRequest = resolve; });
    requestCompletions.add(requestComplete);
    const upstreamController = new AbortController();
    requestControllers.add(upstreamController);
    const disconnect = () => upstreamController.abort(new Error('proxy_client_disconnected'));
    const responseClosed = () => { if (!res.writableEnded) disconnect(); };
    req.on('aborted', disconnect);
    res.on('close', responseClosed);
    let route;
    let finalQueued = false;
    let requestPayload;
    let meteringId = null;
    const requestedMeteringId = crypto.randomUUID();
    let pending = null;
    let passportExpiresAt = null;
    let receiptFile = null;
    let receiptBound = null;
    let usage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, hasUsage: false, model: null };
    let provider = null, fallback = null;
    let upstreamError = null;
    function bindRequestMetering(httpStatus) {
      if (meteringId === null && fs.existsSync(path.join(providerMeteringDir, 'requests', requestedMeteringId))) {
        try {
          const observed = readProviderSessionReceipt(providerMeteringDir, requestedMeteringId);
          // A failed ACP initialization may be followed by the Provider's
          // normal direct/API fallback; zero-work initialization is not ACP spend.
          if (!observed.no_model_call) meteringId = requestedMeteringId;
        } catch { meteringId = requestedMeteringId; /* Keep malformed/unavailable evidence for accounting recovery. */ }
      }
      if (meteringId !== null && receiptBound !== meteringId) {
        if (receiptFile) writeSpool(receiptFile, finalEvent(httpStatus));
        else receiptFile = persist(finalEvent(httpStatus));
        receiptBound = meteringId;
        streamingReceipts.add(receiptFile);
        try { registerSession(route, readProviderSessionReceipt(providerMeteringDir, meteringId), passportExpiresAt); } catch {}
        if (pending !== null && !res.destroyed) { res.write(pending); pending = null; }
      }
    }
    function finalEvent(httpStatus, error = null) {
      const ok = httpStatus >= 200 && httpStatus < 300 && !error;
      const payload = { ...requestPayload, http_status: httpStatus, model: usage.model, provider, fallback,
        ...(error ? { error } : {}) };
      if (meteringId !== null) {
        let genericProvider = provider && provider !== 'mistral-vibe' ? provider : null;
        if (usage.responseId) {
          try {
            const observed = readProviderSessionReceipt(providerMeteringDir, meteringId);
            if (observed.attempt_ids?.length) {
              const fromAcp = observed.attempt_ids.some(id =>
                ['chatcmpl-nera-', 'msg_nera-', 'resp_chatcmpl-nera-', 'resp_msg_nera-']
                  .some(prefix => usage.responseId === prefix + id));
              if (fromAcp) {
                genericProvider = null;
                if (provider && provider !== 'mistral-vibe') payload.header_provider = provider;
                payload.provider = 'mistral-vibe';
              } else {
                genericProvider ||= 'generic-final-response';
                if (provider === 'mistral-vibe') { payload.header_provider = provider; payload.provider = null; }
              }
              payload.metering_response_source = fromAcp ? 'mistral-vibe-acp' : 'generic';
              payload.response_id = usage.responseId;
            }
          } catch { /* Missing/unavailable receipts remain pending rather than guessed. */ }
        }
        payload.metering_id = meteringId;
        if (usage.hasUsage) Object.assign(payload, {
          raw_input_tokens: usage.inputTokens, raw_output_tokens: usage.outputTokens,
          raw_cache_read_input_tokens: usage.cacheReadTokens
        });
        return { ...route, event: ok ? 'completed' : 'error', status: ok ? 'idle' : 'error', payload,
          _provider_metering: { version: 1, metering_id: meteringId, state: 'pending', protocol: 'acp', expires_at: passportExpiresAt,
            ...(genericProvider && usage.hasUsage ? { generic_usage: { provider: genericProvider, input_tokens: usage.inputTokens, output_tokens: usage.outputTokens } } : {}) } };
      }
      return { ...route, event: ok ? 'completed' : 'error', status: ok ? 'idle' : 'error',
        payload: { ...payload, input_tokens: usage.inputTokens, output_tokens: usage.outputTokens,
          total_tokens: usage.inputTokens + usage.outputTokens },
        ...(fs.existsSync(path.join(providerMeteringDir, 'requests', requestedMeteringId)) ? { _initialization_receipt: requestedMeteringId } : {}) };
    }
    try {
      const urlPath = String(req.url || '/').split('?')[0];
      if (req.method === 'GET' && urlPath === '/health/groups') {
        const healthToken = options.healthToken || process.env.NERA_API_TOKEN || '';
        const auth = String(req.headers.authorization || '');
        const remote = String(req.socket?.remoteAddress || '');
        const isLoopback = remote === '127.0.0.1' || remote === '::1' || remote === '::ffff:127.0.0.1';
        if (healthToken ? auth !== `Bearer ${healthToken}` : !isLoopback) {
          res.writeHead(401, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'unauthorized' }));
          return;
        }
        const groups = Object.fromEntries(groupStats.entries());
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, groups }));
        return;
      }
      const passportId = req.headers['x-nera-passport-id'] || null;
      const taskId = req.headers['x-nera-task-id'] || null;
      const reqId = req.headers['x-request-id'] || crypto.randomUUID();

      const check = await validatePassport(passportId, taskId);
      if (!check.ok) {
        const body = JSON.stringify({ error: check.reason, passport_id: passportId });
        res.writeHead(429, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
        res.end(body);
        return;
      }
      passportExpiresAt = Number.isFinite(check.passport.expires_at) ? check.passport.expires_at : null;

      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const rawBody = Buffer.concat(chunks);

      let modelGroup = check.passport.model_group || 'unknown';
      try {
        const parsed = JSON.parse(rawBody.toString('utf8') || '{}');
        if (parsed.model) modelGroup = parsed.model;
      } catch {}

      route = {task_id:taskId || check.passport.task_id, passport_id:passportId, layer:'gateway', module:'nera-proxy'};
      requestPayload = { request_id:String(reqId), model_group:modelGroup, path:req.url,
        ...(['supervision', 'long_task_review'].includes(req.headers['x-nera-request-purpose']) ? { request_purpose: req.headers['x-nera-request-purpose'] } : {}) };
      const started = persist({...route, event:'model_routed', status:'running', payload:requestPayload});
      // A receipt before forwarding lets control wait for the matching usage event before settling a task.
      if (!await deliver(started)) {
        persist({...route, event:'error', status:'error', payload:{...requestPayload, total_tokens:0, error:'meter_registration_unavailable', http_status:503}});
        finalQueued = true;
        res.writeHead(503, {'Content-Type':'application/json'}); res.end(JSON.stringify({error:'meter_registration_unavailable'})); return;
      }
      // The durable association exists before forwarding, including the cold
      // interval before Magpie/Provider can return any response headers.
      receiptFile = persist({ ...route, event: 'error', status: 'error',
        payload: { ...requestPayload, error: 'proxy_response_not_observed', http_status: 502 },
        _provider_metering: { version: 1, metering_id: requestedMeteringId, state: 'discovering', protocol: 'unknown', expires_at: passportExpiresAt } });
      streamingReceipts.add(receiptFile);

      const forwardHeaders = { ...req.headers };
      delete forwardHeaders.host;
      delete forwardHeaders['content-length'];
      // Bind accounting before Magpie can send an early keepalive and freeze
      // response headers. Every provider attempt keeps its own delta below it.
      forwardHeaders['x-nera-metering-id'] = requestedMeteringId;
      if (magpieClientKey) {
        forwardHeaders.authorization = `Bearer ${magpieClientKey}`;
        forwardHeaders['x-api-key'] = magpieClientKey;
      }

      const upstreamRes = await abortable(() => fetchImpl(upstreamUrl + req.url, {
        method:req.method, headers:forwardHeaders, body:['GET','HEAD'].includes(req.method) ? undefined : rawBody,
        signal: upstreamController.signal
      }), upstreamController.signal);
      const headers = {};
      upstreamRes.headers.forEach((v,k) => {
        if (!['content-length','transfer-encoding','content-encoding','connection'].includes(k.toLowerCase())) headers[k] = v;
      });
      meteringId = upstreamRes.headers.get('x-nera-metering-id');
      provider = upstreamRes.headers.get('x-magpie-provider') || upstreamRes.headers.get('x-upstream-provider') || null;
      bindRequestMetering(upstreamRes.status);
      if (meteringId === null) writeSpool(receiptFile, {
        ...finalEvent(upstreamRes.status, 'proxy_response_not_observed'),
        _provider_metering: { version: 1, metering_id: requestedMeteringId, state: 'discovering', protocol: 'http', expires_at: passportExpiresAt }
      });
      if (meteringId !== null) headers['x-nera-metering-id'] = meteringId;
      res.writeHead(upstreamRes.status, headers);
      const streaming = (headers['content-type'] || '').includes('text/event-stream');
      let fallbackRaw = upstreamRes.headers.get('x-magpie-fallback') ?? upstreamRes.headers.get('x-upstream-fallback');
      fallback = fallbackRaw === null ? null : (['1','true','yes'].includes(fallbackRaw.toLowerCase()) ? true : (['0','false','no'].includes(fallbackRaw.toLowerCase()) ? false : null));
      let lineBuffer = '';
      const decoder = new TextDecoder();
      const jsonChunks = [];
      function addUsage(piece) {
        const sample = extractSseUsage(piece);
        usage.inputTokens = Math.max(usage.inputTokens,sample.inputTokens);
        usage.outputTokens = Math.max(usage.outputTokens,sample.outputTokens);
        usage.cacheReadTokens = Math.max(usage.cacheReadTokens,sample.cacheReadTokens);
        usage.hasUsage ||= sample.hasUsage;
        if (sample.error) upstreamError = sample.error;
        if (sample.responseId) usage.responseId = sample.responseId;
        if (sample.model) usage.model = sample.model;
      }
      if (upstreamRes.body) {
        for await (const chunk of responseBody(upstreamRes.body, upstreamController.signal)) {
          bindRequestMetering(upstreamRes.status);
          if (streaming) res.write(chunk);
          else if (meteringId !== null) res.write(chunk);
          else { if (pending !== null) res.write(pending); pending = Buffer.from(chunk); }
          if (streaming) {
            lineBuffer += decoder.decode(chunk,{stream:true});
            const end = lineBuffer.lastIndexOf('\n');
            if (end >= 0) { addUsage(lineBuffer.slice(0,end+1)); lineBuffer=lineBuffer.slice(end+1); }
          } else jsonChunks.push(Buffer.from(chunk));
        }
      }
      bindRequestMetering(upstreamRes.status);
      if (streaming) addUsage(lineBuffer + decoder.decode());
      else {
        try {
          const json = JSON.parse(Buffer.concat(jsonChunks).toString('utf8'));
          if (json.error) upstreamError = json.error?.code || json.error?.type || 'upstream_response_error';
          const u = json.usage || {};
          usage = {inputTokens:Number(u.input_tokens ?? u.prompt_tokens ?? 0), outputTokens:Number(u.output_tokens ?? u.completion_tokens ?? 0),
            cacheReadTokens:Number(u.cache_read_input_tokens ?? u.prompt_tokens_details?.cached_tokens ?? u.input_tokens_details?.cached_tokens ?? 0),
            hasUsage: Boolean(json.usage), model:json.model || null, responseId: typeof json.id === 'string' ? json.id : null};
          if (!provider && typeof json.provider === 'string') provider = json.provider;
          if (fallback === null && typeof json.fallback === 'boolean') fallback = json.fallback;
        } catch {}
      }
      const ok = upstreamRes.ok && !upstreamError;
      recordGroupResult(modelGroup, { ok, status: upstreamRes.status, provider, fallback, error: upstreamError });
      const event = finalEvent(upstreamRes.status, upstreamError || (ok ? null : 'upstream_http_' + upstreamRes.status));
      const file = receiptFile || persist(event);
      if (receiptFile) {
        writeSpool(receiptFile, event);
        streamingReceipts.delete(receiptFile);
      }
      finalQueued = true;
      // Receipt registration already made this request visible to cloud's
      // settlement fence. Response flow does not wait for the sidecar or cloud ACK.
      if (meteringId !== null) res.end();
      await deliver(file);
      if (meteringId === null) res.end(pending || undefined);
    } catch (err) {
      if (route && !finalQueued) {
        try {
          recordGroupResult(requestPayload?.model_group, { ok: false, status: 502, error: err.message });
          bindRequestMetering(502);
          const event = finalEvent(502, err.message);
          const file = receiptFile || persist(event);
          if (receiptFile) {
            writeSpool(receiptFile, event);
            streamingReceipts.delete(receiptFile);
          }
          finalQueued = true;
          if (meteringId !== null && res.headersSent && !res.writableEnded) res.end();
          await deliver(file);
        } catch {}
      }
      if (!res.headersSent) {
        res.writeHead(502, { 'Content-Type': 'application/json' });
      }
      if (!res.writableEnded) {
        res.end(JSON.stringify({ error: 'proxy_error', message: err.message }));
      }
    } finally {
      req.removeListener('aborted', disconnect);
      res.removeListener('close', responseClosed);
      requestControllers.delete(upstreamController);
      if (receiptFile) streamingReceipts.delete(receiptFile);
      requestCompletions.delete(requestComplete);
      finishRequest();
    }
  });

  async function start(port = Number(process.env.NERA_PROXY_PORT || 3426), host = process.env.NERA_PROXY_HOST || '127.0.0.1') {
    closed = false;
    await new Promise((resolve) => server.listen(port, host, resolve));
    replay();
    retryTimer = setInterval(replay, options.retryIntervalMs || 3000);
    retryTimer.unref?.();
    pollLifecycle()?.catch(() => {});
    lifecycleTimer = setInterval(() => { pollLifecycle()?.catch(() => {}); }, lifecyclePollMs);
    lifecycleTimer.unref?.();
    const addr = server.address();
    return { port: typeof addr === 'object' ? addr.port : port, host };
  }

  async function stop() {
    closed = true;
    clearInterval(retryTimer);
    clearInterval(lifecycleTimer);
    for (const controller of requestControllers) controller.abort(new Error('proxy_stopped'));
    for (const controller of lifecycleControllers) controller.abort(new Error('proxy_stopped'));
    if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await Promise.allSettled([...requestCompletions]);
    await lifecycleRunning?.catch(() => {});
    await flushing?.catch(() => {});
  }

  return { server, start, stop, replay, pollLifecycle };
}

if (process.argv[1] && path.resolve(fileURLToPath(import.meta.url)) === path.resolve(process.argv[1])) {
  const proxy = createNeraProxy();
  proxy.start().then(({ host, port }) => {
    console.log(`[nera-proxy] listening on http://${host}:${port}`);
  });
}
