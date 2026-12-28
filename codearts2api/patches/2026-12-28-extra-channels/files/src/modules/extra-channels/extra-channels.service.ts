/**
 * 第三方渠道（WPS 灵犀 / Meoo 秒悟 / 百度搭子 / FreeCode）账号、额度、签到与对话实现。
 *
 * 协议细节来自开源参考实现（dsh-plugin-lingxi、dsh-connect-meoo、dsh-dumate-provider、
 * dsh-freecode-connect）；本文件只保存本网关的账号状态 /data/extra-channels.json，
 * 不改动上游账号池与既有渠道数据。
 */
import { createHash, randomBytes, randomUUID } from "node:crypto"
import { chmod, mkdir, readFile, rename, writeFile, appendFile } from "node:fs/promises"
import { existsSync, readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { hostname, platform, arch } from "node:os"

import { LlmError } from "@deepseek-ai/dsh-llm"

export type ExtraProviderId = "freecode" | "lingxi" | "meoo" | "dumate"

export const EXTRA_PROVIDERS: Array<{
  id: ExtraProviderId
  name: string
  credentialKind: string
  hint: string
}> = [
  { id: "freecode", name: "FreeCode", credentialKind: "device", hint: "浏览器设备码登录（DPoP 直连），无需安装桌面客户端" },
  { id: "lingxi", name: "WPS 灵犀", credentialKind: "cookie", hint: "粘贴灵犀网页 Cookie（需含 kso_sid / wps_sid / uid）" },
  { id: "meoo", name: "Meoo 秒悟", credentialKind: "cookie", hint: "推荐粘贴 meoo.com 网页 Cookie（含 login_oneday_ticket / oneday_sid）用于每日签到与积分，并自动解析项目服务 AK；也支持浏览器 OAuth 授权或 meoo_ak_… API Key" },
  { id: "dumate", name: "百度搭子", credentialKind: "cookie", hint: "粘贴网页 Cookie（BDUSS）或桌面版解密 Cookie（含 bce-sessionid，可领 PC 端 300 积分）；可用 scripts/import-dumate-desktop.mjs 从桌面版一键导入" },
]

const MEOO_BASE = "https://meoo.com"
const MEOO_CLIENT_ID = "meoo_app_tdWlRbpvAxN1EjmZ8XICxdTh"
const MEOO_OAUTH_SCOPE = "cli.compat"
const MEOO_CALLBACK_PATH = "/oauth/callback"
const MEOO_WEB_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/147.0.0.0 Safari/537.36"

const DUMATE_DESKTOP_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) qianfan-desktop-app/1.0.105 Chrome/150.0.7871.114 Electron/43.1.1 Safari/537.36"
const DUMATE_FALLBACK_VERSION = "1.0.105"

interface ExtraBrowserPendingLogin {
  id: string
  provider: "lingxi" | "dumate" | "meoo"
  label: string
  status: "waiting" | "success" | "error" | "cancelled"
  url: string
  port?: number
  startedAt: number
  expiresAt: number
  accountId?: string
  error?: string
  hint?: string
  lastCheckAt?: number
  closedTicks?: number
  timer?: any
}

interface MeooPendingLogin {
  state: string
  verifier: string
  redirectUri: string
  label: string
  status: "waiting" | "success" | "error" | "cancelled"
  createdAt: number
  expiresAt: number
  accountId?: string
  error?: string
}

interface StoredAccount {
  id: string
  label: string
  credential: Record<string, any>
  enabled: boolean
  addedAt: number
  meta?: Record<string, any>
  status?: {
    ok?: boolean
    error?: string
    checkedAt?: number
    userName?: string
    credits?: number | null
    creditsUnit?: string
    nextExpiryAt?: number | null
    checkin?: { date?: string; ok?: boolean; message?: string; points?: number; at?: number }
    [key: string]: any
  }
  models?: Array<{ id: string; name: string; wireId?: string; vision?: boolean; context?: number; maxOutput?: number }>
}

interface ExtraState {
  enabled: Record<string, boolean>
  accounts: Record<string, StoredAccount[]>
  checkin?: {
    providerSlots?: Record<string, string>
    lastResults?: Record<string, string>
    lastRunAt?: number
  }
}

const DEFAULT_MODELS: Record<ExtraProviderId, Array<{ id: string; name: string; wireId?: string; vision?: boolean; context?: number; maxOutput?: number }>> = {
  freecode: [
    { id: "deepseek-flash-1214", name: "DeepSeek Flash 1214", wireId: "free", context: 1048576 },
    { id: "gemini-helium", name: "Gemini Helium", wireId: "gemini-neon", context: 1048576, vision: true },
    { id: "muse-ember", name: "Muse Ember 1.1", wireId: "muse-ember", context: 200000 },
  ],
  lingxi: [],
  meoo: [],
  dumate: [],
}

// ── 通用工具 ────────────────────────────────────────────────────────────────

async function fetchJson(url: string, init: any = {}, timeoutMs = 30000): Promise<{ status: number; ok: boolean; json: any; text: string }> {
  try {
    const response = await fetch(url, { ...init, signal: init.signal ?? AbortSignal.timeout(timeoutMs) })
    const text = await response.text()
    let json: any = null
    try {
      json = text ? JSON.parse(text) : null
    } catch {
      json = null
    }
    return { status: response.status, ok: response.ok, json, text }
  } catch (error: any) {
    return { status: 0, ok: false, json: null, text: String(error?.message ?? error) }
  }
}

function cookieMap(raw: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const part of String(raw ?? "").split(";")) {
    const at = part.indexOf("=")
    if (at <= 0) continue
    const name = part.slice(0, at).trim()
    const value = part.slice(at + 1).trim()
    if (name && !(name in out)) out[name] = value
  }
  return out
}

function canonicalCookie(raw: string): string {
  const map = cookieMap(raw)
  return Object.entries(map).map(([k, v]) => `${k}=${v}`).join("; ")
}

/** 分 → 人民币（仅 FreeCode usage 用，拿不到就返回 null）。 */
function num(value: any): number | null {
  const n = typeof value === "number" ? value : Number(value)
  return Number.isFinite(n) ? n : null
}

export class ExtraChannelsService {
  private state: ExtraState = { enabled: { freecode: true, lingxi: true, meoo: true, dumate: true }, accounts: { freecode: [], lingxi: [], meoo: [], dumate: [] } }
  private stateFile: string
  private loaded = false
  private saveTail: Promise<void> = Promise.resolve()
  private lingxiClients = new Map<string, any>()
  private dumateTokens = new Map<string, { token: string; expiresAt: number }>()
  private freecodePending: { deviceCode: string; jwk: any; expiresAt: number; interval: number; userCode: string; verificationUriComplete: string; label: string } | null = null
  private freecodePollTimer: any = null
  private meooPending: MeooPendingLogin | null = null
  private browserLogin: ExtraBrowserPendingLogin | null = null
  private remoteBrowser: any
  private checkinTimer: any = null
  private lastAttemptAt = new Map<string, number>()
  private rotation: Record<string, number> = {}
  private logger: any
  private home: string

  constructor(options: { home: string; logger?: any; remoteBrowser?: any }) {
    this.home = options.home
    this.logger = options.logger ?? {}
    this.remoteBrowser = options.remoteBrowser
    this.stateFile = join(options.home, "extra-channels.json")
  }

  setRemoteBrowser(remoteBrowser: any) {
    this.remoteBrowser = remoteBrowser
  }

  private async ensureLoaded(): Promise<void> {
    if (this.loaded) return
    this.loaded = true
    try {
      const raw = await readFile(this.stateFile, "utf8")
      const parsed = JSON.parse(raw)
      this.state = {
        enabled: { ...this.state.enabled, ...(parsed.enabled ?? {}) },
        accounts: { ...this.state.accounts, ...(parsed.accounts ?? {}) },
        checkin: parsed.checkin ?? {},
      }
    } catch {
      /* 首次启动无文件 */
    }
  }

  private async persist(): Promise<void> {
    const snapshot = JSON.stringify(this.state, null, 2)
    this.saveTail = this.saveTail.then(async () => {
      await mkdir(dirname(this.stateFile), { recursive: true })
      const tmp = `${this.stateFile}.${process.pid}.tmp`
      await writeFile(tmp, snapshot, "utf8")
      try {
        await chmod(tmp, 0o600)
      } catch {
        /* ignore */
      }
      await rename(tmp, this.stateFile)
    })
    await this.saveTail
  }

  private providerState(id: ExtraProviderId) {
    if (!this.state.enabled[id] && this.state.enabled[id] !== false) this.state.enabled[id] = true
    if (!Array.isArray(this.state.accounts[id])) this.state.accounts[id] = []
    return this.state.accounts[id]
  }

  // ── 对外：状态 / 设置 / 账号 / 模型 ──────────────────────────────────────

  async providers(): Promise<any[]> {
    await this.ensureLoaded()
    return EXTRA_PROVIDERS.map((p) => {
      const accounts = this.providerState(p.id)
      const enabledAccounts = accounts.filter((a) => a.enabled !== false)
      const models = new Set<string>()
      for (const a of enabledAccounts) for (const m of a.models ?? []) models.add(m.id)
      return {
        id: p.id,
        name: p.name,
        credentialKind: p.credentialKind,
        hint: p.hint,
        enabled: this.state.enabled[p.id] !== false,
        accounts: accounts.length,
        activeAccounts: enabledAccounts.length,
        models: models.size,
      }
    })
  }

  async settings(id: ExtraProviderId) {
    await this.ensureLoaded()
    const cfg = EXTRA_PROVIDERS.find((p) => p.id === id)
    if (!cfg) throw new Error(`未知渠道：${id}`)
    const accounts = this.providerState(id)
    return {
      provider: id,
      name: cfg.name,
      credentialKind: cfg.credentialKind,
      hint: cfg.hint,
      enabled: this.state.enabled[id] !== false,
      accountCount: accounts.length,
    }
  }

  async setEnabled(id: ExtraProviderId, enabled: boolean) {
    await this.ensureLoaded()
    this.state.enabled[id] = enabled
    await this.persist()
    return { ok: true, enabled }
  }

  private redact(account: StoredAccount) {
    return {
      id: account.id,
      label: account.label,
      enabled: account.enabled,
      addedAt: account.addedAt,
      meta: account.meta ?? {},
      status: account.status ?? {},
      modelsCount: (account.models ?? []).length,
    }
  }

  async listAccounts(id: ExtraProviderId) {
    await this.ensureLoaded()
    return {
      provider: id,
      accounts: this.providerState(id).map((a) => this.redact(a)),
      models: this.mergeModels(id).map((m) => ({ id: m.id, name: m.name, vision: m.vision === true })),
    }
  }

  async addAccount(id: ExtraProviderId, input: { credential?: string; label?: string; deviceId?: string; clientVersion?: string }): Promise<any> {
    await this.ensureLoaded()
    const raw = String(input?.credential ?? "").trim()
    const label = String(input?.label ?? "").trim()
    if (!raw) throw new Error("凭据不能为空")

    let account: StoredAccount
    if (id === "lingxi") account = await this.buildLingxiAccount(raw, label)
    else if (id === "dumate") account = await this.buildDumateAccount(raw, label, { deviceId: String(input?.deviceId ?? "").trim(), clientVersion: String(input?.clientVersion ?? "").trim() })
    else if (id === "meoo") account = await this.buildMeooAccount(raw, label)
    else throw new Error("FreeCode 请使用设备码登录")

    const saved = await this.saveResolvedAccount(id, account, label)
    return { ok: true, account: this.redact(saved) }
  }

  private async saveResolvedAccount(id: ExtraProviderId, account: StoredAccount, label = ""): Promise<StoredAccount> {
    const list = this.providerState(id)
    const same = list.find((a) => a.meta?.identityKey && a.meta.identityKey === account.meta?.identityKey)
    let saved = account
    if (same) {
      same.credential = account.credential
      same.meta = { ...same.meta, ...account.meta }
      same.status = account.status
      same.models = account.models
      same.enabled = true
      if (label) same.label = label
      saved = same
    } else {
      list.push(account)
    }
    await this.persist()
    return saved
  }

