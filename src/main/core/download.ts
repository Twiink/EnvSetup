/**
 * 官方下载的安全边界与缓存管理。
 *
 * 安装器会执行下载到的二进制，因此插件不能直接调用 `fetch`：
 * - 每个工件按工具维护可信主机白名单；
 * - JSON 中间跳转也必须落到白名单主机；
 * - 支持 sha256 校验，缓存命中时仍会重新验证，发现脏缓存后自动删除重下；
 * - 同一工件的并发下载共享 Promise，避免写坏同一个文件；
 * - 网络抖动有限重试，最终错误保留稳定 ErrorCode 供预检/故障分析使用。
 */

import { createHash } from 'node:crypto'
import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { basename, join } from 'node:path'

import type { DownloadArtifact, ErrorCode } from './contracts'

const OFFICIAL_DOWNLOAD_HOSTS: Record<DownloadArtifact['tool'], Set<string>> = {
  node: new Set(['nodejs.org']),
  nvm: new Set(['github.com']),
  'nvm-windows': new Set(['github.com']),
  temurin: new Set(['github.com', 'api.adoptium.net']),
  sdkman: new Set(['get.sdkman.io', 'api.sdkman.io', 'github.com']),
  'sdkman-cli': new Set(['api.sdkman.io']),
  'sdkman-native': new Set(['api.sdkman.io']),
  python: new Set(['www.python.org', 'bootstrap.pypa.io']),
  miniconda: new Set(['repo.anaconda.com']),
  git: new Set(['sourceforge.net', 'git-scm.com']),
  'git-for-windows': new Set(['github.com', 'gitforwindows.org']),
  mysql: new Set(['dev.mysql.com', 'cdn.mysql.com']),
  redis: new Set(['download.redis.io', 'download.memurai.com', 'www.memurai.com']),
  maven: new Set(['archive.apache.org', 'downloads.apache.org', 'dlcdn.apache.org']),
  homebrew: new Set(['github.com', 'brew.sh', 'raw.githubusercontent.com']),
  scoop: new Set(['github.com', 'raw.githubusercontent.com', 'get.scoop.sh']),
}

const DOWNLOAD_RETRYABLE_CODES = new Set<ErrorCode>(['DOWNLOAD_FAILED'])

/** 下载层内部错误类型；`code` 用于上层区分安全拒绝与可重试网络失败。 */
type DownloadError = Error & { code: ErrorCode }

/** 下载完成后的工件定位信息；`cacheHit` 只表示是否复用已有文件。 */
export type DownloadResolvedArtifact = {
  artifact: DownloadArtifact
  localPath: string
  cacheHit: boolean
}

/** 批量下载参数；测试可注入 fetch 和重试次数。 */
export type DownloadArtifactsOptions = {
  downloads: DownloadArtifact[]
  cacheDir: string
  fetchImpl?: typeof fetch
  retryCount?: number
}

const inFlightDownloads = new Map<string, Promise<DownloadResolvedArtifact>>()
const inFlightChecksums = new Map<string, Promise<string>>()
// 以缓存文件路径为键做并发去重，避免多个插件同时下载同一个工件。

/** 构造带稳定错误码的错误，避免上层依赖错误文本做判断。 */
function makeError(code: ErrorCode, message: string): DownloadError {
  const error = new Error(message) as DownloadError
  error.code = code
  return error
}

/** 只有 archive/installer 需要下载；mirror 类型通常由脚本自行处理。 */
function getDownloadableArtifacts(downloads: DownloadArtifact[]): DownloadArtifact[] {
  return downloads.filter(
    (download) => download.kind === 'archive' || download.kind === 'installer',
  )
}

/** 同时校验工件正文和 checksum 来源，防止从可信站点跳到不可信地址。 */
function ensureOfficialHost(download: DownloadArtifact): void {
  const host = new URL(download.url).host
  ensureOfficialHostForTool(download.tool, host, download.url)

  if (download.checksumUrl) {
    const checksumHost = new URL(download.checksumUrl).host
    ensureOfficialHostForTool(download.tool, checksumHost, download.checksumUrl, 'checksum')
  }
}

/** 对单个 URL 执行工具级主机白名单校验，并生成稳定下载错误。 */
function ensureOfficialHostForTool(
  tool: DownloadArtifact['tool'],
  host: string,
  url: string,
  kind: 'download' | 'checksum' = 'download',
): void {
  const allowedHosts = OFFICIAL_DOWNLOAD_HOSTS[tool]
  if (!allowedHosts.has(host)) {
    // 使用 host 而非完整 URL 判断，避免路径中包含伪造域名；不匹配即拒绝。
    throw makeError('DOWNLOAD_HOST_UNTRUSTED', `Unofficial ${kind} host: ${url}`)
  }
}

