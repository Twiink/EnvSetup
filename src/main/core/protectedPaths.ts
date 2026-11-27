/**
 * 判断清理和回滚能否删除某个路径：拦截系统目录、用户主目录及其常用子目录。
 */

import { realpathSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { posix, win32 } from 'node:path'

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

function isWindowsStylePath(targetPath: string): boolean {
  return /^[A-Za-z]:(?:[\\/]|$)/.test(targetPath) || /^\\\\/.test(targetPath)
}

function comparable(value: string, caseInsensitive: boolean): string {
  return caseInsensitive ? value.toLowerCase() : value
}

function isSamePath(api: PathApi, left: string, right: string, caseInsensitive: boolean): boolean {
  return (
    comparable(api.resolve(left), caseInsensitive) ===
    comparable(api.resolve(right), caseInsensitive)
  )
}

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

function safeRealpath(targetPath: string): string | undefined {
  try {
    return realpathSync(targetPath)
  } catch {
    return undefined
  }
}

function listPosixTempRoots(caseInsensitive: boolean): string[] {
  const systemTemp = tmpdir()
  const trustedTemp = [systemTemp, safeRealpath(systemTemp)].filter(
    (value): value is string =>
      typeof value === 'string' &&
      POSIX_TEMP_BASES.some((base) => isWithin(posix, value, base, caseInsensitive, true)),
  )
  return [...new Set([...POSIX_TEMP_ROOTS, ...trustedTemp])]
}

function isProtectedHomePath(
  api: PathApi,
  target: string,
  home: string | undefined,
  caseInsensitive: boolean,
): boolean {
  if (!home || !api.isAbsolute(home)) {
    return false
  }

  // 主目录本身和它的所有上级目录都不能删。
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

function isProtectedPosixPath(targetPath: string): boolean {
  const api = posix
  const caseInsensitive = process.platform === 'darwin'
  const target = api.resolve(targetPath)
  const segments = target.split('/').filter(Boolean)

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

/** 只允许删除非受保护的绝对路径；相对路径的含义取决于工作目录，一律拒绝。 */
export function isCleanupAllowedPath(targetPath: string): boolean {
  return (
    typeof targetPath === 'string' &&
    targetPath.trim().length > 0 &&
    isAbsolutePlatformPath(targetPath) &&
    !isProtectedSystemPath(targetPath)
  )
}
