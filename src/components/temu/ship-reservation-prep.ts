import {
  getMallAddressesAction, getReservationRowsAction, getShipInventoryRefAction,
  type TemuShipMallAddress, type TemuShipPackageInfo,
} from "@/server/actions/temu-ship"
import { readReservationPackagesAction } from "@/server/actions/temu-reservation"
import {
  compareShipPriority, shipmentGroups, uniqueTargets,
  type ReservationRow, type ShipOutcome, type ShipTarget,
} from "@/lib/temu/auto-shipment"
import { chunk, projectStock } from "./ship-auto-ship-plan"
import type { InvRef } from "./ship-auto-ship-shared"
import { requestShipBoxMarkQuiet } from "./ship-packing"
export { reservationEstimate } from "./ship-packing-estimate"

function byStore<T extends ShipTarget>(orders: T[]) {
  const groups = new Map<string, T[]>()
  for (const row of orders) {
    const list = groups.get(row.storeId) ?? []
    list.push(row)
    groups.set(row.storeId, list)
  }
  return groups
}

const numbers = (rows: ShipTarget[]) => rows.map(r => r.deliveryOrderSn)

// 箱唛请求返回 dataKey 和包裹号生成都可能早于官方打印标记。只回查仍在等待的单据。
async function confirmLabels(
  store: string, orders: ReservationRow[], check: () => void, progress: (message: string) => void,
  reasons: Map<string, string>,
) {
  const confirmed = new Map<string, ReservationRow>()
  let pending: ReservationRow[] = []
  for (const row of orders) {
    if (row.isPrintBoxMark === true || (row.isDemo && !reasons.has(row.deliveryOrderSn))) {
      confirmed.set(row.deliveryOrderSn, row)
    } else pending.push(row)
  }
  for (const wait of [0, 600, 1400]) {
    if (!pending.length) break
    if (wait) await new Promise(resolve => setTimeout(resolve, wait))
    const next: ReservationRow[] = []
    for (const part of chunk(pending, 20)) {
      check()
      progress(`核实 TEMU 打包标签 · 等待 ${pending.length} 单`)
      const response = await getReservationRowsAction({ store, deliveryOrderSns: numbers(part) }).catch(() => null)
      check()
      for (const row of part) {
        const sn = row.deliveryOrderSn
        if (!response?.ok) {
          reasons.set(sn, response?.error ?? "查询打包标签状态失败，请重新核对")
          continue
        }
        const fresh = response.rows.find(r => r.storeId === store && r.deliveryOrderSn === sn)
        if (!fresh) {
          reasons.set(sn, response.issues.find(i => i.deliveryOrderSn === sn)?.reason ?? "发货单已变化，请重新核对")
        } else if (fresh.deliverSkcNum !== row.deliverSkcNum || fresh.skcExtCode !== row.skcExtCode ||
          fresh.productSkcId !== row.productSkcId || fresh.subWarehouseId !== row.subWarehouseId ||
          (fresh.deliveryAddressId != null && fresh.deliveryAddressId !== row.deliveryAddressId)) {
          reasons.set(sn, "商品、数量或仓库已变化，请重新核对库存和发货信息")
        } else if (fresh.isPrintBoxMark === true) {
          reasons.delete(sn)
          confirmed.set(sn, { ...fresh, deliveryAddressId: fresh.deliveryAddressId ?? row.deliveryAddressId })
        } else if (!reasons.has(sn)) next.push(row)
      }
    }
    pending = next
  }
  return confirmed
}

