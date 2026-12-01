import { useWorkspace, type AppView } from './useWorkspace'
import { getLocaleButtonLabel, getTaskStatusLabel } from './copy'
import { BundleSetup } from './components/BundleSetup'
import { InstallationPanel } from './components/InstallationPanel'
import { WorkbenchPanel } from './components/WorkbenchPanel'
import { BeginnerGuidePanel } from './components/BeginnerGuidePanel'
import { SnapshotPanel } from './components/SnapshotPanel'
import { RollbackDialog } from './components/RollbackDialog'
import { Icon } from './components/Icon'
import { EnvironmentManager } from './components/EnvironmentManager'

export default function App() {
  const w = useWorkspace(),
    zh = w.locale === 'zh-CN'
  const navigation: Array<{ id: AppView; label: string }> = [
    { id: 'workspace', label: zh ? '组合安装' : 'Bundle setup' },
    { id: 'install', label: zh ? '安装过程' : 'Installation' },
    { id: 'workbench', label: zh ? '完成工作台' : 'Workbench' },
    { id: 'environments', label: zh ? '环境管理' : 'Environments' },
    { id: 'snapshots', label: zh ? '快照与回滚' : 'Snapshots' },
    { id: 'guide', label: zh ? '新手指南' : 'Guide' },
  ]
  return (
    <div className="app-shell">
      <header className="app-topbar">
        <div className="app-brand">
          <span className="app-logo" aria-hidden="true">
            &gt;_
          </span>
          <strong>{zh ? '开工吧' : 'EnvSetup'}</strong>
        </div>
        <nav aria-label={zh ? '主导航' : 'Main navigation'}>
          {navigation.map((item) => (
            <button
              type="button"
              key={item.id}
              aria-current={w.currentView === item.id ? 'page' : undefined}
              onClick={() => w.setCurrentView(item.id)}
            >
              {item.label}
              {item.id === 'install' && w.task?.status === 'running' && (
                <span className="running-dot" />
              )}
            </button>
          ))}
        </nav>
        <div className="app-options">
          <span className="device-label">
            <Icon name="monitor" />
            {w.bootstrapInfo?.platform ?? '…'} / {w.bootstrapInfo?.arch ?? '…'}
          </span>
          <button
            type="button"
            className="ghost locale-button"
            onClick={() => w.setLocale(zh ? 'en' : 'zh-CN')}
          >
            {getLocaleButtonLabel(zh ? 'en' : 'zh-CN')}
          </button>
        </div>
      </header>
      {w.bootstrapInfo?.executionMode === 'dry_run' && (
        <div className="mode-notice">
          {zh
            ? '计划模式：仅生成安装与验证计划，不更改本机环境。'
            : 'Dry run: prepare installation and verification plans without modifying this computer.'}
        </div>
      )}
      {w.error && (
        <div role="alert" className="app-message error-message">
          <span>{w.error}</span>
          <button type="button" className="ghost" onClick={() => w.setError(undefined)}>
            {zh ? '关闭' : 'Dismiss'}
          </button>
        </div>
      )}
      {(w.exportMessage || w.importMessage || w.taskMessage) && (
        <div role="status" className="app-message">
          {w.exportMessage ?? w.importMessage ?? w.taskMessage}
        </div>
      )}
      {w.cleanupBackup && (
        <div className="app-message between">
          <span>{w.cleanupBackup.message}</span>
          <button type="button" disabled={w.busy} onClick={() => void w.handleRollbackCleanup()}>
            {zh ? '一键回滚清理' : 'Undo cleanup'}
          </button>
        </div>
      )}
      {w.loading ? (
        <main className="flow-main empty-state">
          <Icon name="layers" />
          <h1>{zh ? '正在准备开发工具…' : 'Loading development tools…'}</h1>
        </main>
      ) : w.currentView === 'workspace' ? (
        <BundleSetup workspace={w} />
      ) : w.currentView === 'install' ? (
        <InstallationPanel workspace={w} />
      ) : w.currentView === 'workbench' ? (
        <WorkbenchPanel workspace={w} />
      ) : w.currentView === 'environments' ? (
        <EnvironmentManager workspace={w} />
      ) : w.currentView === 'guide' ? (
        <main className="flow-main guide-view support-panel">
          <BeginnerGuidePanel locale={w.locale} />
        </main>
      ) : (
        <main className="flow-main support-panel">
          <SnapshotPanel
            locale={w.locale}
            snapshots={w.snapshots}
            busy={w.busy || w.task?.status === 'running'}
            onCreateSnapshot={w.handleCreateSnapshot}
            onDeleteSnapshot={w.handleDeleteSnapshot}
            onRollbackSnapshot={w.handleOpenSnapshotRollback}
          />
        </main>
      )}
      <footer className="app-footer">
        <span className="footer-dot" />
        <span aria-live="polite">
          {w.task
            ? w.task.plugins.some(
                (plugin) =>
                  plugin.health?.status === 'unhealthy' || plugin.health?.status === 'unknown',
              )
              ? zh
                ? '环境需要检查'
                : 'Environment needs attention'
              : getTaskStatusLabel(w.locale, w.task.status)
            : zh
              ? '选好工具，准备开工'
              : 'Choose your tools and get ready'}
        </span>
        <span>
          {w.bootstrapInfo?.executionMode === 'real_run'
            ? zh
              ? '真实安装'
              : 'Real installation'
            : w.bootstrapInfo?.executionMode === 'dry_run'
              ? zh
                ? '计划模式'
                : 'Dry run'
              : ''}
        </span>
      </footer>
      {w.rollbackDialogOpen && (
        <RollbackDialog
          locale={w.locale}
          suggestions={w.rollbackSuggestions}
          failureAnalysis={
            w.task?.plugins.find((plugin) => plugin.failureAnalysis)?.failureAnalysis
          }
          busy={w.busy}
          result={w.rollbackResult}
          onExecute={w.handleExecuteRollback}
          onClose={() => {
            w.setRollbackDialogOpen(false)
            w.setRollbackResult(undefined)
            w.setRollbackSuggestions([])
          }}
        />
      )}
    </div>
  )
}
