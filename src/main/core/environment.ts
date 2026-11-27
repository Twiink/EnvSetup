/**
 * 探测已安装工具链，并整理成渲染层可消费的环境快照。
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
import { readDatabaseService, stopDatabasesInPaths, removeDatabaseAutostartsInPaths } from './databaseService'
import { nativePythonCleanup } from './nativePython'
import { mapTemplateValuesToPluginParams } from './template'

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

function uniqueStrings(values: Array<string | undefined>): string[] {
  return [
    ...new Set(
      values.filter((value): value is string => typeof value === 'string' && value.length > 0),
    ),
  ]
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function lastPathSegment(targetPath: string): string {
  return targetPath.split(/[/\\]/).filter(Boolean).pop()?.toLowerCase() ?? ''
}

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

function quotePosixShell(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`
}

function isJenvShimPath(targetPath: string): boolean {
  const normalizedPath = resolve(targetPath).toLowerCase()
  const separator = process.platform === 'win32' ? '\\' : '/'
  return (
    normalizedPath.includes(`${separator}jenv${separator}shims${separator}java`) ||
    normalizedPath.includes(`${separator}.jenv${separator}shims${separator}java`)
  )
}

function isPyenvShimPath(targetPath: string): boolean {
  const normalizedPath = resolve(targetPath).toLowerCase()
  const separator = process.platform === 'win32' ? '\\' : '/'
  return (
    normalizedPath.includes(`${separator}pyenv${separator}shims${separator}python`) ||
    normalizedPath.includes(`${separator}.pyenv${separator}shims${separator}python`)
  )
}

function isNvmManagedPath(targetPath: string): boolean {
  const normalizedPath = resolve(targetPath).toLowerCase()
  const separator = process.platform === 'win32' ? '\\' : '/'
  return normalizedPath.includes(`${separator}nvm`) || normalizedPath.includes(`${separator}.nvm`)
}

function isSdkmanManagedPath(targetPath: string): boolean {
  return resolve(targetPath).toLowerCase().includes('sdkman')
}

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

async function resolveMemuraiRedisRoot(targetPath: string): Promise<string | undefined> {
  if (process.platform !== 'win32') {
    return undefined
  }

  const normalizedPath = resolve(targetPath)
  const fileName = normalizedPath.split(/[/\\]/).pop()?.toLowerCase() ?? ''

  if (
    fileName === 'memurai.exe' ||
    fileName === 'memurai-cli.exe' ||
    fileName === 'redis-server.exe' ||
    fileName === 'redis-cli.exe'
  ) {
    return dirname(normalizedPath)
  }

  if (
    (await pathExists(join(normalizedPath, 'memurai.exe'))) ||
    (await pathExists(join(normalizedPath, 'memurai-cli.exe')))
  ) {
    return normalizedPath
  }

  return undefined
}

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

function buildJenvRootCandidate(): string {
  return join(homedir(), '.jenv')
}

function buildPyenvRootCandidate(): string {
  return join(homedir(), '.pyenv')
}

function buildNvmRootCandidate(): string {
  return join(homedir(), '.nvm')
}

function isScoopManagedPath(targetPath: string): boolean {
  if (process.platform !== 'win32') {
    return false
  }

  return resolve(targetPath).toLowerCase().includes('\\scoop\\')
}

function isNestedCondaEnv(targetPath: string): boolean {
  const normalizedPath = resolve(targetPath).toLowerCase()
  return process.platform === 'win32'
    ? normalizedPath.includes('\\envs\\')
    : normalizedPath.includes('/envs/')
}

type HomebrewKeg = {
  prefix: string
  formula: string
  kegDir: string
}

const HOMEBREW_KNOWN_PREFIXES = ['/opt/homebrew', '/usr/local', '/usr/local/Homebrew']
const HOMEBREW_FORMULA_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._+-]*(?:@[A-Za-z0-9._+-]+)?$/

// 只认 <prefix>/Cellar/<formula>/<version>/... 布局，/usr/bin/git、~/bin/mvn 这类路径不算 Homebrew 安装。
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

function resolveScoopPackagePath(scoopRoot: string, packageName: string): string {
  const normalizedPath = resolve(scoopRoot)
  const lowerPath = normalizedPath.toLowerCase()
  return lowerPath.endsWith(`\\apps\\${packageName}`) || lowerPath.endsWith(`/apps/${packageName}`)
    ? normalizedPath
    : join(normalizedPath, 'apps', packageName)
}

function resolveScoopGitPath(scoopRoot: string): string {
  return resolveScoopPackagePath(scoopRoot, 'git')
}

function resolveSdkmanJavaPath(sdkmanPath: string): string {
  const normalizedPath = resolve(sdkmanPath)
  const javaSuffix = join('candidates', 'java')
  return normalizedPath.endsWith(javaSuffix)
    ? normalizedPath
    : join(normalizedPath, 'candidates', 'java')
}

// 卸载失败时命令返回非零，清理流程随之中止，不再手动删除 keg，避免破坏依赖它的其他 formula。
function buildHomebrewFormulaCleanupCommand(keg: HomebrewKeg): string {
  const formula = quotePosixShell(keg.formula)
  return [
    `BREW_BIN=${quotePosixShell(join(keg.prefix, 'bin', 'brew'))}`,
    'if [ ! -x "$BREW_BIN" ]; then BREW_BIN="$(command -v brew || true)"; fi',
    'if [ -z "$BREW_BIN" ]; then echo \'Homebrew executable not found.\' >&2; exit 1; fi',
    `if "$BREW_BIN" list --versions ${formula} >/dev/null 2>&1; then HOMEBREW_NO_AUTO_UPDATE=1 "$BREW_BIN" uninstall --formula ${formula}; fi`,
  ].join('; ')
}

function buildResolveScoopCommand(): string {
  return "$scoop = $null; $candidate = Join-Path $env:USERPROFILE 'scoop\\shims\\scoop.cmd'; if (Test-Path $candidate) { $scoop = $candidate }; if (-not $scoop) { $scoop = Get-Command 'scoop.cmd' -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Path -First 1 }; if (-not $scoop) { $scoop = Get-Command 'scoop' -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Path -First 1 }; if ($scoop -and -not $env:SCOOP) { $env:SCOOP = Split-Path (Split-Path $scoop -Parent) -Parent }"
}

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

function buildScoopMysqlCleanupCommand(): string {
  return buildScoopPackageCleanupCommand('mysql', [
    'mysql.exe',
    'mysql.cmd',
    'mysqld.exe',
    'mysqld.cmd',
  ])
}

function buildScoopRedisCleanupCommand(): string {
  return buildScoopPackageCleanupCommand('redis', [
    'redis-server.exe',
    'redis-server.cmd',
    'redis-cli.exe',
    'redis-cli.cmd',
  ])
}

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

function buildScoopMavenCleanupCommand(): string {
  return buildScoopPackageCleanupCommand('maven', ['mvn.cmd'])
}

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

async function runCleanupCommands(
  commands: string[],
): Promise<Array<{ path: string; error: string }>> {
  const errors: Array<{ path: string; error: string }> = []
  const platform = (process.platform === 'win32' ? 'win32' : 'darwin') as 'win32' | 'darwin'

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

  addTrackedPaths(resolvedCleanupPath)
  if (detection.serviceDataDir) {
    addTrackedPaths(detection.serviceDataDir)
    addRemovePaths(detection.serviceDataDir)
  }

  if (detection.source.endsWith('.dataDir')) {
    addRemovePaths(resolvedCleanupPath)
    return buildPlan()
  }

  // Homebrew 安装交给 brew uninstall，不直接删除 Cellar 里的文件。
  const homebrewKeg = await resolveHomebrewKeg(resolvedCleanupPath)
  if (homebrewKeg) {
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
      addTrackedPaths(nvmRoot, nodeRoot)
      addRemovePaths(nvmRoot, nodeRoot, resolvedCleanupPath)
      addEnvKeys('NVM_DIR', 'NVM_HOME', 'NVM_SYMLINK', 'NVM_NODEJS_ORG_MIRROR', 'npm_config_prefix')
      addProfileSubstrings('nvm.sh', nvmRoot, buildNvmRootCandidate(), 'NVM_DIR', 'NVM_HOME')
    } else {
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
      const sdkmanRoot = javaCandidatesDir ? sdkmanRootCandidate : undefined
      const javaHome = inferJavaHomeFromExecutable(resolvedCleanupPath)
      addTrackedPaths(javaCandidatesDir, javaHome)
      addRemovePaths(javaCandidatesDir ?? resolvedCleanupPath, javaHome)
      addEnvKeys('SDKMAN_DIR', 'JAVA_HOME')
      addProfileSubstrings('sdkman-init.sh', sdkmanRoot, javaCandidatesDir, javaHome)
    } else if (detection.source === 'JAVA_HOME') {
      addRemovePaths(resolvedCleanupPath)
      addEnvKeys('JAVA_HOME')
      addProfileSubstrings(resolvedCleanupPath)
    } else if (isJenvShimPath(resolvedCleanupPath)) {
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
    const root = detection.kind === 'managed_root' ? resolvedCleanupPath : inferPythonInstallRootFromExecutable(resolvedCleanupPath)
    const native = root ? await nativePythonCleanup(root) : undefined
    if (native && root) {
      addTrackedPaths(root, ...native.links)
      addRemovePaths(root, ...native.links)
      addCommands(...native.commands)
      addProfileSubstrings(root)
      return buildPlan()
    }
    if (isPyenvShimPath(resolvedCleanupPath)) {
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
        addTrackedPaths(memuraiRoot)
        addRemovePaths(memuraiRoot, resolvedCleanupPath)
        addCommands(buildMemuraiRedisCleanupCommand(memuraiRoot))
      } else {
        addRemovePaths(resolvedCleanupPath)
      }
      addEnvKeys('REDIS_HOME')
      addProfileSubstrings(memuraiRoot, resolvedCleanupPath)
    } else if (memuraiRoot) {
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

async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await access(targetPath, constants.F_OK)
    return true
  } catch {
    return false
  }
}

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

async function listUnixProfilePaths(): Promise<string[]> {
  return UNIX_PROFILE_FILE_NAMES.map((target) => join(homedir(), target))
}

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

// 子串太短时容易误伤无关配置，路径类子串至少要有两级目录。
function isSpecificProfileSubstring(substring: string): boolean {
  if (substring.length < 4) {
    return false
  }

  if (!isAbsolutePlatformPath(substring)) {
    return true
  }

  return !isProtectedSystemPath(substring)
}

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

function condaInitBlockMatchesRoot(bodyLines: string[], condaRoots: string[]): boolean {
  const body = bodyLines.join('\n')
  return condaRoots.some((condaRoot) => lineReferencesPath(body, condaRoot))
}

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

async function resolveExistingRealPath(targetPath: string): Promise<string | undefined> {
  try {
    return await realpath(targetPath)
  } catch {
    return await firstExistingPath(targetPath)
  }
}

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

function splitExecutableCandidates(binary: string): string[] {
  if (process.platform === 'win32') {
    return [binary, `${binary}.exe`, `${binary}.cmd`, `${binary}.bat`]
  }

  return [binary]
}

function buildExecutableCacheKey(binaryNames: string[]): string {
  return [...binaryNames].sort().join('\u0000')
}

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

function canCleanupDetection(cleanupPath?: string, cleanupEnvKey?: string): boolean {
  return Boolean(cleanupEnvKey) || Boolean(cleanupPath && isCleanupAllowedPath(cleanupPath))
}

function buildDetection(input: Omit<DetectedEnvironment, 'id'>): DetectedEnvironment {
  return {
    id: `${input.tool}:${input.kind}:${input.source}:${input.path}`,
    ...input,
  }
}

async function detectNodeEnvironment(
  values: Record<string, Primitive>,
  executableLookupCache?: Map<string, string | undefined>,
): Promise<DetectedEnvironment[]> {
  const detections: DetectedEnvironment[] = []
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

async function detectJavaEnvironment(
  values: Record<string, Primitive>,
  executableLookupCache?: Map<string, string | undefined>,
): Promise<DetectedEnvironment[]> {
  const detections: DetectedEnvironment[] = []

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

async function detectPythonEnvironment(
  values: Record<string, Primitive>,
  executableLookupCache?: Map<string, string | undefined>,
): Promise<DetectedEnvironment[]> {
  const detections: DetectedEnvironment[] = []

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

async function detectGitEnvironment(
  values: Record<string, Primitive>,
  executableLookupCache?: Map<string, string | undefined>,
): Promise<DetectedEnvironment[]> {
  const detections: DetectedEnvironment[] = []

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

async function detectMysqlEnvironment(
  values: Record<string, Primitive>,
  executableLookupCache?: Map<string, string | undefined>,
): Promise<DetectedEnvironment[]> {
  const detections: DetectedEnvironment[] = []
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

async function detectRedisEnvironment(
  values: Record<string, Primitive>,
  executableLookupCache?: Map<string, string | undefined>,
): Promise<DetectedEnvironment[]> {
  const detections: DetectedEnvironment[] = []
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

async function detectMavenEnvironment(
  values: Record<string, Primitive>,
  executableLookupCache?: Map<string, string | undefined>,
): Promise<DetectedEnvironment[]> {
  const detections: DetectedEnvironment[] = []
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

export async function detectTemplateEnvironments(
  template: ResolvedTemplate,
  values: Record<string, Primitive>,
): Promise<DetectedEnvironment[]> {
  const executableLookupCache = new Map<string, string | undefined>()
  const detectionParams = (pluginId: string) => {
    const params = mapTemplateValuesToPluginParams(pluginId, values)
    const installPath = collectPluginInstallPaths(
      pluginId,
      params,
      process.platform === 'win32' ? 'win32' : 'darwin',
    )[0]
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

  for (const tool of ['mysql', 'redis'] as const) {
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

type CleanupOptions = {
  dryRun?: boolean
}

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

export async function cleanupDetectedEnvironment(
  detection: DetectedEnvironment,
  options: CleanupOptions = {},
): Promise<CleanupEnvironmentResult> {
  if (!detection.cleanupSupported) {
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
  const platform = (process.platform === 'win32' ? 'win32' : 'darwin') as 'win32' | 'darwin'

  for (const removePath of plan.removePaths) {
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
    await clearPersistedEnvKey({
      key: envKey,
      platform: (process.platform === 'win32' ? 'win32' : 'darwin') as 'win32' | 'darwin',
    })
    delete process.env[envKey]
  }

  await cleanUnixProfiles(plan.profileSubstrings, plan.condaInitRoots)

  if (commandErrors.length > 0 || removalErrors.length > 0) {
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
