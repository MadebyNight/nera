# 记忆引擎（最小可用版）

开源版不包含内部那套 capture / hook / relevance / 桌面确认台。为了让同事能重建自己的长期记忆，
仓库提供了一个**零依赖的最小引擎** `tools/memory.mjs` 和这份扩展说明。

它不是内部引擎的等价替代；它只保证：

- 文件格式固定、可读、可 diff。
- `add / list / show / search / lint / reindex` 六个命令可用。
- 不依赖数据库、外部服务或个人工作区。

## 1. 文件格式

```text
memory/
  index.md            L1 索引：一行一条，最新在上
  YYYY-MM-DD.md       L2 当日全文：只有值得保留的内容才建
  archive/YYYY-MM.md  L3 归档（可选）
  judgments.md        先记后验的判断
```

`memory/index.md` 用两个标记界定条目区：

```markdown
<!-- entries:start -->
- 2026-11-30 · feedback · 删除前先证明远端已有内容 — 删目录或分支前确认工作区干净、不领先上游、HEAD 在远端分支上
<!-- entries:end -->
```

当日文件：

```markdown
# 2026-11-30

## feedback · 删除前先证明远端已有内容

- **规则**：删目录或分支前确认工作区干净、不领先上游、HEAD 在远端分支上
- **为什么**：曾差点删掉未推送的工作
- **适用**：清理本地副本前
```

类型固定为：

| 类型 | 用途 |
|---|---|
| `user` | 用户是谁、稳定偏好 |
| `feedback` | 纠正与确认 |
| `praise` | 认可过的做法 |
| `project` | 目标与决策背景 |
| `reference` | 外部系统位置 |

## 2. 命令

```bash
# 新增（同一天同类型同标题会覆盖旧条目，不会重复）
npm run memory -- add --type feedback \
  --title "删除前先证明远端已有内容" \
  --rule "删目录或分支前确认工作区干净、不领先上游、HEAD 在远端分支上" \
  --why "曾差点删掉未推送的工作" \
  --apply "清理本地副本前"

npm run memory -- list --limit 20
npm run memory -- show 2026-11-30
npm run memory -- search 删除
npm run memory -- lint
npm run memory -- reindex
```

也可以直接调用 `node tools/memory.mjs ...`，或用 `--root` / `--dir` 指向别的工作区。

`lint` 会检查：

- 索引行格式、类型、日期、空规则；
- 重复条目；
- 当日文件标题与章节类型；
- 索引条目在当日文件里是否有对应章节。

`reindex` 从所有 `YYYY-MM-DD.md` 重建索引，适合手工整理或迁移后修复索引。

## 3. 约定

- 只收**跨机器有效**的内容；本机路径、分支状态、脏文件数属于 `machines/` 导航。
- 不写 Token、密码、私钥、客户数据、健康 / 财务 / 关系等敏感信息。
- 记忆是写入时的快照；与代码冲突时以现场为准，并更新那条记忆。
- 没有值得保留的内容就不建日期文件。
- `add` 是读-改-写；多进程并发写入时，建议在调用方加 `proper-lockfile` 锁（依赖已在仓库里）。

## 4. 怎么接进 Nera

Nera 当前只把 `profile.md` 与 `assistant/persona/NERA-SOUL.md` 注入提示词，**不会自动读 memory**。
最小接法有两种：

### 4.1 让 Agent 自己查（推荐起步）

在任务提示词里加一句：

```text
开始前先运行 `npm run memory -- search <关键词>` 与 `npm run memory -- list --limit 10`，
只采用与当前任务相关、且与现场代码不冲突的条目。
```

任务完成后，由 Agent 决定是否写回：

```bash
npm run memory -- add --type feedback --title "..." --rule "..."
```

### 4.2 在派发前注入（需要改代码）

在 `cloud/scheduler.mjs` 的 `assembleTaskPrompt` 里读取 `memory/index.md` 的前 N 条，拼进 prompt。
建议只注入索引行，不要把所有日期文件塞进去；需要细节时再让 Agent `search`。

伪代码：

```js
const index = readTextSafe(path.join(repoRoot, 'memory/index.md'));
const lines = index.split('\n').filter((l) => l.startsWith('- ')).slice(0, 10);
parts.push(`## Memory Index\n${lines.join('\n')}`);
```

## 5. 从旧笔记迁移

1. 把旧笔记按日期拆成 `memory/YYYY-MM-DD.md`，每段用 `## type · title` + `- **规则**：...`。
2. 运行 `npm run memory -- reindex`。
3. 运行 `npm run memory -- lint`，修掉格式错误与重复条目。
4. 人工抽查 10 条，确认没有秘密、没有只对本机有效的路径 / 分支状态。

如果旧笔记没有固定结构，可以先写一个小脚本做一次性转换；转换脚本不要提交，放在
`.cache/` 或仓库外。

## 6. 扩展路线

内部版的能力可以按需逐块补回来：

| 内部能力 | 最小替代 | 扩展方式 |
|---|---|---|
| `memory-index.mjs` 搜索索引 | `index.md` + `search` 线性扫描 | 换 SQLite FTS5 / 向量检索，保留文件为真源 |
| `memory-hook.mjs` 会话注入 | 任务提示词里让 Agent 自己 `search` | 在 `memory-hook` 类 Hook 里注入索引前 N 条 |
| `memory-capture.mjs` 自动捕获 | 任务结束后人工 / Agent 显式 `add` | 监听会话结束事件，抽取候选记忆，人工确认后写入 |
| `memory-relevance-eval` | 无 | 建一组查询→期望条目的 fixture，离线评估召回率 |
| 桌面确认台 | 无 | 用任意静态页 / CLI 审阅待写入条目 |
| 归档轮转 | 手工创建 `archive/YYYY-MM.md` | 定时把上月日期文件合并归档并从索引移除 |

扩展时守住两条：

1. `memory/` 里的 Markdown 始终是真源，索引与向量库都可重建。
2. 自动捕获只能产生候选，最终写入要有人或规则确认，避免把噪声写进长期记忆。

## 7. 边界

- 这是单用户、单工作区的参考实现，没有鉴权、加密、多租户。
- 不做语义检索；`search` 是大小写不敏感的子串匹配。
- 不做并发控制；多进程写入请自行加锁。
- 不替代 Nera 的 `memory-lock`：那个锁只保护云端验收日志，不保护 CLI 写入。

## 8. 验收

```bash
npm run memory -- add --type project --title "示例" --rule "示例规则"
npm run memory -- list
npm run memory -- lint
npm test
```

期望：`lint` 0 errors，`npm test` 全部通过。
