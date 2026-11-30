#!/usr/bin/env node
/**
 * Minimal, dependency-free long-term memory engine.
 *
 * It is intentionally small: the goal is to give a new owner a working
 * reference implementation of the memory file format, not to replace the
 * internal capture/hook/relevance tooling.
 *
 * Layout:
 *   memory/index.md          L1 index, one line per memory, newest first
 *   memory/YYYY-MM-DD.md     L2 daily file with `## type · title` sections
 *   memory/judgments.md      predictions to verify later
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const TYPES = ['user', 'feedback', 'praise', 'project', 'reference'];
const ENTRY_RE = /^- (\d{4}-\d{2}-\d{2}) · ([a-z]+) · (.+?) — (.+)$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const START = '<!-- entries:start -->';
const END = '<!-- entries:end -->';

function memoryDir(root = ROOT, dir = '') {
  return dir ? path.resolve(root, dir) : path.join(root, 'memory');
}

function todayLocal() {
  return new Intl.DateTimeFormat('en-CA', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).format(new Date());
}

function ensureIndex(indexFile) {
  if (!fs.existsSync(indexFile)) {
    fs.mkdirSync(path.dirname(indexFile), { recursive: true });
    fs.writeFileSync(indexFile, `# Memory index\n\n${START}\n${END}\n`);
  }
  let text = fs.readFileSync(indexFile, 'utf8');
  if (!text.includes(START)) {
    text = `${text.trimEnd()}\n\n${START}\n${END}\n`;
    fs.writeFileSync(indexFile, text);
  } else if (!text.includes(END)) {
    text = text.replace(START, `${START}\n${END}`);
    fs.writeFileSync(indexFile, text);
  }
  return text;
}

function removeIndexEntry(text, date, type, title) {
  const prefix = `- ${date} · ${type} · ${title} — `;
  return text.split('\n').filter((line) => !line.startsWith(prefix)).join('\n');
}

function upsertSection(text, type, title, body) {
  const heading = `## ${type} · ${title}`;
  const lines = text.split('\n');
  const start = lines.findIndex((line) => line.trim() === heading);
  if (start === -1) {
    return `${text.trimEnd()}\n\n${heading}\n\n${body}\n`;
  }
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i += 1) {
    if (lines[i].startsWith('## ')) {
      end = i;
      break;
    }
  }
  const before = lines.slice(0, start).join('\n').trimEnd();
  const after = lines.slice(end).join('\n').trim();
  return [before, `${heading}\n\n${body}`, after].filter(Boolean).join('\n\n') + '\n';
}

function parseDayFile(text) {
  const sections = [];
  const chunks = text.split(/^## /m).slice(1);
  for (const chunk of chunks) {
    const nl = chunk.indexOf('\n');
    const heading = (nl === -1 ? chunk : chunk.slice(0, nl)).trim();
    const body = nl === -1 ? '' : chunk.slice(nl + 1);
    const match = heading.match(/^([a-z]+) · (.+)$/);
    if (!match) continue;
    const ruleLine = body
      .split('\n')
      .find((line) => line.trim().startsWith('- **规则**：'));
    if (!ruleLine) continue;
    sections.push({
      type: match[1],
      title: match[2].trim(),
      rule: ruleLine.replace(/^- \*\*规则\*\*：\s*/, '').trim()
    });
  }
  return sections;
}

function listDayFiles(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((name) => /^\d{4}-\d{2}-\d{2}\.md$/.test(name))
    .sort()
    .reverse();
}

