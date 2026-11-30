# Security

## 报告漏洞

请通过仓库的私密安全渠道（GitHub Security Advisory）报告，不要先开公开 Issue。请附最小复现、
影响范围与版本。我们会在 7 天内确认收到并给出处理计划。

## 威胁模型

Nera 把「谁可以提交任务」「谁可以执行任务」「谁可以调用模型」拆成三层，但三层默认都不强：

| 面 | 默认假设 | 你需要做什么 |
|---|---|---|
| 外部入口 | Webhook HMAC 只证明请求来自 GitHub，不证明正文作者被授权执行 | 限制可接入的仓库 / 安装 / 作者；只接受经过审批的 `ready-for-dev` |
| 任务派发 | 任意 `queued` 任务会被调度到在线节点 | 不要对公网开放控制面；队列入口必须鉴权 |
| 本地执行 | Runner 用 `--dangerously-skip-permissions` 启动 Claude Code | 专用机器 / VM / 容器；工作区隔离；最小凭证 |
| 模型网关 | Passport 校验依赖控制面可达 | 网关与控制面只监听回环，前面加 TLS 反代 |
| Web 控制台 | 2FA 默认关闭，关闭时用 Bearer / `?token=` | 公网暴露时启用 2FA，或放在 VPN / 内网后面 |
| 凭证 | 全部来自环境变量 / 文件 | 0600 权限；不进日志、不进 Git、不进 Issue 评论 |

## 必须遵守的部署底线

1. **不要把 8787 / 3425 / 3426 / 3427 直接暴露到公网。** 用 Caddy / Nginx 终止 TLS 并只反代必要路径。
2. **生产必须设置 `NERA_API_TOKEN`、`NERA_NODE_SECRET`、`GITHUB_WEBHOOK_SECRET`。**
   `NERA_ALLOW_INSECURE_DEV=1` 只用于本机开发，它会跳过鉴权。
3. **每台设备使用独立节点 Token。** `/nodes` 页签发的 token 只存哈希；吊销后旧连接会被关闭。
4. **GitHub 凭证最小权限。** 只给目标仓库的 Issues / Contents / Pull requests 所需权限；
   GitHub App 私钥放在 `/etc/nera/github-app.pem`，权限 0600。
5. **SMTP 密码只放环境变量。** 不要把 `SMTP_PASS`、`GITHUB_TOKEN`、`NERA_MASTER_KEY` 写进
   Issue、评论、邮件、日志或提交历史。
6. **Magpie 配置加密落盘。** 服务器只保留 `magpie-config.tar.gz.enc`，运行时解密到 tmpfs；
   `master.key` 不落在服务器磁盘。
7. **本地节点不要跑在日常办公机上。** Agent 能读写工作区、执行 Shell、访问网络。
8. **2FA 默认关闭是刻意的取舍。** 控制台要对公网开放时，设 `NERA_TOTP_ENABLED=1` +
   `NERA_TOTP_SECRET`；关闭状态下 `?token=` 会进入浏览器历史与反代日志，尽量只在本机或内网使用。

## 已知限制（开源快照）

这份快照对应的内部版本曾做过一次全量只读审计。以下仅列**影响部署决策的高危项**，不等同于完整
审计清单；这些问题**尚未修复**，部署前请自行评估：

- **Webhook 来源认证 ≠ 执行授权。** 目前只校验 HMAC，没有强制仓库白名单、作者白名单、Issue 状态、
  是否 PR、是否已通过门禁。对公开可投稿的仓库，这会让未审批内容进入高权限 Agent。
- **L2 文件读取未做 symlink 逃逸校验。** 目标仓库中的符号链接可能让审计上下文读到仓库外文件。
  生产环境请以低权限用户运行门禁，并限制可读文件系统。
- **Gate 状态使用 JSON 文件。** 并发 Webhook 可能丢记录或重复审计；生产建议迁移到 SQLite 并加
  事务 / revision。
- **GitHub 写操作未逐项校验 HTTP 状态。** 标签或评论失败时仍可能被记为完成并进入内容哈希去重。
- **模型网关计量没有幂等键。** 重复上报同一 `request_id` 会重复累加 Token。
- **Watchdog 回滚与进程退出处理是尽力而为。** 不能替代外部监控与不可变部署。
- **Git clone 使用带 Token 的 URL。** Token 可能被写入缓存仓库的 `.git/config`，也可能出现在
  子进程参数中；生产环境请改用 credential helper / askpass，并定期轮换 Token。

这些限制不影响本地体验与架构演示，但**不要把未经加固的快照直接当作多租户生产服务**。

## 凭证轮换

- `NERA_API_TOKEN` / `NERA_NODE_SECRET`：改环境变量后重启 `nera-cloud`；旧节点需重新 provision。
- GitHub App：在 GitHub 侧吊销 installation 后重新签发；把新私钥写到同一路径并重启。
- `NERA_MASTER_KEY`：先备份旧密钥，重新加密 Magpie 配置，再重启容器（见 `gateway/README.md`）。
- SMTP：改应用专用密码后重启 `nera-cloud`。
