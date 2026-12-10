import test from 'node:test';
import assert from 'node:assert/strict';
import { need, summarizeCheck, check } from './workday.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const now = Date.parse('2026-11-12T12:00:00+08:00');
test('opening is not swallowed by prior daily reminder and dates follow supplied clock', () => {
 assert.equal(need({ start: '2026-11-03', nudgedStart: '2026-11-12' }, now), 'start');
 assert.equal(need({ start: '2026-11-12' }, now), '');
 assert.equal(need({ start: '2026-11-12' }, Date.parse('2026-11-12T21:00:00+08:00')), 'end');
});
test('summary preserves incomplete checks and previous unclosed workday', () => {
 const h = { summary: { total: 11, problems: 1, unchecked: 1 }, problems: [{ subject: '日报', detail: '缺失' }], unchecked: [{ subject: '自动化', detail: '离线' }] };
 const s = summarizeCheck(h, { start: '2026-11-03', end: '' }, { now, repo: { error: '离线' }, tasks: { error: '不可读' } });
 assert.match(s.join('\n'), /上个工作日2026-11-11未见收工/);
 assert.match(s.join('\n'), /未检查/);
 assert.ok(s.length <= 8);
});
test('a failed check is saved but cannot mark opening successful', async t => {
 const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nera-workday-'));
 t.after(() => fs.rmSync(root, { recursive: true, force: true }));
 const r = await check({ root, now, call: async () => { throw Error('Orca不可用'); } });
 assert.equal(r.complete, false);
 const state = JSON.parse(fs.readFileSync(path.join(root, 'machines/local/local/workday.json')));
 assert.equal(state.start, undefined);
 assert.equal(state.lastCheckComplete, false);
 assert.match(r.lines.join('\n'), /Orca不可用/);
});
