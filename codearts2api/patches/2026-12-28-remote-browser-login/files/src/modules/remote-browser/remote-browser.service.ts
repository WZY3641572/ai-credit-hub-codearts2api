/**
 * 网关联机浏览器（远程登录窗口）服务。
 *
 * 背景：容器/远程部署时，上游各渠道的「浏览器登录」有两类断点：
 * 1. 一类渠道在服务端拉起 headful Chromium（Xvfb 虚拟屏），窗口对用户不可见；
 * 2. 一类渠道返回的官方 OAuth 地址带 127.0.0.1 / localhost 回调，用户本机浏览器
 *    根本打不到容器里的监听端口；且复用本机已有会话时无法换号。
 *
 * 本模块把服务端 Chromium 会话（含上游自己拉起的 loginViaBrowser 会话）自动发现出来，
 * 通过管理端受保护的 API 提供截图 / 点击 / 输入 / 导航，前端用「联机浏览器」面板展示，
 * 让用户在网关内直接完成官方登录页操作。CDP 端口只监听 127.0.0.1，不直接对外暴露。
 */
import { spawn } from "node:child_process"
import { randomBytes } from "node:crypto"
import fs from "node:fs"
import net from "node:net"
import path from "node:path"

export interface RemoteBrowserSession {
  port: number
  pid: number
  provider: string
  label: string
  accountId?: string
  url: string
  title: string
  source: "managed" | "upstream"
  startedAt: number
}

interface ManagedMeta {
  port: number
  pid: number
  profileDir: string
  provider: string
  label: string
  accountId?: string
  url: string
  startedAt: number
}

const META_DIR = "/tmp/c2a-remote-browser"
const PROFILE_PREFIX = "c2a-remote-login-"
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"])
const DOMESTIC_PROVIDERS = new Set([
  "codearts",
  "lobsterai",
  "minimax",
  "minimaxintl",
  "zcode",
  "officeace",
  "codely",
  "deveco",
  "astudio",
  "accio",
  "trae",
  "autoclaw",
  "autoclawintl",
  "qoder",
  "qodercn",
  "buddy",
  "workbuddy",
  "cline",
])

