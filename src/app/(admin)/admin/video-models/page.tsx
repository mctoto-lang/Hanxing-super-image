import { VideoModelManager } from "@/components/admin/video-model-manager"
import { requireEnterpriseAdmin } from "@/lib/auth/session"
import { listVideoModelsForAdmin } from "@/server/actions/video-models"

export const dynamic = "force-dynamic"

export default async function AdminVideoModelsPage() {
  const [ctx, rows] = await Promise.all([requireEnterpriseAdmin(), listVideoModelsForAdmin("enterprise")])
  return <VideoModelManager scope="enterprise" rows={rows} canManage={!!ctx.enterprise?.allowCustomModels} />
}