  async removeAccount(id: ExtraProviderId, accountId: string) {
    await this.ensureLoaded()
    const list = this.providerState(id)
    const index = list.findIndex((a) => a.id === accountId)
    if (index < 0) return { ok: false, error: "账号不存在" }
    list.splice(index, 1)
    this.lingxiClients.delete(accountId)
    this.dumateTokens.delete(accountId)
    await this.persist()
    return { ok: true }
  }

  async setAccountEnabled(id: ExtraProviderId, accountId: string, enabled: boolean) {
    await this.ensureLoaded()
    const account = this.providerState(id).find((a) => a.id === accountId)
    if (!account) return { ok: false, error: "账号不存在" }
    account.enabled = enabled
    await this.persist()
    return { ok: true }
  }

  async refreshAccount(id: ExtraProviderId, accountId: string) {
    await this.ensureLoaded()
    const account = this.providerState(id).find((a) => a.id === accountId)
    if (!account) return { ok: false, error: "账号不存在" }
    try {
      await this.refreshAccountInternal(id, account)
      await this.persist()
      return { ok: true, account: this.redact(account) }
    } catch (error: any) {
      account.status = { ...(account.status ?? {}), ok: false, error: String(error?.message ?? error), checkedAt: Date.now() }
      await this.persist()
      return { ok: false, error: String(error?.message ?? error), account: this.redact(account) }
    }
  }

  private async refreshAccountInternal(id: ExtraProviderId, account: StoredAccount): Promise<void> {
    if (id === "lingxi") {
      const cred = this.lingxiCred(account)
      const client = this.lingxiClient(account)
      const [balance, models] = await Promise.all([client.balance ?? this.fetchLingxiBalance(cred), client.listModels()])
      const numeric = num(balance)
      if (models.length > 0) account.models = this.normalizeLingxiModels(models)
      account.status = { ...(account.status ?? {}), ok: numeric !== null, checkedAt: Date.now(), credits: numeric, creditsUnit: "智点", nextExpiryAt: null, ...(numeric === null ? { error: "无法读取智点余额（Cookie 可能已失效）" } : { error: undefined }) }
      return
    }
    if (id === "dumate") {
      const cookie = String(account.credential.cookie ?? "")
      const hasWeb = Boolean(cookieMap(cookie).BDUSS)
      const info = hasWeb ? await this.fetchDumateUser(cookie) : { ok: true, name: "", uid: "", error: "" }
      const quota = await this.fetchDumateQuota(account)
      const models = await this.fetchDumateModels(account)
      if (models.length > 0) account.models = models
      account.status = {
        ...(account.status ?? {}),
        ok: quota.ok && info.ok,
        checkedAt: Date.now(),
        userName: info.name || account.status?.userName,
        credits: quota.ok ? quota.remaining : account.status?.credits ?? null,
        creditsUnit: "积分",
        nextExpiryAt: quota.ok ? quota.nextExpiryAt || null : account.status?.nextExpiryAt ?? null,
        ...(quota.ok && info.ok ? { error: undefined } : { error: quota.error || info.error || "Cookie 已失效" }),
      }
      return
    }
    if (id === "meoo") {
      if (account.credential.cookie) {
        const user = await this.fetchMeooCookieUser(account.credential.cookie)
        if (!user.ok) {
          account.status = { ...(account.status ?? {}), ok: false, checkedAt: Date.now(), error: user.error || "Meoo 网页 Cookie 已失效，请重新从浏览器获取" }
          return
        }
        const points = await this.fetchMeooCookiePoints(account.credential.cookie).catch(() => null)
        if (!account.credential.serviceAk) await this.resolveMeooCookieGateway(account, user.userId).catch(() => null)
        if (account.credential.serviceAk) {
          try {
            const models = await this.fetchMeooModels(account)
            if (models.length > 0) account.models = models
          } catch (error: any) {
            account.meta = { ...(account.meta ?? {}), gatewayError: String(error?.message ?? error) }
          }
        }
        const gatewayError = account.credential.serviceAk ? undefined : String(account.meta?.gatewayError || "未找到已开通 AI 服务的项目")
        account.status = {
          ...(account.status ?? {}),
          ok: true,
          checkedAt: Date.now(),
          userName: user.userName || account.status?.userName,
          credits: points?.available ?? account.status?.credits ?? null,
          creditsUnit: "积分",
          nextExpiryAt: points?.nextExpiryAt ?? account.status?.nextExpiryAt ?? null,
          ...(gatewayError ? { error: `网页签到/积分可用；模型网关不可用：${gatewayError}` } : { error: undefined }),
        }
        return
      }
      const models = await this.fetchMeooModels(account)
      if (models.length > 0) account.models = models
      if (account.credential.apiKey || account.credential.refreshToken) {
        try {
          const points = await this.fetchMeooPoints(account)
          account.status = { ...(account.status ?? {}), ok: true, checkedAt: Date.now(), credits: points?.available ?? null, creditsUnit: "积分", nextExpiryAt: points?.nextExpiryAt ?? null, error: undefined }
        } catch (error: any) {
          account.status = { ...(account.status ?? {}), ok: false, checkedAt: Date.now(), error: String(error?.message ?? error) }
        }
      } else {
        account.status = { ...(account.status ?? {}), ok: true, checkedAt: Date.now(), error: undefined }
      }
      return
    }
    if (id === "freecode") {
      const models = await this.fetchFreeCodeCatalog(account)
      if (models.length > 0) account.models = models
      const usage = await this.fetchFreeCodeUsage(account)
      account.status = { ...(account.status ?? {}), ok: true, checkedAt: Date.now(), credits: usage, creditsUnit: usage === null ? "账户额度" : "USD", error: undefined }
    }
  }

  mergeModels(id: ExtraProviderId): Array<{ id: string; name: string; vision?: boolean }> {
    const seen = new Set<string>()
    const out: Array<{ id: string; name: string; vision?: boolean }> = []
    for (const account of this.providerState(id)) {
      if (account.enabled === false) continue
      for (const model of account.models ?? []) {
        if (seen.has(model.id)) continue
        seen.add(model.id)
        out.push({ id: model.id, name: model.name || model.id, vision: model.vision === true })
      }
    }
    if (out.length === 0) {
      for (const m of DEFAULT_MODELS[id] ?? []) {
        if (seen.has(m.id)) continue
        seen.add(m.id)
        out.push({ id: m.id, name: m.name, vision: m.vision === true })
      }
    }
    return out
  }

  async listModels(id: ExtraProviderId) {
    await this.ensureLoaded()
    const cfg = EXTRA_PROVIDERS.find((p) => p.id === id)
    return {
      provider: id,
      name: cfg?.name ?? id,
      enabled: this.state.enabled[id] !== false,
      accounts: this.providerState(id).map((a) => this.redact(a)),
      models: this.mergeModels(id).map((m) => ({ provider: id, id: m.id, name: m.name, inputModalities: m.vision ? ["text", "image"] : ["text"] })),
    }
  }

  // ── WPS 灵犀 ──────────────────────────────────────────────────────────────

  private parseLingxiCookie(raw: string) {
    const map = cookieMap(raw)
    const wps_sid = map.wps_sid ?? ""
    const kso_sid = map.kso_sid ?? ""
    const uid = map.uid ?? ""
    if (!wps_sid || !kso_sid || !uid) {
      throw new Error("Cookie 缺少 wps_sid / kso_sid / uid，请从已登录的灵犀网页复制完整 Cookie")
    }
    return { wps_sid, kso_sid, uid }
  }

  private lingxiCred(account: StoredAccount) {
    return { ok: true, ...this.parseLingxiCookie(String(account.credential.cookie ?? "")) }
  }

  private lingxiClient(account: StoredAccount) {
    let client = this.lingxiClients.get(account.id)
    if (!client) {
      // 运行期动态加载 vendor：与上游 dsh-plugin-lingxi 保持同一份 HTTP 协议实现。
      const moduleUrl = new URL("./vendor/lingxi/lingxi-http.js", import.meta.url)
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const create = (globalThis as any).__c2aLingxiModule
      if (!create) throw new Error("lingxi 模块尚未初始化")
      client = create.createLingxiHttp({
        logger: { info: () => {}, warn: (...args: any[]) => this.logger?.warn?.("[lingxi]", ...args) },
        getCredential: () => this.lingxiCred(account),
      })
      this.lingxiClients.set(account.id, client)
    }
    return client
  }

  private async fetchLingxiBalance(cred: any): Promise<number | null> {
    const r = await fetchJson("https://lingxi.wps.cn/api/public/v1/credits/balance", {
      headers: {
        Accept: "application/json",
        Cookie: `kso_sid=${cred.kso_sid}; wps_sid=${cred.wps_sid}; uid=${cred.uid}`,
        "X-Client-Type": "wps-pc",
        "X-Client-Channel": "lingxiapp",
        "X-Client-Product": "lingxi",
        "X-Client-Language": "zh-CN",
        "User-Agent": "Lingxi/1.3.41",
      },
    })
    const n = Number(r.json?.data?.total_balance)
    return r.ok && r.json?.result === "ok" && Number.isFinite(n) ? n : null
  }

  private normalizeLingxiModels(rows: any[]) {
    return rows
      .map((m) => ({
        id: String(m.model_name ?? m.key ?? m.modelName ?? ""),
        name: String(m.name ?? m.model_name ?? ""),
        vision: m.support_multimodal === true,
        context: Number(m.max_context_tokens) || 200000,
        maxOutput: Number(m.max_new_tokens) || 32768,
      }))
      .filter((m) => m.id)
  }

  private async buildLingxiAccount(raw: string, label: string): Promise<StoredAccount> {
    const cookie = canonicalCookie(raw)
    const parsed = this.parseLingxiCookie(cookie)
    const account: StoredAccount = {
      id: randomUUID().slice(0, 8),
      label: label || `WPS 灵犀 ${this.providerState("lingxi").length + 1}`,
      credential: { cookie },
      enabled: true,
      addedAt: Date.now(),
      meta: { identityKey: `lingxi:${parsed.uid}`, uid: parsed.uid },
    }
    try {
      const client = this.lingxiClient(account)
      const models = await client.listModels()
      if (models.length > 0) account.models = this.normalizeLingxiModels(models)
      const balance = await this.fetchLingxiBalance(parsed)
      account.status = {
        ok: balance !== null,
        checkedAt: Date.now(),
        credits: balance,
        creditsUnit: "智点",
        nextExpiryAt: null,
        ...(balance === null ? { error: "Cookie 校验失败或未返回余额" } : {}),
      }
    } catch (error: any) {
      account.status = { ok: false, error: String(error?.message ?? error), checkedAt: Date.now() }
    }
    return account
  }

