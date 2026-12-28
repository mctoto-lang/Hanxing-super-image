# StarChart 瀚星星图

企业级 AI 图片工作台 · 多租户 SaaS · Docker Compose 自托管

## 技术栈

| 层 | 技术 |
|---|---|
| 框架 | Next.js 16（App Router · Server Components · Server Actions） |
| 语言 | TypeScript（strict） |
| 数据库 | PostgreSQL 16 + Drizzle ORM |
| 缓存/队列 | Redis 7 + ioredis |
| 认证 | Auth.js v5（Credentials） |
| UI | shadcn/ui（Base UI）+ Tailwind CSS v4 · 暗色模式 |
| 包管理 | pnpm 11 |
| 部署 | Docker Compose（多阶段构建 · standalone 输出） |

## 快速开始（开发）

### 1. 环境准备

- Node.js ≥ 22
- pnpm ≥ 11
- PostgreSQL 16 + Redis 7（可用 Docker 一键启动）

```bash
# 启动开发期 PG + Redis
docker compose -f docker-compose.dev.yml up -d
```

### 2. 安装依赖

```bash
pnpm install
```

### 3. 配置环境变量

```bash
cp .env.example .env
# 编辑 .env，至少修改 AUTH_SECRET 和 ENCRYPTION_KEY
```

### 4. 数据库迁移 + 种子

```bash
pnpm db:migrate     # 执行迁移（迁移文件已随仓库提交，无需 generate）
pnpm db:seed        # 种子超管账号
```

### 5. 启动开发服务器

```bash
pnpm dev
```

打开 http://localhost:3000，使用种子超管账号登录（默认 `superadmin`，密码见控制台输出）。

## 生产部署（Docker Compose）

### 1. 准备环境变量

```bash
cp .env.example .env
```

**必须修改的项：**

| 变量 | 说明 |
|---|---|
| `AUTH_SECRET` | 至少 32 字符随机串，`openssl rand -hex 32` |
| `ENCRYPTION_KEY` | 至少 32 字符，用于 API Key 加密落库 |
| `POSTGRES_PASSWORD` | 数据库密码 |
| `SUPERADMIN_PASSWORD` | 超管初始密码（留空则随机生成） |

### 2. 逐个构建镜像

在生产服务器的项目目录逐条执行。每次只构建一个服务，等当前命令成功、1Panel 显示服务器负载回落，再执行下一条。任一步失败就暂停更新。更新已有环境时，构建期间保持旧服务运行。

```bash
docker compose build app  # 构建 Web 镜像
```

```bash
docker compose build worker  # 构建后台任务镜像
```

首次部署、迁移数据库或导入视频素材时，再单独构建迁移镜像。

```bash
docker compose --profile migrate build migrate  # 构建迁移工具镜像
```

### 3. 首次部署时迁移数据库并启动服务

镜像构建成功且服务器负载回落后，单独执行数据库迁移。

```bash
docker compose --profile migrate run --rm --no-deps migrate
```

确认迁移成功后，使用已构建的镜像启动服务。

```bash
docker compose up -d --no-build app worker
```

### 4. 验证

```bash
# 健康检查
curl http://localhost:3000/api/health
# 预期返回 {"status":"healthy","checks":{"postgres":"ok","redis":"ok"}}
```

### 已有生产环境只更新 Web 和 Worker

