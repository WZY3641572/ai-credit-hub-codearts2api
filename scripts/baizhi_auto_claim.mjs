#!/usr/bin/env node
// 百智云（baizhi.cloud）每日积分「点选图形」验证码 —— 全自动闭环（不用人看）。
//
// 链路（全部复用已有件，不重复造轮子）：
//   1) baizhi_captcha_claim.mjs open    → 内置浏览器(CDP 9334) 真实点击「每日领积分 +100」→ 弹窗 → 存 thumb/master 图
//   2) 网关视觉模型 baizhi/deepseek-v4-flash-vision-exp 读两张图 → 给出 4 个图标的九宫格编号（如 [7,1,6,9]）
//   3) baizhi_centroid.py               → 在 3×3 格内算前景质心（主图原始像素坐标，比格中心准）
//   4) baizhi_captcha_claim.mjs answer  → 真实鼠标按序点 4 下 → 「确认领取」→ 校验「领取成功」
//   失败（识别错/过期）会自动换一张再试（最多 2 轮）。
//
// ⚠️ 百智验证码不是极验，7799 的极验点选服务帮不上（提示是「词义」不是字形）——
//    所以这里用网关自己带的视觉模型（同一条链路在真实样本上实测：给出 [7,1,6,9] 与人工一致）。
//
// 用法： node baizhi_auto_claim.mjs [--max=2] [--keep-open]
//
// 环境变量：
//   CODEARTS_URL         codearts2api 地址，默认 http://127.0.0.1:18720
//   CODEARTS_GATEWAY_KEY 网关 Key（必填，视觉模型走网关 /v1）
//   VISION_MODEL         具备视觉能力的模型，默认 baizhi/deepseek-v4-flash-vision-exp
//   PYTHON               运行 baizhi_centroid.py 的 Python，默认 python3
//   CDP_URL              浏览器 CDP 地址，默认 http://127.0.0.1:9334
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLAIM = path.join(HERE, 'baizhi_captcha_claim.mjs');
const CENTROID = path.join(HERE, 'baizhi_centroid.py');
const PYTHON = process.env.PYTHON || 'python3';
const GW = (process.env.CODEARTS_URL || 'http://127.0.0.1:18720').replace(/\/$/, '');
const GW_KEY = process.env.CODEARTS_GATEWAY_KEY || '';
if (!GW_KEY) {
  console.error('缺少环境变量 CODEARTS_GATEWAY_KEY（codearts2api 网关 Key，视觉模型调用需要）');
  process.exit(2);
}
const VISION_MODEL = process.env.VISION_MODEL || 'baizhi/deepseek-v4-flash-vision-exp';
const TMP = os.tmpdir();
const LOG = path.join(TMP, 'baizhi_auto_claim.log');

const argMax = process.argv.find((a) => a.startsWith('--max='));
const MAX_TRY = argMax ? Number(argMax.split('=')[1]) : 2;
const KEEP_OPEN = process.argv.includes('--keep-open');

// 2026-12-24：「补签只补失败的」——今天已成功领过就写入日期标记，后面那轮（晚上补签）直接跳过。
const DAY_MARKER = path.join(TMP, 'baizhi_claim_success.json');
const todayCst = () => new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10);
const readMarker = () => {
  try { return JSON.parse(fs.readFileSync(DAY_MARKER, 'utf8')); } catch { return null; }
};
const writeMarker = () => {
  try { fs.writeFileSync(DAY_MARKER, JSON.stringify({ date: todayCst(), at: new Date().toISOString() })); } catch { /* ignore */ }
};

function log(msg) {
  const line = `[${new Date().toISOString()}] ${msg}`;
  console.log(line);
  try { fs.appendFileSync(LOG, line + '\n'); } catch { /* ignore */ }
}
function runNode(script, args = []) {
  const r = spawnSync(process.execPath, [script, ...args], { encoding: 'utf8', timeout: 180000 });
  return { status: r.status, out: (r.stdout || '') + (r.stderr || '') };
}

