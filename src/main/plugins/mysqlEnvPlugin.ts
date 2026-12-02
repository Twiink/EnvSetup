import { linuxPackageCommand } from '../core/linuxPackages'
import { createDownloadReporter, reportInstallationPhase } from '../core/progress'
/**
 * MySQL 安装插件（官方归档/包管理器 + 本地服务初始化）。
 *
 * 工具安装完成后，若模板提供 dataDir/port，则交给 databaseService 初始化
 * 数据目录、生成随机 root 凭据、启动并验证 `SELECT 1`。数据库进程独立于
 * Electron 运行；插件返回值中的 paths/context 供快照、回滚和服务面板使用。
 */

import { buildMysqlEnvChanges, resolveMysqlInstallPaths } from '../core/platform'
import { downloadArtifacts, validateOfficialDownloads } from '../core/download'
import { execFileAsync } from '../core/exec'
import { DEFAULT_MYSQL_LTS_VERSIONS } from '../core/mysqlVersions'
import type {
  AppLocale,
  DownloadArtifact,
  DownloadResolvedArtifact,
  MysqlPluginParams,
  PluginExecutionInput,
  PluginInstallResult,
  PluginVerifyResult,
  TaskProgressEvent,
} from '../core/contracts'
import { DEFAULT_LOCALE } from '../../shared/locale'
import { readInstalledVersion } from '../core/installedVersion'
import { checkpointInstall } from '../core/installCheckpoint'
import { preparePackageInstall } from '../core/packageInstall'
import { installDatabaseService } from '../core/databaseInstall'
import {
  databaseServicePaths,
  readDatabaseVersion,
  readDatabaseService,
  verifyDatabaseService,
} from '../core/databaseService'

const MYSQL_ARCHIVE_BASE_URL = 'https://cdn.mysql.com/archives'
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

/** 未指定补丁版本时使用内置 LTS 首项。 */
function resolveSelectedMysqlVersion(input: MysqlPluginParams): string {
  return input.mysqlVersion ?? DEFAULT_MYSQL_LTS_VERSIONS[0]
}

/** Homebrew 公式只按主次版本系列区分 MySQL。 */
function resolveMysqlSeries(version: string): string {
  return version.split('.').slice(0, 2).join('.')
}

/** macOS 使用 `mysql@8.4` 形式的版本化公式。 */
function resolveMysqlHomebrewFormula(input: MysqlPluginParams): string {
  return `mysql@${resolveMysqlSeries(resolveSelectedMysqlVersion(input))}`
}

/** Windows Scoop 仓库使用完整补丁版本作为包名。 */
function resolveMysqlScoopPackage(input: MysqlPluginParams): string {
  return `mysql@${resolveSelectedMysqlVersion(input)}`
}

/** 兼容 brew 不在 PATH 的标准前缀查找。 */
function buildResolveHomebrewCommand(): string {
  return 'BREW_BIN="$(command -v brew || true)"; if [ -z "$BREW_BIN" ]; then for CANDIDATE in /opt/homebrew/bin/brew /usr/local/bin/brew; do if [ -x "$CANDIDATE" ]; then BREW_BIN="$CANDIDATE"; break; fi; done; fi'
}

/** 定位 Scoop 并推导 `$env:SCOOP`。 */
function buildResolveScoopCommand(): string {
  return "$scoop = $null; $scoopRoot = if ($env:SCOOP) { $env:SCOOP } else { Join-Path $env:USERPROFILE 'scoop' }; $candidate = Join-Path $scoopRoot 'shims\\scoop.cmd'; if (Test-Path $candidate) { $scoop = $candidate }; if (-not $scoop) { $scoop = Get-Command 'scoop.cmd' -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Path -First 1 }; if (-not $scoop) { $scoop = Get-Command 'scoop' -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Path -First 1 }; if ($scoop -and -not $env:SCOOP) { $env:SCOOP = Split-Path (Split-Path $scoop -Parent) -Parent }"
}

/**
 * 官方 MySQL 归档文件名。
 *
 * macOS 当前归档标记为 macos15 并区分 x86_64/arm64；Windows noinstall 为
 * winx64 zip。文件名与 URL 必须严格对应官方 CDN 的真实路径。
 */
