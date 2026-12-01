/**
 * 文件系统、环境变量与 shell 配置的内容寻址快照系统。
 *
 * 设计目标：
 * - 同内容文件只存一份（SHA-256 两级对象目录）；
 * - 快照记录文件权限、目录、符号链接和缺失的 profile，回滚后可重建精确状态；
 * - 对象引用计数支持多快照共享，删除快照时只回收无引用内容；
 * - 快照仅在用户目录下写入，提权只用于读取/恢复系统拥有的目标文件；
 * - 回滚区分 full/partial，并通过目录协调删除快照之后新增的内容。
 *
 * 快照本身不包含数据库进程状态；回滚前由 rollback.ts 负责停止/恢复服务。
 */

import { execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import {
  access,
  chmod,
  lstat,
  mkdtemp,
  mkdir,
  readFile,
  readlink,
  readdir,
  rm,
  rmdir,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { delimiter, dirname, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import {
  UNIX_PROFILE_FILE_NAMES,
  isBashProfileSourceLine,
  removeEnvsetupBlocks,
} from './shellProfile'
import type { AppPlatform, ObjectRefs, Snapshot, SnapshotMeta } from './contracts'
import { buildWindowsUserEnvScript } from './envPersistence'
import {
  buildRemovePathCommand,
  buildCopyFileCommand,
  buildEnsureDirectoryCommand,
  buildReadFileBase64Command,
  executePlatformCommand,
  isPermissionError,
} from './elevation'

const execFileAsync = promisify(execFile)

/** 快照磁盘索引；记录文件与 shell profile 的元数据，正文存放在对象库。 */
type SnapshotManifest = {
  files: Record<
    string,
    {
      hash: string
      mode: number
      mtimeMs: number
      size: number
    }
  >
  shellConfigs: Record<
    string,
    {
      hash: string
      lines: number
      mode: number
      mtimeMs: number
      size: number
    }
  >
}

/** 去重并丢弃非字符串值，保持首次出现顺序。 */
function uniqueStrings(values: Array<string | undefined>): string[] {
  return [...new Set(values.filter((value): value is string => typeof value === 'string'))]
}

/** 返回目标平台的 PATH 分隔符，不能依赖当前宿主机。 */
function getPathDelimiter(platform: AppPlatform): string {
  return platform === 'win32' ? ';' : ':'
}

// ============================================================
// 对象存储（内容寻址）
// ============================================================

/**
 * 计算 Buffer 内容的 SHA-256 哈希
 */
export function computeFileHash(content: Buffer): string {
  return createHash('sha256').update(content).digest('hex')
}

/**
 * 将内容存储到对象存储中（内容寻址，自动去重）
 * 使用 Git-style 两级目录结构：objects/{hash[0:2]}/{hash[2:]}
 */
export async function storeObject(objectsDir: string, content: Buffer): Promise<string> {
  const hash = computeFileHash(content)
  const subDir = join(objectsDir, hash.slice(0, 2))
  const objectPath = join(subDir, hash.slice(2))

  try {
    await access(objectPath, constants.F_OK)
    // 内容已存在即直接复用；引用计数由创建快照的批量步骤统一增加。
    return hash
  } catch {
    // 对象文件不存在时继续写入；存在则直接复用内容寻址结果。
  }

  await mkdir(subDir, { recursive: true, mode: 0o700 })
  await writeFile(objectPath, content, { mode: 0o600 })

  return hash
}

/**
 * 从对象存储中读取内容
 */
export async function loadObject(objectsDir: string, hash: string): Promise<Buffer> {
  const objectPath = join(objectsDir, hash.slice(0, 2), hash.slice(2))
  return readFile(objectPath)
}

// ============================================================
// 引用计数（用于垃圾回收）
// ============================================================

const REFS_FILE = 'objects-refs.json'
const MANIFEST_FILE = 'snapshot-manifest.json'

/**
 * 加载对象引用计数表
 */
export async function loadRefCounts(baseDir: string): Promise<ObjectRefs> {
  try {
    const content = await readFile(join(baseDir, REFS_FILE), 'utf8')
    const parsed = JSON.parse(content) as ObjectRefs
    // 结构校验：损坏时恢复为空引用表
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return {}
    }
    return parsed
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT' || error instanceof SyntaxError) {
      return {}
    }
    throw error
  }
}

/** 持久化引用计数表，所有增删都由批处理路径串行调用。 */
async function saveRefCounts(baseDir: string, refs: ObjectRefs): Promise<void> {
  await writeFile(join(baseDir, REFS_FILE), JSON.stringify(refs, null, 2))
}

/**
 * 增加对象引用计数
 */
export async function incrementRefCount(baseDir: string, hash: string): Promise<void> {
  const refs = await loadRefCounts(baseDir)
  refs[hash] = (refs[hash] ?? 0) + 1
  await saveRefCounts(baseDir, refs)
}

/**
 * 批量增加对象引用计数（一次 load+save，避免串行多次 I/O）
 */
async function batchIncrementRefCounts(baseDir: string, hashes: string[]): Promise<void> {
  if (hashes.length === 0) return
  const refs = await loadRefCounts(baseDir)
  for (const hash of hashes) {
    refs[hash] = (refs[hash] ?? 0) + 1
  }
  await saveRefCounts(baseDir, refs)
}

/**
 * 减少对象引用计数，计数为 0 时从引用表中删除
 */
export async function decrementRefCount(baseDir: string, hash: string): Promise<void> {
  const refs = await loadRefCounts(baseDir)
  if (refs[hash] === undefined) {
    return
  }
  refs[hash]--
  if (refs[hash] <= 0) {
    delete refs[hash]
  }
  await saveRefCounts(baseDir, refs)
}

/**
 * 批量减少对象引用计数（一次 load+save，避免 N 次串行 I/O）
 */
async function batchDecrementRefCounts(baseDir: string, hashes: string[]): Promise<void> {
  if (hashes.length === 0) return
  const refs = await loadRefCounts(baseDir)
  for (const hash of hashes) {
    if (refs[hash] !== undefined) {
      refs[hash]--
      if (refs[hash] <= 0) delete refs[hash]
    }
  }
  await saveRefCounts(baseDir, refs)
}

/**
 * 读取快照索引。
 *
 * 文件缺失或 JSON 损坏时返回空索引；其他 I/O 错误继续抛出，避免把真实
 * 磁盘故障误判为“没有快照”。
 */
async function loadSnapshotManifest(baseDir: string): Promise<SnapshotManifest> {
  try {
    const content = await readFile(join(baseDir, MANIFEST_FILE), 'utf8')
    const parsed = JSON.parse(content) as Partial<SnapshotManifest>
    return {
      files: typeof parsed.files === 'object' && parsed.files ? parsed.files : {},
      shellConfigs:
        typeof parsed.shellConfigs === 'object' && parsed.shellConfigs ? parsed.shellConfigs : {},
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT' || error instanceof SyntaxError) {
      return { files: {}, shellConfigs: {} }
    }
    throw error
  }
}

/** 原子语义由调用方的流程保证；这里负责写入最新索引内容。 */
async function saveSnapshotManifest(baseDir: string, manifest: SnapshotManifest): Promise<void> {
  await writeFile(join(baseDir, MANIFEST_FILE), JSON.stringify(manifest, null, 2))
}

/** 比较元数据是否与索引一致，用于判断文件是否在快照后被原地修改。 */
function matchesManifestEntry(
  entry: SnapshotManifest['files'][string] | SnapshotManifest['shellConfigs'][string] | undefined,
  target: { mode: number; mtimeMs: number; size: number },
): boolean {
  return Boolean(
    entry &&
    entry.mode === target.mode &&
    entry.mtimeMs === target.mtimeMs &&
    entry.size === target.size,
  )
}

/** 检查内容寻址对象是否仍存在，避免恢复时才发现对象被回收。 */
async function hasStoredObject(objectsDir: string, hash: string): Promise<boolean> {
  try {
    await access(join(objectsDir, hash.slice(0, 2), hash.slice(2)), constants.F_OK)
    return true
  } catch {
    return false
  }
}

// ============================================================
// 快照创建与加载
// ============================================================

/**
 * 创建快照：递归备份 trackedPaths 中的文件/目录，并记录当前环境变量
 */
export async function createSnapshot(options: {
  baseDir: string
  taskId: string
  type: 'auto' | 'manual'
  label?: string
  trackedPaths: string[]
}): Promise<Snapshot> {
  // 快照目录包含环境变量和文件内容，必须限制为当前用户可访问。
  await mkdir(options.baseDir, { recursive: true, mode: 0o700 })
  if (process.platform !== 'win32') await chmod(options.baseDir, 0o700)
  const objectsDir = join(options.baseDir, 'objects')
  const snapshotManifest = await loadSnapshotManifest(options.baseDir)
  const nextSnapshotManifest: SnapshotManifest = {
    files: { ...snapshotManifest.files },
    shellConfigs: { ...snapshotManifest.shellConfigs },
  }
  const files: Snapshot['files'] = {}
  const directories: NonNullable<Snapshot['directories']> = {}
  const symlinks: NonNullable<Snapshot['symlinks']> = {}
  const currentPlatform = (process.platform === 'win32' ? 'win32' : 'darwin') as AppPlatform
  const pendingPaths: string[] = []
  const queuedPaths = new Set<string>()
  // 限制并发读取，避免对慢磁盘/网络卷同时打开过多文件；队列使用 pop 实现 DFS。
  const maxWorkers = 8

  /** 去重后加入工作队列，防止目录循环引用或同一路径被多个 trackedPath 覆盖。 */
  function enqueuePath(targetPath: string): void {
    const normalizedPath = resolve(targetPath)
    if (queuedPaths.has(normalizedPath)) {
      return
    }
    queuedPaths.add(normalizedPath)
    pendingPaths.push(targetPath)
  }

  /**
   * 采集单个路径。
   *
   * 符号链接只记录链接本身和目标类型，不递归进入，避免快照扩展到链接指向的
   * 任意位置；普通目录递归入队，普通文件按 mtime/size/mode 复用旧对象，
   * 无法读取时仅在权限错误下尝试提权读取。
   */
  async function collectTrackedPath(targetPath: string): Promise<void> {
    let targetStat

    try {
      targetStat = await lstat(targetPath)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
      throw error
    }

    if (targetStat.isSymbolicLink()) {
      try {
        const target = await readlink(targetPath)
        let type: 'file' | 'dir' | 'junction' = process.platform === 'win32' ? 'file' : 'file'
        try {
          const targetStats = await stat(targetPath)
          if (targetStats.isDirectory()) {
            type = process.platform === 'win32' ? 'junction' : 'dir'
          }
        } catch {
          // 目标不可访问时保留默认 file 类型，至少把链接本身记录下来。
        }
        symlinks[targetPath] = { target, type }
      } catch (error) {
        throw new Error(`Cannot snapshot symbolic link: ${targetPath}`, { cause: error })
      }
      return
    }

    if (targetStat.isDirectory()) {
      directories[targetPath] = { mode: targetStat.mode }
      const entries = await readdir(targetPath, { withFileTypes: true })

      for (const entry of entries) {
        const entryPath = join(targetPath, entry.name)
        if (entry.isSymbolicLink() || entry.isDirectory() || entry.isFile()) {
          enqueuePath(entryPath)
          continue
        }

        try {
          // Dirent 对某些文件系统类型识别不完整，再用 lstat 兜底。
          const nestedStat = await lstat(entryPath)
          if (nestedStat.isDirectory() || nestedStat.isFile()) {
            enqueuePath(entryPath)
          }
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
        }
      }
      return
    }

    if (!targetStat.isFile()) {
      return
    }

    try {
      const cachedEntry = snapshotManifest.files[targetPath]
      if (matchesManifestEntry(cachedEntry, targetStat) && cachedEntry) {
        // manifest 是跨快照去重索引；只有对象仍存在时才复用，否则重新读取。
        if (await hasStoredObject(objectsDir, cachedEntry.hash)) {
          files[targetPath] = {
            hash: cachedEntry.hash,
            mode: targetStat.mode,
            size: targetStat.size,
          }
          nextSnapshotManifest.files[targetPath] = {
            hash: cachedEntry.hash,
            mode: targetStat.mode,
            mtimeMs: targetStat.mtimeMs,
            size: targetStat.size,
          }
          return
        }
      }

      let content: Buffer
      try {
        content = await readFile(targetPath)
      } catch (error) {
        if (!isPermissionError(error)) {
          throw error
        }
        // 系统拥有的文件可能只能通过授权账号读取；内容进入对象存储后不再提权。
        content = await readFileWithElevation(targetPath, currentPlatform, targetStat.size)
      }
      const hash = await storeObject(objectsDir, content)
      files[targetPath] = { hash, mode: targetStat.mode, size: targetStat.size }
      nextSnapshotManifest.files[targetPath] = {
        hash,
        mode: targetStat.mode,
        mtimeMs: targetStat.mtimeMs,
        size: targetStat.size,
      }
    } catch (error) {
      throw new Error(`Cannot snapshot file: ${targetPath}`, { cause: error })
    }
  }

  for (const trackedPath of options.trackedPaths) {
    enqueuePath(trackedPath)
  }

  const workerCount = Math.min(maxWorkers, Math.max(1, pendingPaths.length))
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (pendingPaths.length > 0) {
        const nextPath = pendingPaths.pop()
        if (!nextPath) {
          return
        }
        await collectTrackedPath(nextPath)
      }
    }),
  )
  const fileHashes = Object.values(files).map((entry) => entry.hash)

  const windowsEnvironment =
    process.platform === 'win32' ? await loadWindowsUserEnvironment() : undefined
  // 进程环境用于恢复当前会话；Windows 另外保存注册表原始值，%VAR% 不展开。
  const environment = {
    variables: { ...process.env } as Record<string, string>,
    path: (process.env.PATH ?? '').split(delimiter),
    userVariables: windowsEnvironment?.variables,
    userVariableKinds: windowsEnvironment?.kinds,
  }

  // 并行捕获 shell 配置文件
  const shellConfigs: Snapshot['shellConfigs'] = {}
  const missingShellConfigs: string[] = []
  const homeDir = homedir()
  const configPaths = UNIX_PROFILE_FILE_NAMES.map((name) => join(homeDir, name))

  const shellResults = await Promise.all(
    configPaths.map(async (configPath) => {
      try {
        const configStat = await stat(configPath)
        const cachedEntry = snapshotManifest.shellConfigs[configPath]
        if (matchesManifestEntry(cachedEntry, configStat) && cachedEntry) {
          if (await hasStoredObject(objectsDir, cachedEntry.hash)) {
            return {
              configPath,
              hash: cachedEntry.hash,
              lines: cachedEntry.lines,
              mode: configStat.mode,
              mtimeMs: configStat.mtimeMs,
              size: configStat.size,
            } as const
          }
        }

        const content = await readFile(configPath)
        const hash = await storeObject(objectsDir, content)
        const lines = content.toString('utf8').split('\n').length
        return {
          configPath,
          hash,
          lines,
          mode: configStat.mode,
          mtimeMs: configStat.mtimeMs,
          size: configStat.size,
        } as const
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          missingShellConfigs.push(configPath)
          return null
        }
        throw new Error(`Cannot snapshot shell configuration: ${configPath}`, { cause: error })
      }
    }),
  )

  const shellHashes: string[] = []
  for (const r of shellResults) {
    if (r) {
      shellConfigs[r.configPath] = { hash: r.hash, lines: r.lines, mode: r.mode }
      shellHashes.push(r.hash)
      nextSnapshotManifest.shellConfigs[r.configPath] = {
        hash: r.hash,
        lines: r.lines,
        mode: r.mode,
        mtimeMs: r.mtimeMs,
        size: r.size,
      }
    }
  }

  // 批量更新引用计数（一次 I/O）。
  // 注意：同一快照内 hash 去重后可能重复出现；引用计数按每个文件出现一次计，
  // 删除快照时使用完全相同的 hash 列表，因此计数对称。
  await batchIncrementRefCounts(options.baseDir, [...fileHashes, ...shellHashes])

  const snapshot: Snapshot = {
    id: randomUUID(),
    taskId: options.taskId,
    createdAt: new Date().toISOString(),
    type: options.type,
    label: options.label,
    trackedPaths: uniqueStrings(options.trackedPaths),
    files,
    directories,
    symlinks,
    environment,
    shellConfigs,
    missingShellConfigs,
    metadata: {
      platform: process.platform as AppPlatform,
      diskUsage: Object.values(files).reduce((sum, f) => sum + f.size, 0),
      fileCount: Object.keys(files).length,
      directoryCount: Object.keys(directories).length,
    },
  }

  const snapshotsDir = join(options.baseDir, 'snapshots')
  await mkdir(snapshotsDir, { recursive: true, mode: 0o700 })
  await writeFile(
    join(snapshotsDir, `snapshot-${snapshot.id}.json`),
    JSON.stringify(snapshot, null, 2),
    { mode: 0o600 },
  )
  await saveSnapshotManifest(options.baseDir, nextSnapshotManifest)

  return snapshot
}

