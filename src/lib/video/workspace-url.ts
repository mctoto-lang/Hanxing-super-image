export type SingleVideoPage = "create" | "replicate" | "commerce"

export function videoWorkspaceUrl(page: SingleVideoPage, conversation?: string | null, edit?: string) {
  const params = new URLSearchParams()
  if (page === "create" && conversation) params.set("c", conversation)
  if (edit) params.set("edit", edit)
  const query = params.toString()
  return "/video/" + page + (query ? "?" + query : "")
}

export function videoNavigationUrl(target: string, current: string, conversation: string | null) {
  if (!conversation || current !== "/video/create" || target !== current) return target
  return target + "?" + new URLSearchParams({ c: conversation }).toString()
}
