# 开放平台 1.5 查询与库存操作指南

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
| 自动核实质检异常 | 传 `view="exceptions"`。缺少结论时按所选店铺和 `qcBillId` 去重查详情。`verification` 标明整单或规格、结论来源和时间。缺号、超时或更正记录冲突的行保留为「待核实」 |
| 展开质检详情 | 单独传 `storeId` 和 `qcBillId`，从 `detail.histories` 取质检、稽查、更正历史及已记录的疵点、证据图和尺码 |
| 按运单追踪发货 | `temu_list_shipments` 支持 `expressDeliverySn`、`deliveryOrderSn` 和 `subPurchaseOrderSn`，返回已同步发货单和采集时间 |
| 查询退供包裹 | `temu_list_returns` 默认查询近 7 天出库的包裹。可按运单、备货子单或退供包裹号查询。传入任一上述单号及 `expand="products"` 可逐包展开商品、规格和数量。尚无出库时间的待提货包裹可能不在日期窗口内 |
| 查询退供规格 | 传 `view="skus"`，可按包裹号、备货子单、SKU、SKC、SPU 或商家货号筛选。按本店映射补充 SKC 和货号。运单和包裹状态在包裹视图查询 |

质检与退供均使用北京时间。`days=1` 表示今天，7 和 30 均包含今天。也可成对传 `dateFrom` 与 `dateTo`，退供规格视图最多 31 天。截止日为今天时，查询截至读取时刻。响应的 `dateRange.startAt` 和 `endAt` 给出实际使用的 UTC 端点，缓存命中时沿用该次读取的端点。质检省略日期时查询全部时间。

每个来源页有 20 条记录，货号等条件可能只匹配其中一部分。`scannedCount` 为本页检查的行数，`sourceTotal` 为来源报告的总数，缺失为 `null`。统计时沿 `nextPage` 累加命中记录。`truncated=true` 表示已到 200 页上限，应拆分日期范围后重查。退供查询覆盖平台仓退回商家的货物。星图当前没有消费者售后退货查询接口。

## 用仓库实拍核对货号

1. 调用 `inventory_list_stock({"image":"present","limit":100})`，可用 `search` 按部分货号或款名缩小范围。沿 `nextCursor` 翻到末页，即使某一页没有可返回的图片也要继续。
2. 使用返回的 `imageUrl` 与实拍比对，按配色、图案、配件等特征列出候选货号。图像无法区分的候选交给仓库复核。
3. 用 `inventory_get_stock({"productCode":"DEMO-001"})` 确认某个候选的主仓余额，或刷新已过期的临时图片地址。

## 用 MCP 调整预约物流

在开放平台的「MCP 工具」连接列表进入「工具权限」，选择对应自研应用，在 TEMU 履约下同时勾选「查询发货单」和「修改预约物流」。保存后刷新客户端工具列表，用 `access_get_scope` 核对实际操作店铺。新权限 `temu.shipments.change_logistics` 默认关闭，一次授权同时开放预览和提交。仅 MCP 支持，REST 与 OpenAPI 不增加接口。

1. 用 `temu_list_shipments` 在所选授权店铺查发货单，不附加日期过滤。完整运单传 `expressDeliverySn`。仅有尾号时传 `expressDeliverySnSuffix`，例如 `"0037"`。两者互斥。尾号限末 4 或 5 位数字或字母，保留前导零，忽略字母大小写。读完全部 `nextPage`，列出候选店铺、完整运单、发货单、批次和预约时间。跨店镜像只选一店。多个候选先让用户选定，禁止凭尾号改约。尾号参数和返回的批次号仅 MCP 支持。
2. 调用 `temu_preview_shipment_logistics`。下面是虚构的改时间示例，省略 `expressCompanyId` 优先沿用原公司。只换公司时传用户选定的 `expressCompanyId`，省略 `pickupAt` 尝试保留原预约。

```json
{"name":"temu_preview_shipment_logistics","arguments":{"storeId":"<店铺ID>","expressDeliverySn":"DEMO-TRACK-001","pickupAt":"2026-12-15T18:00:00+08:00"}}
```

