import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  addMemory,
  listMemories,
  showMemory,
  searchMemories,
  lintMemories,
  reindexMemories
} from '../tools/memory.mjs';

function tempRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'nera-memory-'));
}

test('memory: add / list / show / search / lint / reindex', () => {
  const root = tempRoot();

  const first = addMemory({
    root,
    type: 'feedback',
    title: '清理前先证明远端已有内容',
    rule: '删目录或分支前确认工作区干净、不领先上游、HEAD 在远端分支上',
    why: '曾差点删掉未推送的工作',
    apply: '清理本地副本前',
    date: '2026-11-29'
  });
  assert.ok(fs.existsSync(first.file));

  addMemory({
    root,
    type: 'user',
    title: '沟通偏好',
    rule: '先结论后证据',
    date: '2026-11-30'
  });

  const list = listMemories({ root });
  assert.equal(list.length, 2);
  assert.match(list[0], /2026-11-30/);
  assert.match(list[1], /2026-11-29/);

  const day = showMemory({ root, date: '2026-11-30' });
  assert.match(day, /## user · 沟通偏好/);
  assert.match(day, /- \*\*规则\*\*：先结论后证据/);

  const hits = searchMemories({ root, query: '证据' });
  assert.ok(hits.some((hit) => hit.file.endsWith('2026-11-30.md')));

  const lint = lintMemories({ root });
  assert.equal(lint.ok, true, JSON.stringify(lint));
  assert.equal(lint.entries, 2);
  assert.equal(lint.files, 2);

  const reindex = reindexMemories({ root });
  assert.equal(reindex.count, 2);
  const index = fs.readFileSync(path.join(root, 'memory', 'index.md'), 'utf8');
  assert.equal((index.match(/^- /gm) || []).length, 2);
});

test('memory: duplicate add updates the section and does not duplicate the index', () => {
  const root = tempRoot();
  addMemory({ root, type: 'feedback', title: '同一条', rule: '第一版', date: '2026-11-30' });
  addMemory({ root, type: 'feedback', title: '同一条', rule: '第二版', date: '2026-11-30' });

  const day = fs.readFileSync(path.join(root, 'memory', '2026-11-30.md'), 'utf8');
  assert.equal((day.match(/## feedback · 同一条/g) || []).length, 1);
  assert.match(day, /第二版/);

  const index = fs.readFileSync(path.join(root, 'memory', 'index.md'), 'utf8');
  assert.equal((index.match(/- 2026-11-30 · feedback · 同一条/g) || []).length, 1);
  assert.match(index, /第二版/);
});

test('memory: invalid input is rejected', () => {
  const root = tempRoot();
  assert.throws(() => addMemory({ root, type: 'nope', title: 'T', rule: 'R' }), /invalid type/);
  assert.throws(() => addMemory({ root, type: 'user', title: '', rule: 'R' }), /title is required/);
  assert.throws(() => addMemory({ root, type: 'user', title: 'T', rule: 'R', date: '30-11-2026' }), /invalid date/);
});

test('memory: CLI add / list / lint works with --root', () => {
  const root = tempRoot();
  const bin = path.resolve('tools/memory.mjs');

  const add = spawnSync(process.execPath, [
    bin, 'add', '--root', root, '--type', 'project', '--title', 'CLI', '--rule', 'works'
  ], { encoding: 'utf8' });
  assert.equal(add.status, 0, add.stderr);
  assert.match(add.stdout, /added/);

  const list = spawnSync(process.execPath, [bin, 'list', '--root', root], { encoding: 'utf8' });
  assert.equal(list.status, 0, list.stderr);
  assert.match(list.stdout, /CLI/);

  const lint = spawnSync(process.execPath, [bin, 'lint', '--root', root], { encoding: 'utf8' });
  assert.equal(lint.status, 0, lint.stderr);
  assert.match(lint.stdout, /0 errors/);
});
