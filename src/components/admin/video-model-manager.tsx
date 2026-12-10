"use client"

import { standardSchemaResolver } from "@hookform/resolvers/standard-schema"
import { Pencil, Plus } from "lucide-react"
import { useRouter } from "next/navigation"
import { useState } from "react"
import { useForm, useWatch } from "react-hook-form"
import { toast } from "sonner"
import { BadgeField } from "@/components/model-form/badge-field"
import { ModelIconUpload } from "@/components/model-form/model-icon-upload"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { Checkbox } from "@/components/ui/checkbox"
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog"
import { Form, FormControl, FormField, FormItem, FormLabel, FormMessage } from "@/components/ui/form"
import { Input } from "@/components/ui/input"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { Switch } from "@/components/ui/switch"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import { Textarea } from "@/components/ui/textarea"
import { getVideoCapabilities, knownVideoModels } from "@/lib/video/capabilities"
import { videoModelFormSchema, type VideoModelForm } from "@/lib/video/model-form"
import type { VideoPrices, VideoProtocol } from "@/lib/video/model-types"
import { checkJimengCatalogAction, saveVideoModelAction, type VideoModelAdminRow } from "@/server/actions/video-models"

const protocols = { grsai: "Grsai", jimeng: "即梦中转" }
type Scope = "enterprise" | "platform"

function initialPrices(protocol: VideoProtocol, name: string): VideoPrices {
  return Object.fromEntries((getVideoCapabilities(protocol, name)?.resolutions ?? []).map(
    (tier) => [tier, { input: 0, output: 1 }],
  ))
}

