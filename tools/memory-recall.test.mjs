import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const block = (id, title, body) => `<a id="${id}"></a>\n### ${title}\n\n- **类型**：反馈\n- **结论**：${body}\n`;
function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memory-recall-'));
  const write = (name, text) => { fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true }); fs.writeFileSync(path.join(dir, name), text); };
  fs.mkdirSync(path.join(dir, 'memory/archive'), { recursive: true });
  for (const name of ['memory-index.mjs', 'memory-hook.mjs', 'memory.mjs']) write('tools/' + name, fs.readFileSync(path.join(root, 'tools', name)));
  const env = { ...process.env, AGENT_MEMORY_WORKSPACE: dir, ORCA_TERMINAL_HANDLE: 'recall-' + path.basename(dir), TMP: dir, TEMP: dir, NODE_NO_WARNINGS: '1' };
  const exec = (args, input) => spawnSync(process.execPath, args, { cwd: dir, env, encoding: 'utf8', input, timeout: 8000 });
  const run = (args, input) => { const r = exec(args, input); assert.equal(r.status, 0, r.stderr || String(r.error)); return r.stdout; };
  const js = code => JSON.parse(run(['--input-type=module', '-e', `import * as m from './tools/memory-index.mjs'; ${code}`]));
  const search = (q, n = 5) => js(`console.log(JSON.stringify(m.searchReadOnly(${JSON.stringify(q)},${n})));`);
  const recall = q => js(`console.log(JSON.stringify(m.recallReadOnly(${JSON.stringify(q)},5)));`);
  const build = () => run(['tools/memory-index.mjs', 'build']);
  const hook = prompt => { const text = run(['tools/memory-hook.mjs'], JSON.stringify({ hook_event_name: 'UserPromptSubmit', cwd: dir, prompt })); return text ? JSON.parse(text).hookSpecificOutput.additionalContext : ''; };
  const db = fn => { const d = new DatabaseSync(path.join(dir, 'memory/.index.db')); try { return fn(d); } finally { d.close(); } };
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return { dir, write, run, exec, js, search, recall, build, hook, db };
}

test('全文：顶层、多行条目和1200字后的文档正文均可召回且可完整回读', t => {
  const f = fixture(t);
  f.write('memory/2026-01-01.md', block('m-20260101-1', '顶层全文', '开头\n\n' + '原始说明。'.repeat(400) + '\n尾部星河定位词'));
  f.write('conventions.md', '# 规范\n## 完整段落\n' + '规范说明。'.repeat(400) + '\n文档尾部海棠定位词');
  f.build();
  const [hit] = f.search('星河定位词'); assert.equal(hit.id, 'm-20260101-1'); assert.equal(hit.file, 'memory/2026-01-01.md'); assert.equal(hit.anchor, hit.id);
  assert.equal(f.search('海棠定位词')[0].file, 'conventions.md');
  const full = f.js(`console.log(JSON.stringify(m.readSource('m-20260101-1')));`);
  assert.ok(full.text.length > 1200); assert.match(full.text, /尾部星河定位词/);
});

test('归档：完整条目与相对memory根的历史链接；重复ID优先当前正文', t => {
  const f = fixture(t);
  f.write('memory/2026-01-01.md', block('m-20260101-1', '当前真源', '当前墨绿定位词'));
  f.write('memory/archive/2026-01.md', block('m-20260101-1', '归档旧副本', '过时橙红定位词') + block('m-20251201-1', '归档完整正文', '完整归档银杏定位词') + '\n- 2026-01-01 · 反馈 · 历史摘要 — [详情](2026-01-01.md#m-20260101-1)\n');
  f.build();
  assert.equal(f.search('银杏定位词')[0].id, 'm-20251201-1');
  assert.equal(f.search('墨绿定位词').filter(x => x.id === 'm-20260101-1').length, 1);
  assert.equal(f.search('橙红定位词').length, 0);
  assert.equal(f.js(`console.log(JSON.stringify(m.readSource('m-20251201-1')));`).file, 'memory/archive/2026-01.md');
});

test('历史链接缺少正文时保留可定位摘要而不伪造全文', t => {
  const f = fixture(t);
  f.write('memory/archive/2025-12.md', '- 2025-12-01 · 反馈 · 松柏历史定位词 — [详情](2025-12-01.md#m-20251201-7)\n'); f.build();
  const [hit] = f.search('松柏历史定位词'); assert.equal(hit.id, 'm-20251201-7'); assert.equal(hit.summaryOnly, true);
  assert.equal(f.js(`console.log(JSON.stringify(m.readSource('m-20251201-7')));`).summaryOnly, true);
});

