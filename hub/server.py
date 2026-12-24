# -*- coding: utf-8 -*-
"""AI Credits Hub —— 集中管理 AI 平台签到/积分，并一键输出 OpenAI 兼容 API 的本地中枢。

仅使用 Python 标准库 + cryptography（Fernet）。
"""
import json
import os
import re
import secrets
import sys
import threading
import time
import traceback
import urllib.error
import urllib.parse
import urllib.request
from http.cookies import SimpleCookie
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, BASE_DIR)

from adapters import handle_adapter  # noqa: E402
from engine import Engine, EngineError  # noqa: E402
from newapi import NewAPIClient, NewAPIError, QUOTA_PER_UNIT  # noqa: E402
from platforms import PLATFORMS, PLATFORM_MAP, public_platform  # noqa: E402
from store import Store, mask_secret, now_cn, today_cn, ts_str  # noqa: E402

VERSION = "1.0.0"
STATIC_DIR = os.path.join(BASE_DIR, "static")
ENGINE_LABEL = "dsh-checkin-all 1.5.15"
DONE_OUTCOMES = {"claimed", "already_claimed", "no_task", "not_yet"}
LOGIN_OUTCOMES = {"needs_login", "to_claim"}


class ApiError(Exception):
    def __init__(self, message, code=400):
        super().__init__(message)
        self.message = message
        self.code = code


def _num(v, default=0.0):
    try:
        if v is None or v == "":
            return default
        return float(v)
    except Exception:
        return default


