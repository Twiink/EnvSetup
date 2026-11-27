/**
 * 返回当前支持的 MySQL LTS 版本列表。
 */

export const DEFAULT_MYSQL_LTS_VERSIONS = ['8.4.8', '8.4.7'] as const

/**
 * 返回支持的 MySQL LTS 补丁版本。
 *
 * MySQL 官方下载页没有稳定的公开版本索引，且不同平台的归档命名规则不同；
 * 当前只暴露经过构建与安装验证的 8.4 LTS 补丁版本，避免动态探测产生
 * “列表里有版本但归档 404”的不可执行选项。
 */
export async function listMysqlVersions(): Promise<string[]> {
  return [...DEFAULT_MYSQL_LTS_VERSIONS]
}