test('中文两字词过滤先于候选截取，有效项位于200条之后仍命中', t => {
  const f = fixture(t);
  f.write('memory/2026-01-01.md', Array.from({ length: 230 }, (_, i) => block('m-20260101-' + (i + 1), '通用主题' + i, '共享背景说明内容')).join('\n') + block('m-20260101-999', '凭据反馈', '凭据输入需要掩码'));
  f.build(); assert.equal(f.search('凭据')[0].id, 'm-20260101-999'); assert.equal(f.search('共享背景 凭据').length, 0);
  assert.equal(f.search('凭据怎么输入')[0].id, 'm-20260101-999');
});

test('按逻辑条目/文档聚合，长文不占满名额，同主题标题优先且不靠日期猜效力', t => {
  const f = fixture(t);
  f.write('conventions.md', '# 长文\n' + Array.from({ length: 30 }, (_, i) => '## 大段' + i + '\n测试收敛共同背景。'.repeat(200)).join('\n'));
  f.write('memory/2026-01-01.md', block('m-20260101-1', '测试收敛', '已通过用例不反复全量测试') + block('m-20260101-2', '测试收敛边界', '相关用例足够时不重复全量'));
  f.build(); const hits = f.search('测试收敛', 5);
  assert.equal(hits[0].id, 'm-20260101-1'); assert.equal(hits.filter(x => x.file === 'conventions.md').length, 1);
  assert.ok(hits.some(x => x.id === 'm-20260101-2'));
});

for (const change of ['add', 'modify-preserve-mtime', 'delete']) {
  test('内容清单检测' + change + '，只读拒用过期库而ensure修复', t => {
    const f = fixture(t); const name = 'memory/2026-01-01.md';
    f.write(name, block('m-20260101-1', '原本规则', '旧的竹林定位词')); f.build();
    const file = path.join(f.dir, name), old = fs.statSync(file);
    if (change === 'add') { f.write('memory/2025-01-01.md', block('m-20250101-1', '新规则', '新的竹林定位词')); fs.utimesSync(path.join(f.dir, 'memory/2025-01-01.md'), old.atime, old.mtime); }
    if (change === 'modify-preserve-mtime') { f.write(name, block('m-20260101-1', '原本规则', '新的竹林定位词')); fs.utimesSync(file, old.atime, old.mtime); }
    if (change === 'delete') fs.unlinkSync(file);
    assert.equal(f.recall('竹林定位词').status, 'stale'); assert.deepEqual(f.search('竹林定位词'), []);
    f.run(['tools/memory-index.mjs', 'search', '竹林定位词']);
    assert.equal(f.recall('竹林定位词').status, 'ready'); assert.equal(f.search('竹林定位词').length, change === 'delete' ? 0 : change === 'add' ? 2 : 1);
  });
}

for (const kind of ['missing', 'old', 'corrupt', 'locked', 'transaction-failed']) {
  test('不可用状态有界可解释降级：' + kind, t => {
    const f = fixture(t); f.write('memory/2026-01-01.md', block('m-20260101-1', '降级凭据', '凭据掩码反馈'));
    let lock;
    if (kind !== 'missing') f.build();
    if (kind === 'old') f.db(d => d.exec('DELETE FROM meta'));
    if (kind === 'corrupt') fs.writeFileSync(path.join(f.dir, 'memory/.index.db'), 'not a database');
    if (kind === 'locked') { lock = new DatabaseSync(path.join(f.dir, 'memory/.index.db')); lock.exec('BEGIN EXCLUSIVE'); t.after(() => { if (lock) { try { lock.exec('ROLLBACK'); } finally { lock.close(); } } }); }
    if (kind === 'transaction-failed') {
      f.db(d => d.exec("CREATE TRIGGER boom BEFORE INSERT ON meta BEGIN SELECT RAISE(ABORT, 'boom'); END"));
      f.write('memory/2026-01-01.md', block('m-20260101-1', '降级凭据', '新凭据掩码反馈'));
      assert.notEqual(f.exec(['tools/memory-index.mjs', 'build']).status, 0);
    }
    try {
      const start = performance.now(), result = f.recall('凭据');
      assert.notEqual(result.status, 'ready'); assert.deepEqual(result.hits, []); assert.ok(performance.now() - start < 2500);
      assert.match(f.hook('凭据如何处理'), /检索.*(?:不可用|过期|更新)|索引.*(?:不可用|过期|更新)/);
    } finally { if (lock) { lock.exec('ROLLBACK'); lock.close(); lock = null; } }
  });
}

