/**
 * environment 模块的单元测试。
 */

import { execFileSync } from 'node:child_process'
import { mkdtempSync, realpathSync } from 'node:fs'
import { access, chmod, mkdtemp, mkdir, readFile, realpath, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// 清理会改写主目录下的 shell 配置；测试替换 process.env 后 HOME 不再影响 os.homedir()，
// 所以直接 mock homedir，保证每个用例都只碰临时主目录。
vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>()
  return { ...actual, homedir: vi.fn(() => actual.homedir()) }
})

vi.mock('../../src/main/core/envPersistence', () => ({
  clearPersistedEnvKey: vi.fn(async () => undefined),
}))

// 清理命令一律走 mock，测试只断言生成了哪些命令，不在本机执行。
vi.mock('../../src/main/core/elevation', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/main/core/elevation')>()
  return {
    ...actual,
    executePlatformCommandWithElevationFallback: vi.fn(async () => ({
      stdout: '',
      stderr: '',
      elevated: false,
    })),
  }
})

import { executePlatformCommandWithElevationFallback } from '../../src/main/core/elevation'
import {
  cleanShellProfileContent,
  cleanupDetectedEnvironments,
  cleanupDetectedEnvironment,
  collectCleanupTrackedPaths,
  detectTemplateEnvironments,
  isCleanupAllowedPath,
  parseShellAssignedValue,
} from '../../src/main/core/environment'
import { buildNvmInitSnippet } from '../../src/main/core/platform'
import { resolveTemplate } from '../../src/main/core/template'

const originalEnv = { ...process.env }
const originalPlatform = process.platform

function setPlatform(platform: NodeJS.Platform): void {
  Object.defineProperty(process, 'platform', { value: platform })
}

async function createFile(filePath: string, content = '#!/bin/sh\nexit 0\n'): Promise<string> {
  await mkdir(dirname(filePath), { recursive: true })
  await writeFile(filePath, content, 'utf8')
  await chmod(filePath, 0o755)
  return filePath
}

let sandboxHome = ''

async function useSandboxHome(): Promise<string> {
  return sandboxHome
}

beforeEach(() => {
  sandboxHome = realpathSync(mkdtempSync(join(tmpdir(), 'envsetup-home-')))
  vi.mocked(homedir).mockReturnValue(sandboxHome)
})

afterEach(() => {
  setPlatform(originalPlatform)
  process.env = { ...originalEnv }
  vi.restoreAllMocks()
  vi.mocked(executePlatformCommandWithElevationFallback).mockClear()
})

it.skipIf(originalPlatform !== 'win32')(
  'removes Scoop Redis without deleting shared shims or the package manager',
  async () => {
    const scoopRoot = join(sandboxHome, 'scoop')
    const shimDir = join(scoopRoot, 'shims')
    const redisAppDir = join(scoopRoot, 'apps', 'redis')
    const redisShim = await createFile(join(shimDir, 'redis-server.exe'))
    const scoopShim = await createFile(join(shimDir, 'scoop.cmd'))
    const otherShim = await createFile(join(shimDir, 'git.cmd'))
    await mkdir(redisAppDir, { recursive: true })
    process.env.SCOOP = scoopRoot
    const detection = {
      id: `redis:runtime_executable:PATH:${redisShim}`,
      tool: 'redis' as const,
      kind: 'runtime_executable' as const,
      path: redisShim,
      source: 'PATH',
      cleanupSupported: true,
      cleanupPath: redisShim,
    }

    expect(await collectCleanupTrackedPaths([detection])).not.toContain(shimDir)
    const result = await cleanupDetectedEnvironment(detection)

    expect(result.plannedRemovePaths).not.toContain(shimDir)
    expect(result.executedCommands?.join('\n')).toContain('uninstall redis')
    expect(result.executedCommands?.join('\n')).not.toContain('msiexec')
    await expect(access(scoopShim)).resolves.toBeUndefined()
    await expect(access(otherShim)).resolves.toBeUndefined()
    await expect(access(redisShim)).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(access(redisAppDir)).rejects.toMatchObject({ code: 'ENOENT' })
    expect(process.env.SCOOP).toBe(scoopRoot)
  },
)

