import { createDownloadReporter, reportInstallationPhase } from '../core/progress'
/**
 * Node.js 安装插件（直装归档 + nvm/nvm-windows）。
 *
 * 执行策略：
 * - 直装：下载官方 nodejs.org 归档，校验 SHA-256，解压到版本化目录；
 * - macOS nvm：安装固定版本 nvm 源码，通过 nvm install 当前 Node；
 * - Windows nvm：解压 nvm-noinstall，写 settings.txt，执行 nvm install/use，
 *   必要时创建 junction，避免 nvm use 因目标路径已存在而失败。
 *
 * 插件只生成命令计划；真实下载、解包和环境写入由核心层执行。返回的 commands/
 * logs/rollback 信息会进入任务文件，供重试与回滚使用。
 */

import { prepareExtractedArchive } from '../core/archiveCache'
import { buildNodeEnvChanges, resolveNodeInstallPaths } from '../core/platform'
import { downloadArtifacts, validateOfficialDownloads } from '../core/download'
import { execFileAsync } from '../core/exec'
import type {
  AppLocale,
  DownloadArtifact,
  DownloadResolvedArtifact,
  NodePluginParams,
  PluginExecutionInput,
  PluginInstallResult,
  PluginVerifyResult,
  TaskProgressEvent,
} from '../core/contracts'
import { DEFAULT_LOCALE } from '../../shared/locale'
import { checkpointInstall } from '../core/installCheckpoint'

const NODEJS_DIST_BASE_URL = 'https://nodejs.org/dist'
const NVM_ARCHIVE_BASE_URL = 'https://github.com/nvm-sh/nvm/archive/refs/tags'
const NVM_WINDOWS_RELEASE_BASE_URL = 'https://github.com/coreybutler/nvm-windows/releases/download'
const PINNED_NVM_VERSION = '0.40.4'
const PINNED_NVM_WINDOWS_VERSION = '1.2.2'

/** 取当前语言对应文案；调用方保证两种语言都存在。 */
function translate(locale: AppLocale, text: { 'zh-CN': string; en: string }): string {
  return text[locale]
}

/** POSIX 单引号转义。 */
function quoteShell(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`
}

/** POSIX 双引号转义；用于需要保留 `$PATH` 展开的命令。 */
function quoteShellDouble(value: string): string {
  return `"${value.replace(/"/g, '\\"')}"`
}

/** PowerShell 双引号转义；路径/参数会嵌入字符串。 */
function quotePowerShell(value: string): string {
  return `"${value.replace(/"/g, '""')}"`
}

/** 从下载结果中按工具找到缓存文件；同工具只计划一个主归档。 */
function resolveDownloadedArtifactPath(
  resolvedDownloads: DownloadResolvedArtifact[] | undefined,
  tool: DownloadArtifact['tool'],
): string | undefined {
  return resolvedDownloads?.find((item) => item.artifact.tool === tool)?.localPath
}

/** 记录阶段耗时；durationMs 是诊断安装慢点的主要依据。 */
function appendPhaseLog(logs: string[], phase: string, startedAt: number, detail?: string): void {
  const suffix = detail ? ` ${detail}` : ''
  logs.push(`phase=${phase} durationMs=${Date.now() - startedAt}${suffix}`)
}

/** 当前安装方式需要的解压缓存目录，以及供日志展示的命中信息。 */
type PreparedNodeInstallSources = {
  nodeArchiveDir?: string
  nvmArchiveDir?: string
  nvmWindowsArchiveDir?: string
  entries: Array<{
    cacheHit: boolean
    label: string
    path: string
  }>
}

/**
 * 为当前安装方式准备解压缓存。
 *
 * 只处理真正需要的归档，避免 nvm 流解压 Node 归档、直装流解压 nvm 归档。
 * 返回可复制的内容根，后续命令可直接从缓存复制，跳过网络/解压步骤。
 */
