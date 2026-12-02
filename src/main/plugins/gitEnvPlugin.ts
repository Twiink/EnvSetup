import { createDownloadReporter, reportInstallationPhase } from '../core/progress'
/**
 * Git 安装插件（官方 DMG/便携归档 + Homebrew/Scoop）。
 *
 * 直装流：
 * - macOS 挂载官方 DMG，展开 pkg payload 并复制到用户目录，避免系统安装；
 * - Windows 解压 Git for Windows tar.bz2，保持普通用户可卸载/可回滚。
 * 包管理器流安装 Homebrew/Scoop（若缺失），再安装 git；安装前记录已有包基线，
 * 避免回滚误删用户原有 Git。Scoop 首次 bootstrap 失败时会有限重试 7zip 依赖。
 */

import { buildGitEnvChanges, resolveGitInstallPaths } from '../core/platform'
import { downloadArtifacts, validateOfficialDownloads } from '../core/download'
import { execFileAsync } from '../core/exec'
import {
  DEFAULT_GIT_LINUX_VERSIONS,
  DEFAULT_GIT_MACOS_VERSIONS,
  DEFAULT_GIT_WINDOWS_VERSIONS,
} from '../core/gitVersions'
import { linuxPackageCommand } from '../core/linuxPackages'
import type {
  AppLocale,
  DownloadArtifact,
  DownloadResolvedArtifact,
  GitPluginParams,
  PluginExecutionInput,
  PluginInstallResult,
  PluginVerifyResult,
  TaskProgressEvent,
} from '../core/contracts'
import { DEFAULT_LOCALE } from '../../shared/locale'
import { checkpointInstall } from '../core/installCheckpoint'
import { preparePackageInstall } from '../core/packageInstall'

const GIT_MACOS_INSTALLER_BASE_URL = 'https://sourceforge.net/projects/git-osx-installer/files'
const HOMEBREW_INSTALL_URL = 'https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh'
const SCOOP_INSTALL_URL = 'https://get.scoop.sh'

/** 当前语言文案。 */
function translate(locale: AppLocale, text: { 'zh-CN': string; en: string }): string {
  return text[locale]
}

/** POSIX 单引号转义。 */
function quoteShell(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`
}

/** PowerShell 双引号转义。 */
function quotePowerShell(value: string): string {
  return `"${value.replace(/"/g, '""')}"`
}

/** 按工具查找下载缓存。 */
function resolveDownloadedArtifactPath(
  resolvedDownloads: DownloadResolvedArtifact[] | undefined,
  tool: DownloadArtifact['tool'],
): string | undefined {
  return resolvedDownloads?.find((item) => item.artifact.tool === tool)?.localPath
}

/** 记录阶段耗时。 */
function appendPhaseLog(logs: string[], phase: string, startedAt: number, detail?: string): void {
  const suffix = detail ? ` ${detail}` : ''
  logs.push(`phase=${phase} durationMs=${Date.now() - startedAt}${suffix}`)
}

/** 未显式选择版本时使用构建时验证过的平台默认版本。 */
function resolveDefaultGitVersion(platform: GitPluginParams['platform']): string {
  if (platform === 'linux') return DEFAULT_GIT_LINUX_VERSIONS[0]
  return platform === 'win32' ? DEFAULT_GIT_WINDOWS_VERSIONS[0] : DEFAULT_GIT_MACOS_VERSIONS[0]
}

/** 选择直装归档版本；包管理器流的公式/仓库决定实际版本，此值仅用于展示。 */
function resolveSelectedGitVersion(input: GitPluginParams): string {
  return input.gitVersion ?? resolveDefaultGitVersion(input.platform)
}

/** Git 的 Homebrew 公式名固定，独立函数便于路径规划与清理共享。 */
function resolveGitHomebrewFormula(_input: GitPluginParams): string {
  return 'git'
}

/** Scoop 中 Git 的包名固定，独立函数便于安装与卸载共享。 */
function resolveGitScoopPackage(_input: GitPluginParams): string {
  return 'git'
}

/** 官方 macOS 安装器只提供该命名规则的历史版本 DMG。 */
function buildGitMacosDmgFileName(version: string): string {
  return `git-${version}-intel-universal-mavericks.dmg`
}

/** 生成 git-osx-installer 官方 SourceForge 下载地址。 */
function buildGitMacosDmgUrl(version: string): string {
  return `${GIT_MACOS_INSTALLER_BASE_URL}/${buildGitMacosDmgFileName(version)}/download`
}

/** Git for Windows 的 tarball 命名包含 `.windows.1` 发布后缀。 */
function buildGitForWindowsArchiveFileName(version: string): string {
  return `Git-${version}-64-bit.tar.bz2`
}

/** 生成 Git for Windows 对应 tag 的官方 64 位 tarball 地址。 */
function buildGitForWindowsArchiveUrl(version: string): string {
  return `https://github.com/git-for-windows/git/releases/download/v${version}.windows.1/${buildGitForWindowsArchiveFileName(version)}`
}

/**
 * 构造 macOS Homebrew 定位片段。
 *
 * 先查 PATH，再回退两个标准前缀；不自动执行任何安装，调用方决定是否 bootstrap。
 */
function buildResolveHomebrewCommand(): string {
  return 'BREW_BIN="$(command -v brew || true)"; if [ -z "$BREW_BIN" ]; then for CANDIDATE in /opt/homebrew/bin/brew /usr/local/bin/brew; do if [ -x "$CANDIDATE" ]; then BREW_BIN="$CANDIDATE"; break; fi; done; fi'
}

