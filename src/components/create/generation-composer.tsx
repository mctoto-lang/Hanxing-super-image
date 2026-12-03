"use client"

import { useRef, useState } from "react"
import { BeamWrapper } from "./beam-wrapper"
import { PromptInput, type PromptInputProps } from "@/components/ui/ai-chat-input"
import { cn } from "@/lib/utils"

export const generationComposerWidths = {
  newConversation: "max-w-2xl",
  existingConversation: "max-w-[calc(50%_+_384px)]",
}

/** 生图、视频和批次编辑器共享输入卡和文件拖放、粘贴交互。 */
export function GenerationComposer({ onFiles, acceptPaste, status = "ready", children, className, ...props }:
  PromptInputProps & { onFiles: (files: File[]) => void; acceptPaste: (file: File) => boolean }) {
  const depth = useRef(0)
  const [dragOver, setDragOver] = useState(false)
  const [hovered, setHovered] = useState(false)
  const [focused, setFocused] = useState(false)
  const hasFiles = (e: React.DragEvent) => Array.from(e.dataTransfer.types).includes("Files")
  return (
    <div onDragEnter={(e) => {
      if (!hasFiles(e)) return
      e.preventDefault()
      depth.current++
      setDragOver(true)
    }} onDragOver={(e) => { if (hasFiles(e)) e.preventDefault() }}
      onDragLeave={(e) => {
        if (hasFiles(e) && (depth.current = Math.max(0, depth.current - 1)) === 0) setDragOver(false)
      }}
      onDrop={(e) => {
        if (!hasFiles(e)) return
        e.preventDefault()
        depth.current = 0
        setDragOver(false)
        onFiles(Array.from(e.dataTransfer.files))
      }}
      onPaste={(e) => {
        const files = Array.from(e.clipboardData.files).filter(acceptPaste)
        if (files.length) { e.preventDefault(); onFiles(files) }
      }}>
      <BeamWrapper active={hovered || focused || status === "submitted" || status === "streaming"}
        colorVariant="colorful" size="md" borderRadius={24}
        onMouseEnter={() => setHovered(true)} onMouseLeave={() => setHovered(false)}
        onFocus={() => setFocused(true)} onBlur={() => setFocused(false)}>
        <PromptInput {...props} status={status} className={cn("rounded-3xl transition-shadow",
          dragOver && "ring-2 ring-primary ring-offset-2 ring-offset-background", className)}>
          {children}
        </PromptInput>
      </BeamWrapper>
    </div>
  )
}
