import { randomUUID } from "node:crypto"
import { copyFile, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises"
import path from "node:path"
import COS from "cos-nodejs-sdk-v5"
import { loadStorageConfig } from "@/lib/storage/config"
import { localTemplateFile, templateObject } from "@/lib/video/template-media"
import {
  copyReleaseFile, inspectOriginal, parseVideoRelease, stagingPrefix, stagingUrl,
  templateFiles, uploadOriginal, type ReleaseFile,
} from "./video-template-release"

const manifestPath = path.resolve("scripts/video-template-sources.json")

function errorText(err: unknown): string {
  if (err && typeof err === "object" && "code" in err) {
    return [err.code, "statusCode" in err ? err.statusCode : undefined].filter(Boolean).join(" ")
  }
  return err instanceof Error ? err.message : "未知错误"
}

// Finish the current batch, so a failed run can safely resume from verified objects.
async function processFiles<T>(files: T[], name: (item: T) => string, processFile: (item: T) => Promise<void>) {
  for (let i = 0; i < files.length; i += 4) {
    const batch = files.slice(i, i + 4)
    const results = await Promise.allSettled(batch.map(processFile))
    for (const [index, result] of results.entries()) {
      if (result.status === "rejected") throw new Error(`${name(batch[index])} — ${errorText(result.reason)}`)
    }
    console.log(`已校验 ${i + batch.length}/${files.length}`)
  }
}

async function main() {
  const args = process.argv.slice(2)
  const [mode, directory] = args
  const stage = mode === "--stage"
  const sync = mode === "--sync"
  const folder = stage ? directory : mode
  if (!mode || args.length !== (stage ? 2 : 1) || !folder || (mode.startsWith("--") && !stage && !sync)) {
    throw new Error("用法：import-video-templates.ts <原片目录> | --stage <测试桶原片目录> | --sync")
  }
  const cfg = await loadStorageConfig()
  if ((stage || sync) && cfg.provider !== "cos") throw new Error("请在本环境的超管「系统设置 → 存储」启用 COS")
  if (cfg.provider === "cos" && !(cfg.cosBucket && cfg.cosRegion && cfg.cosSecretId && cfg.cosSecretKey)) {
    throw new Error("当前环境的 COS 桶、地域或凭证缺失")
  }
  const cos = cfg.provider === "cos" ? new COS({
    SecretId: cfg.cosSecretId, SecretKey: cfg.cosSecretKey, Protocol: "https:",
    ...(cfg.cosForceInternalEndpoint && !stage ? { Domain: "{Bucket}.cos.{Region}.tencentcos.cn" } : {}),
  }) : null
  let created = 0

  if (sync && cos) {
    const release = parseVideoRelease(JSON.parse(await readFile(manifestPath, "utf8")))
    if (cfg.cosBucket === release.bucket) throw new Error("当前目标是清单中的测试桶，请核对生产 COS 配置")
    console.log(`COS 转存 ${release.bucket} → ${cfg.cosBucket}/video/templates/`)
    await processFiles(release.files, entry => entry.url, async entry => {
      const key = templateObject(cfg, entry.sha256.slice(0, 24) + ".mp4")
      if ((await copyReleaseFile(cos, key, entry)).created) created++
    })
    console.log(`生产素材校验完成：${release.files.length} 个，新增 ${created} 个，已就绪 ${release.files.length - created} 个`)
    return
  }

  const entries: ReleaseFile[] = []
  if (stage) console.log(`暂存到 ${cfg.cosBucket}/${stagingPrefix}`)
  await processFiles(templateFiles, file => file, async file => {
    const source = path.join(folder, file)
    const digest = await inspectOriginal(source, file)
    if (!cos) {
      const target = localTemplateFile(file)
      await mkdir(path.dirname(target), { recursive: true })
      await copyFile(source, target)
      return
    }
    const key = templateObject(cfg, file)
    if (stage) key.Key = stagingPrefix + file
    const result = await uploadOriginal(cos, key, source, digest)
    if (result.created) created++
    if (stage) entries.push({
      url: stagingUrl(cfg.cosBucket, cfg.cosRegion, file), sha256: digest.sha256, bytes: digest.bytes, etag: result.etag,
    })
  })

  if (stage) {
    entries.sort((a, b) => a.sha256.localeCompare(b.sha256))
    const release = parseVideoRelease({ bucket: cfg.cosBucket, region: cfg.cosRegion, files: entries })
    const temp = manifestPath + "." + randomUUID() + ".tmp"
    try {
      await writeFile(temp, JSON.stringify(release, null, 2) + "\n", { flag: "wx" })
      await rename(temp, manifestPath)
    } finally {
      await rm(temp, { force: true })
    }
    console.log(`测试桶校验完成：${entries.length} 个，新增 ${created} 个。清单已写入 ${manifestPath}`)
  } else {
    console.log(`已校验 ${templateFiles.length} 个模板媒体文件，存储方式 ${cfg.provider}`)
  }
}

main().then(() => process.exit(0)).catch(err => { console.error("模板发布失败", errorText(err)); process.exit(1) })
