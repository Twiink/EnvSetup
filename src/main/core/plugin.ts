/**
 * 外部插件的导入、manifest 校验、注册表读取与生命周期加载。
 *
 * 插件包是用户可导入的代码，不是纯数据配置。因此本模块在入口执行前做多层
 * 约束：manifest 结构、应用版本范围、平台、入口文件存在且为 JavaScript。
 * 导入后复制到应用数据目录的 `<id>/<version>`，避免原路径移动或删除导致任务
 * 无法重试；加载时用 mtime 查询参数绕过 ESM 模块缓存。
 */

import { execFile } from 'node:child_process'
import { constants } from 'node:fs'
import { access, cp, mkdir, mkdtemp, readFile, readdir, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, extname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'

import packageJson from '../../../package.json'
import type { AppPlatform, ImportedPlugin, PluginLifecycle, PluginManifest } from './contracts'
import { isLocalizedTextInput } from '../../shared/locale'

const execFileAsync = promisify(execFile)
const SEMVER_PATTERN = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/
const EXECUTABLE_PLUGIN_ENTRY_EXTENSIONS = new Set(['.js', '.mjs', '.cjs'])
const DEFAULT_APP_VERSION = packageJson.version

/** 把 unknown 收窄为普通对象，并统一抛出带上下文的错误。 */
function ensureObject(value: unknown, message: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null) {
    throw new Error(message)
  }
  return value as Record<string, unknown>
}

/** 收窄 manifest 平台字段，只接受应用真正实现的平台。 */
function isPlatform(value: unknown): value is AppPlatform {
  return value === 'darwin' || value === 'win32'
}

/** 判断版本字符串是否符合 manifest 使用的宽松 semver 语法。 */
function isSemverLike(value: string): boolean {
  return SEMVER_PATTERN.test(value)
}

/**
 * 简化的版本范围匹配。
 *
 * 支持 `*`、空字符串、精确版本和 `^x.y.z`；只适用于 manifest 的
 * mainAppVersion，不试图实现完整的 npm semver，避免引入额外依赖。
 */
function matchesVersionRange(version: string, range: string): boolean {
  if (range === '*' || range === '') {
    return true
  }

  if (range.startsWith('^')) {
    const target = range.slice(1)
    if (!isSemverLike(target) || !isSemverLike(version)) {
      return false
    }

    const [major, minor, patch] = version.split('.')
    const [targetMajor, targetMinor, targetPatch] = target.split('.')
    return (
      major === targetMajor &&
      (Number(minor) > Number(targetMinor) ||
        (minor === targetMinor && Number(patch) >= Number(targetPatch)))
    )
  }

  return version === range
}

/** 确认插件入口文件存在；内容安全和可执行性由后续扩展名/加载检查负责。 */
async function assertEntryExists(pluginDir: string, entry: string): Promise<void> {
  await access(join(pluginDir, entry), constants.F_OK)
}

/** 外部插件必须是可由 Node ESM 加载的 JavaScript，禁止直接导入 TS 源文件。 */
function assertExecutablePluginEntry(entry: string): void {
  if (!EXECUTABLE_PLUGIN_ENTRY_EXTENSIONS.has(extname(entry).toLowerCase())) {
    throw new Error(
      `Imported plugins must expose a JavaScript entry (${[...EXECUTABLE_PLUGIN_ENTRY_EXTENSIONS].join(', ')}): ${entry}`,
    )
  }
}

/**
 * 定位压缩包内的插件根目录。
 *
 * 用户可能直接压缩插件目录，也可能先包一层文件夹；只接受“根目录有
 * manifest.json”或“唯一子目录有 manifest.json”两种结构，避免在任意深度
 * 搜索导致加载到压缩包里的示例/依赖目录。
 */
