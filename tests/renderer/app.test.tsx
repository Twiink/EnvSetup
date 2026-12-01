/**
 * app 视图及交互行为的渲染测试。
 */

// @vitest-environment jsdom

import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { cleanup } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { EnvSetupApi, InstallTask } from '../../src/main/core/contracts'
import App from '../../src/renderer/App'

const nodeTemplateFixture = {
  id: 'node-template',
  name: {
    'zh-CN': 'Node.js 开发环境',
    en: 'Node.js Environment',
  },
  version: '0.1.0',
  platforms: ['darwin'],
  description: {
    'zh-CN': 'Node.js 开发环境模板',
    en: 'Node.js environment template',
  },
  plugins: [{ pluginId: 'node-env', version: '0.1.0' }],
  defaults: {},
  overrides: {},
  checks: [],
  fields: {
    'node.nodeManager': {
      key: 'node.nodeManager',
      type: 'enum',
      value: 'nvm',
      editable: true,
      required: true,
      enum: ['node', 'nvm'],
    },
    'node.nodeVersion': {
      key: 'node.nodeVersion',
      type: 'version',
      value: '20.11.1',
      editable: true,
      required: true,
    },
    'node.installRootDir': {
      key: 'node.installRootDir',
      type: 'path',
      value: '/tmp/toolchain',
      editable: true,
      required: true,
    },
  },
}

const javaTemplateFixture = {
  id: 'java-template',
  name: {
    'zh-CN': 'Java 开发环境',
    en: 'Java Environment',
  },
  version: '0.1.0',
  platforms: ['darwin'],
  description: {
    'zh-CN': 'Java 开发环境模板',
    en: 'Java environment template',
  },
  plugins: [{ pluginId: 'java-env', version: '0.1.0' }],
  defaults: {},
  overrides: {},
  checks: ['java'],
  fields: {
    'java.javaManager': {
      key: 'java.javaManager',
      type: 'enum',
      value: 'jdk',
      editable: true,
      required: true,
      enum: ['jdk', 'sdkman'],
    },
    'java.javaVersion': {
      key: 'java.javaVersion',
      type: 'version',
      value: '21.0.6',
      editable: true,
      required: true,
    },
    'java.installRootDir': {
      key: 'java.installRootDir',
      type: 'path',
      value: '/tmp/java-toolchain',
      editable: true,
      required: true,
    },
  },
}

const pythonTemplateFixture = {
  id: 'python-template',
  name: {
    'zh-CN': 'Python 开发环境',
    en: 'Python Environment',
  },
  version: '0.1.0',
  platforms: ['darwin'],
  description: {
    'zh-CN': 'Python 开发环境模板',
    en: 'Python environment template',
  },
  plugins: [{ pluginId: 'python-env', version: '0.1.0' }],
  defaults: {},
  overrides: {},
  checks: ['python'],
  fields: {
    'python.pythonManager': {
      key: 'python.pythonManager',
      type: 'enum',
      value: 'python',
      editable: true,
      required: true,
      enum: ['python', 'conda'],
    },
    'python.pythonVersion': {
      key: 'python.pythonVersion',
      type: 'version',
      value: '3.12.10',
      editable: true,
      required: true,
    },
    'python.installRootDir': {
      key: 'python.installRootDir',
      type: 'path',
      value: '/tmp/python-toolchain',
      editable: true,
      required: true,
    },
  },
}

const gitTemplateFixture = {
  id: 'git-template',
  name: {
    'zh-CN': 'Git 开发环境',
    en: 'Git Environment',
  },
  version: '0.1.0',
  platforms: ['darwin'],
  description: {
    'zh-CN': 'Git 开发环境模板',
    en: 'Git environment template',
  },
  plugins: [{ pluginId: 'git-env', version: '0.1.0' }],
  defaults: {},
  overrides: {},
  checks: ['git'],
  fields: {
    'git.gitManager': {
      key: 'git.gitManager',
      type: 'enum',
      value: 'git',
      editable: true,
      required: true,
      enum: ['git', 'homebrew'],
    },
    'git.gitVersion': {
      key: 'git.gitVersion',
      type: 'version',
      value: '2.51.1',
      editable: true,
      required: true,
    },
    'git.installRootDir': {
      key: 'git.installRootDir',
      type: 'path',
      value: '/tmp/git-toolchain',
      editable: true,
      required: true,
    },
  },
}

const mysqlTemplateFixture = {
  id: 'mysql-template',
  name: {
    'zh-CN': 'MySQL 数据库环境',
    en: 'MySQL Database Environment',
  },
  version: '0.1.0',
  platforms: ['darwin'],
  description: {
    'zh-CN': 'MySQL 数据库环境模板',
    en: 'MySQL database template',
  },
  plugins: [{ pluginId: 'mysql-env', version: '0.1.0' }],
  defaults: {},
  overrides: {},
  checks: ['mysql'],
  fields: {
    'mysql.mysqlManager': {
      key: 'mysql.mysqlManager',
      type: 'enum',
      value: 'package',
      editable: true,
      required: true,
      enum: ['mysql', 'package'],
    },
    'mysql.mysqlVersion': {
      key: 'mysql.mysqlVersion',
      type: 'version',
      value: '8.4.8',
      editable: true,
      required: true,
    },
    'mysql.installRootDir': {
      key: 'mysql.installRootDir',
      type: 'path',
      value: '/tmp/mysql-toolchain',
      editable: true,
      required: true,
    },
  },
}

const redisTemplateFixture = {
  id: 'redis-template',
  name: {
    'zh-CN': 'Redis 缓存环境',
    en: 'Redis Cache Environment',
  },
  version: '0.1.0',
  platforms: ['darwin'],
  description: {
    'zh-CN': 'Redis 缓存环境模板',
    en: 'Redis cache template',
  },
  plugins: [{ pluginId: 'redis-env', version: '0.1.0' }],
  defaults: {},
  overrides: {},
  checks: ['redis'],
  fields: {
    'redis.redisManager': {
      key: 'redis.redisManager',
      type: 'enum',
      value: 'package',
      editable: true,
      required: true,
      enum: ['redis', 'package'],
    },
    'redis.redisVersion': {
      key: 'redis.redisVersion',
      type: 'version',
      value: '7.4.7',
      editable: true,
      required: true,
    },
    'redis.installRootDir': {
      key: 'redis.installRootDir',
      type: 'path',
      value: '/tmp/redis-toolchain',
      editable: true,
      required: true,
    },
  },
}

const mavenTemplateFixture = {
  id: 'maven-template',
  name: {
    'zh-CN': 'Maven 构建环境',
    en: 'Maven Build Environment',
  },
  version: '0.1.0',
  platforms: ['darwin'],
  description: {
    'zh-CN': 'Maven 构建环境模板',
    en: 'Maven build template',
  },
  plugins: [{ pluginId: 'maven-env', version: '0.1.0' }],
  defaults: {},
  overrides: {},
  checks: ['maven'],
  fields: {
    'maven.mavenManager': {
      key: 'maven.mavenManager',
      type: 'enum',
      value: 'maven',
      editable: true,
      required: true,
      enum: ['maven', 'package'],
    },
    'maven.mavenVersion': {
      key: 'maven.mavenVersion',
      type: 'version',
      value: '3.9.11',
      editable: true,
      required: true,
    },
    'maven.installRootDir': {
      key: 'maven.installRootDir',
      type: 'path',
      value: '/tmp/maven-toolchain',
      editable: true,
      required: true,
    },
  },
}

