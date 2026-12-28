# 2026-12-25 补丁：豆包会话复用 + slots 型渠道账号轮询

> 2026-12-28 更新：`patch_doubao_session_reuse.mjs` 已同步全账号冷却快速失败版本（全部豆包账号在冷却时直接返回 `RATE_LIMIT`，不再兜底撞上游）；配套聚合层指数退避与错误分类补丁见 [`../2026-12-28-aggregate-resilience/README.md`](../2026-12-28-aggregate-resilience/README.md)。

解决两个多账号调用中的实际问题：

1. **有状态渠道（豆包）批量新建上游会话**：调试 / 健康探针 / 轮询请求每发一次「收到」就在豆包网页端新建一个会话，历史列表被灌满。
2. **`slots` 型渠道账号不轮换**：`monkeycode / monkeycodeintl / qurwork / baizhi` 有多个启用账号，但接线层按池顺序返回槽位，适配器恒先尝试第一个账号。

## ① `patch_doubao_session_reuse.mjs`（豆包适配器）

目标文件：`node_modules/.pnpm/dsh-providers-hub@*/node_modules/dsh-providers-hub/lib/doubao-adapter.js`

根因：上游在 `options.sessionId` 缺失时会话缓存键退化为 `accountId + '\0-'` 单槽，且只在 `sentMessageCount < allMessages.length`（消息变长）时才复用。重复探针每轮消息条数相同 ⇒ 每轮都 `need_create_conversation: true`；并发同探针还因队列键随机而不串行，各建一个会话。原复用只看条数不校验消息内容，也存在前缀变化后把不相关上下文塞进旧会话的隐患。

改动：

- 无显式 `sessionId` 时，用 `system + 第一条 user 文本` 的 sha256 生成**逻辑会话键**，只用于适配器内部缓存与串行队列，**不写回 `options.sessionId`**（因此不影响 `credential-resolver` 的轮询条件与 aggregate 的会话 pin 路由）。
- 缓存记录每条消息的指纹；复用前逐条校验前缀：条数相同（重复请求 / 重试）复用同一 `conversation_id`；条数增长只发增量；前缀不一致安全新建。
- 并发队列按逻辑会话键串行，同一探针并发时后到者命中前者刚写入的缓存，不再各建一个会话。
- 新会话按账号 cursor 轮换；已有会话优先粘住所属账号，账号不可用时故障转移并在 ACK 时清理其它账号的同键旧映射。
- 账号 + 模型失败冷却 5 分钟（`DOUBAO_ACCOUNT_FALLBACK_COOLDOWN_MS`）：HTTP 非 2xx、读取失败、上游流错误（会话失效错误码除外）都会进入冷却，冷却期内新会话优先换下一个账号；成功 ACK 清除冷却。防止一个被上游限流的账号在轮询中反复失败。

## ② `patch_slots_roundrobin.mjs`（slots 型渠道）

目标文件：`.../dsh-providers-hub/lib/index.js`

- 注入 `c2aRoundRobinSlots(providerId, slots)`：每次调用把「上次首个账号的下一个」排到最前，按当前可用槽动态定位（账号增删 / 禁用后自动对齐）。
- 覆盖 `monkeycode` / `monkeycodeintl` / `qurwork` / `baizhi`；单槽原样返回，不增删槽位，不改适配器的失败重试逻辑（首槽失败仍会继续尝试后面的账号）。

## 应用

脚本幂等（带标记串，已打过会跳过），所有锚点要求唯一命中，上游结构变化时直接报错退出，不会打出半截补丁。

```dockerfile
# 在 pnpm prune --prod 之前（构建阶段可访问完整 node_modules）
COPY docker/patch-doubao-session-reuse.mjs docker/patch-slots-roundrobin.mjs /tmp/
RUN HUB=$(ls -d /app/node_modules/.pnpm/dsh-providers-hub@*/node_modules/dsh-providers-hub/lib | head -1) \
 && node /tmp/patch-doubao-session-reuse.mjs "$HUB/doubao-adapter.js" \
 && node /tmp/patch-slots-roundrobin.mjs "$HUB/index.js" \
 && grep -q "c2a-doubao-session-reuse" "$HUB/doubao-adapter.js" \
 && grep -q "c2a-slots-roundrobin" "$HUB/index.js"
```

手动热补（不留镜像）：

```bash
HUB=$(docker exec codearts2api sh -c 'ls -d /app/node_modules/.pnpm/dsh-providers-hub@*/node_modules/dsh-providers-hub/lib | head -1')
docker cp "$HUB/doubao-adapter.js" ./doubao-adapter.js.bak
docker cp "$HUB/index.js" ./index.js.bak
docker cp patch_doubao_session_reuse.mjs codearts2api:/tmp/
docker cp patch_slots_roundrobin.mjs codearts2api:/tmp/
docker exec codearts2api node /tmp/patch_doubao_session_reuse.mjs "$HUB/doubao-adapter.js"
docker exec codearts2api node /tmp/patch_slots_roundrobin.mjs "$HUB/index.js"
docker restart codearts2api
```

## 验证

- 同一无 `sessionId` 探针连续 3 次：仅第 1 次 `need_create_conversation: true`，后两次复用同一 `conversation_id`。
- 新对话在不同豆包账号间轮转；显式 `sessionId` 前缀不一致时安全新建；增长走增量。
- 并发同探针只创建一个会话；一个账号上游返回限流错误时，5 分钟冷却期内不再反复命中该账号，另一个健康账号正常承接。
- `qurwork`、`baizhi` 两个启用账号各请求 1 次，`token-ledger` 分别落到不同账号；`monkeycode` 走同一段 slots 轮询代码。
- 其他无状态 API 渠道（minimax / magicrew / raccoon / zcode 等）不会产生可见会话列表；`opencode` 上游已自带身份槽位轮换；`buddy / workbuddy` 的 `X-Conversation-ID` 不是可见聊天列表。

## 回滚

恢复上述两个 `.bak` 文件后重启，或换回未打这两个补丁的旧镜像 / 旧容器。