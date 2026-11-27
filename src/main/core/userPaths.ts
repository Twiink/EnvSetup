/**
 * 把模板里的路径展开成绝对路径：`~` 指向用户主目录，相对路径也按主目录解析。
 */

import { homedir } from 'node:os'
import { resolve } from 'node:path'

import type { Primitive, ResolvedTemplate } from './contracts'

/**
 * 应用从 Finder、Dock 或开始菜单启动时，工作目录可能是 `/` 或安装目录，
 * 所以相对路径一律按用户主目录解析，结果不随启动方式变化。
 */
export function resolveUserPath(value: string, homeDir = homedir()): string {
  const trimmed = value.trim()

  if (trimmed === '~') {
    return homeDir
  }

  if (/^~[\\/]/.test(trimmed)) {
    return resolve(homeDir, trimmed.slice(2))
  }

  return resolve(homeDir, trimmed)
}

/** 展开模板中 path 类型字段的值，其余字段原样返回。 */
export function resolveTemplatePathValues(
  template: ResolvedTemplate,
  values: Record<string, Primitive>,
): Record<string, Primitive> {
  const resolved = { ...values }

  for (const field of Object.values(template.fields)) {
    const value = resolved[field.key]
    if (field.type === 'path' && typeof value === 'string' && value.trim().length > 0) {
      resolved[field.key] = resolveUserPath(value)
    }
  }

  return resolved
}

/** 展开模板默认值中的路径，界面上直接显示实际会使用的绝对路径。 */
export function resolveTemplatePathDefaults(template: ResolvedTemplate): ResolvedTemplate {
  const defaults = resolveTemplatePathValues(template, template.defaults)

  return {
    ...template,
    defaults,
    fields: Object.fromEntries(
      Object.entries(template.fields).map(([key, field]) => [
        key,
        { ...field, value: defaults[key] ?? field.value },
      ]),
    ),
  }
}
