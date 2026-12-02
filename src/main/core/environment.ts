import { currentAppPlatform } from './contracts'
/**
 * 已安装开发环境的检测、清理计划生成与执行。
 *
 * 检测同时覆盖三类来源：
 * - 模板/任务正在使用的目标目录（managed_root）；
 * - 环境变量声明或管理器根目录（manager_root/runtime_home）；
 * - PATH 中实际可执行的二进制（runtime_executable）。
 *
 * 清理不能只依赖路径字符串推断，因此先由检测器给出 `cleanupPath`/`cleanupEnvKey`，
 * 再由 `buildCleanupPlan` 识别 Homebrew、Scoop、nvm、SDKMAN、pyenv、Conda、
 * Memurai 等安装方式，生成“官方卸载命令 + 可删除目录 + 环境变量 + profile 片段”
 * 的组合计划。所有删除路径再次经过 protectedPaths 安全校验。
 */

import { constants } from 'node:fs'
import { access, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { delimiter, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'

import type {
  CleanupEnvironmentResult,
  CleanupTransactionResult,
  DetectedEnvironment,
  EnvironmentTool,
  Primitive,
  ResolvedTemplate,
} from './contracts'
import {
  buildRemovePathCommand,
  executePlatformCommandWithElevationFallback,
  isPermissionError,
} from './elevation'
import { clearPersistedEnvKey } from './envPersistence'
import {
  isAbsolutePlatformPath,
  isCleanupAllowedPath,
  isProtectedSystemPath,
} from './protectedPaths'
import {
  CONDA_INIT_MARKERS,
  UNIX_PROFILE_FILE_NAMES,
  escapeShellDoubleQuotedBody,
  removeEmptyEnvsetupBlocks,
  removeMarkedBlocks,
  removeShellLines,
} from './shellProfile'
import { collectPluginInstallPaths } from './installTracking'
import {
  readDatabaseService,
  stopDatabasesInPaths,
  removeDatabaseAutostartsInPaths,
} from './databaseService'
import { nativePythonCleanup } from './nativePython'
import { mapTemplateValuesToPluginParams } from './template'
import { linuxPackageCommand, type LinuxPackageTool } from './linuxPackages'

export { isCleanupAllowedPath, isProtectedSystemPath } from './protectedPaths'

const SUPPORTED_ENVIRONMENT_CHECKS = new Set<EnvironmentTool>([
  'node',
  'java',
  'python',
  'git',
  'mysql',
  'redis',
  'maven',
])

/** 单个检测环境展开后的清理范围；路径和命令在校验前仍可能为空。 */
type CleanupPlan = {
  detection: DetectedEnvironment
  trackedPaths: string[]
  removePaths: string[]
  clearEnvKeys: string[]
  commands: string[]
  profileSubstrings: string[]
  // 整块删除的 conda init 区块所引用的 conda 根目录。
  condaInitRoots: string[]
}

// macOS 从 Finder 启动的应用只继承最小 PATH，这里补上 Homebrew 的默认目录。
const DARWIN_EXTRA_PATH_ENTRIES = [
  '/opt/homebrew/bin',
  '/opt/homebrew/sbin',
  '/usr/local/bin',
  '/usr/local/sbin',
]

/** 去重并丢弃空值；保持首次出现顺序，便于命令/路径输出稳定。 */
function uniqueStrings(values: Array<string | undefined>): string[] {
  return [
    ...new Set(
      values.filter((value): value is string => typeof value === 'string' && value.length > 0),
    ),
  ]
}

/** 将字符串安全嵌入 profile 解析正则。 */
function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** 返回路径最后一段的小写形式，用于识别可执行文件名。 */
function lastPathSegment(targetPath: string): string {
  return targetPath.split(/[/\\]/).filter(Boolean).pop()?.toLowerCase() ?? ''
}

/** 不区分大小写地检查字符串是否包含任一关键词。 */
function includesAnyKeyword(value: string, keywords: string[]): boolean {
  const normalizedValue = value.toLowerCase()
  return keywords.some((keyword) => normalizedValue.includes(keyword))
}

// 目录名带工具关键字，或目录名是版本号且上一级带关键字（如 candidates/maven/3.9.6）。
function candidateNameMatches(candidate: string, keywords: string[]): boolean {
  const segments = candidate.split(/[/\\]/).filter(Boolean)
  const name = segments.at(-1) ?? ''
  if (includesAnyKeyword(name, keywords)) {
    return true
  }

  return /^v?\d+(?:[._-]\d+)*/.test(name) && includesAnyKeyword(segments.at(-2) ?? '', keywords)
}

/** POSIX shell 单引号转义。 */
function quotePosixShell(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`
}

/** 判断路径是否是 jenv 的 Java shim，而不是用户自行安装的 JDK。 */
function isJenvShimPath(targetPath: string): boolean {
  const normalizedPath = resolve(targetPath).toLowerCase()
  const separator = process.platform === 'win32' ? '\\' : '/'
  return (
    normalizedPath.includes(`${separator}jenv${separator}shims${separator}java`) ||
    normalizedPath.includes(`${separator}.jenv${separator}shims${separator}java`)
  )
}

/** 判断路径是否是 pyenv 的 Python shim。 */
function isPyenvShimPath(targetPath: string): boolean {
  const normalizedPath = resolve(targetPath).toLowerCase()
  const separator = process.platform === 'win32' ? '\\' : '/'
  return (
    normalizedPath.includes(`${separator}pyenv${separator}shims${separator}python`) ||
    normalizedPath.includes(`${separator}.pyenv${separator}shims${separator}python`)
  )
}

/** 路径中包含 nvm/.nvm 时视为管理器路径；仍需后续候选路径校验。 */
function isNvmManagedPath(targetPath: string): boolean {
  const normalizedPath = resolve(targetPath).toLowerCase()
  const separator = process.platform === 'win32' ? '\\' : '/'
  return normalizedPath.includes(`${separator}nvm`) || normalizedPath.includes(`${separator}.nvm`)
}

/** SDKMAN 的路径特征足够独特，可直接用于选择卸载流程。 */
function isSdkmanManagedPath(targetPath: string): boolean {
  return resolve(targetPath).toLowerCase().includes('sdkman')
}

/** 识别 Miniconda/Anaconda、独立 conda 或 `envs/<name>` 环境。 */
function isCondaManagedPath(targetPath: string): boolean {
  const normalizedPath = resolve(targetPath).toLowerCase()
  return (
    normalizedPath.includes('miniconda') ||
    normalizedPath.includes('anaconda') ||
    normalizedPath.includes(`${process.platform === 'win32' ? '\\' : '/'}conda`) ||
    isNestedCondaEnv(normalizedPath)
  )
}

const PYTHON_ROOT_KEYWORDS = [
  'python',
  'conda',
  'venv',
  'virtualenv',
  'pyenv',
  'miniforge',
  'mambaforge',
]

// 下面几组 infer* 函数会从可执行文件路径反推安装根目录，只在目录名能看出归属时才返回。
// 这是清理计划的关键安全约束：不能仅凭 `bin/node` 就推断父目录属于 EnvSetup。
/** 从 POSIX 或 Windows 的 Node 可执行文件路径反推可清理安装根。 */
function inferNodeInstallRootFromExecutable(executablePath: string): string | undefined {
  const normalizedPath = resolve(executablePath)

  if (normalizedPath.endsWith('/bin/node')) {
    const candidate = dirname(dirname(normalizedPath))
    const candidateName = candidate.split('/').pop()?.toLowerCase() ?? ''
    if (
      candidateName.includes('node') ||
      candidateName.includes('nvm') ||
      normalizedPath.includes('/node-v') ||
      normalizedPath.includes('/nvm/')
    ) {
      return candidate
    }
  }

  if (normalizedPath.toLowerCase().endsWith('\\node.exe')) {
    const parentDir = dirname(normalizedPath)
    const parentName = parentDir.split(/[/\\]/).pop()?.toLowerCase() ?? ''
    if (parentName === 'node-current' || parentName.startsWith('node-v')) {
      return parentDir
    }
  }

  return undefined
}

/**
 * 从 Java 可执行文件路径反推 JAVA_HOME。
 *
 * macOS 的 `.app/Contents/Home`、Unix 的 `<root>/bin/java` 和 Windows 的
 * `<root>\bin\java.exe` 布局不同；目录名必须带 Java/JDK 特征才接受。
 */
function inferJavaHomeFromExecutable(executablePath: string): string | undefined {
  const normalizedPath = resolve(executablePath)

  if (normalizedPath.endsWith('/Contents/Home/bin/java')) {
    return normalizedPath.slice(0, -'/bin/java'.length)
  }

  if (normalizedPath.endsWith('/bin/java')) {
    const candidate = dirname(dirname(normalizedPath))
    const lowerCandidate = candidate.toLowerCase()
    if (
      lowerCandidate.includes('java') ||
      lowerCandidate.includes('jdk') ||
      lowerCandidate.includes('jre') ||
      lowerCandidate.includes('temurin') ||
      lowerCandidate.includes('corretto') ||
      lowerCandidate.includes('zulu') ||
      normalizedPath.includes('/JavaVirtualMachines/')
    ) {
      return candidate
    }
  }

  if (normalizedPath.toLowerCase().endsWith('\\bin\\java.exe')) {
    const candidate = dirname(dirname(normalizedPath))
    const lowerCandidate = candidate.toLowerCase()
    if (
      lowerCandidate.includes('java') ||
      lowerCandidate.includes('jdk') ||
      lowerCandidate.includes('jre') ||
      lowerCandidate.includes('temurin') ||
      lowerCandidate.includes('corretto') ||
      lowerCandidate.includes('zulu')
    ) {
      return candidate
    }
  }

  return undefined
}

/**
 * 从 Python 可执行文件反推安装根。
 *
 * Windows 的 `Scripts\python.exe` 需要退到其上一级；Microsoft Store 的
 * WindowsApps 别名目录被排除，避免把系统占位程序当作可清理安装。
 */
function inferPythonInstallRootFromExecutable(executablePath: string): string | undefined {
  const normalizedPath = resolve(executablePath)

  if (/\/bin\/python(?:\d+(?:\.\d+)?)?$/.test(normalizedPath)) {
    const candidate = dirname(dirname(normalizedPath))
    if (includesAnyKeyword(candidate, PYTHON_ROOT_KEYWORDS)) {
      return candidate
    }
  }

  const lowerPath = normalizedPath.toLowerCase()
  if (lowerPath.endsWith('\\python.exe') && !lowerPath.includes('\\windowsapps\\')) {
    const parentDir = dirname(normalizedPath)
    const candidate = lastPathSegment(parentDir) === 'scripts' ? dirname(parentDir) : parentDir
    if (includesAnyKeyword(candidate, PYTHON_ROOT_KEYWORDS)) {
      return candidate
    }
  }

  return undefined
}

/** 从 Git 的 bin/cmd 可执行文件路径反推安装根。 */
function inferGitInstallRootFromExecutable(executablePath: string): string | undefined {
  const normalizedPath = resolve(executablePath)

  if (normalizedPath.endsWith('/bin/git')) {
    const candidate = dirname(dirname(normalizedPath))
    if (candidateNameMatches(candidate, ['git'])) {
      return candidate
    }
  }

  if (
    normalizedPath.toLowerCase().endsWith('\\cmd\\git.exe') ||
    normalizedPath.toLowerCase().endsWith('\\bin\\git.exe')
  ) {
    const candidate = dirname(dirname(normalizedPath))
    if (candidateNameMatches(candidate, ['git'])) {
      return candidate
    }
  }

  return undefined
}

/** 从 mysql/mysqld 的 bin 路径反推 MySQL 或兼容发行版根目录。 */
function inferMysqlInstallRootFromExecutable(executablePath: string): string | undefined {
  const normalizedPath = resolve(executablePath)

  const lowerPath = normalizedPath.toLowerCase()
  if (
    lowerPath.endsWith('/bin/mysql') ||
    lowerPath.endsWith('/bin/mysqld') ||
    lowerPath.endsWith('\\bin\\mysql.exe') ||
    lowerPath.endsWith('\\bin\\mysqld.exe')
  ) {
    const candidate = dirname(dirname(normalizedPath))
    if (candidateNameMatches(candidate, ['mysql', 'mariadb', 'percona'])) {
      return candidate
    }
  }

  return undefined
}

/** 从 redis-server/redis-cli 或 Windows Memurai 可执行文件反推安装根。 */
function inferRedisInstallRootFromExecutable(executablePath: string): string | undefined {
  const normalizedPath = resolve(executablePath)

  const lowerPath = normalizedPath.toLowerCase()
  const redisKeywords = ['redis', 'memurai', 'valkey']

  if (
    lowerPath.endsWith('/bin/redis-server') ||
    lowerPath.endsWith('/bin/redis-cli') ||
    lowerPath.endsWith('/src/redis-server') ||
    lowerPath.endsWith('/src/redis-cli') ||
    lowerPath.endsWith('\\bin\\redis-server.exe') ||
    lowerPath.endsWith('\\bin\\redis-cli.exe')
  ) {
    const candidate = dirname(dirname(normalizedPath))
    if (candidateNameMatches(candidate, redisKeywords)) {
      return candidate
    }
  }

  const fileName = lastPathSegment(normalizedPath)
  if (
    fileName === 'redis-server.exe' ||
    fileName === 'redis-cli.exe' ||
    fileName === 'memurai.exe' ||
    fileName === 'memurai-cli.exe'
  ) {
    const parentDir = dirname(normalizedPath)
    if (candidateNameMatches(parentDir, redisKeywords)) {
      return parentDir
    }
  }

  return undefined
}

/**
 * 识别 Windows Memurai 安装根。
 *
 * 输入可以是可执行文件本身，也可以是安装目录；只在确实存在 Memurai
 * 二进制时返回，避免仅凭 REDIS_HOME 文本误判。
 */
async function resolveMemuraiRedisRoot(targetPath: string): Promise<string | undefined> {
  if (process.platform !== 'win32') {
    return undefined
  }

  const normalizedPath = resolve(targetPath)
  const fileName = normalizedPath.split(/[/\\]/).pop()?.toLowerCase() ?? ''

  if (fileName === 'memurai.exe' || fileName === 'memurai-cli.exe') {
    return dirname(normalizedPath)
  }

  // redis-server/redis-cli 也可能是 Scoop 的 shim，不能仅凭文件名把整个
  // shims 目录作为 Memurai 安装根删除；必须有相邻的 Memurai 二进制。
  const candidate =
    fileName === 'redis-server.exe' || fileName === 'redis-cli.exe'
      ? dirname(normalizedPath)
      : normalizedPath
  if (
    (await pathExists(join(candidate, 'memurai.exe'))) ||
    (await pathExists(join(candidate, 'memurai-cli.exe')))
  ) {
    return candidate
  }

  return undefined
}

/** 从 mvn/mvn.cmd 的 bin 路径反推 Maven 安装根。 */
function inferMavenInstallRootFromExecutable(executablePath: string): string | undefined {
  const normalizedPath = resolve(executablePath)

  const lowerPath = normalizedPath.toLowerCase()
  if (
    lowerPath.endsWith('/bin/mvn') ||
    lowerPath.endsWith('/bin/mvn.cmd') ||
    lowerPath.endsWith('\\bin\\mvn.cmd')
  ) {
    const candidate = dirname(dirname(normalizedPath))
    if (candidateNameMatches(candidate, ['maven', 'mvn'])) {
      return candidate
    }
  }

  return undefined
}

/** jenv 的默认根目录；仅在环境变量与 profile 均未提供时使用。 */
function buildJenvRootCandidate(): string {
  return join(homedir(), '.jenv')
}

/** pyenv 未通过环境变量声明时使用的默认安装根。 */
function buildPyenvRootCandidate(): string {
  return join(homedir(), '.pyenv')
}

/** nvm 未通过 NVM_DIR 声明时使用的默认安装根。 */
function buildNvmRootCandidate(): string {
  return join(homedir(), '.nvm')
}

/** Scoop 路径识别只在 Windows 启用，避免 POSIX 路径中偶然出现 scoop 目录。 */
function isScoopManagedPath(targetPath: string): boolean {
  if (process.platform !== 'win32') {
    return false
  }

  return resolve(targetPath).toLowerCase().includes('\\scoop\\')
}

/** 判断路径是否位于 conda 根目录的 `envs/<name>` 下。 */
function isNestedCondaEnv(targetPath: string): boolean {
  const normalizedPath = resolve(targetPath).toLowerCase()
  return process.platform === 'win32'
    ? normalizedPath.includes('\\envs\\')
    : normalizedPath.includes('/envs/')
}

/** 从 Homebrew Cellar 路径解析出的 formula 和具体版本目录。 */
type HomebrewKeg = {
  prefix: string
  formula: string
  kegDir: string
}

const HOMEBREW_KNOWN_PREFIXES = ['/opt/homebrew', '/usr/local', '/usr/local/Homebrew']
const HOMEBREW_FORMULA_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._+-]*(?:@[A-Za-z0-9._+-]+)?$/

/**
 * 只认 `<prefix>/Cellar/<formula>/<version>/...` 布局。
 *
 * `/usr/bin/git`、`~/bin/mvn` 这类路径不算 Homebrew 安装；未知 prefix 还必须
 * 实际存在 `bin/brew` 才接受，防止任意伪装目录触发 brew uninstall。
 */
async function resolveHomebrewKeg(targetPath: string): Promise<HomebrewKeg | undefined> {
  if (process.platform !== 'darwin') {
    return undefined
  }

  const match = resolve(targetPath).match(/^(\/.+?)\/Cellar\/([^/]+)\/([^/]+)(?:\/|$)/)
  if (!match) {
    return undefined
  }

  const [, prefix, formula, version] = match
  if (!HOMEBREW_FORMULA_PATTERN.test(formula) || version === '.' || version === '..') {
    return undefined
  }

  const knownPrefixes = uniqueStrings([...HOMEBREW_KNOWN_PREFIXES, process.env.HOMEBREW_PREFIX])
  if (!knownPrefixes.includes(prefix) && !(await pathExists(join(prefix, 'bin', 'brew')))) {
    return undefined
  }

  return { prefix, formula, kegDir: join(prefix, 'Cellar', formula, version) }
}

/** 把 Scoop 根目录规范化为 `<root>/apps/<package>`；已指向 apps 子目录时保持。 */
function resolveScoopPackagePath(scoopRoot: string, packageName: string): string {
  const normalizedPath = resolve(scoopRoot)
  const lowerPath = normalizedPath.toLowerCase()
  return lowerPath.endsWith(`\\apps\\${packageName}`) || lowerPath.endsWith(`/apps/${packageName}`)
    ? normalizedPath
    : join(normalizedPath, 'apps', packageName)
}

/** 返回 Scoop Git 包的应用目录。 */
function resolveScoopGitPath(scoopRoot: string): string {
  return resolveScoopPackagePath(scoopRoot, 'git')
}

/** 返回 SDKMAN Java candidates 目录，兼容传入 SDKMAN 根或 candidates/java。 */
function resolveSdkmanJavaPath(sdkmanPath: string): string {
  const normalizedPath = resolve(sdkmanPath)
  const javaSuffix = join('candidates', 'java')
  return normalizedPath.endsWith(javaSuffix)
    ? normalizedPath
    : join(normalizedPath, 'candidates', 'java')
}

/**
 * 生成 Homebrew 卸载命令。
 *
 * 卸载失败时返回非零，清理流程随之中止，不再手动删除 keg，
 * 避免破坏依赖该 formula 的其他包。
 */
function buildHomebrewFormulaCleanupCommand(keg: HomebrewKeg): string {
  const formula = quotePosixShell(keg.formula)
  return [
    `BREW_BIN=${quotePosixShell(join(keg.prefix, 'bin', 'brew'))}`,
    'if [ ! -x "$BREW_BIN" ]; then BREW_BIN="$(command -v brew || true)"; fi',
    'if [ -z "$BREW_BIN" ]; then echo \'Homebrew executable not found.\' >&2; exit 1; fi',
    `if "$BREW_BIN" list --versions ${formula} >/dev/null 2>&1; then HOMEBREW_NO_AUTO_UPDATE=1 "$BREW_BIN" uninstall --formula ${formula}; fi`,
  ].join('; ')
}

/** 在 PowerShell 中定位 scoop 并推导 `$env:SCOOP`，兼容 shim 不在 PATH 的情况。 */
function buildResolveScoopCommand(): string {
  return "$scoop = $null; $scoopRoot = if ($env:SCOOP) { $env:SCOOP } else { Join-Path $env:USERPROFILE 'scoop' }; $candidate = Join-Path $scoopRoot 'shims\\scoop.cmd'; if (Test-Path $candidate) { $scoop = $candidate }; if (-not $scoop) { $scoop = Get-Command 'scoop.cmd' -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Path -First 1 }; if (-not $scoop) { $scoop = Get-Command 'scoop' -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Path -First 1 }; if ($scoop -and -not $env:SCOOP) { $env:SCOOP = Split-Path (Split-Path $scoop -Parent) -Parent }"
}

/**
 * 生成 PowerShell 函数 `Get-ScoopGitPrefix`。
 *
 * 优先询问 `scoop prefix git`，失败时回退到 `apps\git\current` 或唯一版本目录；
 * 返回 null 表示没有可验证的 Git 前缀。
 */
function buildResolveScoopGitPrefixFunction(): string {
  return [
    'function Get-ScoopGitPrefix {',
    'param([string]$ScoopPath)',
    '$rawPrefix = & $ScoopPath prefix git 2>$null | Select-Object -First 1',
    'if ($rawPrefix) {',
    '$prefix = $rawPrefix.ToString().Trim()',
    'if ($prefix -and [System.IO.Path]::IsPathRooted($prefix) -and (Test-Path $prefix)) {',
    'return [System.IO.Path]::GetFullPath($prefix)',
    '}',
    '}',
    '$roots = @()',
    '$shimDir = Split-Path $ScoopPath -Parent',
    '$roots += Split-Path $shimDir -Parent',
    'if ($env:SCOOP) { $roots += $env:SCOOP }',
    "$roots += Join-Path $env:USERPROFILE 'scoop'",
    '$roots = $roots | Select-Object -Unique',
    'foreach ($r in $roots) {',
    '$gc = Join-Path $r "apps\\git\\current"',
    'if (Test-Path $gc) { return [System.IO.Path]::GetFullPath($gc) }',
    '$gd = Join-Path $r "apps\\git"',
    'if (Test-Path $gd) {',
    "$vd = Get-ChildItem -Path $gd -Directory -ErrorAction SilentlyContinue | Where-Object { $_.Name -ne 'current' } | Select-Object -First 1 -ExpandProperty FullName",
    'if ($vd) { return $vd }',
    '}',
    '}',
    'return $null',
    '}',
  ].join('\n')
}

/**
 * 生成 Scoop Git 清理命令。
 *
 * 先调用官方 uninstall，再验证安装前缀是否消失；只有官方卸载失败后才做
 * 受限于 `apps\git` 和 git shim 的残留清理，绝不删除整个 Scoop。
 */
function buildScoopGitCleanupCommand(): string {
  return [
    buildResolveScoopGitPrefixFunction(),
    buildResolveScoopCommand(),
    'if ($scoop) {',
    '$prefix = Get-ScoopGitPrefix $scoop',
    'if ($prefix) { & $scoop uninstall git *> $null; $uninstallExitCode = $LASTEXITCODE; if ($uninstallExitCode -ne 0) { throw "Scoop git uninstall failed with exit code $uninstallExitCode." } }',
    '$remainingPrefix = Get-ScoopGitPrefix $scoop',
    '$residualPaths = @()',
    'foreach ($candidate in @($prefix, $remainingPrefix)) { if ($candidate) { $normalized = [System.IO.Path]::GetFullPath($candidate); if ($normalized.ToLower().EndsWith("\\current")) { $parent = Split-Path $normalized -Parent; if ($parent) { $normalized = $parent } }; $residualPaths += $normalized } }',
    '$residualPaths = $residualPaths | Select-Object -Unique',
    'foreach ($residualPath in $residualPaths) { if ($residualPath -and (Test-Path $residualPath)) { Remove-Item -LiteralPath $residualPath -Recurse -Force } }',
    '$shimDir = Split-Path $scoop -Parent',
    `if ($shimDir -and (Test-Path $shimDir)) { foreach ($shimName in @('git.cmd', 'git.exe', 'git.ps1')) { $shimPath = Join-Path $shimDir $shimName; if (Test-Path $shimPath) { Remove-Item -LiteralPath $shimPath -Force } } }`,
    '$remainingPrefix = Get-ScoopGitPrefix $scoop',
    "if ($remainingPrefix) { throw 'Scoop git uninstall did not remove the installed prefix.' }",
    '}',
  ].join('; ')
}

/**
 * 生成通用 Scoop 包清理命令。
 *
 * 官方 uninstall 后移除指定 shim，并在包目录仍存在时清理该包的 apps 目录；
 * 不处理其他包，也不修改 Scoop 全局配置。
 */
function buildScoopPackageCleanupCommand(packageName: string, shimNames: string[]): string {
  return [
    buildResolveScoopCommand(),
    'if ($scoop) {',
    `& $scoop uninstall ${packageName} *> $null`,
    '$shimDir = Split-Path $scoop -Parent',
    `foreach ($shimName in @(${shimNames.map((shimName) => `'${shimName}'`).join(', ')})) { $shimPath = Join-Path $shimDir $shimName; if (Test-Path $shimPath) { Remove-Item -LiteralPath $shimPath -Force } }`,
    '$scoopRoot = Split-Path $shimDir -Parent',
    `if ($scoopRoot) { $packageDir = Join-Path $scoopRoot 'apps\\${packageName}'; if (Test-Path $packageDir) { Remove-Item -LiteralPath $packageDir -Recurse -Force -ErrorAction SilentlyContinue } }`,
    '}',
  ].join('; ')
}

/** 生成 MySQL 的 Scoop 卸载脚本，只移除 MySQL 包自身和 shim。 */
function buildScoopMysqlCleanupCommand(): string {
  return buildScoopPackageCleanupCommand('mysql', [
    'mysql.exe',
    'mysql.cmd',
    'mysqld.exe',
    'mysqld.cmd',
  ])
}

/** 生成 Redis 的 Scoop 卸载脚本，只移除 Redis 包自身和 shim。 */
function buildScoopRedisCleanupCommand(): string {
  return buildScoopPackageCleanupCommand('redis', [
    'redis-server.exe',
    'redis-server.cmd',
    'redis-cli.exe',
    'redis-cli.cmd',
  ])
}

/**
 * 生成 Memurai 的 MSI 卸载命令。
 *
 * Memurai 是 Windows 上 Redis 兼容服务；官方卸载入口在注册表 Uninstall 项中。
 * 要求管理员权限，优先使用 QuietUninstallString/产品码，不直接删除 Program Files。
 */
function buildMemuraiRedisCleanupCommand(installDir?: string): string {
  const removeInstallDir = installDir
    ? `if (Test-Path '${installDir.replace(/'/g, "''")}') { Remove-Item -LiteralPath '${installDir.replace(/'/g, "''")}' -Recurse -Force -ErrorAction SilentlyContinue }`
    : undefined
  const requireAdmin = [
    '$isAdministrator = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)',
    "if (-not $isAdministrator) { throw 'Memurai uninstall requires administrator privileges.' }",
  ].join('; ')

  return [
    requireAdmin,
    '$entries = @()',
    "foreach ($registryPath in @('HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*', 'HKLM:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*', 'HKLM:\\Software\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*')) { $entries += Get-ItemProperty -Path $registryPath -ErrorAction SilentlyContinue | Where-Object { $_.DisplayName -like 'Memurai*' } }",
    '$entries = $entries | Sort-Object DisplayName -Unique',
    'foreach ($entry in $entries) {',
    '$command = if ($entry.QuietUninstallString) { $entry.QuietUninstallString } else { $entry.UninstallString }',
    'if (-not $command) { continue }',
    'if ($command -match \'\\{[A-Za-z0-9\\-]+\\}\') { $productCode = $matches[0]; $uninstallCommand = (\'msiexec.exe /quiet /x "{0}" /norestart\' -f $productCode); & cmd.exe /d /s /c $uninstallCommand; $uninstallExitCode = $LASTEXITCODE; if ($uninstallExitCode -ne 0 -and $uninstallExitCode -ne 1641 -and $uninstallExitCode -ne 3010) { throw "Memurai uninstall failed with exit code $($uninstallExitCode)." } }',
    '}',
    removeInstallDir,
  ]
    .filter(Boolean)
    .join('; ')
}

/** 生成 Maven 的 Scoop 卸载脚本，只移除 Maven 包自身和 shim。 */
function buildScoopMavenCleanupCommand(): string {
  return buildScoopPackageCleanupCommand('maven', ['mvn.cmd'])
}

/** 用 conda 自身删除命名环境，避免留下 envs 目录和包缓存登记。 */
function buildCondaEnvCleanupCommand(cleanupPath: string): string {
  if (process.platform === 'win32') {
    const windowsPath = cleanupPath.replace(/'/g, "''")
    // <conda 根目录>\envs\<name> 的 conda.exe 在两级上方。
    const parentPath = resolve(cleanupPath, '..', '..').replace(/'/g, "''")
    return [
      `$paths = @('${windowsPath}\\Scripts\\conda.exe', '${parentPath}\\Scripts\\conda.exe')`,
      '$conda = $paths | Where-Object { Test-Path $_ } | Select-Object -First 1',
      `if ($conda) { & $conda env remove -y --prefix '${windowsPath}' *> $null }`,
    ].join('; ')
  }

  const quotedPath = cleanupPath.replace(/'/g, `'\\''`)
  const parentPath = resolve(cleanupPath, '..', '..').replace(/'/g, `'\\''`)
  return `for CONDA_BIN in '${quotedPath}/bin/conda' '${parentPath}/bin/conda'; do if [ -x "$CONDA_BIN" ]; then "$CONDA_BIN" env remove -y --prefix '${quotedPath}' >/dev/null 2>&1 || true; break; fi; done`
}

/** 顺序执行卸载命令；单条失败不阻止其他工具清理，错误带命令序号返回。 */
async function runCleanupCommands(
  commands: string[],
): Promise<Array<{ path: string; error: string }>> {
  const errors: Array<{ path: string; error: string }> = []
  const platform = currentAppPlatform()

  for (const [index, command] of commands.entries()) {
    try {
      await executePlatformCommandWithElevationFallback(command, platform)
    } catch (error) {
      errors.push({
        path: `command:${index + 1}`,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }

  return errors
}

/**
 * 根据检测结果推导清理步骤。
 *
 * 顺序很重要：先从真实路径解析，再识别官方包管理器；否则 Homebrew Cellar
 * 或 Scoop 目录会被当作普通目录直接删除，破坏包管理器数据库。
 * `trackedPaths` 是快照范围，`removePaths` 是最终可删除范围，两者故意分开：
 * 包管理器流可能只追踪 keg/包目录，却通过命令卸载。
 */
async function buildCleanupPlan(detection: DetectedEnvironment): Promise<CleanupPlan> {
  const trackedPaths: string[] = []
  const removePaths: string[] = []
  const clearEnvKeys = uniqueStrings([detection.cleanupEnvKey])
  const commands: string[] = []
  const profileSubstrings: string[] = []
  const condaInitRoots: string[] = []
  const resolvedCleanupPath =
    (await resolveExistingRealPath(detection.cleanupPath ?? detection.path)) ??
    detection.cleanupPath ??
    detection.path

  // 受保护路径不会被删除，也就不需要进快照；否则 npm_config_prefix=$HOME 这类配置会把整个主目录拷进快照。
  const addTrackedPaths = (...paths: Array<string | undefined>) => {
    trackedPaths.push(...uniqueStrings(paths.filter((path) => path && isCleanupAllowedPath(path))))
  }
  const addRemovePaths = (...paths: Array<string | undefined>) => {
    removePaths.push(...uniqueStrings(paths.filter((path) => path && isCleanupAllowedPath(path))))
  }
  // 推断出的安装根目录受保护时，退回到下一个候选（通常是可执行文件本身）。
  const addFirstRemovablePath = (...paths: Array<string | undefined>) => {
    addRemovePaths(paths.find((path) => path && isCleanupAllowedPath(path)))
  }
  const addEnvKeys = (...keys: Array<string | undefined>) => {
    clearEnvKeys.push(...uniqueStrings(keys))
  }
  const addCommands = (...cleanupCommands: Array<string | undefined>) => {
    commands.push(...uniqueStrings(cleanupCommands))
  }
  const addProfileSubstrings = (...substrings: Array<string | undefined>) => {
    profileSubstrings.push(...uniqueStrings(substrings))
  }

  const buildPlan = (): CleanupPlan => ({
    detection,
    trackedPaths: uniqueStrings(trackedPaths),
    removePaths: uniqueStrings(removePaths),
    clearEnvKeys: uniqueStrings(clearEnvKeys),
    commands: uniqueStrings(commands),
    profileSubstrings: uniqueStrings(profileSubstrings),
    condaInitRoots: uniqueStrings(condaInitRoots),
  })

  if (process.platform === 'linux' && detection.source === 'apt') {
    if (!['git', 'mysql', 'redis', 'maven'].includes(detection.tool))
      throw new Error('Unsupported apt cleanup target.')
    // 系统包由 apt 维护；禁止快照或手工删除共享 /usr 根目录。
    addCommands(linuxPackageCommand(detection.tool as LinuxPackageTool, 'uninstall'))
    if (detection.serviceDataDir) {
      addTrackedPaths(detection.serviceDataDir)
      addRemovePaths(detection.serviceDataDir)
    }
    return buildPlan()
  }

  addTrackedPaths(resolvedCleanupPath)
  if (detection.serviceDataDir) {
    addTrackedPaths(detection.serviceDataDir)
    addRemovePaths(detection.serviceDataDir)
  }

  if (detection.source.endsWith('.dataDir')) {
    // 数据库数据目录由独立服务生命周期管理，不再向上推断可执行文件根目录。
    addRemovePaths(resolvedCleanupPath)
    return buildPlan()
  }

  // Homebrew 安装交给 brew uninstall，不直接删除 Cellar 里的文件。
  const homebrewKeg = await resolveHomebrewKeg(resolvedCleanupPath)
  if (homebrewKeg) {
    // Homebrew 包必须走官方卸载；只快照 keg 目录，不追踪整个 Cellar 或 prefix。
    addTrackedPaths(homebrewKeg.kegDir)
    addCommands(buildHomebrewFormulaCleanupCommand(homebrewKeg))
    addProfileSubstrings(homebrewKeg.kegDir, join(homebrewKeg.prefix, 'opt', homebrewKeg.formula))
    return buildPlan()
  }

  if (detection.tool === 'node') {
    if (
      detection.source === 'NVM_DIR' ||
      detection.source === 'NVM_HOME' ||
      isNvmManagedPath(resolvedCleanupPath)
    ) {
      const nvmRoot = await firstExistingPath(
        process.env.NVM_DIR,
        process.env.NVM_HOME,
        await resolvePersistedEnvValue('NVM_DIR'),
        await resolvePersistedEnvValue('NVM_HOME'),
        buildNvmRootCandidate(),
      )
      const nodeRoot = inferNodeInstallRootFromExecutable(resolvedCleanupPath)
      // nvm 根与环境变量可能互相独立：删除前同时清理管理器根、当前版本根和持久化变量。
      addTrackedPaths(nvmRoot, nodeRoot)
      addRemovePaths(nvmRoot, nodeRoot, resolvedCleanupPath)
      addEnvKeys('NVM_DIR', 'NVM_HOME', 'NVM_SYMLINK', 'NVM_NODEJS_ORG_MIRROR', 'npm_config_prefix')
      addProfileSubstrings('nvm.sh', nvmRoot, buildNvmRootCandidate(), 'NVM_DIR', 'NVM_HOME')
    } else {
      // 直装 Node 只清理版本化目录；不删除父级 Programs/共享前缀。
      const nodeRoot = inferNodeInstallRootFromExecutable(resolvedCleanupPath)
      addTrackedPaths(nodeRoot)
      addFirstRemovablePath(nodeRoot, resolvedCleanupPath)
      addEnvKeys('npm_config_prefix')
      addProfileSubstrings(nodeRoot, resolvedCleanupPath)
    }
  }

  if (detection.tool === 'java') {
    if (detection.source === 'SDKMAN_DIR' || isSdkmanManagedPath(resolvedCleanupPath)) {
      const normalizedSdkPath = resolvedCleanupPath.replace(/\\/g, '/')
      const candidatesIndex = normalizedSdkPath.indexOf('/candidates/')
      const sdkmanRootCandidate =
        candidatesIndex >= 0 ? resolvedCleanupPath.slice(0, candidatesIndex) : resolvedCleanupPath
      const javaCandidatesDir = await firstExistingPath(resolveSdkmanJavaPath(sdkmanRootCandidate))
      // SDKMAN 的目录结构是 <root>/candidates/java/<version>；
      // 从候选路径反推出根目录，再交由官方卸载/删除逻辑处理。
      const sdkmanRoot = javaCandidatesDir ? sdkmanRootCandidate : undefined
      const javaHome = inferJavaHomeFromExecutable(resolvedCleanupPath)
      addTrackedPaths(javaCandidatesDir, javaHome)
      addRemovePaths(javaCandidatesDir ?? resolvedCleanupPath, javaHome)
      addEnvKeys('SDKMAN_DIR', 'JAVA_HOME')
      addProfileSubstrings('sdkman-init.sh', sdkmanRoot, javaCandidatesDir, javaHome)
    } else if (detection.source === 'JAVA_HOME') {
      // JAVA_HOME 指向具体 JDK；清理时只删该目录和变量，不推及其安装父目录。
      addRemovePaths(resolvedCleanupPath)
      addEnvKeys('JAVA_HOME')
      addProfileSubstrings(resolvedCleanupPath)
    } else if (isJenvShimPath(resolvedCleanupPath)) {
      // jenv 的 shim 指向实际 JDK；删除 jenv 根和当前 JDK，但保留用户其他版本。
      const jenvRoot = await firstExistingPath(
        process.env.JENV_ROOT,
        await resolvePersistedEnvValue('JENV_ROOT'),
        buildJenvRootCandidate(),
      )
      const javaHome =
        process.env.JAVA_HOME ??
        (await resolvePersistedEnvValue('JAVA_HOME')) ??
        inferJavaHomeFromExecutable(resolvedCleanupPath)
      addTrackedPaths(jenvRoot, javaHome)
      addRemovePaths(jenvRoot, javaHome, resolvedCleanupPath)
      addEnvKeys('JAVA_HOME', 'JENV_ROOT')
      addProfileSubstrings('jenv init', '.jenv/shims', '.jenv/bin', jenvRoot, resolvedCleanupPath)
    } else {
      const javaHome = inferJavaHomeFromExecutable(resolvedCleanupPath)
      addTrackedPaths(javaHome)
      addFirstRemovablePath(javaHome, resolvedCleanupPath)
      addEnvKeys('JAVA_HOME')
      addProfileSubstrings(javaHome, resolvedCleanupPath)
    }
  }

  if (detection.tool === 'python') {
    const root =
      detection.kind === 'managed_root'
        ? resolvedCleanupPath
        : inferPythonInstallRootFromExecutable(resolvedCleanupPath)
    const native = root ? await nativePythonCleanup(root) : undefined
    if (native && root) {
      // 原生 Python 有 receipts/卸载器，必须走官方清理，不能仅删目录。
      addTrackedPaths(root, ...native.links)
      addRemovePaths(root, ...native.links)
      addCommands(...native.commands)
      addProfileSubstrings(root)
      return buildPlan()
    }
    if (isPyenvShimPath(resolvedCleanupPath)) {
      // pyenv 管理多个版本；清理当前 shim 对应根和 pyenv 根，其他版本随管理器删除。
      const pyenvRoot = await firstExistingPath(
        process.env.PYENV_ROOT,
        await resolvePersistedEnvValue('PYENV_ROOT'),
        buildPyenvRootCandidate(),
      )
      const pythonRoot = inferPythonInstallRootFromExecutable(resolvedCleanupPath)
      addTrackedPaths(pyenvRoot, pythonRoot)
      addRemovePaths(pyenvRoot, pythonRoot, resolvedCleanupPath)
      addEnvKeys('PYENV_ROOT', 'VIRTUAL_ENV', 'CONDA_PREFIX')
      addProfileSubstrings(
        'pyenv init',
        '.pyenv/shims',
        '.pyenv/bin',
        pyenvRoot,
        resolvedCleanupPath,
      )
    } else if (detection.source === 'CONDA_PREFIX' || isCondaManagedPath(resolvedCleanupPath)) {
      const pythonRoot =
        detection.source === 'CONDA_PREFIX'
          ? resolvedCleanupPath
          : inferPythonInstallRootFromExecutable(resolvedCleanupPath)
      addTrackedPaths(pythonRoot)
      addFirstRemovablePath(pythonRoot, resolvedCleanupPath)
      addEnvKeys('CONDA_PREFIX', 'VIRTUAL_ENV')
      addProfileSubstrings(pythonRoot ?? resolvedCleanupPath)
      if (pythonRoot && isNestedCondaEnv(pythonRoot)) {
        // 只删除这个 env，conda 本体和 conda init 区块保持不变。
        addCommands(buildCondaEnvCleanupCommand(pythonRoot))
      } else if (pythonRoot) {
        // 独立 conda 根：记录 init 根，稍后只移除引用该根的 conda 初始化区块。
        condaInitRoots.push(pythonRoot)
      }
    } else {
      const pythonRoot = inferPythonInstallRootFromExecutable(resolvedCleanupPath)
      addTrackedPaths(pythonRoot)
      addFirstRemovablePath(pythonRoot, resolvedCleanupPath)
      addEnvKeys('VIRTUAL_ENV')
      addProfileSubstrings(pythonRoot, resolvedCleanupPath)
    }
  }

  if (detection.tool === 'git') {
    if (detection.source === 'SCOOP' || isScoopManagedPath(resolvedCleanupPath)) {
      // Scoop 只卸载 git 包和 shim；不删除共享 Scoop 根，也不影响其他包。
      const scoopRoot = await firstExistingPath(
        process.env.SCOOP,
        await resolvePersistedEnvValue('SCOOP'),
        detection.cleanupPath,
      )
      const scoopGitPath = scoopRoot ? resolveScoopGitPath(scoopRoot) : resolvedCleanupPath
      addTrackedPaths(scoopGitPath)
      addRemovePaths(scoopGitPath, resolvedCleanupPath)
      addCommands(buildScoopGitCleanupCommand())
      addEnvKeys('SCOOP', 'GIT_HOME')
      addProfileSubstrings(scoopRoot, scoopGitPath)
    } else {
      const gitRoot = inferGitInstallRootFromExecutable(resolvedCleanupPath)
      addTrackedPaths(gitRoot)
      addFirstRemovablePath(gitRoot, resolvedCleanupPath)
      addEnvKeys('GIT_HOME')
      addProfileSubstrings(gitRoot, resolvedCleanupPath)
    }
  }

  if (detection.tool === 'mysql') {
    if (detection.source === 'MYSQL_HOME') {
      addRemovePaths(resolvedCleanupPath)
      addEnvKeys('MYSQL_HOME')
      addProfileSubstrings(resolvedCleanupPath)
    } else if (isScoopManagedPath(resolvedCleanupPath)) {
      const scoopRoot = await firstExistingPath(
        process.env.SCOOP,
        await resolvePersistedEnvValue('SCOOP'),
        detection.cleanupPath,
      )
      const scoopMysqlPath = scoopRoot
        ? resolveScoopPackagePath(scoopRoot, 'mysql')
        : resolvedCleanupPath
      addTrackedPaths(scoopMysqlPath)
      addRemovePaths(scoopMysqlPath, resolvedCleanupPath)
      addCommands(buildScoopMysqlCleanupCommand())
      addProfileSubstrings(scoopRoot, scoopMysqlPath)
    } else {
      const mysqlRoot = inferMysqlInstallRootFromExecutable(resolvedCleanupPath)
      addTrackedPaths(mysqlRoot)
      addFirstRemovablePath(mysqlRoot, resolvedCleanupPath)
      addEnvKeys('MYSQL_HOME')
      addProfileSubstrings(mysqlRoot, resolvedCleanupPath)
    }
  }

  if (detection.tool === 'redis') {
    const memuraiRoot = await resolveMemuraiRedisRoot(resolvedCleanupPath)

    if (detection.source === 'REDIS_HOME') {
      if (memuraiRoot) {
        // Memurai 的 REDIS_HOME 指向安装目录；卸载必须通过 MSI 注册表入口。
        addTrackedPaths(memuraiRoot)
        addRemovePaths(memuraiRoot, resolvedCleanupPath)
        addCommands(buildMemuraiRedisCleanupCommand(memuraiRoot))
      } else {
        addRemovePaths(resolvedCleanupPath)
      }
      addEnvKeys('REDIS_HOME')
      addProfileSubstrings(memuraiRoot, resolvedCleanupPath)
    } else if (memuraiRoot) {
      // 即便检测值来自 PATH，只要指向 Memurai 目录，也走同一 MSI 卸载流程。
      addTrackedPaths(memuraiRoot)
      addRemovePaths(memuraiRoot, resolvedCleanupPath)
      addCommands(buildMemuraiRedisCleanupCommand(memuraiRoot))
      addEnvKeys('REDIS_HOME')
      addProfileSubstrings(memuraiRoot, resolvedCleanupPath)
    } else if (isScoopManagedPath(resolvedCleanupPath)) {
      const scoopRoot = await firstExistingPath(
        process.env.SCOOP,
        await resolvePersistedEnvValue('SCOOP'),
        detection.cleanupPath,
      )
      const scoopRedisPath = scoopRoot
        ? resolveScoopPackagePath(scoopRoot, 'redis')
        : resolvedCleanupPath
      addTrackedPaths(scoopRedisPath)
      addRemovePaths(scoopRedisPath, resolvedCleanupPath)
      addCommands(buildScoopRedisCleanupCommand())
      addProfileSubstrings(scoopRoot, scoopRedisPath)
    } else {
      const redisRoot = inferRedisInstallRootFromExecutable(resolvedCleanupPath)
      addTrackedPaths(redisRoot)
      addFirstRemovablePath(redisRoot, resolvedCleanupPath)
      addEnvKeys('REDIS_HOME')
      addProfileSubstrings(redisRoot, resolvedCleanupPath)
    }
  }

  if (detection.tool === 'maven') {
    if (detection.source === 'MAVEN_HOME' || detection.source === 'M2_HOME') {
      addRemovePaths(resolvedCleanupPath)
      addEnvKeys('MAVEN_HOME', 'M2_HOME')
      addProfileSubstrings(resolvedCleanupPath)
    } else if (isScoopManagedPath(resolvedCleanupPath)) {
      const scoopRoot = await firstExistingPath(
        process.env.SCOOP,
        await resolvePersistedEnvValue('SCOOP'),
        detection.cleanupPath,
      )
      const scoopMavenPath = scoopRoot
        ? resolveScoopPackagePath(scoopRoot, 'maven')
        : resolvedCleanupPath
      addTrackedPaths(scoopMavenPath)
      addRemovePaths(scoopMavenPath, resolvedCleanupPath)
      addCommands(buildScoopMavenCleanupCommand())
      addProfileSubstrings(scoopRoot, scoopMavenPath)
    } else {
      const mavenRoot = inferMavenInstallRootFromExecutable(resolvedCleanupPath)
      addTrackedPaths(mavenRoot)
      addFirstRemovablePath(mavenRoot, resolvedCleanupPath)
      addEnvKeys('MAVEN_HOME', 'M2_HOME')
      addProfileSubstrings(mavenRoot, resolvedCleanupPath)
    }
  }

  return buildPlan()
}

/** 检查路径是否存在；只用于生成候选计划，不修改任何内容。 */
async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await access(targetPath, constants.F_OK)
    return true
  } catch {
    return false
  }
}

/** 返回第一个存在的候选路径，用于环境变量/默认目录之间的优先级回退。 */
async function firstExistingPath(
  ...candidatePaths: Array<string | undefined>
): Promise<string | undefined> {
  for (const candidatePath of candidatePaths) {
    if (candidatePath && (await pathExists(candidatePath))) {
      return candidatePath
    }
  }

  return undefined
}

/** 列出 EnvSetup 会读取/清理的 Unix shell profile 绝对路径。 */
async function listUnixProfilePaths(): Promise<string[]> {
  return UNIX_PROFILE_FILE_NAMES.map((target) => join(homedir(), target))
}

/**
 * 从 Unix profile 中读取持久化的变量值。
 *
 * 只解析简单的 `KEY=value`/`export KEY=value` 行，并取最后一次赋值；
 * 不执行 shell 代码，因此解析失败时返回 undefined，而不是猜测。
 */
async function resolvePersistedEnvValue(key: string): Promise<string | undefined> {
  if (process.platform === 'win32') {
    return undefined
  }

  const profilePaths = await listUnixProfilePaths()
  const exportRegex = new RegExp(`^\\s*(?:export\\s+)?${escapeRegExp(key)}\\s*=(.*)$`, 'gm')

  for (const profilePath of profilePaths) {
    try {
      const content = await readFile(profilePath, 'utf8')
      const values = [...content.matchAll(exportRegex)]
        .map((match) => parseShellAssignedValue(match[1]))
        .filter((value): value is string => value !== undefined && value.length > 0)
      if (values.length > 0) {
        return values.at(-1)
      }
    } catch {
      continue
    }
  }

  return undefined
}

/**
 * 解析 `KEY=...` 等号右侧的值：支持双引号转义、单引号和不带引号的写法。
 * 开头未转义的 `$HOME`、`${HOME}`（不带引号时还有 `~`）按 shell 的规则展开成主目录，
 * 与写入配置时的格式对应；解析不了的值返回 undefined。
 */
export function parseShellAssignedValue(raw: string): string | undefined {
  const text = raw.trimStart()

  if (text.startsWith("'")) {
    const end = text.indexOf("'", 1)
    return end === -1 ? undefined : text.slice(1, end)
  }

  const quoted = text.startsWith('"')
  let index = quoted ? 1 : 0
  let value = ''

  const homePrefix = text
    .slice(index)
    .match(quoted ? /^(?:\$HOME|\$\{HOME\})(?=[/"])/ : /^(?:~|\$HOME|\$\{HOME\})(?=[/\s;]|$)/)?.[0]
  if (homePrefix) {
    value = homedir()
    index += homePrefix.length
  }

  while (index < text.length) {
    const char = text[index]
    if (quoted && char === '"') {
      return value
    }
    if (!quoted && /[\s;]/.test(char)) {
      break
    }
    const next = text[index + 1]
    if (char === '\\' && next !== undefined && (!quoted || /["\\$`]/.test(next))) {
      index += 1
    }
    value += text[index]
    index += 1
  }

  // 双引号没有闭合，说明值跨了多行，不按单行解析。
  return quoted ? undefined : value
}

