/**
 * ipc 模块的单元测试。
 */

import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, normalize, resolve } from 'node:path'

import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type {
  InstallTask,
  Primitive,
  Snapshot,
  TaskProgressEvent,
} from '../../src/main/core/contracts'
import type { CreateTaskInput } from '../../src/main/core/task'

type IpcHandler = (event: unknown, ...args: unknown[]) => Promise<unknown> | unknown

const handlers = new Map<string, IpcHandler>()
const handle = vi.fn((channel: string, fn: IpcHandler) => {
  handlers.set(channel, fn)
})

const snapshotStub: Snapshot = {
  id: 'snapshot-1',
  taskId: 'task-1',
  createdAt: '2026-03-25T00:00:00.000Z',
  type: 'auto',
  trackedPaths: [],
  files: {},
  environment: {
    variables: {},
    path: [],
  },
  shellConfigs: {},
  metadata: {
    platform: 'darwin',
    diskUsage: 0,
    fileCount: 0,
  },
}

const showOpenDialog = vi.fn()
const showSaveDialog = vi.fn()
const getFocusedWindow = vi.fn()
const send = vi.fn()
const getVersion = vi.fn(() => '0.2.4')
const writeClipboard = vi.fn()
const openPath = vi.fn(async () => '')
const isPackaged = false
const runtimePlatform =
  process.platform === 'linux' ? 'linux' : process.platform === 'win32' ? 'win32' : 'darwin'

vi.mock('../../src/main/core/appLogger', async (original) => ({
  ...(await original<typeof import('../../src/main/core/appLogger')>()),
  buildExportContent: vi.fn(async () => '[INFO] line one\n[ERROR] line two\n'),
  logInfo: vi.fn(),
  logWarn: vi.fn(),
  writeLog: vi.fn(),
}))
vi.mock('electron', () => ({
  app: { isPackaged, getVersion },
  BrowserWindow: { getFocusedWindow },
  dialog: { showOpenDialog, showSaveDialog },
  ipcMain: { handle },
  clipboard: { writeText: writeClipboard },
  shell: { openPath },
}))

vi.mock('../../src/main/index', () => ({
  getMainWindow: vi.fn(() => ({ webContents: { send } })),
}))

vi.mock('../../src/main/core/appPaths', () => ({
  ensureAppPaths: vi.fn(async () => ({
    rootDir: '/tmp/envsetup-data',
    tasksDir: '/tmp/tasks',
    downloadCacheDir: '/tmp/cache',
    extractedCacheDir: '/tmp/extracted-cache',
    pluginsDir: '/tmp/plugins',
    pluginStagingDir: '/tmp/staging',
    snapshotsDir: '/tmp/snapshots',
  })),
}))

vi.mock('../../src/main/core/envPersistence', () => ({
  previewEnvChanges: vi.fn(async (changes) => ({
    envCount: changes.length,
    pathCount: 0,
    profileCount: 0,
    targets: [],
  })),
  applyEnvChanges: vi.fn(async ({ changes, platform }) => ({
    applied: changes,
    skipped: [],
    platform,
  })),
}))

vi.mock('../../src/main/core/environment', () => ({
  cleanupDetectedEnvironment: vi.fn(async (detection) => ({ ok: true, detection })),
  cleanupDetectedEnvironments: vi.fn(async (detections) => ({
    results: detections.map((detection) => ({
      detectionId: detection.id,
      message: `cleaned ${detection.id}`,
    })),
    errors: [],
    message: `cleaned ${detections.length}`,
  })),
  collectCleanupTrackedPaths: vi.fn(async (detections) =>
    detections
      .map((detection) => detection.cleanupPath)
      .filter((path): path is string => typeof path === 'string'),
  ),
}))

