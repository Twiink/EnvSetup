/**
 * 覆盖 GitHub Actions 真实安装、清理、重装与回滚矩阵。
 */

import { execFile } from 'node:child_process'
import { constants } from 'node:fs'
import { access, lstat, mkdir, rm } from 'node:fs/promises'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import type {
  AppPlatform,
  DetectedEnvironment,
  EnvChange,
  PluginInstallResult,
  PluginLifecycle,
  Primitive,
  ResolvedTemplate,
} from '../../src/main/core/contracts'
import {
  cleanupDetectedEnvironments,
  collectCleanupTrackedPaths,
  detectTemplateEnvironments,
} from '../../src/main/core/environment'
import { applyEnvChanges } from '../../src/main/core/envPersistence'
import { collectPluginInstallPaths } from '../../src/main/core/installTracking'
import { inspectInstalledPackage } from '../../src/main/core/packageInstall'
import { executeRollback } from '../../src/main/core/rollback'
import { createSnapshot, loadSnapshot, updateSnapshotMeta } from '../../src/main/core/snapshot'
import { createTask, executeTask } from '../../src/main/core/task'
import { inferTemplateFieldPrefix, loadTemplatesFromDirectory } from '../../src/main/core/template'
import gitEnvPlugin from '../../src/main/plugins/gitEnvPlugin'
import javaEnvPlugin from '../../src/main/plugins/javaEnvPlugin'
import mavenEnvPlugin from '../../src/main/plugins/mavenEnvPlugin'
import mysqlEnvPlugin from '../../src/main/plugins/mysqlEnvPlugin'
import nodeEnvPlugin from '../../src/main/plugins/nodeEnvPlugin'
import pythonEnvPlugin from '../../src/main/plugins/pythonEnvPlugin'
import redisEnvPlugin from '../../src/main/plugins/redisEnvPlugin'
import { resolvePythonInstallPaths, resolveJavaInstallPaths } from '../../src/main/core/platform'
import { preserveRealInstallLogs } from './realInstallDiagnostics'

const execFileAsync = promisify(execFile)
const isRealRun = process.env.ENVSETUP_REAL_RUN === '1'
const isCi = process.env.CI === 'true'
const isMac = process.platform === 'darwin'
const isWindows = process.platform === 'win32'
const isLinux = process.platform === 'linux'
const platform: AppPlatform = process.platform as AppPlatform
const originalEnv = { ...process.env }

let suiteDir: string
let sharedDownloadCacheDir: string
let sharedExtractedCacheDir: string
let tmpDir: string
let tasksDir: string
let snapshotsDir: string
let homeDir: string
let templatesById = new Map<string, ResolvedTemplate>()
const cleanupHookTimeout = isWindows ? 300_000 : 30_000

