#!/usr/bin/env node
/**
 * 派发闸门：没有判据卡、禁止手段、检查点和结算口径的 spec，不许派出去。
 *
 * 用法：
 *   node tools/dispatch-gate.mjs <spec.md> [...更多 spec]
 *   退出码 0 = 全部合规；1 = 有 spec 不合规（逐条列出缺什么）
 *
 * 为什么存在：记忆和口头约定没有约束力。规则只有变成"不通过就不许派发"的闸门，
 * 才会在每次派活时真的被执行。2026-11-10 cheer 一单因此返工两轮。
 */

import { readFileSync, existsSync, appendFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { workspaceRoot } from './runtime-paths.mjs';

// 记录与开收工共用运行现场。
const WORKSPACE = workspaceRoot();
const GATE_LOG_DIR = path.join(WORKSPACE, '.cache', 'dispatch-gate');

// 留痕：过一次闸写一行，复盘时能核对"每单是否真的过了闸"，而不是只信回忆。
function recordGate(file, ok, problems) {
  try {
    mkdirSync(GATE_LOG_DIR, { recursive: true });
    const now = new Date();
    const day = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai' }).format(now);
    appendFileSync(
      path.join(GATE_LOG_DIR, `gate-${day}.jsonl`),
      `${JSON.stringify({ ts: now.toISOString(), file, ok, problems })}\n`,
      'utf8',
    );
  } catch {
    // 留痕失败不影响闸门结论
  }
}

const REQUIRED_SECTIONS = [
  { key: '用户要求与目标对应', why: '缺用户要求与目标对应，须逐条给出需求出处' },
  { key: '判据卡', why: '缺判据卡：每条 AC 的可核证据没写清，做偏了才发现' },
  { key: '禁止手段', why: '缺禁止手段：没说清不许删内容/改期望值/加 skip/关键词预选' },
  { key: '检查点', why: '缺检查点：30 与 60 分钟各自要交什么没写' },
  { key: '结算', why: '缺结算口径：什么算完成、用什么形式回报没写' },
];

const FORBIDDEN_HINTS = ['不许删', '不许改期望值', '不许加 skip', '禁止', '不许'];
const CHECK_HINTS = [/30\s*分钟/, /60\s*分钟/];
const DONE_HINTS = ['worker_done', '交活', '汇报'];

// 用户原话：2026-11-16「不要跑全量测试了，制作改动部分的模块测试」。
// spec 里只提"全量"而不提定向，是最常见的浪费；有全量就必须同时说清定向在哪、何时才跑全量。
// 逐行判断：否定句（不跑全量）和"复用已有全量结果"都不算要求全量。
const TARGETED_TEST = /(?:定向|模块测试|模块用例|受影响|改动部分|相关用例)/;
function demandsFullSuite(body) {
  return body.split('\n').some((line) => {
    if (!/全量/.test(line)) return false;
    const at = line.indexOf('全量');
    if (/[不无需别免]/.test(line.slice(Math.max(0, at - 8), at))) return false;
    return /跑|执行|门禁|要做|必跑/.test(line);
  });
}

function normalized(text) {
  return text.replace(/\r\n/g, '\n');
}

function hasSection(text, name) {
  const pattern = new RegExp(`^#{2,3}\\s*.*${name}.*$`, 'm');
  return pattern.test(text);
}

function sectionBody(text, name) {
  const lines = text.split('\n');
  let start = -1;
  for (let i = 0; i < lines.length; i += 1) {
    if (new RegExp(`^#{2,3}\\s*.*${name}`).test(lines[i])) { start = i + 1; break; }
  }
  if (start === -1) return '';
  const out = [];
  for (let i = start; i < lines.length; i += 1) {
    if (/^#{1,3}\s/.test(lines[i])) break;
    out.push(lines[i]);
  }
  return out.join('\n');
}

function tableRows(body) {
  return body.split('\n').map(line => line.trim()).filter(line => line.startsWith('|') && line.endsWith('|'))
    .map(line => line.slice(1, -1).split(/(?<!\\)\|/).map(cell => cell.trim()));
}

function checkProvenance(source, criteria) {
  const problems = [];
  const sources = new Map();
  for (const [id, kind, reference, requirement] of tableRows(source).filter(row => /^R\d+$/i.test(row[0]))) {
    const key = id.toUpperCase();
    if (sources.has(key) || !['用户原话', '已确认决定', 'Nera判断'].includes(kind)
        || !reference?.replace(/<[^>]+>/g, '').trim() || !requirement?.replace(/<[^>]+>/g, '').trim()) {
      problems.push('出处 ' + id + ' 须唯一，并填写归属、可核引用和具体内容');
      continue;
    }
    sources.set(key, kind);
  }
  if (![...sources.values()].some(kind => kind !== 'Nera判断')) problems.push('至少登记一条带来源引用的用户要求或决定');
  const rows = tableRows(criteria).filter(row => /^AC\d+$/i.test(row[0]));
  if (!rows.length) problems.push('判据卡至少有一条 AC，并关联有效出处');
  const seen = new Set();
  for (const [id, refs] of rows) {
    const keys = (refs || '').split(/[、,，\s]+/).filter(Boolean);
    if (seen.has(id.toUpperCase()) || !keys.length || keys.some(key => !sources.has(key.toUpperCase()))
        || !keys.some(key => ['用户原话', '已确认决定'].includes(sources.get(key.toUpperCase())))) {
      problems.push(id + ' 须唯一并关联用户要求或已确认决定，Nera判断可作为补充出处');
    }
    seen.add(id.toUpperCase());
  }
  return problems;
}

function checkOne(path) {
  const problems = [];
  if (!existsSync(path)) return [`文件不存在：${path}`];
  const raw = normalized(readFileSync(path, 'utf8'));

  const first = raw.split('\n').find((line) => line.trim()) || '';
  if (!/^【[^】]+→[^】]+】\s*\S+\s*｜\s*目标：/.test(first.trim())) {
    problems.push('首行格式不对：应为 `【谁→谁】task_xxx ｜ 目标：…`');
  }
  if (!/目标：\S/.test(first)) problems.push('首行没写目标');

  for (const section of REQUIRED_SECTIONS) {
    if (!hasSection(raw, section.key)) {
      problems.push(section.why);
      continue;
    }
    const body = sectionBody(raw, section.key);
    if (body.replace(/\s/g, '').length < 10) problems.push(`「${section.key}」小节是空的`);
  }

  const forbidden = sectionBody(raw, '禁止手段');
  if (forbidden && !FORBIDDEN_HINTS.some((hint) => forbidden.includes(hint))) {
    problems.push('「禁止手段」里看不出任何具体禁令');
  }

  const checkpoints = sectionBody(raw, '检查点');
  if (checkpoints && !CHECK_HINTS.every((hint) => hint.test(checkpoints))) {
    problems.push('「检查点」没写 30 分钟 / 60 分钟两个时间点');
  }

  const settle = sectionBody(raw, '结算');
  if (settle && !DONE_HINTS.some((hint) => settle.includes(hint))) {
    problems.push('「结算」没写用什么形式交活');
  }

  const criteria = sectionBody(raw, '判据卡');
  if (criteria && !/\|.*\|/.test(criteria)) {
    problems.push('「判据卡」不是表格：要能一眼看到每条 AC 与证据');
  }
  problems.push(...checkProvenance(sectionBody(raw, '用户要求与目标对应'), criteria));

  // 只提全量、不提定向，等于让 Worker 每改一次就跑整套；用户 2026-11-16 明确否掉这种跑法。
  const layers = sectionBody(raw, '测试分层');
  if (layers && demandsFullSuite(layers) && !TARGETED_TEST.test(layers)) {
    problems.push('「测试分层」只写了全量：要写清改动部分的定向/模块测试，全量只在候选合并态跑一次');
  }

  return problems;
}

const files = process.argv.slice(2);
if (!files.length) {
  console.error('用法：node tools/dispatch-gate.mjs <spec.md> [...]');
  process.exit(2);
}

let bad = 0;
for (const file of files) {
  const problems = checkOne(file);
  const spec = existsSync(file) ? normalized(readFileSync(file, 'utf8')) : '';
  if (/(?:^|[\s`])(?:qform|问卷|决策地图)\s*[:：]|^\s*(?:[-*]\s+)?`?map\s*[:：]/im.test(spec)) {
    problems.push('旧规格须先在原会话或来源 Issue 逐项接续未决问题，将已确认答复及其引用写入出处表，再替换旧字段重新检查。');
  }
  if (/^\s*待决\s*[:：]\s*\S/m.test(spec)) {
    problems.push('该规格登记了待决问题。请在原会话或来源 Issue 核实后补入出处表，再更新待决记录。');
  }
  recordGate(file, problems.length === 0, problems);
  if (problems.length) {
    bad += 1;
    console.log(`✗ ${file}`);
    for (const problem of problems) console.log(`    - ${problem}`);
  } else {
    console.log(`✓ ${file}`);
  }
}

if (bad) {
  console.log(`\n${bad} 份 spec 不合规：补全后再派发，不许先派后补。`);
  process.exit(1);
}
console.log('\n全部合规，可以派发。');
