#!/usr/bin/env bash
# 神图君作品集 · VPS 一键部署
# 用法: sudo bash deploy.sh
set -e

APP_NAME="shentu-wall"
APP_DIR="/opt/${APP_NAME}"
DATA_DIR="${APP_DIR}/data"
SERVICE="/etc/systemd/system/${APP_NAME}.service"
PORT="${PORT:-8080}"

say() { printf "\033[36m[*]\033[0m %s\n" "$1"; }
ok()  { printf "\033[32m[✓]\033[0m %s\n" "$1"; }
die() { printf "\033[31m[×]\033[0m %s\n" "$1"; exit 1; }

[ "$(id -u)" -eq 0 ] || die "要用 root 跑：sudo bash deploy.sh"

# ---------- 检查 Node ----------
if ! command -v node >/dev/null 2>&1; then
  say "没装 Node，开始安装"
  if command -v apt-get >/dev/null 2>&1; then
    curl -fsSL https://deb.nodesource.com/setup_20.x | bash -
    apt-get install -y nodejs
  elif command -v dnf >/dev/null 2>&1; then
    dnf install -y nodejs
  elif command -v apk >/dev/null 2>&1; then
    apk add --no-cache nodejs
  else
    die "认不出包管理器，请手动装 Node 18+ 再跑"
  fi
fi

NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
[ "${NODE_MAJOR}" -ge 18 ] || die "Node 版本太低（$(node -v)），需要 18+"
ok "Node $(node -v)"

# ---------- 拷文件 ----------
say "部署到 ${APP_DIR}"
mkdir -p "${APP_DIR}" "${DATA_DIR}"

SRC_DIR="$(cd "$(dirname "$0")" && pwd)"
if [ "${SRC_DIR}" != "${APP_DIR}" ]; then
  cp -f "${SRC_DIR}/server.js"     "${APP_DIR}/"
  cp -f "${SRC_DIR}/package.json"  "${APP_DIR}/"
  rm -rf "${APP_DIR}/public"
  cp -r "${SRC_DIR}/public"        "${APP_DIR}/"
fi
ok "文件已就位"

# ---------- 口令 ----------
ENV_FILE="${APP_DIR}/.env"
if [ -f "${ENV_FILE}" ]; then
  TOKEN="$(grep -oP '(?<=^TOKEN=).*' "${ENV_FILE}" || true)"
fi
if [ -z "${TOKEN:-}" ]; then
  TOKEN="$(head -c 18 /dev/urandom | base64 | tr -d '/+=' | head -c 24)"
  printf 'PORT=%s\nDATA_DIR=%s\nTOKEN=%s\n' "${PORT}" "${DATA_DIR}" "${TOKEN}" > "${ENV_FILE}"
  chmod 600 "${ENV_FILE}"
  ok "已生成导入口令"
else
  ok "沿用已有口令"
fi

# ---------- systemd ----------
say "写 systemd 服务"
cat > "${SERVICE}" <<EOF
[Unit]
Description=ShenTuJun Gallery
After=network.target

[Service]
Type=simple
WorkingDirectory=${APP_DIR}
EnvironmentFile=${ENV_FILE}
ExecStart=$(command -v node) ${APP_DIR}/server.js
Restart=always
RestartSec=5
StandardOutput=append:/var/log/${APP_NAME}.log
StandardError=append:/var/log/${APP_NAME}.log

[Install]
WantedBy=multi-user.target
EOF

systemctl daemon-reload
systemctl enable "${APP_NAME}" >/dev/null 2>&1
systemctl restart "${APP_NAME}"
sleep 2

# ---------- 验证 ----------
if systemctl is-active --quiet "${APP_NAME}"; then
  ok "服务已启动"
else
  die "启动失败，看日志：journalctl -u ${APP_NAME} -n 50 --no-pager"
fi

say "自检 /health"
sleep 1
if command -v curl >/dev/null 2>&1; then
  curl -fsS "http://127.0.0.1:${PORT}/health" && echo || die "健康检查没过"
fi

IP="$(curl -fsS --max-time 5 https://api.ipify.org 2>/dev/null || echo '你的服务器IP')"

cat <<EOF

========================================================
 部署完成
========================================================
 地址      http://${IP}:${PORT}
 导入接口  http://${IP}:${PORT}/api/import
 口令      ${TOKEN}
 数据目录  ${DATA_DIR}
 配置文件  ${ENV_FILE}
 日志      /var/log/${APP_NAME}.log

 常用命令
   systemctl status ${APP_NAME}
   systemctl restart ${APP_NAME}
   journalctl -u ${APP_NAME} -f

 建议再配一层 nginx 反代上 HTTPS，记得透传
 X-Forwarded-For，示例见 nginx.conf.example
========================================================
EOF
