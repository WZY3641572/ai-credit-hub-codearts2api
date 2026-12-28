/**
 * 渠道管理页的第三方渠道（FreeCode / WPS 灵犀 / Meoo 秒悟 / 百度搭子）。
 *
 * 交互与上游原生渠道保持一致：
 * - 左侧入口按「已打开 / 已关闭」分组，并使用与上游相同的拼音排序规则；
 * - 点击后在主内容区打开完整详情页（不压暗侧栏、不遮挡顶部积分带），
 *   提供「账号管理 / 可用模型」双 Tab、摘要指标、账号卡片与模型目录；
 * - 凭据只提交给本机网关 `/admin/extra/api`，不在面板回显。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { createPortal } from "react-dom"

import {
  addExtraAccount,
  cancelExtraBrowserLogin,
  cancelFreeCodeLogin,
  claimExtraAccount,
  claimExtraProvider,
  deleteExtraAccount,
  getExtraAccounts,
  getExtraModels,
  getExtraProviders,
  pollExtraBrowserLogin,
  pollFreeCodeLogin,
  refreshExtraAccount,
  startExtraBrowserLogin,
  startFreeCodeLogin,
  updateExtraAccount,
  updateExtraSettings,
  type ExtraAccount,
  type ExtraBrowserLoginState,
  type ExtraFreeCodeLoginState,
  type ExtraModel,
  type ExtraProviderId,
  type ExtraProviderSummary,
} from "../../api/extra-channels"
import { useChannelLayoutHost } from "./useChannelLayoutHost"
import styles from "./ExtraChannels.module.less"

type Tab = "account" | "models"

const META: Record<ExtraProviderId, { name: string; short: string; color: string; desc: string }> = {
  freecode: { name: "FreeCode", short: "FC", color: "#2563eb", desc: "官方设备码登录的 AI 编程助手" },
  lingxi: { name: "WPS 灵犀", short: "灵", color: "#e11d48", desc: "WPS 灵犀 · 支持多账号积分与每日签到" },
  meoo: { name: "Meoo 秒悟", short: "M", color: "#7c3aed", desc: "Meoo 秒悟 · 支持浏览器 OAuth 或 Cookie / API Key" },
  dumate: { name: "百度搭子", short: "搭", color: "#0ea5e9", desc: "百度搭子 · 支持网页 Cookie 与桌面版导入" },
}
const ORDER: ExtraProviderId[] = ["freecode", "lingxi", "meoo", "dumate"]

const railCollator = (() => {
  try {
    const c = new Intl.Collator("zh-CN-u-co-pinyin", { numeric: true, sensitivity: "base" })
    return c.resolvedOptions().collation === "pinyin" ? c : new Intl.Collator("zh-CN", { numeric: true, sensitivity: "base" })
  } catch {
    return new Intl.Collator("zh-CN", { numeric: true, sensitivity: "base" })
  }
})()

/** 与上游 railName 同口径：去掉末尾括号说明（如「(字节)」「(国际版)」）。 */
function railName(label: string): string {
  const normalized = String(label ?? "").normalize("NFKC").trim()
  return (normalized || "").replace(/\s*\([^()]*\)$/, "").replace(/\s+国际站$/, "")
}

function railRegionRank(label: string): number {
  const text = String(label ?? "")
  if (/国际[版站]/.test(text)) return 2
  if (/[（(]\s*(中国版|国内版)\s*[)）]/.test(text)) return 0
  return 1
}

/**
 * 与上游 railInitial 同口径的拼音首字母桶。
 *
 * Chromium 的 zh-CN pinyin collator 会把汉字整体排在拉丁字母前，直接 compare
 * 全名会让「百度搭子」跑到「Accio」前面。这里沿用上游做法：先比首字母桶
 * （A/B/C/...），同桶内再比完整名称。首字母桶用每个拼音段的最小代表字做边界，
 * 避免把整张拼音表打进前端。
 */
const PINYIN_INITIAL_BOUNDARIES: ReadonlyArray<readonly [string, string]> = [
  ["A", "阿"],
  ["B", "八"],
  ["C", "擦"],
  ["D", "搭"],
  ["E", "蛾"],
  ["F", "发"],
  ["G", "噶"],
  ["H", "哈"],
  ["J", "击"],
  ["K", "喀"],
  ["L", "拉"],
  ["M", "妈"],
  ["N", "拿"],
  ["O", "哦"],
  ["P", "啪"],
  ["Q", "期"],
  ["R", "然"],
  ["S", "撒"],
  ["T", "他"],
  ["W", "挖"],
  ["X", "昔"],
  ["Y", "压"],
  ["Z", "匝"],
]

function railInitial(label: string): string {
  const normalized = String(label ?? "").normalize("NFKC").trim()
  const first = Array.from(normalized)[0] ?? ""
  if (!first) return ""
  if (/\p{Script=Han}/u.test(first)) {
    let bucket = ""
    for (const [letter, boundary] of PINYIN_INITIAL_BOUNDARIES) {
      if (railCollator.compare(first, boundary) < 0) break
      bucket = letter
    }
    return bucket || first
  }
  const digits = /^[0-9]+/.exec(normalized)
  return digits ? digits[0] : first.toUpperCase()
}

