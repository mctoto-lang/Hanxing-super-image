/** 只接受紧随申报上限文案的整数。SKU、错误码、等待时间等数字没有数量含义。 */
export function parseStockLimits(message: string, skuIds: string[]): Array<number | null> {
  const unknown = () => skuIds.map(() => null)
  const text = message.replace(/\s+/g, "")
  const action = "(?:申请|申报|备货|下单|采购)(?:备货)?"
  const amount = "(?:数量|件数|量)"
  const pattern = new RegExp([
    "(?:最多|最大)(?:可|允许)?" + action + amount + "?(?:为|是)?",
    "(?:" + action + amount + "?|数量|件数)(?:不得超过|不能超过|不可超过|上限(?:为|是)?)",
    "可" + action + amount + "(?:为|是)?(?=[:：]?\\d)",
  ].join("|"), "g")
  const values = new Map<string, number>()
  let start = 0
  for (const match of text.matchAll(pattern)) {
    const rest = text.slice(match.index + match[0].length)
    const qty = /^[:：]?(\d{1,6})(?!\d|[,.，]\d)(?:件|个|套|台|只|PCS)?(?=$|[，,。；;！!、）)\]】])/i.exec(rest)
    if (!qty || Number(qty[1]) > 100_000) return unknown()
    const prefix = text.slice(start, match.index)
    const labels = [...prefix.matchAll(/sku(?:id|编号)?[：:=【(（\[]*(\d+)/gi)]
    if (labels.length > 1) return unknown()
    const id = labels[0]?.[1] ?? ""
    if ((id && !skuIds.includes(id)) || values.has(id)) return unknown()
    values.set(id, Number(qty[1]))
    start = match.index + match[0].length + qty[0].length
  }
  if (values.size === 1 && values.has("") && !/sku(?:id|编号)?[：:=【(（\[]*\d/i.test(text)) {
    return skuIds.map(() => values.get("")!)
  }
  if (values.size !== skuIds.length || !skuIds.every(id => values.has(id))) return unknown()
  return skuIds.map(id => values.get(id)!)
}

export type StockIssue = "limited" | "uncertain" | "paused" | "rolledBack"
export type StockStatus = { ok: boolean; error?: string; issue?: StockIssue; retryAfterMs?: number }
export type ProbeState = { max: number | null; issue?: StockIssue }

export function stockLocked(probe?: ProbeState, status?: StockStatus) {
  return probe?.issue === "uncertain" || probe?.issue === "rolledBack" || !!status?.ok || status?.issue === "uncertain"
}

export function needsStockProbe(probe?: ProbeState, status?: StockStatus) {
  return !stockLocked(probe, status) && probe?.max == null
}
