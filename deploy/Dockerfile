# syntax=docker/dockerfile:1
# mc_sync_server 生产镜像（多阶段构建）
#
# 构建（在仓库根执行）：
#   docker build -f deploy/Dockerfile -t mc-sync-server:0.4.0 .
# 运行（推荐用编排文件，见 deploy/docker-compose.yml）：
#   docker compose -f deploy/docker-compose.yml up -d --build
#
# 镜像内目录约定（与 deploy/config.example.json 里的路径必须一致）：
#   /config        config.json / submit.token / admin.token（只读挂载）
#   /data          state.json、snapshots/、admin/（回收站·历史·agent 包）
#   /repo          权威库（文件柜）
#   /mcs-instance  MCSManager 实例目录
#   /app/dist      服务端编译产物
#   /app/web       管理台前端（resolveWebDist 的候选路径之一）
#
# 关键顺序（踩过的坑）：
#   1. 先 COPY package.json + package-lock.json，再 npm ci，最后才 COPY 源码；
#   2. 否则宿主 node_modules（含 win32 平台二进制）会盖掉容器里装好的 linux 依赖；
#   3. 不要写 `npm ci --omit=dev=false`（npm 视为非法参数，直接 EUSAGE 失败）。

ARG NODE_VERSION=20

# ---------------------------------------------------------------- 公共底座
FROM node:${NODE_VERSION}-bookworm-slim AS node-base
# 不生成 fund/audit 噪音，构建日志干净一点
ENV NPM_CONFIG_FUND=false \
    NPM_CONFIG_AUDIT=false
WORKDIR /src

# ------------------------------------------------- 服务端依赖（含 dev，供 tsc 用）
FROM node-base AS server-deps
COPY packages/server/package.json packages/server/package-lock.json ./packages/server/
RUN npm --prefix packages/server ci

# ------------------------------------------------------------- 服务端编译
FROM server-deps AS server-build
# 源码放在 npm ci 之后，且靠 .dockerignore 排除 node_modules/dist
COPY packages/server ./packages/server
RUN npm --prefix packages/server run build

# ------------------------------------------------- 服务端生产依赖（运行镜像只管跑）
FROM node-base AS server-prod-deps
COPY packages/server/package.json packages/server/package-lock.json ./packages/server/
RUN npm --prefix packages/server ci --omit=dev \
    && npm cache clean --force

# ------------------------------------------------------------- 管理台前端
FROM node-base AS web-build
COPY packages/web/package.json packages/web/package-lock.json ./packages/web/
RUN npm --prefix packages/web ci
COPY packages/web ./packages/web
RUN npm --prefix packages/web run build

# ------------------------------------------------------------- 运行镜像
FROM node:${NODE_VERSION}-bookworm-slim AS runtime

ENV NODE_ENV=production \
    TZ=Asia/Shanghai \
    MCSYNC_CONFIG=/config/config.json

# uid 10001 非 root 运行
RUN groupadd --gid 10001 mcsync \
    && useradd --uid 10001 --gid 10001 --no-create-home --shell /bin/false mcsync

WORKDIR /app

COPY --from=server-prod-deps /src/packages/server/node_modules ./node_modules
COPY --from=server-build /src/packages/server/dist ./dist
COPY --from=server-build /src/packages/server/package.json ./package.json
COPY --from=server-build /src/packages/server/package-lock.json ./package-lock.json
# 管理台前端：落在 /app/web，resolveWebDist 会优先命中这里
COPY --from=web-build /src/packages/web/dist ./web

# 不写 web_dist 时的自动推导（config.ts:resolveWebDist）会先试 <dist>/../../web/dist，
# 再试 <dist>/../web —— 后者在容器里正好是 /app/web，所以不需要软链垫片。

# 数据目录预建并交给运行用户；/config 通常只读挂载，不在这里 chown
RUN mkdir -p /data /repo /mcs-instance \
    && chown -R 10001:10001 /app /data /repo /mcs-instance

USER 10001:10001

EXPOSE 38080
STOPSIGNAL SIGTERM

# 用 node 自带 fetch 打 /health，镜像里不需要装 curl/wget
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
    CMD node -e "fetch('http://127.0.0.1:'+(process.env.MCSYNC_PORT||'38080')+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "dist/server.js", "--config", "/config/config.json"]
