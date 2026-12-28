/**
 * 渠道管理页的第三方渠道（FreeCode / WPS 灵犀 / Meoo 秒悟 / 百度搭子）。
 * 与 DevEco 面板同构：左侧 rail 行注入 + 右侧覆盖式详情面板，管理账号、额度、
 * 一键领取与模型目录；凭据只提交给本机后端 /admin/extra/api，不明文回显。
 */
import { useCallback, useEffect, useRef, useState } from "react"
import { createPortal } from "react-dom"

import {
  addExtraAccount,
  cancelFreeCodeLogin,
  cancelMeooLogin,
  claimExtraAccount,
  claimExtraProvider,
  deleteExtraAccount,
  getExtraAccounts,
  getExtraModels,
  getExtraProviders,
  pollFreeCodeLogin,
  pollMeooLogin,
  refreshExtraAccount,
  startFreeCodeLogin,
  startMeooLogin,
  updateExtraAccount,
  type ExtraAccount,
  type ExtraFreeCodeLoginState,
  type ExtraMeooLoginState,
  type ExtraModel,
  type ExtraProviderId,
  type ExtraProviderSummary,
} from "../../api/extra-channels"
import { useChannelLayoutHost } from "./useChannelLayoutHost"

const META: Record<ExtraProviderId, { name: string; short: string; color: string }> = {
  freecode: { name: "FreeCode", short: "FC", color: "#2563eb" },
  lingxi: { name: "WPS 灵犀", short: "灵", color: "#e11d48" },
  meoo: { name: "Meoo 秒悟", short: "M", color: "#7c3aed" },
  dumate: { name: "百度搭子", short: "搭", color: "#0ea5e9" },
}
const ORDER: ExtraProviderId[] = ["freecode", "lingxi", "meoo", "dumate"]

const overlayStyle: React.CSSProperties = {
  position: "fixed",
  inset: 0,
  zIndex: 90,
  background: "rgba(15,23,42,.36)",
  display: "flex",
  justifyContent: "flex-end",
}
const panelStyle: React.CSSProperties = {
  width: "min(860px, 96vw)",
  height: "100%",
  overflow: "auto",
  background: "#fff",
  padding: "20px 24px 32px",
  boxSizing: "border-box",
  boxShadow: "-12px 0 36px rgba(15,23,42,.16)",
  color: "#0f172a",
}
const cardStyle: React.CSSProperties = {
  border: "1px solid #e2e8f0",
  borderRadius: 10,
  padding: "12px 14px",
  marginBottom: 12,
  background: "#f8fafc",
}
const btnStyle: React.CSSProperties = {
  border: "1px solid #cbd5e1",
  background: "#fff",
  color: "#0f172a",
  borderRadius: 7,
  padding: "5px 10px",
  fontSize: 12,
  cursor: "pointer",
}
const primaryBtn: React.CSSProperties = { ...btnStyle, background: "#2563eb", borderColor: "#2563eb", color: "#fff" }
const inputStyle: React.CSSProperties = { width: "100%", boxSizing: "border-box", border: "1px solid #cbd5e1", borderRadius: 7, padding: "7px 9px", fontSize: 13 }

