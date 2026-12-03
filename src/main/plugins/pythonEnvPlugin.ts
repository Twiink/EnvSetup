import { createDownloadReporter, reportInstallationPhase } from '../core/progress'
/**
 * Python 安装插件（python.org 原生安装器 + Miniconda）。
 *
 * macOS 原生流使用官方 .pkg，但只选择 PythonFramework/PythonInstallPip 组件，
 * 安装后配置证书信任并保留卸载所需 receipt/安装器；Windows 原生流使用完整
 * 当前用户安装器，保留 `.envsetup-uninstall.exe`。Conda 流下载 Miniconda，
 * 静默安装后安装/切换到指定 Python 版本。
 *
 * 原生安装具有“系统登记”语义：若目标已完整安装且版本匹配，插件直接复用，
 * 不重新执行安装器，避免破坏用户现有 Python。
 */

import { dirname, win32 } from 'node:path'
import { buildPythonEnvChanges, resolvePythonInstallPaths } from '../core/platform'
import { downloadArtifacts, validateOfficialDownloads } from '../core/download'
import { execFileAsync } from '../core/exec'
import type {
  AppLocale,
  DownloadArtifact,
  DownloadResolvedArtifact,
  PythonPluginParams,
  PluginExecutionInput,
  PluginInstallResult,
  PluginVerifyResult,
  TaskProgressEvent,
  Primitive,
} from '../core/contracts'
import { DEFAULT_LOCALE } from '../../shared/locale'
import { checkpointInstall } from '../core/installCheckpoint'
import { executePlatformCommand } from '../core/elevation'
import {
  inspectNativePython,
  nativePythonTrackedPaths,
  pythonDevelopmentCheck,
  withMacPythonChoices,
  windowsPythonInstallCommand,
  windowsPythonUninstallCommand,
  writeNativePythonOwnership,
  macPythonForgetCommand,
  macPythonCertificateSetup,
} from '../core/nativePython'

const PYTHON_FTP_BASE_URL = 'https://www.python.org/ftp/python'
const MINICONDA_BASE_URL = 'https://repo.anaconda.com/miniconda'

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

/** 按工具和可选文件名定位下载缓存；Conda 同工具只包含一个安装器。 */
function resolveDownloadedArtifactPath(
  resolvedDownloads: DownloadResolvedArtifact[] | undefined,
  tool: DownloadArtifact['tool'],
  fileName?: string,
): string | undefined {
  const matchingDownloads = resolvedDownloads?.filter((item) => item.artifact.tool === tool) ?? []
  if (!fileName) {
    return matchingDownloads[0]?.localPath
  }

  return matchingDownloads.find((item) => item.artifact.fileName === fileName)?.localPath
}

/** 记录阶段耗时。 */
function appendPhaseLog(logs: string[], phase: string, startedAt: number, detail?: string): void {
  const suffix = detail ? ` ${detail}` : ''
  logs.push(`phase=${phase} durationMs=${Date.now() - startedAt}${suffix}`)
}

/** Python macOS 通用安装器架构名。 */
function resolvePythonArch(): string {
  return process.arch === 'x64' ? 'x86_64' : 'arm64'
}

/** 官方 Windows 安装器文件名固定为 amd64.exe。 */
function buildPythonWindowsInstallerUrl(input: PythonPluginParams): string {
  return `${PYTHON_FTP_BASE_URL}/${input.pythonVersion}/python-${input.pythonVersion}-amd64.exe`
}

/** Miniconda 的“latest”安装器按平台/架构选择，版本由安装器自身决定。 */
function buildMinicondaUrl(input: PythonPluginParams): string {
  if (input.platform === 'linux') return `${MINICONDA_BASE_URL}/Miniconda3-latest-Linux-x86_64.sh`
  if (input.platform === 'darwin') {
    const arch = resolvePythonArch()
    return `${MINICONDA_BASE_URL}/Miniconda3-latest-MacOSX-${arch}.sh`
  }
  return `${MINICONDA_BASE_URL}/Miniconda3-latest-Windows-x86_64.exe`
}