/** 缓存键包含影响内容的全部字段，URL/checksum 变化时会落到不同文件。 */
function buildCacheKey(download: DownloadArtifact): string {
  const payload = JSON.stringify({
    kind: download.kind,
    url: download.url,
    checksumUrl: download.checksumUrl,
    checksumAlgorithm: download.checksumAlgorithm,
  })
  return createHash('sha256').update(payload).digest('hex')
}

/** checksum 文本通常很小，单独缓存可被多个工件复用。 */
function buildChecksumCacheKey(download: DownloadArtifact): string {
  const payload = JSON.stringify({
    checksumUrl: download.checksumUrl,
    checksumAlgorithm: download.checksumAlgorithm,
  })
  return createHash('sha256').update(payload).digest('hex')
}

/** 优先使用插件显式文件名（官方存档命名可能有特殊规则），否则从 URL 取 basename。 */
function inferFileName(download: DownloadArtifact): string {
  if (download.fileName) {
    return download.fileName
  }

  const urlPath = new URL(download.url).pathname
  return basename(urlPath)
}

/** 计算 checksum 文件中应匹配的文件名，优先使用插件显式指定的下载文件名。 */
function inferChecksumTargetName(download: DownloadArtifact): string {
  if (download.fileName) {
    return download.fileName
  }

  return basename(new URL(download.url).pathname)
}

/** 把下载键和原始文件名组合成缓存路径，保留扩展名便于解包器识别格式。 */
function resolveCacheFile(cacheDir: string, download: DownloadArtifact): string {
  return join(cacheDir, `${buildCacheKey(download)}-${inferFileName(download)}`)
}

/** checksum 文本单独放在子目录，同一份哈希清单可被多个工件共享。 */
function resolveChecksumCacheFile(cacheDir: string, download: DownloadArtifact): string {
  return join(cacheDir, 'checksums', `${buildChecksumCacheKey(download)}.txt`)
}

/** 判断离线预检能否直接复用缓存；有 checksum 时必须连 checksum 文本也缓存。 */
export async function isDownloadArtifactAvailableOffline(
  download: DownloadArtifact,
  cacheDir: string,
): Promise<boolean> {
  // 主工件必须存在且是普通文件；任何 stat 失败都按“离线不可用”处理。
  try {
    const cacheStat = await stat(resolveCacheFile(cacheDir, download))
    if (!cacheStat.isFile()) {
      return false
    }
  } catch {
    return false
  }

  if (!download.checksumUrl) {
    return true
  }

  // 有校验要求时，缓存中的 checksum 文本也必须同时存在，否则安装阶段仍需联网。
  try {
    const checksumStat = await stat(resolveChecksumCacheFile(cacheDir, download))
    return checksumStat.isFile()
  } catch {
    return false
  }
}

/**
 * 带有限重试的请求。
 *
 * 只有无错误码的网络异常和 `DOWNLOAD_FAILED` 会重试；主机不受信任、
 * checksum 失败等安全错误不会通过重试“碰运气”。重试耗尽后统一转成
 * `DOWNLOAD_RETRY_EXHAUSTED`，并保留原始错误文本。
 */
async function fetchWithRetry(options: {
  url: string
  fetchImpl: typeof fetch
  retryCount: number
}): Promise<Response> {
  const maxAttempts = Math.max(1, options.retryCount + 1)
  let lastError: unknown

  // 对网络抖动类错误做有限重试；命中非重试错误时立即返回。
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      const response = await options.fetchImpl(options.url)
      if (!response.ok) {
        throw makeError('DOWNLOAD_FAILED', `Download failed (${response.status}): ${options.url}`)
      }
      return response
    } catch (error) {
      lastError = error
      const code =
        typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined
      const retryable = code === undefined || DOWNLOAD_RETRYABLE_CODES.has(code as ErrorCode)
      if (!retryable || attempt >= maxAttempts) {
        break
      }
    }
  }

  if (lastError instanceof Error && 'code' in lastError && lastError.code === 'DOWNLOAD_FAILED') {
    throw makeError(
      'DOWNLOAD_RETRY_EXHAUSTED',
      `Download retries exhausted: ${options.url}. ${lastError.message}`,
    )
  }

  if (lastError instanceof Error) {
    throw makeError(
      'DOWNLOAD_RETRY_EXHAUSTED',
      `Download retries exhausted: ${options.url}. ${lastError.message}`,
    )
  }

  throw makeError('DOWNLOAD_RETRY_EXHAUSTED', `Download retries exhausted: ${options.url}`)
}

