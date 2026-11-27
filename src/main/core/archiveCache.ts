/**
 * 已解压归档的内容缓存。
 *
 * 下载缓存只保存原始归档；安装器往往需要目录树。本模块按“归档绝对路径 +
 * 格式”生成缓存键，并通过 manifest 记录原文件大小和 mtime。原文件变化时
 * 自动失效，未变化的重复安装直接复用，减少解包时间和磁盘临时占用。
 *
 * 解包先写临时目录，再整体 rename 到正式目录，避免进程中断留下半成品；
 * 同一缓存键的并发请求共享一个 Promise。
 */

import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

const MANIFEST_FILE = '.extract-meta.json'

/** 解包命令按归档格式分流；缓存键也包含该值。 */
type ArchiveFormat = 'tar.gz' | 'zip'

/** 解包缓存的所有权与有效性元数据，不包含归档内容摘要。 */
type ExtractionManifest = {
  archivePath: string
  format: ArchiveFormat
  mtimeMs: number
  size: number
  singleRootName?: string
}

/** 解压缓存命中结果；`extractedRootDir` 仅在归档有唯一顶层目录时提供。 */
export type PreparedExtractedArchive = {
  cacheHit: boolean
  extractionDir: string
  extractedRootDir?: string
}

const inFlightExtractions = new Map<string, Promise<PreparedExtractedArchive>>()
// 解压流程也按缓存键做并发去重，避免多个任务同时写同一目录。

function quotePowerShell(value: string): string {
  // PowerShell 双引号字符串中的 `"` 需要重复转义；路径来自本机下载缓存。
  return `"${value.replace(/"/g, '""')}"`
}

/** 用归档绝对路径和格式生成稳定缓存目录名，避免把文件名拼进路径。 */
function buildExtractionKey(archivePath: string, format: ArchiveFormat): string {
  return createHash('sha256').update(`${archivePath}:${format}`).digest('hex')
}

/** 读取缓存 manifest；文件缺失、损坏或 JSON 非法时统一视为未命中。 */
async function loadManifest(extractionDir: string): Promise<ExtractionManifest | undefined> {
  try {
    const content = await readFile(join(extractionDir, MANIFEST_FILE), 'utf8')
    return JSON.parse(content) as ExtractionManifest
  } catch {
    return undefined
  }
}

/** 记录唯一顶层目录，供插件直接定位归档内容根；多根归档返回 undefined。 */
async function detectSingleRootName(extractionDir: string): Promise<string | undefined> {
  // 官方归档通常只有一个顶层目录（如 node-vXX、apache-maven-XX），
  // 记录后插件可以直接定位内容根，避免硬编码版本化目录名。
  const entries = await readdir(extractionDir, { withFileTypes: true })
  const relevantEntries = entries.filter((entry) => entry.name !== MANIFEST_FILE)
  if (relevantEntries.length !== 1 || !relevantEntries[0]?.isDirectory()) {
    return undefined
  }

  return relevantEntries[0].name
}

/** 除 manifest 外至少有一个解包产物，防止空缓存目录被误判为可用。 */
async function hasExtractedEntries(extractionDir: string): Promise<boolean> {
  try {
    const entries = await readdir(extractionDir)
    return entries.some((entry) => entry !== MANIFEST_FILE)
  } catch {
    return false
  }
}

/**
 * 校验缓存是否仍对应同一归档版本。
 *
 * manifest 中的路径、格式、大小和 mtime 任一不一致都会失效；若记录了唯一
 * 顶层目录，还会确认该目录仍存在且确实是目录。
 */
