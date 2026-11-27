/**
 * 增强预检：在执行前估算影响、冲突和磁盘/时间成本。
 *
 * 插件结果里已经包含下载清单、环境变量和计划路径，本模块据此构造“安装计划”。
 * 由于这些结果来自各插件的 dry-run/规划阶段，而不是重新解析安装器，
 * 文件大小和耗时属于保守估算，不应作为精确配额使用。
 */

import { existsSync } from 'node:fs'
import { basename } from 'node:path'

import type {
  ConflictItem,
  EnhancedPrecheckResult,
  FileOperation,
  ImpactSummary,
  InstallPlan,
  PluginInstallResult,
} from './contracts'

const DEFAULT_FILE_SIZE = 1_048_576 // 1 MB
const DEFAULT_DOWNLOAD_SIZE = 10_485_760 // 10 MB
const MS_PER_COMMAND = 5_000
const MS_PER_10MB_DOWNLOAD = 3_000

/**
 * 从插件安装结果生成执行计划。
 *
 * 下载工件按文件名生成本地 create 操作，插件声明的 paths 也视为会创建/覆盖
 * 的目标。重复路径会去重，避免两个插件引用同一目录时重复统计磁盘占用。
 * 每个下载使用默认大小估算，因为规划阶段通常尚未拿到 Content-Length。
 */
export function generateInstallPlan(pluginResults: PluginInstallResult[]): InstallPlan {
  const fileOperations: FileOperation[] = []
  const envChanges: InstallPlan['envChanges'] = []
  let estimatedDownloadSize = 0

  for (const result of pluginResults) {
    // 从 downloads 推断文件操作（create 操作，从 URL 提取文件名）；
    // URL 无效时仍计入下载大小，只是不产生文件路径。
    for (const d of result.downloads) {
      estimatedDownloadSize += DEFAULT_DOWNLOAD_SIZE
      // 从 URL 推断目标文件名（URL 无效时跳过）
      let fileName = ''
      try {
        fileName = basename(new URL(d.url).pathname)
      } catch {
        // 无效 URL，跳过文件名推断
      }
      if (fileName) {
        fileOperations.push({ type: 'create', path: fileName, size: DEFAULT_DOWNLOAD_SIZE })
      }
    }

    // 从 paths 推断文件操作
    for (const [, filePath] of Object.entries(result.paths)) {
      if (filePath && !fileOperations.some((f) => f.path === filePath)) {
        fileOperations.push({ type: 'create', path: filePath, size: DEFAULT_FILE_SIZE })
      }
    }

    // 收集环境变量变更（映射 EnvChange.kind → action）。
    // profile 片段在计划中表现为 set，真正的 shell 写入由环境持久化层处理。
    for (const e of result.envChanges) {
      const action: 'set' | 'append' | 'remove' =
        e.kind === 'env' ? 'set' : e.kind === 'path' ? 'append' : 'set'
      envChanges.push({ key: e.key, value: e.value, action })
    }
  }

  // 磁盘占用：所有 create/modify 操作的 size 之和；
  // 删除不计入占用，symlink 按普通文件估算。
  const estimatedDiskUsage = fileOperations
    .filter((f) => f.type === 'create' || f.type === 'modify')
    .reduce((sum, f) => sum + (f.size ?? DEFAULT_FILE_SIZE), 0)

  // 预估时间：commands * 5s + 每 10MB 下载 * 3s
  const totalCommands = pluginResults.reduce((sum, r) => sum + r.commands.length, 0)
  const downloadChunks = estimatedDownloadSize / (10 * 1_048_576)
  const estimatedDurationMs =
    totalCommands * MS_PER_COMMAND + Math.ceil(downloadChunks) * MS_PER_10MB_DOWNLOAD

  return {
    fileOperations,
    envChanges,
    estimatedDiskUsage,
    estimatedDownloadSize,
    estimatedDurationMs,
    pluginCount: pluginResults.length,
  }
}

/**
 * 检测安装计划与现有系统状态之间的冲突。
 *
 * - `create` 目标已存在：可能覆盖用户文件；
 * - `set` 环境变量已有值：会改变用户现有配置；
 * - 已安装版本与计划 `*_VERSION` 不一致：可能留下混装环境。
 *
 * 函数只报告冲突，不判断是否阻断；阻断策略由 `runEnhancedPrecheck` 统一决定。
 */