async function resolvePluginRoot(dir: string): Promise<string> {
  try {
    await access(join(dir, 'manifest.json'), constants.F_OK)
    return dir
  } catch {
    const entries = await readdir(dir, { withFileTypes: true })
    const directories = entries.filter((entry) => entry.isDirectory())

    if (directories.length === 1) {
      const nestedDir = join(dir, directories[0].name)
      await access(join(nestedDir, 'manifest.json'), constants.F_OK)
      return nestedDir
    }
  }

  throw new Error(`Cannot locate manifest.json in imported plugin: ${dir}`)
}

/** 解压导入包；各平台使用系统自带工具，解压结果先进入临时目录再校验。 */
async function extractZipArchive(zipPath: string, stagingDir: string): Promise<string> {
  const baseName = basename(zipPath, extname(zipPath))
  const tempDir = await mkdtemp(join(stagingDir || tmpdir(), `${baseName}-`))

  if (process.platform === 'win32') {
    // 通过 param 块传递路径，避免 PowerShell 把含空格路径拆成多个参数。
    const command = [
      '& { param([string]$archivePathArg, [string]$destinationPathArg)',
      "$ErrorActionPreference = 'Stop'",
      '$archivePath = (Get-Item -LiteralPath $archivePathArg).FullName',
      '$destinationPath = (Get-Item -LiteralPath $destinationPathArg).FullName',
      'Expand-Archive -LiteralPath $archivePath -DestinationPath $destinationPath -Force',
      '}',
    ].join('; ')
    await execFileAsync('powershell', ['-NoProfile', '-Command', command, zipPath, tempDir])
    return resolvePluginRoot(tempDir)
  }

  if (process.platform === 'darwin') {
    // ditto 能保留 zip 中的资源分叉和符号链接，优于 unzip。
    await execFileAsync('ditto', ['-x', '-k', zipPath, tempDir])
    return resolvePluginRoot(tempDir)
  }

  await execFileAsync('unzip', ['-qq', zipPath, '-d', tempDir])
  return resolvePluginRoot(tempDir)
}

/**
 * 将已校验插件复制到版本化注册目录。
 *
 * 未指定 registryDir 时用于“仅解析、不持久化”的场景（如导入预览）。
 * 复制使用覆盖语义，允许同一版本重新导入修复包内容。
 */
async function copyImportedPlugin(
  importedPlugin: ImportedPlugin,
  registryDir?: string,
): Promise<ImportedPlugin> {
  if (!registryDir) {
    return importedPlugin
  }

  const destination = join(registryDir, importedPlugin.manifest.id, importedPlugin.manifest.version)
  await mkdir(join(registryDir, importedPlugin.manifest.id), { recursive: true })
  await cp(importedPlugin.sourcePath, destination, { recursive: true, force: true })
  return {
    ...importedPlugin,
    storagePath: destination,
  }
}

/** 把版本拆成可比较的数字段，忽略无法转成数字的后缀。 */
function normalizeVersionParts(version: string): number[] {
  return version
    .split(/[-+.]/)
    .map((segment) => Number(segment))
    .filter((segment) => Number.isFinite(segment))
}

/** 比较两个宽松 semver 字符串；数字段相同时用原字符串作为稳定兜底。 */
function compareVersions(left: string, right: string): number {
  const leftParts = normalizeVersionParts(left)
  const rightParts = normalizeVersionParts(right)
  const length = Math.max(leftParts.length, rightParts.length)

  for (let index = 0; index < length; index += 1) {
    const leftValue = leftParts[index] ?? 0
    const rightValue = rightParts[index] ?? 0

    if (leftValue !== rightValue) {
      return leftValue - rightValue
    }
  }

  return left.localeCompare(right)
}

/**
 * 校验插件 manifest，并返回只包含声明字段的规范化对象。
 *
 * 除结构校验外，还会拒绝不支持当前平台/应用版本的插件。参数和依赖在此处
 * 只校验容器结构，具体参数默认值由模板构建阶段处理；入口内容是否安全不在
 * manifest 层判断，因为外部插件按设计拥有 manifest 声明的权限。
 */
