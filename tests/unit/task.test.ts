/**
 * task 模块的单元测试。
 */

import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  applyPluginResult,
  cancelTask,
  createTask,
  executeTask,
  loadTask,
  prepareTaskPluginRetry,
  persistTask,
  shouldRerunPlugin,
} from '../../src/main/core/task'
import type {
  InstallTask,
  PluginInstallResult,
  PluginVerifyResult,
  TaskProgressEvent,
} from '../../src/main/core/contracts'
import { checkpointInstall } from '../../src/main/core/installCheckpoint'

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

function makeInstallResult(overrides: Partial<PluginInstallResult> = {}): PluginInstallResult {
  return {
    status: 'installed_unverified',
    executionMode: 'dry_run',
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
    summary: '',
    ...overrides,
  }
}

function makeVerifyResult(overrides: Partial<PluginVerifyResult> = {}): PluginVerifyResult {
  return { status: 'verified_success', checks: [], ...overrides }
}

function makeTask(pluginIds: string[] = ['node-env']): InstallTask {
  return createTask({
    templateId: 'node-template',
    templateVersion: '0.1.0',
    locale: 'zh-CN',
    params: {},
    plugins: pluginIds.map((id) => ({ pluginId: id, version: '0.1.0', params: {} })),
  })
}

describe('task', () => {
  it('creates task with draft status and plugin snapshots', () => {
    const task = createTask({
      templateId: 'node-template',
      templateVersion: '0.1.0',
      locale: 'zh-CN',
      params: {},
      plugins: [{ pluginId: 'node-env', version: '0.1.0', params: { nodeVersion: '20.11.1' } }],
    })

    expect(task.status).toBe('draft')
    expect(task.plugins[0].status).toBe('not_started')
  })

  it('marks plugin for rerun when parameters changed', () => {
    expect(
      shouldRerunPlugin({
        previous: { params: { a: 1 }, version: '1', context: {} },
        next: { params: { a: 2 }, version: '1', context: {} },
      }),
    ).toBe(true)
  })

  it('aggregates successful plugin verification into succeeded task', () => {
    const task = createTask({
      templateId: 'node-template',
      templateVersion: '0.1.0',
      locale: 'zh-CN',
      params: {},
      plugins: [{ pluginId: 'node-env', version: '0.1.0', params: { nodeVersion: '20.11.1' } }],
    })

    const nextTask = applyPluginResult(
      task,
      'node-env',
      {
        status: 'installed_unverified',
        executionMode: 'dry_run',
        version: '20.11.1',
        paths: {
          installRootDir: '/tmp/toolchain',
          npmCacheDir: '/tmp/npm-cache',
          npmGlobalPrefix: '/tmp/npm-global',
        },
        envChanges: [],
        downloads: [
          {
            kind: 'archive',
            tool: 'node',
            url: 'https://nodejs.org/dist/v20.11.1/node-v20.11.1-darwin-arm64.tar.gz',
            official: true,
            checksumUrl: 'https://nodejs.org/dist/v20.11.1/SHASUMS256.txt',
            checksumAlgorithm: 'sha256',
          },
        ],
        commands: ['echo plan'],
        logs: ['token=secret-123'],
        summary: 'Dry-run plan prepared.',
      },
      {
        status: 'verified_success',
        checks: ['node version planned'],
      },
    )

    expect(nextTask.plugins[0].status).toBe('verified_success')
    expect(nextTask.status).toBe('succeeded')
  })

  it('derives partially_succeeded when some plugins succeed and others fail', () => {
    let task = makeTask(['plugin-a', 'plugin-b'])
    task = applyPluginResult(task, 'plugin-a', makeInstallResult(), makeVerifyResult())
    task = applyPluginResult(
      task,
      'plugin-b',
      makeInstallResult({ status: 'failed', error: 'oops' }),
      makeVerifyResult({ status: 'verify_failed', error: 'oops' }),
    )

    expect(task.plugins[0].status).toBe('verified_success')
    expect(task.plugins[1].status).toBe('failed')
    expect(task.status).toBe('partially_succeeded')
  })

  it('derives failed when all plugins fail', () => {
    let task = makeTask(['plugin-a', 'plugin-b'])
    task = applyPluginResult(
      task,
      'plugin-a',
      makeInstallResult({ status: 'failed', error: 'err-a' }),
      makeVerifyResult({ status: 'verify_failed', error: 'err-a' }),
    )
    task = applyPluginResult(
      task,
      'plugin-b',
      makeInstallResult({ status: 'failed', error: 'err-b' }),
      makeVerifyResult({ status: 'verify_failed', error: 'err-b' }),
    )

    expect(task.status).toBe('failed')
  })

  it('assigns VERIFY_FAILED errorCode when verify step fails', () => {
    const task = makeTask()
    const updated = applyPluginResult(
      task,
      'node-env',
      makeInstallResult(),
      makeVerifyResult({ status: 'verify_failed', error: 'binary not found' }),
    )

    expect(updated.plugins[0].errorCode).toBe('VERIFY_FAILED')
    expect(updated.plugins[0].error).toBe('binary not found')
  })

  it('assigns PLUGIN_EXECUTION_FAILED errorCode when install fails but verify does not error', () => {
    const task = makeTask()
    const updated = applyPluginResult(
      task,
      'node-env',
      makeInstallResult({ status: 'failed', error: 'install error' }),
      makeVerifyResult({ status: 'verify_failed' }),
    )

    expect(updated.plugins[0].errorCode).toBe('PLUGIN_EXECUTION_FAILED')
  })

  it('does not rerun plugin when nothing changed', () => {
    expect(
      shouldRerunPlugin({
        previous: { params: { a: 1 }, version: '1', context: {} },
        next: { params: { a: 1 }, version: '1', context: {} },
      }),
    ).toBe(false)
  })

  it('reruns plugin when version changes', () => {
    expect(
      shouldRerunPlugin({
        previous: { params: {}, version: '1.0.0', context: {} },
        next: { params: {}, version: '2.0.0', context: {} },
      }),
    ).toBe(true)
  })

  it('reruns plugin when context changes', () => {
    expect(
      shouldRerunPlugin({
        previous: { params: {}, version: '1', context: { platform: 'darwin' } },
        next: { params: {}, version: '1', context: { platform: 'win32' } },
      }),
    ).toBe(true)
  })

  it('throws when applying result for an unknown plugin id', () => {
    const task = makeTask()
    expect(() =>
      applyPluginResult(task, 'nonexistent', makeInstallResult(), makeVerifyResult()),
    ).toThrow('Unknown plugin snapshot: nonexistent')
  })

  it('sanitises secrets from plugin logs', () => {
    const task = makeTask()
    const updated = applyPluginResult(
      task,
      'node-env',
      makeInstallResult({ logs: ['token=supersecret', 'password=abc123'] }),
      makeVerifyResult({ checks: ['ok'] }),
    )

    const allLogs = updated.plugins[0].logs.join('\n')
    expect(allLogs).not.toContain('supersecret')
    expect(allLogs).not.toContain('abc123')
  })
})

