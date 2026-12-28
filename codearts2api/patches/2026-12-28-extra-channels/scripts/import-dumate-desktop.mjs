#!/usr/bin/env node
/**
 * 百度搭子桌面版凭据一键导入脚本。
 *
 * 读取本机 DuMate 客户端目录（默认 %APPDATA%/qianfan-desktop-app）里的
 * auth.json + .cookie-key，用 AES-256-GCM 解出登录 Cookie，并连同桌面端真实设备标识
 * （device_id.json）与客户端版本（app.json）一起提交到 codearts2api：
 *   POST /admin/extra/api/providers/dumate/accounts
 *
 * 这样后端同时持有 BDUSS 与 bce-sessionid，可同时领取网页端 200 + PC 端 300 积分。
 * 脚本不会在终端打印 Cookie / key / token。
 *
 * 用法：
 *   node scripts/import-dumate-desktop.mjs
 *   node scripts/import-dumate-desktop.mjs --label "我的百度搭子"
 *   CODEARTS2API_ADMIN_KEY=xxx node scripts/import-dumate-desktop.mjs --url http://127.0.0.1:18720
 *   node scripts/import-dumate-desktop.mjs --admin-key-file /data/admin-key
 *
 * Admin Key 获取顺序：--admin-key > --admin-key-file > 环境变量 CODEARTS2API_ADMIN_KEY / C2A_ADMIN_KEY
 * > 本机 docker exec codearts2api cat /data/admin-key（仅当容器名默认）。
 */
