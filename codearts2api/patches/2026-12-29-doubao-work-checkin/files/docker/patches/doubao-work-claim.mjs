/**
 * 豆包「工作」签到 —— 官方活动页 UI 签到（对齐 GitHub tututashu/doubao-auto-checkin）。
 *
 * ## 关键发现（2026-12-29 实测）
 *
 * 1. 活动识别：使用豆包工作参数（`aid=1044603` 等）请求 `launch` 可拿到活动组
 *    `pc_incentive_task_mvp_v3`，`v3/detail` 的 `tasks[]` 中有 `daily_signin`。
 * 2. 纯 HTTP 领取恒失败（`710010702` / `biz_error.code=3`）的根本原因不是「必须要
 *    客户端 SDK 签名」：活动页只校验 `navigator.userAgent` 是否带
 *    `/SamanthaDoubao/` 子串。GitHub 项目 `tututashu/doubao-auto-checkin` 的
 *    做法是用客户端同款 UA 打开 `https://www.doubao.com/pc/agent-explore`，
 *    在页面里真实点击「每日签到 → 立即签到」，走官方前端自己的请求。
 * 3. 2026-12-29 在容器内用该方式为受控测试账号实测成功：
 *    点击前累计获得额度 0 点，点击后 `签到成功`、累计 200 点，平台余额刷新为 200。
 *
 * ## 本模块职责
 *
 * - 先走只读 detail 判断是否已签（快路径）；
 * - 未签时在容器内启动独立临时 Chromium（客户端 UA + 注入该账号 Cookie + 全新
 *   profile），打开活动页，幂等检查后真实点击「立即签到」；
 * - 只有页面按钮消失/出现成功文案才返回 claimed，绝不把失败报成成功；
 * - 浏览器进程与临时 profile 在结束时强制回收，不落盘凭据。
 *
 * 接线见 `docker/patch-doubao-provider-claim.mjs`（provider-credits 的 doubao.claim）。
 */

import { spawn } from "node:child_process"
import fs from "node:fs"

import {
  parseDoubaoCredential,
  doubaoCheckinQuery,
  DOUBAO_BASE_URL,
  DOUBAO_WEB_USER_AGENT,
} from "/app/node_modules/dsh-providers-hub/lib/doubao.js"
import { signDoubaoBogus } from "/app/node_modules/dsh-providers-hub/lib/doubao-bdms.js"

/** 豆包「工作」应用 ID（活动投放位）。 */
const WORK_AID = "1044603"
/** 每日签到任务码。 */
const ITEM_CODE = "daily_signin"
const TIMEOUT_MS = 20_000
const ACTIVITY_URL = "https://www.doubao.com/pc/agent-explore"
const BROWSER_CANDIDATES = [
  process.env.DSH_DOUBAO_BROWSER_PATH,
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
  "/usr/bin/google-chrome",
].filter(Boolean)

/** 活动页只认 navigator.userAgent 里的 SamanthaDoubao 子串（参考项目实测）。 */
const CLIENT_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " +
  "(KHTML, like Gecko) Chrome/147.0.0.0 Safari/537.36 SamanthaDoubao/2.33.3"

/** 历史粘贴 Cookie 里出现过 `%^7C` 这类被转义污染的片段，注入前还原成 `%7C`。 */
function normalizeCookie(raw) {
  return String(raw || "").replace(/%\^/g, "%").trim()
}

/** 工作区 query：缺任一项 launch 都不返回活动组。 */
function workQueryOf(credential) {
  const derived = new URLSearchParams(doubaoCheckinQuery(credential))
  const query = {
    aid: WORK_AID,
    real_aid: WORK_AID,
    device_platform: "web",
    version_code: "20800",
    samantha_web: "1",
    web_platform: "desktop",
    doubao_device_platform: "desktop",
    client_platform: "pc_client",
    pkg_type: "release_version",
    runtime: "web",
    runtime_version: "3.42.2",
    pc_version: "3.49.1",
    doubao_pc_version: "3.49.1",
    "use-olympus-account": "1",
    language: "zh",
    region: "CN",
    sys_region: "CN",
  }
  for (const key of ["device_id", "web_id", "tea_uuid"]) {
    const value = derived.get(key)
    if (value) query[key] = value
  }
  return query
}