const pickDirectory = vi.fn()
const pickPluginImportPath = vi.fn()
const importPluginFromPath = vi.fn()
const runPrecheck = vi.fn()
const onTaskProgress = vi.fn()
const removeTaskProgressListener = vi.fn()
const startTask = vi.fn()
const cancelTask = vi.fn()
const retryPlugin = vi.fn()
const cleanupEnvironment = vi.fn()
const cleanupEnvironments = vi.fn()
const previewEnvChanges = vi.fn()
const applyEnvChanges = vi.fn()
const listSnapshots = vi.fn()
const createSnapshot = vi.fn()
const deleteSnapshot = vi.fn()
const executeRollback = vi.fn()
let taskProgressHandler:
  | ((
      event: Parameters<EnvSetupApi['onTaskProgress']>[0] extends (event: infer E) => void
        ? E
        : never,
    ) => void)
  | undefined

beforeEach(() => {
  window.localStorage.clear()
  pickDirectory.mockReset()
  pickDirectory.mockResolvedValue('/tmp/selected-toolchain')
  pickPluginImportPath.mockReset()
  pickPluginImportPath.mockResolvedValue('/tmp/acme-plugin.zip')
  importPluginFromPath.mockReset()
  importPluginFromPath.mockResolvedValue({
    manifest: {
      id: 'acme-env',
      name: { 'zh-CN': 'Acme 环境', en: 'Acme Environment' },
      version: '1.0.0',
      mainAppVersion: '^0.2.4',
      platforms: ['darwin'],
      permissions: ['download'],
      parameters: {},
      dependencies: [],
      entry: 'index.mjs',
    },
    sourcePath: '/tmp/acme-plugin',
    entryPath: '/tmp/acme-plugin/index.mjs',
    importedAt: new Date().toISOString(),
    templateId: 'imported-acme-env-1.0.0',
  })
  runPrecheck.mockReset()
  runPrecheck.mockResolvedValue({
    level: 'pass',
    items: [],
    detections: [],
    createdAt: new Date().toISOString(),
  })
  onTaskProgress.mockReset()
  onTaskProgress.mockImplementation((callback) => {
    taskProgressHandler = callback
  })
  removeTaskProgressListener.mockReset()
  taskProgressHandler = undefined
  startTask.mockReset()
  cancelTask.mockReset()
  retryPlugin.mockReset()
  cleanupEnvironment.mockReset()
  cleanupEnvironments.mockReset()
  previewEnvChanges.mockReset()
  applyEnvChanges.mockReset()
  executeRollback.mockReset()
  previewEnvChanges.mockResolvedValue({
    envCount: 0,
    pathCount: 0,
    profileCount: 0,
    targets: [],
  })
  cleanupEnvironment.mockResolvedValue({ ok: true })
  cleanupEnvironments.mockResolvedValue({
    snapshotId: 'snapshot-cleanup-1',
    results: [],
    errors: [],
    message: 'Successfully cleaned 2 environment(s)',
  })
  applyEnvChanges.mockResolvedValue({ applied: [], skipped: [] })
  listSnapshots.mockReset()
  listSnapshots.mockResolvedValue({
    snapshots: [
      {
        id: 'snapshot-1',
        taskId: 'task-1',
        createdAt: '2026-03-25T00:00:00.000Z',
        type: 'auto',
        label: 'before-install',
        canDelete: false,
      },
    ],
    maxSnapshots: 5,
  })
  createSnapshot.mockReset()
  createSnapshot.mockResolvedValue({
    id: 'snapshot-manual-1',
    taskId: 'task-1',
    createdAt: '2026-03-25T00:00:00.000Z',
    type: 'manual',
    label: 'task-1-manual',
    trackedPaths: [],
    files: {},
    environment: { variables: {}, path: [] },
    shellConfigs: {},
    metadata: { platform: 'darwin', diskUsage: 0, fileCount: 0 },
  })
  deleteSnapshot.mockReset()
  deleteSnapshot.mockResolvedValue(undefined)
  executeRollback.mockResolvedValue({
    success: true,
    executionMode: 'real_run',
    snapshotId: 'snapshot-cleanup-1',
    filesRestored: 2,
    envVariablesRestored: 1,
    shellConfigsRestored: 1,
    directoriesRemoved: 0,
    errors: [],
    message:
      'Successfully restored 2 file(s), 1 shell config(s), ran 0 rollback command(s), removed 0 dir(s)',
  })
  cancelTask.mockResolvedValue({
    id: 'task-1',
    templateId: 'node-template',
    templateVersion: '0.1.0',
    locale: 'zh-CN',
    status: 'cancelled',
    params: {},
    plugins: [],
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  })
  retryPlugin.mockImplementation(async () => ({
    id: 'task-1',
    templateId: 'node-template',
    templateVersion: '0.1.0',
    locale: 'zh-CN',
    status: 'running',
    params: {},
    plugins: [
      {
        pluginId: 'node-env',
        version: '0.1.0',
        status: 'running',
        params: {},
        logs: [],
        context: {},
      },
    ],
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  }))
  startTask.mockImplementation(async () => ({
    id: 'task-1',
    templateId: 'node-template',
    templateVersion: '0.1.0',
    locale: 'zh-CN',
    status: 'running',
    params: {},
    plugins: [
      {
        pluginId: 'node-env',
        version: '0.1.0',
        status: 'running',
        params: {},
        logs: [],
        context: {},
      },
    ],
    snapshotId: 'snapshot-1',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  }))

  const api: EnvSetupApi = {
    pauseTask: vi
      .fn()
      .mockImplementation(async () => ({ ...(await startTask('task-1')), status: 'paused' })),
    refreshTaskEnvironment: vi
      .fn()
      .mockImplementation(async () => ({ ...(await startTask('task-1')), status: 'succeeded' })),
    listBundles: vi.fn().mockResolvedValue([]),
    saveBundle: vi.fn().mockResolvedValue({
      id: 'bundle-1',
      schemaVersion: 1,
      name: 'My bundle',
      templateIds: ['node-template'],
      values: {},
      platform: 'darwin',
      updatedAt: '',
    }),
    deleteBundle: vi.fn().mockResolvedValue(undefined),
    exportBundle: vi.fn().mockResolvedValue(true),
    importBundle: vi.fn().mockResolvedValue(undefined),
    listInstallations: vi.fn().mockResolvedValue([]),
    activateInstallation: vi
      .fn()
      .mockResolvedValue({ executionMode: 'real_run', message: 'Default version updated' }),
    upgradeInstallation: vi
      .fn()
      .mockResolvedValue({ executionMode: 'real_run', message: 'Updated' }),
    uninstallInstallation: vi
      .fn()
      .mockResolvedValue({ executionMode: 'real_run', message: 'Removed' }),
    listTasks: vi.fn().mockResolvedValue([]),
    openInstalledPath: vi.fn().mockResolvedValue(undefined),
    openTerminal: vi.fn().mockResolvedValue(undefined),
    copyText: vi.fn().mockResolvedValue(undefined),
    verifyInstalledTool: vi
      .fn()
      .mockResolvedValue({ command: 'node --version', output: 'v24.13.1', success: true }),
    getDatabaseStatus: vi.fn(async ({ tool, dataDir }) => ({
      tool,
      dataDir,
      state: 'not_installed',
      autoStart: false,
    })),
    controlDatabase: vi.fn(),
    loadBootstrap: vi.fn().mockResolvedValue({
      templates: [
        nodeTemplateFixture,
        javaTemplateFixture,
        pythonTemplateFixture,
        gitTemplateFixture,
        mysqlTemplateFixture,
        redisTemplateFixture,
        mavenTemplateFixture,
      ],
      nodeLtsVersions: ['24.13.1', '22.22.1', '20.20.1'],
      javaLtsVersions: ['21.0.6', '17.0.14', '11.0.26'],
      pythonVersions: ['3.12.10', '3.11.10', '3.10.15'],
      gitVersions: ['2.49.1', '2.48.2'],
      mysqlVersions: ['8.4.8', '8.4.7'],
      redisVersions: ['7.4.7', '7.4.6'],
      mavenVersions: ['3.9.11', '3.9.10'],
      loadedAt: new Date().toISOString(),
    }),
    listTemplates: vi
      .fn()
      .mockResolvedValue([
        nodeTemplateFixture,
        javaTemplateFixture,
        pythonTemplateFixture,
        gitTemplateFixture,
        mysqlTemplateFixture,
        redisTemplateFixture,
        mavenTemplateFixture,
      ]),
    listNodeLtsVersions: vi.fn().mockResolvedValue(['24.13.1', '22.22.1', '20.20.1']),
    listJavaLtsVersions: vi.fn().mockResolvedValue(['21.0.6', '17.0.14', '11.0.26']),
    listPythonVersions: vi.fn().mockResolvedValue(['3.12.10', '3.11.10', '3.10.15']),
    listGitVersions: vi.fn().mockResolvedValue(['2.49.1', '2.48.2']),
    listMysqlVersions: vi.fn().mockResolvedValue(['8.4.8', '8.4.7']),
    listRedisVersions: vi.fn().mockResolvedValue(['7.4.7', '7.4.6']),
    listMavenVersions: vi.fn().mockResolvedValue(['3.9.11', '3.9.10']),
    runPrecheck,
    createTask: vi.fn().mockResolvedValue({
      id: 'task-1',
      templateId: 'node-template',
      templateVersion: '0.1.0',
      locale: 'zh-CN',
      status: 'draft',
      params: {},
      plugins: [
        {
          pluginId: 'node-env',
          version: '0.1.0',
          status: 'failed',
          params: {},
          logs: [],
          context: {},
          lastResult: {
            status: 'installed_unverified',
            executionMode: 'real_run',
            version: '20.11.1',
            paths: {
              installRootDir: '/tmp/toolchain',
              npmCacheDir: '/tmp/npm-cache',
              npmGlobalPrefix: '/tmp/npm-global',
            },
            envChanges: [
              {
                kind: 'env',
                key: 'npm_config_cache',
                value: '/tmp/npm-cache',
                scope: 'user',
                description: 'Set npm cache directory.',
              },
            ],
            downloads: [],
            commands: [],
            logs: [],
            summary: 'Completed Node.js environment install commands.',
          },
        },
      ],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    }),
    startTask,
    cancelTask,
    retryPlugin,
    cleanupEnvironment,
    cleanupEnvironments,
    pickDirectory,
    pickPluginImportPath,
    importPluginFromPath,
    previewEnvChanges,
    applyEnvChanges,
    onTaskProgress,
    removeTaskProgressListener,
    listSnapshots,
    createSnapshot,
    deleteSnapshot,
    suggestRollback: vi.fn(),
    executeRollback,
    runEnhancedPrecheck: vi.fn(),
    writeLog: vi.fn().mockResolvedValue(undefined),
    exportLogs: vi.fn().mockResolvedValue(undefined),
  }

  Object.defineProperty(window, 'envSetup', {
    configurable: true,
    writable: true,
    value: api,
  })
})

