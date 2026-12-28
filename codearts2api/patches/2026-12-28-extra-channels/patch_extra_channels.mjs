#!/usr/bin/env node
/**
 * 在 codearts2api 源码根目录应用「第三方渠道 + DevEco 回调修复」补丁。
 * 用法：node patch_extra_channels.mjs <codearts2api-friend 根目录>
 */
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

function copyDir(src, dst) {
  mkdirSync(dst, { recursive: true })
  for (const entry of readdirSync(src, { withFileTypes: true })) {
    const from = join(src, entry.name)
    const to = join(dst, entry.name)
    if (entry.isDirectory()) copyDir(from, to)
    else if (entry.isFile()) copyFileSync(from, to)
  }
}

const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(process.argv[2] ?? "")
if (!root || !existsSync(join(root, "package.json"))) {
  console.error("用法: node patch_extra_channels.mjs <codearts2api 源码根目录>")
  process.exit(1)
}

function patchFile(relative, marker, transform) {
  const file = join(root, relative)
  if (!existsSync(file)) throw new Error(`缺少文件: ${relative}`)
  let text = readFileSync(file, "utf8")
  if (text.includes(marker)) {
    console.log(`= 已包含补丁，跳过 ${relative}`)
    return
  }
  const next = transform(text)
  if (next === text) throw new Error(`锚点未命中: ${relative}`)
  writeFileSync(file, next, "utf8")
  console.log(`+ 已修改 ${relative}`)
}

function insertAfter(text, anchor, addition, label) {
  const index = text.indexOf(anchor)
  if (index < 0) throw new Error(`锚点未命中：${label}`)
  const at = index + anchor.length
  return text.slice(0, at) + addition + text.slice(at)
}

// 1) 新文件（逐文件复制，兼容部分 Windows Node 环境下 fs.cpSync 异常）
copyDir(join(here, "files", "src"), join(root, "src"))
copyDir(join(here, "files", "web"), join(root, "web"))
if (existsSync(join(here, "scripts"))) copyDir(join(here, "scripts"), join(root, "scripts"))

// 2) server.ts
patchFile("src/server.ts", "createExtraChannelsLlmAdapter", (text) => {
  let out = insertAfter(
    text,
    'import { createDevEcoLlmAdapter } from "./modules/deveco/deveco-llm-adapter.ts"',
    '\nimport { ExtraChannelsService, initExtraChannelVendors } from "./modules/extra-channels/extra-channels.service.ts"\nimport { createExtraChannelsController } from "./modules/extra-channels/extra-channels.controller.ts"\nimport { createExtraChannelsLlmAdapter } from "./modules/extra-channels/extra-channels-llm-adapter.ts"',
    "server imports",
  )
  const anchor = 'createDevEcoLlmAdapter({ deveco, makeReadImage: pluginHub.makeReadImage(host.ctx) }),\n  )'
  out = insertAfter(
    out,
    anchor,
    `
  // 第三方渠道（FreeCode / WPS 灵犀 / Meoo 秒悟 / 百度搭子）：独立账号文件
  // /data/extra-channels.json，不改上游账号池。协议实现来自开源参考包。
  await initExtraChannelVendors(logger)
  const extraChannels = new ExtraChannelsService({ home: host.home, logger })
  const extraAdapters = createExtraChannelsLlmAdapter({ service: extraChannels })
  void host.ctx.llm.registerAdapter(["freecode"], extraAdapters.freecode)
  void host.ctx.llm.registerAdapter(["lingxi"], extraAdapters.lingxi)
  void host.ctx.llm.registerAdapter(["meoo"], extraAdapters.meoo)
  void host.ctx.llm.registerAdapter(["dumate"], extraAdapters.dumate)
  const extraAdmin = createExtraChannelsController({ service: extraChannels })
  extraChannels.startAutoCheckin()`,
    "server adapter registration",
  )
  out = insertAfter(out, '"/admin/deveco/api",', '\n      "/admin/extra/api",', "server protected api")
  out = insertAfter(out, 'adminApi.use("/deveco/api", adminGuard, devecoAdmin.router)', '\n  adminApi.use("/extra/api", adminGuard, extraAdmin.router)', "server route mount")
  out = insertAfter(
    out,
    '// 登录 / 登出 / 会话（公开）\n  app.use("/admin", authRouter)',
    `

  // DevEco 浏览器登录回调（公开，走宿主已发布的 18720 端口，无需额外端口映射）。
  app.all("/callback", express.urlencoded({ extended: false, limit: "32kb" }), a(async (req, res) => {
    const search = req.method === "POST" && req.body && typeof req.body === "object" && !Buffer.isBuffer(req.body)
      ? new URLSearchParams(Object.entries(req.body).map(([k, v]) => [k, String(v ?? "")]))
      : new URL(req.url ?? "/callback", "http://127.0.0.1").searchParams
    const result = await deveco.httpCallback(search)
    if (result.ignored === true) {
      res.status(200).type("text/plain; charset=utf-8").send("等待本次 DevEco 登录会话的完整回调，请返回授权页继续或粘贴回调地址。")
      return
    }
    res.redirect(302, \`https://cn.devecostudio.huawei.com/console/DevEcoCode/login\${result.ok ? "Success" : "Failed"}\`)
  }))`,
    "server callback route",
  )
  out = insertAfter(
    out,
    '    res.redirect(302, `https://cn.devecostudio.huawei.com/console/DevEcoCode/login${result.ok ? "Success" : "Failed"}`)\n  }))',
    `

  // Meoo 秒悟浏览器 OAuth PKCE 回调（公开；跳转 127.0.0.1:18720/oauth/callback，与主服务同端口）。
  app.get("/oauth/callback", a(async (req, res) => {
    const search = new URL(req.url ?? "/oauth/callback", "http://127.0.0.1").searchParams
    const result = await extraChannels.handleMeooCallback(search)
    res.status(result.status).type("html; charset=utf-8").setHeader("cache-control", "no-store")
    res.send(result.html)
  }))`,
    "server oauth callback route",
  )
  return out
})

