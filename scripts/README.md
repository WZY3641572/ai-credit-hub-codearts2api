# scripts · 调试 / 验证 / 验证码自动化脚本

全部脚本都通过环境变量读取地址与密钥，**仓库内没有任何硬编码凭据**。需要 Node.js 22+（自带 `fetch` / `WebSocket`）。

## 环境变量

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `CODEARTS_URL` | `http://127.0.0.1:18720` | codearts2api 地址 |
| `CODEARTS_ADMIN_KEY` | — | codearts2api 管理密钥（`docker exec codearts2api cat /data/admin-key`） |
| `CODEARTS_GATEWAY_KEY` | — | codearts2api 网关 Key（面板「渠道管理 → 网关」/「调用方」页） |
| `CAPTCHA_SERVICE` | `http://127.0.0.1:7799` | 极验点选验证码识别服务地址 |
| `CAPTCHA_TIMEOUT_MS` | `60000` | 识别服务超时 |
| `CDP_URL` | `http://127.0.0.1:9334` | 浏览器 CDP 地址（`baizhi_*.mjs` 用） |
| `VISION_MODEL` | `baizhi/deepseek-v4-flash-vision-exp` | `baizhi_auto_claim.mjs` 调用的视觉模型 |
| `PYTHON` | `python3` | 运行 `baizhi_centroid.py` 的 Python（需 `Pillow` + `numpy`） |
| `AUDIT_OUT` | 系统临时目录 `channel_audit_result.json` | `channel_audit.mjs` 结果文件 |

## channel_audit.mjs · 逐渠道体检

依次执行：余额（`credits.balances`）→ 模型列表（`model.list`）→ 签到（`credits.claimAll`，仅 `--claim`）→ 通过 `/v1/chat/completions` 发一条真实对话（仅 `--chat`，用指定模型）。

```bash
export CODEARTS_ADMIN_KEY=...
export CODEARTS_GATEWAY_KEY=...

# 只读：余额 + 模型列表（默认 10 个常见渠道）
node channel_audit.mjs

# 只读 + 真实对话；指定渠道与模型
node channel_audit.mjs --chat --model=doubao=doubao-seed-1-6-flash doubao baizhi

# 加签到（会真实调用各渠道领取接口）
node channel_audit.mjs --claim --chat
```

- 不改任何路由 / 模型开关 / 容器配置，只调用读取与测试接口（`--claim` 会触发签到领取）。
- 每个渠道会自动挑选一个可用的便宜模型（优先含 `flash|mini|lite|free|basic`），也可 `--model=provider=model` 覆盖。

## gw_chat_test.mjs · 网关单模型测试

```bash
CODEARTS_GATEWAY_KEY=... node gw_chat_test.mjs baizhi/deepseek-v4-flash trae/xxx
```

打印 `模型 -> HTTP 状态 + 耗时 + 回复片段`，用于确认「网关 `/v1` → 渠道 → 上游」全链路可用。

## rpc_call.mjs · Jet Hub RPC 调试

```bash
CODEARTS_ADMIN_KEY=... node rpc_call.mjs usage.autoCheckin '{}'
CODEARTS_ADMIN_KEY=... node rpc_call.mjs usage.autoCheckin '{"times":["09:30","14:30","21:00"],"jitterMinutes":120}'
CODEARTS_ADMIN_KEY=... node rpc_call.mjs credits.balances '{"provider":"doubao"}'
CODEARTS_ADMIN_KEY=... node rpc_call.mjs credits.claimAll '{"provider":"trae"}'
CODEARTS_ADMIN_KEY=... node rpc_call.mjs aggregate.setOrderMode '{"mode":"expiry"}'
```

输出截断为 3000 字符以方便终端查看。RPC 入口：`POST <CODEARTS_URL>/api/jet-hub`。

## captcha_solver.mjs · 极验 v4 文字点选求解客户端

对接一个常驻的识别服务（默认 `http://127.0.0.1:7799`），协议：

