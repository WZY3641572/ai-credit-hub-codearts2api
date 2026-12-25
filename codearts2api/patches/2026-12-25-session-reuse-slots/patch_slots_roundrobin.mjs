/**
 * slots 型渠道的账号轮询（2026-12-25）：monkeycode / monkeycodeintl / baizhi / qurwork。
 *
 * ## 背景
 *
 * 2026-12-20 的 `patch-balance-roundrobin.mjs` 只覆盖走 `BuddyBalanceSelector`
 * 的渠道（buddy/workbuddy/minimax/magicrew/raccoon/trae/zcode 等）。下列渠道的
 * 适配器直接消费 `index.js` 的 `slots` 回调并按数组顺序尝试账号：
 *   - monkeycode / monkeycodeintl（2 个启用账号）
 *   - baizhi（2 个启用账号）
 *   - qurwork（2 个启用账号）
 * 接线层一直按池的手动序返回 ⇒ 实际恒用第一个账号，直到它限流/出错才轮到第二个，
 * 与「渠道内账号轮流调用」的目标不符。
 *
 * ## 修法
 *
 * 在 `index.js` 注入一个通用 `c2aRoundRobinSlots(providerId, slots)`：每次调用把
 * **上次首个账号的下一个**排到最前（按当前可用槽列表动态定位，账号增删/禁用后
 * 自动重新对齐，单账号退化为原行为）。只调整顺序，不增删槽、不改适配器的失败
 * 重试（第一个失败仍会继续尝试后面的账号）与账号池语义。
 *
 * 豆包不走这里：它有真实上游会话，轮转在 `patch-doubao-session-reuse.mjs` 里与
 * 会话粘性一起实现（已有会话粘账号，新会话轮转起点）。
 *
 * 幂等；上游自带槽级轮询后可移除。
 *
 * 用法：node patch-slots-roundrobin.mjs <index.js>
 */
import fs from "node:fs"

const file = process.argv[2]
if (!file) {
  console.error("usage: node patch-slots-roundrobin.mjs <index.js>")
  process.exit(1)
}

const MARK = "c2a-slots-roundrobin"
let s = fs.readFileSync(file, "utf8")
if (s.includes(MARK)) {
  console.log("[patch-slots-roundrobin] already patched, skip")
  process.exit(0)
}

function replaceOnce(label, anchor, replacement) {
  const first = s.indexOf(anchor)
  if (first < 0) {
    console.error(`[patch-slots-roundrobin] 锚点未匹配（${label}）— 上游结构可能已变`)
    process.exit(1)
  }
  if (s.indexOf(anchor, first + anchor.length) >= 0) {
    console.error(`[patch-slots-roundrobin] 锚点重复出现（${label}）— 拒绝歧义替换`)
    process.exit(1)
  }
  s = s.slice(0, first) + replacement + s.slice(first + anchor.length)
}

// ① 模块级注入轮询辅助函数（放在 export const name 之前）。
replaceOnce(
  "helper injection",
  `export const name = 'codearts-auth';`,
  `// ${MARK}（2026-12-25）：slots 型渠道的槽级轮询。只接收已经解析好的可用槽数组，
// 按 provider 记录上次首个账号，下次从它的下一个账号开始；单槽原样返回。
const c2aSlotsRoundRobinLast = new Map();
function c2aRoundRobinSlots(providerId, slots) {
    if (!Array.isArray(slots) || slots.length < 2)
        return slots;
    const idOf = (slot) => String((slot && (slot.accountId ?? slot.id)) ?? '');
    const last = c2aSlotsRoundRobinLast.get(providerId);
    let start = 0;
    if (last !== undefined) {
        const index = slots.findIndex((slot) => idOf(slot) === last);
        if (index >= 0)
            start = (index + 1) % slots.length;
    }
    const ordered = [...slots.slice(start), ...slots.slice(0, start)];
    const picked = idOf(ordered[0]);
    if (picked.length > 0)
        c2aSlotsRoundRobinLast.set(providerId, picked);
    return ordered;
}
export const name = 'codearts-auth';`,
)

// ② MonkeyCode 国内站 + 国际站（共用 createMonkeycode，product.id 区分）。
replaceOnce(
  "monkeycode slots return",
  `                return usable.filter((slot) => slot !== undefined);
            },
            accountPool: pool,
            product,`,
  `                // ${MARK}：多账号按请求轮询起点（国内站/国际站各自独立计数）。
                return c2aRoundRobinSlots(product.id, usable.filter((slot) => slot !== undefined));
            },
            accountPool: pool,
            product,`,
)

// ③ 百智云。
replaceOnce(
  "baizhi slots return",
  `            return usable.filter((slot) => slot !== undefined);
        },
        accountPool: pool,
        product: BAIZHI,`,
  `            // ${MARK}：多账号按请求轮询起点。
            return c2aRoundRobinSlots(BAIZHI.id, usable.filter((slot) => slot !== undefined));
        },
        accountPool: pool,
        product: BAIZHI,`,
)

// ④ QuWork。
replaceOnce(
  "qurwork slots return",
  `            return usable.filter((slot) => slot !== undefined);
        },
        accountPool: pool,
        product: QURWORK,`,
  `            // ${MARK}：多账号按请求轮询起点。
            return c2aRoundRobinSlots(QURWORK.id, usable.filter((slot) => slot !== undefined));
        },
        accountPool: pool,
        product: QURWORK,`,
)

fs.writeFileSync(file, s)
if (!fs.readFileSync(file, "utf8").includes(MARK)) {
  console.error("[patch-slots-roundrobin] 写入校验失败")
  process.exit(1)
}
console.log("[patch-slots-roundrobin] patched:", file)