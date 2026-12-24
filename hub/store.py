# -*- coding: utf-8 -*-
"""SQLite 存储、凭据加密、会话签名与公共工具。"""
import base64
import datetime as dt
import hashlib
import hmac
import json
import os
import secrets
import sqlite3

from cryptography.fernet import Fernet

CN_TZ = dt.timezone(dt.timedelta(hours=8))
QUOTA_PER_UNIT = 500000.0


def now_cn():
    return dt.datetime.now(CN_TZ)


def ts_str(d=None):
    d = d or now_cn()
    return d.strftime("%Y-%m-%d %H:%M:%S")


def today_cn():
    return now_cn().strftime("%Y-%m-%d")


SCHEMA = """
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL DEFAULT '');
CREATE TABLE IF NOT EXISTS accounts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  platform_id TEXT NOT NULL,
  label TEXT NOT NULL,
  creds_enc TEXT NOT NULL DEFAULT '',
  engine_account_id TEXT NOT NULL DEFAULT '',
  enabled INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL DEFAULT 'idle',
  status_msg TEXT NOT NULL DEFAULT '',
  balance REAL,
  balance_unit TEXT NOT NULL DEFAULT '',
  balance_updated_at TEXT NOT NULL DEFAULT '',
  today_gain REAL NOT NULL DEFAULT 0,
  today_date TEXT NOT NULL DEFAULT '',
  total_gain REAL NOT NULL DEFAULT 0,
  channel_id INTEGER NOT NULL DEFAULT 0,
  channel_models TEXT NOT NULL DEFAULT '',
  adapter_key TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS checkin_records (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  account_id INTEGER NOT NULL DEFAULT 0,
  platform_id TEXT NOT NULL DEFAULT '',
  ts TEXT NOT NULL DEFAULT '',
  ok INTEGER NOT NULL DEFAULT 0,
  outcome TEXT NOT NULL DEFAULT '',
  points REAL NOT NULL DEFAULT 0,
  message TEXT NOT NULL DEFAULT '',
  detail TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS balance_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  account_id INTEGER NOT NULL,
  ts TEXT NOT NULL,
  balance REAL,
  unit TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS usage_records (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  account_id INTEGER NOT NULL DEFAULT 0,
  ts TEXT NOT NULL,
  model TEXT NOT NULL DEFAULT '',
  prompt_tokens INTEGER NOT NULL DEFAULT 0,
  completion_tokens INTEGER NOT NULL DEFAULT 0,
  quota REAL NOT NULL DEFAULT 0,
  request_id TEXT NOT NULL DEFAULT '',
  source TEXT NOT NULL DEFAULT 'hub'
);
CREATE TABLE IF NOT EXISTS logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts TEXT NOT NULL,
  level TEXT NOT NULL DEFAULT 'info',
  actor TEXT NOT NULL DEFAULT 'system',
  event TEXT NOT NULL DEFAULT '',
  message TEXT NOT NULL DEFAULT ''
);
"""


class Store:
    def __init__(self, data_dir):
        self.data_dir = data_dir
        os.makedirs(data_dir, exist_ok=True)
        self.db_path = os.path.join(data_dir, "hub.db")
        self.key_path = os.path.join(data_dir, "secret.key")
        if not os.path.exists(self.key_path):
            with open(self.key_path, "wb") as f:
                f.write(Fernet.generate_key())
        with open(self.key_path, "rb") as f:
            self.fernet = Fernet(f.read().strip())
        with self.db() as conn:
            conn.executescript(SCHEMA)
        if not self.get_setting("session_secret"):
            self.set_setting("session_secret", secrets.token_hex(32))

    # —— SQLite ——
    def db(self):
        conn = sqlite3.connect(self.db_path, timeout=20)
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA journal_mode=WAL")
        return conn

    def query(self, sql, args=()):
        with self.db() as conn:
            return [dict(r) for r in conn.execute(sql, args).fetchall()]

    def query_one(self, sql, args=()):
        rows = self.query(sql, args)
        return rows[0] if rows else None

    def execute(self, sql, args=()):
        with self.db() as conn:
            cur = conn.execute(sql, args)
            conn.commit()
            return cur.lastrowid

    # —— settings ——
    def get_setting(self, key, default=""):
        row = self.query_one("SELECT value FROM settings WHERE key=?", (key,))
        return row["value"] if row else default

    def set_setting(self, key, value):
        self.execute("INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
                     (key, str(value)))

    # —— crypto ——
    def encrypt(self, obj):
        raw = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        return self.fernet.encrypt(raw).decode("ascii")

    def decrypt(self, token):
        if not token:
            return {}
        try:
            return json.loads(self.fernet.decrypt(token.encode("ascii")).decode("utf-8"))
        except Exception:
            return {}

    # —— logs ——
    def log(self, event, message="", level="info", actor="system"):
        self.execute("INSERT INTO logs(ts,level,actor,event,message) VALUES(?,?,?,?,?)",
                     (ts_str(), level, actor, event, message[:1000]))

    # —— auth ——
    @staticmethod
    def hash_password(pw, salt=None):
        salt = salt or secrets.token_hex(12)
        h = hashlib.pbkdf2_hmac("sha256", pw.encode("utf-8"), salt.encode("utf-8"), 120000)
        return f"{salt}${base64.b64encode(h).decode()}"

    @staticmethod
    def verify_password(pw, stored):
        try:
            salt, digest = stored.split("$", 1)
            h = hashlib.pbkdf2_hmac("sha256", pw.encode("utf-8"), salt.encode("utf-8"), 120000)
            return hmac.compare_digest(base64.b64encode(h).decode(), digest)
        except Exception:
            return False

    def _sign(self, payload):
        key = self.get_setting("session_secret").encode()
        return hmac.new(key, payload.encode(), hashlib.sha256).hexdigest()

    def make_session(self, user, ttl=86400 * 7):
        exp = int(now_cn().timestamp()) + ttl
        payload = f"{user}|{exp}"
        return payload + "|" + self._sign(payload)

    def verify_session(self, token):
        if not token or token.count("|") != 2:
            return None
        user, exp, sig = token.split("|")
        payload = f"{user}|{exp}"
        if not hmac.compare_digest(self._sign(payload), sig):
            return None
        try:
            if int(exp) < int(now_cn().timestamp()):
                return None
        except Exception:
            return None
        return user


def mask_secret(s):
    if not s:
        return ""
    s = str(s)
    if len(s) <= 8:
        return "****"
    return s[:4] + "…" + s[-4:]