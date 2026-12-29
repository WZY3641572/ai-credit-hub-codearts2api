# 2026-12-29 豆包批量/自动签到逐账号补签

## 背景与问题

豆包工作签到兼容后，批量签到与每日自动签到仍有两处不符合预期：

1. **渠道级水位线无法区分同渠道内账号**：智能签到的「今日已签跳过」以渠道为单位；只要豆包有一个账号成功，整个豆包渠道就被记为今日已领，其它失败账号在第二次、第三次自动签到时不会补签。
2. **补签会重复打已成功账号**：第二次、第三次自动签到若重新全量调用，已成功账号会再次进入领取流程（豆包虽能快路径判已签，但仍会重复发起检查）。

> 注意：「停用账号」只代表不参与推理消耗，**不代表停止签到**；批量签到与自动签到必须包含停用账号（与上游全渠道语义一致）。本补丁不对 `enabled` 做任何过滤。

## 方案

补丁脚本：`patch_doubao_auto_checkin.mjs`（同时修改 `auto-checkin.js` 与 `jet-hub-rpc.js`，幂等，锚点不唯一会直接构建失败）。

- **批量签到包含停用账号**：`credits.claimAll` 保留上游 `pool.listAccounts(req.provider)` 全量账号（含停用账号），不按 `enabled` 过滤，全部渠道同一语义。
- **支持 `accountIds` 精确补签**：`credits.claimAll` 接受可选 `accountIds: string[]`，只对指定账号执行领取（其他渠道不传该字段时保持原行为）。
- **逐账号当日进度持久化**：`auto-checkin.json` 新增 `providerAccountProgress`（按渠道记录 `{ date, pending[] }`，带 schema 清洗与上限保护）；`pending` 为空表示该渠道今天所有账号都已成功（含停用账号）。
- **第一次全量，第二/三次只补未成功账号**：
  - 每日第一次（当天无进度记录）：调用全量 `credits.claimAll`（含停用账号），从返回的逐账号 `results` 计算哪些账号已成功（`claimed` / `already-claimed` 且 `coversToday !== false`），其余账号写入 `pending`；
  - 当天后续时段：`pending` 为空时直接显示「今日已领，无需补签」且不调用上游；`pending` 非空时只以 `{ accountIds: pending }` 调用 `credits.claimAll`，不再触碰当天已成功的账号；
  - 部分失败不会在本时段内反复退避重试（豆包每次失败都有浏览器代价），等待下一时段只补失败账号；全部成功后记录渠道水位线，第三次自动跳过；
  - 次日自动清理前一天的进度记录，重新全量签到。

## 集成点

`Dockerfile` 在智能签到补丁之后、`pnpm run build` 之前执行：

```dockerfile
RUN HUBLIB="$(ls -d node_modules/.pnpm/dsh-providers-hub@*/node_modules/dsh-providers-hub/lib | head -1)" \
  && node patches/2026-12-29-doubao-auto-checkin/patch_doubao_auto_checkin.mjs "$HUBLIB/auto-checkin.js" "$HUBLIB/jet-hub-rpc.js" \
  && grep -q 'c2a-doubao-account-retry' "$HUBLIB/auto-checkin.js" \
  && grep -q 'c2a-doubao-account-retry' "$HUBLIB/jet-hub-rpc.js" \
  && grep -q '批量签到包含停用账号' "$HUBLIB/jet-hub-rpc.js"
```

宿主 `createAutoCheckin` 的 `deps.claim` 同步改为透传第二个参数（`{ accountIds }`），使自动签到能把待补账号列表传给 `credits.claimAll`。

## 验证（2026-12-29，r16）

- **契约单测（Node）**：4 组场景全部通过——首轮一个成功一个失败时第二轮只传 `accountIds:["失败账号"]`、全部成功后第三轮不再调用；首轮全成功后续时段不调用；连续失败时第二/三轮都只重试失败账号；待补账号消失时自动清空 `pending`。
- **生产批量签到**：`credits.claimAll { provider:"doubao" }` 返回 3 个账号全部进入结果（2 个已领、1 个停用账号真实发起并被上游确认失败），不再过滤停用账号；带 `accountIds:["单个账号"]` 返回只包含该账号的 1 条结果。
- **生产自动签到**：r16 启动后 `auto-checkin.json` 已落盘 `providerAccountProgress` 字段；豆包渠道纳入自动签到 `providerSlots`，`/healthz=200`。