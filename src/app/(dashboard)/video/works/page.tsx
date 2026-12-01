import { VideoStudioPage } from "@/components/video/studio-page"

export const dynamic = "force-dynamic"

export default async function Page({ searchParams }: { searchParams: Promise<{ batch?: string }> }) {
  const { batch } = await searchParams
  return <VideoStudioPage page="works" batchId={batch} />
}
