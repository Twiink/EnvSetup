/**
 * 拉取并规范化可安装的 Node.js 版本列表。
 */

const NODE_DIST_INDEX_URL = 'https://nodejs.org/dist/index.json'

/** 官方索引不可用时的内置 LTS 快照；仅用于展示选择，不替代下载校验。 */
export const DEFAULT_NODE_LTS_VERSIONS = ['24.13.1', '22.22.1', '20.20.1'] as const

/** Node 官方 `dist/index.json` 中本模块依赖的字段。 */
type NodeDistIndexEntry = {
  version?: unknown
  lts?: unknown
}

/** 判断字符串是否为严格的三段式 `x.y.z`。 */
function isSemver(value: string): boolean {
  return /^\d+\.\d+\.\d+$/.test(value)
}

/** 对已确认格式的版本号做降序比较，供列表排序使用。 */
function compareSemverDescending(left: string, right: string): number {
  const [leftMajor, leftMinor, leftPatch] = left.split('.').map(Number)
  const [rightMajor, rightMinor, rightPatch] = right.split('.').map(Number)

  if (leftMajor !== rightMajor) {
    return rightMajor - leftMajor
  }

  if (leftMinor !== rightMinor) {
    return rightMinor - leftMinor
  }

  return rightPatch - leftPatch
}

/**
 * 从 Node 官方发布索引中提取 LTS 版本。
 *
 * 输入是不可信 JSON：逐项检查 `version`/`lts`，统一去掉 `v` 前缀，并只保留
 * 每个主版本的最新补丁。结果按语义版本降序，便于界面默认选中最新的 LTS。
 */
export function normalizeNodeLtsVersions(input: unknown): string[] {
  if (!Array.isArray(input)) {
    return []
  }

  const latestPerMajor = new Map<number, string>()

  for (const entry of input as NodeDistIndexEntry[]) {
    const rawVersion = typeof entry.version === 'string' ? entry.version : ''
    const version = rawVersion.startsWith('v') ? rawVersion.slice(1) : rawVersion

    if (!isSemver(version) || !entry.lts) {
      continue
    }

    const major = Number(version.split('.')[0])
    const existingVersion = latestPerMajor.get(major)

    // 每个主版本只保留最新补丁，界面不需要同时展示同系列的多个补丁版本。
    if (!existingVersion || compareSemverDescending(existingVersion, version) > 0) {
      latestPerMajor.set(major, version)
    }
  }

  return [...latestPerMajor.values()].sort(compareSemverDescending)
}

const FETCH_TIMEOUT_MS = 8000

/** 请求 Node 官方索引并返回至少一个 LTS 版本；超时或空结果都会抛错。 */
export async function fetchOfficialNodeLtsVersions(
  fetchImpl: typeof fetch = fetch,
): Promise<string[]> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS)

  let response: Response
  try {
    response = await fetchImpl(NODE_DIST_INDEX_URL, { signal: controller.signal })
  } finally {
    clearTimeout(timer)
  }

  if (!response.ok) {
    throw new Error(`Failed to load Node.js releases from ${NODE_DIST_INDEX_URL}`)
  }

  const payload = (await response.json()) as unknown
  const versions = normalizeNodeLtsVersions(payload)

  if (versions.length === 0) {
    throw new Error('No official Node.js LTS versions were returned.')
  }

  return versions
}

/** 优先使用官方 LTS 列表，失败时回退到内置快照，保证首屏仍可选择版本。 */
export async function listNodeLtsVersions(fetchImpl: typeof fetch = fetch): Promise<string[]> {
  try {
    return await fetchOfficialNodeLtsVersions(fetchImpl)
  } catch {
    // 官方索引不可达时使用内置 LTS 快照，安装阶段仍会重新校验下载完整性。
    return [...DEFAULT_NODE_LTS_VERSIONS]
  }
}
