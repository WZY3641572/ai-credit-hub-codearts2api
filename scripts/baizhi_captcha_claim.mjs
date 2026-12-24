// 百智云（baizhi.cloud）每日积分「点选图形」验证码 —— 走浏览器（CDP 9334）真实鼠标点击。
//
// 背景：codearts2api 的 baizhi provider 自带 Cap PoW（challenge→solve→redeem），但上游在
// daily-temporary-credit 这一步还会二次下发「点选图形」验证码（返回 captcha_required:true +
// captcha.{id, master_image, thumb_image, width, height, expires_at}）。PoW 自动流程到此为止，
// 之后必须由「能看到图的人/模型」读出 thumb 提示的 4 个图形顺序，再在主图依次点 4 下提交。
//
// 本脚本做能自动化的那两半：
//   open    建/复用 baizhi 钱包页标签 → 把标签切到前台 → 带轨迹点「每日领积分 +100」→
//           把弹窗里的 thumb/master 图存盘 + 打印主图在页面中的矩形 / 弹窗按钮位置。
//           之后由助手 Read 看两张图，给出主图内 4 个点（0..340 像素坐标）。
//   answer  按给定坐标在真实浏览器里依次点 4 下（isTrusted=true）→ 点「确认领取」→ 打印结果。
//           坐标为**主图原始像素**（master.naturalWidth×naturalHeight，实测 300×300），
//           脚本按页面上主图 CSS 尺寸自动缩放（m.w / naturalWidth）。
//   close   关闭 open 建的标签。
//
// 用法：
//   node baizhi_captcha_claim.mjs open
//   node baizhi_captcha_claim.mjs answer "[[66,240],[38,45],[257,140],[252,251]]"
//   node baizhi_captcha_claim.mjs close
//
// 依赖：Node 22（自带 WebSocket / fetch）、本机浏览器 CDP 在 127.0.0.1:9334（可用 CDP_URL 覆盖）
// （启动参数 --remote-debugging-port=9334）。浏览器里需已登录 baizhi.cloud。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const CDP = (process.env.CDP_URL || 'http://127.0.0.1:9334').replace(/\/$/, '');
const STATE = path.join(os.tmpdir(), 'baizhi_cdp_tab.json');
const MOUSE = path.join(os.tmpdir(), 'baizhi_mouse.json');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function newTab(url) {
  const r = await fetch(`${CDP}/json/new?${encodeURIComponent(url)}`, { method: 'PUT' });
  return r.json();
}
async function listTabs() { return (await fetch(`${CDP}/json/list`)).json(); }
async function closeTab(id) { await fetch(`${CDP}/json/close/${id}`); }

function connect(wsUrl) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    let id = 0; const pending = new Map();
    ws.onmessage = (ev) => {
      const m = JSON.parse(ev.data);
      if (m.id && pending.has(m.id)) { const { res, rej } = pending.get(m.id); pending.delete(m.id); m.error ? rej(new Error(JSON.stringify(m.error))) : res(m.result); }
    };
    ws.onopen = () => resolve({
      send(method, params = {}) { return new Promise((res, rej) => { const i = ++id; pending.set(i, { res, rej }); ws.send(JSON.stringify({ id: i, method, params })); }); },
      close() { ws.close(); },
    });
    ws.onerror = (e) => reject(new Error('ws error ' + (e.message || '')));
  });
}
async function evaluate(cdp, expression, awaitPromise = true) {
  const r = await cdp.send('Runtime.evaluate', { expression, awaitPromise, returnByValue: true });
  if (r.exceptionDetails) throw new Error('eval error: ' + JSON.stringify(r.exceptionDetails.exception?.description || r.exceptionDetails.text).slice(0, 500));
  return r.result.value;
}
async function screenshot(cdp, file) {
  const r = await cdp.send('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync(file, Buffer.from(r.data, 'base64'));
  return file;
}

let mouse = { x: 900, y: 400 };
async function moveTo(cdp, x, y, steps = 14, dt = 16) {
  const sx = mouse.x, sy = mouse.y;
  for (let i = 1; i <= steps; i++) {
    const t = i / steps; const e = 1 - Math.pow(1 - t, 2);
    const nx = Math.round(sx + (x - sx) * e), ny = Math.round(sy + (y - sy) * e);
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: nx, y: ny, button: 'none', buttons: 0 });
    await sleep(dt);
  }
  mouse = { x, y };
  fs.writeFileSync(MOUSE, JSON.stringify(mouse));
}
async function click(cdp, x, y) {
  await moveTo(cdp, x, y);
  await sleep(40);
  await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1 });
  await sleep(70);
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', buttons: 0, clickCount: 1 });
}

async function getCdp() {
  if (!fs.existsSync(STATE)) throw new Error('没有保存的标签，请先执行 open');
  const tab = JSON.parse(fs.readFileSync(STATE, 'utf8'));
  const cdp = await connect(tab.ws);
  await cdp.send('Page.enable'); await cdp.send('Runtime.enable');
  try { await cdp.send('Page.bringToFront'); await sleep(200); } catch { /* 忽略 */ }
  return cdp;
}