/**
 * 从磁盘加载快照
 */
export async function loadSnapshot(baseDir: string, snapshotId: string): Promise<Snapshot> {
  const snapshotPath = join(baseDir, 'snapshots', `snapshot-${snapshotId}.json`)
  const content = await readFile(snapshotPath, 'utf8')
  return JSON.parse(content) as Snapshot
}

// ============================================================
// 快照元数据管理
// ============================================================

const META_FILE = 'snapshot-meta.json'
const DEFAULT_MAX_SNAPSHOTS = 5

/**
 * 加载快照元数据索引
 */
export async function loadSnapshotMeta(baseDir: string): Promise<SnapshotMeta> {
  try {
    const content = await readFile(join(baseDir, META_FILE), 'utf8')
    const parsed = JSON.parse(content) as SnapshotMeta
    // 结构校验：损坏时恢复为空 meta
    if (!Array.isArray(parsed?.snapshots)) {
      return { snapshots: [], maxSnapshots: DEFAULT_MAX_SNAPSHOTS }
    }
    return parsed
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT' || error instanceof SyntaxError) {
      return { snapshots: [], maxSnapshots: DEFAULT_MAX_SNAPSHOTS }
    }
    throw error
  }
}

/** 将轻量快照索引持久化到数据目录。 */
export async function saveSnapshotMeta(baseDir: string, meta: SnapshotMeta): Promise<void> {
  await writeFile(join(baseDir, META_FILE), JSON.stringify(meta, null, 2))
}

