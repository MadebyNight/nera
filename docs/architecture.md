# 架构与协议

本文是脱敏后的实现说明，覆盖存储模型、HTTP / MCP 契约、节点 WebSocket 协议与门禁流程。

## 1. 存储层

运行态统一存 SQLite（WAL 模式），路径由 `NERA_DB_PATH` 指定，默认 `cloud/data/nera.db`。
`memory/` 只作为云端写回长期记忆时的目录锁，不存高频状态。

### `tasks`

统一收敛邮箱小需求与 GitHub Issue 复杂任务。

| 列 | 说明 |
|---|---|
| `id` | `mbx_*` / `gh_<owner>_<repo>_<n>` / `gate_*` |
| `source` | `mailbox` / `github_issue` / `self_iter` |
| `external_ref` | Issue URL 或邮件 Message-ID |
| `priority` | 0 = P0，1 = P1，2 = P2 |
| `target_node` | `cloud` / `local` |
| `engine` | `cloud-light` / `claude-p` / `claude-team` |
| `status` | `queued` → `dispatched` → `running` → `accepting` → `done` / `failed` |

### `passports`

一次任务一张限时、限 Token 的执行凭证。网关在每次模型调用前校验状态、过期时间、任务归属与预算。

### `mailbox_messages`

虚拟邮箱的入站 / 出站消息，按 `thread_id` 聚合会话。

### `telemetry_events`

全链路事件（`core` / `protocol` / `gateway` / `execution` / `ingress` / `delivery`），保留 7 天，
通过 SSE 推送。

### `nodes`

设备注册、token 哈希、在线状态、并发上限与最后心跳。

## 2. HTTP API

默认监听 `127.0.0.1:8787`。除 Webhook 外，所有 `/api/*` 与 `/mcp` 都要求
`Authorization: Bearer <NERA_API_TOKEN>`。

控制台 2FA 由 `NERA_TOTP_ENABLED` 控制，默认关闭。关闭时 `/`、`/nodes` 用 Bearer 或
`?token=` 访问，首次带 token 会种 4 小时 session cookie；开启时走 TOTP 登录页。

| 方法与路径 | 用途 |
|---|---|
| `POST /mcp` | JSON-RPC：`send_to_nera`、`check_nera_inbox` |
| `POST /api/mailbox/send` | 投递任务 `{ thread_id?, channel, sender, subject, content, target_node? }` |
| `GET /api/mailbox/inbox` | `?thread_id=&unread_only=` |
| `POST /api/webhooks/github` | `X-Hub-Signature-256` 验签，接收 `issues` / `issue_comment` |
| `POST /api/telemetry/ingest` | 遥测上报 |
| `GET /api/console/stream` | SSE：`snapshot` / `telemetry` / `nodes` |
| `GET /api/console/snapshot` | 首屏快照 |
| `GET /api/console/tasks/:id/trace` | 单任务全链路轨迹 |
| `GET /api/passports/:id` | Passport 状态（网关内部使用） |
| `GET /health` | 健康检查 |
| `GET /install.sh` `/install.ps1` | 节点安装脚本 |
| `POST /api/nodes/provision` | 签发节点 Token 与安装命令 |
| `DELETE /api/nodes/:id` | 吊销节点，可选远程卸载 |

## 3. 节点 WebSocket

`wss://<host>/ws/node`，Header 带 `X-Node-Id` 与 `Authorization: Bearer <node token>`。
本地 daemon 指数退避重连（1s → 2s → 4s → 最大 30s）。

### 本地 → 云端

```json
{
  "type": "node.heartbeat",
  "node_id": "dev-node",
  "active_workers": 0,
  "max_workers": 6,
  "os": "darwin",
  "work_dir": "/Users/you/workspaces",
  "idle_seconds": 1200,
  "is_idle_ready": true,
  "running_passports": []
}
```

```json
{
  "type": "task.result",
  "passport_id": "pp_...",
  "task_id": "gh_...",
  "status": "completed",
  "pr_url": "https://github.com/MadebyNight/demo-app/pull/18",
  "accept_report": "...",
  "exit_code": 0
}
```

### 云端 → 本地

```json
{
  "type": "task.dispatch",
  "passport": {
    "id": "pp_...",
    "task_id": "gh_...",
    "engine": "claude-p",
    "model_group": "group/coding-fast",
    "repo_url": "https://github.com/MadebyNight/demo-app.git",
    "base_branch": "main",
    "worktree_branch": "nera/gh_...",
    "prompt": "...",
    "max_duration_sec": 1800,
    "max_tokens": 500000
  }
}
```

另有 `task.result.ack`（确认结果、可选清理 worktree）、`task.abort`、`node.uninstall`。

## 4. 调度规则

1. `target_node=cloud` 的任务直接交给 `cloud-light`。
2. 本地任务只派给心跳 30 秒内、`active_workers < max_workers` 的节点。
3. 节点闲置超过 900 秒且无运行任务时，P2 与长任务走 `group/idle-bg`。
4. 高峰只派 P0/P1 且非长期挂载任务。
5. 每次派发签发 Passport，写 `dispatched` 并推送遥测。

## 5. 门禁（nera_gate）

1. **解析**：从 Issue 正文提取 `nera-meta`（`target_repo` 必填，`base_branch` 可选）、`## Proposal`
   与 `## Spec Delta: <module>`，计算正文 SHA-256 作为内容版本。
2. **L1**：在独立临时目录生成最小 `openspec/` 结构，执行
   `openspec validate issue-<n> --strict`。目标仓库不需要预装 OpenSpec。
3. **L2**：只读浅克隆目标仓库，组装 constitution（可选）、Proposal、delta、现有 spec、目录树与
   被引用文件片段，交给模型按固定 JSON Schema 审计：
   `constitution_violations` / `codebase_conflicts` / `missing_tech_research` / `product_questions`。
   任一数组非空即 `reject`。
4. **回写**：按结果打 `gate:needs-fix` / `gate:needs-clarification` / `ready-for-dev`，评论说明原因；
   失败可发 SMTP 通知。

标签定义在 `nera_gate/labels.json`。

## 6. 模型网关

`gateway/nera-proxy.mjs` 位于应用与 Magpie 之间：

1. 读取 `X-Nera-Passport-Id` / `X-Nera-Task-Id`，向控制面校验状态、过期、预算与任务归属。
2. 校验失败返回 `429`。
3. 转发请求，解析 JSON 或 SSE 的 usage。
4. 把 Token 用量上报 `/api/telemetry/ingest`。

`gateway/nera-telemetry.middleware.js` 提供 Magpie 侧的等价 Hook。

## 7. 目录与运行角色

```text
cloud/      控制面（无状态进程 + SQLite）
gateway/    模型代理与可选的 2FA 门禁
local/      执行节点（每个 Passport 一个 worktree）
nera_gate/  门禁 worker
deploy/     systemd / Caddy / OpenAPI
tests/      回归与端到端
tools/      共享视觉规范
```
