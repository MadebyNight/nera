#!/usr/bin/env node
/**
 * Stop 钩子：把这一轮的要求、结论和动过的文件记成一行草稿，不做判断、不分类。
 *
 *   echo '{"hook_event_name":"Stop","transcript_path":"...","cwd":"..."}' | node tools/memory-capture.mjs
 *
 * 草稿落在 .cache/memory-inbox/<日期>.jsonl，由「记忆整理」自动化每天提炼成正式记忆。
 * 只取片段，不存全文；任何异常静默退出，不影响回合结束。
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { withInboxLock } from './inbox-lock.mjs';
import { memoryInbox, workspaceRoot } from './runtime-paths.mjs';

const workspaceFlag = process.argv.indexOf('--workspace');
const WORKSPACE = workspaceRoot(workspaceFlag >= 0 ? process.argv[workspaceFlag + 1] : undefined);
const INBOX = memoryInbox();
function norm(value) {
  let resolved = path.resolve(value);
  try { resolved = fs.realpathSync(resolved); } catch {}
  const normalized = resolved.replace(/\\/g, '/').replace(/\/+$/, '');
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

export function classifyInput(text, meta = {}) {
  let ask = String(text || '').trim();
  const wrapped = ask.match(/<user_query>([\s\S]*?)<\/user_query>/);
  if (wrapped) ask = wrapped[1].trim();
  else ask = ask.replace(/<system-reminder\b[^>]*>[\s\S]*?<\/system-reminder>/g, '').trim();
  const system = /^(?:You have \d+ orchestration message|You are working inside Orca|<teammate-message\b|<task-notification\b|<monitor-event\b|【[^】]+→[^】]+】|【定时任务)/.test(ask);
  const source = meta.startsNewUserRequest === false || meta.skipRun || meta.isMeta ? 'system' : meta.source || (system ? 'system' : ask ? 'user' : 'agent');
  return { ask, source, drop: system || ['system', 'automation', 'agent'].includes(source) && Boolean(ask) };
}
export function captureReplyMetric(text, context = {}) {
  const characters = Array.from(String(text || '').trim()).length;
  const kind = ['casual', 'formal'].includes(context.kind) ? context.kind : 'unclassified';
  return { kind, characters, limit: 120, overLimit: characters > 120, overlong: kind === 'casual' && characters > 120 };
}

/** 只读文件尾部，避免把几十兆的会话全读进来 */
function tailText(file, bytes = 262144) {
  const fd = fs.openSync(file, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    const start = Math.max(0, size - bytes);
    const buf = Buffer.alloc(size - start);
    fs.readSync(fd, buf, 0, buf.length, start);
    return buf.toString('utf8');
  } finally {
    fs.closeSync(fd);
  }
}

const cut = (s, n) => String(s || '').replace(/\s+/g, ' ').trim().slice(0, n);


/** 这是不是自动化起的会话：拿自己的 pane 去比对最近的自动化运行记录 */
function isAutomationSession() {
  const pane = process.env.ORCA_PANE_KEY || '';
  if (!pane) return false;
  try {
    const out = execFileSync('orca', ['automations', 'runs', '--limit', '60', '--json'], { encoding: 'utf8', timeout: 3000, windowsHide: true });
    const runs = JSON.parse(out).result.runs || [];
    return runs.some((r) => r.terminalPaneKey && r.terminalPaneKey === pane);
  } catch { return false; }
}

/** 会话的第一条用户消息：自动化提示词和派发前言不是人提的活，整场跳过 */
function firstAsk(file) {
  const fd = fs.openSync(file, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    const buf = Buffer.alloc(Math.min(size, 65536));
    fs.readSync(fd, buf, 0, buf.length, 0);
    for (const line of buf.toString('utf8').split(/\r?\n/)) {
      if (!line.trim()) continue;
      let o;
      try { o = transcriptItem(line); } catch { continue; }
      if (o.type === 'message' && o.role === 'user' && Array.isArray(o.content)) {
        const t = o.content.filter((x) => x && x.type === 'input_text').map((x) => x.text).join(' ').trim();
        if (t) return t;
      }
    }
    return '';
  } finally {
    fs.closeSync(fd);
  }
}

