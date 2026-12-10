# 开放平台 1.4 查询指南

先调用 `access_get_scope({})`。从返回的 `stores` 选择店铺，确认其 `actions` 包含所需工具。主仓查询另需库存读取权限。下文的 `<店铺ID>`、货号与业务单号均为示例。HTTP 接口以 `/api/open/v1` 开头，与 MCP 使用相同的参数名。完整参数和回执见站点的 `/open/docs` 和 `/open/docs/openapi.json`。

## 按状态和编号找商品

```json
{"name":"temu_list_products","arguments":{"storeId":"<店铺ID>","saleStatus":"on","skuId":"100101","page":1}}
```

可以组合 `skuId`、`skcId`、`spuId`、`productCode` 及模糊搜索 `search`。查询先筛选再分页，每页 20 个 SKC，`total` 为筛选后总数。SKU 优先匹配本店规格映射，缺少映射时查询最近销售快照。第 200 页后还有记录时，请缩小查询范围。

| `saleStatus` | 判定依据 |
| --- | --- |
| `on` | 站点状态码为 1 或历史值 11，且没有明确的下架标记 |
| `off` | 状态码为 0，或有明确的下架标记且与站点状态相容 |
| `unknown` | 依据不足，或在售状态与下架标记冲突 |

`productUrl` 使用消费端 `goodsId` 生成。商品在指定站点的可见性由 TEMU 决定。`imageUrl` 优先使用与当前主图相符的转存地址。已知转存图过时且新图无可用地址时，结果为 `null`。销量和库存以 `salesThrough` 标明的快照为准。`mappedSkuIds` 列出本店已记录的 SKU，`skus` 列出最新快照的规格。另获主仓读取权限时可见 `warehouseStockQty`。

## 备货类型与今日可发

```json
{"name":"temu_list_purchase_orders","arguments":{"storeId":"<店铺ID>","status":"todo","stockingType":0,"deliveryToday":"yes","page":1}}
```

`stockingTypeRaw` 为 0 表示常规备货，1 表示海外备货，缺失为 `null`。兼容字段 `stockingType` 会把缺失或未识别的类型回落为 0。今日可发以子单的 `todayCanDeliver` 为准。`deliveryToday` 的 `yes`、`no`、`unknown` 分别筛选明确可发、明确不可发、未知。核对 `businessDate` 和 `observedAt` 可确认标记对应的北京时间业务日和读取时刻。

每批最多扫描 200 张子单，类型和编号在批内筛选。`sourceTotal` 为所选订单状态的来源总数。统计实际命中数时遍历 `nextPage` 至 `null`，按备货子单号去重。本批 `items` 为空时也要检查 `nextPage`。

## 质检、发货和平台仓退供

| 任务 | 调用方法 |
| --- | --- |
| 查询质检 | `temu_list_inspections` 按结果更新时间筛选。可传采购单、SKU、SKC 和 `result`，1 为合格，2 为不合格。行级结果缺失时保留 `null`，本次筛选条件见 `resultFilter` |
| 展开质检详情 | 单独传 `storeId` 和 `qcBillId`，从 `detail.histories` 取质检、稽查、更正历史及已记录的疵点、证据图和尺码 |
| 按运单追踪发货 | `temu_list_shipments` 支持 `expressDeliverySn`、`deliveryOrderSn` 和 `subPurchaseOrderSn`，返回已同步发货单和采集时间 |
| 查询退供包裹 | `temu_list_returns` 默认查询近 7 天出库的包裹。可按运单、备货子单或退供包裹号查询。指定一个 `returnSupplierPackageNo` 并传 `expand="products"` 可展开该包裹内的商品 |
| 查询退供规格 | 传 `view="skus"`，可按包裹号、备货子单、SKU、SKC、SPU 或商家货号筛选。按本店映射补充 SKC 和货号。运单和包裹状态在包裹视图查询 |

质检与退供均使用北京时间。`days=1` 表示今天，7 和 30 均包含今天。也可成对传 `dateFrom` 与 `dateTo`，退供规格视图最多 31 天。截止日为今天时，查询截至读取时刻。响应的 `dateRange.startAt` 和 `endAt` 给出实际使用的 UTC 端点，缓存命中时沿用该次读取的端点。质检省略日期时查询全部时间。

每个来源页有 20 条记录，货号等条件可能只匹配其中一部分。`scannedCount` 为本页检查的行数，`sourceTotal` 为来源报告的总数，缺失为 `null`。统计时沿 `nextPage` 累加命中记录。`truncated=true` 表示已到 200 页上限，应拆分日期范围后重查。退供查询覆盖平台仓退回商家的货物。星图当前没有消费者售后退货查询接口。

## 用仓库实拍核对货号

1. 调用 `inventory_list_stock({"image":"present","limit":100})`，可用 `search` 按部分货号或款名缩小范围。沿 `nextCursor` 翻到末页，即使某一页没有可返回的图片也要继续。
2. 使用返回的 `imageUrl` 与实拍比对，按配色、图案、配件等特征列出候选货号。图像无法区分的候选交给仓库复核。
3. 用 `inventory_get_stock({"productCode":"DEMO-001"})` 确认某个候选的主仓余额，或刷新已过期的临时图片地址。
