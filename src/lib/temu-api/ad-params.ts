/**
 * 广告组接口的 productIdList 入参净化。频率由客户端统一管理。
 *
 * 官方入参为 LIST<INTEGER>：非数字/形变 ID 直接触发 230012000 bad query
 * params（2026-11-19 生产 MISS FIREE 案实测）。注意整批「纯数字但非本
 * mall」的 ID 同样报 230012000——那是 token 错绑/跨店脏行问题，非本函数
 * 可防（读路径错误文案另有提示）。演示层 DPID 字符串走 callTemuApi 的
 * demo 拦截不发网络，须原样透传（demo-api 按请求 productIdList 回数据）。
 */

export function toAdProductIdList(
  ids: readonly string[],
  isDemo: boolean,
): Array<number | string> {
  if (isDemo) return [...ids]
  const out: Array<number | string> = []
  const dropped: string[] = []
  for (const pid of ids) {
    // Number("") === 0、"1e3"、前导零等形变兜底：纯数字且回验一致才放行
    const n = Number(pid)
    if (!/^\d+$/.test(pid) || !Number.isSafeInteger(n) || String(n) !== pid) {
      dropped.push(pid)
      continue
    }
    out.push(n)
  }
  if (dropped.length > 0) {
    console.warn(
      `[temu-ads] 剔除非数字/形变 productId ${dropped.length} 个（官方 LIST<INTEGER> 校验会拒）: ` +
        `${dropped.slice(0, 5).join(", ")}${dropped.length > 5 ? " …" : ""}`,
    )
  }
  return out
}
