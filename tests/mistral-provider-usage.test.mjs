import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = fileURLToPath(new URL('.', import.meta.url))
const previousDirectory = process.env.NERA_METERING_DIR
const previousRequire = process.env.NERA_FIXTURE_REQUIRE_SIDECAR
const receiptRoot = mkdtempSync(join(tmpdir(), 'nera-vendor-metering-'))
process.env.NERA_METERING_DIR = join(receiptRoot, 'receipts')
process.env.NERA_FIXTURE_REQUIRE_SIDECAR = '1'
after(() => {
  if (previousDirectory === undefined) delete process.env.NERA_METERING_DIR
  else process.env.NERA_METERING_DIR = previousDirectory
  if (previousRequire === undefined) delete process.env.NERA_FIXTURE_REQUIRE_SIDECAR
  else process.env.NERA_FIXTURE_REQUIRE_SIDECAR = previousRequire
  rmSync(receiptRoot, { recursive: true, force: true })
})
const provider = fileURLToPath(new URL('../gateway/providers/mistral-vibe/', import.meta.url))
const { AcpBridge } = await import(pathToFileURL(join(provider, 'src/acp/runtime.mjs')))

async function decode(response, stream) {
  if (!stream) return response.json()
  const result = { usage: undefined, tool_calls: [], content: '' }
  for (const line of (await response.text()).split('\n')) {
    if (!line.startsWith('data: ') || line === 'data: [DONE]') continue
    const value = JSON.parse(line.slice(6))
    if (value.usage) result.usage = value.usage
    for (const choice of value.choices || []) {
      if (choice.delta?.content) result.content += choice.delta.content
      for (const call of choice.delta?.tool_calls || []) result.tool_calls.push({ id: call.id, type: call.type, function: call.function })
    }
  }
  return { usage: result.usage, choices: [{ message: { content: result.content, tool_calls: result.tool_calls } }] }
}

for (const stream of [true, false]) {
  test(`production cumulative usage across three parks in one ACP prompt (stream=${stream})`, async () => {
    const work = mkdtempSync(join(tmpdir(), 'nera-production-usage-fixture-'))
    const home = join(work, 'empty-home')
    mkdirSync(home)
    const marker = join(work, 'acp-methods.jsonl')
    const acp = new AcpBridge({ apiKey: 'synthetic-fixture-only', options: {
      vibeAcpPath: process.execPath,
      vibeAcpArgs: [join(here, 'fixtures/mistral-provider/fake-vibe-acp.mjs'), join(here, 'fixtures/mistral-provider/session-usage.json'), marker],
      sourceVibeHome: home, sessionsDir: join(work, 'sessions'),
      firstOutputMs: 5000, idleMs: 5000, relayAfterMs: 5000,
    } })
    const messages = [{ role: 'user', content: 'synthetic production usage fixture' }]
    const tools = [{ type: 'function', function: { name: 'read', parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } } }]
    const got = []
    try {
      for (let index = 0; index < 4; index++) {
        const response = await acp.fetch('http://fixture/v1/chat/completions', {
          method: 'POST', headers: { 'content-type': 'application/json', 'x-session-id': 'synthetic-production-session' },
          body: JSON.stringify({ model: 'deepseek-v4-1-flash-1017', stream, tools, messages }),
        })
        const meteringId = response.headers.get('x-nera-metering-id')
        if (stream && process.env.NERA_FIXTURE_REQUIRE_SIDECAR === '1') {
          const started = JSON.parse(readFileSync(join(process.env.NERA_METERING_DIR, `${meteringId}.json`), 'utf8'))
          assert.equal(started.stage, 'running')
          assert.equal(started.status, 'running')
          assert.equal(started.available, false)
          assert.equal(started.reason, 'request_inflight')
        }
        const body = await decode(response, stream)
        let receipt
        if (meteringId && process.env.NERA_METERING_DIR) receipt = JSON.parse(readFileSync(join(process.env.NERA_METERING_DIR, `${meteringId}.json`), 'utf8'))
        got.push({ usage: body.usage, metering_id: meteringId, receipt })
        const message = body.choices[0].message
        if (index < 3) {
          assert.equal(message.tool_calls.length, 1)
          messages.push({ role: 'assistant', content: message.content || null, tool_calls: message.tool_calls })
          messages.push({ role: 'tool', tool_call_id: message.tool_calls[0].id, content: 'synthetic tool result' })
        }
      }
      const methods = readFileSync(marker, 'utf8').trim().split('\n').map((line) => JSON.parse(line))
      const observed = { stream, provider, prompt_requests: methods.filter((row) => row.method === 'session/prompt').length, responses: got }
      writeFileSync(join(work, 'responses.json'), `${JSON.stringify(observed, null, 2)}\n`)
      assert.equal(observed.prompt_requests, 1)
      assert.deepEqual(got.map((row) => row.usage?.completion_tokens), [1005, 173, 296, 0])
      if (process.env.NERA_FIXTURE_REQUIRE_SIDECAR === '1') {
        assert.deepEqual(got.map((row) => row.receipt.input_tokens), [15126, 124, 544, 0])
        assert.deepEqual(got.map((row) => row.receipt.output_tokens), [1005, 173, 296, 0])
        assert.deepEqual(got.map((row) => row.receipt.cache_read_input_tokens), [75520, 16384, 16640, 0])
        assert.equal(new Set(got.map((row) => row.receipt.acp_session_id)).size, 1)
        assert.equal(new Set(got.map((row) => row.metering_id)).size, 4)
        assert.ok(got.every((row) => row.receipt.available && row.receipt.status === 'completed'))
        assert.deepEqual(got.map((row) => row.usage.prompt_tokens), [16396, 16681, 17480, 17480])
      }
    } finally {
      await acp.dispose()
      rmSync(work, { recursive: true, force: true })
    }
  })
}

