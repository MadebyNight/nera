import test from 'node:test';
import assert from 'node:assert/strict';
import { selectRelevant } from './memory-index.mjs';
import { corpus, development } from './memory-relevance.fixture.mjs';
import { evaluate, fixtureHash } from './memory-relevance-eval.mjs';

const rows = corpus.map(r => ({ ...r, type: r.kind === 'document' ? '规则文档' : '反馈', date: '2026-01-01' }));
test('开发集在实现前冻结，276配对全部标注且缺上下文不冒充无关', () => {
  assert.equal(fixtureHash(), 'fa8219108bd070a3a7e2d0e8146f404cdad4517c580feca192632d5756768f42');
  assert.equal(development.length, 23);
  for (const q of development) {
    assert.equal(Object.keys(q.labels).length, 12);
    for (const label of Object.values(q.labels)) { assert.ok(['relevant', 'irrelevant', 'context_missing'].includes(label.label)); assert.ok(label.reason.length > 5); }
  }
});
for (const q of development) {
  test(`集中筛选：${q.key}`, () => {
    const ids = selectRelevant(rows, q.prompt, 5, { seen: Object.fromEntries(q.seen.map(id => [id, true])) }).map(r => r.id);
    assert.deepEqual(ids.slice().sort(), q.relevant.slice().sort());
    assert.deepEqual(selectRelevant(rows, q.prompt, 5).map(r => r.id), ids, 'seen不构成相关性证据');
  });
}
test('完整schema开发集端到端逐输出评测，候选与筛选分列且预算有效', async () => {
  const report = await evaluate({ mode: 'current' });
  assert.equal(report.schema, '3'); assert.equal(report.corpusEntries, 12);
  const s = report.summaries.current;
  assert.equal(s.recalled, 16); assert.equal(s.FP, 0); assert.equal(s.unknown, 0); assert.equal(s.emptySuccess, 7);
  for (const q of report.methods.current) {
    assert.ok(q.items <= 5); assert.ok(q.characters <= 2200); assert.ok(q.elapsedMs >= 0);
    assert.ok(q.output.every(r => r.reason && r.verdict === 'TP'));
  }
});
