/**
 * 覆盖“安装检查点 -> 中断失败 -> 失败分析 -> 快照回滚”的集成链路。
 *
 * 插件在写入检查点后抛错，模拟下载/安装器中途被打断；验证任务文件持久
 * 保留了回滚归属、失败分析给出可重试结论，并且真实回滚能把文件与环境变量
 * 恢复到安装前状态。
 */
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { PluginExecutionInput, TaskProgressEvent } from '../../src/main/core/contracts'
import { analyzeFailure } from '../../src/main/core/failureAnalysis'
import { checkpointInstall } from '../../src/main/core/installCheckpoint'
import { executeRollback, suggestRollbackSnapshots } from '../../src/main/core/rollback'
import { createSnapshot, loadSnapshotMeta, updateSnapshotMeta } from '../../src/main/core/snapshot'
import { createTask, executeTask, loadTask, prepareTaskPluginRetry } from '../../src/main/core/task'

const originalEnv = { ...process.env }
const platform =
  process.platform === 'linux' ? 'linux' : process.platform === 'win32' ? 'win32' : 'darwin'
let tmpDir: string
let tasksDir: string
let snapshotsDir: string
let installRoot: string

beforeEach(async () => {
  tmpDir = await mkdtemp(join(tmpdir(), 'envsetup-checkpoint-flow-'))
  tasksDir = join(tmpDir, 'tasks')
  snapshotsDir = join(tmpDir, 'snapshots')
  installRoot = join(tmpDir, 'toolchain')
  await mkdir(installRoot, { recursive: true })
  process.env = { ...originalEnv, CHECKPOINT_FLOW_MARKER: 'before-install' }
})

afterEach(async () => {
  process.env = { ...originalEnv }
  await rm(tmpDir, { recursive: true, force: true })
})

function interruptedPlugin() {
  return {
    install: async (input: PluginExecutionInput) => {
      input.onProgress?.({
        taskId: '',
        pluginId: 'acme-env',
        type: 'command_start',
        message: 'write marker',
        timestamp: new Date().toISOString(),
      })
      await checkpointInstall(input, {
        rollbackCommands: ['rm -rf /opt/acme'],
        context: { acmeBaselineRecorded: true },
        paths: { installRootDir: join(installRoot, 'acme') },
      })
      if (!input.dryRun) {
        // 模拟安装器写入半成品后中断；dry-run 不触碰文件系统。
        await mkdir(join(installRoot, 'acme'), { recursive: true })
        await writeFile(join(installRoot, 'acme', 'partial.bin'), 'half-written')
      }
      throw new Error('installer exited with code 1')
    },
    verify: vi.fn(async () => ({ status: 'verified_success' as const, checks: [] })),
  }
}

describe('checkpoint and rollback integration', () => {
  it('keeps rollback ownership after an interrupted install and restores the snapshot', async () => {
    const markerPath = join(installRoot, 'marker.txt')
    await writeFile(markerPath, 'original')
    const snapshot = await createSnapshot({
      baseDir: snapshotsDir,
      taskId: 'checkpoint-task',
      type: 'auto',
      trackedPaths: [installRoot],
    })
    await updateSnapshotMeta(snapshotsDir, snapshot)

    const task = createTask({
      templateId: 'acme-template',
      templateVersion: '1.0.0',
      locale: 'zh-CN',
      params: { installRootDir: installRoot },
      plugins: [
        { pluginId: 'acme-env', version: '1.0.0', params: { installRootDir: installRoot } },
      ],
    })
    const progress: TaskProgressEvent[] = []

    const result = await executeTask({
      task,
      tasksDir,
      platform,
      dryRun: false,
      onProgress: (event) => progress.push(event),
      registry: { 'acme-env': interruptedPlugin() },
    })

    expect(result.status).toBe('failed')
    expect(result.plugins[0].status).toBe('failed')
    expect(result.plugins[0].lastResult).toMatchObject({
      status: 'installed_unverified',
      executionMode: 'real_run',
      rollbackCommands: ['rm -rf /opt/acme'],
      context: { acmeBaselineRecorded: true },
    })

    // 任务文件是失败后唯一的持久化依据：重试前必须仍能读到检查点。
    const stored = await loadTask(task.id, tasksDir)
    expect(stored.plugins[0].lastResult?.rollbackCommands).toEqual(['rm -rf /opt/acme'])
    expect(await readFile(join(installRoot, 'acme', 'partial.bin'), 'utf8')).toBe('half-written')

    const analysis = analyzeFailure({
      ...result.plugins[0].lastResult!,
      status: 'failed',
      error: result.plugins[0].error,
    })
    expect(analysis.category).toBe('unknown')
    expect(analysis.retryable).toBe(true)

    const retried = await prepareTaskPluginRetry({
      task: result,
      pluginId: 'acme-env',
      tasksDir,
    })
    expect(retried.plugins[0].lastResult?.rollbackCommands).toEqual(['rm -rf /opt/acme'])

    process.env.CHECKPOINT_FLOW_MARKER = 'after-install'
    await writeFile(markerPath, 'mutated')
    const rollback = await executeRollback(snapshotsDir, snapshot.id, [installRoot])

    expect(rollback.success).toBe(true)
    expect(rollback.executionMode).toBe('real_run')
    expect(await readFile(markerPath, 'utf8')).toBe('original')
    await expect(readFile(join(installRoot, 'acme', 'partial.bin'), 'utf8')).rejects.toThrow()
    expect(process.env.CHECKPOINT_FLOW_MARKER).toBe('before-install')
    expect(progress.at(-1)?.type).toBe('task_done')
  })

  it('does not persist a checkpoint during dry-run', async () => {
    const checkpoint = vi.fn()
    const task = createTask({
      templateId: 'acme-template',
      templateVersion: '1.0.0',
      locale: 'zh-CN',
      params: {},
      plugins: [{ pluginId: 'acme-env', version: '1.0.0', params: {} }],
    })
    await checkpointInstall(
      { platform, dryRun: true, onInstallCheckpoint: checkpoint },
      { rollbackCommands: ['noop'] },
    )
    expect(checkpoint).not.toHaveBeenCalled()

    const result = await executeTask({
      task,
      tasksDir,
      platform,
      dryRun: true,
      registry: { 'acme-env': interruptedPlugin() },
    })
    expect(result.status).toBe('failed')
    // dry-run 下 executeTask 不提供检查点回调，插件异常只记录失败。
    expect(result.plugins[0].lastResult).toBeUndefined()
  })

  it('suggests the auto snapshot for a retryable failure', async () => {
    const snapshot = await createSnapshot({
      baseDir: snapshotsDir,
      taskId: 'checkpoint-task',
      type: 'auto',
      trackedPaths: [],
    })
    await updateSnapshotMeta(snapshotsDir, snapshot)
    const meta = await loadSnapshotMeta(snapshotsDir)
    expect(meta.snapshots.map((entry) => entry.id)).toEqual([snapshot.id])

    const suggestions = await suggestRollbackSnapshots(snapshotsDir, 'checkpoint-task')

    expect(suggestions).toEqual([
      expect.objectContaining({ snapshotId: snapshot.id, confidence: 'high' }),
    ])
  })
})
