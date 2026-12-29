# ai-credit-hub-codearts2api

把多个 AI 平台每天签到领到的积分 / 额度集中管起来，并以统一的 OpenAI 兼容接口对外提供；
同时给 [codearts2api](https://github.com/zhuweiyou/codearts2api) 加上五组二次开发补丁：**「智能签到」**（每天随机 3 个时段、下午 / 晚上只补失败渠道）、**「调用均衡」**（渠道间临期积分优先 + 渠道内账号轮询）、**「会话复用」**（豆包轮询不再批量新建对话 + slots 型渠道账号轮换）、**「聚合容错」**（429/403 错误分级冷却、指数退避、全账号冷却快速失败，减少无效重试）与 **「渠道人机验证自动通过」**（豆包 `710022004 + verify` 语义拖拽验证码自动识别通过并重发原请求）。

> 本仓库是**纯净版**：不含任何真实账号、Cookie、API Key、数据库、日志或内部部署数据；所有配置都在部署时通过环境变量或页面录入。

## 这个仓库包含什么

| 组件 | 来源 | 作用 |
| --- | --- | --- |
| **codearts2api 增强**（主力） | 上游 [codearts2api](https://github.com/zhuweiyou/codearts2api)（官方镜像 `ghcr.io/zhuweiyou/codearts2api:latest`）+ 本仓库 `codearts2api/patches/` | 多渠道账号池 + 本机 OpenAI 兼容网关。打上「智能签到」补丁后自动签到支持 1~3 个时刻、补签只补当天失败的渠道、`baizhi` 不再误触发 8 小时 429；打上「调用均衡」补丁后直连 `provider/model` 也会按临期积分跨渠道调度、池式渠道与 slots 型渠道的账号轮流使用；打上「会话复用」补丁后豆包重复/轮询调用复用同一上游会话而不是批量新建对话；打上「聚合容错」补丁后候选失败按类型分级冷却、连续失败指数退避，全账号冷却时快速失败不撞上游 |
| **AI Credits Hub + New API**（辅助） | 本仓库 `hub/` + `deploy/`（New API 使用开源镜像 `calciumion/new-api`） | 29 个 AI 平台账号模块、签到引擎桥接（`dsh-checkin-all` 1.5.15，14 个平台）、余额 / 消耗统计、一键输出 OpenAI API、特殊平台兼容（智谱 `ZhipuV4` / MiniMax 设备码 / OfficeAce 华为云 OAuth） |
| **调试 / 验证脚本** | 本仓库 `scripts/` | 逐渠道体检（余额 → 签到 → 模型 → 真实对话）、网关模型测试、RPC 调试、极验点选验证码求解客户端、百智云点选验证码全自动领取 |

## 核心特性

- **AI Credits Hub 管理面板**：原生 JS 单页，7 个页面（总览 / 平台模块 / 账号与签到 / API 输出 / 消耗统计 / 运行日志 / 设置），无前端构建步骤。
- **29 个平台模块**（`hub/platforms.py`）：14 个已接 `dsh-checkin-all` 自动签到；8 个 API 福利站 + 硅基流动 + 魔搭 + 智谱 BigModel（New API `ZhipuV4` 专用渠道 type 26）+ 自测演示通道可一键输出 OpenAI 兼容 API。
- **统一出口**：New API 在 `18700` 端口提供 `/v1`（OpenAI 兼容），下游填写 Base URL + 主令牌即可调用；每个账号「一键输出 API」自动建 / 更新渠道。
- **每日自动签到（codearts2api 补丁）**：`times` 1~3 个时刻 + `jitterMinutes` 随机偏移（按「日期#时刻」哈希，天天不同、同一天固定）；同一自然日已成功的渠道在后续补签时段直接跳过。
- **每日自动签到（Hub）**：进程内后台线程每日 `AUTO_CHECKIN_TIME` 自动签到全部账号 + 定时同步余额。
- **临期积分优先**：`aggregate.setOrderMode = expiry` 让 `aggregate/*` 聚合模型按积分到期时间升序选用账号；配合 `C2A_AUTO_ROUTE_DIRECT_MODELS=1`，调用方写死的直连 `provider/model` 也会自动并入聚合路由（顺序请求 → 先烧最快到期的积分；并发 → 在途最少自动分散到其它渠道）。
- **渠道内账号轮询**：池式渠道（raccoon / minimax / magicrew / zcode 等）按「最久未用优先」在候选账号间轮换；buddy / workbuddy / trae 等沿用 `BuddyBalanceSelector` 档内轮转（imminent > expiring > permanent）；slots 型 `monkeycode` / `monkeycodeintl` / `qurwork` / `baizhi` 由 `2026-12-25` 补丁按请求轮换槽位起点。
- **有状态渠道会话复用**：豆包适配器支持稳定逻辑会话指纹（优先用显式 `sessionId`，缺失时用 `system + 首条 user` 摘要）、逐消息前缀校验与账号粘性；重复探针 / 重试复用同一上游会话，不再每轮新建；多账号新会话轮转，账号+模型失败后冷却 5 分钟自动避开，恢复后继续参与轮询。
- **聚合路由容错**：聚合候选失败按 `auth / rate / quota / other` 分级冷却；豆包 `710022002` / `710022004` 与 trae `403 AUTH` 正确归类，30 分钟记忆窗口内连续失败指数退避（`rate` 60s → 120s → 240s → 300s，`auth` 2 小时），并尊重上游 `Retry-After`（上限 30 分钟）；豆包全账号冷却时直接返回 `RATE_LIMIT` 不碰上游，由聚合层切换下一候选。
- **第三方渠道扩展（2026-12-28）**：渠道管理页新增 FreeCode（设备流 OAuth + DPoP 直连）、WPS 灵犀（Cookie，14 个模型）、Meoo 秒悟（网页 Cookie / 浏览器 OAuth PKCE / 控制面 Key / 项目服务 AK）、百度搭子（网页 Cookie 或桌面版解密 Cookie），统一走 `/v1/chat/completions` 的 `provider/model` 模型 ID；面板支持单账号/整渠道一键领取、刷新积分与模型目录；自动签到沿用随机 3 时段与「只补失败」规则。百度搭子可跑 `scripts/import-dumate-desktop.mjs` 从桌面版一键导入 Cookie + 真实设备标识/版本，同时领取 PC 端与网页端每日积分；Meoo 网页 Cookie 可走 `/api/mc/entitlement/init` 每日签到并显示积分。同时修复 DevEco 登录：回调改走主服务 `/callback`（宿主已发布端口 18720），不再因容器未映射 10101/34567+ 而在 Firefox 失败。流式适配器为 OpenAI 兼容 SSE 显式设置 120 秒首片/分片超时并透传 `maxTokens`，修复百度搭子和 Meoo 流式调用报 `sse chunk timeout after undefinedms` 的问题。渠道页左侧入口按原生渠道同样的「已打开 / 已关闭」分组与拼音首字母排序（DevEco 与四个第三方渠道一并归位，计数包含在内）；点击后在右侧主内容区以不透明全屏卡片打开，提供「账号管理 / 可用模型」双 Tab、摘要指标、账号卡片与折叠添加表单，不再使用压暗侧栏的右侧抽屉。
- **验证码辅助**：极验 v4 文字点选识别客户端（`captcha_solver.mjs`）；百智云「点选图形」验证码全自动领取（CDP + 网关视觉模型，`baizhi_auto_claim.mjs`）。
- **渠道人机验证自动通过（2026-12-28）**：豆包渠道返回 `710022004` 且 `extra.decision.type=verify` 时，不再误当普通限流冷却；适配器调用同进程 `/admin/captcha-verify/api/solve`，复用账号 Cookie 在容器 Chromium 中发送消息触发验证码弹窗，截图后由网关视觉模型判断 3x3 匹配图格，真实拖拽并提交通过验证，随后重建请求重发原请求；日志完整记录 `[captcha-verify] 检测到人机验证 → 自动通过 → 验证通过，重发原请求 → 原请求已恢复`（或失败回退）。自动清洗历史 cURL 格式脏 Cookie 并回写凭据；详细说明见 [`codearts2api/patches/2026-12-28-doubao-captcha-verify/`](codearts2api/patches/2026-12-28-doubao-captcha-verify/README.md)。
- **网关联机浏览器登录（2026-12-28）**：容器化部署下，各渠道「浏览器登录」统一由网关在容器内用全新临时 profile 打开官方登录页，右下角「网关联机浏览器」面板实时显示画面并支持点击、输入、按键、导航、滚动与关闭；彻底解决原窗口不可见、本机 Firefox 打开 `127.0.0.1` 回调页失败、已有账号复用旧会话导致无法换号、粘贴回调链接提示「没有凭据」以及 DevEco 专属分支仍 `window.open` 本机地址等问题。WPS 灵犀 / 百度搭子登录后自动读取 HttpOnly Cookie 建号（仍保留手动 Cookie 兜底），Meoo OAuth 回调改走容器内地址；容器启动自动清理陈旧 Xvfb 锁，重启后联机浏览器仍可用。手动「+ 新建账号」与第三方渠道「浏览器登录」均自动进入该流程；详细说明见 [`codearts2api/patches/2026-12-28-remote-browser-login/`](codearts2api/patches/2026-12-28-remote-browser-login/README.md)。
- **豆包工作每日签到（2026-12-29）**：参考 GitHub [`tututashu/doubao-auto-checkin`](https://github.com/tututashu/doubao-auto-checkin) 的发现，豆包工作签到不再依赖所谓的客户端 `biz_params` 签名：先用工作区 `launch / v3/detail` 只读判断是否已签，未签时在容器内启动独立临时 headless Chromium，使用含 `SamanthaDoubao/2.33.3` 的电脑版 UA 打开官方活动页 `https://www.doubao.com/pc/agent-explore`，注入账号 Cookie 后真实点击「立即签到」，确认按钮消失或出现成功文案才记为已领；浏览器进程与临时 profile 自动回收，失败如实返回。详细说明见 [`codearts2api/patches/2026-12-29-doubao-work-checkin/`](codearts2api/patches/2026-12-29-doubao-work-checkin/README.md)。
- **豆包批量/自动签到逐账号补签（2026-12-29）**：豆包 `credits.claimAll` 保留全量账号（**包含停用账号**：停用只代表不参与推理消耗，不代表停止签到，全部渠道同一语义）；自动签到新增 `providerAccountProgress` 逐账号进度，首次全量、第二次与第三次只对当天尚未签到成功的账号传入 `accountIds` 补签，已成功账号直接跳过、不再重复调用；豆包部分失败不在本时段内反复退避重试，等待下一时段只补失败账号；次日自动清空进度重新全量签到。详细说明见 [`codearts2api/patches/2026-12-29-doubao-auto-checkin/`](codearts2api/patches/2026-12-29-doubao-auto-checkin/README.md)。
- **WorkBuddy 成长中心补全并并入每日自动签到（2026-12-29）**：参考 GitHub [`88lin/workbuddy-auto-signin`](https://github.com/88lin/workbuddy-auto-signin)，为国内 WorkBuddy（`buddy`）补齐成长中心成长计划任务之外的猫猫旅行（状态查询、到家领奖、能量开猫猫盲盒、每日派猫猫出行）、活动页任务领奖与补偿积分领取；自动签到对 `buddy` 传入 `runTasks: true`，使成长中心随每日自动签到（含第二、三次失败账号补签）一起执行。仅领取账号已完成或已开放且幂等的奖励，不伪造任务进度；「尚未领养猫猫」「能量不足」等业务提示不计为凭据失效。实测生产 9 个 `buddy` 账号全部通过，2 个账号成功派猫猫出行、1 个开盲盒、1 个领养 Buddy、1 个抽奖。详细说明见 [`codearts2api/patches/2026-12-29-workbuddy-growth-extra/`](codearts2api/patches/2026-12-29-workbuddy-growth-extra/README.md)。

- **WorkBuddy-Daily 额外流水线与上游更新提示（2026-12-29）**：继续参考 GitHub [`L0NE-6/WorkBuddy-Daily`](https://github.com/L0NE-6/WorkBuddy-Daily)（基线 main `f427739` / v69），把活动页任务（星巴克协作 / 记者节福利及 banner 发现活动）从「只领已完成」升级为 `viewed` + 小程序/专家/技能/桌面/App 事件推进度 + 轮询落库 + 回读 `claimed_at` 领奖，遇到 `code=12331`（活动已结束/未开始）直接跳过；补齐 `skill_share`（真实创建技能分享渠道 + 事件上报 + 领奖）与 `Buddy_APP_Click`（体验「发现应用」，修复既有 Buddy 五连 `isFirstPage` 应为布尔 `true`、桌面指纹升级 5.12.3 解决 HTTP 400 / 版本门槛不计数）；新增 `workbuddy.upstreamUpdate` RPC 与渠道页顶部「WorkBuddy 上游有更新」提示（6 小时缓存、失败静默降级）。实测 9 个国内 WorkBuddy 账号 0 失败，符合前置条件的账号已自动领取 `Buddy_APP_Click` +50 积分 +5 能量；国际版 2 个账号当日签到与连登活跃正常。详细说明见 [`codearts2api/patches/2026-12-29-workbuddy-daily-extra/`](codearts2api/patches/2026-12-29-workbuddy-daily-extra/README.md)。

## 目录结构

```
.
├── README.md
├── LICENSE                                # MIT（仅覆盖本仓库自有代码与文档）
├── docs/
│   ├── 01-平台清单与签到规则.md              # 29 个平台模块 / 奖励规则 / 凭据方式 / 能否输出 API
│   ├── 02-架构与部署.md                     # AI Credits Hub + New API 架构、数据流、HTTP API、二次开发
│   ├── 03-特殊平台接入指南.md                # 智谱 ZhipuV4 / MiniMax 设备码 / OfficeAce 华为云 OAuth
│   └── 04-codearts2api-智能签到补丁.md       # codearts2api 部署、补丁安装、时刻表、验证与排障
├── codearts2api/
│   └── patches/
│       ├── 2026-12-24-smart-checkin/        # 智能签到补丁（1~3 时刻 + 补签只补失败）
│       │   ├── patch_auto_checkin.mjs        # 后端补丁脚本（7 处替换，命中数断言）
│       │   ├── patch_web_auto_checkin.mjs    # 前端 bundle 补丁脚本
│       │   └── README.md
│       ├── 2026-12-24-roundrobin-aggregate/  # 调用均衡补丁（渠道内账号轮询 + 直连模型自动临期聚合）
│       │   ├── patch_pool_roundrobin.mjs     # 渠道内 LRU 轮询（account-pool.js / credential-resolver.js）
│       │   ├── patch_direct_aggregate.mjs    # 直连模型 → aggregate/<规范模型> 改写（opt-in env）
│       │   └── README.md
│       ├── 2026-12-25-session-reuse-slots/   # 豆包会话复用 + slots 型渠道账号轮询
│       │   ├── patch_doubao_session_reuse.mjs # 逻辑会话指纹 / 前缀校验 / 账号粘性 / 失败冷却（12-28 更新：全冷却快速失败）
│       │   ├── patch_slots_roundrobin.mjs     # monkeycode/qurwork/baizhi slots 槽位轮换
│       │   └── README.md
│       ├── 2026-12-28-aggregate-resilience/   # 聚合路由容错（429/403 分级冷却、指数退避、全冷却快速失败）
│       │   ├── patch_aggregate_resilience.mjs # 错误分类 / 失败记忆指数退避 / Retry-After 下限
│       │   └── README.md
│       ├── 2026-12-28-extra-channels/        # 第三方渠道（FreeCode/WPS 灵犀/Meoo/百度搭子）+ DevEco 回调修复
│       │   ├── patch_extra_channels.mjs      # server/Dockerfile/Deveco/前端挂载补丁
│       │   ├── files/                        # 新增模块、vendor 协议实现与渠道面板
│       │   ├── scripts/import-dumate-desktop.mjs # 百度搭子桌面版 Cookie/设备标识一键导入
│       │   └── README.md
│       ├── 2026-12-28-doubao-captcha-verify/ # 豆包渠道人机验证自动通过（语义拖拽验证码）
│       │   ├── patch_doubao_captcha_verify.mjs # 源码/服务/Dockerfile 应用补丁
│       │   ├── files/                        # 验证码服务、管理路由与豆包适配器构建期补丁
│       │   └── README.md
│       ├── 2026-12-28-remote-browser-login/  # 网关联机浏览器登录（官方登录页远程操作 + 自动回调/绑号）
│       │   ├── files/src/modules/remote-browser/ # 会话发现、截图、输入、Cookie 读取
│       │   ├── files/web/components/         # 全局联机浏览器悬浮面板
│       │   ├── files/docker/                 # 客户端补丁与容器重启自愈入口脚本
│       │   └── README.md
│       ├── 2026-12-29-doubao-work-checkin/   # 豆包工作每日签到（官方活动页客户端 UA 真实点击）
│       │   ├── files/docker/patches/doubao-work-claim.mjs # 工作区快路径 + CDP 浏览器签到
│       │   ├── files/docker/patch-doubao-provider-claim.mjs # provider-credits 接线补丁
│       │   └── README.md
│       ├── 2026-12-29-doubao-auto-checkin/   # 豆包批量/自动签到逐账号补签
│       │   ├── patch_doubao_auto_checkin.mjs # 停用账号照常签到 + accountIds 补签 + 逐账号进度
│       │   └── README.md
│       ├── 2026-12-29-workbuddy-growth-extra/ # WorkBuddy 成长中心（猫猫旅行/活动领奖/补偿）并入自动签到
│       │   ├── patch_workbuddy_growth.mjs    # buddy-growth 补全 + 自动签到 runTasks:true
│       │   └── README.md
│       └── 2026-12-29-workbuddy-daily-extra/  # WorkBuddy-Daily v69 活动/技能分享/发现应用 + 上游更新提示
│           ├── patch_workbuddy_daily_extra.mjs
│           ├── web/WorkBuddyUpdateNotice.tsx
│           └── README.md
├── deploy/
│   ├── docker-compose.yml                # aihub-new-api(18700) + aihub-hub(18710)
│   ├── .env.example
│   └── init_newapi.py                    # 幂等初始化 New API 管理员
├── hub/                                  # AI Credits Hub 源码
│   ├── server.py platforms.py store.py engine.py newapi.py adapters.py
│   ├── engine/bridge.mjs                 # dsh-checkin-all 桥接（引擎在构建镜像时从 npm 安装）
│   ├── static/                           # index.html app.js style.css
│   ├── Dockerfile
│   └── tests/                            # smoke_test.py / integration_modules.py / special_platforms.py
└── scripts/                              # 调试 / 验证 / 验证码脚本（见 scripts/README.md）
    ├── channel_audit.mjs  gw_chat_test.mjs  rpc_call.mjs
    ├── captcha_solver.mjs
    └── baizhi_captcha_claim.mjs  baizhi_centroid.py  baizhi_auto_claim.mjs
```

## 快速开始 A：部署 codearts2api（主力网关）

> codearts2api 是独立开源项目，本仓库不复制其源码，只提供补丁与部署说明；详细步骤见 [`docs/04-codearts2api-智能签到补丁.md`](docs/04-codearts2api-智能签到补丁.md)。

```bash
# 1) 拉官方镜像
docker pull ghcr.io/zhuweiyou/codearts2api:latest

# 2) 启动（网关端口 18720 -> 容器 8080；数据卷 /data 保存账号与配置）
#    C2A_AUTO_ROUTE_DIRECT_MODELS=1：直连 provider/model 自动走临期聚合跨渠道调度（不设 = 上游原行为）
docker run -d --name codearts2api -p 18720:8080 -v codearts2api-data:/data \
  -e C2A_AUTO_ROUTE_DIRECT_MODELS=1 \
  ghcr.io/zhuweiyou/codearts2api:latest

# 3) 取管理密钥，打开面板
docker exec codearts2api cat /data/admin-key
# 浏览器访问 http://127.0.0.1:18720/admin ，粘贴管理密钥登录
```

- 需要豆包扫码登录 / 网页类渠道签到时，按上游仓库的 `Dockerfile.browser` 构建带 Chromium 的浏览器镜像（`docs/04` 第 1.2 节）。
- 打「智能签到」补丁：`docs/04` 第 2 节（两个 patch 脚本 + `docker cp` 写回 + 重启）。
- 打「调用均衡」补丁（渠道内账号轮询 + 直连模型自动临期聚合）：`docs/04` 第 2.5 节（两个 patch 脚本 + `docker cp` 写回 + 带 `C2A_AUTO_ROUTE_DIRECT_MODELS=1` 重启）。
- 打「会话复用 + slots 轮询」补丁（豆包不批量新建对话、monkeycode/qurwork/baizhi 多账号轮换）：`docs/04` 第 2.6 节。
- 打「聚合路由容错」补丁（429/403 分级冷却、指数退避、豆包全账号冷却快速失败）：`docs/04` 第 2.7 节。
- 打「第三方渠道扩展 + DevEco 回调修复」补丁（FreeCode / WPS 灵犀 / Meoo 秒悟 / 百度搭子）：`docs/04` 第 2.8 节。
- 豆包工作签到（官方活动页客户端 UA 真实点击，替代 `biz_params` 旧流程）：`docs/04` 第 11 节。
- 豆包批量/自动签到逐账号补签（停用过滤 + 第二次、第三次只补当天未成功账号）：`docs/04` 第 12 节。
- WorkBuddy 成长中心补全并并入自动签到（猫猫旅行/派猫猫出行/活动任务领奖/补偿积分）：`docs/04` 第 13 节。
- 写入随机 3 时段时刻表：

  ```bash
  export CODEARTS_ADMIN_KEY=$(docker exec codearts2api cat /data/admin-key)
  node scripts/rpc_call.mjs usage.autoCheckin '{"times":["09:30","14:30","21:00"],"jitterMinutes":120}'
  ```

- 网关入口：`http://127.0.0.1:18720/v1`（Key 在面板获取）；健康检查 `GET /healthz`。

## 快速开始 B：部署 AI Credits Hub + New API

```bash
cd deploy
cp .env.example .env            # 修改 HUB_ADMIN_PASSWORD / NEWAPI_ADMIN_PASSWORD / NEWAPI_SESSION_SECRET
docker compose up -d --build    # 启动 New API(18700) + Hub(18710)
python init_newapi.py           # 仅全新数据卷时执行：初始化 New API 管理员（读 .env）
```

| 服务 | 地址 | 登录 / 说明 |
| --- | --- | --- |
| AI Credits Hub 面板 | http://127.0.0.1:18710 | 用 `.env` 的 `HUB_ADMIN_USER` / `HUB_ADMIN_PASSWORD` |
| New API 控制台 | http://127.0.0.1:18700 | `admin` / `.env` 的 `NEWAPI_ADMIN_PASSWORD` |
| 统一 OpenAI Base URL | http://127.0.0.1:18700/v1 | Key 见 Hub「API 输出」页（主令牌 `aihub-master`） |

5 分钟体验（无需真实平台账号）：打开 Hub →「账号与签到」已有 `demo` 演示账号 → 点「立即签到」（+100 积分）→「一键输出 API」→「API 输出」页自测调用 →「消耗统计」看到本次用量。架构与配置详见 [`docs/02-架构与部署.md`](docs/02-架构与部署.md)。

## 统一 API 调用示例

```bash
curl http://127.0.0.1:18700/v1/chat/completions \
  -H "Authorization: Bearer sk-你的主令牌" \
  -H "Content-Type: application/json" \
  -d '{"model":"demo-credit-model","messages":[{"role":"user","content":"你好"}]}'
```

```python
from openai import OpenAI

client = OpenAI(base_url="http://127.0.0.1:18700/v1", api_key="sk-你的主令牌")
r = client.chat.completions.create(
    model="demo-credit-model",
    messages=[{"role": "user", "content": "你好"}],
)
print(r.choices[0].message.content)
```

任意 OpenAI 兼容客户端（Cherry Studio / ChatBox / Cursor / OpenWebUI / LobeChat …）填上 Base URL 与 Key 即可。普通模型名是 `provider/model`（如 `baizhi/deepseek-v4-flash`），可在 `/v1/models` 里查。

## 配置项速查

**Hub / New API（`deploy/.env`）**

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `HUB_ADMIN_USER` | `admin` | Hub 面板登录用户 |
| `HUB_ADMIN_PASSWORD` | `changeme-hub-password` | Hub 面板密码（首次启动写入 `settings` 表） |
| `NEWAPI_ADMIN_USER` | `admin` | New API 管理员 |
| `NEWAPI_ADMIN_PASSWORD` | `changeme-newapi-password` | New API 管理员密码 |
| `NEWAPI_SESSION_SECRET` | `changeme-session-secret` | New API 会话密钥，请改随机值 |
| `HUB_PUBLIC_URL` | `http://127.0.0.1:18710` | Hub 对外地址 |
| `NEWAPI_PUBLIC_URL` | `http://127.0.0.1:18700` | New API 对外地址 |
| `AUTO_CHECKIN_TIME` | `09:00` | Hub 每日自动签到时刻（北京时间） |

**codearts2api 补丁环境变量**

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `C2A_AUTO_ROUTE_DIRECT_MODELS` | 未设（关） | 设为 `1`：直连 `provider/model` 若属于 ≥2 个可用渠道的规范模型组，自动改写为 `aggregate/<规范模型>` 走临期优先 + 并发分散；不设/`0` = 上游原行为 |
| `C2A_VNC` | 未设 | 设为 `1` 在 5900 端口起 x11vnc 查看内置浏览器登录窗口（仅可信内网） |

**脚本（`scripts/*`，详见 `scripts/README.md`）**

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `CODEARTS_URL` | `http://127.0.0.1:18720` | codearts2api 地址 |
| `CODEARTS_ADMIN_KEY` | — | codearts2api 管理密钥（`/data/admin-key`） |
| `CODEARTS_GATEWAY_KEY` | — | codearts2api 网关 Key |
| `CAPTCHA_SERVICE` | `http://127.0.0.1:7799` | 极验点选识别服务地址 |
| `CDP_URL` | `http://127.0.0.1:9334` | 浏览器 CDP 地址（`baizhi_*.mjs`） |
| `VISION_MODEL` | `baizhi/deepseek-v4-flash-vision-exp` | 百智云验证码识别用的视觉模型 |
| `PYTHON` | `python3` | 运行 `baizhi_centroid.py` 的 Python |

## 脚本工具一览

| 脚本 | 作用 | 示例 |
| --- | --- | --- |
| `scripts/channel_audit.mjs` | 逐渠道体检：余额 → 模型列表 → 签到（`--claim`）→ 真实对话（`--chat`） | `CODEARTS_ADMIN_KEY=... CODEARTS_GATEWAY_KEY=... node scripts/channel_audit.mjs --chat` |
| `scripts/gw_chat_test.mjs` | 通过 `/v1` 网关测试指定模型 | `CODEARTS_GATEWAY_KEY=... node scripts/gw_chat_test.mjs baizhi/deepseek-v4-flash` |
| `scripts/rpc_call.mjs` | 调用 Jet Hub RPC（查看 / 修改自动签到等） | `CODEARTS_ADMIN_KEY=... node scripts/rpc_call.mjs usage.autoCheckin '{}'` |
| `scripts/captcha_solver.mjs` | 极验 v4 文字点选求解客户端 | `node scripts/captcha_solver.mjs status` |
| `scripts/baizhi_auto_claim.mjs` 等 | 百智云每日积分点选验证码全自动领取 | `CODEARTS_GATEWAY_KEY=... node scripts/baizhi_auto_claim.mjs` |

## 每日自动领取怎么工作

- **codearts2api（补丁后）**：`usage.autoCheckin` 配置 `times`（1~3 个 `HH:MM`）+ `jitterMinutes`（≤120）。默认推荐 `["09:30","14:30","21:00"]` + `120`，实际落在 07:30–11:30（主签，全渠道）/ 12:30–16:30（补签）/ 19:00–23:00（补签）；当天已成功的渠道在补签时段直接显示「今日已领，无需补签」且不发上游请求。
- **AI Credits Hub**：后台线程按 `AUTO_CHECKIN_TIME` 每日自动签到 + 按 `auto_sync_min` 同步余额，可在「设置」页改。
- **百智云**（需要图形验证码）：`baizhi_auto_claim.mjs` 成功后写当天标记，同一天再跑直接跳过，适合挂 cron / Windows 计划任务每天跑 1~2 次（可加随机延迟）。

## 边界与免责声明

- 本仓库仅用于**个人账号**的自动化签到与积分管理；各平台签到接口多为非公开接口，随时可能改版失效，奖励规则以平台官方活动页为准。
- 请遵守目标平台的用户协议与当地法律法规，勿用于批量注册、薅羊毛、商业转售或任何侵权用途。
- 仓库不包含也不接受真实账号凭据、Cookie、API Key、数据库、日志或含账号信息的截图；部署时请通过环境变量 / 面板录入并妥善保管自己的密钥。
- 上游 codearts2api / dsh-providers-hub / New API 等项目的版权归各自作者所有，本仓库与它们无隶属关系；补丁与脚本按「原样」提供，不附带任何担保。
- 如需暴露到局域网 / 公网：请先修改默认密码，再加 HTTPS 反向代理与访问控制。

## 致谢

- [codearts2api](https://github.com/zhuweiyou/codearts2api) / [dsh-providers-hub](https://github.com/iJetLi/dsh-providers-hub)：渠道管理与 OpenAI 网关底座
- [dsh-checkin-all](https://github.com/AIcivilization/dsh-checkin-all) 1.5.15（MIT）：14 个平台的签到引擎
- [New API](https://github.com/Calcium-Ion/new-api)：OpenAI 兼容中转站
- 签到规则调研参考：`panxunying/anyrouter-auto-checkin`、`tututashu/doubao-auto-checkin`、`88lin/workbuddy-auto-signin` 等社区项目

## License

[MIT](./LICENSE)（仅覆盖本仓库自有代码与文档；上游项目以其各自许可证为准）