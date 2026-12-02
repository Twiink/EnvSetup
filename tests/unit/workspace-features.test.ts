import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type {
  InstallTask,
  PluginInstallResult,
  ResolvedTemplate,
} from '../../src/main/core/contracts'
import { createTask, executeTask, loadTask } from '../../src/main/core/task'
import {
  saveBundle,
  listSavedBundles,
  deleteBundle,
  portableBundle,
  validateBundle,
} from '../../src/main/core/savedBundles'
import { previewInstallation } from '../../src/main/core/installationPreview'
import { verifyInstallation } from '../../src/main/core/environmentHealth'
import {
  activationCommands,
  activationTrackedPaths,
  activationEnvironment,
  collectInstallations,
  installationPaths,
  packageActionCommand,
  uninstallPlan,
} from '../../src/main/core/managedInstallations'
import { createExitGuard } from '../../src/main/core/exitGuard'
import { downloadArtifacts } from '../../src/main/core/download'

const dirs: string[] = []
async function temporary() {
  const dir = await mkdtemp(join(tmpdir(), 'envsetup-features-'))
  dirs.push(dir)
  return dir
}
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})
const template: ResolvedTemplate = {
  id: 'node-template',
  version: '1',
  name: { en: 'Node', 'zh-CN': 'Node' },
  description: { en: '', 'zh-CN': '' },
  platforms: ['darwin', 'win32'],
  plugins: [{ pluginId: 'node-env', version: '1' }],
  defaults: {},
  overrides: {},
  checks: [],
  fields: {
    'node.nodeVersion': {
      key: 'node.nodeVersion',
      type: 'version',
      editable: true,
      required: true,
      value: '22.1.0',
    },
    'node.nodeManager': {
      key: 'node.nodeManager',
      type: 'enum',
      editable: true,
      required: true,
      enum: ['node', 'nvm'],
      value: 'node',
    },
    'node.installRootDir': {
      key: 'node.installRootDir',
      type: 'path',
      editable: true,
      required: true,
      value: '/default/root',
    },
  },
}
function result(overrides: Partial<PluginInstallResult> = {}): PluginInstallResult {
  return {
    status: 'installed_unverified',
    executionMode: 'real_run',
    version: '22.1.0',
    paths: {},
    envChanges: [],
    downloads: [],
    commands: [],
    logs: [],
    summary: 'installed',
    ...overrides,
  }
}
function task(manager = 'node', root = '/tmp/toolchain', version = '22.1.0'): InstallTask {
  const value = createTask({
    templateId: template.id,
    templateVersion: '1',
    params: {},
    plugins: [
      {
        pluginId: 'node-env',
        version: '1',
        params: { nodeManager: manager, nodeVersion: version, installRootDir: root },
      },
    ],
  })
  value.status = 'succeeded'
  value.plugins[0].status = 'verified_success'
  value.plugins[0].lastResult = result({ version })
  return value
}

describe('saved developer bundles', () => {
  const draft = {
    name: 'My tools',
    templateIds: [template.id],
    values: {
      'node.nodeVersion': '22.1.0',
      'node.nodeManager': 'node',
      'node.installRootDir': '/custom/path',
      shellCommand: 'must be stripped',
      apiToken: 'must be stripped',
    },
  }
  it('persists, updates, lists and deletes a bundle using a stable ID', async () => {
    const dir = await temporary()
    const saved = await saveBundle(dir, draft, [template])
    expect(saved.values).not.toHaveProperty('shellCommand')
    expect(saved.values).not.toHaveProperty('apiToken')
    await saveBundle(dir, { ...draft, id: saved.id, name: 'Renamed' }, [template])
    expect((await listSavedBundles(dir)).map((entry) => entry.name)).toEqual(['Renamed'])
    await deleteBundle(dir, saved.id)
    expect(await listSavedBundles(dir)).toEqual([])
  })
  it('exports portable choices without the original machine paths', async () => {
    const saved = await saveBundle(await temporary(), draft, [template])
    const exported = portableBundle(saved, [template])
    expect(exported.values).not.toHaveProperty('node.installRootDir')
    const imported = validateBundle(exported, [template], true)
    expect(imported.values['node.installRootDir']).toBe('/default/root')
    expect(imported.values['node.nodeVersion']).toBe('22.1.0')
  })
  it.each([
    { ...draft, schemaVersion: 999 },
    { ...draft, name: '' },
    { ...draft, templateIds: ['unknown'] },
    { ...draft, values: [] },
    { ...draft, values: { 'node.nodeManager': 'shell' } },
  ])('rejects unsupported or invalid imported bundles: %j', (input) => {
    expect(() => validateBundle(input, [template])).toThrow()
  })
  it('rejects traversal IDs before writing or deleting files', async () => {
    const dir = await temporary()
    await expect(saveBundle(dir, { ...draft, id: '../outside' }, [template])).rejects.toThrow(
      'Invalid bundle ID',
    )
    await expect(deleteBundle(dir, '../outside')).rejects.toThrow('Invalid bundle ID')
  })
})

