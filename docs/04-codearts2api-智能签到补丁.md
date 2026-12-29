# 04 · codearts2api 部署与「智能签到」补丁

> codearts2api 上游：<https://github.com/zhuweiyou/codearts2api>（镜像 `ghcr.io/zhuweiyou/codearts2api:latest`）。
> **本仓库不复制上游源码**，只提供补丁脚本与部署 / 验证说明；上游版权归其作者所有。

## 1. 部署 codearts2api

### 1.1 官方镜像（仅网关用法）

```bash
docker pull ghcr.io/zhuweiyou/codearts2api:latest

docker run -d --name codearts2api \
  -p 18720:8080 \
  -v codearts2api-data:/data \
  ghcr.io/zhuweiyou/codearts2api:latest
```

首次启动会在 `/data/admin-key` 生成管理密钥：

```bash
docker exec codearts2api cat /data/admin-key
```

打开 `http://127.0.0.1:18720/admin`，粘贴管理密钥登录。
对外 OpenAI 兼容网关是 `http://127.0.0.1:18720/v1`（Key 在面板「渠道管理 → 网关」或「调用方」页获取），健康检查 `GET /healthz`。

### 1.2 浏览器镜像（豆包扫码登录 / 网页类渠道签到）

依赖浏览器产出的渠道（豆包扫码登录、豆包签到、zcode 验证码、百智云 / magicrew 等网页登录）在官方镜像里缺少 Chromium、且默认 root 运行无法起沙箱，需要按上游仓库的 `Dockerfile.browser` 构建浏览器镜像：

```bash
git clone https://github.com/zhuweiyou/codearts2api.git
cd codearts2api
docker build -f Dockerfile.browser -t codearts2api:browser .

docker run -d --name codearts2api \
  -p 18720:8080 -p 5900:5900 \
  -v codearts2api-data:/data \
  -e C2A_VNC=1 \
  codearts2api:browser
```

- `C2A_VNC=1` 会在 5900 起 x11vnc，可用 VNC 客户端看到登录窗口；x11vnc 默认无密码，**只用于可信内网**。
- 海外渠道（gemini / opencode / qoder / workbuddy 等）的代理在面板「设置 → 网络与代理」或 `/data/network.yaml` 配置，不要填 `127.0.0.1`（容器内回环陷阱），详见上游 README。
- 升级镜像后 `/data` 数据卷保留，但镜像内补丁会丢失，需重打（见第 2 节）。

## 2. 应用「智能签到」补丁

补丁内容与逐项改动见 [`codearts2api/patches/2026-12-24-smart-checkin/README.md`](../codearts2api/patches/2026-12-24-smart-checkin/README.md)：

| 改动 | 说明 |
| --- | --- |
| 时刻数 2 → 1~3 | `AUTO_CHECKIN_SLOT_COUNT` / `sanitizeTimes` / `sanitizeTimesStrict` |
| 补签只补失败 | 当天已成功的渠道在后续时段直接跳过（`今日已领，无需补签`），不打上游 |
| `baizhi` 不自动重试 | 内置 PoW 必失败且会触发 8 小时 429；改由 `scripts/baizhi_auto_claim.mjs` 单独领取（可选） |
| 前端面板支持 1~3 个时刻 | `dist/assets/jet-hub-*.js` 中 `times.length === 2` 的硬编码放开 |

简要步骤（完整命令见补丁目录 README）：

```bash
HUB=$(docker exec codearts2api sh -c 'ls -d /app/node_modules/.pnpm/dsh-providers-hub@*/node_modules/dsh-providers-hub/lib | head -1')
BUNDLE=$(docker exec codearts2api sh -c 'ls /app/dist/assets/jet-hub-*.js | head -1')

docker cp "codearts2api:$HUB/auto-checkin.js" ./auto-checkin.orig.js
docker cp "codearts2api:$BUNDLE" ./jet-hub.orig.js
node codearts2api/patches/2026-12-24-smart-checkin/patch_auto_checkin.mjs ./auto-checkin.orig.js ./auto-checkin.patched.js
node codearts2api/patches/2026-12-24-smart-checkin/patch_web_auto_checkin.mjs ./jet-hub.orig.js ./jet-hub.patched.js

docker cp ./auto-checkin.patched.js "codearts2api:$HUB/auto-checkin.js"
docker cp ./jet-hub.patched.js "codearts2api:$BUNDLE"
docker restart codearts2api
```

> 容器内先留 `.bak-20261224` 备份；回滚把备份拷回原名重启即可。补丁脚本自带「每处替换必须恰好命中 1 次」的断言，上游文件变了会直接报错，不会打出半截补丁。

## 2.5 调用均衡补丁（渠道内账号轮询 + 直连模型自动临期聚合）

补丁位于 [`codearts2api/patches/2026-12-24-roundrobin-aggregate/`](../codearts2api/patches/2026-12-24-roundrobin-aggregate/README.md)，解决两类「偏斜」：

