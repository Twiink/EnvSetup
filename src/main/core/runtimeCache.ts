/**
 * 主进程内带 TTL 的轻量级缓存。
 *
 * 模板列表、版本 API、网络探测和引导数据都属于“可重建”的数据，适合在
 * 短时间窗口内复用。缓存额外合并同 key 的并发加载（in-flight），避免多个
 * 渲染请求同时穿透到磁盘或远程 API。
 */

type CacheEntry<T> = {
  expiresAt: number
  value: T
}

/** 轻量缓存实例的公共接口；并发加载通过 `getOrLoad` 去重。 */
export type RuntimeCache<T> = {
  clear: () => void
  delete: (key: string) => void
  get: (key: string) => T | undefined
  getOrLoad: (key: string, ttlMs: number, loader: () => Promise<T>) => Promise<T>
  set: (key: string, value: T, ttlMs: number) => T
}

/**
 * 创建一个彼此隔离的缓存实例。
 *
 * 过期条目采用惰性删除：读取时发现过期才移除，不启动后台定时器，
 * 因而不会阻止 Electron 退出。`delete` 同时取消 in-flight 引用，
 * 后续读取会重新加载最新值。
 */
export function createRuntimeCache<T>(): RuntimeCache<T> {
  const entries = new Map<string, CacheEntry<T>>()
  const inFlight = new Map<string, Promise<T>>()

  /** 读取未过期值；过期条目在访问时惰性删除，不启动后台计时器。 */
  function get(key: string): T | undefined {
    const entry = entries.get(key)
    if (!entry) {
      return undefined
    }

    if (entry.expiresAt <= Date.now()) {
      entries.delete(key)
      return undefined
    }

    return entry.value
  }

  return {
    clear() {
      entries.clear()
      inFlight.clear()
    },
    delete(key) {
      entries.delete(key)
      inFlight.delete(key)
    },
    get,
    async getOrLoad(key, ttlMs, loader) {
      // 先命中已完成的缓存；值本身允许为 undefined 以外的任意类型。
      const cached = get(key)
      if (cached !== undefined) {
        return cached
      }

      const pending = inFlight.get(key)
      if (pending) {
        // 并发请求共享同一个 Promise，但不会把失败结果永久缓存。
        return pending
      }

      const nextPromise = (async () => {
        // 只有 loader 成功后才写缓存；抛错时 finally 清理 in-flight，允许重试。
        const value = await loader()
        entries.set(key, { value, expiresAt: Date.now() + ttlMs })
        return value
      })()

      inFlight.set(key, nextPromise)
      try {
        return await nextPromise
      } finally {
        inFlight.delete(key)
      }
    },
    set(key, value, ttlMs) {
      entries.set(key, { value, expiresAt: Date.now() + ttlMs })
      return value
    },
  }
}
