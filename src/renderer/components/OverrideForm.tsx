/**
 * 渲染模板覆盖参数表单，用于调整版本、路径和高级安装选项。
 *
 * 表单本身是受控组件：值、错误、可选项和 busy 全由 `App` 提供，组件只把字段
 * 变化和“选择目录”意图回传。字段是否显示由 `isTemplateFieldActive` 决定，
 * 因而某个开关关闭后，其依赖字段会立即从 DOM 中移除，而不是仅做视觉隐藏。
 *
 * 渲染优先级依次为：显式选项（含主进程动态获取的版本）→ 路径 → 布尔 → 数字
 * → 文本。这里不重新做类型转换或校验，避免与模板定义和主进程校验产生两套规则。
 */

import type { ChangeEvent } from 'react'

import type { Primitive, ResolvedTemplate } from '../../main/core/contracts'
import type { AppLocale } from '../../shared/locale'
import { isTemplateFieldActive } from '../../shared/templateFields'
import { getTemplateFieldLabel, getTemplateOptionLabel, getUiText } from '../copy'

/** 参数表单的受控属性与回调集合。 */
type OverrideFormProps = {
  /** 界面语言，用于字段标签、选项和提示文案。 */
  locale: AppLocale
  /** 已解析模板；缺失时显示“先选择模板”的空状态。 */
  template?: ResolvedTemplate
  /** 扁平参数值，键与模板字段 key 一致（如 `node.nodeVersion`）。 */
  values: Record<string, Primitive>
  /** 父级校验产生的字段错误；有值时优先于必填/可选的辅助说明。 */
  errors: Record<string, string>
  /** 目录选择等异步操作期间禁用浏览按钮。 */
  busy?: boolean
  /** 主进程提供的动态选项；存在时优先于模板静态 enum。 */
  fieldOptions?: Record<string, string[]>
  /** 单个字段值变化；布尔、数字和文本的类型在对应分支内保持。 */
  onChange: (key: string, value: Primitive) => void
  /** 请求父级打开目录选择器；回调可能返回 Promise，但点击处不等待其完成。 */
  onPickDirectory: (key: string) => void | Promise<void>
}

/**
 * 模板参数表单。
 *
 * 空模板直接返回独立空状态，避免在字段渲染过程中反复判断 template 是否存在。
 * 所有控件都用字段 key 作为 id，label 的 htmlFor 与 input/select 一一对应。
 */
