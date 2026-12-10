# 用户独立会话的监管

适用范围：本机 Orca 已配对的所有 environment（含远端 Linux / Mac 测试机）中**用户自己开的**终端型 Agent，不要求工作目录位于工作空间内。这不是业务派发层：原用户和原 Agent 保持任务所有权，纳管不改变归属、不注入任务、不代批权限。

没有可靠身份（远端/结构化聊天/Orca 外终端）时明确报告未覆盖，不假装覆盖。

## 远端 environment

- 已配对 environment 用 `orca environment list --json` 发现；运行时状态用 `orca environment status --environment <id> --json`，终端与 Agent 身份用 `orca terminal list --environment <id> --json`，受监督 Worker 用 `orca orchestration worker-list --environment <id> --include-remote --json`。
- 远端会话监看方式与本机相同：`terminal show` 核对 handle/incarnation/worktreeId/agentIdentity，`worktree ps` 取原生状态，必要时读目标当前屏幕。远端看不到本机工作空间的规范文件，只读观察；不要把本机验收标准套到用户会话上。
- 远端环境若不是 orcad 托管，`environment status` 会报错；此时只用 `terminal list` / `worker-list` 做只读核对，不据此判定不可用，也不尝试部署。
- **派往远端必须把规则内联进 spec**，不要依赖它读本机 `assistant/` 文件。

## 入口

- 先加载 Orca skill。已有原生 Dispatch 前言的 Worker、监管，以及本文件的覆盖协调者，不再注册，避免递归。
- 覆盖协调者由 Orca 自动化触发（本机当前没有配置，`orca automations list` 为空时可手动跑一次）。普通会话不自行触发，也不另建同名自动化。
- 首次接入优先等待覆盖协调者为自己的真实 handle/incarnation 报告纳管；不能因监管尚未启动就假装已覆盖。无法识别自身时说明覆盖待定，不凭标题猜测。
- 权限边界仍以用户交办为准，不因已监管获得额外授权。

## 覆盖协调者

1. 读本文件、`orchestration.md`、`supervisor.md`，创建 objective 以 `workspace-independent-coverage:v1` 开头的原生 Run。已存在多个活跃覆盖协调者时，按 created_at、id 最早者持有发现权，其余结束。
2. 只读发现：`terminal list` / `worktree ps` / `run-list` / `worker-list`，只取近 72 小时、最多 80 个 Run。这是刻意限定的扫描窗口，不要为了"补全"跨全部 Run 手工核一遍。
3. 按 host + terminal handle + incarnation 去重，排除监管自身和已完成的历史监管。`monitor-running` 表示已有监管；`missing-monitor` 才补，`duplicate-monitors` 报告责任方处理，不重派。
4. 每个活跃用户会话配一个常驻监管，本轮最多新派 3 个，超出报告排队。监管取 `监·<两到三字>` 写进 `--task-title`，spec 首行 `【覆盖协调者→监·X】`，包含目标 handle/incarnation/worktreeId、`coverage-target`、独立会话模式和上级 Run。不对原会话执行 `dispatch --inject` 或 `worker-start --terminal`，不改其 Run 绑定。
5. 监管真实失败/退出由协调者按原生恢复协议处理；状态不明不杀进程、不重复启动。

## 独立会话监管模式

本模式追加到 `supervisor.md`，目标不要求有 Dispatch，监管自身必须有真实 Dispatch。

- 开始先 `terminal show --terminal <目标>` 核对 handle/incarnation/worktreeId/agentIdentity；不匹配立即报告目标已替换，不向旧地址发送。
- 用 `worktree ps` 精确匹配 tabId:leafId 获取 working/permission/idle/done；需要时读目标当前屏幕，不读全量历史。
- 观察一次就报结论，不连续轮询。**目标还在跑就继续挂着**，不因一轮观察结束就结算；连续两轮空闲/完成、目标退出或上级通知收尾才结算。
- 普通已授权工具确认按 `supervisor.md` 边界逐项核对；未知业务授权和黑名单只上报协调者，不发送"继续"、不批准、不代跑业务。
- 原生 idle/done 只表示这一轮空闲，不证明业务验收通过。
- 禁止关闭、重启或 release 被观察的用户会话。

## 测试模式

自动化或手动验证明确给定 testTarget 时，只观察该真实终端，不批准权限、不发输入、不改业务文件；完成两次原生观察后报告并回收监管。生产扫描不能把测试成功当作全类型会话已覆盖。
