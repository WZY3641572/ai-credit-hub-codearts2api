import { useEffect, useState } from "react"

import { hostRpcCall } from "../../api/rpc"

/**
 * WorkBuddy 上游项目（L0NE-6/WorkBuddy-Daily）更新提示。
 *
 * 数据来自 jet-hub RPC `workbuddy.upstreamUpdate`：服务端每 6 小时查一次
 * GitHub main 的最新 commit，与镜像内集成的基线 SHA 比较；有新提交才返回
 * `hasUpdate: true`。用户点「知道了」后按最新 SHA 记住，等下一次上游再更新
 * 时重新提示；GitHub 不可达时服务端返回 `hasUpdate: false`，本组件静默不显示。
 */
type WorkBuddyUpdateInfo = {
  hasUpdate: boolean
  latestSha?: string
  latestShortSha?: string
  latestMessage?: string
  latestAt?: string
  latestUrl?: string
  compareUrl?: string
  integratedShortSha?: string
  integratedVersion?: string
  error?: string
}

const DISMISS_KEY = "c2a:workbuddy-upstream-notice-dismissed"

export function WorkBuddyUpdateNotice() {
  const [info, setInfo] = useState<WorkBuddyUpdateInfo | null>(null)
  const [dismissedSha, setDismissedSha] = useState<string>(() => {
    try {
      return localStorage.getItem(DISMISS_KEY) ?? ""
    } catch {
      return ""
    }
  })

  useEffect(() => {
    let alive = true
    hostRpcCall("workbuddy.upstreamUpdate", {})
      .then((value: WorkBuddyUpdateInfo) => {
        if (alive && value?.hasUpdate && value.latestSha) setInfo(value)
      })
      .catch(() => {})
    return () => {
      alive = false
    }
  }, [])

  if (!info || !info.hasUpdate || dismissedSha === info.latestSha) return null

  const actionUrl = info.compareUrl || info.latestUrl || "https://github.com/L0NE-6/WorkBuddy-Daily"

  return (
    <div
      role="status"
      style={{
        display: "flex",
        alignItems: "center",
        gap: 10,
        flexWrap: "wrap",
        margin: "10px 20px 0",
        padding: "8px 12px",
        borderRadius: 8,
        border: "1px solid color-mix(in srgb, #d97706 35%, var(--c2a-border))",
        background: "color-mix(in srgb, #d97706 8%, var(--c2a-surface))",
        color: "var(--c2a-text)",
        fontSize: 13,
        lineHeight: "20px",
      }}
    >
      <span
        style={{
          display: "inline-flex",
          alignItems: "center",
          gap: 6,
          fontWeight: 600,
          color: "#b45309",
        }}
      >
        WorkBuddy 上游有更新
      </span>
      <span style={{ color: "var(--c2a-text-2)" }}>
        {info.latestShortSha ? `WorkBuddy-Daily ${info.latestShortSha}` : "WorkBuddy-Daily"}
        {info.integratedShortSha ? `（当前集成 ${info.integratedShortSha}）` : ""}
        {info.latestMessage ? `：${info.latestMessage}` : ""}
      </span>
      <a
        href={actionUrl}
        target="_blank"
        rel="noreferrer"
        style={{ color: "#b45309", fontWeight: 600, textDecoration: "underline" }}
      >
        查看更新
      </a>
      <button
        type="button"
        onClick={() => {
          const sha = info.latestSha ?? ""
          setDismissedSha(sha)
          try {
            localStorage.setItem(DISMISS_KEY, sha)
          } catch {
            // localStorage 不可用（隐私模式等）时仅本次隐藏
          }
        }}
        style={{
          marginLeft: "auto",
          border: 0,
          background: "transparent",
          color: "var(--c2a-text-2)",
          cursor: "pointer",
          fontSize: 12,
          padding: "2px 6px",
        }}
      >
        知道了
      </button>
    </div>
  )
}