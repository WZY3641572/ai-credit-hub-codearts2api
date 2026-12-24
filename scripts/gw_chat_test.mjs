#!/usr/bin/env node
// 通过 codearts2api 的 OpenAI 兼容网关（/v1/chat/completions）测试指定模型是否真实可用。
//
// 用法：
//   CODEARTS_GATEWAY_KEY=<gateway-key> node gw_chat_test.mjs provider/model [provider/model ...]
//   例：node gw_chat_test.mjs doubao/doubao-seed-1-6-flash baizhi/deepseek-v4-flash
//
// 环境变量：
//   CODEARTS_URL          codearts2api 地址，默认 http://127.0.0.1:18720
//   CODEARTS_GATEWAY_KEY  网关 Key（面板「网关/密钥」页获取），必填
const KEY = process.env.CODEARTS_GATEWAY_KEY || '';
const BASE = (process.env.CODEARTS_URL || 'http://127.0.0.1:18720').replace(/\/$/, '');
if (!KEY) {
  console.error('缺少环境变量 CODEARTS_GATEWAY_KEY');
  process.exit(2);
}

const tests = process.argv.slice(2);
if (tests.length === 0) {
  console.error('用法: node gw_chat_test.mjs provider/model [...]');
  process.exit(2);
}
for (const t of tests) {
  const t0 = Date.now();
  try {
    const r = await fetch(BASE + '/v1/chat/completions', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + KEY, 'content-type': 'application/json' },
      body: JSON.stringify({ model: t, messages: [{ role: 'user', content: '只回复两个字：可用' }], max_tokens: 200, stream: false }),
      signal: AbortSignal.timeout(90000),
    });
    const text = await r.text();
    let msg = '';
    try { const j = JSON.parse(text); msg = j?.choices?.[0]?.message?.content ?? JSON.stringify(j).slice(0, 200); } catch { msg = text.slice(0, 200); }
    console.log(`${t} -> HTTP ${r.status} in ${((Date.now() - t0) / 1000).toFixed(1)}s :: ${String(msg).replace(/\s+/g, ' ').slice(0, 120)}`);
  } catch (e) {
    console.log(`${t} -> ERROR ${String(e).slice(0, 150)}`);
  }
}