/**
 * 生成 Python 下载计划。
 *
 * `python`/`pkg` 使用 python.org 安装器；`conda` 只需 Miniconda。
 * 原生安装器没有稳定公开 checksum 列表，因此依赖 HTTPS 官方源和安装器自身签名，
 * 下载主机仍受统一白名单保护。
 */
function buildDownloadPlan(input: PythonPluginParams): DownloadArtifact[] {
  if (input.platform === 'linux' && input.pythonManager === 'python') {
    return [
      {
        kind: 'archive',
        tool: 'python',
        url: `${PYTHON_FTP_BASE_URL}/${input.pythonVersion}/Python-${input.pythonVersion}.tgz`,
        fileName: `Python-${input.pythonVersion}.tgz`,
        official: true,
        note: 'Build the official CPython source in a user-owned directory.',
      },
    ]
  }
  if (input.pythonManager === 'python') {
    if (input.platform === 'darwin') {
      // macOS 直接安装优先走官方 .pkg，避免源码编译过慢。
      return [
        {
          kind: 'installer',
          tool: 'python',
          url: buildPythonPkgUrl(input),
          official: true,
          note: 'Download the official Python .pkg installer from python.org.',
          fileName: `python-${input.pythonVersion}-macos11.pkg`,
        },
      ]
    }
    return [
      {
        kind: 'installer',
        tool: 'python',
        url: buildPythonWindowsInstallerUrl(input),
        official: true,
        note: 'Download the complete official Python installer.',
        fileName: `python-${input.pythonVersion}-amd64.exe`,
      },
    ]
  }

  if (input.pythonManager === 'pkg') {
    return [
      {
        kind: 'installer',
        tool: 'python',
        url: buildPythonPkgUrl(input),
        official: true,
        note: 'Download the official Python .pkg installer from python.org.',
        fileName: `python-${input.pythonVersion}-macos11.pkg`,
      },
    ]
  }

  // conda 模式只需要下载 Miniconda 安装器。
  return [
    {
      kind: 'installer',
      tool: 'miniconda',
      url: buildMinicondaUrl(input),
      official: true,
      note: 'Download the Miniconda installer from repo.anaconda.com.',
      fileName:
        input.platform === 'linux'
          ? 'Miniconda3-latest-Linux-x86_64.sh'
          : input.platform === 'darwin'
            ? `Miniconda3-latest-MacOSX-${resolvePythonArch()}.sh`
            : 'Miniconda3-latest-Windows-x86_64.exe',
    },
  ]
}

/** 供网络预检复用的下载计划入口。 */
export function planPythonDownloads(input: PluginExecutionInput): DownloadArtifact[] {
  const params = toPythonParams(input)
  const downloads = buildDownloadPlan(params)
  assertOfficialDownloadPlan(downloads)
  return downloads
}

/** 校验所有计划下载的主机和 checksum 来源，预检与安装使用同一安全规则。 */
function assertOfficialDownloadPlan(downloads: DownloadArtifact[]): void {
  validateOfficialDownloads(downloads)
}

/** 校验管理器/版本/路径/平台；pkg 明确限制在 macOS。 */
function toPythonParams(input: PluginExecutionInput): PythonPluginParams {
  const locale = input.locale ?? DEFAULT_LOCALE

  if (
    input.pythonManager !== 'python' &&
    input.pythonManager !== 'conda' &&
    input.pythonManager !== 'pkg'
  ) {
    throw new Error(
      translate(locale, {
        'zh-CN': 'python-env 需要 pythonManager=python|conda|pkg',
        en: 'python-env requires pythonManager=python|conda|pkg',
      }),
    )
  }

  if (typeof input.pythonVersion !== 'string' || input.pythonVersion.length === 0) {
    throw new Error(
      translate(locale, {
        'zh-CN': 'python-env 缺少 pythonVersion',
        en: 'python-env requires pythonVersion',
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
        'zh-CN': 'python-env 缺少工具安装根目录',
        en: 'python-env requires an install root directory',
      }),
    )
  }

  if (input.platform !== 'darwin' && input.platform !== 'win32' && input.platform !== 'linux') {
    throw new Error(
      translate(locale, {
        'zh-CN': 'python-env 仅支持 darwin、win32 和 linux',
        en: 'python-env supports only darwin, win32 and linux',
      }),
    )
  }

  if (input.pythonManager === 'pkg' && input.platform !== 'darwin') {
    throw new Error(
      translate(locale, {
        'zh-CN': 'python-env 的 pkg 管理器仅支持 macOS',
        en: 'python-env pkg manager is only supported on macOS',
      }),
    )
  }

  return {
    pythonManager: input.pythonManager,
    pythonVersion: input.pythonVersion,
    installRootDir,
    condaEnvName: typeof input.condaEnvName === 'string' ? input.condaEnvName : undefined,
    platform: input.platform,
    dryRun: input.dryRun,
    signal: input.signal,
    downloadCacheDir:
      typeof input.downloadCacheDir === 'string' ? input.downloadCacheDir : undefined,
    extractedCacheDir:
      typeof input.extractedCacheDir === 'string' ? input.extractedCacheDir : undefined,
  }
}