/**
 * 将快照记录追加到元数据，并在超过限制时清理最早的可删除快照
 */
export async function updateSnapshotMeta(baseDir: string, snapshot: Snapshot): Promise<void> {
  const meta = await loadSnapshotMeta(baseDir)

  meta.snapshots.push({
    id: snapshot.id,
    taskId: snapshot.taskId,
    createdAt: snapshot.createdAt,
    type: snapshot.type,
    label: snapshot.label,
    canDelete: false,
  })

  // 清理超过限制的可删除快照（先删除物理文件，成功后再 splice，避免异常时 meta 提前变脏）。
  // 不删除当前任务仍依赖的基线；canDelete 由任务成功/失败收口后显式标记。
  const failedIds = new Set<string>()
  while (meta.snapshots.length > meta.maxSnapshots) {
    const deletableIdx = meta.snapshots.findIndex((s) => s.canDelete && !failedIds.has(s.id))
    if (deletableIdx === -1) break
    const toDelete = meta.snapshots[deletableIdx]
    try {
      await deleteSnapshot(baseDir, toDelete.id)
      meta.snapshots.splice(deletableIdx, 1)
    } catch {
      failedIds.add(toDelete.id)
    }
  }

  await saveSnapshotMeta(baseDir, meta)
}

/**
 * 将指定快照标记为可删除
 */
