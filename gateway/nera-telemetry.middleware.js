/**
 * Magpie telemetry and Passport validation middleware.
 * Exports { onRequest, onResponse } hooks compatible with Magpie middleware pipeline.
 */

export function createNeraTelemetryMiddleware(options = {}) {
  const cloudUrl = (options.cloudUrl ?? process.env.NERA_CLOUD_URL ?? 'http://127.0.0.1:8787').replace(/\/$/, '');
  const apiToken = options.apiToken ?? process.env.NERA_API_TOKEN ?? '';
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const failOpen = Boolean(options.failOpen);
  const requirePassport = options.requirePassport ?? true;
  const revokedCache = new Map(); // passport_id -> { blocked: boolean, checkedAt: number, permanent?: boolean, taskId?: string, modelGroup?: string }
  const CACHE_TTL_MS = options.cacheTtlMs ?? 2000;

  function authHeaders() {
    const headers = { 'Content-Type': 'application/json' };
    if (apiToken) headers.Authorization = `Bearer ${apiToken}`;
    return headers;
  }

  function postTelemetryAsync(payload) {
    try {
      const promise = fetchImpl(`${cloudUrl}/api/telemetry/ingest`, {
        method: 'POST',
        headers: authHeaders(),
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(2000)
      });
      if (promise && typeof promise.catch === 'function') {
        promise.catch(() => {});
      }
    } catch {
      // Never block gateway traffic on telemetry failure
    }
  }

  async function validatePassport(passportId, taskId, modelGroup, supervision = false) {
    if (!passportId) return !requirePassport;
    const cached = revokedCache.get(passportId);
    if (cached) {
      if (cached.permanent) return false;
      if (Date.now() - cached.checkedAt < CACHE_TTL_MS) {
        if (cached.blocked) return false;
        if (taskId && cached.taskId && cached.taskId !== taskId) return false;
        if (!supervision && modelGroup && modelGroup !== 'unknown' && cached.modelGroup && cached.modelGroup !== modelGroup) return false;
        return true;
      }
    }
    try {
      const res = await fetchImpl(`${cloudUrl}/api/passports/${encodeURIComponent(passportId)}`, {
        method: 'GET',
        headers: authHeaders(),
        signal: AbortSignal.timeout(1500)
      });
      if (!res.ok) {
        if (res.status === 404) {
          revokedCache.set(passportId, { blocked: true, checkedAt: Date.now(), permanent: true });
          return false;
        }
        return failOpen;
      }
      const data = await res.json();
      const allowedStatus = data.status === 'issued' || data.status === 'active';
      const blocked = !allowedStatus;
      revokedCache.set(passportId, {
        blocked,
        checkedAt: Date.now(),
        permanent: blocked,
        taskId: data.task_id,
        modelGroup: data.model_group
      });
      if (blocked) return false;
      if (taskId && data.task_id && data.task_id !== taskId) return false;
      if (!supervision && modelGroup && modelGroup !== 'unknown' && data.model_group && data.model_group !== modelGroup) return false;
      return true;
    } catch {
      return failOpen;
    }
  }

  async function onRequest(ctx) {
    const headers = ctx.headers || ctx.req?.headers || {};
    const taskId = headers['x-nera-task-id'] || headers['X-Nera-Task-Id'] || null;
    const passportId = headers['x-nera-passport-id'] || headers['X-Nera-Passport-Id'] || null;
    const modelGroup = ctx.model || ctx.body?.model || 'unknown';

    const supervision = (headers['x-nera-request-purpose'] || headers['X-Nera-Request-Purpose']) === 'supervision' && modelGroup === 'group/nera-brain';
    const valid = await validatePassport(passportId, taskId, modelGroup, supervision);
    if (!valid) {
      const errCode = passportId ? 'passport_revoked_or_invalid' : 'missing_passport';
      if (typeof ctx.abort === 'function') {
        ctx.abort(429, { error: errCode, passport_id: passportId });
      }
      return {
        blocked: true,
        status: 429,
        body: { error: errCode, passport_id: passportId }
      };
    }

    postTelemetryAsync({
      task_id: taskId,
      passport_id: passportId,
      layer: 'gateway',
      module: 'magpie-router',
      event: 'model_routed',
      status: 'running',
      payload: { model_group: modelGroup }
    });

    return { blocked: false };
  }

  async function onResponse(ctx) {
    const headers = ctx.headers || ctx.req?.headers || {};
    const taskId = headers['x-nera-task-id'] || headers['X-Nera-Task-Id'] || null;
    const passportId = headers['x-nera-passport-id'] || headers['X-Nera-Passport-Id'] || null;
    const requestId = headers['x-request-id'] || ctx.requestId || null;
    const usage = ctx.usage || ctx.response?.usage || {};
    const inputTokens = Number(usage.input_tokens ?? usage.prompt_tokens ?? 0);
    const outputTokens = Number(usage.output_tokens ?? usage.completion_tokens ?? 0);
    const totalTokens = inputTokens + outputTokens;

    const provider = ctx.provider || ctx.upstream?.provider || 'unknown';
    const model = ctx.resolvedModel || ctx.response?.model || ctx.model || 'unknown';
    const fallback = Boolean(ctx.fallback);

    if (passportId && totalTokens > 0) {
      const existing = revokedCache.get(passportId);
      if (!existing?.permanent) {
        revokedCache.delete(passportId);
      }
    }

    postTelemetryAsync({
      task_id: taskId,
      passport_id: passportId,
      layer: 'gateway',
      module: 'magpie-router',
      event: 'completed',
      status: 'idle',
      payload: {
        request_id: requestId,
        provider,
        model,
        fallback,
        input_tokens: inputTokens,
        output_tokens: outputTokens,
        total_tokens: totalTokens
      }
    });
  }

  return { onRequest, onResponse, clearCache: () => revokedCache.clear() };
}

const defaultMiddleware = createNeraTelemetryMiddleware();
export const onRequest = defaultMiddleware.onRequest;
export const onResponse = defaultMiddleware.onResponse;
export default defaultMiddleware;