| 问题 | 补丁 | 行为 |
| --- | --- | --- |
| 调用方写死直连 ID（`workbuddy/deepseek-v4.1-flash` 等），前缀把请求锁死在一个渠道 → 一家积分被用光、别家临期积分作废 | `patch_direct_aggregate.mjs`（**opt-in**：`C2A_AUTO_ROUTE_DIRECT_MODELS=1`） | 直连「渠道/模型」若属于 ≥2 个可用渠道的规范模型组，自动改写为 `aggregate/<规范模型>` 走聚合的临期排序（单发 → 到期最早；并发 → 在途最少自动分散）；单候选 / 未命中 / 异常 → fail-open 保持直连 |
| 走 `credential-resolver` 池路径的渠道（raccoon / minimax / magicrew / zcode 等）只消耗手动序第一个账号 | `patch_pool_roundrobin.mjs`（默认生效） | `AccountPool.getAvailableAccount` 在无显式轮换起点时按「最久未用优先」在候选账号间轮换并同步占位；有 DSH 会话 / 显式起点 / 严格手动顺序的渠道保持原语义 |
| `slots` 型渠道（monkeycode / monkeycodeintl / qurwork / baizhi）同样恒取第一个账号 | `2026-12-25` 的 `patch_slots_roundrobin.mjs`（见 2.6） | 接线层按 provider 轮换可用槽起点；失败仍会尝试后续账号；单账号退化为原行为 |
| 豆包（`doubao`）为有状态网页协议，无 `sessionId` 时缓存退化成单槽且只在消息变长时复用 → 重复探针/轮询每轮新建上游会话 | `2026-12-25` 的 `patch_doubao_session_reuse.mjs`（见 2.6） | 稳定逻辑会话指纹 + 逐消息前缀校验 + 同长度重试复用 + 账号粘性/失败冷却 |

应用（脚本就地改写、带命中数断言；完整命令见补丁目录 README）：

```bash
HUB=$(docker exec codearts2api sh -c 'ls -d /app/node_modules/.pnpm/dsh-providers-hub@*/node_modules/dsh-providers-hub/lib | head -1')

# 拷出 5 个文件 → 跑两个补丁 → 拷回 → 重启并带开关
# ① patch_pool_roundrobin.mjs <account-pool.js> <credential-resolver.js>
# ② patch_direct_aggregate.mjs <openai-gateway/server.js> <openai-gateway/index.js> <index.js>
docker run -d --name codearts2api ... -e C2A_AUTO_ROUTE_DIRECT_MODELS=1 ...
```

- 开关 `C2A_AUTO_ROUTE_DIRECT_MODELS=1` 只控制「直连改写」；不设或 `0` = 上游原行为（直连 ID 不跨渠道），渠道内轮询补丁无开关。
- 自建镜像可在 `pnpm run build` 前用 RUN 块调用这两个脚本并 `grep -q` 校验标记串（`c2a-pool-roundrobin-patch` / `c2a-direct-aggregate-patch`）。
- 改写后响应 `model` 显示 `aggregate/<规范模型>`；`caller-usage` 仍按请求原模型名记录，实际承接渠道记在 `token-ledger` 的 provider 维度。
- 回滚：去掉 `C2A_AUTO_ROUTE_DIRECT_MODELS` 重启 = 关闭直连改写；轮询补丁需换回旧镜像 / 旧文件备份。

## 2.6 会话复用 + slots 轮询补丁（2026-12-25）

补丁位于 [`codearts2api/patches/2026-12-25-session-reuse-slots/`](../codearts2api/patches/2026-12-25-session-reuse-slots/README.md)，解决两个实际问题：

| 问题 | 补丁 | 行为 |
| --- | --- | --- |
| 豆包适配器在 `options.sessionId` 缺失时缓存键退化为 `accountId + '\0-'`，且仅当消息条数变长才复用；重复探针 / 重试消息数相同 → 每轮 `need_create_conversation: true` 批量新建上游会话 | `patch_doubao_session_reuse.mjs` | 用 `system + 首条 user` 的 sha256 生成逻辑会话键（只用于适配器内部缓存/串行队列，不改写 `options.sessionId`，不影响 `credential-resolver` 轮询与 aggregate pin）；缓存记录逐条消息指纹，复用前校验前缀；长度相同直接复用、变长走增量；并发同逻辑会话串行；新会话按账号 cursor 轮转，已有会话优先粘住所属账号；账号+模型失败冷却 5 分钟（`DOUBAO_ACCOUNT_FALLBACK_COOLDOWN_MS`），冷却期内自动换下一个账号，ACK 成功后清除冷却；显式 `sessionId` 前缀不一致仍安全新建 |
| `monkeycode / monkeycodeintl / qurwork / baizhi` 的 slots 回调按池序返回，适配器恒尝试第一个启用账号，实际没有渠道内轮换 | `patch_slots_roundrobin.mjs` | 向 `index.js` 注入 `c2aRoundRobinSlots(providerId, slots)`，按 provider 轮换可用槽起点；单槽退化为原行为，不增删槽位、不改失败重试语义 |

应用方式：将两个脚本 COPY 进镜像，在 `pnpm prune --prod` **之前** 各加一个 `RUN` 层执行；脚本自带幂等跳过（标记串）和锚点唯一性校验，上游代码变化会直接失败而不会打出半截补丁。

