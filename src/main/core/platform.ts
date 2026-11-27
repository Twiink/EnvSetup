/**
 * 封装跨平台路径、环境变量和命令构建逻辑。
 */

import { posix, win32 } from 'node:path'

import type {
  AppPlatform,
  EnvChange,
  GitPluginParams,
  MavenPluginParams,
  MysqlPluginParams,
  NodePluginParams,
  JavaPluginParams,
  PythonPluginParams,
  RedisPluginParams,
} from './contracts'
import { toShellDoubleQuoted } from './shellProfile'

export type PlatformStrategy = {
  platform: AppPlatform
  shellTargets: string[]
  profileTargets: string[]
  pathSeparator: ':' | ';'
}

export type NodeInstallPaths = {
  installRootDir: string
  standaloneNodeDir: string
  standaloneNodeBinDir: string
  nvmDir: string
  nvmNodeMirror: string
  nvmWindowsSymlinkDir: string
}

export function buildPlatformStrategy(platform: AppPlatform): PlatformStrategy {
  if (platform === 'darwin') {
    return {
      platform,
      shellTargets: ['zsh', 'bash'],
      profileTargets: ['~/.zshrc', '~/.bash_profile'],
      pathSeparator: ':',
    }
  }

  return {
    platform,
    shellTargets: ['powershell'],
    profileTargets: ['PowerShell:$PROFILE'],
    pathSeparator: ';',
  }
}

function getPathApi(platform: AppPlatform) {
  return platform === 'win32' ? win32 : posix
}

function resolveScoopShimsDir(platform: AppPlatform): string {
  return platform === 'win32' ? '%USERPROFILE%\\scoop\\shims' : ''
}

function resolveHomebrewOptDir(): string {
  return process.arch === 'x64' ? '/usr/local/opt' : '/opt/homebrew/opt'
}

function resolveHomebrewFormulaBinDir(formula: string): string {
  return posix.join(resolveHomebrewOptDir(), formula, 'bin')
}

function resolveVersionSeries(version: string, segments = 2): string {
  return version.split('.').slice(0, segments).join('.')
}

function resolveGitHomebrewFormula(_input: GitPluginParams): string {
  return 'git'
}

function resolveMysqlHomebrewFormula(input: MysqlPluginParams): string {
  return input.mysqlManager === 'package' && input.mysqlVersion
    ? `mysql@${resolveVersionSeries(input.mysqlVersion)}`
    : 'mysql'
}

function resolveRedisHomebrewFormula(_input: RedisPluginParams): string {
  return 'redis'
}

function resolveMavenHomebrewFormula(_input: MavenPluginParams): string {
  return 'maven'
}

export function resolveNodeInstallPaths(input: NodePluginParams): NodeInstallPaths {
  const pathApi = getPathApi(input.platform)
  const standaloneNodeDir = pathApi.join(input.installRootDir, `node-v${input.nodeVersion}`)

  return {
    installRootDir: input.installRootDir,
    standaloneNodeDir,
    standaloneNodeBinDir:
      input.platform === 'win32' ? standaloneNodeDir : pathApi.join(standaloneNodeDir, 'bin'),
    nvmDir: pathApi.normalize(input.installRootDir),
    nvmNodeMirror: 'https://nodejs.org/dist',
    nvmWindowsSymlinkDir: pathApi.join(input.installRootDir, 'node-current'),
  }
}

