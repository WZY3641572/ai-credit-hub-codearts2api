# 2026-12-28 网关联机浏览器登录（官方登录页远程可见 + 自动回调/绑号）

## 背景与根因

容器化部署下，各渠道「浏览器登录」存在三类断点：

1. **服务端窗口不可见**：上游部分渠道（百智云 / Magicrew / MonkeyCode / Qurwork / Marvis 等）在容器 `Xvfb :99` 上拉起 headful Chromium 等用户登录，但用户桌面看不到这个窗口。
2. **回环回调够不着**：CodeArts / Trae / DevEco / LobsterAI / AutoClaw / AStudio 等渠道的登录地址带 `127.0.0.1:<port>` 回调或本地登录页；用户在 Windows 的 Firefox 完成授权后跳到本机 `127.0.0.1`，而监听端口在容器内，页面显示无法访问；粘贴回调链接时又因缺少 token/code 报「没有凭据」。
3. **已有登录态复用导致换号失败**：本机浏览器已登录一个账号时，再点新建账号打开的弹窗复用旧会话；容器内 `openIncognitoWindow` 申请无痕窗口失败，客户端回退到 `window.open` 并弹确认框，用户看不到/无法换号。
4. **DevEco 专属分支**：客户端对 `deveco` 有独立创建分支，拿到 `loginUrl` 后会直接 `window.open` 并复制到剪贴板，不识别服务端返回的 `remoteBrowser`。
5. **容器重启残留**：Docker/宿主重启后容器 `/tmp/.X99-lock` 与 `/tmp/.X11-unix/X99` 仍在，新 Xvfb 启动报 `Server is already active for display 99`，联机浏览器全部不可用。

## 方案

- **网关联机浏览器服务**（`src/modules/remote-browser/`）：扫描 `/proc` 自动发现服务端所有带 `--remote-debugging-port` 的 Chromium（含上游自启的 `loginViaBrowser` 窗口与网关受管窗口），通过受管理端鉴权的 `/admin/remote-browser/api` 提供会话列表、JPEG 截图、点击、文本输入、按键、导航、滚动、关闭；CDP 只监听 `127.0.0.1`，不恢复 noVNC。
- **`account.create` 自动接管**：`server.ts` 拦截上游返回的 `loginUrl`（含 `127.0.0.1`/`localhost` 回调或嵌套回环参数，以及国内渠道官方授权页），改为在容器内用**全新临时 profile** 的 Chromium 打开，并在响应中标记 `remoteBrowser=true`、`remoteBrowserPort`；`login.poll` 完成或 `account.delete` 时自动回收窗口。
- **客户端补丁** `docker/patch-remote-browser-login.mjs`：
  - 通用分支识别 `res.remoteBrowser`，跳过本机 `window.open`/无痕确认，直接 `startLoginPoll`；
  - DevEco 专属分支同样识别 `created.remoteBrowser`，不再 `window.open`/复制链接；
  - 隐藏浏览器渠道文案统一指向右侧「联机浏览器」面板；
  - AStudio 默认登录方式由 `local` 改为 `web`（本机桌面端导入保留为可选项）。
- **全局悬浮面板**（`web/components/RemoteBrowserDock.tsx`）：右下角 2.5s 轮询会话、1.2s 刷新截图，支持画面坐标点击、地址栏导航、文本框输入、回车/Tab/退格、上下滚、最小化、多窗口切换、关闭窗口。
- **第三方渠道浏览器登录**：WPS 灵犀、百度搭子通过联机浏览器完成登录后每 1.5s 读取 `Network.getAllCookies`（含 HttpOnly），按必需 Cookie 自动构建账号并保存；Meoo 复用 OAuth PKCE，但 `redirectUri` 改为容器内 `http://127.0.0.1:${PORT}/oauth/callback`，回调直接命中容器内服务；手动 Cookie 输入保留为兜底。
- **容器启动自愈**（`docker/entrypoint.sh`）：启动时清理上次残留的 `/tmp/c2a-remote-browser` 与临时 profile；校验 `/tmp/.X99-lock` 中的 PID 是否确为存活 `Xvfb`，否则删掉陈旧锁与 socket 后再启动 Xvfb，保证容器重启后联机浏览器可用。

## 集成点（`server.ts` / 前端 / Dockerfile）