async function cmdOpen() {
  // 复用已开的 baizhi 标签，否则新建
  let tab = null;
  try { tab = (await listTabs()).find((t) => t.type === 'page' && /baizhi\.cloud\/console/.test(t.url || '')); } catch { /* CDP 不可用 */ }
  if (!tab) { tab = await newTab('https://baizhi.cloud/console/wallet'); console.log('新开标签:', tab.id); await sleep(9000); }
  else { console.log('复用标签:', tab.id, tab.url); await fetch(`${CDP}/json/activate/${tab.id}`); await sleep(800); }
  fs.writeFileSync(STATE, JSON.stringify({ id: tab.id, ws: tab.webSocketDebuggerUrl }));
  const cdp = await getCdp();
  // 2026-12-24 修复：小窗口（如 948x558 的浏览器）下弹窗高度超出视口，底部按钮栏会盖住主图下排，
  // 导致点选落到底部栏上不计数（实测「已点选 3/4」）。用 CDP 设备指标覆盖临时把视口放大到 1280x960
  // 让整张主图完整可见（不改用户窗口大小），本命令结束时清除覆盖。
  try { await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 960, deviceScaleFactor: 1, mobile: false }); await sleep(500); } catch { /* 忽略 */ }

  const ready = JSON.parse(await evaluate(cdp, `JSON.stringify({href: location.href, hasBtn: [...document.querySelectorAll('button')].some(b => (b.innerText||'').replace(/\\s+/g,' ').includes('每日领积分'))})`));
  console.log('页面:', ready.href, '有签到按钮:', ready.hasBtn);
  if (!ready.hasBtn) { console.log('页面上没有「每日领积分」按钮（可能今日已领或未登录），截图见下'); await screenshot(cdp, path.join(os.tmpdir(), 'baizhi_cdp_now.png')); try { await cdp.send('Emulation.clearDeviceMetricsOverride'); } catch { /* 忽略 */ } cdp.close(); return; }

  const r = await evaluate(cdp, `(() => { const all = [...document.querySelectorAll('button')]; const b = all.find(e => (e.innerText||'').replace(/\\s+/g,' ').trim().startsWith('每日领积分')); if (!b) return 'null'; const rc = b.getBoundingClientRect(); return JSON.stringify({x: rc.x + rc.width/2, y: rc.y + rc.height/2}); })()`);
  if (r === 'null') throw new Error('找不到签到按钮');
  const c = JSON.parse(r);
  await click(cdp, c.x, c.y);
  await sleep(1800);

  const dump = await evaluate(cdp, `(() => {
    const imgs = [...document.querySelectorAll('img')];
    const thumb = imgs.find(i => (i.alt||'').includes('提示图'));
    const master = imgs.find(i => i.alt === '点选验证码主图');
    if (!thumb || !master) return JSON.stringify({captcha:false, text: document.body.innerText.slice(0,200)});
    const m = master.getBoundingClientRect(), t = thumb.getBoundingClientRect();
    return JSON.stringify({captcha:true, thumb: thumb.src, master: master.src, mrect:{x:m.x,y:m.y,w:m.width,h:m.height}, trect:{x:t.x,y:t.y,w:t.width,h:t.height}, nw: master.naturalWidth, nh: master.naturalHeight});
  })()`);
  const j = JSON.parse(dump);
  if (!j.captcha) { console.log('没弹验证码弹窗，页面文本:', j.text); await screenshot(cdp, path.join(os.tmpdir(), 'baizhi_cdp_now.png')); try { await cdp.send('Emulation.clearDeviceMetricsOverride'); } catch { /* 忽略 */ } cdp.close(); return; }
  fs.writeFileSync(path.join(os.tmpdir(), 'baizhi_captcha_geo.json'), JSON.stringify({ mrect: j.mrect, nw: j.nw, nh: j.nh }));
  const save = (dataUrl, file) => { const m = dataUrl.match(/^data:image\/(\w+);base64,(.*)$/s); fs.writeFileSync(file, Buffer.from(m[2], 'base64')); return file; };
  const thumbFile = path.join(os.tmpdir(), 'baizhi_live_thumb.png');
  const masterFile = path.join(os.tmpdir(), 'baizhi_live_master.jpg');
  save(j.thumb, thumbFile); save(j.master, masterFile);
  await screenshot(cdp, path.join(os.tmpdir(), 'baizhi_cdp_modal.png'));
  console.log('验证码弹窗已出现。');
  console.log('thumb  :', thumbFile);
  console.log('master :', masterFile);
  console.log('mrect  :', JSON.stringify(j.mrect));
  console.log('下一步: 看图后执行 answer "<主图内 4 个点的 [x,y]（主图原始像素坐标，0..' + (j.nw || 300) + '）>"');
  try { await cdp.send('Emulation.clearDeviceMetricsOverride'); } catch { /* 忽略 */ }
  cdp.close();
}