- 容器内豆包适配器路径：`/app/node_modules/.pnpm/dsh-providers-hub@*/node_modules/dsh-providers-hub/lib/doubao-adapter.js`；slots 接线在 `.../lib/index.js`。
- 验证要点：同一无 `sessionId` 探针连续 3 次仅第 1 次 `need_create_conversation: true`，后两次复用同一 `conversation_id`；显式会话前缀不一致会安全新建；多豆包账号新会话轮转，单账号上游限流时 5 分钟内不再反复命中同一失败账号；`qurwork / baizhi` 双账号各请求 1 次在 `token-ledger` 中分别落到不同账号。
- 保持上游行为：缓存 TTL 仍为 30 分钟；显式 `sessionId` 调用方式不变；`BAIZHI / QURWORK / MONKEYCODE` 的失败重试与账号池语义不变。
- 回滚：换回未打这两个补丁的旧镜像 / 旧文件备份并重启（建议切换前保留旧容器以便秒级回滚）。

## 2.7 聚合路由容错补丁（2026-12-28）

补丁位于 [`codearts2api/patches/2026-12-28-aggregate-resilience/`](../codearts2api/patches/2026-12-28-aggregate-resilience/README.md)，并同步更新了 [`2026-12-25-session-reuse-slots/patch_doubao_session_reuse.mjs`](../codearts2api/patches/2026-12-25-session-reuse-slots/README.md)。

| 根因 | 修法 |
| --- | --- |
| 豆包 `710022002`「当前服务访问频繁」被归为 `other` 只冷却 30s；trae `status=403 / code=AUTH / access_rejected [U002]` 未命中 `HTTP 403` 正则也只冷却 30s | `patch_aggregate_resilience.mjs` 补全 `auth` / `rate` 正则：前者 2 小时冷却，后者 60s 起指数退避封顶 5 分钟 |
| 旧退避判据 `prev.until > now` 在冷却到期后必为假，`hits` 归 1，永远停在首档 | 改为 30 分钟失败记忆窗口 `lastFailAt` 内累加 `hits`，冷却到期后再失败继续升档；候选成功后清零 |
| 上游返回 `providerRetryAfterMs` 时未采用 | 冷却时间取 `max(当前档位, min(Retry-After, 30 分钟))`，只抬高不缩短 |
| 豆包全部账号处于冷却时仍按原序兜底请求上游，失败后续期冷却，聚合层 30~60 秒后再撞一次 | 豆包补丁只把健康槽位交给请求循环；全冷却时直接抛 `RATE_LIMIT`（不碰上游、不续期），由聚合层快速切换候选并退避 |

- 应用顺序：在 `pnpm prune --prod` 之前先执行更新版 `patch-doubao-session-reuse.mjs`，再执行 `patch-aggregate-resilience.mjs`；两个脚本均幂等并要求锚点唯一，上游结构变化会直接失败。
- 未改动：临期积分优先（`expiry` 排序）、渠道内账号轮询、候选排序因子、`c2aAggregateMaxAttempts = 3`，以及签到 / 验证码 / 会话复用逻辑。
- 验证结果（沙箱 + 现网）：豆包候选连续第 1/2/3 次失败分别记录冷却 60s / 120s / 240s；120 秒后全账号冷却时约 2.8 秒内快速返回 `RATE_LIMIT`；冷却窗口内请求直接跳过豆包并 200 返回；现网 `/healthz`、`/v1/models`、真实 `workbuddy/deepseek-v4.1-flash` 请求（自动改写为 `aggregate/deepseek-v4-1-flash`）均 200，登录态与账号池保持不变。
- 边界：补丁减少的是无效重试与候选切换耗时，不改变模型本身推理/输出速度。若客户端单轮输出上万 token，生成耗时仍由模型决定，应同时调整客户端任务超时、并发或单轮输出预算。
- 回滚：换回切换前保留的旧容器 / 旧镜像并启动。

## 3. 配置「随机 3 时段 + 补签只补失败」

通过 Jet Hub RPC 写入（`CODEARTS_ADMIN_KEY` 就是 `/data/admin-key`）：

```bash
export CODEARTS_ADMIN_KEY=$(docker exec codearts2api cat /data/admin-key)

# 3 个时刻 + ±120 分钟随机偏移（每天的时刻按「日期#时刻」哈希，天天不同、同一天固定）
node scripts/rpc_call.mjs usage.autoCheckin '{"times":["09:30","14:30","21:00"],"jitterMinutes":120}'

# 回读确认
node scripts/rpc_call.mjs usage.autoCheckin '{}'
```

| 时段 | 基准 | 实际范围 | 角色 |
| --- | --- | --- | --- |
| 上午 | 09:30 | 07:30–11:30 | 主签到：全部渠道 |
| 下午 | 14:30 | 12:30–16:30 | 补签：只补今天还没成功的 |
| 晚上 | 21:00 | 19:00–23:00 | 补签：只补今天还没成功的 |

