import type { AppPlatform, InstallTask, TaskPluginSnapshot } from './contracts'
import { buildExecutionInput, type PluginRegistry } from './task'
import { sanitizeLog } from './logger'

export async function verifyInstallation(
  task: InstallTask,
  plugin: TaskPluginSnapshot,
  registry: PluginRegistry,
  platform: AppPlatform,
) {
  if (
    !plugin.lastResult ||
    plugin.lastResult.executionMode !== 'real_run' ||
    plugin.health?.status === 'removed'
  )
    throw new Error('该工具尚未完成真实安装 / No real installation is available.')
  const runner = registry[`${plugin.pluginId}@${plugin.version}`] ?? registry[plugin.pluginId]
  if (!runner?.verify) throw new Error('Plugin is unavailable')
  try {
    const verification = await runner.verify({
      ...buildExecutionInput(task, plugin, platform, false),
      installResult: plugin.lastResult,
    })
    return {
      status:
        verification.status === 'verified_success' ? ('healthy' as const) : ('unhealthy' as const),
      checkedAt: new Date().toISOString(),
      checks: [...verification.checks, ...(verification.error ? [verification.error] : [])].map(
        sanitizeLog,
      ),
      version: verification.version,
    }
  } catch (error) {
    return {
      status: 'unhealthy' as const,
      checkedAt: new Date().toISOString(),
      checks: [sanitizeLog(error instanceof Error ? error.message : String(error))],
    }
  }
}
