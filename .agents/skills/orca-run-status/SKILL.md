---
name: orca-run-status
description: 核查一个 Orca Run 现在到底在干什么。需要判断任务是真在跑、卡住了、还是已经结算时使用；也用于定时汇报和接手别人的 Run 之前。
---

# 看一个 Run 的真实状态

## 顺序

1. **认领** `node tools/whoami.mjs --run run_xxx`
   退出码 3 表示不归我，到此为止，只转交。

2. **找协调者** `orca orchestration run-show --id run_xxx --json`
   看 `coordinator_handle`。不是自己的终端，就别 check / reply / run-use。

3. **数活跃** `orca orchestration worker-list --run run_xxx --include-remote --json`
   统计 `liveness.verdict === "live"`，再看 `attention.requiresAction`。分页要翻完。

4. **互校结论** `orca orchestration task-list --run run_xxx --json`
   `status` 与 `result.outcome` 一起看。`dispatched` 不等于在干活，更不等于完成。

5. **读终端** `orca orchestration worker-read --dispatch ctx_xxx --source terminal --limit 120 --json`
   读完整 tail，不是最后三行。

## 判断口径

- `input_accepted` + 终端无工具调用 = 大概率冷启动丢了首条输入，不算在跑。
- 终端里有 Read / Bash 往复、token 在涨 = 真在跑。
- `stage=settled` 但 `attention.requiresAction` = 已结算待释放，占着配额。
- `check` 返回 `consumer_fenced` = 本终端不是这个 Run 的协调者。

## 坑

- 只看尾部几行会误判：长任务中间会停顿很久，末尾那行常常只是等待。
- 不要把 "已派发" 说成 "已完成"。
- 汇报和验收不加口语，按结果 → 证据 → 阻塞 → 下一步。