function selectCiVersion(
  tool: 'node' | 'java' | 'python' | 'git' | 'mysql' | 'redis' | 'maven',
  fallback: string,
): string {
  return process.env.ENVSETUP_CI_TOOL === tool && process.env.ENVSETUP_CI_VERSION
    ? process.env.ENVSETUP_CI_VERSION
    : fallback
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function resolveVersionSeries(version: string, segments = 2): string {
  return version.split('.').slice(0, segments).join('.')
}

function resolveMysqlHomebrewFormula(version?: string): string {
  return version ? `mysql@${resolveVersionSeries(version)}` : 'mysql'
}

function resolveRedisHomebrewFormula(): string {
  return 'redis'
}

function resolveMavenHomebrewFormula(): string {
  return 'maven'
}

const nodeTestVersion = selectCiVersion('node', '20.20.1')
const javaTestVersion = selectCiVersion('java', '21.0.6+7')
const normalizedJavaTestVersion = javaTestVersion.replace(/\+.*/u, '')
const pythonTestVersion = selectCiVersion('python', '3.12.10')
const gitTestVersion = selectCiVersion('git', isMac ? '2.33.0' : isLinux ? '2.51.1' : '2.49.1')
const mysqlTestVersion = selectCiVersion('mysql', '8.4.8')
const redisTestVersion = selectCiVersion('redis', '7.4.7')
const mavenTestVersion = selectCiVersion('maven', '3.9.11')
// Package-manager flows below do not expose every patch version distinctly in CI, so we run them
// on one representative matrix version and keep the other jobs focused on versioned direct installs.
const representativeCiGitScoopVersion = '2.50.1'
const representativeCiMysqlPackageVersion = '8.4.8'
const representativeCiRedisPackageVersion = '7.4.7'
const representativeCiMavenPackageVersion = '3.9.11'

type RealCycleCase = {
  name: string
  tool: 'node' | 'java' | 'python' | 'git' | 'mysql' | 'redis' | 'maven'
  pluginId:
    | 'node-env'
    | 'java-env'
    | 'python-env'
    | 'git-env'
    | 'mysql-env'
    | 'redis-env'
    | 'maven-env'
  plugin: PluginLifecycle
  templateId: string
  buildParams: (installRootDir: string) => Record<string, string>
  verifyPattern: RegExp
  ciVersionGate?: string
  expectInstallRootAfterInstall?: boolean
  verifyInstalledState?: () => Promise<void>
  verifyRolledBackState?: () => Promise<void>
}

function withSharedCaches(params: Record<string, string>): Record<string, string> {
  return {
    ...params,
    downloadCacheDir: sharedDownloadCacheDir,
    extractedCacheDir: sharedExtractedCacheDir,
  }
}

const allRealCycleCases: RealCycleCase[] = [
  {
    name: 'Node.js direct',
    tool: 'node',
    pluginId: 'node-env',
    plugin: nodeEnvPlugin,
    templateId: 'node-template',
    buildParams: (installRootDir) =>
      withSharedCaches({
        installRootDir,
        nodeManager: 'node',
        nodeVersion: nodeTestVersion,
        npmCacheDir: join(installRootDir, 'npm-cache'),
        npmGlobalPrefix: join(installRootDir, 'npm-global'),
      }),
    verifyPattern: new RegExp(`v${escapeRegExp(nodeTestVersion)}\\b`, 'i'),
  },
  {
    name: 'Node.js nvm',
    tool: 'node',
    pluginId: 'node-env',
    plugin: nodeEnvPlugin,
    templateId: 'node-template',
    buildParams: (installRootDir) =>
      withSharedCaches({
        installRootDir,
        nodeManager: 'nvm',
        nodeVersion: nodeTestVersion,
        npmCacheDir: join(installRootDir, 'npm-cache'),
        npmGlobalPrefix: join(installRootDir, 'npm-global'),
      }),
    verifyPattern: new RegExp(`v${escapeRegExp(nodeTestVersion)}\\b`, 'i'),
  },
  {
    name: 'Java JDK',
    tool: 'java',
    pluginId: 'java-env',
    plugin: javaEnvPlugin,
    templateId: 'java-template',
    buildParams: (installRootDir) =>
      withSharedCaches({
        installRootDir,
        javaManager: 'jdk',
        javaVersion: javaTestVersion,
      }),
    verifyPattern: new RegExp(escapeRegExp(normalizedJavaTestVersion), 'i'),
  },
  {
    name: 'Java SDKMAN',
    tool: 'java',
    pluginId: 'java-env',
    plugin: javaEnvPlugin,
    templateId: 'java-template',
    buildParams: (installRootDir) =>
      withSharedCaches({
        installRootDir,
        javaManager: 'sdkman',
        javaVersion: javaTestVersion,
      }),
    verifyPattern: new RegExp(escapeRegExp(normalizedJavaTestVersion), 'i'),
  },
  {
    name: 'Python direct',
    tool: 'python',
    pluginId: 'python-env',
    plugin: pythonEnvPlugin,
    templateId: 'python-template',
    buildParams: (installRootDir) =>
      withSharedCaches({
        installRootDir,
        pythonManager: 'python',
        pythonVersion: pythonTestVersion,
      }),
    expectInstallRootAfterInstall: isMac ? false : undefined,
    verifyPattern: new RegExp(`Python\\s+${escapeRegExp(pythonTestVersion)}`, 'i'),
  },
  {
    name: 'Python conda',
    tool: 'python',
    pluginId: 'python-env',
    plugin: pythonEnvPlugin,
    templateId: 'python-template',
    buildParams: (installRootDir) =>
      withSharedCaches({
        installRootDir,
        pythonManager: 'conda',
        pythonVersion: pythonTestVersion,
        condaEnvName: 'envsetup-ci',
      }),
    verifyPattern: new RegExp(`Python\\s+${escapeRegExp(pythonTestVersion)}`, 'i'),
  },
  {
    name: 'Maven direct',
    tool: 'maven',
    pluginId: 'maven-env',
    plugin: mavenEnvPlugin,
    templateId: 'maven-template',
    buildParams: (installRootDir) =>
      withSharedCaches({
        installRootDir,
        mavenManager: 'maven',
        mavenVersion: mavenTestVersion,
      }),
    verifyPattern: new RegExp(`Apache Maven\\s+${escapeRegExp(mavenTestVersion)}`, 'i'),
  },
  {
    name: 'Maven package',
    tool: 'maven',
    pluginId: 'maven-env',
    plugin: mavenEnvPlugin,
    templateId: 'maven-template',
    ciVersionGate: representativeCiMavenPackageVersion,
    buildParams: (installRootDir) =>
      withSharedCaches({
        installRootDir,
        mavenManager: 'package',
        mavenVersion: mavenTestVersion,
      }),
    // 非版本化包由 Homebrew/Scoop 选择当前版本，不能要求等于直装的历史补丁系列。
    verifyPattern: /Apache Maven\s+\d+\.\d+\.\d+/i,
    expectInstallRootAfterInstall: false,
    verifyInstalledState: async () => {
      if (isMac) {
        expect(await isHomebrewFormulaInstalled(resolveMavenHomebrewFormula())).toBe(true)
      }
      if (isWindows) {
        expect(await isScoopPackageInstalled('maven')).toBe(true)
      }
      if (isLinux) expect(await inspectInstalledPackage('maven', { platform })).toBeDefined()
    },
    verifyRolledBackState: async () => {
      if (isMac) {
        expect(await isHomebrewFormulaInstalled(resolveMavenHomebrewFormula())).toBe(false)
      }
      if (isWindows) {
        expect(await isScoopPackageInstalled('maven')).toBe(false)
      }
      if (isLinux) expect(await inspectInstalledPackage('maven', { platform })).toBeUndefined()
    },
  },
  {
    name: 'Git direct',
    tool: 'git',
    pluginId: 'git-env',
    plugin: gitEnvPlugin,
    templateId: 'git-template',
    buildParams: (installRootDir) =>
      withSharedCaches({
        installRootDir,
        gitManager: 'git',
        gitVersion: gitTestVersion,
      }),
    verifyPattern: new RegExp(`git version\\s+${escapeRegExp(gitTestVersion)}`, 'i'),
  },
  {
    name: 'MySQL direct',
    tool: 'mysql',
    pluginId: 'mysql-env',
    plugin: mysqlEnvPlugin,
    templateId: 'mysql-template',
    buildParams: (installRootDir) =>
      withSharedCaches({
        installRootDir,
        mysqlManager: 'mysql',
        mysqlVersion: mysqlTestVersion,
      }),
    verifyPattern: new RegExp(escapeRegExp(mysqlTestVersion), 'i'),
  },
  {
    name: 'MySQL package',
    tool: 'mysql',
    pluginId: 'mysql-env',
    plugin: mysqlEnvPlugin,
    templateId: 'mysql-template',
    ciVersionGate: isMac ? representativeCiMysqlPackageVersion : undefined,
    buildParams: (installRootDir) =>
      withSharedCaches({
        installRootDir,
        mysqlManager: 'package',
        mysqlVersion: mysqlTestVersion,
      }),
    verifyPattern: isLinux
      ? /Ver\s+\d+\.\d+/i
      : isMac
        ? new RegExp(`${escapeRegExp(resolveVersionSeries(mysqlTestVersion))}\\.`, 'i')
        : new RegExp(escapeRegExp(mysqlTestVersion), 'i'),
    expectInstallRootAfterInstall: false,
    verifyInstalledState: async () => {
      if (isMac) {
        expect(
          await isHomebrewFormulaInstalled(resolveMysqlHomebrewFormula(mysqlTestVersion)),
        ).toBe(true)
      }
      if (isWindows) {
        expect(await isScoopPackageInstalled('mysql')).toBe(true)
      }
      if (isLinux) expect(await inspectInstalledPackage('mysql', { platform })).toBeDefined()
    },
    verifyRolledBackState: async () => {
      if (isMac) {
        expect(
          await isHomebrewFormulaInstalled(resolveMysqlHomebrewFormula(mysqlTestVersion)),
        ).toBe(false)
      }
      if (isWindows) {
        expect(await isScoopPackageInstalled('mysql')).toBe(false)
      }
      if (isLinux) expect(await inspectInstalledPackage('mysql', { platform })).toBeUndefined()
    },
  },
  {
    name: 'Redis direct',
    tool: 'redis',
    pluginId: 'redis-env',
    plugin: redisEnvPlugin,
    templateId: 'redis-template',
    buildParams: (installRootDir) =>
      withSharedCaches({
        installRootDir,
        redisManager: 'redis',
        redisVersion: redisTestVersion,
      }),
    verifyPattern: isWindows ? /(redis|memurai)/i : new RegExp(escapeRegExp(redisTestVersion), 'i'),
  },
  {
    name: 'Redis package',
    tool: 'redis',
    pluginId: 'redis-env',
    plugin: redisEnvPlugin,
    templateId: 'redis-template',
    ciVersionGate: isMac ? representativeCiRedisPackageVersion : undefined,
    buildParams: (installRootDir) =>
      withSharedCaches({
        installRootDir,
        redisManager: 'package',
        redisVersion: redisTestVersion,
      }),
    verifyPattern: !isWindows
      ? /Redis server\s+v=/i
      : new RegExp(escapeRegExp(redisTestVersion), 'i'),
    expectInstallRootAfterInstall: false,
    verifyInstalledState: async () => {
      if (isMac) {
        expect(await isHomebrewFormulaInstalled(resolveRedisHomebrewFormula())).toBe(true)
      }
      if (isWindows) {
        expect(await isScoopPackageInstalled('redis')).toBe(true)
      }
      if (isLinux) expect(await inspectInstalledPackage('redis', { platform })).toBeDefined()
    },
    verifyRolledBackState: async () => {
      if (isMac) {
        expect(await isHomebrewFormulaInstalled(resolveRedisHomebrewFormula())).toBe(false)
      }
      if (isWindows) {
        expect(await isScoopPackageInstalled('redis')).toBe(false)
      }
      if (isLinux) expect(await inspectInstalledPackage('redis', { platform })).toBeUndefined()
    },
  },
  ...(isLinux
    ? [
        {
          name: 'Git apt',
          tool: 'git',
          pluginId: 'git-env',
          plugin: gitEnvPlugin,
          templateId: 'git-template',
          ciVersionGate: '2.51.1',
          buildParams: (installRootDir: string) =>
            withSharedCaches({ installRootDir, gitManager: 'package', gitVersion: gitTestVersion }),
          verifyPattern: /git version\s+\d+\.\d+\.\d+/i,
          expectInstallRootAfterInstall: false,
          verifyInstalledState: async () => {
            expect(await inspectInstalledPackage('git', { platform })).toBeDefined()
          },
          verifyRolledBackState: async () => {
            expect(await inspectInstalledPackage('git', { platform })).toBeUndefined()
          },
        } satisfies RealCycleCase,
      ]
    : []),
  ...(isMac
    ? [
        {
          name: 'Git Homebrew',
          tool: 'git',
          pluginId: 'git-env',
          plugin: gitEnvPlugin,
          templateId: 'git-template',
          buildParams: (installRootDir: string) =>
            withSharedCaches({
              installRootDir,
              gitManager: 'homebrew',
              gitVersion: gitTestVersion,
            }),
          verifyPattern: /git version\s+\d+\.\d+\.\d+/i,
          expectInstallRootAfterInstall: false,
          verifyInstalledState: async () => {
            expect(await isHomebrewGitInstalled()).toBe(true)
          },
          verifyRolledBackState: async () => {
            expect(await isHomebrewGitInstalled()).toBe(false)
          },
        } satisfies RealCycleCase,
      ]
    : []),
  ...(isWindows
    ? [
        {
          name: 'Git Scoop',
          tool: 'git',
          pluginId: 'git-env',
          plugin: gitEnvPlugin,
          templateId: 'git-template',
          ciVersionGate: representativeCiGitScoopVersion,
          buildParams: (installRootDir: string) =>
            withSharedCaches({
              installRootDir,
              gitManager: 'scoop',
              gitVersion: gitTestVersion,
            }),
          verifyPattern: /git version\s+\d+\.\d+\.\d+/i,
          expectInstallRootAfterInstall: false,
          verifyInstalledState: async () => {
            expect(await isScoopGitInstalled()).toBe(true)
          },
          verifyRolledBackState: async () => {
            expect(await isScoopGitInstalled()).toBe(false)
          },
        } satisfies RealCycleCase,
      ]
    : []),
]

function shouldRunRealCycleCaseInCi(testCase: RealCycleCase): boolean {
  if (!isCi) return true
  const ciTool = process.env.ENVSETUP_CI_TOOL
  if (!ciTool) return true
  if (testCase.tool !== ciTool) return false
  const ciVersion = process.env.ENVSETUP_CI_VERSION
  if (testCase.ciVersionGate && ciVersion) {
    return ciVersion === testCase.ciVersionGate
  }
  return true
}

const realCycleCases = allRealCycleCases.filter(shouldRunRealCycleCaseInCi)

beforeAll(async () => {
  suiteDir = await mkdtemp(join(tmpdir(), 'envsetup-real-cycle-suite-'))
  sharedDownloadCacheDir =
    process.env.ENVSETUP_DOWNLOAD_CACHE_DIR || join(suiteDir, 'download-cache')
  sharedExtractedCacheDir =
    process.env.ENVSETUP_EXTRACTED_CACHE_DIR || join(suiteDir, 'extracted-cache')
  await Promise.all([
    mkdir(sharedDownloadCacheDir, { recursive: true }),
    mkdir(sharedExtractedCacheDir, { recursive: true }),
  ])
  templatesById = new Map(
    (await loadTemplatesFromDirectory(join(process.cwd(), 'fixtures', 'templates'))).map(
      (template) => [template.id, template],
    ),
  )
})

beforeEach(async () => {
  tmpDir = await mkdtemp(join(tmpdir(), 'envsetup-real-cycle-'))
  tasksDir = join(tmpDir, 'tasks')
  snapshotsDir = join(tmpDir, 'snapshots')
  homeDir = join(tmpDir, 'home')
  await mkdir(homeDir, { recursive: true })
  process.env = {
    ...originalEnv,
    HOME: homeDir,
    // 原生 Windows 安装器依赖真实用户配置目录；Scoop 通过专用根目录隔离。
    ...(isWindows ? { SCOOP: join(homeDir, 'scoop') } : {}),
  }
})

afterEach(async (context) => {
  try {
    if (context.task.result?.state === 'fail') await preserveRealInstallLogs(tasksDir, 'cycle')
  } finally {
    process.env = { ...originalEnv }
    await rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 })
  }
}, cleanupHookTimeout)