async function prepareInstallSources(
  input: NodePluginParams,
  resolvedDownloads: DownloadResolvedArtifact[],
): Promise<PreparedNodeInstallSources> {
  const preparedSources: PreparedNodeInstallSources = {
    entries: [],
  }

  if (!input.extractedCacheDir) {
    return preparedSources
  }

  // 不同安装模式依赖的归档不同，这里只准备当前模式真正会用到的缓存目录。
  if (input.nodeManager === 'node') {
    const archivePath = resolveDownloadedArtifactPath(resolvedDownloads, 'node')
    if (!archivePath) {
      return preparedSources
    }

    const extractedArchive = await prepareExtractedArchive({
      archivePath,
      cacheDir: input.extractedCacheDir,
      format: input.platform === 'win32' ? 'zip' : 'tar.gz',
    })
    const extractedDir = extractedArchive.extractedRootDir ?? extractedArchive.extractionDir
    preparedSources.nodeArchiveDir = extractedDir
    preparedSources.entries.push({
      cacheHit: extractedArchive.cacheHit,
      label: 'node',
      path: extractedDir,
    })
    return preparedSources
  }

  if (input.platform !== 'win32') {
    const archivePath = resolveDownloadedArtifactPath(resolvedDownloads, 'nvm')
    if (!archivePath) {
      return preparedSources
    }

    const extractedArchive = await prepareExtractedArchive({
      archivePath,
      cacheDir: input.extractedCacheDir,
      format: 'tar.gz',
    })
    const extractedDir = extractedArchive.extractedRootDir ?? extractedArchive.extractionDir
    preparedSources.nvmArchiveDir = extractedDir
    preparedSources.entries.push({
      cacheHit: extractedArchive.cacheHit,
      label: 'nvm',
      path: extractedDir,
    })
    return preparedSources
  }

  const archivePath = resolveDownloadedArtifactPath(resolvedDownloads, 'nvm-windows')
  if (!archivePath) {
    return preparedSources
  }

  const extractedArchive = await prepareExtractedArchive({
    archivePath,
    cacheDir: input.extractedCacheDir,
    format: 'zip',
  })
  const extractedDir = extractedArchive.extractedRootDir ?? extractedArchive.extractionDir
  preparedSources.nvmWindowsArchiveDir = extractedDir
  preparedSources.entries.push({
    cacheHit: extractedArchive.cacheHit,
    label: 'nvm-windows',
    path: extractedDir,
  })
  return preparedSources
}

/** 官方 Node 归档名按平台/架构区分；字段版本不含 `v` 前缀。 */
function resolveNodeArchiveBasename(input: NodePluginParams): string {
  const architecture = input.platform === 'win32' ? 'x64' : process.arch === 'x64' ? 'x64' : 'arm64'

  return input.platform === 'win32'
    ? `node-v${input.nodeVersion}-win-${architecture}.zip`
    : `node-v${input.nodeVersion}-${input.platform}-${architecture}.tar.gz`
}

/** 生成已选 Node 版本的官方归档地址；平台与架构由参数确定。 */
function buildNodeArchiveUrl(input: NodePluginParams): string {
  const archiveName = resolveNodeArchiveBasename(input)
  return `${NODEJS_DIST_BASE_URL}/v${input.nodeVersion}/${archiveName}`
}

/** 返回该 Node 版本统一发布的 SHA-256 清单地址。 */
function buildNodeChecksumUrl(input: NodePluginParams): string {
  return `${NODEJS_DIST_BASE_URL}/v${input.nodeVersion}/SHASUMS256.txt`
}

/**
 * 生成 Node 安装的下载计划。
 *
 * 直装流必须带 checksum；nvm 流把 nodejs.org 作为 mirror 目标，让 nvm 自身
 * 下载 Node，但仍可在预检阶段探测官方源。
 */
function buildDownloadPlan(input: NodePluginParams): DownloadArtifact[] {
  if (input.nodeManager === 'node') {
    return [
      {
        kind: 'archive',
        tool: 'node',
        url: buildNodeArchiveUrl(input),
        official: true,
        checksumUrl: buildNodeChecksumUrl(input),
        checksumAlgorithm: 'sha256',
        fileName: resolveNodeArchiveBasename(input),
        note: 'Download the standalone Node.js archive from nodejs.org.',
      },
    ]
  }

  if (input.platform !== 'win32') {
    return [
      {
        kind: 'archive',
        tool: 'nvm',
        url: `${NVM_ARCHIVE_BASE_URL}/v${PINNED_NVM_VERSION}.tar.gz`,
        official: true,
        note: 'Download nvm from the official nvm-sh GitHub repository archive.',
      },
      {
        kind: 'mirror',
        tool: 'node',
        url: NODEJS_DIST_BASE_URL,
        official: true,
        note: 'Force nvm to download Node.js from nodejs.org.',
      },
    ]
  }

  return [
    {
      kind: 'archive',
      tool: 'nvm-windows',
      url: `${NVM_WINDOWS_RELEASE_BASE_URL}/${PINNED_NVM_WINDOWS_VERSION}/nvm-noinstall.zip`,
      official: true,
      note: 'Download nvm-windows from the official coreybutler GitHub release.',
    },
    {
      kind: 'mirror',
      tool: 'node',
      url: NODEJS_DIST_BASE_URL,
      official: true,
      note: 'Force nvm-windows to download Node.js from nodejs.org.',
    },
  ]
}

