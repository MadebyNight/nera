#!/usr/bin/env node
/**
 * agent-memory 的 hook 入口，Codex / CodeBuddy / Claude Code 通用（stdin 收 JSON，stdout 出 additionalContext）。
 *
 *   SessionStart     → 工作区内：加载用户画像 + 记忆索引标题；工作区根目录：额外加载 Nera 身份卡
 *   UserPromptSubmit → 工作区内：按本轮提问召回相关记忆；识别“记住/纠正/确认”类语句并要求写入
 *
 * 只对 cwd 位于工作区内的会话生效，其余目录静默退出。任何异常都静默退出，不阻塞会话。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { recallReadOnly, excerpt, queryTokens, selectRelevant, readSource } from './memory-index.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const workspaceFlag = process.argv.indexOf('--workspace');
// 运行现场（Nera 的工作区）与引擎仓库分开：引擎在 ROOT，Nera 在 WORKSPACE。
// 顺序：--workspace > AGENT_MEMORY_WORKSPACE > <ROOT>/.nera-workspace > ROOT（未配置时退回本仓库）。
const workspaceFile = (() => { try { return fs.readFileSync(path.join(ROOT, '.nera-workspace'), 'utf8').trim(); } catch { return ''; } })();
const WORKSPACE = path.resolve((workspaceFlag >= 0 && process.argv[workspaceFlag + 1]) || process.env.AGENT_MEMORY_WORKSPACE || workspaceFile || ROOT);
const MEM = process.env.AGENT_MEMORY_DIR ? path.resolve(process.env.AGENT_MEMORY_DIR) : path.join(ROOT, 'memory');
const fwd = (p) => p.replace(/\\/g, '/');
const norm = (p) => fwd(path.resolve(p || '.')).replace(/\/+$/, '').toLowerCase();
/** cwd 是否落在 Nera 的工作区里（含子目录）。不在里面就完全不注入：引擎仓库里的开发会话不该被 Nera 的规矩影响。 */
const insideWorkspace = (cwd) => {
  const c = norm(cwd), w = norm(WORKSPACE);
  return c === w || c.startsWith(w + '/');
};
const read = (...p) => { try { return fs.readFileSync(path.join(ROOT, ...p), 'utf8'); } catch { return ''; } };
/** 跨平台临时目录。POSIX 的 os.tmpdir() 只看 TMPDIR，Windows 只看 TMP/TEMP，
 *  所以按 TMP、TEMP、TMPDIR 的顺序认：这正是各平台和测试夹具最常用的三种写法。
 *  注意不能把 TMPDIR 放最前——macOS 系统默认就有 TMPDIR，会盖掉夹具设置的 TMP/TEMP。 */
const tempDir = () => process.env.TMP || process.env.TEMP || process.env.TMPDIR || os.tmpdir();
const readMem = (...p) => { try { return fs.readFileSync(path.join(MEM, ...p), 'utf8'); } catch { return ''; } };

function stripFrontmatter(t) { return t.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, '').trim(); }

