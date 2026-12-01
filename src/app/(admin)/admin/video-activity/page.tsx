import { getCurrentEnterpriseScope, requireEnterpriseAdmin } from "@/lib/auth/session"
import { parsePageParam } from "@/components/shared/table-pagination"
import { VideoActivityTable } from "@/components/admin/video-activity-table"

export default async function EnterpriseVideoActivity({ searchParams }: {
  searchParams: Promise<Record<string, string | string[] | undefined>>
}) {
  const { enterpriseId } = getCurrentEnterpriseScope(await requireEnterpriseAdmin())
  return <VideoActivityTable enterpriseId={enterpriseId} page={parsePageParam(await searchParams)} basePath="/admin/video-activity" />
}
