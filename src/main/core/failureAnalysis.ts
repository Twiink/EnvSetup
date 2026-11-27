/**
 * 把插件失败结果归一化为“可解释、可行动、可重试判断”的故障分析。
 *
 * 优先使用结构化的 `ErrorCode`，其次才扫描错误文本；错误文本分类按
 * “权限 -> 冲突 -> 依赖 -> 网络”的顺序匹配，避免一个错误同时包含
 * `not found` 和 `download` 时被错误归为依赖问题。
 */

import type { ErrorCode, FailureAnalysis, FailureCategory, PluginInstallResult } from './contracts'

/** 将明确的错误码映射为故障大类；未收录的代码交给文本启发式处理。 */
function categoryFromErrorCode(errorCode?: ErrorCode): FailureCategory | undefined {
  switch (errorCode) {
    case 'DOWNLOAD_CHECKSUM_FAILED':
    case 'DOWNLOAD_HOST_UNTRUSTED':
      return 'conflict'
    case 'DOWNLOAD_FAILED':
    case 'DOWNLOAD_RETRY_EXHAUSTED':
    case 'NETWORK_UNAVAILABLE':
      return 'network'
    case 'PERMISSION_DENIED':
    case 'ELEVATION_REQUIRED':
      return 'permission'
    case 'PLUGIN_DEPENDENCY_MISSING':
      return 'dependency'
    case 'PATH_NOT_WRITABLE':
    case 'EXISTING_ENV_DETECTED':
    case 'VERSION_INCOMPATIBLE':
    case 'ARCH_UNSUPPORTED':
    case 'ENV_PERSISTENCE_FAILED':
      return 'conflict'
    default:
      return undefined
  }
}

/**
 * 根据错误文本推断故障类别。
 *
 * 这不是精确诊断，而是为 UI 选择建议动作和重试策略。具体匹配顺序
 * 对结果很重要：权限与冲突优先，随后才是依赖与网络。
 */
export function categorizeError(errorMessage: string): FailureCategory {
  const msg = errorMessage.toLowerCase()

  if (
    msg.includes('eacces') ||
    msg.includes('eperm') ||
    msg.includes('permission denied') ||
    msg.includes('sudo')
  ) {
    return 'permission'
  }

  if (msg.includes('already exists') || msg.includes('eexist') || msg.includes('conflict')) {
    return 'conflict'
  }

  // dependency 优先：明确的依赖缺失上下文（在 network 检测之前）
  if (
    msg.includes('command not found') ||
    msg.includes('enoent') ||
    msg.includes('missing') ||
    msg.includes('not found:')
  ) {
    return 'dependency'
  }

  if (
    msg.includes('econnrefused') ||
    msg.includes('etimedout') ||
    msg.includes('fetch') ||
    msg.includes('download') ||
    msg.includes('network') ||
    msg.includes('curl') ||
    msg.includes('wget')
  ) {
    return 'network'
  }

  // 宽泛的 'not found'（无冒号，可能是 network 上下文中的 not found）
  if (msg.includes('not found')) {
    return 'dependency'
  }

  return 'unknown'
}

/**
 * 判断失败是否可重试
 */
/**
 * 判断某类故障重试是否有意义。
 *
 * 网络问题可能因瞬时故障恢复，未知错误也允许用户重试；权限、冲突和依赖
 * 必须由用户先修改环境，盲目重试只会产生相同结果。
 */
export function isRetryable(category: FailureCategory): boolean {
  return category === 'network' || category === 'unknown'
}

/**
 * 生成建议操作
 */
/** 返回面向用户的下一步操作建议；当前按类别固定文案，`_detail` 预留给后续细化。 */
export function suggestAction(category: FailureCategory, _detail?: string): string {
  switch (category) {
    case 'network':
      return 'Check network connection and retry'
    case 'permission':
      return 'Run with elevated privileges or fix file permissions'
    case 'conflict':
      return 'Remove conflicting files or use --force flag'
    case 'dependency':
      return 'Install missing dependencies first'
    case 'unknown':
      return 'Check logs for details and retry'
  }
}

/**
 * 分析插件安装失败原因。
 *
 * 错误详情优先取 `result.error`，缺失时回退到最后五行日志。若插件没有
 * 提供任何错误文本，仍返回 unknown，但 `retryable` 保持 true，让用户
 * 可以在查看日志后自行决定是否重试。
 */
export function analyzeFailure(result: PluginInstallResult): FailureAnalysis {
  if (result.status !== 'failed') {
    return {
      category: 'unknown',
      message: 'Plugin did not fail; no failure to analyze',
      retryable: false,
    }
  }

  // 优先使用 result.error，其次检查 logs 末尾几行；安装器通常把真正原因写在末尾。
  const errorText = result.error ?? result.logs.slice(-5).join('\n')

  if (!errorText) {
    return {
      category: 'unknown',
      message: 'Plugin failed with no error details',
      retryable: isRetryable('unknown'),
      suggestedAction: suggestAction('unknown'),
    }
  }

  const category = categoryFromErrorCode(result.errorCode) ?? categorizeError(errorText)
  const retryable = isRetryable(category)
  const action = suggestAction(category, errorText)

  return {
    category,
    message: result.error ?? 'Plugin installation failed',
    detail: errorText !== result.error ? errorText : undefined,
    retryable,
    suggestedAction: action,
  }
}