describe('environment detection', () => {
  it.skipIf(originalPlatform !== 'linux')(
    'only marks the system Git executable for apt cleanup when the package method is selected',
    async () => {
      process.env.PATH = '/usr/bin'
      const template = resolveTemplate({
        id: 'git-template',
        name: { 'zh-CN': 'Git', en: 'Git' },
        version: '0.1.0',
        platforms: ['linux'],
        description: { 'zh-CN': 'Git', en: 'Git' },
        plugins: [{ pluginId: 'git-env', version: '0.1.0' }],
        defaults: {},
        overrides: {},
        checks: ['git'],
      })
      const direct = await detectTemplateEnvironments(template, { 'git.gitManager': 'git' })
      expect(direct.find((item) => item.path === '/usr/bin/git')).toMatchObject({
        source: 'PATH',
        cleanupSupported: false,
      })
      const packaged = await detectTemplateEnvironments(template, {
        'git.gitManager': 'package',
      })
      const detection = packaged.find((item) => item.path === '/usr/bin/git')!
      expect(detection).toMatchObject({ source: 'apt', cleanupSupported: true })
      expect(detection.id).toContain(':apt:')
      expect(await collectCleanupTrackedPaths([detection])).toEqual([])
      const plan = await cleanupDetectedEnvironment(detection, { dryRun: true })
      expect(plan.plannedRemovePaths).toEqual([])
      expect(plan.plannedCommands?.join('\n')).toContain("remove 'git'")
      expect(executePlatformCommandWithElevationFallback).not.toHaveBeenCalled()
    },
  )

  it('detects node-managed roots from template values and current env vars', async () => {
    const installRootDir = await mkdtemp(join(tmpdir(), 'envsetup-node-'))
    process.env.NVM_DIR = await mkdtemp(join(tmpdir(), 'envsetup-nvm-'))

    const template = resolveTemplate({
      id: 'node-template',
      name: { 'zh-CN': 'Node.js 开发环境', en: 'Node.js Environment' },
      version: '0.1.0',
      platforms: ['darwin'],
      description: { 'zh-CN': '前端', en: 'Node.js' },
      plugins: [{ pluginId: 'node-env', version: '0.1.0' }],
      defaults: { 'node.installRootDir': installRootDir },
      overrides: {
        'node.installRootDir': { editable: true, type: 'path' },
      },
      checks: ['node'],
    })

    const detections = await detectTemplateEnvironments(template, {
      'node.installRootDir': installRootDir,
      'node.nodeManager': 'nvm',
    })

    expect(detections.some((detection) => detection.kind === 'managed_root')).toBe(true)
    expect(detections.some((detection) => detection.source === 'NVM_DIR')).toBe(true)
  })

  it('detects java and python placeholder environments', async () => {
    process.env.JAVA_HOME = await mkdtemp(join(tmpdir(), 'envsetup-java-'))
    process.env.VIRTUAL_ENV = await mkdtemp(join(tmpdir(), 'envsetup-venv-'))

    const javaTemplate = resolveTemplate({
      id: 'java-template',
      name: { 'zh-CN': 'Java', en: 'Java' },
      version: '0.1.0',
      platforms: ['darwin'],
      description: { 'zh-CN': 'Java', en: 'Java' },
      plugins: [],
      defaults: {},
      overrides: {},
      checks: ['java'],
    })

    const pythonTemplate = resolveTemplate({
      id: 'python-template',
      name: { 'zh-CN': 'Python', en: 'Python' },
      version: '0.1.0',
      platforms: ['darwin'],
      description: { 'zh-CN': 'Python', en: 'Python' },
      plugins: [],
      defaults: {},
      overrides: {},
      checks: ['python'],
    })

    await expect(detectTemplateEnvironments(javaTemplate, {})).resolves.toEqual(
      expect.arrayContaining([expect.objectContaining({ tool: 'java', source: 'JAVA_HOME' })]),
    )
    await expect(detectTemplateEnvironments(pythonTemplate, {})).resolves.toEqual(
      expect.arrayContaining([expect.objectContaining({ tool: 'python', source: 'VIRTUAL_ENV' })]),
    )
  })

  it('cleans user-owned detection roots and clears session env vars', async () => {
    const cleanupPath = await mkdtemp(join(tmpdir(), 'envsetup-clean-'))
    const cleanupRealPath = await realpath(cleanupPath)
    await mkdir(join(cleanupPath, 'bin'), { recursive: true })
    await writeFile(join(cleanupPath, 'bin', 'python'), '', 'utf8')
    process.env.PYENV_ROOT = cleanupPath

    const result = await cleanupDetectedEnvironment({
      id: 'python:manager_root:PYENV_ROOT:test',
      tool: 'python',
      kind: 'manager_root',
      path: cleanupPath,
      source: 'PYENV_ROOT',
      cleanupSupported: true,
      cleanupPath,
      cleanupEnvKey: 'PYENV_ROOT',
    })

    expect(result.removedPath).toBe(cleanupRealPath)
    expect(process.env.PYENV_ROOT).toBeUndefined()
  })

  it('refuses to clean system directories but allows dedicated install directories', () => {
    setPlatform('darwin')
    expect(isCleanupAllowedPath('/usr/bin/git')).toBe(false)
    expect(isCleanupAllowedPath('/usr')).toBe(false)
    expect(isCleanupAllowedPath('/Library/Java/JavaVirtualMachines/temurin')).toBe(true)
    expect(isCleanupAllowedPath('/')).toBe(false)
  })

  it('clears env key even when the detected path is protected', async () => {
    const protectedPath =
      process.platform === 'win32'
        ? 'C:\\Program Files\\Java\\jdk-21'
        : '/Library/Java/JavaVirtualMachines/jdk-21'
    process.env.JAVA_HOME = protectedPath

    const result = await cleanupDetectedEnvironment({
      id: `java:runtime_home:JAVA_HOME:${protectedPath}`,
      tool: 'java',
      kind: 'runtime_home',
      path: protectedPath,
      source: 'JAVA_HOME',
      cleanupSupported: true,
      cleanupPath: protectedPath,
      cleanupEnvKey: 'JAVA_HOME',
    })

    expect(result.removedPath).toBeUndefined()
    expect(result.clearedEnvKey).toBe('JAVA_HOME')
    expect(process.env.JAVA_HOME).toBeUndefined()
  })

  it('detects NVM_HOME (nvm-windows) when env var is set', async () => {
    const nvmHome = await mkdtemp(join(tmpdir(), 'envsetup-nvmhome-'))
    process.env.NVM_HOME = nvmHome

    const template = resolveTemplate({
      id: 'node-template',
      name: { 'zh-CN': '前端', en: 'Node.js' },
      version: '0.1.0',
      platforms: ['darwin', 'win32'],
      description: { 'zh-CN': '前端', en: 'Node.js' },
      plugins: [{ pluginId: 'node-env', version: '0.1.0' }],
      defaults: {},
      overrides: {},
      checks: ['node'],
    })

    const detections = await detectTemplateEnvironments(template, {})
    expect(detections.some((d) => d.source === 'NVM_HOME')).toBe(true)
  })

  it('detects npm_config_prefix when env var is set', async () => {
    const globalPrefix = await mkdtemp(join(tmpdir(), 'envsetup-npmprefix-'))
    process.env.npm_config_prefix = globalPrefix

    const template = resolveTemplate({
      id: 'node-template',
      name: { 'zh-CN': '前端', en: 'Node.js' },
      version: '0.1.0',
      platforms: ['darwin'],
      description: { 'zh-CN': '前端', en: 'Node.js' },
      plugins: [{ pluginId: 'node-env', version: '0.1.0' }],
      defaults: {},
      overrides: {},
      checks: ['node'],
    })

    const detections = await detectTemplateEnvironments(template, {})
    expect(detections.some((d) => d.source === 'npm_config_prefix')).toBe(true)
  })

  it('detects git executable and managed root for git template', async () => {
    const installRootDir = await mkdtemp(join(tmpdir(), 'envsetup-git-'))
    await mkdir(join(installRootDir, 'git'))

    const template = resolveTemplate({
      id: 'git-template',
      name: { 'zh-CN': 'Git', en: 'Git' },
      version: '0.1.0',
      platforms: ['darwin', 'win32'],
      description: { 'zh-CN': 'Git', en: 'Git' },
      plugins: [{ pluginId: 'git-env', version: '0.1.0' }],
      defaults: { 'git.installRootDir': installRootDir },
      overrides: {},
      checks: ['git'],
    })

    const detections = await detectTemplateEnvironments(template, {
      'git.installRootDir': installRootDir,
      'git.gitManager': 'git',
    })

    expect(detections.some((d) => d.tool === 'git' && d.source === 'git.installRootDir')).toBe(true)
    expect(detections.some((d) => d.tool === 'git' && d.source === 'PATH')).toBe(true)
  })

  it('detects mysql and redis runtime homes from env vars', async () => {
    process.env.MYSQL_HOME = await mkdtemp(join(tmpdir(), 'envsetup-mysql-'))
    process.env.REDIS_HOME = await mkdtemp(join(tmpdir(), 'envsetup-redis-'))

    const mysqlTemplate = resolveTemplate({
      id: 'mysql-template',
      name: { 'zh-CN': 'MySQL', en: 'MySQL' },
      version: '0.1.0',
      platforms: ['darwin', 'win32'],
      description: { 'zh-CN': 'MySQL', en: 'MySQL' },
      plugins: [],
      defaults: {},
      overrides: {},
      checks: ['mysql'],
    })

    const redisTemplate = resolveTemplate({
      id: 'redis-template',
      name: { 'zh-CN': 'Redis', en: 'Redis' },
      version: '0.1.0',
      platforms: ['darwin', 'win32'],
      description: { 'zh-CN': 'Redis', en: 'Redis' },
      plugins: [],
      defaults: {},
      overrides: {},
      checks: ['redis'],
    })

    await expect(detectTemplateEnvironments(mysqlTemplate, {})).resolves.toEqual(
      expect.arrayContaining([expect.objectContaining({ tool: 'mysql', source: 'MYSQL_HOME' })]),
    )
    await expect(detectTemplateEnvironments(redisTemplate, {})).resolves.toEqual(
      expect.arrayContaining([expect.objectContaining({ tool: 'redis', source: 'REDIS_HOME' })]),
    )
  })

  it('associates database data only with the binaries that own that instance', async () => {
    const installRoot = join(sandboxHome, 'programs')
    const mysqlRoot = join(installRoot, 'mysql')
    const serverPath = await createFile(join(mysqlRoot, 'bin', 'mysqld'))
    const clientPath = await createFile(join(mysqlRoot, 'bin', 'mysql'))
    const otherRoot = join(sandboxHome, 'another-mysql')
    await createFile(join(otherRoot, 'bin', 'mysql'))
    process.env.MYSQL_HOME = otherRoot
    const dataDir = join(sandboxHome, 'database')
    await mkdir(dataDir)
    await writeFile(
      join(dataDir, '.envsetup-service.json'),
      JSON.stringify({
        tool: 'mysql',
        dataDir,
        serverPath,
        clientPath,
        port: 13306,
        configPath: join(dataDir, 'my.cnf'),
        clientConfigPath: join(dataDir, 'credentials', 'client.cnf'),
      }),
    )
    const template = resolveTemplate({
      id: 'mysql-template',
      name: { 'zh-CN': 'MySQL', en: 'MySQL' },
      version: '0.1.0',
      platforms: ['darwin', 'win32'],
      description: { 'zh-CN': 'MySQL', en: 'MySQL' },
      plugins: [],
      defaults: {},
      overrides: {},
      checks: ['mysql'],
    })
    const detections = await detectTemplateEnvironments(template, {
      'mysql.mysqlManager': 'mysql',
      'mysql.installRootDir': installRoot,
      'mysql.dataDir': dataDir,
    })
    expect(detections.find((entry) => entry.path === mysqlRoot)?.serviceDataDir).toBe(dataDir)
    expect(detections.find((entry) => entry.source === 'MYSQL_HOME')).toMatchObject({
      path: otherRoot,
    })
    expect(
      detections.find((entry) => entry.source === 'MYSQL_HOME')?.serviceDataDir,
    ).toBeUndefined()
    expect(detections.find((entry) => entry.source === 'mysql.dataDir')?.path).toBe(dataDir)
  })

  it('detects maven executable on PATH and marks it cleanup-supported', async () => {
    const fakeBinDir = await mkdtemp(join(tmpdir(), 'envsetup-maven-bin-'))
    const fakeMvn = join(fakeBinDir, process.platform === 'win32' ? 'mvn.cmd' : 'mvn')
    await writeFile(
      fakeMvn,
      process.platform === 'win32' ? '@echo off\r\nexit /b 0\r\n' : '#!/bin/sh\nexit 0\n',
      'utf8',
    )
    if (process.platform !== 'win32') {
      await chmod(fakeMvn, 0o755)
    }

    process.env.PATH = `${fakeBinDir}${delimiter}${originalEnv.PATH ?? ''}`

    const template = resolveTemplate({
      id: 'maven-template',
      name: { 'zh-CN': 'Maven', en: 'Maven' },
      version: '0.1.0',
      platforms: ['darwin', 'win32'],
      description: { 'zh-CN': 'Maven', en: 'Maven' },
      plugins: [],
      defaults: {},
      overrides: {},
      checks: ['maven'],
    })

    const detections = await detectTemplateEnvironments(template, {})
    expect(
      detections.find(
        (detection) => detection.kind === 'runtime_executable' && detection.path === fakeMvn,
      ),
    ).toEqual(
      expect.objectContaining({
        tool: 'maven',
        cleanupSupported: true,
        cleanupPath: fakeMvn,
      }),
    )
  })

  it('detects the Scoop-managed Maven root on win32', async () => {
    if (process.platform !== 'win32') {
      return
    }

    const scoopRoot = await mkdtemp(join(tmpdir(), 'envsetup-scoop-maven-'))
    const mavenAppDir = join(scoopRoot, 'apps', 'maven')
    await mkdir(mavenAppDir, { recursive: true })
    process.env.SCOOP = scoopRoot

    const template = resolveTemplate({
      id: 'maven-template',
      name: { 'zh-CN': 'Maven', en: 'Maven' },
      version: '0.1.0',
      platforms: ['win32'],
      description: { 'zh-CN': 'Maven', en: 'Maven' },
      plugins: [],
      defaults: {},
      overrides: {},
      checks: ['maven'],
    })

    const detections = await detectTemplateEnvironments(template, {})
    const scoopDetection = detections.find((detection) => detection.source === 'SCOOP')

    expect(scoopDetection).toEqual(
      expect.objectContaining({
        tool: 'maven',
        path: mavenAppDir,
        cleanupSupported: true,
        cleanupPath: mavenAppDir,
      }),
    )
  })

  it('narrows SCOOP detection to the git app directory when present', async () => {
    const scoopRoot = await mkdtemp(join(tmpdir(), 'envsetup-scoop-'))
    const gitAppDir = join(scoopRoot, 'apps', 'git')
    await mkdir(gitAppDir, { recursive: true })
    process.env.SCOOP = scoopRoot

    const template = resolveTemplate({
      id: 'git-template',
      name: { 'zh-CN': 'Git', en: 'Git' },
      version: '0.1.0',
      platforms: ['win32'],
      description: { 'zh-CN': 'Git', en: 'Git' },
      plugins: [],
      defaults: {},
      overrides: {},
      checks: ['git'],
    })

    const detections = await detectTemplateEnvironments(template, {})
    const scoopDetection = detections.find((detection) => detection.source === 'SCOOP')

    expect(scoopDetection?.path).toBe(gitAppDir)
    expect(scoopDetection?.cleanupEnvKey).toBeUndefined()
  })

  it('marks env-backed detections as cleanup-supported even when the path is protected', async () => {
    process.env.JAVA_HOME =
      process.platform === 'win32'
        ? 'C:\\Program Files\\Java\\jdk-21'
        : '/Library/Java/JavaVirtualMachines/jdk-21'

    const template = resolveTemplate({
      id: 'java-template',
      name: { 'zh-CN': 'Java', en: 'Java' },
      version: '0.1.0',
      platforms: ['darwin', 'win32'],
      description: { 'zh-CN': 'Java', en: 'Java' },
      plugins: [],
      defaults: {},
      overrides: {},
      checks: ['java'],
    })

    const detections = await detectTemplateEnvironments(template, {})
    const javaHomeDetection = detections.find((d) => d.source === 'JAVA_HOME')

    expect(javaHomeDetection?.cleanupSupported).toBe(true)
  })

  it('marks runtime executables as cleanup-supported for java and git', async () => {
    const fakeBinDir = await mkdtemp(join(tmpdir(), 'envsetup-bin-'))
    const fakeJava = join(fakeBinDir, 'java')
    const fakeGit = join(fakeBinDir, 'git')
    await writeFile(fakeJava, '#!/bin/sh\nexit 0\n', 'utf8')
    await writeFile(fakeGit, '#!/bin/sh\nexit 0\n', 'utf8')
    await chmod(fakeJava, 0o755)
    await chmod(fakeGit, 0o755)

    process.env.PATH = `${fakeBinDir}${delimiter}${originalEnv.PATH ?? ''}`

    const javaTemplate = resolveTemplate({
      id: 'java-template',
      name: { 'zh-CN': 'Java', en: 'Java' },
      version: '0.1.0',
      platforms: ['darwin'],
      description: { 'zh-CN': 'Java', en: 'Java' },
      plugins: [],
      defaults: {},
      overrides: {},
      checks: ['java'],
    })

    const gitTemplate = resolveTemplate({
      id: 'git-template',
      name: { 'zh-CN': 'Git', en: 'Git' },
      version: '0.1.0',
      platforms: ['darwin'],
      description: { 'zh-CN': 'Git', en: 'Git' },
      plugins: [],
      defaults: {},
      overrides: {},
      checks: ['git'],
    })

    const javaDetections = await detectTemplateEnvironments(javaTemplate, {})
    const gitDetections = await detectTemplateEnvironments(gitTemplate, {})

    expect(
      javaDetections.find(
        (detection) => detection.kind === 'runtime_executable' && detection.path === fakeJava,
      ),
    ).toEqual(
      expect.objectContaining({
        cleanupSupported: true,
        cleanupPath: fakeJava,
      }),
    )
    expect(
      gitDetections.find(
        (detection) => detection.kind === 'runtime_executable' && detection.path === fakeGit,
      ),
    ).toEqual(
      expect.objectContaining({
        cleanupSupported: true,
        cleanupPath: fakeGit,
      }),
    )
  })

  it('treats jenv shim java as cleanup-supported runtime executable', async () => {
    const jenvRoot = await mkdtemp(join(tmpdir(), 'envsetup-jenv-'))
    const shimDir = join(jenvRoot, '.jenv', 'shims')
    const fakeJava = join(shimDir, 'java')
    await mkdir(shimDir, { recursive: true })
    await writeFile(fakeJava, '#!/bin/sh\nexit 0\n', 'utf8')
    await chmod(fakeJava, 0o755)

    process.env.PATH = `${shimDir}${delimiter}${originalEnv.PATH ?? ''}`

    const javaTemplate = resolveTemplate({
      id: 'java-template',
      name: { 'zh-CN': 'Java', en: 'Java' },
      version: '0.1.0',
      platforms: ['darwin'],
      description: { 'zh-CN': 'Java', en: 'Java' },
      plugins: [],
      defaults: {},
      overrides: {},
      checks: ['java'],
    })

    const detections = await detectTemplateEnvironments(javaTemplate, {})
    expect(
      detections.find(
        (detection) => detection.kind === 'runtime_executable' && detection.path === fakeJava,
      ),
    ).toEqual(
      expect.objectContaining({
        cleanupSupported: true,
        cleanupPath: fakeJava,
      }),
    )
  })

  it('removes runtime executable files when no manager-specific uninstall is available', async () => {
    const fakeBinDir = await mkdtemp(join(tmpdir(), 'envsetup-exec-clean-'))
    const fakeGit = join(fakeBinDir, 'git')
    await writeFile(fakeGit, '#!/bin/sh\nexit 0\n', 'utf8')
    await chmod(fakeGit, 0o755)
    const fakeGitRealPath = await realpath(fakeGit)

    const result = await cleanupDetectedEnvironment({
      id: `git:runtime_executable:PATH:${fakeGit}`,
      tool: 'git',
      kind: 'runtime_executable',
      path: fakeGit,
      source: 'PATH',
      cleanupSupported: true,
      cleanupPath: fakeGit,
    })

    expect(result.removedPath).toBe(fakeGitRealPath)
    await expect(access(fakeGit)).rejects.toThrow()
  })

  it('collects cleanup tracked paths from manager-specific plans', async () => {
    const sdkmanDir = await mkdtemp(join(tmpdir(), 'envsetup-sdkman-'))
    const candidatesDir = join(sdkmanDir, 'candidates', 'java')
    await mkdir(candidatesDir, { recursive: true })

    const trackedPaths = await collectCleanupTrackedPaths([
      {
        id: `java:manager_root:SDKMAN_DIR:${candidatesDir}`,
        tool: 'java',
        kind: 'manager_root',
        path: candidatesDir,
        source: 'SDKMAN_DIR',
        cleanupSupported: true,
        cleanupPath: candidatesDir,
        cleanupEnvKey: 'SDKMAN_DIR',
      },
    ])

    expect(trackedPaths).toEqual([await realpath(candidatesDir)])
  })

  it('aggregates batch cleanup results and errors', async () => {
    const cleanupPath = await mkdtemp(join(tmpdir(), 'envsetup-clean-batch-'))
    process.env.PYENV_ROOT = cleanupPath

    const result = await cleanupDetectedEnvironments([
      {
        id: 'python:manager_root:PYENV_ROOT:test',
        tool: 'python',
        kind: 'manager_root',
        path: cleanupPath,
        source: 'PYENV_ROOT',
        cleanupSupported: true,
        cleanupPath,
        cleanupEnvKey: 'PYENV_ROOT',
      },
      {
        id: 'java:runtime_executable:PATH:/usr/bin/java',
        tool: 'java',
        kind: 'runtime_executable',
        path: process.platform === 'win32' ? 'C:\\Windows\\System32\\java.exe' : '/usr/bin/java',
        source: 'PATH',
        cleanupSupported: false,
      },
    ])

    expect(result.results).toHaveLength(1)
    expect(result.errors).toHaveLength(1)
    expect(result.results[0].detectionId).toBe('python:manager_root:PYENV_ROOT:test')
  })

  it('clears MAVEN_HOME and M2_HOME for maven runtime-home detections', async () => {
    const mavenHome = await mkdtemp(join(tmpdir(), 'envsetup-maven-home-'))
    process.env.MAVEN_HOME = mavenHome
    process.env.M2_HOME = mavenHome

    const mavenHomeResult = await cleanupDetectedEnvironment({
      id: `maven:runtime_home:MAVEN_HOME:${mavenHome}`,
      tool: 'maven',
      kind: 'runtime_home',
      path: mavenHome,
      source: 'MAVEN_HOME',
      cleanupSupported: true,
      cleanupPath: mavenHome,
      cleanupEnvKey: 'MAVEN_HOME',
    })

    const m2HomeResult = await cleanupDetectedEnvironment({
      id: `maven:runtime_home:M2_HOME:${mavenHome}`,
      tool: 'maven',
      kind: 'runtime_home',
      path: mavenHome,
      source: 'M2_HOME',
      cleanupSupported: true,
      cleanupPath: mavenHome,
      cleanupEnvKey: 'M2_HOME',
    })

    expect(mavenHomeResult.clearedEnvKey).toBe('MAVEN_HOME')
    expect(m2HomeResult.clearedEnvKey).toBe('M2_HOME')
    expect(process.env.MAVEN_HOME).toBeUndefined()
    expect(process.env.M2_HOME).toBeUndefined()
  })
})