export function buildNodeEnvChanges(input: NodePluginParams): EnvChange[] {
  const strategy = buildPlatformStrategy(input.platform)
  const installPaths = resolveNodeInstallPaths(input)
  const envChanges: EnvChange[] = [
    {
      kind: 'env',
      key: 'npm_config_cache',
      value: input.npmCacheDir,
      scope: 'user',
      description: 'Set npm cache directory.',
    },
  ]

  if (input.nodeManager === 'node' || input.platform === 'win32') {
    envChanges.push(
      {
        kind: 'env',
        key: 'npm_config_prefix',
        value: input.npmGlobalPrefix,
        scope: 'user',
        description: 'Set npm global prefix directory.',
      },
      {
        kind: 'path',
        key: 'PATH',
        value:
          input.platform === 'win32'
            ? input.npmGlobalPrefix
            : posix.join(input.npmGlobalPrefix, 'bin'),
        scope: 'user',
        description: 'Expose globally installed npm commands.',
      },
    )
  }

  if (input.nodeManager === 'node') {
    envChanges.push({
      kind: 'path',
      key: 'PATH',
      value: installPaths.standaloneNodeBinDir,
      scope: 'user',
      description: 'Expose the standalone Node.js install directory in PATH.',
    })
  }

  if (input.platform === 'darwin' && input.nodeManager === 'nvm') {
    envChanges.push(
      {
        kind: 'env',
        key: 'NVM_DIR',
        value: installPaths.nvmDir,
        scope: 'user',
        description: 'Store nvm under the user-managed install root directory.',
      },
      {
        kind: 'env',
        key: 'NVM_NODEJS_ORG_MIRROR',
        value: installPaths.nvmNodeMirror,
        scope: 'user',
        description: 'Force nvm to download Node.js from nodejs.org.',
      },
      ...strategy.profileTargets.map(
        (target): EnvChange => ({
          kind: 'profile',
          key: 'node-env:init',
          value: buildNvmInitSnippet(installPaths.nvmDir, installPaths.nvmNodeMirror),
          scope: 'user',
          target,
          description: 'Load nvm automatically in new terminal sessions.',
        }),
      ),
    )
  }

  if (input.platform === 'win32' && input.nodeManager === 'nvm') {
    envChanges.push(
      {
        kind: 'env',
        key: 'NVM_HOME',
        value: installPaths.nvmDir,
        scope: 'user',
        description: 'Store nvm-windows under the user-managed install root directory.',
      },
      {
        kind: 'env',
        key: 'NVM_SYMLINK',
        value: installPaths.nvmWindowsSymlinkDir,
        scope: 'user',
        description: 'Expose the active Node.js version through a stable symlink path.',
      },
      {
        kind: 'path',
        key: 'PATH',
        value: `%NVM_HOME%${strategy.pathSeparator}%NVM_SYMLINK%`,
        scope: 'user',
        description: 'Expose nvm-windows and the active Node symlink in PATH.',
      },
    )
  }

  return envChanges
}

export function buildNvmInitSnippet(
  nvmDir: string,
  nodeMirror = 'https://nodejs.org/dist',
): string {
  // 路径来自用户输入，可能含空格或 `$`、`"` 等字符，写入前统一转义。
  return [
    '# envsetup: node-env:start',
    `export NVM_DIR=${toShellDoubleQuoted(nvmDir)}`,
    `export NVM_NODEJS_ORG_MIRROR=${toShellDoubleQuoted(nodeMirror)}`,
    '[ -s "$NVM_DIR/nvm.sh" ] && . "$NVM_DIR/nvm.sh"',
    '# envsetup: node-env:end',
  ].join('\n')
}

// ============================================================
// Git 环境路径与环境变量
// ============================================================

export type GitInstallPaths = {
  installRootDir: string
  gitDir: string
  gitBinDir: string
  homebrewDir: string
  scoopDir: string
}

export function resolveGitInstallPaths(input: GitPluginParams): GitInstallPaths {
  const pathApi = getPathApi(input.platform)
  const gitDir = pathApi.join(input.installRootDir, 'git')

  return {
    installRootDir: input.installRootDir,
    gitDir,
    gitBinDir:
      input.platform === 'win32' ? pathApi.join(gitDir, 'cmd') : pathApi.join(gitDir, 'bin'),
    homebrewDir: resolveHomebrewFormulaBinDir(resolveGitHomebrewFormula(input)),
    scoopDir: resolveScoopShimsDir(input.platform),
  }
}

export function buildGitEnvChanges(input: GitPluginParams): EnvChange[] {
  const installPaths = resolveGitInstallPaths(input)

  if (input.gitManager === 'git') {
    return [
      {
        kind: 'path',
        key: 'PATH',
        value: installPaths.gitBinDir,
        scope: 'user',
        description: 'Expose the standalone Git install directory in PATH.',
      },
    ]
  }

  if (input.gitManager === 'homebrew') {
    return [
      {
        kind: 'path',
        key: 'PATH',
        value: installPaths.homebrewDir,
        scope: 'user',
        description: 'Expose the Homebrew bin directory for Git in PATH.',
      },
    ]
  }

  return [
    {
      kind: 'path',
      key: 'PATH',
      value: installPaths.scoopDir,
      scope: 'user',
      description: 'Expose the Scoop shims directory for Git in PATH.',
    },
  ]
}

// ============================================================
// Java 环境路径与环境变量
// ============================================================

export type JavaInstallPaths = {
  installRootDir: string
  standaloneJdkDir: string
  standaloneJdkHomeDir: string
  standaloneJdkBinDir: string
  sdkmanDir: string
}

