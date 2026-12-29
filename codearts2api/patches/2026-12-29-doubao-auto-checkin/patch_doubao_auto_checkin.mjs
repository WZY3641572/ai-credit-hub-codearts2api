// 2026-12-29 豆包批量/自动签到逐账号补签补丁
// 用法: node patch_doubao_auto_checkin.mjs <auto-checkin.js> <jet-hub-rpc.js>
import fs from 'node:fs';

const [, , autoFile, rpcFile] = process.argv;
if (!autoFile || !rpcFile) {
  console.error('usage: node patch_doubao_auto_checkin.mjs <auto-checkin.js> <jet-hub-rpc.js>');
  process.exit(1);
}

let auto = fs.readFileSync(autoFile, 'utf8');
let rpc = fs.readFileSync(rpcFile, 'utf8');

const MARK = 'c2a-doubao-account-retry';
if (auto.includes(MARK) && rpc.includes(MARK)) {
  console.log('[patch-doubao-auto-checkin] already patched, skip');
  process.exit(0);
}

function rep(source, oldStr, newStr, label) {
  const n = source.split(oldStr).length - 1;
  if (n !== 1) throw new Error(`[${label}] expected 1 match, got ${n}`);
  console.log('ok:', label);
  return source.replace(oldStr, () => newStr);
}

// ── auto-checkin.js ──────────────────────────────────────────────────────────
auto = rep(
  auto,
  "    providerSlots: {},\n    lastResult: '',",
  "    providerSlots: {},\n    providerAccountProgress: {},\n    lastResult: '',",
  'default field',
);

auto = rep(
  auto,
  'const DATE_RE = /^\\d{4}-\\d{2}-\\d{2}$/;',
  `const DATE_RE = /^\\d{4}-\\d{2}-\\d{2}$/;
/** 2026-12-29: 逐账号当日完成进度（目前由豆包自动签到使用；pending 为空 = 今天已全部成功）。 */
function sanitizeProviderAccountProgress(raw) {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw))
        return {};
    const out = {};
    let count = 0;
    for (const [key, value] of Object.entries(raw)) {
        if (typeof key !== 'string' || key.length === 0 || key.length > 64)
            continue;
        if (typeof value !== 'object' || value === null || Array.isArray(value))
            continue;
        if (typeof value.date !== 'string' || !DATE_RE.test(value.date))
            continue;
        const pending = Array.isArray(value.pending)
            ? [...new Set(value.pending.filter((id) => typeof id === 'string' && id.length > 0 && id.length <= 128))].slice(0, 64)
            : [];
        out[key] = { date: value.date, pending };
        count += 1;
        if (count >= MAX_PROVIDER_SLOTS)
            break;
    }
    return out;
}`,
  'sanitize helper',
);

auto = rep(
  auto,
  "        providerSlots: sanitizeProviderSlots(record.providerSlots),\n        lastResult: typeof record.lastResult === 'string' ? record.lastResult : '',",
  "        providerSlots: sanitizeProviderSlots(record.providerSlots),\n        providerAccountProgress: sanitizeProviderAccountProgress(record.providerAccountProgress),\n        lastResult: typeof record.lastResult === 'string' ? record.lastResult : '',",
  'sanitize field',
);

auto = rep(
  auto,
  '            providerSlots: doc.providerSlots,\n            lastResult: doc.lastResult,',
  '            providerSlots: doc.providerSlots,\n            providerAccountProgress: doc.providerAccountProgress,\n            lastResult: doc.lastResult,',
  'store save',
);

auto = rep(
  auto,
  '        const targetSlot = runnableSlotKey(doc, startedAt);\n        const totals = emptyTotals();',
  '        const targetSlot = runnableSlotKey(doc, startedAt);\n        const currentDate = today();\n        const totals = emptyTotals();',
  'currentDate',
);

