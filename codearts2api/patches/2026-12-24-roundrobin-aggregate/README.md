# 2026-12-24 第二轮二次开发：调用均衡（渠道内账号轮询 + 直连模型自动临期聚合）

## 背景

多渠道账号池部署后常见两个「偏斜」问题：

| 现象 | 根因 |
| --- | --- |
| 调用方全天流量都写死 `workbuddy/deepseek-v4.1-flash`、`buddy/deepseek-v4.1-flash` 这类**直连「渠道/模型」ID** | 前缀把请求锁死在一个渠道；聚合的「临期优先」只对 `aggregate/<规范模型>` 生效 ⇒ 跨渠道自动调整根本走不到，一个渠道的积分被用光，别家的临期积分作废 |
| 渠道内用量偏斜（如 raccoon 或 opencode 只消耗手动序第一个号） | 走 `credential-resolver.js` ③ 池路径的渠道在 `rotationStartId=undefined` 时恒取候选第一个 ⇒ 渠道内不轮换（buddy 系由 `BuddyBalanceSelector` 按档位轮转；opencode 自带身份轮换） |
| `doubao / monkeycode / monkeycodeintl / qurwork / baizhi` 同样恒用第一个账号（本补丁未覆盖，由 2026-12-25 补丁补齐） | 它们不走 `credential-resolver` 池的 `AccountPool.getAvailableAccount`：`slots` 回调按池序返回，适配器按数组顺序尝试；`doubao` 为有状态会话协议（会话粘性 + 账号轮转）⇒ 见 [`2026-12-25-session-reuse-slots`](../2026-12-25-session-reuse-slots/README.md) |

`aggregate/<规范模型>` 本身工作正常：单发落到最早到期渠道；4 并发分别落到
workbuddy / buddy / raccoon / doubao（全部 200）—— 「在途最少 → 到期最早 → 权重 → 健康分 → 倍率」
排序在并发流量下自动分散，顺序流量则严格先烧最快到期的积分。

## 本补丁做什么

### ① `patch_pool_roundrobin.mjs` —— 渠道内账号轮询（默认生效，无需开关）

- `account-pool.js`：`getAvailableAccount(provider, modelId, excludeAccountIds, rotationStartId, c2aRoundRobin = false)`
  - `c2aRoundRobin === true` 且 `rotationStartId === undefined` 且候选 > 1 时，按「**最久未用优先（LRU）**」重排候选：
    `__c2aPoolRoundRobinAt: Map<accountId, seq>`，选中的候选**同步占位**（先记账再 `await resolveFirstCredential`），
    并发请求也会各自落到不同账号；凭据损坏时 `resolveFirstCredential` 顺位下探。
  - 任何异常回落上游手动序。
- `credential-resolver.js`：仅当 `sessionId === undefined`（本机 OpenAI 网关/一次性请求，没有 DSH 会话）、
  `poolRotationStart === undefined`、且 `strictManualOrder(provider) !== true` 时传 `c2aRoundRobin = true`。
  - DSH 会话路径（有 `sessionId`）、显式「轮换起点」、用户开了「严格手动顺序」的渠道：**原语义不变**。
  - `zcode` / `trae` 走 `session-balance`（会话亲和 + 溢出均衡）的路径不受影响。

### ② `patch_direct_aggregate.mjs` —— 直连模型自动并入临期聚合（**opt-in**：`C2A_AUTO_ROUTE_DIRECT_MODELS=1`）

- `openai-gateway/server.js`：`resolveRoute()` 里，对带前缀的直连 ID 调 `options.autoRouteModelId(provider, model, signal)`；
  返回规范模型 id 时把本次 `body.model` 改写为 `aggregate/<规范模型>`（日志：`直连模型 X → 临期聚合路由 Y`）。
- `openai-gateway/index.js`：`mountOpenAiGateway(ctx, pool, extra)` 透传可选的 `autoRouteModelId`。
- `index.js` 装配处：查 `aggregateAdapter.describeCatalog(false)`（60s 缓存、零余额探测），
  仅当该「渠道+模型」所属规范模型组有 **≥2 个 `state==='allowed'` 且 `expiryWired===true` 的不同渠道候选** 时改写；
  未命中 / 只有一家 / 任何异常 → 返回 `undefined`，保持原样直连（fail-open）。
- env 未开（默认）时完全不生效 = 上游原行为。

以 `deepseek-v4-1-flash` 为例：`workbuddy/deepseek-v4.1-flash`、`buddy/deepseek-v4.1-flash`、
`doubao/person-deepseek-v4-1-flash-261017`、`raccoon/sn-deepseek-v4-1-flash-1017` 等 7 个直连 ID
都会被归一到 `aggregate/deepseek-v4-1-flash`，由聚合路由按到期先后选渠道（顺序请求优先最早到期的渠道，并发自动分散）。
`deepseek-v4-1-flash-sg`（仅 workbuddy 一家）不会被改写。

