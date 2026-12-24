/* AI Credits Hub 前端（原生 JS 单页） */
'use strict';

const S = {
  user: '',
  page: 'overview',
  overview: null,
  platforms: [],
  accounts: [],
  apiAccess: null,
  consumption: null,
  logs: null,
  settings: null,
  pfFilter: 'all',
  acctFilter: '',
  days: 7,
  showKey: false,
  demoResult: null,
  platformModal: null,
  modal: null,
};

const CAT_NAMES = { coding: 'AI 编程', assistant: '助手 / 办公', media: '创作媒体', relay: 'API 中转 / 福利站', api: '开放平台', system: '系统自测' };
const OUTCOME = {
  claimed: ['已领取', 'green'], already_claimed: ['今日已签', 'blue'], needs_login: ['登录失效', 'amber'],
  no_task: ['无此活动', 'gray'], not_yet: ['未到时间', 'gray'], to_claim: ['待手动领取', 'amber'],
  failed: ['失败', 'red'], 'dry-run': ['演练', 'gray'], error: ['错误', 'red'],
};

const $ = (sel) => document.querySelector(sel);
const pad = (n) => String(n).padStart(2, '0');

function esc(v) {
  return String(v == null ? '' : v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function fmtNum(n, digits = 0) {
  const v = Number(n || 0);
  return v.toLocaleString('zh-CN', { maximumFractionDigits: digits, minimumFractionDigits: digits });
}
function usd(n) { return '$' + Number(n || 0).toFixed(4); }
function tsShort(ts) {
  if (!ts) return '-';
  if (typeof ts === 'number') {
    const d = new Date(ts * 1000);
    return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }
  return String(ts).slice(5, 16);
}
function statusPill(st) {
  const map = { ok: ['正常', 'green'], login_required: ['需重新登录', 'amber'], error: ['失败', 'red'], idle: ['未签到', 'gray'] };
  const [t, c] = map[st] || ['未知', 'gray'];
  return `<span class="pill ${c}">${t}</span>`;
}
function outcomePill(o) {
  const [t, c] = OUTCOME[o] || [o || '未知', 'gray'];
  return `<span class="pill ${c}">${esc(t)}</span>`;
}
function modePill(mode) {
  if (mode === 'native') return '<span class="pill blue">原生 API</span>';
  if (mode === 'adapter') return '<span class="pill purple">适配器 API</span>';
  return '<span class="pill gray">待适配</span>';
}
function pfColor(p, fallback = '#6366f1') { return (p && p.color) || fallback; }
function iconText(name) { return String(name || '?').replace(/[（(].*$/, '').slice(0, 2); }

function toast(msg, kind = '') {
  const el = document.createElement('div');
  el.className = 'toast ' + kind;
  el.textContent = msg;
  $('#toastRoot').appendChild(el);
  setTimeout(() => { el.style.opacity = '0'; el.style.transition = 'opacity .3s'; setTimeout(() => el.remove(), 320); }, 3600);
}

async function api(method, path, body) {
  const res = await fetch(path, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
    credentials: 'same-origin',
  });
  let data = {};
  try { data = await res.json(); } catch (e) { data = { error: '响应解析失败' }; }
  if (!res.ok) {
    if (res.status === 401 && path !== '/api/login') { showLogin(); }
    throw new Error(data.error || ('请求失败 HTTP ' + res.status));
  }
  return data;
}

/* ───────── 登录 / 启动 ───────── */
function showLogin() {
  $('#loginView').classList.remove('hidden');
  $('#appView').classList.add('hidden');
}
function showApp() {
  $('#loginView').classList.add('hidden');
  $('#appView').classList.remove('hidden');
}

$('#loginForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const btn = $('#loginBtn'); btn.disabled = true; btn.textContent = '登录中…';
  try {
    const r = await api('POST', '/api/login', { username: $('#loginUser').value.trim(), password: $('#loginPass').value });
    S.user = r.user; showApp(); await boot();
  } catch (err) { toast(err.message, 'err'); }
  btn.disabled = false; btn.textContent = '进入控制台';
});

async function boot() {
  await loadOverview();
  go('overview');
  if (S.timer) clearInterval(S.timer);
  S.timer = setInterval(async () => {
    if (document.hidden) return;
    try { await refreshCurrent(); } catch (e) { /* 静默 */ }
  }, 20000);
}

async function loadOverview() {
  S.overview = await api('GET', '/api/overview');
  $('#navPfCount').textContent = S.overview.stats.platforms;
  $('#navAcctCount').textContent = S.overview.stats.accounts;
  const ok = S.overview.newapi && S.overview.newapi.ok;
  $('#sbNewapiDot').className = 'dot ' + (ok ? 'ok' : 'err');
  $('#sbNewapiText').textContent = ok ? ('在线 v' + (S.overview.newapi.version || '')) : '离线';
}

async function refreshCurrent() {
  await loadOverview();
  if (S.page === 'overview') renderOverview();
  else if (S.page === 'platforms') { S.platforms = (await api('GET', '/api/platforms')).items; renderPlatforms(); }
  else if (S.page === 'accounts') { S.accounts = (await api('GET', '/api/accounts')).items; renderAccounts(); }
  else if (S.page === 'api') { S.apiAccess = await api('GET', '/api/api-access'); renderApi(); }
  else if (S.page === 'consumption') { S.consumption = await api('GET', '/api/consumption?days=' + S.days); renderConsumption(); }
}

const PAGE_META = {
  overview: ['总览', '签到积分与 API 额度一屏掌握'],
  platforms: ['平台模块', '每个平台即一个功能模块：奖励规则、凭据方式、API 能力'],
  accounts: ['账号与签到', '集中管理全部平台账号，执行签到与余额同步'],
  api: ['API 输出', 'New API 中转站统一出口，任何 OpenAI 兼容软件均可调用'],
  consumption: ['消耗统计', '按账号实时查看积分 / 额度消耗与调用明细'],
  logs: ['运行日志', '签到记录与系统事件'],
  settings: ['设置', '自动签到时间、New API 连接与主令牌'],
};

function go(page) {
  S.page = page;
  document.querySelectorAll('#nav .nav-item').forEach((b) => b.classList.toggle('active', b.dataset.page === page));
  const [title, sub] = PAGE_META[page] || ['', ''];
  $('#pageTitle').textContent = title; $('#pageSub').textContent = sub;
  $('#modalRoot').innerHTML = ''; S.modal = null;
  loadPage(page).catch((e) => { $('#pageRoot').innerHTML = `<div class="card card-pad empty">加载失败：${esc(e.message)}</div>`; });
}

async function loadPage(page) {
  if (page === 'overview') { await loadOverview(); renderOverview(); }
  else if (page === 'platforms') { S.platforms = (await api('GET', '/api/platforms')).items; renderPlatforms(); }
  else if (page === 'accounts') { S.accounts = (await api('GET', '/api/accounts')).items; renderAccounts(); }
  else if (page === 'api') { S.apiAccess = await api('GET', '/api/api-access'); renderApi(); }
  else if (page === 'consumption') { S.consumption = await api('GET', '/api/consumption?days=' + S.days); renderConsumption(); }
  else if (page === 'logs') { S.logs = await api('GET', '/api/logs?limit=120'); renderLogs(); }
  else if (page === 'settings') { S.settings = await api('GET', '/api/settings'); renderSettings(); }
}

/* ───────── 总览 ───────── */
function pfCard(p, compact = false) {
  const accText = p.accounts > 0 ? `${p.accounts} 个账号` : (p.engine_id ? '引擎已支持' : (p.api_mode === 'native' ? '可接入 API' : '已登记 · 待调试'));
  return `
  <div class="pf-card card" data-act="openPlatform" data-pid="${esc(p.id)}">
    <div class="bar" style="background:${pfColor(p)}"></div>
    <div class="pf-head">
      <div class="pf-icon" style="background:${pfColor(p)}">${esc(iconText(p.name))}</div>
      <div>
        <div class="pf-name">${esc(p.name)}</div>
        <div class="pf-vendor">${esc(p.vendor || '')} · ${esc(CAT_NAMES[p.category] || p.category)}</div>
      </div>
    </div>
    ${compact ? '' : `<div class="pf-reward">${esc(p.reward || '')}</div>`}
    <div class="pf-meta">
      ${modePill(p.api_mode)}
      <span class="pill ${p.accounts ? 'green' : 'gray'}">${esc(accText)}</span>
      ${p.accounts ? `<span class="pill blue">${esc(fmtNum(p.today_gain, 0))} ${esc(p.unit)}</span>` : ''}
    </div>
  </div>`;
}

function renderOverview() {
  const o = S.overview;
  if (!o) return;
  const st = o.stats;
  const api = S.apiAccess || null;
  const pfAll = S.platforms.length ? S.platforms : null;
  // overview 的 platform stats 是精简版，直接复用
  const platforms = o.platforms.map((p) => ({ ...p, vendor: '', reward: '', category: p.category }));
  const active = platforms.filter((p) => p.accounts > 0);
  const suggested = platforms.filter((p) => p.accounts === 0 && (p.engine_id || p.api_mode === 'native'));
  const show = active.concat(suggested).slice(0, 8);

  const gainUnit = '积分 / 额度';
  const html = `
  <div class="api-strip">
    <span class="tag">${o.newapi.ok ? 'API 已就绪' : 'New API 未连接'}</span>
    <span style="font-weight:700">统一出口</span>
    <span class="mono">${esc(o.newapi.public_url)}/v1</span>
    <span class="grow"></span>
    <button class="btn sm" data-act="goApi">查看密钥与调用 →</button>
  </div>

  <div class="grid stats">
    <div class="stat card grad"><div class="label">已登记平台模块</div><div class="value">${st.platforms}</div><div class="sub">${st.engine_platforms} 个已接签到引擎 · ${st.api_platforms} 个可输出 API</div></div>
    <div class="stat card"><div class="label">接入账号</div><div class="value">${st.accounts}</div><div class="sub">覆盖 ${st.active_platforms} 个平台</div></div>
    <div class="stat card"><div class="label">今日签到成功</div><div class="value">${st.today_ok}</div><div class="sub">每天 ${esc((S.settings && S.settings.auto_checkin_time) || '09:00')} 自动执行</div></div>
    <div class="stat card"><div class="label">今日获得</div><div class="value">${fmtNum(st.today_gain)}</div><div class="sub">${esc(gainUnit)}</div></div>
    <div class="stat card"><div class="label">可调用模型</div><div class="value">${st.models}</div><div class="sub">经 New API 统一路由</div></div>
    <div class="stat card"><div class="label">近 7 天 API 消耗</div><div class="value">${usd(st.api_quota_usd)}</div><div class="sub">${st.api_requests} 次请求</div></div>
  </div>

  <div class="two-col">
    <div class="card card-pad">
      <div class="card-title">平台模块 <span class="right"><button class="btn sm ghost" data-act="goPlatforms">全部 ${st.platforms} 个模块 →</button></span></div>
      <div class="pf-grid">${show.map((p) => pfCard(p, true)).join('') || '<div class="empty">暂无平台</div>'}</div>
      ${active.length === 0 ? `<div class="note" style="margin-top:14px">还没有账号。点击右上角「＋ 添加账号」，或先到 <b>平台模块 → 自测演示通道</b> 添加一个演示账号，一次性验证「签到 → 积分 → API → 消耗」全链路。</div>` : ''}
    </div>
    <div style="display:flex;flex-direction:column;gap:16px">
      <div class="card card-pad">
        <div class="card-title">最近签到</div>
        <ul class="list-reset feed">
          ${(o.recent_checkins || []).map((r) => `<li>
            <span class="t">${esc(tsShort(r.ts))}</span>
            <span class="msg">${esc(r.label || ('账号#' + r.account_id))} · ${esc(r.message || r.outcome || '')}</span>
            ${outcomePill(r.outcome)}${r.points ? `<span class="pill green">+${esc(r.points)}</span>` : ''}
          </li>`).join('') || '<li class="empty" style="padding:14px 0">暂无签到记录</li>'}
        </ul>
      </div>
      <div class="card card-pad">
        <div class="card-title">最近 API 调用 <span class="right"><button class="btn sm ghost" data-act="goConsumption">消耗统计 →</button></span></div>
        <ul class="list-reset feed">
          ${(o.recent_calls || []).slice(0, 6).map((c) => `<li>
            <span class="t">${esc(tsShort(c.created_at))}</span>
            <span class="msg"><b>${esc(c.model || '')}</b> · ${esc(c.account_label || c.channel_name || '未知通道')}</span>
            <span class="pill">${esc(usd(c.quota_usd))}</span>
          </li>`).join('') || `<li class="empty" style="padding:14px 0">${o.usage_error ? 'New API 暂不可用' : '暂无调用'}</li>`}
        </ul>
      </div>
    </div>
  </div>`;
  $('#pageRoot').innerHTML = html;
}

/* ───────── 平台模块 ───────── */
function renderPlatforms() {
  const items = S.platforms;
  const filters = [['all', '全部'], ['coding', 'AI 编程'], ['assistant', '助手/办公'], ['media', '创作媒体'], ['relay', 'API 中转/福利站'], ['api', '开放平台'], ['system', '系统自测']];
  const list = S.pfFilter === 'all' ? items : items.filter((p) => p.category === S.pfFilter);
  $('#pageRoot').innerHTML = `
    <div class="chips" style="margin-bottom:16px">
      ${filters.map(([k, label]) => `<button class="chip ${S.pfFilter === k ? 'active' : ''}" data-act="pfFilter" data-filter="${k}">${label}</button>`).join('')}
    </div>
    <div class="pf-grid">
      ${list.map((p) => pfCard(p)).join('') || '<div class="empty">该分类下暂无平台</div>'}
    </div>
    <div class="note" style="margin-top:18px">说明：<b>dsh-checkin-all</b> 签到引擎已支持 14 个 AI 助手/编程平台；<b>API 中转/福利站</b> 与开放平台可直接粘贴 API Key，一键接入 New API 变成可调用 API；即梦 / 可灵 / 海螺等网页端创作平台已登记模块，待登录后调试签到接口。</div>`;
}

/* ───────── 账号与签到 ───────── */
function acctRow(a) {
  const usage = a.usage || {};
  const btns = [];
  if (a.platform_id === 'demo' || a.api_ready) btns.push(`<button class="btn sm primary" data-act="expose" data-id="${a.id}">${a.exposed ? '更新 API' : '一键输出 API'}</button>`);
  if (a.exposed) btns.push(`<button class="btn sm ghost" data-act="unexpose" data-id="${a.id}">移除通道</button>`);
  if (a.api_mode === 'native') btns.push(`<button class="btn sm ghost" data-act="accountCheckin" data-id="${a.id}">签到</button>`);
  else if (a.platform_id === 'demo' || S.platforms.find((p) => p.id === a.platform_id)?.checkin_supported) btns.push(`<button class="btn sm ghost" data-act="accountCheckin" data-id="${a.id}">立即签到</button>`);
  return `<tr>
    <td>
      <div style="display:flex;align-items:center;gap:8px">
        <span class="pf-icon" style="width:26px;height:26px;flex:0 0 26px;font-size:10px;background:${esc(a.platform_color)}">${esc(iconText(a.platform_name))}</span>
        <div><div class="strong">${esc(a.label)}</div><div class="muted">${esc(a.platform_name)}</div></div>
      </div>
    </td>
    <td>${statusPill(a.status)}${a.status_msg ? `<div class="muted" style="max-width:200px;white-space:normal">${esc(a.status_msg).slice(0, 90)}</div>` : ''}</td>
    <td class="strong">${a.balance == null ? '<span class="muted">—</span>' : fmtNum(a.balance, 1)} <span class="muted">${esc(a.unit)}</span></td>
    <td>${a.today_gain ? `<span class="pill green">+${fmtNum(a.today_gain, 1)}</span>` : '<span class="muted">0</span>'}</td>
    <td>${a.exposed ? `<span class="pill green">通道 #${a.channel_id}</span><div class="muted">${a.channel_models.length} 个模型</div>` : (a.api_ready ? '<span class="pill gray">未输出</span>' : modePill('pending'))}</td>
    <td>${usage.requests ? `${usage.requests} 次<div class="muted">${usd(usage.quota_usd)}</div>` : '<span class="muted">—</span>'}</td>
    <td><div class="actions">${btns.join('')}
      <button class="btn sm ghost" data-act="accountSync" data-id="${a.id}">刷新</button>
      <button class="btn sm danger" data-act="accountDelete" data-id="${a.id}">删除</button>
    </div></td>
  </tr>`;
}

function renderAccounts() {
  let list = S.accounts;
  if (S.acctFilter) list = list.filter((a) => a.platform_id === S.acctFilter);
  const opts = ['<option value="">全部平台</option>'].concat(
    S.accounts.map((a) => a.platform_id).filter((v, i, arr) => arr.indexOf(v) === i)
      .map((pid) => `<option value="${esc(pid)}" ${S.acctFilter === pid ? 'selected' : ''}>${esc((S.accounts.find((a) => a.platform_id === pid) || {}).platform_name || pid)}</option>`));
  $('#pageRoot').innerHTML = `
  <div class="card card-pad">
    <div class="card-title">
      <span>账号列表 <span class="right" style="display:inline">共 ${list.length} 个</span></span>
      <span class="right">
        <select id="acctFilter" style="border:1px solid var(--line);border-radius:8px;padding:5px 8px;font-size:12px">${opts.join('')}</select>
        <button class="btn sm" data-act="addDemo">＋ 演示账号</button>
        <button class="btn sm primary" data-act="openAddAccount">＋ 添加账号</button>
      </span>
    </div>
    ${list.length ? `<div class="table-wrap"><table class="tbl">
      <thead><tr><th>平台 / 账号</th><th>签到状态</th><th>当前积分</th><th>今日获得</th><th>API 通道</th><th>近 7 天调用</th><th>操作</th></tr></thead>
      <tbody>${list.map(acctRow).join('')}</tbody>
    </table></div>` : `<div class="empty">还没有账号。<br><br><button class="btn primary" data-act="openAddAccount">＋ 添加第一个账号</button> &nbsp; <button class="btn" data-act="addDemo">先加一个演示账号试试</button></div>`}
  </div>
  <div class="note" style="margin-top:14px">提示：<b>账号凭据</b>使用 Fernet 加密保存在本地 SQLite（<span class="mono">hub/data/hub.db</span>），接口只返回脱敏预览。点击「一键输出 API」会自动在 New API 中创建/更新对应渠道并生成统一 Key。</div>`;
  const sel = $('#acctFilter');
  if (sel) sel.addEventListener('change', (e) => { S.acctFilter = e.target.value; renderAccounts(); });
}

/* ───────── API 输出 ───────── */
function renderApi() {
  const a = S.apiAccess;
  if (!a) return;
  const key = (a.master && a.master.key) || '';
  const masked = key ? (S.showKey ? key : key.slice(0, 6) + '••••••••••••' + key.slice(-4)) : '（尚未生成，请先同步通道）';
  const example = `curl ${a.api_base}/chat/completions \\\n  -H "Authorization: Bearer ${key || 'sk-...'}" \\\n  -H "Content-Type: application/json" \\\n  -d '{"model":"${(a.models && a.models[0]) || 'demo-credit-model'}","messages":[{"role":"user","content":"你好，介绍一下你自己"}]}'`;
  const testModel = (a.models && a.models[0]) || 'demo-credit-model';
  $('#pageRoot').innerHTML = `
  <div class="grid" style="grid-template-columns: minmax(0,1.15fr) minmax(0,.85fr)">
    <div class="card card-pad">
      <div class="card-title">下游调用入口 <span class="right"><a href="${esc(a.newapi_console)}" target="_blank" rel="noopener">打开 New API 控制台 ↗</a></span></div>
      <div class="kv">
        <div class="k">API Base</div><div class="secret"><b>${esc(a.api_base)}</b></div>
        <div class="k">API Key</div><div class="secret">${esc(masked)}</div>
        <div class="k">可用模型</div><div><div class="chips">${(a.models || []).map((m) => `<span class="pill blue">${esc(m)}</span>`).join('') || '<span class="muted">暂无（先同步通道）</span>'}</div></div>
        <div class="k">管理后台</div><div>${esc(a.newapi_console)}（管理员 admin，密码见 README）</div>
      </div>
      <div class="actions" style="margin-top:14px">
        <button class="btn" data-act="copy" data-copy="${esc(a.api_base)}">复制 Base</button>
        <button class="btn" data-act="copy" data-copy="${esc(key)}" ${key ? '' : 'disabled'}>复制 Key</button>
        <button class="btn ghost" data-act="toggleKey">${S.showKey ? '隐藏 Key' : '显示 Key'}</button>
        <button class="btn danger" data-act="rotateToken">轮换 Key</button>
      </div>
      <div style="margin-top:16px">
        <div class="card-title" style="margin-bottom:8px">调用示例</div>
        <div class="code">${esc(example)}</div>
      </div>
    </div>

    <div class="card card-pad">
      <div class="card-title">自测调用（经 New API 完整链路）</div>
      <div class="field"><label>模型</label>
        <select id="demoModel">${(a.models || ['demo-credit-model']).map((m) => `<option ${m === testModel ? 'selected' : ''}>${esc(m)}</option>`).join('')}</select>
      </div>
      <div class="field"><label>提问内容</label><textarea id="demoPrompt">你好，请用一句话确认 API 链路已打通</textarea></div>
      <button class="btn primary" data-act="testCall">发送自测请求</button>
      ${S.demoResult ? `<div style="margin-top:14px">
          <div class="pill ${S.demoResult.ok ? 'green' : 'red'}">${S.demoResult.ok ? '调用成功' : '调用失败'}${S.demoResult.elapsed_ms ? ' · ' + S.demoResult.elapsed_ms + 'ms' : ''}</div>
          <div class="note" style="margin-top:10px;white-space:pre-wrap">${esc(S.demoResult.content || S.demoResult.error || '')}</div>
          ${S.demoResult.usage ? `<div class="muted" style="font-size:12px">tokens：${esc(JSON.stringify(S.demoResult.usage))}</div>` : ''}
        </div>` : ''}
    </div>
  </div>

  <div class="card card-pad" style="margin-top:16px">
    <div class="card-title">New API 渠道（每个账号独立渠道，便于按账号统计消耗）
      <span class="right"><button class="btn sm primary" data-act="syncChannels">⟳ 一键同步全部通道</button></span>
    </div>
    ${a.channels.length ? `<div class="table-wrap"><table class="tbl">
      <thead><tr><th>通道</th><th>平台 / 账号</th><th>方式</th><th>模型</th><th>状态</th><th>累计消耗</th><th>近 7 天</th><th>操作</th></tr></thead>
      <tbody>${a.channels.map((c) => `<tr>
        <td class="mono">#${c.channel_id}</td>
        <td><span class="strong">${esc(c.label)}</span><div class="muted">${esc(c.platform_name)}</div></td>
        <td>${modePill(c.mode)}</td>
        <td><div class="chips">${c.models.slice(0, 4).map((m) => `<span class="pill">${esc(m)}</span>`).join('')}${c.models.length > 4 ? `<span class="pill">+${c.models.length - 4}</span>` : ''}</div></td>
        <td>${c.status === 1 ? '<span class="pill green">启用</span>' : `<span class="pill amber">状态 ${esc(c.status)}</span>`}</td>
        <td>${c.used_quota ? usd(c.used_quota / 500000) : '$0.0000'}</td>
        <td>${c.requests} 次<div class="muted">${usd(c.quota_usd)}</div></td>
        <td><div class="actions"><button class="btn sm ghost" data-act="expose" data-id="${c.account_id}">重新同步</button><button class="btn sm danger" data-act="unexpose" data-id="${c.account_id}">移除</button></div></td>
      </tr>`).join('')}</tbody>
    </table></div>` : `<div class="empty">还没有输出任何 API 通道。到「账号与签到」点击 <b>一键输出 API</b>，或添加演示账号后点「同步全部通道」。</div>`}
    ${a.channels_error ? `<div class="note" style="margin-top:12px;color:var(--red)">New API 连接异常：${esc(a.channels_error)}</div>` : ''}
  </div>

  <div class="note" style="margin-top:16px">
    <b>架构：</b>其他软件（Cherry Studio / ChatBox / Cursor / 任意 OpenAI SDK）→ <b>New API</b>（${esc(a.newapi_console)}/v1）→ 渠道（每账号一条）→ 平台上游或 Hub 适配器。New API 负责计费/日志/令牌，Hub 负责账号、签到与额度同步；消耗会实时回显到「消耗统计」。
  </div>`;
}

/* ───────── 消耗统计 ───────── */
function renderConsumption() {
  const c = S.consumption;
  if (!c) return;
  const totalReq = c.per_account.reduce((s, x) => s + x.requests, 0);
  const totalUsd = c.per_account.reduce((s, x) => s + x.quota_usd, 0);
  const totalTokens = c.per_account.reduce((s, x) => s + x.prompt_tokens + x.completion_tokens, 0);
  const models = new Set();
  c.per_account.forEach((x) => Object.keys(x.models || {}).forEach((m) => models.add(m)));
  const maxQuota = Math.max(0.000001, ...c.daily.map((d) => d.quota_usd));
  $('#pageRoot').innerHTML = `
  <div class="grid stats" style="grid-template-columns: repeat(4, minmax(0,1fr))">
    <div class="stat card"><div class="label">近 ${c.range_days} 天请求数</div><div class="value">${totalReq}</div><div class="sub">New API 消费日志 type=2</div></div>
    <div class="stat card"><div class="label">近 ${c.range_days} 天消耗</div><div class="value">${usd(totalUsd)}</div><div class="sub">1 美元 = 500,000 quota</div></div>
    <div class="stat card"><div class="label">Token 总量</div><div class="value">${fmtNum(totalTokens)}</div><div class="sub">prompt + completion</div></div>
    <div class="stat card"><div class="label">活跃模型</div><div class="value">${models.size}</div><div class="sub">${esc([...models].slice(0, 3).join(' / '))}</div></div>
  </div>
  ${c.error ? `<div class="note" style="color:var(--red)">New API 日志读取失败：${esc(c.error)}</div>` : ''}

  <div class="card card-pad" style="margin-bottom:16px">
    <div class="card-title">每日消耗（USD） <span class="right">最近 ${c.range_days} 天 <select id="rangeSel" style="border:1px solid var(--line);border-radius:8px;padding:3px 6px;margin-left:8px"><option value="7" ${S.days===7?'selected':''}>7 天</option><option value="14" ${S.days===14?'selected':''}>14 天</option><option value="30" ${S.days===30?'selected':''}>30 天</option></select></span></div>
    <div class="chart">
      ${c.daily.map((d) => {
        const h = Math.round((d.quota_usd / maxQuota) * 100);
        return `<div class="col" title="${esc(d.date)}：${usd(d.quota_usd)}"><div class="val">${d.quota_usd > 0 ? usd(d.quota_usd) : ''}</div><div class="bar" style="height:${Math.max(2, h)}%"></div><div class="lbl">${esc(d.date.slice(5))}</div></div>`;
      }).join('')}
    </div>
  </div>

  <div class="card card-pad" style="margin-bottom:16px">
    <div class="card-title">按账号消耗（实时）</div>
    ${c.per_account.length ? `<div class="table-wrap"><table class="tbl">
      <thead><tr><th>平台 / 账号</th><th>通道</th><th>当前积分</th><th>请求数</th><th>Prompt Tokens</th><th>Completion Tokens</th><th>消耗（USD）</th><th>最近调用</th></tr></thead>
      <tbody>${c.per_account.map((x) => `<tr>
        <td><div class="strong">${esc(x.label)}</div><div class="muted">${esc(x.platform_name)}</div></td>
        <td class="mono">#${x.channel_id}</td>
        <td>${x.balance == null ? '—' : fmtNum(x.balance, 1)} <span class="muted">${esc(x.unit)}</span></td>
        <td>${x.requests}</td><td>${fmtNum(x.prompt_tokens)}</td><td>${fmtNum(x.completion_tokens)}</td>
        <td class="strong">${usd(x.quota_usd)}</td>
        <td class="muted">${x.last_at ? esc(tsShort(x.last_at)) : '—'}</td>
      </tr>`).join('')}</tbody>
    </table></div>` : '<div class="empty">还没有已输出 API 的账号</div>'}
  </div>

  <div class="card card-pad">
    <div class="card-title">最近调用明细</div>
    ${c.recent.length ? `<div class="table-wrap"><table class="tbl">
      <thead><tr><th>时间</th><th>模型</th><th>平台 / 账号</th><th>Prompt</th><th>Completion</th><th>消耗</th><th>令牌</th></tr></thead>
      <tbody>${c.recent.map((r) => `<tr>
        <td class="muted">${esc(tsShort(r.created_at))}</td>
        <td class="strong">${esc(r.model || '')}</td>
        <td>${esc(r.platform_name || '')} ${esc(r.account_label || r.channel_name || '# ' + r.channel)}</td>
        <td>${r.prompt_tokens}</td><td>${r.completion_tokens}</td>
        <td>${usd(r.quota_usd)}</td><td class="muted">${esc(r.token_name || '')}</td>
      </tr>`).join('')}</tbody>
    </table></div>` : '<div class="empty">暂无调用记录</div>'}
  </div>`;
  const rs = $('#rangeSel');
  if (rs) rs.addEventListener('change', async (e) => { S.days = Number(e.target.value); S.consumption = await api('GET', '/api/consumption?days=' + S.days); renderConsumption(); });
}

/* ───────── 日志 ───────── */
function renderLogs() {
  const l = S.logs;
  if (!l) return;
  $('#pageRoot').innerHTML = `
  <div class="two-col">
    <div class="card card-pad">
      <div class="card-title">签到记录 <span class="right">最近 ${l.checkin_records.length} 条</span></div>
      ${l.checkin_records.length ? `<div class="table-wrap"><table class="tbl">
        <thead><tr><th>时间</th><th>账号</th><th>结果</th><th>积分</th><th>说明</th></tr></thead>
        <tbody>${l.checkin_records.map((r) => `<tr>
          <td class="muted">${esc(tsShort(r.ts))}</td>
          <td>${esc(r.label || ('账号#' + r.account_id))}</td>
          <td>${outcomePill(r.outcome)}</td>
          <td>${r.points ? '+'+esc(r.points) : '—'}</td>
          <td class="muted" style="max-width:280px;white-space:normal">${esc(r.message || '')}</td>
        </tr>`).join('')}</tbody>
      </table></div>` : '<div class="empty">暂无签到记录</div>'}
    </div>
    <div class="card card-pad">
      <div class="card-title">系统日志</div>
      <ul class="list-reset feed">
        ${l.logs.map((x) => `<li>
          <span class="t">${esc(tsShort(x.ts))}</span>
          <span class="msg"><span class="pill ${x.level === 'error' ? 'red' : (x.level === 'warn' ? 'amber' : 'gray')}">${esc(x.event)}</span> ${esc(x.message)}</span>
        </li>`).join('') || '<li class="empty">暂无日志</li>'}
      </ul>
    </div>
  </div>`;
}

/* ───────── 设置 ───────── */
function renderSettings() {
  const s = S.settings;
  if (!s) return;
  $('#pageRoot').innerHTML = `
  <div class="two-col">
    <div class="card card-pad">
      <div class="card-title">签到与连接设置</div>
      <div class="form-row">
        <div class="field"><label>每日自动签到时间（北京时间）</label><input id="setAutoTime" type="time" value="${esc(s.auto_checkin_time)}"></div>
        <div class="field"><label>自动签到开关</label><select id="setAutoEnabled"><option value="1" ${s.auto_checkin_enabled==='1'?'selected':''}>开启</option><option value="0" ${s.auto_checkin_enabled!=='1'?'selected':''}>关闭</option></select></div>
      </div>
      <div class="form-row">
        <div class="field"><label>余额定时同步间隔（分钟，0=关闭）</label><input id="setSyncMin" type="number" min="0" value="${esc(s.auto_sync_min)}"></div>
        <div class="field"><label>New API 管理账号</label><input id="setNewapiUser" value="${esc(s.newapi_user)}"></div>
      </div>
      <div class="field"><label>New API 内网地址（Hub 容器访问，如 http://aihub-new-api:3000）</label><input id="setNewapiUrl" value="${esc(s.newapi_url)}"></div>
      <div class="field"><label>New API 对外地址（浏览器/下游软件访问，如 http://127.0.0.1:18700）</label><input id="setNewapiPublic" value="${esc(s.newapi_public_url)}"></div>
      <div class="field"><label>New API 管理员密码（留空表示不修改）</label><input id="setNewapiPass" type="password" placeholder="已设置，留空保持不变"></div>
      <div class="field"><label>Hub 登录密码（留空表示不修改）</label><input id="setHubPass" type="password" placeholder="至少 6 位，留空保持不变"></div>
      <button class="btn primary" data-act="saveSettings">保存设置</button>
    </div>
    <div class="card card-pad">
      <div class="card-title">系统信息</div>
      <div class="kv">
        <div class="k">Hub 版本</div><div>${esc(s.version)}</div>
        <div class="k">签到引擎</div><div>${esc(s.engine)}（Node 桥接）</div>
        <div class="k">数据目录</div><div class="mono">${esc(s.data_dir)}</div>
        <div class="k">主令牌 ID</div><div>${esc(s.master_token_id || '未生成')}</div>
        <div class="k">Hub 对外地址</div><div>${esc(s.hub_public_url)}</div>
        <div class="k">Hub 内部地址</div><div class="mono">${esc(s.hub_internal_url)}</div>
      </div>
      <div class="note" style="margin-top:16px">
        <b>访问地址：</b>Hub = ${esc(s.hub_public_url)}；New API = ${esc(s.newapi_public_url)}<br>
        <b>账号说明：</b>Hub 登录账号可用 HUB_ADMIN_USER / HUB_ADMIN_PASSWORD 环境变量初始化；New API 管理员账号见 deploy/.env
      </div>
    </div>
  </div>`;
}

/* ───────── 弹窗：添加账号 ───────── */
function fieldHtml(f) {
  const req = f.required ? 'required' : '';
  if (f.type === 'textarea') return `<div class="field"><label>${esc(f.label)}${f.required ? ' *' : ''}</label><textarea name="f_${esc(f.key)}" placeholder="${esc(f.placeholder || '')}" ${req}></textarea></div>`;
  if (f.type === 'select') {
    const opts = (f.options || []).map((o) => `<option value="${esc(o)}" ${o === f.default ? 'selected' : ''}>${esc(o === 'cn' ? '国内版 (qoder.cn)' : (o === 'global' ? '国际版 (qoder.com)' : o))}</option>`).join('');
    return `<div class="field"><label>${esc(f.label)}${f.required ? ' *' : ''}</label><select name="f_${esc(f.key)}">${opts}</select></div>`;
  }
  return `<div class="field"><label>${esc(f.label)}${f.required ? ' *' : ''}</label><input name="f_${esc(f.key)}" type="${esc(f.type || 'text')}" placeholder="${esc(f.placeholder || '')}" autocomplete="off" ${req}></div>`;
}

async function openAddAccount(presetPlatform) {
  let platforms = S.platforms;
  if (!platforms.length) { platforms = (await api('GET', '/api/platforms')).items; S.platforms = platforms; }
  const options = platforms.filter((p) => p.id !== 'demo').map((p) => `<option value="${esc(p.id)}" ${presetPlatform === p.id ? 'selected' : ''}>${esc(p.name)}（${esc(CAT_NAMES[p.category] || p.category)}）</option>`).join('');
  const first = platforms.find((p) => p.id === presetPlatform) || platforms.find((p) => p.id !== 'demo');
  S.modal = { type: 'add', platform: first };
  renderModal(`
    <div class="modal-head"><h3>添加平台账号</h3><button class="x-btn" data-act="closeModal">✕</button></div>
    <div class="modal-body">
      <div class="field"><label>选择平台模块</label><select id="addPlatform">${options}</select></div>
      <div id="addFormBody"></div>
    </div>
    <div class="modal-foot"><button class="btn ghost" data-act="closeModal">取消</button><button class="btn primary" data-act="submitAdd">保存账号</button></div>`);
  fillAddForm(first);
  $('#addPlatform').addEventListener('change', (e) => {
    S.modal.platform = platforms.find((p) => p.id === e.target.value);
    fillAddForm(S.modal.platform);
  });
}

function fillAddForm(p) {
  if (!p) return;
  const canCheckin = p.checkin_supported;
  const extra = p.id === 'demo' ? '' : '';
  const fields = (p.fields || []).map(fieldHtml).join('') || '<div class="note">该平台模块当前无需手动填写凭据（可先保存账号，后续通过客户端登录态/挂载对接）。</div>';
  $('#addFormBody').innerHTML = `
    <div class="note">
      <b>${esc(p.name)}</b> · ${esc(p.reward || '')}<br>
      ${p.login_url ? `登录入口：<a href="${esc(p.login_url)}" target="_blank" rel="noopener">${esc(p.login_url)}</a><br>` : ''}
      <span>${esc(p.credential_note || '')}</span><br>
      <span class="pill ${canCheckin ? 'green' : 'amber'}" style="margin-top:6px">${canCheckin ? '自动签到已支持（dsh-checkin-all 引擎）' : '自动签到待登录后调试'}</span>
      ${modePill(p.api_mode)}
    </div>
    <div class="field"><label>账号备注名 *</label><input id="addLabel" placeholder="比如：主号 / 小号" value="${esc((p.short || p.name) + '主号')}"></div>
    ${fields}${extra}`;
}

async function submitAdd() {
  const p = S.modal && S.modal.platform;
  if (!p) return;
  const label = ($('#addLabel') && $('#addLabel').value || '').trim();
  const creds = {};
  (p.fields || []).forEach((f) => {
    const el = document.querySelector(`[name="f_${f.key}"]`);
    if (el && el.value.trim()) creds[f.key] = el.value.trim();
  });
  try {
    await api('POST', '/api/accounts', { platform: p.id, label, creds });
    toast(`已添加 ${p.name} 账号`, 'ok');
    closeModal();
    await loadPage(S.page === 'overview' ? 'overview' : S.page);
  } catch (e) { toast(e.message, 'err'); }
}

/* ───────── 弹窗：平台模块详情 ───────── */
async function openPlatform(pid) {
  let platforms = S.platforms;
  if (!platforms.length) { platforms = (await api('GET', '/api/platforms')).items; S.platforms = platforms; }
  const p = platforms.find((x) => x.id === pid);
  if (!p) return;
  const accts = (await api('GET', '/api/accounts?platform_id=' + encodeURIComponent(pid))).items;
  const canCheckin = !!p.checkin_supported;
  const fields = (p.fields || []).map(fieldHtml).join('') || (p.auth_flow
    ? '<div class="note">该模块无需手动填写凭据：点上方授权登录按钮完成登录后会自动创建账号并写入凭据。</div>'
    : '<div class="note">该模块无需手动填写凭据（可先保存账号，后续通过客户端登录态/挂载对接）。</div>');
  const acctHtml = accts.map((a) => `
    <div class="card" style="padding:10px 12px;margin-bottom:8px">
      <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
        <b>${esc(a.label)}</b>${statusPill(a.status)}
        <span class="muted">积分：${a.balance == null ? '—' : fmtNum(a.balance, 1) + ' ' + esc(a.unit)}</span>
        ${a.exposed ? `<span class="pill green">通道 #${a.channel_id} · ${a.channel_models.length} 模型</span>` : ''}
        <span style="flex:1"></span>
        <button class="btn sm primary" data-act="${a.api_ready ? 'expose' : 'noop'}" data-id="${a.id}" ${a.api_ready ? '' : 'disabled'}>${a.exposed ? '更新 API' : '一键输出 API'}</button>
        <button class="btn sm ghost" data-act="accountSync" data-id="${a.id}">刷新</button>
        <button class="btn sm danger" data-act="accountDelete" data-id="${a.id}">删除</button>
      </div>
      ${a.status_msg ? `<div class="muted" style="margin-top:6px;font-size:12px">${esc(a.status_msg)}</div>` : ''}
      ${Object.keys(a.creds_preview || {}).length ? `<div class="muted" style="margin-top:4px;font-size:11.5px;font-family:monospace">${esc(Object.entries(a.creds_preview).map(([k, v]) => k + '=' + v).join('  '))}</div>` : ''}
    </div>`).join('') || '<div class="empty" style="padding:12px">该平台还没有账号</div>';
  let oauthHtml = '';
  if (p.auth_flow === 'minimax_device') {
    oauthHtml = `
      <div class="card" style="padding:12px 14px;margin-bottom:12px;background:#fff7ed;border:1px solid #fed7aa">
        <div class="card-title" style="margin-bottom:6px">MiniMax 设备码登录（国内站 · 自动保存凭据）</div>
        <div class="muted" style="font-size:12px;margin-bottom:8px">点「获取登录码」→ 打开验证链接，用国内站（account.minimax.cn）账号登录并输入登录码 → 本页每 3 秒自动检测，成功后自动创建账号并同步余额。</div>
        <div id="oauthStatus"></div>
        <button class="btn primary sm" data-act="oauthStart" data-pid="${esc(p.id)}">获取登录码</button>
      </div>`;
  } else if (p.auth_flow === 'officeace_oauth') {
    oauthHtml = `
      <div class="card" style="padding:12px 14px;margin-bottom:12px;background:#fef2f2;border:1px solid #fecaca">
        <div class="card-title" style="margin-bottom:6px">OfficeAce 华为云授权登录（OAuth · 自动保存临时密钥）</div>
        <div class="muted" style="font-size:12px;margin-bottom:8px">点「打开华为云授权页」→ 在浏览器用华为云账号登录并同意授权 → 本页每 3 秒自动检测授权结果，成功后自动创建账号（同一华为云项目再次登录会更新原账号）。</div>
        <div id="oauthStatus"></div>
        <button class="btn primary sm" data-act="oauthStart" data-pid="${esc(p.id)}">打开华为云授权页</button>
      </div>`;
  }
  stopOauthTimer();
  renderModal(`
    <div class="modal-head">
      <h3><span class="pf-icon" style="display:inline-flex;width:26px;height:26px;font-size:11px;vertical-align:middle;margin-right:8px;background:${esc(pfColor(p))}">${esc(iconText(p.name))}</span>${esc(p.name)} <span class="muted" style="font-weight:500;font-size:12px">· ${esc(p.vendor || '')}</span></h3>
      <button class="x-btn" data-act="closeModal">✕</button>
    </div>
    <div class="modal-body">
      <div class="note" style="margin-bottom:12px">
        <b>每日权益：</b>${esc(p.reward || '')}<br>
        ${p.login_url ? `<b>登录入口：</b><a href="${esc(p.login_url)}" target="_blank" rel="noopener">${esc(p.login_url)}</a><br>` : ''}
        <b>凭据获取：</b>${esc(p.credential_note || '')}<br>
        <span class="pill ${canCheckin ? 'green' : 'amber'}" style="margin-top:6px">${canCheckin ? '自动签到已支持（dsh-checkin-all 引擎）' : '自动签到待登录后调试'}</span>
        ${modePill(p.api_mode)} <span class="pill">${esc(p.unit || '')}</span>
      </div>
      ${oauthHtml}
      <div class="card-title" style="margin-bottom:8px">已有账号（${accts.length}）
        ${canCheckin ? `<span class="right"><button class="btn sm primary" data-act="platformCheckin" data-pid="${esc(p.id)}">该平台全部签到</button></span>` : ''}
      </div>
      ${acctHtml}
      <div class="card-title" style="margin:16px 0 8px">添加账号到本模块</div>
      <div class="field"><label>账号备注名 *</label><input id="addLabel" value="${esc((p.short || p.name) + '主号')}"></div>
      ${fields}
    </div>
    <div class="modal-foot"><button class="btn ghost" data-act="closeModal">关闭</button><button class="btn primary" data-act="submitAddInPlatform" data-pid="${esc(p.id)}">保存账号</button></div>`);
}

/* ───────── 弹窗：一键输出 API ───────── */
async function openExpose(accountId) {
  const accts = S.accounts.length ? S.accounts : (await api('GET', '/api/accounts')).items;
  let a = accts.find((x) => x.id === accountId);
  if (!a) { const r = await api('GET', '/api/accounts'); a = r.items.find((x) => x.id === accountId); }
  if (!a) { toast('账号不存在', 'err'); return; }
  const platform = (S.platforms.length ? S.platforms : (await api('GET', '/api/platforms')).items).find((p) => p.id === a.platform_id) || {};
  const defaultModels = (a.channel_models && a.channel_models.length ? a.channel_models : (platform.models || [])).join(',');
  const ctype = Number(platform.newapi_channel_type || 1);
  const hint = a.api_mode === 'native'
    ? (ctype !== 1
      ? `专用协议渠道：New API 将以 type=${ctype}（智谱 ZhipuV4）创建渠道，Base URL = ${platform.base_url || 'https://open.bigmodel.cn'}（请求路径 /api/paas/v4/chat/completions，不是 /v1）；模型名请按智谱控制台「模型广场」里的可用模型填写（英文逗号分隔），留空则使用默认列表。`
      : '使用该账号的 API Key 在 New API 创建独立渠道（OpenAI 兼容，type=1）；模型留空则自动向上游 /v1/models 拉取。')
    : '演示适配器：New API → Hub /adapter/demo → demo-credit-model（每次调用扣 1 演示积分）。';
  renderModal(`
    <div class="modal-head"><h3>一键输出 API · ${esc(a.platform_name)} / ${esc(a.label)}</h3><button class="x-btn" data-act="closeModal">✕</button></div>
    <div class="modal-body">
      <div class="note">${esc(hint)}</div>
      <div class="field"><label>模型列表（英文逗号分隔，留空=自动探测 / 使用默认）</label>
        <textarea id="exposeModels" placeholder="例如：claude-sonnet-4-5,gpt-4o-mini">${esc(defaultModels)}</textarea>
      </div>
      <div class="muted" style="font-size:12px">输出后可在 New API 控制台看到渠道「hub:${esc(a.platform_id)}:${esc(a.label)}」，下游软件使用「API 输出」页的 Base + Key 即可调用。</div>
    </div>
    <div class="modal-foot"><button class="btn ghost" data-act="closeModal">取消</button><button class="btn primary" data-act="doExpose" data-id="${a.id}">创建 / 更新 API 通道</button></div>`);
}

/* ───────── 弹窗基础 ───────── */
function renderModal(inner) {
  $('#modalRoot').innerHTML = `<div class="modal-mask" data-act="maskClose"><div class="modal" data-stop="1">${inner}</div></div>`;
}
function closeModal() { stopOauthTimer(); $('#modalRoot').innerHTML = ''; S.modal = null; }

/* ───────── 特殊平台授权登录（MiniMax 设备码 / OfficeAce 华为云 OAuth） ───────── */
let oauthTimer = null;
function stopOauthTimer() { if (oauthTimer) { clearInterval(oauthTimer); oauthTimer = null; } }

async function startOauthFlow(pid, el) {
  stopOauthTimer();
  const box = $('#oauthStatus');
  await withBtn(el, async () => {
    const r = await api('POST', `/api/platforms/${pid}/login/start`, {});
    if (pid === 'minimax') {
      const url = r.verification_url || r.verification_uri || '';
      box.innerHTML = `<div class="note" style="background:#fff"><div>登录码：<b style="font-size:22px;letter-spacing:3px;font-family:monospace">${esc(r.user_code || '')}</b></div>
        ${url ? `<div style="margin-top:6px">验证链接：<a href="${esc(url)}" target="_blank" rel="noopener">${esc(url)}</a></div>` : ''}
        <div class="muted" id="oauthLeft" style="margin-top:6px">等待授权中…（约 ${Math.round((r.expires_in || 300) / 60)} 分钟内有效）</div></div>`;
      toast('已生成登录码，请打开验证链接完成登录', 'ok');
    } else {
      if (r.url) window.open(r.url, '_blank', 'noopener');
      box.innerHTML = `<div class="note" style="background:#fff">已请求打开华为云授权页（若被浏览器拦截，请<a href="${esc(r.url || '')}" target="_blank" rel="noopener">点此手动打开</a>）。登录并同意授权后本页会自动完成。<div class="muted" id="oauthLeft" style="margin-top:6px">等待授权中…</div></div>`;
      toast('已发起华为云授权，请在弹出的页面登录并同意', 'ok');
    }
    let ticks = 0;
    oauthTimer = setInterval(async () => {
      ticks += 1;
      if (ticks > 160 || !document.body.contains(box)) { stopOauthTimer(); return; }
      try {
        const p = await api('POST', `/api/platforms/${pid}/login/poll`, {});
        if (p.status === 'pending') {
          const t = box.querySelector('#oauthLeft');
          if (t && p.seconds_left != null) t.textContent = `等待授权中…剩余约 ${p.seconds_left} 秒`;
          return;
        }
        stopOauthTimer();
        if (p.status === 'ok') {
          const lbl = (p.account && p.account.label) || '';
          box.innerHTML = `<div class="note" style="background:#ecfdf5"><b>✅ 授权成功</b>，已保存凭据并创建账号「${esc(lbl)}」。可关闭本窗口，在账号列表里点「立即签到」。</div>`;
          toast(`授权登录成功：${lbl}`, 'ok');
          try { S.platforms = (await api('GET', '/api/platforms')).items; } catch (e) { /* ignore */ }
          await loadPage(S.page);
          await openPlatform(pid);
        } else if (p.status === 'expired') {
          box.innerHTML = `<div class="note" style="background:#fff7ed">登录码已过期，请重新点击上方按钮获取。</div>`;
        } else if (p.status === 'denied') {
          box.innerHTML = `<div class="note" style="background:#fef2f2">授权被拒绝，请重新发起授权。</div>`;
        } else {
          box.innerHTML = `<div class="note">状态：${esc(p.message || p.status || '未知')}</div>`;
        }
      } catch (e) { /* 单次轮询失败忽略，等待下一轮 */ }
    }, 3000);
  });
}

/* ───────── 动作 ───────── */
async function withBtn(el, fn) {
  if (el && el.disabled) return;
  const old = el ? el.innerHTML : '';
  if (el) { el.disabled = true; el.innerHTML = '<span class="spin"></span>处理中'; }
  try { await fn(); }
  catch (e) { toast(e.message, 'err'); }
  finally { if (el && document.body.contains(el)) { el.disabled = false; el.innerHTML = old; } }
}

async function doCheckinAll(el) {
  await withBtn(el, async () => {
    const r = await api('POST', '/api/checkin/run', {});
    const results = r.results || [];
    const okN = results.reduce((s, x) => s + (x.results || []).filter((y) => y.ok).length, 0);
    const failN = results.reduce((s, x) => s + (x.results || []).filter((y) => !y.ok).length, 0);
    toast(`签到完成：成功 ${okN}，失败/未登录 ${failN}`, failN ? '' : 'ok');
    await loadPage(S.page);
  });
}

async function doSyncChannels(el) {
  await withBtn(el, async () => {
    const r = await api('POST', '/api/api-access/sync', {});
    const ok = (r.results || []).filter((x) => x.ok).length;
    const bad = (r.results || []).filter((x) => !x.ok);
    toast(`通道同步完成：成功 ${ok}，失败 ${bad.length}${bad.length ? '（' + bad[0].error + '）' : ''}`, bad.length ? '' : 'ok');
    if (S.page === 'api') { S.apiAccess = await api('GET', '/api/api-access'); renderApi(); }
    else await loadPage(S.page);
  });
}

async function doCheckinAccount(id, el) {
  await withBtn(el, async () => {
    const r = await api('POST', `/api/accounts/${id}/checkin`, {});
    const res = (r.results || [])[0] || {};
    toast(res.ok ? `签到完成：${res.message || '成功'}` : `签到未成功：${res.message || '请检查凭据'}`, res.ok ? 'ok' : '');
    await closeAndRefresh();
  });
}

async function doSyncAccount(id, el) {
  await withBtn(el, async () => {
    const r = await api('POST', `/api/accounts/${id}/sync`, {});
    toast(`余额已同步：${fmtNum(r.balance, 1)} ${r.unit || ''}`, 'ok');
    await closeAndRefresh();
  });
}

async function doDeleteAccount(id, el) {
  if (!confirm('确定删除该账号吗？对应的 New API 渠道与引擎凭据也会一并移除。')) return;
  await withBtn(el, async () => {
    await api('DELETE', `/api/accounts/${id}`);
    toast('账号已删除', 'ok');
    await closeAndRefresh();
  });
}

async function doExpose(id, el, models) {
  await withBtn(el, async () => {
    const r = await api('POST', `/api/accounts/${id}/expose`, models ? { models } : {});
    toast(`已${r.action === 'created' ? '创建' : '更新'}通道 #${r.channel_id}，模型 ${r.models.length} 个`, 'ok');
    closeModal();
    S.showKey = false;
    if (S.page === 'api') { S.apiAccess = await api('GET', '/api/api-access'); renderApi(); }
    else await loadPage(S.page);
  });
}

