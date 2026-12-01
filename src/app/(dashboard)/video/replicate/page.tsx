import { VideoStudioPage } from "@/components/video/studio-page"

export const dynamic = "force-dynamic"

export default async function Page({ searchParams }: { searchParams: Promise<{ c?: string; edit?: string; view?: string }> }) {
  const { c, edit, view } = await searchParams
  return <VideoStudioPage page="replicate" editId={edit} toolHistory={view === "history" || !!c} />
}