1. `Dockerfile`：在 `pnpm run build` 之前复制并执行 5 步补丁：

```dockerfile
COPY docker/patch-remote-browser-login.mjs ./docker/
RUN node docker/patch-remote-browser-login.mjs \
      "$(ls node_modules/.pnpm/dsh-providers-hub@*/node_modules/dsh-providers-hub/lib/client/jet-hub.js | head -1)" \
  && grep -q 'c2a-remote-browser-login-patch' \
      "$(ls node_modules/.pnpm/dsh-providers-hub@*/node_modules/dsh-providers-hub/lib/client/jet-hub.js | head -1)"
```

2. `server.ts`：
   - 实例化 `RemoteBrowserService` 并提前注入 `extra-channels`；
   - 挂载 `app.use("/admin/remote-browser/api", adminGuard, remoteBrowser.controller.router)`，把 `/admin/remote-browser/api` 加入管理端鉴权前缀；
   - 在 `/api/jet-hub` 转发 `account.create` 后，读取 `result.value.loginUrl`，通过 `shouldOpenInRemoteBrowser(provider, url)` 判断后调用 `remoteBrowser.open(...)`，并回写 `value.remoteBrowser = true` / `value.remoteBrowserPort`；
   - 在 `login.poll` 返回 `done:true` 时 `remoteBrowser.closeByAccount(accountId)`；`account.delete` 成功时同样回收；
   - DevEco 原有公开回调 `app.all("/callback", ...)` 保留。

3. `web/App.tsx`：引入并渲染 `<RemoteBrowserDock />`（放在主内容区、Dock 导航之前）。

4. 第三方渠道额外 API（`extra-channels.controller.ts`）：`POST /admin/extra/api/providers/:id/browser/login/{start,poll,cancel}`，`id` 支持 `lingxi` / `dumate` / `meoo`；旧 `/admin/extra/api/meoo/login/*` 保留兼容。

## 使用

- 渠道页点「+ 新建账号 / 浏览器登录」后，右侧自动出现「网关联机浏览器」面板；
- 在画面里直接点输入框、扫码/手机号/密码登录，或点击按钮完成授权；
- 登录成功后自动回调、创建/绑定账号，窗口自动关闭；等待超过 5 分钟会提示重新发起；
- 面板地址栏可手动访问本地回调/登录页；点「关闭窗口」会中止上游 `loginViaBrowser` 等待并让上游清理占位账号。

## 验证（2026-12-28 本机生产切换 r13）

- 容器重启后 `Xvfb :99` / `x11vnc` 正常存活，联机浏览器可启动；
- DevEco：点击后华为账号登录页在联机浏览器中正常显示（二维码 / 短信 / 密码），容器内 `10101` 回调端口监听中；清理测试占位账号后窗口自动回收；
- Trae / AStudio / AutoClaw / LobsterAI / CodeArts：新建账号均返回 `remoteBrowser=true`，全新 Chromium 登录页正常加载（AStudio 为默认网页登录，含短信/密码/微信扫码；CodeArts/LobsterAI 回环回调地址在容器内）；
- 百智云：上游自启的 `loginViaBrowser` 窗口被自动发现（`source=upstream`），可截图/点击，关闭窗口后上游立即失败并清理占位；
- WPS 灵犀 / 百度搭子：联机浏览器页面加载、登录弹层可操作、模拟 Cookie 会被自动识别并触发账号校验（无效 Cookie 返回明确的校验失败提示）；Meoo 跳转阿里云 SSO 登录页；
- 修改后的前端构建通过，客户端补丁在镜像内产物中确认存在。

## 凭据与风险提示

- 所有 Cookie/Token 只保存在生产卷 `/data` 与容器内临时 Chromium profile 中；仓库不包含任何真实账号或凭据。
- 登录窗口使用独立临时 profile，不复用用户本机浏览器会话，也不会影响本机已登录账号；`login.poll` 完成/删除账号/取消登录会回收窗口。
- 百度搭子按最小 Cookie 允许名单（`BDUSS*` / `STOKEN` / `BAIDUID*` / `bce-sessionid` / `bce-long-term-sessionid` 等）保存，已用现网 Cookie 验证可过 `/api/dumate/user/info` 鉴权；WPS 灵犀只保存 `wps_sid` / `kso_sid` / `uid`。