/** 官方 macOS 安装器 URL；Python 3.13 等版本仍发布 macos11.pkg 通用包。 */
function buildPythonPkgUrl(input: PythonPluginParams): string {
  return `${PYTHON_FTP_BASE_URL}/${input.pythonVersion}/python-${input.pythonVersion}-macos11.pkg`
}

/**
 * macOS 原生安装命令。
 *
 * 安装器必须使用事先生成的 choices plist 只装框架和 pip；安装后立即配置
 * 证书信任并检查 pip。命令会在 runCommands 中被提升权限执行。
 */
function buildDarwinPkgCommands(
  input: PythonPluginParams,
  resolvedDownloads?: DownloadResolvedArtifact[],
  choicesPath?: string,
): string[] {
  const paths = resolvePythonInstallPaths(input)
  const installer =
    resolveDownloadedArtifactPath(resolvedDownloads, 'python') ??
    `${input.downloadCacheDir ?? '/tmp'}/python-${input.pythonVersion}-macos11.pkg`
  return [
    ...(resolvedDownloads
      ? []
      : [`curl -fsSL ${quoteShell(buildPythonPkgUrl(input))} -o ${quoteShell(installer)}`]),
    `/usr/sbin/installer -pkg ${quoteShell(installer)} -applyChoiceChangesXML ${quoteShell(choicesPath ?? `${installer}.choices.plist`)} -target /`,
    `${quoteShell(`${paths.standalonePythonBinDir}/python3`)} -c ${quoteShell(macPythonCertificateSetup())}`,
    `${quoteShell(`${paths.standalonePythonBinDir}/python3`)} -m pip --version`,
  ]
}

/**
 * macOS/Linux Conda 安装命令。
 *
 * Miniconda 静默安装到 `-p` 目标；base 环境直接安装/更新 Python，
 * 命名环境则创建独立 env，最终用 conda run 验证版本。
 */
function buildPosixCondaCommands(
  input: PythonPluginParams,
  resolvedDownloads?: DownloadResolvedArtifact[],
): string[] {
  const installPaths = resolvePythonInstallPaths(input)
  const installerUrl = buildMinicondaUrl(input)
  const installerPath =
    resolveDownloadedArtifactPath(
      resolvedDownloads,
      'miniconda',
      input.platform === 'linux'
        ? 'Miniconda3-latest-Linux-x86_64.sh'
        : `Miniconda3-latest-MacOSX-${resolvePythonArch()}.sh`,
    ) ?? `${installPaths.installRootDir}-installer.sh`
  const { condaEnvName } = installPaths

  const commands = [`mkdir -p ${quoteShell(dirname(installPaths.installRootDir))}`]

  if (!resolvedDownloads) {
    commands.push(`curl -fsSL ${quoteShell(installerUrl)} -o ${quoteShell(installerPath)}`)
  }

  commands.push(
    `bash ${quoteShell(installerPath)} -b -p ${quoteShell(installPaths.condaDir)}`,
    ...(resolvedDownloads ? [] : [`rm -f ${quoteShell(installerPath)}`]),
  )

  if (condaEnvName !== 'base') {
    commands.push(
      `eval "$(${quoteShell(`${installPaths.condaDir}/bin/conda`)} shell.bash hook 2> /dev/null)" && conda create -y --override-channels -c conda-forge -n ${quoteShell(condaEnvName)} python=${input.pythonVersion} pip`,
    )
  } else {
    commands.push(
      `eval "$(${quoteShell(`${installPaths.condaDir}/bin/conda`)} shell.bash hook 2> /dev/null)" && conda install -y --override-channels -c conda-forge python=${input.pythonVersion}`,
    )
  }

  commands.push(
    `eval "$(${quoteShell(`${installPaths.condaDir}/bin/conda`)} shell.bash hook 2> /dev/null)" && conda run -n ${quoteShell(condaEnvName)} python --version`,
  )

  return commands
}