/** 已盖章或有你反应过的判断，才值得在下次决策时回看；没验证过的猜测不往里塞 */
function loadJudgments() {
  const text = readMem('judgments.md');
  if (!text) return [];
  const out = [];
  for (const chunk of text.split(/(?=<a id=")/)) {
    if (!chunk.trimStart().startsWith('<a id="j-')) continue;
    const g = (re) => ((chunk.match(re) || [])[1] || '').trim();
    const status = g(/\*\*状态\*\*：(.+)/);
    const reaction = g(/\*\*你的反应\*\*：(.+)/);
    if (status !== '成立' && status !== '推翻' && (!reaction || reaction === '未评')) continue;
    out.push({ id: g(/^<a id="([^"]+)"/), date: g(/\*\*日期\*\*：(.+)/), title: g(/^## (.+)$/m), rule: g(/\*\*判断\*\*：(.+)/), outcome: g(/\*\*结果\*\*：(.+)/), reaction, status });
  }
  return out;
}

function recallJudgments(prompt) {
  const q = tokens(prompt);
  if (!q.size) return [];
  return loadJudgments().map((e) => {
    const tt = tokens(e.title), bt = tokens([e.rule, e.outcome, e.reaction].join(' '));
    let s = 0;
    for (const t of q) { if (tt.has(t)) s += 3; else if (bt.has(t)) s += 2; }
    return { e, s };
  }).filter((x) => x.s >= 4).sort((a, b) => b.s - a.s).slice(0, 2).map((x) => x.e);
}

const STOP = /[的了是我你他她它在和与不要有这那个吗呢吧啊就也都还把被让给对从到会能可以一下]/;
function tokens(text) {
  const out = new Set();
  for (const w of text.toLowerCase().match(/[a-z][a-z0-9_.-]{2,}/g) || []) out.add(w);
  for (const seg of text.match(/[\u4e00-\u9fff]+/g) || []) {
    for (let i = 0; i < seg.length - 1; i++) { const bg = seg.slice(i, i + 2); if (!STOP.test(bg)) out.add(bg); }
  }
  return out;
}

function recall(prompt) {
  const result = recallReadOnly(prompt, 5, { excludeJudgments: true, relevantOnly: true });
  const state = injectState();
  const hits = result.hits.map(x => {
    const repeated = Boolean(state.s.seen[x.id]);
    state.s.seen[x.id] = Date.now();
    return { ...x, repeated, rule: repeated ? '本轮再次相关，按来源核对原文。' : excerpt(x.body, prompt, 180) };
  });
  if (hits.length) state.save();
  // 不可用时只读一个有大小上限的标题索引，不扫描所有日期正文，更不信任旧库正文。
  if (result.status !== 'ready' && queryTokens(prompt).length) {
    try {
      const file = path.join(MEM, 'index.md');
      if (!fs.lstatSync(file).isSymbolicLink() && fs.statSync(file).size <= 128 * 1024) {
        const source = readSource({ file: 'memory/index.md' });
        const candidates = (source?.text || '').split(/\r?\n/).map(line => {
          const m = line.match(/^- (\d{4}-\d{2}-\d{2}) · (.+?) · (.+?) — \[[^\]]+\]\((\d{4}-\d{2}-\d{2}\.md)#(m-\d{8}-\d+)\)/);
          return m ? { date: m[1], type: m[2], title: m[3], file: 'memory/' + m[4], anchor: m[5], id: m[5], body: '', rule: '仅标题线索，索引不可用；读取原文后再采用。', summaryOnly: true } : null;
        }).filter(Boolean).filter(row => {
          const body = readSource(row.id)?.text || '';
          const expiry = body.match(/\*\*有效至\*\*：([^\r\n]+)/)?.[1]?.trim();
          return !/\*\*状态\*\*：(待确认|已归档|已取代)/.test(body) && (!expiry || expiry >= new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai' }).format(new Date()));
        });
        hits.push(...selectRelevant(candidates, prompt, 4));
      }
    } catch {}
  }
  return { ...result, hits };
}

const EXPLICIT = /记住|记一下|记下来|别忘了|以后都|以后不要|以后别|今后|从现在起|按老规矩|remember this|from now on/i;
const SOFT = /不要再|别再|不应该|不对|错了|我喜欢|我不喜欢|我更喜欢|我习惯|就这样|没错|对[，,！!]|很好|正是|这样才对|默认(用|使用|走)|偏好|规矩|约定|必须先|一律/;

/** 判断到期：到点没盖章的，在会话一开始就说，不等用户想起 */
function judgmentDue() {
  try {
    const text = readMem('judgments.md');
    if (!text) return '';
    const d = new Date();
    const todayS = d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
    const items = [];
    for (const chunk of text.split(/(?=<a id=")/)) {
      if (!chunk.trimStart().startsWith('<a id="j-')) continue;
      const st = ((chunk.match(/\*\*状态\*\*：(.+)/) || [])[1] || '').trim();
      if (st === '成立' || st === '推翻') continue;
      const due = ((chunk.match(/\*\*复核\*\*：(.+)/) || [])[1] || '').trim();
      if (!/^\d{4}-\d{2}-\d{2}$/.test(due)) continue;
      const late = Math.floor((Date.parse(todayS + 'T00:00:00Z') - Date.parse(due + 'T00:00:00Z')) / 86400000);
      if (late < 0) continue;
      items.push({
        id: (chunk.match(/^<a id="([^"]+)"/) || [])[1],
        title: ((chunk.match(/^## (.+)$/m) || [])[1] || '').trim(),
        expect: ((chunk.match(/\*\*预期\*\*：(.+)/) || [])[1] || '').trim(),
        late,
      });
    }
    if (!items.length) return '';
    const cli = 'node "' + fwd(path.join(ROOT, 'tools', 'memory.mjs')) + '"';
    const out = ['## 判断到期（先复盘再干别的）', ''];
    for (const it of items) {
      out.push('- ' + it.title + '（' + it.id + '，' + (it.late === 0 ? '今天到期' : '逾期 ' + it.late + ' 天') + '）');
      out.push('  当时的预期：' + it.expect);
    }
    out.push('', '对上结果就盖章：' + cli + ' resolve <id> --status confirmed|refuted --outcome "后来实际怎样"；');
    out.push('确实还看不到结果就明说，并把复核日期往后推：' + cli + ' resolve <id> --due YYYY-MM-DD。不许装作没看见。');
    return out.join('\n');
  } catch { return ''; }
}

/** 归属守卫：任务里点了 Run，但协调者不是我，就别接。光靠人记规则迟早会再错一次 */
function claimWarning(prompt) {
  try {
    const me = process.env.ORCA_TERMINAL_HANDLE || '';
    if (!me) return '';
    let runId = (prompt.match(/run_[a-z0-9]{6,}/i) || [])[0] || '';
    const ctxId = runId ? '' : (prompt.match(/ctx_[a-z0-9]{6,}/i) || [])[0] || '';
    if (!runId && ctxId) {
      const w = spawnSync('orca', ['orchestration', 'worker-show', '--dispatch', ctxId, '--json'], { encoding: 'utf8', windowsHide: true, timeout: 1200 });
      runId = (JSON.parse(w.stdout || '{}').result?.dispatch?.runId) || '';
    }
    if (!runId) return '';
    const show = spawnSync('orca', ['orchestration', 'run-show', '--id', runId, '--json'], { encoding: 'utf8', windowsHide: true, timeout: 1200 });
    const run = JSON.parse(show.stdout || '{}').result?.run;
    if (!run) return '';
    const owner = run.coordinator_handle || '';
    if (owner === me) return '';
    return [
      '## 归属不在你这里（' + runId + '）',
      '协调者是 ' + (owner || '（无）') + '，你是 ' + me + '。',
      '这个任务不归你：不要 check/reply/run-use，不要写 Issue，不要替对方回答待批问题。',
      '要做的是转交：orca orchestration send --to run:' + runId + ' --type status（有具体 handle 就直发），必要时 terminal send 点一下对方终端，然后告诉用户已转给谁。',
      '同一工作区可能开着几个 Nera，cwd 一样不代表同一会话。',
    ].join('\n');
  } catch { return ''; }
}

/** 每轮的注入状态：轮数 + 已经投过的记忆，用来去重和节制样例 */
/** 注入状态：轮数 + 已投过的记忆。
 *  countTurn=false 用于只读写标记、不算一轮的场景（SessionStart 标记"规矩已发过"）。
 *  会话 ID 优先，避免同一终端跨会话共用轮数；没有会话 ID 时退回终端标识。 */
function injectState({ countTurn = true } = {}) {
  const key = [process.env.ORCA_TERMINAL_HANDLE || 'default', process.env.CODEBUDDY_SESSION_ID || process.env.CLAUDE_SESSION_ID || ''].join('-').replace(/[^a-z0-9-]/gi, '') || 'default';
  const file = path.join(tempDir(), 'agent-memory-inject-' + key + '.json');
  let s = { turn: 0, seen: {} };
  try { s = { ...s, ...JSON.parse(fs.readFileSync(file, 'utf8')) }; } catch {}
  const now = Date.now();
  for (const [k, ts] of Object.entries(s.seen)) if (now - ts > 30 * 60 * 1000) delete s.seen[k];
  if (countTurn) s.turn = (s.turn || 0) + 1;
  const save = () => { try { fs.writeFileSync(file, JSON.stringify(s)); } catch {} };
  return { s, save };
}

function workspaceLayout() {
  // 目录规则以运行现场的 conventions.md 为准；没有才退回引擎仓库那份。
  // 引擎仓库讲的是 tools/assistant/memory 的位置，在 Nera 工作区里那些目录并不存在。
  const live = (() => { try { return fs.readFileSync(path.join(WORKSPACE, 'conventions.md'), 'utf8'); } catch { return ''; } })();
  const text = live || read('conventions.md');
  const card = ((text.match(/<!-- workspace-layout:start -->([\s\S]*?)<!-- workspace-layout:end -->/) || [])[1] || '').trim();
  return card ? '## 工作空间目录（每次创建文件前遵守）\n' + card : '';
}

function emit(event, text) {
  if (!text) return;
  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: event, additionalContext: text } }));
}

/** 会话级规矩：职责边界、画像、记忆索引。SessionStart 和每轮首问共用一份 */
function sessionRules(cwd) {
  const atRoot = norm(cwd) === norm(WORKSPACE);
  const lines = [];
  if (atRoot) {
    const card = stripFrontmatter(read('assistant', 'identity.md'));
    if (card) lines.push('## Nera 工作卡（职责与边界）', '', card, '');
  }
  const profile = stripFrontmatter(read('profile.md'));
  if (profile) lines.push('## 用户画像与协作偏好', '', profile, '');
  const today = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai' }).format(new Date());
  const idx = readMem('index.md').split(/\r?\n/).filter((l) => {
    if (!l.startsWith('- ')) return false;
    const id = l.match(/#(m-\d{8}-\d+)\)/)?.[1];
    if (!id) return true;
    const body = readSource(id)?.text || '';
    const expiry = body.match(/\*\*有效至\*\*：([^\r\n]+)/)?.[1]?.trim();
    return !/\*\*状态\*\*：(待确认|已归档|已取代)/.test(body) && (!expiry || expiry >= today);
  }).slice(0, 10);
  if (idx.length) lines.push('## 长期记忆索引（最近 10 条；每轮提问会自动召回相关条目，更早的用 memory.mjs search）', '', ...idx, '');
  lines.push('## 决策记录', '可能被推翻的取舍，四行写进 `assistant/decisions.md`（决策 / 为什么 / 放弃过 / 改它要连带改什么）；项目内的写项目自己的 `docs/decisions.md`。', '');
  return lines.join('\n');
}

function sessionStart(cwd) {
  const lines = [];
  if (norm(cwd) === norm(WORKSPACE)) lines.push(workdayNudge(true), '');
  const layout = workspaceLayout();
  if (layout) lines.push(layout, '');
  const due = judgmentDue();
  if (due) lines.push(due, '');
  const rules = sessionRules(cwd);
  if (rules) lines.push(rules, '');
  lines.push('记忆写入命令：node "' + fwd(path.join(ROOT, 'tools', 'memory.mjs')) + '" add --type feedback|praise|user|project|reference --title "..." --rule "..." --why "..." --apply "..."');
  // 记下这轮规矩已经发过：同一会话的首问不再整份重发，只在真没收到时补一次
  if (norm(cwd) === norm(WORKSPACE)) {
    try {
      // 只写标记，不占轮次：SessionStart 若消费掉第 1 轮，用户首句会变成第 2 轮，
      // 启动自检和首轮人设注入都不会触发。
      const st = injectState({ countTurn: false });
      st.s.rulesSent = true;
      st.save();
    } catch {}
  }
  return lines.join('\n');
}

/** 启动只读本机快照，不在每轮同步扫描Orca；提醒不是检查完成。 */
function workdayNudge(startup = false) {
  try {
    const machineFile = path.join(WORKSPACE, '.machine');
    const machine = fs.existsSync(machineFile) ? fs.readFileSync(machineFile, 'utf8').trim() || 'local' : 'local';
    const local = path.join(WORKSPACE, 'machines', machine, 'local');
    const now = new Date(), today = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai' }).format(now);
    let state = {}, snapshot;
    try { state = JSON.parse(fs.readFileSync(path.join(local, 'workday.json'), 'utf8')); } catch {}
    try {
      const file = path.join(local, 'nera-health/startup.json');
      if (fs.statSync(file).size <= 128 * 1024) snapshot = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {}
    const age = snapshot ? now.getTime() - Date.parse(snapshot.generatedAt) : Infinity;
    if (!startup && state.start === today && state.lastCheckComplete && age <= 30 * 60000) return '';
    if (!startup) return '';
    const freshness = age <= 30 * 60000 ? 'fresh' : snapshot ? 'stale' : 'unchecked';
    const lines = ['## 启动/恢复自检（提醒不算完成）', `状态：${freshness}；${state.start === today ? '今日已开工，仍核恢复状态' : '今天还没完成开工检查'}。`];
    if (snapshot?.lines) lines.push(...snapshot.lines.slice(0, 3));
    if (freshness !== 'fresh' || !snapshot?.complete) lines.push('运行 node ' + JSON.stringify(fwd(path.join(ROOT, 'tools', 'workday.mjs'))) + ' start --check，核对自动化和未结任务。');
    lines.push('待决问题留在原会话或来源 Issue，保留可定位的消息和任务编号。');
    return lines.join('\n');
  } catch { return '## 启动检查未完成\n快照不可读；请从引擎目录运行 node tools/workday.mjs start --check 核对结果。'; }
}
/** 每轮必到的五条硬规矩：直接从 orchestration.md 取，不另存副本，免得两处走样 */
function coreRules() {
  try {
    const t = read('assistant', 'orchestration.md');
    const m = t.match(/^## 五条硬规矩\n([\s\S]*?)(?=\n## )/m);
    return m ? '## 五条硬规矩\n' + m[1].trim() : '';
  } catch { return ''; }
}

function userPrompt(prompt, cwd = WORKSPACE) {
  const lines = [];
  const layout = workspaceLayout();
  if (layout) lines.push(layout, '');
  const core = coreRules();
  if (core) lines.push(core, '');
  const st = injectState();
  const day = norm(cwd) === norm(WORKSPACE) ? workdayNudge(st.s.turn === 1) : '';
  if (day) lines.push(day, '');
  // 到期判断只在会话第一轮提一次，之后不重复顶到每轮前面
  if (st.s.turn === 1) {
    const due = judgmentDue();
    if (due) lines.push(due, '');
  }
  st.save();
  // 首问补工作卡：SessionStart 要等目录信任解析，派发型会话常在它回来之前就发出第一次请求。
  // 画像、索引由 SessionStart 负责，这里不再整份重发，避免首轮注入翻倍。
  if (st.s.turn === 1 && !st.s.rulesSent && norm(cwd) === norm(WORKSPACE)) {
    const card = stripFrontmatter(read('assistant', 'identity.md'));
    if (card) lines.push('## Nera 工作卡（职责与边界）', '', card, '');
  }
  const claim = claimWarning(prompt);
  if (claim) lines.push(claim, '');
  else if (/定时汇报|定时任务/.test(prompt) && !/run_|ctx_/.test(prompt) && !/term_[0-9a-f-]{8,}/i.test(prompt)) {
    lines.push('## 归属不明（先问一句再动手）', '这是定时任务但没有 Run / Dispatch / 终端标识，而同目录可能开着多个 Nera。', '先跑 node tools/whoami.mjs 看自己是谁，再问用户"这是谁的任务"，不要直接开工。', '');
  }
  const past = recallJudgments(prompt);
  if (past.length) {
    lines.push('## 相关的既往判断（我当时怎么想、你后来怎么反应）', '');
    for (const e of past) {
      lines.push('- ' + e.date + '[' + (e.status || '待验证') + '] ' + e.title + '：' + e.rule);
      if (e.reaction && e.reaction !== '未评') lines.push('  你的反应：' + e.reaction);
      if (e.outcome && e.outcome !== '（待验证）') lines.push('  实际结果：' + e.outcome);
    }
    lines.push('', '这次别重复同样的偏，也不要把它当铁律——它只代表当时那件事。');
  }
  const recalled = recall(prompt);
  if (recalled.status !== 'ready' && st.s.turn === 1) lines.push('## 记忆检索提示', '索引不可用或过期（' + recalled.status + '）；本轮不采用旧索引正文，仅有界读取标题线索。请在已有同步入口或显式运行 node tools/memory-index.mjs build 更新；未召回不代表没有相关约定。', '');
  if (recalled.hits.length) {
    lines.push('## 与本轮相关的长期记忆（自动召回，与现场冲突时以现场为准）', '');
    let remaining = 2200;
    for (const e of recalled.hits) {
      const tag = (e.type === '技能' || e.type === '规则文档') ? e.type + '·' + e.title : e.date + '·' + e.type + '·' + e.title;
      const source = '（ID ' + e.id + '；来源 ' + e.file + (e.anchor ? '#' + e.anchor : '') + (e.summaryOnly ? '；仅摘要' : '') + '）';
      let line = '- [' + tag + '] ' + (e.repeated ? '重提：' : '') + (e.rule || '') + source;
      if (line.length > remaining) line = '- [' + String(e.title).slice(0, 80) + '] 相关原文线索' + source;
      if (line.length > remaining) continue;
      lines.push(line); remaining -= line.length;
    }
    lines.push('', '以上为有预算的摘要，不代表当前仍有效；明确撤销或替代以原文为准。需要全文运行 node tools/memory-index.mjs read <ID或受限来源路径#锚点>，索引不可用时按来源直接读原文。', '回答时如果用到了上面的记忆，用一句话说明依据。');
  }
  const mem = 'node "' + fwd(path.join(ROOT, 'tools', 'memory.mjs')) + '" add --type <user|feedback|praise|project|reference> --title "..." --rule "..." --why "..." --apply "..."';
  if (EXPLICIT.test(prompt)) {
    lines.push('', '## 记忆写入（先判断）', '这句话可能要求记住某件事。只有确实属于跨会话长期有效的规则、偏好或决策（不是本次任务的临时细节、不含凭据）才运行：' + mem + '，写完告诉用户存了哪一条；不是就跳过，不用为了合规硬写一条。');
  } else if (SOFT.test(prompt)) {
    lines.push('', '## 记忆写入（请判断）', '这句话可能包含用户的纠正、确认或稳定偏好。如果属于跨会话长期有效的内容（不是本次任务的临时细节、不含凭据），回复结束前运行：' + mem + '，并告诉用户存了哪一条；否则忽略。');
  }
  return lines.join('\n');
}

try {
  const raw = fs.readFileSync(0, 'utf8');
  const data = raw.trim() ? JSON.parse(raw) : {};
  const cwd = data.cwd || process.cwd();
  // 完全隔离：只在 Nera 的工作区内注入。引擎仓库与其它项目里不开人设、不注入记忆与派发规矩。
  if (!insideWorkspace(cwd)) process.exit(0);
  const event = data.hook_event_name || data.hookEventName || process.argv[2] || (data.prompt ? 'UserPromptSubmit' : 'SessionStart');
  if (/sessionstart/i.test(event)) emit('SessionStart', sessionStart(cwd));
  else if (/userpromptsubmit/i.test(event) && typeof data.prompt === 'string') emit('UserPromptSubmit', userPrompt(data.prompt, cwd));
} catch { /* fail-open */ }
