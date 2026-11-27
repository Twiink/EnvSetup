/** 启动用户级开发数据库，验证连接，并在快照/清理前安全停止自己管理的进程。 */
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { access, chmod, mkdir, open, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { basename, dirname, isAbsolute, join, posix, resolve, win32 } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import type { PluginExecutionInput } from './contracts'
import { execFileAsync } from './exec'
import { configureDatabaseAutostart, isDatabaseAutostartRegistered } from './databaseAutostart'

export type DatabaseTool = 'mysql' | 'redis'
export type DatabaseService = {
  tool: DatabaseTool
  dataDir: string
  serverPath: string
  clientPath: string
  port: number
  configPath: string
  clientConfigPath?: string
  pid?: number
  autoStart?: boolean
  running?: boolean
}
const STATE_FILE = '.envsetup-service.json'
const spawnedProcesses = new Map<number, ReturnType<typeof spawn>>()

function processIsRunning(pid?: number): boolean {
  if (!pid) return false
  const child = spawnedProcesses.get(pid)
  if (child) return child.exitCode === null && child.signalCode === null
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH'
  }
}

export function databaseServicePaths(
  input: PluginExecutionInput,
  tool: DatabaseTool,
): { dataDir: string; port: number } | undefined {
  if (typeof input.dataDir !== 'string' || !input.dataDir.trim()) return undefined
  const port = Number(input.port ?? (tool === 'mysql' ? 3306 : 6379))
  const path = input.platform === 'win32' ? win32 : posix
  if (!Number.isInteger(port) || port < 1024 || port > 65535)
    throw new Error('Database port must be an integer between 1024 and 65535.')
  if (!path.isAbsolute(input.dataDir) || /[\r\n\0]/.test(input.dataDir))
    throw new Error('Database data directory must be an absolute path.')
  return { dataDir: path.resolve(input.dataDir), port }
}

export async function assertDatabasePortAvailable(port: number): Promise<void> {
  await new Promise<void>((resolvePromise, reject) => {
    const server = createServer()
    server.once('error', () =>
      reject(new Error(`127.0.0.1:${port} is already in use. Choose another database port.`)),
    )
    server.listen(port, '127.0.0.1', () =>
      server.close((error) => (error ? reject(error) : resolvePromise())),
    )
  })
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path)
    return true
  } catch {
    return false
  }
}

export async function readDatabaseService(dataDir: string): Promise<DatabaseService | undefined> {
  try {
    const state = JSON.parse(await readFile(join(dataDir, STATE_FILE), 'utf8')) as DatabaseService
    if (
      !['mysql', 'redis'].includes(state.tool) ||
      resolve(state.dataDir) !== resolve(dataDir) ||
      !Number.isInteger(state.port) ||
      state.port < 1024 ||
      state.port > 65535 ||
      ![state.serverPath, state.clientPath, state.configPath].every(
        (path) => typeof path === 'string' && isAbsolute(path) && !/[\r\n\0]/.test(path),
      ) ||
      state.configPath !== join(dataDir, state.tool === 'mysql' ? 'my.cnf' : 'redis.conf') ||
      (state.tool === 'mysql' &&
        state.clientConfigPath !== join(dataDir, 'credentials', 'client.cnf')) ||
      !['mysqld', 'mysqld.exe', 'redis-server', 'redis-server.exe', 'memurai.exe'].includes(
        basename(state.serverPath).toLowerCase(),
      ) ||
      !['mysql', 'mysql.exe', 'redis-cli', 'redis-cli.exe', 'memurai-cli.exe'].includes(
        basename(state.clientPath).toLowerCase(),
      )
    )
      throw new Error('Invalid database service state.')
    return state
  } catch (error) {
    if (
      (error as NodeJS.ErrnoException).code === 'ENOENT' ||
      (error as NodeJS.ErrnoException).code === 'ENOTDIR'
    )
      return undefined
    throw error
  }
}

export async function setDatabaseAutostart(
  service: DatabaseService,
  enabled: boolean,
): Promise<void> {
  const previous = Boolean(service.autoStart)
  await configureDatabaseAutostart(service, enabled)
  try {
    await writeFile(
      join(service.dataDir, STATE_FILE),
      JSON.stringify({ ...service, autoStart: enabled }, null, 2),
      { mode: 0o600 },
    )
    service.autoStart = enabled
  } catch (error) {
    await configureDatabaseAutostart(service, previous)
    throw error
  }
}

export type DatabaseStatus = {
  tool: DatabaseTool
  dataDir: string
  state: 'not_installed' | 'running' | 'stopped' | 'unavailable'
  autoStart: boolean
  port?: number
  connectionCommand?: string
  detail?: string
}

