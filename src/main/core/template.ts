/**
 * 模板加载、字段解析与插件参数映射。
 *
 * 模板是“用户可以配置什么”的声明，插件是“如何执行”的实现。本模块负责：
 * - 把模板 defaults 与 overrides 合并为统一的字段列表；
 * - 读取内置模板目录，以及把导入插件 manifest 转换为模板；
 * - 在任务执行前把扁平的 `tool.param` 键还原成插件参数。
 *
 * 校验函数从 shared 模块转出，保证主进程与渲染层对字段依赖、枚举和范围的
 * 判断完全一致。
 */

import { readFile, readdir } from 'node:fs/promises'
import { join } from 'node:path'

import type {
  EnvironmentTool,
  PluginManifest,
  Primitive,
  ResolvedTemplate,
  ResolvedTemplateField,
  TemplateManifest,
} from './contracts'
import { resolveLocalizedText } from '../../shared/locale'
export { isTemplateFieldActive, validateResolvedTemplateValues } from '../../shared/templateFields'

const BUILTIN_ENVIRONMENT_TOOLS = new Set<EnvironmentTool>([
  'node',
  'java',
  'python',
  'git',
  'mysql',
  'redis',
  'maven',
])

/** 判断 JSON 解析结果是否为普通对象；数组不应被当作 manifest。 */
function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

/**
 * 从插件 ID 推导模板字段前缀。
 *
 * 内置插件统一以 `-env` 结尾，但导入插件可能使用任意 ID；只有明确带后缀时
 * 才截断，避免把例如 `my-env-tools` 错误截成 `my-env`。
 */
export function inferTemplateFieldPrefix(pluginId: string): string {
  return pluginId.endsWith('-env') ? pluginId.slice(0, -4) : pluginId
}

/**
 * 把磁盘上的模板 manifest 解析成运行时模板。
 *
 * defaults 决定字段集合，overrides 只补充约束；如果 override 引用了不存在的
 * default，说明模板已损坏，立即报错而不是静默忽略。
 */
export function resolveTemplate(template: TemplateManifest): ResolvedTemplate {
  const normalizedFields = Object.entries(template.defaults).reduce<
    Record<string, ResolvedTemplateField>
  >((fields, [key, value]) => {
    const override = template.overrides[key]
    fields[key] = {
      key,
      value,
      type: override?.type,
      editable: override?.editable ?? false,
      required: override?.required ?? false,
      enum: override?.enum,
      range: override?.range,
      pattern: override?.pattern,
      affects: override?.affects,
      dependsOn: override?.dependsOn,
    }
    return fields
  }, {})

  for (const key of Object.keys(template.overrides)) {
    if (!(key in template.defaults)) {
      throw new Error(`Undefined template field: ${key}`)
    }
  }

  return {
    ...template,
    fields: normalizedFields,
  }
}

/** 读取单个模板 JSON；错误会带上文件路径，便于定位内置资源或导入包。 */
export async function loadTemplate(filePath: string): Promise<ResolvedTemplate> {
  const raw = JSON.parse(await readFile(filePath, 'utf8')) as unknown
  if (!isObject(raw)) {
    throw new Error(`Invalid template manifest: ${filePath}`)
  }

  return resolveTemplate(raw as TemplateManifest)
}

/** 按文件名排序加载目录下全部 JSON 模板，保证启动顺序稳定。 */
export async function loadTemplatesFromDirectory(dir: string): Promise<ResolvedTemplate[]> {
  const files = (await readdir(dir)).filter((entry) => entry.endsWith('.json')).sort()

  return Promise.all(files.map((file) => loadTemplate(join(dir, file))))
}

/** 生成 `tool.param` 形式的扁平模板字段键。 */
function toTemplateFieldKey(pluginId: string, paramKey: string): string {
  return `${inferTemplateFieldPrefix(pluginId)}.${paramKey}`
}

/** 把任意 manifest 标识转成可移植的目录片段，空结果回退为 default。 */
function slugifyPathFragment(value: string): string {
  // 模板 ID 可能包含任意 manifest 字符；目录片段只保留可移植的安全字符。
  return value.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'default'
}

