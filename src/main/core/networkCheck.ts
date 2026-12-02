import { currentAppPlatform } from './contracts'
/**
 * 安装前的网络可达性与离线缓存检查。
 *
 * 预检不能只验证“是否能联网”，还必须确认当前模板实际会访问的官方域名。
 * 本模块复用各插件的下载计划，因此无需维护第二份 URL 清单；实际探测时
 * 先发 HEAD，服务器拒绝 HEAD 再回退 GET，并立即取消响应体，避免下载整个归档。
 *
 * 探测结果按“目标 + 超时时间”缓存 60 秒，并合并并发请求。若下载缓存已经
 * 完整命中同一工件，则跳过网络探测，让离线重装也能通过预检。
 */

import type {
  AppPlatform,
  DownloadArtifact,
  NetworkCheckResult,
  NetworkCheckTarget,
  PluginExecutionInput,
  Primitive,
  ResolvedTemplate,
} from './contracts'
import { mapTemplateValuesToPluginParams } from './template'
import { planGitDownloads } from '../plugins/gitEnvPlugin'
import { planJavaDownloads } from '../plugins/javaEnvPlugin'
import { planNodeDownloads } from '../plugins/nodeEnvPlugin'
import { planPythonDownloads } from '../plugins/pythonEnvPlugin'
import { planMysqlDownloads } from '../plugins/mysqlEnvPlugin'
import { planRedisDownloads } from '../plugins/redisEnvPlugin'
import { planMavenDownloads } from '../plugins/mavenEnvPlugin'
import { createRuntimeCache } from './runtimeCache'
import { isDownloadArtifactAvailableOffline } from './download'

const DEFAULT_NETWORK_CHECK_TIMEOUT_MS = 5000
const NETWORK_RESULT_CACHE_TTL_MS = 60_000
const networkResultCache = createRuntimeCache<NetworkCheckResult>()

/** 测试或诊断可通过环境变量显式关闭探测；仅影响预检，不改变真实下载行为。 */
function shouldSkipNetworkChecks(): boolean {
  return process.env.ENVSETUP_SKIP_NETWORK_CHECKS === '1'
}

/** 网络预检的可注入选项；默认值由公开调用入口补齐。 */
type TemplateNetworkCheckOptions = {
  fetchImpl?: typeof fetch
  timeoutMs?: number
  platform?: AppPlatform
  gitBashMissing?: boolean
  downloadCacheDir?: string
}

/** 取得当前应用平台，保持网络预检与执行时使用相同下载计划。 */
function resolveCurrentPlatform(): AppPlatform {
  return currentAppPlatform()
}

/**
 * 构造只用于下载规划的插件输入。
 *
 * 固定 dry-run 和英文 locale，避免网络预检触发插件真实安装或依赖本地化状态。
 */
function toPlannerInput(
  pluginId: string,
  values: Record<string, Primitive>,
  platform: AppPlatform,
): PluginExecutionInput {
  // 下载计划只需要参数和平台，不真正执行命令；固定 dryRun 避免任何副作用。
  return {
    ...mapTemplateValuesToPluginParams(pluginId, values),
    platform,
    dryRun: true,
    locale: 'en',
  }
}

/**
 * 按插件 ID 调用对应的下载规划器。
 *
 * 这里与真实安装共享 plan*Downloads，避免网络预检的 URL 与安装阶段漂移；
 * Java 在 Windows 上还会根据 Git Bash 是否已存在剔除重复的 Git 工件。
 */
function planPluginDownloads(
  pluginId: string,
  values: Record<string, Primitive>,
  options: { platform: AppPlatform; gitBashMissing?: boolean },
): DownloadArtifact[] {
  // 网络预检与插件真实安装共用同一套 plan*Downloads，保证 URL 列表不会漂移。
  const input = toPlannerInput(pluginId, values, options.platform)

  switch (pluginId) {
    case 'node-env':
      return planNodeDownloads(input)
    case 'java-env': {
      const downloads = planJavaDownloads(input)
      if (
        options.platform === 'win32' &&
        input.javaManager === 'sdkman' &&
        options.gitBashMissing === false
      ) {
        // 已确认 Git Bash 存在时，Java 的 Windows SDKMAN 流不再需要安装 Git for Windows。
        return downloads.filter((download) => download.tool !== 'git-for-windows')
      }
      return downloads
    }
    case 'python-env':
      return planPythonDownloads(input)
    case 'git-env':
      return planGitDownloads(input)
    case 'mysql-env':
      return planMysqlDownloads(input)
    case 'redis-env':
      return planRedisDownloads(input)
    case 'maven-env':
      return planMavenDownloads(input)
    default:
      return []
  }
}

