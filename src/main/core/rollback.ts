import { currentAppPlatform } from './contracts'
/**
 * 快照回滚的推荐与执行编排。
 *
 * 回滚不是简单的文件复制，而是一个跨资源事务：
 * 1. 先停止快照涉及的数据库并撤销登录自启；
 * 2. 执行插件提供的官方卸载命令；
 * 3. 恢复 Python 等原生安装的系统登记；
 * 4. 恢复普通文件、环境变量和 shell profile；
 * 5. 按快照精确协调目录（补回缺失、删除新增），最后恢复数据库运行状态。
 *
 * 任一步失败都会记录到 `RollbackResult.errors`；不会因为部分成功就把 overall
 * `success` 置为 true，也不会自动删除不属于快照的受保护目录。
 */

import type { AppPlatform, FailureAnalysis, RollbackResult, RollbackSuggestion } from './contracts'
import { join } from 'node:path'
import { restoreNativePythonRegistrations } from './nativePythonRecovery'
import { executePlatformCommandWithElevationFallback } from './elevation'
import {
  applySnapshot,
  loadSnapshot,
  loadObject,
  loadSnapshotMeta,
  reconcileSnapshotState,
  restoreShellConfigs,
} from './snapshot'
import { isCleanupAllowedPath } from './environment'
import {
  resumeDatabasesInPaths,
  stopDatabasesInPaths,
  removeDatabaseAutostartsInPaths,
} from './databaseService'

/** 回滚执行选项；dry-run 和跳过插件命令用于预览与实际执行共享同一编排。 */
type ExecuteRollbackOptions = {
  dryRun?: boolean
  rollbackCommands?: string[]
  skipRollbackCommands?: boolean
}

/**
 * 根据失败类型推荐最多三个快照。
 *
 * 冲突类失败通常发生在安装前、由其他任务遗留的状态造成，因此优先推荐
 * “其他任务的最新自动快照”；普通失败则优先推荐当前任务最新的自动快照。
 * 置信度只用于排序，执行前仍由用户确认，绝不自动回滚。
 */