/**
 * Windows 原生安装命令。
 *
 * 安装完成后把安装器复制为 `.envsetup-uninstall.exe`，既作为所有权标记，
 * 也确保回滚时不必重新联网寻找“恰好版本”的卸载器。
 */
function buildWindowsStandaloneCommands(
  input: PythonPluginParams,
  resolvedDownloads?: DownloadResolvedArtifact[],
): string[] {
  const paths = resolvePythonInstallPaths(input)
  const installer =
    resolveDownloadedArtifactPath(resolvedDownloads, 'python') ??
    `${input.installRootDir}\\python-${input.pythonVersion}-amd64.exe`
  return [
    `New-Item -ItemType Directory -Force -Path ${quotePowerShell(input.installRootDir)} | Out-Null`,
    ...(resolvedDownloads
      ? []
      : [
          `Invoke-WebRequest -Uri ${quotePowerShell(buildPythonWindowsInstallerUrl(input))} -OutFile ${quotePowerShell(installer)}`,
        ]),
    windowsPythonInstallCommand(installer, paths.standalonePythonDir),
    `Copy-Item -LiteralPath ${quotePowerShell(installer)} -Destination ${quotePowerShell(`${paths.standalonePythonDir}\\.envsetup-uninstall.exe`)} -Force`,
  ]
}

/**
 * Windows Conda 安装命令。
 *
 * 安装器 `/D` 必须放在最后且路径需绝对；安装后按 Scripts/condabin 多个
 * 候选定位 conda，兼容不同 Miniconda 版本。
 */
function buildWindowsCondaCommands(
  input: PythonPluginParams,
  resolvedDownloads?: DownloadResolvedArtifact[],
): string[] {
  const installPaths = resolvePythonInstallPaths(input)
  const installerUrl = buildMinicondaUrl(input)
  const installerPath =
    resolveDownloadedArtifactPath(
      resolvedDownloads,
      'miniconda',
      'Miniconda3-latest-Windows-x86_64.exe',
    ) ?? `${installPaths.installRootDir}-installer.exe`
  const { condaEnvName } = installPaths
  const condaCommandResolver = [
    `$condaCandidates = @([System.IO.Path]::GetFullPath(${quotePowerShell(`${installPaths.condaDir}\\Scripts\\conda.exe`)}), [System.IO.Path]::GetFullPath(${quotePowerShell(`${installPaths.condaDir}\\_conda.exe`)}), [System.IO.Path]::GetFullPath(${quotePowerShell(`${installPaths.condaDir}\\condabin\\conda.bat`)}))`,
    '$condaCommand = $condaCandidates | Where-Object { Test-Path $_ } | Select-Object -First 1',
    `if (-not $condaCommand) { throw 'Failed to locate conda command after Miniconda install.' }`,
  ].join('; ')

  const commands = [
    `New-Item -ItemType Directory -Force -Path ${quotePowerShell(win32.dirname(installPaths.installRootDir))} | Out-Null`,
  ]

  if (!resolvedDownloads) {
    commands.push(
      `Invoke-WebRequest -Uri ${quotePowerShell(installerUrl)} -OutFile ${quotePowerShell(installerPath)}`,
    )
  }

  commands.push(
    `$condaTarget = [System.IO.Path]::GetFullPath(${quotePowerShell(installPaths.condaDir)}); $proc = Start-Process -FilePath ([System.IO.Path]::GetFullPath(${quotePowerShell(installerPath)})) -ArgumentList '/InstallationType=JustMe','/RegisterPython=0','/AddToPath=0','/S',"/D=$condaTarget" -Wait -PassThru; if ($proc.ExitCode -ne 0) { throw "Miniconda installer failed with exit code $($proc.ExitCode)." }`,
    ...(resolvedDownloads
      ? []
      : [`Remove-Item -LiteralPath ${quotePowerShell(installerPath)} -Force`]),
  )

  if (condaEnvName !== 'base') {
    commands.push(
      `${condaCommandResolver}; & $condaCommand create -y --override-channels -c conda-forge -n ${quotePowerShell(condaEnvName)} python=${input.pythonVersion} pip`,
    )
  } else {
    commands.push(
      `${condaCommandResolver}; & $condaCommand install -y --override-channels -c conda-forge python=${input.pythonVersion}`,
    )
  }

  commands.push(
    `${condaCommandResolver}; & $condaCommand run -n ${quotePowerShell(condaEnvName)} python --version`,
  )

  return commands
}

