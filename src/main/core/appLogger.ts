/**
 * 集中式应用日志服务。
 *
 * - 分 info.log（info + warn）和 error.log 两个文件
 * - 所有写入经 sanitizeLog 脱敏
 * - 单文件超过 5 MB 时自动轮转，最多保留 5 个历史文件
 * - 提供 collectSystemInfo() 和 buildExportContent() 用于导出诊断日志
 */

import { appendFile, readdir, readFile, rename, stat } from 'node:fs/promises'
import { cpus, freemem, release, totalmem, version as osVersion } from 'node:os'
import { join } from 'node:path'

import type { LogEntry, LogExportFormat, LogLevel, SystemInfo } from './contracts'
import { sanitizeLog } from './logger'

const MAX_FILE_SIZE = 5 * 1024 * 1024 // 5 MB
const MAX_HISTORY_FILES = 5

let logsDir: string | undefined

/** 由主进程在应用目录创建完成后注入日志目录。 */
export function initAppLogger(dir: string): void {
  logsDir = dir
}

/** 写入接口不返回 Promise；初始化前的早日志直接丢弃，避免启动阶段产生未处理拒绝。 */
function ensureInitialized(): string {
  if (!logsDir) {
    throw new Error('appLogger not initialized — call initAppLogger() first')
  }
  return logsDir
}

// ── 格式化 ──────────────────────────────────────────────

function formatTimestamp(): string {
  return new Date().toISOString()
}

/** 生成日志行中固定宽度的大写级别标签。 */
function levelTag(level: LogLevel): string {
  return level.toUpperCase()
}

/**
 * 把结构化条目压成“一行一条”的文本。
 *
 * 基础字段保持固定顺序，额外上下文和错误信息统一放到行尾 JSON 中；
 * 这样既便于人工查看，也能让导出器用固定前缀解析时间、级别和来源。
 */
function formatLogLine(entry: LogEntry): string {
  const parts = [
    `[${entry.timestamp}]`,
    `[${levelTag(entry.level)}]`,
    `[${entry.source}]`,
    entry.message,
  ]

  const extra: Record<string, unknown> = {}
  // 上下文和错误对象都序列化到同一行尾，确保日志仍可按“一行一条”解析。
  if (entry.context) Object.assign(extra, { context: entry.context })
  if (entry.error) Object.assign(extra, { error: entry.error })

  if (Object.keys(extra).length > 0) {
    parts.push(JSON.stringify(extra))
  }

  return sanitizeLog(parts.join(' '))
}

// ── 轮转 ─────────────────────────────────────────────────

async function rotateIfNeeded(filePath: string): Promise<void> {
  try {
    const info = await stat(filePath)
    if (info.size < MAX_FILE_SIZE) return
  } catch {
    return // 文件不存在，无需轮转
  }

  const ts = new Date().toISOString().replace(/[:.]/g, '-')
  const rotatedName = filePath.replace(/\.log$/, `.${ts}.log`)
  await rename(filePath, rotatedName)

  // 清理超出保留数量的历史文件
  const dir = ensureInitialized()
  const baseName = filePath.endsWith('error.log') ? 'error' : 'info'
  const pattern = new RegExp(`^${baseName}\\.\\d{4}-.*\\.log$`)
  const files = (await readdir(dir)).filter((f) => pattern.test(f)).sort()

  if (files.length > MAX_HISTORY_FILES) {
    const { unlink } = await import('node:fs/promises')
    const toRemove = files.slice(0, files.length - MAX_HISTORY_FILES)
    await Promise.all(toRemove.map((f) => unlink(join(dir, f))))
  }
}

// ── 写入 ─────────────────────────────────────────────────

async function writeToFile(fileName: string, line: string): Promise<void> {
  const dir = ensureInitialized()
  const filePath = join(dir, fileName)
  await rotateIfNeeded(filePath)
  await appendFile(filePath, line + '\n', 'utf8')
}

/**
 * 把任意调用参数归一化成结构化日志条目。
 *
 * Error 会保留 name、message、stack 和可能的系统错误码；
 * 非 Error 仍记录为 UnknownError，避免错误对象丢失。
 */
function buildEntry(
  level: LogLevel,
  source: string,
  message: string,
  options?: {
    error?: unknown
    context?: Record<string, unknown>
  },
): LogEntry {
  const entry: LogEntry = {
    timestamp: formatTimestamp(),
    level,
    source,
    message,
  }

  if (options?.context) entry.context = options.context
  if (options?.error) {
    const err = options.error
    if (err instanceof Error) {
      entry.error = {
        name: err.name,
        message: err.message,
        stack: err.stack,
        code: (err as Error & { code?: string }).code,
      }
    } else {
      entry.error = { name: 'UnknownError', message: String(err) }
    }
  }

  return entry
}

