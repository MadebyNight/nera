# 新人 / Agent 初始化指引

> **目标**：把一份干净的开源 Nera 变成「属于你自己的那一套」。
> **读者**：同事的 Agent。人类只需要在第 2 步回答问题，其余由 Agent 执行。
> **完成标准**：`npm run onboarding:check` 没有 fatal，第 5 步验收全过。

## 0. 先搞清楚边界

这个仓库**有**：

- Nera 控制面、调度器、门禁、模型网关、本地节点、部署文件与测试。
- `profile.md`、`assistant/`、`memory/`、`machines/` 的空白模板。
- 最小记忆引擎 `tools/memory.mjs`（add / list / show / search / lint / reindex）。

这个仓库**没有**（需要你在本机重建）：

| 内部版本的东西 | 为什么没有 | 你要怎么补 |
|---|---|---|
| 个人 `profile.md` | 隐私 | 第 2 步访谈后填写 |
| 个人 `NERA-SOUL.md` | 隐私 / 风格 | 第 2 步访谈后改写 |
| `memory/` 日期文件与归档 | 个人长期记忆 | 第 3 步建立自己的索引与条目 |
| `machines/<机器名>/` | 本机状态 | `npm run init:workspace` |
| `assistant/orchestration.md` 等内部流程 | 与开源代码解耦 | 按团队习惯自建；Nera 运行不依赖 |
| 内部记忆引擎的 capture / hook / relevance / 桌面确认台 | 个人工作流 | 开源版有最小引擎；扩展见 [memory-engine.md](memory-engine.md) |
| 真实域名、IP、Token、GitHub 组织 | 基础设施 | 第 4 步换成你自己的 |

**不要把 Nera 核心改成只适合你一台机器的样子。** 个人内容放个人层，核心改动走 PR / 独立提交，
以后才能继续 pull 上游。

## 1. 十分钟基线

```bash
git clone <你的 fork 地址> nera
cd nera
node -v          # 必须 >= 24
npm ci
npm test         # 期望全部通过
```

- [ ] 读 `README.md`
- [ ] 读 `docs/architecture.md`
- [ ] 读 `SECURITY.md`
- [ ] 读 `docs/deployment.md`
- [ ] 先不要改代码；先把个人层补完

## 2. 一次性访谈人类

**一次性把下面 10 个问题发给人类**，不要一条条追问。把回答写进对应文件；不确定的写
`TODO(human)`，并在最终回执里列出来。

| # | 问题 | 写到哪里 |
|---|---|---|
| 1 | 你希望我怎么称呼你？（名字 / 代号即可） | `profile.md` 身份 |
| 2 | 你的角色和主要交付是什么？ | `profile.md` 身份 |
| 3 | 主要技术栈与常用工具？ | `profile.md` 身份 |
| 4 | 用什么语言沟通？技术术语保留英文吗？ | `profile.md` 身份 |
| 5 | 你希望我先给结论还是先给过程？ | `profile.md` 协作偏好 |
| 6 | 哪些事必须先问你？（删除、发布、生产变更、花钱、对外发送……） | `profile.md` 边界 + `assistant/identity.md` |
| 7 | 你的时区与通常在线时间？ | `profile.md` 时区与节奏 |
| 8 | 现在有哪些常驻项目 / 仓库？各自做什么？ | `machines/<HOSTNAME>/index.md` |
| 9 | 助手叫什么？语气、禁用表达、称呼方式？ | `assistant/persona/NERA-SOUL.md` |
| 10 | 哪些信息不要记忆、不要外发、不要写进 Issue？ | `profile.md` 边界 + `memory/README.md` |

访谈规则：

- 不编造答案；人类没说的不要替他说。
- 不把真实姓名、邮箱、电话、健康 / 财务 / 关系等敏感信息写进仓库。
- 人类回答“随便 / 你定”时，给一个默认值并标注“待确认”。
- 访谈结束后先复述一遍你的理解，再写入文件。

## 3. 重建个人层

### 3.1 生成本机导航

```bash
npm run init:workspace
```

它会创建：

```text
machines/<HOSTNAME>/index.md
machines/<HOSTNAME>/projects/
machines/<HOSTNAME>/local/     # Git 忽略，放私有草稿与备份
.machine                       # Git 忽略，记录本机标识
```

然后把第 8 问的项目填进 `machines/<HOSTNAME>/index.md` 的表格：类型、项目、定位、状态、
最近更新、分支。

### 3.2 填写 `profile.md`

只写**跨机器有效**的偏好：

- 身份：称呼、角色、技术栈、语言。
- 协作偏好：结论 / 证据顺序、不确定时怎么说、改动风格、沟通长度。
- 边界：必须先问的事、不能做的事、敏感信息。
- 当前目标、时区与在线时间。

