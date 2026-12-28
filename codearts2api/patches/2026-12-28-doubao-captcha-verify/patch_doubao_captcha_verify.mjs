#!/usr/bin/env node
/**
 * 2026-12-28 豆包渠道人机验证自动通过补丁应用脚本。
 *
 * 用法：node patch_doubao_captcha_verify.mjs <codearts2api-friend 源码根目录>
 * 前置：已应用 2026-12-28-extra-channels（r9）及之前的补丁。
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = process.argv[2]
if (!root) {
  console.error('usage: node patch_doubao_captcha_verify.mjs <codearts2api-friend root>')
  process.exit(1)
}
const here = path.dirname(fileURLToPath(import.meta.url))

function copyInto(rel) {
  const src = path.join(here, 'files', rel)
  const dst = path.join(root, rel)
  fs.mkdirSync(path.dirname(dst), { recursive: true })
  fs.copyFileSync(src, dst)
  console.log(`[patch-doubao-captcha-verify] copied ${rel}`)
}

function replaceOnce(source, label, anchor, replacement) {
  const first = source.indexOf(anchor)
  if (first < 0) {
    console.error(`[patch-doubao-captcha-verify] 锚点未找到（${label}）`)
    process.exit(1)
  }
  if (source.indexOf(anchor, first + anchor.length) >= 0) {
    console.error(`[patch-doubao-captcha-verify] 锚点重复（${label}）`)
    process.exit(1)
  }
  return source.slice(0, first) + replacement + source.slice(first + anchor.length)
}

copyInto('src/modules/captcha-verify/captcha-verify.service.ts')
copyInto('src/modules/captcha-verify/captcha-verify.controller.ts')
copyInto('docker/patch-doubao-captcha-verify.mjs')

const serverFile = path.join(root, 'src/server.ts')
let server = fs.readFileSync(serverFile, 'utf8')
if (server.includes('CaptchaVerifyService')) {
  console.log('[patch-doubao-captcha-verify] server.ts already patched')
} else {
  server = replaceOnce(
    server,
    'server.ts imports',
    `import * as pluginHub from "dsh-providers-hub"`,
    `import { CaptchaVerifyService } from "./modules/captcha-verify/captcha-verify.service.ts"
import { createCaptchaVerifyController } from "./modules/captcha-verify/captcha-verify.controller.ts"
import * as pluginHub from "dsh-providers-hub"`,
  )
  server = replaceOnce(
    server,
    'server.ts service wiring',
    `  const extraAdmin = createExtraChannelsController({ service: extraChannels })
  extraChannels.startAutoCheckin()`,
    `  const extraAdmin = createExtraChannelsController({ service: extraChannels })
  extraChannels.startAutoCheckin()
  // 渠道调用触发人机验证（当前：豆包 710022004 + verify）时，自动复用账号 Cookie 跑浏览器验证码。
  const captchaVerify = new CaptchaVerifyService({
    home: host.home,
    logger,
    resolveCredential: async (ref) => {
      const resolved = await (host.ctx as any).credentials.resolve(ref)
      return typeof resolved?.value === "string" ? resolved.value : undefined
    },
    persistCredential: async (ref, value) => {
      await (host.ctx as any).credentials.set(ref, value)
    },
  })
  const captchaVerifyAdmin = createCaptchaVerifyController({ service: captchaVerify })`,
  )
  server = replaceOnce(
    server,
    'protectedApi prefix',
    `"/admin/extra/api",`,
    `"/admin/extra/api",
      "/admin/captcha-verify/api",`,
  )
  server = replaceOnce(
    server,
    'adminApi mount',
    `  adminApi.use("/extra/api", adminGuard, extraAdmin.router)`,
    `  adminApi.use("/extra/api", adminGuard, extraAdmin.router)
  adminApi.use("/captcha-verify/api", adminGuard, captchaVerifyAdmin)`,
  )
  fs.writeFileSync(serverFile, server, 'utf8')
  console.log('[patch-doubao-captcha-verify] server.ts patched')
}

const dockerFile = path.join(root, 'Dockerfile')
let dockerfile = fs.readFileSync(dockerFile, 'utf8')
if (dockerfile.includes('patch-doubao-captcha-verify.mjs')) {
  console.log('[patch-doubao-captcha-verify] Dockerfile already patched')
} else {
  const block = `# 豆包人机验证自动通过（2026-12-28）：710022004 且 extra.decision.type=verify 时，
# 适配器调用 /admin/captcha-verify/api/solve，用账号 Cookie 起 Chromium 拖拽通过语义
# 验证码，成功后重建请求重发一次；并给豆包 slots 补 credentialRef 供服务读取凭据。幂等。
RUN node docker/patch-doubao-captcha-verify.mjs \\
      "$(ls node_modules/.pnpm/dsh-providers-hub@*/node_modules/dsh-providers-hub/lib/doubao-adapter.js | head -1)" \\
      "$(ls node_modules/.pnpm/dsh-providers-hub@*/node_modules/dsh-providers-hub/lib/index.js | head -1)" \\
  && grep -q 'c2a-doubao-captcha-verify' \\
      "$(ls node_modules/.pnpm/dsh-providers-hub@*/node_modules/dsh-providers-hub/lib/doubao-adapter.js | head -1)" \\
  && grep -q 'credentialRef: entry.credentialRef' \\
      "$(ls node_modules/.pnpm/dsh-providers-hub@*/node_modules/dsh-providers-hub/lib/index.js | head -1)"

`
  dockerfile = replaceOnce(
    dockerfile,
    'Dockerfile slots comment',
    `# slots 型渠道账号轮询（2026-12-25）：monkeycode / monkeycodeintl / baizhi / qurwork`,
    `${block}# slots 型渠道账号轮询（2026-12-25）：monkeycode / monkeycodeintl / baizhi / qurwork`,
  )
  fs.writeFileSync(dockerFile, dockerfile, 'utf8')
  console.log('[patch-doubao-captcha-verify] Dockerfile patched')
}

console.log('[patch-doubao-captcha-verify] done; rebuild the image to apply runtime patches')