/**
 * 记录普通运行信息，同时写入 `info.log`。
 *
 * 调用方不需要等待落盘；高频安装日志由任务级 `appendTaskLog` 单独保存，
 * 这里主要记录应用生命周期、IPC 路径和用户可诊断的关键事件。
 */
export function logInfo(source: string, message: string, context?: Record<string, unknown>): void {
  // 日志是辅助能力：未初始化或磁盘写入失败时静默降级，不能反向导致任务失败。
  if (!logsDir) return
  const entry = buildEntry('info', source, message, { context })
  writeToFile('info.log', formatLogLine(entry)).catch(() => {})
}

/** 记录可恢复的异常或降级行为；warn 与 info 共用 `info.log`。 */
export function logWarn(source: string, message: string, context?: Record<string, unknown>): void {
  if (!logsDir) return
  const entry = buildEntry('warn', source, message, { context })
  writeToFile('info.log', formatLogLine(entry)).catch(() => {})
}

/**
 * 记录错误并同时写入 `info.log` 与 `error.log`。
 *
 * `options.error` 可以是任意抛出值，由 `buildEntry` 负责安全序列化；
 * 日志脱敏在最终拼接行时统一执行，避免两处格式不一致。
 */
export function logError(
  source: string,
  message: string,
  options?: { error?: unknown; context?: Record<string, unknown> },
): void {
  if (!logsDir) return
  const entry = buildEntry('error', source, message, options)
  const line = formatLogLine(entry)
  // error 同时写入 info.log 和 error.log
  // 不 await 写入，避免日志 I/O 阻塞主流程；两个 Promise 各自吞掉磁盘错误。
  writeToFile('info.log', line).catch(() => {})
  writeToFile('error.log', line).catch(() => {})
}

// ── 渲染进程日志上报 ────────────────────────────────────

/** 接收渲染进程通过 IPC 上报的日志，并按级别分发到对应的文件写入函数。 */
export function writeLog(entry: {
  level: LogLevel
  source: string
  message: string
  context?: Record<string, unknown>
}): void {
  // 渲染层通过 IPC 上报的日志没有 Error 实例，只能按级别路由。
  switch (entry.level) {
    case 'error':
      logError(entry.source, entry.message, { context: entry.context })
      break
    case 'warn':
      logWarn(entry.source, entry.message, entry.context)
      break
    default:
      logInfo(entry.source, entry.message, entry.context)
  }
}

// ── 系统信息 ─────────────────────────────────────────────

/**
 * 采集导出诊断日志所需的系统快照。
 *
 * 除 Node 自带信息外，Electron 版本、应用版本、语言和 userData 目录
 * 都放在 try/catch 中读取；测试、CLI 脚本等非 Electron 环境缺字段但不失败。
 */
export function collectSystemInfo(): SystemInfo {
  let electronVersion = ''
  let chromeVersion = ''
  let appVersionStr = ''
  let localeStr = ''
  let userDataStr = ''

  try {
    electronVersion = process.versions.electron ?? ''
    chromeVersion = process.versions.chrome ?? ''
  } catch {
    // 非 Electron 环境（测试）
  }

  try {
    // 在纯 Node 测试中 require('electron') 不可用，诊断信息应降级为空字段。
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { app } = require('electron')
    appVersionStr = app.getVersion()
    localeStr = app.getLocale()
    userDataStr = app.getPath('userData')
  } catch {
    // 非 Electron 环境（测试）
  }

  const cpuInfo = cpus()
  return {
    platform: process.platform,
    arch: process.arch,
    osVersion: osVersion(),
    osRelease: release(),
    cpuModel: cpuInfo[0]?.model ?? 'unknown',
    cpuCores: cpuInfo.length,
    totalMemory: totalmem(),
    freeMemory: freemem(),
    electronVersion,
    nodeVersion: process.versions.node,
    chromeVersion,
    appVersion: appVersionStr,
    locale: localeStr,
    userData: userDataStr,
  }
}

// ── 导出 ─────────────────────────────────────────────────

async function readLogFile(fileName: string): Promise<string[]> {
  const dir = ensureInitialized()
  try {
    const content = await readFile(join(dir, fileName), 'utf8')
    return content.split('\n').filter((l) => l.length > 0)
  } catch {
    return []
  }
}

