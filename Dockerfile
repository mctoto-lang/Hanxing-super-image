# ─── 镜像源（国内默认，海外环境构建时覆盖）───
# 基础镜像走 DaoCloud 的 Docker Hub 镜像；apk 走阿里云 Alpine 源；
# corepack/pnpm 走 npmmirror（lockfile 完整性校验与源无关，不受影响）。
# 覆盖示例：docker build --build-arg NODE_IMAGE=node:22-alpine \
#   --build-arg NPM_REGISTRY=https://registry.npmjs.org .
ARG NODE_IMAGE=docker.m.daocloud.io/library/node:22-alpine
ARG NPM_REGISTRY=https://registry.npmmirror.com
ARG APK_MIRROR=mirrors.aliyun.com

# 各阶段共用同一份 Alpine 软件源配置。
FROM ${NODE_IMAGE} AS alpine-base
ARG APK_MIRROR
RUN sed -i "s#dl-cdn.alpinelinux.org#${APK_MIRROR}#g" /etc/apk/repositories

# ─── Stage 1: deps ──────────────────────────────────────────────
FROM alpine-base AS deps
ARG NPM_REGISTRY
RUN apk add --no-cache libc6-compat
ENV NPM_CONFIG_REGISTRY=${NPM_REGISTRY} COREPACK_NPM_REGISTRY=${NPM_REGISTRY}
RUN corepack enable && corepack prepare pnpm@11.20.0 --activate

WORKDIR /app

# 仅复制 manifest（含 workspace 文件——pnpm 11 依赖它读取 allowBuilds 构建
# 许可，缺它 sharp/esbuild 等原生依赖构建会被跳过），利用 Docker 层缓存。
# patches/ 必须随行复制：frozen install 要读取 patchedDependencies 引用的
# patch 文件应用并校验哈希，缺失直接失败（增删补丁时与 workspace 同步维护）。
COPY package.json pnpm-lock.yaml* pnpm-workspace.yaml ./
COPY patches/ ./patches/
# pnpm 11.20 会把 --config.fetch-timeout 保留为字符串，导致 AbortSignal.timeout 拒绝请求。
# 环境变量按数字解析，保留慢链路大包下载的 180 秒超时。
RUN --mount=type=cache,id=hanxing-pnpm-v11,target=/pnpm/store \
    pnpm_config_fetch_timeout=180000 pnpm --config.registry="${NPM_REGISTRY}" \
    --config.store-dir=/pnpm/store --config.package-import-method=copy install --frozen-lockfile


# Web 与 worker 共用 FFmpeg 安装层。
FROM alpine-base AS ffmpeg-base
RUN apk add --no-cache ffmpeg

# ─── Stage 2: builder ───────────────────────────────────────────
FROM ffmpeg-base AS builder
ARG NPM_REGISTRY
ENV NPM_CONFIG_REGISTRY=${NPM_REGISTRY} COREPACK_NPM_REGISTRY=${NPM_REGISTRY}
RUN corepack enable && corepack prepare pnpm@11.20.0 --activate

WORKDIR /app

COPY --from=deps /app/node_modules ./node_modules
COPY . .
# The worker may initialize the shared volume before the non-root app.
RUN mkdir -p /app/uploads/.video-input /app/uploads/.video-output && \
    chown 1001:1001 /app/uploads /app/uploads/.video-input

# 构建时需要的环境变量（Next.js 公共变量）
ENV NEXT_TELEMETRY_DISABLED=1
ENV NODE_ENV=production

# 迁移 SQL 与 journal 配套提交（.dockerignore
# 不排除 drizzle/meta），此处直接使用——镜像内绝不能再 generate（无
# snapshot 会从零生成全新初始迁移，导致 migrate 服务执行漂移的迁移链）
RUN pnpm build


# ─── Stage 3: runner ────────────────────────────────────────────
FROM ffmpeg-base AS runner
WORKDIR /app

ENV NODE_ENV=production
ENV NEXT_TELEMETRY_DISABLED=1
ENV PORT=3000
ENV HOSTNAME=0.0.0.0

# 创建非 root 用户
RUN addgroup --system --gid 1001 nodejs && \
    adduser --system --uid 1001 nextjs

# 复制 standalone 产物（含最小 node_modules）
COPY --from=builder /app/.next/standalone ./
COPY --from=builder /app/.next/static ./.next/static
COPY --from=builder /app/public ./public

# 复制 drizzle 迁移文件（迁移由 migrate 服务执行：
# docker compose run --rm migrate；runner 镜像无 drizzle-kit/源码）
COPY --from=builder /app/drizzle ./drizzle

# 创建上传目录并赋权
RUN mkdir -p /app/uploads/.video-input /app/uploads/.video-output && \
    chown nextjs:nodejs /app/uploads /app/uploads/.video-input

# 复制启动脚本
COPY docker-entrypoint.sh /app/docker-entrypoint.sh
RUN sed -i 's/\r$//' /app/docker-entrypoint.sh && chmod +x /app/docker-entrypoint.sh

USER nextjs

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://localhost:3000/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

ENTRYPOINT ["/app/docker-entrypoint.sh"]
CMD ["node", "server.js"]
