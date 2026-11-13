#!/usr/bin/env bash
# MC-Sync-Server 一键安装脚本（Ubuntu / Debian，apt + systemd）
#
#   sudo bash scripts/install-server.sh [选项]
#
# 设计原则：
#   1) 幂等：重复执行不会覆盖已有的 config.json / token，不会重建已存在的用户和目录。
#   2) --dry-run：只打印将要执行的命令，不落任何改动。
#   3) 口令随机生成：submit.token / admin.token 用 openssl 或 /dev/urandom 生成 32 字节，
#      安装结束在终端打印一次，之后只存在 0640 的文件里。
#   4) 路径与 deploy/mc-sync-server.service、deploy/config.bare.example.json 完全一致：
#        /opt/mc-sync          程序（packages/server/{dist,node_modules} + packages/web/dist）
#        /etc/mc-sync          配置 + token（只读）
#        /var/lib/mc-sync      运行数据（state/snapshots/admin）
#        /srv/mc-sync/repo     整合包文件柜（可写）
#      前端落点：/opt/mc-sync/packages/web/dist。服务端不写 web_dist 时按
#      <server/dist>/../../web/dist 推导，正好命中这一层（与源码树布局同构）。
#      生成 config.json 时也显式写了 web_dist，双保险。
set -euo pipefail

# ------------------------------ 默认参数 ------------------------------
PREFIX="/opt/mc-sync"
CONFIG_DIR="/etc/mc-sync"
DATA_DIR="/var/lib/mc-sync"
REPO_ROOT="/srv/mc-sync/repo"
SERVICE_USER="mc-sync"
SERVICE_NAME="mc-sync-server"
HOST="127.0.0.1"
PORT="38080"
PACK_NAME="GTNH 2.9.0"
MCS_BASE_URL="http://127.0.0.1:23333"
MCS_INSTANCE_DIR=""
DRY_RUN=0
SKIP_BUILD=0
SKIP_NODE_INSTALL=0
ASSUME_YES=0

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"

# ------------------------------ 输出工具 ------------------------------
if [ -t 1 ] && [ "${NO_COLOR:-}" = "" ]; then
  C_RED=$'\033[31m'; C_GRN=$'\033[32m'; C_YEL=$'\033[33m'; C_CYN=$'\033[36m'; C_DIM=$'\033[2m'; C_OFF=$'\033[0m'
else
  C_RED=""; C_GRN=""; C_YEL=""; C_CYN=""; C_DIM=""; C_OFF=""
fi

log()  { printf '%s[install]%s %s\n' "${C_CYN}" "${C_OFF}" "$*"; }
ok()   { printf '%s  ok%s %s\n' "${C_GRN}" "${C_OFF}" "$*"; }
warn() { printf '%swarn%s %s\n' "${C_YEL}" "${C_OFF}" "$*" >&2; }
die()  { printf '%serr %s %s\n' "${C_RED}" "${C_OFF}" "$*" >&2; exit 1; }

# 统一执行入口：dry-run 只打印
run() {
  if [ "${DRY_RUN}" -eq 1 ]; then
    printf '%s  $ %s%s\n' "${C_DIM}" "$*" "${C_OFF}"
    return 0
  fi
  "$@"
}

# dry-run 下的 shell 片段（重定向、管道等无法走 run "$@" 的场景）
run_sh() {
  if [ "${DRY_RUN}" -eq 1 ]; then
    printf '%s  $ %s%s\n' "${C_DIM}" "$*" "${C_OFF}"
    return 0
  fi
  bash -c "$*"
}

