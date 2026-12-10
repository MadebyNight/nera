import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { inspectAutomation, inspectHooks, scheduleMatch, localParts, collectHealth, expectedAutomations } from './automation-health.mjs';
const now = Date.parse('2026-11-12T12:00:00+08:00');
const base = { id: 'a', name: '任务', enabled: true, timezone: 'Asia/Shanghai', rrule: '0 22 * * 1-5', createdAt: 0, missedRunGraceMinutes: 30 };
test('completed + 402 is provider-error, never success', () => {
 const r = inspectAutomation({ ...base, runs: [{ status: 'completed', content: '402 Copilot: quota exceeded', scheduledFor: now - 3600000 }] }, { now });
 assert.equal(r.status, 'provider-error');
});
test('maintenance and deliberate disabled tasks are not auto-enabled', () => {
 assert.equal(inspectAutomation({ ...base, enabled: false }, { now }).status, 'off-unexpected');
 assert.equal(inspectAutomation({ ...base, enabled: false }, { now, maintenance: ['a'] }).status, 'ok-off');
 assert.equal(inspectAutomation({ ...base, name: 'DEV同步', enabled: false }, { now }).status, 'ok-off');
});
test('precheck timeout/error is not a harmless skip', () => {
 assert.equal(inspectAutomation({ ...base, runs: [{ status: 'skipped_precheck', precheckResult: { exitCode: 1 } }] }, { now }).status, 'skipped-by-precheck');
 assert.equal(inspectAutomation({ ...base, runs: [{ status: 'skipped_precheck', precheckResult: { exitCode: 1, timedOut: true } }] }, { now }).status, 'precheck-unknown');
});
test('precheck exit 1 with a command error is unknown, not a normal skip', () => {
 const result = stderr => inspectAutomation({ ...base, runs: [{ status: 'skipped_precheck', precheckResult: { exitCode: 1, stderr } }] }, { now });
 assert.equal(result('Error: Command failed: orca terminal list\nterminal_surface_ownership_unavailable').status, 'precheck-unknown');
 assert.equal(result('node:internal/errors:985\n  throw err;\n\nTypeError: invalid response').status, 'precheck-unknown');
 assert.equal(result('Traceback (most recent call last):').status, 'precheck-unknown');
 assert.equal(result('No candidates in the current window').status, 'skipped-by-precheck');
 assert.equal(inspectAutomation({ ...base, runs: [{ status: 'skipped_precheck', precheckResult: { exitCode: 1, stderrTruncated: true } }] }, { now }).status, 'precheck-unknown');
});
test('missing slots and provider errors coexist, bounded by creation and grace', () => {
 const r = inspectAutomation({ ...base, createdAt: Date.parse('2026-11-10T23:00:00+08:00'), runs: [{ status: 'completed', content: '402 failure', scheduledFor: Date.parse('2026-11-10T22:00:00+08:00') }] }, { now, historyStart: Date.parse('2026-11-09T00:00:00+08:00') });
 assert.equal(r.status, 'provider-error');
 assert.deepEqual(r.findings.find(f => f.code === 'slot-missing').slots, [Date.parse('2026-11-11T22:00:00+08:00')]);
});
test('current config alone does not prove historical missing slots', () => {
 const r = inspectAutomation({ ...base, runs: [] }, { now });
 assert.ok(r.findings.some(f => f.code === 'history-unchecked'));
 assert.ok(!r.findings.some(f => f.code === 'slot-missing'));
});
test('cron steps, Sunday, timezone, RRULE and unsupported syntax', () => {
 assert.ok(scheduleMatch('0 9-21/2 * * 1-5')(localParts(Date.parse('2026-11-12T09:00:00+08:00'))));
 assert.ok(!scheduleMatch('0 9-21/2 * * 1-5')(localParts(Date.parse('2026-11-12T10:00:00+08:00'))));
 assert.ok(scheduleMatch('0 8 * * 7')(localParts(Date.parse('2026-11-15T08:00:00+08:00'))));
 assert.ok(scheduleMatch('FREQ=WEEKLY;BYDAY=MO,WE,TH;BYHOUR=22;BYMINUTE=0')(localParts(Date.parse('2026-11-12T22:00:00+08:00'))));
 assert.throws(() => scheduleMatch('FREQ=MONTHLY;BYHOUR=22;BYMINUTE=0'));
 assert.throws(() => scheduleMatch('garbage'));
});
test('pagination/lookup failure remains unchecked, completed empty remains unchecked', async () => {
 assert.equal(inspectAutomation({ ...base, runs: [{ status: 'completed', content: '' }] }, { now }).status, 'unchecked');
 const r = await collectHealth({ root: '/nonexistent-root', now, call: async args => args[1] === 'list' ? { automations: [base] } : Promise.reject(Error('unavailable')) });
 assert.equal(r.automations[0].status, 'unchecked');
 assert.ok(r.unchecked.some(x => x.subject === '任务'));
});
test('expected automation missing is visible even when Orca lists zero jobs', async () => {
 const r = await collectHealth({ root: '/nonexistent-root', now, call: async () => ({ automations: [] }) });
 assert.equal(r.summary.total, 0);
 assert.equal(r.automations.length, expectedAutomations.filter(a => !a.optional).length);
 assert.ok(r.automations.every(a => a.status === 'not-configured'));
 assert.ok(r.unchecked.some(x => x.subject === '记忆整理' && x.code === 'not-configured'));
 assert.ok(!r.unchecked.some(x => x.subject === 'DEV同步'));
});
test('memory review requires an actual archive matching the run receipt', async t => {
 const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nera-memory-artifact-'));
 t.after(() => fs.rmSync(root, { recursive: true, force: true }));
 const call = async args => args[1] === 'list'
   ? { automations: [{ ...base, name: '记忆整理' }] }
   : { runs: [{ scheduledFor: now, status: 'completed', content: 'memory-review: {"archived":["2026-11-12"]}' }] };
 const check = async () => (await collectHealth({ root, now, call, inbox: path.join(root, '.cache/memory-inbox') })).automations[0].artifactStatus;
 assert.equal(await check(), 'unverified');
 const archive = path.join(root, '.cache/memory-inbox/done');
 fs.mkdirSync(archive, { recursive: true });
 fs.writeFileSync(path.join(archive, '2026-11-12.jsonl'), JSON.stringify({ at: '2026-11-12T10:00:00Z', ask: '按已确认的方案继续' }) + '\n');
 assert.equal(await check(), 'verified');
});
test('hook check reports missing Stop capture and verifies the current checkout', t => {
 const home = fs.mkdtempSync(path.join(os.tmpdir(), 'nera-hooks-check-'));
 t.after(() => fs.rmSync(home, { recursive: true, force: true }));
 const root = path.join(home, 'engine');
 fs.mkdirSync(path.join(root, 'tools'), { recursive: true });
 for (const s of ['memory-capture.mjs', 'memory-hook.mjs']) fs.writeFileSync(path.join(root, 'tools', s), '');
 assert.equal(inspectHooks({ home, root })[0].code, 'hook-not-configured');
 fs.mkdirSync(path.join(home, '.codex'));
 const hook = (script, dir = root) => ({ hooks: [{ command: 'node "' + dir + '/tools/' + script + '"' }] });
 const file = path.join(home, '.codex', 'hooks.json');
 const hooks = { SessionStart: [hook('memory-hook.mjs')], UserPromptSubmit: [hook('memory-hook.mjs')] };
 fs.writeFileSync(file, JSON.stringify({ hooks: { ...hooks, Stop: [hook('memory-capture.mjs', '/old-checkout')] } }));
 assert.match(inspectHooks({ home, root })[0].detail, /memory-capture/);
 fs.writeFileSync(file, JSON.stringify({ hooks: { ...hooks, Stop: [hook('memory-capture.mjs')] } }));
 assert.deepEqual(inspectHooks({ home, root }), []);
 fs.unlinkSync(path.join(root, 'tools', 'memory-capture.mjs'));
 assert.equal(inspectHooks({ home, root })[0].code, 'hook-not-installed');
});