/**
 * 构造 Scoop 定位片段并推导 `$env:SCOOP`。
 *
 * 兼容 PATH 中只有 scoop.cmd、默认 shims 目录以及自定义 SCOOP 根。
 */
function buildResolveScoopCommand(): string {
  return "$scoop = $null; $scoopRoot = if ($env:SCOOP) { $env:SCOOP } else { Join-Path $env:USERPROFILE 'scoop' }; $candidate = Join-Path $scoopRoot 'shims\\scoop.cmd'; if (Test-Path $candidate) { $scoop = $candidate }; if (-not $scoop) { $scoop = Get-Command 'scoop.cmd' -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Path -First 1 }; if (-not $scoop) { $scoop = Get-Command 'scoop' -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Path -First 1 }; if ($scoop -and -not $env:SCOOP) { $env:SCOOP = Split-Path (Split-Path $scoop -Parent) -Parent }"
}

/** 生成 `Get-ScoopGitPrefix`，用于验证卸载后 git 前缀是否真的消失。 */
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

/** 收集可能的 Scoop 根目录（设置值、shim 父级、默认用户目录），供卸载/校验使用。 */
function buildScoopGitRootCleanupCommand(): string {
  return [
    '$scoopRoots = @()',
    '$shimDir = Split-Path $scoop -Parent',
    '$scoopRoots += Split-Path $shimDir -Parent',
    'if ($env:SCOOP) { $scoopRoots += $env:SCOOP }',
    "$scoopRoots += Join-Path $env:USERPROFILE 'scoop'",
    '$scoopRoots = $scoopRoots | Select-Object -Unique',
  ].join('; ')
}

/**
 * 生成“强制清空整个 Scoop 根”的命令。
 *
 * 仅用于本次任务新建的 Scoop bootstrap 回滚；调用方必须通过 `removeScoopRoots`
 * 明确开启，默认清理只删除 apps/git 和 Git shim。
 */
function buildForceRemoveScoopRootsCommand(): string {
  return [
    'foreach ($r in $scoopRoots) {',
    'if (-not $r -or -not (Test-Path $r)) { continue }',
    'Remove-Item -LiteralPath $r -Recurse -Force -ErrorAction SilentlyContinue',
    'if (Test-Path $r) {',
    "& cmd.exe /d /c ('rd /s /q \"' + $r + '\"') *> $null",
    '}',
    '}',
  ].join('; ')
}

/**
 * 生成 Scoop Git 卸载/回滚命令。
 *
 * 默认保留 Scoop 根和其中的其他包；只有干净 bootstrap 的任务才允许删除整个
 * 新建根。卸载后再次探测 Git 前缀，未消失则报错而不是静默成功。
 */
function buildScoopGitUninstallCommand(options: { removeScoopRoots?: boolean } = {}): string {
  const setScoopEnvFallback =
    "if (-not $env:SCOOP) { $env:SCOOP = Join-Path $env:USERPROFILE 'scoop' }"
  const scoopRootCleanup = buildScoopGitRootCleanupCommand()
  const scoopRootForceRemoval = buildForceRemoveScoopRootsCommand()

  return [
    buildResolveScoopGitPrefixFunction(),
    buildResolveScoopCommand(),
    setScoopEnvFallback,
    'if ($scoop) {',
    '$prefix = Get-ScoopGitPrefix $scoop',
    'if ($prefix) { & $scoop uninstall git *> $null; $uninstallExitCode = $LASTEXITCODE; if ($uninstallExitCode -ne 0) { throw "Scoop git uninstall failed with exit code $uninstallExitCode." } }',
    'Start-Sleep -Milliseconds 250',
    scoopRootCleanup,
    options.removeScoopRoots
      ? scoopRootForceRemoval
      : "foreach ($r in $scoopRoots) { $gd = Join-Path $r 'apps\\git'; if (Test-Path $gd) { Remove-Item -LiteralPath $gd -Recurse -Force } }",
    options.removeScoopRoots
      ? 'foreach ($r in $scoopRoots) { if ($r -and (Test-Path $r)) { throw "Scoop rollback did not remove the bootstrap root: $r" } }'
      : `if ($shimDir -and (Test-Path $shimDir)) { foreach ($shimName in @('git.cmd', 'git.exe', 'git.ps1')) { $shimPath = Join-Path $shimDir $shimName; if (Test-Path $shimPath) { Remove-Item -LiteralPath $shimPath -Force } } }; $remainingPrefix = Get-ScoopGitPrefix $scoop; if ($remainingPrefix) { throw "Scoop git uninstall did not remove the installed prefix: $remainingPrefix" }`,
    '}',
  ].join('; ')
}

/**
 * 生成 Scoop Git 验证命令。
 *
 * 不依赖 PATH 中的 git（可能是系统 Git），而是从 Scoop 前缀递归找到实际
 * git.exe/git.cmd 再执行 --version；失败时输出根目录诊断信息。
 */