/**
 * 供网络预检/增强预检复用下载计划，不产生副作用。
 * 这里会先标准化参数并校验主机白名单，保证预检和真实安装看到同一计划。
 */
export function planNodeDownloads(input: PluginExecutionInput): DownloadArtifact[] {
  const params = toNodeParams(input)
  const downloads = buildDownloadPlan(params)
  assertOfficialDownloadPlan(downloads)
  return downloads
}

/** 统一执行官方下载白名单校验，预检和安装共用。 */
function assertOfficialDownloadPlan(downloads: DownloadArtifact[]): void {
  validateOfficialDownloads(downloads)
}

/**
 * 校验并收窄插件输入。
 *
 * 所有必填路径必须在进入命令生成前可用；允许通过 `ENVSETUP_INSTALL_ROOT`
 * 兼容命令行场景，但不会猜测用户主目录。平台/管理器/版本任一非法即失败，
 * 避免生成半套 nvm 或直装命令。
 */
function toNodeParams(input: PluginExecutionInput): NodePluginParams {
  const locale = input.locale ?? DEFAULT_LOCALE

  if (input.nodeManager !== 'node' && input.nodeManager !== 'nvm') {
    throw new Error(
      translate(locale, {
        'zh-CN': 'node-env 需要 nodeManager=node|nvm',
        en: 'node-env requires nodeManager=node|nvm',
      }),
    )
  }

  if (typeof input.nodeVersion !== 'string' || input.nodeVersion.length === 0) {
    throw new Error(
      translate(locale, {
        'zh-CN': 'node-env 缺少 nodeVersion',
        en: 'node-env requires nodeVersion',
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
        'zh-CN': 'node-env 缺少工具安装根目录',
        en: 'node-env requires an install root directory',
      }),
    )
  }

  if (typeof input.npmCacheDir !== 'string' || typeof input.npmGlobalPrefix !== 'string') {
    throw new Error(
      translate(locale, {
        'zh-CN': 'node-env 缺少 npm 缓存目录或全局安装目录',
        en: 'node-env requires npm cache and global prefix paths',
      }),
    )
  }

  if (input.platform !== 'darwin' && input.platform !== 'win32' && input.platform !== 'linux') {
    throw new Error(
      translate(locale, {
        'zh-CN': 'node-env 仅支持 darwin、win32 和 linux',
        en: 'node-env supports only darwin, win32 and linux',
      }),
    )
  }

  return {
    nodeManager: input.nodeManager,
    nodeVersion: input.nodeVersion,
    installRootDir,
    npmCacheDir: input.npmCacheDir,
    npmGlobalPrefix: input.npmGlobalPrefix,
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
 * 有下载结果时只解压本地归档；无下载结果（直接调用构建函数）时退化为
 * curl + shasum 自包含脚本。缓存解压目录存在时复制到版本化安装目录，
 * 避免把缓存当作可运行安装。
 */
function buildDarwinStandaloneCommands(
  input: NodePluginParams,
  resolvedDownloads?: DownloadResolvedArtifact[],
  cachedArchiveDir?: string,
): string[] {
  const installPaths = resolveNodeInstallPaths(input)
  const archiveUrl = buildNodeArchiveUrl(input)
  const checksumUrl = buildNodeChecksumUrl(input)
  const archiveName = resolveNodeArchiveBasename(input)
  const localArchivePath =
    resolveDownloadedArtifactPath(resolvedDownloads, 'node') ??
    `${installPaths.installRootDir}/${archiveName}`
  const extractedNodeDir = archiveName.replace(/\.tar\.gz$/, '')

  const commands = [
    `mkdir -p ${quoteShell(installPaths.installRootDir)} ${quoteShell(input.npmCacheDir)} ${quoteShell(input.npmGlobalPrefix)}`,
  ]

  if (!resolvedDownloads) {
    const archivePath = `${installPaths.installRootDir}/${archiveName}`
    const checksumPath = `${installPaths.installRootDir}/SHASUMS256.txt`
    commands.push(
      `curl -fsSL ${quoteShell(archiveUrl)} -o ${quoteShell(archivePath)}`,
      `curl -fsSL ${quoteShell(checksumUrl)} -o ${quoteShell(checksumPath)}`,
      `(cd ${quoteShell(installPaths.installRootDir)} && grep ${quoteShell(` ${archiveName}$`)} SHASUMS256.txt | shasum -a 256 -c -)`,
    )
  }

  if (cachedArchiveDir) {
    commands.push(
      `rm -rf ${quoteShell(installPaths.standaloneNodeDir)}`,
      `mkdir -p ${quoteShell(installPaths.standaloneNodeDir)}`,
      `cp -R ${quoteShell(`${cachedArchiveDir}/.`)} ${quoteShell(installPaths.standaloneNodeDir)}`,
    )
  } else {
    commands.push(
      `tar -xzf ${quoteShell(localArchivePath)} -C ${quoteShell(installPaths.installRootDir)}`,
      `rm -rf ${quoteShell(installPaths.standaloneNodeDir)} && mv ${quoteShell(`${installPaths.installRootDir}/${extractedNodeDir}`)} ${quoteShell(installPaths.standaloneNodeDir)}`,
    )
  }

  commands.push(
    `export PATH=${quoteShellDouble(`${installPaths.standaloneNodeBinDir}:$PATH`)} && node --version`,
  )

  return commands
}

/**
 * macOS nvm 命令。
 *
 * nvm 是 shell 函数，必须 source nvm.sh 后执行；安装前清空 npm_command_prefix
 * 相关变量，防止父进程的 npm 配置影响 nvm install 的全局目录。
 */
function buildDarwinNvmCommands(
  input: NodePluginParams,
  resolvedDownloads?: DownloadResolvedArtifact[],
  cachedArchiveDir?: string,
): string[] {
  const installPaths = resolveNodeInstallPaths(input)
  const archiveUrl = `${NVM_ARCHIVE_BASE_URL}/v${PINNED_NVM_VERSION}.tar.gz`
  const archivePath =
    resolveDownloadedArtifactPath(resolvedDownloads, 'nvm') ??
    `${installPaths.installRootDir}/nvm-v${PINNED_NVM_VERSION}.tar.gz`
  const extractedDir = `${installPaths.installRootDir}/nvm-${PINNED_NVM_VERSION}`

  const commands = [
    `mkdir -p ${quoteShell(installPaths.installRootDir)} ${quoteShell(installPaths.nvmDir)} ${quoteShell(input.npmCacheDir)} ${quoteShell(input.npmGlobalPrefix)}`,
  ]

  if (!resolvedDownloads) {
    commands.push(`curl -fsSL ${quoteShell(archiveUrl)} -o ${quoteShell(archivePath)}`)
  }

  if (cachedArchiveDir) {
    commands.push(`cp -R ${quoteShell(`${cachedArchiveDir}/.`)} ${quoteShell(installPaths.nvmDir)}`)
  } else {
    commands.push(
      `tar -xzf ${quoteShell(archivePath)} -C ${quoteShell(installPaths.installRootDir)}`,
      `cp -R ${quoteShell(`${extractedDir}/.`)} ${quoteShell(installPaths.nvmDir)}`,
      `rm -rf ${quoteShell(extractedDir)}${resolvedDownloads ? '' : ` ${quoteShell(archivePath)}`}`,
    )
  }

  commands.push(
    `unset npm_config_prefix NPM_CONFIG_PREFIX npm_config_globalconfig NPM_CONFIG_GLOBALCONFIG PREFIX; export NVM_DIR=${quoteShell(installPaths.nvmDir)} NVM_NODEJS_ORG_MIRROR=${quoteShell(installPaths.nvmNodeMirror)} && . ${quoteShell(`${installPaths.nvmDir}/nvm.sh`)} && nvm install ${input.nodeVersion} && nvm alias default ${input.nodeVersion}`,
  )

  return commands
}

/**
 * Windows 直装命令。
 *
 * 下载结果存在时使用核心层已完成校验的本地归档；否则在 PowerShell 内下载
 * 并用 .NET SHA256 校验。归档解压后移动到独立的版本目录，避免官方 zip 的
 * 顶层目录名变化导致 PATH 指错。
 */
function buildWindowsStandaloneCommands(
  input: NodePluginParams,
  resolvedDownloads?: DownloadResolvedArtifact[],
  cachedArchiveDir?: string,
): string[] {
  const installPaths = resolveNodeInstallPaths(input)
  const archiveUrl = buildNodeArchiveUrl(input)
  const checksumUrl = buildNodeChecksumUrl(input)
  const archiveName = resolveNodeArchiveBasename(input)
  const archivePath =
    resolveDownloadedArtifactPath(resolvedDownloads, 'node') ??
    `${installPaths.installRootDir}\\${archiveName}`
  const extractedNodeDir = `${installPaths.installRootDir}\\${archiveName.replace(/\.zip$/, '')}`
  const commands = [
    `New-Item -ItemType Directory -Force -Path ${quotePowerShell(installPaths.installRootDir)} | Out-Null`,
    `New-Item -ItemType Directory -Force -Path ${quotePowerShell(input.npmCacheDir)} | Out-Null`,
    `New-Item -ItemType Directory -Force -Path ${quotePowerShell(input.npmGlobalPrefix)} | Out-Null`,
  ]

  if (!resolvedDownloads) {
    const checksumPath = `${installPaths.installRootDir}\\SHASUMS256.txt`
    const checksumValidationCommand = [
      `$expectedHash = ((Select-String -Path ${quotePowerShell(checksumPath)} -Pattern ${quotePowerShell(` ${archiveName}$`)}).Line -split '\\s+')[0]`,
      `if (-not $expectedHash) { throw 'Failed to locate Node.js checksum entry.' }`,
      `$_archive = [System.IO.Path]::GetFullPath(${quotePowerShell(archivePath)})`,
      '$_sha256 = [System.Security.Cryptography.SHA256]::Create()',
      '$_stream = [System.IO.File]::OpenRead($_archive)',
      "try { $_actualHash = ([System.BitConverter]::ToString($_sha256.ComputeHash($_stream))).Replace('-', '').ToLower() } finally { $_stream.Dispose(); $_sha256.Dispose() }",
      `if ($_actualHash -ne $expectedHash.ToLower()) { throw 'Node.js checksum verification failed.' }`,
    ].join('; ')

    commands.push(
      `Invoke-WebRequest -Uri ${quotePowerShell(archiveUrl)} -OutFile ${quotePowerShell(archivePath)}`,
      `Invoke-WebRequest -Uri ${quotePowerShell(checksumUrl)} -OutFile ${quotePowerShell(checksumPath)}`,
      checksumValidationCommand,
    )
  }

  if (cachedArchiveDir) {
    commands.push(
      `if (Test-Path ${quotePowerShell(installPaths.standaloneNodeDir)}) { Remove-Item -LiteralPath ${quotePowerShell(installPaths.standaloneNodeDir)} -Recurse -Force }`,
      `New-Item -ItemType Directory -Force -Path ${quotePowerShell(installPaths.standaloneNodeDir)} | Out-Null`,
      `Copy-Item -Path (Join-Path ${quotePowerShell(cachedArchiveDir)} '*') -Destination ${quotePowerShell(installPaths.standaloneNodeDir)} -Recurse -Force`,
    )
  } else {
    commands.push(
      `tar -xf ${quotePowerShell(archivePath)} -C ${quotePowerShell(installPaths.installRootDir)}; if ($LASTEXITCODE -ne 0) { throw 'Archive extraction failed' }`,
      `if (Test-Path ${quotePowerShell(installPaths.standaloneNodeDir)}) { Remove-Item -LiteralPath ${quotePowerShell(installPaths.standaloneNodeDir)} -Recurse -Force }`,
      `Move-Item -LiteralPath ${quotePowerShell(extractedNodeDir)} -Destination ${quotePowerShell(installPaths.standaloneNodeDir)} -Force`,
    )
  }

  commands.push(`$env:Path = ${quotePowerShell(`${installPaths.standaloneNodeBinDir};$env:Path`)}`)

  return commands
}

/**
 * Windows nvm 命令。
 *
 * settings.txt 固定 root/path/arch/node_mirror；nvm use 后若 junction 未生成，
 * 主动用 mklink /J 创建。注意不能在 nvm use 前创建 node-current 普通目录，
 * 否则 junction 无法建立。
 */
function buildWindowsNvmCommands(
  input: NodePluginParams,
  resolvedDownloads?: DownloadResolvedArtifact[],
  cachedArchiveDir?: string,
): string[] {
  const installPaths = resolveNodeInstallPaths(input)
  const archiveUrl = `${NVM_WINDOWS_RELEASE_BASE_URL}/${PINNED_NVM_WINDOWS_VERSION}/nvm-noinstall.zip`
  const archivePath =
    resolveDownloadedArtifactPath(resolvedDownloads, 'nvm-windows') ??
    `${installPaths.installRootDir}\\nvm-noinstall.zip`
  const settingsPath = `${installPaths.nvmDir}\\settings.txt`

  const commands = [
    `New-Item -ItemType Directory -Force -Path ${quotePowerShell(installPaths.installRootDir)} | Out-Null`,
    `New-Item -ItemType Directory -Force -Path ${quotePowerShell(installPaths.nvmDir)} | Out-Null`,
    // 不要提前创建 nvm 的 node-current 目录；nvm-windows 会在 `nvm use` 时把它建成目录联接。
    // 如果这里先建成普通目录，后续联接将无法建立，导致切换版本失败。
    `New-Item -ItemType Directory -Force -Path ${quotePowerShell(input.npmCacheDir)} | Out-Null`,
    `New-Item -ItemType Directory -Force -Path ${quotePowerShell(input.npmGlobalPrefix)} | Out-Null`,
  ]

  if (!resolvedDownloads) {
    commands.push(
      `Invoke-WebRequest -Uri ${quotePowerShell(archiveUrl)} -OutFile ${quotePowerShell(archivePath)}`,
    )
  }

  if (cachedArchiveDir) {
    commands.push(
      `Copy-Item -Path (Join-Path ${quotePowerShell(cachedArchiveDir)} '*') -Destination ${quotePowerShell(installPaths.nvmDir)} -Recurse -Force`,
    )
  } else {
    commands.push(
      `tar -xf ${quotePowerShell(archivePath)} -C ${quotePowerShell(installPaths.nvmDir)}; if ($LASTEXITCODE -ne 0) { throw 'Archive extraction failed' }`,
    )
  }

  commands.push(
    `@('root: ${installPaths.nvmDir}','path: ${installPaths.nvmWindowsSymlinkDir}','arch: 64','proxy: none','node_mirror: ${NODEJS_DIST_BASE_URL}/') | Set-Content -LiteralPath ${quotePowerShell(settingsPath)} -Encoding ASCII`,
    `$ErrorActionPreference = 'Stop'; $_nvm = [System.IO.Path]::GetFullPath(${quotePowerShell(installPaths.nvmDir)}); $_sym = [System.IO.Path]::GetFullPath(${quotePowerShell(installPaths.nvmWindowsSymlinkDir)}); $_ver = "$_nvm\\v${input.nodeVersion}"; $env:NVM_HOME = $_nvm; $env:NVM_SYMLINK = $_sym; $env:Path = $_nvm + ';' + $_sym + ';' + $env:Path; & "$_nvm\\nvm.exe" install ${input.nodeVersion}; if ($LASTEXITCODE -ne 0) { throw "nvm install failed (exit code $LASTEXITCODE)" }; & "$_nvm\\nvm.exe" use ${input.nodeVersion}; if (!(Test-Path "$_sym\\node.exe")) { if (Test-Path $_sym) { Remove-Item -LiteralPath $_sym -Recurse -Force }; cmd /c mklink /J "$_sym" "$_ver"; if (!(Test-Path "$_sym\\node.exe")) { throw "junction creation failed" } }`,
  )

  return commands
}

/** 根据平台和安装方式选择具体命令构建器；缓存目录按安装方式传入。 */
export function buildInstallCommands(
  input: NodePluginParams,
  resolvedDownloads?: DownloadResolvedArtifact[],
  preparedSources?: PreparedNodeInstallSources,
): string[] {
  if (input.platform !== 'win32') {
    return input.nodeManager === 'nvm'
      ? buildDarwinNvmCommands(input, resolvedDownloads, preparedSources?.nvmArchiveDir)
      : buildDarwinStandaloneCommands(input, resolvedDownloads, preparedSources?.nodeArchiveDir)
  }

  return input.nodeManager === 'nvm'
    ? buildWindowsNvmCommands(input, resolvedDownloads, preparedSources?.nvmWindowsArchiveDir)
    : buildWindowsStandaloneCommands(input, resolvedDownloads, preparedSources?.nodeArchiveDir)
}

/**
 * 验证命令。
 *
 * 不只检查 `node --version`，还读取 npm cache/prefix，确认 PATH 和 npm 配置
 * 指向本次安装；nvm 流通过 nvm which 确认版本由 nvm 管理。
 */
function buildVerifyCommands(input: NodePluginParams): string[] {
  const installPaths = resolveNodeInstallPaths(input)

  if (input.platform !== 'win32' && input.nodeManager === 'nvm') {
    return [
      `unset npm_config_prefix NPM_CONFIG_PREFIX npm_config_globalconfig NPM_CONFIG_GLOBALCONFIG PREFIX; export NVM_DIR=${quoteShell(installPaths.nvmDir)} NVM_NODEJS_ORG_MIRROR=${quoteShell(installPaths.nvmNodeMirror)} && . ${quoteShell(`${installPaths.nvmDir}/nvm.sh`)} && nvm exec ${input.nodeVersion} node --version && nvm which ${input.nodeVersion}`,
      `unset npm_config_prefix NPM_CONFIG_PREFIX npm_config_globalconfig NPM_CONFIG_GLOBALCONFIG PREFIX; export NVM_DIR=${quoteShell(installPaths.nvmDir)} NVM_NODEJS_ORG_MIRROR=${quoteShell(installPaths.nvmNodeMirror)} && . ${quoteShell(`${installPaths.nvmDir}/nvm.sh`)} && nvm exec ${input.nodeVersion} npm config get cache && nvm exec ${input.nodeVersion} npm config get prefix`,
    ]
  }

  if (input.platform !== 'win32') {
    return [
      `export PATH=${quoteShellDouble(`${installPaths.standaloneNodeBinDir}:$PATH`)} && node --version`,
      `export PATH=${quoteShellDouble(`${installPaths.standaloneNodeBinDir}:$PATH`)} && npm config get cache`,
      `export PATH=${quoteShellDouble(`${installPaths.standaloneNodeBinDir}:$PATH`)} && npm config get prefix`,
    ]
  }

  if (input.nodeManager === 'nvm') {
    return [
      `$_nvm = [System.IO.Path]::GetFullPath(${quotePowerShell(installPaths.nvmDir)}); $_sym = [System.IO.Path]::GetFullPath(${quotePowerShell(`${installPaths.nvmDir}\\v${input.nodeVersion}`)}); $env:NVM_HOME = $_nvm; $env:NVM_SYMLINK = $_sym; $env:Path = $_nvm + ';' + $_sym + ';' + $env:Path; & "$_sym\\node.exe" --version; & "$_sym\\npm.cmd" config get cache; & "$_sym\\npm.cmd" config get prefix`,
    ]
  }

  return [
    `$_bin = [System.IO.Path]::GetFullPath(${quotePowerShell(installPaths.standaloneNodeBinDir)}); $_node = Join-Path $_bin 'node.exe'; $_npm = Join-Path $_bin 'npm.cmd'; & $_node --version; & $_npm config get cache; & $_npm config get prefix`,
  ]
}

/**
 * 顺序执行安装/验证命令并推送进度。
 *
 * 每条命令产生 command_start/done/error；失败时把已聚合输出附加到错误上，
 * 便于上层保存完整安装日志。Windows 使用 PowerShell，其他平台使用 sh。
 */
async function runCommands(
  commands: string[],
  platform: NodePluginParams['platform'],
  onProgress?: (event: TaskProgressEvent) => void,
  signal?: AbortSignal,
  pluginId = 'node-env',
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
          : await execFileAsync('sh', ['-c', command], { signal })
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
      onProgress?.({
        taskId: '',
        pluginId,
        type: 'command_error',
        message: command,
        commandIndex: index + 1,
        commandTotal: commands.length,
        output: [e.stdout?.trim(), e.stderr?.trim(), e.message ?? String(err)]
          .filter(Boolean)
          .join('\n'),
        timestamp: new Date().toISOString(),
      })
      throw Object.assign(new Error(e.message ?? String(err)), { commandOutput: output })
    }
  }
  return output
}