// 3) Dockerfile：构建后复制 vendor + 公开回调端口
patchFile("Dockerfile", "extra-channels/vendor", (text) =>
  text
    .replace(
      "RUN pnpm run build\n",
      "RUN pnpm run build \\\n  && mkdir -p dist-server/modules/extra-channels \\\n  && cp -r src/modules/extra-channels/vendor dist-server/modules/extra-channels/vendor\n",
    )
    .replace(
      "ENV PROXY_GATEWAY=1\n",
      "ENV PROXY_GATEWAY=1\n# DevEco 浏览器登录：回调由主服务 /callback（宿主发布端口 18720）承接。\nENV DEVECO_PUBLIC_CALLBACK_PORT=18720\n",
    ),
)

// 4) DevEco：httpCallback + 优先走宿主 18720 端口
patchFile("src/modules/deveco/deveco.service.ts", "async function httpCallback", (text) => {
  let out = text.replace(
    "/** 启动浏览器登录：开本地回调服务器，返回登录页 URL 给前端打开。 */\n  async function startLogin(): Promise<LoginState> {\n    stopLoginServer()\n    loginSecret = randomUUID().replace(/-/g, \"\")\n    loginState = { status: \"waiting\", startedAt: Date.now() }\n    const server = createServer((request, response) => {",
    `/**
   * 主 HTTP 服务（8080 / 宿主 18720）上的 /callback 入口；code 不匹配时保持 waiting，不打断本次登录。
   */
  async function httpCallback(search: URLSearchParams): Promise<{ ok: boolean; ignored?: boolean; error?: string }> {
    if (loginState.status !== "waiting" || !loginSecret) return { ok: false, ignored: true }
    const code = search.get("code") ?? ""
    if (!code || code !== loginSecret) return { ok: false, ignored: true, error: "code_mismatch" }
    const result = await completeLoginCallback(search, { strict: false })
    if (result.error === "code_mismatch") return { ok: false, ignored: true, error: "code_mismatch" }
    return result
  }

  /** 启动浏览器登录：优先复用宿主已发布端口（DEVECO_PUBLIC_CALLBACK_PORT=18720）的回调。 */
  async function startLogin(): Promise<LoginState> {
    stopLoginServer()
    loginSecret = randomUUID().replace(/-/g, "")
    loginState = { status: "waiting", startedAt: Date.now() }
    const publicPort = Number(process.env.DEVECO_PUBLIC_CALLBACK_PORT || 0)
    if (Number.isInteger(publicPort) && publicPort > 0 && publicPort < 65536) {
      loginState = { status: "waiting", url: buildLoginUrl(publicPort), port: publicPort, startedAt: Date.now() }
      loginTimer = setTimeout(() => {
        if (loginState.status === "waiting") loginState = { status: "error", error: "登录超时（10 分钟未完成）" }
        stopLoginServer()
      }, 600_000)
      return loginState
    }
    const server = createServer((request, response) => {`,
  )
  if (out === text) throw new Error("锚点未命中：deveco startLogin")
  out = insertAfter(out, "  return {\n    completeLoginFromUrl,", "\n    httpCallback,", "deveco return")
  return out
})

// 4.5) DevEco rail 入口不再强制固定在分组末尾，交由 ExtraChannels 统一按分组与拼音顺序排列
const devecoChannelsFile = join(root, "web/pages/channels/DevEcoChannels.tsx")
if (existsSync(devecoChannelsFile)) {
  const text = readFileSync(devecoChannelsFile, "utf8")
  const next = text
    .replaceAll("container.parentElement !== target || target.lastElementChild !== container", "container.parentElement !== target")
    .replaceAll("container.parentElement !== next || next.lastElementChild !== container", "container.parentElement !== next")
  if (next !== text) {
    writeFileSync(devecoChannelsFile, next, "utf8")
    console.log("+ 已修改 web/pages/channels/DevEcoChannels.tsx（rail 排序交由统一排序器）")
  }
}

// 5) 前端挂载
patchFile("web/pages/channels/index.tsx", "ExtraChannels", (text) => {
  let out = insertAfter(
    text,
    'import { ExternalChannels } from "./ExternalChannels"',
    '\nimport { ExtraChannels } from "./ExtraChannels"',
    "index import",
  )
  out = insertAfter(out, "<DevEcoChannels />", "\n      <ExtraChannels />", "index mount")
  return out
})

console.log("补丁应用完成。重新构建镜像后在渠道页即可看到 FreeCode / WPS 灵犀 / Meoo 秒悟 / 百度搭子。")