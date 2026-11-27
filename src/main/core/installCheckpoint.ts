import type { PluginExecutionInput, PluginInstallResult, Primitive } from './contracts'

/**
 * 在真正执行外部命令前，把最小可恢复信息写回任务。
 *
 * 安装插件在下载、解压或执行安装器之间可能被中断；此时仅靠最终的
 * `PluginInstallResult` 已经来不及记录“曾计划修改什么”。检查点至少保留
 * 版本、路径、回滚命令和上下文，后续失败分析、重试和快照回滚都沿用同一份
 * 安装归属，避免把半成品误判为“安装前不存在”。
 *
 * dry-run 或没有检查点回调时直接跳过；重试时若任务已有检查点，用新信息
 * 覆盖可变字段，同时保留之前记录、当前步骤尚不知道的上下文。
 */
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
  // 该结果不代表验证成功，只表示“任务已经承诺进行安装”，因此状态固定为
  // installed_unverified，并且 commands/logs 等实时数据留空由后续阶段补全。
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
  // 在内存中同步更新，避免同一插件后续多个检查点重复写相同基线。
  input.previousInstallResult = result
}
