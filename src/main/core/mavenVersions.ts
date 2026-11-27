/**
 * 拉取并规范化可安装的 Maven 版本列表。
 */

const MAVEN_RELEASES_URL = 'https://api.github.com/repos/apache/maven/releases?per_page=5'

/** GitHub Releases 不可用时的内置 Maven 版本快照。 */
export const DEFAULT_MAVEN_VERSIONS = ['3.9.11', '3.9.10'] as const

/** Apache Maven GitHub Releases 响应中本模块依赖的字段。 */
type MavenReleaseEntry = {
  draft?: unknown
  prerelease?: unknown
  tag_name?: unknown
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

/** 去掉可选的 `maven-` tag 前缀，并只接受纯语义版本号。 */
export function normalizeMavenVersion(input: unknown): string | undefined {
  if (typeof input !== 'string') {
    return undefined
  }

  const normalized = input.replace(/^maven-/, '').trim()
  return isSemver(normalized) ? normalized : undefined
}

/** 过滤草稿/预发布并规范化 Apache Maven 的 GitHub Releases 响应。 */
export function normalizeMavenVersions(input: unknown): string[] {
  // Apache 的 release tag 可能带 `maven-` 前缀；过滤草稿/预发布后统一成纯版本号。
  if (!Array.isArray(input)) {
    return []
  }

  return [
    ...new Set(
      input
        .filter(
          (entry): entry is MavenReleaseEntry =>
            typeof entry === 'object' &&
            entry !== null &&
            entry.draft !== true &&
            entry.prerelease !== true,
        )
        .map((entry) => normalizeMavenVersion(entry.tag_name))
        .filter((version): version is string => typeof version === 'string'),
    ),
  ].sort(compareSemverDescending)
}

/** 请求 Maven 官方 GitHub Releases；空结果或非 2xx 会抛错。 */
export async function fetchOfficialMavenVersions(
  fetchImpl: typeof fetch = fetch,
): Promise<string[]> {
  const response = await fetchImpl(MAVEN_RELEASES_URL)

  if (!response.ok) {
    throw new Error(`Failed to load Maven releases from ${MAVEN_RELEASES_URL}`)
  }

  const payload = (await response.json()) as unknown
  const versions = normalizeMavenVersions(payload)

  if (versions.length === 0) {
    throw new Error('No official Maven versions were returned.')
  }

  return versions
}

/** 优先读取官方 Releases，网络/限流失败时回退到内置 Maven 版本。 */
export async function listMavenVersions(fetchImpl: typeof fetch = fetch): Promise<string[]> {
  try {
    return await fetchOfficialMavenVersions(fetchImpl)
  } catch {
    // 版本源属于增强信息，离线或限流时回退到构建时验证过的版本，不阻断启动。
    return [...DEFAULT_MAVEN_VERSIONS]
  }
}
