import type { PluginExecutionInput, PluginInstallResult, Primitive } from './contracts'

/** 在外部命令前持久化恢复计划；失败和重试都沿用原任务的安装归属。 */
export async function checkpointInstall(
  input: PluginExecutionInput,
  options: {
    rollbackCommands?: string[]
    context?: Record<string, Primitive>
    paths?: Record<string, string>
  } = {},
): Promise<void> {
  if (input.dryRun || !input.onInstallCheckpoint) return
  const previous = input.previousInstallResult
  const result: PluginInstallResult = {
    status: 'installed_unverified',
    executionMode: 'real_run',
    version: previous?.version ?? '',
    paths: options.paths ?? previous?.paths ?? {},
    envChanges: [],
    downloads: [],
    commands: [],
    logs: [],
    rollbackCommands: options.rollbackCommands ?? previous?.rollbackCommands ?? [],
    context: { ...previous?.context, ...options.context },
    summary: 'Installation in progress; recovery plan saved before external commands.',
  }
  await input.onInstallCheckpoint(result)
  input.previousInstallResult = result
}
