// 2026-12-24 二次开发补丁：渠道内账号轮询（「不抓住一个号使劲薅」）
//   ① account-pool.js：getAvailableAccount 增加可选第 5 参 c2aRoundRobin；为 true 且没有
//      显式轮换起点时，在候选账号之间按「最久未用优先（LRU）」选号；选中后立刻记账
//      （先同步占位再 await 凭据解析，并发请求也能各自落到不同账号）。
//   ② credential-resolver.js：池路径在「没有 DSH 会话（sessionId === undefined，即本机
//      OpenAI 网关/一次性请求）」且没有显式轮换起点、未开「严格手动顺序」时，把该开关
//      置 true；其它调用（DSH 会话、显式轮换起点、strictManualOrder）保持上游原语义。
// 用法（就地改写）：node patch_pool_roundrobin.mjs <account-pool.js> <credential-resolver.js>
import fs from 'node:fs';

const [, , poolFile, resolverFile] = process.argv;
if (!poolFile || !resolverFile) {
  console.error('用法: node patch_pool_roundrobin.mjs <account-pool.js> <credential-resolver.js>');
  process.exit(2);
}

function patch(file, pairs) {
  let s = fs.readFileSync(file, 'utf8');
  if (s.includes('c2a-pool-roundrobin-patch')) {
    console.log('already patched:', file);
    return;
  }
  for (const [label, oldStr, newStr] of pairs) {
    const n = s.split(oldStr).length - 1;
    if (n !== 1) throw new Error(`[${label}] 期望匹配 1 次，实际 ${n} 次（${file}）`);
    s = s.replace(oldStr, () => newStr);
    console.log('ok:', label);
  }
  fs.writeFileSync(file, s, 'utf8');
}

// ── ① account-pool.js ──
patch(poolFile, [[
  'account-pool.getAvailableAccount',
  `    rotationStartId) {
        const candidates = this.candidateAccounts(provider, modelId, excludeAccountIds);
        if (candidates.length === 0)
            return null;`,
  `    rotationStartId, 
    /** c2a-pool-roundrobin-patch：true = 无显式轮换起点时在候选账号间 LRU 轮询（见 patch_pool_roundrobin.mjs） */
    c2aRoundRobin = false) {
        const candidates = this.candidateAccounts(provider, modelId, excludeAccountIds);
        if (candidates.length === 0)
            return null;
        // ★ c2a-pool-roundrobin-patch（2026-12-24）：渠道内账号轮询。
        //   上游在「无轮换起点」时恒取候选第一个（= 手动序第一个）⇒ 网关上多账号渠道
        //   永远只烧一个号（实测 raccoon 154 次全在 1 个号、doubao 同）。这里按「最久未用
        //   优先（LRU）」重排候选：同步占位（先把选中的候选记账再 await 凭据解析），
        //   并发请求也能各自落到不同账号；凭据损坏/不可用时 resolveFirstCredential 会
        //   顺位下探（rank 仍按 LRU）。异常一律回落上游手动序。
        if (c2aRoundRobin === true && rotationStartId === undefined && candidates.length > 1) {
            try {
                const c2aLru = this.__c2aPoolRoundRobinAt ?? (this.__c2aPoolRoundRobinAt = new Map());
                const c2aSeq = this.__c2aPoolRoundRobinSeq ?? 0;
                const c2aRanked = candidates
                    .map((entry, index) => ({ entry, index, last: c2aLru.get(entry.id) ?? -1 }))
                    .sort((a, b) => (a.last - b.last) || (a.index - b.index))
                    .map((x) => x.entry);
                this.__c2aPoolRoundRobinSeq = c2aSeq + 1;
                c2aLru.set(c2aRanked[0].id, c2aSeq + 1);
                return await this.resolveFirstCredential(provider, c2aRanked);
            }
            catch { /* 轮询异常 → 回落手动序 */ }
        }`,
]]);

// ── ② credential-resolver.js ──
patch(resolverFile, [[
  'credential-resolver.pool-call',
  `        const available = config.accountSelection === 'session-balance'
            && poolSwitch
            && deps.pool.getAvailableAccountForSession !== undefined
            ? await deps.pool.getAvailableAccountForSession(providerId, modelId ?? '', sessionId, tried)
            : await deps.pool.getAvailableAccount(providerId, modelId ?? '', tried, poolRotationStart);`,
  `        // ★ c2a-pool-roundrobin-patch（2026-12-24）：无 DSH 会话（sessionId === undefined，
        //   如本机 OpenAI 网关）且无显式轮换起点、未开严格手动顺序 ⇒ 让池在候选账号间
        //   LRU 轮转（渠道内轮流调用，不再恒钉手动序第一个号）。有会话 / 有起点 /
        //   strictManualOrder=true 时保持上游原语义。
        const c2aPoolRoundRobin = sessionId === undefined
            && poolRotationStart === undefined
            && deps.pool.strictManualOrder?.(providerId) !== true;
        const available = config.accountSelection === 'session-balance'
            && poolSwitch
            && deps.pool.getAvailableAccountForSession !== undefined
            ? await deps.pool.getAvailableAccountForSession(providerId, modelId ?? '', sessionId, tried)
            : await deps.pool.getAvailableAccount(providerId, modelId ?? '', tried, poolRotationStart, c2aPoolRoundRobin);`,
]]);

console.log('patch_pool_roundrobin done');