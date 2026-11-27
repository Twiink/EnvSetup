/**
 * 渲染进程的全局 API 类型声明。
 *
 * preload 在 `window.envSetup` 上暴露经过白名单包装的 IPC 方法；渲染层通过
 * 此声明获得与主进程契约一致的参数/返回类型。这里只描述类型，不创建对象，
 * 运行时值仍由 preload 注入。
 */

import type { EnvSetupApi } from '../main/core/contracts'

declare global {
  /** 由 preload 注入的浏览器全局对象。 */
  interface Window {
    // 由 preload 在页面脚本执行前挂载；所有数据库/安装/快照调用都经此入口。
    envSetup: EnvSetupApi
  }
}

export {}
