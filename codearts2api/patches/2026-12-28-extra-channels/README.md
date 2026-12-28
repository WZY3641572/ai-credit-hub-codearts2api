# 2026-12-28 第三方渠道接入（FreeCode / WPS 灵犀 / Meoo 秒悟 / 百度搭子）+ DevEco 浏览器登录修复

## 内容

- `files/src/modules/extra-channels/`：四个渠道的账号、余额/积分、一键领取、对话流与管理 API。
  - 通用 OpenAI 兼容 SSE 适配器（`extra-channels-llm-adapter.ts`）调用 `consumeOpenAiSse` 时显式传入 `firstTokenTimeoutMs: 120000`、`chunkTimeoutMs: 120000` 并透传 `maxTokens`，修复百度搭子 / Meoo 等流式输出在首片之后报 `sse chunk timeout after undefinedms` 的问题。
  - `lingxi`：复用开源 `dsh-plugin-lingxi` 的 HTTP 对话协议（`vendor/lingxi/lingxi-http.js`），14 个模型，Cookie 只需 `kso_sid` / `wps_sid` / `uid`；成长计划每日登录奖励走 `POST /api/public/v1/growth_plan/tasks/daily_check_in/claim`，不把 `incomplete` 任务当可领取。
  - `dumate`：网页 Cookie（`BDUSS`）→ gateway token → OpenAI 流式对话；额度来自 `quota_overview`；每日签到同时覆盖**网页端**（`loginBonus`，+200）与**PC 端**（`console.bce.baidu.com/api/dumate/points/loginBonus`，+300）。PC 端签到需要真实桌面端设备标识与版本：`scripts/import-dumate-desktop.mjs` 会从本机 DuMate 客户端目录（`%APPDATA%/qianfan-desktop-app`）读取 `auth.json` + `.cookie-key`（AES-256-GCM 解密）、`device_id.json` 与 `app.json`，自动提交 Cookie + `deviceId` + `clientVersion`（不打印任何敏感值）。
  - `meoo`：支持三种绑定方式：
    1. **网页 Cookie（推荐签到用）**：粘贴 `meoo.com` 网页 Cookie（含 `login_oneday_ticket` / `oneday_sid` 等），每日签到走 `GET https://meoo.com/api/mc/entitlement/init`（幂等），积分走 `GET /api/mc/entitlement/get`，并只读解析项目中的 `MEOO_PROJECT_API_KEY` 尝试接入模型网关；
    2. **浏览器 OAuth（PKCE）**：面板「浏览器授权登录」→ 跳转 Meoo 授权页 → 回调主服务公开路由 `GET /oauth/callback` → token 换票并读取控制面账号；若账号下项目已冻结或云服务实例配额已满，会明确返回错误，不影响网页 Cookie 通道的签到/积分；
    3. **API Key / 项目服务 AK**：`meoo_ak_…` 控制面 Key 或 `meoo_project_service_v1.…` 项目服务 AK。
    网页 Cookie 绑定后即使模型网关暂时不可用（项目冻结/未开通 AI 服务）也会保留账号并显示可用积分与原因；不会自动删除或修改远端项目。
  - `freecode`：设备流 OAuth + DPoP（复用开源 `freecode2api` 的 `constants/dpop/deviceflow/identity`），浏览器提交设备码即可登录；Anthropic Messages 流式转 DSH 块。
- `files/web/`：第三方渠道的左侧入口与完整详情页（`ExtraChannels.tsx` + `ExtraChannels.module.less` + `api/extra-channels.ts`）。

  - **左侧入口与原生渠道一致**：按启停状态归入「已打开 / 已关闭」两组，计数包含第三方渠道与 DevEco；分组内用上游同款「拼音首字母桶 → 完整名称 → 地区排序 → ID」规则交错排序（如 百度搭子排在 AutoClaw 与 百智云之间，WPS 灵犀排在 WorkBuddy 与 ZCode 之间），不再把第三方渠道堆在「已关闭」标题下面。
  - **详情页与原生渠道一致**：点击后在右侧主内容区打开不透明页面（不压暗侧栏、不遮挡顶部积分条，尺寸与原生 `.dim-jh-panel` 对齐），并隐藏原生主面板与原生选中高亮；支持「账号管理 / 可用模型」双 Tab、摘要指标（账号可用数 / 积分 / 今日签到）、账号卡片（积分、近期临期、刷新时间、签到状态）、添加账号折叠表单、渠道启用开关、模型搜索与 `provider/model` 复制展示。
  - 点击左侧任意原生渠道行会自动关闭第三方详情并恢复原生选中状态；渠道停用或全部账号停用时会实时移入「已关闭」分组。
  - 交互保留：凭据添加、Meoo 浏览器 OAuth + 网页 Cookie / API Key 双入口、FreeCode 设备码登录、单账号/本渠道一键领取、刷新积分、启停、删除与模型列表。