export function addMemory({
  root = ROOT,
  dir = '',
  type,
  title,
  rule,
  why = '',
  apply = '',
  date = todayLocal()
} = {}) {
  if (!TYPES.includes(type)) {
    throw new Error(`invalid type "${type}"; expected one of ${TYPES.join('|')}`);
  }
  if (!title || !String(title).trim()) throw new Error('title is required');
  if (!rule || !String(rule).trim()) throw new Error('rule is required');
  if (!DATE_RE.test(date)) throw new Error(`invalid date "${date}"; expected YYYY-MM-DD`);

  const md = memoryDir(root, dir);
  fs.mkdirSync(md, { recursive: true });
  const dayFile = path.join(md, `${date}.md`);
  const existing = fs.existsSync(dayFile) ? fs.readFileSync(dayFile, 'utf8') : `# ${date}\n`;
  const body = [
    `- **规则**：${String(rule).trim()}`,
    why ? `- **为什么**：${String(why).trim()}` : '',
    apply ? `- **适用**：${String(apply).trim()}` : ''
  ].filter(Boolean).join('\n');
  fs.writeFileSync(dayFile, upsertSection(existing, type, String(title).trim(), body));

  const indexFile = path.join(md, 'index.md');
  let index = ensureIndex(indexFile);
  index = removeIndexEntry(index, date, type, String(title).trim());
  index = index.replace(START, `${START}\n- ${date} · ${type} · ${String(title).trim()} — ${String(rule).trim()}`);
  fs.writeFileSync(indexFile, index);

  return { file: dayFile, date, type, title: String(title).trim(), rule: String(rule).trim() };
}

export function listMemories({ root = ROOT, dir = '', limit = 20 } = {}) {
  const indexFile = path.join(memoryDir(root, dir), 'index.md');
  const text = fs.existsSync(indexFile) ? fs.readFileSync(indexFile, 'utf8') : '';
  return text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => ENTRY_RE.test(line))
    .slice(0, Math.max(0, Number(limit) || 20));
}

export function showMemory({ root = ROOT, dir = '', date } = {}) {
  if (!DATE_RE.test(date || '')) throw new Error('date is required (YYYY-MM-DD)');
  const file = path.join(memoryDir(root, dir), `${date}.md`);
  if (!fs.existsSync(file)) throw new Error(`no memory file for ${date}`);
  return fs.readFileSync(file, 'utf8');
}

export function searchMemories({ root = ROOT, dir = '', query = '', limit = 200 } = {}) {
  const q = String(query).trim().toLowerCase();
  if (!q) return [];
  const md = memoryDir(root, dir);
  const results = [];

  function walk(current) {
    if (!fs.existsSync(current)) return;
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name === '.git') continue;
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        walk(full);
        continue;
      }
      if (!entry.name.endsWith('.md')) continue;
      const lines = fs.readFileSync(full, 'utf8').split('\n');
      lines.forEach((line, i) => {
        if (line.toLowerCase().includes(q)) {
          results.push({
            file: path.relative(root, full),
            line: i + 1,
            text: line.trim()
          });
        }
      });
      if (results.length >= limit) return;
    }
  }

  walk(md);
  return results.slice(0, limit);
}