# ------------------------------ 帮助 ------------------------------
usage() {
  cat <<'EOF'
MC-Sync-Server 一键安装脚本（Ubuntu / Debian）

用法:
  sudo bash scripts/install-server.sh [选项]

选项:
  -h, --help                显示本帮助后退出
  -n, --dry-run             只打印将要执行的命令，不修改系统
  -y, --yes                 不再询问确认（非交互环境必须加）
      --prefix DIR          安装目录，默认 /opt/mc-sync
      --config-dir DIR      配置目录（含 token，只读），默认 /etc/mc-sync
      --data-dir DIR        运行数据目录，默认 /var/lib/mc-sync
      --repo-root DIR       整合包文件柜，默认 /srv/mc-sync/repo
      --user NAME           运行用户，默认 mc-sync（不存在则创建系统用户）
      --host ADDR           服务端监听地址，默认 127.0.0.1
      --port PORT           服务端监听端口，默认 38080
      --pack-name NAME      整合包名称，写入 config.json 的 pack.name
      --mcs-base-url URL    MCSManager 地址，默认 http://127.0.0.1:23333
      --mcs-instance DIR    容器/宿主上 MCSM 实例目录（填了才写 instanceModsDir / instanceConfigDir）
      --skip-build          跳过 npm 构建，直接用仓库里已有的 dist/ 产物
      --no-install-node     不自动安装 Node.js（默认缺 Node >= 20 时用 NodeSource apt 源安装）

安装后:
  systemctl status mc-sync-server
  systemctl restart mc-sync-server
  journalctl -u mc-sync-server -f
  浏览器打开 http://<host>:<port>/  → 用安装结束打印的管理员口令登录

示例:
  sudo bash scripts/install-server.sh --dry-run
  sudo bash scripts/install-server.sh -y --repo-root /data/gtnh --port 38080
  sudo bash scripts/install-server.sh -y --skip-build --mcs-instance /opt/mcsmanager/daemon/data/InstanceData/xxxx

注意:
  * 安装结束会打印一次随机生成的 submit.token / admin.token，请立即保存；
    之后它们只存在于 /etc/mc-sync/*.token（权限 0640，属主 root:mc-sync）。
  * 重复执行是安全的：已有的 config.json 与 token 不会被覆盖。
EOF
}

# ------------------------------ 参数解析 ------------------------------
while [ $# -gt 0 ]; do
  case "$1" in
    -h|--help)          usage; exit 0 ;;
    -n|--dry-run)       DRY_RUN=1 ;;
    -y|--yes)           ASSUME_YES=1 ;;
    --prefix)           PREFIX="${2:?--prefix 需要参数}"; shift ;;
    --config-dir)       CONFIG_DIR="${2:?--config-dir 需要参数}"; shift ;;
    --data-dir)         DATA_DIR="${2:?--data-dir 需要参数}"; shift ;;
    --repo-root)        REPO_ROOT="${2:?--repo-root 需要参数}"; shift ;;
    --user)             SERVICE_USER="${2:?--user 需要参数}"; shift ;;
    --host)             HOST="${2:?--host 需要参数}"; shift ;;
    --port)             PORT="${2:?--port 需要参数}"; shift ;;
    --pack-name)        PACK_NAME="${2:?--pack-name 需要参数}"; shift ;;
    --mcs-base-url)     MCS_BASE_URL="${2:?--mcs-base-url 需要参数}"; shift ;;
    --mcs-instance)     MCS_INSTANCE_DIR="${2:?--mcs-instance 需要参数}"; shift ;;
    --skip-build)       SKIP_BUILD=1 ;;
    --no-install-node)  SKIP_NODE_INSTALL=1 ;;
    *) die "未知参数: $1（用 --help 查看用法）" ;;
  esac
  shift
done

# 归一化：去掉末尾斜杠
PREFIX="${PREFIX%/}"; CONFIG_DIR="${CONFIG_DIR%/}"; DATA_DIR="${DATA_DIR%/}"; REPO_ROOT="${REPO_ROOT%/}"

# ------------------------------ 前置检查 ------------------------------
preflight() {
  [ "$(id -u)" -eq 0 ] || [ "${DRY_RUN}" -eq 1 ] || die "需要 root 权限，请用 sudo 执行"
  [ -d "${REPO_DIR}/packages/server" ] || die "找不到 ${REPO_DIR}/packages/server，请在仓库内执行本脚本"

  if [ -r /etc/os-release ]; then
    # shellcheck disable=SC1091
    . /etc/os-release
    case "${ID:-}${ID_LIKE:-}" in
      *debian*|*ubuntu*) : ;;
      *) warn "未识别的发行版 ${ID:-unknown}，本脚本按 Debian/Ubuntu 的 apt 流程执行" ;;
    esac
  fi

  if command -v systemctl >/dev/null 2>&1; then :; else
    warn "没有 systemd，将只安装文件、不注册服务"
    HAS_SYSTEMD=0
  fi
  HAS_SYSTEMD="${HAS_SYSTEMD:-1}"

  if [ "${ASSUME_YES}" -eq 0 ] && [ "${DRY_RUN}" -eq 0 ] && [ -t 0 ]; then
    cat <<EOF
即将安装 MC-Sync-Server：
  程序目录   ${PREFIX}
  配置目录   ${CONFIG_DIR}       (含 token，只读)
  数据目录   ${DATA_DIR}
  文件柜     ${REPO_ROOT}
  运行用户   ${SERVICE_USER}
  监听       ${HOST}:${PORT}
继续？[y/N] 
EOF
    read -r reply
    case "${reply}" in y|Y|yes|YES) : ;; *) die "已取消" ;; esac
  fi
}
HAS_SYSTEMD=1

# ------------------------------ 依赖 ------------------------------
node_major() {
  command -v node >/dev/null 2>&1 || { echo 0; return 0; }
  node -v 2>/dev/null | sed 's/^v\([0-9]*\).*/\1/' || echo 0
}

