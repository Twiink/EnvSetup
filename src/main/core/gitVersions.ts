import { currentAppPlatform } from './contracts'
/**
 * 拉取并规范化当前平台可安装的 Git 版本列表。
 */

const GIT_FOR_WINDOWS_RELEASES_URL =
  'https://api.github.com/repos/git-for-windows/git/releases?per_page=10'

/** Git for Windows 官方 Releases 不可用时的内置稳定版本。 */
export const DEFAULT_GIT_WINDOWS_VERSIONS = ['2.51.1', '2.50.1'] as const
/** macOS 直装依赖历史归档，仅暴露已验证且与归档文件名匹配的版本。 */
export const DEFAULT_GIT_MACOS_VERSIONS = ['2.33.0', '2.32.0'] as const
export const DEFAULT_GIT_LINUX_VERSIONS = ['2.51.1', '2.50.1'] as const

/** GitHub Releases 响应中本模块实际读取的字段。 */
type GitReleasePayload = {
  draft?: unknown
  prerelease?: unknown
  tag_name?: unknown
}

/** 应用支持获取 Git 版本的平台。 */
type GitPlatform = 'darwin' | 'win32' | 'linux'

/** 获取当前宿主对应的应用平台。 */
function currentPlatform(): GitPlatform {
  return currentAppPlatform()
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
 * 将 Git for Windows 的 tag 规范化为纯 `x.y.z`。
 *
 * tag 可能带 `v` 前缀和 `.windows.N` 构建后缀；无法识别时返回 undefined。
 */
export function normalizeGitVersion(input: unknown): string | undefined {
  if (typeof input !== 'string') {
    return undefined
  }

  const normalized = input.startsWith('v') ? input.slice(1) : input
  const match = normalized.match(/^(\d+\.\d+\.\d+)(?:\.windows\.\d+)?$/)
  return match?.[1] && isSemver(match[1]) ? match[1] : undefined
}

/**
 * 将 GitHub Releases 响应整理为去重、降序的稳定版本号。
 *
 * Git for Windows 的 tag 同时包含 `v` 前缀和 `.windows.N` 构建后缀，
 * 这些都属于分发细节，不能出现在版本选择列表中。草稿和预发布版本也会被过滤。
 */
export function normalizeGitVersions(input: unknown): string[] {
  if (!Array.isArray(input)) {
    return []
  }

  return [
    ...new Set(
      input
        .filter(
          (entry): entry is GitReleasePayload =>
            typeof entry === 'object' &&
            entry !== null &&
            entry.draft !== true &&
            entry.prerelease !== true,
        )
        .map((entry) => normalizeGitVersion(entry.tag_name))
        .filter((version): version is string => typeof version === 'string'),
    ),
  ].sort(compareSemverDescending)
}

/** 请求 Git for Windows 官方 Releases 并返回最近两个稳定版本。 */
export async function fetchOfficialGitVersions(fetchImpl: typeof fetch = fetch): Promise<string[]> {
  const response = await fetchImpl(GIT_FOR_WINDOWS_RELEASES_URL)

  if (!response.ok) {
    throw new Error(`Failed to load Git releases from ${GIT_FOR_WINDOWS_RELEASES_URL}`)
  }

  const payload = (await response.json()) as unknown
  const versions = normalizeGitVersions(payload)

  if (versions.length === 0) {
    throw new Error('No official Git versions were returned.')
  }

  // 只暴露最近两个稳定版本，减少不受支持的旧版本组合进入安装流程。
  return versions.slice(0, 2)
}

/**
 * 返回当前平台推荐展示的 Git 版本。
 *
 * macOS 直装依赖 git-osx-installer 的历史归档，不能直接套用 Windows 的
 * GitHub 版本列表；因此 macOS 固定返回已验证版本，Windows 才动态请求官方发布。
 */
export async function listGitVersions(
  platform: GitPlatform = currentPlatform(),
  fetchImpl: typeof fetch = fetch,
): Promise<string[]> {
  if (platform === 'linux') return [...DEFAULT_GIT_LINUX_VERSIONS]
  if (platform === 'darwin') {
    // macOS 直装仍依赖 git-osx-installer 的官方历史包，这里只暴露经过验证的两个稳定版本。
    return [...DEFAULT_GIT_MACOS_VERSIONS]
  }

  try {
    return await fetchOfficialGitVersions(fetchImpl)
  } catch {
    return [...DEFAULT_GIT_WINDOWS_VERSIONS]
  }
}
