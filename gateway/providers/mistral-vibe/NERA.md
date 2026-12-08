# Nera 使用的 Mistral Vibe 插件

本目录保留 MIT 许可的 `@solary/magpie-mistral-vibe` 运行源码，随 Nera 发布，不跟随社区插件每小时更新覆盖。

基础源码：`SammySnake-d/magpie-mistral-code@1836fbdca0a17dcd5309e195cc26a18b7b5b09f4`。历史压缩与跨轮用量修复引用 `MadebyNight/magpie-mistral-code@71a87892c8e5bdbdac423a990f991c62a4136fb2`（上游 PR #5）。Nera 继续补齐同一 ACP prompt 多次客户端工具停泊时的 HTTP 计量与任务终局取消。

`nera-release.json` 列出逐文件 SHA-256 与验证结果。`gateway/configure-mistral-vibe.mjs` 在启动容器前校验并复制到共享内存盘，保留原插件 Options、Off、账号、模型与 provider 选择；安装路径为 `/config/magpie/nera-plugins/mistral-vibe`。

标准模型回复的 `usage` 用于 Claude 观察当前上下文；其中缓存字段是兼容范围内的分解，不能当成精确收费统计。网关先生成请求级 `X-Nera-Metering-Id`，通过 Provider `passHeaders` 传入；插件同时返回该头，但网关不依赖响应头发现计量。每次 Provider 尝试使用独立 attempt UUID，原子写入 `NERA_METERING_DIR`（默认 `/config/magpie/nera-metering`）根收据及 `requests/<请求 UUID>/<attempt UUID>.json`。网关聚合各尝试的真实会话增量，云端确认后清理对应文件，避免重试覆盖已发生的消耗。无请求 ID 的兼容调用仍使用单收据。

ACP 回复 ID 使用 `chatcmpl-nera-<attempt UUID>`，Magpie 转换后的 `msg_nera-` 和 `resp_chatcmpl-nera-` 前缀保留该尝试标识。网关从 JSON 或 SSE 正文核对最终回复来源，避免提前保活冻结的 Provider 响应头造成 fallback 漏记或把 ACP 上下文重复计费；Responses SSE 的嵌套 usage 和失败原因也按最终事件提取。

网关按收据的 `input_tokens + output_tokens` 计入 Nera 用量，保留缓存和上下文为独立字段。只有明确尚未发起模型 prompt 的初始化失败才标 `no_model_call` 并记录零实耗；无原始计数时仍为 unavailable，不能虚报零或回退累计量。direct/API 回退无需 ACP 收据；明确跨 Provider 回退时保留 ACP 尝试实耗并加计最终 API 用量。

ACP 初始收据记录真实 `acp_session_id`，最终收据在 park、done 或 error 时替换。网关保留 Passport 与 ACP 的关联，只有 Passport 明确终结或过期才写 `cancel/<ACP UUID>.json`；插件匹配目标会话后取消并释放子进程与 watcher。正常工具停泊保留会话，HTTP 断开走该请求的取消路径。

工具结果后追加的纯文本通知会随最后一条结果明确交给仍在等待的 ACP，通知只传一次，避免冷重建与全历史重发。图片和超长输入仍走完整重建。保留现有 45 秒 relay；生产 Vibe 注入 MCP 工具的总期限为 60 秒，HTTP keepalive 不能替代该期限。

回归数据来自脱敏的生产计数，fake ACP 只调用 localhost MCP 桥；不调用真实模型。测试在 `tests/mistral-provider-usage.test.mjs`，原上游 108 项与独立固定 Magpie 转换验证记录在项目验收报告。
