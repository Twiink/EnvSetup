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

/** 只追踪本次工具目录，不追踪 Programs、Homebrew、Scoop 或 npm 的共享根目录。 */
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