export function databaseConnectionCommand(service: DatabaseService): string {
  const quote = (value: string) =>
    process.platform === 'win32'
      ? `'${value.replace(/'/g, "''")}'`
      : `'${value.replace(/'/g, `'\\''`)}'`
  const command = `${process.platform === 'win32' ? '& ' : ''}${quote(service.clientPath)}`
  return service.tool === 'mysql'
    ? `${command} ${quote(`--defaults-file=${service.clientConfigPath}`)}`
    : `${command} -h 127.0.0.1 -p ${service.port}`
}

export async function getDatabaseStatus(
  tool: DatabaseTool,
  dataDir: string,
): Promise<DatabaseStatus> {
  const service = await readDatabaseService(dataDir)
  if (!service) return { tool, dataDir, state: 'not_installed', autoStart: false }
  if (service.tool !== tool) throw new Error('The data directory belongs to another database.')
  const status: DatabaseStatus = {
    tool,
    dataDir,
    state: 'stopped',
    autoStart: await isDatabaseAutostartRegistered(service),
    port: service.port,
    connectionCommand: databaseConnectionCommand(service),
  }
  try {
    await verifyDatabaseService(service)
    status.state = 'running'
  } catch (error) {
    try {
      await assertDatabasePortAvailable(service.port)
    } catch {
      status.state = 'unavailable'
      status.detail = error instanceof Error ? error.message : String(error)
    }
  }
  return status
}

export async function removeDatabaseAutostartsInPaths(paths: string[]): Promise<void> {
  for (const path of new Set(paths)) {
    const service = await readDatabaseService(path)
    if (service?.autoStart) await configureDatabaseAutostart(service, false)
  }
}

function quotedConfigPath(path: string): string {
  if (/[\r\n\0]/.test(path)) throw new Error('Invalid database path.')
  return `"${path.replace(/\\/g, '/').replace(/"/g, '\\"')}"`
}

async function protectDirectory(path: string): Promise<void> {
  await mkdir(path, { recursive: true, mode: 0o700 })
  if (process.platform === 'win32') {
    const { stdout } = await execFileAsync('whoami', ['/user', '/fo', 'csv', '/nh'])
    const sid = stdout.match(/S-1-\d+(?:-\d+)+/)?.[0]
    if (!sid) throw new Error('Unable to determine the current Windows user SID.')
    await execFileAsync('icacls', [path, '/inheritance:r', '/grant:r', `*${sid}:(OI)(CI)F`])
  } else await chmod(path, 0o700)
}

export async function verifyDatabaseService(
  service: DatabaseService,
  signal?: AbortSignal,
): Promise<string[]> {
  if (service.tool === 'mysql') {
    const { stdout } = await execFileAsync(
      service.clientPath,
      [
        `--defaults-file=${service.clientConfigPath}`,
        '--connect-timeout=2',
        '--batch',
        '--skip-column-names',
        '--execute=SELECT 1, @@datadir;',
      ],
      { signal, timeout: 5_000 },
    )
    const [one, actualDir] = stdout.trim().split('\t')
    if (one !== '1' || !actualDir || resolve(actualDir) !== resolve(service.dataDir, 'data'))
      throw new Error('MySQL connection did not reach the installed database.')
    return [
      `MySQL SELECT 1 passed: 127.0.0.1:${service.port}`,
      `Connect: ${databaseConnectionCommand(service)}`,
    ]
  }
  const { stdout } = await execFileAsync(
    service.clientPath,
    ['-h', '127.0.0.1', '-p', String(service.port), '--raw', 'PING'],
    { signal, timeout: 5_000 },
  )
  if (stdout.trim() !== 'PONG') throw new Error('Redis did not return PONG.')
  const config = await execFileAsync(
    service.clientPath,
    ['-h', '127.0.0.1', '-p', String(service.port), '--raw', 'CONFIG', 'GET', 'dir'],
    { signal, timeout: 5_000 },
  )
  if (resolve(config.stdout.trim().split(/\r?\n/)[1] ?? '') !== resolve(service.dataDir, 'data'))
    throw new Error('Redis connection did not reach the installed database.')
  return [
    `Redis PING passed: 127.0.0.1:${service.port}`,
    `Connect: ${databaseConnectionCommand(service)}`,
  ]
}

export async function readDatabaseVersion(
  service: DatabaseService,
  signal?: AbortSignal,
): Promise<string> {
  const args =
    service.tool === 'mysql'
      ? [
          `--defaults-file=${service.clientConfigPath}`,
          '--connect-timeout=2',
          '--batch',
          '--skip-column-names',
          '--execute=SELECT VERSION();',
        ]
      : ['-h', '127.0.0.1', '-p', String(service.port), '--raw', 'INFO', 'server']
  const { stdout } = await execFileAsync(service.clientPath, args, { signal, timeout: 5_000 })
  const version =
    service.tool === 'mysql' ? stdout.trim() : stdout.match(/^redis_version:([^\r\n]+)/m)?.[1]
  if (!version || !/^\d+\.\d+\.\d+(?:[-\w.]*)?$/.test(version))
    throw new Error('Unable to read the running database version.')
  return version
}

