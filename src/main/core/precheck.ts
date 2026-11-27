/**
 * 在任务开始前执行基础预检。
 */

import { constants } from 'node:fs'
import { access } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname } from 'node:path'

import type {
  AppLocale,
  DetectedEnvironment,
  PrecheckInput,
  PrecheckItem,
  PrecheckResult,
  Primitive,
  ResolvedTemplate,
} from './contracts'
import { DEFAULT_LOCALE } from '../../shared/locale'
import { detectTemplateEnvironments, findExecutable } from './environment'
import { getPrecheckMessage } from './i18n'
import { collectTemplateDownloadArtifacts, runTemplateNetworkChecks } from './networkCheck'
import { inspectRuntimeRequirements } from './runtimeRequirements'
import { mapTemplateValuesToPluginParams } from './template'
import { resolveUserPath } from './userPaths'

function isSupportedArchForPlatform(platform: 'darwin' | 'win32', arch: string): boolean {
  if (platform === 'darwin') {
    return arch === 'x64' || arch === 'arm64'
  }

  return arch === 'x64'
}

export async function isWritablePath(targetPath: string): Promise<boolean> {
  // 与任务参数使用同一套规则：`~` 和相对路径都按用户主目录解析，不依赖工作目录。
  let candidate = resolveUserPath(targetPath)

  while (true) {
    try {
      await access(candidate, constants.F_OK)
    } catch {
      const parent = dirname(candidate)
      if (parent === candidate) {
        return false
      }
      candidate = parent
      continue
    }

    try {
      await access(candidate, constants.W_OK)
      return true
    } catch {
      return false
    }
  }
}

export async function buildRuntimePrecheckInput(
  template: ResolvedTemplate,
  values: Record<string, Primitive>,
  options: { downloadCacheDir?: string } = {},
): Promise<PrecheckInput> {
  const detections = await detectTemplateEnvironments(template, values)

  // 汇总插件声明的可写路径，预检阶段会逐个验证是否可写。
  const writablePaths: string[] = []
  const currentPlatform = process.platform === 'win32' ? 'win32' : 'darwin'

  for (const plugin of template.plugins) {
    const pluginParams = mapTemplateValuesToPluginParams(plugin.pluginId, values)

    const tool = plugin.pluginId.replace(/-env$/, '')
    const manager = pluginParams[`${tool}Manager`]
    const managedRoot = ['package', 'homebrew', 'scoop'].includes(String(manager))
    const nativeMacPython = tool === 'python' && currentPlatform === 'darwin' && manager !== 'conda'
    if (typeof pluginParams.installRootDir === 'string' && !managedRoot && !nativeMacPython) {
      writablePaths.push(pluginParams.installRootDir)
    }
    if (typeof pluginParams.npmCacheDir === 'string') {
      writablePaths.push(pluginParams.npmCacheDir)
    }
    if (typeof pluginParams.npmGlobalPrefix === 'string') {
      writablePaths.push(pluginParams.npmGlobalPrefix)
    }
    if (typeof pluginParams.dataDir === 'string') writablePaths.push(pluginParams.dataDir)
  }

  // 模板未声明安装路径时，退回到用户主目录做兜底校验；工作目录可能是只读的 `/`。
  if (writablePaths.length === 0) {
    writablePaths.push(homedir())
  }

  const requirements = await inspectRuntimeRequirements(template, values, currentPlatform)

  // 模板声明的 checks 表示“希望环境里不存在的工具”，这里把冲突项单独记录下来。
  const failedTemplateChecks = template.checks.filter((toolId) =>
    detections.some((d) => d.tool === toolId),
  )

  // Windows 上的 SDKMAN 依赖 Git Bash，因此预检阶段提前暴露缺失问题。
  let gitBashMissing: boolean | undefined
  if (currentPlatform === 'win32' && values['java.javaManager'] === 'sdkman') {
    const bashExe = await findExecutable(['bash'])
    gitBashMissing = bashExe === undefined
  }

  const networkOptions = {
    platform: currentPlatform,
    gitBashMissing,
    downloadCacheDir: options.downloadCacheDir,
  } as const
  try {
    collectTemplateDownloadArtifacts(template, values, networkOptions)
  } catch (error) {
    requirements.versionErrors.push(error instanceof Error ? error.message : String(error))
  }
  const networkChecks = requirements.versionErrors.length
    ? []
    : await runTemplateNetworkChecks(template, values, networkOptions)
  const networkAvailable = networkChecks.every((check) => check.reachable)

  return {
    platformSupported:
      (process.platform === 'darwin' || process.platform === 'win32') &&
      template.platforms.includes(currentPlatform),
    archSupported: isSupportedArchForPlatform(currentPlatform, process.arch),
    writable: (
      await Promise.all(writablePaths.map((p) => isWritablePath(p).catch(() => false)))
    ).every(Boolean),
    dependencySatisfied: requirements.dependencyErrors.length === 0,
    versionCompatible: requirements.versionErrors.length === 0,
    dependencyErrors: requirements.dependencyErrors,
    versionErrors: requirements.versionErrors,
    existingEnvConflict: detections.length > 0,
    detections,
    networkAvailable,
    networkChecks,
    elevationRequired: requirements.elevationRequired,
    failedTemplateChecks: failedTemplateChecks.length > 0 ? failedTemplateChecks : undefined,
    gitBashMissing,
  }
}

