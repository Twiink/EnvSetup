/**
 * 展示安装任务的任务级状态、插件状态、命令计划和实时日志。
 *
 * 数据来源分为两层：
 * - `task` 是主进程持久化的任务快照，负责插件顺序、最终结果和可重试目标；
 * - `progressEvents` 是执行期间推送的短事件流，负责命令序号、输出和运行中日志。
 *
 * 渲染层不自行推导任务是否完成：按钮是否可用、失败插件能否重试、环境变更能否
 * 应用，都以任务快照中的状态为准。进度事件按 `pluginId` 聚合，运行中把持久化
 * 日志与尚未写入任务文件的实时输出拼接，任务结束后只展示持久化日志，避免刷新
 * 后重复追加。
 */

import { useMemo, useState } from 'react'

import type { InstallTask, TaskProgressEvent } from '../../main/core/contracts'
import type { AppLocale } from '../../shared/locale'
import { getPluginStatusLabel, getPluginSummary, getTaskStatusLabel, getUiText } from '../copy'

/** 任务面板的持久化任务、实时事件和控制回调。 */
type TaskPanelProps = {
  /** 界面语言，用于状态和按钮文案。 */
  locale: AppLocale
  /** 当前选中任务；为空时展示空状态。 */
  task?: InstallTask
  /** 主进程通过事件通道推送的增量日志，顺序保持到达顺序。 */
  progressEvents: TaskProgressEvent[]
  /** 任务级操作正在等待 IPC 返回时禁用所有控制。 */
  busy?: boolean
  /** 模板参数是否有效；创建任务前由父组件完成校验。 */
  canCreate: boolean
  onCreateTask: () => void
  onStartTask: () => void
  onRetryPlugin: (pluginId: string) => void
  onCancelTask: () => void
  onApplyEnvChanges: (pluginId: string) => void
}

/** 将插件执行状态映射为低饱和度的语义色，失败/成功/运行中一眼可辨。 */
function getPluginStatusStyles(status: InstallTask['plugins'][number]['status']) {
  if (status === 'failed') {
    return {
      background: '#FFF0F0',
      color: '#C65D5D',
    }
  }

  if (status === 'verified_success') {
    return {
      background: '#EDF5EC',
      color: '#4B7340',
    }
  }

  if (status === 'running') {
    return {
      background: '#FFF5E8',
      color: '#C27628',
    }
  }

  return {
    background: '#EFEAE4',
    color: '#7D746D',
  }
}

/**
 * 任务面板。
 *
 * 组件只负责展示和转发操作意图，不在此处启动、取消或重试插件；这些动作都由
 * `App` 协调主进程完成。这样可以保证同一个任务状态只有主进程一个权威来源。
 */