export function validatePluginManifest(
  input: unknown,
  appVersion = DEFAULT_APP_VERSION,
  platform: string = process.platform,
): PluginManifest {
  const manifest = ensureObject(input, 'Plugin manifest must be an object.')
  const {
    id,
    name,
    version,
    mainAppVersion,
    platforms,
    permissions,
    parameters,
    dependencies,
    entry,
  } = manifest

  if (typeof id !== 'string' || id.length === 0) {
    throw new Error('Plugin manifest requires a valid id.')
  }

  if (!isLocalizedTextInput(name)) {
    throw new Error('Plugin manifest requires a valid name.')
  }

  if (typeof version !== 'string' || !isSemverLike(version)) {
    throw new Error('Plugin manifest requires a semver version.')
  }

  if (typeof mainAppVersion !== 'string' || !matchesVersionRange(appVersion, mainAppVersion)) {
    throw new Error('Plugin manifest is incompatible with this app version.')
  }

  if (!Array.isArray(platforms) || platforms.length === 0 || !platforms.every(isPlatform)) {
    throw new Error('Plugin manifest requires supported platforms.')
  }

  if (!platforms.includes(platform as AppPlatform)) {
    throw new Error(`Plugin ${id} does not support ${platform}.`)
  }

  if (!Array.isArray(permissions) || permissions.some((value) => typeof value !== 'string')) {
    throw new Error('Plugin manifest permissions must be a string array.')
  }

  if (typeof entry !== 'string' || entry.length === 0) {
    throw new Error('Plugin manifest requires an entry file.')
  }

  ensureObject(parameters, 'Plugin manifest parameters must be an object.')

  if (!Array.isArray(dependencies)) {
    throw new Error('Plugin manifest dependencies must be an array.')
  }

  return {
    id,
    name,
    version,
    mainAppVersion,
    platforms,
    permissions,
    parameters: parameters as PluginManifest['parameters'],
    dependencies: dependencies as PluginManifest['dependencies'],
    entry,
  }
}

/** 根据插件目录和校验后的 manifest 生成带绝对入口路径的导入记录。 */
export function normalizeImportedPlugin(
  sourcePath: string,
  manifest: PluginManifest,
  storagePath?: string,
): ImportedPlugin {
  return {
    manifest,
    sourcePath,
    entryPath: join(sourcePath, manifest.entry),
    importedAt: new Date().toISOString(),
    storagePath,
  }
}

/**
 * 从目录导入插件。
 *
 * 先确认路径是目录，再读取/校验 manifest、确认入口文件存在且为可执行扩展名；
 * 最后按需复制到注册目录。整个流程不会执行插件代码。
 */
export async function importPluginFromDirectory(
  dir: string,
  options?: {
    registryDir?: string
    appVersion?: string
    platform?: AppPlatform
  },
): Promise<ImportedPlugin> {
  const directoryStat = await stat(dir)
  if (!directoryStat.isDirectory()) {
    throw new Error(`Plugin path must be a directory: ${dir}`)
  }

  const manifestRaw = JSON.parse(await readFile(join(dir, 'manifest.json'), 'utf8')) as unknown
  const manifest = validatePluginManifest(manifestRaw, options?.appVersion, options?.platform)
  await assertEntryExists(dir, manifest.entry)
  assertExecutablePluginEntry(manifest.entry)

  const normalized = normalizeImportedPlugin(dir, manifest)
  return copyImportedPlugin(normalized, options?.registryDir)
}

/** 解压并导入 zip 插件包；解压目录位于应用 staging 区，便于失败后整体清理。 */
export async function importPluginFromZip(
  zipPath: string,
  stagingDir: string,
  options?: {
    registryDir?: string
    appVersion?: string
    platform?: AppPlatform
  },
): Promise<ImportedPlugin> {
  const pluginDir = await extractZipArchive(zipPath, stagingDir)
  return importPluginFromDirectory(pluginDir, options)
}

