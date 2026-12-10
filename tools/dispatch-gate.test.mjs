import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

test('派发门禁要求每条验收关联可核出处，Nera 判断需有需求依据', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nera-dispatch-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const sample = fs.readFileSync(new URL('../assistant/spec-template.md', import.meta.url), 'utf8')
    .replace('<消息 ID、链接或可定位的会话时间>', '会话 msg-1').replace('<用户实际要求>', '原线程可继续跟进')
    .replace('<确认记录或已生效决定的来源>', '来源 Issue #12').replace('<决定的具体内容>', '按原事项负责人投递')
    .replace('<当前调研、代码或测试证据>', '工具定向测试').replace('<实现选择及理由>', '按任务编号接续');
  const file = path.join(root, 'spec.md');
  const check = contents => {
    fs.writeFileSync(file, contents);
    return spawnSync(process.execPath, [fileURLToPath(new URL('./dispatch-gate.mjs', import.meta.url)), file],
      { encoding: 'utf8', env: { ...process.env, AGENT_MEMORY_WORKSPACE: root } });
  };
  assert.equal(check(sample).status, 0);
  const missing = check(sample.replace(/## 用户要求与目标对应[\s\S]*?(?=## 判据卡)/, ''));
  assert.equal(missing.status, 1);
  assert.match(missing.stdout, /缺用户要求与目标对应/);
  assert.match(check(sample.replace('| AC2 | R2 |', '| AC2 | R9 |')).stdout, /AC2 须唯一并关联/);
  assert.equal(check(sample.replace('| AC2 | R2 |', '| AC2 | R3 |')).status, 1);
});

test('活动规格保留旧标识或待决问题时，不会因缺少旧服务自动放行', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nera-dispatch-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, 'sample.md');
  for (const marker of ['qform: 待交接', 'map: complete-in-old-cache', '问卷：未定', '待决：如何交付？']) {
    fs.writeFileSync(file, marker + '\n');
    const result = spawnSync(process.execPath, [fileURLToPath(new URL('./dispatch-gate.mjs', import.meta.url)), file],
      { encoding: 'utf8', env: { ...process.env, AGENT_MEMORY_WORKSPACE: root } });
    assert.equal(result.status, 1);
    assert.match(result.stdout, /原会话或来源 Issue/);
  }
});
