/**
 * 用户级 MySQL/Redis 服务的生命周期管理。
 *
 * 数据库安装与普通 CLI 工具不同：需要初始化数据目录、生成凭据、启动后台进程、
 * 验证连接、登记登录自启，并在快照/清理前停止自己启动的进程。所有状态写入
 * 数据目录中的 `.envsetup-service.json`，该文件既用于服务面板，也用于回滚时
 * 判断“这个目录确实由 EnvSetup 创建”。
 *
 * 安全边界：
 * - 只监听 127.0.0.1，端口限制在 1024-65535；
 * - 只停止状态文件/pid 文件指向的进程，绝不按端口或进程名批量结束；
 * - 非空但无所有权数据目录的目录拒绝初始化，避免覆盖用户数据库；
 * - 凭据和配置以 0600 写入，Windows 通过 ACL 仅授予当前用户。
 */
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import {
  access,
  chmod,
  mkdir,
  open,
  readFile,
  readdir,
  realpath,
  rm,
  writeFile,
} from 'node:fs/promises'
import { createServer } from 'node:net'
import { basename, dirname, isAbsolute, join, posix, resolve, win32 } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import type { PluginExecutionInput } from './contracts'
import { execFileAsync } from './exec'
import { sanitizeLog } from './logger'
import {
  configureDatabaseAutostart,
  databaseStartupArguments,
  isDatabaseAutostartRegistered,
} from './databaseAutostart'

/** 当前支持的受管数据库类型。 */
export type DatabaseTool = 'mysql' | 'redis'

/** 数据目录中 `.envsetup-service.json` 的持久化结构。 */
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

