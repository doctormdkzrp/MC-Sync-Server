#!/usr/bin/env bash
# 本地开发：同时启动 server（tsx watch）与 web（vite），Ctrl+C 一起退出。
#
#   bash scripts/dev.sh            # 前端 http://127.0.0.1:5173，后端 http://127.0.0.1:38080
#   bash scripts/dev.sh --help
#
# 说明：
#   * 仓库根没有 package.json（两个子包各自独立），所以本脚本直接用 npm --prefix 调子包。
#   * vite 只把 /api 代理到后端；dev 时前端若还要访问 /health、/manifest 等非 /api 路径，
#     需要通过同源入口（直接开后端端口）验证，浏览器跨端口会受 CORS 限制。
#   * 在没有 deploy/config/config.json 时，用一份临时配置（放在 .dev-tmp/，退出即删）。
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"

# Git Bash / MSYS 下 $PWD 是 /f/Git/... 这种 POSIX 路径，写进 config.json 后
# Node 会把它当「当前盘符下的绝对路径」解析成 F:\f\Git\...，导致 repo_root 不存在。
# 有 cygpath -m 就转成 F:/Git/...（正斜杠，JSON 里不用转义）。
native_path() {
  if command -v cygpath >/dev/null 2>&1; then
    cygpath -m "$1"
  else
    printf '%s\n' "$1"
  fi
}

SERVER_DIR="${ROOT_DIR}/packages/server"
WEB_DIR="${ROOT_DIR}/packages/web"
# 临时开发配置放 deploy/.dev-tmp：deploy/.gitignore 已忽略，不会污染 git status
TMP_DIR="${ROOT_DIR}/deploy/.dev-tmp"
SERVER_PORT="${MCSYNC_PORT:-38080}"
WEB_PORT="${MCSYNC_WEB_PORT:-5173}"

usage() {
  cat <<EOF
用法: bash scripts/dev.sh [选项]

选项:
  -h, --help              显示帮助
      --server-port PORT  后端端口，默认 ${SERVER_PORT}（也可用环境变量 MCSYNC_PORT）
      --web-port PORT     前端端口，默认 ${WEB_PORT}（也可用环境变量 MCSYNC_WEB_PORT）
      --no-install        跳过依赖安装（默认在 node_modules 缺失时自动 npm install）

行为:
  1. 确保 packages/server 与 packages/web 的依赖已安装
  2. 准备临时开发配置 ${TMP_DIR}/config.json（已存在 deploy/config/config.json 时优先用它）
  3. 并行启动: npm --prefix packages/server run dev  (tsx watch)
              npm --prefix packages/web    run dev  (vite)
  4. 任一进程退出或按下 Ctrl+C，另一个也一起结束

EOF
}

while [ $# -gt 0 ]; do
  case "$1" in
    -h|--help) usage; exit 0 ;;
    --server-port) SERVER_PORT="${2:?--server-port 需要参数}"; shift ;;
    --web-port) WEB_PORT="${2:?--web-port 需要参数}"; shift ;;
    --no-install) NO_INSTALL=1 ;;
    *) echo "未知参数: $1（用 --help 查看用法）" >&2; exit 2 ;;
  esac
  shift
done
NO_INSTALL="${NO_INSTALL:-0}"
export MCSYNC_PORT="${SERVER_PORT}"
export MCSYNC_WEB_PORT="${WEB_PORT}"
# 端口在解析参数后可能已变，URL 必须在这之后拼
BACKEND_URL="http://127.0.0.1:${SERVER_PORT}"

command -v node >/dev/null 2>&1 || { echo "需要 Node.js >= 20" >&2; exit 1; }

ensure_deps() {
  local dir="$1" name="$2"
  if [ -d "${dir}/node_modules" ] || [ "${NO_INSTALL}" -eq 1 ]; then
    return 0
  fi
  echo "[dev] 安装 ${name} 依赖"
  if [ -f "${dir}/package-lock.json" ]; then
    npm --prefix "${dir}" ci --no-audit --no-fund
  else
    npm --prefix "${dir}" install --no-audit --no-fund
  fi
}