function createClient(cookie, baseQuery) {
  return async function post(path, body) {
    try {
      const bogus = await signDoubaoBogus({ log: () => {} })
      const query = new URLSearchParams()
      for (const [key, value] of Object.entries(baseQuery)) query.set(key, String(value))
      query.set("a_bogus", bogus)
      const res = await fetch(`${DOUBAO_BASE_URL}${path}?${query.toString()}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "agw-js-conv": "str",
          cookie,
          "user-agent": DOUBAO_WEB_USER_AGENT,
          referer: `${DOUBAO_BASE_URL}/chat/`,
          origin: DOUBAO_BASE_URL,
        },
        body: JSON.stringify(body),
        redirect: "manual",
        signal: AbortSignal.timeout(TIMEOUT_MS),
      })
      const text = await res.text()
      let wire
      try {
        wire = JSON.parse(text.slice(0, 4_194_304))
      } catch {
        wire = undefined
      }
      return { status: res.status, wire }
    } catch (error) {
      return { status: 0, wire: undefined, transportError: String(error) }
    }
  }
}

function findSigninTask(wire) {
  const tasks = wire?.data?.tasks
  if (!Array.isArray(tasks)) return undefined
  return tasks.find((task) => task && task.campaign_code === ITEM_CODE)
}

function streakOf(task) {
  const days = Number(task?.daily_checkin?.continuous_days)
  return Number.isFinite(days) && days > 0 ? days : 0
}

function rewardOf(task) {
  const amount = Number(task?.daily_checkin?.reward?.reward_amount)
  return Number.isFinite(amount) && amount > 0 ? amount : 0
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

class CdpClient {
  constructor(url) {
    this.url = url
    this.seq = 0
    this.pending = new Map()
  }
  async connect(timeoutMs = 10_000) {
    this.ws = new WebSocket(this.url)
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("CDP WebSocket 连接超时")), timeoutMs)
      this.ws.addEventListener(
        "open",
        () => {
          clearTimeout(timer)
          resolve()
        },
        { once: true },
      )
      this.ws.addEventListener(
        "error",
        (event) => {
          clearTimeout(timer)
          reject(new Error(`CDP WebSocket 错误：${String(event?.message || "unknown")}`))
        },
        { once: true },
      )
    })
    this.ws.addEventListener("message", (event) => {
      let msg
      try {
        msg = JSON.parse(String(event.data))
      } catch {
        return
      }
      if (msg.id && this.pending.has(msg.id)) {
        const entry = this.pending.get(msg.id)
        this.pending.delete(msg.id)
        if (msg.error) entry.reject(new Error(msg.error.message || JSON.stringify(msg.error)))
        else entry.resolve(msg.result)
      }
    })
  }
  send(method, params = {}, timeoutMs = 20_000) {
    const id = ++this.seq
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject })
      try {
        this.ws.send(JSON.stringify({ id, method, params }))
      } catch (error) {
        this.pending.delete(id)
        reject(error)
        return
      }
      setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id)
          reject(new Error(`CDP ${method} 超时`))
        }
      }, timeoutMs).unref?.()
    })
  }
  close() {
    try {
      this.ws?.close()
    } catch {
      /* ignore */
    }
  }
}

function browserPath() {
  for (const candidate of BROWSER_CANDIDATES) {
    try {
      if (fs.existsSync(candidate)) return candidate
    } catch {
      /* ignore */
    }
  }
  return undefined
}

async function waitForPageTarget(port, deadline) {
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/json/list`, {
        signal: AbortSignal.timeout(2_000),
      })
      const list = await response.json()
      const page = list.find((item) => item?.type === "page" && item.webSocketDebuggerUrl)
      if (page) return page
    } catch {
      /* Chromium 还没起来 */
    }
    await sleep(250)
  }
  throw new Error("Chromium 启动后 CDP 端口未就绪")
}

/**
 * 用客户端 UA + 该账号 Cookie 打开官方活动页，幂等检查后点击「立即签到」。
 * 返回 ClaimOutcome 形状；任何异常都收成 failed，不向上抛。
 */
