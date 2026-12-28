/**
 * 网关联机浏览器面板（全局悬浮）。
 *
 * 服务端在容器内打开官方登录页（或上游 loginViaBrowser 拉起 Chromium）后，本组件通过
 * 受管理端鉴权的 API 拉取实时截图，并把点击 / 输入 / 回车 / 导航转发到 CDP。
 * 这样用户无需 VNC 客户端，也不受容器回环回调、本机旧账号会话复用影响。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import type { MouseEvent as ReactMouseEvent } from "react"

import styles from "./RemoteBrowserDock.module.less"

interface RemoteSession {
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

const API = "/admin/remote-browser/api"

async function postJson(path: string, body: any) {
  const response = await fetch(API + path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body ?? {}),
    credentials: "same-origin",
  })
  return await response.json().catch(() => ({ ok: false, error: `HTTP ${response.status}` }))
}

export function RemoteBrowserDock() {
  const [sessions, setSessions] = useState<RemoteSession[]>([])
  const [activePort, setActivePort] = useState<number | null>(null)
  const [minimized, setMinimized] = useState(false)
  const [tick, setTick] = useState(0)
  const [urlDraft, setUrlDraft] = useState("")
  const [textDraft, setTextDraft] = useState("")
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState("")
  const [imageReady, setImageReady] = useState(false)
  const [imageError, setImageError] = useState(false)
  const inputRef = useRef<HTMLInputElement | null>(null)
  const prevPortsRef = useRef<Set<number>>(new Set())

  const refreshSessions = useCallback(async () => {
    try {
      const response = await fetch(API + "/sessions", { cache: "no-store", credentials: "same-origin" })
      const data = await response.json()
      if (data?.ok && Array.isArray(data.sessions)) {
        const next = data.sessions as RemoteSession[]
        setSessions(next)
        const nextPorts = new Set(next.map((item) => item.port))
        const prevPorts = prevPortsRef.current
        const hasNew = [...nextPorts].some((port) => !prevPorts.has(port))
        if (hasNew) {
          setMinimized(false)
          setNotice("")
        }
        prevPortsRef.current = nextPorts
        setActivePort((current) => {
          if (current && nextPorts.has(current)) return current
          return next.length > 0 ? next[0].port : null
        })
      }
    } catch {
      /* 登录页/网络切换时静默重试 */
    }
  }, [])

  useEffect(() => {
    void refreshSessions()
    const timer = window.setInterval(() => {
      if (document.visibilityState === "hidden") return
      void refreshSessions()
    }, 2500)
    return () => window.clearInterval(timer)
  }, [refreshSessions])

  const active = useMemo(
    () => sessions.find((item) => item.port === activePort) ?? sessions[0] ?? null,
    [sessions, activePort],
  )

  useEffect(() => {
    if (!active) {
      setUrlDraft("")
      return
    }
    setUrlDraft(active.url || "")
    setImageReady(false)
    setImageError(false)
  }, [active?.port])

  useEffect(() => {
    if (!active) return
    setUrlDraft((current) => {
      // 页面跳转后同步地址栏，但不要打断用户正在编辑的地址
      const el = document.activeElement
      if (el && el.tagName === "INPUT" && (el as HTMLInputElement).dataset.remoteUrlInput === "1") return current
      return active.url || current
    })
  }, [active?.url, active?.port])

  useEffect(() => {
    if (!active || minimized) return
    const timer = window.setInterval(() => {
      if (document.visibilityState === "hidden") return
      setTick((value) => value + 1)
    }, 1200)
    return () => window.clearInterval(timer)
  }, [active?.port, minimized])

  const runAction = async (path: string, body?: any, okText?: string) => {
    if (!active || busy) return
    setBusy(true)
    setNotice("")
    try {
      const result = await postJson(`/sessions/${active.port}${path}`, body)
      if (result?.ok === false) setNotice(String(result.error || "操作失败"))
      else if (okText) setNotice(okText)
    } catch (error: any) {
      setNotice(String(error?.message || error || "操作失败"))
    } finally {
      setBusy(false)
      setTick((value) => value + 1)
    }
  }

  const onScreenshotClick = (event: ReactMouseEvent<HTMLImageElement>) => {
    const img = event.currentTarget
    if (!img.naturalWidth || !img.naturalHeight) return
    const rect = img.getBoundingClientRect()
    const x = Math.max(0, Math.round(((event.clientX - rect.left) / rect.width) * img.naturalWidth))
    const y = Math.max(0, Math.round(((event.clientY - rect.top) / rect.height) * img.naturalHeight))
    void runAction("/click", { x, y, button: event.button === 2 ? "right" : "left" })
  }

  const sendText = async () => {
    const value = textDraft
    if (!value) return
    await runAction("/type", { text: value }, "已输入")
    setTextDraft("")
  }

  if (sessions.length === 0) return null

  if (minimized) {
    return (
      <button
        type="button"
        className={styles.minimized}
        onClick={() => setMinimized(false)}
        title="展开网关联机浏览器"
      >
        联机浏览器
        <span className={styles.badge}>{sessions.length}</span>
      </button>
    )
  }

  const screenshotUrl = active
    ? `${API}/sessions/${active.port}/screenshot?t=${tick}`
    : ""

  return (
    <section className={styles.panel} aria-label="网关联机浏览器">
      <header className={styles.header}>
        <div className={styles.titleWrap}>
          <strong className={styles.title}>网关联机浏览器</strong>
          {active ? (
            <span className={styles.providerTag} title={`端口 ${active.port}`}>
              {active.label || active.provider || "登录窗口"}
            </span>
          ) : null}
        </div>
        <div className={styles.headerActions}>
          <button type="button" className={styles.smallBtn} onClick={() => setTick((v) => v + 1)}>
            刷新
          </button>
          <button type="button" className={styles.smallBtn} onClick={() => setMinimized(true)}>
            收起
          </button>
        </div>
      </header>

      {sessions.length > 1 ? (
        <div className={styles.tabs}>
          {sessions.map((item) => (
            <button
              key={item.port}
              type="button"
              className={item.port === active?.port ? styles.tabActive : styles.tab}
              onClick={() => setActivePort(item.port)}
            >
              {item.label || item.provider || `窗口 ${item.port}`}
            </button>
          ))}
        </div>
      ) : null}

      {active ? (
        <>
          <div className={styles.urlRow}>
            <input
              data-remote-url-input="1"
              className={styles.urlInput}
              value={urlDraft}
              onChange={(event) => setUrlDraft(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter") void runAction("/navigate", { url: urlDraft })
              }}
              placeholder="登录页地址"
              spellCheck={false}
            />
            <button
              type="button"
              className={styles.primaryBtn}
              disabled={busy}
              onClick={() => void runAction("/navigate", { url: urlDraft })}
            >
              前往
            </button>
          </div>

          <div className={styles.screenWrap}>
            {!imageReady && !imageError ? <div className={styles.screenHint}>正在连接联机浏览器画面…</div> : null}
            {imageError ? <div className={styles.screenHint}>画面读取失败，请点右上角「刷新」重试</div> : null}
            <img
              key={active.port}
              className={styles.screen}
              src={screenshotUrl}
              alt="联机浏览器实时画面"
              draggable={false}
              onContextMenu={(event) => event.preventDefault()}
              onClick={onScreenshotClick}
              onLoad={() => {
                setImageReady(true)
                setImageError(false)
              }}
              onError={() => setImageError(true)}
            />
          </div>

          <div className={styles.hintLine}>
            在画面上直接点击输入框 / 按钮；扫码、短信验证码、切换账号都在这里完成。登录成功后账号会自动出现在渠道列表。
          </div>

          <div className={styles.textRow}>
            <input
              ref={inputRef}
              className={styles.textInput}
              value={textDraft}
              onChange={(event) => setTextDraft(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter") {
                  event.preventDefault()
                  void sendText()
                }
              }}
              placeholder="先点画面里的输入框，再在这里输入手机号 / 验证码 / 密码"
              spellCheck={false}
            />
            <button type="button" className={styles.primaryBtn} disabled={busy || !textDraft} onClick={() => void sendText()}>
              输入
            </button>
            <button
              type="button"
              className={styles.smallBtn}
              disabled={busy}
              onClick={() => void runAction("/key", { key: "Enter" })}
            >
              回车
            </button>
            <button
              type="button"
              className={styles.smallBtn}
              disabled={busy}
              onClick={() => void runAction("/key", { key: "Tab" })}
            >
              Tab
            </button>
            <button
              type="button"
              className={styles.smallBtn}
              disabled={busy}
              onClick={() => void runAction("/key", { key: "Backspace" })}
            >
              退格
            </button>
          </div>

          <div className={styles.footerRow}>
            <div className={styles.scrollBtns}>
              <button
                type="button"
                className={styles.smallBtn}
                disabled={busy}
                onClick={() => void runAction("/scroll", { deltaY: -520 })}
              >
                向上滚
              </button>
              <button
                type="button"
                className={styles.smallBtn}
                disabled={busy}
                onClick={() => void runAction("/scroll", { deltaY: 520 })}
              >
                向下滚
              </button>
              <button
                type="button"
                className={styles.smallBtn}
                disabled={busy}
                onClick={() => void runAction("/close", undefined, "已关闭该登录窗口")}
              >
                关闭窗口
              </button>
            </div>
            <span className={styles.notice}>{notice || (busy ? "执行中…" : "")}</span>
          </div>
        </>
      ) : null}
    </section>
  )
}