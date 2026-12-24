// 逐渠道体检：余额 -> 签到(claimAll) -> model.list -> /v1/chat/completions(指定模型) 并核对返回的 model
// 只读调试：不改任何配置、不重启容器。用法： node channel_audit.mjs [--claim] [--chat] [--model=provider=model] [provider ...]
//   --claim 才调用 credits.claimAll（默认只做只读的 balances/model.list/chat）
//   --chat  通过 /v1 网关发一条真实对话（需要 CODEARTS_GATEWAY_KEY）
//
// 环境变量：
//   CODEARTS_URL          默认 http://127.0.0.1:18720
//   CODEARTS_ADMIN_KEY    管理密钥（必填）
//   CODEARTS_GATEWAY_KEY  网关 Key（仅 --chat 需要）
//   AUDIT_OUT             结果 JSON 输出路径（默认系统临时目录下 channel_audit_result.json）
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ADMIN = process.env.CODEARTS_ADMIN_KEY || '';
const KEY = process.env.CODEARTS_GATEWAY_KEY || '';
const BASE = (process.env.CODEARTS_URL || 'http://127.0.0.1:18720').replace(/\/$/, '');
if (!ADMIN) {
  console.error('缺少环境变量 CODEARTS_ADMIN_KEY（codearts2api 的管理密钥）');
  process.exit(2);
}
if (process.argv.includes('--chat') && !KEY) {
  console.error('--chat 需要环境变量 CODEARTS_GATEWAY_KEY');
  process.exit(2);
}

async function rpc(method, payload) {
  const r = await fetch(BASE + '/api/jet-hub', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + ADMIN },
    body: JSON.stringify({ type: 'client-request', rpcId: 'x' + Math.random().toString(36).slice(2), method: 'jet-hub', payload: { method, payload: payload || {} } }),
  });
  return r.json();
}

const args = process.argv.slice(2);
const flags = new Set(args.filter((a) => a.startsWith('--')));
let providers = args.filter((a) => !a.startsWith('--'));
if (providers.length === 0) {
  providers = ['doubao', 'baizhi', 'monkeycode', 'qurwork', 'magicrew', 'raccoon', 'trae', 'buddy', 'workbuddy', 'opencode'];
}

// 每个渠道指定要测的模型（优先已启用、便宜、非 dead）；可用 --model=provider=model 覆盖
const overrides = {};
for (const a of args) {
  if (a.startsWith('--model=')) {
    const [p, ...rest] = a.slice(8).split('=');
    overrides[p] = rest.join('=');
  }
}

const out = { generatedAt: new Date().toISOString(), providers: {} };

function mkLine(s) { process.stdout.write(s + '\n'); }

for (const p of providers) {
  const rec = { provider: p };
  // 1) balances
  try {
    const b = await rpc('credits.balances', { provider: p });
    rec.balances = b?.result?.value?.accounts?.map((a) => ({ accountId: a.accountId, nickname: a.nickname, total: a.balance?.total ?? null, error: a.error ?? null })) ?? null;
    if (!b?.result?.ok) rec.balancesErr = JSON.stringify(b?.result?.error ?? b).slice(0, 200);
  } catch (e) { rec.balancesErr = String(e); }

  // 2) model.list
  let models = [];
  try {
    const ml = await rpc('model.list', { provider: p });
    const v = ml?.result?.value;
    models = v?.models ?? [];
    rec.modelsTotal = models.length;
    rec.modelsUsable = models.filter((m) => !m.disabled && !m.dead).map((m) => m.id);
  } catch (e) { rec.modelsErr = String(e); }

  // 3) 选模型
  let pick = overrides[p];
  if (!pick && rec.modelsUsable && rec.modelsUsable.length) {
    const cands = rec.modelsUsable;
    pick = cands.find((id) => /flash|mini|lite|free|basic/i.test(id)) ?? cands[0];
  }
  if (!pick && models.length) pick = models.find((m) => !m.dead)?.id ?? models[0]?.id;
  rec.pick = pick ?? null;

  // 4) 签到
  if (flags.has('--claim')) {
    try {
      const c = await rpc('credits.claimAll', { provider: p });
      const v = c?.result?.value;
      rec.claim = v ? { summary: v.summary, results: (v.results ?? []).map((r) => ({ accountId: r.accountId, kind: r.outcome?.kind, credit: r.outcome?.credit, message: (r.outcome?.message ?? '').slice(0, 160) })) } : (c?.result?.error ?? c);
    } catch (e) { rec.claimErr = String(e); }
  }

  // 5) 对话（网关，指定模型）
  if (flags.has('--chat') && pick) {
    const model = p + '/' + pick;
    const t0 = Date.now();
    try {
      const r = await fetch(BASE + '/v1/chat/completions', {
        method: 'POST',
        headers: { authorization: 'Bearer ' + KEY, 'content-type': 'application/json' },
        body: JSON.stringify({ model, messages: [{ role: 'user', content: '只回复两个字：可用' }], max_tokens: 200, stream: false }),
        signal: AbortSignal.timeout(120000),
      });
      const text = await r.text();
      let j = null; try { j = JSON.parse(text); } catch {}
      rec.chat = {
        requestedModel: model,
        status: r.status,
        ms: Date.now() - t0,
        returnedModel: j?.model ?? null,
        modelMatch: j?.model === model,
        content: j?.choices?.[0]?.message?.content?.slice(0, 80) ?? null,
        usage: j?.usage ?? null,
        err: r.status !== 200 ? text.slice(0, 300) : (j?.error ? JSON.stringify(j.error).slice(0, 200) : null),
      };
    } catch (e) { rec.chat = { requestedModel: model, status: 0, err: String(e).slice(0, 200) }; }
  }

  out.providers[p] = rec;
  mkLine('=== ' + p);
  mkLine('  balances: ' + JSON.stringify(rec.balances ?? rec.balancesErr));
  mkLine('  models: total=' + (rec.modelsTotal ?? 0) + ' usable=[' + (rec.modelsUsable ?? []).join(', ') + ']' + (rec.modelsErr ? ' ERR=' + rec.modelsErr : ''));
  if (rec.claim) mkLine('  claim: ' + JSON.stringify(rec.claim).slice(0, 600));
  if (rec.chat) mkLine('  chat: ' + JSON.stringify(rec.chat).slice(0, 500));
}

const f = process.env.AUDIT_OUT || path.join(os.tmpdir(), 'channel_audit_result.json');
fs.writeFileSync(f, JSON.stringify(out, null, 2));
mkLine('\nsaved ' + f);