export async function suggestRollbackSnapshots(
  baseDir: string,
  taskId: string,
  failureAnalysis?: FailureAnalysis,
): Promise<RollbackSuggestion[]> {
  const meta = await loadSnapshotMeta(baseDir)

  if (meta.snapshots.length === 0) return []

  // 按 createdAt 降序排列（最新在前）；同置信度下保持这个时间顺序。
  const sorted = [...meta.snapshots].sort(
    (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime(),
  )

  const isConflict = failureAnalysis?.category === 'conflict'

  /** 候选快照及其推荐置信度，排序后再截取前三条展示。 */
  type Scored = {
    snap: (typeof sorted)[0]
    confidence: 'high' | 'medium' | 'low'
    reason: string
  }

  const scored: Scored[] = []
  let foundFirstAutoSameTask = false
  let foundFirstAutoOtherTask = false

  for (const snap of sorted) {
    const sameTask = snap.taskId === taskId
    const isAuto = snap.type === 'auto'

    if (isConflict) {
      // conflict 类别：优先找任务开始前（其他 taskId）的快照。
      // 当前任务的自动快照已经包含冲突发生时的状态，修复价值较低。
      if (!sameTask && isAuto && !foundFirstAutoOtherTask) {
        foundFirstAutoOtherTask = true
        scored.push({
          snap,
          confidence: 'high',
          reason: 'Pre-task auto snapshot, best candidate for resolving conflicts',
        })
      } else if (sameTask && isAuto && !foundFirstAutoSameTask) {
        foundFirstAutoSameTask = true
        scored.push({
          snap,
          confidence: 'medium',
          reason: 'Auto snapshot from the current task',
        })
      } else if (isAuto) {
        scored.push({
          snap,
          confidence: 'medium',
          reason: sameTask
            ? 'Auto snapshot from the current task'
            : 'Auto snapshot from another task',
        })
      } else {
        scored.push({
          snap,
          confidence: 'low',
          reason: 'Manual snapshot',
        })
      }
    } else {
      // 普通失败：最新的同 taskId auto 快照最接近本次操作前的干净状态。
      if (isAuto && sameTask && !foundFirstAutoSameTask) {
        foundFirstAutoSameTask = true
        scored.push({
          snap,
          confidence: 'high',
          reason: 'Latest auto snapshot from the current task',
        })
      } else if (isAuto) {
        scored.push({
          snap,
          confidence: 'medium',
          reason: sameTask
            ? 'Auto snapshot from the current task'
            : 'Auto snapshot from another task',
        })
      } else {
        scored.push({
          snap,
          confidence: 'low',
          reason: 'Manual snapshot',
        })
      }
    }
  }

  // 按置信度排序：high > medium > low，同等置信度保持原有时间顺序
  const order: Record<string, number> = { high: 0, medium: 1, low: 2 }
  scored.sort((a, b) => order[a.confidence] - order[b.confidence])

  return scored.slice(0, 3).map(({ snap, confidence, reason }) => ({
    snapshotId: snap.id,
    snapshotLabel: snap.label,
    createdAt: snap.createdAt,
    reason,
    confidence,
  }))
}

/**
 * 回滚到指定快照。
 *
 * `trackedPaths` 非空时只恢复这些路径（部分回滚），否则恢复快照记录的全部
 * 路径（全量回滚）。`installPaths` 用于补充“本次任务新装、快照时还不存在”
 * 的工具目录，它们仍需按快照协调，不能简单整目录删除。
 *
 * dry-run 会计算将恢复的文件/profile 数量和受保护路径错误，但不停止服务、
 * 不执行命令、不写文件。
 */
export async function executeRollback(
  baseDir: string,
  snapshotId: string,
  trackedPaths: string[],
  installPaths?: string[],
  options: ExecuteRollbackOptions = {},
): Promise<RollbackResult> {
  try {
    const rollbackCommands = options.rollbackCommands ?? []
    const currentPlatform = currentAppPlatform()
    const snapshot = await loadSnapshot(baseDir, snapshotId)

    if (options.dryRun) {
      const plannedFiles =
        trackedPaths.length > 0
          ? trackedPaths.filter((filePath) => filePath in snapshot.files).length
          : Object.keys(snapshot.files).length
      const plannedShellConfigs = Object.keys(snapshot.shellConfigs).length
      const removablePaths = [
        ...(trackedPaths.length > 0 ? trackedPaths : snapshot.trackedPaths),
        ...(installPaths ?? []),
      ]
      const errors = removablePaths
        .filter((dirPath) => !isCleanupAllowedPath(dirPath))
        .map((dirPath) => ({
          path: dirPath,
          error: `Refusing to remove protected path: ${dirPath}`,
        }))
      const plannedDirectoriesRemoved = removablePaths.length - errors.length
      const hasErrors = errors.length > 0

      return {
        success: !hasErrors,
        executionMode: 'dry_run',
        snapshotId,
        filesRestored: 0,
        envVariablesRestored: 0,
        shellConfigsRestored: 0,
        directoriesRemoved: 0,
        errors,
        message: hasErrors
          ? `Dry-run rollback plan prepared: would restore ${plannedFiles} file(s), ${plannedShellConfigs} shell config(s), run ${rollbackCommands.length} rollback command(s), remove ${plannedDirectoriesRemoved} dir(s), with ${errors.length} protected path error(s)`
          : `Dry-run rollback plan prepared: would restore ${plannedFiles} file(s), ${plannedShellConfigs} shell config(s), run ${rollbackCommands.length} rollback command(s), remove ${plannedDirectoriesRemoved} dir(s)`,
      }
    }

    // 服务必须先停止；Windows 中运行中的可执行文件无法删除，数据库文件也不能在线覆盖。
    await stopDatabasesInPaths([...snapshot.trackedPaths, ...trackedPaths, ...(installPaths ?? [])])
    await removeDatabaseAutostartsInPaths([
      ...snapshot.trackedPaths,
      ...trackedPaths,
      ...(installPaths ?? []),
    ])
    if (!options.skipRollbackCommands && rollbackCommands.length > 0) {
      // 官方卸载命令是恢复系统登记/包管理器状态的唯一可靠方式；
      // 任何一条失败都终止后续回滚，避免文件先被覆盖而卸载器失去可执行文件。
      const errors = await runRollbackCommands(rollbackCommands, currentPlatform)
      if (errors.length > 0) throw new Error(errors.map((item) => item.error).join('\n'))
    }
    const mode = trackedPaths.length > 0 ? 'partial' : 'full'
    await restoreNativePythonRegistrations(
      snapshot,
      [...(mode === 'full' ? snapshot.trackedPaths : trackedPaths), ...(installPaths ?? [])],
      async (path) => loadObject(join(baseDir, 'objects'), snapshot.files[path].hash),
    )
    const result = await applySnapshot({
      baseDir,
      snapshotId,
      mode,
      filePaths: trackedPaths.length > 0 ? trackedPaths : undefined,
      restoreEnv: true,
      allowElevation: true,
    })

    // 第 2 步：恢复 shell 配置文件，让终端初始化脚本回到快照时状态。
    // profile 失败不会中止文件回滚，但会作为独立错误返回给用户。
    let shellConfigsRestored = 0
    try {
      if (
        Object.keys(snapshot.shellConfigs ?? {}).length > 0 ||
        snapshot.missingShellConfigs?.length
      ) {
        shellConfigsRestored = await restoreShellConfigs(baseDir, snapshot.shellConfigs, {
          allowElevation: true,
          platform: currentPlatform,
          missingPaths: snapshot.missingShellConfigs,
        })
      }
    } catch (shellError) {
      result.errors.push({
        path: 'shellConfigs',
        error: shellError instanceof Error ? shellError.message : String(shellError),
      })
    }

    // 第 3 步：把受追踪路径恢复为快照中的精确内容，补回缺失文件并清理新增文件。
    // 补充的安装目录同样按快照协调，不能在恢复文件后再次强制删除整个目录。
    const trackedRoots = trackedPaths.length > 0 ? trackedPaths : snapshot.trackedPaths
    const allRoots = [...trackedRoots, ...(installPaths ?? [])]
    const protectedPathErrors = allRoots
      .filter((dirPath) => !isCleanupAllowedPath(dirPath))
      .map((dirPath) => ({
        path: dirPath,
        error: `Refusing to remove protected path: ${dirPath}`,
      }))
    result.errors.push(...protectedPathErrors)

    let directoriesRemoved = 0
    const allowedTrackedRoots = [...new Set([...trackedRoots, ...(installPaths ?? [])])].filter(
      (dirPath) => isCleanupAllowedPath(dirPath),
    )
    if (allowedTrackedRoots.length > 0) {
      const reconcileResult = await reconcileSnapshotState({
        baseDir,
        snapshotId,
        paths: allowedTrackedRoots,
        allowElevation: true,
      })
      directoriesRemoved = reconcileResult.directoriesRemoved
      result.errors.push(...reconcileResult.errors)
    }

    if (result.errors.length === 0) await resumeDatabasesInPaths(allowedTrackedRoots)
    const hasErrors = result.errors.length > 0
    const rollbackCommandCount = options.skipRollbackCommands ? 0 : rollbackCommands.length
    return {
      success: !hasErrors,
      executionMode: 'real_run',
      snapshotId,
      filesRestored: result.filesRestored,
      envVariablesRestored: result.envVariablesRestored,
      shellConfigsRestored,
      directoriesRemoved,
      errors: result.errors,
      message: hasErrors
        ? `Restored ${result.filesRestored} file(s), ${shellConfigsRestored} shell config(s), ran ${rollbackCommandCount} rollback command(s), removed ${directoriesRemoved} dir(s) with ${result.errors.length} error(s)`
        : `Successfully restored ${result.filesRestored} file(s), ${shellConfigsRestored} shell config(s), ran ${rollbackCommandCount} rollback command(s), removed ${directoriesRemoved} dir(s)`,
    }
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error)
    return {
      success: false,
      executionMode: options.dryRun ? 'dry_run' : 'real_run',
      snapshotId,
      filesRestored: 0,
      envVariablesRestored: 0,
      shellConfigsRestored: 0,
      directoriesRemoved: 0,
      errors: [{ path: '', error: errorMessage }],
      message: `Rollback failed: ${errorMessage}`,
    }
  }
}

/**
 * 顺序执行插件声明的回滚命令，并收集每条命令的错误。
 *
 * 使用提权回退：普通权限失败且属于权限错误时，才请求一次管理员授权。
 * 不因一条失败而跳过其余命令，以便尽可能恢复不同工具。
 */
async function runRollbackCommands(
  commands: string[],
  platform: AppPlatform,
): Promise<Array<{ path: string; error: string }>> {
  const errors: Array<{ path: string; error: string }> = []

  for (const [index, command] of commands.entries()) {
    try {
      await executePlatformCommandWithElevationFallback(command, platform)
    } catch (error) {
      errors.push({
        path: `rollback:command:${index + 1}`,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }

  return errors
}