afterAll(async () => {
  await rm(suiteDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 })
}, cleanupHookTimeout)

async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await access(targetPath, constants.F_OK)
    return true
  } catch {
    return false
  }
}

function collectTaskTrackedPaths(
  testCase: RealCycleCase,
  params: Record<string, string>,
): string[] {
  return [
    ...new Set(
      [
        ...collectPluginInstallPaths(testCase.pluginId, params, platform),
        params.installRootDir,
        params.npmCacheDir,
        params.npmGlobalPrefix,
      ].filter((value): value is string => typeof value === 'string' && value.length > 0),
    ),
  ]
}

async function createPreInstallSnapshot(taskId: string, trackedPaths: string[]) {
  const snapshot = await createSnapshot({
    baseDir: snapshotsDir,
    taskId,
    type: 'auto',
    trackedPaths,
  })
  await updateSnapshotMeta(snapshotsDir, snapshot)
  return snapshot
}

async function runRealInstall(testCase: RealCycleCase, installRootDir: string) {
  const params = testCase.buildParams(installRootDir)
  const task = createTask({
    templateId: testCase.templateId,
    templateVersion: '1.0.0',
    params,
    plugins: [
      {
        pluginId: testCase.pluginId,
        version: '1.0.0',
        params,
      },
    ],
  })

  const snapshot = await createPreInstallSnapshot(
    task.id,
    collectTaskTrackedPaths(testCase, params),
  )
  const result = await executeTask({
    task,
    registry: { [testCase.pluginId]: testCase.plugin },
    platform,
    tasksDir,
    dryRun: false,
  })

  return { snapshot, result, params }
}

