#!/usr/bin/env node
// 统一验证码求解客户端 —— 封装「极验 v4 文字点选」常驻识别服务（默认 http://127.0.0.1:7799）。
//
//   识别服务可用任意自建的 geetest-captcha-solver 类服务（ONNX 识别模型 + 多角度旋转 OCR / 形状匹配投票），
//   只要实现下面三个接口即可（可用环境变量 CAPTCHA_SERVICE 指向实际地址）：
//   GET  /health                                 -> {status:'ok', model_loaded:true}
//   POST /solve2 {bg:<base64>, ques:[<base64>...]}-> 增强 OCR，type=word（推荐；返回 points + bg_chars + targets）
//   POST /solve  {bg, ques, type:'word'|'icon'|'phrase'} -> 形状匹配通用入口
//
// 用法：
//   node captcha_solver.mjs status
//   node captcha_solver.mjs solve <bg图片> --ques=<提示字1.png>,<提示字2.png>,... [--type=word] [--endpoint=solve]
//   node captcha_solver.mjs solve2 <bg图片> --ques=<...>        # 等价 --endpoint=solve2
//   node captcha_solver.mjs pipe                                # 从 stdin 读 JSON 透传给 /solve2（调试用）
//
// 说明：这是「极验 v4 文字点选」验证码的求解器。若某个签到平台用的是这种验证码
//       （背景大字图 + 3~4 张单字提示图），直接把两张图喂给它拿坐标再点即可。
//       ⚠️ 百智云（baizhi）的签到验证码不是极验：是「提示图 4 个字词 → 3×3 图标主图按序点选」，
//       提示词是词义不是字形，本服务（单字 OCR/字形匹配）不适用 ⇒ 那条流程见 baizhi_auto_claim.mjs。
import fs from 'node:fs';
import path from 'node:path';

const SERVICE = process.env.CAPTCHA_SERVICE || 'http://127.0.0.1:7799';

function b64(file) {
  return fs.readFileSync(file).toString('base64');
}

async function health() {
  const r = await fetch(SERVICE + '/health', { signal: AbortSignal.timeout(5000) });
  return { status: r.status, ...(await r.json().catch(() => ({}))) };
}

async function postJson(endpoint, body) {
  const r = await fetch(SERVICE + endpoint, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body), signal: AbortSignal.timeout(Number(process.env.CAPTCHA_TIMEOUT_MS || 60000)),
  });
  return await r.json();
}

const [cmd, ...rest] = process.argv.slice(2);

if (cmd === 'status') {
  try { console.log(JSON.stringify(await health())); } catch (e) { console.log(JSON.stringify({ error: String(e.message || e) })); process.exit(1); }
} else if (cmd === 'pipe') {
  const chunks = []; for await (const c of process.stdin) chunks.push(c);
  const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  console.log(JSON.stringify(await postJson('/solve2', body), null, 2));
} else if (cmd === 'solve' || cmd === 'solve2') {
  const bgFile = rest.find((x) => !x.startsWith('--'));
  const opt = Object.fromEntries(rest.filter((x) => x.startsWith('--')).map((x) => { const i = x.indexOf('='); return i < 0 ? [x.slice(2), true] : [x.slice(2, i), x.slice(i + 1)]; }));
  if (!bgFile) { console.error('用法: node captcha_solver.mjs solve <bg.png> --ques=a.png,b.png [--type=word] [--endpoint=solve]'); process.exit(2); }
  const quesFiles = (opt.ques ? String(opt.ques).split(',') : []).filter(Boolean);
  const body = { bg: b64(bgFile), ques: quesFiles.map(b64), type: opt.type || 'word' };
  const endpoint = cmd === 'solve2' ? '/solve2' : '/' + (opt.endpoint || 'solve');
  const out = await postJson(endpoint, body);
  console.log(JSON.stringify(out, null, 2));
} else {
  console.log('用法: node captcha_solver.mjs status | solve <bg> --ques=a,b [--type=word] | solve2 <bg> --ques=a,b | pipe');
}