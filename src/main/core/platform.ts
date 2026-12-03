/**
 * 平台相关的安装路径与环境变量规划。
 *
 * 插件不直接拼 `PATH`、`JAVA_HOME` 等配置，而是把安装方式交给本模块，
 * 由这里生成结构化 `EnvChange`。这样环境持久化层能统一处理 shell 引号、
 * Windows 注册表类型、路径去重和回滚，而不必理解各工具的目录布局。
 *
 * 所有路径都基于插件传入的 `installRootDir` 和模板版本，不读取全局默认目录；
 * 包管理器流只暴露管理器自身的 bin/shims 目录，绝不把整个共享前缀放进 PATH。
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

/** 当前平台的 shell/profile 目标和 PATH 分隔符。 */
export type PlatformStrategy = {
  platform: AppPlatform
  shellTargets: string[]
  profileTargets: string[]
  pathSeparator: ':' | ';'
}

/** Node 直装/nvm 流各自使用的目录集合。 */
export type NodeInstallPaths = {
  installRootDir: string
  standaloneNodeDir: string
  standaloneNodeBinDir: string
  nvmDir: string
  nvmNodeMirror: string
  nvmWindowsSymlinkDir: string
}

/** macOS 使用 zsh/bash 双 profile；Windows 使用 PowerShell 用户环境变量。 */
export function buildPlatformStrategy(platform: AppPlatform): PlatformStrategy {
  if (platform === 'linux') {
    return {
      platform,
      shellTargets: ['bash', 'zsh'],
      profileTargets: ['~/.bashrc', '~/.profile', '~/.zshrc'],
      pathSeparator: ':',
    }
  }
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

/** 选择与目标平台一致的路径实现，避免在测试或跨平台规划时使用宿主机分隔符。 */
function getPathApi(platform: AppPlatform) {
  return platform === 'win32' ? win32 : posix
}

/** Scoop 的 shims 是所有已安装包共享的入口目录，环境变量中使用可展开的占位符。 */
function resolveScoopShimsDir(platform: AppPlatform): string {
  return platform === 'win32' ? '%USERPROFILE%\\scoop\\shims' : ''
}

/**
 * Homebrew 的 opt 前缀按 CPU 架构固定；不能在 Apple Silicon 上硬编码 `/usr/local`。
 */
function resolveHomebrewOptDir(): string {
  return process.arch === 'x64' ? '/usr/local/opt' : '/opt/homebrew/opt'
}

/** 按当前 CPU 架构计算 Homebrew formula 的 `opt/<formula>/bin` 目录。 */
function resolveHomebrewFormulaBinDir(formula: string): string {
  return posix.join(resolveHomebrewOptDir(), formula, 'bin')
}

/** 截取版本号前几段，用于生成 `mysql@8.4` 这类系列化公式名。 */
function resolveVersionSeries(version: string, segments = 2): string {
  return version.split('.').slice(0, segments).join('.')
}

/** Git 的 Homebrew formula 不随版本变化，保留独立函数供路径解析统一调用。 */
function resolveGitHomebrewFormula(_input: GitPluginParams): string {
  return 'git'
}

/** MySQL 包管理器流按版本系列选择版本化公式，未指定版本时使用默认公式。 */
function resolveMysqlHomebrewFormula(input: MysqlPluginParams): string {
  return input.mysqlManager === 'package' && input.mysqlVersion
    ? `mysql@${resolveVersionSeries(input.mysqlVersion)}`
    : 'mysql'
}

/** Redis 的 Homebrew formula 不随模板版本变化。 */
function resolveRedisHomebrewFormula(_input: RedisPluginParams): string {
  return 'redis'
}

/** Maven 的 Homebrew formula 不随模板版本变化。 */
function resolveMavenHomebrewFormula(_input: MavenPluginParams): string {
  return 'maven'
}

/**
 * 解析 Node 的安装目录。
 *
 * 直装目录包含版本号，避免同一根目录下多个 Node 版本互相覆盖；
 * nvm 的根目录就是用户选择的管理器目录，Windows 另外生成稳定的 current junction。
 */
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

/**
 * 生成 Node 相关的环境变量。
 *
 * 管理方式决定哪些变量生效：
 * - nvm 在 macOS 通过 profile 初始化，在 Windows 通过 NVM_HOME/NVM_SYMLINK；
 * - 直装显式把版本目录加入 PATH；
 * - npm 缓存/全局前缀对所有方式都成立，但 nvm 下由 nvm 自己管理全局目录。
 */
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
    // Windows 的 nvm-windows 需要全局 prefix；macOS 的 shell nvm 自己管理当前版本。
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

  if (input.platform !== 'win32' && input.nodeManager === 'nvm') {
    // macOS nvm 通过 shell 初始化脚本进入新的终端会话，不能只写进程级 env。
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
    // nvm-windows 使用单个 junction 表示当前版本，PATH 中保留稳定入口而非版本目录。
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

/** 生成带托管标记的 nvm 初始化片段，路径和镜像地址都会做 shell 转义。 */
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

/** 直装 Git 使用便携归档；Homebrew/Scoop 只暴露管理器 bin/shims。 */
export type GitInstallPaths = {
  installRootDir: string
  gitDir: string
  gitBinDir: string
  homebrewDir: string
  scoopDir: string
}

/** 根据 Git 安装方式计算直装目录与管理器入口目录。 */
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

/** 生成 Git 的 PATH 增量；不会覆盖用户已有的 Git，只在其后追加专用入口。 */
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

  if (input.platform === 'linux') {
    return [
      {
        kind: 'path',
        key: 'PATH',
        value: '/usr/bin',
        scope: 'user',
        description: 'Expose the system Git package.',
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

/**
 * 直装 JDK 在 macOS 上保留 `.jdk/Contents/Home` 结构；SDKMAN 使用管理器目录。
 */
export type JavaInstallPaths = {
  installRootDir: string
  standaloneJdkDir: string
  standaloneJdkHomeDir: string
  standaloneJdkBinDir: string
  sdkmanDir: string
}

/** 按 Java 直装/SDKMAN 分支计算 JDK 根、JAVA_HOME 和管理器目录。 */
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

/**
 * 生成 Java 环境变量。
 *
 * 直装设置 JAVA_HOME 和 bin；SDKMAN 在 macOS 通过 profile 初始化，
 * Windows 则显式指向 `candidates/java/current`，因为 Git Bash 的初始化脚本
 * 不会自动进入 PowerShell/cmd 的启动环境。
 */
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
    if (input.platform !== 'win32') {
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

/** 生成 SDKMAN 初始化片段，使用托管标记方便安装/清理时整体替换。 */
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

export const DEFAULT_LINUX_CONDA_ENV_NAME = 'envsetup'

/** Python 直装目录与管理器环境目录；Conda 环境可能位于 root/envs 下。 */
export type PythonInstallPaths = {
  installRootDir: string
  standalonePythonDir: string
  standalonePythonBinDir: string
  condaDir: string
  condaEnvName: string
  condaEnvDir: string
}

/** 计算 Python 直装、Conda 根和命名环境的实际目录。 */
export function resolvePythonInstallPaths(input: PythonPluginParams): PythonInstallPaths {
  const pathApi = getPathApi(input.platform)
  const series = input.pythonVersion.split('.').slice(0, 2)
  // macOS 官方安装器固定把版本写到 Python.framework；Windows 直装则使用用户选择的根目录。
  const standalonePythonDir =
    input.platform === 'darwin'
      ? `/Library/Frameworks/Python.framework/Versions/${series.join('.')}`
      : pathApi.join(
          input.installRootDir,
          input.platform === 'linux' ? `python-${input.pythonVersion}` : `Python${series.join('')}`,
        )
  const condaDir = pathApi.normalize(input.installRootDir)
  const requestedEnv = input.condaEnvName ?? 'base'
  // Linux 的 Miniconda base 保留包管理器所依赖的 Python 与插件。
  const condaEnvName =
    input.platform === 'linux' &&
    input.pythonManager === 'conda' &&
    (!requestedEnv || requestedEnv === 'base')
      ? DEFAULT_LINUX_CONDA_ENV_NAME
      : requestedEnv

  return {
    installRootDir: input.installRootDir,
    standalonePythonDir,
    standalonePythonBinDir:
      input.platform === 'win32' ? standalonePythonDir : pathApi.join(standalonePythonDir, 'bin'),
    condaDir,
    condaEnvName,
    condaEnvDir: condaEnvName === 'base' ? condaDir : pathApi.join(condaDir, 'envs', condaEnvName),
  }
}

/**
 * 生成 Python 环境变量。
 *
 * 直装同时暴露解释器目录和 Windows 的 Scripts；Conda 在 macOS/Linux 通过 profile
 * 初始化并激活目标环境，在 Windows 则把环境目录、Scripts、Library/bin 和 condabin
 * 全部加入 PATH，覆盖常见的原生包与命令行工具位置。
 */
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
    if (input.platform !== 'win32') {
      envChanges.push(
        ...strategy.profileTargets.map(
          (target): EnvChange => ({
            kind: 'profile',
            key: 'python-env:init',
            value: buildCondaInitSnippet(
              installPaths.condaDir,
              installPaths.condaEnvName,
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

/** 生成 conda shell hook 与 activate 片段；路径和 env 名称分别转义。 */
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

/** MySQL 直装目录与 Homebrew/Scoop 入口。 */
export type MysqlInstallPaths = {
  installRootDir: string
  standaloneMysqlDir: string
  standaloneMysqlBinDir: string
  homebrewDir: string
  scoopDir: string
}

/** 计算 MySQL 直装目录及 Homebrew/Scoop 的入口目录。 */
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

/** MySQL 直装设置 MYSQL_HOME；包管理器流只添加 PATH。 */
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
      value:
        input.platform === 'linux'
          ? '/usr/bin'
          : input.platform === 'darwin'
            ? installPaths.homebrewDir
            : installPaths.scoopDir,
      scope: 'user',
      description:
        input.platform === 'linux'
          ? 'Expose the system MySQL package.'
          : input.platform === 'darwin'
            ? 'Expose the Homebrew bin directory for MySQL in PATH.'
            : 'Expose the Scoop shims directory for MySQL in PATH.',
    },
  ]
}

// ============================================================
// Redis 环境路径与环境变量
// ============================================================

/** Redis 直装目录与 Homebrew/Scoop 入口。 */
export type RedisInstallPaths = {
  installRootDir: string
  standaloneRedisDir: string
  standaloneRedisBinDir: string
  homebrewDir: string
  scoopDir: string
}

/** 计算 Redis/Memurai 直装目录及包管理器入口目录。 */
export function resolveRedisInstallPaths(input: RedisPluginParams): RedisInstallPaths {
  const pathApi = getPathApi(input.platform)
  const standaloneRedisDir = pathApi.join(input.installRootDir, 'redis')

  return {
    installRootDir: input.installRootDir,
    standaloneRedisDir,
    standaloneRedisBinDir:
      // macOS 源码编译后二进制位于 src/；Windows 直装（Memurai）位于安装根。
      input.platform === 'win32' ? standaloneRedisDir : pathApi.join(standaloneRedisDir, 'src'),
    homebrewDir: resolveHomebrewFormulaBinDir(resolveRedisHomebrewFormula(input)),
    scoopDir: resolveScoopShimsDir(input.platform),
  }
}

/** Redis 直装设置 REDIS_HOME；包管理器流只添加 PATH。 */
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
      value:
        input.platform === 'linux'
          ? '/usr/bin'
          : input.platform === 'darwin'
            ? installPaths.homebrewDir
            : installPaths.scoopDir,
      scope: 'user',
      description:
        input.platform === 'linux'
          ? 'Expose the system Redis package.'
          : input.platform === 'darwin'
            ? 'Expose the Homebrew bin directory for Redis in PATH.'
            : 'Expose the Scoop shims directory for Redis in PATH.',
    },
  ]
}

// ============================================================
// Maven 环境路径与环境变量
// ============================================================

/** Maven 直装目录与 Homebrew/Scoop 入口。 */
export type MavenInstallPaths = {
  installRootDir: string
  standaloneMavenDir: string
  standaloneMavenBinDir: string
  homebrewDir: string
  scoopDir: string
}

/** 计算 Maven 直装目录及包管理器入口目录。 */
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

/**
 * Maven 同时设置 MAVEN_HOME 与历史兼容的 M2_HOME；不同年代的工具仍会读取其中之一。
 */
export function buildMavenEnvChanges(input: MavenPluginParams): EnvChange[] {
  const installPaths = resolveMavenInstallPaths(input)

  if (input.mavenManager === 'package') {
    return [
      {
        kind: 'path',
        key: 'PATH',
        value:
          input.platform === 'linux'
            ? '/usr/share/maven/bin'
            : input.platform === 'darwin'
              ? installPaths.homebrewDir
              : installPaths.scoopDir,
        scope: 'user',
        description:
          input.platform === 'linux'
            ? 'Expose the system Maven package.'
            : input.platform === 'darwin'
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
