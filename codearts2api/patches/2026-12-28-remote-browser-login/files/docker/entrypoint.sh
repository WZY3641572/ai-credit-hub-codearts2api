#!/bin/sh
# codearts2api「friend-merged」入口（本地二次开发合并版）：
#   1) 备好虚拟屏（Xvfb），C2A_VNC=1 时起 x11vnc(5900) 供查看 headful 浏览器窗口
#   2) 拉起内置 CommandCode 反代（127.0.0.1:3050）
#   3) exec 网关主进程
set -e

cd /app || exit 1

# 容器重启后 /tmp 仍保留上一次的锁文件与联机浏览器临时 profile；
# 提前清理，避免 Xvfb 因「Server is already active」起不来、旧会话元数据误连。
rm -rf /tmp/c2a-remote-browser /tmp/c2a-remote-login-* 2>/dev/null || true

# ── 浏览器层：虚拟屏（豆包扫码登录 / 百智云点选验证码 / zcode captcha 需要可见窗口）──
# DISPLAY 已由外部提供时不覆盖。
if [ -z "${DISPLAY:-}" ]; then
  # 只有锁文件里的 PID 仍在时才认为 Xvfb 存活；否则清掉陈旧锁与 socket 再启动。
  LOCK_PID="$(cat /tmp/.X99-lock 2>/dev/null || true)"
  if [ -n "${LOCK_PID}" ] && [ -r "/proc/${LOCK_PID}/cmdline" ] \
     && tr '\0' ' ' < "/proc/${LOCK_PID}/cmdline" 2>/dev/null | grep -q '^Xvfb'; then
    : # 已有存活 Xvfb，直接复用
  else
    rm -f /tmp/.X99-lock /tmp/.X11-unix/X99
    Xvfb :99 -screen 0 1280x900x24 -nolisten tcp >/tmp/xvfb.log 2>&1 &
  fi
  export DISPLAY=:99
  # 等 X socket 就绪（最多 3 秒）；等不到也继续 —— 起不来时下游会给出可读报错。
  i=0
  while [ ! -S /tmp/.X11-unix/X99 ] && [ "${i}" -lt 30 ]; do
    i=$((i + 1))
    sleep 0.1
  done
fi

if [ "${C2A_VNC:-0}" = "1" ]; then
  # ⚠️ x11vnc 不设密码（容器内临时会话），只绑 127.0.0.1 / 可信网络使用。
  x11vnc -display "${DISPLAY}" -rfbport 5900 -nopw -forever -shared -quiet \
    >/tmp/x11vnc.log 2>&1 &
fi

# ── 内置 CommandCode 反代：源码随镜像分发，数据持久化在 /data/commandcodego ──
# 管理令牌与 codearts2api 的 commandcode.json 保持一致（只在本容器内使用）。
mkdir -p /data/commandcodego
ADMIN_TOKEN=""
if [ -f /data/commandcode.json ]; then
  ADMIN_TOKEN=$(node -e "try{const j=JSON.parse(require('fs').readFileSync('/data/commandcode.json','utf8'));process.stdout.write(j.adminToken||'')}catch(e){process.stdout.write('')}" 2>/dev/null || true)
fi
if [ -n "$ADMIN_TOKEN" ]; then
  export CCP_ADMIN_TOKEN="$ADMIN_TOKEN"
fi

CCP_DATA_DIR=/data/commandcodego PORT=3050 HOST=127.0.0.1 \
  node /app/vendor/commandcodego/server.mjs >> /data/commandcodego/server.log 2>&1 &
CC_PID=$!
echo "[entrypoint] builtin CommandCode proxy started (pid=$CC_PID)"

exec node /app/dist-server/index.js