/**
 * 判断 profile 匹配子串是否足够具体。
 *
 * 太短的关键词会误删无关配置；受保护的系统路径也不应作为清理目标。
 * 对非绝对路径（如 `nvm.sh`、`sdkman-init.sh`）只要求长度达到下限。
 */
function isSpecificProfileSubstring(substring: string): boolean {
  if (substring.length < 4) {
    return false
  }

  if (!isAbsolutePlatformPath(substring)) {
    return true
  }

  return !isProtectedSystemPath(substring)
}

/**
 * 检查一行是否引用了给定路径，并要求路径后不是版本/文件名继续字符。
 * 例如 `/opt/node` 不应匹配 `/opt/node-tools`。
 */
function lineReferencesPath(line: string, needle: string): boolean {
  let index = line.indexOf(needle)
  while (index !== -1) {
    const nextChar = line.charAt(index + needle.length)
    // 路径后面紧跟字母数字时说明是另一个目录（如 /opt/node 与 /opt/node-tools）。
    if (!/[A-Za-z0-9_.-]/.test(nextChar)) {
      return true
    }
    index = line.indexOf(needle, index + 1)
  }
  return false
}

/**
 * 构造 profile 行匹配器。
 *
 * 生成多种等价写法：原始路径、shell 转义后的路径、反斜杠转路径、
 * `$HOME/...`、`${HOME}/...`、`~/...`，以覆盖不同安装器/旧版本写入格式。
 */
