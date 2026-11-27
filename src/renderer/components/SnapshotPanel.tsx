/**
 * 展示环境快照列表，并转发创建、回滚和删除操作。
 *
 * 快照由主进程按内容寻址保存；这里只拿到轻量元数据，因此不应在组件内推断
 * 文件是否完整或回滚是否安全。`canDelete` 由主进程根据任务状态计算，未完成
 * 任务的基线快照不允许删除；按钮是否出现直接遵循该字段，而不是按类型猜测。
 *
 * 详情区一次只展开一个快照，避免长列表同时撑开；展开状态属于纯 UI 状态，
 * 不会写回快照文件。
 */

import { useState } from 'react'

import type { SnapshotMeta } from '../../main/core/contracts'
import type { AppLocale } from '../../shared/locale'
import { getUiText } from '../copy'

/** 快照列表与创建/回滚/删除回调。 */
type SnapshotPanelProps = {
  /** 界面语言。 */
  locale: AppLocale
  /** 主进程返回的轻量快照列表；为空时显示空状态。 */
  snapshots?: SnapshotMeta
  /** 创建/回滚/删除操作进行中，禁用所有会改变状态的按钮。 */
  busy?: boolean
  /** 请求为当前环境创建手动快照。 */
  onCreateSnapshot: () => void
  /** 请求删除指定快照；调用前必须信任主进程给出的 canDelete。 */
  onDeleteSnapshot: (snapshotId: string) => void
  /** 请求回滚到指定快照。 */
  onRollbackSnapshot: (snapshotId: string) => void
}

/** 将 ISO 时间转换为用户本地格式；显示格式交给浏览器区域设置决定。 */
function formatDate(iso: string): string {
  return new Date(iso).toLocaleString()
}

/**
 * 快照面板。
 *
 * 创建/回滚/删除按钮只负责发出请求；真正的快照创建、文件恢复和引用计数
 * 变更由主进程事务完成。组件不展示未提供的文件明细，避免把元数据当成完整清单。
 */
