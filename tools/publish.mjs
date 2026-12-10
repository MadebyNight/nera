#!/usr/bin/env node
/** 只提交长期记忆和本机导航。其他已暂存的文件保留原样。 */
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const options = new Set(process.argv.slice(2));
const log = message => { if (!options.has('--quiet')) console.log(message); };
const env = { ...process.env };
for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY', 'GIT_COMMON_DIR',
  'GIT_PREFIX', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_NAMESPACE']) delete env[key];

function git(args, input) {
  return execFileSync('git', args, {
    cwd: root, env, encoding: 'utf8', input, stdio: ['pipe', 'pipe', 'pipe'], maxBuffer: 32 * 1024 * 1024
  });
}

function publish() {
  const allowed = [
    ':(glob)memory/*.md', ':(glob)memory/archive/*.md',
    ':(glob)machines/*/index.md', ':(glob)machines/*/workspace.json', ':(glob)machines/*/projects/*.md'
  ];
  const remotes = git(['remote']).trim().split('\n');
  const online = remotes.includes('origin') && !options.has('--no-push');
  if (online) {
    // 仅快进，保留用户的工作区和暂存区；远端领先且不能快进时明确失败。
    let upstream;
    try { upstream = git(['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}']).trim(); }
    catch { /* 第一次发布的分支还没有上游。 */ }
    if (upstream?.startsWith('origin/')) git(['pull', '--ff-only', '--no-rebase', '--no-autostash', '--quiet']);
  }

  const changed = git(['status', '--porcelain=v1', '-z', '--no-renames', '--untracked-files=all', '--', ...allowed])
    .split('\0').filter(Boolean).map(entry => entry.slice(3));
  if (changed.length) {
    // 交给 Git 的 --only 建立该提交的独立索引。仅新文件需要先用 intent-to-add 让 Git 识别。
    const added = new Set(git(['ls-files', '--others', '--exclude-standard', '-z', '--', ...allowed]).split('\0').filter(Boolean));
    if (added.size) git(['--literal-pathspecs', 'add', '--intent-to-add', '--pathspec-from-file=-', '--pathspec-file-nul'], [...added].join('\0') + '\0');
    git(['--literal-pathspecs', 'commit', '--only', '--pathspec-from-file=-', '--pathspec-file-nul',
      '-m', 'chore: 自动同步导航与记忆 ' + new Date().toISOString()], changed.join('\0') + '\0');
    log('已提交 ' + changed.length + ' 个记忆或导航文件');
  } else log('没有新的记忆或导航变更');

  if (online) {
    git(['push', '--quiet', 'origin', 'HEAD']);
    log('本地提交已同步到 origin');
  } else log('保留本地提交，未请求推送或尚无 origin');
}

try { publish(); }
catch (error) {
  console.error('发布未完成：' + (error.stderr || error.message).trim());
  process.exitCode = 1;
}