async function doUnexpose(id, el) {
  if (!confirm('移除该账号在 New API 中的渠道？（不影响账号本身）')) return;
  await withBtn(el, async () => {
    await api('DELETE', `/api/accounts/${id}/expose`);
    toast('已移除 API 通道', 'ok');
    await loadPage(S.page);
  });
}

async function doTestCall(el) {
  const model = $('#demoModel') ? $('#demoModel').value : '';
  const prompt = $('#demoPrompt') ? $('#demoPrompt').value : '';
  await withBtn(el, async () => {
    try {
      const r = await api('POST', '/api/test/demo-call', { model, prompt });
      S.demoResult = r;
    } catch (e) {
      S.demoResult = { ok: false, error: e.message };
    }
    renderApi();
    if (S.demoResult.ok) toast('自测调用成功，消耗已记账', 'ok'); else toast('自测调用失败', 'err');
  });
}

async function closeAndRefresh() {
  closeModal();
  await loadPage(S.page);
}

/* ───────── 事件委托 ───────── */
document.addEventListener('click', async (e) => {
  const nav = e.target.closest('#nav .nav-item');
  if (nav) { go(nav.dataset.page); return; }
  const el = e.target.closest('[data-act]');
  if (!el) return;
  const act = el.dataset.act;
  const id = Number(el.dataset.id || 0);
  try {
    if (act === 'closeModal') { closeModal(); return; }
    if (act === 'maskClose' && e.target === el) { closeModal(); return; }
    if (act === 'goApi') { go('api'); return; }
    if (act === 'goPlatforms') { go('platforms'); return; }
    if (act === 'goConsumption') { go('consumption'); return; }
    if (act === 'checkinAll') { await doCheckinAll(el); return; }
    if (act === 'syncChannels') { await doSyncChannels(el); return; }
    if (act === 'openAddAccount') { await openAddAccount(); return; }
    if (act === 'submitAdd') { await submitAdd(); return; }
    if (act === 'submitAddInPlatform') {
      const pid = el.dataset.pid;
      const p = S.platforms.find((x) => x.id === pid);
      S.modal = { platform: p };
      await submitAdd();
      return;
    }
    if (act === 'openPlatform') { await openPlatform(el.dataset.pid); return; }
    if (act === 'oauthStart') { await startOauthFlow(el.dataset.pid, el); return; }
    if (act === 'pfFilter') { S.pfFilter = el.dataset.filter; renderPlatforms(); return; }
    if (act === 'platformCheckin') {
      const pid = el.dataset.pid;
      await withBtn(el, async () => {
        const r = await api('POST', `/api/platforms/${pid}/checkin`, {});
        const res = r.results || [];
        const okN = res.filter((x) => x.ok).length;
        toast(`签到完成：成功 ${okN}/${res.length}`, okN ? 'ok' : '');
        await closeModal(); await loadPage(S.page);
      });
      return;
    }
    if (act === 'accountCheckin') { await doCheckinAccount(id, el); return; }
    if (act === 'accountSync') { await doSyncAccount(id, el); return; }
    if (act === 'accountDelete') { await doDeleteAccount(id, el); return; }
    if (act === 'expose') { await openExpose(id); return; }
    if (act === 'doExpose') {
      const models = $('#exposeModels') ? $('#exposeModels').value.trim() : '';
      await doExpose(id, el, models);
      return;
    }
    if (act === 'unexpose') { await doUnexpose(id, el); return; }
    if (act === 'testCall') { await doTestCall(el); return; }
    if (act === 'toggleKey') { S.showKey = !S.showKey; renderApi(); return; }
    if (act === 'rotateToken') {
      if (!confirm('轮换后旧 Key 将立即失效，确定继续？')) return;
      await withBtn(el, async () => {
        S.apiAccess = await api('POST', '/api/api-access/token', {});
        toast('主令牌已轮换', 'ok'); renderApi();
      });
      return;
    }
    if (act === 'copy') {
      const text = el.dataset.copy || '';
      try { await navigator.clipboard.writeText(text); toast('已复制到剪贴板', 'ok'); }
      catch (err) { prompt('请手动复制：', text); }
      return;
    }
    if (act === 'logout') {
      await api('POST', '/api/logout', {});
      location.reload(); return;
    }
    if (act === 'addDemo') {
      await withBtn(el, async () => {
        const existing = (S.accounts.length ? S.accounts : (await api('GET', '/api/accounts')).items).find((a) => a.platform_id === 'demo');
        if (existing) { toast('演示账号已存在：' + existing.label, ''); await loadPage(S.page); return; }
        await api('POST', '/api/accounts', { platform: 'demo', label: '演示账号', creds: {} });
        toast('演示账号已创建（初始 1000 演示积分）', 'ok');
        if (!S.accounts.length) { S.accounts = (await api('GET', '/api/accounts')).items; }
        await loadPage(S.page);
      });
      return;
    }
    if (act === 'saveSettings') {
      await withBtn(el, async () => {
        const body = {
          auto_checkin_time: $('#setAutoTime').value,
          auto_checkin_enabled: $('#setAutoEnabled').value,
          auto_sync_min: $('#setSyncMin').value,
          newapi_url: $('#setNewapiUrl').value.trim(),
          newapi_public_url: $('#setNewapiPublic').value.trim(),
          newapi_user: $('#setNewapiUser').value.trim(),
        };
        const pw = $('#setNewapiPass').value.trim();
        if (pw) body.newapi_password = pw;
        const hp = $('#setHubPass').value.trim();
        if (hp) {
          if (hp.length < 6) { toast('Hub 新密码至少 6 位', 'err'); return; }
          body.hub_new_password = hp;
        }
        await api('PATCH', '/api/settings', body);
        toast('设置已保存', 'ok');
        await loadPage('settings');
      });
      return;
    }
  } catch (err) {
    toast(err.message, 'err');
  }
});

document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeModal(); });

/* ───────── 初始化 ───────── */
(async function init() {
  try {
    const s = await api('GET', '/api/session');
    if (s.authed) { S.user = s.user; showApp(); await boot(); }
    else showLogin();
  } catch (e) { showLogin(); }
})();