async function assertRealInstallSucceeded(
  testCase: RealCycleCase,
  installRootDir: string,
  pluginResult: PluginInstallResult | undefined,
  verifyChecks: string[],
  status: string,
  pluginStatus: string,
  pluginSnapshot?: { error?: string; errorCode?: string; logs: string[] },
) {
  if (status !== 'succeeded' || pluginStatus !== 'verified_success') {
    const detail = [
      `[${testCase.name}] task=${status} plugin=${pluginStatus}`,
      pluginSnapshot?.errorCode && `code: ${pluginSnapshot.errorCode}`,
      pluginSnapshot?.error && `error: ${pluginSnapshot.error}`,
      ...(pluginSnapshot?.logs?.slice(-20) ?? []),
    ]
      .filter(Boolean)
      .join('\n')
    console.error(detail)
  }
  expect(status).toBe('succeeded')
  expect(pluginStatus).toBe('verified_success')
  expect(pluginResult?.executionMode).toBe('real_run')
  expect(verifyChecks.join('\n')).toMatch(testCase.verifyPattern)

  if (pluginResult?.context?.nativePythonExistedBefore) {
    expect(await pathExists(pluginResult.paths.pythonDir)).toBe(true)
  } else if (testCase.expectInstallRootAfterInstall === false) {
    expect(await pathExists(installRootDir)).toBe(false)
  } else {
    expect(await pathExists(installRootDir)).toBe(true)
  }

  await testCase.verifyInstalledState?.()
}

