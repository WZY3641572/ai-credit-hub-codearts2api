# -*- coding: utf-8 -*-
"""AI Credits Hub 特殊平台兼容性测试：智谱 ZhipuV4 / MiniMax 设备码登录 / OfficeAce 华为云 OAuth。

用法：python special_platforms.py [hub_base] [hub_pass] [newapi_base] [newapi_admin_pass]
默认：http://127.0.0.1:18710 <HUB_ADMIN_PASSWORD，默认 changeme-hub-password> http://127.0.0.1:18700 <NEWAPI_ADMIN_PASSWORD，默认 changeme-newapi-password>
依赖本机 docker 命令（通过 docker exec aihub-hub 在容器内检查/清理登录状态文件与假凭据目录）。
"""
import http.cookiejar
import json
import subprocess
import sys
import time
import urllib.error
import urllib.request

sys.stdout = __import__("io").TextIOWrapper(sys.stdout.buffer, encoding="utf-8")

BASE = sys.argv[1] if len(sys.argv) > 1 else "http://127.0.0.1:18710"
PASS = sys.argv[2] if len(sys.argv) > 2 else "changeme-hub-password"
NA_BASE = sys.argv[3] if len(sys.argv) > 3 else "http://127.0.0.1:18700"
NA_PASS = sys.argv[4] if len(sys.argv) > 4 else "changeme-newapi-password"

cj = http.cookiejar.CookieJar()
opener = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(cj))
na_cj = http.cookiejar.CookieJar()
na_opener = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(na_cj))
NA_JWT = [""]
RESULTS = []
# 注意：Docker Desktop（Windows 绑定挂载）下不要在容器运行时从宿主机直接增删 hub-data 里的文件，
# 否则容器内的 FUSE 视图会缓存过期（表现为 ENOENT / 文件“消失”）。测试统一用 docker exec 在容器内操作。
CONTAINER = "aihub-hub"
ENG_HOME = "/app/data/dsh-checkin-all"
MM_DATA = "/app/data/minimax"


def cexec(args, stdin=None):
    r = subprocess.run(["docker", "exec"] + (["-i"] if stdin is not None else []) + [CONTAINER] + args,
                       input=stdin, capture_output=True, text=True, encoding="utf-8")
    return r.returncode, (r.stdout or "").strip(), (r.stderr or "").strip()


def c_exists(path):
    return cexec(["sh", "-c", f"test -e {path} && echo yes || echo no"])[1] == "yes"


def c_rm(path):
    cexec(["rm", "-rf", path])


def c_write(path, text):
    rc, out, err = cexec(["sh", "-c", f"mkdir -p {path.rsplit('/', 1)[0]} && cat > {path}"], stdin=text)
    if rc != 0:
        raise RuntimeError("write failed: " + err)


def call(method, path, body=None, token=None, timeout=120):
    data = json.dumps(body, ensure_ascii=False).encode("utf-8") if body is not None else None
    headers = {"Accept": "application/json"}
    if data is not None:
        headers["Content-Type"] = "application/json"
    if token:
        headers["Authorization"] = "Bearer " + token
    req = urllib.request.Request(BASE + path, data=data, headers=headers, method=method)
    try:
        with opener.open(req, timeout=timeout) as r:
            status, raw = r.status, r.read().decode("utf-8", "replace")
    except urllib.error.HTTPError as e:
        status, raw = e.code, e.read().decode("utf-8", "replace")
    try:
        payload = json.loads(raw) if raw else {}
    except Exception:
        payload = {"raw": raw[:300]}
    return status, payload


def na_call(method, path, body=None, token=None, raw_base=False, timeout=60):
    data = json.dumps(body, ensure_ascii=False).encode("utf-8") if body is not None else None
    headers = {"Accept": "application/json", "New-Api-User": "1"}
    if data is not None:
        headers["Content-Type"] = "application/json"
    if token:
        headers["Authorization"] = "Bearer " + token
    elif NA_JWT[0]:
        headers["Authorization"] = "Bearer " + NA_JWT[0]
    op = opener if raw_base else na_opener
    req = urllib.request.Request((BASE if raw_base else NA_BASE) + path, data=data, headers=headers, method=method)
    try:
        with op.open(req, timeout=timeout) as r:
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
    print(("  PASS " if cond else "  FAIL ") + name + ((" :: " + str(extra)[:300]) if extra else ""))


def na_channel(cid):
    s, p = na_call("GET", "/api/channel/?p=0&page_size=100")
    for it in (p.get("data") or {}).get("items") or []:
        if it.get("id") == cid:
            return it
    return None


