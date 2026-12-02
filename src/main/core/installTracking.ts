import type {
  AppPlatform,
  GitPluginParams,
  JavaPluginParams,
  MavenPluginParams,
  MysqlPluginParams,
  NodePluginParams,
  Primitive,
  PythonPluginParams,
  RedisPluginParams,
} from './contracts'
import {
  resolveGitInstallPaths,
  resolveJavaInstallPaths,
  resolveMavenInstallPaths,
  resolveMysqlInstallPaths,
  resolveNodeInstallPaths,
  resolvePythonInstallPaths,
  resolveRedisInstallPaths,
} from './platform'
import { nativePythonTrackedPaths } from './nativePython'

/**
 * 计算一次安装真正拥有、可安全纳入快照和清理的工具路径。
 *
 * 关键约束是“只追踪本次安装独占的目录”：
 * - nvm/SDKMAN/Conda 只追踪其管理器根目录；
 * - 直装 Node/Java/Python/Git/MySQL/Redis/Maven 只追踪版本化工具目录；
 * - Homebrew、Scoop、npm 全局前缀等共享根目录绝不整体追踪，否则回滚可能
 *   删除用户已有的其他包。
 *
 * 未知插件退回到模板显式提供的 `installRootDir`，由插件 manifest 控制其语义。
 * 参数不完整时返回空数组，让调用方跳过快照，而不是猜测路径。
 */
export function collectPluginInstallPaths(
  pluginId: string,
  params: Record<string, Primitive>,
  platform: AppPlatform,
): string[] {
  if (typeof params.installRootDir !== 'string' || !params.installRootDir) return []
  const input = { ...params, platform }
  switch (pluginId) {
    case 'node-env': {
      const p = resolveNodeInstallPaths(input as NodePluginParams)
      return [params.nodeManager === 'nvm' ? p.nvmDir : p.standaloneNodeDir]
    }
    case 'java-env': {
      const p = resolveJavaInstallPaths(input as JavaPluginParams)
      return [params.javaManager === 'sdkman' ? p.sdkmanDir : p.standaloneJdkDir]
    }
    case 'python-env': {
      const p = resolvePythonInstallPaths(input as PythonPluginParams)
      return params.pythonManager === 'conda'
        ? [p.condaDir]
        : platform === 'linux'
          ? [p.standalonePythonDir]
          : nativePythonTrackedPaths(input as PythonPluginParams)
    }
    case 'git-env':
      return params.gitManager === 'git'
        ? [resolveGitInstallPaths(input as GitPluginParams).gitDir]
        : []
    case 'mysql-env':
      return params.mysqlManager === 'mysql'
        ? [resolveMysqlInstallPaths(input as MysqlPluginParams).standaloneMysqlDir]
        : []
    case 'redis-env':
      return params.redisManager === 'redis'
        ? [resolveRedisInstallPaths(input as RedisPluginParams).standaloneRedisDir]
        : []
    case 'maven-env':
      return params.mavenManager === 'maven'
        ? [resolveMavenInstallPaths(input as MavenPluginParams).standaloneMavenDir]
        : []
    default:
      return [params.installRootDir]
  }
}