function transcriptItem(line) {
  const entry = JSON.parse(line);
  if (entry.type === 'event_msg' && entry.payload?.type === 'user_message') {
    return { type: 'message', role: 'user', content: [{ type: 'input_text', text: entry.payload.message }] };
  }
  if (entry.type === 'response_item') return entry.payload?.role === 'user' ? {} : entry.payload || {};
  return entry;
}

function extract(transcriptPath) {
  const lines = tailText(transcriptPath).split(/\r?\n/);
  let user = '', assistant = '', meta = {};
  const files = new Set();
  for (const line of lines) {
    if (!line.trim()) continue;
    let o;
    try { o = transcriptItem(line); } catch { continue; }
    if (o.type === 'message' && o.role === 'user' && Array.isArray(o.content)) {
      const t = o.content.filter((x) => x && x.type === 'input_text').map((x) => x.text).join(' ');
      if (t) { user = t; assistant = ''; meta = o.providerData || {}; }
    }
    if (o.type === 'message' && o.role === 'assistant' && Array.isArray(o.content)) {
      const t = o.content.filter((x) => x && x.type === 'output_text').map((x) => x.text).join(' ');
      if (t.trim()) assistant = t;
    }
    if (o.type === 'function_call') {
      const s = JSON.stringify(o.input || o.arguments || '');
      for (const m of s.matchAll(/"(?:file_path|notebook_path)"\s*:\s*"([^"]+)"/g)) files.add(m[1]);
    }
  }
  return { user, assistant, meta, files: [...files].slice(0, 8) };
}

if (process.argv[1] && norm(process.argv[1]) === norm(fileURLToPath(import.meta.url))) try {
  const raw = fs.readFileSync(0, 'utf8');
  const data = raw.trim() ? JSON.parse(raw) : {};
  const cwd = data.cwd || process.cwd();
  if (norm(cwd) !== norm(WORKSPACE) && !norm(cwd).startsWith(norm(WORKSPACE) + '/')) process.exit(0);
  if (!data.transcript_path || !fs.existsSync(data.transcript_path)) process.exit(0);

  // 自动化提示词、派发前言、监管规格不是人提的活，整场不记
  if (isAutomationSession()) process.exit(0);
  const head = firstAsk(data.transcript_path);
  if (classifyInput(head).drop || /^(你是|你是一个|请作为|工作空间文档同步|检查远端|在工作区根目录运行|运行 node tools)/.test(head)) process.exit(0);

  const { user, assistant, meta, files } = extract(data.transcript_path);
  if (!user && !assistant) process.exit(0);

  const now = new Date();
  const day = now.getFullYear() + '-' + String(now.getMonth() + 1).padStart(2, '0') + '-' + String(now.getDate()).padStart(2, '0');
  const classified = classifyInput(user, meta);
  fs.mkdirSync(INBOX, { recursive: true });
  if (classified.drop) {
    fs.appendFileSync(path.join(INBOX, '_dropped.jsonl'), JSON.stringify({ at: now.toISOString(), count: 1, source: classified.source }) + '\n');
    process.exit(0);
  }
  const row = {
    source: classified.source,
    resultSource: 'agent',
    metric: captureReplyMetric(assistant, { kind: data.response_kind }),
    at: now.toISOString(),
    session: data.session_id || '',
    cwd: cwd,
    ask: cut(classified.ask, 200),
    result: cut(assistant, 300),
    files,
  };
  withInboxLock(INBOX, () => fs.appendFileSync(path.join(INBOX, day + '.jsonl'), JSON.stringify(row) + '\n'));
} catch { /* fail-open：记不下来也不能挡住收尾 */ }
