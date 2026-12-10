import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
const tools = path.dirname(fileURLToPath(import.meta.url));
function fixture(t) {
 const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nera-startup-'));
 fs.mkdirSync(path.join(root, 'tools'));
 for (const f of ['memory-hook.mjs', 'memory-index.mjs']) fs.copyFileSync(path.join(tools, f), path.join(root, 'tools', f));
 fs.mkdirSync(path.join(root, 'memory')); fs.writeFileSync(path.join(root, 'memory/index.md'), '# index');
 t.after(() => fs.rmSync(root, { recursive: true, force: true }));
 const env = { ...process.env, AGENT_MEMORY_WORKSPACE: root, AGENT_MEMORY_DIR: path.join(root, 'memory'), TMP: root, TEMP: root, ORCA_TERMINAL_HANDLE: 'fixture', CODEBUDDY_SESSION_ID: 'new-session', CLAUDE_SESSION_ID: '', NODE_NO_WARNINGS: '1' };
 const hook = (event, session = 'new-session') => {
  const r = spawnSync(process.execPath, [path.join(root, 'tools/memory-hook.mjs')], { env: { ...env, CODEBUDDY_SESSION_ID: session }, encoding: 'utf8', input: JSON.stringify({ hook_event_name: event, cwd: root, prompt: '你好' }), timeout: 10000 });
  assert.equal(r.status, 0, r.stderr);
  // 没有可注入内容时 hook 不输出，这是正常行为；夹具里没有 conventions/assistant 文件，后几轮就是空的。
  return r.stdout.trim() ? JSON.parse(r.stdout).hookSpecificOutput.additionalContext : '';
 };
 return { root, env, hook };
}
test('every real startup and new session sees startup state, later prompts do not spam', t => {
 const f = fixture(t);
 assert.match(f.hook('SessionStart'), /启动\/恢复自检/);
 assert.match(f.hook('UserPromptSubmit'), /启动\/恢复自检/);
 assert.doesNotMatch(f.hook('UserPromptSubmit'), /启动\/恢复自检/);
 assert.match(f.hook('UserPromptSubmit', 'another-session'), /启动\/恢复自检/);
 assert.match(f.hook('SessionStart'), /启动\/恢复自检/);
});
test('same-day opening and weekend do not suppress restore snapshot check', t => {
 const f = fixture(t), local = path.join(f.root, 'machines/local/local');
 fs.mkdirSync(path.join(local, 'nera-health'), { recursive: true });
 fs.writeFileSync(path.join(local, 'workday.json'), JSON.stringify({ start: new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai' }).format(new Date()), lastCheckComplete: true }));
 fs.writeFileSync(path.join(local, 'nera-health/startup.json'), JSON.stringify({ generatedAt: new Date().toISOString(), complete: true, lines: ['已核异常0'] }));
 assert.match(f.hook('SessionStart'), /fresh/);
 assert.match(f.hook('SessionStart'), /今日已开工，仍核恢复状态/);
});
test('启动和普通提问不生成旧页面或处理历史待办', t => {
  const f = fixture(t);
  const old = path.join(f.root, 'machines/local/local/desk/inbox/logs/outbox');
  fs.mkdirSync(old, { recursive: true });
  const file = path.join(old, 'N1201-01.json');
  const original = JSON.stringify({ phase: 'queued', prompt: '历史测试要求' });
  fs.writeFileSync(file, original);
  for (const event of ['SessionStart', 'UserPromptSubmit']) {
    assert.doesNotMatch(f.hook(event), /desk\.mjs|qform|17318|历史测试要求/);
  }
  assert.equal(fs.readFileSync(file, 'utf8'), original);
  assert.deepEqual(fs.readdirSync(path.join(old, '..')), ['outbox']);
});
