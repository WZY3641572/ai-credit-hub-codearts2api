// 给 codearts2api 容器内 dsh-providers-hub/lib/auto-checkin.js 打「智能签到」补丁
// 用法: node patch_auto_checkin.mjs <input.js> <output.js>
import fs from 'node:fs';

const [, , inFile, outFile] = process.argv;
let s = fs.readFileSync(inFile, 'utf8');

function rep(oldStr, newStr, label) {
  const n = s.split(oldStr).length - 1;
  if (n !== 1) throw new Error(`[${label}] 期望匹配 1 次，实际 ${n} 次`);
  s = s.replace(oldStr, () => newStr);
  console.log('ok:', label);
}

// 1) 时段上限 2 → 3（上午主签 + 下午补签 + 晚上补签）
rep(
`/** 恰好两个时段：用户明确要求「一天两次」。 */
export const AUTO_CHECKIN_SLOT_COUNT = 2;`,
`/** 最多三个时段（2026-12-24 二次开发：上午主签 + 下午/晚上两次「只补失败」的补签）。 */
export const AUTO_CHECKIN_SLOT_COUNT = 3;`,
'SLOT_COUNT');

// 2) sanitizeTimes：允许 1~3 个时段
rep(
`    const sorted = valid.sort();
    if (sorted.length < AUTO_CHECKIN_SLOT_COUNT)
        return [...DEFAULT_AUTO_CHECKIN_TIMES];
    if (sorted.length === AUTO_CHECKIN_SLOT_COUNT)
        return sorted;
    return [sorted[0], sorted[sorted.length - 1]];
}`,
`    const sorted = valid.sort();
    if (sorted.length === 0)
        return [...DEFAULT_AUTO_CHECKIN_TIMES];
    if (sorted.length <= AUTO_CHECKIN_SLOT_COUNT)
        return sorted;
    return [sorted[0], sorted[Math.floor(sorted.length / 2)], sorted[sorted.length - 1]];
}`,
'sanitizeTimes');

// 3) sanitizeTimesStrict：允许 1~3 个时段
rep(
`export function sanitizeTimesStrict(raw) {
    if (raw.length !== AUTO_CHECKIN_SLOT_COUNT) {
        throw new Error(\`需要恰好 \${AUTO_CHECKIN_SLOT_COUNT} 个时刻（收到 \${raw.length} 个）\`);
    }`,
`export function sanitizeTimesStrict(raw) {
    if (raw.length < 1 || raw.length > AUTO_CHECKIN_SLOT_COUNT) {
        throw new Error(\`需要 1~\${AUTO_CHECKIN_SLOT_COUNT} 个时刻（收到 \${raw.length} 个）\`);
    }`,
'sanitizeTimesStrict');

// 4) performRun：计数变量 + 「今日已领 → 补签跳过」+ baizhi 交给验证码任务 + 结果文案
rep(
`        const unretryable = new Set();`,
`        const unretryable = new Set();
        /** 2026-12-24 二次开发：今天已领过、被补签时段直接跳过的渠道数。 */
        let alreadyDone = 0;`,
'alreadyDone decl');

rep(
`        for (const provider of providers) {
            // 逐渠道水位线：该渠道在这个时段已经处理过 ⇒ 跳过（重试时不再重复打上游）。
            if (targetSlot !== '' && (prunedSlots[provider] ?? '') >= targetSlot) {
                channels.push({ provider, text: '本轮已处理' });
                proven.add(provider);
                continue;
            }`,
`        for (const provider of providers) {
            // 逐渠道水位线：该渠道在这个时段已经处理过 ⇒ 跳过（重试时不再重复打上游）。
            if (targetSlot !== '' && (prunedSlots[provider] ?? '') >= targetSlot) {
                channels.push({ provider, text: '本轮已处理' });
                proven.add(provider);
                continue;
            }
            // ★ 2026-12-24 二次开发：「补签只补失败的」——
            //   同一个自然日里，前一个时段已经成功过（providerSlots 落在今天）的渠道，
            //   下午 / 晚上的补签时段一律跳过，不再重复打上游。
            if (targetSlot !== '' && (prunedSlots[provider] ?? '').slice(0, 10) === today()) {
                channels.push({ provider, text: '今日已领，无需补签' });
                proven.add(provider);
                alreadyDone += 1;
                continue;
            }`,
'today-skip');

rep(
`            if (excluded && !optedIn) {
                totals.skipped += 1;
                channels.push({ provider, text: '需手动签到' });
                unretryable.add(provider);
                continue;
            }
            let result;`,
`            if (excluded && !optedIn) {
                totals.skipped += 1;
                channels.push({ provider, text: '需手动签到' });
                unretryable.add(provider);
                continue;
            }
            // ★ 2026-12-24 二次开发：baizhi 每日领取要过「点选图形」验证码，hub 内置的
            //   PoW 流程必失败，失败后的退避重试还会触发上游 8 小时限流（HTTP 429）⇒
            //   交给 Windows 计划任务 baizhi_auto_claim.mjs（内置浏览器 + 视觉模型）单独领。
            //   这里不尝试、不重试、不拖水位线（与「无签到接口」同口径）。
            if (provider === 'baizhi') {
                channels.push({ provider, text: '由验证码任务单独领取' });
                unretryable.add(provider);
                continue;
            }
            let result;`,
'baizhi-skip');

rep(
`            lastResult: giveUp
                ? \`\${describeRun(totals)}（\${lagging.length} 个渠道放弃补领，等下一个时段）\`
                : describeRun(totals),`,
`            lastResult: giveUp
                ? \`\${describeRun(totals)}（\${lagging.length} 个渠道放弃补领，等下一个时段）\`
                : totals.providers === 0 && alreadyDone > 0
                    ? \`今日已处理 \${alreadyDone} 个渠道，无需补签\`
                    : describeRun(totals),`,
'lastResult text');

fs.writeFileSync(outFile, s, 'utf8');
console.log('written', outFile, s.length);