afterEach(() => {
  cleanup()
})

async function clickEnabledButton(name: string) {
  if (name === '创建快照') fireEvent.click(screen.getByRole('button', { name: '快照与回滚' }))
  const button = (await screen.findAllByRole('button', { name }))[0]
  await waitFor(() => {
    expect(button).toBeEnabled()
  })
  fireEvent.click(button)
}

async function runPassingPrecheck() {
  await clickEnabledButton('运行预检')
  await screen.findByText('当前预检项均已通过。')
}

async function emitTaskProgress(
  event: Parameters<Exclude<typeof taskProgressHandler, undefined>>[0],
) {
  if (!taskProgressHandler) {
    throw new Error('task progress listener was not registered')
  }

  await act(async () => {
    taskProgressHandler?.(event)
  })
}

async function renderNodeApp() {
  render(<App />)
  await screen.findByRole('heading', { name: '一套选好，一起开工。' })
  document.querySelectorAll('details').forEach((details) => {
    details.open = true
  })
  fireEvent.click(screen.getByRole('button', { name: 'Node.js 开发环境' }))
  document.querySelectorAll('details').forEach((details) => {
    details.open = true
  })
}

describe('App', () => {
  it('checks and starts a complete bundle with the selected template IDs', async () => {
    render(<App />)
    fireEvent.click(await screen.findByRole('button', { name: '检查并开始安装' }))
    await waitFor(() =>
      expect(window.envSetup.createTask).toHaveBeenCalledWith(
        expect.objectContaining({
          templateIds: ['java-template', 'maven-template', 'git-template', 'mysql-template'],
        }),
      ),
    )
    await waitFor(() => expect(startTask).toHaveBeenCalledWith('task-1'))
    expect(await screen.findByRole('heading', { name: '正在组装你的开发环境' })).toBeInTheDocument()
    await emitTaskProgress({
      taskId: 'task-1',
      pluginId: 'node-env',
      type: 'download_progress',
      phase: 'download',
      message: 'node.zip',
      download: { fileName: 'node.zip', receivedBytes: 62, totalBytes: 100, bytesPerSecond: 7 },
      timestamp: new Date().toISOString(),
    })
    expect(screen.getByRole('progressbar', { name: 'Node.js 下载进度' })).toHaveAttribute(
      'value',
      '62',
    )
    fireEvent.click(screen.getByRole('button', { name: '关闭科幻动效' }))
    expect(document.querySelector('.chamber')).toHaveAttribute('data-motion', 'false')
    expect(window.localStorage.getItem('envsetup.motion')).toBe('off')
  })

  it('requires warning acknowledgement and never starts blocked installations', async () => {
    runPrecheck.mockResolvedValueOnce({
      level: 'warn',
      items: [],
      detections: [],
      createdAt: new Date().toISOString(),
    })
    render(<App />)
    fireEvent.click(await screen.findByRole('button', { name: '检查并开始安装' }))
    await screen.findByRole('button', { name: '确认提示并开始安装' })
    expect(window.envSetup.createTask).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: '确认提示并开始安装' }))
    await waitFor(() => expect(startTask).toHaveBeenCalled())
    cleanup()
    vi.mocked(window.envSetup.createTask).mockClear()
    startTask.mockClear()
    runPrecheck.mockResolvedValueOnce({
      level: 'block',
      items: [{ level: 'block', code: 'PLATFORM_UNSUPPORTED', message: 'unsupported' }],
      detections: [],
      createdAt: new Date().toISOString(),
    })
    render(<App />)
    fireEvent.click(await screen.findByRole('button', { name: '检查并开始安装' }))
    await screen.findByTestId('precheck-level-badge')
    expect(startTask).not.toHaveBeenCalled()
    expect(window.envSetup.createTask).not.toHaveBeenCalled()
  })

  it('shows the installation impact and waits for confirmation before creating a task', async () => {
    runPrecheck.mockResolvedValueOnce({
      level: 'pass',
      items: [],
      detections: [],
      createdAt: '',
      enhanced: {
        conflicts: [],
        canProceed: true,
        plan: {
          fileOperations: [{ type: 'create', path: '/tmp/new-tool' }],
          envChanges: [],
          estimatedDiskUsage: 0,
          estimatedDownloadSize: 0,
          estimatedDurationMs: 0,
          pluginCount: 4,
        },
        impact: {
          filesCreated: 1,
          filesModified: 0,
          filesDeleted: 0,
          envVarsChanged: 0,
          totalDiskUsage: 0,
          estimatedDurationMs: 0,
        },
      },
    })
    render(<App />)
    fireEvent.click(await screen.findByRole('button', { name: '检查并开始安装' }))
    await screen.findByText('安装影响预览')
    expect(window.envSetup.createTask).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: '确认计划并开始安装' }))
    await waitFor(() => expect(window.envSetup.createTask).toHaveBeenCalled())
  })

  it('saves the selected bundle with its chosen values', async () => {
    await renderNodeApp()
    fireEvent.change(screen.getByRole('textbox', { name: '套装名称' }), {
      target: { value: 'Daily tools' },
    })
    fireEvent.click(screen.getByRole('button', { name: '保存当前配置' }))
    await waitFor(() =>
      expect(window.envSetup.saveBundle).toHaveBeenCalledWith(
        expect.objectContaining({
          name: 'Daily tools',
          templateIds: ['node-template'],
          values: expect.objectContaining({ 'node.nodeManager': 'nvm' }),
        }),
      ),
    )
    expect(await screen.findByText('套装已保存')).toBeInTheDocument()
  })

  it('shows changed environment health after verification fails and keeps rechecking available', async () => {
    const running: InstallTask = await window.envSetup.startTask('task-1')
    const completed: InstallTask = {
      ...running,
      status: 'succeeded',
      plugins: running.plugins.map((plugin) => ({
        ...plugin,
        status: 'verified_success',
        lastResult: {
          status: 'installed_unverified',
          executionMode: 'real_run',
          version: '22.1.0',
          paths: {},
          envChanges: [],
          downloads: [],
          commands: [],
          logs: [],
          summary: '',
        },
      })),
    }
    vi.mocked(window.envSetup.listTasks).mockResolvedValueOnce([completed])
    vi.mocked(window.envSetup.verifyInstalledTool).mockResolvedValueOnce({
      command: 'node --version',
      output: 'Binary missing',
      success: false,
      task: {
        ...completed,
        updatedAt: '2099-01-01',
        plugins: completed.plugins.map((plugin) => ({
          ...plugin,
          health: { status: 'unhealthy', checkedAt: '', checks: ['Binary missing'] },
        })),
      },
    })
    render(<App />)
    await screen.findByRole('heading', { name: '一套选好，一起开工。' })
    fireEvent.click(screen.getByRole('button', { name: '完成工作台', exact: true }))
    fireEvent.click(await screen.findByRole('button', { name: '重新验证' }))
    expect(
      await screen.findByRole('heading', { name: '环境有变化，检查一下。' }),
    ).toBeInTheDocument()
    expect(screen.getByText('环境异常，请查看验证输出')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '重新验证' })).toBeEnabled()
  })

  it('connects version switching and uninstall confirmation to the selected installation', async () => {
    const installation = {
      taskId: 'task-1',
      pluginId: 'node-env',
      name: 'node',
      version: '22.1.0',
      manager: 'nvm',
      paths: ['/tmp/nvm/versions/node/v22.1.0'],
      params: {},
      health: { status: 'healthy' as const, checkedAt: '', checks: [] },
      active: false,
      canActivate: true,
    }
    vi.mocked(window.envSetup.listInstallations).mockResolvedValue([installation])
    render(<App />)
    await screen.findByRole('heading', { name: '一套选好，一起开工。' })
    fireEvent.click(screen.getByRole('button', { name: '环境管理', exact: true }))
    fireEvent.click(await screen.findByRole('button', { name: '设为默认版本' }))
    expect(screen.getByRole('dialog')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '切换默认版本' }))
    await waitFor(() =>
      expect(window.envSetup.activateInstallation).toHaveBeenCalledWith(installation),
    )
    await screen.findByText('Default version updated')
    fireEvent.click(screen.getByRole('button', { name: '卸载', exact: true }))
    expect(window.envSetup.uninstallInstallation).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: '确认卸载' }))
    await waitFor(() =>
      expect(window.envSetup.uninstallInstallation).toHaveBeenCalledWith({
        taskId: 'task-1',
        pluginId: 'node-env',
        removeData: false,
      }),
    )
  })

  it('pauses a downloading task and exposes an explicit resume action', async () => {
    render(<App />)
    fireEvent.click(await screen.findByRole('button', { name: '检查并开始安装' }))
    await waitFor(() => expect(startTask).toHaveBeenCalled())
    await emitTaskProgress({
      taskId: 'task-1',
      pluginId: 'node-env',
      type: 'download_progress',
      phase: 'download',
      message: 'node.zip',
      download: { fileName: 'node.zip', receivedBytes: 20, totalBytes: 100, bytesPerSecond: 5 },
      timestamp: '',
    })
    fireEvent.click(screen.getByRole('button', { name: '暂停下载' }))
    await waitFor(() => expect(window.envSetup.pauseTask).toHaveBeenCalledWith('task-1'))
    expect(await screen.findByRole('button', { name: '继续下载与安装' })).toBeInTheDocument()
  })

  it('keeps completed progress when an older start response arrives later', async () => {
    const running: InstallTask = await window.envSetup.startTask('task-1')
    let resolveStart!: (task: InstallTask) => void
    startTask.mockClear()
    startTask.mockReturnValueOnce(
      new Promise<InstallTask>((resolve) => {
        resolveStart = resolve
      }),
    )
    render(<App />)
    fireEvent.click(await screen.findByRole('button', { name: '检查并开始安装' }))
    await waitFor(() => expect(startTask).toHaveBeenCalledWith('task-1'))
    const completed: InstallTask = {
      ...running,
      status: 'succeeded',
      finishedAt: running.updatedAt,
      plugins: running.plugins.map((plugin) => ({ ...plugin, status: 'verified_success' })),
    }
    await emitTaskProgress({
      taskId: running.id,
      pluginId: 'task',
      type: 'task_done',
      message: 'Task succeeded',
      timestamp: running.updatedAt,
      taskSnapshot: completed,
    })
    await act(async () => resolveStart(running))
    expect(await screen.findByRole('heading', { name: '开发环境已就绪' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '进入完成工作台' })).toBeEnabled()
  })

  it('clears prior task progress when switching the installation history', async () => {
    const base: InstallTask = await window.envSetup.startTask('task-1')
    const completed: InstallTask = {
      ...base,
      status: 'succeeded',
      finishedAt: base.updatedAt,
      plugins: base.plugins.map((plugin) => ({ ...plugin, status: 'verified_success' })),
    }
    vi.mocked(window.envSetup.listTasks).mockResolvedValueOnce([
      completed,
      { ...completed, id: 'task-2', name: 'Second task' },
    ])
    render(<App />)
    await screen.findByRole('heading', { name: '一套选好，一起开工。' })
    fireEvent.click(screen.getByRole('button', { name: '安装过程', exact: true }))
    await screen.findByRole('combobox', { name: '选择安装任务' })
    await emitTaskProgress({
      taskId: completed.id,
      pluginId: 'node-env',
      type: 'command_done',
      message: 'Only belongs to the first task',
      timestamp: base.updatedAt,
    })
    expect(screen.getByText(/Only belongs to the first task/)).toBeInTheDocument()
    fireEvent.change(screen.getByRole('combobox', { name: '选择安装任务' }), {
      target: { value: 'task-2' },
    })
    expect(screen.queryByText(/Only belongs to the first task/)).not.toBeInTheDocument()
  })

  it('restores a completed task and connects native workbench actions', async () => {
    const running = await window.envSetup.startTask('task-1')
    const completed = {
      ...running,
      status: 'succeeded' as const,
      plugins: running.plugins.map((plugin) => ({
        ...plugin,
        status: 'verified_success' as const,
        lastResult: {
          status: 'installed_unverified' as const,
          executionMode: 'real_run' as const,
          version: '24.13.1',
          paths: { installRootDir: '/tmp/toolchain' },
          envChanges: [],
          downloads: [],
          commands: [],
          logs: [],
          summary: 'installed',
        },
        verifyResult: { status: 'verified_success' as const, checks: ['v24.13.1'] },
      })),
    }
    vi.mocked(window.envSetup.listTasks).mockResolvedValueOnce([completed])
    render(<App />)
    await screen.findByRole('heading', { name: '一套选好，一起开工。' })
    await waitFor(() => expect(window.envSetup.listTasks).toHaveBeenCalled())
    fireEvent.click(screen.getByRole('button', { name: '完成工作台' }))
    expect(await screen.findByRole('heading', { name: '都准备好了，开工吧。' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '复制命令' }))
    await waitFor(() => expect(window.envSetup.copyText).toHaveBeenCalledWith('node --version'))
    fireEvent.click(screen.getByRole('button', { name: '打开 Node.js 安装目录' }))
    await waitFor(() =>
      expect(window.envSetup.openInstalledPath).toHaveBeenCalledWith({
        taskId: 'task-1',
        pluginId: 'node-env',
      }),
    )
    await waitFor(() => expect(screen.getByRole('button', { name: '重新验证' })).toBeEnabled())
    fireEvent.click(screen.getByRole('button', { name: '重新验证' }))
    await waitFor(() =>
      expect(window.envSetup.verifyInstalledTool).toHaveBeenCalledWith({
        taskId: 'task-1',
        pluginId: 'node-env',
      }),
    )
    await waitFor(() =>
      expect(screen.getByRole('button', { name: '打开终端，开始使用' })).toBeEnabled(),
    )
    fireEvent.click(screen.getByRole('button', { name: '打开终端，开始使用' }))
    await waitFor(() => expect(window.envSetup.openTerminal).toHaveBeenCalledWith('task-1'))
  })
  it('renders bundle choices and the selected Java tool set', async () => {
    render(<App />)
    expect(await screen.findByRole('heading', { name: '一套选好，一起开工。' })).toBeInTheDocument()
    expect(document.querySelector('.bundle-presets button[aria-pressed=true]')).toHaveTextContent(
      'Java 开发',
    )
    expect(screen.getByRole('checkbox', { name: '选择 Java' })).toBeChecked()
    expect(screen.getByRole('checkbox', { name: '选择 Maven' })).toBeChecked()
    expect(screen.getByRole('checkbox', { name: '选择 MySQL' })).toBeChecked()
  })

  it('creates a task after precheck', async () => {
    await renderNodeApp()

    await runPassingPrecheck()
    await clickEnabledButton('创建任务')

    expect(await screen.findByText('任务状态')).toBeInTheDocument()
    expect(await screen.findByTestId('task-status-badge')).toBeInTheDocument()
  }, 15000)

  it('renders node version as official lts select and allows directory picking', async () => {
    await renderNodeApp()

    expect(await screen.findByDisplayValue('24.13.1')).toBeInTheDocument()
    fireEvent.click(await screen.findByRole('button', { name: '工具安装根目录 选择文件夹' }))

    expect(pickDirectory).toHaveBeenCalledWith('/tmp/toolchain')
    expect(await screen.findByDisplayValue('/tmp/selected-toolchain')).toBeInTheDocument()
  })

  it('shows detected environments and cleanup action after precheck', async () => {
    runPrecheck.mockResolvedValueOnce({
      level: 'warn',
      items: [],
      detections: [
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
      ],
      createdAt: new Date().toISOString(),
    })

    await renderNodeApp()

    await clickEnabledButton('运行预检')

    expect(await screen.findByText('已发现环境')).toBeInTheDocument()
    expect(await screen.findByText('Node 管理器目录')).toBeInTheDocument()
    expect(await screen.findByRole('button', { name: '一键清理' })).toBeInTheDocument()
  })

  it('renders git version and keeps it visible after switching to homebrew', async () => {
    await renderNodeApp()

    fireEvent.click(await screen.findByRole('button', { name: 'Git 开发环境' }))
    fireEvent.change(screen.getByDisplayValue('直接安装 Git'), {
      target: { value: 'homebrew' },
    })

    expect(await screen.findByDisplayValue('2.49.1')).toBeInTheDocument()
    expect(screen.getByDisplayValue('使用 Homebrew 安装 Git')).toBeInTheDocument()
  })

  it('renders mysql version in package mode and keeps it visible after switching manager', async () => {
    await renderNodeApp()

    fireEvent.click(await screen.findByRole('button', { name: 'MySQL 数据库环境' }))
    expect(await screen.findByDisplayValue('8.4.8')).toBeInTheDocument()
    fireEvent.change(screen.getByDisplayValue('直接安装 MySQL 官方归档'), {
      target: { value: 'mysql' },
    })

    expect(screen.getByDisplayValue('8.4.8')).toBeInTheDocument()
  })

  it('renders redis version in package mode and keeps it visible after switching manager', async () => {
    await renderNodeApp()

    fireEvent.click(await screen.findByRole('button', { name: 'Redis 缓存环境' }))
    expect(await screen.findByDisplayValue('7.4.7')).toBeInTheDocument()
    fireEvent.change(screen.getByDisplayValue('直接安装 Redis 官方发行版'), {
      target: { value: 'redis' },
    })

    expect(screen.getByDisplayValue('7.4.7')).toBeInTheDocument()
  })

  it('renders maven version and keeps it visible after switching to package manager', async () => {
    await renderNodeApp()

    fireEvent.click(await screen.findByRole('button', { name: 'Maven 构建环境' }))
    fireEvent.change(screen.getByDisplayValue('直接安装 Maven'), {
      target: { value: 'package' },
    })

    expect(await screen.findByDisplayValue('3.9.11')).toBeInTheDocument()
    expect(screen.getByDisplayValue('使用平台包管理器安装')).toBeInTheDocument()
  })

  it('switches visible copy to english', async () => {
    await renderNodeApp()

    fireEvent.click(await screen.findByRole('button', { name: 'English' }))

    expect(
      await screen.findByRole('heading', { name: 'Your tools. Ready together.' }),
    ).toBeInTheDocument()
    expect(await screen.findByRole('button', { name: 'Bundle setup' })).toBeInTheDocument()
    expect(await screen.findByRole('button', { name: 'Node.js Environment' })).toBeInTheDocument()
  })

  it('auto dismisses the log export status after 3 seconds', async () => {
    await renderNodeApp()

    const exportButton = await screen.findByRole('button', { name: '导出文本日志' })

    vi.useFakeTimers()
    vi.mocked(window.envSetup.exportLogs).mockResolvedValueOnce({
      filePath: '/tmp/envsetup-log.txt',
      totalEntries: 4,
      infoCount: 3,
      errorCount: 1,
    })

    try {
      await act(async () => {
        fireEvent.click(exportButton)
        await Promise.resolve()
      })

      expect(window.envSetup.exportLogs).toHaveBeenCalledWith('text')
      expect(screen.getByRole('status')).toHaveTextContent('日志已导出')

      await act(async () => {
        await vi.advanceTimersByTimeAsync(3000)
      })

      expect(screen.queryByRole('status')).not.toBeInTheDocument()
    } finally {
      vi.useRealTimers()
    }
  })

  it('switches to the beginner guide and back without losing workspace state', async () => {
    await renderNodeApp()

    await runPassingPrecheck()

    fireEvent.click(await screen.findByRole('button', { name: '新手指南' }))

    expect(
      await screen.findByRole('heading', { name: '给小白用户的常用命令与基础概念' }),
    ).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '导入插件' })).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: '组合安装' }))

    expect(await screen.findByText('当前预检项均已通过。')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '导入插件' })).toBeInTheDocument()
    expect(runPrecheck).toHaveBeenCalledTimes(1)
  })

  it('shows real_run summary after starting a task', async () => {
    await renderNodeApp()

    await runPassingPrecheck()
    await clickEnabledButton('创建任务')
    await screen.findByText('任务状态')

    fireEvent.click(await screen.findByRole('button', { name: '开始执行' }))
    await waitFor(() => {
      expect(startTask).toHaveBeenCalledWith('task-1')
    })
    await screen.findByRole('button', { name: '取消任务' })
    await emitTaskProgress({
      taskId: 'task-1',
      pluginId: 'task',
      type: 'task_done',
      message: 'Task succeeded',
      timestamp: new Date().toISOString(),
      taskSnapshot: {
        id: 'task-1',
        templateId: 'node-template',
        templateVersion: '0.1.0',
        locale: 'zh-CN',
        status: 'succeeded',
        params: {},
        plugins: [
          {
            pluginId: 'node-env',
            version: '0.1.0',
            status: 'verified_success',
            params: {},
            logs: [],
            context: {},
            lastResult: {
              status: 'installed_unverified',
              executionMode: 'real_run',
              version: '20.11.1',
              paths: {
                installRootDir: '/tmp/toolchain',
                npmCacheDir: '/tmp/npm-cache',
                npmGlobalPrefix: '/tmp/npm-global',
              },
              envChanges: [],
              downloads: [],
              commands: [],
              logs: [],
              summary: 'Completed Node.js environment install commands.',
            },
          },
        ],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
    })

    expect(await screen.findByText('Node.js 环境安装命令已执行完成。')).toBeInTheDocument()
    expect(onTaskProgress).toHaveBeenCalled()
  }, 15000)

  it('renders env/download/command details when task has lastResult', async () => {
    startTask.mockResolvedValueOnce({
      id: 'task-1',
      templateId: 'node-template',
      templateVersion: '0.1.0',
      locale: 'zh-CN',
      status: 'running',
      params: {},
      plugins: [
        {
          pluginId: 'node-env',
          version: '0.1.0',
          status: 'running',
          params: {},
          logs: [],
          context: {},
        },
      ],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    })

    await renderNodeApp()

    await runPassingPrecheck()
    await clickEnabledButton('创建任务')
    await screen.findByText('任务状态')
    fireEvent.click(await screen.findByRole('button', { name: '开始执行' }))
    await waitFor(() => {
      expect(startTask).toHaveBeenCalledWith('task-1')
    })
    await screen.findByRole('button', { name: '取消任务' })
    await emitTaskProgress({
      taskId: 'task-1',
      pluginId: 'task',
      type: 'task_done',
      message: 'Task succeeded',
      timestamp: new Date().toISOString(),
      taskSnapshot: {
        id: 'task-1',
        templateId: 'node-template',
        templateVersion: '0.1.0',
        locale: 'zh-CN',
        status: 'succeeded',
        params: {},
        plugins: [
          {
            pluginId: 'node-env',
            version: '0.1.0',
            status: 'verified_success',
            params: {},
            logs: [],
            context: {},
            lastResult: {
              status: 'installed_unverified',
              executionMode: 'real_run',
              version: '20.11.1',
              paths: {
                installRootDir: '/tmp/toolchain',
                npmCacheDir: '/tmp/npm-cache',
                npmGlobalPrefix: '/tmp/npm-global',
              },
              envChanges: [
                {
                  kind: 'env',
                  key: 'npm_config_cache',
                  value: '/tmp/npm-cache',
                  scope: 'user',
                  description: 'Set npm cache directory.',
                },
              ],
              downloads: [
                {
                  kind: 'archive',
                  tool: 'node',
                  url: 'https://nodejs.org/dist/v20.11.1/node-v20.11.1-darwin-arm64.tar.gz',
                  official: true,
                },
              ],
              commands: ['echo install'],
              logs: [],
              summary: 'Completed Node.js environment install commands.',
            },
          },
        ],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
    })

    expect(await screen.findByText('下载项（1）')).toBeInTheDocument()
    expect(await screen.findByText('命令计划（1）')).toBeInTheDocument()
    expect(await screen.findByText('环境变更（1）')).toBeInTheDocument()
  })

  it('reruns precheck after cleanup', async () => {
    runPrecheck
      .mockResolvedValueOnce({
        level: 'warn',
        items: [],
        detections: [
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
          {
            id: 'python:virtual_env:CONDA_PREFIX:/tmp/miniconda',
            tool: 'python',
            kind: 'virtual_env',
            path: '/tmp/miniconda',
            source: 'CONDA_PREFIX',
            cleanupSupported: true,
            cleanupPath: '/tmp/miniconda',
            cleanupEnvKey: 'CONDA_PREFIX',
          },
          {
            id: 'java:runtime_executable:PATH:/usr/bin/java',
            tool: 'java',
            kind: 'runtime_executable',
            path: '/usr/bin/java',
            source: 'PATH',
            cleanupSupported: false,
          },
        ],
        createdAt: new Date().toISOString(),
      })
      .mockResolvedValueOnce({
        level: 'pass',
        items: [],
        detections: [],
        createdAt: new Date().toISOString(),
      })

    await renderNodeApp()

    await clickEnabledButton('运行预检')
    fireEvent.click(await screen.findByRole('button', { name: '一键清理' }))

    await waitFor(() => {
      expect(cleanupEnvironments).toHaveBeenCalledWith([
        expect.objectContaining({
          id: 'node:manager_root:NVM_DIR:/tmp/.nvm',
          cleanupPath: '/tmp/.nvm',
        }),
        expect.objectContaining({
          id: 'python:virtual_env:CONDA_PREFIX:/tmp/miniconda',
          cleanupPath: '/tmp/miniconda',
        }),
      ])
      expect(runPrecheck).toHaveBeenCalledTimes(2)
    })
    expect(await screen.findByText('当前预检项均已通过。')).toBeInTheDocument()
  })

  it('shows the cleanup plan without a rollback entry in dry-run mode', async () => {
    runPrecheck.mockResolvedValueOnce({
      level: 'warn',
      items: [],
      detections: [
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
      ],
      createdAt: new Date().toISOString(),
    })
    cleanupEnvironments.mockResolvedValueOnce({
      executionMode: 'dry_run',
      results: [
        {
          detectionId: 'node:manager_root:NVM_DIR:/tmp/.nvm',
          removedPath: undefined,
          message: 'Dry-run cleanup plan prepared',
          executionMode: 'dry_run',
          plannedRemovePaths: ['/tmp/.nvm'],
          plannedEnvKeys: ['NVM_DIR'],
          plannedCommands: [],
        },
      ],
      errors: [],
      message: 'Dry-run cleanup plan prepared for 1 environment(s)',
    })

    await renderNodeApp()

    await clickEnabledButton('运行预检')
    fireEvent.click(await screen.findByRole('button', { name: '一键清理' }))

    expect(
      await screen.findByText(
        '当前为演练模式，未删除任何内容；设置 ENVSETUP_REAL_RUN=1 后才会真正清理。 计划删除: /tmp/.nvm',
      ),
    ).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '一键回滚清理' })).not.toBeInTheDocument()
    // 演练没有改变环境，不需要重新预检。
    expect(runPrecheck).toHaveBeenCalledTimes(1)
  })

  it('shows cleanup rollback entry and executes rollback from cleanup snapshot', async () => {
    runPrecheck
      .mockResolvedValueOnce({
        level: 'warn',
        items: [],
        detections: [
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
        ],
        createdAt: new Date().toISOString(),
      })
      .mockResolvedValueOnce({
        level: 'pass',
        items: [],
        detections: [],
        createdAt: new Date().toISOString(),
      })
      .mockResolvedValueOnce({
        level: 'warn',
        items: [],
        detections: [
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
        ],
        createdAt: new Date().toISOString(),
      })

    await renderNodeApp()

    await clickEnabledButton('运行预检')
    fireEvent.click(await screen.findByRole('button', { name: '一键清理' }))

    expect(await screen.findByRole('button', { name: '一键回滚清理' })).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: '一键回滚清理' }))

    await waitFor(() => {
      expect(executeRollback).toHaveBeenCalledWith({ snapshotId: 'snapshot-cleanup-1' })
      expect(runPrecheck).toHaveBeenCalledTimes(3)
    })
  })

  it('retries failed plugin and rebinds progress listener', async () => {
    await renderNodeApp()

    await runPassingPrecheck()
    await clickEnabledButton('创建任务')
    await screen.findByText('任务状态')
    fireEvent.click(await screen.findByRole('button', { name: '重试插件' }))

    expect(retryPlugin).toHaveBeenCalledWith('task-1', 'node-env')
    expect(onTaskProgress).toHaveBeenCalled()
  })

  it('cancels running task from task panel', async () => {
    const createTask = vi.fn().mockResolvedValueOnce({
      id: 'task-1',
      templateId: 'node-template',
      templateVersion: '0.1.0',
      locale: 'zh-CN',
      status: 'running',
      params: {},
      plugins: [],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    })

    Object.defineProperty(window, 'envSetup', {
      configurable: true,
      writable: true,
      value: {
        ...window.envSetup,
        createTask,
      },
    })

    await renderNodeApp()

    await runPassingPrecheck()
    await clickEnabledButton('创建任务')
    await screen.findByTestId('task-status-badge')
    fireEvent.click(await screen.findByRole('button', { name: '取消任务' }))

    expect(cancelTask).toHaveBeenCalledWith('task-1')
    expect(await screen.findByTestId('task-status-badge')).toBeInTheDocument()
  })

  it('previews and applies env changes from task result', async () => {
    await renderNodeApp()

    await runPassingPrecheck()
    await clickEnabledButton('创建任务')
    await screen.findByText('任务状态')
    fireEvent.click(await screen.findByRole('button', { name: '应用环境变更' }))

    await waitFor(() => {
      expect(previewEnvChanges).toHaveBeenCalledWith([
        expect.objectContaining({ key: 'npm_config_cache', value: '/tmp/npm-cache' }),
      ])
      expect(applyEnvChanges).toHaveBeenCalledWith({
        changes: [expect.objectContaining({ key: 'npm_config_cache', value: '/tmp/npm-cache' })],
        blockId: 'node-env',
      })
    })
    expect(await screen.findByText('环境变更已应用。 (0/1)')).toBeInTheDocument()
  })

  it('shows the planned profile targets when env changes only run as a dry run', async () => {
    applyEnvChanges.mockResolvedValueOnce({
      executionMode: 'dry_run',
      applied: [],
      skipped: [],
      planned: [],
      plannedTargets: ['/Users/demo/.zshrc', '/Users/demo/.bash_profile'],
    })
    await renderNodeApp()

    await runPassingPrecheck()
    await clickEnabledButton('创建任务')
    await screen.findByText('任务状态')
    fireEvent.click(await screen.findByRole('button', { name: '应用环境变更' }))

    expect(
      await screen.findByText(
        '当前为演练模式，未修改任何配置；设置 ENVSETUP_REAL_RUN=1 后才会真正写入。 计划写入: /Users/demo/.zshrc, /Users/demo/.bash_profile',
      ),
    ).toBeInTheDocument()
    expect(screen.queryByText(/环境变更已应用/)).not.toBeInTheDocument()
  })

  it('imports plugin from selected zip and refreshes templates', async () => {
    await renderNodeApp()

    fireEvent.click(await screen.findByRole('button', { name: '导入插件' }))

    await waitFor(() => {
      expect(pickPluginImportPath).toHaveBeenCalledTimes(1)
      expect(importPluginFromPath).toHaveBeenCalledWith('/tmp/acme-plugin.zip')
    })
    expect(await screen.findByText('插件导入成功')).toBeInTheDocument()
  })

  it('creates manual snapshot and opens rollback dialog from snapshot list', async () => {
    await renderNodeApp()

    await runPassingPrecheck()
    await clickEnabledButton('创建任务')
    await screen.findByTestId('task-status-badge')

    await clickEnabledButton('创建快照')
    await waitFor(() => {
      expect(createSnapshot).toHaveBeenCalledWith({
        taskId: 'task-1',
        label: 'node-template-manual',
      })
    })

    fireEvent.click(screen.getByRole('button', { name: '快照与回滚' }))
    fireEvent.click(await screen.findByRole('button', { name: '回滚到此快照' }))

    expect(await screen.findByRole('heading', { name: '执行回滚' })).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: '执行回滚' }))

    await waitFor(() => {
      expect(executeRollback).toHaveBeenCalledWith({
        snapshotId: 'snapshot-1',
      })
    })
  })

  it('invalidates a passing precheck when the template or a field value changes', async () => {
    await renderNodeApp()

    await runPassingPrecheck()
    expect(screen.getByTestId('create-task-button')).toBeEnabled()

    fireEvent.change(screen.getByRole('combobox', { name: /^Node 版本/ }), {
      target: { value: '22.22.1' },
    })
    await waitFor(() => {
      expect(screen.queryByText('当前预检项均已通过。')).not.toBeInTheDocument()
    })
    expect(screen.getByTestId('create-task-button')).toBeDisabled()

    await clickEnabledButton('运行预检')
    await screen.findByText('当前预检项均已通过。')
    fireEvent.click(await screen.findByRole('button', { name: /^Java 开发环境/ }))

    expect(screen.queryByText('当前预检项均已通过。')).not.toBeInTheDocument()
    expect(runPrecheck).toHaveBeenCalledTimes(2)
    // 未提供专用文案的字段回退显示 key 本身。
    expect(await screen.findByRole('combobox', { name: /^java\.javaVersion/ })).toHaveValue(
      '21.0.6',
    )
  })

  it('ignores task progress events that belong to another task', async () => {
    await renderNodeApp()

    await runPassingPrecheck()
    await clickEnabledButton('创建任务')
    await screen.findByTestId('task-status-badge')

    await emitTaskProgress({
      taskId: 'other-task',
      pluginId: 'node-env',
      type: 'command_start',
      message: 'unrelated',
      timestamp: new Date().toISOString(),
    })

    expect(screen.queryByText('unrelated')).not.toBeInTheDocument()
    expect(screen.getByTestId('task-status-badge')).toBeInTheDocument()
  })

  it('shows bootstrap failures instead of an empty workspace', async () => {
    const loadBootstrap = vi.fn().mockRejectedValue(new Error('templates directory missing'))
    Object.defineProperty(window, 'envSetup', {
      configurable: true,
      writable: true,
      value: { ...window.envSetup, loadBootstrap },
    })

    render(<App />)

    expect(await screen.findByRole('alert')).toHaveTextContent('templates directory missing')
    expect(screen.getByTestId('create-task-button')).toBeDisabled()
  })

  it('shows an empty-template bootstrap as an actionable error', async () => {
    Object.defineProperty(window, 'envSetup', {
      configurable: true,
      writable: true,
      value: {
        ...window.envSetup,
        loadBootstrap: vi.fn().mockResolvedValue({
          templates: [],
          nodeLtsVersions: [],
          javaLtsVersions: [],
          pythonVersions: [],
          gitVersions: [],
          mysqlVersions: [],
          redisVersions: [],
          mavenVersions: [],
          loadedAt: new Date().toISOString(),
        }),
      },
    })

    render(<App />)

    expect(await screen.findByRole('alert')).toHaveTextContent('No templates found')
  })

  it('surfaces precheck failures and keeps task creation disabled', async () => {
    runPrecheck.mockRejectedValueOnce(new Error('port 3306 is already in use'))
    await renderNodeApp()

    await clickEnabledButton('运行预检')

    expect(await screen.findByRole('alert')).toHaveTextContent('port 3306 is already in use')
    expect(screen.getByTestId('create-task-button')).toBeDisabled()
    await waitFor(() => expect(screen.getByRole('button', { name: '运行预检' })).toBeEnabled())
  })

  it('surfaces plugin import failures without clearing the selected template', async () => {
    importPluginFromPath.mockRejectedValueOnce(new Error('incompatible plugin version'))
    await renderNodeApp()
    await screen.findByText('Node.js 开发环境')

    fireEvent.click(await screen.findByRole('button', { name: '导入插件' }))

    expect(await screen.findByRole('alert')).toHaveTextContent('incompatible plugin version')
    expect(screen.getByText('Node.js 开发环境')).toBeInTheDocument()
    expect(screen.queryByText('插件导入成功')).not.toBeInTheDocument()
  })

  it('does nothing when the plugin import picker is canceled', async () => {
    pickPluginImportPath.mockResolvedValueOnce(undefined)
    await renderNodeApp()
    await screen.findByText('Node.js 开发环境')

    fireEvent.click(await screen.findByRole('button', { name: '导入插件' }))

    await waitFor(() => expect(pickPluginImportPath).toHaveBeenCalled())
    expect(importPluginFromPath).not.toHaveBeenCalled()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('closes the rollback dialog without executing a rollback', async () => {
    await renderNodeApp()
    await runPassingPrecheck()
    await clickEnabledButton('创建任务')
    await screen.findByTestId('task-status-badge')

    fireEvent.click(screen.getByRole('button', { name: '快照与回滚' }))
    fireEvent.click(await screen.findByRole('button', { name: '回滚到此快照' }))
    expect(await screen.findByRole('heading', { name: '执行回滚' })).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: '关闭' }))

    await waitFor(() => {
      expect(screen.queryByRole('heading', { name: '执行回滚' })).not.toBeInTheDocument()
    })
    expect(executeRollback).not.toHaveBeenCalled()
  })

  it('persists the locale, updates document lang, and re-renders in English', async () => {
    await renderNodeApp()
    await screen.findByText('Node.js 开发环境')

    fireEvent.click(await screen.findByRole('button', { name: 'English' }))

    expect(
      await screen.findByRole('heading', { name: 'Your tools. Ready together.' }),
    ).toBeInTheDocument()
    expect(document.documentElement.lang).toBe('en')
    expect(window.localStorage.getItem('envsetup.locale')).toBe('en')

    fireEvent.click(screen.getByRole('button', { name: '简体中文' }))

    expect(await screen.findByRole('heading', { name: '一套选好，一起开工。' })).toBeInTheDocument()
    expect(window.localStorage.getItem('envsetup.locale')).toBe('zh-CN')
  })
})