class App:
    def __init__(self):
        self.data_dir = os.environ.get("HUB_DATA_DIR", os.path.join(BASE_DIR, "data"))
        os.makedirs(self.data_dir, exist_ok=True)
        self.store = Store(self.data_dir)

        # 管理员账号（首次启动由环境变量初始化）
        if not self.store.get_setting("admin_pw_hash"):
            self.store.set_setting("admin_user", os.environ.get("HUB_ADMIN_USER", "admin"))
            self.store.set_setting("admin_pw_hash",
                                   Store.hash_password(os.environ.get("HUB_ADMIN_PASSWORD", "changeme-hub-password")))

        defaults = {
            "newapi_url": os.environ.get("NEWAPI_URL", "http://127.0.0.1:18700"),
            "newapi_public_url": os.environ.get("NEWAPI_PUBLIC_URL", "http://127.0.0.1:18700"),
            "newapi_user": os.environ.get("NEWAPI_ADMIN_USER", "admin"),
            "newapi_password": os.environ.get("NEWAPI_ADMIN_PASSWORD", "changeme-newapi-password"),
            "hub_public_url": os.environ.get("HUB_PUBLIC_URL", "http://127.0.0.1:18710"),
            "hub_internal_url": os.environ.get("HUB_INTERNAL_URL", "http://aihub-hub:18710"),
            "auto_checkin_time": os.environ.get("AUTO_CHECKIN_TIME", "09:00"),
            "auto_checkin_enabled": "1",
            "auto_sync_min": "60",
            "last_auto_checkin_date": "",
            "last_sync_ts": "0",
            "master_token_id": "",
            "master_token_key_enc": "",
            "master_token_name": "aihub-master",
        }
        for k, v in defaults.items():
            if not self.store.get_setting(k):
                self.store.set_setting(k, v)

        self.engine_dir = os.environ.get("HUB_ENGINE_DIR", os.path.join(BASE_DIR, "engine"))
        self.node_bin = os.environ.get("NODE_BIN", "node")
        self.engine = Engine(self.node_bin, self.engine_dir, os.path.join(self.data_dir, "dsh-checkin-all"))
        self._cache = {"logs_ts": 0, "logs": [], "logs_err": ""}
        self._cache_lock = threading.Lock()
        self._checkin_lock = threading.Lock()
        self._stop = False
        self.scheduler = threading.Thread(target=self._scheduler_loop, daemon=True)
        self.store.log("hub.start", f"AI Credits Hub v{VERSION} 启动")

    # ───────────────────────── 基础 ─────────────────────────
    def newapi(self):
        return NewAPIClient(
            base_url=self.store.get_setting("newapi_url"),
            username=self.store.get_setting("newapi_user"),
            password=self.store.get_setting("newapi_password"),
        )

    def public_newapi_url(self):
        return self.store.get_setting("newapi_public_url").rstrip("/")

    def hub_public_url(self):
        return self.store.get_setting("hub_public_url").rstrip("/")

    def account_row(self, account_id):
        row = self.store.query_one("SELECT * FROM accounts WHERE id=?", (account_id,))
        if not row:
            raise ApiError("账号不存在", 404)
        return row

    def accounts_of(self, platform_id=None, enabled_only=False):
        sql = "SELECT * FROM accounts"
        args = []
        cond = []
        if platform_id:
            cond.append("platform_id=?")
            args.append(platform_id)
        if enabled_only:
            cond.append("enabled=1")
        if cond:
            sql += " WHERE " + " AND ".join(cond)
        sql += " ORDER BY id ASC"
        return self.store.query(sql, tuple(args))

    # ───────────────────────── New API 日志 / 用量 ─────────────────────────
    def usage_snapshot(self, days=7, force=False):
        """从 New API 拉取最近 N 天的消费日志并聚合（8 秒缓存，近似实时）。"""
        now = time.time()
        with self._cache_lock:
            if not force and now - self._cache["logs_ts"] < 8:
                logs, err = self._cache["logs"], self._cache["logs_err"]
            else:
                logs, err = [], ""
                try:
                    api = self.newapi()
                    start = int(now - days * 86400)
                    logs = api.list_logs(page=0, page_size=100, log_type=2, start_ts=start)
                    logs = sorted(logs, key=lambda x: x.get("created_at") or 0, reverse=True)
                except Exception as e:  # New API 离线时不要拖垮其它页面
                    err = str(e)
                self._cache = {"logs_ts": now, "logs": logs, "logs_err": err}
        by_channel = {}
        daily = {}
        for lg in logs:
            ch = lg.get("channel") or 0
            quota = _num(lg.get("quota"))
            pt = int(_num(lg.get("prompt_tokens")))
            ct = int(_num(lg.get("completion_tokens")))
            created = int(_num(lg.get("created_at")))
            day = time.strftime("%Y-%m-%d", time.localtime(created + 8 * 3600)) if created else ""
            item = by_channel.setdefault(ch, {
                "requests": 0, "prompt_tokens": 0, "completion_tokens": 0, "quota": 0.0,
                "quota_usd": 0.0, "last_at": 0, "models": {}, "daily": {},
            })
            item["requests"] += 1
            item["prompt_tokens"] += pt
            item["completion_tokens"] += ct
            item["quota"] += quota
            item["quota_usd"] = round(item["quota"] / QUOTA_PER_UNIT, 6)
            item["last_at"] = max(item["last_at"], created)
            m = lg.get("model_name") or "unknown"
            item["models"][m] = item["models"].get(m, 0) + 1
            item["daily"][day] = item["daily"].get(day, 0) + quota
            daily[day] = daily.get(day, 0) + quota
        return {"logs": logs, "by_channel": by_channel, "daily": daily, "error": err, "days": days}

    # ───────────────────────── 主令牌 ─────────────────────────
    def ensure_master_token(self, rotate=False):
        api = self.newapi()
        name = self.store.get_setting("master_token_name") or "aihub-master"
        tokens = api.list_tokens()
        tok = next((t for t in tokens if t.get("name") == name), None)
        if rotate and tok:
            # New API 没有改 Key 的接口：直接禁用旧令牌名后新建同名令牌
            try:
                api._api("PUT", "/api/token/", body={"id": tok["id"], "name": name + "-old-" + secrets.token_hex(2),
                                                     "status": 2, "remain_quota": 0, "unlimited_quota": True,
                                                     "expired_time": -1})
            except Exception:
                pass
            tok = None
        if not tok:
            api.create_token(name=name, unlimited=True)
            tokens = api.list_tokens()
            tok = next((t for t in tokens if t.get("name") == name), None)
        if not tok:
            raise ApiError("无法在 New API 中创建主令牌")
        full_key = api.get_token_key(tok["id"])
        if full_key and not full_key.startswith("sk-"):
            full_key = "sk-" + full_key  # New API 接受带或不带 sk- 前缀；下游客户端习惯 sk- 形式
        self.store.set_setting("master_token_id", str(tok["id"]))
        self.store.set_setting("master_token_key_enc", self.store.encrypt({"key": full_key}))
        return {"id": tok["id"], "name": name, "key": full_key}

    def get_master_key(self):
        tid = self.store.get_setting("master_token_id")
        enc = self.store.get_setting("master_token_key_enc")
        if tid and enc:
            data = self.store.decrypt(enc)
            if data.get("key"):
                key = data["key"]
                if not key.startswith("sk-"):
                    key = "sk-" + key
                return {"id": int(tid), "name": self.store.get_setting("master_token_name"), "key": key}
        try:
            return self.ensure_master_token()
        except Exception:
            return {"id": 0, "name": self.store.get_setting("master_token_name"), "key": ""}

    # ───────────────────────── 上游模型探测 / 通道输出 ─────────────────────────
    @staticmethod
    def fetch_upstream_models(base_url, api_key, timeout=15):
        url = base_url.rstrip("/") + "/v1/models"
        req = urllib.request.Request(url, headers={"Authorization": "Bearer " + api_key,
                                                   "Accept": "application/json", "User-Agent": "ai-credit-hub/1.0"})
        try:
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                data = json.loads(resp.read().decode("utf-8", "replace"))
        except Exception as e:
            raise ApiError(f"拉取上游模型列表失败（{url}）：{e}")
        items = data.get("data") if isinstance(data, dict) else data
        models = []
        if isinstance(items, list):
            for it in items:
                if isinstance(it, dict) and it.get("id"):
                    models.append(str(it["id"]))
        return models

    def _find_channel(self, channels, channel_id=0, name=""):
        if channel_id:
            for ch in channels:
                if ch.get("id") == channel_id:
                    return ch
        if name:
            for ch in channels:
                if ch.get("name") == name:
                    return ch
        return None

    def expose_account(self, acct, models_override=None, fetch_models=True):
        platform = PLATFORM_MAP.get(acct["platform_id"])
        if not platform:
            raise ApiError("未知平台")
        mode = platform.get("api_mode")
        if mode not in ("native", "adapter"):
            raise ApiError("该平台模块的 API 适配器尚待登录后调试，暂不能输出 API")
        creds = self.store.decrypt(acct["creds_enc"])
        api = self.newapi()
        pid = acct["platform_id"]
        ch_name = f"hub:{pid}:{acct['label']}"

        adapter_key = ""
        channel_type = int(platform.get("newapi_channel_type") or 1)
        if mode == "native":
            base_url = (creds.get("base_url") or platform.get("base_url") or "").strip().rstrip("/")
            api_key = (creds.get("api_key") or "").strip()
            if not base_url:
                raise ApiError("缺少上游 base_url")
            if not api_key:
                raise ApiError("缺少上游 api_key")
            models = None
            if models_override:
                models = [m.strip() for m in re.split(r"[,\n]", models_override) if m.strip()]
            if not models and acct.get("channel_models"):
                models = [m for m in acct["channel_models"].split(",") if m]
            # 仅 OpenAI 兼容（type=1）渠道可用上游 /v1/models 自动探测；
            # 专用协议渠道（如智谱 ZhipuV4=26，路径为 /api/paas/v4/chat/completions）直接使用平台默认/手填模型
            if not models and fetch_models and channel_type == 1:
                try:
                    models = self.fetch_upstream_models(base_url, api_key)
                except Exception:
                    models = []
            if not models:
                models = list(platform.get("models") or [])
            if not models:
                raise ApiError("未能自动获取模型列表，请手工填写模型名（英文逗号分隔）后重试")
            models = models[:200]
            channel_fields = {"type": channel_type, "key": api_key, "base_url": base_url}
        else:  # adapter（当前仅 demo；未来网网页端平台适配器沿用同一模式）
            adapter_key = acct.get("adapter_key") or ("hub-" + secrets.token_hex(16))
            base_url = (self.store.get_setting("hub_internal_url").rstrip("/")) + f"/adapter/{pid}"
            models = models_override and [m.strip() for m in re.split(r"[,\n]", models_override) if m.strip()] \
                or list(platform.get("models") or [])
            if not models:
                raise ApiError("该适配器没有默认模型")
            channel_fields = {"type": 1, "key": adapter_key, "base_url": base_url}

        channels = api.list_channels()
        existing = self._find_channel(channels, acct.get("channel_id") or 0, ch_name)
        payload = {
            "name": ch_name, "models": ",".join(models), "group": "default",
            "tag": "ai-credit-hub", "remark": f"managed by AI Credits Hub · account#{acct['id']}",
            "priority": 0, "weight": 0, "auto_ban": 1,
            **channel_fields,
        }
        if existing:
            payload["id"] = existing["id"]
            api.update_channel(payload)
            channel_id = existing["id"]
            action = "updated"
        else:
            res = api.create_channel(payload)
            data = res.get("data") if isinstance(res, dict) else None
            channel_id = 0
            if isinstance(data, dict):
                channel_id = int(data.get("id") or 0)
            if not channel_id:
                ch = self._find_channel(api.list_channels(), name=ch_name)
                channel_id = int(ch["id"]) if ch else 0
            if not channel_id:
                raise ApiError("New API 渠道创建后未能找到对应渠道")
            action = "created"

        self.store.execute(
            "UPDATE accounts SET channel_id=?, channel_models=?, adapter_key=?, updated_at=? WHERE id=?",
            (channel_id, ",".join(models), adapter_key or acct.get("adapter_key") or "", ts_str(), acct["id"]))
        self.store.log("expose", f"账号 #{acct['id']}（{platform['name']} / {acct['label']}）已{action}中转通道 #{channel_id}，模型 {len(models)} 个", actor="hub")
        return {"account_id": acct["id"], "channel_id": channel_id, "action": action, "models": models}

    def sync_all_channels(self):
        master = None
        try:
            master = self.get_master_key()
        except Exception:
            pass
        results = []
        for acct in self.accounts_of():
            p = PLATFORM_MAP.get(acct["platform_id"]) or {}
            if p.get("api_mode") not in ("native", "adapter"):
                continue
            try:
                r = self.expose_account(acct, fetch_models=True)
                results.append({"account_id": acct["id"], "ok": True, **r})
            except Exception as e:
                results.append({"account_id": acct["id"], "ok": False, "error": str(e)})
        return {"results": results, "master": master is not None}

    # ───────────────────────── 签到执行 ─────────────────────────
    def _apply_checkin_result(self, acct, res, actor="manual"):
        res = res or {}
        outcome = str(res.get("outcome") or ("claimed" if res.get("ok") else "failed"))
        ok = bool(res.get("ok"))
        points = _num(res.get("points"))
        msg = str(res.get("message") or "")
        if outcome in DONE_OUTCOMES:
            status = "ok"
        elif outcome in LOGIN_OUTCOMES:
            status = "login_required"
        else:
            status = "error"
        today = today_cn()
        today_gain = _num(acct.get("today_gain"))
        if acct.get("today_date") != today:
            today_gain = 0.0
        total_gain = _num(acct.get("total_gain"))
        if outcome == "claimed" and points:
            today_gain += points
            total_gain += points
        self.store.execute(
            "UPDATE accounts SET status=?, status_msg=?, today_gain=?, today_date=?, total_gain=?, updated_at=? WHERE id=?",
            (status, msg[:500], today_gain, today, total_gain, ts_str(), acct["id"]))
        self.store.execute(
            "INSERT INTO checkin_records(account_id, platform_id, ts, ok, outcome, points, message, detail) VALUES(?,?,?,?,?,?,?,?)",
            (acct["id"], acct["platform_id"], ts_str(), 1 if ok else 0, outcome, points, msg[:500],
             json.dumps(res, ensure_ascii=False)[:3000]))
        return {"account_id": acct["id"], "label": acct["label"], "platform_id": acct["platform_id"],
                "ok": ok, "outcome": outcome, "points": points, "message": msg}

    def _sync_balance_from_panel(self, platform_id, acct_list):
        platform = PLATFORM_MAP.get(platform_id) or {}
        eng = platform.get("engine_id")
        if not eng:
            return None
        if platform.get("panel_balance") is False:
            # 该平台的签到面板不提供真实余额（如 OfficeAce 固定返回 0），不覆盖账号余额
            return None
        res = self.engine.panel(eng)
        panel = res.get("panel") if isinstance(res, dict) else None
        if not panel:
            return None
        total = panel.get("totalPoints")
        if total is None:
            total = panel.get("accountCredits")
        if total is None:
            return None
        try:
            total = float(total)
        except Exception:
            return None
        for acct in acct_list:
            self.store.execute(
                "UPDATE accounts SET balance=?, balance_unit=?, balance_updated_at=?, updated_at=? WHERE id=?",
                (total, platform.get("unit") or "", ts_str(), ts_str(), acct["id"]))
            self.store.execute("INSERT INTO balance_history(account_id, ts, balance, unit) VALUES(?,?,?,?)",
                               (acct["id"], ts_str(), total, platform.get("unit") or ""))
        return total

    def _ensure_oauth_account(self, platform_id, engine_account_id="", label="", actor="system"):
        """交互式授权（MiniMax 设备码 / OfficeAce 华为云 OAuth）成功后，确保 Hub 里有对应账号行。"""
        platform = PLATFORM_MAP.get(platform_id) or {}
        rows = self.accounts_of(platform_id)
        now = ts_str()
        if rows:
            acct = rows[0]
            if engine_account_id and str(acct.get("engine_account_id") or "") != str(engine_account_id):
                self.store.execute("UPDATE accounts SET engine_account_id=?, updated_at=? WHERE id=?",
                                   (str(engine_account_id), now, acct["id"]))
            self.store.execute("UPDATE accounts SET status='ok', status_msg=?, updated_at=? WHERE id=?",
                               ("已通过授权登录", now, acct["id"]))
            return self.account_row(acct["id"]), False
        lbl = (label or ((platform.get("short") or platform.get("name") or platform_id) + "主号"))[:40]
        aid = self.store.execute(
            "INSERT INTO accounts(platform_id, label, creds_enc, engine_account_id, status, status_msg, balance_unit, created_at, updated_at)"
            " VALUES(?,?,?,?,?,?,?,?,?)",
            (platform_id, lbl, self.store.encrypt({}), str(engine_account_id or ""), "ok", "已通过授权登录",
             platform.get("unit") or "", now, now))
        self.store.log("account.add", f"授权登录成功，新增 {platform.get('name', platform_id)} 账号「{lbl}」(#{aid})", actor=actor)
        return self.account_row(aid), True

    def run_checkin_platform(self, platform_id, actor="manual"):
        platform = PLATFORM_MAP.get(platform_id)
        if not platform:
            raise ApiError("未知平台", 404)
        accounts = self.accounts_of(platform_id, enabled_only=True)
        if not accounts:
            raise ApiError("该平台还没有添加账号", 400)

        # 演示模块
        if platform_id == "demo":
            out = []
            today = today_cn()
            for acct in accounts:
                bal = _num(acct.get("balance"), 0.0) + 100.0
                res = {"ok": True, "outcome": "claimed", "points": 100, "message": "已领取 100 演示积分（每日一次）"}
                out.append(self._apply_checkin_result(acct, res, actor))
                self.store.execute("UPDATE accounts SET balance=?, balance_unit='积分', balance_updated_at=? WHERE id=?",
                                   (bal, ts_str(), acct["id"]))
                self.store.execute("INSERT INTO balance_history(account_id, ts, balance, unit) VALUES(?,?,?,?)",
                                   (acct["id"], ts_str(), bal, "积分"))
                fresh = self.account_row(acct["id"])
                fresh["today_gain"] = float(acct.get("today_gain") or 0)
            return {"platform_id": platform_id, "results": out}

        eng = platform.get("engine_id")
        if not eng:
            raise ApiError("该平台模块的自动签到接口尚未接入（已登记，待登录后抓包调试）", 400)

        with self._checkin_lock:
            res = self.engine.checkin(eng)
        result = res.get("result") or {}
        error = res.get("error") or ""
        per = result.get("perAccount") if isinstance(result, dict) else None
        out = []
        if isinstance(per, list) and per:
            for acct in accounts:
                match = None
                for item in per:
                    key = str(item.get("key") or "")
                    label = str(item.get("label") or "")
                    eid = str(acct.get("engine_account_id") or "")
                    if (eid and (key == eid or key == "m:" + eid)) or \
                            (label and label == acct["label"]) or (key == "local" and len(accounts) == 1):
                        match = item
                        break
                if match:
                    out.append(self._apply_checkin_result(acct, match, actor))
        else:
            base = result if isinstance(result, dict) and result else {
                "ok": False, "outcome": "failed", "message": error or "引擎未返回结果"}
            for acct in accounts:
                out.append(self._apply_checkin_result(acct, base, actor))

        # 签到后尝试同步一次余额面板
        try:
            self._sync_balance_from_panel(platform_id, accounts)
        except Exception:
            pass
        self.store.log("checkin", f"{platform['name']}：{result.get('message') or error or '执行完成'}", actor=actor)
        return {"platform_id": platform_id, "results": out, "raw_message": result.get("message") or error}

    def run_checkin_all(self, actor="manual"):
        summary = []
        for p in PLATFORMS:
            if p["id"] == "demo":
                continue
            if not p.get("engine_id"):
                continue
            if not self.accounts_of(p["id"], enabled_only=True):
                continue
            try:
                r = self.run_checkin_platform(p["id"], actor=actor)
                summary.append({"platform_id": p["id"], "ok": True, "results": r["results"]})
            except Exception as e:
                summary.append({"platform_id": p["id"], "ok": False, "error": str(e), "results": []})
        # demo 账号也顺带签到
        if self.accounts_of("demo", enabled_only=True):
            try:
                r = self.run_checkin_platform("demo", actor=actor)
                summary.append({"platform_id": "demo", "ok": True, "results": r["results"]})
            except Exception as e:
                summary.append({"platform_id": "demo", "ok": False, "error": str(e), "results": []})
        return summary

    # ───────────────────────── 聚合视图 ─────────────────────────
    def serialize_account(self, acct, usage_by_channel, engine_status=None):
        p = PLATFORM_MAP.get(acct["platform_id"], {})
        creds = self.store.decrypt(acct["creds_enc"])
        preview = {}
        for k, v in creds.items():
            if isinstance(v, str) and v:
                preview[k] = mask_secret(v) if k in ("api_key", "cookie", "token", "access_token", "wts_sid",
                                                      "wps_sid", "pat", "secret_access_key", "security_token",
                                                      "refreshToken", "ssoSessionId") else v
            elif v:
                preview[k] = str(v)
        usage = usage_by_channel.get(acct.get("channel_id") or 0, {}) or {}
        eng_acc = None
        if engine_status and acct.get("engine_account_id"):
            for item in (engine_status.get("accounts") or {}).get(acct["platform_id"], {}).get("accounts", []):
                if str(item.get("id")) == str(acct["engine_account_id"]):
                    eng_acc = item
                    break
        return {
            "id": acct["id"], "platform_id": acct["platform_id"],
            "platform_name": p.get("name", acct["platform_id"]), "platform_short": p.get("short", ""),
            "platform_color": p.get("color", "#64748b"), "category": p.get("category", ""),
            "unit": acct.get("balance_unit") or p.get("unit") or "",
            "label": acct["label"], "enabled": bool(acct["enabled"]),
            "status": acct["status"], "status_msg": acct["status_msg"],
            "balance": acct["balance"], "balance_updated_at": acct["balance_updated_at"],
            "today_gain": acct["today_gain"] if acct["today_date"] == today_cn() else 0,
            "total_gain": acct["total_gain"],
            "channel_id": acct["channel_id"], "channel_models": [m for m in (acct["channel_models"] or "").split(",") if m],
            "exposed": bool(acct["channel_id"]),
            "adapter_key": mask_secret(acct["adapter_key"]) if acct["adapter_key"] else "",
            "engine_account_id": acct["engine_account_id"],
            "engine_linked": eng_acc is not None,
            "creds_preview": preview, "has_creds": bool(creds),
            "api_mode": p.get("api_mode", "pending"),
            "api_ready": p.get("api_mode") in ("native", "adapter"),
            "usage": {
                "requests": usage.get("requests", 0),
                "prompt_tokens": usage.get("prompt_tokens", 0),
                "completion_tokens": usage.get("completion_tokens", 0),
                "quota": round(usage.get("quota", 0.0), 2),
                "quota_usd": round(usage.get("quota_usd", 0.0), 6),
                "last_at": usage.get("last_at", 0),
            },
            "created_at": acct["created_at"], "updated_at": acct["updated_at"],
        }

    def overview(self):
        snap = self.usage_snapshot(days=7)
        usage_by_channel = snap["by_channel"]
        accounts = self.accounts_of()
        engine_status = {}
        try:
            engine_status = self.engine.status_all().get("providers") or {}
        except Exception:
            engine_status = {}
        accts = [self.serialize_account(a, usage_by_channel, engine_status) for a in accounts]
        today = today_cn()
        today_ok = self.store.query_one(
            "SELECT COUNT(DISTINCT account_id) AS c FROM checkin_records WHERE ok=1 AND ts LIKE ?", (today + "%",))
        today_ok = int(today_ok["c"]) if today_ok else 0
        today_gain = sum(a["today_gain"] for a in accts)
        all_models = []
        seen = set()
        for a in accts:
            for m in a["channel_models"]:
                if m not in seen:
                    seen.add(m)
                    all_models.append(m)

        platform_stats = []
        for p in PLATFORMS:
            pa = [a for a in accts if a["platform_id"] == p["id"]]
            platform_stats.append({
                "id": p["id"], "name": p["name"], "short": p["short"], "color": p["color"],
                "category": p["category"], "unit": p["unit"], "api_mode": p["api_mode"],
                "engine_id": p["engine_id"], "accounts": len(pa),
                "ready": sum(1 for a in pa if a["status"] == "ok"),
                "exposed": sum(1 for a in pa if a["exposed"]),
                "balance": round(sum(_num(a["balance"]) for a in pa), 2) if pa else 0,
                "today_gain": round(sum(a["today_gain"] for a in pa), 2),
            })

        newapi_ok, newapi_version = False, ""
        try:
            st = self.newapi().status()
            newapi_ok = bool(st.get("success", True))
            newapi_version = (st.get("data") or {}).get("version", "")
        except Exception:
            newapi_ok = False

        recent_calls = []
        ch_to_acct = {a["channel_id"]: a for a in accts if a["channel_id"]}
        for lg in snap["logs"][:12]:
            ch = lg.get("channel") or 0
            acct = ch_to_acct.get(ch)
            recent_calls.append({
                "created_at": lg.get("created_at"), "model": lg.get("model_name"),
                "quota": _num(lg.get("quota")), "quota_usd": round(_num(lg.get("quota")) / QUOTA_PER_UNIT, 6),
                "prompt_tokens": int(_num(lg.get("prompt_tokens"))),
                "completion_tokens": int(_num(lg.get("completion_tokens"))),
                "channel": ch, "channel_name": lg.get("channel_name") or (acct["label"] if acct else ""),
                "platform_id": acct["platform_id"] if acct else "", "account_id": acct["id"] if acct else 0,
                "account_label": acct["label"] if acct else "",
            })

        return {
            "version": VERSION,
            "stats": {
                "platforms": len(PLATFORMS),
                "active_platforms": sum(1 for p in platform_stats if p["accounts"] > 0),
                "engine_platforms": sum(1 for p in PLATFORMS if p.get("engine_id")),
                "api_platforms": sum(1 for p in PLATFORMS if p.get("api_mode") in ("native", "adapter")),
                "accounts": len(accts),
                "today_ok": today_ok,
                "today_gain": round(today_gain, 2),
                "models": len(all_models),
                "api_requests": sum(v.get("requests", 0) for v in usage_by_channel.values()),
                "api_quota_usd": round(sum(v.get("quota_usd", 0.0) for v in usage_by_channel.values()), 6),
            },
            "newapi": {"ok": newapi_ok, "version": newapi_version,
                       "public_url": self.public_newapi_url()},
            "engine": {"label": ENGINE_LABEL, "home": "dsh-checkin-all"},
            "platforms": platform_stats,
            "recent_checkins": self.store.query(
                "SELECT r.*, a.label FROM checkin_records r LEFT JOIN accounts a ON a.id=r.account_id ORDER BY r.id DESC LIMIT 10"),
            "recent_calls": recent_calls,
            "usage_error": snap["error"],
        }

    # ───────────────────────── 后台调度 ─────────────────────────
    def _scheduler_loop(self):
        time.sleep(3)
        while not self._stop:
            try:
                self._tick()
            except Exception:
                try:
                    self.store.log("scheduler.error", traceback.format_exc()[-800:], level="error")
                except Exception:
                    pass
            time.sleep(15)

    def _tick(self):
        now = now_cn()
        today = now.strftime("%Y-%m-%d")
        hhmm = now.strftime("%H:%M")
        auto_time = self.store.get_setting("auto_checkin_time") or "09:00"
        if self.store.get_setting("auto_checkin_enabled") == "1" and hhmm == auto_time and \
                self.store.get_setting("last_auto_checkin_date") != today:
            self.store.set_setting("last_auto_checkin_date", today)
            self.store.log("auto_checkin", f"到达每日自动签到时间 {auto_time}，开始执行")
            try:
                self.run_checkin_all(actor="auto")
            except Exception as e:
                self.store.log("auto_checkin.error", str(e), level="error")
        # 定时刷新签到面板余额
        try:
            interval = int(self.store.get_setting("auto_sync_min") or "60")
        except Exception:
            interval = 60
        last_sync = _num(self.store.get_setting("last_sync_ts"), 0)
        if interval > 0 and time.time() - last_sync > interval * 60:
            self.store.set_setting("last_sync_ts", str(int(time.time())))
            for p in PLATFORMS:
                if not p.get("engine_id"):
                    continue
                accts = self.accounts_of(p["id"], enabled_only=True)
                if not accts:
                    continue
                try:
                    self._sync_balance_from_panel(p["id"], accts)
                except Exception:
                    pass

    def start(self):
        self.scheduler.start()

    # ───────────────────────── 路由处理 ─────────────────────────
    def handle_api(self, method, path, query, body, user=None):
        """返回 (status, payload)。非登录路由中 user 为 None。"""
        # —— 认证 ——
        if path == "/api/login" and method == "POST":
            username = str(body.get("username") or "").strip()
            password = str(body.get("password") or "")
            if username == self.store.get_setting("admin_user") and \
                    Store.verify_password(password, self.store.get_setting("admin_pw_hash")):
                token = self.store.make_session(username)
                self.store.log("login", f"{username} 登录", actor=username)
                return 200, {"ok": True, "user": username, "_cookie": token}
            raise ApiError("用户名或密码错误", 401)
        if path == "/api/logout" and method == "POST":
            return 200, {"ok": True, "_clear_cookie": True}
        if path == "/api/session" and method == "GET":
            if user:
                return 200, {"authed": True, "user": user}
            return 200, {"authed": False, "user": ""}
        if not user:
            raise ApiError("未登录或会话已过期", 401)

        # —— 总览 ——
        if path == "/api/overview" and method == "GET":
            return 200, self.overview()

        # —— 平台模块 ——
        if path == "/api/platforms" and method == "GET":
            engine_accounts = {}
            try:
                engine_accounts = self.engine.accounts()
            except Exception:
                engine_accounts = {}
            snap = self.usage_snapshot(days=7)
            ch_usage = snap["by_channel"]
            out = []
            for p in PLATFORMS:
                accts = self.accounts_of(p["id"])
                pa = [self.serialize_account(a, ch_usage) for a in accts]
                item = public_platform(p)
                item["accounts_count"] = len(pa)
                item["status"] = "active" if pa else ("ready" if p.get("engine_id") or p.get("api_mode") in ("native", "adapter") else "pending")
                item["today_gain"] = round(sum(a["today_gain"] for a in pa), 2)
                item["balance"] = round(sum(_num(a["balance"]) for a in pa), 2) if pa else 0
                item["exposed"] = sum(1 for a in pa if a["exposed"])
                item["checkin_supported"] = bool(p.get("engine_id")) or p["id"] == "demo"
                item["engine_accounts"] = len((engine_accounts.get(p["id"]) or {}).get("accounts", [])) \
                    if p.get("engine_id") else 0
                out.append(item)
            return 200, {"items": out}

        m = re.match(r"^/api/platforms/([a-z0-9_-]+)/checkin$", path)
        if m and method == "POST":
            return 200, self.run_checkin_platform(m.group(1), actor=user)

        m = re.match(r"^/api/platforms/([a-z0-9_-]+)/sync$", path)
        if m and method == "POST":
            pid = m.group(1)
            accts = self.accounts_of(pid)
            if pid == "demo":
                return 200, {"ok": True, "message": "演示模块无需同步"}
            p = PLATFORM_MAP.get(pid) or {}
            if not p.get("engine_id"):
                raise ApiError("该平台暂不支持自动查询余额（以站点控制台为准）", 400)
            if not accts:
                raise ApiError("该平台还没有添加账号", 400)
            total = self._sync_balance_from_panel(pid, accts)
            if total is None:
                raise ApiError("暂无法从签到面板读取余额（可能尚未登录/未配置凭据）", 400)
            return 200, {"ok": True, "balance": total, "unit": p.get("unit") or ""}

        # —— 特殊平台交互式授权登录（MiniMax 设备码 / OfficeAce 华为云 OAuth）——
        m = re.match(r"^/api/platforms/(minimax|officeace)/login/start$", path)
        if m and method == "POST":
            pid = m.group(1)
            res = self.engine.minimax_login_start() if pid == "minimax" else self.engine.officeace_login_start()
            if not isinstance(res, dict) or not res.get("ok"):
                raise ApiError((res or {}).get("error") or "发起授权登录失败")
            if pid == "minimax" and not res.get("user_code"):
                raise ApiError("MiniMax 未返回登录码")
            if pid == "officeace" and not res.get("url"):
                raise ApiError("华为云授权未返回授权页地址")
            self.store.log("oauth.start", f"{PLATFORM_MAP[pid]['name']}：已发起授权登录", actor=user)
            return 200, res

        m = re.match(r"^/api/platforms/(minimax|officeace)/login/poll$", path)
        if m and method == "POST":
            pid = m.group(1)
            res = self.engine.minimax_login_poll() if pid == "minimax" else self.engine.officeace_login_poll()
            if not isinstance(res, dict) or not res.get("ok"):
                raise ApiError((res or {}).get("error") or "查询授权状态失败")
            if res.get("status") == "ok":
                if pid == "minimax":
                    acct, created = self._ensure_oauth_account("minimax", label="MiniMax 主号", actor=user)
                    try:
                        self._sync_balance_from_panel("minimax", [acct])
                    except Exception:
                        pass
                else:
                    eng_acc = res.get("account") or {}
                    acct, created = self._ensure_oauth_account(
                        "officeace", engine_account_id=str(eng_acc.get("id") or ""),
                        label=(eng_acc.get("name") or "OfficeAce 主号"), actor=user)
                res["account"] = {"id": acct["id"], "label": acct["label"], "created": created}
                self.store.log("oauth.ok", f"{PLATFORM_MAP[pid]['name']}：授权登录成功，账号 #{acct['id']}（{acct['label']}）", actor=user)
            return 200, res

        # —— 账号 ——
        if path == "/api/accounts" and method == "GET":
            snap = self.usage_snapshot(days=7)
            engine_status = {}
            try:
                engine_status = self.engine.status_all().get("providers") or {}
            except Exception:
                pass
            pid = (query.get("platform_id") or [""])[0]
            return 200, {"items": [self.serialize_account(a, snap["by_channel"], engine_status)
                                   for a in self.accounts_of(pid or None)]}

        if path == "/api/accounts" and method == "POST":
            return 200, self.create_account(body, actor=user)

        m = re.match(r"^/api/accounts/(\d+)$", path)
        if m:
            aid = int(m.group(1))
            if method == "PATCH":
                return 200, self.update_account(aid, body, actor=user)
            if method == "DELETE":
                return 200, self.delete_account(aid, actor=user)

        m = re.match(r"^/api/accounts/(\d+)/checkin$", path)
        if m and method == "POST":
            acct = self.account_row(int(m.group(1)))
            return 200, self.run_checkin_platform(acct["platform_id"], actor=user)

        m = re.match(r"^/api/accounts/(\d+)/sync$", path)
        if m and method == "POST":
            acct = self.account_row(int(m.group(1)))
            p = PLATFORM_MAP.get(acct["platform_id"]) or {}
            if acct["platform_id"] == "demo":
                return 200, {"ok": True, "balance": acct["balance"], "unit": "积分"}
            if not p.get("engine_id"):
                raise ApiError("该平台暂不支持自动查询余额（以站点控制台为准）", 400)
            total = self._sync_balance_from_panel(acct["platform_id"], [acct])
            if total is None:
                raise ApiError("暂无法从签到面板读取余额（可能尚未登录/未配置凭据）", 400)
            return 200, {"ok": True, "balance": total, "unit": p.get("unit") or ""}

        m = re.match(r"^/api/accounts/(\d+)/expose$", path)
        if m:
            acct = self.account_row(int(m.group(1)))
            if method == "POST":
                r = self.expose_account(acct, models_override=body.get("models"), fetch_models=True)
                # 确保主令牌存在
                try:
                    r["master"] = self.get_master_key()
                except Exception:
                    r["master"] = {"key": ""}
                return 200, r
            if method == "DELETE":
                if acct["channel_id"]:
                    try:
                        self.newapi().delete_channel(acct["channel_id"])
                    except Exception as e:
                        self.store.log("expose.delete.warn", str(e), level="warn", actor=user)
                self.store.execute("UPDATE accounts SET channel_id=0, channel_models='', updated_at=? WHERE id=?",
                                   (ts_str(), acct["id"]))
                self.store.log("expose.delete", f"账号 #{acct['id']} 已移除中转通道", actor=user)
                return 200, {"ok": True}

        if path == "/api/checkin/run" and method == "POST":
            pid = body.get("platform_id")
            if pid:
                return 200, self.run_checkin_platform(pid, actor=user)
            return 200, {"results": self.run_checkin_all(actor=user)}

        # —— API 输出 ——
        if path == "/api/api-access" and method == "GET":
            return 200, self.api_access()

        if path == "/api/api-access/token" and method == "POST":
            tok = self.ensure_master_token(rotate=True)
            self.store.log("token.rotate", f"已轮换下游主令牌（id={tok['id']}）", actor=user)
            return 200, self.api_access()

        if path == "/api/api-access/sync" and method == "POST":
            return 200, self.sync_all_channels()

        if path == "/api/test/demo-call" and method == "POST":
            return 200, self.demo_call(body, actor=user)

        # —— 消耗统计 ——
        if path == "/api/consumption" and method == "GET":
            try:
                days = max(1, min(30, int((query.get("days") or ["7"])[0])))
            except Exception:
                days = 7
            snap = self.usage_snapshot(days=days, force=True)
            accts = self.accounts_of()
            ch_to_acct = {a["channel_id"]: a for a in accts if a["channel_id"]}
            per_account = []
            for a in accts:
                if not a["channel_id"]:
                    continue
                u = snap["by_channel"].get(a["channel_id"]) or {}
                p = PLATFORM_MAP.get(a["platform_id"], {})
                per_account.append({
                    "account_id": a["id"], "platform_id": a["platform_id"],
                    "platform_name": p.get("name", ""), "label": a["label"],
                    "color": p.get("color", "#64748b"), "channel_id": a["channel_id"],
                    "balance": a["balance"], "unit": a["balance_unit"] or p.get("unit", ""),
                    "requests": u.get("requests", 0), "prompt_tokens": u.get("prompt_tokens", 0),
                    "completion_tokens": u.get("completion_tokens", 0),
                    "quota": round(u.get("quota", 0.0), 2),
                    "quota_usd": round(u.get("quota_usd", 0.0), 6),
                    "last_at": u.get("last_at", 0),
                    "models": u.get("models", {}),
                })
            # 最近 7 天逐日（补全无数据的天）
            daily = []
            for i in range(days - 1, -1, -1):
                day = time.strftime("%Y-%m-%d", time.localtime(time.time() - i * 86400 + 8 * 3600))
                q = snap["daily"].get(day, 0.0)
                daily.append({"date": day, "quota": round(q, 2), "quota_usd": round(q / QUOTA_PER_UNIT, 6)})
            recent = []
            for lg in snap["logs"][:50]:
                ch = lg.get("channel") or 0
                acct = ch_to_acct.get(ch)
                recent.append({
                    "created_at": lg.get("created_at"), "model": lg.get("model_name"),
                    "quota": _num(lg.get("quota")), "quota_usd": round(_num(lg.get("quota")) / QUOTA_PER_UNIT, 6),
                    "prompt_tokens": int(_num(lg.get("prompt_tokens"))),
                    "completion_tokens": int(_num(lg.get("completion_tokens"))),
                    "channel": ch, "channel_name": lg.get("channel_name") or "",
                    "platform_id": acct["platform_id"] if acct else "",
                    "platform_name": PLATFORM_MAP.get(acct["platform_id"], {}).get("name", "") if acct else "",
                    "account_label": acct["label"] if acct else "",
                    "account_id": acct["id"] if acct else 0,
                    "token_name": lg.get("token_name") or "",
                })
            return 200, {"per_account": per_account, "daily": daily, "recent": recent,
                         "error": snap["error"], "range_days": days}

        # —— 日志 ——
        if path == "/api/logs" and method == "GET":
            try:
                limit = max(1, min(200, int((query.get("limit") or ["80"])[0])))
            except Exception:
                limit = 80
            logs = self.store.query("SELECT * FROM logs ORDER BY id DESC LIMIT ?", (limit,))
            records = self.store.query(
                "SELECT r.*, a.label FROM checkin_records r LEFT JOIN accounts a ON a.id=r.account_id ORDER BY r.id DESC LIMIT ?",
                (limit,))
            return 200, {"logs": logs, "checkin_records": records}

        # —— 设置 ——
        if path == "/api/settings" and method == "GET":
            return 200, {
                "auto_checkin_time": self.store.get_setting("auto_checkin_time"),
                "auto_checkin_enabled": self.store.get_setting("auto_checkin_enabled"),
                "auto_sync_min": self.store.get_setting("auto_sync_min"),
                "newapi_url": self.store.get_setting("newapi_url"),
                "newapi_public_url": self.store.get_setting("newapi_public_url"),
                "newapi_user": self.store.get_setting("newapi_user"),
                "newapi_password_set": bool(self.store.get_setting("newapi_password")),
                "hub_public_url": self.store.get_setting("hub_public_url"),
                "hub_internal_url": self.store.get_setting("hub_internal_url"),
                "master_token_id": self.store.get_setting("master_token_id"),
                "version": VERSION, "engine": ENGINE_LABEL,
                "data_dir": self.data_dir,
            }
        if path == "/api/settings" and method == "PATCH":
            allowed = ("auto_checkin_time", "auto_checkin_enabled", "auto_sync_min",
                       "newapi_url", "newapi_public_url", "newapi_user", "newapi_password")
            for k in allowed:
                if k in body and body[k] is not None and str(body[k]) != "":
                    val = str(body[k]).strip()
                    if k == "auto_checkin_time" and not re.match(r"^\d{2}:\d{2}$", val):
                        raise ApiError("自动签到时间格式应为 HH:MM")
                    self.store.set_setting(k, val)
            new_pw = str(body.get("hub_new_password") or "").strip()
            if new_pw:
                if len(new_pw) < 6:
                    raise ApiError("Hub 新密码至少 6 位")
                self.store.set_setting("admin_pw_hash", Store.hash_password(new_pw))
                self.store.log("password.change", "已修改 Hub 登录密码", actor=user)
            self._cache["logs_ts"] = 0
            if "auto_checkin_time" in body:
                try:
                    self.engine.set_time(self.store.get_setting("auto_checkin_time"))
                except Exception as e:
                    self.store.log("engine.time.warn", str(e), level="warn", actor=user)
            self.store.log("settings.update", "更新设置: " + ", ".join(body.keys()), actor=user)
            return 200, {"ok": True}

        raise ApiError("接口不存在: " + path, 404)

    # ───────────────────────── 账号 CRUD ─────────────────────────
    def create_account(self, body, actor="manual"):
        pid = str(body.get("platform") or body.get("platform_id") or "").strip()
        platform = PLATFORM_MAP.get(pid)
        if not platform:
            raise ApiError("未知平台: " + pid)
        label = str(body.get("label") or "").strip()[:40] or (platform["short"] + "账号")
        creds = body.get("creds") or {}
        if not isinstance(creds, dict):
            raise ApiError("creds 必须是对象")
        # 只保留模块声明的字段 + 平台字段
        clean = {}
        for f in platform.get("fields", []):
            v = creds.get(f["key"])
            if isinstance(v, str) and v.strip():
                clean[f["key"]] = v.strip()
        if platform["id"] == "demo":
            clean = {}
        for f in platform.get("fields", []):
            if f.get("required") and not clean.get(f["key"]):
                raise ApiError(f"请填写「{f['label']}」")
        if platform["id"] != "demo" and platform.get("fields") and not clean:
            raise ApiError("请填写凭据")
        if platform.get("api_mode") == "native" and not clean.get("api_key"):
            raise ApiError("该平台需要 API Key 才能接入中转站（可先保存 Cookie，但需补 api_key 才能输出 API）")

        now = ts_str()
        aid = self.store.execute(
            "INSERT INTO accounts(platform_id, label, creds_enc, balance_unit, adapter_key, created_at, updated_at)"
            " VALUES(?,?,?,?,?,?,?)",
            (pid, label, self.store.encrypt(clean), platform.get("unit", ""),
             ("hub-" + secrets.token_hex(16)) if platform.get("api_mode") == "adapter" else "", now, now))

        # 引擎平台：同步账号到 dsh-checkin-all 凭据库
        if platform.get("engine_id") and clean:
            entry = {"name": label, **clean}
            try:
                res = self.engine.add_account(platform["engine_id"], entry)
                eid = (res.get("account") or {}).get("id") or ""
                if eid:
                    self.store.execute("UPDATE accounts SET engine_account_id=? WHERE id=?", (str(eid), aid))
            except Exception as e:
                self.store.log("engine.add.warn", f"账号 #{aid} 写入引擎失败: {e}", level="warn", actor=actor)
                raise ApiError(f"已保存到 Hub，但写入签到引擎失败：{e}", 500)

        # 演示账号初始化余额
        if pid == "demo":
            bal = 1000.0
            self.store.execute("UPDATE accounts SET balance=?, balance_updated_at=?, status='ok', status_msg=? WHERE id=?",
                               (bal, ts_str(), "演示账号已初始化 1000 积分", aid))
            self.store.execute("INSERT INTO balance_history(account_id, ts, balance, unit) VALUES(?,?,?,?)",
                               (aid, ts_str(), bal, "积分"))

        self.store.log("account.add", f"新增 {platform['name']} 账号「{label}」(#{aid})", actor=actor)
        row = self.account_row(aid)
        return {"ok": True, "account": self.serialize_account(row, {})}

    def update_account(self, aid, body, actor="manual"):
        acct = self.account_row(aid)
        platform = PLATFORM_MAP.get(acct["platform_id"], {})
        if "label" in body and str(body["label"]).strip():
            self.store.execute("UPDATE accounts SET label=?, updated_at=? WHERE id=?",
                               (str(body["label"]).strip()[:40], ts_str(), aid))
        if "enabled" in body:
            self.store.execute("UPDATE accounts SET enabled=?, updated_at=? WHERE id=?",
                               (1 if body["enabled"] else 0, ts_str(), aid))
        creds = body.get("creds")
        if isinstance(creds, dict) and creds:
            old = self.store.decrypt(acct["creds_enc"])
            merged = dict(old)
            for f in platform.get("fields", []):
                v = creds.get(f["key"])
                if isinstance(v, str) and v.strip():
                    merged[f["key"]] = v.strip()
            self.store.execute("UPDATE accounts SET creds_enc=?, updated_at=? WHERE id=?",
                               (self.store.encrypt(merged), ts_str(), aid))
            if platform.get("engine_id") and acct.get("engine_account_id"):
                try:
                    self.engine.add_account(platform["engine_id"],
                                            {"id": acct["engine_account_id"], "name": acct["label"], **merged})
                except Exception as e:
                    self.store.log("engine.update.warn", f"账号 #{aid} 更新引擎凭据失败: {e}", level="warn", actor=actor)
        self.store.log("account.update", f"更新账号 #{aid}", actor=actor)
        return {"ok": True, "account": self.serialize_account(self.account_row(aid), {})}

    def delete_account(self, aid, actor="manual"):
        acct = self.account_row(aid)
        platform = PLATFORM_MAP.get(acct["platform_id"], {})
        if acct.get("channel_id"):
            try:
                self.newapi().delete_channel(acct["channel_id"])
            except Exception as e:
                self.store.log("expose.delete.warn", str(e), level="warn", actor=actor)
        if platform.get("engine_id") and acct.get("engine_account_id"):
            try:
                self.engine.remove_account(platform["engine_id"], acct["engine_account_id"])
            except Exception as e:
                self.store.log("engine.remove.warn", str(e), level="warn", actor=actor)
        self.store.execute("DELETE FROM accounts WHERE id=?", (aid,))
        self.store.log("account.delete", f"删除账号 #{aid}（{platform.get('name')} / {acct['label']}）", actor=actor)
        return {"ok": True}

    # ───────────────────────── API 输出视图 / 测试 ─────────────────────────
    def api_access(self):
        master = self.get_master_key()
        snap = self.usage_snapshot(days=7)
        accts = self.accounts_of()
        channels = []
        models = []
        seen = set()
        try:
            live_channels = {c["id"]: c for c in self.newapi().list_channels()}
            ch_err = ""
        except Exception as e:
            live_channels, ch_err = {}, str(e)
        for a in accts:
            if not a["channel_id"]:
                continue
            p = PLATFORM_MAP.get(a["platform_id"], {})
            live = live_channels.get(a["channel_id"]) or {}
            u = snap["by_channel"].get(a["channel_id"]) or {}
            ms = [m for m in (a["channel_models"] or "").split(",") if m]
            for m in ms:
                if m not in seen:
                    seen.add(m)
                    models.append(m)
            channels.append({
                "channel_id": a["channel_id"], "account_id": a["id"], "platform_id": a["platform_id"],
                "platform_name": p.get("name", ""), "label": a["label"], "color": p.get("color", "#6366f1"),
                "models": ms, "mode": p.get("api_mode", ""),
                "status": live.get("status", -1), "used_quota": _num(live.get("used_quota")),
                "requests": u.get("requests", 0), "quota_usd": round(u.get("quota_usd", 0.0), 6),
                "base_url": live.get("base_url", ""),
            })
        return {
            "newapi_public_url": self.public_newapi_url(),
            "api_base": self.public_newapi_url() + "/v1",
            "newapi_console": self.public_newapi_url(),
            "master": {"id": master.get("id"), "name": master.get("name"), "key": master.get("key")},
            "models": models, "channels": channels, "channels_error": ch_err,
            "hub_url": self.hub_public_url(),
        }

    def demo_call(self, body, actor="manual"):
        master = self.get_master_key()
        if not master.get("key"):
            raise ApiError("尚未创建 New API 下游令牌，请先执行通道同步")
        model = str(body.get("model") or "demo-credit-model")
        prompt = str(body.get("prompt") or "你好，演示一下积分转 API 的全链路")
        url = self.store.get_setting("newapi_url").rstrip("/") + "/v1/chat/completions"
        payload = {"model": model, "messages": [{"role": "user", "content": prompt}], "stream": False}
        req = urllib.request.Request(url, data=json.dumps(payload).encode("utf-8"), method="POST",
                                     headers={"Content-Type": "application/json",
                                              "Authorization": "Bearer " + master["key"],
                                              "User-Agent": "ai-credit-hub/1.0"})
        t0 = time.time()
        try:
            with urllib.request.urlopen(req, timeout=60) as resp:
                data = json.loads(resp.read().decode("utf-8", "replace"))
        except urllib.error.HTTPError as e:
            raw = e.read().decode("utf-8", "replace")
            raise ApiError(f"调用失败 HTTP {e.code}: {raw[:400]}", 502)
        except Exception as e:
            raise ApiError(f"调用失败: {e}", 502)
        ms = int((time.time() - t0) * 1000)
        content = ""
        try:
            content = data["choices"][0]["message"]["content"]
        except Exception:
            content = ""
        self._cache["logs_ts"] = 0
        self.store.log("demo.call", f"自测调用 {model} 成功（{ms}ms）", actor=actor)
        return {"ok": True, "model": model, "content": content, "usage": data.get("usage"), "elapsed_ms": ms,
                "raw": data}