写完后删掉所有 `TODO(human)`。

### 3.3 改写 `assistant/persona/NERA-SOUL.md`

默认文件是一个可用的中性人设。按第 9 问调整：

- 名字与自称。
- 语气：直接 / 温和 / 简短 / 详细。
- 禁用表达：奉承、空洞鼓励、夸张修辞、emoji 等。
- 输出结构偏好。

**不要**把人设写成权限规则；权限写在 `assistant/identity.md`。

### 3.4 填写 `assistant/identity.md` 与 `assistant/decisions.md`

- `identity.md`：职责、能做主、必须先问、交付口径。
- `decisions.md`：已经定下、以后可能被推翻的取舍。一条四行：
  **决策 / 为什么 / 放弃过 / 改它要连带改**。

### 3.5 建立自己的 `memory/`

```text
memory/
  index.md            L1 索引：一行一条，最新在上
  YYYY-MM-DD.md       L2 当日全文：只有值得跨机器保留的内容才建
  archive/YYYY-MM.md  L3 归档
  judgments.md        先记后验的判断
```

写入规则：

- 只收跨机器有效的内容：用户偏好、纠正、认可的做法、项目背景、外部系统位置。
- 本机路径、分支状态、脏文件数写进 `machines/`，不写 memory。
- 不写 Token、密码、私钥、客户数据、健康 / 财务 / 关系等敏感信息。
- 当天没有值得保留的内容就不建文件，不写空条目。
- 记忆是写入时的快照；与代码冲突时以现场为准，并更新那条记忆。

如果人类有值得记的第一条内容，用最小记忆引擎写入；没有就保持空索引：

```bash
npm run memory -- add --type feedback \
  --title "删除前先证明远端已有内容" \
  --rule "删目录或分支前确认工作区干净、不领先上游、HEAD 在远端分支上" \
  --why "曾差点删掉未推送的工作"

npm run memory -- list
npm run memory -- lint
```

格式、扩展点与内部能力的重建路线见 [memory-engine.md](memory-engine.md)。

### 3.6 检查个人层

```bash
npm run onboarding:check
```

目标是 **0 fail**。`warn` 项按提示补齐；确实不需要的（例如暂时不填 `.env`）可以保留，
但要在回执里说明。

## 4. 配置 Nera

### 4.1 环境变量

```bash
cp .env.example .env
```

本地开发最小配置：

```bash
NERA_ALLOW_INSECURE_DEV=1
NERA_DB_PATH=./cloud/data/nera.db
```

生产必须设置：

```bash
NERA_API_TOKEN=<random-64-hex>
NERA_NODE_SECRET=<random-64-hex>
GITHUB_WEBHOOK_SECRET=<random-64-hex>
NERA_PUBLIC_URL=https://<your-domain>
```

2FA 默认关闭；要开启再加：

```bash
NERA_TOTP_ENABLED=1
NERA_TOTP_SECRET=<base32>
NERA_SESSION_SECRET=<random-64-hex>
```

生成随机值：

```bash
openssl rand -hex 32
```

### 4.2 本地跑通

```bash
# 终端 A
NERA_ALLOW_INSECURE_DEV=1 NERA_DB_PATH=./cloud/data/nera.db npm run cloud

# 浏览器打开 http://127.0.0.1:8787/
curl -s http://127.0.0.1:8787/health
```

### 4.3 生产部署

按 `docs/deployment.md` 执行：`/opt/nera`、`/etc/nera/cloud.env`、systemd、Caddy、
Magpie 加密配置、可选的 2FA。不要跳过 TLS 与鉴权。

### 4.4 建门禁仓库（GitHub）

1. 新建一个仓库，例如 `MadebyNight/nera-tasks`，只放 Issue 与门禁标签。
2. 同步标签：

```bash
REPO=MadebyNight/nera-tasks
jq -r '.[] | [.name, .color, .description] | @tsv' nera_gate/labels.json |
while IFS=$'\t' read -r name color desc; do
  gh label create "$name" --repo "$REPO" --color "$color" --description "$desc" 2>/dev/null \
    || gh label edit "$name" --repo "$REPO" --color "$color" --description "$desc"
done
```

没有 `jq` / `gh` 就在网页手动创建这 4 个标签：
`gate:pending`、`gate:needs-fix`、`gate:needs-clarification`、`ready-for-dev`。

3. 配置 Webhook：
   - Payload URL：`https://<your-domain>/api/webhooks/github`
   - Content type：`application/json`
   - Secret：与 `GITHUB_WEBHOOK_SECRET` 一致
   - Events：`Issues` + `Issue comments`

