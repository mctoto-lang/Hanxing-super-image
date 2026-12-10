"use client"

import { TooltipHint } from "@/components/ui/tooltip"
import { useState, type KeyboardEvent } from "react"
import { Check, ChevronDown, Clock3, GalleryHorizontalEnd, Images, Layers, PanelsTopLeft, Settings2 } from "lucide-react"
import { ModelPickerPopover } from "@/components/create/model-picker-popover"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { cn } from "@/lib/utils"
import { validVideoDuration } from "@/lib/video/capabilities"
import { MAX_VIDEO_CREATION_COUNT } from "@/lib/video/model-types"
import type { VideoDraft } from "@/server/services/video-tasks"
import type { StudioModel } from "./common"
import { supportsReferences, type ReferenceMode } from "./draft"

const triggerClass = "inline-flex h-8 items-center gap-1.5 rounded-lg px-2.5 text-xs font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring disabled:opacity-50"
const panelClass = "max-w-[calc(100vw-1.5rem)] gap-0 rounded-2xl bg-popover p-4 text-popover-foreground shadow-[0_8px_28px_-8px_rgba(0,0,0,.24)] ring-1 ring-foreground/10 dark:bg-[#252525]"
const labelClass = "mb-2 text-xs font-medium text-muted-foreground"
const trackClass = "flex items-stretch gap-0.5 rounded-[11px] bg-foreground/[0.065] p-0.5 dark:bg-white/[0.075]"
const optionClass = "flex min-w-0 flex-1 items-center justify-center rounded-[9px] px-1 py-2 text-xs font-medium transition-colors enabled:hover:bg-foreground/[0.07] aria-pressed:bg-foreground/[0.11] aria-pressed:text-foreground dark:aria-pressed:bg-white/[0.12] focus-visible:outline-2 focus-visible:outline-ring disabled:cursor-not-allowed disabled:text-muted-foreground/45"
const referenceLabels: Record<ReferenceMode, string> = { references: "参考图片", frames: "首尾帧" }
const ratioOptions = ["21:9", "16:9", "4:3", "1:1", "3:4", "9:16"]
const creationCounts = Array.from({ length: MAX_VIDEO_CREATION_COUNT }, (_, index) => index + 1)

function AspectIcon({ ratio }: { ratio: string }) {
  const [width = 1, height = 1] = ratio.split(":").map(Number)
  return <span aria-hidden className="grid h-4 place-items-center">
    <span className="rounded-[2px] border border-current" style={{
      width: Math.round(14 * Math.min(1, width / height)),
      height: Math.round(14 * Math.min(1, height / width)),
    }} />
  </span>
}