// ---------------------------------------------------------------------------
// cancelTask
// ---------------------------------------------------------------------------

describe('cancelTask', () => {
  let tasksDir: string

  beforeEach(async () => {
    tasksDir = await mkdtemp(join(tmpdir(), 'envsetup-cancel-'))
  })

  afterEach(async () => {
    await rm(tasksDir, { recursive: true, force: true })
  })

  it('marks not_started plugins as failed with USER_CANCELLED when cancelling', async () => {
    const task = makeTask(['plugin-a', 'plugin-b'])
    const cancelled = await cancelTask({ task, tasksDir })

    for (const plugin of cancelled.plugins) {
      expect(plugin.status).toBe('failed')
      expect(plugin.errorCode).toBe('USER_CANCELLED')
    }
  })

  it('is idempotent: cancelling an already-cancelled task returns it unchanged', async () => {
    // Build a task that is already in cancelled state by manually constructing it
    const base = makeTask()
    // Force status to cancelled via a direct object spread (bypasses finalizeTaskStatus)
    const cancelledTask: typeof base = { ...base, status: 'cancelled' }
    const second = await cancelTask({ task: cancelledTask, tasksDir })

    expect(second.status).toBe('cancelled')
    // Returned object is the same reference when already cancelled
    expect(second).toBe(cancelledTask)
  })

  it('does not cancel an already-succeeded task', async () => {
    let task = makeTask()
    task = applyPluginResult(task, 'node-env', makeInstallResult(), makeVerifyResult())
    expect(task.status).toBe('succeeded')

    const result = await cancelTask({ task, tasksDir })
    expect(result.status).toBe('succeeded')
  })
})