export async function prepareReservation(
  targets: ShipTarget[],
  linked: boolean,
  locked: Set<string>,
  progress: (text: string) => void,
  cancelled: () => boolean,
) {
  const check = () => { if (cancelled()) throw new Error("已退出预约") }
  const issues: ShipOutcome[] = []
  const skip = (row: ShipTarget, reason: string) => {
    const { deliveryOrderSn, storeId, confirmed } = row
    issues.push({ deliveryOrderSn, storeId, confirmed, state: "skipped", reason })
  }
  const addresses = new Map<string, TemuShipMallAddress[]>()
  const candidates: ReservationRow[] = []
  const inv: InvRef = Object.create(null)
  const pkgInfo: Record<string, TemuShipPackageInfo[]> = Object.create(null)
  const selection = uniqueTargets(targets)
  for (const row of selection) {
    if (!row.confirmed) skip(row, "多店可见，无法确定操作店。请核对后单独选店预约")
  }
  progress("核对发货单状态和各店发货地址")
  for (const [store, orders] of byStore(selection.filter(r => r.confirmed))) {
    check()
    const address = await getMallAddressesAction(store).catch(() => null)
    if (!address?.ok || !address.rows.length) {
      orders.forEach(row => skip(row, address && !address.ok ? address.error : "未取得有效发货地址"))
      continue
    }
    addresses.set(store, address.rows)
    for (const part of chunk(orders, 20)) {
      check()
      const res = await getReservationRowsAction({ store, deliveryOrderSns: numbers(part) }).catch(() => null)
      if (!res?.ok) {
        part.forEach(row => skip(row, res?.error ?? "发货单状态核对失败"))
        continue
      }
      for (const target of part) {
        const matches = (row: ShipTarget) => row.storeId === store && row.deliveryOrderSn === target.deliveryOrderSn
        const issue = res.issues.find(matches)
        if (issue) {
          issues.push({ ...issue, confirmed: true })
          continue
        }
        const row = res.rows.find(matches)
        if (!row) {
          skip(target, "未取得操作店铺的发货单，请刷新核对")
          continue
        }
        const id = row.deliveryAddressId ?? address.rows.find(a => a.isDefault)?.id ?? address.rows[0]!.id
        if (!address.rows.some(a => a.id === id)) {
          skip({ ...row, confirmed: true }, "原发货地址已不可用，请核对店铺仓库")
          continue
        }
        candidates.push({ ...row, deliveryAddressId: id })
      }
    }
  }
  progress("按优先发货标记和建单时间核对主仓库存")
  const codes = [...new Set(candidates.flatMap(row => !row.isDemo && row.skcExtCode ? [row.skcExtCode] : []))]
  for (const part of chunk(codes, 200)) {
    check()
    const r = await getShipInventoryRefAction({ codes: part, mainWarehouseOnly: true }).catch(() => null)
    if (r?.ok) Object.assign(inv, r.rows)
    else if (linked) throw new Error("库存查询失败，请重试。尚未申请新标签")
  }
  candidates.sort(compareShipPriority)
  const stock = projectStock(candidates.filter(row => !row.isDemo), inv)
  const eligible = candidates.filter(row => {
    const state = stock.get(row.deliveryOrderSn)
    if (!linked || !state?.short) return true
    skip({ ...row, confirmed: true }, `${row.skcExtCode} 主仓剩余 ${state.before} 件，需 ${row.deliverSkcNum} 件，缺 ${-state.after} 件`)
    return false
  })
  const ready: ReservationRow[] = []
  const reasons = new Map<string, string>()
  for (const [store, orders] of byStore(eligible)) {
    const missing = orders.filter(r => r.isPrintBoxMark !== true && !r.labelRequested && !locked.has(r.deliveryOrderSn))
    for (const part of chunk(missing, 50)) {
      check()
      progress(`后台生成商品打包标签 · ${part.length} 单`)
      const r = await requestShipBoxMarkQuiet(store, numbers(part))
      for (const sn of numbers(part)) {
        if (r.ok) locked.add(sn)
        else reasons.set(sn, r.error)
      }
    }
    const confirmed = await confirmLabels(store, orders, check, progress, reasons)
    const printed: ReservationRow[] = []
    for (const row of orders) {
      const sn = row.deliveryOrderSn
      const fresh = confirmed.get(sn)
      if (fresh) {
        locked.add(sn)
        printed.push(fresh)
      } else skip({ ...row, confirmed: true }, reasons.get(sn) ??
        "TEMU 尚未确认打包标签（箱唛），请稍后点「重新核对」，无需重复申请")
    }
    // 只对已确认标签的单据查包裹。查空才轮询，接口已报错的单不重复施压。
    for (const part of chunk(printed, 4)) {
      const failed = new Set<string>()
      for (let retry = 0; retry < 3; retry++) {
        const sns = numbers(part).filter(sn => !pkgInfo[sn] && !failed.has(sn))
        if (!sns.length) break
        if (retry) await new Promise(resolve => setTimeout(resolve, 450 * retry))
        check()
        progress(`核对包裹号 · ${ready.length} / ${eligible.length} 单`)
        const found = await readReservationPackagesAction({ store, sns }).catch(() => [])
        for (const { sn, result } of found) {
          if (!sns.includes(sn)) continue
          if (!result.ok) { failed.add(sn); reasons.set(sn, result.error); continue }
          const packages = [...new Map(result.rows.filter(p => p.packageSn?.trim()).map(p => [p.packageSn, p])).values()]
          const expected = part.find(r => r.deliveryOrderSn === sn)?.deliverPackageNum
          if (!packages.length) continue
          if (expected && expected > 0 && expected !== packages.length) {
            reasons.set(sn, `发货单应有 ${expected} 包，当前查到 ${packages.length} 包，请核实后重试`)
            continue
          }
          pkgInfo[sn] = packages
        }
      }
      for (const row of part) {
        const sn = row.deliveryOrderSn
        const packages = pkgInfo[sn]
        if (!packages) skip({ ...row, confirmed: true }, reasons.get(sn) ??
          (row.labelRequested ? "已申请打包标签，包裹号待回传，请稍后重查" : "包裹号尚未完整回传，请稍后重查"))
        else ready.push({ ...row, packageSns: packages.map(p => p.packageSn),
          deliverPackageNum: packages.length })
      }
    }
  }
  return { groups: shipmentGroups(ready), addresses, stock, inv, pkgInfo, issues }
}

export type ReservationPlan = Awaited<ReturnType<typeof prepareReservation>>

/** 回执丢失只读回查。仍无法核实的单据原样保留，绝不重新发送。 */
export async function reviewUncertain(results: ShipOutcome[]) {
  const confirmed = new Map<string, ShipOutcome>()
  for (const [store, rows] of byStore(results.filter(r => r.state === "uncertain" && r.confirmed))) {
    for (const part of chunk(rows, 20)) {
      const r = await getReservationRowsAction({ store, deliveryOrderSns: numbers(part) }).catch(() => null)
      if (r?.ok) for (const row of r.confirmedShipments) {
        if (row.storeId === store && part.some(target => target.deliveryOrderSn === row.deliveryOrderSn)) {
          confirmed.set(row.deliveryOrderSn, row)
        }
      }
    }
  }
  return results.map(row => confirmed.get(row.deliveryOrderSn) ?? row)
}