auto = rep(
  auto,
  '        if (prunedChanged)\n            doc = { ...doc, providerSlots: prunedSlots };',
  `        if (prunedChanged)
            doc = { ...doc, providerSlots: prunedSlots };
        // ${MARK}: 只保留今天且渠道仍存在的逐账号补签进度。
        const rawAccountProgress = doc.providerAccountProgress && typeof doc.providerAccountProgress === 'object' ? doc.providerAccountProgress : {};
        let accountProgress = {};
        for (const provider of providers) {
            const entry = rawAccountProgress[provider];
            if (!entry || typeof entry !== 'object' || entry.date !== currentDate || !Array.isArray(entry.pending))
                continue;
            accountProgress[provider] = {
                date: currentDate,
                pending: [...new Set(entry.pending.filter((id) => typeof id === 'string' && id.length > 0))],
            };
        }`,
  'progress init',
);

auto = rep(
  auto,
  '        for (const provider of providers) {\n            // 逐渠道水位线：该渠道在这个时段已经处理过 ⇒ 跳过（重试时不再重复打上游）。',
  '        for (const provider of providers) {\n            let retryAccountIds = null;\n            // 逐渠道水位线：该渠道在这个时段已经处理过 ⇒ 跳过（重试时不再重复打上游）。',
  'loop retry decl',
);

auto = rep(
  auto,
  `            // ★ 2026-12-24 二次开发：「补签只补失败的」——
            //   同一个自然日里，前一个时段已经成功过（providerSlots 落在今天）的渠道，
            //   下午 / 晚上的补签时段一律跳过，不再重复打上游。
            if (targetSlot !== '' && (prunedSlots[provider] ?? '').slice(0, 10) === today()) {
                channels.push({ provider, text: '今日已领，无需补签' });
                proven.add(provider);
                alreadyDone += 1;
                continue;
            }`,
  `            // ${MARK}: 豆包逐账号补签——今日已全部成功则跳过；有未成功账号时只重试这些账号。
            if (targetSlot !== '' && provider === 'doubao') {
                const progress = accountProgress[provider];
                if (progress && progress.date === currentDate) {
                    if (progress.pending.length === 0) {
                        channels.push({ provider, text: '今日已领，无需补签' });
                        proven.add(provider);
                        alreadyDone += 1;
                        continue;
                    }
                    retryAccountIds = [...progress.pending];
                }
            }
            // ★ 2026-12-24 二次开发：「补签只补失败的」——
            //   同一个自然日里，前一个时段已经成功过（providerSlots 落在今天）的渠道，
            //   下午 / 晚上的补签时段一律跳过，不再重复打上游。
            if (targetSlot !== '' && (prunedSlots[provider] ?? '').slice(0, 10) === today()
                && !(provider === 'doubao' && retryAccountIds !== null)) {
                channels.push({ provider, text: '今日已领，无需补签' });
                proven.add(provider);
                alreadyDone += 1;
                continue;
            }`,
  'today skip',
);

auto = rep(
  auto,
  '            let result;\n            try {\n                result = await deps.claim(provider);\n            }',
  `            let result;
            try {
                result = retryAccountIds === null
                    ? await deps.claim(provider)
                    : await deps.claim(provider, { accountIds: retryAccountIds });
            }`,
  'claim with ids',
);