const PROVIDER_LABELS: Record<string, string> = {
  codearts: "CodeArts",
  lobsterai: "LobsterAI",
  minimax: "MiniMax Code (中国版)",
  minimaxintl: "MiniMax Code (国际版)",
  zcode: "ZCode (智谱)",
  officeace: "OfficeAce",
  codely: "Codely",
  deveco: "DevEco Code",
  astudio: "AStudio (讯飞)",
  accio: "Accio",
  trae: "Trae",
  autoclaw: "AutoClaw",
  autoclawintl: "AutoClaw 国际版",
  buddy: "CodeBuddy",
  workbuddy: "WorkBuddy",
  cline: "Cline",
  magicrew: "超级麦吉",
  magicrewintl: "超级麦吉 (国际版)",
  monkeycode: "MonkeyCode",
  monkeycodeintl: "MonkeyCode 国际版",
  baizhi: "百智云",
  qurwork: "QuWork",
  marvis: "Marvis",
  opencode: "OpenCode",
  gemini: "Gemini Code Assist",
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function isLoopbackHost(hostname: string) {
  const host = String(hostname || "").toLowerCase()
  return LOOPBACK_HOSTS.has(host) || host === "0.0.0.0"
}

function containsLoopbackUrl(text: string) {
  const decoded = (() => {
    try {
      return decodeURIComponent(text)
    } catch {
      return text
    }
  })()
  return /(?:https?:\/\/)?(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?/i.test(decoded)
}

/** 解析 url 的 query / fragment 里是否嵌了回环回调地址。 */
export function loginUrlNeedsServerBrowser(rawUrl: string) {
  let url: URL
  try {
    url = new URL(rawUrl)
  } catch {
    return false
  }
  if (isLoopbackHost(url.hostname)) return true
  if (containsLoopbackUrl(url.search) || containsLoopbackUrl(url.hash)) return true
  return false
}

/**
 * 判断某次 account.create 返回的 loginUrl 是否应改由「网关联机浏览器」打开。
 * - 回环登录页/回调：必须服务端打开，用户浏览器够不着；
 * - 国内渠道官方授权页：服务端全新 Chromium 会话可避免复用本机旧账号，且可远程查看；
 * - 外网站点先做可达性探测，容器访问不了（如 Google）则保留用户浏览器打开。
 */
export async function shouldOpenInRemoteBrowser(
  provider: string,
  loginUrl: string,
  probe: (url: string) => Promise<boolean> = defaultProbeUrl,
) {
  if (!loginUrl || !/^https?:\/\//i.test(loginUrl)) return false
  if (loginUrlNeedsServerBrowser(loginUrl)) return true
  if (!DOMESTIC_PROVIDERS.has(provider)) return false
  try {
    return await probe(loginUrl)
  } catch {
    return false
  }
}

async function defaultProbeUrl(rawUrl: string) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 5000)
  try {
    await fetch(rawUrl, { method: "HEAD", redirect: "manual", signal: controller.signal })
    return true
  } catch {
    // 部分站点拒绝 HEAD / 连接复用异常时退回 GET（只读首包，不读 body）
    try {
      await fetch(rawUrl, { method: "GET", redirect: "manual", signal: controller.signal })
      return true
    } catch {
      return false
    }
  } finally {
    clearTimeout(timer)
  }
}

function providerLabelOf(provider: string, profileDir: string, url: string) {
  if (provider && PROVIDER_LABELS[provider]) return PROVIDER_LABELS[provider]
  const base = path.basename(profileDir || "")
  if (base.startsWith("qurwork-login-")) return PROVIDER_LABELS.qurwork
  if (base.startsWith("baizhi-login-")) return PROVIDER_LABELS.baizhi
  if (base.startsWith("marvis-login-")) return PROVIDER_LABELS.marvis
  if (base.startsWith("magicrew-login-")) {
    try {
      const host = new URL(url).hostname
      return /letsmagic\.cn$/i.test(host) ? PROVIDER_LABELS.magicrew : PROVIDER_LABELS.magicrewintl
    } catch {
      return PROVIDER_LABELS.magicrew
    }
  }
  if (base.startsWith("monkeycode-login-")) {
    try {
      const host = new URL(url).hostname
      return /\.net$/i.test(host) || /intl/i.test(host)
        ? PROVIDER_LABELS.monkeycodeintl
        : PROVIDER_LABELS.monkeycode
    } catch {
      return PROVIDER_LABELS.monkeycode
    }
  }
  return provider ? PROVIDER_LABELS[provider] ?? provider : "网关浏览器"
}

function providerOfProfile(profileDir: string, url: string) {
  const base = path.basename(profileDir || "")
  if (base.startsWith("qurwork-login-")) return "qurwork"
  if (base.startsWith("baizhi-login-")) return "baizhi"
  if (base.startsWith("marvis-login-")) return "marvis"
  if (base.startsWith("magicrew-login-")) {
    try {
      return /letsmagic\.cn$/i.test(new URL(url).hostname) ? "magicrew" : "magicrewintl"
    } catch {
      return "magicrew"
    }
  }
  if (base.startsWith("monkeycode-login-")) {
    try {
      return /\.net$/i.test(new URL(url).hostname) ? "monkeycodeintl" : "monkeycode"
    } catch {
      return "monkeycode"
    }
  }
  return ""
}

function readCmdline(pid: number): string[] | null {
  try {
    const raw = fs.readFileSync(`/proc/${pid}/cmdline`)
    if (!raw.length) return null
    return raw
      .toString("utf8")
      .split("\0")
      .filter((part) => part.length > 0)
  } catch {
    return null
  }
}

function isPidAlive(pid: number) {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

function readProcStartMs(pid: number): number {
  try {
    const stat = fs.statSync(`/proc/${pid}`)
    return stat.mtimeMs || Date.now()
  } catch {
    return Date.now()
  }
}

async function findFreePort() {
  return await new Promise<number>((resolve, reject) => {
    const server = net.createServer()
    server.once("error", reject)
    server.listen(0, "127.0.0.1", () => {
      const address = server.address()
      const port = typeof address === "object" && address ? address.port : 0
      server.close(() => (port ? resolve(port) : reject(new Error("无法分配本地端口"))))
    })
  })
}

async function fetchJson(port: number, pathname: string, timeoutMs = 3000): Promise<any> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const response = await fetch(`http://127.0.0.1:${port}${pathname}`, {
      method: "GET",
      cache: "no-store",
      signal: controller.signal,
    })
    if (!response.ok) throw new Error(`HTTP ${response.status}`)
    return await response.json()
  } finally {
    clearTimeout(timer)
  }
}