function compareRailKeys(a: { label: string; id: string }, b: { label: string; id: string }): number {
  const left = railName(a.label)
  const right = railName(b.label)
  return (
    railCollator.compare(railInitial(left), railInitial(right)) ||
    railCollator.compare(left, right) ||
    railRegionRank(a.label) - railRegionRank(b.label) ||
    railCollator.compare(a.id, b.id)
  )
}

function providerClosed(summary?: ExtraProviderSummary): boolean {
  if (!summary) return false
  if (summary.enabled === false) return true
  return summary.accounts > 0 && summary.activeAccounts === 0
}

function fmtTime(ms?: number | null): string {
  if (!ms) return "—"
  return new Date(ms).toLocaleString("zh-CN", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" })
}

function fmtCredits(value?: number | null, unit?: string): string {
  if (value === null || value === undefined) return "—"
  const text = Number.isFinite(value) ? value.toLocaleString("zh-CN", { maximumFractionDigits: 2 }) : "—"
  return unit === "USD" ? `$${text}` : `${text} ${unit ?? ""}`.trim()
}

function localDateKey(date = new Date()): string {
  const y = date.getFullYear()
  const m = String(date.getMonth() + 1).padStart(2, "0")
  const d = String(date.getDate()).padStart(2, "0")
  return `${y}-${m}-${d}`
}

function sumCredits(accounts: ExtraAccount[]): string {
  const buckets = new Map<string, number>()
  for (const account of accounts) {
    const value = account.status?.credits
    if (typeof value !== "number" || !Number.isFinite(value)) continue
    const unit = account.status?.creditsUnit ?? ""
    buckets.set(unit, (buckets.get(unit) ?? 0) + value)
  }
  if (buckets.size === 0) return "—"
  return [...buckets.entries()]
    .map(([unit, value]) => fmtCredits(value, unit))
    .join(" / ")
}

export function ExtraChannels() {
  const [providers, setProviders] = useState<ExtraProviderSummary[]>([])
  const [openId, setOpenId] = useState<ExtraProviderId | null>(null)
  const [tab, setTab] = useState<Tab>("account")
  const [accounts, setAccounts] = useState<ExtraAccount[]>([])
  const [models, setModels] = useState<ExtraModel[]>([])
  const [detailLoading, setDetailLoading] = useState(false)
  const [detailTick, setDetailTick] = useState(0)
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState<{ tone: "ok" | "warn" | "error"; text: string } | null>(null)
  const [label, setLabel] = useState("")
  const [credential, setCredential] = useState("")
  const [addOpen, setAddOpen] = useState(false)
  const [modelQ, setModelQ] = useState("")
  const [freeLogin, setFreeLogin] = useState<ExtraFreeCodeLoginState | null>(null)
  const [browserLogin, setBrowserLogin] = useState<ExtraBrowserLoginState | null>(null)
  const panelHost = useChannelLayoutHost()
  const panelRef = useRef<HTMLDivElement | null>(null)

  const reloadDetail = useCallback(() => setDetailTick((n) => n + 1), [])

  const loadProviders = useCallback(async () => {
    try {
      const result = await getExtraProviders()
      setProviders(result.providers ?? [])
    } catch (error: any) {
      setNotice({ tone: "error", text: String(error?.message ?? error) })
    }
  }, [])

  useEffect(() => {
    void loadProviders()
    const timer = window.setInterval(() => void loadProviders(), 20_000)
    return () => window.clearInterval(timer)
  }, [loadProviders])

  useEffect(() => {
    if (!openId) return
    let alive = true
    setDetailLoading(true)
    setAccounts([])
    setModels([])
    Promise.all([getExtraAccounts(openId), getExtraModels(openId)])
      .then(([accountResult, modelResult]) => {
        if (!alive) return
        setAccounts(accountResult.accounts ?? [])
        setModels(modelResult.models ?? [])
      })
      .catch((error: any) => {
        if (alive) setNotice({ tone: "error", text: String(error?.message ?? error) })
      })
      .finally(() => {
        if (alive) setDetailLoading(false)
      })
    return () => {
      alive = false
    }
  }, [openId, detailTick])

  // ── 左侧 rail 入口：按上游同样规则插入「已打开 / 已关闭」分组并排序 ──
  const railHostsRef = useRef<Record<ExtraProviderId, HTMLDivElement> | null>(null)
  if (!railHostsRef.current && typeof document !== "undefined") {
    const hosts = {} as Record<ExtraProviderId, HTMLDivElement>
    for (const id of ORDER) {
      const host = document.createElement("div")
      host.className = "dim-jh-providerRow"
      host.setAttribute("data-extra-channel", id)
      hosts[id] = host
    }
    railHostsRef.current = hosts
  }

  useEffect(() => {
    const hosts = railHostsRef.current
    return () => {
      if (!hosts) return
      for (const id of ORDER) hosts[id].remove()
    }
  }, [])

  useEffect(() => {
    const hosts = railHostsRef.current
    if (!hosts) return
    let observer: MutationObserver | null = null
    let timer: number | null = null
    let ensureTimer: number | null = null
    let retryTimer: number | null = null

    const summaryMap = new Map(providers.map((p) => [p.id, p]))

    type RailRow = {
      id: string
      closed: boolean
      target: HTMLElement
      key: { id: string; label: string }
      el: HTMLElement
      managed: boolean
    }

    const rowElementOf = (el: Element): HTMLElement | null => {
      if (!(el instanceof HTMLElement)) return null
      if (el.classList.contains("dim-jh-providerRow")) return el
      const inner = el.querySelector(":scope > .dim-jh-providerRow")
      return inner instanceof HTMLElement ? inner : null
    }

    const rowKeyOf = (el: Element): { label: string; id: string } | null => {
      const rowEl = rowElementOf(el)
      if (!rowEl) return null
      const extraId = rowEl.getAttribute("data-extra-channel") as ExtraProviderId | null
      if (extraId) {
        return { id: extraId, label: summaryMap.get(extraId)?.name ?? META[extraId].name }
      }
      if (rowEl.hasAttribute("data-deveco")) {
        const label = rowEl.querySelector(".dim-jh-providerLabel strong")?.textContent?.trim() || "DevEco"
        return { id: "deveco", label }
      }
      const providerId = rowEl.getAttribute("data-provider")
      if (providerId) {
        const label = rowEl.querySelector(".dim-jh-providerLabel strong")?.textContent?.trim() || providerId
        return { id: providerId, label }
      }
      return null
    }

    const groupByTitle = (rail: HTMLElement, prefix: string): HTMLElement | null => {
      for (const group of Array.from(rail.querySelectorAll<HTMLElement>(".dim-jh-railGroup"))) {
        const title = group.querySelector(":scope > .dim-jh-railGroupTitle")?.textContent ?? ""
        if (title.startsWith(prefix)) return group
      }
      return null
    }

    const layoutRail = () => {
      const rail = document.querySelector<HTMLElement>("#admin-root .dim-jh-railScroll")
      if (!rail) return
      const openGroup = groupByTitle(rail, "已打开")
      const closedGroup = groupByTitle(rail, "已关闭")
      const flat = !openGroup && !closedGroup

      const desired: RailRow[] = ORDER.map((id) => {
        const summary = summaryMap.get(id)
        const closed = providerClosed(summary)
        const target = flat ? rail : (closed ? closedGroup : openGroup) ?? rail
        return {
          id,
          closed,
          target,
          key: { id, label: summary?.name ?? META[id].name },
          el: hosts[id],
          managed: true,
        }
      })

      // DevEco 也是外挂入口（包了一层无类名容器），一起排到同一套顺序里，
      // 避免出现「百度搭子 → 今天 → … → DevEco」这种末尾乱序。
      const devecoRow = rail.querySelector<HTMLElement>(".dim-jh-providerRow[data-deveco]")
      if (devecoRow) {
        let outer: HTMLElement = devecoRow
        while (
          outer.parentElement &&
          outer.parentElement !== rail &&
          !outer.parentElement.classList.contains("dim-jh-railGroup")
        ) {
          outer = outer.parentElement
        }
        const key = rowKeyOf(outer)
        if (key && outer.parentElement && outer.parentElement !== rail) {
          desired.push({
            id: "deveco",
            closed: false,
            target: outer.parentElement,
            key,
            el: outer,
            managed: false,
          })
        }
      }

      for (const row of desired) {
        if (!row.managed) continue
        const className = row.closed ? "dim-jh-providerRow dim-jh-providerRowClosed" : "dim-jh-providerRow"
        if (row.el.className !== className) row.el.className = className
      }

      // 先确保所有入口都在目标分组里，再按与上游一致的规则插到正确位置。
      const sorted = [...desired].sort((a, b) => compareRailKeys(a.key, b.key))
      for (const row of sorted) {
        if (row.el.parentElement !== row.target) row.target.appendChild(row.el)
        const siblings = Array.from(row.target.children).filter(
          (child): child is HTMLElement => child instanceof HTMLElement && rowElementOf(child) !== null && child !== row.el,
        )
        const next = siblings.find((child) => {
          const key = rowKeyOf(child)
          return key ? compareRailKeys(key, row.key) > 0 : false
        })
        if (next) {
          if (row.el.nextElementSibling !== next) row.target.insertBefore(row.el, next)
        } else if (row.el.nextElementSibling !== null) {
          row.target.appendChild(row.el)
        }
      }

      // 分组标题里的数量把第三方渠道也算进去，避免出现「已打开 (5)」下面却有 9 行。
      for (const [group, titlePrefix] of [
        [openGroup, "已打开"],
        [closedGroup, "已关闭"],
      ] as const) {
        if (!group) continue
        const count = Array.from(group.children).filter((child) => rowElementOf(child) !== null).length
        const titleEl = group.querySelector<HTMLElement>(":scope > .dim-jh-railGroupTitle")
        if (!titleEl) continue
        const nextText = `${titlePrefix} (${count})`
        if (titleEl.textContent !== nextText) titleEl.textContent = nextText
      }
    }

    const scheduleLayout = () => {
      if (ensureTimer !== null) return
      ensureTimer = window.setTimeout(() => {
        ensureTimer = null
        layoutRail()
      }, 60)
    }

    const attachObserver = () => {
      if (observer) return
      const rail = document.querySelector<HTMLElement>("#admin-root .dim-jh-railScroll")
      if (!rail) return
      observer = new MutationObserver(scheduleLayout)
      observer.observe(rail, { childList: true, subtree: true, characterData: true })
    }

    layoutRail()
    attachObserver()
    if (!observer) {
      retryTimer = window.setInterval(() => {
        attachObserver()
        if (observer && retryTimer !== null) {
          window.clearInterval(retryTimer)
          retryTimer = null
        }
        scheduleLayout()
      }, 500)
    }
    timer = window.setInterval(scheduleLayout, 3000)

    return () => {
      observer?.disconnect()
      if (timer !== null) window.clearInterval(timer)
      if (retryTimer !== null) window.clearInterval(retryTimer)
      if (ensureTimer !== null) window.clearTimeout(ensureTimer)
    }
  }, [providers])

  // 打开第三方渠道时隐藏原生主面板、取消原生行的选中高亮（避免同时出现两个选中项）。
  useEffect(() => {
    const root = document.getElementById("admin-root")
    if (!root) return
    if (openId) root.setAttribute("data-extra-open", openId)
    else root.removeAttribute("data-extra-open")
    return () => {
      root.removeAttribute("data-extra-open")
    }
  }, [openId])

  // 点击左侧原生渠道行时关闭第三方详情，切换语义与原生渠道一致。
  useEffect(() => {
    if (!openId) return
    const closeOnNative = (event: Event) => {
      const target = event.target as HTMLElement | null
      if (target?.closest?.(".dim-jh-providerRow[data-provider]")) setOpenId(null)
    }
    document.addEventListener("mousedown", closeOnNative, true)
    document.addEventListener("click", closeOnNative, true)
    return () => {
      document.removeEventListener("mousedown", closeOnNative, true)
      document.removeEventListener("click", closeOnNative, true)
    }
  }, [openId])

  // FreeCode 设备码登录轮询。
  useEffect(() => {
    if (!freeLogin || freeLogin.status !== "waiting") return
    const timer = window.setInterval(async () => {
      try {
        const state = await pollFreeCodeLogin()
        setFreeLogin(state)
        if (state.status === "success") {
          setNotice({ tone: "ok", text: "FreeCode 登录成功，账号已加入" })
          setCredential("")
          setAddOpen(false)
          void loadProviders()
          reloadDetail()
        } else if (state.status === "error") {
          setNotice({ tone: "error", text: state.error ?? "FreeCode 登录失败" })
        }
      } catch (error: any) {
        setNotice({ tone: "error", text: String(error?.message ?? error) })
      }
    }, 2000)
    return () => window.clearInterval(timer)
  }, [freeLogin?.status, loadProviders, reloadDetail])

  // 联机浏览器登录轮询（WPS 灵犀 / 百度搭子 / Meoo）：登录窗口内的账号完成登录后后端自动取 Cookie 绑号。
  useEffect(() => {
    if (!openId || !browserLogin || browserLogin.status !== "waiting") return
    const providerId = openId
    let stopped = false
    const timer = window.setInterval(async () => {
      try {
        const state = await pollExtraBrowserLogin(providerId)
        if (stopped) return
        setBrowserLogin((prev) => ({ ...(prev ?? {}), ...state }))
        if (state.status === "success") {
          setNotice({ tone: "ok", text: `${META[providerId].name} 登录成功，账号已绑定` })
          setLabel("")
          setAddOpen(false)
          void loadProviders()
          reloadDetail()
        } else if (state.status === "error") {
          setNotice({ tone: "error", text: state.error ?? `${META[providerId].name} 登录失败` })
        }
      } catch (error: any) {
        if (!stopped) setNotice({ tone: "error", text: String(error?.message ?? error) })
      }
    }, 1500)
    return () => {
      stopped = true
      window.clearInterval(timer)
    }
  }, [openId, browserLogin?.status, loadProviders, reloadDetail])

  const summaryOf = useCallback(
    (id: ExtraProviderId) => providers.find((p) => p.id === id),
    [providers],
  )

  const openPanel = (id: ExtraProviderId) => {
    if (id === openId) {
      reloadDetail()
      return
    }
    setOpenId(id)
    setTab("account")
    setNotice(null)
    setLabel("")
    setCredential("")
    setAddOpen(false)
    setModelQ("")
    setFreeLogin(null)
    setBrowserLogin(null)
  }

  const refreshAll = () => {
    void loadProviders()
    if (openId) reloadDetail()
  }

  const withBusy = async (fn: () => Promise<void>) => {
    setBusy(true)
    setNotice(null)
    try {
      await fn()
    } catch (error: any) {
      setNotice({ tone: "error", text: String(error?.message ?? error) })
    } finally {
      setBusy(false)
      refreshAll()
    }
  }

  const onAdd = () => {
    if (!openId) return
    void withBusy(async () => {
      const result = await addExtraAccount(openId, credential, label)
      setNotice({ tone: "ok", text: `账号「${result.account?.label ?? label}」已添加` })
      setCredential("")
      setLabel("")
      setAddOpen(false)
    })
  }

  const onFreeCodeLogin = () => {
    if (!openId) return
    void withBusy(async () => {
      const state = await startFreeCodeLogin(label)
      setFreeLogin(state)
      setNotice({ tone: "ok", text: `设备码：${state.userCode ?? ""}，请在浏览器打开授权页并确认` })
    })
  }

  const cancelFreeLogin = () => {
    void cancelFreeCodeLogin()
      .then((state) => {
        setFreeLogin(state)
        setNotice({ tone: "warn", text: "已取消 FreeCode 设备码登录" })
      })
      .catch((error: any) => setNotice({ tone: "error", text: String(error?.message ?? error) }))
  }

  const onBrowserLogin = () => {
    if (!openId) return
    const providerId = openId
    void withBusy(async () => {
      const state = await startExtraBrowserLogin(providerId, label)
      setBrowserLogin(state)
      if (state.status === "error") {
        setNotice({ tone: "error", text: state.error ?? "打开联机浏览器失败" })
        return
      }
      setNotice({
        tone: "ok",
        text: `已在右下角「联机浏览器」打开 ${META[providerId].name} 官方登录页，请在那里完成登录（扫码或手机号），成功后会自动绑定账号。`,
      })
    })
  }

  const cancelBrowserAuth = () => {
    if (!openId) return
    void cancelExtraBrowserLogin(openId)
      .then((state) => {
        setBrowserLogin(state)
        setNotice({ tone: "warn", text: "已取消联机浏览器登录" })
      })
      .catch((error: any) => setNotice({ tone: "error", text: String(error?.message ?? error) }))
  }

  const onToggleProvider = () => {
    if (!openId) return
    const summary = summaryOf(openId)
    if (!summary) return
    const nextEnabled = !summary.enabled
    void withBusy(async () => {
      await updateExtraSettings(openId, nextEnabled)
      setNotice({ tone: "ok", text: nextEnabled ? `${META[openId].name} 已启用` : `${META[openId].name} 已停用` })
    })
  }

  const onClaimProvider = () => {
    if (!openId) return
    void withBusy(async () => {
      const r = await claimExtraProvider(openId)
      setNotice({
        tone: r.failed > 0 ? "warn" : "ok",
        text: `${META[openId].name} 一键领取：${r.text ?? `${r.claimed} 成功 / ${r.already} 已领 / ${r.failed} 失败`}${r.messages?.length ? `\n${r.messages.join("\n")}` : ""}`,
      })
    })
  }

  const onDeleteAccount = (account: ExtraAccount) => {
    if (!openId) return
    if (!window.confirm(`确定删除账号「${account.label}」？`)) return
    void withBusy(async () => {
      await deleteExtraAccount(openId, account.id)
      setNotice({ tone: "ok", text: `账号「${account.label}」已删除` })
    })
  }

  const provider = openId ? summaryOf(openId) : undefined
  const providerMeta = openId ? META[openId] : null
  const closed = providerClosed(provider)
  const filteredModels = useMemo(() => {
    const needle = modelQ.trim().toLowerCase()
    if (!needle) return models
    return models.filter(
      (model) => model.id.toLowerCase().includes(needle) || model.name.toLowerCase().includes(needle),
    )
  }, [models, modelQ])

  const todayKey = localDateKey()
  const checkedToday = accounts.filter(
    (account) => account.status?.checkin?.date === todayKey || (account.status?.checkin?.ok === true && account.status?.checkin?.message?.includes("今日")),
  ).length
  const activeAccounts = provider?.activeAccounts ?? accounts.filter((a) => a.enabled).length
  const creditSummary = sumCredits(accounts)
  const showAddForm = addOpen || (accounts.length === 0 && !detailLoading)
  const canClaimProvider = openId === "lingxi" || openId === "dumate" || openId === "meoo"

  const browserLoginWaiting = browserLogin?.status === "waiting"
  const browserLoginBlock = (description: string) => (
    <div className={styles.oauthBlock}>
      <div>
        <strong>浏览器登录（推荐）</strong>
        <p className={styles.hintLine}>{description}</p>
      </div>
      <div className={styles.formRow}>
        <input
          className={styles.input}
          placeholder="账号备注（可选）"
          value={label}
          onChange={(e) => setLabel(e.target.value)}
        />
        <button
          type="button"
          className="c2a-btn c2a-btn--primary"
          disabled={busy || browserLoginWaiting}
          onClick={onBrowserLogin}
        >
          {browserLoginWaiting ? "等待登录…" : "浏览器登录"}
        </button>
        {browserLoginWaiting ? (
          <button type="button" className="c2a-btn" onClick={cancelBrowserAuth}>
            取消登录
          </button>
        ) : null}
      </div>
      {browserLoginWaiting ? (
        <div className={styles.loginBox}>
          <div>
            登录窗口已在右下角「联机浏览器」打开：在窗口里扫码或输入手机号完成登录，成功后会自动绑定账号并关闭窗口。
          </div>
          {browserLogin?.hint ? <div className={styles.muted}>{browserLogin.hint}</div> : null}
        </div>
      ) : browserLogin?.status === "error" && browserLogin.error ? (
        <div className={styles.errorLine}>{browserLogin.error}</div>
      ) : null}
    </div>
  )

  return (
    <>
      {railHostsRef.current
        ? ORDER.map((id) => {
            const info = META[id]
            const summary = summaryOf(id)
            const isClosed = providerClosed(summary)
            return createPortal(
              <button
                type="button"
                role="tab"
                className="dim-jh-provider"
                aria-selected={openId === id}
                title={isClosed ? `${info.name}（已关闭）` : `${info.name}（第三方渠道）`}
                onClick={() => openPanel(id)}
              >
                <span className={styles.railLogo} style={{ background: info.color }} aria-hidden="true">
                  {info.short}
                </span>
                <span className="dim-jh-providerLabel">
                  <strong>{info.name}</strong>
                  <small className="dim-jh-providerSub">
                    {summary ? `${summary.activeAccounts}/${summary.accounts} 个账号 · ${summary.models} 个模型` : "读取中…"}
                  </small>
                </span>
              </button>,
              railHostsRef.current[id],
              id,
            )
          })
        : null}

      {openId && panelHost && providerMeta
        ? createPortal(
            <div className={styles.overlay} data-extra-channel-panel={openId}>
              <div
                className={styles.panel}
                role="tabpanel"
                aria-label={`${providerMeta.name} 渠道详情`}
                ref={panelRef}
              >
                <header className={styles.header}>
                  <span className={styles.logoLarge} style={{ background: providerMeta.color }} aria-hidden="true">
                    {providerMeta.short}
                  </span>
                  <div className={styles.titleText}>
                    <div className={styles.titleRow}>
                      <strong>{providerMeta.name}</strong>
                      <span className={styles.badge} data-state={closed ? "muted" : provider ? "ok" : "muted"}>
                        {closed ? "已停用" : provider ? "运行中" : "读取中…"}
                      </span>
                    </div>
                    <span className={styles.hint}>{providerMeta.desc}</span>
                  </div>
                  <div className={styles.headerActions}>
                    <button
                      type="button"
                      role="switch"
                      className={styles.switch}
                      aria-checked={provider?.enabled !== false ? "true" : "false"}
                      aria-label={`${providerMeta.name} 渠道启用`}
                      title={providers.length === 0 ? "状态读取中" : provider?.enabled === false ? "已停用：点击启用" : "已启用：点击停用"}
                      disabled={!provider || busy}
                      onClick={onToggleProvider}
                    />
                    <button
                      type="button"
                      className="c2a-btn"
                      disabled={busy || detailLoading}
                      onClick={() => {
                        void loadProviders()
                        reloadDetail()
                      }}
                    >
                      刷新
                    </button>
                  </div>
                </header>

                <div className={styles.tabs} role="tablist" aria-label={`${providerMeta.name} 页面`}>
                  <button
                    type="button"
                    role="tab"
                    className={styles.tab}
                    aria-selected={tab === "account"}
                    onClick={() => setTab("account")}
                  >
                    账号管理
                  </button>
                  <button
                    type="button"
                    role="tab"
                    className={styles.tab}
                    aria-selected={tab === "models"}
                    onClick={() => setTab("models")}
                  >
                    可用模型
                  </button>
                </div>

                {notice ? (
                  <div
                    className={styles.notice}
                    data-tone={notice.tone}
                    role={notice.tone === "error" ? "alert" : "status"}
                  >
                    {notice.text}
                  </div>
                ) : null}

                {tab === "account" ? (
                  <>
                    <div className={styles.stats}>
                      <div>
                        <span>账号</span>
                        <strong>
                          {activeAccounts} / {accounts.length || provider?.accounts || 0}
                        </strong>
                        <small>可用 / 总数</small>
                      </div>
                      <div>
                        <span>积分</span>
                        <strong>{creditSummary}</strong>
                        <small>当前已刷新余额</small>
                      </div>
                      <div>
                        <span>今日签到</span>
                        <strong>
                          {accounts.length > 0 ? `${checkedToday} / ${accounts.length}` : "—"}
                        </strong>
                        <small>按全局随机时段自动执行</small>
                      </div>
                    </div>

                    <div className={styles.sectionHead}>
                      <div>
                        <h2>{providerMeta.name} 账号管理</h2>
                        <p className={styles.sectionSub}>
                          支持多账号轮询与自动签到；凭据只保存在本机网关，不在面板回显。
                        </p>
                      </div>
                      <div className={styles.actions}>
                        {canClaimProvider ? (
                          <button
                            type="button"
                            className="c2a-btn c2a-btn--primary"
                            disabled={busy || accounts.length === 0}
                            onClick={onClaimProvider}
                          >
                            {busy ? "处理中…" : "本渠道一键领取"}
                          </button>
                        ) : null}
                        {accounts.length > 0 ? (
                          <button
                            type="button"
                            className="c2a-btn"
                            disabled={busy}
                            onClick={() => setAddOpen((value) => !value)}
                          >
                            {addOpen ? "收起添加" : "添加账号"}
                          </button>
                        ) : null}
                      </div>
                    </div>

                    {showAddForm && openId ? (
                      <div className={styles.addCard}>
                        <div className={styles.addHead}>
                          <strong>添加账号</strong>
                          <span className={styles.muted}>
                            {providerMeta.name} · 凭据仅提交给本机网关，不会在面板回显
                          </span>
                        </div>

                        {openId === "freecode" ? (
                          <div>
                            <div className={styles.formRow}>
                              <input
                                className={styles.input}
                                placeholder="账号备注（可选）"
                                value={label}
                                onChange={(e) => setLabel(e.target.value)}
                              />
                              <button
                                type="button"
                                className="c2a-btn c2a-btn--primary"
                                disabled={busy || freeLogin?.status === "waiting"}
                                onClick={onFreeCodeLogin}
                              >
                                {freeLogin?.status === "waiting" ? "等待授权…" : "获取设备码"}
                              </button>
                              {freeLogin?.status === "waiting" ? (
                                <button type="button" className="c2a-btn" onClick={cancelFreeLogin}>
                                  取消登录
                                </button>
                              ) : null}
                            </div>
                            {freeLogin?.status === "waiting" ? (
                              <div className={styles.loginBox}>
                                <div className={styles.loginTitle}>在浏览器中打开授权页并输入下面的设备码</div>
                                <div className={styles.deviceRow}>
                                  <code className={styles.userCode}>{freeLogin.userCode}</code>
                                  {freeLogin.verificationUriComplete ? (
                                    <a
                                      className="c2a-btn c2a-btn--primary"
                                      href={freeLogin.verificationUriComplete}
                                      target="_blank"
                                      rel="noreferrer"
                                    >
                                      打开授权页
                                    </a>
                                  ) : null}
                                </div>
                                <div className={styles.muted}>有效期至 {fmtTime(freeLogin.expiresAt)}</div>
                              </div>
                            ) : (
                              <p className={styles.hintLine}>
                                点击「获取设备码」后，在浏览器打开授权页确认；凭据由后端 DPoP 直连保存，无需安装桌面客户端。
                              </p>
                            )}
                          </div>
                        ) : openId === "meoo" ? (
                          <div>
                            {browserLoginBlock("自动打开 Meoo 官方登录页，在右下角「联机浏览器」完成登录并确认授权，自动完成绑定，无需手工复制 API Key。")}

                            <div className={styles.divider} />

                            <div className={styles.cookieBlock}>
                              <div className={styles.muted}>
                                也可以粘贴 Meoo 网页 Cookie（用于每日签到 + 积分，并自动解析项目服务 AK），或粘贴 API Key / 项目服务 AK：
                              </div>
                              <textarea
                                className={styles.textarea}
                                placeholder="粘贴 meoo.com 网页 Cookie（含 login_oneday_ticket / oneday_sid）或 meoo_ak_… / meoo_project_service_v1.…"
                                value={credential}
                                onChange={(e) => setCredential(e.target.value)}
                              />
                              <div className={styles.formRow}>
                                <button
                                  type="button"
                                  className="c2a-btn c2a-btn--primary"
                                  disabled={busy || !credential.trim()}
                                  onClick={onAdd}
                                >
                                  添加并验证
                                </button>
                              </div>
                            </div>
                          </div>
                        ) : (
                          <div>
                            {browserLoginBlock(
                              openId === "lingxi"
                                ? "自动打开 WPS 灵犀官方登录页，在右下角「联机浏览器」扫码或输入手机号登录，成功后自动绑定账号，无需手工复制 Cookie。"
                                : "自动打开百度搭子官方登录页，在右下角「联机浏览器」扫码或输入手机号登录，成功后自动绑定账号，无需手工复制 Cookie。",
                            )}
                            <div className={styles.divider} />
                            <div className={styles.cookieBlock}>
                              <div className={styles.muted}>
                                {openId === "lingxi"
                                  ? "也可以粘贴灵犀网页 Cookie（含 kso_sid / wps_sid / uid）手动添加："
                                  : "也可以粘贴 www.dumate.cn 网页 Cookie（含 BDUSS），或粘贴桌面版 Cookie（含 bce-sessionid 与设备信息，可领 PC 端 300 积分）手动添加："}
                              </div>
                              <textarea
                                className={styles.textarea}
                                placeholder={
                                  openId === "lingxi"
                                    ? "粘贴灵犀网页 Cookie（含 kso_sid / wps_sid / uid）"
                                    : "粘贴 www.dumate.cn 网页 Cookie（含 BDUSS），或桌面版 Cookie（含 bce-sessionid 与设备信息）"
                                }
                                value={credential}
                                onChange={(e) => setCredential(e.target.value)}
                              />
                              <div className={styles.formRow}>
                                <button
                                  type="button"
                                  className="c2a-btn c2a-btn--primary"
                                  disabled={busy || !credential.trim()}
                                  onClick={onAdd}
                                >
                                  添加并验证
                                </button>
                              </div>
                            </div>
                          </div>
                        )}
                      </div>
                    ) : null}

                    {detailLoading && accounts.length === 0 ? (
                      <div className={styles.emptyState}>正在读取账号列表…</div>
                    ) : accounts.length === 0 ? (
                      <div className={styles.emptyState}>
                        <strong>还没有账号</strong>
                        <span>使用上方表单添加或登录一个账号后，这里会显示积分、签到与模型状态。</span>
                      </div>
                    ) : (
                      <div className={styles.accountList}>
                        {accounts.map((account) => (
                          <article
                            key={account.id}
                            className={styles.accountCard}
                            data-enabled={account.enabled ? "true" : "false"}
                          >
                            <div className={styles.accountMain}>
                              <div className={styles.accountTitleLine}>
                                <span
                                  className={styles.statusDot}
                                  data-ok={account.status?.ok === false ? "false" : "true"}
                                  aria-hidden="true"
                                />
                                <strong>{account.label}</strong>
                                <span className={styles.stateBadge} data-on={account.enabled ? "true" : "false"}>
                                  {account.enabled ? "启用" : "已停用"}
                                </span>
                                <span className={styles.muted}>{account.modelsCount} 个模型</span>
                              </div>
                              <div className={styles.accountMeta}>
                                <span>
                                  积分 <strong>{fmtCredits(account.status?.credits, account.status?.creditsUnit)}</strong>
                                </span>
                                <span>
                                  最近临期 <strong>{fmtTime(account.status?.nextExpiryAt)}</strong>
                                </span>
                                <span>
                                  刷新 <strong>{fmtTime(account.status?.checkedAt)}</strong>
                                </span>
                                {account.status?.userName ? (
                                  <span>
                                    用户 <strong>{account.status.userName}</strong>
                                  </span>
                                ) : null}
                              </div>
                              {account.status?.error ? (
                                <div className={styles.errorLine}>{account.status.error}</div>
                              ) : null}
                              {account.status?.checkin?.message ? (
                                <div
                                  className={styles.checkinLine}
                                  data-ok={account.status.checkin.ok ? "true" : "false"}
                                >
                                  <span>签到</span>
                                  {account.status.checkin.message}
                                </div>
                              ) : null}
                            </div>
                            <div className={styles.accountOps}>
                              <button
                                type="button"
                                className="c2a-btn"
                                disabled={busy}
                                onClick={() =>
                                  void withBusy(async () => {
                                    const r = await claimExtraAccount(openId, account.id)
                                    setNotice({
                                      tone: r.ok === false ? "warn" : "ok",
                                      text: r.message ?? (r.ok ? "已领取" : "领取失败"),
                                    })
                                  })
                                }
                              >
                                一键领取
                              </button>
                              <button
                                type="button"
                                className="c2a-btn"
                                disabled={busy}
                                onClick={() =>
                                  void withBusy(async () => {
                                    const r = await refreshExtraAccount(openId, account.id)
                                    if (!r.ok) throw new Error(r.error ?? "刷新失败")
                                    setNotice({ tone: "ok", text: `「${account.label}」积分已刷新` })
                                  })
                                }
                              >
                                刷新积分
                              </button>
                              <button
                                type="button"
                                className="c2a-btn"
                                disabled={busy}
                                onClick={() =>
                                  void withBusy(async () => {
                                    await updateExtraAccount(openId, account.id, { enabled: !account.enabled })
                                    setNotice({
                                      tone: "ok",
                                      text: `账号「${account.label}」已${account.enabled ? "停用" : "启用"}`,
                                    })
                                  })
                                }
                              >
                                {account.enabled ? "停用" : "启用"}
                              </button>
                              <button
                                type="button"
                                className="c2a-btn c2a-btn--danger"
                                disabled={busy}
                                onClick={() => onDeleteAccount(account)}
                              >
                                删除
                              </button>
                            </div>
                          </article>
                        ))}
                      </div>
                    )}
                  </>
                ) : (
                  <>
                    <div className={styles.sectionHead}>
                      <div>
                        <h2>{providerMeta.name} 可用模型</h2>
                        <p className={styles.sectionSub}>
                          调用时模型 ID 使用「渠道前缀/模型ID」格式，例如{" "}
                          <code className={styles.inlineCode}>
                            {openId}/{models[0]?.id ?? "model-id"}
                          </code>
                        </p>
                      </div>
                      <input
                        className={styles.search}
                        placeholder="搜索模型名称或 ID"
                        value={modelQ}
                        onChange={(e) => setModelQ(e.target.value)}
                      />
                    </div>

                    {detailLoading && models.length === 0 ? (
                      <div className={styles.emptyState}>正在读取模型目录…</div>
                    ) : models.length === 0 ? (
                      <div className={styles.emptyState}>
                        <strong>暂无可用模型</strong>
                        <span>添加账号并刷新后，这里会显示该渠道可调用的模型列表。</span>
                      </div>
                    ) : filteredModels.length === 0 ? (
                      <div className={styles.emptyState}>没有匹配「{modelQ.trim()}」的模型。</div>
                    ) : (
                      <div className={styles.modelGrid}>
                        {filteredModels.map((model) => (
                          <div key={model.id} className={styles.modelRow} title={`${openId}/${model.id}`}>
                            <span className={styles.modelDot} aria-hidden="true" />
                            <span className={styles.modelName}>{model.name}</span>
                            <code className={styles.chip}>
                              {openId}/{model.id}
                            </code>
                          </div>
                        ))}
                      </div>
                    )}
                  </>
                )}
              </div>
            </div>,
            panelHost,
          )
        : null}
    </>
  )
}