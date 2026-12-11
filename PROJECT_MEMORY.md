# 项目记忆

> 整理于 2026-11-30：从旧工具的 98 份项目记忆提炼，并按仓库 `5280cee` 核对。本文记录长期约束与尚需跟进的事项，不替代 [README](README.md)、[项目开发手册](项目开发手册.md) 和代码。旧记忆中的「未提交」「待部署」、测试数量及早期方案均是当时状态；遇到冲突以当前代码和实际运行环境为准。

## 项目与业务边界

- StarChart 瀚星星图是多租户 AI 图片工作台。当前技术栈为 Next.js 16.3 / React 19 / TypeScript、PostgreSQL 16 + Drizzle、Redis、Auth.js v5、Base UI + Tailwind CSS v4、pnpm 11；生产使用 Docker Compose。页面在 `src/app/`，Server Actions 在 `src/server/actions/`，业务服务在 `src/server/services/`，Schema 在 `src/db/schema/`，独立消费者入口为 `scripts/worker.ts`。
- 业务读写必须携带企业作用域；角色、企业开通模块和权限组共同决定访问权。`src/proxy.ts` 只做粗粒度路由守卫，页面和 Action 仍须用当前上下文做模块及租户校验。模块键以 [`MODULE_NAMES`](src/db/schema/_shared.ts) 为准；新增键时还要检查存量企业 `enabled_modules` 的迁移回填，不能只添加导航和权限组表单。
- TEMU 工作台使用官方开放接口，店铺关联应用主体；跨店查询、同步和聚合必须保留店铺及企业作用域。无真实应用的企业可进入内置演示模式，演示店和真实同步、库存要隔离。TEMU 业务操作按对应 tab 模块权限守卫，店铺管理另需企业管理员权限。接口未授权或参数无法确认时，不展示无法使用的功能；先在 [TEMU 接口文档](docs/temu-openapi-guide.md) 记录状态和恢复条件。
- 全托调价查询和人工确认使用 PA 的 `bg.glo.full.adjust.price.page.query`、`bg.glo.full.adjust.price.batch.review`。旧接口于 2026-11-30 停用。工作台沿用原有店铺权限、查询过滤和 30 秒缓存。2026-12-04 指定全托试点的官方只读查询返回 `7000022`。需核对自研应用权限、店铺重新授权及本站凭证，再验证同一接口。该调价查询暂缓向 Agent 开放。[官方迁移说明](https://agentpartner.temu.com/document?cataId=875198836203&docId=929750644349)
- TEMU 对部分海外备货单的建单和改包执行单 SKU 单包最低 5 件，可省略该 SKU 表示 0 件。仓区用于提醒和自动分箱建议，具体是否强制由 TEMU 业务回执判定。自动分箱保留各 SKU 总数和箱容。通用码 `2000000` 需结合数量、标签等官方原文处理。单据和 SKU 均可唯一确认时，服务端短时复用明确的最低件数回执以拦截同条件重试。[官方分箱公告](https://agentpartner.temu.com/announcement-detail?announcementId=32517817806)
- TEMU 广告族接口按应用主体共享限速，不能只按店铺分桶；`src/lib/temu-api/ad-params.ts` 已集中处理。广告详情接口的 `230012000` 还可能由混入其他 mall 的商品 ID 引起，排障时同时核对店铺归属与入参。
- 库存业务当前按**主仓单仓**操作，底层表仍保留 `warehouse_id`；早期「多仓调拨」方案已被后续改动取代。库存与飞书表格没有在线同步。系统内装箱发货在官方 `packing.send` 成功后扣库存，不在创建发货单时预占；工厂直发和未建档货号有独立处理。改动前核对 `src/server/services/inventory-core.ts` 与 `src/server/actions/temu-ship.ts`。
- 选品工具已有数据任务、发现、市场、监控及评论链路，抓取由 Apify 和 worker 处理；不可沿用旧记忆里「全部仍为占位页」的描述。旧 `/agent` 工坊已移除，`/workspace` 的工作台 Agent 仍在；`src/server/services/agent/` 中的共享文件仍被后者依赖，不能按旧工坊残留直接清理。

- 企业开放平台默认关闭，由超管逐企业开通。企业管理员在「开放平台 → MCP 工具」创建连接。权限矩阵可按主仓或 TEMU 自研应用对比连接，只提交改动的授权项。应用授权覆盖其已启用的真实店铺，旧逐店授权在明确调整前保留原范围。密钥撤销可在「连接与密钥」操作，业务审计可在「调用记录」查询。主仓按整仓分别授权查询、入库、出库和盘点。写入的 `operationId` 在企业和连接内唯一，重复提交返回原回执。`requestId` 对应一次 HTTP 或 MCP 请求。主仓库存、流水和操作回执在同一事务落库，盘点校验预期余额。[动作目录](src/lib/open-platform/catalog.ts) · [库存事务](src/server/services/open-platform/stock-operations.ts)
- TEMU 开放查询按企业、连接、店铺和具体动作授权，凭证保存在网站。具备主仓读取权限时才能取得商品的主仓余额。公开文档以可搜索、按模块筛选的工具目录为入口，详情提供 MCP、HTTP 和回执示例。网页、Agent 指南和 OpenAPI 共用动作目录，仅使用虚构示例。开放文档与更新日志共用顶部流动组件，文档主题为紫色。[店铺动作](src/lib/open-platform/temu-catalog.ts) · [开放文档](src/app/open/docs/page.tsx)
- 开放平台 v1.3 支持 TEMU 备货申报、加入发货台、建发货单、装箱发货、模板发新品、换轮播图和挂载已转码视频。店铺及动作按连接授权。写入经 0121 操作队列交给 worker，向 TEMU 发送前复核授权，同一店铺的 MCP 写入串行。HTTP 202 表示已登记，通过原操作号回查，超时或证据不足时标待核实。确认发货沿用站内库存检查和扣减，箱唛在站内打印。全托已有商品标题在已核对的官方更新接口中没有公开字段。发新品时支持设置标题。[写入目录](src/lib/open-platform/temu-write-catalog.ts) · [队列](src/server/services/open-platform/temu-write-worker.ts) · [TEMU 接口说明](docs/temu-openapi-guide.md)

- 站内和开放平台装箱共用企业与发货单号的提交记录。整个批次认领成功后才发送。官方明确拒绝可重新提交。官方已受理或结果待核实时，换店铺也会阻止重复提交，先核对官方发货单状态。[装箱提交记录](src/server/services/temu-packing-submissions.ts)

## 开发与验证约定

- 用户要求：没有明确指示时不执行 `git commit` 或 `git push`。遇到会改变产品口径的真实歧义先确认；已经确定的规则可直接实现。未经验证的线上状态不要按旧记忆推断。
- 遵守 [AGENTS.md](AGENTS.md) 的 Next.js 版本规则，写代码前查本仓库 `node_modules/next/dist/docs/` 中相关指南。`"use server"` 文件只导出异步服务端入口；客户端表单校验使用 `src/lib/forms/schemas.ts` 的安全数据层，服务端 Schema 仍是最终校验依据，避免把数据库模块打入客户端包。
- Server Action 收紧 Zod 入参后，旧浏览器标签页可能继续发送旧 payload。排障先比较实际请求与新 Schema，并让旧页强制刷新；校验失败应返回可操作的字段消息，避免只有「参数错误」。Drizzle 0.45 的 PostgreSQL 错误码可能在 `.cause` 链上，唯一冲突用 `src/server/services/db-errors.ts` 的 `isUniqueViolation` 判断，不按错误文案匹配。
- 集成测试必须按 `enterpriseId` 隔离数据；运行中的本地 worker 可能与测试共用数据库。耗时、限流或轮询用例应设置足够的测试超时，并处理超时后仍在运行的异步调用，避免污染后续 mock。代码门禁见 [CI 配置](.github/workflows/ci.yml)。

## 数据库迁移与后台任务

- 截至上述基线，`drizzle/meta/` 的快照只到 **0063**，而 `drizzle/` 已有 **0000–0109 共 110 个 SQL 迁移**。`pnpm db:generate` 会拿旧快照与当前 Schema 做错误差异，当前迁移链应按既有方式手写 SQL 并同步追加 [`_journal.json`](drizzle/meta/_journal.json)；`when` 必须严格大于上一条。README 和 Dockerfile 中仍提到 generate，不能据此直接运行。
- Drizzle 会在全新数据库中以同一事务执行整条待迁移链。新枚举值在该事务提交前不能按普通枚举字面量比较或赋值；迁移 SQL 中使用 `col::text = 'value'` 比较、`'value'::text::enum_type` 赋值，并以全新库迁移验证，不能只依赖已升级的本地库。
- 迁移命令返回成功仍需核对数据库实际迁移记录及本次表、列、数据变化；执行前检查是否有 `DROP` 或数据搬迁，并在生产迁移前备份。不要把旧记忆中的迁移条数或某次部署状态当作线上现状。
- 0125 兼容早期环境的 0123/0124 台账，补齐 TEMU 同步状态和开放平台应用授权。0126 增加跨店装箱提交记录。
- 长耗时同步和抓取交给 worker：TEMU 手动同步由 Action 快速登记请求，再由 worker 优先认领；选品任务按预扣、实际结果结算，认领和退款需幂等。新增可能超过反代超时的操作时，沿用队列/认领模式，不在 HTTP Action 内等待整轮任务完成。Apify Actor 的 API 路径用 `~` 分隔账号与名称，`/` 仅是商店展示形式；转换已在 `src/lib/apify/client.ts`。入口见 `scripts/worker.ts`、`src/server/services/temu-sync.ts` 和 `src/server/services/selection-task-service.ts`。

## UI 与存储易错点

- 本项目的 Select 基于 Base UI。选中值显示文案需向 Root 提供 `items` 映射，或显式给 `SelectValue` 文案；`value` 保持受控状态。窄栅格中的触发器通常需 `w-full min-w-0`，按钮等高需求还需注意基类的尺寸选择器。详见 `src/components/ui/select.tsx`。
- 悬浮说明使用项目 Tooltip 组件。禁用按钮带 `pointer-events-none`，需由外层 `span` 承接 TooltipTrigger；Base UI 的 Button 用 `render={<Link ... />}` 时设置 `nativeButton={false}`。覆盖 DialogContent 的桌面宽度要使用 `sm:max-w-*`，否则基础 `sm:max-w-sm` 仍会生效。
- 新表单沿用 `src/components/ui/form.tsx`、React Hook Form 和字段级错误。`border-beam@1.3.0` 有 [`pnpm patch`](patches/border-beam@1.3.0.patch)；新调用方优先使用 `src/components/create/beam-wrapper.tsx`，升级依赖时核对补丁及 Dockerfile 的 `COPY patches/`。
- 网页与 MCP 共用 COS 存储规则。运维目标是 `ref/` 参考图 1 天、`gen/` 生成图 30 天，成片复用网页视频的 `video/<企业>/<成员>/output/`。保留期由各环境的 COS 生命周期决定，应用依据对象是否存在判断可用性，保留历史记录。配置、TEMU 和库存前缀为长期引用。[存储文档](docs/storage-lifecycle.md)
- 外部图片回拉须沿用存储层可信域名校验：显式白名单或模型端点同站命中时可放行 HTTP，其他来源默认要求 HTTPS。不要为修复单个源站而整体放宽下载限制；本地存储、COS 与图片代理需保持一致。

## 本地运行与生产更新

- 本地先确保开发 PostgreSQL、Redis 可用，再用 `pnpm dev:all` 启动 Web 和 worker；重启前确认旧进程已退出，避免重复消费者和 3000 端口冲突。用 `/api/health` 与实际进程检查结果，不把浏览器热更新或隐藏窗口导致的加载停滞直接归为服务故障。
- 生产服务器每次只构建一个服务，部署指引必须把每条构建命令单独列出。构建期间保持旧服务运行。每条命令成功且服务器负载回落后才执行下一步，任一步失败就暂停更新。

  1. `docker compose build app` 构建 Web 镜像。
  2. `docker compose build worker` 构建后台任务镜像。
  3. `docker compose --profile migrate build migrate` 只在首次部署、需要迁移数据库或导入视频素材时执行。

- 生产编排使用外部 PostgreSQL 和 Redis。更新前确认服务器版本和数据库状态，检查迁移类型并备份。所有所需镜像构建成功且负载回落后，再按本次版本需要单独执行迁移。查库验收后用已构建的镜像启动服务，验证 `/api/health`。涉及公开地址或客户端环境变量变更时，在构建和启动前分别核对配置及生效方式。
- `.env*` 被 Git 忽略；记忆和日志均不得记录真实凭证、店铺账号、密钥或私有连接串。存储使用本地模式时，worker 与 app 的上传目录是否共享必须一并核对。

## 待跟进与待核实

- **2026-12-04 接口目录核对。** 备货及发货组新增 `bg.glo.purchaseorder.get`、`bg.glo.shiporder.staging.add`、`bg.glo.purchaseorder.edit`、`bg.glo.purchaseorder.cancel`、`bg.glo.purchaseorder.apply`。销售组新增 `bg.glo.goods.sales.get`。这六项目前只收录文档。采购 V2 继续使用 30 秒缓存，销售 V2 继续提供同步快照。[项目 TEMU 接口说明](docs/temu-openapi-guide.md)
- **汽配车型等待官方生效。** 2026-11-28 公告覆盖 147 个指定类目，新建商品属性 `1459` 选择 `118290` 时需填写具体车型，选择 `128070` 时可选。截至 2026-12-04 官方标注待发布。待官方确认生效，再核对企业在用模板并接入车型录入和发布校验。[官方公告与类目清单](https://agentpartner.temu.com/announcement-detail?announcementId=37761257212)

以下是 **2026-11-28 旧审核记录**与 **2026-11-30 仓库核对**的交集，仅表示仓库侧现状；线上是否已另行处理需在执行前确认。

| 事项 | 仓库侧核对与既定处理方向 |
| --- | --- |
| 官方测试账号凭证 | `src/lib/temu-api/test-accounts.ts` 仍有直接定义，冒烟及探针脚本引用它。旧审核中用户决定迁至环境变量、测试账号可择机轮换、Git 历史不重写；实施前需核对所有调用方。本文不记录凭证值。 |
| 样机渲染 webhook | `src/app/api/mockup/render-webhook/route.ts` 已做 HMAC 验签，但 `src/proxy.ts` 尚未公开放行该回调。旧审核中用户选择放行回调并保留验签。 |
| 生产编排与运维 | 当前 `docker-compose.yml` 的 app 端口未限定回环地址；仓库未见自动备份、日志轮转、worker 健康检查或 `stop_grace_period`。2026-12-01 版本的 app 与 worker 已共享 `uploads` 卷，本地存储模式可跨进程读取视频素材。实际服务器配置、备份与监控状态待核实。 |
| 本地敏感环境文件 | 旧审核提到本地 `.env.production`；2026-11-30 文件仍存在且被 Git 忽略。后续按实际用途安全处理，不把其内容复制到记忆、报告或提交中。 |

另有两项**历史已知缺口，非本次实施任务**：工作台 Agent 的 job 终态失败或心跳超时可能未复位卡片状态；生图错误链路可能只展示最后一次重试错误。分别记录于 2026-10-15、2026-10-23，后者当时用户明确要求不改。若相关问题再次出现，先按当前代码与运行日志复核，再决定修复。
