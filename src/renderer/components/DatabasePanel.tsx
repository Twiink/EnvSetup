/**
 * 渲染 MySQL / Redis 的单个数据库服务控制面板。
 *
 * 组件本身不直接启动进程或修改数据目录，而是通过 preload 暴露的 IPC：
 * - 在工具、数据目录或刷新信号变化时重新读取 `DatabaseStatus`；
 * - 把启动/停止/重启/登录自启操作交给主进程执行；
 * - 以主进程返回的状态覆盖本地缓存，避免界面与真实服务状态分叉。
 *
 * 异步查询带有“已取消”标记：快速切换 MySQL/Redis 或修改数据目录时，较慢的
 * 旧请求即使晚到也不会写回状态。所有操作按钮同时受 `busy`、本地 `pending`
 * 和当前服务状态约束，防止重复点击或执行不适用的动作。
 */
import { useEffect, useId, useState } from 'react'
import type { AppLocale, EnvSetupApi } from '../../main/core/contracts'
import type { DatabaseStatus, DatabaseTool } from '../../main/core/databaseService'

/** 从 preload API 推导出的合法控制动作，避免在组件里重复维护动作名称。 */
type Action = Parameters<EnvSetupApi['controlDatabase']>[0]['action']

/**
 * 数据库服务面板。
 *
 * `dataDir` 是面板绑定到的具体实例；同一工具可能有多个数据目录，因此状态查询
 * 必须同时校验 `tool + dataDir`，不能只按工具名复用上一次结果。
 */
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
  // 用 hook 生成稳定 ID，保证标题与 section 的 aria-labelledby 始终配对。
  const headingId = useId()
  const zh = locale === 'zh-CN'

  // 读取状态属于可被后续请求取代的异步操作，卸载或依赖变化时通过 cancelled 丢弃旧响应。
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

  // 主进程返回的状态可能来自上一次查询；接口和目录同时匹配时才允许驱动按钮。
  const current = status?.dataDir === dataDir && status.tool === tool ? status : undefined

  // 每个控制动作都直接采用主进程返回值，不尝试在前端猜测进程是否成功启动/停止。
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

  // 面板内文案很少且只区分中英文，直接在此维护，避免为数据库状态再扩散一套全局文案键。
  const labels = zh
    ? { not_installed: '尚未安装', running: '运行中', stopped: '已停止', unavailable: '连接异常' }
    : {
        not_installed: 'Not installed',
        running: 'Running',
        stopped: 'Stopped',
        unavailable: 'Connection unavailable',
      }

  // 未拿到当前实例状态时不允许控制，避免把 A 目录的“运行中”误用于 B 目录。
  const disabled = busy || pending || !current || current.state === 'not_installed'
  const copyConnection = async () => {
    if (!current?.connectionCommand) return
    try {
      await window.envSetup.copyText(current.connectionCommand)
    } catch (cause) {
      setError(String(cause))
    }
  }
  return (
    <section aria-labelledby={headingId} className="database-panel service-panel">
      <div className="service-main">
        <span className="tool-mark" data-tool={`${tool}-env`}>
          {tool === 'mysql' ? 'My' : 'Re'}
        </span>
        <div className="service-title">
          <h2 id={headingId}>
            {tool === 'mysql' ? 'MySQL' : 'Redis'} {zh ? '服务管理' : 'service'}
          </h2>
          <p className="muted small">{current?.port ? `127.0.0.1:${current.port}` : dataDir}</p>
        </div>
        <p role="status" className="service-state">
          {current ? labels[current.state] : zh ? '正在读取服务状态' : 'Reading service status'}
        </p>
        <div className="row">
          <button
            type="button"
            disabled={disabled || !current?.connectionCommand}
            onClick={() => void copyConnection()}
          >
            {zh ? '复制连接命令' : 'Copy connection command'}
          </button>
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
        </div>
      </div>
      <div className="service-extra">
        <button
          type="button"
          className="ghost"
          disabled={busy || pending}
          onClick={() => setRefresh((value) => value + 1)}
        >
          {zh ? '刷新状态' : 'Refresh status'}
        </button>
        <button
          type="button"
          className="ghost"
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
        <span>
          {zh ? '登录后自动启动：' : 'Start at login: '}
          {current?.autoStart ? (zh ? '已开启' : 'Enabled') : zh ? '已关闭' : 'Disabled'}
        </span>
      </div>
      <details>
        <summary>{zh ? '连接与数据目录' : 'Connection and data directory'}</summary>
        <p className="small">
          {zh ? '数据目录：' : 'Data directory: '}
          {dataDir}
        </p>
        {current?.connectionCommand && <code>{current.connectionCommand}</code>}
      </details>
      {current?.detail && <p className="small muted">{current.detail}</p>}
      {error && (
        <p className="field-error" role="alert">
          {error}
        </p>
      )}
    </section>
  )
}
