#!/usr/bin/env node
// 2026-12-29 WorkBuddy(国内 buddy) 成长中心补全 + 自动签到接入。
// 修改两个文件：
//   1. buddy-growth.js：在 collectBuddyGrowth 末尾并入
//      - 猫猫旅行：查状态 → 到家领奖 → 能量开猫猫盲盒 → 派猫猫出行（每日一次）
//      - 活动页任务领奖（/portal/activity/tasks，只领已完成未入账）
//      - 补偿积分自动领取
//   2. jet-hub-rpc.js：自动签到的 buddy 调用带 runTasks:true，使成长中心随每日自动签到执行。
import fs from 'node:fs'

const MARK = 'c2a-workbuddy-growth-extra'
const files = process.argv.slice(2)
if (files.length < 1) {
  console.error('usage: patch_workbuddy_growth.mjs <buddy-growth.js> [jet-hub-rpc.js]')
  process.exit(2)
}
const growthPath = files[0]
const rpcPath = files[1]

function mustReplace(text, anchor, replacement, label) {
  const first = text.indexOf(anchor)
  if (first < 0) throw new Error(`${label}: anchor not found`)
  if (text.indexOf(anchor, first + anchor.length) >= 0) throw new Error(`${label}: anchor matched more than once`)
  return text.slice(0, first) + replacement + text.slice(first + anchor.length)
}