function buildDirectArchiveFileName(input: MysqlPluginParams): string {
  const selectedVersion = resolveSelectedMysqlVersion(input)

  if (input.platform === 'win32') {
    return `mysql-${selectedVersion}-winx64.zip`
  }

  if (input.platform === 'linux') return `mysql-${selectedVersion}-linux-glibc2.28-x86_64.tar.xz`
  const arch = process.arch === 'arm64' ? 'arm64' : 'x86_64'
  return `mysql-${selectedVersion}-macos15-${arch}.tar.gz`
}

/** 按主次版本目录拼接官方归档 URL。 */
function buildDirectArchiveUrl(input: MysqlPluginParams): string {
  const mysqlSeries = resolveMysqlSeries(resolveSelectedMysqlVersion(input))
  // 固定补丁版本从官方归档取包，避免新补丁发布后 Downloads 目录移除旧文件。
  const baseUrl = `${MYSQL_ARCHIVE_BASE_URL}/mysql-${mysqlSeries}`

  return `${baseUrl}/${buildDirectArchiveFileName(input)}`
}

/** 从归档文件名去掉扩展名，得到官方压缩包展开后的目录名。 */
function buildDirectExtractedDirName(input: MysqlPluginParams): string {
  return buildDirectArchiveFileName(input).replace(/\.tar\.(?:gz|xz)$|\.zip$/u, '')
}

/**
 * 生成 MySQL 下载计划。
 *
 * 直装流下载官方归档；包管理器流下载 Homebrew/Scoop bootstrap 脚本。
 */
function buildDownloadPlan(input: MysqlPluginParams): DownloadArtifact[] {
  if (input.platform === 'linux' && input.mysqlManager === 'package') return []
  if (input.mysqlManager === 'mysql') {
    return [
      {
        kind: 'archive',
        tool: 'mysql',
        url: buildDirectArchiveUrl(input),
        official: true,
        fileName: buildDirectArchiveFileName(input),
        note:
          input.platform === 'linux'
            ? 'Download the official MySQL Community Server Linux archive.'
            : input.platform === 'darwin'
              ? 'Download the official MySQL Community Server macOS archive.'
              : 'Download the official MySQL Community Server Windows noinstall archive.',
      },
    ]
  }

  return [
    input.platform === 'darwin'
      ? {
          kind: 'installer',
          tool: 'homebrew',
          url: HOMEBREW_INSTALL_URL,
          official: true,
          fileName: 'homebrew-install.sh',
          note: 'Download the official Homebrew install script used to install MySQL.',
        }
      : {
          kind: 'installer',
          tool: 'scoop',
          url: SCOOP_INSTALL_URL,
          official: true,
          fileName: 'install.ps1',
          note: 'Download the official Scoop install script used to install MySQL.',
        },
  ]
}

/** 供网络预检复用的下载计划入口。 */
export function planMysqlDownloads(input: PluginExecutionInput): DownloadArtifact[] {
  const params = toMysqlParams(input)
  const downloads = buildDownloadPlan(params)
  validateOfficialDownloads(downloads)
  return downloads
}

/** 校验 MySQL 管理器/路径/平台，并保留版本、回调、缓存目录。 */
function toMysqlParams(input: PluginExecutionInput): MysqlPluginParams {
  const locale = input.locale ?? DEFAULT_LOCALE

  if (input.mysqlManager !== 'mysql' && input.mysqlManager !== 'package') {
    throw new Error(
      translate(locale, {
        'zh-CN': 'mysql-env 需要 mysqlManager=mysql|package',
        en: 'mysql-env requires mysqlManager=mysql|package',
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
        'zh-CN': 'mysql-env 缺少工具安装根目录',
        en: 'mysql-env requires an install root directory',
      }),
    )
  }

  if (input.platform !== 'darwin' && input.platform !== 'win32' && input.platform !== 'linux') {
    throw new Error(
      translate(locale, {
        'zh-CN': 'mysql-env 仅支持 darwin、win32 和 linux',
        en: 'mysql-env supports only darwin, win32 and linux',
      }),
    )
  }

  return {
    mysqlManager: input.mysqlManager,
    mysqlVersion:
      typeof input.mysqlVersion === 'string' && input.mysqlVersion.length > 0
        ? input.mysqlVersion
        : undefined,
    installRootDir,
    platform: input.platform,
    dryRun: input.dryRun,
    locale,
    onProgress: input.onProgress,
    downloadCacheDir:
      typeof input.downloadCacheDir === 'string' ? input.downloadCacheDir : undefined,
  }
}

/**
 * macOS 与 Linux 直装命令。
 *
 * 解压官方归档并移动为稳定目录；只修改用户安装根中的 MySQL 文件，
 * 不注册系统服务，服务初始化由 databaseInstall 负责。
 */
