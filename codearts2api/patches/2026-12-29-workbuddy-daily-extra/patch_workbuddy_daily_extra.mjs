#!/usr/bin/env node
/**
 * WorkBuddy-Daily v69 额外流水线合并补丁（2026-12-29，r19）。
 *
 * 参考：L0NE-6/WorkBuddy-Daily（main f4277392494dc23a52af1d9a33ca8a522e84e81c，v69）
 *
 * 修改两处：
 *   1. buddy-growth.js
 *      - 补齐 skill_share（真实创建技能分享渠道 + skill_share_channel_action 事件 + 领奖）；
 *      - 补齐 Buddy_APP_Click（与 Buddy_App 同源五连事件）；
 *      - 活动页任务（campaign_starbucks_2026 / campaign_reporter_2026 及 banner 发现的活动）
 *        从「只领已完成」升级为「推进度 + 领奖」：viewed、mp 事件/专家链/技能链/
 *        桌面 playbook_prompt_send、App ACP bootstrap 真跑一轮 + 会话清理，轮询落库后领奖。
 *   2. jet-hub-rpc.js
 *      - 新增 `workbuddy.upstreamUpdate`：每 6 小时检查 GitHub WorkBuddy-Daily main 最新 commit，
 *        与镜像集成基线 SHA 比较，供渠道页顶部提示 WorkBuddy 上游更新；失败静默不阻塞界面。
 */
import fs from 'node:fs'

const [buddyPath, hubPath] = process.argv.slice(2)
if (!buddyPath || !hubPath) {
  console.error('usage: patch_workbuddy_daily_extra.mjs <buddy-growth.js> <jet-hub-rpc.js>')
  process.exit(1)
}
const MARK = 'c2a-workbuddy-daily-extra'
const UPDATE_MARK = 'c2a-workbuddy-upstream-update'

function replaceOnce(text, from, to, label) {
  const idx = text.indexOf(from)
  if (idx < 0) throw new Error(`target not found: ${label}`)
  if (text.indexOf(from, idx + from.length) >= 0) throw new Error(`target not unique: ${label}`)
  return text.slice(0, idx) + to + text.slice(idx + from.length)
}

