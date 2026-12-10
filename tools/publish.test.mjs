import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

test('自动发布限定允许路径，保留其他暂存内容，干净树能补推', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nera-memory-publish-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const bare = path.join(root, 'remote.git'), work = path.join(root, 'work');
  fs.mkdirSync(work);
  const env = { ...process.env, GIT_AUTHOR_NAME: 'test', GIT_AUTHOR_EMAIL: 'test@example.invalid',
    GIT_COMMITTER_NAME: 'test', GIT_COMMITTER_EMAIL: 'test@example.invalid' };
  const run = (exe, args, cwd = work) => {
    const r = spawnSync(exe, args, { cwd, encoding: 'utf8', env });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  const git = (...args) => run('git', args);
  const put = (name, data) => {
    const file = path.join(work, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, data);
  };
  git('init', '--quiet', '-b', 'main');
  run('git', ['init', '--bare', '-b', 'main', bare], root);
  put('tools/publish.mjs', fs.readFileSync(fileURLToPath(new URL('./publish.mjs', import.meta.url))));
  for (const file of ['cloud/server.mjs', 'README.md', 'memory/index.md', 'memory/2026-11-01.md']) put(file, 'before\n');
  git('add', '.'); git('commit', '--quiet', '-m', 'base'); git('remote', 'add', 'origin', bare); git('push', '-u', 'origin', 'main');
  put('cloud/server.mjs', 'unreviewed'); put('README.md', 'staged'); git('add', 'README.md');
  put('memory/index.md', 'first updated memory'); put('memory/2026-12-01.md', 'new memory');
  put('memory/.index.db', 'derived'); put('machines/test/local/keep.md', 'private'); put('machines/test/projects/project.md', 'navigation');
  fs.unlinkSync(path.join(work, 'memory/2026-11-01.md'));
  const publish = (...args) => run(process.execPath, ['tools/publish.mjs', ...args]);
  publish('--no-push');
  assert.deepEqual(git('show', '--name-only', '--format=', 'HEAD').split('\n').sort(),
    ['machines/test/projects/project.md', 'memory/2026-11-01.md', 'memory/2026-12-01.md', 'memory/index.md']);
  assert.equal(git('diff', '--cached', '--name-only'), 'README.md');
  assert.equal(git('rev-list', '--count', 'origin/main..HEAD'), '1');
  // 与记忆无关的暂存及工作树可继续保留；补推不以出现新的允许路径变更为前提。
  publish();
  assert.equal(git('rev-parse', 'HEAD'), run('git', ['rev-parse', 'main'], bare));
  assert.equal(git('diff', '--cached', '--name-only'), 'README.md');
  assert.match(git('status', '--porcelain'), /cloud\/server\.mjs/);
});
