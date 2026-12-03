import { requireEnterpriseContext } from "@/lib/auth/session"
import { NoPermission } from "@/components/shared/no-permission"
import { TemuTemplateManager } from "@/components/temu/publish/template-manager"

export const dynamic = "force-dynamic"

export default async function TemuPublishTemplatesPage() {
  const ctx = await requireEnterpriseContext()
  if (!ctx.canAccess("temu") || !ctx.canAccess("temu_publish")) {
    return (
      <NoPermission
        module="TEMU刊登模板"
        description="请联系管理员开通 TEMU 商品发布权限。"
      />
    )
  }
  // 可查看 TEMU 商品发布页（temu_publish tab）即可创建/编辑/删除模板（2026-10-22 口径）
  return <TemuTemplateManager canManage />
}
