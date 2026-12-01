import { useCallback, useEffect, useState } from 'react'
import type { ManagedInstallation } from '../../main/core/contracts'
import type { Workspace } from '../useWorkspace'
import { toolName } from '../flow'
import { ActionDialog } from './ActionDialog'

export function EnvironmentManager({ workspace: w }: { workspace: Workspace }) {
  const [entries, setEntries] = useState<ManagedInstallation[]>([])
  const [pending, setPending] = useState(false)
  const [message, setMessage] = useState('')
  const [removing, setRemoving] = useState<ManagedInstallation>()
  const [activating, setActivating] = useState<ManagedInstallation>()
  const [upgrading, setUpgrading] = useState<ManagedInstallation>()
  const [removeData, setRemoveData] = useState(false)
  const [versions, setVersions] = useState<Record<string, string>>({})
  const zh = w.locale === 'zh-CN'
  const setError = w.setError
  const locked = pending || w.busy || w.task?.status === 'running'
  const refresh = useCallback(
    async () => setEntries((await window.envSetup.listInstallations?.()) ?? []),
    [],
  )
  useEffect(() => {
    void refresh().catch((cause) => setError(String(cause)))
  }, [refresh, setError])
  async function run(action: () => Promise<void>) {
    setPending(true)
    setMessage('')
    try {
      await action()
      await refresh()
    } catch (cause) {
      w.setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setPending(false)
    }
  }
  const labels = {
    healthy: zh ? '可用' : 'Available',
    unhealthy: zh ? '需要检查' : 'Needs attention',
    removed: zh ? '已卸载' : 'Removed',
    unknown: zh ? '待检测' : 'Not checked',
  }
  return (
    <main className="flow-main">
      <header className="page-heading between">
        <div>
          <h1>{zh ? '开发环境，随时掌握。' : 'Your environments, under control.'}</h1>
          <p className="subtitle">
            {zh
              ? '管理由开工吧记录的安装与版本。新安装会出现在这里。'
              : 'Manage installations recorded by EnvSetup. New installations appear here.'}
          </p>
        </div>
        <button type="button" disabled={locked} onClick={() => void run(refresh)}>
          {zh ? '刷新环境列表' : 'Refresh installations'}
        </button>
      </header>
      {!entries.length ? (
        <section className="empty-state">
          <h2>{zh ? '还没有真实安装记录' : 'No real installations recorded'}</h2>
          <p className="muted">
            {zh
              ? '计划模式不会生成已安装环境。完成真实安装后即可切换版本或卸载。'
              : 'Dry runs do not create installed environments. Complete a real installation to manage versions here.'}
          </p>
          <button type="button" className="primary" onClick={() => w.setCurrentView('workspace')}>
            {zh ? '配置环境' : 'Configure tools'}
          </button>
        </section>
      ) : (
        <div className="installation-library">
          {entries.map((entry) => {
            const key = `${entry.taskId}:${entry.pluginId}`
            const prefix = entry.pluginId.replace(/-env$/, '')
            const available = w.fieldOptions[`${prefix}.${prefix}Version`] ?? []
            const version = versions[key] ?? available[0] ?? entry.version
            const removed = entry.health?.status === 'removed'
            const db = ['mysql-env', 'redis-env'].includes(entry.pluginId)
            return (
              <article className="managed-installation" key={key}>
                <header className="between">
                  <div>
                    <h2>
                      {toolName(entry.pluginId)}{' '}
                      <span className="managed-version">{entry.version}</span>
                    </h2>
                    <p className="small muted">
                      {entry.manager} / {labels[entry.health?.status ?? 'unknown']}
                      {entry.active && !removed ? (zh ? ' / 默认版本' : ' / Default') : ''}
                    </p>
                  </div>
                  <button
                    type="button"
                    disabled={locked || removed}
                    onClick={() =>
                      void run(async () => {
                        const next = await window.envSetup.refreshTaskEnvironment(entry.taskId)
                        w.acceptTask(next)
                        setMessage(zh ? '已按本机环境重新检测' : 'Environment checked')
                      })
                    }
                  >
                    {zh ? '检测' : 'Check'}
                  </button>
                </header>
                <ul className="installation-paths">
                  {entry.paths.map((path) => (
                    <li key={path}>
                      <code>{path}</code>
                    </li>
                  ))}
                </ul>
                {entry.health?.status === 'unhealthy' && (
                  <p className="field-error">{entry.health.checks.join('\n')}</p>
                )}
                {!removed && (
                  <div className="between version-actions">
                    <div className="row">
                      <label>
                        {zh ? '安装其他版本' : 'Install another version'}
                        <select
                          aria-label={`${toolName(entry.pluginId)} ${zh ? '目标版本' : 'target version'}`}
                          value={version}
                          disabled={locked}
                          onChange={(event) =>
                            setVersions((current) => ({ ...current, [key]: event.target.value }))
                          }
                        >
                          {[...new Set([entry.version, ...available])].map((value) => (
                            <option key={value}>{value}</option>
                          ))}
                        </select>
                      </label>
                      <button
                        type="button"
                        disabled={locked}
                        onClick={() => w.handleConfigureVersion(entry, version)}
                      >
                        {zh ? '配置安装或升级' : 'Configure installation or upgrade'}
                      </button>
                    </div>
                    <div className="row">
                      {['package', 'homebrew', 'scoop'].includes(entry.manager) && (
                        <button type="button" disabled={locked} onClick={() => setUpgrading(entry)}>
                          {zh ? '更新管理器包' : 'Update managed package'}
                        </button>
                      )}
                      {entry.canActivate && (
                        <button
                          type="button"
                          disabled={locked || entry.active || entry.health?.status === 'unhealthy'}
                          onClick={() => setActivating(entry)}
                        >
                          {zh ? '设为默认版本' : 'Set as default'}
                        </button>
                      )}
                      <button
                        type="button"
                        className="danger-ghost"
                        disabled={locked}
                        onClick={() => {
                          setRemoveData(false)
                          setRemoving(entry)
                        }}
                      >
                        {zh ? '卸载' : 'Uninstall'}
                      </button>
                    </div>
                  </div>
                )}
                {db && !removed && (
                  <p className="small muted">
                    {zh
                      ? '数据库版本变更请先备份数据；服务停启与连接信息位于完成工作台。'
                      : 'Back up data before changing database versions. Service controls are in the workbench.'}
                  </p>
                )}
              </article>
            )
          })}
        </div>
      )}
      {message && (
        <p role="status" className="inline-status">
          {message}
        </p>
      )}
      {upgrading && (
        <ActionDialog
          title={
            zh
              ? `更新 ${toolName(upgrading.pluginId)}？`
              : `Update ${toolName(upgrading.pluginId)}?`
          }
          pending={pending}
          cancelLabel={zh ? '取消' : 'Cancel'}
          confirmLabel={zh ? '保存快照并更新' : 'Save snapshot and update'}
          onClose={() => setUpgrading(undefined)}
          onConfirm={() =>
            void run(async () => {
              const result = await window.envSetup.upgradeInstallation(upgrading)
              setMessage(result.message)
              setUpgrading(undefined)
            })
          }
        >
          <p>
            {zh
              ? '使用 Homebrew 或 Scoop 更新当前包；数据库服务会在更新期间停止。更新后会重新验证。'
              : 'Update the current package with Homebrew or Scoop. Database services are stopped during the update, then verified again.'}
          </p>
        </ActionDialog>
      )}
      {activating && (
        <ActionDialog
          title={
            zh
              ? `将 ${toolName(activating.pluginId)} ${activating.version} 设为默认？`
              : `Use ${toolName(activating.pluginId)} ${activating.version} by default?`
          }
          pending={pending}
          cancelLabel={zh ? '取消' : 'Cancel'}
          confirmLabel={zh ? '切换默认版本' : 'Switch default'}
          onClose={() => setActivating(undefined)}
          onConfirm={() =>
            void run(async () => {
              const result = await window.envSetup.activateInstallation(activating)
              setMessage(result.message)
              setActivating(undefined)
            })
          }
        >
          <p>
            {zh
              ? '切换前会保存环境快照，完成后新开终端使用。'
              : 'A snapshot is saved first. Open a new terminal after switching.'}
          </p>
        </ActionDialog>
      )}
      {removing && (
        <ActionDialog
          title={
            zh
              ? `卸载 ${toolName(removing.pluginId)} ${removing.version}？`
              : `Uninstall ${toolName(removing.pluginId)} ${removing.version}?`
          }
          pending={pending}
          cancelLabel={zh ? '保留' : 'Keep'}
          confirmLabel={zh ? '确认卸载' : 'Confirm uninstall'}
          onClose={() => setRemoving(undefined)}
          onConfirm={() =>
            void run(async () => {
              const result = await window.envSetup.uninstallInstallation({
                taskId: removing.taskId,
                pluginId: removing.pluginId,
                removeData,
              })
              setMessage(result.message)
              setRemoving(undefined)
            })
          }
        >
          <p>
            {zh
              ? '卸载前保存快照，仅操作所选安装。'
              : 'A snapshot is saved before removing the selected installation.'}
          </p>
          <ul className="installation-paths">
            {removing.paths.map((path) => (
              <li key={path}>
                <code>{path}</code>
              </li>
            ))}
          </ul>
          {['mysql-env', 'redis-env'].includes(removing.pluginId) && (
            <label className="row">
              <input
                type="checkbox"
                checked={removeData}
                onChange={(event) => setRemoveData(event.target.checked)}
                disabled={pending}
              />
              {zh
                ? '同时删除数据库数据目录（默认保留）'
                : 'Also remove the database data directory (kept by default)'}
            </label>
          )}
        </ActionDialog>
      )}
    </main>
  )
}