/** 按平台/管理器组合选择命令构建器。 */
export function buildInstallCommands(
  input: PythonPluginParams,
  resolvedDownloads?: DownloadResolvedArtifact[],
  choicesPath?: string,
): string[] {
  if (input.platform === 'linux') {
    if (input.pythonManager === 'conda') return buildPosixCondaCommands(input, resolvedDownloads)
    const paths = resolvePythonInstallPaths(input)
    const archive =
      resolveDownloadedArtifactPath(resolvedDownloads, 'python') ??
      `${input.installRootDir}/Python-${input.pythonVersion}.tgz`
    // 编译目录在安装前删除，避免把大量对象文件纳入日后的快照。
    const source = `${input.installRootDir}/.python-build-${input.pythonVersion}`
    return [
      `mkdir -p ${quoteShell(input.installRootDir)}`,
      ...(resolvedDownloads
        ? []
        : [
            `curl -fsSL ${quoteShell(`${PYTHON_FTP_BASE_URL}/${input.pythonVersion}/Python-${input.pythonVersion}.tgz`)} -o ${quoteShell(archive)}`,
          ]),
      `mkdir -p ${quoteShell(source)} && tar -xzf ${quoteShell(archive)} -C ${quoteShell(source)} --strip-components=1 && cd ${quoteShell(source)} && ./configure --prefix=${quoteShell(paths.standalonePythonDir)} --with-ensurepip=install && make -j2 && make install; result=$?; rm -rf -- ${quoteShell(source)}; exit "$result"`,
    ]
  }
  if (input.platform === 'darwin') {
    if (input.pythonManager === 'conda') return buildPosixCondaCommands(input, resolvedDownloads)
    // macOS 使用官方原生安装器，保持框架的标准安装位置。
    return buildDarwinPkgCommands(input, resolvedDownloads, choicesPath)
  }

  return input.pythonManager === 'conda'
    ? buildWindowsCondaCommands(input, resolvedDownloads)
    : buildWindowsStandaloneCommands(input, resolvedDownloads)
}

/**
 * 验证命令。
 *
 * 除版本和 pip 外，还执行 pythonDevelopmentCheck：创建 venv、构建并离线安装
 * 最小 wheel、导入 ssl/sqlite3/ctypes，覆盖“解释器能运行但开发环境不完整”的情况。
 */
function buildVerifyCommands(input: PythonPluginParams, installedCondaEnvDir?: string): string[] {
  const paths = resolvePythonInstallPaths(input)
  const root =
    input.pythonManager === 'conda'
      ? installedCondaEnvDir || paths.condaEnvDir
      : paths.standalonePythonDir
  const executable = input.platform === 'win32' ? `${root}\\python.exe` : `${root}/bin/python3`
  const code = Buffer.from(pythonDevelopmentCheck()).toString('base64')
  const verify = `import base64; exec(base64.b64decode('${code}'))`
  if (input.platform === 'win32')
    return [
      `& ${quotePowerShell(executable)} --version; if ($LASTEXITCODE -ne 0) { throw 'Python version verification failed' }`,
      `& ${quotePowerShell(executable)} -m pip --version; if ($LASTEXITCODE -ne 0) { throw 'pip verification failed' }`,
      `& ${quotePowerShell(executable)} -c ${quotePowerShell(verify)}; if ($LASTEXITCODE -ne 0) { throw 'Python development verification failed' }`,
    ]
  return [
    `${quoteShell(executable)} --version`,
    `${quoteShell(executable)} -m pip --version`,
    `${quoteShell(executable)} -c ${quoteShell(verify)}`,
  ]
}

