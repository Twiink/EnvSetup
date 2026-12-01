import { useState } from 'react'
import type { Workspace } from '../useWorkspace'
import { isPlan, isRealSuccess, TOOL_COMMANDS, TOOL_MARKS, toolName, pluginVersion } from '../flow'
import { getPluginStatusLabel } from '../copy'
import { Icon } from './Icon'
import { DatabasePanel } from './DatabasePanel'

export function WorkbenchPanel({ workspace: w }: { workspace: Workspace }) {
  const [selectedId, setSelectedId] = useState('')
  const [results, setResults] = useState<
    Record<string, { command: string; output: string; success: boolean }>
  >({})
  const [pending, setPending] = useState(false)
  const [message, setMessage] = useState('')
  const task = w.task,
    zh = w.locale === 'zh-CN'
  if (!task)
    return (
      <main className="flow-main empty-state">
        <Icon name="terminal" />
        <h1>{zh ? '准备好你的第一个环境' : 'Set up your first environment'}</h1>
        <p className="muted">
          {zh
            ? '完成安装后，这里会显示已验证的工具和服务。'
            : 'Verified tools and services appear here after installation.'}
        </p>
        <button type="button" className="primary" onClick={() => w.setCurrentView('workspace')}>
          {zh ? '去配置环境' : 'Configure tools'}
        </button>
      </main>
    )
  const plan = isPlan(task),
    selected = task.plugins.find((p) => p.pluginId === selectedId) ?? task.plugins[0]
  const ready = task.plugins.filter(
    (p) => p.status === 'verified_success' && (!p.health || p.health.status === 'healthy'),
  )
  const result = selected ? results[`${task.id}:${selected.pluginId}`] : undefined
  const command =
    result?.command ??
    (selected?.pluginId === 'python-env' && w.bootstrapInfo?.platform === 'darwin'
      ? 'python3 --version'
      : selected?.pluginId === 'redis-env' &&
          w.bootstrapInfo?.platform === 'win32' &&
          selected.params.redisManager === 'redis'
        ? 'memurai --version'
        : (TOOL_COMMANDS[selected?.pluginId ?? ''] ?? ''))
  const output =
    selected?.health?.checks.join('\n') ??
    result?.output ??
    selected?.verifyResult?.checks.join('\n') ??
    selected?.error ??
    (zh ? '该工具尚未通过验证。' : 'This tool has not been verified.')
  const environmentChanged = task.plugins.some(
    (plugin) => plugin.health && plugin.health.status !== 'healthy',
  )
  const locked = w.busy || task.status === 'running' || pending
  async function run(action: () => Promise<void>) {
    setPending(true)
    setMessage('')
    try {
      await action()
    } catch (cause) {
      w.setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setPending(false)
    }
  }
  const copy = (value: string) =>
    run(async () => {
      await window.envSetup.copyText(value)
      setMessage(zh ? '命令已复制' : 'Command copied')
    })
  return (
    <main className="flow-main" aria-label={zh ? '完成工作台' : 'Workbench'}>
      <header className="completion-heading">
        <span className="success-icon">
          <Icon name={task.status === 'succeeded' ? 'check' : 'layers'} />
        </span>
        <div>
          <h1>
            {plan
              ? zh
                ? '安装计划已准备好。'
                : 'Your installation plan is ready.'
              : environmentChanged
                ? zh
                  ? '环境有变化，检查一下。'
                  : 'Your environment has changed.'
                : task.status === 'succeeded'
                  ? zh
                    ? '都准备好了，开工吧。'
                    : 'All set. Let’s get to work.'
                  : zh
                    ? '查看已完成的开发环境'
                    : 'Your completed environments'}
          </h1>
          <p className="subtitle">{task.name ?? task.templateId}</p>
          {!plan && (
            <button
              type="button"
              className="ghost"
              disabled={locked}
              onClick={() =>
                void run(async () => {
                  w.acceptTask(await window.envSetup.refreshTaskEnvironment(task.id))
                  setMessage(zh ? '环境状态已更新' : 'Environment status updated')
                })
              }
            >
              {zh ? '重新检测全部工具' : 'Check all tools again'}
            </button>
          )}
          <div className="success-meta">
            <span>
              <Icon name="check" />
              {ready.length}/{task.plugins.length}{' '}
              {plan
                ? zh
                  ? '项计划已生成'
                  : 'plans prepared'
                : zh
                  ? '个工具验证通过'
                  : 'tools verified'}
            </span>
            {task.snapshotId && (
              <span>
                <Icon name="history" />
                {zh ? '安装前快照已保存' : 'Pre-install snapshot saved'}
              </span>
            )}
          </div>
        </div>
      </header>
      {plan && (
        <p className="notice">
          {zh
            ? '本次为计划模式，未执行真实安装；下方显示安装计划和验证计划。'
            : 'This was a dry run. No software was installed; installation and verification plans are shown below.'}
        </p>
      )}
      <div className="workbench-grid">
        <section className="environments">
          <header className="between">
            <h2>{zh ? '你的开发工具' : 'Your development tools'}</h2>
            <span className="small muted">{zh ? '本机环境' : 'Local environment'}</span>
          </header>
          {task.plugins.map((plugin) => (
            <article className="environment-row" key={plugin.pluginId}>
              <span className="tool-mark" data-tool={plugin.pluginId}>
                {TOOL_MARKS[plugin.pluginId] ?? '+'}
              </span>
              <div>
                <strong>{toolName(plugin.pluginId)}</strong>
                <span className="environment-version">{pluginVersion(plugin)}</span>
                <p
                  className="environment-state"
                  data-failed={plugin.status === 'failed' || plugin.health?.status === 'unhealthy'}
                >
                  {plugin.status === 'verified_success' &&
                    (!plugin.health || plugin.health.status === 'healthy') && <Icon name="check" />}
                  {plugin.health?.status === 'removed'
                    ? zh
                      ? '已卸载'
                      : 'Removed'
                    : plugin.health?.status === 'unknown'
                      ? zh
                        ? '待重新检测'
                        : 'Check required'
                      : plugin.health?.status === 'unhealthy'
                        ? zh
                          ? '环境异常，请查看验证输出'
                          : 'Environment needs attention'
                        : plan && plugin.status === 'verified_success'
                          ? zh
                            ? '计划已生成'
                            : 'Plan prepared'
                          : getPluginStatusLabel(w.locale, plugin.status)}
                  {plugin.context.packageExistedBefore === true
                    ? zh
                      ? ' / 复用已有包'
                      : ' / Existing package reused'
                    : ''}
                </p>
              </div>
              <div className="environment-actions">
                <button
                  type="button"
                  className="ghost"
                  onClick={() => setSelectedId(plugin.pluginId)}
                >
                  {zh ? '验证命令' : 'Verify command'}
                </button>
                <button
                  type="button"
                  className="ghost"
                  aria-label={`${zh ? '打开' : 'Open'} ${toolName(plugin.pluginId)} ${zh ? '安装目录' : 'installation directory'}`}
                  disabled={locked || !isRealSuccess(plugin)}
                  onClick={() =>
                    void run(() =>
                      window.envSetup.openInstalledPath({
                        taskId: task.id,
                        pluginId: plugin.pluginId,
                      }),
                    )
                  }
                >
                  <Icon name="folder" />
                </button>
              </div>
              {plugin.error && (
                <p className="environment-error" role="alert">
                  {plugin.error}
                </p>
              )}
            </article>
          ))}
        </section>
        <section className="workbench-terminal">
          <header className="between">
            <span>
              <Icon name="terminal" />
              {plan
                ? zh
                  ? '验证计划'
                  : 'Verification plan'
                : zh
                  ? '试试你的新环境'
                  : 'Try your new environment'}
            </span>
            <button type="button" disabled={!command || locked} onClick={() => void copy(command)}>
              <Icon name="copy" />
              {zh ? '复制命令' : 'Copy command'}
            </button>
          </header>
          <div className="terminal-tabs">
            {task.plugins.map((plugin) => (
              <button
                type="button"
                key={plugin.pluginId}
                aria-pressed={selected?.pluginId === plugin.pluginId}
                onClick={() => setSelectedId(plugin.pluginId)}
              >
                {toolName(plugin.pluginId)}
              </button>
            ))}
          </div>
          <pre className="terminal-command">$ {command}</pre>
          <pre
            className={
              result?.success === false || selected?.health?.status === 'unhealthy'
                ? 'verification-failed'
                : ''
            }
          >
            {output}
          </pre>
          <div className="terminal-footer">
            <span>
              {plan
                ? zh
                  ? '仅生成计划，尚未验证本机安装。'
                  : 'Plan only; no real installation was verified.'
                : zh
                  ? '新开终端即可使用；可重新验证当前环境。'
                  : 'Open a new terminal, or verify the current installation again.'}
            </span>
            {selected && (
              <button
                type="button"
                disabled={
                  locked ||
                  selected.lastResult?.executionMode !== 'real_run' ||
                  selected.health?.status === 'removed'
                }
                onClick={() =>
                  void run(async () => {
                    const next = await window.envSetup.verifyInstalledTool({
                      taskId: task.id,
                      pluginId: selected.pluginId,
                    })
                    if (next.task) w.acceptTask(next.task)
                    setResults((current) => ({
                      ...current,
                      [`${task.id}:${selected.pluginId}`]: next,
                    }))
                    setMessage(
                      next.success
                        ? zh
                          ? '验证通过'
                          : 'Verification passed'
                        : zh
                          ? '验证失败，请查看输出'
                          : 'Verification failed; check the output',
                    )
                  })
                }
              >
                {pending ? (zh ? '验证中…' : 'Verifying…') : zh ? '重新验证' : 'Verify again'}
              </button>
            )}
          </div>
        </section>
      </div>
      {!plan &&
        task.plugins
          .filter(isRealSuccess)
          .filter((plugin) => ['mysql-env', 'redis-env'].includes(plugin.pluginId))
          .map((plugin) => {
            const tool = plugin.pluginId === 'mysql-env' ? 'mysql' : 'redis'
            const dataDir = plugin.lastResult?.paths.dataDir ?? plugin.params.dataDir
            return typeof dataDir === 'string' && dataDir ? (
              <DatabasePanel
                key={plugin.pluginId}
                tool={tool}
                dataDir={dataDir}
                locale={w.locale}
                busy={locked}
                refreshKey={task.updatedAt}
              />
            ) : null
          })}
      {message && (
        <p className="inline-status" role="status">
          {message}
        </p>
      )}
      <div className="completion-actions">
        <span className="snapshot-note">
          <Icon name="history" />
          {task.snapshotId
            ? zh
              ? '这次安装有快照留底'
              : 'This installation has a snapshot'
            : zh
              ? '查看历史环境快照'
              : 'View environment snapshots'}
          <button type="button" className="ghost" onClick={() => w.setCurrentView('snapshots')}>
            {zh ? '查看快照' : 'View snapshots'}
          </button>
        </span>
        <div className="row">
          <button type="button" onClick={() => w.setCurrentView('workspace')}>
            {zh ? '继续配置' : 'Configure more'}
          </button>
          <button
            type="button"
            className="primary"
            disabled={locked || !task.plugins.some(isRealSuccess)}
            onClick={() => void run(() => window.envSetup.openTerminal(task.id))}
          >
            <Icon name="terminal" />
            {zh ? '打开终端，开始使用' : 'Open terminal'}
          </button>
        </div>
      </div>
    </main>
  )
}