开关自动签到：`node scripts/rpc_call.mjs usage.autoCheckin '{"enabled":true}'`。

## 4. 临期积分优先（聚合模型排序）

网关的聚合模型（`aggregate/*`）可以按「积分到期时间升序」挑选账号，优先消耗快过期的积分：

```bash
node scripts/rpc_call.mjs aggregate.setOrderMode '{"mode":"expiry"}'
node scripts/rpc_call.mjs aggregate.expiryOrder '{}'   # 查看当前排序
```

排序因子：`在途最少 → 到期最早 → 权重 → 健康分 → 价格 → 延迟 → index`。
**顺序请求**会一直落到到期最早的渠道（先把最临期的积分烧完）；**并发请求**按在途最少自动分散到其它渠道。
如果调用方用的是直连 `provider/model`（而不是 `aggregate/...`），请配合第 2.5 节的 `C2A_AUTO_ROUTE_DIRECT_MODELS=1` 才会走这套跨渠道排序。

## 5. 逐渠道验证（只读调试，不改调用逻辑）

```bash
# 逐渠道体检：余额 -> 模型列表 -> 真实对话（加 --claim 才会调 credits.claimAll）
CODEARTS_ADMIN_KEY=... CODEARTS_GATEWAY_KEY=... node scripts/channel_audit.mjs --chat

# 单模型网关测试
CODEARTS_GATEWAY_KEY=... node scripts/gw_chat_test.mjs baizhi/deepseek-v4-flash

# 任意 RPC 调试
CODEARTS_ADMIN_KEY=... node scripts/rpc_call.mjs credits.balances '{"provider":"doubao"}'
```

- 模型名格式为 `provider/model`（也可以在网关 `/v1/models` 里查）。
- `channel_audit.mjs` 默认覆盖 `doubao baizhi monkeycode qurwork magicrew raccoon trae buddy workbuddy opencode`，可传 `--model=provider=model` 指定测试模型，或直接传 provider 列表。
- 这些脚本只调用读取 / 测试接口（`--claim` 除外），不会修改路由、模型开关或调用配置。

## 6. 百智云（baizhi）验证码领取（可选）

百智云每日「每日领积分 +100」会二次下发「点选图形」验证码（提示图 4 个词义 → 3×3 图标主图按序点选），内置 PoW 流程过不去：

- `scripts/baizhi_captcha_claim.mjs open | answer | close`：通过浏览器 CDP 打开钱包页、点按钮、取验证码图、按坐标点选。
- `scripts/baizhi_centroid.py`：给定九宫格编号算图标前景质心坐标（需要 `Pillow` + `numpy`）。
- `scripts/baizhi_auto_claim.mjs`：全自动闭环（`open` → 网关视觉模型识别九宫格 → 质心 → `answer`），成功后写当天标记，同一天再跑直接跳过。

需要：浏览器以 `--remote-debugging-port=9334` 启动并已登录 baizhi.cloud；`CODEARTS_GATEWAY_KEY` 对应网关里可用的视觉模型（默认 `baizhi/deepseek-v4-flash-vision-exp`，可用 `VISION_MODEL` 覆盖）。详见 `scripts/README.md`。

> 小视口适配：验证码弹窗较高时，窗口过小会让底部按钮栏盖住主图下排（点选不计数）。`baizhi_captcha_claim.mjs` 在 `open` / `answer` 时会用 CDP 把渲染视口临时放大到 1280×960（不改真实窗口，命令结束还原），逐点校验「已点选 n/4」，未计数则同点重试一次。

## 7. 排障速查

| 现象 | 处理 |
| --- | --- |
| 打补丁脚本报「期望匹配 1 次，实际 0 次」 | 上游 `dsh-providers-hub` 版本变了；按新文件调整补丁脚本，不要跳过断言 |
| 重启后 `/healthz` 10 秒内 502 | 正常，容器启动初始化需要 6~15 秒，稍等再试 |
| 面板还是旧的 2 时刻界面 | 浏览器缓存了旧 bundle，Ctrl+F5 强制刷新 |
| 自动签到不触发 | `node scripts/rpc_call.mjs usage.autoCheckin '{}'` 看 `enabled`、`times`、`nextRunAt`、`lastResult` |
| 某渠道一直失败 | 用 `channel_audit.mjs --claim` 单独看该渠道 `claim` 返回的 message；签到失败可能只是「今日已领」 |
| `baizhi` 一直 429 | 自动签到里已跳过 baizhi，若手动连续重试也会触发 8 小时限流，等限流解除后再跑 `baizhi_auto_claim.mjs` |

## 8. 第三方渠道扩展与 DevEco 登录修复（2026-12-28）

补丁位于 [`codearts2api/patches/2026-12-28-extra-channels/`](../codearts2api/patches/2026-12-28-extra-channels/README.md)。