先检查当前线上版本与目标提交之间的差异。确认生产库已完成之前的迁移，且没有新增 SQL、数据库结构或素材清单变动后，按[第 2 步](#2-逐个构建镜像)依次构建 app 和 worker。保持原有 Compose 项目、环境文件和副本数。构建期间旧服务继续运行，两个镜像都构建成功、负载回落后再切换。

```bash
# 使用已经构建好的镜像更新两个服务
docker compose up -d --no-build app worker

# 等待启动完成，检查 Web 和每个 Worker 的运行状态
docker compose ps app worker

# 在 Web 容器内检查应用、PostgreSQL 和 Redis，不依赖宿主机映射端口
docker compose exec -T app node -e "fetch('http://127.0.0.1:3000/api/health').then(async r => { console.log(await r.text()); process.exitCode = r.ok ? 0 : 1 })"

# 检查全部 Worker 的队列心跳
docker compose exec -T worker node --import tsx scripts/worker-health.ts --all
```

**TEMU 履约接口更新（2026-12）**　[官方 PA 迁移表](https://agentpartner.temu.com/document?cataId=875198836203&docId=929750644349)列出的本批旧接口于 2027-01-03 下线。网站和 Worker 已将采购查询、申报、取消及加入发货台切换到 PA。改量、旧版销售查询已登记 PA 路由，现用分仓销售 V2、发货单查询、装箱和更换物流继续使用 CN。上线时在[卖家中心](https://agentseller.temu.com/open/system-manage/client-manage)核对应用和店铺授权，按官方要求更新令牌。可以先用备货单查询验证读取权限，写入权限需单独核对。

### 已有生产环境更新（含视频素材）

先核对本次 SQL、备份业务库并确认备份可恢复。使用原来的 Compose 项目、生产环境文件和 worker 副本数。拉取目标提交后，按[第 2 步](#2-逐个构建镜像)逐个构建 app、worker 和 migrate。三个镜像均构建成功且服务器负载回落后，进入维护窗口、排空任务并停止旧 app 和 worker，再运行一次发布命令。

```bash
# 维护、排空、停写和最终备份完成后
docker compose --profile migrate run --rm --no-deps migrate pnpm run release:update
# 确认迁移账本、表结构和素材校验结果后
docker compose up -d --no-build app worker
```

`release:update` 先执行数据库迁移，再按 Git 中的 [素材清单](scripts/video-template-sources.json) 将缺少的视频从测试 COS 复制到生产 COS。生产端需要对测试桶的 `video/release-staging/*` 有读取权限，并能读写生产桶的 `video/templates/*`。失败时保留维护状态，修正权限或配置后可重跑。最后用有视频权限的企业账号播放一个新案例并检查 worker 日志。[本机暂存与生产转存](docs/storage-lifecycle.md#视频素材发布)

## 环境变量

| 变量 | 必填 | 说明 |
|---|---|---|
| `DATABASE_URL` | 是 | PostgreSQL 连接串 |
| `REDIS_URL` | 是 | Redis 连接串 |
| `AUTH_SECRET` | 是 | Auth.js 密钥（≥ 32 字符） |
| `ENCRYPTION_KEY` | 是 | AES-256-GCM 加密密钥（≥ 32 字符） |
| `SUPERADMIN_USERNAME` | 否 | 超管用户名（默认 `superadmin`） |
| `SUPERADMIN_PASSWORD` | 否 | 超管密码（留空随机生成） |
| `NEXT_PUBLIC_APP_URL` | 否 | 应用 URL（默认 `http://localhost:3000`） |
| `COS_SECRET_ID` | 否 | 腾讯云 COS（配置后启用对象存储） |
| `COS_SECRET_KEY` | 否 | 同上 |
| `COS_BUCKET` | 否 | 同上 |
| `COS_REGION` | 否 | 同上 |
| `COS_BASE_URL` | 否 | 同上 |
| `CRON_SECRET` | 是 | `/api/cron/*` 的 Bearer token（`env.ts` 启动强校验，缺失拒绝配置定时任务） |
| `QUEUE_POLL_INTERVAL_MS` | 否 | 队列轮询间隔（默认 2000ms） |

## 项目结构

```
src/
├── app/                        # App Router
│   ├── (dashboard)/            # 业务页面（创作/资产/批量/商品）
│   ├── (admin)/admin/          # 企业管理（成员/模型/权限组/积分/日志）
│   ├── (superadmin)/platform/  # 平台管理（企业/用户/系统设置）
│   ├── (auth)/                 # 登录页
│   └── api/                    # Route Handlers
├── components/                 # UI 组件（shadcn/ui + 业务组件）
├── db/
│   ├── schema/                 # Drizzle schema（按域拆分）
│   └── client.ts               # Drizzle 客户端单例
├── lib/                        # 核心库（auth/crypto/redis/storage/env）
├── server/
│   ├── actions/                # Server Actions
│   ├── services/               # 业务服务层
│   └── schemas/                # Zod 校验 schema
└── ...
```

## 常用命令

```bash
pnpm dev              # 开发服务器
pnpm build            # 生产构建
pnpm start            # 生产启动
pnpm typecheck        # 类型检查
pnpm lint             # ESLint
pnpm test             # 单元测试
# 当前快照未追齐，手写增量 SQL 并同步登记 drizzle/meta/_journal.json
pnpm db:migrate       # 执行迁移
pnpm db:studio        # Drizzle Studio（数据库 GUI）
pnpm db:seed          # 种子数据
```

## 多租户架构

- **行级隔离**：所有业务表带 `enterprise_id`，查询强制注入 WHERE 条件
- **角色**：超管（全局）→ 企业主/管理员（本企业）→ 成员（仅自己数据）
- **积分**：企业级共享积分池，全员共享扣减
- **模块开关**：超管为企业配置 `enabled_modules`，成员只能访问已开通模块

## 隔离测试

在独立的本机 PostgreSQL 上创建名称含 `_test` 的测试库，使用独立 Redis 的非零库号。
在测试进程或未跟踪的 `.env.test` 中配置 `TEST_DATABASE_URL`、`TEST_REDIS_URL` 和测试专用的
`AUTH_SECRET`、`ENCRYPTION_KEY`、`CRON_SECRET`。迁移前显式将 `DATABASE_URL` 和 `REDIS_URL`
设为对应的测试地址，确认后运行 `pnpm db:migrate`，再执行 `pnpm test`。测试不回退到日常环境，
上传文件按测试文件使用临时目录，未声明的网络连接会使测试失败。

## 发布核对和对账

参见 [P1、P2 修复与验收记录](docs/p1-p2-acceptance-2026-12-14.md)，其中列出了 0129 至 0132 迁移、
Worker 心跳检查、旧素材过渡要求和供应商逐笔核账步骤。

## 许可

私有项目，未授权不可使用。
