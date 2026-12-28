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
  { id: "meoo", name: "Meoo 秒悟", credentialKind: "apiKey", hint: "粘贴 meoo_ak_… 控制面 API Key（或 meoo_project_service_v1.… 项目服务 AK）" },
  { id: "dumate", name: "百度搭子", credentialKind: "cookie", hint: "粘贴 www.dumate.cn 登录 Cookie（需含 BDUSS）" },
]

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
  private checkinTimer: any = null
  private lastAttemptAt = new Map<string, number>()
  private rotation: Record<string, number> = {}
  private logger: any
  private home: string

  constructor(options: { home: string; logger?: any }) {
    this.home = options.home
    this.logger = options.logger ?? {}
    this.stateFile = join(options.home, "extra-channels.json")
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

  async addAccount(id: ExtraProviderId, input: { credential?: string; label?: string }): Promise<any> {
    await this.ensureLoaded()
    const raw = String(input?.credential ?? "").trim()
    const label = String(input?.label ?? "").trim()
    if (!raw) throw new Error("凭据不能为空")

    let account: StoredAccount
    if (id === "lingxi") account = await this.buildLingxiAccount(raw, label)
    else if (id === "dumate") account = await this.buildDumateAccount(raw, label)
    else if (id === "meoo") account = await this.buildMeooAccount(raw, label)
    else throw new Error("FreeCode 请使用设备码登录")

    const list = this.providerState(id)
    const same = list.find((a) => a.meta?.identityKey && a.meta.identityKey === account.meta?.identityKey)
    if (same) {
      same.credential = account.credential
      same.meta = { ...same.meta, ...account.meta }
      same.status = account.status
      same.models = account.models
      same.enabled = true
      if (label) same.label = label
      account = same
    } else {
      list.push(account)
    }
    await this.persist()
    return { ok: true, account: this.redact(account) }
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
      const info = await this.fetchDumateUser(cookie)
      const quota = await this.fetchDumateQuota(cookie)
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
      const models = await this.fetchMeooModels(account)
      if (models.length > 0) account.models = models
      if (account.credential.apiKey) {
        const points = await this.fetchMeooPoints(account)
        account.status = { ...(account.status ?? {}), ok: true, checkedAt: Date.now(), credits: points?.available ?? null, creditsUnit: "积分", nextExpiryAt: points?.nextExpiryAt ?? null, error: undefined }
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

  private async buildDumateAccount(raw: string, label: string): Promise<StoredAccount> {
    const cookie = canonicalCookie(raw)
    const map = cookieMap(cookie)
    if (!map.BDUSS) throw new Error("Cookie 缺少 BDUSS，请先在 www.dumate.cn 登录百度账号")
    const account: StoredAccount = {
      id: randomUUID().slice(0, 8),
      label: label || `百度搭子 ${this.providerState("dumate").length + 1}`,
      credential: { cookie },
      enabled: true,
      addedAt: Date.now(),
      meta: { identityKey: `dumate:${createHash("sha1").update(map.BDUSS).digest("hex").slice(0, 16)}` },
    }
    const info = await this.fetchDumateUser(cookie)
    if (!info.ok) throw new Error(info.error || "Cookie 已失效，请重新登录百度搭子")
    account.meta.userName = info.name
    if (info.uid) account.meta.uid = info.uid
    account.label = label || info.name || account.label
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

  private async fetchDumateQuota(cookie: string) {
    let r = await fetchJson("https://console.bce.baidu.com/api/dumate/points/quota_overview?clientType=desktop&timezone=Asia%2FShanghai&ignoreLoginBonus=true", { headers: this.dumateHeaders(cookie) })
    if (!r.ok) r = await fetchJson("https://www.dumate.cn/api/dumate/points/quota_overview?clientType=desktop&timezone=Asia%2FShanghai&ignoreLoginBonus=true", { headers: this.dumateHeaders(cookie) })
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

  async claimDumate(account: StoredAccount) {
    const cookie = String(account.credential.cookie ?? "")
    const statusRes = await fetchJson("https://www.dumate.cn/api/dumate/points/loginBonusInfo", { headers: this.dumateHeaders(cookie) })
    if (!statusRes.ok || statusRes.json?.success === false) {
      return { ok: false, message: `读取签到状态失败（HTTP ${statusRes.status}）`, error: String(statusRes.json?.message ?? "") }
    }
    const info = statusRes.json?.result ?? {}
    const days: string[] = Array.isArray(info.signInDays) ? info.signInDays.filter((d: any) => typeof d === "string") : []
    const today = new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10)
    if (info.hasIssued === true || days.includes(today)) {
      return { ok: true, already: true, points: 0, message: info.issuedToast || "今日已签到" }
    }
    const before = num(info.totalPoints) ?? 0
    const claim = await fetchJson("https://console.bce.baidu.com/api/dumate/points/loginBonus", {
      method: "POST",
      headers: this.dumateHeaders(cookie, { "content-type": "application/json" }),
      body: "{}",
    })
    if (!claim.ok || claim.json?.success === false) {
      return { ok: false, message: `签到失败（HTTP ${claim.status}）`, error: String(claim.json?.message ?? claim.text?.slice(0, 120)) }
    }
    const afterRes = await fetchJson("https://www.dumate.cn/api/dumate/points/loginBonusInfo", { headers: this.dumateHeaders(cookie) })
    const after = afterRes.json?.result ?? {}
    const delta = Math.max(0, (num(after.totalPoints) ?? before) - before)
    const toastPoints = Number((/已领取\s*(\d+)/.exec(String(after.issuedToast ?? "")) ?? [])[1] ?? 0) || 0
    const points = delta > 0 ? delta : toastPoints
    return { ok: true, already: false, granted: true, points, message: points > 0 ? `签到成功，+${points} 积分` : "签到成功" }
  }

  // ── Meoo 秒悟 ─────────────────────────────────────────────────────────────

  private meooControlHeaders(apiKey: string) {
    return {
      accept: "application/json",
      "content-type": "application/json",
      "x-meoo-client": "cli",
      "x-meoo-cli-version": "0.5.6",
      authorization: `Bearer ${apiKey}`,
    }
  }

  private async meooControl(apiKey: string, method: string, path: string, body?: any) {
    const r = await fetchJson(`https://meoo.com${path}`, {
      method,
      headers: this.meooControlHeaders(apiKey),
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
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

  private async fetchMeooPoints(account: StoredAccount) {
    const apiKey = String(account.credential.apiKey ?? "")
    if (!apiKey) return null
    const data = await this.meooControl(apiKey, "GET", "/open/v1/cli-compat/account/points")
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

  private async buildMeooAccount(raw: string, label: string): Promise<StoredAccount> {
    const key = raw.trim()
    const isService = key.startsWith("meoo_project_service_v1.")
    const isControl = key.startsWith("meoo_ak_")
    if (!isService && !isControl) throw new Error("请填写 meoo_ak_… 控制面 API Key（或 meoo_project_service_v1.… 项目服务 AK）")
    const account: StoredAccount = {
      id: randomUUID().slice(0, 8),
      label: label || `Meoo 秒悟 ${this.providerState("meoo").length + 1}`,
      credential: isService ? { serviceAk: key } : { apiKey: key },
      enabled: true,
      addedAt: Date.now(),
      meta: { identityKey: `meoo:${key.slice(0, 16)}` },
    }
    if (isControl) {
      const identity = await this.meooControl(key, "GET", "/open/v1/cli-compat/account/identity").catch(() => ({}))
      const name = String(identity?.name ?? "").trim()
      if (name) {
        account.label = label || name
        account.meta.userName = name
      }
      let projectId = String(identity?.project_url_id ?? identity?.projectUrlId ?? "").trim()
      if (!projectId) {
        const data = await this.meooControl(key, "GET", "/open/v1/cli-compat/projects?page_size=50")
        const list = Array.isArray(data) ? data : Array.isArray(data?.list) ? data.list : Array.isArray(data?.items) ? data.items : Array.isArray(data?.projects) ? data.projects : []
        const first = list.find((x: any) => x && typeof (x.url_id ?? x.urlId) === "string")
        projectId = String(first?.url_id ?? first?.urlId ?? "").trim()
        if (!projectId) {
          const created = await this.meooControl(key, "POST", "/open/v1/cli-compat/projects", { name: "AI 服务" })
          projectId = String(created?.url_id ?? created?.urlId ?? "").trim()
        }
      }
      if (!projectId) throw new Error("Meoo 账号下没有可用项目，且自动创建失败")
      const readAk = (payload: any) => {
        const instance = payload?.instance ?? {}
        for (const candidate of [payload?.meooProjectApiKey, instance?.meooProjectApiKey]) {
          if (typeof candidate === "string" && candidate.trim()) return candidate.trim()
        }
        return ""
      }
      let serviceAk = ""
      try {
        serviceAk = readAk(await this.meooControl(key, "GET", `/open/v1/cli-compat/projects/${encodeURIComponent(projectId)}/cloud/environment`))
      } catch {
        serviceAk = ""
      }
      if (!serviceAk) {
        await this.meooControl(key, "POST", `/open/v1/cli-compat/projects/${encodeURIComponent(projectId)}/cloud`, { description: "c2a extra-channel AI 服务" }).catch(() => null)
        serviceAk = readAk(await this.meooControl(key, "GET", `/open/v1/cli-compat/projects/${encodeURIComponent(projectId)}/cloud/environment`))
      }
      if (!serviceAk) throw new Error(`项目 ${projectId} 尚未开通 Meoo AI 服务，请先在 meoo.com 该项目中发送「帮我开启云服务」`)
      account.credential.serviceAk = serviceAk
      account.credential.projectUrlId = projectId
      account.meta.projectUrlId = projectId
      const points = await this.fetchMeooPoints(account).catch(() => null)
      account.status = { ok: true, checkedAt: Date.now(), credits: points?.available ?? null, creditsUnit: "积分", nextExpiryAt: points?.nextExpiryAt ?? null }
      const models = await this.fetchMeooModels(account)
      if (models.length > 0) account.models = models
    } else {
      const r = await fetchJson("https://api.meoo.host/meoo-ai/compatible-mode/v1/models", { headers: { authorization: `Bearer ${key}`, accept: "application/json" } })
      if (!r.ok) throw new Error(`项目服务 AK 校验失败（HTTP ${r.status}）`)
      const rows = Array.isArray(r.json?.data) ? r.json.data : Array.isArray(r.json?.models) ? r.json.models : Array.isArray(r.json) ? r.json : []
      account.models = rows.map((m: any) => (typeof m === "string" ? { id: m, name: m } : { id: String(m?.id ?? ""), name: String(m?.name ?? m?.id ?? "") })).filter((m: any) => m.id)
      account.status = { ok: true, checkedAt: Date.now(), credits: null, creditsUnit: "积分", nextExpiryAt: null }
    }
    return account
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

  async claimAccount(id: ExtraProviderId, account: StoredAccount) {
    if (id === "lingxi") return this.claimLingxi(account)
    if (id === "dumate") return this.claimDumate(account)
    if (id === "meoo") return { ok: true, already: true, points: 0, message: "该渠道暂无每日签到接口" }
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
      if (provider === "meoo" || provider === "freecode") continue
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