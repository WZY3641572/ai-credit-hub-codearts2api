/**
 * 渠道调用触发人机验证时的自动通过服务（当前实现：豆包 710022004 + verify）。
 *
 * 设计：
 *  - 调用侧（doubao-adapter）在流内错误帧里识别 `extra.decision.type === "verify"`，
 *    调用本地受保护的 `POST /admin/captcha-verify/api/solve`。
 *  - 本服务用同一个账号 Cookie 启动独立 Chromium（容器内虚拟屏），打开豆包网页端发一条
 *    消息触发验证弹窗；截图验证码，复用网关里的视觉模型识别题目与 3x3 匹配图格；
 *    用真实鼠标拖拽把匹配图格拖到下方并提交，通过后账号风控状态即解除，调用侧重发原请求。
 *  - 全程记录 `[captcha-verify]` 日志与 `/data/captcha-verify-log.jsonl`，不记录 Cookie。
 */
import { spawn, type ChildProcess } from "node:child_process"
import { appendFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"

export interface DoubaoVerifyChallenge {
  code?: number
  scene?: string
  subtype?: string
  from?: string
  logId?: string
}

export interface SolveCaptchaRequest {
  provider?: string
  accountId?: string
  credentialRef?: string
  challenge?: DoubaoVerifyChallenge
}

export interface SolveCaptchaResult {
  ok: boolean
  error?: string
  rule?: string
  cells?: number[][]
  attempts?: number
  elapsedMs?: number
  skipped?: boolean
}

interface LoggerLike {
  info?: (message: string) => void
  warn: (message: string) => void
  error?: (message: string) => void
}

interface CaptchaVerifyDeps {
  home: string
  logger: LoggerLike
  resolveCredential: (ref: string) => Promise<string | undefined>
  persistCredential: (ref: string, value: string) => Promise<void>
  gatewayBaseUrl?: string
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

function safeLog(logger: LoggerLike, level: "info" | "warn", message: string) {
  if (level === "info") {
    if (typeof logger.info === "function") logger.info(message)
    else logger.warn(message)
  } else {
    logger.warn(message)
  }
}

function cleanCurlEscapes(text: string): string {
  return text
    .replace(/\^\\"/g, '"')
    .replace(/\^"/g, '"')
    .replace(/\^%/g, "%")
    .replace(/\^&/g, "&")
    .replace(/\^\^/g, "^")
}

/** 把 Windows「Copy as cURL」贴进来的值恢复成纯 `name=value; ...` Cookie 串。 */
export function normalizeDoubaoStoredCookie(raw: string): string {
  const text = raw.trim()
  if (!/curl/i.test(text) || !/(?:-H|-b)\s+/i.test(text)) return text
  const unescaped = cleanCurlEscapes(text)
  const m = unescaped.match(/-H\s+"Cookie:\s*([^"]+)"/i) ?? unescaped.match(/-b\s+"([^"]+)"/i)
  return m && m[1]?.trim() ? m[1].trim() : text
}

function parseCookiePairs(cookie: string): Array<{ name: string; value: string }> {
  const out: Array<{ name: string; value: string }> = []
  for (const part of cookie.split(";")) {
    const idx = part.indexOf("=")
    if (idx <= 0) continue
    const name = part.slice(0, idx).trim()
    const value = part.slice(idx + 1).trim()
    if (!name || !value || /[\r\n]/.test(name) || /[\r\n]/.test(value)) continue
    out.push({ name, value })
  }
  return out
}

class CdpClient {
  private ws: WebSocket
  private nextId = 1
  private pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>()

  private constructor(ws: WebSocket) {
    this.ws = ws
    this.ws.onmessage = (event: MessageEvent) => {
      let message: any
      try {
        message = JSON.parse(String(event.data))
      } catch {
        return
      }
      if (typeof message?.id === "number" && this.pending.has(message.id)) {
        const item = this.pending.get(message.id)!
        this.pending.delete(message.id)
        if (message.error) item.reject(new Error(String(message.error.message ?? JSON.stringify(message.error))))
        else item.resolve(message.result)
      }
    }
    this.ws.onclose = () => {
      for (const item of this.pending.values()) item.reject(new Error("CDP 连接已关闭"))
      this.pending.clear()
    }
  }

  static async connect(wsUrl: string, timeoutMs = 15_000): Promise<CdpClient> {
    return await new Promise<CdpClient>((resolve, reject) => {
      const ws = new WebSocket(wsUrl)
      const timer = setTimeout(() => {
        try {
          ws.close()
        } catch {
          /* ignore */
        }
        reject(new Error("连接 CDP 超时"))
      }, timeoutMs)
      ws.onopen = () => {
        clearTimeout(timer)
        resolve(new CdpClient(ws))
      }
      ws.onerror = () => {
        clearTimeout(timer)
        reject(new Error("连接 CDP 失败"))
      }
    })
  }

  async send(method: string, params: Record<string, unknown> = {}, timeoutMs = 30_000): Promise<any> {
    return await new Promise<any>((resolve, reject) => {
      const id = this.nextId++
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`CDP ${method} 超时`))
      }, timeoutMs)
      this.pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer)
          resolve(value)
        },
        reject: (error) => {
          clearTimeout(timer)
          reject(error)
        },
      })
      try {
        this.ws.send(JSON.stringify({ id, method, params }))
      } catch (error) {
        clearTimeout(timer)
        this.pending.delete(id)
        reject(error instanceof Error ? error : new Error(String(error)))
      }
    })
  }

  close() {
    try {
      this.ws.close()
    } catch {
      /* ignore */
    }
  }
}

