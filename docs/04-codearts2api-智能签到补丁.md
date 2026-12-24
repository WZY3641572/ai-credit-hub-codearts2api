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

## 7. 排障速查

| 现象 | 处理 |
| --- | --- |
| 打补丁脚本报「期望匹配 1 次，实际 0 次」 | 上游 `dsh-providers-hub` 版本变了；按新文件调整补丁脚本，不要跳过断言 |
| 重启后 `/healthz` 10 秒内 502 | 正常，容器启动初始化需要 6~15 秒，稍等再试 |
| 面板还是旧的 2 时刻界面 | 浏览器缓存了旧 bundle，Ctrl+F5 强制刷新 |
| 自动签到不触发 | `node scripts/rpc_call.mjs usage.autoCheckin '{}'` 看 `enabled`、`times`、`nextRunAt`、`lastResult` |
| 某渠道一直失败 | 用 `channel_audit.mjs --claim` 单独看该渠道 `claim` 返回的 message；签到失败可能只是「今日已领」 |
| `baizhi` 一直 429 | 自动签到里已跳过 baizhi，若手动连续重试也会触发 8 小时限流，等限流解除后再跑 `baizhi_auto_claim.mjs` |