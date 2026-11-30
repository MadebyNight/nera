<!-- nera-meta
target_repo: MadebyNight/demo-app
base_branch: main
-->

## Proposal

为登录接口增加按账号与 IP 的双维度限流，避免撞库与暴力破解。

### Why

当前只有全局限流，攻击者换账号即可绕过。需要在不改变现有响应结构的前提下增加细粒度限制。

### What Changes

- 新增 `RateLimiter` 模块，支持滑动窗口计数。
- 登录失败按 `account` 与 `ip` 分别累计。
- 超限返回 `429`，并带 `Retry-After`。

## Spec Delta: auth

### ADDED Requirements

#### Requirement: Login rate limiting

系统 SHALL 在 5 分钟内限制同一账号最多 10 次失败登录，同一 IP 最多 30 次。

##### Scenario: Account lockout

- **WHEN** 同一账号在 5 分钟内失败登录 10 次
- **THEN** 后续登录返回 `429`，并在响应头带 `Retry-After`

##### Scenario: IP throttling

- **WHEN** 同一 IP 在 5 分钟内失败登录 30 次
- **THEN** 该 IP 的所有登录请求被拒绝 5 分钟

## Spec Delta: observability

### ADDED Requirements

#### Requirement: Rate limit metrics

系统 SHALL 暴露 `auth_rate_limited_total{scope="account|ip"}` 计数器。

##### Scenario: Counter increments on rejection

- **WHEN** 任一登录请求因限流被拒绝
- **THEN** 对应 `scope` 的计数器加一
