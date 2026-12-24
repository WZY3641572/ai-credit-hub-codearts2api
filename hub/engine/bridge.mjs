#!/usr/bin/env node
// AI Credits Hub <-> dsh-checkin-all 引擎桥接
// 所有命令均以 JSON 输出到 stdout，日志写 stderr。
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { readFile, writeFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { Runner } from './package/lib/runner.js'
import { loadConfig, saveConfig } from './package/lib/store.js'
import {
  listAccounts, addAccount, removeAccount, addQoder, addDoubao,
} from './package/lib/checkin-secrets.js'
import {
  CLIENT_ID, OAUTH_SCOPES, OAUTH_AUDIENCE, accountOrigin, namespacePaths,
} from './package/lib/paths.js'
import { saveCredential } from './package/lib/credentials.js'
import {
  startOfficeAceLogin, pollOfficeAceCode, exchangeOfficeAceCode,
} from './package/lib/providers/officeace.js'

const out = (obj) => process.stdout.write(JSON.stringify(obj) + '\n')
const errLog = (m) => process.stderr.write(String(m) + '\n')
const runner = new Runner({ log: errLog })
const ENGINE_HOME = process.env.DSH_CHECKIN_ALL_HOME || join(process.env.HOME || '.', '.dsh', 'dsh-checkin-all')
const minimaxLoginPath = join(ENGINE_HOME, 'minimax-login.json')
const officeaceLoginPath = join(ENGINE_HOME, 'officeace-login.json')

const [, , cmd, arg1, arg2] = process.argv

function publicAccount(a) {
  return { id: String(a.id || ''), name: a.name || '', savedAt: a.savedAt || '' }
}

async function cmdMeta() {
  return runner.meta().map((m) => ({
    id: m.id, name: m.name, short: m.short, unit: m.unit,
    timeZoneMode: m.timeZoneMode || '', color: m.color || '',
  }))
}

async function cmdAccounts() {
  const metas = runner.meta()
  const result = {}
  for (const m of metas) {
    let accounts = []
    try { accounts = (await listAccounts(m.id)).map(publicAccount) } catch { accounts = [] }
    result[m.id] = { accounts }
  }
  return { ok: true, engine: 'dsh-checkin-all', accounts: result }
}

async function cmdStatus(provider) {
  const metas = runner.meta()
  const ids = provider ? [provider] : metas.map((m) => m.id)
  const result = {}
  for (const id of ids) {
    const meta = metas.find((m) => m.id === id)
    if (!meta) { result[id] = { error: 'UNKNOWN_PROVIDER' }; continue }
    let account = {}
    try { account = await runner.account(id) } catch (e) { account = { loggedIn: false, detail: e.message } }
    let accounts = []
    try { accounts = (await listAccounts(id)).map(publicAccount) } catch { accounts = [] }
    result[id] = { meta: { id: meta.id, name: meta.name, unit: meta.unit }, account, accounts }
  }
  return { ok: true, providers: result }
}

async function cmdAddAccount(provider, payloadJson) {
  const payload = JSON.parse(payloadJson || '{}')
  const name = (payload.name || '').toString().slice(0, 24)
  const fields = { ...payload }
  delete fields.name
  let saved
  if (provider === 'qoder') {
    saved = await addQoder({ pat: fields.pat || '', region: fields.region || 'cn', ...(name ? { name } : {}) })
  } else if (provider === 'doubao') {
    saved = await addDoubao({ cookie: fields.cookie || '', ...(name ? { name } : {}) })
  } else {
    saved = await addAccount(provider, { ...(name ? { name } : {}), ...fields })
  }
  return { ok: true, account: publicAccount(saved || {}) }
}

async function cmdRemoveAccount(provider, id) {
  const removed = await removeAccount(provider, id)
  return { ok: !!removed, removed }
}

async function cmdCheckin(provider) {
  try {
    const r = await runner.run(provider, { trigger: 'manual' })
    return { ok: true, result: r }
  } catch (e) {
    const r = e && e.result ? e.result : null
    return { ok: false, error: e.message || String(e), result: r }
  }
}

async function cmdCheckinAll() {
  const metas = runner.meta().filter((m) => m.id !== 'epic')
  const results = []
  for (const m of metas) {
    try {
      const r = await runner.run(m.id, { trigger: 'manual' })
      results.push({ provider: m.id, ok: true, result: r })
    } catch (e) {
      results.push({ provider: m.id, ok: false, error: e.message || String(e), result: e && e.result ? e.result : null })
    }
  }
  return { ok: true, results }
}

async function cmdPanel(provider) {
  try {
    const p = await runner.panel(provider)
    return { ok: true, panel: p }
  } catch (e) {
    return { ok: false, error: e.message || String(e), panel: null }
  }
}

// ───────── 特殊平台：MiniMax Code 设备码登录（跨进程：start 存盘 → poll 续查） ─────────

const b64url = (buf) => Buffer.from(buf).toString('base64url')

async function postForm(url, fields, timeoutMs = 20_000) {
  const body = new URLSearchParams(fields).toString()
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', 'user-agent': 'MiniMaxCode' },
    body,
    signal: AbortSignal.timeout(timeoutMs),
  })
  const text = await response.text()
  let json = null
  try { json = text ? JSON.parse(text) : null } catch { /* 非 JSON */ }
  return { ok: response.ok, status: response.status, body: json, text }
}

