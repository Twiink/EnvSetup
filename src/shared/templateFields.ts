/**
 * 模板字段的纯函数工具。
 *
 * UI 用它维护“随安装方式变化的路径默认值”、判断 `dependsOn` 字段是否生效，
 * 以及在发起预检前做与主进程一致的字段级校验。这里不读写文件，也不依赖
 * Electron，因此可以被渲染层和测试直接复用。
 */

import type { Primitive, ResolvedTemplate, ResolvedTemplateField } from '../main/core/contracts'
import type { AppLocale } from './locale'
import { DEFAULT_LOCALE } from './locale'

/**
 * 更新单个模板字段，并在安装方式变化时同步受管的路径默认值。
 *
 * 只覆盖仍等于旧默认值的路径，用户手动改过的值保持不变；没有模板或没有
 * managerDefaults 时只做普通字段更新。
 */
export function changeTemplateValue(
  template: ResolvedTemplate | undefined,
  values: Record<string, Primitive>,
  key: string,
  value: Primitive,
): Record<string, Primitive> {
  const next = { ...values, [key]: value }
  const presets = template?.managerDefaults
  if (presets?.field === key) {
    // 安装方式变化时，只替换仍等于旧安装方式默认值的路径；
    // 用户手动改过的路径继续保留，避免一次切换覆盖自定义设置。
    const previous = presets.values[String(values[key])] ?? {}
    const selected = presets.values[String(value)] ?? {}
    for (const [pathKey, defaultValue] of Object.entries(selected)) {
      if (values[pathKey] === previous[pathKey] || !values[pathKey]) next[pathKey] = defaultValue
    }
  }
  return next
}

/**
 * 判断字段在当前参数组合下是否可见、可校验。
 *
 * `in` 与 `equals` 是互斥的声明方式：同时存在时按 `in` 处理；
 * 未声明依赖或显式给出空 `equals` 时视为始终生效。
 */
export function isTemplateFieldActive(
  field: ResolvedTemplateField,
  values: Record<string, Primitive>,
): boolean {
  if (!field.dependsOn) {
    return true
  }

  const dependencyValue = values[field.dependsOn.field]
  if (field.dependsOn.in) {
    return field.dependsOn.in.includes(dependencyValue)
  }

  if (Object.prototype.hasOwnProperty.call(field.dependsOn, 'equals')) {
    return dependencyValue === field.dependsOn.equals
  }

  return true
}

/**
 * 校验所有当前生效的模板字段，并返回 `字段名 -> 本地化错误` 的映射。
 *
 * 校验顺序与表单交互保持一致：必填 -> 枚举 -> 数值范围 -> 正则格式。
 * 遇到第一个错误即停止该字段，保证界面上每个字段只展示一条可行动提示。
 */
export function validateResolvedTemplateValues(
  template: ResolvedTemplate,
  values: Record<string, Primitive>,
  locale: AppLocale = DEFAULT_LOCALE,
): Record<string, string> {
  const errors: Record<string, string> = {}

  for (const field of Object.values(template.fields)) {
    // 被依赖条件隐藏的字段不参与校验，避免用户看不到字段却无法提交。
    if (!isTemplateFieldActive(field, values)) {
      continue
    }

    const value = values[field.key]

    if (field.required && (value === '' || value === null || value === undefined)) {
      errors[field.key] = locale === 'zh-CN' ? '该字段为必填项。' : 'This value is required.'
      continue
    }

    if (value === null || value === undefined || value === '') {
      continue
    }

    if (field.enum && typeof value === 'string' && !field.enum.includes(value)) {
      errors[field.key] = locale === 'zh-CN' ? '请选择受支持的选项。' : 'Select a supported option.'
      continue
    }

    if (field.range && typeof value === 'number') {
      const { min, max } = field.range
      if ((min !== undefined && value < min) || (max !== undefined && value > max)) {
        errors[field.key] =
          locale === 'zh-CN' ? '输入值超出了允许范围。' : 'Value is outside the allowed range.'
        continue
      }
    }

    if (field.pattern && typeof value === 'string') {
      // 模板来自受信任的内置目录或已校验的插件包；正则保持同步执行，
      // 便于把格式错误直接映射回对应输入框。
      const pattern = new RegExp(field.pattern)
      if (!pattern.test(value)) {
        errors[field.key] =
          locale === 'zh-CN'
            ? '输入值不符合预期格式。'
            : 'Value does not match the expected pattern.'
      }
    }
  }

  return errors
}
