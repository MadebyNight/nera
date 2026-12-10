# 编排：Nera → Worker

原生协议以 `orca skills get orchestration` 为准，Nera 全链路架构与端到端状态机以 [docs/architecture.md](../docs/architecture.md) 为准。本文只写本地增量：谁验收、证据口径、台账。

## 谁看谁

| 角色 | 谁派它 | 做什么 | 能自己定 | 必须上报 |
|---|---|---|---|---|
| Nera | 用户 | 拆任务、写 spec、派 Worker、收证据、记事 | 拆几件、派谁、返工、Issue 进展 | 红线、范围扩大、第 5 次返工仍不过 |
| Worker | Nera | 实现、自验、带证据交付 | 授权内实现、重试、换验证方式 | 黑名单、范围外动作 |
| 监管 | Nera（每个 Worker 一个） | 独立验收；异常上报 | 判定通过或退回 | 证据不可核、`unverifiable` |
| 覆盖协调者 | Orca 自动化 | 只观察用户独立会话 | 派监管 | 不代批、不派业务 |

Worker 交付后由它配对的监管验收，Nera 只判"证据可核、结论对得上"。监管不写业务文件、不改目标、不给自己派监管。

## 五条硬规矩

1. **结算只认证据**：`done`、`idle`、`succeeded`、`input_accepted`、文件存在、投递成功都不算完成。
2. **一个 Worker 配一个监管**，监管在交付后启动，只做独立验收；不并发盯屏。
3. **派发后 5 分钟内看一次 `worker-list`**，确认有执行痕迹；同类任务 ≥3 件先派 1 件跑稳。
4. **不轮询、不看门狗**：派完就结束回合，Orca 会唤醒；`check` 消费即标记，不手工 ACK。
5. **状态不明先核实**，不杀进程、不重启、不重派；`worker-stop`/`worker-abandon` 只按回执走。

## 开工顺序

1. 记录原会话和消息编号，或 GitHub Issue 地址。将目标、约束及可核的要求逐条列入规格。
2. 需要用户决定时，在这个来源说明问题、选项与影响。沿用原任务编号跟进，收到答复后记录原话与引用。
3. 依 `assistant/spec-template.md` 写判据卡。旧规格先在来源核对未决项，保留可回查的迁移记录，再用新的引用替换旧字段。
4. 用 `run-create --objective`、`task-create --spec`、`worker-start --task` 派发。依赖使用 `--deps`，核对可运行项用 `task-list --ready`。
- **派发前过闸门**：`node tools/dispatch-gate.mjs <spec.md>`。spec 缺判据卡、禁止手段、检查点或结算口径，闸门不通过就不许 `worker-start`。模板见 `assistant/spec-template.md`。
- 派 Worker 时同时建一个验收 Task，`--deps <Worker 的 task_id>`；Worker 结算后它自动变成 ready，用 `task-list --ready` 取。
- spec 五要素：目标、变更、约束、可编辑范围、可观测验收；写明非零退出是否等于失败。首行 `【Nera→白鹭】task_xxx ｜ 目标：…`，命名见 `message-names.md`。
- 大改前先做一次不判分的全链路探测，把会拦路的字段和入口一次列全，再决定改哪几处。
- 配额：同时运行的业务终端 ≤ 10，只监听、只验收的终端不计。同文件并行写必须隔离，不重复派发。
- **一个目标只配一个执行 Worker**，监管另算。小改动（单文件、单行为）不拆成多个并发 Worker 抢同一处；同一目标的后续只在原 Task 已失败或阻塞时走 `--retry-of`，已完成的新开 Task。
- 权限确认：用户在 Orca 打开"Let coordinators approve"时用 `orca orchestration approve/deny --dispatch --prompt`；没打开就上报用户，不用 `terminal send` 代敲。
- 用户还要继续用的会话用 `--keep-open`；否则 worker_done 后约 2 分钟自动回收，要提前收用 `worker-release`。

## 结算

