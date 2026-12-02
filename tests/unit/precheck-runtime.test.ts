/**
 * precheck-runtime 模块的单元测试。
 */

import { chmod, mkdir, mkdtemp, realpath, rm } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { NetworkCheckResult, ResolvedTemplate } from '../../src/main/core/contracts'
import {
  buildRuntimePrecheckInput,
  isWritablePath,
  runPrecheck,
} from '../../src/main/core/precheck'

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>()
  return { ...actual, homedir: vi.fn(() => actual.homedir()) }
})

vi.mock('../../src/main/core/environment', () => ({
  detectTemplateEnvironments: vi.fn(async () => []),
  findExecutable: vi.fn(async () => '/bin/bash'),
}))

vi.mock('../../src/main/core/networkCheck', () => ({
  runTemplateNetworkChecks: vi.fn(async () => []),
  collectTemplateDownloadArtifacts: vi.fn(() => []),
}))

function makeNodeTemplate(): ResolvedTemplate {
  return {
    id: 'node-template',
    name: { 'zh-CN': 'Node 模板', en: 'Node Template' },
    version: '0.1.0',
    platforms: ['darwin', 'win32'],
    description: { 'zh-CN': '描述', en: 'Description' },
    plugins: [{ pluginId: 'node-env', version: '0.1.0' }],
    defaults: {},
    overrides: {},
    checks: ['node'],
    fields: {},
  }
}

describe('buildRuntimePrecheckInput', () => {
  beforeEach(async () => {
    const networkCheckMod = await import('../../src/main/core/networkCheck')
    vi.mocked(networkCheckMod.runTemplateNetworkChecks).mockReset()
  })

  it('accepts Linux x64 and blocks Linux arm64 while retaining the actual platform', async () => {
    const originalPlatform = process.platform
    const originalArch = process.arch
    const network = await import('../../src/main/core/networkCheck')
    try {
      Object.defineProperty(process, 'platform', { value: 'linux' })
      Object.defineProperty(process, 'arch', { value: 'x64' })
      vi.mocked(network.runTemplateNetworkChecks).mockResolvedValue([])
      const template = { ...makeNodeTemplate(), platforms: ['linux' as const] }
      const supported = await buildRuntimePrecheckInput(template, {})
      expect(supported).toMatchObject({ platformSupported: true, archSupported: true })
      expect(network.collectTemplateDownloadArtifacts).toHaveBeenCalledWith(
        template,
        {},
        expect.objectContaining({ platform: 'linux' }),
      )
      Object.defineProperty(process, 'arch', { value: 'arm64' })
      expect(await buildRuntimePrecheckInput(template, {})).toMatchObject({
        platformSupported: true,
        archSupported: false,
      })
    } finally {
      Object.defineProperty(process, 'platform', { value: originalPlatform })
      Object.defineProperty(process, 'arch', { value: originalArch })
    }
  })

  it('carries network probe details into precheck input and blocks when one site is unreachable', async () => {
    const checks: NetworkCheckResult[] = [
      {
        id: 'nvm:https://github.com/nvm-sh/nvm/archive/refs/tags/v0.40.4.tar.gz',
        tool: 'nvm',
        kind: 'archive',
        host: 'github.com',
        url: 'https://github.com/nvm-sh/nvm/archive/refs/tags/v0.40.4.tar.gz',
        reachable: true,
        durationMs: 42,
        statusCode: 200,
      },
      {
        id: 'node:https://nodejs.org/dist',
        tool: 'node',
        kind: 'mirror',
        host: 'nodejs.org',
        url: 'https://nodejs.org/dist',
        reachable: false,
        durationMs: 120,
        error: 'connect ETIMEDOUT',
      },
    ]

    const networkCheckMod = await import('../../src/main/core/networkCheck')
    vi.mocked(networkCheckMod.runTemplateNetworkChecks).mockResolvedValueOnce(checks)

    const input = await buildRuntimePrecheckInput(makeNodeTemplate(), {
      'node.nodeManager': 'nvm',
      'node.nodeVersion': '20.11.1',
      'node.installRootDir': '/tmp/toolchain',
      'node.npmCacheDir': '/tmp/npm-cache',
      'node.npmGlobalPrefix': '/tmp/npm-global',
    })

    expect(input.networkAvailable).toBe(false)
    expect(input.networkChecks).toEqual(checks)

    const result = await runPrecheck(input, 'zh-CN')

    expect(result.level).toBe('block')
    expect(result.items.some((item) => item.code === 'NETWORK_UNAVAILABLE')).toBe(true)
    expect(result.networkChecks).toEqual(checks)
  })
})

describe('isWritablePath', () => {
  let sandboxHome: string

  beforeEach(async () => {
    sandboxHome = await realpath(await mkdtemp(join(tmpdir(), 'envsetup-precheck-home-')))
    vi.mocked(homedir).mockReturnValue(sandboxHome)
  })

  afterEach(async () => {
    vi.mocked(homedir).mockReset()
    await chmod(sandboxHome, 0o700).catch(() => undefined)
    await rm(sandboxHome, { recursive: true, force: true })
  })

  it('resolves tilde and relative paths against the home directory', async () => {
    await expect(isWritablePath('~/.envsetup-data/toolchain/node')).resolves.toBe(true)
    await expect(isWritablePath('./.envsetup-data/toolchain/node')).resolves.toBe(true)
  })

  // root 用户和 Windows 上 access(W_OK) 不受目录权限位限制，无法构造只读目录。
  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'reports a read-only home as not writable even when the working directory is writable',
    async () => {
      const readOnlyHome = join(sandboxHome, 'readonly-home')
      await mkdir(readOnlyHome)
      await chmod(readOnlyHome, 0o500)
      vi.mocked(homedir).mockReturnValue(readOnlyHome)

      try {
        await expect(isWritablePath('./.envsetup-data/toolchain')).resolves.toBe(false)
      } finally {
        await chmod(readOnlyHome, 0o700)
      }
    },
  )

  it('falls back to checking the home directory when the template declares no paths', async () => {
    const template = { ...makeNodeTemplate(), plugins: [] }
    const input = await buildRuntimePrecheckInput(template, {})
    expect(input.writable).toBe(true)
  })
})
