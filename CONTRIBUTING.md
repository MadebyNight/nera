# Contributing

## 开发环境

```bash
git clone <your-fork>
cd nera
npm install
npm test
```

要求 Node.js >= 24。测试使用内置 `node:sqlite`、临时目录与假 Token，不会访问真实服务。

## 提交前

```bash
npm test
```

如果改动涉及内联在 `cloud/topology-page.mjs` 里的 `<script>`，先用 `new Function(...)` 做一次语法
校验（模板字符串里的正则反斜杠需要双写），再跑测试。

## 代码风格

- ESM、2 空格缩进、单引号、无分号省略（跟现有文件保持一致）。
- 不引入新的运行时依赖，除非确有必要；当前只有 `ws` 与 `proper-lockfile`。
- 所有外部网络调用要有超时或 `AbortSignal`，错误信息不得包含 Token / 密码。
- 新增接口时同步更新 `README.md` 的接口表与 `docs/architecture.md`。

## 提交信息

用中文或英文均可，保持仓库现状一致：

```text
feat(gate): ...
fix(cloud): ...
docs: ...
test: ...
```

## 安全问题

不要用公开 PR 披露未修复漏洞，先按 [SECURITY.md](SECURITY.md) 私密报告。

## 许可证

本项目使用 [Apache License 2.0](LICENSE)。提交 PR 即表示你同意以该许可证授权你的贡献。