function buildPosixDirectCommands(
  input: MysqlPluginParams,
  resolvedDownloads?: DownloadResolvedArtifact[],
): string[] {
  const installPaths = resolveMysqlInstallPaths(input)
  const archivePath =
    resolveDownloadedArtifactPath(resolvedDownloads, 'mysql') ??
    `${installPaths.installRootDir}/${buildDirectArchiveFileName(input)}`
  const extractedDir = `${installPaths.installRootDir}/${buildDirectExtractedDirName(input)}`
  const tarFlags = input.platform === 'linux' ? '-xf' : '-xzf'

  return [
    `mkdir -p ${quoteShell(installPaths.installRootDir)}`,
    `rm -rf ${quoteShell(installPaths.standaloneMysqlDir)} ${quoteShell(extractedDir)}`,
    `tar ${tarFlags} ${quoteShell(archivePath)} -C ${quoteShell(installPaths.installRootDir)}`,
    `mv ${quoteShell(extractedDir)} ${quoteShell(installPaths.standaloneMysqlDir)}`,
    `chmod +x ${quoteShell(`${installPaths.standaloneMysqlBinDir}/mysql`)} ${quoteShell(`${installPaths.standaloneMysqlBinDir}/mysqld`)}`,
    `export MYSQL_HOME=${quoteShell(installPaths.standaloneMysqlDir)} && export PATH="${installPaths.standaloneMysqlBinDir}:$PATH" && ${quoteShell(`${installPaths.standaloneMysqlBinDir}/mysql`)} --version`,
  ]
}

/** macOS Homebrew 安装命令；已安装同系列公式时不重复升级。 */
function buildDarwinPackageCommands(
  input: MysqlPluginParams,
  resolvedDownloads?: DownloadResolvedArtifact[],
): string[] {
  const installerPath =
    resolveDownloadedArtifactPath(resolvedDownloads, 'homebrew') ??
    `${input.installRootDir}/homebrew-install.sh`

  const resolveBrewCmd = buildResolveHomebrewCommand()
  const formula = resolveMysqlHomebrewFormula(input)
  return [
    `${resolveBrewCmd}; if [ -z "$BREW_BIN" ]; then NONINTERACTIVE=1 /bin/bash ${quoteShell(installerPath)}; ${resolveBrewCmd}; fi; if [ -z "$BREW_BIN" ]; then echo "Homebrew installation failed." >&2; exit 1; fi; MYSQL_FORMULA=${quoteShell(formula)}; if ! "$BREW_BIN" list --versions "$MYSQL_FORMULA" >/dev/null 2>&1; then HOMEBREW_NO_AUTO_UPDATE=1 "$BREW_BIN" install --formula "$MYSQL_FORMULA"; fi`,
  ]
}

/** Windows 直装命令；解压 noinstall zip 并移动到版本化目录。 */
function buildWin32DirectCommands(
  input: MysqlPluginParams,
  resolvedDownloads?: DownloadResolvedArtifact[],
): string[] {
  const installPaths = resolveMysqlInstallPaths(input)
  const archivePath =
    resolveDownloadedArtifactPath(resolvedDownloads, 'mysql') ??
    `${installPaths.installRootDir}\\${buildDirectArchiveFileName(input)}`
  const extractedDir = `${installPaths.installRootDir}\\${buildDirectExtractedDirName(input)}`

  return [
    `New-Item -ItemType Directory -Force -Path ${quotePowerShell(installPaths.installRootDir)} | Out-Null`,
    `if (Test-Path ${quotePowerShell(installPaths.standaloneMysqlDir)}) { Remove-Item -LiteralPath ${quotePowerShell(installPaths.standaloneMysqlDir)} -Recurse -Force -ErrorAction SilentlyContinue }`,
    `if (Test-Path ${quotePowerShell(extractedDir)}) { Remove-Item -LiteralPath ${quotePowerShell(extractedDir)} -Recurse -Force -ErrorAction SilentlyContinue }`,
    `tar -xf ${quotePowerShell(archivePath)} -C ${quotePowerShell(installPaths.installRootDir)}; if ($LASTEXITCODE -ne 0) { throw 'Archive extraction failed' }`,
    `Move-Item -LiteralPath ${quotePowerShell(extractedDir)} -Destination ${quotePowerShell(installPaths.standaloneMysqlDir)} -Force`,
    `$env:MYSQL_HOME = ${quotePowerShell(installPaths.standaloneMysqlDir)}; $env:Path = ${quotePowerShell(installPaths.standaloneMysqlBinDir)} + ';' + $env:Path; & ${quotePowerShell(`${installPaths.standaloneMysqlBinDir}\\mysql.exe`)} --version`,
  ]
}