describe.skipIf(process.platform === 'win32')('cleanup safety', () => {
  it('uninstalls Homebrew formulas through brew instead of deleting the prefix', async () => {
    setPlatform('darwin')
    const prefix = await realpath(await mkdtemp(join(tmpdir(), 'envsetup-brew-')))
    await createFile(join(prefix, 'bin', 'brew'))
    const gitPath = await createFile(join(prefix, 'Cellar', 'git', '2.47.1', 'bin', 'git'))

    const result = await cleanupDetectedEnvironment(
      {
        id: `git:runtime_executable:PATH:${gitPath}`,
        tool: 'git',
        kind: 'runtime_executable',
        path: gitPath,
        source: 'PATH',
        cleanupSupported: true,
        cleanupPath: gitPath,
      },
      { dryRun: true },
    )

    expect(result.executionMode).toBe('dry_run')
    expect(result.plannedRemovePaths).toEqual([])
    expect(result.plannedCommands).toHaveLength(1)
    expect(result.plannedCommands?.[0]).toContain("uninstall --formula 'git'")
    expect(result.plannedCommands?.[0]).toContain(join(prefix, 'bin', 'brew'))
    expect(executePlatformCommandWithElevationFallback).not.toHaveBeenCalled()
  })

  it('does not treat system binaries as Homebrew installs on macOS', async () => {
    setPlatform('darwin')

    await expect(
      cleanupDetectedEnvironment(
        {
          id: 'git:runtime_executable:PATH:/usr/bin/git',
          tool: 'git',
          kind: 'runtime_executable',
          path: '/usr/bin/git',
          source: 'PATH',
          cleanupSupported: true,
          cleanupPath: '/usr/bin/git',
        },
        { dryRun: true },
      ),
    ).rejects.toThrow('Cleanup is not supported')
    expect(executePlatformCommandWithElevationFallback).not.toHaveBeenCalled()
  })

  it('removes only the executable when the inferred install root is the home directory', async () => {
    setPlatform('darwin')
    const home = await useSandboxHome()
    const mvnPath = await createFile(join(home, 'bin', 'mvn'))

    const result = await cleanupDetectedEnvironment(
      {
        id: `maven:runtime_executable:PATH:${mvnPath}`,
        tool: 'maven',
        kind: 'runtime_executable',
        path: mvnPath,
        source: 'PATH',
        cleanupSupported: true,
        cleanupPath: mvnPath,
      },
      { dryRun: true },
    )

    expect(result.plannedRemovePaths).toEqual([mvnPath])
    expect(result.plannedCommands).toEqual([])
  })

  it('removes the conda init block without touching unrelated profile lines', async () => {
    const home = await useSandboxHome()
    const condaRoot = join(home, 'miniconda3')
    const pythonPath = await createFile(join(condaRoot, 'bin', 'python'))
    const zshrc = join(home, '.zshrc')
    await writeFile(
      zshrc,
      [
        'export EDITOR=vim',
        "alias docs='open https://docs.anaconda.com'",
        '# >>> conda initialize >>>',
        `__conda_setup="$('${condaRoot}/bin/conda' 'shell.zsh' 'hook' 2> /dev/null)"`,
        'if [ $? -eq 0 ]; then',
        '    eval "$__conda_setup"',
        'else',
        `    if [ -f "${condaRoot}/etc/profile.d/conda.sh" ]; then`,
        `        . "${condaRoot}/etc/profile.d/conda.sh"`,
        '    else',
        `        export PATH="${condaRoot}/bin:$PATH"`,
        '    fi',
        'fi',
        'unset __conda_setup',
        '# <<< conda initialize <<<',
        'export AFTER=1',
        '',
      ].join('\n'),
      'utf8',
    )

    const result = await cleanupDetectedEnvironment({
      id: `python:runtime_executable:PATH:${pythonPath}`,
      tool: 'python',
      kind: 'runtime_executable',
      path: pythonPath,
      source: 'PATH',
      cleanupSupported: true,
      cleanupPath: pythonPath,
    })

    const content = await readFile(zshrc, 'utf8')
    expect(result.removedPath).toBe(condaRoot)
    expect(content).toBe(
      [
        'export EDITOR=vim',
        "alias docs='open https://docs.anaconda.com'",
        'export AFTER=1',
        '',
      ].join('\n'),
    )
    expect(() => execFileSync('sh', ['-n', zshrc], { stdio: 'pipe' })).not.toThrow()
    await expect(access(condaRoot)).rejects.toThrow()
  })

  it('keeps conda itself when cleaning a nested conda env', async () => {
    const home = await useSandboxHome()
    const condaRoot = join(home, 'miniconda3')
    const envDir = join(condaRoot, 'envs', 'py312')
    await createFile(join(condaRoot, 'bin', 'conda'))
    await createFile(join(envDir, 'bin', 'python'))
    process.env.CONDA_PREFIX = envDir
    const zshrc = join(home, '.zshrc')
    const profile = [
      '# >>> conda initialize >>>',
      `eval "$('${condaRoot}/bin/conda' 'shell.zsh' 'hook')"`,
      '# <<< conda initialize <<<',
      'conda activate py312',
      '',
    ].join('\n')
    await writeFile(zshrc, profile, 'utf8')

    await cleanupDetectedEnvironment({
      id: `python:virtual_env:CONDA_PREFIX:${envDir}`,
      tool: 'python',
      kind: 'virtual_env',
      path: envDir,
      source: 'CONDA_PREFIX',
      cleanupSupported: true,
      cleanupPath: envDir,
      cleanupEnvKey: 'CONDA_PREFIX',
    })

    const executed = vi
      .mocked(executePlatformCommandWithElevationFallback)
      .mock.calls.map(([command]) => command)
    expect(executed).toHaveLength(1)
    expect(executed[0]).toContain(`'${condaRoot}/bin/conda'`)
    expect(executed[0]).toContain('env remove -y --prefix')
    expect(await readFile(zshrc, 'utf8')).toBe(profile)
    await expect(access(envDir)).rejects.toThrow()
    await expect(access(join(condaRoot, 'bin'))).resolves.toBeUndefined()
  })

  it('matches $HOME and ~ spellings of a removed path in shell profiles', async () => {
    const home = await useSandboxHome()
    const content = [
      'export PATH="$HOME/.nvm/bin:$PATH"',
      'export PATH="${HOME}/.nvm-tools/bin:$PATH"',
      'source ~/.nvm/nvm.sh',
      'export KEEP=1',
    ].join('\n')

    expect(cleanShellProfileContent(content, { substrings: [join(home, '.nvm')] })).toBe(
      ['export PATH="${HOME}/.nvm-tools/bin:$PATH"', 'export KEEP=1'].join('\n'),
    )
  })

  it.skipIf(process.platform === 'win32')(
    'finds and removes an nvm root written with escaped characters by EnvSetup',
    async () => {
      const home = await useSandboxHome()
      delete process.env.NVM_DIR
      delete process.env.NVM_HOME
      const nvmDir = join(home, 'tools $x "y"', 'nvm')
      await createFile(join(nvmDir, 'nvm.sh'))
      const zshrc = join(home, '.zshrc')
      await writeFile(zshrc, `export KEEP=1\n${buildNvmInitSnippet(nvmDir)}\n`, 'utf8')

      const result = await cleanupDetectedEnvironment({
        id: `node:manager_root:NVM_DIR:${nvmDir}`,
        tool: 'node',
        kind: 'manager_root',
        path: nvmDir,
        source: 'NVM_DIR',
        cleanupSupported: true,
        cleanupPath: nvmDir,
        cleanupEnvKey: 'NVM_DIR',
      })

      const content = await readFile(zshrc, 'utf8')
      expect(result.removedPath).toBe(nvmDir)
      expect(content).toContain('export KEEP=1')
      expect(content).not.toContain('NVM_DIR=')
      expect(content).not.toContain('nvm.sh')
      expect(() => execFileSync('sh', ['-n', zshrc], { stdio: 'pipe' })).not.toThrow()
      await expect(access(nvmDir)).rejects.toThrow()
    },
  )

  it('ignores protected paths and short substrings when cleaning profiles', () => {
    const content = ['export PATH="/usr/local/bin:$PATH"', 'alias g=git', 'export KEEP=1'].join(
      '\n',
    )

    expect(cleanShellProfileContent(content, { substrings: ['/usr/local', 'git', '/usr'] })).toBe(
      content,
    )
  })
})

