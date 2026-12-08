import fs from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);
export const SEARCH_BYTES = 8 * 1024;
export const READ_BYTES = 24 * 1024;
export const secretPath = value => String(value).split('/').some(part => /^\.env/i.test(part)
  || /\.(?:pem|key)$/i.test(part) || /secret|token|credential/i.test(part));
export function validateRepoPath(value, { glob = false } = {}) {
  if (typeof value !== 'string' || !value || value.length > 512 || /[\x00-\x1f\\:]/.test(value)
    || path.posix.isAbsolute(value) || value.split('/').some(p => p === '..' || p.toLowerCase() === '.git')
    || secretPath(value)) throw new Error('repo_path_forbidden');
  return value;
}
export function validateRepoRef(ref = 'HEAD') {
  if (typeof ref !== 'string' || !ref || ref.length > 200 || !/^[\w./-]+$/.test(ref)
    || ref.startsWith('-') || ref.startsWith('/') || ref.includes('..') || ref.includes('//')) throw new Error('invalid_repo_ref');
  return ref;
}
export function validateRepoQuery(operation, args) {
  if (!args || !['repo_read', 'repo_search'].includes(operation)) throw new Error('invalid_repo_operation');
  validateRepoRef(args.ref ?? 'HEAD');
  if (operation === 'repo_read') {
    validateRepoPath(args.path);
    const start = args.start_line ?? 1, end = args.end_line ?? Math.max(250, start);
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 1 || end < start || end - start + 1 > 400)
      throw new Error('invalid_line_range');
    return { ...args, start_line: start, end_line: end };
  }
  if (typeof args.query !== 'string' || !args.query || Buffer.byteLength(args.query) > 1024 || /[\0\r\n]/.test(args.query))
    throw new Error('invalid_search_query');
  if (args.glob !== undefined) validateRepoPath(args.glob, { glob: true });
  const limit = args.max_results ?? 30;
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new Error('invalid_max_results');
  return { ...args, max_results: limit };
}
export async function gitRead(root, args, options = {}) {
  return (await run('git', ['--no-pager', ...args], { cwd: root, timeout: 15000, maxBuffer: 4 * 1024 * 1024,
    encoding: 'utf8', windowsHide: true, env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' }, ...options })).stdout;
}
export function utf8Prefix(text, bytes) {
  return Buffer.from(text).subarray(0, bytes).toString('utf8').replace(/\uFFFD$/, '');
}
function globPattern(glob) {
  // A small, literal glob grammar; no external command or regex supplied by callers.
  const escaped = glob.replace(/[.+^$()|{}\[\]\\]/g, '\\$&').replace(/\*\*/g, '\x00')
    .replace(/\*/g, '[^/]*').replace(/\?/g, '[^/]').replace(/\x00\//g, '(?:.*/)?').replace(/\x00/g, '.*');
  return new RegExp('^' + escaped + '$');
}
async function safeFilesystemPath(root, relative) {
  // Immutable blobs never follow a symlink, but also reject an escaping checkout
  // path when servicing a local node's working repository.
  let cursor = root;
  for (const part of relative.split('/')) {
    cursor = path.join(cursor, part);
    try {
      const stat = await fs.lstat(cursor);
      if (stat.isSymbolicLink()) return false;
      const real = await fs.realpath(cursor);
      if (!real.startsWith(root + path.sep)) return false;
    } catch (error) { if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return true; throw error; }
  }
  return true;
}

export async function queryRepository(root, operation, input, { signal } = {}) {
  const args = validateRepoQuery(operation, input);
  signal?.throwIfAborted();
  const realRoot = await fs.realpath(root);
  const git = (argv, options = {}) => gitRead(realRoot, argv, { ...options, signal });
  const commit = (await git(['rev-parse', '--verify', (args.ref || 'HEAD') + '^{commit}'])).trim();
  if (!/^[a-f0-9]{40,64}$/i.test(commit)) throw new Error('repo_commit_unavailable');
  const tree = await git(['ls-tree', '-r', '-z', '--full-tree', commit]);
  const entries = tree.split('\0').filter(Boolean).map(row => {
    const tab = row.indexOf('\t');
    const [mode, type, oid] = row.slice(0, tab).split(' ');
    return { mode, type, oid, path: row.slice(tab + 1) };
  });
  const permitted = entry => {
    if (!['100644', '100755'].includes(entry.mode) || entry.type !== 'blob') return false;
    try { validateRepoPath(entry.path); return true; } catch { return false; }
  };
  if (operation === 'repo_read') {
    const entry = entries.find(entry => entry.path === args.path);
    if (!entry) throw new Error('repo_file_not_found');
    if (!permitted(entry) || !await safeFilesystemPath(realRoot, args.path)) throw new Error('repo_path_forbidden');
    const body = await git(['cat-file', 'blob', entry.oid]);
    if (body.includes('\0')) throw new Error('repo_binary_file');
    const lines = body.split('\n');
    if (lines.at(-1) === '') lines.pop();
    const selected = lines.slice(args.start_line - 1, args.end_line).join('\n');
    const result = { commit_sha: commit, path: args.path, start_line: args.start_line,
      end_line: args.end_line, total_lines: lines.length, content: utf8Prefix(selected, READ_BYTES - 1024),
      truncated: args.end_line < lines.length };
    while (Buffer.byteLength(JSON.stringify(result)) > READ_BYTES - 512)
      result.content = utf8Prefix(result.content, Math.max(0, Math.floor(Buffer.byteLength(result.content) * 0.85)));
    result.end_line = Math.min(args.end_line, args.start_line + (result.content ? result.content.split('\n').length : 0) - 1);
    result.truncated ||= result.content !== selected;
    return result;
  }
  const pattern = args.glob ? globPattern(args.glob) : null;
  const result = { commit_sha: commit, matches: [], truncated: false };
  const candidates = entries.filter(entry => permitted(entry) && (!pattern || pattern.test(entry.path))).map(entry => entry.path);
  for (let offset = 0; offset < candidates.length; offset += 200) {
    const batch = candidates.slice(offset, offset + 200), safe = new Map();
    let output;
    try { output = await git(['--literal-pathspecs', 'grep', '-n', '-z', '-I', '-F', '-m', String(args.max_results), '-e', args.query, commit, '--', ...batch], { maxBuffer: 256 * 1024 }); }
    catch (error) {
      if (error.code === 1) continue;
      if (error.code !== 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') throw error;
      output = error.stdout || ''; result.truncated = true;
    }
    let cursor = 0;
    while (cursor < output.length) {
      const first = output.indexOf('\0', cursor), second = output.indexOf('\0', first + 1), end = output.indexOf('\n', second + 1);
      if (first < 0 || second < 0 || end < 0) { result.truncated = true; break; }
      const relative = output.slice(cursor, first).slice(commit.length + 1), line = Number(output.slice(first + 1, second));
      const text = output.slice(second + 1, end); cursor = end + 1;
      if (!batch.includes(relative)) continue;
      if (!safe.has(relative)) safe.set(relative, await safeFilesystemPath(realRoot, relative));
      if (!safe.get(relative)) continue;
      const match = { path: relative, line, text: utf8Prefix(text, 2000) };
      result.matches.push(match);
      if (Buffer.byteLength(JSON.stringify(result)) > SEARCH_BYTES - 512) {
        result.matches.pop(); result.truncated = true; return result;
      }
      if (result.matches.length >= args.max_results) { result.truncated = true; return result; }
    }
  }
  return result;
}