export function SnapshotPanel({
  locale,
  snapshots,
  busy,
  onCreateSnapshot,
  onDeleteSnapshot,
  onRollbackSnapshot,
}: SnapshotPanelProps) {
  // null 表示全部收起；点击详情时在“展开当前项”和“收起”之间切换。
  const [expanded, setExpanded] = useState<string | null>(null)

  // 首次加载或查询失败时 snapshots 可能为空，统一按空列表渲染。
  const list = snapshots?.snapshots ?? []

  return (
    <section
      style={{ padding: '1.25rem', borderRadius: '24px', background: 'rgba(250, 250, 249, 0.92)' }}
    >
      {/* 标题与创建入口分离，便于在窄窗口下自然换行。 */}
      <header
        style={{
          display: 'flex',
          justifyContent: 'space-between',
          gap: '1rem',
          alignItems: 'center',
        }}
      >
        <div style={{ display: 'grid', gap: '0.35rem' }}>
          <h2 style={{ margin: 0 }}>{getUiText(locale, 'snapshotTitle')}</h2>
          <p style={{ margin: 0, color: '#64748b', lineHeight: 1.6 }}>
            {getUiText(locale, 'snapshotDescription')}
          </p>
        </div>
        <button
          type="button"
          disabled={busy}
          onClick={onCreateSnapshot}
          style={{
            borderRadius: '999px',
            border: 'none',
            padding: '0.8rem 1.2rem',
            background: busy ? '#cbd5e1' : '#111827',
            color: '#fff',
            cursor: busy ? 'not-allowed' : 'pointer',
          }}
        >
          {getUiText(locale, 'createSnapshot')}
        </button>
      </header>

      <div style={{ marginTop: '1rem' }}>
        {list.length === 0 ? (
          /* 无快照是正常状态，提示用户可以在执行前主动创建基线。 */
          <p style={{ margin: 0, color: '#64748b' }}>{getUiText(locale, 'snapshotEmpty')}</p>
        ) : (
          <div style={{ display: 'grid', gap: '0.75rem' }}>
            {list.map((entry) => (
              <article
                key={entry.id}
                style={{
                  padding: '1rem',
                  borderRadius: '16px',
                  border: '1px solid rgba(0,0,0,0.08)',
                  background: '#fff',
                }}
              >
                <div
                  style={{
                    display: 'flex',
                    justifyContent: 'space-between',
                    alignItems: 'center',
                    gap: '0.75rem',
                  }}
                >
                  <div style={{ display: 'grid', gap: '0.2rem' }}>
                    {/* 无标签快照用 ID 前 8 位作为可读名称；完整 ID 仍在详情中保留。 */}
                    <strong style={{ fontSize: '0.95rem' }}>
                      {entry.label ?? `Snapshot ${entry.id.slice(0, 8)}`}
                    </strong>
                    <span style={{ fontSize: '0.82rem', color: '#64748b' }}>
                      {entry.type === 'auto'
                        ? getUiText(locale, 'snapshotTypeAuto')
                        : getUiText(locale, 'snapshotTypeManual')}{' '}
                      · {formatDate(entry.createdAt)}
                    </span>
                    <span style={{ fontSize: '0.8rem', color: '#94a3b8' }}>
                      {getUiText(locale, 'snapshotTaskLabel')}: {entry.taskId.slice(0, 8)}
                    </span>
                  </div>
                  <div style={{ display: 'flex', gap: '0.5rem', alignItems: 'center' }}>
                    {/* 回滚是破坏性动作，但仍由主进程执行事务并负责失败回退。 */}
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => onRollbackSnapshot(entry.id)}
                      style={{
                        borderRadius: '999px',
                        border: 'none',
                        padding: '0.4rem 0.75rem',
                        background: busy ? '#cbd5e1' : '#fee2e2',
                        color: busy ? '#94a3b8' : '#b91c1c',
                        cursor: busy ? 'not-allowed' : 'pointer',
                        fontSize: '0.82rem',
                      }}
                    >
                      {getUiText(locale, 'snapshotRollback')}
                    </button>
                    {/* 详情折叠不影响任何快照状态。 */}
                    <button
                      type="button"
                      onClick={() => setExpanded(expanded === entry.id ? null : entry.id)}
                      style={{
                        borderRadius: '999px',
                        border: '1px solid rgba(0,0,0,0.12)',
                        padding: '0.4rem 0.75rem',
                        background: 'transparent',
                        cursor: 'pointer',
                        fontSize: '0.82rem',
                      }}
                    >
                      {expanded === entry.id
                        ? getUiText(locale, 'snapshotHideDetails')
                        : getUiText(locale, 'snapshotDetails')}
                    </button>
                    {/* canDelete 是主进程给出的唯一删除授权依据，不能用快照类型替代。 */}
                    {entry.canDelete && (
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => onDeleteSnapshot(entry.id)}
                        style={{
                          borderRadius: '999px',
                          border: 'none',
                          padding: '0.4rem 0.75rem',
                          background: busy ? '#cbd5e1' : '#fee2e2',
                          color: busy ? '#94a3b8' : '#b91c1c',
                          cursor: busy ? 'not-allowed' : 'pointer',
                          fontSize: '0.82rem',
                        }}
                      >
                        {getUiText(locale, 'snapshotDelete')}
                      </button>
                    )}
                  </div>
                </div>

                {/* 详情目前只展示完整 ID；扩展时应继续保持只读，避免把元数据当成可编辑配置。 */}
                {expanded === entry.id && (
                  <div
                    style={{
                      marginTop: '0.75rem',
                      paddingTop: '0.75rem',
                      borderTop: '1px solid rgba(0,0,0,0.06)',
                      display: 'grid',
                      gap: '0.4rem',
                    }}
                  >
                    <span style={{ fontSize: '0.82rem', color: '#64748b' }}>
                      ID: <code style={{ fontSize: '0.8rem' }}>{entry.id}</code>
                    </span>
                  </div>
                )}
              </article>
            ))}
          </div>
        )}
      </div>
    </section>
  )
}
