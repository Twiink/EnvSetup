/**
 * 在失败后展示失败分析、候选快照和回滚结果。
 *
 * 回滚建议并非自动执行指令：`confidence` 只用于提示，用户必须在弹窗中明确
 * 选中一个快照并再次点击执行。组件不读取快照文件，也不判断哪个建议“最正确”；
 * 真正的事务、dry-run 和错误收集由主进程完成。
 *
 * 弹窗通过固定定位覆盖主界面，但仍保留关闭按钮；执行期间执行按钮被禁用，避免
 * 同一快照被并发回滚。`result` 是可选的，因为回滚完成后弹窗可以继续停留以
 * 显示成功/失败反馈。
 */

import { useState } from 'react'

import type { FailureAnalysis, RollbackResult, RollbackSuggestion } from '../../main/core/contracts'
import type { AppLocale } from '../../shared/locale'
import { getUiText } from '../copy'

/** 回滚确认弹窗所需的建议、结果和操作回调。 */
type RollbackDialogProps = {
  /** 界面语言。 */
  locale: AppLocale
  /** 失败分析摘要；有值时展示原因和建议动作。 */
  failureAnalysis?: FailureAnalysis
  /** 主进程根据任务/快照历史给出的候选，顺序即建议优先级。 */
  suggestions: RollbackSuggestion[]
  /** 回滚请求进行中，禁用最终执行按钮。 */
  busy?: boolean
  /** 用户确认执行回滚；trackedPaths 可用于限定恢复范围。 */
  onExecute: (snapshotId: string, trackedPaths?: string[]) => void
  /** 关闭弹窗；不会自动执行回滚。 */
  onClose: () => void
  /** 最近一次回滚结果，用于在弹窗内显示成功/失败统计。 */
  result?: RollbackResult
}

/** 建议置信度的视觉颜色；文本值仍直接显示，颜色不承担唯一语义。 */
const CONFIDENCE_COLOR: Record<string, string> = {
  high: '#166534',
  medium: '#b45309',
  low: '#64748b',
}

/**
 * 回滚确认弹窗。
 *
 * 初始选中第一条建议，仅在组件挂载时计算一次；父级改变建议列表时应重新挂载，
 * 避免保留已经失效的快照 ID。执行按钮在未选中或 busy 时禁用。
 */
