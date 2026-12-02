/**
 * 基础预检：把“机器事实”转换成可阻断/可提醒的检查项。
 *
 * 预检分两步：
 * 1. `buildRuntimePrecheckInput` 读取平台、目录权限、已有环境、运行时依赖、
 *    网络和工作流专属条件（如 Windows SDKMAN 的 Git Bash）；
 * 2. `runPrecheck` 只做纯映射，把输入转成稳定错误码与本地化提示，不产生副作用。
 *
 * 这样 UI 可以缓存/重放预检结果，测试也能在不触碰真实系统的前提下验证规则。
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
import { currentAppPlatform, SUPPORTED_PLATFORMS, type AppPlatform } from './contracts'

/** 支持 macOS x64/arm64、Windows x64 与 Linux x64。 */
function isSupportedArchForPlatform(platform: AppPlatform, arch: string): boolean {
  if (platform === 'darwin') {
    return arch === 'x64' || arch === 'arm64'
  }

  return arch === 'x64'
}

/**
 * 判断路径最终是否可写。
 *
 * 路径可能尚不存在，因此从目标向上寻找最近存在的祖先，再检查其写权限；
 * 这比直接 `mkdir` 更安全，不会在预检阶段创建任何目录。
 */
export async function isWritablePath(targetPath: string): Promise<boolean> {
  // 与任务参数使用同一套规则：`~` 和相对路径都按用户主目录解析，不依赖工作目录。
  let candidate = resolveUserPath(targetPath)

  while (true) {
    // 找到最近存在的祖先后，只需判断该目录是否可写；创建子目录沿用其权限。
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

/**
 * 为当前模板构建预检输入。
 *
 * 该函数会实际访问文件系统、运行 `java -version`/`make` 等轻量命令并做网络
 * HEAD 探测，但不安装、不写配置。任何单个网络探测失败都会反映在输入中，
 * 而不是直接抛错阻断整个预检。
 */
export async function buildRuntimePrecheckInput(
  template: ResolvedTemplate,
  values: Record<string, Primitive>,
  options: { downloadCacheDir?: string } = {},
): Promise<PrecheckInput> {
  const detections = await detectTemplateEnvironments(template, values)

  // 汇总插件声明的可写路径，预检阶段会逐个验证是否可写。
  const writablePaths: string[] = []
  const currentPlatform = currentAppPlatform()

  for (const plugin of template.plugins) {
    const pluginParams = mapTemplateValuesToPluginParams(plugin.pluginId, values)

    const tool = plugin.pluginId.replace(/-env$/, '')
    const manager = pluginParams[`${tool}Manager`]
    const managedRoot = ['package', 'homebrew', 'scoop'].includes(String(manager))
    const nativeMacPython = tool === 'python' && currentPlatform === 'darwin' && manager !== 'conda'
    // 包管理器自己管理安装目录；macOS 官方 Python 固定写系统框架，
    // 两者都不应拿模板的 installRootDir 做可写性判断。
    if (typeof pluginParams.installRootDir === 'string' && !managedRoot && !nativeMacPython) {
      writablePaths.push(pluginParams.installRootDir)
    }
    if (typeof pluginParams.npmCacheDir === 'string') {
      writablePaths.push(pluginParams.npmCacheDir)
    }
    if (typeof pluginParams.npmGlobalPrefix === 'string') {
      // Node 直装还会写 npm 缓存和全局前缀；二者可能位于不同的磁盘/权限域。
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
    // 先生成下载计划再探测：计划本身可能因版本/平台组合不合法而报错，
    // 这种错误应作为版本问题呈现，而不是网络失败。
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
      SUPPORTED_PLATFORMS.some((platform) => platform === process.platform) &&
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

/**
 * 将预检输入映射为检查项，并按严重度计算总体级别。
 *
 * 阻断项（block）使用户无法继续；可写性、平台、架构、依赖、版本和网络
 * 都是硬门槛。已有环境、提权需求以及 Windows Git Bash 缺失属于提醒，
 * 用户确认后仍可继续，由插件负责后续处理。
 */
export async function runPrecheck(
  input: PrecheckInput,
  locale: AppLocale = DEFAULT_LOCALE,
): Promise<PrecheckResult> {
  const items: PrecheckItem[] = []
  const detections: DetectedEnvironment[] = input.detections ?? []

  // 硬性阻断项：任一命中都会让渲染层禁用创建任务。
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

  // 提醒项：允许用户确认后继续，具体风险由插件命令和快照回滚兜底。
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

  // 总体级别取最严重项：block > warn > pass。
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