test('passport terminal marker stops its parked ACP child and releases only its watcher', async () => {
  const work = mkdtempSync(join(tmpdir(), 'nera-terminal-cancel-fixture-'))
  const home = join(work, 'empty-home')
  mkdirSync(home)
  const markerLog = join(work, 'acp-methods.jsonl')
  const acp = new AcpBridge({ apiKey: 'synthetic-cancel-fixture-only', options: {
    vibeAcpPath: process.execPath,
    vibeAcpArgs: [join(here, 'fixtures/mistral-provider/fake-vibe-acp.mjs'), join(here, 'fixtures/mistral-provider/session-usage.json'), markerLog],
    sourceVibeHome: home, sessionsDir: join(work, 'sessions'),
    firstOutputMs: 5000, idleMs: 5000, relayAfterMs: 5000,
  } })
  const tools = [{ type: 'function', function: { name: 'read', parameters: { type: 'object', properties: { path: { type: 'string' } } } } }]
  const waitFor = async (condition) => {
    const until = Date.now() + 2500
    while (!condition() && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 20))
    assert.ok(condition())
  }
  const fetchPark = async (key) => {
    const response = await acp.fetch('http://fixture/v1/chat/completions', {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-session-id': key },
      body: JSON.stringify({ model: 'deepseek-v4-1-flash-1017', stream: true, tools, messages: [{ role: 'user', content: 'synthetic parked tool' }] }),
    })
    await response.text()
    return JSON.parse(readFileSync(join(process.env.NERA_METERING_DIR, `${response.headers.get('x-nera-metering-id')}.json`), 'utf8'))
  }
  try {
    const first = await fetchPark('synthetic-cancel-a')
    const second = await fetchPark('synthetic-cancel-b')
    assert.notEqual(first.acp_session_id, second.acp_session_id)
    assert.equal(acp.stats.cancellationWatchers, 2)
    const directory = join(process.env.NERA_METERING_DIR, 'cancel')
    mkdirSync(directory, { recursive: true })
    writeFileSync(join(directory, `${first.acp_session_id}.json`), JSON.stringify({ version: 1, acp_session_id: second.acp_session_id, reason: 'passport_terminal' }))
    await new Promise((resolve) => setTimeout(resolve, 300))
    assert.equal(acp.stats.live, 2)
    writeFileSync(join(directory, `${first.acp_session_id}.json`), JSON.stringify({ version: 1, acp_session_id: first.acp_session_id, reason: 'passport_terminal', passport_id: 'synthetic-passport' }))
    await waitFor(() => acp.stats.live === 1 && acp.stats.cancellationWatchers === 1)
    await waitFor(() => readFileSync(markerLog, 'utf8').split('\n').some((line) => line && JSON.parse(line).method === 'process_exit' && JSON.parse(line).session_id === first.acp_session_id))
    const methods = readFileSync(markerLog, 'utf8').trim().split('\n').map((line) => JSON.parse(line))
    assert.equal(methods.filter((row) => row.method === 'process_exit' && row.session_id === second.acp_session_id).length, 0)
    writeFileSync(join(work, 'cancel-result.json'), `${JSON.stringify({ target: first.acp_session_id, unaffected: second.acp_session_id, remaining_watchers: acp.stats.cancellationWatchers, target_exit: true }, null, 2)}\n`)
  } finally {
    await acp.dispose()
    assert.equal(acp.stats.cancellationWatchers, 0)
    rmSync(work, { recursive: true, force: true })
  }
})