## 风险与边界

- 调用方不感知：请求体/响应体格式不变；响应里的 `model` 字段会显示 `aggregate/<规范模型>`；
  `caller-usage` 按请求原模型名记录（`upstream` 仍是 `dsh/<原请求ID>`，与改写前一致），
  实际承接渠道记在 `token-ledger` 的 provider 维度（可审计）。
- 元数据：聚合模型声明的上下文长度 / reasoning 档位可能比直连模型更宽（覆盖范围更大）。
- 回滚：去掉环境变量 `C2A_AUTO_ROUTE_DIRECT_MODELS`（或设 `0`）重启容器即可关闭②；
  ① 无开关，回滚需换回旧镜像（升级前保留旧容器 / 旧镜像即可秒切）。
- 未登录或额度受限的渠道若仍在聚合候选里，聚合路由的候选失败冷却（`c2aCandidateCooldown`）
  会把它们沉底，不影响整体可用性。

## 应用方式

补丁脚本自带「每处替换必须恰好命中 1 次」的断言（已打过的文件会跳过），就地改写容器内文件：

```bash
HUB=$(docker exec codearts2api sh -c 'ls -d /app/node_modules/.pnpm/dsh-providers-hub@*/node_modules/dsh-providers-hub/lib | head -1')

# 先备份
docker exec codearts2api sh -c "cp $HUB/account-pool.js $HUB/account-pool.js.bak-roundrobin && \
  cp $HUB/credential-resolver.js $HUB/credential-resolver.js.bak-roundrobin && \
  cp $HUB/openai-gateway/server.js $HUB/openai-gateway/server.js.bak-roundrobin && \
  cp $HUB/openai-gateway/index.js $HUB/openai-gateway/index.js.bak-roundrobin && \
  cp $HUB/index.js $HUB/index.js.bak-roundrobin"

# 拷出 → 打补丁 → 拷回
mkdir -p /tmp/c2a-patch && cd /tmp/c2a-patch
docker cp codearts2api:$HUB/account-pool.js codearts2api:$HUB/credential-resolver.js .
docker cp codearts2api:$HUB/openai-gateway/server.js ./gateway-server.js
docker cp codearts2api:$HUB/openai-gateway/index.js ./gateway-index.js
docker cp codearts2api:$HUB/index.js ./index.js

node codearts2api/patches/2026-12-24-roundrobin-aggregate/patch_pool_roundrobin.mjs account-pool.js credential-resolver.js
node codearts2api/patches/2026-12-24-roundrobin-aggregate/patch_direct_aggregate.mjs gateway-server.js gateway-index.js index.js

docker cp account-pool.js codearts2api:$HUB/account-pool.js
docker cp credential-resolver.js codearts2api:$HUB/credential-resolver.js
docker cp gateway-server.js codearts2api:$HUB/openai-gateway/server.js
docker cp gateway-index.js codearts2api:$HUB/openai-gateway/index.js
docker cp index.js codearts2api:$HUB/index.js

# 启动容器时带上开关（只开②；不设 = 原行为）
docker run -d --name codearts2api ... -e C2A_AUTO_ROUTE_DIRECT_MODELS=1 ...
```

> 也可以在自建 Dockerfile 里 `RUN` 两个脚本并 `grep -q` 校验标记串（`c2a-pool-roundrobin-patch` / `c2a-direct-aggregate-patch`），
> 这样重建镜像自动生效。
> ⚠️ 上游 `dsh-providers-hub` 版本升级后这些补丁不会自动带上：需按新文件重新适配脚本（脚本断言会明确报错，不会打出半截补丁）。

## 验证方法

```bash
# 1) 渠道内轮询：同一模型连续 N 次，观察 token-ledger 各账号 requests 是否均匀增长
node scripts/gw_chat_test.mjs raccoon/sn-deepseek-v4-1-flash-1214   # 换成你环境里可用的模型

# 2) 直连改写：日志应出现「直连模型 X → 临期聚合路由 aggregate/Y」，响应 model 为 aggregate/...
docker logs --tail 50 codearts2api | grep 临期聚合

# 3) 并发分散：同一模型同时发 4 个请求，token-ledger 应落到不同 provider
```

## 构建/验证记录（本次上线）

- 新镜像在 `pnpm run build` 之前用 RUN 块调用两个脚本并 `grep -q` 校验补丁标记；
- 沙箱用同一份数据卷拷贝验证：raccoon 4 次 → 两号 +2/+2；workbuddy 单候选模型 4 次 → 两号 +2/+2；
  直连 `workbuddy/buddy` 均 200 且改写为 `aggregate/deepseek-v4-1-flash`；
- 现网 4 并发 `workbuddy/deepseek-v4.1-flash` → doubao / buddy / raccoon / workbuddy 各 1 次，全部 200。