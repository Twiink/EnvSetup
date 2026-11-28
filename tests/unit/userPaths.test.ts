/**
 * userPaths 模块的单元测试。
 */

import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

import { describe, expect, it } from 'vitest'

import type { ResolvedTemplate } from '../../src/main/core/contracts'
import {
  resolveTemplatePathDefaults,
  resolveTemplatePathValues,
  resolveUserPath,
} from '../../src/main/core/userPaths'

function makeTemplate(): ResolvedTemplate {
  return {
    id: 'node-template',
    name: 'Node',
    version: '0.1.0',
    platforms: ['darwin', 'win32'],
    description: 'Node',
    plugins: [{ pluginId: 'node-env', version: '0.1.0' }],
    defaults: {
      'node.nodeManager': 'nvm',
      'node.installRootDir': '~/.envsetup-data/toolchain/node',
      'node.npmCacheDir': './.envsetup-data/npm-cache',
    },
    overrides: {},
    checks: [],
    fields: {
      'node.nodeManager': {
        key: 'node.nodeManager',
        value: 'nvm',
        type: 'enum',
        editable: true,
        required: true,
      },
      'node.installRootDir': {
        key: 'node.installRootDir',
        value: '~/.envsetup-data/toolchain/node',
        type: 'path',
        editable: true,
        required: true,
      },
      'node.npmCacheDir': {
        key: 'node.npmCacheDir',
        value: './.envsetup-data/npm-cache',
        type: 'path',
        editable: true,
        required: true,
      },
    },
  }
}

describe('resolveUserPath', () => {
  it('expands a leading tilde to the home directory', () => {
    const homeDir = resolve('/home/demo')
    expect(resolveUserPath('~', homeDir)).toBe(homeDir)
    expect(resolveUserPath('~/.envsetup-data/toolchain', '/home/demo')).toBe(
      resolve('/home/demo', '.envsetup-data/toolchain'),
    )
  })

  it('resolves relative paths against the home directory instead of the working directory', () => {
    expect(resolveUserPath('./.envsetup-data/toolchain', '/home/demo')).toBe(
      resolve('/home/demo', '.envsetup-data/toolchain'),
    )
    expect(resolveUserPath('tools', '/home/demo')).toBe(resolve('/home/demo', 'tools'))
  })

  it('keeps absolute paths and trims surrounding whitespace', () => {
    const absolute = resolve('/opt/envsetup/toolchain')
    expect(resolveUserPath(`  ${absolute}  `, '/home/demo')).toBe(absolute)
  })

  it('uses the real home directory by default', () => {
    expect(resolveUserPath('~/tools')).toBe(join(homedir(), 'tools'))
  })
})

describe('resolveTemplatePathValues', () => {
  it('only rewrites non-empty path fields', () => {
    const resolved = resolveTemplatePathValues(makeTemplate(), {
      'node.nodeManager': 'nvm',
      'node.installRootDir': '~/custom/toolchain',
      'node.npmCacheDir': '',
      unrelated: './keep-me',
    })

    expect(resolved).toEqual({
      'node.nodeManager': 'nvm',
      'node.installRootDir': join(homedir(), 'custom', 'toolchain'),
      'node.npmCacheDir': '',
      unrelated: './keep-me',
    })
  })

  it('does not mutate the input values', () => {
    const values = { 'node.installRootDir': '~/custom/toolchain' }
    resolveTemplatePathValues(makeTemplate(), values)
    expect(values['node.installRootDir']).toBe('~/custom/toolchain')
  })
})

describe('resolveTemplatePathDefaults', () => {
  it('shows absolute default paths in both defaults and fields', () => {
    const template = resolveTemplatePathDefaults(makeTemplate())
    const expectedRoot = join(homedir(), '.envsetup-data', 'toolchain', 'node')
    const expectedCache = join(homedir(), '.envsetup-data', 'npm-cache')

    expect(template.defaults['node.installRootDir']).toBe(expectedRoot)
    expect(template.fields['node.installRootDir'].value).toBe(expectedRoot)
    expect(template.fields['node.npmCacheDir'].value).toBe(expectedCache)
    expect(template.fields['node.nodeManager'].value).toBe('nvm')
  })
})
