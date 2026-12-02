/**
 * envPersistence 模块的单元测试。
 */

import { execFile, execFileSync } from 'node:child_process'
import { readFile, writeFile, mkdir, mkdtemp, realpath, rm } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

import type { EnvChange } from '../../src/main/core/contracts'
import {
  previewEnvChanges,
  applyEnvChanges,
  buildWindowsUserEnvScript,
  clearPersistedEnvKey,
  removeManagedEnvironment,
  buildWindowsRemoveEnvScript,
} from '../../src/main/core/envPersistence'

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>()
  return {
    ...actual,
    // execFileAsync 在带 options 时传 4 个参数，回调总是最后一个。
    execFile: vi.fn((...args: unknown[]) => {
      const callback = args[args.length - 1] as (...values: unknown[]) => void
      callback(null, '', '')
    }),
  }
})

// 未指定 target 的变更会写到主目录下的配置文件，所有用例都把主目录换成临时目录。
vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>()
  return { ...actual, homedir: vi.fn(() => actual.homedir()) }
})

let sandboxHome: string

beforeEach(async () => {
  sandboxHome = await realpath(await mkdtemp(join(tmpdir(), 'envsetup-home-')))
  vi.mocked(homedir).mockReturnValue(sandboxHome)
})

afterEach(async () => {
  await rm(sandboxHome, { recursive: true, force: true })
})

async function expectValidShell(file: string): Promise<void> {
  if (process.platform === 'win32') {
    return
  }

  expect(() => execFileSync('sh', ['-n', file], { stdio: 'pipe' })).not.toThrow()
}

function decodeEncodedCommand(args: string[]): string {
  const index = args.indexOf('-EncodedCommand')
  expect(index).toBeGreaterThan(-1)
  return Buffer.from(args[index + 1], 'base64').toString('utf16le')
}

function toBase64(value: string): string {
  return Buffer.from(value, 'utf8').toString('base64')
}

describe('Linux environment persistence', () => {
  it('writes and removes only the selected plugin block in Linux shell profiles', async () => {
    await writeFile(join(sandboxHome, '.bashrc'), '# existing user configuration\n')
    const changes: EnvChange[] = [
      { kind: 'env', key: 'JAVA_HOME', value: '/home/demo/jdk', scope: 'user', description: 'JDK' },
    ]
    const result = await applyEnvChanges({ changes, platform: 'linux', blockId: 'java-env' })
    expect(result.executionMode).toBe('real_run')
    for (const name of ['.bashrc', '.profile', '.zshrc']) {
      expect(await readFile(join(sandboxHome, name), 'utf8')).toContain('JAVA_HOME')
    }
    await expect(readFile(join(sandboxHome, '.bash_profile'))).rejects.toMatchObject({
      code: 'ENOENT',
    })
    await removeManagedEnvironment('java-env', changes, 'linux')
    expect((await readFile(join(sandboxHome, '.bashrc'), 'utf8')).trimEnd()).toBe(
      '# existing user configuration',
    )
  })
})

describe('previewEnvChanges', () => {
  it('counts env, path, and profile changes correctly', () => {
    const changes: EnvChange[] = [
      {
        kind: 'env',
        key: 'NODE_HOME',
        value: '/opt/node',
        scope: 'user',
        description: 'node home',
      },
      { kind: 'path', key: 'PATH', value: '/opt/node/bin', scope: 'user', description: 'node bin' },
      {
        kind: 'profile',
        key: 'nvm_init',
        value: 'source ~/.nvm/nvm.sh',
        scope: 'user',
        target: '~/.zshrc',
        description: 'nvm init',
      },
    ]

    const preview = previewEnvChanges(changes)

    expect(preview.envCount).toBe(1)
    expect(preview.pathCount).toBe(1)
    expect(preview.profileCount).toBe(1)
    expect(preview.targets).toEqual(['NODE_HOME', 'PATH', '~/.zshrc'])
  })

  it('deduplicates targets', () => {
    const changes: EnvChange[] = [
      { kind: 'env', key: 'A', value: '1', scope: 'user', target: '~/.zshrc', description: 'a' },
      { kind: 'env', key: 'B', value: '2', scope: 'user', target: '~/.zshrc', description: 'b' },
    ]

    const preview = previewEnvChanges(changes)

    expect(preview.targets).toEqual(['~/.zshrc'])
  })
})