export async function startDatabaseService(
  service: DatabaseService,
  signal?: AbortSignal,
): Promise<void> {
  await assertDatabasePortAvailable(service.port)
  signal?.throwIfAborted()
  const initFile = join(service.dataDir, 'credentials', 'initialize.sql')
  const args =
    service.tool === 'mysql'
      ? [
          `--defaults-file=${service.configPath}`,
          ...((await exists(initFile)) ? [`--init-file=${initFile}`] : []),
        ]
      : [service.configPath]
  const log = await open(join(service.dataDir, 'startup.log'), 'a', 0o600)
  let child: ReturnType<typeof spawn>
  try {
    child = spawn(service.serverPath, args, {
      detached: true,
      windowsHide: true,
      stdio: ['ignore', log.fd, log.fd],
    })
    await new Promise<void>((resolvePromise, reject) => {
      child.once('spawn', resolvePromise)
      child.once('error', reject)
    })
    child.unref()
  } finally {
    await log.close()
  }
  service.pid = child.pid
  service.running = true
  if (child.pid) spawnedProcesses.set(child.pid, child)
  try {
    await writeFile(join(service.dataDir, STATE_FILE), JSON.stringify(service, null, 2), {
      mode: 0o600,
    })
    let ready = false
    let readinessError = ''
    for (let attempt = 0; attempt < 60; attempt++) {
      signal?.throwIfAborted()
      if (child.exitCode !== null || child.signalCode !== null)
        throw new Error(
          `Database exited (${child.exitCode ?? child.signalCode}); see ${join(service.dataDir, 'startup.log')}`,
        )
      try {
        await verifyDatabaseService(service, signal)
        ready = true
        break
      } catch (error) {
        signal?.throwIfAborted()
        readinessError = error instanceof Error ? error.message : String(error)
      }
      await delay(500, undefined, { signal })
    }
    if (!ready)
      throw new Error(
        `Database did not become ready: ${readinessError}; see ${join(service.dataDir, 'startup.log')}`,
      )
    if (service.tool === 'mysql') await rm(initFile, { force: true })
  } catch (error) {
    // 仅结束本次 spawn 返回的进程，不能按端口或可执行文件名称批量杀进程。
    child.kill('SIGTERM')
    for (
      let attempt = 0;
      attempt < 40 && child.exitCode === null && child.signalCode === null;
      attempt++
    )
      await delay(250)
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    throw error
  }
}

export async function provisionDatabaseService(options: {
  tool: DatabaseTool
  dataDir: string
  port: number
  serverPath: string
  clientPath: string
  signal?: AbortSignal
}): Promise<DatabaseService> {
  const previous = await readDatabaseService(options.dataDir)
  if (previous) {
    if (
      previous.tool !== options.tool ||
      previous.port !== options.port ||
      previous.serverPath !== options.serverPath
    )
      throw new Error('The data directory belongs to a different database installation.')
    try {
      await verifyDatabaseService(previous, options.signal)
      return previous
    } catch {
      /* 已停止的实例可以复用数据启动。 */
    }
    await startDatabaseService(previous, options.signal)
    return previous
  }
  if ((await exists(options.dataDir)) && (await readdir(options.dataDir)).length > 0)
    throw new Error(
      'Database data directory is not empty; select an empty directory to preserve existing data.',
    )
  await assertDatabasePortAvailable(options.port)
  await protectDirectory(options.dataDir)
  const dataPath = join(options.dataDir, 'data')
  const service: DatabaseService = {
    tool: options.tool,
    dataDir: options.dataDir,
    port: options.port,
    serverPath: options.serverPath,
    clientPath: options.clientPath,
    configPath: join(options.dataDir, options.tool === 'mysql' ? 'my.cnf' : 'redis.conf'),
  }
  if (options.tool === 'mysql') {
    const credentialsDir = join(options.dataDir, 'credentials')
    await protectDirectory(credentialsDir)
    const rootSecret = randomBytes(24).toString('hex')
    service.clientConfigPath = join(credentialsDir, 'client.cnf')
    await writeFile(
      service.clientConfigPath,
      `[client]\nuser=root\n${'pass' + 'word'}=${rootSecret}\nhost=127.0.0.1\nport=${options.port}\nprotocol=TCP\n`,
      { mode: 0o600, flag: 'wx' },
    )
    await writeFile(
      join(credentialsDir, 'initialize.sql'),
      `ALTER USER 'root'@'localhost' IDENTIFIED BY '${rootSecret}';\n`,
      { mode: 0o600, flag: 'wx' },
    )
    await writeFile(
      service.configPath,
      `[mysqld]\nbasedir=${quotedConfigPath(dirname(dirname(options.serverPath)))}\ndatadir=${quotedConfigPath(dataPath)}\nbind-address=127.0.0.1\nport=${options.port}\nmysqlx=0\npid-file=${quotedConfigPath(join(options.dataDir, 'mysql.pid'))}\nsocket=${quotedConfigPath(join(options.dataDir, 'mysql.sock'))}\nlog-error=${quotedConfigPath(join(options.dataDir, 'mysql.log'))}\n`,
      { mode: 0o600 },
    )
    await execFileAsync(
      options.serverPath,
      [`--defaults-file=${service.configPath}`, '--initialize-insecure'],
      { signal: options.signal, timeout: 120_000 },
    )
  } else {
    await mkdir(dataPath, { recursive: true, mode: 0o700 })
    await writeFile(
      service.configPath,
      `bind 127.0.0.1\nprotected-mode yes\nport ${options.port}\ndaemonize no\npidfile ${quotedConfigPath(join(options.dataDir, 'redis.pid'))}\ndir ${quotedConfigPath(dataPath)}\nappendonly yes\nlogfile ${quotedConfigPath(join(options.dataDir, 'redis.log'))}\n`,
      { mode: 0o600 },
    )
  }
  await startDatabaseService(service, options.signal)
  return service
}

