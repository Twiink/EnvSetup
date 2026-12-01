type Preventable = { preventDefault: () => void }
/** 同步阻止关闭，等待用户选择和执行器收口后再退出；重复关闭只显示一个对话框。 */
export function createExitGuard(options: {
  isBusy: () => boolean
  confirm: () => Promise<boolean>
  stop: () => Promise<void>
  reportError: (error: unknown) => void
}) {
  let pending = false
  let approved = false
  return (event: Preventable, close: () => void) => {
    if (approved || !options.isBusy()) return
    event.preventDefault()
    if (pending) return
    pending = true
    void (async () => {
      try {
        if (!(await options.confirm())) return
        await options.stop()
        approved = true
        close()
      } catch (error) {
        options.reportError(error)
      } finally {
        pending = false
      }
    })()
  }
}
