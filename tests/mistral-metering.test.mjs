import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createResponseMetering } from '../gateway/providers/mistral-vibe/src/acp/metering.mjs'

const oldDirectory = process.env.NERA_METERING_DIR
const directory = mkdtempSync(join(tmpdir(), 'nera-metering-contract-'))
process.env.NERA_METERING_DIR = directory
after(() => {
  if (oldDirectory === undefined) delete process.env.NERA_METERING_DIR
  else process.env.NERA_METERING_DIR = oldDirectory
  rmSync(directory, { recursive: true, force: true })
})
const turn = (total) => ({ totalUsage: total, contextTokens: 20000, updateUsage() {} })
const counts = (inputTokens, outputTokens, cachedReadTokens) => ({ inputTokens, outputTokens, cachedReadTokens })

test('each HTTP response advances the billing baseline while context stays independent', () => {
  const conv = { sessionId: 'acp-session-a' }
  const first = createResponseMetering(conv, turn(counts(100, 10, 50)))
  const a = first.finish()
  const second = createResponseMetering(conv, turn(counts(200, 20, 120)))
  const b = second.finish()
  assert.equal(a.total_tokens, 60)
  assert.equal(b.prompt_tokens, 100)
  assert.equal(b.input_tokens, 30)
  assert.equal(b.output_tokens, 10)
  assert.equal(b.cache_read_input_tokens, 70)
  assert.equal(b.total_tokens, 40)
  assert.equal(b.context_tokens, 20000)
  assert.equal(first.finish(), a)
  assert.deepEqual(JSON.parse(readFileSync(join(process.env.NERA_METERING_DIR, `${second.id}.json`), 'utf8')), b)
  assert.ok(readdirSync(process.env.NERA_METERING_DIR).every((name) => name.endsWith('.json')))
})

test('an explicit new ACP session gets a zero baseline even when counters grow', () => {
  const conv = { sessionId: 'acp-session-a' }
  createResponseMetering(conv, turn(counts(100, 10, 50))).finish()
  conv.sessionId = 'acp-session-b'
  const value = createResponseMetering(conv, turn(counts(200, 20, 120))).finish()
  assert.equal(value.prompt_tokens, 200)
  assert.equal(value.input_tokens, 80)
  assert.equal(value.output_tokens, 20)
  assert.equal(value.acp_session_id, 'acp-session-b')
})

test('a falling count in the same ACP session is unavailable, never an inferred reset', () => {
  const conv = { sessionId: 'acp-session-a' }
  createResponseMetering(conv, turn(counts(100, 10, 50))).finish()
  const value = createResponseMetering(conv, turn(counts(80, 12, 50))).finish()
  assert.equal(value.available, false)
  assert.equal(value.reason, 'cumulative_counter_regression')
  assert.equal('input_tokens' in value, false)
  assert.equal('total_tokens' in value, false)
})

test('missing input metadata remains missing and does not invent a zero baseline', () => {
  const conv = { sessionId: 'acp-session-a' }
  const first = createResponseMetering(conv, turn({ outputTokens: 10, cachedReadTokens: 50 })).finish()
  assert.equal(first.available, false)
  assert.equal(first.reason, 'missing_usage_counters')
  assert.equal('input_tokens' in first, false)
  const second = createResponseMetering(conv, turn(counts(100, 20, 50))).finish()
  assert.equal(second.available, false)
  assert.equal(second.reason, 'missing_previous_usage_counters')
  const third = createResponseMetering(conv, turn(counts(200, 30, 100))).finish()
  assert.equal(third.available, true)
  assert.equal(third.total_tokens, 60)
})

test('error receipts preserve measured partial spend and explicit unavailability', () => {
  const known = createResponseMetering({ sessionId: 'acp-session-a' }, turn(counts(100, 10, 50))).finish('error', 'client_closed_stream')
  assert.equal(known.status, 'error')
  assert.equal(known.available, true)
  assert.equal(known.total_tokens, 60)
  const unknown = createResponseMetering().finish('error', 'spawn_failed')
  assert.equal(unknown.status, 'error')
  assert.equal(unknown.available, false)
  assert.equal(unknown.reason, 'missing_acp_session')
  assert.equal('total_tokens' in unknown, false)
})

test('cached input cannot exceed the measured prompt increment', () => {
  const value = createResponseMetering({ sessionId: 'acp-session-a' }, turn(counts(100, 10, 120))).finish()
  assert.equal(value.available, false)
  assert.equal(value.reason, 'cache_exceeds_prompt_increment')
  assert.equal('input_tokens' in value, false)
})
