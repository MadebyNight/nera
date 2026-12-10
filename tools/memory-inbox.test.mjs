import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const exec = promisify(execFile);
test('同日多次归档、重复执行、并发和中断恢复均保留来源', async t => {
  const inbox = fs.mkdtempSync(path.join(os.tmpdir(), 'nera-archive-'));
  t.after(() => fs.rmSync(inbox, { recursive: true, force: true }));
  const day = '2026-12-01', file = path.join(inbox, day + '.jsonl');
  const done = path.join(inbox, 'done', day + '.jsonl');
  const archive = () => exec(process.execPath, [fileURLToPath(new URL('./memory-inbox.mjs', import.meta.url)), '--done', day],
    { env: { ...process.env, NERA_MEMORY_INBOX: inbox } });
  const row = { at: '2026-12-01T10:00:00Z', source: 'user', session: 'p1', ask: 'A', metric: { characters: 1 } };
  const other = { ...row, ask: 'B' };
  fs.writeFileSync(file, JSON.stringify(row) + '\n');
  await archive();
  fs.writeFileSync(file + '.archiving', JSON.stringify(row) + '\n');
  fs.writeFileSync(file, JSON.stringify(other) + '\n');
  await Promise.all([archive(), archive()]);
  await archive();
  assert.deepEqual(fs.readFileSync(done, 'utf8').trim().split('\n').map(JSON.parse), [row, other]);
  assert.equal(fs.existsSync(file), false);
  fs.writeFileSync(file, 'broken draft\n');
  await assert.rejects(archive());
  assert.equal(fs.readFileSync(file + '.archiving', 'utf8'), 'broken draft\n');
  assert.equal(fs.readFileSync(done, 'utf8').trim().split('\n').length, 2);
});
