import { redirect } from "next/navigation"
import { z } from "zod"

export const dynamic = "force-dynamic"

export default async function Page({ searchParams }: { searchParams: Promise<{ batch?: string }> }) {
  const batch = z.uuid().safeParse((await searchParams).batch).data
  redirect(batch ? "/video/works?batch=" + batch : "/video/works")
}
