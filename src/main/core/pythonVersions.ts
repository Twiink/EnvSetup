/**
 * 拉取并规范化可安装的 Python 版本列表。
 */

const PYTHON_EOL_API_URL = 'https://endoflife.date/api/python.json'

/** Python 官方版本接口不可用时的内置版本快照。 */
export const DEFAULT_PYTHON_VERSIONS = ['3.13.4', '3.12.10'] as const

/** endoflife.date Python 响应中的单个维护周期记录。 */
type EndOfLifeEntry = {
  cycle?: unknown
  latest?: unknown
  eol?: unknown
  releaseDate?: unknown
}

const FETCH_TIMEOUT_MS = 8000

/** 兼容布尔值和 ISO 日期两种 EOL 表示，判断该版本周期是否仍受维护。 */
function isActiveRelease(entry: EndOfLifeEntry): boolean {
  if (typeof entry.eol === 'boolean') return !entry.eol
  if (typeof entry.eol === 'string') {
    const eolDate = new Date(entry.eol)
    return eolDate > new Date()
  }
  return false
}

/** 判断字符串是否为严格的三段式 `x.y.z`。 */
function isSemver(value: string): boolean {
  return /^\d+\.\d+\.\d+$/.test(value)
}

/** 对已确认格式的版本号做降序比较，供列表排序使用。 */
function compareSemverDescending(left: string, right: string): number {
  const [leftMajor, leftMinor, leftPatch] = left.split('.').map(Number)
  const [rightMajor, rightMinor, rightPatch] = right.split('.').map(Number)

  if (leftMajor !== rightMajor) return rightMajor - leftMajor
  if (leftMinor !== rightMinor) return rightMinor - leftMinor
  return rightPatch - leftPatch
}

/** 从 endoflife.date 数据中筛选仍在维护且有稳定语义版本的 Python 版本。 */
export function normalizePythonVersions(input: unknown): string[] {
  if (!Array.isArray(input)) return []

  const versions: string[] = []

  for (const entry of input as EndOfLifeEntry[]) {
    // endoflife.date 的 eol 字段可能是布尔值或日期字符串，两种都要支持。
    if (!isActiveRelease(entry)) continue

    const latest = typeof entry.latest === 'string' ? entry.latest : ''
    if (isSemver(latest)) {
      versions.push(latest)
    }
  }

  return versions.sort(compareSemverDescending)
}

/** 请求并规范化 Python 维护版本；接口失败或空结果会抛错。 */
export async function fetchOfficialPythonVersions(
  fetchImpl: typeof fetch = fetch,
): Promise<string[]> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS)

  let response: Response
  try {
    response = await fetchImpl(PYTHON_EOL_API_URL, { signal: controller.signal })
  } finally {
    clearTimeout(timer)
  }

  if (!response.ok) {
    throw new Error(`Failed to load Python versions from ${PYTHON_EOL_API_URL}`)
  }

  const payload = (await response.json()) as unknown
  const versions = normalizePythonVersions(payload)

  if (versions.length === 0) {
    throw new Error('No active Python versions were returned.')
  }

  return versions
}

/**
 * 合并远程版本与内置快照，并通过 HEAD 验证每个版本是否提供对应的官方产物。
 *
 * 部分安全维护版本只有源码包，不能用于本应用的一键直装；过滤后若没有
 * 可用版本，仍回退到内置快照，避免版本源异常导致首屏为空。
 */
export async function listPythonVersions(fetchImpl: typeof fetch = fetch): Promise<string[]> {
  try {
    const versions = [
      ...new Set([...(await fetchOfficialPythonVersions(fetchImpl)), ...DEFAULT_PYTHON_VERSIONS]),
    ]
    // Linux 从官方源码编译，Windows/macOS 则需要完整的原生安装器。
    const available = await Promise.all(
      versions.map(async (version) => {
        const suffix = process.platform === 'win32' ? 'amd64.exe' : 'macos11.pkg'
        const fileName =
          process.platform === 'linux' ? `Python-${version}.tgz` : `python-${version}-${suffix}`
        try {
          const response = await fetchImpl(
            `https://www.python.org/ftp/python/${version}/${fileName}`,
            { method: 'HEAD', signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) },
          )
          return response.ok ? version : undefined
        } catch {
          return undefined
        }
      }),
    )
    const result = available.filter((version): version is string => Boolean(version))
    return result.length ? result.sort(compareSemverDescending) : [...DEFAULT_PYTHON_VERSIONS]
  } catch {
    return [...DEFAULT_PYTHON_VERSIONS]
  }
}
