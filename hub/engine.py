# -*- coding: utf-8 -*-
"""Node 引擎桥接（dsh-checkin-all）子进程封装。"""
import json
import os
import subprocess


class EngineError(RuntimeError):
    pass


class Engine:
    def __init__(self, node_bin="node", bridge_dir="/app/engine", home_dir="/app/data/dsh-checkin-all"):
        self.node_bin = node_bin
        self.bridge = os.path.join(bridge_dir, "bridge.mjs")
        self.home_dir = home_dir
        os.makedirs(home_dir, exist_ok=True)

    def _env(self):
        env = os.environ.copy()
        env["DSH_CHECKIN_ALL_HOME"] = self.home_dir
        env["HOME"] = os.environ.get("HOME") or self.home_dir
        # MiniMax Code 的 OAuth 凭据目录（dsh-checkin-all 读 MINIMAX_DATA_DIR）
        # 放到 Hub 数据卷下，容器重建后不丢，Hub 侧也可直接查看 / 备份
        env["MINIMAX_DATA_DIR"] = os.path.join(os.path.dirname(self.home_dir.rstrip("/\\")), "minimax")
        return env

    def call(self, *args, timeout=120):
        cmd = [self.node_bin, self.bridge, *[str(a) for a in args]]
        try:
            proc = subprocess.run(cmd, capture_output=True, text=True, encoding="utf-8", errors="replace",
                                  timeout=timeout, env=self._env(), cwd=os.path.dirname(self.bridge))
        except subprocess.TimeoutExpired:
            raise EngineError(f"引擎执行超时（>{timeout}s）: {' '.join(args[:2])}")
        except FileNotFoundError as e:
            raise EngineError(f"找不到 node: {e}")
        stdout = (proc.stdout or "").strip()
        line = stdout.splitlines()[-1] if stdout else ""
        try:
            data = json.loads(line)
        except Exception:
            raise EngineError(f"引擎输出无法解析: {stdout[-400:] or proc.stderr[-400:]}")
        if isinstance(data, dict) and data.get("ok") is False and cmd[2] in ("add-account", "remove-account", "set-time"):
            raise EngineError(data.get("error") or "引擎返回失败")
        return data

    # —— 高层方法 ——
    def meta(self):
        return self.call("meta", timeout=40).get("meta", [])

    def accounts(self):
        return self.call("accounts", timeout=40).get("accounts", {})

    def status_all(self):
        return self.call("status", "all", timeout=60)

    def status(self, provider, timeout=120):
        return self.call("status", provider, timeout=timeout).get("providers", {}).get(provider, {})

    def add_account(self, provider, entry):
        return self.call("add-account", provider, json.dumps(entry, ensure_ascii=False), timeout=40)

    def remove_account(self, provider, account_id):
        return self.call("remove-account", provider, str(account_id), timeout=40)

    def checkin(self, provider, timeout=180):
        return self.call("checkin", provider, timeout=timeout)

    def checkin_all(self, timeout=900):
        return self.call("checkin-all", timeout=timeout)

    def panel(self, provider, timeout=120):
        return self.call("panel", provider, timeout=timeout)

    def get_config(self):
        return self.call("config", timeout=40).get("config", {})

    def set_time(self, hhmm):
        return self.call("set-time", hhmm, timeout=40)

    def set_enabled(self, flag):
        return self.call("set-enabled", "1" if flag else "0", timeout=40)

    # —— 特殊平台的交互式授权登录（MiniMax 设备码 / OfficeAce 华为云 OAuth）——
    def minimax_login_start(self, region="cn"):
        return self.call("minimax-login-start", region, timeout=40)

    def minimax_login_poll(self):
        return self.call("minimax-login-poll", timeout=40)

    def officeace_login_start(self):
        return self.call("officeace-login-start", timeout=40)

    def officeace_login_poll(self):
        return self.call("officeace-login-poll", timeout=60)