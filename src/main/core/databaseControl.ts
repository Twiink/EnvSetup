import { isAbsolute, resolve } from 'node:path'
import {
  getDatabaseStatus,
  readDatabaseService,
  setDatabaseAutostart,
  startDatabaseService,
  stopDatabaseService,
  verifyDatabaseService,
} from './databaseService'
import type { EnvSetupApi } from './contracts'

/**
 * 数据库服务面板的 IPC 命令入口。
 *
 * 渲染层只能操作已经由 EnvSetup 写入服务状态文件的数据目录。这里对目标
 * 做绝对路径和换行/空字符校验，并串行化同一目录的并发操作，避免“停止”和
 * “重启”同时进入服务层造成进程状态竞争。
 */

/** 正在进行操作的规范化数据目录；Windows 路径不区分大小写。 */
const active = new Set<string>()

/** 校验并规范化渲染层传来的数据库目标，拒绝相对路径和命令拼接字符。 */
export function validateDatabaseTarget(payload: unknown): {
  tool: 'mysql' | 'redis'
  dataDir: string
} {
  if (!payload || typeof payload !== 'object') throw new Error('Invalid database target.')
  const { tool, dataDir } = payload as Record<string, unknown>
  if (
    (tool !== 'mysql' && tool !== 'redis') ||
    typeof dataDir !== 'string' ||
    !isAbsolute(dataDir) ||
    /[\r\n\0]/.test(dataDir)
  )
    throw new Error('Invalid database target.')
  return { tool, dataDir: resolve(dataDir) }
}

/**
 * 执行一次受管数据库控制命令。
 *
 * 同一数据目录同时只允许一个操作；所有动作都先确认状态文件归属，再调用
 * 服务层。操作完成后返回最新状态，供面板直接刷新。
 */
export async function controlManagedDatabase(
  payload: Parameters<EnvSetupApi['controlDatabase']>[0],
) {
  const { tool, dataDir } = validateDatabaseTarget(payload)
  if (
    !['start', 'stop', 'restart', 'enable_autostart', 'disable_autostart'].includes(payload.action)
  )
    throw new Error('Invalid database action.')
  if (!['darwin', 'win32', 'linux'].includes(process.platform))
    throw new Error('Database controls support macOS, Windows and Linux only.')
  const key = process.platform === 'win32' ? dataDir.toLowerCase() : dataDir
  if (active.has(key)) throw new Error('A database operation is already running.')
  active.add(key)
  try {
    // 只允许操作状态文件中登记的工具，防止把任意目录伪装成受管数据库。
    const service = await readDatabaseService(dataDir)
    if (!service || service.tool !== tool)
      throw new Error('No matching managed database exists in this directory.')
    if (payload.action.endsWith('_autostart'))
      await setDatabaseAutostart(service, payload.action === 'enable_autostart')
    else {
      // 重启按“先停再探测是否仍在运行，必要时启动”的顺序执行；
      // stop/start 复用同一服务对象，避免状态在两步之间被替换。
      if (payload.action === 'stop' || payload.action === 'restart')
        await stopDatabaseService(service)
      if (payload.action === 'start' || payload.action === 'restart') {
        let running = false
        try {
          // 端口可能仍由外部进程占用；仅当服务自身验证通过时才跳过启动。
          await verifyDatabaseService(service)
          running = true
        } catch {
          /* 启动时再检查端口归属。 */
        }
        if (!running) await startDatabaseService(service)
      }
    }
    return await getDatabaseStatus(tool, dataDir)
  } finally {
    active.delete(key)
  }
}