/**
 * 读取 checksum 文本：优先本地缓存，未命中时下载并落盘。
 * 同 checksum URL 的并发请求只发一次。
 */
async function loadChecksumText(options: {
  download: DownloadArtifact
  cacheDir: string
  fetchImpl: typeof fetch
  retryCount: number
}): Promise<string> {
  if (!options.download.checksumUrl) {
    return ''
  }

  const cacheFile = resolveChecksumCacheFile(options.cacheDir, options.download)

  try {
    return await readFile(cacheFile, 'utf8')
  } catch {
    // checksum 文本未命中缓存时，再走网络请求。
  }

  const inFlight = inFlightChecksums.get(cacheFile)
  if (inFlight) {
    return inFlight
  }

  const nextPromise = (async () => {
    const response = await fetchWithRetry({
      url: options.download.checksumUrl!,
      fetchImpl: options.fetchImpl,
      retryCount: options.retryCount,
    })
    const checksumText = await response.text()
    await mkdir(join(options.cacheDir, 'checksums'), { recursive: true })
    await writeFile(cacheFile, checksumText, 'utf8')
    return checksumText
  })()

  inFlightChecksums.set(cacheFile, nextPromise)
  try {
    return await nextPromise
  } finally {
    inFlightChecksums.delete(cacheFile)
  }
}

/**
 * 下载单个工件到缓存，并在返回前完成完整性校验。
 *
 * 已有缓存也要重新校验；内容无效时由外层删除后重试，避免把损坏文件交给
 * 解包器或安装器。
 */
async function downloadArtifact(options: {
  download: DownloadArtifact
  cacheDir: string
  cacheFile: string
  fetchImpl: typeof fetch
  retryCount: number
}): Promise<DownloadResolvedArtifact> {
  try {
    const cacheStat = await stat(options.cacheFile)
    if (cacheStat.isFile()) {
      // 已有缓存文件时仍重新校验 checksum，避免脏缓存被静默复用。
      await verifyChecksumIfNeeded(
        options.download,
        options.cacheFile,
        options.cacheDir,
        options.fetchImpl,
        options.retryCount,
      )
      return {
        artifact: options.download,
        localPath: options.cacheFile,
        cacheHit: true,
      }
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw error
    }
  }

  const response = await fetchDownloadPayload({
    download: options.download,
    fetchImpl: options.fetchImpl,
    retryCount: options.retryCount,
  })
  const bytes = Buffer.from(await response.arrayBuffer())
  // 下载完成后先完整写入缓存，再由统一校验函数决定是否可用；
  // 校验失败时外层会删除该文件，不会把半可信内容留给下一次安装。
  await writeFile(options.cacheFile, bytes)

  await verifyChecksumIfNeeded(
    options.download,
    options.cacheFile,
    options.cacheDir,
    options.fetchImpl,
    options.retryCount,
  )

  return {
    artifact: options.download,
    localPath: options.cacheFile,
    cacheHit: false,
  }
}

/**
 * 获取实际二进制响应。
 *
 * 部分官方下载页先返回 JSON `{ url }` 间接地址；只有 JSON Content-Type 才
 * 按间接下载处理。跳转目标必须再次通过主机白名单校验。
 */
async function fetchDownloadPayload(options: {
  download: DownloadArtifact
  fetchImpl: typeof fetch
  retryCount: number
}): Promise<Response> {
  // 第一步只请求规划器给出的 URL；内容类型不是 JSON 时它就是最终文件响应。
  const initialResponse = await fetchWithRetry({
    url: options.download.url,
    fetchImpl: options.fetchImpl,
    retryCount: options.retryCount,
  })

  const contentType = initialResponse.headers.get('content-type') ?? ''
  if (!contentType.includes('application/json')) {
    return initialResponse
  }

  // JSON 间接地址属于不可信响应，结构不合法时直接失败，不能继续猜测字段。
  const payload = await initialResponse.json().catch(() => undefined)
  if (
    typeof payload !== 'object' ||
    payload === null ||
    !('url' in payload) ||
    typeof payload.url !== 'string' ||
    payload.url.length === 0
  ) {
    throw makeError(
      'DOWNLOAD_FAILED',
      `Download indirection did not return a valid url: ${options.download.url}`,
    )
  }

  const resolvedUrl = payload.url
  ensureOfficialHostForTool(options.download.tool, new URL(resolvedUrl).host, resolvedUrl)

  // 间接地址也必须重新走官方白名单与重试逻辑，不能复用第一次请求的信任。
  return fetchWithRetry({
    url: resolvedUrl,
    fetchImpl: options.fetchImpl,
    retryCount: options.retryCount,
  })
}

