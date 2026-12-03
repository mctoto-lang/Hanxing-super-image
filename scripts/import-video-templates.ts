/** Publish the verified Jimeng catalog from a folder of hash-named MP4 originals. */
import { createHash } from "node:crypto"
import { createReadStream } from "node:fs"
import { copyFile, mkdir, stat } from "node:fs/promises"
import path from "node:path"
import COS from "cos-nodejs-sdk-v5"
import { loadStorageConfig } from "@/lib/storage/config"
import { localTemplateFile, templateObject } from "@/lib/video/template-media"
import { videoTemplates } from "@/lib/video/templates"
import { showcaseItems } from "@/lib/video/showcases"

async function main() {
  const folder = process.argv[2]
  if (!folder) throw new Error("请提供已校验原片所在目录")
  const cfg = await loadStorageConfig()
  const cos = cfg.provider === "cos" ? new COS({ SecretId: cfg.cosSecretId, SecretKey: cfg.cosSecretKey }) : null
  const files = [...new Set([
    ...videoTemplates.flatMap(t => t.sourceFile ? [t.file, t.sourceFile] : [t.file]),
    ...showcaseItems.flatMap(item => item.file ? [item.file] : []),
  ])]
  async function publish(file: string) {
    const source = path.join(folder, file)
    const hash = createHash("sha256")
    for await (const chunk of createReadStream(source)) hash.update(chunk)
    if (hash.digest("hex").slice(0, 24) + ".mp4" !== file) throw new Error("原片校验失败 " + file)
    const size = (await stat(source)).size
    if (cos) {
      const key = {
        ...templateObject(cfg, file),
        ...(cfg.cosForceInternalEndpoint ? { Domain: `${cfg.cosBucket}.cos.${cfg.cosRegion}.tencentcos.cn` } : {}),
      }
      const existing = await cos.headObject(key).catch((error: { statusCode?: number }) => {
        if (error.statusCode !== 404) throw error
        return null
      })
      if (!existing) await cos.putObject({ ...key, Body: createReadStream(source), ContentLength: size, ContentType: "video/mp4",
        CacheControl: "private, max-age=86400", ACL: "private" })
      const head = existing ?? await cos.headObject(key)
      if (Number(head.headers?.["content-length"]) !== size) throw new Error("转存尺寸不符 " + file)
    } else {
      const target = localTemplateFile(file)
      await mkdir(path.dirname(target), { recursive: true })
      await copyFile(source, target)
    }
  }
  for (let i = 0; i < files.length; i += 4) await Promise.all(files.slice(i, i + 4).map(publish))
  console.log(`已校验 ${files.length} 个模板媒体文件，存储方式 ${cfg.provider}`)
}
main().then(() => process.exit(0)).catch(error => { console.error("模板发布失败", error.code || error.name, error.statusCode || ""); process.exit(1) })