install_node() {
  local major; major="$(node_major)"
  if [ "${major}" -ge 20 ]; then
    ok "Node.js $(node -v) 已满足 >= 20"
    return 0
  fi
  if [ "${SKIP_NODE_INSTALL}" -eq 1 ]; then
    die "Node.js 版本不足（当前 $(node -v 2>/dev/null || echo 未安装)，需要 >= 20），且指定了 --no-install-node"
  fi
  log "安装 Node.js 20 LTS（NodeSource apt 源）"
  run apt-get update -qq
  run apt-get install -y -qq curl ca-certificates gnupg
  if [ "${DRY_RUN}" -eq 1 ]; then
    printf '%s  $ curl -fsSL https://deb.nodesource.com/setup_20.x | bash -%s\n' "${C_DIM}" "${C_OFF}"
  else
    curl -fsSL https://deb.nodesource.com/setup_20.x | bash -
  fi
  run apt-get install -y -qq nodejs
  [ "${DRY_RUN}" -eq 1 ] || ok "Node.js $(node -v) 安装完成"
}

install_build_tools() {
  local missing=""
  for c in curl tar npm; do command -v "${c}" >/dev/null 2>&1 || missing="${missing} ${c}"; done
  if [ -n "${missing}" ]; then
    log "安装基础依赖:${missing}"
    run apt-get update -qq
    # shellcheck disable=SC2086
    run apt-get install -y -qq curl ca-certificates tar${missing}
  fi
}

# ------------------------------ 用户 / 目录 ------------------------------
ensure_user() {
  if id -u "${SERVICE_USER}" >/dev/null 2>&1; then
    ok "用户 ${SERVICE_USER} 已存在"
  else
    log "创建系统用户 ${SERVICE_USER}"
    run useradd --system --home-dir "${DATA_DIR}" --create-home --shell /usr/sbin/nologin "${SERVICE_USER}"
    [ "${DRY_RUN}" -eq 1 ] || ok "已创建用户 ${SERVICE_USER}"
  fi
}