4. 把 `examples/issue-body.md` 作为 Issue 模板，或直接复制到新 Issue 里测试。

5. 在 `.env` 设置 `NERA_TASKS_REPO=MadebyNight/nera-tasks`。

### 4.5 接入本地节点

在控制面 `/nodes` 页签发节点 Token，或直接运行生成的命令：

```bash
NERA_NODE_ID=my-node \
NERA_NODE_SECRET=<token> \
NERA_CLOUD_WS_URL=wss://<your-domain>/ws/node \
curl -fsSL https://<your-domain>/install.sh | bash
```

节点机器要求：Node.js >= 20、Claude Code CLI 已登录、工作目录可丢弃。

### 4.6 Magpie / 模型网关

按 `gateway/README.md`：

- 服务器只存加密包，运行时解密到 tmpfs。
- `MAGPIE_URL` 指向计量代理 `3426`，不要绕过 Passport。
- 在 Magpie 里建好 `group/nera-brain`、`group/coding-heavy`、`group/coding-fast`、`group/idle-bg`。

### 4.7 通知与 2FA（可选）

- SMTP：`NERA_SMTP_*` 或 `SMTP_*` + `NOTIFY_TO_EMAIL`。
- **2FA 默认关闭。** 关闭时控制台用 `?token=<NERA_API_TOKEN>`；Magpie 后台用 SSH 隧道，
  不要直接暴露 3427 / 3430。
- 要开启：`NERA_TOTP_ENABLED=1` + `NERA_TOTP_SECRET`，重启 `nera-cloud`，再启动
  `nera-totp-gate`。手机验证器扫码或手动输入 base32 secret。
- 生产 Cookie 必须 `Secure`；本地 HTTP 调试才设 `NERA_INSECURE_COOKIE=1`。

## 5. 验收清单

- [ ] `npm test` 全部通过
- [ ] `npm run onboarding:check` 0 fail
- [ ] `npm run memory -- lint` 0 errors
- [ ] `curl /health` 返回 `{"ok":true,...}`
- [ ] 浏览器能打开 `/` 拓扑台与 `/nodes`
- [ ] 发一条 mailbox 任务，能在 `/api/mailbox/inbox` 看到回执
- [ ] 本地节点上线，拓扑台能看到心跳
- [ ] 在 `nera-tasks` 建一个带 `gate:pending` 的 Issue，观察标签变为
      `gate:needs-fix` / `gate:needs-clarification` / `ready-for-dev` 之一，并收到评论
- [ ] `git grep -nE 'ghp_|PRIVATE KEY'` 无命中
- [ ] `.env`、`.machine`、`machines/*/local/` 均未被 Git 跟踪

## 6. 绝对不要做

- 不要提交 `.env`、私钥、数据库、`cloud/data/`。
- 不要把真实 Token / 密码写进 `profile.md`、`memory/`、Issue、评论或日志。
- 不要把 8787 / 3425 / 3426 / 3427 直接暴露到公网。
- 不要在日常办公机上跑本地节点；Agent 会以 `--dangerously-skip-permissions` 执行命令。
- 不要把示例里的 `MadebyNight` / `example.com` / `203.0.113.10` 直接当生产值发布；换成你自己的。

## 7. 交给人类的回执

完成后用这个格式汇报，不要只说“都弄好了”：

```markdown
## 初始化回执

### 已完成
- 个人层：profile / persona / memory / machines
- Nera：本地启动 / 节点接入 / 门禁仓库 / Webhook
- 验收：npm test 全部通过，onboarding:check 0 fail

### 需要你确认
- <例如：助手名字暂定 Nera，是否要改>
- <例如：生产域名还没定，先用 nera.example.com>

### 我没做的事
- <例如：Magpie 上游 Key 需要你自己填>
- <例如：TOTP secret 需要你用自己的验证器扫码>

### 下一步建议
- <例如：先跑一周本地任务，再上生产>
```

## 附录 A：Agent 开场 Prompt

把下面这段发给接手仓库的 Agent：

```text
你是接手 Nera 仓库的 Agent。仓库里只有 Nera 控制面和个人层模板，
个人画像、人设、长期记忆、机器导航需要在这台机器上重建。

请先完整阅读 docs/onboarding.md，然后：
1. 按第 1 步跑通基线（npm ci && npm test）。
2. 按第 2 步一次性向我提问，不要一条条问。
3. 按第 3 步生成 machines/、填写 profile.md 与 NERA-SOUL.md、建立 memory/。
4. 按第 4 步配置 Nera；没有的生产信息写 TODO(human)，不要编造。
5. 按第 5 步验收，并按第 7 步给我回执。

硬规则：不提交 .env / 私钥；不把敏感信息写进 memory；不确定就写 TODO(human)。
```
