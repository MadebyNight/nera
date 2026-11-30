# 部署

以下示例假设代码在 `/opt/nera`，域名 `nera.example.com`，服务器地址 `203.0.113.10`
（RFC 5737 文档地址，请替换为你的真实地址）。

## 1. 前置

- Linux 服务器（示例为 Debian / Ubuntu）
- Node.js >= 24
- Caddy（TLS 与反代）
- Docker + Compose（Magpie）
- OpenSpec CLI（`npm i -g openspec`，版本 2.x）

## 2. 放置代码与配置

```bash
sudo mkdir -p /opt/nera /etc/nera
sudo chown "$USER" /opt/nera
git clone <your-repo> /opt/nera
cd /opt/nera && npm ci --omit=dev

sudo install -m 600 /dev/null /etc/nera/cloud.env
sudo editor /etc/nera/cloud.env
```

`/etc/nera/cloud.env` 至少包含：

```bash
NERA_API_TOKEN=<random-64-hex>
NERA_NODE_SECRET=<random-64-hex>
GITHUB_WEBHOOK_SECRET=<random-64-hex>
NERA_DB_PATH=/opt/nera/cloud/data/nera.db
MAGPIE_URL=http://127.0.0.1:3426
MAGPIE_CLIENT_KEY=<magpie-key>
NERA_TASKS_REPO=MadebyNight/nera-tasks
NERA_TOTP_ENABLED=0
```

可选（GitHub 写回）：`GITHUB_TOKEN`，或 `GITHUB_APP_ID` + `GITHUB_APP_INSTALLATION_ID` +
`GITHUB_APP_PRIVATE_KEY_PATH=/etc/nera/github-app.pem`。

2FA 默认关闭。要开启时再加：

```bash
NERA_TOTP_ENABLED=1
NERA_TOTP_SECRET=<base32>
NERA_SESSION_SECRET=<random-64-hex>
```

## 3. systemd

```bash
sudo cp deploy/nera-*.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now nera-cloud nera-proxy
```

`nera-cloud.service` 默认通过 `cloud/watchdog.mjs --daemon` 启动，健康检查失败会回滚到
`.last_good_commit`。生产环境建议关闭自动 `git pull`，改用不可变发布目录。

Magpie（2FA 门禁只在开启时启动）：

```bash
sudo systemctl enable --now nera-magpie
# 仅当 NERA_TOTP_ENABLED=1 时：
sudo systemctl enable --now nera-totp-gate
```

## 4. Caddy

```bash
sudo cp deploy/Caddyfile /etc/caddy/Caddyfile
sudo sed -i 's/nera.example.com/your-domain.example/g; s/magpie.example.com/your-magpie-domain.example/g' /etc/caddy/Caddyfile
sudo systemctl reload caddy
```

关键点：

- `/api/*`、`/mcp`、`/ws/node` 反代到 `127.0.0.1:8787`
- `/v1/*` 反代到计量代理 `127.0.0.1:3426`
- 其余路径反代控制面：2FA 开启时由 TOTP Cookie 保护；关闭时用 `?token=` 或 Bearer
- SSE 需要 `flush_interval -1`，否则拓扑台会攒包

### 2FA 开关

- 默认关闭（`NERA_TOTP_ENABLED=0`）。此时 `/`、`/nodes` 需要
  `?token=<NERA_API_TOKEN>` 或 `Authorization: Bearer ...`；带 `?token=` 首次访问会种一个
  4 小时的 session cookie，后续 SSE/XHR 才能带上鉴权。
- 开启：设 `NERA_TOTP_ENABLED=1` + `NERA_TOTP_SECRET`，重启 `nera-cloud`，并启动
  `nera-totp-gate`。
- 关闭 2FA 时不要启动 `nera-totp-gate`；Magpie 管理后台用 SSH 隧道访问，不要直接暴露 3430 / 3427。

## 5. Magpie 配置

服务器磁盘只保留加密包：

```bash
# 本地加密上传（明文不落服务器）
(cd ~/.config/magpie && tar -czf - providers.json logins.json settings.json gateway.json plugins.json plugins.yml 2>/dev/null) \
  | ssh root@203.0.113.10 "umask 177 && NERA_MASTER_KEY='<key>' openssl enc -aes-256-cbc -pbkdf2 -iter 200000 -salt -out /etc/nera/magpie-config.tar.gz.enc -pass env:NERA_MASTER_KEY"
```

启动时解密到 `/run/nera-magpie/config`（tmpfs），停止或重启即销毁。换 Key、轮换、紧急销毁见
`gateway/README.md`。

## 6. 接入本地节点

在控制面 `/nodes` 页签发节点 Token，或直接运行生成的安装命令：

```bash
NERA_NODE_ID=my-node \
NERA_NODE_SECRET=<token> \
NERA_CLOUD_WS_URL=wss://your-domain.example/ws/node \
curl -fsSL https://your-domain.example/install.sh | bash
```

安装脚本会把 `daemon.mjs`、`runner.mjs`、`idle-detector.mjs`、`claude-hooks.mjs` 下载到
`~/.nera-node`，并注册 macOS LaunchAgent / Linux systemd --user / Windows 计划任务。

节点机器要求：

- Node.js >= 20
- Claude Code CLI 已登录可用
- 工作目录是**可丢弃**的 clone；Runner 会在其中创建 worktree
- 不要把节点跑在日常办公机上

## 7. 更新

```bash
cd /opt/nera
git pull --ff-only
npm ci --omit=dev
sudo systemctl restart nera-cloud nera-proxy nera-totp-gate
```

## 8. 排障

| 现象 | 检查 |
|---|---|
| 拓扑台不更新 | Caddy 是否设置 `flush_interval -1`；`/api/console/stream` 是否被缓冲 |
| 节点一直离线 | `nera-node status`；`~/.nera-node/daemon.log`；WS 路径与 Token |
| 门禁卡住 | `WORKSPACE_DIR` 可写；`openspec --version`；目标仓库是否可读 |
| 邮件不发 | `NERA_SMTP_*` 是否注入；SMTP 是否要求 STARTTLS；出站 587 是否被封 |
| 模型 429 | Passport 是否过期 / 超预算 / 任务不匹配；网关到控制面是否可达 |