- **渠道**：FreeCode（设备流 + DPoP 直连）、WPS 灵犀（Cookie，14 个模型）、Meoo 秒悟（网页 Cookie / 浏览器 OAuth PKCE / API Key）、百度搭子（网页 Cookie 或桌面版解密 Cookie）。模型调用走 `lingxi/<id>`、`freecode/<id>` 等 `provider/model` 形式；面板在「渠道管理」rail 末尾，与管理 API `/admin/extra/api/*` 同源。
- **账号存储**：独立 `/data/extra-channels.json`（0600），不触碰上游账号池与 `.credentials.yaml`；接口只回脱敏摘要。
- **百度搭子（PC 端 + 网页端双端签到）**：网页 Cookie（`BDUSS`）走 `www.dumate.cn`（+200）；桌面版解密 Cookie 额外含 `bce-sessionid` / `bce-long-term-sessionid`，可再走 `console.bce.baidu.com/api/dumate/points/loginBonus`（+300）。PC 端要求真实设备标识与客户端版本，运行 `node scripts/import-dumate-desktop.mjs --url http://127.0.0.1:18720 --label "百度搭子桌面版"` 可从本机 DuMate 客户端（`%APPDATA%/qianfan-desktop-app` 的 `auth.json` + `.cookie-key`、`device_id.json`、`app.json`）一键导入并保存 `deviceId` / `clientVersion`（脚本不打印敏感值）。
- **Meoo 秒悟**：推荐在面板粘贴 `meoo.com` 网页 Cookie（含 `login_oneday_ticket` / `oneday_sid`），每日签到 `GET /api/mc/entitlement/init`，积分 `GET /api/mc/entitlement/get`，并只读解析项目中的 `MEOO_PROJECT_API_KEY` 兜底模型网关；也支持「浏览器授权登录」OAuth PKCE（公开回调 `GET /oauth/callback`）与 `meoo_ak_…` / `meoo_project_service_v1.…`。若账号项目冻结（Free 套餐到期）或云服务实例配额已满，模型网关会返回 403，但网页签到/积分仍可用，面板会显示原因；不会自动删除用户项目。
- **自动签到**：服务内定时器对齐 `/data/jet-hub/auto-checkin.json` 的 `times` + `jitterMinutes`（`日期#时段` 哈希随机偏移），当日成功/已领即记 `providerSlots`，下午与晚上只补失败；结果追加 `/data/jet-hub/checkin-log.jsonl`。WPS 每日登录奖励 100 智点已实测到账（`100 → 199`，含一次对话扣 1 点）；百度搭子双端签到接口已实测幂等返回“PC端、网页端今日已领”；Meoo 网页签到已实测返回“今日已领取”（每日登录积分接口）。
- **DevEco 登录修复**：`startLogin()` 优先用 `DEVECO_PUBLIC_CALLBACK_PORT=18720` 生成授权页，`GET/POST /callback` 由主服务承接；`code` 不匹配时保持 `waiting` 返回等待页。旧本机回调端口逻辑保留为回退。
- **实测边界**：WPS 灵犀完成了真实账号验证 + `/v1/chat/completions` 对话 + 一键领取 100 智点；FreeCode 设备码启动/轮询/取消已通，但尚无登录态；百度搭子已实测双端签到幂等与桌面版设备标识导入；Meoo 网页 Cookie 已实测签到/积分（500 积分）可用，模型网关因账号侧项目冻结/云实例配额受限，需用户在 Meoo 控制台续费解冻或释放旧项目后才能调用模型；未登录时不会伪造账号。

## 9. 豆包渠道人机验证自动通过（2026-12-28）

补丁位于 [`codearts2api/patches/2026-12-28-doubao-captcha-verify/`](../codearts2api/patches/2026-12-28-doubao-captcha-verify/README.md)。

- **触发识别**：豆包适配器读到 `error_code=710022004` 且 `extra.decision.type=verify`（如 `subtype=semantic_reasoning`、`verify_scene=doubao_message_web`）时，不再把该帧当作普通限流失败，而是调用同进程管理路由 `POST /admin/captcha-verify/api/solve`。
- **自动通过**：服务复用该账号 Cookie 启动独立临时 Chromium（容器内 Xvfb），打开豆包网页端发送消息触发挥窗；通过 OOPIF CDP target 读取 3x3 `<canvas>` / `.drag-area` 坐标，截取弹窗图片交给网关视觉模型（默认 `aggregate/deepseek-v4-flash-vision-exp`）识别匹配格，真实拖拽并提交；每轮先刷新以避开验证码超时，默认最多 2 轮。
- **重试与日志**：通过后适配器重建请求体并重发原请求一次；失败则回退原有 `SERVER` 错误与冷却逻辑。日志统一带 `[captcha-verify]` 前缀，顺序为「检测到人机验证 → 开始自动通过 → 验证通过 → 验证通过，重发原请求 → 原请求已恢复（或失败回退）」，并落盘 `/data/captcha-verify-log.jsonl`（无 Cookie/密钥）。
- **构建与部署**：在 r9 补丁后先应用 `patch_doubao_captcha_verify.mjs`，再构建镜像（内部执行 `docker/patch-doubao-captcha-verify.mjs` 修改上游 `doubao-adapter.js` 与 `index.js` 的豆包 slots）。运行环境需保留 `DSH_DOUBAO_BROWSER_PATH=/usr/bin/chromium`、`DISPLAY=:99` 与 Xvfb；历史 cURL 格式脏 Cookie 会在首次调用验证码服务时自动清洗并回写凭据。
- **实测结果**：适配器 `doubaoVerifyChallengeOf()` 对 `710022004+verify` 返回 `{code,scene,subtype,from,logId}`、对普通帧/非 verify 决策返回 `undefined`；真实浏览器流程已完整通过一次（视觉识别 → CDP 拖拽 → 提交 → 弹窗关闭，随后原 Cookie 直接请求豆包 API 正常 200）；生产路由鉴权 `401`、非豆包 `skipped`、网关模型调用均正常。

