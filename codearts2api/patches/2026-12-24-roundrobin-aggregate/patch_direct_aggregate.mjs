// 2026-12-24 二次开发补丁：直连「渠道/模型」自动并入「临期聚合」跨渠道调度（opt-in）。
//   现状：调用方固定用 `workbuddy/deepseek-v4.1-flash`、`buddy/deepseek-v4.1-flash`
//   这类带渠道前缀的 ID ⇒ 模型前缀把请求锁死在单一渠道，聚合路由（aggregate/* 的
//   「临期优先 + 自动调整渠道」）完全用不上，单个渠道积分被薅光、别的渠道临期积分作废。
//   补丁（env C2A_AUTO_ROUTE_DIRECT_MODELS=1 才生效；默认关 = 上游原行为）：
//     · openai-gateway/server.js：resolveRoute 里对直连 ID 调 options.autoRouteModelId；
//       命中则把本次请求改写为 aggregate/<规范模型>，走聚合适配器的临期路由
//       （在途最少 → 到期最早 → 权重 → 健康分 → 倍率 …）。
//     · openai-gateway/index.js：mountOpenAiGateway(ctx, pool, extra) 透传 autoRouteModelId。
//     · index.js：装配处提供 autoRouteModelId —— 查聚合目录（describeCatalog，60s 缓存），
//       仅当该「渠道+模型」所属规范模型组有 ≥2 个「state=allowed 且接入临期折算」的
//       不同渠道候选时才改写；未命中 / 只此一家 / 任何异常一律保持直连（fail-open）。
// 用法（就地改写）：node patch_direct_aggregate.mjs <openai-gateway/server.js> <openai-gateway/index.js> <index.js>
import fs from 'node:fs';

const [, , serverFile, gwIndexFile, mainIndexFile] = process.argv;
if (!serverFile || !gwIndexFile || !mainIndexFile) {
  console.error('用法: node patch_direct_aggregate.mjs <openai-gateway/server.js> <openai-gateway/index.js> <index.js>');
  process.exit(2);
}

function patch(file, pairs) {
  let s = fs.readFileSync(file, 'utf8');
  if (s.includes('c2a-direct-aggregate-patch')) {
    console.log('already patched:', file);
    return;
  }
  for (const [label, oldStr, newStr] of pairs) {
    const n = s.split(oldStr).length - 1;
    if (n !== 1) throw new Error(`[${label}] 期望匹配 1 次，实际 ${n} 次（${file}）`);
    s = s.replace(oldStr, () => newStr);
    console.log('ok:', label);
  }
  fs.writeFileSync(file, s, 'utf8');
}

// ── ① openai-gateway/server.js ──
patch(serverFile, [[
  'server.resolveRoute',
  `            body.model = id;
        }
        return parseModelRoute(body.model);
    };`,
  `            body.model = id;
            // ★ c2a-direct-aggregate-patch（2026-12-24）：直连「渠道/模型」自动改走临期聚合路由。
            //   仅当宿主注入 options.autoRouteModelId（且宿主判定 env 开启）才生效；
            //   任何失败/未命中保持原样直连（多一层 try/catch，绝不影响既有调用）。
            if (typeof options.autoRouteModelId === 'function') {
                const __c2aSlash = id.indexOf('/');
                const __c2aProvider = __c2aSlash > 0 ? id.slice(0, __c2aSlash) : '';
                if (__c2aProvider !== '' && __c2aProvider !== 'aggregate') {
                    try {
                        const __c2aTarget = await options.autoRouteModelId(__c2aProvider, id.slice(__c2aSlash + 1), signal);
                        if (typeof __c2aTarget === 'string' && __c2aTarget.length > 0) {
                            const __c2aNext = \`aggregate/\${__c2aTarget}\`;
                            if (__c2aNext !== id) {
                                logger.info(\`[openai-gateway] 直连模型 \${id} → 临期聚合路由 \${__c2aNext}\`);
                                body.model = __c2aNext;
                            }
                        }
                    }
                    catch (error) {
                        logger.warn(\`[openai-gateway] 直连模型改聚合路由失败（按原样直连）：\${error instanceof Error ? error.message : String(error)}\`);
                    }
                }
            }
        }
        return parseModelRoute(body.model);
    };`,
]]);

// ── ② openai-gateway/index.js ──
patch(gwIndexFile, [
  [
    'gwIndex.signature',
    `export function mountOpenAiGateway(ctx, pool) {`,
    `export function mountOpenAiGateway(ctx, pool, extra) {`,
  ],
  [
    'gwIndex.options',
    `                    allowLan: gatewayDesiredAllowLan(),
                });`,
    `                    allowLan: gatewayDesiredAllowLan(),
                    // ★ c2a-direct-aggregate-patch：宿主可选注入「直连模型 → 规范模型」映射
                    //   （缺省 undefined = 上游原行为，直连 ID 不跨渠道）。
                    ...(typeof extra?.autoRouteModelId === 'function' ? { autoRouteModelId: extra.autoRouteModelId } : {}),
                });`,
  ],
]);

// ── ③ index.js（装配） ──
patch(mainIndexFile, [[
  'index.mountOpenAiGateway',
  `    mountOpenAiGateway(ctx, pool);`,
  `    // ★ c2a-direct-aggregate-patch（2026-12-24）：直连模型自动按「临期聚合」跨渠道调度。
    //   开启 env C2A_AUTO_ROUTE_DIRECT_MODELS=1 后：调用方写死的 workbuddy/xxx、buddy/xxx
    //   等直连 ID，若属于某个「≥2 个开放且接入临期折算的渠道」的聚合规范模型，就改写为
    //   aggregate/<规范模型>，由聚合路由按「在途最少 → 积分到期最早 → 权重 → 健康分 …」
    //   在渠道间自动调度（券到期越早越先用，并发自动分散）；只此一家 / 未命中 / 任何异常
    //   一律原样直连（fail-open）。env 未开 = 上游原行为。
    const c2aAutoRouteDirect = /^(1|true|yes|on)$/i.test(String(process.env.C2A_AUTO_ROUTE_DIRECT_MODELS ?? ''));
    const c2aAutoRouteModelId = async (providerId, modelId, signal) => {
        if (!c2aAutoRouteDirect)
            return undefined;
        try {
            const catalog = await aggregateAdapter.describeCatalog(false, signal);
            const hit = catalog?.models?.find((m) => (m.candidates || []).some((c) => c.provider === providerId && c.realId === modelId));
            if (!hit)
                return undefined;
            const eligible = (hit.candidates || []).filter((c) => c.state === 'allowed' && c.expiryWired === true);
            const providerSet = new Set(eligible.map((c) => c.provider));
            return eligible.length >= 2 && providerSet.size >= 2 ? hit.canonicalId : undefined;
        }
        catch {
            return undefined;
        }
    };
    mountOpenAiGateway(ctx, pool, { autoRouteModelId: c2aAutoRouteModelId });`,
]]);

console.log('patch_direct_aggregate done');