function buildVerifyScoopGitCommand(): string {
  return [
    buildResolveScoopGitPrefixFunction(),
    buildResolveScoopCommand(),
    "if (-not $scoop) { throw 'Scoop not found.' }",
    '$prefix = Get-ScoopGitPrefix $scoop',
    "if (-not $prefix) { $shimDir = Split-Path $scoop -Parent; $scoopRoot = Split-Path $shimDir -Parent; $diag = \"scoop=$scoop scoopRoot=$scoopRoot SCOOP=$env:SCOOP USERPROFILE=$env:USERPROFILE\"; $appsGit = Join-Path $scoopRoot 'apps\\git'; if (Test-Path $appsGit) { $diag += ' appsGitContents=' + ((Get-ChildItem $appsGit -ErrorAction SilentlyContinue | ForEach-Object { $_.Name }) -join ',') } else { $diag += ' appsGitDir=NOTFOUND' }; throw \"Failed to resolve Scoop git prefix. $diag\" }",
    'Write-Output $prefix',
    "$gitExe = Get-ChildItem -Path $prefix -Recurse -File -ErrorAction SilentlyContinue | Where-Object { $_.Name -in @('git.exe', 'git.cmd') } | Select-Object -ExpandProperty FullName -First 1",
    'if (-not $gitExe) { throw "Failed to locate Git executable under Scoop prefix $prefix." }',
    '& $gitExe --version',
  ].join('; ')
}

/**
 * 生成 Git 下载计划。
 *
 * 直装流下载 DMG/tarball；Homebrew/Scoop 流只下载官方 bootstrap 脚本，
 * 之后由包管理器自行下载 Git 及其依赖。
 */
function buildDownloadPlan(input: GitPluginParams): DownloadArtifact[] {
  if (input.platform === 'linux') {
    if (input.gitManager === 'package') return []
    const version = resolveSelectedGitVersion(input)
    return [
      {
        kind: 'archive',
        tool: 'git',
        url: `https://www.kernel.org/pub/software/scm/git/git-${version}.tar.gz`,
        fileName: `git-${version}.tar.gz`,
        official: true,
        note: 'Build the upstream Git source for Linux.',
      },
    ]
  }
  if (input.gitManager === 'git') {
    const selectedVersion = resolveSelectedGitVersion(input)

    if (input.platform === 'darwin') {
      return [
        {
          kind: 'installer',
          tool: 'git',
          url: buildGitMacosDmgUrl(selectedVersion),
          official: true,
          fileName: buildGitMacosDmgFileName(selectedVersion),
          note: 'Download the official Git macOS installer DMG for the selected version.',
        },
      ]
    }

    return [
      {
        kind: 'archive',
        tool: 'git-for-windows',
        url: buildGitForWindowsArchiveUrl(selectedVersion),
        official: true,
        fileName: buildGitForWindowsArchiveFileName(selectedVersion),
        note: 'Download the official Git for Windows tarball for the selected version.',
      },
    ]
  }

  if (input.gitManager === 'homebrew') {
    return [
      {
        kind: 'installer',
        tool: 'homebrew',
        url: HOMEBREW_INSTALL_URL,
        official: true,
        fileName: 'homebrew-install.sh',
        note: 'Download the official Homebrew install script.',
      },
    ]
  }

  return [
    {
      kind: 'installer',
      tool: 'scoop',
      url: SCOOP_INSTALL_URL,
      official: true,
      fileName: 'install.ps1',
      note: 'Download the official Scoop install script.',
    },
  ]
}

/** 供网络预检复用；参数校验和主机白名单与真实安装一致。 */
export function planGitDownloads(input: PluginExecutionInput): DownloadArtifact[] {
  const params = toGitParams(input)
  const downloads = buildDownloadPlan(params)
  validateOfficialDownloads(downloads)
  return downloads
}

/** 校验管理器/路径/平台，并限制 Homebrew 仅 macOS、Scoop 仅 Windows。 */
function toGitParams(input: PluginExecutionInput): GitPluginParams {
  const locale = input.locale ?? DEFAULT_LOCALE

  if (
    input.gitManager !== 'git' &&
    input.gitManager !== 'homebrew' &&
    input.gitManager !== 'scoop' &&
    input.gitManager !== 'package'
  ) {
    throw new Error(
      translate(locale, {
        'zh-CN': 'git-env 需要 gitManager=git|homebrew|scoop|package',
        en: 'git-env requires gitManager=git|homebrew|scoop|package',
      }),
    )
  }

  const installRootDir =
    typeof input.installRootDir === 'string' && input.installRootDir.length > 0
      ? input.installRootDir
      : (process.env.ENVSETUP_INSTALL_ROOT ?? '')

  if (installRootDir.length === 0) {
    throw new Error(
      translate(locale, {
        'zh-CN': 'git-env 缺少工具安装根目录',
        en: 'git-env requires an install root directory',
      }),
    )
  }

  if (input.platform !== 'darwin' && input.platform !== 'win32' && input.platform !== 'linux') {
    throw new Error(
      translate(locale, {
        'zh-CN': 'git-env 仅支持 darwin、win32 和 linux',
        en: 'git-env supports only darwin, win32 and linux',
      }),
    )
  }

  if (input.gitManager === 'homebrew' && input.platform !== 'darwin') {
    throw new Error(
      translate(locale, {
        'zh-CN': 'homebrew 仅支持 darwin',
        en: 'homebrew is supported only on darwin',
      }),
    )
  }

  if (input.gitManager === 'scoop' && input.platform !== 'win32') {
    throw new Error(
      translate(locale, {
        'zh-CN': 'scoop 仅支持 win32',
        en: 'scoop is supported only on win32',
      }),
    )
  }

  if (input.gitManager === 'package' && input.platform !== 'linux')
    throw new Error('apt package installation requires Linux.')

  return {
    gitManager: input.gitManager,
    gitVersion:
      typeof input.gitVersion === 'string' && input.gitVersion.length > 0
        ? input.gitVersion
        : undefined,
    installRootDir,
    downloadCacheDir:
      typeof input.downloadCacheDir === 'string' ? input.downloadCacheDir : undefined,
    extractedCacheDir:
      typeof input.extractedCacheDir === 'string' ? input.extractedCacheDir : undefined,
    platform: input.platform,
    dryRun: input.dryRun,
  }
}

