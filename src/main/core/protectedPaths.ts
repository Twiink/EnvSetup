/**
 * 删除操作的最后一道路径安全边界。
 *
 * 清理环境、删除工具目录和服务回滚都可能在提权模式下执行 `rm -rf`。
 * 本模块不判断“路径是否属于 EnvSetup”，而是判断“路径是否绝对、非受保护”；
 * 任何用户主目录、系统目录、包管理器根目录、盘符根或共享根都会被拒绝。
 *
 * 受保护列表采用“精确路径 + 子树前缀”组合：例如允许删除
 * `/Library/Java/JavaVirtualMachines/temurin-21.jdk`，但拒绝整个
 * `/Library/Java/JavaVirtualMachines`。所有比较在 macOS/Windows 上忽略大小写。
 */

import { realpathSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { posix, win32 } from 'node:path'

/** 统一描述 POSIX/Windows path API；Windows 实现通过兼容转换传入。 */
type PathApi = typeof posix

// 这些目录及其所有子路径都不允许删除；/usr/local 下的子路径另行判断。
const POSIX_PROTECTED_PREFIXES = [
  '/bin',
  '/sbin',
  '/usr',
  '/etc',
  '/private',
  '/System',
  '/var',
  '/dev',
  '/proc',
  '/sys',
  '/boot',
  '/run',
  '/lib',
  '/lib32',
  '/lib64',
  '/libx32',
  '/snap',
  '/cores',
]
const POSIX_PREFIX_EXCEPTIONS = ['/usr/local']
const POSIX_TEMP_ROOTS = ['/tmp', '/private/tmp', '/var/tmp', '/private/var/tmp']
// TMPDIR 可以被任意设置，只有位于这些目录下的值才被当作临时目录。
const POSIX_TEMP_BASES = [...POSIX_TEMP_ROOTS, '/var/folders', '/private/var/folders']
const PACKAGE_MANAGER_SUBDIRS = [
  'bin',
  'sbin',
  'lib',
  'opt',
  'Cellar',
  'Caskroom',
  'Homebrew',
  'Library',
  'Frameworks',
  'share',
  'include',
  'etc',
  'var',
]
// 这些目录本身不允许删除，但其中的具体安装目录可以删除。
const POSIX_PROTECTED_EXACT = [
  '/usr/local',
  ...PACKAGE_MANAGER_SUBDIRS.map((dir) => `/usr/local/${dir}`),
  '/opt/homebrew',
  ...PACKAGE_MANAGER_SUBDIRS.map((dir) => `/opt/homebrew/${dir}`),
  '/opt/local',
  '/opt/local/bin',
  '/opt/local/sbin',
  '/opt/local/lib',
  '/Library',
  '/Library/Java',
  '/Library/Java/JavaVirtualMachines',
  '/Library/Frameworks',
  '/Library/Frameworks/Python.framework',
  '/Library/Application Support',
  '/Applications',
  '/Users/Shared',
]
// 这些目录的直接子目录是用户主目录或挂载卷。
const POSIX_HOME_CONTAINERS = ['users', 'home', 'volumes']
const HOME_PROTECTED_EXACT = [
  'bin',
  '.local',
  '.local/bin',
  '.local/share',
  '.config',
  '.cache',
  'Library',
  'Library/Application Support',
  'Library/Caches',
  'Library/Java',
  'Library/Java/JavaVirtualMachines',
  'Applications',
  'Desktop',
  'Documents',
  'Downloads',
  'Pictures',
  'Music',
  'Movies',
  'Videos',
  'Public',
  'AppData',
  'AppData/Local',
  'AppData/Local/Programs',
  'AppData/Local/Temp',
  'AppData/Roaming',
  'scoop',
  'scoop/apps',
  'scoop/shims',
  'scoop/persist',
  'scoop/buckets',
  'scoop/cache',
  '.envsetup-data',
  '.envsetup-data/toolchain',
]
const HOME_PROTECTED_PREFIXES = [
  '.ssh',
  '.gnupg',
  'Library/Keychains',
  'AppData/Local/Microsoft/WindowsApps',
]
const SCOOP_PROTECTED_SUBDIRS = ['', 'apps', 'shims', 'persist', 'buckets', 'cache']

/** 在非 Windows 主机上也能识别 Windows 绝对路径，供跨平台测试与导入数据校验。 */
function isWindowsStylePath(targetPath: string): boolean {
  return /^[A-Za-z]:(?:[\\/]|$)/.test(targetPath) || /^\\\\/.test(targetPath)
}

/** 统一大小写后再做路径比较；macOS 和 Windows 默认文件系统不区分大小写。 */
function comparable(value: string, caseInsensitive: boolean): string {
  return caseInsensitive ? value.toLowerCase() : value
}

/** 判断两个路径是否指向同一位置（不依赖字符串前缀）。 */
function isSamePath(api: PathApi, left: string, right: string, caseInsensitive: boolean): boolean {
  return (
    comparable(api.resolve(left), caseInsensitive) ===
    comparable(api.resolve(right), caseInsensitive)
  )
}

/**
 * 判断 target 是否位于 base 子树内。
 *
 * `strict=true` 时排除 base 自身；通过 `path.relative` 判断而不是字符串
 * `startsWith`，可避免 `/usr/local2` 被误认为 `/usr/local` 的子目录。
 */
function isWithin(
  api: PathApi,
  target: string,
  base: string,
  caseInsensitive: boolean,
  strict = false,
): boolean {
  const relativePath = api.relative(
    comparable(api.resolve(base), caseInsensitive),
    comparable(api.resolve(target), caseInsensitive),
  )

  if (relativePath === '') {
    return !strict
  }

  return (
    relativePath !== '..' &&
    !relativePath.startsWith(`..${api.sep}`) &&
    !api.isAbsolute(relativePath)
  )
}

/** 解析符号链接；路径不存在时返回 undefined，让调用方保留原始路径继续判断。 */
function safeRealpath(targetPath: string): string | undefined {
  try {
    return realpathSync(targetPath)
  } catch {
    return undefined
  }
}

/**
 * 收集可信的系统临时目录。
 *
 * TMPDIR 可能被进程环境伪造，只有位于已知临时根下的值才加入白名单；
 * 同时纳入 realpath，兼容 macOS 的 `/private/tmp` 别名。
 */
function listPosixTempRoots(caseInsensitive: boolean): string[] {
  const systemTemp = tmpdir()
  const trustedTemp = [systemTemp, safeRealpath(systemTemp)].filter(
    (value): value is string =>
      typeof value === 'string' &&
      POSIX_TEMP_BASES.some((base) => isWithin(posix, value, base, caseInsensitive, true)),
  )
  return [...new Set([...POSIX_TEMP_ROOTS, ...trustedTemp])]
}

/**
 * 保护用户主目录本身、其上级容器以及常用个人目录。
 *
 * 只对“精确的主目录子项”或敏感前缀（.ssh、Keychains 等）做保护，
 * 允许清理 EnvSetup 创建的具体工具版本目录。
 */
function isProtectedHomePath(
  api: PathApi,
  target: string,
  home: string | undefined,
  caseInsensitive: boolean,
): boolean {
  if (!home || !api.isAbsolute(home)) {
    return false
  }

  // 主目录本身和它的所有上级目录都不能删；此判断对 target=/Users 也成立。
  if (isWithin(api, home, target, caseInsensitive)) {
    return true
  }

  if (
    HOME_PROTECTED_EXACT.some((relativePath) =>
      isSamePath(api, target, api.join(home, relativePath), caseInsensitive),
    )
  ) {
    return true
  }

  return HOME_PROTECTED_PREFIXES.some((relativePath) =>
    isWithin(api, target, api.join(home, relativePath), caseInsensitive),
  )
}

/** macOS/Linux 风格的路径保护判断。 */
function isProtectedPosixPath(targetPath: string): boolean {
  const api = posix
  const caseInsensitive = process.platform === 'darwin'
  const target = api.resolve(targetPath)
  const segments = target.split('/').filter(Boolean)

  // `/`、`/Users`、`/home`、`/Volumes` 等容器本身不可删除。
  if (segments.length <= 1) {
    return true
  }

  if (segments.length === 2 && POSIX_HOME_CONTAINERS.includes(segments[0].toLowerCase())) {
    return true
  }

  const tempRoots = listPosixTempRoots(caseInsensitive)
  if (tempRoots.some((root) => isSamePath(api, target, root, caseInsensitive))) {
    return true
  }

  const insideTemp = tempRoots.some((root) => isWithin(api, target, root, caseInsensitive, true))
  if (!insideTemp) {
    // 临时目录下的内容可清理；其外的系统前缀默认全部保护，只对 Homebrew 放行。
    const underProtectedPrefix = POSIX_PROTECTED_PREFIXES.some((prefix) =>
      isWithin(api, target, prefix, caseInsensitive),
    )
    const underException = POSIX_PREFIX_EXCEPTIONS.some((prefix) =>
      isWithin(api, target, prefix, caseInsensitive, true),
    )
    if (underProtectedPrefix && !underException) {
      return true
    }
  }

  if (
    POSIX_PROTECTED_EXACT.some((protectedPath) =>
      isSamePath(api, target, protectedPath, caseInsensitive),
    )
  ) {
    return true
  }

  return isProtectedHomePath(api, target, homedir(), caseInsensitive)
}

/**
 * 从环境变量推导 Windows 受保护目录。
 *
 * ProgramFiles、APPDATA 等可能被重定向到其他盘，因此不能硬编码 `C:\`；
 * 缺少关键变量时使用系统默认路径兜底。
 */
function listWindowsProtectedPaths(): { prefixes: string[]; exact: string[]; profile?: string } {
  const env = process.env
  const systemDrive = env.SystemDrive ?? 'C:'
  const profile = env.USERPROFILE ?? (process.platform === 'win32' ? homedir() : undefined)
  const localAppData =
    env.LOCALAPPDATA ?? (profile ? win32.join(profile, 'AppData', 'Local') : undefined)
  const programData = env.ProgramData ?? env.ALLUSERSPROFILE ?? `${systemDrive}\\ProgramData`
  const scoopRoots = [env.SCOOP, env.SCOOP_GLOBAL, win32.join(programData, 'scoop')].filter(
    (value): value is string => typeof value === 'string' && value.length > 0,
  )

  const prefixes = [
    env.SystemRoot ?? env.windir ?? `${systemDrive}\\Windows`,
    `${systemDrive}\\$Recycle.Bin`,
    `${systemDrive}\\System Volume Information`,
    `${systemDrive}\\Recovery`,
    `${systemDrive}\\PerfLogs`,
    `${systemDrive}\\Config.Msi`,
    localAppData ? win32.join(localAppData, 'Microsoft', 'WindowsApps') : undefined,
  ]
  const exact = [
    env.ProgramFiles ?? `${systemDrive}\\Program Files`,
    env['ProgramFiles(x86)'] ?? `${systemDrive}\\Program Files (x86)`,
    env.ProgramW6432,
    env.CommonProgramFiles,
    env['CommonProgramFiles(x86)'],
    programData,
    win32.join(programData, 'chocolatey'),
    win32.join(programData, 'chocolatey', 'bin'),
    win32.join(programData, 'chocolatey', 'lib'),
    env.PUBLIC,
    `${systemDrive}\\Users`,
    env.APPDATA,
    localAppData,
    localAppData ? win32.join(localAppData, 'Programs') : undefined,
    env.TEMP,
    env.TMP,
    ...scoopRoots.flatMap((root) => SCOOP_PROTECTED_SUBDIRS.map((dir) => win32.join(root, dir))),
  ]

  return {
    prefixes: prefixes.filter((value): value is string => Boolean(value)),
    exact: exact.filter((value): value is string => Boolean(value)),
    profile,
  }
}

/** Windows 路径保护判断；盘符根与 UNC 共享根没有可删除的父目录。 */
function isProtectedWindowsPath(targetPath: string): boolean {
  const api = win32 as unknown as PathApi
  const target = win32.resolve(targetPath)
  const root = win32.parse(target).root
  const segments = target.slice(root.length).split(/[\\/]/).filter(Boolean)

  // 盘符根目录和 UNC 共享根目录。
  if (segments.length === 0) {
    return true
  }

  if (segments.length === 2 && segments[0].toLowerCase() === 'users') {
    return true
  }

  const { prefixes, exact, profile } = listWindowsProtectedPaths()
  if (prefixes.some((prefix) => isWithin(api, target, prefix, true))) {
    return true
  }

  if (exact.some((protectedPath) => isSamePath(api, target, protectedPath, true))) {
    return true
  }

  return isProtectedHomePath(api, target, profile, true)
}

/** 按“路径风格”选择 POSIX 或 Windows 的绝对路径判断，而不是只看宿主平台。 */
export function isAbsolutePlatformPath(targetPath: string): boolean {
  return process.platform === 'win32' || isWindowsStylePath(targetPath)
    ? win32.isAbsolute(targetPath)
    : posix.isAbsolute(targetPath)
}

/** 系统目录、用户主目录及其上级目录、包管理器根目录都视为受保护路径。 */
export function isProtectedSystemPath(targetPath: string): boolean {
  return process.platform === 'win32' || isWindowsStylePath(targetPath)
    ? isProtectedWindowsPath(targetPath)
    : isProtectedPosixPath(targetPath)
}

/**
 * 判断路径能否作为清理/回滚的删除目标。
 *
 * 相对路径的含义随启动目录变化，始终拒绝；空字符串与空白字符串同样拒绝。
 * 通过此检查不代表路径一定属于 EnvSetup，调用方仍需使用检测器提供的 cleanupPath。
 */
export function isCleanupAllowedPath(targetPath: string): boolean {
  return (
    typeof targetPath === 'string' &&
    targetPath.trim().length > 0 &&
    isAbsolutePlatformPath(targetPath) &&
    !isProtectedSystemPath(targetPath)
  )
}