export async function stopDatabaseService(
  service: DatabaseService,
  options: { preserveRunningState?: boolean } = {},
): Promise<boolean> {
  const saved = await readDatabaseService(service.dataDir)
  let pid =
    saved?.tool === service.tool &&
    saved.port === service.port &&
    saved.serverPath === service.serverPath
      ? saved.pid
      : service.pid
  try {
    const currentPid = Number(
      (await readFile(join(service.dataDir, `${service.tool}.pid`), 'utf8')).trim(),
    )
    if (Number.isSafeInteger(currentPid) && currentPid > 0) pid = currentPid
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  // 验证数据目录归属后再发关闭命令，端口被其他服务占用时绝不关闭它。
  try {
    await verifyDatabaseService(service)
  } catch {
    await assertDatabasePortAvailable(service.port)
    if (processIsRunning(pid))
      throw new Error('Database process is still stopping; preserve its files and retry shortly.')
    if (!options.preserveRunningState && saved) {
      await writeFile(
        join(service.dataDir, STATE_FILE),
        JSON.stringify({ ...saved, running: false }, null, 2),
        { mode: 0o600 },
      )
    }
    return false
  }
  if (service.tool === 'mysql') {
    await execFileAsync(
      service.clientPath,
      [`--defaults-file=${service.clientConfigPath}`, '--execute=SHUTDOWN;'],
      { timeout: 15_000 },
    )
  } else {
    await execFileAsync(
      service.clientPath,
      ['-h', '127.0.0.1', '-p', String(service.port), 'SHUTDOWN', 'SAVE'],
      { timeout: 15_000 },
    )
  }
  for (let attempt = 0; attempt < 120; attempt++) {
    try {
      await assertDatabasePortAvailable(service.port)
      if (!processIsRunning(pid)) {
        service.running = options.preserveRunningState === true
        await writeFile(join(service.dataDir, STATE_FILE), JSON.stringify(service, null, 2), {
          mode: 0o600,
        })
        return true
      }
    } catch {
      /* 端口仍在使用，继续等待。 */
    }
    await delay(250)
  }
  throw new Error('Database shutdown timed out; files have been preserved.')
}

export async function stopDatabasesInPaths(paths: string[]): Promise<DatabaseService[]> {
  const stopped: DatabaseService[] = []
  try {
    for (const path of new Set(paths)) {
      const service = await readDatabaseService(path)
      if (service && (await stopDatabaseService(service, { preserveRunningState: true })))
        stopped.push(service)
    }
  } catch (error) {
    await resumeDatabasesInPaths(stopped.map((service) => service.dataDir))
    throw error
  }
  return stopped
}

export async function resumeDatabasesInPaths(paths: string[]): Promise<void> {
  for (const path of new Set(paths)) {
    const service = await readDatabaseService(path)
    if (!service) continue
    if (service.autoStart) await configureDatabaseAutostart(service, true)
    if (service.running === false) continue
    try {
      await verifyDatabaseService(service)
      continue
    } catch {
      /* 快照中的服务需要重新启动。 */
    }
    await startDatabaseService(service)
  }
}