let buddy = fs.readFileSync(buddyPath, 'utf8')
if (!buddy.includes(MARK)) {
  // 1) AUTOMATABLE_TASK_CODES
  buddy = replaceOnce(
    buddy,
    "    'expert_use_bowangwang',\n    // ── 小程序口径专属族（mp 头全链路）──",
    "    'expert_use_bowangwang',\n    // " + MARK + ": WorkBuddy-Daily v69 增补\n    'Buddy_APP_Click', 'skill_share',\n    // ── 小程序口径专属族（mp 头全链路）──",
    'AUTOMATABLE_TASK_CODES',
  )
  // 2) GROWTH_TASK_COMPLETION
  buddy = replaceOnce(
    buddy,
    "    expert_use_bowangwang: { kind: 'fixedExpert', label: '直播电商教练：召唤+真实对话+使用链' },\n",
    "    expert_use_bowangwang: { kind: 'fixedExpert', label: '直播电商教练：召唤+真实对话+使用链' },\n    Buddy_APP_Click: { kind: 'chat', label: '发现应用（Buddy 应用）' },\n    skill_share: { kind: 'skillShare', label: '分享技能给好友' },\n",
    'GROWTH_TASK_COMPLETION',
  )
  // 3) Buddy_APP_Click shares buddy app event chain
  buddy = replaceOnce(
    buddy,
    "    if (taskCode === 'Buddy_App' || taskCode === 'Buddy_App_QQ') {\n",
    "    if (taskCode === 'Buddy_App' || taskCode === 'Buddy_App_QQ' || taskCode === 'Buddy_APP_Click') {\n",
    'Buddy_App condition',
  )
  buddy = replaceOnce(
    buddy,
    "            events: buddyAppEventChain(BUDDY_APP_ID, taskCode === 'Buddy_App_QQ' ? '企鹅教师助手' : 'Buddy'),\n",
    "            events: buddyAppEventChain(BUDDY_APP_ID, taskCode === 'Buddy_App' ? 'Buddy' : '企鹅教师助手'),\n",
    'Buddy_App name',
  )
  // 修复既有 Buddy 应用事件链：官方 schema 要求 isFirstPage 为布尔 true，传字符串 "1" 会被 /v2/report 整批 400（dropped=1 invalidIndices=[2]）。
  buddy = replaceOnce(
    buddy,
    "        { eventCode: 'buddyapp_enter_click', ...common, position: 2, isFirstPage: '1' },\n",
    "        { eventCode: 'buddyapp_enter_click', ...common, position: 2, isFirstPage: true },\n",
    'Buddy_App isFirstPage',
  )
  // 新任务 Buddy_APP_Click（体验发现应用）带客户端版本门槛 5.12.3：旧指纹 5.5.6 上报 200 但不计数。
  buddy = replaceOnce(buddy, "        releaseDate: 1789036585355,\n", "        releaseDate: 1796233767233,\n", 'desktop fingerprint release')
  buddy = replaceOnce(buddy, "        commit: '5f9692923c93033111c51ad7b003eb80204a9b75',\n", "        commit: 'ecf7b820832c1ea9d8139651012fe64f67514636',\n", 'desktop fingerprint commit')
  buddy = replaceOnce(buddy, "        ideVersion: '5.5.6',\n", "        ideVersion: '5.12.3',\n", 'desktop fingerprint ideVersion')
  buddy = replaceOnce(buddy, "        extVersion: '5.5.6',\n", "        extVersion: '5.12.3',\n", 'desktop fingerprint extVersion')
  buddy = replaceOnce(buddy, "        ideVersionCli: product.cliVersion || '2.137.1',\n", "        ideVersionCli: '2.181.0',\n", 'desktop fingerprint cliVersion')
  buddy = replaceOnce(
    buddy,
    "            signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),\n            headers: {\n                ...minimalHeaders(credential, product),\n                'x-client-platform': 'web',\n                ...(fingerprint['userId'] ? { 'X-User-Id': String(fingerprint['userId']) } : {}),\n            },\n            body: JSON.stringify(body),\n",
    "            signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),\n            headers: {\n                ...minimalHeaders(credential, product),\n                'User-Agent': 'WorkBuddy/5.12.3 WorkBuddy/5.12.3 CLI/2.181.0',\n                'Content-Type': 'application/json;charset=UTF-8',\n                'x-client-platform': 'web',\n                ...(fingerprint['userId'] ? { 'X-User-Id': String(fingerprint['userId']) } : {}),\n            },\n            body: JSON.stringify(body),\n",
    'desktop report UA',
  )
  // 4) add skillShare case after skillFresh
  buddy = replaceOnce(
    buddy,
    "                        message = `${done}，progress ${progress.current}/${progress.target} 未涨，需在客户端真实调用一次技能`;\n                    }\n                    break;\n                }\n            }\n        }\n        catch (error) {",
    "                        message = `${done}，progress ${progress.current}/${progress.target} 未涨，需在客户端真实调用一次技能`;\n                    }\n                    break;\n                }\n                case 'skillShare': {\n                    const share = await c2aSkillShareTask(credential, product, fetcher, code);\n                    ok = share.ok;\n                    clientOnlyFlag = share.clientOnly;\n                    message = share.message;\n                    break;\n                }\n            }\n        }\n        catch (error) {",
    'skillShare switch case',
  )

  const helpers = String.raw`// ── ${MARK}: L0NE-6/WorkBuddy-Daily v69 额外流水线（2026-12-29）────────────────────────────────
const C2A_CODEBUDDY_HOST = 'https://www.codebuddy.cn'
const C2A_OPEN_HOST = 'https://open.workbuddy.cn'
const C2A_CAMPAIGN_APP_HOST = 'https://copilot.tencent.com'
const C2A_CAMPAIGN_SPECS = {
    campaign_starbucks_2026: {
        label: '星巴克协作',
        page: { pageURL: 'subpackages/secondary/starbucks-activity-428/index', pageName: 'starbucks_activity' },
        tasks: [
            { task: 'ai_chat', label: '与 AI 对话3次', kind: 'chat', times: 3, credit: 100 },
            { task: 'expert', label: '召唤专家并对话', kind: 'expert', credit: 100 },
            { task: 'app', label: '解锁 App 强大能力', kind: 'app', credit: 100 },
        ],
    },
    campaign_reporter_2026: {
        label: '记者节福利活动',
        page: { pageURL: 'subpackages/journalist-benefit/index', pageName: 'journalist_benefit' },
        tasks: [
            { task: 'expert_chat', label: '体验「媒体工作助理」专家', kind: 'expert', expert_id: 'ex_NaiDbO06Adf3', expert_name: '媒体工作助理', credit: 50 },
            { task: 'skill_use', label: '体验「采访素材整理」技能', kind: 'skill', skill_id: 'skill_2117491159283752960', skill_name: 'interview-material-organizer', credit: 50 },
            { task: 'desktop_same', label: '体验「内容发布排期」灵感', kind: 'desktop', case_id: 'content-calendar', credit: 100 },
        ],
    },
}
function c2aCampaignHeaders(credential) {
    const h = {
        Authorization: 'Bearer ' + credential.access_token,
        Accept: 'application/json',
        'Content-Type': 'application/json',
        'X-Client-Product': 'workbuddy-mp',
        'X-Client-Version': '2.4.0',
        'X-Client-Platform': 'mp-weixin',
        'X-Platform': 'wechatmp',
    }
    if (credential.user_id) h['X-User-Id'] = credential.user_id
    return h
}
function c2aMpBase(credential) {
    const uid = String(credential.user_id || '')
    const h = createHash('md5').update('mp:' + uid).digest('hex')
    const machineId = h.slice(0, 8) + '-' + h.slice(8, 12) + '-' + h.slice(12, 16) + '-' + h.slice(16, 20) + '-' + h.slice(20, 32)
    return {
        timestamp: Date.now(), ideType: 'WorkBuddy_MP', ideVersion: '2.4.0',
        extName: 'workbuddy-mp', extVersion: '2.4.0', product: 'SaaS',
        ideName: 'wx_app_cloud', platform: 'mini_program', source: 'mini_program',
        os: 'android', osVersion: '14', arch: 'arm64', machineId,
        timezone: 'Asia/Shanghai', userId: uid, userNickname: String(credential.nickname || ''),
    }
}
async function c2aCampaignRequestJson(url, init, fetcher, timeoutMs) {
    try {
        const response = await fetcher(url, Object.assign({}, init, {
            redirect: 'error',
            signal: AbortSignal.timeout(timeoutMs || 30000),
        }))
        const text = await response.text()
        let body = null
        try { body = text ? JSON.parse(text) : {} } catch (_) { body = null }
        return { ok: response.ok, status: response.status, body, text, message: response.ok ? '' : ('HTTP ' + response.status) }
    } catch (error) {
        if (error && error.name === 'TimeoutError') return { ok: false, status: 0, body: null, message: '请求超时' }
        return { ok: false, status: 0, body: null, message: error && error.message ? error.message : String(error) }
    }
}
async function c2aCampaignCall(credential, method, path, body, fetcher) {
    return c2aCampaignRequestJson(C2A_CODEBUDDY_HOST + path, {
        method,
        headers: c2aCampaignHeaders(credential),
        body: method === 'POST' ? JSON.stringify(body === undefined ? {} : body) : undefined,
    }, fetcher, 25000)
}
async function c2aCampaignMpReport(credential, fetcher, events, envExtra) {
    const base = c2aMpBase(credential)
    if (envExtra) Object.assign(base, envExtra)
    const payload = events.map((ev) => Object.assign({}, base, ev))
    const res = await c2aCampaignRequestJson(C2A_CODEBUDDY_HOST + '/v2/report', {
        method: 'POST', headers: c2aCampaignHeaders(credential), body: JSON.stringify(payload),
    }, fetcher, 25000)
    return { ok: res.status >= 200 && res.status < 300, status: res.status, message: res.message || '' }
}
async function c2aCampaignTasks(credential, camp, fetcher) {
    const res = await c2aCampaignCall(credential, 'GET', '/portal/activity/tasks?activity_code=' + encodeURIComponent(camp), undefined, fetcher)
    const auth = res.status === 401 || res.status === 403
    if (!res.ok || !res.body || (res.body.code !== undefined && res.body.code !== 0 && res.body.code !== null)) {
        return { ok: false, auth, status: res.status, rows: {}, message: res.message || (res.body && res.body.msg) || ('code ' + (res.body && res.body.code)) }
    }
    const data = res.body.data && typeof res.body.data === 'object' ? res.body.data : {}
    const progressBy = {}
    for (const p of Array.isArray(data.progress) ? data.progress : []) {
        if (p && typeof p === 'object' && typeof p.task_code === 'string') progressBy[p.task_code] = p
    }
    const rows = {}
    for (const t of Array.isArray(data.tasks) ? data.tasks : []) {
        if (!t || typeof t !== 'object' || typeof t.task_code !== 'string') continue
        const code = t.task_code
        const p = progressBy[code] || {}
        rows[code] = {
            task: code, title: readString(t, 'title') || code,
            target: readNumber(t, 'target_count'), progress: readNumber(p, 'progress'),
            completed_at: p.completed_at || null, claimed_at: p.claimed_at || null,
            need_view: t.need_view !== false, credit: readNumber(t, 'reward_credit'),
            enabled: t.enabled !== false,
        }
    }
    return { ok: true, auth: false, rows, message: '' }
}
async function c2aCampaignClaim(credential, camp, code, fetcher) {
    const res = await c2aCampaignCall(credential, 'POST', '/portal/activity/tasks/' + encodeURIComponent(code) + '/claim?activity_code=' + encodeURIComponent(camp), {}, fetcher)
    const auth = res.status === 401 || res.status === 403
    if (!res.ok || !res.body || res.body.code !== 0) {
        return { ok: false, auth, status: res.status, message: res.message || (res.body && res.body.msg) || ('HTTP ' + res.status) }
    }
    // 与 WorkBuddy-Daily 一致：claim 成功不等于入账，回读 claimed_at 才算确认。
    for (let i = 0; i < 3; i++) {
        if (i > 0) await new Promise((resolve) => setTimeout(resolve, 1500))
        const latest = await c2aCampaignTasks(credential, camp, fetcher)
        const row = latest.ok ? latest.rows[code] : null
        if (row && row.claimed_at) return { ok: true, auth: false, status: res.status, message: '' }
    }
    return { ok: false, auth: false, status: res.status, message: '已提交但未回读到 claimed_at' }
}
async function c2aCampaignSleep(ms, budgetLeft) {
    if (!budgetLeft()) return false
    let left = ms
    while (left > 0) {
        const step = Math.min(1000, left)
        await new Promise((resolve) => setTimeout(resolve, step))
        left -= step
        if (!budgetLeft()) return false
    }
    return true
}
async function c2aCampaignPoll(credential, camp, code, target, tries, gapMs, fetcher, budgetLeft) {
    let row = null
    for (let i = 0; i < tries; i++) {
        if (!(await c2aCampaignSleep(gapMs, budgetLeft))) break
        const res = await c2aCampaignTasks(credential, camp, fetcher)
        if (!res.ok) return { auth: res.auth, row, progress: row ? row.progress : 0, completed: false }
        row = res.rows[code] || null
        const tgt = target > 0 ? target : 1
        if (row && (row.completed_at || row.progress >= tgt)) return { auth: false, row, progress: row.progress, completed: true }
    }
    const tgt = target > 0 ? target : 1
    return { auth: false, row, progress: row ? row.progress : 0, completed: !!(row && (row.completed_at || row.progress >= tgt)) }
}
function c2aCampaignChatEvent() {
    const conv = crypto.randomUUID()
    const rid = mpMessageId()
    return {
        eventCode: 'chat_request_send', mode: 'chat', inputLength: 12, isPlan: false,
        isAutoExecuteTerminal: false, isAutoModify: false, codebaseEnable: false,
        maxToken: 0, maxSteps: 500, temperature: 0, maxRetries: 0,
        mentionContexts: [], knowledgeId: [], knowledgeName: [],
        codebaseId: '', mentionContextCount: 0, command: '',
        recommendId: '', skillId: '', skillCount: 0, totalCount: 0,
        requestId: rid, traceId: rid, rootRequestId: rid,
        parentConversationId: conv, conversationId: conv,
        messageId: 'msg-' + rid.slice(-8), agentName: 'mp', agentType: 'main',
        'codebuddy.session_id': conv, 'codebuddy.conversation_request_id': rid,
    }
}
function c2aCampaignExpertEvents(expertId, expertName) {
    const conv = crypto.randomUUID()
    const rid = mpMessageId()
    const cat = '16-BackToSchool'
    return [
        { eventCode: 'expert_summon_click', id: expertId, name: expertId, expertTitle: expertName, type: cat, position: 0 },
        { eventCode: 'expert_summoned', id: expertId, name: expertId, expertTitle: expertName },
        { eventCode: 'expert_actual_use', id: expertId, name: expertId, expertTitle: expertName, type: cat, characterCount: 14, expertType: 'builtin' },
        {
            eventCode: 'chat_request_send', inputLength: 14, isPlan: false,
            isAutoExecuteTerminal: false, isAutoModify: false, codebaseEnable: false,
            maxToken: 0, maxSteps: 500, temperature: 0, maxRetries: 0,
            mentionContexts: [], knowledgeId: [], knowledgeName: [],
            codebaseId: '', mentionContextCount: 0, command: '',
            recommendId: '', skillId: '', skillCount: 0, totalCount: 0,
            traceId: rid, rootRequestId: rid,
            parentConversationId: conv, conversationId: conv,
            messageId: 'msg-' + rid.slice(-8), agentName: 'mp', agentType: 'main',
            expertId, expertName,
            'codebuddy.session_id': conv, 'codebuddy.conversation_request_id': rid,
        },
    ]
}
function c2aCampaignSkillEvents(skillId, skillName) {
    const conv = crypto.randomUUID()
    const rid = mpMessageId()
    return [
        { eventCode: 'skill_info', id: skillName, skillId, skillName, skillType: 'market', skillSource: 'market', position: 0, conversationId: conv },
        {
            eventCode: 'chat_request_send', mode: 'chat', inputLength: 14, isPlan: false,
            isAutoExecuteTerminal: false, isAutoModify: false, codebaseEnable: false,
            maxToken: 0, maxSteps: 500, temperature: 0, maxRetries: 0,
            mentionContexts: [], knowledgeId: [], knowledgeName: [],
            codebaseId: '', mentionContextCount: 0, command: '',
            recommendId: '', skillId, skillCount: 1, totalCount: 0,
            traceId: rid, rootRequestId: rid,
            parentConversationId: conv, conversationId: conv,
            messageId: 'msg-' + rid.slice(-8), agentName: 'mp', agentType: 'main',
            'codebuddy.session_id': conv, 'codebuddy.conversation_request_id': rid,
        },
    ]
}
async function c2aPickCampaignExpert(credential, product, fetcher) {
    const headers = Object.assign({ 'x-client-platform': 'web' }, minimalHeaders(credential, product))
    const res = await c2aCampaignRequestJson(C2A_CODEBUDDY_HOST + '/v2/operation-platform/market/expert/list', {
        method: 'POST', headers,
        body: JSON.stringify({
            edition_mode: 'all,domestic', page: 1, page_size: 20, sort_by: 'use_count',
            sort_order: 'desc', categories: ['16-BackToSchool'], expert_type: 'agent',
        }),
    }, fetcher, 25000)
    if (res.ok && res.body && (res.body.code === 0 || res.body.code === undefined)) {
        const list = res.body.data && Array.isArray(res.body.data.experts) ? res.body.data.experts : []
        for (const e of list) {
            const id = e && (e.expert_id || e.id)
            if (!id) continue
            const dn = e.display_name_zh
            const name = typeof dn === 'object' && dn !== null ? (dn.zh || e.name || id) : (dn || e.name || id)
            return { id: String(id), name: String(name) }
        }
    }
    return { id: 'WorkspaceBuilder', name: '工作台搭建师' }
}
async function c2aCampaignDesktopSame(credential, product, fetcher) {
    const conv = crypto.randomUUID()
    const req = crypto.randomUUID()
    const ev = {
        eventCode: 'playbook_prompt_send', id: 'cnb-content-calendar', name: '内容发布排期表',
        type: 'table', promptLength: 359, isOfficial: 1, source: 'discover',
        query: '', ext1: 'discover', requestId: req, conversationId: conv,
    }
    return reportDesktopEvents(credential, product, fetcher, [ev], conv, req)
}
function c2aAppHeaders(token, uid, accept) {
    const h = {
        Authorization: 'Bearer ' + (token || ''), 'X-User-Id': uid,
        'User-Agent': 'WorkBuddyApp/2.8.0', 'X-Client-Version': '2.8.0',
        'X-Client-Product': 'workbuddy-app', 'X-Client-Platform': 'android',
        Accept: accept || 'application/json',
    }
    return h
}
function c2aTrustedBoxUrl(raw) {
    try {
        const u = new URL(String(raw || '').trim().replace(/\/+$/, ''))
        const host = (u.hostname || '').toLowerCase()
        if (u.protocol !== 'https:' || !host || u.username || u.password) return ''
        if (u.port && u.port !== '443') return ''
        const domains = ['tencent.com', 'codebuddy.cn', 'workbuddy.cn', 'workbuddy.agentos-worker.net']
        if (!domains.some((d) => host === d || host.endsWith('.' + d))) return ''
        return u.toString().replace(/\/+$/, '')
    } catch (_) { return '' }
}
function c2aCampaignAppTerminal(payload) {
    if (!payload || typeof payload !== 'object') return { reason: null, error: null }
    const eventKind = String(payload._event || payload.event || '').trim().toLowerCase()
    const typeKind = String(payload.type || '').trim().toLowerCase()
    if (eventKind === 'error' || typeKind === 'error' || payload.error) return { reason: null, error: 'error' }
    if (Object.prototype.hasOwnProperty.call(payload, 'stopReason')) {
        const raw = payload.stopReason
        if (typeof raw === 'string' && raw.trim()) {
            const reason = raw.trim()
            if (reason === 'end_turn') return { reason, error: null }
            return { reason: null, error: reason }
        }
    }
    for (const v of Object.values(payload)) {
        if (v && typeof v === 'object') {
            if (Array.isArray(v)) {
                for (const item of v) {
                    if (item && typeof item === 'object') {
                        const r = c2aCampaignAppTerminal(item)
                        if (r.reason || r.error) return r
                    }
                }
            } else {
                const r = c2aCampaignAppTerminal(v)
                if (r.reason || r.error) return r
            }
        }
    }
    return { reason: null, error: null }
}
async function c2aCampaignAppChat(credential, fetcher) {
    const skip = String(process.env.WORKBUDDY_SKIP_CAMPAIGN_APP || '').trim().toLowerCase()
    if (skip === '1' || skip === 'true' || skip === 'yes') {
        return { ok: false, skipped: true, message: '已按 WORKBUDDY_SKIP_CAMPAIGN_APP 跳过 App 对话' }
    }
    const uid = String(credential.user_id || '')
    const token = credential.access_token
    const created = await c2aCampaignRequestJson(C2A_CAMPAIGN_APP_HOST + '/v2/as/conversations/', {
        method: 'POST', headers: c2aAppHeaders(token, uid, 'application/json'),
        body: JSON.stringify({ name: '开始新对话', conversationOrigin: 'agents' }),
    }, fetcher, 60000)
    if (!created.ok || !created.body || (created.body.code !== undefined && created.body.code !== 0)) {
        return { ok: false, skipped: false, message: '建会话失败：' + (created.message || (created.body && created.body.msg) || ('HTTP ' + created.status)) }
    }
    const data = created.body.data || {}
    const sess = data.session || {}
    const boxRaw = sess.boxUrl || ''
    const boxTok = sess.token || ''
    const sid = String(sess.id || sess.conversationId || sess.sessionId || '')
    const box = c2aTrustedBoxUrl(boxRaw)
    if (!box || !boxTok) return { ok: false, skipped: false, message: '建会话失败：boxUrl 不是受信任的 HTTPS 官方域名' }
    let ok = false
    let errMsg = ''
    try {
        const span = crypto.randomUUID().replace(/-/g, '').slice(0, 16)
        const machineId = createHash('sha1').update('workbuddy-app-machine:' + uid).digest('hex').slice(0, 8)
        const info = {
            ideType: 'WorkBuddy_APP', ideName: 'app_cloud', ideVersion: '2.8.0',
            extName: 'WorkBuddy_APP', extVersion: '2.8.0', machineId, userId: uid,
            userNickname: String(credential.nickname || ''),
        }
        const meta = { 'codebuddy.ai': { telemetryClientInfo: info } }
        const body = {
            initialize: { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: 'WorkBuddyApp', version: '2.8.0' } } },
            sessionNew: { jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd: '/workspace', mcpServers: [], _meta: meta } },
            prompt: { jsonrpc: '2.0', id: 3, method: 'session/prompt', params: { prompt: [{ type: 'text', text: '你只需要回复"Hi"' }], _meta: meta } },
        }
        const headers = Object.assign(c2aAppHeaders(boxTok, uid, 'application/json, text/event-stream'), {
            'Content-Type': 'application/json', 'X-Span-Id': span,
            'X-Client-Request-Id': 'sse_' + crypto.randomUUID().replace(/-/g, '').slice(0, 10),
            Traceparent: '00-' + crypto.randomUUID().replace(/-/g, '') + '-' + span + '-01',
        })
        const response = await fetcher(box + '/acp/bootstrap?includeUserEcho=true', {
            method: 'POST', headers, body: JSON.stringify(body),
            redirect: 'error', signal: AbortSignal.timeout(120000),
        })
        if (!response.ok || !response.headers.get('acp-connection-id')) {
            errMsg = 'bootstrap 失败：HTTP ' + response.status
        } else if (response.body) {
            const reader = response.body.getReader()
            const decoder = new TextDecoder()
            let buffer = ''
            let eventName = ''
            let dataLines = []
            let done = false
            const handleEvent = () => {
                const evLower = eventName.trim().toLowerCase()
                const curName = eventName
                eventName = ''
                const data = dataLines.join('\n').trim()
                dataLines = []
                if (!data && evLower !== 'error') return null
                let payload = {}
                if (data && data !== '[DONE]') {
                    try { payload = JSON.parse(data) } catch (_) { return null }
                }
                if (!payload || typeof payload !== 'object') return null
                if (curName) payload._event = curName
                const term = c2aCampaignAppTerminal(payload)
                if (term.error) return { error: term.error }
                if (term.reason) return { reason: term.reason }
                return null
            }
            try {
                while (!done) {
                    const { value, done: rd } = await reader.read()
                    if (rd) break
                    buffer += decoder.decode(value, { stream: true })
                    let idx
                    while ((idx = buffer.indexOf('\n')) >= 0) {
                        let line = buffer.slice(0, idx)
                        buffer = buffer.slice(idx + 1)
                        if (line.endsWith('\r')) line = line.slice(0, -1)
                        if (!line.trim()) {
                            const ev = handleEvent()
                            if (ev) {
                                if (ev.error) { errMsg = '对话失败：' + ev.error; done = true; break }
                                if (ev.reason === 'end_turn') { ok = true; done = true; break }
                                if (ev.reason) { errMsg = '对话失败：' + ev.reason; done = true; break }
                            }
                            continue
                        }
                        if (line.startsWith(':')) continue
                        const low = line.toLowerCase()
                        if (low.startsWith('event:')) { eventName = line.slice(6).trim(); continue }
                        if (low.startsWith('data:')) { dataLines.push(line.slice(5).replace(/^\s+/, '')); continue }
                        let payload = null
                        try { payload = JSON.parse(line) } catch (_) { payload = null }
                        if (payload && typeof payload === 'object') {
                            const term = c2aCampaignAppTerminal(payload)
                            if (term.error) { errMsg = '对话失败：' + term.error; done = true; break }
                            if (term.reason === 'end_turn') { ok = true; done = true; break }
                            if (term.reason) { errMsg = '对话失败：' + term.reason; done = true; break }
                        }
                    }
                }
                if (done) { try { await reader.cancel() } catch (_) {} }
                if (!ok && !errMsg) {
                    const ev = handleEvent()
                    if (ev && ev.reason === 'end_turn') ok = true
                    else if (ev && ev.error) errMsg = '对话失败：' + ev.error
                }
            } catch (error) {
                errMsg = error && error.name === 'TimeoutError' ? '对话超时' : '对话异常：' + (error && error.message ? error.message : String(error))
            }
        } else {
            errMsg = 'bootstrap 响应没有可读流'
        }
    } catch (error) {
        errMsg = error && error.name === 'TimeoutError' ? '对话超时' : '对话异常：' + (error && error.message ? error.message : String(error))
    }
    if (sid) {
        const cleanup = { id: sid, token: boxTok, uid }
        const okMsg = ok ? 'App 云端对话已完成（end_turn）' : (errMsg || '对话失败：未收到 stopReason')
        return { ok, skipped: false, message: okMsg, cleanup }
    }
    if (ok) return { ok: true, skipped: false, message: 'App 云端对话已完成（end_turn）' }
    return { ok: false, skipped: false, message: errMsg || '对话失败：未收到 stopReason' }
}
async function c2aCampaignAppCleanup(meta, fetcher) {
    if (!meta || !meta.id || !meta.token) return false
    const uid = meta.uid || ''
    const list = [
        ['POST', '/v2/as/conversations/' + meta.id + '/delete', {}],
        ['DELETE', '/v2/as/conversations/' + meta.id, null],
        ['POST', '/v2/as/conversations/' + meta.id + '/close', {}],
    ]
    for (const item of list) {
        const cr = await c2aCampaignRequestJson(C2A_CAMPAIGN_APP_HOST + item[1], {
            method: item[0], headers: c2aAppHeaders(meta.token, uid, 'application/json'),
            body: item[2] ? JSON.stringify(item[2]) : undefined,
        }, fetcher, 15000)
        if (cr.status >= 200 && cr.status < 300) return true
    }
    return false
}
async function c2aSkillShareTask(credential, product, fetcher, code) {
    const listHeaders = Object.assign({ 'x-client-platform': 'web' }, minimalHeaders(credential, product))
    const listRes = await c2aCampaignRequestJson(C2A_CODEBUDDY_HOST + '/v2/operation-platform/market/skill/list', {
        method: 'POST', headers: listHeaders, body: JSON.stringify({ page: 1, page_size: 20 }),
    }, fetcher, 30000)
    if (!listRes.ok || !listRes.body || (listRes.body.code !== undefined && listRes.body.code !== 0)) {
        const msg = listRes.message || (listRes.body && listRes.body.msg) || ('HTTP ' + listRes.status)
        return { ok: false, clientOnly: false, message: 'skill_share：技能市场查询失败（' + msg + '）' }
    }
    const skills = listRes.body.data && Array.isArray(listRes.body.data.skills) ? listRes.body.data.skills : []
    let picked = null
    for (const s of skills) {
        if (!s || typeof s !== 'object') continue
        const id = String(s.skill_id || s.id || '').trim()
        const name = String(s.display_name_zh || s.name || s.display_name_en || '').trim()
        if (!id || !name) continue
        const desc = String(s.description_zh || s.description || s.description_en || '').trim().slice(0, 60)
        picked = { id, name, desc }
        if (id === 'skill_2117491159283752960') break
    }
    if (!picked) return { ok: true, clientOnly: true, message: 'skill_share：市场未返回可分享技能，不伪造分享' }
    const shareHeaders = {
        Authorization: 'Bearer ' + credential.access_token,
        'X-User-Id': credential.user_id || '', 'X-Domain': 'copilot.tencent.com',
        'Content-Type': 'application/json', Accept: 'application/json, text/plain, */*',
        'User-Agent': product.userAgent,
    }
    const shareBody = {
        asset_kind: 'skill', asset_source: 'market',
        asset_ref: JSON.stringify({ asset_id: picked.id }),
        ways: ['link', 'wxacode', 'wxapath'],
        extra: { name: picked.name, description: picked.desc, shareKey: picked.id, marketplaceSource: 'builtin-market' },
    }
    const shareRes = await c2aCampaignRequestJson(C2A_OPEN_HOST + '/api/v2/open-platform/asset-shares/c2c/channels', {
        method: 'POST', headers: shareHeaders, body: JSON.stringify(shareBody),
    }, fetcher, 30000)
    if (!shareRes.ok || !shareRes.body || (shareRes.body.code !== undefined && shareRes.body.code !== 0)) {
        const msg = shareRes.message || (shareRes.body && shareRes.body.msg) || ('HTTP ' + shareRes.status)
        return { ok: false, clientOnly: false, message: 'skill_share：创建分享渠道失败（' + msg + '）' }
    }
    const sd = shareRes.body.data || {}
    const channelId = String(sd.channel_id || '').trim()
    const shareCode = String(sd.share_code || '').trim()
    let link = ''
    for (const w of Array.isArray(sd.ways) ? sd.ways : []) {
        if (w && w.share_way === 'link') { link = String(w.resource_ref || '').trim(); break }
    }
    if (!channelId || !shareCode || !link) {
        return { ok: false, clientOnly: false, message: 'skill_share：分享接口缺少 channel_id、share_code 或 link' }
    }
    const ev = {
        eventCode: 'skill_share_channel_action', skillId: picked.id, skillName: picked.name,
        skillType: 'market', skillSource: 'market', action: 'wechat',
        panelAction: 'success', panelType: 'mini_program_card', isSuccessful: true,
        cost: 0, id: channelId, actionAt: Date.now(), entry: 'skill_detail',
        status: 'safe', actionSuccessful: true,
    }
    const rep = await reportDesktopEvents(credential, product, fetcher, [ev], 'share-' + crypto.randomUUID(), 'share-' + crypto.randomUUID())
    if (!rep.ok) return { ok: false, clientOnly: false, message: 'skill_share：渠道已创建但事件上报失败：' + rep.message }
    let ready = false
    for (let i = 0; i < 4; i++) {
        await new Promise((resolve) => setTimeout(resolve, 3000))
        const prog = await readProgress(credential, product, fetcher, code)
        if (prog.current >= prog.target) { ready = true; break }
    }
    if (!ready) {
        return { ok: true, clientOnly: true, message: 'skill_share：已创建真实分享渠道并上报，但进度未点亮（下轮自动重试）' }
    }
    const claim = await claimGrowthTaskReward(credential, product, fetcher, code)
    return { ok: true, clientOnly: false, message: 'skill_share：已创建真实分享渠道并领取奖励；' + claim.message }
}
async function c2aRunCampaigns(credential, product, fetcher, budgetLeft, markExpired) {
    const rows = []
    let credit = 0
    let claimedCount = 0
    let expired = false
    const camps = []
    const addCamp = (c) => { if (typeof c === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(c) && camps.indexOf(c) < 0) camps.push(c) }
    try {
        const bRes = await getGrowthJson('/v2/activity/workbuddy/banner', credential, product, fetcher)
        markExpired(bRes)
        if (bRes && bRes.ok && bRes.body && bRes.body.code === 0) {
            const data = c2aReadData(bRes)
            addCamp(readString(data, 'activity_id'))
            const action = typeof data.action === 'object' && data.action !== null ? data.action : {}
            for (const link of [action.url, action.fallback_url]) for (const c of c2aCampaignCodesFromLink(link)) addCamp(c)
        }
    } catch (_) {}
    addCamp('campaign_starbucks_2026')
    addCamp('campaign_reporter_2026')
    for (const camp of camps.slice(0, 6)) {
        if (!budgetLeft() || expired) break
        const initial = await c2aCampaignTasks(credential, camp, fetcher)
        if (initial.auth) { expired = true; break }
        if (!initial.ok) continue
        const spec = C2A_CAMPAIGN_SPECS[camp] || null
        const specTasks = spec ? spec.tasks : []
        let campaignEnded = false
        for (const code of Object.keys(initial.rows)) {
            if (!budgetLeft() || expired || campaignEnded) break
            let row = initial.rows[code]
            if (!row || !row.enabled || row.claimed_at) continue
            const taskSpec = specTasks.find((t) => t.task === code) || null
            const target = row.target > 0 ? row.target : (taskSpec && taskSpec.times ? taskSpec.times : 1)
            const title = (taskSpec && taskSpec.label) || row.title
            let completed = !!row.completed_at || (target > 0 && row.progress >= target)
            if (!completed) {
                if (!taskSpec) continue
                if (row.need_view) {
                    const viewRes = await c2aCampaignCall(credential, 'POST', '/portal/activity/tasks/' + encodeURIComponent(code) + '/viewed?activity_code=' + encodeURIComponent(camp), {}, fetcher)
                    if (viewRes.status === 401 || viewRes.status === 403) { expired = true; break }
                    // 活动已结束/未开始：任务定义仍会下发，但 viewed 返回 410 + code 12331；
                    // 此时任何事件都不会记账，直接跳过整个活动，避免白跑一轮埋点与轮询。
                    if (viewRes.status === 410 || (viewRes.body && Number(viewRes.body.code) === 12331)) { campaignEnded = true; break }
                }
                let cur = row.progress || 0
                const kind = taskSpec.kind
                if (kind === 'chat' || kind === 'expert' || kind === 'skill') {
                    const attempts = Math.max(1, target - cur)
                    for (let i = 0; i < attempts; i++) {
                        if (!budgetLeft() || cur >= target) break
                        let fire
                        if (kind === 'chat') {
                            fire = await c2aCampaignMpReport(credential, fetcher, [c2aCampaignChatEvent()], spec && spec.page)
                        } else if (kind === 'expert') {
                            let eid = taskSpec.expert_id || ''
                            let ename = taskSpec.expert_name || ''
                            if (!eid) { const picked = await c2aPickCampaignExpert(credential, product, fetcher); eid = picked.id; ename = picked.name }
                            fire = await c2aCampaignMpReport(credential, fetcher, c2aCampaignExpertEvents(eid, ename), spec && spec.page)
                        } else {
                            fire = await c2aCampaignMpReport(credential, fetcher, c2aCampaignSkillEvents(taskSpec.skill_id, taskSpec.skill_name), spec && spec.page)
                        }
                        if (!fire.ok) {
                            if (fire.status === 401 || fire.status === 403) expired = true
                            rows.push({ taskCode: '(活动:' + title + ')', ok: true, message: '活动任务「' + title + '」事件上报失败：' + (fire.message || ('HTTP ' + fire.status)) + '，下轮自动重试' })
                            break
                        }
                        const polled = await c2aCampaignPoll(credential, camp, code, target, 6, 3000, fetcher, budgetLeft)
                        if (polled.auth) { expired = true; break }
                        if (polled.row) row = polled.row
                        cur = Math.max(cur, polled.row ? polled.progress : 0)
                        if (completed || polled.completed || (row && (row.completed_at || row.progress >= target))) { completed = true; break }
                    }
                    if (!completed && !expired && budgetLeft()) {
                        const slow = await c2aCampaignPoll(credential, camp, code, target, 4, 10000, fetcher, budgetLeft)
                        if (slow.auth) { expired = true; break }
                        if (slow.row) row = slow.row
                        completed = slow.completed || !!(row && (row.completed_at || row.progress >= target))
                        cur = Math.max(cur, slow.progress)
                    }
                } else if (kind === 'desktop') {
                    const fire = await c2aCampaignDesktopSame(credential, product, fetcher)
                    if (!fire.ok) {
                        rows.push({ taskCode: '(活动:' + title + ')', ok: true, message: '活动任务「' + title + '」桌面事件上报失败：' + fire.message + '，下轮自动重试' })
                        continue
                    }
                    const polled = await c2aCampaignPoll(credential, camp, code, target, 6, 5000, fetcher, budgetLeft)
                    if (polled.auth) { expired = true; break }
                    if (polled.row) row = polled.row
                    completed = polled.completed || !!(row && (row.completed_at || row.progress >= target))
                } else if (kind === 'app') {
                    const app = await c2aCampaignAppChat(credential, fetcher)
                    if (!app.ok) {
                        if (app.cleanup) await c2aCampaignAppCleanup(app.cleanup, fetcher)
                        rows.push({ taskCode: '(活动:' + title + ')', ok: true, message: '活动任务「' + title + '」' + (app.skipped ? app.message : app.message + '，下轮自动重试') })
                        continue
                    }
                    const polled = await c2aCampaignPoll(credential, camp, code, target, 6, 5000, fetcher, budgetLeft)
                    // 与 WorkBuddy-Daily 一致：等判据轮询结束再清理 App 云端会话，避免会话在记账前被删掉。
                    if (app.cleanup) await c2aCampaignAppCleanup(app.cleanup, fetcher)
                    if (polled.auth) { expired = true; break }
                    if (polled.row) row = polled.row
                    completed = polled.completed || !!(row && (row.completed_at || row.progress >= target))
                }
                if (!completed && !expired && taskSpec && budgetLeft()) {
                    const latest = await c2aCampaignTasks(credential, camp, fetcher)
                    if (latest.auth) { expired = true; break }
                    if (latest.ok && latest.rows[code]) row = latest.rows[code]
                    completed = !!(row && (row.completed_at || (target > 0 && row.progress >= target)))
                }
                if (!completed) {
                    rows.push({ taskCode: '(活动:' + title + ')', ok: true, message: '活动任务「' + title + '」判据尚未落库（' + (row ? row.progress : 0) + '/' + target + '），下轮自动补领' })
                    continue
                }
            }
            if (!budgetLeft()) break
            const claimRes = await c2aCampaignClaim(credential, camp, code, fetcher)
            if (claimRes.auth) { expired = true; break }
            if (claimRes.ok) {
                const got = row.credit || (taskSpec && taskSpec.credit) || 0
                credit += got
                claimedCount += 1
                rows.push({ taskCode: '(活动:' + title + ')', ok: true, message: '已完成并领取活动任务「' + title + '」' + (got > 0 ? ' +' + got + ' 积分' : '') })
            } else {
                rows.push({ taskCode: '(活动:' + title + ')', ok: true, message: '活动任务「' + title + '」领奖未确认：' + claimRes.message + '，下轮自动重试' })
            }
        }
        if (campaignEnded) {
            rows.push({ taskCode: '(活动:' + (spec ? spec.label : camp) + ')', ok: true, message: '活动已结束或未开始（12331），跳过' })
        }
    }
    return { credit, claimedCount, rows, expired }
}
`
  const anchor = '/**\n * 每日成长中心操作（在连登链之后执行）：'
  buddy = replaceOnce(buddy, anchor, helpers + anchor, 'helpers anchor')

  // Replace old campaign section E (claim-completed-only) with full pipeline.
  const startMark = '    // E. 活动页任务领奖：从官方横幅 + 默认活动码发现活动，只领已完成未入账的任务'
  const endMark = '    return { credit, claimedCount, rows, notes, expired }'
  const sIdx = buddy.indexOf(startMark)
  const eIdx = buddy.indexOf(endMark, sIdx)
  if (sIdx < 0 || eIdx < 0) throw new Error('campaign section E not found')
  const replacement = `    // E. 小程序活动任务（${MARK}）：星巴克/记者节等 → 推进度 + 领奖
    if (!expired && budgetLeft()) {
        const campRes = await c2aRunCampaigns(credential, product, fetcher, budgetLeft, markExpired)
        credit += campRes.credit
        claimedCount += campRes.claimedCount
        rows.push(...campRes.rows)
        if (campRes.expired) expired = true
    }
`
  buddy = buddy.slice(0, sIdx) + replacement + buddy.slice(eIdx)
  fs.writeFileSync(buddyPath, buddy)
  console.log('patched buddy-growth.js:', buddyPath)
} else {
  console.log('buddy-growth.js already patched')
}