// ── 1. buddy-growth.js ──────────────────────────────────────────────────────
let growth = fs.readFileSync(growthPath, 'utf8')
if (!growth.includes(MARK)) {
  const extraCode = `
// ── ${MARK}: 猫猫旅行 / 活动页任务 / 补偿积分（2026-12-29）────────────────────
const C2A_DAILY_GROWTH_BASES = ['/v2/activity/growth', '/activity/growth']
async function c2aDailyGrowthCall(method, suffix, credential, product, body, fetcher, clientPlatform = 'web') {
    let last = null
    for (const base of C2A_DAILY_GROWTH_BASES) {
        const path = base + suffix
        const res = method === 'GET'
            ? await getGrowthJson(path, credential, product, fetcher, clientPlatform)
            : await postGrowthJson(path, credential, product, body === undefined ? {} : body, fetcher, clientPlatform)
        last = res
        if (res.ok) {
            const code = res.body && typeof res.body.code === 'number' ? res.body.code : -1
            if (code === 0) return res
            if (res.status !== 404 && code !== 404) return res
        } else if (res.status !== 404 && !(res.nonJson && res.status === 404)) {
            return res
        }
    }
    return last
}
function c2aIsAuthFailure(res) {
    if (!res) return false
    const msg = res.ok && res.body ? readString(res.body, 'msg') : (res.message || '')
    if (/no active buddy|insufficient energy|no unclaimed travel|not adopted|尚未领养/i.test(msg)) return false
    if (res.status === 401 || res.status === 403) return true
    if (res.ok && res.body) {
        const code = typeof res.body.code === 'number' ? res.body.code : -1
        if (code === 401 || code === 403) return true
    }
    return false
}
function c2aHistoryMessage(res) {
    if (!res) return '无响应'
    if (res.ok && res.body) {
        const msg = readString(res.body, 'msg')
        return msg.length > 0 ? msg : ('code ' + String(res.body.code))
    }
    return res.message || ('HTTP ' + String(res.status || '?'))
}
function c2aReadData(res) {
    if (res && res.ok && res.body && typeof res.body.data === 'object' && res.body.data !== null) return res.body.data
    return {}
}
function c2aValidRouteToken(value) {
    return typeof value === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(value)
}
function c2aCampaignCodesFromLink(link) {
    const out = []
    if (typeof link !== 'string' || link.length === 0) return out
    try {
        const u = new URL(link, 'https://copilot.tencent.com')
        for (const code of u.searchParams.getAll('activity_code')) out.push(code)
    } catch (_) {}
    return out
}
/**
 * 每日成长中心操作（在连登链之后执行）：
 * 猫猫旅行状态/领取/能量开盒/派猫猫出行、活动页任务领奖、补偿积分。
 * 只领取账号已经达成或开放且幂等的奖励，不伪造任何进度/埋点。
 */
async function collectBuddyGrowthDailyExtras(credential, product, fetcher, roundDeadlineAt) {
    const rows = []
    const notes = []
    let credit = 0
    let claimedCount = 0
    let expired = false
    const budgetLeft = () => {
        if (roundDeadlineAt === undefined || Date.now() < roundDeadlineAt) return true
        if (notes.indexOf('成长中心日常奖励：本轮时间预算已用尽，剩余步骤未执行') < 0) {
            notes.push('成长中心日常奖励：本轮时间预算已用尽，剩余步骤未执行')
        }
        return false
    }
    const markExpired = (res) => {
        if (c2aIsAuthFailure(res)) expired = true
    }
    // A. 猫猫旅行：先领现有礼物，再判断是否可开猫猫盲盒/派出
    let travelState = 'unknown'
    let dailyLimit = false
    let travelLocationName = ''
    if (budgetLeft()) {
        const statusRes = await c2aDailyGrowthCall('GET', '/buddy/travel/status', credential, product, undefined, fetcher)
        markExpired(statusRes)
        if (c2aIsAuthFailure(statusRes)) {
            rows.push({ taskCode: '(猫猫旅行)', ok: true, message: '凭据已失效（HTTP 401/403）' })
        } else if (statusRes && statusRes.ok && statusRes.body && statusRes.body.code === 0) {
            const data = c2aReadData(statusRes)
            const rawState = readString(data, 'state')
            if (rawState === 'idle' || rawState === 'traveling' || rawState === 'arrived') {
                travelState = rawState
                dailyLimit = data.daily_limit_reached === true
                const loc = typeof data.location === 'object' && data.location !== null ? data.location : {}
                travelLocationName = readString(loc, 'name')
            } else {
                rows.push({ taskCode: '(猫猫旅行)', ok: false, message: '猫猫旅行状态无法识别：' + rawState })
            }
            if (rawState === 'arrived') {
                const recordId = readString(data, 'record_id')
                const claimBody = recordId.length > 0 ? { record_id: recordId } : {}
                const claimRes = await c2aDailyGrowthCall('POST', '/buddy/travel/claim', credential, product, claimBody, fetcher)
                markExpired(claimRes)
                if (claimRes && claimRes.ok && claimRes.body && claimRes.body.code === 0) {
                    const cd = c2aReadData(claimRes)
                    const got = readNumber(cd, 'reward_credit')
                    credit += got
                    claimedCount += got > 0 ? 1 : 0
                    travelState = 'idle'
                    rows.push({ taskCode: '(猫猫旅行领奖)', ok: true, message: '已领取猫猫旅行礼物' + (got > 0 ? ' +' + got + ' 积分' : '') })
                } else if (claimRes && claimRes.ok && claimRes.body && claimRes.body.code === 400 && /no unclaimed travel/i.test(readString(claimRes.body, 'msg'))) {
                    travelState = 'idle'
                } else {
                    // 领奖失败时不派发、不开盒，避免覆盖未领礼物记录
                    rows.push({ taskCode: '(猫猫旅行领奖)', ok: false, message: '领取猫猫旅行礼物失败：' + c2aHistoryMessage(claimRes) })
                }
            } else if (rawState === 'traveling') {
                rows.push({ taskCode: '(猫猫旅行)', ok: true, message: '猫猫正在旅行' + (travelLocationName.length > 0 ? '（' + travelLocationName + '）' : '') })
            }
        } else {
            rows.push({ taskCode: '(猫猫旅行)', ok: false, message: '查询猫猫旅行状态失败：' + c2aHistoryMessage(statusRes) })
        }
    }
    // B. 能量开猫猫盲盒：只有明确 idle 时才开，避免覆盖在途旅行记录
    if (!expired && travelState === 'idle' && budgetLeft()) {
        const quotaRes = await c2aDailyGrowthCall('GET', '/buddy/quota', credential, product, undefined, fetcher)
        markExpired(quotaRes)
        if (!c2aIsAuthFailure(quotaRes) && quotaRes && quotaRes.ok && quotaRes.body && quotaRes.body.code === 0) {
            const qd = c2aReadData(quotaRes)
            const affordable = readNumber(qd, 'affordable')
            const maxOpenRaw = readNumber(qd, 'max_open_count')
            const maxOpen = maxOpenRaw > 0 ? maxOpenRaw : 1
            if (affordable > 0) {
                const count = Math.min(affordable, maxOpen)
                const openRes = await c2aDailyGrowthCall('POST', '/buddy/open', credential, product, { count: count, client_token: 'jh-' + crypto.randomUUID() }, fetcher)
                markExpired(openRes)
                if (openRes && openRes.ok && openRes.body && openRes.body.code === 0) {
                    claimedCount += 1
                    rows.push({ taskCode: '(猫猫盲盒)', ok: true, message: '已用能量开猫猫盲盒 ×' + count })
                } else {
                    const msg = c2aHistoryMessage(openRes)
                    if (!/insufficient energy|not enough|能量不足/i.test(msg)) {
                        rows.push({ taskCode: '(猫猫盲盒)', ok: false, message: '开猫猫盲盒失败：' + msg })
                    }
                }
            }
        }
    }
    // C. 派猫猫出行：每日仅一次；idle 且今日未派过才派
    if (!expired && travelState === 'idle' && budgetLeft()) {
        if (dailyLimit) {
            rows.push({ taskCode: '(派猫猫出行)', ok: true, message: '今日猫猫出行名额已用完' })
        } else {
            const cfgRes = await c2aDailyGrowthCall('GET', '/buddy/travel/config', credential, product, undefined, fetcher)
            markExpired(cfgRes)
            if (cfgRes && cfgRes.ok && cfgRes.body && cfgRes.body.code === 0) {
                const cd = c2aReadData(cfgRes)
                const locations = Array.isArray(cd.locations) ? cd.locations : []
                const loc = locations.length > 0 && typeof locations[0] === 'object' && locations[0] !== null ? locations[0] : null
                if (loc !== null) {
                    const depRes = await c2aDailyGrowthCall('POST', '/buddy/travel/depart', credential, product, { location_id: loc.id }, fetcher)
                    markExpired(depRes)
                    if (depRes && depRes.ok && depRes.body && depRes.body.code === 0) {
                        const dd = c2aReadData(depRes)
                        const dloc = typeof dd.location === 'object' && dd.location !== null ? dd.location : loc
                        const name = readString(dloc, 'name') || readString(loc, 'name') || '目的地'
                        const dur = readNumber(dd, 'duration_hours') || readNumber(dloc, 'duration_hours') || readNumber(loc, 'duration_hours')
                        claimedCount += 1
                        rows.push({ taskCode: '(派猫猫出行)', ok: true, message: '已派猫猫去' + name + (dur > 0 ? '（约 ' + dur + ' 小时后回）' : '') })
                    } else if (depRes && depRes.status === 403 && /no active buddy/i.test(c2aHistoryMessage(depRes))) {
                        rows.push({ taskCode: '(派猫猫出行)', ok: true, message: '尚未领养猫猫，跳过出行' })
                    } else if (depRes && depRes.ok && depRes.body && /daily_limit|already/i.test(readString(depRes.body, 'msg'))) {
                        rows.push({ taskCode: '(派猫猫出行)', ok: true, message: '今日猫猫出行名额已用完' })
                    } else {
                        rows.push({ taskCode: '(派猫猫出行)', ok: false, message: '派猫猫出行失败：' + c2aHistoryMessage(depRes) })
                    }
                }
            } else if (!c2aIsAuthFailure(cfgRes)) {
                rows.push({ taskCode: '(派猫猫出行)', ok: false, message: '查询猫猫旅行配置失败：' + c2aHistoryMessage(cfgRes) })
            }
        }
    }
    // D. 补偿积分（一次性/活动补偿；只有 active 且未领才领）
    if (!expired && budgetLeft()) {
        const stRes = await postGrowthJson('/billing/meter/compensation-status', credential, product, {}, fetcher)
        markExpired(stRes)
        if (stRes && stRes.ok && stRes.body && stRes.body.code === 0) {
            const sd = c2aReadData(stRes)
            if (sd.active === true && sd.claimed !== true) {
                const num = readNumber(sd, 'credit_num')
                if (num > 0) {
                    const cRes = await postGrowthJson('/billing/meter/claim-compensation', credential, product, {}, fetcher)
                    markExpired(cRes)
                    if (cRes && cRes.ok && cRes.body && cRes.body.code === 0) {
                        const cd = c2aReadData(cRes)
                        const gotRaw = readNumber(cd, 'credit')
                        const got = gotRaw > 0 ? gotRaw : num
                        credit += got
                        claimedCount += 1
                        rows.push({ taskCode: '(补偿积分)', ok: true, message: '已领取补偿积分 +' + got + ' 积分' })
                    } else if (!c2aIsAuthFailure(cRes)) {
                        rows.push({ taskCode: '(补偿积分)', ok: false, message: '领取补偿积分失败：' + c2aHistoryMessage(cRes) })
                    }
                }
            }
        }
    }
    // E. 活动页任务领奖：从官方横幅 + 默认活动码发现活动，只领已完成未入账的任务
    if (!expired && budgetLeft()) {
        const campaigns = []
        const addCampaign = (code) => { if (c2aValidRouteToken(code) && campaigns.indexOf(code) < 0) campaigns.push(code) }
        try {
            const bRes = await getGrowthJson('/v2/activity/workbuddy/banner', credential, product, fetcher)
            markExpired(bRes)
            if (bRes && bRes.ok && bRes.body && bRes.body.code === 0) {
                const data = c2aReadData(bRes)
                addCampaign(readString(data, 'activity_id'))
                const action = typeof data.action === 'object' && data.action !== null ? data.action : {}
                for (const link of [action.url, action.fallback_url]) {
                    for (const code of c2aCampaignCodesFromLink(link)) addCampaign(code)
                }
            }
        } catch (_) {}
        addCampaign('campaign_reporter_2026')
        for (const camp of campaigns.slice(0, 6)) {
            if (!budgetLeft() || expired) break
            const qRes = await getGrowthJson('/portal/activity/tasks?activity_code=' + encodeURIComponent(camp), credential, product, fetcher, 'miniprogram')
            markExpired(qRes)
            if (c2aIsAuthFailure(qRes)) break
            if (!(qRes && qRes.ok && qRes.body && qRes.body.code === 0)) continue
            const data = c2aReadData(qRes)
            const progressRows = Array.isArray(data.progress) ? data.progress : []
            const progressByCode = {}
            for (const p of progressRows) {
                if (p && typeof p === 'object' && typeof p.task_code === 'string') progressByCode[p.task_code] = p
            }
            const tasks = Array.isArray(data.tasks) ? data.tasks : []
            for (const t of tasks) {
                if (!budgetLeft() || expired) break
                if (!t || typeof t !== 'object' || t.enabled === false) continue
                const tcode = t.task_code
                if (!c2aValidRouteToken(tcode)) continue
                const prog = progressByCode[tcode] || {}
                if (prog.claimed_at) continue
                const target = readNumber(t, 'target_count')
                const cur = readNumber(prog, 'progress')
                const completed = !!prog.completed_at || (target > 0 && cur >= target)
                if (!completed) continue
                const claimRes = await postGrowthJson('/portal/activity/tasks/' + encodeURIComponent(tcode) + '/claim?activity_code=' + encodeURIComponent(camp), credential, product, {}, fetcher, 'miniprogram')
                markExpired(claimRes)
                if (claimRes && claimRes.ok && claimRes.body && claimRes.body.code === 0) {
                    const cd = c2aReadData(claimRes)
                    const gotRaw = readNumber(cd, 'credit')
                    const got = gotRaw > 0 ? gotRaw : readNumber(t, 'reward_credit')
                    credit += got
                    claimedCount += 1
                    const title = readString(t, 'title') || tcode
                    rows.push({ taskCode: '(活动:' + title + ')', ok: true, message: '已领取活动任务「' + title + '」' + (got > 0 ? ' +' + got + ' 积分' : '') })
                } else if (!c2aIsAuthFailure(claimRes)) {
                    const title = readString(t, 'title') || tcode
                    rows.push({ taskCode: '(活动:' + title + ')', ok: false, message: '领取活动任务「' + title + '」失败：' + c2aHistoryMessage(claimRes) })
                }
            }
        }
    }
    return { credit, claimedCount, rows, notes, expired }
}
`
  const insertAnchor = 'export async function collectBuddyGrowth(credential, product, entry, budgetMs, roundDeadlineAt) {'
  growth = mustReplace(growth, insertAnchor, extraCode + '\n' + insertAnchor, 'buddy-growth insert')
  const callAnchor = `    expired = expired || extras.expired;
    const extraRows = extras.rows.map((row) => ({
        taskCode: row.taskCode, ok: row.ok, message: row.message,
    }));`
  const callReplacement = `    // ${MARK}: 猫猫旅行/派猫猫出行、活动页任务、补偿积分并入成长中心
    try {
        const dailyExtras = await collectBuddyGrowthDailyExtras(credential, product, fetcher, roundDeadlineAt);
        extras.credit += dailyExtras.credit;
        extras.claimedCount += dailyExtras.claimedCount;
        extras.rows.push(...dailyExtras.rows);
        extras.notes.push(...dailyExtras.notes);
        if (dailyExtras.expired) extras.expired = true;
    }
    catch (error) {
        extras.notes.push('成长中心日常奖励异常：' + (error instanceof Error ? error.message : String(error)));
    }
    expired = expired || extras.expired;
    const extraRows = extras.rows.map((row) => ({
        taskCode: row.taskCode, ok: row.ok, message: row.message,
    }));`
  growth = mustReplace(growth, callAnchor, callReplacement, 'buddy-growth call')
  fs.writeFileSync(growthPath, growth)
  console.log('[patch] buddy-growth.js: ' + MARK + ' applied')
} else {
  console.log('[patch] buddy-growth.js: marker exists, skip')
}

