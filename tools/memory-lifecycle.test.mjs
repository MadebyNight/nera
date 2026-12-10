import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

/**
 * 生命周期回归：新增、读取、更新、归档、遗忘、幂等、并发、独立数据目录、索引恢复。
 * 全部在临时目录运行；不读取也不改写工作区里的真实记忆。
 */
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TOOLS = ['memory.mjs', 'memory-index.mjs', 'memory-forget.mjs', 'memory-hook.mjs', 'memory-inbox.mjs'];

function fixture(t, opts = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memory-life-'));
  for (const name of TOOLS) {
    fs.mkdirSync(path.join(dir, 'tools'), { recursive: true });
    fs.copyFileSync(path.join(root, 'tools', name), path.join(dir, 'tools', name));
  }
  const memDir = opts.memDir || path.join(dir, 'memory');
  fs.mkdirSync(memDir, { recursive: true });
  const env = {
    ...process.env,
    AGENT_MEMORY_WORKSPACE: dir,
    ORCA_TERMINAL_HANDLE: 'life-' + path.basename(dir),
    TMP: dir, TEMP: dir, NODE_NO_WARNINGS: '1',
    ...(opts.env || {}),
  };
  const run = (args, input, extra = {}) => spawnSync(process.execPath, args, {
    cwd: dir, env: { ...env, ...extra }, encoding: 'utf8', input, timeout: 30000,
  });
  const ok = (args, input, extra) => {
    const r = run(args, input, extra);
    assert.equal(r.status, 0, (r.stderr || '') + (r.stdout || ''));
    return r.stdout;
  };
  const mem = (...args) => ok(['tools/memory.mjs', ...args]);
  const indexPath = path.join(memDir, '.index.db');
  const memFile = (date) => path.join(memDir, date + '.md');
  const search = (q) => ok(['tools/memory-index.mjs', 'search', q]);
  const hook = (prompt) => {
    const out = ok(['tools/memory-hook.mjs'], JSON.stringify({ hook_event_name: 'UserPromptSubmit', cwd: dir, prompt }));
    return out;
  };
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return { dir, memDir, env, run, ok, mem, search, hook, memFile, indexPath };
}

const BT = (n = '2026-01-01') => n;

test('新增后可读取、可全文检索', (t) => {
  const f = fixture(t);
  f.mem('add', '--date', BT(), '--type', 'feedback', '--title', '入口凭据', '--rule', '凭据输入必须掩码反馈');
  assert.match(f.mem('get', 'm-20260101-1'), /凭据输入必须掩码反馈/);
  assert.match(f.search('掩码反馈'), /m-20260101-1/);
});

test('按 ID 更新：ID 不变、新内容生效、旧内容不再召回，其他条目不受影响', (t) => {
  const f = fixture(t);
  f.mem('add', '--date', BT(), '--type', 'feedback', '--title', '甲规则', '--rule', '旧的竹林定位词');
  f.mem('add', '--date', BT(), '--type', 'feedback', '--title', '乙规则', '--rule', '乙的松柏定位词');
  f.mem('update', 'm-20260101-1', '--rule', '新的海棠定位词', '--why', '换了做法');
  const text = fs.readFileSync(f.memFile('2026-01-01'), 'utf8');
  assert.match(text, /m-20260101-1/);
  assert.doesNotMatch(text, /旧的竹林定位词/);
  assert.match(text, /乙的松柏定位词/);
  assert.match(f.search('海棠定位词'), /m-20260101-1/);
  assert.equal(f.search('竹林定位词').trim(), '没有命中');
  assert.match(f.mem('lint'), /校验通过/);
});

test('归档后可追溯，但不进入索引和全文召回', (t) => {
  const f = fixture(t);
  f.mem('add', '--date', BT(), '--type', 'project', '--title', '归档测试', '--rule', '银杏定位词只在归档里');
  f.mem('archive', 'm-20260101-1');
  assert.match(f.mem('get', 'm-20260101-1'), /银杏定位词只在归档里/);
  assert.equal(f.search('银杏定位词').trim(), '没有命中');
  assert.doesNotMatch(fs.readFileSync(path.join(f.memDir, 'index.md'), 'utf8'), /m-20260101-1/);
  assert.match(f.mem('lint'), /校验通过/);
});

test('superseded：新条目取代旧条目，旧条目保留可追溯但不再召回', (t) => {
  const f = fixture(t);
  f.mem('add', '--date', BT(), '--type', 'feedback', '--title', '旧做法', '--rule', '旧的白桦定位词');
  f.mem('add', '--date', BT(), '--type', 'feedback', '--title', '新做法', '--rule', '新的枫叶定位词', '--supersedes', 'm-20260101-1');
  const text = fs.readFileSync(f.memFile('2026-01-01'), 'utf8');
  assert.match(text, /已取代/);
  assert.match(text, /- \*\*替代\*\*：m-20260101-2/);
  assert.match(f.search('枫叶定位词'), /m-20260101-2/);
  assert.equal(f.search('白桦定位词').trim(), '没有命中');
  assert.match(f.mem('get', 'm-20260101-1'), /旧的白桦定位词/);
});