/**
 * macOS 直装命令。
 *
 * 挂载 DMG 后查找 pkg，`pkgutil --expand-full` 展开 payload，再把 git 目录
 * 复制到用户安装根；不使用系统安装器，避免写入 `/usr/local/git` 和 receipts。
 */
function buildDarwinDirectCommands(
  input: GitPluginParams,
  resolvedDownloads?: DownloadResolvedArtifact[],
): string[] {
  const paths = resolveGitInstallPaths(input)
  const selectedVersion = resolveSelectedGitVersion(input)
  const dmgPath =
    resolveDownloadedArtifactPath(resolvedDownloads, 'git') ??
    `${paths.installRootDir}/${buildGitMacosDmgFileName(selectedVersion)}`
  const mountPoint = `${paths.installRootDir}/git-installer-mount`
  const expandDir = `${paths.installRootDir}/git-pkg-expanded`

  const commands = [`mkdir -p ${quoteShell(paths.installRootDir)}`]

  if (!resolvedDownloads) {
    commands.push(
      `curl -fL ${quoteShell(buildGitMacosDmgUrl(selectedVersion))} -o ${quoteShell(dmgPath)}`,
    )
  }

  commands.push(
    `hdiutil attach ${quoteShell(dmgPath)} -mountpoint ${quoteShell(mountPoint)}`,
    `rm -rf ${quoteShell(paths.gitDir)}`,
    `PKG_PATH=$(find ${quoteShell(mountPoint)} -path '*/.Trashes' -prune -o -name '*.pkg' -print | head -n 1); if [ -z "$PKG_PATH" ]; then echo 'Failed to locate Git installer pkg inside mounted dmg.' >&2; exit 1; fi; rm -rf ${quoteShell(expandDir)}; pkgutil --expand-full "$PKG_PATH" ${quoteShell(expandDir)}`,
    `hdiutil detach ${quoteShell(mountPoint)} || true`,
    `GIT_PAYLOAD_DIR=$(find ${quoteShell(expandDir)} \\( -path '*/Payload/git' -o -path '*/usr/local/git' \\) -type d | head -n 1); if [ -z "$GIT_PAYLOAD_DIR" ]; then echo 'Failed to locate git payload directory in expanded pkg payload.' >&2; exit 1; fi; mkdir -p ${quoteShell(paths.gitDir)}; cp -R "$GIT_PAYLOAD_DIR"/. ${quoteShell(paths.gitDir)}/`,
    ...(resolvedDownloads ? [] : [`rm -f ${quoteShell(dmgPath)}`]),
    `rm -rf ${quoteShell(mountPoint)} ${quoteShell(expandDir)}`,
  )

  return commands
}

/**
 * macOS Homebrew 命令。
 *
 * 已有 brew 时直接安装公式；缺失时运行官方脚本（NONINTERACTIVE），再次定位。
 * 已安装同一公式时不重复升级，避免任务无意改变用户版本。
 */
function buildDarwinHomebrewCommands(
  input: GitPluginParams,
  resolvedDownloads?: DownloadResolvedArtifact[],
): string[] {
  const resolveBrewCommand = buildResolveHomebrewCommand()
  const installerPath =
    resolveDownloadedArtifactPath(resolvedDownloads, 'homebrew') ?? '/tmp/homebrew-install.sh'
  const formula = resolveGitHomebrewFormula(input)
  return [
    resolvedDownloads
      ? `${resolveBrewCommand}; if [ -z "$BREW_BIN" ]; then NONINTERACTIVE=1 /bin/bash ${quoteShell(installerPath)}; ${resolveBrewCommand}; fi; [ -n "$BREW_BIN" ] || { echo "brew not found after installation" >&2; exit 1; }; GIT_FORMULA=${quoteShell(formula)}; if ! "$BREW_BIN" list --versions "$GIT_FORMULA" >/dev/null 2>&1; then HOMEBREW_NO_AUTO_UPDATE=1 "$BREW_BIN" install --formula "$GIT_FORMULA"; fi`
      : `${resolveBrewCommand}; if [ -z "$BREW_BIN" ]; then NONINTERACTIVE=1 /bin/bash -c "$(curl -fsSL ${HOMEBREW_INSTALL_URL})"; ${resolveBrewCommand}; fi; [ -n "$BREW_BIN" ] || { echo "brew not found after installation" >&2; exit 1; }; GIT_FORMULA=${quoteShell(formula)}; if ! "$BREW_BIN" list --versions "$GIT_FORMULA" >/dev/null 2>&1; then HOMEBREW_NO_AUTO_UPDATE=1 "$BREW_BIN" install --formula "$GIT_FORMULA"; fi`,
  ]
}

/**
 * Windows 直装命令。
 *
 * 解压 tarball 到临时目录，把唯一顶层目录内容移动到目标 gitDir，
 * 保证 `cmd/git.exe` 和 `bin/git.exe` 的固定布局成立。
 */