def main():
    print(f"== special platforms test @ {BASE} ==")
    s, p = call("POST", "/api/login", {"username": "admin", "password": PASS})
    check("hub login", s == 200 and p.get("ok"), p)
    s, p = na_call("POST", "/api/user/login", {"username": "admin", "password": NA_PASS})
    NA_JWT[0] = (p.get("data") or {}).get("access_token") or ""
    check("new-api login (jwt)", s == 200 and p.get("success") and bool(NA_JWT[0]), p.get("message", ""))

    # ---------- 1. 平台配置 ----------
    s, p = call("GET", "/api/platforms")
    pm = {x["id"]: x for x in p.get("items", [])}
    zp = pm.get("zhipu", {})
    check("zhipu api_mode=native", zp.get("api_mode") == "native", zp.get("api_mode"))
    check("zhipu newapi_channel_type=26", zp.get("newapi_channel_type") == 26, zp.get("newapi_channel_type"))
    check("zhipu base_url", zp.get("base_url") == "https://open.bigmodel.cn", zp.get("base_url"))
    check("zhipu default models", "glm-4.6" in (zp.get("models") or []), zp.get("models"))
    mm = pm.get("minimax", {})
    check("minimax auth_flow=minimax_device", mm.get("auth_flow") == "minimax_device", mm.get("auth_flow"))
    oa = pm.get("officeace", {})
    check("officeace auth_flow=officeace_oauth", oa.get("auth_flow") == "officeace_oauth", oa.get("auth_flow"))
    s, p = call("GET", "/api/overview")
    st = p.get("stats", {})
    check("overview api_platforms=12", st.get("api_platforms") == 12, st)

    # ---------- 2. 智谱 ZhipuV4 ----------
    print("-- zhipu --")
    s, p = call("POST", "/api/accounts", {"platform": "zhipu", "label": "智谱测试号", "creds": {"api_key": "fake-zhipu-key-for-test"}})
    zid = p.get("id") or p.get("account", {}).get("id")
    check("zhipu add account", s == 200 and zid, p)
    s, p = call("POST", f"/api/accounts/{zid}/expose", {"models": ""})
    check("zhipu expose ok", s == 200 and p.get("channel_id"), p.get("action"))
    cid = p.get("channel_id")
    zc = na_channel(cid) if cid else None
    check("zhipu channel exists", bool(zc), cid)
    if zc:
        check("zhipu channel type=26 (ZhipuV4)", zc.get("type") == 26, zc.get("type"))
        check("zhipu channel base_url=https://open.bigmodel.cn", zc.get("base_url") == "https://open.bigmodel.cn", zc.get("base_url"))
        check("zhipu channel models default", "glm-4.6" in (zc.get("models") or ""), zc.get("models"))
        print("   channel:", json.dumps({k: zc.get(k) for k in ("id", "name", "type", "base_url", "models", "group", "tag")}, ensure_ascii=False))
    # 更新模型（自定义覆盖）
    s, p = call("POST", f"/api/accounts/{zid}/expose", {"models": "glm-4.6, glm-4.5-air"})
    check("zhipu expose update models", s == 200 and p.get("channel_id"), p.get("action"))
    zc = na_channel(cid) if cid else None
    if zc:
        check("zhipu channel models updated", (zc.get("models") or "").replace(" ", "") == "glm-4.6,glm-4.5-air", zc.get("models"))
        check("zhipu channel still type=26", zc.get("type") == 26, zc.get("type"))
    # 通过 New API 真正调用一次，看上游路由
    s, acc = call("GET", "/api/api-access")
    master_key = (acc.get("master") or {}).get("key") or ""
    check("api-access has master key", bool(master_key), (acc.get("api_base"), (acc.get("models") or [])[:5]))
    if master_key:
        t0 = time.time()
        s, r = na_call("POST", "/v1/chat/completions", {"model": "glm-4.6", "messages": [{"role": "user", "content": "hi"}], "max_tokens": 1},
                       token=master_key, timeout=60)
        print(f"   upstream call -> HTTP {s} ({time.time() - t0:.1f}s): {json.dumps(r, ensure_ascii=False)[:260]}")
        check("zhipu upstream routed (got non-success from zhipu auth, not 404/no-channel)",
              s in (401, 403, 400, 500) and "no available channel" not in json.dumps(r, ensure_ascii=False).lower(), s)
    # 清理
    s, p = call("DELETE", f"/api/accounts/{zid}")
    check("zhipu delete account", s == 200, p)
    time.sleep(0.5)
    check("zhipu channel removed from New API", cid and na_channel(cid) is None, cid)

    # ---------- 3. MiniMax 设备码登录 ----------
    print("-- minimax --")
    mm_state = ENG_HOME + "/minimax-login.json"
    c_rm(mm_state)
    s, p = call("POST", "/api/platforms/minimax/login/start", {})
    ok_start = s == 200 and p.get("ok") and p.get("user_code") and p.get("verification_url")
    check("minimax login start", ok_start, {k: p.get(k) for k in ("ok", "status", "user_code", "verification_url", "expires_in", "interval", "region", "error")})
    if ok_start:
        print(f"   user_code={p.get('user_code')}  url={p.get('verification_url')}  expires_in={p.get('expires_in')}s")
        check("minimax state file written", c_exists(mm_state), mm_state)
        s, p2 = call("POST", "/api/platforms/minimax/login/poll", {})
        check("minimax login poll pending", s == 200 and p2.get("ok") and p2.get("status") in ("pending", "slow_down"), p2)
        if c_exists(mm_state):
            _, keys, _ = cexec(["sh", "-c", f"cat {mm_state} | python3 -c 'import sys,json; print(list(json.load(sys.stdin).keys()))' 2>/dev/null || cat {mm_state} | head -c 200"])
            print("   state file:", keys[:200])
            c_rm(mm_state)
        s, p3 = call("POST", "/api/platforms/minimax/login/poll", {})
        check("minimax poll after state removed -> error", s == 400, (s, p3))
    # 假凭据目录 → 验证 MINIMAX_DATA_DIR 生效且签到能读到国内站凭据
    cred_dir = MM_DATA + "/auth/prod/cn/mcode-public"
    c_rm(MM_DATA)
    exp = int((time.time() + 3600) * 1000)
    c_write(cred_dir + "/auth.json", json.dumps({"schemaVersion": 1, "records": {"com.minimax.mcode.oauth.prod.cn\u0000test": {
        "schemaVersion": 1, "accessToken": "fake-access-token", "refreshToken": "fake-refresh-token",
        "tokenType": "Bearer", "clientId": "mcode-public", "scopes": ["agent.default"], "audience": "agent-backend",
        "expiresAtMs": exp, "generation": 1, "loginEpoch": "test-epoch"}}}))
    c_write(cred_dir + "/auth-state.json", json.dumps({"schemaVersion": 1, "status": "authenticated", "storeKind": "file",
        "clientId": "mcode-public", "scopes": ["agent.default"], "audience": "agent-backend", "buildEnv": "prod",
        "region": "cn", "generation": 1, "expiresAtMs": exp, "loginEpoch": "test-epoch"}))
    s, p = call("POST", "/api/accounts", {"platform": "minimax", "label": "MiniMax 测试号"})
    mid = p.get("id") or p.get("account", {}).get("id")
    check("minimax add account row", s == 200 and mid, p)
    if mid:
        s, p = call("POST", f"/api/accounts/{mid}/checkin", timeout=180)
        first = (p.get("results") or [{}])[0]
        s2, al = call("GET", "/api/accounts?platform_id=minimax")
        row = next((x for x in al.get("items", []) if x.get("id") == mid), {})
        print("   minimax checkin result:", json.dumps({"outcome": first.get("outcome"), "message": first.get("message"),
                                                         "status": row.get("status"), "status_msg": row.get("status_msg")}, ensure_ascii=False)[:300])
        check("minimax checkin read credential dir (not '未登录')",
              s == 200 and first.get("outcome") is not None and "未登录" not in str(first.get("message") or ""),
              (s, first.get("outcome"), first.get("message")))
        check("minimax account status marked error/login_required", row.get("status") in ("error", "login_required"), row.get("status"))
        s, p = call("DELETE", f"/api/accounts/{mid}")
        check("minimax delete account row", s == 200, p)
    # 清理假凭据目录（仅测试生成，在容器内删除）
    c_rm(MM_DATA)
    check("fake minimax data dir removed", not c_exists(MM_DATA), MM_DATA)

    # ---------- 4. OfficeAce 华为云 OAuth ----------
    print("-- officeace --")
    oa_state = ENG_HOME + "/officeace-login.json"
    c_rm(oa_state)
    s, p = call("POST", "/api/platforms/officeace/login/start", {})
    ok_oa = s == 200 and p.get("ok") and str(p.get("url", "")).startswith("https://auth.huaweicloud.com/")
    check("officeace login start", ok_oa, {k: (str(p.get(k))[:120] if k == "url" else p.get(k)) for k in ("ok", "status", "expires_in", "error")} if not ok_oa else {"status": p.get("status"), "expires_in": p.get("expires_in"), "url_head": str(p.get("url"))[:90]})
    if ok_oa:
        check("officeace state file written", c_exists(oa_state), oa_state)
        t0 = time.time()
        s, p2 = call("POST", "/api/platforms/officeace/login/poll", {})
        print(f"   poll ({time.time() - t0:.1f}s):", json.dumps(p2, ensure_ascii=False)[:200])
        check("officeace login poll pending", s == 200 and p2.get("ok") and p2.get("status") == "pending", p2)
        print("   state file exists after poll:", c_exists(oa_state))
        c_rm(oa_state)
        s, p3 = call("POST", "/api/platforms/officeace/login/poll", {})
        check("officeace poll after state removed -> error", s == 400, (s, p3))

    print("\n== SUMMARY ==")
    fails = [r for r in RESULTS if not r[1]]
    print(f"{len(RESULTS) - len(fails)}/{len(RESULTS)} passed")
    for n, ok, ex in fails:
        print("  FAILED:", n, ex)
    sys.exit(1 if fails else 0)


if __name__ == "__main__":
    main()