// ---------------------------------------------------------------------------
// persistTask / loadTask round-trip
// ---------------------------------------------------------------------------

describe('persistTask / loadTask', () => {
  let tasksDir: string

  beforeEach(async () => {
    tasksDir = await mkdtemp(join(tmpdir(), 'envsetup-persist-'))
  })

  afterEach(async () => {
    await rm(tasksDir, { recursive: true, force: true })
  })

  it('round-trips a task to disk', async () => {
    const task = makeTask()
    await persistTask(task, tasksDir)
    const loaded = await loadTask(task.id, tasksDir)

    expect(loaded.id).toBe(task.id)
    expect(loaded.status).toBe('draft')
    expect(loaded.plugins).toHaveLength(1)
  })

  it('defaults missing locale to zh-CN on load', async () => {
    const task = makeTask()
    // write a task without the locale field to simulate old data
    const { writeFile } = await import('node:fs/promises')
    const { join: pathJoin } = await import('node:path')
    const { mkdir } = await import('node:fs/promises')
    await mkdir(tasksDir, { recursive: true })
    const taskWithoutLocale = { ...task, locale: undefined }
    await writeFile(
      pathJoin(tasksDir, `${task.id}.json`),
      JSON.stringify(taskWithoutLocale),
      'utf8',
    )

    const loaded = await loadTask(task.id, tasksDir)
    expect(loaded.locale).toBe('zh-CN')
  })
})

// ---------------------------------------------------------------------------
// executeTask
// ---------------------------------------------------------------------------

