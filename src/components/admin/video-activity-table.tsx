import { TooltipHint } from "@/components/ui/tooltip"
import { formatDateTime } from "@/lib/datetime"
import { listEnterpriseVideoActivity, VIDEO_STATUS_LABELS } from "@/server/services/enterprise-operations"
import { Card, CardHeader, CardTitle, CardContent } from "@/components/ui/card"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import { TableEmpty } from "@/components/shared/table-empty"
import { TablePagination } from "@/components/shared/table-pagination"

export async function VideoActivityTable({ enterpriseId, page, basePath, query, userId }: {
  enterpriseId: string; page: number; basePath: string; query?: Record<string, string>; userId?: string
}) {
  const { items, total } = await listEnterpriseVideoActivity(enterpriseId, page, userId)
  return (
    <Card>
      <CardHeader><CardTitle>视频任务与账单</CardTitle></CardHeader>
      <CardContent><Table>
        <TableHeader><TableRow>{["提交时间", "成员 / 任务", "模型", "状态", "请求 / 交付", "预扣 / 实收", "异常"].map((label) => <TableHead key={label}>{label}</TableHead>)}</TableRow></TableHeader>
        <TableBody>{items.map((row) => (
          <TableRow key={row.id}>
            <TableCell>{formatDateTime(row.createdAt)}</TableCell>
            <TableCell>{row.username}<TooltipHint text={row.id} focusable>
              <div className="text-xs text-muted-foreground">{row.id.slice(0, 8)}</div>
            </TooltipHint></TableCell>
            <TableCell>{row.model}</TableCell>
            <TableCell>{VIDEO_STATUS_LABELS[row.status]}</TableCell>
            <TableCell>{row.requestedSeconds}s · {row.requestedResolution}<div className="text-xs text-muted-foreground">{row.actualSeconds != null ? `${row.actualSeconds}s · ${row.actualResolution ?? "待核对"}` : "—"}</div></TableCell>
            <TableCell>{row.estimated} / {["completed", "failed", "cancelled"].includes(row.status) ? row.actual : "待结算"}</TableCell>
            <TableCell>{row.errorCategory ?? "—"}</TableCell>
          </TableRow>
        ))}{!items.length && <TableEmpty colSpan={7} noun="视频任务" />}</TableBody>
      </Table></CardContent>
      <TablePagination page={page} pageSize={20} total={total} basePath={basePath} query={query} />
    </Card>
  )
}
