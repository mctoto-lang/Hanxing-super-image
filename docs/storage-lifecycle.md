# 存储生命周期与图片清理（COS）

本文档说明图片在 COS 存储桶中的组织方式、过期清理规则，以及与图片中转服务器的协作约定。

## 部署拓扑

```
用户浏览器 ──(JSON/API，小流量)──► 应用服务器（4H8G / 12M，腾讯云，与桶同地域）
                                      │  AI 生图请求（经中转）
                                      ▼
                              中转服务器（2H4G / 200M，sub2api 协议网关）
                                      │
                                      ▼
                              上游 AI 服务（返回临时图片 URL / b64）
                                      │
应用服务器 ◄── 响应（临时 URL/b64）    │
      │                              │
      └── 应用侧转存：下载(入方向免费) + COS 内网上传(同地域免费) ──► COS 存储桶
                                                                        ▲
用户浏览器 ◄─────────图片直连（COS 域名，不走应用服务器）────────────────┘
```

- 中转服务器运行 sub2api（协议转换网关），**不做图片转存**；图片转存由应用侧完成；
- 应用服务器与 COS 桶同地域：在超管「系统设置 → 存储」打开**内网域名**开关
  （`cosForceInternalEndpoint`），**上传与服务端拉取**（图片代理、转存下载）都走
  `<bucket>.cos.<region>.tencentcos.cn` 内网域名——免费、不占 12M 公网出带宽，
  并避免 COS 公网下行流量费（约 0.5 元/GB）；下载上游图片为公网入方向，同样不计带宽；
- 图片**展示**走 COS 直连（`toImageSrc`，可带 imageMogr2 缩略参数）；
- 图片**下载**经 `/api/image/proxy` 同源代理（使浏览器 `download` 属性生效），为低频操作。

## 桶内目录规范（单桶 + 前缀，按企业分文件夹）

| 前缀 | 用途 | 是否过期 |
|---|---|---|
| `ref/` | 网页生图、网页视频新上传的参考图与首尾帧、MCP 本地上传或外链导入的参考图 | 由 COS 生命周期规则决定 |
| `gen/` | 各企业 AI 生成图、样机渲染结果（png/jpg/psd） | 由 COS 生命周期规则决定 |
| `gen/thumb/` | 生成图缩略图（在 gen/ 规则覆盖内） | 同 gen/ |
| `config/` | logo / 模型图标 / 头像 / 登录页视觉图等配置图 | 永不过期（禁配删除规则） |
| `temu/` | TEMU 商品主图转存（kwcdn 镜像）+ 发品素材源 / 说明书 PDF | 永不过期（禁配删除规则） |
| `inventory/` | 库存商品档案图 | 永不过期（禁配删除规则） |
| `video/<企业ID>/<用户ID>/input/`、`output/` | 前者存放视频、音频输入及历史视频参考图。后者存放网页和 MCP 成片 | 沿用桶内视频规则 |
| `video/templates/` | 平台视频模板的预览和参考 MP4 | 长期保留。播放和导入会回查旧配置前缀下的 `video-templates/` |
| `video/release-staging/` | 测试 COS 暂存待发布的原片，供生产 COS 复制 | 保留到所有目标环境验收完成；仍需支持新部署的版本应保留可用来源 |
| `selection-covers/<企业ID>/` | 选品结果的首张封面，文件名使用图片内容的 SHA-256 和实际扩展名 | 长期保留，历史抓取、监控与收藏持续引用 |
| `image/` | **历史遗留**：旧版本应用的 COS 前缀，当前代码零写入 | 保留不动，不配规则 |

参考图、生成图、配置图、TEMU 与库存图片使用以下对象 key（含图片中转服务器直传）：

```
<前缀><enterpriseId>/<yyyy>/<mm>/<uuid>.<ext>
例：gen/6f2a...e9/2026/09/3b1f...c8.png
config/_platform/2026/09/74dd...bc.png   ← 平台级配置图（超管上传，无企业归属）
```

企业图片的对象 key 包含企业 ID，供应用校验归属。运维可在控制台按 `ref/<企业ID>/`、`gen/<企业ID>/` 或 `selection-covers/<企业ID>/` 浏览对应企业的文件。平台配置图使用 `_platform`，共享视频模板使用 `video/templates/`。

### 视频和选品封面

视频工作台的参考图、音频、视频和生成成片均使用私有对象。应用按所属企业和成员校验读取权限。平台共享模板使用 `video/templates/<原片哈希>.mp4`。运维导入已校验的原片时，可在配置好存储和数据库的环境运行 `pnpm exec tsx --env-file=.env scripts/import-video-templates.ts "<原片目录>"`。导入脚本可重复运行。

选品 worker 在启用 COS 时转存新结果的首张封面。其余图集和视频保留上游地址。相同图片在同一企业复用对象 key。源站失效、格式不符或 COS 写入失败时，worker 在日志中记录 `[selection-cover]` 和任务 ID，结果保留原图链接并正常结算。本地存储模式及历史结果继续使用原链接。可在平台存储设置中补充可信图片 CDN 域名。

#### 视频素材发布