const nodeEnvPlugin = {
  async install(input: PluginExecutionInput): Promise<PluginInstallResult> {
    // dry-run 只返回计划与命令；real-run 才下载、解压并执行系统变更。
    const params = toNodeParams(input)
    const installPaths = resolveNodeInstallPaths(params)
    const downloads = buildDownloadPlan(params)
    const envChanges = buildNodeEnvChanges(params)
    let commands = buildInstallCommands(params)

    assertOfficialDownloadPlan(downloads)

    const logs = [
      `manager=${params.nodeManager}`,
      `version=${params.nodeVersion}`,
      `installRoot=${params.installRootDir}`,
      `cache=${params.npmCacheDir}`,
      `prefix=${params.npmGlobalPrefix}`,
      `nodeSource=${downloads.find((download) => download.tool === 'node')?.url ?? NODEJS_DIST_BASE_URL}`,
      `mode=${params.dryRun ? 'dry-run' : 'real-run'}`,
    ]

    if (!params.dryRun) {
      if (!params.downloadCacheDir) {
        throw Object.assign(new Error('Download cache directory is required for real-run'), {
          code: 'DOWNLOAD_FAILED',
        })
      }

      const downloadStartedAt = Date.now()
      // 下载前先校验白名单；downloadArtifacts 内部仍会再次校验并校验 checksum。
      const resolvedDownloads = await downloadArtifacts({
        signal: input.signal,
        onProgress: createDownloadReporter(input, 'node-env'),
        downloads,
        cacheDir: params.downloadCacheDir,
      })
      reportInstallationPhase(input, 'node-env')
      logs.push(
        ...resolvedDownloads.map(
          (item) =>
            `download_cache_hit=${item.cacheHit} ${item.artifact.url} localPath=${item.localPath}`,
        ),
      )
      appendPhaseLog(logs, 'download', downloadStartedAt, `artifacts=${resolvedDownloads.length}`)

      let preparedSources: PreparedNodeInstallSources | undefined
      if (params.extractedCacheDir) {
        const extractStartedAt = Date.now()
        preparedSources = await prepareInstallSources(params, resolvedDownloads)
        if (preparedSources.entries.length > 0) {
          logs.push(
            ...preparedSources.entries.map(
              (entry) =>
                `extract_cache_hit=${entry.cacheHit} ${entry.label} sourcePath=${entry.path}`,
            ),
          )
          appendPhaseLog(
            logs,
            'extract_cache',
            extractStartedAt,
            `artifacts=${preparedSources.entries.length}`,
          )
        }
      }

      commands = buildInstallCommands(params, resolvedDownloads, preparedSources)
      // 在第一条可能改变系统的命令前保存检查点，崩溃后仍可恢复/回滚。
      await checkpointInstall(input)
      const commandStartedAt = Date.now()
      const cmdOutput = await runCommands(commands, params.platform, input.onProgress, input.signal)
      logs.push(...cmdOutput)
      appendPhaseLog(logs, 'install_commands', commandStartedAt, `commands=${commands.length}`)
    }

    return {
      status: 'installed_unverified',
      executionMode: params.dryRun ? 'dry_run' : 'real_run',
      version: params.nodeVersion,
      paths: {
        installRootDir: params.installRootDir,
        nodeInstallDir: installPaths.standaloneNodeDir,
        nvmDir: installPaths.nvmDir,
        npmCacheDir: params.npmCacheDir,
        npmGlobalPrefix: params.npmGlobalPrefix,
      },
      envChanges,
      downloads,
      commands,
      logs,
      summary: params.dryRun
        ? 'Prepared an official-source dry-run plan for the frontend environment.'
        : 'Completed the official-source frontend environment install commands.',
      context: {
        nodeManager: params.nodeManager,
        nodeVersion: params.nodeVersion,
      },
    }
  },

  async verify(
    input: PluginExecutionInput & { installResult: PluginInstallResult },
  ): Promise<PluginVerifyResult> {
    const params = toNodeParams(input)
    const downloads = buildDownloadPlan(params)
    const locale = input.locale ?? DEFAULT_LOCALE

    assertOfficialDownloadPlan(downloads)

    if (params.dryRun) {
      // dry-run 的“验证”只检查计划是否完整，不访问真实 Node。
      return {
        status: 'verified_success',
        checks:
          locale === 'zh-CN'
            ? [
                `计划安装的 Node 版本：${params.nodeVersion}`,
                `计划设置的工具安装根目录：${params.installRootDir}`,
                `计划使用的官方下载源：${downloads.map((download) => download.url).join(' | ')}`,
                `计划设置的 npm 缓存目录：${params.npmCacheDir}`,
                `计划设置的 npm 全局安装目录：${params.npmGlobalPrefix}`,
              ]
            : [
                `Planned Node version: ${params.nodeVersion}`,
                `Planned tool install root: ${params.installRootDir}`,
                `Planned official download sources: ${downloads.map((download) => download.url).join(' | ')}`,
                `Planned npm cache directory: ${params.npmCacheDir}`,
                `Planned npm global install directory: ${params.npmGlobalPrefix}`,
              ],
      }
    }

    const verifyOutput = await runCommands(
      buildVerifyCommands(params),
      params.platform,
      input.onProgress,
      input.signal,
    )

    const actualVersion = verifyOutput
      .filter((line) => !line.startsWith('$ '))
      .join('\n')
      .match(/(?:^|\n)v(\d+\.\d+\.\d+)/)?.[1]
    return {
      // 验证目标安装，避免 nvm 的默认版本掩盖所选版本的状态。
      status: 'verified_success',
      version: actualVersion,
      checks: [
        ...(locale === 'zh-CN'
          ? [
              `已校验 Node 版本：${params.nodeVersion}`,
              `已校验工具安装根目录：${params.installRootDir}`,
              `已校验 npm 缓存目录：${params.npmCacheDir}`,
              `已校验 npm 全局安装目录：${params.npmGlobalPrefix}`,
            ]
          : [
              `Verified Node version: ${params.nodeVersion}`,
              `Verified tool install root: ${params.installRootDir}`,
              `Verified npm cache directory: ${params.npmCacheDir}`,
              `Verified npm global install directory: ${params.npmGlobalPrefix}`,
            ]),
        ...verifyOutput,
      ],
    }
  },
}

export default nodeEnvPlugin
