/**
 * 豆包会话复用修复（2026-12-25 用户报障：调试/轮询时豆包网页端不停新建会话）。
 *
 * ## 根因
 *
 * ① `options.sessionId` 缺失时（OpenAI 网关流量、harness 无会话请求）会话缓存键
 *    退化成 `accountId + '\0-'` 单槽，且 `doubaoTurnPlan` 只在
 *    `sentMessageCount < allMessages.length` 时才复用会话。重复探针（例如只发一条
 *    「收到」）每轮消息数都等于上轮已发送条数 ⇒ 每轮 `need_create_conversation:true`
 *    ⇒ 网页端会话列表被灌满。
 * ② 同一固定槽还会被多个不相关请求互相覆盖，缓存一被顶掉又新建。
 * ③ 豆包 slots 恒顺位取第一个启用账号，多账号没有轮转。
 * ④ 原复用逻辑只看条数不看内容，同一 sessionId 下消息前缀变了仍塞进旧会话，
 *    会把不相关上下文混在一起。
 *
 * ## 修法
 *
 * 1. 无显式 sessionId 时，用「system + 第一条 user 消息」的 sha256 作为**逻辑会话键**
 *    （只在适配器内部使用，不注入 `options.sessionId` ⇒ 不影响 credential-resolver
 *    的账号轮询条件与聚合的 c2aSessionPin 路由）。
 * 2. 会话缓存额外记录每条消息的指纹；复用前逐条校验**前缀一致**（长度 >= 已发送条数
 *    且前 N 条指纹相同）。条数相同（重复探针/重试）⇒ 复用同一 conversation_id，
 *    只重发本轮消息，不再新建；条数增长 ⇒ 仍只发增量；前缀不一致 ⇒ 安全新建。
 * 3. 新会话按账号 LRU 轮转起点；已有会话优先粘住其所属账号（若该账号不可用则故障
 *    转移，ACK 写新账号时清掉其它账号的同键旧映射）。
 * 4. 并发队列键改用逻辑会话键：同一逻辑会话的并发探针串行，第二个请求能命中第一个
 *    刚写入的会话缓存，不会并发各建一个。
 *
 * 幂等；上游修复后可移除。
 *
 * 用法：node patch-doubao-session-reuse.mjs <doubao-adapter.js>
 */
import fs from "node:fs"

const file = process.argv[2]
if (!file) {
  console.error("usage: node patch-doubao-session-reuse.mjs <doubao-adapter.js>")
  process.exit(1)
}

const MARK = "c2a-doubao-session-reuse"
let s = fs.readFileSync(file, "utf8")
if (s.includes(MARK)) {
  console.log("[patch-doubao-session-reuse] already patched, skip")
  process.exit(0)
}

function replaceOnce(label, anchor, replacement) {
  const first = s.indexOf(anchor)
  if (first < 0) {
    console.error(`[patch-doubao-session-reuse] 锚点未匹配（${label}）— 上游结构可能已变`)
    process.exit(1)
  }
  if (s.indexOf(anchor, first + anchor.length) >= 0) {
    console.error(`[patch-doubao-session-reuse] 锚点重复出现（${label}）— 拒绝歧义替换`)
    process.exit(1)
  }
  s = s.slice(0, first) + replacement + s.slice(first + anchor.length)
}

// ① 引入 createHash（sha256 指纹），并加账号失败冷却时长常量。
replaceOnce(
  "crypto import",
  `import { randomUUID } from 'node:crypto';`,
  `import { createHash, randomUUID } from 'node:crypto';`,
)
replaceOnce(
  "provider const",
  `export const DOUBAO_PROVIDER = 'doubao';`,
  `// ${MARK}（2026-12-25）：账号+模型失败冷却 5 分钟，避免轮询把新会话反复送给已限流账号。
const DOUBAO_ACCOUNT_FALLBACK_COOLDOWN_MS = 5 * 60 * 1000;
export const DOUBAO_PROVIDER = 'doubao';`,
)