export function RollbackDialog({
  locale,
  failureAnalysis,
  suggestions,
  busy,
  onExecute,
  onClose,
  result,
}: RollbackDialogProps) {
  // 默认选择第一条建议，减少从零开始的成本，但仍要求用户显式确认执行。
  const [selected, setSelected] = useState<string | null>(
    suggestions.length > 0 ? suggestions[0].snapshotId : null,
  )

  return (
    // 固定遮罩隔离主界面，避免回滚过程中误触其他任务或快照操作。
    <div
      style={{
        position: 'fixed',
        inset: 0,
        background: 'rgba(0,0,0,0.45)',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        zIndex: 1000,
      }}
    >
      <div
        style={{
          background: '#fff',
          borderRadius: '24px',
          padding: '1.75rem',
          width: '100%',
          maxWidth: '480px',
          display: 'grid',
          gap: '1rem',
          boxShadow: '0 20px 60px rgba(0,0,0,0.2)',
        }}
      >
        {/* 顶部关闭入口始终可用，用户可以在不执行回滚的情况下退出。 */}
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
          <h2 style={{ margin: 0 }}>{getUiText(locale, 'rollbackDialogTitle')}</h2>
          <button
            type="button"
            onClick={onClose}
            style={{
              borderRadius: '999px',
              border: 'none',
              padding: '0.4rem 0.75rem',
              background: '#f1f5f9',
              cursor: 'pointer',
            }}
          >
            {getUiText(locale, 'rollbackDialogClose')}
          </button>
        </div>

        {/* 失败分析帮助用户理解为什么要回滚；它不替代快照选择。 */}
        {failureAnalysis && (
          <div
            style={{
              padding: '0.85rem 1rem',
              borderRadius: '14px',
              background: '#fef2f2',
              border: '1px solid #fecaca',
              display: 'grid',
              gap: '0.35rem',
            }}
          >
            <strong style={{ color: '#b91c1c', fontSize: '0.9rem' }}>
              {getUiText(locale, 'rollbackFailureLabel')}: {failureAnalysis.category}
            </strong>
            <p style={{ margin: 0, fontSize: '0.85rem', color: '#7f1d1d' }}>
              {failureAnalysis.message}
            </p>
            {failureAnalysis.suggestedAction && (
              <p style={{ margin: 0, fontSize: '0.82rem', color: '#92400e' }}>
                {getUiText(locale, 'rollbackSuggestedAction')}: {failureAnalysis.suggestedAction}
              </p>
            )}
          </div>
        )}

        {/* 建议列表用单选组保证一次只回滚一个快照，置信度仅做辅助提示。 */}
        {suggestions.length === 0 ? (
          <p style={{ margin: 0, color: '#64748b' }}>{getUiText(locale, 'rollbackNoSnapshots')}</p>
        ) : (
          <div style={{ display: 'grid', gap: '0.5rem' }}>
            <p style={{ margin: 0, fontSize: '0.88rem', color: '#64748b' }}>
              {getUiText(locale, 'rollbackSelectSnapshot')}
            </p>
            {suggestions.map((s) => (
              <label
                key={s.snapshotId}
                style={{
                  display: 'flex',
                  gap: '0.75rem',
                  alignItems: 'flex-start',
                  padding: '0.85rem',
                  borderRadius: '14px',
                  border: `2px solid ${selected === s.snapshotId ? '#111827' : 'rgba(0,0,0,0.08)'}`,
                  cursor: 'pointer',
                  background: selected === s.snapshotId ? '#f8fafc' : '#fff',
                }}
              >
                <input
                  type="radio"
                  name="snapshot"
                  value={s.snapshotId}
                  checked={selected === s.snapshotId}
                  onChange={() => setSelected(s.snapshotId)}
                  style={{ marginTop: '0.15rem' }}
                />
                <div style={{ display: 'grid', gap: '0.2rem' }}>
                  <div style={{ display: 'flex', gap: '0.5rem', alignItems: 'center' }}>
                    <strong style={{ fontSize: '0.9rem' }}>
                      {s.snapshotLabel ?? s.snapshotId.slice(0, 8)}
                    </strong>
                    <span
                      style={{
                        fontSize: '0.75rem',
                        padding: '0.15rem 0.5rem',
                        borderRadius: '999px',
                        background: '#f1f5f9',
                        color: CONFIDENCE_COLOR[s.confidence] ?? '#64748b',
                        fontWeight: 600,
                      }}
                    >
                      {s.confidence}
                    </span>
                  </div>
                  <span style={{ fontSize: '0.82rem', color: '#64748b' }}>{s.reason}</span>
                  <span style={{ fontSize: '0.78rem', color: '#94a3b8' }}>
                    {new Date(s.createdAt).toLocaleString()}
                  </span>
                </div>
              </label>
            ))}
          </div>
        )}

        {/* 回滚结果可停留在弹窗内，便于用户核对恢复数量与错误信息。 */}
        {result && (
          <div
            style={{
              padding: '0.85rem 1rem',
              borderRadius: '14px',
              background: result.success ? '#f0fdf4' : '#fef2f2',
              border: `1px solid ${result.success ? '#bbf7d0' : '#fecaca'}`,
            }}
          >
            <strong style={{ color: result.success ? '#166534' : '#b91c1c', fontSize: '0.9rem' }}>
              {result.success
                ? getUiText(locale, 'rollbackSucceeded')
                : getUiText(locale, 'rollbackFailed')}
            </strong>
            <p style={{ margin: '0.35rem 0 0', fontSize: '0.85rem', color: '#334155' }}>
              {result.message} · {result.filesRestored} {getUiText(locale, 'rollbackFilesRestored')}
            </p>
          </div>
        )}

        {/* 最终执行按钮是唯一触发回滚的入口，未选择或 busy 时不可点击。 */}
        <button
          type="button"
          disabled={!selected || busy}
          onClick={() => selected && onExecute(selected)}
          style={{
            borderRadius: '999px',
            border: 'none',
            padding: '0.9rem',
            background: !selected || busy ? '#cbd5e1' : '#b91c1c',
            color: '#fff',
            cursor: !selected || busy ? 'not-allowed' : 'pointer',
            fontWeight: 600,
          }}
        >
          {busy ? getUiText(locale, 'rollbackExecuting') : getUiText(locale, 'rollbackExecute')}
        </button>
      </div>
    </div>
  )
}
