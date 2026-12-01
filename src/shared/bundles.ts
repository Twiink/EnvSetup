import type { ResolvedTemplate } from '../main/core/contracts'

export const BUNDLE_PRESETS = [
  {
    id: 'frontend',
    name: { 'zh-CN': '前端开发', en: 'Frontend' },
    ids: ['node-template', 'git-template'],
  },
  {
    id: 'java',
    name: { 'zh-CN': 'Java 开发', en: 'Java development' },
    ids: ['java-template', 'maven-template', 'git-template', 'mysql-template'],
  },
  {
    id: 'python',
    name: { 'zh-CN': 'Python 开发', en: 'Python development' },
    ids: ['python-template', 'git-template'],
  },
] as const

/** 合并受信任模板；主进程与渲染层使用相同字段集合及依赖顺序。 */
export function composeTemplates(
  available: ResolvedTemplate[],
  templateIds: string[],
): ResolvedTemplate {
  if (!Array.isArray(templateIds) || templateIds.length === 0 || templateIds.length > 32)
    throw new Error('请选择至少一个工具 / Select at least one tool.')
  const selected = [...new Set(templateIds)].map((id) => {
    const template = available.find((entry) => entry.id === id)
    if (!template) throw new Error(`Unknown template: ${id}`)
    return template
  })
  if (selected.length === 1) return selected[0]
  const preset = BUNDLE_PRESETS.find(
    (entry) =>
      entry.ids.length === selected.length && entry.ids.every((id) => templateIds.includes(id)),
  )
  const java = selected.findIndex((entry) => entry.plugins.some((p) => p.pluginId === 'java-env'))
  const maven = selected.findIndex((entry) => entry.plugins.some((p) => p.pluginId === 'maven-env'))
  if (java >= 0 && maven >= 0 && java > maven)
    selected.splice(maven, 0, selected.splice(java, 1)[0])
  const plugins = new Map<string, ResolvedTemplate['plugins'][number]>()
  const fields: ResolvedTemplate['fields'] = {}
  for (const template of selected) {
    for (const plugin of template.plugins) {
      const existing = plugins.get(plugin.pluginId)
      if (existing && existing.version !== plugin.version)
        throw new Error(`Conflicting plugin versions: ${plugin.pluginId}`)
      plugins.set(plugin.pluginId, plugin)
    }
    for (const [key, field] of Object.entries(template.fields)) {
      if (fields[key] && JSON.stringify(fields[key]) !== JSON.stringify(field))
        throw new Error(`Conflicting template field: ${key}`)
      fields[key] = field
    }
  }
  return {
    id: `bundle:${selected.map((entry) => entry.id).join('+')}`,
    version: '1.0.0',
    name: preset
      ? { 'zh-CN': `${preset.name['zh-CN']}套装`, en: `${preset.name.en} bundle` }
      : { 'zh-CN': '自定义开发套装', en: 'Custom development bundle' },
    description: {
      'zh-CN': '按依赖顺序安装所选开发工具。',
      en: 'Install selected tools in dependency order.',
    },
    platforms: selected[0].platforms.filter((platform) =>
      selected.every((entry) => entry.platforms.includes(platform)),
    ),
    plugins: [...plugins.values()],
    defaults: Object.assign({}, ...selected.map((entry) => entry.defaults)),
    overrides: Object.assign({}, ...selected.map((entry) => entry.overrides)),
    checks: [...new Set(selected.flatMap((entry) => entry.checks))],
    fields,
  }
}
