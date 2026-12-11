export function generationImageName(taskId: string, index: number) {
  return "mcp-" + taskId + "-" + index
}

export function generationResultPath(taskId: string, index: number) {
  return "/api/open/media/result/" + taskId + "/" + index
}

export function isGenerationImagePath(pathname: string) {
  return /\/mcp-[a-f0-9-]{36}-\d{1,2}\.[a-z0-9]+$/i.test(pathname)
}

export function isPrivateReferencePath(pathname: string) {
  return /\.(?:private-ref\.(?:png|jpg|webp|gif)|mcp-ref\.bin)$/i.test(pathname)
}
