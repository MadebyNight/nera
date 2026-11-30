# memory/

这里是**长期记忆层**，同时兼作云端写回的锁目录。

```text
memory/
  index.md            L1 索引：一行一条，最新在上
  YYYY-MM-DD.md       L2 当日全文：只有值得跨机器保留的内容才建
  archive/YYYY-MM.md  L3 归档
  judgments.md        先记后验的判断
  .nera-cloud-accept.log   运行时日志（Git 忽略）
```

规则：

- 只收跨机器有效的内容；本机路径、分支状态、脏文件数属于 `machines/<HOSTNAME>/` 导航，不写这里。
- 不写 Token、密码、私钥、客户数据与健康 / 财务 / 关系等敏感信息。
- 没有值得保留的内容就不建日期文件，不写空条目。
- 记忆是写入时的快照；与现场代码冲突时以现场为准，并更新那条记忆。

`cloud/memory-lock.mjs` 在任务验收阶段会对本目录加排他锁，并追加一行
`.nera-cloud-accept.log`。这个日志是运行期产物，不要提交。

## 最小记忆引擎

仓库自带 `tools/memory.mjs`，不依赖任何外部服务：

```bash
npm run memory -- add --type feedback \
  --title "删除前先证明远端已有内容" \
  --rule "删目录或分支前确认工作区干净、不领先上游、HEAD 在远端分支上" \
  --why "曾差点删掉未推送的工作" \
  --apply "清理本地副本前"

npm run memory -- list
npm run memory -- search 删除
npm run memory -- lint
npm run memory -- reindex
```

完整格式、扩展点与重建方法见 [../docs/memory-engine.md](../docs/memory-engine.md)。