export async function runPrecheck(
  input: PrecheckInput,
  locale: AppLocale = DEFAULT_LOCALE,
): Promise<PrecheckResult> {
  const items: PrecheckItem[] = []
  const detections: DetectedEnvironment[] = input.detections ?? []

  if (!input.platformSupported) {
    items.push({
      code: 'PLATFORM_UNSUPPORTED',
      level: 'block',
      message: getPrecheckMessage('PLATFORM_UNSUPPORTED', locale),
    })
  }

  if (!input.archSupported) {
    items.push({
      code: 'ARCH_UNSUPPORTED',
      level: 'block',
      message: getPrecheckMessage('ARCH_UNSUPPORTED', locale),
    })
  }

  if (!input.writable) {
    items.push({
      code: 'PATH_NOT_WRITABLE',
      level: 'block',
      message: getPrecheckMessage('PATH_NOT_WRITABLE', locale),
    })
  }

  if (!input.dependencySatisfied) {
    items.push({
      code: 'PLUGIN_DEPENDENCY_MISSING',
      level: 'block',
      message: [
        getPrecheckMessage('PLUGIN_DEPENDENCY_MISSING', locale),
        ...(input.dependencyErrors ?? []),
      ].join('\n'),
    })
  }

  if (!input.versionCompatible) {
    items.push({
      code: 'VERSION_INCOMPATIBLE',
      level: 'block',
      message: [
        getPrecheckMessage('VERSION_INCOMPATIBLE', locale),
        ...(input.versionErrors ?? []),
      ].join('\n'),
    })
  }

  if (input.networkAvailable === false) {
    items.push({
      code: 'NETWORK_UNAVAILABLE',
      level: 'block',
      message: getPrecheckMessage('NETWORK_UNAVAILABLE', locale),
    })
  }

  if (input.existingEnvConflict) {
    items.push({
      code: 'EXISTING_ENV_DETECTED',
      level: 'warn',
      message: getPrecheckMessage('EXISTING_ENV_DETECTED', locale),
    })
  }

  if (input.failedTemplateChecks && input.failedTemplateChecks.length > 0) {
    const toolList = input.failedTemplateChecks.join(', ')
    const templateCheckMsg =
      locale === 'zh-CN'
        ? `模板声明的工具检查发现已有环境冲突：${toolList}`
        : `Template-declared check found existing environment conflict for: ${toolList}`
    items.push({
      code: 'EXISTING_ENV_DETECTED',
      level: 'warn',
      message: templateCheckMsg,
    })
  }

  if (input.elevationRequired) {
    items.push({
      code: 'ELEVATION_REQUIRED',
      level: 'warn',
      message: getPrecheckMessage('ELEVATION_REQUIRED', locale),
    })
  }

  if (input.gitBashMissing) {
    const gitBashMsg =
      locale === 'zh-CN'
        ? '在 Windows 上使用 SDKMAN 管理 Java 需要 Git Bash。将自动安装 Git for Windows 以提供 Git Bash。'
        : 'SDKMAN on Windows requires Git Bash. Git for Windows will be installed automatically to provide Git Bash.'
    items.push({
      code: 'PLUGIN_DEPENDENCY_MISSING',
      level: 'warn',
      message: gitBashMsg,
    })
  }

  const level = items.some((item) => item.level === 'block')
    ? 'block'
    : items.some((item) => item.level === 'warn')
      ? 'warn'
      : 'pass'

  return {
    level,
    items,
    detections,
    networkChecks: input.networkChecks ?? [],
    createdAt: new Date().toISOString(),
  }
}
