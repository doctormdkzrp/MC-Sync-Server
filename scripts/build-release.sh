#!/usr/bin/env bash
# 构建发布产物到 dist-release/（git 已忽略该目录）。
#
#   bash scripts/build-release.sh [选项]
#
# 产物（dist-release/，每份都附 .sha256）：
#   mc-sync-server-<ver>.tar.gz     server dist + package.json/lock + web dist
#   mc-sync-web-<ver>.zip           仅前端静态文件
#   gtnh-sync-agent-<ver>.jar       Java agent（shadowJar）
#   gtnh-sync-bootstrap-<ver>.jar   Java bootstrap agent
#   SHA256SUMS                      全部产物的校验清单
#
# Gradle 探测顺序：$GRADLE_CMD → 仓库内 gradlew → PATH 上的 gradle → ~/.gradle/wrapper/dists 下最新的 gradle-*/bin/gradle
# Java 探测顺序：$JAVA_HOME → gradle toolchain 已声明的 17；两个 Gradle 工程都要求 JDK 17。
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
DIST_DIR="${ROOT_DIR}/dist-release"

SKIP_SERVER=0
SKIP_WEB=0
SKIP_JAVA=0
CLEAN=0

usage() {
  cat <<EOF
用法: bash scripts/build-release.sh [选项]

选项:
  -h, --help        显示帮助
      --dist DIR    产物目录，默认 dist-release
      --skip-server 只构建 web + java
      --skip-web    只构建 server + java
      --skip-java   不构建 Java agent（没有 JDK 17 时用）
      --clean       构建前清空产物目录

环境变量:
  GRADLE_CMD       指定 gradle 可执行文件（优先于自动探测）
  GRADLE_JAVA_HOME 构建 Java 时使用的 JDK 17 目录（不改动全局 JAVA_HOME）
  VERSION          覆盖版本号（默认读 packages/server/package.json 的 version）

产物:
  dist-release/mc-sync-server-<ver>.tar.gz
  dist-release/mc-sync-web-<ver>.zip
  dist-release/gtnh-sync-agent-<ver>.jar
  dist-release/gtnh-sync-bootstrap-<ver>.jar
  dist-release/SHA256SUMS
EOF
}

while [ $# -gt 0 ]; do
  case "$1" in
    -h|--help) usage; exit 0 ;;
    --dist) DIST_DIR="${2:?--dist 需要参数}"; shift ;;
    --skip-server) SKIP_SERVER=1 ;;
    --skip-web) SKIP_WEB=1 ;;
    --skip-java) SKIP_JAVA=1 ;;
    --clean) CLEAN=1 ;;
    *) echo "未知参数: $1（用 --help 查看用法）" >&2; exit 2 ;;
  esac
  shift
done

log() { printf '[release] %s\n' "$*"; }
die() { printf '[release] 错误: %s\n' "$*" >&2; exit 1; }

need() {
  command -v "$1" >/dev/null 2>&1 || die "缺少命令: $1"
}

# ------------------------------ 版本 ------------------------------
read_version() {
  if [ -n "${VERSION:-}" ]; then printf '%s' "${VERSION}"; return 0; fi
  local v
  v="$(sed -n 's/.*"version"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "${ROOT_DIR}/packages/server/package.json" | head -n1)"
  [ -n "${v}" ] || die "无法确定版本号，请用 VERSION=x.y.z 指定"
  printf '%s' "${v}"
}

# ------------------------------ Java 工具探测 ------------------------------
find_gradle() {
  if [ -n "${GRADLE_CMD:-}" ]; then
    [ -x "${GRADLE_CMD}" ] || [ -f "${GRADLE_CMD}" ] || die "GRADLE_CMD 指向的文件不存在: ${GRADLE_CMD}"
    printf '%s' "${GRADLE_CMD}"; return 0
  fi
  local p
  for p in "${ROOT_DIR}/gradlew" "${ROOT_DIR}/packages/agent/gradlew" "${ROOT_DIR}/packages/agent-bootstrap/gradlew"; do
    if [ -f "${p}" ]; then chmod +x "${p}" 2>/dev/null || true; printf '%s' "${p}"; return 0; fi
  done
  if command -v gradle >/dev/null 2>&1; then printf '%s' "$(command -v gradle)"; return 0; fi
  # 退而求其次：本地 Gradle 发行版缓存里最新的一个
  local cand
  cand="$(ls -d "${HOME}"/.gradle/wrapper/dists/gradle-*/**/bin/gradle 2>/dev/null | sort -V | tail -n1 || true)"
  if [ -n "${cand}" ] && [ -f "${cand}" ]; then printf '%s' "${cand}"; return 0; fi
  cand="$(find "${HOME}/.gradle/wrapper/dists" -maxdepth 5 -type f -name gradle 2>/dev/null | sort -V | tail -n1 || true)"
  if [ -n "${cand}" ]; then printf '%s' "${cand}"; return 0; fi
  return 1
}