export async function claimViaBrowser(cookie) {
  const executable = browserPath()
  if (!executable) {
    return {
      kind: "failed",
      code: -1,
      message: "容器内找不到 Chromium，无法走官方活动页签到（DSH_DOUBAO_BROWSER_PATH=/usr/bin/chromium）",
    }
  }
  const port = 39100 + Math.floor(Math.random() * 2000)
  const profileDir = `/tmp/c2a-doubao-checkin-${Date.now()}-${Math.floor(Math.random() * 10000)}`
  let child
  let cdp
  try {
    child = spawn(
      executable,
      [
        "--headless=new",
        "--no-sandbox",
        "--disable-dev-shm-usage",
        "--disable-gpu",
        "--hide-scrollbars",
        "--mute-audio",
        "--no-first-run",
        "--disable-background-networking",
        "--window-size=1280,900",
        "--force-device-scale-factor=1",
        `--remote-debugging-port=${port}`,
        `--user-data-dir=${profileDir}`,
        `--user-agent=${CLIENT_UA}`,
        "about:blank",
      ],
      { stdio: ["ignore", "ignore", "pipe"], detached: true },
    )
    let stderrTail = ""
    child.stderr?.on("data", (chunk) => {
      stderrTail = (stderrTail + String(chunk)).slice(-2000)
    })

    const deadline = Date.now() + 25_000
    const target = await waitForPageTarget(port, deadline)
    cdp = new CdpClient(target.webSocketDebuggerUrl)
    await cdp.connect()

    await cdp.send("Page.enable")
    await cdp.send("Network.enable")
    await cdp.send("Runtime.enable")
    await cdp.send("Emulation.setUserAgentOverride", {
      userAgent: CLIENT_UA,
      acceptLanguage: "zh-CN,zh;q=0.9,en;q=0.8",
      platform: "Win32",
    })

    const cookies = []
    for (const pair of cookie.split(";").map((item) => item.trim()).filter(Boolean)) {
      const eq = pair.indexOf("=")
      if (eq <= 0) continue
      const name = pair.slice(0, eq).trim()
      const value = pair.slice(eq + 1).trim()
      if (!/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(name) || /[\r\n\0]/.test(value)) continue
      cookies.push({
        name,
        value,
        domain: ".doubao.com",
        path: "/",
        secure: true,
        sameSite: "Lax",
      })
    }
    if (cookies.length === 0) {
      return { kind: "failed", code: -1, message: "豆包 Cookie 为空或格式无效，请重新导入该账号 Cookie" }
    }
    await cdp.send("Network.setCookies", { cookies })

    const evaluate = async (expression) => {
      const response = await cdp.send("Runtime.evaluate", {
        expression,
        returnByValue: true,
        awaitPromise: true,
      })
      if (response?.exceptionDetails) {
        throw new Error(response.exceptionDetails.text || "页面脚本执行失败")
      }
      return response?.result?.value
    }
    const bodyText = () =>
      evaluate("document.body ? document.body.innerText.slice(0, 12000) : ''").catch(() => "")

    await cdp.send("Page.navigate", { url: ACTIVITY_URL })
    let body = ""
    for (let i = 0; i < 24; i += 1) {
      await sleep(1_500)
      body = await bodyText()
      if (
        body.includes("每日签到") ||
        body.includes("仅支持在豆包电脑版") ||
        body.includes("扫码登录")
      ) {
        break
      }
    }
    // 文案先出现、按钮后渲染，留出 SPA 完成挂载的时间。
    await sleep(2_500)
    body = await bodyText()

    if (body.includes("仅支持在豆包电脑版")) {
      return {
        kind: "failed",
        code: 710010702,
        message: "豆包活动页仍判定不是电脑版客户端（已带 SamanthaDoubao UA，可能页面校验升级）",
      }
    }
    if (body.includes("扫码登录") && !body.includes("每日签到")) {
      return {
        kind: "failed",
        code: 710012001,
        message: "豆包登录态已失效，请在平台重新导入该账号的 Cookie",
      }
    }

    // 找「每日签到」卡片：优先用页面稳定属性 data-reward-code="daily_signin"，
    // 找不到再回退按文案找按钮（与 GitHub 参考项目一致）。
    const initial = await evaluate(`(() => {
      const visible = (el) => {
        if (!el) return false;
        const r = el.getBoundingClientRect();
        if (r.width < 2 || r.height < 2) return false;
        const cs = getComputedStyle(el);
        return cs.display !== 'none' && cs.visibility !== 'hidden';
      };
      const card = document.querySelector('[data-reward-code="daily_signin"]');
      if (card) {
        const btn = [...card.querySelectorAll('button')].find(visible);
        if (btn) { window.__c2aDoubaoBtn = btn; btn.scrollIntoView({ block: 'center' }); return { hasCard: true, hasButton: true, text: (btn.innerText || '').trim() }; }
        return { hasCard: true, hasButton: false };
      }
      const texts = ['立即签到', '立即领取', '签到领额度'];
      const els = [...document.querySelectorAll('button, [role="button"], a')];
      for (const t of texts) {
        const cands = els.filter((el) => visible(el) && (el.innerText || '').trim() === t);
        if (cands.length) { const btn = cands[0]; window.__c2aDoubaoBtn = btn; btn.scrollIntoView({ block: 'center' }); return { hasCard: false, hasButton: true, text: (btn.innerText || '').trim() }; }
      }
      return { hasCard: false, hasButton: false };
    })()`)

    if (initial?.hasCard && !initial?.hasButton) {
      // 二次确认，避免页面刚渲染完按钮还没挂载时误判已签。
      await sleep(1_500)
      const recheck = await evaluate(`(() => {
        const card = document.querySelector('[data-reward-code="daily_signin"]');
        if (!card) return { hasCard: false, hasButton: false };
        const btn = [...card.querySelectorAll('button')].find((el) => {
          const r = el.getBoundingClientRect();
          return r.width >= 2 && r.height >= 2 && getComputedStyle(el).display !== 'none';
        });
        return { hasCard: true, hasButton: !!btn };
      })()`)
      if (recheck?.hasButton) {
        const box = await evaluate(`(() => { const btn = document.querySelector('[data-reward-code="daily_signin"] button'); if (!btn) return null; btn.scrollIntoView({ block: 'center' }); const r = btn.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`)
        return await clickAndConfirm(cdp, evaluate, box, 200)
      }
      return { kind: "already-claimed", message: "今日已领取豆包签到奖励（官方活动页已签）" }
    }

    if (initial?.hasButton) {
      await sleep(500)
      const box = await evaluate(`(() => { const btn = window.__c2aDoubaoBtn || document.querySelector('[data-reward-code="daily_signin"] button'); if (!btn) return null; btn.scrollIntoView({ block: 'center' }); const r = btn.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2, w: r.width, h: r.height }; })()`)
      const outcome = await clickAndConfirm(cdp, evaluate, box, 200)
      if (outcome.kind !== "failed") return outcome
      // 点击后如果页面提示已签，同样按已领处理。
      const latest = await bodyText()
      if (latest.includes("签到成功") || latest.includes("已签到") || latest.includes("明日再来")) {
        return { kind: "claimed", credit: 200, message: "今日已领取豆包签到奖励" }
      }
      return outcome
    }

    if (body.includes("每日签到") && !body.includes("立即签到")) {
      return { kind: "already-claimed", message: "今日已领取豆包签到奖励（官方活动页已签）" }
    }
    if (body.includes("每日签到")) {
      return { kind: "failed", code: -1, message: "活动页未找到可点击的「立即签到」按钮，页面可能已改版" }
    }
    return { kind: "inactive", message: "官方活动页未显示「每日签到」活动（该账号可能无签到玩法）" }
  } catch (error) {
    return {
      kind: "failed",
      code: -1,
      message: `豆包官方活动页签到失败：${String(error?.message || error).slice(0, 160)}`,
    }
  } finally {
    cdp?.close()
    try {
      if (child?.pid) process.kill(-child.pid, "SIGKILL")
    } catch {
      try {
        child?.kill?.("SIGKILL")
      } catch {
        /* ignore */
      }
    }
    try {
      fs.rmSync(profileDir, { recursive: true, force: true })
    } catch {
      /* ignore */
    }
  }
}

