/**
 * 插件 manifest 校验边界与注册表加载的单元测试。
 *
 * 不解压 zip，只验证版本范围/平台/入口扩展名的拒绝路径、注册表排序与
 * 坏目录跳过，以及动态加载时对默认导出与具名导出的兼容。
 */
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { constants } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'
import packageJson from '../../package.json'
import type { PluginManifest } from '../../src/main/core/contracts'
import {
  importPluginFromDirectory,
  listImportedPluginsFromRegistry,
  loadPluginLifecycle,
  validatePluginManifest,
} from '../../src/main/core/plugin'

const tempDirs: string[] = []
const appVersion = packageJson.version
const originalPlatform = process.platform

/** 插件只声明支持 macOS/Windows；在其他宿主上按 macOS 验证校验逻辑。 */
function useSupportedPlatform(): void {
  Object.defineProperty(process, 'platform', { value: 'darwin' })
}

function validManifest(overrides: Partial<Record<string, unknown>> = {}): PluginManifest {
  return {
    id: 'acme-env',
    name: { 'zh-CN': 'Acme 环境', en: 'Acme Environment' },
    version: '1.2.3',
    mainAppVersion: `^${appVersion}`,
    platforms: ['darwin', 'win32'],
    permissions: ['download'],
    parameters: {},
    dependencies: [],
    entry: 'index.mjs',
    ...overrides,
  } as PluginManifest
}

async function createPluginDir(manifest: unknown, entrySource = 'export default {}') {
  const dir = await mkdtemp(join(tmpdir(), 'envsetup-registry-plugin-'))
  tempDirs.push(dir)
  await writeFile(join(dir, 'manifest.json'), JSON.stringify(manifest), 'utf8')
  await writeFile(join(dir, 'index.mjs'), entrySource, 'utf8')
  return dir
}