find_jdk17() {
  local cand=""
  if [ -n "${GRADLE_JAVA_HOME:-}" ] && [ -x "${GRADLE_JAVA_HOME}/bin/java" ]; then
    printf '%s' "${GRADLE_JAVA_HOME}"; return 0
  fi
  if [ -n "${JAVA_HOME:-}" ] && [ -x "${JAVA_HOME}/bin/java" ]; then
    local v; v="$("${JAVA_HOME}/bin/java" -version 2>&1 | sed -n 's/.*version "\([0-9]*\).*/\1/p' | head -n1)"
    if [ "${v}" = "17" ]; then printf '%s' "${JAVA_HOME}"; return 0; fi
  fi
  # 常见位置：gradle 下载的 toolchain、/usr/lib/jvm 下的 17
  cand="$(ls -d "${HOME}"/.gradle/jdks/*17*/ 2>/dev/null | head -n1 || true)"
  if [ -z "${cand}" ]; then cand="$(ls -d /usr/lib/jvm/*17*/ 2>/dev/null | head -n1 || true)"; fi
  if [ -n "${cand}" ]; then printf '%s' "${cand%/}"; return 0; fi
  return 1
}

build_java() {
  local gradle
  if ! gradle="$(find_gradle)"; then
    log "跳过 Java 构建：未找到 gradle（可用 GRADLE_CMD 指定）"
    return 0
  fi
  local jdk="" jvmargs=()
  if jdk="$(find_jdk17)"; then
    log "使用 JDK 17: ${jdk}"
    jvmargs+=("-Dorg.gradle.java.home=${jdk}")
  else
    log "未探测到 JDK 17，交给 Gradle toolchain 自动下载（首次较慢）"
  fi

  local proj out
  for proj in agent agent-bootstrap; do
    [ -d "${ROOT_DIR}/packages/${proj}" ] || continue
    log "构建 packages/${proj}"
    ( cd "${ROOT_DIR}/packages/${proj}" && \
      "${gradle}" --no-daemon --console=plain "${jvmargs[@]}" assemble )
    # 收集产物：优先 build/libs/*.jar
    local jar
    jar="$(ls -1 "${ROOT_DIR}/packages/${proj}/build/libs/"*.jar 2>/dev/null | grep -v -- '-sources\|-javadoc\|-plain' | head -n1 || true)"
    [ -n "${jar}" ] || die "packages/${proj} 构建后没找到 jar"
    local base
    base="$(basename "${jar}")"
    case "${proj}" in
      agent)          out="gtnh-sync-agent-${VERSION_TAG}.jar" ;;
      agent-bootstrap) out="gtnh-sync-bootstrap-${VERSION_TAG}.jar" ;;
    esac
    cp -f "${jar}" "${DIST_DIR}/${out}"
    log "  产物 ${out}（来自 ${base}）"
  done
}