async function assertRealRollbackSucceeded(
  testCase: RealCycleCase,
  snapshotId: string,
  installRootDir: string,
  rollbackCommands?: string[],
  originalResult?: PluginInstallResult,
) {
  const rollbackResult = await executeRollback(snapshotsDir, snapshotId, [], [installRootDir], {
    rollbackCommands,
  })

  if (!rollbackResult.success) {
    console.error(
      [
        `[${testCase.name}] rollback failed`,
        rollbackResult.message,
        ...rollbackResult.errors.map((error) => `${error.path}: ${error.error}`),
      ].join('\n'),
    )
  }

  expect(rollbackResult.success).toBe(true)
  expect(rollbackResult.executionMode).toBe('real_run')
  const baseline = await loadSnapshot(snapshotsDir, snapshotId)
  expect(await pathExists(installRootDir)).toBe(Boolean(baseline.directories?.[installRootDir]))
  // 卸载命令可能先删掉工具目录；以最终文件状态验收回滚，不依赖协调阶段的计数。
  for (const toolPath of collectPluginInstallPaths(
    testCase.pluginId,
    testCase.buildParams(installRootDir),
    platform,
  )) {
    const existedBefore = Boolean(
      baseline.files[toolPath] || baseline.directories?.[toolPath] || baseline.symlinks?.[toolPath],
    )
    if (existedBefore) await expect(lstat(toolPath)).resolves.toBeDefined()
    else await expect(lstat(toolPath)).rejects.toMatchObject({ code: 'ENOENT' })
  }
  if (originalResult?.context?.packageExistedBefore) {
    const installed = await inspectInstalledPackage(
      testCase.tool as 'git' | 'mysql' | 'redis' | 'maven',
      { ...testCase.buildParams(installRootDir), platform },
    )
    expect(installed?.version).toBe(originalResult.context.packageVersionBefore)
  } else await testCase.verifyRolledBackState?.()
}

async function commandSucceeds(file: string, args: string[]): Promise<boolean> {
  try {
    await execFileAsync(file, args)
    return true
  } catch {
    return false
  }
}

async function isHomebrewFormulaInstalled(formula: string): Promise<boolean> {
  return commandSucceeds('sh', [
    '-c',
    `BREW_BIN="$(command -v brew || true)"; if [ -z "$BREW_BIN" ]; then for CANDIDATE in /opt/homebrew/bin/brew /usr/local/bin/brew; do if [ -x "$CANDIDATE" ]; then BREW_BIN="$CANDIDATE"; break; fi; done; fi; [ -n "$BREW_BIN" ] && "$BREW_BIN" list --versions ${formula} >/dev/null 2>&1`,
  ])
}

async function isHomebrewGitInstalled(): Promise<boolean> {
  return isHomebrewFormulaInstalled('git')
}

async function isScoopPackageInstalled(packageName: string): Promise<boolean> {
  return commandSucceeds('powershell', [
    '-NoProfile',
    '-ExecutionPolicy',
    'Bypass',
    '-Command',
    `$pkg = '${packageName}'; $scoop = $null; $scoopRoot = if ($env:SCOOP) { $env:SCOOP } else { Join-Path $env:USERPROFILE 'scoop' }; $candidate = Join-Path $scoopRoot 'shims\\scoop.cmd'; if (Test-Path $candidate) { $scoop = $candidate }; if (-not $scoop) { $scoop = (Get-Command 'scoop.cmd' -ErrorAction SilentlyContinue).Source }; if (-not $scoop) { $scoop = (Get-Command 'scoop' -ErrorAction SilentlyContinue).Source }; if (-not $scoop) { exit 1 }; if (-not $env:SCOOP) { $env:SCOOP = Split-Path (Split-Path $scoop -Parent) -Parent }; $rawPrefix = & $scoop prefix $pkg 2>$null | Select-Object -First 1; if ($rawPrefix) { $prefix = $rawPrefix.ToString().Trim(); if ($prefix -and [System.IO.Path]::IsPathRooted($prefix) -and (Test-Path $prefix)) { exit 0 } }; $roots = @($env:SCOOP); $roots += Join-Path $env:USERPROFILE 'scoop'; $roots = $roots | Select-Object -Unique; foreach ($r in $roots) { $current = Join-Path $r ('apps\\' + $pkg + '\\current'); if (Test-Path $current) { exit 0 }; $dir = Join-Path $r ('apps\\' + $pkg); if (Test-Path $dir) { $vd = Get-ChildItem -Path $dir -Directory -ErrorAction SilentlyContinue | Where-Object { $_.Name -ne 'current' } | Select-Object -First 1; if ($vd) { exit 0 } } }; exit 1`,
  ])
}