function buildProfileLineMatcher(substrings: string[]): (line: string) => boolean {
  const needles = uniqueStrings(
    substrings.filter(isSpecificProfileSubstring).flatMap((substring) => {
      // 写入配置时双引号内的 `$`、`"` 等字符会被转义，匹配时也要考虑转义后的写法。
      const variants = [substring, escapeShellDoubleQuotedBody(substring)]
      if (substring.includes('\\')) {
        variants.push(substring.replace(/\\/g, '/'))
      }
      const home = homedir()
      if (substring.startsWith(`${home}/`)) {
        const relativePath = substring.slice(home.length + 1)
        variants.push(
          `$HOME/${relativePath}`,
          `\${HOME}/${relativePath}`,
          `~/${relativePath}`,
          escapeShellDoubleQuotedBody(`~/${relativePath}`),
        )
      }
      return variants
    }),
  )

  return (line) => {
    const trimmed = line.trim()
    if (trimmed.length === 0) {
      return false
    }
    return needles.some((needle) =>
      isAbsolutePlatformPath(needle) || needle.startsWith('$') || needle.startsWith('~')
        ? lineReferencesPath(line, needle)
        : line.includes(needle),
    )
  }
}

/** 判断 conda init 块正文是否引用给定根目录；只删匹配根的块。 */
function condaInitBlockMatchesRoot(bodyLines: string[], condaRoots: string[]): boolean {
  const body = bodyLines.join('\n')
  return condaRoots.some((condaRoot) => lineReferencesPath(body, condaRoot))
}

