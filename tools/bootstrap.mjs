#!/usr/bin/env node
/**
 * 在任意一台机器上接入这套长期记忆。
 *
 *   node tools/bootstrap.mjs                    # 安装/更新各 Agent 的全局指令
 *   node tools/bootstrap.mjs --workspace <目录>  # 指定工作区（默认本仓库所在目录）
 *   node tools/bootstrap.mjs --uninstall        # 摘掉全局指令
 *   node tools/bootstrap.mjs --print            # 只打印要写入的内容
 *
 * 会把「记忆仓库路径 + 工作区路径」写进各 Agent 的全局指令文件，
 * 换机器后重新跑一次即可，路径自动更新。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { workspaceRoot } from './runtime-paths.mjs';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const argv = process.argv.slice(2);
const runtime = JSON.parse(fs.readFileSync(new URL('./nera-runtime.json', import.meta.url), 'utf8'));
const flag = (n) => argv.includes('--' + n);
const val = (n, d) => { const i = argv.indexOf('--' + n); return i >= 0 ? argv[i + 1] : d; };

const WORKSPACE = workspaceRoot(val('workspace'));
const MACHINE = (val('machine', process.env.AGENT_MEMORY_MACHINE || os.hostname())).replace(/[\\/:*?"<>|\s]+/g, '-');
const START = '<!-- agent-memory:start -->';
const END = '<!-- agent-memory:end -->';
const LEGACY_START = '<!-- workspace-memory:start -->';
const LEGACY_END = '<!-- workspace-memory:end -->';

const targets = [
  path.join(os.homedir(), '.codebuddy', 'CODEBUDDY.md'),
  path.join(os.homedir(), '.codex', 'AGENTS.md'),
  path.join(os.homedir(), '.claude', 'CLAUDE.md'),
  path.join(os.homedir(), '.config', 'opencode', 'AGENTS.md'),
  path.join(os.homedir(), '.pi', 'agent', 'AGENTS.md'),
];

const fwd = (p) => p.replace(/\\/g, '/');

function block() {
  return [
    START,
    '## 长期记忆（agent-memory）',
    '',
    '- 记忆仓库：' + ROOT,
    '- 当前工作区：' + WORKSPACE,
    '- 本机标识：' + MACHINE,
    '',
    '当当前目录位于上面的工作区之内，或用户提到"之前说过""上次定的""按老规矩"时：',
    '',
    '1. 先读 ' + fwd(path.join(ROOT, 'memory', 'index.md')) + '（一行一条，只展开相关的），再读 ' + fwd(path.join(ROOT, 'profile.md')) + '（用户画像与协作偏好）。',
    '2. 出现值得跨机器保留的内容时写入：',
    '   node "' + fwd(path.join(ROOT, 'tools', 'memory.mjs')) + '" add --type feedback --title "..." --rule "..." --why "..." --apply "..."',
    '   类型取 user / feedback / project / reference。',
    '3. 当天没有这类内容就不写，不建空日记，不要把临时状态写进记忆。',
    '4. 记忆是写入时的快照，与现场冲突时以现场为准，并更新该条记忆。',
    '   工作区内的会话由 hook（' + fwd(path.join(ROOT, 'tools', 'memory-hook.mjs')) + '）自动注入画像、记忆召回和写入提醒；cwd 恰为工作区根目录时额外注入 Nera 工作卡（' + fwd(path.join(ROOT, 'assistant', 'identity.md')) + '），定义职责与授权边界。',
    '5. 本机项目导航在 ' + fwd(path.join(WORKSPACE, 'machines', MACHINE, 'index.md')) + '，只在需要看本机仓库状态时打开；它不跨机器通用。',
    '',
    '读写细节：' + fwd(path.join(ROOT, 'MEMORY-GUIDE.md')),
    '',
    '仅当当前目录位于上述工作区内：用户自己开的独立会话按 ' + fwd(path.join(ROOT, 'assistant', 'independent-sessions.md')) + ' 接入只读监管；已有原生 Dispatch 前言的 Worker/监管不重复注册。普通项目会话不继承根目录主助理身份。Orca 外或无法验证身份时明确报告未覆盖，不猜测会话。',
    END,
    '',
  ].join('\n');
}

const esc = (s) => s.replace(/[.*+?^$()|[\]\\]/g, '\\$&');

function strip(text) {
  let out = text;
  for (const [s, e] of [[START, END], [LEGACY_START, LEGACY_END]]) {
    out = out.replace(new RegExp(esc(s) + '[\\s\\S]*?' + esc(e) + '\\n?', 'g'), '');
  }
  return out.trimEnd() + '\n';
}

if (flag('print')) {
  console.log(block());
  process.exit(0);
}
if (flag('automation-plan')) {
  const provider = val('provider', 'codebuddy');
  const quote = text => process.platform === 'win32' ? '"' + text + '"' : "'" + text.replaceAll("'", "'\\''") + "'";
  const inbox = [process.execPath, path.join(ROOT, 'tools', 'memory-inbox.mjs')].map(quote).join(' ');
  const expand = text => text.replaceAll('{inbox}', inbox).replaceAll('{guide}', path.join(ROOT, 'MEMORY-GUIDE.md'));
  const plan = runtime.automations.map(({ prompt, precheck, ...job }) => {
    if (!prompt) return job;
    const check = expand(precheck), message = expand(prompt);
    return { ...job, precheck: check, prompt: message,
      createArgs: ['automations', 'create', '--name', job.name, '--trigger', job.trigger,
        '--time', job.time, '--timezone', job.timezone, '--prompt', message, '--provider', provider,
        '--precheck', check, '--workspace', 'path:' + WORKSPACE] };
  });
  console.log(JSON.stringify(plan, null, 2));
  process.exit(0);
}

// 记录本机标识，供工具默认使用（不进仓库）
fs.mkdirSync(WORKSPACE, { recursive: true });
const machineFile = path.join(WORKSPACE, '.machine');
const known = fs.existsSync(machineFile) ? fs.readFileSync(machineFile, 'utf8').trim() : '';
if (known !== MACHINE) fs.writeFileSync(machineFile, MACHINE + '\n');

// 显式安装时固化现场位置，CLI 与全局 Hook 下次从同一现场读取状态。
if (val('workspace') && !flag('uninstall')) {
  const pointer = path.join(ROOT, '.nera-workspace');
  const temporary = pointer + '.' + process.pid + '.tmp';
  fs.writeFileSync(temporary, WORKSPACE + '\n');
  fs.renameSync(temporary, pointer);
}

// 只管理本仓库的命令，保留其他事件及同组内的第三方 hook。
function installMemoryHooks() {
  const results = [];
  for (const [config, events] of Object.entries(runtime.hooks)) {
    const file = path.join(os.homedir(), config);
    const existed = fs.existsSync(file);
    if (!existed && flag('uninstall')) continue;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const cfg = existed ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
    cfg.hooks ||= {};
    for (const event of new Set([...Object.keys(events), ...Object.keys(cfg.hooks)])) {
      const scripts = events[event] || [];
      if (cfg.hooks[event] !== undefined && !Array.isArray(cfg.hooks[event])) continue;
      const groups = cfg.hooks[event] || [];
      const retired = ['sync-automemory.mjs', 'desk.mjs', 'task-open.mjs', 'nera-start.mjs'];
      const managed = h => {
        const command = String(h.command || '').replaceAll('\\', '/');
        return [...scripts, ...retired].some(script => {
          const suffix = '/tools/' + script;
          const at = command.indexOf(suffix);
          if (at < 0) return false;
          const next = command[at + suffix.length];
          return !next || /[\s"']/.test(next);
        });
      };
      const preserved = groups.flatMap(group => {
        if (!Array.isArray(group.hooks)) return managed(group) ? [] : [group];
        const hooks = group.hooks.filter(h => !managed(h));
        return hooks.length ? [{ ...group, hooks }] : [];
      });
      if (scripts.length && !flag('uninstall')) {
        const hooks = scripts.map(script => {
          const command = 'node "' + fwd(path.join(ROOT, 'tools', script)) + '"';
          const workspace = ' --workspace "' + fwd(WORKSPACE) + '"';
          const args = script === 'memory-hook.mjs' ? ' ' + event + workspace : workspace;
          return { type: 'command', command: command + args, timeout: event === 'Stop' ? 20 : 10 };
        });
        preserved.unshift({ hooks });
      }
      if (preserved.length) cfg.hooks[event] = preserved;
      else delete cfg.hooks[event];
    }
    if (existed && !fs.existsSync(file + '.bak-agent-memory')) fs.copyFileSync(file, file + '.bak-agent-memory');
    fs.writeFileSync(file, JSON.stringify(cfg, null, 2) + '\n');
    results.push(file + (flag('uninstall') ? '：已摘除受管 hook' : '：已写入受管 hook'));
  }
  return results.join('\n           ');
}

/** 记忆索引是本机派生库，不进 Git；新机器不建就会让召回静默降级成只看标题 */
function buildIndex() {
  const r = spawnSync(process.execPath, [path.join(ROOT, 'tools', 'memory-index.mjs'), 'build'], { encoding: 'utf8', timeout: 60000 });
  if (r.status === 0) return (r.stdout || '').trim() || '索引已重建';
  return '索引未建成：' + ((r.stderr || String(r.error || '')).trim().slice(0, 120) || '未知原因');
}

let touched = 0;
for (const file of targets) {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  const exists = fs.existsSync(file);
  const text = exists ? fs.readFileSync(file, 'utf8') : '';
  const cleaned = strip(text);
  if (exists && !fs.existsSync(file + '.bak-agent-memory')) fs.copyFileSync(file, file + '.bak-agent-memory');
  const next = flag('uninstall') ? cleaned : cleaned + (cleaned.endsWith('\n\n') ? '' : '\n') + block();
  if (next !== text) { fs.writeFileSync(file, next); touched++; }
  console.log((flag('uninstall') ? '已摘除 ' : '已写入 ') + file);
}

fs.mkdirSync(path.join(WORKSPACE, 'machines', MACHINE), { recursive: true });
console.log('');
console.log('记忆仓库：' + ROOT);
console.log('工作区  ：' + WORKSPACE);
console.log('本机标识：' + MACHINE);
console.log('更新文件：' + touched + ' 个');
console.log('记忆 hook ' + installMemoryHooks());
if (!flag('uninstall')) console.log('记忆索引 ' + buildIndex());
console.log('');
