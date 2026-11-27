/**
 * 对 Node.js `execFile` 的 Promise 封装。
 *
 * 核心代码既需要 `signal`、`timeout` 等可选参数，也需要兼容 Node 在不同
 * 重载下返回“字符串”或“{ stdout, stderr }”的回调形态。本模块统一成
 * Promise 结果，并把带 stdout/stderr 的错误继续抛出，便于调用方展示终端输出。
 */

import { execFile } from 'node:child_process'
import type { ExecFileException, ExecFileOptions } from 'node:child_process'

/** 统一后的子进程输出；失败时同样附加到原始 Error 上。 */
type ExecFileResult = {
  stdout: string
  stderr: string
}

/**
 * 执行可执行文件并统一返回 stdout/stderr。
 *
 * 会过滤值为 undefined 的选项，避免 Node 重载选择错误；失败时在保留原错误
 * code 的同时附加已捕获输出。
 */
export function execFileAsync(
  file: string,
  args: string[],
  options?: ExecFileOptions,
): Promise<ExecFileResult> {
  return new Promise((resolve, reject) => {
    const normalizedOptions = options
      ? // Node 的 execFile 选项对 `undefined` 很敏感；先剔除空值，
        // 同时也让“无有效选项”走三参数重载，兼容测试替身和旧版行为。
        Object.fromEntries(Object.entries(options).filter(([, value]) => value !== undefined))
      : undefined
    const callback = (
      error: ExecFileException | null,
      stdoutOrResult: string | ExecFileResult,
      stderrValue?: string,
    ) => {
      // execFile 的回调签名随 encoding/选项变化：这里同时消费文本和结果对象，
      // 对外始终生成统一的 { stdout, stderr }。
      const stdout =
        typeof stdoutOrResult === 'object' && stdoutOrResult !== null
          ? stdoutOrResult.stdout
          : stdoutOrResult
      const stderr =
        typeof stdoutOrResult === 'object' && stdoutOrResult !== null
          ? stdoutOrResult.stderr
          : (stderrValue ?? '')

      if (error) {
        // 保留原始错误类型和 code，同时附上已采集输出，便于故障分类与日志。
        reject(Object.assign(error, { stdout, stderr }))
        return
      }

      resolve({ stdout, stderr })
    }

    if (normalizedOptions && Object.keys(normalizedOptions).length > 0) {
      // 有有效选项时必须走四参数重载，否则 timeout/signal 会丢失。
      execFile(file, args, normalizedOptions, callback)
      return
    }

    execFile(file, args, callback)
  })
}
