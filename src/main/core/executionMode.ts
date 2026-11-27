/**
 * 决定任务当前采用 dry-run（只生成计划）还是 real-run（真正执行命令）。
 *
 * 显式环境变量优先级最高，其次才看应用是否打包：
 * 1. `ENVSETUP_REAL_RUN=1` -> 真实执行（返回 false）
 * 2. `ENVSETUP_REAL_RUN=0` -> 模拟执行（返回 true）
 * 3. 其他情况在开发模式默认模拟执行，在打包模式默认真实执行
 *
 * 该函数只解析策略，不修改环境；插件仍会接收显式的 `dryRun` 值。
 */
export function resolveDryRun(isPackaged: boolean): boolean {
  const override = process.env.ENVSETUP_REAL_RUN

  if (override === '1') {
    return false
  }

  if (override === '0') {
    return true
  }

  return !isPackaged
}
