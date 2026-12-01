import { mkdtemp, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { composeTemplates } from '../../src/shared/bundles'
import { loadTemplatesFromDirectory } from '../../src/main/core/template'
import { createTask, executeTask, listTasks } from '../../src/main/core/task'
import { downloadArtifacts } from '../../src/main/core/download'
import type { PluginInstallResult, TaskProgressEvent } from '../../src/main/core/contracts'

const installResult: PluginInstallResult = {
  status: 'installed_unverified',
  executionMode: 'dry_run',
  version: '1',
  paths: {},
  envChanges: [],
  downloads: [],
  commands: [],
  logs: [],
  summary: 'plan',
}

describe('combined installation', () => {
  it('merges only selected fields, orders Java before Maven and preserves single templates', async () => {
    const templates = await loadTemplatesFromDirectory(join(process.cwd(), 'fixtures/templates'))
    const combo = composeTemplates(templates, ['maven-template', 'git-template', 'java-template'])
    expect(combo.plugins.map((p) => p.pluginId)).toEqual(['java-env', 'maven-env', 'git-env'])
    expect(combo.fields['java.javaVersion']).toBeDefined()
    expect(combo.fields['node.nodeVersion']).toBeUndefined()
    expect(composeTemplates(templates, ['node-template'])).toBe(
      templates.find((t) => t.id === 'node-template'),
    )
    expect(() => composeTemplates(templates, [])).toThrow()
    expect(() => composeTemplates(templates, ['unknown'])).toThrow('Unknown template')
  })

  it('skips dependent Maven after Java fails, but continues independent Git and persists the history', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'envsetup-bundle-'))
    const maven = vi.fn().mockResolvedValue(installResult),
      git = vi.fn().mockResolvedValue(installResult)
    const verify = vi.fn().mockResolvedValue({ status: 'verified_success', checks: [] })
    const events: TaskProgressEvent[] = []
    const task = createTask({
      templateId: 'bundle:test',
      templateIds: ['java-template', 'maven-template', 'git-template'],
      name: 'Java bundle',
      templateVersion: '1',
      params: {},
      plugins: ['java-env', 'maven-env', 'git-env'].map((pluginId) => ({
        pluginId,
        version: '1',
        params: {},
      })),
    })
    const result = await executeTask({
      task,
      platform: 'darwin',
      tasksDir: dir,
      onProgress: (e) => events.push(e),
      registry: {
        'java-env': {
          install: vi.fn().mockRejectedValue(new Error('network unavailable')),
          verify,
        },
        'maven-env': { install: maven, verify },
        'git-env': { install: git, verify },
      },
    })
    expect(maven).not.toHaveBeenCalled()
    expect(git).toHaveBeenCalledOnce()
    expect(result.status).toBe('partially_succeeded')
    expect(result.plugins[1].errorCode).toBe('PLUGIN_DEPENDENCY_MISSING')
    expect(events.some((e) => e.phase === 'verify')).toBe(true)
    expect((await listTasks(dir))[0]).toMatchObject({
      id: task.id,
      name: 'Java bundle',
      templateIds: task.templateIds,
    })
  })

  it('reports measured streaming bytes and cache hits without estimating a percentage', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'envsetup-download-progress-'))
    const progress: Array<NonNullable<TaskProgressEvent['download']>> = []
    const response = new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array([1, 2]))
          controller.enqueue(new Uint8Array([3, 4, 5]))
          controller.close()
        },
      }),
      { headers: { 'content-length': '5' } },
    )
    const options = {
      cacheDir: dir,
      downloads: [
        {
          tool: 'node' as const,
          kind: 'archive' as const,
          url: 'https://nodejs.org/dist/test.zip',
          official: true,
        },
      ],
      fetchImpl: vi.fn().mockResolvedValue(response),
      onProgress: (p: NonNullable<TaskProgressEvent['download']>) => progress.push(p),
    }
    const [result] = await downloadArtifacts(options)
    expect(await readFile(result.localPath)).toEqual(Buffer.from([1, 2, 3, 4, 5]))
    expect(progress.at(-1)).toMatchObject({ receivedBytes: 5, totalBytes: 5, complete: true })
    await downloadArtifacts(options)
    expect(progress.at(-1)).toMatchObject({ receivedBytes: 5, cacheHit: true, complete: true })
    expect(options.fetchImpl).toHaveBeenCalledOnce()
  })

  it('keeps totals unknown when the server omits Content-Length and supports cancellation', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'envsetup-download-unknown-'))
    const progress: Array<NonNullable<TaskProgressEvent['download']>> = []
    await downloadArtifacts({
      cacheDir: dir,
      downloads: [
        {
          tool: 'node',
          kind: 'archive',
          url: 'https://nodejs.org/dist/unknown.zip',
          official: true,
        },
      ],
      fetchImpl: vi.fn().mockResolvedValue(new Response('abc')),
      onProgress: (p) => progress.push(p),
    })
    expect(progress.at(-1)).toMatchObject({ receivedBytes: 3, complete: true })
    expect(progress.at(-1)?.totalBytes).toBeUndefined()
    const controller = new AbortController()
    controller.abort()
    await expect(
      downloadArtifacts({
        cacheDir: dir,
        downloads: [
          {
            tool: 'node',
            kind: 'archive',
            url: 'https://nodejs.org/dist/cancel.zip',
            official: true,
          },
        ],
        signal: controller.signal,
        fetchImpl: vi.fn(),
      }),
    ).rejects.toThrow()
  })
})