async function evaluate(client: CdpClient, expression: string): Promise<any> {
  const result = await client.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true })
  if (result?.exceptionDetails) {
    throw new Error(`页面脚本异常: ${String(result.exceptionDetails.text ?? "unknown").slice(0, 120)}`)
  }
  return result?.result?.value
}

async function evaluateJson<T>(client: CdpClient, expression: string): Promise<T> {
  const value = await evaluate(client, expression)
  return JSON.parse(String(value)) as T
}

async function freePort(): Promise<number> {
  return await new Promise<number>((resolve, reject) => {
    const server = createServer()
    server.once("error", reject)
    server.listen(0, "127.0.0.1", () => {
      const address = server.address()
      const port = typeof address === "object" && address ? address.port : 0
      server.close(() => (port > 0 ? resolve(port) : reject(new Error("无法分配调试端口"))))
    })
  })
}

async function waitFor<T>(fn: () => Promise<T | undefined | false | null>, timeoutMs: number, intervalMs = 350): Promise<T | undefined> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const value = await fn()
      if (value) return value
    } catch {
      /* 页面/进程尚未就绪，继续等 */
    }
    await sleep(intervalMs)
  }
  return undefined
}

async function listTargets(port: number): Promise<any[]> {
  const response = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(4000) })
  if (!response.ok) return []
  return (await response.json()) as any[]
}

function extractJsonObject(text: string): any | undefined {
  const trimmed = text.trim().replace(/^```(?:json)?\s*/i, "").replace(/```$/i, "").trim()
  try {
    return JSON.parse(trimmed)
  } catch {
    /* 可能带前后说明，取最外层花括号 */
  }
  const start = trimmed.indexOf("{")
  const end = trimmed.lastIndexOf("}")
  if (start < 0 || end <= start) return undefined
  try {
    return JSON.parse(trimmed.slice(start, end + 1))
  } catch {
    return undefined
  }
}

interface VisionResult {
  ok: boolean
  rule?: string
  cells?: number[][]
  error?: string
}

interface CaptchaLayout {
  rule: string
  canvases: Array<{ x: number; y: number; w: number; h: number }>
  drag: { x: number; y: number; w: number; h: number }
}

interface Rect {
  x: number
  y: number
  w: number
  h: number
}

class DoubaoCaptchaBrowser {
  private port = 0
  private profileDir = ""
  private child: ChildProcess | undefined
  private page: CdpClient | undefined
  private iframe: CdpClient | undefined
  private readonly maxAttempts: number

  constructor(
    private readonly cookie: string,
    private readonly gatewayBaseUrl: string,
    private readonly gatewayApiKey: string,
    private readonly visionModels: string[],
  ) {
    this.maxAttempts = Math.max(1, Math.min(3, Number(process.env.C2A_CAPTCHA_MAX_ATTEMPTS || 2) || 2))
  }