  async claimLingxi(account: StoredAccount) {
    const cred = this.lingxiCred(account)
    const cookie = `kso_sid=${cred.kso_sid}; wps_sid=${cred.wps_sid}; uid=${cred.uid}`
    const headers = {
      "Content-Type": "application/json",
      "X-Client-Type": "wps-pc",
      "X-Client-Channel": "lingxiapp",
      "X-Biz-Type": "lingxi",
      "X-Client-Product": "lingxi",
      "X-Client-Language": "zh-CN",
      "User-Agent": "Lingxi/1.3.41",
      Cookie: cookie,
    }
    const plan = await fetchJson("https://lingxi.wps.cn/api/public/v1/growth_plan", { headers })
    if (!plan.ok || plan.json?.result !== "ok") {
      return { ok: false, message: `读取成长计划失败（HTTP ${plan.status}）`, error: plan.json?.hint ?? plan.text?.slice(0, 120) }
    }
    const data = plan.json?.data ?? {}
    if (plan.json?.v7code !== undefined && plan.json.v7code !== 0) {
      return { ok: false, message: `成长计划返回业务码 ${plan.json.v7code}` }
    }
    const loginRewards: any[] = Array.isArray(data.login_reward) ? data.login_reward : []
    const plainTasks: any[] = [...loginRewards, ...(Array.isArray(data.tasks) ? data.tasks : [])]
    // 只有 status === 'claimable' 才能领；incomplete 是未完成任务，不能当作可领取去 POST。
    const targets: Array<{ taskKey: string; periodKey?: string; rewardAmount: number; title: string }> = []
    for (const item of plainTasks) {
      const taskKey = String(item.task_key ?? "")
      if (String(item.status ?? "").toLowerCase() !== "claimable") continue
      if (!/^[A-Za-z0-9_-]+$/.test(taskKey)) continue
      targets.push({ taskKey, rewardAmount: Number(item.reward_amount ?? 0) || 0, title: String(item.title ?? taskKey) })
    }
    for (const milestone of Array.isArray(data.milestones) ? data.milestones : []) {
      const taskKey = String(milestone.task_key ?? "")
      if (!/^[A-Za-z0-9_-]+$/.test(taskKey)) continue
      for (const node of Array.isArray(milestone.pending_rewards) ? milestone.pending_rewards : []) {
        if (String(node.status ?? "").toLowerCase() !== "claimable") continue
        const periodKey = String(node.period_key ?? "")
        if (!periodKey) continue
        targets.push({ taskKey, periodKey, rewardAmount: Number(node.reward_amount ?? 0) || 0, title: String(milestone.title ?? taskKey) })
      }
    }
    if (targets.length === 0) {
      const login = loginRewards[0] ?? {}
      const status = String(login.status ?? "").toLowerCase()
      const already = ["claimed", "limit_reached"].includes(status)
      return { ok: true, already: status === "claimed", points: 0, message: already ? "今日已签到" : "今日暂无可领取奖励" }
    }
    let points = 0
    let claimed = 0
    let lastMessage = ""
    for (const target of targets) {
      // 只有里程碑奖励需要 period_key；每日登录 / 普通任务带 period_key 会报「请选择有效的里程碑奖励」。
      const body = target.periodKey ? { period_key: target.periodKey } : undefined
      const r = await fetchJson(`https://lingxi.wps.cn/api/public/v1/growth_plan/tasks/${encodeURIComponent(target.taskKey)}/claim`, {
        method: "POST",
        headers,
        body: body ? JSON.stringify(body) : undefined,
      })
      if (r.ok && r.json?.result === "ok" && (r.json?.v7code === undefined || r.json.v7code === 0)) {
        claimed += 1
        points += Number(r.json?.data?.reward_amount ?? target.rewardAmount ?? 0) || 0
      } else {
        lastMessage = String(r.json?.hint ?? r.json?.msg ?? `HTTP ${r.status}`)
      }
    }
    if (claimed > 0) return { ok: true, already: false, granted: true, points, message: points > 0 ? `签到成功，+${points} 智点` : "签到成功" }
    return { ok: false, message: lastMessage || "签到失败，未检测到可领取奖励" }
  }

  // ── 百度搭子 ──────────────────────────────────────────────────────────────