export function resolveJavaInstallPaths(input: JavaPluginParams): JavaInstallPaths {
  const pathApi = getPathApi(input.platform)
  const standaloneJdkDir = pathApi.join(
    input.installRootDir,
    `java-${input.javaVersion}${input.platform === 'darwin' ? '.jdk' : ''}`,
  )
  const standaloneJdkHomeDir =
    input.platform === 'darwin'
      ? pathApi.join(standaloneJdkDir, 'Contents', 'Home')
      : standaloneJdkDir

  return {
    installRootDir: input.installRootDir,
    standaloneJdkDir,
    standaloneJdkHomeDir,
    standaloneJdkBinDir: pathApi.join(standaloneJdkHomeDir, 'bin'),
    sdkmanDir: pathApi.normalize(input.installRootDir),
  }
}

export function buildJavaEnvChanges(input: JavaPluginParams): EnvChange[] {
  const strategy = buildPlatformStrategy(input.platform)
  const installPaths = resolveJavaInstallPaths(input)
  const envChanges: EnvChange[] = []

  if (input.javaManager === 'jdk') {
    envChanges.push(
      {
        kind: 'env',
        key: 'JAVA_HOME',
        value: installPaths.standaloneJdkHomeDir,
        scope: 'user',
        description: 'Set JAVA_HOME to the standalone JDK directory.',
      },
      {
        kind: 'path',
        key: 'PATH',
        value: installPaths.standaloneJdkBinDir,
        scope: 'user',
        description: 'Expose the standalone JDK bin directory in PATH.',
      },
    )
  }

  if (input.javaManager === 'sdkman') {
    if (input.platform === 'darwin') {
      envChanges.push(
        {
          kind: 'env',
          key: 'SDKMAN_DIR',
          value: installPaths.sdkmanDir,
          scope: 'user',
          description: 'Store SDKMAN under the user-managed install root directory.',
        },
        ...strategy.profileTargets.map(
          (target): EnvChange => ({
            kind: 'profile',
            key: 'java-env:init',
            value: buildSdkmanInitSnippet(installPaths.sdkmanDir),
            scope: 'user',
            target,
            description: 'Load SDKMAN automatically in new terminal sessions.',
          }),
        ),
      )
    } else {
      // Windows 上的 SDKMAN 实际通过 Git Bash 执行，因此这里只需要保留核心环境变量。
      envChanges.push(
        {
          kind: 'env',
          key: 'SDKMAN_DIR',
          value: installPaths.sdkmanDir,
          scope: 'user',
          description: 'Store SDKMAN under the user-managed install root directory.',
        },
        {
          kind: 'env',
          key: 'JAVA_HOME',
          value: win32.join(installPaths.sdkmanDir, 'candidates', 'java', 'current'),
          scope: 'user',
          description: 'Expose the active SDKMAN JDK.',
        },
        {
          kind: 'path',
          key: 'PATH',
          value: win32.join(installPaths.sdkmanDir, 'candidates', 'java', 'current', 'bin'),
          scope: 'user',
          description: 'Expose Java in PowerShell and cmd.',
        },
      )
    }
  }

  return envChanges
}

export function buildSdkmanInitSnippet(sdkmanDir: string): string {
  const initScript = toShellDoubleQuoted(`${sdkmanDir}/bin/sdkman-init.sh`)
  return [
    '# envsetup: java-env:start',
    `export SDKMAN_DIR=${toShellDoubleQuoted(sdkmanDir)}`,
    `[[ -s ${initScript} ]] && source ${initScript}`,
    '# envsetup: java-env:end',
  ].join('\n')
}

// ============================================================
// Python 环境路径与环境变量
// ============================================================

export type PythonInstallPaths = {
  installRootDir: string
  standalonePythonDir: string
  standalonePythonBinDir: string
  condaDir: string
  condaEnvDir: string
}

export function resolvePythonInstallPaths(input: PythonPluginParams): PythonInstallPaths {
  const pathApi = getPathApi(input.platform)
  const series = input.pythonVersion.split('.').slice(0, 2)
  const standalonePythonDir =
    input.platform === 'darwin'
      ? `/Library/Frameworks/Python.framework/Versions/${series.join('.')}`
      : pathApi.join(input.installRootDir, `Python${series.join('')}`)
  const condaDir = pathApi.normalize(input.installRootDir)
  const condaEnvName = input.condaEnvName ?? 'base'

  return {
    installRootDir: input.installRootDir,
    standalonePythonDir,
    standalonePythonBinDir:
      input.platform === 'win32' ? standalonePythonDir : pathApi.join(standalonePythonDir, 'bin'),
    condaDir,
    condaEnvDir: condaEnvName === 'base' ? condaDir : pathApi.join(condaDir, 'envs', condaEnvName),
  }
}

