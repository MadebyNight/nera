# Nera 全链路架构与端到端状态机

本文档描述 `MadebyNight/agent-memory` 当前（Nera Control Plane + Local Daemon/Runner）的端到端状态机、核心模块边界与关键运行契约。

## 1. 系统分层

1. **接入层（Ingress）**
   - **Web MCP / Mailbox**（`cloud/routes/mcp.mjs`, `cloud/routes/tasks.mjs`）：Stateless Streamable HTTP `POST /mcp`（`GET`/`DELETE /mcp` 显式返回 `405 Allow: POST`），支持 `send_to_nera`、`check_nera_inbox`、`ack_nera_inbox`、长期任务管理与只读仓库检索（`repo_search` / `repo_read` / `get_task_artifacts`）。
   - **GitHub Issue 事件池**（`cloud/routes/webhooks.mjs`, `cloud/issue-ingress.mjs`）：接收 `issues` / `issue_comment` / `pull_request` Webhook，经两阶段门禁（L1/L2）与研究/自动修单流程后入队。
2. **核心不变层（Core）**
   - **门禁与自动修单**（`nera_gate/runner.mjs`, `cloud/issue-ingress.mjs`）：默认 `maxRepairAttempts = 1`；当 L2 门禁返回 `product_questions` 非空时直接转 `状态：待澄清` 交由人工答复，不自动修单；仅技术/格式缺漏触发 `gate_repair`。
   - **权重与并发调度器**（`cloud/scheduler.mjs`）：
     - 槽位权重 `taskSlotCost(task, workspaceMode)`：重编码（`group/coding-heavy` 或需独立验收任务）占 `3` 槽位；普通 `repository` 任务占 `2` 槽位；`host` / `infra_repair` 占 `1` 槽位。
     - 空节点保底：当节点 `occupiedSlots === 0` 且处于在线就绪状态时，即使 `max_workers < cost` 也允许接 1 个重任务，避免永久饿死。
     - 单仓库并发上限：`NERA_MAX_REPO_CONCURRENCY`（默认 `2`），限制同一 `target_repo` 同时处于 `dispatched` / `running` / `accepting` 的任务数。
   - **仓库级长期记忆**（`cloud/repo-memory.mjs`, `cloud/db.mjs` `repo_memories`）：按 `(repo, category, fact_key)` 沉淀 `build_test` / `env_quirk` / `arch_rule` / `failure_pit`（单条 `<= 200` 字，每仓库上限 `20` 条），并在组装仓库任务 Prompt 时注入 `## Repository Memory`（`<= 1500` 字）。
   - **验收裁决**（`local/runner.mjs`, `cloud/task-settlement.mjs`）：本地独立验收阶段（`verifying` / `rework`）与云端 `evaluateWorkerResult()` 统一向核心层 `acceptance` 节点上报 `accepted` / `rejected` / `skipped` 遥测。
3. **协议与执行层（Protocol / Gateway / Execution）**
   - `cloud-light`（`cloud/light-worker.mjs`）：云端直出轻量对话与只读分析，不占本地 Worker。
   - `claude-p` / `claude-team`（`local/daemon.mjs`, `local/runner.mjs`）：通过 WebSocket `/ws/node`（`cloud/ws-nodes.mjs`）下发限时/限额 Passport，支持 `repository`（独立 worktree + 独立验收）与 `host`（主机直跑）两种模式。
4. **交付与监控台（Delivery / Console）**
   - `cloud/github-helpers.mjs` + `cloud/pr-ci-watch.mjs`：PR 一致性校验、Issue 评论与状态标签同步、CI 巡检。
   - `cloud/topology-page.mjs` + `cloud/static/topology.{css,js}`：全链路拓扑监控台与 SSE 实时事件流。

## 2. 端到端任务状态机

```text
[Ingress: MCP / Mailbox / GitHub Gate]
   │
   ▼
queued ──(gate_repair / gate_research)──► [门禁研究/修单] ──► 状态：待澄清 (waiting_clarification)
   │
   │ (scheduler.tick: 槽位权重 + 仓库并发上限 + 节点健康度)
   ▼
dispatched ──(node task.started)──► running
   │                                  │
   │                                  ├──(requires_acceptance)──► accepting (verifying / rework)
   │                                  │
   ▼                                  ▼
[cloud-light / local runner] ──► task.result ──► settlement.receive() / evaluateWorkerResult()
                                                      │
          ┌───────────────────────────────────────────┼───────────────────────────────────┐
          ▼                                           ▼                                   ▼
        done                                waiting_clarification                failed / retry_pending
   (accepted / skipped)                        (rejected / PR 不一致)             (execution recovery:
   └─► 异步提炼 repo_memories                                                      reroute / infra_repair)
```

## 3. 路由与模块拆分（`cloud/`）

- `cloud/server.mjs`：控制面装配、静态/鉴权入口、生命周期 `start()` / `stop()`。
- `cloud/routes/{nodes,webhooks,mcp,tasks}.mjs`：按职责拆分的 HTTP / SSE / MCP 路由处理器。
- `cloud/ws-nodes.mjs`：`/ws/node` 与 `/_magpie` WebSocket 升级、心跳与 `task.result` / `task.phase` 消息处理。
- `cloud/github-helpers.mjs`：GitHub App JWT / Token 解析、Webhook 验签与 PR/Issue 交付逻辑。
- `cloud/static/topology.{css,js}`：监控台前端样式与交互脚本（由 `cloud/topology-page.mjs` 内联渲染）。