describe('installation preview and current health', () => {
  it('builds the preview with dry-run installers and distinguishes existing directories from blocking files', async () => {
    const dir = await temporary()
    const existingFile = join(dir, 'file')
    await writeFile(existingFile, 'occupied')
    const install = vi.fn().mockResolvedValue(
      result({
        executionMode: 'dry_run',
        paths: { existingDir: dir, blockingFile: existingFile },
      }),
    )
    const preview = await previewInstallation(template, {}, 'zh-CN', 'darwin', {
      'node-env': { install, verify: vi.fn() },
    })
    expect(install).toHaveBeenCalledWith(expect.objectContaining({ dryRun: true }))
    expect(preview.conflicts.find((conflict) => conflict.path === dir)?.severity).toBe('warn')
    expect(preview.conflicts.find((conflict) => conflict.path === existingFile)?.severity).toBe(
      'block',
    )
    expect(preview.canProceed).toBe(false)
  })
  it('does not report setting an unchanged environment value as a conflict', async () => {
    const install = vi.fn().mockResolvedValue(
      result({
        executionMode: 'dry_run',
        envChanges: [
          {
            kind: 'env',
            key: 'PATH',
            value: process.env.PATH!,
            scope: 'user',
            description: 'same',
          },
        ],
      }),
    )
    expect(
      (
        await previewInstallation(template, {}, 'en', 'darwin', {
          'node-env': { install, verify: vi.fn() },
        })
      ).conflicts,
    ).toEqual([])
  })
  it('records a failed verification without rewriting the historic installation result', async () => {
    const original = task()
    const verify = vi
      .fn()
      .mockResolvedValue({ status: 'failed', checks: [], error: 'Binary was removed' })
    const health = await verifyInstallation(
      original,
      original.plugins[0],
      { 'node-env': { install: vi.fn(), verify } },
      'darwin',
    )
    expect(health).toMatchObject({ status: 'unhealthy', checks: ['Binary was removed'] })
    expect(original.plugins[0].status).toBe('verified_success')
    expect(verify).toHaveBeenCalledWith(
      expect.objectContaining({ dryRun: false, nodeVersion: '22.1.0' }),
    )
  })
  it('turns command failures into current health and rejects plans and removed installs', async () => {
    const original = task()
    const registry = {
      'node-env': {
        install: vi.fn(),
        verify: vi.fn().mockRejectedValue(new Error('Executable missing')),
      },
    }
    expect(
      (await verifyInstallation(original, original.plugins[0], registry, 'darwin')).status,
    ).toBe('unhealthy')
    original.plugins[0].health = { status: 'removed', checkedAt: '', checks: [] }
    await expect(
      verifyInstallation(original, original.plugins[0], registry, 'darwin'),
    ).rejects.toThrow()
    original.plugins[0].health = undefined
    original.plugins[0].lastResult!.executionMode = 'dry_run'
    await expect(
      verifyInstallation(original, original.plugins[0], registry, 'darwin'),
    ).rejects.toThrow()
  })
})

