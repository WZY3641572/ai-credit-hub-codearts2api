# -*- coding: utf-8 -*-
"""AI Credits Hub 端到端冒烟测试。

用法：python smoke_test.py [base_url] [admin_user] [admin_password] [--fresh]
默认：http://127.0.0.1:18710 admin <HUB_ADMIN_PASSWORD，默认 changeme-hub-password>
"""
import http.cookiejar
import json
import sys
import urllib.error
import urllib.request

BASE = sys.argv[1] if len(sys.argv) > 1 else "http://127.0.0.1:18710"
USER = sys.argv[2] if len(sys.argv) > 2 else "admin"
PASS = sys.argv[3] if len(sys.argv) > 3 else "changeme-hub-password"

cj = http.cookiejar.CookieJar()
opener = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(cj))
RESULTS = []


def call(method, path, body=None, token=None, expect=200):
    url = BASE + path
    data = json.dumps(body, ensure_ascii=False).encode("utf-8") if body is not None else None
    headers = {"Accept": "application/json"}
    if data is not None:
        headers["Content-Type"] = "application/json"
    if token:
        headers["Authorization"] = "Bearer " + token
    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    try:
        with opener.open(req, timeout=120) as r:
            status, raw = r.status, r.read().decode("utf-8", "replace")
    except urllib.error.HTTPError as e:
        status, raw = e.code, e.read().decode("utf-8", "replace")
    try:
        payload = json.loads(raw) if raw else {}
    except Exception:
        payload = {"raw": raw[:300]}
    return status, payload


def check(name, cond, extra=""):
    RESULTS.append((name, bool(cond), extra))
    print(("  PASS " if cond else "  FAIL ") + name + ((" :: " + str(extra)[:200]) if extra else ""))