async function cdpCall(wsUrl: string, method: string, params: Record<string, any> = {}, timeoutMs = 12000): Promise<any> {
  return await new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl)
    let settled = false
    const finish = (error: Error | null, value?: any) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      try {
        ws.close()
      } catch {
        /* ignore */
      }
      if (error) reject(error)
      else resolve(value)
    }
    const timer = setTimeout(() => finish(new Error("CDP 操作超时")), timeoutMs)
    ws.addEventListener("open", () => {
      try {
        ws.send(JSON.stringify({ id: 1, method, params }))
      } catch (error: any) {
        finish(new Error(String(error?.message ?? error)))
      }
    })
    ws.addEventListener("message", (event: any) => {
      try {
        const text = typeof event.data === "string" ? event.data : Buffer.from(event.data).toString("utf8")
        const message = JSON.parse(text)
        if (message?.id !== 1) return
        if (message.error) finish(new Error(String(message.error.message ?? "CDP 返回错误")))
        else finish(null, message.result)
      } catch {
        /* ignore malformed frames */
      }
    })
    ws.addEventListener("error", () => finish(new Error("CDP 连接失败")))
    ws.addEventListener("close", () => {
      if (!settled) finish(new Error("CDP 连接已关闭"))
    })
  })
}

function normalizePort(value: any) {
  const port = Number(value)
  if (!Number.isInteger(port) || port < 1024 || port > 65535) return 0
  return port
}

export class RemoteBrowserService {
  private logger: any
  private browserPath: string
  private metas = new Map<number, ManagedMeta>()
  private readonly metaDir: string

  constructor(options: { logger?: any; browserPath?: string; metaDir?: string } = {}) {
    this.logger = options.logger ?? console
    this.browserPath = options.browserPath || process.env.DSH_DOUBAO_BROWSER_PATH || process.env.DOUBAO_VERIFY_CHROMIUM || "/usr/bin/chromium"
    this.metaDir = options.metaDir || META_DIR
    try {
      fs.mkdirSync(this.metaDir, { recursive: true })
    } catch {
      /* ignore */
    }
    this.loadMetas()
    const timer = setInterval(() => this.reapDead(), 60_000)
    timer.unref?.()
  }

  private metaFile(port: number) {
    return path.join(this.metaDir, `${port}.json`)
  }

  private loadMetas() {
    try {
      for (const name of fs.readdirSync(this.metaDir)) {
        if (!name.endsWith(".json")) continue
        try {
          const meta = JSON.parse(fs.readFileSync(path.join(this.metaDir, name), "utf8")) as ManagedMeta
          if (meta?.port && meta?.pid && isPidAlive(meta.pid)) this.metas.set(meta.port, meta)
          else fs.rmSync(path.join(this.metaDir, name), { force: true })
        } catch {
          /* ignore broken metadata */
        }
      }
    } catch {
      /* ignore */
    }
  }

  private reapDead() {
    for (const [port, meta] of this.metas) {
      if (!isPidAlive(meta.pid)) {
        this.metas.delete(port)
        try {
          fs.rmSync(this.metaFile(port), { force: true })
        } catch {
          /* ignore */
        }
        try {
          fs.rmSync(meta.profileDir, { recursive: true, force: true })
        } catch {
          /* ignore */
        }
      }
    }
  }

