"use client"

import { useRef, useState } from "react"
import Link from "next/link"
import { useRouter } from "next/navigation"
import { toast } from "sonner"
import { GenerationComposer, generationComposerWidths } from "@/components/create/generation-composer"
import { ReferenceUploadButton } from "@/components/create/reference-upload-button"
import { PromptInputBody, PromptInputTextarea } from "@/components/ui/ai-chat-input"
import { ConversationList, type ConversationListItem } from "@/components/create/conversation-list"
import { WorkspaceSplit } from "@/components/shared/workspace-split"
import { deleteVideoConversation, pinVideoConversation, renameVideoConversation } from "@/server/actions/video"
import { videoWorkspaceUrl } from "@/lib/video/workspace-url"
import { VideoWorks } from "./works"
import { VideoComposer } from "./composer"
import { VideoConversation, type ConversationPage } from "./conversation"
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
  userId: string
  page: StudioPage; models: StudioModel[]; sources: Source[]; historyModels: Pick<StudioModel, "id" | "displayName">[]
  initialBatch?: string; showModelSettings: boolean; conversations: ConversationListItem[]; toolHistory?: boolean
  selectedId: string | null; initialTimeline: Work[]; initialGroups?: ConversationPage; initialEdit?: Work
}) {
  return <VideoPlaybackProvider>{props.page === "replicate" || props.page === "commerce"
    ? <VideoToolWorkspace key={props.page} {...props} page={props.page} />
    : <GenerationWorkspace {...props} />}</VideoPlaybackProvider>
}

function GenerationWorkspace({ userId, page, models, historyModels, initialBatch, showModelSettings,
  conversations, selectedId, initialTimeline, initialGroups, initialEdit }: Parameters<typeof VideoStudio>[0]) {
  const router = useRouter()
  const blank = () => models[0] ? makeDraft(models[0], "create") : null
  const [draft, setDraft] = useState(() => initialEdit && models.some(m => m.id === initialEdit.modelId)
    ? { ...workDraft(initialEdit), scenario: "create" as const } : blank())
  const [count, setCount] = useState(1)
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
    if (fromEditor.current) {
      setDraft(blank())
      setCount(1)
    }
    setReveal(n => n + 1)
    if (receipt.conversationId !== selectedId || initialEdit) router.replace(videoWorkspaceUrl("create", receipt.conversationId))
    router.refresh()
  })
  function edit(row: Work) {
    const target = row.scenario === "batch" ? "create" : row.scenario
    if (target === "create" && !models.some(m => m.id === row.modelId)) { toast.error("原视频模型已停用或未分配"); return }
    if (page === "create" && target === "create") {
      setDraft({ ...workDraft(row), scenario: target }); setCount(1); setReveal(n => n + 1)
    } else router.push(videoWorkspaceUrl(target, row.conversationId, row.id))
  }
  function retry(row: Work) {
    fromEditor.current = false
    void request([workDraft(row)], row.scenario === "create" ? (page === "create" ? selectedId : row.conversationId) : undefined)
  }
  function selectConversation(id: string | null) {
    if (!id) {
      setDraft(blank())
      setCount(1)
    }
    router.push(videoWorkspaceUrl("create", id))
  }
  const composer = draft ? <VideoComposer models={models} draft={draft} onChange={setDraft} busy={busy}
    pinScope={"video:" + userId} count={{ value: count, onChange: setCount }}
    onSubmit={() => { fromEditor.current = true; void request([draft], selectedId, count) }} /> :
    <GenerationComposer onFiles={() => {}} acceptPaste={() => false} onSubmit={() => {}}>
      <div className="px-4 pt-3"><ReferenceUploadButton label="上传参考素材" tooltip="暂无可用视频模型" disabled onClick={() => {}} /></div>
      <PromptInputBody><PromptInputTextarea disabled aria-label="视频提示词" placeholder="描述你想拍的画面、主体动作和镜头运动…" /></PromptInputBody>
      <div className="flex items-center justify-between gap-2 px-4 pb-4 text-xs text-muted-foreground"><span>暂无可用视频模型</span>
        {showModelSettings ? <Link className="text-primary" href="/admin/video-models">配置视频模型</Link> : <span>请联系管理员分配模型</span>}</div>
    </GenerationComposer>
  return <>{page === "works" ? <main className="w-full min-w-0">
    <VideoWorks key={initialBatch} models={historyModels} batchId={initialBatch} initial={initialTimeline} refresh={refresh} onEdit={edit} />
  </main> : <div className="absolute inset-x-0 top-16 bottom-0">
    <WorkspaceSplit sidebar={<ConversationList conversations={conversations} selectedId={selectedId} actions={conversationActions}
      onSelect={selectConversation} />}
      mobileTitle={conversations.find(c => c.id === selectedId)?.title ?? "视频创作"}>
      {selectedId ? <VideoConversation id={selectedId} initial={initialGroups ?? { groups: [], more: false }} refresh={refresh} reveal={reveal}
        composer={composer} onEdit={edit} onRetry={retry} /> :
        <div className="flex min-h-0 flex-1 overflow-auto p-6">
          <div className={"m-auto w-full space-y-6 " + generationComposerWidths.newConversation}>
            <h2 className="text-center text-2xl font-semibold tracking-tight">你好，想创作什么视频？</h2>
            {composer}
          </div>
        </div>}
    </WorkspaceSplit>
  </div>}{dialog}</>
}