## 10. 网关联机浏览器登录（2026-12-28）

补丁位于 [`codearts2api/patches/2026-12-28-remote-browser-login/`](../codearts2api/patches/2026-12-28-remote-browser-login/README.md)。

- **根因**：容器化部署下，服务端 `Xvfb` 拉起登录窗口用户看不到；本机 Firefox 打开官方登录页后跳 `127.0.0.1:<port>/callback`，端口在容器内导致无法访问或提交时提示「没有凭据」；已有登录态复用旧会话导致换号失败；DevEco 有专属创建分支直接 `window.open` 返回 URL，不消费 `remoteBrowser` 标记；容器/宿主重启后残留 `/tmp/.X99-lock` 使 Xvfb 起不来。
- **联机浏览器服务**：`/admin/remote-browser/api` 自动发现容器内所有带 `--remote-debugging-port` 的 Chromium（包括上游 `loginViaBrowser` 窗口），提供会话列表、JPEG 截图、点击、输入、按键、导航、滚动、关闭；请求受管理端鉴权保护，CDP 只绑 `127.0.0.1`。
- **自动接管**：`/api/jet-hub` 的 `account.create` 对回环回调地址和国内渠道官方登录页改用容器内全新临时 profile 打开，并回写 `remoteBrowser=true` / `remoteBrowserPort`；前端补丁通用分支与 DevEco 专属分支均直接 `startLoginPoll`，不再 `window.open` 本机地址；`login.poll` 完成或 `account.delete` 时回收窗口。
- **第三方渠道**：WPS 灵犀 / 百度搭子通过联机浏览器登录后自动读取 `Network.getAllCookies`（含 HttpOnly），按必需 Cookie 建号；Meoo 的 OAuth 回调改为容器内 `127.0.0.1:${PORT}/oauth/callback`；均保留手动 Cookie / API Key 兜底。
- **重启自愈**：`entrypoint.sh` 启动时清理临时 profile，并校验 `/tmp/.X99-lock` 内 PID 是否确为存活 Xvfb，否则删除陈旧锁与 socket 后再启动 Xvfb；容器重启后联机登录仍可用。
- **实测（r13）**：容器重启后 Xvfb/x11vnc 正常；WPS 灵犀登录页、百度搭子登录弹层、Meoo 阿里云 SSO、Trae 全新登录页、AStudio 网页登录页、CodeArts / LobsterAI / AutoClaw 授权页均可在联机浏览器打开并回收；DevEco 在联机浏览器打开华为账号登录页（容器内 10101 回调已监听）；百智云上游自启窗口可发现、截图与关闭（进程组终止后上游立即失败并清理占位）；WPS/百度搭子模拟 Cookie 注入可进入账号校验，现网百度搭子 Cookie 最小集可过 `/api/dumate/user/info` 鉴权。真实扫码登录建号仍需用户在面板完成一次，本轮未代替用户扫码。

## 11. 豆包工作每日签到（2026-12-29）

补丁位于 [`codearts2api/patches/2026-12-29-doubao-work-checkin/`](../codearts2api/patches/2026-12-29-doubao-work-checkin/README.md)。