async function isScoopGitInstalled(): Promise<boolean> {
  return isScoopPackageInstalled('git')
}

function toTemplateValues(
  testCase: RealCycleCase,
  params: Record<string, string>,
): Record<string, Primitive> {
  const prefix = `${inferTemplateFieldPrefix(testCase.pluginId)}.`
  return Object.fromEntries(
    Object.entries(params).map(([key, value]) => [`${prefix}${key}`, value]),
  )
}

function getTemplate(testCase: RealCycleCase): ResolvedTemplate {
  const template = templatesById.get(testCase.templateId)
  if (!template) {
    throw new Error(`Template not found: ${testCase.templateId}`)
  }
  return template
}

function expandWindowsEnv(value: string): string {
  return value.replace(/%([^%]+)%/g, (_match, key: string) => process.env[key] ?? '')
}

function prependProcessPath(value: string) {
  const pathSeparator = process.platform === 'win32' ? ';' : ':'
  const normalizedValue = process.platform === 'win32' ? expandWindowsEnv(value) : value
  process.env.PATH = [normalizedValue, process.env.PATH ?? ''].filter(Boolean).join(pathSeparator)
}

async function persistUserEnvChanges(changes: EnvChange[]) {
  const userChanges = changes.filter((change) => change.scope === 'user')
  await applyEnvChanges({ changes: userChanges, platform })

  for (const change of userChanges) {
    if (change.kind === 'env') {
      process.env[change.key] = change.value
      continue
    }

    if (change.kind === 'path') {
      prependProcessPath(change.value)
    }
  }
}

async function hydrateDetectionEnvironment(
  testCase: RealCycleCase,
  params: Record<string, string>,
) {
  if (testCase.tool === 'python' && params.pythonManager === 'conda') {
    const installPaths = resolvePythonInstallPaths({
      ...params,
      platform,
      dryRun: false,
    } as Parameters<typeof resolvePythonInstallPaths>[0])
    process.env.CONDA_PREFIX = installPaths.condaEnvDir
    if (platform !== 'win32') {
      prependProcessPath(join(installPaths.condaDir, 'bin'))
    }
  }

  if (testCase.tool === 'java' && params.javaManager === 'sdkman') {
    const installPaths = resolveJavaInstallPaths({
      ...params,
      platform,
      dryRun: false,
    } as Parameters<typeof resolveJavaInstallPaths>[0])
    process.env.SDKMAN_DIR = installPaths.sdkmanDir
  }

  if (testCase.name === 'Git Homebrew') {
    try {
      const gitFormula = 'git'
      const { stdout } = await execFileAsync('sh', [
        '-c',
        `BREW_BIN="$(command -v brew || true)"; if [ -z "$BREW_BIN" ]; then for CANDIDATE in /opt/homebrew/bin/brew /usr/local/bin/brew; do if [ -x "$CANDIDATE" ]; then BREW_BIN="$CANDIDATE"; break; fi; done; fi; if [ -n "$BREW_BIN" ]; then "$BREW_BIN" --prefix ${gitFormula}; fi`,
      ])
      const prefix = stdout.trim()
      if (prefix.length > 0) {
        prependProcessPath(join(prefix, 'bin'))
      }
    } catch {
      // noop
    }
  }

  if (
    isMac &&
    ((testCase.tool === 'mysql' && params.mysqlManager === 'package') ||
      (testCase.tool === 'redis' && params.redisManager === 'package') ||
      (testCase.tool === 'maven' && params.mavenManager === 'package'))
  ) {
    const formula =
      testCase.tool === 'mysql'
        ? resolveMysqlHomebrewFormula(params.mysqlVersion)
        : testCase.tool === 'redis'
          ? resolveRedisHomebrewFormula()
          : resolveMavenHomebrewFormula()
    try {
      const { stdout } = await execFileAsync('sh', [
        '-c',
        `BREW_BIN="$(command -v brew || true)"; if [ -z "$BREW_BIN" ]; then for CANDIDATE in /opt/homebrew/bin/brew /usr/local/bin/brew; do if [ -x "$CANDIDATE" ]; then BREW_BIN="$CANDIDATE"; break; fi; done; fi; if [ -n "$BREW_BIN" ]; then "$BREW_BIN" --prefix ${formula}; fi`,
      ])
      const prefix = stdout.trim()
      if (prefix.length > 0) {
        prependProcessPath(join(prefix, 'bin'))
      }
    } catch {
      // noop
    }
  }

  if (testCase.name === 'Git Scoop') {
    const scoopRoot = process.env.SCOOP ?? join(homeDir, 'scoop')
    process.env.SCOOP = scoopRoot
    prependProcessPath(join(scoopRoot, 'shims'))
  }

  if (
    isWindows &&
    ((testCase.tool === 'mysql' && params.mysqlManager === 'package') ||
      (testCase.tool === 'redis' && params.redisManager === 'package') ||
      (testCase.tool === 'maven' && params.mavenManager === 'package'))
  ) {
    const scoopRoot = process.env.SCOOP ?? join(homeDir, 'scoop')
    process.env.SCOOP = scoopRoot
    prependProcessPath(join(scoopRoot, 'shims'))
  }
}