let hub = fs.readFileSync(hubPath, 'utf8')
if (!hub.includes(UPDATE_MARK)) {
  const caseCode = `            // ${UPDATE_MARK}: WorkBuddy 上游 WorkBuddy-Daily 更新提示（2026-12-29）
            case 'workbuddy.upstreamUpdate': {
                const repo = 'L0NE-6/WorkBuddy-Daily'
                const integratedSha = 'f4277392494dc23a52af1d9a33ca8a522e84e81c'
                const cache = globalThis.__c2aWorkBuddyDailyUpdateCache
                if (cache && cache.data && Date.now() - cache.at < 6 * 60 * 60 * 1000) {
                    return { ok: true, value: { ...cache.data, cached: true } }
                }
                try {
                    const res = await fetch('https://api.github.com/repos/' + repo + '/commits/main', {
                        headers: { 'User-Agent': 'codearts2api-workbuddy-update-check', Accept: 'application/vnd.github+json' },
                        signal: AbortSignal.timeout(8000),
                    })
                    if (!res.ok) throw new Error('GitHub HTTP ' + res.status)
                    const json = await res.json()
                    const latestSha = String(json?.sha ?? '')
                    const latestMessage = String(json?.commit?.message ?? '').split('\\n')[0]
                    const latestAt = String(json?.commit?.author?.date ?? '')
                    const compareUrl = latestSha && latestSha !== integratedSha
                        ? 'https://github.com/' + repo + '/compare/' + integratedSha.slice(0, 12) + '...' + latestSha.slice(0, 12)
                        : ''
                    const data = {
                        ok: true,
                        repoUrl: 'https://github.com/' + repo,
                        latestSha,
                        latestShortSha: latestSha.slice(0, 7),
                        latestMessage,
                        latestAt,
                        latestUrl: String(json?.html_url ?? ('https://github.com/' + repo + '/commit/' + latestSha)),
                        compareUrl,
                        integratedSha,
                        integratedShortSha: integratedSha.slice(0, 7),
                        integratedVersion: 'v69',
                        hasUpdate: latestSha.length > 0 && latestSha !== integratedSha,
                        checkedAt: new Date().toISOString(),
                    }
                    globalThis.__c2aWorkBuddyDailyUpdateCache = { at: Date.now(), data }
                    return { ok: true, value: { ...data, cached: false } }
                } catch (error) {
                    if (cache && cache.data) {
                        return { ok: true, value: { ...cache.data, cached: true, stale: true, error: error instanceof Error ? error.message : String(error) } }
                    }
                    return { ok: true, value: {
                        ok: false, repoUrl: 'https://github.com/' + repo,
                        integratedSha, integratedShortSha: integratedSha.slice(0, 7), integratedVersion: 'v69',
                        hasUpdate: false, error: error instanceof Error ? error.message : String(error),
                    } }
                }
            }
`
  const dm = '            default:\n                return { ok: false, error: { code: \'bad-request\', message: `unknown method: ${method}` } };'
  if (!hub.includes(dm)) throw new Error('jet-hub-rpc default not found')
  hub = replaceOnce(hub, dm, caseCode + dm, 'rpc default')
  fs.writeFileSync(hubPath, hub)
  console.log('patched jet-hub-rpc.js:', hubPath)
} else {
  console.log('jet-hub-rpc.js already patched')
}