describe('applyEnvChanges (darwin)', () => {
  let tempDir: string
  let profilePath: string

  beforeEach(async () => {
    tempDir = join(tmpdir(), `envsetup-test-${Date.now()}-${Math.random().toString(36).slice(2)}`)
    await mkdir(tempDir, { recursive: true })
    profilePath = join(tempDir, '.zshrc')
  })

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true })
  })

  it('writes managed block to profile file', async () => {
    await writeFile(profilePath, '# existing content\n', 'utf8')

    const changes: EnvChange[] = [
      {
        kind: 'env',
        key: 'NODE_HOME',
        value: '/opt/node',
        scope: 'user',
        target: profilePath,
        description: 'node',
      },
      {
        kind: 'path',
        key: 'PATH',
        value: '/opt/node/bin',
        scope: 'user',
        target: profilePath,
        description: 'path',
      },
    ]

    const result = await applyEnvChanges({ changes, platform: 'darwin' })

    expect(result.applied).toHaveLength(2)
    expect(result.skipped).toHaveLength(0)

    const content = await readFile(profilePath, 'utf8')
    expect(content).toContain('# envsetup: managed block:start')
    expect(content).toContain('export NODE_HOME="/opt/node"')
    expect(content).toContain('export PATH="/opt/node/bin:$PATH"')
    expect(content).toContain('# envsetup: managed block:end')
    expect(content).toContain('# existing content')
  })

  it('replaces existing managed block on re-apply', async () => {
    const initial = [
      '# existing content',
      '# envsetup: managed block:start',
      'export OLD="value"',
      '# envsetup: managed block:end',
      '',
    ].join('\n')
    await writeFile(profilePath, initial, 'utf8')

    const changes: EnvChange[] = [
      {
        kind: 'env',
        key: 'NEW_KEY',
        value: 'new_value',
        scope: 'user',
        target: profilePath,
        description: 'new',
      },
    ]

    const result = await applyEnvChanges({ changes, platform: 'darwin' })

    expect(result.applied).toHaveLength(1)

    const content = await readFile(profilePath, 'utf8')
    expect(content).not.toContain('export OLD="value"')
    expect(content).toContain('export NEW_KEY="new_value"')
    // Only one managed block
    const blockCount = (content.match(/managed block:start/g) ?? []).length
    expect(blockCount).toBe(1)
  })

  it('filters out session-scoped changes', async () => {
    const changes: EnvChange[] = [
      {
        kind: 'env',
        key: 'PERSIST',
        value: '1',
        scope: 'user',
        target: profilePath,
        description: 'persist',
      },
      {
        kind: 'env',
        key: 'TEMP',
        value: '2',
        scope: 'session',
        target: profilePath,
        description: 'temp',
      },
    ]

    const result = await applyEnvChanges({ changes, platform: 'darwin' })

    expect(result.applied).toHaveLength(1)
    expect(result.applied[0].key).toBe('PERSIST')
  })

  it('creates profile file if it does not exist', async () => {
    const newProfile = join(tempDir, '.new_profile')
    const changes: EnvChange[] = [
      {
        kind: 'env',
        key: 'FOO',
        value: 'bar',
        scope: 'user',
        target: newProfile,
        description: 'foo',
      },
    ]

    const result = await applyEnvChanges({ changes, platform: 'darwin' })

    expect(result.applied).toHaveLength(1)
    const content = await readFile(newProfile, 'utf8')
    expect(content).toContain('export FOO="bar"')
  })

  it('handles profile kind changes as raw lines', async () => {
    const changes: EnvChange[] = [
      {
        kind: 'profile',
        key: 'nvm_init',
        value: 'source ~/.nvm/nvm.sh',
        scope: 'user',
        target: profilePath,
        description: 'nvm',
      },
    ]

    const result = await applyEnvChanges({ changes, platform: 'darwin' })

    expect(result.applied).toHaveLength(1)
    const content = await readFile(profilePath, 'utf8')
    expect(content).toContain('source ~/.nvm/nvm.sh')
  })

  it('clears a specific persisted env key without disturbing other exports', async () => {
    await writeFile(
      profilePath,
      [
        'export JAVA_HOME="/Library/Java/JavaVirtualMachines/temurin"',
        'export PYTHON_HOME="/opt/python"',
        '# envsetup: managed block:start',
        'export JAVA_HOME="/tmp/java"',
        '# envsetup: managed block:end',
        '',
      ].join('\n'),
      'utf8',
    )

    await clearPersistedEnvKey({
      key: 'JAVA_HOME',
      platform: 'darwin',
      profileTargets: [profilePath],
    })

    const content = await readFile(profilePath, 'utf8')
    expect(content).not.toContain('JAVA_HOME')
    expect(content).toContain('export PYTHON_HOME="/opt/python"')
  })
})

