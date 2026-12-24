# -*- coding: utf-8 -*-
"""OpenAI 兼容适配器端点（由 New API 渠道回调）。

- /adapter/demo/v1/*  : 自测演示模型，占用 demo 账号的演示积分（每次调用 -1 积分）。
- /adapter/acc/<id>/v1/* : 预留：后续给网页端平台（即梦/豆包等）做逆向适配时挂在这里。
"""
import json
import secrets
import time
from store import ts_str, QUOTA_PER_UNIT

DEMO_MODEL = "demo-credit-model"


def _json_bytes(obj):
    return json.dumps(obj, ensure_ascii=False).encode("utf-8")


def _err(status, message, etype="invalid_request_error"):
    return status, {"Content-Type": "application/json; charset=utf-8"}, _json_bytes(
        {"error": {"message": message, "type": etype, "code": status}})


def _bearer(handler):
    auth = handler.headers.get("Authorization") or ""
    if auth.lower().startswith("bearer "):
        return auth[7:].strip()
    return (handler.headers.get("x-api-key") or "").strip()


def _demo_answer(messages):
    last_user = ""
    for m in reversed(messages or []):
        if m.get("role") == "user":
            c = m.get("content")
            if isinstance(c, list):
                last_user = " ".join(x.get("text", "") for x in c if isinstance(x, dict))
            else:
                last_user = str(c or "")
            break
    snippet = last_user.strip().replace("\n", " ")[:80]
    return (f"【演示模型 demo-credit-model】请求已成功通过 AI Credits Hub → New API 中转链路。"
            f"你刚才说：“{snippet or '（空）'}”。这是一条本地自测回复，用于验证积分扣除与消耗统计。")


def handle_adapter(app, handler, method, path, query, body_bytes):
    """返回 (status, headers, body_bytes)；不匹配的路径返回 None。"""
    if not path.startswith("/adapter/"):
        return None

    # 路径形如 /adapter/demo/v1/chat/completions 或 /adapter/acc/12/v1/models
    parts = [p for p in path.split("/") if p]
    if len(parts) < 3 or parts[0] != "adapter":
        return _err(404, "unknown adapter path")
    target = parts[1]
    rest = "/" + "/".join(parts[2:])  # e.g. /v1/chat/completions

    if target != "demo":
        return _err(501, "该平台模块的 API 适配器尚待登录后调试（adapter not implemented yet）")

    key = _bearer(handler)
    acct = app.store.query_one("SELECT * FROM accounts WHERE platform_id='demo' AND adapter_key=? AND enabled=1", (key,)) if key else None
    if not acct:
        return _err(401, "invalid adapter key", "authentication_error")

    if method == "GET" and rest == "/v1/models":
        return 200, {"Content-Type": "application/json; charset=utf-8"}, _json_bytes({
            "object": "list",
            "data": [{"id": DEMO_MODEL, "object": "model", "created": int(time.time()), "owned_by": "ai-credit-hub"}],
        })

    if method == "POST" and rest == "/v1/chat/completions":
        try:
            payload = json.loads((body_bytes or b"{}").decode("utf-8", "replace"))
        except Exception:
            return _err(400, "invalid JSON body")
        model = payload.get("model") or DEMO_MODEL
        if not str(model).startswith("demo-"):
            return _err(404, f"model {model} not served by demo adapter")
        balance = acct.get("balance")
        if balance is not None and float(balance) <= 0:
            return _err(402, "演示积分不足，请先在 Hub 中签到领取积分")

        messages = payload.get("messages") or []
        answer = _demo_answer(messages)
        prompt_text = json.dumps(messages, ensure_ascii=False)
        pt = max(8, len(prompt_text) // 3)
        ct = max(8, len(answer) // 2)
        cid = "chatcmpl-demo-" + secrets.token_hex(8)
        created = int(time.time())

        # 扣 1 演示积分 + 记录内部用量
        new_balance = round(max(0.0, float(balance if balance is not None else 0) - 1), 2)
        app.store.execute("UPDATE accounts SET balance=?, balance_updated_at=?, updated_at=? WHERE id=?",
                          (new_balance, ts_str(), ts_str(), acct["id"]))
        app.store.execute(
            "INSERT INTO usage_records(account_id, ts, model, prompt_tokens, completion_tokens, quota, request_id, source)"
            " VALUES(?,?,?,?,?,?,?,?)",
            (acct["id"], ts_str(), str(model), pt, ct, 0.0, cid, "adapter"))

        if payload.get("stream"):
            chunks = []
            first = {
                "id": cid, "object": "chat.completion.chunk", "created": created, "model": model,
                "choices": [{"index": 0, "delta": {"role": "assistant", "content": ""}, "finish_reason": None}],
            }
            chunks.append("data: " + json.dumps(first, ensure_ascii=False) + "\n\n")
            # 按 12 字一段切开
            for i in range(0, len(answer), 12):
                part = {
                    "id": cid, "object": "chat.completion.chunk", "created": created, "model": model,
                    "choices": [{"index": 0, "delta": {"content": answer[i:i + 12]}, "finish_reason": None}],
                }
                chunks.append("data: " + json.dumps(part, ensure_ascii=False) + "\n\n")
            last = {
                "id": cid, "object": "chat.completion.chunk", "created": created, "model": model,
                "choices": [{"index": 0, "delta": {}, "finish_reason": "stop"}],
                "usage": {"prompt_tokens": pt, "completion_tokens": ct, "total_tokens": pt + ct},
            }
            chunks.append("data: " + json.dumps(last, ensure_ascii=False) + "\n\n")
            chunks.append("data: [DONE]\n\n")
            return 200, {"Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-cache"}, \
                "".join(chunks).encode("utf-8")

        resp = {
            "id": cid, "object": "chat.completion", "created": created, "model": model,
            "choices": [{"index": 0, "message": {"role": "assistant", "content": answer}, "finish_reason": "stop"}],
            "usage": {"prompt_tokens": pt, "completion_tokens": ct, "total_tokens": pt + ct},
        }
        return 200, {"Content-Type": "application/json; charset=utf-8"}, _json_bytes(resp)

    return _err(404, "unknown demo adapter endpoint: " + rest)