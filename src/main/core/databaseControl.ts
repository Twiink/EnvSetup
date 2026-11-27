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

const active = new Set<string>()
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

export async function controlManagedDatabase(
  payload: Parameters<EnvSetupApi['controlDatabase']>[0],
) {
  const { tool, dataDir } = validateDatabaseTarget(payload)
  if (
    !['start', 'stop', 'restart', 'enable_autostart', 'disable_autostart'].includes(payload.action)
  )
    throw new Error('Invalid database action.')
  if (process.platform !== 'darwin' && process.platform !== 'win32')
    throw new Error('Database controls support macOS and Windows only.')
  const key = process.platform === 'win32' ? dataDir.toLowerCase() : dataDir
  if (active.has(key)) throw new Error('A database operation is already running.')
  active.add(key)
  try {
    const service = await readDatabaseService(dataDir)
    if (!service || service.tool !== tool)
      throw new Error('No matching managed database exists in this directory.')
    if (payload.action.endsWith('_autostart'))
      await setDatabaseAutostart(service, payload.action === 'enable_autostart')
    else {
      if (payload.action === 'stop' || payload.action === 'restart')
        await stopDatabaseService(service)
      if (payload.action === 'start' || payload.action === 'restart') {
        let running = false
        try {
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
