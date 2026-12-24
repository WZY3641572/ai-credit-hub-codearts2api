#!/usr/bin/env node
// codearts2api Jet Hub RPC 调试工具（只读/调试用）
//
// 用法：
//   CODEARTS_ADMIN_KEY=<admin-key> node rpc_call.mjs <method> ['<json payload>']
//   node rpc_call.mjs credits.balances '{"provider":"doubao"}'
//
// 环境变量：
//   CODEARTS_URL        codearts2api 地址，默认 http://127.0.0.1:18720
//   CODEARTS_ADMIN_KEY  管理密钥（容器内 /data/admin-key 或面板获取），必填
const ADMIN = process.env.CODEARTS_ADMIN_KEY || '';
const BASE = (process.env.CODEARTS_URL || 'http://127.0.0.1:18720').replace(/\/$/, '');
if (!ADMIN) {
  console.error('缺少环境变量 CODEARTS_ADMIN_KEY（codearts2api 的管理密钥，见 /data/admin-key）');
  process.exit(2);
}
const RPC = BASE + '/api/jet-hub';

async function rpc(method, payload) {
  const r = await fetch(RPC, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + ADMIN },
    body: JSON.stringify({ type: 'client-request', rpcId: 'x' + Math.random().toString(36).slice(2), method: 'jet-hub', payload: { method, payload: payload || {} } }),
  });
  const j = await r.json();
  return j;
}

const [method, ...rest] = process.argv.slice(2);
if (!method) {
  console.error('用法: node rpc_call.mjs <method> [<json payload>]');
  process.exit(2);
}
const payload = rest.length ? JSON.parse(rest.join(' ')) : {};
const j = await rpc(method, payload);
console.log(JSON.stringify(j).slice(0, 3000));