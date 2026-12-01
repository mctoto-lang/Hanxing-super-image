import { z } from "zod"

export function parseMemberFilters(params: Record<string, string | string[] | undefined>) {
  const text = (key: string) => typeof params[key] === "string" ? params[key] : ""
  const role = text("role")
  const status = text("status")
  const groupId = text("groupId")
  return {
    q: text("q").trim().slice(0, 100),
    role: role === "owner" || role === "admin" || role === "member" ? role : undefined,
    status: status === "active" || status === "disabled" ? status : undefined,
    groupId: z.uuid().safeParse(groupId).success ? groupId : undefined,
  } as const
}