// ── 2. jet-hub-rpc.js（自动签到接入 buddy 成长中心）─────────────────────────
if (rpcPath) {
  let rpc = fs.readFileSync(rpcPath, 'utf8')
  const rpcMark = 'c2a-workbuddy-auto-growth'
  if (!rpc.includes(rpcMark)) {
    const anchor = `        claim: (provider, extra) => handleMethod('credits.claimAll', {
            provider,
            ...(extra && typeof extra === 'object' ? extra : {}),
        }).then((result) => {`
    const replacement = `        claim: (provider, extra) => handleMethod('credits.claimAll', {
            provider,
            // ${rpcMark}（2026-12-29）：自动签到对 WorkBuddy 国内版也执行成长中心（任务/猫猫旅行/活动领奖/兑换）
            ...(provider === 'buddy' ? { runTasks: true } : {}),
            ...(extra && typeof extra === 'object' ? extra : {}),
        }).then((result) => {`
    rpc = mustReplace(rpc, anchor, replacement, 'jet-hub-rpc auto-checkin claim')
    fs.writeFileSync(rpcPath, rpc)
    console.log('[patch] jet-hub-rpc.js: ' + rpcMark + ' applied')
  } else {
    console.log('[patch] jet-hub-rpc.js: marker exists, skip')
  }
}