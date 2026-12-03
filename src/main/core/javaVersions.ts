/**
 * 拉取并规范化可安装的 Java 与 LTS 版本列表。
 */

import { currentAppPlatform, type AppPlatform } from './contracts'

const ADOPTIUM_RELEASES_URL = 'https://api.adoptium.net/v3/info/available_releases'
const ADOPTIUM_LATEST_ASSETS_URL = 'https://api.adoptium.net/v3/assets/latest'

/** Adoptium API 不可用时的内置 LTS 快照，仅供版本选择展示。 */
export const DEFAULT_JAVA_LTS_VERSIONS = ['21.0.6+7', '17.0.14+7'] as const

/** Adoptium `available_releases` 响应中用于筛选 LTS 主版本的字段。 */
type AdoptiumAvailableReleases = {
  available_lts_releases?: unknown
}

/** Adoptium 最新资产响应中用于提取展示版本号的字段。 */
type AdoptiumAssetEntry = {
  release_name?: unknown
}

const FETCH_TIMEOUT_MS = 8000

export function resolveTemurinTarget(platform: AppPlatform) {
  return {
    os: platform === 'win32' ? 'windows' : platform === 'darwin' ? 'mac' : 'linux',
    architecture: platform === 'win32' || process.arch === 'x64' ? 'x64' : 'aarch64',
  }
}

/**
 * 查询单个 Java 主版本线的最新 Temurin 资产版本。
 *
 * 请求有独立超时；响应无效或没有资产时返回 undefined，由上层决定跳过。
 */
async function fetchLatestVersionForFeature(
  featureVersion: number,
  fetchImpl: typeof fetch,
): Promise<string | undefined> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS)

  try {
    const query = new URLSearchParams({
      ...resolveTemurinTarget(currentAppPlatform()),
      image_type: 'jdk',
      vendor: 'eclipse',
    })
    const response = await fetchImpl(
      `${ADOPTIUM_LATEST_ASSETS_URL}/${featureVersion}/hotspot?${query}`,
      { signal: controller.signal },
    )
    if (!response.ok) return undefined

    const assets = (await response.json()) as AdoptiumAssetEntry[]
    if (!Array.isArray(assets)) return undefined

    // Adoptium 的 semver 会把第四段补丁号编码进构建号。下载接口要求实际发布标签。
    for (const asset of assets) {
      if (typeof asset?.release_name !== 'string') continue
      const version = asset.release_name.match(/^jdk-(\d+(?:\.\d+)*\+\d+)$/)?.[1]
      if (version) return version
    }
    return undefined
  } finally {
    clearTimeout(timer)
  }
}

/**
 * 拉取 Adoptium 官方 LTS 主版本，再逐条查询该版本线的最新 Temurin 资产。
 *
 * 超时通过 AbortController 控制；单个版本线没有资产时跳过，全部失败才抛错。
 */
export async function fetchOfficialJavaLtsVersions(
  fetchImpl: typeof fetch = fetch,
): Promise<string[]> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS)

  let response: Response
  try {
    response = await fetchImpl(ADOPTIUM_RELEASES_URL, { signal: controller.signal })
  } finally {
    clearTimeout(timer)
  }

  if (!response.ok) {
    throw new Error(`Failed to load Adoptium releases from ${ADOPTIUM_RELEASES_URL}`)
  }

  const payload = (await response.json()) as AdoptiumAvailableReleases
  const ltsReleases = payload.available_lts_releases

  if (!Array.isArray(ltsReleases) || ltsReleases.length === 0) {
    throw new Error('No Adoptium LTS releases were returned.')
  }

  // 只保留较新的 LTS 主版本（>= 11）；旧版本在现代构建工具中已不具实用价值。
  const featureVersions = ltsReleases
    .filter((v): v is number => typeof v === 'number' && v >= 11)
    .sort((a, b) => b - a)

  const versions: string[] = []
  for (const featureVersion of featureVersions) {
    // available_releases 只给主版本号，需要再查各版本线的最新资产才能得到完整
    // Temurin 版本（例如 21.0.6+7）。串行请求数量很小，换取更简单的限流行为。
    const latest = await fetchLatestVersionForFeature(featureVersion, fetchImpl)
    if (latest) {
      versions.push(latest)
    }
  }

  if (versions.length === 0) {
    throw new Error('No Adoptium LTS versions resolved.')
  }

  return versions
}

/** 按 Java 主版本降序整理版本字符串，并过滤空值。 */
export function normalizeJavaLtsVersions(versions: string[]): string[] {
  // 按 Java 主版本降序，不按完整语义版本排序；同一主版本内由 API 保证顺序。
  return versions
    .filter((v) => typeof v === 'string' && v.length > 0)
    .sort((a, b) => {
      const aMajor = Number(a.split('.')[0])
      const bMajor = Number(b.split('.')[0])
      return bMajor - aMajor
    })
}

/** 优先读取 Adoptium 实时版本，网络失败时回退到内置 LTS 快照。 */
export async function listJavaLtsVersions(fetchImpl: typeof fetch = fetch): Promise<string[]> {
  try {
    return await fetchOfficialJavaLtsVersions(fetchImpl)
  } catch {
    return [...DEFAULT_JAVA_LTS_VERSIONS]
  }
}