test('只读召回不写文件、不全量读正文、有资源预算且预算不足显式降级', t => {
  const f = fixture(t); f.write('memory/2026-01-01.md', block('m-20260101-1', '预算凭据', '凭据掩码反馈')); f.build();
  const before = fs.statSync(path.join(f.dir, 'memory/.index.db'));
  const result = f.js(`import fs from 'node:fs'; let bytes=0; const read=fs.readFileSync; fs.readFileSync=(p,...args)=>{ const r=read(p,...args); if(String(p).endsWith('.md'))bytes+=Buffer.byteLength(r); return r; }; for(const k of ['writeFileSync','mkdirSync','unlinkSync','renameSync'])fs[k]=()=>{throw Error('read-only violation')}; const r=m.recallReadOnly('凭据',5); console.log(JSON.stringify({...r,bytes}));`);
  assert.equal(result.status, 'ready'); assert.equal(result.hits[0].id, 'm-20260101-1'); assert.ok(result.bytes < 20000);
  assert.equal(fs.statSync(path.join(f.dir, 'memory/.index.db')).mtimeMs, before.mtimeMs);
  assert.equal(f.js(`console.log(JSON.stringify(m.recallReadOnly('凭据',5,{maxFiles:0})));`).status, 'budget');
  t.diagnostic(JSON.stringify({ bytes: result.bytes, stats: result.stats }));
});

test('受限回读拒绝越界、绝对路径、无关文件和符号链接', t => {
  const f = fixture(t); f.write('memory/2026-01-01.md', block('m-20260101-1', '安全凭据', '凭据掩码反馈')); f.write('private.md', 'PRIVATE_SENTINEL'); f.build();
  for (const file of ['../private.md', 'E:/secret.md', 'private.md', 'machines/test/local/private.md', 'memory/../../private.md']) {
    assert.equal(f.js(`console.log(JSON.stringify(m.readSource({file:${JSON.stringify(file)}})));`), null);
  }
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'memory-outside-')); t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
  fs.writeFileSync(path.join(outside, 'leak.md'), block('m-20260101-9', '符号链接泄漏', 'PRIVATE_SENTINEL'));
  fs.symlinkSync(outside, path.join(f.dir, 'memory/archive/link'), process.platform === 'win32' ? 'junction' : 'dir');
  assert.equal(f.js(`console.log(JSON.stringify(m.readSource({file:'memory/archive/link/leak.md'})));`), null);
  f.build(); assert.equal(f.search('PRIVATE_SENTINEL').length, 0);
});

test('hook过滤在限额之前，seen再次出现仍提供ID/来源短重提与全文回读提示', t => {
  const f = fixture(t);
  f.write('memory/2026-01-01.md', Array.from({ length: 12 }, (_, i) => `<a id="j-20260101-${i}"></a>\n## 凭据掩码\n- **类型**：判断\n- **判断**：凭据掩码反馈\n`).join('\n') + block('m-20260101-99', '凭据掩码反馈', '凭据掩码便于核对'));
  f.build();
  const one = f.hook('凭据掩码如何核对'), two = f.hook('凭据掩码如何核对');
  for (const text of [one, two]) { assert.match(text, /m-20260101-99/); assert.match(text, /memory\/2026-01-01.md/); assert.match(text, /原文/); }
  assert.match(two, /重提/); assert.ok(two.length < 6000);
});

test('文档逻辑ID不随前面新增段落改变，原文ID在索引缺失时仍可读', t => {
  const f = fixture(t); f.write('conventions.md', '# 规范\n## 固定标题\n银杏定位词和完整说明。');
  f.write('memory/2026-01-01.md', block('m-20260101-1', '直接原文', '原始全文海棠')); f.build();
  const id = f.search('银杏定位词')[0].id;
  f.write('conventions.md', '# 规范\n## 新加在前面\n别的说明\n## 固定标题\n银杏定位词和完整说明。'); f.build();
  assert.equal(f.search('银杏定位词')[0].id, id);
  fs.unlinkSync(path.join(f.dir, 'memory/.index.db'));
  assert.match(f.js(`console.log(JSON.stringify(m.readSource('m-20260101-1')));`).text, /原始全文海棠/);
});

test('即使清单元数据伪装相同，命中文件仍按内容指纹验证且ensure检查全部输入', t => {
  const f = fixture(t); f.write('memory/2026-01-01.md', block('m-20260101-1', '内容指纹', '旧规则海棠定位词')); f.build();
  f.write('memory/2026-01-01.md', block('m-20260101-1', '内容指纹', '新规则海棠定位词'));
  const s = fs.statSync(path.join(f.dir, 'memory/2026-01-01.md'), { bigint: true });
  f.db(d => {
    const rows = JSON.parse(d.prepare("SELECT v FROM meta WHERE k='manifest'").get().v);
    rows.find(x => x.file === 'memory/2026-01-01.md').stat = [s.size, s.mtimeNs, s.ctimeNs, s.ino].map(String).join(':');
    d.prepare("UPDATE meta SET v=? WHERE k='manifest'").run(JSON.stringify(rows));
  });
  assert.equal(f.recall('海棠定位词').status, 'stale');
  f.run(['tools/memory-index.mjs', 'search', '海棠定位词']); assert.match(f.search('海棠定位词')[0].body, /新规则/);
  assert.equal(f.js(`console.log(JSON.stringify(m.recallReadOnly('海棠定位词',5,{maxBytes:1})));`).status, 'budget');
});