function DurationControl({ value, available, max, disabled, onChange }: {
  value: number
  available: number[]
  max: number
  disabled: boolean
  onChange: (seconds: number) => void
}) {
  const [input, setInput] = useState<string | null>(null)
  const [invalid, setInvalid] = useState(false)
  const stops = Array.from({ length: max + 1 }, (_, second) => second)
  const blocked = disabled || !available.length

  function select(seconds: number) {
    setInput(null)
    setInvalid(false)
    onChange(seconds)
  }

  function commit() {
    if (input === null) return
    const seconds = Number(input)
    if (available.includes(seconds)) select(seconds)
    else {
      setInput(null)
      setInvalid(true)
    }
  }

  function moveSlider(seconds: number) {
    const nearest = available.reduce((best, candidate) =>
      Math.abs(candidate - seconds) < Math.abs(best - seconds) ? candidate : best)
    select(nearest)
  }

  function moveWithKeys(event: KeyboardEvent<HTMLInputElement>) {
    let next: number | undefined
    switch (event.key) {
      case "ArrowLeft":
      case "ArrowDown":
        next = available.findLast((seconds) => seconds < value)
        break
      case "ArrowRight":
      case "ArrowUp":
        next = available.find((seconds) => seconds > value)
        break
      case "Home":
        next = available[0]
        break
      case "End":
        next = available.at(-1)
        break
      default:
        return
    }
    event.preventDefault()
    if (next != null) select(next)
  }

  return <Popover onOpenChange={(open) => {
    if (!open) { setInput(null); setInvalid(false) }
  }}>
    <PopoverTrigger type="button" aria-label="生成时长" disabled={disabled} className={triggerClass}>
      <Clock3 className="size-3.5" />{value} 秒
    </PopoverTrigger>
    <PopoverContent side="top" sideOffset={8} align="start" aria-label="选择生成时长"
      className={cn(panelClass, "w-[25rem]")}>
      <p className={labelClass}>选择视频生成时长</p>
      <div className="flex items-start gap-4">
        <div className="min-w-0 flex-1">
          <div className="relative flex h-7 items-center">
            <div aria-hidden className="pointer-events-none absolute inset-x-0 flex h-3 items-center justify-between rounded bg-foreground/10 px-0.5">
              {stops.map((seconds) => <span key={seconds} className={cn(
                "h-1 w-px",
                available.includes(seconds) ? "bg-foreground/70" : "bg-muted-foreground/25",
              )} />)}
            </div>
            <input type="range" min={0} max={max} step={1} value={value} disabled={blocked}
              aria-label="生成时长滑杆" aria-valuetext={value + " 秒"}
              onChange={(event) => moveSlider(event.currentTarget.valueAsNumber)} onKeyDown={moveWithKeys}
              className="relative h-7 w-full cursor-pointer appearance-none rounded bg-transparent focus-visible:outline-2 focus-visible:outline-ring [&::-webkit-slider-thumb]:h-3.5 [&::-webkit-slider-thumb]:w-1 [&::-webkit-slider-thumb]:appearance-none [&::-webkit-slider-thumb]:rounded-full [&::-webkit-slider-thumb]:bg-foreground [&::-moz-range-thumb]:h-3.5 [&::-moz-range-thumb]:w-1 [&::-moz-range-thumb]:rounded-full [&::-moz-range-thumb]:border-0 [&::-moz-range-thumb]:bg-foreground" />
          </div>
          <div aria-hidden className="relative h-4 text-[10px] tabular-nums">
            {stops.filter((seconds) => seconds % 5 === 0 || seconds === max).map((seconds) => <span key={seconds}
              style={{ left: 100 * seconds / max + "%" }}
              className={cn("absolute -translate-x-1/2", available.includes(seconds) ? "text-foreground" : "text-muted-foreground/55")}>
              {seconds}
            </span>)}
          </div>
        </div>
        <div className="flex h-9 w-[5.5rem] items-center gap-1 rounded-lg bg-foreground/[0.075] px-3 text-xs tabular-nums focus-within:ring-1 focus-within:ring-ring">
          <input type="number" min={1} max={max} step={1} disabled={blocked} aria-label="输入视频时长（秒）"
            aria-invalid={invalid} value={input ?? value}
            onChange={(event) => { setInput(event.currentTarget.value); setInvalid(false) }} onBlur={commit}
            onKeyDown={(event) => {
              if (event.key === "Enter") { event.preventDefault(); event.currentTarget.blur() }
            }}
            className="min-w-0 flex-1 appearance-none bg-transparent tabular-nums outline-none [&::-webkit-inner-spin-button]:appearance-none" />
          <span aria-hidden className="text-muted-foreground">s</span>
        </div>
      </div>
      {invalid && <p role="alert" className="text-xs text-destructive">当前模型和分辨率无法使用这个时长。</p>}
    </PopoverContent>
  </Popover>
}

export type GenerationCountControl = { value: number; onChange: (count: number) => void }