1. 在本机测试环境的超管「系统设置 → 存储」配置测试 COS。从项目根目录运行下列命令。脚本按模板和案例目录核验所需原片，上传为私有对象。全部校验通过后才更新清单。[视频来源清单](../scripts/video-template-sources.json)

   ```bash
   pnpm exec tsx --env-file=.env scripts/import-video-templates.ts --stage .tmp/video-studio-source/clips
   ```

2. 提交清单及对应的代码更新。清单包含无签名 HTTPS 地址、字节数、SHA-256 和 COS ETag，原片保存在 Git 忽略的目录。生产后台的存储模式选 COS，并使用生产桶。生产 COS 身份需要源桶 `video/release-staging/*` 的 `cos:GetObject`，以及生产桶 `video/templates/*` 的 `cos:HeadObject`、`cos:GetObject`、`cos:PutObject`。跨账号时，在源桶策略中向指定生产身份授权该前缀的读取权限。

3. 生产更新使用 README 的 `release:update`。如数据库迁移已单独完成，只需运行素材转存命令。

   ```bash
   docker compose --profile migrate run --rm --no-deps migrate pnpm exec tsx scripts/import-video-templates.ts --sync
   ```

   生产 COS 按清单 ETag 复制到 `video/templates/`。脚本会核对目标大小及 SHA-256，已存在且校验通过的目标直接跳过；旧对象缺少哈希元数据时，读取内容校验。生产页面通过现有鉴权接口读取生产桶。目标缺失且测试端暂存对象已清理时，可使用同批原片重新暂存并更新清单。[腾讯云 COS 复制权限与接口](https://cloud.tencent.com/document/product/436/64984)

## COS 生命周期规则配置（控制台）

过期与清理**完全由腾讯云 COS 控制台的生命周期规则管理**，应用侧不主动删除任何图片。在存储桶 → 基础配置 → 生命周期按需添加规则，参考：

| 规则名 | 覆盖前缀 | 动作 | 天数 |
|---|---|---|---|
| expire-gen | `gen/` | 删除对象 | 30（运维目标） |
| expire-ref | `ref/` | 删除对象 | 1（运维目标） |
| abort-multipart | 整桶 | 清理碎片（未完成分片上传） | 1 |

说明：

- 前缀在顶层（`ref/`、`gen/`），**各一条规则即可覆盖全部企业**，新增企业无需改动 COS 配置；
- `gen/` 规则自动覆盖 `gen/thumb/`，无需单独配置；
- `config/`、`temu/`、`inventory/` 前缀**不要配置删除规则**：
  - `config/`：头像 / 模型图标 / 企业 logo 属长期资产，删除后全线 broken 且无恢复路径；
  - `temu/`：`temu_products.main_image_cos_url` 优先引用镜像图，发品模板素材 / 说明书
    PDF 在发品时要按 URL 取回字节重传官方，删除即业务失效；
  - `inventory/`：库存档案长期引用档案图，删除即档案表 broken；
- `image/` 为历史遗留目录，当前代码不写入，不配置任何规则（保留存量）；
- 清理碎片规则可防止中转/客户端直传中断遗留的碎片持续计费；
- 生命周期规则每天执行一次，按对象**最后修改时间**起算天数；
- 调整保留期只需改 COS 控制台规则，代码无保留期常量。

网页与 MCP 读取同一份存储配置。视频任务复用参考图的原对象，提交或重试均不复制到视频目录。MCP 的参考图编号没有固定到期时间，接口中的 `expiresAt` 为 `null`。PUT 凭证、上游取图签名和成品下载链接各有独立有效期。签名过期可以重新领取，COS 已清理的对象无法再次领取。

使用本地存储时，MCP 参考图写入 Web 和 worker 共享的私有目录 `uploads/.video-input/`，通过已授权的素材接口读取。

COS 异步执行生命周期。应用按实际读取结果判断素材是否还在，保留任务、归属和积分流水。Worker 仅回收本机中断传输留下的临时文件。未在桶中启用规则时，归档对象会继续保留。若启用了版本控制，需要在桶中对应配置历史版本清理。[腾讯云 COS 生命周期](https://cloud.tencent.com/document/product/436/17028)

## 过期图片的占位约定

- COS 生命周期规则删除对象后，**数据库中的 URL 一律保留**（历史记录不删）；
- 前端 `SmartImage` 组件在图片 404 时显示「图片已过期」占位图标（带 imageMogr2
  参数时会先降级重试原图）；所有展示可过期图片（ref/、gen/）的组件一律使用
  `SmartImage`，不要裸用 `<img>` / `next/image`。

## 已转存对象复用（预留能力）

`saveFromUrl` 内置「已转存对象直接复用」识别：URL 命中**本桶域名（canonical
或 cosBaseUrl，精确匹配）+ 目标分类前缀与本企业目录相符**时复用已有对象。私有参考图、成员成品和视频对象保留专用读取入口。
当前 sub2api 不做预转存，此路径不会命中（自动走正常转存，无任何影响）；若
未来在中转前加自建转存层，只要其按桶内 key 规范（`gen/<企业ID>/<yyyy>/<mm>/
<uuid>.<ext>`）上传并返回 canonical URL，应用会自动复用返回链接、图片字节
完全不经过应用服务器，无需改代码。跨租户段 / 无企业段 / http / 外域 URL
不会命中该识别（单测见 `storage-relay-skip.test.ts`）。
