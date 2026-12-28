# 2026-12-28 补丁：聚合路由 429/403 冷却、指数退避与全冷却快速失败

解决长任务（如多轮工具调用的自主 Agent）中聚合路由频繁撞上游 `429` / `403`、把时间预算浪费在重复失败和重试上的问题。

## 背景与根因

- 聚合路由对候选渠道失败有冷却机制，但旧实现存在三个问题：
  1. **错误分类漏判**：豆包 `710022002`（「当前服务访问频繁」）被归为 `other` 只冷却 30 秒；trae 的 `status=403` / `code=AUTH` / `access_rejected [U002]` 未命中 `HTTP 403` 正则，同样只冷却 30 秒。
  2. **指数退避失效**：`hits = prev.until > now ? prev.hits + 1 : 1` 在冷却到期后必为 1，下一次失败又从首档重来，`rate` 永远 60s、`other` 永远 30s，冷却无法拉长。
  3. **未利用服务端 `Retry-After`**：上游已给出 `providerRetryAfterMs` 时仍按固定冷却窗口重试。
  4. **豆包全账号冷却仍兜底重试**：豆包适配器在全部账号都处于失败冷却时仍按原顺序请求上游，失败后又续期冷却，会被聚合层每 30~60 秒重新触发，形成自我维持的限流循环。

## ① `patch_aggregate_resilience.mjs`（聚合适配器）

目标文件：`.../dsh-providers-hub/lib/aggregate-adapter.js`

- **错误分类**：
  - `auth` 正则补 `status=403`、`code=AUTH`、`access_rejected`、`[U002]` → 冷却 2 小时；
  - `rate` 正则补 `710022002`、`710022004`、`rate limited`、`访问频繁`、`服务繁忙`、`请求频繁` → 60s 起指数退避，封顶 5 分钟；
  - 保留「无需重新登录」先剔除、`rate` 优先于 `quota` 的既有判定。
- **指数退避**：以 30 分钟失败记忆窗口 `lastFailAt` 累加 `hits`，冷却到期后再次失败仍继续升档（60s → 120s → 240s → 300s）；只有该候选成功完成请求才清空计数。
- **Retry-After 下限**：若错误带正有限数 `providerRetryAfterMs`，冷却时间取 `max(当前档位, min(Retry-After, 30 分钟))`，只抬高不缩短。
- **日志**：每次失败打印错误类型、连续次数和冷却秒数，例如 `doubao（...）失败（rate，连续第 2 次），候选冷却 120s`。
- **不改动**：临期积分优先排序、渠道内账号轮询、候选排序因子、候选尝试上限（`c2aAggregateMaxAttempts = 3`）。

## ② 豆包补丁同步更新（`patch_doubao_session_reuse.mjs`）

文件位于 [`../2026-12-25-session-reuse-slots/patch_doubao_session_reuse.mjs`](../2026-12-25-session-reuse-slots/patch_doubao_session_reuse.mjs)，本次（2026-12-28）在原会话复用补丁上追加：

- 新会话选号时只保留冷却未到期的健康槽位；
- 全部账号都在冷却时直接抛 `LlmError('豆包：所有可用账号均在限流中（冷却中，稍后自动恢复，无需重新登录）', 'RATE_LIMIT')`，不向上游发请求、不续期冷却，由聚合层快速切换下一候选并累计退避。

## 应用

在 `pnpm prune --prod` 之前，先执行更新版豆包会话补丁，再执行聚合容错补丁：

```dockerfile
COPY docker/patch-doubao-session-reuse.mjs docker/patch-aggregate-resilience.mjs /tmp/
RUN HUB=$(ls -d /app/node_modules/.pnpm/dsh-providers-hub@*/node_modules/dsh-providers-hub/lib | head -1) \
 && node /tmp/patch-doubao-session-reuse.mjs "$HUB/doubao-adapter.js" \
 && node /tmp/patch-aggregate-resilience.mjs "$HUB/aggregate-adapter.js" \
 && grep -q "c2a-doubao-session-reuse" "$HUB/doubao-adapter.js" \
 && grep -q "c2a-aggregate-resilience-patch" "$HUB/aggregate-adapter.js"
```

两个脚本都幂等：已存在对应标记串时跳过；锚点匹配不到或重复命中会直接报错退出，不会写入半截补丁。若镜像里已经打过旧版豆包补丁，应重新构建镜像（或在干净的上游文件上打补丁），因为脚本看到旧标记串会直接跳过。

## 验证

- 单元测试：`710022002` / `710022004` / `HTTP 429` → `rate`；trae `status=403` / `code=AUTH` / `access_rejected [U002]` → `auth`；连续失败 60s → 120s → 240s → 300s → 300s；成功后计数清零；`providerRetryAfterMs=600000` 时冷却 600s，且 3600s 被封顶为 1800s。
- 沙箱真实调用（聚合候选为豆包）：第 1 次失败记 `rate` 冷却 60s；60 秒后再次命中失败记连续第 2 次、冷却 120s；120 秒后全账号冷却在约 2.8 秒内快速失败为 `RATE_LIMIT`，记连续第 3 次、冷却 240s；冷却窗口内的请求直接跳过豆包，HTTP 200 返回。
- 现网切换后：`/healthz` 200、`/v1/models` 200、真实 `workbuddy/deepseek-v4.1-flash` 请求自动改写为 `aggregate/deepseek-v4-1-flash` 并 1.3 秒返回 200；登录态、账号池、验证码服务与其他补丁不受影响。

## 说明与边界

- 本补丁减少的是「反复撞限流/403 的无效重试与候选切换耗时」，让正常渠道更快接管请求；**不改变模型本身的推理与输出速度**。如果客户端单轮请求本身就输出上万 token，模型生成时间仍是主要耗时，应在客户端侧同时调整任务超时、并发或单轮输出预算。
- 未改动签到、临期优先、账号轮询、会话复用和验证码逻辑。

## 回滚

换回切换前的旧镜像 / 旧容器并启动即可（建议切换前保留旧容器并改名）。聚合补丁脚本幂等，不需要手动还原文件。