function buildWindowsDirectCommands(
  input: GitPluginParams,
  resolvedDownloads?: DownloadResolvedArtifact[],
): string[] {
  const paths = resolveGitInstallPaths(input)
  const selectedVersion = resolveSelectedGitVersion(input)
  const archivePath =
    resolveDownloadedArtifactPath(resolvedDownloads, 'git-for-windows') ??
    `${paths.installRootDir}\\${buildGitForWindowsArchiveFileName(selectedVersion)}`

  const commands = [
    `New-Item -ItemType Directory -Force -Path ${quotePowerShell(paths.installRootDir)} | Out-Null`,
  ]

  if (!resolvedDownloads) {
    commands.push(
      `Invoke-WebRequest -Uri ${quotePowerShell(buildGitForWindowsArchiveUrl(selectedVersion))} -OutFile ${quotePowerShell(archivePath)}`,
    )
  }

  commands.push(
    `$archive = [System.IO.Path]::GetFullPath(${quotePowerShell(archivePath)}); $extractRoot = [System.IO.Path]::GetFullPath(${quotePowerShell(`${paths.installRootDir}\\git-extract`)}); if (Test-Path $extractRoot) { Remove-Item -LiteralPath $extractRoot -Recurse -Force }; if (Test-Path ${quotePowerShell(paths.gitDir)}) { Remove-Item -LiteralPath ${quotePowerShell(paths.gitDir)} -Recurse -Force }; New-Item -ItemType Directory -Force -Path $extractRoot | Out-Null; New-Item -ItemType Directory -Force -Path ${quotePowerShell(paths.gitDir)} | Out-Null; tar -xjf $archive -C $extractRoot; if ($LASTEXITCODE -ne 0) { throw "Git for Windows archive extraction failed with exit code $LASTEXITCODE." }; $entries = @(Get-ChildItem -LiteralPath $extractRoot -Force); $sourceRoot = if ($entries.Count -eq 1 -and $entries[0].PSIsContainer) { $entries[0].FullName } else { $extractRoot }; Get-ChildItem -LiteralPath $sourceRoot -Force | ForEach-Object { Move-Item -LiteralPath $_.FullName -Destination ${quotePowerShell(paths.gitDir)} -Force }; Remove-Item -LiteralPath $extractRoot -Recurse -Force`,
  )

  if (!resolvedDownloads) {
    commands.push(
      `if (Test-Path ${quotePowerShell(archivePath)}) { Remove-Item -LiteralPath ${quotePowerShell(archivePath)} -Force -ErrorAction SilentlyContinue }`,
    )
  }

  return commands
}

/** 返回 Scoop 安装脚本路径；缓存命中时指向本地文件，否则构造临时下载命令。 */
function buildScoopBootstrapCommands(resolvedDownloads?: DownloadResolvedArtifact[]): string[] {
  const installerPath = resolveDownloadedArtifactPath(resolvedDownloads, 'scoop')

  if (installerPath) {
    return [`$installer = [System.IO.Path]::GetFullPath(${quotePowerShell(installerPath)})`]
  }

  return [
    `$installer = Join-Path ([System.IO.Path]::GetTempPath()) 'envsetup-scoop-install.ps1'`,
    'Invoke-WebRequest -UseBasicParsing -Uri "https://get.scoop.sh" -OutFile $installer',
  ]
}

/**
 * Windows Scoop 安装命令。
 *
 * bootstrap 脚本执行前临时 shadow `Get-ExecutionPolicy`，避免默认策略阻止安装；
 * 安装 git 失败且检测到 7zip 依赖失败时，允许对全新 Scoop 根做一次显式
 * 7zip 引导重试。已有 Scoop 根时禁止重置，避免影响用户其他包。
 */