function pathBelongsToInstallRoot(
  candidatePath: string | undefined,
  installRootDir: string,
): boolean {
  if (!candidatePath) {
    return false
  }

  const normalizedCandidate = resolve(candidatePath)
  const normalizedRoot = resolve(installRootDir)
  const separator = process.platform === 'win32' ? '\\' : '/'

  return (
    normalizedCandidate === normalizedRoot ||
    normalizedCandidate.startsWith(`${normalizedRoot}${separator}`)
  )
}

function isHomebrewFormulaPath(
  candidatePath: string | undefined,
  formula: string,
  binaries: string[],
): boolean {
  if (!candidatePath) {
    return false
  }

  const normalizedPath = resolve(candidatePath)
  const escapedFormula = formula.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const formulaPattern = new RegExp(
    `/(?:opt/homebrew/opt|usr/local/opt|opt/homebrew/Cellar|usr/local/Cellar|Cellar|Homebrew/Cellar|homebrew/opt|homebrew/Cellar)/${escapedFormula}(?:@\\d+(?:\\.\\d+)+)?(?:/|$)`,
  )
  return (
    binaries.some(
      (binary) =>
        normalizedPath === `/opt/homebrew/bin/${binary}` ||
        normalizedPath === `/usr/local/bin/${binary}`,
    ) || formulaPattern.test(normalizedPath)
  )
}

function isHomebrewGitPath(candidatePath: string | undefined): boolean {
  return isHomebrewFormulaPath(candidatePath, 'git', ['git'])
}

function isHomebrewMysqlPath(candidatePath: string | undefined): boolean {
  return isHomebrewFormulaPath(candidatePath, 'mysql', ['mysql', 'mysqld'])
}

function isHomebrewRedisPath(candidatePath: string | undefined): boolean {
  return isHomebrewFormulaPath(candidatePath, 'redis', ['redis-server', 'redis-cli'])
}

function isHomebrewMavenPath(candidatePath: string | undefined): boolean {
  return isHomebrewFormulaPath(candidatePath, 'maven', ['mvn'])
}

function isScoopManagedToolPath(candidatePath: string | undefined): boolean {
  return Boolean(candidatePath && resolve(candidatePath).toLowerCase().includes('\\scoop\\'))
}

function isRelevantCleanupDetection(
  testCase: RealCycleCase,
  detection: DetectedEnvironment,
  installRootDir: string,
): boolean {
  if (detection.tool !== testCase.tool) {
    return false
  }

  if (
    pathBelongsToInstallRoot(detection.path, installRootDir) ||
    pathBelongsToInstallRoot(detection.cleanupPath, installRootDir)
  ) {
    return true
  }

  if (testCase.name === 'Python direct' && isMac) {
    const root = resolvePythonInstallPaths({
      ...testCase.buildParams(installRootDir),
      platform,
    } as Parameters<typeof resolvePythonInstallPaths>[0]).standalonePythonDir
    return (
      pathBelongsToInstallRoot(detection.path, root) ||
      pathBelongsToInstallRoot(detection.cleanupPath, root)
    )
  }

  if (testCase.name === 'Git Homebrew') {
    return isHomebrewGitPath(detection.path) || isHomebrewGitPath(detection.cleanupPath)
  }

  if (testCase.name === 'Git Scoop') {
    return (
      detection.source === 'SCOOP' ||
      isScoopManagedToolPath(detection.path) ||
      isScoopManagedToolPath(detection.cleanupPath)
    )
  }

  if (isLinux && detection.source === 'apt')
    return testCase.name.endsWith('package') || testCase.name === 'Git apt'

  if (testCase.tool === 'mysql') {
    return isMac
      ? isHomebrewMysqlPath(detection.path) || isHomebrewMysqlPath(detection.cleanupPath)
      : isScoopManagedToolPath(detection.path) || isScoopManagedToolPath(detection.cleanupPath)
  }

  if (testCase.tool === 'redis') {
    return isMac
      ? isHomebrewRedisPath(detection.path) || isHomebrewRedisPath(detection.cleanupPath)
      : isScoopManagedToolPath(detection.path) || isScoopManagedToolPath(detection.cleanupPath)
  }

  if (testCase.tool === 'maven') {
    return isMac
      ? isHomebrewMavenPath(detection.path) || isHomebrewMavenPath(detection.cleanupPath)
      : isScoopManagedToolPath(detection.path) || isScoopManagedToolPath(detection.cleanupPath)
  }

  return false
}

function resolveRealCycleTimeout(testCase: RealCycleCase, scenario: 'fresh' | 'cleanup'): number {
  if (testCase.tool === 'git') {
    return isWindows || scenario === 'cleanup' ? 1_800_000 : 900_000
  }

  if (testCase.tool === 'java') {
    return scenario === 'cleanup' ? 1_200_000 : 900_000
  }

  if (
    testCase.tool === 'python' ||
    testCase.tool === 'mysql' ||
    testCase.tool === 'redis' ||
    testCase.name.includes('SDKMAN') ||
    testCase.name.includes('Homebrew')
  ) {
    return 900_000
  }

  return 600_000
}