- **根因**：旧实现先查工作区活动、再用纯 HTTP `item/reward/claim` 提交，未签到账号返回 `710010702` / `biz_error.code=3`，旧流程据此误判必须依赖客户端 `biz_params` 签名。GitHub [`tututashu/doubao-auto-checkin`](https://github.com/tututashu/doubao-auto-checkin) 表明活动页只校验 `navigator.userAgent` 是否含 `/SamanthaDoubao/`；用电脑版同款 UA 打开 `https://www.doubao.com/pc/agent-explore` 并真实点击「立即签到」即可走官方前端请求完成。
- **实现**：`docker/patches/doubao-work-claim.mjs` 保留 `launch / v3/detail` 只读快路径（已签直接返回）；未签时用 Node 24 内置 `WebSocket` + CDP 启动容器内独立临时 headless Chromium，注入该账号 Cookie（内存中还原历史 `%^` 转义污染），打开官方活动页，定位 `[data-reward-code="daily_signin"] button` 并派发真实鼠标点击，确认按钮消失或出现成功文案后返回 `claimed`；完成后回收进程组与临时 profile，失败如实返回。
- **接线**：`docker/patch-doubao-provider-claim.mjs` 保持把上游 `provider-credits.js` 的 `doubao.claim` 指向 `/app/patches/doubao-work-claim.mjs`；镜像需带 Chromium（`DSH_DOUBAO_BROWSER_PATH=/usr/bin/chromium`）与 Node 24。
- **实测（r14）**：受控测试账号在活动页从「累计获得额度 0 点」点击签到后变为「签到成功 / 累计 200 点」，刷新平台余额新增当日额度；切换生产 r14 后 `credits.claimAll {provider:"doubao"}` 返回已签 `already-claimed`（快路径，不启动浏览器），`/data/jet-hub/checkin-log.jsonl` 写入成功日志，`/healthz=200`；旧 r13 容器保留用于回滚。

## 12. 豆包批量/自动签到逐账号补签（2026-12-29）

补丁位于 [`codearts2api/patches/2026-12-29-doubao-auto-checkin/`](../codearts2api/patches/2026-12-29-doubao-auto-checkin/README.md)。

- **问题**：自动签到的「今日已领跳过」原先是渠道级水位线，只要豆包有一个账号成功，其它失败账号不会在第二/三次时段补签；第二次、第三次若重新全量调用，已成功账号还会被重复发起检查。停用账号只代表不参与推理消耗，**不代表停止签到**，批量与自动签到都必须包含停用账号。
- **改法**：`credits.claimAll` 保持全量账号（含停用账号，不按 `enabled` 过滤，全渠道统一语义），并新增可选 `accountIds` 精确选择账号；`auto-checkin.js` 新增 `providerAccountProgress` 记录每个渠道当天 `{ date, pending[] }`，首次全量领取后把未成功（`failed` / `inactive` / `coversToday:false`）的账号写入 `pending`，第二/三次自动签到只以 `{ accountIds: pending }` 调用豆包补签，全部成功后后续时段直接显示「今日已领，无需补签」，次日自动清空进度。部分失败不会在同一次时段内反复拉起浏览器，等待下一时段补签。
- **接线**：`Dockerfile` 在智能签到补丁后执行 `patches/2026-12-29-doubao-auto-checkin/patch_doubao_auto_checkin.mjs "$HUBLIB/auto-checkin.js" "$HUBLIB/jet-hub-rpc.js"`；`auto-checkin` 的 `deps.claim` 透传 `{ accountIds }`。
- **实测（r16）**：Node 契约单测覆盖「首轮 1 成功 + 1 失败 → 第二轮只传失败账号」「首轮全成功 → 二三轮不调用」「连续失败 → 二三轮都只重试失败账号」「账号消失自动清理 pending」全部通过；生产 `credits.claimAll {provider:"doubao"}` 返回全部 3 个账号（含停用账号，2 已领 + 1 停用账号真实尝试并如实报上游失败），带 `accountIds` 只返回指定账号 1 条结果；`auto-checkin.json` 已落盘 `providerAccountProgress`，`/healthz=200`；旧 r15 容器保留用于回滚。

## 13. WorkBuddy 成长中心补全并并入每日自动签到（2026-12-29）

补丁位于 [`codearts2api/patches/2026-12-29-workbuddy-growth-extra/`](../codearts2api/patches/2026-12-29-workbuddy-growth-extra/README.md)。

- **背景**：国内 WorkBuddy（平台 provider `buddy`）的成长中心除每日签到、连登抽奖/兑换与等级礼包外，还包含「成长计划任务 / 派猫猫出行 / 每天客户端对话（保活跃）/ 活动页任务领奖 / 兑换领取奖励 / 补偿积分」。上游原有 `buddy-growth.js` 没接猫猫旅行模块，也没有活动页任务与补偿积分；自动签到调用 `credits.claimAll` 未传 `runTasks: true`，成长中心只在手动一键领取时运行。
- **参考**：GitHub [`88lin/workbuddy-auto-signin`](https://github.com/88lin/workbuddy-auto-signin)。
- **改法**：`patch_workbuddy_growth.mjs` 在 `buddy-growth.js` 的 `collectBuddyGrowth` 尾部并入 `collectBuddyGrowthDailyExtras`：按序执行猫猫旅行状态查询 → 到家领奖（`record_id`，领取成功才置 idle）→ 能量开猫猫盲盒（仅 idle）→ 派猫猫出行（idle 且未达上限时取 `/buddy/travel/config` 首个地点）→ 补偿积分状态/领取 → 从官方 banner 与默认活动码发现活动并领取已完成未入账的 `/portal/activity/tasks` 任务；旅行端点兼容 `/v2/activity/growth/...` 与 `/activity/growth/...` 两个基路径。「尚未领养猫猫」「能量不足」「无未领取旅行」等业务状态不判为凭据失效。`jet-hub-rpc.js` 自动签到的 `claim` 回调对 `provider === 'buddy'` 注入 `runTasks: true`，使成长中心随每日自动签到（含第二、三次失败账号补签）一起执行。
- **接线**：`Dockerfile` 在豆包补签补丁之后执行 `patches/2026-12-29-workbuddy-growth-extra/patch_workbuddy_growth.mjs "$HUBLIB/buddy-growth.js" "$HUBLIB/jet-hub-rpc.js"`。
- **实测（r18）**：生产全部 9 个 `buddy` 账号执行 `credits.claimAll {provider:"buddy", runTasks:true}` 均返回 `ok=true`、无失败与凭据失效误判；全部发送保活跃消息，3 个账号领养首个 Buddy、2 个成功派猫猫出行、1 个能量开猫猫盲盒 ×1、1 个抽奖 1 次；未领养账号正常记录「尚未领养猫猫，跳过出行」。活动任务与补偿积分无待领条目时静默跳过。镜像 `codearts2api:friend-merged-r18` 运行 `/healthz=200`，r17/r16 容器保留用于回滚。
- **其它渠道审计**：现有 `provider-credits.js` 中除 `trae`（签到后抽奖，已接 `afterClaimNote`）、`buddy`（成长中心，本次补全并接入自动签到）与 `workbuddy` 国际版（活跃上报，已接 `afterClaimNote`）外，其余已登录渠道的签到接口已覆盖各自每日奖励；当前失败账号为登录态/账号状态问题（CodeArts `security token expired`、MiniMax `invalid access token`、Magicrew HTTP 403、LobsterAI 账号受限），对应登录入口仍保留在渠道面板，重新登录后即可自动参与后续签到与成长中心领取。

## 14. WorkBuddy-Daily v69 额外流水线与上游更新提示（2026-12-29）

补丁位于 [`codearts2api/patches/2026-12-29-workbuddy-daily-extra/`](../codearts2api/patches/2026-12-29-workbuddy-daily-extra/README.md)。

- **参考**：GitHub [`L0NE-6/WorkBuddy-Daily`](https://github.com/L0NE-6/WorkBuddy-Daily) main `f4277392494dc23a52af1d9a33ca8a522e84e81c`（v69，2026-12-28）。
- **活动页任务推进度 + 领奖**：`collectBuddyGrowthDailyExtras` 第 E 段升级为 `c2aRunCampaigns`，覆盖 `campaign_starbucks_2026`（`ai_chat`/`expert`/`app`）与 `campaign_reporter_2026`（`expert_chat`/`skill_use`/`desktop_same`）及 banner 发现活动；活动 portal 与小程序埋点使用 `https://www.codebuddy.cn` + `workbuddy-mp` 指纹头；`need_view` 先 `viewed`，按类型执行 mp 事件 / 专家四连 / 技能事件 / 桌面 `playbook_prompt_send` / App 云端 ACP 对话；快轮询 6×3s + 慢轮询 4×10s（App/桌面 6×5s），`claim` 后回读 `claimed_at` 确认；检测到 HTTP 410 或 `code=12331`（活动已结束/未开始）直接跳过整个活动。
- **`skill_share` 与 `Buddy_APP_Click`**：`skill_share` 通过市场技能列表 → `open.workbuddy.cn` 创建真实分享渠道 → `skill_share_channel_action` 桌面事件 → 回读达标再领奖；`Buddy_APP_Click` 复用「企鹅教师助手」Buddy 五连，并修复既有 `isFirstPage: '1'` 字符串导致 `/v2/report` HTTP 400 的 schema 校验错误（应为布尔 `true`）；桌面指纹从 5.5.6 升级到 5.12.3（`releaseDate=1796233767233`、`commit=ecf7b820832c1ea9d8139651012fe64f67514636`、`ideVersionCli=2.181.0`、桌面上报 UA 同步 5.12.3），满足新任务客户端版本门槛。
- **上游更新提示**：`jet-hub-rpc.js` 新增 `workbuddy.upstreamUpdate`（GitHub `commits/main` 对比集成基线 SHA，6 小时缓存，失败回退旧缓存或 `hasUpdate:false`，不阻塞渠道页）；前端新增 `WorkBuddyUpdateNotice.tsx` 并在渠道页 `ChannelsBody` 顶部渲染，仅在 `hasUpdate` 时展示「WorkBuddy 上游有更新」及查看更新/知道了按钮，按 `latestSha` 记忆关闭状态。
- **接线**：`Dockerfile` 在 r18 WorkBuddy 补丁 RUN 之后追加执行 `patches/2026-12-29-workbuddy-daily-extra/patch_workbuddy_daily_extra.mjs "$HUBLIB/buddy-growth.js" "$HUBLIB/jet-hub-rpc.js"`，并 grep 校验 `c2a-workbuddy-daily-extra` 与 `c2a-workbuddy-upstream-update`。
- **实测（r22）**：镜像 `codearts2api:friend-merged-r22`，`/healthz=200`；`workbuddy.upstreamUpdate` 返回 `hasUpdate:false`、`latestShortSha=f427739`；全量 9 个国内 `buddy` 账号 `credits.claimAll {provider:"buddy", runTasks:true}` 9/9 `ok=true`、`failed=0`、`coversToday=9`；活动任务 `12331` 快速跳过（单账号约 25 秒）；已满足前置条件的账号成功完成 `Buddy_APP_Click` 并领取 +50 积分 +5 能量，后续复测不重复领取；国际版 2/2 账号当日已签到且活跃已上报（连登 7 天）。保留 r18/r19/r20/r21 容器可回滚。