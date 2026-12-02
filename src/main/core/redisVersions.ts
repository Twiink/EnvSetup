import { currentAppPlatform } from './contracts'
/**
 * 返回当前平台可用的 Redis 版本列表。
 */

/** 应用支持获取 Redis/Memurai 版本的平台。 */
type RedisPlatform = 'darwin' | 'win32' | 'linux'

/** 获取当前宿主对应的应用平台。 */
function currentPlatform(): RedisPlatform {
  return currentAppPlatform()
}

/** macOS 使用 Redis 官方源码构建，列表来自已验证的稳定补丁版本。 */
export const DEFAULT_REDIS_MACOS_VERSIONS = ['7.4.7', '7.4.6'] as const
/** Windows 使用 Memurai Developer 安装包，版本列表与 macOS 分开维护。 */
export const DEFAULT_REDIS_WINDOWS_VERSIONS = ['7.4.7'] as const

/**
 * 返回当前平台可直装的 Redis 版本。
 *
 * macOS 使用 Redis 官方源码构建，Windows 使用与官方合作的 Memurai Developer
 * 安装包；两边分发来源不同，不能共用同一份版本列表。
 */
export async function listRedisVersions(
  platform: RedisPlatform = currentPlatform(),
): Promise<string[]> {
  return platform === 'win32'
    ? [...DEFAULT_REDIS_WINDOWS_VERSIONS]
    : [...DEFAULT_REDIS_MACOS_VERSIONS]
}