function buildWindowsScoopCommands(
  input: GitPluginParams,
  resolvedDownloads?: DownloadResolvedArtifact[],
  options: { allowBootstrapReset?: boolean } = {},
): string[] {
  const resolveScoopCommand = buildResolveScoopCommand()
  const setScoopEnvFallback =
    "if (-not $env:SCOOP) { $env:SCOOP = Join-Path $env:USERPROFILE 'scoop' }"
  const allowBootstrapReset = options.allowBootstrapReset === true
  const bootstrapInstallerCommands = buildScoopBootstrapCommands(resolvedDownloads)
  const cleanupInstallerCommands = resolvedDownloads
    ? []
    : ['Remove-Item -LiteralPath $installer -Force -ErrorAction SilentlyContinue']
  const packageToken = resolveGitScoopPackage(input)

  return [
    [
      resolveScoopCommand,
      setScoopEnvFallback,
      `$maxAttempts = ${allowBootstrapReset ? 2 : 1}`,
      '$attempt = 1',
      '$attemptDiagnostics = @()',
      '$retrySevenZipExplicitly = $false',
      'while ($true) {',
      '  if (-not $scoop) {',
      ...bootstrapInstallerCommands.map((command) => `    ${command}`),
      "    function Get-ExecutionPolicy { 'ByPass' }",
      '    & $installer',
      '    $installerExitCode = $LASTEXITCODE',
      '    Remove-Item Function:\\Get-ExecutionPolicy -ErrorAction SilentlyContinue',
      ...cleanupInstallerCommands.map((command) => `    ${command}`),
      '    if ($installerExitCode -ne 0) { throw "Scoop installer failed with exit code $installerExitCode." }',
      `    ${resolveScoopCommand}`,
      '  }',
      "  if (-not $scoop) { throw 'Failed to locate Scoop.' }",
      '  if ($retrySevenZipExplicitly) {',
      '    Write-Output "Retrying Scoop git install with an explicit 7zip dependency bootstrap."',
      `    & $scoop install 7zip ${packageToken}`,
      '  } else {',
      `    & $scoop install ${packageToken}`,
      '  }',
      '  $installExitCode = $LASTEXITCODE',
      `  ${buildScoopGitRootCleanupCommand()}`,
      '  $foundAppsGit = $false',
      "  foreach ($r in $scoopRoots) { if (Test-Path (Join-Path $r 'apps\\git')) { $foundAppsGit = $true; break } }",
      "  $listOutput = if ($scoop) { & $scoop list *>&1 | Out-String } else { 'SCOOP_UNAVAILABLE' }",
      "  $needsSevenZipRetry = [regex]::IsMatch($listOutput, '(?mi)^7zip\\s+.*Install failed')",
      "  $diag = 'attempt=' + $attempt + ' scoopRoots=' + ($scoopRoots -join ',') + ' SCOOP=' + $env:SCOOP + ' USERPROFILE=' + $env:USERPROFILE + ' scoopList=' + $listOutput",
      "  if ($needsSevenZipRetry) { $diag += ' sevenZipDependency=failed' }",
      '  $attemptDiagnostics += $diag',
      '  if ($installExitCode -eq 0 -and $foundAppsGit) {',
      '    break',
      '  }',
      ...(allowBootstrapReset
        ? [
            '  if ($attempt -lt $maxAttempts) {',
            '    if ($needsSevenZipRetry) {',
            '      Write-Output "Detected failed Scoop 7zip dependency install; retrying with explicit 7zip bootstrap."',
            '      $retrySevenZipExplicitly = $true',
            '      Start-Sleep -Seconds 5',
            '    } else {',
            '      $retrySevenZipExplicitly = $false',
            '    }',
            '    Write-Output "Retrying fresh Scoop bootstrap after incomplete git install."',
            '    foreach ($r in $scoopRoots) { if ($r -and (Test-Path $r)) { Remove-Item -LiteralPath $r -Recurse -Force -ErrorAction SilentlyContinue } }',
            '    $scoop = $null',
            '    $attempt += 1',
            '    continue',
            '  }',
          ]
        : []),
      '  if ($installExitCode -ne 0) {',
      '    throw ("Scoop git install failed with exit code " + $installExitCode + ". " + ($attemptDiagnostics -join " || "))',
      '  }',
      '  throw ("Scoop git install did not create apps\\git. " + ($attemptDiagnostics -join " || "))',
      '}',
    ].join('\n'),
  ]
}

/** 按管理器/平台选择命令构建器。 */
function buildInstallCommands(
  input: GitPluginParams,
  resolvedDownloads?: DownloadResolvedArtifact[],
  options: { allowScoopBootstrapReset?: boolean } = {},
): string[] {
  if (input.platform === 'linux') {
    if (input.gitManager === 'package') return [linuxPackageCommand('git', 'install')]
    const paths = resolveGitInstallPaths(input)
    const version = resolveSelectedGitVersion(input)
    const archive =
      resolveDownloadedArtifactPath(resolvedDownloads, 'git') ??
      `${input.installRootDir}/git-${version}.tar.gz`
    const source = `${input.installRootDir}/.git-build-${version}`
    return [
      `mkdir -p ${quoteShell(input.installRootDir)}`,
      ...(resolvedDownloads
        ? []
        : [
            `curl -fsSL ${quoteShell(`https://www.kernel.org/pub/software/scm/git/git-${version}.tar.gz`)} -o ${quoteShell(archive)}`,
          ]),
      `mkdir -p ${quoteShell(source)} && tar -xzf ${quoteShell(archive)} -C ${quoteShell(source)} --strip-components=1 && cd ${quoteShell(source)} && make -j2 prefix=${quoteShell(paths.gitDir)} NO_TCLTK=YesPlease all && make prefix=${quoteShell(paths.gitDir)} NO_TCLTK=YesPlease install; result=$?; rm -rf -- ${quoteShell(source)}; exit "$result"`,
    ]
  }
  if (input.gitManager === 'git') {
    return input.platform === 'darwin'
      ? buildDarwinDirectCommands(input, resolvedDownloads)
      : buildWindowsDirectCommands(input, resolvedDownloads)
  }

  if (input.gitManager === 'homebrew') {
    return buildDarwinHomebrewCommands(input, resolvedDownloads)
  }

  return buildWindowsScoopCommands(input, resolvedDownloads, {
    allowBootstrapReset: options.allowScoopBootstrapReset,
  })
}

/**
 * 决定真实执行时使用哪些下载结果。
 *
 * Scoop bootstrap 脚本不应复用旧缓存：官方脚本会随安全策略变化，过期缓存
 * 可能安装失败。其他工件仍可安全复用。
 */
function resolveExecutionDownloads(
  params: GitPluginParams,
  resolvedDownloads: DownloadResolvedArtifact[],
  logs: string[],
): DownloadResolvedArtifact[] {
  if (params.gitManager !== 'scoop' || params.platform !== 'win32') {
    return resolvedDownloads
  }

  const scoopBootstrap = resolvedDownloads.find((item) => item.artifact.tool === 'scoop')
  if (!scoopBootstrap) {
    return resolvedDownloads
  }

  if (!scoopBootstrap.cacheHit) {
    logs.push(`scoop_bootstrap_cache_bypassed=false localPath=${scoopBootstrap.localPath}`)
    return resolvedDownloads
  }

  logs.push(`scoop_bootstrap_cache_bypassed=true localPath=${scoopBootstrap.localPath}`)
  return resolvedDownloads.filter((item) => item !== scoopBootstrap)
}