prepare_config() {
  local existing="${ROOT_DIR}/deploy/config/config.json"
  if [ -f "${existing}" ]; then
    echo "[dev] 使用已有配置 deploy/config/config.json"
    export MCSYNC_DEV_CONFIG="$(native_path "${existing}")"
    return 0
  fi
  mkdir -p "${TMP_DIR}"
  # 配置里必须写原生路径，否则 Node 解析不了 MSYS 的 /f/... 形式
  local repo_native tmp_native web_native
  repo_native="$(native_path "${TMP_DIR}/repo")"
  tmp_native="$(native_path "${TMP_DIR}")"
  web_native="$(native_path "${WEB_DIR}/dist")"
  mkdir -p "${TMP_DIR}/repo/mods" "${TMP_DIR}/repo/config"
  cat > "${TMP_DIR}/config.json" <<EOF
{
  "_comment": "scripts/dev.sh temporary dev config, deleted on exit.",
  "repo_root": "${repo_native}",
  "state_file": "${tmp_native}/state.json",
  "snapshot_dir": "${tmp_native}/snapshots",
  "snapshot_keep": 3,
  "listen": { "host": "127.0.0.1", "port": ${SERVER_PORT} },
  "submit_token": "dev-token",
  "log_file": "",
  "pack": { "name": "dev pack", "mcVersion": "1.7.10", "loader": "forge", "loaderVersion": "14.23.5.2847", "notes": "dev" },
  "dirs": [
    { "path": "mods", "tier": "authoritative", "owner": "both", "mode": "mirror", "exclude": [] },
    { "path": "config", "tier": "authoritative", "owner": "both", "mode": "mirror", "exclude": [] }
  ],
  "admin": {
    "enabled": true,
    "token": "dev-admin",
    "data_dir": "${tmp_native}/admin",
    "config_dirs": ["config"],
    "web_dist": "${web_native}",
    "client_only_mods": ["angelica", "mousetweaks", "schematica"],
    "login_max_attempts": 10,
    "login_window_seconds": 300,
    "session_days": 30,
    "trust_proxy": false
  },
  "mcs": { "baseUrl": "http://127.0.0.1:23333", "apiKey": "", "daemonId": "", "instanceUuid": "", "instanceModsDir": "", "instanceConfigDir": "", "keepFiles": [] }
}
EOF
  echo "[dev] 生成临时配置 ${TMP_DIR##*/}/config.json（repo=${repo_native}）"
  # --config 传给的是 Windows 上的 node，必须给原生路径
  export MCSYNC_DEV_CONFIG="$(native_path "${TMP_DIR}/config.json")"
}

SERVER_PID=""
WEB_PID=""

# npm 在 Windows 上会再套一层 cmd/node 子进程，只 kill npm 本身会留下 tsx / vite
# 这两个孙进程。这里先确认进程还活着，再按「整棵进程树」终止：
#   * Git Bash 下 $! 是 MSYS PID，taskkill 要的是 Windows PID，用 ps -p 查 WINPID；
#   * 类 Unix 环境退化为 kill。
kill_tree() {
  local pid="$1"
  [ -n "${pid}" ] || return 0
  kill -0 "${pid}" 2>/dev/null || return 0
  if command -v taskkill >/dev/null 2>&1; then
    local winpid=""
    winpid="$(ps -p "${pid}" 2>/dev/null | awk 'NR==2 {print $4}')"
    if [ -n "${winpid}" ] && [ "${winpid}" != "0" ]; then
      taskkill //PID "${winpid}" //T //F >/dev/null 2>&1 || true
    fi
    kill -9 "${pid}" 2>/dev/null || true
  else
    kill "${pid}" 2>/dev/null || true
  fi
}

cleanup() {
  local code=$?
  trap - INT TERM EXIT
  kill_tree "${SERVER_PID}"
  kill_tree "${WEB_PID}"
  wait 2>/dev/null || true
  rm -rf "${TMP_DIR}"
  echo "[dev] 已停止；临时目录 ${TMP_DIR##*/} 已清理"
  exit "${code}"
}

main() {
  cd "${ROOT_DIR}"
  ensure_deps "${SERVER_DIR}" server
  ensure_deps "${WEB_DIR}" web
  prepare_config

  trap cleanup INT TERM EXIT

  echo "[dev] 后端 → ${BACKEND_URL}   前端 → http://127.0.0.1:${WEB_PORT}"
  echo "[dev] Ctrl+C 同时退出"

  # 后端：tsx watch 读临时配置
  npm --prefix "${SERVER_DIR}" run dev -- --config "${MCSYNC_DEV_CONFIG}" &
  SERVER_PID=$!

  # 前端：vite（端口通过 MCSYNC_WEB_PORT 传给 vite.config，若未读则用默认 5173）
  npm --prefix "${WEB_DIR}" run dev -- --port "${WEB_PORT}" --strictPort &
  WEB_PID=$!

  # 任一进程退出则整体退出
  set +e
  wait -n "${SERVER_PID}" "${WEB_PID}"
  local rc=$?
  set -e
  echo "[dev] 有进程退出（code=${rc}），正在停止另一个"
  exit "${rc}"
}

main "$@"
