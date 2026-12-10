#!/usr/bin/env node
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { execFileSync, execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const CLOCK_DIRECTORY = path.join(ROOT, '.cache', 'session-end-clock');
export const END_GRACE_MS = 30 * 60000;
const id = value => typeof value === 'string' && value.length > 0 && value.length <= 256;
const identityKeys = ['runtimeId', 'sourceIncarnation', 'handle', 'executionHostId', 'ptyId', 'incarnationId', 'worktreeId', 'paneKey'];
const sameIdentity = (a, b) => identityKeys.every(key => id(a?.[key]) && a[key] === b?.[key]);
const clockPath = (handle, directory) => path.join(directory, createHash('sha256').update(handle).digest('hex') + '.json');

/** Public terminal identity is required; the first prompt binds the root before it can launch tools. */
export function hookIdentity(receipt, env) {
  const t = receipt?.result?.terminal;
  const identity = { runtimeId: receipt?._meta?.runtimeId, sourceIncarnation: env.ORCA_RUNTIME_SOURCE_INCARNATION,
    handle: t?.handle, executionHostId: t?.executionHostId, ptyId: t?.ptyId, incarnationId: t?.incarnationId,
    worktreeId: t?.worktreeId, paneKey: t ? t.tabId + ':' + t.leafId : null };
  if (receipt?.ok !== true || receipt.result?.partial || receipt.result?.truncated || receipt.result?.incomplete
    || receipt.result?.error || receipt.result?.errors?.length || receipt.result?.warnings?.length
    || !identityKeys.every(key => id(identity[key])) || !id(t?.tabId) || !id(t?.leafId)
    || identity.runtimeId !== identity.sourceIncarnation
    || identity.executionHostId !== 'local' || identity.handle !== env.ORCA_TERMINAL_HANDLE
    || identity.worktreeId !== env.ORCA_WORKTREE_ID || identity.paneKey !== env.ORCA_PANE_KEY) return null;
  return identity;
}

export function advanceClock(previous, identity, event, rootSessionId, nowMs) {
  if (!identity && previous?.version === 1) {
    return { ...previous, phase: 'cancelled', endedObservedAt: null, revision: randomUUID() };
  }
  const sameProcess = previous?.version === 1 && sameIdentity(previous.identity, identity);
  const generation = event?.generation_id;
  const sessionId = sameProcess && id(previous.sessionId) ? previous.sessionId
    : id(rootSessionId) ? rootSessionId
      : event?.hook_event_name === 'UserPromptSubmit' && id(generation) && id(event.session_id) ? event.session_id : null;
  const base = { version: 1, identity, sessionId, generationId: null, phase: 'cancelled',
    backgroundUnknown: !id(sessionId) || (sameProcess ? previous.backgroundUnknown !== false : false),
    startedObservedAt: null, endedObservedAt: null, revision: randomUUID() };
  if (!identity || !Number.isFinite(nowMs) || !id(sessionId)) return base;
  const validPrevious = sameProcess && previous.sessionId === sessionId && id(previous.generationId)
    && ['running', 'ended', 'cancelled'].includes(previous.phase)
    && Number.isFinite(previous.startedObservedAt) && previous.startedObservedAt <= nowMs;
  const current = validPrevious ? previous : base;
  const cancel = () => ({ ...current, phase: 'cancelled', endedObservedAt: null, revision: randomUUID() });
  // A different session on the same PTY must not silently take over its root binding.
  if (event?.session_id !== sessionId || (id(rootSessionId) && rootSessionId !== sessionId)) {
    return { ...cancel(), backgroundUnknown: true };
  }
  if (!id(generation)) return cancel();
  if (event.hook_event_name === 'UserPromptSubmit') {
    if (validPrevious && current.generationId === generation && current.phase !== 'running') return cancel();
    return { ...base, generationId: generation, phase: 'running', startedObservedAt: nowMs };
  }
  if (event.hook_event_name === 'Stop') {
    if (event.stop_hook_active === true) return cancel();
    if (!validPrevious || current.generationId !== generation || current.phase !== 'running') return current;
    // This is hook receipt time, NOT the model's native end timestamp.
    return { ...current, phase: 'ended', endedObservedAt: nowMs, revision: randomUUID() };
  }
  if (event.hook_event_name === 'PreToolUse') {
    const tool = typeof event.tool_name === 'string' ? event.tool_name.split(/__|\./).at(-1) : null;
    const backgroundUnknown = current.backgroundUnknown || !tool || !event.tool_input
      || typeof event.tool_input !== 'object' || Array.isArray(event.tool_input)
      || event.tool_input.run_in_background === true || ['Agent', 'Task'].includes(tool);
    // Normal synchronous work before the first Stop has no end timer; resumed work after Stop stays cancelled.
    if (validPrevious && current.generationId === generation && current.phase === 'running') {
      return { ...current, backgroundUnknown, revision: randomUUID() };
    }
    return { ...cancel(), backgroundUnknown };
  }
  return cancel();
}

export function readSessionClock(handle, directory = CLOCK_DIRECTORY) {
  const file = clockPath(handle, directory), lock = file + '.lock';
  try {
    if (fs.existsSync(file + '.invalid')) return { reason: 'hook 计时争用/写入失败后已持久失效，保留' };
    if (fs.existsSync(lock)) return { reason: 'hook 计时写入未完成/失败，保留' };
    const clock = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (fs.existsSync(lock) || fs.existsSync(file + '.invalid')) return { reason: 'hook 计时正在变化或已失效，保留' };
    return { clock };
  } catch (error) {
    return { reason: error.code === 'ENOENT' ? '无局部根会话 hook 计时，保留' : 'hook 计时读取失败或状态损坏，保留' };
  }
}

export function clockReviewReason(clock, terminal, runtimeId, nowMs) {
  if (clock?.version !== 1 || !id(clock.revision) || !id(clock.sessionId) || !id(clock.generationId)
    || !identityKeys.every(key => id(clock.identity?.[key]))) return 'hook 计时 ID/版本/状态未知，保留';
  const i = clock.identity;
  if (!id(runtimeId) || i.runtimeId !== runtimeId || i.executionHostId !== 'local'
    || i.handle !== terminal.handle || i.executionHostId !== terminal.executionHostId
    || i.ptyId !== terminal.ptyId || i.incarnationId !== terminal.incarnationId
    || i.worktreeId !== terminal.worktreeId || i.paneKey !== terminal.tabId + ':' + terminal.leafId) return 'hook runtime/host/PTY/incarnation 身份不匹配，保留';
  if (clock.backgroundUnknown !== false) return 'hook 已观察到背景工具/子会话或背景状态未知，保留';
  if (clock.phase !== 'ended' || !Number.isFinite(clock.startedObservedAt) || !Number.isFinite(clock.endedObservedAt)
    || clock.startedObservedAt > clock.endedObservedAt || clock.endedObservedAt > nowMs) return '无配对本轮 Stop 或计时已取消/未知，保留';
  if (nowMs - clock.endedObservedAt < END_GRACE_MS) return '首次观察本轮结束未满 30 分钟，保留';
  return null;
}

function queryTerminal(handle, env) {
  const cli = env.ORCA_CLI_COMMAND || (env.ORCA_DEV_REPO_ROOT ? 'orca-dev' : 'orca');
  return JSON.parse(execFileSync(cli, ['terminal', 'show', '--terminal', handle, '--json'],
    { encoding: 'utf8', timeout: 2000, maxBuffer: 1024 * 1024, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }));
}

/** A failed transaction leaves its lock as a fail-closed marker; it never blocks the user's command. */
export function recordHook(event, { env = process.env, directory = CLOCK_DIRECTORY, query = queryTerminal, nowMs = Date.now() } = {}) {
  const handle = env.ORCA_TERMINAL_HANDLE, root = env.SESSION_END_CLOCK_SESSION_ID;
  if (!id(handle)) return false;
  const file = clockPath(handle, directory), lock = file + '.lock', temporary = file + '.' + randomUUID() + '.tmp';
  try {
    fs.mkdirSync(directory, { recursive: true });
    if (fs.existsSync(file + '.invalid')) return false;
    fs.mkdirSync(lock);
    let previous = null;
    try {
      previous = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (previous?.version !== 1) throw new Error('Unknown clock version');
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
    let identity = null;
    try { identity = hookIdentity(query(handle, env), env); } catch {}
    const clock = advanceClock(previous, identity, event, root, nowMs);
    fs.writeFileSync(temporary, JSON.stringify(clock) + '\n', { flag: 'wx' });
    fs.renameSync(temporary, file);
    fs.rmdirSync(lock);
    return true;
  } catch {
    // A competing writer may finish and remove its lock; persist invalidation independently.
    try { fs.writeFileSync(file + '.invalid', '', { flag: 'a' }); } catch {}
    return false;
  } finally {
    try { fs.unlinkSync(temporary); } catch {}
  }
}

async function nativeCli(env) {
  const selected = env.ORCA_CLI_COMMAND || (env.ORCA_DEV_REPO_ROOT ? 'orca-dev' : 'orca');
  if (process.platform !== 'win32') return selected;
  const executable = selected.replace(/\.(cmd|bat)$/i, '.exe');
  if (path.isAbsolute(executable)) return executable;
  for (const directory of (env.PATH || '').split(path.delimiter)) {
    const candidate = path.join(directory.replace(/^"|"$/g, ''), /\.exe$/i.test(executable) ? executable : executable + '.exe');
    try { await fsp.access(candidate); return candidate; } catch {}
  }
  return executable;
}

async function boundedTerminalQuery(env) {
  const cli = await nativeCli(env);
  return new Promise(resolve => {
    if (!id(env.ORCA_TERMINAL_HANDLE)) { resolve(null); return; }
    execFile(cli, ['terminal', 'show', '--terminal', env.ORCA_TERMINAL_HANDLE, '--json'],
      { encoding: 'utf8', timeout: 1200, killSignal: 'SIGKILL', maxBuffer: 1024 * 1024, windowsHide: true },
      (error, stdout) => {
        if (error) { resolve(null); return; }
        try { resolve(JSON.parse(stdout)); } catch { resolve(null); }
      });
  });
}

async function main() {
  const handle = process.env.ORCA_TERMINAL_HANDLE;
  if (!id(handle)) { process.stdin.destroy(); return; }
  const file = clockPath(handle, CLOCK_DIRECTORY), lock = file + '.lock', invalid = file + '.invalid';
  const temporary = file + '.' + randomUUID() + '.tmp';
  // Once created, the existing lock protects any old ended clock even when later I/O never returns.
  // Async filesystem calls let this deadline run; no synchronous invalidation is attempted at the deadline.
  const deadline = setTimeout(() => process.exit(0), 3200);
  const invalidate = async () => { try { await fsp.writeFile(invalid, '', { flag: 'a' }); } catch {} };
  try {
    await fsp.mkdir(CLOCK_DIRECTORY, { recursive: true });
    try { await fsp.mkdir(lock); }
    catch { await invalidate(); return; }
    try { await fsp.access(invalid); return; }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    const input = await new Promise(resolve => {
      let text = '';
      const finish = value => {
        clearTimeout(timer);
        process.stdin.removeAllListeners('data');
        process.stdin.removeAllListeners('end');
        process.stdin.removeAllListeners('error');
        process.stdin.destroy();
        resolve(value);
      };
      const timer = setTimeout(() => finish(''), 600);
      process.stdin.setEncoding('utf8');
      process.stdin.on('data', chunk => {
        text += chunk;
        if (text.length > 1024 * 1024) finish('');
      });
      process.stdin.once('end', () => finish(text));
      process.stdin.once('error', () => finish(''));
    });
    let event = {};
    try { event = JSON.parse(input); } catch {}
    let previous = null;
    try {
      previous = JSON.parse(await fsp.readFile(file, 'utf8'));
      if (previous?.version !== 1) throw new Error('Unknown clock version');
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
    const receipt = await boundedTerminalQuery(process.env);
    const clock = advanceClock(previous, hookIdentity(receipt, process.env), event, process.env.SESSION_END_CLOCK_SESSION_ID, Date.now());
    await fsp.writeFile(temporary, JSON.stringify(clock) + '\n', { flag: 'wx' });
    await fsp.rename(temporary, file);
    await fsp.rmdir(lock);
  } catch { await invalidate(); }
  finally {
    clearTimeout(deadline);
    process.stdin.destroy();
    // Failed writes retain their lock/invalid marker; never let cleanup trust an old ended clock.
    process.exitCode = 0;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
