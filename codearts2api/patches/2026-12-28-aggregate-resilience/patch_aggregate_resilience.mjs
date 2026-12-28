/**
 * 聚合路由 429/403 冷却与退避修复（2026-12-28）。
 *
 * ## 背景（task #29 实测）
 *
 * 10 分钟渗透任务 130 次模型调用（全部客户端 200）里，聚合层仍出现 47 次候选失败：
 * - doubao `person-deepseek-v4-1-flash-261017` 反复返回 `710022002 当前服务访问频繁`
 *   与 `710022004 rate limited`；
 * - trae `deepseek-v4.1-flash` 返回 `403 access_rejected [U002] code=AUTH`。
 *
 * ## 三个根因
 *
 * 1. **错误分类漏判**：
 *    - `710022002`（文案是「当前服务访问频繁」）没命中 rate 正则，被当 other 只冷却 30s；
 *    - trae 的 `status=403` / `code=AUTH` 没命中只认 `HTTP 403` 的 auth 正则，也被当
 *      other 只冷却 30s。⇒ 403 拒绝每 30 秒被重新尝试一次。
 * 2. **指数退避永远停在首档**：`hits = prev.until > now ? prev.hits + 1 : 1`，冷却一到期
 *    `prev.until > now` 必为假，下一次失败又把 hits 重置为 1 ⇒ 始终 30s/60s，不会升到
 *    5~10 分钟。只有成功完成才应该清零。
 * 3. **未利用服务端 Retry-After**：失败若带 `providerRetryAfterMs`，至少冷却到服务端
 *    指定的时间（上限 30 分钟），避免在 Retry-After 窗口内继续撞。
 *
 * ## 修法
 *
 * - auth：补 `status=403` / `code=AUTH` / `access_rejected` / `[U002]`（2 小时）；
 * - rate：补 `710022002` / `710022004` / `访问频繁` / `服务繁忙`（60s 起指数退避，封顶 5 分钟）；
 * - hits 在 30 分钟失败记忆窗口内持续累加（无论冷却是否到期），成功才清空；
 * - 支持 `error.providerRetryAfterMs`（只抬高冷却，不缩短）；
 * - 每次失败都记录 kind / 连续次数 / 冷却秒数，便于观测。
 *
 * 不改临期优先级、不改账号轮询、不改候选排序与尝试上限。幂等；上游自修后可移除。
 *
 * 用法：node patch-aggregate-resilience.mjs <aggregate-adapter.js>
 */
import fs from "node:fs"

const file = process.argv[2]
if (!file) {
  console.error("usage: node patch-aggregate-resilience.mjs <aggregate-adapter.js>")
  process.exit(1)
}

const MARK = "c2a-aggregate-resilience-patch"
let s = fs.readFileSync(file, "utf8")
if (s.includes(MARK)) {
  console.log("[patch-aggregate-resilience] already patched, skip")
  process.exit(0)
}

function replaceOnce(label, anchor, replacement) {
  const first = s.indexOf(anchor)
  if (first < 0) {
    console.error(`[patch-aggregate-resilience] 锚点未匹配（${label}）— 上游结构可能已变`)
    process.exit(1)
  }
  if (s.indexOf(anchor, first + anchor.length) >= 0) {
    console.error(`[patch-aggregate-resilience] 锚点重复出现（${label}）— 拒绝歧义替换`)
    process.exit(1)
  }
  s = s.slice(0, first) + replacement + s.slice(first + anchor.length)
}

// ① 错误分类：识别 403/AUTH/access_rejected 与豆包 710022002/访问频繁。
replaceOnce(
  "cooldown kind",
  `function c2aCooldownKindOf(error) {
    // c2a-aggregate-login-cooldown-patch：先把「无需重新登录」整句摘掉再判 —— 上游限流拦截文案
    // 「…（无需重新登录）」会同时踩中 auth 的「重新登录」与 quota 的
    // 「quota」（code=QUOTA_EXCEEDED），把纯限流误判成 2h/次日 4 点冷却
    // （2026-12-18 生产故障「只要有 429 会话就停」的根因）。
    const text = String(error).replace(/无需重新登录/g, '');
    if (/重新登录|登录态已过期|invalid access token|invalid_grant|HTTP 401|HTTP 403|unauthorized|authentication/i.test(text))
        return 'auth';
    // ⚠️ 限流判词必须在 quota 之前：限流拦截错误 code=QUOTA_EXCEEDED 且文案带
    // 「解禁」—— 按 quota 处理会冷却到次日 4 点，按 rate 才是对的（60s 起退避）。
    if (/均在限流中|解禁|rate.?limit|too many requests|\\b429\\b/i.test(text))
        return 'rate';
    if (/insufficient|余额不足|quota|14018|exhausted/i.test(text))
        return 'quota';
    if (/QUEUE|排队/i.test(text))
        return 'queue';
    return 'other';
}`,
  `function c2aCooldownKindOf(error) {
    // c2a-aggregate-login-cooldown-patch：先把「无需重新登录」整句摘掉再判 —— 上游限流拦截文案
    // 「…（无需重新登录）」会同时踩中 auth 的「重新登录」与 quota 的
    // 「quota」（code=QUOTA_EXCEEDED），把纯限流误判成 2h/次日 4 点冷却
    // （2026-12-18 生产故障「只要有 429 会话就停」的根因）。
    // ${MARK}（2026-12-28）：补 status=403 / code=AUTH / access_rejected [U002]
    // （trae 模型无权限被误判 other，30s 后重复撞）与豆包 710022002/访问频繁。
    const text = String(error).replace(/无需重新登录/g, '');
    if (/重新登录|登录态已过期|invalid access token|invalid_grant|HTTP 401|HTTP 403|status=403|code=AUTH|access_rejected|\\[U002\\]|unauthorized|authentication/i.test(text))
        return 'auth';
    // ⚠️ 限流判词必须在 quota 之前：限流拦截错误 code=QUOTA_EXCEEDED 且文案带
    // 「解禁」—— 按 quota 处理会冷却到次日 4 点，按 rate 才是对的（60s 起退避）。
    if (/均在限流中|解禁|rate.?limit|rate limited|too many requests|\\b429\\b|71002200[24]|访问频繁|服务繁忙|请求频繁/i.test(text))
        return 'rate';
    if (/insufficient|余额不足|quota|14018|exhausted/i.test(text))
        return 'quota';
    if (/QUEUE|排队/i.test(text))
        return 'queue';
    return 'other';
}`,
)