/**
 * 清理 profile 中与待删工具相关的行。
 *
 * 先按根目录删除 conda 生成的标记块，再删除匹配具体工具路径的普通行，
 * 最后清理空的 EnvSetup 托管块。返回新内容，不直接写文件，便于测试与 dry-run。
 */
export function cleanShellProfileContent(
  content: string,
  options: { substrings: string[]; condaInitRoots?: string[] },
): string {
  const condaRoots = uniqueStrings(options.condaInitRoots ?? []).filter(isSpecificProfileSubstring)
  let next = content

  if (condaRoots.length > 0) {
    next = removeMarkedBlocks(next, CONDA_INIT_MARKERS, (bodyLines) =>
      condaInitBlockMatchesRoot(bodyLines, condaRoots),
    )
  }

  next = removeShellLines(next, buildProfileLineMatcher(options.substrings))
  return next === content ? content : removeEmptyEnvsetupBlocks(next)
}

/**
 * 依次清理所有 Unix profile。
 *
 * 只在内容实际变化时写文件，避免无意义的 mtime 更新；Windows 或没有任何
 * 匹配条件时直接返回。
 */
async function cleanUnixProfiles(substrings: string[], condaInitRoots: string[]): Promise<void> {
  if ((substrings.length === 0 && condaInitRoots.length === 0) || process.platform === 'win32') {
    return
  }

  const profilePaths = await listUnixProfilePaths()
  for (const profilePath of profilePaths) {
    let existing = ''
    try {
      existing = await readFile(profilePath, 'utf8')
    } catch {
      continue
    }

    const next = cleanShellProfileContent(existing, { substrings, condaInitRoots })
    if (next !== existing) {
      await writeFile(profilePath, next, 'utf8')
    }
  }
}

