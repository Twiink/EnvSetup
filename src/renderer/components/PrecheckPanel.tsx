/**
 * 展示预检结果、网络可达性、已发现环境和增强预检影响摘要。
 *
 * 预检是任务执行前的只读检查：主进程负责探测平台、路径、冲突和下载站点，
 * 组件只做本地化展示。普通预检（`PrecheckResult`）与增强预检
 * （`EnhancedPrecheckResult`）彼此独立，后者可能尚未生成，因此所有区块都按
 * 可选数据处理。
 *
 * “一键清理”只把 `cleanupSupported` 的检测项交给父级；实际删除、dry-run 和
 * 快照创建都在主进程完成。组件不会直接删除路径，也不会把“仅展示”的检测项
 * 伪装成可清理项。
 */

import type {
  DetectedEnvironment,
  EnhancedPrecheckResult,
  PrecheckResult,
} from '../../main/core/contracts'
import type { AppLocale } from '../../shared/locale'
import {
  getDetectedEnvironmentKindLabel,
  getDetectedEnvironmentSourceLabel,
  getNetworkCheckToolLabel,
  getPrecheckItemMessage,
  getPrecheckLevelLabel,
  getUiText,
} from '../copy'

/** 预检面板的数据、禁用状态与操作回调。 */
type PrecheckPanelProps = {
  /** 界面语言，用于固定文案和错误码翻译。 */
  locale: AppLocale
  /** 普通预检结果；未运行时为空。 */
  precheck?: PrecheckResult
  /** 增强预检结果；为空时不渲染冲突和影响摘要。 */
  enhancedPrecheck?: EnhancedPrecheckResult
  /** 预检按钮是否因其他前置条件被禁用。 */
  disabled?: boolean
  /** 清理等异步操作进行中，防止重复提交。 */
  busy?: boolean
  /** 请求重新运行预检。 */
  onRun: () => void
  /** 请求清理可安全处理的环境；只应包含 cleanupSupported 的项。 */
  onCleanup: (detections: DetectedEnvironment[]) => void
}

/** 以 1024 进制把字节数压缩为 B/KB/MB，供增强预检的磁盘占用卡片使用。 */
function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

