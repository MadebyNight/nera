export const DEFAULT_MAX_STEPS = 5;
export const FINAL_CONVERGENCE_INSTRUCTION =
  '工具预算已用尽。请只基于已经收集到的证据立即给出最终结论；不要再请求工具调用。';

function usageTotal(usage = {}) {
  return (usage.prompt_tokens || usage.input_tokens || 0) + (usage.completion_tokens || usage.output_tokens || 0);
}

function messageContent(data) {
  const choice = data?.choices?.[0];
  return choice?.message?.content ?? data?.content?.[0]?.text ?? '';
}

function toolCallsOf(data) {
  const choice = data?.choices?.[0];
  const message = choice?.message;
  if (Array.isArray(message?.tool_calls) && message.tool_calls.length) return message.tool_calls;
  // OpenAI-compatible legacy single function call.
  if (message?.function_call) return [{ id: 'fc_' + Date.now(), type: 'function', function: message.function_call }];
  return [];
}

function parseArguments(raw) {
  if (raw == null || raw === '') return {};
  if (typeof raw === 'object') return raw;
  try { return JSON.parse(raw); } catch { return {}; }
}

// OpenAI-compatible tool loop. It keeps calling the model while tool_calls are
// emitted, then forces a final tools:[] turn when the step budget is spent.
export async function runBrainLoop({
  messages = [],
  tools = [],
  broker = null,
  fetchImpl = globalThis.fetch,
  magpieUrl = process.env.MAGPIE_URL || 'http://127.0.0.1:3426',
  magpieKey = process.env.MAGPIE_CLIENT_KEY || '',
  model = 'group/nera-brain',
  maxSteps = DEFAULT_MAX_STEPS,
  taskId = '',
  passportId = '',
  purpose = 'brain',
  signal,
  requestTimeoutMs = 30000,
  headers = {},
  finalInstruction = FINAL_CONVERGENCE_INSTRUCTION,
  onToolCall = null
} = {}) {
  if (!Array.isArray(messages) || !messages.length) throw new Error('brain_messages_required');
  const steps = Number.isInteger(maxSteps) && maxSteps > 0 ? maxSteps : DEFAULT_MAX_STEPS;
  const endpoint = magpieUrl.replace(/\/$/, '') + '/v1/chat/completions';
  const baseHeaders = { 'Content-Type': 'application/json',
    ...(magpieKey ? { Authorization: 'Bearer ' + magpieKey } : {}),
    ...(taskId ? { 'X-Nera-Task-Id': taskId } : {}),
    ...(passportId ? { 'X-Nera-Passport-Id': passportId } : {}),
    ...(purpose ? { 'X-Nera-Request-Purpose': purpose } : {}),
    ...headers };
  let tokensUsed = 0;
  let toolCallCount = 0;
  const history = [...messages];
  const invoked = [];

  async function request({ useTools }) {
    signal?.throwIfAborted();
    let timer;
    let timedOut = false;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => {
        timedOut = true;
        reject(Object.assign(new Error('brain_request_timeout'), { code: 'brain_request_timeout', retryable: true }));
      }, Math.max(1, requestTimeoutMs));
    });
    try {
      const response = await Promise.race([
        Promise.resolve().then(() => fetchImpl(endpoint, {
          method: 'POST', headers: baseHeaders, signal,
          body: JSON.stringify({
            model,
            messages: history,
            ...(useTools && tools.length ? { tools } : {})
          })
        })),
        timeout
      ]);
      if (!response?.ok) {
        const errText = await response.text?.().catch?.(() => '') || '';
        throw new Error('brain_upstream_' + (response?.status || 'unavailable') + (errText ? ': ' + String(errText).slice(0, 300) : ''));
      }
      const data = await response.json();
      tokensUsed += usageTotal(data?.usage);
      return data;
    } finally {
      clearTimeout(timer);
      if (timedOut) signal?.throwIfAborted?.();
    }
  }

  for (let step = 0; step < steps; step += 1) {
    const data = await request({ useTools: true });
    const calls = toolCallsOf(data);
    if (!calls.length) {
      return { content: messageContent(data), steps: step + 1, messages: history,
        tool_calls: toolCallCount, invoked, tokens_used: tokensUsed, converged: false, used_tools: invoked.length > 0 };
    }
    history.push({ role: 'assistant', content: messageContent(data) || null, tool_calls: calls });
    for (const call of calls) {
      const name = call?.function?.name || call?.name || 'unknown';
      const args = parseArguments(call?.function?.arguments ?? call?.arguments);
      let outcome;
      if (broker && typeof broker.run === 'function') outcome = await broker.run(name, args);
      else outcome = { ok: false, error: { code: 'tool_broker_unavailable', message: 'no tool broker configured' } };
      toolCallCount += 1;
      invoked.push({ name, arguments: args, ok: Boolean(outcome?.ok) });
      try { onToolCall?.({ name, arguments: args, outcome }); } catch {}
      history.push({
        role: 'tool',
        tool_call_id: call.id || call?.function?.name || name,
        name,
        content: JSON.stringify(outcome?.ok ? outcome.result : { error: outcome?.error })
      });
    }
  }

  // Step budget exhausted: one final tools:[] turn forces convergence.
  history.push({ role: 'user', content: finalInstruction });
  const finalData = await request({ useTools: false });
  return { content: messageContent(finalData), steps, messages: history, tool_calls: toolCallCount,
    invoked, tokens_used: tokensUsed, converged: true, forced_final: true, used_tools: invoked.length > 0 };
}
