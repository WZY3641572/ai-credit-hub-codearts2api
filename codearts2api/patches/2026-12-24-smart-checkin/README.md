# 2026-12-24 二次开发：自动签到「随机 3 时段 + 补签只补失败」

> 改的是 codearts2api 容器内 `dsh-providers-hub` 的自动签到（`auto-checkin.js`）与其前端 bundle，
> **不改调用链路**（网关 `/v1`、路由、模型开关一律未动）。
>
> 本目录只放**补丁脚本**（不含打好补丁的上游构建产物，也不含上游源码）；请从自己的容器里取原文件再打补丁。

## 改了什么

| # | 位置 | 原行为 | 新行为 |
|---|---|---|---|
| 1 | `auto-checkin.js` `AUTO_CHECKIN_SLOT_COUNT` / `sanitizeTimes` / `sanitizeTimesStrict` | 只允许「恰好 2 个」时刻 | 允许 **1~3 个**时刻（如 `times=["09:30","14:30","21:00"]` + `jitterMinutes=120`） |
| 2 | `auto-checkin.js` `performRun` 循环开头 | 每个时段对全部渠道重跑（`providerSlots >= targetSlot` 才跳过） | **同一自然日已成功过的渠道，后面的补签时段直接跳过**：`providerSlots` 日期 == 今天 → `今日已领，无需补签`（不再打上游） |
| 3 | `auto-checkin.js` `performRun` 循环 | `baizhi` 走内置 PoW 领积分 → 回 `captcha_required` 失败 → 退避重试 12 次 → 触发上游 **8 小时 429 限流** | `baizhi` 在自动签到里**不尝试、不重试**（`由验证码任务单独领取`），改由 `scripts/baizhi_auto_claim.mjs` 单独领取（可选） |
| 4 | `auto-checkin.js` 完成文案 | — | 全部已领、无渠道可补时写「今日已处理 N 个渠道，无需补签」 |
| 5 | 前端 bundle `dist/assets/jet-hub-*.js` | 面板只显示/提交 2 个时刻（`times.length === 2` 硬编码） | 面板显示/提交 1~3 个时刻；标题改「每天自动签到（最多三次）」 |

> 随机偏移不是新写的：复用上游 `checkinJitterOffsetMs`（按 `日期#时刻` 做 FNV 哈希，落在 ±jitter 分钟里、夹到与下一时段间隔的一半）。
> 每天的时刻都不同、同一天同一时段恒定（面板「下次执行」与实际触发一致）。

## 推荐配置

```json
"times": ["09:30", "14:30", "21:00"],
"jitterMinutes": 120
```

| 窗口 | 基准 | 实际范围（±120 分钟） | 角色 |
|---|---|---|---|
| 上午 | 09:30 | 07:30 – 11:30 | 主签到：全部渠道 |
| 下午 | 14:30 | 12:30 – 16:30 | 补签：**只补今天还没成功的** |
| 晚上 | 21:00 | 19:00 – 23:00 | 补签：**只补今天还没成功的** |

（`jitterMinutes` 上限 120 是上游 `MAX_CHECKIN_JITTER_MINUTES`；原 09:00 / 21:00 固定两次配置可继续用，补丁兼容 1~3 个时刻。）

## 文件

| 文件 | 说明 |
|---|---|
| `patch_auto_checkin.mjs` | 后端补丁脚本：`node patch_auto_checkin.mjs <容器原 auto-checkin.js> <输出>`（7 处替换，每次替换断言恰好 1 次，不匹配会直接报错） |
| `patch_web_auto_checkin.mjs` | 前端补丁脚本：`node patch_web_auto_checkin.mjs <原 jet-hub-*.js> <输出>`（5 处替换，带命中次数断言） |

## 安装步骤（Linux / macOS / WSL 示例，Windows 下把路径换成本地文件即可）

```bash
# 1) 找到容器内的目标文件（容器名按实际改，默认 codearts2api）
HUB=$(docker exec codearts2api sh -c 'ls -d /app/node_modules/.pnpm/dsh-providers-hub@*/node_modules/dsh-providers-hub/lib | head -1')
BUNDLE=$(docker exec codearts2api sh -c 'ls /app/dist/assets/jet-hub-*.js | head -1')

# 2) 从容器拷出原文件，并留备份
docker cp "codearts2api:$HUB/auto-checkin.js" ./auto-checkin.orig.js
docker cp "codearts2api:$BUNDLE" ./jet-hub.orig.js
docker exec codearts2api sh -c "cp $HUB/auto-checkin.js $HUB/auto-checkin.js.bak-20261224; cp $BUNDLE $BUNDLE.bak-20261224"

# 3) 打补丁（需要 Node 18+）
node patch_auto_checkin.mjs ./auto-checkin.orig.js ./auto-checkin.patched.js
node patch_web_auto_checkin.mjs ./jet-hub.orig.js ./jet-hub.patched.js

# 4) 写回容器（前端文件名保持原样）
docker cp ./auto-checkin.patched.js "codearts2api:$HUB/auto-checkin.js"
docker cp ./jet-hub.patched.js "codearts2api:$BUNDLE"

# 5) 重启（实测 /healthz 6~15 秒恢复）
docker restart codearts2api
```

- 升级上游镜像后补丁会丢失，需要按上面步骤重打一遍。
- 如果希望重建容器也保留补丁：`docker commit codearts2api codearts2api:browser`（自己另起的镜像名即可）。
- 面板缓存的旧 bundle 需 **Ctrl+F5** 强制刷新一次。

## 写入新时刻表（通过 Jet Hub RPC）

补丁装好后，用管理密钥调用 `usage.autoCheckin`（`times` 与 `jitterMinutes` 一次请求一起提交）：

```bash
CODEARTS_ADMIN_KEY=<你的管理密钥> node ../../../scripts/rpc_call.mjs usage.autoCheckin \
  '{"times":["09:30","14:30","21:00"],"jitterMinutes":120}'
```

回读当前状态：

```bash
CODEARTS_ADMIN_KEY=<你的管理密钥> node ../../../scripts/rpc_call.mjs usage.autoCheckin '{}'
```

> 注：一次请求里 `times`/`jitterMinutes` 不能和 `enabled`/`dismiss` 同时下发；改 `enabled` 用 `{"enabled":true}`。

## 回滚

把 `.bak-20261224` 备份拷回原文件名并重启容器即可：

```bash
docker exec codearts2api sh -c "cp $HUB/auto-checkin.js.bak-20261224 $HUB/auto-checkin.js; cp $BUNDLE.bak-20261224 $BUNDLE"
docker restart codearts2api
```

## 配套（可选）

- `scripts/baizhi_auto_claim.mjs`：百智云点选验证码全自动领取，成功后写当天的日期标记，当天再跑直接跳过（配合「补签只补失败」）。可用 cron / Windows 计划任务每天固定或随机延迟触发。
- `scripts/channel_audit.mjs --claim --chat`：逐渠道体检（余额 → 签到 → 模型 → 真实对话）。