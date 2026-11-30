# Assistant layer

`cloud/scheduler.mjs` 与 `cloud/light-worker.mjs` 会读取：

- `profile.md` — 用户画像
- `assistant/persona/NERA-SOUL.md` — 助手人设

本目录还提供两个可选模板：

- `identity.md` — 职责、授权边界、交付口径
- `decisions.md` — 四行式决策记录

它们只是提示词与协作约定，不参与鉴权或业务逻辑。请替换成你自己的版本。

注意：不要把真实凭证、客户数据或隐私写进这里；它们会随每次任务提示词发送给模型。
初始化流程见 [../docs/onboarding.md](../docs/onboarding.md)。