export async function markSnapshotDeletable(baseDir: string, snapshotId: string): Promise<void> {
  const meta = await loadSnapshotMeta(baseDir)
  const entry = meta.snapshots.find((s) => s.id === snapshotId)
  if (entry) {
    entry.canDelete = true
    await saveSnapshotMeta(baseDir, meta)
  }
}

/**
 * 删除快照：减少引用计数、物理 GC 归零对象文件、移除快照索引文件
 */
export async function deleteSnapshot(baseDir: string, snapshotId: string): Promise<void> {
  const snapshot = await loadSnapshot(baseDir, snapshotId)
  const objectsDir = join(baseDir, 'objects')

  // 收集所有被引用的 hash（文件 + shellConfigs）。
  // 与创建时的批量列表保持相同顺序/重复语义，确保引用计数能回到零。
  const hashes = [
    ...Object.values(snapshot.files).map((f) => f.hash),
    ...Object.values(snapshot.shellConfigs).map((c) => c.hash),
  ]

  // 批量减少引用计数（一次 load+save，避免 N 次串行 I/O）
  await batchDecrementRefCounts(baseDir, hashes)

  // 加载更新后的引用计数，物理删除归零的对象文件
  const updatedRefs = await loadRefCounts(baseDir)
  for (const hash of hashes) {
    if (!(hash in updatedRefs)) {
      const objectPath = join(objectsDir, hash.slice(0, 2), hash.slice(2))
      try {
        await rm(objectPath, { maxRetries: 3, retryDelay: 100 })
      } catch {
        // 文件已不存在或删除失败（例如另一个进程正读取），保留给下次清理；
        // 引用表已经归零，后续创建快照不会复用该对象。
      }
      // 尝试删除空子目录
      try {
        await rmdir(join(objectsDir, hash.slice(0, 2)))
      } catch {
        // 非空或已不存在，忽略
      }
    }
  }

  // 删除快照索引文件
  await rm(join(baseDir, 'snapshots', `snapshot-${snapshotId}.json`), {
    maxRetries: 3,
    retryDelay: 100,
  })
}

/**
 * 读取 Windows 用户环境变量注册表原始值。
 *
 * 使用 DoNotExpandEnvironmentNames，既保留 `%VAR%` 文本，也保留 String /
 * ExpandString 类型，供回滚精确重建。
 */