/** Windows Scoop 安装命令；Scoop 缺失时执行官方 bootstrap。 */
function buildWin32PackageCommands(
  input: MysqlPluginParams,
  resolvedDownloads?: DownloadResolvedArtifact[],
): string[] {
  const installerPath =
    resolveDownloadedArtifactPath(resolvedDownloads, 'scoop') ??
    `${input.installRootDir}\\install.ps1`

  const resolveScoopCmd = buildResolveScoopCommand()
  const packageToken = resolveMysqlScoopPackage(input)
  return [
    `${resolveScoopCmd}; if (-not $scoop) { function Get-ExecutionPolicy { 'ByPass' }; & ${quotePowerShell(installerPath)} -RunAsAdmin:$false; ${resolveScoopCmd}; if (-not $scoop) { throw 'Scoop bootstrap failed.' } }; & $scoop install ${packageToken}; exit $LASTEXITCODE`,
  ]
}

/** 按管理器/平台选择安装命令。 */
function buildInstallCommands(
  input: MysqlPluginParams,
  resolvedDownloads?: DownloadResolvedArtifact[],
): string[] {
  if (input.platform === 'linux' && input.mysqlManager === 'package')
    return [linuxPackageCommand('mysql', 'install')]
  if (input.mysqlManager === 'mysql') {
    return input.platform === 'win32'
      ? buildWin32DirectCommands(input, resolvedDownloads)
      : buildPosixDirectCommands(input, resolvedDownloads)
  }

  return input.platform === 'win32'
    ? buildWin32PackageCommands(input, resolvedDownloads)
    : buildDarwinPackageCommands(input, resolvedDownloads)
}

/** macOS 验证命令：直装走固定 bin，Homebrew 走公式前缀。 */
function buildDarwinVerifyCommands(input: MysqlPluginParams): string[] {
  const installPaths = resolveMysqlInstallPaths(input)

  if (input.mysqlManager === 'mysql') {
    return [
      `export MYSQL_HOME=${quoteShell(installPaths.standaloneMysqlDir)} && export PATH="${installPaths.standaloneMysqlBinDir}:$PATH" && ${quoteShell(`${installPaths.standaloneMysqlBinDir}/mysql`)} --version`,
    ]
  }

  const formula = resolveMysqlHomebrewFormula(input)
  return [
    `${buildResolveHomebrewCommand()}; if [ -z "$BREW_BIN" ]; then echo "Homebrew not found." >&2; exit 1; fi; MYSQL_BIN="$("$BREW_BIN" --prefix ${formula} 2>/dev/null)/bin/mysql"; if [ -x "$MYSQL_BIN" ]; then "$MYSQL_BIN" --version; else mysql --version; fi`,
  ]
}

/** Windows 验证命令：直装走固定 bin，Scoop 使用当前安装目录中的客户端。 */
function buildWin32VerifyCommands(input: MysqlPluginParams): string[] {
  const installPaths = resolveMysqlInstallPaths(input)

  if (input.mysqlManager === 'mysql') {
    return [
      `$env:MYSQL_HOME = ${quotePowerShell(installPaths.standaloneMysqlDir)}; $env:Path = ${quotePowerShell(installPaths.standaloneMysqlBinDir)} + ';' + $env:Path; & ${quotePowerShell(`${installPaths.standaloneMysqlBinDir}\\mysql.exe`)} --version`,
    ]
  }

  return [
    [
      buildResolveScoopCommand(),
      "if (-not $scoop) { throw 'Scoop not found.' }",
      '$prefix = (& $scoop prefix mysql | Out-String).Trim()',
      "if ($LASTEXITCODE -ne 0 -or $prefix -match '[\\r\\n]' -or -not [System.IO.Path]::IsPathRooted($prefix)) { throw 'Scoop could not locate the installed MySQL package.' }",
      "$mysqlBin = Join-Path $prefix 'bin\\mysql.exe'",
      "if (-not (Test-Path -LiteralPath $mysqlBin -PathType Leaf)) { throw 'MySQL client not found in the Scoop package.' }",
      '& $mysqlBin --version',
      'exit $LASTEXITCODE',
    ].join('; '),
  ]
}