describe('parseShellAssignedValue', () => {
  it('unescapes double-quoted values and expands a leading $HOME', async () => {
    const home = await useSandboxHome()

    expect(parseShellAssignedValue('"/opt/a \\"b\\" \\$c \\`d\\` \\\\e"')).toBe(
      '/opt/a "b" $c `d` \\e',
    )
    expect(parseShellAssignedValue('"$HOME/.envsetup-data/toolchain"')).toBe(
      `${home}/.envsetup-data/toolchain`,
    )
    expect(parseShellAssignedValue('"${HOME}/tools"')).toBe(`${home}/tools`)
    // 转义过的 `$HOME` 是字面量，不展开。
    expect(parseShellAssignedValue('"\\$HOME/tools"')).toBe('$HOME/tools')
  })

  it('reads single-quoted and unquoted values', async () => {
    const home = await useSandboxHome()

    expect(parseShellAssignedValue("'/opt/$literal'")).toBe('/opt/$literal')
    expect(parseShellAssignedValue('~/tools # comment')).toBe(`${home}/tools`)
    expect(parseShellAssignedValue('/opt/tool; export OTHER=1')).toBe('/opt/tool')
    expect(parseShellAssignedValue('/opt/my\\ tool')).toBe('/opt/my tool')
  })

  it('rejects values whose quotes are not closed on the same line', () => {
    expect(parseShellAssignedValue('"/opt/tool')).toBeUndefined()
    expect(parseShellAssignedValue("'/opt/tool")).toBeUndefined()
  })
})