/** 优先返回真实路径（解析符号链接），路径不存在时回退到原路径。 */
async function resolveExistingRealPath(targetPath: string): Promise<string | undefined> {
  try {
    return await realpath(targetPath)
  } catch {
    return await firstExistingPath(targetPath)
  }
}

/** 按工具/类型/路径/来源去重，保留第一次命中的检测信息。 */
function uniqueDetections(detections: DetectedEnvironment[]): DetectedEnvironment[] {
  const seen = new Set<string>()

  return detections.filter((detection) => {
    const key = `${detection.tool}:${detection.kind}:${detection.path}:${detection.source}`
    if (seen.has(key)) {
      return false
    }
    seen.add(key)
    return true
  })
}

/** 在 Windows 上补充 .exe/.cmd/.bat 候选；POSIX 只使用原名称。 */
function splitExecutableCandidates(binary: string): string[] {
  if (process.platform === 'win32') {
    return [binary, `${binary}.exe`, `${binary}.cmd`, `${binary}.bat`]
  }

  return [binary]
}

/** 按名称排序后生成查找缓存键，使同一组候选名与顺序无关。 */
function buildExecutableCacheKey(binaryNames: string[]): string {
  return [...binaryNames].sort().join('\u0000')
}

/**
 * 在 PATH 与 macOS 常见 Homebrew 目录中查找可执行文件。
 *
 * 使用 `X_OK`，不只看文件存在；`lookupCache` 允许一次预检内复用同一次查找，
 * 且缓存“未找到”结果，避免多个检测器重复扫描 PATH。
 */