/** 从一行日志的固定级别标记推断级别；无标记时按普通信息处理。 */
function parseLogLevel(line: string): LogLevel {
  if (line.includes('[ERROR]')) return 'error'
  if (line.includes('[WARN]')) return 'warn'
  return 'info'
}

/** 把字节数换算成诊断导出中使用的 GiB 文本。 */
function formatBytes(bytes: number): string {
  const gb = bytes / (1024 * 1024 * 1024)
  return `${gb.toFixed(2)} GB`
}

/** 生成适合人工粘贴到 issue 的纯文本诊断包。 */
function buildTextExport(sysInfo: SystemInfo, infoLines: string[], errorLines: string[]): string {
  const sections: string[] = []

  sections.push('========================================')
  sections.push('EnvSetup 诊断日志导出')
  sections.push(`导出时间: ${new Date().toISOString()}`)
  sections.push('========================================')
  sections.push('')

  sections.push('--- 系统信息 ---')
  // 系统信息统一放在日志正文前，方便用户只截取开头即可定位平台差异。
  sections.push(`平台: ${sysInfo.platform} (${sysInfo.arch})`)
  sections.push(`系统版本: ${sysInfo.osVersion}`)
  sections.push(`系统发行: ${sysInfo.osRelease}`)
  sections.push(`CPU: ${sysInfo.cpuModel} (${sysInfo.cpuCores} cores)`)
  sections.push(
    `内存: ${formatBytes(sysInfo.totalMemory)} (可用 ${formatBytes(sysInfo.freeMemory)})`,
  )
  if (sysInfo.electronVersion) sections.push(`Electron: ${sysInfo.electronVersion}`)
  sections.push(`Node: ${sysInfo.nodeVersion}`)
  if (sysInfo.chromeVersion) sections.push(`Chrome: ${sysInfo.chromeVersion}`)
  if (sysInfo.appVersion) sections.push(`应用版本: ${sysInfo.appVersion}`)
  if (sysInfo.locale) sections.push(`语言: ${sysInfo.locale}`)
  if (sysInfo.userData) sections.push(`数据目录: ${sysInfo.userData}`)
  sections.push('')

  sections.push(`--- Info 日志 (共 ${infoLines.length} 条) ---`)
  sections.push(...infoLines)
  sections.push('')

  sections.push(`--- Error 日志 (共 ${errorLines.length} 条) ---`)
  sections.push(...errorLines)
  sections.push('')

  return sections.join('\n')
}

/**
 * 生成可被工具消费的 JSON 诊断包。
 *
 * 日志文件本身是半结构化文本，这里按固定前缀拆分时间、级别和来源；
 * 解析失败的字段保留空字符串，不会因为某一行格式异常导致整个导出失败。
 */
function buildJsonExport(sysInfo: SystemInfo, infoLines: string[], errorLines: string[]): string {
  const allLines = infoLines
  const warnCount = allLines.filter((l) => l.includes('[WARN]')).length
  const infoCount = allLines.filter((l) => l.includes('[INFO]')).length
  const errorCount = errorLines.length

  const entries = allLines.map((line) => {
    const level = parseLogLevel(line)
    // 尝试解析结构化字段
    const tsMatch = line.match(/^\[([^\]]+)\]/)
    const srcMatch = line.match(/^\[[^\]]+\]\s*\[[^\]]+\]\s*\[([^\]]+)\]/)
    const msgStart = line.replace(/^\[[^\]]+\]\s*\[[^\]]+\]\s*\[[^\]]+\]\s*/, '')

    return {
      timestamp: tsMatch?.[1] ?? '',
      level,
      source: srcMatch?.[1] ?? '',
      message: msgStart,
    }
  })

  return JSON.stringify(
    {
      exportedAt: new Date().toISOString(),
      systemInfo: sysInfo,
      summary: {
        totalEntries: allLines.length,
        infoCount,
        warnCount,
        errorCount,
      },
      entries,
    },
    null,
    2,
  )
}

/** 读取当前日志和系统信息，按用户选择的格式生成完整导出内容。 */
export async function buildExportContent(format: LogExportFormat): Promise<string> {
  const sysInfo = collectSystemInfo()
  const infoLines = await readLogFile('info.log')
  const errorLines = await readLogFile('error.log')

  if (format === 'json') {
    return buildJsonExport(sysInfo, infoLines, errorLines)
  }
  return buildTextExport(sysInfo, infoLines, errorLines)
}