/** 将毫秒格式化为短的可读时长；超过 1 秒后保留一位小数。 */
function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms}ms`
  return `${(ms / 1000).toFixed(1)}s`
}

/**
 * 预检面板。
 *
 * 普通预检按“总体级别 → 条目 → 网络 → 环境发现”的顺序展示，增强预检随后
 * 追加冲突与影响摘要。这样的顺序先回答“能不能继续”，再补充细节和风险。
 */
export function PrecheckPanel({
  locale,
  precheck,
  enhancedPrecheck,
  disabled,
  busy,
  onRun,
  onCleanup,
}: PrecheckPanelProps) {
  // 只有主进程明确标记 cleanupSupported 的检测项才允许进入清理流程。
  const cleanupDetections =
    precheck?.detections.filter((detection) => detection.cleanupSupported) ?? []
  // 网络检查是可选结果；旧版本或未执行网络探测时按空数组处理。
  const networkChecks = precheck?.networkChecks ?? []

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
      {/* 预检按钮不受 busy 控制而只看父级 disabled，避免清理过程中误重跑预检。 */}
      <header
        style={{
          display: 'flex',
          justifyContent: 'space-between',
          gap: '1rem',
          alignItems: 'center',
          marginBottom: '1.5rem',
        }}
      >
        <div style={{ display: 'grid', gap: '0.4rem' }}>
          <h2 style={{ margin: 0, fontSize: '1.4rem', color: '#2A2421', fontWeight: 500 }}>
            {getUiText(locale, 'precheckTitle')}
          </h2>
          <p style={{ margin: 0, color: '#7D746D', lineHeight: 1.6 }}>
            {getUiText(locale, 'precheckDescription')}
          </p>
        </div>
        <button
          type="button"
          disabled={disabled}
          onClick={onRun}
          style={{
            borderRadius: '6px',
            border: 'none',
            padding: '0.6rem 1.25rem',
            background: disabled ? '#F5F0EA' : '#2A2421',
            color: disabled ? '#A49C95' : '#FFFFFF',
            cursor: disabled ? 'not-allowed' : 'pointer',
            fontWeight: 500,
            fontSize: '0.95rem',
            transition: 'background 0.2s',
          }}
        >
          {getUiText(locale, 'runPrecheck')}
        </button>
      </header>

      <div style={{ display: 'grid', gap: '1rem' }}>
        {precheck ? (
          <>
            {/* 总体级别使用 pass/warn/block 三色；颜色只是辅助，文本标签才是语义来源。 */}
            <div
              data-testid="precheck-level-badge"
              style={{
                display: 'inline-flex',
                width: 'fit-content',
                borderRadius: '6px',
                padding: '0.35rem 0.75rem',
                background:
                  precheck.level === 'pass'
                    ? '#EDF5EC'
                    : precheck.level === 'warn'
                      ? '#FFF5EA'
                      : '#FFF0F0',
                color:
                  precheck.level === 'pass'
                    ? '#4B7340'
                    : precheck.level === 'warn'
                      ? '#C27628'
                      : '#C65D5D',
                textTransform: 'uppercase',
                letterSpacing: '0.05em',
                fontSize: '0.8rem',
                fontWeight: 600,
                border: `1px solid ${precheck.level === 'pass' ? '#D5E8D1' : precheck.level === 'warn' ? '#F7DDBE' : '#F5D5D5'}`,
              }}
            >
              {getPrecheckLevelLabel(locale, precheck.level)}
            </div>
            {/* 没有条目通常代表全部通过；错误码优先翻译，未知错误回退主进程消息。 */}
            <ul
              style={{
                margin: 0,
                paddingLeft: '1.25rem',
                color: '#4A403A',
                lineHeight: 1.7,
                fontSize: '0.95rem',
              }}
            >
              {precheck.items.length > 0 ? (
                precheck.items.map((item) => (
                  <li key={`${item.code}-${item.message}`}>
                    {getPrecheckItemMessage(locale, item.code, item.message)}
                  </li>
                ))
              ) : (
                <li>{getUiText(locale, 'precheckAllPassed')}</li>
              )}
            </ul>
            {/* 网络区块只在实际执行过检查时出现，按目标逐项展示耗时、状态码和错误。 */}
            {networkChecks.length > 0 ? (
              <div style={{ display: 'grid', gap: '1rem', marginTop: '0.5rem' }}>
                <div style={{ display: 'grid', gap: '0.35rem' }}>
                  <strong style={{ color: '#2A2421', fontWeight: 600 }}>
                    {getUiText(locale, 'networkCheckTitle')}
                  </strong>
                  <p style={{ margin: 0, color: '#7D746D', fontSize: '0.9rem', lineHeight: 1.6 }}>
                    {getUiText(locale, 'networkCheckDescription')}
                  </p>
                </div>
                <div
                  style={{
                    display: 'grid',
                    gap: '1rem',
                    gridTemplateColumns: 'repeat(auto-fit, minmax(320px, 1fr))',
                    alignItems: 'start',
                  }}
                >
                  {networkChecks.map((check) => (
                    <article
                      key={check.id}
                      style={{
                        borderRadius: '8px',
                        border: '1px solid #EFEAE4',
                        background: check.reachable ? '#F7FBF6' : '#FFF7F7',
                        padding: '1rem 1.25rem',
                        display: 'grid',
                        gap: '0.75rem',
                      }}
                    >
                      <div
                        style={{
                          display: 'flex',
                          justifyContent: 'space-between',
                          alignItems: 'center',
                          gap: '0.75rem',
                          flexWrap: 'wrap',
                        }}
                      >
                        <div style={{ display: 'grid', gap: '0.2rem' }}>
                          <strong style={{ color: '#3D3531' }}>{check.host}</strong>
                          <span style={{ color: '#7D746D', fontSize: '0.9rem' }}>
                            {getNetworkCheckToolLabel(locale, check.tool)}
                          </span>
                        </div>
                        <span
                          style={{
                            borderRadius: '999px',
                            padding: '0.25rem 0.65rem',
                            fontSize: '0.8rem',
                            fontWeight: 600,
                            background: check.reachable ? '#EDF5EC' : '#FFF0F0',
                            color: check.reachable ? '#4B7340' : '#C65D5D',
                            border: `1px solid ${check.reachable ? '#D5E8D1' : '#F5D5D5'}`,
                          }}
                        >
                          {getUiText(
                            locale,
                            check.reachable ? 'networkCheckReachable' : 'networkCheckUnreachable',
                          )}
                        </span>
                      </div>
                      <code
                        style={{
                          padding: '0.75rem 1rem',
                          borderRadius: '6px',
                          background: '#2A2421',
                          color: '#F4EFEA',
                          overflowX: 'auto',
                          fontSize: '0.85rem',
                          fontFamily: 'Menlo, Monaco, Consolas, monospace',
                        }}
                      >
                        {check.url}
                      </code>
                      <div style={{ display: 'grid', gap: '0.35rem', color: '#5B514B' }}>
                        <span style={{ fontSize: '0.9rem' }}>
                          {getUiText(locale, 'networkCheckLatency')}:{' '}
                          {formatDuration(check.durationMs)}
                        </span>
                        {typeof check.statusCode === 'number' ? (
                          <span style={{ fontSize: '0.9rem' }}>
                            {getUiText(locale, 'networkCheckStatus')}: {check.statusCode}
                          </span>
                        ) : null}
                        {check.error ? (
                          <span style={{ fontSize: '0.9rem', color: '#A54646' }}>
                            {getUiText(locale, 'networkCheckError')}: {check.error}
                          </span>
                        ) : null}
                      </div>
                    </article>
                  ))}
                </div>
              </div>
            ) : null}
            {/* 环境发现区块展示路径和来源；只有存在可清理项时才提供清理按钮。 */}
            {precheck.detections.length > 0 ? (
              <div style={{ display: 'grid', gap: '1rem', marginTop: '0.5rem' }}>
                <div
                  style={{
                    display: 'flex',
                    justifyContent: 'space-between',
                    alignItems: 'center',
                    gap: '0.8rem',
                    flexWrap: 'wrap',
                  }}
                >
                  <strong style={{ color: '#2A2421', fontWeight: 600 }}>
                    {getUiText(locale, 'detectedEnvironmentTitle')}
                  </strong>
                  {cleanupDetections.length > 0 ? (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => onCleanup(cleanupDetections)}
                      style={{
                        borderRadius: '6px',
                        border: '1px solid #D47A6A',
                        padding: '0.4rem 0.85rem',
                        background: busy ? '#F5F0EA' : '#FFF0EE',
                        color: busy ? '#A49C95' : '#D47A6A',
                        cursor: busy ? 'not-allowed' : 'pointer',
                        fontSize: '0.85rem',
                        fontWeight: 500,
                        transition: 'all 0.2s',
                      }}
                    >
                      {getUiText(locale, 'cleanupEnvironment')}
                    </button>
                  ) : (
                    <span style={{ fontSize: '0.85rem', color: '#A49C95' }}>
                      {getUiText(locale, 'cleanupUnavailable')}
                    </span>
                  )}
                </div>
                <div
                  style={{
                    display: 'grid',
                    gap: '1rem',
                    gridTemplateColumns: 'repeat(auto-fit, minmax(320px, 1fr))',
                    alignItems: 'start',
                  }}
                >
                  {precheck.detections.map((detection) => (
                    <article
                      key={detection.id}
                      style={{
                        borderRadius: '8px',
                        border: '1px solid #EFEAE4',
                        background: '#FDFBF7',
                        padding: '1rem 1.25rem',
                        display: 'grid',
                        gap: '0.75rem',
                      }}
                    >
                      <div
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                        }}
                      >
                        <strong style={{ color: '#3D3531' }}>
                          {getDetectedEnvironmentKindLabel(locale, detection)}
                        </strong>
                      </div>
                      <code
                        style={{
                          padding: '0.75rem 1rem',
                          borderRadius: '6px',
                          background: '#2A2421',
                          color: '#F4EFEA',
                          overflowX: 'auto',
                          fontSize: '0.85rem',
                          fontFamily: 'Menlo, Monaco, Consolas, monospace',
                        }}
                      >
                        {detection.path}
                      </code>
                      <p style={{ margin: 0, color: '#7D746D', fontSize: '0.9rem' }}>
                        {getDetectedEnvironmentSourceLabel(locale, detection)}
                      </p>
                    </article>
                  ))}
                </div>
              </div>
            ) : null}
          </>
        ) : (
          /* 未运行预检时保持明确空状态，避免把“未检查”误解为“检查通过”。 */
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
            {getUiText(locale, 'precheckEmpty')}
          </p>
        )}
      </div>

      {/* 增强预检是可选的二次分析，包含冲突和安装影响，不改变普通预检的级别。 */}
      {enhancedPrecheck && (
        <div style={{ marginTop: '1.5rem', display: 'grid', gap: '1rem' }}>
          {/* 冲突使用红色警示；列表顺序沿用主进程探测顺序，方便定位具体路径/变量。 */}
          {enhancedPrecheck.conflicts.length > 0 && (
            <div
              style={{
                padding: '1rem 1.25rem',
                borderRadius: '8px',
                background: '#FFF0F0',
                border: '1px solid #F5D5D5',
              }}
            >
              <strong style={{ color: '#C65D5D', fontSize: '0.95rem' }}>
                {enhancedPrecheck.conflicts.length}{' '}
                {locale === 'zh-CN' ? '项变更需要确认' : 'change(s) to review'}
              </strong>
              <ul
                style={{
                  margin: '0.5rem 0 0',
                  paddingLeft: '1.25rem',
                  display: 'grid',
                  gap: '0.4rem',
                }}
              >
                {enhancedPrecheck.conflicts.map((conflict, i) => (
                  <li key={i} style={{ fontSize: '0.9rem', color: '#A54646' }}>
                    <strong style={{ fontWeight: 600 }}>{conflict.type}</strong>: {conflict.detail}
                  </li>
                ))}
              </ul>
            </div>
          )}

          <h3>{locale === 'zh-CN' ? '安装影响预览' : 'Installation impact preview'}</h3>
          <p className="small muted">
            {locale === 'zh-CN'
              ? '路径与环境配置来自安装计划；空间与耗时为基础估算，实际值会随工具、缓存和网络变化。'
              : 'Paths and settings come from the installation plan. Space and duration are estimates and depend on tools, caches and network conditions.'}
          </p>
          <details className="impact-details">
            <summary>
              {locale === 'zh-CN' ? '查看路径与环境配置' : 'View paths and environment settings'}
            </summary>
            <ul>
              {enhancedPrecheck.plan.fileOperations.map((operation, index) => (
                <li key={`${operation.path}:${index}`}>
                  <code>{operation.path}</code> / {operation.type}
                </li>
              ))}
            </ul>
            <ul>
              {enhancedPrecheck.plan.envChanges.map((change, index) => (
                <li key={`${change.key}:${index}`}>
                  <code>{change.key}</code> / {change.action}
                  <pre>{change.value}</pre>
                </li>
              ))}
            </ul>
          </details>
          {/* 影响摘要只做数量级预览，不替代执行前的最终确认。 */}
          <div
            style={{
              padding: '1rem 1.25rem',
              borderRadius: '8px',
              background: '#FDFBF7',
              border: '1px solid #EFEAE4',
              display: 'grid',
              gridTemplateColumns: 'repeat(auto-fill, minmax(140px, 1fr))',
              gap: '1rem',
            }}
          >
            <div style={{ display: 'grid', gap: '0.2rem' }}>
              <span
                style={{
                  fontSize: '0.8rem',
                  color: '#7D746D',
                  textTransform: 'uppercase',
                  letterSpacing: '0.05em',
                }}
              >
                {locale === 'zh-CN' ? '计划新增路径' : 'Files created'}
              </span>
              <strong style={{ fontSize: '1.1rem', color: '#2A2421' }}>
                {enhancedPrecheck.impact.filesCreated}
              </strong>
            </div>
            <div style={{ display: 'grid', gap: '0.2rem' }}>
              <span
                style={{
                  fontSize: '0.8rem',
                  color: '#7D746D',
                  textTransform: 'uppercase',
                  letterSpacing: '0.05em',
                }}
              >
                {locale === 'zh-CN' ? '计划修改路径' : 'Files modified'}
              </span>
              <strong style={{ fontSize: '1.1rem', color: '#2A2421' }}>
                {enhancedPrecheck.impact.filesModified}
              </strong>
            </div>
            <div style={{ display: 'grid', gap: '0.2rem' }}>
              <span
                style={{
                  fontSize: '0.8rem',
                  color: '#7D746D',
                  textTransform: 'uppercase',
                  letterSpacing: '0.05em',
                }}
              >
                {locale === 'zh-CN' ? '环境配置变更' : 'Env vars changed'}
              </span>
              <strong style={{ fontSize: '1.1rem', color: '#2A2421' }}>
                {enhancedPrecheck.impact.envVarsChanged}
              </strong>
            </div>
            <div style={{ display: 'grid', gap: '0.2rem' }}>
              <span
                style={{
                  fontSize: '0.8rem',
                  color: '#7D746D',
                  textTransform: 'uppercase',
                  letterSpacing: '0.05em',
                }}
              >
                {locale === 'zh-CN' ? '空间估算' : 'Disk usage'}
              </span>
              <strong style={{ fontSize: '1.1rem', color: '#2A2421' }}>
                {formatBytes(enhancedPrecheck.impact.totalDiskUsage)}
              </strong>
            </div>
            <div style={{ display: 'grid', gap: '0.2rem' }}>
              <span
                style={{
                  fontSize: '0.8rem',
                  color: '#7D746D',
                  textTransform: 'uppercase',
                  letterSpacing: '0.05em',
                }}
              >
                {locale === 'zh-CN' ? '耗时估算' : 'Est. duration'}
              </span>
              <strong style={{ fontSize: '1.1rem', color: '#2A2421' }}>
                {formatDuration(enhancedPrecheck.impact.estimatedDurationMs)}
              </strong>
            </div>
          </div>
        </div>
      )}
    </section>
  )
}
