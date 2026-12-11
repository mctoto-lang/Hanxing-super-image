/**
 * 上游模型 API 错误响应体入库/下发的统一长度上限。
 *
 * 错误信息需要尽量完整透传到任务/消息/前端展示（DB 字段均为 text 无限制），
 * 但上游可能返回几十 KB 的 HTML 网关错误页，全量入库会在 UI 铺满无意义内容，
 * 因此在适配器源头统一截到该上限。真实 API 错误 JSON 一般在几百字符内，远小于此值。
 */
export const API_ERROR_BODY_MAX_LENGTH = 1500

export class ImageProviderHttpError extends Error {
  constructor(readonly status: number, message: string) { super(message) }
}