test('hook预算内包含后排相关条目，长文仅出摘要并保留撤销替代核原文提醒', t => {
  const f = fixture(t);
  f.write('memory/2026-01-01.md', Array.from({ length: 15 }, (_, i) => block('m-20260101-' + (i + 1), '别的说明' + i, '凭据')).join('\n') + block('m-20260101-99', '核对反馈', '凭据掩码反馈核对正文。'.repeat(500)));
  f.build(); const output = f.hook('凭据掩码如何核对反馈');
  assert.match(output, /m-20260101-99/); assert.ok(output.length < 6000); assert.match(output, /撤销或替代以原文为准/);
});

test('旧库与坏库仅显式ensure修复，缺库hook不偷偷建库', t => {
  const f = fixture(t); f.write('memory/2026-01-01.md', block('m-20260101-1', '凭据掩码', '凭据反馈核对'));
  f.hook('凭据如何核对'); assert.equal(fs.existsSync(path.join(f.dir, 'memory/.index.db')), false);
  f.build(); f.db(d => d.exec('DELETE FROM meta')); f.run(['tools/memory-index.mjs', 'search', '凭据']); assert.equal(f.recall('凭据').status, 'ready');
  fs.writeFileSync(path.join(f.dir, 'memory/.index.db'), 'not a database'); f.run(['tools/memory-index.mjs', 'search', '凭据']);
  assert.equal(f.recall('凭据').status, 'ready'); assert.equal(fs.readdirSync(path.join(f.dir, 'memory')).filter(x => x.includes('.invalid-')).length, 1);
});

test('hook不凭历史泛词/seen续用旧授权，缺库标题降级采用相同筛选', t => {
  const f = fixture(t);
  f.write('memory/2026-01-01.md', block('m-20260101-1', '旧会话恢复授权', '仅旧会话上游错误恢复可按推荐方向继续，当前方案有优化建议，全授权不包含其他项目。'));
  f.write('memory/index.md', '- 2026-01-01 · 反馈 · 旧会话恢复授权 — [详情](2026-01-01.md#m-20260101-1)\n');
  f.build();
  assert.match(f.hook('旧会话上游错误恢复授权边界'), /ID m-20260101-1/);
  assert.match(f.hook('旧会话上游错误恢复授权边界'), /重提/);
  for (const prompt of ['对于当前这些情况有什么优化建议', '可以按推荐方向做，全授权', '之前那个可以继续吗', '之前说的还有什么要调整的吗']) assert.doesNotMatch(f.hook(prompt), /ID m-20260101-1/);
  fs.unlinkSync(path.join(f.dir, 'memory/.index.db'));
  for (const prompt of ['对于当前这些情况有什么优化建议', '可以按推荐方向做，全授权', '之前那个可以继续吗', '之前说的还有什么要调整的吗']) assert.doesNotMatch(f.hook(prompt), /ID m-20260101-1/);
});

test('memory add/resolve/reindex立即维护派生库，show支持ID和受限来源', t => {
  const f = fixture(t);
  f.run(['tools/memory.mjs', 'add', '--date', '2026-01-01', '--type', 'feedback', '--title', '入口凭据', '--rule', '凭据掩码反馈']);
  assert.equal(f.search('凭据')[0].id, 'm-20260101-1');
  assert.match(f.run(['tools/memory.mjs', 'show', 'm-20260101-1']), /凭据掩码反馈/);
  assert.match(f.run(['tools/memory.mjs', 'show', 'memory/2026-01-01.md#m-20260101-1']), /凭据掩码反馈/);
  f.run(['tools/memory.mjs', 'add', '--date', '2026-01-01', '--type', 'judgment', '--title', '判断入口', '--rule', '观察凭据', '--expect', '获得反馈']);
  f.run(['tools/memory.mjs', 'resolve', 'j-20260101-1', '--status', 'refuted', '--outcome', '实际反例星光']);
  assert.equal(f.search('反例星光')[0].id, 'j-20260101-1');
  f.write('memory/2026-01-02.md', block('m-20260102-1', '重建入口', '水杉独特定位词'));
  f.run(['tools/memory.mjs', 'reindex']); assert.equal(f.search('水杉独特定位词')[0].id, 'm-20260102-1');
});
