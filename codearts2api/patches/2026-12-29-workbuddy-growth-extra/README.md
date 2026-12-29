# WorkBuddy（国内 `buddy`）成长中心补全与自动签到接入（2026-12-29）

## 背景

WorkBuddy 国内版（平台 provider `buddy`，产品名 CodeBuddy / 腾讯，领奖域 `workbuddy.cn`）除每日签到外，成长中心还提供可领取积分的日常活动：

- 猫猫旅行：查看状态 → 到家领奖 → 用能量开猫猫盲盒 → 派猫猫出行（每日一次）
- 成长中心任务与连登兑换（上游已有）
- 活动页任务领奖（`/portal/activity/tasks`，只领已完成未入账任务）
- 补偿积分领取

平台原先的 `buddy-growth.js` 只串了每日签到、邮件、连登抽奖、连登兑换、等级任务和礼包，没有调用旅行模块，也没有活动页任务与补偿积分；另外自动签到调用 `credits.claimAll` 时未传 `runTasks: true`，成长中心只在用户手动「一键领取积分」时执行，没有并入每日自动签到。

参考项目：[`88lin/workbuddy-auto-signin`](https://github.com/88lin/workbuddy-auto-signin)。

## 改法

补丁脚本：`patch_workbuddy_growth.mjs`

1. **`buddy-growth.js`**：新增 `collectBuddyGrowthDailyExtras` 并注入 `collectBuddyGrowth` 尾部，按顺序补齐：
   - `/buddy/travel/status` → `state=arrived` 时用 `record_id` 调 `/buddy/travel/claim`（领取成功后才置 `idle`，领取失败不派发/不开盒，避免覆盖未领礼物记录）；
   - `idle` 时查 `/buddy/quota`，有可用能量则调 `/buddy/open` 开猫猫盲盒；
   - `idle` 且今日未达上限时查 `/buddy/travel/config`，取第一个地点调 `/buddy/travel/depart`；
   - 补偿积分：`/billing/meter/compensation-status` 为 `active && !claimed` 且 `credit_num > 0` 时调 `/billing/meter/claim-compensation`；
   - 活动页任务：从 `/v2/activity/workbuddy/banner` 与默认活动码 `campaign_reporter_2026` 发现活动，使用 `X-Client-Platform: miniprogram` 查 `/portal/activity/tasks?activity_code=...`，仅对已完成（`completed_at` 或 progress ≥ target_count）且 `claimed_at` 为空的任务调用领取；
   - 旅行端点同时尝试 `/v2/activity/growth/...` 与 `/activity/growth/...` 两个基路径，兼容版本差异；
   - 「尚未领养猫猫」「能量不足」「无未领取旅行」等业务状态不算凭据失效，避免把正常的 403 业务提示误判为掉登录。
2. **`jet-hub-rpc.js`**：自动签到的 `claim` 回调对 `provider === 'buddy'` 注入 `runTasks: true`，让成长中心任务/猫猫旅行/活动领奖/补偿积分随每日自动签到执行（包括第二、三次只对当天未成功账号补签时也继续执行）。

## 接线

`Dockerfile` 在豆包批量签到补丁之后执行：

```bash
node patches/2026-12-29-workbuddy-growth-extra/patch_workbuddy_growth.mjs \
  "$HUBLIB/buddy-growth.js" "$HUBLIB/jet-hub-rpc.js"
```

## 实测（r18）

- 全部 9 个 `buddy` 生产账号执行 `credits.claimAll { provider: "buddy", runTasks: true }`：
  - 9/9 返回 `ok=true`，无失败账号、无凭据失效误判；
  - 全部发送保活跃消息；
  - 3 个账号领养首个 Buddy，2 个账号成功派猫猫出行，1 个账号使用能量开猫猫盲盒 ×1，1 个账号成功抽奖 1 次；
  - 其余未领养账号记录「尚未领养猫猫，跳过出行」，属正常业务状态；
  - 活动任务、补偿积分无待领条目时静默跳过，不产生失败记录。
- 代码层已验证自动签到 `deps.claim` 对 `buddy` 传 `runTasks: true`，与手动 `credits.claimAll` 走同一条 `collectBuddyGrowth` 路径。
- 上线镜像 `codearts2api:friend-merged-r18`，`/healthz=200`；r17/r16 等旧容器保留可回滚。

## 说明

- 本补丁只调用账号已经达成、开放且幂等的官方领取接口，不伪造任何任务进度或上报埋点。
- 补丁仅修改容器内 npm 包文件（`node_modules/dsh-providers-hub/lib/`），不包含任何账号、Cookie 或凭据。
