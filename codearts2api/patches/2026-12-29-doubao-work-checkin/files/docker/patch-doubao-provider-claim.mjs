/**
 * 把豆包签到接到本仓库的「工作区」实现（`/app/patches/doubao-work-claim.mjs`）。
 *
 * 上游 `provider-credits.js` 的 doubao claim 是：
 *   `claim: async (credential) => await claimDoubaoDailyCheckin(credential),`
 * 改成「先试工作区实现，抛错回退上游」：
 * - 上游用 `aid=497858`（聊天应用）查活动，拿不到「豆包工作」的活动组，永远报
 *   「没有可领取的活动」；
 * - 本仓库实现在 `aid=1044603`（工作应用）下能拿到活动组、能提交领取
 *   （详见 `docker/patches/doubao-work-claim.mjs` 的模块注释）。
 *
 * 幂等；上游修好应用 ID 后可移除本补丁。
 *
 * 用法：node patch-doubao-provider-claim.mjs <provider-credits.js>
 */
import fs from "node:fs"

const file = process.argv[2]
if (!file) {
  console.error("usage: node patch-doubao-provider-claim.mjs <provider-credits.js>")
  process.exit(1)
}
let s = fs.readFileSync(file, "utf8")

const MARK = "doubao-work-claim.mjs"
if (s.includes(MARK)) {
  console.log("[patch-doubao-provider-claim] already patched, skip")
  process.exit(0)
}

const target = `            claim: async (credential) => await claimDoubaoDailyCheckin(credential),`

const replacement = `            // ${MARK}（2026-12-12）：先试本仓库的「工作区」签到实现（aid=1044603，
            // 能拿到「每日签到领额度」活动并按 item/reward/claim 提交），抛错回退上游。
            claim: async (credential) => {
                try {
                    const { claimDoubaoWork } = await import('/app/patches/doubao-work-claim.mjs');
                    return await claimDoubaoWork(credential);
                }
                catch (error) {
                    return await claimDoubaoDailyCheckin(credential);
                }
            },`

if (!s.includes(target)) {
  console.error("[patch-doubao-provider-claim] target not found — 上游结构可能已变，请人工核对")
  process.exit(1)
}
fs.writeFileSync(file, s.replace(target, replacement))
console.log("[patch-doubao-provider-claim] patched")