export function VideoModelEditor({ scope, row }: { scope: Scope; row?: VideoModelAdminRow }) {
  const [open, setOpen] = useState(false)
  const [error, setError] = useState("")
  const [checking, setChecking] = useState(false)
  const router = useRouter()
  const protocol = row?.protocol ?? "grsai"
  const name = row?.name ?? knownVideoModels(protocol)[0] ?? ""
  const defaults: VideoModelForm = {
    name, protocol, displayName: row?.displayName ?? "", apiKey: "",
    description: row?.description ?? "", badgeText: row?.badgeText ?? "",
    badgeColor: row?.badgeColor ?? "", iconUrl: row?.iconUrl ?? null,
    apiEndpoint: row?.apiEndpoint ?? "https://grsai.dakka.com.cn",
    prices: row?.prices ?? initialPrices(protocol, name),
    maxConcurrent: row?.maxConcurrent ?? 2, sortOrder: row?.sortOrder ?? 0, isActive: row?.isActive ?? false,
  }
  const form = useForm<VideoModelForm>({ resolver: standardSchemaResolver(videoModelFormSchema), defaultValues: defaults })
  const selectedProtocol = useWatch({ control: form.control, name: "protocol" })
  const selectedName = useWatch({ control: form.control, name: "name" })
  const badgeColor = useWatch({ control: form.control, name: "badgeColor" })
  const known = getVideoCapabilities(selectedProtocol, selectedName)
  const names = knownVideoModels(selectedProtocol)

  function changeModel(protocol: VideoProtocol, name: string) {
    form.setValue("name", name, { shouldValidate: true })
    form.setValue("prices", initialPrices(protocol, name))
  }
  async function checkCatalog() {
    setChecking(true)
    setError("")
    try {
      const { name, apiEndpoint, apiKey, prices } = form.getValues()
      const result = await checkJimengCatalogAction(scope, row?.id ?? null, { name, apiEndpoint, apiKey, tiers: Object.keys(prices) })
      if (!result.ok) setError(result.error)
      else toast.success(result.source === "dynamic" ? "已核对动态目录，所选型号与档位可用" : "中转内置目录已列出所选型号与档位")
    } catch {
      setError("无法核对即梦模型目录，请重试")
    } finally { setChecking(false) }
  }
  async function save(values: VideoModelForm) {
    setError("")
    try {
      const result = await saveVideoModelAction(scope, row?.id ?? null, values)
      if (!result.ok) { setError(result.error ?? "模型保存失败"); return }
      toast.success("已保存视频模型")
      setOpen(false)
      router.refresh()
    } catch { setError("模型保存失败，请重试") }
  }
  function changeOpen(next: boolean) {
    if (next) {
      form.reset(defaults)
      setError("")
    }
    setOpen(next)
  }
  return (
    <Dialog open={open} onOpenChange={changeOpen}>
      <DialogTrigger render={<Button size="sm" variant={row ? "outline" : "default"}>
        {row ? <Pencil /> : <Plus />}{row ? "编辑" : "添加视频模型"}
      </Button>} />
      <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-xl">
        <DialogHeader><DialogTitle>{row ? "编辑视频模型" : "添加视频模型"}</DialogTitle></DialogHeader>
        <Form {...form}>
          <form onSubmit={form.handleSubmit(save)} className="space-y-4">
            <div className="grid gap-3 sm:grid-cols-2">
              <FormField control={form.control} name="protocol" render={({ field }) => (
                <FormItem><FormLabel>中转协议</FormLabel>
                  <Select items={protocols} value={field.value} onValueChange={(v) => {
                    if (v !== "grsai" && v !== "jimeng") return
                    field.onChange(v)
                    changeModel(v, knownVideoModels(v)[0] ?? "")
                    form.setValue("apiEndpoint", v === "grsai" ? "https://grsai.dakka.com.cn" : "")
                  }}>
                    <FormControl><SelectTrigger className="w-full"><SelectValue /></SelectTrigger></FormControl>
                    <SelectContent>{Object.entries(protocols).map(([v, label]) => <SelectItem key={v} value={v}>{label}</SelectItem>)}</SelectContent>
                  </Select><FormMessage />
                </FormItem>
              )} />
              <FormField control={form.control} name="name" render={({ field }) => (
                <FormItem><FormLabel>上游模型</FormLabel><Select value={field.value} onValueChange={(v) => v && changeModel(selectedProtocol, v)}>
                  <FormControl><SelectTrigger className="w-full"><SelectValue>{field.value || "请选择"}</SelectValue></SelectTrigger></FormControl>
                  <SelectContent>{names.map((n) => <SelectItem key={n} value={n}>{n}</SelectItem>)}</SelectContent>
                </Select><FormMessage /></FormItem>
              )} />
            </div>
            <FormField control={form.control} name="displayName" render={({ field }) => (
              <FormItem><FormLabel>展示名称</FormLabel><FormControl><Input {...field} maxLength={200} /></FormControl><FormMessage /></FormItem>
            )} />
            <FormField control={form.control} name="description" render={({ field }) => (
              <FormItem><FormLabel>模型描述（可选）</FormLabel>
                <FormControl><Textarea {...field} value={field.value ?? ""} maxLength={300} rows={2} /></FormControl>
                <FormMessage />
              </FormItem>
            )} />
            <FormField control={form.control} name="badgeText" render={({ field }) => (
              <FormItem><BadgeField text={field.value ?? ""} color={badgeColor ?? ""} onTextChange={field.onChange}
                onColorChange={(color) => form.setValue("badgeColor", color, { shouldDirty: true })} />
                <FormMessage />
              </FormItem>
            )} />
            <FormField control={form.control} name="iconUrl" render={({ field }) => (
              <FormItem><FormLabel>模型图标（可选）</FormLabel>
                <ModelIconUpload value={field.value ?? null} onChange={field.onChange} />
                <FormMessage />
              </FormItem>
            )} />
            <FormField control={form.control} name="apiEndpoint" render={({ field }) => (
              <FormItem><FormLabel>API 基础地址</FormLabel><FormControl><Input type="url" {...field} placeholder="https://…" /></FormControl><FormMessage /></FormItem>
            )} />
            <FormField control={form.control} name="apiKey" render={({ field }) => (
              <FormItem><FormLabel>中转密钥</FormLabel><FormControl><Input type="password" autoComplete="new-password" {...field} placeholder={row ? "留空保留当前密钥" : "输入中转服务密钥"} /></FormControl><FormMessage /></FormItem>
            )} />
            <FormField control={form.control} name="prices" render={({ field }) => (
              <FormItem><FormLabel>分辨率与每秒积分</FormLabel>
                <div className="grid grid-cols-3 gap-2 text-sm">
                  <span>启用档位</span><span>参考视频 / 秒</span><span>输出视频 / 秒</span>
                  {(known?.resolutions ?? []).map((tier) => {
                    const rates = field.value[tier]
                    return <div key={tier} className="contents">
                      <label className="flex items-center gap-2"><Checkbox checked={!!rates} onCheckedChange={(v) => {
                        const next = { ...field.value }
                        if (v) next[tier] = { input: 0, output: 1 }
                        else delete next[tier]
                        field.onChange(next)
                      }} />{tier}</label>
                      {(["input", "output"] as const).map((kind) => <Input key={kind} type="number" min={0} max={1000000}
                        aria-label={tier + (kind === "input" ? "参考秒价" : "输出秒价")}
                        disabled={!rates || (kind === "input" && !known?.maxVideos)} value={rates?.[kind] ?? ""}
                        onChange={(e) => field.onChange({ ...field.value, [tier]: { ...rates, [kind]: Number(e.target.value) } })} />)}
                    </div>
                  })}
                </div><FormMessage />
              </FormItem>
            )} />
            {known && <p className="text-xs text-muted-foreground">
              时长 {known.durations.length < 5 ? known.durations.join("、") : `${Math.min(...known.durations)}–${Math.max(...known.durations)}`} 秒
              {selectedName === "minimax-h3" ? "（1080p 最长 10 秒）" : ""} · {known.ratios.join("、")}
            </p>}
            {selectedProtocol === "jimeng" && <div className="flex items-center gap-2">
              <Button type="button" size="sm" variant="outline" onClick={checkCatalog} disabled={checking || form.formState.isSubmitting}>
                {checking ? "核对中…" : "核对模型"}
              </Button>
              <span className="text-xs text-muted-foreground">启用前会读取中转目录，核对型号和分辨率。</span>
            </div>}
            <div className="grid grid-cols-2 gap-3">
              {(["maxConcurrent", "sortOrder"] as const).map((key) => (
                <FormField key={key} control={form.control} name={key} render={({ field }) => (
                  <FormItem><FormLabel>{key === "maxConcurrent" ? "模型并发上限" : "展示顺序"}</FormLabel>
                    <FormControl><Input type="number" {...field} min={key === "maxConcurrent" ? 1 : 0} onChange={(e) => field.onChange(Number(e.target.value))} /></FormControl><FormMessage />
                  </FormItem>
                )} />
              ))}
            </div>
            <FormField control={form.control} name="isActive" render={({ field }) => (
              <FormItem className="flex items-center justify-between"><FormLabel>启用视频模型</FormLabel><FormControl><Switch checked={field.value} onCheckedChange={field.onChange} /></FormControl></FormItem>
            )} />
            {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
            <DialogFooter><Button type="button" variant="outline" onClick={() => setOpen(false)}>取消</Button>
              <Button type="submit" disabled={checking || form.formState.isSubmitting}>保存</Button></DialogFooter>
          </form>
        </Form>
      </DialogContent>
    </Dialog>
  )
}

export function VideoModelManager({ scope, rows, canManage }: { scope: Scope; rows: VideoModelAdminRow[]; canManage: boolean }) {
  return <Card><CardHeader className="flex flex-row items-center justify-between">
    <CardTitle>{scope === "enterprise" ? "模型列表" : "视频模型"}</CardTitle>
    {scope === "platform" && (canManage ? <VideoModelEditor scope={scope} /> : <Badge variant="outline">平台已关闭企业自配</Badge>)}
  </CardHeader><CardContent>
    <Table><TableHeader><TableRow>
      {["模型", "来源", "协议", "分辨率与秒价", "并发", "状态", "操作"].map((text) => <TableHead key={text}>{text}</TableHead>)}
    </TableRow></TableHeader><TableBody>
      {rows.length === 0 && <TableRow><TableCell colSpan={7} className="h-24 text-center text-muted-foreground">暂无视频模型</TableCell></TableRow>}
      {rows.map((m) => <TableRow key={m.id}>
        <TableCell><strong>{m.displayName}</strong><div className="text-xs text-muted-foreground">{m.name}</div></TableCell>
        <TableCell>{m.enterpriseId ? "企业私有" : "平台预置"}</TableCell><TableCell>{protocols[m.protocol]}</TableCell>
        <TableCell>{Object.entries(m.prices).map(([tier, price]) => <div key={tier}>
          {tier} · 输出 {price.output}{m.capabilities.maxVideos > 0 && ` / 参考 ${price.input}`} 积分/秒
        </div>)}</TableCell>
        <TableCell>{m.maxConcurrent}</TableCell><TableCell><Badge variant={m.isActive ? "default" : "outline"}>{m.isActive ? "启用" : "停用"}</Badge></TableCell>
        <TableCell>{canManage && (scope === "platform" || m.enterpriseId) ? <VideoModelEditor scope={scope} row={m} /> : "只读"}</TableCell>
      </TableRow>)}
    </TableBody></Table>
  </CardContent></Card>
}