- `scripts/import-dumate-desktop.mjs`：百度搭子桌面版凭据一键导入脚本，同时支持 `--url`、`--label`、`--admin-key` / `--admin-key-file` / 环境变量 `CODEARTS2API_ADMIN_KEY`。
- `patch_extra_channels.mjs`：在 `codearts2api-friend` 源码根目录应用补丁（复制新增源码/脚本 + 插入 `server.ts` 注册、`/admin/extra/api` 路由、`/callback` 与 `/oauth/callback`、Dockerfile vendor 复制与 `DEVECO_PUBLIC_CALLBACK_PORT=18720`、DevEco `httpCallback` 与 rail 排序配合、前端挂载）。
- **2026-12-28 补充：网关联机浏览器登录（随 `2026-12-28-remote-browser-login` 补丁）**：WPS 灵犀、百度搭子新增 `/admin/extra/api/providers/:id/browser/login/{start,poll,cancel}`，在容器内用全新 profile 打开官方登录页，登录后自动读取 `Network.getAllCookies`（含 HttpOnly）并按必需 Cookie 自动建号；Meoo 复用 OAuth PKCE 登录，`redirectUri` 改为容器内 `http://127.0.0.1:${PORT}/oauth/callback`；三个渠道均保留手动 Cookie / API Key 兜底。前端「浏览器登录」推荐区改为调用后端启动/轮询接口并提示在右下角「网关联机浏览器」面板操作。相关实现与容器 Xvfb 启动自愈见 [`2026-12-28-remote-browser-login/`](../2026-12-28-remote-browser-login/README.md)。

## 使用

```bash
node patch_extra_channels.mjs <codearts2api-friend 根目录>
cd <codearts2api-friend 根目录>
docker build -t codearts2api:friend-merged-r9 .
```

生产的启动参数需保留原端口/卷/环境变量（`DEVECO_PUBLIC_CALLBACK_PORT=18720`）。百度搭子桌面版导入：

```bash
node scripts/import-dumate-desktop.mjs --url http://127.0.0.1:18720 --label "百度搭子桌面版"
```

脚本默认从 `%APPDATA%/qianfan-desktop-app` 读取桌面版登录态，Admin Key 默认用 `docker exec codearts2api cat /data/admin-key`，也可用 `--admin-key-file` 或环境变量传入，不会输出 Cookie/Key。

## 自动签到

- 新增渠道写自己的 `/data/extra-channels.json`，不改上游账号池。服务内定时器读取 `/data/jet-hub/auto-checkin.json` 的 `times`（默认 `09:30/14:30/21:00`）与 `jitterMinutes`，按 `日期+时段` 确定性随机抖动到期后才执行；当日成功/已领即记录 `providerSlots` 水位线，下午/晚上只补失败渠道；成功后追加 `/data/jet-hub/checkin-log.jsonl`。
- 有签到接口的渠道：WPS 灵犀、百度搭子（PC 端 + 网页端双端分别判断，单端失败不拖累另一端）、Meoo 秒悟（仅网页 Cookie 账号；API Key/OAuth 账号无网页 Cookie 时返回“未保存网页 Cookie”，不报错）。FreeCode 无每日签到接口。
- 同一账号当天已领时接口幂等返回 `already: true`，不会重复领取报错。

## Meoo 秒悟说明

- 网页签到/积分与模型网关是两条独立链路：网页 Cookie 可正常领取每日登录积分并显示余额；模型调用需要账号下存在**未冻结且已开通 AI 服务**的项目，并由该项目提供 `MEOO_PROJECT_API_KEY`（`meoo_project_service_v1.…`）。
- 若账号项目处于 `frozen`（Free 套餐到期）或云服务实例配额已满，模型网关会返回 `403 SERVICE_AK_PROJECT_NOT_FOUND` / `SERVICE_NOT_ENABLED`，且新建项目无法创建云服务实例；此时需要用户在 Meoo 控制台自行处理项目（续费/解冻或释放旧项目），本项目不会擅自删除用户项目。

## DevEco 登录修复

旧实现把回调服务器绑在容器内 `10101/34567-34570`，生产容器没有映射这些端口，浏览器（包括 Firefox）完成授权后跳 `http://localhost:<port>/callback` 无法到达容器，登录一直停在 `waiting`。新实现优先令 `port=DEVECO_PUBLIC_CALLBACK_PORT`（18720，即宿主已发布的网关端口），由主服务 `GET/POST /callback` 承接；`code` 不是本次登录时返回等待页而不是 `code_mismatch` 失败。旧端口回退保留。

## 凭据与风险提示

- 账号凭据只保存在生产卷 `/data/extra-channels.json`（0600），接口只返回脱敏摘要，日志与仓库不含 Cookie/Token/设备标识。
- WPS 灵犀是第三方 HTTP 直连，存在被金山风控/封号风险，建议仅小号或低频使用。
- Meoo / 百度搭子 / FreeCode 需要在各自登录页完成登录或在面板粘贴对应凭据后才会有真实账号；未登录时不会伪造账号。
- 桌面版导入脚本只在本机读取客户端目录并直连本机网关，不会把 Cookie 发送到第三方；运行环境需已安装 Node.js 18+ 与 Docker（或显式传入 Admin Key/URL）。