async function clickAndConfirm(cdp, evaluate, box, credit) {
  if (!box || !Number.isFinite(box.x) || !Number.isFinite(box.y)) {
    return { kind: "failed", code: -1, message: "已找到「立即签到」按钮但无法计算点击坐标" }
  }
  await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: box.x, y: box.y })
  await cdp.send("Input.dispatchMouseEvent", {
    type: "mousePressed",
    x: box.x,
    y: box.y,
    button: "left",
    clickCount: 1,
  })
  await cdp.send("Input.dispatchMouseEvent", {
    type: "mouseReleased",
    x: box.x,
    y: box.y,
    button: "left",
    clickCount: 1,
  })
  console.log("[doubao-browser-checkin] 已点击活动页「立即签到」")
  for (let i = 0; i < 18; i += 1) {
    await sleep(1_000)
    const state = await evaluate(`(() => {
      const card = document.querySelector('[data-reward-code="daily_signin"]');
      const btn = card ? [...card.querySelectorAll('button')].find((el) => {
        const r = el.getBoundingClientRect();
        return r.width >= 2 && r.height >= 2 && getComputedStyle(el).display !== 'none';
      }) : null;
      return { hasButton: !!btn, text: document.body ? document.body.innerText.slice(0, 6000) : '' };
    })()`).catch(() => null)
    const text = String(state?.text || "")
    if (state && !state.hasButton) {
      return { kind: "claimed", credit, message: "今日已领取豆包签到奖励" }
    }
    if (/签到成功|已签到|领取成功|明日再来|今日已领/.test(text)) {
      return { kind: "claimed", credit, message: "今日已领取豆包签到奖励" }
    }
  }
  return {
    kind: "failed",
    code: -1,
    message: "已点击「立即签到」但页面未确认成功（可能触发验证码或活动页改版），请稍后重试",
  }
}