describe('managed versions', () => {
  it('deduplicates reinstall history while retaining distinct installed versions', () => {
    const first = task('nvm', '/tmp/nvm', '20.1.0')
    const second = task('nvm', '/tmp/nvm', '22.1.0')
    const duplicate = { ...second, id: 'newer', updatedAt: '2099-01-01' }
    const plan = task()
    plan.plugins[0].lastResult!.executionMode = 'dry_run'
    const entries = collectInstallations([first, second, duplicate, plan], 'darwin', {
      'node-env': 'newer',
    })
    expect(entries).toHaveLength(2)
    expect(entries.find((entry) => entry.active)?.taskId).toBe('newer')
    expect(entries.map((entry) => entry.paths[0])).toEqual(
      expect.arrayContaining(['/tmp/nvm/versions/node/v20.1.0', '/tmp/nvm/versions/node/v22.1.0']),
    )
  })
  it('activates the chosen nvm version and persists a version-specific command path', () => {
    const plugin = task('nvm', "/tmp/nvm's", '22.1.0').plugins[0]
    expect(activationCommands(plugin, 'darwin')[0]).toContain("nvm alias default '22.1.0'")
    expect(activationCommands(plugin, 'darwin')[0]).toContain("'\\''")
    expect(activationEnvironment(plugin, 'darwin')).toContainEqual(
      expect.objectContaining({ kind: 'path', value: "/tmp/nvm's/versions/node/v22.1.0/bin" }),
    )
    expect(installationPaths(plugin, 'win32')[0]).toContain('v22.1.0')
  })
  it('switches SDKMAN links to the selected local JDK and snapshots the previous default', () => {
    const plugin = task().plugins[0]
    plugin.pluginId = 'java-env'
    plugin.params = {
      javaManager: 'sdkman',
      javaVersion: '21.0.6+7',
      installRootDir: '/tmp/sdkman',
    }
    expect(activationCommands(plugin, 'darwin').join('\n')).toContain(
      "ln -sfn '/tmp/sdkman/local/java-21.0.6_7'",
    )
    expect(activationTrackedPaths(plugin, 'darwin')).toContain(
      '/tmp/sdkman/candidates/java/current',
    )
    expect(activationEnvironment(plugin, 'darwin')).toContainEqual(
      expect.objectContaining({ key: 'JAVA_HOME', value: '/tmp/sdkman/local/java-21.0.6_7' }),
    )
  })

  it('uninstalls only a selected nvm version while preserving the manager and other versions', async () => {
    const plugin = task('nvm', '/tmp/nvm', '22.1.0').plugins[0]
    const plan = await uninstallPlan(plugin, 'darwin', false)
    expect(plan.removePaths).toEqual(['/tmp/nvm/versions/node/v22.1.0'])
    expect(plan.commands.join('\n')).toContain("nvm uninstall '22.1.0'")
    expect(plan.trackedPaths).toContain('/tmp/nvm/alias/default')
    expect(plan.removePaths).not.toContain('/tmp/nvm')
  })
  it('keeps database data unless removal was explicitly selected', async () => {
    const plugin = task().plugins[0]
    plugin.pluginId = 'mysql-env'
    plugin.params = {
      mysqlManager: 'mysql',
      mysqlVersion: '8.4.8',
      installRootDir: '/tmp/mysql-app',
      dataDir: '/tmp/mysql-data',
    }
    expect((await uninstallPlan(plugin, 'darwin', false)).removePaths).not.toContain(
      '/tmp/mysql-data',
    )
    expect((await uninstallPlan(plugin, 'darwin', true)).removePaths).toContain('/tmp/mysql-data')
  })
  it('uses official package commands instead of deleting Homebrew or Scoop roots', async () => {
    const plugin = task().plugins[0]
    plugin.pluginId = 'git-env'
    plugin.params = { gitManager: 'homebrew', installRootDir: '/tmp/pkg' }
    plugin.lastResult = result({ paths: { packagePrefix: '/opt/homebrew/Cellar/git/2.4' } })
    expect((await uninstallPlan(plugin, 'darwin', false)).removePaths).toEqual([])
    expect(packageActionCommand(plugin, 'darwin', 'uninstall')).toContain(
      "uninstall --formula 'git'",
    )
    expect(packageActionCommand(plugin, 'win32', 'upgrade')).toContain("update 'git'")
  })
})

describe('pause and safe application exit', () => {
  it('persists a paused task without classifying it as a failed or cancelled install', async () => {
    const dir = await temporary()
    const controller = new AbortController()
    const value = createTask({
      templateId: 'node-template',
      templateVersion: '1',
      params: {},
      plugins: [{ pluginId: 'node-env', version: '1', params: {} }],
    })
    const final = await executeTask({
      task: value,
      platform: 'darwin',
      tasksDir: dir,
      abortSignal: controller.signal,
      registry: {
        'node-env': {
          install: async () => {
            controller.abort('paused')
            throw new DOMException('Aborted', 'AbortError')
          },
          verify: vi.fn(),
        },
      },
    })
    expect(final.status).toBe('paused')
    expect(final.plugins[0]).toMatchObject({ status: 'needs_rerun' })
    expect(final.plugins[0].errorCode).toBeUndefined()
    expect((await loadTask(value.id, dir)).status).toBe('paused')
  })
  it('allows closing immediately when idle and keeps running when confirmation is declined', async () => {
    let busy = false
    const confirm = vi.fn().mockResolvedValue(false),
      stop = vi.fn(),
      close = vi.fn()
    const guard = createExitGuard({ isBusy: () => busy, confirm, stop, reportError: vi.fn() })
    const event = { preventDefault: vi.fn() }
    guard(event, close)
    expect(event.preventDefault).not.toHaveBeenCalled()
    busy = true
    guard(event, close)
    await vi.waitFor(() => expect(confirm).toHaveBeenCalledOnce())
    expect(stop).not.toHaveBeenCalled()
    expect(close).not.toHaveBeenCalled()
  })
  it('waits for executor shutdown and suppresses duplicate exit dialogs', async () => {
    let finish!: () => void
    const stopped = new Promise<void>((resolve) => {
      finish = resolve
    })
    const confirm = vi.fn().mockResolvedValue(true),
      close = vi.fn()
    const stop = vi.fn(() => stopped)
    const guard = createExitGuard({ isBusy: () => true, confirm, stop, reportError: vi.fn() })
    guard({ preventDefault: vi.fn() }, close)
    guard({ preventDefault: vi.fn() }, close)
    await vi.waitFor(() => expect(stop).toHaveBeenCalledOnce())
    expect(confirm).toHaveBeenCalledOnce()
    expect(close).not.toHaveBeenCalled()
    finish()
    await vi.waitFor(() => expect(close).toHaveBeenCalledOnce())
  })
})