- Worker 只发一次 `worker_done`，带 succeeded/failed 和可核证据（提交、测试输出、差异、报告路径）。
- Nera 收到后，由 `local/runner.mjs` 独立验收阶段（`phase: 'acceptance'` / `'rework'`）或对应监管任务对照原始需求、diff 与测试输出独立核验，不再使用已废弃的 `acceptance-for=` 行协议。
- 监管自己跑定向测试、读 diff 与输出、对照原始需求，给出通过或具体缺陷；最多自动返工 5 次，第 5 次仍不过上报用户。
- Nera 只判两件事：证据能不能核、结论和证据对不对得上。对不上打回监管，不自己接手验证。监管确认通过且两项 Task 均结算后，在原会话或 Issue 登记 Task、独立结论、复验命令和证据。
- 不允许降低验收标准、跳过测试、把"文件存在"当完成。
- 失败重试用 `--retry-of`；连续 3 次启动失败由 Orca 熔断，不新建 Run 或 Task 绕道。

## 跨会话与验收

- 回到来源会话或 Issue 处理澄清。线程与事项有唯一编号时按编号接续，归属未知时保留待核。
- 终端和 Bot 的原生投递回执分别核实。收到消息、开始执行、独立验收分别登记。
- 已撤销或替代的任务保留原交付和决定引用。退回同一项时沿用对应验收记录。
- 运行状态从 Orca 的 `worker-list --full --json` 核对。需要用户决定时记录最后已证实的状态和具体问题。
- 需求评审使用原稿、原型和可定位的段落。把需要修改的内容和最终验收结果写回来源。
## 升级与台账

- 三档：授权内直接做并记账；中等风险当轮给选项、推荐和影响；红线停该线，其余照常。拿不准往高一级报。
- 上报格式：结果 → 证据 → 风险/待决 → 下一步。不写"请指示"，不刷屏重复同一事件。
- 长期事务写 Issue，执行过程看 Orca，不另建本地待办；建单不等于获得执行授权。
- 主动打扰只在四类：需要决策、真实阻塞、重要变化、验收完成。

## 本地增量（原生 skill 没覆盖的坑）

- **命令都在 `orca orchestration` 组下**：`run-create` / `worker-start` / `worker-show` / `worker-read` / `send` / `check` / `reply` / `worker-release`。顶层没有 `orca worker-start`，`orca --help` 也不列全子命令组；查不到就用 `orca agent-context --json` 或 `orca skills get orchestration`，不要据此断言版本退化。
- **`worker-list` / `worker-show` 要带 `--full --json`** 才拿得到 `projection.liveness`、`attention`、`observation.agentWait`；不带 `--full` 可能只返回精简字段，缺字段代表没取得证据，不等于没有等待。
- **派活一律走 `worker-start`**（有真实 Dispatch 和 `worker_done`），不用 `terminal send` 往别人终端敲业务指令；那是唤醒和权限确认用的。
- `ready`/`input_accepted` 不证明任务已开工。派发后直接 `check --wait --timeout-ms 30000` 等首个原生消息；等不到再 `worker-read` 看屏幕。卡在欢迎页的会话不会发任何消息。
- **worker 提问后 idle，reply 未必唤醒**。Orca 投递邮件前会检查四种拒投情形：`overlay`（屏幕上有权限菜单或选择框）、`busy-program`（前台不是 Agent）、`blocked`、`unsettled`（Agent 未静止）。被拒时 Orca 每 2 秒重试，但不会改变拒投条件。顺序是：`worker-show` 看 activity → `orchestration reply` 回答 → 仍 idle 就 `orca terminal send` 注入一次「继续 + 结论口径」→ 仍不动才 `worker-stop` 加 `--retry-of` 重派并保留 worktree 现场。反复 reply 或反复注入只会白等。
- 首次输入丢失的一步恢复：`request-show` 确认原派发已存在 → 向原终端发一次提示，让它执行 `orca orchestration dispatch-show --task <原TaskID> --preamble --json` 并按前言执行。不重复 spec、不重新 `worker-start`、不新建 Task；恢复后仍未确认就上报，不无限重发。
- `-y`（`--dangerously-skip-permissions`）不等于全放行，HIGH/CRITICAL 命令仍会弹确认。要看 `~/.codebuddy/settings.json` 的 `permissions.defaultMode`，改完只对新会话生效。
- 目标建了子 Run 后向它 `send` 不要带自己的 `--run`，否则 `recipient_run_mismatch`；父 Run 可向子 Run 发，不能对子 Run `check`。
- 远端任务把约束内联进 spec，不要让它读本机 `assistant/` 文件。
- 已终结的 Dispatch 用 `worker-show`/`worker-read` 查，不要为问状态向旧 Dispatch `send`——会创建新的 follow-up。