/** 生成插件级回滚命令；官方包管理器流卸载对应公式/包，直装流由快照文件恢复。 */
function buildRollbackCommands(input: GitPluginParams): string[] {
  if (input.platform === 'linux' && input.gitManager === 'package')
    return [linuxPackageCommand('git', 'uninstall')]
  if (input.gitManager === 'homebrew') {
    const formula = resolveGitHomebrewFormula(input)
    return [
      `BREW_BIN="$(command -v brew || true)"; if [ -z "$BREW_BIN" ]; then for CANDIDATE in /opt/homebrew/bin/brew /usr/local/bin/brew; do if [ -x "$CANDIDATE" ]; then BREW_BIN="$CANDIDATE"; break; fi; done; fi; if [ -n "$BREW_BIN" ]; then "$BREW_BIN" list --versions ${formula} >/dev/null 2>&1 && "$BREW_BIN" uninstall --formula ${formula} || true; fi`,
    ]
  }

  if (input.gitManager === 'scoop') {
    return [buildScoopGitUninstallCommand()]
  }

  return []
}

/** 探测当前 Scoop 根；不存在或命令不可用时返回 undefined。 */
async function detectExistingScoopRoot(): Promise<string | undefined> {
  try {
    const { stdout } = await execFileAsync('powershell', [
      '-NoProfile',
      '-ExecutionPolicy',
      'Bypass',
      '-Command',
      `${buildResolveScoopCommand()}; if ($scoop) { Write-Output (Split-Path (Split-Path $scoop -Parent) -Parent) }`,
    ])
    const root = stdout.trim()
    return root.length > 0 ? root : undefined
  } catch {
    return undefined
  }
}

/**
 * 验证命令。
 *
 * 直装流直接调用安装目录中的 git；Homebrew 通过 `brew --prefix` 找到公式
 * 实际前缀；Scoop 使用专用命令验证 apps/git 前缀，避免被系统 Git 混淆。
 */
function buildVerifyCommands(input: GitPluginParams): string[] {
  const paths = resolveGitInstallPaths(input)

  if (input.platform === 'linux')
    return [
      `${quoteShell(input.gitManager === 'package' ? '/usr/bin/git' : `${paths.gitBinDir}/git`)} --version`,
    ]

  if (input.gitManager === 'git') {
    if (input.platform === 'darwin') {
      return [`${quoteShell(`${paths.gitBinDir}/git`)} --version`]
    }

    return [`$env:Path = ${quotePowerShell(`${paths.gitBinDir};$env:Path`)}; git --version`]
  }

  if (input.gitManager === 'homebrew') {
    const resolveBrewCommand = buildResolveHomebrewCommand()
    const formula = resolveGitHomebrewFormula(input)
    return [
      `${resolveBrewCommand}; [ -n "$BREW_BIN" ] || exit 1; BREW_PREFIX="$("$BREW_BIN" --prefix ${formula})"; printf '%s\n' "$BREW_PREFIX"; "$BREW_PREFIX/bin/git" --version`,
    ]
  }

  return [buildVerifyScoopGitCommand()]
}

/** 逐条执行 Git 安装/验证命令，保留错误输出供任务日志使用。 */
async function runCommands(
  commands: string[],
  platform: GitPluginParams['platform'],
  onProgress?: (event: TaskProgressEvent) => void,
  signal?: AbortSignal,
  pluginId = 'git-env',
): Promise<string[]> {
  const output: string[] = []

  for (const [index, command] of commands.entries()) {
    output.push(`$ ${command}`)
    onProgress?.({
      taskId: '',
      pluginId,
      type: 'command_start',
      message: command,
      commandIndex: index + 1,
      commandTotal: commands.length,
      timestamp: new Date().toISOString(),
    })

    try {
      const result =
        platform === 'win32'
          ? await execFileAsync(
              'powershell',
              ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', command],
              { signal },
            )
          : await execFileAsync('/bin/sh', ['-c', command], {
              signal,
              ...(platform === 'linux' ? { maxBuffer: 32 * 1024 * 1024 } : {}),
            })
      if (result.stdout.trim()) output.push(result.stdout.trim())
      if (result.stderr.trim()) output.push(`stderr: ${result.stderr.trim()}`)
      onProgress?.({
        taskId: '',
        pluginId,
        type: 'command_done',
        message: command,
        commandIndex: index + 1,
        commandTotal: commands.length,
        output: [result.stdout.trim(), result.stderr.trim()].filter(Boolean).join('\n'),
        timestamp: new Date().toISOString(),
      })
    } catch (err: unknown) {
      const e = err as { stdout?: string; stderr?: string; message?: string }
      if (e.stdout?.trim()) output.push(e.stdout.trim())
      if (e.stderr?.trim()) output.push(`stderr: ${e.stderr.trim()}`)
      output.push(`error: ${e.message ?? String(err)}`)
      throw Object.assign(new Error(e.message ?? String(err)), { commandOutput: output })
    }
  }

  return output
}