describe('executeTask', () => {
  let tasksDir: string

  beforeEach(async () => {
    tasksDir = await mkdtemp(join(tmpdir(), 'envsetup-exec-'))
  })

  afterEach(async () => {
    await rm(tasksDir, { recursive: true, force: true })
  })

  it('persists ownership before a partial install fails and retains it for retry', async () => {
    const task = makeTask(['plugin-a'])
    const result = await executeTask({
      task,
      tasksDir,
      platform: 'darwin',
      dryRun: false,
      registry: {
        'plugin-a': {
          install: async (input) => {
            await checkpointInstall(input, {
              rollbackCommands: ['uninstall-owned-package'],
              context: { packageBaselineRecorded: true, packageExistedBefore: false },
            })
            const stored = await loadTask(task.id, tasksDir)
            expect(stored.plugins[0].lastResult?.rollbackCommands).toEqual([
              'uninstall-owned-package',
            ])
            throw new Error('installation interrupted after writing files')
          },
          verify: vi.fn(),
        },
      },
    })
    expect(result.status).toBe('failed')
    expect(result.plugins[0].lastResult?.context?.packageExistedBefore).toBe(false)
    const retried = await prepareTaskPluginRetry({ task: result, pluginId: 'plugin-a', tasksDir })
    expect(retried.plugins[0].lastResult?.rollbackCommands).toEqual(['uninstall-owned-package'])
  })

  it('retains rollback commands when verification throws', async () => {
    const installResult = makeInstallResult({ rollbackCommands: ['uninstall-owned-tool'] })
    const result = await executeTask({
      task: makeTask(['plugin-a']),
      tasksDir,
      platform: 'darwin',
      dryRun: true,
      registry: {
        'plugin-a': {
          install: vi.fn().mockResolvedValue(installResult),
          verify: vi.fn().mockRejectedValue(new Error('connection failed')),
        },
      },
    })
    expect(result.status).toBe('failed')
    expect(result.plugins[0].lastResult?.rollbackCommands).toEqual(['uninstall-owned-tool'])
  })

  it('waits for environment persistence before reporting success', async () => {
    const applyEnvironment = vi.fn().mockRejectedValue(new Error('profile is read-only'))
    const result = await executeTask({
      task: makeTask(['plugin-a']),
      tasksDir,
      platform: 'darwin',
      dryRun: true,
      applyEnvironment,
      registry: {
        'plugin-a': {
          install: vi.fn().mockResolvedValue(makeInstallResult()),
          verify: vi.fn().mockResolvedValue(makeVerifyResult()),
        },
      },
    })
    expect(applyEnvironment).toHaveBeenCalledOnce()
    expect(result.status).toBe('failed')
    expect(result.plugins[0].error).toBe('profile is read-only')
  })

  it('marks plugin failed when no implementation is registered', async () => {
    const task = makeTask(['missing-plugin'])
    const result = await executeTask({
      task,
      registry: {},
      platform: 'darwin',
      tasksDir,
      dryRun: true,
    })

    expect(result.plugins[0].status).toBe('failed')
    expect(result.plugins[0].errorCode).toBe('PLUGIN_DEPENDENCY_MISSING')
    expect(result.status).toBe('failed')
  })

  it('publishes succeeded only after plugin verification and task finalization', async () => {
    const task = makeTask(['test-plugin'])
    const events: TaskProgressEvent[] = []
    const registry = {
      'test-plugin': {
        install: vi.fn().mockResolvedValue(makeInstallResult()),
        verify: vi.fn().mockResolvedValue(makeVerifyResult()),
      },
    }

    const result = await executeTask({
      task,
      registry,
      platform: 'darwin',
      tasksDir,
      dryRun: true,
      onProgress: (event) => events.push(event),
    })

    expect(result.status).toBe('succeeded')
    const pluginDone = events.find((event) => event.type === 'plugin_done')?.taskSnapshot
    expect(pluginDone).toMatchObject({
      status: 'running',
      plugins: [expect.objectContaining({ status: 'verified_success' })],
    })
    expect(pluginDone?.finishedAt).toBeUndefined()
    expect(events.at(-1)).toMatchObject({
      type: 'task_done',
      taskSnapshot: { status: 'succeeded', finishedAt: expect.any(String) },
    })
    expect(registry['test-plugin'].install).toHaveBeenCalledOnce()
    expect(registry['test-plugin'].verify).toHaveBeenCalledOnce()
  })

  it('marks plugin failed when install throws', async () => {
    const task = makeTask(['err-plugin'])
    const events: TaskProgressEvent[] = []
    const registry = {
      'err-plugin': {
        install: vi.fn().mockRejectedValue(new Error('network timeout')),
        verify: vi.fn(),
      },
    }

    const result = await executeTask({
      task,
      registry,
      platform: 'darwin',
      tasksDir,
      dryRun: true,
      onProgress: (event) => events.push(event),
    })

    expect(result.plugins[0].status).toBe('failed')
    expect(result.plugins[0].error).toBe('network timeout')
    expect(result.status).toBe('failed')
    expect(events.find((event) => event.type === 'command_error')?.taskSnapshot).toMatchObject({
      status: 'running',
      plugins: [expect.objectContaining({ status: 'failed' })],
    })
  })

  it('uses structured error code when install throws coded error', async () => {
    const task = makeTask(['err-plugin'])
    const codedError = Object.assign(new Error('download failed'), { code: 'DOWNLOAD_FAILED' })
    const registry = {
      'err-plugin': {
        install: vi.fn().mockRejectedValue(codedError),
        verify: vi.fn(),
      },
    }

    const result = await executeTask({
      task,
      registry,
      platform: 'darwin',
      tasksDir,
      dryRun: true,
    })

    expect(result.plugins[0].status).toBe('failed')
    expect(result.plugins[0].errorCode).toBe('DOWNLOAD_FAILED')
    expect(result.plugins[0].error).toBe('download failed')
  })

  it('skips already-verified plugins when no pluginFilter is set', async () => {
    let task = makeTask(['plugin-a'])
    task = applyPluginResult(task, 'plugin-a', makeInstallResult(), makeVerifyResult())
    expect(task.plugins[0].status).toBe('verified_success')

    const mockInstall = vi.fn().mockResolvedValue(makeInstallResult())
    const registry = {
      'plugin-a': { install: mockInstall, verify: vi.fn().mockResolvedValue(makeVerifyResult()) },
    }

    await executeTask({ task, registry, platform: 'darwin', tasksDir, dryRun: true })
    expect(mockInstall).not.toHaveBeenCalled()
  })

  it('prefers version-qualified plugin lifecycle when available', async () => {
    const task = createTask({
      templateId: 'imported-template',
      templateVersion: '1.0.0',
      locale: 'zh-CN',
      params: {},
      plugins: [{ pluginId: 'acme-env', version: '2.0.0', params: {} }],
    })
    const defaultInstall = vi.fn().mockResolvedValue(makeInstallResult({ version: 'default' }))
    const versionedInstall = vi.fn().mockResolvedValue(makeInstallResult({ version: '2.0.0' }))

    const result = await executeTask({
      task,
      registry: {
        'acme-env': {
          install: defaultInstall,
          verify: vi.fn().mockResolvedValue(makeVerifyResult()),
        },
        'acme-env@2.0.0': {
          install: versionedInstall,
          verify: vi.fn().mockResolvedValue(makeVerifyResult()),
        },
      },
      platform: 'darwin',
      tasksDir,
      dryRun: true,
    })

    expect(versionedInstall).toHaveBeenCalledOnce()
    expect(defaultInstall).not.toHaveBeenCalled()
    expect(result.plugins[0].lastResult?.version).toBe('2.0.0')
  })

  it('reports a MySQL initialization abort as an installation failure', async () => {
    const task = makeTask(['mysql-env'])
    const error = '[ERROR] Failed to access directory for --secure-file-priv. Aborting'
    const result = await executeTask({
      task,
      registry: {
        'mysql-env': {
          install: vi.fn().mockRejectedValue(new Error(error)),
          verify: vi.fn(),
        },
      },
      platform: 'linux',
      tasksDir,
      dryRun: true,
    })

    expect(result.status).toBe('failed')
    expect(result.plugins[0]).toMatchObject({ errorCode: 'PLUGIN_EXECUTION_FAILED', error })
  })

  it('cancels execution when abort signal is triggered during install', async () => {
    const task = makeTask(['cancel-plugin'])
    const controller = new AbortController()
    const registry = {
      'cancel-plugin': {
        install: vi.fn().mockImplementation(async () => {
          controller.abort()
          throw Object.assign(new Error('aborted'), { name: 'AbortError' })
        }),
        verify: vi.fn(),
      },
    }
    const events: TaskProgressEvent[] = []

    const result = await executeTask({
      task,
      registry,
      platform: 'darwin',
      tasksDir,
      dryRun: true,
      abortSignal: controller.signal,
      onProgress: (event) => events.push(event),
    })

    expect(result.status).toBe('cancelled')
    expect(result.plugins[0].errorCode).toBe('USER_CANCELLED')
    const commandError = events.find((event) => event.type === 'command_error')
    expect(commandError?.message).toBe('Task cancelled by user')
    expect(commandError?.taskSnapshot).toBeUndefined()
    expect(events.at(-1)).toMatchObject({
      type: 'task_done',
      taskSnapshot: { status: 'cancelled' },
    })
  })
})