/**
 * 豆包工作签到入口（与上游 `ClaimOutcome` 同形）。
 *
 * 先走只读 detail 快路径判断已签；未签时用官方活动页 UI 真实点击。
 * 只有页面确认按钮消失/出现成功文案才返回 claimed/already-claimed。
 */
export async function claimDoubaoWork(rawCredential) {
  // ⚠️ 上游 `jet-hub-rpc` 传进来的是**已 JSON.parse 过的对象**（`impl.claim(credential)`），
  // 但单测/其它调用方可能传字符串 ⇒ 两种都接住，不要二次 parse。
  const credential =
    typeof rawCredential === "string"
      ? parseDoubaoCredential(rawCredential)
      : rawCredential && typeof rawCredential === "object" && typeof rawCredential.cookie === "string"
        ? rawCredential
        : undefined
  if (!credential?.cookie) {
    return { kind: "inactive", message: "没有可用的豆包登录会话（请先在账号卡上导入 Cookie）" }
  }
  const cookie = normalizeCookie(credential.cookie)
  const normalizedCredential = { ...credential, cookie }
  const post = createClient(cookie, workQueryOf(normalizedCredential))

  // ① launch / detail：只读快路径。活动组为空或接口异常都不直接判死，
  //    继续走官方活动页（页面自己会加载活动，不依赖这里的工作区 query）。
  let group = ""
  let task
  try {
    const launch = await post("/alice/user/launch", {})
    const candidateGroup = launch.wire?.data?.ug_campaign_info?.campaign_group_code
    if (typeof candidateGroup === "string" && candidateGroup.length > 0) {
      group = candidateGroup
      const detail = await post("/alice/ug/campaign/v3/detail/", { campaign_group_code: group })
      task = findSigninTask(detail.wire)
      if (task?.daily_checkin?.checked_in_today === true) {
        return { kind: "already-claimed", message: "今日已领取豆包签到奖励" }
      }
    }
  } catch {
    /* 只读探测失败不阻塞官方活动页流程 */
  }

  // ② 未签：走官方活动页 UI（客户端 UA + 全新临时 Chromium），与 GitHub
  //    tututashu/doubao-auto-checkin 相同的点击链路。
  const outcome = await claimViaBrowser(cookie)
  if (outcome.kind !== "claimed" && outcome.kind !== "already-claimed") return outcome

  // ③ 成功后尽量回读 detail 补充连续天数/实际额度；读不到也不否定页面成功结果。
  let credit = outcome.credit || 200
  let streakDays = 0
  if (group) {
    try {
      const after = await post("/alice/ug/campaign/v3/detail/", { campaign_group_code: group })
      const nowTask = findSigninTask(after.wire)
      if (nowTask?.daily_checkin?.checked_in_today === true) {
        credit = rewardOf(nowTask) || credit
        streakDays = streakOf(nowTask)
      }
    } catch {
      /* ignore */
    }
  }
  return {
    kind: outcome.kind,
    credit,
    streakDays,
    isStreakDay: streakDays > 0,
    message: outcome.message || "今日已领取豆包签到奖励",
  }
}