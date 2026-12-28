/**
 * 豆包渠道人机验证（710022004 + extra.decision.type=verify）自动通过补丁（2026-12-28）。
 *
 * 触发链：适配器读到 SSE 帧 `STREAM_ERROR error_code=710022004` 且 `extra.decision`
 * 解析后 `type=verify`（如 subtype=semantic_reasoning, verify_scene=doubao_message_web），
 * 调用本地 `/admin/captcha-verify/api/solve`（同进程服务，复用账号 Cookie 在 Chromium
 * 中完成图片拖拽验证码），通过后重发一次原请求并记录 `[captcha-verify]` 日志；
 * 未通过则沿用原来的 SERVER 错误与账号冷却逻辑。
 *
 * 同时给 index.js 的豆包 slots 补 `credentialRef`，供验证码服务读取/清洗凭据。
 * 幂等；上游修复后可移除。
 *
 * 用法：node patch-doubao-captcha-verify.mjs <doubao-adapter.js> <index.js>
 */
import fs from 'node:fs'

const adapterFile = process.argv[2]
const indexFile = process.argv[3]
if (!adapterFile || !indexFile) {
  console.error('usage: node patch-doubao-captcha-verify.mjs <doubao-adapter.js> <index.js>')
  process.exit(1)
}

const MARK = 'c2a-doubao-captcha-verify'

function replaceOnce(source, label, anchor, replacement) {
  const first = source.indexOf(anchor)
  if (first < 0) {
    console.error(`[patch-doubao-captcha-verify] 锚点未匹配（${label}）— 上游结构可能已变`)
    process.exit(1)
  }
  if (source.indexOf(anchor, first + anchor.length) >= 0) {
    console.error(`[patch-doubao-captcha-verify] 锚点重复出现（${label}）— 拒绝歧义替换`)
    process.exit(1)
  }
  return source.slice(0, first) + replacement + source.slice(first + anchor.length)
}

let adapter = fs.readFileSync(adapterFile, 'utf8')
let index = fs.readFileSync(indexFile, 'utf8')
if (adapter.includes(MARK) && index.includes(`credentialRef: entry.credentialRef`)) {
  console.log('[patch-doubao-captcha-verify] already patched, skip')
  process.exit(0)
}

