# Nera Magpie Gateway 运维与换 Key 规范（方案 B）

## 安全架构约定
1. **服务器磁盘无明文、无主密钥**：服务器仅存加密包 `/etc/nera/magpie-config.tar.gz.enc`（`0600`，`AES-256-CBC + PBKDF2 200000`），**严禁**将 `master.key` 或明文 `providers.json` / `logins.json` 落盘到服务器或提交进 Git。
2. **仅内存盘运行**：`gateway/start-magpie.sh` 通过外部注入的 `NERA_MASTER_KEY` 环境变量把配置解密进 `/run/nera-magpie/config`（`tmpfs`，`chown 65532:65532`），`gateway/stop-magpie.sh` 或服务器重启自动销毁。
3. **本机可随时离线**：只要服务器未重启，`nera-magpie` 会在服务器 24h 常驻运行，不依赖本地电脑开机。

---

## 日常操作命令

### 1. 打开 Magpie 可视化配置后台

日常管理入口为 [Magpie 配置后台](https://magpie.example.com)。原生 Web 服务监听 3430，模型 API 监听 3425。通过 SSH 运维时，请使用原生 Web 会话的登录信息。
在本地 Mac 开一条 SSH 端口转发隧道：
```bash
ssh -N -L 3430:127.0.0.1:3430 root@your-server-ip
```
然后在本机浏览器打开 `http://127.0.0.1:3430`，即可直接使用服务器 Magpie 原生 Web UI 增删模型、调整 `group/nera-brain` / `group/coding-heavy` / `group/coding-fast` / `group/idle-bg` 路由组和生成 Gateway Key。
修改完成后，执行以下命令将内存盘中的新配置重新加密写回 `/etc/nera/magpie-config.tar.gz.enc`：
```bash
ssh root@your-server-ip "NERA_MASTER_KEY='$(cat ~/.config/nera/master.key)' /opt/agent-memory/gateway/save-magpie.sh"
```

### 2. 服务器重启后重新解锁拉起 Magpie
在本地运维机执行（主密钥位于本地 `~/.config/nera/master.key`）：
```bash
ssh root@your-server-ip "NERA_MASTER_KEY='$(cat ~/.config/nera/master.key)' /opt/agent-memory/gateway/start-magpie.sh"
```

### 2. 更换 / 更新模型配置（本地买新模型或换上游 Key 后）
1. 在本机 Magpie 更新配置后，直接通过 SSH 管道重新加密覆盖服务器 `/etc/nera/magpie-config.tar.gz.enc`（不经服务器磁盘明文）：
```bash
(cd ~/.config/magpie && tar -czf - providers.json logins.json settings.json gateway.json plugins.json plugins.yml 2>/dev/null) \
  | ssh root@your-server-ip "umask 177 && NERA_MASTER_KEY='$(cat ~/.config/nera/master.key)' openssl enc -aes-256-cbc -pbkdf2 -iter 200000 -salt -out /etc/nera/magpie-config.tar.gz.enc -pass env:NERA_MASTER_KEY"
```
2. 清空内存盘并重启容器加载新配置：
```bash
ssh root@your-server-ip "/opt/agent-memory/gateway/stop-magpie.sh && NERA_MASTER_KEY='$(cat ~/.config/nera/master.key)' /opt/agent-memory/gateway/start-magpie.sh"
```

### 3. 轮换 `NERA_MASTER_KEY` 主密钥
1. 在本地生成新密钥并备份旧密钥：
```bash
cp ~/.config/nera/master.key ~/.config/nera/master.key.bak
umask 177 && openssl rand -hex 32 > ~/.config/nera/master.key
```
2. 用新密钥重新加密上传并重启（执行上面「2. 更换 / 更新模型配置」的命令，再删除 `.bak`）。

### 4. 紧急销毁内存态配置
```bash
ssh root@your-server-ip "/opt/agent-memory/gateway/stop-magpie.sh"
```