APP = None


class Handler(BaseHTTPRequestHandler):
    server_version = "AICreditsHub/" + VERSION
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args):
        sys.stderr.write("[http] %s - %s\n" % (self.address_string(), fmt % args))

    # —— 工具 ——
    def _cookies(self):
        c = SimpleCookie()
        try:
            c.load(self.headers.get("Cookie") or "")
        except Exception:
            pass
        return c

    def _user(self):
        tok = self._cookies().get("hub_session")
        if not tok:
            return None
        return APP.store.verify_session(tok.value)

    def _read_body(self):
        try:
            length = int(self.headers.get("Content-Length") or 0)
        except Exception:
            length = 0
        if length <= 0:
            return b""
        if length > 2 * 1024 * 1024:
            raise ApiError("请求体过大", 413)
        return self.rfile.read(length)

    def _send(self, status, headers, body):
        if isinstance(body, str):
            body = body.encode("utf-8")
        self.send_response(status)
        for k, v in headers.items():
            self.send_header(k, v)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Connection", "close")
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    def _send_json(self, status, payload, extra_headers=None):
        # 处理登录 cookie 指令
        headers = {"Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store"}
        cookies = []
        out = dict(payload) if isinstance(payload, dict) else payload
        if isinstance(out, dict):
            if "_cookie" in out:
                tok = out.pop("_cookie")
                cookies.append(f"hub_session={tok}; Path=/; HttpOnly; SameSite=Lax; Max-Age=604800")
            if out.pop("_clear_cookie", False):
                cookies.append("hub_session=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0")
        if cookies:
            headers["Set-Cookie"] = cookies[0] if len(cookies) == 1 else ", ".join(cookies)
        if extra_headers:
            headers.update(extra_headers)
        self._send(status, headers, json.dumps(out, ensure_ascii=False))

    def _serve_static(self, path):
        if path == "/":
            path = "/index.html"
        if path == "/favicon.ico":
            self._send(204, {}, b"")
            return
        rel = path.lstrip("/")
        if rel.startswith("static/"):
            rel = rel[len("static/"):]
        full = os.path.normpath(os.path.join(STATIC_DIR, rel))
        if not full.startswith(STATIC_DIR) or not os.path.isfile(full):
            self._send_json(404, {"error": "not found"})
            return
        ext = os.path.splitext(full)[1].lower()
        ctype = {".html": "text/html; charset=utf-8", ".js": "application/javascript; charset=utf-8",
                 ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml", ".png": "image/png",
                 ".ico": "image/x-icon", ".json": "application/json"}.get(ext, "application/octet-stream")
        with open(full, "rb") as f:
            data = f.read()
        self._send(200, {"Content-Type": ctype, "Cache-Control": "no-cache"}, data)

    # —— 分发 ——
    def _dispatch(self, method):
        parsed = urllib.parse.urlparse(self.path)
        path = urllib.parse.unquote(parsed.path)
        query = urllib.parse.parse_qs(parsed.query)
        try:
            if path.startswith("/adapter/"):
                body_bytes = self._read_body()
                res = handle_adapter(APP, self, method, path, query, body_bytes)
                if res is None:
                    self._send_json(404, {"error": "adapter not found"})
                    return
                self._send(*res)
                return
            if path == "/healthz":
                self._send_json(200, {"ok": True, "version": VERSION})
                return
            if path.startswith("/api/"):
                body = {}
                if method in ("POST", "PATCH", "PUT", "DELETE"):
                    raw = self._read_body()
                    if raw:
                        try:
                            body = json.loads(raw.decode("utf-8", "replace"))
                        except Exception:
                            raise ApiError("请求体不是合法 JSON", 400)
                user = self._user()
                status, payload = APP.handle_api(method, path, query, body if isinstance(body, dict) else {}, user=user)
                self._send_json(status, payload)
                return
            if method in ("GET", "HEAD"):
                self._serve_static(path)
                return
            self._send_json(404, {"error": "not found"})
        except ApiError as e:
            self._send_json(e.code, {"error": e.message})
        except NewAPIError as e:
            self._send_json(502, {"error": str(e)})
        except EngineError as e:
            self._send_json(502, {"error": str(e)})
        except Exception as e:
            tb = traceback.format_exc()
            try:
                APP.store.log("http.error", f"{method} {path}: {e}\n{tb[-1200:]}", level="error")
            except Exception:
                pass
            sys.stderr.write(tb)
            self._send_json(500, {"error": f"服务器内部错误: {e}"})

    def do_GET(self):
        self._dispatch("GET")

    def do_HEAD(self):
        self._dispatch("HEAD")

    def do_POST(self):
        self._dispatch("POST")

    def do_PATCH(self):
        self._dispatch("PATCH")

    def do_PUT(self):
        self._dispatch("PUT")

    def do_DELETE(self):
        self._dispatch("DELETE")


def main():
    global APP
    APP = App()
    APP.start()
    host = os.environ.get("HUB_BIND", "0.0.0.0")
    port = int(os.environ.get("HUB_PORT", "18710"))
    httpd = ThreadingHTTPServer((host, port), Handler)
    httpd.daemon_threads = True
    print(f"[ai-credit-hub] listening on http://{host}:{port}  data={APP.data_dir}", flush=True)
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        APP._stop = True
        httpd.server_close()


if __name__ == "__main__":
    main()