/**
 * 配置 Vitest 共享的测试环境和通用桩件。
 */

import '@testing-library/jest-dom/vitest'

// jsdom does not implement the native dialog methods used by the desktop UI.
if (typeof HTMLDialogElement !== 'undefined') {
  HTMLDialogElement.prototype.showModal = function () {
    this.setAttribute('open', '')
  }
  HTMLDialogElement.prototype.close = function () {
    this.removeAttribute('open')
    this.dispatchEvent(new Event('close'))
  }
}