export function detectConflicts(
  plan: InstallPlan,
  existingPaths: string[],
  existingEnvVars: Record<string, string>,
  installedVersions?: Record<string, string>,
): ConflictItem[] {
  const conflicts: ConflictItem[] = []
  const existingSet = new Set(existingPaths)

  // file_exists：create 操作的目标文件已存在
  for (const op of plan.fileOperations) {
    if (op.type === 'create' && existingSet.has(op.path)) {
      conflicts.push({
        type: 'file_exists',
        path: op.path,
        detail: `File already exists: ${op.path}`,
      })
    }
  }

  // env_conflict：set 操作的 key 在现有环境变量中已有值
  for (const change of plan.envChanges) {
    if (change.action === 'set' && change.key in existingEnvVars) {
      conflicts.push({
        type: 'env_conflict',
        key: change.key,
        detail: `Environment variable already set: ${change.key}=${existingEnvVars[change.key]}`,
      })
    }
  }

  // version_mismatch：只识别显式的 TOOL_VERSION 变量；
  // 普通 PATH 条目无法可靠反推版本，因此不做猜测。
  if (installedVersions) {
    for (const change of plan.envChanges) {
      if (change.action === 'set') {
        // 检查 key 是否形如 TOOL_VERSION
        const versionKeyMatch = change.key.match(/^(.+)_VERSION$/i)
        if (versionKeyMatch) {
          const toolName = versionKeyMatch[1].toLowerCase()
          const installedVersion = installedVersions[toolName]
          const requestedVersion = change.value
          if (installedVersion && installedVersion !== requestedVersion) {
            conflicts.push({
              type: 'version_mismatch',
              key: toolName,
              detail: `Installed: ${installedVersion}, requested: ${requestedVersion}`,
            })
          }
        }
      }
    }
  }

  return conflicts
}

/** 汇总会创建、修改、删除的文件数量以及环境变量/耗时估计。 */
export function generateImpactSummary(plan: InstallPlan): ImpactSummary {
  let filesCreated = 0
  let filesModified = 0
  let filesDeleted = 0

  for (const op of plan.fileOperations) {
    if (op.type === 'create' || op.type === 'symlink') filesCreated++
    else if (op.type === 'modify') filesModified++
    else if (op.type === 'delete') filesDeleted++
  }

  return {
    filesCreated,
    filesModified,
    filesDeleted,
    envVarsChanged: plan.envChanges.length,
    totalDiskUsage: plan.estimatedDiskUsage,
    estimatedDurationMs: plan.estimatedDurationMs,
  }
}

/**
 * 由安装计划生成完整的增强预检结果。
 *
 * 文件冲突和环境变量冲突视为阻断；版本不匹配只提示，因为用户可能明确想
 * 覆盖或并存多个版本。`canProceed=false` 时渲染层应禁用执行按钮。
 */
export function runEnhancedPrecheck(
  pluginResults: PluginInstallResult[],
  existingPaths: string[],
  existingEnvVars: Record<string, string>,
  installedVersions?: Record<string, string>,
): EnhancedPrecheckResult {
  const plan = generateInstallPlan(pluginResults)
  const conflicts = detectConflicts(plan, existingPaths, existingEnvVars, installedVersions)
  const impact = generateImpactSummary(plan)

  // 只有 file_exists 或 env_conflict 类型的冲突才阻断安装
  const blockingConflicts = conflicts.filter(
    (c) => c.type === 'file_exists' || c.type === 'env_conflict',
  )

  return {
    plan,
    conflicts,
    impact,
    canProceed: blockingConflicts.length === 0,
  }
}

/**
 * 便捷入口：从当前进程环境读取已存在路径/变量后执行增强预检。
 *
 * `existsSync` 只做快速检查；真正的权限和可写性仍由基础预检负责。
 * 传入的 `installedVersions` 来自环境检测，键为小写工具名。
 */
export async function runPrecheck(
  pluginResults: PluginInstallResult[],
  installedVersions?: Record<string, string>,
): Promise<EnhancedPrecheckResult> {
  // 收集所有计划文件路径，检查磁盘已存在的文件；
  // 这一步不针对目录展开，避免在预检阶段遍历大型安装根。
  const allPaths = pluginResults.flatMap((r) => Object.values(r.paths))
  const existingPaths = allPaths.filter((p) => p && existsSync(p))

  const existingEnvVars = Object.fromEntries(
    Object.entries(process.env).filter(
      (entry): entry is [string, string] => entry[1] !== undefined,
    ),
  )

  return runEnhancedPrecheck(pluginResults, existingPaths, existingEnvVars, installedVersions)
}
