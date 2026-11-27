/**
 * 任务日志的脱敏与持久化。
 *
 * 安装输出可能包含用户输入的数据库密码、下载令牌或代理 Authorization 头。
 * 所有进入任务日志文件的文本都必须先经过 `sanitizeLog`；`appendTaskLog`
 * 在合并行时再次执行脱敏，防止调用方漏处理。这里采用“尽量遮盖”的策略：
 * 宁可多遮盖疑似凭据，也不能把明文凭据写入磁盘。
 */

import { appendFile, mkdir } from 'node:fs/promises'
import { join } from 'node:path'

// 敏感 key 名集合，匹配时忽略大小写。
const SENSITIVE_KEYS_SOURCE =
  '(?:token|password|passwd|secret|api[_-]?key|auth|credential|private[_-]?key|access[_-]?key)'

const SENSITIVE_NAME_PATTERN = new RegExp(SENSITIVE_KEYS_SOURCE, 'i')

/**
 * 判断环境变量名是否像存放凭据的变量。
 *
 * 该函数只用于“是否记录名称/是否遮盖取值”的判断，匹配规则覆盖常见
 * token、密码、secret、api key、auth、credential 和 private key 命名。
 */
export function isSensitiveEnvName(name: string): boolean {
  return SENSITIVE_NAME_PATTERN.test(name)
}

// 纯文本的 key=value 形式。
const KV_PATTERN = new RegExp(`(${SENSITIVE_KEYS_SOURCE})\\s*=\\s*([^\\s,;&"'\`]+)`, 'gi')
// JSON / YAML 风格的 key: "value"、key: 'value'、key: `value`。
const KV_QUOTED_PATTERN = new RegExp(
  `(${SENSITIVE_KEYS_SOURCE})\\s*[=:]\\s*(["'\`])([^"'\`]*)\\2`,
  'gi',
)
// 常见的 Authorization 头格式。
const BEARER_PATTERN = /\b(Bearer|Basic)\s+[A-Za-z0-9+/=._-]{8,}/gi

/**
 * 对单行日志执行多轮脱敏。
 *
 * 先处理带引号的 JSON/YAML 值，避免通用 `key=value` 规则只删掉前半段；
 * 再处理裸值，最后处理 Authorization 头。顺序不可随意调换。
 */
export function sanitizeLog(line: string): string {
  return line
    .replace(KV_QUOTED_PATTERN, (_m, key, quote, _val) => `${key}=${quote}[REDACTED]${quote}`)
    .replace(KV_PATTERN, (_m, key) => `${key}=[REDACTED]`)
    .replace(BEARER_PATTERN, (m) => `${m.split(/\s+/)[0]} [REDACTED]`)
}

/**
 * 将多行日志追加到 `tasks/<taskId>.log`。
 *
 * 空数组不会创建目录或文件。每行独立脱敏后以换行结尾，便于后续按行解析；
 * 路径由主进程传入应用数据目录，调用方不应使用用户可控的 taskId 拼接任意路径。
 */
export async function appendTaskLog(
  taskId: string,
  lines: string[],
  tasksDir: string,
): Promise<void> {
  if (lines.length === 0) {
    return
  }

  await mkdir(tasksDir, { recursive: true })
  const content = `${lines.map((line) => sanitizeLog(line)).join('\n')}\n`
  await appendFile(join(tasksDir, `${taskId}.log`), content, 'utf8')
}
