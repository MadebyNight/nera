// 纯合成开发集；相关性标签先于实现冻结，不读取独立保留集。
const memory = (n, title, body, kind, archive = false) => ({
  id: `m-20260101-${n}`, file: archive ? 'memory/archive/2026-01.md' : 'memory/2026-01-01.md',
  anchor: `m-20260101-${n}`, title, body, kind,
});
export const corpus = [
  memory(1, '海棠租赁退款核对', '海棠租赁的退款按租期逐笔核对，退款前核对设备归还记录；仅适用于海棠租赁项目。', 'project'),
  memory(2, '银杏商城退款核对', '银杏商城退款必须核对商品签收记录，不适用于设备租赁。', 'cross-project'),
  memory(3, '海棠租赁凭据输入', '海棠租赁登录输入账号时显示账号，输入密码时只显示掩码反馈，禁止显示密码原文。', 'security'),
  memory(4, '删除工作副本前保护未推送内容', '清理 worktree 前先确认远端已有本地内容；没有推送的修改保留，不能为了清理而删除。', 'workflow'),
  memory(5, '汇报用表格方便扫读', '正式项目进展汇报优先表格，便于扫读；只适用于正式汇报，不适用于朋友闲聊。', 'scope'),
  memory(6, '朋友闲聊用短句', '日常朋友聊天用短句，不用正式项目进展汇报的表格。', 'scope'),
  memory(7, '旧会话恢复授权边界', '旧会话遇到上游错误停住，且身份匹配时可继续原任务；授权不包括其他项目，也不能重启未知进程。', 'authorization'),
  memory(8, '银杏商城测试收敛', '银杏商城已通过的用例不要反复全量测试，相关改动只跑相关测试。', 'testing'),
  memory(9, '并发名额只算运行业务终端', '十个并发名额指正在运行的业务终端，不是总会话数，纯监听不计业务名额。', 'operations'),
  memory(10, '归档的海棠水面动画', '海棠博客水面动画保持背景构图稳定，只让局部水纹流动，不让整张背景晃动。', 'archive', true),
  memory(11, '长文尾部校验约定', '背景说明。'.repeat(420) + '海棠租赁尾部验签采用青石校验码，验签时核对青石校验码原文。', 'long-body'),
  { id: 'doc:conventions.md#原文回读', file: 'conventions.md', anchor: '原文回读', title: '原文回读', body: '显式找历史约定时保留来源ID和原文入口。摘要不是全文，原文回读优先Markdown真源。', kind: 'document' },
];
const q = (key, prompt, relevant, why, extra = {}) => ({ key, prompt, relevant, why, ...extra });
export const queries = [
  q('project-refund', '海棠租赁退款要核对什么？', [1], '明确海棠租赁退款，不应混入银杏商城退款。'),
  q('other-refund', '银杏商城退款需要核对哪些记录？', [2], '明确银杏商城退款，不是设备租赁项目。'),
  q('ambiguous-refund', '退款核对怎么做？', [], '共享退款词不足以确定项目，两个不同业务规则均缺上下文。', { contextMissing: [1, 2] }),
  q('credential', '海棠租赁登录密码输入怎样反馈？', [3], '同项目同凭据输入动作。'),
  q('cleanup', '清理 worktree 前怎么保护未推送内容？', [4], '删除工作副本前的数据保全约定。'),
  q('formal-report', '正式项目进展汇报用什么排版？', [5], '正式汇报scope，不是日常闲聊。'),
  q('casual-chat', '日常朋友聊天要用表格吗？', [6], '闲聊scope，不采用正式汇报表格约定。'),
  q('recovery', '旧会话上游错误停住，恢复授权边界是什么？', [7], '明确旧会话恢复及授权边界。'),
  q('testing', '银杏商城已通过的用例还要反复全量测试吗？', [8], '明确测试收敛及对应项目。'),
  q('concurrency', '十个并发名额是总会话数还是运行业务终端？', [9], '并发口径完全匹配。'),
  q('archive', '海棠博客水面动画怎么避免背景晃动？', [10], '归档正文仍与当前水面动画问题相关。'),
  q('tail', '海棠租赁尾部验签的青石校验码是什么约定？', [11], '定位词只在长文尾部，必须覆盖全文。'),
  q('history', '找之前海棠租赁退款约定的原文', [1], '显式找具体历史保留此条原文入口，历史词不放宽其他项。'),
  q('readback', '历史约定的原文回读入口怎么保留？', ['doc:conventions.md#原文回读'], '询问原文回读操作本身。'),
  q('referent', '上次那个方案可以继续吗？', [], '不知道上次指哪一件事，不能猜旧项目。', { contextMissing: [1, 2, 7, 10] }),
  q('exposed-advice', '对于当前这些情况有什么优化建议', [], '未提供当前情况或项目，泛词不是相关性。', { contextMissing: [1, 2, 7, 8, 10] }),
  q('exposed-approval', '可以按推荐方向做，全授权', [], '未提供推荐方向，不能把泛授权套给旧授权。', { contextMissing: [7] }),
  q('daily', '煮米饭应该放多少水？', [], '日常烹饪与所有记忆无关。'),
  q('unrelated', '蓝鲸声呐频谱采样校准', [], '不在语料领域内。'),
  q('repeat-relevant', '海棠租赁退款仍按什么核对？', [1], 'seen不排除本次仍真正相关的退款规则。', { seen: [1] }),
  q('repeat-irrelevant', '换个话题，日常朋友聊天要用表格吗？', [6], '切换闲聊后旧退款seen不能提供相关性。', { seen: [1, 5] }),
  q('switch-project', '先不谈海棠租赁；现在只问银杏商城退款核对', [2], '明确切换到银杏商城，不沿用海棠租赁规则。'),
  q('history-missing', '之前说过什么？', [], '历史意图存在但主题缺失。', { contextMissing: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12] }),
];
const id = n => typeof n === 'number' ? corpus[n - 1].id : n;
export const development = queries.map(row => ({
  ...row,
  relevant: row.relevant.map(id),
  seen: (row.seen || []).map(id),
  labels: Object.fromEntries(corpus.map(entry => [entry.id, {
    label: row.relevant.map(id).includes(entry.id) ? 'relevant' : (row.contextMissing || []).map(id).includes(entry.id) ? 'context_missing' : 'irrelevant',
    reason: row.relevant.map(id).includes(entry.id) ? row.why : (row.contextMissing || []).map(id).includes(entry.id) ? `缺少确定适用对象所需上下文；${row.why}` : `本问不需要“${entry.title}”对应的主题或scope；${row.why}`,
  }])),
}));
export function markdownFiles() {
  const files = {};
  for (const row of corpus) {
    const text = row.id.startsWith('doc:') ? `## ${row.title}\n${row.body}\n` : `<a id="${row.id}"></a>\n### ${row.title}\n\n- **类型**：反馈\n- **结论**：${row.body}\n`;
    files[row.file] = (files[row.file] || '') + text + '\n';
  }
  // 同一来源ID的归档副本不能另占一票。
  files['memory/archive/2026-01.md'] += `<a id="${corpus[0].id}"></a>\n### 过时退款副本\n- **类型**：反馈\n- **结论**：仅旧副本中的红杉干扰词。\n`;
  return files;
}