  async run(): Promise<{ ok: boolean; rule?: string; cells?: number[][]; attempts: number; error?: string }> {
    try {
      await this.launch()
      await this.preparePage()
      await this.sendTriggerMessage()
      const iframeTarget = await waitFor(
        async () => (await listTargets(this.port)).find((item) => item.type === "iframe" && /rmc\.bytedance\.com\/verifycenter\/captcha/.test(String(item.url ?? ""))),
        12_000,
        400,
      )
      if (!iframeTarget) {
        return { ok: false, attempts: 0, error: "发送消息后未出现人机验证窗口（账号当前可能未被要求验证）" }
      }
      this.iframe = await CdpClient.connect(iframeTarget.webSocketDebuggerUrl)
      await this.iframe.send("Runtime.enable")
      await this.iframe.send("Page.enable")

      let lastError = "验证码未通过"
      for (let attempt = 1; attempt <= this.maxAttempts; attempt++) {
        const stillThere = (await listTargets(this.port)).some((item) => item.type === "iframe" && /rmc\.bytedance\.com\/verifycenter\/captcha/.test(String(item.url ?? "")))
        if (!stillThere) return { ok: true, attempts: attempt - 1 }

        // 每轮先点刷新，确保使用的是新计时窗口，避免旧题超时。
        await evaluate(this.iframe, `document.querySelector('.vc-captcha-refresh')?.click()`).catch(() => undefined)
        await sleep(2200)

        const frameRect = await this.readIframeRect()
        if (!frameRect) {
          lastError = "未找到验证码 iframe 位置"
          continue
        }
        const layout = await evaluateJson<CaptchaLayout>(
          this.iframe,
          `JSON.stringify((() => {
            const titleEl = document.querySelector('.captcha_verify_bar--title');
            const rule = ((titleEl && titleEl.innerText) || (document.body.innerText || '').split('\\n')[0] || '').trim();
            const canvases = [...document.querySelectorAll('canvas')].map((c) => {
              const r = c.getBoundingClientRect();
              return { x: r.x, y: r.y, w: r.width, h: r.height };
            }).filter((r) => r.w >= 60 && r.h >= 60).slice(0, 9);
            const dragEl = document.querySelector('.drag-area');
            const dr = dragEl ? dragEl.getBoundingClientRect() : { x: 0, y: 0, width: 0, height: 0 };
            return { rule, canvases, drag: { x: dr.x, y: dr.y, w: dr.width, h: dr.height } };
          })())`,
        )
        if (!layout.rule || layout.canvases.length < 9 || layout.drag.w <= 0) {
          lastError = "验证码弹窗尚未渲染完成"
          continue
        }

        const screenshot = await this.page!.send("Page.captureScreenshot", {
          format: "png",
          clip: { x: frameRect.x, y: frameRect.y, width: frameRect.w, height: frameRect.h, scale: 2 },
        })
        const vision = await this.askVision(String(screenshot.data), layout.rule)
        if (!vision.ok || !vision.cells || vision.cells.length === 0) {
          lastError = vision.error || "视觉模型未给出匹配图格"
          continue
        }

        const dropX = frameRect.x + layout.drag.x + layout.drag.w / 2
        const dropY = frameRect.y + layout.drag.y + layout.drag.h / 2
        for (const [row, col] of vision.cells) {
          const tile = layout.canvases[(row - 1) * 3 + (col - 1)]
          if (!tile) continue
          await this.dragTile(frameRect.x + tile.x + tile.w / 2, frameRect.y + tile.y + tile.h / 2, dropX, dropY)
        }

        const afterDrag = await evaluateJson<{ selected: number; text: string; submit: Rect | null }>(
          this.iframe,
          `JSON.stringify((() => {
            const badges = document.querySelectorAll('.drag-area .photo-badge').length;
            const dragEl = document.querySelector('.drag-area');
            const btn = document.querySelector('.vc-captcha-verify-pb');
            const r = btn ? btn.getBoundingClientRect() : null;
            return { selected: badges, text: dragEl ? dragEl.innerText : '', submit: r ? { x: r.x, y: r.y, w: r.width, h: r.height } : null };
          })())`,
        )
        if (afterDrag.selected !== vision.cells.length || !afterDrag.submit || afterDrag.submit.w <= 0) {
          lastError = `拖拽数量不一致（识别 ${vision.cells.length}，已选 ${afterDrag.selected}）`
          continue
        }

        const clickX = frameRect.x + afterDrag.submit.x + afterDrag.submit.w / 2
        const clickY = frameRect.y + afterDrag.submit.y + afterDrag.submit.h / 2
        await this.click(clickX, clickY)

        const closed = await waitFor(
          async () =>
            !(await listTargets(this.port)).some((item) => item.type === "iframe" && /rmc\.bytedance\.com\/verifycenter\/captcha/.test(String(item.url ?? ""))),
          8000,
          300,
        )
        if (closed) {
          return { ok: true, rule: vision.rule ?? layout.rule, cells: vision.cells, attempts: attempt }
        }

        let detail = "提交后验证码窗口仍在"
        try {
          const state = await evaluateJson<{ text: string; err: string[] }>(
            this.iframe,
            `JSON.stringify({ text: (document.body.innerText || '').slice(0, 160), err: [...document.querySelectorAll('[class*=error],[class*=toast],[class*=message]')].map((e) => (e.innerText || '').trim()).filter(Boolean).slice(0, 2) })`,
          )
          if (state.err.length > 0) detail = state.err.join("; ")
          else if (state.text) detail = `弹窗未关闭：${state.text.replace(/\s+/g, " ").slice(0, 80)}`
        } catch {
          /* iframe 可能已刷新 */
        }
        lastError = detail
        await sleep(600)
      }
      return { ok: false, attempts: this.maxAttempts, error: lastError }
    } catch (error) {
      return { ok: false, attempts: 0, error: error instanceof Error ? error.message : String(error) }
    } finally {
      this.cleanup()
    }
  }

