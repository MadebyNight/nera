import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
const root = path.dirname(fileURLToPath(import.meta.url));
function fixture(t) {
 const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nera-provenance-'));
 fs.mkdirSync(path.join(dir, 'tools'));
 for (const name of ['memory.mjs', 'memory-index.mjs']) fs.copyFileSync(path.join(root, name), path.join(dir, 'tools', name));
 t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
 const run = (...args) => spawnSync(process.execPath, args, { cwd: dir, encoding: 'utf8', env: { ...process.env, AGENT_MEMORY_DIR: path.join(dir, 'memory'), AGENT_MEMORY_DB: path.join(dir, 'memory/.index.db') }, timeout: 30000 });
 const mem = (...args) => { const r = run('tools/memory.mjs', ...args); assert.equal(r.status, 0, r.stderr); return r.stdout; };
 const search = word => { const r = run('tools/memory-index.mjs', 'search', word); assert.equal(r.status, 0, r.stderr); return r.stdout; };
 return { dir, run, mem, search };
}
test('external pending cannot supersede approved memory until explicit confirmation', t => {
 const f = fixture(t);
 f.mem('add', '--date', '2026-01-01', '--type', 'feedback', '--title', '原约定', '--rule', '银杏旧约定');
 f.mem('add', '--date', '2026-01-01', '--type', 'feedback', '--title', '新提议', '--rule', '海棠新提议', '--source', 'external', '--supersedes', 'm-20260101-1');
 assert.match(f.search('银杏旧约定'), /m-20260101-1/);
 assert.equal(f.search('海棠新提议').trim(), '没有命中');
 assert.equal(f.mem('search', '海棠新提议').trim(), '未找到匹配');
 assert.doesNotMatch(f.mem('list'), /新提议/);
 f.mem('confirm', 'm-20260101-2');
 assert.match(f.search('海棠新提议'), /m-20260101-2/);
 assert.equal(f.search('银杏旧约定').trim(), '没有命中');
 assert.match(f.mem('lint'), /校验通过/);
});
test('agent and inferred entries wait, old calls remain active, expires never deletes source', t => {
 const f = fixture(t);
 f.mem('add', '--date', '2026-01-01', '--type', 'project', '--title', '旧格式', '--rule', '竹林旧格式');
 f.mem('add', '--date', '2026-01-01', '--type', 'user', '--title', '推断', '--rule', '松柏推断', '--confidence', 'inferred');
 f.mem('add', '--date', '2026-01-01', '--type', 'project', '--title', '机器结论', '--rule', '白鹭机器结论', '--source', 'agent');
 f.mem('add', '--date', '2026-01-01', '--type', 'project', '--title', '过期', '--rule', '桔梗过期', '--expires', '2020-01-01');
 assert.match(f.search('竹林旧格式'), /m-20260101-1/);
 for (const w of ['松柏推断', '白鹭机器结论', '桔梗过期']) assert.equal(f.search(w).trim(), '没有命中');
 assert.match(f.mem('get', 'm-20260101-4'), /桔梗过期/);
 assert.match(f.mem('lint'), /校验通过/);
});
test('invalid provenance is rejected without creating a memory', t => {
 const f = fixture(t);
 const r = f.run('tools/memory.mjs', 'add', '--type', 'user', '--title', 'bad', '--rule', 'value', '--source', 'trusted-maybe');
 assert.notEqual(r.status, 0);
 assert.equal(f.mem('list').trim(), '（暂无记忆）');
});