async function cmdMinimaxLoginStart(region = 'cn') {
  const buildEnv = 'prod'
  if (region !== 'cn' && region !== 'en') return { ok: false, error: 'region 只能是 cn 或 en' }
  const verifier = b64url(randomBytes(32))
  const challenge = b64url(createHash('sha256').update(verifier).digest())
  const url = `${accountOrigin(buildEnv, region)}/oauth2/device/code`
  const res = await postForm(url, {
    client_id: CLIENT_ID, scope: OAUTH_SCOPES.join(' '), audience: OAUTH_AUDIENCE,
    code_challenge: challenge, code_challenge_method: 'S256',
  })
  if (!res.ok || !res.body) return { ok: false, error: `申请 MiniMax 登录码失败（HTTP ${res.status}）` }
  const b = res.body
  if (!b.device_code || !b.user_code) return { ok: false, error: 'MiniMax 没有返回设备码' }
  const st = {
    buildEnv, region, verifier,
    deviceCode: b.device_code, userCode: b.user_code,
    verificationUri: b.verification_uri || 'https://account.minimax.cn/oauth-authorize',
    verificationUriComplete: b.verification_uri_complete || b.verification_uri || '',
    intervalSec: Number(b.interval) || 3,
    expiresAtMs: Date.now() + (Number(b.expires_in) || 300) * 1000,
  }
  await writeFile(minimaxLoginPath, JSON.stringify(st), { mode: 0o600 })
  return {
    ok: true, status: 'pending', user_code: st.userCode,
    verification_url: st.verificationUriComplete || st.verificationUri,
    verification_uri: st.verificationUri,
    expires_in: Math.max(0, Math.round((st.expiresAtMs - Date.now()) / 1000)),
    interval: st.intervalSec, region,
  }
}

async function cmdMinimaxLoginPoll() {
  let st
  try { st = JSON.parse(await readFile(minimaxLoginPath, 'utf8')) } catch {
    return { ok: false, error: '没有进行中的 MiniMax 登录，请先获取登录码' }
  }
  if (Date.now() > st.expiresAtMs) {
    await rm(minimaxLoginPath, { force: true })
    return { ok: true, status: 'expired', message: '登录码已过期，请重新获取' }
  }
  const res = await postForm(`${accountOrigin(st.buildEnv, st.region)}/oauth2/token`, {
    grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
    device_code: st.deviceCode, client_id: CLIENT_ID, code_verifier: st.verifier,
  })
  const err = res.body && res.body.error
  if (res.ok && res.body && res.body.access_token) {
    const expiresIn = Number(res.body.expires_in) || 3600
    const scopes = String(res.body.scope || '').split(/\s+/).filter(Boolean)
    const grant = {
      accessToken: res.body.access_token,
      refreshToken: res.body.refresh_token || '',
      expiresAtMs: Date.now() + expiresIn * 1000,
      scopes: scopes.length ? scopes : OAUTH_SCOPES,
      loginEpoch: randomUUID(),
    }
    const ns = namespacePaths({ buildEnv: st.buildEnv, region: st.region })
    const saved = await saveCredential(ns, grant)
    await rm(minimaxLoginPath, { force: true })
    return { ok: true, status: 'ok', region: st.region, expires_at: new Date(saved.expiresAtMs).toISOString() }
  }
  if (err === 'access_denied' || err === 'denied') {
    await rm(minimaxLoginPath, { force: true })
    return { ok: true, status: 'denied', message: '授权被拒绝，请重新获取登录码' }
  }
  if (err === 'expired_token') {
    await rm(minimaxLoginPath, { force: true })
    return { ok: true, status: 'expired', message: '登录码已过期，请重新获取' }
  }
  if (err === 'slow_down') {
    st.intervalSec = (Number(st.intervalSec) || 3) + 5
    await writeFile(minimaxLoginPath, JSON.stringify(st), { mode: 0o600 })
  }
  return {
    ok: true, status: 'pending',
    seconds_left: Math.max(0, Math.round((st.expiresAtMs - Date.now()) / 1000)),
  }
}