/** 按平台选择 MySQL 客户端版本验证命令。 */
function buildVerifyCommands(input: MysqlPluginParams): string[] {
  if (input.platform === 'linux' && input.mysqlManager === 'package')
    return ['/usr/bin/mysql --version']
  return input.platform === 'win32'
    ? buildWin32VerifyCommands(input)
    : buildDarwinVerifyCommands(input)
}

/**
 * 生成 MySQL 插件级回滚命令。
 *
 * 直装流依赖快照协调目录；包管理器流卸载公式/包并清理 MySQL shim。
 */
function buildRollbackCommands(input: MysqlPluginParams): string[] {
  if (input.platform === 'linux' && input.mysqlManager === 'package')
    return [linuxPackageCommand('mysql', 'uninstall')]
  if (input.mysqlManager === 'mysql') {
    return []
  }

  if (input.platform === 'darwin') {
    const formula = resolveMysqlHomebrewFormula(input)
    return [
      `BREW_BIN="$(command -v brew || true)"; if [ -z "$BREW_BIN" ]; then for CANDIDATE in /opt/homebrew/bin/brew /usr/local/bin/brew; do if [ -x "$CANDIDATE" ]; then BREW_BIN="$CANDIDATE"; break; fi; done; fi; if [ -n "$BREW_BIN" ]; then "$BREW_BIN" list --versions ${formula} >/dev/null 2>&1 && HOMEBREW_NO_AUTO_UPDATE=1 "$BREW_BIN" uninstall --formula ${formula} || true; fi`,
    ]
  }

  return [
    `${buildResolveScoopCommand()}; if ($scoop) { & $scoop uninstall mysql *> $null; $shimDir = Split-Path $scoop -Parent; foreach ($shimName in @('mysql.exe', 'mysql.cmd', 'mysqld.exe', 'mysqld.cmd')) { $shimPath = Join-Path $shimDir $shimName; if (Test-Path $shimPath) { Remove-Item -LiteralPath $shimPath -Force } } }`,
  ]
}

/** 逐条执行 MySQL 安装/验证命令，失败时保留完整输出。 */
async function runCommands(
  commands: string[],
  platform: MysqlPluginParams['platform'],
  onProgress?: (event: TaskProgressEvent) => void,
  signal?: AbortSignal,
  pluginId = 'mysql-env',
): Promise<string[]> {
  const output: string[] = []

  for (const [index, command] of commands.entries()) {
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
          : await execFileAsync('/bin/sh', ['-c', command], { signal })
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
      const error = err as { stdout?: string; stderr?: string; message?: string }
      const commandOutput = [
        error.stdout?.trim(),
        error.stderr?.trim(),
        error.message ?? String(err),
      ]
        .filter(Boolean)
        .join('\n')
      onProgress?.({
        taskId: '',
        pluginId,
        type: 'command_error',
        message: command,
        commandIndex: index + 1,
        commandTotal: commands.length,
        output: commandOutput,
        timestamp: new Date().toISOString(),
      })
      throw Object.assign(new Error(error.message ?? String(err)), { commandOutput })
    }
  }

  return output
}