export function buildPythonEnvChanges(input: PythonPluginParams): EnvChange[] {
  const strategy = buildPlatformStrategy(input.platform)
  const installPaths = resolvePythonInstallPaths(input)
  const envChanges: EnvChange[] = []

  if (input.pythonManager === 'python' || input.pythonManager === 'pkg') {
    envChanges.push({
      kind: 'path',
      key: 'PATH',
      value: installPaths.standalonePythonBinDir,
      scope: 'user',
      description: 'Expose the standalone Python install directory in PATH.',
    })
    if (input.platform === 'win32')
      envChanges.push({
        kind: 'path',
        key: 'PATH',
        value: win32.join(installPaths.standalonePythonDir, 'Scripts'),
        scope: 'user',
        description: 'Expose Python package command-line tools in PATH.',
      })
  }

  if (input.pythonManager === 'conda') {
    if (input.platform === 'darwin') {
      envChanges.push(
        ...strategy.profileTargets.map(
          (target): EnvChange => ({
            kind: 'profile',
            key: 'python-env:init',
            value: buildCondaInitSnippet(
              installPaths.condaDir,
              input.condaEnvName ?? 'base',
              target.endsWith('.zshrc') ? 'zsh' : 'bash',
            ),
            scope: 'user',
            target,
            description: 'Load conda automatically in new terminal sessions.',
          }),
        ),
      )
    } else {
      envChanges.push({
        kind: 'path',
        key: 'PATH',
        value: `${installPaths.condaEnvDir}${strategy.pathSeparator}${installPaths.condaEnvDir}\\Scripts${strategy.pathSeparator}${installPaths.condaEnvDir}\\Library\\bin${strategy.pathSeparator}${installPaths.condaDir}\\condabin`,
        scope: 'user',
        description: 'Expose Miniconda and Scripts directory in PATH.',
      })
    }
  }

  return envChanges
}

export function buildCondaInitSnippet(
  condaDir: string,
  envName = 'base',
  shell: 'bash' | 'zsh' = 'bash',
): string {
  // 命令替换内部是新的引号上下文，conda 路径需要单独加引号，否则路径含空格时会被拆开。
  return [
    '# envsetup: python-env:start',
    `eval "$(${toShellDoubleQuoted(`${condaDir}/bin/conda`)} shell.${shell} hook 2> /dev/null)"`,
    `conda activate ${toShellDoubleQuoted(envName)}`,
    '# envsetup: python-env:end',
  ].join('\n')
}

// ============================================================
// MySQL 环境路径与环境变量
// ============================================================

export type MysqlInstallPaths = {
  installRootDir: string
  standaloneMysqlDir: string
  standaloneMysqlBinDir: string
  homebrewDir: string
  scoopDir: string
}

export function resolveMysqlInstallPaths(input: MysqlPluginParams): MysqlInstallPaths {
  const pathApi = getPathApi(input.platform)
  const standaloneMysqlDir = pathApi.join(input.installRootDir, 'mysql')

  return {
    installRootDir: input.installRootDir,
    standaloneMysqlDir,
    standaloneMysqlBinDir: pathApi.join(standaloneMysqlDir, 'bin'),
    homebrewDir: resolveHomebrewFormulaBinDir(resolveMysqlHomebrewFormula(input)),
    scoopDir: resolveScoopShimsDir(input.platform),
  }
}

export function buildMysqlEnvChanges(input: MysqlPluginParams): EnvChange[] {
  const installPaths = resolveMysqlInstallPaths(input)

  if (input.mysqlManager === 'mysql') {
    return [
      {
        kind: 'env',
        key: 'MYSQL_HOME',
        value: installPaths.standaloneMysqlDir,
        scope: 'user',
        description: 'Set MYSQL_HOME to the standalone MySQL directory.',
      },
      {
        kind: 'path',
        key: 'PATH',
        value: installPaths.standaloneMysqlBinDir,
        scope: 'user',
        description: 'Expose the standalone MySQL bin directory in PATH.',
      },
    ]
  }

  return [
    {
      kind: 'path',
      key: 'PATH',
      value: input.platform === 'darwin' ? installPaths.homebrewDir : installPaths.scoopDir,
      scope: 'user',
      description:
        input.platform === 'darwin'
          ? 'Expose the Homebrew bin directory for MySQL in PATH.'
          : 'Expose the Scoop shims directory for MySQL in PATH.',
    },
  ]
}