  private async waitCdpReady(port: number, timeoutMs = 9000) {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      try {
        const version = await fetchJson(port, "/json/version", 1500)
        if (version?.webSocketDebuggerUrl) return true
      } catch {
        /* not ready yet */
      }
      await sleep(250)
    }
    return false
  }

  /**
   * 启动一个受管理的服务端 Chromium 会话（独立临时 profile，不复用任何旧登录态）。
   */
  async open(
    url: string,
    meta: { provider: string; accountId?: string; label?: string; url?: string } = { provider: "" },
  ): Promise<{ ok: boolean; port?: number; reused?: boolean; error?: string }> {
    let parsed: URL
    try {
      parsed = new URL(url)
    } catch {
      return { ok: false, error: "登录地址不合法" }
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return { ok: false, error: "只支持 http/https 登录地址" }
    }

    // 同账号重复触发时，复用已开着的会话，避免堆出多个浏览器窗口。
    if (meta.accountId) {
      for (const existing of this.metas.values()) {
        if (existing.accountId === meta.accountId && isPidAlive(existing.pid)) {
          try {
            await this.navigate(existing.port, url)
          } catch {
            /* 旧页面导航失败也继续复用，用户可手动在面板地址栏重试 */
          }
          return { ok: true, port: existing.port, reused: true }
        }
      }
    }

    const port = await findFreePort()
    const profileDir = `/tmp/${PROFILE_PREFIX}${randomBytes(6).toString("hex")}`
    try {
      fs.mkdirSync(profileDir, { recursive: true })
    } catch {
      /* ignore */
    }
    const args = [
      `--remote-debugging-port=${port}`,
      "--remote-debugging-address=127.0.0.1",
      `--user-data-dir=${profileDir}`,
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-background-networking",
      "--disable-sync",
      "--disable-features=Translate",
      "--lang=zh-CN",
      "--window-size=1100,850",
      "--force-device-scale-factor=1",
      "--disable-popup-blocking",
      url,
    ]
    let child
    try {
      child = spawn(this.browserPath, args, {
        env: { ...process.env, DISPLAY: process.env.DISPLAY || ":99" },
        stdio: "ignore",
        detached: false,
      })
    } catch (error: any) {
      try {
        fs.rmSync(profileDir, { recursive: true, force: true })
      } catch {
        /* ignore */
      }
      return { ok: false, error: `启动 Chromium 失败：${String(error?.message ?? error)}` }
    }
    const pid = child.pid ?? 0
    if (!pid) {
      try {
        fs.rmSync(profileDir, { recursive: true, force: true })
      } catch {
        /* ignore */
      }
      return { ok: false, error: "Chromium 未返回进程号" }
    }
    const record: ManagedMeta = {
      port,
      pid,
      profileDir,
      provider: meta.provider || "",
      label: meta.label || providerLabelOf(meta.provider || "", profileDir, url),
      accountId: meta.accountId,
      url,
      startedAt: Date.now(),
    }
    this.metas.set(port, record)
    try {
      fs.writeFileSync(this.metaFile(port), JSON.stringify(record), { mode: 0o600 })
    } catch {
      /* ignore */
    }
    child.once("exit", () => {
      const current = this.metas.get(port)
      if (current?.pid === pid) {
        this.metas.delete(port)
        try {
          fs.rmSync(this.metaFile(port), { force: true })
        } catch {
          /* ignore */
        }
        try {
          fs.rmSync(profileDir, { recursive: true, force: true })
        } catch {
          /* ignore */
        }
      }
    })
    const ready = await this.waitCdpReady(port)
    if (!ready) {
      try {
        child.kill("SIGKILL")
      } catch {
        /* ignore */
      }
      this.metas.delete(port)
      try {
        fs.rmSync(this.metaFile(port), { force: true })
      } catch {
        /* ignore */
      }
      try {
        fs.rmSync(profileDir, { recursive: true, force: true })
      } catch {
        /* ignore */
      }
      return { ok: false, error: "Chromium 启动后 CDP 端口未就绪" }
    }
    this.logger?.info?.(`[remote-browser] 已打开联机浏览器 provider=${record.provider || "?"} account=${meta.accountId || "?"} port=${port}`)
    return { ok: true, port }
  }

  private scanProcSessions(): Map<number, RemoteBrowserSession> {
    const result = new Map<number, RemoteBrowserSession>()
    let entries: string[] = []
    try {
      entries = fs.readdirSync("/proc").filter((name) => /^\d+$/.test(name))
    } catch {
      return result
    }
    for (const name of entries) {
      const pid = Number(name)
      const argv = readCmdline(pid)
      if (!argv || argv.length < 2) continue
      const executable = path.basename(argv[0] || "")
      if (!/chrom/i.test(executable)) continue
      let port = 0
      let profileDir = ""
      let lastUrl = ""
      for (const arg of argv.slice(1)) {
        if (arg.startsWith("--remote-debugging-port=")) port = normalizePort(arg.slice("--remote-debugging-port=".length))
        else if (arg.startsWith("--user-data-dir=")) profileDir = arg.slice("--user-data-dir=".length)
        else if (!arg.startsWith("-") && /^(https?|file):\/\//i.test(arg)) lastUrl = arg
      }
      if (!port || !profileDir) continue
      if (result.has(port)) continue
      const meta = this.metas.get(port)
      const provider = meta?.provider || providerOfProfile(profileDir, lastUrl || meta?.url || "")
      const baseName = path.basename(profileDir)
      const source: "managed" | "upstream" = meta || baseName.startsWith(PROFILE_PREFIX) ? "managed" : "upstream"
      result.set(port, {
        port,
        pid,
        provider,
        label: meta?.label || providerLabelOf(provider, profileDir, lastUrl || meta?.url || ""),
        accountId: meta?.accountId,
        url: lastUrl || meta?.url || "",
        title: "",
        source,
        startedAt: meta?.startedAt || readProcStartMs(pid),
      })
    }
    return result
  }

  listSessions(): RemoteBrowserSession[] {
    this.reapDead()
    const sessions = Array.from(this.scanProcSessions().values())
    sessions.sort((a, b) => b.startedAt - a.startedAt)
    return sessions
  }

  async listSessionsDetailed(): Promise<RemoteBrowserSession[]> {
    const sessions = this.listSessions()
    await Promise.all(
      sessions.map(async (session) => {
        try {
          const targets = (await fetchJson(session.port, "/json/list", 1500)) as any[]
          const page = (targets || []).find((t) => t?.type === "page" && !String(t.url || "").startsWith("devtools://"))
          if (page) {
            session.url = String(page.url || session.url)
            session.title = String(page.title || "")
          }
        } catch {
          /* 窗口刚启动或已关闭：保留扫描信息 */
        }
      }),
    )
    return sessions
  }

  getSession(portRaw: any): RemoteBrowserSession | undefined {
    const port = normalizePort(portRaw)
    if (!port) return undefined
    return this.scanProcSessions().get(port)
  }

  private async getPageTarget(port: number): Promise<{ wsUrl: string; id: string; url: string; title: string }> {
    const targets = (await fetchJson(port, "/json/list", 3000)) as any[]
    const pages = (targets || []).filter(
      (t) => t?.type === "page" && typeof t.webSocketDebuggerUrl === "string" && !String(t.url || "").startsWith("devtools://"),
    )
    if (!pages.length) throw new Error("联机浏览器里没有可操作的页面")
    const page = pages[0]
    return {
      wsUrl: page.webSocketDebuggerUrl,
      id: String(page.id || ""),
      url: String(page.url || ""),
      title: String(page.title || ""),
    }
  }

  /** 读取该浏览器会话的全部 Cookie（含 HttpOnly），供第三方渠道扫码/网页登录后自动落库。 */
  async getCookies(
    portRaw: any,
  ): Promise<Array<{ name: string; value: string; domain: string; path: string; secure?: boolean; httpOnly?: boolean; expires?: number }>> {
    const session = this.getSession(portRaw)
    if (!session) throw new Error("联机浏览器会话不存在或已关闭")
    const target = await this.getPageTarget(session.port)
    const result = await cdpCall(target.wsUrl, "Network.getAllCookies", {})
    const cookies = Array.isArray(result?.cookies) ? result.cookies : []
    return cookies
      .filter((cookie: any) => cookie && typeof cookie.name === "string" && typeof cookie.value === "string")
      .map((cookie: any) => ({
        name: cookie.name,
        value: cookie.value,
        domain: String(cookie.domain || ""),
        path: String(cookie.path || "/"),
        secure: cookie.secure === true,
        httpOnly: cookie.httpOnly === true,
        expires: Number(cookie.expires) || 0,
      }))
  }

  async screenshot(portRaw: any): Promise<Buffer> {
    const session = this.getSession(portRaw)
    if (!session) throw new Error("联机浏览器会话不存在或已关闭")
    let lastError: any
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const target = await this.getPageTarget(session.port)
        const result = await cdpCall(target.wsUrl, "Page.captureScreenshot", {
          format: "jpeg",
          quality: 72,
          fromSurface: true,
          captureBeyondViewport: false,
        })
        if (typeof result?.data !== "string" || !result.data) throw new Error("截图返回为空")
        return Buffer.from(result.data, "base64")
      } catch (error: any) {
        lastError = error
        await sleep(200)
      }
    }
    throw new Error(`截取联机浏览器画面失败：${String(lastError?.message ?? lastError)}`)
  }

  private async withPage<T>(portRaw: any, fn: (target: { wsUrl: string; url: string }) => Promise<T>): Promise<T> {
    const session = this.getSession(portRaw)
    if (!session) throw new Error("联机浏览器会话不存在或已关闭")
    const target = await this.getPageTarget(session.port)
    return await fn(target)
  }

  async click(portRaw: any, xRaw: any, yRaw: any, button = "left") {
    const x = Number(xRaw)
    const y = Number(yRaw)
    if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || y < 0 || x > 10000 || y > 10000) {
      throw new Error("点击坐标不合法")
    }
    const btn = button === "right" ? "right" : "left"
    return await this.withPage(portRaw, async (target) => {
      await cdpCall(target.wsUrl, "Input.dispatchMouseEvent", { type: "mouseMoved", x, y })
      await cdpCall(target.wsUrl, "Input.dispatchMouseEvent", {
        type: "mousePressed",
        x,
        y,
        button: btn,
        clickCount: 1,
      })
      await cdpCall(target.wsUrl, "Input.dispatchMouseEvent", {
        type: "mouseReleased",
        x,
        y,
        button: btn,
        clickCount: 1,
      })
      return { ok: true }
    })
  }

  async insertText(portRaw: any, textRaw: any) {
    const text = String(textRaw ?? "").slice(0, 4000)
    if (!text) throw new Error("输入文本为空")
    return await this.withPage(portRaw, async (target) => {
      await cdpCall(target.wsUrl, "Input.insertText", { text })
      return { ok: true }
    })
  }

  async pressKey(portRaw: any, keyRaw: any) {
    const key = String(keyRaw ?? "")
    const defs: Record<string, { key: string; code: string; vk: number; text?: string }> = {
      Enter: { key: "Enter", code: "Enter", vk: 13, text: "\r" },
      Tab: { key: "Tab", code: "Tab", vk: 9 },
      Backspace: { key: "Backspace", code: "Backspace", vk: 8 },
      Delete: { key: "Delete", code: "Delete", vk: 46 },
      Escape: { key: "Escape", code: "Escape", vk: 27 },
      ArrowUp: { key: "ArrowUp", code: "ArrowUp", vk: 38 },
      ArrowDown: { key: "ArrowDown", code: "ArrowDown", vk: 40 },
      ArrowLeft: { key: "ArrowLeft", code: "ArrowLeft", vk: 37 },
      ArrowRight: { key: "ArrowRight", code: "ArrowRight", vk: 39 },
      PageUp: { key: "PageUp", code: "PageUp", vk: 33 },
      PageDown: { key: "PageDown", code: "PageDown", vk: 34 },
      Home: { key: "Home", code: "Home", vk: 36 },
      End: { key: "End", code: "End", vk: 35 },
      Space: { key: " ", code: "Space", vk: 32, text: " " },
    }
    const def = defs[key]
    if (!def) throw new Error("不支持的按键")
    return await this.withPage(portRaw, async (target) => {
      await cdpCall(target.wsUrl, "Input.dispatchKeyEvent", {
        type: "rawKeyDown",
        key: def.key,
        code: def.code,
        windowsVirtualKeyCode: def.vk,
        nativeVirtualKeyCode: def.vk,
      })
      if (def.text) {
        await cdpCall(target.wsUrl, "Input.dispatchKeyEvent", {
          type: "char",
          text: def.text,
          key: def.key,
          code: def.code,
        })
      }
      await cdpCall(target.wsUrl, "Input.dispatchKeyEvent", {
        type: "keyUp",
        key: def.key,
        code: def.code,
        windowsVirtualKeyCode: def.vk,
        nativeVirtualKeyCode: def.vk,
      })
      return { ok: true }
    })
  }

  async navigate(portRaw: any, urlRaw: any) {
    let url: URL
    try {
      url = new URL(String(urlRaw ?? "").trim())
    } catch {
      throw new Error("地址不合法")
    }
    // 允许在地址栏手动访问回环地址（例如上游登录页本地监听），但只放行 http/https。
    if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error("只支持 http/https 地址")
    return await this.withPage(portRaw, async (target) => {
      await cdpCall(target.wsUrl, "Page.navigate", { url: url.toString() })
      return { ok: true }
    })
  }

  async scroll(portRaw: any, deltaYRaw: any) {
    const deltaY = Number(deltaYRaw)
    if (!Number.isFinite(deltaY)) throw new Error("滚动距离不合法")
    return await this.withPage(portRaw, async (target) => {
      const metrics = await cdpCall(target.wsUrl, "Page.getLayoutMetrics", {})
      const viewport = metrics?.cssVisualViewport || metrics?.visualViewport || { clientWidth: 1100, clientHeight: 850 }
      const x = Math.max(10, Math.round(Number(viewport.clientWidth || 1100) / 2))
      const y = Math.max(10, Math.round(Number(viewport.clientHeight || 850) / 2))
      await cdpCall(target.wsUrl, "Input.dispatchMouseEvent", {
        type: "mouseWheel",
        x,
        y,
        deltaX: 0,
        deltaY,
      })
      return { ok: true }
    })
  }

  /** 登录完成后回收该账号对应的受管会话（上游自己的 Chromium 由上游自行收窗）。 */
  closeByAccount(accountId: string) {
    if (!accountId) return
    for (const meta of Array.from(this.metas.values())) {
      if (meta.accountId !== accountId) continue
      try {
        process.kill(meta.pid, "SIGTERM")
      } catch {
        /* ignore */
      }
      this.metas.delete(meta.port)
      try {
        fs.rmSync(this.metaFile(meta.port), { force: true })
      } catch {
        /* ignore */
      }
    }
  }

  closeByPort(portRaw: any) {
    const port = normalizePort(portRaw)
    if (!port) return false
    const meta = this.metas.get(port)
    if (meta) {
      try {
        process.kill(meta.pid, "SIGTERM")
      } catch {
        /* ignore */
      }
      this.metas.delete(port)
      try {
        fs.rmSync(this.metaFile(port), { force: true })
      } catch {
        /* ignore */
      }
      return true
    }
    // 上游自启的 loginViaBrowser 窗口：由 ChromiumSession 以独立进程组（detached）启动，
    // 关窗时按进程组终止，让上游的 await 立即失败并清理占位账号。
    const session = this.getSession(port)
    if (!session) return false
    try {
      process.kill(-session.pid, "SIGTERM")
    } catch {
      try {
        process.kill(session.pid, "SIGTERM")
      } catch {
        return false
      }
    }
    return true
  }
}