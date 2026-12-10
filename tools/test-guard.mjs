#!/usr/bin/env node
/**
 * 测试弱化检测：合并前扫测试改动，抓"为了让测试变绿而放宽断言"。
 *
 * 用法：node tools/test-guard.mjs <base-ref> [head-ref] [--path tests]
 * 退出码 0 = 未见弱化；1 = 发现可疑弱化，需人工确认。
 *
 * 判据（只认这三类硬信号，避免误报）：
 *   1) 测试函数被删且 head 里确实不再存在（移动/改名不算）
 *   2) 同一个改动块内，assertEqual 被换成 assertIn/assertTrue 之类的宽松断言
 *   3) 新增 skip
 */

import { execFileSync } from 'node:child_process';

function git(args) {
  return execFileSync('git', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
}

const argv = process.argv.slice(2);
if (!argv.length || argv[0] === '--help') {
  console.log('用法：node tools/test-guard.mjs <base-ref> [head-ref] [--path tests]');
  process.exit(argv.length ? 0 : 2);
}
let testsPath = 'tests';
const pathFlag = argv.indexOf('--path');
if (pathFlag > -1) {
  testsPath = argv[pathFlag + 1];
  argv.splice(pathFlag, 2);
}
const base = argv[0];
const head = argv[1] || 'HEAD';

// 只比"这个分支自己改了什么"：从 merge-base 出发，避免把对方分支的新增测试看成"被删除"。
let compareFrom = base;
try {
  compareFrom = git(['merge-base', base, head]).trim() || base;
} catch {
  compareFrom = base;
}

let diff = '';
try {
  diff = git(['diff', '--unified=3', `${compareFrom}..${head}`, '--', testsPath]);
} catch (error) {
  console.error(`取 diff 失败：${error.message}`);
  process.exit(2);
}
if (!diff.trim()) {
  console.log(`✓ ${base}..${head} 在 ${testsPath} 下没有本分支改动（merge-base ${compareFrom.slice(0, 8)}）`);
  process.exit(0);
}

// 按 hunk 收集增删行，便于只在同一改动块内比较。
const hunks = [];
let current = null;
let file = '';
for (const line of diff.split('\n')) {
  if (line.startsWith('+++ b/')) { file = line.slice(6); current = null; continue; }
  if (line.startsWith('@@')) { current = { file, removed: [], added: [] }; hunks.push(current); continue; }
  if (!current) continue;
  if (line.startsWith('-') && !line.startsWith('---')) current.removed.push(line.slice(1));
  else if (line.startsWith('+') && !line.startsWith('+++')) current.added.push(line.slice(1));
}

const deletedTests = [];
const weakened = [];
const skips = [];

const headTests = git(['grep', '-h', '-E', '^\\s*def test_', head, '--', testsPath]).split('\n');

for (const hunk of hunks) {
  for (const text of hunk.removed) {
    const match = text.match(/^\s*def\s+(test_\w+)/);
    if (!match) continue;
    const stillThere = headTests.some((line) => line.includes(`def ${match[1]}(`));
    if (!stillThere) deletedTests.push({ file: hunk.file, name: match[1] });
  }
  const removedEqual = hunk.removed.filter((text) => /assertEqual\s*\(/.test(text));
  const addedLoose = hunk.added.filter((text) => /assert(In|True|IsNotNone|Greater|Less)\s*\(/.test(text));
  if (removedEqual.length && addedLoose.length) {
    weakened.push({
      file: hunk.file,
      from: removedEqual[0].trim(),
      to: addedLoose[0].trim(),
      count: removedEqual.length,
    });
  }
  for (const text of hunk.added) {
    if (/@unittest\.skip|pytest\.mark\.skip|skipTest\s*\(/.test(text)) {
      skips.push({ file: hunk.file, text: text.trim() });
    }
  }
}

const problems = [];
if (deletedTests.length) problems.push(['测试函数被删除（head 里已不存在）', deletedTests.map((item) => ({ file: item.file, text: item.name }))]);
if (weakened.length) problems.push(['同一改动块里 assertEqual 被换成宽松断言', weakened]);
if (skips.length) problems.push(['新增 skip', skips]);

if (!problems.length) {
  console.log(`✓ ${base}..${head} 未见测试弱化（扫了 ${hunks.length} 个改动块）`);
  process.exit(0);
}

console.log(`✗ ${base}..${head} 发现可疑测试弱化：\n`);
for (const [title, items] of problems) {
  console.log(`[${title}]`);
  for (const item of items.slice(0, 10)) {
    if (item.to) console.log(`  ${item.file}: ${item.from}\n      → ${item.to}（同类 ${item.count} 处）`);
    else console.log(`  ${item.file}: ${item.text}`);
  }
  console.log('');
}
console.log('处理：恢复断言或补回覆盖；确需放宽的，逐条写理由并经人确认，不许默默改绿。');
process.exit(1);