/**
 * 逐条执行 Python 安装/验证命令。
 *
 * macOS 原生安装器命令和证书配置命令需要管理员权限；其他命令普通执行。
 * 这与“安装目录属于系统框架”有关，不是所有 Python 操作都提权。
 */
async function runCommands(
  commands: string[],
  platform: PythonPluginParams['platform'],
  onProgress?: (event: TaskProgressEvent) => void,
  signal?: AbortSignal,
  pluginId = 'python-env',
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
          : await executePlatformCommand(command, platform, {
              signal,
              ...(platform === 'linux' ? { maxBuffer: 32 * 1024 * 1024 } : {}),
              elevated:
                command.startsWith('/usr/sbin/installer ') ||
                command.includes('import os, ssl, subprocess, sys'),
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

const pythonEnvPlugin = {
  async install(input: PluginExecutionInput): Promise<PluginInstallResult> {
    // 原生安装会登记系统组件；先读取基线，重试时沿用首次“是否已存在”的判断。
    const params = toPythonParams(input)
    const installPaths = resolvePythonInstallPaths(params)
    const downloads = buildDownloadPlan(params)
    const envChanges = buildPythonEnvChanges(params)
    let commands = buildInstallCommands(params)

    assertOfficialDownloadPlan(downloads)

    const logs = [
      `manager=${params.pythonManager}`,
      `version=${params.pythonVersion}`,
      `installRoot=${params.installRootDir}`,
      `condaEnvName=${installPaths.condaEnvName}`,
      `mode=${params.dryRun ? 'dry-run' : 'real-run'}`,
    ]

    const native = params.pythonManager !== 'conda' && params.platform !== 'linux'
    const previous = input.previousInstallResult?.context
    const ownedRetry =
      previous?.nativePythonBaselineRecorded === true &&
      previous.nativePythonExistedBefore === false
    const detected = !params.dryRun && native && (await inspectNativePython(params, ownedRetry))
    const reused = detected && !ownedRetry
    const existedBefore =
      previous?.nativePythonBaselineRecorded === true
        ? previous.nativePythonExistedBefore === true
        : Boolean(reused)
    const context: Record<string, Primitive> = native
      ? { nativePythonBaselineRecorded: true, nativePythonExistedBefore: existedBefore }
      : {}
    let rollbackCommands = input.previousInstallResult?.rollbackCommands ?? []
    if (reused) {
      // 完整且版本正确的现有安装直接复用，既不下载也不重装。
      commands = []
      logs.push('Reusing the existing complete Python installation.')
    }
    if (!params.dryRun && !reused) {
      if (!params.downloadCacheDir) {
        throw Object.assign(new Error('Download cache directory is required for real-run'), {
          code: 'DOWNLOAD_FAILED',
        })
      }

      const downloadStartedAt = Date.now()
      const resolvedDownloads = await downloadArtifacts({
        signal: input.signal,
        onProgress: createDownloadReporter(input, 'python-env'),
        downloads,
        cacheDir: params.downloadCacheDir,
      })
      reportInstallationPhase(input, 'python-env')
      logs.push(
        ...resolvedDownloads.map(
          (item) =>
            `download_cache_hit=${item.cacheHit} ${item.artifact.url} localPath=${item.localPath}`,
        ),
      )
      appendPhaseLog(logs, 'download', downloadStartedAt, `artifacts=${resolvedDownloads.length}`)

      const execute = async (choicesPath?: string, receipts: string[] = []) => {
        commands = buildInstallCommands(params, resolvedDownloads, choicesPath)
        if (native && !existedBefore)
          // 只有本任务新建的安装才生成卸载命令；复用用户现有 Python 时保持空数组。
          rollbackCommands =
            params.platform === 'win32'
              ? [
                  windowsPythonUninstallCommand(
                    resolveDownloadedArtifactPath(resolvedDownloads, 'python')!,
                  ),
                ]
              : receipts.map(macPythonForgetCommand)
        await checkpointInstall(input, {
          rollbackCommands,
          context,
          paths: Object.fromEntries(
            (native
              ? nativePythonTrackedPaths(params)
              : params.pythonManager === 'conda'
                ? [installPaths.condaDir]
                : [installPaths.standalonePythonDir]
            ).map((path, index) => [`owned${index}`, path]),
          ),
        })
        const commandStartedAt = Date.now()
        logs.push(...(await runCommands(commands, params.platform, input.onProgress, input.signal)))
        if (native && !existedBefore)
          // 写入 receipt 与安装器副本，后续清理/回滚依赖这些系统登记。
          await writeNativePythonOwnership(
            params,
            receipts,
            resolveDownloadedArtifactPath(resolvedDownloads, 'python'),
          )
        if (native && params.platform === 'win32' && !existedBefore)
          // 安装器已在安装目录保存副本，后续回滚命令指向该副本。
          rollbackCommands = [
            windowsPythonUninstallCommand(
              `${installPaths.standalonePythonDir}\\.envsetup-uninstall.exe`,
            ),
          ]
        await checkpointInstall(input, { rollbackCommands, context })
        appendPhaseLog(logs, 'install_commands', commandStartedAt, `commands=${commands.length}`)
      }
      if (native && params.platform === 'darwin')
        // 先解析 pkg 组件并生成最小 choices，再进入下载/执行步骤。
        await withMacPythonChoices(
          resolveDownloadedArtifactPath(resolvedDownloads, 'python')!,
          execute,
        )
      else await execute()
    }

    return {
      status: 'installed_unverified',
      executionMode: params.dryRun ? 'dry_run' : 'real_run',
      version: params.pythonVersion,
      paths: {
        installRootDir: params.installRootDir,
        pythonDir: installPaths.standalonePythonDir,
        condaDir: installPaths.condaDir,
        condaEnvDir: installPaths.condaEnvDir,
      },
      envChanges,
      downloads,
      commands,
      rollbackCommands,
      logs,
      summary: params.dryRun
        ? 'Prepared an official-source dry-run plan for the Python environment.'
        : 'Completed the official-source Python environment install commands.',
      context: {
        ...context,
        pythonManager: params.pythonManager,
        pythonVersion: params.pythonVersion,
        condaEnvName: installPaths.condaEnvName,
      },
    }
  },

  async verify(
    input: PluginExecutionInput & { installResult: PluginInstallResult },
  ): Promise<PluginVerifyResult> {
    const params = toPythonParams(input)
    const downloads = buildDownloadPlan(params)
    const locale = input.locale ?? DEFAULT_LOCALE

    assertOfficialDownloadPlan(downloads)

    if (params.dryRun) {
      // dry-run 只列出计划；真实验证依赖安装后的系统状态。
      return {
        status: 'verified_success',
        checks:
          locale === 'zh-CN'
            ? [
                `计划安装的 Python 版本：${params.pythonVersion}`,
                `计划设置的工具安装根目录：${params.installRootDir}`,
                `计划使用的官方下载源：${downloads.map((download) => download.url).join(' | ')}`,
              ]
            : [
                `Planned Python version: ${params.pythonVersion}`,
                `Planned tool install root: ${params.installRootDir}`,
                `Planned official download sources: ${downloads.map((download) => download.url).join(' | ')}`,
              ],
      }
    }

    const verifyOutput = await runCommands(
      buildVerifyCommands(params, input.installResult.paths.condaEnvDir),
      params.platform,
      input.onProgress,
      input.signal,
    )

    return {
      // 版本、pip 与开发环境检查全部成功后才到达此处。
      status: 'verified_success',
      checks: [
        ...(locale === 'zh-CN'
          ? [
              `已校验 Python 版本：${params.pythonVersion}`,
              `已校验工具安装根目录：${params.installRootDir}`,
            ]
          : [
              `Verified Python version: ${params.pythonVersion}`,
              `Verified tool install root: ${params.installRootDir}`,
            ]),
        ...verifyOutput,
      ],
    }
  },
}

export default pythonEnvPlugin