vi.mock('../../src/main/core/executionMode', () => ({ resolveDryRun: vi.fn(() => true) }))
vi.mock('../../src/main/core/databaseService', () => ({
  getDatabaseStatus: vi.fn(),
  stopDatabasesInPaths: vi.fn(async () => []),
  resumeDatabasesInPaths: vi.fn(async () => undefined),
  removeDatabaseAutostartsInPaths: vi.fn(async () => undefined),
}))
vi.mock('../../src/main/core/databaseControl', async (importOriginal) => ({
  // validateDatabaseTarget 是纯校验函数，保留真实实现以验证 IPC 入参边界。
  ...(await importOriginal<typeof import('../../src/main/core/databaseControl')>()),
  controlManagedDatabase: vi.fn(),
}))
vi.mock('../../src/main/core/enhancedPrecheck', () => ({
  runPrecheck: vi.fn(async (pluginResults) => ({
    plan: {
      fileOperations: [],
      envChanges: [],
      estimatedDiskUsage: 0,
      estimatedDownloadSize: 0,
      estimatedDurationMs: 0,
      pluginCount: pluginResults.length,
    },
    conflicts: [],
    impact: {
      filesCreated: 0,
      filesModified: 0,
      filesDeleted: 0,
      envVarsChanged: 0,
      totalDiskUsage: 0,
      estimatedDurationMs: 0,
    },
    canProceed: true,
  })),
}))
vi.mock('../../src/main/core/nodeVersions', () => ({
  listNodeLtsVersions: vi.fn(async () => ['20.11.1']),
}))
vi.mock('../../src/main/core/javaVersions', () => ({
  listJavaLtsVersions: vi.fn(async () => ['21.0.6+7']),
}))
vi.mock('../../src/main/core/pythonVersions', () => ({
  listPythonVersions: vi.fn(async () => ['3.12.1']),
}))
vi.mock('../../src/main/core/gitVersions', () => ({
  listGitVersions: vi.fn(async () => ['2.49.1', '2.48.2']),
}))
vi.mock('../../src/main/core/mysqlVersions', () => ({
  listMysqlVersions: vi.fn(async () => ['8.4.8', '8.4.7']),
}))
vi.mock('../../src/main/core/redisVersions', () => ({
  listRedisVersions: vi.fn(async () => ['7.4.7', '7.4.6']),
}))
vi.mock('../../src/main/core/mavenVersions', () => ({
  listMavenVersions: vi.fn(async () => ['3.9.11']),
}))
vi.mock('../../src/main/core/plugin', () => ({
  importPluginFromDirectory: vi.fn(),
  importPluginFromZip: vi.fn(),
  listImportedPluginsFromRegistry: vi.fn(async () => []),
  loadPluginLifecycle: vi.fn(async () => ({
    install: vi.fn(async () => ({
      status: 'installed_unverified',
      executionMode: 'dry_run',
      version: '1.0.0',
      paths: {},
      envChanges: [],
      downloads: [],
      commands: [],
      logs: [],
      summary: 'ok',
    })),
    verify: vi.fn(async () => ({ status: 'verified_success', checks: [] })),
  })),
}))
vi.mock('../../src/main/core/precheck', () => ({
  buildRuntimePrecheckInput: vi.fn(async () => ({ ok: true })),
  runPrecheck: vi.fn(async () => ({
    level: 'pass',
    items: [],
    detections: [],
    createdAt: new Date().toISOString(),
  })),
}))
vi.mock('../../src/main/core/rollback', () => ({
  executeRollback: vi.fn(async (baseDir, snapshotId, trackedPaths, _installPaths, options) => ({
    success: true,
    executionMode: options?.dryRun ? 'dry_run' : 'real_run',
    snapshotId,
    filesRestored: trackedPaths.length,
    envVariablesRestored: 0,
    shellConfigsRestored: 0,
    directoriesRemoved: 0,
    errors: [],
    message: `rolled back from ${baseDir}`,
  })),
  suggestRollbackSnapshots: vi.fn(async () => []),
}))
vi.mock('../../src/main/core/snapshot', () => ({
  createSnapshot: vi.fn(async () => ({ id: 'snapshot-1' })),
  deleteSnapshot: vi.fn(async () => undefined),
  loadSnapshot: vi.fn(async (_baseDir, snapshotId) => ({
    id: snapshotId,
    taskId: 'task-1',
    createdAt: '2026-03-25T00:00:00.000Z',
    type: 'auto',
    trackedPaths: [],
    files: {},
    environment: { variables: {}, path: [] },
    shellConfigs: {},
    metadata: { platform: 'darwin', diskUsage: 0, fileCount: 0 },
  })),
  loadSnapshotMeta: vi.fn(async () => ({ snapshots: [], maxSnapshots: 5 })),
  markSnapshotDeletable: vi.fn(async () => undefined),
  saveSnapshotMeta: vi.fn(async () => undefined),
  updateSnapshotMeta: vi.fn(async () => undefined),
}))
vi.mock('../../src/main/core/task', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/main/core/task')>()),
  listTasks: vi.fn(async () => []),
  cancelTask: vi.fn(async ({ task }) => ({ ...task, status: 'cancelled' })),
  createTask: vi.fn(
    (input: CreateTaskInput): InstallTask => ({
      id: 'task-created',
      templateId: input.templateId,
      templateVersion: input.templateVersion,
      locale: input.locale,
      status: 'draft',
      params: input.params,
      precheck: input.precheck,
      plugins: input.plugins.map((plugin) => ({
        pluginId: plugin.pluginId,
        version: plugin.version,
        status: 'not_started',
        params: plugin.params as Record<string, Primitive>,
        logs: [],
        context: {},
      })),
      createdAt: '2026-03-25T00:00:00.000Z',
      updatedAt: '2026-03-25T00:00:00.000Z',
    }),
  ),
  executeTask: vi.fn(async ({ task, onProgress }) => {
    onProgress?.({
      taskId: task.id,
      pluginId: task.plugins[0]?.pluginId ?? 'node-env',
      type: 'command_done',
      message: 'ok',
      timestamp: '2026-03-25T00:00:00.000Z',
      taskSnapshot: { ...task, status: 'running' },
    })
    return { ...task, status: 'succeeded' }
  }),
  loadTask: vi.fn(async (taskId) => ({
    id: taskId,
    templateId: 'tpl-1',
    templateVersion: '0.1.0',
    locale: 'zh-CN',
    status: 'draft',
    params: {},
    plugins: [
      {
        pluginId: 'node-env',
        version: '0.1.0',
        status: 'not_started',
        params: {
          installRootDir: '/tmp/toolchain',
          nodeManager: 'nvm',
          nodeVersion: '20.11.1',
          npmCacheDir: '/tmp/npm-cache',
          npmGlobalPrefix: '/tmp/npm-global',
        },
        lastResult: {
          status: 'installed_unverified',
          executionMode: 'real_run',
          version: '20.11.1',
          paths: {},
          envChanges: [],
          downloads: [],
          commands: [],
          rollbackCommands: ['brew uninstall git'],
          logs: [],
          summary: 'ok',
        },
        logs: [],
        context: {},
      },
    ],
    createdAt: '2026-03-25T00:00:00.000Z',
    updatedAt: '2026-03-25T00:00:00.000Z',
  })),
  persistTask: vi.fn(async () => undefined),
  prepareTaskPluginRetry: vi.fn(async ({ task, pluginId }) => ({
    ...task,
    status: 'ready',
    rollbackSuggestions: undefined,
    plugins: task.plugins.map((plugin) =>
      plugin.pluginId === pluginId
        ? {
            ...plugin,
            status: 'needs_rerun',
            logs: [],
            error: undefined,
            errorCode: undefined,
          }
        : plugin,
    ),
  })),
  retryTaskPlugin: vi.fn(async ({ task, pluginId }) => ({
    ...task,
    retriedPluginId: pluginId,
    status: 'running',
  })),
}))
vi.mock('../../src/main/core/template', () => ({
  buildImportedPluginTemplate: vi.fn((manifest) => ({
    id: `imported-${manifest.id}-${manifest.version}`,
    version: manifest.version,
    name: manifest.name,
    description: { 'zh-CN': '导入模板', en: 'Imported template' },
    platforms: manifest.platforms,
    plugins: [{ pluginId: manifest.id, version: manifest.version }],
    defaults: {},
    overrides: {},
    checks: [],
    fields: {},
  })),
  loadTemplatesFromDirectory: vi.fn(async () => [
    {
      id: 'tpl-1',
      version: '0.1.0',
      name: { 'zh-CN': '模板', en: 'Template' },
      description: { 'zh-CN': '描述', en: 'Desc' },
      platforms: ['darwin'],
      plugins: [{ pluginId: 'node-env', version: '0.1.0' }],
      defaults: { 'node.npmCacheDir': '~/.envsetup-data/npm-cache' },
      overrides: {},
      checks: [],
      fields: {
        'node.npmCacheDir': {
          key: 'node.npmCacheDir',
          value: '~/.envsetup-data/npm-cache',
          type: 'path',
          editable: true,
          required: true,
        },
      },
    },
  ]),
  mapTemplateValuesToPluginParams: vi.fn((pluginId, values) => ({ ...values, pluginId })),
}))
vi.mock('../../src/shared/locale', () => ({ normalizeLocale: vi.fn((locale) => locale) }))
vi.mock('../../src/main/plugins/nodeEnvPlugin', () => ({ default: { verify: vi.fn() } }))
vi.mock('../../src/main/plugins/javaEnvPlugin', () => ({ default: {} }))
vi.mock('../../src/main/plugins/pythonEnvPlugin', () => ({ default: {} }))
vi.mock('../../src/main/plugins/gitEnvPlugin', () => ({ default: {} }))
vi.mock('../../src/main/plugins/mysqlEnvPlugin', () => ({ default: {} }))
vi.mock('../../src/main/plugins/redisEnvPlugin', () => ({ default: {} }))
vi.mock('../../src/main/plugins/mavenEnvPlugin', () => ({ default: {} }))

beforeAll(async () => {
  const mod = await import('../../src/main/ipc/index')
  mod.registerIpcHandlers()
})