async function loadWindowsUserEnvironment(): Promise<{
  variables: Record<string, string>
  kinds: Record<string, 'String' | 'ExpandString'>
}> {
  if (process.platform !== 'win32') {
    return { variables: {}, kinds: {} }
  }

  // 读取注册表原始值而不是 [Environment]::GetEnvironmentVariables()，
  // 后者会展开 %VAR%，回滚时无法恢复 ExpandString 类型。
  const { stdout } = await execFileAsync('powershell', [
    '-NoProfile',
    '-ExecutionPolicy',
    'Bypass',
    '-Command',
    "$ErrorActionPreference='Stop'; $key=[Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment'); $values=@{}; $kinds=@{}; try { if ($key) { foreach ($name in $key.GetValueNames()) { $kind=$key.GetValueKind($name).ToString(); if ($kind -in @('String','ExpandString')) { $values[$name]=$key.GetValue($name,$null,[Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames); $kinds[$name]=$kind } } } } finally { if ($key) { $key.Close() } }; @{variables=$values;kinds=$kinds} | ConvertTo-Json -Compress",
  ])

  const trimmed = stdout.trim()
  if (!trimmed) {
    throw new Error('Cannot snapshot Windows user environment: empty registry response.')
  }

  const parsed = JSON.parse(trimmed) as {
    variables: Record<string, string>
    kinds: Record<string, 'String' | 'ExpandString'>
  }
  if (!parsed.variables || !parsed.kinds)
    throw new Error('Cannot snapshot Windows user environment: invalid registry response.')
  return parsed
}

/** 通过一次提权命令读取目标文件内容，用于普通权限无法访问的系统文件。 */
async function readFileWithElevation(
  targetPath: string,
  platform: AppPlatform,
  size: number,
): Promise<Buffer> {
  const { stdout } = await executePlatformCommand(
    buildReadFileBase64Command(targetPath, platform),
    platform,
    {
      elevated: true,
      timeoutMs: 60_000,
      // 内容经 base64 回传，体积约为原文件的 4/3；再留一倍余量，避免大安装包触发默认 1MB 上限。
      maxBuffer: Math.ceil((size * 4 * 2) / 3) + 1024,
    },
  )

  return Buffer.from(stdout.trim(), 'base64')
}

/** 先写用户临时文件，再由提权命令复制到目标；避免把大内容塞进命令行。 */
async function restoreFileWithElevation(
  targetPath: string,
  content: Buffer,
  mode: number | undefined,
  platform: AppPlatform,
): Promise<void> {
  const stagingDir = await mkdtemp(join(tmpdir(), 'envsetup-restore-'))
  const stagingPath = join(stagingDir, 'payload')

  try {
    await writeFile(stagingPath, content)
    await executePlatformCommand(
      buildCopyFileCommand(stagingPath, targetPath, platform, mode),
      platform,
      { elevated: true, timeoutMs: 60_000 },
    )
  } finally {
    await rm(stagingDir, { recursive: true, force: true })
  }
}

/**
 * 删除路径；需要时在一次权限错误后回退到提权删除。
 *
 * 非权限错误直接抛出，避免掩盖例如路径不存在之外的真实故障。
 */
async function removePathWithElevation(
  targetPath: string,
  platform: AppPlatform,
  allowElevation?: boolean,
): Promise<void> {
  try {
    await rm(targetPath, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 })
  } catch (error) {
    if (!allowElevation || !isPermissionError(error)) {
      throw error
    }

    await executePlatformCommand(buildRemovePathCommand(targetPath, platform), platform, {
      elevated: true,
      timeoutMs: 60_000,
    })
  }
}

// ============================================================
// 快照应用与恢复
// ============================================================

/** 恢复快照的控制参数；partial 只恢复指定路径及其后代。 */
export type ApplySnapshotOptions = {
  baseDir: string
  snapshotId: string
  mode: 'full' | 'partial'
  /** 部分恢复时指定要恢复的文件路径列表 */
  filePaths?: string[]
  /** 是否恢复环境变量 */
  restoreEnv?: boolean
  /** 遇到权限错误时，尝试提升为系统管理员权限后重试 */
  allowElevation?: boolean
}

/** 文件/环境变量恢复的聚合结果；单个路径失败记录在 errors 中。 */
export type ApplySnapshotResult = {
  filesRestored: number
  filesSkipped: number
  envVariablesRestored: number
  errors: Array<{ path: string; error: string }>
}

/**
 * 全量或部分恢复快照中的文件，可选恢复环境变量
 */