ensure_dirs() {
  log "创建目录"
  run install -d -m 0755 "${PREFIX}"
  run install -d -m 0750 -o root -g "${SERVICE_USER}" "${CONFIG_DIR}"
  run install -d -m 0750 -o "${SERVICE_USER}" -g "${SERVICE_USER}" "${DATA_DIR}"
  run install -d -m 0770 -o "${SERVICE_USER}" -g "${SERVICE_USER}" "${REPO_ROOT}"
  run install -d -m 0750 -o "${SERVICE_USER}" -g "${SERVICE_USER}" "${DATA_DIR}/snapshots"
  run install -d -m 0750 -o "${SERVICE_USER}" -g "${SERVICE_USER}" "${DATA_DIR}/admin"
}

# ------------------------------ 构建 ------------------------------
build_artifacts() {
  if [ "${SKIP_BUILD}" -eq 1 ]; then
    [ -f "${REPO_DIR}/packages/server/dist/server.js" ] || die "--skip-build 但 ${REPO_DIR}/packages/server/dist/server.js 不存在"
    log "跳过构建，使用已有产物"
    return 0
  fi
  log "安装依赖并构建 server"
  if [ -f "${REPO_DIR}/packages/server/package-lock.json" ]; then
    run npm --prefix "${REPO_DIR}/packages/server" ci --no-audit --no-fund
  else
    run npm --prefix "${REPO_DIR}/packages/server" install --no-audit --no-fund
  fi
  run npm --prefix "${REPO_DIR}/packages/server" run build

  log "安装依赖并构建 web"
  if [ -f "${REPO_DIR}/packages/web/package-lock.json" ]; then
    run npm --prefix "${REPO_DIR}/packages/web" ci --no-audit --no-fund
  else
    run npm --prefix "${REPO_DIR}/packages/web" install --no-audit --no-fund
  fi
  run npm --prefix "${REPO_DIR}/packages/web" run build
}

install_artifacts() {
  log "安装程序文件到 ${PREFIX}"
  # 运行期只需要 dist + 生产依赖，不带源码与 devDependencies
  run_sh "rm -rf '${PREFIX}/packages/server/dist'"
  run mkdir -p "${PREFIX}/packages/server" "${PREFIX}/packages/web"
  run cp -a "${REPO_DIR}/packages/server/dist" "${PREFIX}/packages/server/dist"
  run cp -a "${REPO_DIR}/packages/server/package.json" "${PREFIX}/packages/server/package.json"
  if [ -f "${REPO_DIR}/packages/server/package-lock.json" ]; then
    run cp -a "${REPO_DIR}/packages/server/package-lock.json" "${PREFIX}/packages/server/package-lock.json"
  fi
  if [ "${DRY_RUN}" -eq 0 ]; then
    ( cd "${PREFIX}/packages/server" && npm ci --omit=dev --no-audit --no-fund >/dev/null 2>&1 ) \
      || warn "生产依赖安装失败，设备含 devDeps 的 node_modules 可能不完整，请手动执行 npm ci --omit=dev"
  else
    printf '%s  $ (cd %s/packages/server && npm ci --omit=dev)%s\n' "${C_DIM}" "${PREFIX}" "${C_OFF}"
  fi

  # 前端必须落在 <server/dist>/../../web/dist = ${PREFIX}/packages/web/dist
  run_sh "rm -rf '${PREFIX}/packages/web/dist'"
  run cp -a "${REPO_DIR}/packages/web/dist" "${PREFIX}/packages/web/dist"

  # 说明文档顺带装一份，方便运维就地查
  [ -f "${REPO_DIR}/README.md" ] && run cp -a "${REPO_DIR}/README.md" "${PREFIX}/README.md"
  [ -f "${REPO_DIR}/docs/ADMIN_API.md" ] && run cp -a "${REPO_DIR}/docs/ADMIN_API.md" "${PREFIX}/ADMIN_API.md"
  [ -f "${REPO_DIR}/docs/ARCHITECTURE.md" ] && run cp -a "${REPO_DIR}/docs/ARCHITECTURE.md" "${PREFIX}/ARCHITECTURE.md"

  run chown -R root:root "${PREFIX}/packages"
  [ "${DRY_RUN}" -eq 1 ] || ok "程序文件就位"
}