export function lintMemories({ root = ROOT, dir = '' } = {}) {
  const md = memoryDir(root, dir);
  const indexFile = path.join(md, 'index.md');
  const errors = [];
  const warnings = [];
  const entries = [];

  const indexText = ensureIndex(indexFile);
  indexText.split('\n').forEach((line, i) => {
    const text = line.trim();
    if (!text.startsWith('- ')) return;
    const match = text.match(ENTRY_RE);
    if (!match) {
      errors.push(`index.md:${i + 1} 格式应为 "- YYYY-MM-DD · type · title — rule"`);
      return;
    }
    const [, date, type, title, rule] = match;
    if (!TYPES.includes(type)) errors.push(`index.md:${i + 1} 未知类型 "${type}"`);
    if (!DATE_RE.test(date)) errors.push(`index.md:${i + 1} 日期格式不对 "${date}"`);
    if (!rule.trim()) errors.push(`index.md:${i + 1} 规则为空`);
    entries.push({ date, type, title: title.trim() });
  });

  const seen = new Set();
  for (const entry of entries) {
    const key = `${entry.date}|${entry.type}|${entry.title}`;
    if (seen.has(key)) errors.push(`index.md 重复条目: ${entry.date} · ${entry.type} · ${entry.title}`);
    seen.add(key);
  }

  const dayFiles = listDayFiles(md);
  const byDate = new Map();
  for (const name of dayFiles) {
    const date = name.slice(0, 10);
    const text = fs.readFileSync(path.join(md, name), 'utf8');
    if (!text.startsWith(`# ${date}`)) warnings.push(`${name} 缺少 "# ${date}" 标题`);
    const sections = parseDayFile(text);
    byDate.set(date, sections);
    for (const section of sections) {
      if (!TYPES.includes(section.type)) errors.push(`${name} 未知类型 "${section.type}"`);
    }
  }

  for (const entry of entries) {
    const sections = byDate.get(entry.date) || [];
    if (!sections.some((s) => s.type === entry.type && s.title === entry.title)) {
      warnings.push(`index 条目在 ${entry.date}.md 中没有对应章节: ${entry.type} · ${entry.title}`);
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    warnings,
    entries: entries.length,
    files: dayFiles.length
  };
}

export function reindexMemories({ root = ROOT, dir = '' } = {}) {
  const md = memoryDir(root, dir);
  const indexFile = path.join(md, 'index.md');
  const dayFiles = listDayFiles(md);
  const lines = [];
  for (const name of dayFiles) {
    const date = name.slice(0, 10);
    const text = fs.readFileSync(path.join(md, name), 'utf8');
    for (const section of parseDayFile(text)) {
      lines.push(`- ${date} · ${section.type} · ${section.title} — ${section.rule}`);
    }
  }

  let index = ensureIndex(indexFile);
  const startIdx = index.indexOf(START);
  const endIdx = index.indexOf(END);
  const before = index.slice(0, startIdx + START.length);
  const after = index.slice(endIdx);
  index = `${before}\n${lines.join('\n')}${lines.length ? '\n' : ''}${after}`;
  fs.writeFileSync(indexFile, index);
  return { count: lines.length, files: dayFiles.length };
}

function usage() {
  console.log(`Usage:
  node tools/memory.mjs add --type <${TYPES.join('|')}> --title <title> --rule <rule> [--why <why>] [--apply <when>] [--date YYYY-MM-DD]
  node tools/memory.mjs list [--limit N]
  node tools/memory.mjs show <YYYY-MM-DD>
  node tools/memory.mjs search <query>
  node tools/memory.mjs lint
  node tools/memory.mjs reindex

Options:
  --root <dir>   工作区根目录（默认：本仓库）
  --dir <dir>    memory 目录（默认：<root>/memory）

在 npm 里用：
  npm run memory -- add --type feedback --title "..." --rule "..."`);
}

function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg.startsWith('--')) {
      const key = arg.slice(2);
      const next = argv[i + 1];
      if (next && !next.startsWith('--')) {
        out[key] = next;
        i += 1;
      } else {
        out[key] = true;
      }
    } else {
      out._.push(arg);
    }
  }
  return out;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  const argv = process.argv.slice(2);
  const command = argv[0];
  const args = parseArgs(argv.slice(1));
  const root = args.root ? path.resolve(String(args.root)) : ROOT;
  const dir = args.dir ? String(args.dir) : '';

  try {
    if (command === 'add') {
      const res = addMemory({
        root,
        dir,
        type: String(args.type || ''),
        title: String(args.title || ''),
        rule: String(args.rule || ''),
        why: args.why ? String(args.why) : '',
        apply: args.apply ? String(args.apply) : '',
        date: args.date ? String(args.date) : todayLocal()
      });
      console.log(`added ${res.date} · ${res.type} · ${res.title}`);
      console.log(`file  ${path.relative(process.cwd(), res.file)}`);
    } else if (command === 'list') {
      const lines = listMemories({ root, dir, limit: Number(args.limit) || 20 });
      console.log(lines.length ? lines.join('\n') : '(empty)');
    } else if (command === 'show') {
      console.log(showMemory({ root, dir, date: args._[0] }));
    } else if (command === 'search') {
      const hits = searchMemories({ root, dir, query: args._.join(' ') });
      console.log(hits.length ? hits.map((h) => `${h.file}:${h.line}: ${h.text}`).join('\n') : '(no matches)');
    } else if (command === 'lint') {
      const result = lintMemories({ root, dir });
      for (const warning of result.warnings) console.log(`warn  ${warning}`);
      for (const error of result.errors) console.log(`error ${error}`);
      console.log(`${result.entries} entries, ${result.files} daily files, ${result.errors.length} errors, ${result.warnings.length} warnings`);
      if (!result.ok) process.exit(1);
    } else if (command === 'reindex') {
      const result = reindexMemories({ root, dir });
      console.log(`reindexed ${result.count} entries from ${result.files} daily files`);
    } else {
      usage();
      if (command && command !== 'help') process.exit(1);
    }
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }
}