export function TaskPanel({
  locale,
  task,
  progressEvents,
  busy,
  canCreate,
  onCreateTask,
  onStartTask,
  onRetryPlugin,
  onCancelTask,
  onApplyEnvChanges,
}: TaskPanelProps) {
  // 日志折叠状态按插件分别保存；默认展开（键不存在等价于 true）。
  const [expandedLogs, setExpandedLogs] = useState<Record<string, boolean>>({})

  // 事件流按插件分组一次，后续每个插件的“最近命令”和日志拼接都复用该索引。
  const pluginProgressMap = useMemo(() => {
    const map = new Map<string, TaskProgressEvent[]>()

    for (const event of progressEvents) {
      const current = map.get(event.pluginId) ?? []
      current.push(event)
      map.set(event.pluginId, current)
    }

    return map
  }, [progressEvents])

  // 当前值为 undefined 时也视为展开；点击后写入显式布尔值以记住本次会话的选择。
  function toggleLog(pluginId: string) {
    setExpandedLogs((current) => ({
      ...current,
      [pluginId]: !(current[pluginId] ?? true),
    }))
  }

  return (
    <section
      style={{
        padding: '2rem',
        borderRadius: '16px',
        background: '#FFFFFF',
        border: '1px solid #EFEAE4',
        boxShadow: '0 4px 16px rgba(169, 132, 103, 0.04)',
      }}
    >
      {/* 控制区：创建、启动和取消按钮是否可用，完全由任务状态与父级 busy 决定。 */}
      <header
        style={{
          display: 'flex',
          justifyContent: 'space-between',
          gap: '1rem',
          alignItems: 'flex-start',
          flexWrap: 'wrap',
          marginBottom: '1.5rem',
        }}
      >
        <div style={{ display: 'grid', gap: '0.4rem' }}>
          <h2 style={{ margin: 0, fontSize: '1.4rem', color: '#2A2421', fontWeight: 500 }}>
            {getUiText(locale, 'taskTitle')}
          </h2>
          <p style={{ margin: 0, color: '#7D746D', lineHeight: 1.6 }}>
            {getUiText(locale, 'taskDescription')}
          </p>
        </div>
        <div style={{ display: 'flex', gap: '0.75rem', flexWrap: 'wrap' }}>
          <button
            data-testid="create-task-button"
            type="button"
            onClick={onCreateTask}
            disabled={!canCreate || busy}
            style={{
              borderRadius: '6px',
              border: '1px solid #EFEAE4',
              padding: '0.6rem 1.25rem',
              background: !canCreate || busy ? '#F5F0EA' : '#FFFFFF',
              color: !canCreate || busy ? '#A49C95' : '#4A403A',
              cursor: !canCreate || busy ? 'not-allowed' : 'pointer',
              fontWeight: 500,
              fontSize: '0.95rem',
              transition: 'all 0.2s',
            }}
          >
            {getUiText(locale, 'createTask')}
          </button>
          <button
            type="button"
            onClick={onStartTask}
            disabled={!task || busy || task.status === 'running'}
            style={{
              borderRadius: '6px',
              border: 'none',
              padding: '0.6rem 1.25rem',
              background: !task || busy || task.status === 'running' ? '#EFEAE4' : '#C27628',
              color: !task || busy || task.status === 'running' ? '#A49C95' : '#FFFFFF',
              cursor: !task || busy || task.status === 'running' ? 'not-allowed' : 'pointer',
              fontWeight: 500,
              fontSize: '0.95rem',
              transition: 'background 0.2s',
            }}
          >
            {getUiText(locale, 'startTask')}
          </button>
          {task?.status === 'running' && (
            <button
              type="button"
              onClick={onCancelTask}
              disabled={busy}
              style={{
                borderRadius: '6px',
                border: '1px solid #F5D5D5',
                padding: '0.6rem 1.25rem',
                background: busy ? '#F5F0EA' : '#FFF0F0',
                color: busy ? '#A49C95' : '#C65D5D',
                cursor: busy ? 'not-allowed' : 'pointer',
                fontWeight: 500,
                fontSize: '0.95rem',
              }}
            >
              {getUiText(locale, 'cancelTask')}
            </button>
          )}
        </div>
      </header>

      <div style={{ display: 'grid', gap: '1rem' }}>
        {task ? (
          <>
            {/* 任务状态徽标来自持久化任务，不能用进度事件比例反推完成状态。 */}
            <div
              style={{
                display: 'flex',
                gap: '0.8rem',
                alignItems: 'center',
                flexWrap: 'wrap',
                marginBottom: '0.5rem',
              }}
            >
              <strong style={{ color: '#2A2421' }}>{getUiText(locale, 'taskStatus')}</strong>
              <span
                data-testid="task-status-badge"
                style={{
                  borderRadius: '6px',
                  padding: '0.35rem 0.75rem',
                  background: '#F9F7F5',
                  color: '#4A403A',
                  textTransform: 'uppercase',
                  fontSize: '0.8rem',
                  fontWeight: 600,
                  border: '1px solid #EFEAE4',
                }}
              >
                {getTaskStatusLabel(locale, task.status)}
              </span>
            </div>

            <div
              style={{
                display: 'grid',
                gap: '1rem',
                gridTemplateColumns: 'repeat(auto-fit, minmax(320px, 1fr))',
                alignItems: 'start',
              }}
            >
              {task.plugins.map((plugin) => {
                // 只读取当前插件的事件，避免多个插件输出时把日志混在一起。
                const pluginEvents = pluginProgressMap.get(plugin.pluginId) ?? []

                // 最近一条命令事件用于“第 n / 总数”进度；后续事件可能只有输出。
                const latestProgress = [...pluginEvents]
                  .reverse()
                  .find(
                    (event) =>
                      event.type === 'command_start' ||
                      event.type === 'command_done' ||
                      event.type === 'command_error',
                  )

                // 把实时事件转为终端行：命令开始补 `$`，命令错误且无输出时补错误正文。
                const liveLogs = pluginEvents.flatMap((event) => {
                  const lines = []
                  if (event.type === 'command_start') {
                    lines.push(`$ ${event.message}`)
                  }
                  if (event.output) {
                    lines.push(event.output)
                  }
                  if (event.type === 'command_error' && !event.output) {
                    lines.push(event.message)
                  }
                  return lines.filter(Boolean)
                })

                // 运行中任务的实时输出可能尚未写回任务快照，所以需要与持久化日志拼接；
                // 结束后只使用 plugin.logs，避免同一行在重新渲染时被重复追加。
                const allLogs =
                  plugin.status === 'running' ? [...plugin.logs, ...liveLogs] : plugin.logs
                const isLogExpanded = expandedLogs[plugin.pluginId] ?? true
                const statusStyles = getPluginStatusStyles(plugin.status)

                return (
                  <article
                    key={plugin.pluginId}
                    style={{
                      borderRadius: '8px',
                      border: '1px solid #EFEAE4',
                      padding: '1.25rem',
                      background: '#FDFBF7',
                    }}
                  >
                    <div
                      style={{
                        display: 'flex',
                        justifyContent: 'space-between',
                        gap: '1rem',
                        alignItems: 'center',
                        flexWrap: 'wrap',
                      }}
                    >
                      <div>
                        <strong style={{ color: '#3D3531', fontSize: '1.05rem' }}>
                          {plugin.pluginId}
                        </strong>
                        <p style={{ margin: '0.35rem 0 0', color: '#A49C95', fontSize: '0.85rem' }}>
                          v{plugin.version}
                        </p>
                      </div>
                      <div
                        style={{
                          display: 'flex',
                          gap: '0.65rem',
                          alignItems: 'center',
                          flexWrap: 'wrap',
                        }}
                      >
                        <span
                          style={{
                            borderRadius: '4px',
                            padding: '0.3rem 0.6rem',
                            background: statusStyles.background,
                            color: statusStyles.color,
                            fontSize: '0.8rem',
                            fontWeight: 500,
                          }}
                        >
                          {getPluginStatusLabel(locale, plugin.status)}
                        </span>
                        {plugin.status === 'failed' ? (
                          <button
                            type="button"
                            onClick={() => onRetryPlugin(plugin.pluginId)}
                            disabled={busy}
                            style={{
                              borderRadius: '6px',
                              border: '1px solid #D47A6A',
                              padding: '0.4rem 0.85rem',
                              background: '#FFF0EE',
                              color: '#D47A6A',
                              cursor: busy ? 'not-allowed' : 'pointer',
                              fontSize: '0.85rem',
                              fontWeight: 500,
                              transition: 'all 0.2s',
                            }}
                          >
                            {getUiText(locale, 'retryPlugin')}
                          </button>
                        ) : null}
                      </div>
                    </div>

                    {/* 命令进度只在事件同时提供序号和总数时显示，部分事件不参与计数。 */}
                    {latestProgress?.commandIndex && latestProgress.commandTotal ? (
                      <div
                        style={{
                          marginTop: '1rem',
                          padding: '0.75rem 0.9rem',
                          borderRadius: '6px',
                          background: '#FFF7ED',
                          border: '1px solid #F5DEC2',
                          color: '#8A5723',
                          fontSize: '0.9rem',
                          fontWeight: 500,
                        }}
                      >
                        {getUiText(locale, 'pluginRunningProgress')} {latestProgress.commandIndex}/
                        {latestProgress.commandTotal}
                      </div>
                    ) : null}

                    {/* 结果区把摘要、校验、下载、命令计划和环境变更拆成可扫读的小块；
                        内容全部来自主进程返回，前端不补写未实际执行的命令。 */}
                    {plugin.lastResult ? (
                      <div
                        style={{
                          marginTop: '1rem',
                          color: '#4A403A',
                          lineHeight: 1.6,
                          fontSize: '0.95rem',
                        }}
                      >
                        <p style={{ margin: 0 }}>
                          {getPluginSummary(
                            locale,
                            plugin.pluginId,
                            plugin.lastResult.executionMode,
                            plugin.lastResult.summary,
                          )}
                        </p>
                        <p style={{ margin: '0.5rem 0 0', color: '#7D746D', fontSize: '0.85rem' }}>
                          {plugin.pluginId.replace(/-env$/, '')} {plugin.lastResult.version}
                          {plugin.lastResult.paths.npmCacheDir
                            ? ` · ${getUiText(locale, 'cacheLabel')} ${plugin.lastResult.paths.npmCacheDir}`
                            : ''}
                        </p>
                        {plugin.verifyResult?.checks.map((check, index) => (
                          <p key={index} style={{ overflowWrap: 'anywhere' }}>
                            {check}
                          </p>
                        ))}
                        <p style={{ margin: '0.75rem 0 0', color: '#7D746D', fontSize: '0.85rem' }}>
                          {getUiText(locale, 'downloadItems')}（{plugin.lastResult.downloads.length}
                          ）
                        </p>
                        <ul
                          style={{
                            margin: '0.35rem 0 0',
                            paddingInlineStart: '1.1rem',
                            fontSize: '0.85rem',
                          }}
                        >
                          {plugin.lastResult.downloads.map((download) => (
                            <li key={`${download.kind}:${download.url}`}>{download.url}</li>
                          ))}
                        </ul>
                        <p style={{ margin: '0.75rem 0 0', color: '#7D746D', fontSize: '0.85rem' }}>
                          {getUiText(locale, 'commandPlan')}（{plugin.lastResult.commands.length}）
                        </p>
                        <ul
                          style={{
                            margin: '0.35rem 0 0',
                            paddingInlineStart: '1.1rem',
                            fontSize: '0.85rem',
                          }}
                        >
                          {plugin.lastResult.commands.map((command) => (
                            <li key={command}>{command}</li>
                          ))}
                        </ul>
                        <p style={{ margin: '0.75rem 0 0', color: '#7D746D', fontSize: '0.85rem' }}>
                          {getUiText(locale, 'envChangesLabel')}（
                          {plugin.lastResult.envChanges.length}）
                        </p>
                        <ul
                          style={{
                            margin: '0.35rem 0 0',
                            paddingInlineStart: '1.1rem',
                            fontSize: '0.85rem',
                          }}
                        >
                          {plugin.lastResult.envChanges.map((change) => (
                            <li key={`${change.kind}:${change.key}:${change.target ?? ''}`}>
                              {change.kind} · {change.key} = {change.value}
                            </li>
                          ))}
                        </ul>
                        {plugin.lastResult.envChanges.length > 0 ? (
                          <button
                            type="button"
                            onClick={() => onApplyEnvChanges(plugin.pluginId)}
                            disabled={busy}
                            style={{
                              marginTop: '0.8rem',
                              borderRadius: '6px',
                              border: '1px solid #D47A6A',
                              padding: '0.4rem 0.85rem',
                              background: '#FFF0EE',
                              color: '#D47A6A',
                              cursor: busy ? 'not-allowed' : 'pointer',
                              fontSize: '0.85rem',
                              fontWeight: 500,
                            }}
                          >
                            {getUiText(locale, 'applyEnvChanges')}
                          </button>
                        ) : null}
                      </div>
                    ) : null}

                    {/* 日志可能很长，默认展开但允许按插件收起，避免多插件同时挤占页面。 */}
                    {allLogs.length > 0 ? (
                      <div style={{ marginTop: '1rem' }}>
                        <div
                          style={{
                            display: 'flex',
                            justifyContent: 'space-between',
                            alignItems: 'center',
                            gap: '0.75rem',
                            marginBottom: isLogExpanded ? '0.75rem' : 0,
                          }}
                        >
                          <strong style={{ color: '#3D3531', fontSize: '0.9rem' }}>
                            {getUiText(locale, 'logTerminalTitle')}
                          </strong>
                          <button
                            type="button"
                            onClick={() => toggleLog(plugin.pluginId)}
                            style={{
                              border: '1px solid #EFEAE4',
                              background: '#FFFFFF',
                              color: '#7D746D',
                              borderRadius: '6px',
                              padding: '0.35rem 0.7rem',
                              cursor: 'pointer',
                              fontSize: '0.8rem',
                            }}
                          >
                            {isLogExpanded
                              ? getUiText(locale, 'logTerminalCollapse')
                              : getUiText(locale, 'logTerminalExpand')}
                          </button>
                        </div>
                        {isLogExpanded ? (
                          <pre
                            style={{
                              margin: 0,
                              padding: '1rem',
                              borderRadius: '6px',
                              background: '#2A2421',
                              color: '#F4EFEA',
                              overflowX: 'auto',
                              maxHeight: '260px',
                              fontSize: '0.85rem',
                              lineHeight: 1.6,
                              fontFamily: 'Menlo, Monaco, Consolas, monospace',
                              whiteSpace: 'pre-wrap',
                              wordBreak: 'break-word',
                            }}
                          >
                            {allLogs.join('\n')}
                          </pre>
                        ) : null}
                      </div>
                    ) : null}
                  </article>
                )
              })}
            </div>
          </>
        ) : (
          <p
            style={{
              margin: 0,
              color: '#7D746D',
              padding: '1rem',
              background: '#F9F7F5',
              borderRadius: '8px',
              border: '1px solid #EFEAE4',
            }}
          >
            {getUiText(locale, 'noTask')}
          </p>
        )}
      </div>
    </section>
  )
}