  private dumateHeaders(cookie: string, extra: Record<string, string> = {}) {
    const csrf = cookieMap(cookie)["bce-user-info"] ?? ""
    return {
      accept: "application/json, text/plain, */*",
      "accept-language": "zh-CN,zh;q=0.9",
      "x-dumate-client-type": "web",
      referer: "https://www.dumate.cn/app",
      origin: "https://www.dumate.cn",
      cookie,
      ...(csrf ? { csrftoken: csrf.replace(/^["']+|["']+$/g, "") } : {}),
      ...extra,
    }
  }

  /** 桌面端 / BCE 控制台通道头：领取 PC 端 300 积分必须带真实设备标识与客户端版本，且 POST 需 csrftoken。 */
  private dumateConsoleHeaders(account: StoredAccount, extra: Record<string, string> = {}) {
    const cookie = String(account.credential.cookie ?? "")
    const csrf = cookieMap(cookie)["bce-user-info"] ?? ""
    const base = "https://console.bce.baidu.com"
    const version = String(account.credential.clientVersion || DUMATE_FALLBACK_VERSION)
    const deviceId = String(account.credential.deviceId || account.meta?.deviceId || "")
    return {
      cookie,
      "content-type": "application/json",
      "x-requested-with": "XMLHttpRequest",
      origin: base,
      referer: `${base}/`,
      "dumate-version": version,
      "x-dumate-client-type": "desktop",
      "x-dumate-device-id": deviceId,
      "x-dumate-channel": "1064598n",
      "user-agent": DUMATE_DESKTOP_UA,
      accept: "application/json",
      "accept-language": "zh-CN",
      ...(csrf ? { csrftoken: csrf.replace(/^["']+|["']+$/g, "") } : {}),
      ...extra,
    }
  }

  private async buildDumateAccount(raw: string, label: string, extra: { deviceId?: string; clientVersion?: string } = {}): Promise<StoredAccount> {
    const cookie = canonicalCookie(raw)
    const map = cookieMap(cookie)
    const hasWeb = Boolean(map.BDUSS)
    const hasConsole = Boolean(map["bce-sessionid"] || map["bce-long-term-sessionid"])
    if (!hasWeb && !hasConsole) throw new Error("Cookie 缺少 BDUSS 或 bce-sessionid，请提供网页登录 Cookie 或桌面版解密 Cookie")
    const deviceId = /^1\|[a-z]+\./i.test(String(extra.deviceId ?? "")) ? String(extra.deviceId) : `1|windows.${randomBytes(32).toString("hex")}`
    const clientVersion = String(extra.clientVersion ?? "").trim() || DUMATE_FALLBACK_VERSION
    const identitySource = map.BDUSS || map["bce-sessionid"] || map["bce-long-term-sessionid"] || cookie
    const account: StoredAccount = {
      id: randomUUID().slice(0, 8),
      label: label || `百度搭子 ${this.providerState("dumate").length + 1}`,
      credential: { cookie, deviceId, clientVersion },
      enabled: true,
      addedAt: Date.now(),
      meta: { identityKey: `dumate:${createHash("sha1").update(identitySource).digest("hex").slice(0, 16)}`, deviceId },
    }
    if (hasWeb) {
      const info = await this.fetchDumateUser(cookie)
      if (!info.ok) throw new Error(info.error || "Cookie 已失效，请重新登录百度搭子")
      account.meta.userName = info.name
      if (info.uid) account.meta.uid = info.uid
      account.label = label || info.name || account.label
    } else {
      const quota = await this.fetchDumateQuota(account)
      if (!quota.ok) throw new Error(quota.error || "桌面版 Cookie 已失效，请在百度搭子桌面端重新登录")
    }
    await this.refreshAccountInternal("dumate", account)
    return account
  }

  private async fetchDumateUser(cookie: string) {
    const r = await fetchJson("https://www.dumate.cn/api/dumate/user/info", { headers: this.dumateHeaders(cookie) })
    const result = r.json?.result ?? {}
    const ok = r.ok && r.json !== null && r.json?.success !== false && r.json?.code === 0
    return {
      ok,
      name: typeof result.displayName === "string" ? result.displayName.trim() : "",
      uid: String(result.userId ?? result.bceUserId ?? ""),
      error: ok ? "" : String(r.json?.message ?? `HTTP ${r.status}`),
    }
  }

  private async fetchDumateQuota(account: StoredAccount) {
    const cookie = String(account.credential.cookie ?? "")
    const path = "/api/dumate/points/quota_overview?clientType=desktop&timezone=Asia%2FShanghai&ignoreLoginBonus=true"
    let r = await fetchJson(`https://console.bce.baidu.com${path}`, { headers: this.dumateConsoleHeaders(account) })
    if (!r.ok || r.json?.success === false) r = await fetchJson(`https://www.dumate.cn${path}`, { headers: this.dumateHeaders(cookie) })
    if (!r.ok || r.json?.success === false) return { ok: false, remaining: 0, nextExpiryAt: 0, error: String(r.json?.message ?? `HTTP ${r.status}`) }
    const result = r.json?.result ?? {}
    const raw = [...(Array.isArray(result.subscription) ? result.subscription : []), ...(Array.isArray(result.incremental) ? result.incremental : [])]
    const now = Date.now()
    let remaining = 0
    let nextExpiryAt = 0
    for (const entry of raw) {
      if (!entry || typeof entry !== "object") continue
      if (String(entry.product ?? "dumate") !== "dumate") continue
      if (entry.status === "inactive") continue
      const expireAt = Number.isFinite(entry.expireDate) ? entry.expireDate * 1000 : 0
      if (expireAt > 0 && expireAt <= now) continue
      const total = num(entry.totalPoints) ?? 0
      const used = num(entry.usedPoints) ?? 0
      const left = Math.max(0, total - used)
      remaining += left
      if (expireAt > 0 && left > 0 && (nextExpiryAt === 0 || expireAt < nextExpiryAt)) nextExpiryAt = expireAt
    }
    return { ok: true, remaining: Math.round(remaining * 100) / 100, nextExpiryAt }
  }

  private async fetchDumateModels(account: StoredAccount) {
    const cookie = String(account.credential.cookie ?? "")
    const token = await this.getDumateToken(account.id, cookie)
    if (!token) return []
    const r = await fetchJson("https://dumate-svc.baidu.com/gateway/apis/v1/models", {
      headers: { authorization: `Bearer ${token}`, accept: "application/json" },
    })
    const rows = Array.isArray(r.json?.data) ? r.json.data : Array.isArray(r.json?.models) ? r.json.models : Array.isArray(r.json) ? r.json : []
    return rows
      .map((m: any) => ({ id: String(m.id ?? m.model ?? ""), name: String(m.name ?? m.displayName ?? m.id ?? "") }))
      .filter((m: any) => m.id)
  }

  private async getDumateToken(accountId: string, cookie: string): Promise<string | null> {
    const cached = this.dumateTokens.get(accountId)
    if (cached && cached.expiresAt - 10 * 60_000 > Date.now()) return cached.token
    for (const host of ["https://www.dumate.cn", "https://console.bce.baidu.com"]) {
      const r = await fetchJson(`${host}/api/dumate/app/token/get`, { headers: this.dumateHeaders(cookie) })
      const token = r.json?.result?.token
      if (r.ok && typeof token === "string" && token) {
        const parsed = r.json?.result?.expired_at ? Date.parse(r.json.result.expired_at) : NaN
        const expiresAt = Number.isFinite(parsed) ? parsed : Date.now() + 50 * 60_000
        this.dumateTokens.set(accountId, { token, expiresAt })
        return token
      }
      if (r.status === 401 || r.status === 403) break
    }
    return null
  }

  private static dumateMessage(json: any, text: string): string {
    const m = json?.message
    if (typeof m === "string") return m
    if (m && typeof m === "object") return Object.values(m).filter((x) => typeof x === "string").join(" ")
    return String(json?.error ?? text ?? "").slice(0, 160)
  }

  /** PC / console 端签到（+300 积分）：真实设备头 + csrftoken，POST 幂等。 */
  private async claimDumateConsole(account: StoredAccount, today: string) {
    const base = "https://console.bce.baidu.com"
    const path = "/api/dumate/points/loginBonusInfo"
    const statusRes = await fetchJson(`${base}${path}`, { headers: this.dumateConsoleHeaders(account) })
    if (!statusRes.ok || statusRes.json?.success === false || statusRes.json?.code !== 0) {
      return { side: "PC端", ok: false, already: false, claimed: false, points: 0, message: ExtraChannelsService.dumateMessage(statusRes.json, statusRes.text) || `HTTP ${statusRes.status}` }
    }
    const info = statusRes.json?.result ?? {}
    const days: string[] = Array.isArray(info.signInDays) ? info.signInDays.filter((d: any) => typeof d === "string") : []
    if (info.hasIssued === true || days.includes(today)) return { side: "PC端", ok: true, already: true, claimed: false, points: 0, message: "今日已领" }
    const before = num(info.totalPoints) ?? 0
    const claim = await fetchJson(`${base}/api/dumate/points/loginBonus`, {
      method: "POST",
      headers: this.dumateConsoleHeaders(account, { "content-type": "application/json" }),
      body: "{}",
    })
    if (!claim.ok || claim.json?.success === false || (claim.json?.code !== undefined && claim.json?.code !== 0)) {
      return { side: "PC端", ok: false, already: false, claimed: false, points: 0, message: ExtraChannelsService.dumateMessage(claim.json, claim.text) || `HTTP ${claim.status}` }
    }
    const afterRes = await fetchJson(`${base}${path}`, { headers: this.dumateConsoleHeaders(account) })
    const after = afterRes.json?.result ?? {}
    const delta = Math.max(0, (num(after.totalPoints) ?? before) - before)
    const toastPoints = Number((/已领取\s*(\d+)/.exec(String(after.issuedToast ?? info.issuedToast ?? "")) ?? [])[1] ?? 0) || 0
    return { side: "PC端", ok: true, already: false, claimed: true, points: delta > 0 ? delta : toastPoints, message: "签到成功" }
  }

  /** 网页端签到（+200 积分）：BDUSS + web 头；POST 幂等。 */
  private async claimDumateWeb(account: StoredAccount, today: string) {
    const cookie = String(account.credential.cookie ?? "")
    for (const base of ["https://www.dumate.cn", "https://dumate.baidu.com"]) {
      const statusRes = await fetchJson(`${base}/api/dumate/points/loginBonusInfo`, { headers: this.dumateHeaders(cookie) })
      if (!statusRes.ok || statusRes.json?.success === false) {
        if (base.endsWith("baidu.com")) return { side: "网页端", ok: false, already: false, claimed: false, points: 0, message: ExtraChannelsService.dumateMessage(statusRes.json, statusRes.text) || `HTTP ${statusRes.status}` }
        continue
      }
      const info = statusRes.json?.result ?? {}
      const days: string[] = Array.isArray(info.signInDays) ? info.signInDays.filter((d: any) => typeof d === "string") : []
      if (info.hasIssued === true || days.includes(today)) return { side: "网页端", ok: true, already: true, claimed: false, points: 0, message: "今日已领" }
      const before = num(info.totalPoints) ?? 0
      const claim = await fetchJson(`${base}/api/dumate/points/loginBonus`, {
        method: "POST",
        headers: this.dumateHeaders(cookie, { "content-type": "application/json", origin: base, referer: `${base}/app` }),
        body: "{}",
      })
      if (!claim.ok || claim.json?.success === false) {
        return { side: "网页端", ok: false, already: false, claimed: false, points: 0, message: ExtraChannelsService.dumateMessage(claim.json, claim.text) || `HTTP ${claim.status}` }
      }
      const afterRes = await fetchJson(`${base}/api/dumate/points/loginBonusInfo`, { headers: this.dumateHeaders(cookie) })
      const after = afterRes.json?.result ?? {}
      const delta = Math.max(0, (num(after.totalPoints) ?? before) - before)
      const toastPoints = Number((/已领取\s*(\d+)/.exec(String(after.issuedToast ?? info.issuedToast ?? "")) ?? [])[1] ?? 0) || 0
      return { side: "网页端", ok: true, already: false, claimed: true, points: delta > 0 ? delta : toastPoints, message: "签到成功" }
    }
    return { side: "网页端", ok: false, already: false, claimed: false, points: 0, message: "网页端不可达" }
  }

  async claimDumate(account: StoredAccount) {
    const cookie = String(account.credential.cookie ?? "")
    const map = cookieMap(cookie)
    const hasConsole = Boolean(map["bce-sessionid"] || map["bce-long-term-sessionid"])
    const hasWeb = Boolean(map.BDUSS)
    const today = new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10)
    const sides: Array<{ side: string; ok: boolean; already: boolean; claimed: boolean; points: number; message: string }> = []
    if (hasConsole) sides.push(await this.claimDumateConsole(account, today))
    if (hasWeb) sides.push(await this.claimDumateWeb(account, today))
    if (sides.length === 0) return { ok: false, already: false, points: 0, message: "Cookie 缺少 BDUSS 与 bce-sessionid，无法签到", error: "missing cookies" }
    const okSides = sides.filter((s) => s.ok)
    const failedSides = sides.filter((s) => !s.ok)
    if (okSides.length === 0) {
      return { ok: false, already: false, points: 0, message: `签到失败：${sides.map((s) => `${s.side} ${s.message}`).join("；")}`, error: sides.map((s) => `${s.side}:${s.message}`).join("; ") }
    }
    const claimedSides = okSides.filter((s) => s.claimed)
    const points = claimedSides.reduce((sum, s) => sum + (Number(s.points) || 0), 0)
    const already = claimedSides.length === 0 && okSides.every((s) => s.already)
    const parts: string[] = []
    if (claimedSides.length > 0) parts.push(`${claimedSides.map((s) => s.side).join("、")}签到成功${points > 0 ? `，+${points} 积分` : ""}`)
    const alreadySides = okSides.filter((s) => s.already)
    if (alreadySides.length > 0) parts.push(`${alreadySides.map((s) => s.side).join("、")}今日已领`)
    if (failedSides.length > 0) parts.push(`${failedSides.map((s) => `${s.side}失败（${s.message}）`).join("、")}`)
    return { ok: true, already, granted: claimedSides.length > 0, points, message: parts.join("；") }
  }

  // ── Meoo 秒悟 ─────────────────────────────────────────────────────────────

  private meooControlHeaders(token: string) {
    return {
      accept: "application/json",
      "content-type": "application/json",
      "x-meoo-client": "cli",
      "x-meoo-cli-version": "0.5.6",
      authorization: `Bearer ${token}`,
    }
  }

  private async meooControlFetch(token: string, method: string, path: string, body?: any) {
    return fetchJson(`${MEOO_BASE}${path}`, {
      method,
      headers: this.meooControlHeaders(token),
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
  }

  private async meooControl(apiKey: string, method: string, path: string, body?: any) {
    const r = await this.meooControlFetch(apiKey, method, path, body)
    if (!r.ok || r.json?.success === false) {
      throw new Error(`Meoo ${path} 失败（HTTP ${r.status}）：${r.json?.message ?? r.text?.slice(0, 140)}`)
    }
    return r.json?.data !== undefined ? r.json.data : r.json
  }

  private async meooTokenRequest(params: Record<string, string>) {
    const res = await fetch(`${MEOO_BASE}/oauth/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
      body: new URLSearchParams(params).toString(),
      signal: AbortSignal.timeout(25_000),
    })
    const text = await res.text()
    let json: any = {}
    try { json = text ? JSON.parse(text) : {} } catch { json = {} }
    if (!res.ok) throw new Error(`Meoo 换票失败 HTTP ${res.status}：${json.error_description ?? json.error ?? text.slice(0, 140)}`)
    return json
  }

  private async meooAccessToken(account: StoredAccount, force = false): Promise<string> {
    const cred = account.credential
    const expiresAt = Number(cred.accessExpiresAt) || 0
    if (!force && typeof cred.accessToken === "string" && cred.accessToken && expiresAt - 60_000 > Date.now()) return cred.accessToken
    const refreshToken = String(cred.refreshToken ?? "")
    if (!refreshToken) throw new Error("Meoo 授权已过期且没有 refresh token，请重新在浏览器授权登录")
    const token = await this.meooTokenRequest({ grant_type: "refresh_token", client_id: MEOO_CLIENT_ID, refresh_token: refreshToken })
    if (typeof token.access_token !== "string" || !token.access_token) throw new Error("Meoo 续期响应里没有 access_token，请重新授权登录")
    cred.accessToken = token.access_token
    if (typeof token.refresh_token === "string" && token.refresh_token) cred.refreshToken = token.refresh_token
    cred.accessExpiresAt = Date.now() + (Number(token.expires_in) || 3600) * 1000
    if (typeof token.scope === "string") cred.scope = token.scope
    if (typeof token.openid === "string") cred.openid = token.openid
    if (this.providerState("meoo").includes(account)) await this.persist()
    return cred.accessToken
  }

  private async meooOAuthControl(account: StoredAccount, method: string, path: string, body?: any) {
    let token = await this.meooAccessToken(account)
    let r = await this.meooControlFetch(token, method, path, body)
    if (r.status === 401) {
      token = await this.meooAccessToken(account, true)
      r = await this.meooControlFetch(token, method, path, body)
    }
    if (!r.ok || r.json?.success === false) {
      throw new Error(`Meoo ${path} 失败（HTTP ${r.status}）：${r.json?.message ?? r.text?.slice(0, 140)}`)
    }
    return r.json?.data !== undefined ? r.json.data : r.json
  }

  private async fetchMeooModels(account: StoredAccount) {
    const serviceAk = String(account.credential.serviceAk ?? "")
    if (!serviceAk) return []
    const r = await fetchJson("https://api.meoo.host/meoo-ai/compatible-mode/v1/models", {
      headers: { authorization: `Bearer ${serviceAk}`, accept: "application/json" },
    })
    if (r.status === 401 || r.status === 403) throw new Error(`Meoo 网关拒绝了项目服务 AK（HTTP ${r.status}）`)
    if (!r.ok) return []
    const rows = Array.isArray(r.json?.data) ? r.json.data : Array.isArray(r.json?.models) ? r.json.models : Array.isArray(r.json) ? r.json : []
    return rows
      .map((m: any) => (typeof m === "string" ? { id: m, name: m } : { id: String(m?.id ?? m?.name ?? ""), name: String(m?.name ?? m?.id ?? "") }))
      .filter((m: any) => m.id)
  }

  private meooWebHeaders(cookie: string, extra: Record<string, string> = {}) {
    return {
      cookie,
      referer: "https://meoo.com/",
      origin: "https://meoo.com",
      accept: "application/json, text/plain, */*",
      "user-agent": MEOO_WEB_UA,
      ...extra,
    }
  }

  private async fetchMeooCookieUser(cookie: string) {
    const r = await fetchJson("https://meoo.com/api/v1/user/me", { headers: this.meooWebHeaders(cookie), redirect: "manual" })
    if (r.status >= 300 && r.status < 400) return { ok: false, userId: "", userName: "", error: "Meoo 网页 Cookie 已失效（被重定向到登录页），请重新从浏览器获取" }
    const data = r.json?.data ?? {}
    const userId = String(data?.user_id ?? data?.userId ?? "").trim()
    const ok = r.ok && r.json?.success !== false && Boolean(userId)
    return {
      ok,
      userId,
      userName: String(data?.username ?? data?.nickname ?? "").trim(),
      error: ok ? "" : String(r.json?.error?.message ?? r.json?.message ?? `HTTP ${r.status}`),
    }
  }

  private async fetchMeooCookiePoints(cookie: string): Promise<{ available: number; nextExpiryAt: number | null }> {
    const r = await fetchJson("https://meoo.com/api/mc/entitlement/get", { headers: this.meooWebHeaders(cookie), redirect: "manual" })
    if (r.status >= 300 && r.status < 400) throw new Error("Meoo 网页 Cookie 已失效（被重定向到登录页）")
    if (!r.ok || r.json?.success === false) throw new Error(`Meoo 积分读取失败（HTTP ${r.status}）：${r.json?.error?.message ?? r.json?.message ?? r.text.slice(0, 100)}`)
    const info = r.json?.data?.userPointInfo ?? r.json?.data ?? null
    if (!info) throw new Error("Meoo 积分响应缺少数据")
    return this.parseMeooPoints(info)
  }

  private async probeMeooServiceAk(ak: string): Promise<{ ok: boolean; models: Array<{ id: string; name: string; vision?: boolean }>; error: string }> {
    const r = await fetchJson("https://api.meoo.host/meoo-ai/compatible-mode/v1/models", {
      headers: { authorization: `Bearer ${ak}`, accept: "application/json", "user-agent": MEOO_WEB_UA },
    })
    if (!r.ok) {
      const code = String(r.json?.error?.code ?? r.json?.code ?? "")
      const message = String(r.json?.error?.message ?? r.json?.message ?? r.text.slice(0, 120) ?? "")
      return { ok: false, models: [], error: `${code ? `[${code}] ` : ""}${message || `HTTP ${r.status}`}` }
    }
    const rows = Array.isArray(r.json?.data) ? r.json.data : Array.isArray(r.json?.models) ? r.json.models : Array.isArray(r.json) ? r.json : []
    const models = rows
      .map((m: any) => (typeof m === "string" ? { id: m, name: m } : { id: String(m?.id ?? m?.name ?? ""), name: String(m?.name ?? m?.id ?? "") }))
      .filter((m: any) => m.id)
    return { ok: true, models, error: "" }
  }

  /** 用网页 Cookie 读取项目环境变量里的项目服务 AK，并用网关校验是否真正可用；不删除/不修改任何远端项目。 */
  private async resolveMeooCookieGateway(account: StoredAccount, userId: string): Promise<string | null> {
    const cookie = String(account.credential.cookie ?? "")
    let lastError = ""
    try {
      const res = await fetchJson("https://meoo.com/api/v1/project/list?page=1&page_size=20", { headers: this.meooWebHeaders(cookie), redirect: "manual" })
      if (!res.ok || res.json?.success === false) {
        account.meta = { ...(account.meta ?? {}), gatewayError: `读取项目列表失败（HTTP ${res.status}）` }
        return null
      }
      const rows: any[] = Array.isArray(res.json?.data?.list) ? res.json.data.list : Array.isArray(res.json?.data) ? res.json.data : Array.isArray(res.json?.list) ? res.json.list : []
      const own = rows.filter((p) => p && p.url_id && (!userId || String(p.creator_user_id ?? userId) === userId))
      own.sort((a, b) => {
        const score = (p: any) => (p.custom_conf?.service_access?.enabled === true && p.custom_conf?.service_access?.ak_status === "active" ? 2 : 0) + (String(p.status ?? p.state ?? "active") !== "frozen" ? 1 : 0)
        return score(b) - score(a)
      })
      for (const p of own.slice(0, 12)) {
        const urlId = String(p.url_id)
        for (const envName of ["development-environment", "production-environment"]) {
          try {
            const env = await fetchJson(`https://meoo.com/api/v1/projects/${encodeURIComponent(urlId)}/${envName}`, { headers: this.meooWebHeaders(cookie), redirect: "manual" })
            const key = typeof env.json?.data?.environmentVariables?.MEOO_PROJECT_API_KEY === "string" ? env.json.data.environmentVariables.MEOO_PROJECT_API_KEY.trim() : ""
            if (!key) continue
            const probe = await this.probeMeooServiceAk(key)
            if (probe.ok) {
              account.credential.serviceAk = key
              account.credential.projectUrlId = urlId
              account.models = probe.models
              account.meta = { ...(account.meta ?? {}), projectUrlId: urlId, projectName: p.name ?? "", gatewayError: undefined }
              return key
            }
            const stateNote = String(p.status ?? p.state ?? "") === "frozen" ? "（项目已冻结）" : ""
            lastError = `${p.name ?? urlId}${stateNote}：${probe.error}`
            break // 同一项目开发/生产同一把 AK，失败就换下一个项目
          } catch (error: any) {
            lastError = String(error?.message ?? error)
          }
        }
      }
    } catch (error: any) {
      lastError = String(error?.message ?? error)
    }
    account.meta = { ...(account.meta ?? {}), gatewayError: lastError || "未找到已开通 AI 服务的项目" }
    return null
  }

  private parseMeooPoints(data: any) {
    const accountInfo = data?.account ?? {}
    const available = num(accountInfo.availableBalance) ?? 0
    let nextExpiryAt: number | null = null
    for (const grant of Array.isArray(data?.activeGrants) ? data.activeGrants : []) {
      for (const detail of Array.isArray(grant?.grantDetails) ? grant.grantDetails : []) {
        if ((num(detail?.remainingAmount) ?? 0) <= 0) continue
        const date = typeof detail?.expiresDate === "string" ? Date.parse(detail.expiresDate) : NaN
        if (Number.isFinite(date) && (nextExpiryAt === null || date < nextExpiryAt)) nextExpiryAt = date
      }
    }
    return { available, nextExpiryAt }
  }

  private async fetchMeooPoints(account: StoredAccount): Promise<{ available: number; nextExpiryAt: number | null } | null> {
    if (account.credential.cookie) return this.fetchMeooCookiePoints(String(account.credential.cookie))
    const apiKey = String(account.credential.apiKey ?? "")
    if (apiKey) {
      const data = await this.meooControl(apiKey, "GET", "/open/v1/cli-compat/account/points")
      return this.parseMeooPoints(data)
    }
    if (account.credential.accessToken || account.credential.refreshToken) {
      const data = await this.meooOAuthControl(account, "GET", "/open/v1/cli-compat/account/points")
      return this.parseMeooPoints(data)
    }
    return null
  }

  /** 用控制面鉴权（API Key 或 OAuth token）补齐身份、项目、项目服务 AK、积分与模型。 */
  private async completeMeooControlAccount(account: StoredAccount, control: (method: string, path: string, body?: any) => Promise<any>): Promise<void> {
    const identity = await control("GET", "/open/v1/cli-compat/account/identity").catch(() => ({}))
    const name = String(identity?.name ?? "").trim()
    if (name) {
      if (!account.label || /^Meoo 秒悟 \d+$/.test(account.label)) account.label = name
      account.meta = { ...(account.meta ?? {}), userName: name }
    }
    const uid = String(identity?.user_id ?? identity?.userId ?? "").trim()
    if (uid) account.meta = { ...(account.meta ?? {}), uid }
    const identitySeed = uid || String(account.credential.openid ?? "") || createHash("sha1").update(String(account.credential.refreshToken || account.credential.apiKey || account.credential.serviceAk || account.id)).digest("hex").slice(0, 24)
    account.meta = { ...(account.meta ?? {}), identityKey: `meoo:${identitySeed}` }

    const readAk = (payload: any) => {
      const record = payload && typeof payload === "object" ? payload : {}
      const instance = record.instance && typeof record.instance === "object" ? record.instance : {}
      for (const candidate of [record.meooProjectApiKey, instance.meooProjectApiKey]) {
        if (typeof candidate === "string" && candidate.trim()) return candidate.trim()
      }
      return ""
    }
    const tryProject = async (projectId: string): Promise<{ ak: string; error: string }> => {
      let lastError = ""
      try {
        const ak = readAk(await control("GET", `/open/v1/cli-compat/projects/${encodeURIComponent(projectId)}/cloud/environment`))
        if (ak) return { ak, error: "" }
      } catch (error: any) {
        lastError = String(error?.message ?? error)
        if (/冻结|解冻|forbidden/i.test(lastError)) return { ak: "", error: lastError }
      }
      try {
        await control("POST", `/open/v1/cli-compat/projects/${encodeURIComponent(projectId)}/cloud`, { description: "c2a extra-channel AI 服务" })
      } catch (error: any) {
        lastError = String(error?.message ?? error)
      }
      try {
        const ak = readAk(await control("GET", `/open/v1/cli-compat/projects/${encodeURIComponent(projectId)}/cloud/environment`))
        if (ak) return { ak, error: "" }
        return { ak: "", error: lastError || "云环境未返回 meooProjectApiKey" }
      } catch (error: any) {
        return { ak: "", error: String(error?.message ?? error) || lastError }
      }
    }

    const candidates: string[] = []
    const pushCandidate = (id: string) => {
      const value = String(id ?? "").trim()
      if (value && !candidates.includes(value)) candidates.push(value)
    }
    pushCandidate(String(identity?.project_url_id ?? identity?.projectUrlId ?? "").trim())
    try {
      const data = await control("GET", "/open/v1/cli-compat/projects?page_size=50")
      const list = Array.isArray(data) ? data : Array.isArray(data?.list) ? data.list : Array.isArray(data?.items) ? data.items : Array.isArray(data?.projects) ? data.projects : []
      for (const row of list) {
        if (row && typeof (row.url_id ?? row.urlId) === "string") pushCandidate(String(row.url_id ?? row.urlId))
      }
    } catch {}
    if (candidates.length === 0) {
      const created = await control("POST", "/open/v1/cli-compat/projects", { name: "AI 服务" }).catch(() => null)
      pushCandidate(String(created?.url_id ?? created?.urlId ?? ""))
    }
    if (candidates.length === 0) throw new Error("Meoo 账号下没有可用项目，且自动创建失败")

    let projectId = ""
    let serviceAk = ""
    let lastError = ""
    for (const candidate of candidates) {
      const result = await tryProject(candidate)
      if (result.ak) {
        projectId = candidate
        serviceAk = result.ak
        break
      }
      lastError = result.error
    }
    // 已有项目的应用被冻结/不可用时，自动新建一个项目再尝试，避免卡死在旧项目。
    if (!serviceAk) {
      const created = await control("POST", "/open/v1/cli-compat/projects", { name: "AI 服务" }).catch((error: any) => {
        lastError = String(error?.message ?? error) || lastError
        return null
      })
      const createdId = String(created?.url_id ?? created?.urlId ?? "").trim()
      if (createdId && !candidates.includes(createdId)) {
        const result = await tryProject(createdId)
        if (result.ak) {
          projectId = createdId
          serviceAk = result.ak
        } else {
          lastError = result.error || lastError
        }
      }
    }
    if (!serviceAk) throw new Error(`Meoo 项目未开通可用的 AI 服务（${lastError || "未返回 meooProjectApiKey"}）；请在 meoo.com 解冻应用或发送「帮我开启云服务」后重试`)
    account.credential.serviceAk = serviceAk
    account.credential.projectUrlId = projectId
    account.meta = { ...(account.meta ?? {}), projectUrlId: projectId }
    const points = await this.fetchMeooPoints(account).catch(() => null)
    account.status = { ok: true, checkedAt: Date.now(), credits: points?.available ?? null, creditsUnit: "积分", nextExpiryAt: points?.nextExpiryAt ?? null }
    const models = await this.fetchMeooModels(account)
    if (models.length > 0) account.models = models
  }

  private async buildMeooCookieAccount(raw: string, label: string): Promise<StoredAccount> {
    const cookie = canonicalCookie(raw)
    const user = await this.fetchMeooCookieUser(cookie)
    if (!user.ok) throw new Error(user.error || "Meoo 网页 Cookie 无效或已过期，请重新从浏览器获取")
    const account: StoredAccount = {
      id: randomUUID().slice(0, 8),
      label: label || user.userName || `Meoo 秒悟 ${this.providerState("meoo").length + 1}`,
      credential: { cookie },
      enabled: true,
      addedAt: Date.now(),
      meta: { identityKey: `meoo:${user.userId}`, uid: user.userId, userName: user.userName },
    }
    const points = await this.fetchMeooCookiePoints(cookie).catch(() => null)
    const gatewayAk = await this.resolveMeooCookieGateway(account, user.userId)
    const gatewayError = gatewayAk ? undefined : `网页签到/积分可用；模型网关不可用：${String(account.meta?.gatewayError || "未找到已开通 AI 服务的项目")}`
    account.status = {
      ok: true,
      checkedAt: Date.now(),
      userName: user.userName,
      credits: points?.available ?? null,
      creditsUnit: "积分",
      nextExpiryAt: points?.nextExpiryAt ?? null,
      ...(gatewayError ? { error: gatewayError } : {}),
    }
    return account
  }

  private async buildMeooAccount(raw: string, label: string): Promise<StoredAccount> {
    const key = raw.trim()
    const isService = key.startsWith("meoo_project_service_v1.")
    const isControl = key.startsWith("meoo_ak_")
    if (!isService && !isControl && key.includes("=")) return this.buildMeooCookieAccount(key, label)
    if (!isService && !isControl) throw new Error("请粘贴 Meoo 网页 Cookie（含 login_oneday_ticket / oneday_sid）用于签到与积分，或点击「浏览器授权登录」，或填写 meoo_ak_… API Key")
    const account: StoredAccount = {
      id: randomUUID().slice(0, 8),
      label: label || `Meoo 秒悟 ${this.providerState("meoo").length + 1}`,
      credential: isService ? { serviceAk: key } : { apiKey: key },
      enabled: true,
      addedAt: Date.now(),
      meta: { identityKey: `meoo:${key.slice(0, 16)}` },
    }
    if (isControl) {
      await this.completeMeooControlAccount(account, (method, path, body) => this.meooControl(key, method, path, body))
    } else {
      const r = await fetchJson("https://api.meoo.host/meoo-ai/compatible-mode/v1/models", { headers: { authorization: `Bearer ${key}`, accept: "application/json" } })
      if (!r.ok) throw new Error(`项目服务 AK 校验失败（HTTP ${r.status}）`)
      const rows = Array.isArray(r.json?.data) ? r.json.data : Array.isArray(r.json?.models) ? r.json.models : Array.isArray(r.json) ? r.json : []
      account.models = rows.map((m: any) => (typeof m === "string" ? { id: m, name: m } : { id: String(m?.id ?? ""), name: String(m?.name ?? m?.id ?? "") })).filter((m: any) => m.id)
      account.status = { ok: true, checkedAt: Date.now(), credits: null, creditsUnit: "积分", nextExpiryAt: null }
    }
    return account
  }

  // ── 第三方渠道：联机浏览器扫码 / 网页登录（扫码或登录完成后自动取 Cookie 落库） ──

  private buildLingxiCookieFromBrowser(cookies: any[]): string | null {
    const wanted = ["wps_sid", "kso_sid", "uid"]
    const picked: Record<string, string> = {}
    for (const name of wanted) {
      const matches = (cookies || []).filter(
        (c) => c?.name === name && c?.value && /(^|\.)(wps\.cn|kdocs\.cn)$/i.test(String(c.domain || "").replace(/^\./, "")),
      )
      if (matches.length === 0) return null
      // 优先 .wps.cn 域（lingxi.wps.cn API 直接可用），其次 kdocs.cn
      matches.sort((a, b) => {
        const score = (c: any) => {
          const d = String(c.domain || "")
          if (d === ".wps.cn" || d === "wps.cn") return 3
          if (/wps\.cn$/i.test(d)) return 2
          return 1
        }
        return score(b) - score(a)
      })
      picked[name] = String(matches[0].value)
    }
    if (!picked.wps_sid || !picked.kso_sid || !picked.uid) return null
    return `kso_sid=${picked.kso_sid}; wps_sid=${picked.wps_sid}; uid=${picked.uid}`
  }

  private buildDumateCookieFromBrowser(cookies: any[]): string | null {
    const allow = new Set([
      "BDUSS",
      "BDUSS_BFESS",
      "PTOKEN",
      "STOKEN",
      "SAID",
      "BAIDUID",
      "BAIDUID_BFESS",
      "BIDUPSID",
      "H_PS_PSSID",
      "ZFY",
      "bce-user-info",
      "bce-sessionid",
      "bce-long-term-sessionid",
    ])
    const picked = new Map<string, string>()
    for (const cookie of cookies || []) {
      const name = String(cookie?.name || "")
      const value = String(cookie?.value || "")
      const domain = String(cookie?.domain || "").replace(/^\./, "")
      if (!name || !value || !allow.has(name)) continue
      if (!/(^|\.)(baidu\.com|dumate\.cn)$/i.test(domain)) continue
      if (!picked.has(name) || domain === "baidu.com" || domain === "dumate.cn") picked.set(name, value)
    }
    if (!picked.has("BDUSS") && !picked.has("bce-sessionid") && !picked.has("bce-long-term-sessionid")) return null
    return Array.from(picked.entries())
      .map(([k, v]) => `${k}=${v}`)
      .join("; ")
  }

  private stopBrowserLoginTimer(pending: ExtraBrowserPendingLogin) {
    if (pending.timer) {
      clearInterval(pending.timer)
      pending.timer = null
    }
  }

  private finishBrowserLogin(
    pending: ExtraBrowserPendingLogin,
    status: "success" | "error" | "cancelled",
    extra: { error?: string; accountId?: string } = {},
  ) {
    pending.status = status
    if (extra.error !== undefined) pending.error = extra.error
    if (extra.accountId !== undefined) pending.accountId = extra.accountId
    this.stopBrowserLoginTimer(pending)
    if (pending.port && this.remoteBrowser?.closeByPort) {
      try {
        this.remoteBrowser.closeByPort(pending.port)
      } catch {
        /* ignore */
      }
    }
  }

  async startExtraBrowserLogin(id: ExtraProviderId, label = "") {
    if (id !== "lingxi" && id !== "dumate" && id !== "meoo") throw new Error("该渠道不支持浏览器登录")
    await this.ensureLoaded()
    if (!this.remoteBrowser?.open) throw new Error("联机浏览器服务尚未就绪，请稍后重试")
    if (this.browserLogin && this.browserLogin.status === "waiting") {
      this.finishBrowserLogin(this.browserLogin, "cancelled")
    }
    const pending: ExtraBrowserPendingLogin = {
      id: `${id}-${Date.now()}`,
      provider: id,
      label: String(label ?? "").trim(),
      status: "waiting",
      url: "",
      startedAt: Date.now(),
      expiresAt: Date.now() + 5 * 60_000,
    }
    if (id === "lingxi") pending.url = "https://lingxi.wps.cn/"
    else if (id === "dumate") pending.url = "https://www.dumate.cn/app"
    else {
      // Meoo：OAuth 回调改走容器内部端口，联机浏览器在本机即可完成回调，无需用户粘贴。
      const internalPort = String(process.env.PORT || "8080")
      const meoo = this.startMeooLogin(pending.label, `http://127.0.0.1:${internalPort}`)
      pending.url = meoo.url
      pending.expiresAt = meoo.expiresAt
    }
    this.browserLogin = pending
    const displayName = id === "lingxi" ? "WPS 灵犀" : id === "dumate" ? "百度搭子" : "Meoo 秒悟"
    const opened = await this.remoteBrowser.open(pending.url, {
      provider: `extra:${id}`,
      accountId: `extra-login-${pending.id}`,
      label: pending.label || displayName,
    })
    if (!opened?.ok || !opened.port) {
      pending.status = "error"
      pending.error = String(opened?.error || "打开联机浏览器失败")
      return this.extraBrowserLoginState(id)
    }
    pending.port = opened.port
    pending.timer = setInterval(() => {
      void this.pollExtraBrowserLogin(pending.id).catch((error: any) => {
        this.logger?.warn?.(`[extra-channels] 浏览器登录轮询异常（${id}）：${String(error?.message ?? error)}`)
      })
    }, 1500)
    pending.timer.unref?.()
    this.logger?.info?.(`[extra-channels] 已启动联机浏览器登录 provider=${id} port=${opened.port}`)
    return this.extraBrowserLoginState(id)
  }

  private async pollExtraBrowserLogin(id: string) {
    const pending = this.browserLogin
    if (!pending || pending.id !== id || pending.status !== "waiting") return
    if (Date.now() > pending.expiresAt) {
      this.finishBrowserLogin(pending, "error", { error: "登录等待超时（5 分钟），请重新点击浏览器登录" })
      return
    }
    if (pending.provider === "meoo") {
      const state = this.meooLoginState()
      if (state.status === "success") {
        this.finishBrowserLogin(pending, "success", { accountId: (state as any).accountId })
      } else if (state.status === "error") {
        this.finishBrowserLogin(pending, "error", { error: (state as any).error || "Meoo 授权失败" })
      } else if (state.status === "cancelled") {
        this.finishBrowserLogin(pending, "cancelled")
      }
      return
    }
    if (!pending.port) return
    if ((pending.lastCheckAt || 0) + 2500 > Date.now()) return
    let cookies: any[]
    try {
      const session = this.remoteBrowser?.getSession?.(pending.port)
      if (!session) {
        pending.closedTicks = (pending.closedTicks || 0) + 1
        if (pending.closedTicks >= 2) this.finishBrowserLogin(pending, "error", { error: "登录窗口已关闭，请重新点击浏览器登录" })
        return
      }
      cookies = await this.remoteBrowser.getCookies(pending.port)
    } catch (error: any) {
      pending.closedTicks = (pending.closedTicks || 0) + 1
      pending.hint = String(error?.message ?? error)
      if (pending.closedTicks >= 3) this.finishBrowserLogin(pending, "error", { error: "登录窗口已关闭，请重新点击浏览器登录" })
      return
    }
    pending.closedTicks = 0
    pending.lastCheckAt = Date.now()

    if (pending.provider === "lingxi") {
      const cookie = this.buildLingxiCookieFromBrowser(cookies)
      if (!cookie) {
        pending.hint = "请在登录窗口完成 WPS 账号登录（扫码或手机号），登录成功后会自动绑定"
        return
      }
      try {
        const account = await this.buildLingxiAccount(cookie, pending.label)
        if (account.status?.ok === false) {
          pending.hint = account.status?.error || "登录态校验失败，请确认登录已完成"
          return
        }
        const saved = await this.saveResolvedAccount("lingxi", account, pending.label)
        this.logger?.info?.(`[extra-channels] WPS 灵犀浏览器登录成功 account=${saved.id} credits=${account.status?.credits ?? "?"}`)
        this.finishBrowserLogin(pending, "success", { accountId: saved.id })
      } catch (error: any) {
        pending.hint = String(error?.message ?? error)
      }
      return
    }

    if (pending.provider === "dumate") {
      const cookie = this.buildDumateCookieFromBrowser(cookies)
      if (!cookie) {
        pending.hint = "请在登录窗口完成百度账号登录（扫码或手机号），登录成功后会自动绑定"
        return
      }
      try {
        const account = await this.buildDumateAccount(cookie, pending.label)
        const saved = await this.saveResolvedAccount("dumate", account, pending.label)
        this.logger?.info?.(`[extra-channels] 百度搭子浏览器登录成功 account=${saved.id} credits=${account.status?.credits ?? "?"}`)
        this.finishBrowserLogin(pending, "success", { accountId: saved.id })
      } catch (error: any) {
        pending.hint = String(error?.message ?? error)
      }
    }
  }

  extraBrowserLoginState(id: ExtraProviderId) {
    const pending = this.browserLogin
    if (!pending || pending.provider !== id) return { status: "idle" as const }
    if (pending.status === "waiting" && Date.now() > pending.expiresAt) {
      this.finishBrowserLogin(pending, "error", { error: "登录等待超时（5 分钟），请重新点击浏览器登录" })
    }
    if ((pending.status === "success" || pending.status === "error" || pending.status === "cancelled") && pending.port) {
      // 结果已确定：再兜底回收一次浏览器进程
      try {
        this.remoteBrowser?.closeByPort?.(pending.port)
      } catch {
        /* ignore */
      }
    }
    return {
      status: pending.status,
      provider: pending.provider,
      url: pending.status === "waiting" ? pending.url : undefined,
      port: pending.port,
      accountId: pending.accountId,
      error: pending.error,
      hint: pending.hint,
      expiresAt: pending.expiresAt,
    }
  }

  cancelExtraBrowserLogin(id?: ExtraProviderId) {
    const pending = this.browserLogin
    if (!pending || (id && pending.provider !== id)) return { status: "idle" as const }
    if (pending.status === "waiting") this.finishBrowserLogin(pending, "cancelled")
    return this.extraBrowserLoginState(pending.provider)
  }

  // ── Meoo OAuth PKCE 浏览器授权 ────────────────────────────────────────────

  startMeooLogin(label = "", origin = "") {
    const base = /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/i.test(origin)
      ? origin.replace(/\/+$/, "")
      : `http://127.0.0.1:${process.env.DEVECO_PUBLIC_CALLBACK_PORT || "18720"}`
    const verifier = randomBytes(32).toString("base64url")
    const challenge = createHash("sha256").update(verifier).digest("base64url")
    const state = randomBytes(32).toString("base64url")
    const redirectUri = `${base}${MEOO_CALLBACK_PATH}`
    const authorize = new URL("/oauth/authorize", MEOO_BASE)
    authorize.searchParams.set("client_id", MEOO_CLIENT_ID)
    authorize.searchParams.set("redirect_uri", redirectUri)
    authorize.searchParams.set("response_type", "code")
    authorize.searchParams.set("scope", MEOO_OAUTH_SCOPE)
    authorize.searchParams.set("state", state)
    authorize.searchParams.set("code_challenge", challenge)
    authorize.searchParams.set("code_challenge_method", "S256")
    const expiresAt = Date.now() + 10 * 60_000
    this.meooPending = { state, verifier, redirectUri, label: String(label ?? "").trim(), status: "waiting", createdAt: Date.now(), expiresAt }
    return { status: "waiting", url: authorize.toString(), state, redirectUri, expiresAt }
  }

  meooLoginState() {
    const pending = this.meooPending
    if (!pending) return { status: "idle" as const }
    if (pending.status === "waiting" && Date.now() > pending.expiresAt) return { status: "error" as const, error: "浏览器授权等待超时（10 分钟），请重试" }
    return { status: pending.status, accountId: pending.accountId, error: pending.error, expiresAt: pending.expiresAt }
  }

  cancelMeooLogin() {
    if (this.meooPending) this.meooPending.status = "cancelled"
    return { status: "cancelled" as const }
  }

  private meooHtml(status: number, title: string, ok: boolean) {
    const safe = title.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c] as string))
    const html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${safe}</title></head><body style="font-family:system-ui,-apple-system,'Segoe UI',sans-serif;padding:48px 20px;text-align:center;color:#0f172a"><div style="max-width:520px;margin:0 auto;border:1px solid #e2e8f0;border-radius:12px;padding:28px;box-shadow:0 8px 24px rgba(15,23,42,.06)"><h2 style="margin:0 0 10px;color:${ok ? "#15803d" : "#dc2626"};font-size:20px">${safe}</h2><p style="margin:0;color:#64748b;font-size:14px">${ok ? "可以关闭此页面，返回渠道管理面板查看账号与积分。" : "请关闭此页面，回到渠道管理面板重新发起授权。"}</p></div></body></html>`
    return { status, html }
  }

  private async buildMeooOAuthAccount(token: any, label: string): Promise<StoredAccount> {
    if (typeof token?.access_token !== "string" || !token.access_token) throw new Error("OAuth 响应里没有 access_token")
    const account: StoredAccount = {
      id: randomUUID().slice(0, 8),
      label: label || `Meoo 秒悟 ${this.providerState("meoo").length + 1}`,
      credential: {
        accessToken: token.access_token,
        refreshToken: typeof token.refresh_token === "string" ? token.refresh_token : "",
        accessExpiresAt: Date.now() + (Number(token.expires_in) || 3600) * 1000,
        scope: token.scope ?? null,
        openid: token.openid ?? null,
      },
      enabled: true,
      addedAt: Date.now(),
      meta: {},
    }
    await this.completeMeooControlAccount(account, (method, path, body) => this.meooOAuthControl(account, method, path, body))
    return account
  }

  async handleMeooCallback(search: URLSearchParams): Promise<{ status: number; html: string }> {
    const pending = this.meooPending
    if (!pending) return this.meooHtml(400, "没有进行中的 Meoo 授权，请在渠道管理面板重新发起", false)
    if (pending.status === "success") return this.meooHtml(200, "Meoo 已授权成功，账号已绑定", true)
    if (Date.now() > pending.expiresAt) {
      pending.status = "error"
      pending.error = "授权已超时，请重试"
      return this.meooHtml(400, "Meoo 授权已超时，请重试", false)
    }
    const error = search.get("error")
    if (error) {
      pending.status = "error"
      pending.error = `${error}${search.get("error_description") ? `: ${search.get("error_description")}` : ""}`
      return this.meooHtml(400, `Meoo 授权被拒绝：${pending.error}`, false)
    }
    if (search.get("state") !== pending.state) return this.meooHtml(400, "state 校验失败：这个回调不属于本次登录，请重新发起授权", false)
    const code = search.get("code")
    if (!code) return this.meooHtml(400, "回调里缺少授权码，请重新发起授权", false)
    if (pending.status === "waiting") {
      pending.status = "error"
      try {
        const token = await this.meooTokenRequest({
          grant_type: "authorization_code",
          client_id: MEOO_CLIENT_ID,
          code,
          redirect_uri: pending.redirectUri,
          code_verifier: pending.verifier,
        })
        const account = await this.buildMeooOAuthAccount(token, pending.label)
        const saved = await this.saveResolvedAccount("meoo", account, pending.label)
        pending.status = "success"
        pending.accountId = saved.id
        pending.error = undefined
        return this.meooHtml(200, "Meoo 授权成功，账号已绑定", true)
      } catch (error: any) {
        pending.status = "error"
        pending.error = String(error?.message ?? error)
        return this.meooHtml(400, `Meoo 授权失败：${pending.error}`, false)
      }
    }
    return this.meooHtml(pending.status === "cancelled" ? 400 : 500, pending.error ?? "Meoo 授权未完成", false)
  }

  // ── FreeCode 直连（设备流 + DPoP） ────────────────────────────────────────

  async startFreeCodeLogin(label = "") {
    const mod = (globalThis as any).__c2aFreeCodeModule
    if (!mod) throw new Error("FreeCode 直连模块尚未初始化")
    const { startDeviceFlow, generateJwk } = mod
    const flow = await startDeviceFlow()
    const jwk = await generateJwk()
    this.freecodePending = {
      deviceCode: flow.deviceCode,
      jwk,
      expiresAt: Date.now() + flow.expiresIn * 1000,
      interval: Math.max(3, flow.interval || 5),
      userCode: flow.userCode,
      verificationUriComplete: flow.verificationUriComplete || flow.verificationUri,
      label,
    }
    this.startFreeCodePolling()
    return {
      status: "waiting",
      userCode: flow.userCode,
      verificationUri: flow.verificationUri,
      verificationUriComplete: flow.verificationUriComplete,
      expiresAt: this.freecodePending.expiresAt,
      interval: this.freecodePending.interval,
    }
  }

  private startFreeCodePolling() {
    if (this.freecodePollTimer) clearInterval(this.freecodePollTimer)
    this.freecodePollTimer = setInterval(() => {
      void this.pollFreeCodeOnce().catch(() => {})
    }, Math.max(3, this.freecodePending?.interval ?? 5) * 1000)
  }

  async pollFreeCodeOnce(): Promise<void> {
    const pending = this.freecodePending
    if (!pending) return
    if (Date.now() > pending.expiresAt) {
      this.freecodePending = null
      if (this.freecodePollTimer) clearInterval(this.freecodePollTimer)
      this.freecodePollTimer = null
      return
    }
    const mod = (globalThis as any).__c2aFreeCodeModule
    try {
      const tokens = await mod.pollDeviceToken(pending.deviceCode, pending.jwk)
      if (!tokens) return
      const account = await this.buildFreeCodeAccount(tokens, pending.jwk, pending.label)
      const list = this.providerState("freecode")
      list.push(account)
      await this.persist()
      this.freecodePending = { ...pending, completedAccountId: account.id } as any
      if (this.freecodePollTimer) clearInterval(this.freecodePollTimer)
      this.freecodePollTimer = null
    } catch (error: any) {
      this.freecodePending = { ...pending, error: String(error?.message ?? error) } as any
    }
  }

  freeCodeLoginState() {
    const pending: any = this.freecodePending
    if (!pending) return { status: "idle" }
    return {
      status: pending.completedAccountId ? "success" : pending.error ? "error" : "waiting",
      userCode: pending.userCode,
      verificationUriComplete: pending.verificationUriComplete,
      expiresAt: pending.expiresAt,
      accountId: pending.completedAccountId,
      error: pending.error,
    }
  }

  cancelFreeCodeLogin() {
    this.freecodePending = null
    if (this.freecodePollTimer) clearInterval(this.freecodePollTimer)
    this.freecodePollTimer = null
    return { status: "cancelled" }
  }

  private async buildFreeCodeAccount(tokens: any, jwk: any, label: string): Promise<StoredAccount> {
    const mod = (globalThis as any).__c2aFreeCodeModule
    const identity = mod.detectIdentity("")
    const machineIdentity = mod.encodeIdentity(identity)
    const account: StoredAccount = {
      id: randomUUID().slice(0, 8),
      label: label || `FreeCode ${this.providerState("freecode").length + 1}`,
      credential: {
        accessToken: tokens.accessToken,
        refreshToken: tokens.refreshToken,
        expiresAt: tokens.expiresAt || Date.now() + (tokens.expiresIn || 1800) * 1000,
        dpopJwk: jwk,
        machineIdentity,
        installId: randomUUID(),
      },
      enabled: true,
      addedAt: Date.now(),
      meta: { identityKey: `freecode:${randomUUID().slice(0, 12)}`, machineIdentity },
    }
    await this.refreshAccountInternal("freecode", account).catch((error: any) => {
      account.status = { ok: true, checkedAt: Date.now(), error: String(error?.message ?? error) }
    })
    return account
  }

  private freeCodeHeaders(account: StoredAccount, method: string, url: string, proof: string) {
    const cred = account.credential
    const platformName = process.platform === "win32" ? "windows" : process.platform === "darwin" ? "macos" : "linux"
    return {
      authorization: `DPoP ${cred.accessToken}`,
      dpop: proof,
      "content-type": "application/json",
      accept: "application/json",
      "user-agent": "FreeCode/0.1.0-rc.2037",
      "x-freecode-version": "0.1.0-rc.2037",
      "x-freecode-platform": platformName,
      "x-freecode-architecture": process.arch === "x64" ? "x64" : process.arch,
      "x-freecode-device-label": hostname() || "c2a",
      "x-freecode-timezone": "Asia/Shanghai",
      "x-freecode-installation": cred.installId ?? "",
      "x-freecode-machine-identity": cred.machineIdentity ?? "",
      "x-freecode-surface": "desktop",
    }
  }

  private async ensureFreeCodeToken(account: StoredAccount, force = false): Promise<void> {
    const cred = account.credential
    if (!force && cred.accessToken && cred.expiresAt - 60_000 > Date.now()) return
    const mod = (globalThis as any).__c2aFreeCodeModule
    if (!cred.refreshToken) throw new Error("FreeCode 登录已失效，请重新设备码登录")
    const tokens = await mod.refreshAccessToken(cred.refreshToken, cred.dpopJwk)
    cred.accessToken = tokens.accessToken
    cred.refreshToken = tokens.refreshToken || cred.refreshToken
    cred.expiresAt = tokens.expiresAt || Date.now() + (tokens.expiresIn || 1800) * 1000
    await this.persist()
  }

  private async fetchFreeCodeUsage(account: StoredAccount): Promise<number | null> {
    try {
      await this.ensureFreeCodeToken(account)
      const mod = (globalThis as any).__c2aFreeCodeModule
      const url = `${mod.API_ORIGIN}/api/workspace/usage`
      const proof = await mod.dpopProof(account.credential.dpopJwk, "GET", url, account.credential.accessToken)
      const r = await fetchJson(url, { headers: this.freeCodeHeaders(account, "GET", url, proof) })
      if (!r.ok) return null
      const j = r.json ?? {}
      const value = num(j?.remainingUSD ?? j?.shared?.remaining ?? j?.balance ?? j?.credit)
      return value
    } catch {
      return null
    }
  }

  private async fetchFreeCodeCatalog(account: StoredAccount) {
    await this.ensureFreeCodeToken(account)
    const mod = (globalThis as any).__c2aFreeCodeModule
    const url = `${mod.API_ORIGIN}/api/workspace/funded-models`
    const proof = await mod.dpopProof(account.credential.dpopJwk, "GET", url, account.credential.accessToken)
    const r = await fetchJson(url, { headers: this.freeCodeHeaders(account, "GET", url, proof) })
    if (!r.ok) throw new Error(`FreeCode 模型目录失败（HTTP ${r.status}）`)
    const rows = Array.isArray(r.json?.models) ? r.json.models : []
    return rows
      .map((m: any) => {
        const wireId = String(m?.id ?? "").trim()
        const preset = DEFAULT_MODELS.freecode.find((p) => p.wireId === wireId)
        if (!wireId) return null
        return {
          id: preset?.id ?? wireId,
          wireId,
          name: preset?.name ?? (typeof m.label === "string" && m.label.trim() ? m.label.trim() : wireId),
          vision: preset?.vision === true,
          context: preset?.context,
        }
      })
      .filter((m: any) => m !== null) as Array<{ id: string; wireId: string; name: string; vision?: boolean; context?: number }>
  }

  // ── 对话流 ────────────────────────────────────────────────────────────────

  pickAccount(id: ExtraProviderId): StoredAccount | null {
    const accounts = this.providerState(id).filter((a) => a.enabled !== false)
    if (accounts.length === 0) return null
    const index = (this.rotation[id] ?? 0) % accounts.length
    this.rotation[id] = (this.rotation[id] ?? 0) + 1
    return accounts[index]
  }

  findAccount(id: ExtraProviderId, modelId: string): StoredAccount | null {
    const accounts = this.providerState(id).filter((a) => a.enabled !== false && (a.models ?? []).some((m) => m.id === modelId))
    if (accounts.length === 0) return null
    const index = (this.rotation[id] ?? 0) % accounts.length
    this.rotation[id] = (this.rotation[id] ?? 0) + 1
    return accounts[index]
  }

  /** 供 LLM 适配器按渠道+模型取账号凭据；找不到返回 null。 */
  async prepareChatAccount(id: ExtraProviderId, modelId: string): Promise<StoredAccount | null> {
    await this.ensureLoaded()
    return this.findAccount(id, modelId) ?? this.pickAccount(id)
  }

  getLingxiClientFor(account: StoredAccount) {
    return this.lingxiClient(account)
  }

  async getDumateTokenFor(account: StoredAccount): Promise<string | null> {
    return this.getDumateToken(account.id, String(account.credential.cookie ?? ""))
  }

  async ensureFreeCodeTokenFor(account: StoredAccount): Promise<void> {
    await this.ensureFreeCodeToken(account)
  }

  freeCodeSignedHeaders(account: StoredAccount, method: string, url: string, proof: string) {
    return this.freeCodeHeaders(account, method, url, proof)
  }

  // ── 一键领取 / 自动签到 ───────────────────────────────────────────────────

  /** Meoo 每日登录积分（网页 Cookie 通道）：GET /api/mc/entitlement/init，幂等。 */
  async claimMeoo(account: StoredAccount) {
    const cookie = String(account.credential.cookie ?? "")
    if (!cookie) return { ok: true, already: true, points: 0, message: "该账号未保存网页 Cookie，无法领取网页每日积分" }
    const r = await fetchJson("https://meoo.com/api/mc/entitlement/init", { headers: this.meooWebHeaders(cookie), redirect: "manual" })
    if (r.status >= 300 && r.status < 400) return { ok: false, already: false, points: 0, message: "Meoo 网页 Cookie 已失效（被重定向到登录页），请重新从浏览器获取", error: `HTTP ${r.status}` }
    if (r.status === 401 || r.status === 403) return { ok: false, already: false, points: 0, message: "Meoo 网页 Cookie 已失效，请重新从浏览器获取", error: `HTTP ${r.status}` }
    if (!r.ok || r.json?.success === false) return { ok: false, already: false, points: 0, message: `Meoo 签到失败（HTTP ${r.status}）：${r.json?.error?.message ?? r.json?.message ?? r.text.slice(0, 100)}`, error: "business error" }
    const data = r.json?.data ?? {}
    const amount = Number(data.dailyLoginGrantAmount) || 0
    const balance = num(data.dailyLoginBalanceAfter)
    if (balance !== null) account.status = { ...(account.status ?? {}), credits: balance, creditsUnit: "积分" }
    if (data.dailyLoginGranted === true) return { ok: true, already: false, granted: true, points: amount, message: amount > 0 ? `签到成功，+${amount} 积分` : "签到成功" }
    if (data.dailyLoginSkipReason === "ALREADY_GRANTED_TODAY") return { ok: true, already: true, points: 0, message: "今日已领取" }
    return { ok: true, already: true, points: 0, message: `今日暂无可领取积分${data.dailyLoginSkipReason ? `（${data.dailyLoginSkipReason}）` : ""}` }
  }

  async claimAccount(id: ExtraProviderId, account: StoredAccount) {
    if (id === "lingxi") return this.claimLingxi(account)
    if (id === "dumate") return this.claimDumate(account)
    if (id === "meoo") return this.claimMeoo(account)
    return { ok: true, already: true, points: 0, message: "FreeCode 暂无每日签到接口" }
  }

  async claimProvider(id: ExtraProviderId) {
    await this.ensureLoaded()
    const accounts = this.providerState(id).filter((a) => a.enabled !== false)
    if (accounts.length === 0) return { ok: true, claimed: 0, already: 0, failed: 0, messages: [] as string[] }
    let claimed = 0
    let already = 0
    let failed = 0
    const messages: string[] = []
    for (const account of accounts) {
      const result: any = await this.claimAccount(id, account).catch((error: any) => ({ ok: false, message: String(error?.message ?? error) }))
      if (result.ok && result.already) {
        already += 1
        messages.push(`${account.label}: 今日已领`)
      } else if (result.ok) {
        claimed += 1
        messages.push(`${account.label}: ${result.message ?? "签到成功"}`)
      } else {
        failed += 1
        messages.push(`${account.label}: ${result.message ?? "签到失败"}`)
      }
      account.status = {
        ...(account.status ?? {}),
        checkin: {
          date: new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10),
          ok: result.ok === true,
          message: result.message ?? "",
          points: Number(result.points ?? 0) || 0,
          at: Date.now(),
        },
      }
    }
    await this.persist()
    const text = `${claimed} 个领取成功，${already} 个今日已领，${failed} 个失败`
    return { ok: failed === 0 || claimed > 0 || already > 0, claimed, already, failed, text, messages }
  }

  async claimOne(id: ExtraProviderId, accountId: string) {
    await this.ensureLoaded()
    const account = this.providerState(id).find((a) => a.id === accountId)
    if (!account) return { ok: false, error: "账号不存在" }
    const result: any = await this.claimAccount(id, account).catch((error: any) => ({ ok: false, message: String(error?.message ?? error) }))
    account.status = {
      ...(account.status ?? {}),
      checkin: {
        date: new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10),
        ok: result.ok === true,
        message: result.message ?? "",
        points: Number(result.points ?? 0) || 0,
        at: Date.now(),
      },
    }
    await this.persist()
    return result
  }

  /** 与上游 auto-checkin.json 的 3 时段 + 抖动对齐：只补失败渠道，成功/已领的当天不再重复。 */
  startAutoCheckin() {
    if (this.checkinTimer) return
    const tick = () => {
      void this.autoCheckinTick().catch((error) => this.logger?.warn?.("[extra-checkin]", String(error?.message ?? error)))
    }
    this.checkinTimer = setInterval(tick, 60_000)
    setTimeout(tick, 20_000)
  }

  private autoSlotState(now: Date) {
    let doc: any = null
    try {
      doc = JSON.parse(readFileSync(join(this.home, "jet-hub", "auto-checkin.json"), "utf8"))
    } catch {
      return null
    }
    if (!doc || doc.enabled === false) return null
    const times: string[] = Array.isArray(doc.times) ? doc.times : ["09:30", "14:30", "21:00"]
    const jitter = Number.isFinite(doc.jitterMinutes) ? Math.max(0, doc.jitterMinutes) : 120
    const utc8 = new Date(now.getTime() + 8 * 3600_000)
    const date = utc8.toISOString().slice(0, 10)
    let latest: { key: string; dueMs: number } | null = null
    for (const time of times) {
      const [hh, mm] = String(time).split(":").map((x) => Number(x))
      if (!Number.isFinite(hh) || !Number.isFinite(mm)) continue
      const base = Date.UTC(utc8.getUTCFullYear(), utc8.getUTCMonth(), utc8.getUTCDate(), hh - 8, mm, 0)
      // 每天每个时段稳定抖动（与上游按日期+时段的确定性偏移同思路），避免固定整点。
      const hash = createHash("sha1").update(`${date}#${time}`).digest()
      const offsetMin = jitter > 0 ? (hash.readUInt32BE(0) % (jitter * 2 + 1)) - jitter : 0
      const dueMs = base + offsetMin * 60_000
      if (now.getTime() >= dueMs) latest = { key: `${date}#${time}`, dueMs }
    }
    return latest
  }

  private async autoCheckinTick() {
    await this.ensureLoaded()
    const slot = this.autoSlotState(new Date())
    if (!slot) return
    if (!this.state.checkin) this.state.checkin = { providerSlots: {}, lastResults: {} }
    if (!this.state.checkin.providerSlots) this.state.checkin.providerSlots = {}
    if (!this.state.checkin.lastResults) this.state.checkin.lastResults = {}
    for (const provider of ["lingxi", "dumate", "meoo", "freecode"] as ExtraProviderId[]) {
      const accounts = this.providerState(provider).filter((a) => a.enabled !== false)
      if (accounts.length === 0) continue
      if (provider === "freecode") continue
      if (this.state.checkin.providerSlots[provider] === slot.key) continue
      const last = this.lastAttemptAt.get(`${provider}:${slot.key}`) ?? 0
      if (Date.now() - last < 30 * 60_000) continue
      this.lastAttemptAt.set(`${provider}:${slot.key}`, Date.now())
      const result = await this.claimProvider(provider)
      const text = result.failed > 0 && result.claimed === 0 && result.already === 0 ? `${result.failed} 个失败` : `${result.claimed} 个领取成功，${result.already} 个今日已领，${result.failed} 个失败`
      this.logger?.info?.(`[extra-checkin] ${provider}: ${text}`)
      // 只要没有失败就记水位线；失败的下个时段继续补。
      if (result.failed === 0) this.state.checkin.providerSlots[provider] = slot.key
      this.state.checkin.lastResults[provider] = text
      this.state.checkin.lastRunAt = Date.now()
      await this.persist()
      await this.appendCheckinLog(provider, text, slot.key).catch(() => {})
    }
  }

  private async appendCheckinLog(provider: string, text: string, slot: string) {
    const file = join(this.home, "jet-hub", "checkin-log.jsonl")
    const now = new Date()
    const utc8 = new Date(now.getTime() + 8 * 3600_000).toISOString().slice(0, 10)
    const line = JSON.stringify({
      at: now.getTime(),
      ts: now.toISOString(),
      source: "auto",
      provider,
      text,
      status: text.includes("失败") && !text.includes("领取成功") ? "error" : "ok",
      date: utc8,
      slot,
    })
    await mkdir(dirname(file), { recursive: true })
    await appendFile(file, `${line}\n`, "utf8")
  }

  async checkinStatus() {
    await this.ensureLoaded()
    return {
      enabled: true,
      providerSlots: this.state.checkin?.providerSlots ?? {},
      lastResults: this.state.checkin?.lastResults ?? {},
      lastRunAt: this.state.checkin?.lastRunAt ?? 0,
    }
  }
}

// ── 模块初始化（vendor 动态 import 只做一次） ───────────────────────────────

let initPromise: Promise<void> | null = null
export function initExtraChannelVendors(logger?: any): Promise<void> {
  if (!initPromise) {
    initPromise = (async () => {
      // @ts-ignore vendored ESM
      const lingxi = await import("./vendor/lingxi/lingxi-http.js")
      ;(globalThis as any).__c2aLingxiModule = lingxi
      // @ts-ignore vendored ESM
      const dpop = await import("./vendor/freecode/dpop.mjs")
      // @ts-ignore vendored ESM
      const deviceflow = await import("./vendor/freecode/deviceflow.mjs")
      // @ts-ignore vendored ESM
      const identity = await import("./vendor/freecode/identity.mjs")
      // @ts-ignore vendored ESM
      const constants = await import("./vendor/freecode/constants.mjs")
      ;(globalThis as any).__c2aFreeCodeModule = { ...dpop, ...deviceflow, ...identity, ...constants }
    })().catch((error) => {
      initPromise = null
      throw error
    })
  }
  return initPromise
}