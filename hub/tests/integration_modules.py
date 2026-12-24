# -*- coding: utf-8 -*-
"""验证引擎平台与原生 API 平台两条接入链路（使用占位凭据，完成后清理测试账号）。"""
import http.cookiejar
import json
import sys
import urllib.error
import urllib.request

BASE = sys.argv[1] if len(sys.argv) > 1 else "http://127.0.0.1:18710"
PASS = sys.argv[2] if len(sys.argv) > 2 else "changeme-hub-password"

cj = http.cookiejar.CookieJar()
opener = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(cj))


def call(method, path, body=None):
    data = json.dumps(body, ensure_ascii=False).encode() if body is not None else None
    req = urllib.request.Request(BASE + path, data=data, method=method,
                                 headers={"Content-Type": "application/json", **({"Accept": "application/json"})})
    try:
        with opener.open(req, timeout=150) as r:
            return r.status, json.loads(r.read().decode())
    except urllib.error.HTTPError as e:
        raw = e.read().decode("utf-8", "replace")
        try:
            return e.code, json.loads(raw)
        except Exception:
            return e.code, {"raw": raw[:200]}


def main():
    s, p = call("POST", "/api/login", {"username": "admin", "password": PASS})
    assert s == 200, (s, p)
    ok = True

    # 1) 引擎平台（WPS 灵犀）：账号同步进 dsh-checkin-all，签到走后端引擎，删除同步清理
    s, p = call("POST", "/api/accounts", {"platform": "lingxi", "label": "集成测试-灵犀", "creds": {"wps_sid": "dummy-sid"}})
    print("add lingxi:", s, p.get("account", {}).get("id"), "engine_account_id=", p.get("account", {}).get("engine_account_id"), p.get("error", ""))
    assert s == 200, p
    aid = p["account"]["id"]
    assert p["account"]["engine_account_id"], "engine account id missing"
    s, p = call("POST", f"/api/accounts/{aid}/checkin", {})
    res = (p.get("results") or [{}])[0]
    print("checkin lingxi:", s, {k: res.get(k) for k in ("ok", "outcome", "message")})
    assert s == 200 and res.get("account_id") == aid, p
    s, p = call("DELETE", f"/api/accounts/{aid}")
    print("delete lingxi:", s, p)
    assert s == 200 and p.get("ok")

    # 2) 中转福利站（AnyRouter）：原生 API，一键创建 New API 渠道（手工模型名，跳过上游探测）
    s, p = call("POST", "/api/accounts", {"platform": "anyrouter", "label": "集成测试-AnyRouter",
                                          "creds": {"api_key": "sk-placeholder-for-test"}})
    print("add anyrouter:", s, p.get("account", {}).get("id"), p.get("error", ""))
    assert s == 200, p
    aid2 = p["account"]["id"]
    s, p = call("POST", f"/api/accounts/{aid2}/expose", {"models": "claude-sonnet-4-5,gpt-4o-mini"})
    print("expose anyrouter:", s, {k: p.get(k) for k in ("channel_id", "action", "models")} if s == 200 else p)
    assert s == 200 and p.get("channel_id", 0) > 0, p
    cid = p["channel_id"]
    s, p = call("GET", "/api/api-access")
    ch = next((c for c in p.get("channels", []) if c["channel_id"] == cid), None)
    print("channel in api-access:", {k: ch.get(k) for k in ("channel_id", "platform_name", "mode", "base_url", "models", "requests")} if ch else None)
    assert ch and ch["mode"] == "native" and "claude-sonnet-4-5" in ch["models"]
    s, p = call("DELETE", f"/api/accounts/{aid2}")
    print("delete anyrouter:", s, p)
    assert s == 200

    s, p = call("GET", "/api/api-access")
    assert all(c["channel_id"] != cid for c in p.get("channels", [])), "channel not removed"
    print("== integration modules test: ALL PASS ==")


if __name__ == "__main__":
    main()