export async function findExecutable(
  binaryNames: string[],
  lookupCache?: Map<string, string | undefined>,
): Promise<string | undefined> {
  const cacheKey = buildExecutableCacheKey(binaryNames)
  if (lookupCache?.has(cacheKey)) {
    return lookupCache.get(cacheKey)
  }

  const entries = uniqueStrings([
    ...(process.env.PATH ?? '').split(delimiter),
    ...(process.platform === 'darwin' ? DARWIN_EXTRA_PATH_ENTRIES : []),
  ])

  for (const entry of entries) {
    for (const binaryName of binaryNames) {
      for (const candidate of splitExecutableCandidates(binaryName)) {
        const candidatePath = resolve(entry, candidate)
        try {
          await access(candidatePath, constants.X_OK)
          lookupCache?.set(cacheKey, candidatePath)
          return candidatePath
        } catch {
          continue
        }
      }
    }
  }

  lookupCache?.set(cacheKey, undefined)
  return undefined
}

/** 有明确环境变量键，或可安全删除的路径，才认为该检测项支持清理。 */
function canCleanupDetection(cleanupPath?: string, cleanupEnvKey?: string): boolean {
  return Boolean(cleanupEnvKey) || Boolean(cleanupPath && isCleanupAllowedPath(cleanupPath))
}

/** 生成稳定检测 ID；渲染层用它关联清理结果与确认对话框。 */
function buildDetection(input: Omit<DetectedEnvironment, 'id'>): DetectedEnvironment {
  return {
    ...input,
    id: `${input.tool}:${input.kind}:${input.source}:${input.path}`,
  }
}

/**
 * 检测 Node 的模板目标、nvm 根、npm 全局前缀和 PATH 可执行文件。
 * 只收集事实；是否支持清理由 cleanupPath/环境变量决定。
 */
async function detectNodeEnvironment(
  values: Record<string, Primitive>,
  executableLookupCache?: Map<string, string | undefined>,
): Promise<DetectedEnvironment[]> {
  const detections: DetectedEnvironment[] = []
  // 模板显式配置的安装根优先于环境变量，代表本次任务真正会写入的位置。
  const installRootDir =
    typeof values.installRootDir === 'string'
      ? values.installRootDir
      : typeof values['frontend.installRootDir'] === 'string'
        ? values['frontend.installRootDir']
        : undefined

  if (installRootDir && (await pathExists(installRootDir))) {
    detections.push(
      buildDetection({
        tool: 'node',
        kind: 'managed_root',
        path: installRootDir,
        source: 'frontend.installRootDir',
        cleanupSupported: isCleanupAllowedPath(installRootDir),
        cleanupPath: installRootDir,
      }),
    )
  }

  // nvm/npm 的持久化变量可能指向不同层级的管理器目录，分别展示并各自清理。
  if (process.env.NVM_DIR) {
    detections.push(
      buildDetection({
        tool: 'node',
        kind: 'manager_root',
        path: process.env.NVM_DIR,
        source: 'NVM_DIR',
        cleanupSupported: canCleanupDetection(process.env.NVM_DIR, 'NVM_DIR'),
        cleanupPath: process.env.NVM_DIR,
        cleanupEnvKey: 'NVM_DIR',
      }),
    )
  }

  if (process.env.NVM_HOME) {
    detections.push(
      buildDetection({
        tool: 'node',
        kind: 'manager_root',
        path: process.env.NVM_HOME,
        source: 'NVM_HOME',
        cleanupSupported: canCleanupDetection(process.env.NVM_HOME, 'NVM_HOME'),
        cleanupPath: process.env.NVM_HOME,
        cleanupEnvKey: 'NVM_HOME',
      }),
    )
  }

  if (process.env.npm_config_prefix) {
    detections.push(
      buildDetection({
        tool: 'node',
        kind: 'global_prefix',
        path: process.env.npm_config_prefix,
        source: 'npm_config_prefix',
        cleanupSupported: canCleanupDetection(process.env.npm_config_prefix, 'npm_config_prefix'),
        cleanupPath: process.env.npm_config_prefix,
        cleanupEnvKey: 'npm_config_prefix',
      }),
    )
  }

  // PATH 只提供“当前实际可执行文件”的事实，回滚/清理仍由 infer* 和安全校验决定。
  const nodeExecutable = await findExecutable(['node'], executableLookupCache)
  if (nodeExecutable) {
    detections.push(
      buildDetection({
        tool: 'node',
        kind: 'runtime_executable',
        path: nodeExecutable,
        source: 'PATH',
        cleanupSupported: canCleanupDetection(nodeExecutable),
        cleanupPath: nodeExecutable,
      }),
    )
  }

  return detections
}

/** 检测 Java 的模板目标、SDKMAN、JAVA_HOME 与 PATH 中的 java。 */
async function detectJavaEnvironment(
  values: Record<string, Primitive>,
  executableLookupCache?: Map<string, string | undefined>,
): Promise<DetectedEnvironment[]> {
  const detections: DetectedEnvironment[] = []

  // 任务模板目录、SDKMAN 管理器和 JAVA_HOME 都属于可展示的 Java 来源。
  const installRootDir =
    typeof values.installRootDir === 'string'
      ? values.installRootDir
      : typeof values['java.installRootDir'] === 'string'
        ? values['java.installRootDir']
        : undefined

  if (installRootDir && (await pathExists(installRootDir))) {
    detections.push(
      buildDetection({
        tool: 'java',
        kind: 'managed_root',
        path: installRootDir,
        source: 'java.installRootDir',
        cleanupSupported: isCleanupAllowedPath(installRootDir),
        cleanupPath: installRootDir,
      }),
    )
  }

  if (process.env.SDKMAN_DIR) {
    // SDKMAN 的 candidates/java 比 candidates 更具体；优先展示实际 Java 根。
    const sdkmanJavaPath = await firstExistingPath(
      join(process.env.SDKMAN_DIR, 'candidates', 'java'),
      join(process.env.SDKMAN_DIR, 'candidates'),
    )

    if (sdkmanJavaPath) {
      detections.push(
        buildDetection({
          tool: 'java',
          kind: 'manager_root',
          path: sdkmanJavaPath,
          source: 'SDKMAN_DIR',
          cleanupSupported: canCleanupDetection(sdkmanJavaPath),
          cleanupPath: sdkmanJavaPath,
        }),
      )
    }
  }

  if (process.env.JAVA_HOME) {
    detections.push(
      buildDetection({
        tool: 'java',
        kind: 'runtime_home',
        path: process.env.JAVA_HOME,
        source: 'JAVA_HOME',
        cleanupSupported: canCleanupDetection(process.env.JAVA_HOME, 'JAVA_HOME'),
        cleanupPath: process.env.JAVA_HOME,
        cleanupEnvKey: 'JAVA_HOME',
      }),
    )
  }

  // PATH 上的 java 可能与 JAVA_HOME 不同，保留为独立检测项供用户辨析。
  const javaExecutable = await findExecutable(['java'], executableLookupCache)
  if (javaExecutable) {
    detections.push(
      buildDetection({
        tool: 'java',
        kind: 'runtime_executable',
        path: javaExecutable,
        source: 'PATH',
        cleanupSupported: canCleanupDetection(javaExecutable),
        cleanupPath: javaExecutable,
      }),
    )
  }

  return detections
}

/** 检测 Python 的模板目标、虚拟环境/Conda/pyenv 与 PATH 可执行文件。 */
async function detectPythonEnvironment(
  values: Record<string, Primitive>,
  executableLookupCache?: Map<string, string | undefined>,
): Promise<DetectedEnvironment[]> {
  const detections: DetectedEnvironment[] = []

  // 先记录模板目标，再补充虚拟环境、pyenv、conda 和 PATH 发现。
  const installRootDir =
    typeof values.installRootDir === 'string'
      ? values.installRootDir
      : typeof values['python.installRootDir'] === 'string'
        ? values['python.installRootDir']
        : undefined

  if (installRootDir && (await pathExists(installRootDir))) {
    detections.push(
      buildDetection({
        tool: 'python',
        kind: 'managed_root',
        path: installRootDir,
        source: 'python.installRootDir',
        cleanupSupported: isCleanupAllowedPath(installRootDir),
        cleanupPath: installRootDir,
      }),
    )
  }

  for (const envKey of ['VIRTUAL_ENV', 'PYENV_ROOT', 'CONDA_PREFIX'] as const) {
    // 每个变量只在存在时生成检测项，避免把空环境变量当作可清理对象。
    const envPath = process.env[envKey]
    if (!envPath) {
      continue
    }

    detections.push(
      buildDetection({
        tool: 'python',
        kind: envKey === 'PYENV_ROOT' ? 'manager_root' : 'virtual_env',
        path: envPath,
        source: envKey,
        cleanupSupported: canCleanupDetection(envPath, envKey),
        cleanupPath: envPath,
        cleanupEnvKey: envKey,
      }),
    )
  }

  const pythonExecutable = await findExecutable(['python3', 'python', 'py'], executableLookupCache)
  if (pythonExecutable) {
    detections.push(
      buildDetection({
        tool: 'python',
        kind: 'runtime_executable',
        path: pythonExecutable,
        source: 'PATH',
        cleanupSupported: canCleanupDetection(pythonExecutable),
        cleanupPath: pythonExecutable,
      }),
    )
  }

  return detections
}