/**
 * 从注册目录读取单个版本。
 *
 * 注册表可能包含用户手工放入的损坏目录或旧版插件，读取失败返回 undefined，
 * 让列表跳过坏项而不是使整个插件列表不可用。
 */
async function readImportedPlugin(
  pluginDir: string,
  appVersion?: string,
): Promise<ImportedPlugin | undefined> {
  try {
    const manifestRaw = JSON.parse(
      await readFile(join(pluginDir, 'manifest.json'), 'utf8'),
    ) as unknown
    const manifest = validatePluginManifest(manifestRaw, appVersion)
    await assertEntryExists(pluginDir, manifest.entry)
    assertExecutablePluginEntry(manifest.entry)
    return normalizeImportedPlugin(pluginDir, manifest, pluginDir)
  } catch {
    return undefined
  }
}

/**
 * 扫描 `<registry>/<pluginId>/<version>` 注册表。
 *
 * 只读取两层目录；按插件 ID 升序、同 ID 内按版本降序返回，方便 UI 默认
 * 展示最新版本，同时保留旧版本供已创建任务继续使用。
 */
export async function listImportedPluginsFromRegistry(
  registryDir: string,
  options?: { appVersion?: string },
): Promise<ImportedPlugin[]> {
  try {
    const pluginEntries = await readdir(registryDir, { withFileTypes: true })
    const importedPlugins: ImportedPlugin[] = []

    for (const pluginEntry of pluginEntries) {
      if (!pluginEntry.isDirectory()) {
        continue
      }

      const pluginVersionsDir = join(registryDir, pluginEntry.name)
      const versionEntries = await readdir(pluginVersionsDir, { withFileTypes: true })

      for (const versionEntry of versionEntries) {
        if (!versionEntry.isDirectory()) {
          continue
        }

        const importedPlugin = await readImportedPlugin(
          join(pluginVersionsDir, versionEntry.name),
          options?.appVersion,
        )
        if (importedPlugin) {
          importedPlugins.push(importedPlugin)
        }
      }
    }

    return importedPlugins.sort((left, right) => {
      if (left.manifest.id !== right.manifest.id) {
        return left.manifest.id.localeCompare(right.manifest.id)
      }

      return compareVersions(right.manifest.version, left.manifest.version)
    })
  } catch {
    return []
  }
}

/** 最小生命周期校验：install/verify 必须存在；check/prepare 可选。 */
function isPluginLifecycle(value: unknown): value is PluginLifecycle {
  if (typeof value !== 'object' || value === null) {
    return false
  }

  return 'install' in value && 'verify' in value
}

/**
 * 动态加载插件入口并返回生命周期对象。
 *
 * 优先使用注册目录中的副本，确保任务与导入时的代码一致；查询参数 `mtime`
 * 让同一路径内容更新后能够重新加载。模块可以默认导出生命周期，也可以直接
 * 导出具名对象，两种形态都支持。
 */
export async function loadPluginLifecycle(
  importedPlugin: ImportedPlugin,
): Promise<PluginLifecycle> {
  const entryPath = importedPlugin.storagePath
    ? join(importedPlugin.storagePath, importedPlugin.manifest.entry)
    : importedPlugin.entryPath
  const entryStat = await stat(entryPath)
  const moduleRef = `${pathToFileURL(entryPath).href}?mtime=${entryStat.mtimeMs}`
  const loadedModule = (await import(moduleRef)) as { default?: unknown }
  const pluginLifecycle = loadedModule.default ?? loadedModule

  if (!isPluginLifecycle(pluginLifecycle)) {
    throw new Error(
      `Imported plugin ${importedPlugin.manifest.id} does not export a valid lifecycle`,
    )
  }

  return pluginLifecycle
}