/** 汇总模板内所有插件按当前参数/平台会下载的工件，供探测与缓存检查共用。 */
export function collectTemplateDownloadArtifacts(
  template: ResolvedTemplate,
  values: Record<string, Primitive>,
  options: { platform?: AppPlatform; gitBashMissing?: boolean } = {},
): DownloadArtifact[] {
  const platform = options.platform ?? resolveCurrentPlatform()

  return template.plugins.flatMap((plugin) =>
    planPluginDownloads(plugin.pluginId, values, {
      platform,
      gitBashMissing: options.gitBashMissing,
    }),
  )
}

/**
 * 把下载工件去重成网络探测目标。
 *
 * 同一 URL 可能同时是归档和校验文件，按“工具 + URL”合并；macOS 直装
 * Python 还会额外加入 PyPI 目标，因为安装后脚本依赖证书包站点。
 */
export function collectTemplateNetworkTargets(
  template: ResolvedTemplate,
  values: Record<string, Primitive>,
  options: { platform?: AppPlatform; gitBashMissing?: boolean } = {},
): NetworkCheckTarget[] {
  const downloads = collectTemplateDownloadArtifacts(template, values, options)
  const targetMap = new Map<string, NetworkCheckTarget>()
  if (
    (options.platform ?? resolveCurrentPlatform()) === 'darwin' &&
    template.plugins.some((plugin) => plugin.pluginId === 'python-env') &&
    values['python.pythonManager'] !== 'conda'
  ) {
    // macOS 官方 Python 直装完成后还要配置证书信任，因此额外探测 PyPI；
    // 这不是工件下载，但安装后脚本确实依赖该站点可达。
    const url = 'https://pypi.org/simple/certifi/'
    targetMap.set(url, {
      id: `python:${url}`,
      tool: 'python',
      kind: 'mirror',
      host: 'pypi.org',
      url,
    })
  }

  for (const download of downloads) {
    // 同一 URL 可能被多个插件共享；以工具名 + URL 去重，保留首条说明。
    const host = new URL(download.url).host
    const key = `${download.tool}:${download.url}`

    if (targetMap.has(key)) {
      continue
    }

    targetMap.set(key, {
      id: key,
      tool: download.tool,
      kind: download.kind,
      url: download.url,
      host,
      note: download.note,
    })
  }

  return [...targetMap.values()]
}

/** 把探测异常转成稳定的诊断文本，超时单独标出，便于界面判断。 */
function formatProbeError(error: unknown, timeoutMs: number): string {
  if (error instanceof Error && error.name === 'AbortError') {
    return `Timed out after ${timeoutMs}ms`
  }

  if (error instanceof Error) {
    return error.message
  }

  return String(error)
}

/** 主动释放响应体；部分 CDN 会保持连接，取消失败不影响“已收到响应头”这一事实。 */
async function cancelResponseBody(response: Response): Promise<void> {
  try {
    await response.body?.cancel()
  } catch {
    // 只要响应头已经拿到，body 取消失败不影响连通性判断。
  }
}

/**
 * 探测单个下载目标。
 *
 * 先用 HEAD 减少流量，非 2xx 时回退 GET；所有分支都取消响应体，只把
 * 状态码、耗时和诊断文本返回给预检层。
 */