// ② 冷却时长：保留原分档，支持 Retry-After 下限（上限 30 分钟）。
replaceOnce(
  "cooldown ms",
  `function c2aCooldownMsOf(kind, hits) {
    const exp = (base, cap) => Math.min(cap, base * Math.pow(2, Math.max(0, hits - 1)));
    if (kind === 'auth')
        return 2 * 3600_000;
    if (kind === 'quota') {
        const now = Date.now();
        const tz = 8 * 3600_000;
        const d = new Date(now + tz);
        let next = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), 4, 0, 0) - tz;
        if (next <= now)
            next += 24 * 3600_000;
        return Math.max(60_000, next - now);
    }
    if (kind === 'rate')
        return exp(60_000, 5 * 60_000);
    if (kind === 'queue')
        return exp(60_000, 5 * 60_000);
    return exp(30_000, 10 * 60_000);
}`,
  `function c2aCooldownMsOf(kind, hits, retryAfterMs) {
    const exp = (base, cap) => Math.min(cap, base * Math.pow(2, Math.max(0, hits - 1)));
    let ms;
    if (kind === 'auth')
        ms = 2 * 3600_000;
    else if (kind === 'quota') {
        const now = Date.now();
        const tz = 8 * 3600_000;
        const d = new Date(now + tz);
        let next = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), 4, 0, 0) - tz;
        if (next <= now)
            next += 24 * 3600_000;
        ms = Math.max(60_000, next - now);
    }
    else if (kind === 'rate' || kind === 'queue')
        ms = exp(60_000, 5 * 60_000);
    else
        ms = exp(30_000, 10 * 60_000);
    // ${MARK}：服务端指定了 Retry-After（LlmError.providerRetryAfterMs）就至少等这么久
    // （最多 30 分钟）；只抬高冷却，绝不缩短。
    if (typeof retryAfterMs === 'number' && Number.isFinite(retryAfterMs) && retryAfterMs > 0)
        ms = Math.max(ms, Math.min(retryAfterMs, 30 * 60_000));
    return ms;
}`,
)

// ③ 指数退避：失败记忆窗口内持续累加 hits，不再随冷却过期归 1。
replaceOnce(
  "note candidate failure",
  `function c2aNoteCandidateFailure(target, error) {
    const kind = c2aCooldownKindOf(error);
    const key = c2aCandidateKey(target);
    const now = Date.now();
    const prev = c2aCandidateCooldown.get(key);
    const hits = prev !== undefined && prev.until > now ? prev.hits + 1 : 1;
    const ms = c2aCooldownMsOf(kind, hits);
    c2aCandidateCooldown.set(key, { until: now + ms, hits, kind });`,
  `function c2aNoteCandidateFailure(target, error) {
    const kind = c2aCooldownKindOf(error);
    const key = c2aCandidateKey(target);
    const now = Date.now();
    const prev = c2aCandidateCooldown.get(key);
    // ${MARK}（2026-12-28）：旧判据 prev.until > now 在冷却到期后必为假 ⇒ hits 永远
    // 回到 1 ⇒ rate 永远 60s、other 永远 30s。改为 30 分钟失败记忆窗口：窗口内
    // 无论冷却是否到期都累加；只有成功完成（c2aTrackInflightStream）才清空。
    const c2aFailureMemoryMs = 30 * 60_000;
    const hits = prev !== undefined && typeof prev.lastFailAt === 'number'
        && now - prev.lastFailAt <= c2aFailureMemoryMs
        ? prev.hits + 1 : 1;
    const retryAfterMs = error !== null && typeof error === 'object'
        ? Number(error.providerRetryAfterMs) : NaN;
    const ms = c2aCooldownMsOf(kind, hits, retryAfterMs);
    c2aCandidateCooldown.set(key, { until: now + ms, hits, kind, lastFailAt: now });`,
)

// ④ 失败日志：每次记录 kind / 连续次数 / 冷却秒数（不再只在 hits===1 时打印）。
replaceOnce(
  "failure log",
  `                    {
                        const c2aNote = c2aNoteCandidateFailure(target, error);
                        if (c2aNote.hits === 1) {
                            self.ctx.logger?.warn?.(\`[aggregate] \${target.provider}（\${target.realId}）失败（\${c2aNote.kind}），候选冷却 \${Math.round(c2aNote.ms / 1000)}s\`);
                        }
                    }`,
  `                    {
                        const c2aNote = c2aNoteCandidateFailure(target, error);
                        self.ctx.logger?.warn?.(\`[aggregate] \${target.provider}（\${target.realId}）失败（\${c2aNote.kind}，连续第 \${c2aNote.hits} 次），候选冷却 \${Math.round(c2aNote.ms / 1000)}s\`);
                    }`,
)

fs.writeFileSync(file, s)
console.log(`[patch-aggregate-resilience] patched (${MARK})`)