def main():
    print(f"== AI Credits Hub smoke test @ {BASE} ==")
    s, p = call("GET", "/healthz")
    check("healthz", s == 200 and p.get("ok"), p)

    s, p = call("POST", "/api/login", {"username": USER, "password": "wrong-password"})
    check("wrong password rejected (401)", s == 401, p)

    s, p = call("POST", "/api/login", {"username": USER, "password": PASS})
    check("admin login", s == 200 and p.get("ok"), p.get("error", ""))

    s, p = call("GET", "/api/overview")
    check("overview stats", s == 200 and "stats" in p and p["stats"]["platforms"] >= 20,
          {"platforms": p.get("stats", {}).get("platforms"), "newapi": p.get("newapi")})

    s, p = call("GET", "/api/platforms")
    ids = [x["id"] for x in p.get("items", [])]
    check("platforms catalog", s == 200 and len(ids) >= 25 and "demo" in ids and "anyrouter" in ids and "doubao" in ids,
          f"{len(ids)} modules")

    s, p = call("GET", "/api/accounts")
    accts = [a for a in p.get("items", []) if a["platform_id"] == "demo"]
    if not accts:
        s, p = call("POST", "/api/accounts", {"platform": "demo", "label": "演示账号", "creds": {}})
        check("create demo account", s == 200 and p.get("ok"), p.get("error", ""))
        demo_id = p["account"]["id"]
    else:
        demo_id = accts[0]["id"]
        print(f"  INFO reuse demo account #{demo_id}")

    s, p = call("GET", "/api/accounts")
    demo = next(a for a in p["items"] if a["id"] == demo_id)
    bal_before = demo["balance"] if demo["balance"] is not None else 0

    s, p = call("POST", f"/api/accounts/{demo_id}/checkin", {})
    res = (p.get("results") or [{}])[0]
    check("demo check-in (+100)", s == 200 and res.get("ok") and res.get("points") == 100, res)

    s, p = call("GET", "/api/accounts")
    demo = next(a for a in p["items"] if a["id"] == demo_id)
    check("balance increased by 100", demo["balance"] is not None and demo["balance"] == bal_before + 100,
          f"{bal_before} -> {demo['balance']}")

    s, p = call("POST", f"/api/accounts/{demo_id}/expose", {})
    check("expose demo -> New API channel", s == 200 and p.get("channel_id", 0) > 0 and "demo-credit-model" in p.get("models", []),
          {k: p.get(k) for k in ("channel_id", "action", "models")} if s == 200 else p)

    s, p = call("GET", "/api/api-access")
    key = (p.get("master") or {}).get("key") or ""
    api_base = p.get("api_base", "")
    check("api-access has base + key + model", s == 200 and key.startswith("sk-") and api_base.endswith("/v1")
          and "demo-credit-model" in p.get("models", []), {"api_base": api_base, "models": p.get("models")})

    # New API 直连 /v1/models
    newapi_base = api_base.rsplit("/v1", 1)[0]
    req = urllib.request.Request(newapi_base + "/v1/models", headers={"Authorization": "Bearer " + key})
    try:
        with urllib.request.urlopen(req, timeout=30) as r:
            models_payload = json.loads(r.read().decode("utf-8", "replace"))
            models_status = r.status
    except urllib.error.HTTPError as e:
        models_status, models_payload = e.code, {"error": e.read().decode("utf-8", "replace")[:200]}
    model_ids = [m.get("id") for m in (models_payload.get("data") or [])] if isinstance(models_payload, dict) else []
    check("New API /v1/models lists demo model", models_status == 200 and "demo-credit-model" in model_ids,
          {"status": models_status, "models": model_ids, "err": models_payload.get("error") if not model_ids else ""})

    s, p = call("POST", "/api/test/demo-call", {"model": "demo-credit-model", "prompt": "冒烟测试：请确认链路"})
    check("end-to-end chat via New API", s == 200 and p.get("ok") and "演示模型" in (p.get("content") or ""),
          {"content": (p.get("content") or "")[:80], "usage": p.get("usage"), "elapsed_ms": p.get("elapsed_ms")} if s == 200 else p)

    s, p = call("GET", "/api/consumption?days=7")
    row = next((x for x in p.get("per_account", []) if x["account_id"] == demo_id), None)
    check("consumption shows per-account usage", s == 200 and row is not None and row["requests"] >= 1 and row["quota_usd"] > 0,
          row)
    check("recent call detail present", len(p.get("recent", [])) >= 1,
          (p.get("recent") or [{}])[0])

    s, p = call("GET", "/api/accounts")
    demo = next(a for a in p["items"] if a["id"] == demo_id)
    check("demo balance decremented by 1 after call", demo["balance"] == bal_before + 100 - 1, demo["balance"])
    check("account usage reflects call", demo["usage"]["requests"] >= 1 and demo["usage"]["quota_usd"] > 0, demo["usage"])

    s, p = call("GET", "/api/overview")
    check("overview shows api stats", p.get("stats", {}).get("api_requests", 0) >= 1 and p.get("stats", {}).get("models", 0) >= 1,
          p.get("stats"))

    s, p = call("GET", "/api/logs?limit=20")
    check("logs endpoint", s == 200 and len(p.get("logs", [])) > 0 and len(p.get("checkin_records", [])) > 0,
          {"logs": len(p.get("logs", [])), "records": len(p.get("checkin_records", []))})

    s, p = call("GET", "/api/settings")
    check("settings endpoint", s == 200 and p.get("auto_checkin_time"), {k: p.get(k) for k in ("auto_checkin_time", "version")})

    s, p = call("POST", "/api/accounts", {"platform": "not-a-platform", "label": "x", "creds": {}})
    check("invalid platform rejected (400)", s == 400, p)

    failed = [r for r in RESULTS if not r[1]]
    print(f"\n== RESULT: {len(RESULTS) - len(failed)}/{len(RESULTS)} passed ==")
    if failed:
        for name, _, extra in failed:
            print("  FAILED:", name, extra)
        sys.exit(1)


if __name__ == "__main__":
    main()