// ============================================================
// Redis 环境路径与环境变量
// ============================================================

export type RedisInstallPaths = {
  installRootDir: string
  standaloneRedisDir: string
  standaloneRedisBinDir: string
  homebrewDir: string
  scoopDir: string
}

export function resolveRedisInstallPaths(input: RedisPluginParams): RedisInstallPaths {
  const pathApi = getPathApi(input.platform)
  const standaloneRedisDir = pathApi.join(input.installRootDir, 'redis')

  return {
    installRootDir: input.installRootDir,
    standaloneRedisDir,
    standaloneRedisBinDir:
      input.platform === 'win32' ? standaloneRedisDir : pathApi.join(standaloneRedisDir, 'src'),
    homebrewDir: resolveHomebrewFormulaBinDir(resolveRedisHomebrewFormula(input)),
    scoopDir: resolveScoopShimsDir(input.platform),
  }
}

export function buildRedisEnvChanges(input: RedisPluginParams): EnvChange[] {
  const installPaths = resolveRedisInstallPaths(input)

  if (input.redisManager === 'redis') {
    return [
      {
        kind: 'env',
        key: 'REDIS_HOME',
        value: installPaths.standaloneRedisDir,
        scope: 'user',
        description: 'Set REDIS_HOME to the standalone Redis directory.',
      },
      {
        kind: 'path',
        key: 'PATH',
        value: installPaths.standaloneRedisBinDir,
        scope: 'user',
        description: 'Expose the standalone Redis bin directory in PATH.',
      },
    ]
  }

  return [
    {
      kind: 'path',
      key: 'PATH',
      value: input.platform === 'darwin' ? installPaths.homebrewDir : installPaths.scoopDir,
      scope: 'user',
      description:
        input.platform === 'darwin'
          ? 'Expose the Homebrew bin directory for Redis in PATH.'
          : 'Expose the Scoop shims directory for Redis in PATH.',
    },
  ]
}

// ============================================================
// Maven 环境路径与环境变量
// ============================================================

export type MavenInstallPaths = {
  installRootDir: string
  standaloneMavenDir: string
  standaloneMavenBinDir: string
  homebrewDir: string
  scoopDir: string
}

export function resolveMavenInstallPaths(input: MavenPluginParams): MavenInstallPaths {
  const pathApi = getPathApi(input.platform)
  const standaloneMavenDir = pathApi.join(
    input.installRootDir,
    `maven-${input.mavenVersion ?? 'unknown'}`,
  )

  return {
    installRootDir: input.installRootDir,
    standaloneMavenDir,
    standaloneMavenBinDir: pathApi.join(standaloneMavenDir, 'bin'),
    homebrewDir: resolveHomebrewFormulaBinDir(resolveMavenHomebrewFormula(input)),
    scoopDir: resolveScoopShimsDir(input.platform),
  }
}

export function buildMavenEnvChanges(input: MavenPluginParams): EnvChange[] {
  const installPaths = resolveMavenInstallPaths(input)

  if (input.mavenManager === 'package') {
    return [
      {
        kind: 'path',
        key: 'PATH',
        value: input.platform === 'darwin' ? installPaths.homebrewDir : installPaths.scoopDir,
        scope: 'user',
        description:
          input.platform === 'darwin'
            ? 'Expose the Homebrew bin directory for Maven in PATH.'
            : 'Expose the Scoop shims directory for Maven in PATH.',
      },
    ]
  }

  return [
    {
      kind: 'env',
      key: 'MAVEN_HOME',
      value: installPaths.standaloneMavenDir,
      scope: 'user',
      description: 'Set MAVEN_HOME to the standalone Maven directory.',
    },
    {
      kind: 'env',
      key: 'M2_HOME',
      value: installPaths.standaloneMavenDir,
      scope: 'user',
      description: 'Set M2_HOME to the standalone Maven directory.',
    },
    {
      kind: 'path',
      key: 'PATH',
      value: installPaths.standaloneMavenBinDir,
      scope: 'user',
      description: 'Expose the standalone Maven bin directory in PATH.',
    },
  ]
}
