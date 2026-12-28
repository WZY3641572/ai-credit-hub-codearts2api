/**
 * 网关联机浏览器登录修复（2026-12-28）：
 *
 * 1. 服务端 account.create 若返回 `remoteBrowser: true`，说明官方登录页已经在容器内的
 *    联机浏览器里打开（用户可在管理端右侧面板直接操作），客户端不再尝试 window.open，
 *    直接进入 login.poll。
 * 2. 服务端自带「隐藏 Chromium 窗口」的渠道（Magicrew / MonkeyCode / Baizhi / Qurwork /
 *    Marvis）：提示文案改为引导到右侧「联机浏览器」面板。
 * 3. AStudio 默认登录方式改为浏览器网页登录（容器里无法读取 Windows 本机桌面端会话），
 *    本机桌面端导入选项仍保留供用户手动选择。
 *
 * 用法：node patch-remote-browser-login.mjs <jet-hub.js>
 * 幂等；上游修复后可移除。
 */
import fs from "node:fs"

const file = process.argv[2]
if (!file) {
  console.error("usage: node patch-remote-browser-login.mjs <jet-hub.js>")
  process.exit(1)
}
let s = fs.readFileSync(file, "utf8")

const MARK = "c2a-remote-browser-login-patch"
if (s.includes(MARK)) {
  console.log("[patch-remote-browser-login] already patched, skip")
  process.exit(0)
}

function replaceOnce(label, anchor, replacement) {
  if (!s.includes(anchor)) {
    console.error(`[patch-remote-browser-login] 锚点未匹配（${label}）— 上游结构可能已变`)
    process.exit(1)
  }
  s = s.replace(anchor, replacement)
}

// ① remoteBrowser 成功返回时跳过本机弹窗，直接轮询；右侧联机浏览器面板负责展示。
replaceOnce(
  "remoteBrowser 分支",
  `      if (res.reused) {
        setLoginUrlForManual(null);
        setLoginManualMode(false);
        await loadAccounts();
        setProbeNotice({ tone: "ok", text: "已复用本机已有的账号凭据，未新建账号。", details: [] });
        return;
      }`,
  `      if (res.reused) {
        setLoginUrlForManual(null);
        setLoginManualMode(false);
        await loadAccounts();
        setProbeNotice({ tone: "ok", text: "已复用本机已有的账号凭据，未新建账号。", details: [] });
        return;
      }
      // ${MARK}：官方登录页已在网关联机浏览器中打开（无头/容器/回环回调场景）。
      if (res.remoteBrowser === true) {
        setLoginUrlForManual(null);
        setLoginManualMode(false);
        setProbeNotice({
          tone: "ok",
          text: "已在网关联机浏览器打开官方登录页，请在右侧「联机浏览器」窗口完成登录（扫码/手机号/换号均可）。",
          details: []
        });
        startLoginPoll({ accountId, provider });
        return;
      }`,
)

// ①-B DevEco 专属分支：上游此分支会拿 loginUrl 在本机 window.open，必须同样改为
// 直接轮询，登录全程在网关联机浏览器里完成（容器内 10101 回调端口才能收到回调）。
replaceOnce(
  "DevEco remoteBrowser 分支",
  `        const manualUrl = created && typeof created.loginUrl === "string" ? created.loginUrl : "";
        const manualMode = !loginAutoOpenEnabled() && manualUrl.length > 0;`,
  `        // ${MARK}：官方登录页已在网关联机浏览器中打开（容器内 10101 回调）。
        if (created && created.remoteBrowser === true) {
          setLoginUrlForManual(null);
          setLoginManualMode(false);
          setProbeNotice({
            tone: "ok",
            text: "已在网关联机浏览器打开华为账号登录页，请在右侧「联机浏览器」窗口完成登录（扫码/手机号/密码均可），登录成功后会自动创建账号。",
            details: []
          });
          startLoginPoll({ accountId: accountId2, provider: "deveco" });
          return;
        }
        const manualUrl = created && typeof created.loginUrl === "string" ? created.loginUrl : "";
        const manualMode = !loginAutoOpenEnabled() && manualUrl.length > 0;`,
)

// ② 隐藏浏览器登录渠道的提示文案统一引导到右侧面板。
const noticePairs = [
  [
    "浏览器窗口已打开，请在窗口里完成登录（完成后会自动建号并拉取额度）。",
    "联机浏览器已打开，请在右侧「联机浏览器」窗口完成登录（完成后会自动建号并拉取额度）。",
  ],
  [
    "浏览器窗口已打开，请在窗口里完成登录（完成后会自动读取登录态）。",
    "联机浏览器已打开，请在右侧「联机浏览器」窗口完成登录（完成后会自动读取登录态）。",
  ],
  [
    "浏览器窗口已打开，请在窗口里完成授权（完成后会自动建号并拉取额度）。",
    "联机浏览器已打开，请在右侧「联机浏览器」窗口完成授权（完成后会自动建号并拉取额度）。",
  ],
  [
    "浏览器窗口已打开，请在窗口里登录百智云；登录完成后会自动建号，并同时拿到 API Key 与积分。",
    "联机浏览器已打开，请在右侧「联机浏览器」窗口登录百智云；登录完成后会自动建号，并同时拿到 API Key 与积分。",
  ],
  [
    "浏览器窗口已打开，请在窗口里登录百智云控制台（baizhi.cloud）；登录完成后卡片上的积分会自动出现。",
    "联机浏览器已打开，请在右侧「联机浏览器」窗口登录百智云控制台（baizhi.cloud）；登录完成后卡片上的积分会自动出现。",
  ],
]
for (const [from, to] of noticePairs) {
  s = s.split(from).join(to)
}
// 其余零星提示统一替换（Qurwork 等）。
s = s.split("浏览器窗口已打开，请在窗口里").join("联机浏览器已打开，请在右侧「联机浏览器」窗口里")

// ③ AStudio 默认走网页登录；容器部署读不到 Windows 桌面端会话。
replaceOnce(
  "AStudio 默认登录方式",
  `const [astudioLoginMethod, setAstudioLoginMethod] = React14.useState("local");`,
  `// ${MARK}：容器/远程部署默认走官方网页登录（手机短信/账号密码/微信扫码），
  // 本机桌面端导入仍保留为可选项。
  const [astudioLoginMethod, setAstudioLoginMethod] = React14.useState("web");`,
)

fs.writeFileSync(file, s)

// 双重校验：标记 + 关键分支存在。
const after = fs.readFileSync(file, "utf8")
if (!after.includes(MARK) || !after.includes("res.remoteBrowser === true") || !after.includes("华为账号登录页")) {
  console.error("[patch-remote-browser-login] 写入校验失败")
  process.exit(1)
}
if (after.includes(`astudioLoginMethod ?? "local"`)) {
  s = after.replace(`astudioLoginMethod ?? "local"`, `astudioLoginMethod ?? "web"`)
  fs.writeFileSync(file, s)
}
console.log("[patch-remote-browser-login] patched:", file)