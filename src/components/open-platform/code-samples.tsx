"use client"

import { Copy } from "lucide-react"
import { toast } from "sonner"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { Button } from "@/components/ui/button"

export type CodeSample = { label: string; filename: string; code: string }

export function CodeSamples({ samples, title = "调用示例" }: { samples: CodeSample[]; title?: string }) {
  return <aside aria-label={title} className="min-w-0 space-y-3">
    <h3 className="text-sm font-semibold">{title}</h3>
    <Tabs defaultValue={samples[0]?.label}>
      <TabsList aria-label={title}>{samples.map(s => <TabsTrigger value={s.label} key={s.label}>{s.label}</TabsTrigger>)}</TabsList>
      {samples.map(s => <TabsContent value={s.label} key={s.label}>
        <div className="overflow-hidden rounded-lg border border-neutral-800 bg-neutral-900 text-neutral-100">
          <div className="flex items-center justify-between gap-2 border-b border-white/15 px-3 py-2 font-mono text-xs text-zinc-300">
            <span className="break-all">{s.filename}</span>
            <Button variant="ghost" size="icon-xs" aria-label={`复制${s.label}示例`} className="text-zinc-200 hover:bg-white/10 hover:text-white"
              onClick={async () => {
                try { await navigator.clipboard.writeText(s.code); toast.success("示例已复制") }
                catch { toast.error("请选中示例后复制") }
              }}><Copy /></Button>
          </div>
          <pre className="max-h-[34rem] overflow-auto p-4 font-mono text-xs leading-6 whitespace-pre-wrap [overflow-wrap:anywhere]"><code>{s.code}</code></pre>
        </div>
      </TabsContent>)}
    </Tabs>
  </aside>
}