/**
 * 按需校验 sha256。
 *
 * 未提供 checksum、或算法不是 sha256 时跳过；配置了 checksum 但找不到
 * 对应文件名的哈希行也视为失败，不能静默接受。
 */
async function verifyChecksumIfNeeded(
  download: DownloadArtifact,
  localPath: string,
  cacheDir: string,
  fetchImpl: typeof fetch,
  retryCount: number,
): Promise<void> {
  if (!download.checksumUrl || download.checksumAlgorithm !== 'sha256') {
    return
  }

  // checksum 清单可缓存但必须包含当前文件名；找不到对应行说明清单与下载计划不一致。
  const checksumText = await loadChecksumText({
    download,
    cacheDir,
    fetchImpl,
    retryCount,
  })
  const targetName = inferChecksumTargetName(download)
  const expectedHash = parseExpectedChecksum(checksumText, targetName)

  if (!expectedHash) {
    throw makeError(
      'DOWNLOAD_CHECKSUM_FAILED',
      `Unable to locate checksum for ${targetName} from ${download.checksumUrl}`,
    )
  }

  const fileContent = await readFile(localPath)
  // 对完整文件计算 sha256；不匹配的错误会触发外层删除缓存并重下一次。
  const actualHash = createHash('sha256').update(fileContent).digest('hex')

  if (actualHash !== expectedHash) {
    throw makeError(
      'DOWNLOAD_CHECKSUM_FAILED',
      `SHA-256 mismatch for ${targetName}: expected ${expectedHash}, got ${actualHash}`,
    )
  }
}

/** 从官方 checksum 文件中找到目标文件的哈希，兼容 `hash  file` 与 `hash *file`。 */
function parseExpectedChecksum(checksumText: string, fileName: string): string | undefined {
  const line = checksumText
    .split(/\r?\n/)
    .map((entry) => entry.trim())
    .find((entry) => entry.endsWith(` ${fileName}`) || entry.endsWith(`*${fileName}`))

  if (!line) {
    return undefined
  }

  const [hash] = line.split(/\s+/)
  return hash?.toLowerCase()
}

/** 在创建并发 Promise 前统一验证主机，避免部分工件已开始下载才发现配置错误。 */
export function validateOfficialDownloads(downloads: DownloadArtifact[]): void {
  for (const download of downloads) {
    ensureOfficialHost(download)
  }
}

/**
 * 下载一组工件并返回本地缓存路径。
 *
 * 校验失败时会删除损坏缓存并重新下载一次；如果重新下载仍失败，
 * 错误直接向上抛出，调用方负责把插件标记为失败并保留回滚依据。
 */
export async function downloadArtifacts(
  options: DownloadArtifactsOptions,
): Promise<DownloadResolvedArtifact[]> {
  const fetchImpl = options.fetchImpl ?? fetch
  const retryCount = options.retryCount ?? 2

  await mkdir(options.cacheDir, { recursive: true })

  const downloadableArtifacts = getDownloadableArtifacts(options.downloads)
  validateOfficialDownloads(downloadableArtifacts)

  return Promise.all(
    downloadableArtifacts.map(async (download) => {
      const cacheFile = resolveCacheFile(options.cacheDir, download)
      const inFlight = inFlightDownloads.get(cacheFile)
      if (inFlight) {
        return inFlight
      }

      const nextPromise = (async () => {
        try {
          return await downloadArtifact({
            download,
            cacheDir: options.cacheDir,
            cacheFile,
            fetchImpl,
            retryCount,
          })
        } catch (error) {
          if ((error as { code?: ErrorCode }).code === 'DOWNLOAD_CHECKSUM_FAILED') {
            // 校验失败通常意味着缓存文件损坏；删掉后重新执行完整下载。
            await rm(cacheFile, { force: true }).catch(() => undefined)
            return downloadArtifact({
              download,
              cacheDir: options.cacheDir,
              cacheFile,
              fetchImpl,
              retryCount,
            })
          }
          throw error
        }
      })()

      inFlightDownloads.set(cacheFile, nextPromise)
      try {
        return await nextPromise
      } finally {
        inFlightDownloads.delete(cacheFile)
      }
    }),
  )
}