# ------------------------------ 口令与配置 ------------------------------
gen_token() {
  if command -v openssl >/dev/null 2>&1; then
    openssl rand -hex 32
  else
    LC_ALL=C tr -dc 'a-f0-9' < /dev/urandom | head -c 64
  fi
}

ensure_tokens() {
  local submit_file="${CONFIG_DIR}/submit.token"
  local admin_file="${CONFIG_DIR}/admin.token"

  if [ "${DRY_RUN}" -eq 1 ]; then
    printf '%s  $ install -m 0640 -o root -g %s /dev/null %s  # 生成随机 token%s\n' "${C_DIM}" "${SERVICE_USER}" "${submit_file}" "${C_OFF}"
    printf '%s  $ install -m 0640 -o root -g %s /dev/null %s  # 生成随机 token%s\n' "${C_DIM}" "${SERVICE_USER}" "${admin_file}" "${C_OFF}"
    SUBMIT_TOKEN="<dry-run>"; ADMIN_TOKEN="<dry-run>"
    return 0
  fi

  if [ -s "${submit_file}" ]; then
    ok "保留已有 submit.token"
    SUBMIT_TOKEN="$(cat "${submit_file}")"
    SUBMIT_TOKEN_NEW=0
  else
    SUBMIT_TOKEN="$(gen_token)"
    printf '%s\n' "${SUBMIT_TOKEN}" > "${submit_file}.tmp"
    install -m 0640 -o root -g "${SERVICE_USER}" "${submit_file}.tmp" "${submit_file}"
    rm -f "${submit_file}.tmp"
    SUBMIT_TOKEN_NEW=1
  fi

  if [ -s "${admin_file}" ]; then
    ok "保留已有 admin.token"
    ADMIN_TOKEN="$(cat "${admin_file}")"
    ADMIN_TOKEN_NEW=0
  else
    ADMIN_TOKEN="$(gen_token)"
    printf '%s\n' "${ADMIN_TOKEN}" > "${admin_file}.tmp"
    install -m 0640 -o root -g "${SERVICE_USER}" "${admin_file}.tmp" "${admin_file}"
    rm -f "${admin_file}.tmp"
    ADMIN_TOKEN_NEW=1
  fi
}

