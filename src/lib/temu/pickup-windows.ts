import { isBjDayString } from "@/lib/temu-bj-day"

// Calendar 用本地日历日。真正提交和校验的时间始终按北京时间计算。
export type PickupSlot = { date: Date; bjDate: string; start: string; end: string }

function minute(value: unknown) {
  return typeof value === "string" && /^(?:[01]\d|2[0-3]):[0-5]\d(?::00)?$/.test(value)
    ? value.slice(0, 5) : null
}

export function parsePickupSlots(raw: unknown): PickupSlot[] {
  if (!Array.isArray(raw)) return []
  return raw.flatMap((entry: unknown) => {
    if (!entry || typeof entry !== "object") return []
    const { bjDate, bjStartTime, bjEndTime } = entry as Record<string, unknown>
    const start = minute(bjStartTime)
    const end = minute(bjEndTime)
    if (typeof bjDate !== "string" || !isBjDayString(bjDate) || !start || !end || start > end) return []
    return [{ date: new Date(bjDate + "T00:00"), bjDate, start, end }]
  }).sort((a, b) => (a.bjDate + a.start).localeCompare(b.bjDate + b.start))
}

export function pickupMs(date: string, time: string) {
  return Date.parse(date + "T" + time + ":00+08:00")
}

export function validPickup(slots: PickupSlot[], time: number | null | undefined, now = Date.now()) {
  return time != null && time > now && time % 60000 === 0 &&
    slots.some(s => time >= pickupMs(s.bjDate, s.start) && time <= pickupMs(s.bjDate, s.end))
}

/** 北京时间 17 点前首选当天 18 点，否则次日 18 点。多个窗口单独判断，绝不落在间隔中。 */
export function defaultPickup(slots: PickupSlot[], now: number) {
  const bj = new Date(now + 8 * 3600000)
  if (bj.getUTCHours() >= 17) bj.setUTCDate(bj.getUTCDate() + 1)
  const day = bj.toISOString().slice(0, 10)
  const target = pickupMs(day, "18:00")
  const nextMinute = (Math.floor(now / 60000) + 1) * 60000
  const choices = slots.flatMap(slot => {
    const start = Math.max(pickupMs(slot.bjDate, slot.start.slice(0, 5)), nextMinute)
    const end = pickupMs(slot.bjDate, slot.end.slice(0, 5))
    if (!(start <= end)) return []
    const time = slot.bjDate === day ? Math.min(end, Math.max(target, start)) : start
    return [{ slot, time, distance: slot.bjDate === day ? Math.abs(time - target) : Infinity }]
  })
  const best = choices.sort((a, b) => a.distance - b.distance || a.time - b.time)[0]
  if (!best) return null
  const local = new Date(best.time + 8 * 3600000).toISOString()
  return { date: best.slot.date, hour: local.slice(11, 13), min: local.slice(14, 16) }
}
