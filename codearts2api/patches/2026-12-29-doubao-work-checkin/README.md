# 2026-12-29 豆包「工作」每日签到（官方活动页真实点击）

## 背景与根因

豆包渠道旧签到实现走工作区 HTTP 接口（`aid=1044603` 的 `launch` + `v3/detail`）判断活动，再用 `item/reward/claim` 纯 HTTP 提交。实际测试中，未签到账号的提交会返回 `710010702` / `biz_error.code=3`，旧实现据此判断「必须使用官方桌面客户端生成的签名 `biz_params`」，于是直接报失败。

GitHub 社区项目 [`tututashu/doubao-auto-checkin`](https://github.com/tututashu/doubao-auto-checkin) 的做法给出了真正原因：豆包活动页只校验 `navigator.userAgent` 是否包含 `/SamanthaDoubao/` 子串；使用电脑版同款 UA 打开 `https://www.doubao.com/pc/agent-explore`，页面会正常渲染「每日签到 → 立即签到」，真实点击即可走官方前端自己的请求完成签到，不需要客户端 SDK 的 `biz_params`。

## 方案

新增/重写 `docker/patches/doubao-work-claim.mjs`，由 `docker/patch-doubao-provider-claim.mjs` 接入上游 `provider-credits.js` 的 `doubao.claim`：

1. **只读快路径**：仍先用工作区 `launch` / `v3/detail` 判断 `daily_signin.checked_in_today`，已签直接返回 `already-claimed`，不启动浏览器。
2. **官方活动页签到**：未签时在容器内启动独立临时 headless Chromium（全新 `--user-data-dir`、随机 CDP 端口），使用电脑版 UA：
   `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/147.0.0.0 Safari/537.36 SamanthaDoubao/2.33.3`
3. **Cookie 注入与兼容**：通过 CDP `Network.setCookies` 注入该账号 Cookie 到 `.doubao.com`；对历史粘贴产生的 `%^7C` 之类 `%^` 转义污染在内存中还原为 `%7C` 后再注入（不回写原始凭据）。
4. **幂等与真实点击**：优先定位 `[data-reward-code="daily_signin"] button`，找不到再回退按「立即签到 / 立即领取 / 签到领额度」文案查找；按钮不存在且二次确认仍不存在则返回 `already-claimed`；存在时通过 CDP 派发真实鼠标事件点击，并轮询按钮消失或出现「签到成功 / 已签到 / 领取成功 / 明日再来 / 今日已领」后才返回 `claimed`。
5. **失败如实返回**：找不到 Chromium、页面仍提示「仅支持在豆包电脑版」、登录态失效、点击后超时未确认成功等都会返回失败原因，不伪造成功。
6. **资源回收**：结束时关闭 CDP、杀掉临时 Chromium 进程组并清理临时 profile，不在磁盘保留 Cookie。

## 接线与构建

- `Dockerfile` 已执行 `COPY --from=build /app/docker/patches ./patches`，并在依赖安装阶段执行 `node docker/patch-doubao-provider-claim.mjs "$(ls node_modules/.pnpm/dsh-providers-hub@*/node_modules/dsh-providers-hub/lib/provider-credits.js | head -1)"`，把 `doubao.claim` 指向 `/app/patches/doubao-work-claim.mjs`。
- 运行环境需为带 Chromium 的浏览器镜像，保留 `DSH_DOUBAO_BROWSER_PATH=/usr/bin/chromium`（或 `/usr/bin/chromium-browser` / `/usr/bin/google-chrome`），Node 24（使用内置 `WebSocket` + `fetch`）。
- 补丁文件放置位置：
  - `files/docker/patches/doubao-work-claim.mjs` → 源码根目录 `docker/patches/doubao-work-claim.mjs`
  - `files/docker/patch-doubao-provider-claim.mjs` → 源码根目录 `docker/patch-doubao-provider-claim.mjs`

## 验证（2026-12-29）

- 镜像内模块加载导出：`claimDoubaoWork`、`claimViaBrowser`。
- 未签到账号通过活动页实测：页面由「累计获得额度 0 点」变为「签到成功 / 累计 200 点」，刷新平台余额新增当日 200 额度。
- 已签到账号走 r14 平台 `credits.claimAll { provider: "doubao" }` 返回 `already-claimed`（快路径，不启动浏览器），`/data/jet-hub/checkin-log.jsonl` 写入成功日志；`/healthz=200`。
- 其他账号不受本补丁逻辑强制影响（仅按平台既有签到调度参与）；本补丁按账号已有 Cookie 执行，需确保账号凭据已导入平台且未过期。