write_config() {
  local cfg="${CONFIG_DIR}/config.json"
  if [ -f "${cfg}" ]; then
    ok "保留已有配置 ${cfg}（未覆盖）"
    return 0
  fi
  log "生成 ${cfg}"

  local mcs_mods="" mcs_conf=""
  if [ -n "${MCS_INSTANCE_DIR}" ]; then
    mcs_mods="${MCS_INSTANCE_DIR%/}/mods"
    mcs_conf="${MCS_INSTANCE_DIR%/}/config"
  fi

  local payload
  payload="$(cat <<EOF
{
  "_comment": "由 scripts/install-server.sh 生成于 $(date -u +%Y-%m-%dT%H:%M:%SZ)。改完记得 systemctl restart ${SERVICE_NAME}。",
  "repo_root": "${REPO_ROOT}",
  "state_file": "${DATA_DIR}/state.json",
  "snapshot_dir": "${DATA_DIR}/snapshots",
  "snapshot_keep": 20,
  "listen": { "host": "${HOST}", "port": ${PORT} },
  "submit_token": "",
  "submit_token_file": "${CONFIG_DIR}/submit.token",
  "log_file": "",
  "pack": {
    "name": "${PACK_NAME}",
    "mcVersion": "1.7.10",
    "loader": "forge",
    "loaderVersion": "14.23.5.2847",
    "notes": ""
  },
  "dirs": [
    { "path": "mods", "tier": "authoritative", "owner": "both", "mode": "mirror", "exclude": ["**/*.disabled"] },
    { "path": "config", "tier": "authoritative", "owner": "both", "mode": "mirror", "exclude": [] },
    { "path": "resourcepacks", "tier": "authoritative", "owner": "both", "mode": "mirror", "exclude": [] },
    { "path": "scripts", "tier": "authoritative", "owner": "both", "mode": "mirror", "exclude": [] },
    { "path": "journeymap", "tier": "union", "owner": "client", "mode": "union", "exclude": [], "perAccount": true },
    { "path": "schematics", "tier": "union", "owner": "client", "mode": "union", "exclude": [], "perAccount": true },
    { "path": "options.txt", "tier": "union", "owner": "client", "mode": "line-union", "linePrefix": "key_", "perAccount": true }
  ],
  "admin": {
    "enabled": true,
    "token": "",
    "token_file": "${CONFIG_DIR}/admin.token",
    "data_dir": "${DATA_DIR}/admin",
    "config_dirs": ["config"],
    "web_dist": "${PREFIX}/packages/web/dist",
    "client_only_mods": [${CLIENT_ONLY_MODS_JSON}],
    "login_max_attempts": 10,
    "login_window_seconds": 300,
    "session_days": 30,
    "trust_proxy": false
  },
  "mcs": {
    "baseUrl": "${MCS_BASE_URL}",
    "apiKey": "",
    "daemonId": "",
    "instanceUuid": "",
    "instanceModsDir": "${mcs_mods}",
    "instanceConfigDir": "${mcs_conf}",
    "keepFiles": ["forge-1.7.10-10.13.4.1614-1.7.10-universal.jar"]
  }
}
EOF
)"
  if [ "${DRY_RUN}" -eq 1 ]; then
    printf '%s  $ cat > %s <<< (生成的 config.json, %s 字节)%s\n' "${C_DIM}" "${cfg}" "${#payload}" "${C_OFF}"
    return 0
  fi
  printf '%s\n' "${payload}" > "${cfg}"
  chmod 0640 "${cfg}"
  chown root:"${SERVICE_USER}" "${cfg}"
  # 用 node 校验一次语法，避免生成出坏 JSON 让服务反复重启
  if command -v node >/dev/null 2>&1; then
    node -e "JSON.parse(require('fs').readFileSync('${cfg}','utf8'))" \
      || die "生成的 ${cfg} 不是合法 JSON，请检查脚本"
  fi
  ok "配置已生成并通过 JSON 校验"
}

CLIENT_ONLY_MODS_JSON='"angelica","archaicfix","betterfps","betterloadingscreen","controlling","dynamiclights","euphoriapatcher","fpsreducer","gibblestacksize","inventorytweaks","itemphysic","journeymap","lwjgl3ify","mousetweaks","nech","notfine","optifine","schematica","shadersmod","tcnodetracker","unilib","xaero"'

# ------------------------------ systemd ------------------------------
install_service() {
  [ "${HAS_SYSTEMD}" -eq 1 ] || { warn "跳过 systemd 注册"; return 0; }
  local unit_src="${REPO_DIR}/deploy/${SERVICE_NAME}.service"
  [ -f "${unit_src}" ] || die "找不到 ${unit_src}"

  local node_bin; node_bin="$(command -v node || echo /usr/bin/node)"
  log "安装 systemd 单元 ${SERVICE_NAME}"
  if [ "${DRY_RUN}" -eq 1 ]; then
    printf '%s  $ sed -e "s#/usr/bin/node#%s#" -e "s#/opt/mc-sync#%s#" %s > /etc/systemd/system/%s.service%s\n' \
      "${C_DIM}" "${node_bin}" "${PREFIX}" "${unit_src}" "${SERVICE_NAME}" "${C_OFF}"
    printf '%s  $ systemctl daemon-reload && systemctl enable --now %s%s\n' "${C_DIM}" "${SERVICE_NAME}" "${C_OFF}"
    return 0
  fi
  sed -e "s#/usr/bin/node#${node_bin}#g" \
      -e "s#/opt/mc-sync#${PREFIX}#g" \
      -e "s#/etc/mc-sync#${CONFIG_DIR}#g" \
      -e "s#/var/lib/mc-sync#${DATA_DIR}#g" \
      -e "s#/srv/mc-sync/repo#${REPO_ROOT}#g" \
      -e "s#^User=.*#User=${SERVICE_USER}#" \
      -e "s#^Group=.*#Group=${SERVICE_USER}#" \
      "${unit_src}" > "/etc/systemd/system/${SERVICE_NAME}.service"

  systemctl daemon-reload
  systemctl enable "${SERVICE_NAME}" >/dev/null 2>&1 || warn "enable 失败"
  systemctl restart "${SERVICE_NAME}" || {
    warn "服务启动失败，最近日志："
    journalctl -u "${SERVICE_NAME}" -n 40 --no-pager || true
    return 1
  }
  sleep 2
  if systemctl is-active --quiet "${SERVICE_NAME}"; then
    ok "服务已启动"
  else
    warn "服务未处于 active 状态：journalctl -u ${SERVICE_NAME} -n 40"
  fi
}

