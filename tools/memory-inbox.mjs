#!/usr/bin/env node
/** 读取待整理草稿，按来源幂等聚合已处理日期的归档。 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { withInboxLock } from './inbox-lock.mjs';
import { memoryInbox } from './runtime-paths.mjs';

const inbox = memoryInbox();
const dayPattern = /^\d{4}-\d{2}-\d{2}$/;

function days() {
  if (!fs.existsSync(inbox)) return [];
  return [...new Set(fs.readdirSync(inbox).map(name => name.match(/^(\d{4}-\d{2}-\d{2})\.jsonl(?:\.archiving)?$/)?.[1]).filter(Boolean))].sort();
}

function read(file) {
  try { return fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(line => line.trim()).map(line => JSON.parse(line)); }
  catch (error) { if (error.code === 'ENOENT') return []; throw error; }
}

function sourceKey(row) {
  // 包含时间与来源，保留不同轮次的相同文字。旧 JSONL 也按实际字段比较。
  return JSON.stringify(row, (key, value) => value && typeof value === 'object' && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b))) : value);
}

function archive(day) {
  if (!dayPattern.test(day || '')) throw new Error('归档日期需为 YYYY-MM-DD');
  const dir = path.join(inbox, 'done');
  fs.mkdirSync(dir, { recursive: true });
  withInboxLock(inbox, () => {
    const source = path.join(inbox, day + '.jsonl'), pending = source + '.archiving';
    const target = path.join(dir, day + '.jsonl');
    if (!fs.existsSync(pending) && !fs.existsSync(source) && !fs.existsSync(target)) throw new Error('没有 ' + day + ' 的草稿');
    // 先移走已写的批次，新 Stop 追加到新的日期文件。中断后从 .archiving 继续。
    // 本次只领取一个新批次，持续写入草稿不影响归档退出。
    let claimed = false;
    while (fs.existsSync(pending) || (!claimed && fs.existsSync(source))) {
      if (!fs.existsSync(pending)) { fs.renameSync(source, pending); claimed = true; }
      const records = new Map();
      for (const row of [...read(target), ...read(pending)]) records.set(sourceKey(row), row);
      const tmp = target + '.' + process.pid + '.tmp';
      fs.writeFileSync(tmp, [...records.values()].map(row => JSON.stringify(row) + '\n').join(''));
      fs.renameSync(tmp, target);
      fs.unlinkSync(pending);
    }
    console.log('已归档 ' + day);
  });
}

function main(argv) {
  if (argv.includes('--done')) return archive(argv[argv.indexOf('--done') + 1]);
  const entries = days().map(day => {
    const file = path.join(inbox, day + '.jsonl');
    return { day, rows: [...read(file + '.archiving'), ...read(file)] };
  });
  if (argv.includes('--precheck')) {
    const ready = entries.some(({ rows }) => rows.some(row => Date.now() - Date.parse(row.at) > 3600000));
    console.log(JSON.stringify({ files: entries.length, ready }));
    process.exitCode = ready ? 0 : 1;
    return;
  }
  if (!entries.length) console.log('草稿箱是空的');
  for (const { day, rows } of entries) {
    console.log('== ' + day + '.jsonl（' + rows.length + ' 条）');
    rows.forEach((row, i) => {
      console.log('  ' + (i + 1) + '. 来源：' + (row.source || 'unknown') + '；问：' + (row.ask || '（无）'));
      if (row.result) console.log('     结论：' + row.result);
      if (row.files?.length) console.log('     文件：' + row.files.join(', '));
    });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { main(process.argv.slice(2)); } catch (error) { console.error(error.message); process.exitCode = 2; }
}