export function VideoComposerControls({
  draft, model, models, reference, disabled, pinScope, count, settings, onToggleSettings, onChange, onModelChange,
}: {
  draft: VideoDraft
  model: StudioModel
  models: StudioModel[]
  reference?: { mode: ReferenceMode; onChange: (mode: ReferenceMode) => void }
  disabled: boolean
  pinScope?: string
  count?: GenerationCountControl
  settings?: boolean
  onToggleSettings?: () => void
  onChange: (draft: VideoDraft) => void
  onModelChange: (model: StudioModel) => void
}) {
  const [modeOpen, setModeOpen] = useState(false)
  const [countOpen, setCountOpen] = useState(false)
  const cap = model.capabilities
  const resolutions = cap.resolutions.filter((resolution) => model.prices[resolution])
  const maxSeconds = Math.max(30, ...cap.durations)
  const availableSeconds = model.prices[draft.requestedResolution] ? cap.durations.filter((seconds) =>
    validVideoDuration(model.name, draft.requestedResolution, seconds, cap)).sort((a, b) => a - b) : []

  return <>
    <ModelPickerPopover label="视频模型" pinScope={pinScope} models={models} value={model.id} disabled={disabled} onChange={(id) => {
      const next = models.find((item) => item.id === id)
      if (next && next.id !== model.id) onModelChange(next)
    }} />
    {reference && <Popover open={modeOpen} onOpenChange={setModeOpen}>
      <PopoverTrigger type="button" aria-label="参考模式" disabled={disabled} className={triggerClass}>
        <GalleryHorizontalEnd className="size-3.5" />{referenceLabels[reference.mode]}<ChevronDown className="size-3" />
      </PopoverTrigger>
      <PopoverContent side="top" sideOffset={8} align="start" aria-label="参考模式" className={cn(panelClass, "w-46 gap-1 p-1.5")}>
        {(["references", "frames"] as const).map((choice) => <button key={choice} type="button" aria-pressed={reference.mode === choice}
          disabled={disabled || (choice === "references" ? !supportsReferences(cap) : draft.scenario === "replicate")}
          onClick={() => {
            setModeOpen(false)
            if (choice !== reference.mode) reference.onChange(choice)
          }}
          className={cn(optionClass, "min-h-9 justify-start gap-2.5 px-3")}>
          {choice === "references" ? <Images className="size-3.5" /> : <PanelsTopLeft className="size-3.5" />}
          {referenceLabels[choice]}{reference.mode === choice && <Check aria-hidden className="ml-auto size-4" />}
        </button>)}
      </PopoverContent>
    </Popover>}
    <Popover>
      <PopoverTrigger type="button" aria-label="画面比例和分辨率" disabled={disabled} className={triggerClass}>
        <AspectIcon ratio={draft.aspectRatio} />{draft.aspectRatio} · {draft.requestedResolution.toUpperCase()}
      </PopoverTrigger>
      <PopoverContent side="top" sideOffset={8} align="start" aria-label="画面比例和分辨率" className={cn(panelClass, "w-[23rem]")}>
        <p className={labelClass}>画面比例</p>
        <div role="group" aria-label="画面比例" className={trackClass}>
          {ratioOptions.map((ratio) => <button key={ratio} type="button" aria-pressed={draft.aspectRatio === ratio}
            disabled={disabled || !cap.ratios.includes(ratio)} onClick={() => onChange({ ...draft, aspectRatio: ratio })}
            className={cn(optionClass, "h-14 flex-col gap-1.5")}>
            <AspectIcon ratio={ratio} />{ratio}
          </button>)}
        </div>
        <p className={cn(labelClass, "mt-5")}>分辨率</p>
        <div role="group" aria-label="分辨率" className={trackClass}>
          {resolutions.map((resolution) => <button key={resolution} type="button" aria-pressed={draft.requestedResolution === resolution}
            disabled={disabled}
            onClick={() => {
              const seconds = validVideoDuration(model.name, resolution, draft.requestedSeconds, cap) ? draft.requestedSeconds
                : cap.durations.find(s => validVideoDuration(model.name, resolution, s, cap))!
              onChange({ ...draft, requestedResolution: resolution, requestedSeconds: seconds })
            }}
            className={cn(optionClass, "h-10")}>
            {resolution.toUpperCase()}
          </button>)}
        </div>
      </PopoverContent>
    </Popover>
    {count && <Popover open={countOpen} onOpenChange={setCountOpen}>
      <PopoverTrigger type="button" aria-label="生成数量" disabled={disabled} className={triggerClass}>
        <Layers className="size-3.5" />{count.value} 个
      </PopoverTrigger>
      <PopoverContent side="top" sideOffset={8} align="start" aria-label="选择生成数量" className={cn(panelClass, "w-80")}>
        <p className={labelClass}>选择生成数量</p>
        <div role="group" aria-label="生成数量" className={trackClass}>
          {creationCounts.map((quantity) => <button key={quantity} type="button" aria-pressed={count.value === quantity}
            disabled={disabled} onClick={() => { count.onChange(quantity); setCountOpen(false) }}
            className={cn(optionClass, "h-9")}>{quantity}</button>)}
        </div>
      </PopoverContent>
    </Popover>}
    <DurationControl value={draft.requestedSeconds} available={availableSeconds} max={maxSeconds} disabled={disabled}
      onChange={(seconds) => onChange({ ...draft, requestedSeconds: seconds })} />
    {onToggleSettings && <TooltipHint text="创作设置">
      <button type="button" aria-label="创作设置" aria-expanded={settings} className={triggerClass} onClick={onToggleSettings}>
        <Settings2 className="size-3.5" />
      </button>
    </TooltipHint>}
  </>
}