function logRealCyclePhase(testCase: RealCycleCase, scenario: 'fresh' | 'cleanup', phase: string) {
  console.info(`[${testCase.name}] ${scenario}: ${phase}`)
}

describe.skipIf(!isRealRun)('action real cycle matrix', () => {
  describe.each(realCycleCases)('$name', (testCase) => {
    it(
      'installs successfully with no existing environment and rolls back for real',
      async () => {
        logRealCyclePhase(testCase, 'fresh', 'starting install')
        const installRootDir = join(
          tmpDir,
          `${testCase.tool}-${testCase.name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}-fresh`,
        )

        expect(await pathExists(installRootDir)).toBe(false)

        const { snapshot, result } = await runRealInstall(testCase, installRootDir)
        const plugin = result.plugins[0]

        logRealCyclePhase(testCase, 'fresh', 'verifying install')
        await assertRealInstallSucceeded(
          testCase,
          installRootDir,
          plugin.lastResult,
          plugin.verifyResult?.checks ?? [],
          result.status,
          plugin.status,
          plugin,
        )

        logRealCyclePhase(testCase, 'fresh', 'rolling back')
        await assertRealRollbackSucceeded(
          testCase,
          snapshot.id,
          installRootDir,
          plugin.lastResult?.rollbackCommands,
          plugin.lastResult,
        )
      },
      resolveRealCycleTimeout(testCase, 'fresh'),
    )

    it(
      'cleans an existing environment, installs successfully, then rolls back for real',
      async (context) => {
        logRealCyclePhase(testCase, 'cleanup', 'starting seeded install')
        const installRootDir = join(
          tmpDir,
          `${testCase.tool}-${testCase.name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}-cleanup`,
        )

        const seededInstall = await runRealInstall(testCase, installRootDir)
        const seededPlugin = seededInstall.result.plugins[0]

        logRealCyclePhase(testCase, 'cleanup', 'verifying seeded install')
        await assertRealInstallSucceeded(
          testCase,
          installRootDir,
          seededPlugin.lastResult,
          seededPlugin.verifyResult?.checks ?? [],
          seededInstall.result.status,
          seededPlugin.status,
          seededPlugin,
        )

        if (
          seededPlugin.lastResult?.context?.packageExistedBefore ||
          seededPlugin.lastResult?.context?.nativePythonExistedBefore
        ) {
          await assertRealRollbackSucceeded(
            testCase,
            seededInstall.snapshot.id,
            installRootDir,
            seededPlugin.lastResult.rollbackCommands,
            seededPlugin.lastResult,
          )
          context.skip(
            'Preserved a pre-existing installation; destructive cleanup requires a clean native runner.',
          )
        }

        await persistUserEnvChanges(seededPlugin.lastResult?.envChanges ?? [])
        await hydrateDetectionEnvironment(testCase, seededInstall.params)

        logRealCyclePhase(testCase, 'cleanup', 'detecting installed environment')
        const detections = await detectTemplateEnvironments(
          getTemplate(testCase),
          toTemplateValues(testCase, seededInstall.params),
        )
        const cleanupTargets = detections.filter(
          (detection) =>
            detection.cleanupSupported &&
            isRelevantCleanupDetection(testCase, detection, installRootDir),
        )

        expect(cleanupTargets.length).toBeGreaterThan(0)

        const cleanupTrackedPaths = await collectCleanupTrackedPaths(cleanupTargets)
        if (!(isLinux && testCase.expectInstallRootAfterInstall === false))
          expect(cleanupTrackedPaths.length).toBeGreaterThan(0)

        logRealCyclePhase(testCase, 'cleanup', 'snapshotting pre-cleanup state')
        await updateSnapshotMeta(
          snapshotsDir,
          await createSnapshot({
            baseDir: snapshotsDir,
            taskId: `${seededInstall.result.id}-cleanup`,
            type: 'manual',
            label: 'cleanup-backup',
            trackedPaths: cleanupTrackedPaths,
          }),
        )

        logRealCyclePhase(testCase, 'cleanup', 'cleaning detected environment')
        const cleanupResult = await cleanupDetectedEnvironments(cleanupTargets)
        expect(cleanupResult.errors).toEqual([])

        if (testCase.expectInstallRootAfterInstall === false) {
          await testCase.verifyRolledBackState?.()
        } else {
          // SDKMAN 保留管理器、只删除 Java candidates；清理计划给出实际删除范围。
          const plannedPaths = cleanupResult.results.flatMap(
            (result) => result.plannedRemovePaths ?? [],
          )
          expect(plannedPaths.length).toBeGreaterThan(0)
          for (const cleanupPath of plannedPaths) {
            expect(await pathExists(cleanupPath)).toBe(false)
          }
        }

        logRealCyclePhase(testCase, 'cleanup', 'reinstalling after cleanup')
        const { snapshot, result } = await runRealInstall(testCase, installRootDir)
        const plugin = result.plugins[0]

        logRealCyclePhase(testCase, 'cleanup', 'verifying reinstall')
        await assertRealInstallSucceeded(
          testCase,
          installRootDir,
          plugin.lastResult,
          plugin.verifyResult?.checks ?? [],
          result.status,
          plugin.status,
          plugin,
        )
        await assertRealRollbackSucceeded(
          testCase,
          snapshot.id,
          installRootDir,
          plugin.lastResult?.rollbackCommands,
          plugin.lastResult,
        )
      },
      resolveRealCycleTimeout(testCase, 'cleanup'),
    )
  })
})
