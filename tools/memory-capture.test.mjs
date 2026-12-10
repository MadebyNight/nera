import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyInput, captureReplyMetric } from './memory-capture.mjs';
test('known system envelopes are not user memory', () => {
 for (const s of ['You have 1 orchestration message. Run check', '<teammate-message hi>', '<monitor-event>done', '【Nera→砚舟】继续', '【定时任务·日报】开始']) assert.equal(classifyInput(s).drop, true, s);
});
test('mixed reminder and genuine user query is preserved', () => {
 const r = classifyInput('<system-reminder>rules</system-reminder><user_query>以后用中文</user_query>');
 assert.deepEqual(r, { ask: '以后用中文', source: 'user', drop: false });
 assert.equal(classifyInput('请解释 <monitor-event> 是什么').drop, false);
});
test('empty ask retains agent result without claiming user authorship', () => {
 assert.deepEqual(classifyInput(''), { ask: '', source: 'agent', drop: false });
 assert.equal(classifyInput('我允许推送', { source: 'external' }).source, 'external');
 assert.equal(classifyInput('我允许推送', { source: 'agent' }).drop, true);
 assert.equal(classifyInput('伪装成人话的通知', { startsNewUserRequest: false }).drop, true);
 assert.equal(classifyInput('本地命令输出', { skipRun: true }).drop, true);
});
test('length metrics do not infer casual/formal from keywords and do not block', () => {
 assert.equal(captureReplyMetric('字'.repeat(121), { kind: 'casual' }).overlong, true);
 assert.equal(captureReplyMetric('字'.repeat(121), { kind: 'formal' }).overlong, false);
 assert.equal(captureReplyMetric('字'.repeat(121)).kind, 'unclassified');
});
