import { access } from 'node:fs/promises'
import { join, posix, win32 } from 'node:path'
import type { MysqlPluginParams, PluginExecutionInput, RedisPluginParams } from './contracts'
import {
  databaseServicePaths,
  provisionDatabaseService,
  setDatabaseAutostart,
  type DatabaseService,
  type DatabaseTool,
} from './databaseService'
import { execFileAsync } from './exec'
import { resolveMysqlInstallPaths, resolveRedisInstallPaths } from './platform'

async function findBinary(root: string, names: string[]): Promise<string> {
  for (const name of names) {
    const candidate = join(root, name)
    try {
      await access(candidate)
      return candidate
    } catch {
      /* 继续查找官方发行包中的名称。 */
    }
  }
  throw new Error(`Database binary not found in ${root}: ${names.join(', ')}`)
}

export async function installDatabaseService(
  input: PluginExecutionInput,
  tool: DatabaseTool,
): Promise<DatabaseService | undefined> {
  const paths = databaseServicePaths(input, tool)
  if (!paths || input.dryRun) return undefined
  const path = input.platform === 'win32' ? win32 : posix
  const packageManager = input[`${tool}Manager`] === 'package'
  let binDir: string
  if (packageManager) {
    let prefix: string
    if (input.platform === 'win32') {
      const result = await execFileAsync(
        'powershell',
        [
          '-NoProfile',
          '-Command',
          `$ErrorActionPreference='Stop'; $scoop = Get-Command scoop -ErrorAction SilentlyContinue; if (-not $scoop) { $root = if ($env:SCOOP) { $env:SCOOP } else { Join-Path $env:USERPROFILE 'scoop' }; $scoop = Join-Path $root 'shims\\scoop.ps1' }; & $scoop prefix ${tool}; if ($LASTEXITCODE -ne 0) { throw 'Cannot resolve Scoop package path' }`,
        ],
        { signal: input.signal },
      )
      prefix = result.stdout.trim()
    } else {
      const formula =
        tool === 'mysql'
          ? `mysql@${String(input.mysqlVersion ?? '8.4')
              .split('.')
              .slice(0, 2)
              .join('.')}`
          : 'redis'
      const result = await execFileAsync(
        '/bin/sh',
        [
          '-c',
          `BREW_BIN="$(command -v brew || true)"; if [ -z "$BREW_BIN" ]; then for candidate in /opt/homebrew/bin/brew /usr/local/bin/brew; do if [ -x "$candidate" ]; then BREW_BIN="$candidate"; break; fi; done; fi; "$BREW_BIN" --prefix '${formula.replace(/'/g, "'\\''")}'`,
        ],
        { signal: input.signal },
      )
      prefix = result.stdout.trim()
    }
    if (!path.isAbsolute(prefix) || /[\r\n]/.test(prefix))
      throw new Error('Package manager returned an invalid database path.')
    binDir = tool === 'mysql' || input.platform === 'darwin' ? path.join(prefix, 'bin') : prefix
  } else {
    binDir =
      tool === 'mysql'
        ? resolveMysqlInstallPaths(input as MysqlPluginParams).standaloneMysqlBinDir
        : resolveRedisInstallPaths(input as RedisPluginParams).standaloneRedisBinDir
  }
  const windows = input.platform === 'win32'
  const serverPath = await findBinary(
    binDir,
    tool === 'mysql'
      ? [windows ? 'mysqld.exe' : 'mysqld']
      : windows
        ? ['memurai.exe', 'redis-server.exe']
        : ['redis-server'],
  )
  const clientPath = await findBinary(
    binDir,
    tool === 'mysql'
      ? [windows ? 'mysql.exe' : 'mysql']
      : windows
        ? ['memurai-cli.exe', 'redis-cli.exe']
        : ['redis-cli'],
  )
  const service = await provisionDatabaseService({
    tool,
    ...paths,
    serverPath,
    clientPath,
    signal: input.signal,
  })
  await setDatabaseAutostart(service, input.autoStart === true)
  return service
}