async function probeTarget(
  target: NetworkCheckTarget,
  options: { fetchImpl: typeof fetch; timeoutMs: number },
): Promise<NetworkCheckResult> {
  const startedAt = Date.now()
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), options.timeoutMs)

  try {
    // 优先 HEAD，减少流量；部分 CDN 对 HEAD 返回 403/405，此时再退化为 GET。
    let response = await options.fetchImpl(target.url, {
      method: 'HEAD',
      redirect: 'follow',
      signal: controller.signal,
    })

    if (!response.ok) {
      await cancelResponseBody(response)
      response = await options.fetchImpl(target.url, {
        method: 'GET',
        redirect: 'follow',
        signal: controller.signal,
      })
    }

    await cancelResponseBody(response)

    // 探测只关心能否建立请求并得到成功状态码，不读取正文；
    // 取消 body 可释放 keep-alive 连接，防止大量目标堆积。
    return {
      ...target,
      reachable: response.ok,
      durationMs: Date.now() - startedAt,
      statusCode: response.status,
      error: response.ok ? undefined : `HTTP ${response.status}`,
    }
  } catch (error) {
    return {
      ...target,
      reachable: false,
      durationMs: Date.now() - startedAt,
      error: formatProbeError(error, options.timeoutMs),
    }
  } finally {
    clearTimeout(timer)
  }
}

/**
 * 并发探测多个目标，并按“目标 + 超时时间”复用 60 秒内的结果。
 *
 * 单个目标失败不会拒绝整个 Promise；失败原因被写入结果，供预检汇总为
 * NETWORK_UNAVAILABLE。
 */
export async function runNetworkChecks(
  targets: NetworkCheckTarget[],
  options: { fetchImpl?: typeof fetch; timeoutMs?: number } = {},
): Promise<NetworkCheckResult[]> {
  const fetchImpl = options.fetchImpl ?? fetch
  const timeoutMs = options.timeoutMs ?? DEFAULT_NETWORK_CHECK_TIMEOUT_MS

  return Promise.all(
    // 每个目标独立超时，个别站点慢不会拖住整个列表。
    targets.map((target) =>
      networkResultCache.getOrLoad(`${target.id}:${timeoutMs}`, NETWORK_RESULT_CACHE_TTL_MS, () =>
        probeTarget(target, { fetchImpl, timeoutMs }),
      ),
    ),
  )
}

/**
 * 模板级网络预检入口。
 *
 * 支持显式跳过探测（测试/离线诊断），并优先识别本地缓存已完整的工件；
 * 只有缓存不全的目标才真正发请求。最终结果顺序与目标列表一致。
 */
export async function runTemplateNetworkChecks(
  template: ResolvedTemplate,
  values: Record<string, Primitive>,
  options: TemplateNetworkCheckOptions = {},
): Promise<NetworkCheckResult[]> {
  const targets = collectTemplateNetworkTargets(template, values, options)
  if (shouldSkipNetworkChecks()) {
    // 显式跳过时伪造成功结果，仍保留目标清单供 UI 展示。
    return targets.map((target) => ({
      ...target,
      reachable: true,
      durationMs: 0,
      statusCode: 200,
    }))
  }

  if (!options.downloadCacheDir) {
    return runNetworkChecks(targets, options)
  }

  const downloads = collectTemplateDownloadArtifacts(template, values, options)
  const cachedResults = new Map<string, NetworkCheckResult>()

  for (const target of targets) {
    // 一个网络目标可能对应多个工件（例如 checksum 与归档），必须全部命中
    // 本地缓存才可判为“无需联网”。
    const relatedDownloads = downloads.filter(
      (download) => `${download.tool}:${download.url}` === target.id,
    )
    if (relatedDownloads.length === 0) {
      continue
    }

    const offlineReady = await Promise.all(
      relatedDownloads.map((download) =>
        isDownloadArtifactAvailableOffline(download, options.downloadCacheDir!),
      ),
    )

    if (offlineReady.every(Boolean)) {
      cachedResults.set(target.id, {
        ...target,
        reachable: true,
        durationMs: 0,
        statusCode: 200,
      })
    }
  }

  const liveTargets = targets.filter((target) => !cachedResults.has(target.id))
  const liveResults =
    liveTargets.length > 0
      ? await runNetworkChecks(liveTargets, options)
      : ([] as NetworkCheckResult[])
  const liveResultMap = new Map(liveResults.map((result) => [result.id, result]))

  return targets.map((target) => cachedResults.get(target.id) ?? liveResultMap.get(target.id)!)
}