const mysqlEnvPlugin = {
  async install(input: PluginExecutionInput): Promise<PluginInstallResult> {
    // 先安装客户端/服务端文件，再由数据库服务层初始化数据目录并启动。
    const params = toMysqlParams(input)
    const installPaths = resolveMysqlInstallPaths(params)
    const downloads = buildDownloadPlan(params)
    const envChanges = buildMysqlEnvChanges(params)
    let rollbackCommands = buildRollbackCommands(params)
    let commands = buildInstallCommands(params)

    validateOfficialDownloads(downloads)

    const servicePaths = databaseServicePaths(input, 'mysql')
    const logs = [
      `manager=${params.mysqlManager}`,
      `version=${resolveSelectedMysqlVersion(params)}`,
      `installRoot=${params.installRootDir}`,
      `mode=${params.dryRun ? 'dry-run' : 'real-run'}`,
    ]

    const packagePlan = await preparePackageInstall(
      'mysql',
      { ...input, ...params },
      rollbackCommands,
    )
    rollbackCommands = packagePlan.rollbackCommands
    if (packagePlan.reuseExisting) {
      commands = []
      logs.push('Reusing the existing package without changing it.')
    }
    await checkpointInstall(input, { rollbackCommands, context: packagePlan.context })

    if (!params.dryRun) {
      if (!packagePlan.reuseExisting) {
        if (!params.downloadCacheDir) {
          throw Object.assign(new Error('Download cache directory is required for real-run'), {
            code: 'DOWNLOAD_FAILED',
          })
        }

        const downloadStartedAt = Date.now()
        const resolvedDownloads = await downloadArtifacts({
          signal: input.signal,
          onProgress: createDownloadReporter(input, 'mysql-env'),
          downloads,
          cacheDir: params.downloadCacheDir,
        })
        reportInstallationPhase(input, 'mysql-env')
        logs.push(
          ...resolvedDownloads.map(
            (item) =>
              `download_cache_hit=${item.cacheHit} ${item.artifact.url} localPath=${item.localPath}`,
          ),
        )
        appendPhaseLog(logs, 'download', downloadStartedAt, `artifacts=${resolvedDownloads.length}`)

        commands = buildInstallCommands(params, resolvedDownloads)
        const commandStartedAt = Date.now()
        logs.push(...(await runCommands(commands, params.platform, input.onProgress, input.signal)))
        appendPhaseLog(logs, 'install_commands', commandStartedAt, `commands=${commands.length}`)
      }
      const service = await installDatabaseService(
        {
          ...params,
          dataDir: input.dataDir,
          port: input.port,
          autoStart: input.autoStart,
          signal: input.signal,
        },
        'mysql',
      )
      // 初始化后立即做真实连接验证；失败会阻止任务报告成功。
      if (service) logs.push(...(await verifyDatabaseService(service, input.signal)))
    }

    return {
      status: 'installed_unverified',
      executionMode: params.dryRun ? 'dry_run' : 'real_run',
      version: resolveSelectedMysqlVersion(params),
      paths: {
        ...(servicePaths ? { dataDir: servicePaths.dataDir } : {}),
        installRootDir: params.installRootDir,
        mysqlDir: installPaths.standaloneMysqlDir,
        mysqlBinDir: installPaths.standaloneMysqlBinDir,
      },
      envChanges,
      downloads,
      commands,
      rollbackCommands,
      logs,
      summary:
        !params.dryRun && servicePaths
          ? 'MySQL initialized and connected (SELECT 1 passed). 127.0.0.1:' +
            servicePaths.port +
            '\n' +
            logs.slice(-1)[0]
          : params.dryRun
            ? 'Prepared an official-source dry-run plan for the MySQL environment.'
            : 'Completed the official-source MySQL environment install commands.',
      context: {
        ...packagePlan.context,
        mysqlManager: params.mysqlManager,
        mysqlVersion: resolveSelectedMysqlVersion(params),
      },
    }
  },

  async verify(
    input: PluginExecutionInput & { installResult: PluginInstallResult },
  ): Promise<PluginVerifyResult> {
    const params = toMysqlParams(input)
    const locale = input.locale ?? DEFAULT_LOCALE
    const downloads = buildDownloadPlan(params)

    validateOfficialDownloads(downloads)

    if (params.dryRun) {
      // dry-run 未初始化数据库，验证只报告计划。
      return {
        status: 'verified_success',
        checks:
          locale === 'zh-CN'
            ? [
                `计划安装的 MySQL 管理方式：${params.mysqlManager}`,
                `计划设置的工具安装根目录：${params.installRootDir}`,
                `计划使用的官方下载源：${downloads.map((download) => download.url).join(' | ')}`,
              ]
            : [
                `Planned MySQL manager: ${params.mysqlManager}`,
                `Planned tool install root: ${params.installRootDir}`,
                `Planned official download sources: ${downloads.map((download) => download.url).join(' | ')}`,
              ],
      }
    }

    const servicePaths = databaseServicePaths(input, 'mysql')
    if (servicePaths) {
      // 有数据目录时，验证必须针对运行中的受管数据库，而非仅检查 mysql --version。
      const service = await readDatabaseService(servicePaths.dataDir)
      if (!service) throw new Error('Database service was not initialized.')
      return {
        status: 'verified_success',
        checks: await verifyDatabaseService(service, input.signal),
        version: await readDatabaseVersion(service, input.signal),
      }
    }

    const checks = await runCommands(
      buildVerifyCommands(params),
      params.platform,
      input.onProgress,
      input.signal,
    )
    return {
      status: 'verified_success',
      checks,
      version: readInstalledVersion('mysql', checks.join('\n')),
    }
  },
}

export default mysqlEnvPlugin
