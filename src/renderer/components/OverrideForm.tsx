import type { Primitive, ResolvedTemplate } from '../../main/core/contracts'
import type { AppLocale } from '../../shared/locale'
import { isTemplateFieldActive } from '../../shared/templateFields'
import { getTemplateFieldLabel, getTemplateOptionLabel, getUiText } from '../copy'

type Props = {
  locale: AppLocale
  template?: ResolvedTemplate
  values: Record<string, Primitive>
  errors: Record<string, string>
  busy?: boolean
  fieldOptions?: Record<string, string[]>
  onChange: (key: string, value: Primitive) => void
  onPickDirectory: (key: string) => void | Promise<void>
  compact?: boolean
  omitFields?: string[]
}

export function OverrideForm({
  locale,
  template,
  values,
  errors,
  busy,
  fieldOptions = {},
  onChange,
  onPickDirectory,
  compact = false,
  omitFields = [],
}: Props) {
  const fields = Object.values(template?.fields ?? {}).filter(
    (field) => isTemplateFieldActive(field, values) && !omitFields.includes(field.key),
  )
  return (
    <section className={`parameter-panel ${compact ? 'parameter-compact' : ''}`}>
      {!compact && (
        <header>
          <h2>{getUiText(locale, 'overridesTitle')}</h2>
          <p className="muted">{getUiText(locale, 'overridesDescription')}</p>
        </header>
      )}
      {!template ? (
        <p>{getUiText(locale, 'overridesEmpty')}</p>
      ) : (
        <div className="parameter-grid">
          {fields.map((field) => {
            const options = fieldOptions[field.key] ?? field.enum
            const value = values[field.key],
              disabled = busy || !field.editable
            const describedBy = `${field.key}-help`
            const common = {
              id: field.key,
              disabled,
              'aria-invalid': Boolean(errors[field.key]),
              'aria-describedby': describedBy,
            }
            return (
              <div className="parameter-field" key={field.key}>
                <label htmlFor={field.key}>{getTemplateFieldLabel(locale, field.key)}</label>
                {options?.length ? (
                  <select
                    {...common}
                    value={String(value ?? '')}
                    onChange={(event) => onChange(field.key, event.target.value)}
                  >
                    {options.map((option) => (
                      <option key={option} value={option}>
                        {getTemplateOptionLabel(locale, option)}
                      </option>
                    ))}
                  </select>
                ) : field.type === 'boolean' || typeof field.value === 'boolean' ? (
                  <input
                    {...common}
                    type="checkbox"
                    checked={Boolean(value)}
                    onChange={(event) => onChange(field.key, event.target.checked)}
                  />
                ) : field.type === 'path' ? (
                  <div className="path-field">
                    <input
                      {...common}
                      value={String(value ?? '')}
                      onChange={(event) => onChange(field.key, event.target.value)}
                    />
                    <button
                      type="button"
                      aria-label={`${getTemplateFieldLabel(locale, field.key)} ${getUiText(locale, 'browseFolder')}`}
                      disabled={disabled}
                      onClick={() => void onPickDirectory(field.key)}
                    >
                      {getUiText(locale, 'browseFolder')}
                    </button>
                  </div>
                ) : (
                  <input
                    {...common}
                    type={
                      field.type === 'number' || typeof field.value === 'number' ? 'number' : 'text'
                    }
                    min={field.range?.min}
                    max={field.range?.max}
                    value={String(value ?? '')}
                    onChange={(event) =>
                      onChange(
                        field.key,
                        field.type === 'number' || typeof field.value === 'number'
                          ? Number(event.target.value)
                          : event.target.value,
                      )
                    }
                  />
                )}
                <span
                  className={errors[field.key] ? 'field-error' : 'muted small'}
                  id={describedBy}
                >
                  {errors[field.key] ??
                    getUiText(locale, field.required ? 'requiredField' : 'optionalField')}
                </span>
              </div>
            )
          })}
          {fields.length === 0 && (
            <p className="muted">{getUiText(locale, 'overridesNoEditableFields')}</p>
          )}
        </div>
      )}
    </section>
  )
}
