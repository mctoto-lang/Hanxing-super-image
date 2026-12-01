"use client"

import { useRef, useState } from "react"
import Link from "next/link"
import { useRouter } from "next/navigation"
import { Film, ImagePlus } from "lucide-react"
import { toast } from "sonner"
import { GenerationComposer } from "@/components/create/generation-composer"
import { PromptInputBody, PromptInputTextarea } from "@/components/ui/ai-chat-input"
import { ConversationList, type ConversationListItem } from "@/components/create/conversation-list"
import { WorkspaceSplit } from "@/components/shared/workspace-split"
import { deleteVideoConversation, pinVideoConversation, renameVideoConversation } from "@/server/actions/video"
import { videoWorkspaceUrl } from "@/lib/video/workspace-url"
import { VideoWorks } from "./works"
import { VideoComposer } from "./composer"
import { VideoConversation } from "./conversation"
import { VideoPlaybackProvider } from "./player"
import { VideoToolWorkspace } from "./tool-workspace"
import { useVideoSubmission } from "./submission"
import { workDraft, type Work } from "./result-card"
import { makeDraft, type Source, type StudioModel, type StudioPage } from "./common"

const conversationActions = {
  rename: renameVideoConversation, pin: pinVideoConversation, remove: deleteVideoConversation,
  deleteDescription: "将从会话列表移除这段对话。已生成的视频仍可在「我的作品」查看。",
}

export function VideoStudio(props: {
  page: StudioPage; models: StudioModel[]; sources: Source[]; historyModels: Pick<StudioModel, "id" | "displayName">[]
  initialBatch?: string; showModelSettings: boolean; conversations: ConversationListItem[]; toolHistory?: boolean
  selectedId: string | null; initialTimeline: Work[]; initialEdit?: Work
}) {
  return <VideoPlaybackProvider>{props.page === "replicate" || props.page === "commerce"
    ? <VideoToolWorkspace key={props.page} {...props} page={props.page} />
    : <GenerationWorkspace {...props} />}</VideoPlaybackProvider>
}

function GenerationWorkspace({ page, models, sources, historyModels, initialBatch, showModelSettings,
  conversations, selectedId, initialTimeline, initialEdit }: Parameters<typeof VideoStudio>[0]) {
  const router = useRouter()
  const blank = () => models[0] ? makeDraft(models[0], "create") : null
  const [draft, setDraft] = useState(() => initialEdit && models.some(m => m.id === initialEdit.modelId)
    ? { ...workDraft(initialEdit), scenario: "create" as const } : blank())
  const [refresh, setRefresh] = useState(0)
  const [reveal, setReveal] = useState(0)
  const fromEditor = useRef(false)
  const { request, busy, dialog } = useVideoSubmission((receipt, rows) => {
    setRefresh(n => n + 1)
    if (page !== "create") return
    if (!receipt.conversationId) {
      const source = rows[0]?.scenario
      if (source === "replicate" || source === "commerce") router.push("/video/" + source + "?view=history")
      return
    }
    if (fromEditor.current) setDraft(blank())
    setReveal(n => n + 1)
    if (receipt.conversationId !== selectedId || initialEdit) router.replace(videoWorkspaceUrl("create", receipt.conversationId))
    router.refresh()
  })
  function edit(row: Work) {
    const target = row.scenario === "batch" ? "create" : row.scenario
    if (target === "create" && !models.some(m => m.id === row.modelId)) { toast.error("原视频模型已停用或未分配"); return }
    if (page === "create" && target === "create") {
      setDraft({ ...workDraft(row), scenario: target }); setReveal(n => n + 1)
    } else router.push(videoWorkspaceUrl(target, row.conversationId, row.id))
  }
  function retry(row: Work) {
    fromEditor.current = false
    void request([workDraft(row)], row.scenario === "create" ? (page === "create" ? selectedId : row.conversationId) : undefined)
  }
  const composer = draft ? <VideoComposer models={models} draft={draft} onChange={setDraft} busy={busy}
    sources={sources.filter(source => source === "asset")} onSubmit={() => { fromEditor.current = true; void request([draft], selectedId) }} /> :
    <GenerationComposer onFiles={() => {}} acceptPaste={() => false} onSubmit={() => {}}>
      <div className="px-4 pt-4"><span className="grid size-14 place-content-center rounded-lg border border-dashed bg-muted/40 text-muted-foreground"><ImagePlus className="size-5" /></span></div>
      <PromptInputBody><PromptInputTextarea disabled aria-label="视频提示词" className="min-h-16" placeholder="描述你想拍的画面、主体动作和镜头运动…" /></PromptInputBody>
      <div className="flex items-center justify-between gap-2 px-4 pb-4 text-xs text-muted-foreground"><span>暂无可用视频模型</span>
        {showModelSettings ? <Link className="text-primary" href="/admin/video-models">配置视频模型</Link> : <span>请联系管理员分配模型</span>}</div>
    </GenerationComposer>
  return <>{page === "works" ? <main className="mx-auto w-full max-w-[110rem] p-2 sm:p-5">
    <h2 className="mb-6 flex items-center gap-2 text-2xl font-semibold"><Film className="size-6" />我的作品</h2>
    <VideoWorks key={initialBatch} models={historyModels} batchId={initialBatch} initial={initialTimeline} refresh={refresh} onEdit={edit} onRetry={retry} />
  </main> : <div className="absolute inset-x-0 top-16 bottom-0">
    <WorkspaceSplit sidebar={<ConversationList conversations={conversations} selectedId={selectedId} actions={conversationActions}
      onSelect={id => { if (!id) setDraft(blank()); router.push(videoWorkspaceUrl("create", id)) }} />}
      mobileTitle={conversations.find(c => c.id === selectedId)?.title ?? "视频生成"}>
      {selectedId ? <VideoConversation id={selectedId} initial={initialTimeline} refresh={refresh} reveal={reveal}
        composer={composer} onEdit={edit} onRetry={retry} /> :
        <div className="flex min-h-0 flex-1 overflow-auto px-3 py-6 sm:px-6">
          <div className="m-auto w-full max-w-[62.5rem] space-y-7 sm:space-y-9">
            <h2 className="text-center text-2xl font-semibold tracking-tight">你好，想创作什么视频？</h2>
            {composer}
          </div>
        </div>}
    </WorkspaceSplit>
  </div>}{dialog}</>
}