health_check() {
  [ "${DRY_RUN}" -eq 1 ] && return 0
  command -v curl >/dev/null 2>&1 || return 0
  local url="http://127.0.0.1:${PORT}/health"
  local i
  for i in 1 2 3 4 5 6 7 8 9 10; do
    if curl -fsS --max-time 2 "${url}" >/dev/null 2>&1; then
      ok "健康检查通过: ${url}"
      return 0
    fi
    sleep 1
  done
  warn "健康检查失败: ${url}（若 HOST 不是本机回环，请手动从外部验证）"
  return 0
}

# ------------------------------ 汇总 ------------------------------
summary() {
  local port_display="${PORT}"
  cat <<EOF

${C_GRN}================ MC-Sync-Server 安装完成 ================${C_OFF}

  程序目录 : ${PREFIX}
  配置     : ${CONFIG_DIR}/config.json
  数据     : ${DATA_DIR}
  文件柜   : ${REPO_ROOT}
  访问地址 : http://${HOST}:${port_display}/   (反代到外网时用你的域名)

  ${C_YEL}口令（只显示这一次，请立即保存到密码管理器）${C_OFF}
EOF
  if [ "${DRY_RUN}" -eq 1 ]; then
    echo "    submit.token : <dry-run>"
    echo "    admin.token  : <dry-run>"
  else
    if [ "${SUBMIT_TOKEN_NEW:-0}" -eq 1 ]; then
      echo "    submit.token : ${SUBMIT_TOKEN}   (新生成)"
    else
      echo "    submit.token : (沿用已有文件 ${CONFIG_DIR}/submit.token，未打印)"
    fi
    if [ "${ADMIN_TOKEN_NEW:-0}" -eq 1 ]; then
      echo "    admin.token  : ${ADMIN_TOKEN}   (新生成)"
    else
      echo "    admin.token  : (沿用已有文件 ${CONFIG_DIR}/admin.token，未打印)"
    fi
    echo "    如需重置： sudo rm ${CONFIG_DIR}/admin.token && sudo systemctl restart ${SERVICE_NAME}"
  fi
  cat <<EOF

  常用命令:
    systemctl status ${SERVICE_NAME}
    systemctl restart ${SERVICE_NAME}
    journalctl -u ${SERVICE_NAME} -f
    curl -fsS http://127.0.0.1:${PORT}/health

  首次使用:
    1. 浏览器打开上面的访问地址，用 admin.token 登录
    2. 把整合包文件放进 ${REPO_ROOT}（mods / config / resourcepacks / scripts）
    3. 在网页「客户端」页下载启动器与 agent

EOF
}

# ------------------------------ 主流程 ------------------------------
main() {
  log "仓库目录 ${REPO_DIR}"
  [ "${DRY_RUN}" -eq 1 ] && warn "DRY-RUN 模式：不会做任何实际修改"
  preflight
  if [ "${DRY_RUN}" -eq 0 ]; then install_build_tools; fi
  install_node
  ensure_user
  ensure_dirs
  build_artifacts
  install_artifacts
  ensure_tokens
  write_config
  install_service
  health_check
  summary
}

main "$@"