async function visionCells(thumbFile, masterFile, attempt) {
  const thumb = fs.readFileSync(thumbFile).toString('base64');
  const master = fs.readFileSync(masterFile).toString('base64');
  const prompt = `第一张图是提示图（从左到右依次写了4个名称），第二张图是3x3九宫格图标主图。
请按提示图的顺序，找出主图中对应的4个图标，给出它们所在的九宫格编号（1-9，按从左到右、从上到下编号：第一行1,2,3；第二行4,5,6；第三行7,8,9）。
只输出一个JSON数组，例如 [7,1,6,9]，不要输出其他文字。`;
  const r = await fetch(GW + '/v1/chat/completions', {
    method: 'POST', headers: { authorization: 'Bearer ' + GW_KEY, 'content-type': 'application/json' },
    body: JSON.stringify({
      model: VISION_MODEL, temperature: attempt > 1 ? 0.3 : 0, max_tokens: 1500,
      messages: [{ role: 'user', content: [
        { type: 'text', text: prompt },
        { type: 'image_url', image_url: { url: 'data:image/png;base64,' + thumb } },
        { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,' + master } },
      ] }],
    }),
    signal: AbortSignal.timeout(150000),
  });
  const j = await r.json();
  const content = j?.choices?.[0]?.message?.content ?? '';
  const m = content.match(/\[\s*\d(?:\s*,\s*\d){3}\s*\]/);
  if (!m) return { error: '视觉模型未返回 JSON 数组: ' + JSON.stringify(content).slice(0, 200) };
  const cells = JSON.parse(m[0]);
  if (cells.length !== 4 || cells.some((x) => !Number.isInteger(x) || x < 1 || x > 9) || new Set(cells).size !== 4) {
    return { error: '九宫格编号不合法: ' + JSON.stringify(cells) };
  }
  return { cells, usage: j.usage };
}

function centroid(masterFile, cells) {
  const r = spawnSync(PYTHON, [CENTROID, masterFile, cells.join(',')], { encoding: 'utf8', timeout: 30000 });
  if (r.status === 0) {
    try { return JSON.parse(r.stdout.trim()).points; } catch { /* fallthrough */ }
  }
  // 兜底：格子中心（按 300×300 主图默认）
  return cells.map((n) => { const i = n - 1; return [Math.round((i % 3) * 100 + 50), Math.round(Math.floor(i / 3) * 100 + 50)]; });
}

let ok = false;
const prev = readMarker();
if (prev && prev.date === todayCst()) {
  log(`今天(${prev.date})已成功领过，本轮补签跳过（补签只补失败的）`);
  process.exit(0);
}
for (let attempt = 1; attempt <= MAX_TRY && !ok; attempt++) {
  log(`=== 第 ${attempt} 轮：open（点「每日领积分」）`);
  const o = runNode(CLAIM, ['open']);
  log('open 输出: ' + o.out.trim().split('\n').slice(-4).join(' | '));
  if (!o.out.includes('验证码弹窗已出现')) {
    if (o.out.includes('没有「每日领积分」按钮')) { log('今天已经领过了（或页面未登录），无需验证码。'); break; }
    log('没弹出验证码弹窗，停止。');
    break;
  }
  const thumbFile = path.join(TMP, 'baizhi_live_thumb.png');
  const masterFile = path.join(TMP, 'baizhi_live_master.jpg');
  let cells;
  for (let v = 1; v <= 2; v++) {
    const res = await visionCells(thumbFile, masterFile, v).catch((e) => ({ error: String(e.message || e) }));
    if (res.error) { log('视觉模型失败: ' + res.error); continue; }
    cells = res.cells; log('视觉模型给九宫格: ' + JSON.stringify(cells) + ' usage=' + JSON.stringify(res.usage));
    break;
  }
  if (!cells) { log('视觉模型没给出可用结果'); break; }
  const points = centroid(masterFile, cells);
  log('质心坐标(主图原始像素): ' + JSON.stringify(points));
  const a = runNode(CLAIM, ['answer', JSON.stringify(points)]);
  log('answer 输出: ' + a.out.trim().split('\n').slice(-4).join(' | '));
  if (/领取成功/.test(a.out) || /"hasModal":false/.test(a.out)) { ok = true; writeMarker(); log('✅ 本次 baizhi 签到领取成功'); }
  else if (/验证未通过|已过期|过期/.test(a.out)) { log('⚠️ 本轮未通过，下一轮换一张再试'); }
  else { log('⚠️ 结果未确认，下一轮再试'); }
}
if (!ok) log('❌ 未确认成功（请人工看一眼或稍后重跑）');
if (!KEEP_OPEN) runNode(CLAIM, ['close']);
process.exit(ok ? 0 : 1);