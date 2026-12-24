# -*- coding: utf-8 -*-
"""New API 管理接口客户端（基于源码 controller/*.go 核对）。"""
import json
import threading
import time
import urllib.error
import urllib.parse
import urllib.request

QUOTA_PER_UNIT = 500000.0  # New API 默认 500000 quota = $1

# 进程级登录缓存：New API 的 /api/user/login 有 CriticalRateLimit，不能每次请求都登录
_TOKEN_CACHE = {}
_TOKEN_LOCK = threading.Lock()


class NewAPIError(RuntimeError):
    pass


class NewAPIClient:
    def __init__(self, base_url="http://127.0.0.1:18700", username="admin", password="", timeout=20):
        self.base_url = (base_url or "").rstrip("/")
        self.username = username
        self.password = password
        self.timeout = timeout
        self._token = None
        self._token_exp = 0
        self._user_id = None

    # —— 底层 ——
    def _raw(self, method, path, body=None, params=None, headers=None, timeout=None, auth=True):
        url = self.base_url + path
        if params:
            url += "?" + urllib.parse.urlencode(params)
        data = None
        hdrs = {"Accept": "application/json", "User-Agent": "ai-credit-hub/1.0"}
        if body is not None:
            data = json.dumps(body, ensure_ascii=False).encode("utf-8")
            hdrs["Content-Type"] = "application/json"
        if auth:
            token = self._get_token()
            hdrs["Authorization"] = "Bearer " + token
        if headers:
            hdrs.update(headers)
        req = urllib.request.Request(url, data=data, headers=hdrs, method=method)
        try:
            with urllib.request.urlopen(req, timeout=timeout or self.timeout) as resp:
                raw = resp.read().decode("utf-8", "replace")
        except urllib.error.HTTPError as e:
            raw = e.read().decode("utf-8", "replace")
            raise NewAPIError(f"New API HTTP {e.code}: {raw[:300]}")
        except Exception as e:
            raise NewAPIError(f"无法连接 New API（{self.base_url}）: {e}")
        try:
            return json.loads(raw) if raw else {}
        except Exception:
            raise NewAPIError(f"New API 返回非 JSON: {raw[:200]}")

    def _get_token(self):
        now = time.time()
        if self._token and now < self._token_exp - 60:
            return self._token
        cache_key = f"{self.base_url}|{self.username}|{self.password}"
        with _TOKEN_LOCK:
            cached = _TOKEN_CACHE.get(cache_key)
            if cached and now < cached[1] - 60:
                self._token, self._token_exp = cached
                return self._token
            res = self._raw("POST", "/api/user/login",
                            body={"username": self.username, "password": self.password}, auth=False)
            if not res.get("success"):
                raise NewAPIError("New API 登录失败: " + str(res.get("message") or res))
            data = res.get("data") or {}
            self._token = data.get("access_token")
            self._token_exp = float(data.get("expires_at") or (now + 600))
            self._user_id = data.get("id") or self._user_id
            if not self._token:
                raise NewAPIError("New API 登录响应缺少 access_token（版本不兼容？）")
            _TOKEN_CACHE[cache_key] = (self._token, self._token_exp)
            return self._token

    def _api(self, method, path, body=None, params=None, timeout=None):
        res = self._raw(method, path, body=body, params=params, timeout=timeout)
        if isinstance(res, dict) and res.get("success") is False:
            raise NewAPIError(f"New API 调用失败 {path}: {res.get('message') or res}")
        return res

    # —— 状态 / 通道 ——
    def status(self):
        return self._raw("GET", "/api/status", auth=False, timeout=8)

    def whoami(self):
        return self._api("GET", "/api/user/self")

    def list_channels(self, page_size=100):
        res = self._api("GET", "/api/channel/", params={"p": 0, "page_size": page_size, "id_sort": "true"})
        data = res.get("data") or {}
        if isinstance(data, list):
            return data
        return data.get("items") or []

    def create_channel(self, channel):
        return self._api("POST", "/api/channel/", body={"mode": "single", "channel": channel})

    def update_channel(self, channel):
        return self._api("PUT", "/api/channel/", body=channel)

    def delete_channel(self, channel_id):
        return self._api("DELETE", f"/api/channel/{channel_id}")

    # —— 令牌 ——
    def list_tokens(self):
        res = self._api("GET", "/api/token/", params={"p": 0, "page_size": 100})
        data = res.get("data") or {}
        return data.get("items") or []

    def create_token(self, name="aihub", unlimited=True):
        payload = {
            "name": name, "remain_quota": 0, "expired_time": -1,
            "unlimited_quota": bool(unlimited), "model_limits_enabled": False,
            "model_limits": "", "allow_ips": "", "group": "",
        }
        return self._api("POST", "/api/token/", body=payload)

    def get_token_key(self, token_id):
        res = self._api("POST", f"/api/token/{token_id}/key")
        data = res.get("data") or {}
        return data.get("key") or ""

    # —— 日志 ——
    def list_logs(self, page=0, page_size=100, log_type=2, start_ts=None, end_ts=None, channel=None, token_name=None):
        params = {"p": page, "page_size": page_size, "type": log_type}
        if start_ts:
            params["start_timestamp"] = int(start_ts)
        if end_ts:
            params["end_timestamp"] = int(end_ts)
        if channel:
            params["channel"] = channel
        if token_name:
            params["token_name"] = token_name
        res = self._api("GET", "/api/log/", params=params)
        data = res.get("data") or {}
        if isinstance(data, list):
            return data
        return data.get("items") or []