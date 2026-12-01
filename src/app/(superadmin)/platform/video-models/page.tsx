import { VideoModelManager } from "@/components/admin/video-model-manager"
import { listVideoModelsForAdmin } from "@/server/actions/video-models"

export const dynamic = "force-dynamic"

export default async function PlatformVideoModelsPage() {
  const rows = await listVideoModelsForAdmin("platform")
  return <VideoModelManager scope="platform" rows={rows} canManage />
}