describe('prepareTaskPluginRetry', () => {
  let tasksDir: string

  beforeEach(async () => {
    tasksDir = await mkdtemp(join(tmpdir(), 'envsetup-retry-'))
  })

  afterEach(async () => {
    await rm(tasksDir, { recursive: true, force: true })
  })

  it('clears stale rollback suggestions and result state before retry', async () => {
    const task = {
      ...makeTask(),
      status: 'failed' as const,
      resultLevel: 'failure' as const,
      rollbackSuggestions: [
        {
          snapshotId: 'snapshot-1',
          createdAt: new Date().toISOString(),
          reason: 'latest',
          confidence: 'high' as const,
        },
      ],
      plugins: [
        {
          ...makeTask().plugins[0],
          status: 'failed' as const,
          error: 'failed',
          errorCode: 'PLUGIN_EXECUTION_FAILED' as const,
          logs: ['failed'],
        },
      ],
    }

    const resetTask = await prepareTaskPluginRetry({
      task,
      pluginId: 'node-env',
      tasksDir,
    })

    expect(resetTask.status).toBe('ready')
    expect(resetTask.resultLevel).toBeUndefined()
    expect(resetTask.rollbackSuggestions).toBeUndefined()
    expect(resetTask.plugins[0].status).toBe('needs_rerun')
    expect(resetTask.plugins[0].logs).toEqual([])
  })
})
