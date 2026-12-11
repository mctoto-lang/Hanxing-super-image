import { z } from "zod"
import { ALLOWED_IMAGE_TYPES, MAX_IMAGE_UPLOAD_BYTES } from "@/lib/upload/limits"

export const generationKinds = ["image", "video"] as const
export type GenerationKind = typeof generationKinds[number]
export const generationModule = { image: "create", video: "video" } as const
export const generationLabels = { image: "图片生成", video: "视频生成" } as const
export const referenceTypes = ALLOWED_IMAGE_TYPES
const kind = z.enum(generationKinds)
const referenceId = z.uuid().describe("当前连接已上传或导入的参考图编号")
const operationId = z.uuid().describe("一笔付费操作的稳定 UUID，重试保留此值和全部参数")
const imageFields = {
  modelId: z.uuid(), prompt: z.string().trim().min(1).max(4000),
  imageSize: z.string().trim().min(1).max(30), imageCount: z.int().min(1).max(4).default(1).describe("生成次数，实际张数和积分见报价"),
  referenceIds: z.array(referenceId).max(5).default([]),
}
const videoFields = {
  modelId: z.uuid(), prompt: z.string().trim().min(1).max(16000), resolution: z.string().min(1).max(12),
  seconds: z.int().min(1).max(120), aspectRatio: z.string().min(1).max(24),
  referenceIds: z.array(referenceId).max(10).default([]), firstFrameId: referenceId.optional(), lastFrameId: referenceId.optional(),
}
export const imageRequest = z.strictObject(imageFields)
export const videoRequest = z.strictObject(videoFields)
const submission = z.object({ status: z.literal("accepted"), operationId: z.uuid(), taskId: z.uuid(), batchId: z.uuid().optional(), kind, estimatedCredits: z.int(), pollAfterSeconds: z.int() })
const reference = z.object({ referenceId, expiresAt: z.null().describe("存储保留期由运维管理，没有固定的应用到期时间") })
const mediaModel = z.object({ modelId: z.uuid(), name: z.string(), kind, capabilities: z.record(z.string(), z.json()),
  pricing: z.record(z.string(), z.json()), worksPageAccessible: z.boolean() })
const quote = z.object({ kind, modelId: z.uuid(), estimatedCredits: z.int(), quantity: z.int(), revision: z.string() })
const result = z.object({ taskId: z.uuid(), kind, status: z.string(), requested: z.int(), delivered: z.int(),
  estimatedCredits: z.int(), netCredits: z.int(), refundedCredits: z.int(), pollAfterSeconds: z.int(),
  message: z.string().nullable(), results: z.array(z.object({ url: z.url(), expiresAt: z.iso.datetime() })) })

// The paid tools are exclusive to MCP. The REST catalog intentionally has no route for them.
export const generationTools = {
  generation_list_models: { title: "查询成员生成模型", description: "查询绑定成员可用的模型、输入规格、作品页权限和积分单价。",
    input: z.strictObject({ kind: kind.optional() }), output: z.object({ models: z.array(mediaModel) }), readOnly: true },
  generation_prepare_upload: { title: "准备上传本地参考图", description: "取得短期 PUT 地址，以当前 Bearer 密钥和声明的类型上传原始文件。",
    input: z.strictObject({ filename: z.string().trim().min(1).max(200), contentType: z.enum(referenceTypes), byteSize: z.int().positive().max(MAX_IMAGE_UPLOAD_BYTES) }),
    output: reference.extend({ uploadUrl: z.url(), uploadExpiresAt: z.iso.datetime() }), readOnly: false },
  generation_import_reference: { title: "导入外部参考图", description: "将公开 HTTPS 图片导入网页共用的参考图目录，返回素材编号。可用期随存储规则调整。",
    input: z.strictObject({ url: z.url({ protocol: /^https$/ }).max(2048) }), output: reference, readOnly: false },
  generation_quote: { title: "生成积分报价", description: "用实际素材和规格核验费用，视频提交需要本次报价的版本和积分。",
    input: z.strictObject({ request: z.discriminatedUnion("kind", [imageRequest.extend({ kind: z.literal("image") }), videoRequest.extend({ kind: z.literal("video") })]) }),
    output: quote, readOnly: true },
  generation_submit_image: { title: "提交图片生成", description: "按成员额度预扣积分，生成结果进入资产管理。相同操作号可安全重放。",
    input: imageRequest.extend({ operationId, expectedCredits: z.int().nonnegative().optional() }), output: submission, readOnly: false },
  generation_submit_video: { title: "提交视频生成", description: "按报价预扣。使用提示词及模型支持的参考图或首尾帧，成片进入我的作品。",
    input: videoRequest.extend({ operationId, expectedCredits: z.int().nonnegative(), revision: z.string().length(64) }), output: submission, readOnly: false },
  generation_get_task: { title: "查询生成任务和取件", description: "用原连接查询任务、结算和短期下载链接。按返回间隔再次查询。",
    input: z.strictObject({ taskId: z.uuid(), kind }), output: result, readOnly: true },
} as const
export type GenerationTool = keyof typeof generationTools
export const generationToolNames = Object.keys(generationTools) as GenerationTool[]
export function isGenerationTool(name: string): name is GenerationTool { return Object.hasOwn(generationTools, name) }
export function supportsGenerationTool(name: GenerationTool, kinds: readonly GenerationKind[]) {
  if (name === "generation_submit_image") return kinds.includes("image")
  if (name === "generation_submit_video") return kinds.includes("video")
  return kinds.length > 0
}