describe('applyEnvChanges (darwin, per-plugin blocks)', () => {
  let tempDir: string
  let profilePath: string

  beforeEach(async () => {
    tempDir = join(tmpdir(), `envsetup-test-${Date.now()}-${Math.random().toString(36).slice(2)}`)
    await mkdir(tempDir, { recursive: true })
    profilePath = join(tempDir, '.zshrc')
  })

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true })
  })

  it('keeps blocks of other plugins when a later plugin applies its changes', async () => {
    await applyEnvChanges({
      changes: [
        {
          kind: 'env',
          key: 'npm_config_cache',
          value: '/opt/npm-cache',
          scope: 'user',
          target: profilePath,
          description: 'npm cache',
        },
      ],
      platform: 'darwin',
      blockId: 'node-env',
    })
    await applyEnvChanges({
      changes: [
        {
          kind: 'env',
          key: 'JAVA_HOME',
          value: '/opt/jdk-21',
          scope: 'user',
          target: profilePath,
          description: 'java home',
        },
      ],
      platform: 'darwin',
      blockId: 'java-env',
    })

    const content = await readFile(profilePath, 'utf8')
    expect(content).toContain('# envsetup: managed block[node-env]:start')
    expect(content).toContain('export npm_config_cache="/opt/npm-cache"')
    expect(content).toContain('# envsetup: managed block[java-env]:start')
    expect(content).toContain('export JAVA_HOME="/opt/jdk-21"')
    await expectValidShell(profilePath)
  })

  it('replaces the block of the same plugin in place and reports unchanged re-applies', async () => {
    const change = (value: string): EnvChange => ({
      kind: 'env',
      key: 'JAVA_HOME',
      value,
      scope: 'user',
      target: profilePath,
      description: 'java home',
    })
    await writeFile(profilePath, 'export BEFORE=1\n', 'utf8')

    await applyEnvChanges({
      changes: [change('/opt/jdk-17')],
      platform: 'darwin',
      blockId: 'java-env',
    })
    await writeFile(profilePath, `${await readFile(profilePath, 'utf8')}export AFTER=1\n`, 'utf8')
    await applyEnvChanges({
      changes: [change('/opt/jdk-21')],
      platform: 'darwin',
      blockId: 'java-env',
    })
    const unchanged = await applyEnvChanges({
      changes: [change('/opt/jdk-21')],
      platform: 'darwin',
      blockId: 'java-env',
    })

    const content = await readFile(profilePath, 'utf8')
    expect(content).not.toContain('/opt/jdk-17')
    expect(content.match(/managed block\[java-env\]:start/g)).toHaveLength(1)
    // 原地替换：块仍在 AFTER 之前，不会被挪到文件末尾。
    expect(content.indexOf('JAVA_HOME')).toBeLessThan(content.indexOf('export AFTER=1'))
    expect(unchanged.applied).toHaveLength(0)
    expect(unchanged.skipped).toHaveLength(1)
  })

  it('escapes values and expands a leading tilde through $HOME', async () => {
    await applyEnvChanges({
      changes: [
        {
          kind: 'env',
          key: 'TOOL_HOME',
          value: '/opt/a "b" $c `d`',
          scope: 'user',
          target: profilePath,
          description: 'tool home',
        },
        {
          kind: 'path',
          key: 'PATH',
          value: '~/.envsetup-data/toolchain/node/bin',
          scope: 'user',
          target: profilePath,
          description: 'path',
        },
      ],
      platform: 'darwin',
      blockId: 'node-env',
    })

    const content = await readFile(profilePath, 'utf8')
    expect(content).toContain('export TOOL_HOME="/opt/a \\"b\\" \\$c \\`d\\`"')
    expect(content).toContain('export PATH="$HOME/.envsetup-data/toolchain/node/bin:$PATH"')
    await expectValidShell(profilePath)

    if (process.platform !== 'win32') {
      const printed = execFileSync('sh', ['-c', `. "${profilePath}"; printf %s "$TOOL_HOME"`], {
        env: { HOME: sandboxHome, PATH: process.env.PATH ?? '' },
      }).toString()
      expect(printed).toBe('/opt/a "b" $c `d`')
    }
  })

  it('removes the legacy shared block once a plugin block supersedes it', async () => {
    await writeFile(
      profilePath,
      [
        '# envsetup: managed block:start',
        'export JAVA_HOME="/opt/jdk-21"',
        '# envsetup: managed block:end',
        '',
      ].join('\n'),
      'utf8',
    )

    await applyEnvChanges({
      changes: [
        {
          kind: 'env',
          key: 'JAVA_HOME',
          value: '/opt/jdk-21',
          scope: 'user',
          target: profilePath,
          description: 'java home',
        },
      ],
      platform: 'darwin',
      blockId: 'java-env',
    })

    const content = await readFile(profilePath, 'utf8')
    expect(content).not.toContain('# envsetup: managed block:start')
    expect(content.match(/export JAVA_HOME=/g)).toHaveLength(1)
  })

  it('keeps a legacy block that still holds settings of another plugin', async () => {
    await writeFile(
      profilePath,
      [
        '# envsetup: managed block:start',
        'export JAVA_HOME="/opt/jdk-21"',
        '# envsetup: managed block:end',
        '',
      ].join('\n'),
      'utf8',
    )

    await applyEnvChanges({
      changes: [
        {
          kind: 'env',
          key: 'npm_config_cache',
          value: '/opt/npm-cache',
          scope: 'user',
          target: profilePath,
          description: 'npm cache',
        },
      ],
      platform: 'darwin',
      blockId: 'node-env',
    })

    const content = await readFile(profilePath, 'utf8')
    expect(content).toContain('# envsetup: managed block:start')
    expect(content).toContain('export JAVA_HOME="/opt/jdk-21"')
    expect(content).toContain('export npm_config_cache="/opt/npm-cache"')
  })

  it('writes untargeted changes to both ~/.zshrc and ~/.bash_profile', async () => {
    const result = await applyEnvChanges({
      changes: [
        {
          kind: 'env',
          key: 'MAVEN_HOME',
          value: '/opt/maven',
          scope: 'user',
          description: 'maven home',
        },
      ],
      platform: 'darwin',
      blockId: 'maven-env',
    })

    expect(result.applied).toHaveLength(1)
    for (const fileName of ['.zshrc', '.bash_profile']) {
      const content = await readFile(join(sandboxHome, fileName), 'utf8')
      expect(content).toContain('export MAVEN_HOME="/opt/maven"')
    }
  })

  it('keeps ~/.profile in effect when creating ~/.bash_profile', async () => {
    await writeFile(join(sandboxHome, '.profile'), 'export FROM_PROFILE=1\n', 'utf8')

    await applyEnvChanges({
      changes: [
        {
          kind: 'env',
          key: 'MAVEN_HOME',
          value: '/opt/maven',
          scope: 'user',
          target: '~/.bash_profile',
          description: 'maven home',
        },
      ],
      platform: 'darwin',
      blockId: 'maven-env',
    })

    const bashProfile = join(sandboxHome, '.bash_profile')
    const content = await readFile(bashProfile, 'utf8')
    expect(content.split('\n')[0]).toBe('if [ -f "$HOME/.profile" ]; then . "$HOME/.profile"; fi')
    await expectValidShell(bashProfile)

    if (process.platform !== 'win32') {
      const printed = execFileSync('sh', ['-c', `. "${bashProfile}"; printf %s "$FROM_PROFILE"`], {
        env: { HOME: sandboxHome, PATH: process.env.PATH ?? '' },
      }).toString()
      expect(printed).toBe('1')
    }
  })

  it('returns a plan without touching files in dry-run mode', async () => {
    const result = await applyEnvChanges({
      changes: [
        {
          kind: 'env',
          key: 'MAVEN_HOME',
          value: '/opt/maven',
          scope: 'user',
          target: profilePath,
          description: 'maven home',
        },
      ],
      platform: 'darwin',
      blockId: 'maven-env',
      dryRun: true,
    })

    expect(result.executionMode).toBe('dry_run')
    expect(result.applied).toHaveLength(0)
    expect(result.planned).toHaveLength(1)
    expect(result.plannedTargets).toEqual([profilePath])
    await expect(readFile(profilePath, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('rejects values and targets that would corrupt the profile', async () => {
    const base: EnvChange = {
      kind: 'env',
      key: 'TOOL_HOME',
      value: '/opt/tool',
      scope: 'user',
      target: profilePath,
      description: 'tool',
    }

    await expect(
      applyEnvChanges({ changes: [{ ...base, value: '/opt/tool\nrm -rf ~' }], platform: 'darwin' }),
    ).rejects.toThrow(/single line/)
    await expect(
      applyEnvChanges({ changes: [{ ...base, key: 'BAD-KEY' }], platform: 'darwin' }),
    ).rejects.toThrow(/Invalid environment variable key/)
    await expect(
      applyEnvChanges({ changes: [{ ...base, key: 'PATH' }], platform: 'darwin' }),
    ).rejects.toThrow(/kind "path"/)
    await expect(
      applyEnvChanges({ changes: [{ ...base, target: '.zshrc' }], platform: 'darwin' }),
    ).rejects.toThrow(/Unsupported shell profile target/)
    await expect(
      applyEnvChanges({
        changes: [{ ...base, kind: 'profile', value: '# envsetup: managed block:end' }],
        platform: 'darwin',
      }),
    ).rejects.toThrow(/managed block markers/)
    await expect(
      applyEnvChanges({ changes: [base], platform: 'darwin', blockId: '../evil' }),
    ).rejects.toThrow(/Invalid managed block id/)
    await expect(readFile(profilePath, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('does not overwrite a profile that cannot be read', async () => {
    const unreadable = join(tempDir, 'profile-dir')
    await mkdir(unreadable)

    await expect(
      applyEnvChanges({
        changes: [
          {
            kind: 'env',
            key: 'TOOL_HOME',
            value: '/opt/tool',
            scope: 'user',
            target: unreadable,
            description: 'tool',
          },
        ],
        platform: 'darwin',
      }),
    ).rejects.toThrow()
  })

  it('clears an env key inside if/fi without leaving an empty body', async () => {
    await writeFile(
      profilePath,
      [
        'if [ -d "/opt/jdk-21" ]; then',
        '  export JAVA_HOME="/opt/jdk-21"',
        'fi',
        'export JAVA_HOME_FALLBACK="/opt/jdk-17"',
        '',
      ].join('\n'),
      'utf8',
    )

    await clearPersistedEnvKey({
      key: 'JAVA_HOME',
      platform: 'darwin',
      profileTargets: [profilePath],
    })

    const content = await readFile(profilePath, 'utf8')
    expect(content).toBe(
      [
        'if [ -d "/opt/jdk-21" ]; then',
        '  :',
        'fi',
        'export JAVA_HOME_FALLBACK="/opt/jdk-17"',
        '',
      ].join('\n'),
    )
    await expectValidShell(profilePath)
  })

  it('drops a per-plugin block that became empty after clearing', async () => {
    await writeFile(
      profilePath,
      [
        'export KEEP=1',
        '# envsetup: managed block[java-env]:start',
        'export JAVA_HOME="/opt/jdk-21"',
        '# envsetup: managed block[java-env]:end',
        '',
      ].join('\n'),
      'utf8',
    )

    await clearPersistedEnvKey({
      key: 'JAVA_HOME',
      platform: 'darwin',
      profileTargets: [profilePath],
    })

    expect(await readFile(profilePath, 'utf8')).toBe('export KEEP=1\n')
  })
})

describe('buildWindowsUserEnvScript', () => {
  it('merges PATH entries from the registry instead of replacing them', () => {
    const script = buildWindowsUserEnvScript([
      {
        kind: 'path',
        key: 'PATH',
        value: '%NVM_HOME%;%NVM_SYMLINK%',
        scope: 'user',
        description: 'nvm',
      },
      {
        kind: 'path',
        key: 'PATH',
        value: '%nvm_home%\\',
        scope: 'user',
        description: 'duplicate',
      },
    ])

    expect(script).not.toContain('setx')
    expect(script).toContain('DoNotExpandEnvironmentNames')
    expect(script).toContain(
      "$key.SetValue('Path', ($entries -join ';'), [Microsoft.Win32.RegistryValueKind]::ExpandString)",
    )
    expect(script).toContain(
      `$additions = @((ConvertFrom-EnvSetupBase64 '${toBase64('%NVM_HOME%')}'), (ConvertFrom-EnvSetupBase64 '${toBase64('%NVM_SYMLINK%')}'))`,
    )
    expect(script).toContain('SendMessageTimeout')
  })

  it('passes values through base64 so quotes cannot break out of the script', () => {
    const value = "C:\\Users\\o'brien\\tools"
    const script = buildWindowsUserEnvScript([
      { kind: 'env', key: 'TOOL_HOME', value, scope: 'user', description: 'tool' },
    ])

    expect(script).toContain(
      `Set-EnvSetupUserValue $key 'TOOL_HOME' (ConvertFrom-EnvSetupBase64 '${toBase64(value)}')`,
    )
    expect(script).not.toContain("o'brien")
    expect(script).not.toContain('$additions')
  })
})

describe('applyEnvChanges (win32)', () => {
  const mockedExecFile = vi.mocked(execFile)

  afterEach(() => {
    vi.clearAllMocks()
  })

  function lastPowerShellScript(): string {
    const call = mockedExecFile.mock.calls.at(-1)
    expect(call?.[0]).toBe('powershell')
    return decodeEncodedCommand(call?.[1] as string[])
  }

  it('writes env kind changes through the registry instead of setx', async () => {
    const changes: EnvChange[] = [
      {
        kind: 'env',
        key: 'NODE_HOME',
        value: 'C:\\nodejs',
        scope: 'user',
        description: 'node home',
      },
    ]

    const result = await applyEnvChanges({ changes, platform: 'win32' })

    expect(result.applied).toHaveLength(1)
    expect(result.applied[0].key).toBe('NODE_HOME')
    expect(mockedExecFile).toHaveBeenCalledTimes(1)
    expect(mockedExecFile.mock.calls[0][0]).toBe('powershell')
    expect(lastPowerShellScript()).toContain(
      `Set-EnvSetupUserValue $key 'NODE_HOME' (ConvertFrom-EnvSetupBase64 '${toBase64('C:\\nodejs')}')`,
    )
  })

  it('appends path kind changes to the existing user PATH', async () => {
    const changes: EnvChange[] = [
      {
        kind: 'path',
        key: 'PATH',
        value: 'C:\\nodejs\\bin',
        scope: 'user',
        description: 'node bin',
      },
    ]

    const result = await applyEnvChanges({ changes, platform: 'win32' })

    expect(result.applied).toHaveLength(1)
    expect(result.applied[0].kind).toBe('path')
    const script = lastPowerShellScript()
    expect(script).toContain(
      `$additions = @((ConvertFrom-EnvSetupBase64 '${toBase64('C:\\nodejs\\bin')}'))`,
    )
    expect(script).toContain("$candidates = @($additions) + @($current -split ';')")
  })

  it('skips profile kind changes on win32', async () => {
    const changes: EnvChange[] = [
      {
        kind: 'profile',
        key: 'nvm_init',
        value: 'source ~/.nvm/nvm.sh',
        scope: 'user',
        description: 'nvm init',
      },
    ]

    const result = await applyEnvChanges({ changes, platform: 'win32' })

    expect(result.applied).toHaveLength(0)
    expect(result.skipped).toHaveLength(1)
    expect(result.skipped[0].key).toBe('nvm_init')
    expect(mockedExecFile).not.toHaveBeenCalled()
  })

  it('filters out session-scoped changes on win32', async () => {
    const changes: EnvChange[] = [
      {
        kind: 'env',
        key: 'PERSIST',
        value: '1',
        scope: 'user',
        description: 'persist',
      },
      {
        kind: 'env',
        key: 'TEMP',
        value: '2',
        scope: 'session',
        description: 'temp',
      },
    ]

    const result = await applyEnvChanges({ changes, platform: 'win32' })

    expect(result.applied).toHaveLength(1)
    expect(result.applied[0].key).toBe('PERSIST')
    expect(mockedExecFile).toHaveBeenCalledTimes(1)
    const script = lastPowerShellScript()
    expect(script).toContain("Set-EnvSetupUserValue $key 'PERSIST'")
    expect(script).not.toContain("'TEMP'")
  })

  it('does not run PowerShell in dry-run mode', async () => {
    const result = await applyEnvChanges({
      changes: [{ kind: 'env', key: 'PERSIST', value: '1', scope: 'user', description: 'persist' }],
      platform: 'win32',
      dryRun: true,
    })

    expect(result.executionMode).toBe('dry_run')
    expect(result.planned).toHaveLength(1)
    expect(mockedExecFile).not.toHaveBeenCalled()
  })

  it('clears a persisted user env key via PowerShell on win32', async () => {
    await clearPersistedEnvKey({ key: 'JAVA_HOME', platform: 'win32' })

    expect(mockedExecFile).toHaveBeenCalledWith(
      'powershell',
      [
        '-NoProfile',
        '-ExecutionPolicy',
        'Bypass',
        '-Command',
        "[Environment]::SetEnvironmentVariable('JAVA_HOME', $null, 'User')",
      ],
      expect.any(Function),
    )
  })
})

describe('removing managed version environment settings', () => {
  it('removes only the chosen plugin block and leaves other tools and user settings intact', async () => {
    const node: EnvChange = {
      kind: 'env',
      key: 'NODE_HOME',
      value: '/tmp/node',
      scope: 'user',
      description: '',
    }
    const java: EnvChange = {
      kind: 'env',
      key: 'JAVA_HOME',
      value: '/tmp/java',
      scope: 'user',
      description: '',
    }
    await writeFile(join(sandboxHome, '.zshrc'), 'export USER_CUSTOM=kept\n')
    await applyEnvChanges({
      changes: [node],
      platform: 'darwin',
      blockId: 'node-env',
      dryRun: false,
    })
    await applyEnvChanges({
      changes: [java],
      platform: 'darwin',
      blockId: 'java-env',
      dryRun: false,
    })
    await removeManagedEnvironment('node-env', [node], 'darwin')
    const profile = await readFile(join(sandboxHome, '.zshrc'), 'utf8')
    expect(profile).not.toContain('NODE_HOME')
    expect(profile).toContain('JAVA_HOME')
    expect(profile).toContain('export USER_CUSTOM=kept')
    await expectValidShell(join(sandboxHome, '.zshrc'))
  })
  it('removes exact Windows values without expanding or changing the registry value kind', () => {
    const script = buildWindowsRemoveEnvScript([
      { kind: 'path', key: 'PATH', value: '%USERPROFILE%\\node', scope: 'user', description: '' },
    ])
    expect(script).toContain('DoNotExpandEnvironmentNames')
    expect(script).toContain("GetValueKind('Path')")
    expect(script).toContain('SendMessageTimeout')
    expect(script).not.toContain('setx')
  })
})