// ② 逻辑会话键 + 逐消息指纹 + 前缀校验的 turn 计划。
replaceOnce(
  "doubaoTurnPlan",
  `function doubaoTurnPlan(options, session) {
    const allMessages = normalizeHarnessMessages(options.messages);
    const hit = session !== undefined
        && session.conversationId.length > 0
        && session.sentMessageCount > 0
        && session.sentMessageCount < allMessages.length;
    return {
        allMessages,
        activeMessages: hit ? allMessages.slice(session.sentMessageCount) : allMessages,
        hit,
    };
}`,
  `// ${MARK}（2026-12-25）：无显式 sessionId 时，用 system + 首条 user 消息派生稳定
// 的逻辑会话键；只在适配器内部用于缓存/串行队列，不写回 options.sessionId。
function doubaoLogicalSessionKeyOf(options) {
    const explicit = typeof options.sessionId === 'string' ? options.sessionId.trim() : '';
    if (explicit.length > 0)
        return explicit;
    const allMessages = Array.isArray(options.messages) ? normalizeHarnessMessages(options.messages) : [];
    const first = allMessages.find((message) => message.role === 'user') ?? allMessages[0];
    const systemText = options.system === undefined ? '' : contentToText(options.system);
    const firstText = first === undefined
        ? ''
        : doubaoFlattenContent(first.content, new Map(), 0, new Set());
    return 'fp:' + createHash('sha256').update(systemText + '\\u0000' + firstText).digest('hex');
}
function doubaoMessageFingerprintsOf(messages) {
    const callNames = new Map();
    return messages.map((message) => {
        const text = doubaoFlattenContent(message.content, callNames, 0, new Set());
        return createHash('sha256')
            .update(String(message.role ?? '') + '\\u0000' + text)
            .digest('hex');
    });
}
function doubaoTurnPlan(options, session) {
    const allMessages = normalizeHarnessMessages(options.messages);
    const messageFingerprints = doubaoMessageFingerprintsOf(allMessages);
    // ${MARK}：前缀一致才复用。条数相同（重复探针/重试）也复用同一会话，
    // 只是不裁增量；前缀变了（不同对话共用指纹键）宁可不复用，避免上下文污染。
    let hit = false;
    if (session !== undefined
        && typeof session.conversationId === 'string'
        && session.conversationId.length > 0
        && session.sentMessageCount > 0
        && allMessages.length >= session.sentMessageCount
        && Array.isArray(session.messageFingerprints)
        && session.messageFingerprints.length >= session.sentMessageCount) {
        hit = true;
        for (let i = 0; i < session.sentMessageCount; i++) {
            if (session.messageFingerprints[i] !== messageFingerprints[i]) {
                hit = false;
                break;
            }
        }
    }
    const delta = hit && allMessages.length > session.sentMessageCount;
    return {
        allMessages,
        messageFingerprints,
        activeMessages: delta ? allMessages.slice(session.sentMessageCount) : allMessages,
        hit,
    };
}`,
)

// ③ streamWithModel 用逻辑会话键串行；显式 sessionId 保持原值。
replaceOnce(
  "streamWithModel key",
  `        const key = options.sessionId === undefined ? randomUUID() : String(options.sessionId);`,
  `        // ${MARK}：队列键 = 逻辑会话键；重复探针并发时串行，后者可命中前者刚写的缓存。
        const key = doubaoLogicalSessionKeyOf(options);`,
)
replaceOnce(
  "streamWithModel dispatch",
  `            yield* this.streamWithModelUnlocked(options, remote);`,
  `            yield* this.streamWithModelUnlocked(options, remote, key);`,
)
replaceOnce(
  "streamWithModelUnlocked signature",
  `    async *streamWithModelUnlocked(options, remote) {`,
  `    async *streamWithModelUnlocked(options, remote, logicalSessionKey) {`,
)

