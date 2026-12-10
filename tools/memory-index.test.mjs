import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

// 背景：UserPromptSubmit 钩子只有 10 秒。重建索引曾经每条记忆单独提交一次，慢盘上要二十多秒，
// 钩子被杀，用户那条消息被拦掉，还留下一个只有一半行、文件时间却是新的索引，之后一直被当成最新。
// 这里的用例守住两件事：重建要么整体生效要么原样保留；是不是最新看构建时记下的输入时间，不看文件时间。

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function fixture(t, entries = 6) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memory-index-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, 'tools'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'memory'), { recursive: true });
  fs.copyFileSync(path.join(root, 'tools/memory-index.mjs'), path.join(dir, 'tools/memory-index.mjs'));
  const blocks = [];
  for (let i = 1; i <= entries; i++) {
    blocks.push('<a id="m-20260101-' + i + '"></a>\n### 第' + i + '条记忆标题\n\n- **类型**：反馈\n- **结论**：这是用于测试的记忆正文内容' + i + '\n');
  }
  const memFile = path.join(dir, 'memory/2026-01-01.md');
  fs.writeFileSync(memFile, '# 测试记忆\n\n' + blocks.join('\n'));
  const dbPath = path.join(dir, 'memory/.index.db');
  const exec = (...args) => spawnSync(process.execPath, ['tools/memory-index.mjs', ...args], { cwd: dir, encoding: 'utf8', timeout: 30000 });
  const run = (...args) => {
    const r = exec(...args);
    assert.equal(r.status, 0, r.stderr);
    return r.stdout;
  };
  const withDb = (fn, opts) => {
    const db = new DatabaseSync(dbPath, opts || {});
    try { return fn(db); } finally { db.close(); }
  };
  const rowCount = () => withDb((db) => db.prepare('SELECT count(*) AS n FROM m').get().n, { readOnly: true });
  const addEntry = (n, text) => fs.appendFileSync(memFile, '\n<a id="m-20260101-' + n + '"></a>\n### 新写的一条\n\n- **类型**：反馈\n- **结论**：' + text + '\n');
  return { dir, exec, run, withDb, rowCount, addEntry };
}

test('重建一次完成：条数齐全，并记下构建时看到的输入时间', (t) => {
  const f = fixture(t, 6);
  assert.match(f.run('build'), /6 条/);
  assert.equal(f.rowCount(), 6);
  const stamp = f.withDb((db) => Number(db.prepare("SELECT v FROM meta WHERE k = 'src_mtime'").get().v), { readOnly: true });
  assert.ok(stamp > 0);
});

test('被中途打断的半成品索引不会被当成最新', (t) => {
  const f = fixture(t, 6);
  f.run('build');
  // 复现旧版重建被超时杀掉的样子：只剩一半行，没有构建戳，文件修改时间却是刚刚
  f.withDb((db) => {
    db.exec('DELETE FROM meta');
    db.exec("DELETE FROM m WHERE id IN ('m-20260101-4', 'm-20260101-5', 'm-20260101-6')");
  });
  assert.equal(f.rowCount(), 3);
  assert.match(f.run('search', '正文内容6'), /m-20260101-6/);
  assert.equal(f.rowCount(), 6);
});

test('构建之后新写的记忆，下一次搜索会补进索引', (t) => {
  const f = fixture(t, 3);
  f.run('build');
  f.addEntry(9, '补进索引的新内容九九九');
  assert.match(f.run('search', '新内容九九九'), /m-20260101-9/);
});

test('重建在提交前失败时，旧索引原样保留', (t) => {
  const f = fixture(t, 6);
  f.run('build');
  // 在写构建戳这一步埋一个必然失败的触发器：此时新索引的所有行都已写入，只差提交
  f.withDb((db) => db.exec("CREATE TRIGGER boom BEFORE INSERT ON meta BEGIN SELECT RAISE(ABORT, 'boom'); END"));
  f.addEntry(9, '这一条不该出现在旧索引里');
  const r = f.exec('build');
  assert.notEqual(r.status, 0, '重建应当失败');
  assert.equal(f.rowCount(), 6, '旧的 6 条必须完整保留，不能变成 7 条或半成品');
});