| 接口 | 请求 | 返回 |
| --- | --- | --- |
| `GET /health` | — | `{status:'ok', model_loaded:true}` |
| `POST /solve2` | `{bg:<base64>, ques:[<base64>...]}` | 增强 OCR（`type=word`，推荐）：`points + bg_chars + targets` |
| `POST /solve` | `{bg, ques, type:'word'\|'icon'\|'phrase'}` | 形状匹配通用入口 |

```bash
node captcha_solver.mjs status
node captcha_solver.mjs solve2 bg.png --ques=a.png,b.png,c.png
node captcha_solver.mjs solve bg.png --ques=a.png,b.png --type=word --endpoint=solve
```

> 该服务针对「背景大字图 + 3~4 张单字提示图」的点选验证码；**百智云的「词义 → 九宫格图标」验证码不适用**，见下面的 baizhi 脚本。

## 百智云（baizhi）点选验证码全自动领取

链路由三个脚本组成（可单独用，也可用 `baizhi_auto_claim.mjs` 一键跑）：

| 脚本 | 作用 |
| --- | --- |
| `baizhi_captcha_claim.mjs` | 通过浏览器 CDP：`open` 打开钱包页并点「每日领积分 +100」→ 存下 `thumb`（提示图）与 `master`（九宫格主图）；`answer "<4个点>"` 按主图原始像素坐标依次点 4 下并点「确认领取」；`close` 关标签 |
| `baizhi_centroid.py` | 给定九宫格编号（如 `7,1,6,9`），计算每个格子里图标前景的质心坐标（比格中心更准） |
| `baizhi_auto_claim.mjs` | 全自动闭环：`open` → 用网关视觉模型读两张图得出 4 个九宫格编号 → 质心 → `answer` → 校验「领取成功」；失败自动换一张重试（默认 2 轮）；成功后写当天标记 `baizhi_claim_success.json`，同一天再跑直接跳过 |

前置：浏览器以 `--remote-debugging-port=9334` 启动并已登录 baizhi.cloud；`CODEARTS_GATEWAY_KEY` 对应的网关可用（该模型需支持图片输入）；Python 环境装好 `Pillow`、`numpy`。

```bash
node baizhi_auto_claim.mjs            # 全自动领一次
node baizhi_auto_claim.mjs --keep-open # 领完不关标签页
node baizhi_captcha_claim.mjs open     # 只打开弹窗并打印图片路径（人工/助手看图）
node baizhi_captcha_claim.mjs answer "[[66,240],[38,45],[257,140],[252,251]]"
node baizhi_captcha_claim.mjs close
```

定时执行（示例）：

- Linux cron：`30 8 * * * cd /path/to/repo/scripts && CODEARTS_GATEWAY_KEY=... node baizhi_auto_claim.mjs >> /tmp/baizhi_claim.log 2>&1`
- Windows：任务计划程序 → 新建任务 → 操作「启动程序」`node.exe`，参数 `baizhi_auto_claim.mjs`，起始于脚本目录，并在任务里设置环境变量 `CODEARTS_GATEWAY_KEY`；触发器可加「随机延迟」让每天时间不固定。

> 同一天成功后再跑会直接 `exit 0`，所以可以放心在上午、晚上各挂一次（「补签只补失败」）。

> **小视口适配（2026-12-24 修复）**：窗口较矮（例如 948×558 的内置浏览器视图）时，验证码弹窗会超出视口，底部「重新点选 / 确认领取」按钮栏压在主图下排——点选落到底部栏上不计数（页面停在「已点选 3/4」、确认按钮 disabled）。`baizhi_captcha_claim.mjs` 的 `open` / `answer` 现在会先用 CDP `Emulation.setDeviceMetricsOverride` 把渲染视口临时放大到 1280×960（不改真实窗口大小，命令结束清除），并按「已点选 n/4」逐点校验计数、未计数时同点重试一次；仍失败则放弃本轮由 `baizhi_auto_claim.mjs` 换图重试。