export async function applySnapshot(options: ApplySnapshotOptions): Promise<ApplySnapshotResult> {
  const snapshot = await loadSnapshot(options.baseDir, options.snapshotId)
  const objectsDir = join(options.baseDir, 'objects')
  const snapshotDirectories = snapshot.directories ?? {}
  const snapshotSymlinks = snapshot.symlinks ?? {}
  const snapshotFilePaths = Object.keys(snapshot.files)
  const snapshotDirectoryPaths = Object.keys(snapshotDirectories)
  const snapshotSymlinkPaths = Object.keys(snapshotSymlinks)
  const pathSeparator = process.platform === 'win32' ? '\\' : '/'
  const currentPlatform = (process.platform === 'win32' ? 'win32' : 'darwin') as AppPlatform

  /**
   * 在已排序的绝对路径数组中二分查找 rootPath 的后代。
   * 只做前缀匹配而不遍历整棵快照，适合 partial 模式指定的深层目录。
   */
  function collectDescendants(sortedPaths: string[], rootPath: string): string[] {
    const normalizedRoot = resolve(rootPath)
    const prefix = `${normalizedRoot}${pathSeparator}`
    let lo = 0
    let hi = sortedPaths.length
    while (lo < hi) {
      const mid = (lo + hi) >>> 1
      if (sortedPaths[mid] < prefix) lo = mid + 1
      else hi = mid
    }
    const matches: string[] = []
    while (lo < sortedPaths.length && sortedPaths[lo].startsWith(prefix)) {
      matches.push(sortedPaths[lo])
      lo++
    }
    return matches
  }

  // 确定要恢复的文件列表
  let filesToRestore: string[]
  let directoriesToRestore: string[]
  let symlinksToRestore: string[]
  const result: ApplySnapshotResult = {
    filesRestored: 0,
    filesSkipped: 0,
    envVariablesRestored: 0,
    errors: [],
  }

  if (options.mode === 'full') {
    filesToRestore = snapshotFilePaths
    directoriesToRestore = snapshotDirectoryPaths
    symlinksToRestore = snapshotSymlinkPaths
  } else {
    // partial：请求路径的精确项及其所有后代都恢复到集合中；
    // 不在快照中的请求项计为 skipped，但不会报错。
    const sortedDirPaths = [...snapshotDirectoryPaths].map((p) => resolve(p)).sort()
    const sortedSymlinkPaths = [...snapshotSymlinkPaths].map((p) => resolve(p)).sort()
    const sortedFilePaths = [...snapshotFilePaths].map((p) => resolve(p)).sort()

    const matchedTargets = new Set<string>()
    const fileSet = new Set<string>()
    const directorySet = new Set<string>()
    const symlinkSet = new Set<string>()

    for (const requestedPath of options.filePaths ?? []) {
      if (requestedPath in snapshot.files) {
        fileSet.add(requestedPath)
        matchedTargets.add(requestedPath)
      }

      if (requestedPath in snapshotDirectories) {
        directorySet.add(requestedPath)
        matchedTargets.add(requestedPath)
      }

      if (requestedPath in snapshotSymlinks) {
        symlinkSet.add(requestedPath)
        matchedTargets.add(requestedPath)
      }

      for (const dirPath of collectDescendants(sortedDirPaths, requestedPath)) {
        directorySet.add(dirPath)
        matchedTargets.add(requestedPath)
      }

      for (const slPath of collectDescendants(sortedSymlinkPaths, requestedPath)) {
        symlinkSet.add(slPath)
        matchedTargets.add(requestedPath)
      }

      for (const fPath of collectDescendants(sortedFilePaths, requestedPath)) {
        fileSet.add(fPath)
        matchedTargets.add(requestedPath)
      }
    }

    filesToRestore = Array.from(fileSet)
    directoriesToRestore = Array.from(directorySet)
    symlinksToRestore = Array.from(symlinkSet)

    const skippedCount = (options.filePaths ?? []).filter(
      (path) => !matchedTargets.has(path),
    ).length
    if (skippedCount > 0) {
      // partial 模式下，filePaths 中不在快照里的路径计为 skipped
      result.filesSkipped += skippedCount
    }
  }

  directoriesToRestore = directoriesToRestore.sort((a, b) => a.length - b.length)
  symlinksToRestore = symlinksToRestore.sort((a, b) => a.length - b.length)

  /**
   * 如果现有路径类型与快照期望冲突（文件变目录等），先删除它；
   * 删除失败时保留原错误，由外层决定是否提权重试。
   */
  async function removeConflictingPath(
    targetPath: string,
    shouldRemove: (stats: Awaited<ReturnType<typeof lstat>>) => boolean,
  ) {
    try {
      const targetStats = await lstat(targetPath)
      if (shouldRemove(targetStats)) {
        await removePathWithElevation(targetPath, currentPlatform, options.allowElevation)
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return
      }
      throw error
    }
  }

  for (const directoryPath of directoriesToRestore) {
    const directoryEntry = snapshotDirectories[directoryPath]
    if (!directoryEntry) {
      continue
    }

    try {
      await removeConflictingPath(directoryPath, (targetStats) => !targetStats.isDirectory())
      await mkdir(directoryPath, { recursive: true })
      if (process.platform !== 'win32') {
        await chmod(directoryPath, directoryEntry.mode)
      }
    } catch (error) {
      if (options.allowElevation && isPermissionError(error)) {
        try {
          await executePlatformCommand(
            buildEnsureDirectoryCommand(directoryPath, currentPlatform, directoryEntry.mode),
            currentPlatform,
            { elevated: true, timeoutMs: 60_000 },
          )
          continue
        } catch (elevatedError) {
          result.errors.push({
            path: directoryPath,
            error: elevatedError instanceof Error ? elevatedError.message : String(elevatedError),
          })
          continue
        }
      }

      result.errors.push({
        path: directoryPath,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }

  for (const symlinkPath of symlinksToRestore) {
    const symlinkEntry = snapshotSymlinks[symlinkPath]
    if (!symlinkEntry) {
      result.filesSkipped++
      continue
    }

    try {
      // 先确保父目录存在并删除旧链接；否则 symlink() 会因路径已占用而失败。
      await mkdir(dirname(symlinkPath), { recursive: true })
      await removeConflictingPath(symlinkPath, () => true)
      await symlink(symlinkEntry.target, symlinkPath, symlinkEntry.type)
      result.filesRestored++
    } catch (error) {
      if (options.allowElevation && currentPlatform === 'darwin' && isPermissionError(error)) {
        try {
          const quoted = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`
          await executePlatformCommand(
            `mkdir -p ${quoted(dirname(symlinkPath))} && ${buildRemovePathCommand(symlinkPath, currentPlatform)} && ln -s ${quoted(symlinkEntry.target)} ${quoted(symlinkPath)}`,
            currentPlatform,
            { elevated: true },
          )
          result.filesRestored++
          continue
        } catch (elevatedError) {
          result.errors.push({ path: symlinkPath, error: String(elevatedError) })
          continue
        }
      }
      result.errors.push({
        path: symlinkPath,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }

  const pendingFiles = [...filesToRestore]
  const maxRestoreWorkers = 8
  const restoreWorkerCount = Math.min(maxRestoreWorkers, Math.max(1, pendingFiles.length))

  await Promise.all(
    // 文件恢复采用有限并发；每个 worker 独立处理错误，最终汇总到 result.errors。
    Array.from({ length: restoreWorkerCount }, async () => {
      while (pendingFiles.length > 0) {
        const filePath = pendingFiles.pop()
        if (!filePath) return

        const fileEntry = snapshot.files[filePath]
        if (!fileEntry) {
          result.filesSkipped++
          continue
        }

        try {
          const content = await loadObject(objectsDir, fileEntry.hash)
          await removeConflictingPath(filePath, (targetStats) => !targetStats.isFile())
          await mkdir(dirname(filePath), { recursive: true })
          await writeFile(filePath, content)
          if (process.platform !== 'win32') {
            await chmod(filePath, fileEntry.mode)
          }
          result.filesRestored++
        } catch (error) {
          if (options.allowElevation && isPermissionError(error)) {
            try {
              const content = await loadObject(objectsDir, fileEntry.hash)
              await restoreFileWithElevation(filePath, content, fileEntry.mode, currentPlatform)
              result.filesRestored++
              continue
            } catch (elevatedError) {
              result.errors.push({
                path: filePath,
                error:
                  elevatedError instanceof Error ? elevatedError.message : String(elevatedError),
              })
              continue
            }
          }

          result.errors.push({
            path: filePath,
            error: error instanceof Error ? error.message : String(error),
          })
        }
      }
    }),
  )

  if (options.restoreEnv) {
    try {
      result.envVariablesRestored = await restoreEnvironment(
        snapshot.environment,
        snapshot.metadata.platform,
      )
    } catch (error) {
      result.errors.push({
        path: 'environment',
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }

  return result
}

/**
 * 将环境变量恢复到快照记录的精确状态。
 *
 * 先同步当前进程环境（当前会话立即生效），Windows 再恢复用户级注册表。
 * 用户级变量必须逐个比较值和类型；`ExpandString` 与普通字符串值相同但类型不同
 * 也要重写。返回的是发生变化的变量数量，而不是变量总数。
 */
export async function restoreEnvironment(
  environment: Snapshot['environment'],
  platform: AppPlatform,
): Promise<number> {
  const nextEnvironment = {
    ...environment.variables,
    PATH: environment.path.join(getPathDelimiter(platform)),
  }

  let restoredCount = 0
  const currentKeys = new Set(Object.keys(process.env))
  for (const key of currentKeys) {
    // 快照中不存在的当前变量需要删除，否则安装时新增的变量会残留。
    if (!(key in nextEnvironment)) {
      delete process.env[key]
      restoredCount++
    }
  }

  for (const [key, value] of Object.entries(nextEnvironment)) {
    if (process.env[key] !== value) {
      process.env[key] = value
      restoredCount++
    }
  }

  if (platform !== 'win32' || !environment.userVariables) {
    return restoredCount
  }

  const current = await loadWindowsUserEnvironment()
  const currentUserVariables = current.variables
  let userEnvironmentChanged = false
  for (const key of Object.keys(currentUserVariables)) {
    if (!(key in environment.userVariables)) {
      await execFileAsync('powershell', [
        '-NoProfile',
        '-ExecutionPolicy',
        'Bypass',
        '-Command',
        `[Environment]::SetEnvironmentVariable('${key.replace(/'/g, "''")}', $null, 'User')`,
      ])
      restoredCount++
      userEnvironmentChanged = true
    }
  }

  for (const [key, value] of Object.entries(environment.userVariables)) {
    const kind = environment.userVariableKinds?.[key]
    if (currentUserVariables[key] === value && (!kind || current.kinds[key] === kind)) {
      // 值相同但注册表类型不同（ExpandString vs String）也必须修正。
      continue
    }
    await execFileAsync('powershell', [
      '-NoProfile',
      '-ExecutionPolicy',
      'Bypass',
      '-Command',
      kind
        ? `$ErrorActionPreference='Stop'; $key=[Microsoft.Win32.Registry]::CurrentUser.CreateSubKey('Environment'); try { $key.SetValue('${key.replace(/'/g, "''")}', '${value.replace(/'/g, "''")}', [Microsoft.Win32.RegistryValueKind]::${kind}) } finally { $key.Close() }`
        : `[Environment]::SetEnvironmentVariable('${key.replace(/'/g, "''")}', '${value.replace(/'/g, "''")}', 'User')`,
    ])
    restoredCount++
    userEnvironmentChanged = true
  }

  if (userEnvironmentChanged)
    // 仅用于广播 WM_SETTINGCHANGE；脚本本身不写入任何变量。
    await execFileAsync('powershell', [
      '-NoProfile',
      '-ExecutionPolicy',
      'Bypass',
      '-Command',
      buildWindowsUserEnvScript([]),
    ])

  return restoredCount
}

/** 删除“快照中不存在”的新增内容后的统计与错误。 */
export type ReconcileSnapshotStateResult = {
  directoriesRemoved: number
  errors: Array<{ path: string; error: string }>
}

/**
 * 将若干根目录协调为快照时的精确状态。
 *
 * 与 applySnapshot 互补：apply 负责“补回快照里有的内容”，本函数负责
 * “删除快照里没有的内容”。它只遍历调用方允许的根目录，遇到快照中记录的
 * 目录/文件/链接或其祖先即保留，避免把快照之后的用户新增内容误删到根外。
 */
export async function reconcileSnapshotState(options: {
  baseDir: string
  snapshotId: string
  paths?: string[]
  allowElevation?: boolean
}): Promise<ReconcileSnapshotStateResult> {
  const snapshot = await loadSnapshot(options.baseDir, options.snapshotId)
  const snapshotDirectories = new Set(
    Object.keys(snapshot.directories ?? {}).map((entry) => resolve(entry)),
  )
  const snapshotFiles = new Set(Object.keys(snapshot.files).map((entry) => resolve(entry)))
  const snapshotSymlinks = new Set(
    Object.keys(snapshot.symlinks ?? {}).map((entry) => resolve(entry)),
  )
  const sortedSnapshotPaths = [...snapshotDirectories, ...snapshotFiles, ...snapshotSymlinks].sort()
  const roots = uniqueStrings(
    (options.paths && options.paths.length > 0 ? options.paths : snapshot.trackedPaths).map(
      (entry) => resolve(entry),
    ),
  )
  const pathSeparator = process.platform === 'win32' ? '\\' : '/'
  const currentPlatform = (process.platform === 'win32' ? 'win32' : 'darwin') as AppPlatform
  const result: ReconcileSnapshotStateResult = {
    directoriesRemoved: 0,
    errors: [],
  }

  /** 判断规范化路径是否在快照的文件、目录或符号链接集合中。 */
  function snapshotContainsPath(targetPath: string): boolean {
    return (
      snapshotDirectories.has(targetPath) ||
      snapshotFiles.has(targetPath) ||
      snapshotSymlinks.has(targetPath)
    )
  }

  /** 用有序数组二分查找判断某目录是否还有快照后代。 */
  function snapshotHasDescendant(targetPath: string): boolean {
    // 二分查找判断排序后的快照路径中是否存在该目录后代，
    // 避免对每个目录递归扫描完整快照路径数组。
    const prefix = `${targetPath}${pathSeparator}`
    let lo = 0
    let hi = sortedSnapshotPaths.length
    while (lo < hi) {
      const mid = (lo + hi) >>> 1
      if (sortedSnapshotPaths[mid] < prefix) lo = mid + 1
      else hi = mid
    }
    return lo < sortedSnapshotPaths.length && sortedSnapshotPaths[lo].startsWith(prefix)
  }

  /**
   * 递归删除快照中不存在的新增路径。
   *
   * 失败只记录到结果而不中断其余路径；Windows 的临时权限错误会尝试提权。
   */
  async function prunePath(targetPath: string): Promise<void> {
    let targetStats
    try {
      targetStats = await lstat(targetPath)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return
      }
      // Windows 上最近执行过的 .exe 可能在 lstat 阶段暂时返回 EPERM。
      // 此时直接尝试删除；如果文件本来就已不存在，也属于可接受结果。
      if (isPermissionError(error) && process.platform === 'win32') {
        try {
          await removePathWithElevation(targetPath, currentPlatform, options.allowElevation)
        } catch {
          // 忽略单条失败：文件可能已经消失，或者确实无法移除。
        }
        return
      }
      result.errors.push({
        path: targetPath,
        error: error instanceof Error ? error.message : String(error),
      })
      return
    }

    const normalizedPath = resolve(targetPath)
    const shouldKeep = snapshotContainsPath(normalizedPath) || snapshotHasDescendant(normalizedPath)
    if (!shouldKeep) {
      // 路径及其后代都不在快照中，视为安装/清理后新增，可整体删除。
      try {
        await removePathWithElevation(targetPath, currentPlatform, options.allowElevation)
        if (targetStats.isDirectory()) {
          result.directoriesRemoved++
        }
      } catch (error) {
        result.errors.push({
          path: targetPath,
          error: error instanceof Error ? error.message : String(error),
        })
      }
      return
    }

    if (!targetStats.isDirectory()) {
      return
    }

    try {
      // 仍在快照中的目录继续向下检查，只删除新增子项，不删除目录本身。
      const entries = await readdir(targetPath, { withFileTypes: true })
      for (const entry of entries) {
        await prunePath(join(targetPath, entry.name))
      }
    } catch (error) {
      result.errors.push({
        path: targetPath,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }

  for (const rootPath of roots) {
    await prunePath(rootPath)
  }

  return result
}

/**
 * 从对象存储恢复 shell 配置文件。
 *
 * 快照中存在的 profile 直接覆盖；快照时不存在但后来出现的 profile 只删除
 * EnvSetup 托管块和 bash 引导行，保留用户之后新增的内容。空文件会在清理后移除。
 */
export async function restoreShellConfigs(
  baseDir: string,
  shellConfigs: Snapshot['shellConfigs'],
  options: { allowElevation?: boolean; platform?: AppPlatform; missingPaths?: string[] } = {},
): Promise<number> {
  const objectsDir = join(baseDir, 'objects')
  const currentPlatform =
    options.platform ?? ((process.platform === 'win32' ? 'win32' : 'darwin') as AppPlatform)
  let count = 0
  const errors: string[] = []

  for (const [configPath, config] of Object.entries(shellConfigs)) {
    try {
      const content = await loadObject(objectsDir, config.hash)
      await mkdir(dirname(configPath), { recursive: true })
      await writeFile(configPath, content)
      if (currentPlatform !== 'win32' && config.mode !== undefined)
        await chmod(configPath, config.mode)
      count++
    } catch (error) {
      if (options.allowElevation && isPermissionError(error)) {
        try {
          const content = await loadObject(objectsDir, config.hash)
          await restoreFileWithElevation(configPath, content, config.mode, currentPlatform)
          count++
        } catch (elevatedError) {
          errors.push(`${configPath}: ${String(elevatedError)}`)
        }
      } else errors.push(`${configPath}: ${String(error)}`)
    }
  }

  for (const configPath of options.missingPaths ?? []) {
    if (configPath in shellConfigs) continue
    try {
      const current = await readFile(configPath, 'utf8')
      // 保留快照后用户自行添加的配置，只撤销本应用写入的块及登录 shell 引导行。
      const restored = removeEnvsetupBlocks(current)
        .split('\n')
        .filter((line) => !isBashProfileSourceLine(line))
        .join('\n')
      if (!restored.trim()) await rm(configPath)
      else if (restored !== current) await writeFile(configPath, restored)
      count++
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
        errors.push(`${configPath}: ${String(error)}`)
    }
  }

  if (errors.length) throw new Error(`Shell configuration restore failed:\n${errors.join('\n')}`)

  return count
}