| 预览状态 | Agent 下一步 |
|---|---|
| `choose_batch` | 列出 `batchCandidates`，由用户选定 `expressBatchSn` 后重新预览 |
| `choose_option` | 从 `options` 展示公司、费用和北京时间时段。`availableAtTarget` 为 false 的公司在目标时刻不可约。按用户选择重新预览，不能自动换公司 |
| `ready` | 展示操作店铺、批次、全部发货单号、总箱数、新旧公司和取货时间、预估商家承担运费及重量体积，等待当前用户确认整批变更 |

仅支持待仓库收货、平台推荐物流、上门揽收。先核对实时运单全部分页与本店已同步的批次成员。若无法确认整批，请先同步本店发货单。比价排除企业黑名单，优先显示目标时间可约且符合企业偏好的公司。`defaultWeight` 或 `defaultVolume` 为 true 时分别标注默认估算 1 kg 或 0.01 m³。`minFee`、`maxFee` 单位为元，缺失时只展示已知下限或上限，均缺失时标明费用未知。

预览中的 `weightKg` 和 `volumeM3` 都是整个批次的值。已装箱后，若平台未返回完整的 SKU 重量，且本批所有单据的预估总重一致，系统只取一次该总重。服务端在[比价](https://agentpartner.temu.com/document?cataId=875198836203&docId=886730016425)时传 `predictVolume`，在[更换物流](https://agentpartner.temu.com/document?cataId=875198836203&docId=877378826334)时将同一体积作为顶层 `predictPackageVolume` 提交。MCP 客户端无需另传体积。

3. 用户确认后，在 10 分钟内用本连接、原店铺提交。若 `feeIncomplete=true`，必须另外取得用户对不完整费用的明确接受，并在下方参数中增加 `"acceptIncompleteFee":true`。

```json
{"name":"temu_change_shipment_logistics","arguments":{"storeId":"<店铺ID>","previewId":"<预览UUID>","operationId":"<本次操作UUID>","confirmed":true}}
```

4. `pending` 仅表示已排队。用 `operations_get_receipt` 传原 `operationId` 回查，核对 `receipt.expressBatchSn` 和 `receipt.logisticsSnapshots` 中每张原发货单的公司、运单号及取货时间。结果为 `uncertain` 时只回查，不换操作号重发。明确拒绝且条件已变化时重新预览确认。改约保留原发货地址及包裹数量，不重新装箱或扣库存。

### 从原运单追溯历次改约

在「工具权限 → TEMU 履约」单独授予「查询物流改约历史」(`temu.shipments.logistics_history.read`)。该权限允许不同连接读取同企业、同操作店铺的 MCP 改约记录，不授予改约、实时查询或查看他人完整回执的权限。单凭发货单查询或改约权限也不能读取这份跨连接历史。

```json
{"name":"temu_list_shipment_logistics_history","arguments":{"storeId":"<操作店铺ID>","expressDeliverySnSuffix":"0037"}}
```

传一个店铺和一种查询条件，可用发货单号 `deliveryOrderSn`、完整原运单或已核实的新运单 `expressDeliverySn`、运单尾号 `expressDeliverySnSuffix`。无需原操作号。结果按登记时间倒序，每页 20 条，按 `nextPage` 翻页，按发货单号分组，同一批次的多张发货单共用 `recordId`。例如同一张单从 A 改为 B 再改为 C，用 A、B 或 C 均可查到两次改约。

- `previousWaybill` 和 `previousPickupAt` 是改约前的运单和预约时间。`requestedPickupAt` 是申请时间段的取货时间。
- 仅在成功核实后返回该次的 `currentWaybill` 和 `currentPickupAt`，运单号可能不变。排队、拒绝、待核实均不展示为已生效。待核实时由原连接按原操作号回查，历史查询本身不触发平台请求。
- 记录来自已保存的 MCP 改约回执。网页或外部平台另行改约可能改变当前运单。继续改约前须用发货单号重新查最新快照，再用完整运单号实时预览。

## 分别查询今日预约取货和今日发货统计

| 问法 | `temu_list_shipments` 的参数与读法 |
| --- | --- |
| 仓库今天与哪家快递交接几箱？ | 传 `view="pickup"` 和选定的 `storeIds`。按北京时间读取当天的预约时刻、承运商和箱数。 |
| 运营今天有多少发货单？ | 传 `view="shipping"` 和相同的 `storeIds`。已预约的单按预约日归属，自送等无预约单按装箱日归属。`items[].dateBasis` 标明依据。待装箱和已取消的单排除在发货统计外。 |

省略 `date` 取北京时间今天，也可指定 `YYYY-MM-DD`。`expectPickUpGoodsTime`、`deliverTime`、`capturedAt` 分别是预约取货、装箱和同步采集的 UTC 时刻。所选店铺的镜像单在分页前去重。读取 `total`、`totalPackages` 和 `totalUnits` 得到全量匹配的单数、已知箱数和已知件数。

## 从备货需求追到生产单

网页和 MCP 仅允许为在产货号新建生产单。停产不影响已有生产单的收货和直发，恢复生产后可以继续建单。删除生产单会让关联的待确认收货申请失效。使用原 `operationId` 查询 `operations_get_receipt`，此时回执中的 `phase` 为 `invalidated`，已处理的回执保留。

运营先按货号查 `deliveryToday="yes"` 的备货子单，用 `purchaseTotal - deliverTotal` 汇总待发件数。用 `deliveryToday="unknown"` 单列尚缺平台标记的单。用 `inventory_get_stock` 对照 `quantity` 主仓现货，将 `producingQty` 在产余量单列。例如待发 80 件、现货 50 件时，当前缺口是 30 件。另有 40 件在产可从生产单追到预计交期。

「查询生产单」独立授权。`inventory_list_production_orders` 支持按工厂、货号、款名及进行中或归档批次分页。仓管以 `orderId` 调用 `inventory_get_production_order`，查收货余量、直发、入库和关联冲正流水。详情中的 `logistics.waybill.checkedAt` 为上次成功查件时间。明确需要最新轨迹时调用 `inventory_refresh_production_logistics`，传该单 ID 和运单版本。外部查询可能消耗企业额度，失败时可读取保留的轨迹。

## 核对库存、条码与变动

已有「查询库存」授权可直接读取本企业完整库存、流水和分析。`totalQty` 是自有仓合计，`quantity` 是主仓可操作余额。状态中文名及判定原因见 `statusLabel` 和 `statusReason`。企业自有码 `enterpriseBarcode` 等于货号原文，预贴状态另见 `barcodePrePasted`。传入已获商品查询授权的 `storeIds`，可在 `temuBarcodes` 按店铺和 SKU 查看实际码值、规格和查询情况。

货号详情带最近 20 笔变动。`inventory_list_movements` 可按日期、货号、类型或来源标识继续查，`currentQuantity` 取查询时余额。核对发货扣减可传 `type="ship_deduct"`、`refType="ship_order"`、`refId=发货单号`，选择覆盖扣账时间的区间。`inventory_get_analysis` 给出近 30 个北京时间业务日的库存趋势、每日出入量、按货号的库存分布及缺少快照的日期。

## 仓库登记与发货库存补扣

写入前逐行列出主仓、货号、原因、变动前数量、有符号增减和预计余额，提交当前用户确认的行。每笔业务使用一个 `operationId`。超时后按原编号查 `operations_get_receipt`。

| 操作 | 授权与回执 |
| --- | --- |
| `inventory_batch_inbound`、`inventory_batch_outbound` | 分别需要「登记入库」或「登记出库」。一次 1 至 100 行，同批同方向和原因。任一行不足时整批回滚，成功回执带逐行流水号。 |
| `inventory_return_inbound` | 需要「登记入库」。按本次实收件数登记 `return_in`。分两次收齐时使用两个操作号，同次重试沿用原号。 |
| `temu_reconcile_shipment_inventory` | 同一连接须同时具备主仓「登记出库」和每个目标操作店铺的「发货库存补扣」。本地核对已发单，逐张回传操作店铺、货号和扣减流水。跨店同一物理单只扣一次，整批需求超过主仓可用量时返回 `blocked` 和缺口。遇到 `partial` 或 `needs_review` 时，按原号核对哪些单已扣、哪些还需复核。 |