  private async launch() {
    this.port = await freePort()
    this.profileDir = mkdtempSync(join(tmpdir(), "c2a-captcha-verify-"))
    const chromiumPath = process.env.DOUBAO_VERIFY_CHROMIUM || process.env.DSH_DOUBAO_BROWSER_PATH || "/usr/bin/chromium"
    const args = [
      `--remote-debugging-port=${this.port}`,
      "--remote-debugging-address=127.0.0.1",
      `--user-data-dir=${this.profileDir}`,
      "--window-size=1280,900",
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-background-networking",
      "--disable-sync",
      "--lang=zh-CN",
      "about:blank",
    ]
    this.child = spawn(chromiumPath, args, {
      env: { ...process.env, DISPLAY: process.env.DISPLAY || ":99" },
      stdio: "ignore",
      detached: true,
    })
    this.child.on("error", () => undefined)
    const ready = await waitFor(async () => {
      const response = await fetch(`http://127.0.0.1:${this.port}/json/version`, { signal: AbortSignal.timeout(1500) })
      return response.ok
    }, 15_000, 250)
    if (!ready) throw new Error("验证码浏览器启动超时")
  }

  private async preparePage() {
    const targets = await listTargets(this.port)
    const pageTarget = targets.find((item) => item.type === "page")
    if (!pageTarget?.webSocketDebuggerUrl) throw new Error("未找到可用的浏览器页面")
    this.page = await CdpClient.connect(pageTarget.webSocketDebuggerUrl)
    await this.page.send("Page.enable")
    await this.page.send("Runtime.enable")
    await this.page.send("Network.enable")
    await this.page.send("Network.clearBrowserCookies")

    let setOk = 0
    for (const pair of parseCookiePairs(this.cookie)) {
      const base: Record<string, unknown> = { name: pair.name, value: pair.value, secure: true }
      const params = pair.name.startsWith("__Host-")
        ? { ...base, url: "https://www.doubao.com/", path: "/" }
        : { ...base, domain: ".doubao.com", path: "/" }
      try {
        const result = await this.page.send("Network.setCookie", params)
        if (result?.success !== false) setOk++
      } catch {
        /* 单个失效 Cookie 不影响其余 */
      }
    }
    if (setOk === 0) throw new Error("没有可注入的有效 Cookie")

    await this.page.send("Page.navigate", { url: "https://www.doubao.com/chat/" })
    const ready = await waitFor(
      async () =>
        await evaluate(
          this.page!,
          `(() => {
            const el = document.querySelector('textarea') || [...document.querySelectorAll('[contenteditable="true"]')].pop();
            return !!el;
          })()`,
        ),
      18_000,
      400,
    )
    if (!ready) throw new Error("豆包网页未加载出输入框（登录态可能已失效）")
    const bodyText = String(await evaluate(this.page, `document.body.innerText || ''`))
    if (/扫码登录|手机号登录|验证码登录/.test(bodyText) && !/下载豆包电脑版/.test(bodyText)) {
      throw new Error("豆包网页要求重新登录，无法使用当前 Cookie 触发验证码")
    }
    await sleep(1200)
  }