// ④ 选号：已存在会话的账号优先（粘性）；新会话按账号轮转起点，不再恒钉第一个。
replaceOnce(
  "slots ordering",
  `        const slots = await this.options.slots();
        if (slots.length === 0) {
            throw new LlmError('豆包：还没有可用的账号。请在 Jet Hub 的豆包卡片上扫码登录。', 'MISSING_CREDENTIAL');
        }`,
  `        const rawSlots = await this.options.slots();
        if (rawSlots.length === 0) {
            throw new LlmError('豆包：还没有可用的账号。请在 Jet Hub 的豆包卡片上扫码登录。', 'MISSING_CREDENTIAL');
        }
        // ${MARK}（2026-12-25）：已有会话优先粘住所属账号（避免轮询换号把同一对话
        // 拆成多个会话）；新会话按账号轮转起点，多账号逐会话分布而不是恒钉第一个。
        // 账号+模型失败后进入 5 分钟冷却，新会话只使用健康账号。
        // 2026-12-28：冷却中的账号不再参与本轮/兜底重试 —— 原来全冷却时按原序兜底，
        // 会被聚合层每 30~60s 重新撞一次上游、失败后续期 5 分钟冷却，形成自我维持的
        // 限流循环。全部账号都在冷却时直接返回限流错误（不碰上游），由上层切换候选。
        const c2aCooldown = this.doubaoAccountCooldown ?? (this.doubaoAccountCooldown = new Map());
        const c2aCooldownKey = (accountId) => String(accountId) + '\\u0000' + remote.key;
        const c2aNow = Date.now();
        let slots = rawSlots;
        const preferredIndex = rawSlots.findIndex((slot) => {
            if ((c2aCooldown.get(c2aCooldownKey(slot.accountId)) ?? 0) > c2aNow)
                return false;
            const cached = getDoubaoConversation(doubaoConversationKeyOf(slot.accountId, logicalSessionKey));
            return cached !== undefined
                && cached.modelKey === remote.key
                && typeof cached.conversationId === 'string'
                && cached.conversationId.length > 0;
        });
        if (preferredIndex > 0) {
            slots = [rawSlots[preferredIndex], ...rawSlots.slice(0, preferredIndex), ...rawSlots.slice(preferredIndex + 1)];
        } else if (preferredIndex < 0 && rawSlots.length > 1) {
            const start = (this.doubaoAccountCursor ?? 0) % rawSlots.length;
            this.doubaoAccountCursor = (start + 1) % rawSlots.length;
            slots = [...rawSlots.slice(start), ...rawSlots.slice(0, start)];
        }
        const c2aHealthySlots = slots.filter((slot) => (c2aCooldown.get(c2aCooldownKey(slot.accountId)) ?? 0) <= c2aNow);
        if (c2aHealthySlots.length === 0) {
            throw new LlmError('豆包：所有可用账号均在限流中（冷却中，稍后自动恢复，无需重新登录）', 'RATE_LIMIT');
        }
        slots = c2aHealthySlots;`,
)

// ⑤ 缓存键用逻辑会话键（不再退化成 accountId+'-' 单槽）。
replaceOnce(
  "conversation key",
  `            const conversationKey = doubaoConversationKeyOf(slot.accountId, options.sessionId);`,
  `            const conversationKey = doubaoConversationKeyOf(slot.accountId, logicalSessionKey);`,
)

// ⑥ cachedSession 带上前次发送的消息指纹。
replaceOnce(
  "cachedSession fields",
  `                : {
                    conversationId: cachedConversation.conversationId,
                    sentMessageCount: cachedConversation.sentUserCount,
                    ...(cachedConversation.toolContractSignature === undefined
                        ? {}
                        : { toolContractSignature: cachedConversation.toolContractSignature }),
                };`,
  `                : {
                    conversationId: cachedConversation.conversationId,
                    sentMessageCount: cachedConversation.sentUserCount,
                    ...(Array.isArray(cachedConversation.messageFingerprints)
                        ? { messageFingerprints: cachedConversation.messageFingerprints }
                        : {}),
                    ...(cachedConversation.toolContractSignature === undefined
                        ? {}
                        : { toolContractSignature: cachedConversation.toolContractSignature }),
                };`,
)

