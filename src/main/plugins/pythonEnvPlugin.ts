/**
 * 实现 Python 在各平台上的安装、清理与回滚策略。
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

function translate(locale: AppLocale, text: { 'zh-CN': string; en: string }): string {
  return text[locale]
}

function quoteShell(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`
}

function quotePowerShell(value: string): string {
  return `"${value.replace(/"/g, '""')}"`
}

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

function appendPhaseLog(logs: string[], phase: string, startedAt: number, detail?: string): void {
  const suffix = detail ? ` ${detail}` : ''
  logs.push(`phase=${phase} durationMs=${Date.now() - startedAt}${suffix}`)
}

function resolvePythonArch(): string {
  return process.arch === 'x64' ? 'x86_64' : 'arm64'
}

function buildPythonWindowsInstallerUrl(input: PythonPluginParams): string {
  return `${PYTHON_FTP_BASE_URL}/${input.pythonVersion}/python-${input.pythonVersion}-amd64.exe`
}

function buildMinicondaUrl(input: PythonPluginParams): string {
  if (input.platform === 'darwin') {
    const arch = resolvePythonArch()
    return `${MINICONDA_BASE_URL}/Miniconda3-latest-MacOSX-${arch}.sh`
  }
  return `${MINICONDA_BASE_URL}/Miniconda3-latest-Windows-x86_64.exe`
}

function buildDownloadPlan(input: PythonPluginParams): DownloadArtifact[] {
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
        input.platform === 'darwin'
          ? `Miniconda3-latest-MacOSX-${resolvePythonArch()}.sh`
          : 'Miniconda3-latest-Windows-x86_64.exe',
    },
  ]
}

export function planPythonDownloads(input: PluginExecutionInput): DownloadArtifact[] {
  const params = toPythonParams(input)
  const downloads = buildDownloadPlan(params)
  assertOfficialDownloadPlan(downloads)
  return downloads
}

function assertOfficialDownloadPlan(downloads: DownloadArtifact[]): void {
  validateOfficialDownloads(downloads)
}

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

  if (input.platform !== 'darwin' && input.platform !== 'win32') {
    throw new Error(
      translate(locale, {
        'zh-CN': 'python-env 仅支持 darwin 和 win32',
        en: 'python-env supports only darwin and win32',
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

function buildPythonPkgUrl(input: PythonPluginParams): string {
  return `${PYTHON_FTP_BASE_URL}/${input.pythonVersion}/python-${input.pythonVersion}-macos11.pkg`
}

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

function buildDarwinCondaCommands(
  input: PythonPluginParams,
  resolvedDownloads?: DownloadResolvedArtifact[],
): string[] {
  const installPaths = resolvePythonInstallPaths(input)
  const installerUrl = buildMinicondaUrl(input)
  const installerPath =
    resolveDownloadedArtifactPath(
      resolvedDownloads,
      'miniconda',
      `Miniconda3-latest-MacOSX-${resolvePythonArch()}.sh`,
    ) ?? `${installPaths.installRootDir}-installer.sh`
  const condaEnvName = input.condaEnvName ?? 'base'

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
      `eval "$(${quoteShell(`${installPaths.condaDir}/bin/conda`)} shell.bash hook 2> /dev/null)" && conda create -y --override-channels -c conda-forge -n ${quoteShell(condaEnvName)} python=${input.pythonVersion}`,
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
  const condaEnvName = input.condaEnvName ?? 'base'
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
      `${condaCommandResolver}; & $condaCommand create -y --override-channels -c conda-forge -n ${quotePowerShell(condaEnvName)} python=${input.pythonVersion}`,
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

export function buildInstallCommands(
  input: PythonPluginParams,
  resolvedDownloads?: DownloadResolvedArtifact[],
  choicesPath?: string,
): string[] {
  if (input.platform === 'darwin') {
    if (input.pythonManager === 'conda') return buildDarwinCondaCommands(input, resolvedDownloads)
    // macOS 使用官方原生安装器，保持框架的标准安装位置。
    return buildDarwinPkgCommands(input, resolvedDownloads, choicesPath)
  }

  return input.pythonManager === 'conda'
    ? buildWindowsCondaCommands(input, resolvedDownloads)
    : buildWindowsStandaloneCommands(input, resolvedDownloads)
}

function buildVerifyCommands(input: PythonPluginParams): string[] {
  const paths = resolvePythonInstallPaths(input)
  const root = input.pythonManager === 'conda' ? paths.condaEnvDir : paths.standalonePythonDir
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
      `condaEnvName=${params.condaEnvName ?? 'base'}`,
      `mode=${params.dryRun ? 'dry-run' : 'real-run'}`,
    ]

    const native = params.pythonManager !== 'conda'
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
        downloads,
        cacheDir: params.downloadCacheDir,
      })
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
            (native ? nativePythonTrackedPaths(params) : [installPaths.condaDir]).map(
              (path, index) => [`owned${index}`, path],
            ),
          ),
        })
        const commandStartedAt = Date.now()
        logs.push(...(await runCommands(commands, params.platform, input.onProgress, input.signal)))
        if (native && !existedBefore)
          await writeNativePythonOwnership(
            params,
            receipts,
            resolveDownloadedArtifactPath(resolvedDownloads, 'python'),
          )
        if (native && params.platform === 'win32' && !existedBefore)
          rollbackCommands = [
            windowsPythonUninstallCommand(
              `${installPaths.standalonePythonDir}\\.envsetup-uninstall.exe`,
            ),
          ]
        await checkpointInstall(input, { rollbackCommands, context })
        appendPhaseLog(logs, 'install_commands', commandStartedAt, `commands=${commands.length}`)
      }
      if (native && params.platform === 'darwin')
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
        condaEnvName: params.condaEnvName ?? 'base',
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
      buildVerifyCommands(params),
      params.platform,
      input.onProgress,
      input.signal,
    )

    return {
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
