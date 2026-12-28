# 2026-12-28 第三方渠道接入（FreeCode / WPS 灵犀 / Meoo 秒悟 / 百度搭子）+ DevEco 浏览器登录修复

## 内容

- `files/src/modules/extra-channels/`：四个渠道的账号、余额/积分、一键领取、对话流与管理 API。
  - `lingxi`：复用开源 `dsh-plugin-lingxi` 的 HTTP 对话协议（`vendor/lingxi/lingxi-http.js`），14 个模型，Cookie 只需 `kso_sid` / `wps_sid` / `uid`；成长计划每日登录奖励走 `POST /api/public/v1/growth_plan/tasks/daily_check_in/claim`，不把 `incomplete` 任务当可领取。
  - `dumate`：Cookie（`BDUSS`）→ gateway token → OpenAI 流式对话；额度来自 `quota_overview`；每日签到 `loginBonus` / `loginBonusInfo`。
  - `meoo`：支持粘贴 `meoo_ak_…` 控制面 Key（自动取项目、读取/开通云环境并换成 `meoo_project_service_v1.…` 项目服务 AK）或直接粘贴项目服务 AK；积分来自 `/open/v1/cli-compat/account/points`；模型目录来自 Meoo 官方兼容网关。
  - `freecode`：设备流 OAuth + DPoP（复用开源 `freecode2api` 的 `constants/dpop/deviceflow/identity`），浏览器提交设备码即可登录；Anthropic Messages 流式转 DSH 块。
- `files/web/`：渠道页 rail 注入 4 个渠道行 + 覆盖式管理面板（添加凭据、启停、刷新积分、单账号/本渠道一键领取、模型列表）。
- `patch_extra_channels.mjs`：在 `codearts2api-friend` 源码根目录应用补丁（复制新文件 + 插入 `server.ts` 注册、`/admin/extra/api` 路由、`/callback`、Dockerfile vendor 复制与 `DEVECO_PUBLIC_CALLBACK_PORT=18720`、DeEco `httpCallback`、前端挂载）。

## 使用

```bash
node patch_extra_channels.mjs <codearts2api-friend 根目录>
cd <codearts2api-friend 根目录>
docker build -t codearts2api:friend-merged-r6 .
```

生产的启动参数需保留原端口/卷/环境变量，并新增 `-e DEVECO_PUBLIC_CALLBACK_PORT=18720`。

## 自动签到

新增渠道写自己的 `/data/extra-channels.json`，不改上游账号池。服务内定时器读取 `/data/jet-hub/auto-checkin.json` 的 `times`（默认 `09:30/14:30/21:00`）与 `jitterMinutes`，按 `日期+时段` 确定性随机抖动到期后才执行；每日登录/已领成功即记录 `providerSlots` 水位线，下午/晚上只补失败渠道；成功后追加 `/data/jet-hub/checkin-log.jsonl`。目前有签到接口的是 WPS 灵犀与百度搭子；Meoo 与 FreeCode 仅显示“暂无每日签到接口”。

## DevEco 登录修复

旧实现把回调服务器绑在容器内 `10101/34567-34570`，生产容器没有映射这些端口，浏览器（包括 Firefox）完成授权后跳 `http://localhost:<port>/callback` 无法到达容器，登录一直停在 `waiting`。新实现优先令 `port=DEVECO_PUBLIC_CALLBACK_PORT`（18720，即宿主已发布的网关端口），由主服务 `GET/POST /callback` 承接；`code` 不是本次登录时返回等待页而不是 `code_mismatch` 失败。旧端口回退保留。

## 凭据与风险提示

- 账号凭据只保存在生产卷 `/data/extra-channels.json`（0600），接口只返回脱敏摘要，日志与仓库不含 Cookie/Token。
- WPS 灵犀是第三方 HTTP 直连，存在被金山风控/封号风险，建议仅小号或低频使用。
- Meoo / 百度搭子 / FreeCode 需要在各自登录页完成登录或在面板粘贴对应凭据后才会有真实账号；未登录时不会伪造账号。