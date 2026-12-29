# WorkBuddy-Daily v69 额外流水线合并 + 上游更新提示（2026-12-29）

参考上游：[`L0NE-6/WorkBuddy-Daily`](https://github.com/L0NE-6/WorkBuddy-Daily)（基线 main `f4277392494dc23a52af1d9a33ca8a522e84e81c`，v69）。

本补丁在 r18 WorkBuddy 成长补丁之后应用，包含三块改动：

## 1. 活动页任务从「只领已完成」升级为「推进度 + 领奖」

- 修改 `buddy-growth.js` 的 `collectBuddyGrowthDailyExtras` 第 E 段，新增 `c2aRunCampaigns`：
  - 从官方 banner 与默认活动码发现活动（`campaign_starbucks_2026`、`campaign_reporter_2026`）；
  - 活动 portal / 小程序埋点走 `https://www.codebuddy.cn`，按 `workbuddy-mp` 指纹头发请求；
  - `need_view` 任务先 `POST /portal/activity/tasks/<task>/viewed`，再按任务类型推进度：
    - `chat`：小程序 `chat_request_send` 事件（带活动页面上下文）；
    - `expert`：专家召唤四连事件链（固定专家或市场列表真实专家 id）；
    - `skill`：`skill_info` + 带 `skillId` 的 `chat_request_send`；
    - `desktop`：桌面域 `playbook_prompt_send`（案例 `cnb-content-calendar`）；
    - `app`：建 App 云端会话 → `{boxUrl}/acp/bootstrap` 跑完一轮到 `end_turn` → 轮询落库后清理会话（环境变量 `WORKBUDDY_SKIP_CAMPAIGN_APP` 可跳过）；
  - 活动判据异步落库：先快轮询 6×3s，再慢轮询 4×10s；`app`/`desktop` 轮询 6×5s；
  - 领奖后回读 `claimed_at` 才算确认，未确认留给下一轮；
  - **活动结束/未开始识别**：任务定义可能仍下发，但 `viewed` 返回 HTTP 410 + `code=12331` 时直接跳过整个活动，不再白跑埋点与轮询。

## 2. 补齐 `skill_share` 与 `Buddy_APP_Click`

- `skill_share`：从技能市场取可分享技能 → `POST https://open.workbuddy.cn/api/v2/open-platform/asset-shares/c2c/channels` 真实创建分享渠道 → 桌面域上报 `skill_share_channel_action` → 回读进度达标后领奖；市场无技能或进度未点亮时不伪造分享、不领奖。
- `Buddy_APP_Click`（体验「发现应用」）：与 `Buddy_App` / `Buddy_App_QQ` 共用「企鹅教师助手」Buddy 五连事件（`cb_y5Dy46tPQGGWtueMxXbe`）。
- **修复既有 Buddy 应用事件链**：`isFirstPage` 由字符串 `'1'` 改为布尔 `true`，否则 `/v2/report` 会因 schema 校验返回 HTTP 400（`partial success: kept=4 events, dropped=1 events ... invalidIndices=[2]`）。
- **桌面指纹升级至 5.12.3**：`Buddy_APP_Click` 带客户端版本门槛，旧指纹 5.5.6 上报返回 200 但不计数；改为 `ideVersion/extVersion=5.12.3`、`ideVersionCli=2.181.0`、`releaseDate=1796233767233`、`commit=ecf7b820832c1ea9d8139651012fe64f67514636`，桌面事件上报 UA 同步 5.12.3。
- 平台已自动接取 web 口径任务，`Buddy_APP_Click` 依赖 `first_buddy`：未领养 Buddy 的账号会被服务端以 `prerequisite not met: first_buddy` 拒绝，补丁将其按「未完成、不报错」处理，待账号完成首 Buddy 后在后续轮次自动补齐。

## 3. WorkBuddy 渠道页上游更新提示

- `jet-hub-rpc.js` 新增 `workbuddy.upstreamUpdate` RPC：
  - 调用 `https://api.github.com/repos/L0NE-6/WorkBuddy-Daily/commits/main`，与镜像集成基线 SHA 比较；
  - 结果缓存 6 小时；GitHub 失败时降级返回旧缓存或 `hasUpdate:false`，不阻塞渠道页；
  - 返回 `repoUrl / latestSha / latestShortSha / latestMessage / latestAt / latestUrl / compareUrl / integratedSha / integratedShortSha / integratedVersion / hasUpdate / checkedAt / cached`。
- 前端新增 `web/pages/channels/WorkBuddyUpdateNotice.tsx`（随公开仓库放在 `codearts2api/patches/2026-12-29-workbuddy-daily-extra/web/` 备查，实际构建时合入 `web/pages/channels/` 并在 `ChannelsBody` 的 `<ExternalChannels />` 前渲染）：
  - 仅当 `hasUpdate && latestSha` 时显示顶部细条「WorkBuddy 上游有更新」；
  - 展示最新提交短 SHA、提交信息、当前集成版本、查看更新链接；
  - 点击「知道了」按 `latestSha` 写入 `localStorage`，下一次上游 SHA 变化会再次提示。

## 接线

`Dockerfile` 在 r18 WorkBuddy 补丁之后执行：

```dockerfile
RUN HUBLIB="$(ls -d node_modules/.pnpm/dsh-providers-hub@*/node_modules/dsh-providers-hub/lib | head -1)" \
  && node patches/2026-12-29-workbuddy-daily-extra/patch_workbuddy_daily_extra.mjs "$HUBLIB/buddy-growth.js" "$HUBLIB/jet-hub-rpc.js" \
  && grep -q 'c2a-workbuddy-daily-extra' "$HUBLIB/buddy-growth.js" \
  && grep -q 'c2a-workbuddy-upstream-update' "$HUBLIB/jet-hub-rpc.js"
```

## 验证记录

- 镜像 `codearts2api:friend-merged-r22`，`/healthz = 200`；r18/r19/r20/r21 容器保留可回滚。
- `workbuddy.upstreamUpdate` 返回当前上游 SHA 与基线一致（`hasUpdate:false`，`latestShortSha=f427739`）。
- 全量 9 个国内 WorkBuddy `buddy` 账号执行 `credits.claimAll {provider:"buddy", runTasks:true}`：
  - 9/9 `ok=true`、`failed=0`、`coversToday=9`；
  - 均已发送保活跃消息；首个 Buddy / 猫猫旅行 / 派猫猫出行按账号状态正常执行；
  - 活动任务检测到 `12331` 已结束/未开始并快速跳过，单账号耗时从约 222 秒降到约 25 秒；
  - 已有首 Buddy 的账号成功完成 `Buddy_APP_Click` 并领取 **+50 积分 + 5 能量**，后续复测无重复领取；未满足前置条件的账号不再报 HTTP 400 / 任务失败，仅如实记录未完成。
- WorkBuddy 国际版（provider `workbuddy`）2/2 账号当日签到返回「已签到 · 活跃已上报（连登 7 天）」。
- 国际版额外能力说明：参考项目与平台现有 `workbuddy-intl-activity.js` 覆盖每日签到、连登活跃与可选网页会话保活（`DSH_WORKBUDDY_INTL_WEB_SESSION=1`，默认关闭，避免在账号下生成标题为 `Hi` 的真实会话）；国际版官方没有成长中心等级任务，参考项目的等级实验默认只读不执行。