/** 检测 Git 的模板目标、GIT_HOME、Scoop 包根与 PATH 可执行文件。 */
async function detectGitEnvironment(
  values: Record<string, Primitive>,
  executableLookupCache?: Map<string, string | undefined>,
): Promise<DetectedEnvironment[]> {
  const detections: DetectedEnvironment[] = []

  // 模板安装根是可清理范围；GIT_HOME 与 Scoop 根代表已有安装来源。
  const installRootDir =
    typeof values.installRootDir === 'string'
      ? values.installRootDir
      : typeof values['git.installRootDir'] === 'string'
        ? values['git.installRootDir']
        : undefined

  if (installRootDir && (await pathExists(installRootDir))) {
    detections.push(
      buildDetection({
        tool: 'git',
        kind: 'managed_root',
        path: installRootDir,
        source: 'git.installRootDir',
        cleanupSupported: isCleanupAllowedPath(installRootDir),
        cleanupPath: installRootDir,
      }),
    )
  }

  for (const envKey of ['GIT_HOME', 'SCOOP'] as const) {
    const envPath = process.env[envKey]
    if (!envPath) {
      continue
    }

    // Scoop 根需要下钻到 apps/git，清理时不能把整个共享 Scoop 目录纳入范围。
    const resolvedGitPath =
      envKey === 'SCOOP' ? await firstExistingPath(resolveScoopGitPath(envPath)) : envPath
    if (!resolvedGitPath) {
      continue
    }
    const cleanupEnvKey = envKey === 'SCOOP' && resolvedGitPath !== envPath ? undefined : envKey

    detections.push(
      buildDetection({
        tool: 'git',
        kind: 'manager_root',
        path: resolvedGitPath,
        source: envKey,
        cleanupSupported:
          envKey === 'SCOOP'
            ? canCleanupDetection(resolvedGitPath) || isScoopManagedPath(resolvedGitPath)
            : canCleanupDetection(resolvedGitPath, cleanupEnvKey),
        cleanupPath: resolvedGitPath,
        cleanupEnvKey,
      }),
    )
  }

  const gitExecutable = await findExecutable(['git'], executableLookupCache)
  if (gitExecutable) {
    detections.push(
      buildDetection({
        tool: 'git',
        kind: 'runtime_executable',
        path: gitExecutable,
        source: 'PATH',
        cleanupSupported: canCleanupDetection(gitExecutable),
        cleanupPath: gitExecutable,
      }),
    )
  }

  return detections
}

/** 检测 MySQL 的模板目标、MYSQL_HOME 与 PATH 可执行文件。 */
async function detectMysqlEnvironment(
  values: Record<string, Primitive>,
  executableLookupCache?: Map<string, string | undefined>,
): Promise<DetectedEnvironment[]> {
  const detections: DetectedEnvironment[] = []
  // MySQL 数据目录由服务层另行检测；这里先收集安装与管理器位置。
  const installRootDir =
    typeof values.installRootDir === 'string'
      ? values.installRootDir
      : typeof values['mysql.installRootDir'] === 'string'
        ? values['mysql.installRootDir']
        : undefined

  if (installRootDir && (await pathExists(installRootDir))) {
    detections.push(
      buildDetection({
        tool: 'mysql',
        kind: 'managed_root',
        path: installRootDir,
        source: 'mysql.installRootDir',
        cleanupSupported: isCleanupAllowedPath(installRootDir),
        cleanupPath: installRootDir,
      }),
    )
  }

  if (process.env.MYSQL_HOME) {
    detections.push(
      buildDetection({
        tool: 'mysql',
        kind: 'runtime_home',
        path: process.env.MYSQL_HOME,
        source: 'MYSQL_HOME',
        cleanupSupported: canCleanupDetection(process.env.MYSQL_HOME, 'MYSQL_HOME'),
        cleanupPath: process.env.MYSQL_HOME,
        cleanupEnvKey: 'MYSQL_HOME',
      }),
    )
  }

  // 服务端和客户端任一在 PATH 上都能说明系统已有 MySQL；二者只需展示首项。
  const mysqlExecutable = await findExecutable(['mysql', 'mysqld'], executableLookupCache)
  if (mysqlExecutable) {
    detections.push(
      buildDetection({
        tool: 'mysql',
        kind: 'runtime_executable',
        path: mysqlExecutable,
        source: 'PATH',
        cleanupSupported: canCleanupDetection(mysqlExecutable),
        cleanupPath: mysqlExecutable,
      }),
    )
  }

  return detections
}

/** 检测 Redis/Memurai 的模板目标、REDIS_HOME 与 PATH 可执行文件。 */
async function detectRedisEnvironment(
  values: Record<string, Primitive>,
  executableLookupCache?: Map<string, string | undefined>,
): Promise<DetectedEnvironment[]> {
  const detections: DetectedEnvironment[] = []
  // 先识别任务目标与 REDIS_HOME，再按平台补充 Redis/Memurai 可执行文件。
  const installRootDir =
    typeof values.installRootDir === 'string'
      ? values.installRootDir
      : typeof values['redis.installRootDir'] === 'string'
        ? values['redis.installRootDir']
        : undefined

  if (installRootDir && (await pathExists(installRootDir))) {
    detections.push(
      buildDetection({
        tool: 'redis',
        kind: 'managed_root',
        path: installRootDir,
        source: 'redis.installRootDir',
        cleanupSupported: isCleanupAllowedPath(installRootDir),
        cleanupPath: installRootDir,
      }),
    )
  }

  if (process.env.REDIS_HOME) {
    detections.push(
      buildDetection({
        tool: 'redis',
        kind: 'runtime_home',
        path: process.env.REDIS_HOME,
        source: 'REDIS_HOME',
        cleanupSupported: canCleanupDetection(process.env.REDIS_HOME, 'REDIS_HOME'),
        cleanupPath: process.env.REDIS_HOME,
        cleanupEnvKey: 'REDIS_HOME',
      }),
    )
  }

  const redisExecutable = await findExecutable(
    // Windows 直装实际是 Memurai，需要同时识别其 server/cli 名称。
    process.platform === 'win32'
      ? ['redis-server', 'redis-cli', 'memurai', 'memurai-cli']
      : ['redis-server', 'redis-cli'],
    executableLookupCache,
  )
  if (redisExecutable) {
    detections.push(
      buildDetection({
        tool: 'redis',
        kind: 'runtime_executable',
        path: redisExecutable,
        source: 'PATH',
        cleanupSupported: canCleanupDetection(redisExecutable),
        cleanupPath: redisExecutable,
      }),
    )
  }

  return detections
}

/** 检测 Maven 的模板目标、MAVEN_HOME/M2_HOME、Scoop 包根与 PATH 可执行文件。 */
async function detectMavenEnvironment(
  values: Record<string, Primitive>,
  executableLookupCache?: Map<string, string | undefined>,
): Promise<DetectedEnvironment[]> {
  const detections: DetectedEnvironment[] = []
  // MAVEN_HOME 与历史 M2_HOME 均可能生效，任务安装根单独作为可清理目标。
  const installRootDir =
    typeof values.installRootDir === 'string'
      ? values.installRootDir
      : typeof values['maven.installRootDir'] === 'string'
        ? values['maven.installRootDir']
        : undefined

  if (installRootDir && (await pathExists(installRootDir))) {
    detections.push(
      buildDetection({
        tool: 'maven',
        kind: 'managed_root',
        path: installRootDir,
        source: 'maven.installRootDir',
        cleanupSupported: isCleanupAllowedPath(installRootDir),
        cleanupPath: installRootDir,
      }),
    )
  }

  for (const envKey of ['MAVEN_HOME', 'M2_HOME'] as const) {
    const envPath = process.env[envKey]
    if (!envPath) {
      continue
    }

    detections.push(
      buildDetection({
        tool: 'maven',
        kind: 'runtime_home',
        path: envPath,
        source: envKey,
        cleanupSupported: canCleanupDetection(envPath, envKey),
        cleanupPath: envPath,
        cleanupEnvKey: envKey,
      }),
    )
  }

  if (process.platform === 'win32' && process.env.SCOOP) {
    // Scoop 只暴露 apps/maven 包目录，绝不把整个 Scoop 根当作 Maven 清理目标。
    const scoopMavenPath = await firstExistingPath(
      resolveScoopPackagePath(process.env.SCOOP, 'maven'),
    )
    if (scoopMavenPath) {
      detections.push(
        buildDetection({
          tool: 'maven',
          kind: 'manager_root',
          path: scoopMavenPath,
          source: 'SCOOP',
          cleanupSupported:
            canCleanupDetection(scoopMavenPath) || isScoopManagedPath(scoopMavenPath),
          cleanupPath: scoopMavenPath,
        }),
      )
    }
  }

  const mavenExecutable = await findExecutable(['mvn'], executableLookupCache)
  if (mavenExecutable) {
    detections.push(
      buildDetection({
        tool: 'maven',
        kind: 'runtime_executable',
        path: mavenExecutable,
        source: 'PATH',
        cleanupSupported: canCleanupDetection(mavenExecutable),
        cleanupPath: mavenExecutable,
      }),
    )
  }

  return detections
}

/**
 * 决定模板需要检测哪些工具。
 *
 * 优先使用模板显式 `checks`；未声明时按插件 ID 推导，保持旧模板可用。
 * 只返回本应用支持检测的七个工具，未知 check 由插件自身负责。
 */
function resolveEnvironmentTargets(template: ResolvedTemplate): EnvironmentTool[] {
  const configuredChecks = template.checks.filter((check): check is EnvironmentTool =>
    SUPPORTED_ENVIRONMENT_CHECKS.has(check as EnvironmentTool),
  )

  if (configuredChecks.length > 0) {
    return configuredChecks
  }

  const targets: EnvironmentTool[] = []

  if (template.plugins.some((plugin) => plugin.pluginId === 'node-env')) {
    targets.push('node')
  }

  if (template.plugins.some((plugin) => plugin.pluginId === 'java-env')) {
    targets.push('java')
  }

  if (template.plugins.some((plugin) => plugin.pluginId === 'python-env')) {
    targets.push('python')
  }

  if (template.plugins.some((plugin) => plugin.pluginId === 'git-env')) {
    targets.push('git')
  }

  if (template.plugins.some((plugin) => plugin.pluginId === 'mysql-env')) {
    targets.push('mysql')
  }

  if (template.plugins.some((plugin) => plugin.pluginId === 'redis-env')) {
    targets.push('redis')
  }

  if (template.plugins.some((plugin) => plugin.pluginId === 'maven-env')) {
    targets.push('maven')
  }

  return targets
}

/**
 * 检测模板涉及的全部工具，并关联数据库服务目录。
 *
 * 同一工具可能有多个检测项（模板目录、管理器、PATH），全部返回供 UI 展示；
 * 共享一个 PATH 查找缓存，避免每个工具重复扫描目录。
 */