function fmtTime(ms?: number | null): string {
  if (!ms) return "—"
  return new Date(ms).toLocaleString("zh-CN", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" })
}

function fmtCredits(value?: number | null, unit?: string): string {
  if (value === null || value === undefined) return "—"
  const text = Number.isFinite(value) ? value.toLocaleString("zh-CN", { maximumFractionDigits: 2 }) : "—"
  return unit === "USD" ? `$${text}` : `${text} ${unit ?? ""}`.trim()
}

export function ExtraChannels() {
  const [providers, setProviders] = useState<ExtraProviderSummary[]>([])
  const [openId, setOpenId] = useState<ExtraProviderId | null>(null)
  const [accounts, setAccounts] = useState<ExtraAccount[]>([])
  const [models, setModels] = useState<ExtraModel[]>([])
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState("")
  const [label, setLabel] = useState("")
  const [credential, setCredential] = useState("")
  const [freeLogin, setFreeLogin] = useState<ExtraFreeCodeLoginState | null>(null)
  const [meooLogin, setMeooLogin] = useState<ExtraMeooLoginState | null>(null)
  const [host, setHost] = useState<HTMLElement | null>(null)
  const panelHost = useChannelLayoutHost()
  const panelRef = useRef<HTMLDivElement | null>(null)

  const loadProviders = useCallback(async () => {
    try {
      const result = await getExtraProviders()
      setProviders(result.providers ?? [])
    } catch (error: any) {
      setMessage(String(error?.message ?? error))
    }
  }, [])

  const loadDetail = useCallback(async (id: ExtraProviderId) => {
    try {
      const [accountResult, modelResult] = await Promise.all([getExtraAccounts(id), getExtraModels(id)])
      setAccounts(accountResult.accounts ?? [])
      setModels(modelResult.models ?? [])
    } catch (error: any) {
      setMessage(String(error?.message ?? error))
    }
  }, [])

  useEffect(() => {
    void loadProviders()
    const timer = window.setInterval(() => void loadProviders(), 20_000)
    return () => window.clearInterval(timer)
  }, [loadProviders])

  useEffect(() => {
    if (openId) void loadDetail(openId)
  }, [openId, loadDetail])

  // rail 注入：放在原生渠道列表末尾（DevEco 注入器之后）。
  useEffect(() => {
    let container: HTMLDivElement | null = null
    const attach = () => {
      const rail = document.querySelector("#admin-root .dim-jh-railScroll") as HTMLElement | null
      if (!rail) return
      if (!container) container = document.createElement("div")
      if (container.parentElement !== rail || rail.lastElementChild !== container) rail.appendChild(container)
      setHost(container)
    }
    attach()
    const timer = window.setInterval(attach, 800)
    return () => {
      window.clearInterval(timer)
      container?.remove()
    }
  }, [])

  // 点其它渠道行时收起本面板。
  useEffect(() => {
    if (!openId) return
    const onDown = (event: MouseEvent) => {
      const target = event.target as HTMLElement | null
      const provider = target?.closest?.(".dim-jh-provider")
      if (provider && !provider.closest("[data-extra-channel]") && !panelRef.current?.contains(target)) setOpenId(null)
    }
    document.addEventListener("mousedown", onDown, true)
    return () => document.removeEventListener("mousedown", onDown, true)
  }, [openId])

  // FreeCode 设备码登录轮询。
  useEffect(() => {
    if (!freeLogin || freeLogin.status !== "waiting") return
    const timer = window.setInterval(async () => {
      try {
        const state = await pollFreeCodeLogin()
        setFreeLogin(state)
        if (state.status === "success") {
          setMessage("FreeCode 登录成功，账号已加入")
          setCredential("")
          void loadProviders()
          if (openId) void loadDetail(openId)
        } else if (state.status === "error") {
          setMessage(state.error ?? "FreeCode 登录失败")
        }
      } catch (error: any) {
        setMessage(String(error?.message ?? error))
      }
    }, 2000)
    return () => window.clearInterval(timer)
  }, [freeLogin, openId, loadDetail, loadProviders])

  // Meoo 浏览器 OAuth 授权轮询。
  useEffect(() => {
    if (!meooLogin || meooLogin.status !== "waiting") return
    const timer = window.setInterval(async () => {
      try {
        const state = await pollMeooLogin()
        setMeooLogin((prev) => ({ ...(prev ?? {}), ...state }))
        if (state.status === "success") {
          setMessage("Meoo 授权成功，账号已绑定")
          setLabel("")
          void loadProviders()
          if (openId) void loadDetail(openId)
        } else if (state.status === "error") {
          setMessage(state.error ?? "Meoo 授权失败")
        }
      } catch (error: any) {
        setMessage(String(error?.message ?? error))
      }
    }, 2000)
    return () => window.clearInterval(timer)
  }, [meooLogin?.status, openId, loadDetail, loadProviders])

  const summaryOf = (id: ExtraProviderId) => providers.find((p) => p.id === id)

  const openPanel = (id: ExtraProviderId) => {
    setOpenId(id)
    setMessage("")
    setLabel("")
    setCredential("")
    setFreeLogin(null)
    setMeooLogin(null)
  }

  const withBusy = async (fn: () => Promise<void>) => {
    setBusy(true)
    setMessage("")
    try {
      await fn()
    } catch (error: any) {
      setMessage(String(error?.message ?? error))
    } finally {
      setBusy(false)
      void loadProviders()
      if (openId) void loadDetail(openId)
    }
  }

  const onAdd = () => {
    if (!openId) return
    void withBusy(async () => {
      const result = await addExtraAccount(openId, credential, label)
      setMessage(`账号「${result.account?.label ?? label}」已添加`)
      setCredential("")
      setLabel("")
    })
  }

  const onFreeCodeLogin = () => {
    void withBusy(async () => {
      const state = await startFreeCodeLogin(label)
      setFreeLogin(state)
      setMessage(`设备码：${state.userCode ?? ""}，请在浏览器打开授权页并确认`)
    })
  }

  const onMeooLogin = () => {
    void withBusy(async () => {
      const state = await startMeooLogin(label)
      setMeooLogin(state)
      if (state.url) window.open(state.url, "_blank", "noopener,noreferrer")
      setMessage("已打开 Meoo 授权页：在已登录 meoo.com 的浏览器中确认授权，回调后会自动绑定账号")
    })
  }

  const provider = openId ? summaryOf(openId) : null

  const railRows = host && providers.length >= 0
    ? createPortal(
        <>
          {ORDER.map((id) => {
            const info = META[id]
            const summary = summaryOf(id)
            return (
              <div key={id} className="dim-jh-providerRow" data-extra-channel={id}>
                <button
                  type="button"
                  role="tab"
                  className="dim-jh-provider"
                  aria-selected={openId === id}
                  title={`${info.name}（第三方渠道）`}
                  onClick={() => openPanel(id)}
                >
                  <span
                    aria-hidden="true"
                    style={{
                      width: 24,
                      height: 24,
                      borderRadius: 6,
                      background: info.color,
                      color: "#fff",
                      fontSize: 11,
                      fontWeight: 700,
                      display: "inline-flex",
                      alignItems: "center",
                      justifyContent: "center",
                      flexShrink: 0,
                    }}
                  >
                    {info.short}
                  </span>
                  <span className="dim-jh-providerLabel">
                    <strong>{info.name}</strong>
                    <small className="dim-jh-providerSub">
                      {summary ? `${summary.activeAccounts}/${summary.accounts} 个账号 · ${summary.models} 个模型` : "读取中…"}
                    </small>
                  </span>
                </button>
              </div>
            )
          })}
        </>,
        host,
      )
    : null

  return (
    <>
      {railRows}
      {openId && panelHost && openId === openId
        ? createPortal(
            <div style={overlayStyle} role="dialog" aria-label={`${META[openId].name} 渠道详情`} data-extra-channel={openId}>
              <div style={panelStyle} ref={panelRef}>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 12, marginBottom: 14 }}>
                  <div>
                    <div style={{ fontSize: 20, fontWeight: 700 }}>{META[openId].name}</div>
                    <div style={{ fontSize: 12, color: "#64748b", marginTop: 2 }}>{provider?.hint ?? "第三方渠道"}</div>
                  </div>
                  <div style={{ display: "flex", gap: 8 }}>
                    <button type="button" style={btnStyle} disabled={busy} onClick={() => void loadDetail(openId)}>
                      刷新
                    </button>
                    <button type="button" style={btnStyle} onClick={() => setOpenId(null)}>
                      关闭
                    </button>
                  </div>
                </div>

                {message ? (
                  <div style={{ ...cardStyle, background: "#eff6ff", borderColor: "#bfdbfe", fontSize: 13, whiteSpace: "pre-wrap" }}>{message}</div>
                ) : null}

                {/* 添加账号 */}
                <div style={cardStyle}>
                  <div style={{ fontWeight: 600, fontSize: 14, marginBottom: 8 }}>添加账号</div>
                  {openId === "freecode" ? (
                    <div>
                      <div style={{ display: "flex", gap: 8, marginBottom: 8 }}>
                        <input style={inputStyle} placeholder="账号备注（可选）" value={label} onChange={(e) => setLabel(e.target.value)} />
                        <button type="button" style={primaryBtn} disabled={busy} onClick={onFreeCodeLogin}>
                          设备码登录
                        </button>
                      </div>
                      {freeLogin && freeLogin.status === "waiting" ? (
                        <div style={{ fontSize: 13, lineHeight: 1.7 }}>
                          <div>
                            打开授权页：<a href={freeLogin.verificationUriComplete} target="_blank" rel="noreferrer">点击打开 FreeCode 授权</a>
                          </div>
                          <div>
                            设备码：<strong style={{ letterSpacing: 1 }}>{freeLogin.userCode}</strong>（{fmtTime(freeLogin.expiresAt)} 前有效）
                          </div>
                          <button type="button" style={{ ...btnStyle, marginTop: 6 }} onClick={() => void cancelFreeCodeLogin().then(setFreeLogin)}>
                            取消登录
                          </button>
                        </div>
                      ) : (
                        <div style={{ fontSize: 12, color: "#64748b" }}>Open 后在浏览器打开授权页确认设备码，凭据由后端 DPoP 直连保存，无需安装桌面客户端。</div>
                      )}
                    </div>
                  ) : openId === "meoo" ? (
                    <div>
                      <div style={{ fontSize: 13, lineHeight: 1.7, marginBottom: 10 }}>
                        <strong>浏览器 OAuth 授权登录（推荐）</strong>
                        <div style={{ fontSize: 12, color: "#64748b", marginBottom: 8 }}>
                          在已登录 meoo.com 的浏览器里打开授权页并同意，自动换取 token 并解析项目服务 AK，无需手工复制 API Key。
                        </div>
                        <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
                          <input style={{ ...inputStyle, maxWidth: 260 }} placeholder="账号备注（可选）" value={label} onChange={(e) => setLabel(e.target.value)} />
                          <button type="button" style={primaryBtn} disabled={busy} onClick={onMeooLogin}>
                            浏览器授权登录
                          </button>
                          {meooLogin && meooLogin.status === "waiting" ? (
                            <button type="button" style={btnStyle} onClick={() => void cancelMeooLogin().then(setMeooLogin)}>
                              取消授权
                            </button>
                          ) : null}
                        </div>
                        {meooLogin && meooLogin.status === "waiting" && meooLogin.url ? (
                          <div style={{ fontSize: 12, marginTop: 8, color: "#1d4ed8" }}>
                            若浏览器没有自动打开，请手动打开：<a href={meooLogin.url} target="_blank" rel="noreferrer">Meoo 授权页</a>（{fmtTime(meooLogin.expiresAt)} 前有效）
                          </div>
                        ) : null}
                      </div>
                      <div style={{ borderTop: "1px dashed #cbd5e1", paddingTop: 10 }}>
                        <div style={{ fontSize: 12, color: "#64748b", marginBottom: 6 }}>推荐：粘贴 Meoo 网页 Cookie（用于每日签到 + 积分，并自动解析项目服务 AK）；也可粘贴 API Key / 项目服务 AK：</div>
                        <textarea
                          style={{ ...inputStyle, minHeight: 64, fontFamily: "monospace", fontSize: 12 }}
                          placeholder="粘贴 meoo.com 网页 Cookie（含 login_oneday_ticket / oneday_sid）或 meoo_ak_… API Key / meoo_project_service_v1.… 项目服务 AK"
                          value={credential}
                          onChange={(e) => setCredential(e.target.value)}
                        />
                        <div style={{ display: "flex", gap: 8, marginTop: 8 }}>
                          <button type="button" style={primaryBtn} disabled={busy || !credential.trim()} onClick={onAdd}>
                            添加并验证
                          </button>
                        </div>
                      </div>
                    </div>
                  ) : (
                    <div>
                      <textarea
                        style={{ ...inputStyle, minHeight: 72, fontFamily: "monospace", fontSize: 12 }}
                        placeholder={openId === "lingxi" ? "粘贴灵犀 Cookie（含 kso_sid / wps_sid / uid）" : "粘贴 www.dumate.cn 网页 Cookie（含 BDUSS），或运行 scripts/import-dumate-desktop.mjs 导入桌面版 Cookie（含 bce-sessionid 与设备信息，可领 PC 端 300 积分）"}
                        value={credential}
                        onChange={(e) => setCredential(e.target.value)}
                      />
                      <div style={{ display: "flex", gap: 8, marginTop: 8 }}>
                        <input style={{ ...inputStyle, maxWidth: 260 }} placeholder="账号备注（可选）" value={label} onChange={(e) => setLabel(e.target.value)} />
                        <button type="button" style={primaryBtn} disabled={busy || !credential.trim()} onClick={onAdd}>
                          添加并验证
                        </button>
                      </div>
                    </div>
                  )}
                </div>

                {/* 账号列表 */}
                <div style={{ fontWeight: 600, fontSize: 14, margin: "14px 0 8px" }}>账号管理（{accounts.length}）</div>
                {accounts.length === 0 ? (
                  <div style={{ ...cardStyle, color: "#64748b", fontSize: 13 }}>还没有账号。</div>
                ) : (
                  accounts.map((account) => (
                    <div key={account.id} style={cardStyle}>
                      <div style={{ display: "flex", justifyContent: "space-between", gap: 10, alignItems: "center" }}>
                        <div>
                          <div style={{ fontWeight: 600, fontSize: 14 }}>
                            {account.label}
                            <span style={{ marginLeft: 8, fontSize: 11, color: account.enabled ? "#15803d" : "#64748b" }}>
                              {account.enabled ? "启用" : "已停用"}
                            </span>
                          </div>
                          <div style={{ fontSize: 12, color: "#64748b", marginTop: 4 }}>
                            积分：{fmtCredits(account.status?.credits, account.status?.creditsUnit)} · 最近临期：{fmtTime(account.status?.nextExpiryAt)} · 刷新：{fmtTime(account.status?.checkedAt)}
                          </div>
                          {account.status?.userName ? <div style={{ fontSize: 12, color: "#64748b" }}>用户：{account.status.userName}</div> : null}
                          {account.status?.error ? <div style={{ fontSize: 12, color: "#dc2626", marginTop: 4 }}>{account.status.error}</div> : null}
                          {account.status?.checkin?.message ? (
                            <div style={{ fontSize: 12, color: account.status.checkin.ok ? "#15803d" : "#dc2626", marginTop: 4 }}>
                              签到：{account.status.checkin.message}
                            </div>
                          ) : null}
                        </div>
                        <div style={{ display: "flex", gap: 6, flexWrap: "wrap", justifyContent: "flex-end", maxWidth: 330 }}>
                          <button type="button" style={btnStyle} disabled={busy} onClick={() => void withBusy(async () => {
                            const r = await claimExtraAccount(openId, account.id)
                            setMessage(r.message ?? (r.ok ? "已领取" : "领取失败"))
                          })}>
                            一键领取
                          </button>
                          <button type="button" style={btnStyle} disabled={busy} onClick={() => void withBusy(async () => {
                            const r = await refreshExtraAccount(openId, account.id)
                            if (!r.ok) throw new Error(r.error ?? "刷新失败")
                          })}>
                            刷新积分
                          </button>
                          <button type="button" style={btnStyle} disabled={busy} onClick={() => void withBusy(() => updateExtraAccount(openId, account.id, { enabled: !account.enabled }).then(() => {}))}>
                            {account.enabled ? "停用" : "启用"}
                          </button>
                          <button type="button" style={{ ...btnStyle, color: "#dc2626" }} disabled={busy} onClick={() => void withBusy(() => deleteExtraAccount(openId, account.id).then(() => setMessage("账号已删除")))}>
                            删除
                          </button>
                        </div>
                      </div>
                    </div>
                  ))
                )}

                {openId === "lingxi" || openId === "dumate" || openId === "meoo" ? (
                  <div style={{ display: "flex", gap: 8, marginBottom: 12 }}>
                    <button type="button" style={primaryBtn} disabled={busy || accounts.length === 0} onClick={() => void withBusy(async () => {
                      const r = await claimExtraProvider(openId)
                      setMessage(`${META[openId].name} 一键领取：${r.text ?? `${r.claimed} 成功 / ${r.already} 已领 / ${r.failed} 失败`}${r.messages?.length ? `\n${r.messages.join("\n")}` : ""}`)
                    })}>
                      本渠道一键领取
                    </button>
                  </div>
                ) : null}

                {/* 模型目录 */}
                <div style={{ fontWeight: 600, fontSize: 14, margin: "14px 0 8px" }}>可用模型（{models.length}）</div>
                {models.length === 0 ? (
                  <div style={{ ...cardStyle, color: "#64748b", fontSize: 13 }}>暂无模型（添加账号或刷新后重新拉取）</div>
                ) : (
                  <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
                    {models.map((model) => (
                      <div key={model.id} style={{ border: "1px solid #e2e8f0", borderRadius: 8, padding: "6px 10px", fontSize: 12, background: "#fff" }} title={`${openId}/${model.id}`}>
                        <strong>{model.name}</strong>
                        <span style={{ color: "#64748b", marginLeft: 6 }}>{openId}/{model.id}</span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>,
            panelHost,
          )
        : null}
    </>
  )
}