// ⑥b 失败冷却：HTTP 非 2xx / 网络读取失败 / 上游流错误（非会话失效）时，把当前
// 账号+模型冷却 5 分钟；同轮仍会按既有逻辑继续尝试后续账号（HTTP/网络失败路径）。
replaceOnce(
  "HTTP failure cooldown",
  `                    lastError = new LlmError(\`豆包：上游返回 HTTP \${response.status}\${suffix}\`, code, { status: response.status });
                    continue;`,
  `                    lastError = new LlmError(\`豆包：上游返回 HTTP \${response.status}\${suffix}\`, code, { status: response.status });
                    // \${MARK}：该账号+模型失败 ⇒ 冷却 5 分钟，后续新会话先避开它。
                    c2aCooldown.set(c2aCooldownKey(slot.accountId), Date.now() + DOUBAO_ACCOUNT_FALLBACK_COOLDOWN_MS);
                    continue;`,
)
replaceOnce(
  "read failure cooldown",
  `                lastError = new LlmError('豆包：读取上游对话响应失败', 'SERVER');
                continue;`,
  `                lastError = new LlmError('豆包：读取上游对话响应失败', 'SERVER');
                // \${MARK}：网络/读取失败同样冷却该账号+模型，避免轮询反复撞同一账号。
                c2aCooldown.set(c2aCooldownKey(slot.accountId), Date.now() + DOUBAO_ACCOUNT_FALLBACK_COOLDOWN_MS);
                continue;`,
)
replaceOnce(
  "stream error cooldown",
  `                    if (streamError.code === DOUBAO_CONVERSATION_GONE_CODE) {
                        deleteDoubaoConversation(conversationKey);
                        throw new LlmError(\`豆包：会话已失效（上游 \${streamError.code}\${detail}），已自动新建会话，请重试一次\`, 'INVALID_REQUEST');
                    }
                    throw new LlmError(\`豆包：上游错误 \${streamError.code}\${detail}\`, 'SERVER');`,
  `                    if (streamError.code === DOUBAO_CONVERSATION_GONE_CODE) {
                        deleteDoubaoConversation(conversationKey);
                        throw new LlmError(\`豆包：会话已失效（上游 \${streamError.code}\${detail}），已自动新建会话，请重试一次\`, 'INVALID_REQUEST');
                    }
                    // \${MARK}：上游限流/服务错误（如 710022002）⇒ 冷却该账号+模型 5 分钟；
                    // ACK 已到，不换号重发（避免同一消息落到两个账号变双会话），只影响后续新会话选号。
                    c2aCooldown.set(c2aCooldownKey(slot.accountId), Date.now() + DOUBAO_ACCOUNT_FALLBACK_COOLDOWN_MS);
                    throw new LlmError(\`豆包：上游错误 \${streamError.code}\${detail}\`, 'SERVER');`,
)

// ⑦ ACK 写缓存时带上本次发送的完整消息指纹；会话落到当前账号后清掉其它账号同键旧映射。
replaceOnce(
  "ACK cache write",
  `                        setDoubaoConversation(conversationKey, {
                            conversationId: ackConversationId,
                            modelKey: remote.key,
                            // 记「这一轮发出去时的消息条数」——下次从这里开始裁增量。
                            sentUserCount: nextSentMessageCount,
                            // 记下这轮实际生效的工具契约签名：下一轮一致就不再重发整段契约。
                            toolContractSignature,
                        });`,
  `                        setDoubaoConversation(conversationKey, {
                            conversationId: ackConversationId,
                            modelKey: remote.key,
                            // 记「这一轮发出去时的消息条数」——下次从这里开始裁增量。
                            sentUserCount: nextSentMessageCount,
                            // ${MARK}：记录本次全量消息的逐条指纹，下轮先校验前缀再复用。
                            messageFingerprints: turn.messageFingerprints,
                            // 记下这轮实际生效的工具契约签名：下一轮一致就不再重发整段契约。
                            toolContractSignature,
                        });
                        // ${MARK}：本轮成功 ⇒ 清掉该账号+模型的失败冷却。
                        c2aCooldown.delete(c2aCooldownKey(slot.accountId));
                        // ${MARK}：故障转移后会话已迁到当前账号，清掉其它账号的同键旧映射，
                        // 否则下一轮会按 slots 顺序又粘回已经失效的旧账号。
                        for (const otherSlot of slots) {
                            if (otherSlot.accountId !== slot.accountId)
                                deleteDoubaoConversation(doubaoConversationKeyOf(otherSlot.accountId, logicalSessionKey));
                        }`,
)

fs.writeFileSync(file, s)
if (!fs.readFileSync(file, "utf8").includes(MARK)) {
  console.error("[patch-doubao-session-reuse] 写入校验失败")
  process.exit(1)
}
console.log("[patch-doubao-session-reuse] patched:", file)