function interruptedResponse() {
  let count = 0
  return new Response(
    new ReadableStream<Uint8Array>({
      pull(controller) {
        if (!count++) {
          controller.enqueue(new Uint8Array([1, 2, 3]))
          return
        }
        return new Promise<void>((resolve) =>
          setTimeout(() => {
            controller.error(new Error('Connection reset'))
            resolve()
          }, 20),
        )
      },
    }),
    { headers: { etag: '"same-file"', 'content-length': '5' } },
  )
}
describe('resumable downloads', () => {
  async function interrupted() {
    const cacheDir = await temporary()
    const downloads = [
      {
        tool: 'node' as const,
        kind: 'archive' as const,
        url: 'https://nodejs.org/resume.zip',
        official: true,
      },
    ]
    await expect(
      downloadArtifacts({
        downloads,
        cacheDir,
        retryCount: 0,
        fetchImpl: vi.fn().mockResolvedValue(interruptedResponse()),
      }),
    ).rejects.toThrow('Connection reset')
    return { cacheDir, downloads, retryCount: 0 }
  }
  it('resumes interrupted bytes with Range and If-Range and produces one complete artifact', async () => {
    const options = await interrupted()
    const fetchImpl = vi.fn().mockResolvedValue(
      new Response(new Uint8Array([4, 5]), {
        status: 206,
        headers: { etag: '"same-file"', 'content-length': '2', 'content-range': 'bytes 3-4/5' },
      }),
    )
    const [download] = await downloadArtifacts({ ...options, fetchImpl })
    expect(fetchImpl).toHaveBeenCalledWith(
      options.downloads[0].url,
      expect.objectContaining({
        headers: { 'Accept-Encoding': 'identity', Range: 'bytes=3-', 'If-Range': '"same-file"' },
      }),
    )
    expect(await readFile(download.localPath)).toEqual(Buffer.from([1, 2, 3, 4, 5]))
  })
  it('restarts safely when the server ignores Range', async () => {
    const options = await interrupted()
    const [download] = await downloadArtifacts({
      ...options,
      fetchImpl: vi.fn().mockResolvedValue(
        new Response(new Uint8Array([7, 8]), {
          headers: { etag: '"new-file"', 'content-length': '2' },
        }),
      ),
    })
    expect(await readFile(download.localPath)).toEqual(Buffer.from([7, 8]))
  })
  it('recovers stale ranges by restarting a full request', async () => {
    const options = await interrupted()
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(new Response('', { status: 416 }))
      .mockResolvedValueOnce(new Response('fresh'))
    const [download] = await downloadArtifacts({ ...options, fetchImpl })
    expect(await readFile(download.localPath, 'utf8')).toBe('fresh')
    expect(fetchImpl).toHaveBeenCalledTimes(2)
  })
  it('restarts without Range when a resume response uses compression', async () => {
    const options = await interrupted()
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(
        new Response('partial', {
          status: 206,
          headers: { 'content-encoding': 'gzip', 'content-range': 'bytes 3-4/5' },
        }),
      )
      .mockResolvedValueOnce(new Response('fresh'))
    const [download] = await downloadArtifacts({ ...options, fetchImpl })
    expect(fetchImpl).toHaveBeenNthCalledWith(
      2,
      options.downloads[0].url,
      expect.objectContaining({ headers: { 'Accept-Encoding': 'identity' } }),
    )
    expect(await readFile(download.localPath, 'utf8')).toBe('fresh')
  })
  it('rejects inconsistent Content-Range without promoting partial bytes into the cache', async () => {
    const options = await interrupted()
    await expect(
      downloadArtifacts({
        ...options,
        fetchImpl: vi
          .fn()
          .mockResolvedValue(
            new Response('xx', { status: 206, headers: { 'content-range': 'bytes 0-1/5' } }),
          ),
      }),
    ).rejects.toThrow('invalid resume range')
  })
  it('restarts when a server incorrectly sends a changed ETag with partial content', async () => {
    const options = await interrupted()
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(
        new Response('xx', {
          status: 206,
          headers: { etag: '"changed"', 'content-range': 'bytes 3-4/5' },
        }),
      )
      .mockResolvedValueOnce(new Response('replacement'))
    const [download] = await downloadArtifacts({ ...options, fetchImpl })
    expect(await readFile(download.localPath, 'utf8')).toBe('replacement')
  })
})
