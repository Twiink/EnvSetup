import { useEffect, useId, useState } from 'react'
import type { AppLocale, EnvSetupApi } from '../../main/core/contracts'
import type { DatabaseStatus, DatabaseTool } from '../../main/core/databaseService'

type Action = Parameters<EnvSetupApi['controlDatabase']>[0]['action']
export function DatabasePanel({
  tool,
  dataDir,
  locale,
  busy,
  refreshKey,
}: {
  tool: DatabaseTool
  dataDir: string
  locale: AppLocale
  busy: boolean
  refreshKey?: string
}) {
  const [status, setStatus] = useState<DatabaseStatus>()
  const [error, setError] = useState('')
  const [pending, setPending] = useState(false)
  const [refresh, setRefresh] = useState(0)
  const headingId = useId()
  const zh = locale === 'zh-CN'
  useEffect(() => {
    let cancelled = false
    window.envSetup
      .getDatabaseStatus({ tool, dataDir })
      .then((value) => {
        if (!cancelled) {
          setStatus(value)
          setError('')
        }
      })
      .catch((cause: unknown) => {
        if (!cancelled) setError(String(cause))
      })
    return () => {
      cancelled = true
    }
  }, [tool, dataDir, refresh, refreshKey])
  const current = status?.dataDir === dataDir && status.tool === tool ? status : undefined
  const run = async (action: Action) => {
    setPending(true)
    setError('')
    try {
      setStatus(await window.envSetup.controlDatabase({ tool, dataDir, action }))
    } catch (cause) {
      setError(String(cause))
    } finally {
      setPending(false)
    }
  }
  const labels = zh
    ? { not_installed: '尚未安装', running: '运行中', stopped: '已停止', unavailable: '连接异常' }
    : {
        not_installed: 'Not installed',
        running: 'Running',
        stopped: 'Stopped',
        unavailable: 'Connection unavailable',
      }
  const disabled = busy || pending || !current || current.state === 'not_installed'
  return (
    <section
      aria-labelledby={headingId}
      className="database-panel"
      style={{
        padding: '2rem',
        borderRadius: 16,
        background: '#FFFFFF',
        border: '1px solid #EFEAE4',
      }}
    >
      <h2 id={headingId}>
        {tool === 'mysql' ? 'MySQL' : 'Redis'} {zh ? '服务管理' : 'service'}
      </h2>
      <p role="status">
        {current ? labels[current.state] : zh ? '正在读取服务状态' : 'Reading service status'}
        {current?.port ? ` · 127.0.0.1:${current.port}` : ''}
      </p>
      <p style={{ overflowWrap: 'anywhere' }}>
        {zh ? '数据目录：' : 'Data directory: '}
        {dataDir}
      </p>
      <div style={{ display: 'flex', gap: '0.75rem', flexWrap: 'wrap' }}>
        <button
          type="button"
          disabled={disabled || current?.state === 'running'}
          onClick={() => void run('start')}
        >
          {zh ? '启动' : 'Start'}
        </button>
        <button
          type="button"
          disabled={disabled || current?.state !== 'running'}
          onClick={() => void run('stop')}
        >
          {zh ? '停止' : 'Stop'}
        </button>
        <button
          type="button"
          disabled={disabled || current?.state !== 'running'}
          onClick={() => void run('restart')}
        >
          {zh ? '重启' : 'Restart'}
        </button>
        <button
          type="button"
          disabled={busy || pending}
          onClick={() => setRefresh((value) => value + 1)}
        >
          {zh ? '刷新状态' : 'Refresh status'}
        </button>
        <button
          type="button"
          disabled={disabled}
          onClick={() => void run(current?.autoStart ? 'disable_autostart' : 'enable_autostart')}
        >
          {current?.autoStart
            ? zh
              ? '关闭登录后自动启动'
              : 'Disable login startup'
            : zh
              ? '开启登录后自动启动'
              : 'Enable login startup'}
        </button>
      </div>
      <p>
        {zh ? '登录后自动启动：' : 'Start at login: '}
        {current?.autoStart ? (zh ? '已开启' : 'Enabled') : zh ? '已关闭' : 'Disabled'}
      </p>
      {current?.connectionCommand && (
        <p style={{ overflowWrap: 'anywhere' }}>
          {zh ? '连接命令：' : 'Connect: '}
          <code>{current.connectionCommand}</code>
        </p>
      )}
      {current?.detail && <p>{current.detail}</p>}
      {error && <p role="alert">{error}</p>}
    </section>
  )
}