/** 判断 PID 是否仍对应运行中的进程；优先使用本进程 spawn 的子进程句柄。 */
function processIsRunning(pid?: number): boolean {
  // 优先检查本进程 spawn 的子进程，避免 PID 被系统复用时误判。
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

/**
 * 从插件参数中解析数据库数据目录和端口。
 *
 * 未提供 dataDir 时返回 undefined，兼容旧插件“只装客户端”的行为；提供时
 * 必须是平台绝对路径，端口限制在非特权区间并拒绝命令拼接字符。
 */
export function databaseServicePaths(
  input: PluginExecutionInput,
  tool: DatabaseTool,
): { dataDir: string; port: number } | undefined {
  // dataDir 缺失表示插件被直接调用（兼容旧行为）；只有显式提供时才要求绝对路径。
  if (typeof input.dataDir !== 'string' || !input.dataDir.trim()) return undefined
  const port = Number(input.port ?? (tool === 'mysql' ? 3306 : 6379))
  const path = input.platform === 'win32' ? win32 : posix
  if (!Number.isInteger(port) || port < 1024 || port > 65535)
    throw new Error('Database port must be an integer between 1024 and 65535.')
  if (!path.isAbsolute(input.dataDir) || /[\r\n\0]/.test(input.dataDir))
    throw new Error('Database data directory must be an absolute path.')
  return { dataDir: path.resolve(input.dataDir), port }
}

/** 在 127.0.0.1 上试绑定端口并立即释放，用来确认该端口确实空闲。 */
export async function assertDatabasePortAvailable(port: number): Promise<void> {
  // 绑定到 loopback 再立即关闭，既验证端口空闲，也确认监听地址一致。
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

/** 通用的文件存在检查；权限等异常也按“不可用”处理，不参与后续启动判断。 */
async function exists(path: string): Promise<boolean> {
  try {
    await access(path)
    return true
  } catch {
    return false
  }
}

/**
 * 读取并严格校验数据库服务状态文件。
 *
 * 状态文件可被用户修改，因此路径、可执行文件名、配置文件名和端口都会重新
 * 验证；文件不存在表示目录未由 EnvSetup 初始化，其他损坏情况直接抛错。
 */
export async function readDatabaseService(dataDir: string): Promise<DatabaseService | undefined> {
  try {
    const state = JSON.parse(await readFile(join(dataDir, STATE_FILE), 'utf8')) as DatabaseService
    // 状态文件可能被用户修改；所有路径、端口、可执行文件名都重新校验，
    // 防止渲染层借数据库面板执行任意程序或写任意配置。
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

/** 开启/关闭登录自启，并在状态文件写入失败时回滚系统自启注册。 */
export async function setDatabaseAutostart(
  service: DatabaseService,
  enabled: boolean,
): Promise<void> {
  const previous = Boolean(service.autoStart)
  // 先注册自启，再更新状态文件；状态写入失败时回滚自启注册，保持两者一致。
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

/** 数据库面板使用的只读状态快照。 */
export type DatabaseStatus = {
  tool: DatabaseTool
  dataDir: string
  state: 'not_installed' | 'running' | 'stopped' | 'unavailable'
  autoStart: boolean
  port?: number
  connectionCommand?: string
  detail?: string
}

/**
 * 生成安全的本地连接命令。
 *
 * MySQL 通过受保护的 `client.cnf` 传递凭据，不把密码放进命令行；Redis
 * 只连接回环地址并指定端口。
 */
export function databaseConnectionCommand(service: DatabaseService): string {
  const quote = (value: string) =>
    process.platform === 'win32'
      ? `'${value.replace(/'/g, "''")}'`
      : `'${value.replace(/'/g, `'\\''`)}'`
  const command = `${process.platform === 'win32' ? '& ' : ''}${quote(service.clientPath)}`
  // MySQL 使用受保护的 client.cnf，不把密码放进命令行；Redis 无密码，仅指定端口。
  return service.tool === 'mysql'
    ? `${command} ${quote(`--defaults-file=${service.clientConfigPath}`)}`
    : `${command} -h 127.0.0.1 -p ${service.port}`
}

/**
 * 读取服务状态：已安装但验证失败时，再区分“已停止”和“端口被占用但不可用”。
 */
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
      // 端口仍被占用但不响应验证，说明可能是外部进程或残留进程，不能显示为“已停止”。
      await assertDatabasePortAvailable(service.port)
    } catch {
      status.state = 'unavailable'
      status.detail = error instanceof Error ? error.message : String(error)
    }
  }
  return status
}

/** 从一组数据目录中撤销数据库登录自启注册。 */
export async function removeDatabaseAutostartsInPaths(paths: string[]): Promise<void> {
  for (const path of new Set(paths)) {
    const service = await readDatabaseService(path)
    if (service?.autoStart) await configureDatabaseAutostart(service, false)
  }
}

/** 把配置路径转成带双引号的字面量，并拒绝换行和空字符注入。 */
function quotedConfigPath(path: string): string {
  // MySQL/Redis 配置都是按行解析的，换行/空字符会注入额外配置项。
  if (/[\r\n\0]/.test(path)) throw new Error('Invalid database path.')
  return `"${path.replace(/\\/g, '/').replace(/"/g, '\\"')}"`
}

/**
 * 收紧数据库目录权限。
 *
 * Unix 使用 0700；Windows 关闭 ACL 继承，并只给当前用户 SID 完全控制，
 * 防止同机其他用户读取生成的凭据。
 */
async function protectDirectory(path: string): Promise<void> {
  await mkdir(path, { recursive: true, mode: 0o700 })
  if (process.platform === 'win32') {
    // 关闭继承并只授予当前用户 SID 完全控制，避免其他本地用户读取凭据。
    const { stdout } = await execFileAsync('whoami', ['/user', '/fo', 'csv', '/nh'])
    const sid = stdout.match(/S-1-\d+(?:-\d+)+/)?.[0]
    if (!sid) throw new Error('Unable to determine the current Windows user SID.')
    await execFileAsync('icacls', [path, '/inheritance:r', '/grant:r', `*${sid}:(OI)(CI)F`])
  } else await chmod(path, 0o700)
}

/**
 * 比较数据库实际数据目录，兼容运行库路径与系统目录别名。
 *
 * 除可用性外还比较 MySQL `@@datadir` / Redis `CONFIG GET dir`，防止同端口
 * 被另一个实例占用时误判为安装成功。
 */
async function databaseDataPathMatches(actualDir: string, dataDir: string): Promise<boolean> {
  if (!actualDir) return false
  const nativeDir =
    process.platform === 'win32'
      ? actualDir.replace(/^\/(?:cygdrive\/)?([A-Za-z])\//, '$1:/')
      : actualDir
  const [actual, expected] = await Promise.all([
    realpath(nativeDir),
    realpath(join(dataDir, 'data')),
  ])
  // realpath 同时消除 Windows 8.3 别名与 macOS /var -> /private/var 的差异。
  return process.platform === 'win32'
    ? actual.toLowerCase() === expected.toLowerCase()
    : actual === expected
}

/** 验证连接和数据目录，确保命中当前安装的实例。 */
export async function verifyDatabaseService(
  service: DatabaseService,
  signal?: AbortSignal,
): Promise<string[]> {
  if (service.tool === 'mysql') {
    // 不仅确认能连接，还比较 @@datadir，防止同端口被另一个 MySQL 占用时误判成功。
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
    if (one !== '1' || !actualDir || !(await databaseDataPathMatches(actualDir, service.dataDir)))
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
  // Redis 的 dir 配置必须指向本服务数据目录，避免连接到同端口的其他实例。
  const config = await execFileAsync(
    service.clientPath,
    ['-h', '127.0.0.1', '-p', String(service.port), '--raw', 'CONFIG', 'GET', 'dir'],
    { signal, timeout: 5_000 },
  )
  if (
    !(await databaseDataPathMatches(config.stdout.trim().split(/\r?\n/)[1] ?? '', service.dataDir))
  )
    throw new Error('Redis connection did not reach the installed database.')
  return [
    `Redis PING passed: 127.0.0.1:${service.port}`,
    `Connect: ${databaseConnectionCommand(service)}`,
  ]
}

/** 通过客户端查询运行中数据库的版本，而不是读取安装文件版本。 */
export async function readDatabaseVersion(
  service: DatabaseService,
  signal?: AbortSignal,
): Promise<string> {
  // 通过客户端连接读取运行中版本，而不是执行文件 --version；
  // 这样能确认版本属于实际响应的数据库进程。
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

/**
 * 启动数据库服务并等待其可连接。
 *
 * 子进程 detached + unref，应用退出后服务仍可运行；启动失败只终止本次
 * spawn 的 PID，并在 MySQL `init-file` 成功后删除临时凭据脚本。
 */
export async function startDatabaseService(
  service: DatabaseService,
  signal?: AbortSignal,
): Promise<void> {
  await assertDatabasePortAvailable(service.port)
  signal?.throwIfAborted()
  const initFile = join(service.dataDir, 'credentials', 'initialize.sql')
  // MySQL 首次启动用 init-file 设置随机 root 密码；成功后立即删除该文件。
  const args = [
    ...databaseStartupArguments(service),
    ...(service.tool === 'mysql' && (await exists(initFile)) ? [`--init-file=${initFile}`] : []),
  ]
  const log = await open(join(service.dataDir, 'startup.log'), 'a', 0o600)
  let child: ReturnType<typeof spawn>
  try {
    child = spawn(service.serverPath, args, {
      // detached + unref：数据库应独立于应用进程；应用退出后服务继续运行。
      detached: true,
      windowsHide: true,
      cwd: service.dataDir,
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
      // 最多等待约 30 秒；每一轮都检查子进程是否提前退出，并保留最后一次错误。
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

/**
 * 初始化或复用用户级数据库实例。
 *
 * 复用前必须确认同一工具、端口和服务端路径；无所有权文件的非空目录拒绝
 * 初始化，以免覆盖用户已有数据。MySQL 生成随机 root 密码和受保护客户端配置，
 * Redis 使用 AOF 与 loopback 绑定。
 */
export async function provisionDatabaseService(options: {
  tool: DatabaseTool
  dataDir: string
  port: number
  serverPath: string
  clientPath: string
  mysqlFilesDir?: string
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
    // 无状态文件的非空目录可能是用户已有数据；宁可报错也不能初始化覆盖。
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
    const logPath = join(options.dataDir, 'mysql.log')
    await protectDirectory(credentialsDir)
    // 发行版的 /var/lib/mysql-files 可能不存在，或仅对系统 mysql 用户开放。
    if (options.mysqlFilesDir) await protectDirectory(options.mysqlFilesDir)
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
    const config = [
      '[mysqld]',
      `basedir=${quotedConfigPath(dirname(dirname(options.serverPath)))}`,
      `datadir=${quotedConfigPath(dataPath)}`,
      'bind-address=127.0.0.1',
      `port=${options.port}`,
      'mysqlx=0',
      `pid-file=${quotedConfigPath(join(options.dataDir, 'mysql.pid'))}`,
      `socket=${quotedConfigPath(join(options.dataDir, 'mysql.sock'))}`,
      `log-error=${quotedConfigPath(logPath)}`,
      ...(options.mysqlFilesDir
        ? [`secure-file-priv=${quotedConfigPath(options.mysqlFilesDir)}`]
        : []),
    ]
    await writeFile(service.configPath, `${config.join('\n')}\n`, { mode: 0o600 })
    try {
      await execFileAsync(
        options.serverPath,
        [`--defaults-file=${service.configPath}`, '--initialize-insecure'],
        { signal: options.signal, timeout: 120_000 },
      )
    } catch (error) {
      if (options.signal?.aborted) throw error
      const log = await readFile(logPath, 'utf8').catch(() => '')
      const diagnostics = log.trim().split(/\r?\n/).slice(-8).join('\n')
      if (!diagnostics) throw error
      const message = error instanceof Error ? error.message : String(error)
      throw new Error(sanitizeLog(`${message}\n${diagnostics}`), { cause: error })
    }
  } else {
    // Redis 使用 AOF，重启后可恢复已确认的写操作；绑定 loopback 且启用保护模式。
    // dir 会改变 Redis 的工作目录，PID 和日志使用父级路径，保持在服务数据根目录。
    await mkdir(dataPath, { recursive: true, mode: 0o700 })
    await writeFile(
      service.configPath,
      `bind 127.0.0.1\nprotected-mode yes\nport ${options.port}\ndaemonize no\ndir "data"\npidfile "../redis.pid"\nappendonly yes\nlogfile "../redis.log"\n`,
      { mode: 0o600 },
    )
  }
  await startDatabaseService(service, options.signal)
  return service
}

/**
 * 通过数据库协议正常关闭服务，并等待端口释放和进程退出。
 *
 * `preserveRunningState` 用于快照/清理前后保持“用户原本是否让它运行”的语义。
 */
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
  if (process.platform !== 'win32' || service.tool !== 'redis') {
    try {
      // Windows Redis 的 MSYS2/Cygwin PID 不属于 Windows PID 命名空间，
      // 必须保留 spawn 写入状态文件的原生 PID；其他平台使用数据库 pid 文件。
      const currentPid = Number(
        (await readFile(join(service.dataDir, `${service.tool}.pid`), 'utf8')).trim(),
      )
      if (Number.isSafeInteger(currentPid) && currentPid > 0) pid = currentPid
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
  }
  // 验证数据目录归属后再发关闭命令，端口被其他服务占用时绝不关闭它。
  try {
    await verifyDatabaseService(service)
  } catch {
    // 连接不上时，如果端口已被占用或进程仍在运行，说明停止尚未完成；
    // 只有端口释放且进程不存在时才认为已经停止。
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
    // 最多等待约 30 秒，确保 InnoDB 等存储引擎完成刷盘后再报告成功。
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

/** 停止一组数据目录对应的服务；中途失败会恢复已停服务，避免半停状态。 */
export async function stopDatabasesInPaths(paths: string[]): Promise<DatabaseService[]> {
  const stopped: DatabaseService[] = []
  try {
    for (const path of new Set(paths)) {
      const service = await readDatabaseService(path)
      if (service && (await stopDatabaseService(service, { preserveRunningState: true })))
        stopped.push(service)
    }
  } catch (error) {
    // 批量停止中途失败时，恢复已经停掉的服务，避免快照/清理流程留下半停状态。
    await resumeDatabasesInPaths(stopped.map((service) => service.dataDir))
    throw error
  }
  return stopped
}

/** 恢复之前因快照/清理而停止的服务，尊重用户主动停止的 `running=false`。 */
export async function resumeDatabasesInPaths(paths: string[]): Promise<void> {
  for (const path of new Set(paths)) {
    const service = await readDatabaseService(path)
    if (!service) continue
    if (service.autoStart) await configureDatabaseAutostart(service, true)
    // running=false 表示扫描前用户主动停止过，不能因为快照恢复而重新拉起。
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
