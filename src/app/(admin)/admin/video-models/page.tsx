import { VideoModelEditor, VideoModelManager } from "@/components/admin/video-model-manager"
import { StatCard } from "@/components/shared/stat-card"
import { Badge } from "@/components/ui/badge"
import { requireEnterpriseAdmin } from "@/lib/auth/session"
import { listVideoModelsForAdmin } from "@/server/actions/video-models"

export const dynamic = "force-dynamic"

export default async function AdminVideoModelsPage() {
  const [ctx, rows] = await Promise.all([requireEnterpriseAdmin(), listVideoModelsForAdmin("enterprise")])
  const canManage = !!ctx.enterprise?.allowCustomModels
  const presetCount = rows.filter(row => row.enterpriseId === null).length
  const activeCount = rows.filter(row => row.isActive).length

  return <div className="space-y-4">
    <div className="flex items-center justify-end">
      {canManage ? <VideoModelEditor scope="enterprise" /> : <Badge variant="outline">平台已关闭企业自配</Badge>}
    </div>
    <div className="grid gap-4 sm:grid-cols-3">
      <StatCard label="平台预置">{presetCount.toLocaleString("zh-CN")}</StatCard>
      <StatCard label="企业私有">{(rows.length - presetCount).toLocaleString("zh-CN")}</StatCard>
      <StatCard label="启用中">{activeCount.toLocaleString("zh-CN")}</StatCard>
    </div>
    <VideoModelManager scope="enterprise" rows={rows} canManage={canManage} />
  </div>
}