async function isCacheUsable(
  extractionDir: string,
  archivePath: string,
  format: ArchiveFormat,
): Promise<PreparedExtractedArchive | undefined> {
  const [manifest, archiveStat] = await Promise.all([
    loadManifest(extractionDir),
    stat(archivePath),
  ])

  if (
    // 归档大小或 mtime 变化意味着缓存可能对应旧内容，宁可重新解包。
    !manifest ||
    manifest.archivePath !== archivePath ||
    manifest.format !== format ||
    manifest.size !== archiveStat.size ||
    manifest.mtimeMs !== archiveStat.mtimeMs ||
    !(await hasExtractedEntries(extractionDir))
  ) {
    return undefined
  }

  const extractedRootDir = manifest.singleRootName
    ? join(extractionDir, manifest.singleRootName)
    : undefined

  if (extractedRootDir) {
    // manifest 可能有效但顶层目录被外部删除；此时缓存不可用。
    try {
      const rootStat = await stat(extractedRootDir)
      if (!rootStat.isDirectory()) {
        return undefined
      }
    } catch {
      return undefined
    }
  }

  return {
    cacheHit: true,
    extractionDir,
    extractedRootDir,
  }
}

/** 根据平台和归档格式选择系统解包工具，失败由调用方清理临时目录。 */
async function extractArchive(
  archivePath: string,
  format: ArchiveFormat,
  destinationDir: string,
): Promise<void> {
  if (format === 'tar.gz') {
    // macOS/Windows 都内置 tar，可直接处理 gzip tarball。
    await execFileAsync('tar', ['-xzf', archivePath, '-C', destinationDir])
    return
  }

  if (process.platform === 'win32') {
    // Windows 无 ditto，使用 PowerShell 原生解压 zip。
    await execFileAsync('powershell', [
      '-NoProfile',
      '-ExecutionPolicy',
      'Bypass',
      '-Command',
      `Expand-Archive -LiteralPath ${quotePowerShell(archivePath)} -DestinationPath ${quotePowerShell(destinationDir)} -Force`,
    ])
    return
  }

  await execFileAsync('ditto', ['-x', '-k', archivePath, destinationDir])
}

/**
 * 返回已解压缓存目录；缓存缺失或失效时同步完成一次安全解包。
 *
 * 调用方应把 `extractedRootDir` 视为只读：缓存可能被其他任务同时复用，
 * 插件需要修改内容时先复制到自己的安装目录。
 */
export async function prepareExtractedArchive(options: {
  archivePath: string
  cacheDir: string
  format: ArchiveFormat
}): Promise<PreparedExtractedArchive> {
  const cacheKey = buildExtractionKey(options.archivePath, options.format)
  const extractionDir = join(options.cacheDir, cacheKey)
  const inFlightKey = `${options.cacheDir}:${cacheKey}`
  const cached = await isCacheUsable(extractionDir, options.archivePath, options.format)
  if (cached) {
    return cached
  }

  const pending = inFlightExtractions.get(inFlightKey)
  if (pending) {
    return pending
  }

  const nextPromise = (async () => {
    await mkdir(options.cacheDir, { recursive: true })
    const tempExtractionDir = join(
      options.cacheDir,
      `.tmp-${cacheKey}-${process.pid}-${Date.now().toString(36)}`,
    )

    try {
      // 先写临时目录，最后整体替换正式缓存目录，避免中断后留下半成品缓存。
      await rm(tempExtractionDir, { recursive: true, force: true })
      await mkdir(tempExtractionDir, { recursive: true })
      await extractArchive(options.archivePath, options.format, tempExtractionDir)
      const singleRootName = await detectSingleRootName(tempExtractionDir)
      const archiveStat = await stat(options.archivePath)
      const manifest: ExtractionManifest = {
        archivePath: options.archivePath,
        format: options.format,
        mtimeMs: archiveStat.mtimeMs,
        size: archiveStat.size,
        singleRootName,
      }

      await writeFile(join(tempExtractionDir, MANIFEST_FILE), JSON.stringify(manifest, null, 2))
      await rm(extractionDir, { recursive: true, force: true })
      await rename(tempExtractionDir, extractionDir)

      return {
        cacheHit: false,
        extractionDir,
        extractedRootDir: singleRootName ? join(extractionDir, singleRootName) : undefined,
      }
    } catch (error) {
      await rm(tempExtractionDir, { recursive: true, force: true }).catch(() => undefined)
      throw error
    }
  })()

  inFlightExtractions.set(inFlightKey, nextPromise)
  try {
    return await nextPromise
  } finally {
    inFlightExtractions.delete(inFlightKey)
  }
}