if (!adapter.includes(MARK)) {
  // 1) 引入 fs/path，供本地 HTTP 验证码服务读取 /data/admin-key。
  adapter = replaceOnce(
    adapter,
    'crypto import',
    `import { createHash, randomUUID } from 'node:crypto';`,
    `import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';`,
  )

  // 2) 识别 verify 决策帧 + 调用本地验证码服务。
  const helper = `// ${MARK}（2026-12-28）：识别豆包人机验证决策（710022004 + extra.decision.type=verify）。
export function doubaoVerifyChallengeOf(data) {
    if (typeof data !== 'string' || data.length === 0)
        return undefined;
    let parsed;
    try {
        parsed = JSON.parse(data);
    }
    catch {
        return undefined;
    }
    if (typeof parsed !== 'object' || parsed === null)
        return undefined;
    const extra = parsed.extra;
    if (typeof extra !== 'object' || extra === null || typeof extra.decision !== 'string')
        return undefined;
    let decision;
    try {
        decision = JSON.parse(extra.decision);
    }
    catch {
        return undefined;
    }
    if (typeof decision !== 'object' || decision === null || String(decision.type ?? '').toLowerCase() !== 'verify')
        return undefined;
    const code = typeof parsed.code === 'number' ? parsed.code
        : typeof parsed.error_code === 'number' ? parsed.error_code : 710022004;
    return {
        code,
        scene: typeof decision.verify_scene === 'string' ? decision.verify_scene : '',
        subtype: typeof decision.subtype === 'string' ? decision.subtype : '',
        from: typeof decision.from === 'string' ? decision.from : '',
        logId: typeof decision.log_id === 'string' ? decision.log_id : '',
    };
}
async function doubaoRequestCaptchaSolve(options, slot, challenge) {
    if (typeof options.captchaSolver === 'function') {
        return await options.captchaSolver({
            accountId: slot.accountId,
            credentialRef: slot.credentialRef,
            challenge,
        });
    }
    const home = process.env.CODEARTS2API_HOME || '/data';
    const port = process.env.PORT || '8080';
    let adminKey = '';
    try {
        adminKey = readFileSync(join(home, 'admin-key'), 'utf8').trim();
    }
    catch { /* 缺少管理密钥时交由服务端 401，交由上层失败处理 */ }
    const response = await fetch(\`http://127.0.0.1:\${port}/admin/captcha-verify/api/solve\`, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            ...(adminKey.length > 0 ? { authorization: 'Bearer ' + adminKey } : {}),
        },
        body: JSON.stringify({
            provider: 'doubao',
            accountId: slot.accountId,
            credentialRef: slot.credentialRef,
            challenge,
        }),
        signal: AbortSignal.timeout(Number(process.env.C2A_CAPTCHA_VERIFY_TIMEOUT_MS || 180000)),
    });
    const body = await response.json().catch(() => ({}));
    if (!response.ok)
        return { ok: false, error: typeof body?.error === 'string' ? body.error : 'HTTP ' + response.status };
    return body;
}
`
  adapter = replaceOnce(
    adapter,
    'insert verify helper',
    `/** 模型 id → 上游 model_item_key + mode。 */`,
    `${helper}/** 模型 id → 上游 model_item_key + mode。 */`,
  )

  // 3) body 改为 let，验证通过后重建（新 unique_key / local_message_id）再重发。
  adapter = replaceOnce(
    adapter,
    'body const -> let',
    `const body = buildDoubaoChatBody(options, remote, cachedSession, uploadedImages);`,
    `let body = buildDoubaoChatBody(options, remote, cachedSession, uploadedImages);`,
  )

  // 4) 在正常帧解析前拦截 verify 帧：调用本地验证码服务，通过后重发一次。
  const verifyBlock = `let frames = parseDoubaoFrames(raw);
            // ${MARK}（2026-12-28）：上游 710022004 + extra.decision.type=verify 时，
            // 调用同进程验证码服务（浏览器 + 视觉模型拖拽通过），成功后重发原请求并记日志。
            const c2aVerifyChallenge = frames
                .map((frame) => doubaoVerifyChallengeOf(frame.data))
                .find((item) => item !== undefined);
            if (c2aVerifyChallenge !== undefined) {
                const verifyTag = \`[captcha-verify] provider=doubao account=\${slot.accountId}\`;
                this.options.warn?.(\`\${verifyTag} 检测到人机验证 code=\${c2aVerifyChallenge.code} scene=\${c2aVerifyChallenge.scene || '-'} subtype=\${c2aVerifyChallenge.subtype || '-'}\`);
                let c2aSolved = false;
                try {
                    const outcome = await doubaoRequestCaptchaSolve(this.options, slot, c2aVerifyChallenge);
                    c2aSolved = outcome?.ok === true;
                    if (!c2aSolved)
                        this.options.warn?.(\`\${verifyTag} 自动通过未成功：\${outcome?.error || 'unknown'}，回退上游失败处理\`);
                }
                catch (error) {
                    this.options.warn?.(\`\${verifyTag} 验证码服务调用异常：\${error instanceof Error ? error.message : String(error)}\`);
                }
                if (c2aSolved) {
                    options.signal?.throwIfAborted();
                    this.options.info?.(\`\${verifyTag} 验证通过，重发原请求\`);
                    try {
                        body = buildDoubaoChatBody(options, remote, cachedSession, uploadedImages);
                        const c2aRetrySignal = options.signal === undefined
                            ? AbortSignal.timeout(DOUBAO_CHAT_TIMEOUT_MS)
                            : AbortSignal.any([options.signal, AbortSignal.timeout(DOUBAO_CHAT_TIMEOUT_MS)]);
                        const c2aRetryResponse = await (this.options.fetchImpl ?? fetch)(url, {
                            method: 'POST',
                            headers: doubaoHeaders(slot.credential.cookie, { 'Content-Type': 'application/json' }),
                            body,
                            signal: c2aRetrySignal,
                        });
                        if (c2aRetryResponse.ok) {
                            raw = await c2aRetryResponse.text();
                            frames = parseDoubaoFrames(raw);
                            const c2aStillVerify = frames.some((frame) => doubaoVerifyChallengeOf(frame.data) !== undefined);
                            if (c2aStillVerify)
                                this.options.warn?.(\`\${verifyTag} 验证通过后原请求仍要求人机验证，交由上层切换候选\`);
                            else
                                this.options.info?.(\`\${verifyTag} 原请求已恢复\`);
                        }
                        else {
                            this.options.warn?.(\`\${verifyTag} 验证通过后重发返回 HTTP \${c2aRetryResponse.status}\`);
                        }
                    }
                    catch (error) {
                        this.options.warn?.(\`\${verifyTag} 验证通过后重发失败：\${error instanceof Error ? error.message : String(error)}\`);
                    }
                }
            }
            const tracker = new DoubaoTextTracker();`
  adapter = replaceOnce(
    adapter,
    'verify interception block',
    `            const frames = parseDoubaoFrames(raw);
            const tracker = new DoubaoTextTracker();`,
    verifyBlock,
  )

  // 5) 给适配器注入 info 日志函数（默认只有 warn）。
  adapter = replaceOnce(
    adapter,
    'registerDoubaoLlm info logger',
    `export function registerDoubaoLlm(ctx, options) {
    const adapter = new DoubaoAdapter(options);`,
    `export function registerDoubaoLlm(ctx, options) {
    const c2aInfo = typeof ctx?.logger?.info === 'function'
        ? (message) => ctx.logger.info(message)
        : typeof ctx?.logger?.warn === 'function' ? (message) => ctx.logger.warn(message) : () => { };
    const adapter = new DoubaoAdapter({ ...options, info: options.info ?? c2aInfo });`,
  )

  fs.writeFileSync(adapterFile, adapter, 'utf8')
}

if (!index.includes(`credentialRef: entry.credentialRef`)) {
  index = replaceOnce(
    index,
    'doubao slot credentialRef',
    `out.push({ accountId: entry.id, credential: parsed });`,
    `out.push({ accountId: entry.id, credentialRef: entry.credentialRef, credential: parsed });`,
  )
  fs.writeFileSync(indexFile, index, 'utf8')
}
console.log('[patch-doubao-captcha-verify] patched')