#!/usr/bin/env node
/**
 * 初始化本机的个人层目录：machines/<HOSTNAME>/、.machine、memory 骨架。
 * 幂等：已存在的文件不会被覆盖。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const rawHost = os.hostname().split('.')[0] || 'local';
const MACHINE = rawHost.toUpperCase().replace(/[^A-Z0-9._-]/g, '-');
const machineDir = path.join(ROOT, 'machines', MACHINE);

function writeIfMissing(file, content) {
  if (fs.existsSync(file)) {
    console.log(`skip   ${path.relative(ROOT, file)} (exists)`);
    return false;
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, 'utf8');
  console.log(`create ${path.relative(ROOT, file)}`);
  return true;
}

fs.mkdirSync(path.join(machineDir, 'projects'), { recursive: true });
fs.mkdirSync(path.join(machineDir, 'local'), { recursive: true });

writeIfMissing(
  path.join(machineDir, 'index.md'),
  `# ${MACHINE} 的项目导航

> 本机生成，不跨机器通用。换机器重新跑 \`npm run init:workspace\`。
> \`local/\` 是本机私有区，已被 Git 忽略。

| 类型 | 项目 | 定位 | 状态 | 最近更新 | 分支 |
|---|---|---|---|---|---|
| — | （待补充） | — | — | — | — |
`
);

writeIfMissing(
  path.join(ROOT, 'memory', 'index.md'),
  `# Memory index

<!--
L1 索引：一行一条，最新在上。只收跨机器有效的内容。
格式：- YYYY-MM-DD · 类型 · 标题 — 一句话规则
-->
`
);

writeIfMissing(
  path.join(ROOT, 'memory', 'judgments.md'),
  `# Judgments

| 日期 | 判断 | 依据 | 复验条件 | 结果 |
|---|---|---|---|---|
|  |  |  |  | 待验 |
`
);

fs.writeFileSync(path.join(ROOT, '.machine'), `${MACHINE}\n`, 'utf8');
console.log(`write  .machine -> ${MACHINE}`);

console.log(`
下一步：
  1. cp .env.example .env，并填入你自己的 Token / 域名
  2. 按 docs/onboarding.md 第 2 步访谈人类，填写 profile.md 与 assistant/persona/NERA-SOUL.md
  3. 把本机项目补进 machines/${MACHINE}/index.md
  4. npm run onboarding:check
`);
