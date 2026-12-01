import { stat } from 'node:fs/promises'
import type { AppPlatform, Primitive, ResolvedTemplate } from './contracts'
import type { PluginRegistry } from './task'
import { mapTemplateValuesToPluginParams } from './template'
import { runPrecheck } from './enhancedPrecheck'
import { normalizeLocale } from '../../shared/locale'

export async function previewInstallation(
  template: ResolvedTemplate,
  values: Record<string, Primitive>,
  locale: string,
  platform: AppPlatform,
  registry: PluginRegistry,
) {
  const results = []
  for (const plugin of template.plugins) {
    const runner = registry[`${plugin.pluginId}@${plugin.version}`] ?? registry[plugin.pluginId]
    if (!runner?.install) continue
    results.push(
      await runner.install({
        ...mapTemplateValuesToPluginParams(plugin.pluginId, values),
        platform,
        locale: normalizeLocale(locale),
        dryRun: true,
      }),
    )
  }
  const preview = await runPrecheck(results)
  preview.conflicts = preview.conflicts.filter(
    (conflict) =>
      conflict.type !== 'env_conflict' ||
      !preview.plan.envChanges.some(
        (change) => change.key === conflict.key && change.value === process.env[change.key],
      ),
  )
  // 已有目录和环境变量变更由安装前快照保护，需展示并确认；文件挡住目标目录仍然阻断。
  for (const conflict of preview.conflicts) {
    conflict.severity =
      conflict.type === 'file_exists' &&
      !(await stat(conflict.path!).catch(() => undefined))?.isDirectory()
        ? 'block'
        : 'warn'
  }
  for (const operation of preview.plan.fileOperations) {
    if (
      preview.conflicts.some(
        (conflict) => conflict.path === operation.path && conflict.severity === 'warn',
      )
    )
      operation.type = 'modify'
  }
  preview.impact.filesModified = preview.plan.fileOperations.filter(
    (operation) => operation.type === 'modify',
  ).length
  preview.impact.filesCreated = preview.plan.fileOperations.filter(
    (operation) => operation.type === 'create',
  ).length
  preview.canProceed = !preview.conflicts.some((conflict) => conflict.severity === 'block')
  return preview
}