import { createDecipheriv } from "node:crypto"
import { execFileSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

const SKIP_DOMAINS = new Set([
  ".hm.baidu.com", "hao123.com", ".hao123.com",
  "yoojia.com", ".yoojia.com", "xlab.baidu.com",
])

function arg(name, fallback = "") {
  const argv = process.argv.slice(2)
  const at = argv.indexOf(`--${name}`)
  if (at >= 0 && argv[at + 1]) return argv[at + 1]
  const eq = argv.find((x) => x.startsWith(`--${name}=`))
  return eq ? eq.slice(name.length + 3) : fallback
}

function desktopDir() {
  return arg("dir") || process.env.DUMATE_DESKTOP_DIR || join(process.env.APPDATA || join(homedir(), "AppData", "Roaming"), "qianfan-desktop-app")
}

function decryptCookies(encB64, key) {
  if (typeof encB64 !== "string" || !encB64) return undefined
  const raw = Buffer.from(encB64, "base64")
  if (raw.length < 12 + 16 + 1) return undefined
  const iv = raw.subarray(0, 12)
  const tag = raw.subarray(12, 28)
  const ct = raw.subarray(28)
  let plain
  try {
    const gcm = createDecipheriv("aes-256-gcm", key, iv)
    gcm.setAuthTag(tag)
    plain = Buffer.concat([gcm.update(ct), gcm.final()]).toString("utf8")
  } catch {
    return undefined
  }
  let cookies
  try { cookies = JSON.parse(plain) } catch { return undefined }
  if (!Array.isArray(cookies) || cookies.length === 0) return undefined
  const parts = []
  const seen = new Set()
  for (const c of cookies) {
    if (!c || !c.name || SKIP_DOMAINS.has(c.domain)) continue
    const name = String(c.name)
    if (seen.has(name)) continue // 同名 Cookie（如不同域的 bce-sessionid）只保留第一条
    seen.add(name)
    parts.push(`${name}=${c.value}`)
  }
  return parts.length > 0 ? parts.join("; ") : undefined
}

function readAccounts(dir) {
  let auth, key
  try {
    auth = JSON.parse(readFileSync(join(dir, "auth.json"), "utf8"))
    key = readFileSync(join(dir, ".cookie-key"))
  } catch (error) {
    throw new Error(`读取桌面版凭据失败（${dir}）：${error.message}。请确认已安装并登录百度搭子桌面版。`)
  }
  if (key.length !== 32) throw new Error(".cookie-key 长度不是 32 字节，无法解密桌面版 Cookie")
  const out = []
  const seen = new Set()
  const push = (cookie, name) => {
    if (!cookie || seen.has(cookie)) return
    seen.add(cookie)
    out.push({ cookie, name })
  }
  for (const p of Array.isArray(auth.accountProfiles) ? auth.accountProfiles : []) {
    if (!p?.encryptedCookies) continue
    push(decryptCookies(p.encryptedCookies, key), String(p.displayName ?? "").trim())
  }
  // 当前活动账号优先放最前
  const active = (Array.isArray(auth.accountProfiles) ? auth.accountProfiles : []).find((p) => p?.profileId === auth.activeProfileId)
  if (active?.encryptedCookies) {
    const cookie = decryptCookies(active.encryptedCookies, key)
    if (cookie) {
      const idx = out.findIndex((x) => x.cookie === cookie)
      if (idx > 0) out.unshift(out.splice(idx, 1)[0])
    }
  }
  if (out.length === 0 && auth.cookies) {
    const name = String(active?.displayName ?? "").trim()
    push(decryptCookies(auth.cookies, key), name)
  }
  return out
}

function readDeviceId(dir) {
  try {
    const parsed = JSON.parse(readFileSync(join(dir, "qianfan_desk_xdg", "data", "sts", "device_id.json"), "utf8"))
    const id = typeof parsed?.device_id === "string" ? parsed.device_id.trim() : ""
    return /^1\|[a-z]+\./i.test(id) ? id : ""
  } catch {
    return ""
  }
}

function readClientVersion(dir) {
  try {
    const parsed = JSON.parse(readFileSync(join(dir, "app.json"), "utf8"))
    const candidates = [
      ...(Array.isArray(parsed?.pendingLaunchReports) ? parsed.pendingLaunchReports.map((r) => r?.version) : []),
      parsed?.fileAssociationSyncVersion,
    ].filter((v) => typeof v === "string" && /^\d+(?:\.\d+){1,3}$/.test(v.trim())).map((v) => v.trim())
    if (candidates.length > 0) {
      const parts = (v) => v.split(".").map(Number)
      candidates.sort((a, b) => {
        const av = parts(a), bv = parts(b)
        for (let i = 0; i < Math.max(av.length, bv.length); i += 1) {
          const d = (av[i] ?? 0) - (bv[i] ?? 0)
          if (d !== 0) return d > 0 ? -1 : 1
        }
        return 0
      })
      return candidates[0]
    }
  } catch {}
  return "1.0.105"
}

function readAdminKey() {
  const direct = arg("admin-key") || process.env.CODEARTS2API_ADMIN_KEY || process.env.C2A_ADMIN_KEY || ""
  if (direct.trim()) return direct.trim()
  const file = arg("admin-key-file")
  if (file) return readFileSync(file, "utf8").trim()
  try {
    const container = arg("container", "codearts2api")
    return execFileSync("docker", ["exec", container, "cat", "/data/admin-key"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim()
  } catch {}
  throw new Error("缺少 Admin Key：请用 --admin-key / --admin-key-file 或环境变量 CODEARTS2API_ADMIN_KEY 提供（容器内为 /data/admin-key）")
}

async function main() {
  const dir = desktopDir()
  const base = (arg("url") || process.env.CODEARTS2API_URL || "http://127.0.0.1:18720").replace(/\/+$/, "")
  const adminKey = readAdminKey()
  const accounts = readAccounts(dir)
  if (accounts.length === 0) throw new Error("没有从桌面版解出可用账号 Cookie，请先在百度搭子桌面端完成登录")
  const deviceId = readDeviceId(dir)
  const clientVersion = readClientVersion(dir)
  console.log(`发现 ${accounts.length} 个桌面版账号；设备标识：${deviceId ? "已读取（真实）" : "未读取（后台将随机生成，仅影响 PC 端签到）"}；客户端版本：${clientVersion}`)
  for (let i = 0; i < accounts.length; i += 1) {
    const acc = accounts[i]
    const label = arg("label") || acc.name || ""
    const res = await fetch(`${base}/admin/extra/api/providers/dumate/accounts`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${adminKey}` },
      body: JSON.stringify({ credential: acc.cookie, label, deviceId, clientVersion }),
    })
    const data = await res.json().catch(() => ({}))
    if (!res.ok || data.ok === false) {
      console.error(`账号 ${i + 1} 导入失败：${data.error ?? `HTTP ${res.status}`}`)
      process.exitCode = 1
      continue
    }
    const a = data.account ?? {}
    console.log(`账号 ${i + 1} 已导入：${a.label ?? label ?? "(未命名)"} · 模型 ${a.modelsCount ?? 0} 个 · 积分 ${a.status?.credits ?? "—"}${a.status?.creditsUnit ?? ""} · 状态 ${a.status?.ok ? "正常" : a.status?.error ?? "异常"}`)
  }
}

main().catch((error) => {
  console.error(String(error?.message ?? error))
  process.exit(1)
})