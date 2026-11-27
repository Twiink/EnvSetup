/**
 * 展示团队模板卡片，并把用户选择回传给应用层。
 *
 * 模板由主进程解析后以 `ResolvedTemplate` 的完整结构传入；组件只负责本地化
 * 名称/描述、展示版本和平台，不读取模板文件，也不自行修改 `selectedTemplateId`。
 * 选中状态由父组件掌握，切换模板后参数表单和预检结果会在父级统一失效。
 */

import type { ResolvedTemplate } from '../../main/core/contracts'
import type { AppLocale } from '../../shared/locale'
import { resolveLocalizedText } from '../../shared/locale'
import { getUiText } from '../copy'

/** 模板卡片列表的选择状态与回调。 */
type TemplatePanelProps = {
  /** 当前界面语言，用于模板名称、描述和固定文案。 */
  locale: AppLocale
  /** 已解析的模板列表，顺序由主进程/内置模板决定。 */
  templates: ResolvedTemplate[]
  /** 当前选中的模板 ID；没有匹配项时所有卡片都显示未选中。 */
  selectedTemplateId: string
  /** 用户点击卡片后的选择回调；真正的状态切换在父级完成。 */
  onSelect: (templateId: string) => void
}

// 卡片静态外观集中定义，选中态只覆盖边框、背景、阴影和位移，减少重复样式。
const cardStyle = {
  borderRadius: '12px',
  border: '1px solid #EFEAE4',
  background: '#FFFFFF',
  padding: '1.25rem',
  textAlign: 'left' as const,
  cursor: 'pointer',
  transition: 'all 0.2s ease',
}

/**
 * 模板选择面板。
 *
 * 使用原生 button 而不是可点击的 div，保留键盘 Tab/Enter 交互；`aria-pressed`
 * 让辅助技术知道当前模板是否被选中。卡片列表使用 auto-fit 网格，在窄窗口下
 * 自动退化为单列。
 */
export function TemplatePanel({
  locale,
  templates,
  selectedTemplateId,
  onSelect,
}: TemplatePanelProps) {
  return (
    <section
      style={{
        display: 'flex',
        flexDirection: 'column',
        gap: '1.25rem',
        padding: '2rem',
        borderRadius: '16px',
        background: '#FFFFFF',
        border: '1px solid #EFEAE4',
        boxShadow: '0 4px 16px rgba(169, 132, 103, 0.04)',
      }}
    >
      {/* 标题区说明模板是团队标准，随后才是可编辑参数。 */}
      <header style={{ display: 'grid', gap: '0.4rem' }}>
        <p
          style={{
            margin: 0,
            fontSize: '0.8rem',
            letterSpacing: '0.15em',
            textTransform: 'uppercase',
            color: '#D47A6A',
            fontWeight: 600,
          }}
        >
          {getUiText(locale, 'templatesEyebrow')}
        </p>
        <h2 style={{ margin: 0, fontSize: '1.5rem', color: '#2A2421', fontWeight: 500 }}>
          {getUiText(locale, 'templatesTitle')}
        </h2>
        <p style={{ margin: 0, color: '#7D746D', lineHeight: 1.6 }}>
          {getUiText(locale, 'templatesDescription')}
        </p>
      </header>

      <div
        style={{
          display: 'grid',
          gap: '1rem',
          gridTemplateColumns: 'repeat(auto-fit, minmax(280px, 1fr))',
        }}
      >
        {templates.map((template) => {
          // selected 只用于展示；真正的选择状态由父组件传入的 ID 决定。
          const selected = template.id === selectedTemplateId

          return (
            <button
              key={template.id}
              type="button"
              onClick={() => onSelect(template.id)}
              aria-pressed={selected}
              style={{
                ...cardStyle,
                borderColor: selected ? '#D47A6A' : '#EFEAE4',
                background: selected ? '#FFF6F4' : cardStyle.background,
                boxShadow: selected ? '0 4px 12px rgba(212, 122, 106, 0.12)' : 'none',
                transform: selected ? 'translateY(-2px)' : 'none',
              }}
            >
              <div
                style={{
                  display: 'flex',
                  justifyContent: 'space-between',
                  gap: '1rem',
                  alignItems: 'center',
                }}
              >
                <strong style={{ fontSize: '1.05rem', color: '#2A2421', fontWeight: 600 }}>
                  {resolveLocalizedText(template.name, locale)}
                </strong>
                <span
                  style={{
                    fontSize: '0.75rem',
                    color: '#D47A6A',
                    fontWeight: 500,
                    background: '#FFF0EE',
                    padding: '0.2rem 0.5rem',
                    borderRadius: '4px',
                  }}
                >
                  v{template.version}
                </span>
              </div>
              <p
                style={{
                  margin: '0.75rem 0 0',
                  color: '#7D746D',
                  lineHeight: 1.6,
                  fontSize: '0.9rem',
                }}
              >
                {resolveLocalizedText(template.description, locale)}
              </p>
              <p
                style={{
                  margin: '1rem 0 0',
                  fontSize: '0.8rem',
                  color: '#A49C95',
                  fontWeight: 500,
                }}
              >
                {template.platforms.join(' • ')}
              </p>
            </button>
          )
        })}
      </div>
    </section>
  )
}