const gitEnvPlugin = {
  async install(input: PluginExecutionInput): Promise<PluginInstallResult> {
    // 包管理器流先记录安装前基线；存在同版本包时直接复用，不生成卸载命令。
    const params = toGitParams(input)
    const paths = resolveGitInstallPaths(params)
    const downloads = buildDownloadPlan(params)
    let rollbackCommands = buildRollbackCommands(params)
    const envChanges = buildGitEnvChanges(params)
    let commands = buildInstallCommands(params)
    let preExistingScoopRoot: string | undefined
    let allowFreshScoopBootstrapReset = false

    validateOfficialDownloads(downloads)

    const logs = [
      `manager=${params.gitManager}`,
      `version=${resolveSelectedGitVersion(params)}`,
      `installRoot=${params.installRootDir}`,
      `mode=${params.dryRun ? 'dry-run' : 'real-run'}`,
    ]

    const packagePlan = await preparePackageInstall(
      'git',
      { ...input, ...params },
      rollbackCommands,
    )
    rollbackCommands = packagePlan.rollbackCommands
    if (packagePlan.reuseExisting) {
      commands = []
      logs.push('Reusing the existing package without changing it.')
    }
    await checkpointInstall(input, { rollbackCommands, context: packagePlan.context })

    if (!params.dryRun && !packagePlan.reuseExisting) {
      if (params.gitManager === 'scoop' && params.platform === 'win32') {
        // 只有确认原先没有 Scoop 根，才允许失败重试时重置整个根。
        preExistingScoopRoot = await detectExistingScoopRoot()
        logs.push(
          preExistingScoopRoot
            ? `preexisting_scoop_root=${preExistingScoopRoot}`
            : 'preexisting_scoop_root=absent',
        )
        allowFreshScoopBootstrapReset = !preExistingScoopRoot
        logs.push(
          `fresh_scoop_bootstrap_retry=${allowFreshScoopBootstrapReset ? 'enabled' : 'disabled'}`,
        )
        rollbackCommands = [buildScoopGitUninstallCommand({ removeScoopRoots: false })]
      }

      await checkpointInstall(input, { rollbackCommands, context: packagePlan.context })
      if (!params.downloadCacheDir) {
        throw Object.assign(new Error('Download cache directory is required for real-run'), {
          code: 'DOWNLOAD_FAILED',
        })
      }

      const downloadStartedAt = Date.now()
      const resolvedDownloads = await downloadArtifacts({
        signal: input.signal,
        onProgress: createDownloadReporter(input, 'git-env'),
        downloads,
        cacheDir: params.downloadCacheDir,
      })
      reportInstallationPhase(input, 'git-env')
      logs.push(
        ...resolvedDownloads.map(
          (item) =>
            `download_cache_hit=${item.cacheHit} ${item.artifact.url} localPath=${item.localPath}`,
        ),
      )
      appendPhaseLog(logs, 'download', downloadStartedAt, `artifacts=${resolvedDownloads.length}`)

      const executionDownloads = resolveExecutionDownloads(params, resolvedDownloads, logs)

      commands = buildInstallCommands(params, executionDownloads, {
        allowScoopBootstrapReset: allowFreshScoopBootstrapReset,
      })
      const commandStartedAt = Date.now()
      logs.push(...(await runCommands(commands, params.platform, input.onProgress, input.signal)))
      appendPhaseLog(logs, 'install_commands', commandStartedAt, `commands=${commands.length}`)
    }

    return {
      status: 'installed_unverified',
      executionMode: params.dryRun ? 'dry_run' : 'real_run',
      version: resolveSelectedGitVersion(params),
      paths: {
        installRootDir: params.installRootDir,
        gitDir: paths.gitDir,
        gitBinDir: paths.gitBinDir,
      },
      envChanges,
      downloads,
      commands,
      rollbackCommands,
      logs,
      summary: params.dryRun
        ? 'Prepared an official-source dry-run plan for the Git environment.'
        : 'Completed the official-source Git environment install commands.',
      context: {
        ...packagePlan.context,
        gitManager: params.gitManager,
        gitVersion: resolveSelectedGitVersion(params),
        ...(preExistingScoopRoot ? { preExistingScoopRoot } : {}),
      },
    }
  },

  async verify(
    input: PluginExecutionInput & { installResult: PluginInstallResult },
  ): Promise<PluginVerifyResult> {
    const params = toGitParams(input)
    const locale = input.locale ?? DEFAULT_LOCALE
    const downloads = buildDownloadPlan(params)

    validateOfficialDownloads(downloads)

    if (params.dryRun) {
      // dry-run 验证只报告计划，不调用任何 Git 命令。
      return {
        status: 'verified_success',
        checks:
          locale === 'zh-CN'
            ? [
                `计划安装的 Git 管理方式：${params.gitManager}`,
                `计划设置的工具安装根目录：${params.installRootDir}`,
                `计划使用的官方下载源：${downloads.map((download) => download.url).join(' | ')}`,
              ]
            : [
                `Planned Git manager: ${params.gitManager}`,
                `Planned tool install root: ${params.installRootDir}`,
                `Planned official download sources: ${downloads.map((download) => download.url).join(' | ')}`,
              ],
      }
    }

    const checks = await runCommands(
      buildVerifyCommands(params),
      params.platform,
      input.onProgress,
      input.signal,
    )
    return {
      // 验证输出中解析不到版本时仍可成功，但 version 会留空，供 UI 降级展示。
      status: 'verified_success',
      checks,
      version: checks.join('\n').match(/git version (\d+\.\d+\.\d+)/)?.[1],
    }
  },
}

export default gitEnvPlugin