async function cmdAnswer(ptsArg) {
  const pts = JSON.parse(ptsArg);
  if (!Array.isArray(pts) || pts.length !== 4) throw new Error('需要 4 个点，形如 [[x,y],[x,y],[x,y],[x,y]]');
  const cdp = await getCdp();
  // 2026-12-24 修复：与 open 一致，临时放大视口避免底部按钮栏遮住主图下排（否则下排点选不计数）
  try { await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 960, deviceScaleFactor: 1, mobile: false }); await sleep(500); } catch { /* 忽略 */ }
  const geo = JSON.parse(await evaluate(cdp, `(() => { const master = [...document.querySelectorAll('img')].find(i => i.alt === '点选验证码主图'); if (!master) return JSON.stringify({ok:false}); const m = master.getBoundingClientRect(); const b = [...document.querySelectorAll('button')].find(x => x.innerText.trim() === '确认领取'); const act = document.querySelector('.MuiDialogActions-root'); return JSON.stringify({ok:true, mrect:{x:m.x,y:m.y,w:m.width,h:m.height}, nw: master.naturalWidth, nh: master.naturalHeight, btn: b ? (()=>{const r=b.getBoundingClientRect(); return {x:r.x+r.width/2,y:r.y+r.height/2};})() : null, actTop: act ? act.getBoundingClientRect().top : null}); })()`));
  if (!geo.ok) throw new Error('页面上没有主图（弹窗不在？）');
  const m = geo.mrect;
  const nw = geo.nw || 300, nh = geo.nh || 300;
  if (geo.actTop != null && m.y + m.h > geo.actTop - 2) console.log('⚠️ 主图底部被按钮栏遮挡（视口仍然过小）:', JSON.stringify({imgBottom: m.y + m.h, actTop: geo.actTop}));
  const readPicked = async () => Number((String(await evaluate(cdp, `(document.body.innerText.match(/已点选 (\\d)\\/4/) || ['','0'])[1]`)) || '0'));
  let clicked = await readPicked();
  for (const [px, py] of pts) {
    const x = m.x + px * m.w / nw, y = m.y + py * m.h / nh;
    const before = clicked;
    await click(cdp, x, y);
    await sleep(450);
    clicked = await readPicked();
    if (clicked <= before) {
      // 2026-12-24：点选未计数（落点被遮挡/被吞）→ 同点重试一次
      console.log('click', px, py, '->', x.toFixed(1), y.toFixed(1), '未计数，重试');
      await sleep(250);
      await click(cdp, x, y);
      await sleep(450);
      clicked = await readPicked();
      if (clicked <= before) { console.log('重试仍未计数，本轮放弃'); try { await cdp.send('Emulation.clearDeviceMetricsOverride'); } catch { /* 忽略 */ } cdp.close(); return; }
    }
    console.log('click', px, py, '->', x.toFixed(1), y.toFixed(1), `已点选 ${clicked}/4`);
  }
  const picked = `已点选 ${clicked}/4`;
  console.log('已点选状态:', picked);
  const btn = JSON.parse(await evaluate(cdp, `(() => { const b = [...document.querySelectorAll('button')].find(x => x.innerText.trim() === '确认领取'); if (!b) return 'null'; const r = b.getBoundingClientRect(); return JSON.stringify({x: r.x + r.width/2, y: r.y + r.height/2, disabled: b.disabled}); })()`));
  if (!btn || btn.disabled) { console.log('确认领取按钮不可用，可能是点选无效/过期，请重新 open'); try { await cdp.send('Emulation.clearDeviceMetricsOverride'); } catch { /* 忽略 */ } cdp.close(); return; }
  await click(cdp, btn.x, btn.y);
  await sleep(2500);
  const res = JSON.parse(await evaluate(cdp, `JSON.stringify({ hasModal: document.body.innerText.includes('验证后领取积分'), head: document.body.innerText.slice(0, 120).replace(/\\n/g,' | '), msg: (document.body.innerText.match(/(领取成功|今日已领取|验证未通过[^\\n]*|验证码已过期[^\\n]*)/)||[''])[0] })`));
  console.log('结果:', JSON.stringify(res));
  await screenshot(cdp, path.join(os.tmpdir(), 'baizhi_cdp_after.png'));
  try { await cdp.send('Emulation.clearDeviceMetricsOverride'); } catch { /* 忽略 */ }
  cdp.close();
}

async function cmdClose() {
  if (!fs.existsSync(STATE)) { console.log('无记录'); return; }
  const tab = JSON.parse(fs.readFileSync(STATE, 'utf8'));
  await closeTab(tab.id);
  fs.rmSync(STATE, { force: true });
  console.log('已关闭标签', tab.id);
}

const [cmd, arg] = process.argv.slice(2);
try {
  if (cmd === 'open') await cmdOpen();
  else if (cmd === 'answer') await cmdAnswer(arg);
  else if (cmd === 'close') await cmdClose();
  else console.log('用法: node baizhi_captcha_claim.mjs open|answer "<4点>"|close');
} catch (e) { console.error('ERR:', e.message); process.exit(1); }