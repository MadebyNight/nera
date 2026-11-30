import http from 'node:http';
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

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

  function postTelemetry(payload) {
    try {
      const p = fetchImpl(`${cloudUrl}/api/telemetry/ingest`, {
        method: 'POST',
        headers: cloudHeaders(),
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(2000)
      });
      if (p && typeof p.catch === 'function') p.catch(() => {});
    } catch {}
  }

  async function validatePassport(passportId, taskId) {
    if (!passportId) return { ok: false, reason: 'missing_passport' };
    try {
      const res = await fetchImpl(`${cloudUrl}/api/passports/${encodeURIComponent(passportId)}`, {
        method: 'GET',
        headers: cloudHeaders(),
        signal: AbortSignal.timeout(1500)
      });
      if (!res.ok) return { ok: false, reason: 'passport_not_found' };
      const pp = await res.json();
      const active = pp.status === 'issued' || pp.status === 'active';
      const notExpired = typeof pp.expires_at !== 'number' || pp.expires_at > Date.now();
      const underBudget = !(pp.max_tokens > 0 && pp.used_tokens >= pp.max_tokens);
      const taskMatch = !taskId || pp.task_id === taskId;
      if (!active || !notExpired || !underBudget || !taskMatch) {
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
    let model = null;
    for (const line of textBuffer.split(/\r?\n/)) {
      if (!line.startsWith('data:')) continue;
      const raw = line.slice(5).trim();
      if (!raw || raw === '[DONE]') continue;
      try {
        const evt = JSON.parse(raw);
        if (evt.message?.model) model = evt.message.model;
        if (evt.model) model = evt.model;
        const u = evt.usage || evt.message?.usage;
        if (u) {
          if (typeof u.input_tokens === 'number') inputTokens = Math.max(inputTokens, u.input_tokens);
          if (typeof u.prompt_tokens === 'number') inputTokens = Math.max(inputTokens, u.prompt_tokens);
          if (typeof u.output_tokens === 'number') outputTokens = Math.max(outputTokens, u.output_tokens);
          if (typeof u.completion_tokens === 'number') outputTokens = Math.max(outputTokens, u.completion_tokens);
        }
      } catch {}
    }
    return { inputTokens, outputTokens, totalTokens: inputTokens + outputTokens, model };
  }

  const server = http.createServer(async (req, res) => {
    try {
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

      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const rawBody = Buffer.concat(chunks);

      let modelGroup = check.passport.model_group || 'unknown';
      try {
        const parsed = JSON.parse(rawBody.toString('utf8') || '{}');
        if (parsed.model) modelGroup = parsed.model;
      } catch {}

      postTelemetry({
        task_id: taskId || check.passport.task_id,
        passport_id: passportId,
        layer: 'gateway',
        module: 'nera-proxy',
        event: 'model_routed',
        status: 'running',
        payload: { model_group: modelGroup, path: req.url }
      });

      const forwardHeaders = { ...req.headers };
      delete forwardHeaders.host;
      delete forwardHeaders['content-length'];
      if (magpieClientKey) {
        forwardHeaders.authorization = `Bearer ${magpieClientKey}`;
        forwardHeaders['x-api-key'] = magpieClientKey;
      }

      const upstreamRes = await fetchImpl(`${upstreamUrl}${req.url}`, {
        method: req.method,
        headers: forwardHeaders,
        body: req.method === 'GET' || req.method === 'HEAD' ? undefined : rawBody
      });

      const respHeaders = {};
      upstreamRes.headers.forEach((v, k) => {
        if (k.toLowerCase() !== 'transfer-encoding' && k.toLowerCase() !== 'content-length') {
          respHeaders[k] = v;
        }
      });
      res.writeHead(upstreamRes.status, respHeaders);

      const contentType = upstreamRes.headers.get('content-type') || '';
      const respChunks = [];
      if (upstreamRes.body) {
        for await (const chunk of upstreamRes.body) {
          res.write(chunk);
          respChunks.push(Buffer.from(chunk));
        }
      }
      res.end();

      const respText = Buffer.concat(respChunks).toString('utf8');
      let usage = { inputTokens: 0, outputTokens: 0, totalTokens: 0, model: modelGroup };
      if (contentType.includes('text/event-stream')) {
        usage = extractSseUsage(respText);
      } else {
        try {
          const json = JSON.parse(respText);
          const u = json.usage || {};
          const inp = Number(u.input_tokens ?? u.prompt_tokens ?? 0);
          const out = Number(u.output_tokens ?? u.completion_tokens ?? 0);
          usage = { inputTokens: inp, outputTokens: out, totalTokens: inp + out, model: json.model || modelGroup };
        } catch {}
      }

      postTelemetry({
        task_id: taskId || check.passport.task_id,
        passport_id: passportId,
        layer: 'gateway',
        module: 'nera-proxy',
        event: 'completed',
        status: 'idle',
        payload: {
          request_id: reqId,
          model: usage.model || modelGroup,
          input_tokens: usage.inputTokens,
          output_tokens: usage.outputTokens,
          total_tokens: usage.totalTokens
        }
      });
    } catch (err) {
      if (!res.headersSent) {
        res.writeHead(502, { 'Content-Type': 'application/json' });
      }
      if (!res.writableEnded) {
        res.end(JSON.stringify({ error: 'proxy_error', message: err.message }));
      }
    }
  });

  async function start(port = Number(process.env.NERA_PROXY_PORT || 3426), host = process.env.NERA_PROXY_HOST || '127.0.0.1') {
    await new Promise((resolve) => server.listen(port, host, resolve));
    const addr = server.address();
    return { port: typeof addr === 'object' ? addr.port : port, host };
  }

  async function stop() {
    if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }

  return { server, start, stop };
}

if (process.argv[1] && path.resolve(fileURLToPath(import.meta.url)) === path.resolve(process.argv[1])) {
  const proxy = createNeraProxy();
  proxy.start().then(({ host, port }) => {
    console.log(`[nera-proxy] listening on http://${host}:${port}`);
  });
}