// ───────── 特殊平台：OfficeAce（华为云 OAuth）跨进程登录 ─────────

async function cmdOfficeAceLoginStart() {
  const s = await startOfficeAceLogin()
  const st = {
    state: s.state, codeVerifier: s.codeVerifier, dpopPrivateJwk: s.dpopPrivateJwk,
    url: s.url, expiresAtMs: Date.now() + 300_000,
  }
  await writeFile(officeaceLoginPath, JSON.stringify(st), { mode: 0o600 })
  return { ok: true, status: 'pending', url: s.url, expires_in: 300 }
}

async function cmdOfficeAceLoginPoll() {
  let st
  try { st = JSON.parse(await readFile(officeaceLoginPath, 'utf8')) } catch {
    return { ok: false, error: '没有进行中的 OfficeAce 登录，请先发起授权' }
  }
  if (Date.now() > st.expiresAtMs) {
    await rm(officeaceLoginPath, { force: true })
    return { ok: true, status: 'expired', message: '授权超时（5 分钟），请重新发起' }
  }
  const code = await pollOfficeAceCode(st.state)
  if (!code) {
    return { ok: true, status: 'pending', seconds_left: Math.max(0, Math.round((st.expiresAtMs - Date.now()) / 1000)) }
  }
  const cred = await exchangeOfficeAceCode(code, st.codeVerifier, st.dpopPrivateJwk)
  let existing
  try {
    existing = (await listAccounts('officeace')).find((a) => a.cred && cred.projectId && a.cred.projectId === cred.projectId)
  } catch { existing = undefined }
  const record = await addAccount('officeace', {
    ...(existing ? { id: existing.id } : { name: 'OfficeAce 主号' }),
    cred,
  })
  await rm(officeaceLoginPath, { force: true })
  return {
    ok: true, status: 'ok',
    account: { id: String(record.id), name: record.name || '' },
    expires_at: cred.expiresAt,
  }
}

async function main() {
  switch (cmd) {
    case 'meta': return out({ ok: true, meta: await cmdMeta() })
    case 'accounts': return out(await cmdAccounts())
    case 'status': {
      if (arg1 && arg1 !== 'all') return out(await cmdStatus(arg1))
      const all = await cmdStatus(null)
      // status all 只返回本地可得的账号配置，不做逐平台网络探测；网络探测用 status <provider>
      const cfg = await loadConfig()
      return out({ ...all, config: { enabled: cfg.enabled, time: cfg.time }, engine: 'dsh-checkin-all' })
    }
    case 'add-account': return out(await cmdAddAccount(arg1, arg2))
    case 'remove-account': return out(await cmdRemoveAccount(arg1, arg2))
    case 'checkin': return out(await cmdCheckin(arg1))
    case 'checkin-all': return out(await cmdCheckinAll())
    case 'panel': return out(await cmdPanel(arg1))
    case 'config': {
      const cfg = await loadConfig()
      return out({ ok: true, config: { enabled: cfg.enabled, time: cfg.time, catchUp: cfg.catchUp, epic: cfg.epic, providers: cfg.providers || {} } })
    }
    case 'set-time': {
      if (!/^\d{2}:\d{2}$/.test(arg1 || '')) return out({ ok: false, error: 'time must be HH:MM' })
      await saveConfig({ time: arg1 })
      return out({ ok: true, time: arg1 })
    }
    case 'set-enabled': {
      const enabled = arg1 === '1' || arg1 === 'true'
      await saveConfig({ enabled })
      return out({ ok: true, enabled })
    }
    case 'minimax-login-start': return out(await cmdMinimaxLoginStart(arg1 || 'cn'))
    case 'minimax-login-poll': return out(await cmdMinimaxLoginPoll())
    case 'officeace-login-start': return out(await cmdOfficeAceLoginStart())
    case 'officeace-login-poll': return out(await cmdOfficeAceLoginPoll())
    default:
      return out({ ok: false, error: 'unknown command: ' + cmd })
  }
}

main().catch((e) => { out({ ok: false, error: e && e.message ? e.message : String(e) }); process.exitCode = 1 })