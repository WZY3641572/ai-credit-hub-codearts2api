#!/usr/bin/env python3
"""New API 首次初始化（幂等）。

用法：python init_newapi.py [ NEWAPI_BASE_URL ]
默认读取同目录 .env 中的 NEWAPI_ADMIN_PASSWORD，初始化管理员 admin。
"""
import json
import os
import sys
import time
import urllib.error
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))


def load_env(path):
    env = {}
    if os.path.isfile(path):
        with open(path, "r", encoding="utf-8") as f:
            for line in f:
                line = line.strip()
                if not line or line.startswith("#") or "=" not in line:
                    continue
                k, v = line.split("=", 1)
                env[k.strip()] = v.strip()
    return env


def http(method, url, payload=None, timeout=30):
    data = json.dumps(payload).encode() if payload is not None else None
    req = urllib.request.Request(url, data=data, method=method,
                                 headers={"Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return r.status, json.loads(r.read().decode("utf-8", "replace"))
    except urllib.error.HTTPError as e:
        body = e.read().decode("utf-8", "replace")
        try:
            return e.code, json.loads(body)
        except Exception:
            return e.code, {"raw": body}


def main():
    env = load_env(os.path.join(HERE, ".env"))
    base = (sys.argv[1] if len(sys.argv) > 1 else os.environ.get("NEWAPI_BASE_URL")
            or "http://127.0.0.1:18700").rstrip("/")
    user = env.get("NEWAPI_ADMIN_USER", "admin")
    pwd = env.get("NEWAPI_ADMIN_PASSWORD", "changeme-newapi-password")

    # 等待 New API 就绪
    for _ in range(60):
        try:
            code, res = http("GET", base + "/api/setup", timeout=5)
            if code == 200 and res.get("success"):
                break
        except Exception:
            pass
        time.sleep(1)
    else:
        print("New API 尚未就绪:", base)
        return 1

    if res.get("data", {}).get("status"):
        print("New API 已初始化，跳过。")
        return 0

    code, res = http("POST", base + "/api/setup", {
        "username": user,
        "password": pwd,
        "confirmPassword": pwd,
        "SelfUseModeEnabled": True,
        "DemoSiteEnabled": False,
    })
    print("setup:", code, res)
    if code == 200 and res.get("success"):
        print(f"New API 初始化完成，管理员账号：{user}（密码见 deploy/.env）")
        return 0

    # 并发/重试情况下可能已被初始化
    _, chk = http("GET", base + "/api/setup", timeout=5)
    if chk.get("data", {}).get("status"):
        print("New API 已初始化（并发完成）。")
        return 0
    return 1


if __name__ == "__main__":
    sys.exit(main())