  private async sendTriggerMessage() {
    const input = await evaluateJson<Rect & { ok: boolean }>(
      this.page!,
      `JSON.stringify((() => {
        const el = document.querySelector('textarea') || [...document.querySelectorAll('[contenteditable="true"]')].pop();
        if (!el) return { ok: false, x: 0, y: 0, w: 0, h: 0 };
        const r = el.getBoundingClientRect();
        return { ok: true, x: r.x, y: r.y, w: r.width, h: r.height };
      })())`,
    )
    if (!input.ok) throw new Error("找不到豆包输入框")
    await this.click(input.x + input.w / 2, input.y + Math.min(input.h / 2, 22))
    await sleep(250)
    await this.page!.send("Input.insertText", { text: "你好" })
    await sleep(450)
    await this.page!.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 })
    await this.page!.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 })
  }

  private async readIframeRect(): Promise<Rect | undefined> {
    const rect = await evaluateJson<Rect>(
      this.page!,
      `JSON.stringify((() => {
        const frame = document.querySelector('iframe[src*="rmc.bytedance"]');
        if (!frame) return { x: 0, y: 0, w: 0, h: 0 };
        const r = frame.getBoundingClientRect();
        return { x: r.x, y: r.y, w: r.width, h: r.height };
      })())`,
    )
    return rect.w > 0 && rect.h > 0 ? rect : undefined
  }

  private async askVision(imageBase64: string, domRule: string): Promise<VisionResult> {
    const prompt =
      `这是豆包人机验证弹窗截图（3x3 九宫格图片）。顶部中文要求是「${domRule}」，` +
      `要求选择所有符合描述的图片并拖拽到下方。请逐格判断 3x3 中哪些图片符合该描述。` +
      `只返回 JSON：{"rule":"描述原文","cells":[{"row":1,"col":1,"desc":"画面内容","match":true}],` +
      `"matches":[[1,1]]}。row/col 从左上角开始，取值 1..3；注意场景、物品、动物等语义，` +
      `区分明显无关场景；宁准勿漏，只返回真正符合的图片。`
    let lastError = "视觉模型没有可用结果"
    for (const model of this.visionModels) {
      try {
        const response = await fetch(`${this.gatewayBaseUrl}/v1/chat/completions`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${this.gatewayApiKey}` },
          body: JSON.stringify({
            model,
            messages: [
              {
                role: "user",
                content: [
                  { type: "text", text: prompt },
                  { type: "image_url", image_url: { url: `data:image/png;base64,${imageBase64}` } },
                ],
              },
            ],
            max_tokens: 1500,
            temperature: 0,
            stream: false,
          }),
          signal: AbortSignal.timeout(70_000),
        })
        const body: any = await response.json().catch(() => ({}))
        if (!response.ok) {
          lastError = `${model} HTTP ${response.status}: ${String(body?.error?.message ?? "").slice(0, 120)}`
          continue
        }
        const content = String(body?.choices?.[0]?.message?.content ?? "")
        const parsed = extractJsonObject(content)
        if (!parsed) {
          lastError = `${model} 返回的不是 JSON`
          continue
        }
        const rawMatches = Array.isArray(parsed.matches)
          ? parsed.matches
          : Array.isArray(parsed.cells)
            ? parsed.cells.filter((item: any) => item?.match === true).map((item: any) => [item.row, item.col])
            : []
        const seen = new Set<string>()
        const cells: number[][] = []
        for (const item of rawMatches) {
          if (!Array.isArray(item) || item.length < 2) continue
          const row = Number(item[0])
          const col = Number(item[1])
          if (!Number.isInteger(row) || !Number.isInteger(col) || row < 1 || row > 3 || col < 1 || col > 3) continue
          const key = `${row}:${col}`
          if (seen.has(key)) continue
          seen.add(key)
          cells.push([row, col])
        }
        if (cells.length === 0) {
          lastError = `${model} 未识别出匹配图格`
          continue
        }
        return { ok: true, rule: typeof parsed.rule === "string" && parsed.rule.trim() ? parsed.rule.trim() : domRule, cells }
      } catch (error) {
        lastError = `${model} 调用失败：${error instanceof Error ? error.message : String(error)}`
      }
    }
    return { ok: false, error: lastError }
  }

  private async click(x: number, y: number) {
    await this.page!.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y })
    await this.page!.send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", buttons: 1, clickCount: 1 })
    await sleep(60)
    await this.page!.send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", buttons: 0, clickCount: 1 })
  }

  private async dragTile(fromX: number, fromY: number, toX: number, toY: number) {
    await this.page!.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: fromX, y: fromY })
    await this.page!.send("Input.dispatchMouseEvent", { type: "mousePressed", x: fromX, y: fromY, button: "left", buttons: 1, clickCount: 1 })
    for (let i = 1; i <= 8; i++) {
      const t = i / 8
      await this.page!.send("Input.dispatchMouseEvent", {
        type: "mouseMoved",
        x: fromX + (toX - fromX) * t,
        y: fromY + (toY - fromY) * t,
        button: "left",
        buttons: 1,
      })
      await sleep(18)
    }
    await sleep(70)
    await this.page!.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: toX, y: toY, button: "left", buttons: 0, clickCount: 1 })
    await sleep(300)
  }

  private cleanup() {
    try {
      this.iframe?.close()
    } catch {
      /* ignore */
    }
    try {
      this.page?.close()
    } catch {
      /* ignore */
    }
    this.iframe = undefined
    this.page = undefined
    if (this.child?.pid) {
      try {
        process.kill(-this.child.pid, "SIGKILL")
      } catch {
        try {
          this.child.kill("SIGKILL")
        } catch {
          /* ignore */
        }
      }
      this.child = undefined
    }
    if (this.profileDir) {
      const dir = this.profileDir
      this.profileDir = ""
      setTimeout(() => {
        try {
          rmSync(dir, { recursive: true, force: true })
        } catch {
          /* ignore */
        }
      }, 300)
    }
  }
}

export class CaptchaVerifyService {
  private readonly home: string
  private readonly logger: LoggerLike
  private readonly resolveCredential: (ref: string) => Promise<string | undefined>
  private readonly persistCredential: (ref: string, value: string) => Promise<void>
  private readonly gatewayBaseUrl: string
  private readonly locks = new Map<string, Promise<void>>()

  constructor(deps: CaptchaVerifyDeps) {
    this.home = deps.home
    this.logger = deps.logger
    this.resolveCredential = deps.resolveCredential
    this.persistCredential = deps.persistCredential
    this.gatewayBaseUrl = deps.gatewayBaseUrl ?? process.env.C2A_CAPTCHA_GATEWAY_URL ?? `http://127.0.0.1:${process.env.PORT || 8080}`
  }

  async solve(request: SolveCaptchaRequest): Promise<SolveCaptchaResult> {
    const provider = String(request.provider ?? "").trim().toLowerCase()
    const accountId = String(request.accountId ?? "").trim()
    if (provider !== "doubao") {
      return { ok: false, skipped: true, error: `暂不支持自动通过 ${provider || "未知"} 渠道的人机验证` }
    }
    if (!accountId || !request.credentialRef) {
      return { ok: false, error: "缺少 accountId 或 credentialRef" }
    }
    const key = `${provider}:${accountId}`
    const previous = this.locks.get(key) ?? Promise.resolve()
    let release!: () => void
    const current = new Promise<void>((resolve) => {
      release = resolve
    })
    const queued = previous.then(() => current)
    this.locks.set(key, queued)
    await previous.catch(() => undefined)
    try {
      return await this.solveDoubao({ ...request, provider, accountId, credentialRef: request.credentialRef })
    } finally {
      release()
      if (this.locks.get(key) === queued) this.locks.delete(key)
    }
  }

  private async solveDoubao(request: Required<Pick<SolveCaptchaRequest, "provider" | "accountId" | "credentialRef">> & SolveCaptchaRequest): Promise<SolveCaptchaResult> {
    const startedAt = Date.now()
    const challenge = request.challenge
    const tag = `[captcha-verify] provider=doubao account=${request.accountId}`
    safeLog(this.logger, "info", `${tag} 开始自动通过人机验证 scene=${challenge?.scene || "-"} subtype=${challenge?.subtype || "-"}`)
    this.appendLog({
      event: "start",
      provider: "doubao",
      accountId: request.accountId,
      scene: challenge?.scene ?? "",
      subtype: challenge?.subtype ?? "",
    })
    try {
      const resolved = await this.resolveCredential(request.credentialRef)
      if (!resolved) throw new Error("凭据不存在")
      let credential: any
      try {
        credential = JSON.parse(resolved)
      } catch {
        throw new Error("凭据不是有效 JSON")
      }
      const rawCookie = typeof credential?.cookie === "string" ? credential.cookie : ""
      if (!rawCookie) throw new Error("凭据里没有 Cookie")
      const normalized = normalizeDoubaoStoredCookie(rawCookie)
      if (normalized !== rawCookie) {
        credential.cookie = normalized
        await this.persistCredential(request.credentialRef, JSON.stringify(credential))
        safeLog(this.logger, "info", `${tag} 已清洗 cURL 格式 Cookie 并回写凭据（去除脏请求头）`)
      }
      const gatewayApiKey = readFileSync(join(this.home, "openai-gateway", "api-key"), "utf8").trim()
      if (!gatewayApiKey) throw new Error("网关 API Key 缺失，无法调用视觉模型")
      const visionModels = (process.env.C2A_CAPTCHA_VISION_MODELS || "aggregate/deepseek-v4-flash-vision-exp,dumate/qwen2.5-vl-32b-instruct,doubao/seed-2-2-preview")
        .split(",")
        .map((item) => item.trim())
        .filter(Boolean)
      const browser = new DoubaoCaptchaBrowser(normalized, this.gatewayBaseUrl, gatewayApiKey, visionModels)
      const result = await browser.run()
      const elapsedMs = Date.now() - startedAt
      if (result.ok) {
        const cellsText = (result.cells ?? []).map(([r, c]) => `[${r},${c}]`).join(",")
        safeLog(
          this.logger,
          "info",
          `${tag} 验证通过 rule="${result.rule ?? ""}" cells=${cellsText} attempts=${result.attempts} elapsed=${elapsedMs}ms`,
        )
        this.appendLog({
          event: "passed",
          provider: "doubao",
          accountId: request.accountId,
          rule: result.rule ?? "",
          cells: result.cells ?? [],
          attempts: result.attempts,
          elapsedMs,
          scene: challenge?.scene ?? "",
          subtype: challenge?.subtype ?? "",
        })
        return { ok: true, rule: result.rule, cells: result.cells, attempts: result.attempts, elapsedMs }
      }
      const error = result.error || "自动通过失败"
      safeLog(this.logger, "warn", `${tag} 自动通过失败：${error} attempts=${result.attempts} elapsed=${elapsedMs}ms`)
      this.appendLog({
        event: "failed",
        provider: "doubao",
        accountId: request.accountId,
        attempts: result.attempts,
        elapsedMs,
        error,
        scene: challenge?.scene ?? "",
        subtype: challenge?.subtype ?? "",
      })
      return { ok: false, error, attempts: result.attempts, elapsedMs }
    } catch (error) {
      const elapsedMs = Date.now() - startedAt
      const message = error instanceof Error ? error.message : String(error)
      safeLog(this.logger, "warn", `${tag} 自动通过异常：${message} elapsed=${elapsedMs}ms`)
      this.appendLog({
        event: "error",
        provider: "doubao",
        accountId: request.accountId,
        elapsedMs,
        error: message,
        scene: challenge?.scene ?? "",
        subtype: challenge?.subtype ?? "",
      })
      return { ok: false, error: message, elapsedMs }
    }
  }

  private appendLog(entry: Record<string, unknown>) {
    try {
      appendFileSync(join(this.home, "captcha-verify-log.jsonl"), JSON.stringify({ ts: new Date().toISOString(), ...entry }) + "\n", "utf8")
    } catch {
      /* 日志落盘失败不影响主流程 */
    }
  }
}