test('已结束的日报、监管和巡检按各自证据核验；无证据的产物进入待核', async t => {
 const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nera-automation-output-'));
 t.after(() => fs.rmSync(root, { recursive: true, force: true }));
 const jobs = ['个人助理巡检', 'workspace独立会话监管', '日报任务'].map((name, i) => ({ ...base, id: 'a' + i, name }));
 const outputs = ['结束', '完成', '完成'];
 const call = async args => args[1] === 'list' ? {automations: jobs}
   : {runs: [{status: 'completed', scheduledFor: now, content: outputs[jobs.findIndex(a => a.id === args[3])]}]};
 const check = () => collectHealth({root, now, call});
 const first = await check();
 for (const a of jobs) assert.ok(first.unchecked.some(i => i.subject === a.name));
 outputs[1] = JSON.stringify({scope:'local-terminal-agents', coverage:[], gaps:[], omittedHosts:[], scanWindow:{withinWindowComplete:true}});
 const daily = path.join(root, '每日工作汇总/日报'); fs.mkdirSync(daily, {recursive:true});
 fs.writeFileSync(path.join(daily, '20261112.md'), '# 日报\n\n完成设备状态回读。\n');
 const second = await check();
 assert.equal(second.automations.find(a => a.name === jobs[1].name).artifactStatus, 'verified');
 assert.equal(second.automations.find(a => a.name === jobs[2].name).artifactStatus, 'verified');
 assert.ok(second.unchecked.some(i => i.subject === jobs[0].name));
});
