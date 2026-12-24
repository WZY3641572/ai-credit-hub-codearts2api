# -*- coding: utf-8 -*-
"""AI Credits Hub 平台模块目录。

每个平台 = 一个功能模块（module），声明：
- 签到引擎映射（dsh-checkin-all provider 或 None 待接入）
- 凭据字段（前端据此渲染「添加账号」表单）
- 每日权益说明、登录入口、API 输出模式（native 原生 API / adapter 适配器 / pending 待调试）
"""

D = "https://github.com/AIcivilization/dsh-checkin-all"

PLATFORMS = [
    # ───────────────────────── AI 编程 / 办公客户端（dsh-checkin-all 引擎已支持） ─────────────────────────
    {
        "id": "doubao", "name": "豆包", "short": "豆包", "vendor": "字节跳动", "color": "#3b82f6",
        "category": "assistant", "unit": "额度",
        "reward": "「天天领额度」每日签到约 200 额度（周一翻倍 400）",
        "engine_id": "doubao", "api_mode": "pending", "multi_account": True,
        "login_url": "https://www.doubao.com/chat/",
        "credential_note": "浏览器登录 doubao.com 后复制 Cookie（需含 sessionid）。仅支持个人账号；企业/工作号报 710010702。",
        "fields": [{"key": "cookie", "label": "登录 Cookie", "type": "textarea", "required": True, "placeholder": "sessionid=...; ..."}],
        "models": [], "base_url": "",
    },
    {
        "id": "buddy", "name": "腾讯 WorkBuddy", "short": "WorkBuddy", "vendor": "腾讯", "color": "#06b6d4",
        "category": "coding", "unit": "积分",
        "reward": "每日签到 100 积分 + 连续签到活动（另有注册 2000、每月 500 自动到账）",
        "engine_id": "buddy", "api_mode": "pending", "multi_account": True,
        "login_url": "https://www.workbuddy.cn/",
        "credential_note": "WorkBuddy 客户端登录后从授权页/登录态取 access_token（JWT），可选填 user_id 作为备注绑定。",
        "fields": [
            {"key": "access_token", "label": "access_token", "type": "textarea", "required": True, "placeholder": "登录态 access_token"},
            {"key": "user_id", "label": "user_id（可选）", "type": "text", "required": False, "placeholder": "账号唯一标识"},
        ],
        "models": [], "base_url": "",
    },
    {
        "id": "buddy-intl", "name": "WorkBuddy 国际版", "short": "WorkBuddy 国际", "vendor": "腾讯", "color": "#0891b2",
        "category": "coding", "unit": "积分",
        "reward": "国际版每日活跃奖励（以活动页为准）",
        "engine_id": "buddy-intl", "api_mode": "pending", "multi_account": True,
        "login_url": "https://www.workbuddy.ai/",
        "credential_note": "在 workbuddy.ai 授权页登录后取 access_token。",
        "fields": [
            {"key": "access_token", "label": "access_token", "type": "textarea", "required": True, "placeholder": "登录态 access_token"},
            {"key": "user_id", "label": "user_id（可选）", "type": "text", "required": False, "placeholder": ""},
        ],
        "models": [], "base_url": "",
    },
    {
        "id": "trae", "name": "Trae CN", "short": "Trae", "vendor": "字节跳动", "color": "#ef4444",
        "category": "coding", "unit": "积分",
        "reward": "每日签到 50 积分（会员 150；注册 1000、每月 500 自动到账）",
        "engine_id": "trae", "api_mode": "pending", "multi_account": True,
        "login_url": "https://www.trae.cn/",
        "credential_note": "从 Trae CN 客户端/CLI 取 Cloud-IDE-JWT token（~/.trae-cn/trae-jwt-token 或客户端登录态）。签到按设备每天一次。",
        "fields": [{"key": "token", "label": "Cloud-IDE-JWT token", "type": "textarea", "required": True, "placeholder": "eyJhbGciOi..."}],
        "models": [], "base_url": "",
    },
    {
        "id": "qoder", "name": "Qoder", "short": "Qoder", "vendor": "阿里", "color": "#8b5cf6",
        "category": "coding", "unit": "积分",
        "reward": "每日 100 Credits（北京时间 10:00 刷新，30 天有效；以账号活动资格为准）",
        "engine_id": "qoder", "api_mode": "pending", "multi_account": True,
        "login_url": "https://qoder.cn/account/integrations",
        "credential_note": "在 Qoder 集成页创建个人访问令牌（PAT）。国内版/国际版分别选择区域。",
        "fields": [
            {"key": "pat", "label": "个人访问令牌 PAT", "type": "password", "required": True, "placeholder": "qoder_pat_..."},
            {"key": "region", "label": "区域", "type": "select", "required": True, "options": ["cn", "global"], "default": "cn"},
        ],
        "models": [], "base_url": "",
    },
    {
        "id": "minimax", "name": "MiniMax Code", "short": "MiniMax", "vendor": "MiniMax", "color": "#f97316",
        "category": "coding", "unit": "分",
        "reward": "每日领取（基础 400，第 4/7 天 1000）",
        "engine_id": "minimax", "api_mode": "pending", "multi_account": False,
        "login_url": "https://code.minimax.cn/about", "auth_flow": "minimax_device",
        "credential_note": "点下方「获取登录码」→ 打开验证链接登录国内站（account.minimax.cn）并输入登录码，Hub 会自动保存凭据（签到只认国内站 prod/cn 凭据）；也可把本机 ~/.minimax/auth/prod/cn/mcode-public/ 的 auth.json、auth-state.json 复制到 deploy/hub-data/minimax/auth/prod/cn/mcode-public/。",
        "fields": [],
        "models": [], "base_url": "",
    },
    {
        "id": "lingxi", "name": "WPS 灵犀", "short": "灵犀", "vendor": "金山办公", "color": "#e11d48",
        "category": "assistant", "unit": "智点",
        "reward": "每日 100 智点，连续签到第 7 天起 200 智点（断签清零）",
        "engine_id": "lingxi", "api_mode": "pending", "multi_account": True,
        "login_url": "https://lingxi.wps.cn/",
        "credential_note": "浏览器登录灵犀后，从 Cookie 中取 wps_sid 的值粘贴。",
        "fields": [{"key": "wps_sid", "label": "wps_sid", "type": "textarea", "required": True, "placeholder": "Cookie 中 wps_sid 的值"}],
        "models": [], "base_url": "",
    },
    {
        "id": "dumate", "name": "百度 DuMate（搭子）", "short": "搭子", "vendor": "百度", "color": "#2563eb",
        "category": "assistant", "unit": "积分",
        "reward": "双端签到：网页端 200 + 客户端 300 = 每日 500 积分（限时活动）",
        "engine_id": "dumate", "api_mode": "pending", "multi_account": True,
        "login_url": "https://dumate.baidu.com/",
        "credential_note": "复制 console.bce.baidu.com 的完整 Cookie 串（必须含 bce-user-info；解密后的 cookie 串可直接粘贴）。",
        "fields": [{"key": "cookie", "label": "完整 Cookie 串", "type": "textarea", "required": True, "placeholder": "bce-user-info=...; ..."}],
        "models": [], "base_url": "",
    },
    {
        "id": "astudio", "name": "AStudio（讯飞星火）", "short": "AStudio", "vendor": "科大讯飞", "color": "#0ea5e9",
        "category": "coding", "unit": "积分",
        "reward": "每日登录积分自动到账（按套餐发放）",
        "engine_id": "astudio", "api_mode": "pending", "multi_account": True,
        "login_url": "https://agent.xfyun.cn/",
        "credential_note": "取 AStudio 登录态文件 astron-session.json 中的 accountId / token / ssoSessionId 三项。",
        "fields": [
            {"key": "accountId", "label": "accountId", "type": "text", "required": True, "placeholder": ""},
            {"key": "token", "label": "token", "type": "textarea", "required": True, "placeholder": ""},
            {"key": "ssoSessionId", "label": "ssoSessionId", "type": "text", "required": True, "placeholder": ""},
        ],
        "models": [], "base_url": "",
    },
    {
        "id": "codearts", "name": "华为 CodeArts（码道）", "short": "CodeArts", "vendor": "华为云", "color": "#dc2626",
        "category": "coding", "unit": "积分",
        "reward": "每日 50 积分（AK/SK 签名直连策略中心）",
        "engine_id": "codearts", "api_mode": "pending", "multi_account": True,
        "login_url": "https://codearts.huaweicloud.com/",
        "credential_note": "可粘贴华为云临时凭据 access_key_id / secret_access_key / security_token（约 2 小时有效，过期需重取）。",
        "fields": [
            {"key": "access_key_id", "label": "access_key_id", "type": "text", "required": True, "placeholder": ""},
            {"key": "secret_access_key", "label": "secret_access_key", "type": "password", "required": True, "placeholder": ""},
            {"key": "security_token", "label": "security_token（可选）", "type": "textarea", "required": False, "placeholder": ""},
        ],
        "models": [], "base_url": "",
    },
    {
        "id": "xiaohuanxiong", "name": "商汤小浣熊", "short": "小浣熊", "vendor": "商汤", "color": "#14b8a6",
        "category": "assistant", "unit": "积分",
        "reward": "每日 300 积分（当天登录过有效期延长到 7 天）",
        "engine_id": "xiaohuanxiong", "api_mode": "pending", "multi_account": True,
        "login_url": "https://xiaohuanxiong.com/",
        "credential_note": "浏览器登录后复制 Cookie 里的 xhx_token 值（约 30 天有效）。",
        "fields": [{"key": "token", "label": "xhx_token", "type": "textarea", "required": True, "placeholder": ""}],
        "models": [], "base_url": "",
    },
    {
        "id": "teleagent", "name": "天翼 AI（TeleAgent）", "short": "TeleAgent", "vendor": "中国电信", "color": "#6366f1",
        "category": "assistant", "unit": "积分",
        "reward": "每日签到积分（以站内活动为准）",
        "engine_id": "teleagent", "api_mode": "pending", "multi_account": True,
        "login_url": "https://www.teleagent.cn/",
        "credential_note": "浏览器登录后复制完整 Cookie（含 operationToken）。",
        "fields": [{"key": "cookie", "label": "登录 Cookie", "type": "textarea", "required": True, "placeholder": "operationToken=...; ..."}],
        "models": [], "base_url": "",
    },
    {
        "id": "officeace", "name": "OfficeAce（华为云）", "short": "OfficeAce", "vendor": "华为云", "color": "#b91c1c",
        "category": "assistant", "unit": "积分",
        "reward": "每日登录积分（实验性支持，以华为云活动为准）",
        "engine_id": "officeace", "api_mode": "pending", "multi_account": True,
        "login_url": "https://www.huaweicloud.com/", "auth_flow": "officeace_oauth", "panel_balance": False,
        "credential_note": "点下方「打开华为云授权页」→ 用华为云账号登录并同意授权 → Hub 自动按 state 取回授权码、换取临时密钥并保存账号（每登录一次可加一个账号，同一华为云项目会更新原账号；续期令牌只能用一次，请勿把凭据复制到别处）。",
        "fields": [],
        "models": [], "base_url": "",
    },
    {
        "id": "lobsterai", "name": "有道 LobsterAI", "short": "LobsterAI", "vendor": "网易有道", "color": "#f59e0b",
        "category": "assistant", "unit": "积分",
        "reward": "每日签到积分（以站内活动为准）",
        "engine_id": "lobsterai", "api_mode": "pending", "multi_account": True,
        "login_url": "https://lobsterai.youdao.com/",
        "credential_note": "在 lobsterai.youdao.com 登录后取访问令牌（token / refreshToken）。",
        "fields": [
            {"key": "token", "label": "token", "type": "textarea", "required": True, "placeholder": ""},
            {"key": "refreshToken", "label": "refreshToken（可选）", "type": "textarea", "required": False, "placeholder": ""},
        ],
        "models": [], "base_url": "",
    },

    # ───────────────────────── 创作类（网页端每日登录赠积分，接口待登录后调试） ─────────────────────────
    {
        "id": "jimeng", "name": "即梦 AI", "short": "即梦", "vendor": "字节跳动", "color": "#a855f7",
        "category": "media", "unit": "积分",
        "reward": "每日首次登录赠送随机免费积分（常见约 60~120），当日 24:00 清零",
        "engine_id": None, "api_mode": "pending", "multi_account": True,
        "login_url": "https://jimeng.jianying.com/",
        "credential_note": "网页/客户端登录后 Cookie 可在后续调试阶段接入；当前模块已登记，签到接口待登录后抓包适配。",
        "fields": [{"key": "cookie", "label": "登录 Cookie（预留）", "type": "textarea", "required": False, "placeholder": "登录 jimeng.jianying.com 后的 Cookie"}],
        "models": [], "base_url": "",
    },
    {
        "id": "kling", "name": "可灵 AI", "short": "可灵", "vendor": "快手", "color": "#ec4899",
        "category": "media", "unit": "积分",
        "reward": "免费用户每月登录额度；订阅用户活动期每日登录积分（以官网规则为准）",
        "engine_id": None, "api_mode": "pending", "multi_account": True,
        "login_url": "https://app.klingai.com/",
        "credential_note": "网页登录后 Cookie 预留；签到接口待登录后抓包适配。",
        "fields": [{"key": "cookie", "label": "登录 Cookie（预留）", "type": "textarea", "required": False, "placeholder": ""}],
        "models": [], "base_url": "",
    },
    {
        "id": "hailuo", "name": "海螺 AI", "short": "海螺", "vendor": "MiniMax", "color": "#fb7185",
        "category": "media", "unit": "积分",
        "reward": "每日登录赠送免费额度（具体数量以 App/官网为准）",
        "engine_id": None, "api_mode": "pending", "multi_account": True,
        "login_url": "https://hailuoai.com/",
        "credential_note": "网页登录后 Cookie 预留；签到接口待登录后抓包适配。",
        "fields": [{"key": "cookie", "label": "登录 Cookie（预留）", "type": "textarea", "required": False, "placeholder": ""}],
        "models": [], "base_url": "",
    },

    # ───────────────────────── API 中转 / 福利站（签到送 API 额度，原生 OpenAI 兼容，可直接输出 API） ─────────────────────────
    {
        "id": "anyrouter", "name": "AnyRouter", "short": "AnyRouter", "vendor": "AI Coding 福利站", "color": "#22c55e",
        "category": "relay", "unit": "USD 额度",
        "reward": "每日签到领取 API 额度，北京时间 00:00 重置",
        "engine_id": None, "api_mode": "native", "multi_account": True,
        "login_url": "https://anyrouter.top/",
        "credential_note": "登录 anyrouter.top → 控制台创建 API Key（sk-...）粘贴；额度可在站点「钱包/日志」查看。",
        "fields": [
            {"key": "api_key", "label": "API Key（sk-...）", "type": "password", "required": True, "placeholder": "sk-..."},
            {"key": "cookie", "label": "签到 Cookie（可选，后续调试）", "type": "textarea", "required": False, "placeholder": ""},
        ],
        "base_url": "https://anyrouter.top", "models": [],
    },
    {
        "id": "agentrouter", "name": "AgentRouter", "short": "AgentRouter", "vendor": "AI Coding 福利站", "color": "#16a34a",
        "category": "relay", "unit": "USD 额度",
        "reward": "每日签到领取额度（该站需退出重登才发放，以站内规则为准）",
        "engine_id": None, "api_mode": "native", "multi_account": True,
        "login_url": "https://agentrouter.org/console",
        "credential_note": "登录 agentrouter.org → 控制台创建 API Key。",
        "fields": [
            {"key": "api_key", "label": "API Key", "type": "password", "required": True, "placeholder": "sk-..."},
            {"key": "cookie", "label": "签到 Cookie（可选，后续调试）", "type": "textarea", "required": False, "placeholder": ""},
        ],
        "base_url": "https://agentrouter.org", "models": [],
    },
    {
        "id": "xingchi", "name": "星驰 API 公益站", "short": "星驰API", "vendor": "AI Coding 福利站", "color": "#10b981",
        "category": "relay", "unit": "USD 额度",
        "reward": "每日签到领取额度，北京时间 00:00 重置",
        "engine_id": None, "api_mode": "native", "multi_account": True,
        "login_url": "https://xingchiapi.com/dashboard",
        "credential_note": "登录 xingchiapi.com → 创建 API Key 粘贴。",
        "fields": [
            {"key": "api_key", "label": "API Key", "type": "password", "required": True, "placeholder": "sk-..."},
            {"key": "cookie", "label": "签到 Cookie（可选，后续调试）", "type": "textarea", "required": False, "placeholder": ""},
        ],
        "base_url": "https://xingchiapi.com", "models": [],
    },
    {
        "id": "omniai", "name": "OmniAi", "short": "OmniAi", "vendor": "AI Coding 福利站", "color": "#059669",
        "category": "relay", "unit": "USD 额度",
        "reward": "每日签到领取额度，北京时间 00:00 重置",
        "engine_id": None, "api_mode": "native", "multi_account": True,
        "login_url": "https://sub.omniai.cc/custom/daily-checkin",
        "credential_note": "登录 sub.omniai.cc → 创建 API Key 粘贴。",
        "fields": [
            {"key": "api_key", "label": "API Key", "type": "password", "required": True, "placeholder": "sk-..."},
            {"key": "cookie", "label": "签到 Cookie（可选，后续调试）", "type": "textarea", "required": False, "placeholder": ""},
        ],
        "base_url": "https://sub.omniai.cc", "models": [],
    },
    {
        "id": "chatflows", "name": "ChatflowsAI", "short": "Chatflows", "vendor": "AI Coding 福利站", "color": "#34d399",
        "category": "relay", "unit": "USD 额度",
        "reward": "每日签到领取额度，北京时间 12:00 重置",
        "engine_id": None, "api_mode": "native", "multi_account": True,
        "login_url": "https://ai.chatflowsai.com/custom/daily-checkin",
        "credential_note": "登录 ai.chatflowsai.com → 创建 API Key 粘贴。",
        "fields": [
            {"key": "api_key", "label": "API Key", "type": "password", "required": True, "placeholder": "sk-..."},
            {"key": "cookie", "label": "签到 Cookie（可选，后续调试）", "type": "textarea", "required": False, "placeholder": ""},
        ],
        "base_url": "https://ai.chatflowsai.com", "models": [],
    },
    {
        "id": "qingxiang", "name": "轻享 AI", "short": "轻享AI", "vendor": "AI Coding 福利站", "color": "#059669",
        "category": "relay", "unit": "USD 额度",
        "reward": "每日签到，连签奖励逐日递增（Sub2API 会话）",
        "engine_id": None, "api_mode": "native", "multi_account": True,
        "login_url": "https://gogo.aiqingxiang.xyz/check-in",
        "credential_note": "登录 gogo.aiqingxiang.xyz → 创建 API Key 粘贴。",
        "fields": [
            {"key": "api_key", "label": "API Key", "type": "password", "required": True, "placeholder": "sk-..."},
            {"key": "cookie", "label": "签到 Cookie（可选，后续调试）", "type": "textarea", "required": False, "placeholder": ""},
        ],
        "base_url": "https://gogo.aiqingxiang.xyz", "models": [],
    },
    {
        "id": "apifuli", "name": "AI 福利站", "short": "AI福利站", "vendor": "AI Coding 福利站", "color": "#16a34a",
        "category": "relay", "unit": "USD 额度",
        "reward": "每日签到领取连签奖励并核对余额到账",
        "engine_id": None, "api_mode": "native", "multi_account": True,
        "login_url": "https://apifuli.com/checkin",
        "credential_note": "登录 apifuli.com → 创建 API Key 粘贴。",
        "fields": [
            {"key": "api_key", "label": "API Key", "type": "password", "required": True, "placeholder": "sk-..."},
            {"key": "cookie", "label": "签到 Cookie（可选，后续调试）", "type": "textarea", "required": False, "placeholder": ""},
        ],
        "base_url": "https://apifuli.com", "models": [],
    },
    {
        "id": "jarvis", "name": "贾维斯公益站", "short": "贾维斯", "vendor": "AI Coding 福利站", "color": "#22c55e",
        "category": "relay", "unit": "USD 额度",
        "reward": "每日签到领取连签额度 $300–$420（以站内为准）",
        "engine_id": None, "api_mode": "native", "multi_account": True,
        "login_url": "https://jarvisai.to/custom/perks",
        "credential_note": "登录 jarvisai.to → 创建 API Key 粘贴。",
        "fields": [
            {"key": "api_key", "label": "API Key", "type": "password", "required": True, "placeholder": "sk-..."},
            {"key": "cookie", "label": "签到 Cookie（可选，后续调试）", "type": "textarea", "required": False, "placeholder": ""},
        ],
        "base_url": "https://jarvisai.to", "models": [],
    },

    # ───────────────────────── 开放平台（原生 API Key，一键接入中转站） ─────────────────────────
    {
        "id": "zhipu", "name": "智谱 BigModel", "short": "智谱", "vendor": "智谱 AI", "color": "#4338ca",
        "category": "api", "unit": "余额",
        "reward": "开放平台按量计费/资源包；GLM 系列部分模型长期免费（清言 App 签到积分不可用于 API）",
        "engine_id": None, "api_mode": "native", "multi_account": True,
        "newapi_channel_type": 26,
        "login_url": "https://bigmodel.cn/usercenter/apikeys",
        "credential_note": "在 BigModel 控制台创建 API Key 粘贴（https://bigmodel.cn/usercenter/apikeys）。Hub 会自动用 New API 的「ZhipuV4」渠道类型（26，Base URL 固定 https://open.bigmodel.cn，实际请求 /api/paas/v4/chat/completions）创建渠道；点「更新 API」时的模型列表请按控制台「模型广场」里的可用模型名修改（如 glm-4.6、glm-4.5-air、glm-4-flash 等）。",
        "fields": [
            {"key": "api_key", "label": "API Key", "type": "password", "required": True, "placeholder": ""},
            {"key": "base_url", "label": "Base URL（一般无需修改）", "type": "text", "required": False, "placeholder": "https://open.bigmodel.cn"},
        ],
        "base_url": "https://open.bigmodel.cn", "models": ["glm-4.6", "glm-4.5", "glm-4.5-air", "glm-4-flash"],
    },
    {
        "id": "siliconflow", "name": "硅基流动 SiliconFlow", "short": "硅基流动", "vendor": "硅基流动", "color": "#7c3aed",
        "category": "api", "unit": "余额",
        "reward": "注册赠送体验额度；暂无每日签到（以官网为准）",
        "engine_id": None, "api_mode": "native", "multi_account": True,
        "login_url": "https://cloud.siliconflow.cn/account/ak",
        "credential_note": "在硅基流动控制台创建 API 密钥粘贴；base_url 默认 https://api.siliconflow.cn。",
        "fields": [
            {"key": "api_key", "label": "API 密钥", "type": "password", "required": True, "placeholder": "sk-..."},
            {"key": "base_url", "label": "Base URL（可选覆盖）", "type": "text", "required": False, "placeholder": "https://api.siliconflow.cn"},
        ],
        "base_url": "https://api.siliconflow.cn", "models": [],
    },
    {
        "id": "modelscope", "name": "魔搭 ModelScope", "short": "ModelScope", "vendor": "阿里巴巴", "color": "#4f46e5",
        "category": "api", "unit": "次/日",
        "reward": "每日 2000 次免费 API-Inference 调用（每日自动刷新，无需签到）",
        "engine_id": None, "api_mode": "native", "multi_account": True,
        "login_url": "https://modelscope.cn/my/myaccesstoken",
        "credential_note": "在魔搭「我的访问令牌」创建 SDK Token；base_url 为 https://api-inference.modelscope.cn/v1（New API 会自动拼接 /v1/...，此处只填域名）。",
        "fields": [
            {"key": "api_key", "label": "SDK Token", "type": "password", "required": True, "placeholder": ""},
            {"key": "base_url", "label": "Base URL（可选覆盖）", "type": "text", "required": False, "placeholder": "https://api-inference.modelscope.cn"},
        ],
        "base_url": "https://api-inference.modelscope.cn", "models": [],
    },

    # ───────────────────────── 系统自测模块 ─────────────────────────
    {
        "id": "demo", "name": "自测演示通道", "short": "演示", "vendor": "AI Credits Hub", "color": "#64748b",
        "category": "system", "unit": "积分",
        "reward": "每次签到 +100 演示积分，用于验证「签到 → 积分 → 中转站 → API 调用 → 消耗统计」全链路",
        "engine_id": None, "api_mode": "adapter", "multi_account": False,
        "login_url": "",
        "credential_note": "无需凭据，添加账号后可直接签到并一键输出 API（模型名 demo-credit-model）。",
        "fields": [],
        "base_url": "", "models": ["demo-credit-model"],
    },
]

PLATFORM_MAP = {p["id"]: p for p in PLATFORMS}


def public_platform(p):
    keys = ("id", "name", "short", "vendor", "color", "category", "unit", "reward", "engine_id",
            "api_mode", "multi_account", "login_url", "credential_note", "fields", "base_url", "models",
            "auth_flow", "newapi_channel_type")
    return {k: p.get(k) for k in keys}