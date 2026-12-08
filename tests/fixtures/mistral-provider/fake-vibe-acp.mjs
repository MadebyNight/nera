import { readFileSync, appendFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'

const fixture = JSON.parse(readFileSync(process.argv[2], 'utf8'))
const marker = process.argv[3]
const sessionId = randomUUID()
let buffer = ''
let mcp
let stopped = false
let seq = 1
const send = (value) => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...value })}\n`)
const notify = (method, params) => send({ method, params })
const record = (event) => marker && appendFileSync(marker, `${JSON.stringify(event)}\n`)
process.on('SIGTERM', () => {
  record({ method: 'process_exit', signal: 'SIGTERM', session_id: sessionId })
  process.exit(0)
})

async function tool() {
  if (new URL(mcp.url).hostname !== '127.0.0.1') throw new Error('Fixture only calls its local MCP bridge')
  const headers = { 'content-type': 'application/json' }
  for (const entry of mcp.headers || []) headers[entry.name] = entry.value
  const response = await fetch(mcp.url, {
    method: 'POST', headers,
    body: JSON.stringify({ jsonrpc: '2.0', id: seq++, method: 'tools/call', params: { name: 'read', arguments: { path: 'fixture.txt' } } }),
  })
  const result = await response.text()
  if (fixture.recordToolResults) record({ method: 'fixture/tool-result', session_id: sessionId, content: result })
}

function usage(round) {
  return { inputTokens: round.promptTokens, outputTokens: round.completionTokens, cachedReadTokens: round.cachedTokens }
}

async function prompt(id) {
  for (const round of fixture.rounds) {
    if (stopped) break
    notify('session/update', { sessionId, update: { sessionUpdate: 'usage_update', used: round.used, size: 1048576,
      _meta: { promptTokens: round.promptTokens, completionTokens: round.completionTokens, cachedTokens: round.cachedTokens } } })
    notify('session/update', { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'synthetic tool step' } } })
    await tool()
  }
  notify('session/update', { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'synthetic done' } } })
  send({ id, result: { stopReason: stopped ? 'cancelled' : 'end_turn', usage: usage(fixture.rounds.at(-1)) } })
}

async function dispatch(message) {
  record({ method: message.method || 'reply', session_id: sessionId })
  if (message.method === 'initialize') {
    send({ id: message.id, result: { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true } }, agentInfo: { name: 'synthetic-production-usage', version: '1' } } })
  } else if (message.method === 'session/new') {
    mcp = message.params.mcpServers.find((entry) => entry.type === 'http')
    send({ id: message.id, result: { sessionId } })
  } else if (message.method === 'session/prompt') {
    await prompt(message.id)
  } else if (message.method === 'session/cancel') {
    stopped = true
  }
}

process.stdin.setEncoding('utf8')
process.stdin.on('data', (part) => {
  buffer += part
  for (;;) {
    const at = buffer.indexOf('\n')
    if (at < 0) break
    const line = buffer.slice(0, at)
    buffer = buffer.slice(at + 1)
    if (line.trim()) dispatch(JSON.parse(line)).catch((error) => send({ error: { code: -32603, message: error.message } }))
  }
})
