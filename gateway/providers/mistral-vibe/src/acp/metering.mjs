import { randomUUID } from 'node:crypto'
import { mkdirSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const fields = ['inputTokens', 'outputTokens', 'cachedReadTokens']
const validCount = (value) => Number.isSafeInteger(value) && value >= 0

export function meteringDirectory() {
  return process.env.NERA_METERING_DIR || '/config/magpie/nera-metering'
}

function writeReceipt(id, value, requestId) {
  const directory = meteringDirectory()
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  const temporary = join(directory, `${id}.${process.pid}.tmp`)
  writeFileSync(temporary, `${JSON.stringify(value)}\n`, { encoding: 'utf8', mode: 0o600, flag: 'wx' })
  renameSync(temporary, join(directory, `${id}.json`))
  if (requestId) {
    // A Magpie HTTP request can try more than one account/ACP session. Keep
    // each attempt separately; a later try must not overwrite earlier spend.
    const attempts = join(directory, 'requests', requestId)
    mkdirSync(attempts, { recursive: true, mode: 0o700 })
    const staged = join(attempts, `${id}.${process.pid}.tmp`)
    writeFileSync(staged, `${JSON.stringify(value)}\n`, { encoding: 'utf8', mode: 0o600, flag: 'wx' })
    renameSync(staged, join(attempts, `${id}.json`))
  }
}

// The ordinary API usage remains the client's context gauge. This receipt is
// independently measured spend since the previous HTTP response, including
// all model calls before a client-tool park. An ACP session ID, never a falling
// counter, identifies a new cumulative counter epoch.
export function createResponseMetering(conv, turn, requestedId, { noModelCall = false } = {}) {
  const id = randomUUID()
  const requestId = typeof requestedId === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(requestedId) ? requestedId : null
  const sessionId = conv?.sessionId ?? null
  const startedAt = Date.now()
  const firstResponse = conv?.meteringSessionId !== sessionId || conv?.meteringUsage === undefined
  const baseline = firstResponse
    ? { inputTokens: 0, outputTokens: 0, cachedReadTokens: 0 }
    : { ...conv.meteringUsage }
  if (turn) {
    turn.previousUsage = baseline
    turn.updateUsage(turn.totalUsage)
  }
  let receipt
  writeReceipt(id, {
    version: 1, metering_id: id, acp_session_id: sessionId,
    source: 'mistral-vibe-acp', stage: 'running', status: 'running',
    started_at: startedAt,
    ...(noModelCall ? { no_model_call: true } : {}),
    available: false, reason: 'request_inflight',
  }, requestId)
  return {
    id: requestId || id,
    attemptId: id,
    headers: { 'X-Nera-Metering-Id': requestId || id },
    finish(status = 'completed', failureReason) {
      if (receipt) return receipt
      const total = noModelCall ? { inputTokens: 0, outputTokens: 0, cachedReadTokens: 0 } : { ...turn?.totalUsage }
      let reason = !sessionId && !noModelCall ? 'missing_acp_session' : undefined
      if (!reason && fields.some((field) => !validCount(total[field]))) reason = 'missing_usage_counters'
      if (!reason && fields.some((field) => !validCount(baseline[field]))) reason = 'missing_previous_usage_counters'
      if (!reason && fields.some((field) => total[field] < baseline[field])) reason = 'cumulative_counter_regression'
      const prompt = reason ? undefined : total.inputTokens - baseline.inputTokens
      const output = reason ? undefined : total.outputTokens - baseline.outputTokens
      const cached = reason ? undefined : total.cachedReadTokens - baseline.cachedReadTokens
      if (!reason && cached > prompt) reason = 'cache_exceeds_prompt_increment'
      const value = {
        version: 1,
        metering_id: id,
        acp_session_id: sessionId,
        source: 'mistral-vibe-acp',
        started_at: startedAt,
        ...(noModelCall ? { no_model_call: true } : {}),
        stage: 'final',
        status,
        available: !reason,
        ...(reason ? { reason } : {
          prompt_tokens: prompt,
          input_tokens: prompt - cached,
          output_tokens: output,
          cache_read_input_tokens: cached,
          total_tokens: prompt - cached + output,
        }),
        ...(validCount(turn?.contextTokens) ? { context_tokens: turn.contextTokens } : {}),
        ...(failureReason ? { failure_reason: failureReason } : {}),
      }
      writeReceipt(id, value, requestId)
      if (conv && sessionId) {
        conv.meteringSessionId = sessionId
        // Retain missing fields as missing. The next response cannot invent a
        // zero baseline for a response whose usage was not available.
        conv.meteringUsage = total
      }
      receipt = value
      return value
    },
  }
}