export function OverrideForm({
  locale,
  template,
  values,
  errors,
  busy,
  fieldOptions = {},
  onChange,
  onPickDirectory,
}: OverrideFormProps) {
  // 没有模板时没有可信的字段结构，只显示提示，不保留旧表单残影。
  if (!template) {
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
        <h2 style={{ marginTop: 0, fontSize: '1.4rem', color: '#2A2421', fontWeight: 500 }}>
          {getUiText(locale, 'overridesTitle')}
        </h2>
        <p style={{ marginBottom: 0, color: '#7D746D', lineHeight: 1.6 }}>
          {getUiText(locale, 'overridesEmpty')}
        </p>
      </section>
    )
  }

  // 只渲染当前条件链上可见的字段；值仍保留在父级 values 中，重新启用后可以恢复。
  const activeFields = Object.values(template.fields).filter((field) =>
    isTemplateFieldActive(field, values),
  )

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
      {/* 说明区强调“只有模板开放字段可改”，其余参数保持团队标准。 */}
      <header style={{ display: 'grid', gap: '0.4rem', marginBottom: '1.5rem' }}>
        <h2 style={{ margin: 0, fontSize: '1.4rem', color: '#2A2421', fontWeight: 500 }}>
          {getUiText(locale, 'overridesTitle')}
        </h2>
        <p style={{ margin: 0, color: '#7D746D', lineHeight: 1.6 }}>
          {getUiText(locale, 'overridesDescription')}
        </p>
      </header>

      <div
        style={{
          display: 'grid',
          gap: '1.25rem',
          gridTemplateColumns: 'repeat(auto-fit, minmax(320px, 1fr))',
        }}
      >
        {activeFields.length === 0 ? (
          /* 没有可编辑字段不是错误，而是模板允许直接进入预检/执行。 */
          <p
            style={{
              margin: 0,
              padding: '1rem',
              borderRadius: '8px',
              background: '#F9F7F5',
              color: '#7D746D',
              lineHeight: 1.6,
              border: '1px solid #EFEAE4',
            }}
          >
            {getUiText(locale, 'overridesNoEditableFields')}
          </p>
        ) : null}
        {activeFields.map((field) => {
          // 动态版本选项优先；空数组仍会走后续按字段类型选择控件的分支。
          const value = values[field.key]
          const selectOptions = fieldOptions[field.key] ?? field.enum
          // 外观配置只描述尺寸和颜色，不参与字段类型判断。
          const commonStyle = {
            width: '100%',
            borderRadius: '8px',
            border: '1px solid #E6DFD7',
            padding: '0.85rem 1rem',
            background: '#FDFBF7',
            fontSize: '0.95rem',
            color: '#3D3531',
            transition: 'border-color 0.2s',
            outline: 'none',
          }
          const label = getTemplateFieldLabel(locale, field.key)

          return (
            <label key={field.key} htmlFor={field.key} style={{ display: 'grid', gap: '0.5rem' }}>
              <span style={{ fontWeight: 500, color: '#4A403A', fontSize: '0.95rem' }}>
                {label}
              </span>
              {/* 选项字段使用 select；value 只在当前值确实是字符串时传入。 */}
              {selectOptions && selectOptions.length > 0 ? (
                <select
                  id={field.key}
                  value={typeof value === 'string' ? value : ''}
                  disabled={!field.editable}
                  onChange={(event: ChangeEvent<HTMLSelectElement>) =>
                    onChange(field.key, event.currentTarget.value)
                  }
                  style={{
                    ...commonStyle,
                    cursor: !field.editable ? 'not-allowed' : 'pointer',
                    opacity: !field.editable ? 0.6 : 1,
                  }}
                >
                  {selectOptions.map((option) => (
                    <option key={option} value={option}>
                      {getTemplateOptionLabel(locale, option)}
                    </option>
                  ))}
                </select>
              ) : field.type === 'path' ? (
                /* 路径字段保留文本输入，同时提供目录选择按钮；按钮不隐式提交表单。 */
                <div style={{ display: 'flex', gap: '0.75rem', alignItems: 'center' }}>
                  <input
                    id={field.key}
                    type="text"
                    value={typeof value === 'string' ? value : ''}
                    disabled={!field.editable}
                    onChange={(event: ChangeEvent<HTMLInputElement>) =>
                      onChange(field.key, event.currentTarget.value)
                    }
                    style={{
                      ...commonStyle,
                      width: 'auto',
                      flex: 1,
                      minWidth: 0,
                      opacity: !field.editable ? 0.6 : 1,
                    }}
                  />
                  <button
                    type="button"
                    disabled={!field.editable || busy}
                    aria-label={`${label} ${getUiText(locale, 'browseFolder')}`}
                    onClick={() => {
                      // 回调可能打开原生对话框并返回 Promise；这里只触发，不在 JSX 中等待。
                      void onPickDirectory(field.key)
                    }}
                    style={{
                      flexShrink: 0,
                      borderRadius: '8px',
                      border: '1px solid #D47A6A',
                      padding: '0.85rem 1rem',
                      background: !field.editable || busy ? '#F5F0EA' : '#FFF0EE',
                      color: !field.editable || busy ? '#A49C95' : '#D47A6A',
                      cursor: !field.editable || busy ? 'not-allowed' : 'pointer',
                      fontWeight: 500,
                      fontSize: '0.9rem',
                      transition: 'all 0.2s',
                    }}
                  >
                    {getUiText(locale, 'browseFolder')}
                  </button>
                </div>
              ) : typeof field.value === 'boolean' ? (
                /* 布尔字段用勾选框直接回传 boolean，避免字符串 "true"/"false" 混入参数。 */
                <input
                  id={field.key}
                  type="checkbox"
                  checked={Boolean(value)}
                  disabled={!field.editable}
                  onChange={(event: ChangeEvent<HTMLInputElement>) =>
                    onChange(field.key, event.currentTarget.checked)
                  }
                  style={{
                    width: '1.25rem',
                    height: '1.25rem',
                    accentColor: '#D47A6A',
                    cursor: !field.editable ? 'not-allowed' : 'pointer',
                  }}
                />
              ) : typeof field.value === 'number' ? (
                /* 数字字段在输入时立即转 Number；空输入会得到 0，仍需父级校验兜底。 */
                <input
                  id={field.key}
                  type="number"
                  value={typeof value === 'number' ? value : ''}
                  disabled={!field.editable}
                  onChange={(event: ChangeEvent<HTMLInputElement>) =>
                    onChange(field.key, Number(event.currentTarget.value))
                  }
                  style={{
                    ...commonStyle,
                    opacity: !field.editable ? 0.6 : 1,
                  }}
                />
              ) : (
                /* 其余字段按文本处理，始终传入字符串。 */
                <input
                  id={field.key}
                  type="text"
                  value={typeof value === 'string' ? value : ''}
                  disabled={!field.editable}
                  onChange={(event: ChangeEvent<HTMLInputElement>) =>
                    onChange(field.key, event.currentTarget.value)
                  }
                  style={{
                    ...commonStyle,
                    opacity: !field.editable ? 0.6 : 1,
                  }}
                />
              )}
              {/* 错误优先；没有错误时显示必填/可选的稳定辅助说明，保持行高不跳动。 */}
              <span
                style={{
                  minHeight: '1rem',
                  color: errors[field.key] ? '#C65D5D' : '#A49C95',
                  fontSize: '0.85rem',
                  fontWeight: 400,
                }}
              >
                {errors[field.key] ??
                  (field.required
                    ? getUiText(locale, 'requiredField')
                    : getUiText(locale, 'optionalField'))}
              </span>
            </label>
          )
        })}
      </div>
    </section>
  )
}
