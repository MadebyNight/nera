#!/usr/bin/env node
/**
 * 检查“同事拿到仓库后是否已完成自己的初始化”。
 * 退出码：0 = 没有 fatal；1 = 有 fatal。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MACHINE = (os.hostname().split('.')[0] || 'local').toUpperCase().replace(/[^A-Z0-9._-]/g, '-');
const results = [];

function add(level, name, detail = '') {
  results.push({ level, name, detail });
}

function read(rel) {
  try {
    return fs.readFileSync(path.join(ROOT, rel), 'utf8');
  } catch {
    return null;
  }
}

function git(args) {
  return spawnSync('git', args, { cwd: ROOT, encoding: 'utf8', timeout: 15000 });
}

// 1. Node
const major = Number(process.versions.node.split('.')[0]);
if (major >= 24) add('ok', 'Node.js', `v${process.versions.node}`);
else add('fail', 'Node.js', `需要 >= 24，当前 v${process.versions.node}`);

// 2. profile
const profile = read('profile.md');
if (!profile) add('fail', 'profile.md', '缺失');
else if (profile.includes('TODO(human)')) add('fail', 'profile.md', '还有 TODO(human) 未填写');
else if (profile.trim().length < 120) add('warn', 'profile.md', '内容过短，建议补充协作偏好与边界');
else add('ok', 'profile.md', '已填写');

// 3. persona
const persona = read('assistant/persona/NERA-SOUL.md');
if (!persona) add('fail', 'persona', 'assistant/persona/NERA-SOUL.md 缺失');
else if (persona.includes('你是一个务实、克制、以证据为准的工程助手')) add('warn', 'persona', '仍是示例人设；如需要请按自己的语气改写');
else add('ok', 'persona', '已自定义');

// 4. identity / decisions
for (const rel of ['assistant/identity.md', 'assistant/decisions.md']) {
  const text = read(rel);
  if (!text) add('warn', rel, '缺失（可选）');
  else if (text.includes('TODO(human)')) add('warn', rel, '还有 TODO(human)');
  else add('ok', rel, '存在');
}

// 5. memory
for (const rel of ['memory/index.md', 'memory/judgments.md']) {
  if (!read(rel)) add('fail', rel, '缺失');
  else add('ok', rel, '存在');
}

// 6. machine navigation
const machineIndex = path.join('machines', MACHINE, 'index.md');
if (!read(machineIndex)) add('fail', machineIndex, '缺失；先运行 npm run init:workspace');
else {
  const text = read(machineIndex) || '';
  if (text.includes('（待补充）')) add('warn', machineIndex, '项目表还是空的');
  else add('ok', machineIndex, '存在');
}

// 7. .env
const envText = read('.env');
if (!envText) add('warn', '.env', '未创建；本地开发可只设 NERA_ALLOW_INSECURE_DEV=1');
else {
  const required = ['NERA_API_TOKEN', 'NERA_NODE_SECRET', 'GITHUB_WEBHOOK_SECRET'];
  const missing = required.filter((key) => !new RegExp(`^${key}=.+$`, 'm').test(envText));
  const placeholder = /^(change-me|ghp_xxx|your-)/m.test(envText);
  if (missing.length) add('warn', '.env', `缺少 ${missing.join(', ')}（本地开发可忽略）`);
  else if (placeholder) add('warn', '.env', '仍有占位值，生产前必须替换');
  else add('ok', '.env', '关键项已设置');
}

// 8. Git 安全
if (fs.existsSync(path.join(ROOT, '.git'))) {
  const trackedEnv = git(['ls-files', '--error-unmatch', '.env']);
  if (trackedEnv.status === 0) add('fail', 'git', '.env 已被 Git 跟踪，立即 git rm --cached .env');
  else add('ok', 'git', '.env 未被跟踪');

  const secrets = git(['grep', '-I', '-n', '-E', 'ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|BEGIN [A-Z ]*PRIVATE KEY']);
  if (secrets.status === 0) add('fail', 'git', `疑似密钥出现在跟踪文件中：\n${secrets.stdout.trim()}`);
  else add('ok', 'git', '未发现疑似密钥');
} else {
  add('warn', 'git', '还不是 Git 仓库；初始化后再跑一次以检查密钥是否被跟踪');
}

// 9. 运行时文件
for (const rel of ['nera_gate/labels.json', 'tools/apple-hig.css', 'tools/memory.mjs', 'examples/issue-body.md']) {
  if (fs.existsSync(path.join(ROOT, rel))) add('ok', rel, '存在');
  else add('fail', rel, '缺失');
}

// 10. 记忆格式
try {
  const { lintMemories } = await import('../tools/memory.mjs');
  const lint = lintMemories({ root: ROOT });
  if (lint.ok) add('ok', 'memory lint', `${lint.entries} entries, ${lint.files} files`);
  else add('fail', 'memory lint', lint.errors.join('; '));
} catch (err) {
  add('fail', 'memory lint', err.message);
}

const icon = { ok: '✓', warn: '!', fail: '✗' };
for (const r of results) {
  console.log(`${icon[r.level]} ${r.name}${r.detail ? ` — ${r.detail}` : ''}`);
}

const fails = results.filter((r) => r.level === 'fail').length;
const warns = results.filter((r) => r.level === 'warn').length;
console.log(`\n${results.length - fails - warns} ok, ${warns} warn, ${fails} fail`);

if (fails) {
  console.log('\n还有 fatal 项，按上面提示补齐后再跑一次。');
  process.exit(1);
}

console.log(`
下一步：
  npm test
  NERA_ALLOW_INSECURE_DEV=1 NERA_DB_PATH=./cloud/data/nera.db npm run cloud
  然后按 docs/onboarding.md 第 5 步做验收。
`);
