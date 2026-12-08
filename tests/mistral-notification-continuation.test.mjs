import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { AcpBridge } from '../gateway/providers/mistral-vibe/src/acp/runtime.mjs';
import { createResponseMetering } from '../gateway/providers/mistral-vibe/src/acp/metering.mjs';
import { readProviderSessionReceipt, readProviderMeteringReceipt, removeProviderMeteringReceipt } from '../gateway/provider-metering.mjs';

const fixtures = fileURLToPath(new URL('./fixtures/mistral-provider/', import.meta.url));

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nera-notification-'));
  const previous = process.env.NERA_METERING_DIR;
  process.env.NERA_METERING_DIR = path.join(root, 'receipts');
  t.after(() => {
    if (previous === undefined) delete process.env.NERA_METERING_DIR; else process.env.NERA_METERING_DIR = previous;
    fs.rmSync(root, { recursive: true, force: true });
  });
  return root;
}

test('a trailing background notification resumes the same ACP and reaches the pending tool exactly once', async t => {
  const root = fixture(t);
  const data = JSON.parse(fs.readFileSync(path.join(fixtures, 'session-usage.json'), 'utf8'));
  data.recordToolResults = true;
  const usageFile = path.join(root, 'usage.json');
  fs.writeFileSync(usageFile, JSON.stringify(data));
  const home = path.join(root, 'home'); fs.mkdirSync(home);
  const methodsFile = path.join(root, 'methods.jsonl');
  const bridge = new AcpBridge({ apiKey: 'fixture-only', options: {
    vibeAcpPath: process.execPath,
    vibeAcpArgs: [path.join(fixtures, 'fake-vibe-acp.mjs'), usageFile, methodsFile],
    sourceVibeHome: home, sessionsDir: path.join(root, 'sessions'), firstOutputMs: 5000, idleMs: 5000, relayAfterMs: 5000
  } });
  const messages = [{ role: 'user', content: 'Synthetic source inspection' }];
  const tools = [{ type: 'function', function: { name: 'read', parameters: { type: 'object', properties: { path: { type: 'string' } } } } }];
  const sessions = [];
  try {
    for (let index = 0; index < 4; index++) {
      const response = await bridge.fetch('http://fixture/v1/chat/completions', { method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Session-Id': 'same-session-notification' },
        body: JSON.stringify({ model: 'deepseek-v4-1-flash-1017', stream: false, messages, tools })
      });
      const body = await response.json();
      const receipt = readProviderMeteringReceipt(process.env.NERA_METERING_DIR, response.headers.get('x-nera-metering-id'));
      sessions.push(receipt.acp_session_id);
      if (index < 3) {
        const message = body.choices[0].message;
        messages.push({ role: 'assistant', content: message.content || null, tool_calls: message.tool_calls });
        messages.push({ role: 'tool', tool_call_id: message.tool_calls[0].id, content: 'Synthetic source result ' + index });
        if (index === 0) messages.push({ role: 'user', content: '<task-notification>background-notification-sentinel</task-notification>' });
      }
    }
    assert.equal(new Set(sessions).size, 1, 'notification caused a cold session rebuild');
    const records = fs.readFileSync(methodsFile, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    assert.equal(records.filter(record => record.method === 'session/new').length, 1);
    const toolResults = records.filter(record => record.method === 'fixture/tool-result');
    assert.equal(toolResults.length, 3);
    assert.equal(toolResults.filter(record => JSON.stringify(record.content).includes('background-notification-sentinel')).length, 1);
    assert.match(JSON.stringify(toolResults[0].content), /Synthetic source result 0/);
  } finally { await bridge.dispose(); }
});

test('request-bound metering keeps separate retry attempts and accounts for both ACP sessions', t => {
  fixture(t);
  const requestId = randomUUID();
  const sessionA = randomUUID(), sessionB = randomUUID();
  const turn = totalUsage => ({ totalUsage, contextTokens: 20000, updateUsage() {} });
  const first = createResponseMetering({ sessionId: sessionA }, turn({ inputTokens: 100, outputTokens: 10, cachedReadTokens: 50 }), requestId);
  assert.equal(first.id, requestId);
  assert.equal(readProviderSessionReceipt(process.env.NERA_METERING_DIR, requestId).status, 'running');
  first.finish('error', 'retryable_provider_error');
  const second = createResponseMetering({ sessionId: sessionB }, turn({ inputTokens: 200, outputTokens: 20, cachedReadTokens: 100 }), requestId);
  assert.equal(readProviderSessionReceipt(process.env.NERA_METERING_DIR, requestId).status, 'running');
  second.finish();
  const receipt = readProviderMeteringReceipt(process.env.NERA_METERING_DIR, requestId);
  assert.equal(receipt.total_tokens, 180);
  assert.equal(receipt.input_tokens, 150);
  assert.equal(receipt.output_tokens, 30);
  assert.deepEqual(new Set(receipt.acp_session_ids), new Set([sessionA, sessionB]));
  assert.deepEqual(new Set(receipt.attempt_ids), new Set([first.attemptId, second.attemptId]));
  removeProviderMeteringReceipt(process.env.NERA_METERING_DIR, requestId);
  assert.equal(fs.existsSync(path.join(process.env.NERA_METERING_DIR, 'requests', requestId)), false);
  assert.equal(fs.existsSync(path.join(process.env.NERA_METERING_DIR, first.attemptId + '.json')), false);
  assert.equal(fs.existsSync(path.join(process.env.NERA_METERING_DIR, second.attemptId + '.json')), false);
});

test('a failed initialization before any model prompt does not poison a later successful ACP attempt', t => {
  fixture(t);
  const requestId = randomUUID();
  const initial = createResponseMetering(undefined, undefined, requestId, { noModelCall: true });
  initial.finish('error', 'initialize_failed');
  const zero = readProviderMeteringReceipt(process.env.NERA_METERING_DIR, requestId);
  assert.equal(zero.no_model_call, true);
  assert.equal(zero.acp_session_id, null);
  assert.equal(zero.total_tokens, 0);
  const sessionId = randomUUID();
  createResponseMetering({ sessionId }, { totalUsage: { inputTokens: 100, outputTokens: 10, cachedReadTokens: 50 }, updateUsage() {} }, requestId).finish();
  const actual = readProviderMeteringReceipt(process.env.NERA_METERING_DIR, requestId);
  assert.equal(actual.total_tokens, 60);
  assert.equal(actual.acp_session_id, sessionId);
  assert.deepEqual(actual.acp_session_ids, [sessionId]);
  assert.equal(actual.attempt_ids.length, 2);
});