export async function detectTemplateEnvironments(
  template: ResolvedTemplate,
  values: Record<string, Primitive>,
): Promise<DetectedEnvironment[]> {
  const executableLookupCache = new Map<string, string | undefined>()
  const detectionParams = (pluginId: string) => {
    // 把模板字段映射为插件参数，并通过安装路径解析器得到“本次会使用的”根目录，
    // 使“已存在环境”检测能识别模板自定义安装目录。
    const params = mapTemplateValuesToPluginParams(pluginId, values)
    const installPath = collectPluginInstallPaths(pluginId, params, currentAppPlatform())[0]
    return { ...params, installRootDir: installPath ?? null }
  }

  const detections = await Promise.all(
    resolveEnvironmentTargets(template).map(async (target) => {
      if (target === 'node') {
        const detectionValues =
          template.id === 'node-template' ? detectionParams('node-env') : values
        return detectNodeEnvironment(detectionValues, executableLookupCache)
      }

      if (target === 'java') {
        const detectionValues = detectionParams('java-env')
        return detectJavaEnvironment(detectionValues, executableLookupCache)
      }

      if (target === 'python') {
        const detectionValues = detectionParams('python-env')
        return detectPythonEnvironment(detectionValues, executableLookupCache)
      }

      if (target === 'git') {
        const detectionValues = detectionParams('git-env')
        return detectGitEnvironment(detectionValues, executableLookupCache)
      }

      if (target === 'mysql') {
        const detectionValues = detectionParams('mysql-env')
        return detectMysqlEnvironment(detectionValues, executableLookupCache)
      }

      if (target === 'redis') {
        const detectionValues = detectionParams('redis-env')
        return detectRedisEnvironment(detectionValues, executableLookupCache)
      }

      if (target === 'maven') {
        const detectionValues = detectionParams('maven-env')
        return detectMavenEnvironment(detectionValues, executableLookupCache)
      }

      return []
    }),
  )

  if (process.platform === 'linux') {
    const binaries: Partial<Record<EnvironmentTool, string[]>> = {
      git: ['/usr/bin/git'],
      mysql: ['/usr/bin/mysql'],
      redis: ['/usr/bin/redis-server', '/usr/bin/redis-cli'],
      maven: ['/usr/bin/mvn', '/usr/share/maven/bin/mvn'],
    }
    for (const group of detections)
      for (let index = 0; index < group.length; index++) {
        const detection = group[index]
        if (
          values[`${detection.tool}.${detection.tool}Manager`] === 'package' &&
          detection.kind === 'runtime_executable' &&
          binaries[detection.tool]?.includes(detection.path)
        ) {
          group[index] = buildDetection({
            ...detection,
            source: 'apt',
            cleanupSupported: true,
            cleanupPath: detection.path,
          })
        }
      }
  }

  for (const tool of ['mysql', 'redis'] as const) {
    // 数据库数据目录中的服务状态会提供真实 server/client 路径；
    // 若某个检测项包含这些二进制，给它附加 serviceDataDir，清理时可先停服务。
    const dataDir = values[`${tool}.dataDir`]
    const service = typeof dataDir === 'string' ? await readDatabaseService(dataDir) : undefined
    if (service?.tool === tool) {
      const binaries = await Promise.all(
        [service.serverPath, service.clientPath].map(
          async (path) => (await resolveExistingRealPath(path)) ?? path,
        ),
      )
      for (const group of detections)
        for (const detection of group) {
          if (detection.tool !== tool) continue
          const root =
            (await resolveExistingRealPath(detection.cleanupPath ?? detection.path)) ??
            detection.path
          if (
            binaries.some((binary) => {
              const suffix = relative(root, binary)
              return (
                suffix === '' ||
                (!isAbsolute(suffix) && suffix !== '..' && !suffix.startsWith(`..${sep}`))
              )
            })
          )
            detection.serviceDataDir = service.dataDir
        }
      detections.push([
        buildDetection({
          tool,
          kind: 'managed_root',
          path: service.dataDir,
          source: `${tool}.dataDir`,
          cleanupPath: service.dataDir,
          cleanupSupported: isCleanupAllowedPath(service.dataDir),
        }),
      ])
    }
  }
  return uniqueDetections(detections.flat())
}

/** 清理调用选项；dry-run 只生成计划，不写入文件或操作系统状态。 */
type CleanupOptions = {
  dryRun?: boolean
}

/** 根据清理计划生成 dry-run 结果；不触碰任何文件/进程。 */
function buildDryRunCleanupResult(plan: CleanupPlan): CleanupEnvironmentResult {
  const parts = [
    `run ${plan.commands.length} cleanup command(s)`,
    `remove ${plan.removePaths.length} path(s)`,
    `clear ${plan.clearEnvKeys.length} env key(s)`,
  ]

  return {
    detectionId: plan.detection.id,
    executionMode: 'dry_run',
    message: `Dry-run cleanup plan: would ${parts.join(', ')}`,
    executedCommands: [],
    plannedRemovePaths: plan.removePaths,
    plannedEnvKeys: plan.clearEnvKeys,
    plannedCommands: plan.commands,
  }
}

/**
 * 执行单个环境的清理。
 *
 * 真跑按顺序：停止数据库 -> 撤销自启 -> 官方卸载命令 -> 删除路径 ->
 * 清理环境变量 -> 清理 profile。路径删除失败会区分权限错误并尝试一次提权；
 * 其他错误继续清理剩余资源，最后把聚合错误抛出，避免静默忽略部分失败。
 */
export async function cleanupDetectedEnvironment(
  detection: DetectedEnvironment,
  options: CleanupOptions = {},
): Promise<CleanupEnvironmentResult> {
  if (!detection.cleanupSupported) {
    // cleanupSupported 来自检测器，不允许 UI 伪造一个 detection 绕过。
    throw new Error(`Cleanup is not supported for ${detection.path}`)
  }

  const plan = await buildCleanupPlan(detection)
  // 只清理附带的环境变量不算完成清理：路径受保护时要明确失败，而不是报告成功。
  const canExecute =
    plan.commands.length > 0 || plan.removePaths.length > 0 || Boolean(detection.cleanupEnvKey)

  if (!canExecute) {
    throw new Error(`Cleanup is not supported for ${detection.path}`)
  }

  if (options.dryRun) {
    return buildDryRunCleanupResult(plan)
  }

  await stopDatabasesInPaths(plan.trackedPaths)
  await removeDatabaseAutostartsInPaths(plan.trackedPaths)
  const commandErrors = await runCleanupCommands(plan.commands)
  const removedPaths: string[] = []
  const removalErrors: Array<{ path: string; error: string }> = []
  const platform = currentAppPlatform()

  for (const removePath of plan.removePaths) {
    // 记录清理前是否存在，避免把“本来不存在”报告为已删除。
    const existedBeforeCleanup = await pathExists(removePath)
    try {
      await rm(removePath, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 })
    } catch (error) {
      if (!isPermissionError(error)) {
        removalErrors.push({
          path: removePath,
          error: error instanceof Error ? error.message : String(error),
        })
        continue
      }

      try {
        await executePlatformCommandWithElevationFallback(
          buildRemovePathCommand(removePath, platform),
          platform,
        )
      } catch (elevatedError) {
        removalErrors.push({
          path: removePath,
          error: elevatedError instanceof Error ? elevatedError.message : String(elevatedError),
        })
        continue
      }
    }

    if (existedBeforeCleanup) {
      removedPaths.push(removePath)
    }
  }

  for (const envKey of plan.clearEnvKeys) {
    // 先写持久化配置，再删除当前进程变量；这样即使写 profile 失败，
    // 当前会话也不会继续误用待清理的路径。
    await clearPersistedEnvKey({
      key: envKey,
      platform: currentAppPlatform(),
    })
    delete process.env[envKey]
  }

  await cleanUnixProfiles(plan.profileSubstrings, plan.condaInitRoots)

  if (commandErrors.length > 0 || removalErrors.length > 0) {
    // 环境变量/profile 已经尽可能清理；把命令和路径错误合并抛出供事务层展示。
    throw new Error([...commandErrors, ...removalErrors].map((error) => error.error).join(' | '))
  }

  const messageParts = []
  if (plan.commands.length > 0) {
    messageParts.push(`ran ${plan.commands.length} cleanup command(s)`)
  }
  if (removedPaths.length > 0) {
    messageParts.push(`removed ${removedPaths.join(', ')}`)
  }
  if (plan.clearEnvKeys.length > 0) {
    messageParts.push(`cleared ${plan.clearEnvKeys.join(', ')}`)
  }

  return {
    detectionId: detection.id,
    executionMode: 'real_run',
    message: `Cleaned ${messageParts.join(' and ')}`,
    removedPath: removedPaths[0],
    clearedEnvKey: plan.clearEnvKeys[0],
    executedCommands: plan.commands,
    plannedRemovePaths: plan.removePaths,
    plannedEnvKeys: plan.clearEnvKeys,
    plannedCommands: plan.commands,
  }
}

/**
 * 批量清理多个检测项。
 *
 * 先统一停止本次涉及的所有数据库，避免后续逐个清理时反复停止/启动；
 * 单项失败记录但不阻止其他环境。真实清理返回不含 snapshotId，快照由 IPC 层创建。
 */
export async function cleanupDetectedEnvironments(
  detections: DetectedEnvironment[],
  options: CleanupOptions = {},
): Promise<Omit<CleanupTransactionResult, 'snapshotId'>> {
  const results: CleanupEnvironmentResult[] = []
  const errors: Array<{ path: string; error: string }> = []

  if (!options.dryRun) await stopDatabasesInPaths(await collectCleanupTrackedPaths(detections))

  for (const detection of detections) {
    try {
      results.push(await cleanupDetectedEnvironment(detection, options))
    } catch (error) {
      errors.push({
        path: detection.path,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }

  if (options.dryRun) {
    return {
      executionMode: 'dry_run',
      results,
      errors,
      message:
        errors.length > 0
          ? `Dry-run cleanup plan prepared for ${results.length} environment(s) with ${errors.length} error(s)`
          : `Dry-run cleanup plan prepared for ${results.length} environment(s)`,
    }
  }

  return {
    executionMode: 'real_run',
    results,
    errors,
    message:
      errors.length > 0
        ? `Cleaned ${results.length} environment(s) with ${errors.length} error(s)`
        : `Successfully cleaned ${results.length} environment(s)`,
  }
}

/**
 * 汇总批量清理将触及的路径，供清理前快照使用。
 *
 * 与真正删除的 removePaths 不完全相同：这里包含被跟踪但可能由命令卸载的
 * 安装根，确保回滚快照能覆盖整个安装状态。受保护路径已由 buildCleanupPlan 过滤。
 */
export async function collectCleanupTrackedPaths(
  detections: DetectedEnvironment[],
): Promise<string[]> {
  const trackedPaths = await Promise.all(detections.map((detection) => buildCleanupPlan(detection)))
  return uniqueStrings(
    trackedPaths.flatMap((plan) =>
      plan.trackedPaths.filter((trackedPath) => trackedPath.length > 0),
    ),
  )
}
