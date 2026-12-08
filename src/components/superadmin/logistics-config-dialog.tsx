"use client"

import * as React from "react"
import { Truck } from "lucide-react"
import { toast } from "sonner"
import { useForm } from "react-hook-form"
import { standardSchemaResolver } from "@hookform/resolvers/standard-schema"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog"
import { Form, FormControl, FormField, FormItem, FormLabel, FormMessage } from "@/components/ui/form"
import { Input } from "@/components/ui/input"
import { Switch } from "@/components/ui/switch"
import { logisticsSettingSchema } from "@/lib/logistics"
import { getLogisticsSettingAction, saveLogisticsSettingAction } from "@/server/actions/logistics-config"

export function LogisticsConfigDialog({ enterpriseId, enterpriseName }: { enterpriseId: string; enterpriseName: string }) {
  const [open, setOpen] = React.useState(false)
  const [hasKey, setHasKey] = React.useState<boolean | null>(null)
  const [loadError, setLoadError] = React.useState(false)
  const form = useForm({ resolver: standardSchemaResolver(logisticsSettingSchema), defaultValues: { apiKey: "", enabled: false } })

  React.useEffect(() => {
    if (!open) return
    let active = true
    setHasKey(null)
    setLoadError(false)
    void getLogisticsSettingAction(enterpriseId).then(config => {
      if (!active) return
      form.reset({ enabled: config.enabled, apiKey: "" })
      setHasKey(config.hasKey)
    }).catch(() => { if (active) setLoadError(true) })
    return () => { active = false }
  }, [open, enterpriseId, form])

  const submit = form.handleSubmit(async values => {
    try {
      // Next.js logs object arguments in development. Keep credential fields in form data.
      const formData = new FormData()
      formData.set("enterpriseId", enterpriseId)
      formData.set("enabled", String(values.enabled))
      formData.set("apiKey", values.apiKey)
      const r = await saveLogisticsSettingAction(formData)
      if (!r.ok) { form.setError("apiKey", { message: r.error }); return }
      toast.success("物流查询配置已保存")
      form.reset()
      setOpen(false)
    } catch {
      form.setError("root", { message: "保存失败，请重新打开后重试" })
    }
  })
  return <Dialog open={open} onOpenChange={setOpen}>
    <DialogTrigger render={<Button variant="outline" size="sm"><Truck className="size-4" />物流查询</Button>} />
    <DialogContent className="sm:max-w-[420px]">
      <DialogHeader>
        <DialogTitle>物流查询配置</DialogTitle>
        <DialogDescription>为「{enterpriseName}」配置聚合数据快递查询服务。</DialogDescription>
      </DialogHeader>
      {hasKey === null ? <p className="text-sm text-muted-foreground">{loadError ? "配置读取失败，请重新打开" : "正在读取配置…"}</p> :
        <Form {...form}>
          <form onSubmit={submit} className="space-y-4">
            <FormField control={form.control} name="apiKey" render={({ field }) => <FormItem>
              <FormLabel>聚合 API Key</FormLabel>
              <FormControl><Input type="password" autoComplete="new-password" placeholder={hasKey ? "已配置，留空保留原密钥" : "输入本企业的 API Key"} {...field} /></FormControl>
              <FormMessage />
            </FormItem>} />
            <FormField control={form.control} name="enabled" render={({ field }) => <FormItem className="flex items-center justify-between">
              <FormLabel>开通物流查询</FormLabel>
              <FormControl><Switch checked={field.value} onCheckedChange={field.onChange} /></FormControl>
            </FormItem>} />
            {form.formState.errors.root && <p role="alert" className="text-sm text-destructive">{form.formState.errors.root.message}</p>}
            <DialogFooter><Button type="submit" disabled={form.formState.isSubmitting}>保存配置</Button></DialogFooter>
          </form>
        </Form>}
    </DialogContent>
  </Dialog>
}
