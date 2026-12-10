#!/usr/bin/env node
/** 只读健康核对：执行、产物、缺槽分开报告；completed 不是业务验收。 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { memoryInbox, workspaceRoot } from './runtime-paths.mjs';
import { fileURLToPath } from 'node:url';
const exec = promisify(execFile);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const manifest = JSON.parse(fs.readFileSync(new URL('./nera-runtime.json', import.meta.url), 'utf8'));
export const expectedAutomations = manifest.automations;
const minute = 60000;
const runTime = run => run.scheduledFor ?? run.startedAt ?? 0;
const runOutput = run => typeof run?.outputSnapshot === 'string' ? run.outputSnapshot : run?.outputSnapshot?.content ?? run?.content ?? '';

export function inspectHooks({ home = os.homedir(), root = ROOT } = {}) {
  const findings = [];
  for (const [config, events] of Object.entries(manifest.hooks)) {
    let hooks;
    try {
      hooks = JSON.parse(fs.readFileSync(path.join(home, config), 'utf8')).hooks || {};
    } catch (error) {
      if (error.code === 'ENOENT') continue;
      findings.push({ subject: config, code: 'hooks-unchecked', detail: 'Hook 配置不可读' });
      continue;
    }
    for (const [event, scripts] of Object.entries(events)) {
      const handlers = (Array.isArray(hooks[event]) ? hooks[event] : []).flatMap(item => item.hooks || [item]);
      for (const script of scripts) {
        const entry = path.join(root, 'tools', script).replaceAll('\\', '/');
        if (!fs.existsSync(entry)) {
          findings.push({ subject: config + ' ' + event, code: 'hook-not-installed', detail: script + ' 的入口文件不存在' });
          continue;
        }
        if (!handlers.some(h => String(h.command || '').replaceAll('\\', '/').includes('"' + entry + '"'))) {
          findings.push({ subject: config + ' ' + event, code: 'hook-not-configured', detail: script + ' 未指向此版本' });
        }
      }
    }
  }
  if (!findings.length && !Object.keys(manifest.hooks).some(config => fs.existsSync(path.join(home, config)))) {
    findings.push({ subject: '启动入口', code: 'hook-not-configured', detail: '未发现已配置的 CodeBuddy 或 Codex Hook' });
  }
  return findings;
}
export function localParts(ms, zone = 'Asia/Shanghai') {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23', weekday: 'short' }).formatToParts(ms).map(x => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, hour: Number(p.hour), minute: Number(p.minute), day: Number(p.day), month: Number(p.month), weekday: ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(p.weekday) };
}
function field(s, min, max) {
  const set = new Set();
  for (const piece of s.split(',')) {
    if (!/^(?:\*|\d+(?:-\d+)?)(?:\/\d+)?$/.test(piece)) throw Error('不支持的cron字段');
    const [range, stepText] = piece.split('/'), step = Number(stepText || 1);
    let [a, b] = range === '*' ? [min, max] : range.includes('-') ? range.split('-').map(Number) : [Number(range), stepText ? max : Number(range)];
    if (!step || a < min || b > max || a > b) throw Error('cron字段超范围');
    for (let n = a; n <= b; n += step) set.add(n);
  }
  return set;
}
export function scheduleMatch(rule) {
  if (String(rule).startsWith('FREQ=')) {
    const r = Object.fromEntries(rule.split(';').map(x => x.split('=')));
    if (!['DAILY', 'WEEKLY', 'HOURLY', 'MINUTELY'].includes(r.FREQ) || Object.keys(r).some(k => !['FREQ', 'BYDAY', 'BYHOUR', 'BYMINUTE', 'BYSECOND', 'INTERVAL'].includes(k)) || r.INTERVAL && r.INTERVAL !== '1' || r.BYSECOND && r.BYSECOND !== '0') throw Error('不支持的RRULE，不能推断缺槽');
    const days = r.BYDAY?.split(',').map(d => ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA'].indexOf(d));
    if (days?.some(d => d < 0) || !r.BYMINUTE && r.FREQ !== 'MINUTELY' || !r.BYHOUR && ['DAILY', 'WEEKLY'].includes(r.FREQ)) throw Error('RRULE缺少明确时刻');
    const hours = field(r.BYHOUR || '*', 0, 23), mins = field(r.BYMINUTE || '*', 0, 59);
    return p => (!days || days.includes(p.weekday)) && hours.has(p.hour) && mins.has(p.minute);
  }
  const a = String(rule).trim().split(/\s+/);
  if (a.length !== 5) throw Error('不支持的调度格式');
  const [mi, ho, da, mo, we] = [field(a[0], 0, 59), field(a[1], 0, 23), field(a[2], 1, 31), field(a[3], 1, 12), field(a[4], 0, 7)];
  if (we.has(7)) we.add(0);
  return p => mi.has(p.minute) && ho.has(p.hour) && mo.has(p.month) && (a[2] !== '*' && a[4] !== '*' ? da.has(p.day) || we.has(p.weekday) : da.has(p.day) && we.has(p.weekday));
}
export function inspectAutomation(a, options = {}) {
  const now = options.now ?? Date.now(), findings = [];
  const add = (code, detail, extra = {}) => findings.push({ code, detail, ...extra });
  if (a.error) { add('unchecked', a.error); return { id: a.id, name: a.name, status: 'unchecked', findings }; }
  if (!a.enabled) {
    const intentionalOff = options.intentionalOff || expectedAutomations.filter(x => x.expectedEnabled === false).map(x => x.name);
    const intentional = intentionalOff.includes(a.id) || intentionalOff.includes(a.name) || (options.maintenance || []).includes(a.id);
    add(intentional ? 'ok-off' : 'off-unexpected', intentional ? '登记为故意关闭/维护，不恢复' : '关闭原因未登记，仅报告不启用');
    return { id: a.id, name: a.name, status: findings[0].code, findings };
  }
  if (!Array.isArray(a.runs)) add('unchecked', '没有运行记录响应');
  const runs = (a.runs || []).slice().sort((x, y) => runTime(y) - runTime(x));
  const last = runs[0];
  if (!last) add('unchecked', '没有已知运行，不能当成功');
  else if (['dispatched', 'running', 'queued', 'starting'].includes(last.status)) add('running', '最新运行尚未交付');
  else if (last.status === 'skipped_precheck') {
    const pre = last.precheckResult;
    const diagnosticError = /(?:^|\n)\s*(?:Error(?:\s*\[[^\]]+\])?:|[A-Za-z]*Error:|Traceback\b)|terminal_surface_ownership_unavailable/i.test(pre?.stderr || '');
    add(pre?.timedOut || pre?.error || diagnosticError || pre?.stderrTruncated || (pre?.exitCode ?? last.precheckExit) !== 1 ? 'precheck-unknown' : 'skipped-by-precheck', '前检跳过不等于完成；退出1且无错误、超时或截断才视为条件未满足');
  } else if (last.status === 'skipped_missed') add('missed', '最新槽位错过补跑窗口');
  else if (['dispatch_failed', 'failed', 'cancelled'].includes(last.status)) add('failed', last.error || last.status);
  else if (/^\s*(?:[45]\d\d\s|Error:|Model returned no valid response|.*?exceeded your monthly quota)/i.test(runOutput(last))) add('provider-error', '运行显示结束，但模型返回错误，未证明交付');
  else if (last.status === 'completed') add(runOutput(last).trim() ? 'execution-observed' : 'unchecked', runOutput(last).trim() ? '有结束输出，仍须核业务产物' : '结束输出为空');
  else add('unchecked', `未知运行状态：${last.status}`);
  const grace = Number(a.missedRunGraceMinutes ?? 720) * minute;
  if (options.historyStart != null && a.enabled) {
    try {
      const matches = scheduleMatch(a.rrule), from = Math.max(options.historyStart, Number(a.createdAt || 0), Number(a.dtstart || 0));
      const seen = new Set(runs.filter(r => Number.isFinite(r.scheduledFor)).map(r => Math.floor(r.scheduledFor / minute)));
      const missing = [];
      for (let t = Math.ceil(from / minute) * minute; t <= now - grace; t += minute) {
        if (matches(localParts(t, a.timezone)) && !seen.has(t / minute)) missing.push(t);
      }
      if (missing.length) add('slot-missing', `${missing.length}个应有槽位没有记录`, { slots: missing });
    } catch (e) { add('unchecked', e.message); }
  } else add('history-unchecked', '未提供可证明的调度配置生效窗口，不凭当前配置倒推历史');
  const lastSession = runs.find(r => ['completed', 'dispatch_failed', 'failed'].includes(r.status));
  if (lastSession && lastSession !== last && /^\s*[45]\d\d\s/.test(runOutput(lastSession))) add('previous-provider-error', '最近会话以模型错误结束，之后仅跳过/仍运行');
  const severity = ['provider-error', 'failed', 'missed', 'off-unexpected', 'precheck-unknown', 'slot-missing', 'unchecked', 'running', 'skipped-by-precheck', 'execution-observed'];
  return { id: a.id, name: a.name, status: severity.find(c => findings.some(f => f.code === c)) || 'unchecked', observedAt: now, findings };
}

function memoryArchiveEvidence(inbox, runs) {
  const latest = runs.reduce((last, run) => !last || runTime(run) > runTime(last) ? run : last, null);
  const marker = runOutput(latest).split(/\r?\n/).findLast(line => line.startsWith('memory-review: '));
  if (!marker) return null;
  const dates = JSON.parse(marker.slice('memory-review: '.length)).archived;
  if (!Array.isArray(dates) || !dates.length || !dates.every(day => /^\d{4}-\d{2}-\d{2}$/.test(day))) return null;
  for (const day of dates) {
    const file = path.join(inbox, 'done', day + '.jsonl');
    const lines = fs.readFileSync(file, 'utf8').trim().split('\n');
    if (!lines.every(line => {
      const row = JSON.parse(line);
      return typeof row?.at === 'string' && (typeof row.ask === 'string' || typeof row.result === 'string');
    })) return null;
  }
  return [...new Set(dates)];
}
function artifactEvidenceFor(job, runs, root, inbox, timezone) {
  if (job.name === '记忆整理') return memoryArchiveEvidence(inbox, runs);
  const last = runs.reduce((prior, run) => !prior || runTime(run) > runTime(prior) ? run : prior, null);
  if (!last) return null;
  if (job.name === '日报任务') {
    const day = localParts(runTime(last), timezone || 'Asia/Shanghai').date;
    const file = path.join(root, '每日工作汇总', '日报', day.replaceAll('-', '') + '.md');
    const report = fs.readFileSync(file, 'utf8');
    const body = report.split(/\r?\n/).filter(line => line.trim() && !line.trimStart().startsWith('#')).join(' ').trim();
    return body && !/^[-=*\s]+$/.test(body) ? [file] : null;
  }
  // 使用任务本身返回的可解析原始检查记录。只有自然语言总结时仍需人工核验。
  const raw = runOutput(last).trim();
  const evidence = JSON.parse(raw);
  let valid = false;
  if (job.name === 'workspace独立会话监管') {
    valid = evidence.scope === 'local-terminal-agents' && evidence.scanWindow?.withinWindowComplete === true
      && Array.isArray(evidence.coverage) && Array.isArray(evidence.gaps) && Array.isArray(evidence.omittedHosts) && !evidence.omittedHosts.length;
  } else if (job.name === '个人助理巡检') {
    valid = Number.isFinite(Date.parse(evidence.generatedAt)) && Array.isArray(evidence.automations) && Array.isArray(evidence.unchecked) && Array.isArray(evidence.problems);
  } else if (job.name === '工作空间清理巡检') {
    valid = evidence.coverage?.localComplete === true && Array.isArray(evidence.plan) && Array.isArray(evidence.errors);
  } else if (job.name === '活跃任务唤醒') {
    const receipt = evidence.receipt?.result?.send ?? evidence.receipt?.send;
    valid = receipt?.accepted === true && Array.isArray(receipt.prompt?.stages) && receipt.prompt.stages.includes('turn_started');
  } else if (job.name === '卡死巡检') {
    valid = Number.isInteger(evidence.checked) && Array.isArray(evidence.stale) && Array.isArray(evidence.spinning) && Array.isArray(evidence.all);
  }
  return valid ? ['Orca 运行 ' + (last.id || runTime(last)) + ' 的结构化检查结果'] : null;
}

export async function collectHealth({ root = workspaceRoot(), inbox = memoryInbox(), now = Date.now(), call = orca, fixture } = {}) {
  if (fixture) {
    return report(fixture.automations.map(a => inspectAutomation(a, { now, historyStart: fixture.historyStart, maintenance: fixture.maintenance })), now, root, false, fixture.expectedAutomations || []);
  }
  const list = await call(['automations', 'list']);
  if (!Array.isArray(list.automations) || list.truncated || list.nextCursor || list.page?.hasMore) throw Error('自动化列表不完整');
  const maintenancePath = path.join(root, '.cache/automation-maintenance.json');
  let maintenance = [];
  try { maintenance = JSON.parse(fs.readFileSync(maintenancePath, 'utf8')).paused || []; } catch (e) { if (e.code !== 'ENOENT') throw Error('维护清单不可读，不推断关闭是否异常'); }
  let previous;
  try { previous = JSON.parse(fs.readFileSync(path.join(root, 'machines', machineName(root), 'local/nera-health/latest.json'), 'utf8')); } catch {}
  const rows = [];
  for (let i = 0; i < list.automations.length; i += 3) {
    const batch = await Promise.all(list.automations.slice(i, i + 3).map(async a => {
      try {
        const r = await call(['automations', 'runs', '--id', a.id, '--limit', '30']);
        if (!Array.isArray(r.runs)) throw Error('运行记录缺失');
        const schedule = JSON.stringify([a.rrule, a.timezone, a.enabled, a.missedRunGraceMinutes]);
        const prior = previous?.automations?.find(p => p.id === a.id && p.schedule === schedule);
        const since = prior?.configurationObservedSince ?? now;
        const oldest = r.runs.length ? Math.min(...r.runs.map(x => x.scheduledFor ?? now)) : now;
        const historyStart = Math.max(since, r.nextCursor || r.page?.hasMore ? oldest : since);
        const row = inspectAutomation({ ...a, runs: r.runs }, { now, maintenance, historyStart });
        const expected = expectedAutomations.find(x => x.name === a.name);
        let artifactEvidence;
        if (expected?.artifact && row.status === 'execution-observed') {
          try { artifactEvidence = artifactEvidenceFor(expected, r.runs, root, inbox, a.timezone); } catch { artifactEvidence = null; }
          if (artifactEvidence) row.findings.push({ code: 'artifact-verified', detail: '已核 ' + expected.artifact + '：' + artifactEvidence.join('、') });
          else row.findings.push({ code: 'artifact-unverified', detail: expected.artifact + ' 缺少可核的产物回执' });
        }
        return { ...row, artifact: expected?.artifact, artifactStatus: artifactEvidence ? 'verified' : expected?.artifact ? 'unverified' : undefined, artifactEvidence,
          schedule, configurationObservedSince: since, historyCheckedSince: historyStart };
      } catch (e) { return inspectAutomation({ ...a, error: e.message }, { now }); }
    }));
    rows.push(...batch);
  }
  return report(rows, now, root, true, expectedAutomations, inbox);
}
function report(automations, now, root, artifacts, expected, inbox) {
  const warnings = [], unchecked = [];
  const registered = automations.length;
  for (const item of expected) {
    if (item.optional || automations.some(a => a.name === item.name)) continue;
    const detail = '预期自动化未配置';
    automations.push({ name: item.name, status: 'not-configured', artifact: item.artifact, findings: [{ code: 'not-configured', detail }] });
    unchecked.push({ subject: item.name, code: 'not-configured', detail });
  }
  if (artifacts) {
    const old = fs.existsSync(inbox) ? fs.readdirSync(inbox).filter(n => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(n) && now - fs.statSync(path.join(inbox, n)).mtimeMs > 86400000) : [];
    if (old.length) warnings.push({ subject: '记忆草稿', code: 'backlog', detail: `${old.length}份草稿超过24小时未整理`, files: old });
  }
  const problems = automations.flatMap(a => a.findings.filter(f => ['provider-error', 'previous-provider-error', 'failed', 'missed', 'off-unexpected', 'slot-missing', 'precheck-unknown'].includes(f.code)).map(f => ({ subject: a.name, id: a.id, ...f }))).concat(warnings);
  unchecked.push(...automations.filter(a => a.status === 'unchecked').map(a => ({ subject: a.name, detail: a.findings.map(f => f.detail).join('；') })));
  unchecked.push(...automations.flatMap(a => a.findings.filter(f => f.code === 'artifact-unverified').map(f => ({ subject: a.name, ...f }))));
  const historyUnchecked = automations.filter(a => a.findings.some(f => f.code === 'history-unchecked')).map(a => a.name);
  return { version: 1, generatedAt: new Date(now).toISOString(), automations, problems, unchecked, summary: { total: registered, problems: problems.length, unchecked: unchecked.length, historyUnchecked: historyUnchecked.length }, historyUnchecked };
}
export async function orca(args) {
  const env = { ...process.env };
  for (const k of ['ORCA_TERMINAL_HANDLE', 'ORCA_PANE_KEY', 'ORCA_AGENT_PANE']) delete env[k];
  const { stdout } = await exec('orca', [...args, '--json'], { encoding: 'utf8', timeout: 12000, maxBuffer: 8 * 1024 * 1024, windowsHide: true, env });
  const d = JSON.parse(stdout);
  if (d.ok === false || !d.result || d.result.partial || d.result.truncated || d.result.incomplete) throw Error('Orca响应失败/不完整');
  return d.result;
}
export async function main(args = process.argv.slice(2)) {
  const value = name => { const i = args.indexOf(name); return i < 0 ? undefined : args[i + 1]; };
  const root = workspaceRoot(value('--root')), file = value('--fixture');
  const fixture = file ? JSON.parse(fs.readFileSync(file, 'utf8')) : undefined;
  const now = Date.parse(value('--now') || fixture?.capturedAt || '') || Date.now();
  const r = await collectHealth({ root, now, fixture });
  if (args.includes('--write')) {
    const dir = path.join(root, 'machines', machineName(root), 'local/nera-health');
    fs.mkdirSync(dir, { recursive: true });
    const target = path.join(dir, 'latest.json'), tmp = target + `.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(r, null, 2)); fs.renameSync(tmp, target);
  }
  if (args.includes('--json')) console.log(JSON.stringify(r));
  else { for (const a of r.automations) console.log(`${a.name} | ${a.status} | ${a.findings.map(f => f.detail).join('；')}`); for (const p of [...r.problems.filter(p => !p.id), ...r.unchecked]) console.log(`${p.subject} | ${p.detail}`); }
  return r.unchecked.length ? 2 : r.problems.length ? 1 : 0;
}
export function machineName(root) { try { return fs.readFileSync(path.join(root, '.machine'), 'utf8').trim() || 'local'; } catch { return 'local'; } }
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main().then(code => { process.exitCode = code; }).catch(e => { console.error(JSON.stringify({ status: 'unchecked', reason: e.message })); process.exitCode = 2; });