beforeEach(async () => {
  showOpenDialog.mockReset()
  showSaveDialog.mockReset()
  getFocusedWindow.mockReset()
  send.mockReset()
  writeClipboard.mockReset()
  openPath.mockReset().mockResolvedValue('')
  const appLoggerMod = await import('../../src/main/core/appLogger')
  const databaseServiceMod = await import('../../src/main/core/databaseService')
  const databaseControlMod = await import('../../src/main/core/databaseControl')
  vi.mocked(appLoggerMod.writeLog).mockReset()
  vi.mocked(appLoggerMod.logInfo).mockReset()
  vi.mocked(appLoggerMod.buildExportContent).mockReset()
  vi.mocked(appLoggerMod.buildExportContent).mockResolvedValue(
    '[INFO] line one\n[ERROR] line two\n',
  )
  vi.mocked(databaseServiceMod.getDatabaseStatus).mockReset()
  vi.mocked(databaseServiceMod.getDatabaseStatus).mockResolvedValue({
    tool: 'redis',
    dataDir: '/Users/demo/Redis',
    state: 'stopped',
    autoStart: false,
  })
  vi.mocked(databaseControlMod.controlManagedDatabase).mockReset()
  vi.mocked(databaseControlMod.controlManagedDatabase).mockResolvedValue({
    tool: 'redis',
    dataDir: '/Users/demo/Redis',
    state: 'running',
    autoStart: false,
  })

  const envMod = await import('../../src/main/core/envPersistence')
  const envCoreMod = await import('../../src/main/core/environment')
  const rollbackMod = await import('../../src/main/core/rollback')
  const snapshotMod = await import('../../src/main/core/snapshot')
  const taskMod = await import('../../src/main/core/task')
  const templateMod = await import('../../src/main/core/template')
  const pluginMod = await import('../../src/main/core/plugin')

  vi.mocked(envMod.previewEnvChanges).mockClear()
  vi.mocked(envMod.applyEnvChanges).mockClear()
  vi.mocked(envCoreMod.cleanupDetectedEnvironment).mockClear()
  vi.mocked(envCoreMod.cleanupDetectedEnvironments).mockClear()
  vi.mocked(envCoreMod.collectCleanupTrackedPaths).mockClear()
  vi.mocked(rollbackMod.executeRollback).mockClear()
  vi.mocked(rollbackMod.suggestRollbackSnapshots).mockClear()
  vi.mocked(snapshotMod.createSnapshot).mockClear()
  vi.mocked(snapshotMod.deleteSnapshot).mockClear()
  vi.mocked(snapshotMod.loadSnapshotMeta).mockClear()
  vi.mocked(snapshotMod.markSnapshotDeletable).mockClear()
  vi.mocked(snapshotMod.saveSnapshotMeta).mockClear()
  vi.mocked(snapshotMod.updateSnapshotMeta).mockClear()
  vi.mocked(taskMod.cancelTask).mockClear()
  vi.mocked(taskMod.createTask).mockClear()
  vi.mocked(taskMod.executeTask).mockClear()
  vi.mocked(taskMod.loadTask).mockClear()
  vi.mocked(taskMod.prepareTaskPluginRetry).mockClear()
  vi.mocked(taskMod.persistTask).mockClear()
  vi.mocked(taskMod.retryTaskPlugin).mockClear()
  vi.mocked(templateMod.mapTemplateValuesToPluginParams).mockClear()
  vi.mocked(templateMod.buildImportedPluginTemplate).mockClear()
  vi.mocked(pluginMod.importPluginFromDirectory).mockClear()
  vi.mocked(pluginMod.importPluginFromZip).mockClear()
  vi.mocked(pluginMod.listImportedPluginsFromRegistry).mockClear()
  vi.mocked(pluginMod.loadPluginLifecycle).mockClear()

  vi.mocked(rollbackMod.suggestRollbackSnapshots).mockResolvedValue([])
  vi.mocked(snapshotMod.createSnapshot).mockResolvedValue(snapshotStub)
  vi.mocked(snapshotMod.loadSnapshot).mockClear()
  vi.mocked(snapshotMod.loadSnapshotMeta).mockResolvedValue({ snapshots: [], maxSnapshots: 5 })
  vi.mocked(pluginMod.listImportedPluginsFromRegistry).mockResolvedValue([])
})

