import { VideoStudioPage } from "@/components/video/studio-page"

export const dynamic = "force-dynamic"

export default async function Page({ searchParams }: { searchParams: Promise<{ c?: string; edit?: string }> }) {
  const { c, edit } = await searchParams
  return <VideoStudioPage page="create" conversationId={c} editId={edit} />
}
