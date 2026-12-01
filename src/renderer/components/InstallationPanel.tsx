import { useState, type CSSProperties } from 'react'
import type { Workspace } from '../useWorkspace'
import { formatBytes, isPlan, TOOL_MARKS, toolName, pluginVersion } from '../flow'
import { getTaskStatusLabel } from '../copy'
import { Icon } from './Icon'
import { TaskPanel } from './TaskPanel'

export function InstallationPanel({ workspace: w }: { workspace: Workspace }) {
  const [motion, setMotion] = useState(() => localStorage.getItem('envsetup.motion') !== 'off')
  const task = w.task,
    zh = w.locale === 'zh-CN'
  if (!task)
    return (
      <main className="flow-main empty-state">
        <Icon name="layers" />
        <h1>{zh ? '还没有安装任务' : 'No installation tasks yet'}</h1>
        <p className="muted">
          {zh ? '选择套装后，检查并创建第一个任务。' : 'Choose a bundle to create your first task.'}
        </p>
        <button type="button" className="primary" onClick={() => w.setCurrentView('workspace')}>
          {zh ? '去配置环境' : 'Configure tools'}
        </button>
      </main>
    )
  const running = task.status === 'running',
    success = task.status === 'succeeded',
    plan = isPlan(task)
  const active =
    task.plugins.find((p) => p.status === 'running') ??
    task.plugins.find((p) => p.status !== 'verified_success') ??
    task.plugins.at(-1)
  const ready = task.plugins.filter((p) => p.status === 'verified_success').length
  const latestPhase = w.taskProgressEvents
    .filter(
      (event) => event.phase && (event.pluginId === active?.pluginId || event.phase === 'snapshot'),
    )
    .at(-1)?.phase
  const phase = latestPhase ?? (task.snapshotId ? 'install' : 'snapshot')
  const download = w.taskProgressEvents
    .filter((event) => event.type === 'download_progress' && event.pluginId === active?.pluginId)
    .at(-1)?.download
  const downloading = phase === 'download' && running
  const percent =
    downloading && download?.totalBytes
      ? Math.min(100, Math.floor((download.receivedBytes / download.totalBytes) * 100))
      : undefined
  const value = percent ?? Math.round((ready / Math.max(task.plugins.length, 1)) * 100)
  const phaseLabel: Record<string, string> = zh
    ? {
        snapshot: '保存快照',
        check: '检查环境',
        prepare: '准备安装',
        download: '正在下载',
        install: '正在安装',
        verify: '验证环境',
        environment: '应用配置',
      }
    : {
        snapshot: 'Snapshot',
        check: 'Checking',
        prepare: 'Preparing',
        download: 'Downloading',
        install: 'Installing',
        verify: 'Verifying',
        environment: 'Applying settings',
      }
  const title = success
    ? plan
      ? zh
        ? '安装计划已生成'
        : 'Installation plan ready'
      : zh
        ? '开发环境已就绪'
        : 'Your environment is ready'
    : running
      ? zh
        ? '正在组装你的开发环境'
        : 'Preparing your development environment'
      : zh
        ? '查看安装任务'
        : 'Installation task'
  const stageIndex =
    phase === 'check'
      ? 0
      : phase === 'snapshot'
        ? 1
        : phase === 'download'
          ? 2
          : phase === 'verify' || phase === 'environment'
            ? 4
            : 3
  const stages = zh
    ? ['检查本机环境', '保存安装前快照', '下载所需工具', '安装与配置', '验证并应用环境']
    : [
        'Check this computer',
        'Save a snapshot',
        'Download tools',
        'Install and configure',
        'Verify and apply settings',
      ]
  const taskOptions = [task, ...w.tasks.filter((entry) => entry.id !== task.id)]
  return (
    <main className="flow-main" aria-label={zh ? '安装过程' : 'Installation progress'}>
      <header className="page-heading between">
        <div>
          <h1>{title}</h1>
          <p className="subtitle">
            {task.name ?? task.templateId} / {getTaskStatusLabel(w.locale, task.status)}
          </p>
        </div>
        <button
          type="button"
          className="secondary"
          onClick={() => {
            setMotion(!motion)
            localStorage.setItem('envsetup.motion', motion ? 'off' : 'on')
          }}
        >
          {motion
            ? zh
              ? '关闭科幻动效'
              : 'Turn effects off'
            : zh
              ? '开启科幻动效'
              : 'Turn effects on'}
        </button>
      </header>
      {taskOptions.length > 1 && (
        <label className="task-picker">
          {zh ? '安装记录' : 'Task history'}
          <select
            aria-label={zh ? '选择安装任务' : 'Select installation task'}
            disabled={running || w.busy}
            value={task.id}
            onChange={(event) => {
              const selected = taskOptions.find((entry) => entry.id === event.target.value)
              if (selected) {
                w.acceptTask(selected)
              }
            }}
          >
            {taskOptions.map((entry) => (
              <option key={entry.id} value={entry.id}>
                {entry.name ?? entry.templateId} / {getTaskStatusLabel(w.locale, entry.status)} /{' '}
                {new Date(entry.createdAt).toLocaleString(w.locale)}
              </option>
            ))}
          </select>
        </label>
      )}
      <div className="install-grid">
        <section
          className="chamber"
          data-motion={motion && running}
          aria-label={zh ? '环境启动舱' : 'Environment launch chamber'}
        >
          <div className="chamber-heading between">
            <span>
              <Icon name="cpu" />
              {zh ? '环境启动舱' : 'Environment launch chamber'}
            </span>
            <span>{running ? phaseLabel[phase] : getTaskStatusLabel(w.locale, task.status)}</span>
          </div>
          <div className="chamber-visual">
            <div className="chamber-grid" />
            <div className="orbit" />
            <div className="orbit orbit-two" />
            <div className="progress-ring-wrapper">
              <progress
                className="progress-ring"
                value={value}
                max={100}
                style={{ '--flow-value': value } as CSSProperties}
                aria-label={
                  downloading && percent !== undefined
                    ? `${active ? toolName(active.pluginId) : ''} ${zh ? '下载进度' : 'download progress'}`
                    : zh
                      ? '就绪工具比例'
                      : 'Tools completed'
                }
                aria-valuetext={
                  percent !== undefined ? `${percent}%` : `${ready} / ${task.plugins.length}`
                }
              />
              <div className="ring-center" aria-hidden="true">
                <div className="core-chip">
                  {success ? (
                    <Icon name="check" />
                  ) : active ? (
                    (TOOL_MARKS[active.pluginId] ?? '+')
                  ) : (
                    '+'
                  )}
                </div>
                <strong>
                  {success
                    ? plan
                      ? zh
                        ? '计划就绪'
                        : 'Plan ready'
                      : zh
                        ? '环境就绪'
                        : 'Ready'
                    : active
                      ? toolName(active.pluginId)
                      : ''}
                </strong>
                <span className="core-value">
                  {percent !== undefined ? (
                    <>
                      {percent}
                      <small>%</small>
                    </>
                  ) : running ? (
                    phaseLabel[phase]
                  ) : (
                    `${ready}/${task.plugins.length}`
                  )}
                </span>
              </div>
            </div>
          </div>
          <div className="chamber-caption">
            <p>
              {running && active
                ? `${phaseLabel[phase]} ${toolName(active.pluginId)} ${pluginVersion(active)}`
                : title}
            </p>
            <small>
              {downloading && download
                ? `${formatBytes(download.receivedBytes)}${download.totalBytes ? ` / ${formatBytes(download.totalBytes)}` : ''}${download.bytesPerSecond > 0 ? ` / ${formatBytes(download.bytesPerSecond)}/s` : ''}`
                : plan
                  ? zh
                    ? '仅生成计划，本次未执行安装。'
                    : 'Plan only. No installation was performed.'
                  : zh
                    ? '安装完成后逐项验证，再应用环境配置。'
                    : 'Verify each tool before applying environment settings.'}
            </small>
          </div>
          <div className="tool-dock">
            {task.plugins.map((plugin) => (
              <span
                key={plugin.pluginId}
                data-state={
                  plugin.status === 'verified_success'
                    ? 'ready'
                    : plugin.pluginId === active?.pluginId
                      ? 'active'
                      : 'pending'
                }
              >
                {plugin.status === 'verified_success' && <Icon name="check" />}
                {toolName(plugin.pluginId)}
              </span>
            ))}
          </div>
        </section>
        <section className="stage-panel">
          <header className="between">
            <h2>{zh ? '一步步准备好' : 'Getting things ready'}</h2>
            <span className="badge">
              {ready}/{task.plugins.length}{' '}
              {plan ? (zh ? '已规划' : 'planned') : zh ? '就绪' : 'ready'}
            </span>
          </header>
          <ol className="install-stages">
            {stages.map((stage, index) => {
              const done =
                success ||
                index === 0 ||
                (index === 1 && Boolean(task.snapshotId)) ||
                (running && index < stageIndex)
              const current = running && index === stageIndex
              return (
                <li
                  key={stage}
                  data-status={current ? 'active' : done ? 'ready' : 'pending'}
                  aria-current={current ? 'step' : undefined}
                >
                  <span className="stage-number">
                    {done && !current ? <Icon name="check" /> : index + 1}
                  </span>
                  <div>
                    <strong>{stage}</strong>
                    <small>
                      {index === 0
                        ? zh
                          ? '平台、路径、依赖与已有环境'
                          : 'Platform, paths, dependencies and existing tools'
                        : index === 1
                          ? task.snapshotId
                            ? zh
                              ? '安装前快照已保存'
                              : 'Snapshot saved'
                            : zh
                              ? '保存相关路径与环境配置'
                              : 'Save affected paths and settings'
                          : index === 2
                            ? (download?.fileName ??
                              (zh ? '使用官方下载来源' : 'Use official download sources'))
                            : index === 3
                              ? zh
                                ? '按依赖顺序逐项执行'
                                : 'Run in dependency order'
                              : zh
                                ? '验证通过后更新用户环境'
                                : 'Apply settings after verification'}
                    </small>
                  </div>
                </li>
              )
            })}
          </ol>
          <div className="safe-note">
            <Icon name="history" />
            {task.snapshotId
              ? zh
                ? '安装前快照已保存，可按需恢复变更。'
                : 'A snapshot is available to restore your changes.'
              : zh
                ? '保存快照后才会开始安装。'
                : 'Installation starts after a snapshot is saved.'}
          </div>
        </section>
      </div>
      {downloading && download && (
        <div className="current-download">
          <div className="between">
            <span>{download.fileName}</span>
            <span>
              {percent !== undefined ? `${percent}%` : formatBytes(download.receivedBytes)}
            </span>
          </div>
          <progress
            className="linear-progress"
            value={percent}
            max={100}
            aria-label={zh ? '当前下载进度' : 'Current download progress'}
          />
        </div>
      )}
      <details className="execution-log">
        <summary>
          {zh ? '查看执行日志' : 'View execution logs'} ({w.taskProgressEvents.length})
        </summary>
        <pre>
          {w.taskProgressEvents
            .map(
              (event) =>
                `${new Date(event.timestamp).toLocaleTimeString()} ${event.message}${event.output ? `\n${event.output}` : ''}`,
            )
            .join('\n') ||
            task.plugins.flatMap((plugin) => plugin.logs).join('\n') ||
            (zh ? '等待执行…' : 'Waiting to start…')}
        </pre>
      </details>
      {task.plugins
        .filter((plugin) => plugin.failureAnalysis)
        .map((plugin) => {
          const analysis = plugin.failureAnalysis!
          const guidance = {
            network: zh
              ? '检查网络连接后重试；已完成的下载会复用。'
              : 'Check your connection and retry. Completed downloads are reused.',
            permission: zh
              ? '检查目录权限或在系统授权提示中允许操作，再重试。'
              : 'Check directory permissions or allow the system authorization request, then retry.',
            conflict: zh
              ? '查看预检中的冲突路径和版本，调整安装设置后再执行。'
              : 'Review conflicting paths and versions in precheck, then adjust the installation settings.',
            dependency: zh
              ? '先补齐缺少的依赖；组合安装时先恢复前置工具。'
              : 'Install missing dependencies first; recover prerequisite tools before retrying.',
            unknown: zh
              ? '展开执行日志查看具体原因；可以导出日志协助排查。'
              : 'Inspect the execution logs for details, or export them for troubleshooting.',
          }
          const categories = {
            network: zh ? '网络问题' : 'Network',
            permission: zh ? '权限问题' : 'Permissions',
            conflict: zh ? '环境冲突' : 'Conflict',
            dependency: zh ? '依赖缺失' : 'Dependency',
            unknown: zh ? '执行异常' : 'Execution error',
          }
          return (
            <section className="failure-guidance" key={plugin.pluginId} role="alert">
              <h2>
                {toolName(plugin.pluginId)} · {categories[analysis.category]}
              </h2>
              <p>{analysis.message}</p>
              <p className="muted">{guidance[analysis.category]}</p>
              <div className="row">
                <button
                  type="button"
                  disabled={w.busy || running}
                  onClick={() => w.setCurrentView('workspace')}
                >
                  {zh ? '检查安装设置' : 'Review installation settings'}
                </button>
                <button
                  type="button"
                  disabled={w.busy || running}
                  onClick={() => void w.handleRetryPlugin(plugin.pluginId)}
                >
                  {zh ? '重试这个工具' : 'Retry this tool'}
                </button>
              </div>
            </section>
          )
        })}
      <div className="install-actions row">
        {running ? (
          <>
            <button
              type="button"
              disabled={w.busy || !downloading}
              title={
                zh
                  ? '下载阶段可以暂停；安装与配置步骤需等待完成。'
                  : 'Pause during downloads. Installation commands must finish.'
              }
              onClick={() => void w.handlePauseTask()}
            >
              {zh ? '暂停下载' : 'Pause download'}
            </button>
            <button
              type="button"
              disabled={w.busy}
              onClick={() => {
                if (
                  window.confirm(
                    zh
                      ? '取消本次安装？已完成的工具会保留。'
                      : 'Cancel installation? Completed tools will be kept.',
                  )
                )
                  void w.handleCancelTask()
              }}
            >
              {zh ? '取消任务' : 'Cancel task'}
            </button>
          </>
        ) : success ? (
          <button type="button" className="primary" onClick={() => w.setCurrentView('workbench')}>
            {zh ? '进入完成工作台' : 'Open workbench'}
            <Icon name="terminal" />
          </button>
        ) : (
          <button
            type="button"
            className="primary"
            disabled={w.busy}
            onClick={() => void w.handleStartTask()}
          >
            {task.status === 'paused'
              ? zh
                ? '继续下载与安装'
                : 'Resume download and installation'
              : zh
                ? '继续执行未完成的工具'
                : 'Resume unfinished tools'}
          </button>
        )}
        <button
          type="button"
          className="ghost"
          disabled={w.busy}
          onClick={() => void w.handleExportLogs('text')}
        >
          {zh ? '导出执行日志' : 'Export logs'}
        </button>
      </div>
      <details className="technical-details">
        <summary>
          {zh ? '查看任务明细与单项重试' : 'Task details and retry individual tools'}
        </summary>
        <div className="support-panel">
          <TaskPanel
            locale={w.locale}
            task={task}
            progressEvents={w.taskProgressEvents}
            busy={w.busy}
            canCreate={false}
            onCreateTask={w.handleCreateTask}
            onStartTask={w.handleStartTask}
            onCancelTask={w.handleCancelTask}
            onRetryPlugin={w.handleRetryPlugin}
            onApplyEnvChanges={w.handleApplyEnvChanges}
          />
        </div>
      </details>
    </main>
  )
}