# ------------------------------ 主流程 ------------------------------
main() {
  need node
  need npm
  cd "${ROOT_DIR}"
  VERSION_TAG="$(read_version)"
  log "版本 ${VERSION_TAG}"

  if [ "${CLEAN}" -eq 1 ] && [ -d "${DIST_DIR}" ]; then
    log "清空 ${DIST_DIR}"
    rm -rf "${DIST_DIR}"
  fi
  mkdir -p "${DIST_DIR}"

  # ---- server + web 构建 ----
  if [ "${SKIP_SERVER}" -eq 0 ] || [ "${SKIP_WEB}" -eq 0 ]; then
    if [ "${SKIP_SERVER}" -eq 0 ]; then
      log "构建 packages/server"
      if [ -f packages/server/package-lock.json ]; then
        npm --prefix packages/server ci --no-audit --no-fund
      else
        npm --prefix packages/server install --no-audit --no-fund
      fi
      npm --prefix packages/server run build
      [ -f packages/server/dist/server.js ] || die "构建后没找到 packages/server/dist/server.js"
    fi
    if [ "${SKIP_WEB}" -eq 0 ]; then
      log "构建 packages/web"
      if [ -f packages/web/package-lock.json ]; then
        npm --prefix packages/web ci --no-audit --no-fund
      else
        npm --prefix packages/web install --no-audit --no-fund
      fi
      npm --prefix packages/web run build
      [ -d packages/web/dist ] || die "构建后没找到 packages/web/dist"
    fi
  fi

  # ---- server tar.gz ----
  if [ "${SKIP_SERVER}" -eq 0 ]; then
    local stage="${DIST_DIR}/.stage-server"
    rm -rf "${stage}"
    # 布局与源码树同构：<root>/packages/server/dist 与 <root>/packages/web/dist，
    # 服务端按 <dist>/../../web/dist 的默认推导才能命中前端。
    mkdir -p "${stage}/packages/server" "${stage}/packages/web"
    cp -a packages/server/dist "${stage}/packages/server/dist"
    cp -a packages/server/package.json "${stage}/packages/server/package.json"
    [ -f packages/server/package-lock.json ] && cp -a packages/server/package-lock.json "${stage}/packages/server/package-lock.json"
    if [ "${SKIP_WEB}" -eq 0 ]; then
      cp -a packages/web/dist "${stage}/packages/web/dist"
    fi
    cp -a deploy/config.bare.example.json "${stage}/config.example.json"
    cp -a deploy/mc-sync-server.service "${stage}/mc-sync-server.service"
    ( cd "${stage}" && find . -type f -print0 | sort -z | xargs -0 sha256sum > MANIFEST.sha256 )
    local tar="${DIST_DIR}/mc-sync-server-${VERSION_TAG}.tar.gz"
    tar -czf "${tar}" -C "${stage}" .
    rm -rf "${stage}"
    log "  ${tar#"${ROOT_DIR}/"}"
  fi

  # ---- web 产物 ----
  # 优先 zip（Linux/macOS 常见）；没有 zip 时退化：
  #   * Windows Git Bash 用 PowerShell 的 ZipFile；
  #   * 再不行就打 tar.gz，不静默跳过——产物必须存在。
  #
  # 注意不要用 Compress-Archive / ZipFile.CreateFromDirectory：两者在 Windows 上
  # 都把目录分隔符写成反斜杠，Linux 的 unzip 会报
  # 「appears to use backslashes as path separators」并解出一批名字里带 `\` 的文件，
  # 前端就成散装垃圾了。这里逐条 CreateEntryFromFile 并手写正斜杠条目名。
  if [ "${SKIP_WEB}" -eq 0 ]; then
    local zipf="${DIST_DIR}/mc-sync-web-${VERSION_TAG}.zip"
    rm -f "${zipf}"
    if command -v zip >/dev/null 2>&1; then
      ( cd packages/web/dist && zip -qr "${zipf}" . )
    elif command -v powershell >/dev/null 2>&1; then
      local src dst
      src="$(cygpath -w "${ROOT_DIR}/packages/web/dist")"
      dst="$(cygpath -w "${zipf}")"
      powershell -NoProfile -Command "
        Add-Type -AssemblyName System.IO.Compression.FileSystem
        \$src = '${src}'
        \$dst = '${dst}'
        if (Test-Path \$dst) { Remove-Item \$dst -Force }
        \$zip = [System.IO.Compression.ZipFile]::Open(\$dst, 'Create')
        try {
          Get-ChildItem -Path \$src -Recurse -File | ForEach-Object {
            \$rel = \$_.FullName.Substring(\$src.Length + 1).Replace('\\', '/')
            [void][System.IO.Compression.ZipFileExtensions]::CreateEntryFromFile(\$zip, \$_.FullName, \$rel)
          }
        } finally { \$zip.Dispose() }
      " >/dev/null
      [ -f "${zipf}" ] || die "PowerShell 没有产出 ${zipf}"
    else
      zipf="${DIST_DIR}/mc-sync-web-${VERSION_TAG}.tar.gz"
      tar -czf "${zipf}" -C packages/web/dist .
    fi
    log "  ${zipf#"${ROOT_DIR}/"}"
  fi

  # ---- java ----
  if [ "${SKIP_JAVA}" -eq 0 ]; then
    build_java
  else
    log "按 --skip-java 跳过 Java 构建"
  fi

  # ---- 校验清单 ----
  log "生成 SHA256SUMS"
  ( cd "${DIST_DIR}" && rm -f SHA256SUMS && for f in *; do [ -f "${f}" ] || continue; [ "${f}" = "SHA256SUMS" ] && continue; sha256sum "${f}"; done > SHA256SUMS )
  [ -s "${DIST_DIR}/SHA256SUMS" ] || die "SHA256SUMS 生成失败"

  echo
  log "构建完成，产物在 ${DIST_DIR#"${ROOT_DIR}/"}/："
  sed 's/^/    /' "${DIST_DIR}/SHA256SUMS"
}

main "$@"