test('明确遗忘：原文与索引清掉，日志不保留标题正文', (t) => {
  const f = fixture(t);
  f.mem('add', '--date', BT(), '--type', 'project', '--title', '需要忘掉的标题', '--rule', '梧桐定位词必须消失');
  f.mem('forget', 'm-20260101-1', '--yes');
  const text = fs.existsSync(f.memFile('2026-01-01')) ? fs.readFileSync(f.memFile('2026-01-01'), 'utf8') : '';
  assert.doesNotMatch(text, /梧桐定位词/);
  assert.doesNotMatch(text, /需要忘掉的标题/);
  assert.equal(f.search('梧桐定位词').trim(), '没有命中');
  const log = fs.readFileSync(path.join(f.memDir, 'forget-log.md'), 'utf8');
  assert.match(log, /m-20260101-1/);
  assert.doesNotMatch(log, /梧桐定位词|需要忘掉的标题/);
  assert.match(f.mem('lint'), /校验通过/);
});

test('相同幂等键重复提交只写一条', (t) => {
  const f = fixture(t);
  for (let i = 0; i < 3; i++) f.mem('add', '--date', BT(), '--type', 'feedback', '--title', '幂等条目', '--rule', '同一请求只写一次', '--key', 'req-001');
  const text = fs.readFileSync(f.memFile('2026-01-01'), 'utf8');
  assert.equal((text.match(/<a id="m-20260101-/g) || []).length, 1);
  assert.match(f.mem('get', 'm-20260101-1'), /同一请求只写一次/);
});

test('完全相同的标题与结论重复提交不新增', (t) => {
  const f = fixture(t);
  f.mem('add', '--date', BT(), '--type', 'feedback', '--title', '重复内容', '--rule', '完全一样');
  f.mem('add', '--date', BT(), '--type', 'feedback', '--title', '重复内容', '--rule', '完全一样');
  const text = fs.readFileSync(f.memFile('2026-01-01'), 'utf8');
  assert.equal((text.match(/<a id="m-20260101-/g) || []).length, 1);
});

test('多进程并发写入不冲突、不丢条', async (t) => {
  const f = fixture(t);
  const jobs = Array.from({ length: 6 }, (_, i) => new Promise((resolve) => {
    const p = spawn(process.execPath, ['tools/memory.mjs', 'add', '--date', '2026-01-01', '--type', 'feedback', '--title', '并发' + i, '--rule', '并发内容' + i], { cwd: f.dir, env: f.env, windowsHide: true });
    let err = '';
    p.stderr.on('data', (d) => { err += d; });
    p.on('close', (code) => resolve({ code, err }));
  }));
  const results = await Promise.all(jobs);
  assert.deepEqual(results.map((r) => r.code), Array(6).fill(0), results.map((r) => r.err).join('\n'));
  const text = fs.readFileSync(f.memFile('2026-01-01'), 'utf8');
  const ids = [...text.matchAll(/<a id="(m-\d{8}-\d+)"/g)].map((m) => m[1]);
  assert.equal(ids.length, 6);
  assert.equal(new Set(ids).size, 6);
  assert.match(f.mem('lint'), /校验通过/);
});

test('两个独立记忆目录互不污染', (t) => {
  const f = fixture(t);
  const a = path.join(f.dir, 'data-a');
  const b = path.join(f.dir, 'data-b');
  fs.mkdirSync(a); fs.mkdirSync(b);
  const runA = (args) => f.ok(['tools/memory.mjs', ...args], undefined, { AGENT_MEMORY_DIR: a });
  const runB = (args) => f.ok(['tools/memory.mjs', ...args], undefined, { AGENT_MEMORY_DIR: b });
  const searchA = (q) => f.ok(['tools/memory-index.mjs', 'search', q], undefined, { AGENT_MEMORY_DIR: a });
  const searchB = (q) => f.ok(['tools/memory-index.mjs', 'search', q], undefined, { AGENT_MEMORY_DIR: b });
  runA(['add', '--date', '2026-01-01', '--type', 'feedback', '--title', 'A 目录', '--rule', 'A 的雪松定位词']);
  runB(['add', '--date', '2026-01-01', '--type', 'feedback', '--title', 'B 目录', '--rule', 'B 的榕树定位词']);
  assert.match(searchA('雪松定位词'), /m-20260101-1/);
  assert.equal(searchA('榕树定位词').trim(), '没有命中');
  assert.match(searchB('榕树定位词'), /m-20260101-1/);
  assert.equal(searchB('雪松定位词').trim(), '没有命中');
  assert.equal(fs.existsSync(path.join(f.dir, 'memory', '2026-01-01.md')), false, '默认目录不应被动过');
  assert.equal(fs.existsSync(path.join(a, '2026-01-01.md')), true);
  assert.equal(fs.existsSync(path.join(b, '2026-01-01.md')), true);
});

test('索引损坏可从 Markdown 恢复，reindex 重复运行不产生重复行', (t) => {
  const f = fixture(t);
  for (let i = 1; i <= 5; i++) f.mem('add', '--date', '2026-01-01', '--type', 'feedback', '--title', '条目' + i, '--rule', '内容' + i);
  fs.writeFileSync(f.indexPath, 'not a database');
  assert.match(f.search('内容5'), /m-20260101-5/);
  const indexBefore = fs.readFileSync(path.join(f.memDir, 'index.md'), 'utf8');
  f.mem('reindex');
  f.mem('reindex');
  assert.equal(fs.readFileSync(path.join(f.memDir, 'index.md'), 'utf8'), indexBefore);
  const lines = indexBefore.split('\n').filter((l) => l.startsWith('- '));
  assert.equal(new Set(lines).size, lines.length);
});

test('残留锁按持有进程判定，异常退出后可恢复写入', (t) => {
  const f = fixture(t);
  fs.writeFileSync(path.join(f.memDir, '.write.lock'), JSON.stringify({ pid: 999999, at: Date.now() }));
  const old = new Date(Date.now() - 10 * 60 * 1000);
  fs.utimesSync(path.join(f.memDir, '.write.lock'), old, old);
  f.mem('add', '--date', BT(), '--type', 'feedback', '--title', '恢复写入', '--rule', '残留锁不该挡住');
  assert.match(f.mem('get', 'm-20260101-1'), /残留锁不该挡住/);
  assert.equal(fs.existsSync(path.join(f.memDir, '.write.lock')), false);
});

test('索引缺失（模拟写入中断）能被 lint 发现并由 reindex 恢复', (t) => {
  const f = fixture(t);
  f.mem('add', '--date', BT(), '--type', 'feedback', '--title', '中断恢复', '--rule', '索引丢了但正文还在');
  fs.unlinkSync(path.join(f.memDir, 'index.md'));
  const bad = f.run(['tools/memory.mjs', 'lint']);
  assert.notEqual(bad.status, 0);
  assert.match(bad.stdout, /索引缺少条目/);
  f.mem('reindex');
  assert.match(f.mem('lint'), /校验通过/);
  assert.match(f.search('索引丢了但正文还在'), /m-20260101-1/);
});

test('旧格式（无状态字段）无需迁移即可读取和召回', (t) => {
  const f = fixture(t);
  fs.writeFileSync(f.memFile('2026-01-01'), '# 2026-01-01 记忆\n\n<a id="m-20260101-1"></a>\n### 旧格式\n\n- **类型**：反馈\n- **结论**：旧格式的樟树定位词\n');
  f.mem('reindex');
  assert.match(f.search('樟树定位词'), /m-20260101-1/);
  assert.match(f.mem('get', 'm-20260101-1'), /旧格式的樟树定位词/);
  assert.match(f.mem('lint'), /校验通过/);
});

test('hook 召回正常，且不召回已归档条目', (t) => {
  const f = fixture(t);
  f.mem('add', '--date', BT(), '--type', 'feedback', '--title', 'hook 凭据', '--rule', '凭据掩码如何核对');
  f.mem('add', '--date', BT(), '--type', 'feedback', '--title', 'hook 归档', '--rule', '归档的紫藤定位词');
  f.mem('archive', 'm-20260101-2');
  const out = f.hook('凭据掩码如何核对');
  assert.match(out, /m-20260101-1/);
  assert.doesNotMatch(out, /m-20260101-2/);
  assert.doesNotMatch(out, /紫藤定位词/);
});

test('判断记录新增与 resolve 不受普通记忆改动影响', (t) => {
  const f = fixture(t);
  f.mem('add', '--date', BT(), '--type', 'judgment', '--title', '判断入口', '--rule', '观察凭据流程', '--expect', '两周内拿到反馈');
  f.mem('resolve', 'j-20260101-1', '--status', 'confirmed', '--outcome', '反馈已到');
  assert.match(f.mem('judgments', '--all'), /成立/);
  assert.match(f.search('反馈已到'), /j-20260101-1/);
  assert.match(f.mem('lint'), /校验通过/);
});

test('memory-forget --apply 走明确 ID 删除，不靠评分自动删', (t) => {
  const f = fixture(t);
  f.mem('add', '--date', BT(), '--type', 'reference', '--title', '可遗忘', '--rule', '榉树定位词');
  const bad = f.run(['tools/memory-forget.mjs', '--apply']);
  assert.notEqual(bad.status, 0);
  const good = f.ok(['tools/memory-forget.mjs', '--apply', '--id', 'm-20260101-1']);
  assert.match(good, /已遗忘/);
  const left = fs.existsSync(f.memFile('2026-01-01')) ? fs.readFileSync(f.memFile('2026-01-01'), 'utf8') : '';
  assert.doesNotMatch(left, /榉树定位词/);
});
