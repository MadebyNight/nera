import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

function isDirectEntry(metaUrl) {
  if (!process.argv[1]) return false;
  return path.resolve(fileURLToPath(metaUrl)) === path.resolve(process.argv[1]);
}

function readStdin() {
  try {
    return fs.readFileSync(0, 'utf8');
  } catch {
    return '';
  }
}

export async function reportClaudeHook(rawInput = readStdin(), env = process.env, fetchImpl = globalThis.fetch) {
  const cloudUrl = (env.NERA_CLOUD_URL || 'http://127.0.0.1:8787').replace(/\/$/, '');
  const apiToken = env.NERA_API_TOKEN || '';
  const taskId = env.NERA_TASK_ID || null;
  const passportId = env.NERA_PASSPORT_ID || null;

  let hookData = {};
  try {
    if (rawInput && rawInput.trim()) {
      hookData = JSON.parse(rawInput);
    }
  } catch {
    hookData = { raw: rawInput };
  }

  const hookName = hookData.hook_event_name || 'PreToolUse';
  const toolName = hookData.tool_name || hookData.subagent_type || 'claude-code';
  let event = 'tool_call';
  let status = 'running';

  if (hookName === 'SubagentStart') {
    event = 'activated';
  } else if (hookName === 'PermissionRequest') {
    event = 'permission_blocked';
    status = 'error';
  } else if (hookName === 'Stop') {
    event = 'completed';
    status = 'idle';
  }

  const headers = { 'Content-Type': 'application/json' };
  if (apiToken) headers.Authorization = `Bearer ${apiToken}`;

  try {
    await fetchImpl(`${cloudUrl}/api/telemetry/ingest`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        task_id: taskId,
        passport_id: passportId,
        layer: 'execution',
        module: `claude-${toolName}`,
        event,
        status,
        payload: { hook: hookName, tool_name: hookData.tool_name || null }
      }),
      signal: AbortSignal.timeout(2000)
    });
  } catch {
    // Silent failure (2s timeout) — never block Claude Code
  }
}

if (isDirectEntry(import.meta.url)) {
  reportClaudeHook().catch(() => {});
}