describe('registerIpcHandlers', () => {
  it('registers key channels', () => {
    expect(handlers.has('task:list')).toBe(true)
    expect(handlers.has('workbench:copy')).toBe(true)
    expect(handlers.has('workbench:open-path')).toBe(true)
    expect(handlers.has('workbench:verify')).toBe(true)
    expect(handlers.has('workbench:terminal')).toBe(true)
    expect(handlers.has('bootstrap:load')).toBe(true)
    expect(handlers.has('template:list')).toBe(true)
    expect(handlers.has('git:list-versions')).toBe(true)
    expect(handlers.has('mysql:list-versions')).toBe(true)
    expect(handlers.has('redis:list-versions')).toBe(true)
    expect(handlers.has('task:create')).toBe(true)
    expect(handlers.has('task:start')).toBe(true)
    expect(handlers.has('task:cancel')).toBe(true)
    expect(handlers.has('task:retry-plugin')).toBe(true)
    expect(handlers.has('environment:cleanup')).toBe(true)
    expect(handlers.has('environment:cleanup-batch')).toBe(true)
    expect(handlers.has('environment:cleanup-plan')).toBe(true)
    expect(handlers.has('environment:preview-changes')).toBe(true)
    expect(handlers.has('environment:apply-changes')).toBe(true)
    expect(handlers.has('snapshot:list')).toBe(true)
    expect(handlers.has('snapshot:create')).toBe(true)
    expect(handlers.has('snapshot:delete')).toBe(true)
    expect(handlers.has('rollback:suggest')).toBe(true)
    expect(handlers.has('rollback:execute')).toBe(true)
    expect(handlers.has('dialog:pick-directory')).toBe(true)
    expect(handlers.has('dialog:pick-plugin-import')).toBe(true)
    expect(handlers.has('plugin:import')).toBe(true)
    expect(handlers.has('precheck:enhanced')).toBe(true)
  })

  it('copies verification commands through the native clipboard', () => {
    handlers.get('workbench:copy')?.({}, 'java -version')
    expect(writeClipboard).toHaveBeenCalledWith('java -version')
  })

  it('verifies the selected real installation using its lifecycle and saved parameters', async () => {
    const taskMod = await import('../../src/main/core/task')
    const nodePlugin = (await import('../../src/main/plugins/nodeEnvPlugin')).default
    const task = await taskMod.loadTask('workbench-real-verify', '/tmp/tasks')
    task.status = 'succeeded'
    task.plugins[0].status = 'verified_success'
    vi.mocked(taskMod.loadTask).mockResolvedValueOnce(task)
    vi.mocked(nodePlugin.verify).mockResolvedValueOnce({
      status: 'verified_success',
      checks: ['v20.11.1'],
    })

    expect(
      await handlers.get('workbench:verify')?.({}, { taskId: task.id, pluginId: 'node-env' }),
    ).toMatchObject({ command: 'node --version', output: 'v20.11.1', success: true })
    expect(nodePlugin.verify).toHaveBeenCalledWith(
      expect.objectContaining({
        dryRun: false,
        ...task.plugins[0].params,
        installResult: task.plugins[0].lastResult,
      }),
    )
  })

  it('opens the selected verified installation folder and reports native opening errors', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'envsetup-workbench-folder-'))
    try {
      const taskMod = await import('../../src/main/core/task')
      const task = await taskMod.loadTask('workbench-real-folder', '/tmp/tasks')
      task.status = 'succeeded'
      task.plugins[0].status = 'verified_success'
      task.plugins[0].lastResult!.paths = { nvmDir: dir }
      vi.mocked(taskMod.loadTask).mockResolvedValueOnce(task)
      await handlers.get('workbench:open-path')?.({}, { taskId: task.id, pluginId: 'node-env' })
      expect(openPath).toHaveBeenCalledWith(dir)

      openPath.mockResolvedValueOnce('File manager unavailable')
      vi.mocked(taskMod.loadTask).mockResolvedValueOnce(task)
      await expect(
        handlers.get('workbench:open-path')?.({}, { taskId: task.id, pluginId: 'node-env' }),
      ).rejects.toThrow('File manager unavailable')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('rejects native workbench actions for a dry-run plan', async () => {
    const taskMod = await import('../../src/main/core/task')
    const task = await taskMod.loadTask('workbench-plan-only', '/tmp/tasks')
    task.plugins[0].status = 'verified_success'
    task.plugins[0].lastResult!.executionMode = 'dry_run'
    for (const channel of ['workbench:open-path', 'workbench:verify', 'workbench:terminal']) {
      vi.mocked(taskMod.loadTask).mockResolvedValueOnce(task)
      await expect(
        handlers.get(channel)?.(
          {},
          channel === 'workbench:terminal' ? task.id : { taskId: task.id, pluginId: 'node-env' },
        ),
      ).rejects.toThrow(/真实安装/)
    }
    expect(openPath).not.toHaveBeenCalled()
  })

  it('persists failed verification health while keeping the original installation history', async () => {
    const taskMod = await import('../../src/main/core/task')
    const nodePlugin = (await import('../../src/main/plugins/nodeEnvPlugin')).default
    const value = await taskMod.loadTask('workbench-stale-health', '/tmp/tasks')
    value.plugins[0].status = 'verified_success'
    vi.mocked(taskMod.loadTask).mockResolvedValueOnce(value)
    vi.mocked(nodePlugin.verify).mockResolvedValueOnce({
      status: 'failed',
      checks: [],
      error: 'Binary removed externally',
    })
    const checked = await handlers.get('workbench:verify')?.(
      {},
      { taskId: value.id, pluginId: 'node-env' },
    )
    expect(checked).toMatchObject({
      success: false,
      task: {
        plugins: [
          expect.objectContaining({
            status: 'verified_success',
            health: expect.objectContaining({ status: 'unhealthy' }),
          }),
        ],
      },
    })
    expect(taskMod.persistTask).toHaveBeenCalledWith(
      expect.objectContaining({ id: value.id }),
      '/tmp/tasks',
    )
  })

  it('returns scoped activation and uninstall plans without executing native mutations in dry-run mode', async () => {
    const root = await mkdtemp(join(tmpdir(), 'envsetup-manage-plan-'))
    try {
      const taskMod = await import('../../src/main/core/task')
      const value = await taskMod.loadTask('managed-version-plan', '/tmp/tasks')
      value.plugins[0].params.installRootDir = root
      value.plugins[0].status = 'verified_success'
      await mkdir(
        join(root, process.platform === 'win32' ? 'v20.11.1' : 'versions/node/v20.11.1'),
        { recursive: true },
      )
      for (const channel of ['installation:activate', 'installation:uninstall']) {
        vi.mocked(taskMod.loadTask).mockResolvedValueOnce(value)
        const planned = await handlers.get(channel)?.(
          {},
          { taskId: value.id, pluginId: 'node-env' },
        )
        expect(planned).toMatchObject({ executionMode: 'dry_run', commands: expect.any(Array) })
      }
      expect(taskMod.persistTask).not.toHaveBeenCalled()
      const snapshotMod = await import('../../src/main/core/snapshot')
      expect(snapshotMod.createSnapshot).not.toHaveBeenCalled()
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('preserves an explicitly removed installation in the inventory instead of reporting it as broken', async () => {
    const taskMod = await import('../../src/main/core/task')
    const value = await taskMod.loadTask('removed-installation-inventory', '/tmp/tasks')
    value.plugins[0].health = { status: 'removed', checkedAt: '', checks: ['Removed'] }
    vi.mocked(taskMod.listTasks).mockResolvedValueOnce([value])
    const inventory = await handlers.get('installation:list')?.({})
    expect(inventory).toEqual([
      expect.objectContaining({ health: expect.objectContaining({ status: 'removed' }) }),
    ])
  })

  it('classifies execution failures before publishing the final task', async () => {
    const taskMod = await import('../../src/main/core/task')
    const value = await taskMod.loadTask('task-network-failure-analysis', '/tmp/tasks')
    value.status = 'failed'
    value.plugins[0].status = 'failed'
    value.plugins[0].errorCode = 'DOWNLOAD_RETRY_EXHAUSTED'
    value.plugins[0].error = 'Network connection failed'
    vi.mocked(taskMod.loadTask).mockResolvedValueOnce(value)
    vi.mocked(taskMod.executeTask).mockResolvedValueOnce(value)
    await handlers.get('task:start')?.({}, value.id)
    await vi.waitFor(() =>
      expect(send).toHaveBeenCalledWith(
        'task:progress',
        expect.objectContaining({
          type: 'task_done',
          taskSnapshot: expect.objectContaining({
            plugins: [
              expect.objectContaining({
                failureAnalysis: expect.objectContaining({ category: 'network', retryable: true }),
              }),
            ],
          }),
        }),
      ),
    )
  })

  it('rechecks only affected installations after a successful rollback', async () => {
    const taskMod = await import('../../src/main/core/task')
    const snapshotMod = await import('../../src/main/core/snapshot')
    const rollbackMod = await import('../../src/main/core/rollback')
    const nodePlugin = (await import('../../src/main/plugins/nodeEnvPlugin')).default
    const target = await taskMod.loadTask('rollback-health-target', '/tmp/tasks')
    const unrelated = await taskMod.loadTask('rollback-health-unrelated', '/tmp/tasks')
    target.plugins[0].status = unrelated.plugins[0].status = 'verified_success'
    unrelated.plugins[0].params.installRootDir = '/tmp/unrelated-installation'
    vi.mocked(taskMod.listTasks).mockResolvedValueOnce([target, unrelated])
    vi.mocked(taskMod.loadTask).mockResolvedValueOnce(target)
    const baseline = { ...snapshotStub, taskId: target.id, trackedPaths: ['/tmp/toolchain'] }
    vi.mocked(snapshotMod.loadSnapshot)
      .mockResolvedValueOnce(baseline)
      .mockResolvedValueOnce(baseline)
    vi.mocked(rollbackMod.executeRollback).mockResolvedValueOnce({
      success: true,
      executionMode: 'real_run',
      snapshotId: baseline.id,
      filesRestored: 0,
      envVariablesRestored: 0,
      shellConfigsRestored: 0,
      directoriesRemoved: 0,
      errors: [],
      message: 'restored',
    })
    vi.mocked(nodePlugin.verify)
      .mockClear()
      .mockResolvedValueOnce({ status: 'verified_success', checks: ['v20.11.1'] })
    await handlers.get('rollback:execute')?.({}, { snapshotId: baseline.id })
    expect(nodePlugin.verify).toHaveBeenCalledOnce()
    expect(taskMod.persistTask).not.toHaveBeenCalledWith(
      expect.objectContaining({ id: unrelated.id }),
      '/tmp/tasks',
    )
    expect(taskMod.persistTask).toHaveBeenCalledWith(
      expect.objectContaining({
        id: target.id,
        plugins: [
          expect.objectContaining({ health: expect.objectContaining({ status: 'healthy' }) }),
        ],
      }),
      '/tmp/tasks',
    )
  })

  it('recovers an interrupted task as retryable without executing it automatically', async () => {
    const taskMod = await import('../../src/main/core/task')
    const task = await taskMod.loadTask('workbench-interrupted-task', '/tmp/tasks')
    task.status = 'running'
    task.plugins[0].status = 'running'
    vi.mocked(taskMod.listTasks).mockResolvedValueOnce([task])

    const restored = (await handlers.get('task:list')?.({})) as InstallTask[]
    expect(restored[0]).toMatchObject({ status: 'failed' })
    expect(restored[0].plugins[0]).toMatchObject({
      status: 'failed',
      errorCode: 'PLUGIN_EXECUTION_FAILED',
    })
    expect(taskMod.persistTask).toHaveBeenCalledWith(restored[0], '/tmp/tasks')
    expect(taskMod.executeTask).not.toHaveBeenCalled()
  })

  it('creates task with mapped plugin params and persists it', async () => {
    const taskMod = await import('../../src/main/core/task')
    const templateMod = await import('../../src/main/core/template')
    const payload = {
      templateId: 'tpl-1',
      values: { 'node.nodeManager': 'nvm', installRootDir: '/tmp/toolchain' },
      precheck: { level: 'pass', items: [], detections: [], createdAt: '2026-03-25T00:00:00.000Z' },
      locale: 'zh-CN',
    }

    const result = await handlers.get('task:create')?.({}, payload)

    expect(templateMod.mapTemplateValuesToPluginParams).toHaveBeenCalledWith(
      'node-env',
      payload.values,
    )
    expect(taskMod.createTask).toHaveBeenCalledWith(
      expect.objectContaining({
        templateId: 'tpl-1',
        templateVersion: '0.1.0',
        locale: 'zh-CN',
        params: payload.values,
        precheck: payload.precheck,
        plugins: [
          expect.objectContaining({
            pluginId: 'node-env',
            version: '0.1.0',
            params: expect.objectContaining({ 'node.nodeManager': 'nvm', pluginId: 'node-env' }),
          }),
        ],
      }),
    )
    expect(taskMod.persistTask).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'task-created' }),
      '/tmp/tasks',
    )
    expect(result.id).toBe('task-created')
  })

  it('resolves template path fields against home before creating the task', async () => {
    const taskMod = await import('../../src/main/core/task')
    const { homedir } = await import('node:os')
    const payload = {
      templateId: 'tpl-1',
      values: { 'node.nodeManager': 'nvm', 'node.npmCacheDir': '~/custom-cache' },
      locale: 'zh-CN',
    }

    await handlers.get('task:create')?.({}, payload)

    const expectedValues = {
      'node.nodeManager': 'nvm',
      'node.npmCacheDir': join(homedir(), 'custom-cache'),
    }
    expect(taskMod.createTask).toHaveBeenCalledWith(
      expect.objectContaining({
        params: expectedValues,
        plugins: [expect.objectContaining({ params: { ...expectedValues, pluginId: 'node-env' } })],
      }),
    )
  })

  it('resolves template path fields before running precheck', async () => {
    const precheckMod = await import('../../src/main/core/precheck')
    const { homedir } = await import('node:os')

    await handlers.get('task:precheck')?.(
      {},
      {
        templateId: 'tpl-1',
        values: { 'node.npmCacheDir': './relative-cache' },
        locale: 'zh-CN',
      },
    )

    expect(precheckMod.buildRuntimePrecheckInput).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'tpl-1' }),
      { 'node.npmCacheDir': join(homedir(), 'relative-cache') },
      { downloadCacheDir: '/tmp/cache' },
    )
  })

  it('starts task in background, returns running state immediately, then finalizes on success', async () => {
    const snapshotMod = await import('../../src/main/core/snapshot')
    const taskMod = await import('../../src/main/core/task')
    const { hasActiveOperations } = await import('../../src/main/ipc/index')
    const activeAtCompletion: boolean[] = []
    send.mockImplementation((channel, event: TaskProgressEvent) => {
      if (channel === 'task:progress' && event.taskId === 'task-1' && event.type === 'task_done') {
        activeAtCompletion.push(hasActiveOperations())
      }
    })

    const result = await handlers.get('task:start')?.({}, 'task-1')

    expect(snapshotMod.createSnapshot).toHaveBeenCalledWith({
      baseDir: '/tmp/snapshots',
      taskId: 'task-1',
      type: 'auto',
      trackedPaths: [normalize('/tmp/toolchain')],
    })
    expect(taskMod.executeTask).toHaveBeenCalledWith(
      expect.objectContaining({
        task: expect.objectContaining({ id: 'task-1', status: 'running' }),
        tasksDir: '/tmp/tasks',
        dryRun: true,
        emitTaskDone: false,
      }),
    )
    expect(result.snapshotId).toBe('snapshot-1')
    expect(result.status).toBe('running')

    await vi.waitFor(() => {
      expect(send).toHaveBeenCalledWith(
        'task:progress',
        expect.objectContaining({ taskId: 'task-1', pluginId: 'node-env', type: 'command_done' }),
      )
      expect(send).toHaveBeenCalledWith(
        'task:progress',
        expect.objectContaining({ taskId: 'task-1', pluginId: 'task', type: 'task_done' }),
      )
      expect(snapshotMod.markSnapshotDeletable).toHaveBeenCalledWith('/tmp/snapshots', 'snapshot-1')
    })
    expect(activeAtCompletion).toEqual([false])
  })

  it('does not start installation when its rollback snapshot fails', async () => {
    const snapshotMod = await import('../../src/main/core/snapshot')
    const taskMod = await import('../../src/main/core/task')
    vi.mocked(snapshotMod.createSnapshot).mockRejectedValueOnce(new Error('disk full'))
    await expect(handlers.get('task:start')?.({}, 'task-without-snapshot')).rejects.toThrow(
      'Cannot start installation without a rollback snapshot',
    )
    expect(taskMod.executeTask).not.toHaveBeenCalled()
  })

  it('attaches rollback suggestions when background execution fails', async () => {
    const rollbackMod = await import('../../src/main/core/rollback')
    const taskMod = await import('../../src/main/core/task')
    const failedTask: InstallTask = {
      ...(await taskMod.loadTask('task-2', '/tmp/tasks')),
      status: 'failed',
    }

    vi.mocked(taskMod.executeTask).mockResolvedValueOnce(failedTask)
    vi.mocked(rollbackMod.suggestRollbackSnapshots).mockResolvedValueOnce([
      {
        snapshotId: 'snapshot-1',
        createdAt: '2026-03-25T00:00:00.000Z',
        reason: '失败前自动快照',
        confidence: 'high',
      },
    ])

    const result = await handlers.get('task:start')?.({}, 'task-2')

    expect(result.status).toBe('running')
    expect(result.snapshotId).toBe('snapshot-1')

    await vi.waitFor(() => {
      expect(rollbackMod.suggestRollbackSnapshots).toHaveBeenCalledWith('/tmp/snapshots', 'task-2')
      expect(send).toHaveBeenCalledWith(
        'task:progress',
        expect.objectContaining({
          taskId: 'task-2',
          type: 'task_done',
          taskSnapshot: expect.objectContaining({
            status: 'failed',
            rollbackSuggestions: [
              expect.objectContaining({ snapshotId: 'snapshot-1', confidence: 'high' }),
            ],
          }),
        }),
      )
    })
  })

  it('cancels task and returns updated task', async () => {
    const taskMod = await import('../../src/main/core/task')

    const result = await handlers.get('task:cancel')?.({}, 'task-1')

    expect(taskMod.cancelTask).toHaveBeenCalledWith({
      task: expect.objectContaining({ id: 'task-1' }),
      tasksDir: '/tmp/tasks',
    })
    expect(result.status).toBe('cancelled')
  })

  it('waits for the background executor before returning a running task as cancelled', async () => {
    const taskMod = await import('../../src/main/core/task')
    const taskId = 'task-cancel-running'
    let releaseExecution!: (task: InstallTask) => void
    vi.mocked(taskMod.executeTask).mockImplementationOnce(
      () =>
        new Promise<InstallTask>((resolve) => {
          releaseExecution = resolve
        }),
    )
    await handlers.get('task:start')?.({}, taskId)

    const [options] = vi.mocked(taskMod.executeTask).mock.calls[0]
    const cancelling = handlers.get('task:cancel')?.({}, taskId)
    const abortRequested = options.abortSignal?.aborted
    releaseExecution({ ...options.task, status: 'cancelled' })

    await expect(cancelling).resolves.toMatchObject({ id: taskId, status: 'cancelled' })
    await vi.waitFor(() =>
      expect(send).toHaveBeenCalledWith(
        'task:progress',
        expect.objectContaining({ taskId, type: 'task_done' }),
      ),
    )
    expect(abortRequested).toBe(true)
    expect(taskMod.cancelTask).not.toHaveBeenCalled()
  })

  it('retries a plugin in background with mapped execution options', async () => {
    const taskMod = await import('../../src/main/core/task')

    const result = await handlers.get('task:retry-plugin')?.(
      {},
      { taskId: 'task-1', pluginId: 'node-env' },
    )

    expect(taskMod.prepareTaskPluginRetry).toHaveBeenCalledWith({
      task: expect.objectContaining({ id: 'task-1' }),
      pluginId: 'node-env',
      tasksDir: '/tmp/tasks',
    })
    expect(taskMod.executeTask).toHaveBeenCalledWith(
      expect.objectContaining({
        task: expect.objectContaining({ id: 'task-1' }),
        pluginFilter: 'node-env',
        tasksDir: '/tmp/tasks',
        dryRun: true,
        emitTaskDone: false,
      }),
    )
    expect(result.status).toBe('running')
  })

  it('delegates cleanup handler to cleanupDetectedEnvironment', async () => {
    const envMod = await import('../../src/main/core/environment')
    const detection = {
      id: 'node:manager_root:NVM_DIR:/tmp/.nvm',
      tool: 'node',
      kind: 'manager_root',
      path: '/tmp/.nvm',
      source: 'NVM_DIR',
      cleanupSupported: true,
      cleanupPath: '/tmp/.nvm',
      cleanupEnvKey: 'NVM_DIR',
    }

    const result = await handlers.get('environment:cleanup')?.({}, detection)

    expect(envMod.cleanupDetectedEnvironment).toHaveBeenCalledWith(detection, { dryRun: true })
    expect(result).toEqual({ ok: true, detection })
  })

  it('only plans batch cleanup in dry-run mode and skips the backup snapshot', async () => {
    const envMod = await import('../../src/main/core/environment')
    const snapshotMod = await import('../../src/main/core/snapshot')
    const detections = [
      {
        id: 'node:manager_root:NVM_DIR:/tmp/.nvm',
        tool: 'node',
        kind: 'manager_root',
        path: '/tmp/.nvm',
        source: 'NVM_DIR',
        cleanupSupported: true,
        cleanupPath: '/tmp/.nvm',
        cleanupEnvKey: 'NVM_DIR',
      },
    ]

    const result = await handlers.get('environment:cleanup-batch')?.({}, detections)

    expect(snapshotMod.createSnapshot).not.toHaveBeenCalled()
    expect(envMod.cleanupDetectedEnvironments).toHaveBeenCalledWith(detections, { dryRun: true })
    expect(result).not.toHaveProperty('snapshotId')
  })

  it('returns a cleanup plan without removing anything', async () => {
    const envMod = await import('../../src/main/core/environment')
    const snapshotMod = await import('../../src/main/core/snapshot')
    const detections = [
      {
        id: 'node:manager_root:NVM_DIR:/tmp/.nvm',
        tool: 'node',
        kind: 'manager_root',
        path: '/tmp/.nvm',
        source: 'NVM_DIR',
        cleanupSupported: true,
        cleanupPath: '/tmp/.nvm',
      },
      {
        id: 'node:global:/usr/bin/node',
        tool: 'node',
        path: '/usr/bin/node',
        cleanupSupported: false,
      },
    ]

    await handlers.get('environment:cleanup-plan')?.({}, detections)

    expect(snapshotMod.createSnapshot).not.toHaveBeenCalled()
    expect(envMod.cleanupDetectedEnvironments).toHaveBeenCalledWith([detections[0]], {
      dryRun: true,
    })
  })

  it('rejects batch cleanup when no detection supports cleanup', async () => {
    await expect(
      handlers.get('environment:cleanup-batch')?.({}, [
        { id: 'node:global:/usr/bin/node', tool: 'node', cleanupSupported: false },
      ]),
    ).rejects.toThrow('No cleanup-supported environments were provided')
  })

  it('creates cleanup snapshot before real batch cleanup and returns snapshot id', async () => {
    const envMod = await import('../../src/main/core/environment')
    const snapshotMod = await import('../../src/main/core/snapshot')
    const executionModeMod = await import('../../src/main/core/executionMode')
    vi.mocked(executionModeMod.resolveDryRun).mockReturnValueOnce(false)
    const detections = [
      {
        id: 'node:manager_root:NVM_DIR:/tmp/.nvm',
        tool: 'node',
        kind: 'manager_root',
        path: '/tmp/.nvm',
        source: 'NVM_DIR',
        cleanupSupported: true,
        cleanupPath: '/tmp/.nvm',
        cleanupEnvKey: 'NVM_DIR',
      },
    ]

    const result = await handlers.get('environment:cleanup-batch')?.({}, detections)

    expect(envMod.collectCleanupTrackedPaths).toHaveBeenCalledWith(detections)
    expect(snapshotMod.createSnapshot).toHaveBeenCalledWith({
      baseDir: '/tmp/snapshots',
      taskId: expect.stringMatching(/^cleanup-/),
      type: 'manual',
      label: 'cleanup-backup',
      trackedPaths: ['/tmp/.nvm'],
    })
    expect(snapshotMod.updateSnapshotMeta).toHaveBeenCalledWith('/tmp/snapshots', snapshotStub)
    expect(envMod.cleanupDetectedEnvironments).toHaveBeenCalledWith(detections, { dryRun: false })
    expect(result).toEqual({
      snapshotId: 'snapshot-1',
      results: [
        {
          detectionId: 'node:manager_root:NVM_DIR:/tmp/.nvm',
          message: 'cleaned node:manager_root:NVM_DIR:/tmp/.nvm',
        },
      ],
      errors: [],
      message: 'cleaned 1',
    })
  })

  it('preview changes handler delegates to previewEnvChanges', async () => {
    const envMod = await import('../../src/main/core/envPersistence')
    const result = await handlers.get('environment:preview-changes')?.({}, [
      { kind: 'env', key: 'A', value: '1', scope: 'user', description: 'a' },
    ])
    expect(envMod.previewEnvChanges).toHaveBeenCalled()
    expect(result.envCount).toBe(1)
  })

  it('apply changes handler delegates to applyEnvChanges with the plugin block id', async () => {
    const envMod = await import('../../src/main/core/envPersistence')
    const executionModeMod = await import('../../src/main/core/executionMode')
    vi.mocked(executionModeMod.resolveDryRun).mockReturnValueOnce(false)
    const payload = {
      changes: [{ kind: 'env', key: 'A', value: '1', scope: 'user', description: 'a' }],
      blockId: 'node-env',
    }
    const result = await handlers.get('environment:apply-changes')?.({}, payload)
    expect(envMod.applyEnvChanges).toHaveBeenCalledWith({
      changes: payload.changes,
      platform: runtimePlatform,
      blockId: 'node-env',
      dryRun: false,
    })
    expect(result.applied).toHaveLength(1)
  })

  it('apply changes handler only plans changes in dry-run mode', async () => {
    const envMod = await import('../../src/main/core/envPersistence')
    const payload = {
      changes: [{ kind: 'env', key: 'A', value: '1', scope: 'user', description: 'a' }],
    }
    await handlers.get('environment:apply-changes')?.({}, payload)
    expect(envMod.applyEnvChanges).toHaveBeenCalledWith(
      expect.objectContaining({ changes: payload.changes, dryRun: true }),
    )
  })

  it('apply changes handler rejects a payload without a changes array', async () => {
    await expect(handlers.get('environment:apply-changes')?.({}, {})).rejects.toThrow(
      'changes must be an array',
    )
  })

  it('lists snapshots from snapshot meta', async () => {
    const snapshotMod = await import('../../src/main/core/snapshot')
    vi.mocked(snapshotMod.loadSnapshotMeta).mockResolvedValueOnce({
      snapshots: [
        {
          id: 'snapshot-1',
          taskId: 'task-1',
          createdAt: '2026-03-25T00:00:00.000Z',
          type: 'auto',
          canDelete: false,
        },
      ],
      maxSnapshots: 5,
    })

    const result = await handlers.get('snapshot:list')?.({})

    expect(snapshotMod.loadSnapshotMeta).toHaveBeenCalledWith('/tmp/snapshots')
    expect(result.snapshots).toHaveLength(1)
  })

  it('creates manual snapshot using cached task tracked paths', async () => {
    const snapshotMod = await import('../../src/main/core/snapshot')

    await handlers.get('task:create')?.(
      {},
      {
        templateId: 'tpl-1',
        values: {
          installRootDir: '/tmp/toolchain',
          nodeManager: 'nvm',
          nodeVersion: '20.11.1',
          npmCacheDir: '/tmp/npm-cache',
          npmGlobalPrefix: '/tmp/npm-global',
        },
        locale: 'zh-CN',
      },
    )

    await handlers.get('snapshot:create')?.({}, { taskId: 'task-created', label: 'before retry' })

    expect(snapshotMod.createSnapshot).toHaveBeenLastCalledWith({
      baseDir: '/tmp/snapshots',
      taskId: 'task-created',
      type: 'manual',
      label: 'before retry',
      trackedPaths: [normalize('/tmp/toolchain')],
    })
  })

  it('deletes snapshot and rewrites meta without deleted entry', async () => {
    const snapshotMod = await import('../../src/main/core/snapshot')
    vi.mocked(snapshotMod.loadSnapshotMeta).mockResolvedValueOnce({
      snapshots: [
        {
          id: 'snapshot-1',
          taskId: 'task-1',
          createdAt: '2026-03-25T00:00:00.000Z',
          type: 'auto',
          canDelete: false,
        },
        {
          id: 'snapshot-2',
          taskId: 'task-2',
          createdAt: '2026-03-25T00:00:00.000Z',
          type: 'manual',
          canDelete: true,
        },
      ],
      maxSnapshots: 5,
    })

    await handlers.get('snapshot:delete')?.({}, 'snapshot-1')

    expect(snapshotMod.deleteSnapshot).toHaveBeenCalledWith('/tmp/snapshots', 'snapshot-1')
    expect(snapshotMod.saveSnapshotMeta).toHaveBeenCalledWith('/tmp/snapshots', {
      snapshots: [
        {
          id: 'snapshot-2',
          taskId: 'task-2',
          createdAt: '2026-03-25T00:00:00.000Z',
          type: 'manual',
          canDelete: true,
        },
      ],
      maxSnapshots: 5,
    })
  })

  it('delegates rollback suggest and execute handlers', async () => {
    const rollbackMod = await import('../../src/main/core/rollback')
    vi.mocked(rollbackMod.suggestRollbackSnapshots).mockResolvedValueOnce([
      {
        snapshotId: 'snapshot-1',
        createdAt: '2026-03-25T00:00:00.000Z',
        reason: '最近可用快照',
        confidence: 'high',
      },
    ])

    const suggestions = await handlers.get('rollback:suggest')?.(
      {},
      {
        taskId: 'task-1',
        failureAnalysis: { category: 'conflict', message: 'conflict', retryable: false },
      },
    )
    const rollbackResult = await handlers.get('rollback:execute')?.(
      {},
      {
        snapshotId: 'snapshot-1',
        trackedPaths: ['/tmp/toolchain'],
      },
    )

    expect(rollbackMod.suggestRollbackSnapshots).toHaveBeenCalledWith('/tmp/snapshots', 'task-1', {
      category: 'conflict',
      message: 'conflict',
      retryable: false,
    })
    expect(rollbackMod.executeRollback).toHaveBeenCalledWith(
      '/tmp/snapshots',
      'snapshot-1',
      ['/tmp/toolchain'],
      undefined,
      { dryRun: true, rollbackCommands: ['brew uninstall git'], skipRollbackCommands: false },
    )
    expect(suggestions).toHaveLength(1)
    expect(rollbackResult.success).toBe(true)
    expect(rollbackResult.executionMode).toBe('dry_run')
  })

  it('uses rollbackBaseSnapshotId as the authoritative restore target for task rollbacks', async () => {
    const rollbackMod = await import('../../src/main/core/rollback')
    const snapshotMod = await import('../../src/main/core/snapshot')
    const taskMod = await import('../../src/main/core/task')
    const rollbackTaskId = 'task-rollback-1'

    vi.mocked(snapshotMod.loadSnapshot).mockResolvedValueOnce({
      ...snapshotStub,
      id: 'snapshot-1',
      taskId: rollbackTaskId,
    })

    vi.mocked(taskMod.loadTask).mockResolvedValueOnce({
      ...(await taskMod.loadTask(rollbackTaskId, '/tmp/tasks')),
      id: rollbackTaskId,
      snapshotId: 'snapshot-1',
      rollbackBaseSnapshotId: 'snapshot-cleanup-1',
    })

    await handlers.get('rollback:execute')?.(
      {},
      {
        snapshotId: 'snapshot-1',
      },
    )

    expect(rollbackMod.executeRollback).toHaveBeenCalledWith(
      '/tmp/snapshots',
      'snapshot-cleanup-1',
      [],
      undefined,
      { dryRun: true, rollbackCommands: ['brew uninstall git'], skipRollbackCommands: true },
    )
  })

  it('delegates enhanced precheck handler', async () => {
    const enhancedPrecheckMod = await import('../../src/main/core/enhancedPrecheck')
    const payload = {
      pluginResults: [{ pluginId: 'node-env' }],
      installedVersions: { node: '20.11.1' },
    }

    const result = await handlers.get('precheck:enhanced')?.({}, payload)

    expect(enhancedPrecheckMod.runPrecheck).toHaveBeenCalledWith(
      payload.pluginResults,
      payload.installedVersions,
    )
    expect(result.canProceed).toBe(true)
  })

  it('dialog pick-directory returns selected path or undefined when canceled', async () => {
    showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: ['/tmp/chosen'] })
    const selected = await handlers.get('dialog:pick-directory')?.({}, { defaultPath: '/tmp' })
    expect(selected).toBe('/tmp/chosen')

    showOpenDialog.mockResolvedValueOnce({ canceled: true, filePaths: [] })
    const canceled = await handlers.get('dialog:pick-directory')?.({}, { defaultPath: '/tmp' })
    expect(canceled).toBeUndefined()
  })

  it('dialog pick-plugin-import returns selected zip path or undefined when canceled', async () => {
    showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: ['/tmp/acme.zip'] })
    const selected = await handlers.get('dialog:pick-plugin-import')?.({})
    expect(selected).toBe('/tmp/acme.zip')

    showOpenDialog.mockResolvedValueOnce({ canceled: true, filePaths: [] })
    const canceled = await handlers.get('dialog:pick-plugin-import')?.({})
    expect(canceled).toBeUndefined()
  })

  it('imports plugin from zip and returns template id', async () => {
    const pluginMod = await import('../../src/main/core/plugin')
    const tempDir = await mkdtemp(join(tmpdir(), 'envsetup-ipc-plugin-'))
    const pluginZipPath = join(tempDir, 'acme.zip')
    await writeFile(pluginZipPath, 'zip', 'utf8')
    vi.mocked(pluginMod.importPluginFromZip).mockResolvedValueOnce({
      manifest: {
        id: 'acme-env',
        name: { 'zh-CN': 'Acme 环境', en: 'Acme Environment' },
        version: '1.0.0',
        mainAppVersion: '^0.2.4',
        platforms: ['darwin', 'win32'],
        permissions: ['download'],
        parameters: {},
        dependencies: [],
        entry: 'index.mjs',
      },
      sourcePath: '/tmp/staging/acme-env',
      entryPath: '/tmp/staging/acme-env/index.mjs',
      importedAt: '2026-03-25T00:00:00.000Z',
      storagePath: '/tmp/plugins/acme-env/1.0.0',
    })

    try {
      const result = await handlers.get('plugin:import')?.({}, { path: pluginZipPath })

      expect(pluginMod.importPluginFromZip).toHaveBeenCalledWith(pluginZipPath, '/tmp/staging', {
        registryDir: '/tmp/plugins',
        appVersion: '0.2.4',
      })
      expect(result).toEqual(
        expect.objectContaining({
          templateId: 'imported-acme-env-1.0.0',
          manifest: expect.objectContaining({ id: 'acme-env' }),
        }),
      )
    } finally {
      await rm(tempDir, { recursive: true, force: true })
    }
  })

  it('delegates database status to the service layer after validating the target', async () => {
    const databaseServiceMod = await import('../../src/main/core/databaseService')

    const status = await handlers.get('database:status')?.(
      {},
      {
        tool: 'redis',
        dataDir: '/Users/demo/Redis',
      },
    )

    expect(databaseServiceMod.getDatabaseStatus).toHaveBeenCalledWith(
      'redis',
      resolve('/Users/demo/Redis'),
    )
    expect(status).toMatchObject({ tool: 'redis', state: 'stopped' })
    await expect(
      handlers.get('database:status')?.({}, { tool: 'mysql', dataDir: 'relative/path' }),
    ).rejects.toThrow('Invalid')
  })

  it('delegates database control while idle and rejects it during a running task', async () => {
    const databaseControlMod = await import('../../src/main/core/databaseControl')
    const payload = { tool: 'redis', dataDir: '/Users/demo/Redis', action: 'stop' }

    await handlers.get('database:control')?.({}, payload)
    expect(databaseControlMod.controlManagedDatabase).toHaveBeenCalledWith(payload)

    // 通过 task:start 制造一个未结束的后台任务，再验证数据库控制被拒绝。
    const taskMod = await import('../../src/main/core/task')
    let releaseExecution!: (task: InstallTask) => void
    vi.mocked(taskMod.executeTask).mockImplementationOnce(
      () =>
        new Promise<InstallTask>((resolve) => {
          releaseExecution = resolve
        }),
    )
    await handlers.get('task:start')?.({}, 'task-1')
    await vi.waitFor(() => expect(taskMod.executeTask).toHaveBeenCalled())
    await expect(handlers.get('database:control')?.({}, payload)).rejects.toThrow(
      'Wait for the installation task to finish',
    )
    releaseExecution({
      ...(await taskMod.loadTask('task-1', '/tmp/tasks')),
      status: 'succeeded',
    })
    await vi.waitFor(() =>
      expect(handlers.get('database:control')?.({}, payload)).resolves.toBeDefined(),
    )
  })

  it('routes renderer log entries to the logger by level', async () => {
    const appLoggerMod = await import('../../src/main/core/appLogger')

    await handlers.get('log:write')?.(
      {},
      { level: 'error', source: 'renderer', message: 'precheck failed' },
    )
    await handlers.get('log:write')?.(
      {},
      { level: 'info', source: 'renderer', message: 'task created', context: { id: 'task-1' } },
    )

    expect(appLoggerMod.writeLog).toHaveBeenNthCalledWith(1, {
      level: 'error',
      source: 'renderer',
      message: 'precheck failed',
    })
    expect(appLoggerMod.writeLog).toHaveBeenNthCalledWith(2, {
      level: 'info',
      source: 'renderer',
      message: 'task created',
      context: { id: 'task-1' },
    })
  })

  it('exports logs to the chosen path and summarizes entry counts', async () => {
    const appLoggerMod = await import('../../src/main/core/appLogger')
    const exportDir = await mkdtemp(join(tmpdir(), 'envsetup-ipc-export-'))
    const exportPath = join(exportDir, 'envsetup-logs.log')
    showSaveDialog.mockResolvedValueOnce({ canceled: false, filePath: exportPath })

    try {
      const result = await handlers.get('log:export')?.({}, 'text')

      expect(showSaveDialog).toHaveBeenCalledWith(
        expect.objectContaining({ filters: [{ name: 'Log', extensions: ['log', 'txt'] }] }),
      )
      expect(appLoggerMod.buildExportContent).toHaveBeenCalledWith('text')
      expect(await readFile(exportPath, 'utf8')).toBe('[INFO] line one\n[ERROR] line two\n')
      expect(result).toEqual({
        filePath: exportPath,
        totalEntries: 2,
        infoCount: 1,
        errorCount: 1,
      })
    } finally {
      await rm(exportDir, { recursive: true, force: true })
    }
  })

  it('returns undefined without writing when the log export is canceled', async () => {
    const appLoggerMod = await import('../../src/main/core/appLogger')
    showSaveDialog.mockResolvedValueOnce({ canceled: true, filePaths: [] })

    await expect(handlers.get('log:export')?.({}, 'json')).resolves.toBeUndefined()
    expect(showSaveDialog).toHaveBeenCalledWith(
      expect.objectContaining({ filters: [{ name: 'JSON', extensions: ['json'] }] }),
    )
    expect(appLoggerMod.buildExportContent).not.toHaveBeenCalled()
  })

  it('caches bootstrap data and reloads it after derived caches are cleared', async () => {
    const templateMod = await import('../../src/main/core/template')
    const executionModeMod = await import('../../src/main/core/executionMode')
    const clearCaches = async () => {
      vi.mocked(executionModeMod.resolveDryRun).mockReturnValueOnce(false)
      await handlers.get('environment:cleanup')?.(
        {},
        {
          id: 'node:global:/usr/bin/node',
          tool: 'node',
          kind: 'global',
          path: '/usr/bin/node',
          source: 'PATH',
          cleanupSupported: true,
        },
      )
    }
    await clearCaches()
    vi.mocked(templateMod.loadTemplatesFromDirectory).mockClear()
    const first = await handlers.get('bootstrap:load')?.({})
    const second = await handlers.get('bootstrap:load')?.({})
    expect(second).toBe(first)
    expect(templateMod.loadTemplatesFromDirectory).toHaveBeenCalledTimes(1)

    // 真实清理会清空派生缓存，下一次 bootstrap 必须重新读取模板。
    await clearCaches()
    const third = await handlers.get('bootstrap:load')?.({})
    expect(third).not.toBe(first)
    expect(templateMod.loadTemplatesFromDirectory).toHaveBeenCalledTimes(2)
  })

  describe.each([
    ['node', 'node', 'nodeVersion'],
    ['node', 'nvm', 'nodeVersion'],
    ['java', 'jdk', 'javaVersion'],
    ['java', 'sdkman', 'javaVersion'],
    ['python', 'python', 'pythonVersion'],
    ['python', 'conda', 'pythonVersion'],
    ['git', 'git', 'gitVersion'],
    ['git', 'homebrew', 'gitVersion'],
    ['mysql', 'package', 'mysqlVersion'],
    ['redis', 'package', 'redisVersion'],
    ['maven', 'maven', 'mavenVersion'],
    ['maven', 'package', 'mavenVersion'],
  ])('task:create action matrix for %s via %s', (tool, manager, versionKey) => {
    it('passes manager-specific values through mapping and task creation', async () => {
      const taskMod = await import('../../src/main/core/task')
      const payload = {
        templateId: 'tpl-1',
        values: {
          [`${tool}.${tool}Manager`]: manager,
          installRootDir: `/tmp/${tool}`,
          [`${tool}.${versionKey}`]: '1.0.0',
        },
        locale: 'zh-CN',
      }

      await handlers.get('task:create')?.({}, payload)

      expect(taskMod.createTask).toHaveBeenCalledWith(
        expect.objectContaining({
          params: payload.values,
          plugins: [expect.objectContaining({ params: expect.objectContaining(payload.values) })],
        }),
      )
    })
  })
})
