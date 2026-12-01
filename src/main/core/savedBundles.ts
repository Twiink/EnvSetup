import { randomUUID } from 'node:crypto'
import { mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { BundleDraft, Primitive, ResolvedTemplate, SavedBundle } from './contracts'
import { composeTemplates } from '../../shared/bundles'
import { validateResolvedTemplateValues } from '../../shared/templateFields'

/** 套装只保存受信任模板声明的非敏感字段，导入文件不能提供命令或插件源码。 */
export function validateBundle(
  data: unknown,
  templates: ResolvedTemplate[],
  portable = false,
): BundleDraft {
  if (!data || typeof data !== 'object') throw new Error('套装格式无效 / Invalid bundle.')
  const candidate = data as Record<string, unknown>
  if (candidate.schemaVersion !== undefined && candidate.schemaVersion !== 1)
    throw new Error('不支持该套装格式版本 / Unsupported bundle format.')
  if (typeof candidate.name !== 'string' || !candidate.name.trim() || candidate.name.length > 80)
    throw new Error('套装名称需要 1–80 个字符 / Bundle name must contain 1–80 characters.')
  const template = composeTemplates(templates, candidate.templateIds as string[])
  if (!candidate.values || typeof candidate.values !== 'object' || Array.isArray(candidate.values))
    throw new Error('套装参数无效 / Invalid bundle values.')
  const input = candidate.values as Record<string, unknown>
  const pathDefaults = Object.assign(
    {},
    ...templates
      .filter((entry) => (candidate.templateIds as string[]).includes(entry.id))
      .map((entry) =>
        entry.managerDefaults
          ? (entry.managerDefaults.values[
              String(
                input[entry.managerDefaults.field] ??
                  entry.fields[entry.managerDefaults.field]?.value,
              )
            ] ?? {})
          : {},
      ),
  ) as Record<string, Primitive>
  const values: Record<string, Primitive> = {}
  for (const field of Object.values(template.fields)) {
    if (/password|secret|token|credential|cookie|private.?key/i.test(field.key)) continue
    const value =
      portable && field.type === 'path'
        ? (pathDefaults[field.key] ?? field.value)
        : (input[field.key] ?? field.value)
    if (
      !['string', 'number', 'boolean'].includes(typeof value) ||
      (typeof value === 'string' && value.length > 4096)
    )
      throw new Error(`Invalid bundle field: ${field.key}`)
    values[field.key] = value as Primitive
  }
  const errors = validateResolvedTemplateValues(template, values, 'zh-CN')
  if (Object.keys(errors).length) throw new Error(Object.values(errors).join('\n'))
  return {
    name: candidate.name.trim(),
    templateIds: [...new Set(candidate.templateIds as string[])],
    values,
  }
}

function bundleFile(dir: string, id: string) {
  if (!/^[a-zA-Z0-9_-]+$/.test(id)) throw new Error('Invalid bundle ID')
  return join(dir, `${id}.json`)
}
export async function listSavedBundles(dir: string): Promise<SavedBundle[]> {
  await mkdir(dir, { recursive: true })
  const bundles: SavedBundle[] = []
  for (const name of await readdir(dir)) {
    if (!/^[a-zA-Z0-9_-]+\.json$/.test(name)) continue
    const value = JSON.parse(await readFile(join(dir, name), 'utf8')) as SavedBundle
    if (value.schemaVersion === 1) bundles.push(value)
  }
  return bundles.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
}
export async function saveBundle(
  dir: string,
  input: BundleDraft,
  templates: ResolvedTemplate[],
): Promise<SavedBundle> {
  const draft = validateBundle(input, templates)
  const id = input.id ?? randomUUID()
  const target = bundleFile(dir, id)
  const value: SavedBundle = {
    ...draft,
    id,
    schemaVersion: 1,
    platform: process.platform,
    updatedAt: new Date().toISOString(),
  }
  await mkdir(dir, { recursive: true })
  await writeFile(`${target}.tmp`, JSON.stringify(value, null, 2), { mode: 0o600 })
  await rename(`${target}.tmp`, target)
  return value
}
export async function deleteBundle(dir: string, id: string) {
  await rm(bundleFile(dir, id))
}
export function portableBundle(bundle: SavedBundle, templates: ResolvedTemplate[]) {
  const paths = new Set(
    Object.values(composeTemplates(templates, bundle.templateIds).fields)
      .filter((f) => f.type === 'path')
      .map((f) => f.key),
  )
  return {
    schemaVersion: 1,
    name: bundle.name,
    templateIds: bundle.templateIds,
    values: Object.fromEntries(Object.entries(bundle.values).filter(([key]) => !paths.has(key))),
  }
}