auto = rep(
  auto,
  `            channels.push({ provider, text: describeChannel(summary) });
            if (coversToday > 0) {
                proven.add(provider);
            }
            else if (costly) {`,
  `            channels.push({ provider, text: describeChannel(summary) });
            let doubaoPending = null;
            if (provider === 'doubao' && targetSlot !== '' && Array.isArray(result.value?.results)) {
                const rows = result.value.results;
                const doneIds = new Set();
                const seenIds = new Set();
                for (const row of rows) {
                    if (!row || typeof row.accountId !== 'string' || row.accountId.length === 0)
                        continue;
                    seenIds.add(row.accountId);
                    const outcome = row.outcome;
                    if (outcome && (outcome.kind === 'claimed' || outcome.kind === 'already-claimed') && outcome.coversToday !== false)
                        doneIds.add(row.accountId);
                }
                if (retryAccountIds !== null) {
                    doubaoPending = retryAccountIds.filter((id) => seenIds.has(id) && !doneIds.has(id));
                }
                else {
                    doubaoPending = [];
                    for (const row of rows) {
                        if (!row || typeof row.accountId !== 'string' || row.accountId.length === 0)
                            continue;
                        if (!doneIds.has(row.accountId) && !doubaoPending.includes(row.accountId))
                            doubaoPending.push(row.accountId);
                    }
                }
                accountProgress = {
                    ...accountProgress,
                    doubao: { date: currentDate, pending: doubaoPending },
                };
            }
            if (provider === 'doubao' && doubaoPending !== null) {
                if (doubaoPending.length === 0) {
                    proven.add(provider);
                }
                else {
                    // 部分成功：本时段不再自动退避重试，等下一个时段只补失败账号。
                    unretryable.add(provider);
                    costlyFailed.add(provider);
                }
            }
            else if (coversToday > 0) {
                proven.add(provider);
            }
            else if (costly) {`,
  'account outcome',
);

auto = rep(
  auto,
  "                providerSlots: prunedSlots,\n                lastResult: '没有已开启且存在启用账号的可签到渠道',",
  "                providerSlots: prunedSlots,\n                providerAccountProgress: accountProgress,\n                lastResult: '没有已开启且存在启用账号的可签到渠道',",
  'save zero doc',
);

auto = rep(
  auto,
  '                ...(hasCostlyFailure ? { providerSlots: costlySlots } : {}),',
  '                ...(hasCostlyFailure ? { providerSlots: costlySlots } : {}),\n                providerAccountProgress: accountProgress,',
  'save failure doc',
);

auto = rep(
  auto,
  '                pendingSlot: targetSlot,\n                providerSlots: nextProviderSlots,',
  '                pendingSlot: targetSlot,\n                providerSlots: nextProviderSlots,\n                providerAccountProgress: accountProgress,',
  'save partial doc',
);

auto = rep(
  auto,
  '            providerSlots: nextProviderSlots,\n            lastResult: giveUp',
  '            providerSlots: nextProviderSlots,\n            providerAccountProgress: accountProgress,\n            lastResult: giveUp',
  'save final doc',
);

// ── jet-hub-rpc.js ───────────────────────────────────────────────────────────
rpc = rep(
  rpc,
  `                const accounts = await pool.listAccounts(req.provider);
                // ⚠⚠ **领取前也要按需自愈**`,
  `                // ${MARK}（2026-12-29）：豆包批量/自动签到只处理启用账号；
                // 自动签到补签时可通过 req.accountIds 只传入当天尚未成功的账号。
                const allAccounts = await pool.listAccounts(req.provider);
                const requestedAccountIds = Array.isArray(req.accountIds)
                    ? new Set(req.accountIds.filter((id) => typeof id === 'string' && id.length > 0))
                    : null;
                let accounts = allAccounts;
                if (req.provider === 'doubao')
                    accounts = accounts.filter((entry) => entry.enabled !== false);
                if (requestedAccountIds !== null)
                    accounts = accounts.filter((entry) => requestedAccountIds.has(entry.id));
                // ⚠⚠ **领取前也要按需自愈**`,
  'rpc account filter',
);

rpc = rep(
  rpc,
  "        claim: (provider) => handleMethod('credits.claimAll', { provider }).then((result) => {",
  `        claim: (provider, extra) => handleMethod('credits.claimAll', {
            provider,
            ...(extra && typeof extra === 'object' ? extra : {}),
        }).then((result) => {`,
  'rpc claim callback',
);

fs.writeFileSync(autoFile, auto, 'utf8');
fs.writeFileSync(rpcFile, rpc, 'utf8');
console.log('written', autoFile, rpcFile);