/** 按参数类型生成导入插件的默认路径，统一放在应用 toolchain 目录下。 */
function buildPathDefault(baseDir: string, pluginId: string, paramKey: string): string {
  if (paramKey === 'installRootDir') {
    return join(baseDir, 'toolchain', inferTemplateFieldPrefix(pluginId))
  }

  return join(baseDir, slugifyPathFragment(`${pluginId}-${paramKey}`))
}

/** 根据参数声明类型选择安全的默认值；枚举优先使用首个取值。 */
function resolveParameterDefault(
  pluginId: string,
  paramKey: string,
  fieldType: PluginManifest['parameters'][string]['type'],
  baseDir: string,
  values?: string[],
): Primitive {
  // 导入插件的默认值必须全部是 Primitive，且不能根据宿主平台推断路径；
  // path 参数统一放在应用数据目录的 `toolchain` 下，用户仍可在界面修改。
  if (fieldType === 'boolean') {
    return false
  }

  if (fieldType === 'number') {
    return 0
  }

  if (fieldType === 'path') {
    return buildPathDefault(baseDir, pluginId, paramKey)
  }

  return values?.[0] ?? ''
}

/**
 * 把导入插件 manifest 转换为可立即使用的模板。
 *
 * 每个插件参数都会成为一个高权限可编辑字段，默认值由参数类型决定；
 * 描述中保留原始本地化名称，模板 ID 带版本，便于同一插件多版本共存。
 */
export function buildImportedPluginTemplate(
  manifest: PluginManifest,
  options: { dataRootDir: string },
): ResolvedTemplate {
  const pluginDisplayName = resolveLocalizedText(manifest.name, 'en', manifest.id)
  const defaults: Record<string, Primitive> = {}
  const overrides: TemplateManifest['overrides'] = {}

  for (const [paramKey, definition] of Object.entries(manifest.parameters)) {
    // 每个插件参数都提升为可编辑模板字段，并保留类型、枚举和必填约束。
    const fieldKey = toTemplateFieldKey(manifest.id, paramKey)
    defaults[fieldKey] = resolveParameterDefault(
      manifest.id,
      paramKey,
      definition.type,
      options.dataRootDir,
      definition.values,
    )
    overrides[fieldKey] = {
      type: definition.type,
      editable: true,
      required: definition.required ?? false,
      enum: definition.values,
      affects: [manifest.id],
    }
  }

  const inferredTool = inferTemplateFieldPrefix(manifest.id) as EnvironmentTool
  // 只有标准内置工具才参与“已有环境冲突”检查；自定义插件无法映射到检测器。
  const checks = BUILTIN_ENVIRONMENT_TOOLS.has(inferredTool) ? [inferredTool] : []

  return resolveTemplate({
    id: `imported-${manifest.id}-${manifest.version}`,
    name: manifest.name,
    version: manifest.version,
    platforms: manifest.platforms,
    description: {
      'zh-CN': `导入插件 ${resolveLocalizedText(manifest.name, 'zh-CN', pluginDisplayName)} 的执行模板，导入后可直接参与预检、任务执行与回滚链路。`,
      en: `Execution template for the imported plugin ${pluginDisplayName}. It participates in precheck, task execution, and rollback immediately after import.`,
    },
    plugins: [{ pluginId: manifest.id, version: manifest.version }],
    defaults,
    overrides,
    checks,
    recommended: false,
  })
}

/**
 * 从任务级扁平参数中提取指定插件所需的参数。
 *
 * 例如 `node.nodeVersion` 会变成插件内的 `nodeVersion`；不属于该前缀的
 * 其他工具字段不会被传入，避免插件误读取或覆盖别的插件配置。
 */
export function mapTemplateValuesToPluginParams(
  pluginId: string,
  values: Record<string, Primitive>,
): Record<string, Primitive> {
  const prefix = `${inferTemplateFieldPrefix(pluginId)}.`

  // 只提取当前插件前缀下的字段；这样任务可以同时保存多个插件的参数，
  // 而每个插件的 install/verify 只会看到自己的参数。
  return Object.entries(values).reduce<Record<string, Primitive>>((params, [key, value]) => {
    if (key.startsWith(prefix)) {
      params[key.slice(prefix.length)] = value
    }
    return params
  }, {})
}