afterEach(async () => {
  Object.defineProperty(process, 'platform', { value: originalPlatform })
  vi.restoreAllMocks()
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

describe('validatePluginManifest', () => {
  it('accepts a manifest that matches the running app version and platform', () => {
    expect(validatePluginManifest(validManifest(), appVersion, 'darwin')).toMatchObject({
      id: 'acme-env',
      version: '1.2.3',
    })
  })

  it.each([
    ['id', ''],
    ['name', 42],
    ['version', 'not-semver'],
    ['mainAppVersion', '^99.0.0'],
    ['platforms', ['linux']],
    ['platforms', []],
    ['permissions', 'download'],
    ['parameters', []],
    ['dependencies', {}],
  ] as const)('rejects an invalid %s field', (field, value) => {
    expect(() =>
      validatePluginManifest(validManifest({ [field]: value }), appVersion, 'darwin'),
    ).toThrow()
  })

  it('rejects a manifest that does not include the current platform', () => {
    expect(() =>
      validatePluginManifest(validManifest({ platforms: ['win32'] }), appVersion, 'darwin'),
    ).toThrow('does not support darwin')
  })

  it.each([
    ['*', '1.0.0', true],
    ['', '0.2.4', true],
    ['0.2.4', '0.2.4', true],
    ['0.2.4', '0.2.5', false],
    ['^0.2.4', '0.2.4', true],
    ['^0.2.4', '0.2.9', true],
    ['^0.2.4', '0.3.0', true],
    ['^0.2.4', '0.1.9', false],
    ['^0.2.4', '1.0.0', false],
    ['^1.2.3', 'not-semver', false],
    ['garbage', '1.2.3', false],
  ])('version range %j against %j -> %s', (range, version, accepted) => {
    const attempt = () =>
      validatePluginManifest(validManifest({ mainAppVersion: range }), version, 'darwin')
    if (accepted) expect(attempt).not.toThrow()
    else expect(attempt).toThrow('incompatible')
  })

  it('rejects non-object manifests', () => {
    expect(() => validatePluginManifest(null)).toThrow('must be an object')
    expect(() => validatePluginManifest('manifest')).toThrow('must be an object')
  })
})

describe('importPluginFromDirectory', () => {
  it('rejects a file path and a missing entry file', async () => {
    useSupportedPlatform()
    const dir = await createPluginDir(validManifest())
    const filePath = join(dir, 'index.mjs')
    await expect(importPluginFromDirectory(filePath)).rejects.toThrow('must be a directory')
    const missingEntryDir = await createPluginDir(validManifest({ entry: 'missing.mjs' }))
    await expect(importPluginFromDirectory(missingEntryDir)).rejects.toThrow()
  })

  it('rejects TypeScript entries before any code can be loaded', async () => {
    useSupportedPlatform()
    const dir = await createPluginDir(validManifest({ entry: 'index.ts' }))
    await writeFile(join(dir, 'index.ts'), 'export default 1', 'utf8')
    await expect(importPluginFromDirectory(dir)).rejects.toThrow('JavaScript entry')
  })

  it('copies the plugin into the versioned registry directory', async () => {
    useSupportedPlatform()
    const dir = await createPluginDir(validManifest())
    const registryDir = await mkdtemp(join(tmpdir(), 'envsetup-registry-'))
    tempDirs.push(registryDir)
    const imported = await importPluginFromDirectory(dir, { registryDir, platform: 'darwin' })
    expect(imported.storagePath).toBe(join(registryDir, 'acme-env', '1.2.3'))
    expect(imported.entryPath).toBe(join(dir, 'index.mjs'))
    await expect(
      access(join(registryDir, 'acme-env', '1.2.3', 'manifest.json'), constants.F_OK),
    ).resolves.toBeUndefined()
  })
})

describe('registry', () => {
  it('skips broken directories and sorts by plugin id then descending version', async () => {
    useSupportedPlatform()
    const registryDir = await mkdtemp(join(tmpdir(), 'envsetup-registry-'))
    tempDirs.push(registryDir)
    const older = await createPluginDir(validManifest({ version: '1.0.0' }))
    const newer = await createPluginDir(validManifest({ version: '1.1.0' }))
    const other = await createPluginDir(validManifest({ id: 'zzz-env', version: '0.1.0' }))
    const copy = async (source: string, id: string, version: string) => {
      await mkdir(join(registryDir, id, version), { recursive: true })
      await writeFile(
        join(registryDir, id, version, 'manifest.json'),
        await readFile(join(source, 'manifest.json'), 'utf8'),
        'utf8',
      )
      await writeFile(
        join(registryDir, id, version, 'index.mjs'),
        await readFile(join(source, 'index.mjs'), 'utf8'),
        'utf8',
      )
    }
    await copy(older, 'acme-env', '1.0.0')
    await copy(newer, 'acme-env', '1.1.0')
    await copy(other, 'zzz-env', '0.1.0')
    // 损坏目录与无关文件应被跳过，而不是使整个列表为空。
    await mkdir(join(registryDir, 'broken', '1.0.0'), { recursive: true })
    await writeFile(join(registryDir, 'README.md'), 'not a plugin', 'utf8')
    await writeFile(join(registryDir, 'acme-env', 'notes.txt'), '', 'utf8')

    const plugins = await listImportedPluginsFromRegistry(registryDir, { appVersion })

    expect(plugins.map((plugin) => [plugin.manifest.id, plugin.manifest.version])).toEqual([
      ['acme-env', '1.1.0'],
      ['acme-env', '1.0.0'],
      ['zzz-env', '0.1.0'],
    ])
    expect(plugins.every((plugin) => plugin.storagePath)).toBe(true)
  })

  it('returns an empty list for a missing registry instead of throwing', async () => {
    await expect(
      listImportedPluginsFromRegistry(join(tmpdir(), 'envsetup-missing-registry')),
    ).resolves.toEqual([])
  })
})

describe('loadPluginLifecycle', () => {
  it('loads both default-export and named-export lifecycles', async () => {
    useSupportedPlatform()
    const dir = await createPluginDir(
      validManifest(),
      'export default { install: () => ({}), verify: () => ({}) }',
    )
    const imported = await importPluginFromDirectory(dir, { platform: 'darwin' })
    const lifecycle = await loadPluginLifecycle({ ...imported, storagePath: dir })
    expect(typeof lifecycle.install).toBe('function')
    expect(typeof lifecycle.verify).toBe('function')

    const namedDir = await createPluginDir(
      validManifest({ id: 'named-env' }),
      'export const install = () => ({}); export const verify = () => ({})',
    )
    const namedImported = await importPluginFromDirectory(namedDir, { platform: 'darwin' })
    const named = await loadPluginLifecycle({ ...namedImported, storagePath: namedDir })
    expect(typeof named.install).toBe('function')
    expect(typeof named.verify).toBe('function')
  })

  it('rejects a module that does not export a lifecycle', async () => {
    useSupportedPlatform()
    const dir = await createPluginDir(validManifest({ id: 'empty-env' }), 'export default 42')
    const imported = await importPluginFromDirectory(dir, { platform: 'darwin' })
    await expect(loadPluginLifecycle({ ...imported, storagePath: dir })).rejects.toThrow(
      'does not export a valid lifecycle',
    )
  })
})
